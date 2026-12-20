// Throwaway headless session for the soak profiler (#446)

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerForceExitHook } from '../runtime-lifecycle.js';
import { callRemote, resolveRemoteTarget } from './client.js';
import { spawnHeadlessRemoteProcess } from './headless.js';

/**
 * First-frame readiness timeout for an isolated headless session.
 * On Windows, the child runs an authoritative PowerShell owner-chain check before writing its
 * session descriptor, so the parent must wait longer than `TRUSTED_POWERSHELL_TIMEOUT_MS` (#1241).
 *
 * @param {string} [platform]
 * @returns {number}
 */
export function resolveFirstFrameTimeoutMs(platform = process.platform) {
  return platform === 'win32' ? 60_000 : 20_000;
}

const FIRST_FRAME_TIMEOUT_MS = resolveFirstFrameTimeoutMs();
const RPC_TIMEOUT_MS = 20_000;
const EXIT_GRACE_MS = 3000;
const ROOT_PREFIX = 'hm-soak-';
const OWNER_FILE = '.hm-soak-owner';

const hasExited = (child) => child.exitCode !== null || child.signalCode !== null;

/**
 * Stop the child we spawned, through its handle (a bare PID may have been reused). A stopped or
 * hung child gets SIGKILL after the grace period.
 */
export async function endChild(child) {
  if (!child || hasExited(child)) return;
  await new Promise(/** @param {(value?: any) => void} resolve */ (resolve) => {
    const force = setTimeout(() => child.kill('SIGKILL'), EXIT_GRACE_MS);
    const giveUp = setTimeout(resolve, EXIT_GRACE_MS * 2);
    child.once('exit', () => {
      clearTimeout(force);
      clearTimeout(giveUp);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** Only a directory directly under the temp dir that carries this run's marker may be removed. */
export function isOwnedRoot(root, owner, prefix = ROOT_PREFIX, ownerFile = OWNER_FILE) {
  try {
    const real = fs.realpathSync.native(root);
    return (
      Boolean(owner) &&
      path.basename(real).startsWith(prefix) &&
      path.dirname(real) === fs.realpathSync.native(os.tmpdir()) &&
      fs.readFileSync(path.join(real, ownerFile), 'utf8') === owner
    );
  } catch {
    return false;
  }
}

/**
 * Run inside the soak child: if the profiler is killed outright, nothing else will stop this
 * session or remove its temporary root.
 */
export function watchSoakParent(ctl, { env = process.env, intervalMs = 500, onExit = (fn) => process.once('exit', fn) } = {}) {
  const parent = Number(env.HM_SOAK_PARENT_PID);
  if (!Number.isInteger(parent) || parent <= 1) return;
  const root = path.dirname(String(env.HM_CONFIG_DIR || ''));
  const timer = setInterval(() => {
    if (isAlive(parent)) return;
    clearInterval(timer);
    if (isOwnedRoot(root, env.HM_SOAK_OWNER)) {
      onExit(() => fs.rmSync(root, { recursive: true, force: true }));
    }
    ctl.exit?.(0);
  }, intervalMs);
  timer.unref();
}

/**
 * Spawn a headless session with a throwaway home, config, and cache, so a soak run never reads or
 * writes the user's setup.
 *
 * @feature remote-control
 * @boundary Spawns a headless hm session with a temporary home/config/cache; the soak run and the UX gallery sweep send it navigation, modal, and resize requests only.
 *
 * `prepare(root)` may seed fixtures under the temporary root and return `{ cwd, env }` for the child.
 */
export async function startIsolatedSession({ cols, rows, signal, prepare, env = {}, skipInitialRefresh = true, ...tuiOverrides }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), ROOT_PREFIX));
  const dir = (name) => path.join(root, name);
  const removeRoot = () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  const owner = crypto.randomUUID();
  let child = null;
  // A long temp path puts the IPC socket outside the root, where a killed child leaves it behind.
  let socketPath = null;
  // A second Ctrl+C exits without unwinding, even during startup, so cleanup needs its own hook.
  const unregister = registerForceExitHook(() => {
    if (child && !hasExited(child)) child.kill('SIGKILL');
    removeRoot();
    if (socketPath) fs.rmSync(socketPath, { force: true });
  });
  try {
    fs.writeFileSync(path.join(root, OWNER_FILE), owner, { mode: 0o600 });
    for (const name of ['home', 'config', 'cache']) fs.mkdirSync(dir(name), { mode: 0o700 });
    const prepared = prepare ? prepare(root) : {};
    const desc = await spawnHeadlessRemoteProcess({
      ...tuiOverrides,
      cols,
      rows,
      cwd: prepared.cwd,
      cacheDir: dir('cache'),
      skipInitialRefresh,
      timeoutMs: FIRST_FRAME_TIMEOUT_MS,
      signal,
      onChild: (spawned) => {
        child = spawned;
      },
      env: {
        // Caller extras come first so they can never override the isolation below.
        ...env,
        HM_SOAK_PARENT_PID: String(process.pid),
        HM_SOAK_OWNER: owner,
        HOME: dir('home'),
        USERPROFILE: dir('home'),
        LOCALAPPDATA: root,
        APPDATA: root,
        XDG_CONFIG_HOME: dir('config'),
        XDG_CACHE_HOME: dir('cache'),
        XDG_DATA_HOME: dir('home'),
        HM_CONFIG_DIR: dir('config'),
        HM_CACHE_DIR: dir('cache'),
        // The session takes automatic backups: keep them, and what they read, inside the root.
        HM_BACKUP_DIR: dir('backups'),
        CODEX_HOME: dir('home/.codex'),
        // The caller's token or first-run dialog must not reach the isolated session.
        HM_REMOTE_TOKEN: '',
        HM_NO_WELCOME: '1',
        ...prepared.env,
      },
    });
    if (process.platform !== 'win32') socketPath = desc.ipcEndpoint || null;
    const target = resolveRemoteTarget({ pid: String(desc.pid), sessionDir: dir('cache/remote') });
    const call = (method, params = {}) => callRemote(target, method, params, { timeoutMs: RPC_TIMEOUT_MS, signal });
    // Measured inside the child: process start to first painted frame, without server startup.
    // On Windows, the first RPC also cold-starts the PowerShell pipe-identity helper (#1241).
    const { firstPaintMs } = await callRemote(target, 'ping', {}, { timeoutMs: FIRST_FRAME_TIMEOUT_MS, signal });
    if (typeof firstPaintMs !== 'number') throw new Error('The headless session never painted a frame.');
    return {
      ttffMs: firstPaintMs,
      call,
      async stop() {
        try {
          await callRemote(target, 'quit', {}, { timeoutMs: 3000 });
        } catch { /* server may already have exited; endChild cleans up below */ }
        await endChild(child);
        removeRoot();
        if (socketPath) fs.rmSync(socketPath, { force: true });
        unregister();
      },
    };
  } catch (err) {
    await endChild(child);
    removeRoot();
    unregister();
    throw err;
  }
}

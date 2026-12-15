// Throwaway "ugly world" sessions for `hm remote spawn --sandbox [--scenario <name>]` (#443)

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getIconEnvOverride, resolveIconMode } from '../fonts.js';
import { writeFileAtomic } from '../fs-safe.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../platform.js';
import { loadInventoryCache, saveInventoryCache, invalidateInventoryCache } from '../inventory-cache.js';
import { registerForceExitHook } from '../runtime-lifecycle.js';
import { BIN_PATH, buildSpawnArgs, runHeadlessRemoteTui, spawnHeadlessRemoteProcess } from './headless.js';
import { assertRemoteControlEnabled } from './policy.js';
import { ensurePrivateDir, getRemoteSessionDir } from './protocol.js';
import { sandboxHarnesses, sandboxUtilities } from './sandbox-fixtures.js';
import { endChild, isOwnedRoot } from './soak-session.js';

export const SANDBOX_SCENARIOS = Object.freeze([
  'bundled-utils',
  'shadowed-path',
  'offline',
  'slow-net',
  'http-429',
  'corrupt-cache',
  'dense-200',
]);

const ROOT_PREFIX = 'hm-sandbox-';
const OWNER_FILE = '.hm-sandbox-owner';
// How long `slow-net` stalls a request that carries no abort signal.
const SLOW_NET_DELAY_MS = 8000;

// Everything else (tokens, proxies, tool homes) stays out of the session.
const PASSTHROUGH_ENV = new Set(
  [
    'TERM', 'COLORTERM', 'NO_COLOR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'PATHEXT', 'USERNAME', 'USERDOMAIN',
  ]
);

export function isSandboxEnv(env = process.env) {
  return isOwnedRoot(String(env.HM_SANDBOX_ROOT || ''), env.HM_SANDBOX_OWNER, ROOT_PREFIX, OWNER_FILE);
}

function writePrivate(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, text, { mode: 0o600, tmpPrefix: '.hm-sandbox' });
}

/** Malformed state files, plus links whose targets stay inside the sandbox root. */
function plantCorruptState(root, env) {
  // Wrong types, but parseable: an unparseable config.json switches remote control off (#495).
  writePrivate(path.join(env.HM_CONFIG_DIR, 'config.json'), '{"ui": [null], "theme": 42, "density": {}, "discoverLimit": "\\u0000"}\n');
  writePrivate(path.join(env.HM_CONFIG_DIR, 'inventory-cache.json'), '{"schemaVersion":1,"buckets":{"harnesses":[{"id":');
  writePrivate(path.join(env.HM_CONFIG_DIR, 'activity.jsonl'), 'not json\n{"action":\n[1,2,3]\nnull\n');
  const victim = path.join(root, 'trap', 'victim.txt');
  writePrivate(victim, 'must stay unchanged\n');
  const skills = path.join(env.HOME, '.claude', 'skills');
  fs.mkdirSync(skills, { recursive: true });
  // Junctions need no privilege on Windows.
  fs.symlinkSync(skills, path.join(skills, 'loop'), 'junction');
  fs.symlinkSync(path.join(root, 'trap', 'missing'), path.join(skills, 'dangling'), 'junction');
  try {
    // With HM_CONFIG_DIR set, the version cache lives in the config directory.
    fs.symlinkSync(victim, path.join(env.HM_CONFIG_DIR, 'version-cache.json'), 'file');
  } catch (err) {
    // Windows without Developer Mode cannot create file symlinks; the other traps still apply.
    if (err?.code !== 'EPERM') throw err;
  }
}

/**
 * Create a temporary home, config, cache, workspace, and empty PATH directory, and the environment
 * that points a child process at them.
 *
 * @feature remote-control
 * @boundary Creates a private temporary root for a sandbox session and removes only a root carrying its own owner marker.
 */
export function createSandbox({
  scenario = null,
  hostEnv = process.env,
  sessionDir = getRemoteSessionDir(),
  platform = process.platform,
  resolveSystemRoot = resolveAuthoritativeWindowsSystemRoot,
  protectDir = ensurePrivateDir,
} = {}) {
  if (scenario && !SANDBOX_SCENARIOS.includes(scenario)) {
    throw new Error(`Unknown sandbox scenario "${scenario}".`);
  }
  // The caller's SystemRoot selects `whoami.exe` and `icacls.exe`, so ask the OS instead.
  const systemRoot = platform === 'win32' ? resolveSystemRoot() : null;
  if (platform === 'win32' && !systemRoot) throw new Error('Cannot establish the Windows system root.');
  // The child runs in another directory, where a relative TMPDIR would point elsewhere.
  const tmp = path.resolve(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, ROOT_PREFIX));
  const owner = crypto.randomUUID();
  try {
    // Windows ignores POSIX modes: restrict the ACL while the root is still empty.
    protectDir(root);
    writePrivate(path.join(root, OWNER_FILE), owner);
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true });
    throw err;
  }
  const remove = () => {
    if (isOwnedRoot(root, owner, ROOT_PREFIX, OWNER_FILE)) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    }
  };
  try {
    const home = path.join(root, 'home');
    const env = Object.fromEntries(
      Object.entries(hostEnv).filter(([key, value]) => value !== undefined && PASSTHROUGH_ENV.has(key.toUpperCase()))
    );
    if (systemRoot) {
      Object.assign(env, {
        SystemRoot: systemRoot,
        WINDIR: systemRoot,
        SystemDrive: systemRoot.slice(0, 2),
        ComSpec: `${systemRoot}\\System32\\cmd.exe`,
      });
    }
    Object.assign(env, {
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_CACHE_HOME: path.join(home, '.cache'),
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      HM_CONFIG_DIR: path.join(home, '.config', 'harness-mgr'),
      HM_CACHE_DIR: path.join(home, '.cache', 'harness-mgr'),
      HM_BACKUP_DIR: path.join(home, '.config', 'harness-mgr', 'backups'),
      CODEX_HOME: path.join(home, '.codex'),
      PATH: path.join(root, 'bin'),
      HM_NO_WELCOME: '1',
      // The parent already printed any Node.js deprecation notice (#502).
      HM_NO_DEPRECATION: '1',
      // Set before startup, which would otherwise scan system fonts to pick a mode.
      HM_ICONS: (getIconEnvOverride(hostEnv) || 'auto').replace('auto', 'unicode'),
      HM_SANDBOX_ROOT: root,
      HM_SANDBOX_OWNER: owner,
      // The descriptor goes where the caller's `hm remote sessions` looks; nothing else leaves the root.
      HM_SANDBOX_SESSION_DIR: sessionDir,
    });
    const cwd = path.join(root, 'workspace');
    for (const dir of [env.APPDATA, env.LOCALAPPDATA, env.HM_CONFIG_DIR, env.HM_CACHE_DIR, env.HM_BACKUP_DIR, env.CODEX_HOME, env.PATH, cwd]) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    if (scenario === 'corrupt-cache') plantCorruptState(root, env);
    return { root, cwd, env, scenario, remove };
  } catch (err) {
    remove();
    throw err;
  }
}

function abortError() {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** A `fetch` that never opens a socket. */
export function createSandboxFetch(scenario, { delayMs = SLOW_NET_DELAY_MS } = {}) {
  return async (_url, init = {}) => {
    if (init.signal?.aborted) throw init.signal.reason ?? abortError();
    if (scenario === 'offline') {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
    }
    if (scenario === 'http-429') {
      return jsonResponse(429, { message: 'API rate limit exceeded' }, { 'retry-after': '60', 'x-ratelimit-remaining': '0' });
    }
    if (scenario === 'slow-net') {
      // With a signal, stall until the caller's own deadline fires; the delay only bounds callers without one.
      await new Promise((resolve, reject) => {
        if (!init.signal) {
          setTimeout(resolve, delayMs);
          return;
        }
        // A real stalled request holds a socket open; without a handle the event loop can drain first.
        let hold = null;
        const onAbort = () => {
          clearInterval(hold);
          reject(init.signal.reason ?? abortError());
        };
        // Listener first: if it cannot attach, no timer is left running.
        init.signal.addEventListener('abort', onAbort, { once: true });
        hold = setInterval(() => {}, 60_000);
      });
      return jsonResponse(504, { message: 'Gateway timeout' });
    }
    return jsonResponse(404, { message: 'Not found in sandbox' });
  };
}

const REFUSED = 'Disabled in a sandbox session.';
const refuse = async () => ({ ok: false, code: 1, error: REFUSED });
// For the services whose callers do not await them.
const refuseSync = () => ({ ok: false, code: 1, error: REFUSED, errors: [{ path: 'sandbox', error: REFUSED }] });

// Services that would run a command, open a window, or change the machine.
const HOST_SERVICES = [
  'updateHostHarness', 'installDiscoverHarness', 'updateWslHarness', 'repairHostHarness', 'runNativeDoctor',
  'fixHarnessArch', 'removeInstallAction', 'addDirToUserPath',
  'approveAndRebuildNpmScripts', 'runStreamingCommand', 'runSelfUpdate', 'openSessionInTerminal',
  'submitBugReportViaGh', 'terminateWslDistro', 'shutdownWsl',
  'openSplitHandoff', 'launchInMux', 'focusMuxPane', 'peekMuxPane',
];

/** TUI services backed by fixtures: no host scan, no host command. */
export function buildSandboxServices(scenario) {
  const scanHarnesses = async (opts = {}) => {
    const only = Array.isArray(opts.onlyIds) ? new Set(opts.onlyIds) : null;
    return { harnesses: sandboxHarnesses(scenario).filter((h) => !only || only.has(h.id)), artifacts: [] };
  };
  return {
    ...Object.fromEntries(HOST_SERVICES.map((name) => [name, refuse])),
    cleanLeftoverArtifacts: refuseSync,
    launchDesktopApp: refuseSync,
    // Callers read these two as booleans; any object would count as success.
    openExternalTarget: () => false,
    // Automatic detection reads host font directories and, on WSL, Windows Terminal profiles.
    resolveIconMode: (setting, override, opts) =>
      resolveIconMode(setting && setting !== 'auto' ? setting : 'unicode', override === 'auto' ? null : override, opts),
    copyToClipboardAsync: async () => false,
    scanHostHarnesses: scanHarnesses,
    scanHostHarnessesFast: scanHarnesses,
    scanInstalledUtilitiesAsync: async () => sandboxUtilities(scenario),
    scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
    scanRunningProcesses: async () => null,
    listWslDistros: async () => ({ available: false, distros: [] }),
    attachDiskFootprints: async () => {},
    checkGhCliAvailability: async () => ({ available: false, ok: false, error: REFUSED }),
    detectActiveMux: async () => null,
    listLiveMuxPanes: async () => ({ ok: false, panes: [] }),
    startInteractiveHandoff: () => ({
      promise: Promise.resolve({ error: new Error(REFUSED), status: null, signal: null }),
      isActive: () => false,
      isTtyRelinquished: () => false,
      terminate: () => {},
    }),
    // Injected scanners switch the cache off by default; the real one reads only the sandbox config dir.
    loadInventoryCache,
    saveInventoryCache,
    invalidateInventoryCache,
  };
}

/** Run the TUI inside a process already started with a sandbox environment. */
async function runInsideSandbox(opts) {
  const root = process.env.HM_SANDBOX_ROOT;
  const owner = process.env.HM_SANDBOX_OWNER;
  const removeRoot = () => {
    if (!isOwnedRoot(root, owner, ROOT_PREFIX, OWNER_FILE)) return;
    try {
      // Windows cannot remove the current directory of a process.
      process.chdir(os.tmpdir());
    } catch { /* best-effort chdir before sandbox rmSync */ }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  };
  process.once('exit', removeRoot);
  // The TUI's own `exit` teardown writes to the activity log, which would recreate a removed root.
  const removeRootLast = () => {
    process.off('exit', removeRoot);
    process.once('exit', removeRoot);
  };
  // A signal that arrived during startup went to the CLI handler and will not be delivered again.
  if (opts.signal?.aborted) throw abortError();
  // Before the TUI installs its handlers, a signal would skip the `exit` cleanup.
  const early = () => process.exit(143);
  process.once('SIGTERM', early);
  // SIGINT and SIGHUP go to the CLI handler, which sets the exit code and only aborts the signal.
  const onAbort = () => process.exit(process.exitCode ?? 130);
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  let ctl = null;
  // A `--foreground` wrapper holds an IPC channel; when it dies, so does the session.
  if (process.env.HM_SANDBOX_FOREGROUND) {
    // The wrapper may be gone already, in which case `disconnect` has fired and will not fire again.
    if (!process.connected) process.exit(0);
    process.once('disconnect', () => (ctl ? ctl.exit(0) : process.exit(0)));
    process.channel?.unref();
  }
  globalThis.fetch = createSandboxFetch(opts.scenario);
  try {
    ctl = await runHeadlessRemoteTui({
      ...opts,
      sessionDir: process.env.HM_SANDBOX_SESSION_DIR,
      services: buildSandboxServices(opts.scenario),
      onSafetyHooks: removeRootLast,
    });
  } finally {
    process.off('SIGTERM', early);
    opts.signal?.removeEventListener('abort', onAbort);
  }
  await ctl?.waitForExit?.();
}

/** The session starts in its own workspace, so relative paths must be resolved before that. */
export function resolveCallerPaths(opts) {
  const absolute = (file) => (file ? path.resolve(file) : null);
  return { ...opts, tlsCert: absolute(opts.tlsCert), tlsKey: absolute(opts.tlsKey) };
}

/**
 * `--foreground`: module-level paths are resolved at import time, so the sandbox needs a fresh
 * process rather than a changed `process.env`.
 *
 * @feature subprocess
 * @boundary Re-runs hm with shell: false and a sandbox-only environment, forwarding termination signals.
 */
export async function runSandboxForeground(opts) {
  if (isSandboxEnv()) return runInsideSandbox(opts);
  // A sandbox child that cannot prove its root must fail, not start another wrapper.
  if (process.env.HM_SANDBOX_FOREGROUND) throw new Error('The sandbox root is missing or not owned by this session.');
  // An `abort` listener added later does not replay an abort that already happened.
  if (opts.signal?.aborted) throw abortError();
  // Checked here: the sandbox child reads its own empty config, not the user's switch.
  assertRemoteControlEnabled({ env: opts.env });
  const sandbox = createSandbox({ scenario: opts.scenario });
  let child = null;
  const unregister = registerForceExitHook(() => {
    child?.kill('SIGKILL');
    sandbox.remove();
  });
  const forward = () => child?.kill('SIGTERM');
  try {
    child = spawn(process.execPath, [BIN_PATH, ...buildSpawnArgs({ ...resolveCallerPaths(opts), sandbox: true })], {
      cwd: sandbox.cwd,
      env: { ...sandbox.env, ...(opts.token ? { HM_REMOTE_TOKEN: opts.token } : {}), HM_SANDBOX_FOREGROUND: '1' },
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      shell: false,
      windowsHide: true,
    });
    process.on('SIGTERM', forward);
    process.on('SIGHUP', forward);
    opts.signal?.addEventListener('abort', forward, { once: true });
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (exitCode, killedBy) => resolve(exitCode ?? 128 + (os.constants.signals[killedBy] || 0)));
    });
    process.exitCode = code;
  } finally {
    process.off('SIGTERM', forward);
    process.off('SIGHUP', forward);
    opts.signal?.removeEventListener('abort', forward);
    sandbox.remove();
    unregister();
  }
}

/** Detached variant: the session removes its own root when it exits. */
export async function spawnSandboxProcess(opts) {
  assertRemoteControlEnabled({ env: opts.env });
  const sandbox = createSandbox({ scenario: opts.scenario });
  let child = null;
  // A second Ctrl+C exits without unwinding, possibly before the child can clean up after itself.
  const unregister = registerForceExitHook(() => {
    child?.kill('SIGKILL');
    sandbox.remove();
  });
  try {
    const desc = await spawnHeadlessRemoteProcess({
      ...resolveCallerPaths(opts),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      sandbox: true,
      sessionDir: sandbox.env.HM_SANDBOX_SESSION_DIR,
      baseEnv: sandbox.env,
      cwd: sandbox.cwd,
      onChild: (spawned) => {
        child = spawned;
      },
    });
    return { ...desc, sandbox: { scenario: opts.scenario || null, root: sandbox.root } };
  } catch (err) {
    // A child that is still running would write into the root while it is being removed.
    await endChild(child);
    try {
      sandbox.remove();
    } catch {
      // The startup error is the one to report.
    }
    throw err;
  } finally {
    unregister();
  }
}

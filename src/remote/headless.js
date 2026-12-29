// Virtual-TTY headless runner for `hm remote spawn` (#335)

import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSessionDescriptor, getSessionDescriptorPath, getRemoteSessionDir } from './protocol.js';
import { getCliOfflineMode } from '../net.js';
import { assertRemoteControlEnabled, scrubRemoteEnv } from './policy.js';

// Nobody is watching a headless session, so it does not live forever.
export const HEADLESS_IDLE_TTL_MS = 2 * 3600_000;
export const HEADLESS_MAX_TTL_MS = 24 * 3600_000;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const BIN_PATH = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');

function createVirtualTty({ cols = 120, rows = 34 } = {}) {
  const safeCols = Math.max(60, Math.min(500, Math.floor(Number(cols) || 120)));
  const safeRows = Math.max(18, Math.min(200, Math.floor(Number(rows) || 34)));

  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;

  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: safeCols,
    rows: safeRows,
    write: () => true,
  });

  const stderr = Object.assign(new EventEmitter(), { isTTY: false, write: () => true });

  return { stdin, stdout, stderr };
}

/**
 * Run a full interactive `hm` TUI inside virtual TTY streams with remote control enabled.
 * Used by `hm remote spawn --foreground` and the detached background child spawned by `hm remote spawn`.
 *
 * @feature remote-control
 * @boundary Runs an interactive hm TUI on virtual TTY streams with opt-in remote control attached.
 */
export async function runHeadlessRemoteTui(opts = {}) {
  const { runTui } = await import('../tui.js');
  const tty = createVirtualTty({ cols: opts.cols || 120, rows: opts.rows || 34 });
  const env = {
    ...process.env,
    TERM: process.env.TERM && process.env.TERM !== 'dumb' ? process.env.TERM : 'xterm-256color',
    HM_NO_WELCOME: process.env.HM_NO_WELCOME ?? '1',
    ...opts.env,
    ...(opts.suppressTelemetry ? { HM_NO_TELEMETRY: '1' } : {}),
  };

  const launchNonce = env.HM_REMOTE_LAUNCH_NONCE || null;
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    stderr: tty.stderr,
    env,
    skipInitialRefresh: Boolean(opts.skipInitialRefresh),
    // A real session on virtual streams: periodic backups run unless the caller injects services.
    autoBackup: !opts.services,
    iconOverride: opts.iconOverride || null,
    themeOverride: opts.themeOverride || null,
    viewModeOverride: opts.viewModeOverride || null,
    remoteControl: {
      enabled: true,
      headless: true,
      ipc: opts.ipc !== false,
      http: Boolean(opts.http || opts.lan || opts.listen),
      lan: Boolean(opts.lan),
      allowInsecureLan: Boolean(opts.allowInsecureLan),
      listen: opts.listen || null,
      readonly: Boolean(opts.readonly),
      tlsCert: opts.tlsCert || null,
      tlsKey: opts.tlsKey || null,
      token: opts.token !== undefined && opts.token !== null ? opts.token : env.HM_REMOTE_TOKEN,
      sessionDir: opts.sessionDir || null,
      launchNonce,
      ttlMs: opts.ttlMs || null,
      maxTtlMs: HEADLESS_MAX_TTL_MS,
      idleTtlMs: opts.idleTtlMs || HEADLESS_IDLE_TTL_MS,
    },
    ...(opts.suppressTelemetry ? { telemetrySuppressed: true } : {}),
    ...(opts.flags ? { flags: opts.flags } : {}),
    ...(opts.services ? { services: opts.services } : {}),
    ...(opts.onFrame ? { onFrame: opts.onFrame } : {}),
    ...(opts.onSafetyHooks ? { onSafetyHooks: opts.onSafetyHooks } : {}),
    ...(opts.initialState ? { initialState: opts.initialState } : {}),
    ...(typeof opts.exitFn === 'function' ? { exitFn: opts.exitFn } : {}),
    ...(opts.signalTarget ? { signalTarget: opts.signalTarget } : {}),
  });

  return ctl;
}

/**
 * Resolve `true` when a TCP connect to `host`:`port` is accepted within `timeoutMs`.
 * A session descriptor can exist a moment before its HTTP listener accepts connections (#366).
 * Host and port are separate because a scoped IPv6 host (`fe80::1%en0`) does not survive `new URL()`.
 */
export function probeHttpListener(host, port, timeoutMs = 250) {
  const portNum = Number(port);
  if (typeof host !== 'string' || !host || !Number.isInteger(portNum) || portNum <= 0 || portNum > 65535) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let sock;
    try {
      sock = net.connect({ host: host.replace(/^\[|\]$/g, ''), port: portNum });
    } catch {
      resolve(false);
      return;
    }
    const done = (ok) => {
      sock.removeAllListeners();
      sock.on('error', () => {});
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(Math.max(1, timeoutMs), () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/** Arguments after `bin/hm.js` that start the same session with `--foreground`. */
export function buildSpawnArgs(opts = {}) {
  const args = ['remote', 'spawn', '--foreground', '--cols', String(opts.cols || 120), '--rows', String(opts.rows || 34)];
  if (opts.sandbox) args.push('--sandbox');
  if (opts.scenario) args.push('--scenario', String(opts.scenario));
  if (opts.http) args.push('--remote-http');
  if (opts.lan) args.push('--remote-lan');
  if (opts.allowInsecureLan) args.push('--remote-allow-insecure-lan');
  if (opts.listen) args.push('--remote-listen', String(opts.listen));
  if (opts.readonly) args.push('--remote-readonly');
  if (opts.tlsCert) args.push('--remote-tls-cert', String(opts.tlsCert));
  if (opts.tlsKey) args.push('--remote-tls-key', String(opts.tlsKey));
  if (opts.ttlMs) args.push('--remote-ttl', `${Math.ceil(opts.ttlMs / 1000)}s`);
  if (opts.skipInitialRefresh) args.push('--skip-refresh');
  if (opts.offline || getCliOfflineMode() === true) args.push('--offline');
  if (opts.viewModeOverride === 'full') args.push('--full');
  if (opts.viewModeOverride === 'simple') args.push('--simple');
  if (opts.iconOverride === 'ascii') args.push('--ascii');
  else if (opts.iconOverride === 'nerd') args.push('--nerd');
  else if (opts.iconOverride === 'unicode') args.push('--unicode');
  if (typeof opts.themeOverride === 'string' && opts.themeOverride.trim()) {
    args.push('--theme', opts.themeOverride.trim());
  }
  return args;
}

/**
 * Resolve the readiness timeout for a headless remote child process.
 * On Windows, startup includes an authoritative PowerShell owner-chain check, so the default
 * budget and ceiling must exceed `TRUSTED_POWERSHELL_TIMEOUT_MS` (#1241).
 *
 * @param {number | undefined} requestedTimeoutMs
 * @param {string} [platform]
 * @returns {number}
 */
export function resolveHeadlessReadyTimeoutMs(requestedTimeoutMs, platform = process.platform) {
  const defaultMs = platform === 'win32' ? 60_000 : 10_000;
  const parsed = Number(requestedTimeoutMs);
  const raw = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : defaultMs;
  return Math.max(1000, Math.min(90_000, raw));
}

/**
 * Spawn a detached background headless `hm` TUI process with remote control enabled,
 * wait until its `session-<pid>.json` descriptor is ready (and, with HTTP, until the listener accepts a
 * loopback connect), and return the live session info.
 *
 * @feature remote-control
 * @feature subprocess
 * @boundary Spawns a detached headless hm remote TUI child process with shell: false and waits for its private session descriptor.
 */
export async function spawnHeadlessRemoteProcess(opts = {}) {
  // Checked in the parent: `opts.env` is merged over its environment and must not lift its lock.
  assertRemoteControlEnabled({ env: opts.env });
  const cols = Math.max(60, Math.min(500, Math.floor(Number(opts.cols) || 120)));
  const rows = Math.max(18, Math.min(200, Math.floor(Number(opts.rows) || 34)));
  const timeoutMs = resolveHeadlessReadyTimeoutMs(opts.timeoutMs);
  const sessionDir = getRemoteSessionDir(opts);
  const probeListener = typeof opts.probeListener === 'function' ? opts.probeListener : probeHttpListener;

  // `entry` is an alternative script that accepts the same arguments (the UX gallery's offline child).
  const args = [opts.entry || BIN_PATH, ...buildSpawnArgs({ ...opts, cols, rows })];

  const signal = opts.signal || null;
  const makeAbortError = () => {
    const err = Object.assign(new Error('Operation cancelled'), { code: 'ABORT_ERR', exitCode: 130 });
    err.name = 'AbortError';
    return err;
  };
  if (signal?.aborted) {
    throw makeAbortError();
  }

  // Proves the descriptor was written by this child, not left behind by an earlier process with its PID.
  const launchNonce = crypto.randomBytes(16).toString('hex');
  const baseEnv = opts.baseEnv || process.env;
  const token = opts.token || baseEnv.HM_REMOTE_TOKEN;
  const childEnv = {
    ...scrubRemoteEnv(baseEnv),
    // Keep command deprecation notices out of the child session.
    HM_NO_DEPRECATION: '1',
    ...(token ? { HM_REMOTE_TOKEN: token } : {}),
    HM_NO_WELCOME: baseEnv.HM_NO_WELCOME ?? '1',
    TERM: baseEnv.TERM && baseEnv.TERM !== 'dumb' ? baseEnv.TERM : 'xterm-256color',
    ...opts.env,
    ...(opts.suppressTelemetry ? { HM_NO_TELEMETRY: '1' } : {}),
    HM_REMOTE_LAUNCH_NONCE: launchNonce,
  };

  let stderrTail = '';
  const child = spawn(process.execPath, args, {
    detached: true,
    shell: false,
    windowsHide: true,
    env: childEnv,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    stdio: ['ignore', 'ignore', 'pipe'],
  });

  opts.onChild?.(child);

  const killChildQuietly = () => {
    try {
      child.kill('SIGTERM');
    } catch { /* child already exited */ }
    if (child.exitCode === null && child.signalCode === null) {
      const escalate = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch { /* child already exited */ }
      }, opts.killGraceMs || 3000);
      child.once('exit', () => clearTimeout(escalate));
    }
    try {
      child.stderr?.removeAllListeners('data');
      child.stderr?.destroy();
    } catch { /* best-effort stderr teardown */ }
  };
  const onAbort = () => {
    killChildQuietly();
  };
  signal?.addEventListener?.('abort', onAbort, { once: true });

  let exited = false;
  let exitCode = null;
  let spawnErr = null;
  child.stderr?.on('data', (chunk) => {
    if (stderrTail.length < 4096) {
      stderrTail += String(chunk).slice(0, 4096 - stderrTail.length);
    }
  });
  child.on('error', (err) => {
    spawnErr = err;
    exited = true;
  });
  child.on('exit', (code) => {
    exitCode = code;
    exited = true;
  });

  const expectedFile = getSessionDescriptorPath(sessionDir, child.pid);
  const deadline = Date.now() + timeoutMs;

  try {
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        killChildQuietly();
        throw makeAbortError();
      }
      if (spawnErr) {
        throw new Error(`Failed to spawn headless hm remote session: ${spawnErr.message}`);
      }
      if (exited) {
        // Exit can precede the Windows owner-check diagnostic (#1488). A descendant
        // can inherit stderr, so bound the drain and never extend the startup budget.
        const pipe = child.stderr;
        if (pipe && !pipe.closed && !pipe.readableEnded) {
          await new Promise((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              pipe.off('close', finish);
              resolve(undefined);
            };
            const timer = setTimeout(finish, Math.min(1000, deadline - Date.now()));
            pipe.once('close', finish);
          });
          pipe.destroy();
        }
        if (signal?.aborted) throw makeAbortError();
        throw new Error(
          `Headless hm remote session exited prematurely (code ${exitCode ?? '?'}): ${stderrTail.trim() || 'no output'}`
        );
      }
      const found = readSessionDescriptor(expectedFile);
      const desc = found?.launchNonce === launchNonce ? found : null;
      // With --http, the descriptor alone is not readiness: the listener must accept a loopback connect.
      let listening = true;
      if (desc && desc.pid === child.pid && desc.httpUrl) {
        try {
          listening = await probeListener(desc.httpHost, desc.httpPort, Math.min(250, Math.max(1, deadline - Date.now())));
        } catch (err) {
          // A throwing probe must not leak the detached child.
          killChildQuietly();
          throw err;
        }
      }
      // The probe is async: an abort during it already sent SIGTERM, so never return that child as live.
      if (signal?.aborted) {
        killChildQuietly();
        throw makeAbortError();
      }
      if (desc && desc.pid === child.pid && listening) {
        child.stderr?.removeAllListeners('data');
        child.stderr?.destroy();
        child.unref();
        const { launchNonce: _nonce, ...session } = desc;
        return session;
      }
      await new Promise((r) => setTimeout(r, 40));
    }

    killChildQuietly();
    throw new Error(`Timed out waiting for headless hm remote session (PID ${child.pid}) to become ready`);
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
  }
}

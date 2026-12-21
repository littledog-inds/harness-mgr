// Zero-daemon stdio RPC client & target dispatcher for SSH, WSL, Docker, and URL fleet targets (#676).
// Enforces:
// - Strict HM_NO_REMOTE / remoteControlEnabled kill-switch across all transports
// - SSH hardening: -a -o ForwardAgent=no -o BatchMode=yes -o ClearAllForwardings=yes -T --
// - shell: false everywhere + CWD-safe binary resolution + scrubbed child env
// - Never wakes stopped WSL2 distros unless explicitly targeted (wakeStopped: true)
// - OSC-52 / terminal escape sanitization on every returned payload

import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { assertRemoteControlEnabled, getRemoteDisableReason, readRemoteControlConfig, scrubRemoteEnv } from '../remote/policy.js';
import { callRemote, resolveRemoteTarget } from '../remote/client.js';
import { READONLY_ALLOWED_METHODS } from '../remote/protocol.js';
import { sanitizeRemotePayload, sanitizeRemoteString } from '../remote/sanitize.js';
import { resolveSafeExternalCommand } from '../safe-env.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../win-system-root.js';
import { terminateChildProcess } from '../subprocess.js';
import {
  DEFAULT_URL_TOKEN_ENV,
  FLEET_DISTRO_RE,
  FLEET_DOCKER_NAME_RE,
  validateRemoteHmCommand,
  validateSshHost,
} from './registry.js';

/**
 * Scrub all `HM_REMOTE_*` credentials (which covers every valid fleet `--token-env`) plus any
 * explicit extra env names case-insensitively before spawning a transport child.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ extraScrubEnv?: Iterable<string> }} [opts]
 * @returns {Record<string, string | undefined>}
 */
function buildScrubbedTransportEnv(env, opts = {}) {
  const childEnv = scrubRemoteEnv(env);
  if (opts.extraScrubEnv) {
    const blockLower = new Set();
    for (const name of opts.extraScrubEnv) {
      if (typeof name === 'string' && name.trim()) blockLower.add(name.trim().toLowerCase());
    }
    if (blockLower.size > 0) {
      for (const key of Object.keys(childEnv)) {
        if (blockLower.has(key.toLowerCase())) delete childEnv[key];
      }
    }
  }
  return childEnv;
}

export const FLEET_SSH_ARGS = Object.freeze([
  '-a', '-o', 'ForwardAgent=no', '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes', '-T', '--',
]);

export const DEFAULT_STDIO_RPC_TIMEOUT_MS = 15_000;
export const MAX_STDIO_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_CAPTURE_BYTES = 8 * 1024;

/**
 * Resolve trusted `wsl.exe` ONLY from the authoritative NT kernel Windows system root
 * (`\\?\GLOBALROOT\SystemRoot`, never mutable `SystemRoot`/`windir` env vars or PATH/CWD).
 *
 * @param {{ fs?: typeof fs, resolveSystemRoot?: () => string | null }} [opts]
 * @returns {string | null}
 */
export function resolveFleetWslExe(opts = {}) {
  const fsOps = opts.fs || fs;
  const sysRoot =
    typeof opts.resolveSystemRoot === 'function'
      ? opts.resolveSystemRoot()
      : resolveAuthoritativeWindowsSystemRoot(opts.fs ? { fs: opts.fs } : {});
  if (!sysRoot || !path.win32.isAbsolute(sysRoot)) return null;
  for (const dir of ['System32', 'Sysnative']) {
    const candidate = path.win32.join(sysRoot, dir, 'wsl.exe');
    try {
      if (fsOps.statSync(candidate).isFile()) return candidate;
    } catch {
      // Try next system directory.
    }
  }
  return null;
}

/**
 * Build the shell-free subprocess invocation for a stdio fleet target (`ssh`, `wsl`, or `docker`).
 * Always checks the remote-control kill-switch first and enforces SSH agent-forwarding / batch guards.
 *
 * @param {import('./registry.js').FleetHostEntry} target
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   config?: any,
 *   platform?: string,
 *   readonly?: boolean,
 *   receivePush?: boolean,
 *   doctorFix?: boolean,
 *   fsOps?: typeof fs,
 *   resolveCommand?: (cmdName: string, opts?: any) => string | null,
 *   resolveWslExe?: (opts?: any) => string | null,
 *   configDir?: string,
 *   filePath?: string,
 *   extraScrubEnv?: Iterable<string>,
 *   skipRegistryScrubLookup?: boolean,
 * }} [opts]
 * @returns {{ command: string, args: string[], env: Record<string, string | undefined>, shell: false }}
 */
export function buildFleetTransportCommand(target, opts = {}) {
  const env = opts.env || process.env;
  assertRemoteControlEnabled({ env, config: opts.config });
  if (!target || typeof target !== 'object') {
    throw Object.assign(new Error('Invalid fleet target.'), { code: 'INVALID_TARGET', exitCode: 2 });
  }
  const platform = opts.platform || process.platform;
  const fsOps = opts.fsOps || fs;
  const resolveCmd =
    typeof opts.resolveCommand === 'function'
      ? opts.resolveCommand
      : (/** @type {string} */ cmd) => resolveSafeExternalCommand(cmd, { env, platform, fs: fsOps });
  const resolveWsl =
    typeof opts.resolveWslExe === 'function'
      ? opts.resolveWslExe
      : () => resolveFleetWslExe({ fs: fsOps });

  const readonly = opts.readonly === true;
  const hmCheck = validateRemoteHmCommand(/** @type {any} */ (target).remoteHm);
  if (!hmCheck.ok) {
    throw Object.assign(new Error(hmCheck.error), { code: 'INVALID_TARGET', exitCode: 2 });
  }
  const serveArgs = [hmCheck.remoteHm, 'remote', 'serve', '--stdio', ...(opts.receivePush ? ['--receive-push'] : []), ...(readonly ? ['--readonly'] : [])];
  const childEnv = buildScrubbedTransportEnv(env, opts);

  if (opts.doctorFix === true) {
    if (readonly || opts.receivePush || target.kind !== 'ssh') throw new Error('Doctor fixes need a dedicated SSH session');
    serveArgs.push('--fix');
  }
  if (target.kind === 'ssh') {
    const hostCheck = validateSshHost(target.host);
    if (!hostCheck.ok) {
      throw Object.assign(new Error(hostCheck.error), { code: 'INVALID_TARGET', exitCode: 2 });
    }
    const sshBin = resolveCmd('ssh', { env, platform, fs: fsOps });
    if (!sshBin) {
      throw Object.assign(new Error('OpenSSH client (`ssh`) was not found in trusted PATH directories.'), {
        code: 'SSH_UNAVAILABLE',
        exitCode: 1,
      });
    }
    return {
      command: sshBin,
      args: [
        ...FLEET_SSH_ARGS,
        hostCheck.host,
        ...serveArgs,
      ],
      env: childEnv,
      shell: false,
    };
  }

  if (target.kind === 'wsl') {
    if (!target.distro || target.distro.startsWith('-') || !FLEET_DISTRO_RE.test(target.distro)) {
      throw Object.assign(new Error(`Invalid WSL distro "${sanitizeRemoteString(target.distro)}".`), {
        code: 'INVALID_TARGET',
        exitCode: 2,
      });
    }
    if (platform !== 'win32') {
      throw Object.assign(new Error('WSL fleet targets can only be dispatched from a Windows host.'), {
        code: 'WSL_UNAVAILABLE',
        exitCode: 1,
      });
    }
    const wslBin = resolveWsl({ env, fs: fsOps });
    if (!wslBin) {
      throw Object.assign(new Error('Trusted `wsl.exe` was not found in the Windows system directory.'), {
        code: 'WSL_UNAVAILABLE',
        exitCode: 1,
      });
    }
    return {
      command: wslBin,
      args: ['-d', target.distro, '--', ...serveArgs],
      env: childEnv,
      shell: false,
    };
  }

  if (target.kind === 'docker') {
    if (!target.container || target.container.startsWith('-') || !FLEET_DOCKER_NAME_RE.test(target.container)) {
      throw Object.assign(new Error(`Invalid Docker container "${sanitizeRemoteString(target.container)}".`), {
        code: 'INVALID_TARGET',
        exitCode: 2,
      });
    }
    const dockerBin = resolveCmd('docker', { env, platform, fs: fsOps });
    if (!dockerBin) {
      throw Object.assign(new Error('Docker CLI (`docker`) was not found in trusted PATH directories.'), {
        code: 'DOCKER_UNAVAILABLE',
        exitCode: 1,
      });
    }
    return {
      command: dockerBin,
      args: ['exec', '-i', target.container, ...serveArgs],
      env: childEnv,
      shell: false,
    };
  }

  throw Object.assign(new Error(`Target kind "${sanitizeRemoteString(target.kind)}" does not use stdio transport.`), {
    code: 'UNSUPPORTED_TRANSPORT',
    exitCode: 2,
  });
}

/**
 * Check whether a WSL distro is currently running using `wsl.exe --list --verbose` (never wakes stopped distros).
 *
 * @param {string} distro
 * @param {{
 *   signal?: AbortSignal | null,
 *   wslExe?: string | null,
 *   listWslDistros?: (opts?: any) => Promise<any>,
 * }} [opts]
 * @returns {Promise<{ available: boolean, found: boolean, running: boolean, state: string | null }>}
 */
export async function checkWslDistroRunning(distro, opts = {}) {
  const listFn =
    typeof opts.listWslDistros === 'function'
      ? opts.listWslDistros
      : (await import('../wsl.js')).listWslDistros;
  const info = await listFn({ signal: opts.signal, ...(opts.wslExe ? { wslExe: opts.wslExe } : {}) });
  if (!info?.available) {
    return { available: false, found: false, running: false, state: null };
  }
  const needle = String(distro || '').toLowerCase();
  const match = (Array.isArray(info.distros) ? info.distros : []).find(
    (d) => typeof d?.name === 'string' && d.name.toLowerCase() === needle
  );
  if (!match) return { available: true, found: false, running: false, state: null };
  const state = typeof match.state === 'string' ? match.state.trim() : null;
  return { available: true, found: true, running: Boolean(state && /^running$/i.test(state)), state };
}

function makeAbortError() {
  return Object.assign(new Error('Operation cancelled'), { name: 'AbortError', code: 'ABORT_ERR', exitCode: 130 });
}

/**
 * Parse and validate one JSON-RPC 2.0 response line from a stdio transport peer.
 *
 * @param {string} line
 * @param {string} kind
 * @returns {{ key: string, ok: boolean, value?: any, error?: Error } | null}
 */
function parseStdioResponseLine(line, kind) {
  /** @type {any} */
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return null;
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return null;
  const key = String(msg.id);
  const hasError = Object.prototype.hasOwnProperty.call(msg, 'error') && msg.error !== undefined;
  const hasResult = Object.prototype.hasOwnProperty.call(msg, 'result');
  if (msg.jsonrpc !== '2.0' || (!hasError && !hasResult) || (hasError && hasResult)) {
    return {
      key,
      ok: false,
      error: Object.assign(new Error(`Invalid JSON-RPC response from ${kind} transport.`), {
        code: 'INVALID_RPC_RESPONSE',
        exitCode: 1,
      }),
    };
  }
  if (hasError) {
    if (
      !msg.error ||
      typeof msg.error !== 'object' ||
      Array.isArray(msg.error) ||
      typeof msg.error.code !== 'number' ||
      !Number.isFinite(msg.error.code) ||
      typeof msg.error.message !== 'string'
    ) {
      return {
        key,
        ok: false,
        error: Object.assign(new Error(`Malformed JSON-RPC error object from ${kind} transport.`), {
          code: 'INVALID_RPC_RESPONSE',
          exitCode: 1,
        }),
      };
    }
    const errMsg = sanitizeRemoteString(msg.error.message, { multiline: false }) || 'Remote RPC failed';
    const errCode = typeof msg.error.data?.code === 'string' ? msg.error.data.code : 'REMOTE_RPC_ERROR';
    return { key, ok: false, error: Object.assign(new Error(errMsg), { code: errCode, rpcCode: msg.error.code }) };
  }
  return { key, ok: true, value: sanitizeRemotePayload(msg.result, { multiline: true }) };
}

/**
 * Wire NDJSON JSON-RPC 2.0 request/response framing onto an already-spawned stdio child process.
 *
 * @param {any} child
 * @param {{
 *   kind: string,
 *   command: string,
 *   args: string[],
 *   env: Record<string, string | undefined>,
 *   config?: any,
 *   platform: string,
 *   isRealSpawn: boolean,
 *   signal?: AbortSignal | null,
 *   readCfg: () => any,
 *   startRevocation: any,
 * }} ctx
 */
function createStdioRpcChannel(child, ctx) {
  let closed = false;
  let exited = false;
  let seq = 0;
  let stdoutBuf = Buffer.alloc(0);
  let stderrText = '';
  /** @type {Map<string, { resolve: (val: any) => void, reject: (err: Error) => void, cleanup: () => void }>} */
  const pending = new Map();

  const failAll = (/** @type {Error} */ err) => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.cleanup();
      entry.reject(err);
    }
  };

  const formatExitError = (/** @type {string} */ fallback) => {
    const cleanStderr = sanitizeRemoteString(stderrText, { multiline: false }).trim();
    const detail = cleanStderr ? `: ${cleanStderr.slice(0, 300)}` : '';
    return Object.assign(new Error(`${fallback}${detail}`), { code: 'STDIO_TRANSPORT_ERROR', exitCode: 1 });
  };

  child.stdin?.on?.('error', (err) => {
    closed = true;
    failAll(
      Object.assign(new Error(`Failed to write to ${ctx.kind} stdio transport: ${sanitizeRemoteString(err?.message || err)}`), {
        code: 'WRITE_ERROR',
      })
    );
  });

  child.stderr?.on('data', (chunk) => {
    if (Buffer.byteLength(stderrText, 'utf8') >= MAX_STDERR_CAPTURE_BYTES) return;
    stderrText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
  });

  child.stdout?.on('data', (chunk) => {
    if (closed) return;
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    stdoutBuf = stdoutBuf.length === 0 ? chunkBuf : Buffer.concat([stdoutBuf, chunkBuf]);
    while (stdoutBuf.length > 0) {
      const nlIdx = stdoutBuf.indexOf(0x0a);
      if (nlIdx === -1) {
        if (stdoutBuf.length > MAX_STDIO_RESPONSE_BYTES) {
          closed = true;
          failAll(Object.assign(new Error('Remote stdio response exceeded safety byte limit.'), { code: 'RESPONSE_TOO_LARGE' }));
          void close();
        }
        return;
      }
      if (nlIdx > MAX_STDIO_RESPONSE_BYTES) {
        closed = true;
        failAll(Object.assign(new Error('Remote stdio response exceeded safety byte limit.'), { code: 'RESPONSE_TOO_LARGE' }));
        void close();
        return;
      }
      const line = stdoutBuf.subarray(0, nlIdx).toString('utf8').trim();
      stdoutBuf = stdoutBuf.subarray(nlIdx + 1);
      if (!line) continue;
      const parsed = parseStdioResponseLine(line, ctx.kind);
      if (!parsed) continue;
      const entry = pending.get(parsed.key);
      if (!entry) continue;
      pending.delete(parsed.key);
      entry.cleanup();
      const disableReason =
        getRemoteDisableReason({ env: ctx.env, config: ctx.config }) ||
        (ctx.readCfg()?.remoteControlRevocation !== ctx.startRevocation
          ? 'Remote control was switched off during the session.'
          : null);
      if (disableReason) {
        const disabledErr = Object.assign(new Error(disableReason), { code: 'REMOTE_DISABLED', exitCode: 2 });
        entry.reject(disabledErr);
        closed = true;
        failAll(disabledErr);
        void close();
        return;
      }
      if (parsed.ok) entry.resolve(parsed.value);
      else entry.reject(parsed.error);
    }
  });

  child.on('error', (err) => {
    closed = true;
    exited = true;
    failAll(Object.assign(new Error(`Failed to launch ${ctx.kind} transport: ${sanitizeRemoteString(err?.message || err)}`), { code: 'SPAWN_ERROR' }));
  });

  child.on('close', (code, sig) => {
    closed = true;
    exited = true;
    const reason = sig ? `Remote ${ctx.kind} transport terminated by ${sig}` : `Remote ${ctx.kind} transport exited with code ${code ?? 'unknown'}`;
    failAll(formatExitError(reason));
  });

  /**
   * Send one JSON-RPC 2.0 request over stdin and return the sanitized result.
   *
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {{ timeoutMs?: number, signal?: AbortSignal | null }} [callOpts]
   * @returns {Promise<any>}
   */
  function call(method, params = {}, callOpts = {}) {
    assertRemoteControlEnabled({ env: ctx.env, config: ctx.config });
    if (ctx.readCfg()?.remoteControlRevocation !== ctx.startRevocation) {
      return Promise.reject(Object.assign(new Error('Remote control was switched off during the session.'), { code: 'REMOTE_DISABLED', exitCode: 2 }));
    }
    if (closed) return Promise.reject(formatExitError(`Remote ${ctx.kind} stdio transport is closed`));
    const callSignal = callOpts.signal || ctx.signal || null;
    if (callSignal?.aborted) return Promise.reject(makeAbortError());

    const timeoutMs = Math.max(200, Math.floor(Number(callOpts.timeoutMs) || DEFAULT_STDIO_RPC_TIMEOUT_MS));
    const id = `rpc-${++seq}`;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!pending.has(id)) return;
        pending.delete(id);
        cleanup();
        reject(makeAbortError());
      };
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        cleanup();
        reject(Object.assign(new Error(`Remote stdio RPC "${sanitizeRemoteString(method)}" timed out after ${timeoutMs}ms`), { code: 'RPC_TIMEOUT' }));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        callSignal?.removeEventListener('abort', onAbort);
      };
      pending.set(id, { resolve, reject, cleanup });
      callSignal?.addEventListener('abort', onAbort, { once: true });
      try {
        child.stdin?.write(payload);
      } catch (err) {
        pending.delete(id);
        cleanup();
        reject(Object.assign(new Error(`Failed to write to ${ctx.kind} stdio transport: ${sanitizeRemoteString(err?.message || err)}`), { code: 'WRITE_ERROR' }));
      }
    });
  }

  async function close() {
    if (closed && exited) return;
    closed = true;
    failAll(Object.assign(new Error('Remote stdio client closed.'), { code: 'CLIENT_CLOSED' }));
    try {
      child.stdin?.end();
    } catch {
      // Ignore already-closed stdin during teardown.
    }
    if (!exited) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          child.off?.('close', done);
          resolve(undefined);
        };
        const timer = setTimeout(done, 150);
        timer.unref?.();
        child.once?.('close', done);
      });
    }
    if (!exited) {
      terminateChildProcess(child, { isWin: ctx.platform === 'win32', isRealSpawn: ctx.isRealSpawn });
    }
  }

  return { call, close, command: ctx.command, args: ctx.args };
}

/**
 * Open an ephemeral NDJSON JSON-RPC 2.0 client over an SSH, WSL, or Docker stdio subprocess.
 *
 * @param {import('./registry.js').FleetHostEntry} target
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   config?: any,
 *   platform?: string,
 *   readonly?: boolean,
 *   receivePush?: boolean,
 *   doctorFix?: boolean,
 *   wakeStopped?: boolean,
 *   signal?: AbortSignal | null,
 *   fsOps?: typeof fs,
 *   spawnFn?: typeof nodeSpawn,
 *   resolveCommand?: (cmdName: string, opts?: any) => string | null,
 *   resolveWslExe?: (opts?: any) => string | null,
 *   listWslDistros?: (opts?: any) => Promise<any>,
 *   readControlConfig?: () => any,
 *   configDir?: string,
 *   filePath?: string,
 *   extraScrubEnv?: Iterable<string>,
 *   skipRegistryScrubLookup?: boolean,
 * }} [opts]
 * @feature remote-control
 * @feature subprocess
 * @boundary Spawns shell-free (shell: false) ssh/wsl/docker stdio RPC subprocesses with scrubbed env, SSH ForwardAgent=no/BatchMode=yes, stopped-WSL guard, and OSC-52 response sanitization.
 */
export async function openStdioRpcClient(target, opts = {}) {
  const env = opts.env || process.env;
  assertRemoteControlEnabled({ env, config: opts.config });
  if (opts.signal?.aborted) throw makeAbortError();

  const spec = buildFleetTransportCommand(target, opts);
  if (target.kind === 'wsl' && opts.wakeStopped !== true) {
    const status = await checkWslDistroRunning(target.distro, {
      signal: opts.signal,
      wslExe: spec.command,
      listWslDistros: opts.listWslDistros,
    });
    if (!status.available) {
      throw Object.assign(new Error('WSL is not available on this host.'), { code: 'WSL_UNAVAILABLE', exitCode: 1 });
    }
    if (!status.found) {
      throw Object.assign(new Error(`WSL distro "${sanitizeRemoteString(target.distro)}" was not found.`), {
        code: 'WSL_DISTRO_NOT_FOUND',
        exitCode: 1,
      });
    }
    if (!status.running) {
      throw Object.assign(
        new Error(
          `WSL distro "${sanitizeRemoteString(target.distro)}" is ${status.state || 'Stopped'}; refusing to wake it automatically.`
        ),
        { code: 'WSL_DISTRO_STOPPED', exitCode: 1 }
      );
    }
  }

  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : nodeSpawn;
  const isRealSpawn = spawnFn === nodeSpawn;
  const readCfg = typeof opts.readControlConfig === 'function' ? opts.readControlConfig : readRemoteControlConfig;
  const startRevocation = readCfg()?.remoteControlRevocation;

  const platform = opts.platform || process.platform;
  const child = spawnFn(spec.command, spec.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
    detached: platform !== 'win32',
    env: spec.env,
  });

  return createStdioRpcChannel(child, {
    kind: target.kind,
    command: spec.command,
    args: spec.args,
    env,
    config: opts.config,
    platform,
    isRealSpawn,
    signal: opts.signal,
    readCfg,
    startRevocation,
  });
}

/**
 * Dispatch a single RPC call against any fleet host target (`ssh`, `wsl`, `docker`, or `url`).
 * Enforces the kill-switch and OSC-52 sanitization across every transport.
 *
 * @param {import('./registry.js').FleetHostEntry} target
 * @param {string} method
 * @param {Record<string, any>} [params]
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   config?: any,
 *   platform?: string,
 *   readonly?: boolean,
 *   wakeStopped?: boolean,
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   fsOps?: typeof fs,
 *   spawnFn?: typeof nodeSpawn,
 *   resolveCommand?: (cmdName: string, opts?: any) => string | null,
 *   resolveWslExe?: (opts?: any) => string | null,
 *   listWslDistros?: (opts?: any) => Promise<any>,
 *   callRemoteFn?: typeof callRemote,
 *   resolveRemoteTargetFn?: typeof resolveRemoteTarget,
 *   readControlConfig?: () => any,
 *   configDir?: string,
 *   filePath?: string,
 *   extraScrubEnv?: Iterable<string>,
 *   skipRegistryScrubLookup?: boolean,
 * }} [opts]
 * @returns {Promise<any>}
 */
export async function callFleetTarget(target, method, params = {}, opts = {}) {
  const env = opts.env || process.env;
  assertRemoteControlEnabled({ env, config: opts.config });

  if (target.kind === 'url') {
    if (opts.readonly === true && !READONLY_ALLOWED_METHODS.has(method)) {
      throw Object.assign(
        new Error(`Method "${sanitizeRemoteString(method)}" is blocked in read-only mode.`),
        { code: 'READONLY_METHOD_FORBIDDEN', exitCode: 2 }
      );
    }
    const tokenEnvName = target.tokenEnv || DEFAULT_URL_TOKEN_ENV;
    const resolveTarget = typeof opts.resolveRemoteTargetFn === 'function' ? opts.resolveRemoteTargetFn : resolveRemoteTarget;
    let resolvedToken;
    let resolvedTokenFile = null;
    if (target.tokenFile) {
      // An explicit --token-file on the fleet host takes precedence over ambient env vars.
      resolvedTokenFile = target.tokenFile;
    } else {
      const fromEnv = typeof env[tokenEnvName] === 'string' && env[tokenEnvName].trim() ? env[tokenEnvName].trim() : '';
      if (!fromEnv) {
        throw Object.assign(
          new Error(
            `Missing authentication token for fleet host "${sanitizeRemoteString(target.name)}". Set ${tokenEnvName} or re-add with --token-file <path>.`
          ),
          { code: 'MISSING_REMOTE_TOKEN', exitCode: 1 }
        );
      }
      resolvedToken = fromEnv;
    }
    // Pass scrubbed env so resolveRemoteTarget can never fall back to an unrelated ambient HM_REMOTE_TOKEN.
    const safeUrlEnv = scrubRemoteEnv(env);
    const remoteTarget = resolveTarget({
      env: safeUrlEnv,
      url: target.url,
      ...(resolvedToken ? { token: resolvedToken } : {}),
      tokenFile: resolvedTokenFile,
      caFile: target.caFile || null,
      allowInsecureHttp: target.allowInsecureHttp === true,
    });
    const readCfg = typeof opts.readControlConfig === 'function' ? opts.readControlConfig : readRemoteControlConfig;
    const startRevocation = readCfg()?.remoteControlRevocation;
    const callFn = typeof opts.callRemoteFn === 'function' ? opts.callRemoteFn : callRemote;
    const result = await callFn(remoteTarget, method, params, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      env: safeUrlEnv,
    });
    // Recheck local kill-switch and revocation before returning the response.
    const postDisableReason =
      getRemoteDisableReason({ env, config: opts.config }) ||
      (readCfg()?.remoteControlRevocation !== startRevocation
        ? 'Remote control was switched off during the request.'
        : null);
    if (postDisableReason) {
      throw Object.assign(new Error(postDisableReason), { code: 'REMOTE_DISABLED', exitCode: 2 });
    }
    return sanitizeRemotePayload(result, { multiline: true });
  }

  const client = await openStdioRpcClient(target, opts);
  try {
    return await client.call(method, params, { timeoutMs: opts.timeoutMs, signal: opts.signal });
  } finally {
    await client.close();
  }
}

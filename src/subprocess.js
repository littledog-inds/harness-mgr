// Shared subprocess capture helpers with signal-aware exit normalization (Issue #268)
// Always spawns with `shell: false`, explicit argv, bounded output buffers, and process-tree teardown.

import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { resolveWindowsTaskkillExe } from './win-system-exe.js';

const DEFAULT_CAPTURE_TIMEOUT_MS = 4500;
const DEFAULT_MAX_CAPTURE_BYTES = 65536;

/**
 * Normalize a child process exit `(code, signal)` tuple into a deterministic outcome.
 * Signal termination (`code === null, signal !== null`) or missing exit status
 * (`code === null, signal === null`) NEVER maps to exit code `0`.
 *
 * @param {number | null | undefined} code
 * @param {string | null | undefined} [signal]
 * @returns {{ ok: boolean, code: number, signal: string | null }}
 */
export function normalizeExitOutcome(code, signal = null) {
  const normalizedSignal = typeof signal === 'string' && signal.trim() ? signal.trim() : null;
  if (normalizedSignal) {
    const sigTable = /** @type {Record<string, number> | undefined} */ (os.constants?.signals);
    const sigNum = sigTable && typeof sigTable[normalizedSignal] === 'number' ? sigTable[normalizedSignal] : 0;
    const exitCode = sigNum > 0 ? 128 + sigNum : 1;
    return { ok: false, code: exitCode, signal: normalizedSignal };
  }
  if (typeof code === 'number' && Number.isInteger(code)) {
    return { ok: code === 0, code, signal: null };
  }
  return { ok: false, code: 1, signal: null };
}

/**
 * Safely terminate a spawned child process and its process tree without risking
 * PID-reuse group kills after exit. The default is an immediate asynchronous kill that also
 * destroys the child's output streams. `graceMs` asks politely first (SIGTERM, then SIGKILL
 * after `graceMs`; streams stay open for the final output). `sync` kills before returning,
 * for force-exit and cleanup paths that get no further event-loop turn. With `graceMs` on POSIX
 * the return value is the pending SIGKILL timer, so the caller can cancel it.
 *
 * @param {any} child
 * @param {{
 *   isWin?: boolean,
 *   isRealSpawn?: boolean,
 *   processKill?: ((pid: number, signal?: string | number) => boolean) | null,
 *   resolveWindowsTaskkillExe?: (() => string | null) | null,
 *   graceMs?: number,
 *   sync?: boolean,
 *   detached?: boolean,
 *   timeoutMs?: number,
 *   spawnSyncFn?: typeof spawnSync,
 * }} [opts]
 * @feature subprocess
 * @boundary Terminates spawned child process trees using detached POSIX process-group SIGKILL or Windows taskkill /PID /T /F without PID-reuse hazards.
 */
export function terminateChildProcess(child, opts = {}) {
  if (!child) return;
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : process.platform === 'win32';
  const isRealSpawn = opts.isRealSpawn !== false;
  const customProcessKill = typeof opts.processKill === 'function' ? opts.processKill : null;
  const resolveTaskkill =
    typeof opts.resolveWindowsTaskkillExe === 'function'
      ? opts.resolveWindowsTaskkillExe
      : resolveWindowsTaskkillExe;

  // A fake child has no real process: touch only the object (and an injected `processKill`).
  const usesTreeKill = opts.sync === true || typeof opts.graceMs === 'number';
  if (usesTreeKill && !isRealSpawn && (isWin || !customProcessKill)) {
    try {
      child.kill?.(opts.sync === true ? 'SIGKILL' : 'SIGTERM');
    } catch { /* child already exited */ }
    if (opts.sync === true) destroyStreams(child);
    return;
  }
  if (opts.sync === true) {
    killTreeSync(child, { ...opts, isWin, processKill: customProcessKill || process.kill, resolveTaskkill });
    return;
  }
  if (typeof opts.graceMs === 'number') {
    return terminateGracefully(child, { isWin, graceMs: opts.graceMs, processKill: customProcessKill || process.kill, resolveTaskkill });
  }

  const alreadyExited =
    typeof child.exitCode === 'number' || typeof child.signalCode === 'string';
  const hasPositivePid =
    typeof child.pid === 'number' && Number.isInteger(child.pid) && child.pid > 0;
  const isDetachedPosix = !isWin && hasPositivePid && (isRealSpawn || customProcessKill !== null);

  if (isDetachedPosix) {
    // Only signal the detached process group while the leader has not exited/been reaped.
    if (!alreadyExited) {
      const killFn = customProcessKill || process.kill;
      try {
        killFn(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill?.('SIGKILL');
        } catch { /* child already exited */ }
      }
    }
  } else if (!alreadyExited) {
    try {
      if (isRealSpawn && isWin && hasPositivePid) {
        const taskkillExe = resolveTaskkill();
        if (taskkillExe && path.win32.isAbsolute(taskkillExe)) {
          try {
            const tk = spawn(taskkillExe, ['/PID', String(child.pid), '/T', '/F'], {
              shell: false,
              windowsHide: true,
              stdio: 'ignore',
            });
            const fallbackKill = () => {
              if (typeof child.exitCode !== 'number' && typeof child.signalCode !== 'string') {
                try {
                  child.kill?.();
                } catch { /* child already exited */ }
              }
            };
            tk.on('error', fallbackKill);
            tk.on('close', (code) => {
              if (code !== 0) fallbackKill();
            });
            tk.unref?.();
          } catch {
            try {
              child.kill?.();
            } catch { /* child already exited */ }
          }
        } else {
          try {
            child.kill?.();
          } catch { /* child already exited */ }
        }
      } else {
        try {
          child.kill?.(isWin ? undefined : 'SIGKILL');
        } catch { /* child already exited */ }
      }
    } catch {
      try {
        child.kill?.();
      } catch { /* child already exited */ }
    }
  }

  try {
    child.stdout?.destroy?.();
  } catch { /* best-effort stream teardown */ }
  try {
    child.stderr?.destroy?.();
  } catch { /* best-effort stream teardown */ }
  try {
    child.unref?.();
  } catch {
    // Best-effort unref so a killed child handle cannot keep the event loop alive on exit.
  }
}

const hasExited = (child) => typeof child.exitCode === 'number' || typeof child.signalCode === 'string';

function destroyStreams(child) {
  try {
    child.stdout?.destroy?.();
  } catch { /* best-effort stream teardown */ }
  try {
    child.stderr?.destroy?.();
  } catch { /* best-effort stream teardown */ }
}

function killTreeSync(child, { isWin, detached = true, timeoutMs = 2000, processKill, resolveTaskkill, spawnSyncFn = spawnSync }) {
  const killLeader = () => {
    try {
      child.kill?.('SIGKILL');
    } catch { /* child already exited */ }
  };
  if (!hasExited(child) && Number.isInteger(child.pid) && child.pid > 0) {
    try {
      if (isWin) {
        const taskkillExe = resolveTaskkill();
        if (taskkillExe) {
          const res = spawnSyncFn(taskkillExe, ['/PID', String(child.pid), '/T', '/F'], {
            shell: false,
            windowsHide: true,
            stdio: 'ignore',
            timeout: timeoutMs,
          });
          if (res.error || res.status !== 0) killLeader();
        } else {
          killLeader();
        }
      } else if (detached) {
        try {
          processKill(-child.pid, 'SIGKILL');
        } catch (err) {
          if (err?.code !== 'ESRCH') {
            try {
              processKill(child.pid, 'SIGKILL');
            } catch {
              killLeader();
            }
          }
        }
      } else {
        killLeader();
      }
    } catch {
      killLeader();
    }
  }
  destroyStreams(child);
}

function terminateGracefully(child, { isWin, graceMs, processKill, resolveTaskkill }) {
  if (!child.pid) return;
  const killLeader = (signal) => {
    try {
      child.kill?.(signal);
    } catch { /* child already exited */ }
  };
  try {
    if (isWin) {
      const taskkillExe = resolveTaskkill();
      if (!taskkillExe) {
        killLeader();
        return;
      }
      const tk = spawn(taskkillExe, ['/PID', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      tk.on('error', () => killLeader());
      tk.on('close', (code) => {
        if (code !== 0) killLeader();
      });
      return;
    }
    if (hasExited(child)) return;
    try {
      processKill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    let timer = null;
    const clearEscalation = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    child.once?.('exit', clearEscalation);
    timer = setTimeout(() => {
      timer = null;
      child.off?.('exit', clearEscalation);
      if (hasExited(child)) return;
      try {
        processKill(-child.pid, 0);
      } catch (err) {
        if (err?.code !== 'EPERM') return;
      }
      try {
        processKill(-child.pid, 'SIGKILL');
      } catch { /* process group already exited */ }
    }, graceMs);
    timer.unref?.();
    return timer;
  } catch {
    killLeader();
  }
}

/**
 * SIGKILL what is left of a detached POSIX process group, if anything. Call it from the leader's
 * `exit` handler, before the PGID can be reused.
 *
 * @param {number} pgid
 * @feature subprocess
 * @boundary Sends SIGKILL to the surviving members of a detached POSIX process group.
 */
export function killSurvivingProcessGroup(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return;
  try {
    process.kill(-pgid, 0);
  } catch (err) {
    if (err?.code !== 'EPERM') return;
  }
  try {
    process.kill(-pgid, 'SIGKILL');
  } catch { /* process group already exited */ }
}

/**
 * Append a subprocess stream chunk within per-stream and combined byte budgets.
 * @param {Buffer[]} chunks
 * @param {Buffer | string} chunk
 * @param {number} streamLen
 * @param {number} maxStreamBytes
 * @param {number} combinedLen
 * @param {number} maxCombinedBytes
 * @returns {{ added: number, truncated: boolean }}
 */
function appendCaptureChunk(chunks, chunk, streamLen, maxStreamBytes, combinedLen, maxCombinedBytes) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
  let budget = maxStreamBytes - streamLen;
  if (maxCombinedBytes > 0) budget = Math.min(budget, maxCombinedBytes - combinedLen);
  const truncated = buf.length > Math.max(0, budget);
  if (budget <= 0) return { added: 0, truncated };
  const slice = buf.length > budget ? buf.subarray(0, budget) : buf;
  chunks.push(slice);
  return { added: slice.length, truncated };
}

/**
 * Run a subprocess asynchronously with `shell: false`, timeout, `AbortSignal`,
 * Windows hide, bounded stdout/stderr capture, and signal-aware exit handling.
 *
 * @param {string} cmd
 * @param {readonly string[]} [args]
 * @param {{
 *   timeoutMs?: number,
 *   encoding?: string,
 *   signal?: AbortSignal | null,
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   windowsVerbatimArguments?: boolean,
 *   maxStdoutBytes?: number,
 *   maxStderrBytes?: number,
 *   maxCombinedBytes?: number,
 *   unrefTimer?: boolean,
 *   spawn?: typeof spawn,
 *   platform?: string,
 *   processKill?: (pid: number, signal?: string | number) => boolean,
 *   resolveWindowsTaskkillExe?: () => string | null,
 * }} [opts]
 * @returns {Promise<{
 *   ok: boolean,
 *   code: number,
 *   signal: string | null,
 *   stdout: string,
 *   stderr: string,
 *   timedOut: boolean,
 *   aborted: boolean,
 *   truncated?: boolean,
 *   stderrTruncated?: boolean,
 *   error: string | null,
 * }>}
 * @feature subprocess
 * @boundary Spawns asynchronous child processes with shell: false, explicit argv, bounded stdout/stderr buffers, timeout/AbortSignal teardown, and signal-aware exit normalization.
 */
export function captureSubprocess(cmd, args = [], opts = {}) {
  const abortSignal = opts.signal || null;
  if (abortSignal?.aborted) {
    return Promise.resolve({
      ok: false,
      code: -1,
      signal: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: true,
      error: 'aborted',
    });
  }

  const safeTimeout =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.trunc(opts.timeoutMs)
      : DEFAULT_CAPTURE_TIMEOUT_MS;
  const encoding = opts.encoding || 'utf8';
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const isRealSpawn = spawnFn === spawn;
  const isWin = (opts.platform || process.platform) === 'win32';
  const customProcessKill = typeof opts.processKill === 'function' ? opts.processKill : null;
  const resolveTaskkill =
    typeof opts.resolveWindowsTaskkillExe === 'function'
      ? opts.resolveWindowsTaskkillExe
      : resolveWindowsTaskkillExe;
  const maxCombinedBytes =
    Number.isFinite(opts.maxCombinedBytes) && opts.maxCombinedBytes > 0
      ? Math.trunc(opts.maxCombinedBytes)
      : 0;
  const defaultStreamBytes = maxCombinedBytes > 0 ? maxCombinedBytes : DEFAULT_MAX_CAPTURE_BYTES;
  const maxStdoutBytes =
    Number.isFinite(opts.maxStdoutBytes) && opts.maxStdoutBytes > 0
      ? Math.trunc(opts.maxStdoutBytes)
      : defaultStreamBytes;
  const maxStderrBytes =
    Number.isFinite(opts.maxStderrBytes) && opts.maxStderrBytes > 0
      ? Math.trunc(opts.maxStderrBytes)
      : defaultStreamBytes;
  const unrefTimer = Boolean(opts.unrefTimer);

  return new Promise((resolve) => {
    /** @type {any[]} */
    const outChunks = [];
    /** @type {any[]} */
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let combinedLen = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let terminated = false;
    let child = null;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        try {
          abortSignal.removeEventListener?.('abort', onAbort);
        } catch { /* best-effort listener cleanup */ }
      }
    };

    const finish = (code, exitSignal = null, timedOut = false, error = null, aborted = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      const outBuf = Buffer.concat(outChunks);
      const errBuf = Buffer.concat(errChunks);
      const stdout =
        encoding === 'utf16le'
          ? outBuf.includes(0)
            ? outBuf.toString('utf16le')
            : outBuf.toString('utf8')
          : outBuf.toString('utf8');
      const stderr = errBuf.toString('utf8');
      const normSignal = typeof exitSignal === 'string' && exitSignal.trim() ? exitSignal.trim() : null;
      const ok = code === 0 && !normSignal && !timedOut && !aborted && !error;
      resolve({
        ok,
        code,
        signal: normSignal,
        stdout,
        stderr,
        timedOut,
        aborted,
        truncated: stdoutTruncated,
        stderrTruncated,
        error,
      });
    };

    const terminateOnce = () => {
      if (terminated || !child) return;
      terminated = true;
      terminateChildProcess(child, {
        isWin,
        isRealSpawn,
        processKill: customProcessKill,
        resolveWindowsTaskkillExe: resolveTaskkill,
      });
    };

    const onAbort = () => {
      terminateOnce();
      finish(-1, null, false, 'aborted', true);
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        finish(-1, null, false, 'aborted', true);
        return;
      }
      abortSignal.addEventListener?.('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      terminateOnce();
      finish(-1, null, true, 'timeout', false);
    }, safeTimeout);
    if (unrefTimer) {
      timer.unref?.();
    }

    try {
      child = spawnFn(cmd, args, {
        windowsHide: true,
        shell: false,
        detached: !isWin,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: opts.cwd,
        env: opts.env || process.env,
        windowsVerbatimArguments: Boolean(opts.windowsVerbatimArguments),
      });
      if (!child) {
        finish(-1, null, false, 'spawn failed', false);
        return;
      }

      child.on?.('error', (err) => {
        finish(-1, null, false, err?.message || 'spawn error', Boolean(abortSignal?.aborted));
      });
      child.stdout?.on?.('error', () => {});
      child.stderr?.on?.('error', () => {});

      // Guard against synchronous abort triggered during spawnFn()
      if (settled || abortSignal?.aborted) {
        terminateOnce();
        finish(-1, null, false, 'aborted', true);
        return;
      }

      child.stdout?.on?.('data', (d) => {
        if (settled || !d) return;
        const r = appendCaptureChunk(outChunks, d, outLen, maxStdoutBytes, combinedLen, maxCombinedBytes);
        if (r.truncated) stdoutTruncated = true;
        outLen += r.added;
        combinedLen += r.added;
      });

      child.stderr?.on?.('data', (d) => {
        if (settled || !d) return;
        const r = appendCaptureChunk(errChunks, d, errLen, maxStderrBytes, combinedLen, maxCombinedBytes);
        if (r.truncated) stderrTruncated = true;
        errLen += r.added;
        combinedLen += r.added;
      });

      child.on?.('close', (code, exitSignal) => {
        if (abortSignal?.aborted) {
          finish(-1, exitSignal || null, false, 'aborted', true);
          return;
        }
        const outcome = normalizeExitOutcome(code, exitSignal);
        const error = outcome.signal
          ? `terminated by signal ${outcome.signal}`
          : code === null || code === undefined
            ? 'process exited without status code'
            : null;
        finish(outcome.code, outcome.signal, false, error, false);
      });
    } catch (err) {
      finish(-1, null, false, err?.message || String(err), Boolean(abortSignal?.aborted));
    }
  });
}

/**
 * Run a synchronous subprocess capture with `shell: false`, timeout, Windows hide,
 * bounded `maxBuffer`, and signal-aware exit normalization.
 *
 * @param {string} cmd
 * @param {readonly string[]} [args]
 * @param {{
 *   timeoutMs?: number,
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   windowsVerbatimArguments?: boolean,
 *   maxBuffer?: number,
 *   encoding?: string,
 *   spawnSync?: typeof spawnSync,
 * }} [opts]
 * @returns {{
 *   ok: boolean,
 *   code: number,
 *   signal: string | null,
 *   stdout: string,
 *   stderr: string,
 *   timedOut: boolean,
 *   error: string | null,
 * }}
 * @feature subprocess
 * @boundary Spawns synchronous child processes with shell: false, explicit argv, bounded maxBuffer, timeout, and signal-aware exit normalization.
 */
export function captureSubprocessSync(cmd, args = [], opts = {}) {
  const safeTimeout =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.trunc(opts.timeoutMs)
      : DEFAULT_CAPTURE_TIMEOUT_MS;
  const maxBuffer =
    Number.isFinite(opts.maxBuffer) && opts.maxBuffer > 0
      ? Math.trunc(opts.maxBuffer)
      : DEFAULT_MAX_CAPTURE_BYTES;
  const runSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;

  try {
    const res = runSync(cmd, args, {
      shell: false,
      timeout: safeTimeout,
      cwd: opts.cwd,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(opts.windowsVerbatimArguments),
      encoding: opts.encoding || 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer,
      env: opts.env || process.env,
    });
    if (!res) {
      return {
        ok: false,
        code: -1,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error: 'spawnSync failed',
      };
    }
    const stdout = typeof res.stdout === 'string' ? res.stdout : Buffer.isBuffer(res.stdout) ? res.stdout.toString('utf8') : '';
    const stderr = typeof res.stderr === 'string' ? res.stderr : Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : '';
    if (res.error) {
      const timedOut = res.error?.code === 'ETIMEDOUT';
      return {
        ok: false,
        code: -1,
        signal: typeof res.signal === 'string' && res.signal ? res.signal : null,
        stdout,
        stderr,
        timedOut,
        error: res.error?.message || String(res.error),
      };
    }
    const outcome = normalizeExitOutcome(res.status, res.signal);
    const error = outcome.signal
      ? `terminated by signal ${outcome.signal}`
      : res.status === null || res.status === undefined
        ? 'process exited without status code'
        : null;
    return {
      ok: outcome.ok,
      code: outcome.code,
      signal: outcome.signal,
      stdout,
      stderr,
      timedOut: false,
      error,
    };
  } catch (err) {
    return {
      ok: false,
      code: -1,
      signal: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      error: err?.message || String(err),
    };
  }
}

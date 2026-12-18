// Parent-thread coordinator for the persistent Windows coordination-parent verifier worker (#1092).
// Avoids spawning a new PowerShell process on repeated withCacheWipeLock calls while still
// performing live trusted ACL / reparse-point / ancestor verification on every directory change.

import { Worker } from 'node:worker_threads';
import { TRUSTED_POWERSHELL_TIMEOUT_MS } from './remote/win-security.js';

const DEFAULT_WORKER_URL = new URL('./windows-coord-helper-worker.js', import.meta.url);
const SYNC_BUFFER_BYTES = 64 * 1024;

function makeAbortError() {
  const err = Object.assign(new Error('Operation cancelled'), { code: 'ABORT_ERR', exitCode: 130 });
  err.name = 'AbortError';
  return err;
}

/**
 * Parse a `key=value` response returned by the persistent verifier into a Map.
 *
 * @param {string} text
 * @returns {Map<string, string>}
 */
function parseKeyValue(text) {
  const out = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq > 0) out.set(line.slice(0, eq), line.slice(eq + 1).trim());
  }
  return out;
}

/**
 * Stop a verifier worker, giving it a bounded window to close & kill its PowerShell child via
 * its own OS-owned `ChildProcess` handle before forcing worker termination (avoiding saved PID kills).
 *
 * @param {Worker | null} old
 * @param {boolean} immediate
 */
function stopWorkerGracefully(old, immediate) {
  if (!old) return;
  if (immediate) {
    old.terminate().catch(() => {
      /* Termination is best-effort cleanup. */
    });
    return;
  }
  let done = false;
  const finishStop = () => {
    if (done) return;
    done = true;
    clearTimeout(fallbackTimer);
    old.terminate().catch(() => {
      /* Termination is best-effort cleanup. */
    });
  };
  const fallbackTimer = setTimeout(finishStop, 250);
  fallbackTimer.unref?.();
  old.once('exit', finishStop);
  old.on('message', (msg) => {
    if (msg && typeof msg === 'object' && msg.type === 'closed') finishStop();
  });
  try {
    old.postMessage({ type: 'close' });
  } catch {
    finishStop();
  }
}

/**
 * Create a persistent worker-backed verifier supporting both synchronous (`SharedArrayBuffer` +
 * `Atomics.wait`) and asynchronous (`postMessage`) probes over one long-lived PowerShell child.
 *
 * @param {{ workerUrl?: URL | string, timeoutMs?: number }} [opts]
 */
export function createWindowsCoordVerifier({ workerUrl = DEFAULT_WORKER_URL, timeoutMs = TRUSTED_POWERSHELL_TIMEOUT_MS } = {}) {
  /** @type {Worker | null} */
  let worker = null;
  let nextId = 1;
  let foregroundWaiters = 0;
  /** @type {Map<number, { resolve: (m: Map<string, string>) => void, reject: (e: Error) => void, timer: any, cleanup: (() => void) | null, unref: boolean }>} */
  const pendingAsync = new Map();

  const syncWorkerRef = () => {
    if (!worker) return;
    const handle = /** @type {any} */ (worker);
    try {
      if (foregroundWaiters > 0) handle.ref?.();
      else handle.unref?.();
    } catch {
      /* Ref/unref is optional during worker teardown. */
    }
  };

  const reset = (reason, { immediate = false } = {}) => {
    const old = worker;
    worker = null;
    foregroundWaiters = 0;
    stopWorkerGracefully(old, immediate);
    const err = new Error(`Windows identity check failed: ${reason}`);
    for (const [id, item] of pendingAsync.entries()) {
      pendingAsync.delete(id);
      clearTimeout(item.timer);
      item.cleanup?.();
      item.reject(err);
    }
  };

  const ensureWorker = () => {
    if (worker) return worker;
    let w;
    try {
      // Explicit empty execArgv prevents inheriting parent-only flags such as `--input-type=module -e`.
      w = new Worker(workerUrl, {
        execArgv: [],
        ...(workerUrl === DEFAULT_WORKER_URL ? { workerData: { coordWorker: true } } : {}),
      });
    } catch (err) {
      throw Object.assign(new Error(`Windows verifier worker unavailable: ${err?.message || String(err)}`), {
        code: 'HM_COORD_WORKER_UNAVAILABLE',
      });
    }
    w.on('message', (msg) => {
      if (worker !== w || !msg || typeof msg !== 'object') return;
      const item = pendingAsync.get(msg.id);
      if (!item) return;
      pendingAsync.delete(msg.id);
      clearTimeout(item.timer);
      item.cleanup?.();
      if (!item.unref) foregroundWaiters = Math.max(0, foregroundWaiters - 1);
      syncWorkerRef();
      if (msg.ok) item.resolve(parseKeyValue(msg.value));
      else item.reject(new Error(msg.error || 'Windows identity check failed'));
    });
    w.on('error', (err) => {
      if (worker === w) reset(err?.message || 'worker error');
    });
    w.on('exit', (code) => {
      if (worker === w) reset(`worker exited (${code})`);
    });
    worker = w;
    syncWorkerRef();
    return w;
  };

  return {
    /**
     * Run one live verification synchronously using `SharedArrayBuffer` + `Atomics.wait`.
     * Throws on ACL rejection, worker error, or timeout (fail-closed).
     *
     * @param {string} deepest
     * @param {'1' | '2' | string} privateDirs
     * @returns {Map<string, string>}
     */
    verifySync(deepest, privateDirs) {
      if (typeof SharedArrayBuffer !== 'function') {
        throw new Error('SharedArrayBuffer unavailable for persistent Windows verifier.');
      }
      const w = ensureWorker();
      const sab = new SharedArrayBuffer(SYNC_BUFFER_BYTES);
      const ctrl = new Int32Array(sab, 0, 2);
      Atomics.store(ctrl, 0, 0);
      Atomics.store(ctrl, 1, 0);
      w.postMessage({ type: 'probe', deepest, privateDirs, sab, timeoutMs });
      const waitRes = Atomics.wait(ctrl, 0, 0, timeoutMs);
      if (waitRes === 'timed-out') {
        reset('timed out');
        throw new Error('Windows identity check failed: timed out');
      }
      const status = Atomics.load(ctrl, 0);
      const byteLen = Math.min(Math.max(0, Atomics.load(ctrl, 1)), SYNC_BUFFER_BYTES - 8);
      const message = Buffer.from(new Uint8Array(sab, 8, byteLen)).toString('utf8');
      if (status === 1) return parseKeyValue(message);
      throw new Error(message || 'Windows identity check failed');
    },

    /**
     * Run one live verification asynchronously via `postMessage` without blocking the event loop.
     *
     * @param {string} deepest
     * @param {'1' | '2' | string} privateDirs
     * @param {{ signal?: AbortSignal | null, unref?: boolean }} [probeOpts]
     * @returns {Promise<Map<string, string>>}
     */
    verifyAsync(deepest, privateDirs, probeOpts = {}) {
      const signal = probeOpts?.signal ?? null;
      const unref = Boolean(probeOpts?.unref);
      if (signal?.aborted) return Promise.reject(makeAbortError());
      return new Promise((resolve, reject) => {
        let w;
        try {
          w = ensureWorker();
        } catch (err) {
          reject(err);
          return;
        }
        const id = nextId++;
        const timer = setTimeout(() => {
          const item = pendingAsync.get(id);
          if (!item) return;
          pendingAsync.delete(id);
          item.cleanup?.();
          if (!item.unref) foregroundWaiters = Math.max(0, foregroundWaiters - 1);
          reset('timed out');
          reject(new Error('Windows identity check failed: timed out'));
        }, timeoutMs);
        if (unref) timer.unref?.();

        /** @type {{ resolve: any, reject: any, timer: any, cleanup: (() => void) | null, unref: boolean }} */
        const entry = { resolve, reject, timer, cleanup: null, unref };
        if (signal) {
          const onAbort = () => {
            if (!pendingAsync.delete(id)) return;
            clearTimeout(timer);
            entry.cleanup = null;
            if (!unref) foregroundWaiters = Math.max(0, foregroundWaiters - 1);
            syncWorkerRef();
            reject(makeAbortError());
          };
          entry.cleanup = () => {
            try {
              signal.removeEventListener?.('abort', onAbort);
            } catch {
              /* Listener cleanup is best-effort. */
            }
          };
          signal.addEventListener?.('abort', onAbort, { once: true });
        }
        pendingAsync.set(id, entry);
        if (!unref) foregroundWaiters += 1;
        syncWorkerRef();
        try {
          w.postMessage({ type: 'probe', id, deepest, privateDirs, timeoutMs });
        } catch (err) {
          pendingAsync.delete(id);
          clearTimeout(timer);
          entry.cleanup?.();
          if (!unref) foregroundWaiters = Math.max(0, foregroundWaiters - 1);
          reset(err?.message || 'worker postMessage failed');
          reject(err);
        }
      });
    },

    close(closeOpts = {}) {
      if (worker) reset('closed', closeOpts);
    },
  };
}

/** @type {ReturnType<typeof createWindowsCoordVerifier> | null} */
let defaultVerifier = null;
let exitHookInstalled = false;

export function getDefaultWindowsCoordVerifier() {
  if (!defaultVerifier) {
    defaultVerifier = createWindowsCoordVerifier();
    if (!exitHookInstalled) {
      exitHookInstalled = true;
      process.once('exit', () => {
        defaultVerifier?.close({ immediate: true });
      });
    }
  }
  return defaultVerifier;
}

export function closeDefaultWindowsCoordVerifier() {
  defaultVerifier?.close();
  defaultVerifier = null;
}

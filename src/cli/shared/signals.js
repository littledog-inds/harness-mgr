import { setMaxListeners } from 'node:events';
import { hasActiveProtectedSwap, runForceExitHooks } from '../../runtime-lifecycle.js';
import { INTERRUPT_NOTICE } from './constants.js';

/**
 * Create a standard AbortError instance compatible with Node.js 20+.
 *
 * @param {string} [message]
 * @returns {Error}
 */
export function createAbortError(message = 'Operation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/**
 * Return true when an error represents an AbortSignal cancellation.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isAbortError(err) {
  if (!err || typeof err !== 'object') return false;
  const e = /** @type {{ name?: unknown, code?: unknown }} */ (err);
  return e.name === 'AbortError' || e.code === 'ABORT_ERR';
}

/**
 * Throw an AbortError immediately if `signal` is already aborted.
 *
 * @param {AbortSignal | null | undefined} signal
 */
export function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError('Operation aborted');
  }
}

/**
 * Race a promise against an optional AbortSignal so non-abort-aware async operations
 * settle promptly with AbortError on cancellation without leaking abort listeners or
 * causing unhandled rejections from late-settling work.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<T>}
 */
export function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(createAbortError('Operation aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(createAbortError('Operation aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Install uniform SIGINT/SIGTERM/SIGHUP cancellation handlers for signal-aware non-TUI CLI commands.
 * 1st SIGINT (exit 130), SIGTERM (exit 143), or SIGHUP (exit 129, POSIX only) prints a concise stderr
 * notice and aborts `controller`. SIGHUP is not trapped on Windows, where Node raises it for a closed
 * console window and the OS ends the process regardless.
 * Any subsequent SIGINT/SIGTERM/SIGHUP while cancellation is already in progress skips remaining cleanup,
 * invokes registered force-exit hooks (e.g. SIGKILLing active streaming process groups), and exits immediately
 * unless a protected atomic swap is active (in which case force-exit is deferred until the swap finishes).
 *
 * @param {AbortController} controller
 * @param {{
 *   signalTarget?: { on: Function, off?: Function, removeListener?: Function },
 *   stderr?: { write: (chunk: string) => unknown },
 *   exitFn?: (code: number) => unknown,
 *   onForceExit?: () => unknown,
 *   runGlobalHooks?: boolean,
 *   platform?: string,
 * }} [opts]
 * @returns {{
 *   getCancelExitCode: () => number | null,
 *   getCancelSignal: () => string | null,
 *   cleanup: () => void,
 * }}
 */
export function installCliSignalHandlers(controller, opts = {}) {
  const signalTarget = opts.signalTarget || process;
  const stderr = opts.stderr || process.stderr;
  const exitFn = typeof opts.exitFn === 'function' ? opts.exitFn : (code) => process.exit(code);

  try {
    if (controller?.signal) {
      setMaxListeners(0, controller.signal);
    }
  } catch {
    // Best-effort: custom AbortSignal implementations may reject setMaxListeners.
  }

  let cancelling = false;
  let protectedSwapWarnings = 0;
  let cancelExitCode = null;
  let cancelSignal = null;

  const triggerForceExit = (code) => {
    try {
      if (typeof opts.onForceExit === 'function') opts.onForceExit();
    } catch {
      // Force-exit hook failures must not prevent exiting.
    }
    if (opts.runGlobalHooks !== false) {
      runForceExitHooks();
    }
    exitFn(code);
  };

  const handleSignal = (sigName, exitCode) => {
    if (cancelling) {
      if (hasActiveProtectedSwap() && protectedSwapWarnings === 0) {
        protectedSwapWarnings += 1;
        try {
          stderr.write(
            'Self-update swap in progress — waiting for swap to finish (press Ctrl+C again to force exit anyway)\n'
          );
        } catch {
          // Stderr may already be closed during signal teardown.
        }
        return;
      }
      triggerForceExit(exitCode);
      return;
    }
    cancelling = true;
    cancelExitCode = exitCode;
    cancelSignal = sigName;
    if (!opts.signalTarget) {
      process.exitCode = exitCode;
    }
    try {
      stderr.write(INTERRUPT_NOTICE);
    } catch {
      // Stderr may already be closed during signal teardown.
    }
    if (!controller.signal.aborted) {
      controller.abort(
        createAbortError(
          sigName === 'SIGINT'
            ? 'Interrupted by SIGINT'
            : sigName === 'SIGHUP'
              ? 'Hung up by SIGHUP'
              : 'Terminated by SIGTERM'
        )
      );
    }
  };

  const onSigint = () => handleSignal('SIGINT', 130);
  const onSigterm = () => handleSignal('SIGTERM', 143);
  const onSighup = () => handleSignal('SIGHUP', 129);
  const trapSighup = (opts.platform || process.platform) !== 'win32';

  signalTarget.on('SIGINT', onSigint);
  signalTarget.on('SIGTERM', onSigterm);
  if (trapSighup) signalTarget.on('SIGHUP', onSighup);

  const detach = (ev, fn) => {
    if (typeof signalTarget.off === 'function') {
      signalTarget.off(ev, fn);
    } else if (typeof signalTarget.removeListener === 'function') {
      signalTarget.removeListener(ev, fn);
    }
  };

  return {
    getCancelExitCode: () => cancelExitCode,
    getCancelSignal: () => cancelSignal,
    cleanup: () => {
      detach('SIGINT', onSigint);
      detach('SIGTERM', onSigterm);
      if (trapSighup) detach('SIGHUP', onSighup);
    },
  };
}

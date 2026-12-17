export const DUMB_TERMINAL_FALLBACK_HINT =
  'TERM=dumb detected — falling back to plain status output. Set TERM=xterm-256color for the interactive TUI.';

/**
 * Return true when the environment declares a non-cursor-addressable dumb terminal (`TERM=dumb`).
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {unknown} [_stdout]
 * @returns {boolean}
 */
export function isDumbTerminal(env = process.env, _stdout = process.stdout) {
  return String(env?.TERM || '').trim().toLowerCase() === 'dumb';
}

/** @type {Set<() => unknown>} */
const forceExitHooks = new Set();
let activeProtectedSwapCount = 0;

/**
 * Mark a non-interruptible atomic swap section as active so a 2nd Ctrl+C defers
 * force-exit instead of killing a mid-swap installer and leaving hm partially replaced.
 * Returns an idempotent release function.
 *
 * @returns {() => void}
 */
export function beginProtectedSwap() {
  activeProtectedSwapCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeProtectedSwapCount = Math.max(0, activeProtectedSwapCount - 1);
  };
}

/**
 * Return true while a non-interruptible atomic swap is currently in flight.
 *
 * @returns {boolean}
 */
export function hasActiveProtectedSwap() {
  return activeProtectedSwapCount > 0;
}

/**
 * Register a synchronous cleanup callback invoked immediately before force-exit
 * (e.g. killing active detached streaming child process groups on 2nd Ctrl+C).
 *
 * @param {() => unknown} fn
 * @returns {() => void}
 */
export function registerForceExitHook(fn) {
  if (typeof fn !== 'function') return () => {};
  forceExitHooks.add(fn);
  return () => {
    forceExitHooks.delete(fn);
  };
}

/**
 * Run all registered force-exit hooks safely without throwing.
 */
export function runForceExitHooks() {
  for (const fn of Array.from(forceExitHooks)) {
    try {
      fn();
    } catch {
      // Best-effort exit hook; never block teardown.
    }
  }
}

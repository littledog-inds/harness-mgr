// Async polling and timing helpers for tests (#264).

const TIMEOUT_SENTINEL = Symbol('waitForTimeout');

/**
 * Resolve after `ms` milliseconds.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildTimeoutError(timeoutMs, label, lastError) {
  const suffix = lastError ? ` (last error: ${lastError.message})` : '';
  return new Error(`waitFor timed out after ${timeoutMs}ms waiting for ${label}${suffix}`);
}

/**
 * Poll `predicate()` until it returns a truthy value or `timeoutMs` elapses.
 * Enforces the deadline even while awaiting a slow/hanging async predicate.
 *
 * @template T
 * @param {() => T | Promise<T>} predicate
 * @param {{ timeoutMs?: number, intervalMs?: number, label?: string }} [opts={}]
 * @returns {Promise<T>}
 */
export async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw buildTimeoutError(timeoutMs, label, lastError);
    }

    let timer;
    let timeoutErr;
    try {
      const attempt = Promise.resolve().then(() => predicate());
      const timerPromise = new Promise((resolve) => {
        timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), remaining);
      });
      const outcome = await Promise.race([attempt, timerPromise]);
      if (outcome === TIMEOUT_SENTINEL) {
        timeoutErr = buildTimeoutError(timeoutMs, label, lastError);
        throw timeoutErr;
      }
      if (outcome) return outcome;
    } catch (err) {
      if (err === timeoutErr) throw err;
      lastError = err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    const leftAfter = deadline - Date.now();
    if (leftAfter <= 0) {
      throw buildTimeoutError(timeoutMs, label, lastError);
    }
    await sleep(Math.min(intervalMs, leftAfter));
  }
}

// Event-driven and bounded polling test helpers (#1138).
// Replaces fixed wall-clock `setTimeout` sleeps with fast, deterministic condition waiters.

/**
 * Poll `predicate` at a short interval until it returns a truthy value, `signal` aborts, or `timeoutMs` elapses.
 * Never leaves dangling timers or event listeners when settled.
 *
 * @template T
 * @param {() => T | Promise<T>} predicate
 * @param {{ timeoutMs?: number, intervalMs?: number, label?: string, signal?: AbortSignal | null, throwOnTimeout?: boolean }} [opts]
 * @returns {Promise<T | false>}
 */
export async function waitForCondition(predicate, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 0 ? opts.timeoutMs : 5000;
  const intervalMs = Number.isFinite(opts.intervalMs) && opts.intervalMs >= 1 ? opts.intervalMs : 10;
  const label = typeof opts.label === 'string' && opts.label ? opts.label : 'condition';
  const signal = opts.signal || null;
  const throwOnTimeout = opts.throwOnTimeout !== false;

  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error(`Aborted waiting for ${label}`);
  }

  const immediate = await predicate();
  if (immediate) return immediate;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error(`Aborted waiting for ${label}`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanup();
        reject(signal?.reason instanceof Error ? signal.reason : new Error(`Aborted waiting for ${label}`));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(undefined);
      }, Math.min(intervalMs, remaining));
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    const result = await predicate();
    if (result) return result;
  }

  const finalCheck = await predicate();
  if (finalCheck) return finalCheck;
  if (!throwOnTimeout) return false;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

/**
 * Wait for an EventEmitter event (optionally filtered by `predicate`) with bounded timeout and clean teardown.
 *
 * @param {import('node:events').EventEmitter} emitter
 * @param {string} eventName
 * @param {{ timeoutMs?: number, predicate?: (...args: any[]) => boolean, signal?: AbortSignal | null }} [opts]
 * @returns {Promise<any[]>}
 */
export function waitForEvent(emitter, eventName, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 0 ? opts.timeoutMs : 5000;
  const predicate = typeof opts.predicate === 'function' ? opts.predicate : null;
  const signal = opts.signal || null;

  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error(`Aborted waiting for event "${eventName}"`)
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      emitter.off(eventName, onEvent);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal?.reason instanceof Error ? signal.reason : new Error(`Aborted waiting for event "${eventName}"`));
    };

    const onEvent = (...args) => {
      if (settled) return;
      if (predicate && !predicate(...args)) return;
      settled = true;
      cleanup();
      resolve(args);
    };

    emitter.on(eventName, onEvent);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for event "${eventName}"`));
    }, timeoutMs);
  });
}

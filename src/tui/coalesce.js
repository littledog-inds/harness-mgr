/**
 * Repaint coalescer for streaming log output (#270).
 *
 * `request()` paints at once when the last paint is older than `intervalMs`; otherwise it arms one
 * trailing timer, so a burst of N lines costs at most two paints per interval. State mutations stay
 * with the caller and happen before `request()`, so no line is ever dropped by coalescing.
 */

/** Repaint interval for streamed output; inside the 16-33ms window (30-60 fps). */
export const STREAM_RENDER_INTERVAL_MS = 24;

/**
 * @param {{
 *   render: () => void,
 *   intervalMs?: number,
 *   now?: () => number,
 *   setTimer?: (fn: () => void, ms: number) => any,
 *   clearTimer?: (handle: any) => void,
 * }} deps
 */
export function createRenderCoalescer(deps) {
  const render = deps.render;
  const intervalMs = Math.max(0, Number(deps.intervalMs ?? STREAM_RENDER_INTERVAL_MS) || 0);
  const now = deps.now || Date.now;
  const setTimer = deps.setTimer || setTimeout;
  const clearTimer = deps.clearTimer || clearTimeout;
  let timer = null;
  let lastPaintAt = -Infinity;

  function cancel() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  }

  /** Record a paint done by someone else (any direct `render()`), which also satisfies a pending request. */
  function notePainted() {
    cancel();
    lastPaintAt = now();
  }

  function paint() {
    cancel();
    lastPaintAt = now();
    render();
  }

  function request() {
    if (timer !== null) return;
    const elapsed = now() - lastPaintAt;
    if (elapsed >= intervalMs || elapsed < 0) {
      paint();
      return;
    }
    timer = setTimer(() => {
      timer = null;
      paint();
    }, intervalMs - elapsed);
    timer?.unref?.();
  }

  /** Paint now if a coalesced repaint is pending (close / finish / cancel). */
  function flush() {
    if (timer === null) return false;
    paint();
    return true;
  }

  return { request, flush, cancel, notePainted, isPending: () => timer !== null };
}

// Timer for the About logo animation (#733). It runs only while the last frame showed an animated
// portrait (About on top, motion allowed, color on), and `sync(false)` clears it on the next paint.

import { ABOUT_LOGO_CYCLE, ABOUT_LOGO_TICK_MS, aboutLogoFrameKey } from './about-logo.js';

/**
 * Advance the open About modal by one animation tick.
 * @param {{ aboutModal?: { animTick?: number } | null }} state
 * @returns {boolean} true when the visible frame changed and needs a repaint.
 */
export function advanceAboutAnimation(state) {
  const am = state?.aboutModal;
  if (!am) return false;
  const prev = Math.floor(Number(am.animTick) || 0);
  am.animTick = (prev + 1) % ABOUT_LOGO_CYCLE;
  return aboutLogoFrameKey(am.animTick) !== aboutLogoFrameKey(prev);
}

/**
 * @param {{
 *   state: { aboutModal?: { animTick?: number } | null },
 *   repaint: () => void,
 *   setIntervalFn?: (fn: () => void, ms: number) => any,
 *   clearIntervalFn?: (timer: any) => void,
 *   intervalMs?: number,
 *   schedule?: (start: () => void) => void,
 * }} opts `schedule` wraps timer creation (the TUI tags it as local input).
 */
export function createAboutAnimator({
  state,
  repaint,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  intervalMs = ABOUT_LOGO_TICK_MS,
  schedule = (start) => start(),
}) {
  let timer = null;

  function stop() {
    if (timer === null) return;
    clearIntervalFn(timer);
    timer = null;
  }

  function tick() {
    if (!state.aboutModal) {
      stop();
      return;
    }
    if (advanceAboutAnimation(state)) repaint();
  }

  /** @param {boolean} active Whether the frame just painted shows an animated portrait. */
  function sync(active) {
    if (!active) {
      stop();
      return;
    }
    if (timer !== null) return;
    schedule(() => {
      timer = setIntervalFn(tick, intervalMs);
      timer?.unref?.();
    });
  }

  return {
    sync,
    stop,
    get running() {
      return timer !== null;
    },
  };
}

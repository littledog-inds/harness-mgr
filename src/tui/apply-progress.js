// Short, fixed phase names only. Keep file paths and service output out of the progress line.
import { getIconMode, theme } from '../ansi.js';
import { getEffectiveUi, getSpinnerGlyph } from './state.js';

/**
 * Own the foreground indicator independently of background scans and their status messages.
 * @param {{ state: any, core: any, runtime?: any }} ctx
 * @param {string} phase
 * @param {(setPhase: (phase: string) => void) => Promise<void | (() => unknown)>} work Return a rescan to run after input unlocks.
 */
export async function withApplyProgress({ state, core, runtime }, phase, work) {
  if (state.applyProgress || runtime?.exited) return;
  const progress = { phase, startedAt: Date.now(), seconds: 0 };
  state.applyProgress = progress;
  const setPhase = (next) => {
    if (runtime?.exited || progress.phase === next) return;
    progress.phase = next;
    core.render?.();
  };
  let refresh;
  let rescan;
  try {
    // Remote wait --idle reads the shared busy counter. Leave background status text alone.
    core.beginBusy?.();
    core.render?.();
    refresh = await work(setPhase);
  } finally {
    state.applyProgress = null;
    core.endBusy?.(false);
    if (!runtime?.exited) {
      // Let the scan take over the busy counter before publishing the next frame.
      if (typeof refresh === 'function') rescan = refresh();
      core.render?.();
    }
  }
  return rescan;
}

export function applyProgressLine(state) {
  const progress = state.applyProgress;
  if (!progress) return '';
  const spinner = getSpinnerGlyph(state, getEffectiveUi(state));
  const dots = getIconMode() === 'ascii' ? '...' : '…';
  return ` ${theme.accent(spinner)} ${theme.warn(progress.phase + dots)} ${progress.seconds}s`;
}

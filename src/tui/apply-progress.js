// Short, fixed phase names only. Keep file paths and service output out of the progress line.
import { getIconMode, theme } from '../ansi.js';
import { getEffectiveUi, getSpinnerGlyph } from './state.js';

/**
 * Own the foreground indicator independently of background scans and their status messages.
 * @param {{ state: any, core: any, runtime?: any }} ctx
 * @param {string} phase
 * @param {(setPhase: (phase: string) => void) => Promise<void>} work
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
  try {
    core.render?.();
    await work(setPhase);
  } finally {
    state.applyProgress = null;
    if (!runtime?.exited) core.render?.();
  }
}

export function applyProgressLine(state) {
  const progress = state.applyProgress;
  if (!progress) return '';
  const spinner = getSpinnerGlyph(state, getEffectiveUi(state));
  const dots = getIconMode() === 'ascii' ? '...' : '…';
  return ` ${theme.accent(spinner)} ${theme.warn(progress.phase + dots)} ${progress.seconds}s`;
}

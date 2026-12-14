import { computeScrollWindow } from '../primitives.js';
import { SETTINGS_CATEGORIES } from './schema.js';

export { computeScrollWindow };

export function getBoxDimensions(totalW, totalH, isMain = false) {
  const safeW = Math.max(6, Number.isFinite(totalW) ? Math.floor(totalW) : 80);
  const safeH = Math.max(5, Number.isFinite(totalH) ? Math.floor(totalH) : 24);
  const preferredW = isMain
    ? safeW >= 76
      ? Math.min(98, Math.max(76, safeW - 4))
      : Math.min(safeW, Math.max(40, safeW - 2))
    : Math.min(86, Math.max(64, safeW - 6));
  const boxW = Math.max(6, Math.min(safeW, preferredW));
  const innerW = Math.max(4, boxW - 2);
  const maxInnerH = Math.max(3, safeH - 2);
  return { safeW, safeH, boxW, innerW, maxBoxH: safeH, maxInnerH };
}

export function getMainBodyLayout(dims, visibleCount) {
  const isTwoPane = dims.safeW >= 76 && dims.boxW >= 76;
  const showHintLine = dims.maxInnerH >= (isTwoPane ? 9 : 10);
  const fixedLines = (isTwoPane ? 4 : 5) + (showHintLine ? 1 : 0);
  const maxBodyH = Math.max(1, dims.maxInnerH - fixedLines);
  const desiredBodyH = isTwoPane
    ? Math.max(SETTINGS_CATEGORIES.length, Math.min(Math.max(visibleCount, 1), maxBodyH))
    : Math.max(1, visibleCount);
  const bodyH = Math.max(1, Math.min(maxBodyH, desiredBodyH));
  return { isTwoPane, showHintLine, fixedLines, maxBodyH, bodyH };
}

export function getMainBodyHeight(dims, visibleCount) {
  return getMainBodyLayout(dims, visibleCount).bodyH;
}

export function getPickerVisibleHeight(dims, itemCount) {
  const fixedLines = 4; // header + rule + rule + footer
  return Math.max(1, Math.min(Math.max(1, itemCount), dims.maxInnerH - fixedLines));
}

/** Left category rail width. Wide modals (#508) fit the longest label plus its modified dot. */
export function settingsCategoryWidth(innerW) {
  if (innerW >= 80) return 28;
  return Math.min(24, Math.max(20, Math.floor(innerW * 0.27)));
}

export function syncMainScroll(sm, count, opts = {}) {
  if (count <= 0) {
    sm.selected = 0;
    sm.scrollStart = 0;
    return;
  }
  const dims = getBoxDimensions(opts?.totalW, opts?.totalH, true);
  const cap = Number.isFinite(opts?.maxVisible)
    ? Math.max(1, Math.floor(opts.maxVisible))
    : getMainBodyHeight(dims, count);
  const win = computeScrollWindow(sm.selected, count, cap, sm.scrollStart);
  sm.selected = win.selected;
  sm.scrollStart = win.scrollStart;
}

export function syncSubScroll(sm, count, opts = {}) {
  if (count <= 0) {
    sm.subSelected = 0;
    sm.subScrollStart = 0;
    return;
  }
  const dims = getBoxDimensions(opts?.totalW, opts?.totalH, false);
  const cap = Number.isFinite(opts?.maxVisible)
    ? Math.max(1, Math.floor(opts.maxVisible))
    : getPickerVisibleHeight(dims, count);
  const win = computeScrollWindow(sm.subSelected, count, cap, sm.subScrollStart);
  sm.subSelected = win.selected;
  sm.subScrollStart = win.scrollStart;
}

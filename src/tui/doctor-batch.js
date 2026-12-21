// Pure TUI Doctor multi-select & batch-selection helpers (zero filesystem/network I/O) (#687).

import { getIconMode, icons, theme } from '../ansi.js';
import { filterDoctorItemsByGroup } from '../doctor-batch.js';
import { isFixableWinTomlBackslashItem, isItemAutoFixable } from '../doctor-fixers.js';

const DOCTOR_BATCH_PREFIX = 'doctor:';

/**
 * Canonical batch selection key for a Doctor diagnostic item.
 *
 * @param {any} item
 * @returns {string | null}
 */
export function doctorBatchKey(item) {
  if (!item || typeof item !== 'object') return null;
  const k = typeof item.key === 'string' && item.key.trim() ? item.key.trim() : null;
  if (k) return `${DOCTOR_BATCH_PREFIX}${k}`;
  if (item.kind && item.title) return `${DOCTOR_BATCH_PREFIX}${item.kind}:${item.title}`;
  return null;
}

export function isLocalNpmRepairItem(item) {
  return item?.kind === 'repair' && Boolean(item.harness?.repairAction?.localNpmRepair);
}

/**
 * True when a Doctor diagnostic item can participate in TUI multi-select batch fixes.
 *
 * @param {any} item
 * @returns {boolean}
 */
export function isDoctorItemBatchSelectable(item) {
  if (!item || item.kind === 'hm-shadowed' || isLocalNpmRepairItem(item)) return false;
  return Boolean(isItemAutoFixable(item) || isFixableWinTomlBackslashItem(item));
}

/**
 * Return all currently batch-selected fixable Doctor diagnostic items.
 *
 * @param {Record<string, any>} state
 * @returns {any[]}
 */
export function getSelectedDoctorBatchItems(state) {
  if (!(state?.batchSelected instanceof Set) || state.batchSelected.size === 0) return [];
  const raw = Array.isArray(state?.doctorDiagnostics?.items) ? state.doctorDiagnostics.items : [];
  return raw.filter((item) => {
    if (!isDoctorItemBatchSelectable(item)) return false;
    const key = doctorBatchKey(item);
    return Boolean(key && state.batchSelected.has(key));
  });
}

/**
 * Count Doctor-scoped selections in `state.batchSelected`.
 *
 * @param {Record<string, any>} state
 * @returns {number}
 */
export function countDoctorBatchSelected(state) {
  return getSelectedDoctorBatchItems(state).length;
}

/**
 * Toggle multi-select checkbox for a single Doctor item.
 *
 * @param {Record<string, any>} state
 * @param {any} item
 * @returns {{ selectable: boolean, selected: boolean, count: number }}
 */
export function toggleDoctorBatchItem(state, item) {
  if (!state || !isDoctorItemBatchSelectable(item)) {
    return { selectable: false, selected: false, count: countDoctorBatchSelected(state) };
  }
  const key = doctorBatchKey(item);
  if (!key) return { selectable: false, selected: false, count: countDoctorBatchSelected(state) };
  if (!(state.batchSelected instanceof Set)) state.batchSelected = new Set();
  let selected;
  if (state.batchSelected.has(key)) {
    state.batchSelected.delete(key);
    selected = false;
  } else {
    state.batchSelected.add(key);
    selected = true;
  }
  return { selectable: true, selected, count: countDoctorBatchSelected(state) };
}

/**
 * Clear only Doctor-scoped batch selections from `state.batchSelected`.
 *
 * @param {Record<string, any>} state
 */
export function clearDoctorBatchSelection(state) {
  if (!(state?.batchSelected instanceof Set)) return;
  for (const key of state.batchSelected) {
    if (typeof key === 'string' && key.startsWith(DOCTOR_BATCH_PREFIX)) {
      state.batchSelected.delete(key);
    }
  }
}

/**
 * Toggle selection of all fixable Doctor items in `items` (if all are already selected, clears them).
 *
 * @param {Record<string, any>} state
 * @param {any[]} items
 * @returns {{ fixableCount: number, allSelected: boolean, totalCount: number }}
 */
export function toggleDoctorSelectAllFixable(state, items) {
  const fixable = (Array.isArray(items) ? items : []).filter(isDoctorItemBatchSelectable);
  if (fixable.length === 0) {
    return { fixableCount: 0, allSelected: false, totalCount: countDoctorBatchSelected(state) };
  }
  if (!(state.batchSelected instanceof Set)) state.batchSelected = new Set();
  const allSelected = fixable.every((it) => state.batchSelected.has(doctorBatchKey(it)));
  for (const it of fixable) {
    const k = doctorBatchKey(it);
    if (!k) continue;
    if (allSelected) state.batchSelected.delete(k);
    else state.batchSelected.add(k);
  }
  return { fixableCount: fixable.length, allSelected, totalCount: countDoctorBatchSelected(state) };
}

/**
 * Select all fixable Doctor items belonging to a canonical group (`tier1`, `mcp`, `skills`, `path`, `hooks`, `lsp`, `all`).
 *
 * @param {Record<string, any>} state
 * @param {string} groupId
 * @param {any[]} items
 * @returns {{ matched: any[], count: number }}
 */
export function selectDoctorBatchGroup(state, groupId, items) {
  clearDoctorBatchSelection(state);
  const matched = filterDoctorItemsByGroup(items, groupId, { fixableOnly: true }).filter(isDoctorItemBatchSelectable);
  if (!(state.batchSelected instanceof Set)) state.batchSelected = new Set();
  for (const it of matched) {
    const k = doctorBatchKey(it);
    if (k) state.batchSelected.add(k);
  }
  return { matched, count: countDoctorBatchSelected(state) };
}

/**
 * Format row prefix for Doctor master panel, showing a selection checkbox when any Doctor item is selected.
 *
 * @param {Record<string, any>} state
 * @param {any} item
 * @param {boolean} isSel
 * @returns {string}
 */
export function formatDoctorBatchRowPrefix(state, item, isSel, selectedCount = null) {
  const ptr = isSel ? theme.accent(`${icons.pointer} `) : '  ';
  const count = typeof selectedCount === 'number' ? selectedCount : countDoctorBatchSelected(state);
  if (count === 0) return ptr;
  const key = doctorBatchKey(item);
  const checked = Boolean(key && state?.batchSelected?.has(key));
  const selectable = isDoctorItemBatchSelectable(item);
  const isAscii = getIconMode() === 'ascii';
  if (checked) return `${ptr}${theme.ok(isAscii ? '[x] ' : '☑ ')}`;
  if (selectable) return `${ptr}${theme.muted(isAscii ? '[ ] ' : '☐ ')}`;
  return `${ptr}${theme.muted(isAscii ? ' .  ' : '· ')}`;
}

/**
 * Format compact selection badge for the Doctor master summary strip.
 *
 * @param {Record<string, any>} state
 * @returns {string}
 */
export function formatDoctorBatchSummaryBadge(state) {
  const cnt = countDoctorBatchSelected(state);
  return cnt > 0 ? `  ${theme.accent2(`[${cnt} sel]`)}` : '';
}

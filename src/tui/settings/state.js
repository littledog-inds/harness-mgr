import { SETTINGS_CATEGORIES, cloneConfigSnapshot, getClampedCategoryIdx } from './schema.js';
import { getIgnorePickerItems, getPinPickerItems, getVisibleSettingsRows } from './rows.js';
import { syncMainScroll, syncSubScroll } from './layout.js';

/**
 * Create initial state for the categorized [,] Preferences modal.
 * @param {any} config
 * @param {any[]} [harnesses]
 * @param {Record<string, any>} [opts]
 */
export function createSettingsModalState(config, harnesses = [], opts = {}) {
  const options = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const sessionOverrides =
    options.sessionOverrides && typeof options.sessionOverrides === 'object' && !Array.isArray(options.sessionOverrides)
      ? { ...options.sessionOverrides }
      : {};
  const activeIconMode =
    typeof options.activeIconMode === 'string' && ['nerd', 'unicode', 'ascii'].includes(options.activeIconMode)
      ? options.activeIconMode
      : null;
  return {
    mode: 'main',
    categoryIdx: 0,
    focusPane: 'items', // 'categories' | 'items'
    searchMode: false,
    searchQuery: '',
    selected: 0,
    scrollStart: 0,
    subSelected: 0,
    subScrollStart: 0,
    confirmSelected: 1, // Safe default: Cancel (0 = Reset, 1 = Cancel)
    inputBuffer: '',
    inputError: null,
    configSnapshot: cloneConfigSnapshot(config),
    sessionOverrides,
    activeIconMode,
    harnesses: Array.isArray(harnesses) ? harnesses : [],
  };
}

/**
 * Refresh the live harness list backing Preferences sub-pickers (Pinned Versions & Ignored Harnesses)
 * when an async scan completes while Preferences is already open, preserving the currently highlighted
 * harness by ID even when new items sort ahead of it.
 */
export function syncSettingsModalHarnesses(sm, harnesses = []) {
  if (!sm || typeof sm !== 'object') return;
  const isPickerMode = sm.mode === 'pick-pin' || sm.mode === 'pick-ignore';
  let prevSelectedId = null;
  if (isPickerMode) {
    const prevItems = sm.mode === 'pick-pin' ? getPinPickerItems(sm) : getIgnorePickerItems(sm);
    const prevIdx = Math.max(0, Math.min(Number.isFinite(sm.subSelected) ? Math.floor(sm.subSelected) : 0, prevItems.length - 1));
    const prevItem = prevItems[prevIdx];
    if (prevItem?.id) {
      prevSelectedId = String(prevItem.id).trim().toLowerCase();
    }
  }
  sm.harnesses = Array.isArray(harnesses) ? harnesses : [];
  if (isPickerMode) {
    const nextItems = sm.mode === 'pick-pin' ? getPinPickerItems(sm) : getIgnorePickerItems(sm);
    const count = nextItems.length;
    if (count <= 0) {
      sm.subSelected = 0;
      sm.subScrollStart = 0;
      return;
    }
    const matchedIdx = prevSelectedId
      ? nextItems.findIndex((it) => it?.id && String(it.id).trim().toLowerCase() === prevSelectedId)
      : -1;
    sm.subSelected =
      matchedIdx >= 0
        ? matchedIdx
        : Math.max(0, Math.min(Number.isFinite(sm.subSelected) ? Math.floor(sm.subSelected) : 0, count - 1));
    sm.subScrollStart = Math.max(0, Math.min(Number.isFinite(sm.subScrollStart) ? Math.floor(sm.subScrollStart) : 0, count - 1));
  }
}

/**
 * Return the item count for the active scrollable list in the Preferences modal.
 */
export function getSettingsModalListLength(sm) {
  if (!sm) return 0;
  if (sm.mode === 'pick-pin') return getPinPickerItems(sm).length;
  if (sm.mode === 'pick-ignore') return getIgnorePickerItems(sm).length;
  if (!sm.mode || sm.mode === 'main') {
    const isSearching = Boolean(typeof sm.searchQuery === 'string' && sm.searchQuery.trim());
    if (!isSearching && sm.focusPane === 'categories') {
      return SETTINGS_CATEGORIES.length;
    }
    return getVisibleSettingsRows(sm).length;
  }
  return 0;
}

/**
 * Clamp and move the active list selection/scroll state for mouse wheel scrolling
 * across categories, items, and picker sub-modals.
 * Returns true if the current mode is a scrollable list.
 */
export function scrollSettingsModal(sm, delta = 0, opts = {}) {
  if (!sm) return false;
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  const mode = sm.mode || 'main';
  if (mode === 'main') {
    const isSearching = Boolean(typeof sm.searchQuery === 'string' && sm.searchQuery.trim());
    if (!isSearching && (opts?.pane === 'categories' || sm.focusPane === 'categories')) {
      const catCount = SETTINGS_CATEGORIES.length;
      const curCat = getClampedCategoryIdx(sm);
      const nextCat = Math.max(0, Math.min(curCat + step, catCount - 1));
      sm.categoryIdx = nextCat;
      if (nextCat !== curCat) {
        sm.selected = 0;
        sm.scrollStart = 0;
      }
      return true;
    }
    const count = getVisibleSettingsRows(sm).length;
    if (count <= 0) {
      sm.selected = 0;
      sm.scrollStart = 0;
      return true;
    }
    const cur = Math.max(0, Math.min(Number.isFinite(sm.selected) ? Math.floor(sm.selected) : 0, count - 1));
    sm.selected = Math.max(0, Math.min(cur + step, count - 1));
    if (Number.isFinite(opts?.maxVisible) || Number.isFinite(opts?.totalH)) {
      syncMainScroll(sm, count, opts);
    } else {
      sm.scrollStart = Math.max(0, Math.min(Number.isFinite(sm.scrollStart) ? Math.floor(sm.scrollStart) : 0, count - 1));
    }
    return true;
  }
  if (mode === 'pick-pin' || mode === 'pick-ignore') {
    const count = mode === 'pick-pin' ? getPinPickerItems(sm).length : getIgnorePickerItems(sm).length;
    if (count <= 0) {
      sm.subSelected = 0;
      sm.subScrollStart = 0;
      return true;
    }
    const cur = Math.max(0, Math.min(Number.isFinite(sm.subSelected) ? Math.floor(sm.subSelected) : 0, count - 1));
    sm.subSelected = Math.max(0, Math.min(cur + step, count - 1));
    if (Number.isFinite(opts?.maxVisible) || Number.isFinite(opts?.totalH)) {
      syncSubScroll(sm, count, opts);
    } else {
      sm.subScrollStart = Math.max(0, Math.min(Number.isFinite(sm.subScrollStart) ? Math.floor(sm.subScrollStart) : 0, count - 1));
    }
    return true;
  }
  return false;
}

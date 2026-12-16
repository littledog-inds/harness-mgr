// Keypress controller for the Cross-Machine Compare modal (#669).

import {
  COMPARE_CATEGORY_FILTERS,
  COMPARE_STATUS_FILTERS,
  getVisibleCompareItems,
} from '../compare-modal.js';
import { isDownKey, isEnterKey, isUpKey } from '../input.js';

function isEscapeKey(str, key) {
  return key?.name === 'escape' || str === '\x1b';
}

function cycleFilter(list, current, delta = 1) {
  const idx = Math.max(0, list.findIndex((f) => f.id === current));
  return list[(idx + delta + list.length) % list.length].id;
}

/**
 * Handle keypresses when `state.compareModal` is the active topmost modal.
 *
 * @param {{ state: any, runtime?: any, core: any, actions: any }} ctx
 * @param {string} str
 * @param {any} key
 * @returns {Promise<boolean>}
 */
export async function handleCompareModalKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const cm = state.compareModal;
  if (!cm) return false;
  const name = key?.name || '';
  const diffMax = Number.isFinite(Number(runtime?.lastHitMap?.compareMaxScroll))
    ? Math.max(0, Math.floor(Number(runtime.lastHitMap.compareMaxScroll)))
    : null;
  const clampDiff = (val) => (diffMax === null ? Math.max(0, val) : Math.max(0, Math.min(diffMax, val)));

  if (isEscapeKey(str, key) || str === 'q') {
    if (cm.view === 'diff' && str !== 'q') {
      cm.view = 'list';
      cm.diffScroll = 0;
      core.render();
      return true;
    }
    state.compareModal = null;
    core.render();
    return true;
  }

  if (cm.view === 'picker') {
    const targets = Array.isArray(cm.targets) ? cm.targets : [];
    if (isDownKey(key) || str === 'j') {
      if (targets.length > 0) cm.selectedTarget = Math.min(targets.length - 1, (cm.selectedTarget || 0) + 1);
      core.render();
      return true;
    }
    if (isUpKey(key) || str === 'k') {
      if (targets.length > 0) cm.selectedTarget = Math.max(0, (cm.selectedTarget || 0) - 1);
      core.render();
      return true;
    }
    if (isEnterKey(key, str) && targets.length > 0) {
      const chosen = targets[Math.max(0, Math.min(cm.selectedTarget || 0, targets.length - 1))];
      void actions.loadCompareTarget?.(chosen);
      return true;
    }
    if (str === 'r') {
      void actions.openCompareModal?.();
      return true;
    }
    return true;
  }

  if (cm.loading || cm.error) {
    if (cm.error && name === 'backspace' && Array.isArray(cm.targets) && cm.targets.length > 0) {
      cm.view = 'picker';
      cm.error = null;
      core.render();
      return true;
    }
    if (str === 'r') void actions.refreshCompareModal?.();
    return true;
  }

  if (cm.view === 'diff') {
    if (name === 'backspace') {
      cm.view = 'list';
      cm.diffScroll = 0;
      core.render();
      return true;
    }
    if (isDownKey(key) || str === 'j') {
      cm.diffScroll = clampDiff((cm.diffScroll || 0) + 1);
      core.render();
      return true;
    }
    if (isUpKey(key) || str === 'k') {
      cm.diffScroll = clampDiff((cm.diffScroll || 0) - 1);
      core.render();
      return true;
    }
    if (name === 'pagedown') {
      cm.diffScroll = clampDiff((cm.diffScroll || 0) + 10);
      core.render();
      return true;
    }
    if (name === 'pageup') {
      cm.diffScroll = clampDiff((cm.diffScroll || 0) - 10);
      core.render();
      return true;
    }
    if (name === 'home') {
      cm.diffScroll = 0;
      core.render();
      return true;
    }
    if (str === 'e') {
      void actions.exportCompareModalManifest?.();
      return true;
    }
    if (str === 'a') {
      void actions.confirmApplyCompareSelection?.();
      return true;
    }
    return true;
  }

  // List view
  const visible = getVisibleCompareItems(cm);
  if (isDownKey(key) || str === 'j') {
    if (visible.length > 0) cm.selectedIdx = Math.min(visible.length - 1, (cm.selectedIdx || 0) + 1);
    core.render();
    return true;
  }
  if (isUpKey(key) || str === 'k') {
    if (visible.length > 0) cm.selectedIdx = Math.max(0, (cm.selectedIdx || 0) - 1);
    core.render();
    return true;
  }
  if (name === 'pagedown') {
    if (visible.length > 0) cm.selectedIdx = Math.min(visible.length - 1, (cm.selectedIdx || 0) + 10);
    core.render();
    return true;
  }
  if (name === 'pageup') {
    cm.selectedIdx = Math.max(0, (cm.selectedIdx || 0) - 10);
    core.render();
    return true;
  }
  if (name === 'home') {
    cm.selectedIdx = 0;
    core.render();
    return true;
  }
  if (name === 'end' && visible.length > 0) {
    cm.selectedIdx = visible.length - 1;
    core.render();
    return true;
  }
  if (name === 'tab' || str === 'f') {
    cm.statusFilter = cycleFilter(COMPARE_STATUS_FILTERS, cm.statusFilter, key?.shift ? -1 : 1);
    cm.selectedIdx = 0;
    core.render();
    return true;
  }
  if (str >= '1' && str <= '5') {
    const idx = Number(str) - 1;
    if (COMPARE_STATUS_FILTERS[idx]) {
      cm.statusFilter = COMPARE_STATUS_FILTERS[idx].id;
      cm.selectedIdx = 0;
      core.render();
    }
    return true;
  }
  if (str === 'c') {
    cm.categoryFilter = cycleFilter(COMPARE_CATEGORY_FILTERS, cm.categoryFilter, 1);
    cm.selectedIdx = 0;
    core.render();
    return true;
  }
  if (str === ' ' && visible.length > 0) {
    const item = visible[Math.max(0, Math.min(cm.selectedIdx || 0, visible.length - 1))];
    if (item && cm.checkedIds) {
      if (cm.checkedIds.has(item.id)) cm.checkedIds.delete(item.id);
      else cm.checkedIds.add(item.id);
    }
    core.render();
    return true;
  }
  if ((isEnterKey(key, str) || str === 'd') && visible.length > 0) {
    cm.view = 'diff';
    cm.diffScroll = 0;
    core.render();
    return true;
  }
  if (str === 'e') {
    void actions.exportCompareModalManifest?.();
    return true;
  }
  if (str === 'a') {
    void actions.confirmApplyCompareSelection?.();
    return true;
  }
  if (str === 'r') {
    void actions.refreshCompareModal?.();
    return true;
  }
  return true;
}

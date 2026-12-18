import { activeKey } from '../../keybindings.js';
// TUI keypress controller: global

import { setNavigationStatus } from '../navigation-status.js';
import { isEnterKey, isUpKey, isDownKey, isLeftKey, isRightKey } from '../input.js';
import {
  TAB_SORTS,
  getOrderedTabFilters,
  getVisibleTabs,
  clampTabIndex,
  getTabId,
  getTopActiveModal,
  clearBatchSelection,
  resetDiscoverSubCategory,
} from '../state.js';
import { canQuickJumpSimpleDoctor } from '../lists.js';

// Pure selection moves change no list input, so the frame reuses the memoized derived lists (#270).
const NAV_REUSE = Object.freeze({ reuseDerived: true });

/**
 * Exit/suspend guard, Ctrl+C, and the too-small-terminal screen.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {boolean} true when the key was consumed.
 */
export function handleLifecycleKeypress(ctx, str, key) {
  const { state, runtime, core } = ctx;
  const { isSmallTerminal, triggerExit, render } = core;
  if (runtime.exited || runtime.tuiSuspended) return true;
  if (state.settingsModal?.mode === 'shortcut' && getTopActiveModal(state) === 'settings' && !isSmallTerminal()) return false;
  if (key?.ctrl && key.name === 'c') {
    // If a command is currently running inside the modal, cancel just that command first
    if (state.modal?.running && state.modal.controller) {
      state.modal.controller.abort();
      render();
      return true;
    }
    triggerExit(0);
    return true;
  }

  // Small-terminal lock (<60x18): only allow Ctrl+C (above), q (quit), and x (cancel running log modal)
  if (isSmallTerminal()) {
    if (state.modal?.running && (str === 'x' || (state.modal.escCancels && key?.name === 'escape'))) {
      state.modal.controller?.abort();
      render();
      return true;
    }
    if (str === 'q' && !key?.ctrl && !key?.meta) {
      if (state.modal?.running && state.modal.controller) {
        state.modal.controller.abort();
        render();
        return true;
      }
      triggerExit(0);
      return true;
    }
    return true;
  }
  return false;
}

// Live filter typing mode (only active when no modal is open above the main list)
/**
 * Inline list filter text entry.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {boolean} true when the key was consumed.
 */
export function handleFilterInputKeypress(ctx, str, key) {
  const { state, core } = ctx;
  const { render } = core;
  if (key?.name === 'escape') {
    state.filter = '';
    state.filtering = false;
    setNavigationStatus(state, 'Filter cleared');
    render();
    return true;
  }
  if (isEnterKey(key, str)) {
    state.filtering = false;
    render();
    return true;
  }
  if (key?.name === 'backspace') {
    const cur = typeof state.filter === 'string' ? state.filter : '';
    if (cur.length > 0) {
      const cps = Array.from(cur);
      cps.pop();
      state.filter = cps.join('');
    }
    render();
    return true;
  }
  if (
    typeof str === 'string' &&
    str.length > 0 &&
    Array.from(str).length === 1 &&
    !/[\x00-\x1f\x7f-\x9f]/.test(str) &&
    !key?.ctrl &&
    !key?.meta
  ) {
    state.filter += str;
    render();
  }
  return true;
}

/**
 * Global shortcuts available on every tab when no modal is open.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {boolean} true when the key was consumed.
 */
export function handleGlobalShortcutKeypress(ctx, str, key) {
  const { state, runtime, core, actions, actionMenu } = ctx;
  const { releaseNotesTracker, clearToastTimer, triggerExit, setNotice, render } = core;
  const {
    confirmSelfUpdate,
    openSettingsModal,
    openDetailPopup,
    openCommandPalette,
    openNoticesModal,
    toggleViewModeAction,
    openBugReportForActiveContext,
  } = actions;
  const { openActionMenu } = actionMenu;
  // Global navigation & shortcuts
  if (str === 'q') {
    triggerExit(0);
    return true;
  }
  if (key?.name === 'escape' && runtime.pendingReleaseNotesReqId !== 0) {
    releaseNotesTracker.invalidate();
    runtime.pendingReleaseNotesReqId = 0;
    state.statusMessage = 'Cancelled release notes fetch';
    render();
    return true;
  }
  if (key?.name === 'escape' && (state.notice || state.toast)) {
    clearToastTimer();
    if (state.notice?.kind === 'advisor-upgrade' && typeof actions.dismissAdvisorNoticeAction === 'function') {
      actions.dismissAdvisorNoticeAction();
      return true;
    }
    state.notice = null;
    state.toast = null;
    render();
    return true;
  }
  if (key?.name === 'escape' && state.filter) {
    state.filter = '';
    setNavigationStatus(state, 'Filter cleared');
    render();
    return true;
  }
  if (key?.name === 'escape' && state.batchSelected instanceof Set && state.batchSelected.size > 0) {
    clearBatchSelection(state);
    setNotice('info', 'Selection cleared');
    render();
    return true;
  }
  if (str === 'N') {
    openNoticesModal();
    return true;
  }
  if (str === ':' || (key?.ctrl && (key.name === 'p' || key.name === 'k'))) {
    openCommandPalette();
    return true;
  }
  if (str === 'P' || str === ',') {
    openSettingsModal();
    return true;
  }
  if (str === 'W') {
    actions.openAdvisorModal?.({ onlyNew: state.notice?.kind === 'advisor-upgrade' });
    return true;
  }
  if (str === 'V') {
    toggleViewModeAction();
    return true;
  }
  if (str === 'I' || ((key?.name === 'space' || str === ' ') && getTabId(state.tab, state) !== 'doctor')) {
    openDetailPopup();
    return true;
  }
  if (key?.ctrl && key.name === 'u') {
    confirmSelfUpdate();
    return true;
  }
  if ((key?.ctrl && key.name === 'b') || str === '!') {
    openBugReportForActiveContext?.({ includeDiagnostics: true });
    return true;
  }
  if (str === '/') {
    state.filtering = true;
    render();
    return true;
  }
  if (str === '?') {
    state.filtering = false;
    state.showHelp = true;
    state.helpScroll = 0;
    render();
    return true;
  }
  if (isEnterKey(key, str)) {
    openActionMenu();
    return true;
  }
  return false;
}

/**
 * Tab switching, list movement, and filter/sort cycling.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} key
 * @returns {boolean} true when the key was consumed.
 */
export function handleNavigationKeypress(ctx, str, key) {
  const { state, runtime, core, actions } = ctx;
  const { getActiveSelectionIdx, setSelection, selectVisibleTab, render } = core;
  const { switchToTab } = actions;
  if (str && /^[1-9]$/.test(str)) {
    const visible = getVisibleTabs(state);
    const idx = Number(str) - 1;
    if (idx < visible.length) {
      selectVisibleTab(idx);
      render();
    } else if (idx === visible.length && canQuickJumpSimpleDoctor(state)) {
      state.filter = '';
      switchToTab('doctor', 'all');
    }
    return true;
  }
  if (key?.name === 'tab' || isRightKey(key)) {
    const visible = getVisibleTabs(state);
    if (visible.length > 0) {
      const cur = clampTabIndex(state.tab, state);
      const nextIdx = (cur + (key?.shift ? visible.length - 1 : 1)) % visible.length;
      selectVisibleTab(nextIdx);
      render();
    }
    return true;
  }
  if (isLeftKey(key)) {
    const visible = getVisibleTabs(state);
    if (visible.length > 0) {
      const cur = clampTabIndex(state.tab, state);
      const nextIdx = (cur + visible.length - 1) % visible.length;
      selectVisibleTab(nextIdx);
      render();
    }
    return true;
  }

  if (isUpKey(key) || str === 'k') {
    setSelection(state.tab, getActiveSelectionIdx() - 1, NAV_REUSE);
    render(NAV_REUSE);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    setSelection(state.tab, getActiveSelectionIdx() + 1, NAV_REUSE);
    render(NAV_REUSE);
    return true;
  }
  if (key?.name === 'pageup') {
    setSelection(state.tab, getActiveSelectionIdx() - 8, NAV_REUSE);
    render(NAV_REUSE);
    return true;
  }
  if (key?.name === 'pagedown') {
    setSelection(state.tab, getActiveSelectionIdx() + 8, NAV_REUSE);
    render(NAV_REUSE);
    return true;
  }
  if (key?.name === 'home') {
    setSelection(state.tab, 0, NAV_REUSE);
    render(NAV_REUSE);
    return true;
  }
  if (key?.name === 'end') {
    setSelection(state.tab, Number.MAX_SAFE_INTEGER, NAV_REUSE);
    render(NAV_REUSE);
    return true;
  }
  if (str === '[') {
    const maxInsp = Math.max(0, Math.floor(Number(runtime.lastHitMap.inspectorMaxScroll) || 0));
    state.inspectorScroll = Math.max(0, Math.min(maxInsp, state.inspectorScroll || 0) - 2);
    render();
    return true;
  }
  if (str === ']') {
    const maxInsp = Math.max(0, Math.floor(Number(runtime.lastHitMap.inspectorMaxScroll) || 0));
    state.inspectorScroll = Math.min(maxInsp, (state.inspectorScroll || 0) + 2);
    render();
    return true;
  }
  return false;
}

/**
 * View, theme, mouse, refresh, and scope toggles.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} _key
 * @returns {boolean | Promise<boolean>} true when the key was consumed.
 */
export function handleViewKeypress(ctx, str, _key) {
  const { state, core, actions } = ctx;
  const { resetTabSelection, getActiveItem, render, refreshAll } = core;
  const {
    openReleaseNotesModal,
    buildInstalledEcoPreviewItem,
    previewEcosystemItem,
    previewDoctorMetadataModal,
    previewDoctorItem,
    openThemeSelector,
    refreshLiveMuxPanes,
    cycleIconModeAction,
    toggleMouseAction,
  } = actions;
  if (str === 'v') {
    const tid = getTabId(state.tab, state);
    const cur = getActiveItem(tid);
    if (tid === 'installed' && cur?.itemKind === 'app') {
      state.statusMessage = `${cur.name} is a desktop app (no CLI release notes) — press [${activeKey(state, tid, 'l')}] to launch`;
      render();
    } else if (tid === 'installed' && (cur?.kind === 'distro' || cur?.kind === 'wsl-lsp')) {
      state.statusMessage = `Press [${activeKey(state, tid, 'w')}] to scan distro or [Enter] for WSL actions`;
      render();
    } else if (tid === 'installed' && cur?.kind === 'wsl-harness') {
      return Promise.resolve(openReleaseNotesModal(cur.harness)).then(() => true);
    } else if (tid === 'installed' && (cur?.itemKind === 'skill' || cur?.itemKind === 'mcp' || cur?.itemKind === 'lsp')) {
      previewEcosystemItem(buildInstalledEcoPreviewItem(cur));
    } else if (tid === 'discover' && cur && cur.discoverKind !== 'cli' && cur.discoverKind !== 'tui') {
      state.statusMessage = `Press [${activeKey(state, tid, 'o')}] to open ${cur.name} homepage or [${activeKey(state, tid, 'i')}] to install`;
      render();
    } else if ((tid === 'installed' || tid === 'discover') && cur) {
      return Promise.resolve(openReleaseNotesModal(cur)).then(() => true);
    } else if (tid === 'doctor' && cur) {
      if (typeof previewDoctorItem === 'function') {
        previewDoctorItem(cur);
      } else {
        previewDoctorMetadataModal(cur);
      }
    } else if (tid === 'ecosystem' && cur) {
      previewEcosystemItem(cur);
    }
    return true;
  }
  if (str === 't') {
    openThemeSelector();
    return true;
  }
  if (str === 'M') {
    state.filtering = false;
    state.psScroll = 0;
    state.psSelectedPane = 0;
    state.psModal = true;
    state.psModalGen = (Number(state.psModalGen) || 0) + 1;
    render();
    if (typeof refreshLiveMuxPanes === 'function') {
      void refreshLiveMuxPanes();
    }
    return true;
  }
  if ((str === 'g' && getTabId(state.tab, state) !== 'doctor') || (str === 'e' && getTabId(state.tab, state) === 'ecosystem')) {
    const tid = getTabId(state.tab, state);
    const filterDefs = getOrderedTabFilters(tid, state);
    if (filterDefs.length > 1) {
      const curIdx = filterDefs.findIndex((f) => f.id === (state.tabFilter[tid] || 'all'));
      const nextFilter = filterDefs[(curIdx + 1) % filterDefs.length];
      state.tabFilter[tid] = nextFilter.id;
      if (tid === 'discover') {
        resetDiscoverSubCategory(state);
      }
      if (state.tabFilterScroll && typeof state.tabFilterScroll === 'object') {
        delete state.tabFilterScroll[tid];
      }
      resetTabSelection(tid);
      state.inspectorScroll = 0;
      setNavigationStatus(state, `Filter: ${nextFilter.label}`);
      render();
    }
    return true;
  }
  if (str === 's') {
    const tid = getTabId(state.tab, state);
    const sortDefs = TAB_SORTS[tid] || [];
    if (sortDefs.length > 1) {
      const curIdx = sortDefs.findIndex((s) => s.id === (state.tabSort[tid] || sortDefs[0].id));
      const nextSort = sortDefs[(curIdx + 1) % sortDefs.length];
      state.tabSort[tid] = nextSort.id;
      state.inspectorScroll = 0;
      setNavigationStatus(state, `Sort: ${nextSort.label}`);
      render();
    }
    return true;
  }
  // Tiered refresh (#266): `r` re-probes the selected item only, `R` is the full cache-bypassing refresh.
  if (str === 'r') {
    return Promise.resolve(core.refreshSelected ? core.refreshSelected() : refreshAll(true)).then(() => true);
  }
  if (str === 'R') {
    return Promise.resolve(core.refreshEverything ? core.refreshEverything() : refreshAll(true)).then(() => true);
  }
  if (str === 'n') {
    cycleIconModeAction();
    return true;
  }
  if (str === 'm') {
    toggleMouseAction();
    return true;
  }
  return false;
}

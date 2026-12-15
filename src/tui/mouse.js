import { setNavigationStatus } from './navigation-status.js';
import { scrollLogModal } from './modals.js';
import { handleNoticesModalMouse } from './notices-modal.js';
import { getInputSource } from '../remote/capability.js';
import { getEcosystemHarnesses } from './ecosystem.js';
import {
  getVisibleSettingsRows,
  handleSettingsModalKey,
  getSettingsModalListLength,
  scrollSettingsModal,
} from './settings.js';
import { scrollWelcomeModal } from './welcome.js';
import { activateActionMenuEntry, getActionMenuEntries } from './action-menu-model.js';
import { PATH_SHADOW_OPTIONS } from './path-shadow.js';
import { SKILL_DRIFT_OPTIONS } from './skill-drift.js';
import { getFilteredSnapshots, getVisibleBackupFiles, scrollBackupModal } from './backup.js';
import { handleCompareModalMouse } from './compare-modal.js';
import {
  buildCommandPaletteItems,
  filterPaletteItems,
  scrollCommandPalette,
} from './palette.js';
import { getTheme } from '../ansi.js';
import { getSubCategoryMeta } from '../discover.js';
import {
  TAB_FILTERS,
  TAB_SORTS,
  getTopActiveModal,
  setActiveDiscoverSubCategory,
  resetDiscoverSubCategory,
} from './state.js';

function handleBugReportMouse(bm, runtime, ev, render) {
  if (bm.view === 'errors') {
    const inbox = bm.errorInbox;
    const count = Array.isArray(inbox?.entries) ? inbox.entries.length : 0;
    if (inbox && (ev.isWheelUp || ev.isWheelDown)) {
      const cur = Math.floor(Number(inbox.selected) || 0);
      const maxIdx = Math.max(0, count - 1);
      inbox.selected = ev.isWheelUp ? Math.max(0, Math.min(maxIdx, cur) - 1) : Math.min(maxIdx, Math.max(0, cur) + 1);
      render();
    }
    return;
  }
  if (ev.isLeftClick && !bm.submitting && !bm.editingDescription) {
    const eb = runtime.lastHitMap.bugReportEditBtn;
    if (eb && ev.row === eb.row && ev.col >= eb.startCol && ev.col <= eb.endCol) {
      bm.editingDescription = true;
      bm.editBuffer = String(bm.description || '');
      render();
      return;
    }
  }
  const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.bugReportMaxScroll) || 0));
  if (ev.isWheelUp) {
    bm.scrollOffset = Math.max(0, Math.min(maxScroll, bm.scrollOffset || 0) - 3);
    render();
  } else if (ev.isWheelDown) {
    bm.scrollOffset = Math.min(maxScroll, (bm.scrollOffset || 0) + 3);
    render();
  }
}

function syncBackupMouseSelection(bm, actions) {
  if (bm.view === 'snapshots') actions.loadSnapshotPreview?.(bm);
  else if (bm.view === 'files') actions.refreshActiveDiffPreview?.(bm);
  else if (bm.view === 'history') actions.refreshHistoryDiffPreview?.(bm);
}

export function createMouseHandler({ state, runtime, services, core, actions, actionMenu }) {
  const { loadConfig } = services;
  const {
    stdout,
    isSmallTerminal,
    persistConfig,
    resetTabSelection,
    getActiveSelectionIdx,
    setSelection,
    selectVisibleTab,
    applyConfigState,
    render,
  } = core;
  const {
    confirmSelfUpdate,
    openThemeSelector,
    openSettingsModal,
    scrollDetailPopup,
    previewThemeIndex,
    saveSelectedTheme,
    cancelThemeSelector,
    switchToTab,
    getSettingsCallbacks,
    getCommandPaletteActions,
    openBackupSnapshotFiles,
    openBackupFileDiff,
  } = actions;
  const { openActionMenu, confirmDedupeSelection } = actionMenu;

  async function handleMouse(ev) {
    if (runtime.exited || !state.mouseEnabled || ev.release || isSmallTerminal()) return;
    const { btn, col, row } = ev;
    const isWheelUp = btn === 64;
    const isWheelDown = btn === 65;
    const isLeftClick = (btn & 3) === 0 && btn < 64;

    // Route mouse events strictly to the top active modal in canonical z-order (matching render.js & keypress.js)
    const topModal = getTopActiveModal(state);

    if (topModal === 'help') {
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.helpMaxScroll) || 0));
      if (maxScroll > 0 && isWheelUp) {
        state.helpScroll = Math.max(0, Math.min(maxScroll, state.helpScroll || 0) - 2);
        render();
        return;
      }
      if (maxScroll > 0 && isWheelDown) {
        state.helpScroll = Math.min(maxScroll, (state.helpScroll || 0) + 2);
        render();
        return;
      }
      if (isLeftClick) {
        const hb = runtime.lastHitMap.helpBounds;
        const inside = hb && col >= hb.startCol && col <= hb.endCol && row >= hb.startRow && row <= hb.endRow;
        if (!inside) {
          state.showHelp = false;
          state.helpScroll = 0;
          render();
        }
      }
      return;
    }
    if (topModal === 'about') {
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.aboutMaxScroll) || 0));
      if (isWheelUp || isWheelDown) {
        const next = Math.min(maxScroll, state.aboutModal.scroll || 0) + (isWheelUp ? -2 : 2);
        state.aboutModal.scroll = Math.max(0, Math.min(maxScroll, next));
        render();
      } else if (isLeftClick) {
        const ab = runtime.lastHitMap.aboutBounds;
        const link = (runtime.lastHitMap.aboutLinkHits || []).find(
          (h) => row === h.row && col >= h.startCol && col <= h.endCol
        );
        if (link) {
          // Mouse reporting swallows the terminal's own link click, so the hit box opens it.
          state.aboutModal.focusedLink = link.id;
          actions.openAboutLink(link.id);
        } else if (!(ab && col >= ab.startCol && col <= ab.endCol && row >= ab.startRow && row <= ab.endRow)) {
          state.aboutModal = null;
          render();
        }
      }
      return;
    }
    if (topModal === 'skillDrift') {
      const sm = state.skillDriftModal;
      if (isWheelUp || isWheelDown) {
        const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.skillDriftMaxScroll) || 0));
        const next = Math.min(maxScroll, sm.scroll || 0) + (isWheelUp ? -2 : 2);
        sm.scroll = Math.max(0, Math.min(maxScroll, next));
        render();
      } else if (isLeftClick) {
        const hit = (runtime.lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit) {
          sm.selected = hit.idx;
          await actions.runSkillDriftOption(SKILL_DRIFT_OPTIONS[hit.idx].id);
        } else {
          const sb = runtime.lastHitMap.skillDriftBounds;
          const inside = sb && col >= sb.startCol && col <= sb.endCol && row >= sb.startRow && row <= sb.endRow;
          if (!inside) await actions.runSkillDriftOption('cancel');
        }
      }
      return;
    }
    if (topModal === 'pathShadow') {
      if (isWheelUp || isWheelDown) {
        const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.pathShadowMaxScroll) || 0));
        const next = Math.min(maxScroll, state.pathShadowModal.scroll) + (isWheelUp ? -2 : 2);
        state.pathShadowModal.scroll = Math.max(0, Math.min(maxScroll, next));
        render();
      } else if (isLeftClick) {
        const hit = (runtime.lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit) {
          state.pathShadowModal.selected = hit.idx;
          await actions.runPathShadowOption(PATH_SHADOW_OPTIONS[hit.idx].id);
        }
      }
      return;
    }
    if (topModal === 'theme') {
      const tm = state.themeModal;
      if (isWheelUp) {
        previewThemeIndex(tm, tm.selected - 1);
        return;
      }
      if (isWheelDown) {
        previewThemeIndex(tm, tm.selected + 1);
        return;
      }
      if (isLeftClick) {
        const hit = (runtime.lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit && tm.themes[hit.idx]) {
          if (tm.selected === hit.idx) {
            saveSelectedTheme(tm);
          } else {
            previewThemeIndex(tm, hit.idx);
          }
        } else {
          cancelThemeSelector(tm);
        }
      }
      return;
    }
    if (topModal === 'settings') {
      const sm = state.settingsModal;
      const lp = runtime.lastHitMap.settingsLeftPaneBounds;
      const overLeftPane = Boolean(lp && col >= lp.startCol && col <= lp.endCol && row >= lp.startRow && row <= lp.endRow);
      const settingsDims = {
        totalW: runtime.lastCols,
        totalH: Math.max(10, (runtime.lastRows || stdout.rows || 30) - 3),
        ...(overLeftPane ? { pane: 'categories' } : {}),
      };
      if (isWheelUp) {
        if (scrollSettingsModal(sm, -1, settingsDims)) render();
        return;
      }
      if (isWheelDown) {
        if (scrollSettingsModal(sm, 1, settingsDims)) render();
        return;
      }
      if (isLeftClick) {
        if (sm.mode === 'confirm-reset' || sm.mode === 'confirm-clear-data') {
          const cb = runtime.lastHitMap.settingsConfirmBtns;
          if (cb && row === cb.row) {
            if (col >= cb.yesStart && col <= cb.yesEnd) {
              handleSettingsModalKey(sm, 'y', { name: 'y' }, getSettingsCallbacks(), { isTwoPane: runtime.lastCols >= 76 });
              render();
              return;
            }
            if (col >= cb.noStart && col <= cb.noEnd) {
              handleSettingsModalKey(sm, 'n', { name: 'n' }, getSettingsCallbacks(), { isTwoPane: runtime.lastCols >= 76 });
              render();
              return;
            }
          }
          return;
        }
        const catHit = (runtime.lastHitMap.settingsCategories || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (catHit && (!sm.mode || sm.mode === 'main')) {
          sm.categoryIdx = catHit.idx;
          sm.searchQuery = '';
          sm.searchMode = false;
          sm.focusPane = 'items';
          sm.selected = 0;
          sm.scrollStart = 0;
          render();
          return;
        }
        const hit = (runtime.lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        const listLen =
          !sm.mode || sm.mode === 'main'
            ? getVisibleSettingsRows(sm, getTheme()?.name).length
            : getSettingsModalListLength(sm);
        if (hit && hit.idx >= 0 && hit.idx < listLen) {
          if (!sm.mode || sm.mode === 'main') {
            sm.focusPane = 'items';
            sm.searchMode = false;
            if (sm.selected === hit.idx) {
              handleSettingsModalKey(sm, '\r', { name: 'return' }, getSettingsCallbacks(), { isTwoPane: runtime.lastCols >= 76 });
            } else {
              sm.selected = hit.idx;
            }
          } else if (sm.mode === 'pick-pin' || sm.mode === 'pick-ignore') {
            if (sm.subSelected === hit.idx) {
              handleSettingsModalKey(sm, '\r', { name: 'return' }, getSettingsCallbacks(), { isTwoPane: runtime.lastCols >= 76 });
            } else {
              sm.subSelected = hit.idx;
            }
          }
          render();
        } else if (!sm.mode || sm.mode === 'main') {
          const sb = runtime.lastHitMap.settingsBounds;
          const insideModal =
            sb && col >= sb.startCol && col <= sb.endCol && row >= sb.startRow && row <= sb.endRow;
          if (!insideModal) {
            state.settingsModal = null;
            render();
          }
        }
      }
      return;
    }
    if (topModal === 'advisor') {
      return;
    }
    if (topModal === 'welcome') {
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.welcomeMaxScroll) || 0));
      if (isWheelUp) {
        scrollWelcomeModal(state.welcomeModal, -2, maxScroll);
        render();
      } else if (isWheelDown) {
        scrollWelcomeModal(state.welcomeModal, 2, maxScroll);
        render();
      }
      return;
    }
    if (topModal === 'palette') {
      const pm = state.paletteModal;
      const allItems = buildCommandPaletteItems(state, getCommandPaletteActions());
      const filtered = filterPaletteItems(allItems, pm.query);
      const palTotalH = Math.max(10, (runtime.lastRows || stdout.rows || 30) - 3);
      if (isWheelUp) {
        scrollCommandPalette(pm, filtered.length, -1, { totalH: palTotalH });
        render();
        return;
      }
      if (isWheelDown) {
        scrollCommandPalette(pm, filtered.length, 1, { totalH: palTotalH });
        render();
        return;
      }
      if (isLeftClick) {
        const hit = (runtime.lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit && filtered[hit.idx]) {
          const chosen = filtered[hit.idx];
          state.paletteModal = null;
          await chosen.run?.();
          render();
        } else {
          state.paletteModal = null;
          render();
        }
      }
      return;
    }
    if (topModal === 'processes') {
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.psMaxScroll) || 0));
      if (maxScroll > 0 && isWheelUp) {
        state.psScroll = Math.max(0, Math.min(maxScroll, state.psScroll || 0) - 2);
        render();
        return;
      }
      if (maxScroll > 0 && isWheelDown) {
        state.psScroll = Math.min(maxScroll, (state.psScroll || 0) + 2);
        render();
        return;
      }
      if (isLeftClick) {
        const pb = runtime.lastHitMap.psBounds;
        const inside = pb && col >= pb.startCol && col <= pb.endCol && row >= pb.startRow && row <= pb.endRow;
        if (!inside) {
          state.psModal = false;
          state.psScroll = 0;
          render();
        }
      }
      return;
    }
    if (topModal === 'notices') {
      handleNoticesModalMouse(state, runtime, { row, col, isLeftClick, isWheelUp, isWheelDown }, render);
      return;
    }
    if (topModal === 'actionMenu') {
      const menu = state.actionMenu;
      const entries = getActionMenuEntries(menu);
      if (isWheelUp) {
        menu.selected = Math.max(0, menu.selected - 1);
        render();
        return;
      }
      if (isWheelDown) {
        menu.selected = Math.min(Math.max(0, entries.length - 1), menu.selected + 1);
        render();
        return;
      }
      if (isLeftClick) {
        const hit = (runtime.lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        const close = () => {
          state.actionMenu = null;
        };
        const onHeader = (runtime.lastHitMap.actionMenuHeaderRows || []).some(
          (h) => row === h.row && col >= h.startCol && col <= h.endCol
        );
        if (!hit && onHeader) return;
        // Clicking `More options ▸` opens the submenu; any other row runs; outside the rows closes.
        if (!hit || !(await activateActionMenuEntry(menu, hit.idx, { close, render }))) {
          close();
          render();
        }
      }
      return;
    }
    if (topModal === 'diff') {
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.diffModalMaxScroll) || 0));
      if (isWheelUp) {
        state.diffModal.scrollOffset = Math.max(0, Math.min(maxScroll, state.diffModal.scrollOffset || 0) - 3);
        render();
      } else if (isWheelDown) {
        state.diffModal.scrollOffset = Math.min(maxScroll, (state.diffModal.scrollOffset || 0) + 3);
        render();
      }
      return;
    }
    if (topModal === 'bugReport') {
      handleBugReportMouse(state.bugReportModal, runtime, { row, col, isLeftClick, isWheelUp, isWheelDown }, render);
      return;
    }
    if (topModal === 'text') {
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.textModalMaxScroll) || 0));
      if (isWheelUp) {
        state.textModal.scrollOffset = Math.max(0, Math.min(maxScroll, state.textModal.scrollOffset || 0) - 3);
        render();
      } else if (isWheelDown) {
        state.textModal.scrollOffset = Math.min(maxScroll, (state.textModal.scrollOffset || 0) + 3);
        render();
      }
      return;
    }
    if (topModal === 'picker') {
      const pk = state.picker;
      if (isWheelUp) {
        pk.selected = Math.max(0, pk.selected - 1);
        render();
        return;
      }
      if (isWheelDown) {
        pk.selected = Math.min(pk.copies.length - 1, pk.selected + 1);
        render();
        return;
      }
      if (isLeftClick) {
        const hit = (runtime.lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit && hit.idx < pk.copies.length) {
          if (pk.selected === hit.idx) {
            confirmDedupeSelection(pk);
          } else {
            pk.selected = hit.idx;
            render();
          }
        } else {
          state.picker = null;
          state.statusMessage = 'Cancelled';
          render();
        }
      }
      return;
    }
    if (topModal === 'confirm') {
      const cf = state.confirm;
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.confirmMaxScroll) || 0));
      if (maxScroll > 0 && isWheelUp) {
        cf.scrollOffset = Math.max(0, Math.min(maxScroll, cf.scrollOffset || 0) - 2);
        render();
        return;
      }
      if (maxScroll > 0 && isWheelDown) {
        cf.scrollOffset = Math.min(maxScroll, (cf.scrollOffset || 0) + 2);
        render();
        return;
      }
      if (isLeftClick) {
        const toggleHit = (runtime.lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (toggleHit && Array.isArray(cf.toggles) && cf.toggles[toggleHit.idx]) {
          cf.toggles[toggleHit.idx].checked = !cf.toggles[toggleHit.idx].checked;
          render();
          return;
        }
        const cb = runtime.lastHitMap.confirmBtns;
        if (cb && row === cb.row) {
          if (col >= cb.yesStart && col <= cb.yesEnd) {
            const fn = state.confirm.onConfirm;
            const toggles = Array.isArray(state.confirm.toggles) ? state.confirm.toggles.map((t) => ({ ...t })) : null;
            if (!state.confirm.deferClose) state.confirm = null;
            await fn({ source: getInputSource(), ...(toggles ? { toggles } : {}) });
          } else if (col >= cb.noStart && col <= cb.noEnd) {
            state.confirm = null;
            state.statusMessage = 'Cancelled';
            render();
          }
        }
      }
      return;
    }
    if (topModal === 'backup') {
      const bm = state.backupModal;
      // Keep an active inline note/export prompt bound to its snapshot: ignore mouse navigation while editing.
      if (bm?.promptMode === 'note' || bm?.promptMode === 'export') {
        return;
      }
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.backupMaxScroll) || 0));
      if (isWheelUp) {
        const delta = bm.view === 'diff' ? -3 : -1;
        if (scrollBackupModal(bm, delta, maxScroll)) { render(); syncBackupMouseSelection(bm, actions); }
        return;
      }
      if (isWheelDown) {
        const delta = bm.view === 'diff' ? 3 : 1;
        if (scrollBackupModal(bm, delta, maxScroll)) { render(); syncBackupMouseSelection(bm, actions); }
        return;
      }
      if (isLeftClick) {
        const hit = (runtime.lastHitMap.modalItems || []).find(
          (it) => row >= it.rowStart && row <= it.rowEnd && col >= it.startCol && col <= it.endCol
        );
        if (hit && bm.view === 'snapshots' && getFilteredSnapshots(bm)[hit.idx]) {
          if (bm.selectedSnap === hit.idx) {
            openBackupSnapshotFiles?.(bm);
          } else {
            bm.selectedSnap = hit.idx;
            render(); syncBackupMouseSelection(bm, actions);
          }
          return;
        }
        if (hit && bm.view === 'files' && getVisibleBackupFiles(bm)[hit.idx]) {
          if (bm.selectedFile === hit.idx) {
            openBackupFileDiff?.(bm);
          } else {
            bm.selectedFile = hit.idx;
            render(); syncBackupMouseSelection(bm, actions);
          }
          return;
        }
        const bb = runtime.lastHitMap.backupBounds;
        const inside = bb && col >= bb.startCol && col <= bb.endCol && row >= bb.startRow && row <= bb.endRow;
        if (!inside) {
          state.backupModal = null;
          render();
        }
      }
      return;
    }
    if (topModal === 'modal') {
      const m = state.modal;
      const logTotalH = Math.max(10, (runtime.lastRows || stdout.rows || 30) - 3);
      if (isWheelUp) {
        scrollLogModal(m, -3, logTotalH);
        render();
      } else if (isWheelDown) {
        scrollLogModal(m, 3, logTotalH);
        render();
      }
      return;
    }
    if (topModal === 'compare') {
      if (handleCompareModalMouse(state.compareModal, { isWheelUp, isWheelDown, maxScroll: runtime.lastHitMap.compareMaxScroll })) render();
      return;
    }
    if (topModal === 'detailPopup') {
      if (isWheelUp) { scrollDetailPopup(-2); render(); return; }
      if (isWheelDown) { scrollDetailPopup(2); render(); return; }
      if (isLeftClick) {
        const dp = runtime.lastHitMap.detailPopupBounds;
        const inside = dp && col >= dp.startCol && col <= dp.endCol && row >= dp.startRow && row <= dp.endRow;
        if (!inside) {
          state.detailPopup = null;
          render();
        }
      }
      return;
    }

    // 6. Main view wheel scrolling (scroll Inspector when hovering over it, otherwise scroll Master list)
    const insp = runtime.lastHitMap.inspectorBounds;
    const overInspector = insp && col >= insp.startCol && col <= insp.endCol && row >= insp.startRow && row <= insp.endRow;
    if (isWheelUp) {
      if (overInspector) {
        const maxInsp = Math.max(0, Math.floor(Number(runtime.lastHitMap.inspectorMaxScroll) || 0));
        state.inspectorScroll = Math.max(0, Math.min(maxInsp, state.inspectorScroll || 0) - 2);
      } else {
        setSelection(state.tab, getActiveSelectionIdx() - 1, { reuseDerived: true });
      }
      render({ reuseDerived: true });
      return;
    }
    if (isWheelDown) {
      if (overInspector) {
        const maxInsp = Math.max(0, Math.floor(Number(runtime.lastHitMap.inspectorMaxScroll) || 0));
        state.inspectorScroll = Math.min(maxInsp, (state.inspectorScroll || 0) + 2);
      } else {
        setSelection(state.tab, getActiveSelectionIdx() + 1, { reuseDerived: true });
      }
      render({ reuseDerived: true });
      return;
    }

    if (!isLeftClick) return;

    // 7. Top-bar clickable chips (Self-Update, Updates, Doctor, WSL, AI RAM), Tab strip, Theme & Help buttons
    if (
      runtime.lastHitMap.selfUpdateBtn &&
      row === runtime.lastHitMap.selfUpdateBtn.row &&
      col >= runtime.lastHitMap.selfUpdateBtn.startCol &&
      col <= runtime.lastHitMap.selfUpdateBtn.endCol
    ) {
      state.filtering = false;
      confirmSelfUpdate();
      return;
    }
    const chipHit = (runtime.lastHitMap.topChips || []).find((ch) => row === ch.row && col >= ch.startCol && col <= ch.endCol);
    if (chipHit) {
      state.filtering = false;
      if (chipHit.id === 'ram') {
        state.psScroll = 0;
        state.psModal = true;
        state.psModalGen = (Number(state.psModalGen) || 0) + 1;
      } else if (chipHit.id === 'updates') {
        switchToTab('installed', 'updates');
        return;
      } else if (chipHit.id === 'installed') {
        switchToTab('installed', 'all');
        return;
      } else if (chipHit.id === 'doctor') {
        if (chipHit.resetFilter) {
          state.filter = '';
          switchToTab('doctor', 'all');
        } else {
          switchToTab('doctor');
        }
        return;
      } else if (chipHit.id === 'wsl') {
        switchToTab('installed', 'wsl');
        return;
      } else if (chipHit.id === 'theme') {
        openThemeSelector();
        return;
      }
      state.inspectorScroll = 0;
      render();
      return;
    }
    if (runtime.lastHitMap.prefsBtn && row === runtime.lastHitMap.prefsBtn.row && col >= runtime.lastHitMap.prefsBtn.startCol && col <= runtime.lastHitMap.prefsBtn.endCol) {
      openSettingsModal();
      return;
    }
    if (runtime.lastHitMap.helpBtn && row === runtime.lastHitMap.helpBtn.row && col >= runtime.lastHitMap.helpBtn.startCol && col <= runtime.lastHitMap.helpBtn.endCol) {
      state.filtering = false;
      state.showHelp = true;
      state.helpScroll = 0;
      render();
      return;
    }
    const tabHit = (runtime.lastHitMap.tabs || []).find((t) => row === t.row && col >= t.startCol && col <= t.endCol);
    if (tabHit) {
      selectVisibleTab(tabHit.tabIdx);
      render();
      return;
    }

    // 7b. Ecosystem 3-pane rail toggles, Discover sidebar toggles, Universal filter pills, & sort pill click
    if (
      runtime.lastHitMap.ecoGroupBtn &&
      row === runtime.lastHitMap.ecoGroupBtn.row &&
      col >= runtime.lastHitMap.ecoGroupBtn.startCol &&
      col <= runtime.lastHitMap.ecoGroupBtn.endCol
    ) {
      state.ecosystemGroupedMcp = !state.ecosystemGroupedMcp;
      resetTabSelection();
      state.inspectorScroll = 0;
      setNavigationStatus(state, state.ecosystemGroupedMcp ? 'MCP view: grouped sync matrix' : 'MCP view: flat list');
      render();
      return;
    }
    if (
      runtime.lastHitMap.ecoHideBtn &&
      row === runtime.lastHitMap.ecoHideBtn.row &&
      col >= runtime.lastHitMap.ecoHideBtn.startCol &&
      col <= runtime.lastHitMap.ecoHideBtn.endCol
    ) {
      state.ecosystemHideUnconfigured = !state.ecosystemHideUnconfigured;
      resetTabSelection();
      state.inspectorScroll = 0;
      setNavigationStatus(state, state.ecosystemHideUnconfigured ? 'Configs: hiding unconfigured' : 'Configs: showing all');
      render();
      return;
    }
    if (
      runtime.lastHitMap.ecoPivotBtn &&
      row === runtime.lastHitMap.ecoPivotBtn.row &&
      col >= runtime.lastHitMap.ecoPivotBtn.startCol &&
      col <= runtime.lastHitMap.ecoPivotBtn.endCol
    ) {
      const harnesses = getEcosystemHarnesses(state);
      const curIdx = harnesses.indexOf(state.ecosystemHarnessPivot || 'all');
      const nextPivot = harnesses[(curIdx + 1) % harnesses.length] || 'all';
      state.ecosystemHarnessPivot = nextPivot;
      resetTabSelection();
      state.inspectorScroll = 0;
      setNavigationStatus(state, nextPivot === 'all' ? 'Harness filter: All tools' : `Harness filter: ${nextPivot}`);
      render();
      return;
    }
    if (
      runtime.lastHitMap.discoverHideBtn &&
      row === runtime.lastHitMap.discoverHideBtn.row &&
      col >= runtime.lastHitMap.discoverHideBtn.startCol &&
      col <= runtime.lastHitMap.discoverHideBtn.endCol
    ) {
      state.discoverHideInstalled = !state.discoverHideInstalled;
      resetTabSelection();
      state.inspectorScroll = 0;
      setNavigationStatus(state, state.discoverHideInstalled ? 'Showing available items only' : 'Showing all Discover items');
      render();
      return;
    }
    if (
      runtime.lastHitMap.discoverLimitBtn &&
      row === runtime.lastHitMap.discoverLimitBtn.row &&
      col >= runtime.lastHitMap.discoverLimitBtn.startCol &&
      col <= runtime.lastHitMap.discoverLimitBtn.endCol
    ) {
      const steps = [10, 20, 0];
      const curIdx = steps.indexOf(state.discoverLimit);
      const nextLimit = steps[(curIdx + 1) % steps.length];
      const res = persistConfig({ discoverLimitPerCategory: nextLimit });
      if (res?.ok) {
        state.discoverLimit = nextLimit;
        resetTabSelection();
        applyConfigState(res.config || loadConfig());
        state.statusMessage =
          state.discoverLimit > 0 ? `Discover cap: top ${state.discoverLimit} per category` : 'Discover cap: showing all items';
      }
      render();
      return;
    }
    const subArrowHit = (runtime.lastHitMap.subCategoryArrows || runtime.lastHitMap.skillCategoryArrows || []).find(
      (a) => row === a.row && col >= a.startCol && col <= a.endCol
    );
    if (subArrowHit) {
      const scrollVal = {
        offset: subArrowHit.targetOffset,
        anchorFilter: subArrowHit.anchorFilter,
      };
      state.subCategoryScroll = scrollVal;
      if ((subArrowHit.typeId || state.tabFilter?.discover) === 'skill') {
        state.skillCategoryScroll = scrollVal;
      }
      render();
      return;
    }
    const subCatHit = (runtime.lastHitMap.subCategoryPills || runtime.lastHitMap.skillCategoryPills || []).find(
      (p) => row === p.row && col >= p.startCol && col <= p.endCol
    );
    if (subCatHit) {
      const targetType = subCatHit.typeId || state.tabFilter?.discover || 'skill';
      if (state.tabFilter && state.tabFilter.discover !== targetType) {
        state.tabFilter.discover = targetType;
      }
      const nextSlug = setActiveDiscoverSubCategory(state, subCatHit.categoryId, targetType);
      resetTabSelection('discover');
      state.inspectorScroll = 0;
      const lbl = nextSlug === 'all' ? 'All' : getSubCategoryMeta(targetType, nextSlug)?.label || nextSlug;
      const typeLbl =
        targetType === 'skill'
          ? 'Skill'
          : (TAB_FILTERS.discover.find((f) => f.id === targetType)?.label || targetType);
      setNavigationStatus(state, `${typeLbl} category: ${lbl}`);
      render();
      return;
    }
    const pillArrowHit = (runtime.lastHitMap.filterPillArrows || []).find(
      (a) => row === a.row && col >= a.startCol && col <= a.endCol
    );
    if (pillArrowHit) {
      state.tabFilterScroll = {
        ...(state.tabFilterScroll && typeof state.tabFilterScroll === 'object' ? state.tabFilterScroll : {}),
        [pillArrowHit.tabId]: {
          offset: pillArrowHit.targetOffset,
          anchorFilter: pillArrowHit.anchorFilter,
        },
      };
      render();
      return;
    }
    const pillHit = (runtime.lastHitMap.filterPills || []).find((p) => row === p.row && col >= p.startCol && col <= p.endCol);
    if (pillHit) {
      state.tabFilter[pillHit.tabId] = pillHit.filterId;
      if (pillHit.tabId === 'discover') {
        resetDiscoverSubCategory(state);
      }
      if (state.tabFilterScroll && typeof state.tabFilterScroll === 'object') {
        delete state.tabFilterScroll[pillHit.tabId];
      }
      resetTabSelection(pillHit.tabId);
      state.inspectorScroll = 0;
      render();
      return;
    }
    const sortHit = runtime.lastHitMap.sortPill;
    if (sortHit && row === sortHit.row && col >= sortHit.startCol && col <= sortHit.endCol) {
      const sortDefs = TAB_SORTS[sortHit.tabId] || [{ id: 'default', label: 'Default' }];
      const curIdx = sortDefs.findIndex((s) => s.id === (state.tabSort[sortHit.tabId] || sortDefs[0].id));
      const nextSort = sortDefs[(curIdx + 1) % sortDefs.length];
      state.tabSort[sortHit.tabId] = nextSort.id;
      state.inspectorScroll = 0;
      setNavigationStatus(state, `Sorted by ${nextSort.label}`);
      render();
      return;
    }

    // 8. Master list row click (single click selects, double click opens Action Palette)
    const rowHit = (runtime.lastHitMap.rows || []).find((r) => row === r.row && col >= r.startCol && col <= r.endCol);
    if (rowHit) {
      const now = Date.now();
      const isDoubleClick = runtime.lastClick.tab === state.tab && runtime.lastClick.idx === rowHit.idx && now - runtime.lastClick.ts < 450;
      runtime.lastClick = { tab: state.tab, idx: rowHit.idx, ts: now };
      setSelection(state.tab, rowHit.idx);
      state.filtering = false;
      if (isDoubleClick) {
        openActionMenu();
      } else {
        render();
      }
    }
  }

  return handleMouse;
}

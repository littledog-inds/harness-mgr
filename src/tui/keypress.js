import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { IS_WIN } from '../platform.js';
import { isEnterKey, isUpKey, isDownKey, isLeftKey, isRightKey } from './input.js';
import {
  appendLogModalLine,
  finalizeLogModalLines,
  getLogModalViewportHeight,
  getEffectiveLogLines,
  scrollLogModal,
  formatLogModalOutcomeNotice,
  canModalApproveBlockedScripts,
} from './modals.js';
import { getEcosystemHarnesses } from './ecosystem.js';
import { handleSettingsModalKey } from './settings.js';
import { handleWelcomeModalKey } from './welcome.js';
import {
  buildCommandPaletteItems,
  filterPaletteItems,
  handleCommandPaletteKey,
} from './palette.js';
import { renderUnifiedDiff } from '../diff.js';
import { redactSecretsText } from '../redaction.js';
import { redactDoctorText } from '../doctor-tier3.js';
import { c, theme, stripAnsi, sanitizeText, segmentGraphemes, getIconMode } from '../ansi.js';
import { SKILL_CATEGORIES } from '../discover.js';
import { attachProcessInfo } from '../processes.js';
import { formatBytes, runDedupeRemovalPlan } from '../updater.js';
import {
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  isFixableWinTomlBackslashItem,
  isItemAutoFixable,
} from '../doctor-fixers.js';
import {
  MAX_BUG_DESCRIPTION_CHARS,
  truncateBugDescriptionSafe,
  rebuildBugReportDraftWithDescription,
} from './bug-report.js';
import {
  TAB_SORTS,
  getOrderedTabFilters,
  getVisibleTabs,
  clampTabIndex,
  getTabId,
  getTopActiveModal,
  resolveResolvablePathDir,
  batchKeyForItem,
  isBatchSelectableItem,
  clearBatchSelection,
  buildScopedUpdateAllConfirm,
} from './state.js';
import {
  canDiffModalOpenDoctor,
  canTextModalOpenDoctor,
  canQuickJumpSimpleDoctor,
  getSelectedBatchItems,
  getScopedUpdateTargets,
  toggleBatchSelectVisibleOutdated,
  getListForTab,
} from './lists.js';
import { buildRedactedModalText, scrubRedactedCopyText } from './render.js';

// Pure selection moves change no list input, so the frame reuses the memoized derived lists (#270).
const NAV_REUSE = Object.freeze({ reuseDerived: true });

// A saved PATH entry that waits for a shell restart must not be added again.
export function doctorItemAllowsAddPath(item) {
  return Boolean(item) && item.kind !== 'path-pending-restart';
}

export function createKeypressHandler({ state, runtime, services, core, actions, actionMenu }) {
  const {
    loadConfig,
    scanRunningProcesses,
    openExternalTarget,
    updateHostHarness,
    installDiscoverHarness,
    updateWslHarness,
    repairHostHarness,
    runNativeDoctor,
    removeInstallAction,
    cleanLeftoverArtifacts,
    approveAndRebuildNpmScripts,
    launchDesktopApp,
  } = services;
  const {
    stdout,
    isSmallTerminal,
    releaseNotesTracker,
    clearToastTimer,
    exitAltScreen,
    triggerExit,
    setNotice,
    copyTextToClipboard,
    copyDetailPopupContent,
    persistConfig,
    resetTabSelection,
    getActiveSelectionIdx,
    getActiveItem,
    setSelection,
    selectVisibleTab,
    applyConfigState,
    render,
    refreshAll,
    runInModal,
  } = core;
  const {
    buildModalBundle,
    buildTextModalBundle,
    openTroubleshootAgentPicker,
    openDedupePicker,
    openReleaseNotesModal,
    showErrorDetails,
    buildDiffModalForItem,
    buildInstalledEcoPreviewItem,
    openSkillInDoctor,
    previewEcosystemItem,
    previewDoctorMetadataModal,
    previewDoctorItem,
    askAgentForDoctorItem,
    confirmFixArch,
    confirmAddDirToPath,
    confirmAddToPath,
    jumpToDiscoverForInstall,
    confirmRemoveSkillCopy,
    confirmRemoveStaleLock,
    confirmApplyDoctorItemFix,
    confirmFixAllSafeAutoDoctorItems,
    runBatchNativeDoctors,
    copyRedactedDoctorReport,
    toggleDesktopDetection,
    scanTargetWslDistro,
    confirmStopWsl,
    confirmSelfUpdate,
    openThemeSelector,
    openSettingsModal,
    scrollDetailPopup,
    openDetailPopup,
    openCommandPalette,
    refreshLiveMuxPanes,
    focusSelectedMuxPane,
    peekSelectedMuxPane,
    launchHarnessItem,
    openNoticesModal,
    createManualBackupAction,
    openBackupSnapshotFiles,
    openBackupFileDiff,
    confirmRestoreBackup,
    toggleBatchSelectCurrent,
    confirmBatchUpdateInstalled,
    confirmBatchInstallDiscover,
    confirmInstallDiscoverItem,
    previewThemeIndex,
    saveSelectedTheme,
    cancelThemeSelector,
    switchToTab,
    toggleViewModeAction,
    cycleIconModeAction,
    getWelcomeCallbacks,
    toggleMouseAction,
    getSettingsCallbacks,
    getCommandPaletteActions,
    openBugReportModal,
    openBugReportForActiveContext,
    closeBugReportModal,
    toggleBugReportDiagnostics,
    updateBugReportDescription,
    submitBugReportBrowser,
    submitBugReportGh,
    installGhFromBugReport,
  } = actions;
  const { openEcosystemItemTarget, openActionMenu, confirmDedupeSelection } = actionMenu;

  async function handleKeypress(str, key) {
    if (runtime.exited || runtime.tuiSuspended) return;
    if (key?.ctrl && key.name === 'c') {
      // If a command is currently running inside the modal, cancel just that command first
      if (state.modal?.running && state.modal.controller) {
        state.modal.controller.abort();
        render();
        return;
      }
      triggerExit(0);
      return;
    }

    // Small-terminal lock (<60x18): only allow Ctrl+C (above), q (quit), and x (cancel running log modal)
    if (isSmallTerminal()) {
      if (state.modal?.running && (str === 'x' || str === 'X')) {
        state.modal.controller?.abort();
        render();
        return;
      }
      if (str === 'q' && !key?.ctrl && !key?.meta) {
        if (state.modal?.running && state.modal.controller) {
          state.modal.controller.abort();
          render();
          return;
        }
        triggerExit(0);
        return;
      }
      return;
    }

    const topModal = getTopActiveModal(state);

    // Live filter typing mode (only active when no modal is open above the main list)
    if (!topModal && state.filtering) {
      if (key?.name === 'escape') {
        state.filter = '';
        state.filtering = false;
        state.statusMessage = 'Filter cleared';
        render();
        return;
      }
      if (isEnterKey(key, str)) {
        state.filtering = false;
        render();
        return;
      }
      if (key?.name === 'backspace') {
        state.filter = state.filter.slice(0, -1);
        render();
        return;
      }
      if (str && str.length === 1 && str >= ' ' && str !== '\x7f' && !key?.ctrl && !key?.meta) {
        state.filter += str;
        render();
      }
      return;
    }

    // Help overlay
    if (topModal === 'help') {
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.helpMaxScroll) || 0));
      if (str === '?' || key?.name === 'escape' || str === 'q' || isEnterKey(key, str)) {
        state.showHelp = false;
        state.helpScroll = 0;
        render();
        return;
      }
      if (str === 'B') {
        state.showHelp = false;
        state.helpScroll = 0;
        openBugReportForActiveContext?.({ includeDiagnostics: true });
        return;
      }
      if (maxScroll > 0 && (isUpKey(key) || str === 'k')) {
        state.helpScroll = Math.max(0, Math.min(maxScroll, state.helpScroll || 0) - 1);
        render();
        return;
      }
      if (maxScroll > 0 && (isDownKey(key) || str === 'j')) {
        state.helpScroll = Math.min(maxScroll, (state.helpScroll || 0) + 1);
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'pageup') {
        state.helpScroll = Math.max(0, Math.min(maxScroll, state.helpScroll || 0) - 6);
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'pagedown') {
        state.helpScroll = Math.min(maxScroll, (state.helpScroll || 0) + 6);
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'home') {
        state.helpScroll = 0;
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'end') {
        state.helpScroll = maxScroll;
        render();
        return;
      }
      return;
    }

    // Live-preview Theme Selector overlay (above Settings so Settings -> Theme works seamlessly)
    if (topModal === 'theme') {
      const tm = state.themeModal;
      if (key?.name === 'escape' || str === 'q' || str === 't') {
        cancelThemeSelector(tm);
        return;
      }
      if (isUpKey(key) || isLeftKey(key) || str === 'k') {
        previewThemeIndex(tm, tm.selected - 1);
        return;
      }
      if (isDownKey(key) || isRightKey(key) || str === 'j') {
        previewThemeIndex(tm, tm.selected + 1);
        return;
      }
      if (key?.name === 'pageup') {
        previewThemeIndex(tm, tm.selected - 6);
        return;
      }
      if (key?.name === 'pagedown') {
        previewThemeIndex(tm, tm.selected + 6);
        return;
      }
      if (key?.name === 'home') {
        previewThemeIndex(tm, 0);
        return;
      }
      if (key?.name === 'end') {
        previewThemeIndex(tm, tm.themes.length - 1);
        return;
      }
      if (isEnterKey(key, str) || key?.name === 'space') {
        saveSelectedTheme(tm);
      }
      return;
    }

    // Unified [P] / [,] Preferences modal
    if (topModal === 'settings') {
      handleSettingsModalKey(state.settingsModal, str, key, getSettingsCallbacks(), {
        isTwoPane: runtime.lastCols >= 76,
        totalW: runtime.lastCols,
        totalH: Math.max(10, (runtime.lastRows || stdout.rows || 30) - 3),
      });
      render();
      return;
    }

    // Welcome / What's New card modal
    if (topModal === 'welcome') {
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.welcomeMaxScroll) || 0));
      handleWelcomeModalKey(state.welcomeModal, str, key, getWelcomeCallbacks(), { maxScroll });
      render();
      return;
    }

    // Global searchable Command Palette (`:` / `Ctrl+P`)
    if (topModal === 'palette') {
      const pm = state.paletteModal;
      const allItems = buildCommandPaletteItems(state, getCommandPaletteActions());
      const filtered = filterPaletteItems(allItems, pm.query);
      const res = handleCommandPaletteKey(pm, filtered, str, key, {
        totalH: Math.max(10, (runtime.lastRows || stdout.rows || 30) - 3),
        onClose: () => {
          state.paletteModal = null;
        },
        onRender: () => render(),
      });
      if (res.action === 'close') {
        render();
      } else if (res.action === 'execute') {
        await res.result;
        render();
      }
      return;
    }

    // Live Processes & RAM modal
    if (topModal === 'processes') {
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.psMaxScroll) || 0));
      const muxPanes = Array.isArray(state.muxPanes) ? state.muxPanes : [];
      if (key?.name === 'escape' || str === 'q' || str === 'M') {
        state.psModal = false;
        state.psScroll = 0;
        render();
        return;
      }
      if (isEnterKey(key, str)) {
        if (muxPanes.length > 0 && typeof focusSelectedMuxPane === 'function') {
          await focusSelectedMuxPane();
          return;
        }
        state.psModal = false;
        state.psScroll = 0;
        render();
        return;
      }
      if (str === 'f' && muxPanes.length > 0 && typeof focusSelectedMuxPane === 'function') {
        await focusSelectedMuxPane();
        return;
      }
      if (str === 'p' && muxPanes.length > 0 && typeof peekSelectedMuxPane === 'function') {
        await peekSelectedMuxPane();
        return;
      }
      if ((key?.name === 'tab' || str === ']') && muxPanes.length > 1) {
        state.psSelectedPane = ((state.psSelectedPane || 0) + 1) % muxPanes.length;
        render();
        return;
      }
      if (str === '[' && muxPanes.length > 1) {
        state.psSelectedPane = ((state.psSelectedPane || 0) - 1 + muxPanes.length) % muxPanes.length;
        render();
        return;
      }
      if (isUpKey(key) || str === 'k') {
        if (maxScroll === 0 && muxPanes.length > 1) {
          state.psSelectedPane = Math.max(0, (state.psSelectedPane || 0) - 1);
        } else {
          state.psScroll = Math.max(0, Math.min(maxScroll, state.psScroll || 0) - 1);
        }
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        if (maxScroll === 0 && muxPanes.length > 1) {
          state.psSelectedPane = Math.min(muxPanes.length - 1, (state.psSelectedPane || 0) + 1);
        } else {
          state.psScroll = Math.min(maxScroll, (state.psScroll || 0) + 1);
        }
        render();
        return;
      }
      if (key?.name === 'pageup') {
        state.psScroll = Math.max(0, Math.min(maxScroll, state.psScroll || 0) - 5);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        state.psScroll = Math.min(maxScroll, (state.psScroll || 0) + 5);
        render();
        return;
      }
      if (key?.name === 'home') {
        state.psScroll = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        state.psScroll = maxScroll;
        render();
        return;
      }
      if (str === 'r') {
        state.processInfo = await scanRunningProcesses();
        attachProcessInfo(state.harnesses, state.desktopInfo, state.processInfo);
        if (typeof refreshLiveMuxPanes === 'function') {
          await refreshLiveMuxPanes();
        } else {
          render();
        }
        return;
      }
      if (str === 's') {
        state.tabSort.installed = 'ram';
        state.psModal = false;
        state.psScroll = 0;
        switchToTab('installed');
        return;
      }
      if (str === 'S' && IS_WIN) {
        state.psModal = false;
        state.psScroll = 0;
        confirmStopWsl(null);
        return;
      }
      return;
    }

    // Activity & Notices popup modal (`N`)
    if (topModal === 'notices') {
      const nm = state.noticesModal;
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.noticesMaxScroll) || 0));
      if (key?.name === 'escape' || str === 'N' || str === 'q') {
        state.noticesModal = null;
        render();
        return;
      }
      if (str === 'c' || str === 'C') {
        const history = Array.isArray(state.noticeHistory) ? state.noticeHistory.filter(Boolean) : [];
        if (history.length === 0) {
          state.statusMessage = 'No notices to copy';
          render();
          return;
        }
        // Scrub each entry independently without re-running the 256 KiB tail-cap across the aggregate,
        // so large newest-first notice histories never drop the latest errors.
        const payload = history
          .map((entry) => {
            const d = entry.ts instanceof Date ? entry.ts : new Date(entry.ts);
            const tsStr = Number.isFinite(d.getTime())
              ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`
              : '--:--:--';
            const lvl = scrubRedactedCopyText(String(entry.level || 'info'))
              .replace(/\r?\n/g, ' ')
              .trim() || 'info';
            const txt = scrubRedactedCopyText(String(entry.text ?? ''))
              .replace(/\r?\n/g, ' ')
              .trim();
            return `[${tsStr}] [${lvl}] ${txt}`;
          })
          .join('\n');
        copyTextToClipboard(payload, {
          onResult: (ok) => {
            setNotice(ok ? 'ok' : 'warn', ok ? 'Copied redacted notices to clipboard' : 'Clipboard unavailable');
          },
        });
        return;
      }
      if (str === 'B') {
        state.noticesModal = null;
        openBugReportModal?.({
          contextKind: 'notice',
          noticeHistory: Array.isArray(state.noticeHistory) ? state.noticeHistory.slice(0, 15) : [],
          includeDiagnostics: true,
        });
        return;
      }
      if (str === 'X' || key?.name === 'delete') {
        state.noticeHistory = [];
        nm.scrollOffset = 0;
        render();
        return;
      }
      if (isUpKey(key) || str === 'k') {
        nm.scrollOffset = Math.max(0, (nm.scrollOffset || 0) - 1);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        nm.scrollOffset = Math.min(maxScroll, (nm.scrollOffset || 0) + 1);
        render();
        return;
      }
      if (key?.name === 'pageup') {
        nm.scrollOffset = Math.max(0, (nm.scrollOffset || 0) - 6);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        nm.scrollOffset = Math.min(maxScroll, (nm.scrollOffset || 0) + 6);
        render();
        return;
      }
      if (key?.name === 'home') {
        nm.scrollOffset = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        nm.scrollOffset = maxScroll;
        render();
        return;
      }
      return;
    }

    // Contextual Action Palette overlay (checked before textModal/modal so Troubleshoot picker stacks cleanly on top)
    if (topModal === 'actionMenu') {
      const menu = state.actionMenu;
      if (key?.name === 'escape' || str === 'q') {
        state.actionMenu = null;
        render();
        return;
      }
      if (isUpKey(key) || isLeftKey(key) || str === 'k') {
        menu.selected = Math.max(0, menu.selected - 1);
        render();
        return;
      }
      if (isDownKey(key) || isRightKey(key) || str === 'j') {
        menu.selected = Math.min(menu.actions.length - 1, menu.selected + 1);
        render();
        return;
      }
      if (key?.name === 'tab') {
        menu.selected = (menu.selected + (key.shift ? menu.actions.length - 1 : 1)) % menu.actions.length;
        render();
        return;
      }
      if (key?.name === 'home') {
        menu.selected = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        menu.selected = menu.actions.length - 1;
        render();
        return;
      }
      if (str && /^[1-9]$/.test(str)) {
        const idx = Number(str) - 1;
        if (idx < menu.actions.length) {
          const visibleItems = Array.isArray(runtime.lastHitMap?.modalItems) ? runtime.lastHitMap.modalItems : [];
          const isVisible = visibleItems.length === 0 || visibleItems.some((m) => m.idx === idx);
          if (isVisible) {
            const chosen = menu.actions[idx];
            state.actionMenu = null;
            await chosen.run();
          } else {
            menu.selected = idx;
            render();
          }
        }
        return;
      }
      if (isEnterKey(key, str) || key?.name === 'space') {
        const chosen = menu.actions[menu.selected];
        state.actionMenu = null;
        if (chosen) await chosen.run();
        return;
      }
      return;
    }

    // Diff Viewer modal overlay (#84)
    if (topModal === 'diff') {
      const dm = state.diffModal;
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.diffModalMaxScroll) || 0));
      const hunkLines = Array.isArray(runtime.lastHitMap.diffModalHunkLines) ? runtime.lastHitMap.diffModalHunkLines : [];
      if (key?.name === 'escape' || str === 'q') {
        state.diffModal = null;
        render();
        return;
      }
      if (str === 'f') {
        dm.changesOnly = !dm.changesOnly;
        dm.scrollOffset = 0;
        render();
        return;
      }
      if (str === 's') {
        dm.mode = dm.mode === 'unified' ? 'side-by-side' : 'unified';
        dm.scrollOffset = 0;
        render();
        return;
      }
      if ((str === '[' || str === ']') && Array.isArray(dm.pairs) && dm.pairs.length > 1) {
        const delta = str === ']' ? 1 : -1;
        const nextIdx = (dm.pairIndex + delta + dm.pairs.length) % dm.pairs.length;
        const rebuilt = buildDiffModalForItem(dm.item, nextIdx, dm.mode, dm.changesOnly);
        if (rebuilt) state.diffModal = rebuilt;
        render();
        return;
      }
      const reachableHunks = [
        ...new Set(hunkLines.map((idx) => Math.max(0, Math.min(maxScroll, idx)))),
      ].sort((a, b) => a - b);
      if (str === 'n' && reachableHunks.length > 0) {
        const cur = dm.scrollOffset || 0;
        const nextHunk = reachableHunks.find((idx) => idx > cur);
        dm.scrollOffset = nextHunk !== undefined ? nextHunk : reachableHunks[0];
        render();
        return;
      }
      if (str === 'N' && reachableHunks.length > 0) {
        const cur = dm.scrollOffset || 0;
        let prevHunk = reachableHunks[reachableHunks.length - 1];
        for (let i = reachableHunks.length - 1; i >= 0; i--) {
          if (reachableHunks[i] < cur) {
            prevHunk = reachableHunks[i];
            break;
          }
        }
        dm.scrollOffset = prevHunk;
        render();
        return;
      }
      if (str === 'd' && canDiffModalOpenDoctor(state, dm)) {
        openSkillInDoctor(dm.item);
        return;
      }
      if (str === 'B') {
        const diffLines = dm.diffResult?.ok
          ? renderUnifiedDiff(dm.diffResult, {
              leftLabel: dm.leftLabel,
              rightLabel: dm.rightLabel,
              changesOnly: dm.changesOnly,
            })
              .map((l) => stripAnsi(l))
              .slice(0, 60)
          : [];
        state.diffModal = null;
        openBugReportModal?.({
          contextKind: 'preview',
          preview: {
            kind: 'diff',
            title: dm.title || 'Diff preview',
            lines: diffLines,
          },
          includeDiagnostics: false,
        });
        return;
      }
      if (str === 'c') {
        if (!dm.diffResult?.ok) {
          setNotice('warn', 'Cannot copy diff: one or both files could not be read');
          render();
          return;
        }
        const unified = renderUnifiedDiff(dm.diffResult, {
          leftLabel: dm.leftLabel,
          rightLabel: dm.rightLabel,
          changesOnly: dm.changesOnly,
        })
          .map((l) => stripAnsi(l))
          .join('\n');
        const safePayload = dm.item?.doctorRedact
          ? redactDoctorText(redactSecretsText(unified), { tokenReplacement: '<REDACTED>' })
          : redactSecretsText(unified);
        copyTextToClipboard(safePayload, {
          onResult: (ok) => {
            setNotice(ok ? 'ok' : 'warn', ok ? 'Copied redacted unified diff to clipboard' : 'Clipboard unavailable');
          },
        });
        return;
      }
      if (isUpKey(key) || str === 'k') {
        dm.scrollOffset = Math.max(0, Math.min(maxScroll, dm.scrollOffset || 0) - 1);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        dm.scrollOffset = Math.min(maxScroll, (dm.scrollOffset || 0) + 1);
        render();
        return;
      }
      if (key?.name === 'pageup') {
        dm.scrollOffset = Math.max(0, Math.min(maxScroll, dm.scrollOffset || 0) - 10);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        dm.scrollOffset = Math.min(maxScroll, (dm.scrollOffset || 0) + 10);
        render();
        return;
      }
      if (key?.name === 'home') {
        dm.scrollOffset = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        dm.scrollOffset = maxScroll;
        render();
        return;
      }
      return;
    }

    // Bug Report Preview modal overlay (#206, #314) — stacks cleanly above log modal & detail popup
    if (topModal === 'bugReport') {
      const bm = state.bugReportModal;
      if (bm.editingDescription) {
        if (key?.name === 'escape') {
          bm.editingDescription = false;
          bm.editBuffer = '';
          render();
          return;
        }
        // Bare LF (\n) in raw mode comes from unbracketed pasted newlines (interactive Enter sends CR \r).
        // Preserve it in editBuffer instead of committing so split-chunk pastes cannot trigger preview shortcuts.
        if (str === '\n' && !key?.ctrl && !key?.meta) {
          const cur = String(bm.editBuffer || '');
          const remaining = Math.max(0, MAX_BUG_DESCRIPTION_CHARS - cur.length);
          if (remaining > 0) {
            bm.editBuffer = cur + '\n';
            render();
          }
          return;
        }
        if (key?.name === 'return' || str === '\r') {
          if (typeof updateBugReportDescription === 'function') {
            updateBugReportDescription(bm, bm.editBuffer);
          } else {
            const rebuilt = rebuildBugReportDraftWithDescription(bm, bm.editBuffer);
            Object.assign(bm, rebuilt, {
              editingDescription: false,
              editBuffer: '',
              scrollOffset: 0,
              _lastEditCommitAt: Date.now(),
            });
            render();
          }
          return;
        }
        if (key?.ctrl && key?.name === 'u') {
          if (bm.editBuffer) {
            bm.editBuffer = '';
            render();
          }
          return;
        }
        if (key?.ctrl && key?.name === 'w') {
          const next = String(bm.editBuffer || '').replace(/\S+\s*$/, '');
          if (next !== bm.editBuffer) {
            bm.editBuffer = next;
            render();
          }
          return;
        }
        if (key?.name === 'backspace' || str === '\x7f' || str === '\b') {
          const chars = Array.from(segmentGraphemes(String(bm.editBuffer || '')));
          if (chars.length > 0) {
            chars.pop();
            bm.editBuffer = chars.join('');
            render();
          }
          return;
        }
        if (str && !key?.ctrl && !key?.meta) {
          const cleaned = sanitizeText(str).replace(/[\r\n\t]+/g, ' ');
          if (cleaned) {
            const cur = String(bm.editBuffer || '');
            const remaining = Math.max(0, MAX_BUG_DESCRIPTION_CHARS - cur.length);
            const addition = truncateBugDescriptionSafe(cleaned, remaining);
            if (addition) {
              bm.editBuffer = cur + addition;
              render();
            }
          }
        }
        return;
      }

      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.bugReportMaxScroll) || 0));
      if (key?.name === 'escape' || str === 'q') {
        if (typeof closeBugReportModal === 'function') {
          closeBugReportModal();
        } else {
          state.bugReportModal = null;
          render();
        }
        return;
      }
      if (!bm.submitting && (str === 'e' || str === 'E')) {
        bm.editingDescription = true;
        bm.editBuffer = String(bm.description || '');
        render();
        return;
      }
      if (!bm.submitting && (str === 'd' || str === 'D')) {
        toggleBugReportDiagnostics?.(bm);
        return;
      }
      if (str === 'c' || str === 'C') {
        const text = String(bm.body || '');
        if (!text) {
          bm.statusKind = 'info';
          bm.statusMessage = 'Nothing to copy';
          setNotice('info', 'Nothing to copy');
          render();
          return;
        }
        copyTextToClipboard(text, {
          onResult: (ok) => {
            const msg = ok ? 'Copied redacted bug report to clipboard' : 'Clipboard unavailable';
            if (state.bugReportModal === bm) {
              bm.statusKind = ok ? 'ok' : 'warn';
              bm.statusMessage = msg;
            }
            setNotice(ok ? 'ok' : 'warn', msg);
          },
        });
        return;
      }
      const justCommittedEdit =
        Number.isFinite(bm._lastEditCommitAt) && Date.now() - bm._lastEditCommitAt < 25;
      if (!bm.submitting && !justCommittedEdit && (str === 'o' || str === 'O' || isEnterKey(key, str))) {
        if (typeof submitBugReportBrowser === 'function') {
          await submitBugReportBrowser(bm);
        }
        return;
      }
      if (!bm.submitting && !justCommittedEdit && (str === 'g' || str === 'G')) {
        if (typeof submitBugReportGh === 'function') {
          await submitBugReportGh(bm);
        }
        return;
      }
      if (!bm.submitting && !justCommittedEdit && (str === 'i' || str === 'I')) {
        if (typeof installGhFromBugReport === 'function') {
          await installGhFromBugReport(bm);
        }
        return;
      }
      if (isUpKey(key) || str === 'k') {
        bm.scrollOffset = Math.max(0, Math.min(maxScroll, bm.scrollOffset || 0) - 1);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        bm.scrollOffset = Math.min(maxScroll, (bm.scrollOffset || 0) + 1);
        render();
        return;
      }
      if (key?.name === 'pageup') {
        bm.scrollOffset = Math.max(0, Math.min(maxScroll, bm.scrollOffset || 0) - 8);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        bm.scrollOffset = Math.min(maxScroll, (bm.scrollOffset || 0) + 8);
        render();
        return;
      }
      if (key?.name === 'home') {
        bm.scrollOffset = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        bm.scrollOffset = maxScroll;
        render();
        return;
      }
      return;
    }

    // Text preview modal (release notes / changelog / redacted preview / error details)
    if (topModal === 'text') {
      const tm = state.textModal;
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.textModalMaxScroll) || 0));
      if (key?.name === 'escape' || str === 'q' || isEnterKey(key, str)) {
        const restorePs = Boolean(tm?.restorePsModal);
        state.textModal = null;
        if (restorePs) {
          state.psModal = true;
        }
        render();
        return;
      }
      if (str === 'c') {
        const text = buildRedactedModalText(tm);
        if (!text) {
          setNotice('info', 'Nothing to copy');
          render();
          return;
        }
        copyTextToClipboard(text, {
          onResult: (ok) => {
            setNotice(ok ? 'ok' : 'warn', ok ? 'Copied modal output to clipboard (redacted)' : 'Clipboard unavailable');
          },
        });
        return;
      }
      if (str === 'a') {
        const bundle = buildTextModalBundle(tm);
        openTroubleshootAgentPicker(bundle, {
          title: tm.title,
          ok: typeof tm.title === 'string' && tm.title.startsWith('Error') ? false : undefined,
          lines: tm.lines || [],
        });
        return;
      }
      if (str === 'B') {
        openBugReportModal?.({
          contextKind: 'preview',
          preview: {
            kind: 'text',
            title: tm.title || 'Text preview',
            lines: Array.isArray(tm.lines) ? tm.lines : [],
          },
          includeDiagnostics: false,
        });
        return;
      }
      if (str === 'd' && canTextModalOpenDoctor(state, tm)) {
        openSkillInDoctor(tm.doctorItem);
        return;
      }
      if (str === 'o' && tm.url) {
        openExternalTarget(tm.url);
        state.statusMessage = `Opened ${tm.url}`;
        render();
        return;
      }
      if (isUpKey(key) || str === 'k') {
        tm.scrollOffset = Math.max(0, Math.min(maxScroll, tm.scrollOffset || 0) - 1);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        tm.scrollOffset = Math.min(maxScroll, (tm.scrollOffset || 0) + 1);
        render();
        return;
      }
      if (key?.name === 'pageup') {
        tm.scrollOffset = Math.max(0, Math.min(maxScroll, tm.scrollOffset || 0) - 8);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        tm.scrollOffset = Math.min(maxScroll, (tm.scrollOffset || 0) + 8);
        render();
        return;
      }
      if (key?.name === 'home') {
        tm.scrollOffset = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        tm.scrollOffset = maxScroll;
        render();
        return;
      }
      return;
    }

    // Dedupe Picker overlay
    if (topModal === 'picker') {
      const pk = state.picker;
      if (key?.name === 'escape' || str === 'q') {
        state.picker = null;
        state.statusMessage = 'Cancelled';
        render();
        return;
      }
      if (isUpKey(key) || isLeftKey(key) || str === 'k') {
        pk.selected = Math.max(0, pk.selected - 1);
        render();
        return;
      }
      if (isDownKey(key) || isRightKey(key) || str === 'j') {
        pk.selected = Math.min(pk.copies.length - 1, pk.selected + 1);
        render();
        return;
      }
      if (key?.name === 'pageup') {
        pk.selected = Math.max(0, pk.selected - 4);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        pk.selected = Math.min(pk.copies.length - 1, pk.selected + 4);
        render();
        return;
      }
      if (key?.name === 'tab') {
        pk.selected = (pk.selected + (key.shift ? pk.copies.length - 1 : 1)) % pk.copies.length;
        render();
        return;
      }
      if (key?.name === 'home') {
        pk.selected = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        pk.selected = pk.copies.length - 1;
        render();
        return;
      }
      if (str && /^[1-9]$/.test(str)) {
        const idx = Number(str) - 1;
        if (idx < pk.copies.length) {
          pk.selected = idx;
          render();
        }
        return;
      }
      if (isEnterKey(key, str) || key?.name === 'space') {
        await confirmDedupeSelection(pk);
      }
      return;
    }

    // Confirmation overlay (supports ←→ / Tab for buttons, ↑↓ / PgUp / PgDn for scrolling long target lists, and y / n / q / Esc)
    if (topModal === 'confirm') {
      const cf = state.confirm;
      if (typeof cf.selected !== 'number') cf.selected = cf.destructive ? 1 : 0;
      const maxScroll = Math.max(0, Number(runtime.lastHitMap.confirmMaxScroll) || 0);
      if (maxScroll > 0 && (isUpKey(key) || str === 'k')) {
        cf.scrollOffset = Math.max(0, (cf.scrollOffset || 0) - 1);
        render();
        return;
      }
      if (maxScroll > 0 && (isDownKey(key) || str === 'j')) {
        cf.scrollOffset = Math.min(maxScroll, (cf.scrollOffset || 0) + 1);
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'pageup') {
        cf.scrollOffset = Math.max(0, (cf.scrollOffset || 0) - 5);
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'pagedown') {
        cf.scrollOffset = Math.min(maxScroll, (cf.scrollOffset || 0) + 5);
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'home') {
        cf.scrollOffset = 0;
        render();
        return;
      }
      if (maxScroll > 0 && key?.name === 'end') {
        cf.scrollOffset = maxScroll;
        render();
        return;
      }
      if (isLeftKey(key) || (maxScroll === 0 && (isUpKey(key) || str === 'k')) || str === 'h') {
        cf.selected = 0;
        render();
        return;
      }
      if (isRightKey(key) || (maxScroll === 0 && (isDownKey(key) || str === 'j')) || str === 'l') {
        cf.selected = 1;
        render();
        return;
      }
      if (key?.name === 'tab') {
        cf.selected = cf.selected === 0 ? 1 : 0;
        render();
        return;
      }
      if (str === 'y' || str === 'Y' || ((isEnterKey(key, str) || key?.name === 'space') && cf.selected === 0)) {
        const fn = cf.onConfirm;
        state.confirm = null;
        await fn();
        return;
      }
      if (
        str === 'n' ||
        str === 'N' ||
        str === 'q' ||
        str === 'Q' ||
        key?.name === 'escape' ||
        ((isEnterKey(key, str) || key?.name === 'space') && cf.selected === 1)
      ) {
        state.confirm = null;
        state.statusMessage = 'Cancelled';
        render();
        return;
      }
      return;
    }

    // Backups & Restore modal (#199)
    if (topModal === 'backup') {
      const bm = state.backupModal;
      const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.backupMaxScroll) || 0));
      if (key?.name === 'escape' || str === 'q') {
        state.backupModal = null;
        render();
        return;
      }
      if (bm.view === 'diff') {
        if (key?.name === 'backspace') {
          bm.view = 'files';
          bm.diffScroll = 0;
          render();
          return;
        }
        if (str === 'r' && bm.diffTargetPath) {
          confirmRestoreBackup?.(bm, bm.diffTargetPath);
          return;
        }
        if (isUpKey(key) || str === 'k') {
          bm.diffScroll = Math.max(0, Math.min(maxScroll, bm.diffScroll || 0) - 1);
          render();
          return;
        }
        if (isDownKey(key) || str === 'j') {
          bm.diffScroll = Math.min(maxScroll, (bm.diffScroll || 0) + 1);
          render();
          return;
        }
        if (key?.name === 'pageup') {
          bm.diffScroll = Math.max(0, Math.min(maxScroll, bm.diffScroll || 0) - 8);
          render();
          return;
        }
        if (key?.name === 'pagedown') {
          bm.diffScroll = Math.min(maxScroll, (bm.diffScroll || 0) + 8);
          render();
          return;
        }
        if (key?.name === 'home') {
          bm.diffScroll = 0;
          render();
          return;
        }
        if (key?.name === 'end') {
          bm.diffScroll = maxScroll;
          render();
          return;
        }
        return;
      }
      if (bm.view === 'files') {
        const entries = Array.isArray(bm.activeSnapshot?.entries) ? bm.activeSnapshot.entries : [];
        if (key?.name === 'backspace') {
          bm.view = 'snapshots';
          bm.activeSnapshot = null;
          bm.selectedFile = 0;
          bm.fileScroll = 0;
          render();
          return;
        }
        if (isUpKey(key) || str === 'k') {
          if (entries.length > 0) bm.selectedFile = Math.max(0, (bm.selectedFile || 0) - 1);
          render();
          return;
        }
        if (isDownKey(key) || str === 'j') {
          if (entries.length > 0) bm.selectedFile = Math.min(entries.length - 1, (bm.selectedFile || 0) + 1);
          render();
          return;
        }
        if (key?.name === 'home') {
          bm.selectedFile = 0;
          render();
          return;
        }
        if (key?.name === 'end') {
          bm.selectedFile = Math.max(0, entries.length - 1);
          render();
          return;
        }
        if (str === 'v' || isEnterKey(key, str)) {
          openBackupFileDiff?.(bm);
          return;
        }
        if (str === 'r') {
          const entry = entries[bm.selectedFile];
          if (entry?.path) confirmRestoreBackup?.(bm, entry.path);
          return;
        }
        if (str === 'R') {
          confirmRestoreBackup?.(bm, null);
          return;
        }
        return;
      }
      // snapshots view
      const snaps = Array.isArray(bm.snapshots) ? bm.snapshots : [];
      if (str === 'n' || str === 'N') {
        createManualBackupAction?.('TUI checkpoint');
        return;
      }
      if (isUpKey(key) || str === 'k') {
        if (snaps.length > 0) bm.selectedSnap = Math.max(0, (bm.selectedSnap || 0) - 1);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        if (snaps.length > 0) bm.selectedSnap = Math.min(snaps.length - 1, (bm.selectedSnap || 0) + 1);
        render();
        return;
      }
      if (key?.name === 'home') {
        bm.selectedSnap = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        bm.selectedSnap = Math.max(0, snaps.length - 1);
        render();
        return;
      }
      if (isEnterKey(key, str)) {
        openBackupSnapshotFiles?.(bm);
        return;
      }
      return;
    }

    // Live output modal
    if (topModal === 'modal') {
      const m = state.modal;
      const logTotalH = Math.max(10, (runtime.lastRows || stdout.rows || 30) - 3);
      const viewportH = getLogModalViewportHeight(m, logTotalH);
      const maxOff = Math.max(0, getEffectiveLogLines(m).length - viewportH);
      if (str === 'c') {
        const text = buildRedactedModalText(m);
        if (!text) {
          setNotice('info', 'No output to copy yet');
          render();
          return;
        }
        copyTextToClipboard(text, {
          onResult: (ok) => {
            setNotice(ok ? 'ok' : 'warn', ok ? 'Copied command output to clipboard (redacted)' : 'Clipboard unavailable');
          },
        });
        return;
      }
      if (!m.running && str === 'A' && canModalApproveBlockedScripts(m)) {
        const groups =
          Array.isArray(m.allowScriptsGroups) && m.allowScriptsGroups.length > 0
            ? m.allowScriptsGroups
            : m.allowScriptsRemediation?.canRunInPrefix
              ? [
                  {
                    prefixDir: m.allowScriptsRemediation.prefixDir,
                    pkgNames: m.allowScriptsRemediation.pkgNames,
                    entries: m.blockedInstallScripts || [],
                    commands: m.allowScriptsRemediation.commands || [],
                  },
                ]
              : [];
        if (groups.length === 0) return;
        const confirmLines = [
          'npm 11.20+ reported install scripts not yet covered by allowScripts policy.',
          'Review carefully before approving (Cancel is preselected):',
          '',
        ];
        for (const grp of groups) {
          const grpSpecs = (grp.entries || []).map((e) => e.spec).filter(Boolean);
          const targets = grpSpecs.length > 0 ? grpSpecs : (grp.pkgNames || []);
          confirmLines.push(`Prefix: ${theme.accent2(sanitizeText(grp.prefixDir))}`);
          for (const entry of grp.entries || []) {
            confirmLines.push(
              `  • ${c.bold(theme.text(sanitizeText(entry.spec)))} ${theme.warn(`(${sanitizeText(entry.scripts)})`)}`
            );
          }
          confirmLines.push(`  $ ${theme.subtle(`npm install-scripts approve --allow-scripts-pin=true ${targets.join(' ')}`)}`);
          confirmLines.push('');
        }
        state.confirm = {
          title: 'Approve npm Install Scripts Policy',
          destructive: true,
          selected: 1,
          scrollOffset: 0,
          lines: confirmLines,
          onConfirm: async () => {
            if (state.modal !== m) return;
            if (m.baseOk === undefined) {
              m.baseOk = m.ok;
            }
            if (m.baseExitCode === undefined) {
              m.baseExitCode = m.exitCode;
            }
            const baseOk = m.baseOk;
            const baseExitCode = m.baseExitCode;
            const resolvedEntries = new Set();
            const ctrl = new AbortController();
            m.controller = ctrl;
            m.running = true;
            m.done = false;
            m.cancelled = false;
            m.follow = true;
            m._noticeEmitted = false;
            render();

            const streamLine = (line, isErr, meta = {}) => {
              if (state.modal !== m) return;
              appendLogModalLine(m, line, isErr, meta);
              render();
            };

            let allOk = true;
            let anyCancelled = false;
            let lastCode = 0;
            const remainingGroups = [];

            for (const grp of groups) {
              const grpSpecs = (grp.entries || []).map((e) => e.spec).filter(Boolean);
              if (ctrl.signal.aborted) {
                anyCancelled = true;
                allOk = false;
                remainingGroups.push(grp);
                continue;
              }
              const res = await approveAndRebuildNpmScripts({
                pkgNames: grp.pkgNames,
                specs: grpSpecs,
                prefixDir: grp.prefixDir,
                rebuild: false,
                onLine: streamLine,
                signal: ctrl.signal,
              });
              if (res?.cancelled || ctrl.signal.aborted) {
                anyCancelled = true;
                allOk = false;
                lastCode = typeof res?.code === 'number' ? res.code : 1;
                remainingGroups.push(grp);
              } else if (!res?.ok) {
                allOk = false;
                lastCode = typeof res?.code === 'number' ? res.code : 1;
                remainingGroups.push(grp);
              } else {
                for (const entry of grp.entries || []) {
                  resolvedEntries.add(entry);
                }
              }
            }

            if (state.modal !== m) return;
            const elapsedMs = Math.max(0, Date.now() - (m.startedAt || Date.now()));
            m.running = false;
            m.done = true;
            m.cancelled = anyCancelled;
            // Preserve original install/batch failure state while letting a successful retry restore baseOk
            m.ok = baseOk !== false && allOk && !anyCancelled;
            m.exitCode = baseOk === false ? baseExitCode : allOk && !anyCancelled ? (baseExitCode ?? 0) : lastCode;
            m.elapsedMs = elapsedMs;
            m.finalElapsed = (elapsedMs / 1000).toFixed(1);
            // Only remove entries belonging to resolved groups (preserving failed prefixes & global warnings)
            const remainingGroupEntries = remainingGroups.flatMap((g) => g.entries || []);
            const globalOrUngrouped = (m.blockedInstallScripts || []).filter(
              (entry) => !resolvedEntries.has(entry) && !remainingGroupEntries.includes(entry)
            );
            m.blockedInstallScripts = [...remainingGroupEntries, ...globalOrUngrouped];
            m.allowScriptsGroups = remainingGroups;
            if (m.blockedInstallScripts.length === 0) {
              m.allowScriptsRemediation = null;
            }
            finalizeLogModalLines(m);
            render();
          },
        };
        render();
        return;
      }
      if (!m.running && str === 'a') {
        const bundle = buildModalBundle(m);
        openTroubleshootAgentPicker(bundle, {
          title: m.title,
          ok: m.ok,
          cancelled: m.cancelled,
          exitCode: Number.isInteger(m.exitCode) ? m.exitCode : null,
          signal: m.signal || null,
          lines: m.lines || [],
        });
        return;
      }
      if (!m.running && (str === 'b' || str === 'B')) {
        openBugReportModal?.({ contextKind: 'log', modal: m });
        return;
      }
      if (m.running && (str === 'x' || str === 'X')) {
        m.controller?.abort();
        render();
        return;
      }
      if (!m.running && m.done && m.ok && m.allowRestart && (str === 'R' || str === 'r')) {
        exitAltScreen();
        const relaunch = spawnSync(process.execPath, [process.argv[1], ...process.argv.slice(2)], {
          stdio: 'inherit',
          shell: false,
        });
        if (relaunch.error) {
          console.error(`[hm] Failed to restart: ${relaunch.error.message}`);
          triggerExit(1);
          return;
        }
        triggerExit(relaunch.status ?? 0);
        return;
      }
      if (isUpKey(key) || str === 'k') {
        scrollLogModal(m, -1, logTotalH);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        scrollLogModal(m, 1, logTotalH);
        render();
        return;
      }
      if (key?.name === 'pageup') {
        scrollLogModal(m, -Math.max(4, Math.floor(viewportH / 2)), logTotalH);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        scrollLogModal(m, Math.max(4, Math.floor(viewportH / 2)), logTotalH);
        render();
        return;
      }
      if (key?.name === 'home') {
        m.follow = false;
        m.scrollOffset = 0;
        render();
        return;
      }
      if (str === 'G' || key?.name === 'end') {
        m.follow = true;
        m.scrollOffset = maxOff;
        render();
        return;
      }
      if (
        !m.running &&
        (isEnterKey(key, str) || key?.name === 'escape' || key?.name === 'space' || (m.done && (str === 'q' || str === 'Q')))
      ) {
        if (m._probeController) {
          try {
            m._probeController.abort();
          } catch {}
        }
        if (m.done && !m._noticeEmitted) {
          const outcomeNotice = formatLogModalOutcomeNotice(m);
          if (outcomeNotice) {
            setNotice(outcomeNotice.level, outcomeNotice.text);
          }
          m._noticeEmitted = true;
        }
        const shouldForceRefresh = !m.cancelled && Boolean(m.done);
        if (!shouldForceRefresh) {
          for (const [name, entry] of state.wslScans.entries()) {
            if (entry) state.wslScans.set(name, { ...entry, cached: true });
          }
        }
        state.modal = null;
        await refreshAll(shouldForceRefresh, { suppressRefreshNotice: Boolean(m.done) });
        if (typeof m.onClose === 'function') {
          m.onClose(m);
        }
      }
      return;
    }

    // Centered Detail Popup overlay (Space / I)
    if (topModal === 'detailPopup') {
      const dp = state.detailPopup;
      if (key?.name === 'escape' || key?.name === 'space' || str === ' ' || str === 'I' || str === 'q') {
        state.detailPopup = null;
        render();
        return;
      }
      if (isEnterKey(key, str)) {
        state.detailPopup = null;
        openActionMenu();
        return;
      }
      if (str === 'c') {
        copyDetailPopupContent();
        return;
      }
      if (str === 'a') {
        const tid = getTabId(state.tab, state);
        if (tid === 'doctor') {
          const docItem = getActiveItem('doctor');
          if (docItem) {
            state.detailPopup = null;
            askAgentForDoctorItem?.(docItem);
            return;
          }
        }
      }
      if (str === 'b' || str === 'B') {
        const tid = getTabId(state.tab, state);
        openBugReportModal?.({ contextKind: 'item', item: getActiveItem(tid), tabId: tid });
        return;
      }
      if (isUpKey(key) || str === 'k') {
        scrollDetailPopup(-1);
        render();
        return;
      }
      if (isDownKey(key) || str === 'j') {
        scrollDetailPopup(1);
        render();
        return;
      }
      if (key?.name === 'pageup') {
        scrollDetailPopup(-6);
        render();
        return;
      }
      if (key?.name === 'pagedown') {
        scrollDetailPopup(6);
        render();
        return;
      }
      if (key?.name === 'home') {
        dp.scroll = 0;
        render();
        return;
      }
      if (key?.name === 'end') {
        dp.scroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.detailPopupMaxScroll) || 0));
        render();
        return;
      }
      return;
    }

    // Global navigation & shortcuts
    if (str === 'q') {
      triggerExit(0);
      return;
    }
    if (key?.name === 'escape' && runtime.pendingReleaseNotesReqId !== 0) {
      releaseNotesTracker.invalidate();
      runtime.pendingReleaseNotesReqId = 0;
      state.statusMessage = 'Cancelled release notes fetch';
      render();
      return;
    }
    if (key?.name === 'escape' && (state.notice || state.toast)) {
      clearToastTimer();
      state.notice = null;
      state.toast = null;
      render();
      return;
    }
    if (key?.name === 'escape' && state.filter) {
      state.filter = '';
      state.statusMessage = 'Filter cleared';
      render();
      return;
    }
    if (key?.name === 'escape' && state.batchSelected instanceof Set && state.batchSelected.size > 0) {
      clearBatchSelection(state);
      setNotice('info', 'Selection cleared');
      render();
      return;
    }
    if (str === 'N') {
      openNoticesModal();
      return;
    }
    if (str === ':' || (key?.ctrl && (key.name === 'p' || key.name === 'k'))) {
      openCommandPalette();
      return;
    }
    if (str === 'P' || str === ',') {
      openSettingsModal();
      return;
    }
    if (str === 'V') {
      toggleViewModeAction();
      return;
    }
    if (key?.name === 'space' || str === ' ' || str === 'I') {
      openDetailPopup();
      return;
    }
    if (key?.ctrl && key.name === 'u') {
      confirmSelfUpdate();
      return;
    }
    if ((key?.ctrl && key.name === 'b') || str === '!') {
      openBugReportForActiveContext?.({ includeDiagnostics: true });
      return;
    }
    if (str === '/') {
      state.filtering = true;
      render();
      return;
    }
    if (str === '?') {
      state.filtering = false;
      state.showHelp = true;
      state.helpScroll = 0;
      render();
      return;
    }
    if (isEnterKey(key, str)) {
      openActionMenu();
      return;
    }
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
      return;
    }
    if (key?.name === 'tab' || isRightKey(key)) {
      const visible = getVisibleTabs(state);
      if (visible.length > 0) {
        const cur = clampTabIndex(state.tab, state);
        const nextIdx = (cur + (key?.shift ? visible.length - 1 : 1)) % visible.length;
        selectVisibleTab(nextIdx);
        render();
      }
      return;
    }
    if (isLeftKey(key)) {
      const visible = getVisibleTabs(state);
      if (visible.length > 0) {
        const cur = clampTabIndex(state.tab, state);
        const nextIdx = (cur + visible.length - 1) % visible.length;
        selectVisibleTab(nextIdx);
        render();
      }
      return;
    }

    if (isUpKey(key) || str === 'k') {
      setSelection(state.tab, getActiveSelectionIdx() - 1, NAV_REUSE);
      render(NAV_REUSE);
      return;
    }
    if (isDownKey(key) || str === 'j') {
      setSelection(state.tab, getActiveSelectionIdx() + 1, NAV_REUSE);
      render(NAV_REUSE);
      return;
    }
    if (key?.name === 'pageup') {
      setSelection(state.tab, getActiveSelectionIdx() - 8, NAV_REUSE);
      render(NAV_REUSE);
      return;
    }
    if (key?.name === 'pagedown') {
      setSelection(state.tab, getActiveSelectionIdx() + 8, NAV_REUSE);
      render(NAV_REUSE);
      return;
    }
    if (key?.name === 'home') {
      setSelection(state.tab, 0, NAV_REUSE);
      render(NAV_REUSE);
      return;
    }
    if (key?.name === 'end') {
      setSelection(state.tab, Number.MAX_SAFE_INTEGER, NAV_REUSE);
      render(NAV_REUSE);
      return;
    }
    if (str === '[') {
      const maxInsp = Math.max(0, Math.floor(Number(runtime.lastHitMap.inspectorMaxScroll) || 0));
      state.inspectorScroll = Math.max(0, Math.min(maxInsp, state.inspectorScroll || 0) - 2);
      render();
      return;
    }
    if (str === ']') {
      const maxInsp = Math.max(0, Math.floor(Number(runtime.lastHitMap.inspectorMaxScroll) || 0));
      state.inspectorScroll = Math.min(maxInsp, (state.inspectorScroll || 0) + 2);
      render();
      return;
    }
    if (str === 'v') {
      const tid = getTabId(state.tab, state);
      const cur = getActiveItem(tid);
      if (tid === 'installed' && cur?.itemKind === 'app') {
        state.statusMessage = `${cur.name} is a desktop app (no CLI release notes) — press [l] to launch`;
        render();
      } else if (tid === 'installed' && (cur?.kind === 'distro' || cur?.kind === 'wsl-lsp')) {
        state.statusMessage = 'Press [w] to scan distro or [Enter] for WSL actions';
        render();
      } else if (tid === 'installed' && cur?.kind === 'wsl-harness') {
        await openReleaseNotesModal(cur.harness);
      } else if (tid === 'installed' && (cur?.itemKind === 'skill' || cur?.itemKind === 'mcp' || cur?.itemKind === 'lsp')) {
        previewEcosystemItem(buildInstalledEcoPreviewItem(cur));
      } else if (tid === 'discover' && cur && cur.discoverKind !== 'cli' && cur.discoverKind !== 'tui') {
        state.statusMessage = `Press [o] to open ${cur.name} homepage or [i] to install`;
        render();
      } else if ((tid === 'installed' || tid === 'discover') && cur) {
        await openReleaseNotesModal(cur);
      } else if (tid === 'doctor' && cur) {
        if (typeof previewDoctorItem === 'function') {
          previewDoctorItem(cur);
        } else {
          previewDoctorMetadataModal(cur);
        }
      } else if (tid === 'ecosystem' && cur) {
        previewEcosystemItem(cur);
      }
      return;
    }
    if (str === 't') {
      openThemeSelector();
      return;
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
      return;
    }
    if (str === 'g' || (str === 'e' && getTabId(state.tab, state) === 'ecosystem')) {
      const tid = getTabId(state.tab, state);
      const filterDefs = getOrderedTabFilters(tid, state);
      if (filterDefs.length > 1) {
        const curIdx = filterDefs.findIndex((f) => f.id === (state.tabFilter[tid] || 'all'));
        const nextFilter = filterDefs[(curIdx + 1) % filterDefs.length];
        state.tabFilter[tid] = nextFilter.id;
        if (state.tabFilterScroll && typeof state.tabFilterScroll === 'object') {
          delete state.tabFilterScroll[tid];
        }
        resetTabSelection(tid);
        state.inspectorScroll = 0;
        state.statusMessage = `Filter: ${nextFilter.label}`;
        render();
      }
      return;
    }
    if (str === 's') {
      const tid = getTabId(state.tab, state);
      const sortDefs = TAB_SORTS[tid] || [];
      if (sortDefs.length > 1) {
        const curIdx = sortDefs.findIndex((s) => s.id === (state.tabSort[tid] || sortDefs[0].id));
        const nextSort = sortDefs[(curIdx + 1) % sortDefs.length];
        state.tabSort[tid] = nextSort.id;
        state.inspectorScroll = 0;
        state.statusMessage = `Sort: ${nextSort.label}`;
        render();
      }
      return;
    }
    if (str === 'r') {
      await refreshAll(true);
      return;
    }
    if (str === 'n') {
      cycleIconModeAction();
      return;
    }
    if (str === 'm') {
      toggleMouseAction();
      return;
    }

    const activeTabId = getTabId(state.tab, state);

    // Tab: Installed (unified CLI · TUI · Desktop Apps · WSL pill on Windows)
    if (activeTabId === 'installed') {
      const item = getActiveItem('installed');
      if (state.tabFilter?.installed === 'wsl') {
        if (str === 'w') {
          const targetDistro = item?.distro?.name || state.wslInfo.distros?.[0]?.name;
          if (targetDistro) await scanTargetWslDistro(targetDistro);
          return;
        }
        if (str === 'S') {
          confirmStopWsl(item?.distro || null);
          return;
        }
        if (str === 'u' && item?.kind === 'wsl-harness') {
          await runInModal(
            `Updating ${item.harness.name} in WSL (${item.distro.name})`,
            (onLine, signal) => updateWslHarness(item.harness, onLine, { signal }),
            {
              actionLabel: `Updating ${item.harness.name} in WSL (${item.distro.name})`,
              commandLabel: item.harness.updateLabel || null,
              beforeVersion: item.harness.installedVersion || item.harness.version || null,
              versionTarget: { kind: 'wsl', distro: item.distro.name, id: item.harness.id, name: item.harness.name },
            }
          );
          return;
        }
        return;
      }

      if (str === 'b' || str === '*') {
        toggleBatchSelectCurrent();
        return;
      }
      if (str === 'B') {
        const { candidates, allSelected, totalCount } = toggleBatchSelectVisibleOutdated(state);
        if (candidates.length === 0) {
          setNotice('info', 'No outdated or needs-repair host harnesses to select');
          render();
          return;
        }
        setNotice(
          'info',
          allSelected
            ? 'Cleared outdated/repair selection'
            : `Selected ${candidates.length} outdated/repair harness(es) (${totalCount} total)`
        );
        render();
        return;
      }
      if (str === 'a' || str === 'A') {
        await toggleDesktopDetection();
        return;
      }
      if (str === 'o' && item?.homepage) {
        openExternalTarget(item.homepage);
        setNotice('info', `Opened ${item.homepage}`);
        render();
        return;
      }
      if (str === 'l' && item) {
        if (typeof launchHarnessItem === 'function') {
          await launchHarnessItem(item);
        } else {
          const appTarget = item.itemKind === 'app' ? item : state.detectDesktopApps ? item.desktopApp : null;
          if (appTarget?.launchAction) {
            const res = launchDesktopApp(appTarget);
            if (res.ok) setNotice('ok', `Launched ${appTarget.name}`);
            else setNotice('error', `Launch failed (${appTarget.name}): ${res.error}`);
          } else {
            state.statusMessage = `${item.name} has no launchable desktop app`;
          }
          render();
        }
        return;
      }
      if (str === 'u') {
        const batchTargets = getSelectedBatchItems(state, 'installed');
        if (batchTargets.length > 0) {
          confirmBatchUpdateInstalled(batchTargets);
          return;
        }
        if (!item) return;
        if (item.itemKind === 'app') {
          state.statusMessage = `${item.name} updates via its desktop app or Store — press [l] to launch`;
          render();
          return;
        }
        if (item.itemKind === 'mcp' || item.itemKind === 'skill' || item.itemKind === 'lsp') {
          state.statusMessage = `${item.name} (${item.itemKind.toUpperCase()}) is managed via Ecosystem or Discover — press [Enter] for actions`;
          render();
          return;
        }
        if (item.health === 'needs-repair') {
          await runInModal(
            `Repairing ${item.name}`,
            (onLine, signal) => repairHostHarness(item, onLine, { runDoctorAfter: true, signal }),
            {
              actionLabel: `Repairing ${item.name}`,
              commandLabel: item.repairAction?.label || null,
              beforeVersion: item.installedVersion || item.version || null,
              versionTarget: { kind: item.itemKind === 'utility' ? 'utility' : 'harness', id: item.id, name: item.name },
            }
          );
        } else {
          await runInModal(
            `Updating ${item.name}`,
            (onLine, signal) => updateHostHarness(item, onLine, { signal }),
            {
              actionLabel: `Updating ${item.name}`,
              commandLabel: item.updateAction?.label || null,
              beforeVersion: item.installedVersion || item.version || null,
              allowScriptsPrefix: item.updateAction?.cwd || item.packageDir || null,
              versionTarget: { kind: item.itemKind === 'utility' ? 'utility' : 'harness', id: item.id, name: item.name },
            }
          );
        }
        return;
      }
      if (str === 'x' && item) {
        if (item.itemKind === 'app') {
          state.statusMessage = `${item.name} is a desktop app (no CLI duplicates)`;
          render();
          return;
        }
        openDedupePicker(item);
        return;
      }
      if (str === 'p' && item) {
        if (item.itemKind === 'app') {
          state.statusMessage = `${item.name} is a desktop app (not managed via PATH)`;
          render();
          return;
        }
        confirmAddToPath(item);
        return;
      }
      if (str === 'd' && item) {
        if (item.itemKind === 'app') {
          state.statusMessage = `${item.name} is a desktop app (no native CLI doctor)`;
          render();
          return;
        }
        if (item.itemKind === 'skill') {
          openSkillInDoctor(item);
          return;
        }
        if (item.doctorAction) {
          await runInModal(
            `Running ${item.doctorAction.label}`,
            (onLine, signal) => runNativeDoctor(item, onLine, { signal }),
            { commandLabel: item.doctorAction.label }
          );
        } else {
          state.statusMessage = `${item.name} has no native doctor command`;
          render();
        }
        return;
      }
      if (str === 'U') {
        const targets = getScopedUpdateTargets(state);
        if (targets.length === 0) {
          const hasScope = (state.tabFilter?.installed || 'all') !== 'all' || Boolean(String(state.filter || '').trim());
          if (!hasScope && state.selfUpdate?.updateAvailable) {
            confirmSelfUpdate();
            return;
          }
          state.statusMessage = hasScope
            ? 'No visible outdated harnesses match current filter/search'
            : 'All updatable harnesses are up to date';
          render();
          return;
        }
        const cf = buildScopedUpdateAllConfirm(state, targets);
        const cmdSummary = targets.map((t) => t.updateAction?.label).filter(Boolean).join(' && ');
        state.confirm = {
          title: cf.title,
          scrollOffset: 0,
          lines: cf.lines,
          onConfirm: async () => {
            await runInModal(
              cf.title,
              async (onLine, signal) => {
                let allOk = true;
                const blockedInstallScripts = [];
                const allowScriptsGroups = [];
                for (const h of targets) {
                  if (signal.aborted) return { ok: false, cancelled: true };
                  onLine(`\n=== ${h.name} (${h.installedVersion || '—'} → ${h.latestVersion || '—'}) ===`, false);
                  const r = await updateHostHarness(h, onLine, { signal });
                  if (!r.ok) allOk = false;
                  if (Array.isArray(r?.blockedInstallScripts) && r.blockedInstallScripts.length > 0) {
                    blockedInstallScripts.push(...r.blockedInstallScripts);
                    if (r.allowScriptsRemediation?.canRunInPrefix && r.allowScriptsRemediation.pkgNames?.length) {
                      allowScriptsGroups.push({
                        prefixDir: r.allowScriptsRemediation.prefixDir,
                        pkgNames: r.allowScriptsRemediation.pkgNames,
                        entries: r.blockedInstallScripts,
                        commands: r.allowScriptsRemediation.commands || [],
                      });
                    }
                  }
                  if (r.cancelled) return { ok: false, cancelled: true };
                }
                return {
                  ok: allOk,
                  blockedInstallScripts,
                  hasBlockedInstallScripts: blockedInstallScripts.length > 0,
                  allowScriptsGroups,
                };
              },
              { commandLabel: cmdSummary || null }
            );
          },
        };
        render();
        return;
      }
    }

    // Tab: Discover (CLIs, TUIs, Desktop Apps, Utilities, MCP servers, Skills packs, LSPs)
    if (activeTabId === 'discover') {
      if (str === 'b' || str === '*') {
        toggleBatchSelectCurrent();
        return;
      }
      if (str === 'B') {
        const visibleInstallable = getListForTab(state, 'discover').filter((it) =>
          isBatchSelectableItem('discover', it)
        );
        const capped = visibleInstallable.slice(0, 10);
        if (capped.length === 0) {
          setNotice('info', 'No installable Discover items visible to select');
          render();
          return;
        }
        if (!(state.batchSelected instanceof Set)) state.batchSelected = new Set();
        const allSelected = capped.every((it) => state.batchSelected.has(batchKeyForItem('discover', it)));
        for (const it of capped) {
          const k = batchKeyForItem('discover', it);
          if (allSelected) state.batchSelected.delete(k);
          else state.batchSelected.add(k);
        }
        const totalCount = getSelectedBatchItems(state, 'discover').length;
        setNotice(
          'info',
          allSelected
            ? 'Cleared visible Discover selection'
            : `Selected ${capped.length} installable item(s)${visibleInstallable.length > 10 ? ' (capped at 10)' : ''} (${totalCount} total)`
        );
        render();
        return;
      }
      if ((str === 'c' || str === 'C') && state.tabFilter?.discover === 'skill') {
        const order = ['all', ...SKILL_CATEGORIES.map((sc) => sc.slug)];
        const curIdx = Math.max(0, order.indexOf(state.discoverSkillCategory || 'all'));
        const nextIdx = (curIdx + (str === 'C' ? order.length - 1 : 1)) % order.length;
        state.discoverSkillCategory = order[nextIdx];
        state.skillCategoryScroll = null;
        resetTabSelection('discover');
        state.inspectorScroll = 0;
        const lbl =
          state.discoverSkillCategory === 'all'
            ? 'All'
            : SKILL_CATEGORIES.find((sc) => sc.slug === state.discoverSkillCategory)?.label || state.discoverSkillCategory;
        state.statusMessage = `Skill category: ${lbl}`;
        render();
        return;
      }
      if (str === 'H' || str === 'h') {
        state.discoverHideInstalled = !state.discoverHideInstalled;
        resetTabSelection('discover');
        state.inspectorScroll = 0;
        state.statusMessage = state.discoverHideInstalled ? 'Showing available items only' : 'Showing all Discover items';
        render();
        return;
      }
      if (str === 'L') {
        const steps = [10, 20, 0];
        const curIdx = steps.indexOf(state.discoverLimit);
        const nextLimit = steps[(curIdx + 1) % steps.length];
        const res = persistConfig({ discoverLimitPerCategory: nextLimit });
        if (res?.ok) {
          state.discoverLimit = nextLimit;
          resetTabSelection('discover');
          applyConfigState(res.config || loadConfig());
          state.statusMessage =
            state.discoverLimit > 0 ? `Discover cap: top ${state.discoverLimit} per category` : 'Discover cap: showing all items';
        }
        render();
        return;
      }
      const item = getActiveItem('discover');
      if (str === 'o' && item?.homepage) {
        openExternalTarget(item.homepage);
        setNotice('info', `Opened ${item.homepage}`);
        render();
        return;
      }
      if (str === 'i') {
        const batchTargets = getSelectedBatchItems(state, 'discover');
        if (batchTargets.length > 0) {
          confirmBatchInstallDiscover(batchTargets);
          return;
        }
        if (!item) return;
        if (typeof confirmInstallDiscoverItem === 'function') {
          confirmInstallDiscoverItem(item);
          return;
        }
        if (!item.defaultInstall?.cmd) {
          if (item.homepage) {
            openExternalTarget(item.homepage);
            setNotice('info', `Opened download page for ${item.name} (${item.homepage})`);
          } else {
            setNotice('warn', `${item.name} requires manual installation`);
          }
          render();
          return;
        }
        state.confirm = {
          title: `Install ${item.name}`,
          lines: [
            `Item:    ${c.bold(theme.text(item.name))} (${item.vendor} · ${item.category})`,
            `Command: ${theme.accent2(item.defaultInstall.label)}`,
          ],
          onConfirm: async () => {
            const discoverKind = item.discoverKind || item.itemKind || 'harness';
            const versionTarget =
              discoverKind === 'utility'
                ? { kind: 'utility', id: item.id, name: item.name }
                : discoverKind === 'harness' || discoverKind === 'cli' || discoverKind === 'tui'
                  ? { kind: 'harness', id: item.id, name: item.name }
                  : null;
            await runInModal(
              `Installing ${item.name}`,
              (onLine, signal) => installDiscoverHarness(item, onLine, { signal }),
              {
                actionLabel: `Installing ${item.name}`,
                commandLabel: item.defaultInstall?.label || null,
                beforeVersion: versionTarget ? item.installedVersion || item.version || null : null,
                allowScriptsPrefix: item.defaultInstall?.cwd || item.packageDir || null,
                versionTarget,
              }
            );
          },
        };
        render();
        return;
      }
    }

    // Tab: Doctor & Cleanup
    if (activeTabId === 'doctor') {
      const item = getActiveItem('doctor');
      if (str === 'a' && item) {
        askAgentForDoctorItem?.(item);
        return;
      }
      if (str === 'B') {
        await runBatchNativeDoctors();
        return;
      }
      if (str === 'R') {
        copyRedactedDoctorReport();
        return;
      }
      if (str === 'K' && item?.kind === 'cache-bloat' && item.harness && item.pruneTarget?.canPrune) {
        await confirmApplyDoctorItemFix(item);
        return;
      }
      if (str === 'f' && (item?.kind === 'arch' || item?.kind === 'arch-mismatch') && item.harness) {
        confirmFixArch(item.harness);
        return;
      }
      if (str === 'f' && item?.kind === 'stale-lock') {
        confirmRemoveStaleLock(item);
        return;
      }
      if (str === 'f' && item?.kind === 'repair' && item.harness) {
        const h = item.harness;
        state.confirm = {
          title: `Repair ${h.name}`,
          lines: [
            `Harness:  ${c.bold(theme.text(h.name))}`,
            `Command:  ${theme.accent2(h.repairAction?.label || 'manual')}`,
            h.doctorAction ? `Verify:   Runs ${theme.accent2(h.doctorAction.label)} afterward` : '',
            h.healthDetail ? `Log hint: ${theme.warn(h.healthDetail)}` : '',
          ].filter(Boolean),
          onConfirm: async () => {
            await runInModal(
              `Repairing ${h.name}`,
              (onLine, signal) => repairHostHarness(h, onLine, { runDoctorAfter: true, signal }),
              {
                actionLabel: `Repairing ${h.name}`,
                commandLabel: h.repairAction?.label || null,
                beforeVersion: h.installedVersion || null,
                versionTarget: { kind: 'harness', id: h.id, name: h.name },
              }
            );
          },
        };
        render();
        return;
      }
      if (str === 'f' && item?.kind === 'hm-shadowed') {
        await confirmApplyDoctorItemFix(item);
        return;
      }
      if (str === 'f' && item && (isItemAutoFixable(item) || isFixableWinTomlBackslashItem(item))) {
        if ((item.kind === 'path' || item.kind === 'not-in-path') && item.harness?.addToPathAction) {
          confirmAddToPath(item.harness);
          return;
        }
        if (item.kind === 'lsp-off-path' && item.addPathDir) {
          confirmAddDirToPath(item.addPathDir, item.lsp?.name || item.title);
          return;
        }
        if (item.kind === 'artifact') {
          await confirmApplyDoctorItemFix(item, { allArtifacts: state.artifacts || [] });
          return;
        }
        await confirmApplyDoctorItemFix(item);
        return;
      }
      if (str === 'F') {
        await confirmFixAllSafeAutoDoctorItems();
        return;
      }
      if (str === 'o') {
        const prefersConfigOpen =
          Boolean(item?.path) &&
          (TIER3_FILE_BACKED_PREVIEW_KINDS.has(item?.kind) ||
            item?.kind === 'lsp-broken' ||
            item?.kind === 'cache-bloat' ||
            item?.kind === 'npm-allow-scripts' ||
            item?.kind === 'mcp-windows' ||
            item?.kind === 'hook-crlf' ||
            (Array.isArray(item?.actions) && item.actions.includes('open-config')));
        if (prefersConfigOpen) {
          openExternalTarget(item.path, true);
          setNotice('info', `Opened ${path.basename(item.path)}`);
          render();
        } else if (item?.harness?.doctorAction) {
          const h = item.harness;
          await runInModal(`Running ${h.doctorAction.label}`, (onLine, signal) =>
            runNativeDoctor(h, onLine, { signal })
          );
        } else if (item?.path) {
          openExternalTarget(item.path, true);
          setNotice('info', `Opened ${path.basename(item.path)}`);
          render();
        } else {
          state.statusMessage = 'Selected item has no file or native doctor command';
          render();
        }
        return;
      }
      if (str === 'i' && item) {
        if (item.kind === 'mcp-broken') {
          jumpToDiscoverForInstall('mcp', item.discoverQuery || item.mcp?.name || '');
          return;
        }
        if (item.kind === 'lsp-broken' || item.kind === 'lsp-off-path') {
          jumpToDiscoverForInstall('lsp', item.discoverQuery || item.lsp?.command || item.lsp?.name || '');
          return;
        }
        if (item.kind === 'toolchain') {
          jumpToDiscoverForInstall('utility', item.discoverQuery || item.toolchain?.name || '');
          return;
        }
      }
      if (str === 'x' && item?.kind === 'hm-shadowed') {
        await confirmApplyDoctorItemFix(item);
        return;
      }
      if (str === 'x' && item?.harness?.duplicates?.length) {
        openDedupePicker(item.harness);
        return;
      }
      if (str === 'p' && doctorItemAllowsAddPath(item)) {
        if (item.kind === 'lsp-off-path' && item.addPathDir) {
          confirmAddDirToPath(item.addPathDir, item.lsp?.name || item.title);
          return;
        }
        if (item.harness && !item.harness.inPath) {
          confirmAddToPath(item.harness);
          return;
        }
        if (item.addPathDir) {
          confirmAddDirToPath(item.addPathDir, item.title);
          return;
        }
      }
      if (str === 'd' && item?.kind === 'duplicate' && item.duplicate?.removeAction) {
        const dup = item.duplicate;
        state.confirm = {
          title: `Remove duplicate ${item.harness.name}`,
          destructive: true,
          selected: 1,
          lines: [
            `Kept:    ${theme.ok(item.harness.source)} (${item.harness.activePath})`,
            `Remove:  ${theme.warn(dup.source)} (${dup.sizeBytes ? formatBytes(dup.sizeBytes) : dup.path})`,
            `Action:  ${theme.accent2(dup.removeAction.label)}`,
          ],
          onConfirm: async () => {
            await runInModal(`Removing duplicate ${item.harness.name}`, (onLine, signal) =>
              runDedupeRemovalPlan([dup], {
                onLine,
                signal,
                showHeaders: false,
                removeAction: removeInstallAction,
              })
            );
          },
        };
        render();
        return;
      }
      if (str === 'D' && item?.harness) {
        const target = item.harness;
        const removable = (target.duplicates || []).filter((d) => d.removeAction);
        if (removable.length > 0) {
          state.confirm = {
            title: `Deduplicate ${target.name} (${removable.length} copies)`,
            destructive: true,
            selected: 1,
            lines: [
              `Kept: ${theme.ok(target.source)} (${target.activePath})`,
              '',
              ...removable.map((d) => `• ${theme.warn(d.source)} → ${theme.accent2(d.removeAction.label)}`),
            ],
            onConfirm: async () => {
              await runInModal(`Deduplicating ${target.name}`, (onLine, signal) =>
                runDedupeRemovalPlan(removable, {
                  onLine,
                  signal,
                  removeAction: removeInstallAction,
                })
              );
            },
          };
          render();
        }
        return;
      }
      if (str === 'c' || str === 'C') {
        const includeDirs = str === 'C';
        const keepLatestOld = !includeDirs && Boolean(loadConfig().keepLatestOldBackup);
        const candidates = state.artifacts.filter((a) => includeDirs || !a.isDirectory);
        if (candidates.length === 0) {
          state.statusMessage = 'No matching artifacts to clean';
          render();
          return;
        }
        const totalSize = candidates.reduce((n, a) => n + (a.sizeBytes || 0), 0);
        const shownCandidates = candidates.slice(0, 6);
        const extraCandidates = candidates.length - shownCandidates.length;
        const ellipsis = getIconMode() === 'ascii' ? '...' : '…';
        state.confirm = {
          title: includeDirs
            ? `Purge all ${candidates.length} artifact(s) (${formatBytes(totalSize)})`
            : `Clean .old backups (${keepLatestOld ? 'keeps 1 newest per binary' : 'all'})`,
          destructive: true,
          selected: 1,
          lines: [
            ...shownCandidates.map((a) => `• ${theme.accent2(a.name)} (${formatBytes(a.sizeBytes)})`),
            ...(extraCandidates > 0 ? [theme.muted(`${ellipsis} and ${extraCandidates} more`)] : []),
            keepLatestOld ? theme.muted('Smart retention ON: keeps newest .old per binary for rollback (use [C] to purge all).') : '',
          ].filter(Boolean),
          onConfirm: async () => {
            const res = cleanLeftoverArtifacts(state.artifacts, { includeDirs, keepLatestOld });
            if (res.errors?.length) {
              showErrorDetails(
                'Clean artifacts',
                res.errors,
                'Locked .old binaries (EBUSY/EPERM) cannot be deleted while an old process still holds them.'
              );
            } else if (res.removedCount === 0 && res.keptCount > 0) {
              setNotice(
                'warn',
                `Kept ${res.keptCount} newest .old backup for rollback — press [C] or Enter→Delete to remove it.`
              );
            } else {
              const keptNote = res.keptCount ? ` (kept ${res.keptCount} latest for rollback)` : '';
              setNotice('ok', `Cleaned ${res.removedCount} artifact(s), freed ${formatBytes(res.freedBytes)}${keptNote}`);
            }
            await refreshAll(false);
          },
        };
        render();
        return;
      }
    }

    // Tab: Ecosystem (3-pane stack explorer)
    if (activeTabId === 'ecosystem') {
      const item = getActiveItem('ecosystem');
      if (str === 'G') {
        state.ecosystemGroupedMcp = !state.ecosystemGroupedMcp;
        resetTabSelection('ecosystem');
        state.inspectorScroll = 0;
        state.statusMessage = state.ecosystemGroupedMcp ? 'MCP view: grouped sync matrix' : 'MCP view: flat list';
        render();
        return;
      }
      if (str === 'H') {
        state.ecosystemHideUnconfigured = !state.ecosystemHideUnconfigured;
        resetTabSelection('ecosystem');
        state.inspectorScroll = 0;
        state.statusMessage = state.ecosystemHideUnconfigured ? 'Configs: hiding unconfigured' : 'Configs: showing all';
        render();
        return;
      }
      if (str === 'b') {
        const harnesses = getEcosystemHarnesses(state);
        const curIdx = harnesses.indexOf(state.ecosystemHarnessPivot || 'all');
        const nextPivot = harnesses[(curIdx + 1) % harnesses.length] || 'all';
        state.ecosystemHarnessPivot = nextPivot;
        resetTabSelection('ecosystem');
        state.inspectorScroll = 0;
        state.statusMessage = nextPivot === 'all' ? 'Harness filter: All tools' : `Harness filter: ${nextPivot}`;
        render();
        return;
      }
      if (str === 'o' && item) {
        openEcosystemItemTarget(item);
        return;
      }
      if (str === 'p' && item?.kind === 'lsp') {
        const l = item.lsp || {};
        const label = l.name || item.name || 'LSP';
        const isBroken = Boolean(l.broken || l.status === 'broken' || l.status === 'missing');
        const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
        const addDir = !isBroken && !isWsRel && !l.inPath ? resolveResolvablePathDir(l.path, false) : null;
        if (addDir) {
          confirmAddDirToPath(addDir, label);
        } else if (isWsRel) {
          state.statusMessage = `${label} is workspace-relative (not managed via global PATH)`;
          render();
        } else if (isBroken) {
          state.statusMessage = `${label} binary is missing or broken (no folder to add to PATH)`;
          render();
        } else if (!l.inPath) {
          state.statusMessage = `${label} is off PATH, but its binary folder could not be resolved`;
          render();
        } else {
          state.statusMessage = `${label} is already on PATH`;
          render();
        }
        return;
      }
      if (str === 'i' && item) {
        if (item.kind === 'lsp') {
          jumpToDiscoverForInstall('lsp', item.lsp?.name || item.lsp?.command || item.name);
        } else if (item.kind === 'mcp' || item.kind === 'mcp-group') {
          jumpToDiscoverForInstall('mcp', item.mcpGroup?.displayName || item.mcp?.name || item.name);
        } else if (item.kind === 'skill') {
          jumpToDiscoverForInstall('skill', item.skill?.name || item.name);
        } else {
          jumpToDiscoverForInstall('cli', item.config?.name || item.name);
        }
        return;
      }
      if (str === 'd' && item?.kind === 'skill') {
        const sk = item.skill || {};
        const allPaths = Array.isArray(sk.paths) && sk.paths.length ? sk.paths : item.path ? [item.path] : [];
        const targetPath = allPaths.length > 1 ? allPaths[1] : allPaths[0];
        if (targetPath) {
          confirmRemoveSkillCopy(targetPath, item);
        }
        return;
      }
    }
  }

  return handleKeypress;
}

// TUI keypress dispatcher: routes each key to the focused modal controller, then the global shortcuts, then the
// active tab controller. Every controller under src/tui/keypress/ is a standalone `(ctx, str, key)` function that
// takes one explicit context object and returns true when it consumed the key.

import { keySpec, resolveShortcut } from '../keybindings.js';
import { getTabId, getTopActiveModal } from './state.js';
import {
  handleFilterInputKeypress,
  handleGlobalShortcutKeypress,
  handleLifecycleKeypress,
  handleNavigationKeypress,
  handleViewKeypress,
} from './keypress/global.js';
import {
  handleAboutModalKeypress,
  handleAdvisorModalKeypress,
  handleHelpModalKeypress,
  handlePaletteModalKeypress,
  handleSettingsModalKeypress,
  handleThemeModalKeypress,
  handleWelcomeModalKeypress,
} from './keypress/simple-modals.js';
import {
  handleActionMenuModalKeypress,
  handleConfirmModalKeypress,
  handleNoticesModalKeypress,
  handlePickerModalKeypress,
  handleProcessesModalKeypress,
} from './keypress/list-modals.js';
import { handleDiffModalKeypress, handleTextModalKeypress } from './keypress/viewer-modals.js';
import { handleBugReportModalKeypress } from './keypress/bug-report-modal.js';
import { handlePathShadowModalKeypress } from './keypress/path-shadow-modal.js';
import { handleSkillDriftModalKeypress } from './keypress/skill-drift-modal.js';
import { handleBackupModalKeypress } from './keypress/backup-modal.js';
import { handleCompareModalKeypress } from './keypress/compare-modal.js';
import { handleDetailPopupKeypress, handleRunModalKeypress } from './keypress/run-modal.js';
import { handleInstalledTabKeypress } from './keypress/installed-tab.js';
import { handleDiscoverTabKeypress } from './keypress/discover-tab.js';
import { handleDoctorTabKeypress } from './keypress/doctor-tab.js';
import { handleEcosystemTabKeypress } from './keypress/ecosystem-tab.js';

export { doctorItemAllowsAddPath } from './keypress/doctor-tab.js';

/** Modal id (from `getTopActiveModal`) -> controller for the topmost open modal. */
const MODAL_KEY_HANDLERS = new Map([
  ['help', handleHelpModalKeypress],
  ['about', handleAboutModalKeypress],
  ['theme', handleThemeModalKeypress],
  ['settings', handleSettingsModalKeypress],
  ['advisor', handleAdvisorModalKeypress],
  ['welcome', handleWelcomeModalKeypress],
  ['palette', handlePaletteModalKeypress],
  ['processes', handleProcessesModalKeypress],
  ['notices', handleNoticesModalKeypress],
  ['actionMenu', handleActionMenuModalKeypress],
  ['diff', handleDiffModalKeypress],
  ['bugReport', handleBugReportModalKeypress],
  ['text', handleTextModalKeypress],
  ['picker', handlePickerModalKeypress],
  ['confirm', handleConfirmModalKeypress],
  ['backup', handleBackupModalKeypress],
  ['compare', handleCompareModalKeypress],
  ['modal', handleRunModalKeypress],
  ['skillDrift', handleSkillDriftModalKeypress],
  ['pathShadow', handlePathShadowModalKeypress],
  ['detailPopup', handleDetailPopupKeypress],
]);

/** Tab id -> controller for tab-specific keys (reached only when no modal or global shortcut consumed the key). */
const TAB_KEY_HANDLERS = new Map([
  ['installed', handleInstalledTabKeypress],
  ['discover', handleDiscoverTabKeypress],
  ['doctor', handleDoctorTabKeypress],
  ['ecosystem', handleEcosystemTabKeypress],
]);

// An input chunk may answer only a confirmation already visible when the chunk arrived.
export function pendingConfirmation(state, top = getTopActiveModal(state)) {
  if (top === 'confirm') return state.confirm;
  if (top === 'bugReport') return state.bugReportModal;
  if (top === 'advisor') return state.advisorModal;
  if (top === 'skillDrift') return state.skillDriftModal;
  if (top === 'detailPopup') return state.detailPopup;
  if (top === 'modal') return state.modal;
  if (top === 'text') return state.textModal;
  if (top === 'diff') return state.diffModal;
  if (top !== 'settings') return null;
  const sm = state.settingsModal;
  if (sm?.mode === 'shortcut' && sm.shortcutPrompt?.reset) return sm.shortcutPrompt;
  if (sm?.mode === 'confirm-reset' || sm?.mode === 'confirm-clear-data') return sm;
  return null;
}

export function createKeypressHandler({ state, runtime, services, core, actions, actionMenu }) {
  const ctx = { state, runtime, services, core, actions, actionMenu };

  // Direct callers may also forward a synchronous burst of readline events.
  let previousKey = '';
  let previousScope = null;
  let burst;
  function currentBurst() {
    if (burst === undefined) {
      burst = pendingConfirmation(state);
      queueMicrotask(() => { burst = undefined; });
    }
    return burst;
  }

  async function handleKeypress(str, key, initialPrompt = currentBurst()) {
    // readline can emit multiple keys in one chunk. Apply navigation before resolving
    // the next key, without queuing input behind long-running actions.
    if (handleLifecycleKeypress(ctx, str, key)) return;

    const topModal = getTopActiveModal(state);
    const prompt = pendingConfirmation(state, topModal);
    if (prompt !== initialPrompt) return;
    // Key repeat can span reads. Don't let a held shortcut become another
    // command when its tab changes, or when a prompt opens or closes.
    const spec = keySpec(str, key);
    const scope = prompt ?? topModal ?? (state.filtering ? 'filter' : getTabId(state.tab, state));
    const typing = !topModal ? state.filtering : topModal === 'palette' ||
      (topModal === 'bugReport' && state.bugReportModal.editingDescription) ||
      (topModal === 'settings' && (state.settingsModal.searchMode || state.settingsModal.mode === 'shortcut'));
    const cancelling = topModal === 'modal' && state.modal.running && str === 'x';
    if (!typing && !cancelling && spec && spec === previousKey && scope !== previousScope &&
        Object.values(state.config?.keybindings ?? {}).includes(spec)) return;
    previousKey = spec;
    previousScope = scope;

    // Live filter typing mode (only active when no modal is open above the main list)
    if (!topModal && state.filtering && handleFilterInputKeypress(ctx, str, key)) return;

    const modalHandler = MODAL_KEY_HANDLERS.get(topModal);
    if (modalHandler && (await modalHandler(ctx, str, key))) return;

    const tab = getTabId(state.tab, state);
    const event = resolveShortcut(state, tab, str, key);
    if (!event) return;
    [str, key] = event;
    if (handleGlobalShortcutKeypress(ctx, str, key)) return;
    if (handleNavigationKeypress(ctx, str, key)) return;
    const view = handleViewKeypress(ctx, str, key);
    if (view) {
      await view;
      return;
    }

    const tabHandler = TAB_KEY_HANDLERS.get(tab);
    if (tabHandler) await tabHandler(ctx, str, key);
  }

  return handleKeypress;
}

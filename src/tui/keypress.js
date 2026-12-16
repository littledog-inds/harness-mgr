// TUI keypress dispatcher: routes each key to the focused modal controller, then the global shortcuts, then the
// active tab controller. Every controller under src/tui/keypress/ is a standalone `(ctx, str, key)` function that
// takes one explicit context object and returns true when it consumed the key.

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

export function createKeypressHandler({ state, runtime, services, core, actions, actionMenu }) {
  const ctx = { state, runtime, services, core, actions, actionMenu };

  async function handleKeypress(str, key) {
    if (await handleLifecycleKeypress(ctx, str, key)) return;

    const topModal = getTopActiveModal(state);

    // Live filter typing mode (only active when no modal is open above the main list)
    if (!topModal && state.filtering && (await handleFilterInputKeypress(ctx, str, key))) return;

    const modalHandler = MODAL_KEY_HANDLERS.get(topModal);
    if (modalHandler && (await modalHandler(ctx, str, key))) return;

    if (await handleGlobalShortcutKeypress(ctx, str, key)) return;
    if (await handleNavigationKeypress(ctx, str, key)) return;
    if (await handleViewKeypress(ctx, str, key)) return;

    const tabHandler = TAB_KEY_HANDLERS.get(getTabId(state.tab, state));
    if (tabHandler) await tabHandler(ctx, str, key);
  }

  return handleKeypress;
}

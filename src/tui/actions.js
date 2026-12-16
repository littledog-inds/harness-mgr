// TUI action aggregate: composes the per-domain action controllers under src/tui/actions/ into the public
// `createTuiActions` surface. Controllers share one explicit context object and call each other through the
// late-bound `actions` aggregate, so no controller closes over another controller's internals.

import { createModalActions } from './actions/modals.js';
import { createPickerActions } from './actions/pickers.js';
import { createPreviewActions } from './actions/preview.js';
import { createDoctorFixActions } from './actions/doctor-fixes.js';
import { createDoctorBatchActions } from './actions/doctor-batch.js';
import { createCleanupActions } from './actions/cleanup.js';
import { createInstallActions } from './actions/install.js';
import { createUninstallActions } from './actions/uninstall.js';
import { createSystemActions } from './actions/system.js';
import { createSettingsActions } from './actions/settings.js';
import { createAdvisorActions } from './actions/advisor.js';
import { createBackupActions } from './actions/backup.js';
import { createMuxActions } from './actions/mux.js';
import { createAboutActions } from './actions/about.js';
import { createPathShadowActions } from './actions/path-shadow.js';
import { createSkillDriftActions } from './actions/skill-drift.js';
import { createShellProfileActions } from './actions/shell.js';
import { createReproActions } from './actions/repro.js';
import { createCompareActions } from './actions/compare.js';

export { formatSafeAgentName } from './actions/pickers.js';
export { doesDoctorPlanDeleteFiles } from './actions/doctor-fixes.js';
export { inferTuiActivity, recordTuiActivity, recordTuiNotice, noticeLevelToOutcome, loadPersistedActivity } from './actions/activity.js';

export function createTuiActions({ state, runtime, services, core }) {
  /** @type {Record<string, any>} */
  const actions = {};
  const ctx = { state, runtime, services, core, actions };
  Object.assign(
    actions,
    createModalActions(ctx),
    createPickerActions(ctx),
    createPreviewActions(ctx),
    createDoctorFixActions(ctx),
    createDoctorBatchActions(ctx),
    createCleanupActions(ctx),
    createInstallActions(ctx),
    createUninstallActions(ctx),
    createSystemActions(ctx),
    createSettingsActions(ctx),
    createAdvisorActions(ctx),
    createBackupActions(ctx),
    createMuxActions(ctx),
    createAboutActions(ctx),
    createPathShadowActions(ctx),
    createSkillDriftActions(ctx),
    createShellProfileActions(ctx),
    createReproActions(ctx),
    createCompareActions(ctx),
  );

  return {
    buildModalBundle: actions.buildModalBundle,
    buildTextModalBundle: actions.buildTextModalBundle,
    buildModalTroubleshootContext: actions.buildModalTroubleshootContext,
    buildTextModalTroubleshootContext: actions.buildTextModalTroubleshootContext,
    openTroubleshootAgentPicker: actions.openTroubleshootAgentPicker,
    openDedupePicker: actions.openDedupePicker,
    openHmShadowedPicker: actions.openHmShadowedPicker,
    openPathShadowModal: actions.openPathShadowModal,
    runPathShadowOption: actions.runPathShadowOption,
    openSkillDriftModal: actions.openSkillDriftModal,
    runSkillDriftOption: actions.runSkillDriftOption,
    shellProfileDiff: actions.shellProfileDiff,
    shellProfileHistory: actions.shellProfileHistory,
    shellProfileRestore: actions.shellProfileRestore,
    openReleaseNotesModal: actions.openReleaseNotesModal,
    openSessionsMenu: actions.openSessionsMenu,
    showErrorDetails: actions.showErrorDetails,
    inspectMultiCopyEntries: actions.inspectMultiCopyEntries,
    getMultiCopyEntries: actions.getMultiCopyEntries,
    summarizeCompanionDiff: actions.summarizeCompanionDiff,
    buildDiffModalForItem: actions.buildDiffModalForItem,
    buildInstalledEcoPreviewItem: actions.buildInstalledEcoPreviewItem,
    openSkillInDoctor: actions.openSkillInDoctor,
    previewEcosystemItem: actions.previewEcosystemItem,
    previewDoctorMetadataModal: actions.previewDoctorMetadataModal,
    previewDoctorItem: actions.previewDoctorItem,
    askAgentForDoctorItem: actions.askAgentForDoctorItem,
    confirmFixArch: actions.confirmFixArch,
    confirmAddDirToPath: actions.confirmAddDirToPath,
    confirmAddToPath: actions.confirmAddToPath,
    jumpToDiscoverForInstall: actions.jumpToDiscoverForInstall,
    confirmRemoveSkillCopy: actions.confirmRemoveSkillCopy,
    validateSafeStaleLockPath: actions.validateSafeStaleLockPath,
    confirmRemoveStaleLock: actions.confirmRemoveStaleLock,
    confirmPruneHarnessCache: actions.confirmPruneHarnessCache,
    confirmApplyDoctorItemFix: actions.confirmApplyDoctorItemFix,
    confirmFixAllSafeAutoDoctorItems: actions.confirmFixAllSafeAutoDoctorItems,
    runBatchNativeDoctors: actions.runBatchNativeDoctors,
    copyRedactedDoctorReport: actions.copyRedactedDoctorReport,
    openDoctorFixAuditModal: actions.openDoctorFixAuditModal,
    toggleDoctorBatchSelectCurrent: actions.toggleDoctorBatchSelectCurrent,
    toggleDoctorBatchSelectAllFixable: actions.toggleDoctorBatchSelectAllFixable,
    openDoctorBatchGroupPicker: actions.openDoctorBatchGroupPicker,
    confirmApplySelectedDoctorBatch: actions.confirmApplySelectedDoctorBatch,
    exportDoctorBundleAction: actions.exportDoctorBundleAction,
    openDoctorExportBundleMenu: actions.openDoctorExportBundleMenu,
    confirmInstallDiscoverItem: actions.confirmInstallDiscoverItem,
    confirmUninstallItem: actions.confirmUninstallItem,
    confirmInstallDiscoverInWsl: actions.confirmInstallDiscoverInWsl,
    toggleDesktopDetection: actions.toggleDesktopDetection,
    scanTargetWslDistro: actions.scanTargetWslDistro,
    confirmStopWsl: actions.confirmStopWsl,
    confirmSelfUpdate: actions.confirmSelfUpdate,
    openThemeSelector: actions.openThemeSelector,
    openSettingsModal: actions.openSettingsModal,
    openWelcomeModal: actions.openWelcomeModal,
    openAdvisorModal: actions.openAdvisorModal,
    getAdvisorCallbacks: actions.getAdvisorCallbacks,
    dismissAdvisorNoticeAction: actions.dismissAdvisorNoticeAction,
    scrollDetailPopup: actions.scrollDetailPopup,
    openDetailPopup: actions.openDetailPopup,
    copySelectedItemPrimaryTarget: actions.copySelectedItemPrimaryTarget,
    openCommandPalette: actions.openCommandPalette,
    openNoticesModal: actions.openNoticesModal,
    openBackupsModal: actions.openBackupsModal,
    openCompareModal: actions.openCompareModal,
    loadCompareTarget: actions.loadCompareTarget,
    refreshCompareModal: actions.refreshCompareModal,
    exportCompareModalManifest: actions.exportCompareModalManifest,
    confirmApplyCompareSelection: actions.confirmApplyCompareSelection,
    createManualBackupAction: actions.createManualBackupAction,
    toggleBackupPinAction: actions.toggleBackupPinAction,
    openBackupSnapshotFiles: actions.openBackupSnapshotFiles,
    openBackupFileDiff: actions.openBackupFileDiff,
    confirmRestoreBackup: actions.confirmRestoreBackup,
    startBackupNotePrompt: actions.startBackupNotePrompt,
    startBackupExportPrompt: actions.startBackupExportPrompt,
    cancelBackupPrompt: actions.cancelBackupPrompt,
    submitBackupExportAction: actions.submitBackupExportAction,
    confirmDeleteBackup: actions.confirmDeleteBackup,
    confirmPruneBackups: actions.confirmPruneBackups,
    hydrateTimelineDeltas: actions.hydrateTimelineDeltas,
    refreshActiveDiffPreview: actions.refreshActiveDiffPreview,
    loadSnapshotPreview: actions.loadSnapshotPreview,
    stepBackupSnapshotAction: actions.stepBackupSnapshotAction,
    cycleTimelineFilterAction: actions.cycleTimelineFilterAction,
    toggleChangedOnlyAction: actions.toggleChangedOnlyAction,
    toggleDiffModeAction: actions.toggleDiffModeAction,
    toggleCompareMarkAction: actions.toggleCompareMarkAction,
    openFileHistoryAction: actions.openFileHistoryAction,
    refreshHistoryDiffPreview: actions.refreshHistoryDiffPreview,
    jumpFileChangeAction: actions.jumpFileChangeAction,
    undoLatestPreOpAction: actions.undoLatestPreOpAction,
    toggleBatchSelectCurrent: actions.toggleBatchSelectCurrent,
    confirmBatchUpdateInstalled: actions.confirmBatchUpdateInstalled,
    confirmBatchInstallDiscover: actions.confirmBatchInstallDiscover,
    previewThemeIndex: actions.previewThemeIndex,
    saveSelectedTheme: actions.saveSelectedTheme,
    cancelThemeSelector: actions.cancelThemeSelector,
    normalizeSectionFilter: actions.normalizeSectionFilter,
    switchToTab: actions.switchToTab,
    toggleViewModeAction: actions.toggleViewModeAction,
    toggleDensityAction: actions.toggleDensityAction,
    toggleReducedMotionAction: actions.toggleReducedMotionAction,
    cycleIconModeAction: actions.cycleIconModeAction,
    getWelcomeCallbacks: actions.getWelcomeCallbacks,
    toggleMouseAction: actions.toggleMouseAction,
    getSettingsCallbacks: actions.getSettingsCallbacks,
    getCommandPaletteActions: actions.getCommandPaletteActions,
    refreshLiveMuxPanes: actions.refreshLiveMuxPanes,
    focusSelectedMuxPane: actions.focusSelectedMuxPane,
    peekSelectedMuxPane: actions.peekSelectedMuxPane,
    launchHarnessItem: actions.launchHarnessItem,
    openAboutModal: actions.openAboutModal,
    runAboutAction: actions.runAboutAction,
    openAboutLink: actions.openAboutLink,
    confirmCaptureReproBundle: actions.confirmCaptureReproBundle,
    runReproBundleCaptureAsync: actions.runReproBundleCaptureAsync,
  };
}

import { loadDoctorWorkerModule } from './tui/default-services.js';
import { createSession } from './tui/session.js';

export {
  createInitialTuiState,
  ALL_TABS,
  TABS,
  TAB_FILTERS,
  TAB_SORTS,
  getVisibleTabs,
  createAsyncRequestTracker,
  createLatestSerialRunner,
  recordNoticeEntry,
  isBatchSelectableItem,
  toggleBatchSelectItem,
  clearBatchSelection,
  buildScopedUpdateAllConfirm,
  summarizeManualRefreshNotice,
  verifyNoSymlinkedAncestors,
  dismissActiveModal,
} from './tui/state.js';
export { createInputDemuxer } from './tui/input.js';
export { formatSkillVersionTag, resolveSkillDuplicateStatus } from './tui/ecosystem.js';
export {
  getInstalledList,
  resolveSkillCopyVersionInfo,
  getInstalledUnifiedList,
  getDiscoverList,
  getDiscoverWslInstallCmd,
  getDoctorItems,
  getWslFlatRows,
  getDesktopList,
  getEcosystemRows,
  getSelectedBatchItems,
  getScopedUpdateTargets,
  toggleBatchSelectVisibleOutdated,
  getListForTab,
  syncSelectionForState,
} from './tui/lists.js';
export {
  buildTerminalRestoreSequence,
  buildFrameDiffPayload,
  buildRedactedModalText,
  buildDetailPopupPlainText,
  buildTerminalTabTitle,
  buildTerminalProgressSequence,
  renderFrame,
} from './tui/render.js';

export async function runTui(opts = {}) {
  const session = createSession(opts);
  if (!session) return null;
  session.lifecycle.installSafetyHooks();
  session.input.start();
  if (opts.initialState?.harnesses && !opts.initialState.doctorDiagnostics) {
    await loadDoctorWorkerModule();
    session.inventory.recomputeDoctorDiagnostics();
  }
  session.inventory.hydrateInitialState();
  session.lifecycle.startBackgroundChecks();
  if (session.remoteRequested) await session.remote.start();
  if (!session.opts.skipInitialRefresh) {
    await session.refresh.refreshAll(false, { deferBackgroundScans: true });
  }
  return {
    state: session.state,
    render: session.screen.render,
    exit: session.lifecycle.triggerExit,
    exitAltScreen: session.lifecycle.exitAltScreen,
    getLastHitMap: () => session.screen.lastHitMap,
    refreshAll: session.refresh.refreshAll,
    collectLiveDiagnostics: session.reports.collectLiveDiagnostics,
    persistConfig: session.settings.persistConfig,
    replacePersistedConfig: session.settings.replacePersistedConfig,
    remoteServer: session.remote.remoteServer,
    waitForBackgroundHydration: () => session.refresh.bgHydrationPromise,
    waitForExit: () => session.lifecycle.exitPromise,
  };
}

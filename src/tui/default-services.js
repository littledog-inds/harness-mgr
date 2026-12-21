import { withMutationApproval } from '../mutation-approval.js';
import { configFileExists, loadConfig, saveConfig, saveConfigSafe, replaceConfigSafe } from '../config.js';
import { loadWslCache, listWslDistros, scanWslDistro, terminateWslDistro, shutdownWsl } from '../wsl.js';
import { resolveIconMode } from '../fonts.js';
import { scanHostHarnessesFast, scanHostHarnesses } from '../scanner.js';
import { scanDesktopApps, launchDesktopApp } from '../desktop.js';
import { scanRunningProcesses } from '../processes.js';
import { scanInstalledUtilitiesAsync, checkUtilityLatestVersions } from '../utilities.js';
import { scanEcosystemAsync } from '../ecosystem.js';
import { checkLatestVersions, fetchReleaseNotes } from '../versions.js';
import { refreshRemoteRegistry } from '../registry.js';
import { loadCachedSubscribedFeedSnapshots, refreshSubscribedFeeds } from '../discover-subscriptions.js';
import { copyToClipboardAsync, openExternalTarget } from '../platform.js';
import { shouldEmitTerminalOsc, shouldEmitOscProgress } from '../ansi.js';
import { recordTelemetryDeltasAsync, recordTelemetryEvent } from '../telemetry.js';
import {
  detectActiveMux,
  openSplitHandoff,
  launchInMux,
  listLiveMuxPanes,
  focusMuxPane,
  peekMuxPane,
} from '../mux/index.js';

let cachedAutoBackupModule = null;
let autoBackupModulePromise = null;
let cachedBackupCatalogModule = null;
let backupCatalogModulePromise = null;
function loadBackupCatalogModule() {
  if (!backupCatalogModulePromise) {
    backupCatalogModulePromise = import('../backup-catalog.js').then((mod) => (cachedBackupCatalogModule = mod));
  }
  return backupCatalogModulePromise;
}
function loadAutoBackupModule() {
  if (!autoBackupModulePromise) {
    autoBackupModulePromise = import('../auto-backup.js').then((mod) => (cachedAutoBackupModule = mod));
  }
  return autoBackupModulePromise;
}
let guardedMutatorsPromise = null;
function loadGuardedMutators() {
  if (!guardedMutatorsPromise) {
    guardedMutatorsPromise = Promise.all([loadAutoBackupModule(), loadUpdaterModule(), loadSelfUpdateModule()]).then(
      ([auto, updater, selfUpdate]) => auto.createGuardedMutators(updater, selfUpdate)
    );
  }
  return guardedMutatorsPromise;
}
/** Aborted when a TUI session exits, so a mutation still waiting on its backup never runs. */
let mutationExit = new AbortController();
function cancelPendingMutations() {
  mutationExit.abort();
  mutationExit = new AbortController();
}
/** Call a guarded mutator with `opts` (argument `optsIndex`) also cancelled by TUI exit. */
function callGuarded(name, optsIndex, args) {
  const exit = mutationExit.signal; // read now: loading may outlast the session
  return loadGuardedMutators().then((m) => {
    const opts = args[optsIndex] || {};
    const signal = opts.signal ? anySignal(opts.signal, exit) : exit;
    if (signal.aborted) {
      return { ok: false, cancelled: true, code: 130, error: 'Cancelled', removedCount: 0, freedBytes: 0, errors: [] };
    }
    const next = [...args];
    next[optsIndex] = { ...opts, signal };
    return m[name](...next);
  });
}
function anySignal(a, b) {
  const both = new AbortController();
  for (const signal of [a, b]) {
    if (signal.aborted) both.abort(signal.reason);
    else signal.addEventListener('abort', () => both.abort(signal.reason), { once: true });
  }
  return both.signal;
}
let sessionSnapshot = null;
/**
 * Synchronous once the module is loaded, so it lands before the config write. Before that it returns
 * the load promise and the caller saves after it resolves.
 */
function snapshotSettingsSession(session) {
  if (!session) return null;
  if (!cachedAutoBackupModule) return loadAutoBackupModule();
  sessionSnapshot ||= cachedAutoBackupModule.createSessionSnapshot();
  return sessionSnapshot(session);
}
function getSettingsSessionBackupId(session) {
  return sessionSnapshot?.getBackupId?.(session) || null;
}
snapshotSettingsSession.getBackupId = getSettingsSessionBackupId;
function injectsConfigIo(services) {
  return ['loadConfig', 'saveConfig', 'saveConfigSafe', 'replaceConfigSafe'].some(
    (n) => typeof services[n] === 'function'
  );
}
let cachedBackupModule = null;
let backupModulePromise = null;
function loadBackupModule() {
  if (!backupModulePromise) {
    backupModulePromise = import('../backup.js').then((mod) => {
      cachedBackupModule = mod;
      return mod;
    });
  }
  return backupModulePromise;
}
let cachedDoctorWorkerModule = null;
let doctorWorkerModulePromise = null;
function loadDoctorWorkerModule() {
  if (!doctorWorkerModulePromise) {
    doctorWorkerModulePromise = import('../doctor-worker.js').then((mod) => {
      cachedDoctorWorkerModule = mod;
      return mod;
    });
  }
  return doctorWorkerModulePromise;
}
let cachedHandoffModule = null;
let handoffModulePromise = null;
function loadHandoffModule() {
  if (!handoffModulePromise) {
    handoffModulePromise = import('./handoff.js').then((mod) => {
      cachedHandoffModule = mod;
      return mod;
    });
  }
  return handoffModulePromise;
}
let cachedBugReportModule = null;
let bugReportModulePromise = null;
function loadBugReportModule() {
  if (!bugReportModulePromise) {
    bugReportModulePromise = import('./bug-report.js').then((mod) => {
      cachedBugReportModule = mod;
      return mod;
    });
  }
  return bugReportModulePromise;
}
let cachedSettingsModule = null;
let settingsModulePromise = null;
function loadSettingsModule() {
  if (!settingsModulePromise) {
    settingsModulePromise = import('./settings.js').then((mod) => {
      cachedSettingsModule = mod;
      return mod;
    });
  }
  return settingsModulePromise;
}
let sessionsModulePromise = null;
function loadSessionsModule() {
  if (!sessionsModulePromise) {
    sessionsModulePromise = import('../sessions.js');
  }
  return sessionsModulePromise;
}
let updaterModulePromise = null;
function loadUpdaterModule() {
  if (!updaterModulePromise) {
    updaterModulePromise = import('../updater.js');
  }
  return updaterModulePromise;
}
let selfUpdateModulePromise = null;
function loadSelfUpdateModule() {
  if (!selfUpdateModulePromise) {
    selfUpdateModulePromise = import('../self-update.js');
  }
  return selfUpdateModulePromise;
}
const DEFAULT_TUI_SERVICES = Object.freeze({
  configFileExists,
  loadConfig,
  saveConfig,
  saveConfigSafe,
  replaceConfigSafe,
  loadWslCache,
  resolveIconMode,
  attachDiskFootprints: (...args) => loadSessionsModule().then((m) => m.attachDiskFootprintsAsync(...args)),
  scanHostHarnessesFast,
  scanHostHarnesses,
  listWslDistros,
  scanWslDistro,
  scanDesktopApps,
  scanRunningProcesses,
  scanInstalledUtilitiesAsync,
  scanEcosystem: (opts) => scanEcosystemAsync({ ...opts, includeLspUpdateTargets: true }),
  runDoctorDiagnostics: (...args) => loadDoctorWorkerModule().then((m) => m.runDoctorDiagnosticsAsync(...args)),
  checkLatestVersions,
  checkUtilityLatestVersions,
  checkSelfUpdate: (...args) => loadSelfUpdateModule().then((m) => m.checkSelfUpdate(...args)),
  checkHmSelfInstalls: async (opts) => {
    const m = await import('../doctor/path-check.js');
    const found = await m.checkHmSelfInstalls(opts);
    return found && !m.isPathCheckSilenced(found.fingerprint, { configDir: opts?.env?.HM_CONFIG_DIR }) ? found : null;
  },
  silenceHmPathCheck: (fingerprint, opts) =>
    import('../doctor/path-check.js').then((m) => m.silencePathCheck(fingerprint, opts)),
  refreshRemoteRegistry,
  checkDataVersions: async opts => (await import('../data-status.js')).checkDataVersions(opts),
  refreshRemoteKnowledge: async opts => (await import('../knowledge.js')).refreshRemoteKnowledge(opts),
  loadCachedSubscribedFeedSnapshots,
  refreshSubscribedFeeds,
  fetchReleaseNotes,
  copyToClipboardAsync,
  openExternalTarget,
  checkGhCliAvailability: (...args) => loadBugReportModule().then((m) => m.checkGhCliAvailabilityAsync(...args)),
  submitBugReportViaGh: (...args) => loadBugReportModule().then((m) => m.submitBugReportViaGh(...args)),
  captureReproBundle: (opts) => import('../repro/capture.js').then((m) => m.captureReproBundleAsync(opts)),
  updateHostHarness: (...args) => callGuarded('updateHostHarness', 2, args),
  installDiscoverHarness: (...args) => callGuarded('installDiscoverHarness', 2, args),
  updateWslHarness: (...args) => loadUpdaterModule().then((m) => withMutationApproval(m.updateWslHarness)(...args)),
  repairHostHarness: (...args) => callGuarded('repairHostHarness', 2, args),
  runNativeDoctor: (...args) => loadUpdaterModule().then((m) => m.runNativeDoctor(...args)),
  fixHarnessArch: (...args) => callGuarded('fixHarnessArch', 2, args),
  removeInstallAction: (...args) => callGuarded('removeInstallAction', 2, args),
  uninstallCatalogItem: (item, onLine, opts = {}) => {
    // Like callGuarded: quitting the TUI aborts a running uninstall.
    const exit = mutationExit.signal;
    const signal = opts.signal ? anySignal(opts.signal, exit) : exit;
    if (signal.aborted) return Promise.resolve({ ok: false, cancelled: true, code: 130, error: 'Cancelled' });
    return import('../uninstall.js').then((m) => m.runUninstall(item, onLine, { ...opts, signal }));
  },
  addDirToUserPath: (...args) => callGuarded('addDirToUserPath', 2, args),
  cleanLeftoverArtifacts: (...args) => callGuarded('cleanLeftoverArtifacts', 1, args),
  approveAndRebuildNpmScripts: (...args) => callGuarded('approveAndRebuildNpmScripts', 0, args),
  runStreamingCommand: (...args) => loadUpdaterModule().then((m) => m.runStreamingCommand(...args)),
  runSelfUpdate: (...args) => callGuarded('runSelfUpdate', 1, args),
  launchDesktopApp,
  pruneHarnessCache: (...args) => loadSessionsModule().then((m) => m.pruneHarnessCache(...args)),
  scanRecentSessions: (...args) => loadSessionsModule().then((m) => m.scanRecentSessions(...args)),
  openSessionInTerminal: (...args) => loadSessionsModule().then((m) => m.openSessionInTerminal(...args)),
  terminateWslDistro,
  shutdownWsl,
  listBackupSnapshots: (...args) => loadBackupModule().then((m) => m.listBackupSnapshotsAsync(...args)),
  getBackupSnapshot: (...args) => loadBackupModule().then((m) => m.getBackupSnapshotAsync(...args)),
  createBackupSnapshot: (...args) => loadBackupModule().then((m) => m.createBackupSnapshotAsync(...args)),
  createPreMutationBackup: (...args) =>
    cachedBackupModule
      ? cachedBackupModule.createPreMutationBackup(...args)
      : loadBackupModule().then((m) => m.createPreMutationBackup(...args)),
  createPreMutationBackupAsync: (...args) => loadBackupModule().then((m) => m.createPreMutationBackupAsync(...args)),
  // Non-blocking async lock acquisition so pinning/deleting/pruning/exporting never stalls the TUI (#645).
  setBackupSnapshotPinned: (...args) => loadBackupModule().then((m) => m.setBackupSnapshotPinnedAsync(...args)),
  deleteBackupSnapshot: (...args) => loadBackupModule().then((m) => m.deleteBackupSnapshotAsync(...args)),
  pruneBackupStore: (...args) => loadBackupModule().then((m) => m.pruneBackupStoreAsync(...args)),
  exportBackupSnapshot: (...args) => loadBackupModule().then((m) => m.exportBackupSnapshotAsync(...args)),
  runAutoBackup: (...args) => loadAutoBackupModule().then((m) => m.runAutoBackup(...args)),
  preloadAutoBackup: () => loadAutoBackupModule().catch(() => {}),
  currentBackupScope: () => cachedAutoBackupModule?.stateScope() ?? null,
  snapshotSettingsSession,
  getSettingsSessionBackupId,
  diffBackupSnapshot: (...args) => loadBackupModule().then((m) => m.diffBackupSnapshotAsync(...args)),
  diffBackupSnapshots: (...args) => loadBackupCatalogModule().then((m) => m.diffSnapshotsAsync(...args)),
  getBackupPathHistory: (...args) => loadBackupCatalogModule().then((m) => m.pathHistoryAsync(...args)),
  buildBackupLog: (...args) => loadBackupCatalogModule().then((m) => m.buildBackupLogAsync(...args)),
  computeBackupEntryDrift: (...args) => (cachedBackupCatalogModule ? cachedBackupCatalogModule.computeEntryLiveDrift(...args) : null),
  restoreBackupSnapshot: (...args) => loadBackupModule().then((m) => m.restoreBackupSnapshotAsync(...args)),
  exportGoldSetupManifest: (outPath, report, opts) => import('../remote/compare-bridge.js').then((m) => m.exportGoldSetupManifest(outPath, report, opts)),
  applyCompareSelection: (report, opts) => import('../remote/compare-bridge.js').then((m) => m.applyCompareSelection(report, opts)),
  shouldEmitTerminalOsc,
  shouldEmitOscProgress,
  recordTelemetryEvent,
  recordTelemetryDeltasAsync,
  capturePosixTermios: (...args) => (cachedHandoffModule ? cachedHandoffModule.capturePosixTermios(...args) : null),
  isPosixForegroundTty: (...args) => (cachedHandoffModule ? cachedHandoffModule.isPosixForegroundTty(...args) : true),
  restorePosixTermios: (...args) => (cachedHandoffModule ? cachedHandoffModule.restorePosixTermios(...args) : false),
  startInteractiveHandoff: (...args) =>
    cachedHandoffModule ? cachedHandoffModule.startInteractiveHandoff(...args) : null,
  detectActiveMux,
  openSplitHandoff,
  launchInMux,
  listLiveMuxPanes,
  focusMuxPane,
  peekMuxPane,
});

export {
  cancelPendingMutations,
  cachedAutoBackupModule,
  injectsConfigIo,
  DEFAULT_TUI_SERVICES,
  loadDoctorWorkerModule,
  cachedSettingsModule,
  loadSettingsModule,
  cachedDoctorWorkerModule,
  cachedBugReportModule,
  loadBugReportModule,
  loadUpdaterModule,
  cachedHandoffModule,
  loadHandoffModule,
  loadBackupModule,
};

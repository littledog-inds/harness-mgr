import { getTopActiveModal } from './state.js';
import { shortcutEvent } from '../keybindings.js';
import { resolveInstallItemOutsideCheckout } from '../utilities.js';
import { isOfflineMode } from '../net.js';
import { loadSettingsModule, loadBackupModule } from './default-services.js';
import { createTuiActions } from './actions.js';
import { createActionMenuController } from './action-menu.js';
import { createMouseHandler } from './mouse.js';
import { createKeypressHandler } from './keypress.js';

// The palette may close over a new confirmation. A replay is never a reply to it.
export function replayPaletteShortcut(state, handleKeypress, spec) {
  if (getTopActiveModal(state)) return;
  return handleKeypress(...shortcutEvent(spec), null);
}

export class ActionBindings {
  /** @param {import('./session.js').TuiSession} session */
  constructor(session) {
    this.session = session;
    this.runtime = this.createRuntime(session);
    // Shared by the bug-report gh install flow and Discover prerequisite installs: resolves the installer
    // binary outside the active checkout and starts it with a safe cwd and checkout-filtered PATH.
    this.shouldResolveOutsideCheckout =
      typeof session.rawServices.resolveStandaloneInstallerCommand === 'function' ||
      typeof session.rawServices.installDiscoverHarness !== 'function';
    this.services = this.createServices(session);
    this.core = this.createCore(session);
    this.baseActions = createTuiActions({
      state: session.state,
      runtime: this.runtime,
      services: this.services,
      core: this.core,
    });
    this.actions = {
      ...this.baseActions,
      ...session.notices.errorInboxActions,
      openBugReportModal: session.reports.openBugReportModal,
      openBugReportForActiveContext: session.reports.openBugReportForActiveContext,
      closeBugReportModal: session.reports.closeBugReportModal,
      toggleBugReportDiagnostics: session.reports.toggleBugReportDiagnostics,
      toggleBugReportGuid: session.reports.toggleBugReportGuid,
      toggleBugReportReproBundle: session.reports.toggleBugReportReproBundle,
      toggleDoctorFixBugReportMode: session.reports.toggleDoctorFixBugReportMode,
      stepDoctorFixBugReportFailure: session.reports.stepDoctorFixBugReportFailure,
      updateBugReportDescription: session.reports.updateBugReportDescription,
      submitBugReportBrowser: session.reports.submitBugReportBrowser,
      submitBugReportGh: session.reports.submitBugReportGh,
      installGhFromBugReport: session.reports.installGhFromBugReport,
      collectLiveDiagnostics: session.reports.collectLiveDiagnostics,
      openRemoteInfoModal: session.remote.openRemoteInfoModal,
      getCommandPaletteActions: () => ({
        ...this.baseActions.getCommandPaletteActions(),
        openBugReport: (o = {}) =>
          session.reports.openBugReportModal({ contextKind: 'general', view: o?.view === 'errors' ? 'errors' : 'report' }),
        sendFullDiagnostics: () =>
          session.reports.openBugReportForActiveContext({ includeDiagnostics: true, diagnosticScope: 'full' }),
        captureReproBundle: () => this.baseActions.confirmCaptureReproBundle?.(),
        openRemoteInfo: () => session.remote.openRemoteInfoModal(),
        // #754: palette hotkey entries replay the key through the normal dispatcher.
        pressKey: (k) => replayPaletteShortcut(session.state, this.handleKeypress, k),
      }),
    };
    this.actionMenu = createActionMenuController({
      state: session.state,
      services: this.services,
      core: this.core,
      actions: this.actions,
    });
    this.handleMouse = createMouseHandler({
      state: session.state,
      runtime: this.runtime,
      services: this.services,
      core: this.core,
      actions: this.actions,
      actionMenu: this.actionMenu,
    });
    this.handleKeypress = createKeypressHandler({
      state: session.state,
      runtime: this.runtime,
      services: this.services,
      core: this.core,
      actions: this.actions,
      actionMenu: this.actionMenu,
    });
  }

  createCore(session) {
    return {
      stdout: session.stdout,
      env: session.env,
      appVersion: session.appVersion,
      iconOverride: session.opts.iconOverride || null,
      whatsNew: session.whatsNew,
      isSmallTerminal: session.screen.isSmallTerminal,
      releaseNotesTracker: session.refresh.releaseNotesTracker,
      wslScanTracker: session.refresh.wslScanTracker,
      desktopToggleTracker: session.refresh.desktopToggleTracker,
      applyMouseMode: session.lifecycle.applyMouseMode,
      applyNoColorMode: session.applyNoColorMode,
      applyOscProgressMode: session.screen.applyOscProgressMode,
      applyNetworkTimeoutConfig: session.applyNetworkTimeoutConfig,
      applyOfflineModeConfig: session.applyOfflineModeConfig,
      applyUseGithubTokenConfig: session.applyUseGithubTokenConfig,
      resetFrameBuffer: session.screen.resetFrameBuffer,
      clearToastTimer: session.notices.clearToastTimer,
      exitAltScreen: session.lifecycle.exitAltScreen,
      triggerExit: session.lifecycle.triggerExit,
      advisorAbortSignal: session.lifecycle.autoBackupAbort.signal,
      trackAdvisorOp: session.lifecycle.trackAdvisorOp,
      invalidateInventory: session.inventory.invalidateInventory,
      setNotice: session.notices.setNotice,
      copyTextToClipboard: session.notices.copyTextToClipboard,
      copyDetailPopupContent: session.notices.copyDetailPopupContent,
      persistConfig: session.settings.persistConfig,
      replacePersistedConfig: session.settings.replacePersistedConfig,
      rebuildDiscoverCatalog: session.settings.rebuildDiscoverCatalog,
      resetKnowledgeDoctor: () => {
        session.refresh.lastHarnessRules = null;
        session.inventory.cachedFsDoctor = null;
        session.inventory.doctorFsReady = false;
        session.inventory.recomputeDoctorDiagnostics();
      },
      invalidateCatalogTracker: () => session.refresh.catalogTracker.invalidate(),
      cancelActiveRefreshes: () => {
        session.refresh.refreshTracker.invalidate();
        session.refresh.catalogTracker.invalidate();
        session.refresh.cancelRefreshAbort();
        session.refresh.cancelBackgroundHydration();
        session.state.discoverFeedGen = (session.state.discoverFeedGen || 0) + 1;
        session.state._discoverFeedRefreshAc?.abort?.();
        session.state._discoverFeedRefreshAc = null;
        session.state.discoverFeedSnapshots = {};
        session.state.loading = false;
        session.state.inventoryRefreshing = false;
        session.state.busy = null;
        session.screen.render();
      },
      beginBusy: session.screen.beginBusy,
      endBusy: session.screen.endBusy,
      resetTabSelection: session.screen.resetTabSelection,
      getActiveSelectionIdx: session.screen.getActiveSelectionIdx,
      getActiveItem: session.screen.getActiveItem,
      setSelection: session.screen.setSelection,
      selectVisibleTab: session.screen.selectVisibleTab,
      recordTabVisit: session.screen.recordTabVisit,
      fleetKeypress: session.fleet?.keypress,
      applyConfigState: session.settings.applyConfigState,
      render: session.screen.render,
      recomputeDoctorDiagnostics: session.inventory.recomputeDoctorDiagnostics,
      refreshAll: session.refresh.refreshAll,
      refreshSelected: session.refresh.refreshSelected,
      refreshEverything: session.refresh.refreshEverything,
      refreshVersionsOnly: session.refresh.refreshVersionsOnly,
      refreshTarget: session.refresh.refreshTarget,
      refreshAfterMutation: session.refresh.refreshAfterMutation,
      refreshDiscoverCatalog: session.refresh.refreshDiscoverCatalog,
      runInModal: session.modal.runInModal,
      openBugReportModal: session.reports.openBugReportModal,
      launchTroubleshootingAgent: session.handoff.launchTroubleshootingAgent,
      isBackupRestoreActive: session.lifecycle.isBackupRestoreActive,
      trackActiveBackupRestore: session.lifecycle.trackActiveBackupRestore,
      onOpenSettingsModal: () => {
        loadSettingsModule().catch(() => {});
        loadBackupModule().catch(() => {});
      },
      waitForDoctorDiagnostics: async () => {
        for (let attempt = 0; attempt < 5; attempt++) {
          if (session.lifecycle.exited || !session.state.doctorDiagnostics?.pendingFsScan) break;
          const p = session.refresh.bgHydrationPromise;
          const r = session.refresh.activeRefreshPromise;
          if (!p && !r) break;
          if (p) await Promise.resolve(p);
          if (session.lifecycle.exited || !session.state.doctorDiagnostics?.pendingFsScan) break;
          if (session.refresh.bgHydrationPromise !== p) continue;
          if (r && session.refresh.activeRefreshPromise === r) {
            await Promise.resolve(r).catch(() => {});
            if (session.refresh.bgHydrationPromise !== p) continue;
          }
          break;
        }
        return session.state.doctorDiagnostics;
      },
    };
  }

  createServices(session) {
    return {
      runStandaloneDiscoverInstall: this.runStandaloneDiscoverInstall,
      configFileExists: session.services.configFileExists,
      loadConfig: session.services.loadConfig,
      saveConfig: session.services.saveConfig,
      saveConfigSafe: session.services.saveConfigSafe,
      replaceConfigSafe: session.services.replaceConfigSafe,
      loadWslCache: session.services.loadWslCache,
      resolveIconMode: session.services.resolveIconMode,
      attachDiskFootprints: session.services.attachDiskFootprints,
      getExtraCompareTargets: session.services.getExtraCompareTargets,
      collectLocalInventorySnapshot: session.services.collectLocalInventorySnapshot,
      scanHostHarnessesFast: session.services.scanHostHarnessesFast,
      scanHostHarnesses: session.services.scanHostHarnesses,
      listWslDistros: session.services.listWslDistros,
      scanWslDistro: session.services.scanWslDistro,
      scanDesktopApps: session.services.scanDesktopApps,
      scanRunningProcesses: session.services.scanRunningProcesses,
      scanInstalledUtilitiesAsync: session.services.scanInstalledUtilitiesAsync,
      scanEcosystem: session.runEcosystemScan,
      runDoctorDiagnostics: session.services.runDoctorDiagnostics,
      checkLatestVersions: session.services.checkLatestVersions,
      checkUtilityLatestVersions: session.services.checkUtilityLatestVersions,
      checkSelfUpdate: session.services.checkSelfUpdate,
      getAboutPaths: session.services.getAboutPaths,
      silenceHmPathCheck: session.services.silenceHmPathCheck,
      refreshRemoteRegistry: session.services.refreshRemoteRegistry,
      loadCachedSubscribedFeedSnapshots: session.services.loadCachedSubscribedFeedSnapshots,
      refreshSubscribedFeeds: session.services.refreshSubscribedFeeds,
      fetchReleaseNotes: session.services.fetchReleaseNotes,
      copyToClipboardAsync: session.services.copyToClipboardAsync,
      openExternalTarget: this.guardedOpenExternalTarget,
      checkGhCliAvailability: session.services.checkGhCliAvailability,
      submitBugReportViaGh: session.services.submitBugReportViaGh,
      captureReproBundle: session.services.captureReproBundle,
      updateHostHarness: session.services.updateHostHarness,
      installDiscoverHarness: session.services.installDiscoverHarness,
      updateWslHarness: session.services.updateWslHarness,
      repairHostHarness: session.services.repairHostHarness,
      runNativeDoctor: session.services.runNativeDoctor,
      fixHarnessArch: session.services.fixHarnessArch,
      removeInstallAction: session.services.removeInstallAction,
      uninstallCatalogItem: session.services.uninstallCatalogItem,
      addDirToUserPath: session.services.addDirToUserPath,
      cleanLeftoverArtifacts: session.services.cleanLeftoverArtifacts,
      approveAndRebuildNpmScripts: session.services.approveAndRebuildNpmScripts,
      runStreamingCommand: session.services.runStreamingCommand,
      runSelfUpdate: session.services.runSelfUpdate,
      launchDesktopApp: session.services.launchDesktopApp,
      pruneHarnessCache: session.services.pruneHarnessCache,
      scanRecentSessions: session.services.scanRecentSessions,
      openSessionInTerminal: session.services.openSessionInTerminal,
      terminateWslDistro: session.services.terminateWslDistro,
      shutdownWsl: session.services.shutdownWsl,
      listBackupSnapshots: session.services.listBackupSnapshots,
      getBackupSnapshot: session.services.getBackupSnapshot,
      createBackupSnapshot: session.services.createBackupSnapshot,
      createPreMutationBackup: session.services.createPreMutationBackup,
      createPreMutationBackupAsync: session.effectiveCreatePreMutationBackupAsync,
      setBackupSnapshotPinned: session.services.setBackupSnapshotPinned,
      deleteBackupSnapshot: session.services.deleteBackupSnapshot,
      pruneBackupStore: session.services.pruneBackupStore,
      exportBackupSnapshot: session.services.exportBackupSnapshot,
      preloadAutoBackup: session.services.preloadAutoBackup,
      snapshotSettingsSession: session.services.snapshotSettingsSession,
      currentBackupScope: session.services.currentBackupScope,
      diffBackupSnapshot: session.services.diffBackupSnapshot,
      diffBackupSnapshots: session.services.diffBackupSnapshots,
      getBackupPathHistory: session.services.getBackupPathHistory,
      buildBackupLog: session.services.buildBackupLog,
      computeBackupEntryDrift: session.services.computeBackupEntryDrift,
      restoreBackupSnapshot: session.services.restoreBackupSnapshot,
      shouldEmitTerminalOsc: session.services.shouldEmitTerminalOsc,
      shouldEmitOscProgress: session.services.shouldEmitOscProgress,
      capturePosixTermios: session.services.capturePosixTermios,
      isPosixForegroundTty: session.services.isPosixForegroundTty,
      restorePosixTermios: session.services.restorePosixTermios,
      startInteractiveHandoff: session.services.startInteractiveHandoff,
      detectActiveMux: session.services.detectActiveMux,
      openSplitHandoff: session.services.openSplitHandoff,
      launchInMux: session.services.launchInMux,
      listLiveMuxPanes: session.services.listLiveMuxPanes,
      focusMuxPane: session.services.focusMuxPane,
      peekMuxPane: session.services.peekMuxPane,
      authorizeMutation: session.mutationGate.authorize,
    };
  }

  createRuntime(session) {
    return {
      get exited() {
        return session.lifecycle.exited;
      },
      /** Abort `ctrl` when the TUI exits; returns a release function. */
      trackExitAbort(ctrl) {
        session.lifecycle.exitAbortControllers.add(ctrl);
        return () => session.lifecycle.exitAbortControllers.delete(ctrl);
      },
      get tuiSuspended() {
        return session.handoff.tuiSuspended;
      },
      get pendingReleaseNotesReqId() {
        return session.screen.pendingReleaseNotesReqId;
      },
      set pendingReleaseNotesReqId(v) {
        session.screen.pendingReleaseNotesReqId = v;
      },
      get lastCols() {
        return session.screen.lastCols;
      },
      get lastRows() {
        return session.screen.lastRows;
      },
      get lastHitMap() {
        return session.screen.lastHitMap;
      },
      get lastClick() {
        return session.screen.lastClick;
      },
      set lastClick(v) {
        session.screen.lastClick = v;
      },
    };
  }

  runStandaloneDiscoverInstall = (item, onLine, runOpts = {}) => {
    const { rawServices, env } = this.session;
    const { installDiscoverHarness } = this.session.services;
    if (!this.shouldResolveOutsideCheckout || !item?.defaultInstall?.cmd) {
      return installDiscoverHarness(item, onLine, runOpts);
    }
    const safe = resolveInstallItemOutsideCheckout(item, {
      ...(typeof rawServices.resolveStandaloneInstallerCommand === 'function'
        ? { resolver: rawServices.resolveStandaloneInstallerCommand }
        : {}),
      env: runOpts.env || env,
      ...(typeof rawServices.platform === 'string' ? { platform: rawServices.platform } : {}),
      ...(typeof rawServices.homeDir === 'string' ? { homeDir: rawServices.homeDir } : {}),
    });
    if (safe.ok === false) {
      onLine(safe.error, true);
      return Promise.resolve({ ok: false, code: 1, error: safe.error });
    }
    return installDiscoverHarness(safe.item, onLine, {
      ...runOpts,
      cwd: safe.cwd || runOpts.cwd,
      env: safe.env || runOpts.env,
    });
  };

  guardedOpenExternalTarget = (target, selectFile = false, openOpts = {}) => {
    const { env, notices, openExternalTarget } = this.session;
    if (typeof target === 'string' && /^https?:\/\//i.test(target.trim()) && isOfflineMode({ env })) {
      notices.setNotice('warn', `Offline mode is active — open manually: ${target.trim()}`);
      return false;
    }
    return openExternalTarget(target, selectFile, openOpts);
  };
}

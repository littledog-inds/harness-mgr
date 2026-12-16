import { createAsyncRequestTracker, getTabId, getSelectedSlot } from '../state.js';
import {
  buildDiagnosticBundleFromState,
  resolveDiagnosticScope,
  nextDiagnosticScope,
  DIAGNOSTIC_SCOPE_LABELS,
} from '../../diagnostics.js';
import { isOfflineMode } from '../../net.js';
import {
  resolveCatalogUtilityInstallAction,
  detectMissingInstallPrerequisite,
  resolveInstalledPrerequisiteTarget,
} from '../../discover.js';
import { loadErrorInbox, resolveBugReportActiveContext } from '../error-inbox.js';
import { cachedBugReportModule, loadBugReportModule } from '../default-services.js';
import { getListForTab } from '../lists.js';
import { advanceDoctorFixBugReportAfterSubmit, applyDoctorFixBugReportSwitch, getDoctorFixDescriptionKey, resolveDoctorFixBugReportInit } from '../doctor-verify.js';
import { detachReproBundleForGuidOptOut, toggleBugReportReproBundleAction } from './repro.js';

export class BugReportController {
  /** @param {import('../session.js').TuiSession} session */
  constructor(session) {
    this.session = session;
    this.bugReportTracker = createAsyncRequestTracker();
    this.bugReportAbortController = null;
    this.bugReportActionController = null;
    this.reproCaptureController = null;
  }

  cancelBugReportProbe = () => {
    this.bugReportTracker.invalidate();
    if (!this.bugReportAbortController) return;
    try { this.bugReportAbortController.abort(); } catch { /* Continue cleanup even if a cancellation listener fails. */ }
    this.bugReportAbortController = null;
  };

  cancelBugReportAction = () => {
    for (const key of ['bugReportActionController', 'reproCaptureController']) {
      if (!this[key]) continue;
      try { this[key].abort(); } catch { /* Continue cleanup even if a cancellation listener fails. */ }
      this[key] = null;
    }
  };

  collectLiveDiagnostics = (extraOpts = {}) => {
    const { state, appVersion, screen } = this.session;
    return buildDiagnosticBundleFromState({
      state,
      config: state.config,
      appVersion: state.appVersion || appVersion,
      wslInfo: state.wslInfo,
      harnesses: state.harnesses,
      ecosystem: state.ecosystem,
      doctorDiagnostics: state.doctorDiagnostics,
      noticeHistory: Array.isArray(state.noticeHistory) ? state.noticeHistory.slice(0, 15) : [],
      cols: screen.lastCols,
      rows: screen.lastRows,
      iconMode: state.iconInfo?.mode,
      ...extraOpts,
    });
  };

  closeBugReportModal = () => {
    const { state, screen, handoff } = this.session;
    this.cancelBugReportProbe();
    this.cancelBugReportAction();
    state.bugReportModal = null;
    if (!handoff.troubleshootReturn?.openNextPendingDraft()) screen.render();
  };

  probeGhForBugReportWithMod = (bugReportMod, bm) => {
    const { env, screen, lifecycle, state } = this.session;
    const { checkGhCliAvailability } = this.session.services;
    if (!bm || !bugReportMod.canSubmitBugReportViaGh(bm) || typeof checkGhCliAvailability !== 'function') return;
    if (isOfflineMode({ env })) {
      this.cancelBugReportProbe();
      bm.ghStatus = 'offline';
      bm.ghCmd = null;
      bm.ghReason = 'Offline mode is active — press [c] to copy locally';
      screen.render();
      return;
    }
    this.cancelBugReportProbe();
    const reqId = this.bugReportTracker.next();
    const controller = new AbortController();
    this.bugReportAbortController = controller;
    bm.ghStatus = 'checking';
    bm.ghReason = null;
    screen.render();

    Promise.resolve()
      .then(() => checkGhCliAvailability({ signal: controller.signal, env }))
      .then((res) => {
        if (this.bugReportAbortController === controller) {
          this.bugReportAbortController = null;
        }
        if (lifecycle.exited || controller.signal.aborted || !this.bugReportTracker.isCurrent(reqId)) return;
        if (state.bugReportModal !== bm) return;
        if (res?.available && res?.authenticated) {
          bm.ghStatus = 'ready';
          bm.ghCmd = res.ghCmd || null;
          bm.ghReason = null;
          if (bm.statusKind === 'info' && /retrying/i.test(bm.statusMessage || '')) {
            bm.statusMessage = 'GitHub CLI ready — press [g] to create issue';
            bm.statusKind = 'ok';
          }
        } else if (res?.reason === 'timeout' || res?.timedOut) {
          bm.ghStatus = 'timeout';
          bm.ghCmd = res.ghCmd || null;
          bm.ghReason = res.message || 'GitHub CLI auth check timed out — press [g] to retry or [o] for browser.';
          bm.statusKind = 'warn';
          bm.statusMessage = bm.ghReason;
        } else if (res?.available) {
          bm.ghStatus = 'unauthenticated';
          bm.ghCmd = res.ghCmd || null;
          bm.ghReason = res.reason || 'gh CLI is not authenticated';
        } else {
          bm.ghStatus = 'unavailable';
          bm.ghCmd = null;
          bm.ghReason = res?.reason || 'gh CLI not found';
        }
        screen.render();
      })
      .catch(() => {
        if (this.bugReportAbortController === controller) {
          this.bugReportAbortController = null;
        }
        if (lifecycle.exited || controller.signal.aborted || !this.bugReportTracker.isCurrent(reqId)) return;
        if (state.bugReportModal !== bm) return;
        bm.ghStatus = 'unavailable';
        bm.ghReason = 'gh CLI unavailable';
        screen.render();
      });
  };

  openBugReportModalWithMod = (bugReportMod, bugOpts, modalId) => {
    const { state, appVersion, env, rawServices, notices, screen } = this.session;
    const enabled = bugReportMod.isBugReportEnabled(state);
    const diagnosticScope = resolveDiagnosticScope(bugOpts);
    const includeDiagnostics = diagnosticScope !== 'off';
    const diagBundle = includeDiagnostics
      ? this.collectLiveDiagnostics({ diagnosticScope, contextKind: bugOpts.contextKind, item: bugOpts.item })
      : null;
    const dfInit = resolveDoctorFixBugReportInit(bugOpts);
    const draftOpts = { ...bugOpts, ...(dfInit.activeFailures ? { doctorFixFailures: dfInit.activeFailures } : {}), includeDiagnostics,
      diagnosticScope,
      ...(diagBundle ? { diagnosticsBundle: diagBundle } : {}),
      config: state.config,
      doctorDiagnostics: bugOpts.doctorDiagnostics ?? state.doctorDiagnostics,
      state: {
        appVersion: state.appVersion || appVersion,
        config: state.config,
        wslInfo: state.wslInfo,
        harnesses: state.harnesses,
        ecosystem: state.ecosystem,
        doctorDiagnostics: state.doctorDiagnostics,
        tab: state.tab,
        tabFilter: state.tabFilter,
        tabSort: state.tabSort,
        filter: state.filter,
        loading: state.loading,
        busy: state.busy,
        iconInfo: state.iconInfo,
        remoteControl: state.remoteControl,
        noticeHistory: Array.isArray(state.noticeHistory) ? state.noticeHistory.slice(0, 15) : [],
      },
      appVersion: state.appVersion || appVersion,
    };
    const draft = bugReportMod.buildBugReportDraft(draftOpts);
    const offlineNow = isOfflineMode({ env });
    const allowGh =
      !offlineNow && enabled && bugReportMod.canSubmitBugReportViaGh({ ...draft, bugReportEnabled: enabled });
    const ghResolved = resolveCatalogUtilityInstallAction('util-gh', {
      registry: state.latestRemoteRegistry || undefined,
      ...(typeof rawServices.platform === 'string' ? { platform: rawServices.platform } : {}),
      ...(rawServices.hasBrew !== undefined ? { hasBrew: rawServices.hasBrew } : {}),
    });
    const ghInstallAction = bugOpts.ghInstallAction !== undefined ? bugOpts.ghInstallAction : ghResolved.installAction;
    const bm = {
      id: modalId,
      ...draft,
      _draftOpts: draftOpts,
      editingDescription: false,
      editBuffer: '',
      bugReportEnabled: enabled,
      scrollOffset: 0,
      ghStatus: !enabled ? 'unavailable' : offlineNow ? 'offline' : !allowGh ? 'browser-only' : 'checking',
      ghCmd: null,
      ghInstallAction: ghInstallAction || null,
      ghCatalogEntry: ghResolved.entry || null,
      ghReason: !enabled
        ? 'In-app bug reporting is disabled in Preferences'
        : offlineNow
          ? 'Offline mode is active — press [c] to copy locally'
          : !allowGh
            ? 'Open in browser [o], add details [e], or attach diagnostics [d]'
            : null,
      submitting: false, submittingAction: null, capturingRepro: false, reproBundle: draft.reproBundle || null,
      statusMessage: null, statusKind: null,
      doctorFixAllFailures: dfInit.allFailures, doctorFixReportMode: dfInit.reportMode,
      doctorFixFailureIndex: dfInit.failureIndex, doctorFixFiledIndices: [],
      view: bugOpts.view === 'errors' ? 'errors' : 'report',
      errorTabCount: bugOpts.view === 'errors' ? 0 : loadErrorInbox().entries.length,
    };
    state.bugReportModal = bm;
    if (bm.view === 'errors') notices.errorInboxActions.openRecordedErrors(bm);
    else screen.render();

    if (!allowGh) return;
    this.probeGhForBugReportWithMod(bugReportMod, bm);
  };

  openBugReportModal = (bugOpts = {}) => {
    const { lifecycle } = this.session;
    this.cancelBugReportProbe();
    this.cancelBugReportAction();
    const modalId = this.bugReportTracker.next();
    if (cachedBugReportModule) {
      this.openBugReportModalWithMod(cachedBugReportModule, bugOpts, modalId);
      return true;
    }
    return loadBugReportModule()
      .then((mod) => {
        if (!lifecycle.exited && this.bugReportTracker.isCurrent(modalId)) {
          this.openBugReportModalWithMod(mod, bugOpts, modalId);
          return true;
        }
        return false;
      })
      .catch(() => false);
  };

  openBugReportForActiveContext = (extraOpts = {}) => {
    const { state } = this.session;
    const tid = getTabId(state.tab, state);
    const list = getListForTab(state, tid);
    const slot = getSelectedSlot(state, tid);
    const activeItem = list[state.selected?.[slot] ?? 0] || null;
    const { bugOpts, syncedUnfiled } = resolveBugReportActiveContext({ state, tid, activeItem, extraOpts });
    if (typeof syncedUnfiled === 'number') state.errorInboxUnfiled = syncedUnfiled;
    this.openBugReportModal(bugOpts);
  };

  toggleBugReportDiagnosticsWithMod = (bugReportMod, bm) => {
    const { state, env, screen } = this.session;
    if (!bm || bm.submitting || state.bugReportModal !== bm) return;
    const scope = nextDiagnosticScope(resolveDiagnosticScope(bm));
    const includeGuid =
      typeof bm.includeEnvironmentId === 'boolean'
        ? bm.includeEnvironmentId
        : state.config?.shareEnvironmentId !== false;
    const bundle =
      scope === 'off'
        ? null
        : this.collectLiveDiagnostics({
            diagnosticScope: scope,
            contextKind: bm.contextKind,
            item: bm._draftOpts?.item,
            config: { ...state.config, shareEnvironmentId: includeGuid },
          });
    const rebuilt = bugReportMod.rebuildBugReportDraftWithDiagnostics(bm, scope, bundle);
    // A later description edit rebuilds from `_draftOpts`, so keep the bundle now on screen.
    if (bm._draftOpts && typeof bm._draftOpts === 'object') {
      bm._draftOpts = {
        ...bm._draftOpts,
        includeEnvironmentId: includeGuid,
        ...(bundle ? { diagnosticsBundle: bundle } : {}),
      };
      if (!bundle) delete bm._draftOpts.diagnosticsBundle;
    }
    bm.title = rebuilt.title;
    bm.body = rebuilt.body;
    bm.bodyTruncated = rebuilt.bodyTruncated;
    bm.githubUrl = rebuilt.githubUrl;
    bm.urlTruncated = rebuilt.urlTruncated;
    bm.includeDiagnostics = rebuilt.includeDiagnostics;
    bm.includeEnvironmentId = rebuilt.includeEnvironmentId;
    bm.diagnosticScope = rebuilt.diagnosticScope;
    bm.description = rebuilt.description;
    bm.autoDescription = rebuilt.autoDescription;
    bm.userDescription = rebuilt.userDescription;
    if (bm.doctorFixAllFailures) (bm.doctorFixUserDescriptions ||= {})[getDoctorFixDescriptionKey(bm)] = rebuilt.userDescription;
    bm.scrollOffset = 0;
    bm.statusKind = 'ok';
    bm.statusMessage = `Diagnostics: ${DIAGNOSTIC_SCOPE_LABELS[scope]}`;
    if (
      !isOfflineMode({ env }) &&
      bm.bugReportEnabled !== false &&
      bugReportMod.canSubmitBugReportViaGh(bm) &&
      bm.ghStatus === 'browser-only'
    ) {
      this.probeGhForBugReportWithMod(bugReportMod, bm);
      return;
    }
    if (!isOfflineMode({ env }) && !bugReportMod.canSubmitBugReportViaGh(bm) && bm.bugReportEnabled !== false) {
      this.cancelBugReportProbe();
      bm.ghStatus = 'browser-only';
      bm.ghReason = 'Open in browser [o], add details [e], or attach diagnostics [d]';
    }
    screen.render();
  };

  toggleBugReportDiagnostics = (bm) => {
    const { state, lifecycle } = this.session;
    if (!bm || bm.submitting || state.bugReportModal !== bm) return;
    if (cachedBugReportModule) {
      this.toggleBugReportDiagnosticsWithMod(cachedBugReportModule, bm);
      return;
    }
    loadBugReportModule()
      .then((mod) => {
        if (!lifecycle.exited) this.toggleBugReportDiagnosticsWithMod(mod, bm);
      })
      .catch(() => {});
  };

  toggleBugReportGuidWithMod = (bugReportMod, bm) => {
    const { state, screen } = this.session;
    if (!bm || bm.submitting || bm.capturingRepro || state.bugReportModal !== bm) return;
    const nextIncludeGuid = bm.includeEnvironmentId === false;
    const detachedReproForGuidOptOut = detachReproBundleForGuidOptOut(state, bm, nextIncludeGuid);
    const bundle = bm.includeDiagnostics
      ? this.collectLiveDiagnostics({
          diagnosticScope: resolveDiagnosticScope(bm),
          contextKind: bm.contextKind,
          item: bm._draftOpts?.item,
          config: { ...state.config, shareEnvironmentId: nextIncludeGuid },
        })
      : null;
    const rebuilt = bugReportMod.rebuildBugReportDraftWithEnvironmentId(bm, nextIncludeGuid, bundle);
    if (bm._draftOpts && typeof bm._draftOpts === 'object') {
      bm._draftOpts = { ...bm._draftOpts, includeEnvironmentId: nextIncludeGuid, ...(bundle ? { diagnosticsBundle: bundle } : {}) };
      if (!bm.includeDiagnostics) delete bm._draftOpts.diagnosticsBundle;
    }
    bm.title = rebuilt.title;
    bm.body = rebuilt.body;
    bm.bodyTruncated = rebuilt.bodyTruncated;
    bm.githubUrl = rebuilt.githubUrl;
    bm.urlTruncated = rebuilt.urlTruncated;
    bm.includeDiagnostics = rebuilt.includeDiagnostics;
    bm.includeEnvironmentId = rebuilt.includeEnvironmentId;
    bm.reproBundle = rebuilt.reproBundle || null;
    bm.description = rebuilt.description;
    bm.autoDescription = rebuilt.autoDescription;
    bm.userDescription = rebuilt.userDescription;
    if (bm.doctorFixAllFailures) (bm.doctorFixUserDescriptions ||= {})[getDoctorFixDescriptionKey(bm)] = rebuilt.userDescription;
    bm.scrollOffset = 0;
    bm.statusKind = 'ok';
    bm.statusMessage = nextIncludeGuid
      ? 'Environment GUID included in draft'
      : detachedReproForGuidOptOut
        ? 'Environment GUID omitted (detached repro bundle; press [r] to recapture without GUID)'
        : 'Environment GUID omitted from draft';
    screen.render();
  };

  toggleBugReportGuid = (bm) => {
    const { state, lifecycle } = this.session;
    if (!bm || bm.submitting || bm.capturingRepro || state.bugReportModal !== bm) return;
    if (cachedBugReportModule) {
      this.toggleBugReportGuidWithMod(cachedBugReportModule, bm);
      return;
    }
    loadBugReportModule()
      .then((mod) => {
        if (!lifecycle.exited) this.toggleBugReportGuidWithMod(mod, bm);
      })
      .catch(() => {});
  };

  toggleBugReportReproBundle = (bm) =>
    toggleBugReportReproBundleAction(this, bm, { cachedBugReportModule, loadBugReportModule });

  switchDoctorFixReport = (bm, nextMode, nextIndex) => {
    const { state, screen, lifecycle } = this.session;
    if (!bm || bm.submitting || state.bugReportModal !== bm) return;
    const run = (mod) => { if (!lifecycle.exited && state.bugReportModal === bm && applyDoctorFixBugReportSwitch(mod, bm, nextMode, nextIndex)) screen.render(); };
    if (cachedBugReportModule) run(cachedBugReportModule);
    else loadBugReportModule().then(run).catch(() => { /* ignore lazy-load failure if modal closed */ });
  };
  toggleDoctorFixBugReportMode = (bm) => this.switchDoctorFixReport(bm, bm?.doctorFixReportMode === 'per-rule' ? 'consolidated' : 'per-rule', bm?.doctorFixFailureIndex || 0);
  stepDoctorFixBugReportFailure = (bm, delta = 1) => this.switchDoctorFixReport(bm, 'per-rule', (bm?.doctorFixReportMode === 'per-rule' ? Number(bm.doctorFixFailureIndex) || 0 : delta > 0 ? -1 : 0) + (delta >= 0 ? 1 : -1));

  updateBugReportDescriptionWithMod = (bugReportMod, bm, nextDescription) => {
    const { state, screen } = this.session;
    if (!bm || state.bugReportModal !== bm) return;
    const rebuilt = bugReportMod.rebuildBugReportDraftWithDescription(bm, nextDescription);
    bm.title = rebuilt.title;
    bm.body = rebuilt.body;
    bm.bodyTruncated = rebuilt.bodyTruncated;
    bm.githubUrl = rebuilt.githubUrl;
    bm.urlTruncated = rebuilt.urlTruncated;
    bm.includeDiagnostics = rebuilt.includeDiagnostics;
    bm.diagnosticScope = rebuilt.diagnosticScope;
    bm.description = rebuilt.description;
    bm.autoDescription = rebuilt.autoDescription;
    bm.userDescription = rebuilt.userDescription;
    if (bm.doctorFixAllFailures) (bm.doctorFixUserDescriptions ||= {})[getDoctorFixDescriptionKey(bm)] = rebuilt.userDescription;
    bm.editingDescription = false;
    bm.editBuffer = '';
    bm.scrollOffset = 0;
    bm._lastEditCommitAt = Date.now();
    bm.statusKind = 'ok';
    bm.statusMessage = rebuilt.userDescription ? 'Description updated (redacted)' : 'Description reset to auto-summary';
    if (bm.bugReportEnabled !== false && bugReportMod.canSubmitBugReportViaGh(bm) && bm.ghStatus === 'browser-only') {
      this.probeGhForBugReportWithMod(bugReportMod, bm);
      return;
    }
    if (!bugReportMod.canSubmitBugReportViaGh(bm) && bm.bugReportEnabled !== false) {
      this.cancelBugReportProbe();
      bm.ghStatus = 'browser-only';
      bm.ghReason = 'Open in browser [o], add details [e], or attach diagnostics [d]';
    }
    screen.render();
  };

  updateBugReportDescription = (bm, nextDescription) => {
    const { state, lifecycle } = this.session;
    if (!bm || state.bugReportModal !== bm) return;
    if (cachedBugReportModule) {
      this.updateBugReportDescriptionWithMod(cachedBugReportModule, bm, nextDescription);
      return;
    }
    loadBugReportModule()
      .then((mod) => {
        if (!lifecycle.exited) this.updateBugReportDescriptionWithMod(mod, bm, nextDescription);
      })
      .catch(() => {});
  };

  submitBugReportBrowser = async (bm) => {
    const { state, lifecycle, notices, screen, env, rawServices, openExternalTarget } = this.session;
    if (!bm || bm.submitting || bm.capturingRepro || state.bugReportModal !== bm) return;
    const bugReportMod = await loadBugReportModule();
    if (lifecycle.exited || bm.submitting || bm.capturingRepro || state.bugReportModal !== bm) return;
    const enabled = bugReportMod.isBugReportEnabled(state);
    bm.bugReportEnabled = enabled;
    if (!enabled) {
      const msg = 'In-app bug reporting is disabled in Preferences ([P]) — press [c] to copy';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      notices.setNotice('warn', msg);
      screen.render();
      return;
    }
    if (isOfflineMode({ env })) {
      const msg = 'Offline mode is active — press [c] to copy the redacted bug report';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      notices.setNotice('warn', msg);
      screen.render();
      return;
    }

    this.cancelBugReportAction();
    const controller = new AbortController();
    this.bugReportActionController = controller;
    bm.submitting = true;
    bm.submittingAction = 'browser';
    bm.statusMessage = null;
    bm.statusKind = null;
    screen.render();

    const browserOpts = {
      bugReportEnabled: true,
      copyToClipboardAsync: notices.copyTextToClipboardAsync,
      signal: controller.signal,
      env,
      shouldLaunch: () => !lifecycle.exited && !controller.signal.aborted && state.bugReportModal === bm,
      ...(typeof rawServices.openExternalTarget === 'function' ? { openExternalTarget } : {}),
    };

    let res;
    try {
      res = await bugReportMod.openBugReportInBrowser(bm, browserOpts);
    } catch (err) {
      res = { ok: false, error: err?.message || String(err), copiedFallback: false };
    } finally {
      if (this.bugReportActionController === controller) {
        this.bugReportActionController = null;
      }
      bm.submitting = false;
      bm.submittingAction = null;
    }

    if (lifecycle.exited || controller.signal.aborted || res?.aborted) return;
    const stillActive = state.bugReportModal === bm;
    if (res?.ok) {
      const msg = res.urlTruncated
        ? res.copiedFullBody
          ? 'Opened GitHub issue in browser (full redacted report copied to clipboard)'
          : 'Opened truncated GitHub issue in browser (clipboard unavailable — press [c] to copy)'
        : 'Opened pre-filled GitHub issue in browser';
      if (stillActive) {
        bm.statusKind = 'ok';
        bm.statusMessage = msg;
      }
      notices.setNotice('ok', msg);
    } else {
      const msg = res?.copiedFallback
        ? 'Browser unavailable — copied full redacted bug report to clipboard'
        : `Could not open browser (${res?.error || 'unavailable'}) — press [c] to copy`;
      if (stillActive) {
        bm.statusKind = 'warn';
        bm.statusMessage = msg;
      }
      notices.setNotice('warn', msg);
    }
    screen.render();
  };

  submitBugReportGh = async (bm) => {
    const { state, lifecycle, notices, screen, env } = this.session;
    const { submitBugReportViaGh } = this.session.services;
    if (!bm || bm.submitting || bm.capturingRepro || state.bugReportModal !== bm) return;
    const bugReportMod = await loadBugReportModule();
    if (lifecycle.exited || bm.submitting || bm.capturingRepro || state.bugReportModal !== bm) return;
    const enabled = bugReportMod.isBugReportEnabled(state);
    bm.bugReportEnabled = enabled;
    if (!enabled) {
      const msg = 'In-app bug reporting is disabled in Preferences ([P]) — press [c] to copy';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      notices.setNotice('warn', msg);
      screen.render();
      return;
    }
    if (isOfflineMode({ env })) {
      const msg = 'Offline mode is active — press [c] to copy the redacted bug report';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      notices.setNotice('warn', msg);
      screen.render();
      return;
    }
    if (!bugReportMod.canSubmitBugReportViaGh(bm)) {
      const msg = 'Open in browser [o] to add details (or press [e] / [d] first to submit via gh)';
      bm.statusKind = 'info';
      bm.statusMessage = msg;
      notices.setNotice('info', msg);
      screen.render();
      return;
    }
    if (bm.ghStatus === 'timeout') {
      bm.statusKind = 'info';
      bm.statusMessage = 'Retrying GitHub CLI auth check…';
      this.probeGhForBugReportWithMod(bugReportMod, bm);
      return;
    }
    if (bm.doctorFixReportMode === 'per-rule' && Array.isArray(bm.doctorFixFiledIndices) && bm.doctorFixFiledIndices.includes(bm.doctorFixFailureIndex)) {
      const msg = 'An issue has already been filed for this rule — press [→] to step to another rule';
      bm.statusKind = 'info'; bm.statusMessage = msg; notices.setNotice('info', msg); screen.render();
      return;
    }
    if (bm.ghStatus !== 'ready') {
      const reason = bm.ghReason || (bm.ghStatus === 'checking' ? 'Still checking gh CLI' : 'gh CLI unavailable');
      const msg = `${reason} — press [o] to open in browser or [c] to copy`;
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      notices.setNotice('warn', msg);
      screen.render();
      return;
    }

    this.cancelBugReportAction();
    const controller = new AbortController();
    this.bugReportActionController = controller;
    bm.submitting = true;
    bm.submittingAction = 'gh';
    bm.statusMessage = null;
    bm.statusKind = null;
    screen.render();

    let res;
    try {
      res = await submitBugReportViaGh(bm, {
        bugReportEnabled: true,
        ghCmd: bm.ghCmd || undefined,
        env,
        signal: controller.signal,
      });
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
    } finally {
      if (this.bugReportActionController === controller) {
        this.bugReportActionController = null;
      }
      bm.submitting = false;
      bm.submittingAction = null;
    }

    if (lifecycle.exited || controller.signal.aborted || res?.aborted) return;
    const stillActive = state.bugReportModal && state.bugReportModal.id === bm.id;
    if (res?.ok) {
      if (stillActive && advanceDoctorFixBugReportAfterSubmit(bugReportMod, bm)) {
        notices.setNotice('ok', `Created GitHub issue: ${res.issueUrl}`);
        screen.render();
        return;
      }
      if (stillActive) {
        state.bugReportModal = null;
      }
      notices.setNotice('ok', `Created GitHub issue: ${res.issueUrl}`);
    } else if (res?.timedOut) {
      const msg =
        res.error || 'Submission timed out — check existing GitHub issues before retrying to avoid duplicates';
      if (stillActive) {
        bm.statusKind = 'warn';
        bm.statusMessage = msg;
      }
      notices.setNotice('warn', msg);
    } else {
      const msg = `gh issue create failed (${res?.error || 'error'}) — press [o] to open in browser or [c] to copy`;
      if (stillActive) {
        bm.statusKind = 'error';
        bm.statusMessage = msg;
      }
      notices.setNotice('warn', msg);
    }
    screen.render();
  };

  installGhFromBugReport = async (bm) => {
    const { state, env, notices, screen, lifecycle, rawServices, modal, bindings } = this.session;
    const { checkGhCliAvailability } = this.session.services;
    if (!bm || bm.submitting || state.bugReportModal !== bm) return;
    if (isOfflineMode({ env })) {
      const msg =
        'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); installing gh is disabled — press [c] to copy';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      notices.setNotice('warn', msg);
      screen.render();
      return;
    }
    const bugReportMod = await loadBugReportModule();
    if (lifecycle.exited || bm.submitting || state.bugReportModal !== bm) return;
    const enabled = bugReportMod.isBugReportEnabled(state);
    bm.bugReportEnabled = enabled;
    if (!enabled) {
      const msg = 'In-app bug reporting is disabled in Preferences ([P]) — press [c] to copy';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      notices.setNotice('warn', msg);
      screen.render();
      return;
    }
    if (bm.ghStatus !== 'unavailable') return;
    const ghResolved = bm.ghInstallAction?.cmd
      ? { entry: bm.ghCatalogEntry || null, installAction: bm.ghInstallAction }
      : resolveCatalogUtilityInstallAction('util-gh', {
          registry: state.latestRemoteRegistry || undefined,
          ...(typeof rawServices.platform === 'string' ? { platform: rawServices.platform } : {}),
          ...(rawServices.hasBrew !== undefined ? { hasBrew: rawServices.hasBrew } : {}),
        });
    const ghInstallAction = ghResolved.installAction;
    if (!ghInstallAction?.cmd) {
      const msg =
        'No automated gh installer on this platform — run `hm install util-gh` or install from https://cli.github.com';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      notices.setNotice('warn', msg);
      screen.render();
      return;
    }

    const prereq = detectMissingInstallPrerequisite(ghInstallAction, {
      registry: state.latestRemoteRegistry || undefined,
      targetId: 'util-gh',
      ...(typeof rawServices.isCommandAvailable === 'function'
        ? { isCommandAvailable: rawServices.isCommandAvailable }
        : {}),
      ...(typeof rawServices.platform === 'string' ? { platform: rawServices.platform } : {}),
      ...(rawServices.hasBrew !== undefined ? { hasBrew: rawServices.hasBrew } : {}),
    });
    if (prereq && (!prereq.canAutoInstall || !prereq.installAction?.cmd)) {
      const msg = `Installing gh requires ${prereq.tool} (${prereq.catalogId}) — install prerequisite first: hm install ${prereq.catalogId}`;
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      notices.setNotice('warn', msg);
      screen.render();
      return;
    }

    const ghItem = {
      ...(ghResolved.entry || { id: 'util-gh', name: 'GitHub CLI (gh)', vendor: 'GitHub', category: 'Git CLI' }),
      discoverKind: 'utility',
      defaultInstall: ghInstallAction,
    };

    this.cancelBugReportProbe();
    this.cancelBugReportAction();
    state.bugReportModal = null;
    screen.render();

    await modal.runInModal(
      prereq ? `Installing ${prereq.name} → GitHub CLI (gh)` : 'Installing GitHub CLI (gh)',
      async (onLine, signal) => {
        let step2Item = ghItem;
        let step2Env;
        if (prereq?.canAutoInstall && prereq.installAction?.cmd) {
          onLine(`=== Step 1/2: Installing prerequisite ${prereq.name} (${prereq.catalogId}) ===`, false);
          const prereqItem = {
            ...(prereq.entry || { id: prereq.catalogId, name: prereq.name }),
            discoverKind: 'utility',
            defaultInstall: prereq.installAction,
          };
          const prereqRes = await bindings.runStandaloneDiscoverInstall(prereqItem, onLine, { signal });
          if (!prereqRes?.ok || prereqRes?.cancelled || signal?.aborted) {
            return prereqRes;
          }
          const resolvePostPrereq =
            typeof rawServices.resolveInstalledPrerequisiteTarget === 'function'
              ? rawServices.resolveInstalledPrerequisiteTarget
              : resolveInstalledPrerequisiteTarget;
          const postResolve = resolvePostPrereq(ghItem, prereq, {
            env,
            ...(typeof rawServices.isWin === 'boolean' ? { isWin: rawServices.isWin } : {}),
            ...(rawServices.fs ? { fs: rawServices.fs } : {}),
            ...(rawServices.homeDir ? { homeDir: rawServices.homeDir } : {}),
            ...(Array.isArray(rawServices.searchDirs) ? { searchDirs: rawServices.searchDirs } : {}),
            ...(Array.isArray(rawServices.extraDirs) ? { extraDirs: rawServices.extraDirs } : {}),
            ...(typeof rawServices.resolvePrerequisiteExecutable === 'function'
              ? { resolveExecutable: rawServices.resolvePrerequisiteExecutable }
              : {}),
            ...(typeof rawServices.readWindowsRegistryPath === 'boolean'
              ? { readWindowsRegistryPath: rawServices.readWindowsRegistryPath }
              : {}),
          });
          if (!postResolve?.resolved) {
            const restartMsg =
              postResolve?.message ||
              `Installed prerequisite ${prereq.name}, but '${prereq.tool}' is not yet visible in this shell's PATH. Restart your terminal and run 'hm install util-gh'.`;
            onLine(`\n${restartMsg}`, true);
            notices.setNotice('warn', restartMsg);
            return {
              ok: false,
              code: 1,
              restartRequired: true,
              installedPrerequisite: prereq.catalogId,
              error: restartMsg,
            };
          }
          step2Item = postResolve.target || ghItem;
          step2Env = postResolve.env;
          onLine('\n=== Step 2/2: Installing GitHub CLI (gh) ===', false);
        }
        return bindings.runStandaloneDiscoverInstall(step2Item, onLine, {
          signal,
          ...(step2Env ? { env: step2Env } : {}),
        });
      },
      {
        actionLabel: 'Installing GitHub CLI (gh)',
        commandLabel: ghInstallAction.label || null,
        versionTarget: { kind: 'utility', id: 'util-gh', name: 'GitHub CLI (gh)' },
        onClose: () => {
          if (lifecycle.exited) return;
          state.bugReportModal = bm;
          this.probeGhForBugReportWithMod(bugReportMod, bm);
        },
      }
    );

    if (
      !lifecycle.exited &&
      !isOfflineMode({ env }) &&
      state.modal?.ok &&
      typeof checkGhCliAvailability === 'function'
    ) {
      try {
        const res = await Promise.resolve(checkGhCliAvailability({ env }));
        if (!lifecycle.exited) {
          if (res?.available && res?.authenticated) {
            bm.ghStatus = 'ready';
            bm.ghCmd = res.ghCmd || null;
            bm.ghReason = null;
            bm.statusKind = 'ok';
            bm.statusMessage = 'GitHub CLI ready — press [g] to create issue';
          } else if (res?.available) {
            bm.ghStatus = 'unauthenticated';
            bm.ghCmd = res.ghCmd || null;
            bm.ghReason = res.reason || 'gh CLI is not authenticated';
            bm.statusKind = 'info';
            bm.statusMessage = 'GitHub CLI installed — run `gh auth login` to enable [g] submission';
          }
        }
      } catch {
        // Re-probe will also run when the user closes the log modal.
      }
    }
  };
}

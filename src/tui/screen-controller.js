import { clearNavigationStatus } from './navigation-status.js';
import { createHoverController } from './hover-controller.js';
import { createRenderCoalescer } from './coalesce.js';
import {
  setOscProgressEnabled,
  clearOscProgress,
  OSC_PROGRESS_CLEAR,
  getOscProgressOverrideReason,
  SPINNER_CYCLE,
  formatOscTitle,
} from '../ansi.js';
import {
  isTerminalTooSmall,
  getSelectedSlot,
  getTabId,
  getCanonicalTabIndex,
  itemKey,
  getVisibleTabs,
  getEffectiveUi,
  ALL_TABS,
  getTopActiveModal,
  MODAL_PRECEDENCE,
} from './state.js';
import { syncSelectionForState, getListForTab } from './lists.js';
import { withDerivedFrame } from './derived.js';
import { runWithInputSource, getInputSource } from '../remote/capability.js';
import { runWithoutSyncWindowsCoordParent } from '../windows-coord-parent.js';
import { buildTerminalTabTitle, buildTerminalProgressSequence, renderFrame, buildFrameDiffPayload } from './render.js';
import { createAboutAnimator } from './about-animation.js';
import { DEFAULT_TUI_SERVICES, injectsConfigIo } from './default-services.js';
import { isTelemetryEnabled } from '../telemetry.js';

export class ScreenController {
  /** @param {import('./session.js').TuiSession} session */
  constructor(session) {
    this.session = session;
    this.hover = createHoverController(session);
    this.spinTimer = null;
    this.spinPeriod = 0;
    // Streaming log lines mutate the modal at once; their repaints coalesce on this timer (#270).
    this.streamRepaint = createRenderCoalescer({ render: () => this.render({ reuseDerived: true }) });
    this.aboutAnimator = createAboutAnimator({
      state: session.state,
      repaint: () => this.render({ reuseDerived: true }),
      schedule: (start) => runWithInputSource('local', start),
    });
    this.activeBusyOps = 0;
    this.pendingReleaseNotesReqId = 0;
    this.pendingTabTelemetry = new Map();
    this.telemetryTimer = null;
    this.oscTitleEnabled =
      typeof session.opts.oscTitleEnabled === 'boolean'
        ? session.opts.oscTitleEnabled
        : session.services.shouldEmitTerminalOsc({ isTTY: Boolean(session.stdout.isTTY), env: session.env });
    this.oscProgressEnabled = this.resolveCurrentOscProgressEnabled(session.cfg.oscProgress !== false);
    this.lastOscProgress = '';
    this.lastOscTitle = '';
    this.isSmallTerminal = () => isTerminalTooSmall(session.stdout.columns || 110, session.stdout.rows || 30);
    this.prevFrameState = null;
    this.lastCols = session.stdout.columns || 110;
    this.lastRows = session.stdout.rows || 30;
    this.lastRenderedFrame = '';
    this.lastRenderedModal = null;
    /** @type {Record<string, any>} Hit regions the renderer fills each frame. */
    this.lastHitMap = {
      tabs: [],
      topChips: [],
      selfUpdateBtn: null,
      filterPills: [],
      sortPill: null,
      rows: [],
      modalItems: [],
      helpBtn: null,
      prefsBtn: null,
      confirmBtns: null,
      confirmMaxScroll: 0,
      inspectorBounds: null,
      inspectorMaxScroll: 0,
      textModalMaxScroll: 0,
      bugReportMaxScroll: 0,
      bugReportEditBtn: null,
      diffModalMaxScroll: 0,
      diffModalHunkLines: [],
      helpMaxScroll: 0,
      helpBounds: null,
      detailPopupBounds: null,
      detailPopupMaxScroll: 0,
      welcomeMaxScroll: 0,
      psMaxScroll: 0,
      psBounds: null,
      noticesMaxScroll: 0,
      noticesBounds: null,
      noticesItems: [],
      settingsCategories: [],
      settingsBounds: null,
      settingsLeftPaneBounds: null,
      settingsConfirmBtns: null,
      backupBounds: null,
      backupMaxScroll: 0,
      discoverHideBtn: null,
      discoverLimitBtn: null,
      subCategoryPills: [],
      subCategoryArrows: [],
      skillCategoryPills: [],
      skillCategoryArrows: [],
      ecoGroupBtn: null,
      ecoHideBtn: null,
      ecoPivotBtn: null,
    };
    this.lastClick = { tab: -1, idx: -1, ts: 0 };
    // Paint timing for `hm remote soak` (#446).
    this.firstPaintMs = null;
    this.paintProbes = new Set();
    // Dialogs that remote input opened or touched. A local key acting on one is still gated, so remote
    // input cannot stage a change and leave the person at the keyboard to commit it.
    this.remoteModals = new WeakSet();
    this.renderedModals = new WeakSet();
  }

  resolveCurrentOscProgressEnabled = (configOscProgress) => {
    const { opts, stdout, env } = this.session;
    const { shouldEmitOscProgress } = this.session.services;
    if (typeof opts.oscProgressEnabled === 'boolean') return opts.oscProgressEnabled;
    return shouldEmitOscProgress({
      isTTY: Boolean(stdout.isTTY),
      env,
      oscProgress: configOscProgress !== false,
    });
  };

  applyOscProgressMode = (configOscProgress) => {
    const { lifecycle, stdout, env } = this.session;
    const wantEnabled = configOscProgress !== false;
    setOscProgressEnabled(wantEnabled);
    const prevEnabled = this.oscProgressEnabled;
    const nextEnabled = this.resolveCurrentOscProgressEnabled(wantEnabled);
    this.oscProgressEnabled = nextEnabled;
    if (prevEnabled && !nextEnabled && !lifecycle.exited) {
      clearOscProgress(stdout);
      this.lastOscProgress = OSC_PROGRESS_CLEAR;
    } else if (!prevEnabled && nextEnabled && !lifecycle.exited) {
      this.lastOscProgress = '';
    }
    const envOverrideRaw = env?.HM_OSC_PROGRESS;
    const envOverride =
      envOverrideRaw !== undefined && String(envOverrideRaw).trim() !== '' ? String(envOverrideRaw).trim() : null;
    const override = getOscProgressOverrideReason({ env });
    return { enabled: nextEnabled, envOverride, override };
  };

  resetFrameBuffer = () => {
    this.prevFrameState = null;
  };

  beginBusy = (message) => {
    const { state } = this.session;
    this.activeBusyOps += 1;
    state.busy = this.activeBusyOps > 0;
    if (message !== undefined) state.statusMessage = message;
  };

  endBusy = (clearMessage = false) => {
    const { state } = this.session;
    this.activeBusyOps = Math.max(0, this.activeBusyOps - 1);
    state.busy = this.activeBusyOps > 0;
    // Apply counts toward remote busy, but its phase never owns the background status text.
    const backgroundOps = this.activeBusyOps - (state.applyProgress ? 1 : 0);
    if (clearMessage && backgroundOps === 0) state.statusMessage = '';
  };

  /** @param {number | string} [tab] */
  syncSelection = (tab = this.session.state.tab) => {
    const { state } = this.session;
    syncSelectionForState(state, tab);
  };

  /** @param {number | string} [tabIdxOrId] */
  resetTabSelection = (tabIdxOrId = this.session.state.tab) => {
    const { state } = this.session;
    const slot = getSelectedSlot(state, tabIdxOrId);
    clearNavigationStatus(state);
    state.selected[slot] = 0;
    state.selectedKey[slot] = null;
  };

  getActiveSelectionIdx = (tabIdxOrId = this.session.state.tab) => {
    const { state } = this.session;
    const slot = getSelectedSlot(state, tabIdxOrId);
    return state.selected[slot] ?? 0;
  };

  getActiveItem = (tabIdxOrId = this.session.state.tab) => {
    const { state } = this.session;
    const list = getListForTab(state, tabIdxOrId);
    return list[this.getActiveSelectionIdx(tabIdxOrId)];
  };

  setSelection = (tab, nextIdx, selOpts = null) => {
    const { state } = this.session;
    if (selOpts?.reuseDerived === true) {
      withDerivedFrame(state, { reuse: true, quiescent: this.isDataQuiescent() }, () =>
        this.setSelection(tab, nextIdx)
      );
      return;
    }
    clearNavigationStatus(state);
    const tid = getTabId(tab, state);
    const slot = getCanonicalTabIndex(tid);
    const list = getListForTab(state, tid);
    if (list.length === 0) {
      state.selected[slot] = 0;
      state.selectedKey[slot] = null;
      return;
    }
    const clamped = Math.max(0, Math.min(nextIdx, list.length - 1));
    if (state.selected[slot] !== clamped) state.inspectorScroll = 0;
    state.selected[slot] = clamped;
    state.selectedKey[slot] = itemKey(tid, list[clamped]);
  };

  clearTelemetryTimer = () => {
    if (this.telemetryTimer) {
      clearTimeout(this.telemetryTimer);
      this.telemetryTimer = null;
    }
  };

  flushTabTelemetry = () => {
    this.clearTelemetryTimer();
    if (this.pendingTabTelemetry.size === 0) return null;
    const deltas = Object.fromEntries(this.pendingTabTelemetry);
    this.pendingTabTelemetry.clear();
    const { state } = this.session;
    const usesMockedConfig = injectsConfigIo(this.session.rawServices || {});
    if (
      usesMockedConfig &&
      typeof this.session.rawServices?.recordTelemetryDeltasAsync !== 'function' &&
      typeof this.session.rawServices?.recordTelemetryEvent !== 'function'
    ) {
      return null;
    }
    const telemetryOpts = {
      config: usesMockedConfig ? state.config : undefined,
      env: this.session.env,
      flags: this.session.flags || null,
      noInput: Boolean(this.session.opts?.noInput || this.session.opts?.telemetrySuppressed),
    };
    if (
      this.session.services?.recordTelemetryDeltasAsync === DEFAULT_TUI_SERVICES.recordTelemetryDeltasAsync &&
      !isTelemetryEnabled(telemetryOpts)
    ) {
      return null;
    }
    if (typeof this.session.services?.recordTelemetryDeltasAsync === 'function') {
      const p = Promise.resolve(
        this.session.services.recordTelemetryDeltasAsync({ tuiTab: deltas }, telemetryOpts)
      ).catch(() => null);
      this.session.lifecycle?.trackAdvisorOp?.(p);
      return p;
    }
    if (typeof this.session.services?.recordTelemetryEvent === 'function') {
      for (const [tid, count] of Object.entries(deltas)) {
        for (let i = 0; i < count; i++) {
          this.session.services.recordTelemetryEvent('tuiTab', tid, telemetryOpts);
        }
      }
    }
    return null;
  };

  recordTabVisit = (tabId, prevTabId = null) => {
    if (!tabId || tabId === prevTabId) return;
    if (getInputSource() === 'remote' && this.session.passedRemoteOpts?.allowMutations !== true) return;
    this.pendingTabTelemetry.set(tabId, (this.pendingTabTelemetry.get(tabId) || 0) + 1);
    if (!this.telemetryTimer) {
      this.telemetryTimer = setTimeout(() => {
        this.telemetryTimer = null;
        this.flushTabTelemetry();
      }, 250);
      this.telemetryTimer.unref?.();
    }
  };

  selectVisibleTab = (nextIdx) => {
    const { state } = this.session;
    const visible = getVisibleTabs(state);
    if (visible.length === 0) return;
    const prevTabId = visible[state.tab]?.id || null;
    const clamped = Math.max(0, Math.min(nextIdx, visible.length - 1));
    const target = visible[clamped];
    if (!target) return;
    if (state.tempRevealedTab && target.id !== state.tempRevealedTab) {
      state.tempRevealedTab = null;
      const updated = getVisibleTabs(state);
      const newIdx = updated.findIndex((t) => t.id === target.id);
      state.tab = newIdx >= 0 ? newIdx : 0;
    } else {
      state.tab = clamped;
    }
    state.inspectorScroll = 0;
    state.filtering = false;
    clearNavigationStatus(state);
    this.recordTabVisit(target.id, prevTabId);
  };

  stopScreenUpdates = () => {
    const { notices, stdout } = this.session;
    this.clearTelemetryTimer();
    notices.clearToastTimer();
    this.hover.clear();
    this.streamRepaint.cancel();
    this.aboutAnimator.stop();
    if (this.spinTimer) {
      clearInterval(this.spinTimer);
      this.spinTimer = null;
    }
    stdout.off?.('resize', this.onResize);
  };

  updateSpinnerLifecycle = () => {
    const { state } = this.session;
    const reduced = Boolean(getEffectiveUi(state).reducedMotion);
    // Reduced motion keeps elapsed seconds live without advancing the spinner.
    const timed = state.applyProgress || state.modal?.running;
    const needsSpin = timed || (!reduced && (state.loading || state.busy));
    const period = reduced ? 1000 : 120;
    if (this.spinTimer && (!needsSpin || this.spinPeriod !== period)) {
      clearInterval(this.spinTimer);
      this.spinTimer = null;
    }
    if (needsSpin && !this.spinTimer) {
      runWithInputSource('local', () => {
        this.spinPeriod = period;
        this.spinTimer = setInterval(() => {
          if (!reduced) state.spinIdx = (state.spinIdx + 1) % SPINNER_CYCLE;
          this.render({ reuseDerived: true });
        }, period);
      });
    }
  };

  syncTerminalOsc = () => {
    const { lifecycle, state, stdout } = this.session;
    if ((!this.oscTitleEnabled && !this.oscProgressEnabled) || lifecycle.exited) return;
    let out = '';
    if (this.oscTitleEnabled) {
      const nextTitle = formatOscTitle(buildTerminalTabTitle(state));
      if (nextTitle !== this.lastOscTitle) {
        out += nextTitle;
        this.lastOscTitle = nextTitle;
      }
    }
    if (this.oscProgressEnabled) {
      const rawProg = buildTerminalProgressSequence(state);
      const nextProg =
        rawProg === ''
          ? this.lastOscProgress && this.lastOscProgress !== OSC_PROGRESS_CLEAR
            ? OSC_PROGRESS_CLEAR
            : this.lastOscProgress
          : rawProg;
      if (nextProg !== this.lastOscProgress) {
        out += nextProg;
        this.lastOscProgress = nextProg;
      }
    }
    if (out) {
      stdout.write(out);
    }
  };

  /** @typedef {{ reuseDerived?: boolean, fullRedraw?: boolean, hoverOnly?: boolean }} RenderOptions */

  /** @param {RenderOptions} [renderOpts] */
  render = (renderOpts = {}) => {
    const { lifecycle, handoff, state } = this.session;
    if (lifecycle.exited || handoff.tuiSuspended) return;
    this.streamRepaint.notePainted();
    // One derived-view cache per frame; spinner ticks, coalesced stream repaints, and pure
    // selection moves keep the previous frame's lists while the state revision is unchanged (#270).
    const reuse = Boolean(renderOpts && typeof renderOpts === 'object' && renderOpts.reuseDerived === true);
    withDerivedFrame(state, { reuse, quiescent: this.isDataQuiescent() }, () => this.renderFrameNow(renderOpts));
  };

  // Scans, version checks, and background hydration write harness/WSL fields in place across
  // awaits. While any of them runs, every frame rebuilds its lists so the screen and the item a
  // handler acts on never disagree.
  isDataQuiescent = () => {
    const { state, refresh } = this.session;
    return !state.loading && !state.busy && this.activeBusyOps === 0 && refresh.bgHydrationController === null;
  };

  /** @param {RenderOptions} [renderOpts] */
  renderFrameNow = (renderOpts) => {
    const { stdout, state, opts, remote } = this.session;
    for (const t of ALL_TABS) this.syncSelection(t.id);
    this.updateSpinnerLifecycle();
    const progress = state.applyProgress;
    if (progress) progress.seconds = Math.max(0, Math.floor((Date.now() - progress.startedAt) / 1000));
    const cols = stdout.columns || 110;
    const rows = stdout.rows || 30;
    this.lastCols = cols;
    this.lastRows = rows;
    this.trackRenderedModals();
    /** @type {Record<string, any>} */
    const nextHitMap = { ...this.hover.beforeFrame(), remote: this.session.remoteRequested };
    const frame = renderFrame(state, cols, rows, nextHitMap);
    this.hover.afterFrame(nextHitMap);
    this.lastRenderedFrame = frame;
    this.lastRenderedModal = getTopActiveModal(state);
    // QA tooling sees every paint, including ones the next paint replaces at once (#444).
    opts.onFrame?.(frame, cols, rows);
    this.lastHitMap = nextHitMap;
    this.aboutAnimator.sync(Boolean(nextHitMap.aboutAnimated));
    const forceFullRedraw = Boolean(renderOpts && typeof renderOpts === 'object' && renderOpts.fullRedraw === true);
    const diffRes = buildFrameDiffPayload(this.prevFrameState, frame, cols, rows, { fullRedraw: forceFullRedraw });
    this.prevFrameState = diffRes.nextState;
    // Atomic synchronized output to eliminate flicker in Windows Terminal
    if (diffRes.output) {
      stdout.write(diffRes.output);
      this.firstPaintMs ??= process.uptime() * 1000;
      for (const probe of this.paintProbes) probe();
    }
    this.syncTerminalOsc();
    if (!renderOpts?.hoverOnly) remote.remoteServer?.notifyRender?.();
  };

  // Only a dialog's first paint tells who opened it: background work that remote input started
  // (a refresh) repaints later, over dialogs the person at the keyboard opened.
  trackRenderedModals = () => {
    const { state } = this.session;
    const remote = getInputSource() === 'remote';
    for (const [prop] of MODAL_PRECEDENCE) {
      const modal = state[prop];
      if (!modal || typeof modal !== 'object' || this.renderedModals.has(modal)) continue;
      this.renderedModals.add(modal);
      if (remote) this.remoteModals.add(modal);
    }
  };

  getTopModalObject = () => {
    const { state } = this.session;
    const entry = MODAL_PRECEDENCE.find(([prop]) => state[prop]);
    const value = entry ? state[entry[0]] : null;
    return value && typeof value === 'object' ? value : null;
  };

  markRemoteModals = () => {
    const { state } = this.session;
    for (const [prop] of MODAL_PRECEDENCE) {
      if (state[prop] && typeof state[prop] === 'object') this.remoteModals.add(state[prop]);
    }
  };

  // Interactive TUI input handlers (keypress, tab switch, mouse, paste) run under
  // `runWithoutSyncWindowsCoordParent` so keypresses can never freeze the event loop on
  // `spawnSync('powershell')` on Windows (#1092).
  dispatchInput = (source, fn) => {
    const top = this.getTopModalObject();
    const effective = source === 'remote' || (top && this.remoteModals.has(top)) ? 'remote' : 'local';
    return runWithoutSyncWindowsCoordParent(() =>
      runWithInputSource(effective, () => {
        if (effective === 'remote') this.markRemoteModals();
        return fn(effective);
      })
    );
  };

  onResize = () => {
    this.hover.clear();
    this.resetFrameBuffer();
    this.render({ fullRedraw: true });
  };
}

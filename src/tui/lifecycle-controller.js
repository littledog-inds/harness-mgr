import { canHover } from './hover-controller.js';
import { MOUSE_OFF, MOUSE_CLICK, MOUSE_HOVER, BRACKETED_PASTE_ON, installTerminalSafetyHooks, createJobControlSuspender } from './input.js';
import { OSC_TITLE_SAVE } from '../ansi.js';
import { buildTerminalRestoreSequence } from './render.js';
import {
  cancelPendingMutations,
  cachedAutoBackupModule,
  injectsConfigIo,
  DEFAULT_TUI_SERVICES,
} from './default-services.js';
import { IS_WIN } from '../platform.js';
import { prepareCoordParentAsync } from '../coord-parents.js';
import { getTopActiveModal } from './state.js';
import { recordTuiActivity } from './actions.js';

export class LifecycleController {
  /** @param {import('./session.js').TuiSession} session */
  constructor(session) {
    this.session = session;
    this.exited = false;
    this.hoverEnabled = false;
    this.lastSkipTtyMutation = false;
    this.exitCalled = false;
    this.exitResolved = false;
    this.resolveExitPromise = null;
    this.exitPromise = new Promise((resolve) => {
      this.resolveExitPromise = resolve;
    });
    this.uninstallSafetyHooks = null;
    this.activeBackupRestores = new Set();
    this.drainingRestoreExit = false;
    this.isBackupRestoreActive = () => this.activeBackupRestores.size > 0;
    // AbortControllers of in-flight async actions (e.g. `l` mux launch) that TUI exit must abort
    this.exitAbortControllers = new Set();
    // Ctrl+Z / SIGTSTP job control (#437). `jobControl` is created once the lifecycle hooks exist.
    this.jobControl = null;
    this.jobSuspendOwnsScreen = false;
    this.autoBackupAbort = new AbortController();
    this.autoBackupTimer = null;
    /** @type {Promise<unknown> | null} */
    this.autoBackupInFlight = null;
    /** @type {Set<Promise<unknown>>} */
    this.activeAdvisorOps = new Set();
    this.trackAdvisorOp = (promise) => {
      if (!promise || typeof promise.finally !== 'function') return promise;
      this.activeAdvisorOps.add(promise);
      promise.finally(() => this.activeAdvisorOps.delete(promise)).catch(() => {});
      return promise;
    };
    this.mutationBackupsPending = () => (cachedAutoBackupModule?.pendingMutationBackups() ?? 0) > 0;
    this.backupsBusy = () =>
      this.activeBackupRestores.size > 0 ||
      this.autoBackupInFlight !== null ||
      this.activeAdvisorOps.size > 0 ||
      this.mutationBackupsPending();
  }

  settleExitPromise = (code = 0) => {
    if (!this.exitResolved) {
      this.exitResolved = true;
      this.resolveExitPromise?.(code);
    }
  };

  trackActiveBackupRestore = (promise, controller = null) => {
    if (!promise || typeof promise.then !== 'function') return promise;
    const entry = { promise, controller };
    this.activeBackupRestores.add(entry);
    const cleanup = () => {
      this.activeBackupRestores.delete(entry);
    };
    promise.then(cleanup, cleanup);
    return promise;
  };

  drainActiveBackupRestores = async (timeoutMs = 2000) => {
    const entries = [...this.activeBackupRestores];
    if (entries.length === 0) return { timedOut: false, outcomes: [] };
    for (const entry of entries) {
      try {
        entry.controller?.abort?.();
      } catch {
        /* Continue cleanup even if a cancellation listener fails. */
      }
    }
    let drainTimer = null;
    const timeoutSentinel = Symbol('drain-timeout');
    const timeoutPromise = new Promise((resolve) => {
      drainTimer = setTimeout(() => resolve(timeoutSentinel), timeoutMs);
    });
    try {
      const settled = await Promise.race([
        Promise.all(entries.map((entry) => entry.promise.catch(() => null))),
        timeoutPromise,
      ]);
      if (settled === timeoutSentinel) {
        return { timedOut: true, outcomes: [] };
      }
      return { timedOut: false, outcomes: Array.isArray(settled) ? settled : [] };
    } finally {
      if (drainTimer !== null) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
    }
  };

  reportInterruptedRestores = (drainResult) => {
    const { stderr } = this.session;
    if (!drainResult) return;
    if (drainResult.timedOut) {
      try {
        stderr.write(
          '[hm] Restore interrupted (shutdown drain timed out; inspect `hm backup list` for pre-restore recovery snapshot)\n'
        );
      } catch {
        /* Exit must finish even if stderr closed. */
      }
      return;
    }
    for (const outcome of drainResult.outcomes || []) {
      if (outcome && !outcome.ok && outcome.preRestoreSnapshotId) {
        try {
          const restoredCount = Array.isArray(outcome.restored) ? outcome.restored.length : 0;
          stderr.write(
            `[hm] Restore interrupted (${restoredCount} file(s) restored; pre-restore backup: ${outcome.preRestoreSnapshotId})\n`
          );
        } catch {
          /* Exit must finish even if stderr closed. */
        }
      }
    }
  };

  applyMouseMode = (enabled) => {
    const { stdout, screen } = this.session;
    screen.hover.clear();
    this.hoverEnabled = enabled && canHover(this.session);
    stdout.write(MOUSE_OFF + (enabled ? (this.hoverEnabled ? MOUSE_HOVER : MOUSE_CLICK) : ''));
  };

  enterAltScreen = () => {
    const { screen, stdout, state } = this.session;
    screen.resetFrameBuffer();
    stdout.write(`\x1b[?1049h\x1b[?25l${BRACKETED_PASTE_ON}${screen.oscTitleEnabled ? OSC_TITLE_SAVE : ''}`);
    if (state.mouseEnabled) this.applyMouseMode(true);
  };

  reenterTuiScreen = () => {
    const { screen, stdin, stdout } = this.session;
    screen.lastOscTitle = '';
    screen.lastOscProgress = '';
    // Raw mode first: resumed in the background, tcsetattr stops hm (SIGTTOU) before any screen write.
    try {
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
    } catch {
      /* A detached terminal can reject mode changes during a handoff. */
    }
    this.enterAltScreen();
    stdout.off?.('resize', screen.onResize);
    stdout.on?.('resize', screen.onResize);
    try {
      stdin.resume?.();
    } catch {
      /* A closed input stream needs no further reads. */
    }
    screen.updateSpinnerLifecycle();
    screen.onResize();
  };

  leaveScreenForJobSuspend = () => {
    const { handoff, screen, stdout, stdin } = this.session;
    // During an agent handoff the child owns the terminal, so hm only stops and leaves the screen alone.
    this.jobSuspendOwnsScreen = !this.exited && !handoff.tuiSuspended;
    if (!this.jobSuspendOwnsScreen) return;
    handoff.tuiSuspended = true;
    screen.stopScreenUpdates();
    screen.resetFrameBuffer();
    try {
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
    } catch {
      /* A detached terminal can reject mode changes during a handoff. */
    }
    try {
      stdin.pause?.();
    } catch {
      /* A closed input stream needs no further reads. */
    }
    stdout.write(
      buildTerminalRestoreSequence({
        oscTitleEnabled: screen.oscTitleEnabled,
        oscProgressEnabled: screen.oscProgressEnabled,
      })
    );
  };

  returnFromJobSuspend = () => {
    const { handoff } = this.session;
    if (!this.jobSuspendOwnsScreen) return;
    this.jobSuspendOwnsScreen = false;
    if (this.exited) return;
    handoff.tuiSuspended = false;
    this.reenterTuiScreen();
  };

  repaintAfterContinue = () => {
    const { handoff, stdin } = this.session;
    if (this.exited || handoff.tuiSuspended) return;
    // After `kill -STOP` / `kill -CONT` the shell may have reset termios; Node skips a same-mode set.
    try {
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
    } catch {
      /* A detached terminal can reject mode changes during a handoff. */
    }
    this.reenterTuiScreen();
  };

  /** Ctrl+Z in the main TUI. Returns true when the key was consumed. */
  requestJobSuspend = () => {
    const { stdin, handoff, remote, notices, screen } = this.session;
    if (!this.jobControl?.supported || !stdin.isTTY) return false;
    if (this.exited || handoff.tuiSuspended || handoff.handoffPending) return true;
    if (remote.remoteServer) {
      notices.setNotice('warn', 'Suspend (Ctrl+Z) is off while remote control is active.');
      screen.render();
      return true;
    }
    this.jobControl.suspend();
    return true;
  };

  exitAltScreen = ({ skipTty = false } = {}) => {
    const {
      handoff,
      stopErrorBadge,
      screen,
      state,
      refresh,
      inventory,
      reports,
      remote,
      stdin,
      notices,
      stdout,
      input,
    } = this.session;
    const { isPosixForegroundTty } = this.session.services;
    if (this.exited) return { skipTty: this.lastSkipTtyMutation };
    clearTimeout(this.autoBackupTimer);
    this.autoBackupAbort.abort();
    cancelPendingMutations();
    const wasTuiSuspended = handoff.tuiSuspended;
    stopErrorBadge();
    this.exited = true;
    handoff.tuiSuspended = false;
    handoff.handoffPending = false;
    handoff.handoffGen += 1;
    if (handoff.handoffAbortController) {
      try {
        handoff.handoffAbortController.abort();
      } catch {
        /* Continue cleanup even if a cancellation listener fails. */
      }
      handoff.handoffAbortController = null;
    }
    for (const ctrl of this.exitAbortControllers) {
      try {
        ctrl.abort();
      } catch {
        /* Continue cleanup even if a cancellation listener fails. */
      }
    }
    this.exitAbortControllers.clear();
    screen.resetFrameBuffer();
    if (state.modal?.running && state.modal.controller) {
      try {
        state.modal.controller.abort();
      } catch {
        /* Continue cleanup even if a cancellation listener fails. */
      }
    }
    if (state.modal?._probeController) {
      try {
        state.modal._probeController.abort();
      } catch {
        /* Continue cleanup even if a cancellation listener fails. */
      }
    }
    refresh.refreshTracker.invalidate();
    refresh.cancelRefreshAbort();
    refresh.cancelBackgroundHydration();
    state.discoverFeedGen = (state.discoverFeedGen || 0) + 1;
    if (state._discoverFeedRefreshAc) {
      state._discoverFeedRefreshAc.abort();
      state._discoverFeedRefreshAc = null;
    }
    inventory.doctorRunner?.dispose().catch(() => {});
    refresh.releaseNotesTracker.invalidate();
    refresh.wslScanTracker.invalidate();
    refresh.catalogTracker.invalidate();
    refresh.desktopToggleTracker.invalidate();
    reports.cancelBugReportProbe();
    reports.cancelBugReportAction();
    handoff.troubleshootReturn?.stop();
    clearInterval(remote.remoteConfigWatch);
    remote.closeRemoteServer('session exit');
    screen.pendingReleaseNotesReqId = 0;
    const handoffRelinquishedTty = Boolean(handoff.activeHandoff?.isTtyRelinquished?.());
    if (handoff.activeHandoff) {
      try {
        handoff.activeHandoff.terminate();
      } catch {
        /* The handoff child can exit during teardown. */
      }
    }
    handoff.activeHandoff = null;
    const skipTtyMutation =
      Boolean(skipTty) ||
      (!IS_WIN &&
        wasTuiSuspended &&
        Boolean(stdin.isTTY) &&
        (handoffRelinquishedTty ||
          !isPosixForegroundTty({
            isTTY: Boolean(stdin.isTTY),
            isProcessStdin: stdin === process.stdin,
            failClosed: true,
          })));
    this.lastSkipTtyMutation = skipTtyMutation;
    if (skipTtyMutation) {
      handoff.savedHandoffTermios = null;
    } else {
      handoff.restoreSavedPosixTermios();
    }
    notices.clipboardRunner.cancel();
    if (notices.pendingAsyncCopyFinish) {
      const prev = notices.pendingAsyncCopyFinish;
      notices.pendingAsyncCopyFinish = null;
      prev(false);
    }
    screen.stopScreenUpdates();
    this.jobControl?.dispose();
    input.keyStream?.destroyDemuxer?.();
    remote.remoteInput?.demuxer.destroyDemuxer();
    if (input.routedKeyStream) {
      input.routedKeyStream.removeAllListeners?.('keypress');
      try {
        input.routedKeyStream.end?.();
      } catch {
        /* The routed input stream may already be closed. */
      }
      input.routedKeyStream = null;
    }
    this.uninstallSafetyHooks?.();
    if (!skipTtyMutation) {
      try {
        if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
      } catch {
        /* A detached terminal can reject mode changes during a handoff. */
      }
    }
    try {
      stdin.pause?.();
    } catch {
      /* A closed input stream needs no further reads. */
    }
    if (!skipTtyMutation) {
      stdout.write(
        buildTerminalRestoreSequence({
          oscTitleEnabled: screen.oscTitleEnabled,
          oscProgressEnabled: screen.oscProgressEnabled,
        })
      );
    }
    queueMicrotask(() => this.settleExitPromise(0));
    return { skipTty: skipTtyMutation };
  };

  finalizeTriggerExit = (code = 0, exitOpts = {}, drainResult = null) => {
    const { hasCustomExitFn, signalTarget, exitFn } = this.session;
    const restoreMeta = this.exitAltScreen(exitOpts);
    this.reportInterruptedRestores(drainResult);
    if (!this.exitCalled) {
      this.exitCalled = true;
      this.settleExitPromise(code);
      if (restoreMeta?.skipTty && !hasCustomExitFn && signalTarget === process && !IS_WIN) {
        this.uninstallSafetyHooks?.();
        try {
          process.kill(process.pid, 'SIGTERM');
          if (typeof SharedArrayBuffer === 'function') {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
          }
        } catch {
          /* Fall back to the numeric signal exit code. */
        }
      }
      exitFn(code);
    }
  };

  /** Wait (bounded) for restores, and for an aborted background snapshot to release the store lock. */
  drainBackups = async () => {
    this.autoBackupAbort.abort();
    // Before the wait: a cleanup whose backup finishes now must not go on to delete.
    cancelPendingMutations();
    let timer = null;
    const writers = [
      this.autoBackupInFlight,
      ...this.activeAdvisorOps,
      this.mutationBackupsPending() ? cachedAutoBackupModule.settleMutationBackups() : null,
    ].filter(Boolean);
    const lockReleased =
      writers.length > 0
        ? Promise.race([Promise.all(writers), new Promise((r) => (timer = setTimeout(r, 2000)))])
        : null;
    try {
      const [drainResult] = await Promise.all([
        this.activeBackupRestores.size > 0 ? this.drainActiveBackupRestores(2000) : null,
        lockReleased,
      ]);
      return drainResult;
    } finally {
      clearTimeout(timer);
    }
  };

  triggerExit = (code = 0, exitOpts = {}) => {
    this.session.screen?.flushTabTelemetry?.();
    if (this.backupsBusy()) {
      if (this.drainingRestoreExit) return;
      this.drainingRestoreExit = true;
      this.drainBackups()
        .then((drainResult) => this.finalizeTriggerExit(code, exitOpts, drainResult))
        .catch(() => this.finalizeTriggerExit(code, exitOpts, { timedOut: true, outcomes: [] }));
      return;
    }
    this.finalizeTriggerExit(code, exitOpts, null);
  };

  // Lifecycle guards (ensure clean terminal restoration and cooperative restore drain on exit/signal/error)
  finishSignalExit = (code, meta = {}, drainResult = null) => {
    const { hasCustomExitFn, signalTarget, exitFn } = this.session;
    this.reportInterruptedRestores(drainResult);
    if (!this.exitCalled) {
      this.exitCalled = true;
      this.settleExitPromise(code);
      if (meta?.skipTty && !hasCustomExitFn && signalTarget === process && !IS_WIN) {
        const sig = meta.signal || 'SIGTERM';
        try {
          process.kill(process.pid, sig);
          if (typeof SharedArrayBuffer === 'function') {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
          }
        } catch {
          /* Fall back to the numeric signal exit code. */
        }
      }
      exitFn(code);
    }
  };

  installSafetyHooks = () => {
    const { signalTarget, stdin, handoff, notices, opts, screen } = this.session;
    this.uninstallSafetyHooks = installTerminalSafetyHooks(this.exitAltScreen, {
      target: signalTarget,
      exitFn: (code, meta = {}) => {
        if (this.backupsBusy() && !this.drainingRestoreExit) {
          this.drainingRestoreExit = true;
          this.drainBackups()
            .then((drainResult) => this.finishSignalExit(code, meta, drainResult))
            .catch(() => this.finishSignalExit(code, meta, { timedOut: true, outcomes: [] }));
          return;
        }
        this.finishSignalExit(code, meta, null);
      },
      shouldIgnoreSignal: (signal) =>
        signal === 'SIGINT' &&
        Boolean(stdin.isTTY) &&
        handoff.tuiSuspended &&
        Boolean(handoff.activeHandoff?.isActive?.()),
      onFatalError: (err, kind) => {
        notices.recordTuiError(err, kind === 'unhandledRejection' ? 'rejection' : 'exception');
        console.error(`[hm] Fatal ${kind}:`, err);
      },
    });
    opts.onSafetyHooks?.();
    this.jobControl = createJobControlSuspender({
      target: signalTarget,
      platform: IS_WIN ? 'win32' : process.platform,
      killFn:
        typeof opts.suspendKillFn === 'function'
          ? opts.suspendKillFn
          : signalTarget === process
            ? (pid, sig) => process.kill(pid, sig)
            : null,
      onSuspend: this.leaveScreenForJobSuspend,
      onResume: this.returnFromJobSuspend,
      onContinue: this.repaintAfterContinue,
      // A suspended process keeps the store lock, blocking every other hm backup.
      canSuspend: () => {
        if (!this.autoBackupInFlight) return true;
        notices.setNotice('warn', 'An automatic backup is running; try suspending again in a moment.');
        screen.render();
        return false;
      },
    });
    this.enterAltScreen();
  };

  startBackgroundChecks = () => {
    const { rawServices, opts, stdin, stdout, isCi, env, state, bindings, input, notices, screen } = this.session;
    const { checkHmSelfInstalls, preloadAutoBackup } = this.session.services;
    // Self-PATH shadow check (#519): after frame 1, only in a real interactive session.
    const runPathCheck =
      typeof rawServices.checkHmSelfInstalls === 'function' ||
      (!injectsConfigIo(rawServices) &&
        (opts.pathCheck === true || (stdin === process.stdin && stdout === process.stdout)));
    if (runPathCheck && stdin.isTTY && stdout.isTTY && !isCi && env.HM_NO_PATH_CHECK !== '1') {
      // The modal binds letter keys, so it waits until the user is not typing a filter or in another modal.
      const openWhenIdle = (found) => {
        if (this.exited) return;
        if (state.filtering || getTopActiveModal(state)) setTimeout(openWhenIdle, 500, found).unref?.();
        else bindings.actions.openPathShadowModal(found);
      };
      Promise.resolve()
        .then(() => checkHmSelfInstalls({ env }))
        .then((found) => {
          if (found) openWhenIdle(found);
        })
        .catch(() => {}); // advisory only
    }

    // Prewarm the Windows cache coordination parent off the main input thread after Frame 1 (#1092).
    if (IS_WIN && !injectsConfigIo(rawServices)) {
      prepareCoordParentAsync(true, { unref: true }).catch(() => {
        /* Advisory warmup never interrupts the interactive TUI. */
      });
    }

    // Load the backup helper right after frame 1; keys wait for it, so every edit is snapshotted.
    const preloading = preloadAutoBackup?.();
    if (typeof preloading?.then === 'function') {
      input.backupHelperLoading = preloading.finally(() => {
        input.backupHelperLoading = null;
      });
    }

    // Change-detected backup (#259): after frame 1, off the startup path, only in a real session.
    const autoBackupSvc =
      typeof rawServices.runAutoBackup === 'function'
        ? rawServices.runAutoBackup
        : !injectsConfigIo(rawServices) &&
            (opts.autoBackup === true ||
              (stdin === process.stdin && stdout === process.stdout && !opts.skipInitialRefresh))
          ? DEFAULT_TUI_SERVICES.runAutoBackup
          : null;
    if (autoBackupSvc) {
      const reportFailure = (error) => {
        if (this.exited) return;
        notices.setNotice('warn', error);
        recordTuiActivity(
          { action: 'backup', targets: [], outcome: 'failed', summary: 'Automatic backup', error },
          { config: state.config }
        );
        screen.render();
      };
      let lastFailure = null;
      // Re-check for as long as the session runs; each attempt is a no-op during the cooldown.
      const scheduleAutoBackup = (delayMs) => {
        if (this.exited) return;
        this.autoBackupTimer = setTimeout(async () => {
          let error = null;
          try {
            const run = Promise.resolve(autoBackupSvc({ signal: this.autoBackupAbort.signal }));
            this.autoBackupInFlight = run.catch(() => {});
            const res = await run;
            error = res?.status === 'error' ? `Automatic backup failed: ${res.error}` : res?.warning || null;
          } catch (err) {
            error = `Automatic backup failed: ${err?.message || String(err)}`;
          } finally {
            this.autoBackupInFlight = null;
          }
          if (error && error !== lastFailure) reportFailure(error);
          lastFailure = error;
          scheduleAutoBackup(opts.autoBackupRecheckMs ?? 15 * 60_000);
        }, delayMs);
        this.autoBackupTimer.unref?.();
      };
      scheduleAutoBackup(opts.autoBackupDelayMs ?? 1500);
    }
  };
}

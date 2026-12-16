import path from 'node:path';
import { IS_WIN } from '../../platform.js';
import { lstatSafe, realpathSafe } from '../../fs-safe.js';
import { formatSafeAgentName } from '../actions.js';
import { getPasteShortcutLabel } from '../troubleshoot.js';
import { createTroubleshootReturnController, prepareTroubleshootSessionLaunch } from '../troubleshoot-return.js';
import { shouldUseSplitHandoff } from '../../mux/index.js';
import { cachedHandoffModule, loadDoctorWorkerModule, loadHandoffModule } from '../default-services.js';
import { buildTerminalRestoreSequence } from '../render.js';
import { getUiGlyphs } from '../../ansi.js';

export class HandoffController {
  /** @param {import('../session.js').TuiSession} session */
  constructor(session) {
    this.session = session;
    this.tuiSuspended = false;
    this.handoffPending = false;
    this.handoffGen = 0;
    this.handoffAbortController = null;
    this.activeHandoff = null;
    this.savedHandoffTermios = null;
    const computeLiveHarnessProbe = () => {
      const harnesses = Array.isArray(session.state.harnesses) ? session.state.harnesses : [];
      const isOffline =
        typeof session.state.sessionUiOverrides?.offlineMode === 'boolean'
          ? session.state.sessionUiOverrides.offlineMode
          : session.state.config?.offlineMode === true;
      return !isOffline && !harnesses.some((h) => h?.needsLiveProbe === true);
    };
    const isAccessibleWorkspaceDir = (dirPath) => {
      if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
      const st = lstatSafe(dirPath);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
      return Boolean(realpathSafe(dirPath));
    };
    const defaultRunTargetedRecheck = async (filter, targetSession) => {
      if (session.lifecycle.exited || filter?.explicitCwdUsed === true) return null;
      const scope = targetSession?.triggerScope === 'workspace' ? 'workspace' : 'host';
      const rawTargetCwd = scope === 'workspace' ? (targetSession?.originCwd || null) : null;
      const targetCwd = rawTargetCwd && isAccessibleWorkspaceDir(rawTargetCwd) ? rawTargetCwd : null;
      await session.refresh.refreshAll(false, { scope: 'local', suppressRefreshNotice: true });
      if (
        session.lifecycle.exited ||
        !session.inventory.doctorFsReady ||
        session.state.inventoryStale === true ||
        !Array.isArray(session.state.harnesses)
      ) {
        return null;
      }
      const liveHarnessProbe = computeLiveHarnessProbe();
      if (scope === 'workspace' && !targetCwd) {
        return {
          items: [],
          targetCwd: null,
          alreadyRefreshedTui: true,
          detectors: { desktop: false, nodeRuntime: false, liveProbes: false, liveHarnessProbe, workspace: false },
        };
      }
      if (
        scope === 'workspace' &&
        targetCwd &&
        path.resolve(targetCwd) === path.resolve(process.cwd()) &&
        Array.isArray(session.state.doctorDiagnostics?.items)
      ) {
        return {
          ...session.state.doctorDiagnostics,
          targetCwd,
          alreadyRefreshedTui: true,
          detectors: {
            desktop: Boolean(session.state.detectDesktopApps && session.state.desktopInfo),
            nodeRuntime: Boolean(session.state.doctorDiagnostics?.nodeRuntime),
            liveProbes: false,
            liveHarnessProbe,
            workspace: true,
          },
        };
      }
      const recheckCtrl = new AbortController();
      session.lifecycle.exitAbortControllers?.add(recheckCtrl);
      try {
        const scopedEcosystem = await Promise.resolve(
          session.runEcosystemScan({ cwd: targetCwd, skipCacheWrite: true, signal: recheckCtrl.signal })
        );
        if (session.lifecycle.exited || recheckCtrl.signal.aborted || !scopedEcosystem || typeof scopedEcosystem !== 'object') {
          return null;
        }
        const doctorOpts = {
          harnesses: session.state.harnesses,
          artifacts: session.state.artifacts,
          ecosystem: scopedEcosystem,
          desktopInfo: session.state.desktopInfo,
          detectDesktopApps: session.state.detectDesktopApps,
          keepLatestOldBackup: session.state.config?.keepLatestOldBackup !== false,
          nodeRuntime: session.state.doctorDiagnostics?.nodeRuntime || null,
          cwd: targetCwd,
          signal: recheckCtrl.signal,
        };
        const scopedDiag = session.hasCustomDoctorService
          ? await Promise.resolve(session.services.runDoctorDiagnostics(doctorOpts))
          : await (await loadDoctorWorkerModule()).runDoctorDiagnosticsAsync(doctorOpts);
        if (session.lifecycle.exited || recheckCtrl.signal.aborted || !scopedDiag || !Array.isArray(scopedDiag.items)) {
          return null;
        }
        return {
          ...scopedDiag,
          targetCwd,
          alreadyRefreshedTui: true,
          detectors: {
            desktop: Boolean(session.state.detectDesktopApps && session.state.desktopInfo),
            nodeRuntime: Boolean(scopedDiag?.nodeRuntime),
            liveProbes: false,
            liveHarnessProbe,
            workspace: Boolean(targetCwd),
          },
        };
      } finally {
        session.lifecycle.exitAbortControllers?.delete(recheckCtrl);
      }
    };
    this.troubleshootReturn = createTroubleshootReturnController({
      state: session.state,
      setNotice: (...args) => session.notices.setNotice(...args),
      render: (...args) => session.screen.render(...args),
      openBugReportModal: (...args) => session.reports.openBugReportModal(...args),
      refreshDoctor: async () => {
        await session.refresh.refreshAll(false, { scope: 'local', suppressRefreshNotice: true });
        const liveHarnessProbe = computeLiveHarnessProbe();
        return !session.lifecycle.exited &&
          session.inventory.doctorFsReady &&
          Array.isArray(session.state.doctorDiagnostics?.items)
          ? {
              ...session.state.doctorDiagnostics,
              targetCwd: process.cwd(),
              detectors: {
                desktop: Boolean(session.state.detectDesktopApps && session.state.desktopInfo),
                nodeRuntime: Boolean(session.state.doctorDiagnostics?.nodeRuntime),
                liveProbes: false,
                liveHarnessProbe,
                workspace: true,
              },
            }
          : null;
      },
      runTargetedRecheck:
        typeof session.rawServices.runTargetedRecheck === 'function'
          ? session.rawServices.runTargetedRecheck
          : defaultRunTargetedRecheck,
      isExited: () => session.lifecycle.exited,
      ...(typeof session.rawServices.troubleshootPollMs === 'number'
        ? { pollIntervalMs: session.rawServices.troubleshootPollMs }
        : {}),
      ...(typeof session.rawServices.fieldFixConfigDir === 'string'
        ? { configDir: session.rawServices.fieldFixConfigDir }
        : {}),
    });
  }

  restoreSavedPosixTermios = () => {
    const { stdin } = this.session;
    const { restorePosixTermios } = this.session.services;
    if (IS_WIN || !stdin.isTTY) return;
    if (this.savedHandoffTermios === null) return;
    const mode = this.savedHandoffTermios || 'sane';
    this.savedHandoffTermios = null;
    restorePosixTermios(mode, { isTTY: Boolean(stdin.isTTY) });
  };

  suspendScreen() {
    const { screen, stdin, stdout } = this.session;
    const { capturePosixTermios } = this.session.services;
    this.tuiSuspended = true;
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
    // Capture cooked POSIX termios before handoff as belt-and-suspenders alongside supervisor tcsetattr
    if (!IS_WIN && stdin.isTTY && stdin === process.stdin) {
      this.savedHandoffTermios = capturePosixTermios({ isTTY: true, isProcessStdin: true });
    }
    stdout.write(
      buildTerminalRestoreSequence({
        oscTitleEnabled: screen.oscTitleEnabled,
        oscProgressEnabled: screen.oscProgressEnabled,
      })
    );
  }

  async tryOpenSplitHandoff({
    agent,
    launchPlan,
    session,
    myHandoffGen,
    probeCtrl,
    releasePending,
    safeAgentName,
    copied,
    pasteAction,
  }) {
    const { lifecycle, env, notices, screen } = this.session;
    const { detectActiveMux: detectActiveMuxService, openSplitHandoff: openSplitHandoffService } =
      this.session.services;
    try {
      const mux = await detectActiveMuxService({ env, includeFallback: false, signal: probeCtrl.signal });
      if (lifecycle.exited || !this.handoffPending || this.handoffGen !== myHandoffGen || probeCtrl.signal.aborted) {
        releasePending();
        return true;
      }
      // Split only with session-env evidence that the mux contains this `hm`, and never for a
      // cmd-batch agent (full-screen handoff does verbatim quoting) or Windows herdr (cannot safely
      // forward troubleshooting session env markers or quoted initial prompts to unknown pane shells).
      if (shouldUseSplitHandoff(mux, agent) && !(IS_WIN && mux?.backend === 'herdr')) {
        const splitArgs = launchPlan.buildArgs(mux?.backend || null);
        const splitRes = await openSplitHandoffService(agent.cmd, splitArgs, {
          env: launchPlan.buildSplitEnv(env),
          paneEnv: launchPlan.splitPaneEnv,
          mux,
          cwd: session.sessionDir,
          signal: probeCtrl.signal,
        });
        if (lifecycle.exited || !this.handoffPending || this.handoffGen !== myHandoffGen || probeCtrl.signal.aborted) {
          releasePending();
          return true;
        }
        if (splitRes?.ok) {
          releasePending();
          this.troubleshootReturn.watchSplitSession(session);
          notices.setNotice(
            'ok',
            copied
              ? `Opened ${safeAgentName} in ${splitRes.backend} right split — press ${pasteAction} to paste redacted bundle`
              : `Opened ${safeAgentName} in ${splitRes.backend} right split`
          );
          screen.render();
          return true;
        }
      }
    } catch {
      /* A failed mux probe falls back to the full-screen handoff. */
    }
    return false;
  }

  resumeAfterFullscreenHandoff(handoffRelinquishedTty) {
    const { lifecycle, screen, stdin, stdout } = this.session;
    const { isPosixForegroundTty } = this.session.services;
    const stillBackgrounded =
      !lifecycle.exited &&
      !IS_WIN &&
      Boolean(stdin.isTTY) &&
      (handoffRelinquishedTty ||
        !isPosixForegroundTty({
          isTTY: Boolean(stdin.isTTY),
          isProcessStdin: stdin === process.stdin,
          failClosed: true,
        }));
    if (stillBackgrounded) {
      this.savedHandoffTermios = null;
      lifecycle.triggerExit(1, { skipTty: true });
      return;
    }
    this.tuiSuspended = false;
    this.restoreSavedPosixTermios();
    if (!lifecycle.exited) {
      screen.lastOscTitle = '';
      screen.lastOscProgress = '';
      lifecycle.enterAltScreen();
      stdout.on?.('resize', screen.onResize);
      try {
        if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
      } catch {
        /* A detached terminal can reject mode changes during a handoff. */
      }
      try {
        stdin.resume?.();
      } catch {
        /* A closed input stream needs no further reads. */
      }
      screen.updateSpinnerLifecycle();
    }
  }

  launchTroubleshootingAgent = async (agent, bundle, shortPrompt, { copied = false, troubleshootContext = null } = {}) => {
    const {
      lifecycle,
      mutationGate,
      rawServices,
      notices,
      screen,
      needsLazyHandoff,
      stdout,
      stdin,
      state,
      remoteRequested,
    } = this.session;
    const { startInteractiveHandoff } = this.session.services;
    if (lifecycle.exited || this.tuiSuspended || this.handoffPending || !agent?.cmd) return;
    if (!mutationGate.authorize('launch an agent')) return;
    // Reserve handoff ownership BEFORE any async mux probe so overlapping triggers or TUI exit
    // during detection can never fall through into a post-exit full-screen spawn.
    this.handoffPending = true;
    const myHandoffGen = ++this.handoffGen;
    const probeCtrl = new AbortController();
    this.handoffAbortController = probeCtrl;

    const releasePending = () => {
      if (this.handoffAbortController === probeCtrl) {
        this.handoffAbortController = null;
      }
      if (this.handoffGen === myHandoffGen) {
        this.handoffPending = false;
      }
    };

    const safeAgentName = formatSafeAgentName(agent);
    const pasteKey = getPasteShortcutLabel(process.platform);
    const pasteAction =
      process.platform === 'darwin' || process.platform === 'win32' ? pasteKey : `${pasteKey} (or Ctrl+Shift+V)`;
    const rc = state.remoteControl;
    const remoteActive = Boolean(rc?.enabled || rc?.active);
    const remoteReadOnly = remoteActive
      ? rc.readonly === true || rc.allowMutations !== true
      : Boolean(remoteRequested);
    const launchPlan = prepareTroubleshootSessionLaunch({
      agent,
      bundle,
      shortPrompt,
      copied,
      troubleshootContext,
      state,
      env: this.session.env,
      remoteReadOnly,
      allowMutations: !remoteReadOnly,
      ...(typeof rawServices.createTroubleshootSession === 'function'
        ? { createSession: rawServices.createTroubleshootSession }
        : {}),
    });
    const session = launchPlan.session;
    if (!session) {
      releasePending();
      notices.setNotice(
        'error',
        `Troubleshooting handoff aborted: ${launchPlan.sessionError || 'unable to create isolated sandbox workspace'}${copied ? ' (bundle copied)' : ''}`
      );
      screen.render();
      return;
    }
    if (
      copied &&
      agent.usesClipboardOnly &&
      typeof launchPlan.clipboardBundle === 'string' &&
      launchPlan.clipboardBundle !== bundle &&
      typeof notices.copyTextToClipboardAsync === 'function'
    ) {
      const updatedCopied = await notices
        .copyTextToClipboardAsync(launchPlan.clipboardBundle, { signal: probeCtrl.signal })
        .catch(() => false);
      if (lifecycle.exited || !this.handoffPending || this.handoffGen !== myHandoffGen || probeCtrl.signal.aborted) {
        releasePending();
        return;
      }
      if (!updatedCopied) {
        releasePending();
        state.textModal = {
          title: 'Redacted Troubleshooting Bundle',
          lines: launchPlan.clipboardBundle.split('\n'),
          scrollOffset: 0,
        };
        notices.setNotice(
          'warn',
          'Clipboard unavailable for sandbox instructions — showing redacted bundle locally'
        );
        screen.render();
        return;
      }
    }
    const args = launchPlan.buildArgs(null);

    // Side-by-side Ask Agent split handoff when inside an active rex, tmux, or herdr session
    // (keeps Doctor findings visible beside the agent; falls back cleanly to full-screen handoff otherwise).
    const skipSplitForMockedFullscreen =
      typeof rawServices.startInteractiveHandoff === 'function' &&
      typeof rawServices.openSplitHandoff !== 'function' &&
      typeof rawServices.detectActiveMux !== 'function';
    if (!skipSplitForMockedFullscreen) {
      const handled = await this.tryOpenSplitHandoff({
        agent,
        launchPlan,
        session,
        myHandoffGen,
        probeCtrl,
        releasePending,
        safeAgentName,
        copied,
        pasteAction,
      });
      if (handled) return;
    }

    if (needsLazyHandoff && !cachedHandoffModule) {
      try {
        await loadHandoffModule();
      } catch {
        releasePending();
        return;
      }
    }

    // Re-verify ownership after async probe before suspending TUI or starting full-screen handoff
    if (lifecycle.exited || !this.handoffPending || this.handoffGen !== myHandoffGen || probeCtrl.signal.aborted) {
      releasePending();
      return;
    }

    releasePending();
    this.suspendScreen();
    const { dash } = getUiGlyphs();
    stdout.write(
      `\n[hm] Launching ${safeAgentName} for troubleshooting...\n` +
        (copied
          ? `[hm] Redacted diagnostic bundle copied to clipboard ${dash} review and press ${pasteAction} inside ${safeAgentName} to paste it.\n` +
            `[hm] Exit ${safeAgentName} to return to hm.\n\n`
          : `[hm] Clipboard unavailable ${dash} short prompt passed directly. Exit ${safeAgentName} to return to hm.\n\n`)
    );

    let spawnRes = null;
    try {
      const handoff = startInteractiveHandoff(agent, args, {
        isTTY: Boolean(stdin.isTTY),
        isProcessStdin: stdin === process.stdin,
        cwd: session.sessionDir,
        env: launchPlan.buildFullscreenEnv(process.env),
      });
      this.activeHandoff = handoff;
      spawnRes = await handoff.promise;
    } catch (err) {
      spawnRes = { error: err, status: null, signal: null };
    } finally {
      const handoffRelinquishedTty = Boolean(this.activeHandoff?.isTtyRelinquished?.());
      if (this.activeHandoff?.isActive?.()) {
        try {
          this.activeHandoff.terminate();
        } catch {
          /* The child can exit before termination. */
        }
      }
      this.activeHandoff = null;
      this.resumeAfterFullscreenHandoff(handoffRelinquishedTty);
    }

    if (!lifecycle.exited) {
      if (spawnRes?.error) {
        notices.setNotice('error', `Failed to launch ${safeAgentName}: ${spawnRes.error.message}`);
      } else if (spawnRes?.signal) {
        notices.setNotice('warn', `${safeAgentName} terminated by signal ${spawnRes.signal}`);
      } else if (typeof spawnRes?.status === 'number' && spawnRes.status !== 0) {
        notices.setNotice('warn', `${safeAgentName} exited with code ${spawnRes.status}`);
      } else {
        notices.setNotice(
          'info',
          copied
            ? `Returned from ${safeAgentName} (redacted output remains on clipboard)`
            : `Returned from ${safeAgentName}`
        );
      }
      await this.troubleshootReturn.drainNow(session);
      screen.render({ fullRedraw: true });
    }
  };
}

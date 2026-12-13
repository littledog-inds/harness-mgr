import { IS_WIN } from '../../platform.js';
import { formatSafeAgentName } from '../actions.js';
import { getPasteShortcutLabel, buildSafeHandoffEnv } from '../troubleshoot.js';
import { shouldUseSplitHandoff } from '../../mux/index.js';
import { cachedHandoffModule, loadHandoffModule } from '../default-services.js';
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
    const { notices, screen, stdin, stdout } = this.session;
    const { capturePosixTermios } = this.session.services;
    this.tuiSuspended = true;
    notices.clearToastTimer();
    screen.streamRepaint.cancel();
    if (screen.spinTimer) {
      clearInterval(screen.spinTimer);
      screen.spinTimer = null;
    }
    stdout.off?.('resize', screen.onResize);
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

  launchTroubleshootingAgent = async (agent, bundle, shortPrompt, { copied = false } = {}) => {
    const { lifecycle, mutationGate, rawServices, env, notices, screen, needsLazyHandoff, stdout, stdin } =
      this.session;
    const {
      detectActiveMux: detectActiveMuxService,
      openSplitHandoff: openSplitHandoffService,
      startInteractiveHandoff,
      isPosixForegroundTty,
    } = this.session.services;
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
    const args = typeof agent.argsBuilder === 'function' ? agent.argsBuilder(shortPrompt) : [];

    // Side-by-side Ask Agent split handoff when inside an active rex, tmux, or herdr session
    // (keeps Doctor findings visible beside the agent; falls back cleanly to full-screen handoff otherwise).
    const skipSplitForMockedFullscreen =
      typeof rawServices.startInteractiveHandoff === 'function' &&
      typeof rawServices.openSplitHandoff !== 'function' &&
      typeof rawServices.detectActiveMux !== 'function';
    if (!skipSplitForMockedFullscreen) {
      try {
        const mux = await detectActiveMuxService({ env, includeFallback: false, signal: probeCtrl.signal });
        if (lifecycle.exited || !this.handoffPending || this.handoffGen !== myHandoffGen || probeCtrl.signal.aborted) {
          releasePending();
          return;
        }
        // Split only with session-env evidence that the mux contains this `hm`, and never for a
        // cmd-batch agent (the full-screen handoff does its verbatim quoting).
        if (shouldUseSplitHandoff(mux, agent)) {
          const splitArgs = [...(Array.isArray(agent.prefixArgs) ? agent.prefixArgs : []), ...args];
          const splitRes = await openSplitHandoffService(agent.cmd, splitArgs, {
            env: buildSafeHandoffEnv(env),
            mux,
            cwd: process.cwd(),
            signal: probeCtrl.signal,
          });
          if (
            lifecycle.exited ||
            !this.handoffPending ||
            this.handoffGen !== myHandoffGen ||
            probeCtrl.signal.aborted
          ) {
            releasePending();
            return;
          }
          if (splitRes?.ok) {
            releasePending();
            notices.setNotice(
              'ok',
              copied
                ? `Opened ${safeAgentName} in ${splitRes.backend} right split — press ${pasteAction} to paste redacted bundle`
                : `Opened ${safeAgentName} in ${splitRes.backend} right split`
            );
            screen.render();
            return;
          }
        }
      } catch {
        /* A failed mux probe falls back to the full-screen handoff. */
      }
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
        env: buildSafeHandoffEnv(process.env),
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
      } else {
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
      screen.render({ fullRedraw: true });
    }
  };
}

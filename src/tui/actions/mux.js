// TUI action controller: mux

import { sanitizeText } from '../../ansi.js';
import { joinProcessesWithMuxPanes, resolvePreservedMuxPaneIndex } from '../../mux/index.js';

// cli/launch.js pulls in cli/shared.js; load it on the first launch so TUI startup stays lean (#269).
let launchModulePromise = null;
async function preflightHarnessBinary(...args) {
  if (!launchModulePromise) launchModulePromise = import('../../cli/launch.js');
  const mod = await launchModulePromise;
  return mod.preflightHarnessBinary(...args);
}

/**
 * Multiplexer pane refresh/focus/peek and harness launch.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createMuxActions(ctx) {
  const { state, runtime, services, core } = ctx;
  const { detectActiveMux, launchInMux, listLiveMuxPanes, focusMuxPane, peekMuxPane, launchDesktopApp } = services;
  const { env = process.env, setNotice, render } = core;

  // `state.muxRefreshGen` is ONE monotonic generation for every pane refresh (the background
  // refresh when the modal opens, the manual `r` refresh, and the full-refresh process scan),
  // so a slow older response never replaces a newer list.
  async function refreshLiveMuxPanes() {
    if (typeof listLiveMuxPanes !== 'function') return [];
    const refreshGen = (state.muxRefreshGen = (Number(state.muxRefreshGen) || 0) + 1);
    try {
      const muxRes = await listLiveMuxPanes({ env });
      if (runtime.exited) return [];
      if (refreshGen !== state.muxRefreshGen) return Array.isArray(state.muxPanes) ? state.muxPanes : [];
      const joined = joinProcessesWithMuxPanes(state.processInfo, muxRes?.panes || [], {
        harnesses: state.harnesses,
      });
      const prevPanes = Array.isArray(state.muxPanes) ? state.muxPanes : [];
      state.muxPanes = joined.matchedPanes;
      state.psSelectedPane = resolvePreservedMuxPaneIndex(prevPanes, state.psSelectedPane, state.muxPanes);
      render();
      return state.muxPanes;
    } catch {
      return [];
    }
  }

  async function focusSelectedMuxPane() {
    const panes = Array.isArray(state.muxPanes) ? state.muxPanes : [];
    if (panes.length === 0) {
      state.statusMessage = 'No live mux agent panes detected';
      render();
      return { ok: false };
    }
    const idx = Math.max(0, Math.min(Math.floor(Number(state.psSelectedPane) || 0), panes.length - 1));
    const pane = panes[idx];
    if (!pane || typeof focusMuxPane !== 'function') return { ok: false };
    try {
      const res = await focusMuxPane(pane.backend, pane.paneId, pane.sessionId ? { env, sessionId: pane.sessionId } : { env });
      if (res?.ok) {
        setNotice('ok', `Focused ${pane.backend} pane ${sanitizeText(pane.label || pane.paneId)}`);
      } else {
        setNotice('error', `Focus failed (${pane.backend} ${sanitizeText(pane.label || pane.paneId)}): ${res?.error || 'unknown error'}`);
      }
      render();
      return res;
    } catch (err) {
      setNotice('error', `Focus failed: ${err?.message || String(err)}`);
      render();
      return { ok: false, error: err?.message || String(err) };
    }
  }

  let peekReqId = 0;

  async function peekSelectedMuxPane() {
    const panes = Array.isArray(state.muxPanes) ? state.muxPanes : [];
    if (panes.length === 0) {
      state.statusMessage = 'No live mux agent panes to peek';
      render();
      return { ok: false };
    }
    const idx = Math.max(0, Math.min(Math.floor(Number(state.psSelectedPane) || 0), panes.length - 1));
    const pane = panes[idx];
    if (!pane || typeof peekMuxPane !== 'function') return { ok: false };
    // Token for this request: a later peek, a closed Processes modal, or a moved selection
    // makes the result stale, and a stale result must never open (or replace) a modal.
    const reqId = ++peekReqId;
    const hadPsModal = Boolean(state.psModal);
    // `psModalGen` changes each time Processes opens: a close and reopen on the same pane is a
    // new modal instance, and a peek from the prior instance must not open on it.
    const psModalGen = Number(state.psModalGen) || 0;
    const isStale = () => {
      if (runtime.exited || reqId !== peekReqId) return true;
      if ((Number(state.psModalGen) || 0) !== psModalGen) return true;
      if (Boolean(state.psModal) !== hadPsModal || state.textModal) return true;
      const curPanes = Array.isArray(state.muxPanes) ? state.muxPanes : [];
      const cur = curPanes[Math.max(0, Math.min(Math.floor(Number(state.psSelectedPane) || 0), curPanes.length - 1))];
      return !cur || cur.backend !== pane.backend || cur.paneId !== pane.paneId;
    };
    try {
      const res = await peekMuxPane(pane.backend, pane.paneId, pane.sessionId ? { env, lines: 80, sessionId: pane.sessionId } : { env, lines: 80 });
      if (isStale()) return { ...res, stale: true };
      if (!res?.ok) {
        setNotice('error', `Peek failed (${pane.backend} ${sanitizeText(pane.label || pane.paneId)}): ${res?.error || 'unknown error'}`);
        render();
        return res;
      }
      const cleanLines = String(res.text || '').split('\n');
      const wasPsModal = Boolean(state.psModal);
      // Suspend processes modal so `getTopActiveModal(state)` renders the peek modal on top immediately
      if (wasPsModal) {
        state.psModal = false;
      }
      state.textModal = {
        title: `Peek (redacted): ${sanitizeText(pane.backend)} ${sanitizeText(pane.label || pane.paneId)}`,
        lines: cleanLines.some((l) => l.trim()) ? cleanLines : ['(pane output is empty)'],
        scrollOffset: Math.max(0, cleanLines.length - 20),
        restorePsModal: wasPsModal,
      };
      render();
      return res;
    } catch (err) {
      if (isStale()) return { ok: false, stale: true, error: err?.message || String(err) };
      setNotice('error', `Peek failed: ${err?.message || String(err)}`);
      render();
      return { ok: false, error: err?.message || String(err) };
    }
  }

  let launchPending = false;

  async function launchHarnessItem(item) {
    if (!item) return { ok: false };
    if (runtime.exited) return { ok: false };
    // A row hydrated from the inventory cache (#260) is display data: its `activePath` comes from a file
    // on disk, so it must never choose the executable hm starts. Launch only after the live scan lands.
    if (item.fromInventoryCache) {
      setNotice('info', `Still scanning — launch ${sanitizeText(item.name || item.id || 'this item')} after the refresh finishes`);
      render();
      return { ok: false, pendingScan: true };
    }
    if (item.itemKind === 'app') {
      if (item.launchAction && typeof launchDesktopApp === 'function') {
        const res = launchDesktopApp(item);
        if (res.ok) setNotice('ok', `Launched ${item.name}`);
        else setNotice('error', `Launch failed (${item.name}): ${res.error}`);
        render();
        return res;
      }
      state.statusMessage = `${item.name} has no launchable desktop app`;
      render();
      return { ok: false };
    }

    const isCliHarness =
      !item.itemKind || item.itemKind === 'cli' || item.itemKind === 'harness' || item.itemKind === 'tui';
    if (!isCliHarness) {
      const linkedApp = state.detectDesktopApps ? item.desktopApp : null;
      if (linkedApp?.launchAction && typeof launchDesktopApp === 'function') {
        const res = launchDesktopApp(linkedApp);
        if (res.ok) setNotice('ok', `Launched ${linkedApp.name}`);
        else setNotice('error', `Launch failed (${linkedApp.name}): ${res.error}`);
        render();
        return res;
      }
      state.statusMessage = `${item.name} cannot be launched directly`;
      render();
      return { ok: false };
    }

    // One launch at a time: a repeated `l` press while a mux probe is in flight must not
    // start a second pane, and TUI exit during the probe must abort it.
    if (launchPending) return { ok: false, pending: true };
    launchPending = true;
    const launchCtrl = new AbortController();
    const releaseExitAbort =
      typeof runtime.trackExitAbort === 'function' ? runtime.trackExitAbort(launchCtrl) : () => {};
    const isCancelled = () => runtime.exited || launchCtrl.signal.aborted;

    try {
      // Same pre-flight as `hm launch`: checkout exclusion plus Windows npm shim target containment.
      // The scanner's `activePath` is checked first, never used unchecked.
      const processCwd = process.cwd();
      const preflightOpts = { env, cwd: processCwd, processCwd, signal: launchCtrl.signal };
      const hasActivePath = typeof item.activePath === 'string' && item.activePath.trim();
      let preflight = null;
      if (item.installed && hasActivePath) {
        preflight = await preflightHarnessBinary(
          { ...item, commands: [] },
          { ...preflightOpts, config: {}, scanHostHarnesses: async () => ({ harnesses: [item] }) }
        );
      }
      if (item.installed && !preflight?.ok && !isCancelled()) {
        const fallback = await preflightHarnessBinary(item, { ...preflightOpts, skipHostScan: true });
        if (fallback.ok || !preflight?.reason) preflight = fallback;
      }
      if (isCancelled()) return { ok: false, aborted: true };

      const launchCmd = preflight?.ok ? preflight.launchCmd || preflight.binary : null;
      const launchLinkedApp = () => {
        const linkedApp = state.detectDesktopApps ? item.desktopApp : null;
        if (!linkedApp?.launchAction || typeof launchDesktopApp !== 'function') return null;
        const res = launchDesktopApp(linkedApp);
        if (res.ok) setNotice('ok', `Launched ${linkedApp.name}`);
        else setNotice('error', `Launch failed (${linkedApp.name}): ${res.error}`);
        render();
        return res;
      };
      if (!item.installed || !launchCmd) {
        // No launchable CLI binary: the linked desktop app is still a valid `l` target
        const appRes = launchLinkedApp();
        if (appRes) return appRes;
        setNotice(
          'error',
          item.installed && preflight?.reason && !/missing from PATH/.test(preflight.reason)
            ? `Cannot launch ${item.name}: ${sanitizeText(preflight.reason)}`
            : `Cannot launch ${item.name}: binary missing from PATH (run hm doctor ${item.id})`
        );
        render();
        return { ok: false };
      }
      const launchArgs = Array.isArray(preflight.launchPrefixArgs) ? preflight.launchPrefixArgs : [];

      const mux =
        typeof detectActiveMux === 'function'
          ? await detectActiveMux({ env, includeFallback: true, cwd: processCwd, processCwd, signal: launchCtrl.signal })
          : null;
      if (isCancelled()) return { ok: false, aborted: true };
      // Split only when the multiplexer contains this TUI; a server in another terminal does not count
      if (mux?.active && mux.inSessionEnv && typeof launchInMux === 'function') {
        const res = await launchInMux(launchCmd, launchArgs, {
          mode: 'split',
          cwd: processCwd,
          processCwd,
          mux,
          env,
          signal: launchCtrl.signal,
        });
        if (isCancelled()) return res;
        if (res?.ok) {
          setNotice('ok', `Launched ${item.name} in ${res.backend} split`);
        } else {
          setNotice('error', `Mux launch failed (${item.name}): ${res?.error || 'unknown error'}`);
        }
        render();
        return res;
      }

      const appRes = launchLinkedApp();
      if (appRes) return appRes;

      state.statusMessage = `No active mux detected — run \`hm launch ${item.id}\` in your shell`;
      render();
      return { ok: false };
    } finally {
      releaseExitAbort();
      launchPending = false;
    }
  }

  return {
    refreshLiveMuxPanes,
    focusSelectedMuxPane,
    peekSelectedMuxPane,
    launchHarnessItem,
  };
}

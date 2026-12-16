import { recordTuiActivity } from './actions.js';
import { readRemoteControlConfig } from '../remote/policy.js';
import { PassThrough } from 'node:stream';
import { filterPaletteItems, buildCommandPaletteItems } from './palette.js';
import { getVisibleTabs } from './state.js';
import { runWithInputSource } from '../remote/capability.js';

export class RemoteController {
  /** @param {import('./session.js').TuiSession} session */
  constructor(session) {
    this.session = session;
    this.remoteInput = null;
    this.remoteServer = null;
    this.remoteConfigWatch = null;
  }

  /** Close the remote server at once. A headless session has no other way in, so it exits too. */
  stopRemoteControl = (message) => {
    const { lifecycle, passedRemoteOpts, notices, screen } = this.session;
    clearInterval(this.remoteConfigWatch);
    if (!this.remoteServer) return;
    this.closeRemoteServer(message);
    if (lifecycle.exited) return;
    if (passedRemoteOpts?.headless) {
      setImmediate(() => lifecycle.triggerExit(0));
      return;
    }
    notices.setNotice('warn', message);
    screen.render();
  };

  closeRemoteServer = (reason) => {
    const { state } = this.session;
    if (!this.remoteServer) return;
    try {
      this.remoteServer.close();
    } catch {
      /* Continue local teardown if the server already closed. */
    }
    this.remoteServer = null;
    state.remoteControl = null;
    this.recordRemoteLifecycle(`Remote control server stopped: ${reason}`);
  };

  recordRemoteLifecycle = (summary) => {
    const { state } = this.session;
    recordTuiActivity({ action: 'remote', targets: [], outcome: 'ok', summary }, { config: state.config });
  };

  openRemoteInfoModal = () => {
    const { notices, screen, state } = this.session;
    if (!this.remoteServer) {
      notices.setNotice('info', 'Remote control is not active (launch with `hm --remote-control`)');
      screen.render();
      return;
    }
    const info = this.remoteServer.getInfo();
    const lines = [
      `Mode:             ${info.mode}${info.readonly ? ' (read-only)' : ''}`,
      `Remote changes to this host: ${info.allowMutations ? 'allowed (--remote-allow-mutations)' : 'blocked'}`,
      `PID:              ${info.pid}`,
      `Environment GUID: ${info.environmentId || (info.environmentIdOptedOut ? '(opted out)' : '(not set)')}`,
      `OS / Runtime:     ${info.environment?.osFamily || info.environment?.platform || 'unknown'} · Node ${info.environment?.nodeVersion || process.version}`,
      ...(info.ipcEndpoint ? [`Local IPC:        ${info.ipcEndpoint}`] : []),
      ...(info.httpUrl ? [`Loopback URL:     ${info.httpUrl}`] : []),
      ...(Array.isArray(info.lanUrls) && info.lanUrls.length > 0
        ? [`LAN URL(s):       ${info.lanUrls.join(', ')}`]
        : []),
      '',
      'Connect locally:  hm remote info',
      ...(info.lanUrls?.length
        ? [
            `Connect over LAN: HM_REMOTE_TOKEN=<token> hm remote --url ${info.lanUrls[0]}${info.lanUrls[0].startsWith('http:') ? ' --allow-insecure-http' : ''} screen`,
          ]
        : info.httpUrl
          ? [`Connect via HTTP: HM_REMOTE_TOKEN=<token> hm remote --url ${info.httpUrl} screen`]
          : []),
      ...(this.remoteServer.sessionFile
        ? [`Session file:     ${this.remoteServer.sessionFile} (0600, contains token)`]
        : []),
    ];
    state.textModal = {
      title: 'Remote Control Connection Info',
      subtitle:
        'isLan' in info && info.isLan ? 'LAN HTTP(S) + Local IPC (authenticated)' : 'Local Debug Remote Control',
      lines,
      scrollOffset: 0,
    };
    screen.render();
  };

  start = async () => {
    const {
      remoteRequested,
      passedRemoteOpts,
      input,
      state,
      screen,
      bindings,
      lifecycle,
      handoff,
      escapeCodeTimeout,
      stdout,
      refresh,
      reports,
      mutationGate,
      envRemoteToken,
      remoteEnvSnapshot,
    } = this.session;
    const remoteOpts = remoteRequested ? { ...passedRemoteOpts, enabled: true } : null;

    if (remoteOpts?.enabled) {
      const startRevocation = readRemoteControlConfig().remoteControlRevocation;
      try {
        const { startRemoteControlServer } = await import('../remote/server.js');
        this.remoteInput = input.createInputChannel('remote', new PassThrough());
        this.remoteServer = await startRemoteControlServer(
          {
            state,
            getLastFrame: () => screen.lastRenderedFrame,
            getLastFrameModal: () => screen.lastRenderedModal,
            getLastHitMap: () => screen.lastHitMap,
            getDims: () => ({ cols: screen.lastCols, rows: screen.lastRows }),
            getFirstPaintMs: () => screen.firstPaintMs,
            getPaletteLength: () =>
              filterPaletteItems(
                buildCommandPaletteItems(state, bindings.actions.getCommandPaletteActions()),
                state.paletteModal?.query
              ).length,
            // Returns a reader for the delay until the first frame painted after this call (null: none yet).
            // With concurrent inputs one paint resolves every open probe; the soak sends one at a time.
            armPaintProbe: () => {
              const t0 = performance.now();
              let paintMs = null;
              const probe = () => {
                paintMs = Math.round((performance.now() - t0) * 100) / 100;
                screen.paintProbes.delete(probe);
              };
              screen.paintProbes.add(probe);
              return () => {
                screen.paintProbes.delete(probe);
                return paintMs;
              };
            },
            injectInput: async (seq) => {
              if (lifecycle.exited || handoff.tuiSuspended) return;
              // A bare Esc reaches the keypress handler only after the demuxer and readline timeouts
              // chain, so wait for the keypress itself: a fixed sleep loses that race on a loaded host.
              const stream = this.remoteInput.routed;
              let onKey;
              let fallback;
              const escapeHandled =
                seq === '\x1b' && stream
                  ? new Promise((resolve) => {
                      onKey = resolve;
                      stream.once('keypress', onKey);
                      fallback = setTimeout(resolve, escapeCodeTimeout + 2000);
                    })
                  : null;
              this.remoteInput.demuxer.feedRaw(seq);
              if (escapeHandled) {
                await escapeHandled;
                clearTimeout(fallback);
                stream.off('keypress', onKey);
              }
              await new Promise((r) => setTimeout(r, 25));
            },
            resize: (cols, rows) => {
              stdout.columns = cols;
              stdout.rows = rows;
              // Same path as a real SIGWINCH: the stream's `resize` listeners reflow and repaint.
              if (typeof stdout.emit === 'function') stdout.emit('resize');
              else screen.onResize();
            },
            render: screen.render,
            refreshAll: refresh.refreshAll,
            collectLiveDiagnostics: reports.collectLiveDiagnostics,
            selectItem: (idx) => {
              screen.setSelection(state.tab, idx);
              screen.render();
            },
            resetSelection: (tabId) => {
              screen.resetTabSelection(tabId);
              screen.render();
            },
            selectTab: (target) =>
              runWithInputSource('remote', () => {
                const visible = getVisibleTabs(state);
                const prevTabId = visible[state.tab]?.id || null;
                const raw = String(target).trim().toLowerCase();
                let idx = visible.findIndex((t) => t.id === raw);
                if (idx < 0 && /^\d+$/.test(raw)) {
                  const num = Number.parseInt(raw, 10) - 1;
                  if (num >= 0 && num < visible.length) idx = num;
                }
                if (idx < 0) return false;
                state.tab = idx;
                state.inspectorScroll = 0;
                screen.syncSelection(visible[idx].id);
                screen.recordTabVisit?.(visible[idx].id, prevTabId);
                screen.render();
                return true;
              }),
            getDenialCount: mutationGate.getDenialCount,
            getLastDenial: mutationGate.getLastDenial,
            openModal: (modalName) =>
              runWithInputSource('remote', () => {
                switch (modalName) {
                  case 'help':
                    state.showHelp = true;
                    state.helpScroll = 0;
                    screen.render();
                    return true;
                  case 'settings':
                    bindings.actions.openSettingsModal?.();
                    return true;
                  case 'theme':
                    bindings.actions.openThemeSelector?.();
                    return true;
                  case 'palette':
                    bindings.actions.openCommandPalette?.();
                    return true;
                  case 'notices':
                    bindings.actions.openNoticesModal?.();
                    return true;
                  case 'ps':
                    state.psModal = true;
                    state.psModalGen = (Number(state.psModalGen) || 0) + 1;
                    state.psScroll = 0;
                    screen.render();
                    return true;
                  case 'backup':
                    bindings.actions.openBackupsModal?.();
                    return true;
                  case 'compare':
                    bindings.actions.openCompareModal?.();
                    return true;
                  case 'bug-report':
                    reports.openBugReportForActiveContext({ includeDiagnostics: true });
                    return true;
                  case 'remote-info':
                    this.openRemoteInfoModal();
                    return true;
                  default:
                    return false;
                }
              }),
            exit: lifecycle.triggerExit,
          },
          {
            ...remoteOpts,
            token: remoteOpts.token !== undefined && remoteOpts.token !== null ? remoteOpts.token : envRemoteToken,
            env: remoteEnvSnapshot,
            onShutdown: (reason) =>
              this.stopRemoteControl(
                reason === 'revoked'
                  ? 'Remote control disabled'
                  : `Remote control closed (${reason === 'idle' ? 'idle timeout' : 'token expired'})`
              ),
          }
        );
        state.remoteControl = {
          enabled: true,
          mode: this.remoteServer.mode,
          readonly: this.remoteServer.readonly,
          allowMutations: this.remoteServer.allowMutations,
          isLan: this.remoteServer.isLan,
          ipcEndpoint: this.remoteServer.ipcEndpoint,
          httpUrl: this.remoteServer.httpUrl,
          lanUrls: this.remoteServer.lanUrls,
        };
        this.recordRemoteLifecycle(
          `Remote control server started (${this.remoteServer.mode}, ${this.remoteServer.readonly ? 'read-only' : this.remoteServer.allowMutations ? 'mutations allowed' : 'mutations blocked'})`
        );
        // `hm config remote-control off` in another shell must also stop this server.
        this.remoteConfigWatch = setInterval(() => {
          const now = readRemoteControlConfig();
          if (now.remoteControlEnabled === false || now.remoteControlRevocation !== startRevocation) {
            this.stopRemoteControl('Remote control disabled');
          }
        }, 2000);
        this.remoteConfigWatch.unref();
        screen.render();
      } catch (err) {
        lifecycle.exitAltScreen();
        throw err;
      }
    }
  };
}

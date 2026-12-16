// TUI action controller: modals

import { createCommandPaletteState } from '../palette.js';
import { buildTroubleshootingBundle } from '../troubleshoot.js';
import { formatRelativeAge } from '../../wsl.js';
import { getTabId, getTopActiveModal } from '../state.js';
import { getListForTab } from '../lists.js';
import { loadPersistedActivity } from './activity.js';

export function buildModalTroubleshootContext(m, appVersion, originCwd = process.cwd()) {
  return {
    trigger: 'run-modal',
    triggerScope: 'host',
    originCwd,
    title: m?.title || 'Command Output',
    commandLabel: m?.commandLabel || null,
    ok: m?.running ? undefined : m?.ok,
    cancelled: Boolean(m?.cancelled),
    exitCode: Number.isInteger(m?.exitCode) ? m.exitCode : null,
    signal: m?.signal || null,
    truncatedHead: Boolean(m?.truncatedHead),
    lines: Array.isArray(m?.lines) ? m.lines : [],
    appVersion,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
  };
}

export function buildTextModalTroubleshootContext(tm, appVersion, originCwd = process.cwd()) {
  return {
    trigger: 'text-modal',
    triggerScope: 'host',
    originCwd,
    title: tm?.title || 'Details',
    commandLabel: tm?.url || null,
    ok: typeof tm?.title === 'string' && tm.title.startsWith('Error') ? false : undefined,
    cancelled: false,
    exitCode: null,
    lines: Array.isArray(tm?.lines) ? tm.lines : [],
    appVersion,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
  };
}

/**
 * Modal bundles, text/detail popups, notices, sessions, release notes, and the command palette.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createModalActions(ctx) {
  const { state, runtime, services, core, actions } = ctx;
  const { fetchReleaseNotes, scanRecentSessions, openSessionInTerminal } = services;
  const {
    env = process.env,
    releaseNotesTracker,
    setNotice,
    copyTextToClipboard,
    beginBusy,
    endBusy,
    getActiveItem,
    render,
    refreshAll,
    refreshDiscoverCatalog,
  } = core;

  function buildModalBundle(m) {
    return buildTroubleshootingBundle({
      title: m?.title || 'Command Output',
      commandLabel: m?.commandLabel || null,
      ok: m?.running ? undefined : m?.ok,
      cancelled: Boolean(m?.cancelled),
      exitCode: Number.isInteger(m?.exitCode) ? m.exitCode : null,
      signal: m?.signal || null,
      truncatedHead: Boolean(m?.truncatedHead),
      lines: m?.lines || [],
      appVersion: state.appVersion,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
    });
  }

  function buildTextModalBundle(tm) {
    return buildTroubleshootingBundle({
      title: tm?.title || 'Details',
      commandLabel: tm?.url || null,
      ok: typeof tm?.title === 'string' && tm.title.startsWith('Error') ? false : undefined,
      cancelled: false,
      exitCode: null,
      lines: tm?.lines || [],
      appVersion: state.appVersion,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
    });
  }

  async function openReleaseNotesModal(harness) {
    if (!harness) return;
    const reqId = releaseNotesTracker.next();
    runtime.pendingReleaseNotesReqId = reqId;
    beginBusy(`Fetching release notes for ${harness.name}…`);
    render();
    try {
      const notes = await fetchReleaseNotes(harness, { env });
      if (!releaseNotesTracker.isCurrent(reqId) || runtime.pendingReleaseNotesReqId !== reqId) return;
      const headerLines = [
        `Source:    ${notes.source}`,
        `Version:   ${notes.version}${notes.publishedAt ? `  (published ${notes.publishedAt})` : ''}`,
        notes.url ? `URL:       ${notes.url}` : '',
        '',
      ].filter((l, i) => l !== '' || i === 3);
      state.textModal = {
        title: `Release Notes · ${harness.name}`,
        subtitle: notes.version || '',
        url: notes.url || null,
        scrollOffset: 0,
        lines: [...headerLines, ...String(notes.body || '').split(/\r?\n/)],
      };
    } catch (err) {
      if (releaseNotesTracker.isCurrent(reqId) && runtime.pendingReleaseNotesReqId === reqId) {
        setNotice('error', `Failed to fetch release notes for ${harness.name}: ${err?.message || err}`);
      }
    } finally {
      if (runtime.pendingReleaseNotesReqId === reqId) runtime.pendingReleaseNotesReqId = 0;
      endBusy(releaseNotesTracker.isCurrent(reqId));
      render();
    }
  }

  async function openSessionsMenu(harness) {
    const prevTopModal = getTopActiveModal(state);
    const sessions = await scanRecentSessions(9, harness?.id || null);
    if (runtime.exited || getTopActiveModal(state) !== prevTopModal) return;
    if (!Array.isArray(sessions) || sessions.length === 0) {
      state.statusMessage = `No recent local sessions found for ${harness?.name || 'harnesses'}`;
      render();
      return;
    }
    state.actionMenu = {
      title: `Recent Sessions · ${harness?.name || 'All'}`,
      subtitle: 'Select a session to resume in a new terminal tab',
      selected: 0,
      actions: sessions.map((s) => ({
        label: s.title,
        hint: `${formatRelativeAge(s.mtimeMs)} · ${s.resumeLabel.slice(0, 26)}`,
        run: async () => {
          const res = await openSessionInTerminal(s);
          if (runtime.exited) return;
          state.statusMessage = res.ok ? `Opened session (${s.resumeLabel})` : `Failed: ${res.error}`;
          render();
        },
      })),
    };
    render();
  }

  function showErrorDetails(title, errors, extraHint = null) {
    const lines = [];
    for (const e of errors || []) {
      lines.push(`File:  ${e.path || 'unknown'}`);
      lines.push(`Error: ${e.error || String(e)}`);
      lines.push('');
    }
    if (extraHint) lines.push(extraHint);
    const firstErr = errors?.[0]?.error || 'Operation failed';
    setNotice('error', `${title}: ${firstErr}`);
    state.textModal = {
      title: `Error · ${title}`,
      subtitle: `${(errors || []).length} error(s)`,
      url: null,
      scrollOffset: 0,
      lines,
    };
  }

  function scrollDetailPopup(delta) {
    if (!state.detailPopup) return;
    const maxScroll = Math.max(0, Math.floor(Number(runtime.lastHitMap.detailPopupMaxScroll) || 0));
    const cur = Math.max(0, Math.min(maxScroll, Math.floor(Number(state.detailPopup.scroll) || 0)));
    state.detailPopup.scroll = Math.max(0, Math.min(maxScroll, cur + delta));
  }

  function openDetailPopup() {
    const list = getListForTab(state, state.tab);
    if (list.length === 0) {
      state.statusMessage = 'No item selected to inspect';
      render();
      return;
    }
    state.filtering = false;
    state.detailPopup = { scroll: 0 };
    render();
  }

  function copySelectedItemPrimaryTarget() {
    const tabId = getTabId(state.tab, state);
    const item = getActiveItem();
    if (!item) return;
    let target = null;
    let label = 'detail';
    if (tabId === 'installed') {
      if (item.kind === 'distro') {
        target = item.distro?.name || null;
        label = 'distro name';
      } else if (item.kind === 'wsl-harness') {
        target = item.harness?.activePath || item.harness?.name || null;
        label = 'WSL binary path';
      } else if (item.kind === 'wsl-lsp') {
        target = item.lsp?.path || item.lsp?.name || null;
        label = 'WSL LSP path';
      } else if (item.itemKind === 'app') {
        target = item.installPath || item.name || null;
        label = 'install path';
      } else {
        target = item.activePath || item.updateAction?.label || item.name || null;
        label = 'binary path';
      }
    } else if (tabId === 'discover') {
      target = item.defaultInstall?.label || item.homepage || item.name || null;
      label = item.defaultInstall?.label ? 'install command' : 'URL';
    } else {
      target = item.path || item.duplicate?.path || item.artifact?.path || item.harness?.activePath || item.title || item.name || null;
      label = 'path';
    }
    if (!target) {
      setNotice('info', 'Nothing to copy for selected item');
      render();
      return;
    }
    copyTextToClipboard(String(target), {
      onResult: (ok) => {
        setNotice(ok ? 'ok' : 'warn', ok ? `Copied ${label}: ${target}` : 'Clipboard unavailable');
      },
    });
  }

  function openCommandPalette() {
    state.filtering = false;
    state.detailPopup = null;
    state.paletteModal = createCommandPaletteState();
    render();
  }

  function openNoticesModal() {
    state.filtering = false;
    state.detailPopup = null;
    state.noticesModal = { scrollOffset: 0, selectedIndex: 0, ensureSelectedVisible: true, persisted: loadPersistedActivity(50) };
    render();
  }

  function getCommandPaletteActions() {
    return {
      onSelectTabId: (tabId, filterId) => actions.switchToTab(tabId, filterId),
      switchTab: (tabId, filterId) => actions.switchToTab(tabId, filterId),
      jumpToWsl: () => actions.switchToTab('installed', 'wsl'),
      jumpToEcosystem: (sec) => actions.switchToTab('ecosystem', sec),
      toggleViewMode: () => actions.toggleViewModeAction(),
      openSettings: () => actions.openSettingsModal(),
      openDetailPopup: () => openDetailPopup(),
      openWelcome: () => actions.openWelcomeModal('manual'),
      openAdvisor: () => actions.openAdvisorModal?.(),
      openTheme: () => actions.openThemeSelector(),
      openAbout: () => actions.openAboutModal(),
      openProcesses: () => {
        state.filtering = false;
        state.psScroll = 0;
        state.psSelectedPane = 0;
        state.psModal = true;
        state.psModalGen = (Number(state.psModalGen) || 0) + 1;
        render();
        void actions.refreshLiveMuxPanes();
      },
      openNotices: () => openNoticesModal(),
      openBackups: () => actions.openBackupsModal(), openCompare: () => actions.openCompareModal(),
      createManualBackup: () => actions.createManualBackupAction('TUI checkpoint'),
      openHelp: () => { state.showHelp = true; state.helpScroll = 0; render(); },
      refreshAll: () => refreshAll(true),
      refreshSelected: () => (core.refreshSelected ? core.refreshSelected() : refreshAll(true)),
      refreshLocal: () => refreshAll(false, { scope: 'local' }),
      refreshVersions: () => (core.refreshVersionsOnly ? core.refreshVersionsOnly() : refreshAll(true)),
      refreshEverything: () => (core.refreshEverything ? core.refreshEverything() : refreshAll(true)),
      refreshDiscover: () => refreshDiscoverCatalog(true),
      selfUpdate: () => actions.confirmSelfUpdate(),
      runAllDoctors: () => actions.runBatchNativeDoctors(),
      copyDoctorReport: () => actions.copyRedactedDoctorReport(),
      auditDoctorFixes: () => actions.openDoctorFixAuditModal?.(),
      toggleDesktopApps: () => actions.toggleDesktopDetection(),
      toggleDensity: () => actions.toggleDensityAction(),
      toggleReducedMotion: () => actions.toggleReducedMotionAction(),
      cycleIconMode: () => actions.cycleIconModeAction(),
      toggleMouse: () => actions.toggleMouseAction(),
      stopWsl: () => actions.confirmStopWsl(null),
    };
  }

  return {
    buildModalBundle,
    buildTextModalBundle,
    buildModalTroubleshootContext: (m) => buildModalTroubleshootContext(m, state.appVersion),
    buildTextModalTroubleshootContext: (tm) => buildTextModalTroubleshootContext(tm, state.appVersion),
    openReleaseNotesModal,
    openSessionsMenu,
    showErrorDetails,
    scrollDetailPopup,
    openDetailPopup,
    copySelectedItemPrimaryTarget,
    openCommandPalette,
    openNoticesModal,
    getCommandPaletteActions,
  };
}

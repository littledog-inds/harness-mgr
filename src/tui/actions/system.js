// TUI action controller: system

import { IS_WIN } from '../../platform.js';
import { theme, sanitizeText } from '../../ansi.js';
import { HM_RELEASES_URL, HM_WINGET_UPGRADE_COMMANDS } from '../../app-version.js';
import { attachDesktopApps } from '../../desktop.js';
import { attachProcessInfo } from '../../processes.js';
import { recordTuiActivity } from './activity.js';

// Keep both commands visible until dismissal, even when the toast would truncate them.
function wingetUpgradeModal() {
  return {
    title: 'Upgrade hm with WinGet',
    lines: ['Exit hm and run these commands in PowerShell.', '', ...HM_WINGET_UPGRADE_COMMANDS],
    scrollOffset: 0,
  };
}

// Only a successful retry of the same operation may dismiss its own failure.
function createWslReporter(state, setNotice) {
  let failure = null;
  return (operation, target, error, success = '') => {
    state.statusMessage = success;
    if (error) {
      setNotice('error', error);
      failure = { operation, target, notice: state.notice };
    } else if (failure?.operation === operation && failure.target === target) {
      if (state.notice === failure.notice) state.notice = null;
      failure = null;
    }
  };
}

/**
 * Desktop detection, WSL scans/stops, and self-update.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createSystemActions(ctx) {
  const { state, services, core } = ctx;
  const {
    listWslDistros,
    scanWslDistro,
    scanDesktopApps,
    openExternalTarget,
    runSelfUpdate,
    terminateWslDistro,
    shutdownWsl,
  } = services;
  const {
    wslScanTracker,
    desktopToggleTracker,
    setNotice,
    persistConfig,
    rebuildDiscoverCatalog,
    beginBusy,
    endBusy,
    render,
    recomputeDoctorDiagnostics,
    runInModal,
  } = core;
  const reportWsl = createWslReporter(state, setNotice);

  async function toggleDesktopDetection() {
    const nextVal = !state.detectDesktopApps;
    const res = persistConfig({ detectDesktopApps: nextVal });
    if (!res?.ok) {
      render();
      return;
    }
    const reqId = desktopToggleTracker.next();
    state.detectDesktopApps = nextVal;
    if (state.detectDesktopApps) {
      beginBusy('Scanning companion desktop apps…');
      render();
      try {
        const desktopInfo = await scanDesktopApps();
        if (!desktopToggleTracker.isCurrent(reqId) || !state.detectDesktopApps) {
          return;
        }
        state.desktopInfo = desktopInfo;
        attachDesktopApps(state.harnesses, state.desktopInfo);
        state.statusMessage = `Desktop app detection enabled (${state.desktopInfo.installed.length} found)`;
      } catch (err) {
        if (desktopToggleTracker.isCurrent(reqId) && state.detectDesktopApps) {
          setNotice('error', `Desktop app scan failed: ${err?.message || err}`);
        }
      } finally {
        endBusy(false);
        if (!desktopToggleTracker.isCurrent(reqId) || !state.detectDesktopApps) {
          render();
        }
      }
    } else {
      state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
      attachDesktopApps(state.harnesses, null);
      state.statusMessage = 'Desktop app detection disabled';
    }
    if (!desktopToggleTracker.isCurrent(reqId)) {
      render();
      return;
    }
    recomputeDoctorDiagnostics();
    rebuildDiscoverCatalog();
    render();
  }

  async function scanTargetWslDistro(distroName) {
    if (!distroName) return;
    const reqId = wslScanTracker.next(), generation = state.knowledgeGeneration;
    beginBusy(`Scanning WSL ${distroName}…`);
    render();
    try {
      const scanRes = await scanWslDistro(distroName);
      if (!wslScanTracker.isCurrent(reqId) || generation !== state.knowledgeGeneration) return;
      state.wslScans.set(distroName, scanRes);
      const nextInfo = await listWslDistros();
      if (!wslScanTracker.isCurrent(reqId)) return;
      state.wslInfo = nextInfo;
      const lspCount = (scanRes.lsps || []).filter((l) => l && (l.installed || l.opencodeConfigured)).length;
      if (scanRes.error) reportWsl('scan', distroName, `WSL scan error: ${scanRes.error}`);
      else {
        reportWsl('scan', distroName, null, `Scanned ${distroName}: ${scanRes.harnesses.length} CLI(s)${lspCount > 0 ? `, ${lspCount} LSP(s)` : ''}`);
      }
    } catch (err) {
      if (wslScanTracker.isCurrent(reqId)) {
        reportWsl('scan', distroName, `WSL scan error (${distroName}): ${err?.message || err}`);
      }
    } finally {
      endBusy(false);
      render();
    }
  }

  function confirmStopWsl(distro) {
    const runningDistros = (state.wslInfo.distros || []).filter((d) => d.state === 'Running');
    if (runningDistros.length === 0) {
      state.statusMessage = 'All WSL distros are already stopped';
      render();
      return;
    }
    const targetName = distro?.state === 'Running' ? distro.name : null;
    state.confirm = {
      title: targetName ? `Stop WSL distro · ${targetName}` : 'Shut down WSL2 VM',
      destructive: true,
      selected: 1,
      lines: targetName
        ? [
            `Command: ${theme.accent2(`wsl.exe --terminate ${targetName}`)}`,
            `Effect:  Stops ${targetName} (cached harness inventory stays visible in hm).`,
          ]
        : [
            `Command: ${theme.accent2('wsl.exe --shutdown')}`,
            `Effect:  Stops ${runningDistros.length} running distro(s) & WSL2 VM to reclaim RAM.`,
          ],
      onConfirm: async () => {
        beginBusy(targetName ? `Stopping ${targetName}…` : 'Shutting down WSL2…');
        render();
        const wslStartedAt = Date.now();
        let wslLogged = false;
        const logWslStop = (ok, error) => {
          if (wslLogged) return;
          wslLogged = true;
          recordTuiActivity(
            {
              action: 'wsl',
              targets: targetName ? [targetName] : [],
              outcome: ok ? 'ok' : 'failed',
              durationMs: Date.now() - wslStartedAt,
              summary: targetName ? 'Stop WSL distro' : 'Shut down WSL2',
              ...(ok ? {} : { error: error || 'unknown error' }),
            },
            { config: state.config }
          );
        };
        try {
          const res = targetName ? await terminateWslDistro(targetName) : await shutdownWsl();
          logWslStop(Boolean(res?.ok), res?.error);
          state.wslInfo = await listWslDistros();
          // Mark cached scans cleanly if distro stopped
          for (const d of state.wslInfo.distros || []) {
            if (d.state === 'Stopped' && state.wslScans.has(d.name)) {
              state.wslScans.set(d.name, { ...state.wslScans.get(d.name), cached: true });
            }
          }
          if (res.ok) reportWsl('stop', targetName, null, targetName ? `Stopped ${targetName}` : 'WSL2 shut down — RAM freed');
          else reportWsl('stop', targetName, `WSL stop failed: ${res.error}`);
        } catch (err) {
          logWslStop(false, err?.message || String(err));
          reportWsl('stop', targetName, `WSL stop failed: ${err?.message || err}`);
        } finally {
          endBusy(false);
          render();
        }
      },
    };
    render();
  }

  function confirmSelfUpdate() {
    state.filtering = false;
    const su = state.selfUpdate;
    if (!su?.updateAvailable) {
      setNotice('info', `hm v${state.appVersion} is up to date.`);
      render();
      return;
    }
    const installMode = su.installMode || (su.isGitCheckout ? 'git' : 'manual');
    const canSelfUpdate =
      typeof su.canSelfUpdate === 'boolean'
        ? su.canSelfUpdate
        : installMode === 'git' || installMode === 'release' || installMode === 'npm';
    if (!canSelfUpdate) {
      const releaseUrl = su.releaseUrl || HM_RELEASES_URL;
      if (installMode === 'winget') {
        state.textModal = wingetUpgradeModal();
      } else if (installMode === 'homebrew') {
        setNotice('info', 'Managed by Homebrew — run: brew update && brew upgrade harness-mgr');
      } else if (openExternalTarget(releaseUrl) !== false) {
        setNotice('info', `Opened release page: ${releaseUrl}`);
      }
      render();
      return;
    }
    const safeLatest = sanitizeText(String(su.latestVersion || '')).replace(/^v/i, '');
    let actionLine;
    let noteLine;
    if (installMode === 'release') {
      const scriptHint = IS_WIN
        ? `install.ps1 -Version v${safeLatest} -Yes`
        : `install.sh --version v${safeLatest} --yes`;
      actionLine = `Action:   ${theme.accent2(scriptHint)}`;
      noteLine = 'Note:     Updates this installer-managed release directory in place.';
    } else if (installMode === 'npm') {
      actionLine = `Action:   ${theme.accent2(`npm install -g harness-mgr@${safeLatest}`)}`;
      noteLine = 'Note:     Updates the global npm package in place.';
    } else {
      actionLine = `Action:   ${theme.accent2('git fetch --tags origin && git pull --ff-only')}`;
      noteLine = 'Note:     Refuses automatically if uncommitted local edits exist.';
    }
    state.confirm = {
      title: `Self-update hm (v${su.currentVersion} → v${su.latestVersion})`,
      lines: [
        `Current:  ${theme.subtle(`v${su.currentVersion}`)}`,
        `Latest:   ${theme.ok(`v${su.latestVersion}`)}${su.publishedAt ? theme.muted(` (${su.publishedAt})`) : ''}`,
        actionLine,
        noteLine,
      ],
      onConfirm: async () => {
        let selfUpdateResult = null;
        await runInModal(
          `Self-updating hm → v${su.latestVersion}`,
          async (onLine, signal) => {
            selfUpdateResult = await runSelfUpdate(onLine, { signal, expectedVersion: su.latestVersion });
            return selfUpdateResult;
          },
          {
            allowRestart: true,
            actionLabel: 'Self-updating hm',
            beforeVersion: su.currentVersion,
            versionTarget: { kind: 'self' },
          }
        );
        if (selfUpdateResult?.ok && state.modal?.cancelled) {
          state.modal.cancelled = false;
          state.modal.ok = true;
          render();
        }
      },
    };
    render();
  }

  function applyDetectDesktopAppsTransition(wantDesktop) {
    if (wantDesktop === state.detectDesktopApps) return;
    const reqId = desktopToggleTracker?.next?.() ?? 0;
    state.detectDesktopApps = wantDesktop;
    if (wantDesktop) {
      if (typeof scanDesktopApps !== 'function') return;
      beginBusy?.('Scanning companion desktop apps…');
      Promise.resolve(scanDesktopApps())
        .then((desktopInfo) => {
          if (desktopToggleTracker && !desktopToggleTracker.isCurrent(reqId)) return;
          if (!state.detectDesktopApps) return;
          state.desktopInfo = desktopInfo;
          attachDesktopApps(state.harnesses, desktopInfo);
          if (state.processInfo) {
            attachProcessInfo(state.harnesses, desktopInfo, state.processInfo);
          }
          recomputeDoctorDiagnostics?.();
          rebuildDiscoverCatalog?.();
        })
        .catch((err) => {
          if ((!desktopToggleTracker || desktopToggleTracker.isCurrent(reqId)) && state.detectDesktopApps) {
            setNotice('error', `Desktop app scan failed: ${err?.message || err}`);
          }
        })
        .finally(() => {
          endBusy?.(true);
          render();
        });
    } else {
      desktopToggleTracker?.invalidate?.();
      state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
      attachDesktopApps(state.harnesses, null);
      if (state.processInfo) {
        attachProcessInfo(state.harnesses, null, state.processInfo);
      }
      recomputeDoctorDiagnostics?.();
      rebuildDiscoverCatalog?.();
    }
  }

  return {
    toggleDesktopDetection,
    scanTargetWslDistro,
    confirmStopWsl,
    confirmSelfUpdate,
    applyDetectDesktopAppsTransition,
  };
}

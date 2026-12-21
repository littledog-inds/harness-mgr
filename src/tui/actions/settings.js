// TUI action controller: settings

import { resetKnowledgeRows } from '../knowledge-refresh.js';
import fs from 'node:fs';
import path from 'node:path';
import { createSettingsModalState, formatNetworkTimeout, redactRegistryUrl } from '../settings.js';
import { loadBundledWhatsNew, createWelcomeModalState } from '../welcome.js';
import { maybeAttachAdvisorUpgradeNotice } from '../advisor.js';
import { CHANGELOG_URL } from '../changelog.js';
import { setIconMode, setTheme, getTheme, listThemes } from '../../ansi.js';
import { reloadCustomThemes } from '../../themes.js';
import { DEFAULT_CONFIG, getConfigPath, resolveExistingConfigFile } from '../../config.js';
import { clearLocalCachesAndActivityLog, formatClearLocalDataNotice } from '../../local-data.js';
import { runWithNonBlockingCoordParent } from '../../coord-parents.js';
import {
  TAB_FILTERS, TAB_BY_ID,
  getEffectiveUi,
  getVisibleTabs,
  redactUrlsInNoticeText,
  applyConfigPinsAndIgnores,
} from '../state.js';

function applyClearLocalData(ctx) {
  const pending = runWithNonBlockingCoordParent(
    true,
    (deferred) => {
      const res = clearLocalCachesAndActivityLog();
      if (res.ok || res.removed.length > 0) {
        ctx.cancelActiveRefreshes?.();
        ctx.invalidateCatalogTracker?.();
        ctx.state.latestRemoteRegistry = null;
        resetKnowledgeRows(ctx.state, ctx.resetDoctor);
        if (ctx.state.wslScans instanceof Map) {
          if (res.ok || res.removed.some((p) => path.basename(p) === 'wsl-cache.json')) ctx.state.wslScans.clear();
        }
        ctx.invalidateInventory?.(undefined, { memoryOnly: true });
        ctx.rebuildDiscoverCatalog?.();
      }
      const notice = formatClearLocalDataNotice(res);
      ctx.setNotice(notice.level, notice.text);
      if (deferred) ctx.render();
    },
    { onWarmupError: () => { ctx.setNotice('warn', 'Unable to verify cache lock directory.'); ctx.render(); } }
  );
  if (pending) ctx.trackAdvisorOp?.(pending);
  return pending;
}

/**
 * Theme, settings, welcome, tab/view/density/icon/mouse preferences.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createSettingsActions(ctx) {
  const { state, runtime, services, core, actions } = ctx;
  const {
    loadConfig,
    saveConfigSafe,
    resolveIconMode,
    openExternalTarget,
    createPreMutationBackup,
    createPreMutationBackupAsync,
  } = services;
  const {
    stdout,
    env = process.env,
    iconOverride = null,
    desktopToggleTracker,
    applyMouseMode,
    applyNoColorMode,
    applyOscProgressMode,
    applyNetworkTimeoutConfig,
    applyOfflineModeConfig,
    applyUseGithubTokenConfig,
    resetFrameBuffer,
    triggerExit,
    invalidateInventory,
    setNotice,
    persistConfig,
    replacePersistedConfig,
    resetTabSelection,
    applyConfigState,
    render,
    refreshAll,
    refreshDiscoverCatalog,
    rebuildDiscoverCatalog,
    invalidateCatalogTracker,
    cancelActiveRefreshes,
    onOpenSettingsModal,
  } = core;

  function openThemeSelector() {
    reloadCustomThemes();
    const themes = listThemes();
    const curId = getTheme().id;
    const curIdx = Math.max(0, themes.findIndex((t) => t.id === curId));
    state.filtering = false;
    state.themeModal = { themes, selected: curIdx, originalThemeId: curId };
    render();
  }

  function resolveEffectiveIconWithOverrides(configIcons, { ignoreOverrides = false } = {}) {
    const activeIconOv = ignoreOverrides
      ? null
      : state.sessionUiOverrides?.icons || state.sessionUiOverrides?.iconOverride || (!state.sessionUiOverrides?.iconsCleared ? iconOverride : null) || null;
    const ignoreEnv = Boolean(ignoreOverrides || state.sessionUiOverrides?.iconsCleared);
    return resolveIconMode(configIcons, activeIconOv, { env, stdout, ignoreEnv });
  }

  function applyIconSetting(configIcons, options) {
    const nextIcon = resolveEffectiveIconWithOverrides(configIcons, options);
    setIconMode(nextIcon.mode);
    state.iconInfo = nextIcon;
    return nextIcon;
  }

  function openSettingsModal() {
    onOpenSettingsModal?.();
    services.preloadAutoBackup?.();
    state.filtering = false;
    state.detailPopup = null;
    const freshConfig = loadConfig();
    state.discoverLimit =
      typeof freshConfig.discoverLimitPerCategory === 'number'
        ? freshConfig.discoverLimitPerCategory
        : DEFAULT_CONFIG.discoverLimitPerCategory;
    state.discoverCategoryBreakdown = freshConfig.discoverCategoryBreakdown !== false;
    actions.applyDetectDesktopAppsTransition(Boolean(freshConfig.detectDesktopApps));
    applyConfigPinsAndIgnores(state.harnesses, freshConfig);
    reloadCustomThemes();
    if (state.sessionUiOverrides?.theme) {
      const overrideId = String(state.sessionUiOverrides.theme).trim().toLowerCase();
      if (listThemes().some((t) => t.id === overrideId)) {
        setTheme(overrideId);
      } else {
        setTheme(freshConfig.theme || DEFAULT_CONFIG.theme);
        state.sessionUiOverrides = {
          ...state.sessionUiOverrides,
          theme: null,
          themeSource: null,
        };
      }
    } else if (freshConfig.theme) {
      setTheme(freshConfig.theme);
    }
    if (!(state.sessionUiOverrides?.icons || state.sessionUiOverrides?.iconOverride)) {
      applyIconSetting(freshConfig.icons);
    }
    if (typeof state.sessionUiOverrides?.mouse !== 'boolean') {
      const nextMouse = Boolean(freshConfig.mouse ?? true);
      if (nextMouse !== state.mouseEnabled) {
        state.mouseEnabled = nextMouse;
        applyMouseMode?.(state.mouseEnabled);
      }
    }
    applyNoColorMode?.(freshConfig.noColor === true);
    applyOscProgressMode?.(freshConfig.oscProgress !== false);
    applyNetworkTimeoutConfig?.(freshConfig.networkTimeout ?? null);
    applyOfflineModeConfig?.(freshConfig.offlineMode === true);
    applyUseGithubTokenConfig?.(freshConfig.useGithubToken !== false);
    applyConfigState(freshConfig);
    resetFrameBuffer?.();
    state.settingsModal = createSettingsModalState(freshConfig, state.harnesses, {
      sessionOverrides: state.sessionUiOverrides,
      activeIconMode: state.iconInfo?.mode || null,
    });
    render();
  }

  function openWelcomeModal(mode = 'manual') {
    state.filtering = false;
    state.settingsModal = null;
    state.paletteModal = null;
    state.detailPopup = null;
    const curCfg = loadConfig();
    state.config = curCfg;
    const wn = state.whatsNew || loadBundledWhatsNew(state.appVersion);
    state.whatsNew = wn;
    state.welcomeModal = createWelcomeModalState({
      mode,
      config: curCfg,
      whatsNew: wn,
      sessionOverrides: state.sessionUiOverrides,
      activeTheme: getTheme()?.id,
      activeIcons: state.iconInfo?.setting || curCfg.icons,
    });
    render();
  }

  function previewThemeIndex(tm, nextIdx) {
    const clamped = Math.max(0, Math.min(nextIdx, tm.themes.length - 1));
    tm.selected = clamped;
    setTheme(tm.themes[clamped].id);
    render();
  }

  function warnIfSessionBackupFailed(result) {
    if (result && !result.ok) setNotice('warn', `Saved, but the pre-session backup failed: ${result.error}`);
  }

  /** `earlier` is the result of a snapshot taken while the backup helper loaded. */
  function saveSelectedTheme(tm, earlier = null) {
    let warnAfterSave = null;
    const chosen = tm.themes[tm.selected];
    if (chosen) {
      // Same key as `persistConfig`, so one theme change takes one snapshot.
      const session = state.settingsModal || state;
      const pre = services.snapshotSettingsSession?.(session);
      if (typeof pre?.then === 'function') {
        const confirmed = { ...tm }; // the selector stays live while the helper loads
        pre.then(
          () => {
            saveSelectedTheme(confirmed, services.snapshotSettingsSession(session));
          },
          (err) => setNotice('warn', `Theme not saved: backup helper failed to load (${err?.message || err})`)
        );
        return;
      }
      setTheme(chosen.id);
      const res = persistConfig({ theme: chosen.id });
      if (res?.ok) {
        warnAfterSave = earlier || pre;
        if (state.settingsModal?.configSnapshot) {
          state.settingsModal.configSnapshot.theme = chosen.id;
        }
        applyConfigState(res.config || loadConfig(), { clearSessionThemeOverride: true });
        setNotice('ok', `Theme saved: ${chosen.name} (${chosen.id})`);
      } else {
        setTheme(tm.originalThemeId);
        resetFrameBuffer?.();
      }
    }
    warnIfSessionBackupFailed(warnAfterSave);
    state.themeModal = null;
    render();
  }

  function cancelThemeSelector(tm) {
    setTheme(tm.originalThemeId);
    state.themeModal = null;
    state.statusMessage = 'Theme reverted';
    render();
  }

  function normalizeSectionFilter(tabId, filterId) {
    if (!filterId) return 'all';
    if (tabId === 'ecosystem') {
      if (filterId === 'rules') return 'rule';
      if (filterId === 'configs') return 'config';
      if (filterId === 'skills') return 'skill';
    }
    const defs = TAB_FILTERS[tabId] || [];
    return defs.some((d) => d.id === filterId) ? filterId : 'all';
  }

  function switchToTab(tabId, filterId = null) {
    if (!TAB_BY_ID.has(tabId)) return;
    const prevTabId = getVisibleTabs(state)[state.tab]?.id || null;
    if (!getEffectiveUi(state).visibleTabIds.includes(tabId)) state.tempRevealedTab = tabId;
    else if (state.tempRevealedTab && state.tempRevealedTab !== tabId) state.tempRevealedTab = null;
    const visible = getVisibleTabs(state);
    const visIdx = visible.findIndex((t) => t.id === tabId);
    state.tab = visIdx >= 0 ? visIdx : 0;
    core.recordTabVisit?.(visible[state.tab]?.id || null, prevTabId);
    if (filterId) {
      state.tabFilter[tabId] = normalizeSectionFilter(tabId, filterId);
      if (state.tabFilterScroll && typeof state.tabFilterScroll === 'object') {
        delete state.tabFilterScroll[tabId];
      }
      resetTabSelection(tabId);
    }
    state.detailPopup = null;
    state.inspectorScroll = 0;
    state.filtering = false;
    render();
  }

  function toggleViewModeAction() {
    const curMode = getEffectiveUi(state).viewMode;
    const nextMode = curMode === 'full' ? 'simple' : 'full';
    const res = persistConfig({ viewMode: nextMode });
    if (!res?.ok) {
      render();
      return;
    }
    if (nextMode === 'simple') {
      state.tempRevealedTab = null;
    }
    applyConfigState(res.config || loadConfig(), { clearSessionViewOverride: true });
    setNotice(
      'ok',
      nextMode === 'full'
        ? 'Switched to Full View (all tabs, chips, and split inspector)'
        : 'Switched to Simple View (press V for Full View, Space for details)'
    );
    render();
  }

  function toggleDensityAction() {
    const curDensity = getEffectiveUi(state).density;
    const nextDensity = curDensity === 'compact' ? 'comfortable' : 'compact';
    const res = persistConfig({ density: nextDensity });
    if (!res?.ok) {
      render();
      return;
    }
    applyConfigState(res.config || loadConfig());
    setNotice('ok', `Row density: ${nextDensity === 'compact' ? 'Compact' : 'Comfortable'}`);
    render();
  }

  function toggleReducedMotionAction() {
    const curReduced = Boolean(getEffectiveUi(state).reducedMotion);
    const nextReduced = !curReduced;
    const res = persistConfig({ reducedMotion: nextReduced });
    if (!res?.ok) {
      render();
      return;
    }
    applyConfigState(res.config || loadConfig());
    setNotice('ok', `Reduced motion: ${nextReduced ? 'ON' : 'OFF'}`);
    render();
  }

  function cycleIconModeAction() {
    const order = ['auto', 'nerd', 'unicode', 'ascii'];
    const curSetting =
      state.sessionUiOverrides?.icons ||
      state.sessionUiOverrides?.iconOverride ||
      state.config?.icons ||
      state.iconInfo?.setting ||
      'auto';
    const idx = order.indexOf(curSetting);
    const nextSetting = order[(idx + 1) % order.length];
    const res = persistConfig({ icons: nextSetting });
    if (!res?.ok) {
      render();
      return;
    }
    const nextIcon = applyIconSetting(nextSetting, { ignoreOverrides: true });
    applyConfigState(res.config || loadConfig(), { clearSessionIconOverride: true });
    const fontHint =
      nextIcon.mode === 'nerd' && state.iconInfo?.detection?.terminalFont
        ? ` (${state.iconInfo.detection.terminalFont})`
        : '';
    state.statusMessage = `Icons: ${nextSetting} (${nextIcon.mode})${fontHint}`;
    render();
  }

  function markVersionSeen() {
    const res = saveConfigSafe({ lastSeenVersion: state.appVersion });
    if (res?.ok) {
      applyConfigState(res.config || loadConfig());
    } else {
      const codePart = res?.code ? ` (${res.code})` : '';
      setNotice('warn', `Could not save lastSeenVersion${codePart}: ${res?.error || 'write error'}`);
    }
  }

  function getWelcomeCallbacks() {
    return {
      onPreviewTheme: (themeId) => setTheme(themeId),
      onPreviewIcons: (iconSetting) => applyIconSetting(iconSetting, { ignoreOverrides: true }),
      onComplete: (patch = {}) => {
        const wm = state.welcomeModal;
        const isManual = wm?.mode === 'manual';
        const isWhatsNew = wm?.mode === 'whats-new';
        const priorBaseline = state.config?.advisorLastReviewedVersion || wm?.lastSeenVersion || state.config?.lastSeenVersion || null;
        const hasChanges = Object.keys(patch).length > 0;
        state.welcomeModal = null;
        if (isManual && !hasChanges) { render(); return; }
        const fullPatch = isManual ? { ...patch } : { ...patch, lastSeenVersion: state.appVersion };
        const preSave = hasChanges ? services.snapshotSettingsSession?.(wm || state) : null;
        const res = saveConfigSafe(fullPatch);
        if (res?.ok) {
          if (patch.theme) setTheme(patch.theme);
          if (patch.icons) applyIconSetting(patch.icons, { ignoreOverrides: true });
          applyConfigState(res.config || loadConfig(), {
            clearSessionViewOverride: Boolean(patch.viewMode),
            clearSessionThemeOverride: Boolean(patch.theme),
            clearSessionIconOverride: Boolean(patch.icons),
          });
          if (hasChanges) setNotice('ok', 'Welcome preferences saved');
          else if (isWhatsNew) maybeAttachAdvisorUpgradeNotice(state, res.config || state.config, state.appVersion, env, true, null, priorBaseline, state.harnesses);
          warnIfSessionBackupFailed(preSave);
        } else {
          if (wm && !isWhatsNew) {
            if (wm.originalTheme) setTheme(wm.originalTheme);
            if (wm.originalIcons) applyIconSetting(wm.originalIcons);
          }
          setNotice('warn', `Could not save preferences${res?.code ? ` (${res.code})` : ''}: ${res?.error || 'write error'}`);
        }
        render();
      },
      onSkip: () => {
        const wm = state.welcomeModal;
        const isManual = wm?.mode === 'manual';
        const isWhatsNew = wm?.mode === 'whats-new';
        const priorBaseline = state.config?.advisorLastReviewedVersion || wm?.lastSeenVersion || state.config?.lastSeenVersion || null;
        if (wm && !isWhatsNew) {
          if (wm.originalTheme) setTheme(wm.originalTheme);
          if (wm.originalIcons) applyIconSetting(wm.originalIcons);
        }
        state.welcomeModal = null;
        if (!isManual) markVersionSeen();
        if (isWhatsNew) maybeAttachAdvisorUpgradeNotice(state, state.config, state.appVersion, env, true, null, priorBaseline, state.harnesses);
        render();
      },
      onOpenPrefs: () => {
        const wm = state.welcomeModal;
        const isManual = wm?.mode === 'manual';
        if (wm && wm.mode !== 'whats-new') {
          if (wm.draftTheme !== wm.originalTheme) setTheme(wm.originalTheme);
          if (wm.draftIcons !== wm.originalIcons) applyIconSetting(wm.originalIcons);
        }
        state.welcomeModal = null;
        if (!isManual) markVersionSeen();
        openSettingsModal();
      },
      onOpenAdvisor: (patch = {}) => {
        const wm = state.welcomeModal;
        const isManual = wm?.mode === 'manual';
        const hasChanges = Object.keys(patch).length > 0;
        state.welcomeModal = null;
        if (!isManual || hasChanges) {
          const fullPatch = isManual ? { ...patch } : { ...patch, lastSeenVersion: state.appVersion };
          const res = saveConfigSafe(fullPatch);
          if (res?.ok) applyConfigState(res.config || loadConfig(), { clearSessionViewOverride: Boolean(patch.viewMode), clearSessionThemeOverride: Boolean(patch.theme), clearSessionIconOverride: Boolean(patch.icons) });
        }
        actions.openAdvisorModal?.({ onlyNew: wm?.mode === 'whats-new' });
      },
      onOpenChangelog: () => {
        let ok = false;
        try {
          ok = openExternalTarget(CHANGELOG_URL) !== false;
        } catch {
          // reported below
        }
        setNotice(ok ? 'info' : 'warn', `${ok ? 'Opened' : 'Could not open'} ${CHANGELOG_URL}`);
        render();
      },
      onQuit: () => {
        triggerExit(0);
      },
    };
  }

  function toggleMouseAction() {
    const nextMouse = !state.mouseEnabled;
    const res = persistConfig({ mouse: nextMouse });
    if (!res?.ok) {
      render();
      return;
    }
    state.mouseEnabled = nextMouse;
    applyMouseMode(state.mouseEnabled);
    applyConfigState(res.config || loadConfig(), { clearSessionMouseOverride: true });
    state.statusMessage = state.mouseEnabled
      ? 'Mouse clicks & wheel ON (Shift+drag to copy text)'
      : 'Mouse tracking OFF (native terminal selection active)';
    render();
  }

  /** Preferences session whose reset was blocked by a failed backup; only it can override. */
  let resetBlockedFor = null;

  function reloadSettingsSnapshot() {
    const reloaded = loadConfig();
    state.settingsModal.configSnapshot = reloaded;
    state.settingsModal.sessionOverrides = { ...state.sessionUiOverrides };
    state.config = { ...state.config, keybindings: reloaded.keybindings };
    return reloaded;
  }

  function getSettingsCallbacks() {
    let lastSaveFailed = false;
    /** @type {{ level: string, text: string } | null} */
    let customNoticeOverride = null;
    /** Shown with any other notice: nothing may hide that there is no backup. */
    let backupWarning = null;
    const callbacks = {
      onSavePatch: (patch, expectedFields = undefined) => {
        lastSaveFailed = false;
        customNoticeOverride = null;
        backupWarning = null;
        resetBlockedFor = null; // changed settings need a fresh warning
        // One pre-session snapshot of config.json, however many options this modal toggles (#259).
        const session = state.settingsModal;
        const sessionBackup = services.snapshotSettingsSession?.(session);
        if (typeof sessionBackup?.then === 'function') {
          // Backup helper still loading: snapshot this session's unchanged file, then save.
          sessionBackup.then(
            () => {
              const result = services.snapshotSettingsSession(session);
              callbacks.onSavePatch(patch, expectedFields);
              if (!lastSaveFailed) warnIfSessionBackupFailed(result);
            },
            (err) => setNotice('warn', `Setting not saved: backup helper failed to load (${err?.message || err})`)
          );
          return;
        }
        if (sessionBackup && !sessionBackup.ok) {
          backupWarning = `Settings saved, but the pre-session backup failed: ${sessionBackup.error}`;
        }
        const res = persistConfig(patch, expectedFields);
        if (!res?.ok) {
          lastSaveFailed = true;
          if (state.settingsModal) {
            const reloaded = reloadSettingsSnapshot();
            applyNoColorMode?.(reloaded.noColor === true);
            applyOscProgressMode?.(reloaded.oscProgress !== false);
            applyNetworkTimeoutConfig?.(reloaded.networkTimeout ?? null);
            applyOfflineModeConfig?.(reloaded.offlineMode === true);
            applyUseGithubTokenConfig?.(reloaded.useGithubToken !== false);
            resetFrameBuffer?.();
          }
          return;
        }
        if ('mouse' in patch) {
          state.mouseEnabled = Boolean(patch.mouse);
          applyMouseMode(state.mouseEnabled);
        }
        if ('noColor' in patch) {
          const nextNoColor = patch.noColor === true;
          const colorRes = applyNoColorMode?.(nextNoColor);
          resetFrameBuffer?.();
          if (colorRes?.override?.locked) {
            const stateDesc = colorRes.override.enabled
              ? `color forced ON this session by ${colorRes.override.source}`
              : `color disabled this session by ${colorRes.override.source}`;
            customNoticeOverride = {
              level: 'info',
              text: `No-Color Mode: ${nextNoColor ? 'ON' : 'OFF'} (saved; ${stateDesc})`,
            };
          }
        }
        if ('oscProgress' in patch) {
          const nextOsc = patch.oscProgress !== false;
          const oscRes = applyOscProgressMode?.(nextOsc);
          if (oscRes?.envOverride) {
            customNoticeOverride = {
              level: 'info',
              text: `Taskbar Progress (OSC 9;4): ${nextOsc ? 'ON' : 'OFF'} (saved; overridden this session by HM_OSC_PROGRESS=${oscRes.envOverride})`,
            };
          } else if (oscRes?.override?.locked) {
            customNoticeOverride = {
              level: 'info',
              text: `Taskbar Progress (OSC 9;4): ${nextOsc ? 'ON' : 'OFF'} (saved; disabled this session by ${oscRes.override.source})`,
            };
          }
        }
        if ('networkTimeout' in patch) {
          const nextTimeout = typeof patch.networkTimeout === 'number' ? patch.networkTimeout : null;
          const timeoutOv = applyNetworkTimeoutConfig?.(nextTimeout);
          if (timeoutOv?.locked) {
            customNoticeOverride = {
              level: 'info',
              text: `Network Timeout: ${formatNetworkTimeout(nextTimeout)} (saved; overridden this session by ${timeoutOv.source}=${formatNetworkTimeout(timeoutOv.ms)})`,
            };
          }
        }
        if ('offlineMode' in patch) {
          const nextOffline = patch.offlineMode === true;
          const offlineOv = applyOfflineModeConfig?.(nextOffline);
          if (offlineOv?.locked) {
            customNoticeOverride = {
              level: 'info',
              text: `Offline Mode: ${nextOffline ? 'ON' : 'OFF'} (saved; overridden this session by ${offlineOv.source})`,
            };
          }
        }
        if ('useGithubToken' in patch) {
          const nextUseGh = patch.useGithubToken !== false;
          const ghOv = applyUseGithubTokenConfig?.(nextUseGh);
          if (ghOv?.locked) {
            customNoticeOverride = {
              level: 'info',
              text: `Use Shell GitHub Token: ${nextUseGh ? 'ON' : 'OFF'} (saved; overridden this session by ${ghOv.source})`,
            };
          }
        }
        if ('icons' in patch) {
          const nextIcon = resolveEffectiveIconWithOverrides(patch.icons, { ignoreOverrides: true });
          setIconMode(nextIcon.mode);
          state.iconInfo = nextIcon;
        }
        if ('discoverLimitPerCategory' in patch) {
          state.discoverLimit =
            typeof patch.discoverLimitPerCategory === 'number'
              ? patch.discoverLimitPerCategory
              : DEFAULT_CONFIG.discoverLimitPerCategory;
        }
        if ('discoverCategoryBreakdown' in patch) {
          state.discoverCategoryBreakdown = Boolean(patch.discoverCategoryBreakdown);
          if (!state.discoverCategoryBreakdown) {
            state.discoverSubCategory = 'all';
            state.discoverSkillCategory = 'all';
            state.subCategoryScroll = null;
            state.skillCategoryScroll = null;
          }
        }
        if ('theme' in patch && patch.theme) {
          setTheme(patch.theme);
        }
        if ('detectDesktopApps' in patch) {
          actions.applyDetectDesktopAppsTransition(Boolean(patch.detectDesktopApps));
        }
        if ('registryUrl' in patch) {
          state.statusMessage = patch.registryUrl
            ? `Registry URL updated: ${redactRegistryUrl(patch.registryUrl)}`
            : 'Registry URL reset to default';
          refreshDiscoverCatalog(true).catch(() => {});
        }
        if ('pinnedVersions' in patch || 'ignoredHarnesses' in patch) {
          const baseCfg = res.config || loadConfig();
          applyConfigPinsAndIgnores(state.harnesses, {
            pinnedVersions: patch.pinnedVersions ?? baseCfg.pinnedVersions ?? {},
            ignoredHarnesses: patch.ignoredHarnesses ?? baseCfg.ignoredHarnesses ?? [],
          });
          refreshAll(false).catch(() => {});
        }
        applyConfigState(res.config || loadConfig(), {
          clearSessionViewOverride: 'viewMode' in patch,
          clearSessionIconOverride: 'icons' in patch,
          clearSessionMouseOverride: 'mouse' in patch,
          clearSessionThemeOverride: 'theme' in patch,
        });
      },
      onResetAll: () => {
        lastSaveFailed = false;
        backupWarning = null;
        customNoticeOverride = null;
        let expectedHash;
        const extractBackupId = (snap) => {
          const entry = snap?.ok && snap.snapshot?.entries?.find((e) => e.kind === 'file');
          if (!entry || !snap.snapshot.id) return null;
          expectedHash = entry.sha256;
          return snap.snapshot.id;
        };
        let backupRequired = false;
        // The window that confirmed, not whichever is open when an async backup finishes.
        const resetSession = state.settingsModal || state;
        // Decided now: only a reset confirmed after the warning was shown may skip the backup.
        const overrideArmed = resetBlockedFor === resetSession;
        const applyResetAfterBackup = (resetBackupId, { emitNotice = false } = {}) => {
          if (runtime.exited) return;
          // A failed safety backup blocks the reset once; resetting again is the explicit override (#259).
          if (backupRequired && !resetBackupId && !overrideArmed) {
            resetBlockedFor = resetSession;
            lastSaveFailed = true;
            if (state.settingsModal) {
              reloadSettingsSnapshot();
            }
            setNotice('warn', 'Backup failed; settings were not reset. Reset again to proceed without a backup.');
            render();
            return;
          }
          resetBlockedFor = null;
          const resetConfig = { ...DEFAULT_CONFIG, lastSeenVersion: state.appVersion };
          const res = replacePersistedConfig(resetConfig, expectedHash, resetBackupId);
          if (!res?.ok) {
            lastSaveFailed = true;
            if (state.settingsModal) {
              const reloaded = reloadSettingsSnapshot();
              applyNoColorMode?.(reloaded.noColor === true);
              applyOscProgressMode?.(reloaded.oscProgress !== false);
              applyNetworkTimeoutConfig?.(reloaded.networkTimeout ?? null);
              applyOfflineModeConfig?.(reloaded.offlineMode === true);
              applyUseGithubTokenConfig?.(reloaded.useGithubToken !== false);
              resetFrameBuffer?.();
            }
            if (emitNotice) render();
            return;
          }
          const noticeText = resetBackupId
            ? `Reset all settings to defaults (backup: ${resetBackupId})`
            : 'Reset all settings to defaults';
          if (emitNotice) {
            setNotice('ok', redactUrlsInNoticeText(noticeText));
          } else if (resetBackupId) {
            customNoticeOverride = {
              level: 'ok',
              text: noticeText,
            };
          }
          setTheme(DEFAULT_CONFIG.theme);
          applyNoColorMode?.(Boolean(DEFAULT_CONFIG.noColor));
          applyOscProgressMode?.(DEFAULT_CONFIG.oscProgress !== false);
          applyNetworkTimeoutConfig?.(DEFAULT_CONFIG.networkTimeout ?? null);
          applyOfflineModeConfig?.(Boolean(DEFAULT_CONFIG.offlineMode));
          applyUseGithubTokenConfig?.(DEFAULT_CONFIG.useGithubToken !== false);
          resetFrameBuffer?.();
          const nextIcon = resolveEffectiveIconWithOverrides(DEFAULT_CONFIG.icons, { ignoreOverrides: true });
          setIconMode(nextIcon.mode);
          state.iconInfo = nextIcon;
          state.mouseEnabled = Boolean(DEFAULT_CONFIG.mouse);
          applyMouseMode(state.mouseEnabled);
          state.discoverLimit = DEFAULT_CONFIG.discoverLimitPerCategory;
          state.discoverCategoryBreakdown = Boolean(DEFAULT_CONFIG.discoverCategoryBreakdown);
          desktopToggleTracker.invalidate();
          state.detectDesktopApps = Boolean(DEFAULT_CONFIG.detectDesktopApps);
          state.tempRevealedTab = null;
          applyConfigPinsAndIgnores(state.harnesses, res.config || resetConfig);
          applyConfigState(res.config || resetConfig, { clearAllClearableOverrides: true });
          if (emitNotice) render();
          refreshAll(false).catch(() => {});
        };

        // Async first: the sync variant prunes the whole store on the TUI thread.
        const backupFn =
          typeof createPreMutationBackupAsync === 'function'
            ? createPreMutationBackupAsync
            : typeof createPreMutationBackup === 'function'
              ? createPreMutationBackup
              : null;
        let resetBackupId = null;
        if (backupFn) {
          try {
            const cfgPath = getConfigPath();
            const resetBackupTarget = resolveExistingConfigFile(cfgPath);
            if (!resetBackupTarget) expectedHash = null;
            if (resetBackupTarget) {
              backupRequired = true;
              const snapOrPromise = backupFn('config-reset', [resetBackupTarget], {
                note: 'Automatic backup before TUI Reset All Settings',
                lockTimeoutMs: 0,
                requiredPaths: [resetBackupTarget],
                fileTargets: [resetBackupTarget],
              });
              if (snapOrPromise && typeof snapOrPromise.then === 'function') {
                // Defer the immediate generic notice from handleSettingsModalKey until backup + reset finish.
                lastSaveFailed = true;
                return snapOrPromise
                  .then((snap) => extractBackupId(snap))
                  .catch(() => null)
                  .then((asyncBackupId) => {
                    lastSaveFailed = false;
                    applyResetAfterBackup(asyncBackupId, { emitNotice: true });
                  });
              }
              resetBackupId = extractBackupId(snapOrPromise);
            }
          } catch {
            // Handled by the `backupRequired` gate in applyResetAfterBackup.
          }
        }
        applyResetAfterBackup(resetBackupId, { emitNotice: false });
      },
      onOpenThemeSelector: () => openThemeSelector(),
      onOpenWelcome: () => openWelcomeModal('manual'),
      onOpenAdvisor: () => actions.openAdvisorModal?.(),
      onClearLocalData: () => applyClearLocalData({ state, resetDoctor: core.resetKnowledgeDoctor, cancelActiveRefreshes, invalidateCatalogTracker, invalidateInventory, rebuildDiscoverCatalog, setNotice, render, trackAdvisorOp: core?.trackAdvisorOp }),
      onOpenAbout: () => actions.openAboutModal(),
      onOpenConfigFile: () => {
        const cfgPath = getConfigPath();
        const exists = fs.existsSync(cfgPath);
        openExternalTarget(exists ? cfgPath : path.dirname(cfgPath), exists);
        setNotice('info', exists ? `Revealed ${cfgPath}` : `Opened ${path.dirname(cfgPath)}`);
      },
      onClose: () => { state.settingsModal = null; },
      onNotice: (level, text) => {
        if (lastSaveFailed) return;
        if (backupWarning) {
          const text = [backupWarning, customNoticeOverride?.text].filter(Boolean).join('. ');
          backupWarning = null;
          customNoticeOverride = null;
          setNotice('warn', redactUrlsInNoticeText(text));
          return;
        }
        if (customNoticeOverride) {
          const override = customNoticeOverride;
          customNoticeOverride = null;
          setNotice(override.level, redactUrlsInNoticeText(override.text));
          return;
        }
        setNotice(level, redactUrlsInNoticeText(text));
      },
    };
    return callbacks;
  }

  return {
    openThemeSelector,
    resolveEffectiveIconWithOverrides,
    openSettingsModal,
    openWelcomeModal,
    previewThemeIndex,
    saveSelectedTheme,
    cancelThemeSelector,
    normalizeSectionFilter,
    switchToTab,
    toggleViewModeAction,
    toggleDensityAction,
    toggleReducedMotionAction,
    cycleIconModeAction,
    getWelcomeCallbacks,
    toggleMouseAction,
    getSettingsCallbacks,
  };
}

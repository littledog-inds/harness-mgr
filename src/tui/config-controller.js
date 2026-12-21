import { activeKnowledge } from '../knowledge-consumers.js';
import { canHover } from './hover-controller.js';
import { recordTuiActivity } from './actions.js';
import { readRemoteControlConfig } from '../remote/policy.js';
import { createSkillUpdateWatcher } from './skill-update-drift.js';
import { getInputSource } from '../remote/capability.js';
import { buildDiscoverCatalog, detectWorkspaceRepoSignals } from '../discover.js';
import { getTabId, getVisibleTabs } from './state.js';
import { resolveEffectiveUi } from '../config.js';
import { getCacheDir } from '../platform.js';
import { readCacheWipeMarker } from '../fs-safe.js';
import { getSubscribedFeeds } from '../discover-feeds-config.js';

export class ConfigController {
  /** @param {import('./session.js').TuiSession} session */
  constructor(session) {
    this.session = session;
    // Record a user-driven config save in the persistent activity log (#255): key names only, never values.
    // Appearance toggles (view, density, theme, …) and internal bookkeeping keys are skipped so that routine
    // UI tweaks cannot push install/update/restore history out of the bounded log.
    this.UNLOGGED_CONFIG_KEYS = new Set([
      'lastSeenVersion',
      'welcomeSeenVersion',
      'viewMode',
      'density',
      'theme',
      'icons',
      'mouse',
      'hover',
      'noColor',
      'oscProgress',
      'reducedMotion',
      'showWhatsNew',
      'discoverLimitPerCategory',
      'ui',
    ]);
    this.appliedDiscoverJson = JSON.stringify(session.state.config?.discover || null);
    // A session that ever served remote input cannot switch the kill-switch back on: the keystrokes may be remote.
    this.isReenableBlocked = () => session.remoteRequested && readRemoteControlConfig().remoteControlEnabled === false;
    // View switching is navigation: from remote input it applies to this session and is never saved.
    this.SESSION_ONLY_REMOTE_KEYS = new Set(['viewMode', 'density']);
    // #584: hint (or auto-sync) stale harness skill copies after a skill update or lockfile refresh.
    this.skillUpdateWatcher = createSkillUpdateWatcher({
      state: session.state,
      setNotice: (level, text) => session.notices.setNotice(level, text),
      render: () => session.screen.render(),
      refreshAfterMutation: (target) => session.refresh.refreshAfterMutation(target),
    });
  }

  recordConfigActivity = (keys, res, summary, backupId = null) => {
    const { state } = this.session;
    const targets = (Array.isArray(keys) ? keys : []).filter((k) => !this.UNLOGGED_CONFIG_KEYS.has(k));
    if (Array.isArray(keys) && keys.length > 0 && targets.length === 0) return;
    recordTuiActivity(
      {
        action: 'config',
        targets,
        outcome: res?.ok ? 'ok' : 'failed',
        summary,
        ...(backupId ? { backupId } : {}),
        ...(res?.ok ? {} : { error: res?.error || 'write error' }),
      },
      { config: res?.ok && res.config ? res.config : state.config }
    );
  };

  persistConfig = (patch, expectedFields = undefined) => {
    const { passedRemoteOpts, state, notices, remoteRequested, remote, lifecycle, screen } = this.session;
    const {
      snapshotSettingsSession: requestSettingsSnapshot,
      getSettingsSessionBackupId,
      saveConfig,
      loadConfig,
    } = this.session.services;
    const keys = Object.keys(patch || {});
    if (
      getInputSource() === 'remote' &&
      passedRemoteOpts?.allowMutations !== true &&
      keys.length > 0 &&
      keys.every((k) => this.SESSION_ONLY_REMOTE_KEYS.has(k))
    ) {
      state.config = { ...state.config, ...patch };
      return { ok: true, config: state.config, path: '', sessionOnly: true };
    }
    if (patch?.remoteControlEnabled === true && this.isReenableBlocked()) {
      const error =
        'Remote control cannot be re-enabled from a remote session; run `hm config remote-control on` in a local shell.';
      notices.setNotice('error', error);
      return { ok: false, code: 'REMOTE_SESSION', error, config: state.config, path: '' };
    }
    // Covers shortcuts too (view, density, icons); one snapshot per Preferences window or session.
    const sessionObj = state.settingsModal || state;
    const backup = requestSettingsSnapshot?.(sessionObj);
    const settingsBackupId =
      backup?.backupId ||
      backup?.snapshot?.id ||
      getSettingsSessionBackupId?.(sessionObj) ||
      requestSettingsSnapshot?.getBackupId?.(sessionObj) ||
      null;
    const res = saveConfig(patch, { keepRemoteDisabled: remoteRequested, expectedFields });
    if (res?.ok && res.config?.remoteControlEnabled === false) {
      remote.stopRemoteControl('Remote control disabled');
    }
    this.recordConfigActivity(Object.keys(patch || {}), res, 'Preferences saved', settingsBackupId);
    if (!res?.ok) {
      const codePart = res?.code ? ` (${res.code})` : '';
      notices.setNotice('error', `Failed to save config${codePart}: ${res?.error || 'write error'}`);
    } else {
      state.config = res.config || loadConfig();
      if (backup?.ok === false) {
        // After the caller's own success notice, which would otherwise hide this one.
        queueMicrotask(() => {
          if (lifecycle.exited) return;
          notices.setNotice('warn', `Saved, but the settings backup failed: ${backup.error}`);
          screen.render();
        });
      }
    }
    return res;
  };

  replacePersistedConfig = (nextConfig, expectedHash = undefined, backupId = null) => {
    const { remoteRequested, remote, notices, state } = this.session;
    const { replaceConfigSafe, loadConfig } = this.session.services;
    // "Reset all" restores defaults, which must not quietly turn remote control back on.
    const res = replaceConfigSafe(nextConfig, { keepRemoteDisabled: remoteRequested, expectedHash });
    if (res?.ok && res.config?.remoteControlEnabled === false) {
      remote.stopRemoteControl('Remote control disabled');
    }
    this.recordConfigActivity([], res, 'Preferences reset', backupId);
    if (!res?.ok) {
      const codePart = res?.code ? ` (${res.code})` : '';
      notices.setNotice('error', `Failed to reset config${codePart}: ${res?.error || 'write error'}`);
    } else {
      state.config = res.config || loadConfig();
    }
    return res;
  };

  rebuildDiscoverCatalog = () => {
    const { state, rawServices, services } = this.session;
    if (state.repoSignals === undefined && rawServices.discoverOptions?.hostProbes !== false) {
      state.repoSignals = detectWorkspaceRepoSignals(state.cwd || process.cwd(), rawServices.discoverOptions);
    }
    const wipeMarker = readCacheWipeMarker(getCacheDir());
    if (state.discoverFeedWipeMarker !== wipeMarker) {
      if (state.discoverFeedWipeMarker !== undefined) {
        state.discoverFeedSnapshots = {};
      }
      state.discoverFeedWipeMarker = wipeMarker;
    }
    const hasSnaps = state.discoverFeedSnapshots && Object.keys(state.discoverFeedSnapshots).length > 0;
    const feedSnapshots = hasSnaps
      ? state.discoverFeedSnapshots
      : (typeof services?.loadCachedSubscribedFeedSnapshots === 'function' ? services.loadCachedSubscribedFeedSnapshots(state.config) : {});
    if (!hasSnaps && feedSnapshots && Object.keys(feedSnapshots).length > 0) {
      state.discoverFeedSnapshots = feedSnapshots;
    }
    state.knowledgeDeprecations = activeKnowledge().deprecations || [];
    state.discoverCatalog = buildDiscoverCatalog(state, {
      registry: state.latestRemoteRegistry || undefined,
      config: state.config,
      feedSnapshots,
      includeFeeds: true,
      ...rawServices.discoverOptions,
    });
  };

  applyConfigState = (
    nextConfig,
    {
      clearSessionViewOverride = false,
      clearSessionIconOverride = false,
      clearSessionMouseOverride = false,
      clearSessionThemeOverride = false,
      clearAllClearableOverrides = false,
    } = {}
  ) => {
    const { state, screen } = this.session;
    const prevTabId = getTabId(state.tab, state);
    const nextOverrides = { ...state.sessionUiOverrides };
    let overridesChanged = false;
    if ((clearSessionViewOverride || clearAllClearableOverrides) && nextOverrides.viewMode) {
      nextOverrides.viewMode = null;
      nextOverrides.viewModeSource = null;
      overridesChanged = true;
    }
    if (
      (clearSessionIconOverride || clearAllClearableOverrides) &&
      (nextOverrides.icons || nextOverrides.iconOverride || !nextOverrides.iconsCleared)
    ) {
      if (nextOverrides.icons || nextOverrides.iconOverride || clearSessionIconOverride || clearAllClearableOverrides) {
        nextOverrides.icons = null;
        nextOverrides.iconOverride = null;
        nextOverrides.iconsSource = null;
        nextOverrides.iconsCleared = true;
        overridesChanged = true;
      }
    }
    if ((clearSessionMouseOverride || clearAllClearableOverrides) && typeof nextOverrides.mouse === 'boolean') {
      nextOverrides.mouse = null;
      nextOverrides.mouseSource = null;
      overridesChanged = true;
    }
    if ((clearSessionThemeOverride || clearAllClearableOverrides) && nextOverrides.theme) {
      nextOverrides.theme = null;
      nextOverrides.themeSource = null;
      overridesChanged = true;
    }
    if (overridesChanged) {
      state.sessionUiOverrides = nextOverrides;
    }
    const nextDiscoverJson = JSON.stringify(nextConfig?.discover || null);
    state.config = nextConfig;
    state.effectiveUi = resolveEffectiveUi(state.config, state.sessionUiOverrides);
    if (nextDiscoverJson !== this.appliedDiscoverJson) {
      this.appliedDiscoverJson = nextDiscoverJson;
      state.discoverFeedGen = (state.discoverFeedGen || 0) + 1;
      if (state._discoverFeedRefreshAc) {
        state._discoverFeedRefreshAc.abort();
        state._discoverFeedRefreshAc = null;
      }
      const subs = getSubscribedFeeds(nextConfig);
      if (state.discoverFeedFilter && state.discoverFeedFilter !== 'all' && !subs.some((f) => f.id === state.discoverFeedFilter)) {
        state.discoverFeedFilter = 'all';
        state.discoverFeedScroll = null;
      }
      const loadCached = this.session.services?.loadCachedSubscribedFeedSnapshots;
      state.discoverFeedSnapshots = typeof loadCached === 'function' ? loadCached(nextConfig) : {};
      this.rebuildDiscoverCatalog();
    }
    if (this.session.lifecycle.hoverEnabled !== canHover(this.session)) this.session.lifecycle.applyMouseMode(state.mouseEnabled);

    if (state.tempRevealedTab && state.effectiveUi.visibleTabIds.includes(state.tempRevealedTab)) {
      state.tempRevealedTab = null;
    }

    const vis = getVisibleTabs(state);
    const nextIdx = vis.findIndex((t) => t.id === prevTabId);
    state.tab = nextIdx >= 0 ? nextIdx : 0;
    if (nextIdx < 0) {
      state.tempRevealedTab = null;
      state.detailPopup = null;
      screen.recordTabVisit?.(vis[0]?.id || null, prevTabId);
    }
    state.inspectorScroll = 0;

    if (state.settingsModal) {
      state.settingsModal.sessionOverrides = { ...state.sessionUiOverrides };
      state.settingsModal.activeIconMode = state.iconInfo?.mode || null;
    }
    screen.updateSpinnerLifecycle();
  };
}

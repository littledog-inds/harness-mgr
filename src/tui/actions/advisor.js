// TUI action controller: settings advisor

import { setIconMode, setTheme } from '../../ansi.js';
import { applyHmRecommendations, dismissAdvisorUpgradeNotice } from '../../advisor.js';
import { createAdvisorModalState } from '../advisor.js';

/**
 * Settings advisor modal & new-release notice actions.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx
 */
export function createAdvisorActions(ctx) {
  const { state, services, core, actions } = ctx;
  const { loadConfig, resolveIconMode } = services;
  const {
    stdout,
    env = process.env,
    iconOverride = null,
    applyOscProgressMode,
    applyUseGithubTokenConfig,
    resetFrameBuffer,
    triggerExit,
    setNotice,
    persistConfig,
    applyConfigState,
    render,
  } = core;

  function openAdvisorModal({ onlyNew = false, includeDecided = false, catalog = null } = {}) {
    state.filtering = false;
    state.settingsModal = null;
    state.welcomeModal = null;
    state.paletteModal = null;
    state.detailPopup = null;
    const freshCfg = loadConfig();
    state.config = freshCfg;
    state.advisorModal = createAdvisorModalState({
      config: freshCfg,
      env,
      onlyNew: Boolean(onlyNew),
      includeDecided: Boolean(includeDecided),
      version: state.appVersion,
      catalog,
    });
    render();
  }

  function applyLiveEffects(patch) {
    if ('theme' in patch && patch.theme) setTheme(patch.theme);
    if ('icons' in patch) {
      const nextIcon = resolveIconMode(patch.icons, iconOverride, { env, stdout, ignoreEnv: true });
      setIconMode(nextIcon.mode);
      state.iconInfo = nextIcon;
    }
    if ('oscProgress' in patch) applyOscProgressMode?.(patch.oscProgress !== false);
    if ('useGithubToken' in patch) applyUseGithubTokenConfig?.(patch.useGithubToken !== false);
    if ('detectDesktopApps' in patch) actions.applyDetectDesktopAppsTransition?.(Boolean(patch.detectDesktopApps));
    resetFrameBuffer?.();
  }

  function getAdvisorCallbacks() {
    return {
      onSave: (decisions, { markReviewed = true } = {}) => {
        const am = state.advisorModal;
        const preBackup = decisions?.length ? services.snapshotSettingsSession?.(am || state) : null;
        const res = applyHmRecommendations(decisions, {
          config: am?.configSnapshot || state.config,
          version: state.appVersion,
          markReviewed,
          catalog: am?.catalog || null,
          saveConfigFn: (patch) => persistConfig(patch),
        });
        state.advisorModal = null;
        if (!res?.ok) {
          setNotice('warn', `Could not save settings advisor changes: ${res?.error || 'write error'}`);
          render();
          return;
        }
        if (res.wrote) {
          applyLiveEffects(res.configPatch || {});
          applyConfigState(res.config || loadConfig(), {
            clearSessionViewOverride: 'viewMode' in (res.configPatch || {}),
            clearSessionThemeOverride: 'theme' in (res.configPatch || {}),
            clearSessionIconOverride: 'icons' in (res.configPatch || {}),
          });
          if (state.notice?.kind === 'advisor-upgrade') state.notice = null;
          const summary = res.changes.length > 0
            ? `Settings Advisor: applied ${res.changes.length} setting${res.changes.length === 1 ? '' : 's'} (${res.kept.length} kept, ${res.dismissed.length} dismissed)`
            : `Settings Advisor: saved ${res.kept.length + res.dismissed.length + res.applied.length} decision(s)`;
          setNotice('ok', summary);
          if (preBackup && typeof preBackup.then !== 'function' && !preBackup.ok) {
            setNotice('warn', `${summary} (pre-session backup failed: ${preBackup.error})`);
          }
        }
        render();
      },
      onCancel: () => {
        state.advisorModal = null;
        render();
      },
      onReviewAll: () => {
        openAdvisorModal({ onlyNew: false, includeDecided: true, catalog: state.advisorModal?.catalog || null });
      },
      onQuit: () => {
        triggerExit(0);
      },
    };
  }

  function dismissAdvisorNoticeAction() {
    const version = state.notice?.version || state.appVersion;
    state.notice = null;
    state.toast = null;
    const res = dismissAdvisorUpgradeNotice(version, {
      saveConfigFn: (patch) => services.saveConfigSafe(patch),
    });
    if (res?.ok && res.config) {
      applyConfigState(res.config);
    }
    render();
  }

  return {
    openAdvisorModal,
    getAdvisorCallbacks,
    dismissAdvisorNoticeAction,
  };
}

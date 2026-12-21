// TUI action controller: settings advisor

import { withApplyProgress } from '../apply-progress.js';
import { setIconMode, setTheme } from '../../ansi.js';
import {
  applyHarnessRecommendations,
  applyHmRecommendations,
  dismissAdvisorUpgradeNotice,
  extractDetectedHarnessIds,
  normalizeAdvisorScope,
} from '../../advisor.js';
import { createAdvisorModalState } from '../advisor.js';

function resolveAdvisorSaveNotice(res, harnessRes, preBackup) {
  if (!res?.ok) {
    if (harnessRes?.wrote && harnessRes.changes?.length > 0) {
      const changedFiles = [...new Set(harnessRes.changes.map((ch) => ch.displayPath))].join(', ');
      const backupSuffix = harnessRes.backupId ? ` (backup ${harnessRes.backupId})` : '';
      return {
        level: 'warn',
        text: `Could not save hm config.json (${res?.error || 'write error'}), but applied ${harnessRes.changes.length} external edit(s) to ${changedFiles}${backupSuffix}.`,
      };
    }
    return { level: 'warn', text: `Could not save settings advisor changes: ${res?.error || 'write error'}` };
  }
  if (harnessRes?.code === 'BACKUP_FAILED') {
    return {
      level: 'warn',
      text: `Settings Advisor: external harness edits aborted because backup failed (${harnessRes.error || 'backup error'}).`,
    };
  }
  const harnessFailed = Boolean(harnessRes && !harnessRes.ok);
  const extApplied = harnessRes?.changes?.length || 0;
  const totalApplied = (res.changes?.length || 0) + extApplied;
  if (harnessFailed && !res.wrote && extApplied === 0) {
    return { level: 'warn', text: `Settings Advisor: external harness edit failed: ${harnessRes.error || 'write error'}` };
  }
  if (!res.wrote && extApplied === 0) return null;
  const backupSuffix = harnessRes?.backupId ? ` (backup ${harnessRes.backupId})` : '';
  const summary =
    totalApplied > 0
      ? `Settings Advisor: applied ${totalApplied} setting${totalApplied === 1 ? '' : 's'}${backupSuffix}`
      : `Settings Advisor: saved ${(res.kept?.length || 0) + (res.dismissed?.length || 0) + (res.applied?.length || 0) + (harnessRes?.decisionRecords?.length || 0)} decision(s)`;
  if (harnessFailed) return { level: 'warn', text: `${summary} — some harness edits failed: ${harnessRes.error}` };
  if (preBackup && typeof preBackup.then !== 'function' && !preBackup.ok) {
    return { level: 'warn', text: `${summary} (pre-session backup failed: ${preBackup.error})` };
  }
  return { level: 'ok', text: summary };
}

async function snapshotAdvisorSettings(services, am, isCancelled) {
  const result = await services.snapshotSettingsSession?.(am);
  // A cold default service resolves to the loaded module, before it takes the snapshot.
  if (!isCancelled() && typeof result?.createSessionSnapshot === 'function') {
    return services.snapshotSettingsSession(am);
  }
  return result;
}

/**
 * Settings advisor modal & new-release / newly-detected-harness notice actions.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx
 */
export function createAdvisorActions(ctx) {
  const { state, runtime, services, core, actions } = ctx;
  const { loadConfig, resolveIconMode } = services;
  const {
    stdout,
    env = process.env,
    iconOverride = null,
    advisorAbortSignal = null,
    trackAdvisorOp = null,
    applyOscProgressMode,
    applyUseGithubTokenConfig,
    resetFrameBuffer,
    triggerExit,
    setNotice,
    persistConfig,
    applyConfigState,
    render,
  } = core;

  function openAdvisorModal({
    onlyNew = false,
    includeDecided = false,
    scope = 'all',
    catalog = null,
    harnessCatalog = null,
    homeDir = undefined,
    detectedHarnesses = undefined,
  } = {}) {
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
      scope: normalizeAdvisorScope(scope, 'all'),
      detectedHarnesses: detectedHarnesses !== undefined ? detectedHarnesses : state.harnesses,
      homeDir,
      version: state.appVersion,
      catalog,
      harnessCatalog,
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
      onSave: (decisions, { markReviewed = true, detectedHarnessIds = null } = {}) => {
        const am = state.advisorModal;
        if (!am || am.saving || state.applyProgress || runtime?.exited || advisorAbortSignal?.aborted) return;
        am.saving = true;
        const isCancelled = () => Boolean(runtime?.exited || advisorAbortSignal?.aborted);
        const runSave = withApplyProgress(ctx, 'Creating backup', async (setPhase) => {
          try {
            if (isCancelled()) return;
            const harnessEvalItems = (am.items || []).filter((r) => r.kind === 'harness');
            const harnessIdSet = new Set(harnessEvalItems.map((r) => r.id));
            const hmDecisions = (decisions || []).filter((d) => !harnessIdSet.has(d.id));
            const harnessDecisions = (decisions || []).filter((d) => harnessIdSet.has(d.id));

            const preBackup = hmDecisions.length ? await snapshotAdvisorSettings(services, am, isCancelled) : null;
            if (isCancelled()) return;
            const harnessRes =
              harnessDecisions.length > 0
                ? await applyHarnessRecommendations(harnessDecisions, harnessEvalItems, {
                    homeDir: am.homeDir,
                    configDir: services.configDir,
                    env,
                    confirmExternalWrites: true,
                    source: 'tui',
                    signal: advisorAbortSignal,
                    isCancelled,
                    harnessCatalog: am.harnessCatalog || null,
                    createBackupSnapshotFn: services.createBackupSnapshot && (async (opts) => {
                      const result = await services.createBackupSnapshot(opts);
                      if (result?.ok && !isCancelled()) setPhase('Applying changes');
                      return result;
                    }),
                  })
                : null;
            if (isCancelled() || harnessRes?.code === 'CANCELLED') return;

            const harnessFailed = Boolean(harnessRes && !harnessRes.ok);
            const allCompleted = markReviewed && !harnessFailed;
            const effectiveMarkReviewed = allCompleted && am.scope === 'all';
            const seenHarnesses =
              allCompleted && am.scope !== 'hm' ? detectedHarnessIds || am.detectedHarnessIds || [] : [];

            setPhase('Saving config');
            const res = applyHmRecommendations(hmDecisions, {
              config: am.configSnapshot || state.config,
              version: state.appVersion,
              markReviewed: effectiveMarkReviewed,
              catalog: am.catalog || null,
              extraDecisions: harnessRes?.decisionRecords || [],
              seenHarnesses,
              loadLatestConfigFn: () =>
                typeof services.loadConfigReadOnly === 'function' ? services.loadConfigReadOnly() : loadConfig(),
              saveConfigFn: (patch, saveOpts) => persistConfig(patch, saveOpts?.expectedFields),
            });
            if (isCancelled()) return;
            state.advisorModal = null;

            if (res?.ok && res.wrote) {
              applyLiveEffects(res.configPatch || {});
              applyConfigState(res.config || loadConfig(), {
                clearSessionViewOverride: 'viewMode' in (res.configPatch || {}),
                clearSessionThemeOverride: 'theme' in (res.configPatch || {}),
                clearSessionIconOverride: 'icons' in (res.configPatch || {}),
              });
              if (state.notice?.kind === 'advisor-upgrade') state.notice = null;
            }

            const notice = resolveAdvisorSaveNotice(res, harnessRes, preBackup);
            if (notice) setNotice(notice.level, notice.text);
          } catch (err) {
            if (isCancelled()) return;
            state.advisorModal = null;
            setNotice('warn', `Settings Advisor save failed: ${err?.message || 'unexpected error'}`);
          } finally {
            am.saving = false;
          }
        });
        trackAdvisorOp?.(runSave);
        return runSave;
      },
      onCancel: () => {
        state.advisorModal = null;
        render();
      },
      onReviewAll: () => {
        openAdvisorModal({
          onlyNew: false,
          includeDecided: true,
          scope: state.advisorModal?.scope || 'all',
          catalog: state.advisorModal?.catalog || null,
          harnessCatalog: state.advisorModal?.harnessCatalog || null,
          homeDir: state.advisorModal?.homeDir,
        });
      },
      onQuit: () => {
        triggerExit(0);
      },
    };
  }

  function dismissAdvisorNoticeAction() {
    const version = state.notice?.version || state.appVersion;
    const ignoredSet = new Set(
      (Array.isArray(state.config?.ignoredHarnesses) ? state.config.ignoredHarnesses : [])
        .map((id) => String(id || '').trim().toLowerCase())
        .filter(Boolean)
    );
    const dismissedHarnesses = [
      ...(Array.isArray(state.notice?.detectedHarnesses) ? state.notice.detectedHarnesses : []),
      ...extractDetectedHarnessIds(state.harnesses).filter((id) => !ignoredSet.has(id)),
    ];
    state.notice = null;
    state.toast = null;
    const readLatest = () =>
      typeof services.loadConfigReadOnly === 'function' ? services.loadConfigReadOnly() : loadConfig();
    const res = dismissAdvisorUpgradeNotice(version, {
      dismissedHarnesses,
      loadLatestConfigFn: readLatest,
      saveConfigFn: (patch, saveOpts) => services.saveConfigSafe(patch, saveOpts),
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

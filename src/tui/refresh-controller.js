import { isDeepStrictEqual } from 'node:util';
import { getCacheDir } from '../platform.js';
import { getActiveRegistry } from '../registry.js';
import { DEFAULT_REGISTRY_URL } from '../data-urls.js';
import { updateNotice } from '../data-version.js';
import { activeKnowledge } from '../knowledge-consumers.js';
import { refreshKnowledgeRows } from './knowledge-refresh.js';
import { isOfflineMode } from '../net.js';
import {
  createAsyncRequestTracker,
  applyConfigPinsAndIgnores,
  patchInventoryBucket,
  harnessRowSignature,
  markBucketFresh,
  markInventoryBucketStreamed,
  mergeSelfUpdate,
  oldestLatestCheckedAt,
  summarizeManualRefreshNotice,
  getTabId,
  resolveRefreshTarget,
  redactUrlsInNoticeText,
} from './state.js';
import { attachDesktopApps } from '../desktop.js';
import { attachProcessInfo } from '../processes.js';
import { loadDoctorWorkerModule } from './default-services.js';
import { maybeAttachAdvisorUpgradeNotice } from './advisor.js';
import { setMaxListeners } from 'node:events';

export class RefreshController {
  // Registry rendering and notices never wait for this independent cache.
  syncKnowledge(config, force, parentSignal = undefined, versionsOnly = false) {
    const { services, env, state, settings, screen, lifecycle, inventory } = this.session;
    const generation = this.catalogTracker.current();
    this.knowledgeController?.abort();
    this.knowledgeController = null;
    if (!services.refreshRemoteKnowledge || isOfflineMode({ env, configOffline: config.offlineMode })) return;
    const controller = new AbortController();
    this.knowledgeController = controller;
    let checkingVersions = false;
    const signal = parentSignal ? AbortSignal.any([controller.signal, parentSignal]) : controller.signal;
    const prior = activeKnowledge();
    this.lastHarnessRules ??= JSON.stringify(prior.harnesses || []);
    return Promise.resolve().then(() => !signal.aborted && services.refreshRemoteKnowledge({
      force, knowledgeUrl: config.knowledgeUrl, env, signal,
    })).then(result => {
      if (signal?.aborted || lifecycle.exited || !this.catalogTracker.isCurrent(generation)) return;
      if (result?.updateNotice) this.session.notices.setNotice('ok', result.updateNotice);
      const officialRegistry = !config.registryUrl || config.registryUrl === DEFAULT_REGISTRY_URL;
      const officialKnowledge = result?.ok && result.official;
      if (services.checkDataVersions && (officialKnowledge || officialRegistry)) {
        checkingVersions = true;
        void services.checkDataVersions({ env, signal }).then(remote => {
          if (!remote || signal.aborted || lifecycle.exited || !this.catalogTracker.isCurrent(generation)) return;
          // At startup the manifest can arrive before the upstream scans finish.
          const registry = officialRegistry && (state.latestRemoteRegistry ?? getActiveRegistry({
            registryUrl: DEFAULT_REGISTRY_URL, cacheDir: getCacheDir({ env }), readOnly: true,
          }));
          const message = (officialKnowledge && updateNotice(remote.knowledge, result.dataVersion))
            || (registry && updateNotice(remote.registry, registry.dataVersion));
          if (message) {
            this.session.notices.setNotice('info', message);
            screen.render();
          }
        }).catch(() => { /* Manifest failure leaves the local catalog usable. */ }).finally(() => {
          if (this.knowledgeController === controller) this.knowledgeController = null;
        });
      }
      if (!result?.ok || !result.resolved) result = { ...result, resolved: activeKnowledge(true) };
      if (!Array.isArray(result.resolved.harnesses)) return;
      const rules = JSON.stringify(result.resolved.harnesses);
      const updated = refreshKnowledgeRows(state, result.resolved.harnesses);
      if (updated || rules !== this.lastHarnessRules) state.knowledgeGeneration = (state.knowledgeGeneration || 0) + 1;
      this.lastHarnessRules = rules;
      settings.rebuildDiscoverCatalog();
      const rulesChanged = ['doctor', 'runtimeRequirements'].some(key =>
        JSON.stringify(prior[key]) !== JSON.stringify(result.resolved[key]));
      if (rulesChanged && versionsOnly && inventory.cachedFsDoctor) {
        inventory.cachedFsDoctor = { ...inventory.cachedFsDoctor, knowledgeStale: true };
      }
      if (rulesChanged && !versionsOnly) {
        inventory.cachedFsDoctor = null;
        inventory.doctorFsReady = false;
      }
      inventory.recomputeDoctorDiagnostics();
      screen.render();
      if (rulesChanged && !versionsOnly) return inventory.runOffThreadDoctorForRefresh?.(this.refreshTracker.current(), signal);
    }).catch(() => { /* Background refresh is best effort. */ }).finally(() => {
      if (!checkingVersions && this.knowledgeController === controller) this.knowledgeController = null;
    });
  }

  /** @param {import('./session.js').TuiSession} session */
  constructor(session) {
    this.session = session;
    this.knowledgeController = null;
    this.lastHarnessRules = null;
    this.versionsController = null;
    this.refreshTracker = createAsyncRequestTracker();
    this.bgHydrationTracker = createAsyncRequestTracker();
    this.releaseNotesTracker = createAsyncRequestTracker();
    this.wslScanTracker = createAsyncRequestTracker();
    // Shared monotonic registry-fetch generation tracker between refreshAll() and refreshDiscoverCatalog()
    this.catalogTracker = createAsyncRequestTracker();
    this.desktopToggleTracker = createAsyncRequestTracker();
    this.refreshAbortController = null;
    this.bgHydrationController = null;
    /** @type {Promise<unknown>} */
    this.bgHydrationPromise = Promise.resolve();
    this.activeRefreshPromise = null;
    // In-flight targeted refreshes (#266). A full refresh or exit aborts them: its scan covers their rows.
    this.targetRefreshControllers = new Set();
    this.yieldToEventLoop = (signal) =>
      new Promise(
        /** @param {(value?: any) => void} resolve */ (resolve) => {
          if (session.lifecycle.exited || signal?.aborted) {
            resolve();
            return;
          }
          const handle = setImmediate(() => {
            if (signal) {
              try {
                signal.removeEventListener?.('abort', onAbort);
              } catch {
                /* The settled operation no longer depends on this listener. */
              }
            }
            resolve();
          });
          const onAbort = () => {
            clearImmediate(handle);
            resolve();
          };
          signal?.addEventListener?.('abort', onAbort, { once: true });
        }
      );
  }

  cancelRefreshAbort = () => {
    this.knowledgeController?.abort();
    this.knowledgeController = null;
    if (this.refreshAbortController) {
      try {
        this.refreshAbortController.abort();
      } catch {
        /* Continue cleanup even if a cancellation listener fails. */
      }
      this.refreshAbortController = null;
    }
    for (const ctrl of this.targetRefreshControllers) {
      try {
        ctrl.abort();
      } catch {
        /* Continue cleanup even if a cancellation listener fails. */
      }
    }
    this.targetRefreshControllers.clear();
  };

  cancelBackgroundHydration = () => {
    const { inventory } = this.session;
    this.bgHydrationTracker.invalidate();
    inventory.doctorRunner?.cancel();
    if (this.bgHydrationController) {
      try {
        this.bgHydrationController.abort();
      } catch {
        /* Continue cleanup even if a cancellation listener fails. */
      }
      this.bgHydrationController = null;
    }
  };

  reconcileConfigPinsAndIgnores = (harnesses, cfg = null) => {
    const { state } = this.session;
    const latestCfg = cfg || this.session.services.loadConfig();
    applyConfigPinsAndIgnores(harnesses, latestCfg);
    if (state.config && typeof state.config === 'object' && latestCfg && typeof latestCfg === 'object') {
      state.config = {
        ...state.config,
        pinnedVersions: latestCfg.pinnedVersions,
        ignoredHarnesses: latestCfg.ignoredHarnesses,
        advisorDecisions: latestCfg.advisorDecisions,
        advisorLastReviewedVersion: latestCfg.advisorLastReviewedVersion,
        advisorNoticeDismissedVersion: latestCfg.advisorNoticeDismissedVersion,
        advisorNoticeDismissedHarnesses: latestCfg.advisorNoticeDismissedHarnesses,
        advisorSeenHarnesses: latestCfg.advisorSeenHarnesses,
      };
    }
    return latestCfg;
  };

  streamHostInventory = async ({ isRefreshCurrent, bypassCaches, inventoryGen, signal, refreshCfg = null }) => {
    const { state, inventory, settings, screen, configExisted, stdin, stdout, isCi, appVersion, env } = this.session;
    const { scanHostHarnesses, listWslDistros, scanInstalledUtilitiesAsync } = this.session.services;
    let harnesses = null;
    const harnessTask = (async () => {
      let generation, res;
      do {
        generation = state.knowledgeGeneration;
        res = await (bypassCaches ? scanHostHarnesses({ bypassVersionCache: true }) : scanHostHarnesses());
        if (!isRefreshCurrent()) return;
      } while (generation !== state.knowledgeGeneration);
      if (!Array.isArray(res?.harnesses)) throw new Error('host scan returned no harness list');
      const scanned = res.harnesses;
      if (state.detectDesktopApps && state.desktopInfo) {
        attachDesktopApps(scanned, state.desktopInfo);
      } else {
        attachDesktopApps(scanned, null);
      }
      if (state.processInfo) {
        attachProcessInfo(scanned, state.detectDesktopApps ? state.desktopInfo : null, state.processInfo);
      }
      const latestRefreshCfg = this.reconcileConfigPinsAndIgnores(scanned, refreshCfg);
      // Harness rows carry attached desktop/process objects: compare the scan identity only and always take the live rows.
      harnesses = patchInventoryBucket(state, 'harnesses', state.harnesses, scanned, {
        signatureOf: harnessRowSignature,
        reuseUnchanged: false,
      }).items;
      state.harnesses = harnesses;
      markBucketFresh(state, 'local');
      inventory.refreshInventoryStale();
      if (inventoryGen === inventory.inventoryGeneration) inventory.inventoryLive.harnesses = harnesses;
      state.artifacts = Array.isArray(res?.artifacts) ? res.artifacts : [];
      if (state.settingsModal) {
        inventory.syncSettingsHarnessesSafe(state.settingsModal, state.harnesses);
      }
      await loadDoctorWorkerModule();
      if (!isRefreshCurrent()) return;
      inventory.recomputeDoctorDiagnostics();
      // Always rebuild Discover from (latestRemoteRegistry, latest host inventory) when a fresh host scan commits
      settings.rebuildDiscoverCatalog();
      const hasPersistedAdvisorBaseline = Boolean(
        latestRefreshCfg?.advisorLastReviewedVersion ||
          (Array.isArray(latestRefreshCfg?.advisorSeenHarnesses) && latestRefreshCfg.advisorSeenHarnesses.length > 0)
      );
      const noticeEligible = Boolean(configExisted || hasPersistedAdvisorBaseline);
      if (noticeEligible && stdin?.isTTY && stdout?.isTTY && !isCi) {
        maybeAttachAdvisorUpgradeNotice(state, latestRefreshCfg, appVersion, env, noticeEligible, null, null, state.harnesses);
      }
      state.loading = false;
      screen.render();
    })();
    const wslListTask = Promise.resolve(listWslDistros({ signal })).then((wslInfo) => {
      if (!isRefreshCurrent()) return;
      state.wslInfo = wslInfo;
      markInventoryBucketStreamed(state, 'wsl');
      screen.render();
    });
    const utilityTask = Promise.resolve(
      scanInstalledUtilitiesAsync({
        registry: state.latestRemoteRegistry || undefined,
        probeVersions: true,
        signal,
        ...(bypassCaches ? { useVersionCache: false } : {}),
      })
    ).then((utilities) => {
      if (!isRefreshCurrent()) return;
      if (!Array.isArray(utilities)) throw new Error('utility scan returned no list');
      state.utilities = patchInventoryBucket(state, 'utilities', state.utilities, utilities).items;
      if (inventoryGen === inventory.inventoryGeneration) inventory.inventoryLive.utilities = state.utilities;
      inventory.refreshInventoryStale();
      inventory.recomputeDoctorDiagnostics();
      settings.rebuildDiscoverCatalog();
      screen.render();
    });
    const scans = [harnessTask, wslListTask, utilityTask];
    try {
      await Promise.all(scans);
    } catch (firstError) {
      // Keep the first failure, but don't finish while another scan can still replace rows.
      await Promise.allSettled(scans);
      throw firstError;
    }
    return harnesses;
  };

  refreshUpstream = async ({ localOnly, catalogGen, forceOnline, signal, reqId, footprintTask, inventoryGen, refreshCfg = null }) => {
    const { hydrateFromVersionCache, state, env, lifecycle, inventory, settings } = this.session;
    const {
      loadConfig,
      checkUtilityLatestVersions,
      checkLatestVersions,
      checkSelfUpdate,
      refreshRemoteRegistry,
      refreshSubscribedFeeds,
      scanInstalledUtilitiesAsync,
    } = this.session.services;
    const activeCfg = refreshCfg || loadConfig();
    const shouldRefreshCatalog = !localOnly && this.catalogTracker.isCurrent(catalogGen);
    const knowledge = shouldRefreshCatalog && this.syncKnowledge(activeCfg, forceOnline, signal);
    const startFeedGen = state.discoverFeedGen || 0;
    let regRes = null;
    let regError = null;
    if (localOnly) {
      // Zero network: upstream versions come from version-cache.json, the registry and self-update stay as they are.
      hydrateFromVersionCache(state.harnesses);
      await Promise.all([footprintTask, checkUtilityLatestVersions(state.utilities, { cacheOnly: true })]);
    }
    await Promise.all(
      localOnly
        ? []
        : [
            footprintTask,
            Promise.resolve(knowledge).then(() => {
              if (!signal?.aborted && this.refreshTracker.isCurrent(reqId))
                return this.checkHostVersions(checkLatestVersions, { force: forceOnline, env, signal });
            }),
            checkUtilityLatestVersions(state.utilities, { force: forceOnline, env, signal }),
            checkSelfUpdate({ force: forceOnline, env }).then((su) => {
              if (!lifecycle.exited && this.refreshTracker.isCurrent(reqId))
                state.selfUpdate = mergeSelfUpdate(state.selfUpdate, su);
            }),
            shouldRefreshCatalog
              ? refreshRemoteRegistry({ force: forceOnline, registryUrl: activeCfg.registryUrl || undefined, env })
                  .then((r) => {
                    regRes = r;
                  })
                  .catch((err) => {
                    regError = err;
                  })
              : Promise.resolve(),
            shouldRefreshCatalog && typeof refreshSubscribedFeeds === 'function'
              ? refreshSubscribedFeeds(activeCfg, { force: forceOnline, env, signal })
                  .then((fr) => {
                    if (
                      !lifecycle.exited &&
                      !signal.aborted &&
                      this.refreshTracker.isCurrent(reqId) &&
                      (state.discoverFeedGen || 0) === startFeedGen &&
                      fr?.snapshots
                    ) {
                      state.discoverFeedSnapshots = fr.snapshots;
                    }
                  })
                  .catch((err) => {
                    void err;
                  })
              : Promise.resolve(),
          ]
    );
    if (lifecycle.exited || signal.aborted || !this.refreshTracker.isCurrent(reqId)) return;
    if (!localOnly) {
      markInventoryBucketStreamed(state, 'versions');
      const hasFreshVersion = state.harnesses.some((h) => h?.latestCheckStatus === 'fresh');
      const hasOfflineVersion = state.harnesses.some((h) => h?.latestCheckStatus === 'offline');
      if (hasFreshVersion) {
        markBucketFresh(state, 'versions', forceOnline ? Date.now() : oldestLatestCheckedAt(state.harnesses));
      } else if (!hasOfflineVersion) {
        markBucketFresh(state, 'versions', oldestLatestCheckedAt(state.harnesses));
      }
    }
    this.reconcileConfigPinsAndIgnores(state.harnesses, activeCfg);
    if (state.settingsModal) {
      inventory.syncSettingsHarnessesSafe(state.settingsModal, state.harnesses);
    }
    if (shouldRefreshCatalog && this.catalogTracker.isCurrent(catalogGen)) {
      if (regRes?.registry) {
        state.latestRemoteRegistry = regRes.registry;
        if (regRes.updateNotice) this.session.notices.setNotice('ok', regRes.updateNotice);
        if (regRes.ok && !regRes.cached) {
          const refreshedUtils = await scanInstalledUtilitiesAsync({
            registry: regRes.registry,
            installedHarnesses: state.harnesses,
            probeVersions: true,
            env,
            signal,
          });
          if (
            lifecycle.exited ||
            signal.aborted ||
            !this.refreshTracker.isCurrent(reqId) ||
            !this.catalogTracker.isCurrent(catalogGen)
          )
            return;
          await checkUtilityLatestVersions(refreshedUtils, { force: forceOnline, env, signal });
          if (
            lifecycle.exited ||
            signal.aborted ||
            !this.refreshTracker.isCurrent(reqId) ||
            !this.catalogTracker.isCurrent(catalogGen)
          )
            return;
          state.utilities = patchInventoryBucket(state, 'utilities', state.utilities, refreshedUtils).items;
          if (inventoryGen === inventory.inventoryGeneration) inventory.inventoryLive.utilities = state.utilities;
          inventory.recomputeDoctorDiagnostics();
        }
      }
      settings.rebuildDiscoverCatalog();
    }
    return { regRes, regError };
  };

  async scanRunningDistros(wslProbeTargets, signal, isRefreshCurrent) {
    const { scanWslDistro } = this.session.services;
    const WSL_PROBE_CONCURRENCY = 2;
    let nextIdx = 0;
    const workerCount = Math.min(WSL_PROBE_CONCURRENCY, wslProbeTargets.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIdx < wslProbeTargets.length) {
          if (!isRefreshCurrent()) return;
          const d = wslProbeTargets[nextIdx++];
          const generation = this.session.state.knowledgeGeneration;
          const res = await scanWslDistro(d.name, { signal });
          if (!isRefreshCurrent()) return;
          if (generation !== this.session.state.knowledgeGeneration) continue;
          this.session.state.wslScans.set(d.name, res);
        }
      })
    );
  }

  reportRefreshCompletionNotice = ({ forceOnline, localOnly, suppressRefreshNotice, catalogGen, regRes, regError, bgRes }) => {
    const { state, notices } = this.session;
    if (forceOnline) {
      const catalogCurrent = this.catalogTracker.isCurrent(catalogGen);
      const summary = summarizeManualRefreshNotice({
        regRes: catalogCurrent ? regRes : null,
        regError: catalogCurrent ? regError : null,
        catalogSuperseded: !catalogCurrent,
        harnesses: state.harnesses,
      });
      if (bgRes?.errors?.length) {
        const warnText = `${summary.text} (${bgRes.errors.join('; ')})`;
        if (suppressRefreshNotice) notices.recordNoticeHistoryOnly('warn', warnText);
        else notices.setNotice('warn', warnText);
      } else if (suppressRefreshNotice) {
        if (summary.level === 'warn' || summary.level === 'error') {
          notices.recordNoticeHistoryOnly(summary.level, summary.text);
        }
      } else {
        notices.setNotice(summary.level, summary.text);
      }
    } else if (localOnly && !suppressRefreshNotice) {
      if (bgRes?.errors?.length) {
        notices.setNotice('warn', `Local host refreshed with errors (${bgRes.errors.join('; ')})`);
      } else {
        notices.setNotice('ok', 'Local host refreshed (no network; upstream versions unchanged)');
      }
    }
  };

  /**
   * @param {boolean} [forceOnline]
   * @param {{ deferBackgroundScans?: boolean, suppressRefreshNotice?: boolean, scope?: string, bypassCaches?: boolean }} [refreshOpts]
   */
  refreshAll = async (forceOnline = false, refreshOpts = {}) => {
    const { inventory, state, screen, lifecycle, settings, notices } = this.session;
    const { scanHostHarnessesFast, loadConfig, attachDiskFootprints } = this.session.services;
    let runPromise;
    runPromise = (async () => {
      const opts = refreshOpts && typeof refreshOpts === 'object' ? refreshOpts : {};
      const deferBackgroundScans = Boolean(opts.deferBackgroundScans);
      const suppressRefreshNotice = Boolean(opts.suppressRefreshNotice);
      // Tiered scopes (#266): `scope: 'local'` never opens a socket; `bypassCaches` drops every cache first.
      const localOnly = !forceOnline && opts.scope === 'local';
      const bypassCaches = forceOnline && Boolean(opts.bypassCaches);
      const reqId = this.refreshTracker.next();
      const catalogGen = this.catalogTracker.next();
      if (bypassCaches) inventory.invalidateInventory();
      const inventoryGen = inventory.inventoryGeneration;
      inventory.doctorFsReady = false;
      this.cancelRefreshAbort();
      this.cancelBackgroundHydration();
      if (lifecycle.exited) return;
      const refreshCtrl = new AbortController();
      try {
        setMaxListeners(0, refreshCtrl.signal);
      } catch {
        /* The default listener limit only affects warnings. */
      }
      this.refreshAbortController = refreshCtrl;
      const { signal } = refreshCtrl;
      const isRefreshCurrent = () => !lifecycle.exited && !signal.aborted && this.refreshTracker.isCurrent(reqId);
      let resolveHostReady = null;
      const hostReadyPromise = new Promise((resolve) => {
        resolveHostReady = resolve;
      });
      const markHostReady = () => {
        if (resolveHostReady) {
          const fn = resolveHostReady;
          resolveHostReady = null;
          fn();
        }
      };
      state.catalogGen = catalogGen;
      state.loading = state.harnesses.length === 0;
      screen.beginBusy(
        bypassCaches
          ? 'Refreshing everything (bypassing caches)…'
          : forceOnline
            ? 'Refreshing online versions…'
            : localOnly
              ? 'Scanning local host…'
              : 'Scanning harnesses…'
      );
      screen.render();

      try {
        const startWipeMarker = inventory.needsWindowsCoordWarmup()
          ? await inventory.readInventoryWipeMarkerAsync(signal)
          : inventory.readInventoryWipeMarker();
        if (!isRefreshCurrent()) return;
        const refreshCfg = loadConfig();
        if (!forceOnline && state.harnesses.length === 0) {
          const generation = state.knowledgeGeneration;
          const fast = await scanHostHarnessesFast().catch(() => null);
          if (!isRefreshCurrent()) return;
          if (generation === state.knowledgeGeneration && Array.isArray(fast?.harnesses)) {
            this.reconcileConfigPinsAndIgnores(fast.harnesses, refreshCfg);
            state.harnesses = fast.harnesses;
            state.artifacts = Array.isArray(fast.artifacts) ? fast.artifacts : [];
            if (state.settingsModal) {
              inventory.syncSettingsHarnessesSafe(state.settingsModal, state.harnesses);
            }
            await loadDoctorWorkerModule();
            if (!isRefreshCurrent()) return;
            state.loading = false;
            inventory.recomputeDoctorDiagnostics();
            settings.rebuildDiscoverCatalog();
            state.statusMessage = 'Refreshing versions…';
            screen.render();
          }
        }

        // Hydrate desktop apps, running processes, full ecosystem, and off-thread Doctor asynchronously
        // past Frame 1 so initial interactivity and keypress handling are never blocked.
        const bgPromise = inventory.scheduleBackgroundHydration(reqId, hostReadyPromise, startWipeMarker);

        // Stream each discovery bucket into the UI as it resolves (#260): no bucket waits for the slowest scanner.
        const harnesses = await this.streamHostInventory({ isRefreshCurrent, bypassCaches, inventoryGen, signal, refreshCfg });
        if (!isRefreshCurrent() || !harnesses) return;

        if (!state.detectDesktopApps) {
          state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
        }
        state.loading = false;
        state.statusMessage = localOnly ? 'Reading cached versions…' : 'Checking latest versions…';
        screen.render();

        const footprintTask = Promise.resolve()
          .then(() => attachDiskFootprints(harnesses, { signal }))
          .then(() => {
            if (!lifecycle.exited && !signal.aborted && this.refreshTracker.isCurrent(reqId)) {
              screen.render();
            }
          })
          .catch(() => {})
          .finally(() => {
            markHostReady();
          });

        const upstream = await this.refreshUpstream({
          localOnly,
          catalogGen,
          forceOnline,
          signal,
          reqId,
          footprintTask,
          inventoryGen,
          refreshCfg,
        });
        if (!upstream || !isRefreshCurrent()) return;
        const { regRes, regError } = upstream;
        const pendingSave = inventory.persistInventoryCache(inventoryGen, startWipeMarker, signal);
        if (pendingSave) await pendingSave;
        if (!isRefreshCurrent()) return;

        // Auto-scan only WSL distros that are ALREADY running (never auto-wake stopped distros).
        // When forceOnline is true (e.g. manual [r] or after closing a WSL update modal), rescan running distros too.
        const wslProbeTargets = (state.wslInfo.distros || []).filter((d) => {
          const existing = state.wslScans.get(d.name);
          return d.state === 'Running' && (forceOnline || !existing || existing.cached);
        });
        if (wslProbeTargets.length > 0) {
          await this.scanRunningDistros(wslProbeTargets, signal, isRefreshCurrent);
          if (!isRefreshCurrent()) return;
          markBucketFresh(state, 'wsl');
        }

        let bgRes = null;
        if (!deferBackgroundScans) {
          bgRes = await bgPromise;
          if (!isRefreshCurrent()) return;
        }

        if (!lifecycle.exited && this.refreshTracker.isCurrent(reqId)) {
          this.reportRefreshCompletionNotice({
            forceOnline,
            localOnly,
            suppressRefreshNotice,
            catalogGen,
            regRes,
            regError,
            bgRes,
          });
        }
      } catch (err) {
        if (!lifecycle.exited && this.refreshTracker.isCurrent(reqId)) {
          state.loading = false;
          notices.setNotice('error', `Refresh failed: ${err?.message || err}`);
        }
      } finally {
        markHostReady();
        if (this.refreshAbortController === refreshCtrl) {
          this.refreshAbortController = null;
        }
        if (this.refreshTracker.isCurrent(reqId)) {
          state.loading = false;
        }
        if (this.refreshTracker.isCurrent(reqId)) inventory.refreshInventoryStale();
        if (state.inventoryRefreshing) {
          // The cached-inventory indicator clears once the deferred background buckets settle too.
          Promise.resolve(this.bgHydrationPromise)
            .catch(() => {})
            .then(() => {
              if (lifecycle.exited || !this.refreshTracker.isCurrent(reqId)) return;
              state.inventoryRefreshing = false;
              screen.render();
            });
        }
        if (this.activeRefreshPromise === runPromise) {
          this.activeRefreshPromise = null;
        }
        screen.endBusy(this.refreshTracker.isCurrent(reqId));
        screen.render();
      }
    })();
    this.activeRefreshPromise = runPromise;
    return runPromise;
  };

  /** Wait for a running full refresh, so a narrower refresh never races its wholesale row replacement. */
  settleActiveRefresh = async () => {
    if (this.activeRefreshPromise) await this.activeRefreshPromise.catch(() => {});
  };

  // Never let a late lookup write into rows that now refer to a different package.
  async checkHostVersions(check, opts) {
    const { state } = this.session;
    const inventory = state.harnesses;
    const rows = inventory.slice();
    const pending = rows.map(row => ({ ...row, latestSource: structuredClone(row.latestSource) }));
    await check(pending, opts);
    if (opts.signal?.aborted || inventory !== state.harnesses) return;
    const persisted = Object.getOwnPropertyDescriptor(pending, 'versionCachePersisted');
    if (persisted && rows.length === inventory.length && rows.every((row, i) =>
      row === inventory[i] && isDeepStrictEqual(row.latestSource, pending[i].latestSource))) {
      Object.defineProperty(inventory, 'versionCachePersisted', persisted);
    }
    const fields = ['latestVersion', 'latestCheckStatus', 'latestCheckFailed', 'latestCheckError',
      'latestCheckedAt', 'updateStatus', 'outdated'];
    for (const [i, row] of rows.entries()) {
      const result = pending[i];
      if (row !== state.harnesses[i] || !isDeepStrictEqual(row.latestSource, result.latestSource)) continue;
      if (row.githubRepo === result.githubRepo && Object.hasOwn(result, 'stars')) row.stars = result.stars;
      for (const key of fields) if (Object.hasOwn(result, key)) row[key] = result[key];
    }
  }

  /** Scope `versions` (#266): upstream versions, registry and self-update only. No host disk or PATH scan. */
  refreshVersionsOnly = async () => {
    const { lifecycle, inventory, state, screen, env, settings, notices } = this.session;
    const { loadConfig, checkLatestVersions, checkUtilityLatestVersions, checkSelfUpdate, refreshRemoteRegistry } =
      this.session.services;
    await this.settleActiveRefresh();
    if (lifecycle.exited) return;
    const reqId = this.refreshTracker.current();
    const catalogGen = this.catalogTracker.next();
    const inventoryGen = inventory.inventoryGeneration;
    state.catalogGen = catalogGen;
    // Registered with the targeted controllers, so a full refresh or exit cancels the in-flight checks.
    const controller = new AbortController();
    this.versionsController?.abort();
    this.versionsController = controller;
    this.targetRefreshControllers.add(controller);
    const { signal } = controller;
    const stillCurrent = () => !lifecycle.exited && !signal.aborted && this.refreshTracker.current() === reqId;
    screen.beginBusy('Refreshing upstream versions…');
    screen.render();
    try {
      const startWipeMarker = inventory.needsWindowsCoordWarmup()
        ? await inventory.readInventoryWipeMarkerAsync(signal)
        : inventory.readInventoryWipeMarker();
      if (!stillCurrent()) return;
      const activeCfg = loadConfig();
      await this.syncKnowledge(activeCfg, true, signal, true);
      if (!stillCurrent()) return;
      let regRes = null;
      let regError = null;
      await Promise.all([
        this.checkHostVersions(checkLatestVersions, { force: true, env, signal }),
        checkUtilityLatestVersions(state.utilities, { force: true, env, signal }),
        checkSelfUpdate({ force: true, env }).then((su) => {
          if (stillCurrent()) state.selfUpdate = mergeSelfUpdate(state.selfUpdate, su);
        }),
        refreshRemoteRegistry({ force: true, registryUrl: activeCfg.registryUrl || undefined, env })
          .then((r) => {
            regRes = r;
          })
          .catch((err) => {
            regError = err;
          }),
      ]);
      if (!stillCurrent()) return;
      this.reconcileConfigPinsAndIgnores(state.harnesses, activeCfg);
      markInventoryBucketStreamed(state, 'versions');
      if (state.harnesses.some((h) => h?.latestCheckStatus === 'fresh')) {
        markBucketFresh(state, 'versions');
      }
      const catalogCurrent = this.catalogTracker.isCurrent(catalogGen);
      if (catalogCurrent && regRes?.registry) state.latestRemoteRegistry = regRes.registry;
      await loadDoctorWorkerModule();
      if (!stillCurrent()) return;
      inventory.recomputeDoctorDiagnostics();
      settings.rebuildDiscoverCatalog();
      const pendingSave = inventory.persistInventoryCache(inventoryGen, startWipeMarker, signal);
      if (pendingSave) await pendingSave;
      if (!stillCurrent()) return;
      const summary = summarizeManualRefreshNotice({
        regRes: catalogCurrent ? regRes : null,
        regError: catalogCurrent ? regError : null,
        catalogSuperseded: !catalogCurrent,
        harnesses: state.harnesses,
      });
      notices.setNotice(summary.level, catalogCurrent && regRes?.updateNotice || summary.text);
    } catch (err) {
      if (stillCurrent()) notices.setNotice('error', `Version refresh failed: ${err?.message || err}`);
    } finally {
      const current = stillCurrent();
      if (this.versionsController === controller) this.versionsController = null;
      this.targetRefreshControllers.delete(controller);
      screen.endBusy(current);
      screen.render();
    }
  };

  /**
   * Targeted refresh (#266): re-probe one harness, utility, WSL distro or bucket and patch it in place.
   * Nothing else is rescanned. Selection, scroll and filter stay where they are.
   * `target` comes from `resolveRefreshTarget`; `{ quiet: true }` keeps the status bar silent (post-mutation).
   */
  refreshTarget = async (target, targetOpts = {}) => {
    const { notices, screen, state, lifecycle, inventory, env, runEcosystemScan, loadShellProfiles, settings } =
      this.session;
    const {
      scanHostHarnesses,
      checkLatestVersions,
      attachDiskFootprints,
      scanInstalledUtilitiesAsync,
      checkUtilityLatestVersions,
      scanWslDistro,
      scanDesktopApps,
    } = this.session.services;
    const quiet = Boolean(targetOpts && targetOpts.quiet);
    if (!target || target.kind === 'local') {
      return this.refreshAll(false, { scope: 'local', suppressRefreshNotice: quiet });
    }
    if (target.kind === 'wsl' && !target.running) {
      // Never wake a stopped distro from a refresh: starting it stays an explicit action.
      if (!quiet) notices.setNotice('info', `${target.name} is stopped. Press [w] to start and scan it.`);
      screen.render();
      return undefined;
    }
    if (target.kind === 'bucket' && target.bucket === 'desktopApps' && !state.detectDesktopApps) {
      if (!quiet) notices.setNotice('info', 'Desktop app detection is off. Press [a] to turn it on.');
      screen.render();
      return undefined;
    }
    await this.settleActiveRefresh();
    if (lifecycle.exited) return undefined;
    const reqId = this.refreshTracker.current();
    const inventoryGen = inventory.inventoryGeneration;
    const controller = new AbortController();
    this.targetRefreshControllers.add(controller);
    const { signal } = controller;
    const generation = state.knowledgeGeneration;
    const stillCurrent = () => !lifecycle.exited && !signal.aborted && this.refreshTracker.current() === reqId &&
      (!['harness', 'wsl'].includes(target.kind) || generation === state.knowledgeGeneration);
    const startedAt = Date.now();
    let fallbackToLocal = false;
    screen.beginBusy(`Refreshing ${target.name}…`);
    screen.render();
    try {
      const startWipeMarker = inventory.needsWindowsCoordWarmup()
        ? await inventory.readInventoryWipeMarkerAsync(signal)
        : inventory.readInventoryWipeMarker();
      if (!stillCurrent()) return undefined;
      if (target.kind === 'harness') {
        const res = await scanHostHarnesses({ onlyIds: [target.id], bypassVersionCache: true, signal });
        if (!stillCurrent()) return undefined;
        const row = Array.isArray(res?.harnesses) ? res.harnesses.find((h) => h?.id === target.id) : null;
        if (!row) {
          fallbackToLocal = true;
          return undefined;
        }
        const desktopInfo = state.detectDesktopApps ? state.desktopInfo : null;
        attachDesktopApps([row], desktopInfo || null);
        if (state.processInfo) attachProcessInfo([row], desktopInfo, state.processInfo);
        await Promise.all([
          checkLatestVersions([row], { force: true, env, signal }),
          Promise.resolve()
            .then(() => attachDiskFootprints([row], { signal }))
            .catch(() => {}),
        ]);
        await loadDoctorWorkerModule();
        if (!stillCurrent()) return undefined;
        const idx = state.harnesses.findIndex((h) => h?.id === target.id);
        state.harnesses = idx >= 0 ? state.harnesses.map((h, i) => (i === idx ? row : h)) : [...state.harnesses, row];
        if (inventoryGen === inventory.inventoryGeneration && !state.harnesses.some((h) => h?.fromInventoryCache)) {
          inventory.inventoryLive.harnesses = state.harnesses;
        }
      } else if (target.kind === 'utility') {
        const list = await scanInstalledUtilitiesAsync({
          registry: state.latestRemoteRegistry || undefined,
          installedHarnesses: state.harnesses,
          probeVersions: true,
          useVersionCache: false,
          onlyIds: [target.id],
          env,
          signal,
        });
        if (!stillCurrent()) return undefined;
        const row = Array.isArray(list) ? list.find((u) => u?.id === target.id) : null;
        if (!row) {
          fallbackToLocal = true;
          return undefined;
        }
        await checkUtilityLatestVersions([row], { force: true, env, signal });
        await loadDoctorWorkerModule();
        if (!stillCurrent()) return undefined;
        const idx = state.utilities.findIndex((u) => u?.id === target.id);
        state.utilities = idx >= 0 ? state.utilities.map((u, i) => (i === idx ? row : u)) : [...state.utilities, row];
        if (inventoryGen === inventory.inventoryGeneration && !state.utilities.some((u) => u?.fromInventoryCache)) {
          inventory.inventoryLive.utilities = state.utilities;
        }
      } else if (target.kind === 'wsl') {
        const res = await scanWslDistro(target.distro, { signal });
        if (!stillCurrent()) return undefined;
        state.wslScans.set(target.distro, res);
        markBucketFresh(state, 'wsl');
      } else if (target.kind === 'bucket' && target.bucket === 'desktopApps') {
        const desktopInfo = await scanDesktopApps({ signal });
        if (!stillCurrent() || !state.detectDesktopApps || !desktopInfo) return undefined;
        const desktopPatch = patchInventoryBucket(state, 'desktopApps', state.desktopInfo?.apps, desktopInfo.apps);
        const installedIds = new Set((desktopInfo.installed || []).map((a) => a?.id));
        state.desktopInfo = {
          ...desktopInfo,
          apps: desktopPatch.items,
          installed: desktopPatch.items.filter((a) => a && installedIds.has(a.id)),
        };
        if (inventoryGen === inventory.inventoryGeneration) inventory.inventoryLive.desktopApps = state.desktopInfo;
        attachDesktopApps(state.harnesses, state.desktopInfo);
        if (state.processInfo) attachProcessInfo(state.harnesses, state.desktopInfo, state.processInfo);
      } else if (target.kind === 'bucket' && target.bucket === 'ecosystem') {
        const eco = await runEcosystemScan({ signal });
        if (!stillCurrent() || !eco) return undefined;
        state.ecosystem = eco;
        const shellProfiles = await loadShellProfiles();
        if (!stillCurrent()) return undefined;
        state.shellProfiles = shellProfiles;
        settings.skillUpdateWatcher.onEcosystemRefreshed(eco);
        if (inventoryGen === inventory.inventoryGeneration) inventory.inventoryLive.ecosystem = eco;
        markInventoryBucketStreamed(state, 'ecosystem');
      } else {
        fallbackToLocal = true;
        return undefined;
      }
      // Pins and ignores saved by another process apply to every row: it is one config read, no rescan (#305).
      this.reconcileConfigPinsAndIgnores(state.harnesses);
      if (state.settingsModal) inventory.syncSettingsHarnessesSafe(state.settingsModal, state.harnesses);
      inventory.refreshInventoryStale();
      inventory.recomputeDoctorDiagnostics();
      settings.rebuildDiscoverCatalog();
      const pendingSave = inventory.persistInventoryCache(inventoryGen, startWipeMarker, signal);
      if (pendingSave) await pendingSave;
      if (!stillCurrent()) return undefined;
      if (!quiet) notices.setNotice('ok', `Refreshed ${target.name} (${Date.now() - startedAt}ms)`);
    } catch (err) {
      if (stillCurrent()) notices.setNotice('error', `Refresh of ${target.name} failed: ${err?.message || err}`);
    } finally {
      this.targetRefreshControllers.delete(controller);
      screen.endBusy(stillCurrent() && !fallbackToLocal);
      screen.render();
    }
    if (fallbackToLocal && !lifecycle.exited) {
      // The row is not in the catalog any more (or the scan returned nothing): rescan the local host.
      return this.refreshAll(false, { scope: 'local', suppressRefreshNotice: quiet });
    }
    return undefined;
  };

  /** `r` (#266): refresh the selected item only, or the local host when nothing is selected. */
  refreshSelected = () => {
    const { state, screen } = this.session;
    const tid = getTabId(state.tab, state);
    return this.refreshTarget(resolveRefreshTarget(screen.getActiveItem(tid), tid));
  };

  /** `R` (#266): full hard refresh. Every cache is bypassed; stopped WSL distros still never wake. */
  refreshEverything = (everythingOpts = {}) => {
    return this.refreshAll(true, { ...everythingOpts, bypassCaches: true });
  };

  /**
   * Post-mutation refresh (#266): re-probe only what the action touched. `target` is a modal `versionTarget`
   * (`harness`, `utility`, `wsl`, `self`) or a refresh target; without one the local host is rescanned, offline.
   */
  refreshAfterMutation = async (target = null) => {
    const { env, lifecycle, state, screen } = this.session;
    const { checkSelfUpdate } = this.session.services;
    if ((target?.kind === 'harness' || target?.kind === 'utility') && target.id) {
      return this.refreshTarget({ kind: target.kind, id: target.id, name: target.name || target.id }, { quiet: true });
    }
    if (target?.kind === 'wsl' && target.distro) {
      return this.refreshTarget(
        { kind: 'wsl', distro: target.distro, running: true, name: `WSL ${target.distro}` },
        { quiet: true }
      );
    }
    if (target?.kind === 'bucket') return this.refreshTarget(target, { quiet: true });
    if (target?.kind === 'self') {
      try {
        const su = await checkSelfUpdate({ force: true, env });
        if (!lifecycle.exited) state.selfUpdate = su;
      } catch {
        /* Keep the existing self-update result if this optional check fails. */
      }
      screen.render();
      return undefined;
    }
    return this.refreshAll(false, { scope: 'local', suppressRefreshNotice: true });
  };

  refreshDiscoverCatalog = async (force = true) => {
    const { state, screen, env, settings, notices } = this.session;
    const { loadConfig, refreshRemoteRegistry } = this.session.services;
    const catalogGen = this.catalogTracker.next();
    state.catalogGen = catalogGen;
    screen.beginBusy('Refreshing Discover catalog…');
    screen.render();
    try {
      const activeCfg = loadConfig();
      this.syncKnowledge(activeCfg, force);
      const regRes = await refreshRemoteRegistry({
        force,
        registryUrl: activeCfg.registryUrl || undefined,
        env,
      });
      if (!this.catalogTracker.isCurrent(catalogGen)) return;
      if (regRes?.registry) {
        state.latestRemoteRegistry = regRes.registry;
      }
      settings.rebuildDiscoverCatalog();
      if (regRes?.updateNotice) {
        notices.setNotice('ok', regRes.updateNotice);
      } else if (regRes?.source === 'remote' || regRes?.fetched) {
        notices.setNotice('ok', 'Discover catalog refreshed from remote registry');
      } else if (regRes?.error) {
        notices.setNotice(
          'warn',
          `Discover refresh fell back to local catalog (${redactUrlsInNoticeText(regRes.error)})`
        );
      } else {
        notices.setNotice('info', 'Discover catalog is up to date');
      }
    } catch (err) {
      if (this.catalogTracker.isCurrent(catalogGen)) {
        notices.setNotice('error', `Discover catalog refresh failed: ${err?.message || err}`);
      }
    } finally {
      screen.endBusy(this.catalogTracker.isCurrent(catalogGen));
      screen.render();
    }
  };
}

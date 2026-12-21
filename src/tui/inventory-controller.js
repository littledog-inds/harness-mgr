import { activeKnowledge } from '../knowledge-consumers.js';
import path from 'node:path';
import { getConfigDir, IS_WIN } from '../platform.js';
import { readCacheWipeMarkerState, hasCacheWipeOccurred } from '../fs-safe.js';
import { hasFreshCoordParentCache, prepareCoordParentAsync } from '../coord-parents.js';
import { runWithoutSyncWindowsCoordParent } from '../windows-coord-parent.js';
import {
  loadDoctorWorkerModule,
  cachedSettingsModule,
  loadSettingsModule,
  cachedDoctorWorkerModule,
} from './default-services.js';
import {
  patchInventoryBucket,
  markInventoryBucketStreamed,
  hydrateStateFromInventoryCache,
  markBucketFresh,
  applyConfigPinsAndIgnores,
} from './state.js';
import { attachDesktopApps } from '../desktop.js';
import { attachProcessInfo } from '../processes.js';
import { joinProcessesWithMuxPanes, resolvePreservedMuxPaneIndex } from '../mux/index.js';
import { getEffectiveCatalog } from '../catalog.js';
import { maybeAttachAdvisorUpgradeNotice } from './advisor.js';

/** Sentinel returned when the starting wipe marker could not be verified (prevents recreating wiped inventory). */
const WIPE_MARKER_UNAVAILABLE = Symbol('wipe-marker-unavailable');

export class InventoryController {
  /** @param {import('./session.js').TuiSession} session */
  constructor(session) {
    this.session = session;
    this.cachedFsDoctor = null;
    this.doctorFsReady = Boolean(session.opts.skipInitialRefresh);
    // Inventory cache bookkeeping (#260): `live` holds buckets that a live scan produced in this session,
    // `carry` holds still-valid buckets loaded from disk. Only these two sources are ever persisted.
    this.inventoryLive = { harnesses: null, utilities: null, desktopApps: null, ecosystem: null };
    this.inventoryCarry = {};
    // Bumped by every invalidation: a scan that started before it must not write its rows back to the cache.
    this.inventoryGeneration = 0;
    this.doctorRunner = null;
  }

  // A live scan failed and last session's rows are still on screen: label them, never pass them off as live.
  refreshInventoryStale = () => {
    const { state } = this.session;
    state.inventoryStale = [...state.harnesses, ...state.utilities].some((row) => row?.fromInventoryCache);
  };

  resolveInventoryCacheDir = () => {
    const { env } = this.session;
    const envDir = env?.HM_CONFIG_DIR;
    if (typeof envDir === 'string' && envDir.trim()) return path.resolve(envDir.trim());
    return path.resolve(getConfigDir());
  };

  needsWindowsCoordWarmup = () =>
    IS_WIN &&
    Boolean(this.session.saveInventoryCacheSvc) &&
    !hasFreshCoordParentCache(true);

  readInventoryWipeMarker = () => {
    if (!this.session.saveInventoryCacheSvc) return WIPE_MARKER_UNAVAILABLE;
    const state = readCacheWipeMarkerState(this.resolveInventoryCacheDir());
    return state.status === 'ok' ? state.marker : WIPE_MARKER_UNAVAILABLE;
  };

  /** @param {AbortSignal} signal */
  readInventoryWipeMarkerAsync = async (signal) => {
    if (this.needsWindowsCoordWarmup()) {
      const parent = await prepareCoordParentAsync(true, { signal }).catch(() => null);
      if (!parent || signal.aborted) return WIPE_MARKER_UNAVAILABLE;
    }
    return runWithoutSyncWindowsCoordParent(() => this.readInventoryWipeMarker());
  };

  /**
   * @param {number} [generation]
   * @param {string | null | symbol | undefined} [expectedWipeMarker]
   * @param {AbortSignal} [signal]
   */
  persistInventoryCache = (generation = this.inventoryGeneration, expectedWipeMarker = undefined, signal = undefined) => {
    const { lifecycle, saveInventoryCacheSvc } = this.session;
    if (lifecycle.exited || signal?.aborted || generation !== this.inventoryGeneration) return;
    if (expectedWipeMarker === WIPE_MARKER_UNAVAILABLE) return;
    // Injected services can wrap the same on-disk cache. Only disabled services skip coordination.
    if (!saveInventoryCacheSvc) return;
    const write = () => {
      const expectedMarker = typeof expectedWipeMarker === 'symbol' ? undefined : expectedWipeMarker;
      if (expectedMarker !== undefined && hasCacheWipeOccurred(this.resolveInventoryCacheDir(), expectedMarker))
        return;
      if (!Object.values(this.inventoryLive).some(Boolean)) return;
      const snapshot = {};
      for (const bucket of Object.keys(this.inventoryLive)) {
        const value = this.inventoryLive[bucket] ?? this.inventoryCarry[bucket];
        if (value) snapshot[bucket] = value;
      }
      try {
        if (expectedMarker !== undefined) {
          saveInventoryCacheSvc(snapshot, { expectedWipeMarker: expectedMarker });
        } else {
          saveInventoryCacheSvc(snapshot);
        }
        if (this.inventoryLive.harnesses && this.inventoryLive.utilities && this.inventoryLive.ecosystem && this.inventoryLive.desktopApps) {
          import('../repro/auto-sbom.js')
            .then(async (m) => {
              if (lifecycle.exited || generation !== this.inventoryGeneration) return;
              if (IS_WIN && expectedMarker !== undefined && !hasFreshCoordParentCache(false)) {
                const parent = await prepareCoordParentAsync(false, { unref: true }).catch(() => null);
                if (!parent || lifecycle.exited || generation !== this.inventoryGeneration) return;
              }
              if (
                expectedMarker !== undefined &&
                runWithoutSyncWindowsCoordParent(() => hasCacheWipeOccurred(this.resolveInventoryCacheDir(), expectedMarker))
              )
                return;
              m.maybeUpdateAutoSbom(snapshot, { config: this.session.state?.config || null, env: this.session.env });
            })
            .catch(() => {
              /* Auto-SBOM refresh is advisory. */
            });
        }
      } catch {
        /* The live rows remain usable if the optional cache write fails. */
      }
    };
    if (this.needsWindowsCoordWarmup()) {
      return prepareCoordParentAsync(true, { signal })
        .then((parent) => {
          if (parent && !lifecycle.exited && !signal?.aborted && generation === this.inventoryGeneration) {
            runWithoutSyncWindowsCoordParent(write);
          }
        })
        .catch(() => {
          /* The live rows remain usable if warmup or the optional cache write fails. */
        });
    }
    if (IS_WIN) {
      runWithoutSyncWindowsCoordParent(write);
      return;
    }
    write();
  };

  /**
   * Drop cache entries a mutating action is about to make stale, on disk and in memory, before the
   * action runs. `target` follows `invalidateInventoryCache` (undefined = everything).
   * Returns a Promise when deferred for Windows async coordination warmup, or `null` when done synchronously.
   */
  invalidateInventory = (target, opts = {}) => {
    const { invalidateInventoryCacheSvc } = this.session;
    this.inventoryGeneration += 1;
    const spec = typeof target === 'string' ? { bucket: target } : target;
    const names = spec ? [spec.bucket, ...(Array.isArray(spec.buckets) ? spec.buckets : [])].filter(Boolean) : null;
    for (const bucket of names || Object.keys(this.inventoryLive)) {
      if (Object.hasOwn(this.inventoryLive, bucket)) this.inventoryLive[bucket] = null;
      delete this.inventoryCarry[bucket];
    }
    if (!opts?.memoryOnly && invalidateInventoryCacheSvc) {
      const needsLockedRewrite = target !== undefined && target !== null && target !== 'all';
      if (
        IS_WIN &&
        needsLockedRewrite &&
        !hasFreshCoordParentCache(true)
      ) {
        const signal = opts?.signal ?? null;
        return prepareCoordParentAsync(true, { signal, unref: !signal })
          .then((parent) => {
            if (!parent || signal?.aborted) return;
            try {
              runWithoutSyncWindowsCoordParent(() => invalidateInventoryCacheSvc(target));
            } catch {
              /* The in-memory generation already invalidated the old scan. */
            }
          })
          .catch(() => {
            /* The in-memory generation already invalidated the old scan. */
          });
      }
      try {
        invalidateInventoryCacheSvc(target);
      } catch {
        /* The in-memory generation already invalidated the old scan. */
      }
    }
    return null;
  };

  ensureDoctorRunner = async () => {
    const { hasCustomDoctorService } = this.session;
    const { runDoctorDiagnostics } = this.session.services;
    if (this.doctorRunner) return this.doctorRunner;
    const mod = await loadDoctorWorkerModule();
    if (!this.doctorRunner) {
      this.doctorRunner = mod.createDoctorWorkerRunner({
        runDoctorDiagnosticsFn: hasCustomDoctorService ? runDoctorDiagnostics : null,
      });
    }
    return this.doctorRunner;
  };

  syncSettingsHarnessesSafe = (sm, harnesses) => {
    const { lifecycle, state, screen } = this.session;
    if (!sm) return;
    if (cachedSettingsModule) {
      cachedSettingsModule.syncSettingsModalHarnesses(sm, harnesses);
      return;
    }
    loadSettingsModule()
      .then((mod) => {
        if (!lifecycle.exited && state.settingsModal === sm) {
          mod.syncSettingsModalHarnesses(sm, state.harnesses);
          screen.render();
        }
      })
      .catch(() => {});
  };

  recomputeDoctorDiagnostics = () => {
    const { lifecycle, screen, state } = this.session;
    if (!cachedDoctorWorkerModule) {
      loadDoctorWorkerModule()
        .then(() => {
          if (!lifecycle.exited) {
            this.recomputeDoctorDiagnostics();
            screen.render();
          }
        })
        .catch(() => {});
      return;
    }
    const inMem = cachedDoctorWorkerModule.computeInMemoryDoctorDiagnostics({
      advisories: activeKnowledge().doctor?.advisories,
      harnesses: state.harnesses,
      artifacts: state.artifacts,
      ecosystem: state.ecosystem,
      desktopInfo: state.desktopInfo,
      detectDesktopApps: state.detectDesktopApps,
      utilities: state.utilities,
      keepLatestOldBackup: state.config?.keepLatestOldBackup !== false,
    });
    const merged = cachedDoctorWorkerModule.mergeDoctorDiagnostics(inMem, this.cachedFsDoctor);
    merged.pendingFsScan = !this.doctorFsReady;
    state.doctorDiagnostics = merged;
  };

  runOffThreadDoctorForRefresh = async (reqId, signal) => {
    const { lifecycle, refresh, resolveNodeRuntimeSvc, env, state, hasCustomDoctorService, screen } = this.session;
    if (lifecycle.exited || signal?.aborted || !refresh.refreshTracker.isCurrent(reqId)) return;
    const runner = await this.ensureDoctorRunner();
    if (lifecycle.exited || signal?.aborted || !refresh.refreshTracker.isCurrent(reqId)) return;
    // #595: Node.js EOL / Active LTS findings (cached LTS metadata, else one bounded fetch). The
    // synchronous distro package-owner queries run in the Doctor worker, never on the render thread.
    const nodeRuntime = await Promise.resolve()
      .then(() => resolveNodeRuntimeSvc({ signal, env, osPkgResolver: null }))
      .catch(() => null);
    if (lifecycle.exited || signal?.aborted || !refresh.refreshTracker.isCurrent(reqId)) return;
    const { stale, diagnostics } = await runner.run({
      harnesses: state.harnesses,
      artifacts: state.artifacts,
      ecosystem: state.ecosystem,
      desktopInfo: state.desktopInfo,
      detectDesktopApps: state.detectDesktopApps,
      utilities: state.utilities,
      keepLatestOldBackup: state.config?.keepLatestOldBackup !== false,
      nodeRuntime,
      signal,
    });
    if (stale || !diagnostics || lifecycle.exited || signal?.aborted || !refresh.refreshTracker.isCurrent(reqId))
      return;
    this.cachedFsDoctor = diagnostics;
    this.doctorFsReady = true;
    if (hasCustomDoctorService) {
      state.doctorDiagnostics = { ...diagnostics, pendingFsScan: false };
    } else {
      const doctorMod = await loadDoctorWorkerModule();
      const inMem = doctorMod.computeInMemoryDoctorDiagnostics({
        advisories: activeKnowledge().doctor?.advisories,
        harnesses: state.harnesses,
        artifacts: state.artifacts,
        ecosystem: state.ecosystem,
        desktopInfo: state.desktopInfo,
        detectDesktopApps: state.detectDesktopApps,
        utilities: state.utilities,
        keepLatestOldBackup: state.config?.keepLatestOldBackup !== false,
      });
      const merged = doctorMod.mergeDoctorDiagnostics(inMem, this.cachedFsDoctor);
      merged.pendingFsScan = false;
      state.doctorDiagnostics = merged;
    }
    screen.render();
  };

  /**
   * @param {number} reqId
   * @param {Promise<unknown>} [hostReadyPromise]
   * @param {string | null | symbol} [startWipeMarker]
   */
  scheduleBackgroundHydration = (
    reqId,
    hostReadyPromise = Promise.resolve(),
    startWipeMarker = this.readInventoryWipeMarker()
  ) => {
    const {
      refresh,
      lifecycle,
      state,
      settings,
      screen,
      rawServices,
      env,
      runEcosystemScan,
      loadShellProfiles,
      notices,
    } = this.session;
    const { scanDesktopApps, scanRunningProcesses, listLiveMuxPanes: listLiveMuxPanesService } = this.session.services;
    refresh.cancelBackgroundHydration();
    const bgReqId = refresh.bgHydrationTracker.next();
    const controller = new AbortController();
    refresh.bgHydrationController = controller;
    const { signal } = controller;
    const desktopGen = refresh.desktopToggleTracker.next();
    const inventoryGen = this.inventoryGeneration;
    const bgErrors = [];

    const isStillValid = () =>
      !lifecycle.exited &&
      !signal.aborted &&
      refresh.bgHydrationTracker.isCurrent(bgReqId) &&
      refresh.refreshTracker.isCurrent(reqId);

    const recordBgError = (label, err) => {
      if (!isStillValid()) return;
      bgErrors.push(`${label}: ${err?.message || err}`);
    };

    const promise = (async () => {
      // Yield past Frame 1 so initial render and pending keypresses execute before heavy scans start.
      await refresh.yieldToEventLoop(signal);
      if (!isStillValid()) return { errors: bgErrors };

      const desktopTask = state.detectDesktopApps
        ? Promise.resolve()
            .then(() => scanDesktopApps({ signal }))
            .then((desktopInfo) => {
              if (!isStillValid() || !refresh.desktopToggleTracker.isCurrent(desktopGen) || !state.detectDesktopApps)
                return;
              if (desktopInfo) {
                const desktopPatch = patchInventoryBucket(
                  state,
                  'desktopApps',
                  state.desktopInfo?.apps,
                  desktopInfo.apps
                );
                const installedIds = new Set((desktopInfo.installed || []).map((a) => a?.id));
                state.desktopInfo = {
                  ...desktopInfo,
                  apps: desktopPatch.items,
                  installed: desktopPatch.items.filter((a) => a && installedIds.has(a.id)),
                };
                if (inventoryGen === this.inventoryGeneration) this.inventoryLive.desktopApps = state.desktopInfo;
                attachDesktopApps(state.harnesses, state.desktopInfo);
                if (state.processInfo) {
                  attachProcessInfo(state.harnesses, state.desktopInfo, state.processInfo);
                }
                this.recomputeDoctorDiagnostics();
                settings.rebuildDiscoverCatalog();
                screen.render();
              }
            })
            .catch((err) => recordBgError('Desktop scan', err))
        : Promise.resolve().then(() => {
            if (!isStillValid() || !refresh.desktopToggleTracker.isCurrent(desktopGen)) return;
            state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
            attachDesktopApps(state.harnesses, null);
          });

      const processTask = Promise.resolve()
        .then(() => scanRunningProcesses({ signal, ...(state.desktopInfo?.apps?.length ? { desktopApps: state.desktopInfo.apps } : {}) }))
        .then(async (processInfo) => {
          if (!isStillValid()) return;
          if (processInfo) {
            state.processInfo = processInfo;
            markInventoryBucketStreamed(state, 'processes');
            attachProcessInfo(state.harnesses, state.detectDesktopApps ? state.desktopInfo : null, state.processInfo);
            try {
              const shouldProbeMux =
                typeof rawServices.listLiveMuxPanes === 'function' ||
                typeof rawServices.scanRunningProcesses !== 'function';
              if (shouldProbeMux) {
                // Same generation counter as `refreshLiveMuxPanes` in `tui/actions.js`
                const muxGen = (state.muxRefreshGen = (Number(state.muxRefreshGen) || 0) + 1);
                const muxRes = await listLiveMuxPanesService({ env, signal });
                if (isStillValid() && muxGen === state.muxRefreshGen) {
                  const joined = joinProcessesWithMuxPanes(state.processInfo, muxRes?.panes || [], {
                    harnesses: state.harnesses,
                  });
                  const prevPanes = Array.isArray(state.muxPanes) ? state.muxPanes : [];
                  state.muxPanes = joined.matchedPanes;
                  state.psSelectedPane = resolvePreservedMuxPaneIndex(prevPanes, state.psSelectedPane, state.muxPanes);
                }
              }
            } catch {
              /* Mux metadata is optional for process inventory. */
            }
            if (isStillValid()) screen.render();
          }
        })
        .catch((err) => recordBgError('Process scan', err));

      // Offload ecosystem scan off the main event loop and wire AbortSignal so exit/superseding refreshes cancel cleanly.
      const ecosystemTask = Promise.resolve()
        .then(() => {
          if (!isStillValid()) return null;
          return runEcosystemScan({ signal });
        })
        .then(async (eco) => {
          if (!isStillValid() || !eco) return;
          state.ecosystem = eco;
          const shellProfiles = await loadShellProfiles();
          if (!isStillValid()) return;
          state.shellProfiles = shellProfiles;
          settings.skillUpdateWatcher.onEcosystemRefreshed(eco);
          if (inventoryGen === this.inventoryGeneration) this.inventoryLive.ecosystem = eco;
          markInventoryBucketStreamed(state, 'ecosystem');
          this.recomputeDoctorDiagnostics();
          settings.rebuildDiscoverCatalog();
          screen.render();
        })
        .catch((err) => recordBgError('Ecosystem scan', err));

      // Run FS-bound Doctor diagnostics at most ONCE per refresh generation off the main thread,
      // once host harnesses + disk footprints + desktop + ecosystem have hydrated.
      const doctorTask = Promise.all([desktopTask, ecosystemTask, hostReadyPromise])
        .then(() => {
          if (!isStillValid()) return;
          return this.runOffThreadDoctorForRefresh(reqId, signal);
        })
        .catch((err) => recordBgError('Doctor scan', err));

      await Promise.all([desktopTask, processTask, ecosystemTask, doctorTask]);
      if (isStillValid()) await this.persistInventoryCache(inventoryGen, startWipeMarker, signal);
      if (bgErrors.length > 0 && isStillValid()) {
        notices.setNotice('warn', `Background refresh partial error (${bgErrors.join('; ')})`);
        screen.render();
      }
      return { errors: bgErrors };
    })()
      .catch((err) => {
        recordBgError('Background hydration', err);
        return { errors: bgErrors };
      })
      .finally(() => {
        if (refresh.bgHydrationController === controller) {
          refresh.bgHydrationController = null;
        }
      });

    refresh.bgHydrationPromise = promise;
    return promise;
  };

  hydrateInitialState = () => {
    const {
      opts,
      settings,
      themeSelection,
      notices,
      state,
      freshLaunch,
      loadInventoryCacheSvc,
      cfg,
      configExisted,
      initialWelcomeModal,
      appVersion,
      stdin,
      stdout,
      isCi,
      env,
      screen,
    } = this.session;
    if (opts.initialState && typeof opts.initialState === 'object') {
      if (
        (opts.initialState.harnesses || opts.initialState.ecosystem || opts.initialState.utilities) &&
        !opts.initialState.discoverCatalog
      ) {
        settings.rebuildDiscoverCatalog();
      }
    }

    if (opts.skipInitialRefresh) {
      state.loading = false;
    } else if (!freshLaunch && opts.inventoryCache !== false && !opts.initialState?.harnesses) {
      // Frame-1 hydration (#260): one synchronous cache read, no host probes. `--fresh` skips the read.
      const hydrateStart = performance.now();
      let cachedInventory = null;
      try {
        cachedInventory = loadInventoryCacheSvc?.();
      } catch {
        /* A cache read failure falls back to a live scan. */
      }
      const hydration = hydrateStateFromInventoryCache(state, cachedInventory, {
        catalog: getEffectiveCatalog(cfg.customHarnesses),
      });
      if (hydration.hydrated) {
        // Cached rows are as old as the snapshot: the freshness line says so until the live scan lands.
        markBucketFresh(state, 'local', state.inventoryCacheInfo?.savedAt);
        this.inventoryCarry = { ...cachedInventory.buckets };
        if (hydration.buckets.includes('harnesses')) {
          applyConfigPinsAndIgnores(state.harnesses, cfg);
          attachDesktopApps(state.harnesses, state.detectDesktopApps ? state.desktopInfo : null);
          state.loading = false;
        }
        settings.rebuildDiscoverCatalog();
        state.inventoryRefreshing = true;
        state.inventoryCacheInfo.hydrateMs = performance.now() - hydrateStart;
      }
    }

    if (themeSelection.warning) {
      notices.setNotice('warn', themeSelection.warning);
    } else if (
      !initialWelcomeModal &&
      configExisted &&
      stdin.isTTY &&
      stdout.isTTY &&
      !isCi &&
      (state.harnesses.length > 0 || opts.skipInitialRefresh)
    ) {
      maybeAttachAdvisorUpgradeNotice(state, cfg, appVersion, env, configExisted, null, null, state.harnesses);
    }
    screen.render();
  };
}

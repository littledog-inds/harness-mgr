import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import {
  extractValidatedWingetId,
  extractValidatedWingetIds,
  refineWingetUtilityOwnershipAsync,
  resolveScanWingetOwnerResolver,
} from '../winget-owner.js';
import {
  getWinPathExts,
  hasCacheWipeOccurred,
  isPathInsideDir,
  readCacheWipeMarker,
  withCacheWipeLock,
} from '../fs-safe.js';
import { extractUtilityPypiPackage } from '../python-tool-owner.js';
import { getSandboxProbeGuard } from '../sandbox-probes.js';
import { getReproOverlayUtilities, isConfinedSandboxExecutable } from '../repro/overlay.js';
import { attachCachedNodeUtility, finishNodeUtilityProbe } from '../node-utility.js';
import { getActiveRegistry, resolveRegistryInstallAction, validateInstallAction } from '../registry.js';
import {
  getCachedBinaryVersion,
  getVersionCachePath,
  readVersionCache,
  recordBinaryVersionCache,
} from '../versions.js';
import { getLocalCacheWipeGeneration, isOfflineMode } from '../net.js';
import {
  collectUtilityCommandNames,
  resolveUtilityCommandHit,
  resolveUtilityDisplayMeta,
} from '../utility-version-helpers.js';
import {
  REX_SERVER_UTILITY_ID,
  applyRexUtilityMetadata,
  finishRexServerUtilityScanAsync,
  resolveRexUtilitySyncHit,
} from '../utility-rex.js';
import {
  DEFAULT_VERSION_TIMEOUT_MS,
  HOME,
  buildSafeProbeEnv,
  buildWellKnownUserBinDirs,
  findCommandInDirs,
  getEnvCaseInsensitive,
  getTrustedBundledUtilityCmds,
  isDirSafeForProbe,
  isExecutableInsideExcludedRoots,
  parseSafePathDirs,
} from './paths.js';
import { createOsPackageOwnerResolver, describeUtilityPackageOwner } from './os-owners.js';
import {
  classifyUtilitySource,
  detectBundledUtilityHarness,
} from './classify.js';
import { cloneInstallAction, resolveStandaloneInstallerCommand } from './installers.js';
import { buildUtilityUpdateAction, buildUtilityUpdateWithheldReason } from './actions.js';
import {
  extractGithubRepoFromHomepage,
  probeUtilityVersion,
  probeUtilityVersionAsync,
  readNpmShimPackageVersion,
  resolveProbeDedupKey,
  resolveUtilityBinarySignature,
} from './probe.js';
import { formatWorksWithSafe } from './unified-rows.js';

const DEFAULT_PROBE_CONCURRENCY = 6;
const MAX_PROBE_CONCURRENCY = 16;

// HM_DISABLE_HOST_DISCOVERY=1 lets sandboxed runs (the CLI matrix, #373) discover and probe no host
// binary: the scan adds well-known directories such as /opt/homebrew/bin on its own, whatever PATH says.
// A scan with an explicit fixture (`env`, `pathEnv` or `homeDir`) still runs.
function hostUtilityScanDisabledByEnv(opts = {}) {
  if (opts?.env || opts?.pathEnv !== undefined || opts?.homeDir) return false;
  return /^(?:1|true|yes)$/i.test(String(process.env.HM_DISABLE_HOST_DISCOVERY || '').trim());
}

/**
 * The scan for a run with host discovery disabled. A sandbox session (`HM_SANDBOX_ROOT`, #589) still
 * finds the fixtures inside its root: every directory outside the root is dropped, and nothing runs.
 */
function scanSandboxUtilities(opts = {}) {
  const root = String(process.env.HM_SANDBOX_ROOT || '').trim();
  if (!root) return [];
  const scanOpts = { ...opts, probeVersions: false, cacheOnly: true, osPkgResolver: undefined };
  const ctx = buildUtilityScanContext(scanOpts);
  const inRoot = (dir) => typeof dir === 'string' && isPathInsideDir(dir, root);
  const pathDirs = ctx.pathDirs.filter(inRoot);
  const safeProbeDirs = ctx.safeProbeDirs.filter(inRoot);
  const safeWellKnownDirs = ctx.safeWellKnownDirs.filter(inRoot);
  const scanCtx = {
    ...ctx,
    pathDirs,
    pathDirSet: new Set(pathDirs.map((d) => normalizeFsPath(d))),
    safeProbeDirs,
    wellKnownDirs: ctx.wellKnownDirs.filter(inRoot),
    safeWellKnownDirs,
    npmBinDir: inRoot(ctx.npmBinDir) ? ctx.npmBinDir : null,
    rawLocalAppData: inRoot(ctx.rawLocalAppData) ? ctx.rawLocalAppData : null,
    safeProbeEnv: buildSafeProbeEnv(ctx.envObj, [...safeProbeDirs, ...safeWellKnownDirs]),
  };
  return scanInstalledUtilitiesWithContext(scanOpts, scanCtx);
}

/**
 * Build the shared home, AppData, PATH, well-known bin, excluded checkout, and safe probe env
 * context used by both `scanInstalledUtilities` and `scanInstalledUtilitiesAsync`.
 */
export function buildUtilityScanContext(opts = {}) {
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : opts.env
        ? String(getEnvCaseInsensitive(envObj, 'HOME') || getEnvCaseInsensitive(envObj, 'USERPROFILE') || HOME)
        : HOME;
  const explicitEnvAppData = opts.env ? getEnvCaseInsensitive(opts.env, 'APPDATA') : undefined;
  const rawAppData =
    typeof opts.appDataDir === 'string' && opts.appDataDir.trim()
      ? opts.appDataDir.trim()
      : explicitEnvAppData
        ? String(explicitEnvAppData).trim()
        : opts.homeDir
          ? path.join(homeDir, 'AppData', 'Roaming')
          : getEnvCaseInsensitive(process.env, 'APPDATA') || (IS_WIN ? path.join(homeDir, 'AppData', 'Roaming') : null);
  const explicitEnvLocalAppData = opts.env ? getEnvCaseInsensitive(opts.env, 'LOCALAPPDATA') : undefined;
  const rawLocalAppData =
    typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()
      ? opts.localAppDataDir.trim()
      : explicitEnvLocalAppData
        ? String(explicitEnvLocalAppData).trim()
        : opts.homeDir
          ? path.join(homeDir, 'AppData', 'Local')
          : getEnvCaseInsensitive(process.env, 'LOCALAPPDATA') || (IS_WIN ? path.join(homeDir, 'AppData', 'Local') : null);
  const npmBinDir = rawAppData ? path.join(rawAppData, 'npm') : null;

  const rawPathEnv =
    opts.pathEnv !== undefined
      ? opts.pathEnv
      : getEnvCaseInsensitive(envObj, 'PATH') ?? '';
  const rawPathExt =
    opts.pathExt !== undefined
      ? opts.pathExt
      : getEnvCaseInsensitive(envObj, 'PATHEXT');

  const { dirs: pathDirs, dirSet: pathDirSet, safeProbeDirs, excludedRoots } = parseSafePathDirs(rawPathEnv, {
    // `cwd: null` skips checkout discovery ONLY for a cache-only scan (nothing is executed). A live
    // scan always keeps the checkout exclusions, so a checkout-local binary is never probed.
    cwd: opts.cwd === null && opts.cacheOnly === true ? null : opts.cwd || process.cwd(),
    homeDir,
    allowCwdPath: Boolean(opts.allowCwdPath),
  });
  const wellKnownDirs = buildWellKnownUserBinDirs(homeDir, rawAppData).filter(
    (d) => !pathDirSet.has(normalizeFsPath(d))
  );
  const safeWellKnownDirs = wellKnownDirs.filter((d) => isDirSafeForProbe(d, excludedRoots));
  const safeProbeEnv = buildSafeProbeEnv(envObj, [...safeProbeDirs, ...safeWellKnownDirs]);
  const winExts = IS_WIN ? getWinPathExts(rawPathExt ?? '.EXE;.CMD;.BAT;.PS1') : null;

  return {
    envObj,
    homeDir,
    rawAppData,
    rawLocalAppData,
    npmBinDir,
    pathDirs,
    pathDirSet,
    safeProbeDirs,
    excludedRoots,
    wellKnownDirs,
    safeWellKnownDirs,
    safeProbeEnv,
    winExts,
  };
}

function resolveSyncUtilityVersion(
  u,
  activePath,
  {
    opts,
    probeCache,
    useVersionCache,
    versionCache,
    sandboxGuard,
    versionTimeoutMs,
    safeProbeEnv,
    spawnSyncFn,
    newBinaryCacheEntries,
  }
) {
  const dedupKey = resolveProbeDedupKey(activePath);
  if (dedupKey && probeCache.has(dedupKey)) return probeCache.get(dedupKey);
  let version = readNpmShimPackageVersion(activePath, u.npmPkg || null);
  if (!version) {
    const sig = useVersionCache ? resolveUtilityBinarySignature(activePath) : null;
    const cachedVer = sig && versionCache ? getCachedBinaryVersion(sig, versionCache) : null;
    if (cachedVer) {
      version = cachedVer;
    } else if (
      (!sandboxGuard || isConfinedSandboxExecutable(activePath, opts.env || process.env)) &&
      !(
        !sandboxGuard &&
        isOfflineMode({
          env: opts.env || process.env,
          offline: opts.offline,
          configOffline: opts.configOffline,
        })
      )
    ) {
      version = probeUtilityVersion(activePath, { timeoutMs: versionTimeoutMs, env: safeProbeEnv, spawnSyncFn });
      if (version && sig && useVersionCache && !opts.skipCacheWrite) {
        newBinaryCacheEntries.push({ ...sig, version });
      }
    }
  }
  if (dedupKey) probeCache.set(dedupKey, version);
  return version;
}

function scanInstalledUtilitiesWithContext(opts, scanCtx) {
  const registry = opts.registry || getActiveRegistry();
  // `onlyIds` (#266) narrows the scan to the listed utilities: no other binary is resolved or probed.
  const onlyIds = Array.isArray(opts.onlyIds) ? new Set(opts.onlyIds) : null;
  const allCatalogUtilities = Array.isArray(registry?.utilities) ? registry.utilities : [];
  const catalogUtilities = onlyIds ? allCatalogUtilities.filter((u) => onlyIds.has(u?.id)) : allCatalogUtilities;
  const { homeDir, rawLocalAppData, npmBinDir, pathDirs, excludedRoots, wellKnownDirs, safeProbeEnv, winExts } = scanCtx;

  const probeVersions = opts.probeVersions !== false;
  const allowUntrustedProbes = Boolean(opts.allowUntrustedProbes);
  const trustedCmds = allowUntrustedProbes ? null : getTrustedBundledUtilityCmds();
  const versionTimeoutMs =
    Number.isFinite(opts.versionTimeoutMs) && opts.versionTimeoutMs > 0
      ? opts.versionTimeoutMs
      : DEFAULT_VERSION_TIMEOUT_MS;
  const installedHarnesses = opts.installedHarnesses ?? [];
  const onlyInstalled = Boolean(opts.onlyInstalled);
  const spawnSyncFn = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
  const cacheOpts = opts.cacheDir ? { cacheDir: opts.cacheDir } : {};
  const versionCacheDir = path.dirname(getVersionCachePath(cacheOpts));
  const startWipeMarker = readCacheWipeMarker(versionCacheDir);
  const useVersionCache =
    opts.useVersionCache !== undefined
      ? Boolean(opts.useVersionCache)
      : Boolean(opts.cacheDir) || typeof opts.spawnSync !== 'function';
  const versionCache = probeVersions && useVersionCache ? readVersionCache(cacheOpts) : null;
  const newBinaryCacheEntries = [];

  const probeCache = new Map();
  const results = [];
  // One resolver per scan: each owned path is queried at most once, and never during a cache-only scan.
  const wingetOwnerResolver = resolveScanWingetOwnerResolver(opts, scanCtx, resolveStandaloneInstallerCommand);
  const sandboxGuard = getSandboxProbeGuard(scanCtx.envObj);
  const blockedCmds = sandboxGuard ? new Set() : null;
  const findCmd = (cmds, dirs, exts) => findCommandInDirs(cmds, dirs, exts, { sandboxGuard, blockedCmds, utilityScan: true });
  const osPkgResolver =
    opts.osPkgResolver && typeof opts.osPkgResolver.resolve === 'function'
      ? opts.osPkgResolver
      : createOsPackageOwnerResolver({
          runner: opts.osPkgProbeRunner,
          probes: opts.osPkgProbes !== false && opts.cacheOnly !== true,
          env: scanCtx.envObj,
        });

  for (const u of catalogUtilities) {
    if (!u || typeof u !== 'object' || !u.id) continue;

    const cmdNames = collectUtilityCommandNames(u, IS_WIN);

    const isRexUtil = u.id === REX_SERVER_UTILITY_ID;
    const rexSync = isRexUtil ? resolveRexUtilitySyncHit(opts, scanCtx, { probeVersions }) : null;
    const { hit, inPath } = rexSync || resolveUtilityCommandHit(u, cmdNames, pathDirs, wellKnownDirs, winExts, findCmd);
    const rexDet = rexSync?.rexDet || null;

    const installed = Boolean(hit);
    if (onlyInstalled && !installed) continue;

    const activePath = hit ? hit.path : null;
    const activeDir = hit ? hit.dir : null;
    const platformOpt = typeof opts.platform === 'string' ? { platform: opts.platform } : {};
    const wingetIds = extractValidatedWingetIds(u);
    let matchedNodeWingetId = null;
    const classifyOpts = {
      ...platformOpt,
      homeDir,
      localAppDataDir: rawLocalAppData,
      osPkgResolver,
      wingetOwnerResolver,
      wingetId: wingetIds[0] || null,
      wingetIds,
      utilityId: u.id,
      env: scanCtx.envObj,
      npmPkg: u.npmPkg,
      pypiPackage: extractUtilityPypiPackage(u),
      ...(u.id === 'util-node' ? { onWingetPackageId: (id) => { matchedNodeWingetId = id; } } : {}),
      ...(opts.realpathSync !== undefined ? { realpathSync: opts.realpathSync } : {}),
      ...(typeof opts.existsSync === 'function' ? { existsSync: opts.existsSync } : {}),
      ...(typeof opts.readdirSync === 'function' ? { readdirSync: opts.readdirSync } : {}),
    };
    const source = installed ? (rexDet?.sourceOverride || classifyUtilitySource(activePath, activeDir, inPath, npmBinDir, classifyOpts)) : null;
    const pkgOwner = installed
      ? describeUtilityPackageOwner(u, source, activePath, { ...platformOpt, osPkgResolver, env: scanCtx.envObj, homeDir })
      : { osPackageManager: null, osPackageName: null, updateGuidance: null };
    const bundledInfo =
      installed && typeof source === 'string' && source.startsWith('bundled (')
        ? detectBundledUtilityHarness(activePath, classifyOpts)
        : null;
    const matchedCmdKey = hit?.command ? (IS_WIN ? hit.command.toLowerCase() : hit.command) : null;
    const inExcludedCheckout =
      installed &&
      (!isDirSafeForProbe(activeDir, excludedRoots) || isExecutableInsideExcludedRoots(activePath, excludedRoots));
    const probeTrusted =
      (allowUntrustedProbes || Boolean(matchedCmdKey && trustedCmds?.has(matchedCmdKey))) && !inExcludedCheckout;
    const version = isRexUtil
      ? rexDet?.version || null
      : installed && probeVersions && probeTrusted
        ? resolveSyncUtilityVersion(u, activePath, {
            opts,
            probeCache,
            useVersionCache,
            versionCache,
            sandboxGuard,
            versionTimeoutMs,
            safeProbeEnv,
            spawnSyncFn,
            newBinaryCacheEntries,
          })
        : null;

    const ww = formatWorksWithSafe(u, installedHarnesses);
    const install = resolveRegistryInstallAction(u, 'utility', {
      ...platformOpt,
      ...(typeof opts.isWsl === 'boolean' ? { isWsl: opts.isWsl } : {}),
    });
    const installWin = cloneInstallAction(validateInstallAction(u.installWin)) || null;
    const installMac = cloneInstallAction(validateInstallAction(u.installMac)) || null;
    const updateAction =
      inExcludedCheckout || u.id === 'util-node'
        ? null
        : buildUtilityUpdateAction(u, source, { ...platformOpt, activePath, homeDir, appDataDir: scanCtx.rawAppData, localAppDataDir: rawLocalAppData, env: scanCtx.envObj });
    const updateWithheldReason =
      installed && !updateAction
        ? buildUtilityUpdateWithheldReason({
            source,
            activePath,
            bundledByHarnessName: bundledInfo?.harnessName || null,
            inExcludedCheckout,
            osPackageName: pkgOwner.osPackageName,
            updateGuidance: pkgOwner.updateGuidance,
          })
        : null;
    const githubRepo =
      typeof u.githubRepo === 'string' && u.githubRepo.trim()
        ? u.githubRepo.trim()
        : extractGithubRepoFromHomepage(u.homepage);

    const displayMeta = resolveUtilityDisplayMeta(u, hit);
    results.push({
      id: u.id,
      name: displayMeta.name,
      vendor: u.vendor || 'Community',
      category: u.category || 'Utility',
      kind: 'utility',
      type: 'UTIL',
      installed,
      version,
      ...(displayMeta.versionTool ? { versionTool: displayMeta.versionTool } : {}),
      latestVersion: null,
      outdated: false,
      activePath,
      activeDir,
      inPath,
      source,
      bundledByHarnessId: bundledInfo ? bundledInfo.harnessId : null,
      bundledByHarnessName: bundledInfo ? bundledInfo.harnessName : null,
      npmPkg: u.npmPkg || null,
      githubRepo: githubRepo || null,
      homepage: u.homepage || null,
      description: u.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: ww.worksWithLabel,
      install,
      installWin,
      installMac,
      updateAction,
      updateWithheldReason,
      osPackageManager: pkgOwner.osPackageManager,
      osPackageName: pkgOwner.osPackageName,
      updateGuidance: updateAction ? null : pkgOwner.updateGuidance,
    });
    if (isRexUtil) {
      applyRexUtilityMetadata(results[results.length - 1], rexDet, u);
    }
    if (u.id === 'util-node' && matchedCmdKey === 'node' && probeTrusted && !source?.startsWith('bundled (')) {
      const matchedWingetId = source === 'winget' ? matchedNodeWingetId : null;
      attachCachedNodeUtility(results[results.length - 1], {
        ...opts,
        ...platformOpt,
        homeDir,
        localAppDataDir: rawLocalAppData,
        env: scanCtx.envObj,
        osPkgResolver,
        ...(matchedWingetId ? { wingetPackageId: matchedWingetId } : {}),
      });
    }
  }

  if (newBinaryCacheEntries.length > 0 && !opts.skipCacheWrite) {
    withCacheWipeLock(versionCacheDir, () => {
      if (hasCacheWipeOccurred(versionCacheDir, startWipeMarker)) return;
      recordBinaryVersionCache(newBinaryCacheEntries, cacheOpts);
    });
  }

  return results;
}

/**
 * Scan catalog utilities across PATH (skipping UNC paths) and well-known user bin directories,
 * optionally probing `--version` safely with `shell: false`.
 *
 * @feature subprocess
 * @boundary Discovers installed catalog utilities and executes read-only version probes with shell: false outside excluded project checkouts.
 */
export function scanInstalledUtilities(opts = {}) {
  if ((opts?.env || process.env)?.HM_REPRO_OVERLAY) {
    const ov = getReproOverlayUtilities(opts);
    if (ov) return ov;
  }
  if (hostUtilityScanDisabledByEnv(opts)) return scanSandboxUtilities(opts);
  return scanInstalledUtilitiesWithContext(opts, buildUtilityScanContext(opts));
}

/**
 * Convenience helper returning only installed utilities from `scanInstalledUtilities`.
 */
export function getInstalledUtilities(opts = {}) {
  return scanInstalledUtilities({ ...opts, onlyInstalled: true });
}

/**
 * Async parallel variant of `scanInstalledUtilities` that discovers binaries synchronously (~5ms)
 * and probes installed `--version` outputs concurrently via `spawn` (`shell: false`, deduplicated by
 * resolved executable path, bounded concurrency, and AbortSignal process-group cleanup).
 *
 * @feature subprocess
 * @boundary Concurrently executes read-only utility version probes via spawn with shell: false, bounded concurrency, checkout exclusions, and AbortSignal teardown.
 */
export async function scanInstalledUtilitiesAsync(opts = {}) {
  if ((opts?.env || process.env)?.HM_REPRO_OVERLAY) {
    const ov = getReproOverlayUtilities(opts);
    if (ov) return ov;
  }
  if (hostUtilityScanDisabledByEnv(opts)) return scanSandboxUtilities(opts);
  const startWipeGen = getLocalCacheWipeGeneration();
  const probeVersions = opts.probeVersions !== false;
  const signal = opts.signal || null;
  const allowUntrustedProbes = Boolean(opts.allowUntrustedProbes);
  const trustedCmds = allowUntrustedProbes ? null : getTrustedBundledUtilityCmds();
  const scanCtx = buildUtilityScanContext(opts);
  const syncWingetProbes = Boolean(opts.wingetOwnerResolver);
  const list = scanInstalledUtilitiesWithContext(
    { ...opts, probeVersions: false, onlyInstalled: false, wingetProbes: syncWingetProbes, _deferRexProbe: true },
    scanCtx
  );
  const registryForWinget = opts.registry || getActiveRegistry();
  const rexScanPromise = signal?.aborted
    ? Promise.resolve()
    : finishRexServerUtilityScanAsync(list, opts, scanCtx, {
        probeVersions,
        classifyUtilitySource,
        buildUtilityUpdateAction,
        describeUtilityPackageOwner,
        buildUtilityUpdateWithheldReason,
        extractValidatedWingetId,
        createOsPackageOwnerResolver,
        wingetOwnerResolver: resolveScanWingetOwnerResolver(opts, scanCtx, resolveStandaloneInstallerCommand),
        catalogUtilities: registryForWinget?.utilities,
      }).catch(() => {});
  const finalizeList = () => (opts.onlyInstalled ? list.filter((u) => u.installed) : list);
  const wingetRefinePromise =
    syncWingetProbes || signal?.aborted
      ? Promise.resolve()
      : refineWingetUtilityOwnershipAsync(list, registryForWinget?.utilities, {
          ...(typeof opts.platform === 'string' ? { platform: opts.platform } : {}),
          env: scanCtx.envObj,
          homeDir: scanCtx.homeDir,
          localAppDataDir: scanCtx.rawLocalAppData,
          cwd: opts.cwd,
          signal,
          wingetProbes: opts.wingetProbes,
          wingetProbeCache: opts.wingetProbeCache,
          cacheOnly: opts.cacheOnly,
          offline: opts.offline,
          configOffline: opts.configOffline,
          runCapture: opts.wingetRunCapture,
          resolveCommand: resolveStandaloneInstallerCommand,
          realpathSync: opts.realpathSync,
          existsSync: opts.existsSync,
          readdirSync: opts.readdirSync,
          isRowExcluded: (u) => !isDirSafeForProbe(u.activeDir, scanCtx.excludedRoots) || isExecutableInsideExcludedRoots(u.activePath, scanCtx.excludedRoots),
        }).catch(() => {});
  if (!probeVersions || signal?.aborted) {
    if (!signal?.aborted) {
      await Promise.all([wingetRefinePromise, rexScanPromise]);
      finishNodeUtilityProbe(list, { ...opts, homeDir: scanCtx.homeDir, localAppDataDir: scanCtx.rawLocalAppData, env: scanCtx.envObj });
    }
    return finalizeList();
  }

  const { excludedRoots, safeProbeEnv } = scanCtx;
  const versionTimeoutMs =
    Number.isFinite(opts.versionTimeoutMs) && opts.versionTimeoutMs > 0
      ? opts.versionTimeoutMs
      : DEFAULT_VERSION_TIMEOUT_MS;
  const rawConc = Number(opts.concurrency);
  const concurrency =
    Number.isFinite(rawConc) && rawConc >= 1
      ? Math.min(Math.trunc(rawConc), MAX_PROBE_CONCURRENCY)
      : DEFAULT_PROBE_CONCURRENCY;
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const cacheOpts = opts.cacheDir ? { cacheDir: opts.cacheDir } : {};
  const versionCacheDir = path.dirname(getVersionCachePath(cacheOpts));
  const startWipeMarker = readCacheWipeMarker(versionCacheDir);
  const useVersionCache =
    opts.useVersionCache !== undefined
      ? Boolean(opts.useVersionCache)
      : Boolean(opts.cacheDir) || typeof opts.spawn !== 'function';
  const versionCache = useVersionCache ? readVersionCache(cacheOpts) : null;

  // Group eligible utilities by canonical resolved executable path so duplicates only spawn once.
  const jobsByKey = new Map();
  for (const u of list) {
    if (!u.installed || !u.activePath || u.id === REX_SERVER_UTILITY_ID) continue;
    if (!isDirSafeForProbe(u.activeDir, excludedRoots) || isExecutableInsideExcludedRoots(u.activePath, excludedRoots)) {
      continue;
    }
    if (!allowUntrustedProbes) {
      const base = path.basename(u.activePath, IS_WIN ? path.extname(u.activePath) : '');
      const key = IS_WIN ? base.toLowerCase() : base;
      if (!trustedCmds?.has(key)) continue;
    }
    const dedupKey = resolveProbeDedupKey(u.activePath) || u.activePath;
    let job = jobsByKey.get(dedupKey);
    if (!job) {
      job = { activePath: u.activePath, npmPkg: u.npmPkg || null, utilities: [], sig: null };
      jobsByKey.set(dedupKey, job);
    } else if (!job.npmPkg && u.npmPkg) {
      job.npmPkg = u.npmPkg;
    }
    job.utilities.push(u);
  }

  const jobs = [];
  for (const job of jobsByKey.values()) {
    // Prefer direct npm shim package.json read (zero spawn & always fresh on manifest version bumps).
    const fastPkgVer = readNpmShimPackageVersion(job.activePath, job.npmPkg);
    if (fastPkgVer) {
      for (const u of job.utilities) {
        u.version = fastPkgVer;
      }
      continue;
    }
    if (useVersionCache && versionCache) {
      const sig = resolveUtilityBinarySignature(job.activePath);
      job.sig = sig;
      const cachedVer = sig ? getCachedBinaryVersion(sig, versionCache) : null;
      if (cachedVer) {
        for (const u of job.utilities) {
          u.version = cachedVer;
        }
        continue;
      }
    }
    jobs.push(job);
  }
  // `cacheOnly` or active offline mode: never spawn utility binaries (e.g. go/cargo/uvx shims);
  // versions without a manifest or version-cache hit stay null.
  const sandboxGuard = getSandboxProbeGuard(opts.env || process.env);
  if (
    jobs.length === 0 ||
    opts.cacheOnly === true ||
    (!sandboxGuard && isOfflineMode({ env: opts.env || process.env, offline: opts.offline, configOffline: opts.configOffline }))
  ) {
    // Cached and npm-shim versions are set above: attach the Node.js runtime facts before this early return.
    await Promise.all([wingetRefinePromise, rexScanPromise]);
    finishNodeUtilityProbe(list, { ...opts, homeDir: scanCtx.homeDir, localAppDataDir: scanCtx.rawLocalAppData, env: scanCtx.envObj });
    return finalizeList();
  }

  const newBinaryCacheEntries = [];
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, jobs.length);
  const runWorker = async () => {
    while (nextIdx < jobs.length) {
      if (
        signal?.aborted ||
        (!sandboxGuard && isOfflineMode({ env: opts.env || process.env, offline: opts.offline, configOffline: opts.configOffline }))
      ) {
        return;
      }
      const job = jobs[nextIdx++];
      const ver =
        sandboxGuard && !isConfinedSandboxExecutable(job.activePath, opts.env || process.env)
          ? null
          : await probeUtilityVersionAsync(job.activePath, {
              timeoutMs: versionTimeoutMs,
              env: safeProbeEnv,
              npmPkg: job.npmPkg,
              signal,
              spawnFn,
            });
      if (signal?.aborted) return;
      for (const u of job.utilities) {
        u.version = ver;
      }
      if (ver && job.sig && useVersionCache && !opts.skipCacheWrite) {
        newBinaryCacheEntries.push({ ...job.sig, version: ver });
      }
    }
  };

  await Promise.all([wingetRefinePromise, rexScanPromise, ...Array.from({ length: workerCount }, () => runWorker())]);
  finishNodeUtilityProbe(list, { ...opts, homeDir: scanCtx.homeDir, localAppDataDir: scanCtx.rawLocalAppData, env: scanCtx.envObj });
  if (!signal?.aborted && newBinaryCacheEntries.length > 0 && !opts.skipCacheWrite) {
    withCacheWipeLock(versionCacheDir, () => {
      if (
        getLocalCacheWipeGeneration() !== startWipeGen ||
        hasCacheWipeOccurred(versionCacheDir, startWipeMarker)
      ) {
        return;
      }
      recordBinaryVersionCache(newBinaryCacheEntries, cacheOpts);
    });
  }
  return finalizeList();
}

export async function getInstalledUtilitiesAsync(opts = {}) {
  return scanInstalledUtilitiesAsync({ ...opts, onlyInstalled: true });
}

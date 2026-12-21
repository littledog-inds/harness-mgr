import path from 'node:path';
import { planLocalNpmRepair } from '../local-npm-repair.js';
import { getEffectiveCatalog, normalizeSupportTier } from '../catalog.js';
import { loadConfig } from '../config.js';
import { getHostArch, detectHarnessArch, evaluateArchMatch } from '../arch.js';
import { IS_WIN } from '../platform.js';
import { hasCacheWipeOccurred, readCacheWipeMarker, withCacheWipeLock } from '../fs-safe.js';
import {
  getVersionCachePath,
  readVersionCache,
  getCachedInstalledVersion,
  recordInstalledVersionCache,
  hydrateHarnessesFromVersionCache,
} from '../versions.js';
import { getLocalCacheWipeGeneration, isOfflineMode } from '../net.js';
import { getReproOverlayHarnesses, isConfinedSandboxExecutable } from '../repro/overlay.js';
import {
  APPDATA,
  findAllOnPath,
  findKnownLocationInstalls,
  getPathDirInfo,
  getSizeBytes,
  normalizeDir,
  resolveDiscoveryRoots,
  resolveRealPathLower,
} from './paths.js';
import { readGlobalNpmPackages } from './npm.js';
import { classifyInstall } from './classify.js';
import { buildRemoveAction, resolveInstallAction, resolveUpdateAction } from './update-actions.js';
import {
  applyCachedProbeFallback,
  getBinaryFileSignature,
  probeBinaryVersion,
  resolveHealthWithPath,
} from './probe.js';
import { scanLeftoverArtifacts } from './artifacts.js';
import {
  buildArchNote,
  buildFixArchActionWithScriptRt,
  classifyScriptRuntimeArch,
} from './arch-actions.js';

function normalizeOnlyIds(raw) {
  if (!Array.isArray(raw) && !(raw instanceof Set)) return null;
  const ids = [...raw].filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim().toLowerCase());
  return new Set(ids);
}

function collectHarnessHits(harness, pathDirs, pathDirSet, knownBinDirs, confinedProbes = false, env = process.env) {
  // 1. Check known install locations FIRST so off-PATH binaries and orphaned copies are always found
  const knownHits = [];
  for (const cmd of harness.commands) {
    for (const hit of findKnownLocationInstalls(cmd, harness, pathDirSet, knownBinDirs)) {
      if (!confinedProbes || isConfinedSandboxExecutable(hit.path, env)) knownHits.push(hit);
    }
  }

  // 2. Walk PATH in resolution order so the active shell binary always comes first when on PATH
  const pathHits = [];
  for (const cmd of harness.commands) {
    for (const hit of findAllOnPath(cmd, pathDirs)) {
      if (!confinedProbes || isConfinedSandboxExecutable(hit.path, env)) pathHits.push(hit);
    }
  }

  // 3. Merge: PATH hits first (exact shell priority), followed by off-PATH known-location hits
  // Deduplicate by both normalized dir+cmd AND resolved realpath so junctions/symlinks (e.g. Herdr) aren't double-counted
  const allHits = [];
  const seenHitDirs = new Set();
  const seenRealPaths = new Set();
  for (const hit of [...pathHits, ...knownHits]) {
    const key = `${normalizeDir(hit.dir)}::${hit.command.toLowerCase()}`;
    const real = resolveRealPathLower(hit.path);
    if (seenHitDirs.has(key) || (real && seenRealPaths.has(real))) continue;
    seenHitDirs.add(key);
    if (real) seenRealPaths.add(real);
    allHits.push(hit);
  }
  return allHits;
}

function collectGlobalNpmInstalls(harness, globalNpm) {
  const npmInstalls = [];
  for (const pkg of harness.npmPackages || []) {
    const entries = globalNpm.get(pkg);
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        npmInstalls.push(entry);
      }
    }
  }
  return npmInstalls;
}

function buildNotInstalledHarnessItem(harness, tier, defaultInstallAction) {
  return {
    ...harness,
    tier,
    defaultInstall: defaultInstallAction,
    installed: false,
    inPath: false,
    activePath: null,
    activeCommand: null,
    installedVersion: null,
    binaryMtimeMs: null,
    binarySizeBytes: null,
    fromVersionCache: false,
    source: null,
    packageManager: null,
    packageName: null,
    brewKind: null,
    brewPrefix: null,
    scoopScope: null,
    localPackageManager: null,
    managedByApp: null,
    npmPackage: harness.npmPackages?.[0] || null,
    packageDir: null,
    health: 'not-installed',
    healthNote: null,
    duplicates: [],
    npmInstalls: [],
    updateAction: null,
    removeAction: null,
    addToPathAction: null,
  };
}

async function resolveHarnessProbe({
  allHits,
  primaryHit,
  harness,
  meta,
  npmInstalls,
  binarySig,
  cachedEntry,
  useCachedInstalledOnly,
  offlineSkipProbes,
  signal,
  env,
}) {
  if (allHits.length === 0) {
    return {
      version: npmInstalls[0].version || 'unknown',
      health: 'ok',
      healthNote: null,
      timedOut: false,
      fromVersionCache: false,
    };
  }
  if (useCachedInstalledOnly || offlineSkipProbes) {
    if (meta.source === 'VS Code shim') {
      return {
        version: null,
        health: 'shim-only',
        healthNote: 'VS Code shim detected (standalone CLI not installed)',
        timedOut: false,
        fromVersionCache: false,
        needsLiveProbe: true,
      };
    }
    if (cachedEntry && !meta.localVersion) {
      return {
        version: cachedEntry.installedVersion,
        health: 'ok',
        healthNote: null,
        timedOut: false,
        fromVersionCache: true,
        cachedCheckedAt: cachedEntry.checkedAt ?? null,
        needsLiveProbe: true,
      };
    }
    return {
      version: meta.localVersion || 'unknown',
      health: 'ok',
      healthNote: null,
      timedOut: false,
      fromVersionCache: false,
      needsLiveProbe: true,
    };
  }
  if (signal?.aborted) return null;
  const liveProbe = await probeBinaryVersion(primaryHit, harness, meta, signal, env);
  if (signal?.aborted) return null;
  return applyCachedProbeFallback(liveProbe, cachedEntry, binarySig);
}

function collectHarnessDuplicates({
  allHits,
  primaryHit,
  harness,
  meta,
  npmInstalls,
  globalNpm,
  discovery,
  pathDirSet,
  useCachedInstalledOnly,
}) {
  // Build duplicate list (deduplicate multi-bin aliases inside the exact same install folder
  // and canonical physical package directories so aliased/symlinked prefixes never double-count)
  const duplicates = [];
  const seenInstallKeys = new Set([
    `${normalizeDir(primaryHit.dir)}::${(meta.npmPackage || '').toLowerCase()}`,
  ]);
  const seenPackageRealDirs = new Set();
  if (meta.packageDir) {
    const realPrimaryPkg = resolveRealPathLower(meta.packageDir);
    if (realPrimaryPkg) seenPackageRealDirs.add(realPrimaryPkg);
  }

  for (const hit of allHits.slice(1)) {
    const dupMeta = classifyInstall(hit, harness, globalNpm, discovery.npmBinDirs);
    // Never treat VS Code's built-in copilot shim as a removable duplicate when a real CLI is installed
    if (dupMeta.source === 'VS Code shim') continue;
    const installKey = `${normalizeDir(hit.dir)}::${(dupMeta.npmPackage || '').toLowerCase()}`;
    const realDupPkg = dupMeta.packageDir ? resolveRealPathLower(dupMeta.packageDir) : '';
    if (seenInstallKeys.has(installKey) || (realDupPkg && seenPackageRealDirs.has(realDupPkg))) continue;
    seenInstallKeys.add(installKey);
    if (realDupPkg) seenPackageRealDirs.add(realDupPkg);
    const sizeTarget = dupMeta.packageDir || hit.path;
    duplicates.push({
      command: hit.command,
      path: hit.path,
      source: dupMeta.source,
      npmPackage: dupMeta.npmPackage,
      packageDir: dupMeta.packageDir,
      version: dupMeta.localVersion,
      offPath: Boolean(hit.offPath),
      sizeBytes: useCachedInstalledOnly ? 0 : getSizeBytes(sizeTarget, 5),
      reason: hit.offPath
        ? 'installed off PATH (orphaned)'
        : hit.command === primaryHit.command
          ? 'shadowed on PATH'
          : 'extra install on PATH',
      removeAction: buildRemoveAction(dupMeta, hit.path),
    });
  }

  // Check for extra global npm packages not already represented
  for (const np of npmInstalls) {
    const npmBinLower = normalizeDir(
      np.binDir ||
        discovery.npmBinDirs?.[0] ||
        (IS_WIN ? path.join(APPDATA, 'npm') : path.dirname(process.execPath))
    );
    const key = `${npmBinLower}::${np.name.toLowerCase()}`;
    const realNpDir = resolveRealPathLower(np.dir);
    if (seenInstallKeys.has(key) || (realNpDir && seenPackageRealDirs.has(realNpDir))) continue;
    seenInstallKeys.add(key);
    if (realNpDir) seenPackageRealDirs.add(realNpDir);
    const dupMeta = {
      source: `npm (${np.name})`,
      npmPackage: np.name,
      npmPrefix: np.npmPrefix || null,
      packageDir: np.dir,
      localVersion: np.version,
    };
    duplicates.push({
      command: np.name,
      path: np.dir,
      source: dupMeta.source,
      npmPackage: np.name,
      packageDir: np.dir,
      version: np.version,
      offPath: !pathDirSet.has(npmBinLower),
      sizeBytes: useCachedInstalledOnly ? 0 : getSizeBytes(np.dir, 5),
      reason: 'duplicate global npm package',
      // Carry exact prefix into removal action; withhold removal if prefix cannot be determined safely
      removeAction: dupMeta.npmPrefix ? buildRemoveAction(dupMeta, np.dir) : null,
    });
  }

  return duplicates;
}

async function scanSingleHarness(harness, ctx) {
  const {
    cfg,
    ignoredSet,
    discovery,
    globalNpm,
    pathDirs,
    pathDirSet,
    hostArch,
    versionCache,
    bypassVersionCache,
    useCachedInstalledOnly,
    offlineSkipProbes,
    signal,
    env,
  } = ctx;

  const confinedProbes = Boolean('confinedProbes' in discovery && discovery.confinedProbes);
  const allHits = collectHarnessHits(harness, pathDirs, pathDirSet, discovery.knownBinDirs, confinedProbes, env);
  const npmInstalls = collectGlobalNpmInstalls(harness, globalNpm);
  const defaultInstallAction = resolveInstallAction(harness);
  const tier = normalizeSupportTier(harness.tier, 2);

  if (allHits.length === 0 && npmInstalls.length === 0) {
    return buildNotInstalledHarnessItem(harness, tier, defaultInstallAction);
  }

  const fallbackNpmDir =
    npmInstalls[0]?.binDir ||
    discovery.npmBinDirs?.[0] ||
    (IS_WIN ? path.join(APPDATA, 'npm') : path.dirname(process.execPath));
  const primaryHit = allHits[0] || {
    command: harness.commands[0],
    path: npmInstalls[0].dir,
    dir: fallbackNpmDir,
    ext: '',
    offPath: !pathDirSet.has(normalizeDir(fallbackNpmDir)),
  };
  const primaryInPath = !primaryHit.offPath;

  const meta = classifyInstall(primaryHit, harness, globalNpm, discovery.npmBinDirs);
  const binarySig = allHits.length > 0 ? getBinaryFileSignature(primaryHit.path) : null;
  const cachedEntry =
    binarySig && !bypassVersionCache ? getCachedInstalledVersion(harness.id, binarySig, versionCache) : null;

  const probe = await resolveHarnessProbe({
    allHits,
    primaryHit,
    harness,
    meta,
    npmInstalls,
    binarySig,
    cachedEntry,
    useCachedInstalledOnly,
    offlineSkipProbes,
    signal,
    env,
  });
  if (!probe) return null;

  const duplicates = collectHarnessDuplicates({
    allHits,
    primaryHit,
    harness,
    meta,
    npmInstalls,
    globalNpm,
    discovery,
    pathDirSet,
    useCachedInstalledOnly,
  });

  // If it's ONLY a VS Code shim and not installed, treat as not installed (but record shim note)
  const isShimOnly = probe.health === 'shim-only' && duplicates.length === 0;

  // Dynamic latestSource override if we detected a specific npm package (e.g. pi legacy vs new),
  // except legacy OpenCode 1.x (`opencode-ai`), which stays pointed at `@opencode/cli` so 2.x updates are detected.
  let latestSource = harness.latestSource;
  if (meta.npmPackage && !(harness.id === 'opencode' && meta.npmPackage === 'opencode-ai')) {
    latestSource = { type: 'npm', pkg: meta.npmPackage };
  }

  const rawArch = detectHarnessArch(primaryHit, meta, { pathDirs });
  const archEval = evaluateArchMatch(rawArch, hostArch);

  const pinnedVersion = cfg.pinnedVersions?.[harness.id] || null;
  const ignored = ignoredSet.has(String(harness.id ?? '').trim().toLowerCase());
  const overrideCmd = cfg.updateOverrides?.[harness.id] || null;

  const resolvedHealth = resolveHealthWithPath(probe, primaryInPath, primaryHit.dir);

  const scriptRt =
    archEval.mismatch && archEval.status !== 'incompatible'
      ? classifyScriptRuntimeArch({ activePath: primaryHit.path, source: meta.source }, archEval, { pathDirs })
      : null;

  /** @type {Record<string, any>} */
  const item = {
    ...harness,
    tier,
    defaultInstall: defaultInstallAction,
    installed: !isShimOnly,
    ignored,
    pinnedVersion,
    inPath: primaryInPath,
    shimOnly: isShimOnly,
    activePath: primaryHit.path,
    activeDir: primaryHit.dir,
    activeCommand: primaryHit.command,
    installedVersion: probe.version,
    binaryMtimeMs: binarySig?.mtimeMs ?? null,
    binarySizeBytes: binarySig?.sizeBytes ?? null,
    fromVersionCache: Boolean(probe.fromVersionCache),
    ...(probe.needsLiveProbe ? { needsLiveProbe: true } : {}),
    ...(probe.cachedCheckedAt ? { cachedCheckedAt: probe.cachedCheckedAt } : {}),
    source: meta.source,
    packageManager: meta.packageManager || null,
    packageName: meta.packageName || null,
    brewKind: meta.brewKind || null,
    brewPrefix: meta.brewPrefix || null,
    scoopScope: meta.scoopScope || null,
    localPackageManager: meta.localPackageManager || null,
    localRegistrySpecValid: meta.localRegistrySpecValid ?? null,
    voltaRootMismatch: Boolean(meta.voltaRootMismatch),
    managerRootMismatch: Boolean(meta.managerRootMismatch),
    managedByApp: meta.managedByApp || null,
    ...(meta.pythonToolAmbiguous ? { pythonToolAmbiguous: true } : {}),
    npmPackage: meta.npmPackage,
    npmPrefix: meta.npmPrefix || null,
    packageDir: meta.packageDir,
    arch: archEval.arch,
    hostArch: archEval.hostArch,
    archStatus: archEval.status,
    archMismatch: archEval.mismatch,
    archLabel: archEval.label,
    archNote: buildArchNote(harness, archEval, scriptRt),
    sizeBytes: useCachedInstalledOnly ? 0 : getSizeBytes(meta.packageDir || primaryHit.path, 5),
    latestSource,
    health: resolvedHealth.health,
    healthNote: resolvedHealth.healthNote,
    healthDetail: probe.healthDetail || null,
    staleLockPath: probe.staleLockPath || null,
    duplicates,
    npmInstalls,
    removeAction: buildRemoveAction(meta, primaryHit.path),
    addToPathAction: !primaryInPath
      ? { dir: primaryHit.dir, label: `Add ${primaryHit.dir} to User PATH` }
      : null,
    repairAction: harness.repairAction || (probe.health === 'needs-repair' && meta.localPackageManager !== 'npm' ? resolveUpdateAction({ id: harness.id, health: 'needs-repair' }) : null),
    doctorAction: harness.doctorAction || null,
  };
  if (!item.repairAction && meta.localPackageManager === 'npm') item.repairAction = planLocalNpmRepair(item);
  item.updateAction = overrideCmd
    ? {
        label: overrideCmd,
        cmd: IS_WIN ? 'pwsh' : 'bash',
        args: IS_WIN ? ['-NoProfile', '-Command', overrideCmd] : ['-lc', overrideCmd],
      }
    : resolveUpdateAction(item);
  item.fixArchAction = buildFixArchActionWithScriptRt(item, archEval, { pathDirs }, scriptRt);
  return item;
}

/**
 * Scan the host for all cataloged harnesses, duplicates, off-PATH installs, architecture mismatches, and leftover artifacts.
 */
export async function scanHostHarnesses(opts = {}) {
  if ((opts?.env || process.env)?.HM_REPRO_OVERLAY) {
    const ov = getReproOverlayHarnesses(opts);
    if (ov) return ov;
  }
  const startWipeGen = getLocalCacheWipeGeneration();
  const signal = opts?.signal || null;
  if (signal?.aborted) {
    return { harnesses: [], artifacts: [] };
  }
  const cacheDir = opts?.cacheDir ?? null;
  const useCachedInstalledOnly = Boolean(opts?.useCachedInstalledOnly);
  const skipCacheWrite = Boolean(opts?.skipCacheWrite);
  const cacheOpts = cacheDir ? { cacheDir } : {};
  const versionCacheDir = path.dirname(getVersionCachePath(cacheOpts));
  const startWipeMarker = readCacheWipeMarker(versionCacheDir);
  // Tiered refresh (#266): `onlyIds` narrows the scan to the listed harnesses (no other binary is probed, no
  // artifact sweep); `bypassVersionCache` drops the binary-signature version fallback so a probe is never masked.
  const onlyIds = normalizeOnlyIds(opts?.onlyIds);
  const bypassVersionCache = Boolean(opts?.bypassVersionCache);

  const cfg = opts?.config && typeof opts.config === 'object' ? opts.config : loadConfig();
  const fullCatalog = getEffectiveCatalog(cfg.customHarnesses);
  const catalog = onlyIds ? fullCatalog.filter((h) => onlyIds.has(String(h.id).toLowerCase())) : fullCatalog;
  const ignoredSet = new Set(
    (Array.isArray(cfg.ignoredHarnesses) ? cfg.ignoredHarnesses : [])
      .filter((s) => typeof s === 'string')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const discovery = resolveDiscoveryRoots(opts);
  const offlineSkipProbes =
    !('confinedProbes' in discovery && discovery.confinedProbes) &&
    isOfflineMode({
      env: opts?.env || process.env,
      offline: opts?.offline,
      configOffline: opts?.configOffline,
    });
  const globalNpm = readGlobalNpmPackages(discovery.npmRoots);
  const { dirs: pathDirs, dirSet: pathDirSet } = getPathDirInfo(discovery.pathDirs);
  const hostArch = getHostArch();
  const versionCache = readVersionCache(cacheOpts);

  const ctx = {
    cfg,
    ignoredSet,
    discovery,
    globalNpm,
    pathDirs,
    pathDirSet,
    hostArch,
    versionCache,
    bypassVersionCache,
    useCachedInstalledOnly,
    offlineSkipProbes,
    signal,
    env: opts?.env || process.env,
  };

  const results = await Promise.all(catalog.map((harness) => scanSingleHarness(harness, ctx)));
  const harnesses = signal?.aborted ? [] : results.filter(Boolean);

  if (!useCachedInstalledOnly && !offlineSkipProbes && !skipCacheWrite && !signal?.aborted) {
    const verifiedHarnesses = harnesses.filter((h) => h && !h.needsLiveProbe);
    if (verifiedHarnesses.length > 0) {
      withCacheWipeLock(versionCacheDir, () => {
        if (
          getLocalCacheWipeGeneration() !== startWipeGen ||
          hasCacheWipeOccurred(versionCacheDir, startWipeMarker)
        ) {
          return;
        }
        recordInstalledVersionCache(verifiedHarnesses, { ...cacheOpts, skipUnverified: true });
      });
    }
  }

  const artifacts =
    useCachedInstalledOnly || onlyIds || signal?.aborted
      ? []
      : scanLeftoverArtifacts({
          config: cfg,
          ...(discovery.artifactDirs !== null ? { checkDirs: discovery.artifactDirs } : {}),
        });
  return { harnesses, artifacts };
}

/**
 * Fast frame-1 startup scan: purely cache/metadata-only (never spawns `--version` probes),
 * reuses verified cached installed versions, marks cache misses with `needsLiveProbe: true`,
 * and hydrates cached `latestVersion` / `updateStatus` from `version-cache.json`.
 */
export async function scanHostHarnessesFast(opts = {}) {
  const result = await scanHostHarnesses({
    ...opts,
    useCachedInstalledOnly: true,
    skipCacheWrite: true,
  });
  hydrateHarnessesFromVersionCache(result.harnesses, opts?.cacheDir ? { cacheDir: opts.cacheDir } : {});
  return result;
}

import { checkLatestVersions, compareSemver, readVersionCache } from '../versions.js';
import { refreshNodeUtility } from '../node-utility.js';
import {
  applyBrewUtilityLatestResults,
  applyCachedBrewUtilityLatestVersions,
  fetchBrewOutdatedForUtilities,
} from '../utility-version-helpers.js';
import { resolveBrewKeg } from './os-owners.js';
import { isNonActionableUtility } from './classify.js';

function buildUtilityLatestSource(u) {
  if (typeof u?.npmPkg === 'string' && u.npmPkg.trim()) {
    return { type: 'npm', pkg: u.npmPkg.trim() };
  }
  if (typeof u?.githubRepo === 'string' && u.githubRepo.trim()) {
    return { type: 'github', repo: u.githubRepo.trim() };
  }
  return { type: 'none' };
}

export function computeIsOutdated(version, latestVersion) {
  if (!version || !latestVersion) return false;
  const cmp = compareSemver(version, latestVersion);
  return cmp !== null && cmp < 0;
}

function computeUtilityUpdateStatus(version, latestVersion, inPath = true, nonActionable = false) {
  if (inPath === false) return 'not-in-path';
  if (nonActionable || !latestVersion) return 'managed';
  if (!version) return 'unknown';
  const cmp = compareSemver(version, latestVersion);
  if (cmp === null) return 'unknown';
  if (cmp < 0) return 'outdated';
  if (cmp > 0) return 'ahead';
  return 'up-to-date';
}

function applyUtilityUpdateState(u, latest) {
  const nonActionable = isNonActionableUtility(u);
  u.outdated = !nonActionable && computeIsOutdated(u.version, latest);
  u.updateStatus = computeUtilityUpdateStatus(u.version, latest, u.inPath, nonActionable);
}

/**
 * Check latest available versions for installed utilities with `npmPkg` or `githubRepo`,
 * reusing `checkLatestVersions` and `version-cache.json` for fast cached startup and resilient offline handling.
 */
export async function checkUtilityLatestVersions(utilities, opts = {}) {
  if (!Array.isArray(utilities)) return [];

  const checkable = [];
  const adapterToUtil = new Map();
  let cachedVersionData = null;
  if (opts.cacheOnly === true) {
    try {
      cachedVersionData = readVersionCache(opts);
    } catch {
      cachedVersionData = null;
    }
  }

  for (const u of utilities) {
    if (!u || typeof u !== 'object') continue;
    if (!u.installed) {
      u.outdated = false;
      continue;
    }
    if (u.id === 'util-node') {
      if (u.nodeRuntime) await refreshNodeUtility(u, opts);
      applyUtilityUpdateState(u, u.latestVersion);
      continue;
    }
    const latestSource = buildUtilityLatestSource(u);
    if (latestSource.type === 'none') {
      applyUtilityUpdateState(u, u.latestVersion);
      continue;
    }

    if (opts.cacheOnly === true) {
      const sourceKey = latestSource.type === 'npm' ? `npm:${latestSource.pkg}` : `github:${latestSource.repo}`;
      const cachedSource = cachedVersionData && Object.hasOwn(cachedVersionData, sourceKey) ? cachedVersionData[sourceKey] : null;
      const cachedById = cachedVersionData?.installedById && Object.hasOwn(cachedVersionData.installedById, u.id) ? cachedVersionData.installedById[u.id] : null;
      const matchingById = cachedById && (!cachedById.latestSourceKey || cachedById.latestSourceKey === sourceKey) ? cachedById : null;
      const latest = cachedSource?.version || matchingById?.latestVersion || u.latestVersion || null;
      u.latestVersion = latest;
      applyUtilityUpdateState(u, latest);
      continue;
    }

    const adapter = {
      id: u.id,
      installed: true,
      installedVersion: u.version || null,
      latestVersion: u.latestVersion || null,
      githubRepo: u.githubRepo || null,
      latestSource,
    };
    checkable.push(adapter);
    adapterToUtil.set(adapter, u);
  }

  if (opts.cacheOnly === true) {
    applyCachedBrewUtilityLatestVersions(utilities, cachedVersionData, { resolveBrewKeg, buildUtilityLatestSource, compareSemver, computeUtilityUpdateStatus });
    return utilities;
  }

  const brewPromise = fetchBrewOutdatedForUtilities(utilities, opts, { resolveBrewKeg });
  if (checkable.length > 0) {
    try {
      await checkLatestVersions(checkable, {
        ...opts,
        includeStars: opts.includeStars ?? false,
      });
      for (const adapter of checkable) {
        const u = adapterToUtil.get(adapter);
        if (!u) continue;
        u.latestVersion = adapter.latestVersion || null;
        if (adapter.latestCheckStatus !== undefined) u.latestCheckStatus = adapter.latestCheckStatus;
        if (adapter.latestCheckError !== undefined) u.latestCheckError = adapter.latestCheckError;
        if (adapter.latestCheckFailed !== undefined) u.latestCheckFailed = adapter.latestCheckFailed;
        applyUtilityUpdateState(u, u.latestVersion);
      }
    } catch {
      for (const u of adapterToUtil.values()) {
        u.latestCheckFailed = true;
        applyUtilityUpdateState(u, u.latestVersion);
      }
    }
  }
  const brewState = await brewPromise.catch(() => null);
  applyBrewUtilityLatestResults(brewState, opts, { buildUtilityLatestSource, compareSemver, computeUtilityUpdateStatus });

  return utilities;
}

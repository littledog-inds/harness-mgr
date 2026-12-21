// Doctor cache-bloat fixability classification, planning, and recency-guarded application (#913)

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { normalizeFsPath } from '../platform.js';
import { lstatSafe, isPathInsideDir } from '../fs-safe.js';
import { formatBytes } from '../updater.js';
import { isRemoteOrWslUncPathLocal } from './helpers.js';
import {
  DEFAULT_CACHE_BLOAT_BYTES,
  DEFAULT_STATE_BLOAT_WARN_BYTES,
  DEFAULT_CACHE_PRUNE_MIN_AGE_MS,
} from './constants.js';

const MAX_CACHE_MEASURE_DEPTH = 6;
const MAX_CACHE_MEASURE_ENTRIES = 10000;

const RETENTION_MANAGED_SEGMENT_PAIRS = Object.freeze([
  ['.claude', 'debug'],
  ['.claude', 'file-history'],
  ['.gemini', 'tmp'],
]);

function getRetentionManagedStateDirs(homeDir) {
  const home = path.resolve(homeDir || os.homedir());
  return [
    path.join(home, '.claude', 'debug'),
    path.join(home, '.claude', 'file-history'),
    path.join(home, '.gemini', 'tmp'),
  ];
}

export function isRetentionManagedStateDir(dirPath, homeDir = null, platform = process.platform) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  const fsPlatform = process.platform === 'win32' ? 'win32' : platform;
  const resolved = path.resolve(dirPath.trim());
  const retentionDirs = getRetentionManagedStateDirs(homeDir || os.homedir());
  if (retentionDirs.some((rmd) => isPathInsideDir(resolved, rmd, fsPlatform))) {
    return true;
  }
  const segs = resolved
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  for (let i = 0; i < segs.length - 1; i++) {
    for (const [parentSeg, childSeg] of RETENTION_MANAGED_SEGMENT_PAIRS) {
      if (segs[i] === parentSeg && segs[i + 1] === childSeg) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Returns true if `dirPath` points at a log directory (e.g. `~/.codex/log`, `.../logs`).
 * Log directories are demoted out of unconfirmed Tier 1 `safe-auto` to Tier 2 `confirm-with-diff`.
 * @param {string} dirPath
 * @returns {boolean}
 */
export function isLogCacheDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  const base = path.basename(path.resolve(dirPath.trim())).toLowerCase();
  return base === 'log' || base === 'logs';
}

function measureDirBytesBounded(rootDir, { minAgeMs = 0, nowMs = Date.now() } = {}) {
  const lstRoot = lstatSafe(rootDir);
  if (!lstRoot || lstRoot.isSymbolicLink() || !lstRoot.isDirectory()) {
    return { exists: false, bytes: 0, eligibleBytes: 0, recentBytes: 0, eligibleCount: 0, recentCount: 0 };
  }
  const useRecency = Number.isFinite(minAgeMs) && minAgeMs > 0;
  const cutoffMs = useRecency ? nowMs - minAgeMs : Infinity;
  let bytes = 0;
  let eligibleBytes = 0;
  let recentBytes = 0;
  let eligibleCount = 0;
  let recentCount = 0;
  let visited = 0;
  const stack = [{ dir: rootDir, depth: 0, expected: lstRoot }];
  while (stack.length > 0 && visited < MAX_CACHE_MEASURE_ENTRIES) {
    const { dir, depth, expected } = stack.pop();
    // A queued subdirectory can be replaced before the walk reaches it.
    const current = lstatSafe(dir);
    if (!current?.isDirectory() || current.isSymbolicLink() ||
        (expected.ino !== 0 && (current.ino !== expected.ino || current.dev !== expected.dev))) continue;
    let dirHandle;
    try {
      dirHandle = fs.opendirSync(dir);
    } catch {
      continue; // Unreadable directory: skip safely
    }
    try {
      while (visited < MAX_CACHE_MEASURE_ENTRIES) {
        const ent = dirHandle.readSync();
        if (ent === null) break;
        visited++;
        const full = path.join(dir, ent.name);
        const lst = lstatSafe(full);
        if (!lst || lst.isSymbolicLink()) continue;
        if (lst.isDirectory()) {
          if (depth < MAX_CACHE_MEASURE_DEPTH) stack.push({ dir: full, depth: depth + 1, expected: lst });
        } else if (lst.isFile()) {
          bytes += lst.size;
          if (useRecency && lst.mtimeMs > cutoffMs) {
            recentBytes += lst.size;
            recentCount++;
          } else {
            eligibleBytes += lst.size;
            eligibleCount++;
          }
        }
      }
    } catch {
      // Stop reading unreadable directory mid-scan
    } finally {
      try {
        dirHandle.closeSync();
      } catch {
        // Ignore close error on already-closed handle
      }
    }
  }
  return { exists: true, bytes, eligibleBytes, recentBytes, eligibleCount, recentCount };
}

function resolveThresholdBytes(item, opts = {}) {
  if (Number.isFinite(Number(item?.thresholdBytes)) && Number(item.thresholdBytes) > 0) {
    return Number(item.thresholdBytes);
  }
  if (Number.isFinite(Number(item?.pruneTarget?.thresholdBytes)) && Number(item.pruneTarget.thresholdBytes) > 0) {
    return Number(item.pruneTarget.thresholdBytes);
  }
  if (Number.isFinite(Number(opts?.cacheThresholdBytes)) && Number(opts.cacheThresholdBytes) > 0) {
    return Number(opts.cacheThresholdBytes);
  }
  return DEFAULT_CACHE_BLOAT_BYTES;
}

function resolveMeasuredCacheBytes(item) {
  const target = item?.harness || item?.pruneTarget?.harness || null;
  const rawCacheBytes =
    item?.pruneTarget?.cacheBytes !== undefined
      ? item.pruneTarget.cacheBytes
      : target?.cacheBytes !== undefined
        ? target.cacheBytes
        : item?.cacheBytes !== undefined
          ? item.cacheBytes
          : item?.sizeBytes;
  return rawCacheBytes === null || rawCacheBytes === undefined ? 0 : Number(rawCacheBytes);
}

function isUnmeasuredOrBelowThreshold(item, opts = {}, eligibleBytes = item?.pruneTarget?.reclaimableCacheBytes) {
  const thresholdBytes = resolveThresholdBytes(item, opts);
  const measuredCacheBytes = resolveMeasuredCacheBytes(item);
  const minimum = item?.pruneTarget?.minReclaimableCacheBytes;
  const actionable = Number.isFinite(minimum) && minimum > 0 && Number.isFinite(eligibleBytes) && eligibleBytes >= minimum;
  return Boolean(
    item?.footprintUnscanned ||
      item?.pruneTarget?.footprintUnscanned ||
      !(Number.isFinite(measuredCacheBytes) && (measuredCacheBytes > thresholdBytes || actionable))
  );
}

export function analyzeCacheBloatItem(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const target = item?.harness || item?.pruneTarget?.harness || null;
  const cacheDirs = item?.cacheDirs || item?.pruneTarget?.cacheDirs || target?.cacheDirs || [];
  const hasExplicitFalse = item?.pruneTarget && item.pruneTarget.canPrune === false;
  const canPrune = !hasExplicitFalse && cacheDirs.length > 0;
  const homeDir = opts.homeDir ? path.resolve(opts.homeDir) : null;
  const thresholdBytes = resolveThresholdBytes(item, opts);
  const diagnosedTotalBytes = Number(item?.sizeBytes || target?.cacheBytes || 0);

  if (!canPrune) {
    return {
      prunableDirs: [],
      excludedRetentionDirs: [],
      hasLogDirs: false,
      prunableBytes: 0,
      excludedBytes: diagnosedTotalBytes,
      remainingBytes: diagnosedTotalBytes,
      thresholdBytes,
      canClearWarning: false,
    };
  }

  const prunableDirs = [];
  const excludedRetentionDirs = [];
  for (const dir of cacheDirs) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    const resolved = path.resolve(dir.trim());
    if (isRetentionManagedStateDir(resolved, homeDir, platform)) {
      excludedRetentionDirs.push(resolved);
    } else {
      prunableDirs.push(resolved);
    }
  }
  const hasLogDirs = prunableDirs.some((d) => isLogCacheDir(d));

  if (prunableDirs.length === 0) {
    let excludedBytes = 0;
    for (const d of excludedRetentionDirs) {
      excludedBytes += measureDirBytesBounded(d).bytes;
    }
    const remainingBytes = Math.max(excludedBytes, diagnosedTotalBytes);
    return {
      prunableDirs,
      excludedRetentionDirs,
      hasLogDirs: false,
      prunableBytes: 0,
      excludedBytes,
      remainingBytes,
      thresholdBytes,
      canClearWarning: false,
    };
  }

  if (excludedRetentionDirs.length === 0) {
    let prunableBytes = 0;
    if (opts.measureOnDisk) {
      for (const d of prunableDirs) {
        prunableBytes += measureDirBytesBounded(d).bytes;
      }
    } else {
      prunableBytes = diagnosedTotalBytes;
    }
    return {
      prunableDirs,
      excludedRetentionDirs,
      hasLogDirs,
      prunableBytes,
      excludedBytes: 0,
      remainingBytes: 0,
      thresholdBytes,
      canClearWarning: true,
    };
  }

  let prunableBytes = 0;
  for (const d of prunableDirs) {
    prunableBytes += measureDirBytesBounded(d).bytes;
  }
  let excludedBytes = 0;
  for (const d of excludedRetentionDirs) {
    excludedBytes += measureDirBytesBounded(d).bytes;
  }
  const remainingBytes = Math.max(excludedBytes, Math.max(0, diagnosedTotalBytes - prunableBytes));
  const canClearWarning = prunableBytes > 0 && remainingBytes <= thresholdBytes;
  return {
    prunableDirs,
    excludedRetentionDirs,
    hasLogDirs,
    prunableBytes,
    excludedBytes,
    remainingBytes,
    thresholdBytes,
    canClearWarning,
  };
}

function buildRetentionManagedCacheSkipReason(prunableCount, prunableBytes, remainingBytes, thresholdBytes) {
  const stateBloatHint =
    remainingBytes >= DEFAULT_STATE_BLOAT_WARN_BYTES
      ? 'use `hm doctor --fix state-bloat` for retention-safe pruning'
      : `below the ${formatBytes(DEFAULT_STATE_BLOAT_WARN_BYTES)} state-bloat threshold — inspect and prune retention-managed files manually`;
  if (prunableCount === 0) {
    return `Cache directory is retention-managed (${stateBloatHint})`;
  }
  return `Pruning ${prunableCount} non-retention cache director${prunableCount === 1 ? 'y' : 'ies'} (${formatBytes(prunableBytes)}) would leave ${formatBytes(remainingBytes)} in retention-managed directory(ies) above the ${formatBytes(thresholdBytes)} warning threshold (${stateBloatHint})`;
}

/**
 * Determine fixability tier for a `cache-bloat` diagnostic item.
 * - Info / non-prunable / unscanned / below-threshold -> `manual-guided`
 * - Retention-managed only or cannot clear warning -> `manual-guided`
 * - Log directories (e.g. `~/.codex/log`) -> `confirm-with-diff` (never unconfirmed `safe-auto`)
 * - Actionable ephemeral cache directories -> `safe-auto`
 */
export function getCacheBloatFixTier(item, FIX_TIERS, opts = {}) {
  if (item?.severity === 'info') {
    return FIX_TIERS.MANUAL_GUIDED;
  }
  if (item?.pruneTarget && item.pruneTarget.canPrune === false) {
    return FIX_TIERS.MANUAL_GUIDED;
  }
  if (isUnmeasuredOrBelowThreshold(item, opts)) {
    return FIX_TIERS.MANUAL_GUIDED;
  }
  const cacheDirs = item?.cacheDirs || item?.pruneTarget?.cacheDirs || item?.harness?.cacheDirs || [];
  if (cacheDirs.length > 0) {
    const analysis = analyzeCacheBloatItem(item, opts);
    if (!analysis.canClearWarning) {
      return FIX_TIERS.MANUAL_GUIDED;
    }
    if (analysis.hasLogDirs) {
      return FIX_TIERS.CONFIRM_WITH_DIFF;
    }
  }
  return FIX_TIERS.SAFE_AUTO;
}

/**
 * Scan the same verified roots with the same retention cutoff for diagnosis and planning.
 * Always remeasure at plan time: files may have changed since the diagnostic scan.
 * @param {string[]} cacheDirs
 * @param {number} diagnosedTotalBytes
 * @param {number} thresholdBytes
 * @param {typeof import('./fixers/shared.js').verifyNoSymlinkedAncestors} verifyNoSymlinkedAncestors
 * @param {{platform?: string, homeDir?: string, localAppDataDir?: string, nowMs?: number, minAgeMs?: number}} opts
 */
export function measureCachePrune(cacheDirs, diagnosedTotalBytes, thresholdBytes, verifyNoSymlinkedAncestors, opts) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const localAppData =
    typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()
      ? path.resolve(opts.localAppDataDir.trim())
      : process.env.LOCALAPPDATA
        ? path.resolve(process.env.LOCALAPPDATA)
        : null;
  const safeCacheDirs = [];
  const cacheDirChecks = [];
  const excludedRetentionDirs = [];
  const roots = new Set();
  const fsPlatform = process.platform === 'win32' ? 'win32' : platform;

  for (const dir of cacheDirs) {
    if (isRemoteOrWslUncPathLocal(dir)) return { error: 'Refusing remote cache directory' };
    const resolved = path.resolve(dir);
    // Reject overlapping roots before separating protected state from prunable caches.
    if (roots.has(resolved)) continue;
    // Conservatively reject case-only overlaps on case-insensitive macOS volumes.
    const key = fsPlatform === 'darwin' ? resolved.toLowerCase() : resolved;
    for (const root of roots) {
      const other = fsPlatform === 'darwin' ? root.toLowerCase() : root;
      if (isPathInsideDir(other, key, fsPlatform) || isPathInsideDir(key, other, fsPlatform)) {
        return { error: 'Refusing overlapping cache directories' };
      }
    }
    roots.add(resolved);
    // Exclude retention-managed state dirs (~/.claude/debug, ~/.claude/file-history, ~/.gemini/tmp)
    // so cache pruning never wipes recent logs/history that Tier 2 state-bloat retention promises to keep
    if (isRetentionManagedStateDir(resolved, homeDir, platform)) {
      excludedRetentionDirs.push(resolved);
      continue;
    }
    const anchor = localAppData && isPathInsideDir(resolved, localAppData, fsPlatform) ? localAppData : homeDir;
    if (normalizeFsPath(resolved) === normalizeFsPath(anchor)) return { error: 'Refusing cache at trusted root' };
    const check = verifyNoSymlinkedAncestors(anchor, resolved, 'cache directory', fsPlatform);
    if (!check.ok) {
      return { error: check.error };
    }
    const lst = lstatSafe(resolved);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
      return { error: `Cache directory is not a regular directory (${resolved})` };
    }
    if (cacheDirChecks.some((rec) => isPathInsideDir(check.realDir, rec.realDir) || isPathInsideDir(rec.realDir, check.realDir))) {
      return { error: 'Refusing overlapping cache directories' };
    }
    safeCacheDirs.push(resolved);
    cacheDirChecks.push({ dir: resolved, anchor, realDir: check.realDir, dev: lst.dev, ino: lst.ino });
  }

  const hasLogDirs = safeCacheDirs.some((d) => isLogCacheDir(d));
  const minAgeMs =
    opts.minAgeMs !== undefined && opts.minAgeMs !== null
      ? Math.max(0, Number(opts.minAgeMs) || 0)
      : DEFAULT_CACHE_PRUNE_MIN_AGE_MS;
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();

  let eligibleBytes = 0;
  let eligibleCount = 0;
  let recentBytes = 0;
  let recentCount = 0;
  for (const d of safeCacheDirs) {
    const m = measureDirBytesBounded(d, { minAgeMs, nowMs });
    eligibleBytes += m.eligibleBytes;
    eligibleCount += m.eligibleCount;
    recentBytes += m.recentBytes;
    recentCount += m.recentCount;
  }

  let excludedBytes = 0;
  for (const dir of excludedRetentionDirs) {
    if (verifyNoSymlinkedAncestors(homeDir, dir, 'retention directory', platform).ok) {
      excludedBytes += measureDirBytesBounded(dir).bytes;
    }
  }
  const remainingBytes =
    excludedRetentionDirs.length > 0
      ? Math.max(excludedBytes + recentBytes, diagnosedTotalBytes - eligibleBytes)
      : recentBytes;

  return {
    safeCacheDirs, cacheDirChecks, excludedRetentionDirs, hasLogDirs, minAgeMs, nowMs,
    eligibleBytes, eligibleCount, recentBytes, recentCount, excludedBytes, remainingBytes,
    blockedByRetention: excludedRetentionDirs.length > 0 && (eligibleBytes === 0 || remainingBytes > thresholdBytes),
  };
}

export function planCacheBloatFix(item, { FIX_TIERS, verifyNoSymlinkedAncestors }, opts = {}) {
  const target = item?.harness || item?.pruneTarget?.harness || null;
  const cacheDirs = item?.cacheDirs || item?.pruneTarget?.cacheDirs || target?.cacheDirs || [];
  const canPrune = Boolean(item?.severity !== 'info' && item?.pruneTarget?.canPrune && cacheDirs.length > 0);
  const initialHasLogDirs = cacheDirs.some((d) => typeof d === 'string' && isLogCacheDir(d));
  const base = {
    kind: 'cache-bloat',
    key: item?.key || `cache-bloat:${target?.id || 'unknown'}`,
    title: item?.title || 'Prune harness cache',
    fixTier: !canPrune ? FIX_TIERS.MANUAL_GUIDED : initialHasLogDirs ? FIX_TIERS.CONFIRM_WITH_DIFF : FIX_TIERS.SAFE_AUTO,
    targetPath: cacheDirs[0] || item?.path || null,
    cacheDirs,
    item,
  };
  if (!canPrune || !target) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      estimatedBytes: 0,
      reason: item?.reclaimableCacheBytes === 0 && item?.cacheBytes > 0
        ? 'No cache bytes eligible for automatic pruning under the retention policy'
        : 'Large data footprint is not auto-prunable; inspect manually before removing session/config data',
    };
  }

  const thresholdBytes = resolveThresholdBytes(item, opts);
  const totalBytes = Number(item?.sizeBytes || target.cacheBytes || 0);
  const scan = measureCachePrune(cacheDirs, totalBytes, thresholdBytes, verifyNoSymlinkedAncestors, opts);
  if ('error' in scan) return { ...base, ok: false, status: 'failed', error: scan.error };
  const {
    safeCacheDirs, cacheDirChecks, excludedRetentionDirs, hasLogDirs, minAgeMs, nowMs,
    eligibleBytes, eligibleCount, recentBytes, recentCount, excludedBytes, remainingBytes,
  } = scan;
  const fixTier = hasLogDirs ? FIX_TIERS.CONFIRM_WITH_DIFF : FIX_TIERS.SAFE_AUTO;

  if (safeCacheDirs.length === 0) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      cacheDirs: [],
      estimatedBytes: 0,
      excludedBytes: remainingBytes,
      reason:
        excludedRetentionDirs.length > 0
          ? buildRetentionManagedCacheSkipReason(0, 0, remainingBytes, thresholdBytes)
          : 'No eligible cache directories to prune',
    };
  }

  if (isUnmeasuredOrBelowThreshold(item, opts, eligibleBytes)) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      cacheDirs: safeCacheDirs,
      estimatedBytes: 0,
      reason:
        'Measured cache size does not exceed the bloat threshold (data size or capped footprint requires manual review); use the manual Clear Cache action if needed',
    };
  }

  if (scan.blockedByRetention) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      cacheDirs: safeCacheDirs,
      estimatedBytes: eligibleBytes,
      excludedBytes: remainingBytes,
      reason: buildRetentionManagedCacheSkipReason(
        safeCacheDirs.length,
        eligibleBytes,
        remainingBytes,
        thresholdBytes
      ),
    };
  }

  if (minAgeMs > 0 && (eligibleCount === 0 || eligibleBytes === 0)) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      cacheDirs: safeCacheDirs,
      estimatedBytes: 0,
      skippedRecentCount: recentCount,
      recentBytes,
      hasLogDirs,
      reason:
        recentCount > 0
          ? `All ${recentCount} file(s) (${formatBytes(recentBytes)}) in cache directories were modified recently; skipping active cache/log files`
          : 'No stale files eligible to prune in cache directories',
    };
  }

  return {
    ...base,
    fixTier,
    ok: true,
    status: 'planned',
    cacheDirs: safeCacheDirs,
    cacheDirChecks,
    estimatedBytes: eligibleBytes,
    minAgeMs,
    nowMs,
    skippedRecentCount: recentCount,
    recentBytes,
    hasLogDirs,
    summary: `Prune ${safeCacheDirs.length} ${hasLogDirs ? 'log/cache' : 'cache'} director${safeCacheDirs.length === 1 ? 'y' : 'ies'} (${formatBytes(eligibleBytes)})`,
    previewLines: [
      `Harness: ${target.name || target.id}`,
      `Size:    ${formatBytes(eligibleBytes)}`,
      ...safeCacheDirs.slice(0, 4).map((d) => `Dir:     ${d}`),
      ...(hasLogDirs ? ['Note:    Log directory pruning requires confirmation; recent files are preserved'] : []),
      ...(recentCount > 0
        ? [`Preserved: ${recentCount} recently modified file(s) (${formatBytes(recentBytes)} untouched)`]
        : []),
      ...(excludedRetentionDirs.length > 0
        ? [`Note:    Excluded ${excludedRetentionDirs.length} retention-managed dir(s) (${formatBytes(excludedBytes)} untouched)`]
        : []),
    ],
  };
}

export async function applyCacheBloatFix(plan, { verifyNoSymlinkedAncestors, loadSessionsMod }, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const target = plan.item?.harness || plan.item?.pruneTarget?.harness;
  const checks = Array.isArray(plan.cacheDirChecks) ? plan.cacheDirChecks : [];
  for (const rec of checks) {
    const anc = verifyNoSymlinkedAncestors(rec.anchor, rec.dir, 'cache directory', platform);
    if (!anc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${anc.error}` };
    }
    if (normalizeFsPath(anc.realDir) !== normalizeFsPath(rec.realDir)) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: cache directory realpath changed since planning (${rec.dir})` };
    }
    const lst = lstatSafe(rec.dir);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: cache directory replaced or removed (${rec.dir})` };
    }
    if (rec.ino !== 0 && (lst.ino !== rec.ino || lst.dev !== rec.dev)) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: cache directory identity changed since planning (${rec.dir})` };
    }
  }
  let pruneFn = opts.pruneHarnessCache;
  if (typeof pruneFn !== 'function') {
    const sessionsMod = await loadSessionsMod();
    pruneFn = sessionsMod.pruneHarnessCache;
  }
  const minAgeMs = plan.minAgeMs !== undefined ? plan.minAgeMs : DEFAULT_CACHE_PRUNE_MIN_AGE_MS;
  const pruneOpts = {
    minAgeMs,
    nowMs: opts.nowMs !== undefined ? opts.nowMs : Date.now(),
    homeDir: opts.homeDir,
    localAppDataDir: opts.localAppDataDir,
  };
  const res = pruneFn({ ...target, cacheDirs: plan.cacheDirs }, pruneOpts);
  if (res?.errors?.length) {
    return { ...plan, ok: false, status: 'failed', error: res.errors.map((e) => e.error || e.path).join('; ') };
  }
  const skippedRecentCount = Number(res?.skippedRecentCount || 0);
  const preservedSuffix = skippedRecentCount > 0 ? ` (preserved ${skippedRecentCount} active/recent file(s))` : '';
  return {
    ...plan,
    ok: true,
    status: 'applied',
    freedBytes: Number(res?.freedBytes || 0),
    skippedRecentCount,
    message: `Cleared ${res?.removedCount || 0} cache item(s), freed ${formatBytes(res?.freedBytes || 0)}${preservedSuffix}`,
  };
}

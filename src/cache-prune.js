// Safe bounded cache directory pruning with symlink/root verification and active-file recency guard (#913)

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN } from './platform.js';
import { hasDescendantOrSelfLinuxMount, isPathOrSubtreeWindowsMountInWsl } from './checked-removal.js';

const DEFAULT_PRUNE_MEASURE_DEPTH = 3;
const MAX_PRUNE_WALK_DEPTH = 16;

function dirSizeBoundedSafe(target, maxDepth = DEFAULT_PRUNE_MEASURE_DEPTH) {
  let st;
  try {
    st = fs.lstatSync(target);
  } catch {
    return 0; // Unreadable or disappeared entry: treat as 0 bytes
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return st.size || 0;
  if (maxDepth <= 0) return 0;
  let entries;
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch {
    return 0; // Unreadable subdirectory: treat as 0 bytes
  }
  let total = 0;
  for (const entry of entries) {
    total += dirSizeBoundedSafe(path.join(target, entry.name), maxDepth - 1);
  }
  return total;
}

function resolveSafeCacheAllowedBases(opts = {}) {
  const home = typeof opts?.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : os.homedir();
  const localAppData =
    typeof opts?.localAppDataDir === 'string' && opts.localAppDataDir.trim()
      ? opts.localAppDataDir.trim()
      : process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return [home, localAppData].map((b) => {
    try {
      return fs.realpathSync(b);
    } catch {
      return path.resolve(b); // Base may not exist yet (e.g. non-Windows AppData)
    }
  });
}

/**
 * Verify a cache root is a real non-symlink directory strictly inside HOME or LOCALAPPDATA.
 * @param {string} dir
 * @param {{ homeDir?: string, localAppDataDir?: string }} [opts]
 * @returns {{ status: 'ok' | 'missing' | 'unsafe', realRoot?: string | null }}
 */
export function inspectSafeCacheRoot(dir, opts = {}) {
  let lst;
  try {
    lst = fs.lstatSync(dir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { status: 'missing' };
    }
    return { status: 'unsafe' };
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    return { status: 'unsafe' };
  }
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return { status: 'unsafe' }; // Cannot verify canonical path
  }
  const allowedBases = resolveSafeCacheAllowedBases(opts);
  const normReal = IS_WIN ? real.toLowerCase() : real;
  const inside = allowedBases.some((base) => {
    const normBase = IS_WIN ? base.toLowerCase() : base;
    const prefix = normBase.endsWith(path.sep) ? normBase : normBase + path.sep;
    return normReal.startsWith(prefix) && normReal !== normBase;
  });
  return { status: inside ? 'ok' : 'unsafe', realRoot: inside ? real : null };
}

function isRealPathInsideRoot(realPath, realRoot) {
  const normReal = IS_WIN ? realPath.toLowerCase() : realPath;
  const normRoot = IS_WIN ? realRoot.toLowerCase() : realRoot;
  if (normReal === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normReal.startsWith(prefix);
}

function pruneDirWithRecencyGuard(dir, cutoffMs, state, depth = 0, realRoot = null, expectedStat = null) {
  if (realRoot) {
    let curStat;
    let curReal;
    try {
      curStat = fs.lstatSync(dir);
      if (curStat.isSymbolicLink() || !curStat.isDirectory()) return { keptAny: true };
      if (expectedStat && expectedStat.ino !== 0 && (curStat.ino !== expectedStat.ino || curStat.dev !== expectedStat.dev)) {
        return { keptAny: true };
      }
      curReal = fs.realpathSync(dir);
    } catch {
      return { keptAny: true }; // Directory vanished or cannot be verified safely
    }
    if (!isRealPathInsideRoot(curReal, realRoot)) {
      state.errors.push({ path: dir, error: 'Skipped subdirectory resolving outside verified cache root' });
      return { keptAny: true };
    }
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      state.errors.push({ path: dir, error: err.message });
    }
    return { keptAny: true };
  }

  let keptAny = false;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    let entryStat;
    try {
      entryStat = fs.lstatSync(full);
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        state.errors.push({ path: full, error: err.message });
        keptAny = true;
      }
      continue;
    }

    if (entryStat.isSymbolicLink()) {
      if (entryStat.mtimeMs > cutoffMs) {
        state.skippedRecentCount++;
        keptAny = true;
        continue;
      }
      try {
        fs.unlinkSync(full);
        state.removedCount++;
        state.freedBytes += entryStat.size || 0;
      } catch (err) {
        state.errors.push({ path: full, error: err.message });
        keptAny = true;
      }
      continue;
    }

    if (entryStat.isDirectory()) {
      if (depth >= MAX_PRUNE_WALK_DEPTH) {
        keptAny = true;
        continue;
      }
      const sub = pruneDirWithRecencyGuard(full, cutoffMs, state, depth + 1, realRoot, entryStat);
      if (sub.keptAny || entryStat.mtimeMs > cutoffMs) {
        keptAny = true;
        continue;
      }
      try {
        fs.rmdirSync(full);
      } catch (err) {
        // Directory may still hold entries created concurrently or lack permissions
        if (err && err.code !== 'ENOENT' && err.code !== 'ENOTEMPTY' && err.code !== 'EEXIST') {
          state.errors.push({ path: full, error: err.message });
        }
        keptAny = true;
      }
      continue;
    }

    if (entryStat.mtimeMs > cutoffMs) {
      state.skippedRecentCount++;
      keptAny = true;
      continue;
    }
    const sz = entryStat.size || 0;
    try {
      fs.unlinkSync(full);
      state.removedCount++;
      state.freedBytes += sz;
    } catch (err) {
      state.errors.push({ path: full, error: err.message });
      keptAny = true;
    }
  }
  return { keptAny };
}

/**
 * Safely clear only designated cache subdirectories for a harness.
 * When `opts.minAgeMs > 0`, recently modified/active files (`mtimeMs > nowMs - minAgeMs`)
 * and their ancestor directories are preserved untouched.
 *
 * @feature config-writes
 * @boundary Deletes entries only inside verified non-symlink harness cache subdirectories under HOME or LOCALAPPDATA, preserving recent files when `minAgeMs` is set.
 * @param {{ cacheDirs?: string[] } | null | undefined} harness
 * @param {{ minAgeMs?: number, nowMs?: number, homeDir?: string, localAppDataDir?: string, isWsl?: boolean, mountsText?: string | null }} [opts]
 */
export function pruneHarnessCacheSafe(harness, opts = {}) {
  const dirs = Array.isArray(harness?.cacheDirs) ? harness.cacheDirs : [];
  const rawMinAge = Number(opts?.minAgeMs);
  const useRecencyGuard = Number.isFinite(rawMinAge) && rawMinAge > 0;
  const nowMs = Number.isFinite(Number(opts?.nowMs)) ? Number(opts.nowMs) : Date.now();
  const cutoffMs = useRecencyGuard ? nowMs - rawMinAge : Infinity;

  const state = {
    removedCount: 0,
    freedBytes: 0,
    skippedRecentCount: 0,
    errors: [],
  };

  for (const dir of dirs) {
    const check = inspectSafeCacheRoot(dir, opts);
    if (check.status === 'missing') continue;
    if (check.status !== 'ok') {
      state.errors.push({ path: dir, error: 'Skipped redirected or symlinked cache root for safety' });
      continue;
    }
    const mountOpts = { isWsl: opts?.isWsl, mountsText: opts?.mountsText };
    if (isPathOrSubtreeWindowsMountInWsl(dir, mountOpts) || hasDescendantOrSelfLinuxMount(dir, mountOpts)) {
      state.errors.push({ path: dir, error: 'Skipped cache root residing on or containing a mounted filesystem for safety' });
      continue;
    }

    if (useRecencyGuard) {
      pruneDirWithRecencyGuard(dir, cutoffMs, state, 0, check.realRoot, null);
      continue;
    }

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      state.errors.push({ path: dir, error: err.message });
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const sz = dirSizeBoundedSafe(full, DEFAULT_PRUNE_MEASURE_DEPTH);
      try {
        // Never follow symlinks recursively; unlink symlink entries directly
        const entryStat = fs.lstatSync(full);
        if (entryStat.isSymbolicLink()) {
          fs.unlinkSync(full);
        } else {
          fs.rmSync(full, { recursive: entryStat.isDirectory(), force: true });
        }
        state.removedCount++;
        state.freedBytes += sz;
      } catch (err) {
        state.errors.push({ path: full, error: err.message });
      }
    }
  }

  if (useRecencyGuard) {
    return {
      ok: state.errors.length === 0,
      removedCount: state.removedCount,
      freedBytes: state.freedBytes,
      skippedRecentCount: state.skippedRecentCount,
      errors: state.errors,
    };
  }
  return {
    ok: state.errors.length === 0,
    removedCount: state.removedCount,
    freedBytes: state.freedBytes,
    errors: state.errors,
  };
}

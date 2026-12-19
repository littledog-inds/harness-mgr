// Bounded directory traversal and live backup target discovery (sync and async).

import fs from 'node:fs';
import path from 'node:path';
import { classifyDirentSync, classifyDirentAsync } from '../dirent-kind.js';
import { extraHarnessConfigFiles, extraHarnessRuleFiles } from '../backup-extra-targets.js';
import { AUTH_DIR_SEGMENTS, classifyWalkedDirExclusion } from '../backup-path-rules.js';
import {
  appendWalkSkipped,
  buildDiscoveryTargetGroups,
  resolveDiscoveryEnv,
  resolveSkillLinkComponentWalk,
  walkSkillChildrenAsync,
  walkSkillChildrenSync,
} from '../backup-sidecars.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { isMissingPathError } from '../fs-safe.js';
import { listStatuslineScriptPaths } from '../statusline/scan.js';
import { runAsync, runSync } from '../sync-async.js';
import { MAX_DIR_WALK_DEPTH, MAX_DIR_WALK_ENTRIES, closeBackupDir, exactFsKey, yieldAsyncTick } from './constants.js';
import {
  classifyPathExclusion,
  expandAllowedRoots,
  getAllowedBackupRoots,
  getBackupStoreDir,
  isPathInsideOrEqual,
  isPathWithinAllowedRoots,
  localCodexHome,
  realpathIfExists,
  resolveBackupConfigDir,
  resolveBackupPolicy,
} from './policy.js';

const SYNC_DISCOVERY_IO = {
  lstat: (p) => fs.lstatSync(p),
  opendir: (dir) => fs.opendirSync(dir),
  readDir: (handle) => handle.readSync(),
  closeDir: null, // The sync walker owns the handle through its DisposableStack.
  classifyDirent: classifyDirentSync,
  yieldTick: null,
  walkSkillChildren: walkSkillChildrenSync,
};

const ASYNC_DISCOVERY_IO = {
  lstat: (p) => fs.promises.lstat(p),
  opendir: (dir) => fs.promises.opendir(dir),
  readDir: (handle) => handle.read(),
  closeDir: (handle) => handle.close(),
  classifyDirent: classifyDirentAsync,
  yieldTick: yieldAsyncTick,
  walkSkillChildren: walkSkillChildrenAsync,
};

/** @typedef {typeof SYNC_DISCOVERY_IO | typeof ASYNC_DISCOVERY_IO} DiscoveryIo */

/**
 * @param {string} rootDir
 * @param {{ maxDepth?: number, maxEntries?: number, signal?: AbortSignal | null, onDir?: ((dir: string) => void) | null }} [opts]
 * @param {DiscoveryIo} [io]
 */
function* walkDirectoryBoundedGen(
  rootDir,
  { maxDepth = MAX_DIR_WALK_DEPTH, maxEntries = MAX_DIR_WALK_ENTRIES, signal = null, onDir = null } = {},
  io = SYNC_DISCOVERY_IO
) {
  const files = [];
  const skipped = [];
  const stack = [{ dir: path.resolve(rootDir), depth: 0 }];
  let visited = 0;

  while (stack.length > 0) {
    if (signal?.aborted) break;
    const { dir, depth } = stack.pop();
    if (depth > maxDepth) continue;
    onDir?.(dir);
    using handles = io.closeDir ? null : new DisposableStack();
    let d = null;
    try {
      d = yield io.opendir(dir);
      handles?.adopt(d, closeBackupDir);
      let ent;
      while ((ent = yield io.readDir(d)) !== null) {
        if (signal?.aborted) break;
        if (visited >= maxEntries) {
          skipped.push({ path: path.join(dir, ent.name), reason: 'walk-limit' });
          break;
        }
        visited += 1;
        if (io.yieldTick && visited % 32 === 0) {
          yield io.yieldTick(signal);
          if (signal?.aborted) break;
        }
        const full = path.join(dir, ent.name);
        const kind = yield io.classifyDirent(ent, full);
        if (signal?.aborted) break;
        if (kind.error || kind.missing) { skipped.push({ path: full, reason: 'read-error' }); continue; }
        const dirExcl = kind.isDirectory ? classifyWalkedDirExclusion(ent.name, { parentDir: dir }) : null;
        if (dirExcl) {
          skipped.push({ path: full, reason: dirExcl });
          continue;
        }
        const nameLower = ent.name.toLowerCase();
        if (AUTH_DIR_SEGMENTS.has(nameLower)) {
          skipped.push({ path: full, reason: 'protected-auth' });
          continue;
        }
        if (kind.isSymbolicLink) {
          files.push(full);
        } else if (kind.isDirectory) {
          if (depth < maxDepth) {
            stack.push({ dir: full, depth: depth + 1 });
          } else {
            skipped.push({ path: full, reason: 'max-depth' });
          }
        } else if (kind.isFile) {
          files.push(full);
        }
      }
    } catch {
      skipped.push({ path: dir, reason: 'read-error' });
    } finally {
      if (d && io.closeDir) {
        try {
          yield io.closeDir(d);
        } catch {
          // best-effort close of a directory handle; the scan result is already decided
        }
      }
    }
  }
  files.sort((a, b) => a.localeCompare(b));
  return { files, skipped };
}

export function walkDirectoryBounded(rootDir, opts = {}) {
  return runSync(walkDirectoryBoundedGen(rootDir, opts, SYNC_DISCOVERY_IO));
}

export async function walkDirectoryBoundedAsync(rootDir, opts = {}) {
  return runAsync(walkDirectoryBoundedGen(rootDir, opts, ASYNC_DISCOVERY_IO));
}

/**
 * Returns a check that no directory above `p` links to a network share: on Windows, even `lstat`
 * through such a link blocks until the server times out. Results are cached per directory.
 */
export function createLocalAncestryCheck() {
  const cache = new Map();
  // One `lstat` per directory: only links need the full walk, and this runs on every signature check.
  const isLocalDir = (dir) => {
    let local = cache.get(dir);
    if (local === undefined) {
      const parent = path.dirname(dir);
      local = parent === dir || isLocalDir(parent);
      if (local && parent !== dir) {
        try {
          if (fs.lstatSync(dir).isSymbolicLink()) {
            local = resolveLocalPathSafe(dir, { rejectProtectedAuth: false }).reason !== 'remote-unc';
          } else if (process.platform === 'win32') {
            // A mapped drive shows an ordinary directory whose real path is a share.
            local = !isRemoteOrWslUncPath(fs.realpathSync.native(dir));
          }
        } catch {
          // Missing: nothing to follow. Any other error keeps the parent's answer; the caller's own lstat then records the path as skipped.
        }
      }
      cache.set(dir, local);
    }
    return local;
  };
  return (p) => isLocalDir(path.dirname(path.resolve(p)));
}

/** The same file inside an overriding `CODEX_HOME` (or `opts.codexHome`), if one is set. */
function codexProfileFiles(opts, name) {
  const dir = localCodexHome(opts);
  return dir ? [path.join(dir, name)] : [];
}

/**
 * Local script files that statusline commands reference (#667). Never throws: a scan problem
 * only means no statusline script is added.
 */
function statuslineScriptTargets(homeDir, hasExplicitHome, opts) {
  if (opts.skipStatuslineScripts) return [];
  try {
    return listStatuslineScriptPaths({ homeDir, env: hasExplicitHome ? {} : process.env, cwd: null });
  } catch {
    return [];
  }
}

/** A path we may not look at is a missed capture; only a missing one is nothing to back up. */
function noteInaccessible(skipped, filePath, err) {
  if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') skipped.push({ path: filePath, reason: 'read-error' });
}

const DISCOVERY_ENV_DEPS = {
  resolveBackupConfigDir,
  getBackupStoreDir,
  getAllowedBackupRoots,
  exactFsKey,
  defaultMaxWalkDepth: MAX_DIR_WALK_DEPTH,
  defaultMaxWalkEntries: MAX_DIR_WALK_ENTRIES,
  localCodexHome,
};

/**
 * Resolve a symlinked skill directory or shell profile file safely: checks remote UNC, protected auth,
 * and backup exclusions at every component and every symlink hop before touching the resolved target.
 * @param {'dir' | 'file'} [expectType]
 * @returns {{ ok: boolean, realTarget?: string, reason?: string, watchTarget?: string, watchLinks?: string[] }}
 */
function resolveSafeLinkedSkillDir(linkPath, allowedRoots, storeDir, configDir = '', expectType = 'dir') {
  const expandedRoots = expandAllowedRoots(allowedRoots) || allowedRoots;
  const walked = resolveSkillLinkComponentWalk(linkPath, { allowedRoots: expandedRoots, storeDir, expectType, isPathInsideOrEqual });
  if (!walked.ok || !walked.realTarget) return walked;
  const localCheck = resolveLocalPathSafe(linkPath, { rejectProtectedAuth: true });
  if (!localCheck.ok) {
    if (localCheck.reason === 'remote-unc') return { ok: false, reason: 'outside-root' };
    if (localCheck.reason === 'protected-auth' || localCheck.sawProtectedAuth) return { ok: false, reason: 'protected-auth' };
    return { ok: false, reason: expectType === 'file' ? 'not-regular-file' : 'symlink-dir' };
  }
  const excl = classifyPathExclusion(walked.realTarget, { allowedRoots, storeDir, configDir });
  if (excl) return { ok: false, reason: excl };
  return walked;
}

function resolveLinkedShellProfileTarget(f, isReachable, allowedRoots, storeDir, configDir, onCandidate, seen) {
  if (!f || isRemoteOrWslUncPath(f) || !isReachable(f)) return null;
  const absProf = path.resolve(f);
  try { if (!fs.lstatSync(absProf).isSymbolicLink()) return null; } catch { return null; }
  const linked = resolveSafeLinkedSkillDir(absProf, allowedRoots, storeDir, configDir, 'file');
  for (const wl of linked.watchLinks || []) onCandidate?.(wl);
  if (linked.ok && linked.realTarget) { const rec = seen?.get(exactFsKey(absProf)); if (rec) rec.resolvedTarget = linked.realTarget; return linked.realTarget; }
  if (linked.watchTarget) onCandidate?.(linked.watchTarget);
  return null;
}

/**
 * @param {Record<string, any>} [opts]
 * @param {DiscoveryIo} [io]
 */
function* discoverBackupTargetsGen(opts = {}, io = SYNC_DISCOVERY_IO) {
  const signal = opts?.signal || null;
  if (signal?.aborted) return { targets: [], skipped: [] };
  const policy = resolveBackupPolicy(opts);
  const env = resolveDiscoveryEnv({ ...opts, includeShellProfiles: policy.includeShellProfiles }, DISCOVERY_ENV_DEPS);
  const { hasExplicitHome, homeDir, configDir, storeDir, allowedRoots, walkOpts: baseWalkOpts, buildScope } = env;
  const isReachable = createLocalAncestryCheck();
  const seen = new Map();
  const directWalkedRealDirs = new Set();
  const symlinkWalkedRealDirs = new Set();
  const discovered = []; const walkedDirs = [];
  const skipped = [];
  const incompleteRoots = new Set();
  const walkOpts = { ...baseWalkOpts, onDir: opts.onCandidate, signal };

  let statCount = 0;
  const addFileIfExists = function* (filePath, category, groupDir = null, noExactCapture = false) {
    if (signal?.aborted || !filePath) return;
    if (isRemoteOrWslUncPath(filePath) || !isReachable(filePath)) return;
    opts.onCandidate?.(path.resolve(filePath));
    statCount += 1;
    if (io.yieldTick && statCount % 16 === 0) {
      yield io.yieldTick(signal);
      if (signal?.aborted) return;
    }
    const abs = path.resolve(filePath);
    const key = exactFsKey(abs);
    if (seen.has(key)) {
      const prev = seen.get(key);
      if (category === 'shell-profile' || prev.category === 'shell-profile') prev.shellProfile = true;
      if (!noExactCapture) {
        if (prev.noExactCapture && category) prev.category = category;
        delete prev.noExactCapture;
        if (groupDir) prev.groupDir = groupDir;
      }
      return;
    }
    const excl = classifyPathExclusion(abs, { allowedRoots, storeDir, configDir });
    if (excl) {
      try {
        yield io.lstat(abs);
        if (excl !== 'backup-store') skipped.push({ path: abs, reason: excl });
      } catch (err) {
        if (!isMissingPathError(err) && excl !== 'backup-store') skipped.push({ path: abs, reason: excl });
      }
      return;
    }
    try {
      const lst = yield io.lstat(abs);
      if (!lst.isFile() && !lst.isSymbolicLink()) return;
    } catch (err) {
      noteInaccessible(skipped, abs, err);
      return;
    }
    const rec = { path: abs, category, ...(groupDir ? { groupDir } : {}), ...(noExactCapture ? { noExactCapture: true } : {}) };
    seen.set(key, rec);
    discovered.push(rec);
  };

  const addDirFiles = function* (dirPath, category, perChildGroup = false) {
    if (signal?.aborted || !dirPath) return;
    if (isRemoteOrWslUncPath(dirPath) || !isReachable(dirPath)) return;
    opts.onCandidate?.(path.resolve(dirPath));
    const absDir = path.resolve(dirPath);
    let st;
    try {
      st = yield io.lstat(absDir);
    } catch (err) {
      noteInaccessible(skipped, absDir, err);
      return;
    }
    if (signal?.aborted) return;
    let walkRoot = absDir;
    if (st.isSymbolicLink()) {
      if (!perChildGroup) {
        skipped.push({ path: absDir, reason: 'symlink-dir' });
        return;
      }
      const linked = resolveSafeLinkedSkillDir(absDir, allowedRoots, storeDir);
      if (Array.isArray(linked.watchLinks)) {
        for (const wl of linked.watchLinks) opts.onCandidate?.(wl);
      }
      if (!linked.ok) {
        if (linked.watchTarget) opts.onCandidate?.(linked.watchTarget);
        skipped.push({ path: absDir, reason: linked.reason });
        return;
      }
      yield* addFileIfExists(absDir, category);
      opts.onCandidate?.(linked.realTarget);
      walkRoot = linked.realTarget;
    } else if (!st.isDirectory()) return;
    if (!isPathWithinAllowedRoots(walkRoot, allowedRoots)) {
      skipped.push({ path: absDir, reason: 'outside-root' });
      return;
    }

    if (perChildGroup) {
      yield io.walkSkillChildren(walkRoot, absDir, category, {
        allowedRoots,
        storeDir,
        walkOpts,
        directWalkedRealDirs,
        symlinkWalkedRealDirs,
        walkedDirs,
        skipped,
        incompleteRoots,
        addFileIfExists: (f, cat, g = null, noExact = false) => runSync(addFileIfExists(f, cat, g, noExact)),
        addFileIfExistsAsync: (f, cat, g = null, noExact = false) => runAsync(addFileIfExists(f, cat, g, noExact)),
        resolveSafeLinkedSkillDir,
        exactFsKey,
        realpathIfExists,
        walkDirectoryBounded,
        walkDirectoryBoundedAsync,
        signal,
        viaSymlinkRoot: st.isSymbolicLink(),
      });
      return;
    }

    const walked = yield* walkDirectoryBoundedGen(absDir, walkOpts, io);
    if (!signal?.aborted && walked.skipped.length === 0) walkedDirs.push(absDir);
    if (signal?.aborted) return;
    appendWalkSkipped(skipped, walked.skipped, absDir, incompleteRoots);
    for (const f of walked.files) {
      yield* addFileIfExists(f, category, absDir);
      if (signal?.aborted) return;
    }
  };

  // 1. hm config + custom themes
  if (configDir) {
    yield* addFileIfExists(path.join(configDir, 'config.json'), 'hm-config');
    yield* addFileIfExists(path.join(configDir, 'statusline.json'), 'hm-config');
    yield* addDirFiles(path.join(configDir, 'themes'), 'hm-themes', false);
  }
  if (signal?.aborted) return { targets: discovered, skipped };

  const { harnessConfigFiles, ruleFiles, hookFiles, hookDirs, skillRoots, shellProfileFiles } = buildDiscoveryTargetGroups(env, opts, {
    codexProfileFiles,
    extraHarnessConfigFiles,
    extraHarnessRuleFiles,
    includeShellProfiles: policy.includeShellProfiles,
  });
  for (const f of harnessConfigFiles) {
    yield* addFileIfExists(f, 'harness-config');
    if (signal?.aborted) return { targets: discovered, skipped };
  }
  for (const f of ruleFiles) {
    yield* addFileIfExists(f, 'rules');
    if (signal?.aborted) return { targets: discovered, skipped };
  }
  for (const f of hookFiles) {
    yield* addFileIfExists(f, 'hooks');
    if (signal?.aborted) return { targets: discovered, skipped };
  }
  for (const d of hookDirs) {
    yield* addDirFiles(d, 'hooks', false);
    if (signal?.aborted) return { targets: discovered, skipped };
  }
  for (const f of homeDir ? statuslineScriptTargets(homeDir, hasExplicitHome, opts) : []) {
    yield* addFileIfExists(f, 'statusline');
    if (signal?.aborted) return { targets: discovered, skipped };
  }
  for (const f of shellProfileFiles) {
    yield* addFileIfExists(f, 'shell-profile');
    if (signal?.aborted) return { targets: discovered, skipped };
    const t = resolveLinkedShellProfileTarget(f, isReachable, allowedRoots, storeDir, configDir, opts.onCandidate, seen);
    if (t) yield* addFileIfExists(t, 'shell-profile', null, true);
    if (signal?.aborted) return { targets: discovered, skipped };
  }
  for (const root of opts.skipSkills ? [] : skillRoots) {
    yield* addDirFiles(root, 'skills', true);
    if (signal?.aborted) return { targets: discovered, skipped };
  }

  return {
    targets: discovered,
    skipped,
    walkedDirs,
    discoveryScope: buildScope(incompleteRoots),
  };
}

/**
 * Detailed discovery returning `{ targets, skipped }` (including XDG_CONFIG_HOME for OpenCode — Finding #14).
 */
export function discoverBackupTargetsDetailed(opts = {}) {
  return runSync(discoverBackupTargetsGen(opts, SYNC_DISCOVERY_IO));
}

export async function discoverBackupTargetsDetailedAsync(opts = {}) {
  return runAsync(discoverBackupTargetsGen(opts, ASYNC_DISCOVERY_IO));
}

export function discoverBackupTargets(opts = {}) {
  return discoverBackupTargetsDetailed(opts).targets;
}

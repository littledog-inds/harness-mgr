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
import { MAX_DIR_WALK_DEPTH, MAX_DIR_WALK_ENTRIES, exactFsKey, yieldAsyncTick } from './constants.js';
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

export function walkDirectoryBounded(rootDir, { maxDepth = MAX_DIR_WALK_DEPTH, maxEntries = MAX_DIR_WALK_ENTRIES } = {}) {
  const files = [];
  const skipped = [];
  const stack = [{ dir: path.resolve(rootDir), depth: 0 }];
  let visited = 0;

  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    if (depth > maxDepth) continue;
    let d = null;
    try {
      d = fs.opendirSync(dir);
      let ent;
      while ((ent = d.readSync()) !== null) {
        if (visited >= maxEntries) {
          skipped.push({ path: path.join(dir, ent.name), reason: 'walk-limit' });
          break;
        }
        visited += 1;
        const full = path.join(dir, ent.name);
        const kind = classifyDirentSync(ent, full);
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
      if (d) {
        try {
          d.closeSync();
        } catch {
          // best-effort close of a directory handle; the scan result is already decided
        }
      }
    }
  }
  files.sort((a, b) => a.localeCompare(b));
  return { files, skipped };
}

export async function walkDirectoryBoundedAsync(
  rootDir,
  { maxDepth = MAX_DIR_WALK_DEPTH, maxEntries = MAX_DIR_WALK_ENTRIES, signal = null, onDir = null } = {}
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
    let d = null;
    try {
      d = await fs.promises.opendir(dir);
      let ent;
      while ((ent = await d.read()) !== null) {
        if (signal?.aborted) break;
        if (visited >= maxEntries) {
          skipped.push({ path: path.join(dir, ent.name), reason: 'walk-limit' });
          break;
        }
        visited += 1;
        if (visited % 32 === 0) {
          await yieldAsyncTick(signal);
          if (signal?.aborted) break;
        }
        const full = path.join(dir, ent.name);
        const kind = await classifyDirentAsync(ent, full);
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
      if (d) {
        try {
          await d.close();
        } catch {
          // best-effort close of a directory handle; the scan result is already decided
        }
      }
    }
  }
  files.sort((a, b) => a.localeCompare(b));
  return { files, skipped };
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
 * Detailed discovery returning `{ targets, skipped }` (including XDG_CONFIG_HOME for OpenCode — Finding #14).
 */
export function discoverBackupTargetsDetailed(opts = {}) {
  const policy = resolveBackupPolicy(opts);
  const env = resolveDiscoveryEnv({ ...opts, includeShellProfiles: policy.includeShellProfiles }, DISCOVERY_ENV_DEPS);
  const { hasExplicitHome, homeDir, configDir, storeDir, allowedRoots, walkOpts, buildScope } = env;
  const isReachable = createLocalAncestryCheck();
  const seen = new Map();
  const directWalkedRealDirs = new Set();
  const symlinkWalkedRealDirs = new Set();
  const discovered = []; const walkedDirs = [];
  const skipped = [];
  const incompleteRoots = new Set();

  const addFileIfExists = (filePath, category, groupDir = null, noExactCapture = false) => {
    if (!filePath) return;
    if (isRemoteOrWslUncPath(filePath) || !isReachable(filePath)) return;
    opts.onCandidate?.(path.resolve(filePath));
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
        fs.lstatSync(abs);
        if (excl !== 'backup-store') skipped.push({ path: abs, reason: excl });
      } catch (err) {
        if (!isMissingPathError(err) && excl !== 'backup-store') skipped.push({ path: abs, reason: excl });
      }
      return;
    }
    try {
      const lst = fs.lstatSync(abs);
      if (!lst.isFile() && !lst.isSymbolicLink()) return;
    } catch (err) {
      noteInaccessible(skipped, abs, err);
      return;
    }
    const rec = { path: abs, category, ...(groupDir ? { groupDir } : {}), ...(noExactCapture ? { noExactCapture: true } : {}) };
    seen.set(key, rec);
    discovered.push(rec);
  };

  const addDirFiles = (dirPath, category, perChildGroup = false) => {
    if (!dirPath) return;
    if (isRemoteOrWslUncPath(dirPath) || !isReachable(dirPath)) return;
    opts.onCandidate?.(path.resolve(dirPath));
    const absDir = path.resolve(dirPath);
    let st;
    try {
      st = fs.lstatSync(absDir);
    } catch (err) {
      noteInaccessible(skipped, absDir, err);
      return;
    }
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
      addFileIfExists(absDir, category);
      opts.onCandidate?.(linked.realTarget);
      walkRoot = linked.realTarget;
    } else if (!st.isDirectory()) return;
    if (!isPathWithinAllowedRoots(walkRoot, allowedRoots)) {
      skipped.push({ path: absDir, reason: 'outside-root' });
      return;
    }

    if (perChildGroup) {
      walkSkillChildrenSync(walkRoot, absDir, category, { allowedRoots, storeDir, walkOpts, directWalkedRealDirs, symlinkWalkedRealDirs, walkedDirs, skipped, incompleteRoots, addFileIfExists, resolveSafeLinkedSkillDir, exactFsKey, realpathIfExists, walkDirectoryBounded, viaSymlinkRoot: st.isSymbolicLink() });
      return;
    }

    const walked = walkDirectoryBounded(absDir, walkOpts);
    if (walked.skipped.length === 0) walkedDirs.push(absDir);
    appendWalkSkipped(skipped, walked.skipped, absDir, incompleteRoots);
    for (const f of walked.files) addFileIfExists(f, category, absDir);
  };

  // 1. hm config + custom themes
  if (configDir) {
    addFileIfExists(path.join(configDir, 'config.json'), 'hm-config');
    addFileIfExists(path.join(configDir, 'statusline.json'), 'hm-config');
    addDirFiles(path.join(configDir, 'themes'), 'hm-themes', false);
  }

  const { harnessConfigFiles, ruleFiles, hookFiles, hookDirs, skillRoots, shellProfileFiles } = buildDiscoveryTargetGroups(env, opts, {
    codexProfileFiles,
    extraHarnessConfigFiles,
    extraHarnessRuleFiles,
    includeShellProfiles: policy.includeShellProfiles,
  });
  for (const f of harnessConfigFiles) addFileIfExists(f, 'harness-config');
  for (const f of ruleFiles) addFileIfExists(f, 'rules');
  for (const f of hookFiles) addFileIfExists(f, 'hooks');
  for (const d of hookDirs) addDirFiles(d, 'hooks', false);
  for (const f of homeDir ? statuslineScriptTargets(homeDir, hasExplicitHome, opts) : []) addFileIfExists(f, 'statusline');
  for (const f of shellProfileFiles) { addFileIfExists(f, 'shell-profile'); const t = resolveLinkedShellProfileTarget(f, isReachable, allowedRoots, storeDir, configDir, opts.onCandidate, seen); if (t) addFileIfExists(t, 'shell-profile', null, true); }
  for (const root of opts.skipSkills ? [] : skillRoots) addDirFiles(root, 'skills', true);

  return {
    targets: discovered,
    skipped,
    walkedDirs,
    discoveryScope: buildScope(incompleteRoots),
  };
}

export async function discoverBackupTargetsDetailedAsync(opts = {}) {
  const signal = opts?.signal || null;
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
  const addFileIfExistsAsync = async (filePath, category, groupDir = null, noExactCapture = false) => {
    if (signal?.aborted || !filePath) return;
    if (isRemoteOrWslUncPath(filePath) || !isReachable(filePath)) return;
    opts.onCandidate?.(path.resolve(filePath));
    statCount += 1;
    if (statCount % 16 === 0) {
      await yieldAsyncTick(signal);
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
        await fs.promises.lstat(abs);
        if (excl !== 'backup-store') skipped.push({ path: abs, reason: excl });
      } catch (err) {
        if (!isMissingPathError(err) && excl !== 'backup-store') skipped.push({ path: abs, reason: excl });
      }
      return;
    }
    try {
      const lst = await fs.promises.lstat(abs);
      if (!lst.isFile() && !lst.isSymbolicLink()) return;
    } catch (err) {
      noteInaccessible(skipped, abs, err);
      return;
    }
    const rec = { path: abs, category, ...(groupDir ? { groupDir } : {}), ...(noExactCapture ? { noExactCapture: true } : {}) };
    seen.set(key, rec);
    discovered.push(rec);
  };

  const addDirFilesAsync = async (dirPath, category, perChildGroup = false) => {
    if (signal?.aborted || !dirPath) return;
    if (isRemoteOrWslUncPath(dirPath) || !isReachable(dirPath)) return;
    opts.onCandidate?.(path.resolve(dirPath));
    const absDir = path.resolve(dirPath);
    let st;
    try {
      st = await fs.promises.lstat(absDir);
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
      await addFileIfExistsAsync(absDir, category);
      opts.onCandidate?.(linked.realTarget);
      walkRoot = linked.realTarget;
    } else if (!st.isDirectory()) return;
    if (!isPathWithinAllowedRoots(walkRoot, allowedRoots)) {
      skipped.push({ path: absDir, reason: 'outside-root' });
      return;
    }

    if (perChildGroup) {
      await walkSkillChildrenAsync(walkRoot, absDir, category, { allowedRoots, storeDir, walkOpts, directWalkedRealDirs, symlinkWalkedRealDirs, walkedDirs, skipped, incompleteRoots, addFileIfExistsAsync, resolveSafeLinkedSkillDir, exactFsKey, realpathIfExists, walkDirectoryBoundedAsync, signal, viaSymlinkRoot: st.isSymbolicLink() });
      return;
    }

    const walked = await walkDirectoryBoundedAsync(absDir, walkOpts); if (!signal?.aborted && walked.skipped.length === 0) walkedDirs.push(absDir);
    if (signal?.aborted) return;
    appendWalkSkipped(skipped, walked.skipped, absDir, incompleteRoots);
    for (const f of walked.files) {
      await addFileIfExistsAsync(f, category, absDir);
      if (signal?.aborted) return;
    }
  };

  // 1. hm config + custom themes
  if (configDir) {
    await addFileIfExistsAsync(path.join(configDir, 'config.json'), 'hm-config');
    await addFileIfExistsAsync(path.join(configDir, 'statusline.json'), 'hm-config');
    await addDirFilesAsync(path.join(configDir, 'themes'), 'hm-themes', false);
  }
  if (signal?.aborted) return { targets: discovered, skipped };

  const { harnessConfigFiles, ruleFiles, hookFiles, hookDirs, skillRoots, shellProfileFiles } = buildDiscoveryTargetGroups(env, opts, {
    codexProfileFiles,
    extraHarnessConfigFiles,
    extraHarnessRuleFiles,
    includeShellProfiles: policy.includeShellProfiles,
  });
  for (const f of harnessConfigFiles) {
    await addFileIfExistsAsync(f, 'harness-config');
    if (signal?.aborted) return { targets: discovered, skipped };
  }
  for (const f of ruleFiles) {
    await addFileIfExistsAsync(f, 'rules');
    if (signal?.aborted) return { targets: discovered, skipped };
  }
  for (const f of hookFiles) {
    await addFileIfExistsAsync(f, 'hooks');
    if (signal?.aborted) return { targets: discovered, skipped };
  }
  for (const d of hookDirs) {
    await addDirFilesAsync(d, 'hooks', false);
    if (signal?.aborted) return { targets: discovered, skipped };
  }
  for (const f of homeDir ? statuslineScriptTargets(homeDir, hasExplicitHome, opts) : []) {
    await addFileIfExistsAsync(f, 'statusline');
  }
  for (const f of shellProfileFiles) {
    await addFileIfExistsAsync(f, 'shell-profile');
    if (signal?.aborted) return { targets: discovered, skipped };
    const t = resolveLinkedShellProfileTarget(f, isReachable, allowedRoots, storeDir, configDir, opts.onCandidate, seen);
    if (t) await addFileIfExistsAsync(t, 'shell-profile', null, true);
    if (signal?.aborted) return { targets: discovered, skipped };
  }
  for (const root of opts.skipSkills ? [] : skillRoots) {
    await addDirFilesAsync(root, 'skills', true);
    if (signal?.aborted) return { targets: discovered, skipped };
  }

  return {
    targets: discovered,
    skipped,
    walkedDirs,
    discoveryScope: buildScope(incompleteRoots),
  };
}

export function discoverBackupTargets(opts = {}) {
  return discoverBackupTargetsDetailed(opts).targets;
}

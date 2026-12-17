// Opt-in exact restore helper (#646): identifies and safely removes files added after a snapshot
// inside completely captured directory groups, always after pre-restore capture and atomic claim verification.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { classifyDirentSync, classifyDirentAsync } from './dirent-kind.js';
import { isWriteLockPath } from './atomic-stage.js';
import { AUTH_DIR_SEGMENTS, EXCLUDED_DIR_SEGMENTS } from './backup-path-rules.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { readRegularFileNoFollowSafe } from './fs-safe.js';
import { isCaseInsensitiveDir } from './physical-dir.js';

const MAX_EXACT_WALK_DEPTH = 10;
const MAX_EXACT_WALK_ENTRIES = 5000;
const MAX_EXACT_VERIFY_BYTES = 2 * 1024 * 1024;
// Only permanent policy exclusions leave a directory group completely captured; ANY cap/size/binary/read skip
// (including backup-store overlap) means a pre-existing file was omitted and MUST withhold exact deletion authority.
const PERMANENT_EXCLUSION_SKIPS = new Set(['excluded-dir', 'protected-auth', 'outside-root']);

function isUnderDir(fileKey, dirKey) {
  const sep = dirKey.endsWith(path.sep) ? '' : path.sep;
  return fileKey.startsWith(dirKey + sep);
}

/**
 * Check whether any path component from the outermost containing allowed root down to `targetPath`
 * (inclusive) is a symbolic link, preventing symlink-redirected directory walks or removals (#646).
 *
 * @param {string} targetPath
 * @param {string[]} allowedRoots
 * @param {(p: string) => string} exactFsKey
 * @returns {boolean} True when a symlinked component is detected or no allowed root contains `targetPath`.
 */
function hasSymlinkedAncestryUnderRoots(targetPath, allowedRoots, exactFsKey) {
  const absTarget = path.resolve(targetPath);
  const tKey = exactFsKey(absTarget);
  // Pick the outermost allowed root containing absTarget so fixed OS symlinks above the root (e.g. macOS /var -> /private/var)
  // are tolerated while any symlinked parent of a nested config root (e.g. ~/.claude -> /outside) is caught.
  let bestRoot = null;
  for (const r of Array.isArray(allowedRoots) ? allowedRoots : []) {
    const absR = path.resolve(r);
    const rKey = exactFsKey(absR);
    if (tKey === rKey || isUnderDir(tKey, rKey)) {
      if (!bestRoot || absR.length < bestRoot.length) bestRoot = absR;
    }
  }
  if (!bestRoot) return true;
  try {
    if (fs.lstatSync(bestRoot).isSymbolicLink()) return true;
  } catch {
    return true;
  }
  const rel = path.relative(bestRoot, absTarget);
  if (!rel) return false;
  let cur = bestRoot;
  for (const seg of rel.split(path.sep)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return true;
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return false;
      return true;
    }
  }
  return false;
}

/**
 * Record directory groups that were walked completely during snapshot creation (zero cap/size/walk/read skips),
 * including explicitly walked empty directories (`extraDirs`).
 *
 * @param {Array<{ path: string, groupDir?: string | null }>} candidateQueue
 * @param {Array<{ path?: string, reason?: string }>} skipped
 * @param {boolean} budgetExhausted
 * @param {(p: string) => string} exactFsKey
 * @param {string[]} [extraDirs]
 * @returns {string[]}
 */
export function computeCompleteCapturedDirs(candidateQueue, skipped, budgetExhausted, exactFsKey, extraDirs = []) {
  if (budgetExhausted) return [];
  /** @type {Map<string, string>} */
  const groups = new Map();
  const addGroup = (dir) => {
    if (typeof dir !== 'string' || !dir.trim()) return;
    const abs = path.resolve(dir);
    const k = exactFsKey(abs);
    if (!groups.has(k)) groups.set(k, abs);
  };
  for (const item of Array.isArray(candidateQueue) ? candidateQueue : []) addGroup(item?.groupDir);
  for (const d of Array.isArray(extraDirs) ? extraDirs : []) addGroup(d);
  if (groups.size === 0) return [];
  const skipList = Array.isArray(skipped) ? skipped : [];
  /** @type {string[]} */
  const complete = [];
  for (const [gKey, absDir] of groups) {
    const tainted = skipList.some((sk) => {
      if (!sk?.path) return false;
      if (PERMANENT_EXCLUSION_SKIPS.has(String(sk.reason || ''))) return false;
      const skKey = exactFsKey(path.resolve(sk.path));
      return skKey === gKey || isUnderDir(skKey, gKey);
    });
    if (!tainted) complete.push(absDir);
  }
  complete.sort((a, b) => a.localeCompare(b));
  return complete;
}

/**
 * Bounded, symlink-safe walk of a directory returning regular files and any incomplete-walk reason.
 *
 * @param {string} rootDir
 * @returns {{ ok: boolean, files: string[], incompleteReason?: string, incompletePath?: string }}
 */
function walkRegularFilesNoFollow(rootDir) {
  const files = [];
  const stack = [{ dir: path.resolve(rootDir), depth: 0 }];
  let visited = 0;

  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    if (depth > MAX_EXACT_WALK_DEPTH) {
      return { ok: false, files, incompleteReason: 'max-depth', incompletePath: dir };
    }
    let d = null;
    try {
      d = fs.opendirSync(dir);
      let ent;
      while ((ent = d.readSync()) !== null) {
        if (visited >= MAX_EXACT_WALK_ENTRIES) {
          return { ok: false, files, incompleteReason: 'walk-limit', incompletePath: path.join(dir, ent.name) };
        }
        visited += 1;
        const lower = ent.name.toLowerCase();
        if (EXCLUDED_DIR_SEGMENTS.has(lower) || AUTH_DIR_SEGMENTS.has(lower)) continue;
        const full = path.join(dir, ent.name);
        const kind = classifyDirentSync(ent, full);
        if (kind.error || kind.missing) {
          return { ok: false, files, incompleteReason: 'read-error', incompletePath: full };
        }
        if (kind.isSymbolicLink) continue;
        if (kind.isDirectory) {
          if (depth < MAX_EXACT_WALK_DEPTH) {
            stack.push({ dir: full, depth: depth + 1 });
          } else {
            return { ok: false, files, incompleteReason: 'max-depth', incompletePath: full };
          }
        } else if (kind.isFile) {
          files.push(full);
        }
      }
    } catch {
      return { ok: false, files, incompleteReason: 'read-error', incompletePath: dir };
    } finally {
      if (d) {
        try {
          d.closeSync();
        } catch {
          // Best-effort close of directory handle.
        }
      }
    }
  }
  files.sort((a, b) => a.localeCompare(b));
  return { ok: true, files };
}

/**
 * Async bounded, symlink-safe directory walk yielding and honoring `AbortSignal`.
 *
 * @param {string} rootDir
 * @param {AbortSignal | null} [signal]
 * @returns {Promise<{ ok: boolean, files: string[], incompleteReason?: string, incompletePath?: string, aborted?: boolean }>}
 */
async function walkRegularFilesNoFollowAsync(rootDir, signal = null) {
  const files = [];
  const stack = [{ dir: path.resolve(rootDir), depth: 0 }];
  let visited = 0;

  while (stack.length > 0) {
    if (signal?.aborted) return { ok: false, files, aborted: true };
    const { dir, depth } = stack.pop();
    if (depth > MAX_EXACT_WALK_DEPTH) {
      return { ok: false, files, incompleteReason: 'max-depth', incompletePath: dir };
    }
    let d = null;
    try {
      d = await fs.promises.opendir(dir);
      let ent;
      while ((ent = await d.read()) !== null) {
        if (signal?.aborted) return { ok: false, files, aborted: true };
        if (visited >= MAX_EXACT_WALK_ENTRIES) {
          return { ok: false, files, incompleteReason: 'walk-limit', incompletePath: path.join(dir, ent.name) };
        }
        visited += 1;
        if (visited % 32 === 0) {
          await new Promise((resolve) => setImmediate(resolve));
          if (signal?.aborted) return { ok: false, files, aborted: true };
        }
        const lower = ent.name.toLowerCase();
        if (EXCLUDED_DIR_SEGMENTS.has(lower) || AUTH_DIR_SEGMENTS.has(lower)) continue;
        const full = path.join(dir, ent.name);
        const kind = await classifyDirentAsync(ent, full);
        if (signal?.aborted) return { ok: false, files, aborted: true };
        if (kind.error || kind.missing) {
          return { ok: false, files, incompleteReason: 'read-error', incompletePath: full };
        }
        if (kind.isSymbolicLink) continue;
        if (kind.isDirectory) {
          if (depth < MAX_EXACT_WALK_DEPTH) {
            stack.push({ dir: full, depth: depth + 1 });
          } else {
            return { ok: false, files, incompleteReason: 'max-depth', incompletePath: full };
          }
        } else if (kind.isFile) {
          files.push(full);
        }
      }
    } catch {
      return { ok: false, files, incompleteReason: 'read-error', incompletePath: dir };
    } finally {
      if (d) {
        try {
          await d.close();
        } catch {
          // Best-effort close of directory handle.
        }
      }
    }
  }
  files.sort((a, b) => a.localeCompare(b));
  return { ok: true, files };
}

function buildSnapshotSkippedMatcher(snapshot, exactFsKey) {
  const skippedKeys = (Array.isArray(snapshot?.skipped) ? snapshot.skipped : [])
    .filter((sk) => typeof sk?.path === 'string' && sk.path.trim())
    .map((sk) => exactFsKey(path.resolve(sk.path)));
  return (fileKey) => skippedKeys.some((sk) => sk === fileKey || isUnderDir(fileKey, sk));
}

function validateRecordedCapturedDirs(recorded) {
  for (const rawDir of recorded) {
    if (typeof rawDir !== 'string' || !rawDir.trim() || rawDir.includes('\0') || isRemoteOrWslUncPath(rawDir) || !path.isAbsolute(rawDir)) {
      return {
        ok: false,
        code: 'ECORRUPT',
        error: `Refused --exact restore: manifest contains invalid or non-absolute capturedDirs entry "${String(rawDir ?? '')}".`,
        removals: [],
        capturedGroups: [],
      };
    }
  }
  return null;
}

function intersectCapturedDirs(recordedDirs, targetPath, verifiedPlan, exactFsKey) {
  const cleanRecorded = [];
  const seen = new Set();
  for (const dir of recordedDirs) {
    if (typeof dir !== 'string' || !dir.trim() || isRemoteOrWslUncPath(dir)) continue;
    const abs = path.resolve(dir);
    const k = exactFsKey(abs);
    if (!seen.has(k)) {
      seen.add(k);
      cleanRecorded.push(abs);
    }
  }
  if (!targetPath) return cleanRecorded;

  // Never independently resolve a relative suffix against cwd: only an absolute directory target whose
  // matched entries all live under that directory can scope exact directory cleanup (#646).
  if (!path.isAbsolute(targetPath)) return [];
  const absTarget = path.resolve(targetPath);
  let isDir = false;
  try {
    const lst = fs.lstatSync(absTarget);
    isDir = !lst.isSymbolicLink() && lst.isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return [];

  const tKey = exactFsKey(absTarget);
  const plan = Array.isArray(verifiedPlan) ? verifiedPlan : [];
  if (plan.some((p) => typeof p?.path === 'string' && !isUnderDir(exactFsKey(path.resolve(p.path)), tKey))) {
    return [];
  }
  if (cleanRecorded.some((d) => exactFsKey(d) === tKey || isUnderDir(tKey, exactFsKey(d)))) {
    return [absTarget];
  }
  return cleanRecorded.filter((d) => isUnderDir(exactFsKey(d), tKey));
}

/**
 * True when `--exact` targets an absolute directory that matches or sits inside `snapshot.capturedDirs`
 * (allows exact restore of a captured empty directory whose `matchSnapshotEntries` returned ENOENT).
 *
 * @param {{ capturedDirs?: string[] }} snapshot
 * @param {string | undefined} targetPath
 * @param {Record<string, any>} opts
 * @param {(p: string) => string} exactFsKey
 * @returns {boolean}
 */
export function isRecordedCapturedDirTarget(snapshot, targetPath, opts, exactFsKey) {
  if (!opts?.exact || typeof targetPath !== 'string' || !path.isAbsolute(targetPath)) return false;
  const recorded = Array.isArray(snapshot?.capturedDirs) ? snapshot.capturedDirs : [];
  return intersectCapturedDirs(recorded, targetPath, [], exactFsKey).length > 0;
}

/**
 * Build path-spelling alias lookup tables for restore destinations (exact keys and case-folded keys ONLY on
 * directories confirmed case-insensitive) without conflating distinct hard-linked filenames (#646 R3).
 *
 * @param {Array<{ path?: string }>} verifiedPlan
 * @param {(p: string) => string} exactFsKey
 */
function buildRestoreAliasIndex(verifiedPlan, exactFsKey) {
  const exactKeys = new Set();
  const ciKeys = new Set();
  const dirCiCache = new Map();
  const isDirCi = (dir) => {
    if (!dirCiCache.has(dir)) dirCiCache.set(dir, isCaseInsensitiveDir(dir));
    return dirCiCache.get(dir);
  };
  for (const p of Array.isArray(verifiedPlan) ? verifiedPlan : []) {
    if (typeof p?.path !== 'string' || !p.path) continue;
    const abs = path.resolve(p.path);
    exactKeys.add(exactFsKey(abs));
    if (isDirCi(path.dirname(abs))) ciKeys.add(abs.toLowerCase());
  }
  return {
    matches(absFile) {
      if (exactKeys.has(exactFsKey(absFile))) return true;
      if (isDirCi(path.dirname(absFile)) && ciKeys.has(absFile.toLowerCase())) return true;
      return false;
    },
  };
}

/**
 * Plan opt-in `--exact` removals: regular files present on live disk inside directory groups recorded
 * as completely captured in `snapshot.capturedDirs`, absent from `snapshot.entries` and restore aliases.
 *
 * @param {{ entries?: any[], capturedDirs?: string[] }} snapshot
 * @param {{
 *   opts: Record<string, any>,
 *   allowedRoots: string[],
 *   storeDir: string,
 *   targetPath?: string,
 *   verifiedPlan?: any[],
 *   snapshotEntryKeys: Set<string>,
 *   classifyPathExclusion: (p: string, ctx: { allowedRoots: string[], storeDir: string }) => string | null,
 *   exactFsKey: (p: string) => string,
 * }} ctx
 * @returns {{ ok: boolean, removals: Array<{ path: string, sizeBytes: number, liveExists: true, action: 'remove-extra' }>, capturedGroups: string[], code?: string, error?: string, path?: string }}
 */
export function planExactRestoreRemovals(snapshot, ctx) {
  if (!ctx.opts?.exact) return { ok: true, removals: [], capturedGroups: [] };
  const recorded = Array.isArray(snapshot?.capturedDirs) ? snapshot.capturedDirs : [];
  if (recorded.length === 0) return { ok: true, removals: [], capturedGroups: [] };
  const invalidErr = validateRecordedCapturedDirs(recorded);
  if (invalidErr) return invalidErr;

  const candidateGroups = intersectCapturedDirs(recorded, ctx.targetPath, ctx.verifiedPlan, ctx.exactFsKey);
  const aliasIndex = buildRestoreAliasIndex(ctx.verifiedPlan || snapshot.entries || [], ctx.exactFsKey);
  const isSkippedInSnapshot = buildSnapshotSkippedMatcher(snapshot, ctx.exactFsKey);
  const capturedGroups = [];
  const seenRemoval = new Set();
  /** @type {Array<{ path: string, sizeBytes: number, liveExists: true, action: 'remove-extra' }>} */
  const removals = [];

  for (const groupDir of candidateGroups) {
    if (ctx.classifyPathExclusion(groupDir, { allowedRoots: ctx.allowedRoots, storeDir: ctx.storeDir }) !== null) {
      continue;
    }
    if (hasSymlinkedAncestryUnderRoots(groupDir, ctx.allowedRoots, ctx.exactFsKey)) {
      return {
        ok: false,
        code: 'EACCES',
        error: `Refused --exact restore: captured directory "${groupDir}" traverses a symlinked ancestor.`,
        path: groupDir,
        removals: [],
        capturedGroups,
      };
    }
    let st;
    try {
      st = fs.lstatSync(groupDir);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') continue;
      return {
        ok: false,
        code: 'EINCOMPLETE',
        error: `Refused --exact restore: cannot inspect captured directory "${groupDir}" (${err instanceof Error ? err.message : String(err)}).`,
        path: groupDir,
        removals: [],
        capturedGroups,
      };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    capturedGroups.push(groupDir);

    const walked = walkRegularFilesNoFollow(groupDir);
    if (!walked.ok) {
      return {
        ok: false,
        code: 'EINCOMPLETE',
        error: `Refused --exact restore: incomplete directory scan (${walked.incompleteReason}) under "${walked.incompletePath || groupDir}".`,
        path: walked.incompletePath || groupDir,
        removals: [],
        capturedGroups,
      };
    }

    for (const filePath of walked.files) {
      const absFile = path.resolve(filePath);
      const fk = ctx.exactFsKey(absFile);
      if (ctx.snapshotEntryKeys.has(fk) || seenRemoval.has(fk) || isSkippedInSnapshot(fk)) continue;
      if (isWriteLockPath(absFile)) continue;
      if (ctx.classifyPathExclusion(absFile, { allowedRoots: ctx.allowedRoots, storeDir: ctx.storeDir }) !== null) {
        continue;
      }
      let fStat;
      try {
        fStat = fs.lstatSync(absFile);
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') continue;
        return {
          ok: false,
          code: 'EINCOMPLETE',
          error: `Refused --exact restore: cannot inspect candidate file "${absFile}" (${err instanceof Error ? err.message : String(err)}).`,
          path: absFile,
          removals: [],
          capturedGroups,
        };
      }
      if (fStat.isSymbolicLink() || !fStat.isFile()) continue;
      if (aliasIndex.matches(absFile)) continue;
      seenRemoval.add(fk);
      removals.push({ path: absFile, sizeBytes: fStat.size, liveExists: true, action: 'remove-extra' });
    }
  }

  return { ok: true, removals, capturedGroups };
}

/**
 * Async, cancellable variant of `planExactRestoreRemovals` for non-blocking TUI/async restore (#646).
 *
 * @param {{ entries?: any[], capturedDirs?: string[], skipped?: any[] }} snapshot
 * @param {{
 *   opts: Record<string, any>,
 *   allowedRoots: string[],
 *   storeDir: string,
 *   targetPath?: string,
 *   verifiedPlan?: any[],
 *   snapshotEntryKeys: Set<string>,
 *   classifyPathExclusion: (p: string, ctx: { allowedRoots: string[], storeDir: string }) => string | null,
 *   exactFsKey: (p: string) => string,
 *   signal?: AbortSignal | null,
 * }} ctx
 */
export async function planExactRestoreRemovalsAsync(snapshot, ctx) {
  const signal = ctx.signal || null;
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled', removals: [], capturedGroups: [] };
  if (!ctx.opts?.exact) return { ok: true, removals: [], capturedGroups: [] };
  const recorded = Array.isArray(snapshot?.capturedDirs) ? snapshot.capturedDirs : [];
  if (recorded.length === 0) return { ok: true, removals: [], capturedGroups: [] };
  const invalidErr = validateRecordedCapturedDirs(recorded);
  if (invalidErr) return invalidErr;

  const candidateGroups = intersectCapturedDirs(recorded, ctx.targetPath, ctx.verifiedPlan, ctx.exactFsKey);
  const aliasIndex = buildRestoreAliasIndex(ctx.verifiedPlan || snapshot.entries || [], ctx.exactFsKey);
  const isSkippedInSnapshot = buildSnapshotSkippedMatcher(snapshot, ctx.exactFsKey);
  const capturedGroups = [];
  const seenRemoval = new Set();
  /** @type {Array<{ path: string, sizeBytes: number, liveExists: true, action: 'remove-extra' }>} */
  const removals = [];

  for (const groupDir of candidateGroups) {
    if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled', removals: [], capturedGroups };
    if (ctx.classifyPathExclusion(groupDir, { allowedRoots: ctx.allowedRoots, storeDir: ctx.storeDir }) !== null) {
      continue;
    }
    if (hasSymlinkedAncestryUnderRoots(groupDir, ctx.allowedRoots, ctx.exactFsKey)) {
      return {
        ok: false,
        code: 'EACCES',
        error: `Refused --exact restore: captured directory "${groupDir}" traverses a symlinked ancestor.`,
        path: groupDir,
        removals: [],
        capturedGroups,
      };
    }
    let st;
    try {
      st = await fs.promises.lstat(groupDir);
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') continue;
      return {
        ok: false,
        code: 'EINCOMPLETE',
        error: `Refused --exact restore: cannot inspect captured directory "${groupDir}" (${err instanceof Error ? err.message : String(err)}).`,
        path: groupDir,
        removals: [],
        capturedGroups,
      };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    capturedGroups.push(groupDir);

    const walked = await walkRegularFilesNoFollowAsync(groupDir, signal);
    if (walked.aborted) return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled', removals: [], capturedGroups };
    if (!walked.ok) {
      return {
        ok: false,
        code: 'EINCOMPLETE',
        error: `Refused --exact restore: incomplete directory scan (${walked.incompleteReason}) under "${walked.incompletePath || groupDir}".`,
        path: walked.incompletePath || groupDir,
        removals: [],
        capturedGroups,
      };
    }

    let inspected = 0;
    for (const filePath of walked.files) {
      inspected += 1;
      if (inspected % 32 === 0) {
        await new Promise((resolve) => setImmediate(resolve));
        if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled', removals: [], capturedGroups };
      }
      const absFile = path.resolve(filePath);
      const fk = ctx.exactFsKey(absFile);
      if (ctx.snapshotEntryKeys.has(fk) || seenRemoval.has(fk) || isSkippedInSnapshot(fk)) continue;
      if (isWriteLockPath(absFile)) continue;
      if (ctx.classifyPathExclusion(absFile, { allowedRoots: ctx.allowedRoots, storeDir: ctx.storeDir }) !== null) {
        continue;
      }
      let fStat;
      try {
        fStat = await fs.promises.lstat(absFile);
      } catch (err) {
        if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') continue;
        return {
          ok: false,
          code: 'EINCOMPLETE',
          error: `Refused --exact restore: cannot inspect candidate file "${absFile}" (${err instanceof Error ? err.message : String(err)}).`,
          path: absFile,
          removals: [],
          capturedGroups,
        };
      }
      if (fStat.isSymbolicLink() || !fStat.isFile()) continue;
      if (aliasIndex.matches(absFile)) continue;
      seenRemoval.add(fk);
      removals.push({ path: absFile, sizeBytes: fStat.size, liveExists: true, action: 'remove-extra' });
    }
  }

  return { ok: true, removals, capturedGroups };
}

function restoreClaimedFileOnConflict(claimedPath, origPath) {
  // Strictly no-clobber recovery via atomic hard link; if linking fails for any reason, NEVER fall back
  // to renameSync (which could overwrite a concurrent writer) — preserve the claimed temp file and report it.
  try {
    fs.linkSync(claimedPath, origPath);
    try {
      fs.unlinkSync(claimedPath);
    } catch {
      // Best-effort cleanup of duplicate link; original path is already restored.
    }
    return null;
  } catch {
    return claimedPath;
  }
}

/**
 * Claim, verify SHA-256 against pre-restore snapshot, and unlink a single removal candidate.
 *
 * @param {{ path: string, sizeBytes: number, action: 'remove-extra' }} item
 * @param {{ preCapturedHashByPath: Map<string, string>, allowedRoots: string[], storeDir: string, classifyPathExclusion: Function, exactFsKey: (p: string) => string }} ctx
 * @returns {{ ok: boolean, skipped?: boolean, code?: string, error?: string, preservedAt?: string, record?: { path: string, sizeBytes: number, sha256: string, action: 'remove-extra' } }}
 */
function claimAndRemoveOne(item, ctx) {
  const parentDir = path.dirname(item.path);
  if (
    isWriteLockPath(item.path) ||
    ctx.classifyPathExclusion(item.path, { allowedRoots: ctx.allowedRoots, storeDir: ctx.storeDir }) !== null ||
    hasSymlinkedAncestryUnderRoots(item.path, ctx.allowedRoots, ctx.exactFsKey)
  ) {
    return { ok: false, code: 'EACCES', error: `Refused to remove excluded or symlink-redirected path "${item.path}"` };
  }
  let parentBefore;
  try {
    parentBefore = fs.lstatSync(parentDir);
    if (parentBefore.isSymbolicLink() || !parentBefore.isDirectory()) {
      return { ok: false, code: 'EACCES', error: `Refused to remove "${item.path}": parent directory is not a regular directory.` };
    }
    const realParent = fs.realpathSync.native(parentDir);
    if (ctx.classifyPathExclusion(realParent, { allowedRoots: ctx.allowedRoots, storeDir: ctx.storeDir }) !== null) {
      return { ok: false, code: 'EACCES', error: `Refused to remove "${item.path}": physical parent directory is excluded.` };
    }
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return { ok: true, skipped: true };
    return { ok: false, code: 'EACCES', error: err instanceof Error ? err.message : String(err) };
  }
  const expectedHash = ctx.preCapturedHashByPath.get(ctx.exactFsKey(item.path));
  if (!expectedHash) {
    return {
      ok: false,
      code: 'EPREBACKUP',
      error: `Refused to remove "${item.path}": file was not captured in the pre-restore safety snapshot.`,
    };
  }
  let lst;
  try {
    lst = fs.lstatSync(item.path);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return { ok: true, skipped: true };
    return { ok: false, code: 'EIO', error: err instanceof Error ? err.message : String(err) };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ok: false, code: 'ECONFLICT', error: `Refused to remove "${item.path}": target is no longer a regular file.` };
  }

  const claimedPath = path.join(
    parentDir,
    `.hm-exact-rm-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  try {
    fs.renameSync(item.path, claimedPath);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return { ok: true, skipped: true };
    return {
      ok: false,
      code: err && typeof err === 'object' && 'code' in err ? String(err.code) : 'EIO',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // Re-bind both parent directory identity and claimed file identity before unlinking to prevent rename-race swaps.
  let postIdentityOk = false;
  try {
    const parentAfter = fs.lstatSync(parentDir);
    const claimedStat = fs.lstatSync(claimedPath);
    postIdentityOk =
      !parentAfter.isSymbolicLink() &&
      parentAfter.isDirectory() &&
      parentAfter.dev === parentBefore.dev &&
      parentAfter.ino === parentBefore.ino &&
      !claimedStat.isSymbolicLink() &&
      claimedStat.isFile() &&
      claimedStat.dev === lst.dev &&
      claimedStat.ino === lst.ino &&
      !hasSymlinkedAncestryUnderRoots(claimedPath, ctx.allowedRoots, ctx.exactFsKey);
  } catch {
    postIdentityOk = false;
  }
  if (!postIdentityOk) {
    const preservedAt = restoreClaimedFileOnConflict(claimedPath, item.path);
    return {
      ok: false,
      code: 'ECONFLICT',
      error: `Refused to remove "${item.path}": target or parent directory changed during atomic claim${preservedAt ? ` (preserved at ${preservedAt})` : ''}.`,
      ...(preservedAt ? { preservedAt } : {}),
    };
  }

  const claimed = readRegularFileNoFollowSafe(claimedPath, { maxBytes: MAX_EXACT_VERIFY_BYTES });
  if (claimed.status !== 'ok' || claimed.truncated) {
    const preservedAt = restoreClaimedFileOnConflict(claimedPath, item.path);
    return {
      ok: false,
      code: 'ECONFLICT',
      error: `Refused to remove "${item.path}": could not verify claimed file${preservedAt ? ` (preserved at ${preservedAt})` : ''}.`,
      ...(preservedAt ? { preservedAt } : {}),
    };
  }
  const actualHash = crypto.createHash('sha256').update(claimed.bytes).digest('hex');
  if (actualHash !== expectedHash) {
    const preservedAt = restoreClaimedFileOnConflict(claimedPath, item.path);
    return {
      ok: false,
      code: 'ECONFLICT',
      error: `Refused to remove "${item.path}": file changed after the pre-restore safety snapshot was taken${preservedAt ? ` (preserved at ${preservedAt})` : ''}.`,
      ...(preservedAt ? { preservedAt } : {}),
    };
  }
  try {
    fs.unlinkSync(claimedPath);
  } catch (err) {
    const preservedAt = restoreClaimedFileOnConflict(claimedPath, item.path);
    return {
      ok: false,
      code: err && typeof err === 'object' && 'code' in err ? String(err.code) : 'EIO',
      error: `${err instanceof Error ? err.message : String(err)}${preservedAt ? ` (preserved at ${preservedAt})` : ''}`,
      ...(preservedAt ? { preservedAt } : {}),
    };
  }
  return { ok: true, record: { path: item.path, sizeBytes: claimed.bytes.length, sha256: expectedHash, action: 'remove-extra' } };
}

/**
 * Safely remove planned extra files synchronously by atomically claiming each inode before SHA-256 verification.
 *
 * @feature backup-store
 * @boundary Atomically claims and unlinks post-snapshot files inside recorded captured directory groups only during opt-in `--exact` restore after verifying pre-restore SHA-256 parity.
 * @param {Array<{ path: string, sizeBytes: number, action: 'remove-extra' }>} removals
 * @param {{ preCapturedHashByPath: Map<string, string>, allowedRoots: string[], storeDir: string, classifyPathExclusion: Function, exactFsKey: (p: string) => string }} ctx
 */
export function commitExactRestoreRemovals(removals, ctx) {
  /** @type {Array<{ path: string, sizeBytes: number, sha256: string, action: 'remove-extra' }>} */
  const removed = [];
  for (const item of removals) {
    const res = claimAndRemoveOne(item, ctx);
    if (!res.ok) {
      return {
        ok: false,
        code: res.code,
        error: res.error,
        failedPath: item.path,
        ...(res.preservedAt ? { preservedAt: res.preservedAt } : {}),
        removed,
      };
    }
    if (res.record) removed.push(res.record);
  }
  return { ok: true, removed };
}

/**
 * Asynchronous variant of `commitExactRestoreRemovals` that yields and honors `AbortSignal` between claims.
 *
 * @feature backup-store
 * @boundary Yields and checks AbortSignal between atomic claim-and-unlink removals during async `--exact` restore.
 * @param {Array<{ path: string, sizeBytes: number, action: 'remove-extra' }>} removals
 * @param {{ preCapturedHashByPath: Map<string, string>, allowedRoots: string[], storeDir: string, classifyPathExclusion: Function, exactFsKey: (p: string) => string, signal?: AbortSignal | null }} ctx
 */
export async function commitExactRestoreRemovalsAsync(removals, ctx) {
  /** @type {Array<{ path: string, sizeBytes: number, sha256: string, action: 'remove-extra' }>} */
  const removed = [];
  const signal = ctx.signal || null;
  for (const item of removals) {
    await new Promise((resolve) => setImmediate(resolve));
    if (signal?.aborted) {
      return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled', failedPath: item.path, removed };
    }
    const res = claimAndRemoveOne(item, ctx);
    if (!res.ok) {
      return {
        ok: false,
        code: res.code,
        error: res.error,
        failedPath: item.path,
        ...(res.preservedAt ? { preservedAt: res.preservedAt } : {}),
        removed,
      };
    }
    if (res.record) removed.push(res.record);
  }
  return { ok: true, removed };
}

/**
 * Shared dry-run result formatter for sync and async `restoreBackupSnapshot`.
 *
 * @param {string} id
 * @param {any[]} verifiedPlan
 * @param {Array<{ path: string, sizeBytes: number, action: 'remove-extra' }>} exactRemovals
 * @param {any[]} skipped
 */
export function buildRestoreDryRunResult(id, verifiedPlan, exactRemovals, skipped) {
  const restored = verifiedPlan.map((p) => ({
    path: p.path,
    sizeBytes: p.sizeBytes,
    sha256: p.sha256,
    action: p.kind === 'absent' ? 'remove' : p.action,
    ...(p.link ? { detachLink: p.link.path } : {}),
  }));
  const removed = exactRemovals.map((r) => ({ path: r.path, sizeBytes: r.sizeBytes, sha256: null, action: r.action }));
  return {
    ok: true,
    dryRun: true,
    snapshotId: id,
    preRestoreSnapshotId: null,
    restored,
    ...(removed.length > 0 ? { removed } : {}),
    skipped,
  };
}

// Managed rules-sync target state (#634): which harness targets are installed, which previously
// managed targets a run no longer selects (prune candidates), and which managed files drifted.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathInsideDir, realpathSafe } from '../fs-safe.js';
import { resolveLocalPathSafe } from '../ecosystem/shared.js';
import { getCodexHome } from '../platform.js';
import {
  MAX_SYNC_FILE_BYTES,
  assertSafeProjectPath,
  getBaselineEntry,
  isSameFilePath,
  loadSyncBaselines,
  normalizeBaselineKey,
  readFileUtf8Safe,
  sha256Hex,
} from './drift-store.js';

/**
 * Scanner harness ids that read each rules sync target, plus home-relative markers that show the
 * harness is in use even when no CLI binary is on PATH (for example the Cursor desktop app).
 * `~/.gemini` alone is shared with Antigravity, so Gemini needs its settings file; Antigravity, which
 * also reads `GEMINI.md`, counts through its own `~/.gemini/antigravity` directory.
 */
export const RULES_TARGET_HARNESS_MAP = Object.freeze({
  claude: Object.freeze({ harnessIds: Object.freeze(['claude']), homeMarkers: Object.freeze([['.claude']]) }),
  gemini: Object.freeze({ harnessIds: Object.freeze(['gemini', 'agy']), homeMarkers: Object.freeze([['.gemini', 'settings.json'], ['.gemini', 'antigravity']]) }),
  codex: Object.freeze({ harnessIds: Object.freeze(['codex']), homeMarkers: Object.freeze([['.codex']]) }),
  opencode: Object.freeze({ harnessIds: Object.freeze(['opencode']), homeMarkers: Object.freeze([['.config', 'opencode']]) }),
  copilot: Object.freeze({ harnessIds: Object.freeze(['copilot']), homeMarkers: Object.freeze([['.copilot']]) }),
  cursor: Object.freeze({ harnessIds: Object.freeze(['cursor']), homeMarkers: Object.freeze([['.cursor']]) }),
});

/**
 * `true` present, `false` absent, `null` unknown: the check failed (`EACCES`) or the path leads to an
 * SMB/WSL share, which is refused by readlink before any stat can contact (or stall on) the host.
 */
function existsFollow(p) {
  const res = resolveLocalPathSafe(p, { rejectProtectedAuth: false });
  if (res.ok) return true;
  return res.reason === 'not-found' || res.reason === 'broken-symlink' ? false : null;
}

/**
 * Installed rules sync targets: the scanner reports the harness installed, or its home config
 * marker exists. `uncertain` is true when a not-detected target has a marker whose check failed
 * (for example `EACCES`): its install state is unknown, so callers must not prune on it.
 *
 * @param {{ installedHarnessIds?: Iterable<string>, homeDir?: string | null, env?: Record<string, string | undefined>, exists?: (p: string) => boolean | null }} [opts]
 * @returns {{ targetIds: string[], uncertain: boolean }}
 */
export function detectInstalledRulesTargetState(opts = {}) {
  const installed = new Set([...(opts.installedHarnessIds || [])].map((id) => String(id).toLowerCase()));
  const hasHome = typeof opts.homeDir === 'string' && opts.homeDir.trim();
  const home = hasHome ? path.resolve(/** @type {string} */ (opts.homeDir)) : os.homedir();
  const exists = typeof opts.exists === 'function' ? opts.exists : existsFollow;
  // Claude, Codex, and OpenCode can keep their config outside the home dir. An explicit homeDir
  // isolates the check from the ambient environment unless `env` is passed too.
  const env = opts.env || (hasHome ? {} : process.env);
  /** @type {Record<string, string[]>} */
  const envMarkers = {};
  const addEnvMarker = (targetId, dirPath) => {
    if (!dirPath) return;
    if (!envMarkers[targetId]) envMarkers[targetId] = [];
    envMarkers[targetId].push(dirPath);
  };
  const envAbsDir = (v) => (typeof v === 'string' && v.trim() && path.isAbsolute(v.trim()) ? v.trim() : null);
  const envOverrideDir = (v) => {
    if (typeof v !== 'string') return null;
    const trimmed = v.trim();
    if (!trimmed) return null;
    if (home && /^~[\\/]/.test(trimmed)) return path.join(home, trimmed.slice(2));
    return path.isAbsolute(trimmed) ? trimmed : null;
  };
  // Same resolution as Codex itself (`~/` expands against the home dir).
  if (typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim()) addEnvMarker('codex', getCodexHome(home, env));
  addEnvMarker('claude', envOverrideDir(env.CLAUDE_CONFIG_DIR));
  if (envAbsDir(env.XDG_CONFIG_HOME)) {
    addEnvMarker('opencode', path.join(/** @type {string} */ (envAbsDir(env.XDG_CONFIG_HOME)), 'opencode'));
  }
  addEnvMarker('opencode', envOverrideDir(env.OPENCODE_CONFIG_DIR));
  const targetIds = [];
  let uncertain = false;
  for (const [targetId, spec] of Object.entries(RULES_TARGET_HARNESS_MAP)) {
    if (spec.harnessIds.some((id) => installed.has(id))) {
      targetIds.push(targetId);
      continue;
    }
    const marks = [
      ...(home ? spec.homeMarkers.map((rel) => exists(path.join(home, ...rel))) : []),
      ...(envMarkers[targetId] || []).map((p) => exists(p)),
    ];
    if (marks.includes(true)) targetIds.push(targetId);
    else if (marks.includes(null)) uncertain = true;
  }
  return { targetIds, uncertain };
}

/**
 * Rules sync target ids whose harness is installed (see `detectInstalledRulesTargetState`).
 *
 * @param {{ installedHarnessIds?: Iterable<string>, homeDir?: string | null, env?: Record<string, string | undefined>, exists?: (p: string) => boolean | null }} [opts]
 * @returns {string[]}
 */
export function detectInstalledRulesTargetIds(opts = {}) {
  return detectInstalledRulesTargetState(opts).targetIds;
}

/** Unique target paths (first target id wins), so Codex + OpenCode share one `AGENTS.md` entry. */
function uniqueTargetPaths(knownTargets) {
  const seen = new Map();
  for (const t of knownTargets) {
    const key = t.relPath.toLowerCase();
    if (!seen.has(key)) seen.set(key, { ...t, targetIds: [t.id] });
    else seen.get(key).targetIds.push(t.id);
  }
  return [...seen.values()];
}

/**
 * Baseline-managed rules targets inside `projectRoot` that this run does not select (dropped
 * targets), each classified for `--prune`:
 * - `missing`: the file is gone; only the baseline is dropped.
 * - `unmodified`: the file still matches its baseline; it is deleted (backed up first).
 * - `drift`: the file was edited since the last sync; `--on-drift overwrite` deletes it,
 *   `--on-drift keep-local` keeps it and drops the baseline, anything else is a conflict.
 * - `unreadable`: a symlink, non-UTF-8, or unsafe path; it is never touched.
 *
 * @param {{
 *   store: { entries?: Record<string, any> },
 *   projectRoot: string,
 *   knownTargets: ReadonlyArray<{ id: string, label: string, relPath: string }>,
 *   activeAbsPaths: string[],
 *   sourceAbsPath: string,
 *   policy?: 'keep-local' | 'pull' | 'overwrite' | null,
 * }} params
 */
export function findOrphanedRulesTargets({ store, projectRoot, knownTargets, activeAbsPaths, sourceAbsPath, policy = null }) {
  const active = new Set(activeAbsPaths.filter(Boolean).map((p) => normalizeBaselineKey(p)));
  const orphans = [];
  const absRoot = path.resolve(projectRoot);
  for (const t of uniqueTargetPaths(knownTargets)) {
    const safe = assertSafeProjectPath(projectRoot, t.relPath, { allowLeafSymlinkInsideRoot: true });
    if (!safe.ok || !safe.absPath) {
      // A former target that became a dangling link or sits under a parent that now leaves the
      // project is still reported (never touched), so its baseline does not linger unseen.
      const absPath = path.resolve(absRoot, t.relPath);
      const entry = getBaselineEntry(store, absPath);
      if (!entry || entry.kind !== 'rules' || active.has(normalizeBaselineKey(absPath))) continue;
      const ownerId = entry.targetId && t.targetIds.includes(entry.targetId) ? entry.targetId : t.targetIds[0];
      const owner = knownTargets.find((k) => k.id === ownerId) || t;
      orphans.push({
        targetId: owner.id,
        label: owner.label,
        relPath: t.relPath,
        absPath,
        baselineHash: entry.sha256,
        currentHash: null,
        expectedHash: null,
        reason: 'unreadable',
        pruneAction: 'skip',
        appliedAction: null,
        error: safe.error || 'Unsafe target path',
      });
      continue;
    }
    const entry = getBaselineEntry(store, safe.absPath);
    if (!entry || entry.kind !== 'rules') continue;
    if (active.has(normalizeBaselineKey(safe.absPath))) continue;
    // The canonical source itself (a former target that became the source) is never an orphan.
    if (sourceAbsPath && normalizeBaselineKey(safe.absPath) === normalizeBaselineKey(sourceAbsPath)) continue;
    const ownerId = entry.targetId && t.targetIds.includes(entry.targetId) ? entry.targetId : t.targetIds[0];
    const owner = knownTargets.find((k) => k.id === ownerId) || t;
    const base = {
      targetId: owner.id,
      label: owner.label,
      relPath: t.relPath,
      absPath: safe.absPath,
      baselineHash: entry.sha256,
      currentHash: null,
      expectedHash: null,
      reason: 'unreadable',
      pruneAction: 'skip',
      appliedAction: null,
      error: null,
    };
    // A link or hardlink to the canonical source is never deleted.
    if (sourceAbsPath && isSameFilePath(safe.absPath, sourceAbsPath)) {
      orphans.push({ ...base, error: 'Target aliases the canonical source; it is never pruned.' });
      continue;
    }
    const strict = assertSafeProjectPath(projectRoot, t.relPath, { allowLeafSymlinkInsideRoot: false });
    if (!strict.ok) {
      orphans.push({ ...base, error: strict.error || 'Unsafe target path' });
      continue;
    }
    const read = readFileUtf8Safe(safe.absPath, { allowSymlink: false });
    if (!read.ok) {
      orphans.push({ ...base, error: read.error || 'Unreadable file' });
      continue;
    }
    const parentBinding = captureOrphanParentBinding(safe.absPath, projectRoot, safe.realProjectRoot);
    if (!read.exists) {
      orphans.push({ ...base, reason: 'missing', pruneAction: 'drop-baseline', ...parentBinding });
      continue;
    }
    const unmodified = read.sha256 === entry.sha256;
    let pruneAction = 'delete';
    if (!unmodified) {
      pruneAction = policy === 'overwrite' ? 'delete' : policy === 'keep-local' ? 'drop-baseline' : 'conflict';
    }
    orphans.push({
      ...base,
      currentHash: read.sha256,
      expectedHash: read.sha256,
      reason: unmodified ? 'unmodified' : 'drift',
      pruneAction,
      ...parentBinding,
    });
  }
  return orphans;
}

/**
 * Bind an orphan to its plan-time parent directory (or deepest existing ancestor when the parent
 * itself was already deleted) so commit-time checks confirm local containment and directory
 * identity before any stat/open of the orphan path.
 *
 * @param {string} absPath
 * @param {string} projectRoot
 * @param {string | null} realProjectRoot
 */
function captureOrphanParentBinding(absPath, projectRoot, realProjectRoot) {
  const parentDir = path.dirname(absPath);
  const parentReal = realpathSafe(parentDir);
  const parentStat = parentReal ? statSafe(parentReal) : null;
  if (parentReal && parentStat) {
    return {
      parentReal,
      parentId: { dev: parentStat.dev, ino: parentStat.ino },
      projectRealRoot: realProjectRoot,
      parentMissing: false,
      ancestorPath: null,
      ancestorReal: null,
      ancestorId: null,
    };
  }
  const absRoot = path.resolve(projectRoot);
  let anc = path.dirname(parentDir);
  while (anc && anc !== path.dirname(anc)) {
    const ancReal = realpathSafe(anc);
    const ancStat = ancReal ? statSafe(ancReal) : null;
    if (ancReal && ancStat) {
      return {
        parentReal: null,
        parentId: null,
        projectRealRoot: realProjectRoot,
        parentMissing: true,
        ancestorPath: anc,
        ancestorReal: ancReal,
        ancestorId: { dev: ancStat.dev, ino: ancStat.ino },
      };
    }
    if (normalizeBaselineKey(anc) === normalizeBaselineKey(absRoot)) break;
    anc = path.dirname(anc);
  }
  return {
    parentReal: null,
    parentId: null,
    projectRealRoot: realProjectRoot,
    parentMissing: true,
    ancestorPath: null,
    ancestorReal: null,
    ancestorId: null,
  };
}

/**
 * Verify an orphan's parent directory is still local, inside the real project root, and matches
 * its plan-time identity before any commit-time stat/open (including for missing orphans).
 *
 * @param {{
 *   absPath: string,
 *   relPath?: string | null,
 *   pruneAction?: string | null,
 *   parentReal?: string | null,
 *   parentId?: { dev: number, ino: number } | null,
 *   projectRealRoot?: string | null,
 *   parentMissing?: boolean,
 *   ancestorPath?: string | null,
 *   ancestorReal?: string | null,
 *   ancestorId?: { dev: number, ino: number } | null,
 * }} orphan
 * @returns {{ ok: boolean, code: string | null, error: string | null }}
 */
export function verifyOrphanParent(orphan) {
  const label = orphan.relPath || orphan.absPath;
  const unsafe = (why) => ({ ok: false, code: 'UNSAFE_PATH', error: `Refusing to prune ${label}: ${why}` });
  if (!orphan.projectRealRoot) return unsafe('its project root was not recorded');
  const parentDir = path.dirname(orphan.absPath);
  const localParent = resolveLocalPathSafe(parentDir, { rejectProtectedAuth: false });
  if (localParent.reason === 'remote-unc') return unsafe('its parent directory is no longer a local directory');

  if (!orphan.parentMissing) {
    if (!orphan.parentReal || !orphan.parentId) return unsafe('its parent directory was not recorded');
    if (!localParent.ok || !localParent.isDirectory || !localParent.path) {
      // For a baseline-only drop whose folder was removed mid-run, confirm no remote/escaping link
      // sits along the remaining path instead of aborting the whole sync.
      if (orphan.pruneAction === 'drop-baseline' && (localParent.reason === 'not-found' || localParent.reason === 'broken-symlink')) {
        const canonicalParent = orphan.relPath ? path.dirname(path.join(orphan.projectRealRoot, orphan.relPath)) : null;
        const canonicalRes = canonicalParent ? resolveLocalPathSafe(canonicalParent, { rejectProtectedAuth: false }) : null;
        const safeStill = orphan.relPath
          ? assertSafeProjectPath(orphan.projectRealRoot, orphan.relPath, { allowLeafSymlinkInsideRoot: false }).ok
          : true;
        if (safeStill && (localParent.reason === 'not-found' || canonicalRes?.reason === 'not-found')) {
          return { ok: true, code: null, error: null };
        }
      }
      return unsafe('its parent directory is no longer a local directory');
    }
    const real = realpathSafe(localParent.path);
    if (!real || normalizeBaselineKey(real) !== normalizeBaselineKey(orphan.parentReal)) {
      return unsafe('its parent directory changed after the sync plan was computed');
    }
    if (!isPathInsideDir(real, orphan.projectRealRoot)) {
      return unsafe('its parent directory is outside the project');
    }
    const st = statSafe(real);
    if (!st || st.dev !== orphan.parentId.dev || st.ino !== orphan.parentId.ino) {
      return unsafe('its parent directory changed after the sync plan was computed');
    }
    return { ok: true, code: null, error: null };
  }

  if (!orphan.ancestorPath || !orphan.ancestorReal || !orphan.ancestorId) {
    return unsafe('its parent directory was not recorded');
  }
  const localAnc = resolveLocalPathSafe(orphan.ancestorPath, { rejectProtectedAuth: false });
  if (!localAnc.ok || !localAnc.isDirectory || !localAnc.path) {
    return unsafe('its parent directory is no longer a local directory');
  }
  const ancReal = realpathSafe(localAnc.path);
  if (!ancReal || normalizeBaselineKey(ancReal) !== normalizeBaselineKey(orphan.ancestorReal)) {
    return unsafe('its parent directory changed after the sync plan was computed');
  }
  if (!isPathInsideDir(ancReal, orphan.projectRealRoot)) {
    return unsafe('its parent directory is outside the project');
  }
  const ancSt = statSafe(ancReal);
  if (!ancSt || ancSt.dev !== orphan.ancestorId.dev || ancSt.ino !== orphan.ancestorId.ino) {
    return unsafe('its parent directory changed after the sync plan was computed');
  }
  if (orphan.relPath) {
    const safeCheck = assertSafeProjectPath(orphan.projectRealRoot, orphan.relPath, { allowLeafSymlinkInsideRoot: false });
    if (!safeCheck.ok) {
      return unsafe(safeCheck.error || 'its parent directory changed after the sync plan was computed');
    }
  }
  if (localParent.ok) {
    const real = localParent.path ? realpathSafe(localParent.path) : null;
    if (!localParent.isDirectory || !real || !isPathInsideDir(real, orphan.projectRealRoot)) {
      return unsafe('its parent directory changed after the sync plan was computed');
    }
  } else if (localParent.reason !== 'not-found' && localParent.reason !== 'broken-symlink') {
    return unsafe('its parent directory is no longer a local directory');
  } else if (localParent.reason === 'broken-symlink') {
    // A symlinked root prefix (e.g. /tmp -> /private/tmp) yields broken-symlink for a missing subdir;
    // recheck from the real project root so genuine broken symlinks inside the project are still refused.
    const canonicalParent = orphan.relPath ? path.dirname(path.join(orphan.projectRealRoot, orphan.relPath)) : null;
    const canonicalRes = canonicalParent ? resolveLocalPathSafe(canonicalParent, { rejectProtectedAuth: false }) : null;
    if (!canonicalRes || canonicalRes.reason !== 'not-found') {
      return unsafe('its parent directory changed after the sync plan was computed');
    }
  }
  return { ok: true, code: null, error: null };
}

/**
 * True when the parent of `absPath` resolves to a local directory by readlink alone: a parent
 * junction that now leads to an SMB/WSL share is refused before realpath or stat can contact it.
 *
 * @param {string} absPath
 */
export function hasLocalParentDir(absPath) {
  const res = resolveLocalPathSafe(path.dirname(absPath), { rejectProtectedAuth: false });
  return res.ok && res.isDirectory;
}

function statSafe(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/**
 * Open `p` without following a leaf symlink and without blocking on a FIFO, then hash it from the fd.
 * Returns `null` for a non-regular file or one over the sync size limit.
 *
 * @param {string} p
 * @returns {{ st: { dev: number, ino: number }, hash: string } | null}
 */
function hashRegularFileNoFollow(p) {
  const flags =
    fs.constants.O_RDONLY |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
    (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);
  const fd = fs.openSync(p, flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_SYNC_FILE_BYTES) return null;
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = fs.readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { st, hash: sha256Hex(off === buf.length ? buf : buf.subarray(0, off)) };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Put a quarantined file back at `target` without overwriting anything created there meanwhile.
 * Returns `null` when restored, or the quarantine path that still holds the file.
 */
function restoreQuarantined(quarantine, target) {
  try {
    // Fails with EEXIST instead of replacing a new file. Without hard-link support the file stays in
    // quarantine: a check-then-rename could still replace a file created in between.
    fs.linkSync(quarantine, target);
  } catch {
    return quarantine;
  }
  try {
    fs.unlinkSync(quarantine);
  } catch {
    return quarantine; // both names remain; report the extra one
  }
  return null;
}

/**
 * Delete one pruned target under the sync commit lock. Node has no `unlinkat()`, so the delete is
 * bound to the checked file by identity instead of by path:
 * 1. the parent must still be the directory recorded at plan time (realpath + dev/ino, inside the
 *    real project root);
 * 2. the file is opened without following a leaf symlink (non-blocking, at most `MAX_SYNC_FILE_BYTES`),
 *    and its hash and dev/ino come from that fd;
 * 3. it is renamed to a random quarantine name in the same directory, which never destroys data;
 * 4. the quarantined entry must have the same dev/ino, the recorded parent, and still the expected
 *    hash (an editor may have saved into it before the rename), or it is put back without
 *    overwriting a file created at the original path meanwhile;
 * 5. only then is the quarantine name unlinked. Any file left in quarantine is named in the error.
 *
 * Limit: step 5 unlinks by path. A process that can write the parent directory and replaces the
 * quarantine entry between the step-4 check and the unlink makes this delete the replacement, and the
 * backup holds the checked file, not the replacement. The checks stop editors and concurrent syncs,
 * not a deliberate race inside the project directory.
 *
 * @param {{ absPath: string, expectedHash: string | null, parentReal?: string | null, parentId?: { dev: number, ino: number } | null, projectRealRoot?: string | null }} orphan
 * @returns {{ ok: boolean, code: string | null, error: string | null, quarantinePath?: string | null }}
 * @feature config-writes
 * @boundary Deletes a pruned rules target only after a hash and identity recheck; the final unlink is by path, so a same-directory writer racing it can still swap the file.
 */
export function deleteOrphanedRulesTarget(orphan) {
  const unsafe = (why) => ({ ok: false, code: 'UNSAFE_PATH', error: `Refusing to delete ${orphan.absPath}: ${why}` });
  const changed = (why) => ({ ok: false, code: 'CONCURRENT_MODIFICATION', error: `Refusing to delete ${orphan.absPath}: ${why}` });
  if (!orphan.parentReal || !orphan.parentId || !orphan.projectRealRoot) return unsafe('its parent directory was not recorded');
  if (!orphan.expectedHash) return unsafe('no content hash was recorded');
  const parentOk = () => {
    const real = realpathSafe(path.dirname(orphan.absPath));
    if (!real || normalizeBaselineKey(real) !== normalizeBaselineKey(/** @type {string} */ (orphan.parentReal))) return false;
    // On Windows, check the parent with the local-only resolver before calling statSafe.
    // This prevents contacting remote shares if a junction redirects to an SMB path.
    const localCheck = resolveLocalPathSafe(real, { rejectProtectedAuth: false });
    if (!localCheck.ok) return false; // Parent is on a remote/UNC/WSL path
    const st = statSafe(real);
    return Boolean(st && orphan.parentId && st.dev === orphan.parentId.dev && st.ino === orphan.parentId.ino);
  };
  if (!hasLocalParentDir(orphan.absPath)) return unsafe('its parent directory is no longer a local directory');
  if (!parentOk()) return unsafe('its parent directory changed after the sync plan was computed');
  if (!isPathInsideDir(orphan.parentReal, orphan.projectRealRoot)) return unsafe('its parent directory is outside the project');

  const target = path.join(orphan.parentReal, path.basename(orphan.absPath));
  const quarantine = path.join(orphan.parentReal, `.hm-prune-${crypto.randomBytes(8).toString('hex')}.tmp`);
  let moved = false;
  /** Put the file back; name the quarantine path in `res` if it could not be restored. */
  const rollback = (res) => {
    const kept = restoreQuarantined(quarantine, target);
    return kept ? { ...res, error: `${res.error} The file was kept at ${kept}.`, quarantinePath: kept } : res;
  };
  try {
    const pre = fs.lstatSync(target);
    if (pre.isSymbolicLink() || !pre.isFile()) return unsafe('it is not a regular file');
    const first = hashRegularFileNoFollow(target);
    if (!first) return unsafe(`it is not a regular file of at most ${MAX_SYNC_FILE_BYTES} bytes`);
    if (first.st.dev !== pre.dev || first.st.ino !== pre.ino) return changed('it changed while it was opened');
    if (first.hash !== orphan.expectedHash) return changed('it was modified on disk after the sync plan was computed');
    fs.renameSync(target, quarantine);
    moved = true;
    const movedLst = fs.lstatSync(quarantine);
    if (movedLst.isSymbolicLink() || movedLst.dev !== first.st.dev || movedLst.ino !== first.st.ino || !parentOk()) {
      return rollback(unsafe('its parent directory changed while it was being removed.'));
    }
    // An editor can save into the same inode between the first hash and the rename.
    const second = hashRegularFileNoFollow(quarantine);
    if (!second || second.hash !== orphan.expectedHash) {
      return rollback(changed('it was modified while it was being removed.'));
    }
    try {
      fs.unlinkSync(quarantine);
    } catch (err) {
      return {
        ok: false,
        code: err?.code || 'EIO',
        error: `Failed to delete ${orphan.absPath}: ${err?.message || String(err)}. The file was kept at ${quarantine}.`,
        quarantinePath: quarantine,
      };
    }
    return { ok: true, code: null, error: null, quarantinePath: null };
  } catch (err) {
    /** @type {{ ok: boolean, code: string | null, error: string | null, quarantinePath?: string | null }} */
    let res;
    if (err?.code === 'ENOENT') res = changed('it disappeared after the sync plan was computed.');
    else if (err?.code === 'ELOOP') res = unsafe('it is a symlink.');
    else res = { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
    return moved ? rollback(res) : res;
  }
}

/** Strip hashes the CLI does not need from orphan records for JSON/CLI summaries. */
export function summarizeOrphans(orphans) {
  return orphans.map((o) => ({
    targetId: o.targetId,
    label: o.label,
    relPath: o.relPath,
    absPath: o.absPath,
    status: 'orphan',
    reason: o.reason,
    pruneAction: o.pruneAction,
    appliedAction: o.appliedAction,
    error: o.error || null,
  }));
}

/**
 * Inspect every baseline-managed rules target in `projectRoot` for Doctor (#634): `drift` (edited
 * since the last sync), `missing` (deleted since the last sync), or `stale` (unchanged, but the
 * canonical source changed so the next sync would rewrite it). Read-only; never throws.
 *
 * @param {{
 *   projectRoot: string,
 *   knownTargets: ReadonlyArray<{ id: string, label: string, relPath: string, format: string }>,
 *   render: (targetDef: any, body: string, sourceRelPosix: string) => string,
 *   baselinesPath?: string,
 *   configDir?: string,
 * }} params
 * @returns {Array<{ targetId: string, label: string, relPath: string, absPath: string, sourceRelPath: string | null, state: 'drift' | 'missing' | 'stale' }>}
 */
export function inspectManagedRulesDrift({ projectRoot, knownTargets, render, baselinesPath, configDir }) {
  if (typeof projectRoot !== 'string' || !projectRoot.trim()) return [];
  const store = loadSyncBaselines({ baselinesPath, configDir });
  if (!store.ok) return [];
  const root = path.resolve(projectRoot);
  const out = [];
  for (const t of uniqueTargetPaths(knownTargets)) {
    const safe = assertSafeProjectPath(root, t.relPath, { allowLeafSymlinkInsideRoot: false });
    if (!safe.ok || !safe.absPath) continue;
    const entry = getBaselineEntry(store, safe.absPath);
    if (!entry || entry.kind !== 'rules') continue;
    const owner = knownTargets.find((k) => k.id === entry.targetId) || knownTargets.find((k) => k.id === t.targetIds[0]);
    if (!owner) continue;
    const sourceRel = entry.sourcePath ? path.relative(root, entry.sourcePath) : '';
    const insideRoot = sourceRel && sourceRel !== '..' && !sourceRel.startsWith(`..${path.sep}`) && !path.isAbsolute(sourceRel);
    const sourceRelPosix = insideRoot ? sourceRel.split(path.sep).join('/') : null;
    const rec = { targetId: owner.id, label: owner.label, relPath: t.relPath, absPath: safe.absPath, sourceRelPath: sourceRelPosix };
    const read = readFileUtf8Safe(safe.absPath, { allowSymlink: false });
    if (!read.ok) continue;
    if (!read.exists) {
      out.push({ ...rec, state: 'missing' });
      continue;
    }
    // The desired content comes from the recorded source, read with the same containment and
    // no-symlink checks sync uses; a source that fails them gives no desired content.
    /** @type {string | null} */
    let desiredHash = null;
    if (sourceRelPosix) {
      const safeSrc = assertSafeProjectPath(root, sourceRelPosix, { allowLeafSymlinkInsideRoot: false });
      const src = safeSrc.ok && safeSrc.absPath ? readFileUtf8Safe(safeSrc.absPath, { allowSymlink: false }) : null;
      if (src && src.ok && src.exists && src.content !== null) desiredHash = sha256Hex(render(owner, src.content, sourceRelPosix));
    }
    if (read.sha256 !== entry.sha256) {
      // A copy that already matches the rendered source is not a conflict: sync records it as unchanged.
      if (desiredHash === null || read.sha256 !== desiredHash) out.push({ ...rec, state: 'drift' });
      continue;
    }
    if (desiredHash !== null && desiredHash !== entry.sha256) out.push({ ...rec, state: 'stale' });
  }
  return out;
}

/** Scanner harness ids that decide which rules targets are installed. */
export const RULES_TARGET_SCAN_IDS = Object.freeze([
  ...new Set(Object.values(RULES_TARGET_HARNESS_MAP).flatMap((spec) => spec.harnessIds)),
]);

/**
 * Installed rules sync target ids for `hm rules sync` without `--targets`/`--all` (#634). Uses the
 * cache-only fast host scan (no `--version` probes) for the rules harnesses, plus home config markers.
 * A failed scan falls back to the home markers alone and sets `scanFailed`: the result can then miss
 * an installed CLI, so callers must not prune on it.
 *
 * @param {{ signal?: AbortSignal | null, homeDir?: string, env?: Record<string, string | undefined>, scan?: (o: any) => Promise<any>, config?: any, exists?: (p: string) => boolean | null }} [opts]
 * @returns {Promise<{ targetIds: string[], scanFailed: boolean }>}
 */
export async function scanInstalledRulesTargetIds(opts = {}) {
  /** @type {string[]} */
  let ids = [];
  let scanFailed = false;
  try {
    const scan = opts.scan || (await import('../scanner.js')).scanHostHarnessesFast;
    const config = opts.config || (await import('../config.js')).loadConfigReadOnly();
    const res = await scan({
      signal: opts.signal || undefined,
      config,
      onlyIds: [...RULES_TARGET_SCAN_IDS],
      useCachedInstalledOnly: true,
      skipCacheWrite: true,
    });
    ids = (Array.isArray(res?.harnesses) ? res.harnesses : []).filter((h) => h?.installed).map((h) => String(h.id));
  } catch (err) {
    if (opts.signal?.aborted) throw err;
    scanFailed = true;
  }
  const state = detectInstalledRulesTargetState({
    installedHarnessIds: ids,
    homeDir: opts.homeDir,
    env: opts.env,
    exists: opts.exists,
  });
  return { targetIds: state.targetIds, scanFailed: scanFailed || state.uncertain };
}

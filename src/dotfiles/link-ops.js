import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  writeFileAtomic,
  isPathInsideDir,
  lstatSafe,
  isMissingPathError,
  rethrowUnlessMissing,
} from '../fs-safe.js';
import {
  MAX_BACKUP_COVERAGE_ENTRIES,
  SOURCE_CHANGED_ERROR,
  SYMLINK_FALLBACK_CODES,
} from './constants.js';
import {
  createPreMutationBackup,
  createVerifiedSymlinkExclusive,
} from './deps.js';
import {
  classifyTargetProtection,
  exactPathKey,
  isPhysicallyInsideDir,
  isWithinHostRoots,
  physicalPathsOverlap,
  portableCopyMode,
} from './paths.js';
import {
  fingerprintTarget,
  inspectAndHashDirectory,
  readSafeTextFile,
  walkSafeDirectory,
} from './fs-inspect.js';

/** @typedef {import('./constants.js').DotfileEntryKind} DotfileEntryKind */
/** @typedef {import('./constants.js').DotfileEnv} DotfileEnv */
/** @typedef {import('./constants.js').DotfileLinkMethod} DotfileLinkMethod */

/**
 * Copy a validated file tree (directory) into `targetDir` atomically-per-file without following symlinks.
 *
 * @param {string} srcDir
 * @param {string} dstDir
 * @param {DotfileEnv} env
 * @returns {{ ok: boolean, fileCount: number, error?: string, conflict?: boolean }}
 * @feature config-writes
 * @boundary Creates directories and atomically writes each file of a validated tree into the target without following symlinks.
 */
function copyDirectorySafe(srcDir, dstDir, env) {
  const stageIndex = new Map();
  const walked = walkSafeDirectory(srcDir, { fsOps: env.fsOps, platform: env.platform });
  if (walked.excluded.length > 0) {
    const first = walked.excluded[0];
    return {
      ok: false,
      fileCount: 0,
      error: `Refused directory copy with an incomplete inventory: ${first.path} (${first.reason})`,
    };
  }
  try {
    env.fsOps.mkdirSync(dstDir, { recursive: true });
    for (const f of walked.files) {
      const read = readSafeTextFile(f.absPath, { fsOps: env.fsOps, allowSymlink: false });
      if (read.ok === false) {
        return { ok: false, fileCount: 0, error: `Refused unsafe file in directory copy: ${f.relPath} (${read.reason})` };
      }
      const destFile = path.join(dstDir, ...f.relPath.split('/'));
      if (!isPhysicallyInsideDir(destFile, dstDir, env)) {
        return { ok: false, fileCount: 0, error: `Refused directory copy outside its target: ${f.relPath}` };
      }
      writeFileAtomic(destFile, read.buffer, {
        mode: portableCopyMode(read.mode, env),
        tmpPrefix: '.dotfiles-copy',
        stageIndex,
        expectedHash: null,
        fsOps: env.fsOps,
        platform: env.platform,
      });
    }
    return { ok: true, fileCount: walked.files.length };
  } catch (err) {
    return { ok: false, fileCount: 0, error: err?.message || String(err), conflict: err?.code === 'ECONFLICT' };
  }
}

/**
 * Remove an existing file, symlink, junction, or directory at `targetPath` safely before re-linking.
 *
 * @param {string} targetPath
 * @param {DotfileEnv} env
 * @feature config-writes
 * @boundary Deletes an existing file, symlink, junction, or directory at a link target before re-linking.
 */
export function removeExistingTarget(targetPath, env) {
  let lst;
  try {
    lst = env.fsOps.lstatSync(targetPath);
  } catch (err) {
    // #557: only a missing path means "nothing to remove"; EIO/EACCES must reach the caller.
    rethrowUnlessMissing(err);
    return;
  }
  if (lst.isSymbolicLink() || lst.isFile()) {
    env.fsOps.unlinkSync(targetPath);
  } else if (lst.isDirectory()) {
    env.fsOps.rmSync(targetPath, { recursive: true, force: true });
  } else {
    env.fsOps.unlinkSync(targetPath);
  }
}

/**
 * Create `filePath` exclusively (`wx`): fails with `EEXIST` instead of replacing a file that
 * appeared after planning. A partially written file this call created is removed again.
 *
 * @param {string} filePath
 * @param {Buffer} buffer
 * @param {number} mode
 * @param {typeof fs} fsOps
 * @feature config-writes
 * @boundary Creates a file with the wx flag so it never replaces an existing file, removing it again on a failed write.
 */
function writeFileExclusive(filePath, buffer, mode, fsOps) {
  const fd = fsOps.openSync(filePath, 'wx', mode);
  let createdFileIdVal = null;
  try {
    fsOps.writeFileSync(fd, buffer);
    const st = typeof fsOps.fstatSync === 'function' ? fsOps.fstatSync(fd) : fs.fstatSync(fd);
    createdFileIdVal = [st.dev, st.ino, st.birthtimeMs].join('/');
  } catch (err) {
    try { fsOps.closeSync(fd); } catch { /* best-effort close; write error is rethrown */ }
    try { fsOps.unlinkSync(filePath); } catch { /* best-effort removal of partial file */ }
    throw err;
  }
  fsOps.closeSync(fd);
  return createdFileIdVal;
}

/**
 * Run the link ladder for one entry, creating `destPath` exclusively (`symlinkSync`, `wx` file,
 * non-recursive `mkdir`), so anything that already exists at `destPath` is never overwritten:
 *   1. Native symlink (`symlinkSync`)
 *   2. Windows NTFS directory junction (`symlinkSync(..., 'junction')`) for directories on EPERM/EACCES
 *   3. Hash-tracked managed copy (exclusive file write / safe dir copy) when symlinks are restricted
 *
 * @param {string} destPath
 * @param {{ sourcePath: string, kind: DotfileEntryKind, sha256?: string }} entry `sha256` is the hash recorded
 *   at discovery; a managed copy whose bytes no longer match it is refused.
 * @param {DotfileEnv} env
 * @param {{ preferCopy?: boolean }} opts
 * @returns {{ ok: boolean, method: DotfileLinkMethod | null, fallbackReason?: string | null, error?: string, conflict?: boolean, createdFileId?: string | null, createdLinkIdentity?: { dev: string, ino: string, symlinkTarget: string } | null }}
 * @feature config-writes
 * @boundary Creates a symlink, junction, or exclusive copy at a dotfile target path.
 */
function createLinkAt(destPath, entry, env, opts) {
  let fallbackReason = null;

  if (!opts.preferCopy) {
    // Tier 1: Native symlink (staged and identity-captured before publish so undo receipts bind strictly to hm's link)
    try {
      const { createdLinkIdentity } = createVerifiedSymlinkExclusive(entry.sourcePath, destPath, entry.kind === 'dir' ? 'dir' : 'file', env);
      return { ok: true, method: 'symlink', fallbackReason: null, createdLinkIdentity };
    } catch (symErr) {
      if (!SYMLINK_FALLBACK_CODES.has(symErr?.code || '')) {
        return { ok: false, method: null, error: symErr?.message || String(symErr) };
      }
      fallbackReason = symErr?.code || 'EPERM';
    }

    // Tier 2: Windows NTFS directory junction (requires zero UAC / no Developer Mode)
    if (env.isWin && entry.kind === 'dir') {
      try {
        const { createdLinkIdentity } = createVerifiedSymlinkExclusive(entry.sourcePath, destPath, 'junction', env);
        return { ok: true, method: 'junction', fallbackReason, createdLinkIdentity };
      } catch (juncErr) {
        if (!SYMLINK_FALLBACK_CODES.has(juncErr?.code || '')) {
          return { ok: false, method: null, error: juncErr?.message || String(juncErr) };
        }
        fallbackReason = juncErr?.code || fallbackReason;
      }
    }
  } else {
    fallbackReason = 'prefer-copy';
  }

  // Tier 3: Hash-tracked managed copy
  if (entry.kind === 'file') {
    const read = readSafeTextFile(entry.sourcePath, { fsOps: env.fsOps, allowSymlink: false });
    if (read.ok === false) {
      return { ok: false, method: null, error: `Failed to read source file: ${read.reason}` };
    }
    // The bytes that are copied must be the bytes that passed inspection (secret scan, hash in state).
    if (entry.sha256 && read.sha256 !== entry.sha256) return { ok: false, method: null, error: SOURCE_CHANGED_ERROR };
    try {
      const createdFileId = writeFileExclusive(destPath, read.buffer, portableCopyMode(read.mode, env), env.fsOps);
      return { ok: true, method: 'copy', fallbackReason, createdFileId };
    } catch (copyErr) {
      return { ok: false, method: null, error: copyErr?.message || String(copyErr) };
    }
  }

  try {
    env.fsOps.mkdirSync(destPath);
  } catch (mkErr) {
    return { ok: false, method: null, error: mkErr?.message || String(mkErr) };
  }
  const dirCopy = copyDirectorySafe(entry.sourcePath, destPath, env);
  if (!dirCopy.ok) {
    if (dirCopy.conflict) {
      return { ok: false, method: null, conflict: true, error: `${dirCopy.error}. Partial directory preserved at ${destPath}.` };
    }
    // This call created `destPath` (exclusive `mkdir`): never leave a partial, untracked copy behind.
    return { ok: false, method: null, error: `${dirCopy.error || 'Directory copy failed'}${removeCreatedCopy(destPath, env)}` };
  }
  if (entry.sha256) {
    const copied = inspectAndHashDirectory(destPath, { fsOps: env.fsOps, platform: env.platform, checkSecrets: false, requireComplete: true });
    if (copied.ok === false || copied.sha256 !== entry.sha256) {
      return { ok: false, method: null, error: `${SOURCE_CHANGED_ERROR}${removeCreatedCopy(destPath, env)}` };
    }
  }
  return { ok: true, method: 'copy', fallbackReason };
}

/**
 * Remove a directory copy this call created. `rmSync` with `force` already accepts a missing path,
 * so any error is real and is returned as a suffix for the caller's error message (#557).
 *
 * @param {string} destPath
 * @param {DotfileEnv} env
 * @returns {string} `''` on success, otherwise `'; partial copy left at <path> (<code>)'`.
 * @feature config-writes
 * @boundary Removes a partial directory copy that this link attempt created.
 */
function removeCreatedCopy(destPath, env) {
  try {
    env.fsOps.rmSync(destPath, { recursive: true, force: true });
    return '';
  } catch (err) {
    if (isMissingPathError(err)) return '';
    return `; partial copy left at ${destPath} (${err?.code || err?.message || String(err)})`;
  }
}

/**
 * Move a set-aside original back to `targetPath` without overwriting anything that appeared there.
 *
 * @param {string} asidePath
 * @param {string} targetPath
 * @param {DotfileEnv} env
 * @returns {boolean} `false` when `targetPath` is occupied or the move failed (the original stays at `asidePath`).
 * @feature config-writes
 * @boundary Moves a set-aside original back to its target path without overwriting a newer file.
 */
export function restoreAside(asidePath, targetPath, env) {
  const fsOps = env.fsOps;
  try {
    const lst = fsOps.lstatSync(asidePath);
    // Every branch creates `targetPath` with an exclusive operation, so a file saved there
    // meanwhile is never overwritten; the original then stays at `asidePath`.
    if (lst.isFile()) {
      try {
        fsOps.linkSync(asidePath, targetPath); // EEXIST when something is there
      } catch (err) {
        if (err?.code === 'EEXIST') return false;
        // Filesystems without hard links: exclusive copy.
        fsOps.copyFileSync(asidePath, targetPath, fsOps.constants.COPYFILE_EXCL);
      }
      fsOps.unlinkSync(asidePath);
      return true;
    }
    if (lst.isSymbolicLink()) {
      const linkText = fsOps.readlinkSync(asidePath);
      if (env.isWin) {
        let isDir = false;
        try {
          isDir = fsOps.statSync(asidePath).isDirectory();
        } catch (err) {
          // A dangling link (ENOENT) is restored as a file link. Any other error aborts the restore,
          // and the original stays at `asidePath` (caught below).
          rethrowUnlessMissing(err);
        }
        fsOps.symlinkSync(linkText, targetPath, isDir ? 'junction' : 'file');
      } else {
        fsOps.symlinkSync(linkText, targetPath); // EEXIST when something is there
      }
      removeExistingTarget(asidePath, env);
      return true;
    }
    if (lst.isDirectory()) {
      // POSIX `rename` replaces only an EMPTY directory; this call creates that directory exclusively.
      // Windows `rename` of a directory already fails when the destination exists.
      if (!env.isWin) fsOps.mkdirSync(targetPath);
      try {
        fsOps.renameSync(asidePath, targetPath);
      } catch {
        if (!env.isWin) {
          try {
            fsOps.rmdirSync(targetPath);
          } catch {
            // Best-effort removal of the empty directory this call created; the original stays at
            // `asidePath` and the caller reports that path.
          }
        }
        return false;
      }
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Install a staged replacement at `targetPath` only while nothing is there, so a file saved by
 * another program after the original was moved aside is never overwritten. Links are created in
 * place (`symlinkSync` is exclusive), a file copy is hard-linked (exclusive), and a directory copy
 * is renamed over an empty directory this call created exclusively.
 *
 * @param {string} stagePath
 * @param {{ sourcePath: string, targetPath: string, kind: DotfileEntryKind }} entry
 * @param {DotfileLinkMethod} method
 * @param {DotfileEnv} env
 * @feature config-writes
 * @boundary Moves a staged replacement into a target path only while that path is empty.
 */
function publishStagedExclusive(stagePath, entry, method, env) {
  const fsOps = env.fsOps;
  if (method !== 'copy') {
    if (env.isWin) {
      fsOps.symlinkSync(entry.sourcePath, entry.targetPath, method === 'junction' ? 'junction' : entry.kind === 'dir' ? 'dir' : 'file');
    } else {
      fsOps.symlinkSync(entry.sourcePath, entry.targetPath);
    }
    removeExistingTarget(stagePath, env);
    return;
  }
  if (entry.kind === 'file') {
    try {
      fsOps.linkSync(stagePath, entry.targetPath);
    } catch (err) {
      // Filesystems without hard links: exclusive copy of the staged bytes.
      if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EMLINK', 'EXDEV'].includes(err?.code || '')) throw err;
      writeFileExclusive(entry.targetPath, fsOps.readFileSync(stagePath), fsOps.statSync(stagePath).mode & 0o777, fsOps);
    }
    fsOps.unlinkSync(stagePath);
    return;
  }
  // Windows `rename` of a directory already fails when the destination exists.
  if (!env.isWin) fsOps.mkdirSync(entry.targetPath);
  try {
    fsOps.renameSync(stagePath, entry.targetPath);
  } catch (err) {
    if (!env.isWin) {
      try {
        fsOps.rmdirSync(entry.targetPath);
      } catch {
        // Best-effort removal of the empty directory this call created; the rename error is rethrown.
      }
    }
    throw err;
  }
}

/**
 * Link one allowlisted entry to its host target through the ladder of `createLinkAt`.
 *
 * A missing target is created in place, exclusively, so a file that appears at a planned-missing
 * target is never deleted or overwritten. An existing target is replaced without a window in which
 * the original is gone and the replacement is not complete:
 *   1. stage the full replacement (link, file or directory copy) at a sibling temp path;
 *   2. move the original to a sibling backup path;
 *   3. install the staged replacement only while the target is still absent (never over a file that
 *      another program saved meanwhile), and move the original back when that fails;
 *   4. remove the sibling backup only after the swap succeeded.
 *
 * @param {{
 *   sourcePath: string,
 *   targetPath: string,
 *   kind: DotfileEntryKind,
 *   sha256: string,
 * }} entry
 * @param {DotfileEnv} env
 * @param {{ preferCopy?: boolean, expected?: string | null }} [opts] `expected` is the
 *   `fingerprintTarget` value recorded before the backup; a target that no longer matches it is refused.
 * @returns {{ ok: boolean, method: DotfileLinkMethod | null, fallbackReason?: string | null, error?: string, warning?: string, createdFileId?: string | null, createdLinkIdentity?: { dev: string, ino: string, symlinkTarget: string } | null }}
 * @feature config-writes
 * @boundary Creates parent directories and replaces an allowlisted host target with a link or copy, setting the original aside first.
 */
export function applyCrossPlatformLink(entry, env, opts = {}) {
  // Checked BEFORE any mkdir/replace/remove: physical containment in the host roots, no protected
  // physical parent or destination, and no equal/nested physical source and target (replacing the
  // target would destroy the source).
  if (!isWithinHostRoots(entry.targetPath, env)) {
    return { ok: false, method: null, error: 'Refused target whose physical location is outside the allowed host roots.' };
  }
  const protection = classifyTargetProtection(entry.targetPath, env);
  if (protection) {
    return {
      ok: false,
      method: null,
      error: `Refused target whose physical parent directory or destination is a protected path (${protection}).`,
    };
  }
  if (physicalPathsOverlap(entry.sourcePath, entry.targetPath, env)) {
    return { ok: false, method: null, error: 'Refused link whose source and target are the same or nested physical paths.' };
  }
  const parentDir = path.dirname(entry.targetPath);
  try {
    env.fsOps.mkdirSync(parentDir, { recursive: true });
  } catch (err) {
    return { ok: false, method: null, error: err?.message || String(err) };
  }

  const changedError = {
    ok: false,
    method: null,
    error: 'Refused to replace a target that changed after the pre-mutation backup was collected; run the command again.',
  };
  const current = fingerprintTarget(entry.targetPath, env);
  if (opts.expected !== undefined && (current === null || current !== opts.expected)) return changedError;
  if (current === 'missing') return createLinkAt(entry.targetPath, entry, env, opts);
  if (current === null) {
    return { ok: false, method: null, error: 'Refused to replace a target that cannot be inspected.' };
  }

  const suffix = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const base = path.basename(entry.targetPath).slice(0, 100);
  const stagePath = path.join(parentDir, `.${base}.hm-stage-${suffix}`);
  const origPath = path.join(parentDir, `.${base}.hm-orig-${suffix}`);
  const discardStage = () => {
    try {
      removeExistingTarget(stagePath, env);
    } catch {
      // Best-effort removal of this call's own hidden stage entry on a path that already failed.
    }
  };

  const staged = createLinkAt(stagePath, entry, env, opts);
  if (!staged.ok) {
    if (!staged.conflict) discardStage();
    return staged;
  }
  // Staging a directory takes time: the original must still be the one that was backed up.
  if (fingerprintTarget(entry.targetPath, env) !== current) {
    discardStage();
    return changedError;
  }
  try {
    env.fsOps.renameSync(entry.targetPath, origPath);
  } catch (err) {
    discardStage();
    return { ok: false, method: null, error: `Failed to replace existing target: ${err?.message || String(err)}` };
  }
  // The displaced original is the object that is about to be discarded: it must still be the one
  // that was backed up. A save that landed after the last check and before the rename is in
  // `origPath` now; put it back instead of publishing the replacement over it.
  if (fingerprintTarget(origPath, env) !== current) {
    const restored = restoreAside(origPath, entry.targetPath, env);
    discardStage();
    return restored
      ? changedError
      : { ...changedError, error: `${changedError.error} The changed target is preserved at ${origPath}.` };
  }
  try {
    publishStagedExclusive(stagePath, entry, /** @type {DotfileLinkMethod} */ (staged.method), env);
  } catch (err) {
    // An occupied target (a concurrent save) is left as it is; both files are preserved.
    const restored = restoreAside(origPath, entry.targetPath, env);
    discardStage();
    return {
      ok: false,
      method: null,
      error: `Failed to replace existing target: ${err?.message || String(err)}. ${
        restored ? 'The original target was restored.' : `The original target is preserved at ${origPath}.`
      }`,
    };
  }
  try {
    removeExistingTarget(origPath, env);
  } catch (err) {
    // The link is in place; an original that cannot be removed is reported, never hidden (#557).
    if (!isMissingPathError(err)) {
      return {
        ...staged,
        warning: `The replaced original could not be removed and is kept at ${origPath} (${err?.code || err?.message || String(err)}).`,
      };
    }
  }
  return staged;
}

/**
 * Collect existing host file/symlink target paths that will be mutated so `createPreMutationBackup`
 * can capture a mandatory recovery snapshot before any mutation occurs.
 *
 * @param {Array<{ targetPath: string, kind: DotfileEntryKind }>} entriesToMutate
 * @param {DotfileEnv} env
 * @returns {string[]}
 */
export function collectExistingBackupTargets(entriesToMutate, env) {
  const targets = [];
  const seen = new Set();
  for (const item of entriesToMutate) {
    const lst = lstatSafe(item.targetPath, env.fsOps);
    if (!lst) continue;
    // Exact key: `normalizeFsPath` trims, which merges `note.md` and `note.md ` on POSIX.
    const key = exactPathKey(item.targetPath, env);
    if (!seen.has(key)) {
      seen.add(key);
      targets.push(item.targetPath);
    }
  }
  return targets;
}

/**
 * Run mandatory pre-mutation backup via `src/backup.js` when existing targets are about to be mutated
 * or when `dotfiles-link` will create new targets needing creation receipts (#645).
 *
 * @param {string} actionName
 * @param {string[]} existingTargets
 * @param {DotfileEnv} env
 * @param {{
 *   sourceDir?: string | null,
 *   previousSourceDirs?: string[],
 *   backupFn?: Function,
 *   absentTargets?: Array<{ path: string, sourcePath: string, kind: DotfileEntryKind, expectedSha256?: string }>,
 *   managedLinkTargets?: Array<{ path: string, kind: DotfileEntryKind }>,
 *   unmanagedTargets?: Array<{ path: string, kind: DotfileEntryKind }>,
 * }} [extra]
 *   `previousSourceDirs`: source roots that existing hm-managed links still point into (a switch of repository).
 * @returns {{ ok: boolean, snapshotId: string | null, skipped?: boolean, error?: string }}
 */
export function runMandatoryPreMutationBackup(actionName, existingTargets, env, extra = {}) {
  const absentTargets = Array.isArray(extra.absentTargets) ? extra.absentTargets : [];
  const hasExisting = Array.isArray(existingTargets) && existingTargets.length > 0;
  if (!hasExisting && absentTargets.length === 0) return { ok: true, snapshotId: null, skipped: true };
  const backupFn = typeof extra.backupFn === 'function' ? extra.backupFn : createPreMutationBackup;
  const extraAllowedRoots = [...new Set([extra.sourceDir, ...(extra.previousSourceDirs || [])].filter(Boolean))];
  const allTargets = [...(hasExisting ? existingTargets : [])];
  const seenKeys = new Set(allTargets.map((p) => exactPathKey(p, env)));
  for (const a of absentTargets) {
    const key = exactPathKey(a.path, env);
    if (!seenKeys.has(key)) { seenKeys.add(key); allTargets.push(a.path); }
  }
  const res = backupFn(actionName, allTargets, {
    homeDir: env.homeDir, configDir: env.configDir, backupDir: env.backupDir,
    xdgConfigHome: env.xdgConfigHome, appData: env.appData, localAppData: env.localAppData,
    ...(env.codexHome ? { codexHome: env.codexHome } : {}),
    ...(env.oneDriveDir ? { oneDriveDir: env.oneDriveDir } : {}),
    ...(env.documentsDir ? { documentsDir: env.documentsDir } : {}),
    extraAllowedRoots,
    ...(absentTargets.length > 0 ? { expectedDotfilesCreations: absentTargets } : {}),
    ...(extra.managedLinkTargets?.length > 0 ? { managedLinkTargets: extra.managedLinkTargets } : {}),
    ...(extra.unmanagedTargets?.length > 0 ? { unmanagedDotfilesTargets: extra.unmanagedTargets } : {}),
  });
  if (!res || !res.ok) return { ok: false, snapshotId: null, error: res?.error || 'Pre-mutation backup failed' };
  const coverage = verifyBackupCoverage(res, hasExisting ? existingTargets : [], env);
  if (coverage.ok === false) return { ok: false, snapshotId: null, error: coverage.error };
  if (absentTargets.length > 0 && Array.isArray(res.snapshot?.entries)) {
    const receiptKeys = new Set(
      res.snapshot.entries
        .filter((e) => e?.kind === 'absent' && e.receiptKind === 'dotfiles-link' && typeof e.path === 'string')
        .map((e) => exactPathKey(e.path, env))
    );
    const missingReceipt = absentTargets.find((a) => !receiptKeys.has(exactPathKey(a.path, env)));
    if (missingReceipt) {
      return { ok: false, snapshotId: null, error: `Pre-mutation backup omitted pending creation receipt for "${missingReceipt.path}"` };
    }
  }
  return { ok: true, snapshotId: res.snapshot?.id || res.snapshotId || null };
}

/**
 * List every path the snapshot must contain before the targets may be mutated: each file/symlink
 * target itself and every file/symlink below a directory target (unfiltered, complete walk).
 *
 * @param {string[]} existingTargets
 * @param {DotfileEnv} env
 * @returns {{ ok: true, paths: string[] } | { ok: false, error: string }}
 */
function listRequiredBackupPaths(existingTargets, env) {
  const paths = [];
  const stack = [...existingTargets];
  let visited = 0;
  while (stack.length > 0) {
    const cur = stack.pop();
    visited += 1;
    if (visited > MAX_BACKUP_COVERAGE_ENTRIES) {
      return { ok: false, error: `too many entries to verify backup coverage (> ${MAX_BACKUP_COVERAGE_ENTRIES})` };
    }
    const lst = lstatSafe(cur, env.fsOps);
    if (!lst) continue;
    if (lst.isDirectory() && !lst.isSymbolicLink()) {
      let names;
      try {
        names = env.fsOps.readdirSync(cur);
      } catch (err) {
        return { ok: false, error: `cannot read ${cur}: ${err?.code || err?.message || 'read-error'}` };
      }
      for (const name of names) stack.push(path.join(cur, name));
    } else {
      paths.push(cur);
    }
  }
  return { ok: true, paths };
}

/**
 * Verify the snapshot covers EVERY file that is about to be replaced or removed (including the
 * children of replaced directories). Any target or child that is missing from the manifest, or
 * listed in `snapshot.skipped`, fails the backup so the caller aborts before mutation.
 *
 * @param {any} backupResult
 * @param {string[]} existingTargets
 * @param {DotfileEnv} env
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
function verifyBackupCoverage(backupResult, existingTargets, env) {
  const snapshot = backupResult?.snapshot;
  if (!snapshot || !Array.isArray(snapshot.entries)) {
    return { ok: false, error: 'Pre-mutation backup returned no snapshot manifest to verify coverage.' };
  }
  const required = listRequiredBackupPaths(existingTargets, env);
  if (required.ok === false) {
    return { ok: false, error: `Pre-mutation backup coverage could not be verified: ${required.error}` };
  }
  const skippedLists = [snapshot.skipped, backupResult.skipped].filter(Array.isArray).flat();
  const skippedHit = skippedLists.find(
    (sk) =>
      sk &&
      typeof sk.path === 'string' &&
      existingTargets.some((t) => isPathInsideDir(path.resolve(sk.path), path.resolve(t), env.platform))
  );
  if (skippedHit) {
    return {
      ok: false,
      error: `Pre-mutation backup skipped a file that would be replaced: ${skippedHit.path} (${skippedHit.reason || 'skipped'})`,
    };
  }
  const captured = new Set(
    snapshot.entries.filter((e) => e && typeof e.path === 'string').map((e) => exactPathKey(e.path, env))
  );
  const missing = required.paths.filter((p) => !captured.has(exactPathKey(p, env)));
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Pre-mutation backup did not capture ${missing.length} file(s) that would be replaced, e.g. ${missing[0]}`,
    };
  }
  return { ok: true };
}

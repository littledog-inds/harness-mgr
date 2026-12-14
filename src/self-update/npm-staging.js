import fs from 'node:fs';
import path from 'node:path';
import { isMissingPathError } from '../fs-safe.js';
import { CONTROL_CHAR_RE, strictSameRealPath } from './constants.js';
import { guardFsAgainstForeignUnc, sameFileIdentity } from './unc-guard.js';
import { inspectCollidingHmLauncher } from './npm-collision.js';

function restoreStagedSymlink(stagedPath, originalPath, fsOps, dropStaged, restoredResult) {
  let linkTarget;
  try {
    linkTarget = fsOps.readlinkSync(stagedPath);
  } catch (err) {
    return {
      restored: false,
      skippedExisting: false,
      backupPath: stagedPath,
      error: err?.message || 'Could not read staged symlink target',
    };
  }
  try {
    fsOps.symlinkSync(linkTarget, originalPath);
    return restoredResult(dropStaged());
  } catch (err) {
    return {
      restored: false,
      skippedExisting: err?.code === 'EEXIST',
      backupPath: stagedPath,
      error: err?.code === 'EEXIST' ? 'Destination already exists' : err?.message || 'Failed to restore staged symlink',
    };
  }
}

function restoreStagedRegularFile({
  stagedPath,
  originalPath,
  stagedStat,
  srcFd,
  openErr,
  closeSrc,
  fsOps,
  dropStaged,
  restoredResult,
}) {
  if (typeof fsOps.linkSync === 'function' && typeof fsOps.unlinkSync === 'function') {
    try {
      fsOps.linkSync(stagedPath, originalPath);
      closeSrc();
      return restoredResult(dropStaged());
    } catch (err) {
      if (err?.code === 'EEXIST') {
        closeSrc();
        return {
          restored: false,
          skippedExisting: true,
          backupPath: stagedPath,
          error: 'Destination already exists',
        };
      }
      // Fall through to O_CREAT | O_EXCL exclusive-create copy fallback on filesystems without hardlink support.
    }
  }

  let dstFd = null;
  let createdDst = false;
  try {
    if (srcFd === null) throw openErr || new Error('Could not open staged file');
    const data = fsOps.readFileSync(srcFd);
    closeSrc();
    const createExclFlags =
      (fs.constants?.O_CREAT ?? 0) | (fs.constants?.O_EXCL ?? 0) | (fs.constants?.O_WRONLY ?? 0);
    const mode = typeof stagedStat.mode === 'number' ? stagedStat.mode & 0o777 : 0o755;
    dstFd = fsOps.openSync(originalPath, createExclFlags, mode);
    createdDst = true;
    let offset = 0;
    while (offset < data.length) {
      const written = fsOps.writeSync(dstFd, data, offset, data.length - offset);
      if (written <= 0) throw new Error('Short write while restoring staged file');
      offset += written;
    }
    fsOps.closeSync(dstFd);
    dstFd = null;
    return restoredResult(dropStaged());
  } catch (err) {
    closeSrc();
    if (dstFd !== null) {
      try {
        fsOps.closeSync(dstFd);
      } catch {
        // Best-effort close on the error path; the failure below is what gets reported.
      }
    }
    // Never unlink originalPath on error (avoid racing with or removing a concurrent replacement);
    // preserve the staged backup intact and report the incomplete restore.
    const baseErr =
      err?.code === 'EEXIST' ? 'Destination already exists' : err?.message || 'Failed to restore staged file';
    return {
      restored: false,
      skippedExisting: err?.code === 'EEXIST',
      incompleteRestore: createdDst,
      backupPath: stagedPath,
      error: createdDst ? `Incomplete restore (${baseErr})` : baseErr,
    };
  }
}

export function restoreStagedEntry(stagedPath, originalPath, fsOps = fs, stageDir = null) {
  // With `stageDir`, a successful restore also removes the staging directory; whatever stays on disk
  // (EBUSY/EPERM, for example a Windows file lock) comes back as `retainedBackupPath`, never silently.
  const describeCleanupErr = (err) => (err?.code ? `${err.code}: ${err.message}` : err?.message || 'cleanup failed');
  // After a restore, the staged copy is removed. A missing copy is fine; any other failure is reported
  // as a retained backup instead of being swallowed (#557).
  const dropStaged = () => {
    try {
      fsOps.unlinkSync(stagedPath);
      return null;
    } catch (err) {
      return isMissingPathError(err) ? null : err;
    }
  };
  const restoredResult = (unlinkErr = null) => {
    if (!stageDir) {
      return unlinkErr
        ? { restored: true, skippedExisting: false, retainedBackupPath: stagedPath, cleanupError: describeCleanupErr(unlinkErr) }
        : { restored: true, skippedExisting: false };
    }
    // With a stage dir, cleanupStageDir retries the unlink and reports what stays on disk.
    const cleanup = cleanupStageDir(stageDir, stagedPath, fsOps, { unlinkStaged: true });
    return cleanup.ok
      ? { restored: true, skippedExisting: false }
      : { restored: true, skippedExisting: false, retainedBackupPath: cleanup.retainedPath, cleanupError: cleanup.error };
  };
  // Open first, classify afterwards: the descriptor is the only handle the copy fallback reads, and no
  // path check precedes the open (CodeQL js/file-system-race). O_NOFOLLOW makes a symlink fail the open
  // (ELOOP); O_NONBLOCK keeps a swapped-in FIFO from blocking it.
  const noFollow = typeof fs.constants?.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fs.constants?.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
  let srcFd = null;
  let srcStat = null;
  let openErr = null;
  const closeSrc = () => {
    if (srcFd === null) return;
    try {
      fsOps.closeSync(srcFd);
    } catch {
      // Best-effort close of the read-only source descriptor; the restore outcome does not depend on it.
    }
    srcFd = null;
  };
  try {
    srcFd = fsOps.openSync(stagedPath, (fs.constants?.O_RDONLY ?? 0) | noFollow | nonBlock);
    srcStat = fsOps.fstatSync(srcFd);
  } catch (err) {
    openErr = err;
    closeSrc();
  }

  // The descriptor alone proves a regular file only when the open could not follow a symlink. Otherwise
  // (open failed, a non-file, or a platform without O_NOFOLLOW) classify the path after the open.
  let stagedStat = srcStat;
  if (!(noFollow && srcStat?.isFile())) {
    try {
      stagedStat = fsOps.lstatSync(stagedPath);
    } catch (err) {
      closeSrc();
      return {
        restored: false,
        skippedExisting: false,
        backupPath: stagedPath,
        error: err?.message || 'Staged entry disappeared',
      };
    }
    if (
      srcStat &&
      stagedStat.isFile() &&
      (!srcStat.isFile() || srcStat.dev !== stagedStat.dev || srcStat.ino !== stagedStat.ino)
    ) {
      closeSrc();
      openErr = new Error('Staged entry changed during restore');
    }
    if (!stagedStat.isFile()) closeSrc();
  }

  // Symlinks: restore via kernel-atomic symlinkSync (fails with EEXIST if target appeared concurrently — never clobbers).
  if (stagedStat.isSymbolicLink()) {
    return restoreStagedSymlink(stagedPath, originalPath, fsOps, dropStaged, restoredResult);
  }

  // Regular files: prefer kernel-atomic linkSync (fails with EEXIST on collision), with atomic O_CREAT|O_EXCL copy fallback.
  if (stagedStat.isFile()) {
    return restoreStagedRegularFile({
      stagedPath,
      originalPath,
      stagedStat,
      srcFd,
      openErr,
      closeSrc,
      fsOps,
      dropStaged,
      restoredResult,
    });
  }

  return {
    restored: false,
    skippedExisting: false,
    backupPath: stagedPath,
    error: 'Unsupported staged entry type; preserved backup without overwriting destination',
  };
}

/**
 * Remove a `.hm-eexist-stage-*` directory (and, with `unlinkStaged`, the staged backup inside it).
 * Returns `{ ok: true }` only when nothing is left on disk; otherwise `retainedPath` names what stayed
 * behind (the staged backup when its unlink failed, else the stage directory) and `error` says why.
 *
 * @returns {{ ok: boolean, retainedPath?: string, error?: string }}
 */
export function cleanupStageDir(stageDir, stagedPath, fsOps = fs, { unlinkStaged = false } = {}) {
  const describe = (err) => (err?.code ? `${err.code}: ${err.message}` : err?.message || 'cleanup failed');
  if (unlinkStaged && stagedPath) {
    try {
      fsOps.unlinkSync(stagedPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return { ok: false, retainedPath: stagedPath, error: describe(err) };
      }
    }
  }
  if (stageDir) {
    try {
      if (typeof fsOps.rmdirSync === 'function') {
        fsOps.rmdirSync(stageDir);
      } else {
        fsOps.rmSync(stageDir, { recursive: true, force: true });
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return { ok: false, retainedPath: stageDir, error: describe(err) };
      }
    }
  }
  return { ok: true };
}

/**
 * Atomically move `filePath` into a private same-filesystem staging directory and verify the EXACT staged object.
 * If the staged object is not a verified Harness Manager launcher/shim/man page, immediately restores it
 * without overwriting any concurrent replacement and refuses cleanup.
 *
 * @param {string} filePath
 * @param {{ platform?: string, fsOps?: typeof fs }} [opts]
 * @returns {any}
 */
export function stageVerifiedCollidingLauncher(filePath, opts = {}) {
  const fsOps = guardFsAgainstForeignUnc(opts.fsOps || fs, filePath);
  if (typeof filePath !== 'string' || !filePath.trim() || CONTROL_CHAR_RE.test(filePath)) {
    return {
      ok: false,
      staged: false,
      refused: true,
      restored: false,
      path: null,
      inspection: { exists: false, verified: false, kind: 'invalid', path: null, reason: 'Invalid colliding file path.' },
      error: 'Refusing to stage invalid colliding path.',
    };
  }

  // Fast pre-check so directories and missing files are never moved even briefly.
  let preStat = null;
  try {
    preStat = fsOps.lstatSync(filePath);
  } catch (err) {
    const missing = err?.code === 'ENOENT';
    const inspection = {
      exists: false,
      verified: false,
      kind: missing ? 'missing' : 'unreadable',
      path: filePath,
      reason: missing ? 'Colliding path does not exist.' : `Could not inspect path (${err?.code || err?.message || 'error'}).`,
    };
    return {
      ok: false,
      staged: false,
      refused: true,
      restored: false,
      path: filePath,
      inspection,
      error: `Refusing to remove unverified file at ${filePath}: ${inspection.reason}`,
    };
  }
  if (!preStat.isFile() && !preStat.isSymbolicLink()) {
    const kind = preStat.isDirectory() ? 'directory' : 'special-file';
    const reason = preStat.isDirectory()
      ? 'Colliding path is a directory, not a standalone hm launcher.'
      : 'Colliding path is a special file (such as a FIFO or socket), not a standalone hm launcher.';
    const inspection = {
      exists: true,
      verified: false,
      kind,
      path: filePath,
      reason,
    };
    return {
      ok: false,
      staged: false,
      refused: true,
      restored: false,
      path: filePath,
      inspection,
      error: `Refusing to remove unverified file at ${filePath}: ${inspection.reason}`,
    };
  }

  const parentDir = path.dirname(filePath);
  const mkdtempFn = typeof fsOps.mkdtempSync === 'function' ? fsOps.mkdtempSync : fs.mkdtempSync;
  let stageDir = null;
  try {
    stageDir = mkdtempFn(path.join(parentDir, '.hm-eexist-stage-'));
    if (process.platform !== 'win32' && typeof fsOps.chmodSync === 'function') {
      try {
        fsOps.chmodSync(stageDir, 0o700);
      } catch {
        // mkdtemp already creates the directory with mode 0o700 (umask can only remove bits); this chmod
        // is a second guard, so its failure leaves the directory private.
      }
    }
  } catch (err) {
    return {
      ok: false,
      staged: false,
      refused: false,
      restored: false,
      path: filePath,
      inspection: null,
      error: err?.message || `Failed to create private staging directory in ${parentDir}`,
    };
  }

  const stagedPath = path.join(stageDir, path.basename(filePath));
  try {
    fsOps.renameSync(filePath, stagedPath);
  } catch (err) {
    cleanupStageDir(stageDir, null, fsOps);
    return {
      ok: false,
      staged: false,
      refused: false,
      restored: false,
      path: filePath,
      inspection: null,
      error: err?.message || `Failed to stage ${filePath}`,
    };
  }

  const stagedInspection = inspectCollidingHmLauncher(stagedPath, {
    ...opts,
    originalDir: parentDir,
    symlinkOriginDir: parentDir,
  });
  if (!stagedInspection.verified) {
    const restoreRes = restoreStagedEntry(stagedPath, filePath, fsOps, stageDir);
    const backupNote = !restoreRes.restored
      ? ` (restore failed: ${restoreRes.error}; preserved backup at ${stagedPath})`
      : restoreRes.retainedBackupPath
        ? ` (restored, but the staging copy could not be removed: ${restoreRes.cleanupError}; it remains at ${restoreRes.retainedBackupPath})`
        : '';
    return {
      ok: false,
      staged: false,
      refused: true,
      restored: restoreRes.restored,
      ...(!restoreRes.restored ? { backupPath: stagedPath, restoreError: restoreRes.error } : {}),
      ...(restoreRes.retainedBackupPath
        ? { retainedPath: restoreRes.retainedBackupPath, cleanupError: restoreRes.cleanupError }
        : {}),
      path: filePath,
      inspection: { ...stagedInspection, path: filePath },
      error: `Refusing to remove unverified file at ${filePath}: ${stagedInspection.reason}${backupNote}`,
    };
  }

  return {
    ok: true,
    staged: true,
    refused: false,
    restored: false,
    path: filePath,
    stageDir,
    stagedPath,
    inspection: { ...stagedInspection, path: filePath },
  };
}

/**
 * Safely remove a colliding launcher file by atomically staging it on the same filesystem,
 * verifying the exact staged object, and unlinking only if verified (otherwise restoring it).
 *
 * @feature self-update
 * @feature config-writes
 * @boundary Atomically stages, verifies ownership of, and removes or restores colliding hm launchers during npm self-update without following foreign UNC paths.
 * @param {string} filePath
 * @param {{ platform?: string, fsOps?: typeof fs }} [opts]
 */
export function removeVerifiedCollidingLauncher(filePath, opts = {}) {
  const fsOps = guardFsAgainstForeignUnc(opts.fsOps || fs, filePath);
  const staged = stageVerifiedCollidingLauncher(filePath, opts);
  if (!staged.ok) {
    return {
      ok: false,
      removed: false,
      refused: staged.refused,
      restored: staged.restored,
      path: staged.path,
      inspection: staged.inspection,
      error: staged.error,
    };
  }

  try {
    fsOps.unlinkSync(staged.stagedPath);
    const cleanup = cleanupStageDir(staged.stageDir, null, fsOps);
    return {
      ok: true,
      removed: true,
      refused: false,
      path: filePath,
      inspection: staged.inspection,
      ...(cleanup.ok ? {} : { retainedPath: cleanup.retainedPath, cleanupError: cleanup.error }),
    };
  } catch (err) {
    // Put the launcher back and report what stays on disk; the restore result is never dropped (#557).
    const restoreRes = restoreStagedEntry(staged.stagedPath, filePath, fsOps, staged.stageDir);
    return {
      ok: false,
      removed: false,
      refused: false,
      restored: restoreRes.restored,
      ...(!restoreRes.restored ? { backupPath: staged.stagedPath, restoreError: restoreRes.error } : {}),
      ...(restoreRes.retainedBackupPath
        ? { retainedPath: restoreRes.retainedBackupPath, cleanupError: restoreRes.cleanupError }
        : {}),
      path: filePath,
      inspection: staged.inspection,
      error: err?.message || `Failed to remove ${filePath}`,
    };
  }
}

const NPM_LAUNCHER_REPLACEMENT_KINDS = new Set(['hm-symlink', 'npm-hm-shim']);
const NPM_MANPAGE_REPLACEMENT_KINDS = new Set(['hm-manpage-symlink', 'hm-manpage']);

export function verifyRecreatedNpmDestination(destPath, { expectedPackageRoot, platform, fsOps = fs }) {
  fsOps = guardFsAgainstForeignUnc(fsOps, destPath);
  const inspection = inspectCollidingHmLauncher(destPath, { platform, fsOps });
  if (!inspection.exists) {
    return { ok: false, exists: false, reason: 'Destination was not recreated by npm.' };
  }
  // The destination decides the accepted kinds: a man-page kind at `bin/hm` (or a launcher at `man1/hm.1`) is invalid.
  const destPathMod = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(destPath) ? path.win32 : path.posix;
  const destIsManPage = destPathMod.basename(destPath).toLowerCase() === 'hm.1';
  const acceptedKinds = destIsManPage ? NPM_MANPAGE_REPLACEMENT_KINDS : NPM_LAUNCHER_REPLACEMENT_KINDS;
  // Command Prompt and PowerShell read `hm.cmd` / `hm.ps1` as script text: a symlink to `bin/hm.js` cannot run there.
  const destNeedsScriptShim = !destIsManPage && /\.(?:cmd|ps1)$/i.test(destPathMod.basename(destPath));
  if (!inspection.verified || !acceptedKinds.has(inspection.kind) || (destNeedsScriptShim && inspection.kind !== 'npm-hm-shim')) {
    return {
      ok: false,
      exists: true,
      reason: `Recreated destination at ${destPath} is not a verified npm Harness Manager ${destIsManPage ? 'man page' : 'launcher'} (${inspection.kind}: ${inspection.reason}).`,
    };
  }
  // A copied man page (`hm-manpage`) has no package target; every launcher kind must resolve into the package.
  const isLauncher = !destIsManPage;
  if (isLauncher && !inspection.resolvedTarget) {
    return {
      ok: false,
      exists: true,
      reason: `Recreated destination at ${destPath} has no resolvable Harness Manager package entry.`,
    };
  }
  if (inspection.resolvedTarget && expectedPackageRoot) {
    const targetPkgRoot = path.resolve(path.dirname(inspection.resolvedTarget), '..');
    let targetIsFile = false;
    let targetStatErr = null;
    try {
      targetIsFile = fsOps.statSync(inspection.resolvedTarget).isFile();
    } catch (err) {
      targetStatErr = err; // Fails closed below; the error code is reported.
    }
    if (!targetIsFile || !strictSameRealPath(targetPkgRoot, expectedPackageRoot, typeof fsOps.realpathSync === 'function' ? fsOps : fs)) {
      const statNote = targetStatErr ? ` (package entry stat failed: ${targetStatErr.code || targetStatErr.message})` : '';
      return {
        ok: false,
        exists: true,
        reason: `Recreated destination at ${destPath} points to ${targetPkgRoot}, not the updated npm package at ${expectedPackageRoot}${statNote}.`,
      };
    }
    // The lexical parent above says nothing about `bin` or `bin/hm.js` being symlinks: resolve the whole entry.
    const realFs = typeof fsOps.realpathSync === 'function' ? fsOps : fs;
    let realEntry = null;
    let realRoot = null;
    let realpathErr = null;
    try {
      realEntry = realFs.realpathSync(inspection.resolvedTarget);
      realRoot = realFs.realpathSync(expectedPackageRoot);
    } catch (err) {
      realpathErr = err; // Fails closed below; the error code is reported.
    }
    const rootWithSep = realRoot ? (realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`) : null;
    let entryInsideRoot = Boolean(realEntry && rootWithSep && realEntry.startsWith(rootWithSep));
    if (
      !entryInsideRoot &&
      process.platform === 'win32' &&
      realEntry &&
      rootWithSep &&
      realRoot &&
      realEntry.toLowerCase().startsWith(rootWithSep.toLowerCase())
    ) {
      // Windows directories can be case-sensitive: a sibling package whose name differs only by case is another package.
      entryInsideRoot = sameFileIdentity(realEntry.slice(0, rootWithSep.length - 1), realRoot, realFs);
    }
    if (!entryInsideRoot) {
      return {
        ok: false,
        exists: true,
        reason: `Recreated destination at ${destPath} has a package entry that resolves to ${realEntry || 'an unresolvable path'}, outside the updated npm package at ${expectedPackageRoot}${realpathErr ? ` (realpath failed: ${realpathErr.code || realpathErr.message})` : ''}.`,
      };
    }
  }
  const effectivePlatform = typeof platform === 'string' && platform ? platform : process.platform;
  if (isLauncher && effectivePlatform !== 'win32' && process.platform !== 'win32') {
    // POSIX bin destinations must be runnable (follows a symlink to the package entry's own mode).
    let mode = 0;
    let modeErr = null;
    try {
      mode = fsOps.statSync(destPath).mode;
    } catch (err) {
      modeErr = err; // Mode 0 fails closed below; the error code is reported.
    }
    let canExecute = (mode & 0o111) !== 0;
    if (canExecute) {
      // Mode 0641 has an execute bit that its owner cannot use: ask the kernel about this process.
      try {
        (typeof fsOps.accessSync === 'function' ? fsOps : fs).accessSync(destPath, fs.constants.X_OK);
      } catch {
        canExecute = false;
      }
    }
    if (!canExecute) {
      return {
        ok: false,
        exists: true,
        reason: `Recreated destination at ${destPath} is not executable${modeErr ? ` (stat failed: ${modeErr.code || modeErr.message})` : ''}.`,
      };
    }
  }
  return { ok: true, exists: true, inspection };
}

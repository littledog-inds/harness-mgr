// An editor can replace the original name between a content check and unlink.
// Move that name aside first. Only unlink the entry inside the private directory.
import fs from 'node:fs';
import path from 'node:path';
import { isHardLinkUnavailable, publishNoReplace } from './publish-no-replace.js';
import { runWindowsFileOperation } from './windows-file-operation.js';

function unlinkMovedEntry(held) {
  try {
    fs.unlinkSync(held);
  } catch (err) {
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EISDIR' || err?.code === 'EACCES')) {
      const st = fs.lstatSync(held);
      if (st.isSymbolicLink() || st.isDirectory()) {
        fs.rmdirSync(held);
        return;
      }
    }
    throw err;
  }
}

function assertPrivateStageDir(dir) {
  // POSIX mounts still report effective uid/mode even on exFAT, so reject
  // group/world-writable or foreign-owned stages. Windows FAT/exFAT volumes
  // have no per-user ACLs; the sibling stage shares the target parent's volume
  // access boundary and isolates the captured entry from writers to the source path.
  if (process.platform === 'win32') return;
  const st = fs.lstatSync(dir);
  const uid = typeof process.geteuid === 'function' ? process.geteuid() : null;
  if (!st.isDirectory() || (uid !== null && st.uid !== uid) || (st.mode & 0o022) !== 0) {
    throw Object.assign(
      new Error('Refusing removal because the staging directory is not private to the current user.'),
      { code: 'EUNSAFE' },
    );
  }
}

function sameFileIdentity(a, b) {
  return Boolean(a && b) && a.isFile() && b.isFile() &&
    a.ino !== 0n && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.mtimeNs === b.mtimeNs;
}

function hasStagedEntry(held) {
  try {
    return Boolean(fs.lstatSync(held, { throwIfNoEntry: false }));
  } catch {
    return false;
  }
}

function putBackFile(held, source) {
  try {
    fs.linkSync(held, source);
  } catch (err) {
    if (!isHardLinkUnavailable(err?.code)) throw err;
    const before = fs.lstatSync(held, { bigint: true });
    try {
      publishNoReplace(held, source, { allowChildDir: true });
    } catch (moveErr) {
      // Only treat an ambiguous helper failure as restored when held is gone
      // and source now holds the exact same file identity.
      let heldNow;
      let sourceNow;
      try {
        heldNow = fs.lstatSync(held, { bigint: true, throwIfNoEntry: false });
        sourceNow = fs.lstatSync(source, { bigint: true, throwIfNoEntry: false });
      } catch {
        throw moveErr;
      }
      if (!heldNow && sameFileIdentity(before, sourceNow)) return;
      throw moveErr;
    }
    return;
  }
  unlinkMovedEntry(held);
}

/**
 * @param {string} file
 * @param {(heldPath: string) => boolean} verifyMoved
 * @param {(heldPath: string, sourcePath: string) => boolean} [recoverLink]
 * @feature config-writes
 * @boundary Moves a single entry to a private sibling directory, verifies it before unlink, and preserves concurrent replacements.
 */
export function removeVerifiedEntry(file, verifyMoved, recoverLink) {
  let dir;
  let held;
  let captured = false;
  let sentinel;
  try {
    const parent = fs.realpathSync(path.dirname(file));
    const source = path.join(parent, path.basename(file));
    dir = fs.mkdtempSync(path.join(parent, '.hm-restore-'));
    assertPrivateStageDir(dir);
    held = path.join(dir, 'original');
    // POSIX refuses to rename a directory over this file. Windows can move
    // the directory, so recovery must also handle that case without clobbering.
    const fd = fs.openSync(held, 'wx', 0o600);
    try {
      sentinel = fs.fstatSync(fd, { bigint: true });
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(source, held);
    captured = true;
    sentinel = undefined;
    if (!verifyMoved(held)) throw Object.assign(new Error('Entry changed during removal.'), { code: 'ECONFLICT' });
    unlinkMovedEntry(held);
    captured = false;
    return { ok: true };
  } catch (err) {
    let error = err?.code === 'EUNSAFE' ? err.message : 'Could not remove the verified entry.';
    if (captured) {
      try {
        // linkSync / publishNoReplace fail if another entry already occupies the original path.
        // Use the captured parent, even if a caller's directory alias moved.
        const source = path.join(path.dirname(dir), path.basename(file));
        const type = fs.lstatSync(held);
        if (process.platform === 'win32' && type.isDirectory()) {
          // Directory.Move refuses an occupied destination. Never replace a later save.
          const restored = runWindowsFileOperation('[IO.Directory]::Move($env:HM_HELD, $env:HM_SOURCE)',
            { HM_HELD: held, HM_SOURCE: source });
          if (restored.status !== 0) throw new Error('Keep the directory in the private directory.');
        } else if (type.isFile()) {
          putBackFile(held, source);
        } else if (type.isSymbolicLink() && recoverLink?.(held, source)) {
          unlinkMovedEntry(held);
        } else {
          throw new Error('Keep the entry in the private directory.');
        }
        captured = false;
        error = 'Removal stopped. The original path retains the captured entry.';
      } catch {
        error = hasStagedEntry(held)
          ? `Removal stopped. The captured entry is in ${path.basename(dir)}/original beside the original path.`
          : 'Removal stopped. Could not verify the location of the captured entry.';
      }
    }
    return { ok: false, code: err?.code || 'EIO', error };
  } finally {
    if (sentinel) {
      try {
        const st = fs.lstatSync(held, { bigint: true });
        if (st.isFile() && st.dev === sentinel.dev && st.ino === sentinel.ino) fs.unlinkSync(held);
      } catch { /* Keep a changed slot untouched. */ }
    }
    if (dir && !captured) {
      try { fs.rmdirSync(dir); } catch { /* A concurrent entry must survive. */ }
    }
  }
}

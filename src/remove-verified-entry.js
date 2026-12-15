// An editor can replace the original name between a content check and unlink.
// Move that name aside first. Only unlink the entry inside the private directory.
import fs from 'node:fs';
import path from 'node:path';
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
    held = path.join(dir, 'original');
    // POSIX refuses to rename a directory over this file. Windows can move
    // the directory, so recovery must also handle that case without clobbering.
    const fd = fs.openSync(held, 'wx', 0o600);
    try {
      sentinel = fs.fstatSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Both publication and recovery use hard links. Probe on the same volume
    // while the original is still in place (exFAT does not support them).
    const probe = path.join(dir, 'link-probe');
    fs.linkSync(held, probe);
    fs.unlinkSync(probe);
    fs.renameSync(source, held);
    captured = true;
    sentinel = undefined;
    if (!verifyMoved(held)) throw Object.assign(new Error('Entry changed during removal.'), { code: 'ECONFLICT' });
    unlinkMovedEntry(held);
    captured = false;
    return { ok: true };
  } catch (err) {
    let error = 'Could not remove the verified entry.';
    if (captured) {
      try {
        // linkSync fails if another entry already occupies the original path.
        // Use the captured parent, even if a caller's directory alias moved.
        const source = path.join(path.dirname(dir), path.basename(file));
        const type = fs.lstatSync(held);
        if (process.platform === 'win32' && type.isDirectory()) {
          // Directory.Move refuses an occupied destination. Never replace a later save.
          const restored = runWindowsFileOperation('[IO.Directory]::Move($env:HM_HELD, $env:HM_SOURCE)',
            { HM_HELD: held, HM_SOURCE: source });
          if (restored.status !== 0) throw new Error('Keep the directory in the private directory.');
        } else {
          if (type.isFile()) fs.linkSync(held, source);
          else if (!type.isSymbolicLink() || !recoverLink?.(held, source)) {
            throw new Error('Keep the entry in the private directory.');
          }
          unlinkMovedEntry(held);
        }
        captured = false;
        error = 'Removal stopped. The original path retains the captured entry.';
      } catch {
        error = `Removal stopped. The captured entry is in ${path.basename(dir)}/original beside the original path.`;
      }
    }
    return { ok: false, code: err.code || 'EIO', error };
  } finally {
    if (sentinel) {
      try {
        const st = fs.lstatSync(held);
        if (st.isFile() && st.dev === sentinel.dev && st.ino === sentinel.ino) fs.unlinkSync(held);
      } catch { /* Keep a changed slot untouched. */ }
    }
    if (dir && !captured) {
      try { fs.rmdirSync(dir); } catch { /* A concurrent entry must survive. */ }
    }
  }
}

// The child owns its cwd. All writes use single names relative to a checked directory.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { restoreConflict, sameIdentity } from './backup-restore-path.js';
import { runRestoreWorker } from './backup-restore-worker.js';
import { BACKUP_FSYNC_FALLBACK_CODES, writeFileAtomic } from './fs-safe.js';
import { isHardLinkUnavailable, publishNoReplace } from './publish-no-replace.js';
import { realpathPhysical } from './physical-dir.js';

function checkedName(name) {
  if (!name || name === '.' || name === '..' || name !== path.basename(name) ||
      path.isAbsolute(name) || (process.platform === 'win32' && name.includes(':'))) throw restoreConflict();
  return name;
}

function descend(name) {
  const dir = fs.lstatSync(name, { bigint: true });
  if (!dir.isDirectory()) throw restoreConflict();
  process.chdir(name);
  if (!sameIdentity(fs.statSync('.', { bigint: true }), dir)) throw restoreConflict();
}

function readCurrent(name, limit) {
  // Open first, check afterwards: no path check precedes the open (CodeQL js/file-system-race).
  let fd;
  // Windows has no O_NOFOLLOW: refuse a link before open so a UNC target is never contacted.
  if (!fs.constants.O_NOFOLLOW && !fs.lstatSync(name, { bigint: true }).isFile()) throw restoreConflict();
  try {
    fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch (err) {
    // O_NOFOLLOW reports a raced symlink as ELOOP (EMLINK on some BSDs).
    throw err.code === 'ELOOP' || err.code === 'EMLINK' ? restoreConflict() : err;
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size > BigInt(limit) || !sameIdentity(fs.lstatSync(name, { bigint: true }), opened)) {
      throw restoreConflict();
    }
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset);
      if (!n) throw restoreConflict();
      offset += n;
    }
    return { hash: crypto.createHash('sha256').update(bytes).digest('hex'), mode: Number(opened.mode) & 0o777 };
  } finally {
    fs.closeSync(fd);
  }
}

function matchesLink(name, link, beforeMove) {
  const st = fs.lstatSync(name, { bigint: true });
  return st.isSymbolicLink() && sameIdentity(st, link) && (!beforeMove || String(st.ctimeNs) === link.ctimeNs)
    && fs.readlinkSync(name, { encoding: 'buffer' }).equals(Buffer.from(link.entry.symlinkTarget));
}

function putBackFile(moved, name) {
  try {
    fs.linkSync(moved, name);
  } catch (err) {
    if (!isHardLinkUnavailable(err?.code)) throw err;
    publishNoReplace(moved, name, { allowChildDir: true });
    return;
  }
  fs.unlinkSync(moved);
}

// Move first, then check what moved. Never unlink a raced replacement.
function moveLink(name, link, install) {
  if (!matchesLink(name, link, true)) throw restoreConflict();
  const stage = fs.mkdtempSync('.hm-restore-');
  const moved = path.join(stage, 'original');
  try {
    fs.renameSync(name, moved);
  } catch (err) {
    fs.rmdirSync(stage);
    throw err;
  }
  try {
    if (!matchesLink(moved, link, false)) {
      // A writer replaced the link before the move. Put its file back without replacing a newer entry.
      if (fs.lstatSync(moved).isFile()) {
        try {
          putBackFile(moved, name);
        } catch {} // The outer handler reports where the entry was preserved.
      }
      throw restoreConflict();
    }
    try {
      install();
    } catch (err) {
      // An exclusive symlink create cannot clobber a concurrently created entry.
      fs.symlinkSync(link.entry.symlinkTarget, name, link.entry.recoveryType);
      fs.unlinkSync(moved);
      throw err;
    }
    fs.unlinkSync(moved);
  } catch (err) {
    if (fs.lstatSync(moved, { throwIfNoEntry: false })) {
      throw Object.assign(new Error('Original entry preserved at ' + path.resolve(moved)), { code: err.code || 'EIO' });
    }
    throw err;
  } finally {
    if (!fs.lstatSync(moved, { throwIfNoEntry: false })) fs.rmdirSync(stage);
  }
}

/**
 * @feature config-writes
 * @boundary Writes relative to a pinned parent directory. Rechecks link identity before replacement and live file contents before atomic publication.
 */
export function applyRestore(request, bytes) {
  const { anchor, parts, link, recovery, mode, expectedHash, sha256, limit } = request;
  if (!parts.length || !sameIdentity(fs.statSync('.', { bigint: true }), anchor) ||
      path.relative(anchor.path, realpathPhysical('.'))) throw restoreConflict();
  parts.forEach(checkedName);
  const name = parts.at(-1);
  if (link && parts.length === 1) {
    return writeFileAtomic(name, bytes, {
      mode, mkdir: false,
      publishExclusive: staged => moveLink(name, link, () => fs.linkSync(staged, name)),
    });
  }
  if (link) {
    const dir = parts[0];
    return moveLink(dir, link, () => {
      fs.mkdirSync(dir, { mode: 0o700 });
      const st = fs.lstatSync(dir, { bigint: true });
      if (!st.isDirectory()) throw restoreConflict();
      const childAnchor = { path: path.join(anchor.path, dir), dev: String(st.dev), ino: String(st.ino) };
      try {
        runRestoreWorker({ ...request, anchor: childAnchor, parts: parts.slice(1), link: null }, bytes);
      } catch (err) {
        // Only an empty, unchanged directory can be removed for rollback.
        if (sameIdentity(fs.lstatSync(dir, { bigint: true }), st)) fs.rmdirSync(dir);
        throw err;
      }
    });
  }
  for (const dir of parts.slice(0, -1)) {
    if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    descend(dir);
  }
  if (recovery) {
    fs.symlinkSync(recovery.symlinkTarget, name, recovery.recoveryType);
    return;
  }
  if (request.replaceFile) {
    const existing = fs.lstatSync(name, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw Object.assign(new Error(`Refused to overwrite non-regular file at ${name}`), { code: 'EACCES' });
    }
    writeFileAtomic(name, bytes, { mode, mkdir: false, ignorableFsyncCodes: BACKUP_FSYNC_FALLBACK_CODES });
    return;
  }
  if (request.createOnly) {
    writeFileAtomic(name, bytes, { mode, mkdir: false, expectedHash: null, ignorableFsyncCodes: BACKUP_FSYNC_FALLBACK_CODES });
    return;
  }
  if (!expectedHash) {
    writeFileAtomic(name, bytes, {
      mode, mkdir: false, publishExclusive: fs.linkSync, ignorableFsyncCodes: BACKUP_FSYNC_FALLBACK_CODES,
    });
    return;
  }
  const checkCurrent = () => {
    const current = readCurrent(name, limit);
    if (current.hash !== expectedHash) throw restoreConflict();
    if (Number.isFinite(request.expectedMode)) {
      const modeMask = process.platform === 'win32' ? 0o200 : 0o777;
      if ((current.mode & modeMask) !== (Number(request.expectedMode) & modeMask)) throw restoreConflict();
    }
    return current.hash === sha256 && current.mode === mode;
  };
  if (!checkCurrent()) writeFileAtomic(name, bytes, { mode, mkdir: false, beforePublish: checkCurrent });
}

function main() {
  try {
    const input = fs.readFileSync(0);
    const newline = input.indexOf(10);
    if (newline < 0) throw new Error('Invalid restore request');
    applyRestore(JSON.parse(input.subarray(0, newline).toString('utf8')), input.subarray(newline + 1));
    process.stdout.write('ok');
  } catch (err) {
    process.stderr.write(JSON.stringify({ code: err.code || 'EIO', error: err.message }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();

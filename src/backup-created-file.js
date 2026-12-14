import fs from 'node:fs';
// A creation receipt lets restore remove only the exact file Doctor published.
// It stores a content hash, never the generated contents.
import { removeVerifiedEntry } from './remove-verified-entry.js';
import path from 'node:path';
import crypto from 'node:crypto';

const names = {
  'auto:doctor-fix-gitignore-leak': ['.gitignore'],
  'auto:doctor-fix-project-instruction-missing': ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'],
  'auto:doctor-fix-project-mcp-missing': ['.mcp.json', 'opencode.json', '.gemini/settings.json', '.cursor/mcp.json', '.codex/config.toml'],
};

export function validCreationPath(trigger, target) {
  return Object.hasOwn(names, trigger) && names[trigger].some((suffix) => target.endsWith(path.sep + suffix.split('/').join(path.sep)));
}

export function creationReceipt(opts, trigger, target, err, resolvePhysical) {
  const creation = opts.expectedCreation;
  if (err.code !== 'ENOENT' || creation?.path !== target || !validCreationPath(trigger, target)) return null;
  if (!/^[0-9a-f]{64}$/.test(creation.hash)) return null;
  return { path: target, kind: 'absent', physicalParent: resolvePhysical(path.dirname(target)),
    pending: true, createdSha256: creation.hash, sizeBytes: 0 };
}

export function checkCreatedFile(entry, readFile, maxBytes, resolvePhysical) {
  if (resolvePhysical(path.dirname(entry.path)) !== entry.physicalParent) {
    return { ok: false, code: 'ECONFLICT', error: 'The parent of the created file moved since the backup.' };
  }
  if (entry.pending !== false || !entry.fileId) {
    return { ok: false, code: 'EPENDING', error: 'Doctor did not complete publication of this file.' };
  }
  const live = readFile(entry.path, maxBytes);
  if (live.status === 'skip' && live.reason === 'not-found') return { ok: true, missing: true };
  if (live.status !== 'file' || live.fileId !== entry.fileId || crypto.createHash('sha256').update(live.buffer).digest('hex') !== entry.createdSha256) {
    return { ok: false, code: 'ECONFLICT', error: 'Restore refused because the file Doctor created changed.' };
  }
  return { ok: true, missing: false };
}

/**
 * @feature backup-store
 * @boundary Checks the generated file against its creation receipt before removing it during backup restore.
 */
export function undoCreation(entry, readFile, maxBytes, resolvePhysical) {
  const state = checkCreatedFile(entry, readFile, maxBytes, resolvePhysical);
  if (!state.ok || state.missing) return state;
  return removeVerifiedEntry(entry.path, (held) => {
    if (resolvePhysical(path.dirname(entry.path)) !== entry.physicalParent) return false;
    const moved = readFile(held, maxBytes);
    return moved.status === 'file' && moved.fileId === entry.fileId && crypto.createHash('sha256').update(moved.buffer).digest('hex') === entry.createdSha256;
  });
}

export function creationDiff(entry, readFile, maxBytes, resolvePhysical) {
  const live = checkCreatedFile(entry, readFile, maxBytes, resolvePhysical);
  const exists = live.ok && !live.missing;
  return {
    path: entry.path, kind: entry.kind, identical: Boolean(live.missing),
    status: live.ok ? (exists ? 'modified' : 'identical') : 'error',
    ...(live.ok ? {} : { error: live.error }),
    unifiedLines: exists ? ['+file exists'] : [],
    stats: { added: exists ? 1 : 0, removed: 0, modified: 0, unchanged: 0 },
  };
}

export function createdFileId(stat) {
  return [stat.dev, stat.ino, stat.birthtimeMs].join('/');
}

/**
 * Hold a capture to the file the caller checked (#644): with `expectId` (a `createdFileId`), any
 * other inode, a link, or a special file at that path is skipped, so its bytes never reach the store.
 */
export function expectedPinId(expect) {
  return typeof expect === 'string' ? expect : expect?.id || null;
}

export function pinRejectsHardLink(expect) {
  return typeof expect === 'string' ? true : Boolean(expect?.id && !expect?.allowHardLinks);
}

export function pinnedRead(read, expectId) {
  const id = expectedPinId(expectId);
  if (!id) return read;
  if (read.status !== 'file' || read.fileId !== id) {
    return { status: 'skip', reason: read.status === 'skip' ? read.reason : 'changed-identity' };
  }
  if (typeof expectId === 'object' && expectId?.sha256) {
    const actual = crypto.createHash('sha256').update(read.buffer).digest('hex');
    if (actual !== expectId.sha256) return { status: 'skip', reason: 'changed-identity' };
  }
  return read;
}

/** A pinned path (`expectedFileIds`) that vanished or became a directory is a failed capture before discovery walks it. */
export function missingPinned(expectedFileIds, present) {
  const pins = Object.keys(expectedFileIds || {});
  const gone = pins.filter((p) => !present.some((q) => path.resolve(q) === p));
  if (gone.length) return { ok: false, backupId: null, error: `backup skipped ${gone.length} file(s): ${gone[0]} (not-found)` };
  const dirs = pins.filter((p) => {
    try { return fs.lstatSync(p).isDirectory(); } catch { return false; }
  });
  return dirs.length ? { ok: false, backupId: null, error: `backup skipped ${dirs.length} file(s): ${dirs[0]} (changed-identity)` } : null;
}

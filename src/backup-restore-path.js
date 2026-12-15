// Preflight stops at the first live link. Its target is never a restore destination.
import fs from 'node:fs';
import path from 'node:path';
import { runTrustedPowerShell } from './remote/win-security.js';
import { realpathPhysical } from './physical-dir.js';

const windows = process.platform === 'win32';

export function restoreConflict() {
  return Object.assign(new Error('Restore destination changed since preflight'), { code: 'ECONFLICT' });
}

function identity(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino) };
}

export function sameIdentity(stat, expected) {
  return String(stat.dev) === String(expected.dev) && String(stat.ino) === String(expected.ino);
}

function readLinkEntry(file, stat) {
  const raw = fs.readlinkSync(file, { encoding: 'buffer' });
  const symlinkTarget = raw.toString('utf8');
  if (!Buffer.from(symlinkTarget).equals(raw)) {
    throw Object.assign(new Error('Cannot record a link target with invalid UTF-8'), { code: 'ENOTSUP' });
  }
  let recoveryType = 'file'; // POSIX ignores the type supplied to symlink().
  if (windows) {
    // Read the reparse point itself. Directory attributes survive a dangling target.
    const script = `$ErrorActionPreference = 'Stop'
$item = Get-Item -LiteralPath $env:HM_RESTORE_LINK -Force
if ($item.LinkType -eq 'Junction') { 'type=junction' }
elseif ($item.LinkType -eq 'SymbolicLink') {
  if ($item.Attributes -band [IO.FileAttributes]::Directory) { 'type=dir' } else { 'type=file' }
}`;
    recoveryType = runTrustedPowerShell(script, { env: { HM_RESTORE_LINK: file } }).get('type');
    if (!['file', 'dir', 'junction'].includes(recoveryType)) {
      throw Object.assign(new Error('Cannot record the Windows link type'), { code: 'ENOTSUP' });
    }
  }
  return { path: file, kind: 'symlink', sha256: null, sizeBytes: 0,
    mode: Number(stat.mode) & 0o777, mtimeMs: Number(stat.mtimeMs), symlinkTarget, recoveryType };
}

/** Start at a physical root. Capture the closest existing parent for the write worker. */
export function inspectRestorePath(root, file, recovering = false, realRoot = realpathPhysical(root), linkEntries = new Map()) {
  const relative = path.relative(root, file);
  if (!relative || relative.split(path.sep).includes('..') || path.isAbsolute(relative)) throw restoreConflict();
  let parent = realRoot;
  while (!fs.lstatSync(parent, { throwIfNoEntry: false })) parent = path.dirname(parent);
  const parts = path.relative(parent, path.join(realRoot, relative)).split(path.sep);
  let stat = fs.lstatSync(parent, { bigint: true });
  if (!stat.isDirectory()) throw restoreConflict();
  for (let i = 0; i < parts.length; i++) {
    const anchor = { path: parent, ...identity(stat) };
    const current = path.join(parent, parts[i]);
    stat = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!stat) return { anchor, parts: parts.slice(i), liveExists: false, link: null };
    if (stat.isSymbolicLink()) {
      const linkPath = path.resolve(root, path.relative(realRoot, current));
      const name = windows ? parts[i].toLowerCase() : parts[i];
      const key = JSON.stringify([anchor.dev, anchor.ino, name]);
      const cacheKey = JSON.stringify([key, String(stat.dev), String(stat.ino), String(stat.ctimeNs)]);
      if (!linkEntries.has(cacheKey)) linkEntries.set(cacheKey, readLinkEntry(current, stat));
      const entry = { ...linkEntries.get(cacheKey), path: linkPath };
      return { anchor, parts: parts.slice(i), liveExists: false, link: {
        key, path: linkPath, entry, ...identity(stat), ctimeNs: String(stat.ctimeNs),
      } };
    }
    if (i === parts.length - 1 && (stat.isFile() || recovering)) {
      return { anchor, parts: parts.slice(i), liveExists: true, link: null };
    }
    if (i === parts.length - 1 || !stat.isDirectory()) {
      throw Object.assign(new Error('Refused to restore over an incompatible file type'), { code: 'EACCES' });
    }
    const realCurrent = realpathPhysical(current);
    const rechecked = fs.lstatSync(current, { bigint: true });
    if (rechecked.isSymbolicLink() || !rechecked.isDirectory() || !sameIdentity(rechecked, stat) ||
        path.dirname(realCurrent) !== parent || !sameIdentity(fs.lstatSync(realCurrent, { bigint: true }), stat)) {
      throw restoreConflict();
    }
    parent = realCurrent;
  }
}

/** A store can reach a link through a different spelling of its parent (e.g. a home alias). */
export function storeUsesLink(store, link) {
  let current = path.resolve(store);
  const visited = new Set();
  while (!visited.has(current)) {
    visited.add(current);
    let next;
    for (let dir = current; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
      const st = fs.lstatSync(dir, { bigint: true });
      if (!st.isSymbolicLink()) continue;
      if (sameIdentity(st, link)) return true;
      next = path.resolve(path.dirname(dir), fs.readlinkSync(dir), path.relative(dir, current));
    }
    if (!next) return false;
    current = next;
  }
  throw restoreConflict();
}

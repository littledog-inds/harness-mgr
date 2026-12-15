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

function isSameOrInsideDir(cand, dir) {
  const rel = path.relative(dir, cand);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function findExpectedRestorePrecondition(itemPath, expectedCurrentHashes) {
  const abs = path.resolve(itemPath);
  const norm = windows ? abs.toLowerCase() : abs;
  const entries = expectedCurrentHashes instanceof Map ? [...expectedCurrentHashes.entries()] : Object.entries(expectedCurrentHashes);
  if (expectedCurrentHashes instanceof Map) {
    const direct = expectedCurrentHashes.get(itemPath) ?? expectedCurrentHashes.get(abs) ?? expectedCurrentHashes.get(norm);
    if (direct !== undefined) return { value: direct, absentDir: null };
  } else if (typeof expectedCurrentHashes === 'object') {
    if (Object.hasOwn(expectedCurrentHashes, itemPath)) return { value: expectedCurrentHashes[itemPath], absentDir: null };
    if (Object.hasOwn(expectedCurrentHashes, abs)) return { value: expectedCurrentHashes[abs], absentDir: null };
    if (Object.hasOwn(expectedCurrentHashes, norm)) return { value: expectedCurrentHashes[norm], absentDir: null };
  }
  for (const [k, v] of entries) {
    if (typeof k !== 'string' || !k.trim()) continue;
    const normK = windows ? path.resolve(k).toLowerCase() : path.resolve(k);
    if (normK === norm) return { value: v, absentDir: null };
    if (typeof v === 'string' && v.trim() === '__ABSENT__') {
      const rel = path.relative(normK, norm);
      if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
        return { value: '__ABSENT__', absentDir: normK };
      }
    }
  }
  return null;
}

export function findExpectedRestoreMode(itemPath, expectedCurrentModes) {
  if (!expectedCurrentModes || typeof expectedCurrentModes !== 'object') return undefined;
  const abs = path.resolve(itemPath);
  const norm = windows ? abs.toLowerCase() : abs;
  let val;
  if (expectedCurrentModes instanceof Map) {
    val = expectedCurrentModes.get(itemPath) ?? expectedCurrentModes.get(abs) ?? expectedCurrentModes.get(norm);
  } else if (Object.hasOwn(expectedCurrentModes, itemPath)) {
    val = expectedCurrentModes[itemPath];
  } else if (Object.hasOwn(expectedCurrentModes, abs)) {
    val = expectedCurrentModes[abs];
  } else if (Object.hasOwn(expectedCurrentModes, norm)) {
    val = expectedCurrentModes[norm];
  }
  return Number.isInteger(val) && val >= 0 && val <= 0o777 ? val : undefined;
}

/**
 * Resolve and validate the expected current-on-disk SHA-256 hash, optional POSIX mode, and any
 * deleted-directory creation/identity constraint before committing a restore write.
 *
 * @param {{ path: string, parts?: string[], liveExists?: boolean, link?: unknown, anchor?: { path?: string } }} item
 * @param {string | undefined} preCapturedHash
 * @param {Map<string, string> | Record<string, string> | null | undefined} expectedCurrentHashes
 * @param {Map<string, { dev: string, ino: string }> | null | undefined} [createdAbsentDirs]
 * @param {Map<string, number> | Record<string, number> | null | undefined} [expectedCurrentModes]
 * @returns {{ expectedHash: string | undefined, expectedMode: number | undefined, absentDir: string | null, absentDirConstraint: { partIndex: number, mustCreateExclusive?: boolean, expectedIdentity?: { dev: string, ino: string } } | null }}
 */
export function resolveRestorePrecondition(item, preCapturedHash, expectedCurrentHashes = null, createdAbsentDirs = null, expectedCurrentModes = null) {
  if (item.liveExists && !preCapturedHash) {
    throw Object.assign(new Error('Missing pre-restore file hash'), { code: 'EPREBACKUP' });
  }
  const expectedMode = windows ? undefined : findExpectedRestoreMode(item.path, expectedCurrentModes);
  if (expectedCurrentHashes && typeof expectedCurrentHashes === 'object') {
    const match = findExpectedRestorePrecondition(item.path, expectedCurrentHashes);
    const required = match?.value;
    if (typeof required === 'string' && required.trim()) {
      const trimmed = required.trim();
      if (trimmed === '__ABSENT__') {
        let absentDirConstraint = null;
        if (match.absentDir) {
          if (typeof item.anchor?.path === 'string' && item.anchor.path) {
            const normAnchor = windows ? path.resolve(item.anchor.path).toLowerCase() : path.resolve(item.anchor.path);
            if (isSameOrInsideDir(normAnchor, match.absentDir)) {
              throw Object.assign(new Error('Restore refused: deleted target directory was recreated since the fix was applied'), { code: 'ECONFLICT' });
            }
          }
          const normItem = windows ? path.resolve(item.path).toLowerCase() : path.resolve(item.path);
          const relSegs = path.relative(match.absentDir, normItem).split(path.sep).filter(Boolean);
          const parts = Array.isArray(item.parts) ? item.parts : [];
          const partIndex = parts.length - 1 - relSegs.length;
          const baseMatch =
            partIndex >= 0 &&
            partIndex < parts.length - 1 &&
            (windows ? parts[partIndex].toLowerCase() : parts[partIndex]) ===
              (windows ? path.basename(match.absentDir).toLowerCase() : path.basename(match.absentDir));
          if (!baseMatch) {
            throw Object.assign(new Error('Restore refused: deleted target directory was recreated since the fix was applied'), { code: 'ECONFLICT' });
          }
          const knownIdentity = createdAbsentDirs instanceof Map ? createdAbsentDirs.get(match.absentDir) || null : null;
          absentDirConstraint = knownIdentity
            ? { partIndex, expectedIdentity: knownIdentity }
            : { partIndex, mustCreateExclusive: true };
        }
        if (item.liveExists || item.link) {
          throw Object.assign(new Error('Restore refused: deleted target file was recreated since the fix was applied'), { code: 'ECONFLICT' });
        }
        return { expectedHash: undefined, expectedMode: undefined, absentDir: match.absentDir || null, absentDirConstraint };
      }
      if (!item.liveExists || preCapturedHash !== trimmed.toLowerCase()) {
        throw Object.assign(new Error('Restore refused: target file changed since the fix was applied'), { code: 'ECONFLICT' });
      }
    }
  }
  return { expectedHash: preCapturedHash, expectedMode, absentDir: null, absentDirConstraint: null };
}

/**
 * Resolve and validate the expected current-on-disk SHA-256 hash before committing a restore write.
 *
 * @param {{ path: string, parts?: string[], liveExists?: boolean, link?: unknown, anchor?: { path?: string } }} item
 * @param {string | undefined} preCapturedHash
 * @param {Map<string, string> | Record<string, string> | null | undefined} expectedCurrentHashes
 * @returns {string | undefined}
 */
export function assertExpectedRestoreHash(item, preCapturedHash, expectedCurrentHashes = null) {
  return resolveRestorePrecondition(item, preCapturedHash, expectedCurrentHashes).expectedHash;
}

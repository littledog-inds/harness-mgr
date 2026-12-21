// Preflight stops at the first live link. Its target is never a restore destination.
import fs from 'node:fs';
import path from 'node:path';
import { runTrustedPowerShell } from './remote/win-security.js';
import { realpathPhysical, resolveClosestPhysicalPath } from './physical-dir.js';
import { redactSecretsText } from './redaction.js';
import {
  assertNotWindowsReservedPath,
  assertNotWindowsReservedSegment,
  hasWindowsReservedDeviceSegment,
  isWindowsReservedDeviceName,
} from './win-device-names.js';
import { isPathOrSubtreeWindowsMountInWsl } from './checked-removal.js';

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
export function inspectRestorePath(root, file, recovering = false, realRoot = realpathPhysical(root), linkEntries = new Map(), mountOpts = undefined) {
  const relative = path.relative(root, file);
  if (!relative || relative.split(path.sep).includes('..') || path.isAbsolute(relative)) throw restoreConflict();
  const relativeParts = relative.split(path.sep);
  // On Windows check the full path; on POSIX split only on the host separator (`/`) so host
  // ancestors (`/home/aux`) and literal backslashes in filenames (`notes\NUL.txt`) stay valid
  // while reserved archive components (`CON`, `NUL.json`) fail.
  if (windows) {
    assertNotWindowsReservedPath(file, { enforceCrossPlatform: false });
  } else {
    for (const seg of relativeParts) {
      assertNotWindowsReservedSegment(seg);
    }
  }
  let parent = realRoot;
  while (!fs.lstatSync(parent, { throwIfNoEntry: false })) parent = path.dirname(parent);
  if (isPathOrSubtreeWindowsMountInWsl(parent, { ...mountOpts, checkSubtree: false })) {
    throw Object.assign(new Error('Refused to restore onto a Windows-backed WSL mount'), { code: 'EACCES' });
  }
  const parts = path.relative(parent, path.join(realRoot, relative)).split(path.sep);
  const hostPrefixLen = Math.max(0, parts.length - relativeParts.length);
  let stat = fs.lstatSync(parent, { bigint: true });
  if (!stat.isDirectory()) throw restoreConflict();
  for (let i = 0; i < parts.length; i++) {
    const anchor = { path: parent, ...identity(stat) };
    const hostRootParts = Math.max(0, hostPrefixLen - i);
    const current = path.join(parent, parts[i]);
    if (isPathOrSubtreeWindowsMountInWsl(current, { ...mountOpts, checkSubtree: false })) {
      throw Object.assign(new Error('Refused to restore onto a Windows-backed WSL mount'), { code: 'EACCES' });
    }
    stat = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!stat) return { anchor, parts: parts.slice(i), hostRootParts, liveExists: false, link: null };
    if (stat.isSymbolicLink()) {
      const linkPath = path.resolve(root, path.relative(realRoot, current));
      const name = windows ? parts[i].toLowerCase() : parts[i];
      const key = JSON.stringify([anchor.dev, anchor.ino, name]);
      const cacheKey = JSON.stringify([key, String(stat.dev), String(stat.ino), String(stat.ctimeNs)]);
      if (!linkEntries.has(cacheKey)) linkEntries.set(cacheKey, readLinkEntry(current, stat));
      const entry = { ...linkEntries.get(cacheKey), path: linkPath };
      return { anchor, parts: parts.slice(i), hostRootParts, liveExists: false, link: {
        key, path: linkPath, entry, ...identity(stat), ctimeNs: String(stat.ctimeNs),
      } };
    }
    if (i === parts.length - 1 && (stat.isFile() || recovering)) {
      return { anchor, parts: parts.slice(i), hostRootParts, liveExists: true, link: null };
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

function buildOrderedRestoreRoots(allowedRoots) {
  const rootSet = new Set();
  for (const root of allowedRoots || []) {
    const absRoot = path.resolve(root);
    const physRoot = resolveClosestPhysicalPath(absRoot);
    if (path.parse(physRoot).root === physRoot) continue;
    if (path.parse(absRoot).root !== absRoot) rootSet.add(absRoot);
    rootSet.add(physRoot);
  }
  return [...rootSet].sort((a, b) => a.length - b.length);
}

function hasReservedComponentUnderRoots(entryPath, sortedRoots) {
  if (typeof entryPath !== 'string' || !entryPath) return false;
  if (windows) return hasWindowsReservedDeviceSegment(entryPath);
  const abs = path.resolve(entryPath);
  for (const root of sortedRoots) {
    const rel = path.relative(root, abs);
    const relParts = rel ? rel.split(path.sep) : [];
    // Reject only an actual `..` path component (never a valid directory name like `..profiles`).
    if (rel && !relParts.includes('..') && !path.isAbsolute(rel)) {
      return relParts.some(isWindowsReservedDeviceName);
    }
  }
  return isWindowsReservedDeviceName(path.basename(abs));
}

/**
 * Return `true` when `entryPath` has a Windows reserved device name component under its containing
 * restore root (matching `planRestorePath` + `inspectRestorePath`).
 *
 * @param {string} entryPath
 * @param {string[]} allowedRoots
 * @returns {boolean}
 */
export function hasUnrestorableReservedComponent(entryPath, allowedRoots) {
  return hasReservedComponentUnderRoots(entryPath, windows ? [] : buildOrderedRestoreRoots(allowedRoots));
}

/**
 * Resolve `allowedRoots` once per snapshot and return skip records for any captured entries whose
 * path relative to its containing restore root contains a Windows reserved device name component.
 *
 * @param {Array<{ path: string }>} entries
 * @param {string[]} allowedRoots
 * @returns {Array<{ path: string, reason: string }>}
 */
export function findUnrestorableReservedEntries(entries, allowedRoots) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const sortedRoots = windows ? [] : buildOrderedRestoreRoots(allowedRoots);
  /** @type {Array<{ path: string, reason: string }>} */
  const bad = [];
  for (const entry of entries) {
    if (hasReservedComponentUnderRoots(entry?.path, sortedRoots)) {
      bad.push({ path: entry.path, reason: 'windows-reserved-device-name' });
    }
  }
  return bad;
}

/**
 * Push any unrestorable reserved-name records for `requiredPaths` into `skipped` and return a Set
 * of their raw path strings so callers (e.g. `hm config reset`) abort before overwriting files
 * that restore would later reject.
 *
 * @param {string[]} requiredPaths
 * @param {string[]} allowedRoots
 * @param {Array<{ path: string, reason: string }>} skipped
 * @returns {Set<string>}
 */
export function recordUnrestorableRequiredPaths(requiredPaths, allowedRoots, skipped) {
  const bad = findUnrestorableReservedEntries(
    (requiredPaths || []).map((p) => ({ path: p })),
    allowedRoots
  );
  /** @type {Set<string>} */
  const badSet = new Set();
  for (const rec of bad) {
    badSet.add(rec.path);
    skipped.push(rec);
  }
  return badSet;
}

/**
 * Translate a `planRestorePath` error during snapshot restore: on POSIX full-snapshot restores
 * (`targetPath === undefined`), skip Windows reserved device name entries with a reported skip
 * record so remaining files in existing/manual snapshots still recover; when explicitly targeted
 * or on Windows, refuse with `ECONFLICT` (`reason: 'windows-reserved-device-name'`).
 *
 * @param {any} err
 * @param {string} absTarget
 * @param {string | undefined} targetPath
 * @param {Array<{ path: string, reason: string }>} skipped
 * @returns {{ ok: false, code: string, reason?: string, error: string, path: string } | null}
 */
export function handleRestorePlanError(err, absTarget, targetPath, skipped) {
  if (err?.reason === 'windows-reserved-device-name') {
    if (!windows && targetPath === undefined) {
      skipped.push({ path: absTarget, reason: 'windows-reserved-device-name' });
      return null;
    }
    return {
      ok: false,
      code: 'ECONFLICT',
      reason: 'windows-reserved-device-name',
      error: err.message,
      path: absTarget,
    };
  }
  return { ok: false, code: err?.code || 'EIO', error: err.message, path: absTarget };
}

function redactComponentsAndWhole(str, redOpts) {
  const norm = str.replace(/\r\n?/g, '\n');
  const tokens = str.split(/([\\/])/);
  let componentChanged = false;
  for (let i = 0; i < tokens.length; i += 2) {
    const seg = tokens[i];
    if (!seg) continue;
    const redSeg = redactSecretsText(seg, redOpts);
    if (redSeg !== seg.replace(/\r\n?/g, '\n')) {
      tokens[i] = redSeg;
      componentChanged = true;
    }
  }
  const joined = componentChanged ? tokens.join('') : str;
  const whole = redactSecretsText(joined, redOpts);
  const changed = componentChanged || whole !== norm;
  return { text: whole, changed };
}

/**
 * Redact credentials and bidi/C1 controls across BOTH individual path components (so filenames like
 * `API_KEY=secret` after `/` are caught) AND the complete path, distinguishing benign `\r` -> `\n`
 * normalization from actual redaction so POSIX filenames `a\rb` and `a\nb` stay distinct in JSON.
 *
 * @param {unknown} rawVal
 * @param {{ preserveHomePaths?: boolean, singleLine?: boolean }} [opts]
 * @returns {{ path: string, redacted: boolean }}
 */
export function redactBackupPath(rawVal, { preserveHomePaths = true, singleLine = false } = {}) {
  const raw = String(rawVal ?? '');
  const redOpts = { sanitizeUntrustedMetadata: true, preserveHomePaths };
  const pass1 = redactComponentsAndWhole(raw, redOpts);
  const base = pass1.changed ? pass1.text : raw;
  const flat = base.replace(/[\r\n]+/g, ' ');
  const pass2 = redactComponentsAndWhole(flat, redOpts);
  if (singleLine) {
    return { path: pass2.text, redacted: pass1.changed || pass2.changed };
  }
  if (pass2.changed) {
    return { path: pass2.text, redacted: true };
  }
  return { path: pass1.changed ? pass1.text : raw, redacted: pass1.changed };
}

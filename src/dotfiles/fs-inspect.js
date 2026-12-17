import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  isPathInsideDir,
  lstatSafe,
  realpathSafe,
} from '../fs-safe.js';
import {
  AUTH_DIR_SEGMENTS,
  EXCLUDED_DIR_SEGMENTS,
  STATE_OR_HISTORY_DIR_SEGMENTS,
} from '../backup-policy.js';
import {
  MAX_BACKUP_COVERAGE_ENTRIES,
  MAX_DIR_DEPTH,
  MAX_DIR_ENTRIES,
  MAX_DOTFILE_BYTES,
  REDACTION_MARKER_RE,
  STRICT_UTF8_DECODER,
} from './constants.js';
import { isBinaryBuffer } from './deps.js';
import {
  classifyDotfilePathExclusion,
  exactPathKey,
  isPortablePathComponent,
  sha256Hex,
} from './paths.js';
import { resolveApprovedReferent } from './state.js';
import { detectPlaintextSecrets } from './redact.js';

/** @typedef {import('./constants.js').DotfileEntryKind} DotfileEntryKind */
/** @typedef {import('./constants.js').DotfileEnv} DotfileEnv */
/** @typedef {import('./constants.js').DotfileLinkMethod} DotfileLinkMethod */

/**
 * Read a single local regular file safely (bounded size, non-binary, non-symlink optional).
 *
 * @param {string} filePath
 * @param {{ fsOps?: typeof fs, allowSymlink?: boolean, maxBytes?: number }} [opts]
 * @returns {{ ok: true, buffer: Buffer, text: string, sha256: string, sizeBytes: number, mode: number } | { ok: false, reason: string }}
 */
export function readSafeTextFile(filePath, opts = {}) {
  const fsOps = opts.fsOps || fs;
  const maxBytes = opts.maxBytes || MAX_DOTFILE_BYTES;
  const allowSymlink = Boolean(opts.allowSymlink);
  const consts = fsOps.constants || fs.constants;
  const noFollow = !allowSymlink && typeof consts.O_NOFOLLOW === 'number' ? consts.O_NOFOLLOW : 0;
  const nonBlock = typeof consts.O_NONBLOCK === 'number' ? consts.O_NONBLOCK : 0;

  // Without `O_NOFOLLOW` (Windows) the leaf is checked with `lstat` and the opened descriptor must
  // be that same file (device and inode), so a leaf swapped in between is refused.
  let preLstat = null;
  if (!allowSymlink && noFollow === 0) {
    try {
      preLstat = fsOps.lstatSync(filePath);
    } catch (err) {
      return { ok: false, reason: err?.code === 'ENOENT' ? 'not-found' : 'read-error' };
    }
    if (preLstat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
  }

  let fd;
  try {
    fd = fsOps.openSync(filePath, consts.O_RDONLY | noFollow | nonBlock);
  } catch (err) {
    const code = err?.code || '';
    if (!allowSymlink && (code === 'ELOOP' || code === 'EMLINK')) return { ok: false, reason: 'symlink' };
    if (code === 'ENOENT') {
      return { ok: false, reason: allowSymlink && lstatSafe(filePath, fsOps)?.isSymbolicLink() ? 'broken-symlink' : 'not-found' };
    }
    return { ok: false, reason: 'read-error' };
  }
  try {
    // Type, size and bytes all come from this one descriptor: the file that is checked is the file that is read.
    const st = fsOps.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (preLstat && !(preLstat.isFile() && st.dev === preLstat.dev && st.ino === preLstat.ino)) {
      return { ok: false, reason: 'symlink' };
    }
    if (st.size > maxBytes) return { ok: false, reason: 'exceeds-size-cap' };
    // At most the cap plus one byte is read, so a file that grows after `fstat` is refused, not buffered.
    const buf = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(Number(st.size), 0)) + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fsOps.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > maxBytes) return { ok: false, reason: 'exceeds-size-cap' };
    if (total > st.size) return { ok: false, reason: 'read-error' };
    const data = Buffer.from(buf.subarray(0, total));
    if (isBinaryBuffer(data)) return { ok: false, reason: 'binary' };
    // Strict UTF-8: a lossy decode (Windows-1252, UTF-16) would silently change the file that is written.
    try {
      STRICT_UTF8_DECODER.decode(data);
    } catch {
      return { ok: false, reason: 'unsupported-encoding' };
    }
    return {
      ok: true,
      buffer: data,
      text: data.toString('utf8'),
      sha256: sha256Hex(data),
      sizeBytes: data.length,
      mode: Number(st.mode) || 0,
    };
  } catch {
    return { ok: false, reason: 'read-error' };
  } finally {
    try {
      fsOps.closeSync(fd);
    } catch {
      // best-effort close; the read result is already decided
    }
  }
}

/**
 * Walk a directory tree bounded by depth and entry count, returning sorted files and excluded entries.
 * Refuses symlink escapes outside `rootDir`.
 *
 * @param {string} rootDir
 * @param {{ fsOps?: typeof fs, platform?: string, allowInternalSymlinks?: boolean }} [opts]
 * @returns {{ files: Array<{ absPath: string, relPath: string }>, excluded: Array<{ path: string, reason: string }> }}
 */
export function walkSafeDirectory(rootDir, opts = {}) {
  const fsOps = opts.fsOps || fs;
  const platform = opts.platform || process.platform;
  const files = [];
  const excluded = [];
  const absRoot = path.resolve(rootDir);
  const realRoot = realpathSafe(absRoot, fsOps) || absRoot;

  /** @type {Array<{ dir: string, depth: number, rel: string }>} */
  const stack = [{ dir: absRoot, depth: 0, rel: '' }];
  let visited = 0;

  while (stack.length > 0) {
    const { dir, depth, rel: dirRel } = stack.pop();
    if (depth > MAX_DIR_DEPTH) {
      excluded.push({ path: dir, reason: 'max-depth' });
      continue;
    }

    let names;
    try {
      names = fsOps.readdirSync(dir);
    } catch {
      excluded.push({ path: dir, reason: 'read-error' });
      continue;
    }

    names.sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      if (visited >= MAX_DIR_ENTRIES) {
        excluded.push({ path: path.join(dir, name), reason: 'walk-limit' });
        break;
      }
      visited += 1;

      const full = path.join(dir, name);
      // Validate the raw component BEFORE building the POSIX relative path: a literal `\` in a POSIX
      // filename must never be reinterpreted as a separator, and the assembled path must stay contained.
      if (!isPortablePathComponent(name) || !isPathInsideDir(full, absRoot, platform)) {
        excluded.push({ path: full, reason: 'nonportable-path' });
        continue;
      }
      const rel = dirRel ? `${dirRel}/${name}` : name;
      const lower = name.toLowerCase();

      if (AUTH_DIR_SEGMENTS.has(lower)) {
        excluded.push({ path: full, reason: 'protected-auth' });
        continue;
      }
      if (STATE_OR_HISTORY_DIR_SEGMENTS.has(lower)) {
        excluded.push({ path: full, reason: 'sqlite-or-history' });
        continue;
      }
      if (EXCLUDED_DIR_SEGMENTS.has(lower)) {
        excluded.push({ path: full, reason: 'excluded-dir' });
        continue;
      }

      const lst = lstatSafe(full, fsOps);
      if (!lst) {
        excluded.push({ path: full, reason: 'read-error' });
        continue;
      }

      if (lst.isSymbolicLink()) {
        const realChild = realpathSafe(full, fsOps);
        if (!realChild || !isPathInsideDir(realChild, realRoot, platform)) {
          excluded.push({ path: full, reason: 'symlink-escape' });
          continue;
        }
        if (!opts.allowInternalSymlinks) {
          excluded.push({ path: full, reason: 'symlink' });
          continue;
        }
      }

      if (lst.isDirectory()) {
        if (depth < MAX_DIR_DEPTH) {
          stack.push({ dir: full, depth: depth + 1, rel });
        } else {
          excluded.push({ path: full, reason: 'max-depth' });
        }
      } else if (lst.isFile()) {
        // Classify the path below the walked root: a root under `~/backups/...` or `~/logs/...`
        // must not exclude every file by the name of an ancestor directory.
        const pathExcl = classifyDotfilePathExclusion('/' + rel);
        if (pathExcl) {
          excluded.push({ path: full, reason: pathExcl });
          continue;
        }
        files.push({ absPath: full, relPath: rel });
      } else {
        excluded.push({ path: full, reason: 'not-regular-file' });
      }
    }
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { files, excluded };
}

/**
 * Compute a deterministic SHA-256 hash over all text files inside a directory tree,
 * while simultaneously verifying no excluded/binary/secret files are present.
 *
 * With `requireComplete`, ANY entry the walk could not inventory (skipped/excluded directory such
 * as an unexpected `.git`, read error, depth or entry limit, symlink, special file) fails the
 * inspection, so a tree is only linked, copied or declared unchanged when every entry was seen.
 *
 * @param {string} dirPath
 * @param {{ fsOps?: typeof fs, platform?: string, checkSecrets?: boolean, requireComplete?: boolean }} [opts]
 * @returns {{ ok: true, sha256: string, fileCount: number, files: Array<{ absPath: string, relPath: string, sha256: string }> } | { ok: false, reason: string, offendingPath?: string }}
 */
export function inspectAndHashDirectory(dirPath, opts = {}) {
  const fsOps = opts.fsOps || fs;
  const checkSecrets = opts.checkSecrets !== false;
  const walked = walkSafeDirectory(dirPath, opts);

  for (const ex of walked.excluded) {
    if (
      ex.reason === 'protected-auth' ||
      ex.reason === 'sqlite-or-history' ||
      ex.reason === 'symlink-escape' ||
      ex.reason === 'nonportable-path' ||
      ex.reason === 'binary'
    ) {
      return { ok: false, reason: ex.reason, offendingPath: ex.path };
    }
  }
  if (opts.requireComplete && walked.excluded.length > 0) {
    const first = walked.excluded[0];
    return { ok: false, reason: first.reason, offendingPath: first.path };
  }

  const hash = crypto.createHash('sha256');
  const fileHashes = [];
  for (const f of walked.files) {
    const read = readSafeTextFile(f.absPath, { fsOps, allowSymlink: false });
    if (read.ok === false) {
      return { ok: false, reason: read.reason, offendingPath: f.absPath };
    }
    if (checkSecrets && detectPlaintextSecrets(read.text, f.relPath)) {
      return { ok: false, reason: 'secret-content', offendingPath: f.absPath };
    }
    hash.update(f.relPath);
    hash.update('\0');
    hash.update(read.sha256);
    hash.update('\n');
    fileHashes.push({ absPath: f.absPath, relPath: f.relPath, sha256: read.sha256 });
  }

  return {
    ok: true,
    sha256: hash.digest('hex'),
    fileCount: fileHashes.length,
    files: fileHashes,
  };
}

/**
 * Read a host dotfile through its verified physical referent (symlinks resolved and approved first).
 *
 * @param {string} hostPath
 * @param {DotfileEnv} env
 * @param {string[]} approvedRoots
 * @returns {ReturnType<typeof readSafeTextFile>}
 */
export function readHostDotfile(hostPath, env, approvedRoots) {
  const referent = resolveApprovedReferent(hostPath, env, approvedRoots);
  if (referent.ok === false) return { ok: false, reason: referent.reason };
  return readSafeTextFile(referent.realPath, { fsOps: env.fsOps, allowSymlink: false });
}

/**
 * Inspect whether a host target is currently linked to `sourcePath` via symlink, junction,
 * or hash-tracked managed copy, and classify drift/conflicts.
 *
 * @param {{
 *   repoKey: string,
 *   sourcePath: string,
 *   targetPath: string,
 *   kind: DotfileEntryKind,
 *   sha256: string,
 * }} entry
 * @param {any} trackedStateEntry
 * @param {DotfileEnv} env
 * @returns {{
 *   status: 'linked' | 'drifted' | 'missing-target' | 'conflict' | 'broken-link',
 *   method: DotfileLinkMethod | null,
 *   driftKind: 'source-ahead' | 'target-modified' | 'both-modified' | null,
 *   targetHash: string | null,
 * }}
 */
export function inspectTargetLinkState(entry, trackedStateEntry, env) {
  const lst = lstatSafe(entry.targetPath, env.fsOps);
  if (!lst) {
    return { status: 'missing-target', method: null, driftKind: null, targetHash: null };
  }

  const realSource = realpathSafe(entry.sourcePath, env.fsOps) || path.resolve(entry.sourcePath);

  if (lst.isSymbolicLink()) {
    const realTarget = realpathSafe(entry.targetPath, env.fsOps);
    if (!realTarget) {
      return { status: 'broken-link', method: trackedStateEntry?.method || 'symlink', driftKind: null, targetHash: null };
    }
    if (exactPathKey(realTarget, env) === exactPathKey(realSource, env)) {
      const method =
        trackedStateEntry?.method === 'junction'
          ? 'junction'
          : 'symlink';
      return { status: 'linked', method, driftKind: null, targetHash: entry.sha256 };
    }
    return { status: 'conflict', method: null, driftKind: null, targetHash: null };
  }

  // Non-symlink regular file or directory
  let currentTargetHash = null;
  if (entry.kind === 'file' && lst.isFile()) {
    const read = readSafeTextFile(entry.targetPath, { fsOps: env.fsOps, allowSymlink: false });
    if (read.ok) currentTargetHash = read.sha256;
  } else if (entry.kind === 'dir' && lst.isDirectory()) {
    const inspected = inspectAndHashDirectory(entry.targetPath, {
      fsOps: env.fsOps,
      platform: env.platform,
      checkSecrets: false,
      requireComplete: true,
    });
    if (inspected.ok) currentTargetHash = inspected.sha256;
  }

  if (trackedStateEntry && trackedStateEntry.method === 'copy') {
    if (currentTargetHash && currentTargetHash === entry.sha256) {
      return { status: 'linked', method: 'copy', driftKind: null, targetHash: currentTargetHash };
    }
    const sourceChanged = trackedStateEntry.sourceHash && trackedStateEntry.sourceHash !== entry.sha256;
    const targetChanged = trackedStateEntry.targetHash && currentTargetHash !== trackedStateEntry.targetHash;
    const driftKind =
      sourceChanged && targetChanged
        ? 'both-modified'
        : targetChanged
          ? 'target-modified'
          : 'source-ahead';
    return { status: 'drifted', method: 'copy', driftKind, targetHash: currentTargetHash };
  }

  return { status: 'conflict', method: null, driftKind: null, targetHash: currentTargetHash };
}

/**
 * Identity fingerprint of a link/unlink target, taken before the pre-mutation backup and compared
 * again right before the target is replaced or removed. Covers type, device/inode, symlink text,
 * and file size/mtime/content for the target and everything below a directory target.
 *
 * @param {string} targetPath
 * @param {DotfileEnv} env
 * @returns {string | null} `'missing'`, a digest, or `null` when the target cannot be inspected (callers fail closed).
 */
export function fingerprintTarget(targetPath, env) {
  const hash = crypto.createHash('sha256');
  const stack = [{ abs: targetPath, rel: '' }];
  let visited = 0;
  const consts = env.fsOps.constants || fs.constants;
  const openFlags = consts.O_RDONLY | (consts.O_NOFOLLOW || 0) | (consts.O_NONBLOCK || 0);
  while (stack.length > 0) {
    const cur = stack.pop();
    visited += 1;
    if (visited > MAX_BACKUP_COVERAGE_ENTRIES) return null;
    let fd = null;
    try {
      // The entry is opened before it is inspected and file bytes are read through that descriptor,
      // so the bytes that are hashed belong to the inode that is recorded. A failed open (symlink,
      // directory on Windows, special file) only matters for a regular file.
      try {
        fd = env.fsOps.openSync(cur.abs, openFlags);
      } catch {
        // Fail closed below: a regular file without a descriptor returns `null` (uninspectable),
        // and a missing entry is reported by the lstat that follows.
      }
      const lst = env.fsOps.lstatSync(cur.abs);
      const type = lst.isSymbolicLink() ? 'l' : lst.isDirectory() ? 'd' : lst.isFile() ? 'f' : 'o';
      hash.update(`${cur.rel}\0${type}\0${lst.dev}\0${lst.ino}\0`);
      if (type === 'l') {
        hash.update(String(env.fsOps.readlinkSync(cur.abs)));
      } else if (type === 'f') {
        hash.update(`${lst.size}\0${lst.mtimeMs}\0`);
        if (lst.size <= MAX_DOTFILE_BYTES) {
          if (fd === null) return null;
          const fst = env.fsOps.fstatSync(fd);
          if (fst.dev !== lst.dev || fst.ino !== lst.ino) return null;
          hash.update(env.fsOps.readFileSync(fd));
        }
      } else if (type === 'd') {
        const names = env.fsOps.readdirSync(cur.abs).sort();
        for (const name of names.reverse()) {
          stack.push({ abs: path.join(cur.abs, name), rel: cur.rel ? `${cur.rel}/${name}` : name });
        }
      }
      hash.update('\n');
    } catch (err) {
      if (err?.code === 'ENOENT' && cur.rel === '') return 'missing';
      return null;
    } finally {
      if (fd !== null) {
        try {
          env.fsOps.closeSync(fd);
        } catch {
          // best-effort close; the fingerprint bytes were already hashed
        }
      }
    }
  }
  return hash.digest('hex');
}

/**
 * True when linking `entry` would replace a live regular-file config that holds plaintext secrets with a
 * source copy whose secrets were redacted (`[REDACTED]` markers): the secrets would be lost silently.
 *
 * @param {{ kind: string, sourcePath: string, targetPath: string, repoKey: string }} entry
 * @param {DotfileEnv} env
 * @returns {boolean}
 */
export function wouldDropLiveSecrets(entry, env) {
  if (entry.kind !== 'file') return false;
  const source = readSafeTextFile(entry.sourcePath, { fsOps: env.fsOps, allowSymlink: false });
  if (source.ok === false || !REDACTION_MARKER_RE.test(source.text)) return false;
  const live = readSafeTextFile(entry.targetPath, { fsOps: env.fsOps, allowSymlink: false });
  if (live.ok === false || live.sha256 === source.sha256) return false;
  return detectPlaintextSecrets(live.text, entry.repoKey);
}

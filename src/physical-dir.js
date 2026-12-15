// A directory reached without a user-made link or junction, for files staged before a backup (#644).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createdFileId } from './backup-created-file.js';
import { removeVerifiedEntry } from './remove-verified-entry.js';
import { isHardLinkUnavailable, publishNoReplace } from './publish-no-replace.js';

const MAX_SYSTEM_LINK_HOPS = 32;

/** Canonical realpath: non-native on Linux (works on musl without /proc), native on macOS/Windows (stored casing). */
export function realpathPhysical(p) {
  return process.platform === 'linux' ? fs.realpathSync(p) : fs.realpathSync.native(p);
}

/** Walk upward from `absPath` to resolve the closest existing physical ancestor and rejoin missing segments. */
export function resolveClosestPhysicalPath(absPath) {
  const resolved = path.resolve(absPath);
  try { return realpathPhysical(resolved); } catch { /* walk up */ }
  const suffix = [];
  let cur = resolved;
  for (let i = 0; i < 64; i++) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffix.unshift(path.basename(cur));
    cur = parent;
    try { return path.join(realpathPhysical(cur), ...suffix); } catch { /* continue */ }
  }
  return resolved;
}

function samePathIdentity(a, b) {
  return Boolean(a && b) &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.isDirectory() === b.isDirectory() &&
    a.isFile() === b.isFile();
}

/**
 * Expand non-symlink Windows 8.3 / casing ancestors of `absPath` without crossing any symlink or
 * junction, so lexical root checks match 8.3 spellings of an allowed real root.
 */
export function canonicalizeNonLinkPrefix(absPath) {
  const abs = path.resolve(absPath);
  const root = path.parse(abs).root;
  const parts = abs.slice(root.length).split(/[\\/]+/).filter(Boolean);
  let cur = process.platform === 'win32' && /^[a-z]:[\\/]$/.test(root) ? root.toUpperCase() : root;
  for (let i = 0; i < parts.length; i++) {
    const next = path.join(cur, parts[i]);
    let st;
    try {
      st = fs.lstatSync(next, { bigint: true, throwIfNoEntry: false });
    } catch {
      return path.join(cur, ...parts.slice(i));
    }
    if (!st || st.isSymbolicLink() || (i < parts.length - 1 && !st.isDirectory())) {
      return path.join(cur, ...parts.slice(i));
    }
    try {
      const realNext = realpathPhysical(next);
      const rechecked = fs.lstatSync(next, { bigint: true, throwIfNoEntry: false });
      const realSt = fs.lstatSync(realNext, { bigint: true, throwIfNoEntry: false });
      if (!rechecked || rechecked.isSymbolicLink() || !realSt || realSt.isSymbolicLink() ||
          !samePathIdentity(rechecked, st) || !samePathIdentity(realSt, st) ||
          path.dirname(realNext) !== cur) {
        return path.join(cur, ...parts.slice(i));
      }
      cur = realNext;
    } catch {
      return path.join(cur, ...parts.slice(i));
    }
  }
  return cur;
}

/** Canonical path of an existing non-symlink file beneath its resolved parent, without following a final symlink. */
export function canonicalPhysicalLeaf(physicalParentPath) {
  try {
    const st = fs.lstatSync(physicalParentPath, { bigint: true, throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    const realLeaf = realpathPhysical(physicalParentPath);
    const rechecked = fs.lstatSync(physicalParentPath, { bigint: true, throwIfNoEntry: false });
    const realSt = fs.lstatSync(realLeaf, { bigint: true, throwIfNoEntry: false });
    if (!rechecked || rechecked.isSymbolicLink() || !realSt || realSt.isSymbolicLink() ||
        !samePathIdentity(rechecked, st) || !samePathIdentity(realSt, st) ||
        path.dirname(realLeaf) !== path.dirname(physicalParentPath)) {
      return null;
    }
    return realLeaf;
  } catch {
    return null;
  }
}

/** Detect whether `dirPath` resides on a case-insensitive filesystem without writing to disk. */
export function isCaseInsensitiveDir(dirPath) {
  if (process.platform === 'win32') return true;
  let anchor;
  try {
    anchor = fs.lstatSync(dirPath, { bigint: true });
  } catch {
    return false;
  }
  if (!anchor.ino) return false;
  let cur = path.resolve(dirPath);
  for (let i = 0; i < 64; i++) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    let st;
    try {
      st = fs.lstatSync(cur, { bigint: true });
    } catch {
      break;
    }
    if (st.dev !== anchor.dev) break;
    const base = path.basename(cur);
    if (/[a-zA-Z]/.test(base)) {
      const toggled = base.replace(/[a-zA-Z]/, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));
      try {
        const alt = fs.lstatSync(path.join(parent, toggled), { bigint: true, throwIfNoEntry: false });
        return Boolean(alt && alt.dev === st.dev && alt.ino === st.ino);
      } catch {
        return false;
      }
    }
    cur = parent;
  }
  return false;
}

/** A root-owned POSIX link (`/var`, `/tmp` on macOS) is system layout; any other link redirects. */
function redirects(st) {
  return st.isSymbolicLink() && (process.platform === 'win32' || st.uid !== 0);
}

/**
 * The first component of `abs`, from the filesystem root, that is a redirecting link or not a
 * directory. Permitted root-owned system links are expanded and their target components are walked
 * too, so a system link pointing through a user-owned link is still refused (#644).
 */
function firstUnsafeComponent(abs, requireAll) {
  const separator = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  const split = (v) => v.split(separator).filter(Boolean);
  let cur = path.parse(abs).root;
  const pending = split(abs.slice(cur.length));
  let hops = 0;
  while (pending.length > 0) {
    const seg = pending.shift();
    if (seg === '.') continue;
    if (seg === '..') { cur = path.dirname(cur); continue; }
    const next = path.join(cur, seg);
    const st = fs.lstatSync(next, { throwIfNoEntry: false });
    if (!st) return requireAll ? `Directory is missing after it was created (${next})` : null;
    if (redirects(st)) return `Refusing a linked or non-directory path component (${next})`;
    if (st.isSymbolicLink()) {
      if (++hops > MAX_SYSTEM_LINK_HOPS) return `Too many symlink hops in directory path (${next})`;
      const raw = fs.readlinkSync(next);
      if (path.isAbsolute(raw)) {
        const root = path.parse(raw).root;
        cur = root;
        pending.unshift(...split(raw.slice(root.length)));
      } else {
        pending.unshift(...split(raw));
      }
      continue;
    }
    if (!st.isDirectory()) return `Refusing a linked or non-directory path component (${next})`;
    cur = next;
  }
  return null;
}

/**
 * Create `dir` (0700) only when every existing component from the filesystem root is a real
 * directory, then check the whole chain again, so nothing is created or staged through a link.
 * Node has no `mkdirat`: a process that swaps an ancestor between two checks can still redirect
 * one create. Such a process needs write access to the ancestor, which in a user's profile means it
 * runs as that user; callers check the chain again after they stage a file (`isPhysicalDir`).
 *
 * @param {string} dir
 * @returns {{ ok: boolean, error?: string }}
 * @feature config-writes
 * @boundary Walks every existing path component from the filesystem root with lstat and refuses user-made symlinks and junctions before it creates the directory with mkdir (0700), then re-checks the full chain.
 */
export function ensurePhysicalDir(dir) {
  const abs = path.resolve(dir);
  const before = firstUnsafeComponent(abs, false);
  if (before) return { ok: false, error: before };
  fs.mkdirSync(abs, { recursive: true, mode: 0o700 });
  const after = firstUnsafeComponent(abs, true);
  return after ? { ok: false, error: after } : { ok: true };
}

/** True when every component of `dir` from the filesystem root is a real directory now. */
export function isPhysicalDir(dir) {
  return firstUnsafeComponent(path.resolve(dir), true) === null;
}

/**
 * `p` with its leaf (when existing and non-symlink) or nearest existing ancestor resolved to the
 * canonical physical path, so case aliases match and retargeted directories compare unequal.
 * Returns null when unresolvable (including permission errors).
 */
export function physicalPath(p) {
  const abs = path.resolve(p);
  try {
    const leaf = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (leaf && !leaf.isSymbolicLink()) return realpathPhysical(abs);
  } catch {
    return null;
  }
  const tail = [path.basename(abs)];
  let cur = path.dirname(abs);
  while (cur) {
    try {
      return path.join(realpathPhysical(cur), ...tail);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return null;
      // A dangling link is unresolvable, not a missing directory to create later.
      try {
        if (fs.lstatSync(cur, { throwIfNoEntry: false })) return null;
      } catch {
        return null;
      }
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
  return null;
}

/**
 * Verify that a previously pinned existing physical ancestor directory still exists at the same
 * path, is still a real directory (never a symlink), and still has the same `(dev, ino)` identity.
 *
 * @param {{ path: string, dev: bigint, ino: bigint } | null | undefined} ancestor
 * @returns {boolean}
 */
export function matchesPinnedAncestor(ancestor) {
  if (!ancestor || typeof ancestor.path !== 'string') return true;
  try {
    const st = fs.lstatSync(ancestor.path, { bigint: true, throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
    if (realpathPhysical(ancestor.path) !== ancestor.path) return false;
    if (st.dev !== ancestor.dev || (ancestor.ino !== 0n && st.ino !== ancestor.ino)) return false;
    return true;
  } catch {
    return false;
  }
}

function matchesStagedFile(heldPath, stat, expectedSha256) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(heldPath, flags);
    const cur = fs.fstatSync(fd, { bigint: true });
    if (!cur.isFile() || cur.dev !== stat.dev || cur.ino !== stat.ino || cur.size !== stat.size) return false;
    if (!fs.constants.O_NOFOLLOW) {
      const lst = fs.lstatSync(heldPath, { bigint: true });
      if (lst.isSymbolicLink() || lst.dev !== cur.dev || lst.ino !== cur.ino) return false;
    }
    if (!expectedSha256) return true;
    const hash = crypto.createHash('sha256').update(fs.readFileSync(fd)).digest('hex');
    return hash === expectedSha256;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore close error */ } }
  }
}

function removePinnedNoLink(filePath, stat, expectedSha256) {
  let sibling;
  let source;
  let captured = false;
  try {
    const parent = realpathPhysical(path.dirname(filePath));
    source = path.join(parent, path.basename(filePath));
    // Same-parent sibling name so publishNoReplace works for both capture and recovery on exFAT.
    sibling = path.join(parent, `.hm-cleanup-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
    publishNoReplace(source, sibling);
    captured = true;
    if (!matchesStagedFile(sibling, stat, expectedSha256)) {
      throw Object.assign(new Error('Entry changed during removal.'), { code: 'ECONFLICT' });
    }
    fs.unlinkSync(sibling);
    return { ok: true };
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true };
    if (captured && sibling && source) {
      try {
        publishNoReplace(sibling, source);
      } catch {
        return { ok: false, error: `Removal stopped; captured entry kept at ${path.basename(sibling)}.` };
      }
    }
    return { ok: false, error: err?.message || 'Could not remove staged file.' };
  }
}

/**
 * Move `filePath` aside via `removeVerifiedEntry` (or same-parent `publishNoReplace` on volumes
 * without hard links), unlink only when `dev`/`ino`/`size`/`sha256` still match, and close any
 * open POSIX inode-pinning descriptor (`heldFd`) in `finally` after cleanup completes.
 */
export function removePinnedFile(filePath, stat, expectedSha256 = null, heldFd = undefined) {
  try {
    const res = removeVerifiedEntry(filePath, (heldPath) => matchesStagedFile(heldPath, stat, expectedSha256));
    if (res.ok || res.code === 'ENOENT') return { ok: true };
    if (isHardLinkUnavailable(res.code)) return removePinnedNoLink(filePath, stat, expectedSha256);
    return { ok: false, error: res.error || 'Could not remove staged file.' };
  } finally {
    if (heldFd !== undefined) {
      try { fs.closeSync(heldFd); } catch { /* ignore close error */ }
    }
  }
}

/**
 * Re-verify a staged record's physical directory chain, regular-file identity (`dev`/`ino`/`size`),
 * and SHA-256 content hash via a non-following descriptor read before committing a mutation (#837).
 *
 * @param {string} dir
 * @param {{ filePath?: string, pinnedDir?: string, stat?: { dev: bigint, ino: bigint, size: bigint }, sha256?: string } | null | undefined} staged
 * @returns {{ ok: boolean, error?: string }}
 */
export function verifyStagedFile(dir, staged) {
  if (!staged?.filePath || !staged?.stat || !staged?.sha256) {
    return { ok: false, error: 'staged PATH record metadata is missing' };
  }
  try {
    if (!isPhysicalDir(dir) || (staged.pinnedDir && realpathPhysical(dir) !== staged.pinnedDir)) {
      return { ok: false, error: 'the config directory changed before the User PATH was written' };
    }
  } catch {
    return { ok: false, error: 'the config directory changed before the User PATH was written' };
  }
  if (!matchesStagedFile(staged.filePath, staged.stat, staged.sha256)) {
    return { ok: false, error: 'the staged PATH record changed or vanished before the User PATH was written' };
  }
  return { ok: true };
}

/**
 * Stage a private (0600) record directly via `O_CREAT | O_EXCL | O_NOFOLLOW` inside a verified
 * physical directory, pinning its kernel `dev`/`ino`, `size`, `fileId`, and `sha256` on the open
 * descriptor. On POSIX, the descriptor stays open (`fd`) until `removePinnedFile` finishes so the
 * filesystem cannot recycle the inode during the asynchronous backup (#644).
 */
export function stageInPhysicalDir(dir, name, payload) {
  const checked = ensurePhysicalDir(dir);
  if (!checked.ok) return { ok: false, error: checked.error };
  const pinnedDir = realpathPhysical(dir);
  const filePath = path.join(pinnedDir, name);
  const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0);
  const sha256 = crypto.createHash('sha256').update(payload).digest('hex');
  let fd;
  let stat;
  let statNum;
  let handedOff = false;
  try {
    if (!isPhysicalDir(dir) || realpathPhysical(dir) !== pinnedDir) {
      return { ok: false, error: 'the config directory changed while the PATH record was written' };
    }
    fd = fs.openSync(filePath, flags, 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
    stat = fs.fstatSync(fd, { bigint: true });
    statNum = fs.fstatSync(fd);
    if (!stat.isFile()) throw Object.assign(new Error('Staged path is not a regular file'), { code: 'ECONFLICT' });
    if (process.platform === 'win32') {
      // Windows refuses rename/unlink while an open handle lacks FILE_SHARE_DELETE; rely on dev/ino/size/sha256.
      fs.closeSync(fd);
      fd = undefined;
    }
    if (!isPhysicalDir(dir) || realpathPhysical(dir) !== pinnedDir) {
      const cleanup = removePinnedFile(filePath, stat, sha256, fd);
      fd = undefined;
      const note = cleanup.ok ? '' : ` (staged file retained at ${filePath}: ${cleanup.error})`;
      return { ok: false, error: `the config directory changed while the PATH record was written${note}` };
    }
    const expectedFileIds = { [path.resolve(filePath)]: { id: createdFileId(statNum), sha256 } };
    handedOff = true;
    return { ok: true, filePath, pinnedDir, stat, sha256, fd, expectedFileIds };
  } catch (err) {
    if (stat) {
      removePinnedFile(filePath, stat, sha256, fd);
      fd = undefined;
    } else if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore close error */ }
      fd = undefined;
    }
    return { ok: false, error: err?.message || String(err) };
  } finally {
    if (!handedOff && fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore close error */ }
    }
  }
}

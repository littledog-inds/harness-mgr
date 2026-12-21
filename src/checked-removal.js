// Identity-checked deletion of leftover artifacts and skill trees (#259): split from auto-backup.js (#644).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isWslInteropDir } from './inventory-cache.js';

const MAX_IDENTITY_ENTRIES = 100_000;
const WSL_WIN_FS_TYPES = new Set(['drvfs', '9p', 'v9fs']);

/**
 * Read and parse mountpoints from `/proc/mounts` (or injected text for tests).
 * Returns `{ ok: false, windowsMounts: [], allMounts: [] }` when the mount table cannot be read
 * so Linux/WSL callers fail closed.
 *
 * @param {string | null} [mountsText]
 * @param {string} [mountsPath]
 * @returns {{ ok: boolean, windowsMounts: string[], allMounts: string[] }}
 */
function readLinuxMountTable(mountsText = null, mountsPath = '/proc/mounts') {
  let raw = mountsText;
  if (raw === null) {
    try {
      raw = fs.readFileSync(mountsPath, 'utf8');
    } catch {
      return { ok: false, windowsMounts: [], allMounts: [] };
    }
  }
  /** @type {string[]} */
  const windowsMounts = [];
  /** @type {string[]} */
  const allMounts = [];
  for (const line of String(raw || '').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [src, rawMp, fsType, opts] = parts;
    // Unescape octal escapes in `/proc/mounts` (e.g. `\040` for spaces).
    const mp = rawMp.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
    if (!mp) continue;
    const normMp = mp === '/' ? '/' : mp.replace(/\/+$/, '');
    allMounts.push(normMp);
    const isWinMount =
      WSL_WIN_FS_TYPES.has(fsType) ||
      src === 'drvfs' ||
      /^[a-zA-Z]:[\\/]/.test(src) ||
      `,${opts},`.includes(',aname=drvfs');
    if (isWinMount) windowsMounts.push(normMp);
  }
  return { ok: true, windowsMounts, allMounts };
}

/**
 * Parse Windows-backed mountpoints from `/proc/mounts` (or injected text for tests).
 * @param {string | null} [mountsText]
 * @returns {string[]}
 */
export function parseWslWindowsMounts(mountsText = null) {
  return readLinuxMountTable(mountsText).windowsMounts;
}

/**
 * True when `targetPath` is itself a Linux mountpoint OR contains any mounted subtree
 * (including same-device native Linux bind mounts whose `st.dev` matches the parent).
 * Fails closed (`true`) when `/proc/mounts` is unreadable on Linux/WSL.
 *
 * @param {string} targetPath
 * @param {{ isWsl?: boolean, mountsText?: string | null, mountsPath?: string }} [opts]
 * @returns {boolean}
 */
export function hasDescendantOrSelfLinuxMount(targetPath, opts = {}) {
  const wslMode = typeof opts.isWsl === 'boolean' ? opts.isWsl : process.env.HM_WSL_BRIDGED === '1';
  const checkLinux = process.platform === 'linux' || wslMode || opts.mountsText != null || opts.mountsPath != null;
  if (!checkLinux || typeof targetPath !== 'string' || !targetPath) return false;
  const table = readLinuxMountTable(opts.mountsText ?? null, opts.mountsPath || '/proc/mounts');
  if (!table.ok) return true;
  const real = resolveThroughExistingAncestor(targetPath);
  if (real === null) return true;
  const norm = real === '/' ? '/' : real.replace(/\/+$/, '');
  for (const mp of table.allMounts) {
    if (mp === norm || mp.startsWith(`${norm}/`)) return true;
  }
  return false;
}

/**
 * Resolve `targetPath` through `realpathSync`, walking up to the nearest existing ancestor
 * and following multi-hop symlink chains fully when `targetPath` does not exist yet.
 * Returns `null` on symlink loops or unreadable ancestors so callers fail closed.
 * @param {string} targetPath
 * @returns {string | null}
 */
function resolveThroughExistingAncestor(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch (err) {
    if (err?.code && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') return null;
  }
  let cur = path.resolve(targetPath);
  /** @type {string[]} */
  const tail = [];
  let hops = 0;
  for (let steps = 0; steps < 256; steps++) {
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        if (++hops > 40) return null;
        const linkTarget = fs.readlinkSync(cur);
        let parentDir = path.dirname(cur);
        try {
          parentDir = fs.realpathSync(parentDir);
        } catch {
          // Parent itself may be dangling; keep lexical parent and continue resolving.
        }
        cur = path.isAbsolute(linkTarget) ? path.resolve(linkTarget) : path.resolve(parentDir, linkTarget);
        try {
          return path.join(fs.realpathSync(cur), ...tail);
        } catch (err) {
          if (err?.code && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') return null;
        }
        continue;
      }
      return path.join(fs.realpathSync(cur), ...tail);
    } catch (err) {
      if (err?.code && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  return null;
}

/**
 * True when `targetPath` lies on a Windows-backed WSL mount OR (unless `checkSubtree: false`)
 * contains a Windows-backed mount mounted anywhere underneath it (e.g., a bind mount inside a `.broken-*` tree).
 * Fails closed (`true`) in WSL mode when `/proc/mounts` is unreadable.
 *
 * @param {string} targetPath
 * @param {{ isWsl?: boolean, mountsText?: string | null, mountsPath?: string, checkSubtree?: boolean }} [opts]
 * @returns {boolean}
 */
export function isPathOrSubtreeWindowsMountInWsl(targetPath, opts = {}) {
  const wslMode = typeof opts.isWsl === 'boolean' ? opts.isWsl : process.env.HM_WSL_BRIDGED === '1';
  if (!wslMode || typeof targetPath !== 'string' || !targetPath) return false;
  if (isWslInteropDir(targetPath, { isWsl: true })) return true;
  const real = resolveThroughExistingAncestor(targetPath);
  if (real === null) return true;
  if (isWslInteropDir(real, { isWsl: true })) return true;
  const mountTable = readLinuxMountTable(opts.mountsText ?? null, opts.mountsPath || '/proc/mounts');
  if (!mountTable.ok) return true;
  const checkSubtree = opts.checkSubtree !== false;
  const norm = real === '/' ? '/' : real.replace(/\/+$/, '');
  for (const mp of mountTable.windowsMounts) {
    if (norm === mp || mp === '/' || norm.startsWith(`${mp}/`) || (checkSubtree && mp.startsWith(`${norm}/`))) {
      return true;
    }
  }
  return false;
}

/**
 * True when `absTarget` (or any existing directory component from `absRoot` down to `absTarget`,
 * e.g. a `.github` bind mount inside a WSL project) resolves onto a Windows-backed WSL mount.
 *
 * @param {string} absRoot
 * @param {string} absTarget
 * @param {{ isWsl?: boolean, mountsText?: string | null }} [opts]
 * @returns {boolean}
 */
export function isProjectPathWindowsMountInWsl(absRoot, absTarget, opts = {}) {
  const wslMode = typeof opts.isWsl === 'boolean' ? opts.isWsl : process.env.HM_WSL_BRIDGED === '1';
  if (!wslMode) return false;
  let mountsText = opts.mountsText ?? null;
  if (mountsText === null) {
    try {
      mountsText = fs.readFileSync('/proc/mounts', 'utf8');
    } catch {
      return true;
    }
  }
  if (isPathOrSubtreeWindowsMountInWsl(absRoot, { isWsl: true, mountsText, checkSubtree: false })) {
    return true;
  }
  const rel = path.relative(absRoot, absTarget);
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = absRoot;
  for (let i = 0; i < segments.length; i++) {
    const isLeaf = i === segments.length - 1;
    cur = path.join(cur, segments[i]);
    let exists = false;
    try {
      fs.lstatSync(cur);
      exists = true;
    } catch {
      exists = false;
    }
    if (isPathOrSubtreeWindowsMountInWsl(cur, { isWsl: true, mountsText, checkSubtree: exists && isLeaf })) {
      return true;
    }
    if (!exists) break;
  }
  return false;
}

/** Which object sits at a path; files also pin size and mtime so a rewrite is noticed. */
function entryIdentity(st) {
  return st.isDirectory() ? `d:${st.dev}:${st.ino}` : `f:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
}

/**
 * Fingerprint of a path and, for a directory, everything under it. Symlinks are described, never
 * followed. Null when missing, unreadable, or too large to check.
 */
export async function treeIdentity(root, listed = null) {
  const hash = crypto.createHash('sha256');
  const stack = [root];
  let seen = 0;
  /** @type {bigint | null} */
  let rootDev = null;
  try {
    while (stack.length > 0) {
      const p = stack.pop();
      if (++seen > MAX_IDENTITY_ENTRIES) return null;
      if (seen % 500 === 0) await new Promise((resolve) => setImmediate(resolve));
      const st = fs.lstatSync(p, { bigint: true });
      if (rootDev === null) rootDev = st.dev;
      else if (st.dev !== rootDev) return null; // Never cross a mount boundary (e.g. Windows bind mount inside a broken dir).
      listed?.push({ path: p, isDirectory: st.isDirectory(), id: entryIdentity(st) });
      // ctime catches rewrites that keep the size and restore the mtime.
      hash.update(`${p}\0${st.dev}:${st.ino}:${st.mode}:${st.size}:${st.mtimeNs}:${st.ctimeNs}\0`);
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(p).sort()) stack.push(path.join(p, name));
      }
    }
  } catch {
    return null;
  }
  return hash.digest('hex');
}

/**
 * Remove exactly the listed entries, children first, with non-recursive `rmdir`: anything added
 * after the check keeps its directory (ENOTEMPTY) instead of being deleted unseen. Immediately
 * before each deletion the entry and every ancestor must still be the object that was checked, so
 * a swapped-in link is never followed.
 * @param {{ path: string, isDirectory: boolean, id: string }[]} listed Parents precede their children.
 * @feature backup-store
 * @boundary Deletes only the listed, identity-checked entries with unlink and non-recursive rmdir; never follows a link.
 */
export function removeListedTree(listed, opts = {}) {
  if (!Array.isArray(listed) || listed.length === 0) return;
  const extractDev = (/** @type {string} */ id) => String(id || '').split(':')[1] || '';
  const rootDev = extractDev(listed[0].id);
  for (const entry of listed) {
    if (extractDev(entry.id) !== rootDev) {
      throw Object.assign(new Error(`Refused to delete across mount boundary: ${entry.path}`), { code: 'EXDEV' });
    }
  }
  const rootPath = listed[0].path;
  if (
    isPathOrSubtreeWindowsMountInWsl(rootPath, opts) ||
    isPathOrSubtreeWindowsMountInWsl(path.dirname(rootPath), { ...opts, checkSubtree: false })
  ) {
    throw Object.assign(new Error(`Refused to delete Windows-backed WSL path: ${rootPath}`), { code: 'EACCES' });
  }
  if (hasDescendantOrSelfLinuxMount(rootPath, opts)) {
    throw Object.assign(new Error(`Refused to delete mounted path or subtree: ${rootPath}`), { code: 'EXDEV' });
  }
  const checked = new Map(listed.map((e) => [e.path, e.id]));
  const verify = (p) => {
    if (entryIdentity(fs.lstatSync(p, { bigint: true })) !== checked.get(p)) {
      throw Object.assign(new Error(`Stopped: ${p} changed after it was checked`), { code: 'ECHANGED' });
    }
  };
  for (let i = listed.length - 1; i >= 0; i--) {
    const { path: target, isDirectory } = listed[i];
    for (let p = target; checked.has(p); p = path.dirname(p)) verify(p);
    if (isDirectory) fs.rmdirSync(target);
    else fs.unlinkSync(target);
  }
}

/**
 * Synchronously fingerprint and remove a single leftover artifact or directory tree without
 * crossing mount boundaries or deleting anything on a Windows-backed WSL mount.
 *
 * @param {string} targetPath
 * @param {{ isDirectory?: boolean, isWsl?: boolean, mountsText?: string | null, mountsPath?: string }} [opts]
 */
export function removeArtifactCheckedSync(targetPath, opts = {}) {
  const wslMode = typeof opts.isWsl === 'boolean' ? opts.isWsl : process.env.HM_WSL_BRIDGED === '1';
  if (process.platform === 'win32' && !wslMode) {
    fs.rmSync(targetPath, { recursive: Boolean(opts.isDirectory), force: true });
    return;
  }
  if (
    wslMode &&
    (isPathOrSubtreeWindowsMountInWsl(targetPath, { isWsl: true, mountsText: opts.mountsText, mountsPath: opts.mountsPath }) ||
      isPathOrSubtreeWindowsMountInWsl(path.dirname(targetPath), { isWsl: true, mountsText: opts.mountsText, mountsPath: opts.mountsPath, checkSubtree: false }))
  ) {
    throw Object.assign(new Error('Refused to delete Windows-backed path from WSL'), { code: 'EACCES' });
  }
  let rootStat;
  try {
    rootStat = fs.lstatSync(targetPath, { bigint: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (opts.isDirectory === false && rootStat.isDirectory()) {
    throw Object.assign(new Error(`Refused to recursively remove directory as file: ${targetPath}`), { code: 'EISDIR' });
  }
  if (!rootStat.isDirectory()) {
    fs.rmSync(targetPath, { recursive: false, force: true });
    return;
  }
  if (hasDescendantOrSelfLinuxMount(targetPath, { isWsl: wslMode, mountsText: opts.mountsText, mountsPath: opts.mountsPath })) {
    throw Object.assign(new Error(`Refused to delete mounted path or subtree: ${targetPath}`), { code: 'EXDEV' });
  }
  const rootDev = rootStat.dev;
  /** @type {{ path: string, isDirectory: boolean, id: string }[]} */
  const listed = [];
  const stack = [targetPath];
  while (stack.length > 0) {
    const p = /** @type {string} */ (stack.pop());
    if (listed.length >= MAX_IDENTITY_ENTRIES) {
      throw Object.assign(new Error(`Refused to remove oversized tree: ${targetPath}`), { code: 'E2BIG' });
    }
    const st = p === targetPath ? rootStat : fs.lstatSync(p, { bigint: true });
    if (st.dev !== rootDev) {
      throw Object.assign(new Error(`Refused to delete across mount boundary: ${p}`), { code: 'EXDEV' });
    }
    listed.push({ path: p, isDirectory: st.isDirectory(), id: entryIdentity(st) });
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p).sort()) stack.push(path.join(p, name));
    }
  }
  removeListedTree(listed, { isWsl: wslMode, mountsText: opts.mountsText });
}

/**
 * Delete exactly the checked items (re-planning could pick an unchecked file), comparing each one
 * with its pre-backup identity immediately before removing it. A null identity proves nothing.
 * @param {any[]} items
 * @param {Map<string, string | null>} before
 * @param {(list: any[]) => { removedCount: number, freedBytes: number, errors: any[] }} remove
 * @param {AbortSignal | null} [signal]
 * @feature backup-store
 * @boundary Deletes leftover artifacts only when each still matches the identity recorded before its backup.
 */
export async function removeCheckedArtifacts(items, before, remove, signal = null) {
  const total = { removedCount: 0, freedBytes: 0, errors: [], changed: [], removedPaths: [] };
  for (const item of items) {
    const expected = before.get(item.path);
    const listed = [];
    const matches = Boolean(expected) && (await treeIdentity(item.path, listed)) === expected;
    // The scan yields: Ctrl+C may have arrived during it.
    if (signal?.aborted) break;
    if (!matches) {
      total.changed.push(item.path);
      continue;
    }
    let res;
    if (item.isDirectory) {
      try {
        removeListedTree(listed);
        res = { removedCount: 1, freedBytes: item.sizeBytes || 0, errors: [], removedPaths: [item.path] };
      } catch (err) {
        res = { removedCount: 0, freedBytes: 0, errors: [{ path: item.path, error: err.message, code: err.code, type: item.type }], removedPaths: [] };
      }
    } else {
      res = remove([item]);
    }
    total.removedCount += res.removedCount;
    total.freedBytes += res.freedBytes;
    total.errors.push(...res.errors);
    if (Array.isArray(res.removedPaths)) {
      total.removedPaths.push(...res.removedPaths);
    } else if (res.removedCount > 0 && (!Array.isArray(res.errors) || res.errors.length === 0)) {
      total.removedPaths.push(item.path);
    }
  }
  return total;
}

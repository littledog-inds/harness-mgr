import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  isPathInsideDir,
  lstatSafe,
  realpathSafe,
} from '../fs-safe.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import { classifyPolicyPathExclusion } from '../backup-policy.js';

/** @typedef {import('./constants.js').DotfileEnv} DotfileEnv */

/**
 * Strictly classify whether a path is excluded from dotfiles export/linking.
 * Returns a non-null exclusion reason string if excluded, or `null` if path-level checks pass.
 *
 * @param {string} filePath
 * @returns {string | null}
 */
export function classifyDotfilePathExclusion(filePath) {
  return classifyPolicyPathExclusion(filePath, { excludeDotfilesManifest: true });
}

/**
 * Convenience boolean wrapper around `classifyDotfilePathExclusion`.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function isExcludedDotfilePath(filePath) {
  return classifyDotfilePathExclusion(filePath) !== null;
}

/**
 * Compute SHA-256 hex digest of a Buffer or UTF-8 string.
 *
 * @param {Buffer | string} content
 * @returns {string}
 */
export function sha256Hex(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

/**
 * Convert a relative path to normalized POSIX forward-slash form.
 *
 * @param {string} p
 * @returns {string}
 */
export function toPosixRel(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

/**
 * Validate a relative path contains no traversal segments, drive prefixes, or NUL bytes.
 *
 * @param {string} rel
 * @returns {boolean}
 */
export function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0')) return false;
  if (/^[A-Za-z]:/.test(rel) || rel.startsWith('/') || rel.startsWith('\\')) return false;
  const parts = rel.split(/[\\/]+/);
  return parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

/**
 * Whether a single directory-entry name is portable: no separators (a literal `\\` is a legal
 * filename character on POSIX and must never be reinterpreted as a separator), no `.`/`..`, no NUL.
 *
 * @param {string} name
 * @returns {boolean}
 */
export function isPortablePathComponent(name) {
  return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !/[\\/\0]/.test(name);
}

/**
 * Exact identity key of a filesystem path. Unlike `normalizeFsPath` it keeps the name as it is on
 * disk: POSIX allows trailing spaces and quotes in a filename, so `note.md` and `note.md ` are two
 * files. Windows keys are lower-cased (case-insensitive filesystem).
 *
 * @param {string} p
 * @param {DotfileEnv} env
 * @returns {string}
 */
export function exactPathKey(p, env) {
  const resolved = path.resolve(String(p));
  return env.isWin ? resolved.toLowerCase() : resolved;
}

/**
 * Resolve the physical location of `p`: the realpath of its nearest existing ancestor joined with
 * the not-yet-existing remainder. Returns `null` when an existing component cannot be resolved
 * (for example a dangling symlink), so callers fail closed.
 *
 * @param {string} p
 * @param {typeof fs} [fsOps]
 * @returns {string | null}
 */
export function resolvePhysicalPath(p, fsOps = fs) {
  let cur = path.resolve(p);
  const tail = [];
  for (;;) {
    const real = realpathSafe(cur, fsOps);
    if (real) return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    if (lstatSafe(cur, fsOps)) return null;
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(p);
    tail.push(path.basename(cur));
    cur = parent;
  }
}

/**
 * Physical location of a path whose leaf is created, replaced or removed (the leaf itself is never followed).
 *
 * @param {string} targetPath
 * @param {typeof fs} [fsOps]
 * @returns {string | null}
 */
export function resolvePhysicalLeafPath(targetPath, fsOps = fs) {
  const abs = path.resolve(targetPath);
  const physParent = resolvePhysicalPath(path.dirname(abs), fsOps);
  return physParent ? path.join(physParent, path.basename(abs)) : null;
}

/**
 * Whether `candidate` stays inside `rootDir` both lexically and physically (parent symlinks resolved).
 *
 * @param {string} candidate
 * @param {string} rootDir
 * @param {DotfileEnv} env
 * @returns {boolean}
 */
export function isPhysicallyInsideDir(candidate, rootDir, env) {
  if (!isPathInsideDir(candidate, rootDir, env.platform)) return false;
  const physRoot = resolvePhysicalPath(rootDir, env.fsOps);
  const physLeaf = resolvePhysicalLeafPath(candidate, env.fsOps);
  return Boolean(physRoot && physLeaf && isPathInsideDir(physLeaf, physRoot, env.platform));
}

/**
 * Whether the physical source and physical target are the same path or one contains the other.
 * Unresolvable paths count as overlapping so callers fail closed.
 *
 * @param {string} sourcePath
 * @param {string} targetPath
 * @param {DotfileEnv} env
 * @returns {boolean}
 */
export function physicalPathsOverlap(sourcePath, targetPath, env) {
  const physSource = resolvePhysicalPath(sourcePath, env.fsOps);
  const physTarget = resolvePhysicalLeafPath(targetPath, env.fsOps);
  if (!physSource || !physTarget) return true;
  return (
    isPathInsideDir(physSource, physTarget, env.platform) || isPathInsideDir(physTarget, physSource, env.platform)
  );
}

/**
 * Whether two existing paths are the same physical file (same realpath, or same device and inode).
 *
 * @param {string} a
 * @param {string} b
 * @param {DotfileEnv} env
 * @returns {boolean}
 */
export function isSamePhysicalFile(a, b, env) {
  const realA = realpathSafe(a, env.fsOps);
  const realB = realpathSafe(b, env.fsOps);
  if (!realA || !realB) return false;
  if (exactPathKey(realA, env) === exactPathKey(realB, env)) return true;
  try {
    const stA = env.fsOps.statSync(realA);
    const stB = env.fsOps.statSync(realB);
    return Number(stA.ino) !== 0 && stA.ino === stB.ino && stA.dev === stB.dev;
  } catch {
    return false;
  }
}

/**
 * Check if `candidatePath` is inside any of the allowed local host roots.
 *
 * @param {string} candidatePath
 * @param {DotfileEnv} env
 * @returns {boolean}
 */
export function isWithinHostRoots(candidatePath, env) {
  if (!candidatePath || isRemoteOrWslUncPath(candidatePath)) return false;
  const roots = [env.homeDir, env.configDir, env.xdgConfigHome, env.appData, env.localAppData, env.codexHome].filter(Boolean);
  if (!roots.some((root) => isPathInsideDir(candidatePath, root, env.platform))) return false;
  // Physical check: a symlinked parent (e.g. `~/.claude -> /elsewhere`) must not move the target out of the host roots.
  const physLeaf = resolvePhysicalLeafPath(candidatePath, env.fsOps);
  if (!physLeaf) return false;
  return roots.some((root) => {
    const physRoot = resolvePhysicalPath(root, env.fsOps);
    return Boolean(physRoot) && isPathInsideDir(physLeaf, physRoot, env.platform);
  });
}

/**
 * File mode for an exported or managed copy: keep the owner execute bit of POSIX hooks/scripts
 * (`0o700`), otherwise owner read/write only (`0o600`). Group/other bits are never carried over.
 *
 * @param {number} sourceMode
 * @param {DotfileEnv} env
 * @returns {number}
 */
export function portableCopyMode(sourceMode, env) {
  return !env.isWin && (Number(sourceMode) & 0o100) !== 0 ? 0o700 : 0o600;
}

/**
 * Why a link target must not be created or replaced, or `null` when it is allowed. Checks the
 * lexical target, the PHYSICALLY resolved parent directory and the physical final path against the
 * protected-path exclusions (auth dirs, credential files, state/history), each relative to the host
 * root that contains it. A parent symlink such as `~/.codex -> ~/.ssh` is therefore refused.
 *
 * @param {string} targetPath
 * @param {DotfileEnv} env
 * @returns {string | null}
 */
export function classifyTargetProtection(targetPath, env) {
  const roots = [env.homeDir, env.configDir, env.xdgConfigHome, env.appData, env.localAppData, env.codexHome].filter(Boolean);
  const physRoots = [];
  for (const root of roots) {
    const phys = resolvePhysicalPath(root, env.fsOps);
    if (phys) physRoots.push(phys);
  }
  const physLeaf = resolvePhysicalLeafPath(targetPath, env.fsOps);
  if (!physLeaf) return 'unresolvable-path';
  /** @param {string} candidate @param {string[]} rootList */
  const check = (candidate, rootList) => {
    const root = [...rootList]
      .sort((a, b) => b.length - a.length)
      .find((r) => isPathInsideDir(candidate, r, env.platform));
    if (!root) return 'outside-root';
    const tail = path.relative(root, candidate);
    return tail ? classifyDotfilePathExclusion(path.join(path.sep, tail)) : null;
  };
  return (
    check(path.resolve(targetPath), roots) || check(path.dirname(physLeaf), physRoots) || check(physLeaf, physRoots)
  );
}

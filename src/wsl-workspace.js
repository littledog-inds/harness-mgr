// @ts-check
// Centralized WSL Windows host home (/mnt/<drive>/Users/<name>) workspace guard (#926).
// Prevents WSL from treating the Windows host user profile (default `wsl` launch cwd)
// or non-Git directories under it as a Linux project workspace, while still allowing
// real Git repositories hosted under `/mnt/<drive>/Users/<name>/...`.

import path from 'node:path';
import { IS_WSL, normalizeFsPath } from './platform.js';
import { lstatSafe, realpathSafe } from './fs-safe.js';

const MAX_GIT_ROOT_WALK_DEPTH = 16;

// Exact Windows host home mounted in WSL: /mnt/<drive>/Users/<name>
const WSL_WIN_HOME_EXACT_RE = /^\/mnt\/[a-z]\/users\/[^/]+$/i;
// Windows host home prefix (exact or descendant): /mnt/<drive>/Users/<name>(/...)
const WSL_WIN_HOME_PREFIX_RE = /^(\/mnt\/[a-z]\/users\/[^/]+)(?:\/|$)/i;
// Windows drive mount root or Users parent dir in WSL: /mnt/<drive> or /mnt/<drive>/Users
const WSL_WIN_USERS_OR_DRIVE_RE = /^\/mnt\/[a-z](?:\/users)?$/i;

/**
 * @typedef {{ isSymbolicLink(): boolean, isDirectory(): boolean, isFile(): boolean }} PathStatLike
 * @typedef {{
 *   isWsl?: boolean,
 *   platform?: string,
 *   env?: Record<string, string | undefined> | null,
 *   lstatSync?: (p: string) => PathStatLike,
 *   realpathSync?: (p: string) => string,
 * }} WslWorkspaceOpts
 */

/**
 * Resolve whether the current or simulated execution environment is WSL.
 * @param {WslWorkspaceOpts} [opts]
 * @returns {boolean}
 */
export function isWslEnvironment(opts = {}) {
  if (typeof opts?.isWsl === 'boolean') return opts.isWsl;
  const platform = opts?.platform || process.platform;
  if (platform !== 'linux') return false;
  const env = opts?.env && typeof opts.env === 'object' ? opts.env : null;
  return Boolean(IS_WSL || env?.WSL_DISTRO_NAME || env?.WSL_INTEROP);
}

/**
 * Normalize a POSIX path string for WSL `/mnt/<drive>/Users/<name>` classification
 * without touching the filesystem. Returns `null` for blank or non-POSIX inputs.
 * @param {unknown} dirPath
 * @returns {string | null}
 */
function normalizeWslPosixPath(dirPath) {
  if (typeof dirPath !== 'string') return null;
  const trimmed = dirPath.trim();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (!candidate.startsWith('/')) {
    if (process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(candidate)) return null;
    try {
      candidate = path.posix.resolve(process.cwd(), candidate);
    } catch {
      return null;
    }
    if (!candidate.startsWith('/')) return null;
  }
  const norm = path.posix.normalize(candidate);
  return norm.length > 1 && norm.endsWith('/') ? norm.slice(0, -1) : norm;
}

/**
 * If `dirPath` is `/mnt/<drive>/Users/<name>` or a descendant of it, return the
 * normalized `/mnt/<drive>/Users/<name>` root; otherwise `null`.
 * @param {unknown} dirPath
 * @returns {string | null}
 */
export function getWslWindowsHomeRoot(dirPath) {
  const norm = normalizeWslPosixPath(dirPath);
  if (!norm) return null;
  const m = WSL_WIN_HOME_PREFIX_RE.exec(norm);
  return m ? m[1] : null;
}

/**
 * True when running in WSL and `dirPath` is a Windows host home directory (`/mnt/<drive>/Users/<name>`).
 * @param {unknown} dirPath
 * @param {WslWorkspaceOpts} [opts]
 * @returns {boolean}
 */
export function isWslWindowsHomeDir(dirPath, opts = {}) {
  if (!isWslEnvironment(opts)) return false;
  const norm = normalizeWslPosixPath(dirPath);
  return Boolean(norm && WSL_WIN_HOME_EXACT_RE.test(norm));
}

/**
 * True when an upward ancestor walk inside WSL has reached a Windows host home directory
 * (`/mnt/<drive>/Users/<name>`) or its `/mnt/<drive>/Users` / `/mnt/<drive>` parent, so
 * ancestor scans never bleed Windows host configs into a Linux workspace.
 * @param {unknown} dirPath
 * @param {WslWorkspaceOpts} [opts]
 * @returns {boolean}
 */
export function isWslWindowsHomeBoundary(dirPath, opts = {}) {
  if (!isWslEnvironment(opts)) return false;
  const norm = normalizeWslPosixPath(dirPath);
  if (!norm) return false;
  return WSL_WIN_HOME_EXACT_RE.test(norm) || WSL_WIN_USERS_OR_DRIVE_RE.test(norm);
}

/**
 * Walk upward from `normDir` strictly below `winHomeRoot` to check for an enclosing `.git`
 * directory or worktree `.git` file. Stops before `winHomeRoot` and never follows symlinked
 * `.git` entries or symlinked ancestor directories.
 * @param {string} normDir
 * @param {string} winHomeRoot
 * @param {(p: string) => PathStatLike | null} lstatFn
 * @returns {boolean}
 */
function hasGitRepoBelowWslWindowsHome(normDir, winHomeRoot, lstatFn) {
  const winHomeKey = winHomeRoot.toLowerCase();
  let cur = normDir;
  for (let hop = 0; hop <= MAX_GIT_ROOT_WALK_DEPTH; hop++) {
    if (!cur || cur.toLowerCase() === winHomeKey) return false;
    const curLst = lstatFn(cur);
    if (curLst && curLst.isSymbolicLink()) return false;
    const gitLst = lstatFn(path.posix.join(cur, '.git'));
    if (gitLst && !gitLst.isSymbolicLink() && (gitLst.isDirectory() || gitLst.isFile())) {
      return true;
    }
    const parent = path.posix.dirname(cur);
    if (!parent || parent === cur) return false;
    cur = parent;
  }
  return false;
}

/**
 * True when running inside WSL and `dirPath` should NOT be treated as a Linux project workspace:
 * - `dirPath` is a Windows host home directory (`/mnt/<drive>/Users/<name>`), OR
 * - `dirPath` is under `/mnt/<drive>/Users/<name>` outside any Git repository strictly below it, OR
 * - `dirPath` is a symlink resolving to either of the above.
 *
 * Exact `/mnt/<drive>/Users/<name>` matches short-circuit with zero filesystem I/O.
 *
 * @param {unknown} dirPath
 * @param {WslWorkspaceOpts} [opts]
 * @returns {boolean}
 */
export function isWslWindowsHomeNonWorkspace(dirPath, opts = {}) {
  if (!isWslEnvironment(opts)) return false;
  const norm = normalizeWslPosixPath(dirPath);
  if (!norm) return false;

  const customLstat = typeof opts?.lstatSync === 'function' ? opts.lstatSync : null;
  const lstatFn = customLstat
    ? (/** @type {string} */ p) => {
        try {
          return customLstat(p);
        } catch {
          return null;
        }
      }
    : lstatSafe;

  /** @param {string} candNorm */
  const checkCandidate = (candNorm) => {
    if (WSL_WIN_HOME_EXACT_RE.test(candNorm)) return true;
    const winHomeRoot = getWslWindowsHomeRoot(candNorm);
    if (winHomeRoot) {
      return !hasGitRepoBelowWslWindowsHome(candNorm, winHomeRoot, lstatFn);
    }
    return false;
  };

  if (checkCandidate(norm)) return true;

  // If `norm` itself is a symlink (e.g. ~/winhome -> /mnt/c/Users/example), check its realpath.
  const lst = lstatFn(norm);
  if (lst && lst.isSymbolicLink()) {
    let real = null;
    if (typeof opts?.realpathSync === 'function') {
      try {
        real = opts.realpathSync(norm);
      } catch {
        real = null;
      }
    } else {
      real = realpathSafe(norm);
    }
    const realNorm = normalizeWslPosixPath(real);
    if (realNorm && realNorm !== norm && checkCandidate(realNorm)) return true;
  }
  return false;
}

/**
 * Return `cwd` if it should be scanned as a project workspace, or `null` when it is blank
 * or is a WSL Windows host home non-workspace.
 * @param {string | null | undefined} cwd
 * @param {WslWorkspaceOpts} [opts]
 * @returns {string | null}
 */
export function resolveWorkspaceCwd(cwd, opts = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  if (isWslWindowsHomeNonWorkspace(cwd, opts)) return null;
  return cwd;
}

/**
 * True when `cwd` is a distinct project workspace relative to `homeDir`
 * (non-empty, not equal to `homeDir`, and not a WSL Windows host home non-workspace).
 * @param {string | null | undefined} cwd
 * @param {string | null | undefined} homeDir
 * @param {WslWorkspaceOpts} [opts]
 * @returns {boolean}
 */
export function hasDistinctWorkspaceDir(cwd, homeDir, opts = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) return false;
  if (homeDir && normalizeFsPath(cwd) === normalizeFsPath(homeDir)) return false;
  return !isWslWindowsHomeNonWorkspace(cwd, opts);
}

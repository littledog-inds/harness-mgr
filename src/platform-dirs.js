// @ts-check
import os from 'node:os';
import path from 'node:path';

export const APP_DIR_NAME = 'harness-mgr';
export const LEGACY_APP_DIR_NAME = 'harness-manager';

/**
 * @typedef {{
 *   env?: Record<string, string | undefined> | null,
 *   platform?: string,
 * }} PlatformDirOptions
 */

const WIN_DRIVE_RE = /^[A-Za-z]:$/;

/**
 * Read an environment variable string from `env`.
 * Matches variable names case-insensitively on Windows (`win32`) and case-sensitively on POSIX.
 * An explicit own key with canonical spelling wins (including explicit `''` / `undefined` to clear an inherited key).
 * When `trim` is false, non-blank values are returned verbatim to preserve significant POSIX path spaces.
 *
 * @param {Record<string, string | undefined> | null | undefined} env
 * @param {string} name
 * @param {boolean} [caseInsensitive]
 * @param {{ trim?: boolean }} [options]
 * @returns {string}
 */
export function readPlatformEnvVar(env, name, caseInsensitive = process.platform === 'win32', { trim = true } = {}) {
  if (!env || typeof env !== 'object') return '';
  /** @param {unknown} raw */
  const format = (raw) => {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    return trim ? trimmed : raw;
  };
  if (!caseInsensitive) {
    return format(env[name]);
  }
  if (Object.hasOwn(env, name)) {
    return format(env[name]);
  }
  const target = name.toLowerCase();
  const matches = Object.keys(env)
    .filter((key) => key.toLowerCase() === target)
    .sort();
  for (const key of matches) {
    const val = format(env[key]);
    if (val) return val;
  }
  return '';
}

/**
 * Normalize `{ env, platform }` options into `{ env, isWin, pathMod }`.
 *
 * @param {PlatformDirOptions | null | undefined} [opts]
 * @returns {{ env: Record<string, string | undefined>, isWin: boolean, pathMod: typeof path }}
 */
function normalizeDirOptions(opts) {
  const env = opts && typeof opts === 'object' && opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const platform = opts && typeof opts.platform === 'string' && opts.platform ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const pathMod = platform === process.platform ? path : isWin ? path.win32 : path.posix;
  return { env, isWin, pathMod };
}

/**
 * Resolve explicit home directory from `env` (`HOME` on POSIX; case-insensitive `USERPROFILE` or
 * `HOMEDRIVE`+`HOMEPATH` on Windows), returning `''` when absent (no `os.homedir()` fallback).
 *
 * @param {Record<string, string | undefined> | null | undefined} env
 * @param {boolean} [isWin]
 * @returns {string}
 */
export function resolveExplicitEnvHomeDir(env, isWin = process.platform === 'win32') {
  if (isWin) {
    const userProfile = readPlatformEnvVar(env, 'USERPROFILE', true);
    if (userProfile) return userProfile;
    const homeDrive = readPlatformEnvVar(env, 'HOMEDRIVE', true);
    const homePath = readPlatformEnvVar(env, 'HOMEPATH', true);
    if (WIN_DRIVE_RE.test(homeDrive) && /^[\\/]/.test(homePath)) {
      return `${homeDrive}${homePath}`;
    }
    return '';
  }
  return readPlatformEnvVar(env, 'HOME', false, { trim: false });
}

/**
 * Resolve home directory from `env` (`HOME` on POSIX; case-insensitive `USERPROFILE` or
 * `HOMEDRIVE`+`HOMEPATH` on Windows) before falling back to `os.homedir()`.
 *
 * @param {Record<string, string | undefined> | null | undefined} env
 * @param {boolean} [isWin]
 * @returns {string}
 */
export function resolveEnvHomeDir(env, isWin = process.platform === 'win32') {
  return resolveExplicitEnvHomeDir(env, isWin) || os.homedir();
}

/**
 * @param {PlatformDirOptions} [opts]
 * @returns {string}
 */
function resolveAppConfigBase(opts) {
  const { env, isWin, pathMod } = normalizeDirOptions(opts);
  if (isWin) {
    const localAppData = readPlatformEnvVar(env, 'LOCALAPPDATA', true);
    if (localAppData) return localAppData;
    return pathMod.join(resolveEnvHomeDir(env, true), 'AppData', 'Local');
  }
  const xdgConfigHome = readPlatformEnvVar(env, 'XDG_CONFIG_HOME', false, { trim: false });
  if (xdgConfigHome) return xdgConfigHome;
  return pathMod.join(resolveEnvHomeDir(env, false), '.config');
}

/**
 * @param {PlatformDirOptions} [opts]
 * @returns {string}
 */
function resolveAppCacheBase(opts) {
  const { env, isWin, pathMod } = normalizeDirOptions(opts);
  if (isWin) {
    const localAppData = readPlatformEnvVar(env, 'LOCALAPPDATA', true);
    if (localAppData) return localAppData;
    return pathMod.join(resolveEnvHomeDir(env, true), 'AppData', 'Local');
  }
  const xdgCacheHome = readPlatformEnvVar(env, 'XDG_CACHE_HOME', false, { trim: false });
  if (xdgCacheHome) return xdgCacheHome;
  return pathMod.join(resolveEnvHomeDir(env, false), '.cache');
}

/**
 * Config directory: %LOCALAPPDATA%\harness-mgr on Windows, XDG_CONFIG_HOME/harness-mgr on Linux/macOS.
 *
 * @param {PlatformDirOptions} [opts]
 * @returns {string}
 */
export function getConfigDir(opts) {
  const { pathMod } = normalizeDirOptions(opts);
  return pathMod.join(resolveAppConfigBase(opts), APP_DIR_NAME);
}

/**
 * Default cache directory: %LOCALAPPDATA%\harness-mgr on Windows, XDG_CACHE_HOME/harness-mgr on Linux/macOS.
 *
 * @param {PlatformDirOptions} [opts]
 * @returns {string}
 */
export function getDefaultCacheDir(opts) {
  const { pathMod } = normalizeDirOptions(opts);
  return pathMod.join(resolveAppCacheBase(opts), APP_DIR_NAME);
}

/**
 * Effective cache directory: `HM_CACHE_DIR` when set, else the default.
 *
 * @param {PlatformDirOptions} [opts]
 * @returns {string}
 */
export function getCacheDir(opts) {
  const { env, isWin, pathMod } = normalizeDirOptions(opts);
  const override = readPlatformEnvVar(env, 'HM_CACHE_DIR', isWin);
  return override ? pathMod.resolve(override) : getDefaultCacheDir(opts);
}

/**
 * Legacy pre-rename config directory (%LOCALAPPDATA%\harness-manager or XDG_CONFIG_HOME/harness-manager).
 *
 * @param {PlatformDirOptions} [opts]
 * @returns {string}
 */
export function getLegacyConfigDir(opts) {
  const { pathMod } = normalizeDirOptions(opts);
  return pathMod.join(resolveAppConfigBase(opts), LEGACY_APP_DIR_NAME);
}

/**
 * Legacy pre-rename cache directory (%LOCALAPPDATA%\harness-manager or XDG_CACHE_HOME/harness-manager).
 *
 * @param {PlatformDirOptions} [opts]
 * @returns {string}
 */
export function getLegacyCacheDir(opts) {
  const { pathMod } = normalizeDirOptions(opts);
  return pathMod.join(resolveAppCacheBase(opts), LEGACY_APP_DIR_NAME);
}

/**
 * Trace every filesystem path touched while resolving `inputPath` component-by-component,
 * following symlinks from their resolved physical parent and recording directories traversed
 * before `..` collapses them. Bounded at 64 symlink hops to prevent cycles.
 *
 * @param {{ lstatSync?: Function, readlinkSync?: Function }} fsOps
 * @param {string} inputPath
 * @returns {{ traversedPaths: string[], fileLinkTargets: string[] }}
 */
export function tracePathResolutionSteps(fsOps, inputPath) {
  const isWin = process.platform === 'win32';
  const splitParts = (p) => (isWin ? p.split(/[\\/]+/) : p.split(path.sep)).filter(Boolean);
  const absInput = path.resolve(inputPath);
  const startRoot = path.parse(absInput).root;
  const relStart = path.relative(startRoot, absInput);
  /** @type {string[]} */
  const traversedPaths = [];
  /** @type {string[]} */
  const fileLinkTargets = [];
  const seen = new Set();
  const pushUnique = (arr, p) => {
    const k = isWin ? p.toLowerCase() : p;
    if (arr === traversedPaths) {
      if (seen.has(k)) return;
      seen.add(k);
    }
    arr.push(p);
  };

  let cur = startRoot;
  const queue = splitParts(relStart);
  let hops = 0;
  let broken = false;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      cur = path.dirname(cur);
      pushUnique(traversedPaths, cur);
      continue;
    }
    const next = path.join(cur, seg);
    pushUnique(traversedPaths, next);
    const isFinal = queue.length === 0;
    if (broken || typeof fsOps?.lstatSync !== 'function') {
      if (isFinal) fileLinkTargets.push(next);
      cur = next;
      continue;
    }
    let st;
    try {
      st = fsOps.lstatSync(next);
    } catch {
      broken = true;
      if (isFinal) fileLinkTargets.push(next);
      cur = next;
      continue;
    }
    if (st?.isSymbolicLink?.() && typeof fsOps.readlinkSync === 'function' && hops < 64) {
      if (isFinal) fileLinkTargets.push(next);
      let rawTarget;
      try {
        rawTarget = fsOps.readlinkSync(next);
      } catch {
        broken = true;
        cur = next;
        continue;
      }
      hops++;
      if (path.isAbsolute(rawTarget)) {
        const tRoot = path.parse(rawTarget).root;
        cur = tRoot;
        const targetParts = splitParts(rawTarget.slice(tRoot.length));
        queue.unshift(...targetParts);
      } else {
        const targetParts = splitParts(rawTarget);
        queue.unshift(...targetParts);
      }
      continue;
    }
    if (isFinal) fileLinkTargets.push(next);
    cur = next;
  }

  return { traversedPaths, fileLinkTargets };
}

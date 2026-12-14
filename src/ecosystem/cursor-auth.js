import path from 'node:path';
import { isAbsolutePathAnyPlatform, isRemoteOrWslUncPath } from './shared.js';

/**
 * @param {unknown} val
 * @returns {string}
 */
function trimNonEmpty(val) {
  return typeof val === 'string' ? val.trim() : '';
}

/**
 * Resolve an absolute override directory from an explicit option, caller env, or (only for non-sandboxed host scans) process.env.
 * Ignores relative values per XDG / Windows path safety rules.
 * @param {string | null | undefined} explicitDir
 * @param {string} envKey
 * @param {{ env?: Record<string, string | undefined> | null, isDefaultHomeDir?: boolean, platform?: string | null }} opts
 * @param {string} fallbackDir
 * @returns {string}
 */
function resolveCursorDir(explicitDir, envKey, opts, fallbackDir) {
  const direct = trimNonEmpty(explicitDir);
  if (direct && isAbsolutePathAnyPlatform(direct)) return direct;
  const callerEnv = opts?.env && typeof opts.env === 'object' ? opts.env : null;
  if (callerEnv) {
    let raw = callerEnv[envKey];
    if (raw === undefined && (opts.platform || process.platform) === 'win32') {
      const upper = envKey.toUpperCase();
      const matchedKey = Object.keys(callerEnv).find((k) => k.toUpperCase() === upper);
      if (matchedKey) raw = callerEnv[matchedKey];
    }
    const fromCaller = trimNonEmpty(raw);
    return fromCaller && isAbsolutePathAnyPlatform(fromCaller) ? fromCaller : fallbackDir;
  }
  if (opts?.isDefaultHomeDir === true) {
    const fromHost = trimNonEmpty(process.env[envKey]);
    if (fromHost && isAbsolutePathAnyPlatform(fromHost)) return fromHost;
  }
  return fallbackDir;
}

/**
 * Return platform-specific Cursor desktop globalStorage/state.vscdb paths for presence-only auth detection.
 * Never opens or reads any file; rejects remote/WSL UNC paths.
 *
 * @param {{
 *   home?: string | null,
 *   homeDir?: string | null,
 *   appData?: string | null,
 *   appDataDir?: string | null,
 *   xdgConfigHome?: string | null,
 *   env?: Record<string, string | undefined> | null,
 *   platform?: string | null,
 *   isDefaultHomeDir?: boolean,
 * }} [opts]
 * @returns {string[]}
 */
export function getCursorStateDbPaths(opts = {}) {
  const home = trimNonEmpty(opts.home) || trimNonEmpty(opts.homeDir);
  if (!home) return [];
  const platform = trimNonEmpty(opts.platform) || process.platform;
  const candidates = [];

  if (platform === 'win32') {
    const appData = resolveCursorDir(
      opts.appData || opts.appDataDir,
      'APPDATA',
      opts,
      path.join(home, 'AppData', 'Roaming')
    );
    candidates.push(path.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb'));
  } else if (platform === 'darwin') {
    candidates.push(
      path.join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb')
    );
  } else {
    const defaultXdg = path.join(home, '.config');
    const xdgConfig = resolveCursorDir(opts.xdgConfigHome, 'XDG_CONFIG_HOME', opts, defaultXdg);
    candidates.push(path.join(xdgConfig, 'Cursor', 'User', 'globalStorage', 'state.vscdb'));
    if (xdgConfig !== defaultXdg) {
      candidates.push(path.join(defaultXdg, 'Cursor', 'User', 'globalStorage', 'state.vscdb'));
    }
  }

  const seen = new Set();
  const out = [];
  for (const p of candidates) {
    if (!p || isRemoteOrWslUncPath(p) || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

/**
 * Build presence-only auth configSpec entries for Cursor (`~/.cursor/auth.json` + platform `state.vscdb`).
 *
 * @param {{
 *   home?: string | null,
 *   homeDir?: string | null,
 *   appData?: string | null,
 *   appDataDir?: string | null,
 *   xdgConfigHome?: string | null,
 *   env?: Record<string, string | undefined> | null,
 *   platform?: string | null,
 *   isDefaultHomeDir?: boolean,
 * }} [opts]
 * @returns {Array<{ path: string, label: string, isAuth: boolean }>}
 */
export function getCursorAuthEntries(opts = {}) {
  const home = trimNonEmpty(opts.home) || trimNonEmpty(opts.homeDir);
  if (!home) return [];
  /** @type {Array<{ path: string, label: string, isAuth: boolean }>} */
  const entries = [
    { path: path.join(home, '.cursor', 'auth.json'), label: 'Auth (auth.json)', isAuth: true },
  ];
  for (const dbPath of getCursorStateDbPaths(opts)) {
    entries.push({ path: dbPath, label: 'Desktop State (state.vscdb)', isAuth: true });
  }
  return entries;
}

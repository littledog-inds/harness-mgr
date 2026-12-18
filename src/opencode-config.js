// OpenCode user configs live under XDG_CONFIG_HOME. Project configs live directly in the workspace.
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from './platform.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from './ecosystem/shared.js';

export const DEFAULT_OPENCODE_CONFIG = 'opencode.json';
export const OPENCODE_CONFIG_NAMES = Object.freeze(['opencode.jsonc', DEFAULT_OPENCODE_CONFIG]);

/**
 * Read a trimmed env var, with case-insensitive lookup for plain objects on Windows.
 *
 * @param {Record<string, string | undefined> | null | undefined} env
 * @param {string} key
 * @returns {string}
 */
export function readEnvString(env, key) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[key] === 'string') return env[key].trim();
  if (IS_WIN) {
    const target = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === target && typeof v === 'string') return v.trim();
    }
  }
  return '';
}

/**
 * Ignore relative XDG paths so a workspace cannot supply a global config.
 * Advisor needs the original UNC value to report an unsafe override without probing it.
 * @param {string} home
 * @param {Record<string, string | undefined> | null | undefined} env
 * @param {{ xdgConfigHome?: string | null, reportRemote?: boolean }} [opts]
 */
export function resolveOpenCodeXdgHome(home, env, opts = {}) {
  const raw = (typeof opts?.xdgConfigHome === 'string' && opts.xdgConfigHome.trim()) || readEnvString(env, 'XDG_CONFIG_HOME');
  const fallback = path.join(home, '.config');
  if (isRemoteOrWslUncPath(raw)) return opts.reportRemote ? raw : fallback;
  if (raw === '~') return path.resolve(home);
  if (/^~[\\/]/.test(raw)) return path.resolve(path.join(home, raw.slice(2)));
  return path.isAbsolute(raw) ? path.resolve(raw) : fallback;
}

/**
 * Select by presence, never by parsability. A broken link or access error must not
 * redirect a write to a lower-priority file. Advisor also checks legacy config.json.
 * @param {string} dir
 * @param {string[]} [fallbacks]
 * @param {(candidate: string) => boolean} [exists]
 * @returns {string | undefined}
 */
export function findOpenCodeConfig(dir, fallbacks = [], exists = localEntryPresent) {
  return [...OPENCODE_CONFIG_NAMES, ...fallbacks]
    .map((name) => path.join(dir, name)).find(exists);
}

/** @param {string} candidate */
export function localEntryPresent(candidate) {
  const parent = resolveLocalPathSafe(path.dirname(candidate), { rejectProtectedAuth: false });
  if (!parent.ok || !parent.isDirectory) return false;
  try {
    return Boolean(fs.lstatSync(path.join(parent.path, path.basename(candidate)), { throwIfNoEntry: false }));
  } catch {
    return true; // Unknown entry state. Leave refusal to the guarded reader/writer.
  }
}

/** @param {string} dir */
export function resolveOpenCodeConfigFile(dir) {
  return findOpenCodeConfig(dir) || path.join(dir, DEFAULT_OPENCODE_CONFIG);
}

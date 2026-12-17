import path from 'node:path';
import { getEnvCaseInsensitive } from '../win-system-exe.js';
import { isRemoteOrWslUncPath } from './shared.js';

/**
 * Resolve presence-only candidates. An explicit home never inherits host overrides.
 * The database is separate so it cannot become an auth file or a live JSON probe.
 * @param {string} home
 * @param {{ env?: Record<string, string | undefined>, platform?: string, isDefaultHomeDir?: boolean,
 *   xdgDataHome?: string | null, xdgConfigHome?: string | null }} [opts]
 */
export function getOpenCodeAuthPaths(home, opts = {}) {
  const env = opts.env || (opts.isDefaultHomeDir ? process.env : {});
  const win = (opts.platform || process.platform) === 'win32';
  /** @param {string} key @param {string | null} [explicit] */
  function localOverride(key, explicit) {
    const direct = typeof explicit === 'string' ? explicit.trim() : '';
    const value = direct || (win ? getEnvCaseInsensitive(env, key) : env[key]);
    const raw = typeof value === 'string' ? value.trim() : '';
    return path.isAbsolute(raw) && !isRemoteOrWslUncPath(raw) ? raw : null;
  }

  if (!home || isRemoteOrWslUncPath(home)) return { authFiles: [], database: null, configs: [], home: null };
  const data = localOverride('XDG_DATA_HOME', opts.xdgDataHome) || path.join(home, '.local', 'share');
  const defaultConfig = path.join(home, '.config');
  const config = localOverride('XDG_CONFIG_HOME', opts.xdgConfigHome) || defaultConfig;
  const authFiles = new Set([data, config, defaultConfig].map(dir => path.join(dir, 'opencode', 'auth.json')));
  const configs = [];
  const custom = localOverride('OPENCODE_CONFIG');
  if (custom && /\.jsonc?$/i.test(custom)) configs.push(custom);
  for (const dir of [localOverride('OPENCODE_CONFIG_DIR'), path.join(config, 'opencode')]) {
    if (dir) {
      for (const name of ['opencode.jsonc', 'opencode.json', 'config.json']) configs.push(path.join(dir, name));
    }
  }
  return { authFiles: [...authFiles], database: path.join(data, 'opencode', 'opencode.db'), configs, home };
}

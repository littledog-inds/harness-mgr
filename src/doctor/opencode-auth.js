import path from 'node:path';
import { isNonWorkspaceCwd, resolveEnclosingWorkspaceRoot } from '../probes/shared.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { readJsonNoFollowSafe } from './helpers.js';

/**
 * Called only when no auth file matched. Never open SQLite or inspect provider options.
 * @param {ReturnType<typeof import('../ecosystem/opencode-auth.js').getOpenCodeAuthPaths>} paths
 * @param {string | null} [cwd]
 * @returns {string | null}
 */
export function uninspectedOpenCodeAuth(paths, cwd) {
  if (paths.database && resolveLocalPathSafe(paths.database, { rejectProtectedAuth: false }).isFile) {
    return 'opencode.db present. SQLite credentials not inspected';
  }
  const configs = [...paths.configs];
  if (paths.home && cwd && path.isAbsolute(cwd) && !isRemoteOrWslUncPath(cwd) && !isNonWorkspaceCwd(cwd, paths.home)) {
    // The bounded workspace resolver returns cwd itself outside a checkout.
    const root = resolveEnclosingWorkspaceRoot(cwd, paths.home);
    for (let current = path.resolve(cwd); ; current = path.dirname(current)) {
      for (const dir of [current, path.join(current, '.opencode')]) {
        configs.push(path.join(dir, 'opencode.jsonc'), path.join(dir, 'opencode.json'));
      }
      if (current === root || current === path.dirname(current)) break;
    }
  }
  for (const file of configs) {
    const config = readJsonNoFollowSafe(file, true);
    const providers = config?.provider;
    const custom = providers && typeof providers === 'object' && !Array.isArray(providers) && Object.keys(providers).length;
    const local = typeof config?.model === 'string' && /^(?:ollama|lmstudio|llamacpp|local)\//i.test(config.model);
    if (custom || local) {
      return 'local or custom provider credentials not inspected';
    }
  }
  return null;
}

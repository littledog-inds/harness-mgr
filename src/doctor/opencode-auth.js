import path from 'node:path';
import { hasDistinctWorkspaceDir } from '../wsl-workspace.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { readJsonNoFollowSafe } from './helpers.js';

/**
 * Called only when no auth file matched. Never open SQLite or inspect provider options.
 * @param {ReturnType<typeof import('../ecosystem/opencode-auth.js').getOpenCodeAuthPaths>} paths
 * @param {string | null} [cwd]
 * @returns {string | null}
 */
export function uninspectedOpenCodeAuth(paths, cwd) {
  if (paths.database && resolveLocalPathSafe(paths.database).isFile) {
    return 'SQLite credentials in opencode.db not inspected';
  }
  const configs = [...paths.configs];
  if (paths.home && cwd && path.isAbsolute(cwd) && !isRemoteOrWslUncPath(cwd) && hasDistinctWorkspaceDir(cwd, paths.home)) {
    for (const dir of [cwd, path.join(cwd, '.opencode')]) {
      configs.push(path.join(dir, 'opencode.jsonc'), path.join(dir, 'opencode.json'));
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

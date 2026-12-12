import path from 'node:path';
import { isPathInsideDir, realpathSafe } from './fs-safe.js';
import { normalizeFsPath } from './platform.js';
import { readJsonBoundedSafe, isRemoteOrWslUncPath } from './ecosystem/shared.js';

// Only registered installations inside the local Claude cache count. Old cached
// versions and installPath values outside this directory are not active skills.
export function installedPluginSkillRoots(home) {
  const dir = path.join(home, '.claude', 'plugins');
  const cache = path.join(dir, 'cache');
  const realHome = realpathSafe(home);
  if (!realHome || normalizeFsPath(realpathSafe(dir)) !== normalizeFsPath(path.join(realHome, '.claude', 'plugins'))) return [];
  const installed = readJsonBoundedSafe(path.join(dir, 'installed_plugins.json'));
  const roots = new Set();
  for (const entry of Object.values(installed?.plugins || {})) {
    for (const record of Array.isArray(entry) ? entry : [entry]) {
      const p = record?.installPath;
      if (typeof p !== 'string' || !path.isAbsolute(p) || isRemoteOrWslUncPath(p) || !isPathInsideDir(p, cache)) continue;
      const skills = path.join(p, 'skills');
      if (normalizeFsPath(realpathSafe(skills)) !== normalizeFsPath(path.join(realHome, path.relative(home, skills)))) continue;
      roots.add(skills);
    }
  }
  return [...roots];
}

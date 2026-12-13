import path from 'node:path';
import { isPathInsideDir, realpathSafe } from './fs-safe.js';
import { normalizeFsPath } from './platform.js';
import { isLspInsideOrEqualDir, readJsonBoundedSafe, isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { hasDistinctWorkspaceDir } from './wsl-workspace.js';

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

export function scanSkillRoots(home, hermesHome, workDir, opts = {}) {
  const hermesAnchor = isLspInsideOrEqualDir(hermesHome, home) ? home : path.dirname(path.resolve(hermesHome));
  const rawSkillRoots = [
    { scope: 'Universal (~/.agents)', dir: path.join(home, '.agents', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'Claude (~/.claude)', dir: path.join(home, '.claude', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'Antigravity', dir: path.join(home, '.gemini', 'antigravity', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'Hermes', dir: path.join(hermesHome, 'skills'), anchor: hermesAnchor, isWorkspace: false },
    // #617: `hm install skill-*` links skills into these harness roots too, so `hm skills` must see them.
    { scope: 'Codex (~/.codex)', dir: path.join(home, '.codex', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'Gemini (~/.gemini)', dir: path.join(home, '.gemini', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'OpenCode (~/.config/opencode/skill)', dir: path.join(home, '.config', 'opencode', 'skill'), anchor: home, isWorkspace: false },
    { scope: 'Cursor (~/.cursor)', dir: path.join(home, '.cursor', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'OpenCode (~/.config/opencode)', dir: path.join(home, '.config', 'opencode', 'skills'), anchor: home, isWorkspace: false },
  ];
  if (hasDistinctWorkspaceDir(workDir, home, opts)) {
    rawSkillRoots.push(
      { scope: 'Workspace (.agents)', dir: path.join(workDir, '.agents', 'skills'), anchor: workDir, isWorkspace: true },
      { scope: 'Workspace (.claude)', dir: path.join(workDir, '.claude', 'skills'), anchor: workDir, isWorkspace: true }
    );
  }
  for (const dir of installedPluginSkillRoots(home)) {
    rawSkillRoots.push({ scope: 'Claude (plugin)', dir, anchor: home, isWorkspace: false });
  }
  const seenSkillRootDirs = new Set();
  const skillRoots = [];
  for (const r of rawSkillRoots) {
    const norm = normalizeFsPath(r.dir);
    if (seenSkillRootDirs.has(norm)) continue;
    seenSkillRootDirs.add(norm);
    skillRoots.push(r);
  }
  return skillRoots;
}

const SCOPE_LABEL_IDS = Object.freeze({
  'universal (~/.agents)': 'agents',
  'claude (~/.claude)': 'claude',
  antigravity: 'antigravity',
  hermes: 'hermes',
  'codex (~/.codex)': 'codex',
  'cursor (~/.cursor)': 'cursor',
  'opencode (~/.config/opencode)': 'opencode',
  'opencode (~/.config/opencode/skill)': 'opencode',
  'gemini (~/.gemini)': 'gemini',
  'claude (plugin)': 'claude-plugin',
  'workspace (.agents)': 'workspace-agents',
  'workspace (.claude)': 'workspace-claude',
});

const ROOT_SCOPE_IDS = Object.freeze([
  ['.agents/skills', 'agents'],
  ['.claude/skills', 'claude'],
  ['.codex/skills', 'codex'],
  ['.cursor/skills', 'cursor'],
  ['.gemini/antigravity/skills', 'antigravity'],
  ['.hermes/skills', 'hermes'],
  ['.config/opencode/skills', 'opencode'],
  ['.config/opencode/skill', 'opencode'],
  ['.gemini/skills', 'gemini'],
  ['hermes/skills', 'hermes'],
]);

/**
 * Short, stable scope id for a skill copy (`agents`, `claude`, `antigravity`, ...).
 * Uses the scanner's scope label first, then the skill root the directory sits in.
 *
 * @param {string|null|undefined} label
 * @param {string|null} [dir]
 */
export function skillScopeId(label, dir = null) {
  const key = typeof label === 'string' ? label.trim().toLowerCase() : '';
  if (key && SCOPE_LABEL_IDS[key]) return SCOPE_LABEL_IDS[key];
  if (typeof dir === 'string' && dir) {
    const parent = path.dirname(path.resolve(dir)).replace(/\\/g, '/').toLowerCase();
    for (const [suffix, id] of ROOT_SCOPE_IDS) {
      if (parent.endsWith(`/${suffix}`)) return id;
    }
  }
  const slug = key.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return slug || 'custom';
}

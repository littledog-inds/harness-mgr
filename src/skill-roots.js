import os from 'node:os';
import path from 'node:path';
import { isPathInsideDir } from './fs-safe.js';
import { normalizeFsPath } from './platform.js';
import { isLspInsideOrEqualDir, readJsonBoundedSafe, isRemoteOrWslUncPath, resolveLocalPathSafe } from './ecosystem/shared.js';
import { hasDistinctWorkspaceDir } from './wsl-workspace.js';

export function resolveSkillHermesHome(opts = {}) {
  const home = path.resolve(opts.homeDir || opts.home || os.homedir());
  if (opts.hermesHome === null) return null;
  if (typeof opts.hermesHome === 'string' && opts.hermesHome.trim()) {
    const raw = opts.hermesHome.trim();
    if (isRemoteOrWslUncPath(raw)) return null;
    return path.resolve(/^~(?:[\\/]|$)/.test(raw) ? path.join(home, raw.slice(1)) : raw);
  }
  const hasCustomHome = Boolean(opts.homeDir || opts.home) && normalizeFsPath(home) !== normalizeFsPath(os.homedir());
  const env = opts.env !== undefined ? opts.env : hasCustomHome ? null : process.env;
  const fromEnv = env && typeof env.HERMES_HOME === 'string' ? env.HERMES_HOME.trim() : '';
  if (fromEnv) {
    if (isRemoteOrWslUncPath(fromEnv)) return null;
    return path.resolve(/^~(?:[\\/]|$)/.test(fromEnv) ? path.join(home, fromEnv.slice(1)) : fromEnv);
  }
  const isWin = (opts.platform || process.platform) === 'win32';
  const localAppData =
    opts.localAppData ||
    opts.localAppDataDir ||
    (hasCustomHome ? path.join(home, 'AppData', 'Local') : process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'));
  return isWin ? path.join(localAppData, 'hermes') : path.join(home, '.hermes');
}

export function hermesAnchorFor(hermesHome, home) {
  return isLspInsideOrEqualDir(hermesHome, home) ? home : path.dirname(path.resolve(hermesHome));
}

// Only registered installations inside the local Claude cache count. Old cached
// versions and installPath values outside this directory are not active skills.
export function installedPluginSkillRoots(home) {
  const dir = path.join(home, '.claude', 'plugins');
  const cache = path.join(dir, 'cache');
  const homeRes = resolveLocalPathSafe(home, { rejectProtectedAuth: false });
  if (!homeRes.ok || !homeRes.isDirectory || !homeRes.path) return [];
  const realHome = homeRes.path;
  const dirRes = resolveLocalPathSafe(dir, { rejectProtectedAuth: false });
  if (!dirRes.ok || !dirRes.isDirectory || !dirRes.path) return [];
  if (normalizeFsPath(dirRes.path) !== normalizeFsPath(path.join(realHome, '.claude', 'plugins'))) return [];
  const installedFile = path.join(dir, 'installed_plugins.json');
  const fileRes = resolveLocalPathSafe(installedFile, { rejectProtectedAuth: true });
  if (!fileRes.ok || !fileRes.isFile) return [];
  const installed = readJsonBoundedSafe(installedFile);
  const roots = new Set();
  for (const entry of Object.values(installed?.plugins || {})) {
    for (const record of Array.isArray(entry) ? entry : [entry]) {
      const p = record?.installPath;
      if (typeof p !== 'string' || !path.isAbsolute(p) || isRemoteOrWslUncPath(p) || !isPathInsideDir(p, cache)) continue;
      const skills = path.join(p, 'skills');
      const skillsRes = resolveLocalPathSafe(skills, { rejectProtectedAuth: false });
      if (!skillsRes.ok || !skillsRes.isDirectory || !skillsRes.path) continue;
      if (normalizeFsPath(skillsRes.path) !== normalizeFsPath(path.join(realHome, path.relative(home, skills)))) continue;
      roots.add(skills);
    }
  }
  return [...roots];
}

export function scanSkillRoots(home, hermesHome, workDir, opts = {}) {
  const hermesAnchor = hermesHome ? hermesAnchorFor(hermesHome, home) : null;
  const rawSkillRoots = [
    { scope: 'Universal (~/.agents)', dir: path.join(home, '.agents', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'Claude (~/.claude)', dir: path.join(home, '.claude', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'Antigravity', dir: path.join(home, '.gemini', 'antigravity', 'skills'), anchor: home, isWorkspace: false },
    ...(hermesHome && hermesAnchor ? [{ scope: 'Hermes', dir: path.join(hermesHome, 'skills'), anchor: hermesAnchor, isWorkspace: false }] : []),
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

const CLAUDE_PLUGIN_CACHE_RE = /(?:^|\/)\.claude\/plugins\/cache(?:\/|$)/i;

/**
 * True when a skill path resides inside a read-only upstream Claude plugin cache
 * (`~/.claude/plugins/cache/...`).
 *
 * @param {string | null | undefined} skillPath
 * @returns {boolean}
 */
export function isReadOnlyPluginCachePath(skillPath) {
  if (typeof skillPath !== 'string' || !skillPath.trim()) return false;
  return CLAUDE_PLUGIN_CACHE_RE.test(skillPath.trim().replace(/\\/g, '/'));
}

/**
 * True when a skill copy (scope label and/or path) is an immutable read-only
 * upstream Claude plugin cache asset (`Claude (plugin)` / `~/.claude/plugins/cache/...`).
 *
 * @param {string | null | undefined} scope
 * @param {string | null | undefined} [skillPath]
 * @returns {boolean}
 */
export function isReadOnlyPluginCacheSkill(scope, skillPath = null) {
  if (typeof scope === 'string' && scope.trim().toLowerCase() === 'claude (plugin)') return true;
  return isReadOnlyPluginCachePath(skillPath);
}

/**
 * Classify physical copies of a multi-location skill into editable vs read-only
 * Claude plugin cache copies.
 *
 * @param {any} sk
 * @returns {{
 *   hasPluginCacheCopy: boolean,
 *   editableCount: number,
 *   pluginCacheCount: number,
 *   onlyPluginCacheDuplicate: boolean,
 *   onlyPluginCacheConflict: boolean,
 * }}
 */
export function classifySkillPluginCacheCopies(sk) {
  const seen = new Set();
  let editableCount = 0;
  let pluginCacheCount = 0;
  const editableHashes = new Set();
  let allEditableHaveHashes = true;

  const ingest = (scope, rawPath, realPath, hash) => {
    const keySource = typeof realPath === 'string' && realPath.trim()
      ? realPath.trim()
      : typeof rawPath === 'string' && rawPath.trim()
        ? rawPath.trim()
        : null;
    if (keySource) {
      const norm = normalizeFsPath(keySource);
      if (seen.has(norm)) return;
      seen.add(norm);
    }
    const isPlugin =
      isReadOnlyPluginCacheSkill(scope, rawPath) || isReadOnlyPluginCachePath(realPath);
    if (isPlugin) {
      pluginCacheCount++;
    } else {
      editableCount++;
      if (typeof hash === 'string' && hash) editableHashes.add(hash);
      else allEditableHaveHashes = false;
    }
  };

  const copyHashes = Array.isArray(sk?.copyHashes) ? sk.copyHashes : [];
  if (copyHashes.length > 0) {
    for (const rec of copyHashes) {
      if (!rec || rec.isSymlink || rec.isDanglingSymlink) continue;
      ingest(rec.scope, rec.path, rec.realPath, rec.hash);
    }
  } else {
    const paths = Array.isArray(sk?.paths) ? sk.paths : [];
    const scopes = Array.isArray(sk?.scopes) ? sk.scopes : [];
    if (paths.length > 0) {
      for (let i = 0; i < paths.length; i++) {
        const sc = scopes.length === paths.length ? scopes[i] : null;
        ingest(sc, paths[i], null, null);
      }
      if (pluginCacheCount === 0 && scopes.some((s) => isReadOnlyPluginCacheSkill(s))) {
        pluginCacheCount = 1;
        editableCount = Math.max(0, editableCount - 1);
      }
    } else {
      for (const sc of scopes) ingest(sc, null, null, null);
    }
  }

  const hasPluginCacheCopy = pluginCacheCount > 0;
  const onlyPluginCacheDuplicate = hasPluginCacheCopy && editableCount < 2;
  const onlyPluginCacheConflict =
    onlyPluginCacheDuplicate ||
    (hasPluginCacheCopy && allEditableHaveHashes && editableHashes.size <= 1);

  return {
    hasPluginCacheCopy,
    editableCount,
    pluginCacheCount,
    onlyPluginCacheDuplicate,
    onlyPluginCacheConflict,
  };
}

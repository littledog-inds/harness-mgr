// Git-repository protection helpers for skill version-drift resolution (#739).
// A git-cloned skill copy holds `.git` metadata that backup snapshots exclude, so replacing it
// with a symlink/junction or mirror would permanently destroy git history.
import path from 'node:path';
import { lstatSafe } from './fs-safe.js';
import { isShellSafeSkillName } from './doctor-tier3.js';

/**
 * Whether a skill directory (or its walked tree) contains a `.git` repository, worktree, or
 * submodule marker (directory or file, root or nested, case-insensitive).
 *
 * @param {string | null | undefined} dir
 * @param {{ entries?: Array<{ rel?: string }> } | null} [tree]
 * @returns {boolean}
 */
export function hasGitMetadata(dir, tree = null) {
  if (typeof dir === 'string' && dir && lstatSafe(path.join(dir, '.git'))) return true;
  if (!Array.isArray(tree?.entries)) return false;
  return tree.entries.some(
    (e) => typeof e?.rel === 'string' && e.rel.split('/').some((seg) => seg.toLowerCase() === '.git')
  );
}

/**
 * Build a shell-safe `hm skills sync ... --source <scope>` hint for keeping a git-backed copy.
 *
 * @param {string} name
 * @param {string | null | undefined} scopeId
 * @returns {string}
 */
export function gitKeepCommand(name, scopeId) {
  const safeScope = typeof scopeId === 'string' && /^[a-z0-9._-]+$/i.test(scopeId) ? scopeId : '<scope>';
  return isShellSafeSkillName(name)
    ? `hm skills sync ${name} --source ${safeScope}`
    : `hm skills sync <name> --source ${safeScope}`;
}

/**
 * Redacted warning note for a copy skipped because it contains a `.git` repository.
 *
 * @param {{ dir: string, scopeId: string }} copy
 * @param {string} name
 * @param {(p: string) => string} display
 * @returns {string}
 */
export function formatGitProtectedNote(copy, name, display) {
  return `Left alone: ${display(copy.dir)} [${copy.scopeId}] (contains a .git repository — refusing to overwrite and destroy git history; keep it with \`${gitKeepCommand(name, copy.scopeId)}\` or pin the override)`;
}

/**
 * Build a `status: 'skipped'` plan when every non-canonical copy is a protected `.git` repo.
 *
 * @param {{
 *   base: Record<string, any>,
 *   canonical: any,
 *   gitProtected: any[],
 *   copies: any[],
 *   notes: string[],
 *   display: (p: string) => string,
 *   name: string,
 * }} ctx
 */
export function buildGitProtectedSkipPlan({ base, canonical, gitProtected, copies, notes, display, name }) {
  const protectedGitCopies = gitProtected.map((c) => ({
    scope: c.scope,
    scopeId: c.scopeId,
    path: display(c.dir),
    version: c.version,
  }));
  const pathsText = protectedGitCopies.map((c) => c.path).join(', ');
  const single = gitProtected.length === 1;
  const keepHint = single
    ? `Keep it as canonical with \`${gitKeepCommand(name, gitProtected[0].scopeId)}\`, or pin the override.`
    : `Keep one copy as canonical with \`${gitKeepCommand(name, '<scope>')}\`, or pin the override.`;
  const reason = `Refusing to overwrite ${pathsText} because ${single ? 'it contains' : 'they contain'} a .git repository (replacing ${single ? 'it' : 'them'} would destroy git history, which backups exclude). ${keepHint}`;
  const previewLines = [
    `Skill:     ${name}`,
    `Canonical: ${display(canonical.dir)} [${canonical.scopeId}] ${canonical.version || 'no version'}${canonical.hasLock ? ' (lock provenance)' : ''}`,
    ...gitProtected.map(
      (c) => `Protected: ${display(c.dir)} [${c.scopeId}] ${c.version || 'no version'} (.git repository — not overwritten)`
    ),
    ...notes.map((n) => `Note:      ${n}`),
  ];
  return {
    ...base,
    ok: true,
    status: 'skipped',
    gitProtected: true,
    canonicalDir: canonical.dir,
    canonical: {
      scope: canonical.scope,
      scopeId: canonical.scopeId,
      path: display(canonical.dir),
      version: canonical.version,
      lockProvenance: canonical.hasLock,
    },
    protectedGitCopies,
    copies,
    reason,
    previewLines,
    ...(notes.length ? { warnings: notes } : {}),
  };
}

/**
 * Defense-in-depth abort message if `applySkillDriftPlans` encounters a `.git` target at apply time.
 *
 * @param {string} targetPath
 * @returns {string}
 */
export function formatGitApplyAbortError(targetPath) {
  return `Aborted: ${targetPath} contains a .git repository and cannot be overwritten (backup excludes .git). Keep this copy with --source or pin the override.`;
}

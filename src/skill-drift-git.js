// Git-repository protection helpers for skill version-drift resolution (#739).
// A git-cloned skill copy holds `.git` metadata that backup snapshots exclude, so replacing it
// with a symlink/junction or mirror would permanently destroy git history.
import path from 'node:path';
import { lstatSafe } from './fs-safe.js';
import { isShellSafeSkillName } from './doctor-tier3.js';
import { compareSemver } from './versions.js';

/**
 * Whether a skill directory (or its walked tree) contains a `.git` repository, worktree, or
 * submodule marker (directory or file, root or nested, case-insensitive).
 *
 * @param {string | null | undefined} dir
 * @param {{ hasGit?: boolean, entries?: Array<{ rel?: string }> } | null} [tree]
 * @returns {boolean}
 */
export function hasGitMetadata(dir, tree = null) {
  if (tree?.hasGit === true) return true;
  if (typeof dir === 'string' && dir && lstatSafe(path.join(dir, '.git'))) return true;
  if (!Array.isArray(tree?.entries)) return false;
  return tree.entries.some(
    (e) => typeof e?.rel === 'string' && e.rel.split('/').some((seg) => seg.toLowerCase() === '.git')
  );
}

/**
 * Find the highest-versioned candidate copy that is strictly newer than `copy`.
 *
 * @param {any} copy
 * @param {any[]} candidates
 * @param {any} [canonical]
 * @returns {any | null}
 */
export function findNewerSkillCopy(copy, candidates, canonical = null) {
  if (!copy?.semver || !Array.isArray(candidates)) return null;
  let best = null;
  for (const other of candidates) {
    if (!other || other === copy || !other.semver) continue;
    if (compareSemver(other.semver, copy.semver) !== 1) continue;
    if (!best) {
      best = other;
      continue;
    }
    const cmp = compareSemver(other.semver, best.semver);
    if (cmp === 1 || (cmp === 0 && other === canonical)) {
      best = other;
    }
  }
  return best;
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
 * @param {{ dir: string, scopeId: string, semver?: string | null }} copy
 * @param {string} name
 * @param {(p: string) => string} display
 * @param {{ scopeId: string, semver?: string | null } | null} [newerCopy]
 * @returns {string}
 */
export function formatGitProtectedNote(copy, name, display, newerCopy = null) {
  if (newerCopy?.semver && copy?.semver) {
    return `Left alone: ${display(copy.dir)} [${copy.scopeId}] (contains a .git repository — refusing to overwrite and destroy git history; ${copy.semver} is older than ${newerCopy.scopeId} ${newerCopy.semver}, so run \`git pull\` or update the git repo before syncing with \`${gitKeepCommand(name, copy.scopeId)}\` or pin the override)`;
  }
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
 *   trustedCopies?: any[] | null,
 *   notes: string[],
 *   display: (p: string) => string,
 *   name: string,
 * }} ctx
 */
export function buildGitProtectedSkipPlan({ base, canonical, gitProtected, copies, trustedCopies = null, notes, display, name }) {
  const candidates = Array.isArray(trustedCopies) && trustedCopies.length > 0
    ? trustedCopies
    : [canonical, ...gitProtected].filter(Boolean);
  const protectedWithNewer = gitProtected.map((c) => ({
    copy: c,
    newer: findNewerSkillCopy(c, candidates, canonical),
  }));
  const protectedGitCopies = protectedWithNewer.map(({ copy: c, newer }) => ({
    scope: c.scope,
    scopeId: c.scopeId,
    path: display(c.dir),
    version: c.version,
    ...(newer ? { olderThan: { scopeId: newer.scopeId, version: newer.semver } } : {}),
  }));
  const pathsText = protectedGitCopies.map((c) => c.path).join(', ');
  const single = gitProtected.length === 1;
  let keepHint;
  if (single) {
    const { copy: gc, newer } = protectedWithNewer[0];
    keepHint = newer
      ? `Warning: ${gc.scopeId} (${gc.semver}) is older than ${newer.scopeId} (${newer.semver}) — run \`git pull\` (or update the git repo) before syncing with \`${gitKeepCommand(name, gc.scopeId)}\`, or pin the override.`
      : `Keep it as canonical with \`${gitKeepCommand(name, gitProtected[0].scopeId)}\`, or pin the override.`;
  } else {
    const olderPairs = protectedWithNewer.filter((x) => x.newer);
    keepHint = olderPairs.length > 0
      ? `Warning: ${olderPairs.map(({ copy: gc, newer: nw }) => `${gc.scopeId} (${gc.semver}) is older than ${nw.scopeId} (${nw.semver})`).join('; ')} — run \`git pull\` (or update the git repo) before keeping a copy as canonical with \`${gitKeepCommand(name, '<scope>')}\`, or pin the override.`
      : `Keep one copy as canonical with \`${gitKeepCommand(name, '<scope>')}\`, or pin the override.`;
  }
  const reason = `Refusing to overwrite ${pathsText} because ${single ? 'it contains' : 'they contain'} a .git repository (replacing ${single ? 'it' : 'them'} would destroy git history, which backups exclude). ${keepHint}`;
  const previewLines = [
    `Skill:     ${name}`,
    `Canonical: ${display(canonical.dir)} [${canonical.scopeId}] ${canonical.version || 'no version'}${canonical.hasLock ? ' (lock provenance)' : ''}`,
    ...protectedWithNewer.map(({ copy: c, newer }) => {
      const ageNote = newer ? `, older than ${newer.scopeId} ${newer.semver}` : '';
      return `Protected: ${display(c.dir)} [${c.scopeId}] ${c.version || 'no version'} (.git repository${ageNote} — not overwritten)`;
    }),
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

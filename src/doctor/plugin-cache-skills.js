// Helpers for read-only Claude plugin cache skill diagnostics (#1073).
// Keeps immutable `~/.claude/plugins/cache/...` / `Claude (plugin)` assets from emitting
// leaked internal refusal errors, duplicate warn noise, or impossible `hm skills sync` fixes.

import { isReadOnlyPluginCacheSkill } from '../skill-roots.js';

const SHELL_SAFE_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** @param {unknown} name */
function isSafeName(name) {
  return typeof name === 'string' && SHELL_SAFE_SKILL_NAME_RE.test(name);
}

/**
 * Build a read-only `skill-override` Doctor item when the conflicting copy lives in
 * the immutable Claude plugin cache (`~/.claude/plugins/cache/...`).
 *
 * @param {any} sk
 * @param {string} locationSummary
 * @param {string | null} primaryPath
 * @param {{ companionDiffers?: boolean }} [opts]
 */
export function buildReadOnlyPluginCacheOverrideItem(sk, locationSummary, primaryPath, opts = {}) {
  const companionDiffers = Boolean(opts.companionDiffers);
  const name = typeof sk?.name === 'string' && sk.name ? sk.name : 'skill';
  const diffHint = isSafeName(name)
    ? ` (\`hm skills --diff ${name}\` compares the copies)`
    : '';
  return {
    key: `skill-override:${name}`,
    kind: 'skill-override',
    severity: 'info',
    fixTier: 'manual-guided',
    readOnlyPluginCache: true,
    ...(companionDiffers ? { companionDiffers: true } : {}),
    title: companionDiffers
      ? `Skill ${name} (companion files differ from read-only Claude plugin cache)`
      : `Skill ${name} (differs from read-only Claude plugin cache)`,
    subtitle: companionDiffers
      ? 'companion files differ · plugin cache (read-only)'
      : 'plugin cache (read-only)',
    detail: companionDiffers
      ? `Matching SKILL.md but companion files differ across ${locationSummary}. The Claude plugin cache copy is read-only and managed by plugin updates — keep one copy, remove the local copy, or disable the duplicate plugin${diffHint}.`
      : `Local copy differs from the read-only Claude plugin cache across ${locationSummary}. Plugin cache files are managed by plugin updates and cannot be synced — keep one copy, remove the local copy, or disable the duplicate plugin${diffHint}.`,
    harness: null,
    path: primaryPath || null,
    sizeBytes: 0,
    skill: sk,
    actions: primaryPath ? ['preview', 'open-config'] : [],
  };
}

/**
 * Build clean `[INFO] skill-duplicate` item(s) for identical copies shared only with the
 * read-only Claude plugin cache. One skill emits a single info item; multiple skills are
 * grouped into one concise summary item so plugin installs do not flood Doctor with warnings.
 *
 * @param {Array<{ sk: any, locationSummary: string, primaryPath: string | null, symlinkNote?: string, unverifiedCompanion?: boolean }>} entries
 * @returns {Array<any>}
 */
export function buildReadOnlyPluginCacheDuplicateItems(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  if (entries.length === 1) {
    const { sk, locationSummary, primaryPath, symlinkNote = '', unverifiedCompanion = false } = entries[0];
    const name = typeof sk?.name === 'string' && sk.name ? sk.name : 'skill';
    return [{
      key: `skill-dup:${name}`,
      kind: 'skill-duplicate',
      severity: 'info',
      fixTier: 'manual-guided',
      readOnlyPluginCache: true,
      title: `Skill ${name} (also in read-only Claude plugin cache)`,
      subtitle: unverifiedCompanion ? 'plugin cache (read-only · unverified companions)' : 'plugin cache (read-only)',
      detail: unverifiedCompanion
        ? `Matching SKILL.md across ${locationSummary}, but companion files inside the read-only Claude plugin cache could not be verified. Compare both directories before removing the local copy or disabling the duplicate plugin${symlinkNote}.`
        : `Matching SKILL.md across ${locationSummary} — the Claude plugin cache copy is read-only and managed by plugin updates. Keep one copy, remove the local copy, or disable the duplicate plugin${symlinkNote}.`,
      harness: null,
      path: primaryPath || null,
      sizeBytes: 0,
      skill: sk,
      actions: primaryPath ? ['preview', 'open-config'] : [],
    }];
  }

  const sorted = [...entries].sort((a, b) =>
    String(a.sk?.name || '').localeCompare(String(b.sk?.name || ''))
  );
  const hasUnverified = sorted.some((e) => Boolean(e.unverifiedCompanion));
  const names = sorted.map((e) => String(e.sk?.name || '').trim()).filter(Boolean);
  const shownNames =
    names.slice(0, 5).join(', ') + (names.length > 5 ? ` (+${names.length - 5} more)` : '');
  const userScopes = [...new Set(
    sorted.flatMap((e) =>
      (Array.isArray(e.sk?.scopes) ? e.sk.scopes : []).filter((s) => !isReadOnlyPluginCacheSkill(s))
    )
  )];
  const scopeNote = userScopes.length > 0 ? userScopes.join(', ') : 'local skill roots';
  return [{
    key: 'skill-dup-group:claude-plugin-cache',
    kind: 'skill-duplicate',
    severity: 'info',
    fixTier: 'manual-guided',
    readOnlyPluginCache: true,
    skillNames: names,
    title: `${sorted.length} skills also in read-only Claude plugin cache`,
    subtitle: `${sorted.length} plugin cache duplicates (read-only)`,
    detail: hasUnverified
      ? `${sorted.length} skills with matching SKILL.md (${shownNames}) exist in both ${scopeNote} and the read-only Claude (plugin) cache (some plugin companion files could not be verified). Plugin cache files are overwritten by Claude plugin updates and cannot be symlink-deduplicated; compare companion files before removing local copies or disabling the duplicate plugin.`
      : `${sorted.length} identical skills (${shownNames}) exist in both ${scopeNote} and the read-only Claude (plugin) cache. Plugin cache files are overwritten by Claude plugin updates and cannot be symlink-deduplicated; keep one copy, remove the redundant local copies, or disable the duplicate plugin.`,
    harness: null,
    path: null,
    sizeBytes: 0,
    actions: [],
  }];
}

/**
 * Tier 3 remediation steps for read-only Claude plugin cache skill findings.
 * Never suggests `hm skills sync`, `[f]`, or editing files inside `~/.claude/plugins/cache/`.
 *
 * @param {any} item
 * @param {string} pathLabel
 * @returns {string[] | null}
 */
export function buildReadOnlyPluginCacheTier3Steps(item, pathLabel) {
  if (!item || item.readOnlyPluginCache !== true) return null;
  const kind = String(item.kind || '');
  if (kind === 'skill-override') {
    const rawSkillName = item?.skill?.name;
    return [
      isSafeName(rawSkillName)
        ? `Compare the local copy and read-only Claude plugin cache copy for ${rawSkillName} using [v] preview/diff or \`hm skills --diff ${rawSkillName}\`.`
        : 'Compare the local copy and read-only Claude plugin cache copy using [v] preview/diff.',
      'Do not edit or sync into `~/.claude/plugins/cache/` — Claude plugin updates overwrite files in that cache.',
      'Keep one copy: remove the redundant local skill copy if you prefer the plugin version, or disable the duplicate Claude plugin if you prefer your local/universal copy.',
    ];
  }
  if (kind === 'skill-duplicate') {
    return [
      'Copies under `~/.claude/plugins/cache/` are read-only upstream plugin assets managed by Claude plugin updates and cannot be symlink-deduplicated.',
      'Keep one copy: remove the redundant local/universal skill copy, or disable the duplicate Claude plugin if you manage these skills in `~/.agents/skills/`.',
      'Re-run `hm doctor` to verify the notice clears.',
    ];
  }
  if (kind === 'skill-budget') {
    return [
      `Inspect ${pathLabel} ([v]) if you want to review the upstream plugin skill size.`,
      'Do not edit files inside `~/.claude/plugins/cache/` — Claude plugin updates overwrite local changes.',
      'Report oversized descriptions or monolithic bodies to the upstream plugin author, or disable the plugin if you do not use it.',
    ];
  }
  return null;
}

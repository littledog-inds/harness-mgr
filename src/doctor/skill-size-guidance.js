// Doctor guidance & overlap-vs-split reconciliation for `skill-overlap`, `skill-size`, and `skill-budget` (#1192).
// Zero runtime dependencies; Node built-ins only; never interpolates untrusted skill names into shell commands.

import path from 'node:path';
import { realpathSafe } from '../fs-safe.js';
import { normalizeFsPath } from '../platform.js';
import { isReadOnlyPluginCachePath } from '../skill-roots.js';
import { isSafeSkillName } from '../skill-uninstall.js';

const SKILL_SELECTOR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:@[0-9a-f]{16})?$/;

/**
 * Returns true when `value` is a safe skill ID or `@<16-hex>` copy selector suitable for CLI command hints.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSafeSkillSelector(value) {
  return typeof value === 'string' && SKILL_SELECTOR_RE.test(value) && !value.includes('..');
}

/**
 * @typedef {{
 *   selector: string | null,
 *   replacementId: string | null,
 *   replacementName: string,
 *   replacementLines: number | null,
 *   skillId: string | null,
 * }} OverlapReplacement
 */

/**
 * Extract installed leaner replacement metadata from a `skill-overlap` Doctor item, or `null` if none exists.
 *
 * @param {any} item
 * @returns {OverlapReplacement | null}
 */
export function extractInstalledOverlapReplacement(item) {
  if (!item || typeof item !== 'object' || item.kind !== 'skill-overlap') return null;
  const alternatives = Array.isArray(item.skill?.alternatives)
    ? item.skill.alternatives
    : Array.isArray(item.alternatives)
      ? item.alternatives
      : [];
  const installedAlt = alternatives.find((a) => a && a.kind === 'installed');
  if (!installedAlt) return null;

  const dirName = item.skill?.dir ? path.basename(String(item.skill.dir)) : item.skill?.id;
  const rawSelector = item.skill?.selector || item.skill?.id || '';
  const safeSelector =
    isSafeSkillName(dirName) && isSafeSkillSelector(rawSelector) ? String(rawSelector) : null;
  const safeAltId = isSafeSkillSelector(installedAlt.id) ? String(installedAlt.id) : null;
  // Only defer Tier 2 splitting when `hm skills replace`/`keep` can actually select this skill and alternative.
  if (!safeSelector || !safeAltId) return null;
  const replacementName = String(installedAlt.name || safeAltId || 'leaner skill').replace(/[\r\n\t]+/g, ' ').trim();
  const replacementLines = Number.isFinite(Number(installedAlt.lines)) ? Number(installedAlt.lines) : null;
  const skillId = typeof item.skill?.id === 'string' && item.skill.id.trim() ? item.skill.id.trim() : null;

  return {
    selector: safeSelector,
    replacementId: safeAltId,
    replacementName,
    replacementLines,
    skillId,
  };
}

/**
 * @param {Map<string, OverlapReplacement>} map
 * @param {unknown} rawPath
 * @param {OverlapReplacement} replacement
 */
function addNormalizedSkillPath(map, rawPath, replacement) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return;
  const trimmed = rawPath.trim();
  const normLex = normalizeFsPath(trimmed);
  if (normLex && !map.has(normLex)) map.set(normLex, replacement);
  const real = realpathSafe(trimmed);
  const normReal = real ? normalizeFsPath(real) : '';
  if (normReal && !map.has(normReal)) map.set(normReal, replacement);
}

/**
 * Collect canonical & alias `SKILL.md` path mappings for all `skill-overlap` items that have
 * an installed leaner replacement.
 *
 * @param {any[]} items
 * @returns {Map<string, OverlapReplacement>}
 */
export function collectOverlapReplacementMap(items) {
  /** @type {Map<string, OverlapReplacement>} */
  const map = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const replacement = extractInstalledOverlapReplacement(item);
    if (!replacement) continue;
    const primaryReal = item.skill?.copyHashes?.[0]?.realPath || item.path || item.skill?.path || null;
    const primaryNorm = typeof primaryReal === 'string' && primaryReal.trim() ? normalizeFsPath(primaryReal.trim()) : '';
    addNormalizedSkillPath(map, item.path, replacement);
    addNormalizedSkillPath(map, item.skill?.path, replacement);
    addNormalizedSkillPath(map, item.skill?.copyHashes?.[0]?.realPath, replacement);
    for (const cp of Array.isArray(item.skill?.copyHashes) ? item.skill.copyHashes : []) {
      const cpRealNorm = typeof cp?.realPath === 'string' && cp.realPath.trim() ? normalizeFsPath(cp.realPath.trim()) : '';
      if (primaryNorm && cpRealNorm && cpRealNorm !== primaryNorm) continue;
      addNormalizedSkillPath(map, cp?.path, replacement);
      addNormalizedSkillPath(map, cp?.realPath, replacement);
    }
  }
  return map;
}

/**
 * Match a `skill-budget:monolithic-body:*` item to an overlapping installed replacement if present.
 *
 * @param {any} item
 * @param {Map<string, OverlapReplacement>} overlapMap
 * @returns {OverlapReplacement | null}
 */
export function findOverlapReplacementForBudgetItem(item, overlapMap) {
  if (!item || typeof item !== 'object' || !(overlapMap instanceof Map) || overlapMap.size === 0) return null;
  if (item.kind !== 'skill-budget') return null;
  if (!String(item.key || '').startsWith('skill-budget:monolithic-body:')) return null;
  if (typeof item.path !== 'string' || !item.path.trim()) return null;
  const trimmed = item.path.trim();
  const normLex = normalizeFsPath(trimmed);
  if (normLex && overlapMap.has(normLex)) return overlapMap.get(normLex) || null;
  const real = realpathSafe(trimmed);
  const normReal = real ? normalizeFsPath(real) : '';
  if (normReal && overlapMap.has(normReal)) return overlapMap.get(normReal) || null;
  return null;
}

/**
 * Reconcile `skill-overlap` (with an installed replacement) against `skill-budget:monolithic-body:*`
 * for the same `SKILL.md` so Doctor prioritizes replacement over splitting instead of issuing
 * contradictory Tier 2 split advice.
 *
 * @param {any[]} items
 * @returns {any[]}
 */
export function reconcileSkillOverlapAndBudgetItems(items) {
  if (!Array.isArray(items) || items.length === 0) return items;
  const overlapMap = collectOverlapReplacementMap(items);
  if (overlapMap.size === 0) return items;

  for (const it of items) {
    const overlap = findOverlapReplacementForBudgetItem(it, overlapMap);
    if (!overlap) continue;
    it.overlapReplacement = overlap;
    it.fixTier = 'manual-guided';
    const note =
      overlap.selector && overlap.replacementId
        ? `Overlaps with installed leaner skill ${overlap.replacementId}${overlap.replacementLines ? ` (${overlap.replacementLines} lines)` : ''}; prioritize \`hm skills replace ${overlap.selector} ${overlap.replacementId} --dry-run\` over splitting (or run \`hm skills keep ${overlap.selector}\` first if you intend to keep and split this skill).`
        : 'Overlaps with an installed leaner skill; prioritize replacing it over splitting this SKILL.md (or keep this skill first if you intend to split it).';
    if (typeof it.detail === 'string' && it.detail.trim()) {
      if (!it.detail.includes('Overlaps with')) it.detail = `${it.detail} ${note}`;
    } else {
      it.detail = note;
    }
  }
  return items;
}

/**
 * Build tailored Tier 3 remediation steps for `skill-overlap`, `skill-size`, and reconciled `skill-budget` items.
 * Keeps exact `hm skills replace` / `remove` / `keep` commands in the first two steps so CLI dry-run
 * output (`steps.slice(0, 2)`) always surfaces actionable commands.
 *
 * @param {any} item
 * @param {string} pathLabel
 * @returns {string[]}
 */
export function buildLargeSkillRemediationSteps(item, pathLabel) {
  const kind = item?.kind;
  const sk = item?.skill || {};
  const dirName = sk.dir ? path.basename(String(sk.dir)) : sk.id;
  const rawSelector = sk.selector || sk.id || '';
  const safeSelector =
    isSafeSkillName(dirName) && isSafeSkillSelector(rawSelector) ? String(rawSelector) : null;

  if (kind === 'skill-overlap') {
    const alternatives = Array.isArray(sk.alternatives)
      ? sk.alternatives
      : Array.isArray(item?.alternatives)
        ? item.alternatives
        : [];
    const topAlt =
      alternatives.find((a) => a && a.kind === 'installed' && isSafeSkillSelector(a.id)) ||
      alternatives.find((a) => a && isSafeSkillSelector(a.id)) ||
      null;
    if (safeSelector && topAlt) {
      const altId = String(topAlt.id);
      const linesHint = Number.isFinite(Number(topAlt.lines)) ? ` (${Number(topAlt.lines)} lines)` : '';
      const kindLabel = topAlt.kind === 'installed' || topAlt.kind === 'catalog' ? topAlt.kind : 'suggested';
      return [
        `Replace with leaner ${kindLabel} skill \`${altId}\`${linesHint}: preview with \`hm skills replace ${safeSelector} ${altId} --dry-run\`, then apply with \`hm skills replace ${safeSelector} ${altId}\`.`,
        `Or preview removal with backup (\`hm skills remove ${safeSelector} --dry-run\`), or keep and suppress this warning (\`hm skills keep ${safeSelector}\`).`,
        'Re-run `hm doctor` (or press [f] on this finding in `hm` TUI Doctor to choose keep/replace/remove interactively).',
      ];
    }
    if (safeSelector) {
      return [
        `Preview removal with backup (\`hm skills remove ${safeSelector} --dry-run\`), or keep and suppress this warning (\`hm skills keep ${safeSelector}\`).`,
        `Or inspect ${pathLabel} and replace or slim it manually before re-running \`hm doctor\`.`,
        'Press [f] on this finding in `hm` TUI Doctor to choose keep/replace/remove interactively.',
      ];
    }
    return [
      `Inspect ${pathLabel} and review its leaner overlapping alternatives in Doctor.`,
      'Press [f] on this finding in `hm` TUI Doctor to keep, replace, or remove this skill with a backup (the skill name contains unsafe shell characters, so no CLI command is interpolated).',
      'Re-run `hm doctor` to confirm the finding is resolved.',
    ];
  }

  if (kind === 'skill-size') {
    const isPluginCache = item?.readOnlyPluginCache === true || isReadOnlyPluginCachePath(item?.path);
    const safeSplitArg = isSafeSkillName(dirName) ? String(dirName) : null;
    if (safeSelector) {
      return [
        `Preview removal with backup (\`hm skills remove ${safeSelector} --dry-run\`), or keep this skill and suppress the size warning (\`hm skills keep ${safeSelector}\`).`,
        isPluginCache
          ? `This file is inside the read-only plugin cache (${pathLabel}) and should not be edited locally; report oversized skill bodies upstream to the plugin author or disable the plugin.`
          : safeSplitArg
            ? `Or inspect ${pathLabel} and move deep reference material into \`references/*.md\` (or run \`hm skills split ${safeSplitArg}\`) to stay within the 500-line body guideline.`
            : `Or inspect ${pathLabel} and move deep reference material into \`references/*.md\` to stay within the 500-line body guideline.`,
        'Re-run `hm doctor` (or press [f] on this finding in `hm` TUI Doctor to choose keep/remove interactively).',
      ];
    }
    return [
      isPluginCache
        ? `This file is inside the read-only plugin cache (${pathLabel}) and should not be edited locally; report oversized skill bodies upstream or press [f] in \`hm\` TUI Doctor to keep/remove.`
        : `Inspect ${pathLabel} and move deep reference material into \`references/*.md\` to stay within the 500-line body guideline.`,
      'Press [f] on this finding in `hm` TUI Doctor to keep or remove this skill with a backup (the skill name contains unsafe shell characters, so no CLI command is interpolated).',
      'Re-run `hm doctor` to confirm the finding is resolved.',
    ];
  }

  // `skill-budget`
  const overlap = item?.overlapReplacement;
  if (overlap) {
    if (overlap.selector && overlap.replacementId) {
      const linesHint = overlap.replacementLines ? ` (${overlap.replacementLines} lines)` : '';
      const splitCmd =
        !overlap.selector.includes('@') && isSafeSkillName(overlap.skillId)
          ? `\`hm skills split ${overlap.skillId}\` (or \`hm doctor --fix skill-budget\`)`
          : '`hm doctor --fix skill-budget`';
      return [
        `Prioritize replacing with installed leaner skill \`${overlap.replacementId}\`${linesHint}: run \`hm skills replace ${overlap.selector} ${overlap.replacementId} --dry-run\`, then \`hm skills replace ${overlap.selector} ${overlap.replacementId}\` instead of splitting this SKILL.md.`,
        `Or if you want to keep this skill instead, run \`hm skills keep ${overlap.selector}\` first and then split with ${splitCmd}.`,
        'Re-run `hm doctor` to confirm the finding is resolved.',
      ];
    }
    return [
      `Inspect ${pathLabel} and prioritize replacing this oversized skill with its installed leaner alternative instead of splitting.`,
      'If you intentionally want to keep this skill, suppress the overlap warning first, then split deep sections into `references/*.md`.',
      'Re-run `hm doctor` to confirm the finding is resolved.',
    ];
  }

  const budgetKey = String(item?.key || '');
  if (budgetKey === 'skill-budget:scan-incomplete') {
    return [
      'The repository skill scan hit its safety cap; inspect workspace `.agents/skills` and `.claude/skills` directories to archive or remove unused skills.',
      'Re-run `hm doctor` after trimming the workspace skill count so progressive-disclosure checks complete cleanly.',
    ];
  }
  if (budgetKey.startsWith('skill-budget:description-chars:') || budgetKey.startsWith('skill-budget:discovery-tokens:')) {
    return [
      `Inspect ${pathLabel} and run \`hm skills --budget\` to review always-loaded skill description token usage.`,
      'Shorten verbose frontmatter `description:` fields or scope/mark manual-only skills (`hm skills lazy-load` or `hm doctor --fix skill-budget`).',
      'Re-run `hm doctor` to confirm skill budget compliance.',
    ];
  }
  return [
    `Inspect ${pathLabel} and run \`hm skills --budget\` to review progressive-disclosure body limits.`,
    'Move deep material into `references/*.md` (`hm doctor --fix skill-budget`) to keep the SKILL.md body concise.',
    'Re-run `hm doctor` to confirm skill budget compliance.',
  ];
}

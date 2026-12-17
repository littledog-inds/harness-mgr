// Tailored Tier 3 (manual-guided) remediation step builders for `cache-bloat` and
// `skill-broken-reference` Doctor diagnostics (#1195).

import { hasTraversalSegment } from '../ecosystem/skill-link-context.js';
import { formatBytes } from '../updater.js';

/**
 * Return a finite non-negative number or `null`.
 * @param {unknown} value
 * @returns {number | null}
 */
function toNonNegNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Extract the broken reference link target from structured metadata or fallback item text
 * using linear-time string slicing (no backtracking regexes).
 *
 * @param {any} item
 * @returns {string}
 */
function extractBrokenReferenceTarget(item) {
  if (!item || typeof item !== 'object') return '';
  for (const raw of [item.brokenLink, item.reference?.link, item.target]) {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  const title = typeof item.title === 'string' ? item.title.trim() : '';
  if (title.slice(0, 12).toLowerCase() === 'broken link ') {
    const rest = title.slice(12);
    const idx = rest.lastIndexOf(' in skill ');
    const extracted = (idx > 0 ? rest.slice(0, idx) : rest).trim();
    if (extracted) return extracted;
  }
  const detail = typeof item.detail === 'string' ? item.detail : '';
  const linksIdx = detail.indexOf(' links ');
  if (linksIdx >= 0) {
    const after = detail.slice(linksIdx + 7);
    const commaIdx = after.indexOf(',');
    if (commaIdx > 0) {
      const extracted = after.slice(0, commaIdx).trim();
      if (extracted) return extracted;
    }
  }
  return '';
}

/**
 * Format an inline code/path label safely when the text itself may contain backticks.
 * @param {string} value
 * @returns {string}
 */
function formatInlineTarget(value) {
  return value.includes('`') ? `"${value}"` : `\`${value}\``;
}

/**
 * Build tailored Tier 3 remediation steps for manual-guided `cache-bloat` findings
 * (data footprint vs reclaimable cache footprint, capped/unscanned, or retention-managed).
 *
 * @param {any} item
 * @param {{ harnessName?: string, safePath?: string, redactPath?: (p: string) => string }} [ctx]
 * @returns {string[]}
 */
export function buildCacheBloatRemediationSteps(item, ctx = {}) {
  const src = item?.item && typeof item.item === 'object' ? item.item : item;
  const rawFallback =
    src?.path ||
    item?.targetPath ||
    (Array.isArray(src?.harness?.dataDirs) ? src.harness.dataDirs[0] : '') ||
    '';
  const resolvedSafePath =
    ctx.safePath || (rawFallback && typeof ctx.redactPath === 'function' ? ctx.redactPath(String(rawFallback)) : '');
  const dirLabel = resolvedSafePath || `the ${ctx.harnessName || 'harness'} data directory`;

  const dataBytes = toNonNegNumber(src?.dataBytes);
  const cacheBytes = toNonNegNumber(src?.cacheBytes ?? src?.pruneTarget?.cacheBytes);
  const sizeBytes = toNonNegNumber(src?.sizeBytes);
  const thresholdBytes = toNonNegNumber(src?.thresholdBytes ?? src?.pruneTarget?.thresholdBytes);
  const footprintUnscanned = Boolean(src?.footprintUnscanned || src?.pruneTarget?.footprintUnscanned);
  const footprintCapped = Boolean(src?.footprintCapped || src?.pruneTarget?.footprintCapped);
  const canPrune = Boolean(src?.pruneTarget?.canPrune);
  const isRetentionManaged =
    (!canPrune && src?.severity === 'warn') ||
    /retention-managed|state-bloat/i.test(`${item?.reason || ''} ${src?.detail || ''}`);

  const capPrefix = footprintCapped ? '≥ ' : '';
  const effectiveDataBytes = dataBytes !== null ? dataBytes : !canPrune ? sizeBytes : null;
  const dataLabel = effectiveDataBytes !== null ? `${capPrefix}${formatBytes(effectiveDataBytes)}` : null;
  const cacheLabel = cacheBytes !== null ? `${capPrefix}${formatBytes(cacheBytes)}` : null;
  const isCappedBelowLimit =
    footprintCapped &&
    !footprintUnscanned &&
    ((thresholdBytes !== null && Math.max(effectiveDataBytes ?? 0, cacheBytes ?? 0) <= thresholdBytes) ||
      /footprint scan capped/i.test(String(src?.title || '')));

  if (footprintUnscanned) {
    return [
      `Inspect ${dirLabel} — the disk scan hit its entry cap before measuring data vs reclaimable cache footprint, so Doctor will not auto-prune it.`,
      `Inspect old sessions, transcripts, history, and logs inside ${dirLabel} before deleting stale files manually (avoid removing active configs or auth files).`,
      'Re-run `hm doctor` after cleanup to verify the footprint.',
    ];
  }

  if (isRetentionManaged) {
    const sizeContext =
      dataLabel && cacheLabel
        ? ` (data footprint: ${dataLabel}; reclaimable cache: ${cacheLabel})`
        : cacheLabel
          ? ` (reclaimable cache: ${cacheLabel})`
          : dataLabel
            ? ` (footprint: ${dataLabel})`
            : '';
    return [
      `Inspect ${dirLabel}${sizeContext} — retention-managed state/data directories are separated from reclaimable cache, so Doctor skips automatic cache pruning.`,
      `Inspect old sessions, transcripts, and logs inside ${dirLabel} before deleting files manually, or run \`hm doctor --fix state-bloat --dry-run\` for retention-safe pruning.`,
      'Re-run `hm doctor` after cleanup to confirm the footprint decreased.',
    ];
  }

  if (isCappedBelowLimit) {
    const partialParts = [
      dataLabel ? `data footprint: ${dataLabel}` : null,
      cacheLabel ? `reclaimable cache: ${cacheLabel}` : null,
    ].filter(Boolean);
    const partialDesc = partialParts.length > 0 ? ` (${partialParts.join('; ')})` : '';
    return [
      `Inspect ${dirLabel} — disk scan hit its entry cap with incomplete measurements${partialDesc}, so actual size is unconfirmed and Doctor will not auto-prune it.`,
      `Inspect old sessions, transcripts, history, and logs inside ${dirLabel} before deleting stale files manually (avoid removing active configs or auth files).`,
      'Re-run `hm doctor` after cleanup to verify the footprint.',
    ];
  }

  const dataDominates =
    effectiveDataBytes !== null && cacheBytes !== null && effectiveDataBytes > cacheBytes;
  const firstStep =
    dataLabel && cacheLabel
      ? dataDominates
        ? `Inspect ${dirLabel} — this is primarily a data footprint (${dataLabel}) rather than reclaimable cache (${cacheLabel}), so Doctor will not auto-prune it.`
        : `Inspect ${dirLabel} — review data footprint (${dataLabel}) and reclaimable cache (${cacheLabel}) before removing files manually, as Doctor will not auto-prune this directory.`
      : cacheLabel
        ? `Inspect ${dirLabel} — compare persistent data footprint against reclaimable cache (${cacheLabel}) before removing files, as Doctor will not auto-prune this directory.`
        : dataLabel
          ? `Inspect ${dirLabel} — separate persistent data footprint (${dataLabel}) from reclaimable cache before removing files, as Doctor will not auto-prune non-cache data.`
          : `Inspect ${dirLabel} — separate persistent data footprint from reclaimable cache before removing files, as Doctor will not auto-prune non-cache data.`;

  return [
    firstStep,
    `Inspect old sessions, transcripts, history, and logs inside ${dirLabel} before deleting anything manually (avoid removing active configs or auth files).`,
    'Re-run `hm doctor` after cleanup to confirm the footprint decreased.',
  ];
}

/**
 * Build tailored Tier 3 remediation steps for `skill-broken-reference` findings,
 * naming the missing/outside target, file/line, and the valid remediation options
 * (`add file`, `fix link`, or `<!-- hm-external -->` for non-traversal paths).
 *
 * @param {any} item
 * @param {{ safePath?: string, locPhrase?: string, redactText?: (t: string) => string }} [ctx]
 * @returns {string[]}
 */
export function buildSkillBrokenReferenceRemediationSteps(item, ctx = {}) {
  const rawTarget = extractBrokenReferenceTarget(item);
  const redactedTarget = rawTarget
    ? (typeof ctx.redactText === 'function' ? ctx.redactText(rawTarget) : rawTarget).replace(/\s+/g, ' ').trim()
    : '';
  const targetDisplay = redactedTarget ? formatInlineTarget(redactedTarget) : '';

  const hasTraversal = Boolean(rawTarget && hasTraversalSegment(rawTarget.replace(/\\/g, '/')));
  const isOutsideSkill =
    hasTraversal ||
    item?.brokenReason === 'outside-skill' ||
    /outside the skill|leaves the skill directory/i.test(`${item?.subtitle || ''} ${item?.detail || ''}`);

  const fileLoc = ctx.safePath
    ? ctx.locPhrase
      ? `${ctx.safePath} (${ctx.locPhrase})`
      : ctx.safePath
    : ctx.locPhrase
      ? `the skill's SKILL.md (${ctx.locPhrase})`
      : "the skill's SKILL.md";

  const targetFile = ctx.safePath || 'SKILL.md';

  if (isOutsideSkill) {
    return [
      targetDisplay
        ? `Open ${fileLoc} ([o]) or preview it ([v]) to inspect ${targetDisplay}, which resolves outside the skill directory.`
        : `Open ${fileLoc} ([o]) or preview it ([v]) to inspect the broken reference that resolves outside the skill directory.`,
      hasTraversal
        ? `Move or add the file inside the skill directory and fix the link in ${targetFile} so it does not use \`..\` traversal.`
        : `Move or add the file inside the skill directory and fix the link in ${targetFile}, or annotate an intentional external/example path with \`<!-- hm-external -->\`.`,
      'Re-run `hm doctor` (or `hm skills lint` for workspace skills) to confirm the broken reference is cleared.',
    ];
  }

  return [
    targetDisplay
      ? `Open ${fileLoc} ([o]) or preview it ([v]) to check the broken reference to ${targetDisplay}.`
      : `Open ${fileLoc} ([o]) or preview it ([v]) to inspect the broken skill reference.`,
    targetDisplay
      ? `Add the missing file ${targetDisplay} inside the skill directory, fix the link in ${targetFile}, or annotate an intentional external/example path with \`<!-- hm-external -->\`.`
      : `Add the missing file inside the skill directory, fix the link in ${targetFile}, or annotate an intentional external/example path with \`<!-- hm-external -->\`.`,
    'Re-run `hm doctor` (or `hm skills lint` for workspace skills) to confirm the broken reference is cleared.',
  ];
}

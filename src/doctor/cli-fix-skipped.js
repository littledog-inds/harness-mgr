// Shared skipped-item text formatters for `hm doctor --fix` dry-run, post-apply, and batch outputs (#1192).
// Ensures named findings are never collapsed into an anonymous "N item(s) skipped (no automated fix available)" count.

import { FIX_TIERS } from './fixers/shared.js';

const CLI_CMD_HINT_RE = /\bhm\s+(?:skills|doctor|rules|mcp|config|backup|install|uninstall)\b/;

/**
 * Format a named skipped finding heading using redacted, single-line text.
 *
 * @param {any} item
 * @param {string} dash
 * @param {(v: unknown) => string} cleanRedacted
 * @returns {string}
 */
export function formatSkippedFindingHeading(item, dash, cleanRedacted) {
  const kind = cleanRedacted(item?.kind || 'diagnostic');
  const title = item?.title ? cleanRedacted(item.title) : '';
  const reason = item?.reason ? cleanRedacted(item.reason) : '';
  if (title && reason) {
    const suffix = reason.includes(title) ? reason : `${title} (${reason})`;
    return `${kind} ${dash} ${suffix}`;
  }
  return `${kind} ${dash} ${reason || title || 'Skipped'}`;
}

/**
 * Resolve up to 2 actionable remediation lines for a skipped finding.
 *
 * @param {any} item
 * @param {(item: any) => string[]} [buildSteps]
 * @returns {string[]}
 */
export function resolveSkippedActionLines(item, buildSteps) {
  if (Array.isArray(item?.remediationSteps) && item.remediationSteps.length > 0) {
    return item.remediationSteps.filter((s) => typeof s === 'string' && s.trim()).slice(0, 2);
  }
  if (typeof item?.manualGuidance === 'string' && item.manualGuidance.trim()) {
    return item.manualGuidance
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 2);
  }
  const reasonText = String(item?.reason || '');
  if (CLI_CMD_HINT_RE.test(reasonText)) return [];
  if (typeof buildSteps === 'function' && item?.kind) {
    return buildSteps(item).filter((s) => typeof s === 'string' && s.trim()).slice(0, 2);
  }
  return [];
}

/**
 * Print non-manual skipped items in `hm doctor --fix --dry-run` without dropping named items
 * into an anonymous skip count.
 *
 * @param {any[]} otherSkipped
 * @param {{
 *   safeOnly?: boolean,
 *   dash: string,
 *   printWrapped: (text: string, opts?: Record<string, any>) => void,
 *   cleanRedacted: (v: unknown) => string,
 *   c: { gray: (s: string) => string, yellow: (s: string) => string },
 *   buildTier3RemediationSteps?: (item: any) => string[],
 * }} opts
 */
export function printDryRunOtherSkipped(otherSkipped, opts) {
  const list = Array.isArray(otherSkipped) ? otherSkipped : [];
  if (list.length === 0) return;
  const { safeOnly, dash, printWrapped, cleanRedacted, c, buildTier3RemediationSteps } = opts;
  const safeOnlySkipped = safeOnly ? list.filter((s) => s.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF) : [];
  const safeSet = new Set(safeOnlySkipped);
  if (safeOnlySkipped.length > 0) {
    printWrapped(
      `${safeOnlySkipped.length} Tier 2 fix(es) skipped by --safe-only. Re-run without --safe-only to include them.`,
      { indent: 2, continuationIndent: 2, style: c.gray }
    );
  }
  let anonymousCount = 0;
  for (const s of list) {
    if (safeSet.has(s)) continue;
    const hasIdentity = Boolean(s && (s.kind || s.title || s.reason));
    if (!hasIdentity) {
      anonymousCount++;
      continue;
    }
    printWrapped(formatSkippedFindingHeading(s, dash, cleanRedacted), {
      indent: 2,
      continuationIndent: 4,
      prefix: `${c.yellow('[skip]')} `,
    });
    for (const step of resolveSkippedActionLines(s, buildTier3RemediationSteps)) {
      printWrapped(cleanRedacted(step), { indent: 6, continuationIndent: 8, style: c.gray });
    }
  }
  if (anonymousCount > 0) {
    printWrapped(`${anonymousCount} unnamed item(s) skipped (no automated fix available).`, {
      indent: 2,
      continuationIndent: 2,
      style: c.gray,
    });
  }
}

/**
 * Print named skipped/manual-guided findings in non-dry-run `hm doctor --fix` and batch dry-run outputs.
 *
 * @param {any[]} skipped
 * @param {{
 *   dash: string,
 *   printWrapped: (text: string, opts?: Record<string, any>) => void,
 *   cleanRedacted: (v: unknown) => string,
 *   c: { gray: (s: string) => string, yellow: (s: string) => string },
 *   getFixTierBadge: (tier: string) => string,
 *   buildTier3RemediationSteps?: (item: any) => string[],
 *   excludeConfirmationRequired?: boolean,
 * }} opts
 */
export function printPostApplySkippedFindings(skipped, opts) {
  const {
    dash,
    printWrapped,
    cleanRedacted,
    c,
    getFixTierBadge,
    buildTier3RemediationSteps,
    excludeConfirmationRequired = false,
  } = opts;
  const rows = (Array.isArray(skipped) ? skipped : []).filter((s) => {
    if (!s || s.kind === 'path-pending-restart') return false;
    if (excludeConfirmationRequired) {
      const reason = String(s.reason || '');
      if (s.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF && /Confirmation required/i.test(reason)) return false;
    }
    return Boolean(s.kind || s.title || s.reason);
  });
  if (rows.length === 0) return;
  console.log('');
  printWrapped(`Skipped / Manual Guided (${rows.length}):`, { indent: 2, continuationIndent: 2, style: c.gray });
  for (const s of rows) {
    const isManual = s.fixTier === FIX_TIERS.MANUAL_GUIDED;
    const prefix = isManual ? `${c.gray(getFixTierBadge(s.fixTier))} ` : `${c.yellow('[skip]')} `;
    printWrapped(formatSkippedFindingHeading(s, dash, cleanRedacted), {
      indent: 4,
      continuationIndent: 6,
      prefix,
    });
    for (const step of resolveSkippedActionLines(s, buildTier3RemediationSteps)) {
      printWrapped(cleanRedacted(step), { indent: 6, continuationIndent: 8, style: c.gray });
    }
  }
}

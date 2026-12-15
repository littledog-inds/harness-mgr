// Doctor rule-quality & `verifiedAt` freshness reporting (#923).
// Shared by the Doctor rule-quality CI suite, `scripts/qa-upstream-drift.mjs` (#724),
// and `scripts/check-release.mjs` (release gate). Zero runtime dependencies.

import { DOCTOR_RULE_GUIDANCE, DOCTOR_SUBRULE_GUIDANCE } from '../doctor-guidance.js';
import { isValidGuidanceDate } from '../guidance-schema.js';

export const DEFAULT_RULE_FRESHNESS_MAX_AGE_DAYS = 180;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function parseUtcDateMs(isoDate) {
  if (!isValidGuidanceDate(isoDate)) return null;
  const [y, m, d] = isoDate.split('-').map((part) => Number.parseInt(part, 10));
  return Date.UTC(y, m - 1, d);
}

function formatUtcIsoDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Evaluate `verifiedAt` freshness across every Doctor rule and sub-rule provenance entry.
 *
 * @param {{
 *   now?: number | Date | string,
 *   maxAgeDays?: number,
 *   ruleGuidance?: Record<string, any>,
 *   subruleGuidance?: Record<string, any>,
 * }} [opts]
 * @returns {{
 *   ok: boolean,
 *   checkedAt: string,
 *   maxAgeDays: number,
 *   totalRules: number,
 *   freshCount: number,
 *   staleCount: number,
 *   invalidCount: number,
 *   oldestVerifiedAt: string | null,
 *   newestVerifiedAt: string | null,
 *   staleRules: Array<{ ruleId: string, basis: string, source: string, verifiedAt: string, ageDays: number, url: string | null }>,
 *   invalidRules: Array<{ ruleId: string, reason: string }>,
 * }}
 */
export function evaluateDoctorRuleFreshness(opts = {}) {
  const maxAgeDays =
    typeof opts.maxAgeDays === 'number' && Number.isFinite(opts.maxAgeDays) && opts.maxAgeDays > 0
      ? Math.floor(opts.maxAgeDays)
      : DEFAULT_RULE_FRESHNESS_MAX_AGE_DAYS;

  let nowMs;
  if (opts.now instanceof Date) {
    nowMs = opts.now.getTime();
  } else if (typeof opts.now === 'string') {
    const parsed = parseUtcDateMs(opts.now.trim());
    nowMs = parsed !== null ? parsed : Date.parse(opts.now);
  } else if (typeof opts.now === 'number' && Number.isFinite(opts.now)) {
    nowMs = opts.now;
  } else {
    nowMs = Date.now();
  }
  if (!Number.isFinite(nowMs)) nowMs = Date.now();

  const rules = opts.ruleGuidance || DOCTOR_RULE_GUIDANCE;
  const subrules = opts.subruleGuidance || DOCTOR_SUBRULE_GUIDANCE;
  /** @type {Array<[string, any]>} */
  const entries = [
    ...Object.entries(rules || {}),
    ...Object.entries(subrules || {}),
  ];

  const staleRules = [];
  const invalidRules = [];
  let freshCount = 0;
  let oldestMs = Infinity;
  let newestMs = -Infinity;
  let oldestVerifiedAt = null;
  let newestVerifiedAt = null;

  for (const [ruleId, entry] of entries) {
    const verifiedAt = typeof entry?.verifiedAt === 'string' ? entry.verifiedAt.trim() : '';
    const verifiedMs = parseUtcDateMs(verifiedAt);
    if (verifiedMs === null) {
      invalidRules.push({
        ruleId,
        reason: verifiedAt ? `Invalid verifiedAt date "${verifiedAt}"` : 'Missing verifiedAt date',
      });
      continue;
    }

    if (verifiedMs < oldestMs) {
      oldestMs = verifiedMs;
      oldestVerifiedAt = verifiedAt;
    }
    if (verifiedMs > newestMs) {
      newestMs = verifiedMs;
      newestVerifiedAt = verifiedAt;
    }

    const ageDays = Math.max(0, Math.floor((nowMs - verifiedMs) / MS_PER_DAY));
    if (ageDays > maxAgeDays) {
      staleRules.push({
        ruleId,
        basis: String(entry.basis || 'hm-heuristic'),
        source: String(entry.source || ''),
        verifiedAt,
        ageDays,
        url: typeof entry.url === 'string' ? entry.url : null,
      });
    } else {
      freshCount++;
    }
  }

  staleRules.sort((a, b) => b.ageDays - a.ageDays || a.ruleId.localeCompare(b.ruleId));

  return {
    ok: invalidRules.length === 0 && staleRules.length === 0,
    checkedAt: formatUtcIsoDate(nowMs),
    maxAgeDays,
    totalRules: entries.length,
    freshCount,
    staleCount: staleRules.length,
    invalidCount: invalidRules.length,
    oldestVerifiedAt,
    newestVerifiedAt,
    staleRules,
    invalidRules,
  };
}

/**
 * Format a compact single-line summary for CI logs, `qa-upstream-drift`, and `release:check`.
 *
 * @param {ReturnType<typeof evaluateDoctorRuleFreshness>} report
 * @returns {string}
 */
export function formatDoctorRuleFreshnessSummary(report) {
  const status = report.invalidCount > 0 ? 'FAIL' : report.staleCount > 0 ? 'WARN' : 'OK';
  const oldest = report.oldestVerifiedAt || 'n/a';
  return `doctor-rules: ${status} (${report.totalRules} rule(s), ${report.freshCount} fresh, ${report.staleCount} stale >${report.maxAgeDays}d, ${report.invalidCount} invalid, oldest ${oldest})`;
}

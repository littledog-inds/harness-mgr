// Zero-dependency per-file test duration budget ratchet (#1137).
// Enforces tier duration caps for new tests and downward-only baselined ceilings for existing slow files.
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../../src/fs-safe.js';

export const BUDGET_SCHEMA = 'hm-test-duration-budget/1';
export const DEFAULT_BUDGET_FILENAME = 'scripts/lib/test-duration-budget.json';
export const DEFAULT_TIER_BUDGETS = Object.freeze({
  unitMs: 3_000,
  integrationMs: 15_000,
  scriptsMs: 15_000,
});
export const DEFAULT_WARN_RATIO = 0.85;
export const DEFAULT_HEADROOM_MULTIPLIER = 1.5;

/**
 * Round a computed budget ceiling up to the next `stepMs` boundary (minimum `minMs`).
 *
 * @param {number} durationMs
 * @param {number} headroomMultiplier
 * @param {number} minMs
 * @param {number} [stepMs]
 * @returns {number}
 */
function roundBudgetCeiling(durationMs, headroomMultiplier, minMs, stepMs = 500) {
  const scaled = Math.ceil((durationMs * headroomMultiplier) / stepMs) * stepMs;
  return Math.max(minMs, scaled);
}

/**
 * Resolve the default duration cap (ms) for a test tier.
 *
 * @param {string} tier
 * @param {{ unitMs?: number, integrationMs?: number, scriptsMs?: number }} [defaults]
 * @returns {number}
 */
export function getTierDefaultCapMs(tier, defaults = DEFAULT_TIER_BUDGETS) {
  if (tier === 'unit') return defaults.unitMs ?? DEFAULT_TIER_BUDGETS.unitMs;
  if (tier === 'scripts') return defaults.scriptsMs ?? DEFAULT_TIER_BUDGETS.scriptsMs;
  return defaults.integrationMs ?? DEFAULT_TIER_BUDGETS.integrationMs;
}

/**
 * Load and validate a committed duration budget baseline JSON file.
 *
 * @param {string} baselinePath
 * @returns {{
 *   baseline: { schema: string, defaults: { unitMs: number, integrationMs: number, scriptsMs: number }, files: Record<string, number> } | null,
 *   error: string | null,
 * }}
 */
export function loadDurationBaseline(baselinePath) {
  let raw;
  try {
    raw = fs.readFileSync(baselinePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { baseline: null, error: null };
    return {
      baseline: null,
      error: `cannot read ${path.basename(baselinePath)}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return {
      baseline: null,
      error: `${path.basename(baselinePath)} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const defaults = data?.defaults;
  const files = data?.files;
  const defaultsValid =
    defaults &&
    typeof defaults === 'object' &&
    !Array.isArray(defaults) &&
    Number.isInteger(defaults.unitMs) &&
    defaults.unitMs > 0 &&
    Number.isInteger(defaults.integrationMs) &&
    defaults.integrationMs > 0 &&
    Number.isInteger(defaults.scriptsMs) &&
    defaults.scriptsMs > 0;
  const filesValid =
    files &&
    typeof files === 'object' &&
    !Array.isArray(files) &&
    Object.entries(files).every(
      ([k, v]) => typeof k === 'string' && k.startsWith('test/') && Number.isInteger(v) && v > 0
    );

  if (!data || data.schema !== BUDGET_SCHEMA || !defaultsValid || !filesValid) {
    return {
      baseline: null,
      error: `${path.basename(baselinePath)} must match schema ${BUDGET_SCHEMA} with positive integer defaults and test/ file ceilings`,
    };
  }

  return {
    baseline: {
      schema: data.schema,
      defaults: {
        unitMs: defaults.unitMs,
        integrationMs: defaults.integrationMs,
        scriptsMs: defaults.scriptsMs,
      },
      files: { ...files },
    },
    error: null,
  };
}

/**
 * Build a fresh duration budget baseline containing only files exceeding their tier default cap.
 *
 * @param {{ files: { file: string, tier: string, durationMs: number }[] }} report
 * @param {{ defaults?: { unitMs: number, integrationMs: number, scriptsMs: number }, headroomMultiplier?: number }} [opts]
 */
export function buildDurationBaseline(report, opts = {}) {
  const defaults = {
    unitMs: opts.defaults?.unitMs ?? DEFAULT_TIER_BUDGETS.unitMs,
    integrationMs: opts.defaults?.integrationMs ?? DEFAULT_TIER_BUDGETS.integrationMs,
    scriptsMs: opts.defaults?.scriptsMs ?? DEFAULT_TIER_BUDGETS.scriptsMs,
  };
  const headroom =
    Number.isFinite(opts.headroomMultiplier) && (opts.headroomMultiplier ?? 0) >= 1
      ? /** @type {number} */ (opts.headroomMultiplier)
      : DEFAULT_HEADROOM_MULTIPLIER;

  /** @type {Record<string, number>} */
  const files = {};
  const sorted = [...(report.files ?? [])].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  for (const entry of sorted) {
    const cap = getTierDefaultCapMs(entry.tier, defaults);
    if (entry.durationMs > cap) {
      files[entry.file] = roundBudgetCeiling(entry.durationMs, headroom, cap + 500);
    }
  }

  return { schema: BUDGET_SCHEMA, defaults, files };
}

/**
 * Downward-only baseline update: lowers ceilings when tests speed up and removes resolved/deleted entries.
 * Never raises an existing ceiling and never adds new files.
 *
 * @param {{ files: { file: string, tier: string, durationMs: number }[] }} report
 * @param {{ schema: string, defaults: { unitMs: number, integrationMs: number, scriptsMs: number }, files: Record<string, number> }} baseline
 * @param {{ headroomMultiplier?: number, partial?: boolean }} [opts]
 */
export function lowerDurationBaseline(report, baseline, opts = {}) {
  const defaults = {
    unitMs: baseline.defaults?.unitMs ?? DEFAULT_TIER_BUDGETS.unitMs,
    integrationMs: baseline.defaults?.integrationMs ?? DEFAULT_TIER_BUDGETS.integrationMs,
    scriptsMs: baseline.defaults?.scriptsMs ?? DEFAULT_TIER_BUDGETS.scriptsMs,
  };
  const headroom =
    Number.isFinite(opts.headroomMultiplier) && (opts.headroomMultiplier ?? 0) >= 1
      ? /** @type {number} */ (opts.headroomMultiplier)
      : DEFAULT_HEADROOM_MULTIPLIER;
  const partial = Boolean(opts.partial);

  /** @type {Map<string, { file: string, tier: string, durationMs: number }>} */
  const measured = new Map();
  for (const f of report.files ?? []) measured.set(f.file, f);

  /** @type {Record<string, number>} */
  const files = {};
  for (const key of Object.keys(baseline.files ?? {}).sort()) {
    const baseCeil = baseline.files[key];
    const now = measured.get(key);
    if (!now) {
      if (partial) files[key] = baseCeil;
      continue;
    }
    const cap = getTierDefaultCapMs(now.tier, defaults);
    if (now.durationMs <= cap) continue;
    const candidate = roundBudgetCeiling(now.durationMs, headroom, cap + 500);
    files[key] = Math.min(baseCeil, candidate);
  }

  return { schema: BUDGET_SCHEMA, defaults, files };
}

/**
 * Evaluate measured test file durations against tier defaults and baselined ceilings.
 *
 * @param {{ files: { file: string, tier: string, durationMs: number }[] }} report
 * @param {{ defaults: { unitMs: number, integrationMs: number, scriptsMs: number }, files: Record<string, number> } | null} baseline
 * @param {{ tolerance?: number, warnRatio?: number, partial?: boolean }} [opts]
 * @returns {{
 *   ok: boolean,
 *   checkedCount: number,
 *   baselinedCount: number,
 *   violations: { file: string, tier: string, durationMs: number, ceilingMs: number, source: 'baseline' | 'tier-default' }[],
 *   warnings: { file: string, kind: 'near-budget' | 'shrink-candidate' | 'stale-baseline', message: string }[],
 * }}
 */
export function evaluateDurationBudget(report, baseline, opts = {}) {
  const defaults = baseline?.defaults ?? DEFAULT_TIER_BUDGETS;
  const baselineFiles = baseline?.files ?? {};
  const tolerance =
    Number.isFinite(opts.tolerance) && (opts.tolerance ?? 0) > 0 ? /** @type {number} */ (opts.tolerance) : 1.0;
  const warnRatio =
    Number.isFinite(opts.warnRatio) && (opts.warnRatio ?? 0) > 0 && (opts.warnRatio ?? 0) <= 1
      ? /** @type {number} */ (opts.warnRatio)
      : DEFAULT_WARN_RATIO;
  const partial = Boolean(opts.partial);

  /** @type {{ file: string, tier: string, durationMs: number, ceilingMs: number, source: 'baseline' | 'tier-default' }[]} */
  const violations = [];
  /** @type {{ file: string, kind: 'near-budget' | 'shrink-candidate' | 'stale-baseline', message: string }[]} */
  const warnings = [];
  /** @type {Set<string>} */
  const seenFiles = new Set();

  for (const entry of report.files ?? []) {
    seenFiles.add(entry.file);
    const baseCeil = baselineFiles[entry.file];
    const tierCap = getTierDefaultCapMs(entry.tier, defaults);
    const rawCeiling = baseCeil ?? tierCap;
    const ceilingMs = Math.round(rawCeiling * tolerance);
    const source = baseCeil !== undefined ? 'baseline' : 'tier-default';

    if (entry.durationMs > ceilingMs) {
      violations.push({
        file: entry.file,
        tier: entry.tier,
        durationMs: entry.durationMs,
        ceilingMs,
        source,
      });
    } else if (entry.durationMs >= ceilingMs * warnRatio) {
      warnings.push({
        file: entry.file,
        kind: 'near-budget',
        message: `${Math.round(entry.durationMs)}ms is >= ${Math.round(warnRatio * 100)}% of ${ceilingMs}ms (${source})`,
      });
    } else if (baseCeil !== undefined && entry.durationMs <= tierCap * 0.7) {
      warnings.push({
        file: entry.file,
        kind: 'shrink-candidate',
        message: `${Math.round(entry.durationMs)}ms is well below tier default ${tierCap}ms; lower baseline with --update-baseline`,
      });
    }
  }

  if (!partial) {
    for (const key of Object.keys(baselineFiles).sort()) {
      if (!seenFiles.has(key)) {
        warnings.push({
          file: key,
          kind: 'stale-baseline',
          message: 'baselined file was not present in full timing report; clean up with --update-baseline',
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    checkedCount: seenFiles.size,
    baselinedCount: Object.keys(baselineFiles).length,
    violations,
    warnings,
  };
}

/**
 * Serialize a duration budget baseline deterministically with sorted file keys.
 *
 * @param {{ schema: string, defaults: { unitMs: number, integrationMs: number, scriptsMs: number }, files: Record<string, number> }} baseline
 * @returns {string}
 */
export function serializeDurationBaseline(baseline) {
  const sortedFiles = Object.fromEntries(
    Object.entries(baseline.files ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
  return `${JSON.stringify({ schema: baseline.schema, defaults: baseline.defaults, files: sortedFiles }, null, 2)}\n`;
}

/**
 * Atomically write the duration budget baseline with 0600 permissions via `writeFileAtomic`.
 *
 * @param {string} baselinePath
 * @param {{ schema: string, defaults: { unitMs: number, integrationMs: number, scriptsMs: number }, files: Record<string, number> }} baseline
 */
export function writeDurationBaselineAtomic(baselinePath, baseline) {
  writeFileAtomic(baselinePath, serializeDurationBaseline(baseline), { mode: 0o600 });
}

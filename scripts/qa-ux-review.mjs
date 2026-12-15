#!/usr/bin/env node
// Continual TUI UX Review & hm-qa Ledger Pipeline (#755).
// Supports:
// - Writing daily/nightly hm-qa metrics (`metrics/<date>.json`)
// - Fingerprinting findings by `surface-id + rule-id` in `ux-ledger.jsonl`
// - Maintainer dismissal tracking with 2-release cooldown
// - Dual-model (Codex + Claude) >= Medium consensus filter (single-model -> weekly digest)
// - Hard weekly cap (<= 3 new Backlog UX issues/week)
// - Before/After mockup + replay steps + numeric target payload validation & formatting
// - Release-to-release UX Delta summary table for release notes
// Zero runtime dependencies (Node >= 20, ESM, shell: false).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAppVersion } from '../src/app-version.js';
import { writeFileAtomic } from '../src/fs-safe.js';
import { redactSmokeText } from './lib/smoke-remote-core.mjs';
import { formatUxDeltaMarkdown } from './lib/ux-invariants.mjs';

export const DEFAULT_MAX_PER_WEEK = 3;
export const DEFAULT_COOLDOWN_RELEASES = 2;
export const SEVERITY_RANK = Object.freeze({ low: 1, medium: 2, high: 3, critical: 4 });
const VALID_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const usage = (message) => Object.assign(new Error(message), { code: 'USAGE', exitCode: 2 });
const writePrivate = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, data, { mode: 0o600, tmpPrefix: '.hm-ux-qa' });
};

/**
 * Normalize a severity label to `low | medium | high | critical`.
 * @param {unknown} raw
 */
export function normalizeSeverity(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (Object.hasOwn(SEVERITY_RANK, s)) return s;
  return 'low';
}

/**
 * Deterministic finding fingerprint keyed strictly by `surface-id + rule-id`.
 * @param {string} surfaceId
 * @param {string} ruleId
 */
export function buildFindingFingerprint(surfaceId, ruleId) {
  const sId = String(surfaceId || '').trim().toLowerCase();
  const rId = String(ruleId || '').trim().toLowerCase();
  if (!sId || !rId) throw usage('Both surfaceId and ruleId are required to build a fingerprint.');
  const key = `${sId}::${rId}`;
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  return { key, surfaceId: sId, ruleId: rId, hash };
}

/**
 * Parse a `ux-ledger.jsonl` file into an array of ledger records.
 * @param {string} ledgerPath
 */
export function readUxLedger(ledgerPath) {
  try {
    const raw = fs.readFileSync(ledgerPath, 'utf8');
    const entries = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      entries.push(JSON.parse(trimmed));
    }
    return entries;
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
}

/**
 * Atomically write `ux-ledger.jsonl` with mode `0600` (merging existing + appended entries).
 * @param {string} ledgerPath
 * @param {any[]} entries
 */
export function writeUxLedger(ledgerPath, entries) {
  const body = entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
  writePrivate(ledgerPath, body);
}

export function appendUxLedger(ledgerPath, newEntries) {
  const existing = readUxLedger(ledgerPath);
  const merged = [...existing, ...newEntries];
  writeUxLedger(ledgerPath, merged);
  return merged;
}

/**
 * Parse semver into `[major, minor, patch]` or return null if unparseable.
 * @param {unknown} version
 */
function parseSemver(version) {
  const m = SEMVER_RE.exec(String(version || '').trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/**
 * Estimate how many releases have elapsed between `dismissedRelease` and `currentRelease`.
 * Supports either an explicit ordered `releaseHistory` list or semver minor/major distance.
 * @param {string} dismissedRelease
 * @param {string} currentRelease
 * @param {string[]} [releaseHistory]
 */
export function countReleasesBetween(dismissedRelease, currentRelease, releaseHistory = null) {
  if (!dismissedRelease || !currentRelease) return 0;
  const cleanDismissed = String(dismissedRelease).replace(/^v/, '').trim();
  const cleanCurrent = String(currentRelease).replace(/^v/, '').trim();
  if (cleanDismissed === cleanCurrent) return 0;
  if (Array.isArray(releaseHistory) && releaseHistory.length > 0) {
    const norm = releaseHistory.map((r) => String(r).replace(/^v/, '').trim());
    const fromIdx = norm.indexOf(cleanDismissed);
    const toIdx = norm.indexOf(cleanCurrent);
    if (fromIdx >= 0 && toIdx >= 0) return Math.max(0, toIdx - fromIdx);
  }
  const a = parseSemver(cleanDismissed);
  const b = parseSemver(cleanCurrent);
  if (!a || !b) return 0;
  if (b[0] < a[0]) return 0;
  if (b[0] > a[0]) return (b[0] - a[0]) * 10 + Math.max(0, b[1] - a[1]);
  if (b[1] > a[1]) return b[1] - a[1];
  return 0;
}

/**
 * Check whether a finding fingerprint is currently suppressed by a maintainer dismissal cooldown
 * or an already-filed open ledger entry.
 * @param {string} fingerprintKey
 * @param {any[]} ledger
 * @param {{ currentRelease?: string, cooldownReleases?: number, releaseHistory?: string[] }} [opts]
 */
export function checkLedgerStatus(fingerprintKey, ledger, opts = {}) {
  const currentRelease = opts.currentRelease || getAppVersion();
  const defaultCooldown = Number.isInteger(opts.cooldownReleases) ? opts.cooldownReleases : DEFAULT_COOLDOWN_RELEASES;
  const matching = (ledger || []).filter((e) => e?.fingerprint === fingerprintKey);
  if (matching.length === 0) return { suppressed: false, reason: null, entry: null };

  // Inspect latest entry for this fingerprint.
  const latest = matching[matching.length - 1];
  if (latest.status === 'filed' && !latest.resolvedAt) {
    return { suppressed: true, reason: 'already-filed', entry: latest };
  }
  if (latest.status === 'dismissed') {
    const cooldown = Number.isInteger(latest.cooldownReleases) ? latest.cooldownReleases : defaultCooldown;
    const elapsed = countReleasesBetween(latest.release, currentRelease, opts.releaseHistory);
    if (elapsed < cooldown) {
      return {
        suppressed: true,
        reason: 'dismissal-cooldown',
        releasesElapsed: elapsed,
        cooldownReleases: cooldown,
        entry: latest,
      };
    }
  }
  return { suppressed: false, reason: null, entry: latest };
}

/**
 * Count how many Backlog UX issues were already filed in the rolling 7-day window ending at `nowMs`.
 * @param {any[]} ledger
 * @param {number} [nowMs]
 */
export function countFiledInRollingWeek(ledger, nowMs = Date.now()) {
  const cutoff = nowMs - WEEK_MS;
  let count = 0;
  for (const e of ledger || []) {
    if (e?.status !== 'filed') continue;
    const ts = Date.parse(e.recordedAt || e.filedAt || '');
    if (Number.isFinite(ts) && ts >= cutoff && ts <= nowMs + 60_000) count += 1;
  }
  return count;
}

/**
 * Validate required Backlog UX proposal fields (Before/After text mockup, replay steps, numeric target).
 * @param {any} proposal
 */
export function validateProposalPayload(proposal) {
  const errors = [];
  const before = typeof proposal?.before === 'string' ? proposal.before.trim() : '';
  const after = typeof proposal?.after === 'string' ? proposal.after.trim() : '';
  const replaySteps = Array.isArray(proposal?.replaySteps)
    ? proposal.replaySteps.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const target = proposal?.numericTarget;
  const hasNumericTarget =
    (typeof target === 'string' && /\d+\s*->\s*\d+/.test(target)) ||
    (target &&
      typeof target === 'object' &&
      typeof target.metric === 'string' &&
      target.metric.trim().length > 0 &&
      Number.isFinite(Number(target.from)) &&
      Number.isFinite(Number(target.to)) &&
      Number(target.from) !== Number(target.to));

  if (!before) errors.push('missing non-empty Before text mockup');
  if (!after) errors.push('missing non-empty After text mockup');
  if (replaySteps.length === 0) errors.push('missing replaySteps');
  if (!hasNumericTarget) errors.push('missing numericTarget (e.g. { metric: "rows", from: 10, to: 4 })');
  return { ok: errors.length === 0, errors };
}

function formatNumericTarget(target) {
  if (typeof target === 'string') return redactSmokeText(target.trim());
  return `${redactSmokeText(target.metric)}: ${Number(target.from)} -> ${Number(target.to)}`;
}

/**
 * Build a redacted GitHub Backlog issue payload from a vetted proposal.
 * @param {any} proposal
 */
export function buildUxIssuePayload(proposal) {
  const fp = buildFindingFingerprint(proposal.surfaceId, proposal.ruleId);
  const targetText = formatNumericTarget(proposal.numericTarget);
  const title = redactSmokeText(
    proposal.title || `ux(${fp.surfaceId}): fix ${fp.ruleId} (${targetText})`
  ).slice(0, 120);
  const before = redactSmokeText(String(proposal.before || '').trim());
  const after = redactSmokeText(String(proposal.after || '').trim());
  const replaySteps = (proposal.replaySteps || []).map((s, i) => `${i + 1}. ${redactSmokeText(String(s))}`);
  const models = Array.isArray(proposal.models) && proposal.models.length ? proposal.models.join(' + ') : 'deterministic-budget';
  const body = [
    `<!-- ux-fingerprint: ${fp.key} -->`,
    '## Summary',
    '',
    redactSmokeText(proposal.rationale || `UX quality gate finding on \`${fp.surfaceId}\` (\`${fp.ruleId}\`).`),
    '',
    `- **Surface:** \`${fp.surfaceId}\``,
    `- **Rule:** \`${fp.ruleId}\``,
    `- **Severity:** \`${normalizeSeverity(proposal.severity)}\``,
    `- **Source:** ${models}`,
    `- **Numeric target:** \`${targetText}\``,
    '',
    '## Replay Steps',
    '',
    ...replaySteps,
    '',
    '## Before',
    '',
    '```text',
    before,
    '```',
    '',
    '## After (Proposed)',
    '',
    '```text',
    after,
    '```',
    '',
  ].join('\n');

  return {
    fingerprint: fp.key,
    fingerprintHash: fp.hash,
    surfaceId: fp.surfaceId,
    ruleId: fp.ruleId,
    severity: normalizeSeverity(proposal.severity),
    title,
    milestone: 'Backlog',
    labels: ['type: feature', 'area: tui', 'ux-pipeline'],
    numericTarget: targetText,
    body,
  };
}

/**
 * Zero-spam proposal gate (Part 3):
 * - Broken deterministic budgets are always eligible.
 * - Model-critic findings require BOTH Codex and Claude agreement at >= Medium severity.
 * - Single-model or < Medium suggestions route to `weeklyDigest`.
 * - Suppresses fingerprints already filed or inside their 2-release dismissal cooldown.
 * - Validates Before/After mockup, replay steps, and numeric target.
 * - Enforces hard weekly cap (`<= maxPerWeek`, default 3).
 *
 * @param {{
 *   budgetFindings?: any[],
 *   modelFindings?: any[],
 *   ledger?: any[],
 *   currentRelease?: string,
 *   nowMs?: number,
 *   maxPerWeek?: number,
 *   cooldownReleases?: number,
 *   releaseHistory?: string[],
 * }} input
 */
export function filterUxProposals({
  budgetFindings = [],
  modelFindings = [],
  ledger = [],
  currentRelease = getAppVersion(),
  nowMs = Date.now(),
  maxPerWeek = DEFAULT_MAX_PER_WEEK,
  cooldownReleases = DEFAULT_COOLDOWN_RELEASES,
  releaseHistory = null,
} = {}) {
  const candidates = [];
  const weeklyDigest = [];
  const suppressed = [];
  const rejected = [];

  // 1. Broken deterministic budgets always qualify as high-signal candidates.
  for (const b of budgetFindings) {
    const fp = buildFindingFingerprint(b.surfaceId, b.ruleId);
    candidates.push({
      ...b,
      fingerprint: fp.key,
      surfaceId: fp.surfaceId,
      ruleId: fp.ruleId,
      source: 'budget',
      models: ['deterministic-budget'],
      severity: normalizeSeverity(b.severity || 'high'),
      priority: 100 + (SEVERITY_RANK[normalizeSeverity(b.severity || 'high')] || 2),
    });
  }

  // 2. Group dual-model findings by `surface-id + rule-id`.
  /** @type {Map<string, any[]>} */
  const byFp = new Map();
  for (const f of modelFindings) {
    if (!f?.surfaceId || !f?.ruleId) continue;
    const fp = buildFindingFingerprint(f.surfaceId, f.ruleId);
    if (!byFp.has(fp.key)) byFp.set(fp.key, []);
    byFp.get(fp.key).push({ ...f, fingerprint: fp.key, surfaceId: fp.surfaceId, ruleId: fp.ruleId });
  }

  for (const [fpKey, items] of byFp.entries()) {
    const codex = items.find((i) => String(i.model || '').toLowerCase().includes('codex'));
    const claude = items.find((i) => String(i.model || '').toLowerCase().includes('claude'));
    const codexRank = codex ? SEVERITY_RANK[normalizeSeverity(codex.severity)] : 0;
    const claudeRank = claude ? SEVERITY_RANK[normalizeSeverity(claude.severity)] : 0;

    if (codex && claude && codexRank >= SEVERITY_RANK.medium && claudeRank >= SEVERITY_RANK.medium) {
      // Avoid duplicating an already-added budget violation with the same fingerprint.
      if (candidates.some((c) => c.fingerprint === fpKey)) continue;
      const mergedSeverity = codexRank >= claudeRank ? normalizeSeverity(codex.severity) : normalizeSeverity(claude.severity);
      candidates.push({
        surfaceId: codex.surfaceId,
        ruleId: codex.ruleId,
        fingerprint: fpKey,
        source: 'dual-model-consensus',
        models: ['codex', 'claude'],
        severity: mergedSeverity,
        title: codex.title || claude.title,
        rationale: [codex.rationale, claude.rationale].filter(Boolean).join(' / '),
        before: codex.before || claude.before,
        after: codex.after || claude.after,
        replaySteps: codex.replaySteps?.length ? codex.replaySteps : claude.replaySteps,
        numericTarget: codex.numericTarget || claude.numericTarget,
        priority: 50 + Math.max(codexRank, claudeRank),
      });
    } else {
      for (const item of items) {
        weeklyDigest.push({
          fingerprint: fpKey,
          surfaceId: item.surfaceId,
          ruleId: item.ruleId,
          model: item.model || 'unknown',
          severity: normalizeSeverity(item.severity),
          title: redactSmokeText(item.title || `${item.surfaceId}: ${item.ruleId}`),
          rationale: redactSmokeText(item.rationale || ''),
          digestReason: codex && claude ? 'below-medium-severity' : 'single-model-only',
        });
      }
    }
  }

  // 3. Apply ledger deduplication, dismissal cooldown, and Before/After payload validation.
  const vetted = [];
  for (const cand of candidates) {
    const status = checkLedgerStatus(cand.fingerprint, ledger, {
      currentRelease,
      cooldownReleases,
      releaseHistory,
    });
    if (status.suppressed) {
      suppressed.push({
        fingerprint: cand.fingerprint,
        surfaceId: cand.surfaceId,
        ruleId: cand.ruleId,
        reason: status.reason,
        releasesElapsed: status.releasesElapsed ?? null,
      });
      continue;
    }
    const valid = validateProposalPayload(cand);
    if (!valid.ok) {
      rejected.push({
        fingerprint: cand.fingerprint,
        surfaceId: cand.surfaceId,
        ruleId: cand.ruleId,
        errors: valid.errors,
      });
      continue;
    }
    vetted.push(cand);
  }

  // 4. Deterministic priority sort + weekly hard cap.
  vetted.sort((a, b) => b.priority - a.priority || a.fingerprint.localeCompare(b.fingerprint));
  const filedThisWeek = countFiledInRollingWeek(ledger, nowMs);
  const remainingQuota = Math.max(0, maxPerWeek - filedThisWeek);
  const toFile = vetted.slice(0, remainingQuota).map((c) => buildUxIssuePayload(c));
  const deferred = vetted.slice(remainingQuota).map((c) => ({
    fingerprint: c.fingerprint,
    surfaceId: c.surfaceId,
    ruleId: c.ruleId,
    severity: c.severity,
    reason: 'weekly-cap-reached',
  }));

  for (const d of deferred) {
    weeklyDigest.push({
      fingerprint: d.fingerprint,
      surfaceId: d.surfaceId,
      ruleId: d.ruleId,
      model: 'consensus-deferred',
      severity: d.severity,
      title: `${d.surfaceId}: ${d.ruleId} (deferred by <= ${maxPerWeek}/week cap)`,
      rationale: 'Eligible proposal queued for next week after reaching weekly Backlog issue cap.',
      digestReason: 'weekly-cap-reached',
    });
  }

  return {
    filedThisWeek,
    maxPerWeek,
    remainingQuota,
    toFile,
    deferred,
    weeklyDigest,
    suppressed,
    rejected,
  };
}

/**
 * Format the non-filing weekly digest markdown for `hm-qa/digest/<date>.md`.
 */
export function formatWeeklyDigestMarkdown({ date, version, gateResult }) {
  const lines = [
    `# Weekly UX Review Digest (${date})`,
    '',
    `Version: \`${version}\` · Auto-file candidates: ${gateResult.toFile.length} (quota ${gateResult.filedThisWeek}/${gateResult.maxPerWeek} used this week) · Digest items: ${gateResult.weeklyDigest.length} · Suppressed: ${gateResult.suppressed.length}`,
    '',
  ];
  if (gateResult.weeklyDigest.length === 0) {
    lines.push('No single-model or deferred suggestions recorded for this period.');
  } else {
    lines.push('| Fingerprint | Model | Severity | Reason | Summary |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const d of gateResult.weeklyDigest) {
      const safeTitle = redactSmokeText(d.title).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
      lines.push(
        `| \`${d.fingerprint}\` | ${d.model} | ${d.severity} | ${d.digestReason} | ${safeTitle} |`
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Compute structured release-to-release UX delta summary alongside its Markdown table.
 */
export function computeUxDelta(prevMetrics, nextMetrics) {
  const prevSurfaces = prevMetrics?.surfaces || {};
  const nextSurfaces = nextMetrics?.surfaces || {};
  const allIds = [...new Set([...Object.keys(prevSurfaces), ...Object.keys(nextSurfaces)])].sort();
  const tracked = ['footerItems', 'primaryActionRows', 'keypressesToFix', 'deadEnds', 'unreachableDigits', 'duplicateChrome', 'clipping', 'redactionLeaks'];
  const changes = [];
  let improved = 0;
  let regressed = 0;

  for (const id of allIds) {
    const p = prevSurfaces[id];
    const n = nextSurfaces[id];
    if (!p || !n) {
      changes.push({ surfaceId: id, status: p ? 'removed' : 'added', deltas: {} });
      continue;
    }
    const deltas = {};
    let dir = 0;
    for (const metric of tracked) {
      if (typeof p[metric] !== 'number' || typeof n[metric] !== 'number' || p[metric] === n[metric]) continue;
      deltas[metric] = { from: p[metric], to: n[metric], delta: n[metric] - p[metric] };
      if (n[metric] > p[metric]) dir = 1;
      else if (dir === 0) dir = -1;
    }
    if (Object.keys(deltas).length > 0) {
      const status = dir > 0 ? 'regressed' : 'improved';
      if (dir > 0) regressed += 1;
      else improved += 1;
      changes.push({ surfaceId: id, status, deltas });
    }
  }
  return {
    fromVersion: prevMetrics?.version || 'previous',
    toVersion: nextMetrics?.version || 'current',
    surfacesCompared: allIds.length,
    improved,
    regressed,
    changes,
    markdown: formatUxDeltaMarkdown(prevMetrics, nextMetrics),
  };
}

export const HELP = `Usage:
  node scripts/qa-ux-review.mjs --out <dir> [options]

Options:
  --out, --hm-qa-dir <dir>   Output root for hm-qa metrics, ledger, proposals, and digest
  --metrics <file>           Captured metrics JSON from ux-gallery or ux-check
  --ledger <file>            Path to ux-ledger.jsonl (default: <out>/ux-ledger.jsonl)
  --codex-findings <file>    JSON array of Codex UX critic findings
  --claude-findings <file>   JSON array of Claude Opus UX critic findings
  --findings <file>          Combined JSON array of dual-model findings
  --release <semver>         Release version for ledger/cooldown tracking (default: package version)
  --date <YYYY-MM-DD>        Date stamp for metrics/<date>.json (default: today UTC)
  --max-per-week <N>         Hard cap on new Backlog UX issues/week (default: 3, range 1..10)
  --cooldown-releases <N>    Dismissal cooldown in releases (default: 2, range 0..10)
  --dismiss <surface::rule>  Record a maintainer dismissal in ux-ledger.jsonl
  --reason <text>            Reason for --dismiss
  --compare-from <file>      Previous release metrics JSON for UX Delta summary
  --compare-to <file>        Candidate release metrics JSON (defaults to --metrics)
  --json                     Print machine-readable JSON summary to stdout
  -h, --help                 Show this help

Exit codes: 0 ok, 1 error, 2 usage error.`;

export function parseQaUxReviewArgs(argv) {
  const valueFlags = [
    '--out',
    '--hm-qa-dir',
    '--metrics',
    '--ledger',
    '--codex-findings',
    '--claude-findings',
    '--findings',
    '--release',
    '--date',
    '--max-per-week',
    '--cooldown-releases',
    '--dismiss',
    '--reason',
    '--compare-from',
    '--compare-to',
  ];
  const boolFlags = ['--json'];
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { help: true };
    if (boolFlags.includes(arg)) values[arg] = true;
    else if (valueFlags.includes(arg)) {
      const val = argv[++i];
      if (val === undefined || val.startsWith('--')) throw usage(`${arg} requires a value.`);
      values[arg] = val;
    } else throw usage(`Unknown argument "${arg}".`);
  }

  const outDir = values['--out'] || values['--hm-qa-dir'] ? path.resolve(values['--out'] || values['--hm-qa-dir']) : null;
  const date = values['--date'] || new Date().toISOString().slice(0, 10);
  if (!VALID_DATE_RE.test(date)) throw usage(`Invalid --date "${date}". Expected YYYY-MM-DD.`);

  const maxPerWeek = values['--max-per-week'] !== undefined ? Number(values['--max-per-week']) : DEFAULT_MAX_PER_WEEK;
  if (!Number.isInteger(maxPerWeek) || maxPerWeek < 1 || maxPerWeek > 10) {
    throw usage('--max-per-week must be an integer 1..10.');
  }

  const cooldownReleases =
    values['--cooldown-releases'] !== undefined ? Number(values['--cooldown-releases']) : DEFAULT_COOLDOWN_RELEASES;
  if (!Number.isInteger(cooldownReleases) || cooldownReleases < 0 || cooldownReleases > 10) {
    throw usage('--cooldown-releases must be an integer 0..10.');
  }

  if (!outDir && !values['--compare-from'] && !values['--dismiss']) {
    throw usage('Requires --out <dir>, --compare-from <file>, or --dismiss <surface::rule>.');
  }
  if (values['--dismiss'] && !values['--reason']) {
    throw usage('--dismiss requires --reason <text>.');
  }

  return {
    help: false,
    outDir,
    metricsPath: values['--metrics'] ? path.resolve(values['--metrics']) : null,
    ledgerPath: values['--ledger']
      ? path.resolve(values['--ledger'])
      : outDir
        ? path.join(outDir, 'ux-ledger.jsonl')
        : null,
    codexFindingsPath: values['--codex-findings'] ? path.resolve(values['--codex-findings']) : null,
    claudeFindingsPath: values['--claude-findings'] ? path.resolve(values['--claude-findings']) : null,
    findingsPath: values['--findings'] ? path.resolve(values['--findings']) : null,
    release: values['--release'] || getAppVersion(),
    date,
    maxPerWeek,
    cooldownReleases,
    dismiss: values['--dismiss'] || null,
    reason: values['--reason'] || null,
    compareFromPath: values['--compare-from'] ? path.resolve(values['--compare-from']) : null,
    compareToPath: values['--compare-to'] ? path.resolve(values['--compare-to']) : null,
    json: Boolean(values['--json']),
  };
}

function loadJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function loadFindings(opts) {
  const all = [];
  if (opts.findingsPath) {
    const parsed = loadJson(opts.findingsPath);
    if (Array.isArray(parsed)) all.push(...parsed);
  }
  if (opts.codexFindingsPath) {
    const parsed = loadJson(opts.codexFindingsPath);
    if (Array.isArray(parsed)) all.push(...parsed.map((f) => ({ ...f, model: f.model || 'codex' })));
  }
  if (opts.claudeFindingsPath) {
    const parsed = loadJson(opts.claudeFindingsPath);
    if (Array.isArray(parsed)) all.push(...parsed.map((f) => ({ ...f, model: f.model || 'claude' })));
  }
  return all;
}

/**
 * Extract deterministic broken-budget findings from a metrics report.
 * @param {any} metrics
 */
export function extractBudgetFindingsFromMetrics(metrics) {
  const out = [];
  for (const [surfaceId, s] of Object.entries(metrics?.surfaces || {})) {
    for (const v of s.violations || []) {
      out.push({
        surfaceId,
        ruleId: v.ruleId,
        severity: v.severity || 'high',
        title: `ux(${surfaceId}): fix ${v.ruleId}`,
        rationale: v.message || `Broken UX budget on ${surfaceId}`,
        before: v.before || `Surface ${surfaceId} (${v.viewport || '60x18'}) violated ${v.ruleId}: ${v.message}`,
        after: v.after || `Surface ${surfaceId} satisfies ${v.ruleId} budget (0 violations)`,
        replaySteps: [`Open fixture "${s.fixture || 'default'}"`, `Navigate to surface "${surfaceId}"`],
        numericTarget: v.numericTarget || { metric: v.ruleId, from: Math.max(1, s.violationCount || 1), to: 0 },
      });
    }
  }
  return out;
}

export function runQaUxReview(opts) {
  const result = {
    date: opts.date,
    release: opts.release,
    metricsFile: null,
    ledgerFile: opts.ledgerPath,
    digestFile: null,
    proposalsFile: null,
    deltaFile: null,
    dismissed: null,
    gate: null,
    delta: null,
  };

  if (opts.dismiss) {
    const parts = String(opts.dismiss).split('::');
    if (parts.length !== 2 || !parts[0].trim() || !parts[1].trim()) {
      throw usage('--dismiss must use format "<surface-id>::<rule-id>".');
    }
    if (!opts.ledgerPath) throw usage('--dismiss requires --ledger or --out.');
    const fp = buildFindingFingerprint(parts[0], parts[1]);
    const entry = {
      fingerprint: fp.key,
      fingerprintHash: fp.hash,
      surfaceId: fp.surfaceId,
      ruleId: fp.ruleId,
      status: 'dismissed',
      reason: redactSmokeText(opts.reason),
      release: opts.release,
      cooldownReleases: opts.cooldownReleases,
      recordedAt: new Date(`${opts.date}T00:00:00Z`).toISOString(),
    };
    appendUxLedger(opts.ledgerPath, [entry]);
    result.dismissed = entry;
  }

  let metrics = null;
  if (opts.metricsPath) {
    metrics = loadJson(opts.metricsPath);
    if (opts.outDir) {
      const dailyPath = path.join(opts.outDir, 'metrics', `${opts.date}.json`);
      const payload = {
        schema: 'hm-ux-metrics/1',
        date: opts.date,
        generatedAt: metrics.generatedAt || new Date(`${opts.date}T00:00:00Z`).toISOString(),
        version: opts.release || metrics.version || getAppVersion(),
        summary: metrics.summary || {},
        surfaces: metrics.surfaces || {},
      };
      writePrivate(dailyPath, `${JSON.stringify(payload, null, 2)}\n`);
      result.metricsFile = dailyPath;
    }
  }

  if (opts.outDir && (metrics || opts.findingsPath || opts.codexFindingsPath || opts.claudeFindingsPath)) {
    const ledger = opts.ledgerPath ? readUxLedger(opts.ledgerPath) : [];
    const budgetFindings = metrics ? extractBudgetFindingsFromMetrics(metrics) : [];
    const modelFindings = loadFindings(opts);
    const nowMs = Date.parse(`${opts.date}T12:00:00Z`);
    const gate = filterUxProposals({
      budgetFindings,
      modelFindings,
      ledger,
      currentRelease: opts.release,
      nowMs,
      maxPerWeek: opts.maxPerWeek,
      cooldownReleases: opts.cooldownReleases,
    });
    result.gate = gate;

    const proposalsPath = path.join(opts.outDir, 'proposals.json');
    writePrivate(proposalsPath, `${JSON.stringify(gate, null, 2)}\n`);
    result.proposalsFile = proposalsPath;

    const digestPath = path.join(opts.outDir, 'digest', `${opts.date}.md`);
    writePrivate(digestPath, formatWeeklyDigestMarkdown({ date: opts.date, version: opts.release, gateResult: gate }));
    result.digestFile = digestPath;

    if (opts.ledgerPath) {
      writeUxLedger(opts.ledgerPath, ledger);
    }
  }

  if (opts.compareFromPath) {
    const prevMetrics = loadJson(opts.compareFromPath);
    const nextMetrics = opts.compareToPath ? loadJson(opts.compareToPath) : metrics;
    if (!nextMetrics) throw usage('--compare-from requires --compare-to <file> or --metrics <file>.');
    const delta = computeUxDelta(prevMetrics, nextMetrics);
    result.delta = delta;
    if (opts.outDir) {
      const deltaPath = path.join(opts.outDir, 'ux-delta.md');
      writePrivate(deltaPath, delta.markdown);
      result.deltaFile = deltaPath;
    }
  }

  return result;
}

function main(argv) {
  const opts = parseQaUxReviewArgs(argv);
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  const res = runQaUxReview(opts);
  if (opts.json) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    const parts = [`UX review (${res.date}, v${res.release})`];
    if (res.metricsFile) parts.push(`metrics: ${path.basename(res.metricsFile)}`);
    if (res.gate) {
      parts.push(`proposals: ${res.gate.toFile.length} ready, ${res.gate.weeklyDigest.length} digest, ${res.gate.suppressed.length} suppressed`);
    }
    if (res.delta) parts.push(`delta: +${res.delta.improved} improved, ${res.delta.regressed} regressed`);
    console.log(parts.join(' · '));
  }
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    const safeErr = redactSmokeText(err?.message || String(err)).replace(/[\r\n\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ');
    const onErr = () => {};
    process.stderr.once('error', onErr);
    try {
      process.stderr.write(`${safeErr}\n`, (cbErr) => {
        if (!cbErr) process.stderr.off('error', onErr);
      });
    } catch {
      process.stderr.off('error', onErr);
    }
    process.exitCode = err?.exitCode || 1;
  }
}

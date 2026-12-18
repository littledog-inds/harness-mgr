#!/usr/bin/env node
// Shadow-mode CI failure triage (#842). Runs after a failed CI run: lists the run's failed jobs,
// classifies each with deterministic rules first, and asks TypeSafe's Jev only about the rest.
// Writes triage.json (0600, atomic) and appends a table to $GITHUB_STEP_SUMMARY. It never reruns,
// comments, labels, or fails CI: every runtime failure still exits 0. Only bad arguments exit 2.
// `gh` runs through execFile with `shell: false`; zero runtime npm dependencies.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { writeFileAtomic } from '../src/fs-safe.js';
import {
  auditRedactedItems,
  formatLeakAuditWarning,
  isTrivialAuditLine,
  resolveLeakAuditApiKey,
} from '../src/leak-audit.js';
import { isOfflineMode } from '../src/net.js';
import {
  DERIVED_JOBS,
  JEV_MIN_PROBABILITY,
  JEV_MODEL,
  JEV_USD_PER_MTOK,
  MAX_JOBS,
  askJev,
  buildExcerpt,
  buildJevRequest,
  classifyByRules,
  computeEpisodeId,
  formatSummary,
  jevCategory,
} from './lib/ci-triage-core.mjs';

const USAGE = `Usage: node scripts/ci-failure-triage.mjs [options]

Classify the failed jobs of one GitHub Actions run (shadow mode, read-only).

Options:
  --repo <owner/name>       Repository (default: $GITHUB_REPOSITORY)
  --run-id <id>             Workflow run id (default: $GITHUB_RUN_ID)
  --attempt <n>             Run attempt (default: $GITHUB_RUN_ATTEMPT or 1)
  --out <file>              Report path (default: triage.json)
  --summary <file>          Markdown summary path (default: $GITHUB_STEP_SUMMARY)
  --skip-job <name>         Job name to leave out, such as this triage job (repeatable)
  --leak-audit              Run opt-in advisory Jev second-pass PII/secret audit on redacted excerpts
  -h, --help                Show this help

Environment: TYPESAFE_API_KEY enables Jev for jobs that no rule classifies; without it,
those jobs stay unclassified. GH_TOKEN needs actions: read.
`;

const REPO_RE = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const ID_RE = /^[1-9]\d{0,19}$/;
const WORKFLOW_FILE_RE = /^[\w.-]{1,100}\.ya?ml$/;
const JOB_FIELDS = '{id, name, conclusion, steps: [.steps[]? | {name, conclusion}]}';
const FAILED = new Set(['failure', 'timed_out']);
const CONCURRENCY = 4;

/**
 * Run `gh` without a shell.
 * @param {string[]} args
 * @param {{ env?: Record<string, string | undefined>, timeoutMs?: number }} [opts]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export function runGh(args, { env = process.env, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    execFile('gh', args, { shell: false, windowsHide: true, env, timeout: timeoutMs, maxBuffer: 64 << 20, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/** @param {string} text */
function parseLines(text) {
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

/**
 * Jobs of one run attempt.
 * @param {typeof runGh} gh
 * @returns {Promise<Array<{ id: number, name: string, conclusion: string | null, steps: Array<{ name: string, conclusion: string | null }> }>>}
 */
export async function listJobs(gh, repo, runId, attempt) {
  const res = await gh(['api', '--paginate', `repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`, '--jq', `.jobs[] | ${JOB_FIELDS}`]);
  if (res.code !== 0) throw new Error(`gh api jobs failed (exit ${res.code})`);
  return parseLines(res.stdout);
}

/**
 * Raw job log; gh refuses to print escape sequences without `--allow-escape-sequences`, which older
 * gh releases do not know, so retry without it on an unknown-flag error.
 * @param {typeof runGh} gh
 * @returns {Promise<string | null>}
 */
export async function fetchLog(gh, repo, jobId) {
  const route = `repos/${repo}/actions/jobs/${jobId}/logs`;
  let res = await gh(['api', '--allow-escape-sequences', route]);
  if (res.code !== 0 && /unknown flag/i.test(res.stderr)) res = await gh(['api', route]);
  return res.code === 0 ? res.stdout : null;
}

/**
 * Names of the jobs that failed in the latest finished run of `workflowFile` on main; null when unknown.
 * @param {typeof runGh} gh
 * @returns {Promise<Set<string> | null>}
 */
export async function latestMainFailures(gh, repo, workflowFile) {
  if (!WORKFLOW_FILE_RE.test(workflowFile)) return null;
  const res = await gh(['api', `repos/${repo}/actions/workflows/${workflowFile}/runs?branch=main&status=completed&per_page=1`, '--jq', '.workflow_runs[0] | {id, run_attempt}']);
  if (res.code !== 0) return null;
  try {
    const run = JSON.parse(res.stdout || 'null');
    if (!run || !ID_RE.test(String(run.id)) || !ID_RE.test(String(run.run_attempt))) return null;
    const jobs = await listJobs(gh, repo, String(run.id), String(run.run_attempt));
    return new Set(jobs.filter((j) => FAILED.has(String(j.conclusion))).map((j) => j.name));
  } catch {
    return null;
  }
}

/**
 * @template T, R
 * @param {T[]} items
 * @param {(item: T) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
async function pool(items, fn, limit = CONCURRENCY) {
  const out = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function resolveEpisodeId({ repo, runId, event, ref, sha, leakAudit }) {
  const raw = computeEpisodeId({ repo, runId, event, ref, sha });
  if (!leakAudit) return raw;
  const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return `episode-${digest}`;
}

/**
 * Triage one run. Throws only on a failed job listing; `main` turns that into a report.
 *
 * @param {{ repo: string, runId: string, attempt: string, skipJobs?: string[], leakAudit?: boolean, env?: Record<string, string | undefined>, identity?: { home?: string, user?: string, host?: string } }} opts
 * @param {{ gh?: typeof runGh, fetchImpl?: typeof fetch }} [deps]
 */
export async function triageRun({ repo, runId, attempt, skipJobs = [], leakAudit = false, env = process.env, identity = {} }, { gh = runGh, fetchImpl } = {}) {
  const runStartedAt = Date.now();
  const secrets = [env.TYPESAFE_API_KEY, env.GH_TOKEN, env.GITHUB_TOKEN].filter((s) => typeof s === 'string' && s.length >= 4);
  const onDefaultBranch = env.GITHUB_REF === 'refs/heads/main';
  const workflowFile = path.posix.basename(String(env.GITHUB_WORKFLOW_REF || '').split('@')[0]) || 'ci.yml';
  const episodeId = resolveEpisodeId({ repo, runId, event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, sha: env.GITHUB_SHA, leakAudit });
  const skip = new Set([...DERIVED_JOBS, ...skipJobs]);
  const all = await listJobs(gh, repo, runId, attempt);
  /** @type {Array<{ name: string, reason: string }>} */
  const skipped = [];
  const failed = [];
  for (let i = 0; i < all.length; i += 1) {
    const job = all[i];
    if (!FAILED.has(String(job.conclusion))) continue;
    const skippedName = leakAudit ? (ID_RE.test(String(job.id)) ? `job-${job.id}` : `job-skipped-${i + 1}`) : job.name;
    if (skip.has(job.name)) skipped.push({ name: skippedName, reason: 'derived' });
    else if (!ID_RE.test(String(job.id))) skipped.push({ name: skippedName, reason: 'bad_id' });
    else if (failed.length >= MAX_JOBS) skipped.push({ name: skippedName, reason: 'job_cap' });
    else failed.push(job);
  }
  /** @type {Promise<Set<string> | null> | null} */
  let mainFailures = null;
  const sameOnMain = async (name) => {
    if (onDefaultBranch) return null;
    mainFailures ??= latestMainFailures(gh, repo, workflowFile);
    const names = await mainFailures;
    return names ? names.has(name) : null;
  };

  const resolvedApiKey = resolveLeakAuditApiKey({ env });
  const skipLeakAuditReason = !leakAudit
    ? null
    : !resolvedApiKey
      ? 'no_api_key'
      : isOfflineMode({ env })
        ? 'offline'
        : null;
  const makeSkippedLeakAudit = (reason) => ({
    status: 'skipped',
    reason,
    audited_lines: 0,
    truncated: false,
    findings: [],
    input_tokens: 0,
    output_tokens: 0,
    latency_ms: 0,
  });

  // Phase 1: Fetch logs and complete ALL leak audits BEFORE building any classifier request or final job record,
  // so a leak finding in one job withholds raw excerpts and evidence across every job in the run.
  /** @type {any[]} */
  const prepared = await pool(failed, async (job) => {
    const jobStartedAt = Date.now();
    const jobLatency = () => Math.max(0, Date.now() - jobStartedAt);
    const failedSteps = (job.steps || []).filter((s) => FAILED.has(String(s.conclusion))).map((s) => String(s.name));
    const record = { id: job.id, name: job.name, conclusion: job.conclusion, failed_steps: failedSteps, category: 'unclassified', source: 'none' };
    const opaqueJobId = `job-${job.id}`;
    const unauditedRecord = leakAudit
      ? {
          ...record,
          name: opaqueJobId,
          failed_steps: failedSteps.length > 0 ? ['[omitted: unaudited job under --leak-audit]'] : failedSteps,
        }
      : record;
    const stepRule = classifyByRules({ failedSteps });
    if (stepRule && (!leakAudit || skipLeakAuditReason)) {
      const ruleHit =
        leakAudit && stepRule.evidence.startsWith('step: ')
          ? { id: stepRule.rule, evidence: '[omitted: unaudited job under --leak-audit]' }
          : { id: stepRule.rule, evidence: stepRule.evidence };
      return {
        done: true,
        result: {
          ...unauditedRecord,
          category: stepRule.category,
          source: 'rule',
          rule: ruleHit,
          ...(leakAudit && skipLeakAuditReason ? { leak_audit: makeSkippedLeakAudit(skipLeakAuditReason) } : {}),
          latency_ms: jobLatency(),
        },
      };
    }
    const raw = await fetchLog(gh, repo, String(job.id));
    if (raw === null) {
      const skippedAudit = leakAudit ? { leak_audit: makeSkippedLeakAudit(skipLeakAuditReason || 'no_log') } : {};
      if (stepRule) {
        const ruleHit =
          leakAudit && stepRule.evidence.startsWith('step: ')
            ? { id: stepRule.rule, evidence: '[omitted: unaudited job under --leak-audit]' }
            : { id: stepRule.rule, evidence: stepRule.evidence };
        return {
          done: true,
          result: {
            ...unauditedRecord,
            category: stepRule.category,
            source: 'rule',
            rule: ruleHit,
            log: { error: 'unavailable' },
            ...skippedAudit,
            latency_ms: jobLatency(),
          },
        };
      }
      return {
        done: true,
        result: { ...unauditedRecord, log: { error: 'unavailable' }, jev: { status: 'skipped', reason: 'no_log', latency_ms: 0 }, ...skippedAudit, latency_ms: jobLatency() },
      };
    }
    const { excerpt, ruleLines, truncated, inputChars } = buildExcerpt(raw, { secrets, ...identity });
    const log = { chars: inputChars, excerpt_chars: excerpt.length, truncated };
    const rule = classifyByRules({ failedSteps, ruleLines });
    if (rule && !leakAudit) {
      const hit = { id: rule.rule, evidence: rule.evidence, ...(rule.issue ? { issue: rule.issue } : {}) };
      return { done: true, result: { ...record, category: rule.category, source: 'rule', rule: hit, log, latency_ms: jobLatency() } };
    }
    const ruleEvidenceSource = `${opaqueJobId}:rule-evidence`;
    const hasLogRuleEvidence = Boolean(rule && !rule.evidence.startsWith('step: '));
    const auditItems = [
      ...(hasLogRuleEvidence ? [{ source: ruleEvidenceSource, text: rule.evidence }] : []),
      { source: opaqueJobId, text: excerpt },
    ];
    const leakAuditRes = leakAudit
      ? await auditRedactedItems(auditItems, {
          context: 'ci_triage_log',
          apiKey: resolvedApiKey,
          env,
          ...(fetchImpl !== undefined ? { fetchImpl } : {}),
        })
      : null;
    // Strip flagged line text from CI artifacts, stderr, and step summaries so a residual secret is never republished.
    // Keep opaque `job-<id>` as finding source so matrix job names carrying flagged hostnames are never echoed into warnings.
    const ciLeakFindings = leakAuditRes
      ? leakAuditRes.findings.map(({ source, lineNumber, categories, maxNoul }) => ({
          source: source === ruleEvidenceSource ? ruleEvidenceSource : opaqueJobId,
          lineNumber,
          categories,
          maxNoul,
        }))
      : [];
    const hasLeakFindings = ciLeakFindings.length > 0;
    const cleanSources = new Set((leakAuditRes?.cleanAuditedLines || []).map((l) => l.source));
    const cleanExcerptLineNums = new Set(
      (leakAuditRes?.cleanAuditedLines || []).filter((l) => l.source === opaqueJobId).map((l) => l.lineNumber)
    );
    const ruleEvidenceAuditedClean =
      !hasLogRuleEvidence ||
      isTrivialAuditLine(rule.evidence) ||
      cleanSources.has(ruleEvidenceSource);
    const ciLeakWarning = leakAuditRes
      ? formatLeakAuditWarning({ ...leakAuditRes, findings: ciLeakFindings.map((f) => ({ ...f, snippet: '' })) }, { includeSnippet: false })
      : '';
    const leakAuditField = leakAuditRes
      ? {
          leak_audit: {
            status: leakAuditRes.status,
            reason: leakAuditRes.reason,
            audited_lines: leakAuditRes.auditedLines,
            truncated: Boolean(leakAuditRes.truncated),
            ...(leakAuditRes.partialError ? { partial_error: leakAuditRes.partialError } : {}),
            findings: ciLeakFindings,
            ...(ciLeakWarning ? { warning: ciLeakWarning } : {}),
            input_tokens: leakAuditRes.inputTokens,
            output_tokens: leakAuditRes.outputTokens,
            latency_ms: leakAuditRes.latencyMs,
          },
        }
      : {};
    return {
      done: false,
      job,
      prepLatencyMs: jobLatency(),
      failedSteps,
      record,
      opaqueJobId,
      excerpt,
      rule,
      log,
      hasLeakFindings,
      leakAuditStatus: leakAuditRes?.status || null,
      cleanExcerptLineNums,
      ruleEvidenceAuditedClean,
      leakAuditField,
    };
  });

  // Because Jev's leak audit flags whole lines without character spans, any finding in the run withholds
  // raw log excerpts and rule evidence across all jobs so differently worded copies cannot leak to the
  // classifier request, triage.json, or step summary.
  const anyLeakFindingInRun = leakAudit && prepared.some((p) => !p.done && p.hasLeakFindings);

  // Phase 2: Finalize rule hits and call classifier using the run-wide leak-audit decision.
  /** @type {any[]} */
  const jobs = await pool(prepared, async (p) => {
    if (p.done) return p.result;
    const { job, prepLatencyMs, failedSteps, record, opaqueJobId, excerpt, rule, log, leakAuditStatus, cleanExcerptLineNums, ruleEvidenceAuditedClean, leakAuditField } = p;
    const classifyStartedAt = Date.now();
    const jobLatency = () => prepLatencyMs + Math.max(0, Date.now() - classifyStartedAt);
    // Under `--leak-audit`, job names, step names, and workflow names are not audited by Jev: always use
    // opaque metadata in classifier requests, artifacts, and summaries so matrix names can never leak.
    const redactJobMeta = leakAudit;
    const safeJobName = redactJobMeta ? opaqueJobId : job.name;
    const safeFailedSteps =
      redactJobMeta && failedSteps.length > 0 ? ['[omitted: unaudited metadata under --leak-audit]'] : failedSteps;
    const safeRecord = { ...record, name: safeJobName, failed_steps: safeFailedSteps };
    if (rule) {
      const omitEvidence =
        anyLeakFindingInRun ||
        (redactJobMeta && rule.evidence.startsWith('step: ')) ||
        (leakAuditStatus === 'ok' && !ruleEvidenceAuditedClean);
      const hit = {
        id: rule.rule,
        evidence: omitEvidence ? '[omitted: raw log evidence withheld after advisory leak audit finding]' : rule.evidence,
        ...(rule.issue ? { issue: rule.issue } : {}),
      };
      return { ...safeRecord, category: rule.category, source: 'rule', rule: hit, log, ...leakAuditField, latency_ms: jobLatency() };
    }
    if (anyLeakFindingInRun) {
      return {
        ...safeRecord,
        log,
        ...leakAuditField,
        jev: { status: 'skipped', reason: 'leak_audit_finding', latency_ms: 0 },
        latency_ms: jobLatency(),
      };
    }
    // When `--leak-audit` ran and returned `ok`, exclude any lines that were NOT fully audited clean
    // (e.g., lines past the 96-line audit cap, clipped >500-char lines, or lines in a failed batch).
    const safeExcerpt =
      leakAuditStatus === 'ok'
        ? excerpt
            .split(/\r\n|\n|\r/)
            .filter((line, idx) => isTrivialAuditLine(line) || cleanExcerptLineNums.has(idx + 1))
            .join('\n')
        : excerpt;
    if (leakAuditStatus === 'ok' && !safeExcerpt.trim()) {
      return {
        ...safeRecord,
        log,
        ...leakAuditField,
        jev: { status: 'skipped', reason: 'incomplete_leak_audit', latency_ms: 0 },
        latency_ms: jobLatency(),
      };
    }
    const safeWorkflow = redactJobMeta ? '[omitted: unaudited metadata under --leak-audit]' : String(env.GITHUB_WORKFLOW || 'CI');
    const request = buildJevRequest({ workflow: safeWorkflow, job: safeJobName, failedSteps: safeFailedSteps, event: String(env.GITHUB_EVENT_NAME || 'unknown'), onDefaultBranch, sameJobFailedOnMain: await sameOnMain(job.name), excerpt: safeExcerpt });
    const res = isOfflineMode({ env })
      ? /** @type {{ status: 'skipped', reason: string, latencyMs: number }} */ ({ status: 'skipped', reason: 'offline', latencyMs: 0 })
      : await askJev(request, { apiKey: resolvedApiKey, ...(fetchImpl !== undefined ? { fetchImpl } : {}) });
    const base = { ...safeRecord, log, jev_state: request.state, ...leakAuditField };
    if (res.status !== 'ok') return { ...base, jev: { status: res.status, reason: res.reason, latency_ms: res.latencyMs }, latency_ms: jobLatency() };
    const a = res.answer;
    const jev = {
      status: 'ok',
      model: a.model,
      choice: a.choice,
      probabilities: a.probabilities,
      caused_by_pr: a.causedByPr,
      input_tokens: a.inputTokens,
      output_tokens: a.outputTokens,
      latency_ms: res.latencyMs,
    };
    const category = jevCategory(a);
    return category ? { ...base, category, source: 'jev', jev, latency_ms: jobLatency() } : { ...base, jev, latency_ms: jobLatency() };
  });

  const tokens = jobs.reduce((n, j) => n + (j.jev?.input_tokens || 0) + (j.leak_audit?.input_tokens || 0), 0);
  const outTokens = jobs.reduce((n, j) => n + (j.jev?.output_tokens || 0) + (j.leak_audit?.output_tokens || 0), 0);
  const jevLatencyMs = jobs.reduce((n, j) => n + (j.jev?.latency_ms || 0) + (j.leak_audit?.latency_ms || 0), 0);
  return {
    schema: 1,
    mode: 'shadow',
    generated_at: new Date().toISOString(),
    episode_id: episodeId,
    model: JEV_MODEL,
    min_probability: JEV_MIN_PROBABILITY,
    run: { repo, id: Number(runId), attempt: Number(attempt), event: env.GITHUB_EVENT_NAME || null, on_default_branch: onDefaultBranch, head_sha: env.GITHUB_SHA || null },
    jobs,
    skipped,
    totals: {
      failed_jobs: jobs.length,
      rule_classified: jobs.filter((j) => j.source === 'rule').length,
      jev_classified: jobs.filter((j) => j.source === 'jev').length,
      unclassified: jobs.filter((j) => j.source === 'none').length,
      jev_input_tokens: tokens,
      jev_output_tokens: outTokens,
      jev_est_usd: (tokens / 1e6) * JEV_USD_PER_MTOK,
      jev_latency_ms: jevLatencyMs,
      latency_ms: Math.max(0, Date.now() - runStartedAt),
    },
  };
}

/**
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} env
 */
export function parseTriageArgs(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      repo: { type: 'string' },
      'run-id': { type: 'string' },
      attempt: { type: 'string' },
      out: { type: 'string' },
      summary: { type: 'string' },
      'skip-job': { type: 'string', multiple: true },
      'leak-audit': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return { help: true };
  const repo = values.repo ?? env.GITHUB_REPOSITORY ?? '';
  const runId = values['run-id'] ?? env.GITHUB_RUN_ID ?? '';
  const attempt = values.attempt ?? env.GITHUB_RUN_ATTEMPT ?? '1';
  if (!REPO_RE.test(repo)) throw new Error('--repo must be owner/name');
  if (!ID_RE.test(runId)) throw new Error('--run-id must be a positive integer');
  if (!ID_RE.test(attempt)) throw new Error('--attempt must be a positive integer');
  return { help: false, repo, runId, attempt, out: values.out || 'triage.json', summary: values.summary ?? env.GITHUB_STEP_SUMMARY ?? '', skipJobs: values['skip-job'] ?? [], leakAudit: Boolean(values['leak-audit']) };
}

/**
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, gh?: typeof runGh, fetchImpl?: typeof fetch, stdout?: (s: string) => void, stderr?: (s: string) => void }} [deps]
 * @returns {Promise<number>}
 */
export async function main(argv, { env = process.env, gh = runGh, fetchImpl, stdout = (s) => process.stdout.write(s), stderr = (s) => process.stderr.write(s) } = {}) {
  let opts;
  try {
    opts = parseTriageArgs(argv, env);
  } catch (err) {
    stderr(`ci-failure-triage: ${/** @type {Error} */ (err).message}\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    stdout(USAGE);
    return 0;
  }
  let report;
  try {
    report = await triageRun({ ...opts, env }, { gh, fetchImpl });
  } catch (err) {
    const reason = String(/** @type {Error} */ (err)?.message || err).slice(0, 200);
    const episodeId = resolveEpisodeId({ repo: opts.repo, runId: opts.runId, event: env.GITHUB_EVENT_NAME, ref: env.GITHUB_REF, sha: env.GITHUB_SHA, leakAudit: opts.leakAudit });
    report = {
      schema: 1,
      mode: 'shadow',
      generated_at: new Date().toISOString(),
      episode_id: episodeId,
      model: JEV_MODEL,
      error: reason,
      jobs: [],
      skipped: [],
      totals: { failed_jobs: 0, rule_classified: 0, jev_classified: 0, unclassified: 0, jev_input_tokens: 0, jev_output_tokens: 0, jev_est_usd: 0, jev_latency_ms: 0, latency_ms: 0 },
    };
    stderr(`ci-failure-triage: ${reason} (reported, exit 0)\n`);
  }
  try {
    writeFileAtomic(path.resolve(opts.out), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  } catch (err) {
    stderr(`ci-failure-triage: could not write ${opts.out}: ${/** @type {Error} */ (err).message}\n`);
  }
  for (const job of report.jobs || []) {
    const la = job.leak_audit;
    if (!la) continue;
    const warning =
      la.warning ||
      formatLeakAuditWarning(
        {
          status: la.status,
          reason: la.reason,
          findings: (la.findings || []).map((f) => ({ ...f, snippet: '' })),
          model: JEV_MODEL,
          threshold: 0.7,
          auditedLines: la.audited_lines || 0,
          truncated: false,
          warning: null,
          latencyMs: la.latency_ms || 0,
          inputTokens: 0,
          outputTokens: 0,
        },
        { includeSnippet: false }
      );
    if (warning) stderr(`${warning}\n`);
  }
  const summary = formatSummary(report) + (report.error ? `\nTriage error: ${report.error.replace(/[\r\n|`<>]/g, ' ')}\n` : '');
  if (opts.summary) {
    try {
      fs.appendFileSync(opts.summary, summary);
    } catch (err) {
      stderr(`ci-failure-triage: could not write the step summary: ${/** @type {Error} */ (err).message}\n`);
    }
  } else stdout(summary);
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}

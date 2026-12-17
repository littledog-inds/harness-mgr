// Shadow-mode CI failure triage (#842): pure helpers, no I/O.
//
// Each failed job gets a category. Deterministic rules run first: the failed step name, then a table
// of runner and known-flake log signatures. Only a job that no rule classifies goes to TypeSafe's
// Jev model, and only as a redacted, capped log excerpt. Every Jev failure (no key, timeout, non-200,
// bad JSON) fails open to `unclassified`. Nothing here reruns, comments, labels, or fails CI.

import { redactForIssue } from './bug-filer.mjs';

export const JEV_URL = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-1.14.0';
export const JEV_TIMEOUT_MS = 20_000;
/** Jev 1.14 input price in USD per million tokens, used only for the cost estimate. */
export const JEV_USD_PER_MTOK = 0.042;
/** A Choice answer counts only above this probability; the evaluation bar in docs/ci.md uses it too. */
export const JEV_MIN_PROBABILITY = 0.7;
/** About 24k tokens at a conservative 3 characters per token; Jev's per-question limit is 32k. */
export const MAX_EXCERPT_CHARS = 72_000;
export const MAX_JOBS = 20;
const MAX_EVIDENCE = 200;
const REDACT_CHUNK = 32 * 1024;

export const CATEGORIES = Object.freeze(['known_flake', 'pre_existing_main', 'infra_runner', 'pr_regression', 'lint_typecheck_ratchet']);

/** Jobs whose failure only restates another job's failure. */
export const DERIVED_JOBS = Object.freeze(['CI Gate']);

/**
 * Failed-step names that decide the category alone.
 * @type {ReadonlyArray<{ id: string, category: string, re: RegExp }>}
 */
export const STEP_RULES = Object.freeze([
  { id: 'step-static-analysis', category: 'lint_typecheck_ratchet', re: /\b(?:lint|oxlint|typecheck|tsc|size[- ]ratchet|trust index|api declarations|man page|docs:check|documentation freshness|actionlint|zizmor)\b/i },
  { id: 'step-runner-setup', category: 'infra_runner', re: /^(?:set up job|checkout repository|setup node\.js\b|set up node\.js\b|enable windows long paths)/i },
]);

/**
 * Rules++ log signatures, checked in order against failure lines only (passing-test lines are
 * dropped first, so a test named after EBUSY never matches). Covers top runner, Hostile env,
 * Windows, and static-analysis patterns. Add a known-flake row only with a tracking issue.
 * @type {ReadonlyArray<{ id: string, category: string, re: RegExp, issue?: number }>}
 */
export const LOG_RULES = Object.freeze([
  { id: 'runner-shutdown', category: 'infra_runner', re: /The runner has received a shutdown signal|The hosted runner (?:encountered an error|lost communication)|Received request to deprovision/i },
  { id: 'job-timeout', category: 'infra_runner', re: /The job running on runner [^\n]{0,120} has exceeded the maximum execution time of \d+ minutes/i },
  { id: 'disk-full', category: 'infra_runner', re: /\bENOSPC\b|No space left on device/i },
  { id: 'npm-network', category: 'infra_runner', re: /npm (?:ERR!|error) (?:code |errno )?(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|E50[0-4])\b/i },
  { id: 'action-download', category: 'infra_runner', re: /Unable to (?:download|resolve) action|Failed to download action/i },
  { id: 'win-ebusy-cleanup', category: 'known_flake', issue: 475, re: /\bEBUSY\b[^\n]{0,200}\b(?:rmdir|rm|unlink|scandir)\b/i },
  { id: 'win-eperm-cleanup', category: 'known_flake', issue: 475, re: /\bEPERM\b: operation not permitted,\s*(?:rmdir|rm|unlink|scandir)\b/i },
  { id: 'win-powershell-etimedout', category: 'known_flake', issue: 410, re: /spawnSync (?:[^\n]{0,200}[\\/])?(?:powershell|pwsh)(?:\.exe)? ETIMEDOUT/i },
  { id: 'win-npm-pack-timeout', category: 'known_flake', issue: 823, re: /spawnSync (?:[^\n]{0,200}[\\/])?npm(?:\.cmd)? ETIMEDOUT|npm pack[^\n]{0,120}(?:ETIMEDOUT|timed out)/i },
  { id: 'v8-coverage-truncated', category: 'known_flake', issue: 431, re: /coverage[^\n]{0,200}Unexpected end of JSON input/i },
  { id: 'lint-report', category: 'lint_typecheck_ratchet', re: /^\[lint\] Failed with \d+ error|^\s*- size-ratchet: |\berror TS\d{4}:|^\[typecheck\] tsc: FAIL/m },
]);

const TIMESTAMP_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/**
 * Log text with the BOM, CRLF, runner timestamps, and ANSI escapes removed.
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeLog(raw) {
  return String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .split(/\r\n|\n|\r/)
    .map((line) => line.replace(TIMESTAMP_RE, '').replace(ANSI_RE, ''));
}

/**
 * Redact a log excerpt chunk by chunk, so every line passes through the issue redactor.
 * @param {string} text
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string }} [opts]
 */
export function redactLog(text, opts = {}) {
  const out = [];
  let chunk = '';
  const flush = () => {
    if (chunk) out.push(redactForIssue(chunk, { ...opts, max: Number.MAX_SAFE_INTEGER }));
    chunk = '';
  };
  for (const line of text.split('\n')) {
    const piece = line.length > REDACT_CHUNK ? line.slice(0, REDACT_CHUNK) : line;
    if (chunk.length + piece.length + 1 > REDACT_CHUNK) flush();
    chunk += chunk ? `\n${piece}` : piece;
  }
  flush();
  return out.join('\n');
}

const PASS_LINE_RE = /^\s*(?:✔|﹣|ok \d+ )/;
const TITLE_RE = /^\s*(?:✖ |not ok \d|# Subtest:)/;
const ERROR_LINE_RE = /##\[error\]|^\s*✖ |^\s*not ok \d|\bError\b[:\s[]|AssertionError|\bERR_[A-Z_]{3,}|npm (?:ERR!|error) |\bE(?:BUSY|PERM|ACCES|NOENT|TIMEDOUT|CONNRESET|NOSPC|AI_AGAIN|NOTFOUND|MFILE)\b|^# (?:fail|cancelled) [1-9]|hostile suite "|exceeded the maximum execution time/;
const TAP_SUMMARY_RE = /^# (?:tests|pass|fail|cancelled|skipped|todo) \d/;
const TAP_NEXT_RE = /^\s*(?:# Subtest:|ok \d|not ok \d)/;
const FAILING_MARKER = '✖ failing tests:';
const TAP_BLOCK_LINES = 80;

/**
 * Each TAP `not ok` line with its YAML diagnostics (error, location, stack), up to the next test.
 * @param {string[]} lines
 */
function tapFailureBlocks(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*not ok \d/.test(lines[i])) continue;
    const end = Math.min(lines.length, i + TAP_BLOCK_LINES);
    let j = i + 1;
    while (j < end && !TAP_NEXT_RE.test(lines[j])) j += 1;
    out.push(...lines.slice(i, j));
  }
  return out;
}

/** @param {string[]} lines */
function primarySection(lines, max) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].includes(FAILING_MARKER)) return lines.slice(i);
  }
  const tap = tapFailureBlocks(lines);
  if (tap.length) return [...tap, ...lines.filter((line) => TAP_SUMMARY_RE.test(line))];
  const tail = [];
  let size = 0;
  for (let i = lines.length - 1; i >= 0 && size < max; i -= 1) {
    tail.unshift(lines[i]);
    size += lines[i].length + 1;
  }
  return tail;
}

/**
 * The failure-relevant part of a job log, redacted and capped at `max` characters: the node test
 * runner's `failing tests` section, else each TAP `not ok` block, else the log tail; with error lines
 * from elsewhere in front. Passing-test lines never reach the excerpt. `ruleLines` are the redacted
 * lines the log rules may match: error lines and the primary section, without test titles, so a test
 * named after an error code never matches a signature.
 *
 * @param {unknown} raw
 * @param {{ max?: number, secrets?: string[], home?: string, user?: string, host?: string }} [opts]
 * @returns {{ excerpt: string, ruleLines: string[], truncated: boolean, inputChars: number }}
 */
export function buildExcerpt(raw, { max = MAX_EXCERPT_CHARS, ...redactOpts } = {}) {
  const inputChars = String(raw ?? '').length;
  const lines = normalizeLog(raw).filter((line) => !PASS_LINE_RE.test(line));
  const errorLines = lines.filter((line) => !/^\s*# Subtest:/.test(line) && ERROR_LINE_RE.test(line)).slice(-200);
  const primary = primarySection(lines, max);
  const inPrimary = new Set(primary);
  const head = errorLines.filter((line) => !inPrimary.has(line)).join('\n').slice(-Math.floor(max / 4));
  let excerpt = redactLog(head ? `${head}\n…\n${primary.join('\n')}` : primary.join('\n'), redactOpts);
  const truncated = excerpt.length > max || inputChars > excerpt.length;
  if (excerpt.length > max) excerpt = `${excerpt.slice(0, max - 1)}…`;
  const ruleSource = [...new Set([...errorLines, ...primary])].filter((line) => line.trim() && !TITLE_RE.test(line));
  const ruleLines = redactLog(ruleSource.join('\n'), redactOpts).split('\n');
  return { excerpt, ruleLines, truncated, inputChars };
}

const evidence = (text) => {
  const one = String(text).replace(/\s+/g, ' ').trim();
  return one.length > MAX_EVIDENCE ? `${one.slice(0, MAX_EVIDENCE - 1)}…` : one;
};

/**
 * Deterministic classification: failed-step names first, then log signatures over failure lines.
 * Test titles (`✖ name`, `not ok N - name`, `# Subtest: name`) never match a log rule.
 *
 * @param {{ failedSteps?: string[], ruleLines?: string[] }} job
 * @returns {{ category: string, rule: string, evidence: string, issue?: number } | null}
 */
export function classifyByRules({ failedSteps = [], ruleLines = [] }) {
  for (const rule of STEP_RULES) {
    const step = failedSteps.find((name) => rule.re.test(name));
    if (step) return { category: rule.category, rule: rule.id, evidence: evidence(`step: ${step}`) };
  }
  for (const rule of LOG_RULES) {
    const line = ruleLines.find((l) => !TITLE_RE.test(l) && rule.re.test(l));
    if (line !== undefined) {
      const hit = { category: rule.category, rule: rule.id, evidence: evidence(line) };
      return rule.issue ? { ...hit, issue: rule.issue } : hit;
    }
  }
  return null;
}

// Question wording lives here only, so it can be audited in one place.
export const JEV_QUESTIONS = Object.freeze({
  failure_kind: {
    type: 'choice',
    instructions: 'Why did the CI job named in `job` fail, judging from `log_excerpt`?',
    criteria: {
      known_flake: 'A test or step that normally passes failed for a timing, race, or resource reason, such as a slow test that hit its timeout or a file that Windows held busy.',
      pre_existing_main: 'The same job also fails on the main branch, so the failure was there before this change. `same_job_failed_on_latest_main` says whether the job failed in the latest finished main run.',
      infra_runner: 'The runner, the network, a package registry, or a GitHub service failed, such as a lost runner, a full disk, or a failed download.',
      pr_regression: 'The code under test broke a test or a build step, such as an assertion that fails because the program now behaves differently.',
      lint_typecheck_ratchet: 'A lint, type check, file-size ratchet, or other static analysis check reported a violation in the code.',
    },
  },
  caused_by_pr: {
    type: 'noul',
    instructions: 'Did the code change under test in this run cause the failure in `log_excerpt`?',
    criteria: {
      true: 'The failure comes from the code change, such as a new assertion failure or a lint error in changed code.',
      false: 'The failure would also happen without the change, such as a runner crash, a network error, or a test that fails at random.',
    },
  },
});

/**
 * The Jev request body for one failed job.
 *
 * @param {{ workflow: string, job: string, failedSteps: string[], event: string, onDefaultBranch: boolean, sameJobFailedOnMain: boolean | null, excerpt: string }} s
 */
export function buildJevRequest(s) {
  return {
    model: JEV_MODEL,
    state: {
      workflow: s.workflow,
      job: s.job,
      failed_steps: s.failedSteps,
      event: s.event,
      run_is_on_main_branch: s.onDefaultBranch,
      same_job_failed_on_latest_main: s.sameJobFailedOnMain,
      log_excerpt: s.excerpt,
    },
    questions: JEV_QUESTIONS,
  };
}

/**
 * Stable episode key for BEFORE/AFTER scoring and randomized-trial arm assignment so retries
 * (higher run_attempt or follow-up pushes on the same PR) stay in the same episode.
 *
 * @param {{ repo: string, runId: string, event?: string, ref?: string, sha?: string }} s
 * @returns {string}
 */
export function computeEpisodeId({ repo, runId, event, ref, sha }) {
  const prMatch = typeof ref === 'string' ? ref.match(/^refs\/pull\/(\d+)\//) : null;
  if (prMatch) return `${repo}:pr:${prMatch[1]}`;
  const ev = typeof event === 'string' && event ? event : 'run';
  if (typeof sha === 'string' && sha.trim()) {
    const cleanRef = typeof ref === 'string' && ref ? ref : 'unknown';
    return `${repo}:${ev}:${cleanRef}:${sha.trim().slice(0, 12)}`;
  }
  return `${repo}:${ev}:${runId}`;
}

/**
 * Check a Jev response body and pull out the two answers; null when it does not match the schema.
 *
 * @param {unknown} body
 * @returns {{ choice: string, probabilities: Record<string, number>, causedByPr: number, model: string, inputTokens: number, outputTokens: number } | null}
 */
export function parseJevResponse(body) {
  const b = /** @type {any} */ (body);
  const kind = b?.answers?.failure_kind;
  const pr = b?.answers?.caused_by_pr;
  if (!kind || kind.type !== 'choice' || !CATEGORIES.includes(kind.choice)) return null;
  if (!kind.probabilities || typeof kind.probabilities !== 'object') return null;
  /** @type {Record<string, number>} */
  const probabilities = {};
  for (const name of CATEGORIES) {
    const p = kind.probabilities[name];
    if (p !== undefined && (typeof p !== 'number' || !(p >= 0 && p <= 1))) return null;
    probabilities[name] = typeof p === 'number' ? p : 0;
  }
  if (!pr || pr.type !== 'noul' || typeof pr.noul !== 'number' || !(pr.noul >= 0 && pr.noul <= 1)) return null;
  const tokens = Number(b?.usage?.input_tokens);
  const outTokens = Number(b?.usage?.output_tokens);
  return {
    choice: kind.choice,
    probabilities,
    causedByPr: pr.noul,
    model: typeof b.model === 'string' ? b.model : JEV_MODEL,
    inputTokens: Number.isFinite(tokens) && tokens >= 0 ? tokens : 0,
    outputTokens: Number.isFinite(outTokens) && outTokens >= 0 ? outTokens : 0,
  };
}

/**
 * Ask Jev about one job. Never throws: every failure returns `{ status: 'error', reason, latencyMs }`.
 *
 * @param {object} request
 * @param {{ apiKey?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} opts
 * @returns {Promise<{ status: 'ok', answer: NonNullable<ReturnType<typeof parseJevResponse>>, latencyMs: number } | { status: 'skipped' | 'error', reason: string, latencyMs: number }>}
 */
export async function askJev(request, { apiKey, fetchImpl = globalThis.fetch, timeoutMs = JEV_TIMEOUT_MS }) {
  if (!apiKey) return { status: 'skipped', reason: 'no_api_key', latencyMs: 0 };
  if (typeof fetchImpl !== 'function') return { status: 'error', reason: 'no_fetch', latencyMs: 0 };
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  let res;
  try {
    res = await fetchImpl(JEV_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = /** @type {any} */ (err)?.name;
    return { status: 'error', reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network', latencyMs: elapsed() };
  }
  if (!res || res.status !== 200) return { status: 'error', reason: `http_${Number(res?.status) || 0}`, latencyMs: elapsed() };
  let body;
  try {
    body = await res.json();
  } catch {
    return { status: 'error', reason: 'malformed_json', latencyMs: elapsed() };
  }
  const answer = parseJevResponse(body);
  return answer ? { status: 'ok', answer, latencyMs: elapsed() } : { status: 'error', reason: 'malformed_json', latencyMs: elapsed() };
}

/**
 * The category code takes from a Jev answer: the top choice when it clears the probability bar.
 * @param {{ choice: string, probabilities: Record<string, number> }} answer
 */
export function jevCategory(answer, min = JEV_MIN_PROBABILITY) {
  return (answer.probabilities[answer.choice] ?? 0) > min ? answer.choice : null;
}

const cell = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/[\\|`<>]/g, (c) => `\\${c}`);

/**
 * GitHub step-summary markdown for a triage report.
 * @param {{ episode_id?: string, jobs: any[], skipped: any[], totals: any }} report
 */
export function formatSummary(report) {
  const t = report.totals;
  const episodePart = report.episode_id ? `Episode: ${cell(report.episode_id)} · ` : '';
  const latencyPart = typeof t.latency_ms === 'number' ? ` · latency: ${t.latency_ms}ms` : '';
  const out = [
    '## CI failure triage (shadow mode)',
    '',
    'Shadow mode: this job only reports. It never reruns jobs, comments, labels, or changes the CI result.',
    '',
    `${episodePart}Failed jobs: ${t.failed_jobs} · rules: ${t.rule_classified} · Jev: ${t.jev_classified} · unclassified: ${t.unclassified} · Jev input tokens: ${t.jev_input_tokens} (~$${t.jev_est_usd.toFixed(5)})${latencyPart}`,
    '',
  ];
  if (report.jobs.length) {
    out.push('| Job | Failed step | Category | Source | Detail |', '| --- | --- | --- | --- | --- |');
    for (const j of report.jobs) {
      let detail = '';
      if (j.rule) detail = `${j.rule.id}${j.rule.issue ? ` (#${j.rule.issue})` : ''}: ${j.rule.evidence}`;
      else if (j.jev?.status === 'ok') detail = `p=${j.jev.probabilities[j.jev.choice].toFixed(2)} ${j.jev.choice}; caused_by_pr=${j.jev.caused_by_pr.toFixed(2)}`;
      else if (j.jev) detail = `Jev ${j.jev.status}: ${j.jev.reason}`;
      out.push(`| ${cell(j.name)} | ${cell(j.failed_steps.join(', '))} | ${cell(j.category)} | ${cell(j.source)} | ${cell(detail)} |`);
    }
  } else out.push('No failed jobs to triage.');
  if (report.skipped.length) out.push('', `Skipped: ${report.skipped.map((s) => `${cell(s.name)} (${cell(s.reason)})`).join(', ')}`);
  const audited = report.jobs.filter(
    (j) =>
      j.leak_audit &&
      (j.leak_audit.status === 'error' ||
        (j.leak_audit.findings?.length ?? 0) > 0 ||
        Boolean(j.leak_audit.warning))
  );
  if (audited.length) {
    out.push('', '### Advisory leak audit', '');
    for (const j of audited) {
      if (j.leak_audit.status === 'error') {
        out.push(`- ${cell(j.name)}: leak audit unavailable (${cell(j.leak_audit.reason)}); relied on deterministic redaction.`);
      } else if ((j.leak_audit.findings?.length ?? 0) > 0) {
        const label = cell(j.leak_audit.findings[0]?.source || (j.id !== undefined ? `job-${j.id}` : j.name));
        for (const f of j.leak_audit.findings) {
          const tags = (f.categories || []).map((c) => `${c.label} p=${Number(c.noul).toFixed(2)}`).join(', ');
          out.push(`- ${cell(f.source || label)}:${Number(f.lineNumber) || 0} [${cell(tags)}] (text omitted from CI summary)`);
        }
        if (j.leak_audit.partial_error || j.leak_audit.truncated) {
          const why = j.leak_audit.partial_error ? cell(j.leak_audit.partial_error) : 'input exceeded line/length limit';
          out.push(`- ${label}: incomplete audit coverage (${why}).`);
        }
      } else if (j.leak_audit.warning) {
        const label = cell(j.id !== undefined ? `job-${j.id}` : j.name);
        out.push(`- ${label}: ${cell(j.leak_audit.warning)}`);
      }
    }
  }
  return `${out.join('\n')}\n`;
}

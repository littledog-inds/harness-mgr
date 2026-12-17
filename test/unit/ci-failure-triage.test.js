import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CATEGORIES,
  JEV_MODEL,
  JEV_URL,
  MAX_JOBS,
  askJev,
  buildExcerpt,
  buildJevRequest,
  classifyByRules,
  computeEpisodeId,
  formatSummary,
  jevCategory,
  normalizeLog,
  parseJevResponse,
} from '../../scripts/lib/ci-triage-core.mjs';
import { fetchLog, latestMainFailures, main, parseTriageArgs, triageRun } from '../../scripts/ci-failure-triage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'ci-triage-842');
const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
// Recorded runner logs come back with a BOM and CRLF line ends; the checkout stores them with LF.
const asRunnerLog = (text) => `\uFEFF${text.replace(/\n/g, '\r\n')}`;
// Fixed identity, so a host user name or hostname never changes what the tests see.
const IDENTITY = { home: '/home/tester-home', user: 'tester-user', host: 'tester-host' };
// Built at runtime so no token-shaped literal sits in the repository.
const FAKE_GH_TOKEN = `gh${'p'}_${'A1b2C3d4E5'.repeat(4)}`;
const FAKE_JEV_KEY = `ts-key-${'9f8e7d6c'.repeat(3)}`;

function jevBody({ choice = 'pr_regression', p = 0.9, noul = 0.8, tokens = 1500 } = {}) {
  const probabilities = Object.fromEntries(CATEGORIES.map((c) => [c, c === choice ? p : (1 - p) / (CATEGORIES.length - 1)]));
  return {
    model: JEV_MODEL,
    answers: { failure_kind: { type: 'choice', choice, confidence: 0.6, probabilities }, caused_by_pr: { type: 'noul', noul } },
    usage: { input_tokens: tokens, output_tokens: 10 },
  };
}

function stubFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return handler(url, init);
  };
  return { impl, calls };
}

const okResponse = (body) => ({ status: 200, json: async () => body });

/**
 * Mock fetch that hangs until `init.signal` aborts. Holds a ref'd guard timer (cleared on abort)
 * because `AbortSignal.timeout()` uses an unref'd timer on Node 20/22, which would otherwise let
 * the event loop exit while the promise is pending.
 */
function abortableHang(_url, init) {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const guard = setTimeout(() => reject(new Error('abort signal did not fire')), 5_000);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(guard);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

test('#842: normalizeLog strips the BOM, CRLF, runner timestamps, and ANSI escapes', () => {
  const lines = normalizeLog('\uFEFF2026-12-13T16:08:38.8560318Z \x1b[31mred\x1b[0m text\r\n2026-12-13T16:08:39Z \x1b]8;;https://x\x07link\x1b]8;;\x07\rplain');
  assert.deepEqual(lines, ['red text', 'link', 'plain']);
});

test('#842: the excerpt keeps the failing-tests section, drops passing lines, and redacts paths', () => {
  const { excerpt, ruleLines, truncated } = buildExcerpt(asRunnerLog(fixture('spec-regression.txt')), IDENTITY);
  assert.ok(excerpt.includes('✖ failing tests:'));
  assert.ok(excerpt.includes('AssertionError [ERR_ASSERTION]'));
  assert.ok(excerpt.includes('##[error]Process completed with exit code 1.'), 'error lines from before the section come first');
  assert.ok(!excerpt.includes('✔'), 'passing tests never reach Jev');
  assert.ok(!excerpt.includes('/home/someone'), 'home directories are redacted');
  assert.ok(excerpt.includes('~/work/harness-mgr/test/durability-crash-657.test.js'));
  assert.ok(!/\d{4}-\d\d-\d\dT/.test(excerpt) && !excerpt.includes('\r') && !excerpt.includes('\uFEFF'));
  assert.equal(truncated, true, 'the passing lines were dropped');
  assert.ok(ruleLines.every((line) => !/^\s*(?:✖ |not ok \d|# Subtest:)/.test(line)), 'rule lines carry no test titles');
});

test('#842: TAP logs keep each not-ok block with its YAML diagnostics and the totals', () => {
  const { excerpt } = buildExcerpt(fixture('tap-regression.txt'), IDENTITY);
  assert.ok(excerpt.includes('not ok 1390 - #831'));
  assert.ok(excerpt.includes("fatal: unable to access '\\\\.\\nul': Invalid argument"));
  assert.ok(excerpt.includes('# fail 1'));
  assert.ok(!excerpt.includes('ok 1389') && !excerpt.includes('ok 1391') && !excerpt.includes('319.8948'), 'passing TAP blocks are dropped');
});

test('#842: the excerpt falls back to the log tail and caps its length', () => {
  const raw = Array.from({ length: 5000 }, (_, i) => `line ${i} plain output`).join('\n');
  const { excerpt, truncated, inputChars } = buildExcerpt(raw, { ...IDENTITY, max: 2000 });
  assert.ok(excerpt.length <= 2000);
  assert.ok(excerpt.includes('line 4999 plain output'), 'the tail is kept');
  assert.ok(!excerpt.includes('line 0 plain'));
  assert.equal(truncated, true);
  assert.equal(inputChars, raw.length);
  const huge = `✖ failing tests:\n${'x'.repeat(200_000)}`;
  const capped = buildExcerpt(huge, { ...IDENTITY, max: 1000 });
  assert.equal(capped.excerpt.length, 1000);
  assert.ok(capped.excerpt.endsWith('…'));
  assert.deepEqual(buildExcerpt('', IDENTITY).excerpt, '');
  assert.deepEqual(buildExcerpt(null, IDENTITY).excerpt, '');
});

test('#842: secrets, tokens, home paths, user names, and host names are redacted on every OS shape', () => {
  const raw = [
    '✖ failing tests:',
    `  Error: request failed with token ${FAKE_GH_TOKEN}`,
    `  Error: Authorization: Bearer ${FAKE_JEV_KEY}`,
    '  Error: ENOENT /Users/someone/src/x.js',
    '  Error: ENOENT C:\\Users\\someone\\src\\x.js',
    '  Error: ENOENT /home/someone/src/x.js',
    '  Error: tester-user@tester-host failed in /home/tester-home/.config/hm',
  ].join('\n');
  const { excerpt, ruleLines } = buildExcerpt(raw, { ...IDENTITY, secrets: [FAKE_JEV_KEY] });
  for (const text of [excerpt, ruleLines.join('\n')]) {
    assert.ok(!text.includes(FAKE_GH_TOKEN), 'GitHub token');
    assert.ok(!text.includes(FAKE_JEV_KEY), 'API key');
    assert.ok(!text.includes('someone'), 'home directory user');
    assert.ok(!text.includes('tester-user') && !text.includes('tester-host') && !text.includes('/home/tester-home'));
  }
  assert.ok(excerpt.includes('[REDACTED]'));
  assert.ok(excerpt.includes('<user>@<host>'));
});

test('#842: step-name rules classify static analysis and runner setup without the log', () => {
  for (const step of ['Run lint checks (Oxlint required)', 'Run lint checks', 'Run static typecheck (tsc required)', 'Verify JSDoc trust index', 'Verify API declarations and docs/api.md']) {
    assert.equal(classifyByRules({ failedSteps: [step] })?.category, 'lint_typecheck_ratchet', step);
  }
  assert.equal(classifyByRules({ failedSteps: ['Set up job'] })?.category, 'infra_runner');
  assert.equal(classifyByRules({ failedSteps: ['Checkout repository'] })?.category, 'infra_runner');
  assert.equal(classifyByRules({ failedSteps: ['Enable Windows long paths'] })?.category, 'infra_runner');
  assert.equal(classifyByRules({ failedSteps: ['Run unit tests, CLI matrix, and MCP E2E with a hostile environment'] }), null);
  assert.equal(classifyByRules({ failedSteps: ['Run test suite with coverage'] }), null);
  assert.equal(classifyByRules({}), null);
});

test('#842: Rules++ log signatures match runner, Hostile env, Windows flakes, and lint reports, never test titles', () => {
  const rules = (name) => classifyByRules({ failedSteps: ['Run test suite'], ruleLines: buildExcerpt(fixture(name), IDENTITY).ruleLines });
  assert.deepEqual(
    { ...rules('runner-shutdown.txt'), evidence: undefined },
    { category: 'infra_runner', rule: 'runner-shutdown', evidence: undefined },
  );
  assert.equal(rules('npm-network.txt')?.rule, 'npm-network');
  const flake = rules('ebusy-flake.txt');
  assert.equal(flake?.category, 'known_flake');
  assert.equal(flake?.issue, 475);
  assert.ok(!flake.evidence.includes('someone'), 'evidence is redacted');
  assert.equal(rules('lint-ratchet.txt')?.category, 'lint_typecheck_ratchet');
  // Hostile env & Windows Rules++ signatures
  const winEperm = classifyByRules({
    ruleLines: buildExcerpt("✖ failing tests:\n  Error: EPERM: operation not permitted, rmdir 'C:\\Users\\someone\\AppData\\Local\\Temp\\hm-1'", IDENTITY).ruleLines,
  });
  assert.equal(winEperm?.category, 'known_flake');
  assert.equal(winEperm?.rule, 'win-eperm-cleanup');
  assert.equal(winEperm?.issue, 475);
  const winPwshFullPath = classifyByRules({
    ruleLines: buildExcerpt('Error: spawnSync C:\\Program Files\\PowerShell\\7\\pwsh.exe ETIMEDOUT\n##[error]Process completed with exit code 1.', IDENTITY).ruleLines,
  });
  assert.equal(winPwshFullPath?.category, 'known_flake');
  assert.equal(winPwshFullPath?.rule, 'win-powershell-etimedout');
  assert.equal(winPwshFullPath?.issue, 410);
  const winNpmPack = classifyByRules({
    ruleLines: buildExcerpt('Error: spawnSync npm.cmd ETIMEDOUT\n##[error]Process completed with exit code 1.', IDENTITY).ruleLines,
  });
  assert.equal(winNpmPack?.category, 'known_flake');
  assert.equal(winNpmPack?.rule, 'win-npm-pack-timeout');
  assert.equal(winNpmPack?.issue, 823);
  const winNpmFullPath = classifyByRules({
    ruleLines: buildExcerpt('Error: spawnSync C:\\Program Files\\nodejs\\npm.cmd ETIMEDOUT', IDENTITY).ruleLines,
  });
  assert.equal(winNpmFullPath?.rule, 'win-npm-pack-timeout');
  const jobTimeout = classifyByRules({
    ruleLines: buildExcerpt('##[error]The job running on runner GitHub Actions 12 has exceeded the maximum execution time of 45 minutes.', IDENTITY).ruleLines,
  });
  assert.equal(jobTimeout?.category, 'infra_runner');
  assert.equal(jobTimeout?.rule, 'job-timeout');
  // Ambiguous SIGKILL hangs and product-code EBUSY rename errors fall through to Jev (never mislabeled flake).
  assert.equal(
    classifyByRules({ ruleLines: buildExcerpt('2026-12-13T16:18:32Z hostile suite "unit" failed (signal SIGKILL).', IDENTITY).ruleLines }),
    null,
  );
  assert.equal(
    classifyByRules({ ruleLines: buildExcerpt("Error: EBUSY: resource busy or locked, rename 'a.tmp' -> 'a.json'", IDENTITY).ruleLines }),
    null,
  );
  // EBUSY and rmdir appear in passing test titles in this log; the real failure is an assertion.
  assert.equal(rules('spec-regression.txt'), null);
  assert.equal(rules('tap-regression.txt'), null);
  assert.equal(classifyByRules({ ruleLines: ['✖ #362 handles EBUSY rmdir (3ms)', 'not ok 4 - EBUSY rmdir'] }), null);
  const long = classifyByRules({ ruleLines: [`##[error]The runner has received a shutdown signal. ${'x'.repeat(500)}`] });
  assert.ok(long.evidence.length <= 200);
});

test('#842: the Jev request uses the pinned model, the five categories, and the caused_by_pr Noul', () => {
  const request = buildJevRequest({ workflow: 'CI', job: 'ubuntu-latest / Node 22', failedSteps: ['Run test suite'], event: 'pull_request', onDefaultBranch: false, sameJobFailedOnMain: null, excerpt: 'log' });
  assert.equal(request.model, 'jev-1.14.0');
  assert.equal(request.questions.failure_kind.type, 'choice');
  assert.deepEqual(Object.keys(request.questions.failure_kind.criteria), ['known_flake', 'pre_existing_main', 'infra_runner', 'pr_regression', 'lint_typecheck_ratchet']);
  assert.equal(request.questions.caused_by_pr.type, 'noul');
  assert.deepEqual(Object.keys(request.questions.caused_by_pr.criteria), ['true', 'false']);
  for (const q of Object.values(request.questions)) assert.ok(/`(?:job|log_excerpt)`/.test(q.instructions), 'questions name state fields by path');
  assert.deepEqual(Object.keys(request.state), ['workflow', 'job', 'failed_steps', 'event', 'run_is_on_main_branch', 'same_job_failed_on_latest_main', 'log_excerpt']);
});

test('#842: askJev sends one POST with a bearer key and a 20 s abort signal, and parses the answers', async () => {
  const { impl, calls } = stubFetch(() => okResponse(jevBody()));
  const res = await askJev({ model: JEV_MODEL, state: {}, questions: {} }, { apiKey: FAKE_JEV_KEY, fetchImpl: impl });
  assert.equal(res.status, 'ok');
  assert.equal(res.answer.choice, 'pr_regression');
  assert.equal(res.answer.causedByPr, 0.8);
  assert.equal(res.answer.inputTokens, 1500);
  assert.equal(res.answer.outputTokens, 10);
  assert.equal(typeof res.latencyMs, 'number');
  assert.ok(res.latencyMs >= 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, JEV_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${FAKE_JEV_KEY}`);
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test('#842: askJev fails open on a missing key, timeout, network error, non-200, and malformed JSON', async () => {
  const neverCalled = stubFetch(() => assert.fail('fetch must not run without a key'));
  const stripLatency = ({ status, reason }) => ({ status, reason });
  assert.deepEqual(await askJev({}, { apiKey: '', fetchImpl: neverCalled.impl }), { status: 'skipped', reason: 'no_api_key', latencyMs: 0 });
  assert.deepEqual(await askJev({}, { apiKey: undefined, fetchImpl: neverCalled.impl }), { status: 'skipped', reason: 'no_api_key', latencyMs: 0 });

  const timedOut = await askJev({}, { apiKey: 'k', fetchImpl: abortableHang, timeoutMs: 20 });
  assert.deepEqual(stripLatency(timedOut), { status: 'error', reason: 'timeout' });
  assert.ok(typeof timedOut.latencyMs === 'number' && timedOut.latencyMs >= 0);
  assert.deepEqual(stripLatency(await askJev({}, { apiKey: 'k', fetchImpl: async () => { throw new TypeError('fetch failed'); } })), { status: 'error', reason: 'network' });
  for (const status of [400, 401, 429, 500, 503]) {
    assert.deepEqual(stripLatency(await askJev({}, { apiKey: 'k', fetchImpl: async () => ({ status, json: async () => jevBody() }) })), { status: 'error', reason: `http_${status}` });
  }
  assert.deepEqual(stripLatency(await askJev({}, { apiKey: 'k', fetchImpl: async () => ({ status: 200, json: async () => JSON.parse('{not json') }) })), { status: 'error', reason: 'malformed_json' });
  const bad = [
    null,
    {},
    { answers: {} },
    { ...jevBody(), answers: { ...jevBody().answers, failure_kind: { ...jevBody().answers.failure_kind, choice: 'something_else' } } },
    { ...jevBody(), answers: { ...jevBody().answers, caused_by_pr: { type: 'noul', noul: 1.5 } } },
    { ...jevBody(), answers: { ...jevBody().answers, caused_by_pr: { type: 'noul', noul: '0.5' } } },
    { ...jevBody(), answers: { ...jevBody().answers, failure_kind: { type: 'choice', choice: 'known_flake', probabilities: { known_flake: 'high' } } } },
  ];
  for (const body of bad) assert.deepEqual(stripLatency(await askJev({}, { apiKey: 'k', fetchImpl: async () => okResponse(body) })), { status: 'error', reason: 'malformed_json' });
  assert.deepEqual(await askJev({}, { apiKey: 'k', fetchImpl: /** @type {any} */ ('nope') }), { status: 'error', reason: 'no_fetch', latencyMs: 0 });
});

test('#842: computeEpisodeId keeps PR retries in one episode and keys non-PR runs deterministically', () => {
  assert.equal(computeEpisodeId({ repo: 'o/r', runId: '1001', event: 'pull_request', ref: 'refs/pull/850/merge', sha: 'abc123def456789' }), 'o/r:pr:850');
  assert.equal(computeEpisodeId({ repo: 'o/r', runId: '1002', event: 'pull_request', ref: 'refs/pull/850/merge', sha: '999999999999999' }), 'o/r:pr:850');
  assert.equal(computeEpisodeId({ repo: 'o/r', runId: '1001', event: 'push', ref: 'refs/heads/main', sha: 'abcdef1234567890' }), 'o/r:push:refs/heads/main:abcdef123456');
  assert.equal(computeEpisodeId({ repo: 'o/r', runId: '1001', event: 'workflow_dispatch' }), 'o/r:workflow_dispatch:1001');
});

test('#842: a Jev category counts only above p = 0.7', () => {
  assert.equal(jevCategory(parseJevResponse(jevBody({ choice: 'known_flake', p: 0.71 }))), 'known_flake');
  assert.equal(jevCategory(parseJevResponse(jevBody({ choice: 'known_flake', p: 0.7 }))), null);
  assert.equal(jevCategory(parseJevResponse(jevBody({ choice: 'infra_runner', p: 0.4 }))), null);
  const noUsage = parseJevResponse({ ...jevBody(), usage: undefined, model: 7 });
  assert.equal(noUsage.inputTokens, 0);
  assert.equal(noUsage.model, JEV_MODEL);
});

test('#842: the step summary escapes table-breaking characters in job names and evidence', () => {
  const md = formatSummary({
    episode_id: 'o/r:pr:850',
    jobs: [{ name: 'evil | `job`\n<b>x</b>', failed_steps: ['a|b'], category: 'infra_runner', source: 'rule', rule: { id: 'r', evidence: 'x | y' } }],
    skipped: [{ name: 'CI Gate', reason: 'derived' }],
    totals: { failed_jobs: 1, rule_classified: 1, jev_classified: 0, unclassified: 0, jev_input_tokens: 0, jev_est_usd: 0, latency_ms: 42 },
  });
  const row = md.split('\n').find((line) => line.startsWith('| evil'));
  assert.equal(row.split(/(?<!\\)\|/).length - 2, 5, 'still five cells');
  assert.ok(!row.includes('`job`') && !row.includes('<b>'));
  assert.ok(md.includes('Episode: o/r:pr:850'));
  assert.ok(md.includes('latency: 42ms'));
  assert.ok(md.includes('Shadow mode'));
  assert.ok(md.includes('Skipped: CI Gate (derived)'));
  assert.ok(formatSummary({ jobs: [], skipped: [], totals: { failed_jobs: 0, rule_classified: 0, jev_classified: 0, unclassified: 0, jev_input_tokens: 0, jev_est_usd: 0 } }).includes('No failed jobs'));
});

/** A recorded run: jobs with step conclusions, their logs, and the latest main run. */
function stubGh({ jobs, logs = {}, mainJobs = [], listCode = 0, logFlagUnknown = false } = {}) {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (logFlagUnknown && args.includes('--allow-escape-sequences')) return { code: 1, stdout: '', stderr: 'unknown flag: --allow-escape-sequences' };
    if (/\/actions\/runs\/1001\/attempts\/1\/jobs/.test(route)) return { code: listCode, stdout: jobs.map((j) => JSON.stringify(j)).join('\n'), stderr: '' };
    if (/\/actions\/workflows\/ci\.yml\/runs/.test(route)) return { code: 0, stdout: JSON.stringify({ id: 2002, run_attempt: 1 }), stderr: '' };
    if (/\/actions\/runs\/2002\/attempts\/1\/jobs/.test(route)) return { code: 0, stdout: mainJobs.map((j) => JSON.stringify(j)).join('\n'), stderr: '' };
    const m = route.match(/\/actions\/jobs\/(\d+)\/logs$/);
    if (m && logs[m[1]] !== undefined) return { code: 0, stdout: logs[m[1]], stderr: '' };
    return { code: 1, stdout: '', stderr: 'HTTP 404' };
  };
  return { gh, calls };
}

const job = (id, name, step, conclusion = 'failure') => ({ id, name, conclusion, steps: [{ name: 'Set up job', conclusion: 'success' }, { name: step, conclusion }] });

const RECORDED = {
  jobs: [
    job(1, 'Static analysis (Oxlint + Typecheck)', 'Run lint checks (Oxlint required)'),
    job(2, 'hostile-env / Hostile env (windows)', 'Run unit tests, CLI matrix, and MCP E2E with a hostile environment'),
    job(3, 'windows-latest / Node 22 (shard 2/2)', 'Run test suite shard 2/2'),
    job(4, 'ubuntu-latest / Node 22', 'Run test suite with coverage'),
    job(5, 'macos-latest / Node 22', 'Run test suite with coverage', 'success'),
    job(6, 'CI Gate', 'Check results of required jobs'),
    { id: 7, name: 'CI failure triage (shadow)', conclusion: null, steps: [] },
  ],
  logs: { 2: asRunnerLog(fixture('ebusy-flake.txt')), 3: fixture('tap-regression.txt'), 4: asRunnerLog(fixture('spec-regression.txt')) },
  mainJobs: [job(9, 'windows-latest / Node 22 (shard 2/2)', 'Run test suite shard 2/2')],
};
const ENV = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/9/merge', GITHUB_WORKFLOW: 'CI', GITHUB_WORKFLOW_REF: 'o/r/.github/workflows/ci.yml@refs/pull/9/merge', GITHUB_SHA: 'abc' };

test('#842: rules run first and Jev sees only the jobs that no rule classifies', async () => {
  const { gh, calls } = stubGh(RECORDED);
  const { impl, calls: jevCalls } = stubFetch((_url, init) => {
    const body = JSON.parse(init.body);
    return okResponse(body.state.job.startsWith('windows') ? jevBody({ choice: 'pre_existing_main', p: 0.92, noul: 0.1 }) : jevBody({ choice: 'pr_regression', p: 0.55 }));
  });
  const report = await triageRun({ repo: 'o/r', runId: '1001', attempt: '1', skipJobs: ['CI failure triage (shadow)'], env: { ...ENV, TYPESAFE_API_KEY: FAKE_JEV_KEY }, identity: IDENTITY }, { gh, fetchImpl: impl });
  const by = Object.fromEntries(report.jobs.map((j) => [j.id, j]));
  assert.deepEqual(report.jobs.map((j) => j.id), [1, 2, 3, 4]);
  assert.equal(by[1].source, 'rule');
  assert.equal(by[1].category, 'lint_typecheck_ratchet');
  assert.equal(by[2].category, 'known_flake');
  assert.equal(by[2].rule.issue, 475);
  assert.equal(by[3].source, 'jev');
  assert.equal(by[3].category, 'pre_existing_main');
  assert.equal(by[3].jev_state.same_job_failed_on_latest_main, true);
  assert.equal(by[4].source, 'none', 'p = 0.55 stays unclassified');
  assert.equal(by[4].category, 'unclassified');
  assert.equal(by[4].jev.choice, 'pr_regression', 'the answer is kept for the evaluation');
  assert.equal(by[4].jev_state.same_job_failed_on_latest_main, false);
  assert.equal(jevCalls.length, 2, 'Jev only for rule misses');
  assert.ok(!calls.some((a) => a.join(' ').includes('/jobs/1/logs')), 'a step-rule hit downloads no log');
  assert.equal(report.episode_id, 'o/r:pr:9');
  assert.deepEqual(report.skipped, [{ name: 'CI Gate', reason: 'derived' }]);
  assert.equal(report.totals.failed_jobs, 4);
  assert.equal(report.totals.rule_classified, 2);
  assert.equal(report.totals.jev_classified, 1);
  assert.equal(report.totals.unclassified, 1);
  assert.equal(report.totals.jev_input_tokens, 3000);
  assert.equal(report.totals.jev_output_tokens, 20);
  assert.equal(report.totals.jev_est_usd, (3000 / 1e6) * 0.042);
  assert.ok(typeof report.totals.latency_ms === 'number' && report.totals.latency_ms >= 0);
  assert.ok(typeof report.totals.jev_latency_ms === 'number' && report.totals.jev_latency_ms >= 0);
  for (const j of report.jobs) assert.ok(typeof j.latency_ms === 'number' && j.latency_ms >= 0);
  assert.ok(typeof by[3].jev.latency_ms === 'number' && by[3].jev.latency_ms >= 0);
  assert.equal(by[3].jev.output_tokens, 10);
  assert.ok(!JSON.stringify(report).includes(FAKE_JEV_KEY));
  for (const args of calls) assert.equal(args[0], 'api');
  assert.ok(!calls.some((a) => a.some((x) => /rerun|comment|label|--method|-X/.test(x))), 'gh is read-only');
});

test('#842: on main, on a missing log, and past the job cap the triage still reports', async () => {
  const many = Array.from({ length: MAX_JOBS + 3 }, (_, i) => job(100 + i, `job ${i}`, 'Run lint checks'));
  const { gh, calls } = stubGh({ jobs: [...many, job(50, 'no log', 'Run test suite'), { id: 'x', name: 'bad', conclusion: 'failure', steps: [] }] });
  const report = await triageRun({ repo: 'o/r', runId: '1001', attempt: '1', env: { ...ENV, GITHUB_REF: 'refs/heads/main' }, identity: IDENTITY }, { gh, fetchImpl: stubFetch(() => assert.fail('no key, no Jev')).impl });
  assert.equal(report.jobs.length, MAX_JOBS);
  assert.equal(report.skipped.filter((s) => s.reason === 'job_cap').length, 4);
  assert.deepEqual(report.skipped.find((s) => s.name === 'bad'), { name: 'bad', reason: 'bad_id' });
  assert.equal(report.run.on_default_branch, true);
  assert.ok(!calls.some((a) => a.join(' ').includes('/workflows/')), 'a main run does not look up main');

  const missing = stubGh({ jobs: [job(50, 'no log', 'Run test suite')] });
  const r2 = await triageRun({ repo: 'o/r', runId: '1001', attempt: '1', env: ENV, identity: IDENTITY }, { gh: missing.gh });
  assert.deepEqual(r2.jobs[0].jev, { status: 'skipped', reason: 'no_log', latency_ms: 0 });
  assert.equal(r2.jobs[0].category, 'unclassified');
});

test('#842: fetchLog retries without --allow-escape-sequences on an older gh', async () => {
  const { gh, calls } = stubGh({ jobs: [], logs: { 5: 'log text' }, logFlagUnknown: true });
  assert.equal(await fetchLog(gh, 'o/r', '5'), 'log text');
  assert.equal(calls.length, 2);
  assert.ok(!calls[1].includes('--allow-escape-sequences'));
  assert.equal(await fetchLog(stubGh({ jobs: [] }).gh, 'o/r', '6'), null);
  assert.equal(await latestMainFailures(gh, 'o/r', '../evil.yml'), null, 'workflow file names are validated');
  assert.equal(await latestMainFailures(async () => ({ code: 0, stdout: '{"id":"1; rm","run_attempt":1}', stderr: '' }), 'o/r', 'ci.yml'), null);
  assert.equal(await latestMainFailures(async () => ({ code: 0, stdout: 'not json', stderr: '' }), 'o/r', 'ci.yml'), null);
});

test('#842: main writes a 0600 triage.json and the step summary, and exits 0 on Jev and gh failures', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-842-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'triage.json');
  const summary = path.join(dir, 'summary.md');
  fs.writeFileSync(summary, '# existing\n');
  const { gh } = stubGh(RECORDED);
  const env = { ...ENV, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1001', GITHUB_RUN_ATTEMPT: '1', GITHUB_STEP_SUMMARY: summary, TYPESAFE_API_KEY: FAKE_JEV_KEY };
  const timeoutFetch = (url, init) => abortableHang(url, { ...init, signal: AbortSignal.timeout(10) });
  const code = await main(['--out', out], { env, gh, fetchImpl: timeoutFetch, stdout: () => {}, stderr: () => {} });
  assert.equal(code, 0);
  const report = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(report.mode, 'shadow');
  assert.equal(report.episode_id, 'o/r:pr:9');
  assert.deepEqual(
    report.jobs.filter((j) => j.jev).map((j) => ({ status: j.jev.status, reason: j.jev.reason })),
    [{ status: 'error', reason: 'timeout' }, { status: 'error', reason: 'timeout' }],
  );
  for (const j of report.jobs.filter((x) => x.jev)) {
    assert.ok(typeof j.jev.latency_ms === 'number' && j.jev.latency_ms >= 0);
  }
  if (process.platform !== 'win32') assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  const md = fs.readFileSync(summary, 'utf8');
  assert.ok(md.startsWith('# existing\n## CI failure triage (shadow mode)'), 'the summary is appended');
  assert.ok(md.includes('Jev error: timeout'));
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.tmp')), 'no temp file is left');

  const failing = stubGh({ jobs: [], listCode: 1 });
  let err = '';
  const code2 = await main(['--out', out, '--summary', ''], { env, gh: failing.gh, stdout: () => {}, stderr: (s) => { err += s; } });
  assert.equal(code2, 0, 'a failed job listing still exits 0');
  assert.match(JSON.parse(fs.readFileSync(out, 'utf8')).error, /gh api jobs failed/);
  assert.match(err, /exit 0/);
});

test('#842: argument validation rejects bad input with exit 2 and --help exits 0', async () => {
  const io = { stdout: () => {}, stderr: () => {}, env: {} };
  assert.equal(await main(['--repo', 'o/r', '--run-id', 'abc'], io), 2);
  assert.equal(await main(['--repo', 'not a repo', '--run-id', '1'], io), 2);
  assert.equal(await main(['--repo', 'o/r', '--run-id', '1', '--attempt', '0'], io), 2);
  assert.equal(await main(['--repo', 'o/r', '--run-id', '1', '--bogus'], io), 2);
  assert.equal(await main(['--repo', 'o/r', '--run-id', '1', 'extra'], io), 2);
  let help = '';
  assert.equal(await main(['--help'], { ...io, stdout: (s) => { help += s; } }), 0);
  assert.match(help, /Usage: node scripts\/ci-failure-triage\.mjs/);
  const opts = parseTriageArgs(['--skip-job', 'a', '--skip-job', 'b'], { GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '5' });
  assert.deepEqual([opts.repo, opts.runId, opts.attempt, opts.out, opts.skipJobs], ['o/r', '5', '1', 'triage.json', ['a', 'b']]);
});

test('#842: the CLI runs as a plain node process on every OS', () => {
  const script = path.join(ROOT, 'scripts', 'ci-failure-triage.mjs');
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /shadow mode/);
  const bad = spawnSync(process.execPath, [script, '--repo', 'o/r', '--run-id', 'x'], { encoding: 'utf8', shell: false, windowsHide: true, env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
  assert.equal(bad.status, 2);
  const source = fs.readFileSync(script, 'utf8') + fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'ci-triage-core.mjs'), 'utf8');
  assert.ok(source.includes('shell: false') && !/shell:\s*true/.test(source));
  assert.ok(!/from ['"](?!node:|\.)/.test(source), 'Node built-ins and repo modules only');
});

test('#842, #1004: the CI triage job is shadow-only: actions+contents read, main sparse-checkout, failure(), continue-on-error, outside CI Gate', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replaceAll('\r\n', '\n');
  const block = ci.split('\n  failure-triage:\n')[1];
  assert.ok(block, 'failure-triage job exists');
  assert.match(block, /^ {4}needs: \[ci-gate, coverage-upload\]$/m);
  assert.match(block, /^ {4}if: failure\(\)$/m);
  assert.match(block, /^ {4}continue-on-error: true$/m);
  assert.match(block, /^ {4}permissions:\n {6}actions: read\n {6}contents: read\n\n/m);
  assert.ok(!/: write\b/.test(block), 'no write permission');
  assert.ok(!/gh (?:run rerun|issue|pr|label)|rerun/i.test(block.replace(/never reruns/g, '')), 'no rerun, comment, or label');
  assert.match(block, /^ {10}ref: refs\/heads\/main$/m);
  assert.match(block, /^ {10}sparse-checkout-cone-mode: false$/m);
  assert.match(block, /scripts\/ci-failure-triage\.mjs/);
  assert.match(block, /node scripts\/ci-failure-triage\.mjs --out "\$\{RUNNER_TEMP\}\/triage\.json"/);
  assert.match(block, /path: \$\{\{ runner\.temp \}\}\/triage\.json/);
  assert.match(block, /TYPESAFE_API_KEY: \$\{\{ secrets\.TYPESAFE_API_KEY \}\}/);
  assert.match(block, /persist-credentials: false/);
  const gate = ci.split('\n  ci-gate:\n')[1].split('\n  failure-triage:\n')[0];
  assert.ok(!gate.includes('failure-triage'), 'CI Gate never waits on the triage');
});

test('#842: docs/ci.md documents the Stage-0 baseline, Rules++, κ >= 0.8 audit, and keep/kill table', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'ci.md'), 'utf8');
  const section = doc.split('## CI failure triage (shadow mode)')[1].split('\n## ')[0];
  for (const needle of [
    '`actions: read`',
    '`jev-1.14.0`',
    '`TYPESAFE_API_KEY`',
    '`episode_id`',
    '`62.2%`',
    '`112/296`',
    '`Hostile env`',
    '`Rules++`',
    '`κ >= 0.8`',
    '`>=85%`',
    '`>=40%`',
    '`>=90%`',
    '`0` regressions called flake',
    '`<=5%`',
    'Never adopt an action that reruns jobs automatically',
  ]) {
    assert.ok(section.includes(needle), needle);
  }
});

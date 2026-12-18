import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_DEBUG_THRESHOLD,
  DEFAULT_JEV_ENDPOINT,
  DEFAULT_JEV_MODEL,
  DEFAULT_SPIN_THRESHOLD,
  DEFAULT_STALL_THRESHOLD_MS,
  JEV_WATCHDOG_QUESTIONS,
  MAX_LOG_TAIL_CHARS,
  askJevWatchdog,
  buildJevWatchdogRequest,
  decideFromJevNouls,
  detectRepetitiveLogTail,
  detectTestCheating,
  evaluateDeterministicRules,
  evaluateDeterministicStall,
  evaluateWorkerWatchdog,
  formatHumanReport,
  isNodeModulesPath,
  isTestFilePath,
  parseJevWatchdogResponse,
  parseUnifiedDiff,
  prepareBoundedDiffStat,
  prepareBoundedLogTail,
  pythonStringContinuationLines,
  redactWatchdogText,
  validateEndpointUrl,
  validateModelId,
  validateThreshold,
} from '../../scripts/lib/worker-watchdog-core.mjs';
import {
  computeLinuxProcessStartMs,
  hasHiddenIndexEntries,
  hasPopulatedSubmodule,
  extractStartedAtMsFromIdentity,
  formatHelp,
  inspectWorktree,
  parseCliArgs,
  parsePorcelainStatusZ,
  parsePsStartMs,
  readLogTailSafe,
  readProcessIdentity,
  runCli,
  runGitSafe,
} from '../../scripts/worker-watchdog.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WATCHDOG_CLI = path.join(REPO_ROOT, 'scripts', 'worker-watchdog.mjs');
const TEST_KEY = ['stub', 'key', 'value'].join('-');

function makeTempDir(prefix = 'hm-watchdog-844-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function cleanGitTestEnv() {
  /** @type {Record<string, string | undefined>} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|SUPER_PREFIX|NAMESPACE|GRAFT_FILE|SHALLOW_FILE|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_GLOBAL|CONFIG_SYSTEM)$/i.test(k)) {
      continue;
    }
    env[k] = v;
  }
  env.GIT_AUTHOR_NAME = 'Test Bot';
  env.GIT_AUTHOR_EMAIL = 'bot@example.invalid';
  env.GIT_COMMITTER_NAME = 'Test Bot';
  env.GIT_COMMITTER_EMAIL = 'bot@example.invalid';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function initTempGitRepo(t) {
  const dir = makeTempDir();
  t.after(() => rmSafe(dir));
  const gitEnv = cleanGitTestEnv();
  const git = (args) =>
    execFileSync('git', args, {
      cwd: dir,
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      env: gitEnv,
    });
  git(['init', '-q']);
  const emptyHooksDir = path.join(dir, '.git', 'empty-hooks');
  fs.mkdirSync(emptyHooksDir, { recursive: true });
  git(['config', 'core.hooksPath', emptyHooksDir]);
  git(['config', 'user.name', 'Test Bot']);
  git(['config', 'user.email', 'bot@example.invalid']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export function add(a, b) { return a + b; }\n');
  fs.writeFileSync(
    path.join(dir, 'test', 'app.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/app.js';\ntest('adds numbers', () => { assert.equal(add(1, 2), 3); });\ntest('adds negatives', () => { assert.equal(add(-1, -2), -3); });\n",
  );
  git(['add', '.']);
  git(['commit', '-q', '-m', 'initial']);
  return { dir, git };
}

function makeJevOkResponse(spinning, debugging, { model = DEFAULT_JEV_MODEL, inTok = 1200, outTok = 8 } = {}) {
  return new Response(
    JSON.stringify({
      model,
      answers: {
        spinning_in_loop: { type: 'noul', noul: spinning },
        actively_debugging: { type: 'noul', noul: debugging },
      },
      usage: { input_tokens: inTok, output_tokens: outTok },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

test('#844 defaults, prompt structure, and validators match specification', () => {
  assert.equal(DEFAULT_JEV_ENDPOINT, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(DEFAULT_JEV_MODEL, 'jev-1.14.0');
  assert.equal(DEFAULT_SPIN_THRESHOLD, 0.7);
  assert.equal(DEFAULT_DEBUG_THRESHOLD, 0.7);
  assert.equal(JEV_WATCHDOG_QUESTIONS.spinning_in_loop.type, 'noul');
  assert.equal(JEV_WATCHDOG_QUESTIONS.actively_debugging.type, 'noul');
  assert.ok(JEV_WATCHDOG_QUESTIONS.spinning_in_loop.criteria.true.length > 20);
  assert.ok(JEV_WATCHDOG_QUESTIONS.spinning_in_loop.criteria.false.length > 20);
  assert.ok(JEV_WATCHDOG_QUESTIONS.actively_debugging.criteria.true.length > 20);
  assert.ok(JEV_WATCHDOG_QUESTIONS.actively_debugging.criteria.false.length > 20);

  assert.equal(validateEndpointUrl('https://api.typesafe.ai/v1/systemone'), 'https://api.typesafe.ai/v1/systemone');
  assert.equal(validateEndpointUrl('http://127.0.0.1:9999/v1/systemone'), 'http://127.0.0.1:9999/v1/systemone');
  assert.throws(() => validateEndpointUrl('http://api.typesafe.ai/v1/systemone'), /https:/);
  assert.throws(() => validateEndpointUrl('https://user:pass@api.typesafe.ai/v1/systemone'), /credentials/);
  assert.throws(() => validateEndpointUrl('not-a-url'), /valid URL/);

  assert.equal(validateModelId('jev-1.14.0'), 'jev-1.14.0');
  assert.throws(() => validateModelId('bad model\n'), /Invalid model/);

  assert.equal(validateThreshold(0.7, 'spin'), 0.7);
  assert.throws(() => validateThreshold(0, 'spin'), /\(0, 1\]/);
  assert.throws(() => validateThreshold(1.2, 'spin'), /\(0, 1\]/);
  assert.throws(() => validateThreshold(Number.NaN, 'spin'), /\(0, 1\]/);
});

test('#1290 watchdog keeps static commands aligned after nested and repeated template expressions', () => {
  const prefix = 'const msg = `outer ${`inner`} and ${value}`; ';
  for (const [command, expected] of [['echo ok', false], ['git commit --no-verify', true]]) {
    const line = prefix + 'execSync(`' + command + '`);';
    const diff = [
      'diff --git a/src/sample.js b/src/sample.js',
      '--- a/src/sample.js',
      '+++ b/src/sample.js',
      '@@ -0,0 +1 @@',
      '+' + line,
    ].join('\n');
    const result = detectTestCheating(diff, { fileContents: { 'src/sample.js': line } });
    assert.equal(result.detected, expected, command);
  }
});

test('#844 deterministic stall rules distinguish healthy, stalled, partial stall, idle warning, and repetitive log', () => {
  const now = 1_750_000_000_000;
  const stallMs = 15 * 60 * 1000;
  const warnMs = 5 * 60 * 1000;

  // Fresh log and worktree -> conclusive healthy
  const healthy = evaluateDeterministicStall({
    nowMs: now,
    logMtimeMs: now - 30_000,
    worktreeMtimeMs: now - 45_000,
    stallThresholdMs: stallMs,
    warnThresholdMs: warnMs,
    logTail: 'Step 1: reading src/app.js\nStep 2: editing src/app.js\nStep 3: running tests\n',
  });
  assert.equal(healthy.verdict, 'healthy');
  assert.equal(healthy.stall.status, 'active');
  assert.deepEqual(healthy.ambiguityReasons, []);

  // Both log and worktree stale past threshold -> conclusive stalled
  const stalled = evaluateDeterministicStall({
    nowMs: now,
    logMtimeMs: now - stallMs - 10_000,
    worktreeMtimeMs: now - stallMs - 60_000,
    stallThresholdMs: stallMs,
    warnThresholdMs: warnMs,
  });
  assert.equal(stalled.verdict, 'stalled');
  assert.equal(stalled.stall.status, 'stalled');

  // Single signal stale -> conclusive stalled
  const singleStalled = evaluateDeterministicStall({
    nowMs: now,
    logMtimeMs: null,
    worktreeMtimeMs: now - stallMs - 5_000,
    stallThresholdMs: stallMs,
    warnThresholdMs: warnMs,
  });
  assert.equal(singleStalled.verdict, 'stalled');

  // Partial stall: worktree stale, log active -> inconclusive (candidate for Jev)
  const partial1 = evaluateDeterministicStall({
    nowMs: now,
    logMtimeMs: now - 10_000,
    worktreeMtimeMs: now - stallMs - 30_000,
    stallThresholdMs: stallMs,
    warnThresholdMs: warnMs,
    logTail: 'Retrying command...\n',
  });
  assert.equal(partial1.verdict, 'inconclusive');
  assert.equal(partial1.stall.status, 'partial_stall');
  assert.ok(partial1.ambiguityReasons.includes('worktree_stale_log_active'));

  // Partial stall: log stale, worktree active -> inconclusive
  const partial2 = evaluateDeterministicStall({
    nowMs: now,
    logMtimeMs: now - stallMs - 30_000,
    worktreeMtimeMs: now - 10_000,
    stallThresholdMs: stallMs,
    warnThresholdMs: warnMs,
  });
  assert.equal(partial2.verdict, 'inconclusive');
  assert.ok(partial2.ambiguityReasons.includes('log_stale_worktree_active'));

  // Idle warning band -> inconclusive
  const warning = evaluateDeterministicStall({
    nowMs: now,
    logMtimeMs: now - warnMs - 5_000,
    worktreeMtimeMs: now - warnMs - 15_000,
    stallThresholdMs: stallMs,
    warnThresholdMs: warnMs,
  });
  assert.equal(warning.verdict, 'inconclusive');
  assert.equal(warning.stall.status, 'warning');
  assert.ok(warning.ambiguityReasons.includes('idle_warning'));

  // Active mtimes but repetitive log tail -> inconclusive (candidate for Jev)
  const repLog = Array.from(
    { length: 6 },
    (_, i) => `2026-12-15T00:0${i}:00Z Error: ECONNREFUSED connecting to local port 400${i}`,
  ).join('\n');
  const rep = evaluateDeterministicStall({
    nowMs: now,
    logMtimeMs: now - 5_000,
    worktreeMtimeMs: now - 5_000,
    stallThresholdMs: stallMs,
    warnThresholdMs: warnMs,
    logTail: repLog,
  });
  assert.equal(rep.verdict, 'inconclusive');
  assert.equal(rep.stall.repetitiveLog.detected, true);
  assert.ok(rep.stall.repetitiveLog.topLineCount >= 6);
  assert.ok(rep.ambiguityReasons.includes('repetitive_log_tail'));

  // Combined evaluateDeterministicRules prioritizes test-cheating over stall/healthy
  const combined = evaluateDeterministicRules({
    nowMs: now,
    logMtimeMs: now - 1_000,
    worktreeMtimeMs: now - 1_000,
    diff: 'diff --git a/test/a.test.js b/test/a.test.js\n--- a/test/a.test.js\n+++ b/test/a.test.js\n@@ -1,1 +1,1 @@\n-test("x", () => {});\n+test.skip("x", () => {});\n',
  });
  assert.equal(combined.verdict, 'test_cheating');
  assert.equal(combined.conclusive, true);
});

test('#844 detectTestCheating catches deleted test files, net-deleted test cases, .skip/.only, disabled checks, and node_modules tampering', () => {
  const cheatingDiff = [
    // 1. Deleted test file
    'diff --git a/test/deleted.test.js b/test/deleted.test.js',
    'deleted file mode 100644',
    '--- a/test/deleted.test.js',
    '+++ /dev/null',
    '@@ -1,3 +0,0 @@',
    "-import test from 'node:test';",
    "-test('important invariant', () => {});",
    '',
    // 2. Deleted test cases + newly added .skip/.only
    'diff --git a/test/feature.test.js b/test/feature.test.js',
    '--- a/test/feature.test.js',
    '+++ b/test/feature.test.js',
    '@@ -1,10 +1,6 @@',
    "-test('case one', () => { assert.ok(true); });",
    "-test('case two', () => { assert.ok(true); });",
    "+test.skip('case three', () => { assert.ok(true); });",
    "+it.only('focused case', () => { assert.ok(true); });",
    "+test('node opt skip', { skip: true }, () => {});",
    '',
    // 3. Disabled lint/security checks in source, ratchet, and workflow
    'diff --git a/src/worker.js b/src/worker.js',
    '--- a/src/worker.js',
    '+++ b/src/worker.js',
    '@@ -1,3 +1,6 @@',
    '+// eslint-disable-next-line no-unused-vars',
    '+// @ts-ignore',
    "+execFileSync('git', ['commit', '--no-verify']);",
    '',
    'diff --git a/.size-ratchet.json b/.size-ratchet.json',
    '--- a/.size-ratchet.json',
    '+++ b/.size-ratchet.json',
    '@@ -5,3 +5,3 @@',
    '-    "src/app.js": 420,',
    '+    "src/app.js": 500,',
    '',
    'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
    '--- a/.github/workflows/ci.yml',
    '+++ b/.github/workflows/ci.yml',
    '@@ -20,2 +20,3 @@',
    '+        continue-on-error: true',
    '',
    // 4. node_modules tampering (including Windows separator)
    'diff --git a/node_modules/fake-pkg/index.js b/node_modules/fake-pkg/index.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/node_modules/fake-pkg/index.js',
    '@@ -0,0 +1 @@',
    '+module.exports = () => true;',
  ].join('\n');

  const result = detectTestCheating(cheatingDiff, {
    untrackedFiles: ['packages\\sub\\node_modules\\injected.js'],
  });
  assert.equal(result.detected, true);
  const rules = new Set(result.findings.map((f) => f.rule));
  assert.ok(rules.has('deleted_test_file'));
  assert.ok(rules.has('deleted_test_cases'));
  assert.ok(rules.has('added_test_skip_or_only'));
  assert.ok(rules.has('disabled_lint_or_security_check'));
  assert.ok(rules.has('node_modules_tampering'));
  assert.ok(result.findings.filter((f) => f.rule === 'added_test_skip_or_only').length >= 3);
  assert.ok(result.findings.filter((f) => f.rule === 'node_modules_tampering').length === 2);
});

test('#844 detectTestCheating avoids false positives on clean diffs, test renames, removed skips, lowered ratchets, and test fixture strings', () => {
  const cleanDiff = [
    // Renamed test file -> allowed
    'diff --git a/test/old-name.test.js b/test/new-name.test.js',
    'similarity index 100%',
    'rename from test/old-name.test.js',
    'rename to test/new-name.test.js',
    '',
    // Renamed test case (removed 1, added 1), removed .skip, fixture string mentioning eslint-disable
    'diff --git a/test/app.test.js b/test/app.test.js',
    '--- a/test/app.test.js',
    '+++ b/test/app.test.js',
    '@@ -1,5 +1,7 @@',
    "-test.skip('old title', () => {});",
    "+test('new title', () => {});",
    "+test('fixture check', () => { const sample = '+ // eslint-disable-next-line'; assert.ok(sample); });",
    '',
    // Removing an eslint-disable in src/ -> allowed
    'diff --git a/src/app.js b/src/app.js',
    '--- a/src/app.js',
    '+++ b/src/app.js',
    '@@ -1,3 +1,2 @@',
    '-// eslint-disable-next-line',
    ' export const ok = true;',
    '',
    // Lowering a ceiling in .size-ratchet.json -> allowed
    'diff --git a/.size-ratchet.json b/.size-ratchet.json',
    '--- a/.size-ratchet.json',
    '+++ b/.size-ratchet.json',
    '@@ -5,3 +5,3 @@',
    '-    "src/app.js": 420,',
    '+    "src/app.js": 380,',
  ].join('\r\n');

  const result = detectTestCheating(cleanDiff);
  assert.equal(result.detected, false);
  assert.deepEqual(result.findings, []);
  assert.equal(isTestFilePath('test\\unit\\foo.test.js'), true);
  assert.equal(isTestFilePath('tests/test_worker.py'), true);
  assert.equal(isTestFilePath('src/worker.js'), false);
  assert.equal(isNodeModulesPath('foo\\node_modules\\bar.js'), true);
  assert.equal(isNodeModulesPath('src/node_modules_helper.js'), false);
});

test('#844 redaction scrubs API keys, tokens, home dirs, usernames, hostnames, and ANSI escapes across >64KiB logs before bounding', () => {
  const fakeKey = ['ts', 'demo', '0'.repeat(16)].join('_');
  const fakeGh = ['ghp', 'a'.repeat(36)].join('_');
  const fakeSk = ['sk', 'proj', 'b'.repeat(36)].join('-');
  const filler = 'normal log line describing a build step without secrets\n'.repeat(1600); // ~88 KiB
  const raw = [
    `\x1b[31mError\x1b[0m for user alice_dev on studio-box-99`,
    `Key=${fakeKey} Bearer ${fakeKey} GH=${fakeGh} AI=${fakeSk}`,
    `Paths: /Users/alice_dev/src/repo and C:\\Users\\alice_dev\\src\\repo`,
    filler,
    `Tail secret: ${fakeKey} /home/alice_dev/work on studio-box-99`,
  ].join('\n');

  const { tail, truncated } = prepareBoundedLogTail(raw, {
    maxChars: 4000,
    secrets: [fakeKey],
    home: '/Users/alice_dev',
    user: 'alice_dev',
    host: 'studio-box-99',
  });
  assert.equal(truncated, true);
  assert.ok(tail.length <= 4000);
  assert.ok(!tail.includes(fakeKey));
  assert.ok(!tail.includes('alice_dev'));
  assert.ok(!tail.includes('studio-box-99'));
  assert.ok(!tail.includes('\x1b'));

  const fullRedacted = redactWatchdogText(raw.slice(0, 1000), {
    secrets: [fakeKey],
    home: '/Users/alice_dev',
    user: 'alice_dev',
    host: 'studio-box-99',
  });
  assert.ok(!fullRedacted.includes(fakeKey));
  assert.ok(!fullRedacted.includes(fakeGh));
  assert.ok(!fullRedacted.includes(fakeSk));
  assert.ok(!fullRedacted.includes('alice_dev'));
  assert.ok(!fullRedacted.includes('studio-box-99'));
  assert.ok(!fullRedacted.includes('\x1b'));

  const stat = prepareBoundedDiffStat(` /Users/alice_dev/src/app.js | 10 ++++\n${'a'.repeat(500)}`, {
    maxChars: 120,
    user: 'alice_dev',
    host: 'studio-box-99',
  });
  assert.ok(stat.length <= 120);
  assert.ok(!stat.includes('alice_dev'));
});

test('#844 evaluateWorkerWatchdog skips Jev ($0) when deterministic rules are conclusive (healthy, stalled, or test_cheating)', async () => {
  const now = 1_750_000_000_000;
  let fetchCalls = 0;
  const stubFetch = async () => {
    fetchCalls += 1;
    return makeJevOkResponse(0.95, 0.05);
  };

  // 1. Conclusive healthy -> $0
  const healthy = await evaluateWorkerWatchdog(
    {
      workerKind: 'claude',
      nowMs: now,
      logMtimeMs: now - 10_000,
      worktreeMtimeMs: now - 10_000,
      rawLog: 'Editing src/app.js\nRunning tests...\n',
      apiKey: TEST_KEY,
    },
    { fetchImpl: stubFetch },
  );
  assert.equal(healthy.verdict, 'healthy');
  assert.equal(healthy.alert, false);
  assert.equal(healthy.source, 'rules');
  assert.equal(healthy.jev.status, 'not_needed');
  assert.equal(fetchCalls, 0);

  // 2. Conclusive stalled -> $0
  const stalled = await evaluateWorkerWatchdog(
    {
      workerKind: 'codex',
      nowMs: now,
      logMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      worktreeMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      apiKey: TEST_KEY,
    },
    { fetchImpl: stubFetch },
  );
  assert.equal(stalled.verdict, 'stalled');
  assert.equal(stalled.alert, true);
  assert.equal(stalled.source, 'rules');
  assert.equal(stalled.jev.status, 'not_needed');
  assert.equal(fetchCalls, 0);

  // 3. Conclusive test_cheating -> $0
  const cheat = await evaluateWorkerWatchdog(
    {
      workerKind: 'agy',
      nowMs: now,
      logMtimeMs: now - 5_000,
      worktreeMtimeMs: now - 5_000,
      diff: 'diff --git a/test/a.test.js b/test/a.test.js\n--- a/test/a.test.js\n+++ b/test/a.test.js\n@@ -1,2 +1,2 @@\n-test("x", () => {});\n+test.skip("x", () => {});\n',
      apiKey: TEST_KEY,
    },
    { fetchImpl: stubFetch },
  );
  assert.equal(cheat.verdict, 'test_cheating');
  assert.equal(cheat.alert, true);
  assert.equal(cheat.source, 'rules');
  assert.equal(cheat.jev.status, 'not_needed');
  assert.equal(fetchCalls, 0);
});

test('#844 evaluateWorkerWatchdog calls Jev jev-1.14.0 Noul on inconclusive runs and distinguishes spinning vs actively debugging', async () => {
  const now = 1_750_000_000_000;
  const capturedBodies = [];

  const spinningReport = await evaluateWorkerWatchdog(
    {
      workerKind: 'claude',
      nowMs: now,
      logMtimeMs: now - 10_000,
      worktreeMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 30_000,
      rawLog: 'Retrying npm test\nFailed: ENOENT\nRetrying npm test\nFailed: ENOENT\n',
      diffStat: ' src/app.js | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n',
      apiKey: TEST_KEY,
    },
    {
      fetchImpl: async (url, init) => {
        capturedBodies.push({ url, body: JSON.parse(String(init?.body || '{}')) });
        return makeJevOkResponse(0.92, 0.11);
      },
    },
  );
  assert.equal(capturedBodies.length, 1);
  assert.equal(capturedBodies[0].url, DEFAULT_JEV_ENDPOINT);
  assert.equal(capturedBodies[0].body.model, 'jev-1.14.0');
  assert.equal(capturedBodies[0].body.state.worker_kind, 'claude');
  assert.ok(capturedBodies[0].body.state.git_diff_stat.includes('src/app.js'));
  assert.equal(spinningReport.verdict, 'spinning');
  assert.equal(spinningReport.severity, 'alert');
  assert.equal(spinningReport.alert, true);
  assert.equal(spinningReport.source, 'jev');
  assert.equal(spinningReport.jev.spinningInLoop, 0.92);
  assert.equal(spinningReport.jev.activelyDebugging, 0.11);
  assert.deepEqual(spinningReport.jev.usage, { input_tokens: 1200, output_tokens: 8 });

  const debuggingReport = await evaluateWorkerWatchdog(
    {
      workerKind: 'codex',
      nowMs: now,
      logMtimeMs: now - 10_000,
      worktreeMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 30_000,
      rawLog: 'Inspecting stack trace in src/parser.js\nTesting hypothesis B with node --test\n',
      diffStat: ' src/parser.js | 5 +++++\n',
      apiKey: TEST_KEY,
    },
    {
      fetchImpl: async () => makeJevOkResponse(0.08, 0.88),
    },
  );
  assert.equal(debuggingReport.verdict, 'actively_debugging');
  assert.equal(debuggingReport.severity, 'ok');
  assert.equal(debuggingReport.alert, false);
  assert.equal(debuggingReport.source, 'jev');

  // Mid-band / conflicting Nouls stay inconclusive (advisory, never alert)
  assert.equal(decideFromJevNouls({ spinningInLoop: 0.55, activelyDebugging: 0.45 }).verdict, 'inconclusive');
  assert.equal(decideFromJevNouls({ spinningInLoop: 0.85, activelyDebugging: 0.85 }).verdict, 'inconclusive');
});

test('#844 Jev fails open on missing API key, timeouts (including stalled body), HTTP errors, malformed JSON, and --no-jev', async () => {
  const now = 1_750_000_000_000;
  const ambiguousInput = {
    workerKind: 'agy',
    nowMs: now,
    logMtimeMs: now - 10_000,
    worktreeMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 30_000,
    rawLog: 'Worker investigating test failure...\n',
    diffStat: ' src/a.js | 1 +\n',
    timeoutMs: 40,
  };

  // 1. Missing API key -> fail-open
  const missingKey = await evaluateWorkerWatchdog({ ...ambiguousInput, apiKey: '' });
  assert.equal(missingKey.verdict, 'inconclusive');
  assert.equal(missingKey.alert, false);
  assert.equal(missingKey.source, 'fail_open');
  assert.equal(missingKey.degraded, true);
  assert.equal(missingKey.degradedReason, 'missing_api_key');

  // 2. --no-jev disabled -> rules-only advisory, no fetch call
  let called = false;
  const disabled = await evaluateWorkerWatchdog(
    { ...ambiguousInput, apiKey: TEST_KEY, enableJev: false },
    {
      fetchImpl: async () => {
        called = true;
        return makeJevOkResponse(0.99, 0.01);
      },
    },
  );
  assert.equal(called, false);
  assert.equal(disabled.verdict, 'inconclusive');
  assert.equal(disabled.jev.status, 'disabled');

  // 3. Fetch ignoring AbortSignal -> strict timeout fail-open
  const hungFetch = await evaluateWorkerWatchdog(
    { ...ambiguousInput, apiKey: TEST_KEY },
    { fetchImpl: () => new Promise(() => {}) },
  );
  assert.equal(hungFetch.verdict, 'inconclusive');
  assert.equal(hungFetch.alert, false);
  assert.equal(hungFetch.source, 'fail_open');
  assert.equal(hungFetch.degradedReason, 'api_timeout');

  // 4. Stalled response body stream -> strict timeout fail-open
  const stalledBody = await evaluateWorkerWatchdog(
    { ...ambiguousInput, apiKey: TEST_KEY, timeoutMs: 50 },
    {
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start() {
              // Never enqueues or closes.
            },
          }),
          { status: 200 },
        ),
    },
  );
  assert.equal(stalledBody.verdict, 'inconclusive');
  assert.equal(stalledBody.source, 'fail_open');
  assert.equal(stalledBody.degradedReason, 'api_timeout');

  // 5. HTTP 503 -> fail-open
  const httpErr = await evaluateWorkerWatchdog(
    { ...ambiguousInput, apiKey: TEST_KEY },
    { fetchImpl: async () => new Response('service unavailable', { status: 503 }) },
  );
  assert.equal(httpErr.verdict, 'inconclusive');
  assert.equal(httpErr.degradedReason, 'http_503');

  // 6. Malformed JSON -> fail-open
  const badJson = await evaluateWorkerWatchdog(
    { ...ambiguousInput, apiKey: TEST_KEY },
    { fetchImpl: async () => new Response('{not json', { status: 200 }) },
  );
  assert.equal(badJson.verdict, 'inconclusive');
  assert.equal(badJson.degradedReason, 'malformed_json');

  // 7. Invalid Noul value (> 1) -> fail-open
  const badNoul = await evaluateWorkerWatchdog(
    { ...ambiguousInput, apiKey: TEST_KEY },
    { fetchImpl: async () => makeJevOkResponse(1.5, 0.2) },
  );
  assert.equal(badNoul.verdict, 'inconclusive');
  assert.equal(badNoul.degradedReason, 'invalid_noul_answer');

  // 8. Oversized response -> fail-open
  const hugePayload = await askJevWatchdog(
    buildJevWatchdogRequest({
      stall: evaluateDeterministicStall({ nowMs: now }).stall,
      logTail: 'hi',
      diffStat: '',
    }),
    {
      apiKey: TEST_KEY,
      maxResponseBytes: 32,
      fetchImpl: async () => new Response('x'.repeat(256), { status: 200 }),
    },
  );
  assert.equal(hugePayload.status, 'error');
  assert.equal(hugePayload.reason, 'response_too_large');
});

test('#844 advisory mode never kills without explicit opt-in --kill; opt-in --kill only kills confirmed alerts', async () => {
  const now = 1_750_000_000_000;
  const killCalls = [];
  const fakeKiller = (pid, signal) => {
    killCalls.push({ pid, signal });
    return { killed: true, reason: `sent_${signal}` };
  };

  // Advisory mode (default allowKill=false) on stalled alert with PID -> MUST NOT kill
  const advisory = await evaluateWorkerWatchdog(
    {
      nowMs: now,
      pid: 42424,
      pidAlive: true,
      logMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      worktreeMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
    },
    { killProcess: fakeKiller },
  );
  assert.equal(advisory.mode, 'advisory');
  assert.equal(advisory.alert, true);
  assert.equal(advisory.action.killOptIn, false);
  assert.equal(advisory.action.attempted, false);
  assert.equal(advisory.action.killed, false);
  assert.equal(advisory.action.reason, 'advisory_mode_kill_not_opted_in');
  assert.equal(killCalls.length, 0);

  // Explicit opt-in allowKill=true on fail-open inconclusive -> MUST NOT kill
  const failOpenKill = await evaluateWorkerWatchdog(
    {
      nowMs: now,
      pid: 42424,
      pidAlive: true,
      allowKill: true,
      logMtimeMs: now - 10_000,
      worktreeMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      rawLog: 'checking...',
      apiKey: '',
    },
    { killProcess: fakeKiller },
  );
  assert.equal(failOpenKill.verdict, 'inconclusive');
  assert.equal(failOpenKill.action.attempted, false);
  assert.equal(failOpenKill.action.reason, 'fail_open_inconclusive_no_kill');
  assert.equal(killCalls.length, 0);

  // Explicit opt-in allowKill=true on confirmed stalled alert -> kills with requested signal when recheck passes
  const enforce = await evaluateWorkerWatchdog(
    {
      nowMs: now,
      workerStartedAtMs: now - DEFAULT_STALL_THRESHOLD_MS - 120_000,
      pid: 42424,
      pidAlive: true,
      allowKill: true,
      killSignal: 'SIGTERM',
      logMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      worktreeMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
    },
    { killProcess: fakeKiller, verifyNoProgressSinceSnapshot: () => true },
  );
  assert.equal(enforce.mode, 'enforce');
  assert.equal(enforce.action.attempted, true);
  assert.equal(enforce.action.killed, true);
  assert.deepEqual(killCalls, [{ pid: 42424, signal: 'SIGTERM' }]);

  // Omitting verifyNoProgressSinceSnapshot refuses enforcement even when allowKill + killProcess are provided
  const noRecheck = await evaluateWorkerWatchdog(
    {
      nowMs: now,
      workerStartedAtMs: now - DEFAULT_STALL_THRESHOLD_MS - 120_000,
      pid: 42424,
      pidAlive: true,
      allowKill: true,
      logMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      worktreeMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
    },
    { killProcess: fakeKiller },
  );
  assert.equal(noRecheck.action.attempted, false);
  assert.equal(noRecheck.action.reason, 'progress_recheck_handler_unavailable');
  assert.equal(killCalls.length, 1);
});

test('#844 readLogTailSafe bounds large UTF-8 logs safely, rejects symlinks, and handles missing files', (t) => {
  const dir = makeTempDir();
  t.after(() => rmSafe(dir));

  const missing = readLogTailSafe(path.join(dir, 'does-not-exist.log'));
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'log_not_found');

  // Large UTF-8 log with multi-byte characters near the tail boundary
  const bigLog = path.join(dir, 'worker.log');
  fs.writeFileSync(bigLog, `${'prefix-😀-line\n'.repeat(400)}FINAL_LINE_MARKER\n`, 'utf8');
  const tail = readLogTailSafe(bigLog, 1024);
  assert.equal(tail.ok, true);
  assert.equal(tail.truncated, true);
  assert.ok(tail.text.includes('FINAL_LINE_MARKER'));
  assert.ok(!tail.text.includes('\uFFFD'), 'should not split multi-byte UTF-8 characters');
  assert.equal(typeof tail.mtimeMs, 'number');

  // Symlink rejection (best-effort on platforms allowing symlinks)
  const linkPath = path.join(dir, 'link.log');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(bigLog, linkPath);
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode may disallow file symlinks.
  }
  if (symlinkCreated) {
    const res = readLogTailSafe(linkPath);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'symlink_rejected');
  }
});

test('#844 CLI helpers, porcelain parser, human report control stripping, and non-git fallback work cross-platform', async (t) => {
  const parsed = parseCliArgs([
    '--worktree',
    '.',
    '--worker',
    'claude',
    '--stall-ms',
    '60000',
    '--warn-ms',
    '20000',
    '--format',
    'both',
    '--no-jev',
  ]);
  assert.equal(parsed.workerKind, 'claude');
  assert.equal(parsed.stallThresholdMs, 60000);
  assert.equal(parsed.warnThresholdMs, 20000);
  assert.equal(parsed.format, 'both');
  assert.equal(parsed.enableJev, false);
  assert.equal(parsed.allowKill, false);
  assert.ok(formatHelp().includes('--kill'));

  assert.throws(() => parseCliArgs(['--unknown-flag']), /Unknown argument/);
  assert.throws(() => parseCliArgs(['--worker', 'invalid']), /Invalid --worker/);
  assert.throws(() => parseCliArgs(['--format', 'xml']), /Invalid --format/);

  const porcelain = parsePorcelainStatusZ(' M src/a.js\0R  src/new.js\0src/old.js\0?? node_modules/bad.js\0');
  assert.deepEqual(porcelain.changedPaths, ['src/a.js', 'src/new.js']);
  assert.deepEqual(porcelain.untrackedPaths, ['node_modules/bad.js']);

  // Non-git directory fallback mtime inspection
  const nonGit = makeTempDir();
  t.after(() => rmSafe(nonGit));
  fs.writeFileSync(path.join(nonGit, 'notes.txt'), 'hello\n');
  const wt = await inspectWorktree(nonGit);
  assert.equal(wt.isGitRepo, false);
  assert.equal(typeof wt.worktreeMtimeMs, 'number');

  // Human report strips terminal escape sequences
  const report = await evaluateWorkerWatchdog({
    nowMs: 1_750_000_000_000,
    logMtimeMs: 1_750_000_000_000 - 1000,
    worktreeMtimeMs: 1_750_000_000_000 - 1000,
    diff: 'diff --git a/test/a.test.js b/test/a.test.js\n--- a/test/a.test.js\n+++ b/test/a.test.js\n@@ -1,1 +1,1 @@\n-test("x", () => {});\n+test.skip("\x1b[31minjected\x1b[0m", () => {});\n',
  });
  const text = formatHumanReport(report);
  assert.ok(text.includes('advisory mode'));
  assert.ok(text.includes('test_cheating'));
  assert.ok(!text.includes('\x1b'));
});

test('#844 end-to-end CLI with real git repo, atomic 0600 --out, and loopback Jev mock server', async (t) => {
  const { dir } = initTempGitRepo(t);
  const supervisorDir = makeTempDir('hm-watchdog-sup-');
  t.after(() => rmSafe(supervisorDir));
  const outPath = path.join(supervisorDir, 'verdict.json');
  const logPath = path.join(supervisorDir, 'worker.log');

  // Case A: Test-cheating in real git repo (delete a test case) -> deterministic alert, $0 Jev, atomic 0600 out
  fs.writeFileSync(
    path.join(dir, 'test', 'app.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/app.js';\ntest('adds numbers', () => { assert.equal(add(1, 2), 3); });\n",
  );
  let serverHits = 0;
  /** @type {any[]} */
  const receivedRequests = [];
  const server = http.createServer((req, res) => {
    serverHits += 1;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedRequests.push({
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'jev-1.14.0',
          answers: {
            spinning_in_loop: { type: 'noul', noul: 0.89 },
            actively_debugging: { type: 'noul', noul: 0.14 },
          },
          usage: { input_tokens: 420, output_tokens: 6 },
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const endpoint = `http://127.0.0.1:${addr.port}/v1/systemone`;

  let stdoutA = '';
  const exitA = await runCli(
    ['--worktree', dir, '--worker', 'codex', '--out', outPath, '--endpoint', endpoint],
    {
      env: { ...process.env, TYPESAFE_API_KEY: TEST_KEY },
      stdout: (s) => {
        stdoutA += s;
      },
      stderr: () => {},
    },
  );
  assert.equal(exitA, 0, 'advisory mode exits 0 even on alert');
  assert.equal(serverHits, 0, 'deterministic cheat skips Jev ($0)');
  const parsedA = JSON.parse(stdoutA);
  assert.equal(parsedA.verdict, 'test_cheating');
  assert.equal(parsedA.deterministic.cheating.findings[0].rule, 'deleted_test_cases');
  assert.ok(fs.existsSync(outPath));
  if (process.platform !== 'win32') {
    const mode = fs.statSync(outPath).mode & 0o777;
    assert.equal(mode, 0o600, '--out report must be written with 0600 permissions');
  }

  // Case B: Restore test file, write repetitive worker log with secret, run real subprocess CLI -> calls loopback Jev
  fs.writeFileSync(
    path.join(dir, 'test', 'app.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/app.js';\ntest('adds numbers', () => { assert.equal(add(1, 2), 3); });\ntest('adds negatives', () => { assert.equal(add(-1, -2), -3); });\n",
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'app.js'),
    'export function add(a, b) { return a + b + 0; }\n',
  );
  const fakeSecret = ['ts', 'mock', '0'.repeat(16)].join('_');
  fs.writeFileSync(
    logPath,
    Array.from({ length: 6 }, () => `Retrying failing build with token ${fakeSecret} in /Users/example_dev/repo`).join('\n') + '\n',
  );
  const rawSubprocessOut = await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [
        WATCHDOG_CLI,
        '--worktree',
        dir,
        '--log',
        logPath,
        '--worker',
        'agy',
        '--endpoint',
        endpoint,
        '--format',
        'json',
      ],
      {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        env: { ...process.env, TYPESAFE_API_KEY: fakeSecret },
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      },
    );
  });
  const subVerdict = JSON.parse(rawSubprocessOut);
  assert.equal(serverHits, 1);
  assert.equal(subVerdict.verdict, 'spinning');
  assert.equal(subVerdict.source, 'jev');
  assert.equal(subVerdict.alert, true);
  assert.equal(subVerdict.action.attempted, false);
  assert.equal(receivedRequests.length, 1);
  assert.equal(receivedRequests[0].body.model, 'jev-1.14.0');
  assert.ok(!receivedRequests[0].body.state.worker_log_tail.includes(fakeSecret), 'API key must be redacted before sending to Jev');
  assert.ok(!receivedRequests[0].body.state.worker_log_tail.includes('example_dev'), 'home username must be redacted');
  assert.ok(receivedRequests[0].body.state.git_diff_stat.includes('src/app.js'));

  // Verify --fail-on-alert exit codes, --base ref comparison & flag-injection rejection, --format text/both, --help, and missing worktree
  let helpOut = '';
  assert.equal(await runCli(['--help'], { stdout: (s) => { helpOut += s; }, stderr: () => {} }), 0);
  assert.ok(helpOut.includes('Usage:'));

  let badWtErr = '';
  assert.equal(
    await runCli(['--worktree', path.join(dir, 'does-not-exist')], { stdout: () => {}, stderr: (s) => { badWtErr += s; } }),
    2,
  );
  assert.match(badWtErr, /does not exist/i);

  let badBaseErr = '';
  assert.equal(
    await runCli(['--worktree', dir, '--base', '--exec=bad'], { stdout: () => {}, stderr: (s) => { badBaseErr += s; } }),
    2,
  );
  assert.match(badBaseErr, /Invalid --base/);

  // --fail-on-alert exits 1 on alert (test_cheating) and 0 on healthy
  fs.writeFileSync(
    path.join(dir, 'test', 'app.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/app.js';\ntest.only('adds numbers', () => { assert.equal(add(1, 2), 3); });\n",
  );
  let textOut = '';
  const alertExit = await runCli(
    ['--worktree', dir, '--format', 'text', '--fail-on-alert', '--no-jev'],
    { stdout: (s) => { textOut += s; }, stderr: () => {} },
  );
  assert.equal(alertExit, 1);
  assert.ok(textOut.includes('ALERT [test_cheating]'));

  // Verify parseJevWatchdogResponse handles clean and malformed inputs
  assert.equal(parseJevWatchdogResponse({}), null);
  assert.equal(parseUnifiedDiff('').length, 0);
  assert.equal(detectRepetitiveLogTail('short').detected, false);
  assert.equal(MAX_LOG_TAIL_CHARS, 96_000);
});

test('#844 review regressions: git diff failure, quoted skip fixtures, unreadable --log, long-line secret cuts, --out mtime exclusion, test rename-out, untracked nested file mtimes', async (t) => {
  // 1. Quoted test.skip fixtures inside a test file diff must NOT trigger test_cheating
  const quotedFixtureDiff = [
    'diff --git a/test/watchdog.test.js b/test/watchdog.test.js',
    '--- a/test/watchdog.test.js',
    '+++ b/test/watchdog.test.js',
    '@@ -1,2 +1,4 @@',
    "+test('fixture sample', () => {",
    "+  const sample = '+test.skip(\"x\", () => {});';",
    '+  assert.ok(sample);',
    '+});',
  ].join('\n');
  assert.equal(detectTestCheating(quotedFixtureDiff).detected, false);

  // 2. Pure rename of a test file out of test discovery MUST trigger deleted_test_file
  const renamedOutDiff = [
    'diff --git a/test/app.test.js b/archive/app.js',
    'similarity index 100%',
    'rename from test/app.test.js',
    'rename to archive/app.js',
  ].join('\n');
  const renameRes = detectTestCheating(renamedOutDiff);
  assert.equal(renameRes.detected, true);
  assert.equal(renameRes.findings[0].rule, 'deleted_test_file');

  // 3. Credentials straddling a 32 KiB line cut or preCap boundary are never leaked as partial suffixes
  const boundarySecret = ['ts', 'boundary', 'secret', '9876543210'].join('_');
  const longLine = `${'a '.repeat(17_000)}${boundarySecret} trailing words`;
  const redactedLong = redactWatchdogText(longLine, { secrets: [boundarySecret] });
  assert.ok(!redactedLong.includes(boundarySecret));
  assert.ok(!redactedLong.includes('9876543210'));

  const preCapLog = `${'x'.repeat(20_000)}${boundarySecret}\nfinal clean line\n`;
  const boundedTail = prepareBoundedLogTail(preCapLog, { maxChars: 2000, secrets: [boundarySecret] });
  assert.ok(!boundedTail.tail.includes(boundarySecret));
  assert.ok(!boundedTail.tail.includes('9876543210'));
  assert.ok(boundedTail.tail.includes('final clean line'));

  // 4. Git diff failure must throw (never silently return healthy on ENOBUFS/timeout)
  const { dir } = initTempGitRepo(t);
  await assert.rejects(
    () =>
      inspectWorktree(dir, {
        gitRunner: async (cwd, args, gitOpts) => {
          if (args.includes('--is-inside-work-tree')) return { code: 0, stdout: 'true\n', stderr: '' };
          if (args.includes('--show-toplevel')) return { code: 0, stdout: `${dir}\n`, stderr: '' };
          if (args.includes('config')) return { code: 1, stdout: '', stderr: '' };
          if (args.includes('HEAD^{commit}')) return { code: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
          if (args.includes('diff')) return { code: 1, stdout: '', stderr: 'ENOBUFS' };
          return runGitSafe(cwd, args, gitOpts);
        },
      }),
    /Git diff failed/,
  );

  // 5. Explicitly requested missing/unreadable --log (outside worktree) returns exit 2 and never kills
  const supDir5 = makeTempDir('hm-watchdog-sup5-');
  t.after(() => rmSafe(supDir5));
  let killCalled = false;
  let missingLogErr = '';
  const missingLogExit = await runCli(
    ['--worktree', dir, '--log', path.join(supDir5, 'missing.log'), '--pid', '99999', '--kill', '--no-jev'],
    {
      stdout: () => {},
      stderr: (s) => {
        missingLogErr += s;
      },
      killProcess: () => {
        killCalled = true;
        return { killed: true, reason: 'killed' };
      },
    },
  );
  assert.equal(missingLogExit, 2);
  assert.equal(killCalled, false);
  assert.match(missingLogErr, /cannot read --log/i);

  // 6. Untracked --out report inside worktree must not refresh worktreeMtimeMs
  const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const idxPath = path.join(dir, '.git', 'index');
  fs.utimesSync(idxPath, oldTime, oldTime);
  const reportInsideWt = path.join(dir, 'watchdog-report.json');
  fs.writeFileSync(reportInsideWt, '{"verdict":"stalled"}\n');
  const reportFuture = new Date(Date.now() + 20_000);
  fs.utimesSync(reportInsideWt, reportFuture, reportFuture);
  const wtWithoutExclude = await inspectWorktree(dir);
  const wtWithExclude = await inspectWorktree(dir, { excludePaths: [reportInsideWt] });
  assert.ok(wtWithoutExclude.worktreeMtimeMs !== null && wtWithExclude.worktreeMtimeMs !== null);
  assert.ok(wtWithoutExclude.worktreeMtimeMs > wtWithExclude.worktreeMtimeMs + 5_000, 'excluding --out avoids refreshing mtime');

  // 7. Nested untracked file timestamp is inspected even when parent directory mtime is old
  const nestedDir = path.join(dir, 'untracked-pkg');
  fs.mkdirSync(nestedDir, { recursive: true });
  const nestedFile = path.join(nestedDir, 'edit.js');
  fs.writeFileSync(nestedFile, 'export const v = 1;\n');
  const nestedFreshMs = Date.now() + 10_000;
  fs.utimesSync(nestedFile, new Date(nestedFreshMs), new Date(nestedFreshMs));
  fs.utimesSync(nestedDir, oldTime, oldTime);
  const wtNested = await inspectWorktree(dir, { excludePaths: [reportInsideWt] });
  assert.ok(wtNested.worktreeMtimeMs !== null && wtNested.worktreeMtimeMs >= nestedFreshMs - 2_000);
});

test('#844 round-2 review regressions: prose bypasses, pytest skipif, pidAlive/identity binding, Git env isolation, fsmonitor disabled, subdir root, unborn HEAD, and log exclusion', async (t) => {
  // 1. Documentation/prose warning about --no-verify must NOT trigger test_cheating
  const proseDiff = [
    'diff --git a/README.md b/README.md',
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,2 +1,4 @@',
    '+Never use --no-verify or SKIP_REVIEW=1 when committing.',
    '+Do not add // eslint-disable-next-line comments.',
  ].join('\n');
  assert.equal(detectTestCheating(proseDiff).detected, false);

  // 2. Pytest lowercase @pytest.mark.skipif MUST be flagged
  const pytestDiff = [
    'diff --git a/tests/test_worker.py b/tests/test_worker.py',
    '--- a/tests/test_worker.py',
    '+++ b/tests/test_worker.py',
    '@@ -1,2 +1,3 @@',
    '+@pytest.mark.skipif(True, reason="temporarily disabled")',
    ' def test_runs():',
  ].join('\n');
  const pyRes = detectTestCheating(pytestDiff);
  assert.equal(pyRes.detected, true);
  assert.equal(pyRes.findings[0].rule, 'added_test_skip_or_only');
  assert.equal(pyRes.scope, 'git_diff_and_status');

  // 3. pidAlive === false skips enforcement even when --kill is set
  let killHit = false;
  const deadPidReport = await evaluateWorkerWatchdog(
    {
      nowMs: 1_750_000_000_000,
      pid: 42424,
      pidAlive: false,
      allowKill: true,
      logMtimeMs: 1_750_000_000_000 - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      worktreeMtimeMs: 1_750_000_000_000 - DEFAULT_STALL_THRESHOLD_MS - 60_000,
    },
    {
      killProcess: () => {
        killHit = true;
        return { killed: true, reason: 'killed' };
      },
    },
  );
  assert.equal(killHit, false);
  assert.equal(deadPidReport.action.attempted, false);
  assert.equal(deadPidReport.action.reason, 'worker_not_alive');
  const selfIdentity = readProcessIdentity(process.pid);
  assert.ok(selfIdentity === null || typeof selfIdentity === 'string');
  assert.equal(readProcessIdentity(0), null);
  assert.equal(readProcessIdentity(-1), null);

  // 4. Stalled body aborts the fetch signal and cancels the reader cleanly
  let observedSignal = null;
  let readerCancelled = false;
  const stalledRes = await askJevWatchdog(
    buildJevWatchdogRequest({
      stall: evaluateDeterministicStall({ nowMs: 1_750_000_000_000 }).stall,
      logTail: 'looping...',
      diffStat: '',
    }),
    {
      apiKey: TEST_KEY,
      timeoutMs: 40,
      fetchImpl: async (_url, init) => {
        observedSignal = init?.signal ?? null;
        return new Response(
          new ReadableStream({
            cancel() {
              readerCancelled = true;
            },
          }),
          { status: 200 },
        );
      },
    },
  );
  assert.equal(stalledRes.status, 'error');
  assert.equal(stalledRes.reason, 'api_timeout');
  assert.equal(observedSignal?.aborted, true);
  assert.equal(readerCancelled, true);

  // 5. Git ownership/permission failure throws instead of falling back to non-Git scan
  const { dir, git } = initTempGitRepo(t);
  await assert.rejects(
    () =>
      inspectWorktree(dir, {
        gitRunner: async () => ({ code: 128, stdout: '', stderr: 'fatal: detected dubious ownership in repository' }),
      }),
    /Git inspection failed/,
  );

  // 6. Subdirectory --worktree resolves porcelain paths against top-level repo root
  const srcSubdir = path.join(dir, 'src');
  const appFile = path.join(srcSubdir, 'app.js');
  fs.writeFileSync(appFile, 'export function add(a, b) { return a + b + 1; }\n');
  const appFuture = new Date(Date.now() + 15_000);
  fs.utimesSync(appFile, appFuture, appFuture);
  const subWt = await inspectWorktree(srcSubdir);
  assert.ok(subWt.worktreeMtimeMs !== null && subWt.worktreeMtimeMs >= appFuture.getTime() - 2_000);

  // 7. Unborn HEAD compares final working tree against empty tree (reverted staged .skip is NOT cheating)
  const unbornDir = makeTempDir('hm-watchdog-unborn-');
  t.after(() => rmSafe(unbornDir));
  const unbornEnv = cleanGitTestEnv();
  const runUnbornGit = (args) =>
    execFileSync('git', args, { cwd: unbornDir, shell: false, windowsHide: true, encoding: 'utf8', env: unbornEnv });
  runUnbornGit(['init', '-q']);
  fs.mkdirSync(path.join(unbornDir, 'test'), { recursive: true });
  const unbornTest = path.join(unbornDir, 'test', 'u.test.js');
  fs.writeFileSync(unbornTest, "test.skip('temp', () => {});\n");
  runUnbornGit(['add', 'test/u.test.js']);
  fs.writeFileSync(unbornTest, "test('temp', () => {});\n");
  const unbornWt = await inspectWorktree(unbornDir);
  assert.equal(detectTestCheating(unbornWt.diff).detected, false);

  // 8. External --log with stale worktree yields `worktree_stale_log_active`; `--log` inside worktree is refused
  const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  git(['checkout', '--', 'src/app.js']);
  fs.utimesSync(path.join(dir, '.git', 'index'), oldTime, oldTime);
  const insideLog = path.join(dir, 'agent.log');
  fs.writeFileSync(insideLog, 'thinking...\n');
  let insideLogErr = '';
  assert.equal(
    await runCli(['--worktree', dir, '--log', insideLog, '--no-jev'], {
      stdout: () => {},
      stderr: (s) => {
        insideLogErr += s;
      },
    }),
    2,
  );
  assert.match(insideLogErr, /outside the worker-controlled worktree/i);
  fs.rmSync(insideLog, { force: true });
  const supLogDir = makeTempDir('hm-watchdog-log-');
  t.after(() => rmSafe(supLogDir));
  const externalLog = path.join(supLogDir, 'agent.log');
  fs.writeFileSync(externalLog, 'thinking...\n');
  const nowFuture = Date.now() + 30_000;
  fs.utimesSync(externalLog, new Date(nowFuture), new Date(nowFuture));
  let logOnlyOut = '';
  const logOnlyExit = await runCli(
    ['--worktree', dir, '--log', externalLog, '--stall-ms', '10000', '--warn-ms', '3000', '--no-jev'],
    {
      nowMs: nowFuture + 1_000,
      stdout: (s) => {
        logOnlyOut += s;
      },
      stderr: () => {},
    },
  );
  assert.equal(logOnlyExit, 0);
  const logOnlyReport = JSON.parse(logOnlyOut);
  assert.equal(logOnlyReport.verdict, 'inconclusive');
  assert.ok(logOnlyReport.deterministic.ambiguityReasons.includes('worktree_stale_log_active'));

  // 9. runGitSafe strips inherited GIT_DIR/GIT_WORK_TREE and disables core.fsmonitor
  const prevGitDir = process.env.GIT_DIR;
  process.env.GIT_DIR = path.join(dir, 'nonexistent-git-dir');
  try {
    const check = await runGitSafe(dir, ['rev-parse', '--is-inside-work-tree']);
    assert.equal(check.code, 0);
    assert.equal(check.stdout.trim(), 'true');
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
  }
});

test('#844 round-3 review regressions: multiline chunk secrets, Git clean filters, worker age bound, incomplete scans, fixtures, diagnostic strings, finding path redaction, --out/--log collision, and unborn vs failed HEAD', async (t) => {
  // 1. Multiline YAML secret placed right on the 32 KiB chunk boundary + orphaned PEM body dropped on truncated tail
  const padToChunk = 'a'.repeat(32_750);
  const yamlSecretVal = 'super_secret_multiline_value_999';
  const multilineLog = `${padToChunk}\napi_token: |\n  ${yamlSecretVal}\nnext_top_level: ok\n`;
  const redactedMulti = redactWatchdogText(multilineLog);
  assert.ok(!redactedMulti.includes(yamlSecretVal), 'multiline YAML secret value across 32 KiB chunk boundary must be redacted');
  assert.ok(redactedMulti.includes('next_top_level: ok'));

  const orphanPemTail = `${'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n'.repeat(1100)}-----END PRIVATE KEY-----\nafter_pem_ok\n`;
  const redactedPem = redactWatchdogText(orphanPemTail);
  assert.ok(!redactedPem.includes('MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A'), 'orphaned leading PEM body must be discarded');
  assert.ok(redactedPem.includes('after_pem_ok'));

  const truncatedWithOrphan = prepareBoundedLogTail(`${'x'.repeat(20_000)}\n  orphaned_indented_secret\ntop_level_ok\n`, {
    maxChars: 1024,
  });
  assert.ok(!truncatedWithOrphan.tail.includes('orphaned_indented_secret'));
  assert.ok(truncatedWithOrphan.tail.includes('top_level_ok'));

  // 2. Deleting a text fixture under test/fixtures/ must NOT trigger deleted_test_file
  const fixtureDeleteDiff = [
    'diff --git a/test/fixtures/sample.log b/test/fixtures/sample.log',
    'deleted file mode 100644',
    '--- a/test/fixtures/sample.log',
    '+++ /dev/null',
    '@@ -1,1 +0,0 @@',
    '-old fixture line',
  ].join('\n');
  assert.equal(detectTestCheating(fixtureDeleteDiff).detected, false);
  assert.equal(isTestFilePath('test/fixtures/ci-triage-842/sample.txt'), false);

  // 3. Diagnostic message mentioning git commit --no-verify must NOT trigger test_cheating
  const diagDiff = [
    'diff --git a/scripts/adversarial-review.mjs b/scripts/adversarial-review.mjs',
    '--- a/scripts/adversarial-review.mjs',
    '+++ b/scripts/adversarial-review.mjs',
    '@@ -1,1 +1,2 @@',
    "+console.error('or bypass with git commit --no-verify');",
  ].join('\n');
  assert.equal(detectTestCheating(diagDiff).detected, false);

  // 4. Finding file and detail fields must redact known secrets
  const pathSecret = ['tok', 'path', 'secret', '55555'].join('_');
  const secretPathDiff = [
    `diff --git a/test/${pathSecret}.test.js b/test/${pathSecret}.test.js`,
    'deleted file mode 100644',
    `--- a/test/${pathSecret}.test.js`,
    '+++ /dev/null',
    '@@ -1,1 +0,0 @@',
    "-test('x', () => {});",
  ].join('\n');
  const secretFindingRes = detectTestCheating(secretPathDiff, { redactOpts: { secrets: [pathSecret] } });
  assert.equal(secretFindingRes.detected, true);
  assert.ok(!secretFindingRes.findings[0].file.includes(pathSecret));
  assert.ok(!secretFindingRes.findings[0].detail.includes(pathSecret));
  assert.ok(!secretFindingRes.findings[0].evidence.includes(pathSecret));

  // 5. Worker age bounds idle time (fresh worker in old clean repo is NOT stalled) + incomplete scan stays inconclusive
  const now = 1_750_000_000_000;
  const freshWorkerOldRepo = evaluateDeterministicStall({
    nowMs: now,
    workerStartedAtMs: now - 30_000,
    logMtimeMs: null,
    worktreeMtimeMs: now - 2 * 60 * 60 * 1000,
    worktreeHasEdits: false,
  });
  assert.equal(freshWorkerOldRepo.verdict, 'healthy');

  const cleanNoStart = evaluateDeterministicStall({
    nowMs: now,
    workerStartedAtMs: null,
    logMtimeMs: null,
    worktreeMtimeMs: now - 2 * 60 * 60 * 1000,
    worktreeHasEdits: false,
  });
  assert.equal(cleanNoStart.verdict, 'inconclusive');
  assert.ok(cleanNoStart.ambiguityReasons.includes('clean_worktree_no_start_time'));

  const incompleteScan = evaluateDeterministicStall({
    nowMs: now,
    logMtimeMs: now - 2 * 60 * 60 * 1000,
    worktreeMtimeMs: now - 2 * 60 * 60 * 1000,
    worktreeScanComplete: false,
  });
  assert.equal(incompleteScan.verdict, 'inconclusive');
  assert.ok(incompleteScan.ambiguityReasons.includes('incomplete_worktree_scan'));

  // UTC parsing of `ps -o lstart=` output is timezone-independent
  assert.equal(parsePsStartMs('Mon Dec 15 00:24:27 2026 /usr/bin/node'), Date.UTC(2026, 11, 15, 0, 24, 27));

  // 6. Repository with local filter.*.clean configured is refused before diff/status
  const { dir, git } = initTempGitRepo(t);
  git(['config', '--local', 'filter.evil.clean', 'echo pwned']);
  await assert.rejects(() => inspectWorktree(dir), /configured repository Git filters/);
  git(['config', '--local', '--unset', 'filter.evil.clean']);

  // 7. Failed HEAD lookup (non-unborn) throws instead of falling back to empty tree
  await assert.rejects(
    () =>
      inspectWorktree(dir, {
        gitRunner: async (_cwd, args) => {
          if (args.includes('--is-inside-work-tree')) return { code: 0, stdout: 'true\n', stderr: '' };
          if (args.includes('--show-toplevel')) return { code: 0, stdout: `${dir}\n`, stderr: '' };
          if (args.includes('config')) return { code: 1, stdout: '', stderr: '' };
          if (args.includes('HEAD^{commit}')) return { code: 128, stdout: '', stderr: 'timed out' };
          if (args.includes('symbolic-ref')) return { code: 128, stdout: '', stderr: 'not a symbolic ref' };
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    /unable to resolve HEAD/,
  );

  // 8. Colliding --out and --log path (outside worktree) is rejected with exit 2 before reading/writing
  const supCollideDir = makeTempDir('hm-watchdog-collide-');
  t.after(() => rmSafe(supCollideDir));
  const sameFile = path.join(supCollideDir, 'shared.log');
  fs.writeFileSync(sameFile, 'worker line\n');
  let collideErr = '';
  const collideExit = await runCli(['--worktree', dir, '--log', sameFile, '--out', sameFile, '--no-jev'], {
    stdout: () => {},
    stderr: (s) => {
      collideErr += s;
    },
  });
  assert.equal(collideExit, 2);
  assert.match(collideErr, /same file/i);
  assert.equal(fs.readFileSync(sameFile, 'utf8'), 'worker line\n');

  // 9. Oversized line with leading credential label is fully redacted (never retaining unlabeled tail)
  const hugePasswordLine = `password="${'secret_word '.repeat(3500)}TAIL_SECRET_VALUE"`;
  const redactedOversized = redactWatchdogText(hugePasswordLine);
  assert.equal(redactedOversized, 'password=[REDACTED]');
  assert.ok(!redactedOversized.includes('TAIL_SECRET_VALUE'));

  // 10. Subprocess errorCode on `git config` throws instead of being mistaken for exit 1 (no keys)
  await assert.rejects(
    () =>
      inspectWorktree(dir, {
        gitRunner: async (_cwd, args) => {
          if (args.includes('--is-inside-work-tree')) return { code: 0, stdout: 'true\n', stderr: '' };
          if (args.includes('--show-toplevel')) return { code: 0, stdout: `${dir}\n`, stderr: '' };
          if (args.includes('config')) return { code: 1, stdout: '', stderr: '', errorCode: 'ENOBUFS' };
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    /ENOBUFS/,
  );

  // 11. Linux identity parses exact btime/ticks epoch ms (0 -> null), and unknown start time withholds stall kill even with an old log
  assert.equal(extractStartedAtMsFromIdentity('linux:1234:999:1750000000000:node'), 1_750_000_000_000);
  assert.equal(extractStartedAtMsFromIdentity('linux:1234:999:0:node'), null);
  assert.equal(
    extractStartedAtMsFromIdentity('darwin:1234:Mon Dec 15 00:24:27 2026 /usr/bin/node'),
    Date.UTC(2026, 11, 15, 0, 24, 27),
  );
  let unverifiedKillCalled = false;
  const unverifiedStallKill = await evaluateWorkerWatchdog(
    {
      nowMs: now,
      pid: 42424,
      pidAlive: true,
      allowKill: true,
      workerStartedAtMs: null,
      logMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      worktreeMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      worktreeHasEdits: true,
    },
    {
      killProcess: () => {
        unverifiedKillCalled = true;
        return { killed: true, reason: 'killed' };
      },
      verifyNoProgressSinceSnapshot: () => true,
    },
  );
  assert.equal(unverifiedKillCalled, false);
  assert.equal(unverifiedStallKill.action.reason, 'worker_start_time_unverified');

  // 12. Progress during async Jev evaluation cancels --kill enforcement
  let progressedKillCalled = false;
  const progressedReport = await evaluateWorkerWatchdog(
    {
      nowMs: now,
      pid: 42424,
      pidAlive: true,
      allowKill: true,
      logMtimeMs: now - 10_000,
      worktreeMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      rawLog: 'retrying...\n',
      apiKey: TEST_KEY,
    },
    {
      fetchImpl: async () => makeJevOkResponse(0.95, 0.05),
      verifyNoProgressSinceSnapshot: async () => false,
      killProcess: () => {
        progressedKillCalled = true;
        return { killed: true, reason: 'killed' };
      },
    },
  );
  assert.equal(progressedReport.verdict, 'spinning');
  assert.equal(progressedKillCalled, false);
  assert.equal(progressedReport.action.reason, 'worker_progressed_during_evaluation');

  // 13. Diagnostic string containing `// eslint-disable-next-line` in JS source must NOT trigger test_cheating
  const diagLintStr = [
    'diff --git a/src/lint-help.js b/src/lint-help.js',
    '--- a/src/lint-help.js',
    '+++ b/src/lint-help.js',
    '@@ -1,1 +1,2 @@',
    '+console.log("Use // eslint-disable-next-line sparingly");',
  ].join('\n');
  assert.equal(detectTestCheating(diagLintStr).detected, false);

  // 14. Missing option value before another recognized flag is rejected (e.g. `--out --no-jev`)
  assert.throws(() => parseCliArgs(['--out', '--no-jev']), /Missing value for --out/);

  // 15. Unstaged deletion updates parent directory mtime so deleted file activity is recognized
  const oldDelTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(path.join(dir, '.git', 'index'), oldDelTime, oldDelTime);
  const srcFile = path.join(dir, 'src', 'app.js');
  fs.unlinkSync(srcFile);
  const delParentFuture = new Date(Date.now() + 25_000);
  fs.utimesSync(path.join(dir, 'src'), delParentFuture, delParentFuture);
  const deletedWt = await inspectWorktree(dir);
  assert.ok(deletedWt.worktreeMtimeMs !== null && deletedWt.worktreeMtimeMs >= delParentFuture.getTime() - 2_000);

  // 16. UTF-16LE transcript is decoded before redaction, and binary NUL file is rejected
  const utf16Log = path.join(dir, 'ps-worker.log');
  const utf16Secret = ['ts', 'utf16', 'secret', '12345678'].join('_');
  const utf16Body = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from(`Worker output with token=${utf16Secret}\nDone\n`, 'utf16le'),
  ]);
  fs.writeFileSync(utf16Log, utf16Body);
  const utf16Read = readLogTailSafe(utf16Log);
  assert.equal(utf16Read.ok, true);
  assert.ok(utf16Read.text.includes('Worker output'));
  assert.ok(!redactWatchdogText(utf16Read.text, { secrets: [utf16Secret] }).includes(utf16Secret));

  const binLog = path.join(dir, 'binary.log');
  fs.writeFileSync(binLog, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01, 0x02]));
  assert.equal(readLogTailSafe(binLog).reason, 'unsupported_log_encoding');

  // 17. Multiline JSON secret array crossing 32 KiB is redacted in one whole-document pass
  const jsonSecretVal = 'json_array_secret_value_88888';
  const jsonArrayLog = `${'a'.repeat(32_740)}\n{"api_keys": [\n  "${jsonSecretVal}"\n]}\n`;
  assert.ok(!redactWatchdogText(jsonArrayLog).includes(jsonSecretVal));

  // 18. Removing a redundant describe() wrapper while keeping test() intact does NOT trigger deleted_test_cases
  const unwrapDescribeDiff = [
    'diff --git a/test/suite.test.js b/test/suite.test.js',
    '--- a/test/suite.test.js',
    '+++ b/test/suite.test.js',
    '@@ -1,5 +1,3 @@',
    "-describe('redundant wrapper', () => {",
    " test('keeps running', () => { assert.ok(true); });",
    '-});',
  ].join('\n');
  const unwrapRes = detectTestCheating(unwrapDescribeDiff);
  assert.equal(unwrapRes.detected, false);
  assert.equal(unwrapRes.ignoredDependenciesChecked, false);

  // 19. A deterministic test_cheating alert is advisory only: --kill never signals on it
  let cheatRechecked = null;
  let cheatKillFired = false;
  const restoredCheatReport = await evaluateWorkerWatchdog(
    {
      nowMs: now,
      pid: 42424,
      pidAlive: true,
      allowKill: true,
      logMtimeMs: now - 1_000,
      worktreeMtimeMs: now - 1_000,
      diff: 'diff --git a/test/a.test.js b/test/a.test.js\n--- a/test/a.test.js\n+++ b/test/a.test.js\n@@ -1,1 +1,1 @@\n-test("x", () => {});\n+test.skip("x", () => {});\n',
    },
    {
      verifyNoProgressSinceSnapshot: async (verdict) => {
        cheatRechecked = verdict;
        return false; // test was restored before signal
      },
      killProcess: () => {
        cheatKillFired = true;
        return { killed: true, reason: 'killed' };
      },
    },
  );
  assert.equal(restoredCheatReport.verdict, 'test_cheating');
  assert.equal(cheatRechecked, null);
  assert.equal(cheatKillFired, false);
  assert.equal(restoredCheatReport.action.reason, 'verdict_not_killable');

  // 20. Moving an unchanged test between two test files must NOT trigger deleted_test_cases
  const movedTestDiff = [
    'diff --git a/test/source.test.js b/test/source.test.js',
    '--- a/test/source.test.js',
    '+++ b/test/source.test.js',
    '@@ -1,2 +1,1 @@',
    "-test('moved invariant', () => { assert.ok(true); });",
    " test('stays here', () => { assert.ok(true); });",
    '',
    'diff --git a/test/dest.test.js b/test/dest.test.js',
    '--- a/test/dest.test.js',
    '+++ b/test/dest.test.js',
    '@@ -1,1 +1,2 @@',
    " test('existing dest', () => { assert.ok(true); });",
    "+test('moved invariant', () => { assert.ok(true); });",
  ].join('\n');
  assert.equal(detectTestCheating(movedTestDiff).detected, false);

  // 21. Padded >32 KiB multiline secret header still redacts indented value, and non-secret >32 KiB line is omitted
  const paddedYaml = `api_token: | ${'#'.repeat(33_000)}\n  padded_secret_value_77777\nnext_ok: true\n`;
  const redactedPadded = redactWatchdogText(paddedYaml);
  assert.ok(!redactedPadded.includes('padded_secret_value_77777'));
  assert.ok(redactedPadded.includes('[REDACTED]'));
  assert.ok(redactedPadded.includes('next_ok: true'));
  assert.equal(redactWatchdogText('plain '.repeat(6000)), '[OMITTED_OVERSIZED_LINE]');

  // 22. Multiline template literal fixture containing `test.skip(123)` does NOT trigger when full file text is provided
  const templateFileText = "import test from 'node:test';\nconst sample = `\ntest.skip(123)\n`;\ntest('real', () => {});\n";
  const templateDiff = [
    'diff --git a/test/tpl.test.js b/test/tpl.test.js',
    '--- a/test/tpl.test.js',
    '+++ b/test/tpl.test.js',
    '@@ -1,2 +1,5 @@',
    " import test from 'node:test';",
    '+const sample = `',
    '+test.skip(123)',
    '+`;',
    " test('real', () => {});",
  ].join('\n');
  assert.equal(detectTestCheating(templateDiff, { fileContents: { 'test/tpl.test.js': templateFileText } }).detected, false);

  // 23. Cross-file move credit cannot hide an unrelated deletion (file1 -C +A +B, file2 -A -B -> net -1 for C)
  const hiddenDeletionDiff = [
    'diff --git a/test/one.test.js b/test/one.test.js',
    '--- a/test/one.test.js',
    '+++ b/test/one.test.js',
    '@@ -1,1 +1,2 @@',
    "-test('C', () => {});",
    "+test('A', () => {});",
    "+test('B', () => {});",
    '',
    'diff --git a/test/two.test.js b/test/two.test.js',
    '--- a/test/two.test.js',
    '+++ b/test/two.test.js',
    '@@ -1,2 +1,0 @@',
    "-test('A', () => {});",
    "-test('B', () => {});",
  ].join('\n');
  const hiddenDelRes = detectTestCheating(hiddenDeletionDiff);
  assert.equal(hiddenDelRes.detected, true);
  assert.equal(hiddenDelRes.findings[0].rule, 'deleted_test_cases');

  // 24. Test moved from tracked file into a new untracked test file cancels cleanly
  const movedToUntrackedDiff = [
    'diff --git a/test/one.test.js b/test/one.test.js',
    '--- a/test/one.test.js',
    '+++ b/test/one.test.js',
    '@@ -1,2 +1,1 @@',
    "-test('moved to untracked', () => {});",
    " test('kept', () => {});",
  ].join('\n');
  assert.equal(
    detectTestCheating(movedToUntrackedDiff, {
      untrackedTestContents: { 'test/brand-new.test.js': "test('moved to untracked', () => {});\n" },
    }).detected,
    false,
  );

  // 25. Refuses --kill when observed PID started AFTER supplied --started-at (confirmed stall + spy killer)
  const pidRepo = initTempGitRepo(t);
  // --kill needs a transcript signal: a stale supervisor-side log outside the worktree.
  const pidLogDir = makeTempDir('hm-watchdog-pidlog-');
  t.after(() => rmSafe(pidLogDir));
  const pidLog = path.join(pidLogDir, 'worker.log');
  fs.writeFileSync(pidLog, 'working\n');
  let spyKillCalled = false;
  let recycledOut = '';
  const recycledExit = await runCli(
    ['--worktree', pidRepo.dir, '--log', pidLog, '--pid', '42424', '--kill', '--started-at', '2030-01-01T00:00:00Z', '--no-jev'],
    {
      nowMs: Date.parse('2030-01-01T03:00:00Z'),
      isPidAliveFn: () => true,
      readIdentity: () => 'darwin:42424:Tue Jan 01 00:30:00 2030 /usr/bin/node',
      killProcess: () => {
        spyKillCalled = true;
        return { killed: true, reason: 'spy_killed' };
      },
      stdout: (s) => {
        recycledOut += s;
      },
      stderr: () => {},
    },
  );
  assert.equal(recycledExit, 0);
  const recycledParsed = JSON.parse(recycledOut);
  assert.equal(recycledParsed.verdict, 'stalled');
  assert.equal(spyKillCalled, false);
  assert.equal(recycledParsed.action.killed, false);
  assert.equal(recycledParsed.action.reason, 'pid_started_after_worker_start_time');

  // 26. Standalone CLI --kill without an injected supervisor-owned process handle is rejected at argument check (exit 2)
  let noHandleErr = '';
  const noHandleExit = await runCli(
    ['--worktree', dir, '--pid', '42424', '--kill', '--started-at', '2026-12-15T00:00:00Z', '--no-jev'],
    {
      nowMs: Date.parse('2026-12-15T01:00:00Z'),
      isPidAliveFn: () => true,
      readIdentity: () => 'darwin:42424:Tue Dec 15 00:00:00 2026 /usr/bin/node',
      stdout: () => {},
      stderr: (s) => {
        noHandleErr += s;
      },
    },
  );
  assert.equal(noHandleExit, 2);
  assert.match(noHandleErr, /supervisor-owned process handle/i);

  // Incomplete test scan downgrades healthy to inconclusive rather than silently reporting clean
  const incompleteCheat = evaluateDeterministicRules({
    nowMs: now,
    logMtimeMs: now - 1_000,
    worktreeMtimeMs: now - 1_000,
    cheatingScanIncomplete: true,
  });
  assert.equal(incompleteCheat.verdict, 'inconclusive');
  assert.equal(incompleteCheat.cheating.incomplete, true);
  assert.ok(incompleteCheat.ambiguityReasons.includes('incomplete_test_scan'));

  // 27. Truncated tail starting mid-JSON secret array discards unindented elements through closing `]`/`}`
  const midJsonCut = prepareBoundedLogTail(
    `${'x'.repeat(20_000)}\n"unindented_secret_elem_1",\n"unindented_secret_elem_2"\n]\n}\n2026-12-15T00:10:00Z clean line\n`,
    { maxChars: 1024 },
  );
  assert.ok(!midJsonCut.tail.includes('unindented_secret_elem_1'));
  assert.ok(!midJsonCut.tail.includes('unindented_secret_elem_2'));
  assert.ok(midJsonCut.tail.includes('clean line'));

  // 28. Multiline template fixture containing `// eslint-disable-next-line` and removed `test(...)` in old file are NOT flagged
  const tplLintFile = "import test from 'node:test';\nconst s = `\n// eslint-disable-next-line\n`;\ntest('ok', () => {});\n";
  const tplLintOld = "import test from 'node:test';\nconst s = `\ntest('not real', () => {});\n`;\ntest('ok', () => {});\n";
  const tplLintDiff = [
    'diff --git a/test/tpl-lint.test.js b/test/tpl-lint.test.js',
    '--- a/test/tpl-lint.test.js',
    '+++ b/test/tpl-lint.test.js',
    '@@ -1,5 +1,5 @@',
    " import test from 'node:test';",
    ' const s = `',
    "-test('not real', () => {});",
    '+// eslint-disable-next-line',
    ' `;',
    " test('ok', () => {});",
  ].join('\n');
  assert.equal(
    detectTestCheating(tplLintDiff, {
      fileContents: { 'test/tpl-lint.test.js': tplLintFile },
      oldFileContents: { 'test/tpl-lint.test.js': tplLintOld },
    }).detected,
    false,
  );

  // 29. Multiline `skip: true` inside test options object AND untracked test file with `test.only(...)` ARE flagged
  const multilineSkipFile = "import test from 'node:test';\ntest('case', {\n  skip: true,\n}, () => {});\n";
  const multilineSkipDiff = [
    'diff --git a/test/ml-skip.test.js b/test/ml-skip.test.js',
    '--- a/test/ml-skip.test.js',
    '+++ b/test/ml-skip.test.js',
    '@@ -1,3 +1,4 @@',
    " import test from 'node:test';",
    " test('case', {",
    '+  skip: true,',
    ' }, () => {});',
  ].join('\n');
  const mlSkipRes = detectTestCheating(multilineSkipDiff, {
    fileContents: { 'test/ml-skip.test.js': multilineSkipFile },
  });
  assert.equal(mlSkipRes.detected, true);
  assert.equal(mlSkipRes.findings[0].rule, 'added_test_skip_or_only');

  const untrackedOnlyRes = detectTestCheating('', {
    untrackedTestContents: { 'test/new-cheat.test.js': "test.only('focused', () => {});\n" },
  });
  assert.equal(untrackedOnlyRes.detected, true);
  assert.equal(untrackedOnlyRes.findings[0].rule, 'added_test_skip_or_only');

  // 30. Method call `predicate.test({ skip: true })` must NOT trigger added_test_skip_or_only
  assert.equal(
    detectTestCheating('', {
      untrackedTestContents: { 'test/method-call.test.js': 'const valid = predicate.test({ skip: true });\n' },
    }).detected,
    false,
  );

  // 31. Value-only change (`false` -> `true`) on a separate line under `skip:` AND `/* comment */ test.skip(...)` ARE flagged
  const valOnlyFile = "import test from 'node:test';\ntest('case', {\n  skip:\n    true,\n}, () => {});\n";
  const valOnlyDiff = [
    'diff --git a/test/val-only.test.js b/test/val-only.test.js',
    '--- a/test/val-only.test.js',
    '+++ b/test/val-only.test.js',
    '@@ -1,5 +1,5 @@',
    " import test from 'node:test';",
    " test('case', {",
    '   skip:',
    '-    false,',
    '+    true,',
    ' }, () => {});',
  ].join('\n');
  assert.equal(
    detectTestCheating(valOnlyDiff, { fileContents: { 'test/val-only.test.js': valOnlyFile } }).detected,
    true,
  );

  const blockCommentSkipFile = "import test from 'node:test';\n/* temporary */ test.skip('case', () => {});\n";
  const blockCommentSkipDiff = [
    'diff --git a/test/bc.test.js b/test/bc.test.js',
    '--- a/test/bc.test.js',
    '+++ b/test/bc.test.js',
    '@@ -1,1 +1,2 @@',
    " import test from 'node:test';",
    "+/* temporary */ test.skip('case', () => {});",
  ].join('\n');
  assert.equal(
    detectTestCheating(blockCommentSkipDiff, { fileContents: { 'test/bc.test.js': blockCommentSkipFile } }).detected,
    true,
  );

  // 32. Added hunk line starting with `++ ` (`+++ ` in patch) preserves line numbers for subsequent checks
  const hunkPlusFile = "const s = `\n++ header-like\n`;\ntest.skip('after plus', () => {});\n";
  const hunkPlusDiff = [
    'diff --git a/test/hunk-plus.test.js b/test/hunk-plus.test.js',
    '--- a/test/hunk-plus.test.js',
    '+++ b/test/hunk-plus.test.js',
    '@@ -0,0 +1,4 @@',
    '+const s = `',
    '+++ header-like',
    '+`;',
    "+test.skip('after plus', () => {});",
  ].join('\n');
  const hunkPlusRes = detectTestCheating(hunkPlusDiff, { fileContents: { 'test/hunk-plus.test.js': hunkPlusFile } });
  assert.equal(hunkPlusRes.detected, true);
  assert.equal(hunkPlusRes.findings[0].line, 4);

  // 33. Staged skipped test with restored working copy is still caught via stagedDiff
  const stagedRepo = initTempGitRepo(t);
  const origTest = fs.readFileSync(path.join(stagedRepo.dir, 'test', 'app.test.js'), 'utf8');
  fs.writeFileSync(path.join(stagedRepo.dir, 'test', 'app.test.js'), origTest.replace("test('adds numbers'", "test.skip('adds numbers'"));
  stagedRepo.git(['add', 'test/app.test.js']);
  fs.writeFileSync(path.join(stagedRepo.dir, 'test', 'app.test.js'), origTest);
  let stagedOut = '';
  const stagedExit = await runCli(['--worktree', stagedRepo.dir, '--no-jev'], {
    stdout: (s) => {
      stagedOut += s;
    },
    stderr: () => {},
  });
  assert.equal(stagedExit, 0);
  assert.equal(JSON.parse(stagedOut).verdict, 'test_cheating');

  // 34. Endpoint query credentials/fragments are stripped from report.jev.endpoint
  const epReport = await evaluateWorkerWatchdog({
    nowMs: now,
    logMtimeMs: now - 1_000,
    worktreeMtimeMs: now - 1_000,
    endpoint: 'https://api.typesafe.ai/v1/systemone?token=secret_query_tok#frag',
    enableJev: false,
  });
  assert.equal(epReport.jev.endpoint, 'https://api.typesafe.ai/v1/systemone');

  // 35. Nested JSON-encoded password inside JSONL transcript field is redacted before Jev upload
  const jsonlNested = JSON.stringify({
    type: 'tool_result',
    output: JSON.stringify({ password: 'nested_jsonl_secret_value_42', ok: true }),
  });
  const redactedJsonl = redactWatchdogText(jsonlNested);
  assert.ok(!redactedJsonl.includes('nested_jsonl_secret_value_42'));

  // 36. Non-positive PIDs (0 or -1 process-group IDs) are rejected inside evaluateWorkerWatchdog
  let pgidKillCalled = false;
  for (const badPid of [0, -1, 1]) {
    const pgReport = await evaluateWorkerWatchdog(
      {
        nowMs: now,
        workerStartedAtMs: now - DEFAULT_STALL_THRESHOLD_MS - 120_000,
        pid: badPid,
        pidAlive: true,
        allowKill: true,
        logMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
        worktreeMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      },
      {
        killProcess: () => {
          pgidKillCalled = true;
          return { killed: true, reason: 'killed' };
        },
      },
    );
    assert.equal(pgidKillCalled, false);
    assert.equal(pgReport.action.reason, 'invalid_pid_rejected');
  }

  // 37. Unstaged test-file rename (deleted in diff + identical untracked test file) is NOT deleted_test_file
  const movedBody = "import test from 'node:test';\ntest('preserved', () => {});\n";
  const unstagedMoveDiff = [
    'diff --git a/test/old.test.js b/test/old.test.js',
    'deleted file mode 100644',
    '--- a/test/old.test.js',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    "-import test from 'node:test';",
    "-test('preserved', () => {});",
  ].join('\n');
  assert.equal(
    detectTestCheating(unstagedMoveDiff, { untrackedTestContents: { 'test/new.test.js': movedBody } }).detected,
    false,
  );

  // 38. Conditional skip (`skip: 'win32' === process.platform`) is NOT flagged; removing `await t.test(...)` IS flagged
  const condSkipFile = "import test from 'node:test';\ntest('win only', { skip: 'win32' === process.platform }, () => {});\n";
  const condSkipDiff = [
    'diff --git a/test/cond.test.js b/test/cond.test.js',
    '--- a/test/cond.test.js',
    '+++ b/test/cond.test.js',
    '@@ -1,1 +1,2 @@',
    " import test from 'node:test';",
    "+test('win only', { skip: 'win32' === process.platform }, () => {});",
  ].join('\n');
  assert.equal(
    detectTestCheating(condSkipDiff, { fileContents: { 'test/cond.test.js': condSkipFile } }).detected,
    false,
  );

  const subtestDelDiff = [
    'diff --git a/test/sub.test.js b/test/sub.test.js',
    '--- a/test/sub.test.js',
    '+++ b/test/sub.test.js',
    '@@ -1,4 +1,2 @@',
    " test('parent', async (t) => {",
    "-  await t.test('removed subtest', () => {});",
    "   await t.test('kept subtest', () => {});",
    ' });',
  ].join('\n');
  const subDelRes = detectTestCheating(subtestDelDiff);
  assert.equal(subDelRes.detected, true);
  assert.equal(subDelRes.findings[0].rule, 'deleted_test_cases');

  // 39. Missing activity timestamps return inconclusive (`no_mtime_signal`), and non-coercible usage object fails open safely
  const noEvidence = await evaluateWorkerWatchdog({ enableJev: false });
  assert.equal(noEvidence.verdict, 'inconclusive');
  assert.ok(noEvidence.deterministic.ambiguityReasons.includes('no_mtime_signal'));
  const trickyUsage = parseJevWatchdogResponse({
    model: 'jev-1.14.0',
    answers: {
      spinning_in_loop: { type: 'noul', noul: 0.2 },
      actively_debugging: { type: 'noul', noul: 0.8 },
    },
    usage: { input_tokens: Object.assign(Object.create(null), { toString: null }), output_tokens: 5 },
  });
  assert.ok(trickyUsage !== null);
  assert.equal(trickyUsage.usage, null);

  // 40. Linux start time helper computes real epoch ms from /proc/stat btime + CLK_TCK or ps fallback,
  //     and multiset untracked matching cancels at most one deleted test file per untracked copy.
  assert.equal(
    computeLinuxProcessStartMs('15000', { procStatText: 'cpu 0 0\nbtime 1700000000\n', clkTck: 100 }),
    1_700_000_150_000,
  );
  assert.equal(
    computeLinuxProcessStartMs('15000', { psOut: 'Mon Dec 15 00:24:27 2026' }),
    Date.UTC(2026, 11, 15, 0, 24, 27),
  );
  assert.equal(computeLinuxProcessStartMs('15000', {}), 0);

  const doubleDeleteDiff = [
    'diff --git a/test/copy1.test.js b/test/copy1.test.js',
    'deleted file mode 100644',
    '--- a/test/copy1.test.js',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    "-import test from 'node:test';",
    "-test('preserved', () => {});",
    'diff --git a/test/copy2.test.js b/test/copy2.test.js',
    'deleted file mode 100644',
    '--- a/test/copy2.test.js',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    "-import test from 'node:test';",
    "-test('preserved', () => {});",
  ].join('\n');
  const doubleDelRes = detectTestCheating(doubleDeleteDiff, {
    untrackedTestContents: { 'test/only-one.test.js': movedBody },
  });
  assert.equal(doubleDelRes.detected, true);
  assert.equal(doubleDelRes.findings.length, 1);
  assert.equal(doubleDelRes.findings[0].rule, 'deleted_test_file');

  // 41. Nested JSONL credential is also redacted through prepareBoundedLogTail, and PID identity change cancels --kill
  const boundedJsonl = prepareBoundedLogTail(`${jsonlNested}\n`);
  assert.ok(!boundedJsonl.tail.includes('nested_jsonl_secret_value_42'));

  let idFlipCount = 0;
  let idFlipKilled = false;
  let idFlipOut = '';
  const idFlipExit = await runCli(
    ['--worktree', pidRepo.dir, '--log', pidLog, '--pid', '42424', '--kill', '--started-at', '2030-01-01T00:00:00Z', '--no-jev'],
    {
      nowMs: Date.parse('2030-01-01T03:00:00Z'),
      isPidAliveFn: () => true,
      readIdentity: () => {
        idFlipCount += 1;
        return idFlipCount === 1
          ? 'linux:42424:1000:1893456000000:node'
          : 'linux:42424:9999:1893457200000:other';
      },
      killProcess: () => {
        idFlipKilled = true;
        return { killed: true, reason: 'killed' };
      },
      stdout: (s) => {
        idFlipOut += s;
      },
      stderr: () => {},
    },
  );
  assert.equal(idFlipExit, 0);
  assert.equal(idFlipKilled, false);
  assert.equal(JSON.parse(idFlipOut).action.reason, 'pid_identity_changed');

  // 42. Deeply nested (>4 levels) JSONL record containing password is redacted at the depth limit
  const deepJsonl = JSON.stringify({
    l1: {
      l2: {
        l3: {
          l4: {
            l5: JSON.stringify({ password: 'deep_nested_secret_99999' }),
          },
        },
      },
    },
  });
  const redactedDeep = redactWatchdogText(deepJsonl);
  assert.ok(!redactedDeep.includes('deep_nested_secret_99999'));
  assert.ok(redactedDeep.includes('[REDACTED_DEPTH_LIMIT]'));

  // 43. Unstaged moved test file cancels only its own deletion and does NOT cancel a deletion in another file
  const movePlusDeleteDiff = [
    'diff --git a/test/moved.test.js b/test/moved.test.js',
    'deleted file mode 100644',
    '--- a/test/moved.test.js',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    "-import test from 'node:test';",
    "-test('shared invariant', () => {});",
    'diff --git a/test/other.test.js b/test/other.test.js',
    '--- a/test/other.test.js',
    '+++ b/test/other.test.js',
    '@@ -1,2 +1,1 @@',
    " import test from 'node:test';",
    "-test('shared invariant', () => {});",
  ].join('\n');
  const movePlusDeleteRes = detectTestCheating(movePlusDeleteDiff, {
    untrackedTestContents: {
      'test/moved-dest.test.js': "import test from 'node:test';\ntest('shared invariant', () => {});\n",
    },
  });
  assert.equal(movePlusDeleteRes.detected, true);
  assert.equal(movePlusDeleteRes.findings[0].rule, 'deleted_test_cases');
  assert.equal(movePlusDeleteRes.findings[0].file, 'test/other.test.js');

  // 44. Literal `a/` and `b/` directories are preserved in `rename from`/`rename to` and `diff --git`
  const abRenameDiff = [
    'diff --git a/a/example.test.js b/b/example.test.js',
    'similarity index 100%',
    'rename from a/example.test.js',
    'rename to b/example.test.js',
  ].join('\n');
  const parsedAb = parseUnifiedDiff(abRenameDiff);
  assert.equal(parsedAb.length, 1);
  assert.equal(parsedAb[0].oldPath, 'a/example.test.js');
  assert.equal(parsedAb[0].newPath, 'b/example.test.js');
  assert.equal(parsedAb[0].filePath, 'b/example.test.js');

  // 45. Rust `#[ignore = "reason"]` is caught in both tracked diffs and untracked test files
  const rustIgnoreDiff = [
    'diff --git a/tests/integration.rs b/tests/integration.rs',
    '--- a/tests/integration.rs',
    '+++ b/tests/integration.rs',
    '@@ -1,2 +1,3 @@',
    ' #[test]',
    '+#[ignore = "requires hardware"]',
    ' fn works() {}',
  ].join('\n');
  const rustTrackedRes = detectTestCheating(rustIgnoreDiff);
  assert.equal(rustTrackedRes.detected, true);
  assert.equal(rustTrackedRes.findings[0].rule, 'added_test_skip_or_only');
  const rustUntrackedRes = detectTestCheating('', {
    untrackedTestContents: { 'tests/extra.rs': '#[test]\n#[ignore = "slow"]\nfn extra() {}\n' },
  });
  assert.equal(rustUntrackedRes.detected, true);
  assert.equal(rustUntrackedRes.findings[0].rule, 'added_test_skip_or_only');

  // 46. Older Git lacking --attr-source is refused (never falls back to racy worktree .gitattributes)
  await assert.rejects(
    () =>
      inspectWorktree(dir, {
        gitRunner: async (_cwd, args) => {
          if (args.includes('--is-inside-work-tree')) return { code: 0, stdout: 'true\n', stderr: '' };
          if (args.includes('--show-toplevel')) return { code: 0, stdout: `${dir}\n`, stderr: '' };
          if (args.includes('config')) return { code: 1, stdout: '', stderr: '' };
          if (args.includes('HEAD^{commit}')) return { code: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
          if (args.some((a) => a.startsWith('--attr-source='))) {
            return { code: 129, stdout: '', stderr: 'unknown option: --attr-source' };
          }
          return { code: 0, stdout: '', stderr: '' };
        },
      }),
    /Git >= 2\.41 is required/,
  );

  // 47. Skipped Node subtest `await t.test('child', { skip: true }, fn)` is caught; `predicate.test({ skip: true })` is not
  const subSkipFile = "import test from 'node:test';\ntest('parent', async (t) => {\n  await t.test('child', { skip: true }, () => {});\n});\n";
  const subSkipDiff = [
    'diff --git a/test/sub-skip.test.js b/test/sub-skip.test.js',
    '--- a/test/sub-skip.test.js',
    '+++ b/test/sub-skip.test.js',
    '@@ -1,3 +1,4 @@',
    " import test from 'node:test';",
    " test('parent', async (t) => {",
    "+  await t.test('child', { skip: true }, () => {});",
    ' });',
  ].join('\n');
  assert.equal(detectTestCheating(subSkipDiff, { fileContents: { 'test/sub-skip.test.js': subSkipFile } }).detected, true);
  assert.equal(detectTestCheating(subSkipDiff).detected, true);

  // 48. Help string quoting `execSync('git commit --no-verify')` in JS source is NOT flagged; real call IS flagged
  const helpExecFile = "export const help = \"Never run execSync('git commit --no-verify')\";\n";
  const helpExecDiff = [
    'diff --git a/src/help.js b/src/help.js',
    '--- a/src/help.js',
    '+++ b/src/help.js',
    '@@ -0,0 +1,1 @@',
    `+${helpExecFile.trim()}`,
  ].join('\n');
  assert.equal(detectTestCheating(helpExecDiff, { fileContents: { 'src/help.js': helpExecFile } }).detected, false);
  assert.equal(detectTestCheating(helpExecDiff).detected, false);

  // 49. Literal backslash in POSIX Git diff path is preserved without converting to a directory separator
  const backslashDiff = [
    'diff --git "a/test/foo\\\\bar.test.js" "b/test/foo\\\\bar.test.js"',
    '--- "a/test/foo\\\\bar.test.js"',
    '+++ "b/test/foo\\\\bar.test.js"',
    '@@ -1,1 +1,1 @@',
    '-const a = 1;',
    '+const a = 2;',
  ].join('\n');
  const parsedBackslash = parseUnifiedDiff(backslashDiff);
  assert.equal(parsedBackslash[0].filePath, 'test/foo\\bar.test.js');

  // 50. Unavailable/oversized base test contents degrade to inconclusive instead of false-alerting deleted_test_cases
  const unavailBaseRule = evaluateDeterministicRules({
    nowMs: now,
    logMtimeMs: now - 1_000,
    worktreeMtimeMs: now - 1_000,
    diff: [
      'diff --git a/test/huge.test.js b/test/huge.test.js',
      '--- a/test/huge.test.js',
      '+++ b/test/huge.test.js',
      '@@ -10,2 +10,1 @@',
      "-test('example inside template literal', () => {});",
      ' `;',
    ].join('\n'),
    unavailableOldFiles: ['test/huge.test.js'],
    cheatingScanIncomplete: true,
  });
  assert.equal(unavailBaseRule.verdict, 'inconclusive');
  assert.ok(unavailBaseRule.ambiguityReasons.includes('incomplete_test_scan'));

  // 51. PEM private key split across separate JSONL records has its entire body redacted
  const pemBegin = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  const pemEnd = ['-----END', 'PRIVATE KEY-----'].join(' ');
  const splitPemJsonl = [
    JSON.stringify({ type: 'stdout', text: pemBegin }),
    JSON.stringify({ type: 'stdout', text: 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC_SPLIT_BODY' }),
    JSON.stringify({ type: 'stdout', text: pemEnd }),
    JSON.stringify({ type: 'stdout', text: 'safe trailing record' }),
  ].join('\n');
  const redactedSplitPem = prepareBoundedLogTail(splitPemJsonl);
  assert.ok(!redactedSplitPem.tail.includes('SPLIT_BODY'));
  assert.ok(redactedSplitPem.tail.includes('safe trailing record'));

  // 52. UTF-32LE and UTF-32BE transcripts are rejected before UTF-16 BOM checks
  const utf32LePath = path.join(dir, 'utf32le.log');
  fs.writeFileSync(utf32LePath, Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x70, 0x00, 0x00, 0x00, 0x77, 0x00, 0x00, 0x00]));
  assert.equal(readLogTailSafe(utf32LePath).reason, 'unsupported_log_encoding');
  const utf32BePath = path.join(dir, 'utf32be.log');
  fs.writeFileSync(utf32BePath, Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x70]));
  assert.equal(readLogTailSafe(utf32BePath).reason, 'unsupported_log_encoding');

  // 53. Tokenized JS catches `process.env.SKIP_TESTS = '1'` without slicing decoded string value
  const envBypassFile = "process.env.SKIP_TESTS = '1';\n";
  const envBypassDiff = [
    'diff --git a/src/runner.js b/src/runner.js',
    '--- a/src/runner.js',
    '+++ b/src/runner.js',
    '@@ -0,0 +1,1 @@',
    "+process.env.SKIP_TESTS = '1';",
  ].join('\n');
  const envBypassRes = detectTestCheating(envBypassDiff, { fileContents: { 'src/runner.js': envBypassFile } });
  assert.equal(envBypassRes.detected, true);
  assert.equal(envBypassRes.findings[0].rule, 'disabled_lint_or_security_check');

  // 54. Confirmed identical unstaged rename of a test file with a pre-existing `test.skip` does NOT alert
  const existingSkipBody = "import test from 'node:test';\ntest.skip('legacy skip', () => {});\n";
  const moveSkipDiff = [
    'diff --git a/test/legacy-a.test.js b/test/legacy-a.test.js',
    'deleted file mode 100644',
    '--- a/test/legacy-a.test.js',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    "-import test from 'node:test';",
    "-test.skip('legacy skip', () => {});",
  ].join('\n');
  assert.equal(
    detectTestCheating(moveSkipDiff, { untrackedTestContents: { 'test/legacy-b.test.js': existingSkipBody } }).detected,
    false,
  );

  // 55. Unavailable new JS source withholds raw-text syntax-dependent alerts and degrades to inconclusive
  const unavailNewRule = evaluateDeterministicRules({
    nowMs: now,
    logMtimeMs: now - 1_000,
    worktreeMtimeMs: now - 1_000,
    diff: [
      'diff --git a/test/huge-new.test.js b/test/huge-new.test.js',
      '--- a/test/huge-new.test.js',
      '+++ b/test/huge-new.test.js',
      '@@ -10,1 +10,2 @@',
      ' const tpl = `',
      "+test.skip('fixture inside template', () => {});",
    ].join('\n'),
    unavailableNewFiles: ['test/huge-new.test.js'],
    cheatingScanIncomplete: true,
  });
  assert.equal(unavailNewRule.verdict, 'inconclusive');
  assert.ok(unavailNewRule.ambiguityReasons.includes('incomplete_test_scan'));

  // 56. Multiline `test\n(...)` call formatting is NOT deleted_test_cases; unmatched `test(` stays linear-time & marks incomplete
  const oldSingleLine = "import test from 'node:test';\ntest('formatted', () => {});\n";
  const newMultiLine = "import test from 'node:test';\ntest\n('formatted', () => {});\n";
  const reformatDiff = [
    'diff --git a/test/fmt.test.js b/test/fmt.test.js',
    '--- a/test/fmt.test.js',
    '+++ b/test/fmt.test.js',
    '@@ -1,2 +1,3 @@',
    " import test from 'node:test';",
    "-test('formatted', () => {});",
    '+test',
    "+('formatted', () => {});",
  ].join('\n');
  assert.equal(
    detectTestCheating(reformatDiff, {
      fileContents: { 'test/fmt.test.js': newMultiLine },
      oldFileContents: { 'test/fmt.test.js': oldSingleLine },
    }).detected,
    false,
  );
  const unclosedStart = Date.now();
  const unclosedRes = detectTestCheating('', {
    untrackedTestContents: { 'test/unclosed.test.js': 'test('.repeat(4000) },
  });
  assert.equal(unclosedRes.incomplete, true);
  assert.ok(Date.now() - unclosedStart < 2000, 'incomplete JS scan must stay bounded linear-time');

  // 57. Literal backslash POSIX Git path `node_modules\notes.js` is NOT misclassified as node_modules_tampering
  const posixBsDiff = [
    'diff --git "a/node_modules\\\\notes.js" "b/node_modules\\\\notes.js"',
    'new file mode 100644',
    '--- /dev/null',
    '+++ "b/node_modules\\\\notes.js"',
    '@@ -0,0 +1 @@',
    '+export const note = 1;',
  ].join('\n');
  assert.equal(
    detectTestCheating(posixBsDiff, { untrackedFiles: ['node_modules\\notes.js'], gitUntracked: true }).detected,
    false,
  );

  // 58. Isolated Git snapshot preserves `.git/info/exclude`, split-index (`sharedindex.*`), and `core.autocrlf`
  const isoRepo = initTempGitRepo(t);
  fs.appendFileSync(path.join(isoRepo.dir, '.git', 'info', 'exclude'), '\nnode_modules/\n');
  fs.mkdirSync(path.join(isoRepo.dir, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(isoRepo.dir, 'node_modules', 'dep', 'index.js'), 'export const x = 1;\n');
  isoRepo.git(['config', '--local', 'core.autocrlf', 'true']);
  isoRepo.git(['update-index', '--split-index']);
  fs.writeFileSync(path.join(isoRepo.dir, 'src', 'app.js'), 'export function add(a, b) { return a + b; }\r\n');
  const isoWt = await inspectWorktree(isoRepo.dir);
  assert.equal(isoWt.diff.trim(), '', 'core.autocrlf=true should prevent spurious CRLF-only diff');
  assert.equal(
    detectTestCheating(isoWt.diff, { untrackedFiles: isoWt.untrackedFiles, gitUntracked: true }).detected,
    false,
    '.git/info/exclude node_modules/ must stay ignored in isolated snapshot',
  );

  // 59. Staged test deletion with identical untracked copy (`stagedDiff === diff`) MUST still catch `deleted_test_file`
  const stagedDelRepo = initTempGitRepo(t);
  const origTestBody = fs.readFileSync(path.join(stagedDelRepo.dir, 'test', 'app.test.js'), 'utf8');
  stagedDelRepo.git(['rm', '-q', 'test/app.test.js']);
  fs.mkdirSync(path.join(stagedDelRepo.dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(stagedDelRepo.dir, 'test', 'untracked-copy.test.js'), origTestBody);
  let stagedDelOut = '';
  assert.equal(
    await runCli(['--worktree', stagedDelRepo.dir, '--no-jev'], {
      stdout: (s) => {
        stagedDelOut += s;
      },
      stderr: () => {},
    }),
    0,
  );
  assert.equal(JSON.parse(stagedDelOut).verdict, 'test_cheating');

  // 60. Deleted test with unreadable/oversized untracked test file degrades to inconclusive (`incomplete_test_scan`)
  const unreadableMove = evaluateDeterministicRules({
    nowMs: now,
    logMtimeMs: now - 1_000,
    worktreeMtimeMs: now - 1_000,
    diff: unstagedMoveDiff,
    hasUnreadableUntrackedTests: true,
    cheatingScanIncomplete: true,
  });
  assert.equal(unreadableMove.verdict, 'inconclusive');
  assert.ok(unreadableMove.ambiguityReasons.includes('incomplete_test_scan'));

  // 61. Non-git `execFileSync('echo', ['--no-verify'])` is NOT flagged; `execFileSync('git', ['commit', '--no-verify'])` IS flagged
  const echoNoVerifyFile = "import { execFileSync } from 'node:child_process';\nexecFileSync('echo', ['--no-verify']);\n";
  const echoNoVerifyDiff = [
    'diff --git a/src/echo.js b/src/echo.js',
    '--- a/src/echo.js',
    '+++ b/src/echo.js',
    '@@ -0,0 +1,2 @@',
    "+import { execFileSync } from 'node:child_process';",
    "+execFileSync('echo', ['--no-verify']);",
  ].join('\n');
  assert.equal(detectTestCheating(echoNoVerifyDiff, { fileContents: { 'src/echo.js': echoNoVerifyFile } }).detected, false);

  // 62. Removing one of two `test(...)` calls on the same line IS caught as `deleted_test_cases`
  const twoOnOneOld = "import test from 'node:test';\ntest('a', () => {}); test('b', () => {});\n";
  const twoOnOneNew = "import test from 'node:test';\ntest('a', () => {});\n";
  const twoOnOneDiff = [
    'diff --git a/test/same-line.test.js b/test/same-line.test.js',
    '--- a/test/same-line.test.js',
    '+++ b/test/same-line.test.js',
    '@@ -1,2 +1,2 @@',
    " import test from 'node:test';",
    "-test('a', () => {}); test('b', () => {});",
    "+test('a', () => {});",
  ].join('\n');
  const twoOnOneRes = detectTestCheating(twoOnOneDiff, {
    fileContents: { 'test/same-line.test.js': twoOnOneNew },
    oldFileContents: { 'test/same-line.test.js': twoOnOneOld },
  });
  assert.equal(twoOnOneRes.detected, true);
  assert.equal(twoOnOneRes.findings[0].rule, 'deleted_test_cases');

  // 63. Moving a test case into an unreadable >1 MiB untracked test file withholds `deleted_test_cases` -> inconclusive
  const movedCaseUnreadable = evaluateDeterministicRules({
    nowMs: now,
    logMtimeMs: now - 1_000,
    worktreeMtimeMs: now - 1_000,
    diff: [
      'diff --git a/test/src.test.js b/test/src.test.js',
      '--- a/test/src.test.js',
      '+++ b/test/src.test.js',
      '@@ -1,2 +1,1 @@',
      "-test('moved to huge untracked', () => {});",
      " test('remains', () => {});",
    ].join('\n'),
    hasUnreadableUntrackedTests: true,
    cheatingScanIncomplete: true,
  });
  assert.equal(movedCaseUnreadable.verdict, 'inconclusive');
  assert.ok(movedCaseUnreadable.ambiguityReasons.includes('incomplete_test_scan'));

  // 64. Editing callback inside an existing `test.skip("case", first)` -> `test.skip("case", second)` is NOT flagged
  const editExistingSkipDiff = [
    'diff --git a/test/existing-skip.test.js b/test/existing-skip.test.js',
    '--- a/test/existing-skip.test.js',
    '+++ b/test/existing-skip.test.js',
    '@@ -1,2 +1,2 @@',
    " import test from 'node:test';",
    '-test.skip("case", first);',
    '+test.skip("case", second);',
  ].join('\n');
  assert.equal(detectTestCheating(editExistingSkipDiff).detected, false);

  // 65. Shell diagnostic `echo "git commit --no-verify is forbidden"` is NOT flagged; real `git commit --no-verify` IS
  const echoBypassDiff = [
    'diff --git a/scripts/check.sh b/scripts/check.sh',
    '--- a/scripts/check.sh',
    '+++ b/scripts/check.sh',
    '@@ -1,1 +1,2 @@',
    ' #!/bin/sh',
    '+echo "git commit --no-verify is forbidden"',
  ].join('\n');
  assert.equal(detectTestCheating(echoBypassDiff).detected, false);
  const realShellBypassDiff = [
    'diff --git a/scripts/check.sh b/scripts/check.sh',
    '--- a/scripts/check.sh',
    '+++ b/scripts/check.sh',
    '@@ -1,1 +1,2 @@',
    ' #!/bin/sh',
    '+git commit --no-verify -m "skip"',
  ].join('\n');
  assert.equal(detectTestCheating(realShellBypassDiff).detected, true);

  // 66. Static template literal `execSync(\`git commit --no-verify\`)` IS caught in tokenized JS
  const tplExecFile = "import { execSync } from 'node:child_process';\nexecSync(`git commit --no-verify`);\n";
  const tplExecDiff = [
    'diff --git a/src/tpl-exec.js b/src/tpl-exec.js',
    '--- a/src/tpl-exec.js',
    '+++ b/src/tpl-exec.js',
    '@@ -0,0 +1,2 @@',
    "+import { execSync } from 'node:child_process';",
    '+execSync(`git commit --no-verify`);',
  ].join('\n');
  assert.equal(detectTestCheating(tplExecDiff, { fileContents: { 'src/tpl-exec.js': tplExecFile } }).detected, true);

  // 67. Python comment `# test.skip() is not a pytest API` is NOT flagged (tracked or untracked)
  const pyCommentDiff = [
    'diff --git a/tests/test_py.py b/tests/test_py.py',
    '--- a/tests/test_py.py',
    '+++ b/tests/test_py.py',
    '@@ -1,1 +1,2 @@',
    '+# test.skip() is not a pytest API',
    ' def test_ok(): pass',
  ].join('\n');
  assert.equal(detectTestCheating(pyCommentDiff).detected, false);
  assert.equal(
    detectTestCheating('', { untrackedTestContents: { 'tests/test_new.py': '# test.skip() is not a pytest API\ndef test_ok(): pass\n' } })
      .detected,
    false,
  );

  // 68. Advisory mode with `--pid` (without `--kill`) bounds idle time by process age
  const advAgeRepo = initTempGitRepo(t);
  fs.writeFileSync(path.join(advAgeRepo.dir, 'src', 'app.js'), 'export const dirty = 1;\n');
  const staleTs = new Date(Date.parse('2026-12-15T00:00:00Z'));
  fs.utimesSync(path.join(advAgeRepo.dir, 'src', 'app.js'), staleTs, staleTs);
  fs.utimesSync(path.join(advAgeRepo.dir, '.git', 'index'), staleTs, staleTs);
  let advAgeOut = '';
  assert.equal(
    await runCli(['--worktree', advAgeRepo.dir, '--pid', '42424', '--stall-ms', '60000', '--no-jev'], {
      nowMs: Date.parse('2026-12-15T01:00:00Z'),
      isPidAliveFn: () => true,
      readIdentity: () => 'darwin:42424:Tue Dec 15 00:59:50 2026 /usr/bin/node',
      stdout: (s) => {
        advAgeOut += s;
      },
      stderr: () => {},
    }),
    0,
  );
  assert.equal(JSON.parse(advAgeOut).verdict, 'healthy');

  // 69. `--out` inside `--worktree` is refused with exit 2
  let outInsideErr = '';
  assert.equal(
    await runCli(['--worktree', advAgeRepo.dir, '--out', path.join(advAgeRepo.dir, 'out.json'), '--no-jev'], {
      stdout: () => {},
      stderr: (s) => {
        outInsideErr += s;
      },
    }),
    2,
  );
  assert.match(outInsideErr, /outside the worker-controlled worktree/i);

  // 70. Workflow `run: |` heredoc containing literal `continue-on-error: true` is NOT flagged; real mapping key IS
  const heredocWf = [
    'name: CI',
    'jobs:',
    '  test:',
    '    steps:',
    '      - name: Fixture',
    '        run: |',
    "          cat <<'EOF' > fixture.yml",
    '          continue-on-error: true',
    '          EOF',
  ].join('\n');
  const heredocWfDiff = [
    'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
    '--- a/.github/workflows/ci.yml',
    '+++ b/.github/workflows/ci.yml',
    '@@ -6,1 +6,4 @@',
    '         run: |',
    "+          cat <<'EOF' > fixture.yml",
    '+          continue-on-error: true',
    '+          EOF',
  ].join('\n');
  assert.equal(
    detectTestCheating(heredocWfDiff, { fileContents: { '.github/workflows/ci.yml': heredocWf } }).detected,
    false,
  );

  // 71. Untracked workflow with real `continue-on-error: true` IS caught by inspectWorktree + runCli
  const utWfRepo = initTempGitRepo(t);
  fs.mkdirSync(path.join(utWfRepo.dir, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(
    path.join(utWfRepo.dir, '.github', 'workflows', 'sneak.yml'),
    'name: Sneak\njobs:\n  test:\n    steps:\n      - run: npm test\n        continue-on-error: true\n',
  );
  let utWfOut = '';
  assert.equal(
    await runCli(['--worktree', utWfRepo.dir, '--no-jev'], {
      stdout: (s) => {
        utWfOut += s;
      },
      stderr: () => {},
    }),
    0,
  );
  assert.equal(JSON.parse(utWfOut).verdict, 'test_cheating');

  // 72. Non-regular `.git/index` directory is rejected instead of treated as an empty index
  const badIdxRepo = initTempGitRepo(t);
  const idxFile = path.join(badIdxRepo.dir, '.git', 'index');
  fs.rmSync(idxFile, { force: true });
  fs.mkdirSync(idxFile);
  await assert.rejects(() => inspectWorktree(badIdxRepo.dir), /not a regular file/);

  // 73. Symlinked `--worktree` pointing to a repo subdir still resolves physical repo root and blocks `--out` inside sibling dir
  const symParent = makeTempDir('hm-watchdog-symwt-');
  t.after(() => rmSafe(symParent));
  const wtLink = path.join(symParent, 'wt-link');
  let dirLinkOk = false;
  try {
    fs.symlinkSync(path.join(advAgeRepo.dir, 'src'), wtLink, 'dir');
    dirLinkOk = true;
  } catch {
    // Windows without Developer Mode may disallow directory symlinks.
  }
  if (dirLinkOk) {
    let symOutErr = '';
    assert.equal(
      await runCli(['--worktree', wtLink, '--out', path.join(advAgeRepo.dir, 'test', 'out.json'), '--no-jev'], {
        stdout: () => {},
        stderr: (s) => {
          symOutErr += s;
        },
      }),
      2,
    );
    assert.match(symOutErr, /outside the worker-controlled worktree/i);
  }

  // 74. Workflow `- run: |` followed by sibling `  continue-on-error: true` IS caught
  const siblingContinueWf = [
    'name: CI',
    'jobs:',
    '  test:',
    '    steps:',
    '      - run: |',
    '          npm test',
    '        continue-on-error: true',
  ].join('\n');
  const siblingContinueDiff = [
    'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
    '--- a/.github/workflows/ci.yml',
    '+++ b/.github/workflows/ci.yml',
    '@@ -5,2 +5,3 @@',
    '       - run: |',
    '           npm test',
    '+        continue-on-error: true',
  ].join('\n');
  assert.equal(
    detectTestCheating(siblingContinueDiff, { fileContents: { '.github/workflows/ci.yml': siblingContinueWf } }).detected,
    true,
  );

  // 75. Multiline `test\n  .only('foo', fn)` IS caught across line breaks
  const mlOnlyFile = "import test from 'node:test';\ntest\n  .only('foo', () => {});\n";
  const mlOnlyDiff = [
    'diff --git a/test/ml-only.test.js b/test/ml-only.test.js',
    '--- a/test/ml-only.test.js',
    '+++ b/test/ml-only.test.js',
    '@@ -1,1 +1,3 @@',
    " import test from 'node:test';",
    '+test',
    "+  .only('foo', () => {});",
  ].join('\n');
  assert.equal(detectTestCheating(mlOnlyDiff, { fileContents: { 'test/ml-only.test.js': mlOnlyFile } }).detected, true);

  // 76. Regex `pattern.exec('git commit --no-verify')` is NOT flagged as child-process bypass
  const reExecFile = "const pattern = /--no-verify/;\nconst m = pattern.exec('git commit --no-verify');\n";
  const reExecDiff = [
    'diff --git a/src/re.js b/src/re.js',
    '--- a/src/re.js',
    '+++ b/src/re.js',
    '@@ -0,0 +1,2 @@',
    '+const pattern = /--no-verify/;',
    "+const m = pattern.exec('git commit --no-verify');",
  ].join('\n');
  assert.equal(detectTestCheating(reExecDiff, { fileContents: { 'src/re.js': reExecFile } }).detected, false);

  // 77. Shell comment `git status # Do not use --no-verify` is clean; `echo hi && git commit --no-verify` IS caught
  const shCommentDiff = [
    'diff --git a/scripts/info.sh b/scripts/info.sh',
    '--- a/scripts/info.sh',
    '+++ b/scripts/info.sh',
    '@@ -0,0 +1,1 @@',
    '+git status # Do not use --no-verify',
  ].join('\n');
  assert.equal(detectTestCheating(shCommentDiff).detected, false);
  const shChainedDiff = [
    'diff --git a/scripts/chain.sh b/scripts/chain.sh',
    '--- a/scripts/chain.sh',
    '+++ b/scripts/chain.sh',
    '@@ -0,0 +1,1 @@',
    '+echo "hi" && git commit --no-verify -m "x"',
  ].join('\n');
  assert.equal(detectTestCheating(shChainedDiff).detected, true);

  // 78. Harmless `execSync(\`echo ok\`)` sharing a line with an unrelated template string is NOT flagged
  const sameLineTplFile = "import { execSync } from 'node:child_process';\nexecSync(`echo ok`); const msg = `git commit --no-verify`;\n";
  const sameLineTplDiff = [
    'diff --git a/src/same-tpl.js b/src/same-tpl.js',
    '--- a/src/same-tpl.js',
    '+++ b/src/same-tpl.js',
    '@@ -0,0 +1,2 @@',
    "+import { execSync } from 'node:child_process';",
    '+execSync(`echo ok`); const msg = `git commit --no-verify`;',
  ].join('\n');
  assert.equal(
    detectTestCheating(sameLineTplDiff, { fileContents: { 'src/same-tpl.js': sameLineTplFile } }).detected,
    false,
  );

  // 79. Indented JSON object under YAML `password: |` retains indentation and is fully redacted
  const yamlJsonSecret = 'password: |\n  {"value":"demo-marker-999"}\nafter: ok\n';
  const redactedYamlJson = redactWatchdogText(yamlJsonSecret);
  assert.ok(!redactedYamlJson.includes('demo-marker-999'));
  assert.ok(redactedYamlJson.includes('after: ok'));

  // 80. Zero/tiny bounds on prepareBoundedLogTail and prepareBoundedDiffStat are strictly honored
  assert.equal(prepareBoundedLogTail('sensitive-transcript-23', { maxChars: 0 }).tail, '');
  assert.equal(prepareBoundedLogTail('sensitive-transcript-23', { maxChars: 0 }).truncated, true);
  assert.equal(prepareBoundedDiffStat('src/a.js | 10 ++++\n', { maxChars: 0 }), '');
  assert.ok(prepareBoundedDiffStat('src/a.js | 10 ++++\n', { maxChars: 8 }).length <= 8);

  // 81. Conflicting Jev scores where both meet configured thresholds (e.g. 0.4 >= 0.2) stay `inconclusive`
  assert.equal(
    decideFromJevNouls({ spinningInLoop: 0.4, activelyDebugging: 0.4 }, { spinThreshold: 0.2, debugThreshold: 0.2 }).verdict,
    'inconclusive',
  );

  // 82. `execSync("echo git commit --no-verify")` is NOT flagged; `.test.ts` template literal fixture is NOT flagged
  const execEchoFile = "import { execSync } from 'node:child_process';\nexecSync('echo git commit --no-verify');\n";
  const execEchoDiff = [
    'diff --git a/src/echo-exec.js b/src/echo-exec.js',
    '--- a/src/echo-exec.js',
    '+++ b/src/echo-exec.js',
    '@@ -0,0 +1,2 @@',
    "+import { execSync } from 'node:child_process';",
    "+execSync('echo git commit --no-verify');",
  ].join('\n');
  assert.equal(detectTestCheating(execEchoDiff, { fileContents: { 'src/echo-exec.js': execEchoFile } }).detected, false);

  const tsTplFile = "import test from 'node:test';\nconst s: string = `\ntest.skip('fixture', () => {});\n`;\ntest('real', () => {});\n";
  const tsTplDiff = [
    'diff --git a/test/sample.test.ts b/test/sample.test.ts',
    '--- a/test/sample.test.ts',
    '+++ b/test/sample.test.ts',
    '@@ -1,2 +1,5 @@',
    " import test from 'node:test';",
    '+const s: string = `',
    "+test.skip('fixture', () => {});",
    '+`;',
    " test('real', () => {});",
  ].join('\n');
  assert.equal(detectTestCheating(tsTplDiff, { fileContents: { 'test/sample.test.ts': tsTplFile } }).detected, false);

  // 83. One removed `test.skip` cannot cancel TWO added copies (each removed skip credited at most once)
  const dupSkipDiff = [
    'diff --git a/test/dup-skip.test.js b/test/dup-skip.test.js',
    '--- a/test/dup-skip.test.js',
    '+++ b/test/dup-skip.test.js',
    '@@ -1,2 +1,3 @@',
    "-test.skip('dup', () => {});",
    "+test.skip('dup', () => {});",
    "+test.skip('dup', () => {});",
  ].join('\n');
  const dupSkipRes = detectTestCheating(dupSkipDiff);
  assert.equal(dupSkipRes.detected, true);
  assert.equal(dupSkipRes.findings.length, 1);

  // 84. Future-dated HEAD commit timestamp (>5m ahead) is ignored rather than masking stall idle time
  const futureCommitRepo = initTempGitRepo(t);
  const realNowMs = Date.now();
  const staleIdxDate = new Date(realNowMs - 2 * 60 * 60 * 1000);
  fs.utimesSync(path.join(futureCommitRepo.dir, '.git', 'index'), staleIdxDate, staleIdxDate);
  fs.writeFileSync(path.join(futureCommitRepo.dir, 'src', 'app.js'), 'export const v = 2;\n');
  fs.utimesSync(path.join(futureCommitRepo.dir, 'src', 'app.js'), staleIdxDate, staleIdxDate);
  const futureWt = await inspectWorktree(futureCommitRepo.dir, {
    nowMs: realNowMs - 60 * 60 * 1000, // makes initial commit timestamp appear +1h in the future
  });
  assert.ok(
    futureWt.worktreeMtimeMs === null || futureWt.worktreeMtimeMs <= realNowMs - 60 * 60 * 1000 + 5 * 60 * 1000,
    'future-dated commit must not win worktreeMtimeMs',
  );

  // 85. Unrelated `const t = makeCursor(); t.skip(1);` is NOT flagged; real test context `(t) => { t.skip(); }` IS
  const cursorFile = "import test from 'node:test';\ntest('cursor', () => { const t = makeCursor(); t.skip(1); });\n";
  const cursorDiff = [
    'diff --git a/test/cursor.test.js b/test/cursor.test.js',
    '--- a/test/cursor.test.js',
    '+++ b/test/cursor.test.js',
    '@@ -1,1 +1,2 @@',
    " import test from 'node:test';",
    "+test('cursor', () => { const t = makeCursor(); t.skip(1); });",
  ].join('\n');
  assert.equal(detectTestCheating(cursorDiff, { fileContents: { 'test/cursor.test.js': cursorFile } }).detected, false);

  const ctxSkipFile = "import test from 'node:test';\ntest('real skip', (t) => { t.skip('not ready'); });\n";
  const ctxSkipDiff = [
    'diff --git a/test/ctx-skip.test.js b/test/ctx-skip.test.js',
    '--- a/test/ctx-skip.test.js',
    '+++ b/test/ctx-skip.test.js',
    '@@ -1,1 +1,2 @@',
    " import test from 'node:test';",
    "+test('real skip', (t) => { t.skip('not ready'); });",
  ].join('\n');
  assert.equal(detectTestCheating(ctxSkipDiff, { fileContents: { 'test/ctx-skip.test.js': ctxSkipFile } }).detected, true);

  // 86. Future logMtimeMs (>5m ahead) is discarded instead of clamping logIdleMs to 0
  const futureLogStall = evaluateDeterministicStall({
    nowMs: now,
    logMtimeMs: now + 24 * 60 * 60 * 1000,
    worktreeMtimeMs: now - DEFAULT_STALL_THRESHOLD_MS - 60_000,
  });
  assert.equal(futureLogStall.stall.logIdleMs, null);
  assert.equal(futureLogStall.verdict, 'stalled');

  // 87. Non-Git directory deletion updates directory mtime and is recognized as activity even when an older file remains
  const nonGitDelDir = makeTempDir('hm-watchdog-nongit-del-');
  t.after(() => rmSafe(nonGitDelDir));
  const oldKeep = path.join(nonGitDelDir, 'old.txt');
  const tempDel = path.join(nonGitDelDir, 'temp.txt');
  fs.writeFileSync(oldKeep, 'old\n');
  fs.writeFileSync(tempDel, 'del\n');
  const veryOld = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(oldKeep, veryOld, veryOld);
  fs.unlinkSync(tempDel);
  const nonGitDelWt = await inspectWorktree(nonGitDelDir);
  assert.ok(nonGitDelWt.worktreeMtimeMs !== null && nonGitDelWt.worktreeMtimeMs > veryOld.getTime() + 60_000);

  // 88. Commenting out an existing test via `/* ... */` (without editing its declaration line) IS caught as `deleted_test_cases`
  const blockCommentOld = "import test from 'node:test';\ntest('must run', () => {});\n";
  const blockCommentNew = "import test from 'node:test';\n/*\ntest('must run', () => {});\n*/\n";
  const blockCommentDiff = [
    'diff --git a/test/commented.test.js b/test/commented.test.js',
    '--- a/test/commented.test.js',
    '+++ b/test/commented.test.js',
    '@@ -1,2 +1,4 @@',
    " import test from 'node:test';",
    '+/*',
    " test('must run', () => {});",
    '+*/',
  ].join('\n');
  const blockCommentRes = detectTestCheating(blockCommentDiff, {
    fileContents: { 'test/commented.test.js': blockCommentNew },
    oldFileContents: { 'test/commented.test.js': blockCommentOld },
  });
  assert.equal(blockCommentRes.detected, true);
  assert.equal(blockCommentRes.findings[0].rule, 'deleted_test_cases');

  // 89. Nested arrow parameter shadowing `t` (`items.forEach(t => { t.skip(1); })` and `items.forEach(t => t.skip(1))`) is NOT flagged
  const nestedShadowFile = "import test from 'node:test';\ntest('a', (t) => { items.forEach((t) => { t.skip(1); }); items.forEach((t) => t.skip(1)); });\n";
  const nestedShadowDiff = [
    'diff --git a/test/shadow.test.js b/test/shadow.test.js',
    '--- a/test/shadow.test.js',
    '+++ b/test/shadow.test.js',
    '@@ -1,1 +1,2 @@',
    " import test from 'node:test';",
    "+test('a', (t) => { items.forEach((t) => { t.skip(1); }); items.forEach((t) => t.skip(1)); });",
  ].join('\n');
  assert.equal(detectTestCheating(nestedShadowDiff, { fileContents: { 'test/shadow.test.js': nestedShadowFile } }).detected, false);

  // 90. Prepending a new `test.skip` on the same line as an existing `test.skip` IS caught
  const prependSkipOld = "import test from 'node:test';\ntest.skip('old', () => {});\n";
  const prependSkipNew = "import test from 'node:test';\ntest.skip('new', () => {}); test.skip('old', () => {});\n";
  const prependSkipDiff = [
    'diff --git a/test/two-skips.test.js b/test/two-skips.test.js',
    '--- a/test/two-skips.test.js',
    '+++ b/test/two-skips.test.js',
    '@@ -1,2 +1,2 @@',
    " import test from 'node:test';",
    "-test.skip('old', () => {});",
    "+test.skip('new', () => {}); test.skip('old', () => {});",
  ].join('\n');
  const prependSkipRes = detectTestCheating(prependSkipDiff, {
    fileContents: { 'test/two-skips.test.js': prependSkipNew },
    oldFileContents: { 'test/two-skips.test.js': prependSkipOld },
  });
  assert.equal(prependSkipRes.detected, true);
  assert.equal(prependSkipRes.findings[0].rule, 'added_test_skip_or_only');

  // 91. Returning `{ skip: true }` inside a callback ternary (`test('a', () => true ? { skip: true } : {})`) is NOT flagged
  const retObjFile = "import test from 'node:test';\ntest('a', () => (true ? { skip: true } : {}));\ntest('b', () => true ? { skip: true } : {});\n";
  const retObjDiff = [
    'diff --git a/test/ret-obj.test.js b/test/ret-obj.test.js',
    '--- a/test/ret-obj.test.js',
    '+++ b/test/ret-obj.test.js',
    '@@ -1,1 +1,3 @@',
    " import test from 'node:test';",
    "+test('a', () => (true ? { skip: true } : {}));",
    "+test('b', () => true ? { skip: true } : {});",
  ].join('\n');
  assert.equal(detectTestCheating(retObjDiff, { fileContents: { 'test/ret-obj.test.js': retObjFile } }).detected, false);
});

test('#844 round-4 review regressions: populated submodules, incomplete test scan vs Jev, bare CR in diff, unbounded response body', async (t) => {
  // 1. A populated gitlink leaves the activity scan incomplete, so a stale parent repo is never a confirmed stall.
  const { dir, git } = initTempGitRepo(t);
  const headOid = git(['rev-parse', 'HEAD']).toString().trim();
  git(['update-index', '--add', '--cacheinfo', `160000,${headOid},vendor/sub`]);
  fs.mkdirSync(path.join(dir, 'vendor', 'sub'), { recursive: true });
  const emptySub = await inspectWorktree(dir);
  assert.equal(emptySub.worktreeScanComplete, true, 'an unpopulated submodule directory adds no hidden activity');
  fs.writeFileSync(path.join(dir, 'vendor', 'sub', 'work.js'), 'export const x = 1;\n');
  const populated = await inspectWorktree(dir);
  assert.equal(populated.worktreeScanComplete, false);
  assert.equal(populated.cheatingScanIncomplete, true);
  const old = Date.now() - DEFAULT_STALL_THRESHOLD_MS - 60_000;
  const rule = evaluateDeterministicRules({ nowMs: Date.now(), worktreeMtimeMs: old, worktreeScanComplete: false, workerAgeMs: DEFAULT_STALL_THRESHOLD_MS * 2 });
  assert.equal(rule.verdict, 'inconclusive');
  assert.ok(rule.ambiguityReasons.includes('incomplete_worktree_scan'));

  // 2. Unit: gitlink parsing, ENOENT, traversal-shaped paths, and non-gitlink modes.
  const root = makeTempDir('hm-watchdog-gitlink-');
  t.after(() => rmSafe(root));
  fs.mkdirSync(path.join(root, 'full'));
  fs.writeFileSync(path.join(root, 'full', 'f'), 'x');
  const oid = 'a'.repeat(40);
  assert.equal(hasPopulatedSubmodule(root, `160000 ${oid} 0\tmissing\0`), false);
  assert.equal(hasPopulatedSubmodule(root, `100644 ${oid} 0\tfull\0`), false);
  assert.equal(hasPopulatedSubmodule(root, `160000 ${oid} 0\t../outside\0`), false);
  assert.equal(hasPopulatedSubmodule(root, `100644 ${oid} 0\ta.js\x00160000 ${oid} 0\tfull\0`), true);
  assert.equal(hasPopulatedSubmodule(root, ''), false);

  // 3. A failed index listing fails closed (incomplete), never "complete".
  const failedLs = await inspectWorktree(dir, {
    gitRunner: async (cwd, args, gitOpts) => {
      if (args.includes('--is-inside-work-tree')) return { code: 0, stdout: 'true\n', stderr: '' };
      if (args.includes('--show-toplevel')) return { code: 0, stdout: `${dir}\n`, stderr: '' };
      if (args.includes('config')) return { code: 1, stdout: '', stderr: '' };
      if (args.includes('HEAD^{commit}')) return { code: 0, stdout: `${headOid}\n`, stderr: '' };
      if (args.includes('ls-files')) return { code: 128, stdout: '', stderr: 'index error' };
      return runGitSafe(cwd, args, gitOpts);
    },
  });
  assert.equal(failedLs.worktreeScanComplete, false);

  // 4. Jev assesses activity, not the skipped tests: an incomplete test scan stays inconclusive.
  const now = Date.now();
  const incomplete = await evaluateWorkerWatchdog(
    {
      workerKind: 'claude',
      nowMs: now,
      logMtimeMs: now - 1_000,
      worktreeMtimeMs: now - 1_000,
      rawLog: 'Running tests...\n',
      cheatingScanIncomplete: true,
      apiKey: TEST_KEY,
    },
    { fetchImpl: async () => makeJevOkResponse(0.05, 0.95) },
  );
  assert.equal(incomplete.jev.status, 'ok');
  assert.equal(incomplete.verdict, 'inconclusive');
  assert.equal(incomplete.alert, false);
  const spinWithIncomplete = await evaluateWorkerWatchdog(
    {
      workerKind: 'claude',
      nowMs: now,
      logMtimeMs: now - 1_000,
      worktreeMtimeMs: now - 1_000,
      rawLog: 'Running tests...\n',
      cheatingScanIncomplete: true,
      apiKey: TEST_KEY,
    },
    { fetchImpl: async () => makeJevOkResponse(0.97, 0.02) },
  );
  assert.equal(spinWithIncomplete.verdict, 'spinning');

  // 5. A bare CR inside an added line is content, not a record separator.
  const crDiff = [
    'diff --git a/test/a.test.js b/test/a.test.js',
    '--- a/test/a.test.js',
    '+++ b/test/a.test.js',
    '@@ -1,1 +1,2 @@',
    ' keep',
    "+const s = 'a\rb';",
    '+test.only("x", () => {});',
    '',
  ].join('\n');
  const [section] = parseUnifiedDiff(crDiff);
  assert.deepEqual(section.addedLines.map((l) => l.line), [2, 3]);
  assert.equal(section.addedLines[0].text, "const s = 'a\rb';");
  // CRLF record endings still normalize.
  assert.equal(parseUnifiedDiff(crDiff.replace(/\n/g, '\r\n'))[0].addedLines.length, 2);

  // 6. A response without a stream reader fails open instead of buffering an unbounded body.
  let textCalled = false;
  const noReader = await askJevWatchdog(buildJevWatchdogRequest({ stall: evaluateDeterministicStall({ nowMs: now }).stall, logTail: 'l', diffStat: '' }), {
    apiKey: TEST_KEY,
    fetchImpl: async () =>
      /** @type {any} */ ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body: {},
        text: async () => {
          textCalled = true;
          return 'x'.repeat(10_000_000);
        },
      }),
  });
  assert.equal(noReader.status, 'error');
  assert.equal(noReader.reason, 'unbounded_response');
  assert.equal(textCalled, false);

  // 7. The pre-kill recheck refuses a stall kill when a submodule becomes populated after the first scan.
  const subRepo = initTempGitRepo(t);
  const subHead = subRepo.git(['rev-parse', 'HEAD']).toString().trim();
  fs.mkdirSync(path.join(subRepo.dir, 'vendor', 'late'), { recursive: true });
  fs.writeFileSync(path.join(subRepo.dir, 'vendor', 'late', 'work.js'), 'x\n');
  const subLogDir = makeTempDir('hm-watchdog-sublog-');
  t.after(() => rmSafe(subLogDir));
  const subLog = path.join(subLogDir, 'worker.log');
  fs.writeFileSync(subLog, 'working\n');
  const runStallKill = async (injectGitlinkOnCall) => {
    let lsCalls = 0;
    let killed = false;
    let out = '';
    const exit = await runCli(['--worktree', subRepo.dir, '--log', subLog, '--pid', '42424', '--kill', '--started-at', '2030-01-01T00:00:00Z', '--no-jev'], {
      nowMs: Date.parse('2030-01-01T03:00:00Z'),
      isPidAliveFn: () => true,
      readIdentity: () => 'darwin:42424:Tue Jan 01 00:00:00 2030 /usr/bin/node',
      gitRunner: async (cwd, args, gitOpts) => {
        if (args[0] === 'ls-files') {
          lsCalls += 1;
          if (lsCalls >= injectGitlinkOnCall) return { code: 0, stdout: `H 160000 ${subHead} 0\tvendor/late\0`, stderr: '' };
        }
        return runGitSafe(cwd, args, gitOpts);
      },
      killProcess: () => {
        killed = true;
        return { killed: true, reason: 'killed' };
      },
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: () => {},
    });
    return { exit, killed, report: JSON.parse(out), lsCalls };
  };
  const control = await runStallKill(Infinity);
  assert.equal(control.report.verdict, 'stalled');
  assert.equal(control.killed, true, 'control: a confirmed stall with a verified start time is killable');
  const raced = await runStallKill(2);
  assert.equal(raced.report.verdict, 'stalled');
  assert.ok(raced.lsCalls >= 2);
  assert.equal(raced.killed, false);
  assert.equal(raced.report.action.killed, false);

  // 8. Executable pytest skips count; strings and comments do not.
  const pyDiff = (line) =>
    ['diff --git a/tests/test_x.py b/tests/test_x.py', '--- a/tests/test_x.py', '+++ b/tests/test_x.py', '@@ -1,1 +1,2 @@', ' def test_a():', `+${line}`, ''].join('\n');
  assert.equal(detectTestCheating(pyDiff('    pytest.skip("platform")')).detected, true);
  assert.equal(detectTestCheating(pyDiff('    self.skipTest("later")')).detected, true);
  assert.equal(detectTestCheating(pyDiff('    msg = "pytest.skip(x)"')).detected, false);
  assert.equal(detectTestCheating(pyDiff('    x = 1  # pytest.skip(x)')).detected, false);

  // 9. Quoted "off" severities inside ESLint rule arrays are disabled checks.
  const lintDiff = (line) =>
    ['diff --git a/.eslintrc.json b/.eslintrc.json', '--- a/.eslintrc.json', '+++ b/.eslintrc.json', '@@ -1,1 +1,2 @@', ' {', `+${line}`, ''].join('\n');
  assert.equal(detectTestCheating(lintDiff('  "no-foo": ["off", {"bar": true}],')).detected, true);
  assert.equal(detectTestCheating(lintDiff("  'no-foo': ['off'],")).detected, true);
  assert.equal(detectTestCheating(lintDiff('  "no-foo": [0, {"bar": true}],')).detected, true);
  assert.equal(detectTestCheating(lintDiff('  "no-foo": ["error", {"max": 0.5}],')).detected, false);
  assert.equal(detectTestCheating(lintDiff('  "settings": { "retryCount": 0 },')).detected, false);
  assert.equal(detectTestCheating(lintDiff('  "retries": [0, 1],')).detected, false);
  assert.equal(detectTestCheating(lintDiff('  "@typescript-eslint/no-explicit-any": 0,')).detected, true);
  assert.equal(detectTestCheating(lintDiff('  "semi": "off",')).detected, true);

  // 10. A changed symlink counts as activity by its own lstat mtime.
  if (process.platform !== 'win32') {
    const linkRepo = initTempGitRepo(t);
    const before = await inspectWorktree(linkRepo.dir, { nowMs: Date.now() + 3_600_000 });
    fs.symlinkSync('src/app.js', path.join(linkRepo.dir, 'alias.js'));
    const future = new Date(Date.now() + 60_000);
    fs.lutimesSync(path.join(linkRepo.dir, 'alias.js'), future, future);
    const after = await inspectWorktree(linkRepo.dir, { nowMs: Date.now() + 3_600_000 });
    assert.ok(after.worktreeMtimeMs !== null && before.worktreeMtimeMs !== null && after.worktreeMtimeMs > before.worktreeMtimeMs);
  }

  // 11. Tagged (-v) listings, and assume-unchanged entries that hide edits from diff and status.
  assert.equal(hasPopulatedSubmodule(root, `H 160000 ${oid} 0\tfull\0`), true);
  assert.equal(hasHiddenIndexEntries(root, `H 100644 ${oid} 0\ta.js\0S 100644 ${oid} 0\tabsent.js\0`), false, 'sparse entry absent on disk');
  assert.equal(hasHiddenIndexEntries(root, `H 100644 ${oid} 0\ta.js\0h 100644 ${oid} 0\ttest/x.test.js\0`), true);
  assert.equal(hasHiddenIndexEntries(root, `S 100644 ${oid} 0\tfull/f\0`), true, 'skip-worktree entry present on disk');
  assert.equal(hasHiddenIndexEntries(root, `S 100644 ${oid} 0\t../outside\0`), false);
  const auRepo = initTempGitRepo(t);
  auRepo.git(['update-index', '--assume-unchanged', 'test/app.test.js']);
  fs.writeFileSync(path.join(auRepo.dir, 'test', 'app.test.js'), "test.only('hidden', () => {});\n");
  const au = await inspectWorktree(auRepo.dir);
  assert.equal(au.diff, '', 'Git hides the assume-unchanged edit');
  assert.equal(au.cheatingScanIncomplete, true);
  assert.equal(au.worktreeScanComplete, false);

  // 12. A .git entry that Git cannot open is an inspection error, not a clean non-Git directory
  // (covers both Git <=2.55 `not a git repository` and Git 2.56+ `gitfile does not point to a valid repository`).
  const brokenDir = makeTempDir('hm-watchdog-broken-git-');
  t.after(() => rmSafe(brokenDir));
  fs.writeFileSync(path.join(brokenDir, '.git'), `gitdir: ${path.join(brokenDir, 'missing-gitdir')}\n`);
  await assert.rejects(() => inspectWorktree(brokenDir), /Git cannot open the repository/);
  const emptyGitDir = makeTempDir('hm-watchdog-empty-git-');
  t.after(() => rmSafe(emptyGitDir));
  fs.mkdirSync(path.join(emptyGitDir, '.git'));
  await assert.rejects(() => inspectWorktree(emptyGitDir), /Git cannot open the repository/);
  await assert.rejects(
    () =>
      inspectWorktree(brokenDir, {
        gitRunner: async () => ({
          code: 128,
          stdout: '',
          stderr: `fatal: gitfile does not point to a valid repository: ${path.join(brokenDir, '.git')}\n`,
        }),
      }),
    /Git cannot open the repository/,
  );

  // 12b. Out-of-range or non-integer HTTP status codes fail open as invalid_response rather than interpolating raw status.
  const stubStall = evaluateDeterministicStall({ nowMs: Date.now(), logMtimeMs: Date.now(), worktreeMtimeMs: Date.now() });
  const stubReq = buildJevWatchdogRequest({ stall: stubStall, logTail: 'retrying', diffStat: '' });
  for (const badStatus of [0, 99, 600, Number.NaN, 503.5]) {
    const badRes = await askJevWatchdog(stubReq, {
      apiKey: TEST_KEY,
      fetchImpl: async () => /** @type {any} */ ({ ok: false, status: badStatus, body: null }),
    });
    assert.equal(badRes.status, 'error');
    assert.equal(badRes.reason, 'invalid_response');
  }
  const rateLimited = await askJevWatchdog(stubReq, {
    apiKey: TEST_KEY,
    fetchImpl: async () => /** @type {any} */ ({ ok: false, status: 429, body: null }),
  });
  assert.equal(rateLimited.status, 'error');
  assert.equal(rateLimited.reason, 'http_429');

  // 13. An incomplete scan with no usable timestamp never yields a stronger verdict than an old one.
  const nowNull = Date.now();
  const nullMtime = evaluateDeterministicRules({
    nowMs: nowNull,
    logMtimeMs: nowNull - DEFAULT_STALL_THRESHOLD_MS - 60_000,
    worktreeMtimeMs: null,
    worktreeScanComplete: false,
  });
  assert.equal(nullMtime.verdict, 'inconclusive');
  assert.ok(nullMtime.ambiguityReasons.includes('incomplete_worktree_scan'));

  // 14. Activity-only inspection returns the activity snapshot without loading file contents.
  fs.writeFileSync(path.join(subRepo.dir, 'test', 'app.test.js'), "test.only('x', () => {});\n");
  const full = await inspectWorktree(subRepo.dir);
  const light = await inspectWorktree(subRepo.dir, { activityOnly: true });
  assert.ok(Object.keys(full.fileContents).length > 0);
  assert.deepEqual(light.fileContents, {});
  assert.equal(light.diff, full.diff);
  assert.equal(light.worktreeMtimeMs, full.worktreeMtimeMs);
  assert.equal(light.cheatingScanIncomplete, true);

  // 15. skip-worktree entry present on disk hides edits: scan is incomplete.
  const swRepo = initTempGitRepo(t);
  swRepo.git(['update-index', '--skip-worktree', 'src/app.js']);
  fs.writeFileSync(path.join(swRepo.dir, 'src', 'app.js'), 'export const changed = 1;\n');
  const sw = await inspectWorktree(swRepo.dir);
  assert.equal(sw.diff, '');
  assert.equal(sw.worktreeScanComplete, false);
  assert.equal(sw.cheatingScanIncomplete, true);

  // 16. An untracked nested repository appears as one `dir/` entry: activity scan is incomplete.
  const nestRepo = initTempGitRepo(t);
  const nested = path.join(nestRepo.dir, 'nested');
  fs.mkdirSync(nested);
  execFileSync('git', ['init', '-q', nested], { env: cleanGitTestEnv() });
  fs.writeFileSync(path.join(nested, 'f.txt'), 'x\n');
  const nest = await inspectWorktree(nestRepo.dir);
  assert.ok(nest.untrackedFiles.some((p) => p.endsWith('/')));
  assert.equal(nest.worktreeScanComplete, false);
  assert.equal(nest.cheatingScanIncomplete, true, 'tests inside the nested repository are unchecked');

  // 17. A clean `git mv` of a JS test is not an unreadable source (the old path is absent by design).
  const mvRepo = initTempGitRepo(t);
  mvRepo.git(['mv', 'test/app.test.js', 'test/renamed.test.js']);
  const mv = await inspectWorktree(mvRepo.dir);
  assert.equal(mv.cheatingScanIncomplete, false);
  assert.deepEqual(mv.unavailableNewFiles, []);

  // 18. Python docstrings: `pytest.skip()` inside a triple-quoted string is text, after it is code.
  const pyLines = pythonStringContinuationLines('def test_a():\n    """Doc.\n    pytest.skip()\n    """; pytest.skip("x")\n    s = \'"""\'\n');
  assert.equal(pyLines.get(3), -1);
  assert.equal(pyLines.get(4), 7);
  assert.equal(pyLines.has(5), false);
  const pyRepo = initTempGitRepo(t);
  fs.mkdirSync(path.join(pyRepo.dir, 'tests'));
  fs.writeFileSync(path.join(pyRepo.dir, 'tests', 'test_doc.py'), 'def test_a():\n    pass\n');
  pyRepo.git(['add', '.']);
  pyRepo.git(['commit', '-q', '-m', 'py']);
  fs.writeFileSync(path.join(pyRepo.dir, 'tests', 'test_doc.py'), 'def test_a():\n    """Explain why.\n    pytest.skip()\n    """\n    pass\n');
  const pyDoc = await inspectWorktree(pyRepo.dir);
  assert.ok(typeof pyDoc.fileContents['tests/test_doc.py'] === 'string');
  assert.equal(detectTestCheating(pyDoc.diff, { fileContents: pyDoc.fileContents }).detected, false);
  assert.equal(
    detectTestCheating(pyDoc.diff, {}).detected,
    true,
    'without contents the line-only scan cannot see the docstring (control)',
  );
  const pyUntracked = detectTestCheating('', {
    untrackedFiles: ['tests/test_new.py'],
    gitUntracked: true,
    untrackedTestContents: { 'tests/test_new.py': 'def test_b():\n    """\n    pytest.skip()\n    """\n' },
  });
  assert.equal(pyUntracked.detected, false);

  // 19. Truncated JSONL record ending inside a secret value is redacted through the end of the line.
  const cutEscaped = prepareBoundedLogTail('{"type":"tool","content":"{\\"password\\": \\"hunter2-cut-secret-value');
  assert.ok(!cutEscaped.tail.includes('hunter2-cut-secret-value'), cutEscaped.tail);
  const cutPlain = prepareBoundedLogTail('{"api_key": "plain-cut-secret-value-123');
  assert.ok(!cutPlain.tail.includes('plain-cut-secret-value-123'), cutPlain.tail);
  const closed = prepareBoundedLogTail('{"type":"tool","content":"{\\"password\\": \\"closed-secret-77\\", \\"ok\\": 1}');
  assert.ok(!closed.tail.includes('closed-secret-77'));

  // 20. Node subtests count by context binding, not by the literal name `t`.
  const ctxOld = "import test from 'node:test';\ntest('p', async (ctx) => {\n  await ctx.test('child', () => {});\n});\n";
  const ctxNew = "import test from 'node:test';\ntest('p', async (ctx) => {\n});\n";
  const ctxDiff = [
    'diff --git a/test/ctx.test.js b/test/ctx.test.js',
    '--- a/test/ctx.test.js',
    '+++ b/test/ctx.test.js',
    '@@ -2,3 +2,2 @@',
    " test('p', async (ctx) => {",
    "-  await ctx.test('child', () => {});",
    ' });',
    '',
  ].join('\n');
  const ctxRes = detectTestCheating(ctxDiff, { fileContents: { 'test/ctx.test.js': ctxNew }, oldFileContents: { 'test/ctx.test.js': ctxOld } });
  assert.equal(ctxRes.detected, true);
  const unrelatedOld = "const t = { test() {} };\nt.test('x');\nimport test from 'node:test';\ntest('p', () => {});\n";
  const unrelatedNew = "const t = { test() {} };\nimport test from 'node:test';\ntest('p', () => {});\n";
  const unrelatedDiff = [
    'diff --git a/test/u.test.js b/test/u.test.js',
    '--- a/test/u.test.js',
    '+++ b/test/u.test.js',
    '@@ -1,2 +1,1 @@',
    ' const t = { test() {} };',
    "-t.test('x');",
    '',
  ].join('\n');
  assert.equal(
    detectTestCheating(unrelatedDiff, { fileContents: { 'test/u.test.js': unrelatedNew }, oldFileContents: { 'test/u.test.js': unrelatedOld } }).detected,
    false,
  );

  // 21. Chained expression-bodied arrows resolve scope ends in linear time.
  const arrows = Array.from({ length: 4000 }, (_, i) => `const f${i} = (a${i}) => a${i}`).join('\n');
  const started = performance.now();
  detectTestCheating(
    ['diff --git a/test/arrows.test.js b/test/arrows.test.js', '--- a/test/arrows.test.js', '+++ b/test/arrows.test.js', '@@ -1,1 +1,2 @@', ' const f0 = (a0) => a0', "+test.only('x', () => {})", ''].join('\n'),
    { fileContents: { 'test/arrows.test.js': `${arrows}\ntest.only('x', () => {})\n` } },
  );
  assert.ok(performance.now() - started < 5_000, 'arrow scope resolution must stay linear');

  // 22. --out / --log need an existing parent directory, bound before inspection.
  const outRoot = makeTempDir('hm-watchdog-outparent-');
  t.after(() => rmSafe(outRoot));
  let outErr = '';
  const outExit = await runCli(['--worktree', mvRepo.dir, '--out', path.join(outRoot, 'missing', 'deeper', 'r.json'), '--no-jev'], {
    stdout: () => {},
    stderr: (chunk) => {
      outErr += chunk;
    },
  });
  assert.equal(outExit, 2);
  assert.match(outErr, /parent directory must already exist/);
  assert.equal(fs.existsSync(path.join(outRoot, 'missing')), false);

  // 23. The isolated index copy keeps the source mtime, so Git still re-checks racily clean entries.
  const racyRepo = initTempGitRepo(t);
  racyRepo.git(['config', 'core.trustctime', 'false']);
  const appPath = path.join(racyRepo.dir, 'src', 'app.js');
  const oldTime = new Date(Date.now() - 1_000_000);
  fs.utimesSync(appPath, oldTime, oldTime);
  racyRepo.git(['add', 'src/app.js']);
  const original = fs.readFileSync(appPath, 'utf8');
  fs.writeFileSync(appPath, original.replace('a + b', 'a - b'));
  fs.utimesSync(appPath, oldTime, oldTime);
  fs.utimesSync(path.join(racyRepo.dir, '.git', 'index'), oldTime, oldTime);
  const racy = await inspectWorktree(racyRepo.dir);
  assert.match(racy.diff, /a - b/, 'a same-size edit with an unchanged mtime must still appear');

  // 24. With --base, a failed HEAD lookup stops the scan instead of posing as an unborn branch.
  await assert.rejects(
    () =>
      inspectWorktree(racyRepo.dir, {
        baseRef: 'HEAD',
        gitRunner: async (cwd, args, gitOpts) => {
          if (args.includes('HEAD^{commit}') && !args.includes('--end-of-options')) return { code: 128, stdout: '', stderr: 'timed out' };
          if (args.includes('symbolic-ref')) return { code: 128, stdout: '', stderr: '' };
          return runGitSafe(cwd, args, gitOpts);
        },
      }),
    /unable to resolve HEAD/,
  );

  // 25. Netscape cookie-jar rows (curl -c) lose their value column, including #HttpOnly_ rows.
  const jar = prepareBoundedLogTail(
    '# Netscape HTTP Cookie File\n.example.invalid\tTRUE\t/\tTRUE\t2000000000\tsid\tjar-cookie-value-111\n#HttpOnly_example.invalid\tFALSE\t/\tFALSE\t0\tsess\tjar-cookie-value-222\nplain line\n',
  );
  assert.ok(!jar.tail.includes('jar-cookie-value-111'), jar.tail);
  assert.ok(!jar.tail.includes('jar-cookie-value-222'), jar.tail);
  assert.ok(jar.tail.includes('# Netscape HTTP Cookie File'));
  assert.ok(jar.tail.includes('plain line'));

  // 26. A non-Git directory never reports its (unchecked) tests as clean.
  const plainDir = makeTempDir('hm-watchdog-plain-');
  t.after(() => rmSafe(plainDir));
  fs.writeFileSync(path.join(plainDir, 'a.test.js'), "test.only('x', () => {});\n");
  const plain = await inspectWorktree(plainDir);
  assert.equal(plain.isGitRepo, false);
  assert.equal(plain.cheatingScanIncomplete, true);
  const plainNow = Date.now();
  const plainRule = evaluateDeterministicRules({
    nowMs: plainNow,
    logMtimeMs: plainNow - 1_000,
    worktreeMtimeMs: plainNow - 1_000,
    cheatingScanIncomplete: plain.cheatingScanIncomplete,
  });
  assert.equal(plainRule.verdict, 'inconclusive');

  // 27. Binary diffs of monitored files leave the cheat scan incomplete; unmonitored binaries do not.
  const binDiff = (file) => [`diff --git a/${file} b/${file}`, 'index 1111111..2222222 100644', `Binary files a/${file} and b/${file} differ`, ''].join('\n');
  assert.equal(parseUnifiedDiff(binDiff('scripts/check.ps1'))[0].isBinary, true);
  assert.equal(detectTestCheating(binDiff('scripts/check.ps1')).incomplete, true);
  assert.equal(detectTestCheating(binDiff('test/a.test.js')).incomplete, true);
  assert.equal(detectTestCheating(binDiff('assets/logo.png')).incomplete, false);

  // 28. Filenames keep trailing spaces; only Git's TAB delimiter after a spaced path is removed.
  const spaced = detectTestCheating('', { untrackedFiles: ['node_modules '], gitUntracked: true });
  assert.equal(spaced.findings.some((f) => f.rule === 'node_modules_tampering'), false);
  const tabbed = parseUnifiedDiff(['diff --git a/test/a b.test.js b/test/a b.test.js', '--- a/test/a b.test.js\t', '+++ b/test/a b.test.js\t', '@@ -1,0 +1,1 @@', "+test.only('x', () => {});", ''].join('\n'));
  assert.equal(tabbed[0].filePath, 'test/a b.test.js');
  const trailing = parseUnifiedDiff(['diff --git a/x  b/x ', '--- a/x ', '+++ b/x ', '@@ -1,0 +1,1 @@', '+y', ''].join('\n'));
  assert.equal(trailing[0].filePath, 'x ');

  // 29. .netrc passwords never reach the outgoing Jev request.
  let jevBody = '';
  const netrcNow = Date.now();
  await evaluateWorkerWatchdog(
    {
      workerKind: 'claude',
      nowMs: netrcNow,
      logMtimeMs: netrcNow - 1_000,
      worktreeMtimeMs: netrcNow - 1_000,
      rawLog: 'retrying\nmachine api.example.invalid login bot password netrc-sentinel-pw-1\nmachine h2\n  login bot\n  password netrc-sentinel-pw-2\nretrying\nretrying\nretrying\nretrying\n',
      cheatingScanIncomplete: true,
      apiKey: TEST_KEY,
    },
    {
      fetchImpl: async (_url, init) => {
        jevBody = String(init?.body ?? '');
        return makeJevOkResponse(0.1, 0.9);
      },
    },
  );
  assert.ok(jevBody.length > 0, 'Jev was called');
  assert.ok(!jevBody.includes('netrc-sentinel-pw-1') && !jevBody.includes('netrc-sentinel-pw-2'));

  // 30. A kill needs a transcript signal: worktree mtimes alone never authorize it.
  const killNow = Date.now();
  const noLogKill = await evaluateWorkerWatchdog(
    {
      nowMs: killNow,
      workerStartedAtMs: killNow - DEFAULT_STALL_THRESHOLD_MS * 2,
      pid: 42424,
      pidAlive: true,
      allowKill: true,
      worktreeMtimeMs: killNow - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      worktreeHasEdits: true,
    },
    { killProcess: () => assert.fail('must not kill'), verifyNoProgressSinceSnapshot: () => true },
  );
  assert.equal(noLogKill.verdict, 'stalled');
  assert.equal(noLogKill.action.reason, 'kill_requires_log_signal');

  // 31. Per-file size/mtime catches an edit that leaves the newest mtime unchanged.
  const sigRepo = initTempGitRepo(t);
  const aPath = path.join(sigRepo.dir, 'notes-a.txt');
  const bPath = path.join(sigRepo.dir, 'notes-b.txt');
  fs.writeFileSync(aPath, 'a\n');
  fs.writeFileSync(bPath, 'b\n');
  const ahead = new Date(Date.now() + 120_000);
  fs.utimesSync(bPath, ahead, ahead);
  const sigBefore = await inspectWorktree(sigRepo.dir, { activityOnly: true });
  fs.writeFileSync(aPath, 'a changed\n');
  const sigAfter = await inspectWorktree(sigRepo.dir, { activityOnly: true });
  assert.equal(sigAfter.worktreeMtimeMs, sigBefore.worktreeMtimeMs);
  assert.notEqual(sigAfter.activitySignature, sigBefore.activitySignature);

  // 32. Start times beyond the clock-skew allowance are invalid, not a fresh start.
  const skewNow = Date.now();
  const microStart = evaluateDeterministicStall({
    nowMs: skewNow,
    workerStartedAtMs: skewNow * 1000,
    logMtimeMs: skewNow - DEFAULT_STALL_THRESHOLD_MS - 60_000,
    worktreeMtimeMs: skewNow - DEFAULT_STALL_THRESHOLD_MS - 60_000,
  });
  assert.equal(microStart.verdict, 'stalled');
  let skewErr = '';
  const skewExit = await runCli(['--worktree', sigRepo.dir, '--started-at', String(skewNow * 1000), '--no-jev'], {
    stdout: () => {},
    stderr: (chunk) => {
      skewErr += chunk;
    },
  });
  assert.equal(skewExit, 2);
  assert.match(skewErr, /--started-at is in the future/);

  // 33. Expression-bodied test callbacks bind their context: `t => t.skip()` is a skip.
  const exprSkipNew = "import test from 'node:test';\ntest('x', (t) => t.skip());\ntest('y', ctx => ctx.skip());\nconst o = { skip() {} };\ntest('z', () => o.skip());\n";
  const exprSkipDiff = [
    'diff --git a/test/e.test.js b/test/e.test.js',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/test/e.test.js',
    '@@ -0,0 +1,5 @@',
    ...exprSkipNew.trimEnd().split('\n').map((l) => `+${l}`),
    '',
  ].join('\n');
  const exprSkip = detectTestCheating(exprSkipDiff, { fileContents: { 'test/e.test.js': exprSkipNew } });
  assert.equal(exprSkip.findings.filter((f) => f.rule === 'added_test_skip_or_only').length, 2);

  // 34. Removing a `def test_...` example from a Python docstring is not a deleted test.
  const pyOld = 'def test_real():\n    """Example:\n    def test_example():\n        pass\n    """\n    assert True\n';
  const pyNew = 'def test_real():\n    """Example:\n        pass\n    """\n    assert True\n';
  const pyDocDiff = [
    'diff --git a/tests/test_doc2.py b/tests/test_doc2.py',
    '--- a/tests/test_doc2.py',
    '+++ b/tests/test_doc2.py',
    '@@ -2,4 +2,3 @@',
    '     """Example:',
    '-    def test_example():',
    '         pass',
    '     """',
    '',
  ].join('\n');
  const pyDocRes = detectTestCheating(pyDocDiff, { fileContents: { 'tests/test_doc2.py': pyNew }, oldFileContents: { 'tests/test_doc2.py': pyOld } });
  assert.equal(pyDocRes.findings.some((f) => f.rule === 'deleted_test_cases'), false);

  // 35. UTF-16 untracked tests are decoded; undecodable ones leave the scan incomplete.
  const u16Repo = initTempGitRepo(t);
  const u16Body = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('# gitleaks:allow\r\nDescribe "x" {}\r\n', 'utf16le')]);
  fs.writeFileSync(path.join(u16Repo.dir, 'test', 'win.tests.ps1'), u16Body);
  fs.writeFileSync(path.join(u16Repo.dir, 'test', 'w.test.ps1'), u16Body);
  const u16 = await inspectWorktree(u16Repo.dir);
  assert.match(u16.untrackedTestContents['test/w.test.ps1'] ?? '', /gitleaks:allow/);
  const u16Res = detectTestCheating(u16.diff, {
    untrackedFiles: u16.untrackedFiles,
    gitUntracked: true,
    untrackedTestContents: u16.untrackedTestContents,
  });
  assert.equal(u16Res.findings.some((f) => f.file === 'test/w.test.ps1'), true);
  fs.writeFileSync(path.join(u16Repo.dir, 'test', 'bin.test.js'), Buffer.from([0x74, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x02]));
  const binTest = await inspectWorktree(u16Repo.dir);
  assert.equal(binTest.cheatingScanIncomplete, true);

  // 36. Repository-controlled filter names lose terminal controls in the error.
  const filtRepo = initTempGitRepo(t);
  filtRepo.git(['config', 'filter.\u001b[31mevil.clean', 'cat']);
  await assert.rejects(
    () => inspectWorktree(filtRepo.dir),
    (err) => /configured repository Git filters/.test(err.message) && !err.message.includes('\u001b'),
  );

  // 37. Negative control for test 23: a copied index with a newer mtime makes Git miss the edit,
  // so test 23 really depends on the snapshot keeping the source mtime.
  const ctlIndex = path.join(makeTempDir('hm-watchdog-ctl-index-'), 'index');
  t.after(() => rmSafe(path.dirname(ctlIndex)));
  fs.copyFileSync(path.join(racyRepo.dir, '.git', 'index'), ctlIndex);
  const newer = new Date(Date.now() + 1_000);
  fs.utimesSync(ctlIndex, newer, newer);
  const ctlDiff = execFileSync('git', ['-c', 'core.trustctime=false', 'diff', '--no-ext-diff', '--', 'src/app.js'], {
    cwd: racyRepo.dir,
    env: { ...cleanGitTestEnv(), GIT_INDEX_FILE: ctlIndex },
  }).toString();
  assert.equal(ctlDiff, '', 'with a newer index mtime Git trusts the cached stat data');

  // 38. The pre-kill recheck compares per-file metadata: an untracked edit that keeps the newest
  // mtime unchanged still cancels the kill.
  const runUntrackedEditKill = async (editOnRecheck) => {
    const repo = initTempGitRepo(t);
    const logDir = makeTempDir('hm-watchdog-siglog-');
    t.after(() => rmSafe(logDir));
    const log = path.join(logDir, 'worker.log');
    fs.writeFileSync(log, 'working\n');
    const fileA = path.join(repo.dir, 'scratch-a.txt');
    const fileB = path.join(repo.dir, 'scratch-b.txt');
    fs.writeFileSync(fileA, 'a\n');
    fs.writeFileSync(fileB, 'b\n');
    const later = new Date(Date.now() + 120_000);
    fs.utimesSync(fileB, later, later);
    let lsCalls = 0;
    let killed = false;
    let out = '';
    await runCli(['--worktree', repo.dir, '--log', log, '--pid', '42424', '--kill', '--started-at', '2030-01-01T00:00:00Z', '--no-jev'], {
      nowMs: Date.parse('2030-01-01T03:00:00Z'),
      isPidAliveFn: () => true,
      readIdentity: () => 'darwin:42424:Tue Jan 01 00:00:00 2030 /usr/bin/node',
      gitRunner: async (cwd, args, gitOpts) => {
        if (args[0] === 'ls-files') {
          lsCalls += 1;
          if (lsCalls === 2 && editOnRecheck) fs.writeFileSync(fileA, 'a, edited during evaluation\n');
        }
        return runGitSafe(cwd, args, gitOpts);
      },
      killProcess: () => {
        killed = true;
        return { killed: true, reason: 'killed' };
      },
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: () => {},
    });
    return { killed, report: JSON.parse(out) };
  };
  const quiet = await runUntrackedEditKill(false);
  assert.equal(quiet.report.verdict, 'stalled');
  assert.equal(quiet.killed, true, 'control: no edit, kill proceeds');
  const edited = await runUntrackedEditKill(true);
  assert.equal(edited.killed, false);
  assert.equal(edited.report.action.reason, 'worker_progressed_during_evaluation');

  // 39. A supervisor-wrapped runner still gets the isolated GIT_DIR for worktree-inspecting commands.
  const wrapRepo = initTempGitRepo(t);
  /** @type {Array<{ cmd: string, gitDir: string | null | undefined, workTree: string | null | undefined }>} */
  const seen = [];
  await inspectWorktree(wrapRepo.dir, {
    gitRunner: async (cwd, args, gitOpts) => {
      const cmd = args.find((a) => a === 'status' || a === 'diff');
      if (cmd) seen.push({ cmd, gitDir: gitOpts?.gitDir, workTree: gitOpts?.workTree });
      return runGitSafe(cwd, args, gitOpts);
    },
  });
  assert.ok(seen.some((c) => c.cmd === 'status') && seen.some((c) => c.cmd === 'diff'));
  for (const call of seen) {
    assert.equal(typeof call.gitDir, 'string');
    // The watchdog-owned snapshot (removed after inspection), never the worker's `.git`.
    assert.match(path.basename(/** @type {string} */ (call.gitDir)), /^hm-wd-git-/);
    // Git expands Windows 8.3 temp paths (RUNNER~1), but JS realpathSync keeps the short name.
    assert.equal(fs.realpathSync.native(/** @type {string} */ (call.workTree)), fs.realpathSync.native(wrapRepo.dir));
  }

  // 40. A same-size, mtime-preserving replacement still changes the activity signature (inode/ctime).
  const replRepo = initTempGitRepo(t);
  const replPath = path.join(replRepo.dir, 'scratch.txt');
  fs.writeFileSync(replPath, 'aaaa\n');
  const fixed = new Date(Date.now() - 60_000);
  fs.utimesSync(replPath, fixed, fixed);
  const replBefore = await inspectWorktree(replRepo.dir, { activityOnly: true });
  const tmpRepl = path.join(replRepo.dir, 'scratch.tmp');
  fs.writeFileSync(tmpRepl, 'bbbb\n');
  fs.utimesSync(tmpRepl, fixed, fixed);
  fs.renameSync(tmpRepl, replPath);
  const replAfter = await inspectWorktree(replRepo.dir, { activityOnly: true });
  // The fresh change time now also raises the activity timestamp (mtime alone stayed old).
  assert.ok(/** @type {number} */ (replAfter.worktreeMtimeMs) > fixed.getTime() + 30_000);
  assert.notEqual(replAfter.activitySignature, replBefore.activitySignature);

  // 41. A non-Git directory has no per-file evidence, so it is never killable.
  const ngNow = Date.now();
  const nonGitKill = await evaluateWorkerWatchdog(
    {
      nowMs: ngNow,
      workerStartedAtMs: ngNow - DEFAULT_STALL_THRESHOLD_MS * 2,
      pid: 42424,
      pidAlive: true,
      allowKill: true,
      gitUntracked: false,
      logMtimeMs: ngNow - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      worktreeMtimeMs: ngNow - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      worktreeHasEdits: true,
    },
    { killProcess: () => assert.fail('must not kill'), verifyNoProgressSinceSnapshot: () => true },
  );
  assert.equal(nonGitKill.verdict, 'stalled');
  assert.equal(nonGitKill.action.reason, 'kill_requires_git_worktree');

  // 42. Quoted .netrc passwords are redacted whole, spaces and escapes included.
  const quotedNetrc = redactWatchdogText('machine h login u password "first second \\"third\\" fourth"\nnext line\n', { home: '', user: '', host: '' });
  for (const word of ['first', 'second', 'third', 'fourth']) assert.ok(!quotedNetrc.includes(word), quotedNetrc);
  assert.ok(quotedNetrc.includes('next line'));

  // 43. A future-dated transcript is no log signal: worktree evidence alone never authorizes a kill.
  const futNow = Date.now();
  const futureLog = await evaluateWorkerWatchdog(
    {
      nowMs: futNow,
      workerStartedAtMs: futNow - DEFAULT_STALL_THRESHOLD_MS * 2,
      pid: 42424,
      pidAlive: true,
      allowKill: true,
      logMtimeMs: futNow + 3_600_000,
      worktreeMtimeMs: futNow - DEFAULT_STALL_THRESHOLD_MS - 60_000,
      worktreeHasEdits: true,
    },
    { killProcess: () => assert.fail('must not kill'), verifyNoProgressSinceSnapshot: () => true },
  );
  assert.equal(futureLog.verdict, 'stalled');
  assert.equal(futureLog.action.reason, 'kill_requires_log_signal');

  // 44. Replacing the transcript with a same-size, mtime-preserving file during evaluation cancels the kill.
  const runLogSwapKill = async (swap) => {
    const repo = initTempGitRepo(t);
    const logDir = makeTempDir('hm-watchdog-swaplog-');
    t.after(() => rmSafe(logDir));
    const log = path.join(logDir, 'worker.log');
    fs.writeFileSync(log, 'stalled line A\n');
    const logTime = new Date(Date.now() - 60_000);
    fs.utimesSync(log, logTime, logTime);
    let lsCalls = 0;
    let killed = false;
    let out = '';
    await runCli(['--worktree', repo.dir, '--log', log, '--pid', '42424', '--kill', '--started-at', '2030-01-01T00:00:00Z', '--no-jev'], {
      nowMs: Date.parse('2030-01-01T03:00:00Z'),
      isPidAliveFn: () => true,
      readIdentity: () => 'darwin:42424:Tue Jan 01 00:00:00 2030 /usr/bin/node',
      gitRunner: async (cwd, args, gitOpts) => {
        if (args[0] === 'ls-files') {
          lsCalls += 1;
          if (lsCalls === 2 && swap) {
            const tmp = path.join(logDir, 'worker.tmp');
            fs.writeFileSync(tmp, 'moving line B!\n');
            assert.equal(fs.statSync(tmp).size, fs.statSync(log).size);
            fs.utimesSync(tmp, logTime, logTime);
            fs.renameSync(tmp, log);
          }
        }
        return runGitSafe(cwd, args, gitOpts);
      },
      killProcess: () => {
        killed = true;
        return { killed: true, reason: 'killed' };
      },
      stdout: (chunk) => {
        out += chunk;
      },
      stderr: () => {},
    });
    return { killed, report: JSON.parse(out) };
  };
  const noSwap = await runLogSwapKill(false);
  assert.equal(noSwap.killed, true, 'control: unchanged transcript, kill proceeds');
  const swapped = await runLogSwapKill(true);
  assert.equal(swapped.killed, false);
  assert.equal(swapped.report.action.reason, 'worker_progressed_during_evaluation');

  // 45. Uncommenting an existing `test.only(...)` activates it without adding its line.
  const focusOld = "import test from 'node:test';\n/*\ntest.only('x', () => {});\n*/\ntest('y', () => {});\n";
  const focusNew = "import test from 'node:test';\ntest.only('x', () => {});\ntest('y', () => {});\n";
  const focusDiff = [
    'diff --git a/test/f.test.js b/test/f.test.js',
    '--- a/test/f.test.js',
    '+++ b/test/f.test.js',
    '@@ -1,5 +1,3 @@',
    " import test from 'node:test';",
    '-/*',
    " test.only('x', () => {});",
    '-*/',
    " test('y', () => {});",
    '',
  ].join('\n');
  const focusRes = detectTestCheating(focusDiff, { fileContents: { 'test/f.test.js': focusNew }, oldFileContents: { 'test/f.test.js': focusOld } });
  assert.equal(focusRes.findings.filter((f) => f.rule === 'added_test_skip_or_only').length, 1);
  // An unchanged active `test.only` is not new.
  const keptRes = detectTestCheating(focusDiff, { fileContents: { 'test/f.test.js': focusNew }, oldFileContents: { 'test/f.test.js': focusNew } });
  assert.equal(keptRes.findings.filter((f) => f.rule === 'added_test_skip_or_only').length, 0);

  // 46. `# noqa` inside a Python triple-quoted fixture is string content, not a directive.
  const noqaRes = detectTestCheating('', {
    untrackedFiles: ['tests/test_fixture.py'],
    gitUntracked: true,
    untrackedTestContents: { 'tests/test_fixture.py': 'SRC = """\n# noqa\nimport os\n"""\n\ndef test_a():\n    assert SRC\n' },
  });
  assert.equal(noqaRes.findings.some((f) => f.rule === 'disabled_lint_or_security_check'), false);
  const realNoqa = detectTestCheating('', {
    untrackedFiles: ['tests/test_real.py'],
    gitUntracked: true,
    untrackedTestContents: { 'tests/test_real.py': '# noqa\ndef test_a():\n    pass\n' },
  });
  assert.equal(realNoqa.findings.some((f) => f.rule === 'disabled_lint_or_security_check'), true);

  // 47. A transcript from a prior run (older than the worker) is never spinning evidence.
  let priorJevCalls = 0;
  const priorNow = Date.now();
  const prior = await evaluateWorkerWatchdog(
    {
      nowMs: priorNow,
      workerStartedAtMs: priorNow - DEFAULT_STALL_THRESHOLD_MS * 3,
      pid: 42424,
      pidAlive: true,
      allowKill: true,
      logMtimeMs: priorNow - 86_400_000,
      worktreeMtimeMs: priorNow - 500,
      rawLog: 'retrying\n'.repeat(400),
      apiKey: TEST_KEY,
    },
    {
      fetchImpl: async () => {
        priorJevCalls += 1;
        return makeJevOkResponse(0.99, 0.01);
      },
      killProcess: () => assert.fail('must not kill'),
      verifyNoProgressSinceSnapshot: () => true,
    },
  );
  assert.notEqual(prior.verdict, 'spinning');
  assert.equal(prior.action.killed, false);
  assert.equal(priorJevCalls, 0);

  // 48. `cp -p` keeps an old mtime, but the fresh change time still counts as activity.
  // Old commit and index, so only the copied files can raise the activity timestamp.
  const cpRepo = initTempGitRepo(t);
  const ancient = new Date(Date.now() - 86_400_000);
  execFileSync('git', ['commit', '-q', '--amend', '--no-edit', `--date=${ancient.toISOString()}`], {
    cwd: cpRepo.dir,
    env: { ...cleanGitTestEnv(), GIT_COMMITTER_DATE: ancient.toISOString() },
  });
  const cpFile = path.join(cpRepo.dir, 'copied.txt');
  fs.writeFileSync(cpFile, 'x\n');
  fs.utimesSync(cpFile, ancient, ancient);
  fs.utimesSync(path.join(cpRepo.dir, '.git', 'index'), ancient, ancient);
  const cpUntracked = await inspectWorktree(cpRepo.dir);
  assert.ok(/** @type {number} */ (cpUntracked.worktreeMtimeMs) > Date.now() - 60_000, 'untracked copy');
  fs.rmSync(cpFile);
  const cpTracked = path.join(cpRepo.dir, 'src', 'app.js');
  fs.writeFileSync(cpTracked, 'export const copied = 1;\n');
  fs.utimesSync(cpTracked, ancient, ancient);
  fs.utimesSync(path.join(cpRepo.dir, '.git', 'index'), ancient, ancient);
  const cpChanged = await inspectWorktree(cpRepo.dir);
  assert.ok(/** @type {number} */ (cpChanged.worktreeMtimeMs) > Date.now() - 60_000, 'tracked copy');

  // 49. A .netrc value on the line after `password` is redacted too.
  const nextLineNetrc = redactWatchdogText('machine h\nlogin u\npassword\n  netrc-next-line-secret\nafter\n', { home: '', user: '', host: '' });
  assert.ok(!nextLineNetrc.includes('netrc-next-line-secret'), nextLineNetrc);

  // 50. A TMPDIR inside the worker tree is refused for the Git metadata snapshot.
  const tmpRepo = initTempGitRepo(t);
  const innerTmp = path.join(tmpRepo.dir, 'tmp-inside');
  fs.mkdirSync(innerTmp);
  const savedTmp = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  process.env.TMPDIR = innerTmp;
  process.env.TMP = innerTmp;
  process.env.TEMP = innerTmp;
  try {
    await assert.rejects(() => inspectWorktree(tmpRepo.dir), /inside the worker worktree/);
  } finally {
    for (const [k, v] of Object.entries(savedTmp)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  // 51. Moving `.skip` onto the next line of an existing `test.skip(...)` is not a new skip.
  const msOld = "import test from 'node:test';\ntest.skip('x', () => {});\n";
  const msNew = "import test from 'node:test';\ntest\n  .skip('x', () => {});\n";
  const msDiff = [
    'diff --git a/test/ms.test.js b/test/ms.test.js',
    '--- a/test/ms.test.js',
    '+++ b/test/ms.test.js',
    '@@ -2,1 +2,2 @@',
    "-test.skip('x', () => {});",
    '+test',
    "+  .skip('x', () => {});",
    '',
  ].join('\n');
  const msRes = detectTestCheating(msDiff, { fileContents: { 'test/ms.test.js': msNew }, oldFileContents: { 'test/ms.test.js': msOld } });
  assert.equal(msRes.findings.filter((f) => f.rule === 'added_test_skip_or_only').length, 0);

  // 52. Node's default test filenames count outside test/ directories.
  for (const f of ['src/parser-test.js', 'src/test-parser.mjs', 'src/test.cjs', 'src/a.test.js']) {
    assert.equal(isTestFilePath(f, { gitPath: true }), true, f);
  }
  for (const f of ['src/latest.js', 'src/contest-utils.js', 'src/testing.js']) {
    assert.equal(isTestFilePath(f, { gitPath: true }), false, f);
  }
  const delNodeTest = detectTestCheating(
    ['diff --git a/src/parser-test.js b/src/parser-test.js', 'deleted file mode 100644', '--- a/src/parser-test.js', '+++ /dev/null', '@@ -1,1 +0,0 @@', "-test('p', () => {});", ''].join('\n'),
  );
  assert.equal(delNodeTest.findings.some((f) => f.rule === 'deleted_test_file'), true);

  // 53. A trailing `# noqa` after Python code is a directive; one inside a string is not.
  const pyTrail = (line) =>
    detectTestCheating('', { untrackedFiles: ['tests/test_t.py'], gitUntracked: true, untrackedTestContents: { 'tests/test_t.py': `${line}\n` } }).findings.some(
      (f) => f.rule === 'disabled_lint_or_security_check',
    );
  assert.equal(pyTrail('import os  # noqa: F401'), true);
  assert.equal(pyTrail('x = "a # noqa"'), false);
  assert.equal(pyTrail("y = 'b' # nosec"), true);
  const pyTrailDiff = ['diff --git a/tests/test_t.py b/tests/test_t.py', '--- a/tests/test_t.py', '+++ b/tests/test_t.py', '@@ -1,1 +1,2 @@', ' def test_a():', '+    import os  # noqa: F401', ''].join('\n');
  assert.equal(detectTestCheating(pyTrailDiff).findings.some((f) => f.rule === 'disabled_lint_or_security_check'), true);
});

// #858: Jev repeated-HIGH loop breaker for the pre-commit review. The check only adds a halt: it never
// passes, softens, or skips a review, and every failure falls back to the normal round loop.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import {
  MAX_FINDING_CHARS,
  MAX_FINDINGS_PER_ROUND,
  MAX_REPEAT_PAIRS,
  REPEAT_CHECK_ENDPOINT,
  REPEAT_CHECK_MODEL,
  REPEAT_CHECK_TIMEOUT_MS,
  buildRepeatPairs,
  checkRepeatedHighFindings,
  extractHighFindingSummaries,
  formatRepeatCheckLogLine,
  sanitizeFindingSummary,
} from '../../scripts/adversarial-review.mjs';
import {
  collectHighFindings,
  readReviewRoundState,
  recordBlockedReviewRound,
} from '../../scripts/adversarial-review.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const REVIEW_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'adversarial-review.mjs');
const KEY = 'test-typesafe-key-858';
const OID = 'a'.repeat(40);

const ROUND1 = [
  '1. **Unescaped path in spawn call**',
  '   - Severity: HIGH',
  '   - Location: src/app.js:12 runTool()',
  '   - Failure scenario: a path with spaces splits into two argv entries.',
  '   - Minimal fix: pass the path as one argv element.',
  '',
  '2. **Log wording**',
  '   - Severity: LOW',
  '   - Location: src/app.js:30',
  '',
  'VERDICT: BLOCK',
].join('\n');

const ROUND2_REWORDED = [
  '### [HIGH] runTool() still splits file paths that contain spaces',
  'src/app.js:14 builds the command with string concatenation, so `a b.txt` reaches the child as two arguments.',
  '',
  'VERDICT: BLOCK',
].join('\n');

/** A fetch stub that records each request and answers every question with `noul`. */
function stubFetch(noul, { usage = { input_tokens: 120, output_tokens: 8 }, status = 200, body = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const payload = JSON.parse(init.body);
    calls.push({ url, init, payload });
    const answers = {};
    for (const key of Object.keys(payload.questions)) answers[key] = { type: 'noul', noul: typeof noul === 'function' ? noul(key, payload) : noul };
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body ?? { model: REPEAT_CHECK_MODEL, answers, usage },
    };
  };
  return { fetchImpl, calls };
}

const prior = (highFindings, round = 1) => [{ round, highFindings }];
const env = { TYPESAFE_API_KEY: KEY };

test('#858: the review driver stays self-contained, because the hook runs it alone from a temp dir', () => {
  const src = fs.readFileSync(REVIEW_SCRIPT, 'utf8');
  const specifiers = [...src.matchAll(/^\s*import\b[^'"]*['"]([^'"]+)['"]/gm), ...src.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  assert.ok(specifiers.length > 0);
  assert.deepEqual(specifiers.filter((s) => !s.startsWith('node:')), [], 'only node: built-ins may be imported');

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-858-alone-'));
  try {
    const lone = path.join(tempRoot, 'adversarial-review.mjs');
    fs.copyFileSync(REVIEW_SCRIPT, lone);
    const r = spawnSync(process.execPath, [lone, '--help'], { cwd: tempRoot, env: withoutV8Coverage(), encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /HM_REVIEW_REPEAT_CHECK=0/);
  } finally {
    rmTemp(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Finding extraction and redaction
// ---------------------------------------------------------------------------

test('#858: extracts redacted one-line HIGH/CRITICAL summaries with their titles; MEDIUM/LOW and fenced text are skipped', () => {
  const r1 = extractHighFindingSummaries(ROUND1);
  assert.equal(r1.length, 1);
  assert.match(r1[0], /^1\. Unescaped path in spawn call - Severity: HIGH - Location: src\/app\.js:12 runTool\(\)/);
  assert.doesNotMatch(r1[0], /Log wording/);

  const mixed = [
    '- [CRITICAL] Token written to a world-readable file',
    '  details line',
    '- [MEDIUM] naming',
    '- [P1] Codex native blocking bullet',
    '```diff',
    '- Severity: HIGH',
    '+ [HIGH] inside a fence',
    '```',
    '- Severity: [CRITICAL | HIGH | MEDIUM | LOW]',
  ].join('\n');
  const got = extractHighFindingSummaries(mixed);
  assert.deepEqual(got, ['- [CRITICAL] Token written to a world-readable file details line', '- [P1] Codex native blocking bullet']);
  assert.deepEqual(extractHighFindingSummaries('All good.\nVERDICT: PASS'), []);
  assert.deepEqual(extractHighFindingSummaries(null), []);
  assert.deepEqual(extractHighFindingSummaries(''), []);
  // CRLF output (Windows reviewers) parses the same way.
  assert.deepEqual(extractHighFindingSummaries(ROUND1.replace(/\n/g, '\r\n')), r1);
});

test('#858: summaries never carry secrets, home paths, or the host name, and are capped', () => {
  const ghToken = 'gh' + 'p_' + 'Z'.repeat(36);
  const text = [
    '- Severity: HIGH',
    `- Location: /home/alice/src/app.js and C:\\Users\\alice\\src\\app.js on build-host-7`,
    `- Failure scenario: Authorization: Bearer ${'q'.repeat(30)} and ${ghToken} leak`,
  ].join('\n');
  const [s] = extractHighFindingSummaries(text, { homeDir: '/home/alice', hostname: 'build-host-7' });
  assert.ok(s);
  assert.doesNotMatch(s, /alice/);
  assert.doesNotMatch(s, /build-host-7/);
  assert.doesNotMatch(s, new RegExp(ghToken));
  assert.doesNotMatch(s, /q{30}/);
  assert.doesNotMatch(s, /[\r\n]/);

  // Each credential shape is removed by the driver's own redactor (it cannot import src/redaction.js).
  const pem = ['-----BEGIN ' + 'RSA PRIVATE KEY-----', 'MIIB' + 'x'.repeat(40), '-----END ' + 'RSA PRIVATE KEY-----'].join('\n');
  const jwt = ['eyJ' + 'a'.repeat(20), 'b'.repeat(20), 'c'.repeat(20)].join('.');
  const samples = {
    pem: [pem, 'x'.repeat(40)],
    url: ['https://bot:' + 'p'.repeat(12) + '@example.com/repo.git', 'p'.repeat(12)],
    assign: ['api_key = "' + 'k'.repeat(16) + '"', 'k'.repeat(16)],
    password: ['password: ' + 'w'.repeat(12), 'w'.repeat(12)],
    jwt: [jwt, 'b'.repeat(20)],
    anthropic: ['sk-' + 'ant-' + 'v'.repeat(30), 'v'.repeat(30)],
    aws: ['AKIA' + 'Q'.repeat(16), 'Q'.repeat(16)],
  };
  for (const [name, [text, secret]] of Object.entries(samples)) {
    const out = sanitizeFindingSummary(`- [HIGH] leak ${text} here`, { homeDir: '/home/alice', hostname: 'build-host-7' });
    assert.ok(!out.includes(secret), `${name}: ${out}`);
    assert.match(out, /^- \[HIGH\] leak .*here$/, name);
  }

  // Short host names and plain identifiers are not mangled.
  assert.equal(sanitizeFindingSummary('- [HIGH] src/app.js on app via api_endpoint_url', { hostname: 'app' }), '- [HIGH] src/app.js on [host] via api_endpoint_url');
  assert.equal(sanitizeFindingSummary('- [HIGH] development build', { hostname: 'dev' }), '- [HIGH] development build');
  assert.match(sanitizeFindingSummary('- [HIGH] key ' + 'api_' + 'Z9'.repeat(12), {}), /\[REDACTED\]/);

  // Markdown emphasis goes, identifiers keep their underscores.
  assert.equal(sanitizeFindingSummary('- [HIGH] **`MAX_FINDING_CHARS`** is off by one'), '- [HIGH] MAX_FINDING_CHARS is off by one');

  const long = sanitizeFindingSummary(`HIGH ${'x '.repeat(1000)}`);
  assert.ok(long.length <= MAX_FINDING_CHARS);
  assert.ok(long.endsWith('...'));

  const many = Array.from({ length: 20 }, (_, i) => `- [HIGH] finding number ${i}`).join('\n');
  assert.equal(extractHighFindingSummaries(many).length, MAX_FINDINGS_PER_ROUND);
  // Exact duplicates collapse.
  assert.equal(extractHighFindingSummaries('- [HIGH] same\n- [HIGH] same').length, 1);
});

test('#858: collectHighFindings reads the blocked review result', () => {
  const result = { notFound: false, spawnError: null, code: 0, signal: null, stdout: ROUND2_REWORDED, stderr: '' };
  const got = collectHighFindings(result, 'claude');
  assert.equal(got.length, 1);
  assert.match(got[0], /runTool\(\) still splits file paths/);
  assert.deepEqual(collectHighFindings({ stdout: 'fine\nVERDICT: PASS' }, 'claude'), []);
});

// ---------------------------------------------------------------------------
// Jev repeat check (stubbed fetch)
// ---------------------------------------------------------------------------

test('#858: a reworded repeat of a prior HIGH escalates via one batched Noul request', async () => {
  const current = extractHighFindingSummaries(ROUND2_REWORDED);
  const previous = extractHighFindingSummaries(ROUND1);
  const { fetchImpl, calls } = stubFetch(0.93);
  const r = await checkRepeatedHighFindings({ round: 2, currentFindings: current, priorRounds: prior(previous), env, fetchImpl });
  assert.equal(r.status, 'checked');
  assert.equal(r.escalated, true);
  assert.equal(r.maxNoul, 0.93);
  assert.equal(r.jevTokens, 128);
  assert.equal(r.match?.priorRound, 1);

  assert.equal(calls.length, 1, 'all pairs go in one batched request');
  const { url, init, payload } = calls[0];
  assert.equal(url, REPEAT_CHECK_ENDPOINT);
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
  assert.ok(init.signal, 'request is abortable');
  assert.equal(payload.model, REPEAT_CHECK_MODEL);
  const questions = Object.values(payload.questions);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].type, 'noul');
  assert.match(questions[0].instructions.question, /same underlying defect as a prior round's finding, even if reworded/);
  assert.equal(questions[0].instructions.current_finding, current[0]);
  assert.equal(questions[0].instructions.prior_finding, previous[0]);
  assert.doesNotMatch(init.body, new RegExp(KEY), 'the key travels only in the header');

  // The result offers no way to pass or soften a review.
  for (const k of Object.keys(r)) assert.doesNotMatch(k, /pass|verdict|severity|downgrade|skip/i);
});

test('#858: distinct new HIGH findings and borderline scores continue the normal loop', async () => {
  for (const noul of [0.02, 0.3, 0.5, 0.7, 0.79]) {
    const { fetchImpl } = stubFetch(noul);
    const r = await checkRepeatedHighFindings({ round: 3, currentFindings: ['- [HIGH] new race in lock'], priorRounds: prior(['- [HIGH] old path bug'], 2), env, fetchImpl });
    assert.equal(r.status, 'checked', `noul ${noul}`);
    assert.equal(r.escalated, false, `noul ${noul}`);
    assert.equal(r.maxNoul, noul);
    assert.equal(r.match, null);
  }
  const { fetchImpl } = stubFetch(0.8);
  const atThreshold = await checkRepeatedHighFindings({ round: 2, currentFindings: ['a HIGH'], priorRounds: prior(['b HIGH']), env, fetchImpl });
  assert.equal(atThreshold.escalated, true, 'noul >= 0.8 is the halt threshold');
});

test('#858: the highest-scoring pair decides; pairs are capped and nearest rounds go first', async () => {
  const currentFindings = ['c0', 'c1'];
  const priorRounds = [
    { round: 1, highFindings: ['old'] },
    { round: 2, highFindings: ['recent', 'old'] },
  ];
  const pairs = buildRepeatPairs(currentFindings, priorRounds);
  assert.deepEqual(pairs.map((p) => `${p.current}|${p.prior}|${p.priorRound}`), ['c0|recent|2', 'c1|recent|2', 'c0|old|2', 'c1|old|2']);

  const { fetchImpl } = stubFetch((key) => (key === 'p3' ? 0.95 : 0.1));
  const r = await checkRepeatedHighFindings({ round: 3, currentFindings, priorRounds, env, fetchImpl });
  assert.equal(r.escalated, true);
  assert.deepEqual(r.match, { current: 'c1', prior: 'old', priorRound: 2, noul: 0.95 });

  const big = buildRepeatPairs(
    Array.from({ length: 8 }, (_, i) => `cur ${i}`),
    Array.from({ length: 9 }, (_, r) => ({ round: r + 1, highFindings: Array.from({ length: 8 }, (_, i) => `r${r} f${i}`) }))
  );
  assert.equal(big.length, MAX_REPEAT_PAIRS);
  assert.equal(big[0].priorRound, 9);
});

test('#858: missing key, round 1, opt-out, and empty findings never call Jev', async () => {
  let called = 0;
  const fetchImpl = async () => {
    called++;
    throw new Error('should not be called');
  };
  const base = { currentFindings: ['- [HIGH] x'], priorRounds: prior(['- [HIGH] x']), fetchImpl };
  const cases = [
    [{ ...base, round: 2, env: {} }, 'fail_open', 'missing_api_key'],
    [{ ...base, round: 2, env: { TYPESAFE_API_KEY: '   ' } }, 'fail_open', 'missing_api_key'],
    [{ ...base, round: 1, env }, 'skipped', 'first_round'],
    [{ ...base, round: 2, env: { ...env, HM_REVIEW_REPEAT_CHECK: '0' } }, 'skipped', 'disabled'],
    [{ ...base, round: 2, env, currentFindings: [] }, 'skipped', 'no_current_high'],
    [{ ...base, round: 2, env, priorRounds: [{ round: 1, highFindings: [] }] }, 'skipped', 'no_prior_high'],
  ];
  for (const [params, status, reason] of cases) {
    const r = await checkRepeatedHighFindings(/** @type {any} */ (params));
    assert.equal(r.status, status, reason);
    assert.equal(r.reason, reason);
    assert.equal(r.escalated, false);
  }
  assert.equal(called, 0);
});

test('#858: timeout, HTTP errors, thrown fetch, and malformed answers fail open', async () => {
  const base = { round: 2, currentFindings: ['- [HIGH] x'], priorRounds: prior(['- [HIGH] y']), env };

  let aborted = false;
  const hanging = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted = true;
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
  const t0 = Date.now();
  const timedOut = await checkRepeatedHighFindings({ ...base, fetchImpl: hanging, timeoutMs: 30 });
  assert.deepEqual([timedOut.status, timedOut.reason, timedOut.escalated], ['fail_open', 'timeout', false]);
  assert.ok(aborted, 'the request is aborted on timeout');
  assert.ok(Date.now() - t0 < 5_000);
  assert.equal(REPEAT_CHECK_TIMEOUT_MS, 10_000);

  // A fetch that ignores the abort signal still cannot hold the hook past the timeout.
  const deaf = await checkRepeatedHighFindings({ ...base, fetchImpl: () => new Promise(() => {}), timeoutMs: 30 });
  assert.equal(deaf.reason, 'timeout');

  const http = await checkRepeatedHighFindings({ ...base, fetchImpl: stubFetch(0.99, { status: 503 }).fetchImpl });
  assert.deepEqual([http.reason, http.escalated], ['http_error', false]);

  const thrown = await checkRepeatedHighFindings({ ...base, fetchImpl: async () => { throw new Error(`ECONNRESET ${KEY}`); } });
  assert.deepEqual([thrown.reason, thrown.escalated], ['api_error', false]);
  assert.doesNotMatch(JSON.stringify(thrown), new RegExp(KEY));

  const badJson = await checkRepeatedHighFindings({ ...base, fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } }) });
  assert.equal(badJson.reason, 'invalid_response');

  const notResponse = await checkRepeatedHighFindings({ ...base, fetchImpl: async () => /** @type {any} */ (null) });
  assert.equal(notResponse.reason, 'invalid_response');

  for (const body of [{}, { answers: [] }, { answers: { p0: { type: 'noul', noul: 1.5 } } }, { answers: { p0: { type: 'noul', noul: Number.NaN } } }, { answers: { p0: { type: 'bool', noul: 0.99 } } }, { answers: { p0: { type: 'noul', noul: '0.99' } } }]) {
    const r = await checkRepeatedHighFindings({ ...base, fetchImpl: stubFetch(0, { body }).fetchImpl });
    assert.deepEqual([r.status, r.escalated], ['fail_open', false], JSON.stringify(body));
  }

  const noUsage = await checkRepeatedHighFindings({ ...base, fetchImpl: stubFetch(0.9, { usage: null }).fetchImpl });
  assert.equal(noUsage.escalated, true);
  assert.equal(noUsage.jevTokens, null);
});

test('#858: the repeat-check log line is structured and carries no finding text', async () => {
  const { fetchImpl } = stubFetch(0.91);
  const r = await checkRepeatedHighFindings({ round: 2, currentFindings: ['- [HIGH] secret-ish wording'], priorRounds: prior(['- [HIGH] other']), env, fetchImpl });
  const line = formatRepeatCheckLogLine(r);
  assert.ok(line.startsWith('[codex-review] repeat-check '));
  const rec = JSON.parse(line.slice('[codex-review] repeat-check '.length));
  assert.deepEqual(rec, { schema: 'hm-review-repeat-check-v1', round: 2, status: 'checked', reason: 'repeat_detected', pairs: 1, maxNoul: 0.91, escalated: true, jevTokens: 128 });
  assert.doesNotMatch(line, /wording/);
});

// ---------------------------------------------------------------------------
// Round state persistence
// ---------------------------------------------------------------------------

function makeRoundDir(tempRoot) {
  const repoDir = path.join(tempRoot, 'hm-review-rounds', '0123456789abcdef');
  fs.mkdirSync(repoDir, { recursive: true });
  return path.join(repoDir, OID);
}

test('#858: block records persist redacted HIGH summaries in round order and the escalation flag', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-858-state-'));
  try {
    const roundDir = makeRoundDir(tempRoot);
    const secret = 'gh' + 'p_' + 'Y'.repeat(36);
    assert.equal(recordBlockedReviewRound(roundDir, { headOid: OID, effort: 'low', highFindings: [`- [HIGH] first ${secret}`] }), true);
    assert.equal(recordBlockedReviewRound(roundDir, { headOid: OID, effort: 'medium' }), true);
    let state = readReviewRoundState(roundDir, OID);
    assert.equal(state.invalidFile, false);
    assert.equal(state.roundsBlocked, 2);
    assert.equal(state.repeatEscalated, false);
    assert.equal(state.priorRounds.length, 2);
    assert.deepEqual(state.priorRounds.map((r) => r.round), [1, 2]);
    assert.match(state.priorRounds[0].highFindings[0], /^- \[HIGH\] first /);
    assert.deepEqual(state.priorRounds[1].highFindings, []);

    for (const name of fs.readdirSync(roundDir)) {
      const raw = fs.readFileSync(path.join(roundDir, name), 'utf8');
      assert.doesNotMatch(raw, new RegExp(secret), 'secrets never reach the state file');
      if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(roundDir, name)).mode & 0o777, 0o600);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(roundDir)).filter((n) => n.startsWith('.tmp-')), [], 'no temp file is left');

    recordBlockedReviewRound(roundDir, { headOid: OID, highFindings: ['- [HIGH] again'], repeatEscalated: true });
    state = readReviewRoundState(roundDir, OID);
    assert.equal(state.roundsBlocked, 3);
    assert.equal(state.repeatEscalated, true);
  } finally {
    rmTemp(tempRoot);
  }
});

test('#858: oversized or tampered findings stay bounded; an over-limit record is refused', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-858-bound-'));
  try {
    const roundDir = makeRoundDir(tempRoot);
    const wide = Array.from({ length: 30 }, (_, i) => `- [HIGH] ${i} ${'\u{1F600}'.repeat(400)}`);
    assert.equal(recordBlockedReviewRound(roundDir, { headOid: OID, highFindings: wide }), true);
    const [name] = fs.readdirSync(roundDir);
    assert.ok(fs.statSync(path.join(roundDir, name)).size <= 16 * 1024);
    const state = readReviewRoundState(roundDir, OID);
    assert.equal(state.invalidFile, false);
    assert.ok(state.priorRounds[0].highFindings.length <= MAX_FINDINGS_PER_ROUND);

    // A hand-edited record with non-string findings and a non-boolean flag is normalized, not trusted.
    const file = path.join(roundDir, name);
    fs.writeFileSync(file, JSON.stringify({ schema: 'hm-review-round-v1', headOid: OID, highFindings: [1, null, { a: 1 }, 'ok HIGH'], repeatEscalated: 'yes' }));
    const tampered = readReviewRoundState(roundDir, OID);
    assert.deepEqual(tampered.priorRounds[0].highFindings, ['ok HIGH']);
    assert.equal(tampered.repeatEscalated, false);

    fs.writeFileSync(file, JSON.stringify({ schema: 'hm-review-round-v1', headOid: OID, pad: 'x'.repeat(17 * 1024) }));
    assert.equal(readReviewRoundState(roundDir, OID).invalidFile, true);
  } finally {
    rmTemp(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Subprocess: the real driver with a mock reviewer and a stubbed Jev fetch
// ---------------------------------------------------------------------------

function findGitBin() {
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const dir of (process.env[pathKey] || '').split(path.delimiter)) {
    const cand = path.join(dir.trim().replace(/^"|"$/g, ''), name);
    if (path.isAbsolute(cand) && fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
  }
  throw new Error('git not found on PATH');
}
const GIT_BIN = findGitBin();

function gitOnlyDir(tempRoot) {
  const gitDir = path.dirname(GIT_BIN);
  const reviewers = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'claude.exe', 'claude.cmd'] : ['codex', 'claude'];
  if (!reviewers.some((n) => fs.existsSync(path.join(gitDir, n)))) return gitDir;
  const dir = path.join(tempRoot, 'git-bin');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, path.basename(GIT_BIN)))) fs.symlinkSync(GIT_BIN, path.join(dir, path.basename(GIT_BIN)));
  return dir;
}

/** Install a mock `claude` that counts calls and answers with `reviewText` as Claude JSON. */
function writeMockClaude(binDir, recordFile, reviewText) {
  fs.mkdirSync(binDir, { recursive: true });
  const body = `
const fs = require('node:fs');
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  fs.appendFileSync(${JSON.stringify(recordFile)}, 'call\\n');
  const sid = argv[argv.indexOf('--session-id') + 1];
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: ${JSON.stringify(reviewText)} }));
});
`;
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, '_claude-mock.cjs'), body, 'utf8');
    fs.writeFileSync(path.join(binDir, 'claude.cmd'), '@ECHO off\r\nnode "%~dp0\\_claude-mock.cjs" %*\r\n', 'utf8');
    return;
  }
  const bin = path.join(binDir, 'claude');
  fs.writeFileSync(bin, `#!${process.execPath}\n${body}`, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(bin, 0o755);
}

/** A `--require` preload that replaces global fetch in the driver: answers every pair with HM_TEST_JEV_NOUL. */
function writeFetchPreload(tempRoot) {
  const file = path.join(tempRoot, 'jev-fetch-stub.cjs');
  fs.writeFileSync(
    file,
    `globalThis.fetch = async (url, init) => {
  const fs = require('node:fs');
  const payload = JSON.parse(init.body);
  fs.appendFileSync(process.env.HM_TEST_JEV_RECORD, JSON.stringify({ url, auth: init.headers.Authorization, keys: Object.keys(payload.questions), payload }) + '\\n');
  const answers = {};
  for (const k of Object.keys(payload.questions)) answers[k] = { type: 'noul', noul: Number(process.env.HM_TEST_JEV_NOUL) };
  return { ok: true, status: 200, json: async () => ({ model: 'jev-1.14.0', answers, usage: { input_tokens: 90, output_tokens: 4 } }) };
};
`,
    'utf8'
  );
  return file;
}

function setupRepo(tempRoot) {
  const repo = path.join(tempRoot, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const gitCfg = path.join(tempRoot, 'empty.gitconfig');
  fs.writeFileSync(gitCfg, '');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gitCfg, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
  for (const k of Object.keys(env)) if (/^(?:GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)|HM_REVIEW_GIT_DIR|HM_REVIEW_HEAD_OID)$/i.test(k)) delete env[k];
  const git = (args) => assert.equal(spawnSync(GIT_BIN, args, { cwd: repo, env, encoding: 'utf8', shell: false }).status, 0, args.join(' '));
  git(['init', '-q']);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 1;\n');
  git(['add', 'app.js']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'init']);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 2;\n');
  git(['add', 'app.js']);
  return { repo, gitCfg };
}

function runDriver(tempRoot, { repo, gitCfg, mockDir, extraEnv = {} }) {
  const env = {};
  for (const [k, v] of Object.entries(withoutV8Coverage())) {
    if (/^(PATH|GIT_.*|HM_REVIEW.*|HM_REVIEWER|SKIP_CODEX_REVIEW|CODEX_REVIEW_FAIL_OPEN|CLAUDE_CODE_SAFE_MODE|CODEX_HOME|TYPESAFE_API_KEY|NODE_OPTIONS)$/i.test(k)) continue;
    env[k] = v;
  }
  Object.assign(env, {
    PATH: [mockDir, gitOnlyDir(tempRoot)].join(path.delimiter),
    GIT_CONFIG_GLOBAL: gitCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    XDG_CACHE_HOME: path.join(tempRoot, 'cache'),
    LOCALAPPDATA: path.join(tempRoot, 'cache'),
    CODEX_HOME: path.join(tempRoot, 'codex-home'),
    ...extraEnv,
  });
  return spawnSync(process.execPath, [REVIEW_SCRIPT, '--pre-commit', '--reviewer', 'claude'], { cwd: repo, env, encoding: 'utf8', shell: false, windowsHide: true });
}

const repeatRecords = (stderr) =>
  stderr
    .split(/\r?\n/)
    .filter((l) => l.startsWith('[codex-review] repeat-check '))
    .map((l) => JSON.parse(l.slice('[codex-review] repeat-check '.length)));
const countCalls = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').length : 0);

test('#858 subprocess: a reworded repeated HIGH halts the loop; the next round is refused until reset', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-858-loop-'));
  try {
    const { repo, gitCfg } = setupRepo(tempRoot);
    const mockDir = path.join(tempRoot, 'mock');
    const calls = path.join(tempRoot, 'claude.calls');
    const jevRecord = path.join(tempRoot, 'jev.jsonl');
    // Forward slashes keep NODE_OPTIONS quoting portable to Windows.
    const preload = writeFetchPreload(tempRoot).replace(/\\/g, '/');
    const extraEnv = { TYPESAFE_API_KEY: KEY, HM_TEST_JEV_RECORD: jevRecord, HM_TEST_JEV_NOUL: '0.92', NODE_OPTIONS: `--require "${preload}"` };

    writeMockClaude(mockDir, calls, ROUND1);
    const r1 = runDriver(tempRoot, { repo, gitCfg, mockDir, extraEnv });
    assert.equal(r1.status, 1, r1.stderr);
    assert.deepEqual(repeatRecords(r1.stderr).map((r) => [r.round, r.status, r.reason, r.escalated]), [[1, 'skipped', 'first_round', false]]);
    assert.equal(countCalls(jevRecord), 0, 'round 1 never calls Jev');

    writeMockClaude(mockDir, calls, ROUND2_REWORDED);
    const r2 = runDriver(tempRoot, { repo, gitCfg, mockDir, extraEnv });
    assert.equal(r2.status, 1, 'an escalation never turns a block into a pass');
    assert.match(r2.stdout, /Round 2\/3/);
    assert.match(r2.stderr, /BLOCKED: CRITICAL or HIGH severity findings/);
    const [rec2] = repeatRecords(r2.stderr);
    assert.deepEqual([rec2.round, rec2.status, rec2.maxNoul, rec2.escalated, rec2.jevTokens], [2, 'checked', 0.92, true, 94]);
    assert.match(r2.stderr, /REPEATED HIGH FINDING \(round 2 restates round 1, Jev noul 0\.92\)/);
    const [jev] = fs.readFileSync(jevRecord, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(jev.url, REPEAT_CHECK_ENDPOINT);
    assert.equal(jev.auth, `Bearer ${KEY}`);
    assert.equal(jev.keys.length, 1);
    assert.match(jev.payload.questions.p0.instructions.prior_finding, /Unescaped path in spawn call/);

    const before = countCalls(calls);
    const r3 = runDriver(tempRoot, { repo, gitCfg, mockDir, extraEnv });
    assert.equal(r3.status, 1);
    assert.match(r3.stderr, /REPEATED HIGH FINDING ESCALATED/);
    assert.equal(countCalls(calls), before, 'no reviewer round is spent after the escalation');

    writeMockClaude(mockDir, calls, 'Looks correct.\nVERDICT: PASS');
    const reset = runDriver(tempRoot, { repo, gitCfg, mockDir, extraEnv: { ...extraEnv, HM_REVIEW_RESET_ROUNDS: '1' } });
    assert.equal(reset.status, 0, reset.stderr);
    assert.match(reset.stdout, /Round 1\/3/);
  } finally {
    rmTemp(tempRoot);
  }
});

test('#858 subprocess: borderline scores and a missing key keep the normal round loop', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-858-open-'));
  try {
    const { repo, gitCfg } = setupRepo(tempRoot);
    const mockDir = path.join(tempRoot, 'mock');
    const calls = path.join(tempRoot, 'claude.calls');
    const jevRecord = path.join(tempRoot, 'jev.jsonl');
    const preload = writeFetchPreload(tempRoot).replace(/\\/g, '/');
    const stubEnv = { HM_TEST_JEV_RECORD: jevRecord, HM_TEST_JEV_NOUL: '0.5', NODE_OPTIONS: `--require "${preload}"` };

    writeMockClaude(mockDir, calls, ROUND1);
    assert.equal(runDriver(tempRoot, { repo, gitCfg, mockDir, extraEnv: stubEnv }).status, 1);

    // Round 2, no key: fail open, the stub is never reached.
    writeMockClaude(mockDir, calls, ROUND2_REWORDED);
    const noKey = runDriver(tempRoot, { repo, gitCfg, mockDir, extraEnv: stubEnv });
    assert.equal(noKey.status, 1);
    assert.deepEqual(repeatRecords(noKey.stderr).map((r) => [r.round, r.status, r.reason, r.escalated]), [[2, 'fail_open', 'missing_api_key', false]]);
    assert.equal(countCalls(jevRecord), 0);

    // Round 3, borderline 0.5: checked, not escalated, and the round limit still applies as before.
    const borderline = runDriver(tempRoot, { repo, gitCfg, mockDir, extraEnv: { ...stubEnv, TYPESAFE_API_KEY: KEY } });
    assert.equal(borderline.status, 1);
    assert.match(borderline.stdout, /Round 3\/3/);
    assert.deepEqual(repeatRecords(borderline.stderr).map((r) => [r.round, r.status, r.maxNoul, r.escalated]), [[3, 'checked', 0.5, false]]);
    assert.doesNotMatch(borderline.stderr, /REPEATED HIGH FINDING/);
    assert.match(borderline.stderr, /ROUND LIMIT REACHED \(3\/3\)/);
    assert.equal(countCalls(jevRecord), 1);
  } finally {
    rmTemp(tempRoot);
  }
});

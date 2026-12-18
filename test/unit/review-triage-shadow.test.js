// #1118: Opt-in shadow-mode Jev triage of Codex/Claude pre-commit review findings.
// Strictly observational: classifies redacted findings into bounded categories plus same-round
// semantic duplicate pairs and appends JSONL telemetry without altering exit code, VERDICT, or
// CRITICAL/HIGH blocking behavior.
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
  MAX_TRIAGE_DUP_PAIRS,
  MAX_TRIAGE_FINDINGS,
  TRIAGE_CATEGORIES,
  TRIAGE_CONFIDENCE_HIGH,
  TRIAGE_CONFIDENCE_LOW,
  TRIAGE_DUP_NOUL_THRESHOLD,
  TRIAGE_ENDPOINT,
  TRIAGE_LOG_FILENAME,
  TRIAGE_MODEL,
  TRIAGE_SCHEMA,
  TRIAGE_TIMEOUT_MS,
  appendTriageShadowRecords,
  buildSameRoundDupPairs,
  buildShadowTriagePayload,
  buildTriageShadowJsonlRecords,
  clearReviewRoundState,
  collectReviewFindings,
  extractParsedFindings,
  formatShadowTriageLogLine,
  parseShadowTriageAnswers,
  readReviewRoundState,
  recordBlockedReviewRound,
  resolveTriageLogPath,
  resolveTriageMode,
  runShadowFindingTriage,
} from '../../scripts/adversarial-review.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const REVIEW_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'adversarial-review.mjs');
const KEY = 'test-typesafe-key-1118';
const OID = 'b'.repeat(40);

const MIXED_BLOCK_REVIEW = [
  '1. **Unescaped path in spawn call**',
  '   - Severity: HIGH',
  '   - Location: src/app.js:12 runTool()',
  '   - Failure scenario: a path with spaces splits into two argv entries.',
  '',
  '2. **Rename temporary helper variable**',
  '   - Severity: LOW',
  '   - Location: src/app.js:40',
  '   - Suggestion: rename `tmp` to `stagedTmp`.',
  '',
  '3. **Spawn call still splits paths with spaces**',
  '   - Severity: HIGH',
  '   - Location: src/app.js:12 runTool()',
  '   - Failure scenario: unquoted path string breaks into multiple arguments.',
  '',
  '4. **Prefer helper extraction**',
  '   - Severity: MEDIUM',
  '   - Location: src/app.js:55',
  '   - Architectural tradeoff: consider splitting into two modules.',
  '',
  'VERDICT: BLOCK',
].join('\n');

const ADVISORY_PASS_REVIEW = [
  '- [P2] Consider extracting a small helper for readability in src/app.js:22',
  '- [P3] Minor typo in inline comment on src/app.js:30',
  '',
  'VERDICT: PASS',
].join('\n');

/**
 * Create a stubbed TypeSafe System One fetch implementation.
 * @param {{
 *   choice?: (key: string, q: any, payload: any) => any,
 *   noul?: (key: string, q: any, payload: any) => any,
 *   status?: number,
 *   usage?: any,
 *   body?: any,
 * }} [opts]
 */
function stubTriageFetch({
  choice = () => ({ type: 'choice', choice: 'actionable_bug', confidence: 0.92, probabilities: { actionable_bug: 0.92 } }),
  noul = () => ({ type: 'noul', noul: 0.1 }),
  status = 200,
  usage = { input_tokens: 240, output_tokens: 28 },
  body = null,
} = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const payload = JSON.parse(init.body);
    calls.push({ url, init, payload });
    const answers = {};
    for (const [key, q] of Object.entries(payload.questions)) {
      answers[key] = q.type === 'choice' ? choice(key, q, payload) : noul(key, q, payload);
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body ?? { model: TRIAGE_MODEL, answers, usage },
    };
  };
  return { fetchImpl, calls };
}

const shadowEnv = { HM_REVIEW_TRIAGE: 'shadow', TYPESAFE_API_KEY: KEY };

// ---------------------------------------------------------------------------
// Opt-in gating & help output
// ---------------------------------------------------------------------------

test('#1118: HM_REVIEW_TRIAGE is disabled by default and only enables shadow mode explicitly', () => {
  assert.equal(resolveTriageMode({}), 'off');
  assert.equal(resolveTriageMode({ HM_REVIEW_TRIAGE: '' }), 'off');
  assert.equal(resolveTriageMode({ HM_REVIEW_TRIAGE: 'off' }), 'off');
  assert.equal(resolveTriageMode({ HM_REVIEW_TRIAGE: '0' }), 'off');
  assert.equal(resolveTriageMode({ HM_REVIEW_TRIAGE: 'false' }), 'off');
  assert.equal(resolveTriageMode({ HM_REVIEW_TRIAGE: 'enforce' }), 'off');
  assert.equal(resolveTriageMode({ HM_REVIEW_TRIAGE: 'shadow' }), 'shadow');
  assert.equal(resolveTriageMode({ HM_REVIEW_TRIAGE: '  SHADOW  ' }), 'shadow');

  const help = spawnSync(process.execPath, [REVIEW_SCRIPT, '--help'], {
    env: withoutV8Coverage(),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /HM_REVIEW_TRIAGE=shadow/);
});

// ---------------------------------------------------------------------------
// Finding extraction & redaction
// ---------------------------------------------------------------------------

test('#1118: extractParsedFindings parses CRITICAL/HIGH/MEDIUM/LOW and [P0]-[P3], skipping fences and templates', () => {
  const parsed = extractParsedFindings(MIXED_BLOCK_REVIEW);
  assert.equal(parsed.length, 4);
  assert.deepEqual(
    parsed.map((f) => [f.id, f.index, f.severity]),
    [
      ['f0', 0, 'HIGH'],
      ['f1', 1, 'LOW'],
      ['f2', 2, 'HIGH'],
      ['f3', 3, 'MEDIUM'],
    ]
  );
  assert.match(parsed[0].summary, /^1\. Unescaped path in spawn call - Severity: HIGH/);
  assert.doesNotMatch(parsed[3].summary, /VERDICT:/);

  // CRLF line endings (Windows reviewers) parse identically.
  assert.deepEqual(extractParsedFindings(MIXED_BLOCK_REVIEW.replace(/\n/g, '\r\n')), parsed);

  const mixedNativeAndFences = [
    '- [P0] Critical native finding',
    '- [P1] High native finding',
    '- [P2] Medium native finding',
    '- [P3] Low native finding',
    '```markdown',
    '- [CRITICAL] Inside backtick fence must be ignored',
    '~~~',
    '- [HIGH] Still inside backtick fence because tilde does not close backtick fence',
    '```',
    '~~~diff',
    '- Severity: HIGH',
    '~~~',
    '- Severity: [CRITICAL | HIGH | MEDIUM | LOW]',
  ].join('\n');
  const native = extractParsedFindings(mixedNativeAndFences);
  assert.deepEqual(
    native.map((f) => [f.severity, f.summary]),
    [
      ['CRITICAL', '- [P0] Critical native finding'],
      ['HIGH', '- [P1] High native finding'],
      ['MEDIUM', '- [P2] Medium native finding'],
      ['LOW', '- [P3] Low native finding'],
    ]
  );

  // Exact duplicate summaries collapse and preserve the highest severity.
  const dupExact = extractParsedFindings('- [MEDIUM] duplicate line\n- [HIGH] duplicate line');
  assert.equal(dupExact.length, 2, 'different severity markers keep distinct lines');
  const sameLine = extractParsedFindings('- Severity: MEDIUM\n  same text\n\n- Severity: MEDIUM\n  same text');
  assert.equal(sameLine.length, 1);

  // Bounded finding count.
  const many = Array.from({ length: 30 }, (_, i) => `- [LOW] finding ${i}`).join('\n');
  assert.equal(extractParsedFindings(many).length, MAX_TRIAGE_FINDINGS);
  assert.deepEqual(extractParsedFindings(''), []);
  assert.deepEqual(extractParsedFindings(null), []);
});

test('#1118: redaction strips secrets, API keys, home paths, and hostnames before Jev payload', async () => {
  const ghToken = 'gh' + 'p_' + 'Q'.repeat(36);
  const tsToken = 'ts_' + 'W'.repeat(24);
  const jwt = ['eyJ' + 'a'.repeat(20), 'b'.repeat(20), 'c'.repeat(20)].join('.');
  const pem = ['-----BEGIN ' + 'PRIVATE KEY-----', 'MIIB' + 'z'.repeat(40), '-----END ' + 'PRIVATE KEY-----'].join('\n');
  const rawReview = [
    `- [HIGH] Leak ${ghToken} and ${tsToken} at /Users/exampleuser/repo/a.js and C:\\Users\\exampleuser\\repo\\a.js on build-box-9`,
    `- [MEDIUM] Auth Bearer ${'r'.repeat(32)} jwt=${jwt} url=https://bot:${'p'.repeat(14)}@example.com/x.git ${pem} ${'x '.repeat(500)}`,
  ].join('\n\n');

  const findings = extractParsedFindings(rawReview, { homeDir: '/Users/exampleuser', hostname: 'build-box-9' });
  assert.equal(findings.length, 2);
  for (const f of findings) {
    assert.ok(f.summary.length <= MAX_FINDING_CHARS);
    assert.doesNotMatch(f.summary, /exampleuser/);
    assert.doesNotMatch(f.summary, /build-box-9/);
    assert.doesNotMatch(f.summary, new RegExp(ghToken));
    assert.doesNotMatch(f.summary, new RegExp(tsToken));
    assert.doesNotMatch(f.summary, /r{32}/);
    assert.doesNotMatch(f.summary, /p{14}/);
    assert.doesNotMatch(f.summary, /z{40}/);
  }

  // Even when a caller passes unredacted text containing TYPESAFE_API_KEY directly into runShadowFindingTriage,
  // it is redacted before sending to Jev.
  const { fetchImpl, calls } = stubTriageFetch();
  const res = await runShadowFindingTriage({
    round: 1,
    findings: [{ severity: 'HIGH', summary: `Leak key=${KEY} and ${ghToken} in /home/devuser/app.js` }],
    env: shadowEnv,
    fetchImpl,
    homeDir: '/home/devuser',
    hostname: 'dev-host',
  });
  assert.equal(res.status, 'checked');
  assert.equal(calls.length, 1);
  assert.doesNotMatch(calls[0].init.body, new RegExp(KEY), 'TYPESAFE_API_KEY never appears in request body');
  assert.doesNotMatch(calls[0].init.body, new RegExp(ghToken), 'raw tokens never reach Jev');
  assert.doesNotMatch(calls[0].init.body, /devuser/, 'home directory usernames never reach Jev');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${KEY}`);
  assert.equal(calls[0].init.redirect, 'error');
});

test('#1118: collectReviewFindings reads both blocking and advisory-pass review results', () => {
  const blocked = collectReviewFindings({ stdout: MIXED_BLOCK_REVIEW, code: 0, signal: null }, 'claude');
  assert.equal(blocked.length, 4);
  const advisory = collectReviewFindings({ stdout: ADVISORY_PASS_REVIEW, code: 0, signal: null }, 'codex');
  assert.equal(advisory.length, 2);
  assert.deepEqual(
    advisory.map((f) => f.severity),
    ['MEDIUM', 'LOW']
  );
  assert.deepEqual(collectReviewFindings({ stdout: 'All clean.\nVERDICT: PASS', code: 0, signal: null }, 'codex'), []);
});

// ---------------------------------------------------------------------------
// Typed classification, same-round dedup, and authority invariants
// ---------------------------------------------------------------------------

test('#1118: classifies all 5 bounded categories and detects same-round semantic duplicates in one batched call', async () => {
  const findings = extractParsedFindings(MIXED_BLOCK_REVIEW);
  assert.deepEqual(TRIAGE_CATEGORIES, [
    'actionable_bug',
    'style_or_nit',
    'design_tradeoff',
    'duplicate',
    'needs_code_check',
  ]);

  const choiceMap = {
    cat_f0: { type: 'choice', choice: 'actionable_bug', confidence: 0.94 },
    cat_f1: { type: 'choice', choice: 'style_or_nit', confidence: 0.89 },
    cat_f2: { type: 'choice', choice: 'actionable_bug', confidence: 0.85 },
    cat_f3: { type: 'choice', choice: 'design_tradeoff', confidence: 0.81 },
  };
  const { fetchImpl, calls } = stubTriageFetch({
    choice: (key) => choiceMap[key],
    noul: (key) => ({ type: 'noul', noul: key === 'dup_f0_f2' ? 0.93 : 0.08 }),
  });

  let tick = 1000;
  const res = await runShadowFindingTriage({
    round: 2,
    findings,
    env: shadowEnv,
    fetchImpl,
    nowMs: () => (tick += 42),
  });

  assert.equal(calls.length, 1, 'choice classifications and same-round dedup pairs run in one batched POST');
  const { url, init, payload } = calls[0];
  assert.equal(url, TRIAGE_ENDPOINT);
  assert.equal(init.method, 'POST');
  assert.ok(init.signal, 'request is abortable');
  assert.equal(payload.model, TRIAGE_MODEL);
  // 4 choice questions + C(4,2) = 6 same-round Noul pairs = 10 questions
  assert.equal(Object.keys(payload.questions).length, 10);
  for (const cat of TRIAGE_CATEGORIES) {
    assert.ok(payload.questions.cat_f0.criteria[cat], `missing choice criterion for ${cat}`);
  }

  assert.equal(res.schema, TRIAGE_SCHEMA);
  assert.equal(res.mode, 'shadow');
  assert.equal(res.status, 'checked');
  assert.equal(res.reason, null);
  assert.equal(res.round, 2);
  assert.equal(res.findingsCount, 4);
  assert.equal(res.jevTokens, 268);
  assert.equal(res.latencyMs, 42);
  assert.equal(res.borderlineCount, 0);
  assert.equal(res.duplicatePairs.length, 1);
  assert.deepEqual(res.duplicatePairs[0], {
    firstId: 'f0',
    secondId: 'f2',
    canonicalId: 'f0',
    duplicateId: 'f2',
    noul: 0.93,
  });

  assert.equal(res.items[0].category, 'actionable_bug');
  assert.equal(res.items[0].duplicateOf, null);
  assert.equal(res.items[1].category, 'style_or_nit');
  assert.equal(res.items[2].category, 'duplicate');
  assert.equal(res.items[2].duplicateOf, 'f0');
  assert.equal(res.items[2].duplicateNoul, 0.93);
  assert.equal(res.items[3].category, 'design_tradeoff');

  // Result object never exposes any verdict/pass/downgrade/waive control.
  for (const k of Object.keys(res)) assert.doesNotMatch(k, /pass|verdict|downgrade|waive/i);
});

test('#1118: severity authority invariant — CRITICAL/HIGH are never suppressed or subordinated to MEDIUM/LOW', async () => {
  // Even if Jev claims CRITICAL and HIGH findings are style_or_nit / design_tradeoff,
  // and even if a MEDIUM finding appears BEFORE a HIGH duplicate, CRITICAL/HIGH stay blocking and canonical.
  const findings = [
    { id: 'f0', index: 0, severity: 'MEDIUM', summary: 'Medium warning about unsafe path join' },
    { id: 'f1', index: 1, severity: 'CRITICAL', summary: 'Critical path traversal in file write' },
    { id: 'f2', index: 2, severity: 'HIGH', summary: 'High path traversal in file write' },
  ];
  const { fetchImpl } = stubTriageFetch({
    choice: (key) => {
      if (key === 'cat_f0') return { type: 'choice', choice: 'style_or_nit', confidence: 0.91 };
      if (key === 'cat_f1') return { type: 'choice', choice: 'style_or_nit', confidence: 0.95 };
      return { type: 'choice', choice: 'design_tradeoff', confidence: 0.88 };
    },
    noul: (key) => {
      if (key === 'dup_f0_f2') return { type: 'noul', noul: 0.91 };
      if (key === 'dup_f1_f2') return { type: 'noul', noul: 0.84 };
      return { type: 'noul', noul: 0.1 };
    },
  });

  const res = await runShadowFindingTriage({ round: 1, findings, env: shadowEnv, fetchImpl });
  assert.equal(res.status, 'checked');

  const [f0, f1, f2] = res.items;
  // f1 (CRITICAL) is canonical over f2 (HIGH), which is canonical over f0 (MEDIUM) -> transitive root is f1!
  assert.equal(f1.duplicateOf, null, 'CRITICAL finding is canonical');
  assert.equal(f2.duplicateOf, 'f1', 'HIGH duplicate points to CRITICAL canonical');
  assert.equal(f0.duplicateOf, 'f1', 'MEDIUM duplicate resolves transitively to CRITICAL canonical, never vice versa');

  // Authority invariant on every CRITICAL/HIGH finding:
  for (const blockingItem of [f1, f2]) {
    assert.equal(blockingItem.blocking, true);
    assert.equal(blockingItem.suppressed, false);
    assert.equal(blockingItem.autoWaivable, false);
    assert.equal(blockingItem.requiresCodeVerification, true);
    assert.equal(blockingItem.authorityAction, 'preserve_block');
  }
  // Shadow mode also never suppresses non-blocking findings.
  assert.equal(f0.blocking, false);
  assert.equal(f0.suppressed, false);
  assert.equal(f0.autoWaivable, false);
  assert.equal(f0.authorityAction, 'shadow_only');
});

test('#1118: same-round dedup pair cap and single-finding duplicate fail-open', () => {
  const many = Array.from({ length: MAX_TRIAGE_FINDINGS }, (_, i) => ({
    id: `f${i}`,
    index: i,
    severity: /** @type {'MEDIUM'} */ ('MEDIUM'),
    summary: `finding ${i}`,
  }));
  const pairs = buildSameRoundDupPairs(many);
  assert.equal(pairs.length, MAX_TRIAGE_DUP_PAIRS);
  const directPayload = buildShadowTriagePayload(many.slice(0, 2), buildSameRoundDupPairs(many.slice(0, 2)), 3);
  assert.equal(directPayload.model, TRIAGE_MODEL);
  assert.equal(directPayload.state.round, 3);
  assert.deepEqual(Object.keys(directPayload.questions), ['cat_f0', 'cat_f1', 'dup_f0_f1']);

  // A single finding cannot be a same-round duplicate of another finding.
  const single = [{ id: 'f0', index: 0, severity: /** @type {'LOW'} */ ('LOW'), summary: 'only finding' }];
  const parsed = parseShadowTriageAnswers(single, [], {
    answers: { cat_f0: { type: 'choice', choice: 'duplicate', probabilities: { duplicate: 0.91 } } },
    usage: { input_tokens: 50, output_tokens: 5 },
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.items[0].category, 'needs_code_check');
  assert.equal(parsed.items[0].rawCategory, 'duplicate');
  assert.equal(parsed.items[0].confidence, 0.91);
  assert.equal(parsed.items[0].failOpenReason, 'single_finding_duplicate');
});

// ---------------------------------------------------------------------------
// Borderline confidence (0.3-0.7) and fail-open error/timeout paths
// ---------------------------------------------------------------------------

test('#1118: borderline confidence (0.3-0.7) and low confidence (<0.3) fail open to needs_code_check', async () => {
  assert.equal(TRIAGE_CONFIDENCE_LOW, 0.3);
  assert.equal(TRIAGE_CONFIDENCE_HIGH, 0.7);
  assert.equal(TRIAGE_DUP_NOUL_THRESHOLD, 0.8);

  const single = [{ severity: 'MEDIUM', summary: 'Ambiguous helper refactor suggestion' }];
  for (const conf of [0.3, 0.5, 0.7]) {
    const { fetchImpl } = stubTriageFetch({
      choice: () => ({ type: 'choice', choice: 'style_or_nit', confidence: conf }),
    });
    const r = await runShadowFindingTriage({ round: 1, findings: single, env: shadowEnv, fetchImpl });
    assert.equal(r.status, 'fail_open', `confidence ${conf} must fail open`);
    assert.equal(r.reason, 'borderline_confidence');
    assert.equal(r.borderlineCount, 1);
    assert.equal(r.items[0].category, 'needs_code_check');
    assert.equal(r.items[0].rawCategory, 'style_or_nit');
    assert.equal(r.items[0].confidence, conf);
    assert.equal(r.items[0].borderline, true);
    assert.equal(r.items[0].requiresCodeVerification, true);
  }

  // Strictly below 0.3 also fails open cleanly.
  const low = await runShadowFindingTriage({
    round: 1,
    findings: single,
    env: shadowEnv,
    fetchImpl: stubTriageFetch({ choice: () => ({ type: 'choice', choice: 'style_or_nit', confidence: 0.25 }) }).fetchImpl,
  });
  assert.equal(low.status, 'fail_open');
  assert.equal(low.reason, 'low_confidence');
  assert.equal(low.items[0].category, 'needs_code_check');

  // Strictly above 0.7 is accepted; borderline dedup noul (0.79) never creates a duplicate link.
  const pairFindings = [
    { severity: 'MEDIUM', summary: 'First concern' },
    { severity: 'LOW', summary: 'Second concern' },
  ];
  const mixed = await runShadowFindingTriage({
    round: 1,
    findings: pairFindings,
    env: shadowEnv,
    fetchImpl: stubTriageFetch({
      choice: (k) =>
        k === 'cat_f0'
          ? { type: 'choice', choice: 'design_tradeoff', confidence: 0.71 }
          : { type: 'choice', choice: 'style_or_nit', confidence: 0.55 },
      noul: () => ({ type: 'noul', noul: 0.79 }),
    }).fetchImpl,
  });
  assert.equal(mixed.status, 'checked');
  assert.equal(mixed.borderlineCount, 1);
  assert.equal(mixed.duplicatePairs.length, 0);
  assert.equal(mixed.items[0].category, 'design_tradeoff');
  assert.equal(mixed.items[0].borderline, false);
  assert.equal(mixed.items[1].category, 'needs_code_check');
  assert.equal(mixed.items[1].borderline, true);
  assert.equal(mixed.items[1].duplicateOf, null);
});

test('#1118: disabled mode, missing key, timeout, HTTP error, thrown fetch, and malformed payloads fail open', async () => {
  let called = 0;
  const forbiddenFetch = async () => {
    called += 1;
    throw new Error('fetch should not be called');
  };
  const sample = [{ severity: 'HIGH', summary: 'Null dereference in parser' }];

  const preChecks = [
    [{ round: 1, findings: sample, env: { TYPESAFE_API_KEY: KEY }, fetchImpl: forbiddenFetch }, 'skipped', 'disabled'],
    [{ round: 1, findings: [], env: shadowEnv, fetchImpl: forbiddenFetch }, 'skipped', 'no_findings'],
    [{ round: 1, findings: sample, env: { HM_REVIEW_TRIAGE: 'shadow' }, fetchImpl: forbiddenFetch }, 'fail_open', 'missing_api_key'],
    [{ round: 1, findings: sample, env: { HM_REVIEW_TRIAGE: 'shadow', TYPESAFE_API_KEY: '   ' }, fetchImpl: forbiddenFetch }, 'fail_open', 'missing_api_key'],
    [{ round: 1, findings: sample, env: shadowEnv, fetchImpl: /** @type {any} */ (null) }, 'fail_open', 'fetch_unavailable'],
  ];
  for (const [params, status, reason] of preChecks) {
    const r = await runShadowFindingTriage(/** @type {any} */ (params));
    assert.equal(r.status, status, reason);
    assert.equal(r.reason, reason);
  }
  assert.equal(called, 0);

  // Timeout aborts fetch and resolves promptly.
  assert.equal(TRIAGE_TIMEOUT_MS, 10_000);
  let aborted = false;
  const hanging = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        aborted = true;
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      });
    });
  const t0 = Date.now();
  const timedOut = await runShadowFindingTriage({ round: 1, findings: sample, env: shadowEnv, fetchImpl: hanging, timeoutMs: 30 });
  assert.equal(timedOut.status, 'fail_open');
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(aborted, true);
  assert.ok(Date.now() - t0 < 5_000);

  // Fetch that ignores AbortSignal still cannot stall the hook.
  const deaf = await runShadowFindingTriage({ round: 1, findings: sample, env: shadowEnv, fetchImpl: () => new Promise(() => {}), timeoutMs: 30 });
  assert.equal(deaf.status, 'fail_open');
  assert.equal(deaf.reason, 'timeout');

  // HTTP error.
  const httpErr = await runShadowFindingTriage({
    round: 1,
    findings: sample,
    env: shadowEnv,
    fetchImpl: stubTriageFetch({ status: 503 }).fetchImpl,
  });
  assert.deepEqual([httpErr.status, httpErr.reason], ['fail_open', 'http_error']);

  // Network exception never leaks API key.
  const thrown = await runShadowFindingTriage({
    round: 1,
    findings: sample,
    env: shadowEnv,
    fetchImpl: async () => {
      throw new Error(`ECONNRESET ${KEY}`);
    },
  });
  assert.deepEqual([thrown.status, thrown.reason], ['fail_open', 'api_error']);
  assert.doesNotMatch(JSON.stringify(thrown), new RegExp(KEY));

  // Bad JSON and non-Response.
  const badJson = await runShadowFindingTriage({
    round: 1,
    findings: sample,
    env: shadowEnv,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad'); } }),
  });
  assert.deepEqual([badJson.status, badJson.reason], ['fail_open', 'invalid_response']);

  const nullRes = await runShadowFindingTriage({
    round: 1,
    findings: sample,
    env: shadowEnv,
    fetchImpl: async () => /** @type {any} */ (null),
  });
  assert.deepEqual([nullRes.status, nullRes.reason], ['fail_open', 'invalid_response']);

  // Malformed TypeSafe payloads.
  const badBodies = [
    {},
    { answers: [] },
    { answers: { cat_f0: { type: 'noul', noul: 0.9 } } },
    { answers: { cat_f0: { type: 'choice', choice: 'invented_category', confidence: 0.95 } } },
    { answers: { cat_f0: { type: 'choice', choice: 'style_or_nit', confidence: 1.4 } } },
    { answers: { cat_f0: { type: 'choice', choice: 'style_or_nit', confidence: Number.NaN } } },
    { answers: { cat_f0: { type: 'choice', choice: 'style_or_nit', confidence: '0.9' } } },
    { answers: { cat_f0: { type: 'choice', choice: 'style_or_nit' } } },
  ];
  for (const body of badBodies) {
    const r = await runShadowFindingTriage({
      round: 1,
      findings: sample,
      env: shadowEnv,
      fetchImpl: stubTriageFetch({ body }).fetchImpl,
    });
    assert.deepEqual([r.status, r.reason], ['fail_open', 'invalid_response'], JSON.stringify(body));
  }

  // Missing usage still succeeds with jevTokens: null.
  const noUsage = await runShadowFindingTriage({
    round: 1,
    findings: sample,
    env: shadowEnv,
    fetchImpl: stubTriageFetch({ usage: null }).fetchImpl,
  });
  assert.equal(noUsage.status, 'checked');
  assert.equal(noUsage.jevTokens, null);
});

// ---------------------------------------------------------------------------
// JSONL persistence & log formatting
// ---------------------------------------------------------------------------

function makeRoundDir(tempRoot) {
  const repoDir = path.join(tempRoot, 'hm-review-rounds', '0123456789abcdef');
  fs.mkdirSync(repoDir, { recursive: true });
  return path.join(repoDir, OID);
}

test('#1118: appends 0600 structured JSONL records alongside roundDir without breaking round state or leaking finding text', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1118-jsonl-'));
  try {
    const roundDir = makeRoundDir(tempRoot);
    const logPath = resolveTriageLogPath(roundDir);
    assert.ok(logPath && logPath.endsWith(path.join('0123456789abcdef', TRIAGE_LOG_FILENAME)));
    assert.equal(resolveTriageLogPath(path.join(tempRoot, 'not-a-round-dir')), null);

    const findings = extractParsedFindings(MIXED_BLOCK_REVIEW);
    const { fetchImpl } = stubTriageFetch({
      choice: (k) =>
        k === 'cat_f1'
          ? { type: 'choice', choice: 'style_or_nit', confidence: 0.9 }
          : { type: 'choice', choice: 'actionable_bug', confidence: 0.93 },
      noul: (k) => ({ type: 'noul', noul: k === 'dup_f0_f2' ? 0.91 : 0.05 }),
    });
    const triage = await runShadowFindingTriage({ round: 1, findings, env: shadowEnv, fetchImpl });

    // Record a blocked round and append shadow JSONL records.
    assert.equal(recordBlockedReviewRound(roundDir, { headOid: OID, effort: 'low', highFindings: [findings[0].summary] }), true);
    const writeRes = appendTriageShadowRecords(roundDir, triage, {
      headOid: OID,
      reviewer: 'codex',
      verdict: 'BLOCK',
      exitCode: 1,
    });
    assert.equal(writeRes.ok, true);
    assert.equal(writeRes.written, 4);
    assert.equal(writeRes.path, logPath);

    // Round state remains valid and unaffected by sibling JSONL file.
    const state = readReviewRoundState(roundDir, OID);
    assert.equal(state.invalidFile, false);
    assert.equal(state.roundsBlocked, 1);

    // Verify 0600 permissions on POSIX.
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(logPath).mode & 0o777, 0o600);
    }

    // Verify JSONL fields and zero raw finding text leakage.
    const lines = fs.readFileSync(logPath, 'utf8').trim().split('\n');
    assert.equal(lines.length, 4);
    const recs = lines.map((l) => JSON.parse(l));
    for (const rec of recs) {
      assert.equal(rec.schema, TRIAGE_SCHEMA);
      assert.equal(rec.mode, 'shadow');
      assert.equal(rec.round, 1);
      assert.ok(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(rec.severity));
      assert.ok(TRIAGE_CATEGORIES.includes(rec.category));
      assert.equal(typeof rec.confidence, 'number');
      assert.ok(rec.duplicateOf === null || typeof rec.duplicateOf === 'string');
      assert.equal(rec.jevTokens, 268);
      assert.equal(typeof rec.latencyMs, 'number');
      assert.equal(rec.suppressed, false);
    }
    assert.equal(recs[2].category, 'duplicate');
    assert.equal(recs[2].duplicateOf, 'f0');
    assert.equal(recs[0].authorityAction, 'preserve_block');
    assert.equal(recs[1].authorityAction, 'shadow_only');
    assert.doesNotMatch(fs.readFileSync(logPath, 'utf8'), /Unescaped path in spawn call/);
    assert.doesNotMatch(fs.readFileSync(logPath, 'utf8'), new RegExp(KEY));

    // Stderr log line also omits finding text and keys.
    const logLine = formatShadowTriageLogLine(triage);
    assert.ok(logLine.startsWith('[codex-review] triage-shadow '));
    assert.doesNotMatch(logLine, /Unescaped path in spawn call/);
    assert.doesNotMatch(logLine, new RegExp(KEY));

    // Clearing the passing HEAD's roundDir preserves the JSONL history for 50-100 review evaluation!
    clearReviewRoundState(roundDir, OID);
    assert.equal(fs.existsSync(logPath), true);

    // Append a fail-open record (e.g. timeout) and confirm it appends cleanly.
    const timeoutResult = await runShadowFindingTriage({
      round: 2,
      findings,
      env: shadowEnv,
      fetchImpl: () => new Promise(() => {}),
      timeoutMs: 20,
    });
    const write2 = appendTriageShadowRecords(roundDir, timeoutResult, {
      headOid: OID,
      reviewer: 'codex',
      verdict: 'BLOCK',
      exitCode: 1,
    });
    assert.equal(write2.ok, true);
    assert.equal(write2.written, 1);
    const allLines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(allLines.length, 5);
    assert.equal(allLines[4].status, 'fail_open');
    assert.equal(allLines[4].reason, 'timeout');
    assert.equal(allLines[4].round, 2);

    // Skipped results emit zero records.
    const skipped = await runShadowFindingTriage({ round: 1, findings, env: {} });
    assert.deepEqual(buildTriageShadowJsonlRecords(skipped), []);
  } finally {
    rmTemp(tempRoot);
  }
});

test('#1118: appendTriageShadowRecords refuses symlink targets cleanly (fail open)', () => {
  if (process.platform === 'win32') return;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1118-symlink-'));
  try {
    const roundDir = makeRoundDir(tempRoot);
    const logPath = resolveTriageLogPath(roundDir);
    const victim = path.join(tempRoot, 'victim.txt');
    fs.writeFileSync(victim, 'untouched\n', 'utf8');
    fs.symlinkSync(victim, logPath);

    const failOpenRes = {
      schema: TRIAGE_SCHEMA,
      mode: /** @type {'shadow'} */ ('shadow'),
      round: 1,
      status: /** @type {'fail_open'} */ ('fail_open'),
      reason: 'timeout',
      findingsCount: 1,
      items: [],
      duplicatePairs: [],
      borderlineCount: 0,
      jevTokens: null,
      latencyMs: 10,
    };
    const res = appendTriageShadowRecords(roundDir, failOpenRes, { headOid: OID, reviewer: 'codex', verdict: 'BLOCK', exitCode: 1 });
    assert.equal(res.ok, false);
    assert.equal(res.written, 0);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched\n');
  } finally {
    rmTemp(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Subprocess integration: real driver with mock reviewer and stubbed Jev fetch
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

function writeMockClaude(binDir, reviewText) {
  fs.mkdirSync(binDir, { recursive: true });
  const body = `
process.stdin.resume();
process.stdin.on('data', () => {});
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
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

function writeTriageFetchPreload(tempRoot) {
  const file = path.join(tempRoot, 'triage-fetch-stub.cjs');
  fs.writeFileSync(
    file,
    `globalThis.fetch = async (url, init) => {
  const fs = require('node:fs');
  const payload = JSON.parse(init.body);
  fs.appendFileSync(process.env.HM_TEST_TRIAGE_RECORD, JSON.stringify({ url, task: payload.state && payload.state.task, keys: Object.keys(payload.questions) }) + '\\n');
  if (process.env.HM_TEST_TRIAGE_MODE === 'http_error') {
    return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) };
  }
  const answers = {};
  for (const [k, q] of Object.entries(payload.questions)) {
    if (q.type === 'choice') {
      // Deliberately return style_or_nit even on HIGH findings to prove shadow mode never suppresses blocking!
      answers[k] = { type: 'choice', choice: 'style_or_nit', confidence: 0.94 };
    } else {
      answers[k] = { type: 'noul', noul: k === 'dup_f0_f2' ? 0.92 : 0.1 };
    }
  }
  return { ok: true, status: 200, json: async () => ({ model: 'jev-1.14.0', answers, usage: { input_tokens: 180, output_tokens: 20 } }) };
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
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: gitCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'T',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 'T',
    GIT_COMMITTER_EMAIL: 't@example.com',
  };
  for (const k of Object.keys(env)) {
    if (/^(?:GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)|HM_REVIEW_GIT_DIR|HM_REVIEW_HEAD_OID)$/i.test(k)) delete env[k];
  }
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
    if (/^(PATH|GIT_.*|HM_REVIEW.*|HM_REVIEWER|SKIP_CODEX_REVIEW|CODEX_REVIEW_FAIL_OPEN|CLAUDE_CODE_SAFE_MODE|CODEX_HOME|TYPESAFE_API_KEY|NODE_OPTIONS)$/i.test(k)) {
      continue;
    }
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
  return spawnSync(process.execPath, [REVIEW_SCRIPT, '--pre-commit', '--reviewer', 'claude'], {
    cwd: repo,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
}

function findTriageJsonlFiles(cacheDir) {
  const found = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === TRIAGE_LOG_FILENAME) found.push(full);
    }
  };
  walk(cacheDir);
  return found;
}

test('#1118 subprocess: shadow mode logs JSONL without altering BLOCK/PASS verdicts or CRITICAL/HIGH gating, and stays off by default', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1118-subproc-'));
  try {
    const { repo, gitCfg } = setupRepo(tempRoot);
    const mockDir = path.join(tempRoot, 'mock');
    const cacheDir = path.join(tempRoot, 'cache');
    const jevRecord = path.join(tempRoot, 'triage-calls.jsonl');
    const preload = writeTriageFetchPreload(tempRoot).replace(/\\/g, '/');

    // 1. Default (HM_REVIEW_TRIAGE unset): triage never runs and writes no JSONL.
    writeMockClaude(mockDir, MIXED_BLOCK_REVIEW);
    const offRun = runDriver(tempRoot, {
      repo,
      gitCfg,
      mockDir,
      extraEnv: {
        TYPESAFE_API_KEY: KEY,
        HM_TEST_TRIAGE_RECORD: jevRecord,
        NODE_OPTIONS: `--require "${preload}"`,
      },
    });
    assert.equal(offRun.status, 1, offRun.stderr);
    assert.doesNotMatch(offRun.stderr, /\[codex-review\] triage-shadow /);
    assert.equal(findTriageJsonlFiles(cacheDir).length, 0);
    assert.equal(fs.existsSync(jevRecord), false);

    // 2. Opt-in HM_REVIEW_TRIAGE=shadow on BLOCK review: even though Jev classifies HIGH findings
    //    as style_or_nit, exit code stays 1 and BLOCKED verdict is unchanged; JSONL records appended.
    const blockRun = runDriver(tempRoot, {
      repo,
      gitCfg,
      mockDir,
      extraEnv: {
        HM_REVIEW_TRIAGE: 'shadow',
        HM_REVIEW_REPEAT_CHECK: '0',
        TYPESAFE_API_KEY: KEY,
        HM_TEST_TRIAGE_RECORD: jevRecord,
        NODE_OPTIONS: `--require "${preload}"`,
      },
    });
    assert.equal(blockRun.status, 1, 'shadow triage must never turn a BLOCK into a PASS');
    assert.match(blockRun.stderr, /BLOCKED: CRITICAL or HIGH severity findings/);
    assert.match(blockRun.stderr, /\[codex-review\] triage-shadow /);
    const jsonlFiles = findTriageJsonlFiles(cacheDir);
    assert.equal(jsonlFiles.length, 1);
    const logPath = jsonlFiles[0];
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(logPath).mode & 0o777, 0o600);
    }
    const blockRecs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(blockRecs.length, 4);
    assert.equal(blockRecs[0].round, 2);
    assert.equal(blockRecs[0].severity, 'HIGH');
    assert.equal(blockRecs[0].suppressed, false);
    assert.equal(blockRecs[0].authorityAction, 'preserve_block');
    assert.equal(blockRecs[2].category, 'duplicate');
    assert.equal(blockRecs[2].duplicateOf, 'f0');

    // 3. Opt-in HM_REVIEW_TRIAGE=shadow on HTTP 503 error: fails open cleanly without altering exit code.
    const errRun = runDriver(tempRoot, {
      repo,
      gitCfg,
      mockDir,
      extraEnv: {
        HM_REVIEW_TRIAGE: 'shadow',
        HM_REVIEW_REPEAT_CHECK: '0',
        TYPESAFE_API_KEY: KEY,
        HM_TEST_TRIAGE_RECORD: jevRecord,
        HM_TEST_TRIAGE_MODE: 'http_error',
        NODE_OPTIONS: `--require "${preload}"`,
      },
    });
    assert.equal(errRun.status, 1);
    assert.match(errRun.stderr, /"status":"fail_open","reason":"http_error"/);

    // 4. Reset rounds and run PASS review with advisory MEDIUM/LOW findings: exit code stays 0,
    //    JSONL file survives clearReviewRoundState and appends the 2 advisory records!
    writeMockClaude(mockDir, ADVISORY_PASS_REVIEW);
    const passRun = runDriver(tempRoot, {
      repo,
      gitCfg,
      mockDir,
      extraEnv: {
        HM_REVIEW_RESET_ROUNDS: '1',
        HM_REVIEW_TRIAGE: 'shadow',
        TYPESAFE_API_KEY: KEY,
        HM_TEST_TRIAGE_RECORD: jevRecord,
        NODE_OPTIONS: `--require "${preload}"`,
      },
    });
    assert.equal(passRun.status, 0, passRun.stderr);
    assert.match(passRun.stdout, /PASSED adversarial pre-commit review/);
    const allRecs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(allRecs.length, 7, '4 block records + 1 fail_open record + 2 advisory pass records');
    assert.equal(allRecs[5].verdict, 'PASS');
    assert.equal(allRecs[5].severity, 'MEDIUM');
    assert.equal(allRecs[6].severity, 'LOW');
  } finally {
    rmTemp(tempRoot);
  }
});

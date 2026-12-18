import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  JEV_ALIGN_THRESHOLDS,
  JEV_CATALOG_QUESTIONS,
  JEV_ISSUE_QUESTIONS,
  JEV_MODEL,
  JEV_URL,
  alignCatalogCandidate,
  buildCatalogAlignRequest,
  buildIssueDuplicateRequest,
  callJevSystemOne,
  flattenCatalogEntries,
  matchCatalogCandidateDeterministic,
  normalizeRepoSlug,
  normalizeUrlForMatch,
  parseNoulAnswer,
  parseScoreAnswer,
  rankByBm25,
  rankDuplicateIssues,
  shortlistDuplicateIssues,
  tokenize,
  validateJevEndpoint,
} from '../../scripts/lib/jev-entity-align.mjs';
import { alignDiscoveredCandidates, formatCandidatesMarkdown } from '../../scripts/discover-radar.mjs';
import {
  DUPLICATE_COMMENT_MARKER,
  formatDuplicateLinkComment,
  main as runDuplicateLinkMain,
  parseDuplicateArgs,
  processDuplicateLinks,
} from '../../scripts/issue-duplicate-link.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURE_DIR = path.join(ROOT, 'test', 'fixtures', 'jev-entity-align-853');
const readJsonFixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8'));

const CATALOG_FX = readJsonFixture('catalog-fixtures.json');
const ISSUE_FX = readJsonFixture('issue-fixtures.json');
const JEV_FX = readJsonFixture('jev-responses.json');

// Constructed at runtime so no token-shaped literal lives in source control.
const FAKE_JEV_KEY = `ts-test-${'8a7b6c5d'.repeat(3)}`;
const FAKE_GH_TOKEN = `gh${'p'}_${'X9y8Z7w6V5'.repeat(4)}`;
const IDENTITY = { home: '/home/tester-home', user: 'tester-user', host: 'tester-host' };

function makeStubFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    return handler(url, init, calls.length);
  };
  return { impl, calls };
}

function jsonResponse(body, status = 200, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    headers: {
      get(name) {
        const lower = name.toLowerCase();
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() === lower) return v;
        }
        return null;
      },
    },
    text: async () => text,
    json: async () => JSON.parse(text),
    body: null,
  };
}

function streamingResponse(chunks, status = 200, headers = {}) {
  let idx = 0;
  let cancelled = false;
  return {
    status,
    headers: {
      get(name) {
        const lower = name.toLowerCase();
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() === lower) return v;
        }
        return null;
      },
    },
    body: {
      getReader() {
        return {
          async read() {
            if (cancelled || idx >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: chunks[idx++] };
          },
          async cancel() {
            cancelled = true;
          },
          releaseLock() {},
        };
      },
      async cancel() {
        cancelled = true;
      },
    },
  };
}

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

test('#853: URL, repo slug, tokenization, and endpoint validation handle normal and adversarial inputs', () => {
  assert.equal(normalizeRepoSlug('Upstash/Context7'), 'upstash/context7');
  assert.equal(normalizeRepoSlug('https://www.github.com/Upstash/Context7.git'), 'upstash/context7');
  assert.equal(normalizeRepoSlug('https://user:pass@github.com/a/b'), null);
  assert.equal(normalizeRepoSlug('not-a-slug'), null);

  assert.equal(normalizeUrlForMatch('https://www.Context7.com/docs/?ref=1#top'), 'context7.com/docs');
  assert.equal(normalizeUrlForMatch('https://context7.com/'), 'context7.com');
  assert.equal(normalizeUrlForMatch('https://github.com/'), null, 'bare generic host must not match');
  assert.equal(normalizeUrlForMatch('javascript:alert(1)'), null);
  assert.equal(normalizeUrlForMatch('https://user:secret@example.com/a'), null);

  assert.equal(validateJevEndpoint(JEV_URL), JEV_URL);
  assert.equal(validateJevEndpoint('http://127.0.0.1:8787/v1/systemone'), 'http://127.0.0.1:8787/v1/systemone');
  assert.equal(validateJevEndpoint('http://api.typesafe.ai/v1/systemone'), null, 'non-loopback HTTP must be rejected');
  assert.equal(validateJevEndpoint('https://u:p@api.typesafe.ai/v1/systemone'), null, 'embedded credentials rejected');

  const toks = tokenize('PlaywrightMCP_v2 / Windows-NTFS\r\njunction');
  assert.ok(toks.includes('playwright') && toks.includes('mcp') && toks.includes('windows') && toks.includes('ntfs'));
});

test('#853: BM25 shortlister ranks relevant docs deterministically and handles edge cases', () => {
  assert.deepEqual(rankByBm25('query', []), []);
  assert.deepEqual(rankByBm25('the and for', [{ id: '1', text: 'something' }]), []);

  const hits = rankByBm25('windows ntfs junction eperm doctor', [
    { id: '101', titleText: 'hm doctor EPERM NTFS junction Windows', text: 'fails reading skill junction' },
    { id: '102', titleText: 'hm doctor Windows PATH warning', text: 'inspect directory permissions' },
    { id: '103', titleText: 'Homebrew zsh completion', text: 'shell autocomplete script' },
  ]);
  assert.equal(hits[0].id, '101');
  assert.ok(hits[0].score > hits[1].score);
  assert.equal(hits.some((h) => h.id === '103'), false);
});

test('#853: deterministic catalog matching runs first and sends only shortlisted borderline candidates to Jev', async () => {
  const entries = flattenCatalogEntries(CATALOG_FX.registry);

  const exactSlug = matchCatalogCandidateDeterministic(CATALOG_FX.candidates.exactSlugMatch, entries);
  assert.equal(exactSlug.classification, 'already_tracked');
  assert.equal(exactSlug.matchedEntryId, 'mcp-context7');
  assert.equal(exactSlug.matchReason, 'exact_github_repo');
  assert.equal(exactSlug.needsJev, false);

  const exactHome = matchCatalogCandidateDeterministic(CATALOG_FX.candidates.exactHomepageMatch, entries);
  assert.equal(exactHome.classification, 'already_tracked');
  assert.equal(exactHome.matchedEntryId, 'mcp-context7');
  assert.equal(exactHome.matchReason, 'exact_homepage_url');
  assert.equal(exactHome.needsJev, false);

  const clearNew = matchCatalogCandidateDeterministic(CATALOG_FX.candidates.clearNewCandidate, entries);
  assert.equal(clearNew.classification, 'new_candidate');
  assert.equal(clearNew.needsJev, false);

  const borderlineDup = matchCatalogCandidateDeterministic(CATALOG_FX.candidates.borderlineDuplicate, entries);
  assert.equal(borderlineDup.classification, 'borderline');
  assert.equal(borderlineDup.needsJev, true);
  assert.equal(borderlineDup.shortlist[0].entry.id, 'mcp-context7');

  const borderlineNoise = matchCatalogCandidateDeterministic(CATALOG_FX.candidates.borderlineNoise, entries);
  assert.equal(borderlineNoise.classification, 'borderline');
  assert.equal(borderlineNoise.needsJev, true);
  assert.ok(borderlineNoise.borderlineReasons.some((r) => r.startsWith('noise_signal:')));

  // Verify exact matches & clear new candidates never invoke fetch even with an API key.
  const neverCalled = makeStubFetch(() => assert.fail('Jev must not be called for deterministic candidates'));
  for (const cand of [
    CATALOG_FX.candidates.exactSlugMatch,
    CATALOG_FX.candidates.exactHomepageMatch,
    CATALOG_FX.candidates.clearNewCandidate,
  ]) {
    const res = await alignCatalogCandidate(cand, entries, { apiKey: FAKE_JEV_KEY, fetchImpl: neverCalled.impl });
    assert.equal(res.source, 'deterministic');
    assert.equal(res.jev.status, 'skipped');
  }
  assert.equal(neverCalled.calls.length, 0);
});

test('#853: Jev catalog alignment batches Score + field Nouls per candidate pair and classifies tracked/noise/new/borderline', async () => {
  const entries = flattenCatalogEntries(CATALOG_FX.registry);

  const { impl, calls } = makeStubFetch((_url, init) => {
    const req = JSON.parse(init.body);
    assert.equal(req.model, JEV_MODEL);
    assert.equal(req.questions.candidate_relevance.type, 'score');
    assert.equal(req.questions.is_catalog_noise.type, 'noul');
    const repo = req.state.candidate.github_repo;
    if (repo === 'upstash-labs/context7-mcp-server') {
      assert.equal(req.questions.pair_1_alignment.type, 'score');
      assert.equal(req.questions.pair_1_same_project.type, 'noul');
      assert.equal(req.questions.pair_1_same_identity.type, 'noul');
      return jsonResponse(JEV_FX.catalogTracked);
    }
    if (repo === 'sample-org/mcp-starter-boilerplate') {
      return jsonResponse(JEV_FX.catalogNoise);
    }
    if (repo === 'sample-org/playwright-a11y-mcp') {
      return jsonResponse(JEV_FX.catalogNewDistinct);
    }
    return jsonResponse(JEV_FX.catalogBorderlineAmbiguous);
  });

  const batch = [
    CATALOG_FX.candidates.exactHomepageMatch,
    CATALOG_FX.candidates.borderlineDuplicate,
    CATALOG_FX.candidates.borderlineNoise,
    CATALOG_FX.candidates.borderlineNewTool,
    CATALOG_FX.candidates.clearNewCandidate,
  ];
  const { alignedCandidates, report } = await alignDiscoveredCandidates(batch, CATALOG_FX.registry, {
    apiKey: FAKE_JEV_KEY,
    fetchImpl: impl,
  });

  // Strictly advisory: never drops any candidate from the report!
  assert.equal(alignedCandidates.length, batch.length);
  assert.equal(report.advisoryOnly, true);
  assert.equal(calls.length, 3, 'only the 3 borderline candidates must call Jev');
  assert.equal(calls[0].url, JEV_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${FAKE_JEV_KEY}`);
  assert.ok(calls[0].init.signal instanceof AbortSignal);

  assert.equal(report.results[0].classification, 'already_tracked');
  assert.equal(report.results[0].source, 'deterministic');
  assert.equal(report.results[1].classification, 'already_tracked');
  assert.equal(report.results[1].source, 'jev');
  assert.equal(report.results[1].matchedEntryId, 'mcp-context7');
  assert.equal(report.results[2].classification, 'noise');
  assert.equal(report.results[2].source, 'jev');
  assert.equal(report.results[3].classification, 'new_candidate');
  assert.equal(report.results[3].source, 'jev');
  assert.equal(report.results[4].classification, 'new_candidate');
  assert.equal(report.results[4].source, 'deterministic');

  assert.equal(report.totals.deterministicResolved, 2);
  assert.equal(report.totals.borderlineSentToJev, 3);
  assert.equal(report.totals.jevSucceeded, 3);
  assert.equal(report.totals.jevFailedOpen, 0);
  assert.ok(report.totals.jevInputTokens > 0);

  // Ambiguous Jev answer stays borderline (never dropped, never falsely marked tracked/noise).
  const ambig = await alignCatalogCandidate(
    { name: 'Mystery Tool', category: 'utilities', githubRepo: 'sample-org/mystery', description: 'Short' },
    entries,
    { apiKey: FAKE_JEV_KEY, fetchImpl: impl },
  );
  assert.equal(ambig.classification, 'borderline');
  assert.equal(ambig.source, 'jev');

  // Markdown summary keeps every candidate visible and renders escaped Advisory Alignment column.
  const md = formatCandidatesMarkdown(alignedCandidates, [], report);
  assert.ok(md.includes('| Advisory Alignment |'));
  assert.ok(md.includes('already\\_tracked -&gt; mcp-context7 \\(jev\\)'));
  assert.ok(md.includes('noise \\(jev\\)'));
  assert.ok(md.includes('new\\_candidate \\(deterministic\\)'));
  assert.ok(md.includes('Advisory entity alignment (report only; never drops entries)'));

  // Backwards-compatible 2-arg formatCandidatesMarkdown still omits the advisory column when unannotated.
  const plainMd = formatCandidatesMarkdown([CATALOG_FX.candidates.clearNewCandidate], []);
  assert.equal(plainMd.includes('Advisory Alignment'), false);
});

test('#853: callJevSystemOne fails open on missing key, timeout, redirect, HTTP error, oversized body, and malformed JSON', async () => {
  const req = buildCatalogAlignRequest(CATALOG_FX.candidates.borderlineNoise, []).request;
  const neverCalled = makeStubFetch(() => assert.fail('fetch must not run'));

  assert.equal((await callJevSystemOne(req, { apiKey: '', fetchImpl: neverCalled.impl })).reason, 'no_api_key');
  assert.equal((await callJevSystemOne(req, { apiKey: FAKE_JEV_KEY, endpoint: 'http://example.com', fetchImpl: neverCalled.impl })).reason, 'invalid_endpoint');

  const timedOut = await callJevSystemOne(req, { apiKey: FAKE_JEV_KEY, fetchImpl: abortableHang, timeoutMs: 25 });
  assert.equal(timedOut.status, 'error');
  assert.equal(timedOut.reason, 'timeout');

  const netErr = await callJevSystemOne(req, {
    apiKey: FAKE_JEV_KEY,
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.equal(netErr.reason, 'network');

  const redir = await callJevSystemOne(req, {
    apiKey: FAKE_JEV_KEY,
    fetchImpl: async () => jsonResponse({}, 302, { location: 'https://evil.example/' }),
  });
  assert.equal(redir.reason, 'redirect_blocked');

  const http503 = await callJevSystemOne(req, {
    apiKey: FAKE_JEV_KEY,
    fetchImpl: async () => jsonResponse({ error: 'busy' }, 503),
  });
  assert.equal(http503.reason, 'http_503');

  const declaredHuge = await callJevSystemOne(req, {
    apiKey: FAKE_JEV_KEY,
    fetchImpl: async () => jsonResponse({}, 200, { 'content-length': '9999999' }),
    maxResponseBytes: 1024,
  });
  assert.equal(declaredHuge.reason, 'response_too_large');

  const streamedHuge = await callJevSystemOne(req, {
    apiKey: FAKE_JEV_KEY,
    fetchImpl: async () => streamingResponse([Buffer.alloc(600, 97), Buffer.alloc(600, 98)]),
    maxResponseBytes: 1024,
  });
  assert.equal(streamedHuge.reason, 'response_too_large');

  const badJson = await callJevSystemOne(req, {
    apiKey: FAKE_JEV_KEY,
    fetchImpl: async () => jsonResponse('{not json', 200),
  });
  assert.equal(badJson.reason, 'malformed_json');

  // Verify streaming valid JSON works cleanly too.
  const okStream = await callJevSystemOne(req, {
    apiKey: FAKE_JEV_KEY,
    fetchImpl: async () => streamingResponse([Buffer.from(JSON.stringify(JEV_FX.catalogNoise), 'utf8')]),
  });
  assert.equal(okStream.status, 'ok');

  // Verify schema parsers reject invalid score/noul answers.
  assert.equal(parseScoreAnswer({ type: 'score', score: 9, probabilities: { '0': 1, '1': 0, '2': 0 } }, 3), null);
  assert.equal(parseScoreAnswer({ type: 'score', score: 1, probabilities: { '0': 1 } }, 3), null);
  assert.equal(parseNoulAnswer({ type: 'noul', noul: 1.5 }), null);
  assert.equal(parseNoulAnswer({ type: 'choice', choice: 'a' }), null);

  // High-level catalog alignment fails open cleanly when key is missing or answers are malformed.
  const entries = flattenCatalogEntries(CATALOG_FX.registry);
  const noKeyRes = await alignCatalogCandidate(CATALOG_FX.candidates.borderlineDuplicate, entries, {
    apiKey: '',
    fetchImpl: neverCalled.impl,
  });
  assert.equal(noKeyRes.classification, 'borderline');
  assert.equal(noKeyRes.source, 'deterministic_fail_open');
  assert.equal(noKeyRes.jev.reason, 'no_api_key');

  const badAnsRes = await alignCatalogCandidate(CATALOG_FX.candidates.borderlineDuplicate, entries, {
    apiKey: FAKE_JEV_KEY,
    fetchImpl: async () => jsonResponse({ model: JEV_MODEL, answers: { candidate_relevance: { type: 'score', score: 'bad' } } }),
  });
  assert.equal(badAnsRes.source, 'deterministic_fail_open');
  assert.equal(badAnsRes.jev.reason, 'malformed_answers');
});

test('#853: issue duplicate shortlister excludes self/PRs/closed issues, catches exact titles, and batches Jev re-ranking', async () => {
  // 1. Deterministic shortlist filters PR (#104) and closed issue (#105), keeps #101 & #102, drops unrelated #103.
  const stage1 = shortlistDuplicateIssues(ISSUE_FX.newIssue, ISSUE_FX.openIssues);
  assert.equal(stage1.deterministicMatches.length, 0);
  assert.equal(stage1.totalEvaluated, 3);
  assert.deepEqual(
    stage1.shortlist.map((s) => s.issue.number),
    [101, 102],
  );

  // 2. Exact normalized title match surfaces deterministically without calling Jev when no other BM25 hits needed,
  // and never sends the exact-title issue to Jev.
  const exactStage = shortlistDuplicateIssues(ISSUE_FX.exactTitleNewIssue, ISSUE_FX.openIssues);
  assert.deepEqual(
    exactStage.deterministicMatches.map((m) => m.issue.number),
    [101],
  );
  assert.equal(exactStage.shortlist.some((s) => s.issue.number === 101), false);

  // 3. Completely unrelated issue makes 0 Jev calls.
  const neverCalled = makeStubFetch(() => assert.fail('must not call Jev when shortlist is empty'));
  const unrelated = await rankDuplicateIssues(ISSUE_FX.unrelatedNewIssue, ISSUE_FX.openIssues, {
    apiKey: FAKE_JEV_KEY,
    fetchImpl: neverCalled.impl,
  });
  assert.equal(unrelated.shortlistCount, 0);
  assert.equal(unrelated.likelyDuplicates.length, 0);
  assert.equal(unrelated.jev.reason, 'no_bm25_candidates');

  // 4. Batched Jev re-ranking request redacts secrets/paths and separates true duplicate (#101) from related (#102).
  const leakyIssue = {
    ...ISSUE_FX.newIssue,
    body: `${ISSUE_FX.newIssue.body}\nToken=${FAKE_GH_TOKEN} user=tester-user@tester-host path=/home/tester-home/.env`,
  };
  const { impl, calls } = makeStubFetch((_url, init) => {
    const req = JSON.parse(init.body);
    assert.equal(req.model, JEV_MODEL);
    const serialized = JSON.stringify(req.state);
    assert.equal(serialized.includes(FAKE_GH_TOKEN), false, 'token must be redacted before sending to Jev');
    assert.equal(serialized.includes('tester-user'), false, 'username must be redacted');
    assert.equal(serialized.includes('tester-host'), false, 'hostname must be redacted');
    assert.equal(req.questions.issue_101_dup_score.type, 'score');
    assert.equal(req.questions.issue_101_same_root_cause.type, 'noul');
    assert.equal(req.questions.issue_101_same_component.type, 'noul');
    assert.equal(req.questions.issue_102_dup_score.type, 'score');
    return jsonResponse(JEV_FX.issueRerankMixed);
  });

  const ranked = await rankDuplicateIssues(leakyIssue, ISSUE_FX.openIssues, {
    apiKey: FAKE_JEV_KEY,
    fetchImpl: impl,
    redactOpts: { secrets: [FAKE_GH_TOKEN, FAKE_JEV_KEY], ...IDENTITY },
  });
  assert.equal(calls.length, 1, 'all shortlisted open issues must be batched into one Jev POST');
  assert.equal(ranked.advisoryOnly, true);
  assert.equal(ranked.jev.status, 'ok');
  assert.deepEqual(
    ranked.likelyDuplicates.map((d) => d.number),
    [101],
  );
  assert.equal(ranked.candidates.length, 2);
  assert.equal(ranked.candidates[1].number, 102);
  assert.equal(ranked.candidates[1].likelyDuplicate, false);

  // 5. Fail-open when Jev times out: does NOT surface unverified BM25 candidates as likely duplicates.
  const failedOpen = await rankDuplicateIssues(ISSUE_FX.newIssue, ISSUE_FX.openIssues, {
    apiKey: FAKE_JEV_KEY,
    fetchImpl: abortableHang,
    timeoutMs: 20,
  });
  assert.equal(failedOpen.jev.status, 'error');
  assert.equal(failedOpen.jev.reason, 'timeout');
  assert.equal(failedOpen.likelyDuplicates.length, 0);
});

test('#853: issue-duplicate-link CLI is strictly advisory, idempotent, redacts/escapes markdown, writes atomic 0600 JSON, and never closes issues', async (t) => {
  // Verify bad args exit 2 without touching GitHub or Jev.
  let errOut = '';
  const badCode = await runDuplicateLinkMain(['--repo', 'bad repo', '--issue', '1'], {
    env: {},
    stderr: (s) => {
      errOut += s;
    },
  });
  assert.equal(badCode, 2);
  assert.match(errOut, /Invalid or missing --repo/);

  // Verify parseDuplicateArgs validates bounds.
  assert.throws(() => parseDuplicateArgs(['--repo', 'o/r', '--issue', '0'], {}), /--issue/);
  assert.throws(() => parseDuplicateArgs(['--repo', 'o/r', '--issue', '5', '--max-open', '999'], {}), /--max-open/);

  // Mock gh recording every call and asserting no issue PATCH/close ever occurs.
  const ghCalls = [];
  const existingComments = [];
  const mockGh = async (args, opts = {}) => {
    ghCalls.push({ args, stdin: opts.stdin });
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (args.includes('--method') && args.includes('PATCH') && /^repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(route)) {
      assert.fail('Advisory workflow must NEVER PATCH or close the issue itself');
    }
    if (route === 'repos/o/r/issues/999') {
      return { code: 0, stdout: JSON.stringify(ISSUE_FX.newIssue), stderr: '' };
    }
    if (route.startsWith('repos/o/r/issues?state=open')) {
      return { code: 0, stdout: JSON.stringify(ISSUE_FX.openIssues), stderr: '' };
    }
    if (route.startsWith('repos/o/r/issues/999/comments')) {
      if (args.includes('POST')) {
        const body = JSON.parse(opts.stdin).body;
        existingComments.push({ id: 555, body });
        return { code: 0, stdout: JSON.stringify({ id: 555 }), stderr: '' };
      }
      return { code: 0, stdout: JSON.stringify(existingComments), stderr: '' };
    }
    if (route === 'repos/o/r/issues/comments/555' && args.includes('PATCH')) {
      existingComments[0].body = JSON.parse(opts.stdin).body;
      return { code: 0, stdout: JSON.stringify({ id: 555 }), stderr: '' };
    }
    return { code: 1, stdout: '', stderr: `unexpected route: ${route}` };
  };

  const { impl } = makeStubFetch(() => jsonResponse(JEV_FX.issueRerankMixed));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-jev-853-'));
  t.after(() => rmTemp(tmpDir));
  const outPath = path.join(tmpDir, 'duplicate-links.json');
  const summaryPath = path.join(tmpDir, 'summary.md');

  // First run: creates ONE advisory comment and writes atomic 0600 telemetry report.
  const exit1 = await runDuplicateLinkMain(
    ['--repo', 'o/r', '--issue', '999', '--comment', '--out', outPath, '--summary', summaryPath],
    {
      env: { TYPESAFE_API_KEY: FAKE_JEV_KEY },
      gh: mockGh,
      fetchImpl: impl,
    },
  );
  assert.equal(exit1, 0);
  assert.equal(existingComments.length, 1);
  assert.ok(existingComments[0].body.startsWith(DUPLICATE_COMMENT_MARKER));
  assert.ok(existingComments[0].body.includes('#101'));
  assert.ok(existingComments[0].body.includes('never closes issues automatically'));

  const writtenReport = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(writtenReport.advisoryOnly, true);
  assert.equal(writtenReport.commentAction, 'created');
  if (process.platform !== 'win32') {
    const mode = fs.statSync(outPath).mode & 0o777;
    assert.equal(mode, 0o600, 'telemetry JSON must be written atomically with mode 0600');
  }
  assert.ok(fs.readFileSync(summaryPath, 'utf8').includes('#101'));

  // Second run: updates the existing marker comment idempotently instead of posting a duplicate comment.
  const res2 = await processDuplicateLinks(
    { repo: 'o/r', issueNumber: 999, comment: true, env: { TYPESAFE_API_KEY: FAKE_JEV_KEY } },
    { gh: mockGh, fetchImpl: impl },
  );
  assert.equal(res2.commentAction, 'updated');
  assert.equal(existingComments.length, 1);

  // Runtime GitHub API failure fails open with exit 0.
  let failStderr = '';
  const exitFail = await runDuplicateLinkMain(['--repo', 'o/r', '--issue', '999', '--comment'], {
    env: {},
    gh: async () => ({ code: 1, stdout: '', stderr: 'HTTP 502' }),
    stderr: (s) => {
      failStderr += s;
    },
  });
  assert.equal(exitFail, 0);
  assert.match(failStderr, /Fail-open/);

  // Comment formatter escapes malicious markdown links, HTML, and @mentions.
  const escaped = formatDuplicateLinkComment({
    issueNumber: 999,
    likelyDuplicates: [
      {
        number: 42,
        title: 'Evil [link](https://evil.example) <script>x</script> @everyone',
        source: 'deterministic',
      },
    ],
  });
  assert.ok(escaped && !escaped.includes('[link](https://evil.example)'));
  assert.ok(!escaped.includes('<script>'));
  assert.ok(!escaped.includes('@everyone'));
});

test('#853: workflow wiring and centralized Jev question definitions satisfy security and advisory invariants', () => {
  assert.equal(JEV_CATALOG_QUESTIONS.candidateRelevance.type, 'score');
  assert.equal(JEV_CATALOG_QUESTIONS.isCatalogNoise.type, 'noul');
  assert.equal(JEV_ISSUE_QUESTIONS.dupScoreCriteria.length, 3);
  assert.ok(JEV_ALIGN_THRESHOLDS.issueDupMinRootCauseNoul >= 0.7);

  const issueHygiene = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'issue-hygiene.yml'), 'utf8');
  assert.match(issueHygiene, /^permissions: \{\}$/m);
  const hygieneJob = issueHygiene.match(/^  hygiene:\r?\n(?: {4}.*\r?\n)+/m)?.[0] ?? '';
  assert.match(hygieneJob, /^    permissions:\r?\n      issues: write$/m);
  assert.match(issueHygiene, /duplicate-links:/);
  assert.match(issueHygiene, /if: github\.event_name == 'issues' && github\.event\.action == 'opened' && github\.event\.issue\.pull_request == null/);
  assert.match(issueHygiene, /timeout-minutes: 5/);
  assert.match(issueHygiene, /continue-on-error: true/);
  assert.match(issueHygiene, /ref: refs\/heads\/main/);
  assert.match(issueHygiene, /persist-credentials: false/);
  assert.match(issueHygiene, /scripts\/issue-duplicate-link\.mjs/);
  assert.match(issueHygiene, /scripts\/lib\/jev-entity-align\.mjs/);
  assert.match(issueHygiene, /TYPESAFE_API_KEY: \$\{\{ secrets\.TYPESAFE_API_KEY \}\}/);

  const refreshRegistry = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'refresh-registry.yml'), 'utf8');
  assert.match(refreshRegistry, /TYPESAFE_API_KEY: \$\{\{ secrets\.TYPESAFE_API_KEY \}\}/);
  assert.match(refreshRegistry, /--align-report/);

  // Verify buildIssueDuplicateRequest keeps all state paths referenced in questions.
  const req = buildIssueDuplicateRequest(ISSUE_FX.newIssue, [
    { issue: ISSUE_FX.openIssues[0], bm25Score: 5.1, matchedTerms: ['doctor', 'eperm'] },
  ]).request;
  assert.ok(req.questions.issue_101_dup_score.instructions.includes('`new_issue`'));
  assert.ok(req.questions.issue_101_dup_score.instructions.includes('`candidates.issue_101`'));

  // Verify issue-hygiene.yml sparse-checkout covers every transitive local import of issue-duplicate-link.mjs.
  const sparseMatch = issueHygiene.match(/^ {10}sparse-checkout: \|\n((?: {12}\S+\n)+)/m);
  assert.ok(sparseMatch, 'duplicate-links must declare sparse-checkout patterns');
  const patterns = sparseMatch[1].trim().split('\n').map((l) => l.trim());
  const visited = new Set();
  const visit = (rel) => {
    const norm = rel.replace(/\\/g, '/');
    if (visited.has(norm)) return;
    visited.add(norm);
    const src = fs.readFileSync(path.join(ROOT, ...norm.split('/')), 'utf8');
    for (const m of src.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g)) {
      visit(path.posix.normalize(path.posix.join(path.posix.dirname(norm), m[1])));
    }
  };
  visit('scripts/issue-duplicate-link.mjs');
  for (const dep of visited) {
    const covered = patterns.some((pat) => {
      const clean = pat.replace(/^\//, '');
      return clean.endsWith('/') ? dep.startsWith(clean) : dep === clean;
    });
    assert.ok(covered, `issue-hygiene.yml sparse-checkout must include transitive import ${dep}`);
  }
});

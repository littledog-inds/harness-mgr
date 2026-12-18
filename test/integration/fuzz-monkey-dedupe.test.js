import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADOPTION_GATE,
  DEFAULT_MERGE_THRESHOLD,
  JEV_MODEL,
  JEV_TIMEOUT_MS,
  JEV_URL,
  askJevPair,
  buildAdvisoryGroups,
  buildJevPairRequest,
  computeExactSignature,
  dedupeTapes,
  evaluateBlindPairs,
  formatDedupeSummary,
  formatEvalSummary,
  groupExactTapes,
  inferPlatform,
  normalizeTape,
  parseJevPairResponse,
} from '../../scripts/lib/fuzz-monkey-dedupe-core.mjs';
import { loadBlindEvalManifest, loadTapesFromPaths, main, parseDedupeArgs } from '../../scripts/fuzz-monkey-dedupe.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'fuzz-monkey-dedupe-843');
const IDENTITY = { home: '/home/tester-home', user: 'tester-user', host: 'tester-host' };
// Constructed at runtime so no token-shaped literal is committed.
const FAKE_API_KEY = `ts-key-${'9a8b7c6d'.repeat(3)}`;
const FAKE_GH_TOKEN = `gh${'p'}_${'X1y2Z3w4V5'.repeat(4)}`;

function jevNoulBody(noul, { tokens = 640, outTokens = 8, model = JEV_MODEL } = {}) {
  return {
    model,
    answers: {
      investigate_together: { type: 'noul', noul },
    },
    usage: { input_tokens: tokens, output_tokens: outTokens },
  };
}

function stubFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return handler(url, init, calls.length - 1);
  };
  return { impl, calls };
}

const okResponse = (body) => ({ status: 200, json: async () => body });

/**
 * Hanging fetch that resolves only when `init.signal` aborts. Uses a ref'd guard timer (cleared on
 * abort) because `AbortSignal.timeout()` uses an unref'd timer on Node 20/22.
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
      { once: true }
    );
  });
}

function loadFixtureTape(relPath) {
  const abs = path.join(FIXTURES, relPath);
  const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const tape = normalizeTape(raw, { tapeId: relPath, filePath: abs, identity: IDENTITY });
  assert.ok(tape, `expected valid tape at ${relPath}`);
  return tape;
}

test('#843: constants pin jev-1.14.0, 5s timeout, adoption gate, and zero npm runtime dependencies', () => {
  assert.equal(JEV_MODEL, 'jev-1.14.0');
  assert.equal(JEV_TIMEOUT_MS, 5_000);
  assert.equal(JEV_URL, 'https://api.typesafe.ai/v1/systemone');
  assert.deepEqual(ADOPTION_GATE, { minPrecision: 0.95, maxFalseMerges: 0, minTriageReductionPct: 25 });
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
});

test('#843: inferPlatform handles explicit platform, cross-OS separators, and leaf-first precedence', () => {
  assert.equal(inferPlatform({ platform: 'win32' }, '/tmp/linux/tape.json'), 'win32');
  assert.equal(inferPlatform({ plan: { platform: 'darwin' } }, ''), 'darwin');
  assert.equal(
    inferPlatform({}, '/home/ubuntu/work/fuzz-monkey-lifecycle-tapes-windows-latest/seed-42/tape.json'),
    'win32',
    'leaf artifact OS wins over ancestor /home/ubuntu'
  );
  assert.equal(
    inferPlatform({}, 'C:\\actions\\fuzz-monkey-lifecycle-tapes-macos-latest\\seed-7\\tape.json'),
    'darwin'
  );
  assert.equal(
    inferPlatform({}, '/artifacts/fuzz-monkey-downlevel-linux-container/seed-9/tape.json'),
    'linux-container'
  );
  assert.equal(inferPlatform({}, '/artifacts/fuzz-monkey-lifecycle-tapes-ubuntu-latest/seed-1/tape.json'), 'linux');
  assert.equal(inferPlatform({}, '/artifacts/seed-1/tape.json'), 'unknown');
  assert.equal(inferPlatform({ platform: 'custom-secret-token' }, ''), 'unknown', 'unrecognized platform maps to unknown');
});

test('#843: normalizeTape supports lifecycle, legacy chaos, downlevel, and fuzz-remote tapes', () => {
  const lifecycle = loadFixtureTape('exact-match-macos/seed-101/tape.json');
  assert.equal(lifecycle.kind, 'hm-fuzz-monkey-lifecycle-tape');
  assert.equal(lifecycle.os, 'darwin');
  assert.equal(lifecycle.violationId, 'install-failed');
  assert.equal(lifecycle.failingAction, 'install');
  assert.deepEqual(lifecycle.shrunkActions, ['fault (fault=bom)', 'install lsp-svelte (lsp)']);

  const downlevel = loadFixtureTape('downlevel-win32/seed-501/tape.json');
  assert.equal(downlevel.kind, 'hm-downlevel-tape');
  assert.equal(downlevel.os, 'win32');
  assert.equal(downlevel.violationId, 'reinstall-stale-version');
  assert.equal(downlevel.failingAction, 'reinstall');
  assert.equal(downlevel.profile, 'winget-only');

  const legacy = loadFixtureTape('legacy-chaos-linux/seed-502/tape.json');
  assert.equal(legacy.kind, 'hm-chaos-lifecycle-tape');
  assert.equal(legacy.os, 'linux');
  assert.equal(legacy.violationId, 'install-false-success');

  const remoteTape = normalizeTape(
    {
      schemaVersion: 1,
      fuzz: {
        seed: 444,
        violation: { id: 'tui-frame-overflow', action: 'resize', detail: 'frame exceeded 60x18' },
        actions: [{ type: 'resize', cols: 60, rows: 18 }, { type: 'keys', keys: ['j', 'enter'] }],
      },
    },
    { tapeId: 'remote-linux/tape.json', filePath: 'remote-linux/tape.json', identity: IDENTITY }
  );
  assert.ok(remoteTape);
  assert.equal(remoteTape.kind, 'hm-fuzz-remote-tape');
  assert.equal(remoteTape.os, 'linux');
  assert.deepEqual(remoteTape.shrunkActions, ['resize 60x18', 'keys j enter']);

  assert.equal(normalizeTape({ schema: 1, walk: [] }, { tapeId: 'plan.json', identity: IDENTITY }), null);
  assert.equal(normalizeTape(null, { tapeId: 'bad.json', identity: IDENTITY }), null);
  assert.equal(
    normalizeTape({ kind: 'hm-downlevel-tape', violation: {} }, { tapeId: 'empty-v.json', identity: IDENTITY }),
    null,
    'tapes without a usable violation identifier must not collapse into an exact group'
  );

  // Unshrunk lifecycle tape uses violation.step for item metadata and truncates actions there.
  const unshrunk = normalizeTape(
    {
      kind: 'hm-fuzz-monkey-lifecycle-tape',
      schema: 1,
      seed: 77,
      originalSteps: 3,
      violation: { step: 1, action: 'install', id: 'install-failed', detail: 'install err' },
      plan: {
        walk: [
          { i: 0, action: 'fault', fault: 'bom' },
          { i: 1, action: 'install', item: 'lsp-svelte', kind: 'lsp' },
          { i: 2, action: 'uninstall', item: 'other-unexecuted-item', kind: 'utility' },
        ],
      },
    },
    { tapeId: 'unshrunk/tape.json', identity: IDENTITY }
  );
  assert.ok(unshrunk);
  assert.equal(unshrunk.item, 'lsp-svelte');
  assert.deepEqual(unshrunk.shrunkActions, ['fault (fault=bom)', 'install lsp-svelte (lsp)']);
});

test('#843: exact match pair collapses without invoking Jev and counts baseline opportunity', async () => {
  const macTape = loadFixtureTape('exact-match-macos/seed-101/tape.json');
  const linuxTape = loadFixtureTape('exact-match-linux/seed-202/tape.json');
  assert.equal(macTape.exactSignature, linuxTape.exactSignature);
  assert.notEqual(macTape.os, linuxTape.os);

  const fetchStub = stubFetch(async () => {
    throw new Error('fetch should never be called for exact-matched pairs');
  });

  const report = await dedupeTapes([macTape, linuxTape], {
    apiKey: FAKE_API_KEY,
    fetchImpl: fetchStub.impl,
    identity: IDENTITY,
  });

  assert.equal(fetchStub.calls.length, 0);
  assert.equal(report.baseline.total_tapes, 2);
  assert.equal(report.baseline.exact_groups, 1);
  assert.equal(report.baseline.exact_collapsed_tapes, 1);
  assert.equal(report.baseline.exact_reduction_pct, 50);
  assert.equal(report.baseline.residual_pairs, 0);
  assert.equal(report.baseline.cross_os_exact_groups, 1);
  assert.equal(report.advisory_groups.length, 1);
  assert.equal(report.advisory_groups[0].source, 'exact');
  assert.deepEqual(report.advisory_groups[0].oses, ['darwin', 'linux']);
  assert.deepEqual(report.advisory_groups[0].tape_ids, [macTape.tapeId, linuxTape.tapeId]);
});

test('#843: baseline opportunity counts exact groups across full fixture tree without invoking Jev', async () => {
  const { tapes, skippedFiles } = loadTapesFromPaths([FIXTURES], { identity: IDENTITY });
  assert.equal(tapes.length, 9);
  assert.deepEqual(skippedFiles, []);

  const fetchStub = stubFetch(async () => {
    throw new Error('baseline mode must never call fetch');
  });
  const report = await dedupeTapes(tapes, {
    apiKey: FAKE_API_KEY,
    fetchImpl: fetchStub.impl,
    exactOnly: true,
    identity: IDENTITY,
  });

  assert.equal(fetchStub.calls.length, 0);
  assert.equal(report.mode, 'baseline-exact');
  assert.equal(report.baseline.total_tapes, 9);
  assert.equal(report.baseline.exact_groups, 8);
  assert.equal(report.baseline.exact_collapsed_tapes, 1);
  assert.equal(report.baseline.residual_pairs, 28);
  assert.equal(report.advisory_groups.length, 8);
  const allTapeIds = report.advisory_groups.flatMap((g) => g.tape_ids).sort();
  assert.deepEqual(allTapeIds, tapes.map((t) => t.tapeId).sort(), 'no tape is ever dropped');
});

test('#843: Jev match merges residual cross-OS pair with pinned jev-1.14.0 single Noul and keeps all tapes', async () => {
  const linuxTape = loadFixtureTape('jev-match-linux/seed-301/tape.json');
  const winTape = loadFixtureTape('jev-match-windows/seed-302/tape.json');
  assert.notEqual(linuxTape.exactSignature, winTape.exactSignature);

  const fetchStub = stubFetch(async () => okResponse(jevNoulBody(0.93, { tokens: 512, outTokens: 6 })));

  const report = await dedupeTapes([linuxTape, winTape], {
    apiKey: FAKE_API_KEY,
    fetchImpl: fetchStub.impl,
    identity: IDENTITY,
  });

  assert.equal(fetchStub.calls.length, 1);
  assert.equal(fetchStub.calls[0].url, JEV_URL);
  assert.equal(fetchStub.calls[0].init.method, 'POST');
  assert.equal(fetchStub.calls[0].init.redirect, 'error', 'must reject HTTP redirects');
  assert.equal(fetchStub.calls[0].init.headers.authorization, `Bearer ${FAKE_API_KEY}`);
  assert.equal(fetchStub.calls[0].body.model, 'jev-1.14.0');
  assert.deepEqual(Object.keys(fetchStub.calls[0].body.questions), ['investigate_together']);
  assert.equal(fetchStub.calls[0].body.questions.investigate_together.type, 'noul');
  assert.equal(fetchStub.calls[0].body.state.failure_a.os, 'linux');
  assert.equal(fetchStub.calls[0].body.state.failure_b.os, 'win32');
  assert.equal(fetchStub.calls[0].body.state.failure_a.tape_kind, 'hm-fuzz-monkey-lifecycle-tape');
  assert.equal(fetchStub.calls[0].body.state.failure_b.tape_kind, 'hm-fuzz-monkey-lifecycle-tape');
  assert.ok(fetchStub.calls[0].body.state.failure_a.shrunk_actions.length > 0);
  assert.ok(fetchStub.calls[0].body.state.failure_b.shrunk_actions.length > 0);

  assert.equal(report.baseline.exact_groups, 2);
  assert.equal(report.baseline.residual_pairs, 1);
  assert.equal(report.totals.jev_suggested_merges, 1);
  assert.equal(report.totals.jev_groups_collapsed, 1);
  assert.equal(report.totals.jev_input_tokens, 512);
  assert.equal(report.advisory_groups.length, 1);
  assert.equal(report.advisory_groups[0].source, 'exact+jev');
  assert.deepEqual(report.advisory_groups[0].oses, ['linux', 'win32']);
  assert.deepEqual(report.advisory_groups[0].tape_ids, [linuxTape.tapeId, winTape.tapeId]);
});

test('#843: Jev split keeps unrelated failures separate and drops no tapes', async () => {
  const faultTape = loadFixtureTape('jev-split-macos/seed-401/tape.json');
  const discoverTape = loadFixtureTape('jev-split-linux/seed-402/tape.json');

  const fetchStub = stubFetch(async () => okResponse(jevNoulBody(0.12)));

  const report = await dedupeTapes([faultTape, discoverTape], {
    apiKey: FAKE_API_KEY,
    fetchImpl: fetchStub.impl,
    identity: IDENTITY,
  });

  assert.equal(fetchStub.calls.length, 1);
  assert.equal(report.pair_evaluations[0].status, 'ok');
  assert.equal(report.pair_evaluations[0].noul, 0.12);
  assert.equal(report.pair_evaluations[0].verdict, 'separate');
  assert.equal(report.totals.jev_suggested_merges, 0);
  assert.equal(report.advisory_groups.length, 2);
  assert.deepEqual(
    report.advisory_groups.flatMap((g) => g.tape_ids),
    [faultTape.tapeId, discoverTape.tapeId]
  );
});

test('#843: parseJevPairResponse enforces strict finite [0, 1] bounds', () => {
  assert.equal(parseJevPairResponse(jevNoulBody(0))?.noul, 0);
  assert.equal(parseJevPairResponse(jevNoulBody(0.5))?.noul, 0.5);
  assert.equal(parseJevPairResponse(jevNoulBody(1))?.noul, 1);

  for (const bad of [-0.001, 1.001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '0.9', null, undefined]) {
    assert.equal(parseJevPairResponse(jevNoulBody(bad)), null, `must reject noul=${String(bad)}`);
  }
  assert.equal(parseJevPairResponse({ model: JEV_MODEL, answers: { investigate_together: { type: 'choice', noul: 0.9 } } }), null);
  assert.equal(parseJevPairResponse({ model: JEV_MODEL, answers: {} }), null);
  assert.equal(parseJevPairResponse(null), null);
  const weirdUsage = parseJevPairResponse({
    model: JEV_MODEL,
    answers: { investigate_together: { type: 'noul', noul: 0.75 } },
    usage: { input_tokens: { toString: null }, output_tokens: { toString: null } },
  });
  assert.equal(weirdUsage?.noul, 0.75);
  assert.equal(weirdUsage?.inputTokens, 0);
  assert.equal(weirdUsage?.outputTokens, 0);
});

test('#843: fail-open on missing API key, timeout, network error, non-200 HTTP, and invalid response leaves tapes separate', async () => {
  const tapeA = loadFixtureTape('jev-match-linux/seed-301/tape.json');
  const tapeB = loadFixtureTape('jev-match-windows/seed-302/tape.json');

  // 1. Missing API key
  const noKeyFetch = stubFetch(async () => {
    throw new Error('fetch must not run without TYPESAFE_API_KEY');
  });
  const noKey = await dedupeTapes([tapeA, tapeB], { apiKey: '', fetchImpl: noKeyFetch.impl, identity: IDENTITY });
  assert.equal(noKeyFetch.calls.length, 0);
  assert.equal(noKey.pair_evaluations[0].status, 'skipped');
  assert.equal(noKey.pair_evaluations[0].reason, 'no_api_key');
  assert.equal(noKey.advisory_groups.length, 2);

  // 2. Timeout
  const timeoutReport = await dedupeTapes([tapeA, tapeB], {
    apiKey: FAKE_API_KEY,
    fetchImpl: abortableHang,
    timeoutMs: 40,
    identity: IDENTITY,
  });
  assert.equal(timeoutReport.pair_evaluations[0].status, 'error');
  assert.equal(timeoutReport.pair_evaluations[0].reason, 'timeout');
  assert.equal(timeoutReport.advisory_groups.length, 2);

  // 3. Network error
  const netReport = await dedupeTapes([tapeA, tapeB], {
    apiKey: FAKE_API_KEY,
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
    identity: IDENTITY,
  });
  assert.equal(netReport.pair_evaluations[0].status, 'error');
  assert.equal(netReport.pair_evaluations[0].reason, 'network');
  assert.equal(netReport.advisory_groups.length, 2);

  // 4. Non-200 HTTP status (and cancels response body stream to release connections)
  for (const status of [401, 429, 500, 503]) {
    let canceled = false;
    const httpReport = await dedupeTapes([tapeA, tapeB], {
      apiKey: FAKE_API_KEY,
      fetchImpl: async () => ({
        status,
        body: {
          cancel: async () => {
            canceled = true;
          },
        },
        json: async () => ({}),
      }),
      identity: IDENTITY,
    });
    assert.equal(canceled, true, `HTTP ${status} must cancel response body`);
    assert.equal(httpReport.pair_evaluations[0].status, 'error');
    assert.equal(httpReport.pair_evaluations[0].reason, `http_${status}`);
    assert.equal(httpReport.advisory_groups.length, 2);
  }

  // 5. Malformed JSON & out-of-bounds score
  const badJsonReport = await dedupeTapes([tapeA, tapeB], {
    apiKey: FAKE_API_KEY,
    fetchImpl: async () => ({
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    }),
    identity: IDENTITY,
  });
  assert.equal(badJsonReport.pair_evaluations[0].reason, 'invalid_response');
  assert.equal(badJsonReport.advisory_groups.length, 2);

  const outOfBounds = await dedupeTapes([tapeA, tapeB], {
    apiKey: FAKE_API_KEY,
    fetchImpl: async () => okResponse(jevNoulBody(1.5)),
    identity: IDENTITY,
  });
  assert.equal(outOfBounds.pair_evaluations[0].reason, 'invalid_response');
  assert.equal(outOfBounds.advisory_groups.length, 2);

  // Oversized HTTP 200 streaming body is canceled and fails open.
  let oversizedCanceled = false;
  const oversized = await dedupeTapes([tapeA, tapeB], {
    apiKey: FAKE_API_KEY,
    fetchImpl: async () => ({
      status: 200,
      body: {
        getReader() {
          let emitted = false;
          return {
            async read() {
              if (emitted) return { done: true, value: undefined };
              emitted = true;
              return { done: false, value: Buffer.alloc(300 * 1024, 0x61) };
            },
            async cancel() {
              oversizedCanceled = true;
            },
          };
        },
      },
    }),
    identity: IDENTITY,
  });
  assert.equal(oversizedCanceled, true);
  assert.equal(oversized.pair_evaluations[0].reason, 'invalid_response');
  assert.equal(oversized.advisory_groups.length, 2);
  assert.deepEqual(
    outOfBounds.advisory_groups.flatMap((g) => g.tape_ids),
    [tapeA.tapeId, tapeB.tapeId]
  );

  // 6. Missing fetch implementation
  const noFetchRes = await askJevPair({}, { apiKey: FAKE_API_KEY, fetchImpl: /** @type {any} */ (null) });
  assert.deepEqual(noFetchRes, { status: 'error', reason: 'no_fetch', latencyMs: 0 });
});

test('#843: request payload redacts tokens, API keys, home paths, usernames, and hostnames on all OS shapes', () => {
  const rawTape = {
    kind: 'hm-fuzz-monkey-lifecycle-tape',
    schema: 1,
    seed: 99,
    violation: {
      step: 1,
      action: 'install',
      id: 'install-failed',
      detail: [
        `token ${FAKE_GH_TOKEN}`,
        `key ${FAKE_API_KEY}`,
        '/Users/someone/src/hm',
        'C:\\Users\\someone\\AppData\\hm',
        'C:/users/CaseyExample/app',
        'C:\\Users\\Casey Example\\app',
        '/home/tester-home/.config/hm',
        'tester-user@tester-host',
      ].join(' | '),
    },
    plan: {
      walk: [{ i: 0, action: 'install', item: `pkg-${FAKE_GH_TOKEN}` }],
    },
  };
  const tapeA = normalizeTape(rawTape, {
    tapeId: 'darwin/seed-99/tape.json',
    filePath: 'darwin/seed-99/tape.json',
    secrets: [FAKE_API_KEY],
    identity: IDENTITY,
  });
  const tapeB = loadFixtureTape('jev-split-linux/seed-402/tape.json');
  assert.ok(tapeA);
  const req = buildJevPairRequest(tapeA, tapeB, { secrets: [FAKE_API_KEY], identity: IDENTITY });
  const serialized = JSON.stringify(req);
  for (const forbidden of [
    FAKE_GH_TOKEN,
    FAKE_API_KEY,
    'someone',
    'CaseyExample',
    'Casey',
    'Example',
    'tester-user',
    'tester-host',
    '/home/tester-home',
  ]) {
    assert.ok(!serialized.includes(forbidden), `redacted request must not contain ${forbidden}`);
  }
  assert.ok(serialized.includes('[REDACTED]'));
});

test('#843: complete-linkage clustering prevents transitive false merges across 3 exact groups', () => {
  const tapeA = loadFixtureTape('exact-match-macos/seed-101/tape.json');
  const tapeB = loadFixtureTape('jev-match-lsp-windows/seed-304/tape.json');
  const tapeC = loadFixtureTape('jev-split-linux/seed-402/tape.json');
  const { groups } = groupExactTapes([tapeA, tapeB, tapeC]);
  assert.equal(groups.length, 3);

  const advisory = buildAdvisoryGroups(
    groups,
    [
      { group_a: 'exact-1', group_b: 'exact-2', status: 'ok', noul: 0.94, verdict: 'suggest_merge' },
      { group_a: 'exact-2', group_b: 'exact-3', status: 'ok', noul: 0.91, verdict: 'suggest_merge' },
      { group_a: 'exact-1', group_b: 'exact-3', status: 'ok', noul: 0.1, verdict: 'separate' },
    ],
    DEFAULT_MERGE_THRESHOLD
  );

  assert.equal(advisory.length, 2, 'must merge exact-1+exact-2 without transitively pulling in exact-3');
  assert.deepEqual(advisory[0].exact_group_ids, ['exact-1', 'exact-2']);
  assert.deepEqual(advisory[1].exact_group_ids, ['exact-3']);
  assert.equal(advisory.reduce((n, g) => n + g.tape_count, 0), 3);
});

test('#843: blind-labeled local evaluation enforces >=95% precision, 0 false merges, and >=25% triage reduction', async () => {
  const manifestPath = path.join(FIXTURES, 'blind-eval-labels.json');
  const pairs = loadBlindEvalManifest(manifestPath, { identity: IDENTITY });
  assert.equal(pairs.length, 6);

  // Stubbed Jev that accurately classifies residual pairs without seeing ground-truth labels.
  const accurateFetch = stubFetch(async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal('same_defect' in body.state, false, 'labels must never be sent to Jev');
    const a = body.state.failure_a;
    const b = body.state.failure_b;
    const same = a.violation_id === b.violation_id && a.failing_action === b.failing_action;
    return okResponse(jevNoulBody(same ? 0.94 : 0.08));
  });

  const passEval = await evaluateBlindPairs(pairs, {
    apiKey: FAKE_API_KEY,
    fetchImpl: accurateFetch.impl,
    identity: IDENTITY,
  });
  assert.equal(accurateFetch.calls.length, 5, 'exact-matched pair must not call Jev');
  assert.equal(passEval.metrics.exact_only.tp, 1);
  assert.equal(passEval.metrics.jev_residual.tp, 2);
  assert.equal(passEval.metrics.jev_residual.fp, 0);
  assert.equal(passEval.metrics.jev_residual.precision, 1);
  assert.equal(passEval.metrics.overall.exact_investigations, 8);
  assert.equal(passEval.metrics.overall.post_jev_investigations, 6);
  assert.equal(passEval.metrics.overall.saved_investigations, 2);
  assert.equal(passEval.metrics.overall.triage_time_reduction_pct, 25, '2 saved investigations out of 8 exact groups = 25%');
  assert.equal(passEval.adoption_gate.adopt, true);
  assert.equal(passEval.adoption_gate.verdict, 'ADOPT');
  assert.match(formatEvalSummary(passEval), /Verdict: \*\*ADOPT\*\*/);

  // 4 disjoint equally weighted residual pairs (8 exact groups) with 1 correct merge saves 1/8 = 12.5% < 25% -> DEFER.
  const makeTape = (id, vid, act, detail) =>
    normalizeTape(
      { kind: 'hm-fuzz-monkey-lifecycle-tape', schema: 1, seed: 1, violation: { id: vid, action: act, detail }, plan: { walk: [{ action: act }] } },
      { tapeId: id, filePath: `linux/${id}`, identity: IDENTITY }
    );
  const fourDisjoint = [
    { id: 'd1', tapeA: makeTape('t1', 'install-failed', 'install', 'err-alpha'), tapeB: makeTape('t2', 'install-failed', 'install', 'err-beta'), sameDefect: true },
    { id: 'd2', tapeA: makeTape('t3', 'doctor-failed', 'doctor', 'err-gamma'), tapeB: makeTape('t4', 'verify-failed', 'verify', 'err-delta'), sameDefect: false },
    { id: 'd3', tapeA: makeTape('t5', 'backup-failed', 'backup', 'err-epsilon'), tapeB: makeTape('t6', 'restore-failed', 'restore', 'err-zeta'), sameDefect: false },
    { id: 'd4', tapeA: makeTape('t7', 'sync-failed', 'sync', 'err-eta'), tapeB: makeTape('t8', 'fix-failed', 'fix', 'err-theta'), sameDefect: false },
  ];
  const oneOfEight = await evaluateBlindPairs(fourDisjoint, {
    apiKey: FAKE_API_KEY,
    fetchImpl: accurateFetch.impl,
    identity: IDENTITY,
  });
  assert.equal(oneOfEight.metrics.overall.exact_investigations, 8);
  assert.equal(oneOfEight.metrics.overall.post_jev_investigations, 7);
  assert.equal(oneOfEight.metrics.overall.triage_time_reduction_pct, 12.5);
  assert.equal(oneOfEight.adoption_gate.meets_triage_reduction, false);
  assert.equal(oneOfEight.adoption_gate.verdict, 'DEFER');

  // Unrounded percentage is checked against 25%: saving 49.992 of 200 = 24.996% rounds to 25.00 but must still DEFER.
  const boundaryEval = await evaluateBlindPairs(
    [
      { ...fourDisjoint[0], triageMinutes: 49.992 },
      { ...fourDisjoint[1], triageMinutes: 50.008 },
    ],
    {
      apiKey: FAKE_API_KEY,
      fetchImpl: accurateFetch.impl,
      identity: IDENTITY,
    }
  );
  assert.equal(boundaryEval.adoption_gate.meets_triage_reduction, false);
  assert.equal(boundaryEval.adoption_gate.verdict, 'DEFER');

  // --max-pairs caps Jev calls in blind evaluation and marks overflow rows skipped/pair_cap with jev_invoked=false.
  const cappedFetch = stubFetch(async () => okResponse(jevNoulBody(0.94)));
  const cappedEval = await evaluateBlindPairs(pairs, {
    apiKey: FAKE_API_KEY,
    fetchImpl: cappedFetch.impl,
    maxPairs: 1,
    identity: IDENTITY,
  });
  assert.equal(cappedFetch.calls.length, 1);
  assert.equal(cappedEval.metrics.jev_residual.evaluated, 1);
  assert.equal(cappedEval.metrics.jev_residual.capped, 4);
  assert.equal(cappedEval.pairs.filter((r) => r.jev_reason === 'pair_cap' && r.jev_invoked === false).length, 4);

  // A single false merge (distinct defect wrongly merged) is a hard stop -> DEFER.
  const falseMergeFetch = stubFetch(async () => okResponse(jevNoulBody(0.95)));
  const failMergeEval = await evaluateBlindPairs(pairs, {
    apiKey: FAKE_API_KEY,
    fetchImpl: falseMergeFetch.impl,
    identity: IDENTITY,
  });
  assert.equal(failMergeEval.adoption_gate.zero_false_merges, false);
  assert.equal(failMergeEval.adoption_gate.adopt, false);
  assert.equal(failMergeEval.adoption_gate.verdict, 'DEFER');
  assert.ok(failMergeEval.adoption_gate.reasons.some((r) => r.includes('wrongly merged')));

  // An exact false merge (distinct defects sharing exact signature) also blocks adoption (totalFp > 0).
  const exactFalseMerge = await evaluateBlindPairs(
    [
      { ...pairs[0], sameDefect: false },
      pairs[1],
      pairs[2],
    ],
    {
      apiKey: FAKE_API_KEY,
      fetchImpl: accurateFetch.impl,
      identity: IDENTITY,
    }
  );
  assert.equal(exactFalseMerge.metrics.exact_only.fp, 1);
  assert.equal(exactFalseMerge.adoption_gate.zero_false_merges, false);
  assert.equal(exactFalseMerge.adoption_gate.adopt, false);
  assert.equal(exactFalseMerge.adoption_gate.verdict, 'DEFER');

  // Indirect group false merge: A and A2 share an exact signature; Jev accepts A/B (dup) and rejects A2/B (distinct).
  // Final advisory group merges A/A2 with B, so A2 and B land in the same group -> DEFER.
  const tapeA1 = makeTape('a1', 'install-failed', 'install', 'same-err');
  const tapeA2 = makeTape('a2', 'install-failed', 'install', 'same-err');
  const tapeB = makeTape('b1', 'install-failed', 'install', 'other-err');
  const indirectFetch = stubFetch(async (_u, init) => {
    const body = JSON.parse(init.body);
    // Accept first pair (a1/b1), reject second pair (a2/b1) based on call order.
    const callIdx = indirectFetch.calls.length;
    assert.ok(body.state.failure_a);
    return okResponse(jevNoulBody(callIdx === 1 ? 0.95 : 0.05));
  });
  const indirectEval = await evaluateBlindPairs(
    [
      { id: 'ab', tapeA: tapeA1, tapeB: tapeB, sameDefect: true },
      { id: 'a2b', tapeA: tapeA2, tapeB: tapeB, sameDefect: false },
    ],
    { apiKey: FAKE_API_KEY, fetchImpl: indirectFetch.impl, identity: IDENTITY }
  );
  assert.equal(indirectEval.adoption_gate.zero_false_merges, false);
  assert.equal(indirectEval.adoption_gate.adopt, false);
  assert.equal(indirectEval.adoption_gate.verdict, 'DEFER');

  // Missing API key fails open with jev_invoked=false -> DEFER.
  const failOpenEval = await evaluateBlindPairs(pairs, { apiKey: '', identity: IDENTITY });
  assert.equal(failOpenEval.metrics.jev_residual.evaluated, 0);
  assert.ok(failOpenEval.pairs.every((r) => r.jev_invoked === false));
  assert.equal(failOpenEval.adoption_gate.adopt, false);
  assert.equal(failOpenEval.adoption_gate.verdict, 'DEFER');
});

test('#843: directory loader skips symlinks and non-tape files, and eval rejects path traversal', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-843-safe-'));
  t.after(() => rmTemp(tmp));

  const realDir = path.join(tmp, 'fuzz-monkey-lifecycle-tapes-ubuntu-latest', 'seed-1');
  fs.mkdirSync(realDir, { recursive: true });
  const tapeSrc = fs.readFileSync(path.join(FIXTURES, 'exact-match-linux/seed-202/tape.json'), 'utf8');
  const realTape = path.join(realDir, 'tape.json');
  fs.writeFileSync(realTape, tapeSrc);
  fs.writeFileSync(path.join(realDir, 'plan.json'), JSON.stringify({ schema: 1, walk: [] }));
  fs.writeFileSync(path.join(realDir, 'report.json'), JSON.stringify({ ok: false }));

  const outsideTape = path.join(tmp, 'outside-tape.json');
  fs.writeFileSync(outsideTape, tapeSrc);
  let createdSymlink = false;
  try {
    fs.symlinkSync(outsideTape, path.join(realDir, 'linked-tape.json'));
    createdSymlink = true;
  } catch {
    // Windows without Developer Mode / SeCreateSymbolicLinkPrivilege skips symlink creation.
  }

  const loaded = loadTapesFromPaths([path.join(tmp, 'fuzz-monkey-lifecycle-tapes-ubuntu-latest')], { identity: IDENTITY });
  assert.equal(loaded.tapes.length, 1);
  if (createdSymlink) {
    assert.ok(loaded.skippedFiles.some((s) => s.reason === 'symlink_skipped'));
  }

  // Eval manifest path traversal must be rejected.
  const evalDir = path.join(tmp, 'eval-sub');
  fs.mkdirSync(evalDir, { recursive: true });
  const badManifest = path.join(evalDir, 'labels.json');
  fs.writeFileSync(
    badManifest,
    JSON.stringify({ pairs: [{ id: 'escape', tape_a: '../outside-tape.json', tape_b: '../outside-tape.json', same_defect: true }] })
  );
  assert.throws(() => loadBlindEvalManifest(badManifest, { identity: IDENTITY }), /escapes manifest directory/);

  // Eval manifest referencing a regular file through a symlinked directory must also be rejected.
  const outsideDir = path.join(tmp, 'outside-dir');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'tape.json'), tapeSrc);
  let createdDirLink = false;
  try {
    fs.symlinkSync(outsideDir, path.join(evalDir, 'linked-sub'), process.platform === 'win32' ? 'junction' : 'dir');
    createdDirLink = true;
  } catch {
    // Environments without symlink/junction privileges skip this check.
  }
  if (createdDirLink) {
    const dirLinkManifest = path.join(evalDir, 'dir-link-labels.json');
    fs.writeFileSync(
      dirLinkManifest,
      JSON.stringify({ pairs: [{ id: 'dir-escape', tape_a: 'linked-sub/tape.json', tape_b: 'linked-sub/tape.json', same_defect: true }] })
    );
    assert.throws(() => loadBlindEvalManifest(dirLinkManifest, { identity: IDENTITY }), /escapes manifest directory or traverses a symlink/);

    // Explicit tape input beneath a symlinked directory is also skipped (never read).
    const explicitViaLink = loadTapesFromPaths([path.join(evalDir, 'linked-sub', 'tape.json')], { identity: IDENTITY });
    assert.equal(explicitViaLink.tapes.length, 0);
    assert.ok(explicitViaLink.skippedFiles.some((s) => s.reason === 'symlink_skipped'));
  }

  // Names beginning with two dots (..archive) inside the manifest directory are allowed.
  const dotDotDir = path.join(evalDir, '..archive');
  fs.mkdirSync(dotDotDir, { recursive: true });
  fs.writeFileSync(path.join(dotDotDir, 'tape.json'), tapeSrc);
  const dotDotManifest = path.join(evalDir, 'dotdot-labels.json');
  fs.writeFileSync(
    dotDotManifest,
    JSON.stringify({ pairs: [{ id: 'dotdot', tape_a: '..archive/tape.json', tape_b: '..archive/tape.json', same_defect: true }] })
  );
  const dotDotLoaded = loadBlindEvalManifest(dotDotManifest, { identity: IDENTITY });
  assert.equal(dotDotLoaded.length, 1);

  // Tape IDs remain unique AFTER redaction (even when both paths collapse to <sandbox>),
  // malformed tapes with bad toString are isolated, and skipped paths redact tokens.
  const edgeDir = path.join(tmp, 'edge-tapes');
  fs.mkdirSync(path.join(edgeDir, 'hm-chaos-linux', 'seed-1'), { recursive: true });
  fs.mkdirSync(path.join(edgeDir, 'hm-chaos-linux', 'seed-2'), { recursive: true });
  fs.writeFileSync(path.join(edgeDir, 'hm-chaos-linux', 'seed-1', 'tape.json'), tapeSrc);
  fs.writeFileSync(path.join(edgeDir, 'hm-chaos-linux', 'seed-2', 'tape.json'), tapeSrc);
  fs.writeFileSync(
    path.join(edgeDir, `bad-${FAKE_GH_TOKEN}-tape.json`),
    '{not json'
  );
  const badToString = normalizeTape(
    { kind: 'hm-downlevel-tape', violation: { id: { toString: null }, detail: 'ok' } },
    { tapeId: 'weird/tape.json', identity: IDENTITY }
  );
  assert.equal(badToString, null, 'non-string violation.id without fallback code/kind is rejected safely');
  const edgeLoaded = loadTapesFromPaths([edgeDir], { secrets: [FAKE_API_KEY], identity: IDENTITY });
  assert.equal(edgeLoaded.tapes.length, 2);
  assert.equal(new Set(edgeLoaded.tapes.map((x) => x.tapeId)).size, 2, 'redacted tape IDs must be unique');
  assert.ok(edgeLoaded.skippedFiles.length === 1);
  assert.ok(!edgeLoaded.skippedFiles[0].path.includes(FAKE_GH_TOKEN), 'skipped file paths must redact secrets');

  // Same file passed twice (e.g. different casing on case-insensitive FS or repeated path) counts once.
  const dedupedInputs = loadTapesFromPaths([realTape, realTape], { identity: IDENTITY });
  assert.equal(dedupedInputs.tapes.length, 1);

  // Scan limits mark directory traversal as incomplete.
  const limitedFiles = loadTapesFromPaths([FIXTURES], { identity: IDENTITY, maxFiles: 2 });
  assert.equal(limitedFiles.tapes.length, 2);
  assert.equal(limitedFiles.scanLimits.truncated, true);
  assert.equal(limitedFiles.scanLimits.maxFilesHit, true);
  assert.ok(limitedFiles.skippedFiles.some((s) => s.reason === 'max_files_exceeded'));

  const limitedDepth = loadTapesFromPaths([FIXTURES], { identity: IDENTITY, maxDepth: 0 });
  assert.equal(limitedDepth.scanLimits.truncated, true);
  assert.equal(limitedDepth.scanLimits.maxDepthHit, true);
  assert.ok(limitedDepth.skippedFiles.some((s) => s.reason === 'max_depth_exceeded'));

  // Remote fuzz tapes without violation.action derive failingAction from fuzz.actions so distinct actions stay distinct.
  const remoteResize = normalizeTape(
    {
      schemaVersion: 1,
      fuzz: {
        seed: 1,
        violation: { id: 'tui-overflow', detail: 'bad frame' },
        actions: [{ type: 'resize', cols: 40, rows: 12 }],
      },
    },
    { tapeId: 'remote-a/tape.json', identity: IDENTITY }
  );
  const remoteKeys = normalizeTape(
    {
      schemaVersion: 1,
      fuzz: {
        seed: 2,
        violation: { id: 'tui-overflow', detail: 'bad frame' },
        actions: [{ type: 'keys', keys: ['tab', 'enter'] }],
      },
    },
    { tapeId: 'remote-b/tape.json', identity: IDENTITY }
  );
  assert.ok(remoteResize && remoteKeys);
  assert.equal(remoteResize.failingAction, 'resize 40x12');
  assert.equal(remoteKeys.failingAction, 'keys tab enter');
  assert.notEqual(remoteResize.exactSignature, remoteKeys.exactSignature);
});

test('#843: CLI parseDedupeArgs, main(), atomic 0600 --out write, --summary, and fail-open exit codes', async (t) => {
  assert.equal(parseDedupeArgs(['--help']).help, true);
  assert.throws(() => parseDedupeArgs([]), /provide at least one/);
  assert.throws(() => parseDedupeArgs(['--threshold', '1.5', FIXTURES]), /--threshold/);
  assert.throws(() => parseDedupeArgs(['--threshold', '', FIXTURES]), /--threshold/);
  assert.throws(() => parseDedupeArgs(['--max-pairs', '-1', FIXTURES]), /--max-pairs/);
  assert.throws(() => parseDedupeArgs(['--max-pairs', '', FIXTURES]), /--max-pairs/);
  assert.throws(() => parseDedupeArgs(['--timeout-ms', '50', FIXTURES]), /--timeout-ms/);
  assert.throws(() => parseDedupeArgs(['--eval', 'a.json', '--input', FIXTURES]), /cannot be combined/);
  assert.throws(() => parseDedupeArgs(['--input', '']), /non-empty/);
  assert.throws(() => parseDedupeArgs(['   ']), /non-empty/);
  assert.throws(() => parseDedupeArgs(['--eval', '']), /non-empty/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-843-cli-'));
  t.after(() => rmTemp(tmp));

  // Invalid CLI args exit 2.
  let errOut = '';
  const usageCode = await main(['--unknown-flag'], { stderr: (s) => (errOut += s) });
  assert.equal(usageCode, 2);
  assert.match(errOut, /fuzz-monkey-dedupe:/);

  // Help exits 0.
  let helpOut = '';
  assert.equal(await main(['--help'], { stdout: (s) => (helpOut += s) }), 0);
  assert.match(helpOut, /jev-1\.14\.0/);

  // Advisory run with --out (0600) and --summary and stubbed fetch.
  const outFile = path.join(tmp, 'dedupe-report.json');
  const summaryFile = path.join(tmp, 'summary.md');
  const fetchStub = stubFetch(async () => okResponse(jevNoulBody(0.92)));
  let cliOut = '';
  const code = await main(
    [
      '--input',
      path.join(FIXTURES, 'jev-match-linux'),
      '--input',
      path.join(FIXTURES, 'jev-match-windows'),
      '--out',
      outFile,
      '--summary',
      summaryFile,
    ],
    {
      env: { TYPESAFE_API_KEY: FAKE_API_KEY },
      fetchImpl: fetchStub.impl,
      stdout: (s) => (cliOut += s),
      identity: IDENTITY,
    }
  );
  assert.equal(code, 0);
  assert.equal(cliOut, '', 'stdout stays quiet when --summary is used without --json');
  const report = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(report.advisory_groups.length, 1);
  assert.equal(report.advisory_groups[0].source, 'exact+jev');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(outFile).mode & 0o777, 0o600, 'report must be written with mode 0600');
  }
  const summaryMd = fs.readFileSync(summaryFile, 'utf8');
  assert.match(summaryMd, /Fuzz Monkey replay-tape deduplication \(advisory\)/);
  assert.match(summaryMd, /advisory-1/);

  // Output paths aliasing input tapes, eval manifest, or each other are rejected before any write.
  const protectedTape = path.join(tmp, 'protected-tape.json');
  const originalTapeBody = fs.readFileSync(path.join(FIXTURES, 'exact-match-linux/seed-202/tape.json'), 'utf8');
  fs.writeFileSync(protectedTape, originalTapeBody);
  let aliasErr = '';
  assert.equal(
    await main(['--input', protectedTape, '--out', protectedTape], {
      env: { TYPESAFE_API_KEY: '' },
      stderr: (s) => (aliasErr += s),
      identity: IDENTITY,
    }),
    2
  );
  assert.match(aliasErr, /must not overwrite/);
  assert.equal(fs.readFileSync(protectedTape, 'utf8'), originalTapeBody, 'input tape must remain untouched');

  assert.equal(
    await main(['--input', protectedTape, '--summary', protectedTape], {
      env: { TYPESAFE_API_KEY: '' },
      stderr: () => {},
      identity: IDENTITY,
    }),
    2
  );
  assert.equal(fs.readFileSync(protectedTape, 'utf8'), originalTapeBody, 'input tape must not be appended');

  assert.equal(
    await main(['--input', protectedTape, '--out', outFile, '--summary', outFile], {
      env: { TYPESAFE_API_KEY: '' },
      stderr: () => {},
      identity: IDENTITY,
    }),
    2
  );

  // Tape-named outputs deep inside an input directory (even beyond scan depth) are rejected.
  const deepDir = path.join(tmp, 'deep-root', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h');
  fs.mkdirSync(deepDir, { recursive: true });
  const deepTape = path.join(deepDir, 'tape.json');
  fs.writeFileSync(deepTape, originalTapeBody);
  assert.equal(
    await main(['--input', path.join(tmp, 'deep-root'), '--out', deepTape], {
      env: { TYPESAFE_API_KEY: '' },
      stderr: () => {},
      identity: IDENTITY,
    }),
    2
  );
  assert.equal(fs.readFileSync(deepTape, 'utf8'), originalTapeBody, 'unscanned deep tape must stay untouched');

  // Hard links to a protected input tape are caught for both --out and --summary.
  const hardLinkPath = path.join(tmp, 'hardlinked-out.json');
  let createdHardLink = false;
  try {
    fs.linkSync(protectedTape, hardLinkPath);
    createdHardLink = true;
  } catch {
    // Environments disallowing hard links skip this check.
  }
  if (createdHardLink) {
    assert.equal(
      await main(['--input', protectedTape, '--summary', hardLinkPath], {
        env: { TYPESAFE_API_KEY: '' },
        stderr: () => {},
        identity: IDENTITY,
      }),
      2
    );
    assert.equal(fs.readFileSync(protectedTape, 'utf8'), originalTapeBody, 'hard-linked tape must stay untouched');
  }

  // Eval manifest errors redact secrets and never overwrite referenced tapes via --out.
  const secretEvalDir = path.join(tmp, 'secret-eval');
  fs.mkdirSync(secretEvalDir, { recursive: true });
  const evalTape = path.join(secretEvalDir, 'tape.json');
  fs.writeFileSync(evalTape, originalTapeBody);
  const brokenManifest = path.join(secretEvalDir, 'broken.json');
  fs.writeFileSync(
    brokenManifest,
    JSON.stringify({
      pairs: [
        { id: `pair-${FAKE_API_KEY}`, tape_a: 'tape.json', tape_b: 'tape.json', same_defect: true },
        { id: `bad-${FAKE_API_KEY}`, tape_a: `missing-${FAKE_API_KEY}.json`, tape_b: 'tape.json', same_defect: true },
      ],
    })
  );
  let secretErr = '';
  let secretOut = '';
  const brokenCode = await main(['--eval', brokenManifest, '--out', path.join(tmp, 'err-report.json'), '--json'], {
    env: { TYPESAFE_API_KEY: FAKE_API_KEY },
    stdout: (s) => (secretOut += s),
    stderr: (s) => (secretErr += s),
    identity: IDENTITY,
  });
  assert.equal(brokenCode, 0);
  assert.ok(!secretErr.includes(FAKE_API_KEY), 'stderr must redact secrets from eval errors');
  assert.ok(!secretOut.includes(FAKE_API_KEY), 'JSON error report must redact secrets');
  assert.equal(fs.readFileSync(evalTape, 'utf8'), originalTapeBody);
  assert.equal(fs.existsSync(path.join(tmp, 'err-report.json')), false, 'skip --out when eval manifest fails');

  // Valid eval manifest redacts secrets in pair IDs and caches repeated tape references.
  const validSecretManifest = path.join(secretEvalDir, 'valid-secret.json');
  fs.writeFileSync(
    validSecretManifest,
    JSON.stringify({
      pairs: [
        { id: `id-${FAKE_API_KEY}`, tape_a: 'tape.json', tape_b: 'tape.json', same_defect: true },
        { id: 'repeat-ref', tape_a: 'tape.json', tape_b: 'tape.json', same_defect: true },
      ],
    })
  );
  const loadedSecretPairs = loadBlindEvalManifest(validSecretManifest, { secrets: [FAKE_API_KEY], identity: IDENTITY });
  assert.ok(!loadedSecretPairs[0].id.includes(FAKE_API_KEY), 'pair IDs must redact secrets');
  assert.equal(loadedSecretPairs[0].tapeA, loadedSecretPairs[1].tapeA, 'repeated tape references reuse cached normalized tape');

  // Bad eval manifest still fails open with exit 0.
  let evalErr = '';
  const evalFailCode = await main(['--eval', path.join(tmp, 'missing-manifest.json'), '--json'], {
    stdout: () => {},
    stderr: (s) => (evalErr += s),
    identity: IDENTITY,
  });
  assert.equal(evalFailCode, 0);
  assert.match(evalErr, /fail-open, exit 0/);

  // Subprocess end-to-end smoke check in --baseline --json mode.
  const sub = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'fuzz-monkey-dedupe.mjs'), '--baseline', '--json', FIXTURES],
    { shell: false, windowsHide: true, encoding: 'utf8', env: { ...process.env, TYPESAFE_API_KEY: '' } }
  );
  assert.equal(sub.status, 0, sub.stderr);
  const parsed = JSON.parse(sub.stdout);
  assert.equal(parsed.baseline.total_tapes, 9);
  assert.equal(parsed.baseline.exact_groups, 8);
  assert.equal(parsed.totals.pairs_evaluated, 0);
});

test('#843: computeExactSignature and formatDedupeSummary handle empty and special-character inputs cleanly', () => {
  const sigA = computeExactSignature({ violationId: 'install-failed', failingAction: 'install', normalizedError: 'err' });
  const sigB = computeExactSignature({ violationId: 'INSTALL-FAILED', failingAction: 'Install', normalizedError: 'ERR' });
  const sigC = computeExactSignature({ violationId: 'install-failed', failingAction: 'remove', normalizedError: 'err' });
  assert.equal(sigA.exactSignature, sigB.exactSignature);
  assert.match(sigA.exactSignature, /^[0-9a-f]{16}$/);
  assert.notEqual(sigA.exactSignature, sigC.exactSignature);

  const emptySummary = formatDedupeSummary({
    baseline: { total_tapes: 0, exact_groups: 0, exact_collapsed_tapes: 0, exact_reduction_pct: 0, residual_pairs: 0 },
    totals: { advisory_groups: 0, jev_suggested_merges: 0, jev_errors: 0, jev_skipped: 0, jev_input_tokens: 0, jev_est_usd: 0 },
    advisory_groups: [],
    scan_incomplete: true,
    scan_limits: { truncated: true, maxFilesHit: true, maxDepthHit: true },
    skipped_files: [{ path: 'bad|name.json', reason: 'invalid_json' }],
  });
  assert.match(emptySummary, /No replay tapes found\./);
  assert.match(emptySummary, /Warning: directory scan incomplete/);
  assert.match(emptySummary, /bad\\\|name\.json/);
});

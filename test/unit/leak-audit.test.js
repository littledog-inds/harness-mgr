// #854: Opt-in advisory Jev (`jev-1.14.0`) second-pass PII/secret-leak audit behind
// deterministic regex/structural redactors for `hm errors upload`, `hm backup export --redact`,
// and CI triage logs (#842).

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Worker } from 'node:worker_threads';
import {
  captureDestSnapshot,
  cleanupAuditedExportStaging,
  getSiblingExportLockPath,
  prepareAuditedExportStaging,
  prepareExportDestination,
  publishAuditedExportStaging,
} from '../../src/backup-export-stage.js';
import {
  LEAK_AUDIT_CATEGORIES,
  LEAK_AUDIT_MODEL,
  LEAK_AUDIT_THRESHOLD,
  LEAK_AUDIT_URL,
  MAX_BATCHES,
  auditRedactedItems,
  buildLeakAuditRequest,
  extractAuditCandidateLines,
  formatLeakAuditWarning,
  isLeakAuditOptedIn,
  isTrivialAuditLine,
  parseLeakAuditResponse,
} from '../../src/leak-audit.js';
import { setCliOfflineMode, setCliTraceNet, setConfigOfflineMode, setNetworkTraceWriter } from '../../src/net.js';
import { createBackupSnapshot, exportBackupSnapshot } from '../../src/backup.js';
import { OWNER_SCOPE, acquireWriterLock, inspectWriterLock } from '../../src/file-lock.js';
import { collectRedactedBackupAuditItems } from '../../src/backup-export-audit.js';
import { cmdBackup } from '../../src/cli/backup.js';
import { cmdErrors } from '../../src/cli/errors.js';
import * as errorJournal from '../../src/error-journal.js';
import { formatSummary, JEV_MODEL as TRIAGE_JEV_MODEL } from '../../scripts/lib/ci-triage-core.mjs';
import { main as triageMain, parseTriageArgs, triageRun } from '../../scripts/ci-failure-triage.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const RAW_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-854-leak-audit-'));
const ROOT = fs.realpathSync.native ? fs.realpathSync.native(RAW_ROOT) : fs.realpathSync(RAW_ROOT);
after(() => {
  setCliOfflineMode(null);
  setConfigOfflineMode(false);
  setCliTraceNet(false);
  setNetworkTraceWriter(null);
  rmTemp(ROOT);
});

// Constructed at runtime so no token-shaped literal appears in source.
const FAKE_TYPESAFE_KEY = ['ts', 'audit', '9a8b7c6d5e4f3a2b1c0d'].join('-');
const FAKE_GH_TOKEN = ['ghp', 'A1b2C3d4E5F6g7H8i9J0K1l2M3n4O5p6Q7r8'].join('_');

let seq = 0;
function freshDir(prefix = 'case') {
  const dir = path.join(ROOT, `${prefix}-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Build a stubbed Jev Noul response for a batched leak-audit request.
 * `scorer(line, categoryId)` returns a probability in [0, 1].
 */
function buildMockJevResponse(reqBody, scorer, { inputTokens = 420, outputTokens = 24 } = {}) {
  /** @type {Record<string, { type: 'noul', noul: number }>} */
  const answers = {};
  for (const qid of Object.keys(reqBody.questions || {})) {
    const [lineKey, categoryId] = qid.split('__');
    const line = reqBody.state?.lines?.[lineKey];
    const score = typeof scorer === 'function' ? scorer(line, categoryId, qid) : 0.05;
    answers[qid] = { type: 'noul', noul: score };
  }
  return {
    model: LEAK_AUDIT_MODEL,
    answers,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
}

function createFetchStub(handler) {
  const calls = [];
  const impl = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, init, body });
    return handler(url, init, body, calls.length);
  };
  return { impl, calls };
}

const okJsonRes = (data) => ({ status: 200, json: async () => data });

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

async function captureConsole(fn) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  const prevExit = process.exitCode;
  process.exitCode = 0;
  let thrown = null;
  try {
    await fn();
  } catch (e) {
    thrown = e;
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExit;
  }
  return { stdout: out.join('\n'), stderr: err.join('\n'), thrown };
}

function makeCtx(positional, flags = [], { interactive = false, noInput = false } = {}) {
  return {
    positional,
    flags: new Set(flags),
    signal: null,
    noInput,
    env: interactive ? { CI: 'false' } : {},
    stdin: { isTTY: interactive },
    stdout: { isTTY: interactive },
    stderr: { isTTY: interactive },
  };
}

// ---------------------------------------------------------------------------
// 1. Core opt-in helper unit tests (src/leak-audit.js)
// ---------------------------------------------------------------------------

test('#854 core: skips with zero network calls when TYPESAFE_API_KEY is absent or offline mode is active', async () => {
  const { impl, calls } = createFetchStub(() => {
    throw new Error('fetch must not be called');
  });

  const noKey = await auditRedactedItems([{ source: 'a.txt', text: 'hello world' }], { env: {}, fetchImpl: impl });
  assert.equal(noKey.status, 'skipped');
  assert.equal(noKey.reason, 'no_api_key');
  assert.deepEqual(noKey.findings, []);
  assert.equal(calls.length, 0);

  const blankKey = await auditRedactedItems([{ source: 'a.txt', text: 'hello world' }], {
    env: { TYPESAFE_API_KEY: '   ' },
    fetchImpl: impl,
  });
  assert.equal(blankKey.status, 'skipped');
  assert.equal(blankKey.reason, 'no_api_key');

  const envOffline = await auditRedactedItems([{ source: 'a.txt', text: 'hello world' }], {
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY, HM_OFFLINE: '1' },
    fetchImpl: impl,
  });
  assert.equal(envOffline.status, 'skipped');
  assert.equal(envOffline.reason, 'offline');
  assert.equal(isLeakAuditOptedIn({ env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY, HM_OFFLINE: '1' } }), false);

  const cfgOffline = await auditRedactedItems([{ source: 'a.txt', text: 'hello world' }], {
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    configOffline: true,
    fetchImpl: impl,
  });
  assert.equal(cfgOffline.status, 'skipped');
  assert.equal(cfgOffline.reason, 'offline');
  assert.equal(calls.length, 0);

  // Also skips cleanly when only trivial/already-redacted lines exist.
  const onlyRedacted = await auditRedactedItems(
    [{ source: 'a.json', text: '{\n  "---": "[REDACTED]"\n}\n' }],
    { env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY }, fetchImpl: impl }
  );
  assert.equal(onlyRedacted.status, 'skipped');
  assert.equal(onlyRedacted.reason, 'no_lines');
  // Short 2-char CJK personal names (e.g. "李明") are NOT treated as trivial and are extracted for audit.
  assert.equal(isTrivialAuditLine('李明'), false);
  const shortName = extractAuditCandidateLines([{ source: 'names.txt', text: '李明\n' }]);
  assert.equal(shortName.lines.length, 1);
  assert.equal(shortName.lines[0].text, '李明');
  assert.equal(calls.length, 0);
});

test('#854 core: sends batched atomic Noul questions (jev-1.14.0) and flags synthetic leaks across OS path shapes', async () => {
  const syntheticRedactedFixture = [
    'Error: failed connecting to https://registry.npmjs.org/harness-mgr',
    '  at loadProfile (/Users/avery.nguyen/work/secrets-notes.txt:12:4)',
    '  at winLookup (C:\\Users\\jordan.patel\\Documents\\private.txt:8:2)',
    '  at wslBridge (/mnt/c/Users/morgan.lee/internal/notes.md:3:1)',
    '  host: billing-db.prod.acme-corp.internal:5432',
    '  note: fallback passphrase spelled out as cobalt-tiger-seven-nine',
    '  owner: [REDACTED]',
  ].join('\n');

  const traces = [];
  setCliTraceNet(true);
  setNetworkTraceWriter((line) => traces.push(line));
  try {
    const { impl, calls } = createFetchStub((_url, _init, body) =>
      okJsonRes(
        buildMockJevResponse(body, (line, cat) => {
          const t = line?.text || '';
          if (cat === 'personal_info' && /(?:avery\.nguyen|jordan\.patel|morgan\.lee)/i.test(t)) return 0.93;
          if (cat === 'internal_hostname' && /acme-corp\.internal/.test(t)) return 0.91;
          if (cat === 'residual_credential' && /cobalt-tiger-seven-nine/.test(t)) return 0.88;
          return 0.04;
        })
      )
    );

    const res = await auditRedactedItems([{ source: 'stack.log', text: syntheticRedactedFixture }], {
      context: 'errors_upload',
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      fetchImpl: impl,
    });

    assert.equal(calls.length, 1, 'all candidate lines batched into one Jev request');
    assert.equal(calls[0].url, LEAK_AUDIT_URL);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.redirect, 'manual', 'fetchWithNetPolicy enforces maxRedirects: 0 manually');
    assert.equal(calls[0].init.headers.authorization, `Bearer ${FAKE_TYPESAFE_KEY}`);
    assert.ok(calls[0].init.signal instanceof AbortSignal);
    assert.equal(calls[0].body.model, LEAK_AUDIT_MODEL);
    assert.equal(Object.keys(calls[0].body.questions).length, res.auditedLines * LEAK_AUDIT_CATEGORIES.length);
    for (const q of Object.values(calls[0].body.questions)) {
      assert.equal(q.type, 'noul');
      assert.ok(typeof q.instructions === 'string' && q.instructions.includes('`lines.L'));
      assert.ok(q.criteria?.true && q.criteria?.false);
    }

    assert.equal(res.status, 'ok');
    assert.equal(res.threshold, LEAK_AUDIT_THRESHOLD);
    assert.equal(res.findings.length, 5);
    assert.deepEqual(
      res.findings.map((f) => [f.lineNumber, f.categories.map((c) => c.id)]),
      [
        [2, ['personal_info']],
        [3, ['personal_info']],
        [4, ['personal_info']],
        [5, ['internal_hostname']],
        [6, ['residual_credential']],
      ]
    );
    assert.ok(res.warning && res.warning.includes('flagged 5 potential leak lines'));
    assert.ok(res.warning.includes('stack.log:5 [internal hostname/domain p=0.91]'));
    assert.ok(res.warning.includes('Deterministic redaction rules were not altered'));
    assert.ok(!res.warning.includes(FAKE_TYPESAFE_KEY));
    assert.ok(traces.some((line) => line.includes('api.typesafe.ai') && line.includes('jev-leak-audit')));
  } finally {
    setCliTraceNet(false);
    setNetworkTraceWriter(null);
  }
});

test('#854 core: flags known API key locally before masking (even as sole line) and reports line-length truncation', async () => {
  const boundaryLine = `${'a'.repeat(492)}${FAKE_TYPESAFE_KEY} tail`;
  const { lines, localFindings, truncated } = extractAuditCandidateLines(
    [
      { source: `evil\x1b[31m-${FAKE_TYPESAFE_KEY}.log`, text: `leaked \x1b[2Jkey=${FAKE_TYPESAFE_KEY} host=int.corp.local\x07` },
      { source: 'cut.log', text: boundaryLine },
    ],
    { apiKey: FAKE_TYPESAFE_KEY }
  );
  assert.equal(lines.length, 2);
  assert.equal(localFindings.length, 2, 'known API key hits recorded locally before masking');
  assert.equal(truncated, true, 'line exceeding 500 chars sets truncated');
  assert.equal(lines[0].source, 'evil-[REDACTED].log');
  assert.ok(!lines[0].text.includes(FAKE_TYPESAFE_KEY), 'caller API key is never echoed into Jev state');
  assert.ok(!lines[0].text.includes('\x1b'));
  assert.ok(!lines[0].text.includes('\x07'));
  // Even when the key straddles the 500-char cutoff, no prefix of it survives.
  assert.ok(!lines[1].text.includes(FAKE_TYPESAFE_KEY.slice(0, 8)));

  // ANSI escape splitting the API key cannot evade detection or reconstruct the key after stripping.
  const splitKey = `${FAKE_TYPESAFE_KEY.slice(0, 6)}\x1b[31m${FAKE_TYPESAFE_KEY.slice(6)}`;
  const splitRes = extractAuditCandidateLines([{ source: 'ansi.log', text: `prefix ${splitKey} suffix` }], {
    apiKey: FAKE_TYPESAFE_KEY,
  });
  assert.equal(splitRes.localFindings.length, 1, 'ANSI-split API key must still be flagged locally');
  assert.ok(!splitRes.lines[0].text.includes(FAKE_TYPESAFE_KEY), 'ANSI stripping must not reconstruct API key');

  // Distinct local + remote auditedLines count (line 1 is API key alone; line 2 goes to Jev -> 2 distinct lines).
  const { impl: cleanImpl2 } = createFetchStub((_u, _i, body) => okJsonRes(buildMockJevResponse(body, () => 0.02)));
  const mixedCount = await auditRedactedItems(
    [{ source: 'mix.txt', text: `${FAKE_TYPESAFE_KEY}\nregular non-trivial diagnostic line\n` }],
    { env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY }, fetchImpl: cleanImpl2 }
  );
  assert.equal(mixedCount.status, 'ok');
  assert.equal(mixedCount.findings.length, 1);
  assert.equal(mixedCount.auditedLines, 2, 'auditedLines counts distinct lines checked locally or remotely');

  // File containing ONLY the caller's API key still flags a local residual_credential finding without sending the key.
  const { impl: noFetchNeeded, calls: soleCalls } = createFetchStub(() => {
    throw new Error('no outbound call needed when no other lines remain');
  });
  const soleKeyRes = await auditRedactedItems([{ source: 'only-key.txt', text: `${FAKE_TYPESAFE_KEY}\n` }], {
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    fetchImpl: noFetchNeeded,
  });
  assert.equal(soleCalls.length, 0);
  assert.equal(soleKeyRes.status, 'ok');
  assert.equal(soleKeyRes.findings.length, 1);
  assert.equal(soleKeyRes.findings[0].categories[0].id, 'residual_credential');
  assert.ok(!JSON.stringify(soleKeyRes).includes(FAKE_TYPESAFE_KEY));

  // Long single-line clean input sets truncated=true and emits an incomplete-coverage warning even with 0 findings.
  const { impl: cleanImpl } = createFetchStub((_u, _i, body) => okJsonRes(buildMockJevResponse(body, () => 0.02)));
  const longClean = await auditRedactedItems([{ source: 'one-line.json', text: `{"a":"${'x'.repeat(600)}"}` }], {
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    fetchImpl: cleanImpl,
  });
  assert.equal(longClean.status, 'ok');
  assert.equal(longClean.findings.length, 0);
  assert.equal(longClean.truncated, true);
  assert.match(longClean.warning || '', /checked only part of the output/);

  // Honors configured HM_TIMEOUT when no explicit timeoutMs override is passed.
  const envTimeout = await auditRedactedItems([{ source: 't.txt', text: 'host=internal.corp.local' }], {
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY, HM_TIMEOUT: '120ms' },
    fetchImpl: abortableHang,
  });
  assert.equal(envTimeout.status, 'error');
  assert.equal(envTimeout.reason, 'timeout');

  const req = buildLeakAuditRequest(lines, { context: 'test' });
  assert.equal(req.request.model, LEAK_AUDIT_MODEL);
  assert.equal(parseLeakAuditResponse(null, Object.keys(req.request.questions)), null);
  // C1 control (U+009B) is stripped from snippets and source labels.
  const c1 = extractAuditCandidateLines([{ source: 'src\u009b31m.log', text: 'line\u009b2Jtext' }]);
  assert.ok(!c1.lines[0].source.includes('\u009b') && !c1.lines[0].text.includes('\u009b'));
  // Object usage counters with broken toString must not throw TypeError.
  const qids = Object.keys(req.request.questions);
  const weirdUsage = parseLeakAuditResponse(
    {
      model: LEAK_AUDIT_MODEL,
      answers: Object.fromEntries(qids.map((id) => [id, { type: 'noul', noul: 0.1 }])),
      usage: { input_tokens: { toString: 0 }, output_tokens: { valueOf: 0 } },
    },
    qids
  );
  assert.equal(weirdUsage?.inputTokens, 0);
  assert.equal(weirdUsage?.outputTokens, 0);
});

test('#854 core: fails cleanly on timeout, abort, network error, non-200, malformed JSON, and oversized response', async () => {
  const items = [{ source: 'f.txt', text: 'host=internal.corp.example' }];
  const env = { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY };

  const timedOut = await auditRedactedItems(items, { env, fetchImpl: abortableHang, timeoutMs: 120 });
  assert.equal(timedOut.status, 'error');
  assert.equal(timedOut.reason, 'timeout');
  assert.match(timedOut.warning || '', /unavailable \(timeout\)/);

  // Timeout still fires when paired with a non-aborted caller signal (Node 20.0-20.2 safe).
  const liveCaller = new AbortController();
  const linkedTimeout = await auditRedactedItems(items, {
    env,
    fetchImpl: abortableHang,
    timeoutMs: 120,
    signal: liveCaller.signal,
  });
  assert.equal(linkedTimeout.status, 'error');
  assert.equal(linkedTimeout.reason, 'timeout');

  const ac = new AbortController();
  ac.abort(new Error('user cancelled'));
  const aborted = await auditRedactedItems(items, { env, fetchImpl: abortableHang, signal: ac.signal });
  assert.equal(aborted.status, 'error');
  assert.equal(aborted.reason, 'aborted');

  const netErr = await auditRedactedItems(items, {
    env,
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.equal(netErr.status, 'error');
  assert.equal(netErr.reason, 'network');

  for (const status of [401, 429, 500, 503]) {
    let cancelled = false;
    const httpErr = await auditRedactedItems(items, {
      env,
      fetchImpl: async () => ({
        status,
        body: {
          cancel: async () => {
            cancelled = true;
          },
        },
      }),
    });
    assert.equal(httpErr.status, 'error');
    assert.equal(httpErr.reason, `http_${status}`);
    assert.equal(cancelled, true);
  }

  const badJson = await auditRedactedItems(items, {
    env,
    fetchImpl: async () => ({ status: 200, text: async () => '{not-json' }),
  });
  assert.equal(badJson.status, 'error');
  assert.equal(badJson.reason, 'malformed_json');

  const badSchema = await auditRedactedItems(items, {
    env,
    fetchImpl: async () => okJsonRes({ answers: { L1__personal_info: { type: 'noul', noul: 1.5 } } }),
  });
  assert.equal(badSchema.status, 'error');
  assert.equal(badSchema.reason, 'malformed_json');

  // Oversized streaming body is rejected and cancelled safely.
  let streamCancelled = false;
  const hugeStream = {
    async *[Symbol.asyncIterator]() {
      yield Buffer.alloc(150 * 1024, 65);
      yield Buffer.alloc(150 * 1024, 65);
    },
    async cancel() {
      streamCancelled = true;
    },
  };
  const tooLarge = await auditRedactedItems(items, {
    env,
    fetchImpl: async () => ({ status: 200, body: hugeStream }),
  });
  assert.equal(tooLarge.status, 'error');
  assert.equal(tooLarge.reason, 'response_too_large');
  assert.equal(streamCancelled, true);

  // Proxy transport ERR_RESPONSE_TOO_LARGE stream rejection is preserved as response_too_large.
  const proxyTooLarge = await auditRedactedItems(items, {
    env,
    fetchImpl: async () => ({
      status: 200,
      body: {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              const err = /** @type {any} */ (new Error('Response body exceeded limit'));
              err.code = 'ERR_RESPONSE_TOO_LARGE';
              throw err;
            },
          };
        },
      },
    }),
  });
  assert.equal(proxyTooLarge.status, 'error');
  assert.equal(proxyTooLarge.reason, 'response_too_large');

  const redirected = await auditRedactedItems(items, {
    env,
    fetchImpl: async () => ({
      status: 302,
      headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://evil.example/steal' : null) },
    }),
  });
  assert.equal(redirected.status, 'error');

  const noFetch = await auditRedactedItems(items, { env, fetchImpl: /** @type {any} */ (null) });
  assert.equal(noFetch.status, 'error');
  assert.equal(noFetch.reason, 'no_fetch');
});

test('#854 core: preserves earlier batch findings when a subsequent batch fails', async () => {
  // 28 distinct lines -> 2 batches (24 + 4).
  const text = Array.from({ length: 28 }, (_, i) =>
    i === 0 ? 'contact: host-alpha.corp.internal' : `generic diagnostic line number ${i + 1}`
  ).join('\n');

  const { impl, calls } = createFetchStub((_url, _init, body, callNum) => {
    if (callNum === 1) {
      return okJsonRes(
        buildMockJevResponse(body, (line, cat) => (cat === 'internal_hostname' && line?.text.includes('corp.internal') ? 0.95 : 0.05))
      );
    }
    return { status: 503 };
  });

  const res = await auditRedactedItems([{ source: 'big.log', text }], {
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    fetchImpl: impl,
  });
  assert.equal(calls.length, 2);
  assert.equal(res.status, 'ok');
  assert.equal(res.findings.length, 1);
  assert.equal(res.partialError, 'http_503');
  assert.equal(res.truncated, true);
  assert.match(res.warning || '', /flagged 1 potential leak line/);
  assert.match(res.warning || '', /Remaining lines were not audited: http_503/);
});

test('#854 core: honors live setConfigOfflineMode(true) toggle between audit batches even with boolean configOffline: false', async () => {
  // 28 distinct lines -> 2 batches (24 + 4). Enable saved offline mode after batch 1.
  const text = Array.from({ length: 28 }, (_, i) =>
    i === 0 ? 'contact: host-beta.corp.internal' : `generic diagnostic line number ${i + 1}`
  ).join('\n');

  setConfigOfflineMode(false);
  try {
    const { impl, calls } = createFetchStub((_url, _init, body, callNum) => {
      if (callNum === 1) {
        setConfigOfflineMode(true);
        return okJsonRes(
          buildMockJevResponse(body, (line, cat) => (cat === 'internal_hostname' && line?.text.includes('corp.internal') ? 0.94 : 0.04))
        );
      }
      throw new Error('batch 2 must not fetch after live offline toggle');
    });

    const res = await auditRedactedItems([{ source: 'live-offline.log', text }], {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      configOffline: false,
      fetchImpl: impl,
    });
    assert.equal(calls.length, 1, 'second batch must be blocked by live setConfigOfflineMode(true)');
    assert.equal(res.status, 'ok');
    assert.equal(res.findings.length, 1);
    assert.equal(res.partialError, 'offline');
    assert.equal(res.truncated, true);
  } finally {
    setConfigOfflineMode(false);
  }
});

test('#854 core: enforces MAX_BATCHES cap when multi-byte lines split batches by byte size', async () => {
  // 96 lines of 500 CJK chars (1500 UTF-8 bytes each) force byte-budget splitting; total requests must stay <= MAX_BATCHES.
  const cjkText = Array.from({ length: 96 }, (_, i) => `行${i}_${'漢'.repeat(490)}`).join('\n');
  const { impl, calls } = createFetchStub((_url, _init, body) => okJsonRes(buildMockJevResponse(body, () => 0.01)));
  const res = await auditRedactedItems([{ source: 'cjk.log', text: cjkText }], {
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    fetchImpl: impl,
  });
  assert.equal(res.status, 'ok');
  assert.equal(calls.length, MAX_BATCHES, 'must stop at MAX_BATCHES after byte-size splitting');
  assert.equal(res.truncated, true, 'remaining lines past MAX_BATCHES must be marked truncated');
  assert.ok(res.auditedLines < 96);
});

// ---------------------------------------------------------------------------
// 2. Integration: `hm errors upload`
// ---------------------------------------------------------------------------

test('#854 hm errors upload: runs strictly after deterministic redaction and requires confirmation on flagged lines', async () => {
  const dir = freshDir('errors');
  const err = /** @type {any} */ (
    new Error(`Failed talking to vault.corp.internal with token ${FAKE_GH_TOKEN} for Casey Rivera`)
  );
  err.code = 'E_CORP_SYNC';
  errorJournal.recordError(err, { configDir: dir, subcommand: 'status' });

  const submitted = [];
  let promptQuestion = '';
  const { impl, calls } = createFetchStub((_url, _init, body) =>
    okJsonRes(
      buildMockJevResponse(body, (line, cat) => {
        if (cat === 'internal_hostname' && line?.text.includes('vault.corp.internal')) return 0.92;
        if (cat === 'personal_info' && line?.text.includes('Casey Rivera')) return 0.89;
        return 0.05;
      })
    )
  );

  const baseDeps = {
    configDir: dir,
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    config: { bugReportEnabled: true },
    checkGh: async () => ({ available: true, authenticated: true, ghCmd: 'gh' }),
    runGh: async () => ({ ok: true, stdout: '[]' }),
    submit: async (draft) => {
      submitted.push(draft);
      return { ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/991' };
    },
    fetchImpl: impl,
  };

  // Impossible confirmations (--select --no-input, --json without --yes) fail BEFORE sending drafts to TypeSafe.
  const impossibleSelect = await captureConsole(() =>
    cmdErrors(makeCtx(['upload'], ['--select'], { interactive: false, noInput: true }), baseDeps)
  );
  assert.equal(impossibleSelect.thrown?.code, 'INTERACTION_DISABLED');
  assert.equal(calls.length, 0, '--select --no-input must fail before calling Jev');

  const impossibleJson = await captureConsole(() =>
    cmdErrors(makeCtx(['upload'], ['--json'], { interactive: false }), baseDeps)
  );
  assert.equal(impossibleJson.thrown?.code, 'CONFIRMATION_REQUIRED');
  assert.equal(calls.length, 0, '--json without --yes must fail before calling Jev');

  // Interactive decline: warning shown (with snippet for local human), prompt mentions flagged leaks, NOTHING uploaded.
  const declined = await captureConsole(() =>
    cmdErrors(makeCtx(['upload'], [], { interactive: true }), {
      ...baseDeps,
      prompt: async (q) => {
        promptQuestion = q;
        return false;
      },
    })
  );
  assert.equal(declined.thrown, null);
  assert.equal(submitted.length, 0, 'declining confirmation prevents upload');
  assert.equal(calls.length, 1);
  // Deterministic redaction ran BEFORE Jev saw the draft: raw GitHub token is already scrubbed!
  const sentPayload = JSON.stringify(calls[0].body);
  assert.ok(!sentPayload.includes(FAKE_GH_TOKEN), 'deterministic regex redactor ran before Jev');
  assert.ok(sentPayload.includes('[REDACTED]'));
  assert.match(declined.stderr, /opt-in Jev leak audit flagged/);
  assert.match(declined.stderr, /vault\.corp\.internal/);
  assert.match(promptQuestion, /Potential leaks were flagged above/);

  // Non-interactive --yes --json omits suspected credential snippets from stderr and JSON output.
  const jsonRun = await captureConsole(() =>
    cmdErrors(makeCtx(['upload'], ['--yes', '--json'], { interactive: false }), baseDeps)
  );
  assert.equal(jsonRun.thrown, null);
  assert.equal(submitted.length, 1);
  assert.ok(!submitted[0].body.includes(FAKE_GH_TOKEN));
  assert.ok(submitted[0].body.includes('vault.corp.internal'), 'deterministic redaction output was not silently altered');
  assert.ok(!jsonRun.stderr.includes('vault.corp.internal'), 'non-interactive stderr omits suspected credential snippet');
  const parsedJson = JSON.parse(jsonRun.stdout);
  assert.equal(parsedJson.leakAudit.findings[0].snippet, undefined, 'JSON leakAudit omits snippet');
  assert.ok(!JSON.stringify(parsedJson.leakAudit).includes('vault.corp.internal'));

  // Non-interactive --yes with redirected stdout (plain mode): when a partial audit flags draft 1
  // and leaves draft 2 unaudited, preview omits BOTH titles so private hostnames do not leak to stdout.
  const partialDir = freshDir('errors-partial-preview');
  const errA = Object.assign(new Error('First failure on hidden.corp.internal'), { code: 'E_PARTIAL_A' });
  const errB = Object.assign(new Error('Second failure on hidden.corp.internal'), { code: 'E_PARTIAL_B' });
  errorJournal.recordError(errA, { configDir: partialDir, subcommand: 'status' });
  errorJournal.recordError(errB, { configDir: partialDir, subcommand: 'doctor' });
  const partialEntries = errorJournal.readErrorJournal({ configDir: partialDir }).entries;
  assert.equal(partialEntries.length, 2);
  const partialPreview = await captureConsole(() =>
    cmdErrors(makeCtx(['upload'], ['--yes'], { interactive: false }), {
      ...baseDeps,
      configDir: partialDir,
      auditLeak: async () => ({
        status: 'ok',
        reason: null,
        model: LEAK_AUDIT_MODEL,
        threshold: LEAK_AUDIT_THRESHOLD,
        auditedLines: 1,
        truncated: true,
        findings: [
          {
            source: `error:${partialEntries[0].id}`,
            lineNumber: 1,
            snippet: 'hidden.corp.internal',
            categories: [{ id: 'internal_hostname', label: 'internal hostname/domain', noul: 0.94 }],
            maxNoul: 0.94,
          },
        ],
        cleanAuditedLines: [],
        warning: null,
        latencyMs: 5,
        inputTokens: 100,
        outputTokens: 10,
      }),
    })
  );
  assert.equal(partialPreview.thrown, null);
  assert.ok(
    !partialPreview.stdout.includes('hidden.corp.internal'),
    'non-interactive preview must omit both flagged and unaudited titles after a leak finding'
  );
  assert.match(partialPreview.stdout, /\[title omitted: flagged or unaudited by leak audit\]/);

  // Non-interactive redirected preview after a clean-but-truncated audit (findings: [], truncated: true)
  // omits unchecked titles while keeping audited clean titles.
  const truncCleanErrDir = freshDir('errors-trunc-clean');
  errorJournal.recordError(Object.assign(new Error('first audited clean error'), { code: 'E_TC1' }), {
    configDir: truncCleanErrDir,
    subcommand: 'status',
  });
  errorJournal.recordError(Object.assign(new Error('unchecked host-past-cap.corp.internal'), { code: 'E_TC2' }), {
    configDir: truncCleanErrDir,
    subcommand: 'status',
  });
  const truncErrEntries = errorJournal.readErrorJournal({ configDir: truncCleanErrDir }).entries;
  const cleanTruncEntry = truncErrEntries.find((e) => e.code === 'E_TC1');
  assert.ok(cleanTruncEntry);
  const truncPreviewRes = await captureConsole(() =>
    cmdErrors(makeCtx(['upload'], ['--yes'], { interactive: false }), {
      ...baseDeps,
      configDir: truncCleanErrDir,
      auditLeak: async () => ({
        status: 'ok',
        reason: null,
        model: LEAK_AUDIT_MODEL,
        threshold: LEAK_AUDIT_THRESHOLD,
        auditedLines: 96,
        truncated: true,
        findings: [],
        cleanAuditedLines: [{ source: `error:${cleanTruncEntry.id}`, lineNumber: 1 }],
        warning: 'Warning: opt-in Jev leak audit checked only part of the output.',
        latencyMs: 5,
        inputTokens: 100,
        outputTokens: 10,
      }),
    })
  );
  assert.equal(truncPreviewRes.thrown, null);
  assert.ok(truncPreviewRes.stdout.includes('first audited clean error'), 'audited clean title is kept in redirected preview');
  assert.ok(!truncPreviewRes.stdout.includes('host-past-cap.corp.internal'), 'unaudited title past cap must be omitted from redirected preview');
  assert.match(truncPreviewRes.stdout, /\[title omitted: flagged or unaudited by leak audit\]/);

  // Long error message ending in TYPESAFE_API_KEY masks the key BEFORE buildErrorIssueDraft truncates the title,
  // so no prefix of the key leaks in the outbound Jev title while the local finding is preserved.
  const keyTitleDir = freshDir('errors-key-title');
  const longKeyMsg = `${'x'.repeat(85)} ${FAKE_TYPESAFE_KEY}`;
  errorJournal.recordError(Object.assign(new Error(longKeyMsg), { code: 'E_KEY_TITLE' }), {
    configDir: keyTitleDir,
    subcommand: 'status',
  });
  const { impl: keyTitleImpl, calls: keyTitleCalls } = createFetchStub((_u, _i, body) =>
    okJsonRes(buildMockJevResponse(body, () => 0.02))
  );
  const keyTitleRes = await captureConsole(() =>
    cmdErrors(makeCtx(['upload'], ['--yes', '--json'], { interactive: false }), {
      ...baseDeps,
      configDir: keyTitleDir,
      fetchImpl: keyTitleImpl,
    })
  );
  assert.equal(keyTitleRes.thrown, null);
  assert.equal(keyTitleCalls.length, 1);
  assert.ok(
    !JSON.stringify(keyTitleCalls[0].body).includes(FAKE_TYPESAFE_KEY.slice(0, 8)),
    'no prefix of caller API key may survive title truncation into outbound Jev request'
  );
  const keyTitleJson = JSON.parse(keyTitleRes.stdout);
  assert.ok(keyTitleJson.leakAudit.findings.length >= 1, 'local residual_credential finding is preserved');
  assert.equal(keyTitleJson.leakAudit.findings[0].lineNumber, 1, 'title line 1 is flagged when truncated message held key');
  assert.equal(keyTitleJson.leakAudit.findings[0].categories[0].id, 'residual_credential');

  // When only a stack frame contains TYPESAFE_API_KEY, the local finding reports that stack frame line
  // and its masked snippet instead of misreporting line 1 (the clean title).
  const keyStackDir = freshDir('errors-key-stack');
  const stackErr = Object.assign(new Error('clean failure message'), {
    code: 'E_KEY_STACK',
    stack: `Error: clean failure message\n    at stepOne (src/a.js:1:1)\n    at leakFrame (src/b.js:2:2) ${FAKE_TYPESAFE_KEY}\n`,
  });
  errorJournal.recordError(stackErr, {
    configDir: keyStackDir,
    subcommand: 'status',
  });
  const { impl: keyStackImpl, calls: keyStackCalls } = createFetchStub((_u, _i, body) =>
    okJsonRes(buildMockJevResponse(body, () => 0.02))
  );
  const keyStackPrompts = [];
  const keyStackSubmitted = [];
  const keyStackRes = await captureConsole(() =>
    cmdErrors(makeCtx(['upload'], [], { interactive: true }), {
      ...baseDeps,
      configDir: keyStackDir,
      fetchImpl: keyStackImpl,
      submit: (draft) => {
        keyStackSubmitted.push(draft);
        return { ok: true, number: 777, url: 'https://github.com/example/repo/issues/777' };
      },
      prompt: async (q) => {
        keyStackPrompts.push(q);
        return true;
      },
    })
  );
  assert.equal(keyStackRes.thrown, null);
  assert.equal(keyStackCalls.length, 1);
  assert.ok(!JSON.stringify(keyStackCalls[0].body).includes(FAKE_TYPESAFE_KEY));
  assert.equal(keyStackPrompts.length, 1);
  assert.match(keyStackRes.stderr, /error:[^:\s]+:(?:[2-9]|\d{2,}) \[residual credential\b/, 'must report exact stack-frame line (>1), not line 1');
  assert.ok(!/:1 \[residual credential\b/.test(keyStackRes.stderr), 'clean title line 1 must not be flagged');
  assert.match(keyStackRes.stderr, /leakFrame.*\[REDACTED\]/, 'interactive warning snippet must show the masked stack line');
  assert.equal(keyStackSubmitted.length, 1, 'confirmed upload submits one issue');
  assert.ok(!keyStackSubmitted[0].title.includes(FAKE_TYPESAFE_KEY), 'submitted title must not contain caller API key');
  assert.ok(!keyStackSubmitted[0].body.includes(FAKE_TYPESAFE_KEY), 'submitted body must match audited masked draft and never upload raw API key');
  assert.match(keyStackSubmitted[0].body, /leakFrame \(src\/b\.js:2:2\) \[REDACTED\]/, 'submitted body keeps masked stack frame');

  // When the error journal's 500-char cap clips TYPESAFE_API_KEY mid-token (ending with a prefix + `…`),
  // both the outbound Jev audit request and submitted GitHub issue mask that clipped prefix and record a local finding.
  const clippedKeyDir = freshDir('errors-key-clipped');
  const clippedMsg = `${'m'.repeat(486)} ${FAKE_TYPESAFE_KEY}`;
  errorJournal.recordError(Object.assign(new Error(clippedMsg), { code: 'E_KEY_CLIP' }), {
    configDir: clippedKeyDir,
    subcommand: 'status',
  });
  const clippedPrefix = FAKE_TYPESAFE_KEY.slice(0, 10);
  const { impl: clippedKeyImpl, calls: clippedKeyCalls } = createFetchStub((_u, _i, body) =>
    okJsonRes(buildMockJevResponse(body, () => 0.02))
  );
  const clippedSubmitted = [];
  const clippedRes = await captureConsole(() =>
    cmdErrors(makeCtx(['upload'], ['--yes', '--json'], { interactive: false }), {
      ...baseDeps,
      configDir: clippedKeyDir,
      fetchImpl: clippedKeyImpl,
      submit: (draft) => {
        clippedSubmitted.push(draft);
        return { ok: true, number: 778, url: 'https://github.com/example/repo/issues/778' };
      },
    })
  );
  assert.equal(clippedRes.thrown, null);
  assert.equal(clippedKeyCalls.length, 1);
  assert.ok(!JSON.stringify(clippedKeyCalls[0].body).includes(clippedPrefix), 'clipped API key prefix must not leak to Jev');
  assert.equal(clippedSubmitted.length, 1);
  assert.ok(!clippedSubmitted[0].body.includes(clippedPrefix), 'clipped API key prefix must not leak to GitHub issue');
  const clippedJson = JSON.parse(clippedRes.stdout);
  assert.ok(clippedJson.leakAudit.findings.length >= 1, 'clipped API key prefix must record local residual_credential finding');
  assert.equal(clippedJson.leakAudit.findings[0].categories[0].id, 'residual_credential');

  // Unreadable/corrupt config.json in `hm errors upload` skips remote leak audit even when HM_OFFLINE=0 is set,
  // AND still masks TYPESAFE_API_KEY locally in the submitted GitHub issue draft.
  const badErrCfgDir = freshDir('errors-unreadable-cfg');
  fs.writeFileSync(path.join(badErrCfgDir, 'config.json'), '{broken-json', 'utf8');
  errorJournal.recordError(Object.assign(new Error(`connect failed with ${FAKE_TYPESAFE_KEY}`), { code: 'E_NET2' }), {
    configDir: badErrCfgDir,
    subcommand: 'status',
  });
  let badErrFetches = 0;
  const badErrSubmitted = [];
  const badErrRes = await captureConsole(() =>
    cmdErrors(makeCtx(['upload'], ['--yes', '--json'], { interactive: false }), {
      configDir: badErrCfgDir,
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY, HM_OFFLINE: '0' },
      checkGh: async () => ({ authenticated: true, reason: null }),
      runGh: async () => ({ ok: true, stdout: '[]', stderr: '' }),
      submit: (draft) => {
        badErrSubmitted.push(draft);
        return { ok: true, number: 901, url: 'https://github.com/example/repo/issues/901' };
      },
      fetchImpl: async () => {
        badErrFetches += 1;
        throw new Error('must not call TypeSafe when config.json cannot be read even with HM_OFFLINE=0');
      },
    })
  );
  assert.equal(badErrRes.thrown, null);
  assert.equal(badErrFetches, 0, 'errors upload must skip remote audit when config.json is unreadable even with HM_OFFLINE=0');
  assert.match(badErrRes.stderr, /config\.json could not be read to verify offline policy/);
  assert.equal(JSON.parse(badErrRes.stdout).ok, true);
  assert.equal(badErrSubmitted.length, 1);
  assert.ok(!badErrSubmitted[0].title.includes(FAKE_TYPESAFE_KEY), 'submitted title must mask caller API key even when remote audit is skipped');
  assert.ok(!badErrSubmitted[0].body.includes(FAKE_TYPESAFE_KEY), 'submitted body must mask caller API key even when remote audit is skipped');

  // `--select` masks TYPESAFE_API_KEY BEFORE printing the preview or prompts, even when the user declines the item.
  const selectKeyDir = freshDir('errors-select-key');
  errorJournal.recordError(Object.assign(new Error(`bad token ${FAKE_TYPESAFE_KEY}`), { code: 'E_SEL_KEY' }), {
    configDir: selectKeyDir,
    subcommand: 'status',
  });
  let selectKeyFetches = 0;
  const selectKeyRes = await captureConsole(() =>
    cmdErrors(makeCtx(['upload'], ['--select'], { interactive: true }), {
      ...baseDeps,
      configDir: selectKeyDir,
      prompt: async () => false,
      fetchImpl: async () => {
        selectKeyFetches += 1;
        throw new Error('must not fetch when user rejects all items in --select');
      },
    })
  );
  assert.equal(selectKeyRes.thrown, null);
  assert.equal(selectKeyFetches, 0);
  assert.ok(!selectKeyRes.stdout.includes(FAKE_TYPESAFE_KEY), '--select preview must mask TYPESAFE_API_KEY before displaying');
  assert.ok(!selectKeyRes.stderr.includes(FAKE_TYPESAFE_KEY), '--select prompts must not leak TYPESAFE_API_KEY');
  assert.match(selectKeyRes.stdout, /\[REDACTED\]/, '--select preview shows masked title');

  // `--dry-run` also masks TYPESAFE_API_KEY locally in its preview without contacting the audit service.
  let dryKeyFetches = 0;
  const dryKeyRes = await captureConsole(() =>
    cmdErrors(makeCtx(['upload'], ['--dry-run'], { interactive: false }), {
      ...baseDeps,
      configDir: selectKeyDir,
      fetchImpl: async () => {
        dryKeyFetches += 1;
        throw new Error('--dry-run must never call TypeSafe');
      },
    })
  );
  assert.equal(dryKeyRes.thrown, null);
  assert.equal(dryKeyFetches, 0);
  assert.ok(!dryKeyRes.stdout.includes(FAKE_TYPESAFE_KEY), '--dry-run preview must mask TYPESAFE_API_KEY');
  assert.match(dryKeyRes.stdout, /\[REDACTED\]/, '--dry-run preview shows masked title');
});

test('#854 hm errors upload: keeps --dry-run 100% local and does not block real upload on API failure', async () => {
  const dir = freshDir('errors-fail');
  errorJournal.recordError(Object.assign(new Error('connect failed to int.corp.local'), { code: 'E_NET' }), {
    configDir: dir,
    subcommand: 'status',
  });

  const submitted = [];
  let dryFetchCalls = 0;
  const deps = {
    configDir: dir,
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    config: { bugReportEnabled: true },
    checkGh: async () => ({ available: true, authenticated: true, ghCmd: 'gh' }),
    runGh: async () => ({ ok: true, stdout: '[]' }),
    submit: async (draft) => {
      submitted.push(draft);
      return { ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/992' };
    },
    fetchImpl: async () => {
      dryFetchCalls += 1;
      return { status: 500 };
    },
  };

  // Dry run must stay 100% local ("Nothing was sent"): zero fetch calls even with TYPESAFE_API_KEY.
  const dry = await captureConsole(() => cmdErrors(makeCtx(['upload'], ['--dry-run', '--json']), deps));
  assert.equal(dry.thrown, null);
  assert.equal(dryFetchCalls, 0, 'dry-run must not send draft text to TypeSafe');
  assert.equal(JSON.parse(dry.stdout).leakAudit, undefined);

  // Real upload with --yes does not block when Jev returns 500.
  const uploaded = await captureConsole(() => cmdErrors(makeCtx(['upload'], ['--yes', '--json']), deps));
  assert.equal(uploaded.thrown, null);
  assert.equal(dryFetchCalls, 1);
  assert.match(uploaded.stderr, /leak audit unavailable \(http_500\)/);
  assert.equal(submitted.length, 1);
  assert.equal(JSON.parse(uploaded.stdout).ok, true);
  assert.equal(JSON.parse(uploaded.stdout).leakAudit.reason, 'http_500');
});

// ---------------------------------------------------------------------------
// 3. Integration: `hm backup export --redact`
// ---------------------------------------------------------------------------

function createBackupFixture() {
  const root = freshDir('backup');
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  const backupDir = path.join(root, 'backups');
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  const cfgPath = path.join(homeDir, '.claude', 'alice.smith@client.com.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        env: { UPSTREAM_SITE_ID: FAKE_GH_TOKEN },
        customNotes: 'Maintained by Taylor Morales on buildbox.corp.internal using passphrase ember-falcon-nine',
        workDir: path.join(homeDir, 'projects', 'demo'),
      },
      null,
      2
    ) + '\n',
    'utf8'
  );

  const backupOpts = { homeDir, configDir, backupDir };
  const snap = createBackupSnapshot({ ...backupOpts, trigger: 'manual', targets: [cfgPath] });
  assert.equal(snap.ok, true, snap.error);
  return { root, homeDir, configDir, backupDir, backupOpts, snapshotId: snap.snapshot.id };
}

test('#854 hm backup export --redact: audits deterministically redacted files BEFORE writing and gates on confirmation', async () => {
  const fx = createBackupFixture();
  const preview = collectRedactedBackupAuditItems(fx.snapshotId, fx.backupOpts);
  assert.equal(preview.ok, true);
  assert.ok(preview.items.length >= 2);
  const combinedPreview = preview.items.map((x) => x.text).join('\n');
  assert.ok(!combinedPreview.includes(FAKE_GH_TOKEN), 'deterministic redactor scrubbed env secret before audit');
  assert.ok(!combinedPreview.includes(fx.homeDir), 'deterministic redactor scrubbed home path before audit');

  // Bounded collection stops at maxLines and records truncation.
  const bounded = collectRedactedBackupAuditItems(fx.snapshotId, { ...fx.backupOpts, maxLines: 1 });
  assert.equal(bounded.ok, true);
  assert.equal(bounded.items.length, 1);
  assert.equal(bounded.truncated, true);

  const { impl, calls } = createFetchStub((_url, _init, body) =>
    okJsonRes(
      buildMockJevResponse(body, (line, cat) => {
        const t = line?.text || '';
        if (cat === 'personal_info' && t.includes('Taylor Morales')) return 0.91;
        if (cat === 'internal_hostname' && t.includes('buildbox.corp.internal')) return 0.94;
        if (cat === 'residual_credential' && t.includes('ember-falcon-nine')) return 0.87;
        return 0.03;
      })
    )
  );

  // 1) Non-interactive without --yes: warns (without raw snippet) and refuses BEFORE creating destDir.
  const blockedDest = path.join(fx.root, 'export-blocked');
  const blocked = await captureConsole(() =>
    cmdBackup(makeCtx(['export', fx.snapshotId, blockedDest], ['--redact', '--json']), {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      configOffline: false,
      fetchImpl: impl,
      backupOpts: fx.backupOpts,
    })
  );
  assert.equal(blocked.thrown?.code, 'CONFIRMATION_REQUIRED');
  assert.equal(blocked.thrown?.exitCode, 2);
  assert.equal(fs.existsSync(blockedDest), false, 'export directory must not be written before confirmation');
  assert.match(blocked.stderr, /opt-in Jev leak audit flagged 1 potential leak line/);
  assert.match(blocked.stderr, /file-1:/, 'non-interactive/machine output retains opaque file ID');
  assert.ok(!blocked.stderr.includes('alice.smith@client.com'), 'non-interactive stderr omits filename');
  assert.ok(!blocked.stderr.includes('ember-falcon-nine'), 'non-interactive stderr must not echo suspected credential snippet');
  assert.equal(blocked.thrown?.details?.leakAudit?.findings?.[0]?.source, 'file-1', 'JSON error details retain opaque file ID');
  assert.equal(blocked.thrown?.details?.leakAudit?.findings?.[0]?.snippet, undefined, 'JSON error details omit snippet');
  assert.ok(!JSON.stringify(blocked.thrown?.details?.leakAudit || {}).includes('ember-falcon-nine'));
  assert.ok(!JSON.stringify(calls[0].body).includes(FAKE_GH_TOKEN));
  assert.ok(
    !JSON.stringify(calls[0].body).includes('alice.smith@client.com'),
    'backup filenames must never be sent outbound to Jev'
  );
  assert.equal(calls[0].body.state.lines.L1.source, 'file-1', 'outbound audit uses opaque file ID');

  // 2) Interactive decline: shows local path + snippet to interactive human, cancels cleanly without creating destDir.
  const declinedDest = path.join(fx.root, 'export-declined');
  const declined = await captureConsole(() =>
    cmdBackup(makeCtx(['export', fx.snapshotId, declinedDest], ['--redact'], { interactive: true }), {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      configOffline: false,
      fetchImpl: impl,
      prompt: async () => false,
      backupOpts: fx.backupOpts,
    })
  );
  assert.equal(declined.thrown, null);
  assert.match(declined.stderr, /alice\.smith@client\.com\.json/, 'interactive review shows local tilde path');
  assert.match(declined.stderr, /ember-falcon-nine/, 'interactive review shows snippet to local human');
  assert.equal(fs.existsSync(declinedDest), false, 'declined export must not write any files');

  // 3) Confirmed with --yes --json: warns on stderr (without snippet), exports deterministic redacted files unchanged.
  const confirmedDest = path.join(fx.root, 'export-confirmed');
  const confirmed = await captureConsole(() =>
    cmdBackup(makeCtx(['export', fx.snapshotId, confirmedDest], ['--redact', '--yes', '--json']), {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      configOffline: false,
      fetchImpl: impl,
      backupOpts: fx.backupOpts,
    })
  );
  assert.equal(confirmed.thrown, null);
  assert.match(confirmed.stderr, /opt-in Jev leak audit flagged/);
  assert.ok(!confirmed.stderr.includes('ember-falcon-nine'), 'non-interactive --json stderr omits snippet');
  const json = JSON.parse(confirmed.stdout);
  assert.equal(json.ok, true);
  assert.equal(json.redacted, true);
  assert.equal(json.leakAudit.findings.length, 1);
  assert.equal(json.leakAudit.findings[0].snippet, undefined, 'JSON leakAudit omits snippet');
  assert.ok(!JSON.stringify(json.leakAudit).includes('ember-falcon-nine'));
  assert.deepEqual(
    json.leakAudit.findings[0].categories.map((c) => c.id),
    ['personal_info', 'internal_hostname', 'residual_credential']
  );
  const exportedBody = fs.readFileSync(json.exported[0].exportedPath, 'utf8');
  assert.ok(!exportedBody.includes(FAKE_GH_TOKEN));
  assert.ok(exportedBody.includes('buildbox.corp.internal'), 'deterministic redaction output was not altered');

  // 4) Concurrent TOCTOU fill during audit/confirmation: destination is rechecked under the store lock and fails ENOTEMPTY.
  const raceDest = path.join(fx.root, 'export-raced');
  const raced = await captureConsole(() =>
    cmdBackup(makeCtx(['export', fx.snapshotId, raceDest], ['--redact', '--yes', '--json']), {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      configOffline: false,
      fetchImpl: async (url, init) => {
        // Simulate another process populating destDir while we wait for TypeSafe.
        fs.mkdirSync(raceDest, { recursive: true });
        fs.writeFileSync(path.join(raceDest, 'foreign-plaintext.txt'), 'unredacted-foreign-data', 'utf8');
        return impl(url, init);
      },
      backupOpts: fx.backupOpts,
    })
  );
  assert.equal(raced.thrown?.code, 'ENOTEMPTY', 'audited export must reject destination populated during audit/confirmation');
  assert.deepEqual(
    fs.readdirSync(raceDest),
    ['foreign-plaintext.txt'],
    'raced export must not write any snapshot files or remove existing files'
  );

  // 5) Snapshot manifest swapped under the same ID during audit/confirmation -> fails ESTALE before writing files.
  const swappedDest = path.join(fx.root, 'export-swapped');
  const manifestFile = path.join(fx.backupDir, 'snapshots', `${fx.snapshotId}.json`);
  const origManifestText = fs.readFileSync(manifestFile, 'utf8');
  try {
    const swapped = await captureConsole(() =>
      cmdBackup(makeCtx(['export', fx.snapshotId, swappedDest], ['--redact', '--yes', '--json']), {
        env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
        configOffline: false,
        fetchImpl: async (url, init) => {
          const parsed = JSON.parse(origManifestText);
          parsed.note = 'mutated-during-audit';
          fs.writeFileSync(manifestFile, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
          return impl(url, init);
        },
        backupOpts: fx.backupOpts,
      })
    );
    assert.equal(swapped.thrown?.code, 'ESTALE', 'audited export must reject snapshot manifest modified during audit');
    assert.equal(fs.existsSync(swappedDest), false, 'stale snapshot export must not create destination');
  } finally {
    fs.writeFileSync(manifestFile, origManifestText, 'utf8');
  }

  // 6) Concurrent audited OR unredacted export from another store holding `.hm-export.lock` -> fails ECONFLICT before writing.
  const lockedDest = path.join(fx.root, 'export-locked');
  fs.mkdirSync(lockedDest, { recursive: true });
  const releaseLock = acquireWriterLock(path.join(lockedDest, '.hm-export.lock'), { requireDeadOwner: true });
  assert.ok(releaseLock, 'acquired test export destination lock');
  try {
    for (const redactFlag of [true, false]) {
      const lockedRes = exportBackupSnapshot(fx.snapshotId, lockedDest, {
        ...fx.backupOpts,
        redact: redactFlag,
        requireEmptyDest: redactFlag,
      });
      assert.equal(lockedRes.ok, false);
      assert.equal(lockedRes.code, 'ECONFLICT');
    }
    assert.deepEqual(
      fs.readdirSync(lockedDest).filter((n) => n !== '.hm-export.lock'),
      [],
      'locked export must not write any files into destination'
    );
  } finally {
    releaseLock();
  }

  // 7) Abandoned `.hm-export.lock` from a dead PID is NOT modified during preflight (missing snapshot or declined prompt),
  // and is recovered cleanly only when the confirmed export actually runs;
  // while a foreign regular file named `.hm-export.lock` is rejected with ECONFLICT and zero fetch calls.
  const abandonedDest = path.join(fx.root, 'export-abandoned-lock');
  fs.mkdirSync(abandonedDest, { recursive: true });
  const deadPid = spawnSync(process.execPath, ['-e', ''], { shell: false }).pid;
  assert.ok(Number.isInteger(deadPid) && deadPid > 0, 'spawned exited child to obtain a guaranteed dead PID');
  const staleLockToken = `${deadPid}.0.${OWNER_SCOPE}.deadbeef`;
  const staleLockPath = path.join(abandonedDest, '.hm-export.lock');
  fs.writeFileSync(staleLockPath, staleLockToken, 'utf8');
  const missingSnapRes = await captureConsole(() =>
    cmdBackup(makeCtx(['export', 'snap-does-not-exist', abandonedDest], ['--redact', '--yes', '--json']), {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      configOffline: false,
      fetchImpl: impl,
      backupOpts: fx.backupOpts,
    })
  );
  assert.ok(missingSnapRes.thrown, 'nonexistent snapshot must fail');
  assert.equal(
    fs.readFileSync(staleLockPath, 'utf8'),
    staleLockToken,
    'preflight must not reclaim or delete a stale lock when snapshot lookup fails'
  );
  const recovered = await captureConsole(() =>
    cmdBackup(makeCtx(['export', fx.snapshotId, abandonedDest], ['--redact', '--yes', '--json']), {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      configOffline: false,
      fetchImpl: impl,
      backupOpts: fx.backupOpts,
    })
  );
  assert.equal(recovered.thrown, null, 'abandoned dead-owner lock must be recovered cleanly');
  assert.equal(JSON.parse(recovered.stdout).ok, true);

  // 7b) Unreadable/corrupt config.json (unable to verify offlineMode) skips remote backup audit with zero network calls
  // even when HM_OFFLINE=0 is set in env, while still completing the local deterministic redacted export.
  const unreadableCfgRoot = freshDir('backup-unreadable-cfg');
  const unreadableCfgDir = path.join(unreadableCfgRoot, 'config');
  fs.mkdirSync(unreadableCfgDir, { recursive: true });
  fs.writeFileSync(path.join(unreadableCfgDir, 'config.json'), '{not-valid-json', 'utf8');
  const unreadableDest = path.join(unreadableCfgRoot, 'export-out');
  let unreadableFetches = 0;
  const unreadableRes = await captureConsole(() =>
    cmdBackup(makeCtx(['export', fx.snapshotId, unreadableDest], ['--redact', '--yes', '--json']), {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY, HM_OFFLINE: '0' },
      fetchImpl: async () => {
        unreadableFetches += 1;
        throw new Error('must not call TypeSafe when config.json cannot be read to verify offline policy');
      },
      backupOpts: { ...fx.backupOpts, configDir: unreadableCfgDir },
    })
  );
  assert.equal(unreadableRes.thrown, null);
  assert.equal(unreadableFetches, 0, 'unreadable config.json must skip remote audit even with HM_OFFLINE=0');
  assert.match(unreadableRes.stderr, /config\.json could not be read to verify offline policy/);
  assert.equal(JSON.parse(unreadableRes.stdout).ok, true, 'local deterministic redacted export still succeeds');

  const foreignLockDest = path.join(fx.root, 'export-foreign-lock');
  fs.mkdirSync(foreignLockDest, { recursive: true });
  fs.writeFileSync(path.join(foreignLockDest, '.hm-export.lock'), 'not-a-lock-file-secret', 'utf8');
  let foreignFetches = 0;
  const foreignRes = await captureConsole(() =>
    cmdBackup(makeCtx(['export', fx.snapshotId, foreignLockDest], ['--redact', '--yes', '--json']), {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      configOffline: false,
      fetchImpl: async () => {
        foreignFetches += 1;
        throw new Error('must not fetch when foreign .hm-export.lock blocks destination');
      },
      backupOpts: fx.backupOpts,
    })
  );
  assert.equal(foreignRes.thrown?.code, 'ECONFLICT');
  assert.equal(foreignFetches, 0);
  assert.equal(fs.readFileSync(path.join(foreignLockDest, '.hm-export.lock'), 'utf8'), 'not-a-lock-file-secret');

  // 7c) `--yes` is rejected on plaintext `hm backup export` without `--redact` so scripts cannot write unredacted credentials.
  const plainYesDest = path.join(fx.root, 'export-plain-yes');
  const plainYesRes = await captureConsole(() =>
    cmdBackup(makeCtx(['export', fx.snapshotId, plainYesDest], ['--yes']), {
      env: {},
      backupOpts: fx.backupOpts,
    })
  );
  assert.equal(plainYesRes.thrown?.exitCode, 2, '--yes without --redact must fail with usage error exit 2');
  assert.equal(fs.existsSync(plainYesDest), false, 'rejected --yes plaintext export must not create destination');

  // 7d) Atomic staged publication: a concurrent `hm` plaintext export to a subdirectory is blocked by the shared
  // export coordination lock (ECONFLICT), AND even if an external process creates a subdirectory inside `dest`
  // while an audited bundle is staged, publication fails ENOTEMPTY and cleans up without mixing files.
  const subdirRaceDest = path.join(fx.root, 'export-subdir-race');
  fs.mkdirSync(subdirRaceDest, { recursive: true });
  const staged = prepareAuditedExportStaging(subdirRaceDest);
  assert.equal(staged.ok, true);
  try {
    assert.notEqual(staged.stage.stageDir, fs.realpathSync(subdirRaceDest), 'staging uses an isolated sibling directory');
    fs.writeFileSync(path.join(staged.stage.stageDir, 'manifest.json'), '{"export":{"redacted":true}}\n', 'utf8');
    const concurrentSubdir = path.join(subdirRaceDest, 'nested-plaintext');
    const unredactedSubRes = exportBackupSnapshot(fx.snapshotId, concurrentSubdir, { ...fx.backupOpts, redact: false });
    assert.equal(unredactedSubRes.ok, false);
    assert.equal(unredactedSubRes.code, 'ECONFLICT', 'shared export coordination lock serializes overlapping subdirectory exports');
    // Simulate an external non-hm writer creating a subdirectory inside `subdirRaceDest` before publication.
    fs.mkdirSync(concurrentSubdir, { recursive: true });
    fs.writeFileSync(path.join(concurrentSubdir, 'external.txt'), 'raw', 'utf8');
    const pubRace = publishAuditedExportStaging(staged.stage);
    assert.equal(pubRace.ok, false);
    assert.equal(pubRace.code, 'ENOTEMPTY', 'concurrent subdirectory write must block atomic publish with ENOTEMPTY');
  } finally {
    cleanupAuditedExportStaging(staged.stage);
  }
  assert.equal(fs.existsSync(staged.stage.stageDir), false, 'unpublished staging directory must be cleaned up');
  assert.equal(fs.existsSync(path.join(subdirRaceDest, 'manifest.json')), false, 'redacted manifest must not mix into polluted dest');

  // 7e) After successful publication, `cleanupAuditedExportStaging` skips removal so a replacement directory
  // created at the old `stageDir` path is never deleted; and a direct writer waiting across directory replacement
  // rejects with ECONFLICT instead of writing plaintext into the published bundle.
  const pubSuccessDest = path.join(fx.root, 'export-pub-success');
  fs.mkdirSync(pubSuccessDest, { recursive: true });
  const stagedOk = prepareAuditedExportStaging(pubSuccessDest);
  assert.equal(stagedOk.ok, true);
  fs.writeFileSync(path.join(stagedOk.stage.stageDir, 'manifest.json'), '{"export":{"redacted":true}}\n', 'utf8');
  const pubOk = publishAuditedExportStaging(stagedOk.stage);
  assert.equal(pubOk.ok, true);
  assert.equal(stagedOk.stage.published, true);
  // Another process creates a directory at the old stageDir path before `finally` runs: cleanup must NOT delete it.
  fs.mkdirSync(stagedOk.stage.stageDir, { recursive: true });
  const bystanderFile = path.join(stagedOk.stage.stageDir, 'keep.txt');
  fs.writeFileSync(bystanderFile, 'other-process', 'utf8');
  cleanupAuditedExportStaging(stagedOk.stage);
  assert.equal(fs.existsSync(bystanderFile), true, 'cleanup must never delete a directory created at stageDir after publication');

  // Direct plaintext writer that captured destination state before store-lock wait OR waited on the sibling lock
  // against the SAME destination must fail ECONFLICT when audited publication replaces the directory.
  const replacedDest = path.join(fx.root, 'export-replaced-dest');
  fs.mkdirSync(replacedDest, { recursive: true });
  const preStoreSnap = captureDestSnapshot(replacedDest);
  assert.equal(preStoreSnap.ok, true);
  const waitStage = prepareAuditedExportStaging(replacedDest);
  assert.equal(waitStage.ok, true);
  const redactedManifestText = '{"export":{"formatVersion":1,"redacted":true,"files":[]}}\n';
  fs.writeFileSync(path.join(waitStage.stage.stageDir, 'manifest.json'), redactedManifestText, 'utf8');
  const waitPub = publishAuditedExportStaging(waitStage.stage);
  cleanupAuditedExportStaging(waitStage.stage);
  assert.equal(waitPub.ok, true);
  const staleDirectRes = prepareExportDestination(replacedDest, {
    requireEmptyDest: false,
    initialDestSnapshot: preStoreSnap.snapshot,
  });
  assert.equal(staleDirectRes.ok, false);
  assert.equal(staleDirectRes.code, 'ECONFLICT', 'direct writer with pre-store-lock snapshot must reject replaced destination');
  assert.equal(fs.readFileSync(path.join(replacedDest, 'manifest.json'), 'utf8'), redactedManifestText);

  // Nested plaintext destination (`bundle/nested`) waiting across audited replacement of `bundle`
  // must reject ECONFLICT BEFORE creating `nested` inside the published redacted bundle.
  const nestedBundle = path.join(fx.root, 'export-nested-bundle');
  const nestedTarget = path.join(nestedBundle, 'nested');
  fs.mkdirSync(nestedBundle, { recursive: true });
  const nestedPreSnap = captureDestSnapshot(nestedTarget);
  assert.equal(nestedPreSnap.ok, true);
  const nestedStage = prepareAuditedExportStaging(nestedBundle);
  assert.equal(nestedStage.ok, true);
  fs.writeFileSync(path.join(nestedStage.stage.stageDir, 'manifest.json'), redactedManifestText, 'utf8');
  const nestedPub = publishAuditedExportStaging(nestedStage.stage);
  cleanupAuditedExportStaging(nestedStage.stage);
  assert.equal(nestedPub.ok, true);
  const nestedDirectRes = prepareExportDestination(nestedTarget, {
    requireEmptyDest: false,
    initialDestSnapshot: nestedPreSnap.snapshot,
  });
  assert.equal(nestedDirectRes.ok, false);
  assert.equal(nestedDirectRes.code, 'ECONFLICT', 'nested plaintext export must fail ECONFLICT when ancestor bundle was replaced');
  assert.equal(fs.existsSync(nestedTarget), false, 'nested plaintext subdirectory must not be created inside redacted bundle');

  // Multi-level missing ancestor (`out/bundle/nested` where `out` did not exist yet): if an audited export
  // publishes `out/bundle` during the lock wait, every newly created ancestor is checked and rejected ECONFLICT.
  const deepRoot = path.join(fx.root, 'deep-missing-out');
  const deepBundle = path.join(deepRoot, 'bundle');
  const deepNested = path.join(deepBundle, 'nested');
  const deepPreSnap = captureDestSnapshot(deepNested);
  assert.equal(deepPreSnap.ok, true);
  const deepStage = prepareAuditedExportStaging(deepBundle);
  assert.equal(deepStage.ok, true);
  fs.writeFileSync(path.join(deepStage.stage.stageDir, 'manifest.json'), redactedManifestText, 'utf8');
  const deepPub = publishAuditedExportStaging(deepStage.stage);
  cleanupAuditedExportStaging(deepStage.stage);
  assert.equal(deepPub.ok, true);
  const deepDirectRes = prepareExportDestination(deepNested, {
    requireEmptyDest: false,
    initialDestSnapshot: deepPreSnap.snapshot,
  });
  assert.equal(deepDirectRes.ok, false);
  assert.equal(deepDirectRes.code, 'ECONFLICT', 'deeply nested plaintext export must reject newly created ancestor bundle');
  assert.equal(fs.existsSync(deepNested), false, 'nested plaintext subdirectory must not be created inside deep redacted bundle');

  // Directory names starting with `..` (e.g. `..bundle/nested`) are NOT treated as parent traversal:
  // if an audited export publishes `..bundle` during the lock wait, `..bundle/nested` is rejected ECONFLICT.
  const dotdotBundle = path.join(fx.root, '..bundle');
  const dotdotNested = path.join(dotdotBundle, 'nested');
  const dotdotPreSnap = captureDestSnapshot(dotdotNested);
  assert.equal(dotdotPreSnap.ok, true);
  const dotdotStage = prepareAuditedExportStaging(dotdotBundle);
  assert.equal(dotdotStage.ok, true);
  fs.writeFileSync(path.join(dotdotStage.stage.stageDir, 'manifest.json'), redactedManifestText, 'utf8');
  const dotdotPub = publishAuditedExportStaging(dotdotStage.stage);
  cleanupAuditedExportStaging(dotdotStage.stage);
  assert.equal(dotdotPub.ok, true);
  const dotdotDirectRes = prepareExportDestination(dotdotNested, {
    requireEmptyDest: false,
    initialDestSnapshot: dotdotPreSnap.snapshot,
  });
  assert.equal(dotdotDirectRes.ok, false);
  assert.equal(dotdotDirectRes.code, 'ECONFLICT', '`..bundle/nested` must detect manifest in `..bundle`, not treat `..bundle` as `..`');
  assert.equal(fs.existsSync(dotdotNested), false);

  // Symlink ancestor swap between preflight and confirmation (even with missing nested parents) is rejected ESTALE
  // BEFORE creating any missing directories under the swapped target; and a direct plaintext export whose parent
  // symlink changed while waiting for the store lock is rejected ECONFLICT.
  if (process.platform !== 'win32') {
    const pinTargetA = path.join(fx.root, 'pin-target-a');
    const pinTargetB = path.join(fx.root, 'pin-target-b');
    const pinLink = path.join(fx.root, 'pin-ancestor-link');
    fs.mkdirSync(pinTargetA, { recursive: true });
    fs.mkdirSync(pinTargetB, { recursive: true });
    fs.symlinkSync(pinTargetA, pinLink);
    const pinDest = path.join(pinLink, 'missing-mid', 'export-out');
    const pinRes = await captureConsole(() =>
      cmdBackup(makeCtx(['export', fx.snapshotId, pinDest], ['--redact'], { interactive: true }), {
        env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
        configOffline: false,
        fetchImpl: impl,
        prompt: async () => {
          fs.unlinkSync(pinLink);
          fs.symlinkSync(pinTargetB, pinLink);
          return true;
        },
        backupOpts: fx.backupOpts,
      })
    );
    assert.equal(pinRes.thrown?.code, 'ESTALE', 'swapped symlink ancestor during confirmation must fail ESTALE');
    assert.equal(fs.existsSync(path.join(pinTargetB, 'missing-mid')), false, 'must not create missing parent dirs under swapped symlink target');

    // Direct plaintext export whose parent symlink changed during store-lock wait rejects ECONFLICT.
    const plainLinkA = path.join(fx.root, 'plain-link-a');
    const plainLinkB = path.join(fx.root, 'plain-link-b');
    const plainLink = path.join(fx.root, 'plain-ancestor-link');
    fs.mkdirSync(plainLinkA, { recursive: true });
    fs.mkdirSync(plainLinkB, { recursive: true });
    fs.symlinkSync(plainLinkA, plainLink);
    const plainLinkDest = path.join(plainLink, 'nested-out');
    const plainLinkSnap = captureDestSnapshot(plainLinkDest);
    assert.equal(plainLinkSnap.ok, true);
    fs.unlinkSync(plainLink);
    fs.symlinkSync(plainLinkB, plainLink);
    const plainLinkRes = prepareExportDestination(plainLinkDest, {
      requireEmptyDest: false,
      initialDestSnapshot: plainLinkSnap.snapshot,
    });
    assert.equal(plainLinkRes.ok, false);
    assert.equal(plainLinkRes.code, 'ECONFLICT', 'direct plaintext export must reject swapped parent symlink');
    assert.equal(fs.existsSync(path.join(plainLinkB, 'nested-out')), false);
  }

  // macOS extended ACL check rejects untrusted allow write/delete ACEs (including principals with spaces
  // and unrecognized numbered ACL lines), strips inherited ACLs on stageDir, and permits macOS default deny ACEs.
  if (process.platform !== 'win32') {
    const macAclDest = path.join(fx.root, 'export-macos-acl');
    const macAllowSpacePrincipal = {
      username: 'testuser',
      spawnSync: () => ({
        status: 0,
        stdout: 'drwxr-xr-x+ 2 testuser staff 64 Dec 15 10:00 /tmp/parent\n 0: group:Domain Users allow add_subdirectory,delete_child\n',
        stderr: '',
      }),
    };
    const macMalformedAcl = {
      username: 'testuser',
      spawnSync: () => ({
        status: 0,
        stdout: 'drwxr-xr-x+ 2 testuser staff 64 Dec 15 10:00 /tmp/parent\n 0: unreadable-acl-format\n',
        stderr: '',
      }),
    };
    const macChmodCalls = [];
    const macDenyOk = {
      username: 'testuser',
      spawnSync: (exe, args) => {
        if (exe === '/bin/chmod') {
          macChmodCalls.push(args);
          return { status: 0, stdout: '', stderr: '' };
        }
        const target = args[args.length - 1] || '';
        if (String(target).includes('.hm-export-stage-')) {
          return { status: 0, stdout: 'drwx------ 2 testuser staff 64 Dec 15 10:00 stage\n', stderr: '' };
        }
        return {
          status: 0,
          stdout: 'drwxr-x---+ 2 testuser staff 64 Dec 15 10:00 /Users/testuser\n 0: group:everyone deny delete\n',
          stderr: '',
        };
      },
    };
    let macBadFetches = 0;
    const macBadRes = await captureConsole(() =>
      cmdBackup(makeCtx(['export', fx.snapshotId, macAclDest], ['--redact', '--yes', '--json']), {
        env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
        configOffline: false,
        fetchImpl: async () => {
          macBadFetches += 1;
          throw new Error('must not call TypeSafe when macOS parent ACL grants untrusted replacement');
        },
        backupOpts: { ...fx.backupOpts, posixOps: macAllowSpacePrincipal },
      })
    );
    assert.equal(macBadRes.thrown?.code, 'EACCES', 'space-in-principal macOS allow ACL must be rejected');
    assert.equal(macBadFetches, 0);
    const macMalformedStage = prepareAuditedExportStaging(path.join(fx.root, 'export-macos-malformed'), { posixOps: macMalformedAcl });
    assert.equal(macMalformedStage.ok, false);
    assert.equal(macMalformedStage.code, 'EACCES', 'unrecognized numbered macOS ACL line must fail closed');
    const macOkStage = prepareAuditedExportStaging(path.join(fx.root, 'export-macos-acl-ok'), { posixOps: macDenyOk });
    assert.equal(macOkStage.ok, true, 'macOS deny ACE on $HOME must remain allowed');
    assert.ok(macChmodCalls.some((a) => a[0] === '-N'), 'macOS staging must clear inherited ACLs via /bin/chmod -N');
    cleanupAuditedExportStaging(macOkStage.stage);
  }

  // Overlapping export trees (`out/home` audited bundle published first, then plaintext export targeting `out`
  // whose planned files map into `out/home/...`): rejected ECONFLICT with zero plaintext written into `out/home`.
  const overlapRoot = path.join(fx.root, 'export-overlap-root');
  const overlapInner = path.join(overlapRoot, 'home');
  const innerAuditedRes = exportBackupSnapshot(fx.snapshotId, overlapInner, {
    ...fx.backupOpts,
    redact: true,
    requireEmptyDest: true,
  });
  assert.equal(innerAuditedRes.ok, true, innerAuditedRes.error);
  const innerManifestBefore = fs.readFileSync(path.join(overlapInner, 'manifest.json'), 'utf8');
  const outerPlainRes = exportBackupSnapshot(fx.snapshotId, overlapRoot, {
    ...fx.backupOpts,
    redact: false,
  });
  assert.equal(outerPlainRes.ok, false);
  assert.equal(outerPlainRes.code, 'ECONFLICT', 'plaintext export to parent `out` must refuse to write inside existing `out/home` redacted bundle');
  assert.equal(fs.readFileSync(path.join(overlapInner, 'manifest.json'), 'utf8'), innerManifestBefore);

  // Sequential plaintext export into a subdirectory of an existing audited bundle (`share/nested`)
  // must fail ECONFLICT BEFORE creating `share/nested`.
  const nestedInAudited = path.join(overlapInner, 'nested-plaintext');
  const nestedInAuditedRes = exportBackupSnapshot(fx.snapshotId, nestedInAudited, {
    ...fx.backupOpts,
    redact: false,
  });
  assert.equal(nestedInAuditedRes.ok, false);
  assert.equal(nestedInAuditedRes.code, 'ECONFLICT', 'plaintext export inside an existing audited bundle must fail ECONFLICT');
  assert.equal(fs.existsSync(nestedInAudited), false, 'must not create nested plaintext dir inside audited bundle');

  // Application `manifest.json` inside a snapshot (not an hm export manifest) does NOT block re-exporting to the same destination.
  const appManifestRoot = freshDir('backup-app-manifest');
  const appManifestHome = path.join(appManifestRoot, 'home');
  const appManifestCfg = path.join(appManifestRoot, 'config');
  const appManifestBackup = path.join(appManifestRoot, 'backups');
  fs.mkdirSync(path.join(appManifestHome, '.claude'), { recursive: true });
  fs.mkdirSync(appManifestCfg, { recursive: true });
  fs.mkdirSync(appManifestBackup, { recursive: true });
  const appManifestFile = path.join(appManifestHome, '.claude', 'manifest.json');
  fs.writeFileSync(appManifestFile, '{"name":"my-extension","version":"1.0.0"}\n', 'utf8');
  const appManifestSnap = createBackupSnapshot({
    homeDir: appManifestHome,
    configDir: appManifestCfg,
    backupDir: appManifestBackup,
    trigger: 'manual',
    targets: [appManifestFile],
  });
  assert.equal(appManifestSnap.ok, true, appManifestSnap.error);
  const appManifestDest = path.join(appManifestRoot, 'plain-out');
  const appExport1 = exportBackupSnapshot(appManifestSnap.snapshot.id, appManifestDest, {
    homeDir: appManifestHome,
    configDir: appManifestCfg,
    backupDir: appManifestBackup,
    redact: false,
  });
  assert.equal(appExport1.ok, true, appExport1.error);
  const appExport2 = exportBackupSnapshot(appManifestSnap.snapshot.id, appManifestDest, {
    homeDir: appManifestHome,
    configDir: appManifestCfg,
    backupDir: appManifestBackup,
    redact: false,
  });
  assert.equal(appExport2.ok, true, 're-exporting snapshot with an application manifest.json must succeed');

  // Offline/skipped-audit export STILL masks configured TYPESAFE_API_KEY in `--json` exported paths without any fetch call.
  const offlineKeyRoot = freshDir('backup-offline-key-path');
  const offlineKeyHome = path.join(offlineKeyRoot, 'home');
  const offlineKeyCfg = path.join(offlineKeyRoot, 'config');
  const offlineKeyBackup = path.join(offlineKeyRoot, 'backups');
  fs.mkdirSync(path.join(offlineKeyHome, '.claude'), { recursive: true });
  fs.mkdirSync(offlineKeyCfg, { recursive: true });
  fs.mkdirSync(offlineKeyBackup, { recursive: true });
  const keyNamedFile = path.join(offlineKeyHome, '.claude', `${FAKE_TYPESAFE_KEY}.json`);
  fs.writeFileSync(keyNamedFile, '{"theme":"dark"}\n', 'utf8');
  const keyNamedSnap = createBackupSnapshot({
    homeDir: offlineKeyHome,
    configDir: offlineKeyCfg,
    backupDir: offlineKeyBackup,
    trigger: 'manual',
    targets: [keyNamedFile],
  });
  assert.equal(keyNamedSnap.ok, true, keyNamedSnap.error);
  const offlineKeyDest = path.join(offlineKeyRoot, 'out');
  let offlineKeyFetches = 0;
  const offlineKeyRes = await captureConsole(() =>
    cmdBackup(makeCtx(['export', keyNamedSnap.snapshot.id, offlineKeyDest], ['--redact', '--yes', '--json']), {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY, HM_OFFLINE: '1' },
      configOffline: false,
      fetchImpl: async () => {
        offlineKeyFetches += 1;
        throw new Error('offline mode must not call TypeSafe');
      },
      backupOpts: { homeDir: offlineKeyHome, configDir: offlineKeyCfg, backupDir: offlineKeyBackup },
    })
  );
  assert.equal(offlineKeyRes.thrown, null);
  assert.equal(offlineKeyFetches, 0);
  assert.ok(!offlineKeyRes.stdout.includes(FAKE_TYPESAFE_KEY), 'offline JSON export must still mask TYPESAFE_API_KEY in exported paths');
  assert.match(offlineKeyRes.stdout, /\[REDACTED\]/);

  // Thrown filesystem error during `exportBackupSnapshot` (e.g. ENAMETOOLONG with TYPESAFE_API_KEY in path)
  // is caught and masked through `reportExportError` so the raw key never leaks to CLI output or error journal.
  if (process.platform !== 'win32') {
    const longKeyDest = path.join(offlineKeyRoot, `err-${FAKE_TYPESAFE_KEY}-${'a'.repeat(320)}`);
    const longKeyRes = await captureConsole(() =>
      cmdBackup(makeCtx(['export', keyNamedSnap.snapshot.id, longKeyDest], ['--redact', '--yes', '--json']), {
        env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY, HM_OFFLINE: '1' },
        configOffline: false,
        backupOpts: { homeDir: offlineKeyHome, configDir: offlineKeyCfg, backupDir: offlineKeyBackup },
      })
    );
    assert.ok(longKeyRes.thrown, 'excessively long destination filename must fail');
    assert.ok(!String(longKeyRes.thrown?.message || '').includes(FAKE_TYPESAFE_KEY), 'thrown CLI error must mask TYPESAFE_API_KEY');
    assert.ok(!longKeyRes.stdout.includes(FAKE_TYPESAFE_KEY), 'stdout must not leak TYPESAFE_API_KEY on fs exception');
    assert.ok(!longKeyRes.stderr.includes(FAKE_TYPESAFE_KEY), 'stderr must not leak TYPESAFE_API_KEY on fs exception');
  }

  // Foreign file at the external sibling lock path is rejected during preflight with ZERO fetch calls.
  const sibForeignDest = path.join(fx.root, 'export-sib-foreign');
  const sibLockFile = getSiblingExportLockPath(path.join(fs.realpathSync(fx.root), 'export-sib-foreign'));
  fs.writeFileSync(sibLockFile, 'foreign-sibling-lock', 'utf8');
  let sibForeignFetches = 0;
  try {
    const sibForeignRes = await captureConsole(() =>
      cmdBackup(makeCtx(['export', fx.snapshotId, sibForeignDest], ['--redact', '--yes', '--json']), {
        env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
        configOffline: false,
        fetchImpl: async () => {
          sibForeignFetches += 1;
          throw new Error('must not fetch when foreign sibling lock blocks destination');
        },
        backupOpts: fx.backupOpts,
      })
    );
    assert.equal(sibForeignRes.thrown?.code, 'ECONFLICT');
    assert.equal(sibForeignFetches, 0);
  } finally {
    fs.rmSync(sibLockFile, { force: true });
  }

  // Real concurrent Worker thread waiting on the SAME destination across audited publication:
  // wait explicitly until the worker holds the backup store lock (proving it captured the old destination
  // and entered prepareExportDestination waiting on the sibling lock), then publish and assert ECONFLICT.
  const raceSameDest = path.join(fx.root, 'export-same-dest-worker');
  fs.mkdirSync(raceSameDest, { recursive: true });
  const activeStage = prepareAuditedExportStaging(raceSameDest);
  assert.equal(activeStage.ok, true);
  fs.writeFileSync(path.join(activeStage.stage.stageDir, 'manifest.json'), redactedManifestText, 'utf8');
  const backupModUrl = new URL('../../src/backup.js', import.meta.url).href;
  const storeLockPath = path.join(fx.backupOpts.backupDir, '.store.lock');
  const workerScript = `
    import { parentPort, workerData } from 'node:worker_threads';
    import { exportBackupSnapshot } from ${JSON.stringify(backupModUrl)};
    const res = exportBackupSnapshot(workerData.id, workerData.dest, { ...workerData.opts, redact: false });
    parentPort.postMessage(res);
  `;
  const workerPromise = new Promise((resolve, reject) => {
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(workerScript)}`), {
      workerData: { id: fx.snapshotId, dest: raceSameDest, opts: fx.backupOpts },
      execArgv: [],
    });
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  // Poll until the worker holds the backup store lock (deterministic synchronization, no fixed sleep).
  const waitDeadline = Date.now() + 10_000;
  while (Date.now() < waitDeadline) {
    if (inspectWriterLock(storeLockPath) === 'live') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(inspectWriterLock(storeLockPath), 'live', 'worker must hold store lock while waiting on sibling export lock');
  const samePub = publishAuditedExportStaging(activeStage.stage);
  cleanupAuditedExportStaging(activeStage.stage);
  assert.equal(samePub.ok, true);
  const workerRes = await workerPromise;
  assert.equal(workerRes.ok, false);
  assert.equal(workerRes.code, 'ECONFLICT', 'concurrent plaintext writer waiting on same destination must fail ECONFLICT after publication');
  assert.deepEqual(
    fs.readdirSync(raceSameDest),
    ['manifest.json'],
    'no plaintext files may be written into the published redacted bundle'
  );
  assert.equal(fs.readFileSync(path.join(raceSameDest, 'manifest.json'), 'utf8'), redactedManifestText);

  // Windows ACL enforcement on staging parent & staging directory (exercised deterministically via stubbed winOps on all OSes).
  const winAclDest = path.join(fx.root, 'export-win-acl');
  const aclCalls = [];
  const stubSid = 'S-1-5-21-1000-2000-3000-1001';
  const makeWinOps = ({ icaclsFail = false, untrustedParent = false } = {}) => ({
    resolveSystemRoot: () => path.join(fx.root, 'fake-win'),
    realpath: (p) => fs.realpathSync(p),
    spawnSync: (exe, args) => {
      const exeName = path.win32.basename(String(exe)).toLowerCase();
      aclCalls.push({ exe: exeName, args });
      if (exeName.includes('powershell')) {
        if (untrustedParent) {
          return { status: 1, stdout: '', stderr: 'Untrusted write access: C:\\shared (S-1-5-32-545)' };
        }
        return { status: 0, stdout: `self=${stubSid}\ntrusted=yes\n`, stderr: '' };
      }
      if (icaclsFail) return { status: 1, stdout: '', stderr: 'access denied' };
      return { status: 0, stdout: 'processed 1 files', stderr: '' };
    },
  });
  const winStageOk = prepareAuditedExportStaging(winAclDest, { winOps: makeWinOps() });
  assert.equal(winStageOk.ok, true);
  cleanupAuditedExportStaging(winStageOk.stage);
  assert.ok(
    aclCalls.some((c) => c.exe === 'icacls.exe' && c.args.includes('/reset')),
    'Windows staging must reset inherited ACLs via icacls.exe'
  );
  assert.ok(
    aclCalls.some((c) => c.exe === 'icacls.exe' && c.args.includes('/inheritance:r') && c.args.includes(`*${stubSid}:(OI)(CI)F`)),
    'Windows staging must restrict ACL to current user SID before writing files'
  );
  const winStageFail = prepareAuditedExportStaging(path.join(fx.root, 'export-win-acl-fail'), {
    winOps: makeWinOps({ icaclsFail: true }),
  });
  assert.equal(winStageFail.ok, false, 'failed Windows ACL restriction must fail closed and clean up stage');
  const winUntrustedParentRes = prepareAuditedExportStaging(path.join(fx.root, 'export-win-untrusted-parent'), {
    winOps: makeWinOps({ untrustedParent: true }),
  });
  assert.equal(winUntrustedParentRes.ok, false);
  assert.equal(winUntrustedParentRes.code, 'EACCES', 'Windows ancestor DACL granting untrusted writes must fail closed');
  // Preflight also rejects untrusted Windows ancestor BEFORE calling TypeSafe.
  let winPreflightFetches = 0;
  const winPreflightRes = await captureConsole(() =>
    cmdBackup(makeCtx(['export', fx.snapshotId, path.join(fx.root, 'export-win-preflight')], ['--redact', '--yes', '--json']), {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      configOffline: false,
      fetchImpl: async () => {
        winPreflightFetches += 1;
        throw new Error('must not call TypeSafe when Windows ancestor trust check fails in preflight');
      },
      backupOpts: { ...fx.backupOpts, winOps: makeWinOps({ untrustedParent: true }) },
    })
  );
  assert.equal(winPreflightRes.thrown?.code, 'EACCES');
  assert.equal(winPreflightFetches, 0, 'Windows ancestor trust check must block before audit fetch');

  // 7f) Non-writable parent directory of an empty writable destination is rejected BEFORE calling TypeSafe.
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const roParent = path.join(fx.root, 'ro-stage-parent');
    const childEmpty = path.join(roParent, 'empty-child');
    fs.mkdirSync(childEmpty, { recursive: true });
    fs.chmodSync(roParent, 0o500);
    let roParentFetches = 0;
    try {
      const roParentRes = await captureConsole(() =>
        cmdBackup(makeCtx(['export', fx.snapshotId, childEmpty], ['--redact', '--yes', '--json']), {
          env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
          configOffline: false,
          fetchImpl: async () => {
            roParentFetches += 1;
            throw new Error('must not call TypeSafe when parent directory is not writable for staging');
          },
          backupOpts: fx.backupOpts,
        })
      );
      assert.equal(roParentRes.thrown?.code, 'EACCES');
      assert.equal(roParentFetches, 0, 'non-writable staging parent must reject before audit fetch');
    } finally {
      fs.chmodSync(roParent, 0o700);
    }
  }

  // 8) Clean-content file with a personal email filename emits explicit content-only coverage notice without sending filename.
  const cleanRoot = freshDir('backup-clean-filename');
  const cleanHome = path.join(cleanRoot, 'home');
  const cleanCfgDir = path.join(cleanRoot, 'config');
  const cleanBackupDir = path.join(cleanRoot, 'backups');
  fs.mkdirSync(path.join(cleanHome, '.claude'), { recursive: true });
  fs.mkdirSync(cleanCfgDir, { recursive: true });
  fs.mkdirSync(cleanBackupDir, { recursive: true });
  const cleanFile = path.join(cleanHome, '.claude', 'alice.smith@client.com.json');
  fs.writeFileSync(cleanFile, JSON.stringify({ theme: 'dark', enabled: true }, null, 2) + '\n', 'utf8');
  const cleanSnap = createBackupSnapshot({
    homeDir: cleanHome,
    configDir: cleanCfgDir,
    backupDir: cleanBackupDir,
    trigger: 'manual',
    targets: [cleanFile],
  });
  assert.equal(cleanSnap.ok, true, cleanSnap.error);
  const cleanDest = path.join(cleanRoot, 'export-clean');
  const { impl: cleanAuditImpl, calls: cleanAuditCalls } = createFetchStub((_u, _i, body) =>
    okJsonRes(buildMockJevResponse(body, () => 0.01))
  );
  const cleanRes = await captureConsole(() =>
    cmdBackup(makeCtx(['export', cleanSnap.snapshot.id, cleanDest], ['--redact', '--json']), {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      configOffline: false,
      fetchImpl: cleanAuditImpl,
      backupOpts: { homeDir: cleanHome, configDir: cleanCfgDir, backupDir: cleanBackupDir },
    })
  );
  assert.equal(cleanRes.thrown, null);
  assert.equal(cleanAuditCalls.length, 1);
  assert.ok(!JSON.stringify(cleanAuditCalls[0].body).includes('alice.smith@client.com'));
  assert.match(cleanRes.stderr, /filenames and manifest paths were kept local/);
  const cleanJson = JSON.parse(cleanRes.stdout);
  assert.equal(cleanJson.leakAudit.findings.length, 0);
  assert.match(cleanJson.leakAudit.warning || '', /filenames and manifest paths were kept local/);

  // 9) Real bin/hm.js subprocess: legacy backup store is NOT migrated when audited redacted export requires confirmation.
  const subRoot = freshDir('backup-bin-legacy');
  const subHome = path.join(subRoot, 'home');
  const xdgConfig = path.join(subRoot, 'xdg-config');
  const winLocalAppData = path.join(subRoot, 'localappdata');
  const legacyCfgDir =
    process.platform === 'win32'
      ? path.join(winLocalAppData, 'harness-manager')
      : path.join(xdgConfig, 'harness-manager');
  const legacyBackupDir = path.join(legacyCfgDir, 'backups');
  const canonicalBackupDir =
    process.platform === 'win32'
      ? path.join(winLocalAppData, 'harness-mgr', 'backups')
      : path.join(xdgConfig, 'harness-mgr', 'backups');
  fs.mkdirSync(path.join(subHome, '.claude'), { recursive: true });
  fs.mkdirSync(legacyBackupDir, { recursive: true });
  const keyOnlyFile = path.join(subHome, '.claude', 'note.txt');
  fs.writeFileSync(keyOnlyFile, `${FAKE_TYPESAFE_KEY}\n`, 'utf8');
  const legacySnap = createBackupSnapshot({
    homeDir: subHome,
    configDir: legacyCfgDir,
    backupDir: legacyBackupDir,
    trigger: 'manual',
    targets: [keyOnlyFile],
  });
  assert.equal(legacySnap.ok, true, legacySnap.error);
  const subDest = path.join(subRoot, 'exported-declined');
  const subEnv = {
    ...process.env,
    HOME: subHome,
    USERPROFILE: subHome,
    XDG_CONFIG_HOME: xdgConfig,
    APPDATA: path.join(subRoot, 'appdata'),
    LOCALAPPDATA: winLocalAppData,
    TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY,
    CI: '1',
  };
  delete subEnv.HM_CONFIG_DIR;
  delete subEnv.HM_BACKUP_DIR;
  delete subEnv.HM_OFFLINE;
  const binPath = path.resolve('bin/hm.js');
  const subRun = spawnSync(
    process.execPath,
    [binPath, 'backup', 'export', legacySnap.snapshot.id, subDest, '--redact', '--json'],
    { env: subEnv, encoding: 'utf8', shell: false }
  );
  assert.equal(subRun.status, 2, `expected confirmation exit 2, got ${subRun.status}: ${subRun.stderr}`);
  assert.equal(fs.existsSync(subDest), false, 'declined export via bin/hm.js must not create destDir');
  assert.equal(fs.existsSync(legacyBackupDir), true, 'legacy backup dir must remain unmigrated before confirmation');
  assert.equal(fs.existsSync(canonicalBackupDir), false, 'canonical backup dir must not be created before confirmation');
});

test('#854 hm backup export --redact: zero-key offline default and clean fallback on API failure', async () => {
  const fx = createBackupFixture();
  const { impl: failIfCalled, calls: unexpectedCalls } = createFetchStub(() => {
    throw new Error('fetch must not be called');
  });

  // No key -> zero fetch calls, exports cleanly without needing --yes.
  const zeroKeyDest = path.join(fx.root, 'export-nokey');
  const zeroKey = await captureConsole(() =>
    cmdBackup(makeCtx(['export', fx.snapshotId, zeroKeyDest], ['--redact', '--json']), {
      env: {},
      configOffline: false,
      fetchImpl: failIfCalled,
      backupOpts: fx.backupOpts,
    })
  );
  assert.equal(zeroKey.thrown, null);
  assert.equal(unexpectedCalls.length, 0);
  assert.equal(JSON.parse(zeroKey.stdout).redacted, true);
  assert.equal(JSON.parse(zeroKey.stdout).leakAudit, undefined);

  // Invalid destinations (homeDir, existing file, non-empty dir, symlink/dangling ancestor, read-only dir) are rejected with ZERO fetch calls.
  const existingFile = path.join(fx.root, 'not-a-dir.txt');
  fs.writeFileSync(existingFile, 'x', 'utf8');
  const manifestConflictDir = path.join(fx.root, 'manifest-dir-conflict');
  fs.mkdirSync(path.join(manifestConflictDir, 'manifest.json'), { recursive: true });
  const priorExportDir = path.join(fx.root, 'prior-unredacted-export');
  fs.mkdirSync(priorExportDir, { recursive: true });
  fs.writeFileSync(path.join(priorExportDir, 'leftover.bin'), Buffer.from([0, 1, 2, 3]));
  const badDests = [fx.homeDir, existingFile, path.join(existingFile, 'child'), manifestConflictDir, priorExportDir];
  let readonlyDir = null;
  if (process.platform !== 'win32') {
    const symDest = path.join(fx.root, 'sym-dest');
    fs.symlinkSync(fx.root, symDest);
    badDests.push(symDest);
    const danglingLink = path.join(fx.root, 'dangling-dest-link');
    fs.symlinkSync(path.join(fx.root, 'does-not-exist-target'), danglingLink);
    badDests.push(path.join(danglingLink, 'sub'), path.join(danglingLink, 'a', 'b'));
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      readonlyDir = path.join(fx.root, 'readonly-dest');
      fs.mkdirSync(readonlyDir, { recursive: true });
      fs.chmodSync(readonlyDir, 0o555);
      badDests.push(readonlyDir, path.join(readonlyDir, 'sub'));
    }
  }
  try {
    for (const badDest of badDests) {
      const badRes = await captureConsole(() =>
        cmdBackup(makeCtx(['export', fx.snapshotId, badDest], ['--redact']), {
          env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
          configOffline: false,
          fetchImpl: failIfCalled,
          backupOpts: fx.backupOpts,
        })
      );
      assert.ok(badRes.thrown, `invalid destination ${badDest} must fail`);
      assert.equal(unexpectedCalls.length, 0, `invalid destination ${badDest} must trigger zero audit requests`);
    }
  } finally {
    if (readonlyDir) fs.chmodSync(readonlyDir, 0o700);
  }
  assert.deepEqual(
    fs.readdirSync(manifestConflictDir),
    ['manifest.json'],
    'manifest-conflict destination must stay completely untouched when preflight rejects'
  );
  assert.deepEqual(
    fs.readdirSync(priorExportDir),
    ['leftover.bin'],
    'non-empty destination must stay completely untouched when preflight rejects'
  );

  // Caller cancellation (ctx.signal abort) throws CANCELLED (exit 130) instead of writing files or printing plain text.
  const cancelledDest = path.join(fx.root, 'export-aborted');
  const ac = new AbortController();
  ac.abort(new Error('SIGINT'));
  const ctxAborted = { ...makeCtx(['export', fx.snapshotId, cancelledDest], ['--redact', '--yes', '--json']), signal: ac.signal };
  const cancelled = await captureConsole(() =>
    cmdBackup(ctxAborted, {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      configOffline: false,
      fetchImpl: abortableHang,
      backupOpts: fx.backupOpts,
    })
  );
  assert.equal(cancelled.thrown?.code, 'CANCELLED');
  assert.equal(cancelled.thrown?.exitCode, 130);
  assert.equal(cancelled.stdout, '');
  assert.equal(fs.existsSync(cancelledDest), false, 'cancelled audit must not write export files');

  // API error -> advisory warning on stderr, proceeds cleanly with deterministic redaction.
  const errDest = path.join(fx.root, 'export-api-err');
  const apiErr = await captureConsole(() =>
    cmdBackup(makeCtx(['export', fx.snapshotId, errDest], ['--redact', '--json']), {
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      configOffline: false,
      fetchImpl: async () => ({ status: 502 }),
      backupOpts: fx.backupOpts,
    })
  );
  assert.equal(apiErr.thrown, null);
  assert.match(apiErr.stderr, /opt-in Jev leak audit unavailable \(http_502\)/);
  assert.doesNotMatch(apiErr.stderr, /unredacted/i);
  const parsed = JSON.parse(apiErr.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.leakAudit.status, 'error');
  assert.equal(parsed.leakAudit.reason, 'http_502');
});

// ---------------------------------------------------------------------------
// 4. Integration: CI triage logs (#842)
// ---------------------------------------------------------------------------

test('#854 CI triage logs: --leak-audit runs strictly after redactLog, reports advisory warnings, and never fails CI', async () => {
  const parsedArgs = parseTriageArgs(['--repo', 'o/r', '--run-id', '42', '--leak-audit'], {});
  assert.equal(parsedArgs.leakAudit, true);

  const longPrefix = `  Error: token=${FAKE_GH_TOKEN} failed against runner-secret.corp.internal for Alex Mercer ${'z'.repeat(450)}`;
  const rawLog = [
    '✖ failing tests:',
    `${longPrefix} suffix-A`,
    // Short unrelated audited line matching a word inside the flagged line must NOT be falsely suppressed.
    '  failed',
    ...Array.from({ length: 105 }, (_, i) => `  context line ${i + 1}`),
    // Long duplicate sharing the audited 500-char prefix AND a differently worded unaudited copy past the 96-line cap must BOTH be omitted!
    `${longPrefix} suffix-B`,
    '  retry target: runner-secret.corp.internal',
    '李明',
    '  AssertionError [ERR_ASSERTION]: expected 200 to equal 500',
  ].join('\n');

  const gh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/42\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: JSON.stringify({
          id: 77,
          name: 'ubuntu-latest / Node 22',
          conclusion: 'failure',
          steps: [{ name: 'Run test suite', conclusion: 'failure' }],
        }),
        stderr: '',
      };
    }
    if (route.endsWith('/actions/jobs/77/logs')) return { code: 0, stdout: rawLog, stderr: '' };
    return { code: 1, stdout: '', stderr: '404' };
  };

  const { impl, calls } = createFetchStub((_url, _init, body) => {
    // Distinguish leak-audit requests (state.lines) from triage classification requests (state.log_excerpt).
    if (body?.state?.lines) {
      return okJsonRes(
        buildMockJevResponse(body, (line, cat) => {
          if (cat === 'internal_hostname' && line?.text.includes('runner-secret.corp.internal')) return 0.96;
          if (cat === 'personal_info' && line?.text.includes('Alex Mercer')) return 0.85;
          return 0.02;
        })
      );
    }
    return okJsonRes({
      model: TRIAGE_JEV_MODEL,
      answers: {
        failure_kind: {
          type: 'choice',
          choice: 'pr_regression',
          probabilities: { known_flake: 0.02, pre_existing_main: 0.02, infra_runner: 0.02, pr_regression: 0.92, lint_typecheck_ratchet: 0.02 },
        },
        caused_by_pr: { type: 'noul', noul: 0.9 },
      },
      usage: { input_tokens: 400, output_tokens: 10 },
    });
  });

  const outFile = path.join(freshDir('triage'), 'triage.json');
  let stdout = '';
  let stderr = '';
  const code = await triageMain(['--repo', 'o/r', '--run-id', '42', '--out', outFile, '--summary', '', '--leak-audit'], {
    env: {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REF: 'refs/pull/854/merge',
      GITHUB_WORKFLOW: 'CI on runner-secret.corp.internal',
      TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY,
    },
    gh,
    fetchImpl: impl,
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
  });

  assert.equal(code, 0, 'shadow-mode triage always exits 0');
  const leakCall = calls.find((c) => c.body?.state?.lines);
  assert.ok(leakCall, 'leak audit ran against Jev');
  assert.equal(leakCall.body.state.lines.L1.source, 'job-77', 'outbound CI audit uses opaque job ID');
  assert.ok(!JSON.stringify(leakCall.body).includes('ubuntu-latest'), 'raw CI job name is not sent in leak-audit source');
  assert.ok(!JSON.stringify(leakCall.body).includes(FAKE_GH_TOKEN), 'deterministic log redaction ran before Jev leak audit');
  assert.match(stderr, /opt-in Jev leak audit flagged 1 potential leak line/);
  assert.match(stdout, /### Advisory leak audit/);
  // Flagged line text must NEVER be republished in CI stderr, step summary, or leak_audit artifact fields.
  assert.ok(!stderr.includes('runner-secret.corp.internal'), 'CI stderr must omit flagged text');
  assert.ok(!stderr.includes('Alex Mercer'), 'CI stderr must omit flagged text');
  assert.ok(!stdout.includes('runner-secret.corp.internal'), 'CI step summary must omit flagged text');
  assert.ok(!stdout.includes('Alex Mercer'), 'CI step summary must omit flagged text');

  const rawReport = fs.readFileSync(outFile, 'utf8');
  const report = JSON.parse(rawReport);
  const classifierCall = calls.find((c) => c.body?.state?.log_excerpt !== undefined);
  assert.equal(classifierCall, undefined, 'classifier request is skipped when leak audit flags a potential leak');
  assert.equal(report.jobs[0].name, 'job-77', 'flagged job replaces raw job name with opaque job ID across report and summary');
  assert.equal(report.jobs[0].leak_audit.status, 'ok');
  assert.equal(report.jobs[0].leak_audit.findings.length, 1);
  assert.equal(report.jobs[0].leak_audit.findings[0].snippet, undefined, 'CI triage.json leak_audit must omit raw snippet');
  assert.equal(report.jobs[0].jev.status, 'skipped');
  assert.equal(report.jobs[0].jev.reason, 'leak_audit_finding');
  assert.equal(report.jobs[0].jev_state, undefined, 'raw jev_state is withheld after a leak finding');
  // Flagged line text must not appear ANYWHERE in the entire serialized report.
  assert.ok(!rawReport.includes('runner-secret.corp.internal'), 'entire triage.json must omit flagged line text');
  assert.ok(!rawReport.includes('Alex Mercer'), 'entire triage.json must omit flagged line text');
  assert.ok(!rawReport.includes('李明'), 'unaudited short CJK name past cap must not survive in triage.json');
  assert.ok(report.totals.jev_input_tokens >= 420, 'totals include leak-audit input tokens');
  assert.ok(report.totals.jev_output_tokens >= 24, 'totals include leak-audit output tokens');

  // Rule-classified job with a flagged line and a differently worded unaudited copy in rule evidence omits it from rule.evidence & summary AND counts audit tokens.
  const ruleLog = [
    '✖ failing tests:',
    '  connection to vault.corp.internal failed',
    ...Array.from({ length: 100 }, (_, i) => `  filler line ${i + 1}`),
    '  Error: ENOSPC: no space left on device on vault.corp.internal',
  ].join('\n');
  const ruleGh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/43\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: JSON.stringify({
          id: 88,
          name: 'windows-latest / Node 22',
          conclusion: 'failure',
          steps: [{ name: 'Run test suite', conclusion: 'failure' }],
        }),
        stderr: '',
      };
    }
    if (route.endsWith('/actions/jobs/88/logs')) return { code: 0, stdout: ruleLog, stderr: '' };
    return { code: 1, stdout: '', stderr: '404' };
  };
  const ruleReport = await triageRun(
    {
      repo: 'o/r',
      runId: '43',
      attempt: '1',
      leakAudit: true,
      env: { GITHUB_REF: 'refs/heads/main', TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    },
    {
      gh: ruleGh,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        return okJsonRes(
          buildMockJevResponse(
            body,
            (line, cat) => (cat === 'internal_hostname' && line?.text.includes('vault.corp.internal') ? 0.95 : 0.01),
            { inputTokens: 310, outputTokens: 15 }
          )
        );
      },
    }
  );
  assert.equal(ruleReport.jobs[0].source, 'rule');
  assert.ok(!JSON.stringify(ruleReport).includes('vault.corp.internal'), 'rule-classified report must omit unaudited flagged hostname from rule.evidence');
  assert.ok(!formatSummary(ruleReport).includes('vault.corp.internal'), 'rule-classified step summary must omit unaudited flagged hostname');
  assert.equal(ruleReport.totals.jev_input_tokens, 1240, 'rule-classified audit tokens counted across all 4 batches');
  assert.equal(ruleReport.totals.jev_output_tokens, 60);
  assert.ok(ruleReport.totals.jev_est_usd > 0);

  // Step-rule-classified job (e.g. failed lint step) still runs --leak-audit and redacts job name, step names, and step evidence when flagged.
  const stepRuleGh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/44\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: JSON.stringify({
          id: 89,
          name: 'lint on vault.corp.internal',
          conclusion: 'failure',
          steps: [{ name: 'Run lint on vault.corp.internal', conclusion: 'failure' }],
        }),
        stderr: '',
      };
    }
    if (route.endsWith('/actions/jobs/89/logs')) {
      return { code: 0, stdout: '✖ failing tests:\n  connecting to vault.corp.internal failed\n', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: '404' };
  };
  const stepRuleReport = await triageRun(
    {
      repo: 'o/r',
      runId: '44',
      attempt: '1',
      leakAudit: true,
      env: { GITHUB_REF: 'refs/heads/main', TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    },
    {
      gh: stepRuleGh,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        return okJsonRes(
          buildMockJevResponse(body, (line, cat) =>
            cat === 'internal_hostname' && line?.text.includes('vault.corp.internal') ? 0.96 : 0.01
          )
        );
      },
    }
  );
  assert.equal(stepRuleReport.jobs[0].source, 'rule');
  assert.equal(stepRuleReport.jobs[0].name, 'job-89');
  assert.equal(stepRuleReport.jobs[0].leak_audit.status, 'ok');
  assert.equal(stepRuleReport.jobs[0].leak_audit.findings.length, 1);
  assert.ok(!JSON.stringify(stepRuleReport).includes('vault.corp.internal'), 'step-rule report must omit flagged hostname from job name, failed steps, and rule evidence');
  assert.ok(!formatSummary(stepRuleReport).includes('vault.corp.internal'), 'step-rule summary must omit flagged hostname');

  // Thousands of short unaudited lines past the 96-line cap collapse consecutive omissions and never exceed MAX_EXCERPT_CHARS.
  const manyShortLog = [
    '✖ failing tests:',
    '  host=alpha.corp.internal',
    ...Array.from({ length: 4000 }, (_, i) => (i % 2 === 0 ? 'aaa' : '')),
  ].join('\n');
  const shortGh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/45\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: JSON.stringify({
          id: 90,
          name: 'linux / Node 22',
          conclusion: 'failure',
          steps: [{ name: 'Run test suite', conclusion: 'failure' }],
        }),
        stderr: '',
      };
    }
    if (route.endsWith('/actions/jobs/90/logs')) return { code: 0, stdout: manyShortLog, stderr: '' };
    return { code: 1, stdout: '', stderr: '404' };
  };
  const shortReport = await triageRun(
    {
      repo: 'o/r',
      runId: '45',
      attempt: '1',
      leakAudit: true,
      env: { GITHUB_REF: 'refs/heads/main', TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    },
    {
      gh: shortGh,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body?.state?.lines) {
          return okJsonRes(
            buildMockJevResponse(body, (line, cat) =>
              cat === 'internal_hostname' && line?.text.includes('alpha.corp.internal') ? 0.95 : 0.01
            )
          );
        }
        return okJsonRes({
          model: TRIAGE_JEV_MODEL,
          answers: {
            failure_kind: {
              type: 'choice',
              choice: 'pr_regression',
              probabilities: { known_flake: 0.02, pre_existing_main: 0.02, infra_runner: 0.02, pr_regression: 0.92, lint_typecheck_ratchet: 0.02 },
            },
            caused_by_pr: { type: 'noul', noul: 0.9 },
          },
          usage: { input_tokens: 400, output_tokens: 10 },
        });
      },
    }
  );
  assert.equal(shortReport.jobs[0].jev.status, 'skipped');
  assert.equal(shortReport.jobs[0].jev.reason, 'leak_audit_finding');
  assert.equal(shortReport.jobs[0].jev_state, undefined);
  assert.ok(!JSON.stringify(shortReport).includes('alpha.corp.internal'));

  // HM_OFFLINE=1 blocks BOTH CI leak audit AND Jev classifier requests (zero TypeSafe fetch calls total).
  let offlineFetchCalls = 0;
  const offlineReport = await triageRun(
    {
      repo: 'o/r',
      runId: '42',
      attempt: '1',
      leakAudit: true,
      env: { GITHUB_REF: 'refs/heads/main', TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY, HM_OFFLINE: '1' },
    },
    {
      gh,
      fetchImpl: async () => {
        offlineFetchCalls += 1;
        throw new Error('HM_OFFLINE=1 must block all TypeSafe requests (audit and classifier)');
      },
    }
  );
  assert.equal(offlineFetchCalls, 0, 'HM_OFFLINE=1 must make zero TypeSafe requests');
  assert.equal(offlineReport.jobs[0].leak_audit.status, 'skipped');
  assert.equal(offlineReport.jobs[0].leak_audit.reason, 'offline');
  assert.equal(offlineReport.jobs[0].jev.status, 'skipped');
  assert.equal(offlineReport.jobs[0].jev.reason, 'offline');

  // Step-rule fast path skips fetchLog when --leak-audit cannot run (missing key or offline), recording skip reason.
  let stepFastLogDownloads = 0;
  const stepFastGh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/46\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: JSON.stringify({
          id: 91,
          name: 'lint',
          conclusion: 'failure',
          steps: [{ name: 'Run lint', conclusion: 'failure' }],
        }),
        stderr: '',
      };
    }
    if (route.endsWith('/actions/jobs/91/logs')) {
      stepFastLogDownloads += 1;
      return { code: 0, stdout: 'should not be downloaded', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: '404' };
  };
  const stepNoKey = await triageRun(
    { repo: 'o/r', runId: '46', attempt: '1', leakAudit: true, env: { GITHUB_REF: 'refs/heads/main' } },
    { gh: stepFastGh, fetchImpl: async () => { throw new Error('must not fetch'); } }
  );
  assert.equal(stepFastLogDownloads, 0, 'step-rule fast path must not download logs without TYPESAFE_API_KEY');
  assert.equal(stepNoKey.jobs[0].source, 'rule');
  assert.equal(stepNoKey.jobs[0].leak_audit.status, 'skipped');
  assert.equal(stepNoKey.jobs[0].leak_audit.reason, 'no_api_key');

  // Unclassified job with missing log records skipped leak_audit (reason: no_log) when --leak-audit is active.
  const noLogGh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/47\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: JSON.stringify({
          id: 92,
          name: 'ubuntu / Node 22',
          conclusion: 'failure',
          steps: [{ name: 'Run test suite', conclusion: 'failure' }],
        }),
        stderr: '',
      };
    }
    return { code: 1, stdout: '', stderr: '404' };
  };
  const noLogReport = await triageRun(
    {
      repo: 'o/r',
      runId: '47',
      attempt: '1',
      leakAudit: true,
      env: { GITHUB_REF: 'refs/heads/main', TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    },
    { gh: noLogGh, fetchImpl: async () => { throw new Error('must not fetch without log'); } }
  );
  assert.equal(noLogReport.jobs[0].leak_audit.status, 'skipped');
  assert.equal(noLogReport.jobs[0].leak_audit.reason, 'no_log');
  assert.equal(noLogReport.jobs[0].name, 'job-92', 'unaudited missing-log job uses opaque job ID under --leak-audit');

  // Shared matrix hostname across a flagged job, a sibling job with clean audited lines + unaudited copy past line 96,
  // an unavailable-log job, and a skipped derived job never leaks to ANY classifier request, report, or summary.
  const matrixGh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/48\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: [
          { id: 101, name: 'linux on shared.corp.internal', conclusion: 'failure', steps: [{ name: 'test on shared.corp.internal', conclusion: 'failure' }] },
          { id: 102, name: 'macos on shared.corp.internal', conclusion: 'failure', steps: [{ name: 'test on shared.corp.internal', conclusion: 'failure' }] },
          { id: 104, name: 'windows on shared.corp.internal', conclusion: 'failure', steps: [{ name: 'test on shared.corp.internal', conclusion: 'failure' }] },
          { id: 103, name: 'CI Gate on shared.corp.internal', conclusion: 'failure', steps: [] },
        ]
          .map((j) => JSON.stringify(j))
          .join('\n'),
        stderr: '',
      };
    }
    if (route.endsWith('/actions/jobs/101/logs')) {
      return { code: 0, stdout: '✖ failing tests:\n  connecting to shared.corp.internal failed\n', stderr: '' };
    }
    if (route.endsWith('/actions/jobs/102/logs')) {
      return {
        code: 0,
        stdout: [
          '✖ failing tests:',
          ...Array.from({ length: 100 }, (_, i) => `  clean sibling context line ${i + 1}`),
          '  retry target: shared.corp.internal',
        ].join('\n'),
        stderr: '',
      };
    }
    return { code: 1, stdout: '', stderr: '404' };
  };
  const matrixClassifierPayloads = [];
  const matrixReport = await triageRun(
    {
      repo: 'o/r',
      runId: '48',
      attempt: '1',
      skipJobs: ['CI Gate on shared.corp.internal'],
      leakAudit: true,
      env: { GITHUB_REF: 'refs/heads/main', GITHUB_WORKFLOW: 'Workflow on shared.corp.internal', TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    },
    {
      gh: matrixGh,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body?.state?.lines) {
          return okJsonRes(
            buildMockJevResponse(body, (line, cat) =>
              cat === 'internal_hostname' && line?.text.includes('shared.corp.internal') ? 0.96 : 0.01
            )
          );
        }
        matrixClassifierPayloads.push(JSON.stringify(body));
        return okJsonRes({
          model: TRIAGE_JEV_MODEL,
          answers: {
            failure_kind: {
              type: 'choice',
              choice: 'pr_regression',
              probabilities: { known_flake: 0.02, pre_existing_main: 0.02, infra_runner: 0.02, pr_regression: 0.92, lint_typecheck_ratchet: 0.02 },
            },
            caused_by_pr: { type: 'noul', noul: 0.9 },
          },
          usage: { input_tokens: 400, output_tokens: 10 },
        });
      },
    }
  );
  assert.equal(matrixClassifierPayloads.length, 0, 'classifier is skipped across all sibling jobs once any job flags a leak');
  assert.ok(!JSON.stringify(matrixReport).includes('shared.corp.internal'), 'shared matrix hostname must not appear anywhere in triage report');
  assert.ok(!formatSummary(matrixReport).includes('shared.corp.internal'), 'shared matrix hostname must not appear in step summary');
  assert.equal(matrixReport.skipped[0].name, 'job-103', 'skipped jobs use opaque job ID under --leak-audit');

  // Even when a job's log excerpt is 100% clean, unaudited job/step/workflow metadata under --leak-audit
  // never reaches the classifier request, triage report, or step summary.
  const cleanMetaPayloads = [];
  const cleanMetaGh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/49\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: JSON.stringify({
          id: 109,
          name: 'linux on matrix-only.corp.internal',
          conclusion: 'failure',
          steps: [{ name: 'test on matrix-only.corp.internal', conclusion: 'failure' }],
        }),
        stderr: '',
      };
    }
    if (route.endsWith('/actions/jobs/109/logs')) {
      return { code: 0, stdout: '✖ failing tests:\n  AssertionError: expected 1 to equal 2\n', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: '404' };
  };
  const cleanMetaReport = await triageRun(
    {
      repo: 'o/r',
      runId: '49',
      attempt: '1',
      leakAudit: true,
      env: { GITHUB_REF: 'refs/heads/main', GITHUB_WORKFLOW: 'CI on matrix-only.corp.internal', TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    },
    {
      gh: cleanMetaGh,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body?.state?.lines) return okJsonRes(buildMockJevResponse(body, () => 0.01));
        cleanMetaPayloads.push(JSON.stringify(body));
        return okJsonRes({
          model: TRIAGE_JEV_MODEL,
          answers: {
            failure_kind: {
              type: 'choice',
              choice: 'pr_regression',
              probabilities: { known_flake: 0.02, pre_existing_main: 0.02, infra_runner: 0.02, pr_regression: 0.92, lint_typecheck_ratchet: 0.02 },
            },
            caused_by_pr: { type: 'noul', noul: 0.9 },
          },
          usage: { input_tokens: 400, output_tokens: 10 },
        });
      },
    }
  );
  assert.equal(cleanMetaPayloads.length, 1);
  assert.ok(!cleanMetaPayloads[0].includes('matrix-only.corp.internal'), 'classifier request must omit unaudited job/step/workflow metadata under --leak-audit');
  assert.ok(!JSON.stringify(cleanMetaReport).includes('matrix-only.corp.internal'));
  assert.ok(!formatSummary(cleanMetaReport).includes('matrix-only.corp.internal'));

  // Whitespace-only TYPESAFE_API_KEY skips BOTH leak audit AND classifier with zero fetch calls.
  let blankKeyFetches = 0;
  const blankKeyReport = await triageRun(
    {
      repo: 'o/r',
      runId: '49',
      attempt: '1',
      leakAudit: true,
      env: { GITHUB_REF: 'refs/heads/main', TYPESAFE_API_KEY: '    ' },
    },
    {
      gh: cleanMetaGh,
      fetchImpl: async () => {
        blankKeyFetches += 1;
        throw new Error('whitespace-only TYPESAFE_API_KEY must not send any request');
      },
    }
  );
  assert.equal(blankKeyFetches, 0);
  assert.equal(blankKeyReport.jobs[0].leak_audit.status, 'skipped');
  assert.equal(blankKeyReport.jobs[0].leak_audit.reason, 'no_api_key');
  assert.equal(blankKeyReport.jobs[0].jev.status, 'skipped');
  assert.equal(blankKeyReport.jobs[0].jev.reason, 'no_api_key');

  // Short flagged CJK name (`李明`) and short ASCII name (`Li`) are omitted when they appear in other lines
  // (e.g. `Owner: 李明`, `Owner: Li`), while `Linux` is not false-matched by `Li`.
  const shortNameGh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/88\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: JSON.stringify({ id: 881, name: 'unit', conclusion: 'failure', steps: [{ name: 'test', conclusion: 'failure' }] }),
        stderr: '',
      };
    }
    if (route.endsWith('/actions/jobs/881/logs')) {
      return {
        code: 0,
        stdout: '李明\nOwner: 李明\nLi\nOwner: Li\nLinux kernel build failed\n',
        stderr: '',
      };
    }
    return { code: 1, stdout: '', stderr: '404' };
  };
  let shortClassifierExcerpt = '';
  const shortNameReport = await triageRun(
    { repo: 'o/r', runId: '88', attempt: '1', leakAudit: true, env: { GITHUB_REF: 'refs/heads/main', TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY } },
    {
      gh: shortNameGh,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.state?.lines) {
          return okJsonRes(
            buildMockJevResponse(body, (line, catId) =>
              catId === 'personal_info' && (line?.text === '李明' || line?.text === 'Li') ? 0.94 : 0.02
            )
          );
        }
        shortClassifierExcerpt = String(body.state?.log_excerpt || '');
        return okJsonRes({
          model: LEAK_AUDIT_MODEL,
          usage: { input_tokens: 40, output_tokens: 6 },
          results: {
            category: { choice: 'product_bug', probabilities: { product_bug: 0.9 } },
            caused_by_pr: { noul: 0.8 },
          },
        });
      },
    }
  );
  assert.equal(shortClassifierExcerpt, '', 'raw excerpt is withheld from classifier once a leak is flagged');
  assert.equal(shortNameReport.jobs[0].jev.status, 'skipped');
  assert.equal(shortNameReport.jobs[0].jev.reason, 'leak_audit_finding');
  assert.ok(!JSON.stringify(shortNameReport).includes('李明'), 'short flagged CJK name must not appear in triage.json');
  assert.ok(!JSON.stringify(shortNameReport).includes('Owner: Li'), 'short flagged ASCII name must not appear in triage.json');

  // Explicit `fetchImpl: null` disables BOTH the leak audit and the CI classifier without falling back to globalThis.fetch.
  const origGlobalFetch = globalThis.fetch;
  let globalFetchHits = 0;
  globalThis.fetch = /** @type {any} */ (async () => {
    globalFetchHits += 1;
    throw new Error('must not fall back to globalThis.fetch when fetchImpl is explicitly null');
  });
  try {
    const nullFetchReport = await triageRun(
      { repo: 'o/r', runId: '49', attempt: '1', leakAudit: true, env: { GITHUB_REF: 'refs/heads/main', TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY } },
      { gh: cleanMetaGh, fetchImpl: null }
    );
    assert.equal(globalFetchHits, 0, 'globalThis.fetch must never be called when fetchImpl is explicitly null');
    assert.equal(nullFetchReport.jobs[0].leak_audit.status, 'error');
    assert.equal(nullFetchReport.jobs[0].leak_audit.reason, 'no_fetch');
    assert.equal(nullFetchReport.jobs[0].jev.status, 'error');
    assert.equal(nullFetchReport.jobs[0].jev.reason, 'no_fetch');
  } finally {
    globalThis.fetch = origGlobalFetch;
  }

  // Under `--leak-audit`, `episode_id` hashes `GITHUB_REF` on both success and error paths so a branch name
  // containing an internal hostname never leaks into triage.json or the step summary.
  const dispatchEnv = {
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/fix-db01.corp.internal',
    GITHUB_SHA: 'deadbeef1234',
    TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY,
  };
  const dispatchReport = await triageRun(
    { repo: 'o/r', runId: '49', attempt: '1', leakAudit: true, env: dispatchEnv },
    {
      gh: cleanMetaGh,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.state?.lines) return okJsonRes(buildMockJevResponse(body, () => 0.02));
        return okJsonRes({
          model: LEAK_AUDIT_MODEL,
          usage: { input_tokens: 40, output_tokens: 6 },
          results: {
            category: { choice: 'product_bug', probabilities: { product_bug: 0.9 } },
            caused_by_pr: { noul: 0.8 },
          },
        });
      },
    }
  );
  assert.match(dispatchReport.episode_id, /^episode-[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(dispatchReport).includes('db01.corp.internal'), 'audited triage.json must hide branch hostname in episode_id');
  assert.ok(!formatSummary(dispatchReport).includes('db01.corp.internal'), 'audited step summary must hide branch hostname in episode_id');

  const dispatchErrDir = freshDir('ci-triage-err-episode');
  const dispatchOut = path.join(dispatchErrDir, 'triage.json');
  const dispatchSummary = path.join(dispatchErrDir, 'summary.md');
  const errExit = await triageMain(
    ['--repo', 'o/r', '--run-id', '49', '--attempt', '1', '--out', dispatchOut, '--summary', dispatchSummary, '--leak-audit'],
    {
      env: dispatchEnv,
      gh: async () => ({ code: 1, stdout: '', stderr: 'api unavailable' }),
      stderr: () => {},
    }
  );
  assert.equal(errExit, 0);
  const errReportText = fs.readFileSync(dispatchOut, 'utf8');
  const errSummaryText = fs.readFileSync(dispatchSummary, 'utf8');
  assert.match(JSON.parse(errReportText).episode_id, /^episode-[0-9a-f]{16}$/);
  assert.ok(!errReportText.includes('db01.corp.internal'), 'error-path triage.json must hide branch hostname in episode_id');
  assert.ok(!errSummaryText.includes('db01.corp.internal'), 'error-path step summary must hide branch hostname in episode_id');

  // Job latency excludes time spent waiting for a stalled sibling job in Phase 1 (both with and without --leak-audit).
  const latencyGh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/91\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: [
          JSON.stringify({ id: 911, name: 'fast-job', conclusion: 'failure', steps: [{ name: 'test', conclusion: 'failure' }] }),
          JSON.stringify({ id: 912, name: 'slow-job', conclusion: 'failure', steps: [{ name: 'test', conclusion: 'failure' }] }),
        ].join('\n'),
        stderr: '',
      };
    }
    if (route.endsWith('/actions/jobs/911/logs')) {
      return { code: 0, stdout: '✖ fast failure\n  AssertionError: expected 1 to equal 2\n', stderr: '' };
    }
    if (route.endsWith('/actions/jobs/912/logs')) {
      await new Promise((r) => setTimeout(r, 140));
      return { code: 0, stdout: '✖ slow failure\n  AssertionError: expected 3 to equal 4\n', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: '404' };
  };
  const latencyReport = await triageRun(
    { repo: 'o/r', runId: '91', attempt: '1', leakAudit: false, env: { GITHUB_REF: 'refs/heads/main' } },
    { gh: latencyGh, fetchImpl: null }
  );
  const fastJob = latencyReport.jobs.find((j) => j.id === 911);
  const slowJob = latencyReport.jobs.find((j) => j.id === 912);
  assert.ok(fastJob && slowJob);
  assert.ok(slowJob.latency_ms >= 120, `expected slow job latency >= 120ms, got ${slowJob.latency_ms}`);
  assert.ok(fastJob.latency_ms < 100, `fast job latency must exclude sibling stall wait, got ${fastJob.latency_ms}`);

  // Two-job probe: job A flags `retrying alpha.example.internal`, job B logs differently worded
  // `timeout from alpha.example.internal` (rated clean by Jev). Any finding in the run withholds raw
  // excerpts across all jobs so differently worded copies never reach the classifier or triage.json.
  const reverseGh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/92\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: [
          JSON.stringify({ id: 921, name: 'job-a', conclusion: 'failure', steps: [{ name: 'test', conclusion: 'failure' }] }),
          JSON.stringify({ id: 922, name: 'job-b', conclusion: 'failure', steps: [{ name: 'test', conclusion: 'failure' }] }),
        ].join('\n'),
        stderr: '',
      };
    }
    if (route.endsWith('/actions/jobs/921/logs')) {
      return { code: 0, stdout: 'retrying alpha.example.internal\nAssertionError: job A failed\n', stderr: '' };
    }
    if (route.endsWith('/actions/jobs/922/logs')) {
      return { code: 0, stdout: 'timeout from alpha.example.internal\nAssertionError: job B failed\n', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: '404' };
  };
  const reversePayloads = [];
  const reverseReport = await triageRun(
    { repo: 'o/r', runId: '92', attempt: '1', leakAudit: true, env: { GITHUB_REF: 'refs/heads/main', TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY } },
    {
      gh: reverseGh,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.state?.lines) {
          return okJsonRes(
            buildMockJevResponse(body, (line, catId) =>
              catId === 'internal_hostname' && line?.text === 'retrying alpha.example.internal' ? 0.96 : 0.02
            )
          );
        }
        reversePayloads.push(JSON.stringify(body));
        return okJsonRes({
          model: LEAK_AUDIT_MODEL,
          usage: { input_tokens: 40, output_tokens: 6 },
          results: {
            category: { choice: 'product_bug', probabilities: { product_bug: 0.9 } },
            caused_by_pr: { noul: 0.8 },
          },
        });
      },
    }
  );
  assert.equal(reversePayloads.length, 0, 'classifier must not receive raw excerpts from any job after a leak finding');
  assert.ok(!JSON.stringify(reverseReport).includes('alpha.example.internal'), 'differently worded sibling copy must not appear in triage.json');
  assert.ok(!formatSummary(reverseReport).includes('alpha.example.internal'), 'differently worded sibling copy must not appear in step summary');
  assert.equal(reverseReport.jobs[0].jev.reason, 'leak_audit_finding');
  assert.equal(reverseReport.jobs[1].jev.reason, 'leak_audit_finding');

  // Early rule-matched line dropped from `excerpt` by `buildExcerpt` (head slice > max/4) is STILL audited
  // via the explicit rule-evidence item and omitted from both triage.json and the step summary when flagged.
  const earlyRuleLog = [
    'setup: Error: ENOSPC: no space left on device on early-disk.corp.internal',
    ...Array.from({ length: 120 }, (_, i) => `Error: unrelated clean error line ${i + 1} ${'z'.repeat(180)}`),
    '✖ failing tests:',
    '  AssertionError: unrelated clean failure',
  ].join('\n');
  const earlyRuleGh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/93\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: JSON.stringify({ id: 931, name: 'build', conclusion: 'failure', steps: [{ name: 'test', conclusion: 'failure' }] }),
        stderr: '',
      };
    }
    if (route.endsWith('/actions/jobs/931/logs')) return { code: 0, stdout: earlyRuleLog, stderr: '' };
    return { code: 1, stdout: '', stderr: '404' };
  };
  const earlyRuleReport = await triageRun(
    { repo: 'o/r', runId: '93', attempt: '1', leakAudit: true, env: { GITHUB_REF: 'refs/heads/main', TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY } },
    {
      gh: earlyRuleGh,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        return okJsonRes(
          buildMockJevResponse(body, (line, catId) =>
            catId === 'internal_hostname' && line?.text.includes('early-disk.corp.internal') ? 0.95 : 0.01
          )
        );
      },
    }
  );
  assert.equal(earlyRuleReport.jobs[0].source, 'rule');
  assert.equal(earlyRuleReport.jobs[0].leak_audit.findings.length, 1, 'early rule evidence dropped from excerpt must still be audited and flagged');
  assert.equal(earlyRuleReport.jobs[0].leak_audit.findings[0].source, 'job-931:rule-evidence', 'rule-evidence findings stay distinct from excerpt findings');
  assert.ok(!JSON.stringify(earlyRuleReport).includes('early-disk.corp.internal'), 'flagged early rule evidence must not appear in triage.json');
  assert.ok(!formatSummary(earlyRuleReport).includes('early-disk.corp.internal'), 'flagged early rule evidence must not appear in step summary');

  // Clean result for the first 96 lines with a private hostname on line 99 (past the audit cap):
  // unaudited lines past the cap are excluded from BOTH the classifier request and `jev_state.log_excerpt`.
  const truncatedCleanLog = [
    '✖ failing tests:',
    ...Array.from({ length: 97 }, (_, i) => `  clean audited assertion detail ${i + 1}`),
    '  residual host on line 99: hidden-line99.corp.internal',
  ].join('\n');
  const truncCleanGh = async (args) => {
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (/\/actions\/runs\/94\/attempts\/1\/jobs/.test(route)) {
      return {
        code: 0,
        stdout: JSON.stringify({ id: 941, name: 'unit', conclusion: 'failure', steps: [{ name: 'test', conclusion: 'failure' }] }),
        stderr: '',
      };
    }
    if (route.endsWith('/actions/jobs/941/logs')) return { code: 0, stdout: truncatedCleanLog, stderr: '' };
    return { code: 1, stdout: '', stderr: '404' };
  };
  const truncClassifierPayloads = [];
  const truncCleanReport = await triageRun(
    { repo: 'o/r', runId: '94', attempt: '1', leakAudit: true, env: { GITHUB_REF: 'refs/heads/main', TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY } },
    {
      gh: truncCleanGh,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body || '{}'));
        if (body.state?.lines) return okJsonRes(buildMockJevResponse(body, () => 0.01));
        truncClassifierPayloads.push(JSON.stringify(body));
        return okJsonRes({
          model: TRIAGE_JEV_MODEL,
          answers: {
            failure_kind: {
              type: 'choice',
              choice: 'pr_regression',
              probabilities: { known_flake: 0.02, pre_existing_main: 0.02, infra_runner: 0.02, pr_regression: 0.92, lint_typecheck_ratchet: 0.02 },
            },
            caused_by_pr: { type: 'noul', noul: 0.88 },
          },
          usage: { input_tokens: 120, output_tokens: 12 },
        });
      },
    }
  );
  assert.equal(truncCleanReport.jobs[0].leak_audit.truncated, true);
  assert.equal(truncClassifierPayloads.length, 1);
  assert.ok(!truncClassifierPayloads[0].includes('hidden-line99.corp.internal'), 'unaudited line 99 past cap must be excluded from classifier request');
  assert.ok(!JSON.stringify(truncCleanReport).includes('hidden-line99.corp.internal'), 'unaudited line 99 past cap must be excluded from triage.json');
  assert.ok(truncClassifierPayloads[0].includes('clean audited assertion detail 1'), 'audited clean lines are still preserved for classification');

  // Without TYPESAFE_API_KEY, --leak-audit skips cleanly with zero fetch calls.
  const noKeyReport = await triageRun(
    { repo: 'o/r', runId: '42', attempt: '1', leakAudit: true, env: { GITHUB_REF: 'refs/heads/main' } },
    {
      gh,
      fetchImpl: async () => {
        throw new Error('must not fetch without key');
      },
    }
  );
  assert.equal(noKeyReport.jobs[0].leak_audit.status, 'skipped');
  assert.equal(noKeyReport.jobs[0].leak_audit.reason, 'no_api_key');

  // formatSummary renders both error case and incomplete-coverage warning cleanly.
  const errMd = formatSummary({
    jobs: [
      {
        name: 'job | a',
        failed_steps: ['test'],
        category: 'unclassified',
        source: 'none',
        leak_audit: { status: 'error', reason: 'timeout', findings: [] },
      },
      {
        name: 'job-b',
        failed_steps: ['test'],
        category: 'unclassified',
        source: 'none',
        leak_audit: {
          status: 'ok',
          reason: null,
          findings: [],
          warning: 'Warning: opt-in Jev leak audit checked only part of the output.',
        },
      },
      {
        name: 'job-c',
        failed_steps: ['test'],
        category: 'unclassified',
        source: 'none',
        leak_audit: {
          status: 'ok',
          reason: null,
          partial_error: 'timeout',
          truncated: true,
          findings: [{ source: 'job-c', lineNumber: 2, categories: [{ id: 'internal_hostname', label: 'internal hostname/domain', noul: 0.9 }], maxNoul: 0.9 }],
        },
      },
    ],
    skipped: [],
    totals: { failed_jobs: 3, rule_classified: 0, jev_classified: 0, unclassified: 3, jev_input_tokens: 0, jev_est_usd: 0 },
  });
  assert.match(errMd, /### Advisory leak audit/);
  assert.match(errMd, /leak audit unavailable \(timeout\)/);
  assert.match(errMd, /checked only part of the output/);
  assert.match(errMd, /job-c: incomplete audit coverage \(timeout\)/);

  // Sanity check empty warning formatter.
  assert.equal(formatLeakAuditWarning({ status: 'skipped', reason: 'no_api_key', model: LEAK_AUDIT_MODEL, threshold: 0.7, auditedLines: 0, truncated: false, findings: [], warning: null, latencyMs: 0, inputTokens: 0, outputTokens: 0 }), '');
});

test('#854 backup audit ref resolution, UTF-16LE shell profile decoding, and non-empty export parity', () => {
  const root = freshDir('backup-ref-utf16');
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  const backupDir = path.join(root, 'backups');
  fs.mkdirSync(path.join(homeDir, 'Documents', 'PowerShell'), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  const psProfile = path.join(homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1');
  const psText = '$env:OPENAI_API_KEY = "super-secret-value-12345"\n# Maintained by Casey Rivera on ops.corp.internal\n';
  fs.writeFileSync(psProfile, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(psText, 'utf16le')]));

  const backupOpts = { homeDir, configDir, backupDir };
  const snap = createBackupSnapshot({ ...backupOpts, trigger: 'manual', targets: [psProfile] });
  assert.equal(snap.ok, true, snap.error);

  const preview = collectRedactedBackupAuditItems('latest', backupOpts);
  assert.equal(preview.ok, true, preview.ok ? '' : preview.error);
  assert.ok(preview.items.length > 0, 'UTF-16LE PowerShell profile should yield decoded candidate lines');
  const joined = preview.items.map((i) => i.text).join('\n');
  assert.ok(!joined.includes('\u0000'), 'decoded audit lines must not contain UTF-16 NUL bytes');
  assert.ok(!joined.includes('super-secret-value-12345'), 'shell secret must be redacted before audit');
  assert.match(joined, /ops\.corp\.internal/, 'residual non-regex text remains visible to second-pass audit');

  // Non-empty destination returns EEXIST for unaudited redacted export (#645) and ENOTEMPTY for audited export (#854).
  const nonEmptyDest = path.join(root, 'non-empty');
  fs.mkdirSync(nonEmptyDest, { recursive: true });
  fs.writeFileSync(path.join(nonEmptyDest, 'stale.txt'), 'plaintext\n', 'utf8');
  const unauditedRed = exportBackupSnapshot('latest', nonEmptyDest, { ...backupOpts, redact: true });
  assert.equal(unauditedRed.ok, false);
  assert.equal(unauditedRed.code, 'EEXIST');
  const auditedRed = exportBackupSnapshot('latest', nonEmptyDest, { ...backupOpts, redact: true, requireEmptyDest: true });
  assert.equal(auditedRed.ok, false);
  assert.equal(auditedRed.code, 'ENOTEMPTY');
});

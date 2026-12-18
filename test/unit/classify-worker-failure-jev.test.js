import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CATEGORIES,
  DEFAULT_MIN_CONFIDENCE,
  DEFAULT_TAIL_BYTES,
  JEV_CATEGORIES,
  JEV_MODEL,
  JEV_TIMEOUT_MS,
  JEV_URL,
  MAX_JEV_TAIL_BYTES,
  MAX_TAIL_BYTES,
  RECOMMENDED_ACTIONS,
  askJev,
  buildJevRequest,
  capUtf8Tail,
  classifyByRules,
  classifyWorkerFailure,
  main,
  normalizeTail,
  parseCliArgs,
  parseJevResponse,
  readTailBytesFromBuffer,
  readTailBytesFromFile,
  readTailFromStream,
  redactTail,
} from '../../scripts/classify-worker-failure-jev.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'worker-failure-1121');
const fixture = (name) => {
  const res = readTailBytesFromFile(path.join(FIXTURES, name), MAX_TAIL_BYTES);
  assert.equal(res.ok, true, `expected readable fixture ${name}: ${res.reason}`);
  return res.text;
};
const IDENTITY = { home: '/home/tester-home', user: 'tester-user', host: 'tester-host' };

// Assemble token-shaped test strings at runtime so no secret-shaped literal sits in the repo.
const FAKE_GH_TOKEN = `gh${'p'}_${'A1b2C3d4E5'.repeat(4)}`;
const FAKE_OPENAI_KEY = `sk-proj-${'Z9y8X7w6V5'.repeat(3)}`;
const FAKE_TYPESAFE_KEY = `ts_live_${'9f8e7d6c5b4a'.repeat(2)}`;
const FAKE_CUSTOM_SECRET = `custom-secret-val-${'7a6b5c4d'.repeat(2)}`;

function jevBody({ choice = 'real_code_or_test_failure', p = 0.91, hasClearCause = 0.92, inputTokens = 640, outputTokens = 18 } = {}) {
  const other = (1 - p) / (JEV_CATEGORIES.length - 1);
  const probabilities = Object.fromEntries(JEV_CATEGORIES.map((c) => [c, c === choice ? p : other]));
  return {
    model: JEV_MODEL,
    answers: {
      failure_category: { type: 'choice', choice, confidence: p, probabilities },
      has_clear_cause: { type: 'noul', noul: hasClearCause },
    },
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
}

function stubFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(String(init?.body ?? '{}')) });
    return handler(url, init);
  };
  return { impl, calls };
}

const okResponse = (body) => ({ status: 200, json: async () => body });

/**
 * Hanging fetch mock that rejects when `init.signal` aborts. Uses a ref'd guard timer (cleared on
 * abort) so Node 20/22 keeps the event loop alive while `AbortSignal.timeout()` is pending.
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

test('#1121: exports exact taxonomy constants, model, timeout, and action mappings', () => {
  assert.equal(JEV_MODEL, 'jev-1.14.0');
  assert.equal(JEV_TIMEOUT_MS, 10_000);
  assert.equal(DEFAULT_TAIL_BYTES, 4096);
  assert.equal(MAX_JEV_TAIL_BYTES, 4096);
  assert.equal(DEFAULT_MIN_CONFIDENCE, 0.75);
  assert.deepEqual(CATEGORIES, [
    'transient_infra_or_rate_limit',
    'git_merge_conflict',
    'flaky_ci_or_network',
    'codex_review_loop',
    'real_code_or_test_failure',
    'unknown',
  ]);
  for (const cat of CATEGORIES) {
    assert.equal(typeof RECOMMENDED_ACTIONS[cat], 'string');
    assert.ok(RECOMMENDED_ACTIONS[cat].length > 0);
  }
});

test('#1121: rules-first fixtures classify all 5 concrete categories with zero Jev API calls', async () => {
  const cases = [
    ['transient-rate-limit.txt', 'transient_infra_or_rate_limit', RECOMMENDED_ACTIONS.transient_infra_or_rate_limit],
    ['git-merge-conflict.txt', 'git_merge_conflict', RECOMMENDED_ACTIONS.git_merge_conflict],
    ['flaky-network-etimedout.txt', 'flaky_ci_or_network', RECOMMENDED_ACTIONS.flaky_ci_or_network],
    ['codex-review-loop.txt', 'codex_review_loop', RECOMMENDED_ACTIONS.codex_review_loop],
    ['real-code-test-failure.txt', 'real_code_or_test_failure', RECOMMENDED_ACTIONS.real_code_or_test_failure],
  ];

  for (const [file, expectedCategory, expectedAction] of cases) {
    const { impl, calls } = stubFetch(() => {
      throw new Error(`Jev should not be called for rule-matched fixture ${file}`);
    });
    const res = await classifyWorkerFailure({
      rawLog: fixture(file),
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      identity: IDENTITY,
      fetchImpl: impl,
    });
    assert.equal(res.category, expectedCategory, file);
    assert.equal(res.recommendedAction, expectedAction, file);
    assert.equal(res.source, 'rules', file);
    assert.equal(res.confidence, 1, file);
    assert.equal(res.jevTokens, 0, file);
    assert.ok(typeof res.rule === 'string' && res.rule.length > 0, file);
    assert.ok(typeof res.hint === 'string' && res.hint.length > 0, file);
    assert.equal(calls.length, 0, `${file} must short-circuit before calling Jev`);
  }
});

test('#1121: passing-test lines and test titles containing error keywords do not false-positive', async () => {
  const { impl, calls } = stubFetch(() => {
    throw new Error('should resolve to real_code_or_test_failure via AssertionError rule');
  });
  const res = await classifyWorkerFailure({
    rawLog: fixture('passing-titles-with-keywords.txt'),
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    identity: IDENTITY,
    fetchImpl: impl,
  });
  assert.equal(res.category, 'real_code_or_test_failure');
  assert.equal(res.source, 'rules');
  assert.equal(calls.length, 0);
});

test('#1121: additional deterministic rule signatures cover git conflict markers, OOM, ENOSPC, TS, lint, and Windows flakes', () => {
  assert.equal(
    classifyByRules('<<<<<<< HEAD\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> main')?.category,
    'git_merge_conflict',
  );
  assert.equal(classifyByRules('fatal: No space left on device (ENOSPC)')?.category, 'transient_infra_or_rate_limit');
  assert.equal(classifyByRules('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory')?.category, 'transient_infra_or_rate_limit');
  assert.equal(classifyByRules('Process terminated: Killed', { exitCode: 137 })?.category, 'transient_infra_or_rate_limit');
  assert.equal(classifyByRules("Error: EBUSY: resource busy or locked, rmdir 'C:\\tmp\\x'")?.category, 'flaky_ci_or_network');
  assert.equal(classifyByRules('src/cli.js(14,2): error TS2345: Argument of type string is not assignable')?.category, 'real_code_or_test_failure');
  assert.equal(classifyByRules('[lint] Failed with 2 errors')?.category, 'real_code_or_test_failure');
  assert.equal(classifyByRules(fixture('ambiguous-stalled-worker.txt')), null);
  assert.equal(classifyByRules(fixture('unknown-truncated-noise.txt')), null);
});

test('#1121: ambiguous logs route to jev-1.14.0 and map every concrete category cleanly', async () => {
  for (const cat of JEV_CATEGORIES) {
    const { impl, calls } = stubFetch(() => okResponse(jevBody({ choice: cat, p: 0.88, hasClearCause: 0.9, inputTokens: 512, outputTokens: 16 })));
    const res = await classifyWorkerFailure({
      rawLog: fixture('ambiguous-stalled-worker.txt'),
      exitCode: 124,
      exitStatus: 'FAILED_3',
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      identity: IDENTITY,
      fetchImpl: impl,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, JEV_URL);
    assert.equal(calls[0].init?.redirect, 'error');
    assert.equal(calls[0].body.model, JEV_MODEL);
    assert.equal(calls[0].body.state.exit_status, 'FAILED_3');
    assert.equal(calls[0].body.state.exit_code, 124);
    assert.equal(res.category, cat);
    assert.equal(res.recommendedAction, RECOMMENDED_ACTIONS[cat]);
    assert.equal(res.confidence, 0.88);
    assert.equal(res.source, 'jev');
    assert.equal(res.jevTokens, 528);
    assert.equal(res.rule, null);
    assert.equal(res.reason, null);
  }
});

test('#1121: redacts secrets, tokens, env vars, and cross-platform home paths BEFORE calling Jev', async () => {
  const dirtyLog = [
    '\uFEFF2026-12-15T11:00:00.000Z \x1b[33m[worker]\x1b[0m Session stalled while loading workspace state',
    `token=${FAKE_GH_TOKEN}`,
    `Authorization: Bearer ${FAKE_OPENAI_KEY}`,
    `TYPESAFE_API_KEY=${FAKE_TYPESAFE_KEY}`,
    `export WEBHOOK_SECRET="${FAKE_CUSTOM_SECRET}"`,
    'mac path: /Users/alice-dev/src/project/worker.mjs',
    'linux path: /home/bob-dev/work/repo/index.js',
    'wsl path: /mnt/c/Users/carol-dev/repo/file.js',
    'win backslash: C:\\Users\\dave-dev\\AppData\\Local\\Temp\\run.txt',
    'win forward: C:/Users/erin-dev/src/app.js',
    'host info: tester-user@tester-host in /home/tester-home/.config/hm',
    'Subprocess produced no further output before deadline (FAILED_3)',
  ].join('\r\n');

  const { impl, calls } = stubFetch(() => okResponse(jevBody({ choice: 'transient_infra_or_rate_limit', p: 0.82, hasClearCause: 0.85 })));
  const res = await classifyWorkerFailure({
    rawLog: dirtyLog,
    env: {
      TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY,
      CUSTOM_API_TOKEN: FAKE_CUSTOM_SECRET,
    },
    identity: IDENTITY,
    fetchImpl: impl,
  });

  assert.equal(res.source, 'jev');
  assert.equal(calls.length, 1);
  const sentPayload = JSON.stringify(calls[0].body);
  const sentTail = calls[0].body.state.log_tail;

  for (const forbidden of [
    FAKE_GH_TOKEN,
    FAKE_OPENAI_KEY,
    FAKE_TYPESAFE_KEY,
    FAKE_CUSTOM_SECRET,
    'alice-dev',
    'bob-dev',
    'carol-dev',
    'dave-dev',
    'erin-dev',
    'tester-user',
    'tester-host',
    '/home/tester-home',
  ]) {
    assert.ok(!sentPayload.includes(forbidden), `Jev request must not leak ${forbidden}`);
  }
  assert.ok(sentTail.includes('[REDACTED]'));
  assert.ok(sentTail.includes('~'));
  assert.ok(!sentTail.includes('\x1b['), 'ANSI stripped');
  assert.ok(!sentTail.includes('\r'), 'CRLF normalized');
  assert.ok(!sentTail.includes('\uFEFF'), 'BOM stripped');
  assert.ok(Buffer.byteLength(sentTail, 'utf8') <= MAX_JEV_TAIL_BYTES);
});

test('#1121: fail-open fallback returns category "unknown" on missing key, 10s timeout, HTTP/network error, malformed output, and confidence < 0.75', async () => {
  const ambiguous = fixture('ambiguous-stalled-worker.txt');

  // 1. Missing or blank TYPESAFE_API_KEY -> zero API calls
  for (const key of [undefined, '', '   ']) {
    const { impl, calls } = stubFetch(() => {
      throw new Error('must not call fetch without API key');
    });
    const res = await classifyWorkerFailure({ rawLog: ambiguous, env: { TYPESAFE_API_KEY: key }, identity: IDENTITY, fetchImpl: impl });
    assert.equal(res.category, 'unknown');
    assert.equal(res.recommendedAction, RECOMMENDED_ACTIONS.unknown);
    assert.equal(res.source, 'fallback');
    assert.equal(res.confidence, 0);
    assert.equal(res.jevTokens, 0);
    assert.equal(res.reason, 'missing_api_key');
    assert.equal(calls.length, 0);
  }

  // 2. Timeout (AbortSignal.timeout)
  const timeoutRes = await classifyWorkerFailure({
    rawLog: ambiguous,
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    identity: IDENTITY,
    timeoutMs: 30,
    fetchImpl: abortableHang,
  });
  assert.equal(timeoutRes.category, 'unknown');
  assert.equal(timeoutRes.source, 'fallback');
  assert.equal(timeoutRes.reason, 'timeout');
  assert.equal(timeoutRes.jevTokens, 0);

  // 3. Network error
  const netRes = await classifyWorkerFailure({
    rawLog: ambiguous,
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    identity: IDENTITY,
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.equal(netRes.category, 'unknown');
  assert.equal(netRes.source, 'fallback');
  assert.equal(netRes.reason, 'network_error');

  // 4. Non-200 HTTP status
  const httpRes = await classifyWorkerFailure({
    rawLog: ambiguous,
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    identity: IDENTITY,
    fetchImpl: async () => /** @type {any} */ ({ status: 503, json: async () => ({}) }),
  });
  assert.equal(httpRes.category, 'unknown');
  assert.equal(httpRes.source, 'fallback');
  assert.equal(httpRes.reason, 'http_503');

  // 5. Non-JSON response body
  const badJsonRes = await classifyWorkerFailure({
    rawLog: ambiguous,
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    identity: IDENTITY,
    fetchImpl: async () =>
      /** @type {any} */ ({
        status: 200,
        json: async () => {
          throw new SyntaxError('Unexpected token <');
        },
      }),
  });
  assert.equal(badJsonRes.category, 'unknown');
  assert.equal(badJsonRes.source, 'fallback');
  assert.equal(badJsonRes.reason, 'malformed_output');

  // 6. Malformed Jev payload shapes
  const badPayloads = [
    null,
    {},
    { answers: { failure_category: { type: 'choice', choice: 'bogus_cat', probabilities: {} }, has_clear_cause: { type: 'noul', noul: 0.9 } } },
    { answers: { failure_category: { type: 'choice', choice: 'git_merge_conflict', probabilities: {} }, has_clear_cause: { type: 'noul', noul: 0.9 } } },
    { answers: { failure_category: { type: 'choice', choice: 'git_merge_conflict', probabilities: { git_merge_conflict: 1.5 } }, has_clear_cause: { type: 'noul', noul: 0.9 } } },
    { answers: { failure_category: { type: 'choice', choice: 'git_merge_conflict', probabilities: { git_merge_conflict: 0.9 } }, has_clear_cause: { type: 'noul', noul: Number.NaN } } },
    { answers: { failure_category: { type: 'choice', choice: 'git_merge_conflict', probabilities: { git_merge_conflict: 0.9 } } } },
  ];
  for (const payload of badPayloads) {
    assert.equal(parseJevResponse(payload), null);
    const res = await classifyWorkerFailure({
      rawLog: ambiguous,
      env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
      identity: IDENTITY,
      fetchImpl: async () => /** @type {any} */ (okResponse(payload)),
    });
    assert.equal(res.category, 'unknown');
    assert.equal(res.source, 'fallback');
    assert.equal(res.reason, 'malformed_output');
  }

  // 7. Borderline confidence (<0.75) fails open to unknown, while 0.75 passes
  const lowConf = await classifyWorkerFailure({
    rawLog: ambiguous,
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    identity: IDENTITY,
    fetchImpl: async () => /** @type {any} */ (okResponse(jevBody({ choice: 'flaky_ci_or_network', p: 0.74, hasClearCause: 0.85, inputTokens: 300, outputTokens: 12 }))),
  });
  assert.equal(lowConf.category, 'unknown');
  assert.equal(lowConf.source, 'fallback');
  assert.equal(lowConf.confidence, 0.74);
  assert.equal(lowConf.jevTokens, 312);
  assert.equal(lowConf.reason, 'low_confidence');

  const exactThreshold = await classifyWorkerFailure({
    rawLog: ambiguous,
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    identity: IDENTITY,
    fetchImpl: async () => /** @type {any} */ (okResponse(jevBody({ choice: 'flaky_ci_or_network', p: 0.75, hasClearCause: 0.85, inputTokens: 300, outputTokens: 12 }))),
  });
  assert.equal(exactThreshold.category, 'flaky_ci_or_network');
  assert.equal(exactThreshold.source, 'jev');
  assert.equal(exactThreshold.confidence, 0.75);

  // 8. Companion Noul says tail has no clear cause -> unknown fallback
  const unclear = await classifyWorkerFailure({
    rawLog: fixture('unknown-truncated-noise.txt'),
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    identity: IDENTITY,
    fetchImpl: async () => /** @type {any} */ (okResponse(jevBody({ choice: 'real_code_or_test_failure', p: 0.8, hasClearCause: 0.25, inputTokens: 200, outputTokens: 10 }))),
  });
  assert.equal(unclear.category, 'unknown');
  assert.equal(unclear.source, 'fallback');
  assert.equal(unclear.reason, 'insufficient_evidence');
  assert.equal(unclear.jevTokens, 210);

  // 9. Empty log fails open with zero API calls
  const { impl: noCall, calls: emptyCalls } = stubFetch(() => {
    throw new Error('must not call Jev on empty log');
  });
  const emptyRes = await classifyWorkerFailure({ rawLog: '   \n\t\r\n', env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY }, fetchImpl: noCall });
  assert.equal(emptyRes.category, 'unknown');
  assert.equal(emptyRes.source, 'fallback');
  assert.equal(emptyRes.reason, 'empty_log');
  assert.equal(emptyCalls.length, 0);
});

test('#1121: bounded tail reading handles large files, UTF-8 multi-byte boundaries, stdin streams, symlinks, and <= 4 KiB Jev cap', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1121-tail-'));
  t.after(() => rmTemp(dir));

  // Large file (> 16 KiB) with rate-limit prefix that should be dropped and ambiguous tail kept.
  const bigPath = path.join(dir, 'huge.txt');
  const prefix = 'HTTP 429 Too Many Requests early line\n' + 'a'.repeat(12_000) + '\n';
  const tail = 'final ambiguous stall line without rule trigger\n';
  fs.writeFileSync(bigPath, prefix + tail, 'utf8');

  const read = readTailBytesFromFile(bigPath, 256);
  assert.equal(read.ok, true);
  if (read.ok) {
    assert.equal(read.truncated, true);
    assert.ok(Buffer.byteLength(read.text, 'utf8') <= 256);
    assert.ok(read.text.includes('final ambiguous stall line'));
    assert.ok(!read.text.includes('HTTP 429'));
  }

  // Multi-byte UTF-8 boundary: 4-byte emoji repeated; slicing must not emit U+FFFD.
  const utf8Buf = Buffer.from('prefix-' + '🔥'.repeat(200) + '-tail', 'utf8');
  const sliced = readTailBytesFromBuffer(utf8Buf, 100);
  assert.equal(sliced.truncated, true);
  assert.ok(!sliced.text.includes('\uFFFD'), 'no broken UTF-8 codepoint');
  assert.ok(sliced.text.endsWith('-tail'));

  // capUtf8Tail enforces <= 4096 bytes for Jev even if --tail-bytes was larger.
  const bigAmbiguous = 'x'.repeat(9000) + '\nstalled without explicit error\n';
  const req = buildJevRequest({ tail: bigAmbiguous });
  assert.ok(Buffer.byteLength(String(req.state.log_tail), 'utf8') <= MAX_JEV_TAIL_BYTES);
  assert.ok(String(req.state.log_tail).endsWith('stalled without explicit error\n'));
  assert.ok(Buffer.byteLength(capUtf8Tail('é'.repeat(3000), 4096), 'utf8') <= 4096);

  // Rolling stdin stream reader keeps bounded tail only.
  const chunks = Array.from({ length: 40 }, (_, i) => `chunk-${i}-${'z'.repeat(200)}\n`);
  const streamRead = await readTailFromStream(Readable.from(chunks), 512);
  assert.equal(streamRead.truncated, true);
  assert.ok(Buffer.byteLength(streamRead.text, 'utf8') <= 512);
  assert.ok(streamRead.text.includes('chunk-39-'));
  assert.ok(!streamRead.text.includes('chunk-0-'));

  // Missing file returns ok: false
  const missing = readTailBytesFromFile(path.join(dir, 'does-not-exist.txt'), 4096);
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.reason, 'missing_log');

  // Symlink rejected (on POSIX and where symlink creation is permitted)
  const linkPath = path.join(dir, 'link.txt');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(bigPath, linkPath);
    symlinkCreated = true;
  } catch {
    // Windows without developer mode may deny symlink creation; skip symlink assertion there.
  }
  if (symlinkCreated) {
    const symRead = readTailBytesFromFile(linkPath, 4096);
    assert.equal(symRead.ok, false);
    if (!symRead.ok) assert.equal(symRead.reason, 'symlink_rejected');
  }
});

test('#1121: CLI parses --tail-bytes, --json, --shadow, --out (0600 atomic), stdin, and rejects invalid arguments with exit 2', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1121-cli-'));
  t.after(() => rmTemp(dir));

  const outFile = path.join(dir, 'classification.json');
  let out = '';
  let err = '';

  const code = await main(
    [path.join(FIXTURES, 'git-merge-conflict.txt'), '--tail-bytes', '4096', '--json', '--shadow', '--out', outFile],
    {
      env: {},
      identity: IDENTITY,
      stdout: (s) => {
        out += s;
      },
      stderr: (s) => {
        err += s;
      },
    },
  );
  assert.equal(code, 0);
  assert.equal(err, '');
  const parsed = JSON.parse(out);
  assert.equal(parsed.category, 'git_merge_conflict');
  assert.equal(parsed.recommendedAction, RECOMMENDED_ACTIONS.git_merge_conflict);
  assert.equal(parsed.confidence, 1);
  assert.equal(parsed.source, 'rules');
  assert.equal(parsed.jevTokens, 0);
  assert.equal(parsed.shadow, true);

  const written = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.deepEqual(written, parsed);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(outFile).mode & 0o777, 0o600, '--out must be written with mode 0600');
  }

  // Human-readable output with --shadow
  let humanOut = '';
  const humanCode = await main([path.join(FIXTURES, 'codex-review-loop.txt'), '--shadow'], {
    env: {},
    identity: IDENTITY,
    stdout: (s) => {
      humanOut += s;
    },
    stderr: () => {},
  });
  assert.equal(humanCode, 0);
  assert.match(humanOut, /category=codex_review_loop/);
  assert.match(humanOut, /\[shadow\]/);

  // Stdin mode with Jev
  let stdinOut = '';
  const { impl } = stubFetch(() => okResponse(jevBody({ choice: 'real_code_or_test_failure', p: 0.9, hasClearCause: 0.9 })));
  const stdinCode = await main(['--log', '-', '--json', '--status', 'FAILED_3', '--exit-code', '124'], {
    env: { TYPESAFE_API_KEY: FAKE_TYPESAFE_KEY },
    stdin: Readable.from([fixture('ambiguous-stalled-worker.txt')]),
    fetchImpl: impl,
    identity: IDENTITY,
    stdout: (s) => {
      stdinOut += s;
    },
    stderr: () => {},
  });
  assert.equal(stdinCode, 0);
  const stdinParsed = JSON.parse(stdinOut);
  assert.equal(stdinParsed.category, 'real_code_or_test_failure');
  assert.equal(stdinParsed.source, 'jev');

  // Unreadable/missing log fails open with exit 0
  let missingOut = '';
  let missingErr = '';
  const missingCode = await main([path.join(dir, 'nope.txt'), '--json', '--shadow'], {
    env: {},
    stdout: (s) => {
      missingOut += s;
    },
    stderr: (s) => {
      missingErr += s;
    },
  });
  assert.equal(missingCode, 0);
  assert.equal(JSON.parse(missingOut).category, 'unknown');
  assert.equal(JSON.parse(missingOut).source, 'fallback');
  assert.match(missingErr, /missing_log/);

  // Help exits 0
  let helpOut = '';
  assert.equal(
    await main(['--help'], {
      stdout: (s) => {
        helpOut += s;
      },
      stderr: () => {},
    }),
    0,
  );
  assert.match(helpOut, /Usage: node scripts\/classify-worker-failure-jev\.mjs/);

  // Invalid args exit 2
  for (const badArgv of [
    ['--tail-bytes', '0'],
    ['--tail-bytes', '999999'],
    ['--tail-bytes', 'abc'],
    ['--min-confidence', '1.5'],
    ['--timeout-ms', '0'],
    ['--exit-code', 'nope'],
    ['a.txt', 'b.txt'],
    ['--log', ''],
    ['--out', ''],
    ['--log', 'a.txt', 'b.txt'],
    ['--unknown-flag'],
  ]) {
    assert.throws(() => parseCliArgs(badArgv));
    let badErr = '';
    const badCode = await main(badArgv, {
      stdout: () => {},
      stderr: (s) => {
        badErr += s;
      },
    });
    assert.equal(badCode, 2, badArgv.join(' '));
    assert.match(badErr, /Usage:/);
  }
});

test('#1121: direct CLI subprocess execution works on file and stdin without network or shell', () => {
  const script = path.join(ROOT, 'scripts', 'classify-worker-failure-jev.mjs');
  const fileRun = spawnSync(
    process.execPath,
    [script, path.join(FIXTURES, 'transient-rate-limit.txt'), '--tail-bytes', '4096', '--json', '--shadow'],
    {
      shell: false,
      encoding: 'utf8',
      env: { PATH: process.env.PATH || '' },
      timeout: 10_000,
    },
  );
  assert.equal(fileRun.status, 0, fileRun.stderr);
  const res = JSON.parse(fileRun.stdout);
  assert.equal(res.category, 'transient_infra_or_rate_limit');
  assert.equal(res.recommendedAction, 'backoff_requeue');
  assert.equal(res.source, 'rules');
  assert.equal(res.jevTokens, 0);
  assert.equal(res.shadow, true);

  // Ambiguous log without TYPESAFE_API_KEY via stdin fails open to unknown
  const stdinRun = spawnSync(process.execPath, [script, '--json', '--shadow'], {
    shell: false,
    encoding: 'utf8',
    input: fixture('ambiguous-stalled-worker.txt'),
    env: { PATH: process.env.PATH || '' },
    timeout: 10_000,
  });
  assert.equal(stdinRun.status, 0, stdinRun.stderr);
  const fallback = JSON.parse(stdinRun.stdout);
  assert.equal(fallback.category, 'unknown');
  assert.equal(fallback.recommendedAction, 'default_retry_or_escalate');
  assert.equal(fallback.source, 'fallback');
  assert.equal(fallback.reason, 'missing_api_key');
  assert.equal(fallback.jevTokens, 0);
});

test('#1121: helper units normalizeTail, redactTail, and askJev handle edge inputs cleanly', async () => {
  assert.equal(normalizeTail('\uFEFF2026-12-15T00:00:00Z \x1b[31merr\x1b[0m\r\nok'), 'err\nok');
  assert.equal(redactTail('', IDENTITY), '');
  const noFetch = await askJev({ model: JEV_MODEL }, { apiKey: FAKE_TYPESAFE_KEY, fetchImpl: /** @type {any} */ (null) });
  assert.deepEqual(noFetch, { status: 'error', reason: 'no_fetch' });

  // Informational rate-limit header followed by AssertionError must not false-positive as rate limit.
  const rateHeaderPlusAssertion = await classifyWorkerFailure({
    rawLog: 'Rate limit remaining: 4999\nAssertionError [ERR_ASSERTION]: expected true',
    env: {},
    identity: IDENTITY,
  });
  assert.equal(rateHeaderPlusAssertion.category, 'real_code_or_test_failure');
  assert.equal(rateHeaderPlusAssertion.source, 'rules');

  // Uint8Array chunks on stream preserve raw bytes (not comma-separated decimals).
  const u8Stream = Readable.from([new TextEncoder().encode('connect ETIMEDOUT 10.0.0.1:443\n')]);
  const u8Read = await readTailFromStream(u8Stream, 256);
  assert.equal(u8Read.text, 'connect ETIMEDOUT 10.0.0.1:443\n');
  assert.equal(u8Read.totalBytes, Buffer.byteLength('connect ETIMEDOUT 10.0.0.1:443\n', 'utf8'));

  // Long (> 32 KiB) single-line log preserves leading diagnostic for rule evaluation.
  const longSingleLine = `AssertionError: mismatch ${'x'.repeat(40_000)}`;
  const longRes = await classifyWorkerFailure({ rawLog: longSingleLine, tailBytes: 65_536, env: {}, identity: IDENTITY });
  assert.equal(longRes.category, 'real_code_or_test_failure');
  assert.equal(longRes.source, 'rules');

  // Non-primitive usage token object ({ toString: null }) never throws and stays fail-open.
  const weirdUsage = jevBody({ choice: 'git_merge_conflict', p: 0.9, hasClearCause: 0.9 });
  weirdUsage.usage = /** @type {any} */ ({ input_tokens: { toString: null }, output_tokens: { valueOf: null } });
  const parsedWeird = parseJevResponse(weirdUsage);
  assert.ok(parsedWeird);
  assert.equal(parsedWeird.totalTokens, 0);

  // Non-200 HTTP response cancels unused response body without throwing.
  let cancelled = false;
  const errRes = await askJev(
    { model: JEV_MODEL },
    {
      apiKey: FAKE_TYPESAFE_KEY,
      fetchImpl: async () =>
        /** @type {any} */ ({
          status: 502,
          body: {
            cancel: async () => {
              cancelled = true;
            },
          },
        }),
    },
  );
  assert.deepEqual(errRes, { status: 'error', reason: 'http_502' });
  assert.equal(cancelled, true);

  // Streaming response body parses valid JSON and fails open when response exceeds byte cap.
  const streamedOk = await askJev(
    { model: JEV_MODEL },
    {
      apiKey: FAKE_TYPESAFE_KEY,
      fetchImpl: async () =>
        /** @type {any} */ ({
          status: 200,
          body: Readable.from([new TextEncoder().encode(JSON.stringify(jevBody({ choice: 'codex_review_loop', p: 0.9, hasClearCause: 0.9 })))]),
        }),
    },
  );
  assert.equal(streamedOk.status, 'ok');
  if (streamedOk.status === 'ok') assert.equal(streamedOk.answer.choice, 'codex_review_loop');

  let oversizeCancelled = false;
  const oversized = await askJev(
    { model: JEV_MODEL },
    {
      apiKey: FAKE_TYPESAFE_KEY,
      fetchImpl: async () =>
        /** @type {any} */ ({
          status: 200,
          body: {
            async *[Symbol.asyncIterator]() {
              yield Buffer.alloc(70 * 1024, 0x78);
            },
            cancel: async () => {
              oversizeCancelled = true;
            },
          },
        }),
    },
  );
  assert.deepEqual(oversized, { status: 'error', reason: 'malformed_output' });
  assert.equal(oversizeCancelled, true);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  AUDIT_TYPE_BOUNDED,
  AUDIT_TYPE_DISCOVERY,
  DEFAULT_JEV_ENDPOINT,
  DEFAULT_JEV_MODEL,
  DEFAULT_NOUL_THRESHOLD,
  DEFAULT_TIMEOUT_MS,
  JEV_VERIFICATION_PROMPT,
  TYPESAFE_API_KEY_ENV,
  buildJevRequestPayload,
  checkCitationExists,
  formatHelp,
  formatTextReport,
  normalizeClaimsInput,
  normalizeForExcerptMatch,
  parseCitation,
  parseCliArgs,
  redactSecrets,
  runCli,
  validateEndpointUrl,
  verifyEvidenceClaims,
} from '../scripts/verify-evidence-jev.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(new URL('../scripts/verify-evidence-jev.mjs', import.meta.url));
const TEST_STUB_CRED = 'unit-test-stub';

/**
 * Create a temporary workspace fixture directory with sample files.
 */
function createFixtureWorkspace() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-jev-859-'));
  fs.mkdirSync(path.join(tmpDir, 'src', 'sub'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, 'src', 'guard.js'),
    [
      'export function isSafe(input) {',
      '  if (!input) return false;',
      '  return input.length <= 64;',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpDir, 'src', 'sub', 'crlf.txt'),
    'line one\r\nline two\r\nline three',
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpDir, 'src', 'sub', 'cr-only.txt'),
    'alpha\rbeta\rgamma',
    'utf8'
  );
  fs.writeFileSync(
    path.join(tmpDir, 'src', 'auth.js'),
    '// TODO: we do NOT verify the JWT signature yet\nexport function parseToken(tok) { return tok; }\n',
    'utf8'
  );
  fs.writeFileSync(path.join(tmpDir, 'src', 'empty.txt'), '', 'utf8');
  return tmpDir;
}

/**
 * Build a minimal fetch Response stub.
 */
function makeJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

test('#859 defaults and prompt constants match specification', () => {
  assert.equal(DEFAULT_JEV_ENDPOINT, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(DEFAULT_JEV_MODEL, 'jev-1.14.0');
  assert.equal(DEFAULT_NOUL_THRESHOLD, 0.8);
  assert.equal(DEFAULT_TIMEOUT_MS, 15_000);
  assert.equal(TYPESAFE_API_KEY_ENV, 'TYPESAFE_API_KEY');
  assert.ok(JEV_VERIFICATION_PROMPT.criteria.true.length > 0);
  assert.ok(JEV_VERIFICATION_PROMPT.criteria.false.length > 0);
});

test('#859 parseCitation handles file paths, line suffixes, and rejects malformed inputs', () => {
  assert.deepEqual(parseCitation('src/guard.js'), {
    ok: true,
    raw: 'src/guard.js',
    filePath: 'src/guard.js',
    lines: null,
    reason: null,
    detail: null,
  });
  assert.deepEqual(parseCitation('src/guard.js:2').lines, { start: 2, end: 2 });
  assert.deepEqual(parseCitation('src/guard.js:1-4').lines, { start: 1, end: 4 });
  assert.deepEqual(parseCitation('src/guard.js:1:3-4:2').lines, { start: 1, end: 4 });
  assert.deepEqual(parseCitation('src/guard.js#L2').lines, { start: 2, end: 2 });
  assert.deepEqual(parseCitation('src/guard.js#L1-L4').lines, { start: 1, end: 4 });
  assert.deepEqual(parseCitation('src/guard.js#L1-4').lines, { start: 1, end: 4 });

  const winAbs = parseCitation('C:\\repo\\src\\guard.js:2-3');
  assert.equal(winAbs.ok, true);
  assert.equal(winAbs.filePath, 'C:\\repo\\src\\guard.js');
  assert.deepEqual(winAbs.lines, { start: 2, end: 3 });

  const winAbsNoLines = parseCitation('C:\\repo\\src\\guard.js');
  assert.equal(winAbsNoLines.ok, true);
  assert.equal(winAbsNoLines.filePath, 'C:\\repo\\src\\guard.js');
  assert.equal(winAbsNoLines.lines, null);

  assert.equal(parseCitation('').reason, 'missing_citation');
  assert.equal(parseCitation('   ').reason, 'missing_citation');
  assert.equal(parseCitation(null).reason, 'missing_citation');
  assert.equal(parseCitation('src/guard.js:0').reason, 'invalid_citation');
  assert.equal(parseCitation('src/guard.js:4-2').reason, 'invalid_citation');
  assert.equal(parseCitation('src/guard.js#L0').reason, 'invalid_citation');
  assert.equal(parseCitation('src/guard.js#L4-L2').reason, 'invalid_citation');
  assert.equal(parseCitation('src/guard.js#section').reason, 'invalid_citation');
  assert.equal(parseCitation(':10-20').reason, 'invalid_citation');
  assert.equal(parseCitation('file:///etc/passwd').reason, 'invalid_citation');
  assert.equal(parseCitation('https://example.com/a.js').reason, 'invalid_citation');
  assert.equal(parseCitation('\\\\server\\share\\file.js').reason, 'invalid_citation');
  assert.equal(parseCitation('src/guard.js\0evil').reason, 'invalid_citation');
});

test('#859 checkCitationExists enforces file existence, line ranges, CRLF, Windows separators, and symlink containment', () => {
  const tmpDir = createFixtureWorkspace();
  const outsideFile = path.join(os.tmpdir(), `hm-jev-outside-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(outsideFile, 'outside secret\n', 'utf8');

  try {
    // Valid LF file and line range (4 lines because trailing newline does not add an extra line)
    const ok = checkCitationExists('src/guard.js:1-4', { rootDir: tmpDir });
    assert.equal(ok.exists, true);
    assert.equal(ok.resolvedPath, 'src/guard.js');
    assert.equal(ok.lineCount, 4);

    // Out-of-range line on 4-line file
    const oob = checkCitationExists('src/guard.js:1-5', { rootDir: tmpDir });
    assert.equal(oob.exists, false);
    assert.equal(oob.reason, 'citation_line_out_of_range');
    assert.equal(oob.lineCount, 4);

    // CRLF file with Windows-style relative backslash separator
    const crlf = checkCitationExists('src\\sub\\crlf.txt:1-3', { rootDir: tmpDir });
    assert.equal(crlf.exists, true);
    assert.equal(crlf.resolvedPath, 'src/sub/crlf.txt');
    assert.equal(crlf.lineCount, 3);
    assert.equal(crlf.citedText, 'line one\nline two\nline three');

    // Classic CR-only line endings are counted accurately
    const crOnly = checkCitationExists('src/sub/cr-only.txt:2-3', { rootDir: tmpDir });
    assert.equal(crOnly.exists, true);
    assert.equal(crOnly.lineCount, 3);
    assert.equal(crOnly.citedText, 'beta\ngamma');

    // Empty file: file-only citation succeeds, line 1 is out of range
    assert.equal(checkCitationExists('src/empty.txt', { rootDir: tmpDir }).exists, true);
    const emptyLine = checkCitationExists('src/empty.txt:1', { rootDir: tmpDir });
    assert.equal(emptyLine.exists, false);
    assert.equal(emptyLine.reason, 'citation_line_out_of_range');
    assert.equal(emptyLine.lineCount, 0);

    // Missing file
    const missing = checkCitationExists('src/nonexistent.js:1-2', { rootDir: tmpDir });
    assert.equal(missing.exists, false);
    assert.equal(missing.reason, 'citation_not_found');

    // Directory is not a file
    const dirCheck = checkCitationExists('src', { rootDir: tmpDir });
    assert.equal(dirCheck.exists, false);
    assert.equal(dirCheck.reason, 'citation_not_a_file');

    // Root directory itself is not a file
    const rootCheck = checkCitationExists('.', { rootDir: tmpDir });
    assert.equal(rootCheck.exists, false);
    assert.equal(rootCheck.reason, 'citation_not_a_file');

    // Traversal escape
    const escape = checkCitationExists('../outside.txt', { rootDir: tmpDir });
    assert.equal(escape.exists, false);
    assert.equal(escape.reason, 'citation_outside_root');

    // Windows drive-rooted path rejected on POSIX
    if (process.platform !== 'win32') {
      const winDrive = checkCitationExists('C:\\Windows\\System32\\drivers\\etc\\hosts', { rootDir: tmpDir });
      assert.equal(winDrive.exists, false);
      assert.equal(winDrive.reason, 'citation_outside_root');
    }

    // Symlink escaping workspace root must be rejected
    const escapeLink = path.join(tmpDir, 'src', 'escape-link.txt');
    const brokenLink = path.join(tmpDir, 'src', 'broken-link.txt');
    let symlinkSupported = true;
    try {
      fs.symlinkSync(outsideFile, escapeLink);
      fs.symlinkSync(path.join(tmpDir, 'src', 'does-not-exist.txt'), brokenLink);
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        symlinkSupported = false;
      } else {
        throw err;
      }
    }
    if (symlinkSupported) {
      const symEscape = checkCitationExists('src/escape-link.txt', { rootDir: tmpDir });
      assert.equal(symEscape.exists, false);
      assert.equal(symEscape.reason, 'citation_outside_root');

      const symBroken = checkCitationExists('src/broken-link.txt', { rootDir: tmpDir });
      assert.equal(symBroken.exists, false);
      assert.equal(symBroken.reason, 'citation_not_found');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideFile, { force: true });
  }
});

test('#859 checkCitationExists handles simulated win32 containment and case-insensitive paths', () => {
  const fakeFs = /** @type {any} */ ({
    realpathSync(p) {
      if (p.toLowerCase() === 'c:\\repo') return 'C:\\Repo';
      if (p.toLowerCase() === 'c:\\repo\\src\\guard.js') return 'C:\\Repo\\src\\guard.js';
      const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      throw err;
    },
    openSync() {
      return 7;
    },
    fstatSync() {
      return { isFile: () => true, size: 0 };
    },
    readSync() {
      return 0;
    },
    closeSync() {},
  });

  const ok = checkCitationExists('src\\guard.js', {
    rootDir: 'c:\\repo',
    platform: 'win32',
    fsOps: fakeFs,
  });
  assert.equal(ok.exists, true);
  assert.equal(ok.resolvedPath, 'src/guard.js');

  const outside = checkCitationExists('D:\\other\\secret.js', {
    rootDir: 'c:\\repo',
    platform: 'win32',
    fsOps: fakeFs,
  });
  assert.equal(outside.exists, false);
  assert.equal(outside.reason, 'citation_outside_root');
});

test('#859 verifyEvidenceClaims batches eligible claims in one Jev call, verifies supported claims, escalates unsupported and missing citations', async () => {
  const tmpDir = createFixtureWorkspace();
  const requests = [];

  const stubFetch = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    return makeJsonResponse({
      model: 'jev-1.14.0',
      answers: {
        claim_0: { type: 'noul', noul: 0.96 },
        claim_1: { type: 'noul', noul: 0.8 },
        claim_2: { type: 'noul', noul: 0.41 },
      },
      usage: { input_tokens: 412, output_tokens: 18 },
    });
  };

  try {
    const claims = [
      {
        id: 'supported_claim',
        claim: 'isSafe rejects empty inputs and enforces a 64-character length cap.',
        citation: 'src/guard.js:1-4',
        excerpt: 'export function isSafe(input) {\n  if (!input) return false;\n  return input.length <= 64;\n}',
      },
      {
        id: 'exact_threshold_claim',
        claim: 'crlf.txt contains three lines.',
        citation: 'src/sub/crlf.txt:1-3',
        excerpt: 'line one\nline two\nline three',
      },
      {
        id: 'unsupported_claim',
        claim: 'isSafe hashes the input using SHA-256.',
        citation: 'src/guard.js:1-4',
        excerpt: 'export function isSafe(input) {\n  if (!input) return false;\n  return input.length <= 64;\n}',
      },
      {
        id: 'missing_citation_claim',
        claim: 'deleted-module.js validates signatures.',
        citation: 'src/deleted-module.js:1-10',
        excerpt: 'export function verifySig() {}',
      },
    ];

    const report = await verifyEvidenceClaims(claims, {
      rootDir: tmpDir,
      apiKey: TEST_STUB_CRED,
      fetchImpl: stubFetch,
    });

    // Exactly ONE batched POST call to TypeSafe System One
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, DEFAULT_JEV_ENDPOINT);
    assert.equal(requests[0].init.method, 'POST');
    assert.equal(requests[0].init.headers.Authorization, `Bearer ${TEST_STUB_CRED}`);
    assert.equal(requests[0].body.model, 'jev-1.14.0');

    // Missing citation was excluded deterministically before hitting Jev
    assert.deepEqual(Object.keys(requests[0].body.questions), ['claim_0', 'claim_1', 'claim_2']);
    assert.equal(requests[0].body.questions.claim_0.type, 'noul');
    assert.equal(requests[0].body.questions.claim_0.instructions.resolved_path, 'src/guard.js');

    // Top-level report & guardrails
    assert.equal(report.apiCalled, true);
    assert.equal(report.degraded, false);
    assert.equal(report.model, 'jev-1.14.0');
    assert.equal(report.suppressIndependentDiscovery, false);
    assert.equal(report.canSkipSecondVerificationPass, false);
    assert.deepEqual(report.usage, { input_tokens: 412, output_tokens: 18 });
    assert.deepEqual(report.summary, {
      total: 4,
      supported: 2,
      escalated: 2,
      deterministicFailures: 1,
      jevEvaluated: 3,
      jevSupported: 2,
      jevEscalated: 1,
    });

    // Per-claim calibrated probabilities and statuses
    assert.equal(report.results[0].status, 'supported');
    assert.equal(report.results[0].excerptMatchesFile, true);
    assert.equal(report.results[0].noul, 0.96);
    assert.equal(report.results[1].status, 'supported');
    assert.equal(report.results[1].excerptMatchesFile, true);
    assert.equal(report.results[1].noul, 0.8);
    assert.equal(report.results[2].status, 'escalate');
    assert.equal(report.results[2].noul, 0.41);
    assert.equal(report.results[2].reason, 'below_threshold');
    assert.equal(report.results[3].status, 'escalate');
    assert.equal(report.results[3].noul, null);
    assert.equal(report.results[3].citationExists, false);
    assert.equal(report.results[3].reason, 'citation_not_found');

    // Explicit escalate list
    assert.deepEqual(
      report.escalate.map((e) => ({ id: e.id, reason: e.reason, noul: e.noul })),
      [
        { id: 'unsupported_claim', reason: 'below_threshold', noul: 0.41 },
        { id: 'missing_citation_claim', reason: 'citation_not_found', noul: null },
      ]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 all-supported bounded batch allows skipping 2nd verification pass while keeping suppressIndependentDiscovery=false', async () => {
  const tmpDir = createFixtureWorkspace();
  try {
    const report = await verifyEvidenceClaims(
      [
        {
          id: 'c1',
          claim: 'isSafe checks length <= 64.',
          citation: 'src/guard.js:3',
          excerpt: 'return input.length <= 64;',
        },
      ],
      {
        rootDir: tmpDir,
        apiKey: TEST_STUB_CRED,
        fetchImpl: async () =>
          makeJsonResponse({
            model: 'jev-1.14.0',
            answers: { claim_0: { type: 'noul', noul: 0.92 } },
            usage: { input_tokens: 95, output_tokens: 4 },
          }),
      }
    );
    assert.equal(report.canSkipSecondVerificationPass, true);
    assert.equal(report.suppressIndependentDiscovery, false);
    assert.equal(report.escalate.length, 0);
    assert.equal(report.results[0].noul, 0.92);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 skips Jev API call ($0) when every claim fails deterministic validation', async () => {
  const tmpDir = createFixtureWorkspace();
  let fetchCalled = false;
  try {
    const report = await verifyEvidenceClaims(
      [
        { claim: 'missing file', citation: 'src/ghost.js:1', excerpt: 'foo' },
        { claim: '', citation: 'src/guard.js:1', excerpt: 'foo' },
        { claim: 'empty excerpt', citation: 'src/guard.js:1', excerpt: '   ' },
      ],
      {
        rootDir: tmpDir,
        apiKey: TEST_STUB_CRED,
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error('fetch must not be called');
        },
      }
    );
    assert.equal(fetchCalled, false);
    assert.equal(report.apiCalled, false);
    assert.equal(report.degraded, false);
    assert.equal(report.canSkipSecondVerificationPass, false);
    assert.deepEqual(
      report.escalate.map((e) => e.reason),
      ['citation_not_found', 'invalid_claim', 'missing_excerpt']
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 fail-open to escalate when TYPESAFE_API_KEY is missing, while still catching missing citations deterministically', async () => {
  const tmpDir = createFixtureWorkspace();
  let fetchCalled = false;
  try {
    const report = await verifyEvidenceClaims(
      [
        { claim: 'valid citation', citation: 'src/guard.js:1-4', excerpt: 'return input.length <= 64;' },
        { claim: 'missing citation', citation: 'src/absent.js:1', excerpt: 'missing' },
      ],
      {
        rootDir: tmpDir,
        env: {},
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error('should not call fetch without key');
        },
      }
    );
    assert.equal(fetchCalled, false);
    assert.equal(report.apiCalled, false);
    assert.equal(report.degraded, true);
    assert.equal(report.degradedReason, 'missing_api_key');
    assert.equal(report.canSkipSecondVerificationPass, false);
    assert.deepEqual(
      report.escalate.map((e) => e.reason),
      ['missing_api_key', 'citation_not_found']
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 fail-open to escalate on request timeout (including fetch ignoring AbortSignal and stalled response body)', async () => {
  const tmpDir = createFixtureWorkspace();
  try {
    // 1. Fetch honors AbortSignal
    let signalAborted = false;
    const report1 = await verifyEvidenceClaims(
      [{ claim: 'c', citation: 'src/guard.js:1', excerpt: 'export function isSafe(input) {' }],
      {
        rootDir: tmpDir,
        apiKey: TEST_STUB_CRED,
        timeoutMs: 25,
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              signalAborted = true;
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
          }),
      }
    );
    assert.equal(signalAborted, true);
    assert.equal(report1.degraded, true);
    assert.equal(report1.degradedReason, 'api_timeout');
    assert.equal(report1.escalate.length, 1);
    assert.equal(report1.escalate[0].reason, 'api_timeout');

    // 2. Fetch ignores AbortSignal and hangs forever
    const report2 = await verifyEvidenceClaims(
      [{ claim: 'c', citation: 'src/guard.js:1', excerpt: 'export function isSafe(input) {' }],
      {
        rootDir: tmpDir,
        apiKey: TEST_STUB_CRED,
        timeoutMs: 25,
        fetchImpl: () => new Promise(() => {}),
      }
    );
    assert.equal(report2.degraded, true);
    assert.equal(report2.degradedReason, 'api_timeout');
    assert.equal(report2.escalate[0].reason, 'api_timeout');

    // 3. Headers resolve quickly, but response.json() hangs past timeoutMs
    const report3 = await verifyEvidenceClaims(
      [{ claim: 'c', citation: 'src/guard.js:1', excerpt: 'export function isSafe(input) {' }],
      {
        rootDir: tmpDir,
        apiKey: TEST_STUB_CRED,
        timeoutMs: 25,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: () => new Promise(() => {}),
          text: () => new Promise(() => {}),
        }),
      }
    );
    assert.equal(report3.degraded, true);
    assert.equal(report3.degradedReason, 'api_timeout');
    assert.equal(report3.escalate[0].reason, 'api_timeout');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 fabricated excerpt or wrong line range for an existing file is caught deterministically ($0) before calling Jev', async () => {
  const tmpDir = createFixtureWorkspace();
  let fetchCalled = false;
  try {
    const report = await verifyEvidenceClaims(
      [
        {
          id: 'fabricated_excerpt',
          claim: 'isSafe hashes the input with SHA-256.',
          citation: 'src/guard.js:1-4',
          excerpt: 'return crypto.createHash("sha256").update(input).digest("hex");',
        },
        {
          id: 'wrong_line_range',
          claim: 'isSafe enforces 64 char cap on lines 1-2.',
          citation: 'src/guard.js:1-2',
          excerpt: 'return input.length <= 64;',
        },
      ],
      {
        rootDir: tmpDir,
        apiKey: TEST_STUB_CRED,
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error('fetch must not be called for fabricated excerpts');
        },
      }
    );

    assert.equal(fetchCalled, false);
    assert.equal(report.apiCalled, false);
    assert.equal(report.canSkipSecondVerificationPass, false);
    assert.equal(report.summary.deterministicFailures, 2);
    assert.deepEqual(
      report.results.map((r) => ({
        id: r.id,
        citationExists: r.citationExists,
        excerptMatchesFile: r.excerptMatchesFile,
        reason: r.reason,
      })),
      [
        { id: 'fabricated_excerpt', citationExists: true, excerptMatchesFile: false, reason: 'excerpt_mismatch' },
        { id: 'wrong_line_range', citationExists: true, excerptMatchesFile: false, reason: 'excerpt_mismatch' },
      ]
    );
    assert.equal(normalizeForExcerptMatch('  \u201chello\u201d\r\n  world  '), '"hello" world');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 refuses sensitive files (.env, .git/config, *.pem), trivial excerpts, and grounds large file-only citations in O(N) enclosing lines', async () => {
  const tmpDir = createFixtureWorkspace();
  fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, '.env'), 'SECRET_TOKEN=topsecret\n', 'utf8');
  fs.writeFileSync(path.join(tmpDir, '.env.example'), 'PORT=8080\n', 'utf8');
  fs.writeFileSync(path.join(tmpDir, '.git', 'config'), '[remote "origin"]\nurl = https://example.invalid/repo.git\n', 'utf8');
  fs.writeFileSync(path.join(tmpDir, 'server.pem'), '-----BEGIN PRIVATE KEY-----\n', 'utf8');
  const fillerLines = Array.from({ length: 600 }, (_, i) => `// padding comment line ${i} ${'x'.repeat(30)}`);
  fillerLines.push('export const TARGET_LIMIT = 42;');
  fillerLines.push('// trailing line');
  fs.writeFileSync(path.join(tmpDir, 'src', 'large.js'), `${fillerLines.join('\n')}\n`, 'utf8');

  const sentBodies = [];
  try {
    const report = await verifyEvidenceClaims(
      [
        { id: 'env_secret', claim: 'env has token', citation: '.env', excerpt: 'SECRET_TOKEN=topsecret' },
        { id: 'git_cfg', claim: 'git config', citation: '.git/config:1-2', excerpt: '[remote "origin"]' },
        { id: 'pem_key', claim: 'pem key', citation: 'server.pem:1', excerpt: 'BEGIN PRIVATE KEY' },
        { id: 'tiny_excerpt', claim: 'trivial match', citation: 'src/guard.js', excerpt: '=' },
        { id: 'env_example', claim: 'default port is 8080', citation: '.env.example', excerpt: 'PORT=8080' },
        { id: 'large_file_only', claim: 'TARGET_LIMIT is 42', citation: 'src/large.js', excerpt: 'TARGET_LIMIT = 42' },
      ],
      {
        rootDir: tmpDir,
        apiKey: TEST_STUB_CRED,
        fetchImpl: async (_url, init) => {
          sentBodies.push(JSON.parse(init.body));
          return makeJsonResponse({
            model: 'jev-1.14.0',
            answers: {
              claim_4: { type: 'noul', noul: 0.95 },
              claim_5: { type: 'noul', noul: 0.94 },
            },
            usage: { input_tokens: 110, output_tokens: 8 },
          });
        },
      }
    );

    assert.equal(sentBodies.length, 1);
    assert.deepEqual(Object.keys(sentBodies[0].questions), ['claim_4', 'claim_5']);
    assert.equal(sentBodies[0].questions.claim_4.instructions.excerpt, 'PORT=8080');
    assert.equal(sentBodies[0].questions.claim_5.instructions.excerpt, 'export const TARGET_LIMIT = 42;');
    assert.deepEqual(
      report.escalate.map((e) => ({ id: e.id, reason: e.reason })),
      [
        { id: 'env_secret', reason: 'citation_sensitive_path' },
        { id: 'git_cfg', reason: 'citation_sensitive_path' },
        { id: 'pem_key', reason: 'citation_sensitive_path' },
        { id: 'tiny_excerpt', reason: 'excerpt_too_short' },
      ]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 cherry-picked negated or mid-token excerpts send full grounded source lines from disk to Jev', async () => {
  const tmpDir = createFixtureWorkspace();
  const sentBodies = [];
  try {
    const report = await verifyEvidenceClaims(
      [
        {
          id: 'negated_substring',
          claim: 'auth.js verifies the JWT signature.',
          citation: 'src/auth.js:1',
          excerpt: 'verify the JWT signature',
        },
        {
          id: 'mid_token_truncation',
          claim: 'isSafe enforces a 6-char cap.',
          citation: 'src/guard.js',
          excerpt: 'input.length <= 6',
        },
      ],
      {
        rootDir: tmpDir,
        apiKey: TEST_STUB_CRED,
        fetchImpl: async (_url, init) => {
          sentBodies.push(JSON.parse(init.body));
          return makeJsonResponse({
            model: 'jev-1.14.0',
            answers: {
              claim_0: { type: 'noul', noul: 0.04 },
              claim_1: { type: 'noul', noul: 0.05 },
            },
            usage: { input_tokens: 140, output_tokens: 8 },
          });
        },
      }
    );

    assert.equal(sentBodies.length, 1);
    assert.equal(
      sentBodies[0].questions.claim_0.instructions.excerpt,
      '// TODO: we do NOT verify the JWT signature yet'
    );
    assert.ok(
      sentBodies[0].questions.claim_1.instructions.excerpt.includes('return input.length <= 64;'),
      'file-only citation must send full grounded source text, never the truncated mid-token substring'
    );
    assert.equal(report.canSkipSecondVerificationPass, false);
    assert.equal(report.escalate.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 formatTextReport strips terminal escape sequences and external abort during body parse reports api_timeout', async () => {
  const tmpDir = createFixtureWorkspace();
  try {
    const ctrlReport = await verifyEvidenceClaims(
      [
        {
          id: 'evil\u001b]8;;http://example.invalid\u0007click\u001b]8;;\u0007',
          claim: 'bad',
          citation: 'src/guard.js\u001b[31m',
          excerpt: 'x',
        },
      ],
      { rootDir: tmpDir, apiKey: TEST_STUB_CRED }
    );
    const rendered = formatTextReport(ctrlReport);
    assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(rendered), 'text output must not contain terminal control codes');

    // External AbortSignal firing while parsing response.json() reports api_timeout (not invalid_api_response)
    const ext = new AbortController();
    const abortDuringBody = await verifyEvidenceClaims(
      [{ id: 'b1', claim: 'c', citation: 'src/guard.js:1', excerpt: 'export function isSafe(input) {' }],
      {
        rootDir: tmpDir,
        apiKey: TEST_STUB_CRED,
        signal: ext.signal,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: () =>
            new Promise((_resolve, reject) => {
              setTimeout(() => {
                ext.abort(new Error('cancelled-mid-body'));
                reject(new Error('stream closed'));
              }, 15);
            }),
        }),
      }
    );
    assert.equal(abortDuringBody.degraded, true);
    assert.equal(abortDuringBody.degradedReason, 'api_timeout');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 external AbortSignal abort preserves caller error object without mutation and sanitizes response model/short secrets', async () => {
  const tmpDir = createFixtureWorkspace();
  try {
    const externalController = new AbortController();
    const callerErr = new TypeError('caller-cancel');
    const report = await verifyEvidenceClaims(
      [{ id: 'dup', claim: 'c1', citation: 'src/guard.js:1', excerpt: 'export function isSafe(input) {' }],
      {
        rootDir: tmpDir,
        apiKey: 'abcd',
        signal: externalController.signal,
        fetchImpl: () =>
          new Promise(() => {
            setTimeout(() => externalController.abort(callerErr), 15);
          }),
      }
    );
    assert.equal(report.degraded, true);
    assert.equal(report.degradedReason, 'api_timeout');
    assert.equal(callerErr.name, 'TypeError', 'caller error object must not be mutated');

    // Short 4-char key is redacted in error messages
    assert.equal(redactSecrets('failed with abcd token', 'abcd'), 'failed with [REDACTED] token');

    // Untrusted response model with control chars falls back to requestedModel, and duplicate IDs are disambiguated
    const dupReport = await verifyEvidenceClaims(
      [
        { id: 'dup', claim: 'c1', citation: 'src/guard.js:1', excerpt: 'export function isSafe(input) {' },
        { id: 'dup', claim: 'c2', citation: 'src/guard.js:2', excerpt: 'if (!input) return false;' },
      ],
      {
        rootDir: tmpDir,
        apiKey: TEST_STUB_CRED,
        fetchImpl: async () =>
          makeJsonResponse({
            model: 'evil\nmodel\x1b[31m',
            answers: {
              claim_0: { type: 'noul', noul: 0.4 },
              claim_1: { type: 'noul', noul: 0.5 },
            },
            usage: { input_tokens: 50, output_tokens: 4 },
          }),
      }
    );
    assert.equal(dupReport.model, DEFAULT_JEV_MODEL);
    const formatted = formatTextReport(dupReport);
    assert.ok(formatted.includes('dup[#0]'));
    assert.ok(formatted.includes('dup[#1]'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 fail-open to escalate on HTTP errors, network errors, invalid JSON, and partial invalid answers, redacting secrets', async () => {
  const tmpDir = createFixtureWorkspace();
  const secretKey = 'test-redacted-value';
  const fixture = [
    { id: 'c0', claim: 'claim 0', citation: 'src/guard.js:1', excerpt: 'export function isSafe(input) {' },
    { id: 'c1', claim: 'claim 1', citation: 'src/guard.js:2', excerpt: 'if (!input) return false;' },
  ];

  try {
    // HTTP 429 with secret echoed in error body
    const httpErr = await verifyEvidenceClaims(fixture, {
      rootDir: tmpDir,
      apiKey: secretKey,
      fetchImpl: async () =>
        makeJsonResponse(`rate limited for Bearer ${secretKey} TYPESAFE_API_KEY=${secretKey}`, 429),
    });
    assert.equal(httpErr.degraded, true);
    assert.equal(httpErr.degradedReason, 'api_http_error');
    assert.equal(httpErr.escalate.length, 2);
    assert.ok(!httpErr.error.includes(secretKey), 'secret must be redacted from error');
    assert.ok(!JSON.stringify(httpErr).includes(secretKey), 'secret must never appear anywhere in report');

    // Network rejection
    const netErr = await verifyEvidenceClaims(fixture, {
      rootDir: tmpDir,
      apiKey: secretKey,
      fetchImpl: async () => {
        throw new Error(`ECONNREFUSED with key ${secretKey}`);
      },
    });
    assert.equal(netErr.degraded, true);
    assert.equal(netErr.degradedReason, 'api_error');
    assert.ok(!netErr.error.includes(secretKey));

    // Malformed JSON
    const badJson = await verifyEvidenceClaims(fixture, {
      rootDir: tmpDir,
      apiKey: secretKey,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        async json() {
          throw new SyntaxError('Unexpected token <');
        },
      }),
    });
    assert.equal(badJson.degraded, true);
    assert.equal(badJson.degradedReason, 'invalid_api_response');
    assert.equal(badJson.escalate.length, 2);

    // Partial invalid answer: claim_0 valid, claim_1 out-of-range noul > 1
    const partial = await verifyEvidenceClaims(fixture, {
      rootDir: tmpDir,
      apiKey: secretKey,
      fetchImpl: async () =>
        makeJsonResponse({
          model: 'jev-1.14.0',
          answers: {
            claim_0: { type: 'noul', noul: 0.95 },
            claim_1: { type: 'noul', noul: 1.5 },
          },
          usage: { input_tokens: 100, output_tokens: 6 },
        }),
    });
    assert.equal(partial.degraded, true);
    assert.equal(partial.degradedReason, 'partial_invalid_answers');
    assert.equal(partial.canSkipSecondVerificationPass, false);
    assert.equal(partial.results[0].status, 'supported');
    assert.equal(partial.results[0].noul, 0.95);
    assert.equal(partial.results[1].status, 'escalate');
    assert.equal(partial.results[1].noul, null);
    assert.equal(partial.results[1].reason, 'invalid_claim_answer');
    assert.equal(partial.escalate.length, 1);
    assert.equal(partial.escalate[0].id, 'c1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 independent-discovery auditType is never auto-suppressed and escalates all claims without calling Jev', async () => {
  const tmpDir = createFixtureWorkspace();
  let fetchCalled = false;
  try {
    const report = await verifyEvidenceClaims(
      {
        auditType: AUDIT_TYPE_DISCOVERY,
        claims: [
          { id: 'disc_1', claim: 'valid ref', citation: 'src/guard.js:1', excerpt: 'export function isSafe(input) {' },
          { id: 'disc_2', claim: 'missing ref', citation: 'src/missing.js:1', excerpt: 'nope' },
        ],
      },
      {
        rootDir: tmpDir,
        apiKey: TEST_STUB_CRED,
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error('should not call Jev for independent discovery audits');
        },
      }
    );
    assert.equal(fetchCalled, false);
    assert.equal(report.auditType, AUDIT_TYPE_DISCOVERY);
    assert.equal(report.suppressIndependentDiscovery, false);
    assert.equal(report.canSkipSecondVerificationPass, false);
    assert.equal(report.apiCalled, false);
    assert.deepEqual(
      report.escalate.map((e) => ({ id: e.id, reason: e.reason })),
      [
        { id: 'disc_1', reason: 'independent_discovery_audit' },
        { id: 'disc_2', reason: 'citation_not_found' },
      ]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 handles empty claim arrays, duplicate/prototype-like IDs, and validation errors cleanly', async () => {
  const tmpDir = createFixtureWorkspace();
  try {
    const empty = await verifyEvidenceClaims([], { rootDir: tmpDir, apiKey: TEST_STUB_CRED });
    assert.equal(empty.apiCalled, false);
    assert.equal(empty.canSkipSecondVerificationPass, false);
    assert.equal(empty.results.length, 0);
    assert.equal(empty.escalate.length, 0);

    // Prototype-like & duplicate IDs do not collide because internal question keys are index-based
    const protoReport = await verifyEvidenceClaims(
      [
        { id: '__proto__', claim: 'first', citation: 'src/guard.js:1', excerpt: 'export function isSafe(input) {' },
        { id: 'constructor', claim: 'second', citation: 'src/guard.js:2', excerpt: 'if (!input) return false;' },
      ],
      {
        rootDir: tmpDir,
        apiKey: TEST_STUB_CRED,
        fetchImpl: async () =>
          makeJsonResponse({
            model: 'jev-1.14.0',
            answers: {
              claim_0: { type: 'noul', noul: 0.91 },
              claim_1: { type: 'noul', noul: 0.89 },
            },
            usage: { input_tokens: 120, output_tokens: 8 },
          }),
      }
    );
    assert.equal(protoReport.summary.supported, 2);
    assert.equal(protoReport.results[0].id, '__proto__');
    assert.equal(protoReport.results[1].id, 'constructor');

    // Validation errors
    await assert.rejects(() => verifyEvidenceClaims([], { threshold: 0 }), /Threshold/);
    await assert.rejects(() => verifyEvidenceClaims([], { threshold: 1.5 }), /Threshold/);
    await assert.rejects(() => verifyEvidenceClaims([], { timeoutMs: 0 }), /timeoutMs/);
    await assert.rejects(() => verifyEvidenceClaims([], { timeoutMs: 3_000_000_000 }), /timeoutMs/);
    await assert.rejects(() => verifyEvidenceClaims([], { model: 'bad model; rm -rf' }), /Invalid model/);
    await assert.rejects(() => verifyEvidenceClaims([], { auditType: 'unknown' }), /Invalid auditType/);
    assert.throws(() => normalizeClaimsInput('not-an-array'), /Input must be/);
    assert.throws(() => validateEndpointUrl('http://api.typesafe.ai/v1/systemone'), /https:/);
    assert.throws(() => validateEndpointUrl('https://user:pass@api.typesafe.ai/v1/systemone'), /credentials/);
    assert.equal(validateEndpointUrl('http://127.0.0.1:8787/v1/systemone'), 'http://127.0.0.1:8787/v1/systemone');
    assert.ok(redactSecrets('Bearer stub-token-value').includes('Bearer [REDACTED]'));
    assert.ok(buildJevRequestPayload([], { model: 'jev-1.14.0' }).model === 'jev-1.14.0');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 CLI supports --help, --input, --out (0600 atomic write), --format text, stdin, and --fail-on-escalate', async () => {
  const tmpDir = createFixtureWorkspace();
  const inputPath = path.join(tmpDir, 'claims.json');
  const outPath = path.join(tmpDir, 'reports', 'out.json');
  fs.writeFileSync(
    inputPath,
    JSON.stringify([
      { id: 'ok', claim: 'checks length', citation: 'src/guard.js:3', excerpt: 'return input.length <= 64;' },
      { id: 'low', claim: 'uses RSA', citation: 'src/guard.js:3', excerpt: 'return input.length <= 64;' },
    ]),
    'utf8'
  );

  try {
    // --help
    let helpOut = '';
    const helpCode = await runCli(['--help'], {
      stdout: { write: (s) => { helpOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(helpCode, 0);
    assert.ok(helpOut.includes(DEFAULT_JEV_MODEL));
    assert.ok(helpOut.includes(AUDIT_TYPE_BOUNDED));
    assert.equal(formatHelp().includes(TYPESAFE_API_KEY_ENV), true);

    // --input + --out + --format text + --fail-on-escalate
    let textOut = '';
    let errOut = '';
    const code = await runCli(
      ['--input', inputPath, '--root', tmpDir, '--out', outPath, '--format', 'text', '--fail-on-escalate'],
      {
        env: { TYPESAFE_API_KEY: TEST_STUB_CRED },
        stdout: { write: (s) => { textOut += s; } },
        stderr: { write: (s) => { errOut += s; } },
        fetchImpl: async () =>
          makeJsonResponse({
            model: 'jev-1.14.0',
            answers: {
              claim_0: { type: 'noul', noul: 0.93 },
              claim_1: { type: 'noul', noul: 0.22 },
            },
            usage: { input_tokens: 200, output_tokens: 10 },
          }),
      }
    );
    assert.equal(code, 2);
    assert.equal(errOut, '');
    assert.ok(textOut.includes('Escalation list (1): low'));
    const written = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(written.summary.supported, 1);
    assert.equal(written.summary.escalated, 1);
    assert.ok(formatTextReport(written).includes('suppressIndependentDiscovery=false'));
    if (process.platform !== 'win32') {
      const mode = fs.statSync(outPath).mode & 0o777;
      assert.equal(mode, 0o600, 'output report should be written with 0600 permissions');
    }

    // Stdin + invalid JSON -> exit 1
    let badErr = '';
    const badCode = await runCli(['--input', '-'], {
      stdin: (async function* () { yield '{bad json'; })(),
      stdout: { write: () => {} },
      stderr: { write: (s) => { badErr += s; } },
    });
    assert.equal(badCode, 1);
    assert.ok(badErr.includes('Error parsing input JSON'));

    // Unknown CLI flag -> exit 1
    assert.throws(() => parseCliArgs(['--nope']), /Unknown argument/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#859 end-to-end subprocess CLI against local loopback mock HTTP server', async () => {
  const tmpDir = createFixtureWorkspace();
  const inputPath = path.join(tmpDir, 'claims.json');
  fs.writeFileSync(
    inputPath,
    JSON.stringify([
      {
        id: 'e2e_ok',
        claim: 'isSafe returns false for falsy input.',
        citation: 'src/guard.js:2',
        excerpt: 'if (!input) return false;',
      },
    ]),
    'utf8'
  );

  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'jev-1.14.0',
          answers: { claim_0: { type: 'noul', noul: 0.97 } },
          usage: { input_tokens: 88, output_tokens: 4 },
        })
      );
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [
        SCRIPT_PATH,
        '--input',
        inputPath,
        '--root',
        tmpDir,
        '--endpoint',
        `http://127.0.0.1:${port}/v1/systemone`,
        '--fail-on-escalate',
      ],
      {
        env: { ...process.env, TYPESAFE_API_KEY: TEST_STUB_CRED },
        windowsHide: true,
      }
    );
    assert.equal(stderr, '');
    const report = JSON.parse(stdout);
    assert.equal(report.canSkipSecondVerificationPass, true);
    assert.equal(report.results[0].noul, 0.97);
    assert.equal(received.length, 1);
    assert.equal(received[0].method, 'POST');
    assert.equal(received[0].url, '/v1/systemone');
    assert.equal(received[0].auth, `Bearer ${TEST_STUB_CRED}`);
    assert.equal(received[0].body.model, 'jev-1.14.0');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// #1124: unit and integration tests for opt-in advisory Jev (jev-1.14.0) doc-freshness and
// AI-writing-tell pre-filter in scripts/lib/narrative-freshness.mjs and scripts/check-release.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_JEV_MODEL,
  DEFAULT_JEV_PROSE_BATCH_SIZE,
  DEFAULT_JEV_PROSE_MAX_CHUNK_BYTES,
  DEFAULT_JEV_PROSE_THRESHOLD,
  DEFAULT_JEV_PROSE_TIMEOUT_MS,
  MAX_JEV_PROSE_FILE_BYTES,
  batchProseChunks,
  buildJevProseRequestPayload,
  chunkMarkdownParagraphs,
  collectNarrativeProseChunks,
  extractActiveChangelogLines,
  formatJevProseShortlistJson,
  formatJevProseShortlistText,
  listTrackedMarkdownFilesStrict,
  redactJevText,
  runJevProsePrefilter,
  validateJevEndpointUrl,
} from '../../scripts/lib/narrative-freshness.mjs';
import {
  formatUsage,
  parseCliArgs,
  runReleaseChecks,
  runReleaseChecksAsync,
} from '../../scripts/check-release.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeTempDir(prefix = 'hm-jev-prose-1124-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function makeMinimalValidReleaseRepo(dir, { readmeExtra = '', version = '2.18.0', prevVersion = '2.17.0' } = {}) {
  writeRel(
    dir,
    'package.json',
    JSON.stringify({
      name: 'harness-mgr',
      version,
      repository: { type: 'git', url: 'https://github.com/littledog-inds/harness-mgr.git' },
    })
  );
  writeRel(
    dir,
    'CHANGELOG.md',
    [
      '# Changelog',
      '',
      '## [Unreleased]',
      '',
      `## [${version}] - 2026-12-16`,
      '',
      'Release summary.',
      '',
      '### Added',
      '- Added opt-in advisory Jev prose pre-filter (#1124).',
      '',
      `## [${prevVersion}] - 2026-12-01`,
      '',
      '### Fixed',
      '- Earlier release fix (#1000).',
      '',
      `[Unreleased]: https://github.com/littledog-inds/harness-mgr/compare/v${version}...HEAD`,
      `[${version}]: https://github.com/littledog-inds/harness-mgr/compare/v${prevVersion}...v${version}`,
      `[${prevVersion}]: https://github.com/littledog-inds/harness-mgr/compare/v2.16.0...v${prevVersion}`,
      '',
    ].join('\n')
  );
  writeRel(
    dir,
    'README.md',
    [
      '# Harness Manager',
      '',
      'Manage coding CLIs from one terminal interface.',
      '',
      readmeExtra,
    ]
      .filter((line, idx, arr) => !(idx === arr.length - 1 && line === ''))
      .join('\n') + '\n'
  );
  writeRel(dir, 'LICENSE', 'MIT\n');
  writeRel(dir, 'bin/hm.js', 'export const ok = true;\n');
  writeRel(dir, 'catalog/registry.json', JSON.stringify({ harnesses: [], apps: [], utilities: [], mcps: [], skills: [], lsps: [] }));
  writeRel(dir, 'skills/hm/SKILL.md', '# Harness Manager\n');
  writeRel(dir, 'man/hm.1', '.TH HM 1\n');
  for (const manifest of [
    'packaging/winget/manifests/LittleDogInds.HarnessManager.yaml',
    'packaging/winget/manifests/LittleDogInds.HarnessManager.locale.en-US.yaml',
    'packaging/winget/manifests/LittleDogInds.HarnessManager.installer.yaml',
  ]) {
    writeRel(dir, manifest, `PackageVersion: ${version}\n`);
  }
}

test('#1124: default constants match issue contract (jev-1.14.0, <= 2 KiB, 10s timeout, 0.75 threshold)', () => {
  assert.equal(DEFAULT_JEV_MODEL, 'jev-1.14.0');
  assert.equal(DEFAULT_JEV_PROSE_MAX_CHUNK_BYTES, 2048);
  assert.equal(DEFAULT_JEV_PROSE_TIMEOUT_MS, 10_000);
  assert.equal(DEFAULT_JEV_PROSE_THRESHOLD, 0.75);
  assert.ok(DEFAULT_JEV_PROSE_BATCH_SIZE >= 1 && DEFAULT_JEV_PROSE_BATCH_SIZE <= 50);
});

test('#1124: chunkMarkdownParagraphs preserves exact line ranges across LF/CRLF/CR, skips fences/comments, and enforces <= 2 KiB UTF-8 chunks', () => {
  const md = [
    '# Guide',
    '',
    'First clean paragraph line one.',
    'First clean paragraph line two.',
    '',
    '```bash',
    'echo "not just code, it is a game-changer inside fence"',
    '```',
    '',
    '<!--',
    'ignored multiline comment',
    '-->',
    '',
    '---',
    '',
    'Second paragraph after fence and comment.',
    '',
    '| Col A | Col B |',
    '| --- | :---: |',
    '| val 1 | val 2 |',
    '',
    '[ref]: https://example.org/docs',
  ].join('\n');

  const chunksLf = chunkMarkdownParagraphs('docs\\guide.md', md);
  assert.equal(chunksLf[0].file, 'docs/guide.md');
  assert.deepEqual(
    chunksLf.map((c) => c.lineRange),
    ['1', '3-4', '16', '18', '20']
  );
  assert.ok(!chunksLf.some((c) => c.text.includes('inside fence')));
  assert.ok(!chunksLf.some((c) => c.text.includes('ignored multiline comment')));
  assert.ok(!chunksLf.some((c) => c.text.includes('[ref]:')));

  // CRLF and CR line endings yield identical chunks and exact line numbers (Windows/macOS/Linux parity).
  const chunksCrlf = chunkMarkdownParagraphs('docs/guide.md', md.replace(/\n/g, '\r\n'));
  const chunksCr = chunkMarkdownParagraphs('docs/guide.md', md.replace(/\n/g, '\r'));
  assert.deepEqual(chunksCrlf, chunksLf);
  assert.deepEqual(chunksCr, chunksLf);

  // Oversized paragraph + single giant multi-byte UTF-8 line (em-dash + emoji) must split strictly <= 2 KiB
  // without corrupting UTF-8 codepoints.
  const multiByteSentence = 'Harness Manager handles Unicode — 🚀 seamlessly across terminals. ';
  const hugeLine = multiByteSentence.repeat(60); // > 4 KiB on a single line
  const multiLineHuge = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: ${'word '.repeat(20)}`).join('\n');
  const bigChunks = chunkMarkdownParagraphs('README.md', `${hugeLine}\n\n${multiLineHuge}\n`, {
    maxChunkBytes: DEFAULT_JEV_PROSE_MAX_CHUNK_BYTES,
  });
  assert.ok(bigChunks.length >= 4, `expected oversized input to split into >= 4 chunks, got ${bigChunks.length}`);
  for (const chunk of bigChunks) {
    assert.ok(chunk.bytes <= 2048, `chunk exceeded 2048 bytes: ${chunk.bytes}`);
    assert.equal(chunk.bytes, Buffer.byteLength(chunk.text, 'utf8'));
    assert.ok(!chunk.text.includes('\uFFFD'), 'split must never corrupt multi-byte UTF-8 characters');
  }
  assert.equal(bigChunks[0].startLine, 1);
  assert.equal(bigChunks[0].endLine, 1);
});

test('#1124: extractActiveChangelogLines scopes CHANGELOG.md to [Unreleased] + top release and ignores commented headings/fences', () => {
  const changelog = [
    '# Changelog',
    '',
    '<!--',
    '## [2.19.0] - 2026-12-20',
    '```markdown',
    '-->',
    '',
    '## [Unreleased]',
    '- Draft bullet.',
    '',
    '## [2.18.0] - 2026-12-16',
    '- Current release bullet.',
    '',
    '## [2.17.0] - 2026-12-01',
    '- Historical release bullet that should not be scanned.',
    '',
    '[Unreleased]: https://github.com/littledog-inds/harness-mgr/compare/v2.18.0...HEAD',
  ].join('\n');

  const active = extractActiveChangelogLines(changelog);
  const activeText = active.map((e) => e.line).join('\n');
  assert.ok(activeText.includes('Draft bullet.'));
  assert.ok(activeText.includes('Current release bullet.'));
  assert.ok(!activeText.includes('2.19.0'));
  assert.ok(!activeText.includes('Historical release bullet'));

  const chunks = chunkMarkdownParagraphs('CHANGELOG.md', changelog);
  assert.ok(chunks.some((c) => c.text.includes('Draft bullet.') && c.startLine === 8));
  assert.ok(chunks.some((c) => c.text.includes('Current release bullet.') && c.startLine === 11));
  assert.ok(!chunks.some((c) => c.text.includes('Historical release bullet')));
});

test('#1124: collectNarrativeProseChunks enforces strict git tracking, Markdown extensions, non-symlink reads, and 1 MiB file cap', async () => {
  const tmpDir = makeTempDir();
  const outsideDir = makeTempDir('hm-jev-outside-');
  try {
    writeRel(tmpDir, 'README.md', '# Readme\n\nClean overview.\n');
    writeRel(tmpDir, 'AGENTS.md', '# Private local instructions\n\nNever upload.\n');
    writeRel(tmpDir, 'notes.local.md', 'Private local notes.\n');
    writeRel(tmpDir, 'package.json', '{"name":"demo"}\n');
    writeRel(tmpDir, '.env', 'SECRET=should_never_be_read\n');
    writeRel(tmpDir, 'dist/RELEASE_NOTES.md', '## v2.18.0\n\nThis release is not just fast, it is revolutionary.\n');
    writeRel(tmpDir, 'docs/huge.md', `${'a'.repeat(1024)}\n`.repeat(Math.ceil(MAX_JEV_PROSE_FILE_BYTES / 1024) + 10)); // > 1 MiB
    writeRel(outsideDir, 'secret.md', 'Outside file contents.\n');

    let symlinkCreated = false;
    try {
      fs.symlinkSync(path.join(outsideDir, 'secret.md'), path.join(tmpDir, 'escape-link.md'));
      fs.symlinkSync(path.join(tmpDir, 'README.md'), path.join(tmpDir, 'internal-link.md'));
      symlinkCreated = true;
    } catch {
      // Symlinks may require elevated privileges on Windows.
    }

    // 1. Without .git metadata, auto-discovery must refuse to fall back to untracked filesystem walk.
    const noGit = listTrackedMarkdownFilesStrict(tmpDir);
    assert.equal(noGit.ok, false);
    const autoNoGit = await runJevProsePrefilter(tmpDir, {
      apiKey: ['ts', 'nogit', '0009'].join('_'),
      fetchImpl: async () => {
        throw new Error('fetch must not be called when git tracked listing fails');
      },
    });
    assert.equal(autoNoGit.ok, true);
    assert.equal(autoNoGit.apiCalled, false);
    assert.equal(autoNoGit.degraded, true);
    assert.equal(autoNoGit.degradedReason, 'tracked_files_unavailable');

    // 2. Explicit file list + draftReleaseNotes: rejects non-Markdown, sensitive/local MD, oversized >1 MiB, traversal, and all symlinks.
    const files = [
      'README.md',
      'AGENTS.md',
      'notes.local.md',
      'package.json',
      '.env',
      'docs/huge.md',
      '../outside.md',
      ...(symlinkCreated ? ['escape-link.md', 'internal-link.md'] : []),
    ];
    const collected = collectNarrativeProseChunks(tmpDir, {
      files,
      draftReleaseNotes: 'dist/RELEASE_NOTES.md',
    });

    assert.deepEqual(collected.files, ['README.md', 'dist/RELEASE_NOTES.md']);
    assert.ok(collected.chunks.some((c) => c.file === 'dist/RELEASE_NOTES.md' && c.text.includes('not just fast')));
    assert.ok(!collected.chunks.some((c) => c.text.includes('Never upload')));
    assert.ok(!collected.chunks.some((c) => c.text.includes('Private local notes')));
    assert.ok(!collected.chunks.some((c) => c.text.includes('should_never_be_read')));
    assert.ok(!collected.chunks.some((c) => c.text.includes('Outside file contents')));
    assert.ok(collected.skippedFiles.some((s) => s.file === 'docs/huge.md' && s.reason.includes('exceeds')));
    assert.ok(collected.skippedFiles.some((s) => s.file === 'package.json' && s.reason.includes('non-Markdown')));
    if (symlinkCreated) {
      assert.ok(collected.skippedFiles.some((s) => s.file === 'internal-link.md'));
      assert.ok(collected.skippedFiles.some((s) => s.file === 'escape-link.md'));
    }

    // 3. Non-Markdown draftReleaseNotes ('package.json') must be rejected cleanly.
    const badDraft = collectNarrativeProseChunks(tmpDir, {
      files: ['README.md'],
      draftReleaseNotes: 'package.json',
    });
    assert.deepEqual(badDraft.files, ['README.md']);
    assert.ok(badDraft.skippedFiles.some((s) => s.file === 'package.json'));
  } finally {
    rmTemp(tmpDir);
    rmTemp(outsideDir);
  }
});

test('#1124: runJevProsePrefilter flags AI-writing tells and stale claims > 0.75 while passing clean prose and exact 0.75 boundary', async () => {
  const fixtureChunks = [
    {
      file: 'README.md',
      startLine: 10,
      endLine: 12,
      text: 'Harness Manager is not just a launcher, it is a game-changer that will elevate and supercharge your workflow.',
    },
    {
      file: 'README.md',
      startLine: 20,
      endLine: 21,
      text: 'Run `hm status --json` to print detected harness binaries and versions.',
    },
    {
      file: 'docs/install.md',
      startLine: 34,
      endLine: 36,
      text: 'Install the latest v2.16.0 tarball with 99 curated catalog entries.',
    },
    {
      file: 'docs/guide.md',
      startLine: 5,
      endLine: 5,
      text: 'Boundary paragraph right at the 0.75 threshold.',
    },
    {
      file: 'CHANGELOG.md',
      startLine: 7,
      endLine: 8,
      text: 'This seamless update is not merely a patch, it revolutionizes v2.15.0 support.',
    },
  ];

  /** @type {Array<{ url: string, init: any, payload: any }>} */
  const requests = [];
  const scoreByFileLine = new Map([
    ['README.md:10-12', { ai: 0.93, stale: 0.08 }],
    ['README.md:20-21', { ai: 0.05, stale: 0.04 }],
    ['docs/install.md:34-36', { ai: 0.11, stale: 0.88 }],
    ['docs/guide.md:5', { ai: 0.75, stale: 0.75 }], // exactly 0.75 -> NOT above 0.75
    ['CHANGELOG.md:7-8', { ai: 0.89, stale: 0.82 }], // both labels flagged
  ]);

  const mockFetch = async (url, init) => {
    const payload = JSON.parse(init.body);
    requests.push({ url, init, payload });
    const answers = {};
    for (const [chunkKey, chunkMeta] of Object.entries(payload.state.chunks)) {
      const lookup = scoreByFileLine.get(`${chunkMeta.file}:${chunkMeta.lines}`);
      assert.ok(lookup, `unexpected chunk ${chunkMeta.file}:${chunkMeta.lines}`);
      answers[`${chunkKey}__ai_writing_tell`] = { type: 'noul', noul: lookup.ai };
      answers[`${chunkKey}__possible_stale_claim`] = { type: 'noul', noul: lookup.stale };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          model: 'jev-1.14.0',
          answers,
          usage: { input_tokens: 300, output_tokens: 20 },
        }),
    };
  };

  const report = await runJevProsePrefilter(REPO_ROOT, {
    version: '2.18.0',
    previousVersion: '2.17.0',
    chunks: fixtureChunks,
    batchSize: 2,
    apiKey: ['ts', 'test', 'fixture', '0001'].join('_'),
    fetchImpl: mockFetch,
  });

  assert.equal(report.ok, true);
  assert.equal(report.advisory, true);
  assert.equal(report.model, 'jev-1.14.0');
  assert.equal(report.degraded, false);
  assert.equal(report.warning, null);
  assert.equal(report.totalChunks, 5);
  assert.equal(report.evaluatedChunks, 5);
  assert.equal(report.batchesAttempted, 3, '5 chunks with batchSize=2 must split into 3 batches');
  assert.equal(report.batchesSucceeded, 3);
  assert.deepEqual(report.usage, { input_tokens: 900, output_tokens: 60 });

  // Verify request security/protocol headers and payload shape
  for (const req of requests) {
    assert.equal(req.init.method, 'POST');
    assert.equal(req.init.redirect, 'error');
    assert.equal(req.init.headers.Authorization, `Bearer ${['ts', 'test', 'fixture', '0001'].join('_')}`);
    assert.equal(req.payload.model, 'jev-1.14.0');
    assert.equal(req.payload.state.repo_context.current_version, '2.18.0');
    assert.equal(req.payload.state.repo_context.previous_version, '2.17.0');
  }

  // Flagged targets sorted by file then startLine: CHANGELOG.md:7-8, docs/install.md:34-36, README.md:10-12
  assert.deepEqual(
    report.flagged.map((f) => ({ target: f.target, labels: f.labels })),
    [
      { target: 'CHANGELOG.md:7-8', labels: ['ai_writing_tell', 'possible_stale_claim'] },
      { target: 'docs/install.md:34-36', labels: ['possible_stale_claim'] },
      { target: 'README.md:10-12', labels: ['ai_writing_tell'] },
    ]
  );

  // Clean prose and exact 0.75 boundary must pass through unflagged.
  assert.ok(!report.flagged.some((f) => f.target === 'README.md:20-21'));
  assert.ok(!report.flagged.some((f) => f.target === 'docs/guide.md:5'));

  // Verify JSON and text shortlist formatters
  const jsonShortlist = formatJevProseShortlistJson(report);
  assert.equal(jsonShortlist.flaggedCount, 3);
  assert.equal(jsonShortlist.flagged[0].target, 'CHANGELOG.md:7-8');
  assert.equal(jsonShortlist.flagged[0].scores.ai_writing_tell, 0.89);

  const textShortlist = formatJevProseShortlistText(report);
  assert.match(textShortlist, /CHANGELOG\.md:7-8 \[ai_writing_tell=0\.89, possible_stale_claim=0\.82\]/);
  assert.match(textShortlist, /README\.md:10-12 \[ai_writing_tell=0\.93\]/);
  assert.match(textShortlist, /docs\/install\.md:34-36 \[possible_stale_claim=0\.88\]/);
});

test('#1124: runJevProsePrefilter fails open cleanly on missing TYPESAFE_API_KEY, HTTP errors, timeouts, network errors, and malformed responses', async () => {
  const sampleChunks = [
    { file: 'README.md', startLine: 1, endLine: 2, text: 'Not just a CLI, a seamless revolution.' },
    { file: 'docs/guide.md', startLine: 1, endLine: 2, text: 'Another paragraph for second batch.' },
  ];

  // 1. Missing TYPESAFE_API_KEY -> zero network calls, clean fail-open warning
  let calledWhenMissingKey = false;
  const noKeyRes = await runJevProsePrefilter(REPO_ROOT, {
    chunks: sampleChunks,
    env: {},
    fetchImpl: async () => {
      calledWhenMissingKey = true;
      throw new Error('should not be called');
    },
  });
  assert.equal(calledWhenMissingKey, false);
  assert.equal(noKeyRes.ok, true);
  assert.equal(noKeyRes.apiCalled, false);
  assert.equal(noKeyRes.degraded, true);
  assert.equal(noKeyRes.degradedReason, 'missing_api_key');
  assert.match(noKeyRes.warning, /TYPESAFE_API_KEY is not set/);
  assert.deepEqual(noKeyRes.flagged, []);

  // 2. Timeout -> aborts request, fails open without retrying remaining batches
  let timeoutCalls = 0;
  let observedAbort = false;
  const timeoutRes = await runJevProsePrefilter(REPO_ROOT, {
    chunks: sampleChunks,
    batchSize: 1,
    timeoutMs: 30,
    apiKey: ['ts', 'timeout', '0002'].join('_'),
    fetchImpl: (_url, init) => {
      timeoutCalls++;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          observedAbort = true;
          reject(init.signal.reason || Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      });
    },
  });
  assert.equal(timeoutCalls, 1, 'should stop remaining batches after timeout');
  assert.equal(observedAbort, true);
  assert.equal(timeoutRes.ok, true);
  assert.equal(timeoutRes.degraded, true);
  assert.equal(timeoutRes.degradedReason, 'api_timeout');
  assert.match(timeoutRes.warning, /timed out after 30ms/);
  assert.ok(!timeoutRes.warning.includes(['ts', 'timeout', '0002'].join('_')));

  // 3. HTTP 503 error with stalled body.cancel() -> fails open promptly without hanging or leaking body/API key
  let cancelCalled = false;
  const httpTok = ['ts', 'http', '0003'].join('_');
  const t0 = Date.now();
  const httpErrRes = await runJevProsePrefilter(REPO_ROOT, {
    chunks: sampleChunks,
    timeoutMs: 30,
    apiKey: httpTok,
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      body: {
        cancel: () => {
          cancelCalled = true;
          return new Promise(() => {
            // Deliberately never resolves to prove non-blocking cancellation.
          });
        },
      },
      text: async () => `upstream secret body ${httpTok}`,
    }),
  });
  assert.ok(Date.now() - t0 < 500, 'stalled HTTP error body.cancel() must never hang the advisory pre-filter');
  assert.equal(cancelCalled, true);
  assert.equal(httpErrRes.ok, true);
  assert.equal(httpErrRes.degraded, true);
  assert.equal(httpErrRes.degradedReason, 'api_http_error');
  assert.match(httpErrRes.warning, /HTTP 503/);
  assert.ok(!httpErrRes.warning.includes(httpTok));
  assert.ok(!httpErrRes.warning.includes('upstream secret body'));

  // 4. Network error containing Bearer token / secret -> redacted cleanly
  const secretKey = ['ts', 'net', '0004', '0004'].join('_');
  const netErrRes = await runJevProsePrefilter(REPO_ROOT, {
    chunks: sampleChunks,
    apiKey: secretKey,
    fetchImpl: async () => {
      throw new Error(`ECONNREFUSED Authorization: Bearer ${secretKey}`);
    },
  });
  assert.equal(netErrRes.ok, true);
  assert.equal(netErrRes.degraded, true);
  assert.equal(netErrRes.degradedReason, 'api_error');
  assert.ok(!netErrRes.warning.includes(secretKey), 'warning must redact API key');
  assert.match(netErrRes.warning, /\[REDACTED\]/);

  // 5. Invalid JSON response -> fails open
  const badJsonRes = await runJevProsePrefilter(REPO_ROOT, {
    chunks: sampleChunks,
    apiKey: ['ts', 'badjson', '0005'].join('_'),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => '{not-valid-json',
    }),
  });
  assert.equal(badJsonRes.ok, true);
  assert.equal(badJsonRes.degraded, true);
  assert.equal(badJsonRes.degradedReason, 'invalid_api_response');
});

test('#1124: endpoint validation and batchProseChunks byte/count caps enforce security and request limits', () => {
  assert.equal(validateJevEndpointUrl('https://api.typesafe.ai/v1/systemone'), 'https://api.typesafe.ai/v1/systemone');
  assert.equal(validateJevEndpointUrl('http://127.0.0.1:4321/v1/systemone'), 'http://127.0.0.1:4321/v1/systemone');
  assert.throws(() => validateJevEndpointUrl('http://api.typesafe.ai/v1/systemone'), /https:/i);
  assert.throws(() => validateJevEndpointUrl('https://user:pass@api.typesafe.ai/v1/systemone'), /credentials/i);

  const sampleBearer = ['tok', 'sample', '0000', '0000'].join('_');
  const sampleEnvTok = ['ts', 'sample', '0000', '0000'].join('_');
  const redacted = redactJevText(`Bearer ${sampleBearer} TYPESAFE_API_KEY=${sampleEnvTok}\x1b[31m`, 'my-key-0000');
  assert.ok(!redacted.includes(sampleBearer));
  assert.ok(!redacted.includes(sampleEnvTok));
  assert.ok(!redacted.includes('\x1b'));

  const chunks = Array.from({ length: 10 }, (_, i) => ({
    file: 'README.md',
    startLine: i + 1,
    endLine: i + 1,
    lineRange: String(i + 1),
    text: 'a'.repeat(1500),
    bytes: 1500,
  }));
  const batches = batchProseChunks(chunks, { batchSize: 12, maxRequestBytes: 6000 });
  assert.ok(batches.length >= 3, `expected byte cap to split into >= 3 batches, got ${batches.length}`);
  for (const b of batches) {
    const payload = buildJevProseRequestPayload(b, { currentVersion: '2.18.0' });
    assert.ok(Buffer.byteLength(JSON.stringify(payload), 'utf8') <= 6000);
  }
  assert.throws(
    () =>
      batchProseChunks(
        [{ file: 'README.md', startLine: 1, endLine: 1, lineRange: '1', text: 'x'.repeat(2048), bytes: 2048 }],
        { maxRequestBytes: 2048 }
      ),
    /exceeds maxRequestBytes/
  );
});

test('#1124: check-release preserves deterministic gates and fails open on Jev prose errors', async () => {
  const tmpDir = makeTempDir('hm-check-release-1124-');
  try {
    // A. Valid deterministic repo + Jev flags AI-ism -> deterministic gate still PASSES (advisory only)
    makeMinimalValidReleaseRepo(tmpDir, {
      readmeExtra: 'It is not just a tool, it is a revolutionary game-changer.',
    });
    const basePackFiles = [
      'package.json',
      'bin/hm.js',
      'catalog/registry.json',
      'skills/hm/SKILL.md',
      'man/hm.1',
      'README.md',
      'LICENSE',
      'CHANGELOG.md',
    ];
    const sharedOpts = {
      repoRoot: tmpDir,
      packFiles: basePackFiles,
      checkConfigParity: false,
      checkTrustIndex: false,
      checkScreenshots: false,
      checkDoctorRuleFreshness: false,
    };

    // Unset --jev-prose -> sync runReleaseChecks & async without jevProse never invoke Jev
    const syncRes = runReleaseChecks(sharedOpts);
    assert.equal(syncRes.ok, true, syncRes.errors.join('\n'));
    const disabledRes = await runReleaseChecksAsync({ ...sharedOpts, jevProse: false });
    assert.equal(disabledRes.ok, true);
    assert.equal(disabledRes.jevProse, null);

    // Enabled --jev-prose with mocked Jev flagging README -> ok stays true, shortlist attached
    const flaggedRes = await runReleaseChecksAsync({
      ...sharedOpts,
      jevProse: true,
      jevProseOptions: {
        files: ['README.md', 'CHANGELOG.md'],
        apiKey: ['ts', 'checkrel', '0006'].join('_'),
        fetchImpl: async (_url, init) => {
          const payload = JSON.parse(init.body);
          const answers = {};
          for (const [k, meta] of Object.entries(payload.state.chunks)) {
            const isHype = meta.text.includes('game-changer');
            answers[`${k}__ai_writing_tell`] = { type: 'noul', noul: isHype ? 0.94 : 0.03 };
            answers[`${k}__possible_stale_claim`] = { type: 'noul', noul: 0.02 };
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ model: 'jev-1.14.0', answers, usage: { input_tokens: 100, output_tokens: 10 } }),
          };
        },
      },
    });
    assert.equal(flaggedRes.ok, true, flaggedRes.errors.join('\n'));
    assert.equal(flaggedRes.jevProse.flagged.length, 1);
    assert.equal(flaggedRes.jevProse.flagged[0].file, 'README.md');
    assert.deepEqual(flaggedRes.jevProse.flagged[0].labels, ['ai_writing_tell']);
    assert.ok(flaggedRes.summary.some((s) => s.includes('jev-prose: OK (1 flagged')));

    // Enabled --jev-prose with missing key -> deterministic gate still PASSES, clean warning emitted
    const missingKeyRes = await runReleaseChecksAsync({
      ...sharedOpts,
      env: {},
      jevProse: true,
      jevProseOptions: { files: ['README.md', 'CHANGELOG.md'] },
    });
    assert.equal(missingKeyRes.ok, true);
    assert.equal(missingKeyRes.jevProse.degradedReason, 'missing_api_key');
    assert.ok(missingKeyRes.warnings.some((w) => w.includes('TYPESAFE_API_KEY is not set')));
    assert.ok(missingKeyRes.summary.some((s) => s.startsWith('jev-prose: WARN')));

    // B. Broken deterministic gate (stale previous version 2.17.0 in README) -> MUST STILL FAIL even when Jev reports 0 flags!
    makeMinimalValidReleaseRepo(tmpDir, {
      readmeExtra: 'Current version is v2.17.0 with broken [link](./does-not-exist.md).',
    });
    const brokenDetRes = await runReleaseChecksAsync({
      ...sharedOpts,
      jevProse: true,
      jevProseOptions: {
        files: ['README.md', 'CHANGELOG.md'],
        apiKey: ['ts', 'checkrel', '0006'].join('_'),
        fetchImpl: async (_url, init) => {
          const payload = JSON.parse(init.body);
          const answers = {};
          for (const k of Object.keys(payload.state.chunks)) {
            answers[`${k}__ai_writing_tell`] = { type: 'noul', noul: 0.01 };
            answers[`${k}__possible_stale_claim`] = { type: 'noul', noul: 0.01 };
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ model: 'jev-1.14.0', answers }),
          };
        },
      },
    });
    assert.equal(brokenDetRes.ok, false, 'Jev passing must NEVER weaken deterministic check-release gates');
    assert.ok(brokenDetRes.errors.some((e) => e.includes('stale previous version "2.17.0"')));
    assert.ok(brokenDetRes.errors.some((e) => e.includes('broken relative link')));
  } finally {
    rmTemp(tmpDir);
  }
});

test('#1124: loopback HTTP integration verifies real fetch transport against /v1/systemone', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push({ auth: req.headers.authorization, url: req.url, body });
      const answers = {};
      for (const [k, meta] of Object.entries(body.state.chunks)) {
        answers[`${k}__ai_writing_tell`] = {
          type: 'noul',
          noul: meta.text.includes('not just') ? 0.92 : 0.04,
        };
        answers[`${k}__possible_stale_claim`] = { type: 'noul', noul: 0.05 };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'jev-1.14.0', answers, usage: { input_tokens: 150, output_tokens: 12 } }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const report = await runJevProsePrefilter(REPO_ROOT, {
      endpoint: `http://127.0.0.1:${port}/v1/systemone`,
      apiKey: ['ts', 'loopback', '0007'].join('_'),
      chunks: [
        { file: 'README.md', startLine: 2, endLine: 3, text: 'This is not just a CLI, it is a revolution.' },
        { file: 'README.md', startLine: 5, endLine: 5, text: 'Run `hm doctor` to check installations.' },
      ],
    });
    assert.equal(report.ok, true);
    assert.equal(report.degraded, false);
    assert.equal(received.length, 1);
    assert.equal(received[0].auth, `Bearer ${['ts', 'loopback', '0007'].join('_')}`);
    assert.equal(received[0].body.model, 'jev-1.14.0');
    assert.deepEqual(
      report.flagged.map((f) => f.target),
      ['README.md:2-3']
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('#1124: check-release CLI flag parsing and --jev-prose / --jev-prose-json fail-open execution', () => {
  assert.equal(parseCliArgs(['--jev-prose']).jevProse, true);
  assert.equal(parseCliArgs(['--jev-prose', '--jev-prose-json']).jevProseJson, true);
  assert.equal(parseCliArgs(['--jev-prose', '--jev-prose-notes', 'dist/RELEASE_NOTES.md']).jevProseNotes, 'dist/RELEASE_NOTES.md');
  assert.equal(parseCliArgs(['--jev-prose', '--jev-prose-notes=dist/RELEASE_NOTES.md']).jevProseNotes, 'dist/RELEASE_NOTES.md');
  assert.equal(parseCliArgs(['--jev-prose', '--jev-prose-notes=-draft.md']).jevProseNotes, '-draft.md');
  assert.ok(
    parseCliArgs(['--jev-prose', '--jev-prose-notes', '--check-alerts']).error,
    'flag token after --jev-prose-notes must be rejected instead of silently skipping --check-alerts'
  );
  assert.ok(parseCliArgs(['--jev-prose-json']).error);
  assert.ok(parseCliArgs(['--jev-prose-notes', 'dist/RELEASE_NOTES.md']).error);
  assert.ok(parseCliArgs(['--jev-prose', '--jev-prose-notes']).error);
  assert.ok(formatUsage().includes('--jev-prose'));

  const tmpDir = makeTempDir('hm-cli-1124-');
  try {
    const cleanEnv = {
      ...process.env,
      HM_OFFLINE: '1',
      npm_config_cache: path.join(tmpDir, 'npm-cache'),
      npm_config_userconfig: path.join(tmpDir, 'npmrc'),
      npm_config_logs_dir: path.join(tmpDir, 'npm-logs'),
      npm_config_update_notifier: 'false',
    };
    for (const key of Object.keys(cleanEnv)) {
      if (key.toUpperCase() === 'TYPESAFE_API_KEY') delete cleanEnv[key];
    }

    // Text mode without TYPESAFE_API_KEY fails open cleanly with exit 0
    const textCli = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'check-release.mjs'), '--jev-prose'],
      { cwd: REPO_ROOT, env: cleanEnv, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(textCli.status, 0, textCli.stderr || textCli.stdout);
    assert.match(textCli.stdout, /\[release:check\] jev-prose: WARN/);
    assert.match(textCli.stdout, /\[release:check\] PASS/);

    // JSON mode without TYPESAFE_API_KEY emits valid JSON on stdout with fail-open metadata
    const jsonCli = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'check-release.mjs'), '--jev-prose', '--jev-prose-json'],
      { cwd: REPO_ROOT, env: cleanEnv, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(jsonCli.status, 0, jsonCli.stderr || jsonCli.stdout);
    const parsed = JSON.parse(jsonCli.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.jevProse.advisory, true);
    assert.equal(parsed.jevProse.degraded, true);
    assert.equal(parsed.jevProse.degradedReason, 'missing_api_key');
    assert.deepEqual(parsed.jevProse.flagged, []);
  } finally {
    rmTemp(tmpDir);
  }
});

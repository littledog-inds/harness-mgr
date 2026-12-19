import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withoutV8Coverage } from '../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from './helpers/rm-temp.js';

import {
  DEFAULT_EFFORT_THRESHOLDS,
  MAX_PRIOR_CONTEXT_CHARS,
  MAX_PROMPT_CHANGED_FILES,
  MAX_PROMPT_PRIOR_FINDINGS,
  POST_RESET_MIN_EFFORT,
  buildPriorRoundContext,
  buildReviewPrompt,
  clearReviewRoundState,
  computeDiffEffortFloor,
  detectCodexFallbackReason,
  diffStagedFileStates,
  isHighRiskReviewPath,
  maxEffort,
  parseCliArgs,
  parseNumstatZ,
  parseRawDiffZ,
  readReviewRoundState,
  recordBlockedReviewRound,
  resetReviewRoundState,
  resolveReviewRoundDir,
  resolveSafeGitBin,
  resolveStagedEffort,
} from '../scripts/adversarial-review.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const REVIEW_SCRIPT = path.join(REPO_ROOT, 'scripts', 'adversarial-review.mjs');
const SYSTEM_GIT_BIN = resolveSafeGitBin();
assert.ok(SYSTEM_GIT_BIN, 'system git must be available for review tests');

function createIsolatedGitPathDir(tempRoot) {
  const gitDir = path.dirname(SYSTEM_GIT_BIN);
  const checkNames =
    process.platform === 'win32'
      ? ['codex.exe', 'codex.cmd', 'codex.bat', 'claude.exe', 'claude.cmd', 'claude.bat']
      : ['codex', 'claude'];
  if (!checkNames.some((n) => fs.existsSync(path.join(gitDir, n)))) {
    return gitDir;
  }
  const dir = path.join(tempRoot, 'git-only-bin');
  fs.mkdirSync(dir, { recursive: true });
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  const target = path.join(dir, name);
  if (!fs.existsSync(target)) {
    fs.symlinkSync(SYSTEM_GIT_BIN, target);
  }
  return dir;
}

function createMockCli(binDir, name, scriptBody) {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const scriptName = `_${name}-mock.cjs`;
    const scriptPath = path.join(binDir, scriptName);
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(scriptPath, scriptBody, 'utf8');
    fs.writeFileSync(cmdPath, `@ECHO off\r\nnode "%~dp0\\${scriptName}" %*\r\n`, 'utf8');
    return;
  }
  const binPath = path.join(binDir, name);
  fs.writeFileSync(binPath, `#!${process.execPath}\n${scriptBody}`, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
}

function makeMockCodexScript({ recordFile, stdout, stderr = '', exitCode = 0 }) {
  return [
    "const fs = require('node:fs');",
    `const recordFile = ${JSON.stringify(recordFile)};`,
    'const chunks = [];',
    "process.stdin.on('data', (c) => chunks.push(c));",
    "process.stdin.on('end', () => {",
    "  const stdin = Buffer.concat(chunks).toString('utf8');",
    "  fs.writeFileSync(recordFile, JSON.stringify({ argv: process.argv.slice(2), stdin }), 'utf8');",
    stdout ? `  process.stdout.write(${JSON.stringify(stdout)});` : '',
    stderr ? `  process.stderr.write(${JSON.stringify(stderr)});` : '',
    `  process.exit(${Number(exitCode)});`,
    '});',
    'process.stdin.resume();',
  ]
    .filter(Boolean)
    .join('\n');
}

function makeMockClaudeScript({ recordFile, reviewText, exitCode = 0 }) {
  return [
    "const fs = require('node:fs');",
    `const recordFile = ${JSON.stringify(recordFile)};`,
    'const chunks = [];',
    "process.stdin.on('data', (c) => chunks.push(c));",
    "process.stdin.on('end', () => {",
    "  const stdin = Buffer.concat(chunks).toString('utf8');",
    '  const argv = process.argv.slice(2);',
    '  const sidIdx = argv.indexOf("--session-id");',
    '  const sid = sidIdx >= 0 ? argv[sidIdx + 1] : null;',
    "  fs.writeFileSync(recordFile, JSON.stringify({ argv, stdin }), 'utf8');",
    `  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: ${JSON.stringify(reviewText)} }));`,
    `  process.exit(${Number(exitCode)});`,
    '});',
    'process.stdin.resume();',
  ].join('\n');
}

function makeGitEnv(gitCfg) {
  const env = {};
  for (const [k, v] of Object.entries(withoutV8Coverage())) {
    if (/^(?:GIT_.*|HM_REVIEW.*|HM_REVIEWER|SKIP_CODEX_REVIEW|CODEX_REVIEW_FAIL_OPEN|CLAUDE_CODE_SAFE_MODE|TYPESAFE_API_KEY)$/i.test(k)) {
      continue;
    }
    env[k] = v;
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: gitCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
}

function createTempRepo(tempRoot) {
  const repoDir = path.join(tempRoot, 'repo');
  const gitCfg = path.join(tempRoot, 'empty.gitconfig');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(gitCfg, '', 'utf8');
  const gitEnv = makeGitEnv(gitCfg);
  const git = (args) => {
    const res = spawnSync(SYSTEM_GIT_BIN, args, {
      cwd: repoDir,
      env: gitEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
    return res.stdout;
  };
  git(['init', '-q']);
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n', 'utf8');
  git(['add', 'app.js']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'init']);
  return { repoDir, gitCfg, git };
}

function runDriverSubprocess({ cwd, gitCfg, mockBinDir, gitBinDir, cacheDir, args = ['--pre-commit'], extraEnv = {} }) {
  const env = {};
  for (const [k, v] of Object.entries(withoutV8Coverage())) {
    if (/^(?:PATH|GIT_.*|HM_REVIEW.*|HM_REVIEWER|SKIP_CODEX_REVIEW|CODEX_REVIEW_FAIL_OPEN|CLAUDE_CODE_SAFE_MODE|TYPESAFE_API_KEY|CODEX_HOME)$/i.test(k)) {
      continue;
    }
    env[k] = v;
  }
  Object.assign(env, {
    PATH: [mockBinDir, gitBinDir].join(path.delimiter),
    GIT_CONFIG_GLOBAL: gitCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    XDG_CACHE_HOME: cacheDir,
    LOCALAPPDATA: cacheDir,
    CODEX_HOME: path.join(cacheDir, 'codex-home'),
    ...extraEnv,
  });
  return spawnSync(process.execPath, [REVIEW_SCRIPT, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
}

// ---------------------------------------------------------------------------
// Unit tests: high-risk path classification, numstat/raw-diff parsing, diffing
// ---------------------------------------------------------------------------

test('#1091: isHighRiskReviewPath identifies security/hook/CI paths cross-platform and excludes tests/docs', () => {
  for (const risky of [
    '.githooks/pre-commit',
    '.github/workflows/ci.yml',
    'scripts/adversarial-review.mjs',
    'src/fs-safe.js',
    'src/subprocess.js',
    'src/net.js',
    'src/self-update.js',
    'src/self-update/apply-npm.js',
    'src\\self-update\\apply-release.js',
    'src/mcp-server.js',
    'src/remote/server.js',
    'src\\remote\\server.js',
    './src/fs-safe.js',
    'src/auth-helper.js',
    'lib/token_store.ts',
    'scripts/sandbox-runner.sh',
  ]) {
    assert.equal(isHighRiskReviewPath(risky), true, `expected high-risk: ${risky}`);
  }

  for (const normal of [
    'app.js',
    'src/cli/status.js',
    'src/tui/render.js',
    'test/auth-helper.test.js',
    'tests/secret.js',
    '__tests__/token.js',
    'docs/security.md',
    '',
    null,
    undefined,
  ]) {
    assert.equal(isHighRiskReviewPath(normal), false, `expected non-high-risk: ${String(normal)}`);
  }
});

test('#1091: parseNumstatZ handles normal, binary, rename, and spaced filenames', () => {
  const sample = [
    '12\t3\tsrc/app.js',
    '-\t-\tassets/logo with spaces.png',
    '5\t2\t',
    '.githooks/pre-commit',
    'scripts/hook-copy.sh',
    '20\t10\tsrc/fs-safe.js',
    '',
  ].join('\0');

  const stats = parseNumstatZ(sample);
  assert.equal(stats.fileCount, 4);
  assert.equal(stats.addedLines, 37);
  assert.equal(stats.deletedLines, 15);
  assert.equal(stats.changedLines, 52);
  assert.equal(stats.binaryFiles, 1);
  assert.deepEqual(stats.files, [
    'src/app.js',
    'assets/logo with spaces.png',
    'scripts/hook-copy.sh',
    'src/fs-safe.js',
  ]);
  // Rename FROM .githooks/pre-commit still counts as high-risk alongside src/fs-safe.js
  assert.deepEqual(stats.highRiskFiles, ['scripts/hook-copy.sh', 'src/fs-safe.js']);

  assert.deepEqual(parseNumstatZ(''), {
    fileCount: 0,
    addedLines: 0,
    deletedLines: 0,
    changedLines: 0,
    binaryFiles: 0,
    files: [],
    highRiskFiles: [],
  });
});

test('#1091: parseRawDiffZ and diffStagedFileStates detect added, modified, removed, and prototype-named files', () => {
  const oid1 = '1'.repeat(40);
  const oid2 = '2'.repeat(40);
  const oid3 = '3'.repeat(40);
  const rawPrev = [
    `:100644 100644 ${oid1} ${oid2} M`,
    'src/a.js',
    `:100644 100644 ${oid1} ${oid2} M`,
    'src/unchanged.js',
    `:100644 100644 ${oid1} ${oid2} M`,
    'constructor',
    '',
  ].join('\0');
  const rawCurr = [
    `:100644 100644 ${oid1} ${oid3} M`,
    'src/a.js',
    `:100644 100644 ${oid1} ${oid2} M`,
    'src/unchanged.js',
    `:000000 100644 ${'0'.repeat(40)} ${oid3} A`,
    'src/new.js',
    '',
  ].join('\0');

  const prev = parseRawDiffZ(rawPrev);
  const curr = parseRawDiffZ(rawCurr);
  assert.equal(Object.getPrototypeOf(prev.states), null);
  assert.equal(prev.truncated, false);
  assert.match(prev.digest || '', /^[0-9a-f]{16}$/);
  assert.equal(prev.states.constructor, `M:100644:${'2'.repeat(12)}`);
  assert.deepEqual(
    diffStagedFileStates(prev.states, curr.states, { prevDigest: prev.digest, currDigest: curr.digest }),
    ['constructor', 'src/a.js', 'src/new.js']
  );
  assert.deepEqual(
    diffStagedFileStates(prev.states, prev.states, { prevDigest: prev.digest, currDigest: prev.digest }),
    []
  );
  assert.equal(diffStagedFileStates({}, curr.states), null);
  assert.equal(diffStagedFileStates(null, curr.states), null);

  // Mode-only change (e.g. chmod +x on a hook) must be detected even when blob OID is unchanged
  const hookNonExec = parseRawDiffZ(`:000000 100644 ${'0'.repeat(40)} ${oid2} A\0.githooks/pre-commit\0`);
  const hookExec = parseRawDiffZ(`:000000 100755 ${'0'.repeat(40)} ${oid2} A\0.githooks/pre-commit\0`);
  assert.deepEqual(
    diffStagedFileStates(hookNonExec.states, hookExec.states, {
      prevDigest: hookNonExec.digest,
      currDigest: hookExec.digest,
    }),
    ['.githooks/pre-commit']
  );

  // Raw Buffer hashing distinguishes distinct non-UTF-8 Linux path bytes and marks snapshot incomplete
  const rawBad1 = Buffer.concat([
    Buffer.from(`:000000 100644 ${'0'.repeat(40)} ${oid2} A\0`, 'utf8'),
    Buffer.from([0x80, 0x2e, 0x6a, 0x73, 0x00]),
  ]);
  const rawBad2 = Buffer.concat([
    Buffer.from(`:000000 100644 ${'0'.repeat(40)} ${oid2} A\0`, 'utf8'),
    Buffer.from([0x81, 0x2e, 0x6a, 0x73, 0x00]),
  ]);
  const bad1 = parseRawDiffZ(rawBad1);
  const bad2 = parseRawDiffZ(rawBad2);
  assert.equal(bad1.truncated, true);
  assert.equal(bad2.truncated, true);
  assert.notEqual(bad1.digest, bad2.digest);
  assert.equal(
    diffStagedFileStates(bad1.states, bad2.states, {
      prevDigest: bad1.digest,
      currDigest: bad2.digest,
      prevTruncated: bad1.truncated,
      currTruncated: bad2.truncated,
    }),
    null
  );

  // Truncated (>100 files) snapshot where change happened past index 100 (or in both index 0 and 104) omits partial list
  const makeBigRaw = (headOid, tailOid) => {
    const tokens = [];
    for (let i = 0; i < 105; i++) {
      const o = i === 0 ? headOid : i === 104 ? tailOid : oid2;
      tokens.push(`:100644 100644 ${oid1} ${o} M`, `file_${String(i).padStart(3, '0')}.js`);
    }
    return `${tokens.join('\0')}\0`;
  };
  const big1 = parseRawDiffZ(makeBigRaw(oid2, oid2));
  const big2 = parseRawDiffZ(makeBigRaw(oid3, oid3));
  assert.equal(big1.truncated, true);
  assert.equal(big2.truncated, true);
  assert.notEqual(big1.digest, big2.digest);
  assert.equal(
    diffStagedFileStates(big1.states, big2.states, {
      prevDigest: big1.digest,
      currDigest: big2.digest,
      prevTruncated: big1.truncated,
      currTruncated: big2.truncated,
    }),
    null,
    'incomplete snapshot with differing digest must return null instead of a partial changed-file list'
  );
  assert.deepEqual(
    diffStagedFileStates(big1.states, big1.states, {
      prevDigest: big1.digest,
      currDigest: big1.digest,
      prevTruncated: big1.truncated,
      currTruncated: big1.truncated,
    }),
    [],
    'truncated snapshot with identical full digest proves nothing changed'
  );
});

// ---------------------------------------------------------------------------
// Unit tests: resolveStagedEffort diff-size/risk scaling, reset floor, schedules
// ---------------------------------------------------------------------------

test('#1091: resolveStagedEffort scales by diff size and risk while keeping small diffs fast', () => {
  // Small diff: unchanged R1 low -> R2 medium -> R3 high
  const small = { fileCount: 2, changedLines: 40, highRiskFiles: [] };
  assert.equal(resolveStagedEffort(1, 3, { diffStats: small }), 'low');
  assert.equal(resolveStagedEffort(2, 3, { diffStats: small }), 'medium');
  assert.equal(resolveStagedEffort(3, 3, { diffStats: small }), 'high');

  // Medium diff by file count (>= 8)
  const medFiles = { fileCount: DEFAULT_EFFORT_THRESHOLDS.mediumFiles, changedLines: 40, highRiskFiles: [] };
  assert.equal(resolveStagedEffort(1, 3, { diffStats: medFiles }), 'medium');
  assert.equal(resolveStagedEffort(2, 3, { diffStats: medFiles }), 'high');
  assert.equal(resolveStagedEffort(3, 3, { diffStats: medFiles }), 'high');

  // Medium diff by LOC (>= 250)
  const medLoc = { fileCount: 2, changedLines: DEFAULT_EFFORT_THRESHOLDS.mediumLoc, highRiskFiles: [] };
  assert.equal(resolveStagedEffort(1, 3, { diffStats: medLoc }), 'medium');
  assert.equal(resolveStagedEffort(2, 3, { diffStats: medLoc }), 'high');

  // Large diff by file count (>= 16, e.g. 25-35 file PRs) -> high immediately on R1
  const largeFiles = { fileCount: 28, changedLines: 120, highRiskFiles: [] };
  assert.equal(resolveStagedEffort(1, 3, { diffStats: largeFiles }), 'high');
  assert.equal(resolveStagedEffort(2, 3, { diffStats: largeFiles }), 'high');

  // Large diff by LOC (>= 800) -> high immediately on R1
  const largeLoc = { fileCount: 3, changedLines: DEFAULT_EFFORT_THRESHOLDS.highLoc, highRiskFiles: [] };
  assert.equal(resolveStagedEffort(1, 3, { diffStats: largeLoc }), 'high');

  // High-risk path: 1 risky file -> medium on R1, high on R2; 3 risky files or risky + medium LOC -> high on R1
  assert.equal(computeDiffEffortFloor({ files: ['src/fs-safe.js'], changedLines: 20 }), 'medium');
  assert.equal(resolveStagedEffort(1, 3, { diffStats: { files: ['src/fs-safe.js'], changedLines: 20 } }), 'medium');
  assert.equal(resolveStagedEffort(2, 3, { diffStats: { files: ['src/fs-safe.js'], changedLines: 20 } }), 'high');
  assert.equal(
    computeDiffEffortFloor({ files: ['src/fs-safe.js'], changedLines: DEFAULT_EFFORT_THRESHOLDS.mediumLoc }),
    'high'
  );
  assert.equal(
    computeDiffEffortFloor({ files: ['src/fs-safe.js', 'src/net.js', '.githooks/pre-commit'], changedLines: 15 }),
    'high'
  );

  // Custom thresholds and policy schedule
  assert.equal(
    resolveStagedEffort(1, 3, {
      diffStats: { fileCount: 4, changedLines: 50 },
      thresholds: { mediumFiles: 3, highFiles: 5 },
    }),
    'medium'
  );
  assert.equal(
    resolveStagedEffort(1, 3, {
      diffStats: small,
      schedule: ['medium', 'high', 'high'],
    }),
    'medium'
  );
  assert.equal(
    resolveStagedEffort(2, 3, {
      diffStats: small,
      schedule: ['medium', 'high', 'high'],
    }),
    'high'
  );
});

test('#1091: resolveStagedEffort honors post-reset and prior-max non-regressing floors', () => {
  const small = { fileCount: 1, changedLines: 5, highRiskFiles: [] };

  // Reset after Round 1 (low) -> never drops back to low; starts at medium, ramps to high on R2
  assert.equal(resolveStagedEffort(1, 3, { diffStats: small, wasReset: true, priorMaxEffort: 'low' }), POST_RESET_MIN_EFFORT);
  assert.equal(resolveStagedEffort(2, 3, { diffStats: small, wasReset: true, priorMaxEffort: 'low' }), 'high');

  // Reset after Round 3 (high) -> stays at high on post-reset Round 1
  assert.equal(resolveStagedEffort(1, 3, { diffStats: small, wasReset: true, effortFloor: 'high' }), 'high');

  // Non-regressing across rounds even if diff shrinks after a high-effort Round 1
  assert.equal(resolveStagedEffort(2, 3, { diffStats: small, priorMaxEffort: 'high' }), 'high');

  // Custom low schedule still respects post-reset floor
  assert.equal(resolveStagedEffort(1, 3, { diffStats: small, wasReset: true, schedule: ['low', 'low'] }), 'medium');

  assert.equal(maxEffort('low', null, 'high', 'medium'), 'high');
  assert.equal(maxEffort('invalid', undefined), null);
});

test('#1091: --effort and HM_REVIEW_EFFORT override precedence in parseCliArgs', () => {
  assert.equal(parseCliArgs([], {}).effort, null);
  assert.equal(parseCliArgs([], { HM_REVIEW_EFFORT: 'high' }).effort, 'high');
  assert.equal(parseCliArgs(['--effort', 'low'], { HM_REVIEW_EFFORT: 'high' }).effort, 'low');
  assert.equal(parseCliArgs(['--effort=medium'], { HM_REVIEW_EFFORT: 'low' }).effort, 'medium');
  assert.equal(parseCliArgs(['--effort', 'high'], {}).effort, 'high');
});

// ---------------------------------------------------------------------------
// Unit tests: buildPriorRoundContext, buildReviewPrompt, and diagnostic safety
// ---------------------------------------------------------------------------

test('#1091: buildPriorRoundContext returns null on Round 1 and builds concise redacted context on Round 2+', () => {
  const synthToken = ['gh', 'p_', '1234567890abcdefghij1234567890'].join('');
  const prior = [
    {
      round: 1,
      effort: 'medium',
      highFindings: [
        `Severity: HIGH — src/spawn.js:42 shell:true with token=${synthToken} in /Users/alice/repo`,
      ],
    },
  ];

  assert.equal(buildPriorRoundContext({ currentRound: 1, priorRounds: prior }), null);
  assert.equal(buildPriorRoundContext({ currentRound: 2, priorRounds: [] }), null);

  const ctx = buildPriorRoundContext({
    currentRound: 2,
    priorRounds: prior,
    changedSincePriorRound: ['src/spawn.js', 'test/spawn.test.js'],
    sanitizeOpts: { homeDir: '/Users/alice', hostname: 'workstation01' },
  });
  assert.ok(ctx);
  assert.match(ctx, /Follow-up pre-commit re-review context \(Round 2; prior blocked round\(s\): R1\)/);
  assert.match(ctx, /verifying that prior blocking findings \(most recently Round 1\) are cleanly fixed/i);
  assert.match(ctx, /Staged files changed since Round 1: src\/spawn\.js, test\/spawn\.test\.js\./);
  assert.match(ctx, /--- BEGIN PRIOR-ROUND FINDINGS ---/);
  assert.match(ctx, /- \[R1\] Severity: HIGH/);
  assert.match(ctx, /\[REDACTED\]/);
  assert.doesNotMatch(ctx, new RegExp(synthToken));
  assert.doesNotMatch(ctx, /\/Users\/alice/);
  assert.ok(ctx.length <= MAX_PRIOR_CONTEXT_CHARS);

  // Unchanged staged snapshot reports explicitly
  const unchangedCtx = buildPriorRoundContext({
    currentRound: 2,
    priorRounds: [{ round: 1, highFindings: [] }],
    changedSincePriorRound: [],
  });
  assert.ok(unchangedCtx);
  assert.match(unchangedCtx, /No staged file contents changed since Round 1\./);
  assert.doesNotMatch(unchangedCtx, /BEGIN PRIOR-ROUND FINDINGS/);

  // Bounding: caps findings list and changed files list, and long paths NEVER crowd out prior findings
  const manyFiles = Array.from({ length: MAX_PROMPT_CHANGED_FILES + 5 }, (_, i) => `src/f${i}.js`);
  const manyFindings = Array.from(
    { length: MAX_PROMPT_PRIOR_FINDINGS + 4 },
    (_, i) => `Severity: HIGH — finding ${i} ${'x'.repeat(250)}`
  );
  const bounded = buildPriorRoundContext({
    currentRound: 3,
    priorRounds: [{ round: 2, highFindings: manyFindings }],
    changedSincePriorRound: manyFiles,
  });
  assert.ok(bounded);
  assert.match(bounded, /\(\+\d+ more\)/);
  const findingBullets = bounded.split('\n').filter((l) => l.startsWith('- [R2] '));
  assert.ok(findingBullets.length >= 1 && findingBullets.length <= MAX_PROMPT_PRIOR_FINDINGS);
  assert.ok(bounded.length <= MAX_PRIOR_CONTEXT_CHARS);

  const longPaths = Array.from({ length: 20 }, (_, i) => `packages/very/long/nested/module_${i}/${'segment_'.repeat(18)}file_${i}.js`);
  const reservedFindings = buildPriorRoundContext({
    currentRound: 2,
    priorRounds: [{ round: 1, highFindings: ['Severity: HIGH — src/auth.js:10 bypasses signature check'] }],
    changedSincePriorRound: longPaths,
  });
  assert.ok(reservedFindings);
  assert.ok(reservedFindings.length <= MAX_PRIOR_CONTEXT_CHARS);
  assert.match(reservedFindings, /bypasses signature check/, 'long file lists must never crowd out prior blocking findings');

  // Verdict-less echoed prior-round findings mentioning "rate limit" / "HTTP 429" must NOT trigger false quota fallback
  const echoedWithQuotaWords = [
    'Follow-up pre-commit re-review context (Round 2; prior blocked round(s): R1):',
    '--- BEGIN PRIOR-ROUND FINDINGS ---',
    '- [R1] Severity: HIGH — src/net.js:90 HTTP 429 rate limit retry loops infinitely',
    '--- END PRIOR-ROUND FINDINGS ---',
    'Reviewing the change now.',
  ].join('\n');
  assert.equal(
    detectCodexFallbackReason(
      { notFound: false, spawnError: null, code: 0, signal: null, stdout: echoedWithQuotaWords, stderr: '' },
      { isPreCommit: true }
    ),
    null
  );
  // Control: real quota error outside the delimited prompt block MUST still trigger fallback
  assert.ok(
    detectCodexFallbackReason(
      { notFound: false, spawnError: null, code: 0, signal: null, stdout: echoedWithQuotaWords, stderr: 'HTTP 429 Too Many Requests\n' },
      { isPreCommit: true }
    )
  );

  // buildReviewPrompt embeds priorRoundContext when present and omits it when null
  const r1Prompt = buildReviewPrompt({ scopeInstruction: 'Review staged.', isPreCommit: true });
  const r2Prompt = buildReviewPrompt({ scopeInstruction: 'Review staged.', isPreCommit: true, priorRoundContext: ctx });
  assert.doesNotMatch(r1Prompt, /Follow-up pre-commit re-review context/);
  assert.match(r2Prompt, /Follow-up pre-commit re-review context/);
});

// ---------------------------------------------------------------------------
// Unit tests: floor.json persistence, resetReviewRoundState, tampering safety
// ---------------------------------------------------------------------------

test('#1091: resetReviewRoundState persists non-regressing 0600 floor.json, rejects tampering, and clears on PASS', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1091-floor-'));
  try {
    const repoKey = 'a'.repeat(16);
    const headOid = 'b'.repeat(40);
    const roundDir = path.join(tempRoot, 'hm-review-rounds', repoKey, headOid);
    fs.mkdirSync(path.dirname(roundDir), { recursive: true });

    // Record R1 low with stagedFileStates
    assert.equal(
      recordBlockedReviewRound(roundDir, {
        headOid,
        effort: 'low',
        highFindings: ['Severity: HIGH — bug in src/a.js'],
        stagedFileStates: { 'src/a.js': `M:${'1'.repeat(12)}` },
      }),
      true
    );
    const s1 = readReviewRoundState(roundDir, headOid);
    assert.equal(s1.roundsBlocked, 1);
    assert.equal(s1.priorMaxEffort, 'low');
    assert.equal(s1.effortFloor, null);
    assert.equal(s1.wasReset, false);
    assert.equal(s1.priorRounds[0].stagedFileStates['src/a.js'], `M:${'1'.repeat(12)}`);

    // Reset after R1 low -> floor becomes medium (never low)
    const res1 = resetReviewRoundState(roundDir, headOid);
    assert.equal(res1.ok, true);
    assert.equal(res1.effortFloor, 'medium');
    const afterReset1 = readReviewRoundState(roundDir, headOid);
    assert.equal(afterReset1.roundsBlocked, 0);
    assert.equal(afterReset1.effortFloor, 'medium');
    assert.equal(afterReset1.priorMaxEffort, 'medium');
    assert.equal(afterReset1.wasReset, true);
    assert.equal(afterReset1.invalidFile, false);

    if (process.platform !== 'win32') {
      const mode = fs.lstatSync(path.join(roundDir, 'floor.json')).mode & 0o777;
      assert.equal(mode, 0o600, 'floor.json must be written with 0600 permissions');
    }

    // Record a high-effort block, then reset again -> floor promotes to high and never regresses
    assert.equal(recordBlockedReviewRound(roundDir, { headOid, effort: 'high' }), true);
    const res2 = resetReviewRoundState(roundDir, headOid);
    assert.equal(res2.ok, true);
    assert.equal(res2.effortFloor, 'high');
    // Resetting a third time with no blocks preserves high floor
    const res3 = resetReviewRoundState(roundDir, headOid);
    assert.equal(res3.ok, true);
    assert.equal(res3.effortFloor, 'high');
    assert.equal(readReviewRoundState(roundDir, headOid).effortFloor, 'high');

    // Clear on PASS removes floor.json and roundDir
    clearReviewRoundState(roundDir, headOid);
    assert.equal(fs.existsSync(roundDir), false);

    // Tampered floor.json (wrong headOid) must fail closed and NOT be deleted by clearReviewRoundState
    fs.mkdirSync(roundDir, { recursive: true });
    const badFloor = path.join(roundDir, 'floor.json');
    fs.writeFileSync(
      badFloor,
      JSON.stringify({ schema: 'hm-review-floor-v1', headOid: 'c'.repeat(40), effortFloor: 'high' }),
      'utf8'
    );
    assert.equal(readReviewRoundState(roundDir, headOid).invalidFile, true);
    assert.equal(resetReviewRoundState(roundDir, headOid).ok, false);
    clearReviewRoundState(roundDir, headOid);
    assert.equal(fs.existsSync(badFloor), true, 'clearReviewRoundState must never delete an invalid/foreign floor.json');

    // Symlinked floor.json on POSIX must also be rejected
    if (process.platform !== 'win32') {
      fs.unlinkSync(badFloor);
      const outside = path.join(tempRoot, 'outside.json');
      fs.writeFileSync(
        outside,
        JSON.stringify({ schema: 'hm-review-floor-v1', headOid, effortFloor: 'high' }),
        'utf8'
      );
      fs.symlinkSync(outside, badFloor);
      assert.equal(readReviewRoundState(roundDir, headOid).invalidFile, true);
      assert.equal(resetReviewRoundState(roundDir, headOid).ok, false);
    }
  } finally {
    rmTemp(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Subprocess tests: end-to-end diff-size effort, reset floor, precedence, R2+ context
// ---------------------------------------------------------------------------

test('#1091 subprocess: large diffs start at effort high, medium/risky diffs start at medium, and overrides win', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1091-diffsize-'));
  try {
    const { repoDir, gitCfg, git } = createTempRepo(tempRoot);
    const gitBinDir = createIsolatedGitPathDir(tempRoot);
    const mockBinDir = path.join(tempRoot, 'mock-bin');
    const cacheDir = path.join(tempRoot, 'cache');
    const stateGitDir = path.join(tempRoot, 'state-git');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(stateGitDir, { recursive: true });
    const codexRec = path.join(tempRoot, 'codex.json');

    createMockCli(
      mockBinDir,
      'codex',
      makeMockCodexScript({ recordFile: codexRec, stdout: 'codex\nClean.\nVERDICT: PASS\n' })
    );

    const run = (args, extraEnv = {}) =>
      runDriverSubprocess({
        cwd: repoDir,
        gitCfg,
        mockBinDir,
        gitBinDir,
        cacheDir,
        args,
        extraEnv: { HM_REVIEW_GIT_DIR: stateGitDir, ...extraEnv },
      });

    // 1. High-risk file (.githooks/pre-commit) with small diff -> Round 1 starts at medium
    fs.mkdirSync(path.join(repoDir, '.githooks'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.githooks', 'pre-commit'), '#!/bin/sh\necho ok\n', 'utf8');
    git(['add', '.githooks/pre-commit']);
    const riskyR1 = run(['--pre-commit'], { HM_REVIEW_HEAD_OID: '1'.repeat(40) });
    assert.equal(riskyR1.status, 0, riskyR1.stderr);
    assert.match(riskyR1.stdout, /Round 1\/3 \(effort: medium\)/);
    assert.ok(JSON.parse(fs.readFileSync(codexRec, 'utf8')).argv.includes('model_reasoning_effort="medium"'));
    fs.unlinkSync(codexRec);

    // 2. Large diff (18 staged files) -> Round 1 immediately starts at high
    for (let i = 0; i < 18; i++) {
      const f = path.join(repoDir, `mod_${i}.js`);
      fs.writeFileSync(f, `export const v${i} = ${i};\n`, 'utf8');
      git(['add', `mod_${i}.js`]);
    }
    const largeR1 = run(['--pre-commit'], { HM_REVIEW_HEAD_OID: '2'.repeat(40) });
    assert.equal(largeR1.status, 0, largeR1.stderr);
    assert.match(largeR1.stdout, /Round 1\/3 \(effort: high\)/);
    assert.ok(JSON.parse(fs.readFileSync(codexRec, 'utf8')).argv.includes('model_reasoning_effort="high"'));
    fs.unlinkSync(codexRec);

    // 3. HM_REVIEW_EFFORT=low overrides large diff
    const envOverride = run(['--pre-commit'], { HM_REVIEW_HEAD_OID: '2'.repeat(40), HM_REVIEW_EFFORT: 'low' });
    assert.equal(envOverride.status, 0, envOverride.stderr);
    assert.match(envOverride.stdout, /Round 1\/3 \(effort: low\)/);
    assert.ok(JSON.parse(fs.readFileSync(codexRec, 'utf8')).argv.includes('model_reasoning_effort="low"'));
    fs.unlinkSync(codexRec);

    // 4. --effort medium overrides HM_REVIEW_EFFORT=low AND large diff
    const cliOverride = run(['--pre-commit', '--effort', 'medium'], {
      HM_REVIEW_HEAD_OID: '2'.repeat(40),
      HM_REVIEW_EFFORT: 'low',
    });
    assert.equal(cliOverride.status, 0, cliOverride.stderr);
    assert.match(cliOverride.stdout, /Round 1\/3 \(effort: medium\)/);
    assert.ok(JSON.parse(fs.readFileSync(codexRec, 'utf8')).argv.includes('model_reasoning_effort="medium"'));
  } finally {
    rmTemp(tempRoot);
  }
});

test('#1091 subprocess: HM_REVIEW_RESET_ROUNDS=1 preserves non-regressing effort floor and Round 2+ injects concise prior context', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1091-reset-ctx-'));
  try {
    const { repoDir, gitCfg, git } = createTempRepo(tempRoot);
    const gitBinDir = createIsolatedGitPathDir(tempRoot);
    const mockBinDir = path.join(tempRoot, 'mock-bin');
    const cacheDir = path.join(tempRoot, 'cache');
    const stateGitDir = path.join(tempRoot, 'state-git');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(stateGitDir, { recursive: true });
    const codexRec = path.join(tempRoot, 'codex.json');
    const claudeRec = path.join(tempRoot, 'claude.json');
    const headOid = '9'.repeat(40);
    const stateDir = resolveReviewRoundDir(
      SYSTEM_GIT_BIN,
      { HM_REVIEW_GIT_DIR: stateGitDir, XDG_CACHE_HOME: cacheDir, LOCALAPPDATA: cacheDir },
      headOid
    );
    assert.ok(stateDir);

    // Stage a small 1-file change
    fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 2;\n', 'utf8');
    git(['add', 'app.js']);

    const secretTok = ['gh', 'p_', 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'].join('');
    createMockCli(
      mockBinDir,
      'codex',
      makeMockCodexScript({
        recordFile: codexRec,
        stdout: `codex\n- Severity: HIGH\n  Location: app.js:1\n  Failure scenario: Missing bounds check near ${secretTok}\nVERDICT: BLOCK\n`,
      })
    );
    createMockCli(
      mockBinDir,
      'claude',
      makeMockClaudeScript({
        recordFile: claudeRec,
        reviewText: 'Verified prior fix.\nVERDICT: PASS',
      })
    );

    const run = (args, extraEnv = {}) =>
      runDriverSubprocess({
        cwd: repoDir,
        gitCfg,
        mockBinDir,
        gitBinDir,
        cacheDir,
        args,
        extraEnv: { HM_REVIEW_GIT_DIR: stateGitDir, HM_REVIEW_HEAD_OID: headOid, ...extraEnv },
      });

    // Round 1 -> low, NO prior-round context in prompt
    const r1 = run(['--pre-commit']);
    assert.equal(r1.status, 1);
    assert.match(r1.stdout, /Round 1\/3 \(effort: low\)/);
    const rec1 = JSON.parse(fs.readFileSync(codexRec, 'utf8'));
    assert.doesNotMatch(rec1.stdin, /Follow-up pre-commit re-review context/);
    fs.unlinkSync(codexRec);

    // Modify app.js and stage for Round 2
    fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 3;\n', 'utf8');
    git(['add', 'app.js']);

    // Round 2 -> medium, MUST include concise prior-round context + changed file + redacted finding
    const r2 = run(['--pre-commit']);
    assert.equal(r2.status, 1);
    assert.match(r2.stdout, /Round 2\/3 \(effort: medium\)/);
    const rec2 = JSON.parse(fs.readFileSync(codexRec, 'utf8'));
    assert.match(rec2.stdin, /Follow-up pre-commit re-review context \(Round 2; prior blocked round\(s\): R1\)/);
    assert.match(rec2.stdin, /Staged files changed since Round 1: app\.js\./);
    assert.match(rec2.stdin, /Missing bounds check/);
    assert.doesNotMatch(rec2.stdin, new RegExp(secretTok));
    fs.unlinkSync(codexRec);

    // Round 3 -> high, blocks -> hits round limit (3/3)
    const r3 = run(['--pre-commit']);
    assert.equal(r3.status, 1);
    assert.match(r3.stdout, /Round 3\/3 \(effort: high\)/);
    assert.match(r3.stderr, /ROUND LIMIT REACHED \(3\/3\)/);
    fs.unlinkSync(codexRec);

    // Reset via HM_REVIEW_RESET_ROUNDS=1 -> Round 1/3 MUST stay at effort: high (NEVER drop back to low!)
    const postResetR1 = run(['--pre-commit'], { HM_REVIEW_RESET_ROUNDS: '1' });
    assert.equal(postResetR1.status, 1);
    assert.match(postResetR1.stdout, /Round 1\/3 \(effort: high\)/);
    const recReset1 = JSON.parse(fs.readFileSync(codexRec, 'utf8'));
    assert.ok(recReset1.argv.includes('model_reasoning_effort="high"'));
    fs.unlinkSync(codexRec);

    // Explicit --effort low still overrides the persisted post-reset high floor
    const explicitLow = run(['--pre-commit', '--effort', 'low'], { HM_REVIEW_EFFORT: 'high' });
    assert.equal(explicitLow.status, 1);
    assert.match(explicitLow.stdout, /Round 2\/3 \(effort: low\)/);
    assert.ok(JSON.parse(fs.readFileSync(codexRec, 'utf8')).argv.includes('model_reasoning_effort="low"'));
    fs.unlinkSync(codexRec);

    // Next automatic round (Round 3 without HM_REVIEW_RESET_ROUNDS) via Claude ALSO gets high effort & prior context and clears floor.json on PASS
    const claudePass = run(['--pre-commit', '--reviewer', 'claude']);
    assert.equal(claudePass.status, 0, claudePass.stderr);
    assert.match(claudePass.stdout, /Round 3\/3 \(effort: high\)/);
    const recClaude = JSON.parse(fs.readFileSync(claudeRec, 'utf8'));
    assert.equal(recClaude.argv[recClaude.argv.indexOf('--effort') + 1], 'high');
    assert.match(recClaude.stdin, /Follow-up pre-commit re-review context \(Round 3; prior blocked round\(s\): R1, R2\)/);
    assert.equal(fs.existsSync(stateDir), false, 'PASS must remove floor.json and round state directory');
  } finally {
    rmTemp(tempRoot);
  }
});

test('#1091: copied standalone scripts/adversarial-review.mjs loads cleanly without sibling repo files', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1091-lone-'));
  try {
    const lone = path.join(tempRoot, 'adversarial-review.mjs');
    fs.copyFileSync(REVIEW_SCRIPT, lone);
    const mod = await import(pathToFileURL(lone).href);
    assert.equal(typeof mod.resolveStagedEffort, 'function');
    assert.equal(typeof mod.resetReviewRoundState, 'function');
    assert.equal(typeof mod.buildPriorRoundContext, 'function');
    assert.equal(mod.resolveStagedEffort(1, 3, { diffStats: { fileCount: 20, changedLines: 100 } }), 'high');
  } finally {
    rmTemp(tempRoot);
  }
});

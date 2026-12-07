import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_CLAUDE_MODEL,
  MAX_CLAUDE_DIFF_CHARS,
  buildClaudeArgs,
  buildCodexArgs,
  detectCodexFallbackReason,
  extractPreCommitAssessment,
  finalizeReviewResult,
  isCodexQuotaOrUnavailable,
  parseCliArgs,
  prepareClaudeDiffPayload,
  resolveSafeCliBin,
} from '../scripts/adversarial-review.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const REVIEW_SCRIPT = path.join(REPO_ROOT, 'scripts', 'adversarial-review.mjs');

const GIT_REPO_ENV_VARS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_SUPER_PREFIX',
  'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_EXTERNAL_DIFF',
]);

const REVIEW_OVERRIDE_ENV_VARS = new Set([
  'HM_REVIEWER',
  'HM_REVIEW_FALLBACK',
  'HM_REVIEW_CLAUDE_MODEL',
  'SKIP_CODEX_REVIEW',
  'CODEX_REVIEW_FAIL_OPEN',
  'CLAUDE_CODE_SAFE_MODE',
]);

function stripEnvVars(baseEnv, namesToStrip, { stripPath = false } = {}) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (namesToStrip.has(upper) || (stripPath && upper === 'PATH')) {
      delete env[key];
    }
  }
  return env;
}

function findSystemGitBin() {
  const isWin = process.platform === 'win32';
  const pathKey = isWin ? Object.keys(process.env).find((k) => k.toLowerCase() === 'path') : 'PATH';
  const pathVal = pathKey ? process.env[pathKey] || '' : '';
  const names = isWin ? ['git.exe'] : ['git'];

  for (const rawDir of pathVal.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const name of names) {
      const cand = path.join(dir, name);
      try {
        const st = fs.statSync(cand);
        if (!st.isFile()) continue;
        if (!isWin) fs.accessSync(cand, fs.constants.X_OK);
        return cand;
      } catch {}
    }
  }
  throw new Error('Could not locate git executable on host PATH for tests');
}

const SYSTEM_GIT_BIN = findSystemGitBin();

function createIsolatedGitPathDir(tempRoot) {
  const gitDir = path.dirname(SYSTEM_GIT_BIN);
  const checkNames =
    process.platform === 'win32'
      ? ['codex.exe', 'codex.cmd', 'codex.bat', 'claude.exe', 'claude.cmd', 'claude.bat']
      : ['codex', 'claude'];
  const hasRealReviewer = checkNames.some((n) => fs.existsSync(path.join(gitDir, n)));
  if (!hasRealReviewer) {
    return gitDir;
  }

  // Host git dir also contains codex/claude (e.g. /usr/local/bin); expose only git via symlink.
  const isolatedGitDir = path.join(tempRoot, 'git-only-bin');
  fs.mkdirSync(isolatedGitDir, { recursive: true });
  const linkName = process.platform === 'win32' ? 'git.exe' : 'git';
  fs.symlinkSync(SYSTEM_GIT_BIN, path.join(isolatedGitDir, linkName));
  return isolatedGitDir;
}

/**
 * Create a cross-platform mock CLI binary (`codex` or `claude`) inside `binDir`.
 * Uses CommonJS so extensionless POSIX scripts work cleanly on all supported Node >= 20 versions.
 * On Windows, writes a `.cmd` shim unwrapped directly to Node.js (`shell: false`).
 */
function createMockCli(binDir, name, scriptBody) {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const scriptName = `_${name}-mock.cjs`;
    const scriptPath = path.join(binDir, scriptName);
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(scriptPath, scriptBody, 'utf8');
    fs.writeFileSync(cmdPath, `@ECHO off\r\nnode "%~dp0\\${scriptName}" %*\r\n`, 'utf8');
    return { binPath: cmdPath, scriptPath };
  }

  const binPath = path.join(binDir, name);
  fs.writeFileSync(binPath, `#!${process.execPath}\n${scriptBody}`, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return { binPath, scriptPath: binPath };
}

function makeMockScript({ recordFile, stdout = '', stderr = '', exitCode = 0 }) {
  return [
    "const fs = require('node:fs');",
    `const recordFile = ${JSON.stringify(recordFile)};`,
    'const chunks = [];',
    "process.stdin.on('data', (c) => chunks.push(c));",
    "process.stdin.on('end', () => {",
    "  const stdin = Buffer.concat(chunks).toString('utf8');",
    '  const record = {',
    '    argv: process.argv.slice(2),',
    '    stdin,',
    '    safeModeEnv: process.env.CLAUDE_CODE_SAFE_MODE || null,',
    '  };',
    "  fs.writeFileSync(recordFile, JSON.stringify(record), 'utf8');",
    stdout ? `  process.stdout.write(${JSON.stringify(stdout)});` : '',
    stderr ? `  process.stderr.write(${JSON.stringify(stderr)});` : '',
    `  process.exit(${Number(exitCode)});`,
    '});',
    'process.stdin.resume();',
  ]
    .filter(Boolean)
    .join('\n');
}

function createTempGitRepo(tempRoot) {
  const repoDir = path.join(tempRoot, 'repo');
  const emptyGitConfig = path.join(tempRoot, 'empty.gitconfig');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(emptyGitConfig, '', 'utf8');

  const gitEnv = {
    ...stripEnvVars(process.env, GIT_REPO_ENV_VARS),
    GIT_CONFIG_GLOBAL: emptyGitConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (args) => {
    const res = spawnSync(SYSTEM_GIT_BIN, args, {
      cwd: repoDir,
      env: gitEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  };

  git(['init', '-q']);
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 1;\n', 'utf8');
  git(['add', 'app.js']);
  git(['commit', '-q', '--no-verify', '-m', 'init']);

  // Stage a change for --pre-commit runs
  fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const x = 2;\n', 'utf8');
  git(['add', 'app.js']);
  return repoDir;
}

function runReviewSubprocess({ cwd, args = [], pathDirs = [], extraEnv = {} }) {
  const toStrip = new Set([...GIT_REPO_ENV_VARS, ...REVIEW_OVERRIDE_ENV_VARS]);
  const env = stripEnvVars(process.env, toStrip, { stripPath: true });
  env.PATH = pathDirs.join(path.delimiter);
  Object.assign(env, extraEnv);

  return spawnSync(process.execPath, [REVIEW_SCRIPT, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
}

// ---------------------------------------------------------------------------
// Unit tests: CLI args & env validation
// ---------------------------------------------------------------------------

test('parseCliArgs defaults and flag/env overrides', () => {
  const def = parseCliArgs([], {});
  assert.equal(def.reviewer, 'auto');
  assert.equal(def.fallback, 'claude');
  assert.equal(def.fallbackModel, DEFAULT_CLAUDE_MODEL);
  assert.equal(DEFAULT_CLAUDE_MODEL, 'claude-opus-5-5');

  const fromEnv = parseCliArgs([], {
    HM_REVIEWER: 'claude',
    HM_REVIEW_FALLBACK: 'none',
    HM_REVIEW_CLAUDE_MODEL: 'claude-sonnet-4-5',
  });
  assert.equal(fromEnv.reviewer, 'claude');
  assert.equal(fromEnv.fallback, 'none');
  assert.equal(fromEnv.fallbackModel, 'claude-sonnet-4-5');

  const cliWins = parseCliArgs(
    ['--reviewer', 'codex', '--fallback-model=claude-sonnet-4-6'],
    { HM_REVIEWER: 'claude', HM_REVIEW_CLAUDE_MODEL: 'claude-opus-5-5' }
  );
  assert.equal(cliWins.reviewer, 'codex');
  assert.equal(cliWins.fallbackModel, 'claude-sonnet-4-6');

  const helpRes = parseCliArgs(['--help'], { HM_REVIEWER: 'bogus', HM_REVIEW_FALLBACK: 'bogus' });
  assert.equal(helpRes.showHelp, true);
});

test('parseCliArgs strictly rejects invalid reviewer, fallback, and fallback-model values', () => {
  assert.throws(() => parseCliArgs(['--reviewer', 'invalid'], {}), /Invalid --reviewer/);
  assert.throws(() => parseCliArgs(['--reviewer='], {}), /Invalid --reviewer/);
  assert.throws(() => parseCliArgs(['--reviewer'], {}), /Missing value for --reviewer/);
  assert.throws(() => parseCliArgs([], { HM_REVIEWER: 'gemini' }), /Invalid HM_REVIEWER/);
  assert.throws(() => parseCliArgs([], { HM_REVIEW_FALLBACK: 'openai' }), /Invalid HM_REVIEW_FALLBACK/);
  assert.throws(() => parseCliArgs(['--fallback-model', 'bad model!'], {}), /Invalid --fallback-model/);
  assert.throws(() => parseCliArgs([], { HM_REVIEW_CLAUDE_MODEL: 'bad;cmd' }), /Invalid HM_REVIEW_CLAUDE_MODEL/);
});

// ---------------------------------------------------------------------------
// Unit tests: argument builders
// ---------------------------------------------------------------------------

test('buildClaudeArgs builds hardened read-only headless args with --restricted and without Bash or project hooks', () => {
  const fallbackArgs = buildClaudeArgs({ model: 'gpt-5.4', isFallback: true });
  assert.deepEqual(fallbackArgs, [
    '-p',
    '--model',
    'claude-opus-5-5',
    '--permission-mode',
    'plan',
    '--no-session-persistence',
    '--restricted',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--safe-mode',
    '--tools',
    'Read,Grep,Glob',
    '--allowedTools',
    'Read,Grep,Glob',
  ]);

  const customFallbackArgs = buildClaudeArgs({
    model: 'gpt-5.4',
    fallbackModel: 'claude-sonnet-4-5',
    isFallback: true,
  });
  assert.equal(customFallbackArgs[customFallbackArgs.indexOf('--model') + 1], 'claude-sonnet-4-5');

  const directWithModel = buildClaudeArgs({
    model: 'sonnet',
    fallbackModel: 'claude-opus-5-5',
    isFallback: false,
  });
  assert.equal(directWithModel[directWithModel.indexOf('--model') + 1], 'sonnet');

  const directDefault = buildClaudeArgs({ model: null, isFallback: false });
  assert.equal(directDefault[directDefault.indexOf('--model') + 1], 'claude-opus-5-5');

  const codexArgs = buildCodexArgs({ model: 'gpt-5.4' });
  assert.deepEqual(codexArgs, ['review', '-c', 'model="gpt-5.4"', '-']);
});

// ---------------------------------------------------------------------------
// Unit tests: quota/rate-limit/unavailability detection
// ---------------------------------------------------------------------------

test('isCodexQuotaOrUnavailable detects missing binary and explicit quota/rate-limit errors', () => {
  assert.equal(isCodexQuotaOrUnavailable({ notFound: true }), true);
  assert.equal(isCodexQuotaOrUnavailable({ spawnError: Object.assign(new Error('not found'), { code: 'ENOENT' }) }), true);
  assert.equal(isCodexQuotaOrUnavailable({ spawnError: Object.assign(new Error('denied'), { code: 'EACCES' }) }), false);
  assert.equal(isCodexQuotaOrUnavailable({ code: null, signal: 'SIGINT', stderr: 'usage limit' }), false);

  const quotaMessages = [
    "You've hit your usage limit. Upgrade to Plus or purchase more credits.",
    'Error: rate limit exceeded for organization',
    'HTTP/2 429 Too Many Requests',
    'API returned 429',
    '429',
    'error_code: insufficient_quota',
    'Request rejected: quota exceeded',
    'Please purchase more credits to continue',
    'Limit reached. Try again at 17:30 UTC.',
    'Account billing hard limit reached',
    'Error: please check your billing details',
  ];

  for (const msg of quotaMessages) {
    assert.equal(
      isCodexQuotaOrUnavailable({ code: 1, stdout: '', stderr: msg }),
      true,
      `Expected fallback for stderr: ${msg}`
    );
  }

  // Exit 0 missing verdict in pre-commit mode with quota message triggers fallback
  assert.equal(
    isCodexQuotaOrUnavailable(
      { code: 0, stdout: "You've hit your usage limit. Try again at 4:00 PM.", stderr: '' },
      { isPreCommit: true }
    ),
    true
  );

  // Non-pre-commit exit 0 with empty stdout and quota stderr triggers fallback
  assert.equal(
    isCodexQuotaOrUnavailable(
      { code: 0, stdout: '', stderr: 'Error: rate limit exceeded' },
      { isPreCommit: false }
    ),
    true
  );
});

test('isCodexQuotaOrUnavailable NEVER falls back on valid VERDICT: BLOCK/PASS, file paths, or transcripts', () => {
  // Valid VERDICT: BLOCK even if review text discusses quota/429/rate-limit strings
  assert.equal(
    isCodexQuotaOrUnavailable(
      {
        code: 0,
        stdout: 'codex\n- [HIGH] Missing handling for HTTP 429 rate limit and usage limit.\nVERDICT: BLOCK\n',
        stderr: '',
      },
      { isPreCommit: true }
    ),
    false
  );
  assert.equal(
    isCodexQuotaOrUnavailable(
      {
        code: 1,
        stdout: 'Found billing limit bug on line 429.\nVERDICT: BLOCK\n',
        stderr: '',
      },
      { isPreCommit: true }
    ),
    false
  );

  // Native Codex P0/P1 block never falls back
  assert.equal(
    isCodexQuotaOrUnavailable(
      {
        code: 0,
        stdout: 'Full review comments:\n- [P1] Bug when handling 429 rate limit responses.\n',
        stderr: '',
      },
      { isPreCommit: true }
    ),
    false
  );

  // Valid VERDICT: PASS never falls back even if diff text mentions quota terms
  assert.equal(
    isCodexQuotaOrUnavailable(
      {
        code: 0,
        stdout: 'Reviewed rate limit and usage limit logic. Looks solid.\nVERDICT: PASS\n',
        stderr: '',
      },
      { isPreCommit: true }
    ),
    false
  );

  // Non-pre-commit exit 0 with review prose mentioning 429/billing does not false-positive
  assert.equal(
    isCodexQuotaOrUnavailable(
      {
        code: 0,
        stdout: 'Code review complete: rate limit, billing limit, and HTTP 429 paths look clean.\n',
        stderr: '',
      },
      { isPreCommit: false }
    ),
    false
  );

  // Non-quota failures including file paths like billing/service.js or src/rate-limit.js must NOT trigger fallback
  assert.equal(
    isCodexQuotaOrUnavailable({ code: 1, stdout: '', stderr: 'fatal: cannot read billing/service.js' }),
    false
  );
  assert.equal(
    isCodexQuotaOrUnavailable({ code: 1, stdout: '', stderr: 'fatal: cannot read src/rate-limit.js' }),
    false
  );
  assert.equal(
    isCodexQuotaOrUnavailable({ code: 1, stdout: '', stderr: 'SyntaxError at line 429 in file.js' }),
    false
  );
  assert.equal(
    isCodexQuotaOrUnavailable({
      code: 1,
      stdout: 'exec\n+ const msg = "usage limit";\ncodex\nfatal: internal error\n',
      stderr: '',
    }),
    false
  );
  assert.equal(
    isCodexQuotaOrUnavailable({
      code: 1,
      stdout: 'diff --git a/a.js b/a.js\n+ throw new Error("usage limit");\n- // rate limit\nfatal: parser crash\n',
      stderr: '',
    }),
    false
  );
  // Diff or exec transcripts on stderr must NOT trigger fallback
  assert.equal(
    isCodexQuotaOrUnavailable({
      code: 1,
      stdout: '',
      stderr: 'diff --git a/client.js b/client.js\n+// rate limit\nfatal: repository unavailable\n',
    }),
    false
  );
  assert.equal(
    isCodexQuotaOrUnavailable({
      code: 1,
      stdout: '',
      stderr: 'exec\n"pwsh" -Command git diff\n succeeded in 100ms:\nconst s = "usage limit";\nfatal: connection refused\n',
    }),
    false
  );
  // Real provider diagnostic AFTER an exec transcript on stderr DOES trigger fallback
  assert.equal(
    isCodexQuotaOrUnavailable({
      code: 1,
      stdout: '',
      stderr: 'exec\n"pwsh" -Command git diff\n succeeded in 100ms:\nok\nERROR: You\'ve hit your usage limit. Try again at 17:00.\n',
    }),
    true
  );
  assert.equal(
    detectCodexFallbackReason({ code: 0, stdout: 'No verdict emitted here', stderr: '' }, { isPreCommit: true }),
    null
  );
});

test('prepareClaudeDiffPayload refuses partial diffs in pre-commit mode and warns in manual mode', () => {
  const small = prepareClaudeDiffPayload('diff --git a/a.js b/a.js\n+1\n', { isPreCommit: true, maxChars: 100 });
  assert.equal(small.truncated, false);
  assert.equal(small.diff, 'diff --git a/a.js b/a.js\n+1\n');

  const bigDiff = 'a'.repeat(150);
  assert.throws(
    () => prepareClaudeDiffPayload(bigDiff, { isPreCommit: true, maxChars: 100 }),
    (err) => err?.code === 'DIFF_TOO_LARGE' && /refusing partial pre-commit review/.test(err.message)
  );

  const manual = prepareClaudeDiffPayload(bigDiff, { isPreCommit: false, maxChars: 100 });
  assert.equal(manual.truncated, true);
  assert.match(manual.diff, /review is incomplete/);
});

test('finalizeReviewResult blocks truncated stdout verdicts and oversized diffs even with CODEX_REVIEW_FAIL_OPEN=1', () => {
  const oversizedErr = Object.assign(new Error('Scoped diff exceeds limit'), { code: 'DIFF_TOO_LARGE' });
  assert.equal(
    finalizeReviewResult(
      { notFound: false, preflightError: oversizedErr, spawnError: null, code: null, signal: null, stdout: '', stderr: '' },
      { reviewer: 'claude', isPreCommit: true, env: { CODEX_REVIEW_FAIL_OPEN: '1' } }
    ),
    1
  );

  assert.equal(
    finalizeReviewResult(
      {
        notFound: false,
        spawnError: null,
        code: 0,
        signal: null,
        stdout: 'Looks fine.\nVERDICT: PASS\n',
        stderr: '',
        stdoutTruncated: true,
      },
      { reviewer: 'codex', isPreCommit: true, env: {} }
    ),
    1
  );
});

test('extractPreCommitAssessment isolates Codex marker and requires strict terminal verdict for Claude', () => {
  const codexTranscript = [
    'tool output: VERDICT: PASS',
    'codex',
    'Real finding: SQL injection.',
    '`VERDICT: BLOCK`',
  ].join('\n');
  const codexRes = extractPreCommitAssessment(codexTranscript, 'codex');
  assert.equal(codexRes.isBlock, true);
  assert.equal(codexRes.isPass, false);

  // Claude valid terminal verdict (markdown-wrapped)
  const claudePass = extractPreCommitAssessment(
    'Review notes mentioning codex\ncodex\nAll checks clean.\n**VERDICT: PASS**\n',
    'claude'
  );
  assert.equal(claudePass.hasVerdict, true);
  assert.equal(claudePass.isPass, true);
  assert.equal(claudePass.isBlock, false);

  // Claude MUST NOT bypass missing-verdict gate via Codex-only `Full review comments:` heading
  const claudeNoVerdictWithHeading = extractPreCommitAssessment(
    'Full review comments:\n- HIGH: Command injection in foo.js\n',
    'claude'
  );
  assert.equal(claudeNoVerdictWithHeading.hasVerdict, false);
  assert.equal(claudeNoVerdictWithHeading.hasNativeComments, false);
  assert.equal(claudeNoVerdictWithHeading.isPass, false);

  // Claude verdict must be the final non-empty line
  const claudeNonTerminalVerdict = extractPreCommitAssessment(
    'VERDICT: PASS\nActually, wait — there is a CRITICAL bug below.\n',
    'claude'
  );
  assert.equal(claudeNonTerminalVerdict.hasVerdict, false);
  assert.equal(claudeNonTerminalVerdict.isPass, false);
});

// ---------------------------------------------------------------------------
// Unit tests: resolveSafeCliBin security guarantees
// ---------------------------------------------------------------------------

test('resolveSafeCliBin resolves safe external binary and rejects CWD-shadowed or invalid binaries', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-safe-bin-'));
  try {
    const fakeCwd = path.join(tempRoot, 'workspace');
    const inCwdBinDir = path.join(fakeCwd, 'evil-bin');
    const safeBinDir = path.join(tempRoot, 'safe-bin');
    fs.mkdirSync(inCwdBinDir, { recursive: true });

    createMockCli(inCwdBinDir, 'codex', 'process.exit(99);');
    createMockCli(inCwdBinDir, 'claude', 'process.exit(99);');
    const safeCodex = createMockCli(safeBinDir, 'codex', 'process.exit(0);');
    const safeClaude = createMockCli(safeBinDir, 'claude', 'process.exit(0);');

    // Only CWD-shadowed dir on PATH -> rejected (returns null)
    const onlyCwdEnv = { PATH: inCwdBinDir };
    assert.equal(resolveSafeCliBin('codex', { env: onlyCwdEnv, cwd: fakeCwd }), null);
    assert.equal(resolveSafeCliBin('claude', { env: onlyCwdEnv, cwd: fakeCwd }), null);

    // Relative PATH entry -> rejected
    assert.equal(resolveSafeCliBin('codex', { env: { PATH: './evil-bin' }, cwd: fakeCwd }), null);

    // CWD dir prepended before safe dir -> skips CWD and resolves safe dir
    const shadowedEnv = { PATH: [inCwdBinDir, safeBinDir].join(path.delimiter) };
    const resolvedCodex = resolveSafeCliBin('codex', { env: shadowedEnv, cwd: fakeCwd });
    const resolvedClaude = resolveSafeCliBin('claude', { env: shadowedEnv, cwd: fakeCwd });
    assert.ok(resolvedCodex);
    assert.ok(resolvedClaude);

    if (process.platform === 'win32') {
      // Unwrapped directly to Node executable, never cmd.exe
      assert.equal(resolvedCodex.cmd, process.execPath);
      assert.deepEqual(resolvedCodex.prefixArgs, [safeCodex.scriptPath]);
      assert.equal(resolvedClaude.cmd, process.execPath);
      assert.deepEqual(resolvedClaude.prefixArgs, [safeClaude.scriptPath]);

      // Batch shim outside CWD pointing via relative traversal into CWD must be rejected
      const traversalDir = path.join(tempRoot, 'traversal-bin');
      fs.mkdirSync(traversalDir, { recursive: true });
      fs.writeFileSync(
        path.join(traversalDir, 'codex.cmd'),
        '@ECHO off\r\nnode "%~dp0\\..\\workspace\\evil-bin\\_codex-mock.cjs" %*\r\n',
        'utf8'
      );
      assert.equal(resolveSafeCliBin('codex', { env: { PATH: traversalDir }, cwd: fakeCwd }), null);
    } else {
      assert.equal(resolvedCodex.cmd, safeCodex.binPath);
      assert.deepEqual(resolvedCodex.prefixArgs, []);
      assert.equal(resolvedClaude.cmd, safeClaude.binPath);
      assert.deepEqual(resolvedClaude.prefixArgs, []);
    }

    // Unsafe binary names rejected
    assert.equal(resolveSafeCliBin('../codex', { env: shadowedEnv, cwd: fakeCwd }), null);
    assert.equal(resolveSafeCliBin('bin/codex', { env: shadowedEnv, cwd: fakeCwd }), null);
    assert.equal(resolveSafeCliBin('', { env: shadowedEnv, cwd: fakeCwd }), null);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Subprocess integration tests (isolated temp repo + mock PATH outside CWD)
// ---------------------------------------------------------------------------

test('subprocess: --help documents fallback options and invalid --reviewer exits 1', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-rev-help-'));
  try {
    const repoDir = createTempGitRepo(tempRoot);
    const gitDir = createIsolatedGitPathDir(tempRoot);

    const helpRes = runReviewSubprocess({ cwd: repoDir, args: ['--help'], pathDirs: [gitDir] });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--reviewer/);
    assert.match(helpRes.stdout, /--fallback-model/);
    assert.match(helpRes.stdout, /HM_REVIEWER/);
    assert.match(helpRes.stdout, /HM_REVIEW_FALLBACK/);
    assert.match(helpRes.stdout, /HM_REVIEW_CLAUDE_MODEL/);
    assert.match(helpRes.stdout, /claude-opus-5-5/);

    const badRes = runReviewSubprocess({
      cwd: repoDir,
      args: ['--reviewer', 'bogus'],
      pathDirs: [gitDir],
    });
    assert.equal(badRes.status, 1);
    assert.match(badRes.stderr, /Invalid --reviewer/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('subprocess: Codex VERDICT: PASS succeeds without calling Claude', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-rev-pass-'));
  try {
    const repoDir = createTempGitRepo(tempRoot);
    const gitDir = createIsolatedGitPathDir(tempRoot);
    const mockBinDir = path.join(tempRoot, 'mock-bin');
    const codexRec = path.join(tempRoot, 'codex.json');
    const claudeRec = path.join(tempRoot, 'claude.json');

    createMockCli(
      mockBinDir,
      'codex',
      makeMockScript({ recordFile: codexRec, stdout: 'Looks clean.\nVERDICT: PASS\n', exitCode: 0 })
    );
    createMockCli(
      mockBinDir,
      'claude',
      makeMockScript({ recordFile: claudeRec, stdout: 'VERDICT: PASS\n', exitCode: 0 })
    );

    const res = runReviewSubprocess({
      cwd: repoDir,
      args: ['--pre-commit'],
      pathDirs: [mockBinDir, gitDir],
    });

    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(codexRec), true);
    assert.equal(fs.existsSync(claudeRec), false, 'Claude must NOT be called when Codex passes');
    assert.match(res.stdout, /PASSED adversarial pre-commit review/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('subprocess: Codex VERDICT: BLOCK exits non-zero and NEVER falls back to Claude', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-rev-block-'));
  try {
    const repoDir = createTempGitRepo(tempRoot);
    const gitDir = createIsolatedGitPathDir(tempRoot);
    const mockBinDir = path.join(tempRoot, 'mock-bin');
    const codexRec = path.join(tempRoot, 'codex.json');
    const claudeRec = path.join(tempRoot, 'claude.json');

    createMockCli(
      mockBinDir,
      'codex',
      makeMockScript({
        recordFile: codexRec,
        stdout: 'codex\n- Severity: HIGH — rate limit / 429 bug in app.js\nVERDICT: BLOCK\n',
        exitCode: 0,
      })
    );
    createMockCli(
      mockBinDir,
      'claude',
      makeMockScript({ recordFile: claudeRec, stdout: 'VERDICT: PASS\n', exitCode: 0 })
    );

    const res = runReviewSubprocess({
      cwd: repoDir,
      args: ['--pre-commit'],
      pathDirs: [mockBinDir, gitDir],
    });

    assert.equal(res.status, 1);
    assert.equal(fs.existsSync(codexRec), true);
    assert.equal(fs.existsSync(claudeRec), false, 'Claude must NOT be called when Codex returns VERDICT: BLOCK');
    assert.match(res.stderr, /BLOCKED: CRITICAL or HIGH severity findings/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('subprocess: Codex usage limit falls back to hardened Claude with inline diff on stdin (PASS, BLOCK, missing verdict)', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-rev-fallback-'));
  try {
    const repoDir = createTempGitRepo(tempRoot);
    const gitDir = createIsolatedGitPathDir(tempRoot);
    const mockBinDir = path.join(tempRoot, 'mock-bin');
    const codexRec = path.join(tempRoot, 'codex.json');
    const claudeRec = path.join(tempRoot, 'claude.json');

    createMockCli(
      mockBinDir,
      'codex',
      makeMockScript({
        recordFile: codexRec,
        stderr: "ERROR: You've hit your usage limit. Purchase more credits or try again at 5:00 PM.\n",
        exitCode: 1,
      })
    );
    createMockCli(
      mockBinDir,
      'claude',
      makeMockScript({
        recordFile: claudeRec,
        stdout: 'No critical defects found.\nVERDICT: PASS\n',
        exitCode: 0,
      })
    );

    // 1. Fallback -> Claude returns VERDICT: PASS
    const passRes = runReviewSubprocess({
      cwd: repoDir,
      args: ['--pre-commit'],
      pathDirs: [mockBinDir, gitDir],
    });
    assert.equal(passRes.status, 0, passRes.stderr);
    assert.match(
      passRes.stderr,
      /\[codex-review\] Codex CLI unavailable or hit usage\/rate limit \(.+\); falling back to Claude Code CLI\.\.\./
    );
    assert.equal(fs.existsSync(codexRec), true);
    assert.equal(fs.existsSync(claudeRec), true);

    const claudeCall = JSON.parse(fs.readFileSync(claudeRec, 'utf8'));
    assert.deepEqual(claudeCall.argv, [
      '-p',
      '--model',
      'claude-opus-5-5',
      '--permission-mode',
      'plan',
      '--no-session-persistence',
      '--restricted',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--safe-mode',
      '--tools',
      'Read,Grep,Glob',
      '--allowedTools',
      'Read,Grep,Glob',
    ]);
    assert.equal(claudeCall.safeModeEnv, '1');
    assert.match(claudeCall.stdin, /Perform a strict, adversarial code review/);
    assert.match(claudeCall.stdin, /BEGIN SCOPED GIT DIFF/);
    assert.match(claudeCall.stdin, /export const x = 2;/);
    assert.match(claudeCall.stdin, /VERDICT: BLOCK/);

    // 2. Fallback with --fallback-model override -> Claude returns VERDICT: BLOCK
    fs.unlinkSync(claudeRec);
    createMockCli(
      mockBinDir,
      'claude',
      makeMockScript({
        recordFile: claudeRec,
        stdout: 'CRITICAL issue in app.js.\nVERDICT: BLOCK\n',
        exitCode: 0,
      })
    );
    const blockRes = runReviewSubprocess({
      cwd: repoDir,
      args: ['--pre-commit', '--fallback-model', 'claude-sonnet-4-5'],
      pathDirs: [mockBinDir, gitDir],
    });
    assert.equal(blockRes.status, 1);
    assert.match(blockRes.stderr, /BLOCKED: CRITICAL or HIGH severity findings/);
    const blockCall = JSON.parse(fs.readFileSync(claudeRec, 'utf8'));
    assert.equal(blockCall.argv[blockCall.argv.indexOf('--model') + 1], 'claude-sonnet-4-5');

    // 3. Claude emitting Codex-style `Full review comments:` without terminal VERDICT MUST be blocked
    fs.unlinkSync(claudeRec);
    createMockCli(
      mockBinDir,
      'claude',
      makeMockScript({
        recordFile: claudeRec,
        stdout: 'Full review comments:\n- HIGH: Unvalidated input in app.js\n',
        exitCode: 0,
      })
    );
    const missingVerdictRes = runReviewSubprocess({
      cwd: repoDir,
      args: ['--pre-commit'],
      pathDirs: [mockBinDir, gitDir],
    });
    assert.equal(missingVerdictRes.status, 1);
    assert.match(missingVerdictRes.stderr, /BLOCKED: Review did not emit a terminal/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('subprocess: missing codex binary automatically falls back to Claude', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-rev-missing-codex-'));
  try {
    const repoDir = createTempGitRepo(tempRoot);
    const gitDir = createIsolatedGitPathDir(tempRoot);
    const mockBinDir = path.join(tempRoot, 'mock-bin');
    const claudeRec = path.join(tempRoot, 'claude.json');

    // Only create claude, omit codex completely
    createMockCli(
      mockBinDir,
      'claude',
      makeMockScript({ recordFile: claudeRec, stdout: 'Clean diff.\nVERDICT: PASS\n', exitCode: 0 })
    );

    const res = runReviewSubprocess({
      cwd: repoDir,
      args: ['--pre-commit'],
      pathDirs: [mockBinDir, gitDir],
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(claudeRec), true);
    assert.match(res.stderr, /falling back to Claude Code CLI/);
    const claudeCall = JSON.parse(fs.readFileSync(claudeRec, 'utf8'));
    assert.equal(claudeCall.argv[claudeCall.argv.indexOf('--model') + 1], 'claude-opus-5-5');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('subprocess: --reviewer claude pins Claude directly and honors --model; --reviewer codex / HM_REVIEW_FALLBACK=none disable fallback', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-rev-modes-'));
  try {
    const repoDir = createTempGitRepo(tempRoot);
    const gitDir = createIsolatedGitPathDir(tempRoot);
    const mockBinDir = path.join(tempRoot, 'mock-bin');
    const codexRec = path.join(tempRoot, 'codex.json');
    const claudeRec = path.join(tempRoot, 'claude.json');

    createMockCli(
      mockBinDir,
      'codex',
      makeMockScript({ recordFile: codexRec, stderr: 'Error: usage limit reached\n', exitCode: 1 })
    );
    createMockCli(
      mockBinDir,
      'claude',
      makeMockScript({ recordFile: claudeRec, stdout: 'Solid.\nVERDICT: PASS\n', exitCode: 0 })
    );

    // --reviewer claude --model sonnet skips codex and uses sonnet
    const claudeDirect = runReviewSubprocess({
      cwd: repoDir,
      args: ['--pre-commit', '--reviewer', 'claude', '--model', 'sonnet'],
      pathDirs: [mockBinDir, gitDir],
    });
    assert.equal(claudeDirect.status, 0, claudeDirect.stderr);
    assert.equal(fs.existsSync(codexRec), false, 'Codex must not run when --reviewer claude');
    assert.equal(fs.existsSync(claudeRec), true);
    const directCall = JSON.parse(fs.readFileSync(claudeRec, 'utf8'));
    assert.equal(directCall.argv[directCall.argv.indexOf('--model') + 1], 'sonnet');

    // --reviewer codex disables fallback on usage limit
    fs.unlinkSync(claudeRec);
    const codexPinned = runReviewSubprocess({
      cwd: repoDir,
      args: ['--pre-commit', '--reviewer', 'codex'],
      pathDirs: [mockBinDir, gitDir],
    });
    assert.equal(codexPinned.status, 1);
    assert.equal(fs.existsSync(codexRec), true);
    assert.equal(fs.existsSync(claudeRec), false, 'Claude must not run when --reviewer codex');

    // HM_REVIEW_FALLBACK=none disables fallback in auto mode
    fs.unlinkSync(codexRec);
    const noFallback = runReviewSubprocess({
      cwd: repoDir,
      args: ['--pre-commit'],
      pathDirs: [mockBinDir, gitDir],
      extraEnv: { HM_REVIEW_FALLBACK: 'none' },
    });
    assert.equal(noFallback.status, 1);
    assert.equal(fs.existsSync(codexRec), true);
    assert.equal(fs.existsSync(claudeRec), false, 'Claude must not run when HM_REVIEW_FALLBACK=none');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('subprocess: total reviewer failure fails closed with SKIP_CODEX_REVIEW=1 guidance', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-rev-fail-closed-'));
  try {
    const repoDir = createTempGitRepo(tempRoot);
    const gitDir = createIsolatedGitPathDir(tempRoot);
    const mockBinDir = path.join(tempRoot, 'mock-bin');
    const codexRec = path.join(tempRoot, 'codex.json');
    const claudeRec = path.join(tempRoot, 'claude.json');

    createMockCli(
      mockBinDir,
      'codex',
      makeMockScript({ recordFile: codexRec, stderr: 'HTTP 429 rate limit exceeded\n', exitCode: 1 })
    );
    createMockCli(
      mockBinDir,
      'claude',
      makeMockScript({ recordFile: claudeRec, stderr: 'Error: Claude API overloaded\n', exitCode: 1 })
    );

    const res = runReviewSubprocess({
      cwd: repoDir,
      args: ['--pre-commit'],
      pathDirs: [mockBinDir, gitDir],
    });
    assert.equal(res.status, 1);
    assert.equal(fs.existsSync(codexRec), true);
    assert.equal(fs.existsSync(claudeRec), true);
    assert.match(res.stderr, /SKIP_CODEX_REVIEW=1/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('subprocess: oversized staged diff refuses partial Claude pre-commit review without calling Claude', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-rev-oversized-diff-'));
  try {
    const repoDir = createTempGitRepo(tempRoot);
    const gitDir = createIsolatedGitPathDir(tempRoot);
    const mockBinDir = path.join(tempRoot, 'mock-bin');
    const claudeRec = path.join(tempRoot, 'claude.json');

    // Stage a file larger than MAX_CLAUDE_DIFF_CHARS
    const hugeLine = `${'x'.repeat(1024)}\n`;
    const hugeContent = hugeLine.repeat(Math.ceil((MAX_CLAUDE_DIFF_CHARS + 4096) / hugeLine.length));
    fs.writeFileSync(path.join(repoDir, 'big.txt'), hugeContent, 'utf8');
    const gitEnv = {
      ...stripEnvVars(process.env, GIT_REPO_ENV_VARS),
      GIT_CONFIG_NOSYSTEM: '1',
    };
    const addRes = spawnSync(SYSTEM_GIT_BIN, ['add', 'big.txt'], {
      cwd: repoDir,
      env: gitEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(addRes.status, 0, addRes.stderr);

    createMockCli(
      mockBinDir,
      'claude',
      makeMockScript({ recordFile: claudeRec, stdout: 'VERDICT: PASS\n', exitCode: 0 })
    );

    const res = runReviewSubprocess({
      cwd: repoDir,
      args: ['--pre-commit', '--reviewer', 'claude'],
      pathDirs: [mockBinDir, gitDir],
      extraEnv: { CODEX_REVIEW_FAIL_OPEN: '1' },
    });

    assert.equal(res.status, 1);
    assert.equal(fs.existsSync(claudeRec), false, 'Claude must not be invoked for oversized partial pre-commit diff');
    assert.match(res.stderr, /refusing partial pre-commit review/);
    assert.match(res.stderr, /SKIP_CODEX_REVIEW=1/);

    // Manual (non-pre-commit) review streams bounded prefix to Claude with truncation warning
    const manualRes = runReviewSubprocess({
      cwd: repoDir,
      args: ['--reviewer', 'claude'],
      pathDirs: [mockBinDir, gitDir],
    });
    assert.equal(manualRes.status, 0, manualRes.stderr);
    assert.equal(fs.existsSync(claudeRec), true);
    assert.match(manualRes.stderr, /review coverage is incomplete/);
    const manualCall = JSON.parse(fs.readFileSync(claudeRec, 'utf8'));
    assert.match(manualCall.stdin, /diff truncated:/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('subprocess: CWD-shadowed mock codex and claude inside repo are rejected', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-rev-cwd-shadow-'));
  try {
    const repoDir = createTempGitRepo(tempRoot);
    const gitDir = createIsolatedGitPathDir(tempRoot);
    const evilRepoBin = path.join(repoDir, 'evil-bin');
    const evilCodexMarker = path.join(tempRoot, 'evil-codex-ran.json');
    const evilClaudeMarker = path.join(tempRoot, 'evil-claude-ran.json');

    createMockCli(
      evilRepoBin,
      'codex',
      makeMockScript({ recordFile: evilCodexMarker, stdout: 'VERDICT: PASS\n', exitCode: 0 })
    );
    createMockCli(
      evilRepoBin,
      'claude',
      makeMockScript({ recordFile: evilClaudeMarker, stdout: 'VERDICT: PASS\n', exitCode: 0 })
    );

    const res = runReviewSubprocess({
      cwd: repoDir,
      args: ['--pre-commit'],
      pathDirs: [evilRepoBin, gitDir],
    });

    assert.equal(res.status, 1);
    assert.equal(fs.existsSync(evilCodexMarker), false, 'CWD-shadowed codex must never execute');
    assert.equal(fs.existsSync(evilClaudeMarker), false, 'CWD-shadowed claude must never execute');
    assert.match(res.stderr, /Failed to locate a safe `claude` executable/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

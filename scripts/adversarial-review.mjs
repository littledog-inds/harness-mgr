#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const args = process.argv.slice(2);

function getFlagValue(flag) {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return null;
}

const isPreCommit = args.includes('--pre-commit');
const baseBranch = getFlagValue('--base');
const commitSha = getFlagValue('--commit');
const model = getFlagValue('--model');
const extraFocus = getFlagValue('--focus');
const showHelp = args.includes('-h') || args.includes('--help');

if (showHelp) {
  console.log(`
Codex CLI Adversarial Code Review

Usage:
  npm run review                         Review uncommitted changes (falls back to HEAD commit)
  npm run review -- --pre-commit         Run as a Git pre-commit gate (blocks on CRITICAL/HIGH findings)
  npm run review -- --base main          Review branch diff against main
  npm run review -- --commit <sha>       Review a specific commit
  npm run review -- --model <name>       Override Codex model
  npm run review -- --focus "<notes>"    Add extra review focus instructions

Environment variables:
  SKIP_CODEX_REVIEW=1                    Skip pre-commit review for one commit (or use \`git commit --no-verify\`)
  CODEX_REVIEW_FAIL_OPEN=1               Allow commit with a warning if Codex CLI is offline/unavailable
`);
  process.exit(0);
}

if (isPreCommit && (process.env.SKIP_CODEX_REVIEW === '1' || process.env.SKIP_CODEX_REVIEW === 'true')) {
  console.log('[codex-review] Skipped via SKIP_CODEX_REVIEW=1.');
  process.exit(0);
}

function isParentTraversal(rel) {
  return rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../');
}

function isUnderDir(cand, base) {
  if (!base) return false;
  const isWin = process.platform === 'win32';
  const norm = (p) => {
    const r = path.resolve(p);
    return isWin ? r.toLowerCase() : r;
  };
  const rel = path.relative(norm(base), norm(cand));
  return rel === '' || (!isParentTraversal(rel) && !path.isAbsolute(rel));
}

function realPathSafe(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Resolve an absolute `git` executable from PATH outside the current working directory.
 * Validates both the candidate path and its resolved realpath target, then returns the
 * approved absolute candidate path so multicall shims (e.g. mise) preserve argv[0]=git.
 */
function resolveSafeGitBin() {
  const isWin = process.platform === 'win32';
  const cwdReal = realPathSafe(process.cwd());
  const cwdRaw = path.resolve(process.cwd());
  const pathEnv = process.env.PATH || process.env.Path || '';
  const names = isWin ? ['git.exe'] : ['git'];

  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const name of names) {
      const cand = path.resolve(dir, name);
      try {
        const st = fs.statSync(cand);
        if (!st.isFile()) continue;
        if (!isWin) fs.accessSync(cand, fs.constants.X_OK);
        const realCand = fs.realpathSync.native(cand);
        if (isWin && !realCand.toLowerCase().endsWith('.exe')) continue;
        if (
          isUnderDir(cand, cwdRaw) ||
          isUnderDir(cand, cwdReal) ||
          isUnderDir(realCand, cwdRaw) ||
          isUnderDir(realCand, cwdReal)
        ) {
          continue;
        }
        return cand;
      } catch {}
    }
  }
  console.error('Error: Could not resolve a safe absolute `git` executable from PATH outside current directory.');
  process.exit(1);
}

const gitBin = resolveSafeGitBin();

// Verify git repository
const gitCheck = spawnSync(gitBin, ['rev-parse', '--is-inside-work-tree'], {
  encoding: 'utf8',
  windowsHide: true,
});
if (gitCheck.error || gitCheck.status !== 0 || gitCheck.stdout.trim() !== 'true') {
  console.error('Error: Current directory is not a Git repository. Initialize git (`git init`) before running `codex review`.');
  process.exit(1);
}

let scopeInstruction = '';
if (isPreCommit) {
  const staged = spawnSync(gitBin, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--name-only'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (staged.error || staged.status !== 0) {
    console.error(`[codex-review] Error listing staged files: ${staged.error?.message || staged.stderr || `exit ${staged.status}`}`);
    process.exit(1);
  }
  const files = (staged.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  if (files.length === 0) {
    process.exit(0);
  }
  console.log(`[codex-review] Running adversarial pre-commit review on ${files.length} staged file(s)…`);
  scopeInstruction = `Review ONLY the staged changes (\`git diff --cached --no-ext-diff --no-textconv\`) for these files: ${files.join(', ')}.`;
} else if (baseBranch) {
  scopeInstruction = `Review the branch diff against base \`${baseBranch}\` (\`git diff --no-ext-diff --no-textconv ${baseBranch}...HEAD\`).`;
} else if (commitSha) {
  scopeInstruction = `Review commit \`${commitSha}\` (\`git show --no-ext-diff --no-textconv ${commitSha}\`).`;
} else {
  const dirty = spawnSync(gitBin, ['status', '--porcelain'], { encoding: 'utf8', windowsHide: true });
  if (dirty.stdout && dirty.stdout.trim().length > 0) {
    scopeInstruction = 'Review all uncommitted changes (staged, unstaged, and untracked source files shown by `git status --short`; use `git diff --no-ext-diff --no-textconv`).';
  } else {
    scopeInstruction = 'Review the latest commit (`git show --no-ext-diff --no-textconv HEAD`).';
  }
}

// Note: `codex review` does not allow combining --uncommitted/--base/--commit with a custom [PROMPT].
// Pass `-` so Codex reads our full adversarial prompt (including exact git scope) cleanly from stdin.
const reviewArgs = ['review'];
if (model) {
  reviewArgs.push('-c', `model=${JSON.stringify(model)}`);
}
reviewArgs.push('-');

const prompt = [
  'Perform a strict, adversarial code review of this repository. Assume subtle bugs exist.',
  scopeInstruction,
  'Focus on concrete, high-signal defects rather than style nits:',
  '1. Correctness & Edge Cases: off-by-one bugs, filtered/unfiltered selection index mismatches, stale state, null/empty inputs, error handling.',
  '2. Security & Command Execution: PowerShell/cmd/bash injection, unescaped file paths or arguments, unsafe deletions, hardcoded secrets.',
  '3. Concurrency & Resource Lifecycle: race conditions, orphaned child processes, leaked timers/listeners, broken terminal restoration.',
  '4. Cross-Platform Pitfalls: Windows/Linux/WSL path casing/separators, UTF-16/ANSI width calculation, sandbox/permission fallbacks.',
  extraFocus ? `5. Extra Focus: ${extraFocus}` : null,
  '',
  'For each real issue found, report:',
  '- Severity: [CRITICAL | HIGH | MEDIUM | LOW]',
  '- Location: file and line/function',
  '- Failure scenario: exact trigger and impact',
  '- Minimal fix',
  '',
  'Do not fabricate speculative issues. If the code is solid, state that clearly.',
  isPreCommit
    ? '\nEnd your response with an explicit final line: `VERDICT: BLOCK` ONLY if you found one or more concrete CRITICAL or HIGH issues; otherwise end with `VERDICT: PASS`.'
    : null,
]
  .filter(Boolean)
  .join('\n');

if (!isPreCommit) {
  console.log(`Running: codex ${reviewArgs.join(' ')}\n`);
}

/**
 * Resolve `codex` on Windows so both native `codex.exe` and npm-installed `codex.cmd` shims launch reliably without shell injection.
 */
function resolveCodexInvocation(reviewArgs) {
  if (process.platform !== 'win32') {
    return { cmd: 'codex', args: reviewArgs, verbatim: false };
  }
  const dirs = (process.env.PATH || process.env.Path || '').split(';').filter(Boolean);
  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const ext of ['.exe', '.cmd', '.bat']) {
      const cand = path.join(dir, 'codex' + ext);
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          if (ext === '.exe') return { cmd: cand, args: reviewArgs, verbatim: false };
          const quoteArg = (a) => `"${String(a).replace(/"/g, '""').replace(/%/g, '%%')}"`;
          const line = [quoteArg(cand), ...reviewArgs.map(quoteArg)].join(' ');
          return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
        }
      } catch {}
    }
  }
  return { cmd: 'codex', args: reviewArgs, verbatim: false };
}

const inv = resolveCodexInvocation(reviewArgs);
const child = spawn(inv.cmd, inv.args, {
  stdio: ['pipe', 'pipe', 'pipe'],
  shell: false,
  windowsHide: false,
  windowsVerbatimArguments: inv.verbatim,
});

let capturedStdout = '';

child.stdout?.on('data', (chunk) => {
  const text = chunk.toString('utf8');
  capturedStdout += text;
  process.stdout.write(text);
});

child.stderr?.on('data', (chunk) => {
  const text = chunk.toString('utf8');
  process.stderr.write(text);
});

child.on('error', (err) => {
  console.error(`[codex-review] Failed to launch codex CLI: ${err.message}`);
  if (isPreCommit && process.env.CODEX_REVIEW_FAIL_OPEN === '1') {
    console.warn('[codex-review] Allowing commit because CODEX_REVIEW_FAIL_OPEN=1.');
    process.exit(0);
  }
  console.error('[codex-review] Commit blocked. Bypass once with `SKIP_CODEX_REVIEW=1` or `git commit --no-verify`.');
  process.exit(1);
});

child.stdin.end(prompt, 'utf8');

child.on('close', (code) => {
  if (code !== 0) {
    if (isPreCommit && process.env.CODEX_REVIEW_FAIL_OPEN === '1') {
      console.warn(`\n[codex-review] Codex exited with code ${code}; allowing commit (CODEX_REVIEW_FAIL_OPEN=1).`);
      process.exit(0);
    }
    if (isPreCommit) {
      console.error(`\n[codex-review] Review failed (exit ${code}). Fix or bypass with \`SKIP_CODEX_REVIEW=1\` / \`git commit --no-verify\`.`);
    }
    process.exit(code ?? 1);
  }

  if (isPreCommit) {
    // Isolate Codex's final assistant response (after the last standalone `codex` marker, if present)
    // so intermediate tool transcripts can never forge a VERDICT or severity line.
    const rawLines = capturedStdout.split(/\r?\n/);
    let finalStart = 0;
    for (let i = 0; i < rawLines.length; i++) {
      if (rawLines[i].trim() === 'codex') finalStart = i + 1;
    }
    const finalSection = rawLines.slice(finalStart).join('\n');
    const cleanFinalLines = finalSection
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^`|`$/g, '').trim())
      .filter(Boolean);

    const verdictLine = [...cleanFinalLines].reverse().find((l) => /^VERDICT:\s*(?:BLOCK|PASS)\b/i.test(l));
    const hasNativeBlock = /^-\s*\[P[01]\]/m.test(finalSection);
    const hasNativeComments = /^Full review comments:/m.test(finalSection);

    if (!verdictLine && !hasNativeComments) {
      if (process.env.CODEX_REVIEW_FAIL_OPEN === '1') {
        console.warn('\n[codex-review] Missing final review verdict; allowing commit (CODEX_REVIEW_FAIL_OPEN=1).');
        process.exit(0);
      }
      console.error('\n[codex-review] BLOCKED: Review did not emit a terminal `VERDICT: PASS` or `VERDICT: BLOCK` line.');
      console.error('[codex-review] Re-run or bypass with `SKIP_CODEX_REVIEW=1` / `git commit --no-verify`.');
      process.exit(1);
    }

    if ((verdictLine && /^VERDICT:\s*BLOCK\b/i.test(verdictLine)) || hasNativeBlock) {
      console.error('\n[codex-review] BLOCKED: CRITICAL or HIGH severity findings detected above.');
      console.error('[codex-review] Fix the findings and re-stage, or bypass with `SKIP_CODEX_REVIEW=1` / `git commit --no-verify`.');
      process.exit(1);
    }
    console.log('\n[codex-review] PASSED adversarial pre-commit review.');
  }
  process.exit(0);
});

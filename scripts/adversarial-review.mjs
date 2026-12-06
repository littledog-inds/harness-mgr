#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const rawArgs = process.argv.slice(2);

const GIT_OID_RE = /^[0-9a-f]{40,64}$/i;
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const NODE_SHIM_PROG_RE = /SET\s+"?_prog=(?:%dp0%\\node\.exe|node)"?/i;
const NODE_SHIM_SCRIPT_RE =
  /(?:^|[&\s])("%_prog%"|"%~?dp0%?[\\/]node\.exe"|"?node(?:\.exe)?"?)\s+"%(?:~dp0|dp0%)([\\/]?[^"\r\n%<>|&^]+)"\s+%\*\s*$/im;
const EXE_SHIM_RE =
  /(?:^|[&\s])"%(?:~dp0|dp0%)([\\/]?[^"\r\n%<>|&^]+\.exe)"\s+%\*\s*$/im;
const MAX_SHIM_BYTES = 16 * 1024;

function isSafeGitRefInput(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !value.startsWith('-') &&
    !CTRL_CHAR_RE.test(value)
  );
}

function isValidModelName(value) {
  return typeof value === 'string' && SAFE_MODEL_RE.test(value);
}

function parseCliArgs(argv) {
  const parsed = {
    isPreCommit: false,
    showHelp: false,
    baseBranch: null,
    commitSha: null,
    model: null,
    extraFocus: null,
  };

  if (argv.includes('-h') || argv.includes('--help')) {
    parsed.showHelp = true;
    return parsed;
  }

  const boolFlags = new Set(['-h', '--help', '--pre-commit']);
  const valueFlags = new Map([
    ['--base', 'baseBranch'],
    ['--commit', 'commitSha'],
    ['--model', 'model'],
    ['--focus', 'extraFocus'],
  ]);
  const isRecognizedFlag = (tok) => {
    if (boolFlags.has(tok) || valueFlags.has(tok)) return true;
    const eq = tok.indexOf('=');
    return eq > 0 && valueFlags.has(tok.slice(0, eq));
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--pre-commit') {
      parsed.isPreCommit = true;
      continue;
    }

    if (valueFlags.has(token)) {
      const next = argv[i + 1];
      if (i + 1 >= argv.length || isRecognizedFlag(next)) {
        console.error(`Error: Missing value for ${token}.`);
        process.exit(1);
      }
      parsed[valueFlags.get(token)] = argv[++i];
      continue;
    }

    const eqIdx = token.indexOf('=');
    if (eqIdx > 0) {
      const flagName = token.slice(0, eqIdx);
      if (valueFlags.has(flagName)) {
        parsed[valueFlags.get(flagName)] = token.slice(eqIdx + 1);
        continue;
      }
    }

    console.error(`Error: Unknown argument ${JSON.stringify(token)}. Use --help to see supported options.`);
    process.exit(1);
  }

  if (parsed.baseBranch !== null && !isSafeGitRefInput(parsed.baseBranch)) {
    console.error(`Error: Invalid --base ref ${JSON.stringify(parsed.baseBranch)}.`);
    process.exit(1);
  }

  if (parsed.commitSha !== null && !isSafeGitRefInput(parsed.commitSha)) {
    console.error(`Error: Invalid --commit revision ${JSON.stringify(parsed.commitSha)}.`);
    process.exit(1);
  }

  if (parsed.model !== null && !isValidModelName(parsed.model)) {
    console.error(
      `Error: Invalid --model value ${JSON.stringify(parsed.model)}. Allowed characters: letters, digits, '.', '_', '-', '/', ':'.`
    );
    process.exit(1);
  }

  if (parsed.extraFocus !== null) {
    if (parsed.extraFocus.includes('\0')) {
      console.error('Error: Invalid --focus value (contains NUL byte).');
      process.exit(1);
    }
    if (!parsed.extraFocus.trim()) {
      parsed.extraFocus = null;
    }
  }

  return parsed;
}

const { isPreCommit, baseBranch, commitSha, model: safeModel, extraFocus, showHelp } = parseCliArgs(rawArgs);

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

function getPathEnvValue(env = process.env) {
  if (process.platform !== 'win32') {
    return env.PATH || '';
  }
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  return key ? env[key] || '' : '';
}

function isSafeAbsolutePath(p) {
  return typeof p === 'string' && p.length > 0 && path.isAbsolute(p) && !CTRL_CHAR_RE.test(p);
}

function isPathOutsideCwd(cand, realCand, cwdRaw, cwdReal) {
  return (
    !isUnderDir(cand, cwdRaw) &&
    !isUnderDir(cand, cwdReal) &&
    !isUnderDir(realCand, cwdRaw) &&
    !isUnderDir(realCand, cwdReal)
  );
}

function readFileBoundedUtf8(filePath, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const chunks = [];
    let totalBytes = 0;
    const chunkSize = 4096;
    while (true) {
      const remaining = maxBytes + 1 - totalBytes;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) return null;
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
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
  const pathEnv = getPathEnvValue(process.env);
  const names = isWin ? ['git.exe'] : ['git'];

  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!isSafeAbsolutePath(dir)) continue;
    for (const name of names) {
      const cand = path.resolve(dir, name);
      if (!isSafeAbsolutePath(cand)) continue;
      try {
        const st = fs.statSync(cand);
        if (!st.isFile()) continue;
        if (!isWin) fs.accessSync(cand, fs.constants.X_OK);
        const realCand = fs.realpathSync.native(cand);
        if (isWin && !realCand.toLowerCase().endsWith('.exe')) continue;
        if (!isPathOutsideCwd(cand, realCand, cwdRaw, cwdReal)) continue;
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
  shell: false,
  windowsHide: true,
});
if (gitCheck.error || gitCheck.status !== 0 || gitCheck.stdout.trim() !== 'true') {
  console.error('Error: Current directory is not a Git repository. Initialize git (`git init`) before running `codex review`.');
  process.exit(1);
}

function resolveVerifiedCommitOid(flagName, ref) {
  const res = spawnSync(gitBin, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  const oid = (res.stdout || '').trim();
  if (res.error || res.status !== 0 || !GIT_OID_RE.test(oid)) {
    const detail = (res.error?.message || res.stderr || 'unknown revision').trim();
    console.error(`Error: Could not resolve ${flagName} ${JSON.stringify(ref)} to a valid commit (${detail}).`);
    process.exit(1);
  }
  return oid;
}

let scopeInstruction = '';
if (isPreCommit) {
  const staged = spawnSync(gitBin, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--name-only'], {
    encoding: 'utf8',
    shell: false,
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
  const baseOid = resolveVerifiedCommitOid('--base', baseBranch);
  scopeInstruction = `Review the branch diff against base commit \`${baseOid}\` (\`git diff --no-ext-diff --no-textconv ${baseOid}...HEAD\`).`;
} else if (commitSha) {
  const commitOid = resolveVerifiedCommitOid('--commit', commitSha);
  scopeInstruction = `Review commit \`${commitOid}\` (\`git show --no-ext-diff --no-textconv ${commitOid}\`).`;
} else {
  const dirty = spawnSync(gitBin, ['status', '--porcelain'], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  if (dirty.stdout && dirty.stdout.trim().length > 0) {
    scopeInstruction = 'Review all uncommitted changes (staged, unstaged, and untracked source files shown by `git status --short`; use `git diff --no-ext-diff --no-textconv`).';
  } else {
    scopeInstruction = 'Review the latest commit (`git show --no-ext-diff --no-textconv HEAD`).';
  }
}

// Note: `codex review` does not allow combining --uncommitted/--base/--commit with a custom [PROMPT].
// Pass `-` so Codex reads our full adversarial prompt (including exact git scope) cleanly from stdin.
const reviewArgs = ['review'];
if (safeModel) {
  reviewArgs.push('-c', `model=${JSON.stringify(safeModel)}`);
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
 * Unwrap a Windows npm/pnpm/yarn `.cmd`/`.bat` shim into a direct Node script or native `.exe`
 * target so `codex` always launches with `shell: false` and never invokes `cmd.exe`.
 */
function resolveWindowsBatchTarget(batchPath, cwdRaw, cwdReal) {
  const content = readFileBoundedUtf8(batchPath, MAX_SHIM_BYTES);
  if (!content) return null;

  const resolveRelTarget = (rawRel) => {
    if (!rawRel || CTRL_CHAR_RE.test(rawRel) || /^[A-Za-z]:/.test(rawRel) || /^[\\/]{2}/.test(rawRel)) {
      return null;
    }
    const normalizedRel = rawRel.replace(/^[\\/]+/, '').replace(/[\\/]+/g, path.sep);
    const targetPath = path.resolve(path.dirname(batchPath), normalizedRel);
    if (!isSafeAbsolutePath(targetPath)) return null;
    try {
      const st = fs.statSync(targetPath);
      if (!st.isFile()) return null;
      const realTarget = fs.realpathSync.native(targetPath);
      if (!isPathOutsideCwd(targetPath, realTarget, cwdRaw, cwdReal)) return null;
      return { targetPath, realTarget };
    } catch {
      return null;
    }
  };

  const nodeMatch = content.match(NODE_SHIM_SCRIPT_RE);
  if (nodeMatch) {
    const runner = nodeMatch[1];
    if (runner.toLowerCase() !== '"%_prog%"' || NODE_SHIM_PROG_RE.test(content)) {
      const target = resolveRelTarget(nodeMatch[2]);
      if (target) {
        return { cmd: process.execPath, prefixArgs: [target.targetPath] };
      }
    }
  }

  const exeMatch = content.match(EXE_SHIM_RE);
  if (exeMatch) {
    const target = resolveRelTarget(exeMatch[1]);
    if (target && target.realTarget.toLowerCase().endsWith('.exe')) {
      return { cmd: target.targetPath, prefixArgs: [] };
    }
  }

  return null;
}

/**
 * Resolve an absolute `codex` executable (or unwrapped Node shim on Windows) from PATH outside CWD.
 * Never returns a shell interpreter (`cmd.exe` / `sh`).
 */
function resolveSafeCodexBin() {
  const isWin = process.platform === 'win32';
  const cwdReal = realPathSafe(process.cwd());
  const cwdRaw = path.resolve(process.cwd());
  const pathEnv = getPathEnvValue(process.env);
  const dirs = pathEnv.split(path.delimiter);

  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!isSafeAbsolutePath(dir)) continue;

    if (!isWin) {
      const cand = path.resolve(dir, 'codex');
      if (!isSafeAbsolutePath(cand)) continue;
      try {
        const st = fs.statSync(cand);
        if (!st.isFile()) continue;
        fs.accessSync(cand, fs.constants.X_OK);
        const realCand = fs.realpathSync.native(cand);
        if (!isPathOutsideCwd(cand, realCand, cwdRaw, cwdReal)) continue;
        return { cmd: cand, prefixArgs: [] };
      } catch {}
      continue;
    }

    for (const ext of ['.exe', '.cmd', '.bat']) {
      const cand = path.resolve(dir, `codex${ext}`);
      if (!isSafeAbsolutePath(cand)) continue;
      try {
        const st = fs.statSync(cand);
        if (!st.isFile()) continue;
        const realCand = fs.realpathSync.native(cand);
        if (!isPathOutsideCwd(cand, realCand, cwdRaw, cwdReal)) continue;
        if (ext === '.exe') {
          if (!realCand.toLowerCase().endsWith('.exe')) continue;
          return { cmd: cand, prefixArgs: [] };
        }
        const unwrapped = resolveWindowsBatchTarget(cand, cwdRaw, cwdReal);
        if (unwrapped) return unwrapped;
      } catch {}
    }
  }

  return null;
}

const codexBin = resolveSafeCodexBin();
if (!codexBin) {
  console.error('[codex-review] Failed to locate a safe `codex` executable on PATH outside the current directory.');
  if (isPreCommit && process.env.CODEX_REVIEW_FAIL_OPEN === '1') {
    console.warn('[codex-review] Allowing commit because CODEX_REVIEW_FAIL_OPEN=1.');
    process.exit(0);
  }
  console.error('[codex-review] Commit blocked. Bypass once with `SKIP_CODEX_REVIEW=1` or `git commit --no-verify`.');
  process.exit(1);
}

const child = spawn(codexBin.cmd, [...codexBin.prefixArgs, ...reviewArgs], {
  stdio: ['pipe', 'pipe', 'pipe'],
  shell: false,
  windowsHide: false,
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

#!/usr/bin/env node
// Weekly targeted mutation testing runner (#656).
// Runs token-aware mutations against isolated temp copies (never mutating the working tree)
// on fs-safe.js, file-lock.js, TOML/JSONC parsers, and backup restore.
// Zero runtime dependencies; Node.js >= 20 ESM; shell: false.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { killSurvivingProcessGroup, terminateChildProcess } from '../src/subprocess.js';

import {
  DEFAULT_CONCURRENCY,
  DEFAULT_MAX_MUTANTS_PER_TARGET,
  DEFAULT_MIN_MUTATION_SCORE,
  DEFAULT_MUTANT_TIMEOUT_MS,
  MUTATION_TARGETS,
  applyMutant,
  formatMutationMarkdown,
  generateMutants,
  parseMutationArgs,
  summarizeMutationResults,
} from './lib/mutation-core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function printHelp() {
  process.stdout.write(
    [
      'Usage: node scripts/run-mutation.mjs [options]',
      '',
      'Options:',
      `  --target <id[,id]>   Target(s) to mutate (default: all: ${MUTATION_TARGETS.map((t) => t.id).join(', ')})`,
      `  --max-mutants <N>    Max mutants sampled per target, 1..1000 (default: ${DEFAULT_MAX_MUTANTS_PER_TARGET})`,
      `  --min-score <pct>    Minimum overall mutation score % 0..100 (default: ${DEFAULT_MIN_MUTATION_SCORE})`,
      `  --concurrency <N>    Parallel sandbox workers 1..8 (default: ${DEFAULT_CONCURRENCY})`,
      `  --timeout-ms <N>     Per-mutant test timeout in ms (default: ${DEFAULT_MUTANT_TIMEOUT_MS})`,
      '  --out <path>         Write Markdown report to <path>',
      '  --json-out <path>    Write JSON report to <path>',
      '  --dry-run            Generate and list mutant counts without executing tests',
      '  -h, --help           Show this help message',
    ].join('\n') + '\n'
  );
}

function copyTree(src, dest) {
  fs.cpSync(src, dest, { recursive: true, force: true });
}

/**
 * Verify that `relFile` inside `sandboxDir` is a regular file (never a symlink) whose realpath
 * stays strictly inside `sandboxDir`, preventing mutation writes from escaping into the checkout.
 *
 * @param {string} sandboxDir
 * @param {string} relFile
 * @returns {string}
 */
export function resolveSafeSandboxTargetPath(sandboxDir, relFile) {
  const realSandbox = fs.realpathSync.native(sandboxDir);
  const candidate = path.resolve(realSandbox, relFile);
  const st = fs.lstatSync(candidate);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refused to mutate non-regular or symlinked target in sandbox: ${relFile}`);
  }
  const realTarget = fs.realpathSync.native(candidate);
  const rel = path.relative(realSandbox, realTarget);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Refused to mutate target resolving outside sandbox: ${relFile}`);
  }
  return realTarget;
}

/**
 * Atomically replace the sandbox target file by writing the mutant to a fresh sibling file and
 * renaming over the target so hard links to checkout files can never be mutated in place.
 *
 * @param {string} sandboxDir
 * @param {string} relFile
 * @param {string} content
 */
export function writeMutantReplacingTarget(sandboxDir, relFile, content) {
  const targetPath = resolveSafeSandboxTargetPath(sandboxDir, relFile);
  const tmpPath = path.join(
    path.dirname(targetPath),
    `.hm-mut-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`
  );
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp mutant file after rename failure.
    }
    throw err;
  }
}

export function createSandbox(repoRoot, testFiles) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mut-656-')));
  try {
    fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(dir, 'package.json'));
    for (const sub of ['src', 'bin', 'catalog', 'scripts']) {
      const from = path.join(repoRoot, sub);
      if (fs.existsSync(from)) copyTree(from, path.join(dir, sub));
    }
    const helpersDir = path.join(repoRoot, 'test', 'helpers');
    if (fs.existsSync(helpersDir)) {
      copyTree(helpersDir, path.join(dir, 'test', 'helpers'));
    }
    // publish-no-replace imports the coverage helper from outside test/helpers.
    for (const relFile of ['scripts/lib/v8-coverage-env.mjs', ...testFiles]) {
      const absFrom = path.join(repoRoot, relFile);
      const absTo = path.join(dir, relFile);
      fs.mkdirSync(path.dirname(absTo), { recursive: true });
      fs.copyFileSync(absFrom, absTo);
    }
    return dir;
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    throw err;
  }
}

const activeChildren = new Set();
let interruptedSignal = null;

function stopAllActiveChildren() {
  for (const child of activeChildren) {
    try {
      terminateChildProcess(child, { graceMs: 200 });
    } catch {
      // Child already exited.
    }
  }
}

// Detect OS-signal crashes, inner child-test timeouts, or test-file startup/spawn failures in
// Node's TAP diagnostics / stderr so parallel contention never scores infrastructure errors as kills.
const TAP_SIGNAL_CRASH_RE = /^\s*(?:signal:\s*['"]?SIG[A-Z0-9]+['"]?|error:\s*['"]?test exited with signal\b)/m;
const TAP_INNER_TIMEOUT_RE = /^\s*(?:failureType:\s*['"]?testTimeoutFailure['"]?|error:\s*.*\b(?:timed out|ETIMEDOUT)\b)/im;
// Match actual child-process spawn failures or OS resource/storage failures reported as top-level
// TAP error codes (never errno names like `ENOSPC` printed inside an AssertionError's expected text).
const TAP_SPAWN_ERROR_RE = /(?:syscall:\s*['"]?spawn\b|Error:\s*spawn\b|\bspawn\s+\S+\s+(?:EAGAIN|EMFILE|ENFILE|ENOMEM)\b)/i;
const TAP_FS_RESOURCE_CODE_RE = /^\s*code:\s*['"]?(?:ENOSPC|EDQUOT|EMFILE|ENFILE|EAGAIN|ENOMEM)['"]?\s*$/;
const TAP_PASS_SUMMARY_RE = /^# pass (\d+)\s*$/;
const TAP_NON_SKIPPED_OK_RE = /^\s*ok \d+ - (?![^\n]*#\s*(?:SKIP|TODO)\b)/i;
const TAP_SUBTEST_RESULT_RE = /^ {2,}(?:ok|not ok) \d+/;
const TAP_TOP_RESULT_RE = /^(?:ok|not ok) \d+/;
const TAP_FILE_FAIL_RE = /^not ok \d+ - .*\.(?:m?js|cjs)\s*$/i;
const TAP_JS_ERROR_RE = /\b(?:AssertionError|SyntaxError|TypeError|ReferenceError|RangeError|ERR_ASSERTION)\b/;

// Match the original suites inside consolidated files, including their nested tests.
export function mutationTestArgs({ tests, suites }) {
  const args = ['--test', '--test-reporter=tap'];
  if (suites) args.push(`--test-name-pattern=^(?:${suites.join('|')})(?: |$)`);
  return [...args, ...tests];
}

function runTestsInSandbox(sandboxDir, target, timeoutMs) {
  return new Promise((resolve) => {
    if (interruptedSignal) {
      resolve({ status: null, signal: interruptedSignal, timedOut: false, runnerError: true });
      return;
    }
    const workerTmp = path.join(sandboxDir, '.tmp');
    fs.rmSync(workerTmp, { recursive: true, force: true });
    fs.mkdirSync(workerTmp, { recursive: true });
    const childEnv = {
      ...process.env,
      HM_NO_UPDATE_CHECK: '1',
      HM_MUTATION_RUN: '1',
      CI: '1',
      TMPDIR: workerTmp,
      TMP: workerTmp,
      TEMP: workerTmp,
    };
    delete childEnv.NODE_TEST_CONTEXT;
    // Strip inherited NODE_OPTIONS so ambient `--test-name-pattern` filters cannot silence tests.
    delete childEnv.NODE_OPTIONS;
    const child = spawn(process.execPath, mutationTestArgs(target), {
      cwd: sandboxDir,
      env: childEnv,
      detached: process.platform !== 'win32',
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChildren.add(child);
    let settled = false;
    let timedOut = false;
    let tapSignalled = false;
    let tapTimedOut = false;
    let tapSpawnError = false;
    let tapRanSubtest = false;
    let tapRanTopLevel = false;
    let tapSawJsError = false;
    /** @type {number | null} */
    let tapPassCount = null;
    let tapNonSkippedOkCount = 0;
    let fileHasSubtest = false;
    let tapFileStartupFail = false;
    let tapPartial = '';
    let errPartial = '';
    const scanTapLine = (line) => {
      const passMatch = TAP_PASS_SUMMARY_RE.exec(line);
      if (passMatch) {
        tapPassCount = Number(passMatch[1]) || 0;
      }
      if (TAP_NON_SKIPPED_OK_RE.test(line)) {
        tapNonSkippedOkCount++;
      }
      if (TAP_SUBTEST_RESULT_RE.test(line)) {
        tapRanSubtest = true;
        fileHasSubtest = true;
      } else if (TAP_TOP_RESULT_RE.test(line)) {
        tapRanTopLevel = true;
        if (TAP_FILE_FAIL_RE.test(line) && !fileHasSubtest) {
          tapFileStartupFail = true;
        }
        fileHasSubtest = false;
      }
      if (!tapSawJsError && TAP_JS_ERROR_RE.test(line)) tapSawJsError = true;
      if (!tapSignalled && TAP_SIGNAL_CRASH_RE.test(line)) tapSignalled = true;
      if (!tapTimedOut && TAP_INNER_TIMEOUT_RE.test(line)) tapTimedOut = true;
      if (!tapSpawnError && (TAP_SPAWN_ERROR_RE.test(line) || TAP_FS_RESOURCE_CODE_RE.test(line))) {
        tapSpawnError = true;
      }
    };
    const scanErrLine = (line) => {
      if (!tapSawJsError && TAP_JS_ERROR_RE.test(line)) tapSawJsError = true;
      if (!tapSpawnError && (TAP_SPAWN_ERROR_RE.test(line) || TAP_FS_RESOURCE_CODE_RE.test(line))) {
        tapSpawnError = true;
      }
      if (!tapSignalled && TAP_SIGNAL_CRASH_RE.test(line)) tapSignalled = true;
    };
    child.stdout.on('data', (chunk) => {
      const combined = tapPartial + chunk.toString('utf8');
      const lines = combined.split(/\r?\n/);
      tapPartial = lines.pop() ?? '';
      // Cap unbounded single-line partial buffer so memory stays strictly bounded.
      if (tapPartial.length > 16 * 1024) tapPartial = tapPartial.slice(-4096);
      for (const line of lines) scanTapLine(line);
    });
    child.stderr.on('data', (chunk) => {
      const combined = errPartial + chunk.toString('utf8');
      const lines = combined.split(/\r?\n/);
      errPartial = lines.pop() ?? '';
      if (errPartial.length > 16 * 1024) errPartial = errPartial.slice(-4096);
      for (const line of lines) scanErrLine(line);
    });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      clearTimeout(timer);
      try {
        fs.rmSync(workerTmp, { recursive: true, force: true });
      } catch {
        // Best-effort per-run temp cleanup; outer sandbox cleanup removes sandboxDir on exit.
      }
      resolve(result);
    };
    const childPgid = process.platform !== 'win32' && Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
    if (childPgid !== null) {
      // Sweep any surviving detached POSIX process-group descendants on leader exit before PGID reuse.
      child.once('exit', () => {
        killSurvivingProcessGroup(childPgid);
      });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      terminateChildProcess(child, { graceMs: 200 });
    }, timeoutMs);
    child.once('error', () => {
      finish({ status: null, signal: null, timedOut: false, runnerError: true, passedTests: 0 });
    });
    child.once('close', (code, signal) => {
      if (tapPartial) scanTapLine(tapPartial);
      if (errPartial) scanErrLine(errPartial);
      const effectiveTimedOut = timedOut || (code !== 0 && tapTimedOut);
      const testProcessSignalled = !effectiveTimedOut && code !== 0 && tapSignalled;
      // Classify OS spawn failures, zero-test exits, or per-file startup crashes (file-level
      // `not ok` with zero subtests and no mutant-induced JS error) as runner errors, never kills.
      const startupWithoutJsError = (!tapRanTopLevel && !tapRanSubtest) || (tapFileStartupFail && !tapSawJsError);
      const startupOrSpawnError =
        !effectiveTimedOut && code !== 0 && (tapSpawnError || startupWithoutJsError);
      const killedExternally =
        !effectiveTimedOut && (signal !== null || code === null || testProcessSignalled || startupOrSpawnError);
      // Trust the TAP `# pass N` summary (including `0` when all tests skipped); only fall back to
      // counting non-skipped `ok` lines when the summary line is absent.
      const passedTests = tapPassCount !== null ? tapPassCount : tapNonSkippedOkCount;
      finish({ status: code, signal, timedOut: effectiveTimedOut, runnerError: killedExternally, passedTests });
    });
  });
}

async function evaluateTarget(target, opts) {
  const absSource = path.join(REPO_ROOT, target.file);
  const originalSource = fs.readFileSync(absSource, 'utf8');
  const mutants = generateMutants(originalSource, {
    startAnchor: target.startAnchor,
    endAnchor: target.endAnchor,
    maxMutants: opts.maxMutants,
  });

  if (opts.dryRun) {
    return {
      id: target.id,
      file: target.file,
      baselineOk: true,
      killed: 0,
      timeout: 0,
      survived: [],
      total: mutants.length,
    };
  }

  const workerCount = Math.min(opts.concurrency, Math.max(1, mutants.length));
  const sandboxes = [];
  try {
    // Baseline check uses the same timeout as mutants so a slow suite never awards false timeout kills.
    const baseSandbox = createSandbox(REPO_ROOT, target.tests);
    sandboxes.push(baseSandbox);
    const baseline = await runTestsInSandbox(baseSandbox, target, opts.timeoutMs);
    if (baseline.runnerError || baseline.timedOut || baseline.status !== 0 || (baseline.passedTests || 0) < 1) {
      return {
        id: target.id,
        file: target.file,
        baselineOk: false,
        killed: 0,
        timeout: 0,
        runnerErrors: baseline.runnerError ? 1 : 0,
        survived: [],
        total: mutants.length,
      };
    }

    for (let w = 1; w < workerCount; w++) {
      sandboxes.push(createSandbox(REPO_ROOT, target.tests));
    }

    let cursor = 0;
    let killed = 0;
    let timeout = 0;
    let runnerErrors = 0;
    const survived = [];
    const contendedTimeouts = [];

    const recordOutcome = (mutant, res, allowContentionRetry) => {
      if (res.runnerError) {
        runnerErrors++;
      } else if (res.timedOut) {
        if (allowContentionRetry) contendedTimeouts.push(mutant);
        else timeout++;
      } else if (res.status !== 0) {
        killed++;
      } else {
        survived.push({
          line: mutant.line,
          operator: mutant.operator,
          original: mutant.original,
          replacement: mutant.replacement,
        });
      }
    };

    let workerFailure = null;

    const runWorker = async (sandboxDir) => {
      try {
        while (cursor < mutants.length) {
          if (interruptedSignal || workerFailure) break;
          const mutant = mutants[cursor++];
          // Validate and replace via fresh-inode rename so neither symlinks nor hard links can
          // redirect writes outside the sandbox; outer cleanup deletes the sandbox on exit.
          writeMutantReplacingTarget(sandboxDir, target.file, applyMutant(originalSource, mutant));
          const res = await runTestsInSandbox(sandboxDir, target, opts.timeoutMs);
          recordOutcome(mutant, res, workerCount > 1);
        }
      } catch (err) {
        if (!workerFailure) workerFailure = err;
        stopAllActiveChildren();
      }
    };

    // Wait for every worker to settle before cleanup so sandboxes are never removed while in use.
    await Promise.allSettled(sandboxes.map((sb) => runWorker(sb)));
    if (workerFailure) throw workerFailure;

    // Retry any mutant that timed out under parallel worker contention sequentially (no contention)
    // so slow host load never awards false timeout kills.
    if (contendedTimeouts.length > 0 && !interruptedSignal) {
      for (const mutant of contendedTimeouts) {
        if (interruptedSignal) break;
        writeMutantReplacingTarget(sandboxes[0], target.file, applyMutant(originalSource, mutant));
        const res = await runTestsInSandbox(sandboxes[0], target, opts.timeoutMs);
        recordOutcome(mutant, res, false);
      }
    }

    return {
      id: target.id,
      file: target.file,
      baselineOk: true,
      killed,
      timeout,
      runnerErrors,
      survived,
      total: mutants.length,
    };
  } finally {
    for (const sb of sandboxes) {
      fs.rmSync(sb, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
}

async function main() {
  let opts;
  try {
    opts = parseMutationArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[mutation] ${err.message}\n`);
    return 2;
  }

  if (opts.help) {
    printHelp();
    return 0;
  }

  const selectedTargets =
    opts.targets.length > 0
      ? MUTATION_TARGETS.filter((t) => opts.targets.includes(t.id))
      : [...MUTATION_TARGETS];

  const onSignal = (sig) => {
    interruptedSignal = sig;
    stopAllActiveChildren();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const results = [];
  try {
    for (const target of selectedTargets) {
      if (interruptedSignal) break;
      process.stdout.write(`[mutation] ${opts.dryRun ? 'planning' : 'running'} ${target.id} (${target.file})...\n`);
      const res = await evaluateTarget(target, opts);
      results.push(res);
      if (opts.dryRun) {
        process.stdout.write(`[mutation] ${target.id}: ${res.total} mutant(s) planned\n`);
      } else {
        const detected = res.killed + res.timeout;
        const pct = res.total > 0 ? ((detected / res.total) * 100).toFixed(1) : '0.0';
        process.stdout.write(
          `[mutation] ${target.id}: baseline=${res.baselineOk ? 'PASS' : 'FAIL'} killed=${res.killed} timeout=${res.timeout} survived=${res.survived.length}/${res.total} (${pct}%)\n`
        );
      }
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    stopAllActiveChildren();
  }

  if (interruptedSignal) {
    process.stderr.write(`[mutation] Interrupted by ${interruptedSignal}; sandboxes cleaned up.\n`);
    return 1;
  }

  if (opts.dryRun) {
    const totalPlanned = results.reduce((sum, r) => sum + r.total, 0);
    process.stdout.write(`[mutation] Dry-run complete: ${totalPlanned} mutant(s) across ${results.length} target(s).\n`);
    return 0;
  }

  const summary = summarizeMutationResults(results, { minScore: opts.minScore });
  const md = formatMutationMarkdown(summary);
  process.stdout.write(`\n${md}`);

  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, md, 'utf8');
  }
  if (opts.jsonOut) {
    const jsonPath = path.resolve(opts.jsonOut);
    fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
    fs.writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  }

  return summary.ok ? 0 : 1;
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectExecution()) {
  process.exitCode = await main();
}

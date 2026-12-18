#!/usr/bin/env node
// Zero-dependency test timing profiler and per-file duration budget guardrail (#1137).
// Usage: node scripts/test-timing-audit.mjs [--json] [--top N] [--tier unit|integration|scripts|runtime|all] [--budget]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFileAtomic } from '../src/fs-safe.js';
import { VALID_TIER_TARGETS, batchFileArgs, getTierFiles, normalizeRepoRelPath } from './lib/test-tiers.mjs';
import {
  TIMING_REPORT_SCHEMA,
  buildTimingReport,
  formatTimingTable,
  parseReporterJsonl,
  parseTapTimingOutput,
} from './lib/test-timing-core.mjs';
import {
  DEFAULT_BUDGET_FILENAME,
  buildDurationBaseline,
  evaluateDurationBudget,
  loadDurationBaseline,
  lowerDurationBaseline,
  writeDurationBaselineAtomic,
} from './lib/test-budget.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const REPORTER_PATH = fileURLToPath(new URL('./lib/test-timing-reporter.mjs', import.meta.url));

const HELP = [
  'Usage: node scripts/test-timing-audit.mjs [options]',
  '',
  'Options:',
  '  --json                   Emit machine-readable JSON report',
  '  --top <N>                Number of slowest files/tests to include (default: 20)',
  '  --tier <name>            Run/profile tier: unit, integration, scripts, runtime, or all (default: all)',
  '  --concurrency <N>        Pass --test-concurrency=<N> to node --test',
  '  --files <a,b,...>        Profile an explicit comma-separated subset of test files',
  '  --from-tap <path>        Parse existing TAP v13 timing output instead of running tests',
  '  --from-json <path>       Parse existing timing JSON report instead of running tests',
  '  --budget                 Enforce per-file duration budget against baseline',
  '  --warn-only              Report budget violations as warnings (exit 0 unless tests failed)',
  '  --strict                 Fail on budget warnings as well as violations',
  '  --tolerance <N>          Multiply budget ceilings by <N> (or set HM_TEST_BUDGET_TOLERANCE)',
  `  --baseline <path>        Override budget baseline path (default: ${DEFAULT_BUDGET_FILENAME})`,
  '  --init-baseline          Write initial duration budget baseline (refuses overwrite without --force)',
  '  --update-baseline        Lower/prune duration budget baseline from current run (downward-only)',
  '  --force                  Allow --init-baseline to overwrite an existing baseline',
  '  --out <path>             Write JSON timing report atomically to <path>',
  '  -h, --help               Show this help',
].join('\n');

const STRICT_NUMBER_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

/**
 * Parse a strict positive decimal number (rejects trailing junk like `150%`).
 *
 * @param {string} label
 * @param {string | undefined} raw
 * @returns {{ value: number | null, error: string | null }}
 */
function parsePositiveNumber(label, raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text || !STRICT_NUMBER_RE.test(text)) {
    return { value: null, error: `${label} requires a positive number (got "${raw ?? ''}").` };
  }
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0) {
    return { value: null, error: `${label} requires a positive number (got "${raw ?? ''}").` };
  }
  return { value: n, error: null };
}

/**
 * Parse positive integer CLI option.
 *
 * @param {string} flag
 * @param {string | undefined} raw
 * @returns {{ value: number | null, error: string | null }}
 */
function parsePositiveInt(flag, raw) {
  if (!raw || !/^\d+$/.test(raw)) {
    return { value: null, error: `${flag} requires a positive integer (got "${raw ?? ''}").` };
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n <= 0) {
    return { value: null, error: `${flag} must be >= 1.` };
  }
  return { value: n, error: null };
}

/**
 * Parse CLI arguments for `test-timing-audit.mjs`.
 *
 * @param {readonly string[]} argv
 * @param {Record<string, string | undefined>} [env]
 */
export function parseTimingAuditArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    json: false,
    top: 20,
    tier: /** @type {'unit' | 'integration' | 'scripts' | 'runtime' | 'all'} */ ('all'),
    concurrency: /** @type {number | null} */ (null),
    files: /** @type {string[] | null} */ (null),
    fromTap: /** @type {string | null} */ (null),
    fromJson: /** @type {string | null} */ (null),
    budget: false,
    warnOnly: false,
    strict: false,
    tolerance: 1.0,
    baseline: /** @type {string | null} */ (null),
    initBaseline: false,
    updateBaseline: false,
    force: false,
    out: /** @type {string | null} */ (null),
    help: false,
    error: /** @type {string | null} */ (null),
  };

  if (env.HM_TEST_BUDGET_TOLERANCE !== undefined && env.HM_TEST_BUDGET_TOLERANCE !== '') {
    const parsedTol = parsePositiveNumber('HM_TEST_BUDGET_TOLERANCE', env.HM_TEST_BUDGET_TOLERANCE);
    if (parsedTol.error) return { ...opts, error: parsedTol.error };
    opts.tolerance = /** @type {number} */ (parsedTol.value);
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const readVal = (prefix) => (arg.startsWith(`${prefix}=`) ? arg.slice(prefix.length + 1) : argv[++i]);

    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--budget') opts.budget = true;
    else if (arg === '--warn-only') opts.warnOnly = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--init-baseline') opts.initBaseline = true;
    else if (arg === '--update-baseline') opts.updateBaseline = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--top' || arg.startsWith('--top=')) {
      const parsed = parsePositiveInt('--top', readVal('--top'));
      if (parsed.error) return { ...opts, error: parsed.error };
      opts.top = /** @type {number} */ (parsed.value);
    } else if (arg === '--concurrency' || arg.startsWith('--concurrency=')) {
      const parsed = parsePositiveInt('--concurrency', readVal('--concurrency'));
      if (parsed.error) return { ...opts, error: parsed.error };
      opts.concurrency = parsed.value;
    } else if (arg === '--tier' || arg.startsWith('--tier=')) {
      const val = readVal('--tier');
      if (!val || !VALID_TIER_TARGETS.includes(val)) {
        return { ...opts, error: `Unknown tier "${val ?? ''}". Expected: ${VALID_TIER_TARGETS.join(', ')}.` };
      }
      opts.tier = /** @type {typeof opts.tier} */ (val);
    } else if (arg === '--files' || arg.startsWith('--files=')) {
      const raw = readVal('--files') ?? '';
      const list = raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (list.length === 0) return { ...opts, error: '--files requires at least one test file path.' };
      opts.files = list;
    } else if (arg === '--from-tap' || arg.startsWith('--from-tap=')) {
      const val = readVal('--from-tap');
      if (!val) return { ...opts, error: '--from-tap requires a file path.' };
      opts.fromTap = val;
    } else if (arg === '--from-json' || arg.startsWith('--from-json=')) {
      const val = readVal('--from-json');
      if (!val) return { ...opts, error: '--from-json requires a file path.' };
      opts.fromJson = val;
    } else if (arg === '--baseline' || arg.startsWith('--baseline=')) {
      const val = readVal('--baseline');
      if (!val) return { ...opts, error: '--baseline requires a file path.' };
      opts.baseline = val;
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      const val = readVal('--out');
      if (!val) return { ...opts, error: '--out requires a file path.' };
      opts.out = val;
    } else if (arg === '--tolerance' || arg.startsWith('--tolerance=')) {
      const parsedTol = parsePositiveNumber('--tolerance', readVal('--tolerance'));
      if (parsedTol.error) return { ...opts, error: parsedTol.error };
      opts.tolerance = /** @type {number} */ (parsedTol.value);
    } else {
      return { ...opts, error: `Unknown argument "${arg}".` };
    }
  }

  if (opts.fromTap && opts.fromJson) {
    return { ...opts, error: '--from-tap and --from-json cannot be used together.' };
  }
  if (opts.initBaseline && opts.updateBaseline) {
    return { ...opts, error: '--init-baseline and --update-baseline cannot be used together.' };
  }
  return opts;
}

/**
 * Spawn `node --test` with the timing NDJSON reporter into `destPath`.
 *
 * @param {string[]} args
 * @param {string} cwd
 * @returns {Promise<{ code: number | null, signal: string | null, error: Error | null }>}
 */
function runTestProcess(args, cwd) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, args, {
      cwd,
      env: childEnv,
      stdio: ['ignore', 'ignore', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    let stderrText = '';
    child.stderr?.on('data', (chunk) => {
      stderrText += String(chunk);
    });
    const forward = (/** @type {string} */ sig) => child.kill(sig);
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);
    const cleanup = () => {
      process.off('SIGINT', forward);
      process.off('SIGTERM', forward);
    };
    child.once('error', (error) => {
      cleanup();
      resolve({ code: null, signal: null, error });
    });
    child.once('close', (code, signal) => {
      cleanup();
      if (code !== 0 && stderrText.trim()) {
        process.stderr.write(`${stderrText.trimEnd()}\n`);
      }
      resolve({ code, signal, error: null });
    });
  });
}

/**
 * Execute tests across one or more batches and collect NDJSON timing output.
 *
 * @param {{
 *   rootDir: string,
 *   files: string[],
 *   concurrency: number | null,
 *   platform: string,
 *   stderr: { write(chunk: string): any },
 * }} params
 */
async function executeTimedSuite({ rootDir, files, concurrency, platform, stderr }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-timing-'));
  const reporterUrl = pathToFileURL(REPORTER_PATH).href;
  const batches = platform === 'win32' ? batchFileArgs(files) : [files];
  let combinedJsonl = '';
  let exitCode = 0;
  const t0 = process.hrtime.bigint();

  try {
    for (let i = 0; i < batches.length; i++) {
      const destPath = path.join(tmpDir, `events-${i}.jsonl`);
      const args = [
        '--test',
        ...(concurrency ? [`--test-concurrency=${concurrency}`] : []),
        `--test-reporter=${reporterUrl}`,
        `--test-reporter-destination=${destPath}`,
        ...batches[i],
      ];
      const res = await runTestProcess(args, rootDir);
      try {
        combinedJsonl += fs.readFileSync(destPath, 'utf8');
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      if (res.error) {
        stderr.write(`[test-profile] failed to spawn node --test: ${res.error.message}\n`);
        exitCode = 1;
        break;
      }
      if (res.signal) {
        stderr.write(`[test-profile] node --test terminated by signal ${res.signal}\n`);
        exitCode = 1;
        break;
      }
      if (res.code !== 0) {
        exitCode = res.code ?? 1;
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }

  return {
    rawJsonl: combinedJsonl,
    wallMs: Number(process.hrtime.bigint() - t0) / 1e6,
    testExitCode: exitCode,
  };
}

/**
 * CLI entrypoint for `scripts/test-timing-audit.mjs`.
 *
 * @param {readonly string[]} argv
 * @param {{
 *   rootDir?: string,
 *   env?: Record<string, string | undefined>,
 *   stdout?: { write(chunk: string): any },
 *   stderr?: { write(chunk: string): any },
 *   platform?: string,
 * }} [runtime]
 * @returns {Promise<number>}
 */
export async function runTimingAuditCli(argv = process.argv.slice(2), runtime = {}) {
  const rootDir = runtime.rootDir ?? REPO_ROOT;
  const env = runtime.env ?? process.env;
  const stdout = runtime.stdout ?? process.stdout;
  const stderr = runtime.stderr ?? process.stderr;
  const platform = runtime.platform ?? process.platform;

  const opts = parseTimingAuditArgs(argv, env);
  if (opts.error) {
    stderr.write(`${opts.error}\n${HELP}\n`);
    return 2;
  }
  if (opts.help) {
    stdout.write(`${HELP}\n`);
    return 0;
  }

  const tierInfo = getTierFiles(rootDir, opts.tier);
  const { fileToTier } = tierInfo.classification;

  let report;
  let testExitCode = 0;

  if (opts.fromTap) {
    const rawTap = fs.readFileSync(path.resolve(rootDir, opts.fromTap), 'utf8');
    const parsed = parseTapTimingOutput(rawTap, rootDir);
    if (parsed.files.length === 0 && parsed.tests.length === 0) {
      stderr.write('[test-profile] Imported TAP file contains no test timing records.\n');
      return 1;
    }
    report = buildTimingReport({
      files: parsed.files,
      tests: parsed.tests,
      wallMs: parsed.totalDurationMs,
      counts: parsed.counts,
      fileToTier,
      top: opts.top,
    });
    if (report.summary.failed > 0 || report.files.some((f) => f.failed > 0)) {
      testExitCode = 1;
    }
  } else if (opts.fromJson) {
    let rawJson;
    try {
      rawJson = JSON.parse(fs.readFileSync(path.resolve(rootDir, opts.fromJson), 'utf8'));
    } catch (err) {
      stderr.write(`[test-profile] Invalid JSON timing report: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
    const validSchema =
      rawJson &&
      typeof rawJson === 'object' &&
      !Array.isArray(rawJson) &&
      (rawJson.schema === undefined || rawJson.schema === TIMING_REPORT_SCHEMA) &&
      Array.isArray(rawJson.files) &&
      rawJson.files.length > 0 &&
      rawJson.files.every(
        (/** @type {any} */ f) =>
          f &&
          typeof f === 'object' &&
          typeof f.file === 'string' &&
          f.file.trim().length > 0 &&
          Number.isFinite(f.durationMs) &&
          f.durationMs >= 0
      );
    if (!validSchema) {
      stderr.write('[test-profile] Imported JSON timing report is empty or malformed.\n');
      return 1;
    }
    report = buildTimingReport({
      files: rawJson.files,
      tests: rawJson.slowestTests ?? rawJson.tests ?? [],
      wallMs: rawJson.summary?.wallMs ?? null,
      sumTestMsOverride: Number.isFinite(rawJson.summary?.sumTestMs) ? rawJson.summary.sumTestMs : null,
      counts: rawJson.summary
        ? {
            tests: rawJson.summary.testCount ?? 0,
            passed: rawJson.summary.passed ?? 0,
            failed: rawJson.summary.failed ?? 0,
            skipped: rawJson.summary.skipped ?? 0,
            todo: 0,
          }
        : null,
      fileToTier,
      top: opts.top,
    });
    if (report.summary.failed > 0 || report.files.some((f) => f.failed > 0)) {
      testExitCode = 1;
    }
  } else {
    const selectedFiles = opts.files
      ? opts.files.map((f) => normalizeRepoRelPath(f))
      : tierInfo.files;
    if (selectedFiles.length === 0) {
      stderr.write('No test files selected to profile.\n');
      return 1;
    }
    const execRes = await executeTimedSuite({
      rootDir,
      files: selectedFiles,
      concurrency: opts.concurrency,
      platform,
      stderr,
    });
    testExitCode = execRes.testExitCode;
    const parsed = parseReporterJsonl(execRes.rawJsonl, rootDir);
    if (parsed.files.length === 0 && parsed.tests.length === 0) {
      stderr.write('[test-profile] Test runner produced no timing reporter events.\n');
      return testExitCode || 1;
    }
    report = buildTimingReport({
      files: parsed.files,
      tests: parsed.tests,
      wallMs: execRes.wallMs,
      counts: parsed.counts,
      fileToTier,
      top: opts.top,
    });
  }

  const isPartialRun = Boolean(
    opts.files ||
      opts.tier !== 'all' ||
      (tierInfo.classification.files.length > 0 && report.files.length < tierInfo.classification.files.length)
  );
  const unattributed = report.files.some((f) => f.file === '<tap>' || f.file === '<unknown>');
  const baselinePath = path.resolve(rootDir, opts.baseline ?? DEFAULT_BUDGET_FILENAME);

  if (opts.initBaseline) {
    if (testExitCode !== 0) {
      stderr.write('[test-budget] Refusing --init-baseline because tests failed.\n');
    } else if (unattributed) {
      stderr.write('[test-budget] Refusing --init-baseline: per-file attribution is required.\n');
      return 1;
    } else if (isPartialRun && !opts.force) {
      stderr.write('[test-budget] Refusing --init-baseline on a partial suite selection.\n');
      return 1;
    } else {
      const existing = loadDurationBaseline(baselinePath);
      if ((existing.baseline || existing.error) && !opts.force) {
        stderr.write(
          `[test-budget] Baseline already exists at ${normalizeRepoRelPath(path.relative(rootDir, baselinePath))}. Pass --update-baseline or --force.\n`
        );
        return 1;
      }
      const built = buildDurationBaseline(report);
      writeDurationBaselineAtomic(baselinePath, built);
      stderr.write(
        `[test-budget] Wrote ${Object.keys(built.files).length} baselined slow-file ceilings to ${normalizeRepoRelPath(path.relative(rootDir, baselinePath))}.\n`
      );
    }
  } else if (opts.updateBaseline) {
    if (testExitCode !== 0) {
      stderr.write('[test-budget] Refusing --update-baseline because tests failed.\n');
    } else if (unattributed) {
      stderr.write('[test-budget] Refusing --update-baseline: per-file attribution is required.\n');
      return 1;
    } else {
      const loaded = loadDurationBaseline(baselinePath);
      if (loaded.error || !loaded.baseline) {
        stderr.write(`${loaded.error ?? 'Baseline is missing. Run with --init-baseline first.'}\n`);
        return 1;
      }
      const lowered = lowerDurationBaseline(report, loaded.baseline, { partial: isPartialRun });
      writeDurationBaselineAtomic(baselinePath, lowered);
      stderr.write(
        `[test-budget] Updated baseline (${Object.keys(lowered.files).length} entries; downward-only${isPartialRun ? ', unmeasured preserved' : ''}).\n`
      );
    }
  }

  let budgetResult = null;
  if (opts.budget) {
    if (unattributed) {
      stderr.write('[test-budget] Refusing --budget: unattributed <tap>/<unknown> entries cannot be checked per file.\n');
      return 1;
    }
    const loaded = loadDurationBaseline(baselinePath);
    if (loaded.error) {
      stderr.write(`[test-budget] ${loaded.error}\n`);
      return 1;
    }
    budgetResult = evaluateDurationBudget(report, loaded.baseline, {
      tolerance: opts.tolerance,
      partial: isPartialRun,
    });
  }

  const outputPayload = opts.budget ? { ...report, budget: budgetResult } : report;
  if (opts.out) {
    writeFileAtomic(path.resolve(rootDir, opts.out), `${JSON.stringify(outputPayload, null, 2)}\n`, {
      mode: 0o600,
    });
  }

  if (opts.json) {
    stdout.write(`${JSON.stringify(outputPayload, null, 2)}\n`);
  } else {
    stdout.write(formatTimingTable(report, { budgetResult }));
  }

  if (testExitCode !== 0) return testExitCode;
  if (budgetResult && !opts.warnOnly) {
    if (!budgetResult.ok) return 1;
    if (opts.strict && budgetResult.warnings.length > 0) return 1;
  }
  return 0;
}

const isNodeTestWorker = Boolean(process.env.NODE_TEST_CONTEXT);

if (
  !isNodeTestWorker &&
  process.argv[1] &&
  fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename)
) {
  process.exitCode = await runTimingAuditCli();
}

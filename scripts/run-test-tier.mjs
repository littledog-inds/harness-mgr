#!/usr/bin/env node
// Deterministic tier runner for `npm run test:unit`, `test:integration`, `test:scripts`, and hostile-env (#1137).
// Zero runtime dependencies; Node >=20 ESM; shell: false.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VALID_TIER_TARGETS, batchFileArgs, getTierFiles } from './lib/test-tiers.mjs';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');

const HELP = [
  'Usage: node scripts/run-test-tier.mjs <unit|integration|scripts|runtime|all> [options] [-- <node --test args>]',
  '',
  'Options:',
  '  --list       Print matching test files without executing them',
  '  --json       With --list, emit JSON summary with tier counts and files',
  '  -h, --help   Show this help',
].join('\n');

/**
 * Parse CLI arguments for the tier runner.
 *
 * @param {readonly string[]} argv
 * @returns {{
 *   tier: string | null,
 *   list: boolean,
 *   json: boolean,
 *   help: boolean,
 *   extraArgs: string[],
 *   error: string | null,
 * }}
 */
export function parseTierRunnerArgs(argv) {
  let tier = null;
  let list = false;
  let json = false;
  let help = false;
  /** @type {string[]} */
  const extraArgs = [];
  let passthrough = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (passthrough) {
      extraArgs.push(arg);
      continue;
    }
    if (arg === '--') {
      passthrough = true;
      continue;
    }
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--list') {
      list = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg.startsWith('-')) {
      return { tier, list, json, help, extraArgs, error: `Unknown argument "${arg}".` };
    }
    if (tier !== null) {
      return { tier, list, json, help, extraArgs, error: `Unexpected positional argument "${arg}".` };
    }
    if (!VALID_TIER_TARGETS.includes(arg)) {
      return {
        tier,
        list,
        json,
        help,
        extraArgs,
        error: `Unknown tier "${arg}". Expected one of: ${VALID_TIER_TARGETS.join(', ')}.`,
      };
    }
    tier = arg;
  }

  if (!help && tier === null) {
    return {
      tier,
      list,
      json,
      help,
      extraArgs,
      error: `Missing tier name. Expected one of: ${VALID_TIER_TARGETS.join(', ')}.`,
    };
  }
  return { tier, list, json, help, extraArgs, error: null };
}

/**
 * Execute one batch of test files with `node --test`, forwarding signals cleanly.
 *
 * @param {string[]} args
 * @param {string} cwd
 * @returns {Promise<{ code: number | null, signal: string | null, error: Error | null }>}
 */
function runNodeTestBatch(args, cwd) {
  return new Promise((resolve) => {
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, args, {
      cwd,
      env: childEnv,
      stdio: 'inherit',
      shell: false,
      windowsHide: true,
    });
    /** @param {string} sig */
    const forward = (sig) => {
      child.kill(sig);
    };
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
      resolve({ code, signal, error: null });
    });
  });
}

/**
 * CLI entrypoint.
 *
 * @param {readonly string[]} argv
 * @param {{
 *   rootDir?: string,
 *   stdout?: { write(chunk: string): any },
 *   stderr?: { write(chunk: string): any },
 *   platform?: string,
 *   runBatch?: (args: string[], cwd: string) => Promise<{ code: number | null, signal: string | null, error: Error | null }>,
 * }} [opts]
 * @returns {Promise<number>}
 */
export async function runTierCli(argv = process.argv.slice(2), opts = {}) {
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;
  const rootDir = opts.rootDir ?? REPO_ROOT;
  const platform = opts.platform ?? process.platform;
  const runBatch = opts.runBatch ?? runNodeTestBatch;

  const parsed = parseTierRunnerArgs(argv);
  if (parsed.error) {
    stderr.write(`${parsed.error}\n${HELP}\n`);
    return 2;
  }
  if (parsed.help) {
    stdout.write(`${HELP}\n`);
    return 0;
  }

  const tier = /** @type {'unit' | 'integration' | 'scripts' | 'runtime' | 'all'} */ (parsed.tier);
  const { files, skipped, classification } = getTierFiles(rootDir, tier);

  if (parsed.list) {
    if (parsed.json) {
      stdout.write(
        `${JSON.stringify(
          {
            tier,
            count: files.length,
            skippedCount: skipped.length,
            counts: {
              unit: classification.byTier.unit.length,
              integration: classification.byTier.integration.length,
              scripts: classification.byTier.scripts.length,
              total: classification.files.length,
            },
            files,
          },
          null,
          2
        )}\n`
      );
    } else {
      for (const file of files) stdout.write(`${file}\n`);
    }
    return 0;
  }

  if (files.length === 0) {
    stderr.write(`No test files matched tier "${tier}".\n`);
    return 1;
  }

  if (tier === 'runtime') {
    stdout.write(
      `[test-tier] runtime: running ${files.length} files (unit=${classification.byTier.unit.length}, integration=${classification.byTier.integration.length}; skipped ${skipped.length} scripts-only tooling files)\n`
    );
  }

  const batches = platform === 'win32' ? batchFileArgs(files) : [files];
  for (const batch of batches) {
    const args = ['--test', ...parsed.extraArgs, ...batch];
    const res = await runBatch(args, rootDir);
    if (res.error) {
      stderr.write(`[test-tier] failed to spawn node --test: ${res.error.message}\n`);
      return 1;
    }
    if (res.signal) {
      stderr.write(`[test-tier] node --test terminated by signal ${res.signal}\n`);
      return 1;
    }
    if (res.code !== 0) {
      return res.code ?? 1;
    }
  }
  return 0;
}

if (
  process.argv[1] &&
  fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename)
) {
  process.exitCode = await runTierCli();
}

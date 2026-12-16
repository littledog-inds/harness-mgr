#!/usr/bin/env node
// Hostile paths and locales CI leg (#652). Runs the hm runtime tests (unit + integration tiers,
// skipping scripts-only tooling tests #1137), the CLI matrix, and the live MCP E2E
// with a HOME that has spaces, Unicode and shell metacharacters, LANG=tr_TR.UTF-8,
// TZ=Pacific/Chatham, and (with --long-path) APPDATA and LOCALAPPDATA past the Windows MAX_PATH limit.
// Zero runtime dependencies; Node >=20 ESM; shell: false.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHostileHome, hostileChildEnv, hostileRootParent, WINDOWS_MAX_PATH } from './lib/hostile-env.mjs';
import { appendTestConcurrencyArg } from './lib/test-concurrency.mjs';
import { batchFileArgs, getTierFiles } from './lib/test-tiers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUITE_TIMEOUT_MS = 20 * 60 * 1000;
// Windows CI shards the unit suite to stay within this limit and the 45m job cap.
const UNIT_SUITE_TIMEOUT_MS = 35 * 60 * 1000;
// Loaded Windows CI runners running hostile paths + Defender can occasionally spike past the 20s default
// CLI matrix per-subprocess cap; give the matrix suite 45s per-case headroom on Windows (#1062).
export const WINDOWS_MATRIX_TIMEOUT_MS = 45_000;

// `hostileTmp: false` keeps the default temp directory. The runtime tests build their own fixtures in
// it and some assert 7-bit ASCII output, which no path with non-ASCII characters can satisfy. The
// matrix and the MCP E2E sandbox themselves under the temp directory, so they run in the hostile one.
// Runs `unit` + `integration` runtime test files directly with `node --test`, skipping `scripts`-only tooling tests (#1137).
const RUNTIME_TEST_FILES = Object.freeze(getTierFiles(REPO_ROOT, 'runtime').files);
export const SUITES = Object.freeze({
  unit: Object.freeze({ args: Object.freeze(['--test', ...RUNTIME_TEST_FILES]), hostileTmp: false, timeoutMs: UNIT_SUITE_TIMEOUT_MS }),
  matrix: Object.freeze({ args: Object.freeze(['scripts/cli-matrix.mjs']), hostileTmp: true, timeoutMs: SUITE_TIMEOUT_MS }),
  mcp: Object.freeze({ args: Object.freeze(['scripts/e2e-mcp-smoke.mjs']), hostileTmp: true, timeoutMs: SUITE_TIMEOUT_MS }),
});

const HELP = [
  'Usage: node scripts/hostile-env-run.mjs [[--suite unit|matrix|mcp|all] [--unit-shard=I/N] | --shard=1/2|2/2] [--long-path]',
  '',
  '  --suite <name>  Suite to run (default: all)',
  '  --unit-shard=I/N  Run unit shard I of N (Node.js 20.5.0+). With all suites, only shard 1 runs matrix and mcp.',
  '  --shard=1/2|2/2  Split unit tests and run the CLI matrix (1/2) or MCP E2E (2/2). Needs Node 20.5+',
  '  --long-path     Put APPDATA and LOCALAPPDATA past the Windows MAX_PATH limit (Windows only)',
  '  -h, --help      Show this help',
].join('\n');

/**
 * Resolve child arguments for a hostile suite on `platform`.
 *
 * @param {keyof typeof SUITES} name
 * @param {NodeJS.Platform} [platform]
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [unitShard]
 * @param {readonly string[]} [unitFiles]
 * @returns {string[]}
 */
export function buildSuiteArgs(name, platform = process.platform, env = process.env, unitShard = '', unitFiles = RUNTIME_TEST_FILES) {
  const suite = SUITES[name];
  if (!suite) return [];
  if (name === 'matrix' && platform === 'win32') {
    return [...suite.args, '--timeout-ms', String(WINDOWS_MATRIX_TIMEOUT_MS)];
  }
  if (name === 'unit') {
    const args = appendTestConcurrencyArg(['--test'], env);
    if (unitShard) args.push(`--test-shard=${unitShard}`);
    return [...args, ...unitFiles];
  }
  return [...suite.args];
}

/**
 * @param {string[]} argv
 * @param {string} [nodeVersion]
 * @returns {{ suites: string[], longPath: boolean, unitShard: string, shard: string, help: boolean, error?: string }}
 */
export function parseArgs(argv, nodeVersion = process.versions.node) {
  const opts = { suites: Object.keys(SUITES), longPath: false, unitShard: '', shard: '', help: false };
  let suiteSelected = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--long-path') opts.longPath = true;
    else if (arg.startsWith('--unit-shard=')) {
      const value = arg.slice('--unit-shard='.length);
      const match = /^([1-9][0-9]{0,3})\/([1-9][0-9]{0,3})$/.exec(value);
      if (opts.unitShard || !match || Number(match[1]) > Number(match[2])) {
        return { ...opts, error: `Invalid unit shard "${value}". Expected I/N with 1 <= I <= N <= 9999.` };
      }
      opts.unitShard = value;
    } else if (arg.startsWith('--shard=')) {
      if (opts.shard || suiteSelected) return { ...opts, error: 'Use --shard once and without --suite.' };
      opts.shard = arg.slice('--shard='.length);
      if (opts.shard === '1/2') opts.suites = ['unit', 'matrix'];
      else if (opts.shard === '2/2') opts.suites = ['unit', 'mcp'];
      else return { ...opts, error: 'Expected --shard=1/2 or --shard=2/2.' };
    } else if (arg === '--suite' || arg.startsWith('--suite=')) {
      if (opts.shard) return { ...opts, error: 'Use --shard without --suite.' };
      suiteSelected = true;
      const value = arg === '--suite' ? argv[++i] : arg.slice('--suite='.length);
      if (value === 'all') opts.suites = Object.keys(SUITES);
      else if (value && Object.hasOwn(SUITES, value)) opts.suites = [value];
      else return { ...opts, error: `Unknown suite "${value ?? ''}". Expected unit, matrix, mcp, or all.` };
    } else return { ...opts, error: `Unknown argument "${arg}".` };
  }
  if (opts.unitShard && !opts.help) {
    if (opts.shard) return { ...opts, error: 'Use --shard without --unit-shard.' };
    if (!opts.suites.includes('unit')) return { ...opts, error: '--unit-shard requires the unit suite.' };
    const [major, minor] = nodeVersion.split('.').map(Number);
    if (major < 20 || (major === 20 && minor < 5)) {
      return { ...opts, error: '--unit-shard needs Node.js 20.5.0 or later.' };
    }
    if (!opts.unitShard.startsWith('1/')) opts.suites = ['unit'];
  }
  if (opts.shard) {
    const [major, minor] = nodeVersion.split('.').map(Number);
    if (major < 20 || (major === 20 && minor < 5)) {
      return { ...opts, error: '--shard needs Node 20.5 or later. Omit --shard to run all suites.' };
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    process.stderr.write(`${opts.error}\n${HELP}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (opts.unitShard && !process.allowedNodeEnvironmentFlags.has('--test-shard')) {
    process.stderr.write('--unit-shard requires a Node.js runtime with --test-shard support.\n');
    return 2;
  }
  if (opts.longPath && process.platform !== 'win32') {
    process.stderr.write('--long-path applies to Windows only.\n');
    return 2;
  }

  // Canonical path: several checks compare real paths.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(hostileRootParent(), '.hm-hostile-')));
  let status = 0;
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null;
  /** @type {NodeJS.Signals | null} */
  let interrupted = null;
  // Ctrl-C or SIGTERM: pass the signal to the running suite, start no other suite, and still remove the root.
  const onSignal = (/** @type {NodeJS.Signals} */ signal) => {
    interrupted = signal;
    child?.kill(signal);
  };
  process.on('SIGINT', onSignal).on('SIGTERM', onSignal);
  try {
    for (const name of opts.suites) {
      if (interrupted) break;
      const suite = SUITES[name];
      const { home, base, env } = createHostileHome(path.join(root, name), { longPath: opts.longPath, hostileTmp: suite.hostileTmp });
      if (opts.longPath && base.length <= WINDOWS_MAX_PATH) {
        process.stderr.write(`Long-path base is only ${base.length} characters.\n`);
        status = 1;
        break;
      }
      process.stdout.write(`\n== hostile suite: ${name} (home ${home.length} characters, base ${base.length}, LANG=${env.LANG}, TZ=${env.TZ}) ==\n`);
      const shard = opts.shard || opts.unitShard;
      const argBatches =
        name === 'unit' && process.platform === 'win32'
          ? batchFileArgs(RUNTIME_TEST_FILES).map((files) => buildSuiteArgs(name, process.platform, process.env, shard, files))
          : [buildSuiteArgs(name, process.platform, process.env, shard)];
      const deadline = Date.now() + (suite.timeoutMs ?? SUITE_TIMEOUT_MS);
      for (const suiteArgs of argBatches) {
        if (interrupted) break;
        const remainingMs = Math.max(1, deadline - Date.now());
        const proc = spawn(process.execPath, suiteArgs, { cwd: REPO_ROOT, env: hostileChildEnv(process.env, env), stdio: 'inherit', shell: false });
        child = proc;
        const timer = setTimeout(() => proc.kill('SIGKILL'), remainingMs);
        const res = await new Promise((resolve) => {
          proc.once('error', (error) => resolve({ error, code: null, signal: null }));
          proc.once('close', (code, signal) => resolve({ error: null, code, signal }));
        });
        clearTimeout(timer);
        child = null;
        if (res.error || res.code !== 0 || interrupted) {
          const why = res.error?.message ?? (res.signal ? `signal ${res.signal}` : interrupted ? `interrupted by ${interrupted}` : `exit ${res.code}`);
          process.stderr.write(`hostile suite "${name}" failed (${why}).\n`);
          status = 1;
          break;
        }
      }
      if (status !== 0) break;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    process.off('SIGINT', onSignal).off('SIGTERM', onSignal);
  }
  return status;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}

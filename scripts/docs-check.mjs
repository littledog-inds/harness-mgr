#!/usr/bin/env node
// Unified documentation freshness and parity gate (#1188):
// Runs api:check, trust:check, man:check, screenshot freshness, config-surface parity,
// narrative-doc freshness, CLI/man/doctor-fixer parity, and all doc contract test suites.
// Zero runtime npm dependencies; shell: false everywhere.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkConfigSurfaceParity } from './check-release.mjs';
import { checkNarrativeDocFreshness } from './lib/narrative-freshness.mjs';
import { runAllDocsParityChecks } from './lib/docs-parity.mjs';
import { appendTestConcurrencyArg } from './lib/test-concurrency.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

/**
 * Generated artifact and screenshot verification commands executed by `npm run docs:check`.
 *
 * @type {ReadonlyArray<{ name: string, script: string, args: readonly string[] }>}
 */
export const DOCS_CHECK_SCRIPT_STEPS = Object.freeze([
  Object.freeze({ name: 'api:types', script: 'scripts/generate-api-types.mjs', args: Object.freeze(['--check']) }),
  Object.freeze({ name: 'api:docs', script: 'scripts/generate-api-docs.mjs', args: Object.freeze(['--check']) }),
  Object.freeze({ name: 'contracts:check', script: 'scripts/check-contracts.mjs', args: Object.freeze([]) }),
  Object.freeze({ name: 'trust:check', script: 'scripts/generate-trust-index.mjs', args: Object.freeze(['--check']) }),
  Object.freeze({ name: 'man:check', script: 'scripts/generate-man.mjs', args: Object.freeze(['--check']) }),
  Object.freeze({ name: 'screenshots', script: 'scripts/capture-screenshot.mjs', args: Object.freeze(['--check']) }),
]);

/**
 * Complete list of doc contract test suites executed by `npm run docs:check`.
 * Ensures `docs_only` PRs never skip env-var, freshness, keybinding, or parity contracts.
 *
 * @type {readonly string[]}
 */
export const DOCS_CONTRACT_TEST_FILES = Object.freeze([
  'test/unit/docs-structure.test.js',
  'test/unit/docs-commands-validation.test.js',
  'test/unit/ci-docs-sync.test.js',
  'test/ecosystem/mcp-docs-sync.test.js',
  'test/unit/docs-env-vars.test.js',
  'test/unit/docs-freshness.test.js',
  'test/tui/docs-tui-keybindings.test.js',
  'test/unit/docs-parity.test.js',
]);

function formatHelp() {
  return [
    'Usage:',
    '  node scripts/docs-check.mjs [--help]',
    '',
    'Runs all documentation freshness, parity, and contract checks:',
    '  - api:check (types + docs/api.md + JSDoc links + frozen contract baselines)',
    '  - trust:check (docs/trust-index.md)',
    '  - man:check (man/hm.1)',
    '  - scripts/capture-screenshot.mjs --check',
    '  - checkConfigSurfaceParity and checkNarrativeDocFreshness',
    '  - CLI flag, man env/exit-code, and Doctor fixer-tier parity',
    '  - All doc contract test suites (including docs_only PR coverage)',
  ].join('\n');
}

/**
 * Run all unified documentation checks against `repoRoot`.
 *
 * @param {{
 *   repoRoot?: string,
 *   env?: Record<string, string | undefined>,
 *   skipTests?: boolean,
 *   runner?: (cmd: string, args: string[], opts: { cwd: string, env: Record<string, string | undefined> }) => { status: number | null, stdout?: string, stderr?: string, error?: Error },
 * }} [options]
 */
export function runDocsCheck(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const env = options.env ?? process.env;
  const runner =
    options.runner ??
    ((cmd, args, opts) =>
      spawnSync(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 15 * 60_000,
      }));

  /** @type {Array<{ name: string, ok: boolean, detail: string, output?: string, errors?: string[] }>} */
  const steps = [];

  // 1. Subprocess checks: api:check, trust:check, man:check, screenshots
  for (const step of DOCS_CHECK_SCRIPT_STEPS) {
    const scriptPath = path.join(repoRoot, step.script);
    const res = runner(process.execPath, [scriptPath, ...step.args], { cwd: repoRoot, env });
    const status = res.error ? 1 : (res.status ?? 1);
    const ok = status === 0;
    const combined = [res.stdout || '', res.stderr || '', res.error ? res.error.message : ''].filter(Boolean).join('\n').trim();
    steps.push({
      name: step.name,
      ok,
      detail: ok ? 'OK' : `FAIL (exit ${status})`,
      output: combined,
      errors: ok ? [] : [combined || `${step.name} failed with exit ${status}`],
    });
  }

  // 2. Config surface parity (src/config.js <-> TUI Preferences <-> hm config <-> docs/configuration.md)
  const cfgRes = checkConfigSurfaceParity(repoRoot);
  steps.push({
    name: 'config-parity',
    ok: cfgRes.ok,
    detail: `${cfgRes.ok ? 'OK' : 'FAIL'} (${cfgRes.count} key(s))`,
    errors: cfgRes.errors,
  });

  // 3. Narrative doc freshness (stale previous versions, version pins, dynamic counts, workflows/commands)
  const narrativeRes = checkNarrativeDocFreshness(repoRoot);
  steps.push({
    name: 'narrative-docs',
    ok: narrativeRes.ok,
    detail: `${narrativeRes.ok ? 'OK' : 'FAIL'} (${narrativeRes.checkedFiles} file(s), ${narrativeRes.countChecks} count check(s))`,
    errors: narrativeRes.errors,
  });

  // 4. Bidirectional CLI flag, man env/exit-code, and Doctor fixer-tier parity
  const parityRes = runAllDocsParityChecks({ repoRoot });
  steps.push({
    name: 'docs-parity',
    ok: parityRes.ok,
    detail:
      `${parityRes.ok ? 'OK' : 'FAIL'} (` +
      `${parityRes.cliFlags.globalCount} global + ${parityRes.cliFlags.subcommandFlagCount} command flags, ` +
      `${parityRes.man.envCount} man env vars, ${parityRes.man.exitCodeCount} exit codes, ` +
      `${parityRes.doctorFixTiers.tier1Count} Tier 1 + ${parityRes.doctorFixTiers.tier2Count} Tier 2 fix kinds)`,
    errors: parityRes.errors,
  });

  // 5. All doc contract test suites
  if (!options.skipTests) {
    const testArgs = appendTestConcurrencyArg(['--test', ...DOCS_CONTRACT_TEST_FILES]);
    const testRes = runner(process.execPath, testArgs, { cwd: repoRoot, env });
    const status = testRes.error ? 1 : (testRes.status ?? 1);
    const ok = status === 0;
    const combined = [testRes.stdout || '', testRes.stderr || '', testRes.error ? testRes.error.message : '']
      .filter(Boolean)
      .join('\n')
      .trim();
    steps.push({
      name: 'doc-tests',
      ok,
      detail: `${ok ? 'OK' : `FAIL (exit ${status})`} (${DOCS_CONTRACT_TEST_FILES.length} suite(s))`,
      output: combined,
      errors: ok ? [] : [combined || `doc-tests failed with exit ${status}`],
    });
  }

  const failed = steps.filter((s) => !s.ok);
  return {
    ok: failed.length === 0,
    steps,
    failedCount: failed.length,
  };
}

/**
 * CLI entrypoint for `scripts/docs-check.mjs`.
 *
 * @param {string[]} [argv]
 * @param {Parameters<typeof runDocsCheck>[0]} [options]
 */
export function runDocsCheckCli(argv = process.argv.slice(2), options = {}) {
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      return { exitCode: 0, stdout: `${formatHelp()}\n`, stderr: '' };
    }
    return {
      exitCode: 2,
      stdout: '',
      stderr: `Unknown option "${arg}". Run: node scripts/docs-check.mjs --help\n`,
    };
  }

  const run = runDocsCheck(options);
  const outLines = [];
  const errLines = [];

  for (const step of run.steps) {
    outLines.push(`[docs:check] ${step.name}: ${step.detail}`);
    if (!step.ok) {
      errLines.push(`\n[docs:check] ${step.name} FAILED:`);
      for (const err of step.errors || []) {
        errLines.push(`  - ${err}`);
      }
    }
  }

  if (!run.ok) {
    errLines.push(`\n[docs:check] FAIL (${run.failedCount}/${run.steps.length} check(s) failed)`);
    return { exitCode: 1, stdout: `${outLines.join('\n')}\n`, stderr: `${errLines.join('\n')}\n` };
  }

  outLines.push(`[docs:check] PASS (${run.steps.length} check(s))`);
  return { exitCode: 0, stdout: `${outLines.join('\n')}\n`, stderr: '' };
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
  const res = runDocsCheckCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}

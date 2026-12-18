#!/usr/bin/env node
// Unified deterministic documentation generator (#1188):
// Regenerates types/api.d.ts (+ sibling .d.ts), docs/api.md, docs/trust-index.md, and man/hm.1.
// Zero runtime npm dependencies; shell: false everywhere.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

/**
 * Ordered list of deterministic doc generators run by `npm run docs:generate`.
 *
 * @type {ReadonlyArray<{ name: string, script: string, args: readonly string[] }>}
 */
export const DOCS_GENERATE_STEPS = Object.freeze([
  Object.freeze({ name: 'api:types', script: 'scripts/generate-api-types.mjs', args: Object.freeze([]) }),
  Object.freeze({ name: 'api:docs', script: 'scripts/generate-api-docs.mjs', args: Object.freeze([]) }),
  Object.freeze({ name: 'trust:generate', script: 'scripts/generate-trust-index.mjs', args: Object.freeze([]) }),
  Object.freeze({ name: 'man:generate', script: 'scripts/generate-man.mjs', args: Object.freeze([]) }),
]);

function formatHelp() {
  return [
    'Usage:',
    '  node scripts/docs-generate.mjs [--help]',
    '',
    'Deterministically regenerates generated documentation artifacts:',
    '  - types/api.d.ts (and sibling declaration files)',
    '  - docs/api.md',
    '  - docs/trust-index.md',
    '  - man/hm.1',
  ].join('\n');
}

/**
 * Run all doc generation steps in order.
 *
 * @param {{
 *   repoRoot?: string,
 *   env?: Record<string, string | undefined>,
 *   runner?: (cmd: string, args: string[], opts: { cwd: string, env: Record<string, string | undefined> }) => { status: number | null, stdout?: string, stderr?: string, error?: Error },
 * }} [options]
 */
export function runDocsGenerate(options = {}) {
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
        timeout: 180_000,
      }));

  /** @type {Array<{ name: string, ok: boolean, status: number, stdout: string, stderr: string }>} */
  const results = [];
  for (const step of DOCS_GENERATE_STEPS) {
    const scriptPath = path.join(repoRoot, step.script);
    const res = runner(process.execPath, [scriptPath, ...step.args], { cwd: repoRoot, env });
    const status = res.error ? 1 : (res.status ?? 1);
    const stdout = String(res.stdout || '');
    const stderr = String(res.stderr || '') + (res.error ? `${res.error.message}\n` : '');
    const ok = status === 0;
    results.push({ name: step.name, ok, status, stdout, stderr });
    if (!ok) {
      return { ok: false, results };
    }
  }

  return { ok: true, results };
}

/**
 * CLI entrypoint for `scripts/docs-generate.mjs`.
 *
 * @param {string[]} [argv]
 * @param {{ repoRoot?: string, env?: Record<string, string | undefined>, runner?: Parameters<typeof runDocsGenerate>[0]['runner'] }} [options]
 */
export function runDocsGenerateCli(argv = process.argv.slice(2), options = {}) {
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      return { exitCode: 0, stdout: `${formatHelp()}\n`, stderr: '' };
    }
    return {
      exitCode: 2,
      stdout: '',
      stderr: `Unknown option "${arg}". Run: node scripts/docs-generate.mjs --help\n`,
    };
  }

  const run = runDocsGenerate(options);
  let stdout = '';
  let stderr = '';
  for (const r of run.results) {
    if (r.stdout) stdout += r.stdout;
    if (r.stderr) stderr += r.stderr;
    if (r.ok) {
      stdout += `[docs:generate] ${r.name}: OK\n`;
    } else {
      stderr += `[docs:generate] ${r.name}: FAIL (exit ${r.status})\n`;
    }
  }
  if (run.ok) {
    stdout += `[docs:generate] PASS (${run.results.length} artifact generator(s))\n`;
    return { exitCode: 0, stdout, stderr };
  }
  return { exitCode: 1, stdout, stderr };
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
  const res = runDocsGenerateCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}

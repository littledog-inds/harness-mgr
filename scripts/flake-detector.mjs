#!/usr/bin/env node
// Nightly flake detector (#658): run the whole test suite N times and name the tests that fail
// in some runs but not all. Exit 1 on any failure. Zero runtime npm dependencies, shell: false.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../src/fs-safe.js';
import { classifyRuns, formatFlakeReport, parseFlakeArgs, parseTapFailures } from './lib/flake-core.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'Usage: node scripts/flake-detector.mjs [--runs <2..20>] [--out <report.md>]\n';

function runSuiteOnce() {
  const res = spawnSync(process.execPath, ['--test', '--test-reporter=tap'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    shell: false,
    windowsHide: true,
  });
  const status = res.error || res.signal ? 1 : res.status;
  return { status, failures: parseTapFailures(res.stdout) };
}

function main(argv) {
  let opts;
  try {
    opts = parseFlakeArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const runs = [];
  for (let i = 1; i <= opts.runs; i++) {
    const run = runSuiteOnce();
    runs.push(run);
    process.stderr.write(`[flake] run ${i}/${opts.runs}: exit ${run.status}, ${run.failures.length} failing test(s)\n`);
  }
  const result = classifyRuns(runs);
  const report = formatFlakeReport(result, opts.runs);
  process.stdout.write(`${report}\n`);
  if (opts.out) writeFileAtomic(path.resolve(opts.out), `${report}\n`, { mode: 0o600, tmpPrefix: '.hm-flake' });
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) fs.appendFileSync(summary, `${report}\n`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}

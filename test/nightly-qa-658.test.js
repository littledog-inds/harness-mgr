import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  classifyRuns,
  formatFlakeReport,
  parseFlakeArgs,
  parseTapFailures,
} from '../scripts/lib/flake-core.mjs';
import { DEFAULT_MODULE_FLOORS } from '../scripts/check-coverage.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => fs.readFileSync(path.join(REPO_ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');
const flat = (s) => s.replace(/\s+/g, ' ');
const nightly = read('.github', 'workflows', 'nightly-qa.yml');
const pkg = JSON.parse(read('package.json'));

function job(id) {
  const start = nightly.indexOf(`\n  ${id}:\n`);
  assert.notEqual(start, -1, `nightly-qa.yml must define job ${id}`);
  const rest = nightly.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z0-9-]+:\n/);
  return flat(next === -1 ? rest : rest.slice(0, next + 1));
}

test('#658: nightly workflow runs on a schedule and manual dispatch with read-only permissions', () => {
  const head = flat(nightly.slice(0, nightly.indexOf('\njobs:')));
  assert.match(head, /schedule: - cron: '[^']+'/);
  assert.ok(head.includes('workflow_dispatch:'));
  assert.ok(head.includes('permissions: contents: read'));
  assert.doesNotMatch(nightly, /pull_request|: write|secrets\.|continue-on-error/);
});

test('#658: every nightly job drops checkout credentials and pins actions to a SHA', () => {
  const hostile = read('.github', 'workflows', 'hostile-env.yml');
  const uses = [...(nightly + hostile).matchAll(/uses: (\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length >= 9);
  for (const ref of uses) {
    if (ref === './.github/workflows/hostile-env.yml') continue; // Same commit as the caller.
    assert.match(ref, /@[0-9a-f]{40}$/, `${ref} must be pinned`);
  }
  assert.match(flat(hostile), /actions\/checkout@\S+ # v\S+ with: persist-credentials: false/);
  for (const id of ['qa-scripts', 'upgrade-rollback', 'windows-coverage', 'flake-detector', 'node-compat', 'node-compat-windows', 'full-e2e']) {
    assert.match(job(id), /actions\/checkout@\S+ # v\S+ with: persist-credentials: false/, id);
  }
  assert.doesNotMatch(nightly, /\$\{\{\s*(?:github\.(?:event|head_ref)|inputs)/, 'no untrusted expression interpolation');
});

test('#658: orphaned QA scripts run nightly on all 3 OSes and fail the job on error', () => {
  const block = job('qa-scripts');
  assert.ok(block.includes('os: [ubuntu-latest, macos-latest, windows-latest]'));
  for (const cmd of ['npm run ux:gallery', 'npm run qa:fleet', 'npm run test:soak:remote']) {
    assert.ok(block.includes(`run: ${cmd} `), `qa-scripts must run ${cmd}`);
    const script = cmd.split(' ').pop();
    assert.ok(pkg.scripts[script], `package.json must define ${script}`);
  }
  assert.doesNotMatch(block, /\|\| true|continue-on-error/);
  assert.ok(block.includes('actions/upload-artifact@'));
  // The fleet script refuses an --out outside the user profile on Windows; RUNNER_TEMP is on another drive.
  assert.ok(block.includes('QA_DIR='), 'qa-scripts must pick an output dir under the home directory');
  assert.doesNotMatch(block, /--out "\$\{RUNNER_TEMP\}\/qa/);
});

test('#726: nightly upgrade and rollback uses the npm release on all three runners', () => {
  const block = job('upgrade-rollback');
  assert.ok(block.includes('os: [ubuntu-latest, macos-latest, windows-latest]'));
  assert.ok(block.includes('node scripts/fetch-published-tarball.mjs --dest "$MATRIX_DEST"'));
  const prefix = '${{ runner.temp }}/hm-matrix-prev';
  assert.ok(block.includes(`MATRIX_DEST: ${prefix}/node_modules/harness-mgr`));
  assert.ok(block.includes(`HM_UPGRADE_MATRIX_PREV_BIN: ${prefix}/node_modules/harness-mgr/bin/hm.js`));
  assert.ok(block.includes('run: node --test test/upgrade-rollback-matrix-655.test.js'));
});

test('#658: Windows coverage runs the full thresholds and module floors nightly', () => {
  const block = job('windows-coverage');
  assert.ok(block.includes('runs-on: windows-latest'));
  assert.ok(block.includes("node-version: '26'"));
  assert.ok(block.includes('run: npm run test:coverage -- --cobertura'));
  assert.ok(block.includes('name: cobertura-coverage-windows'));
  assert.doesNotMatch(block, /--no-fail|--test-shard|matrix:/);
  const floors = Object.keys(DEFAULT_MODULE_FLOORS);
  assert.ok(floors.length >= 10, 'core safety modules keep per-module floors');
  for (const file of floors) assert.ok(fs.existsSync(path.join(REPO_ROOT, file)), `${file} exists`);
});

test('#658: flake detector job repeats the suite 5 times', () => {
  const block = job('flake-detector');
  assert.ok(block.includes('run: npm run test:flake -- --runs 5 '));
  assert.equal(pkg.scripts['test:flake'], 'node ./scripts/flake-detector.mjs');
});

test('#777, #1312: nightly splits Windows compatibility from coverage and keeps 3-OS full-e2e', () => {
  const compat = job('node-compat');
  assert.ok(compat.includes('os: [ubuntu-latest, macos-latest]'));
  assert.ok(compat.includes('run: npm run test:coverage'));
  const windows = job('node-compat-windows');
  assert.ok(windows.includes('runs-on: windows-latest'));
  assert.ok(windows.includes('shard: [1, 2, 3, 4]'));
  assert.ok(windows.includes('run: node --test --test-shard=${{ matrix.shard }}/4 --test-concurrency=2'));
  for (const block of [compat, windows]) {
    assert.ok(block.includes("node-version: ['22', '24']"));
    assert.ok(block.includes('run: npm run lint'));
  }

  const e2e = job('full-e2e');
  assert.ok(e2e.includes('os: [ubuntu-latest, macos-latest, windows-latest]'));
  assert.ok(e2e.includes("node-version: '26'"));
  for (const cmd of [
    'npm run test:cli:matrix',
    'npm run test:e2e:mcp',
    'npm run test:e2e:lifecycle',
    'npm run test:smoke:remote',
    'npm run test:fuzz:remote',
    'npm run test:e2e:live -- --sandbox --live-mutate',
  ]) {
    assert.ok(e2e.includes(cmd), `nightly full-e2e must run ${cmd}`);
  }
});

test('#658: package.json keeps zero runtime dependencies', () => {
  assert.deepEqual(pkg.dependencies ?? {}, {});
});

test('#658: parseTapFailures finds nested failures, skips TODO/SKIP, and dedupes', () => {
  const tap = [
    'TAP version 13',
    'ok 1 - passes',
    'not ok 2 - top level fails',
    '    not ok 1 - nested fails',
    '    not ok 2 - skipped one # SKIP no reason',
    'not ok 3 - todo one # TODO later',
    'not ok 4 - top level fails',
    'not ok 5',
    'not ok 6 - fails # with a note',
    '',
  ].join('\r\n');
  assert.deepEqual(parseTapFailures(tap), ['top level fails', 'nested fails', '(unnamed test)', 'fails']);

  // Same test name in two files stays two tests, and host paths never reach the report.
  const scoped = [
    '# Subtest: /home/someone/repo/test/a.test.js',
    '    not ok 1 - rejects bad input',
    'not ok 1 - /home/someone/repo/test/a.test.js',
    '# Subtest: C:\\work\\repo\\test\\b.test.js',
    '    not ok 1 - rejects bad input',
    'not ok 2 - C:\\work\\repo\\test\\b.test.js',
  ].join('\n');
  assert.deepEqual(parseTapFailures(scoped), [
    'a.test.js > rejects bad input',
    '/home/someone/repo/test/a.test.js',
    'b.test.js > rejects bad input',
    'C:\\work\\repo\\test\\b.test.js',
  ]);
  assert.deepEqual(parseTapFailures(''), []);
  assert.deepEqual(parseTapFailures(undefined), []);
});

test('#658: classifyRuns separates flaky from consistent failures and counts crashed runs', () => {
  const runs = [
    { status: 1, failures: ['flaky b', 'flaky a'] },
    { status: 0, failures: [] },
    { status: 0, failures: [] },
  ];
  const r = classifyRuns(runs);
  assert.deepEqual(r.flaky, [
    { name: 'flaky a', failed: 1, runs: 3 },
    { name: 'flaky b', failed: 1, runs: 3 },
  ]);
  assert.deepEqual(r.consistent, []);
  assert.equal(r.ok, false);

  const all = classifyRuns([{ status: 1, failures: ['x'] }, { status: 1, failures: ['x'] }]);
  assert.deepEqual(all.consistent, [{ name: 'x', failed: 2, runs: 2 }]);
  assert.deepEqual(all.flaky, []);

  const crash = classifyRuns([{ status: 0, failures: [] }, { status: 1, failures: [] }]);
  assert.equal(crash.unexplainedRuns, 1);
  assert.equal(crash.ok, false);

  assert.equal(classifyRuns([{ status: 0, failures: [] }, { status: 0, failures: [] }]).ok, true);
});

test('#658: formatFlakeReport names flaky tests with their failure counts', () => {
  const clean = formatFlakeReport(classifyRuns([{ status: 0, failures: [] }, { status: 0, failures: [] }]), 2);
  assert.match(clean, /No failures across 2 runs/);
  const dirty = formatFlakeReport(
    classifyRuns([{ status: 1, failures: ['a', 'b'] }, { status: 1, failures: ['b'] }, { status: 1, failures: [] }]),
    3
  );
  assert.match(dirty, /Flaky[\s\S]*- a \(1\/3\)/);
  assert.match(dirty, /- b \(2\/3\)/);
  assert.match(dirty, /1 run\(s\) exited non-zero with no parsed failure/);
});

test('#658: parseFlakeArgs validates --runs and --out', () => {
  assert.deepEqual(parseFlakeArgs([]), { runs: 5, out: null, help: false });
  assert.deepEqual(parseFlakeArgs(['--runs', '3', '--out', 'r.md']), { runs: 3, out: 'r.md', help: false });
  assert.equal(parseFlakeArgs(['-h']).help, true);
  for (const bad of [['--runs'], ['--runs', '1'], ['--runs', '21'], ['--runs', 'x'], ['--runs', '2.5'], ['--out'], ['--out', '--runs'], ['--nope']]) {
    assert.throws(() => parseFlakeArgs(bad), Error, bad.join(' '));
  }
});

test('#658: flake-detector CLI prints usage for --help and exits 2 for bad flags', () => {
  const script = path.join(REPO_ROOT, 'scripts', 'flake-detector.mjs');
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', shell: false });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node scripts\/flake-detector\.mjs/);
  const bad = spawnSync(process.execPath, [script, '--runs', '1'], { encoding: 'utf8', shell: false });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--runs must be an integer 2\.\.20/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_GAP_THRESHOLDS,
  DEFAULT_MODULE_FLOORS,
  DEFAULT_THRESHOLDS,
  checkModuleFloors,
  collectCoverageGaps,
  formatCoverageGapsTable,
  parseCliArgs,
  parseLcovReport,
  parseSpecCoverageReport,
} from '../scripts/check-coverage.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('#1140 parseCliArgs parses --gaps, --gap-lines, and --gap-branches', () => {
  const defaults = parseCliArgs([]);
  assert.equal(defaults.gaps, false);
  assert.equal(defaults.gapLines, DEFAULT_GAP_THRESHOLDS.gapLines);
  assert.equal(defaults.gapBranches, DEFAULT_GAP_THRESHOLDS.gapBranches);

  const inline = parseCliArgs(['--gaps', '--gap-lines=80', '--gap-branches=70', '--no-fail']);
  assert.equal(inline.gaps, true);
  assert.equal(inline.gapLines, 80);
  assert.equal(inline.gapBranches, 70);
  assert.equal(inline.noFail, true);

  const spaced = parseCliArgs(['--gaps', '--gap-lines', '62.5', '--gap-branches', '55']);
  assert.equal(spaced.gaps, true);
  assert.equal(spaced.gapLines, 62.5);
  assert.equal(spaced.gapBranches, 55);

  for (const bad of [
    ['--gap-lines'],
    ['--gap-lines='],
    ['--gap-lines=-1'],
    ['--gap-lines=101'],
    ['--gap-lines=abc'],
    ['--gap-branches'],
    ['--gap-branches=-0.5'],
    ['--gap-branches=100.1'],
    ['--gap-branches=NaN'],
    ['--gaps=1'],
  ]) {
    assert.throws(() => parseCliArgs(bad), Error, bad.join(' '));
  }
});

test('#1140 collectCoverageGaps filters and sorts by uncovered branches desc', () => {
  const files = [
    {
      file: 'src/healthy.js',
      linesFound: 100,
      linesHit: 90,
      linesUncovered: 10,
      linesPct: 90,
      branchesFound: 50,
      branchesHit: 40,
      branchesPct: 80,
      functionsPct: 95,
    },
    {
      file: 'src/low-lines.js',
      linesFound: 100,
      linesHit: 70,
      linesUncovered: 30,
      linesPct: 70,
      branchesFound: 10,
      branchesHit: 8,
      branchesPct: 80,
      functionsPct: 80,
    },
    {
      file: 'src/big-branch-gap.js',
      linesFound: 100,
      linesHit: 85,
      linesUncovered: 15,
      linesPct: 85,
      branchesFound: 100,
      branchesHit: 50,
      branchesPct: 50,
      functionsPct: 90,
    },
    {
      file: 'src/tie-a.js',
      linesFound: 40,
      linesHit: 36,
      linesUncovered: 4,
      linesPct: 90,
      branchesFound: 20,
      branchesHit: 10,
      branchesPct: 50,
      functionsPct: 100,
    },
    {
      file: 'src/tie-b.js',
      linesFound: 40,
      linesHit: 30,
      linesUncovered: 10,
      linesPct: 75,
      branchesFound: 20,
      branchesHit: 10,
      branchesPct: 50,
      functionsPct: 100,
    },
    {
      file: 'src/not-imported.js',
      linesFound: 12,
      linesHit: 0,
      linesUncovered: 12,
      linesPct: 0,
      branchesFound: 1,
      branchesHit: 0,
      branchesPct: 0,
      functionsPct: 0,
      missingFromReport: true,
    },
    {
      file: 'src/null-metrics.js',
      linesFound: 0,
      linesHit: 0,
      linesUncovered: 0,
      linesPct: null,
      branchesFound: 0,
      branchesHit: 0,
      branchesPct: null,
      functionsPct: null,
    },
  ];

  const gaps = collectCoverageGaps(files);
  assert.deepEqual(
    gaps.map((g) => g.file),
    ['src/big-branch-gap.js', 'src/tie-b.js', 'src/tie-a.js', 'src/low-lines.js', 'src/not-imported.js']
  );
  assert.equal(gaps[0].branchesUncovered, 50);
  assert.equal(gaps[0].belowLines, false);
  assert.equal(gaps[0].belowBranches, true);
  assert.equal(gaps[3].belowLines, true);
  assert.equal(gaps[3].belowBranches, false);
  assert.equal(gaps[4].belowLines, true);
  assert.equal(gaps[4].belowBranches, true);

  const custom = collectCoverageGaps(files, { gapLines: 95, gapBranches: 85 });
  assert.ok(custom.some((g) => g.file === 'src/healthy.js'));
  assert.equal(custom.some((g) => g.file === 'src/null-metrics.js'), false);
});

test('#1140 formatCoverageGapsTable formats empty and populated tables cleanly', () => {
  assert.equal(
    formatCoverageGapsTable([], { gapLines: 75, gapBranches: 65 }),
    'No files below 75.00% lines or 65.00% branches.'
  );

  const table = formatCoverageGapsTable([
    {
      file: 'src/foo.js',
      branchesUncovered: 12,
      branchesPct: 50,
      linesPct: 70,
      functionsPct: 80,
      linesUncovered: 15,
    },
    {
      file: 'bin/cli.js',
      branchesUncovered: 3,
      branchesPct: 62.5,
      linesPct: null,
      functionsPct: 100,
      linesUncovered: 2,
    },
  ]);

  assert.match(table, /^File\s+Uncov Br\s+Branches %\s+Lines %\s+Funcs %\s+Uncov Ln/m);
  assert.match(table, /src\/foo\.js\s+12\s+50\.00%\s+70\.00%\s+80\.00%\s+15/);
  assert.match(table, /bin\/cli\.js\s+3\s+62\.50%\s+n\/a\s+100\.00%\s+2/);
  assert.match(table, /TOTAL \(2 files\)\s+15\s+17$/m);
});

test('#1140 checkModuleFloors supports directory-prefix floors, precedence, and edge cases', () => {
  const floors = {
    'src/remote/': { lines: 75, branches: 60 },
    'src/doctor/': { lines: 65, branches: 50 },
    'src/doctor/fixers/': { lines: 80, branches: 70 },
    'src/remote/special.js': { lines: 95, branches: 90 },
  };

  // Passing case: nested files inherit longest prefix; exact override supersedes prefix without double-checking.
  const okFiles = [
    { file: 'src/remote/client.js', linesPct: 75, branchesPct: 60 },
    { file: 'src/remote/nested/deep.js', linesPct: 80, branchesPct: 65 },
    { file: 'src/remote/special.js', linesPct: 95, branchesPct: 90 },
    { file: 'src/doctor/core.js', linesPct: 65, branchesPct: 50 },
    { file: 'src/doctor/fixers/cleanup.js', linesPct: 80, branchesPct: 70 },
    // Sibling path outside src/remote/ must NOT match src/remote/
    { file: 'src/remote-other.js', linesPct: 10, branchesPct: 10 },
  ];
  const okRes = checkModuleFloors(okFiles, floors, { platform: 'linux' });
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.failures, []);
  assert.equal(okRes.checked, 5);

  // Exact floor beats prefix even when prefix alone would pass.
  const exactFail = checkModuleFloors(
    okFiles.map((f) => (f.file === 'src/remote/special.js' ? { ...f, branchesPct: 85 } : f)),
    floors,
    { platform: 'linux' }
  );
  assert.equal(exactFail.ok, false);
  assert.deepEqual(exactFail.failures, ['src/remote/special.js branches 85.00% < 90.00%']);

  // Longest prefix wins (`src/doctor/fixers/` overrides `src/doctor/`).
  const longestPrefixFail = checkModuleFloors(
    okFiles.map((f) => (f.file === 'src/doctor/fixers/cleanup.js' ? { ...f, linesPct: 78 } : f)),
    floors,
    { platform: 'linux' }
  );
  assert.equal(longestPrefixFail.ok, false);
  assert.deepEqual(longestPrefixFail.failures, [
    'src/doctor/fixers/cleanup.js lines 78.00% < 80.00% (floor src/doctor/fixers/)',
  ]);

  // Prefix matching zero files fails explicitly (and bare prefix path itself does not count as a child file).
  const emptyPrefixFail = checkModuleFloors(
    [
      { file: 'src/remote/', linesPct: 100, branchesPct: 100 },
      { file: 'src/remote-other.js', linesPct: 100, branchesPct: 100 },
    ],
    { 'src/remote/': { lines: 75, branches: 60 } },
    { platform: 'linux' }
  );
  assert.equal(emptyPrefixFail.ok, false);
  assert.deepEqual(emptyPrefixFail.failures, ['src/remote/ matched no files in coverage report']);

  // Missing-from-report file under a prefix fails.
  const unimportedFail = checkModuleFloors(
    [{ file: 'src/remote/unloaded.js', linesPct: 0, branchesPct: 0, missingFromReport: true }],
    { 'src/remote/': { lines: 75, branches: 60 } },
    { platform: 'linux' }
  );
  assert.equal(unimportedFail.ok, false);
  assert.deepEqual(unimportedFail.failures, [
    'src/remote/unloaded.js missing from coverage report (floor src/remote/)',
  ]);

  // Windows case-insensitivity and backslash normalization.
  const winRes = checkModuleFloors(
    [{ file: 'SRC\\Remote\\Client.js', linesPct: 74.5, branchesPct: 60 }],
    { 'src/remote/': { lines: 75, branches: 60 } },
    { platform: 'win32' }
  );
  assert.equal(winRes.ok, false);
  assert.deepEqual(winRes.failures, ['SRC\\Remote\\Client.js lines 74.50% < 75.00% (floor src/remote/)']);
});

test('#1140 DEFAULT_MODULE_FLOORS and DEFAULT_THRESHOLDS cover critical subsystems and exist on disk', () => {
  const requiredKeys = [
    'src/remote/',
    'src/repro/',
    'src/mux/',
    'src/sync/',
    'src/shell-profiles/',
    'src/doctor/fixers/',
    'src/ecosystem/',
    'src/mcp-server.js',
    'src/cli/backup-auto.js',
  ];
  for (const key of requiredKeys) {
    assert.ok(Object.hasOwn(DEFAULT_MODULE_FLOORS, key), `Missing floor for ${key}`);
  }
  for (const key of Object.keys(DEFAULT_MODULE_FLOORS)) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, key)), `${key} must exist on disk`);
  }
  assert.ok(DEFAULT_THRESHOLDS.minLines >= 90);
  assert.ok(DEFAULT_THRESHOLDS.minBranches >= 80);
  assert.ok(DEFAULT_THRESHOLDS.minFuncs >= 89);
});

test('#1140 exact floors retain directory minimums and stricter file limits from #656', () => {
  for (const [file, floor] of Object.entries(DEFAULT_MODULE_FLOORS)) {
    for (const prefix of ['src/remote/', 'src/sync/']) {
      if (file === prefix || !file.startsWith(prefix)) continue;
      const minimum = DEFAULT_MODULE_FLOORS[prefix];
      assert.ok(floor.lines >= minimum.lines, file);
      assert.ok(floor.branches >= minimum.branches, file);
    }
  }
  assert.deepEqual(DEFAULT_MODULE_FLOORS['src/remote/policy.js'], { lines: 85, branches: 60 });
  assert.deepEqual(DEFAULT_MODULE_FLOORS['src/sync/drift-store.js'], { lines: 80, branches: 70 });
  assert.deepEqual(DEFAULT_MODULE_FLOORS['src/mcp-server.js'], { lines: 85, branches: 80 });
});

test('#1140 parseLcovReport and parseSpecCoverageReport populate branchesUncovered for --gaps', () => {
  const specOut = [
    'ℹ start of coverage report',
    'ℹ file          | line % | branch % | funcs % | uncovered lines',
    'ℹ src/sample.js |  80.00 |    50.00 |  100.00 | 5-6',
    'ℹ end of coverage report',
  ].join('\n');
  const specReport = parseSpecCoverageReport(specOut, REPO_ROOT);
  const specEntry = specReport.files.find((f) => f.file === 'src/sample.js');
  assert.ok(specEntry);
  assert.equal(specEntry.branchesUncovered, 5);

  const lcovReport = parseLcovReport('SF:src/cli/backup-auto.js\nDA:1,1\nBRF:10\nBRH:4\nend_of_record\n', REPO_ROOT);
  const lcovEntry = lcovReport.files.find((f) => f.file === 'src/cli/backup-auto.js');
  assert.ok(lcovEntry);
  assert.equal(lcovEntry.branchesUncovered, 6);
});

test('#1140 check-coverage CLI --help documents --gaps options', () => {
  const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'check-coverage.mjs'), '--help'], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--gaps/);
  assert.match(res.stdout, /--gap-lines=/);
  assert.match(res.stdout, /--gap-branches=/);
});

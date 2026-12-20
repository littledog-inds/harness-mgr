import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkModuleFloors, DEFAULT_MODULE_FLOORS, parseLcovReport } from '../scripts/check-coverage.mjs';
import { rmTemp } from './helpers/rm-temp.js';

const mutators = ['backup', 'auto-backup', 'updater', 'self-update', 'dotfiles', 'config', 'fs-safe'];

test('each mutator enforces its own line and branch floors at the exact boundary', () => {
  const files = Object.keys(DEFAULT_MODULE_FLOORS).filter(file => !file.endsWith('/')).map(file => ({ file, linesPct: 100, branchesPct: 100 }));
  files.push({ file: 'src/backup/store.js', linesFound: 1, linesHit: 1, linesPct: 100, branchesFound: 1, branchesHit: 1, branchesPct: 100 });
  for (const name of mutators) {
    const file = `src/${name}.js`;
    const entry = files.find(row => row.file === file);
    const floor = DEFAULT_MODULE_FLOORS[file];
    assert.ok(floor.lines >= 80 && floor.branches >= 75, file);
    entry.linesPct = floor.lines;
    entry.branchesPct = floor.branches;
    assert.deepEqual(checkModuleFloors(files).failures, []);
    for (const metric of ['lines', 'branches']) {
      entry[`${metric}Pct`] -= 0.01;
      const result = checkModuleFloors(files);
      assert.equal(result.ok, false);
      assert.deepEqual(result.failures, [
        `${file} ${metric} ${entry[`${metric}Pct`].toFixed(2)}% < ${floor[metric].toFixed(2)}%`,
      ]);
      entry[`${metric}Pct`] = floor[metric];
    }
  }
});

test('#867: backup implementation retains the mutator floors by total hits after the split', () => {
  const dir = 'src/backup/';
  assert.deepEqual(DEFAULT_MODULE_FLOORS[dir], DEFAULT_MODULE_FLOORS['src/backup.js']);
  const floors = { [dir]: DEFAULT_MODULE_FLOORS[dir] };
  const large = { file: dir + 'policy.js', linesFound: 90, linesHit: 70, linesPct: 77.78, branchesFound: 39, branchesHit: 29, branchesPct: 74.36 };
  const small = { file: dir + 'constants.js', linesFound: 10, linesHit: 10, linesPct: 100, branchesFound: 1, branchesHit: 1, branchesPct: 100 };
  const facade = { ...small, file: 'src/backup.js' };
  const check = (...rows) => checkModuleFloors([facade, ...rows], floors).failures;
  assert.deepEqual(check(large, small), []);
  assert.deepEqual(check({ ...large, linesHit: 69, linesPct: 76.67, branchesHit: 28, branchesPct: 71.79 }, small), [
    'src/backup/ lines 79.00% < 80.00%',
    'src/backup/ branches 72.50% < 75.00%',
  ]);
  assert.deepEqual(check(), ['src/backup/ missing from coverage report']);
  assert.deepEqual(check(large, { ...small, missingFromReport: true }), ['src/backup/ missing from coverage report']);
  assert.deepEqual(check(large, { ...small, branchesPct: null }), ['src/backup/ missing branches coverage']);
});

test('#867: mixed LCOV results use branch counts, not line weights, for the directory floor', t => {
 const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-floor-867-'));
 t.after(() => rmTemp(root));
 const dir = 'src/backup/';
 fs.mkdirSync(path.join(root, dir), { recursive: true });
 for (const [name, size] of [['a.js', 100], ['b.js', 10]]) {
  fs.writeFileSync(path.join(root, dir, name), 'x();\n'.repeat(size));
 }
 const report = parseLcovReport([
  'SF:src/backup/a.js', 'LF:100', 'LH:100', 'BRF:2', 'BRH:2', 'end_of_record',
  'SF:src/backup/b.js', 'LF:10', 'LH:10', 'BRF:8', 'BRH:4', 'end_of_record',
 ].join('\n'), root);
 const result = checkModuleFloors(report.files, { [dir]: DEFAULT_MODULE_FLOORS[dir] });
 assert.deepEqual(result.failures, ['src/backup/ branches 60.00% < 75.00%']);
 assert.equal(result.checked, 1);
 assert.ok(checkModuleFloors(report.files, { [dir]: { branches: 60 } }).ok);
});

test('missing modules and missing metrics fail only their configured checks', () => {
  const floors = { 'src/backup.js': { lines: 80, branches: 75 }, 'src/text.js': 80 };
  const files = [{ file: 'src/text.js', linesPct: 80 }];
  assert.deepEqual(checkModuleFloors(files, floors).failures, ['src/backup.js missing from coverage report']);
  files.push({ file: 'src/backup.js', linesPct: 50 });
  assert.deepEqual(checkModuleFloors(files, floors).failures, [
    'src/backup.js lines 50.00% < 80.00%',
    'src/backup.js missing branches coverage',
  ]);
});

test('LCOV distinguishes absent metrics from explicit zero totals and detailed hit records', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-floor-558-'));
  t.after(() => rmTemp(root));
  const file = 'src/backup.js';
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, file), 'export const x = 1;\n');
  const floors = { [file]: { lines: 80, branches: 75 } };
  for (const [records, expected] of [
    [['DA:1,1'], [`${file} missing branches coverage`]],
    [['BRF:0', 'BRH:0'], [`${file} missing lines coverage`]],
    [['DA:1,1', 'BRF:0', 'BRH:0'], []],
    [['DA:1,1', 'BRDA:1,0,0,1'], []],
    [['DA:1,1', 'BRDA:1,0,0,0'], [`${file} branches 0.00% < 75.00%`]],
  ]) {
    const lcov = [`SF:${file}`, ...records, 'end_of_record'].join('\n');
    const { files } = parseLcovReport(lcov, root);
    assert.deepEqual(checkModuleFloors(files, floors).failures, expected);
  }
  const functionFloor = { [file]: { functions: 75 } };
  for (const [records, expected] of [
    [[], [`${file} missing functions coverage`]],
    [['FNF:0', 'FNH:0'], []],
    [['FN:1,run'], [`${file} functions 0.00% < 75.00%`]],
    [['FN:1,run', 'FNDA:1,run'], []],
  ]) {
    const lcov = [`SF:${file}`, 'DA:1,1', ...records, 'end_of_record'].join('\n');
    assert.deepEqual(checkModuleFloors(parseLcovReport(lcov, root).files, functionFloor).failures, expected);
  }
});

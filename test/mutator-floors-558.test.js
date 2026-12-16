import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkModuleFloors, DEFAULT_MODULE_FLOORS, parseLcovReport } from '../scripts/check-coverage.mjs';
import { rmTemp } from './helpers/rm-temp.js';

const mutators = ['backup', 'auto-backup', 'updater', 'self-update', 'dotfiles', 'config', 'fs-safe'];

test('each mutator enforces its own line and branch floors at the exact boundary', () => {
  const files = Object.keys(DEFAULT_MODULE_FLOORS).map((key) => ({
    file: key.endsWith('/') ? `${key}sample.js` : key,
    linesPct: 100,
    branchesPct: 100,
  }));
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

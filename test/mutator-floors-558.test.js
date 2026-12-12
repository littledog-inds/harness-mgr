import assert from 'node:assert/strict';
import test from 'node:test';
import { checkModuleFloors, DEFAULT_MODULE_FLOORS } from '../scripts/check-coverage.mjs';

const mutators = ['backup', 'auto-backup', 'updater', 'self-update', 'dotfiles', 'config', 'fs-safe'];

test('each mutator enforces its own line and branch floors at the exact boundary', () => {
  const files = Object.keys(DEFAULT_MODULE_FLOORS).map(file => ({ file, linesPct: 100, branchesPct: 100 }));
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

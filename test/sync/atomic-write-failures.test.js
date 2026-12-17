import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { rmTemp } from '../helpers/rm-temp.js';

test('atomic writes preserve the original file on short writes and flush errors', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-atomic-558-'));
  t.after(() => rmTemp(dir));
  const dest = path.join(dir, 'state');
  fs.writeFileSync(dest, 'original', { mode: 0o600 });
  const bytes = Uint8Array.from([1, 2, 3]).subarray(1);
  for (const [overrides, expected] of [
    [{ writeSync: () => 0 }, /Short write/],
    [{ fsyncSync() { throw Object.assign(new Error('flush failed'), { code: 'EIO' }); } }, /flush failed/],
  ]) {
    assert.throws(() => writeFileAtomic(dest, bytes, { fsOps: { ...fs, ...overrides } }), expected);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'original');
    assert.deepEqual(fs.readdirSync(dir), ['state']);
  }
  writeFileAtomic(dest, bytes);
  assert.deepEqual(fs.readFileSync(dest), Buffer.from([2, 3]));
});

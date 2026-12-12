import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { stageHasPosixNames } from '../src/atomic-stage.js';
import { writeFileAtomic } from '../src/fs-safe.js';
import { rmTemp } from './helpers/rm-temp.js';

test('Linux preserves an unconditional tmpfs write when procfs is inaccessible', {
  skip: process.platform !== 'linux',
}, t => {
  const shm = '/dev/shm';
  if (!fs.existsSync(shm) || fs.statfsSync(shm).type !== 0x01021994 ||
      fs.statSync(shm).dev === fs.statSync('/').dev) return t.skip('Requires tmpfs on a separate device');
  const dir = fs.mkdtempSync(path.join(shm, 'hm-657-no-proc-'));
  t.after(() => rmTemp(dir));

  // On a normal host, model an access policy that denies only the /proc descriptor lookup.
  // In a chroot without procfs, exercise the real failed lookup instead.
  if (fs.existsSync('/proc/self/fd')) {
    const statfs = fs.statfsSync;
    t.mock.method(fs, 'statfsSync', (file, ...args) => {
      if (String(file).startsWith('/proc/self/fd/')) throw Object.assign(new Error('Access denied'), { code: 'EACCES' });
      return statfs(file, ...args);
    });
  }

  const dest = path.join(dir, 'FILE.TXT');
  const fsOps = { ...fs, writeSync(...args) {
    fs.writeFileSync(dest, 'competing publication', { flag: 'wx', mode: 0o600 });
    return fs.writeSync(...args);
  } };
  writeFileAtomic(dest, 'last writer', { fsOps });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'last writer');

  // Another tmpfs directory can report the same type on a different device.
  if (fs.statfsSync('/dev').type === 0x01021994 && fs.statSync('/dev').dev !== fs.statSync(dir).dev) {
    const fd = fs.openSync(dest, 'r');
    try { assert.equal(stageHasPosixNames(fd, '/dev'), false); }
    finally { fs.closeSync(fd); }
  }
});

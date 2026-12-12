import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { stageHasPosixNames } from '../src/atomic-stage.js';
import { writeFileAtomic } from '../src/fs-safe.js';
import { rmTemp } from './helpers/rm-temp.js';

function canRunVolumeHelper(dir) {
  if (!path.isAbsolute(process.execPath)) return false;
  const fd = fs.openSync(path.join(dir, 'probe'), 'wx', 0o600);
  try {
    const device = fs.fstatSync(fd, { bigint: true }).dev.toString();
    const probe = spawnSync(process.execPath, ['--input-type=commonjs', '-e', `
      const fs = require('node:fs');
      const cwd = fs.statSync('.', { bigint: true });
      const file = fs.fstatSync(3, { bigint: true });
      console.log(cwd.dev.toString(), file.dev.toString(), fs.statfsSync('.').type);
    `], {
      cwd: dir, env: {}, shell: false, stdio: ['ignore', 'pipe', 'ignore', fd], encoding: 'utf8',
      timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 1024,
    });
    return !probe.error && probe.status === 0 && probe.stdout.trim() === `${device} ${device} ${0x01021994}`;
  } catch (err) {
    if (['ERR_ACCESS_DENIED', 'EACCES', 'EPERM'].includes(err.code)) return false;
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}

test('Linux uses the available volume check for an unconditional tmpfs write without procfs', {
  skip: process.platform !== 'linux',
}, t => {
  const shm = '/dev/shm';
  if (!fs.existsSync(shm) || fs.statfsSync(shm).type !== 0x01021994 ||
      fs.statSync(shm).dev === fs.statSync('/').dev) return t.skip('Requires tmpfs on a separate device');
  let dir;
  try {
    dir = fs.mkdtempSync(path.join(shm, 'hm-657-no-proc-'));
  } catch (err) {
    if (err.code === 'EROFS' || err.code === 'EACCES') return t.skip('Requires a writable shared-memory directory');
    throw err;
  }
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
  const publish = () => writeFileAtomic(dest, 'last writer', { fsOps });
  if (canRunVolumeHelper(dir)) {
    publish();
    assert.equal(fs.readFileSync(dest, 'utf8'), 'last writer');
  } else {
    assert.throws(publish, { code: 'ECONFLICT' });
    assert.equal(fs.readFileSync(dest, 'utf8'), 'competing publication');
  }

  // Another tmpfs directory can report the same type on a different device.
  if (fs.statfsSync('/dev').type === 0x01021994 && fs.statSync('/dev').dev !== fs.statSync(dir).dev) {
    const fd = fs.openSync(dest, 'r');
    try { assert.equal(stageHasPosixNames(fd, '/dev'), false); }
    finally { fs.closeSync(fd); }
  }
});

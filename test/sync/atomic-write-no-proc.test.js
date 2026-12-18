import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { stageHasPosixNames } from '../../src/atomic-stage.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { rmTemp } from '../helpers/rm-temp.js';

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
    if (['EROFS', 'EACCES', 'EPERM', 'ERR_ACCESS_DENIED'].includes(err.code)) {
      return t.skip('Requires a writable shared-memory directory');
    }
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
  // Observe the helper used by this write. A separate probe can time out under a different load.
  const helper = t.mock.method(childProcess, 'spawnSync');
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  let publishError;
  try { publish(); } catch (err) { publishError = err; }
  const calls = helper.mock.calls;
  assert.equal(calls.length, path.isAbsolute(process.execPath) ? 1 : 0);
  if (calls.length) {
    const [exe, , options] = calls[0].arguments;
    assert.equal(exe, process.execPath);
    assert.equal(options.cwd, dir);
  }
  const actual = calls[0]?.result;
  if (actual && !actual.error && !actual.signal) {
    assert.equal(actual.status, 0, 'the volume helper exited unsuccessfully');
    assert.equal(actual.stdout.trim(), String(0x01021994), 'the inherited file is on the fixture tmpfs');
    assert.ifError(publishError);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'last writer');
  } else {
    assert.equal(publishError?.code, 'ECONFLICT');
    assert.equal(fs.readFileSync(dest, 'utf8'), 'competing publication');
  }

  // Another tmpfs directory can report the same type on a different device.
  if (fs.statfsSync('/dev').type === 0x01021994 && fs.statSync('/dev').dev !== fs.statSync(dir).dev) {
    const fd = fs.openSync(dest, 'r');
    try { assert.equal(stageHasPosixNames(fd, '/dev'), false); }
    finally { fs.closeSync(fd); }
  }

  fs.unlinkSync(dest);
  const callsBeforeDenial = helper.mock.callCount();
  helper.mock.mockImplementation(() => { throw Object.assign(new Error('Child execution denied'), { code: 'EPERM' }); });
  assert.throws(publish, { code: 'ECONFLICT' });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'competing publication');
  assert.equal(helper.mock.callCount() - callsBeforeDenial, path.isAbsolute(process.execPath) ? 1 : 0);
});

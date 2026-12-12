import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createBackupSnapshotAsync, restoreBackupSnapshotAsync } from '../src/backup.js';
import { writeTargetLockPath } from '../src/atomic-stage.js';
import { rmTemp } from './helpers/rm-temp.js';

// This helper cannot finish until the parent's event loop writes its acknowledgement.
// A real native helper is covered in publish-no-replace-657.test.js. This stand-in lets the
// scheduling check run even on Node-only hosts and on volumes that normally support hard links.
const helper = `
const fs = require('node:fs');
const [stage, dest, ack] = process.argv.slice(1);
const timer = setInterval(() => {
  if (!fs.existsSync(ack)) return;
  clearInterval(timer);
  try {
    fs.copyFileSync(stage, dest, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(stage);
    process.stdout.write('OK');
  } catch (err) {
    process.stdout.write(err.code);
  }
}, 5);
`;

for (const initiallyExists of [false, true]) {
  test(`#657 async restore keeps the event loop responsive during native ${initiallyExists ? 'lock' : 'file'} publication`, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-async-publish-')));
    t.after(() => rmTemp(root));
    const opts = { homeDir: root, configDir: path.join(root, 'config') };
    const target = path.join(root, 'rules.md');
    fs.writeFileSync(target, 'saved', { mode: 0o600 });
    const created = await createBackupSnapshotAsync({ ...opts, targets: [target] });
    assert.equal(created.ok, true, created.error);
    if (initiallyExists) fs.writeFileSync(target, 'edited');
    else fs.unlinkSync(target);

    const execFile = childProcess.execFile;
    let helperCalls = 0;
    if (process.platform === 'win32') {
      const realpath = fs.realpathSync.native;
      t.mock.method(fs.realpathSync, 'native', (file, ...args) =>
        file === String.raw`\\?\GLOBALROOT\SystemRoot` ? String.raw`C:\Windows` : realpath(file, ...args));
    }
    const publishTarget = initiallyExists ? writeTargetLockPath(target) : target;
    const refuseLink = () => { throw Object.assign(new Error('No hard links on this volume'), { code: 'ENOTSUP' }); };
    t.mock.method(fs.promises, 'link', refuseLink);
    t.mock.method(fs, 'linkSync', refuseLink);
    t.mock.method(childProcess, 'spawnSync', () => { throw new Error('Unexpected synchronous helper'); });
    let editDuringPublish = false;
    t.mock.method(childProcess, 'execFile', (command, args, options, done) => {
      if (path.basename(command).toLowerCase() === 'whoami.exe') {
        setImmediate(() => done(null, '"fixture","S-1-5-21-1234"'));
        return;
      }
      const [stage, dest] = process.platform === 'win32'
        ? [options.env.HM_STAGE_PATH, options.env.HM_PUBLISH_PATH] : args.slice(-2);
      assert.equal(dest, publishTarget);
      if (initiallyExists) assert.equal(Number.parseInt(fs.readFileSync(stage, 'utf8'), 10), process.pid);
      const ack = path.join(root, 'ack-' + (++helperCalls));
      const proc = execFile(process.execPath, ['-e', helper, stage, dest, ack], {
        cwd: root, timeout: 15000, encoding: 'utf8', shell: false, windowsHide: true,
      }, done);
      setImmediate(() => {
        if (editDuringPublish) fs.writeFileSync(target, 'competing edit', { mode: 0o600 });
        fs.writeFileSync(ack, 'ready', { flag: 'wx', mode: 0o600 });
      });
      return proc;
    });

    const restored = await restoreBackupSnapshotAsync(created.snapshot.id, opts);
    assert.equal(restored.ok, true, restored.error);
    assert.equal(helperCalls, 1);
    assert.equal(fs.readFileSync(target, 'utf8'), 'saved');

    if (!initiallyExists) fs.unlinkSync(target);
    editDuringPublish = true;
    const conflict = await restoreBackupSnapshotAsync(created.snapshot.id, opts);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, initiallyExists ? 'ECONFLICT' : 'EEXIST');
    assert.equal(helperCalls, 2);
    assert.equal(fs.readFileSync(target, 'utf8'), 'competing edit');
    assert.equal(fs.existsSync(writeTargetLockPath(target)), false);
    assert.equal(fs.readdirSync(root).some(name => name.endsWith('.tmp')), false);
  });
}

test('#657 the first asynchronous Windows stage lookup waits for whoami without blocking', { skip: process.platform !== 'win32' }, async t => {
  // Use a separate module instance so a prior restore cannot satisfy this first lookup from cache.
  const { stagePrefixAsync } = await import('../src/atomic-stage.js?cold-lookup');
  t.mock.method(fs.realpathSync, 'native', () => String.raw`C:\Windows`);
  let calls = 0;
  t.mock.method(childProcess, 'execFile', (command, args, opts, done) => {
    assert.equal(path.win32.basename(command), 'whoami.exe');
    calls++;
    setImmediate(() => done(null, '"fixture","S-1-5-21-1234"'));
  });
  const same = [stagePrefixAsync('rules.md', '.hm-tmp'), stagePrefixAsync('rules.md', '.hm-tmp')];
  const [first, second] = await Promise.all(same);
  assert.equal(calls, 1);
  assert.match(first, /^\.hm-tmp\.[0-9a-f]{32}$/);
  assert.equal(second, first);
});

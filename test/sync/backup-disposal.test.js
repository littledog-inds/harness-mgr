import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CACHE_COORD_DIR_NAME } from '../../src/coord-parents.js';
import { acquireWriterLock, ownFd } from '../../src/file-lock.js';
import { readRegularFileNoFollowSafe, writeFileAtomic } from '../../src/fs-safe.js';
import { withRemoteFileLock } from '../../src/backup-manifest-v2.js';
import {
  getSiblingExportLockPath,
  prepareExportDestination,
  publishAuditedExportStaging,
} from '../../src/backup-export-stage.js';
import { pinSharedAncestorTimes } from '../helpers/coord-ancestors.js';
import { rmTemp } from '../helpers/rm-temp.js';

function fixture(t) {
  // Match the coordination parent's native spelling, including expanded Windows short names.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dispose-')));
  t.after(() => rmTemp(root));
  return root;
}

function exportFixture(t) {
  const root = fixture(t);
  const dest = path.join(root, 'bundle');
  fs.mkdirSync(dest, { mode: 0o700 });
  if (process.platform === 'win32') pinSharedAncestorTimes(t, root);
  t.mock.method(os, 'userInfo', () => ({ homedir: root }));
  t.mock.method(os, 'homedir', () => root);
  const inner = path.join(dest, '.hm-export.lock');
  const sibling = getSiblingExportLockPath(dest);
  const coord = path.join(root, CACHE_COORD_DIR_NAME, 'backup-export.lock');
  const events = [];
  const { unlinkSync, rmSync } = fs;
  t.mock.method(fs, 'unlinkSync', (file, ...args) => {
    const result = unlinkSync(file, ...args);
    if (file === inner) events.push('inner');
    if (file === sibling) events.push('sibling');
    if (file === coord) events.push('coord');
    return result;
  });
  t.mock.method(fs, 'rmSync', (file, opts) => {
    const result = rmSync(file, opts);
    if (path.basename(file).startsWith('.hm-export-stage-')) events.push('stage');
    return result;
  });
  return { dest, inner, sibling, coord, events };
}

test('#1340 a failed inner acquisition releases only the sibling and coordination locks', t => {
  const { dest, inner, events } = exportFixture(t);
  using held = acquireWriterLock(inner, { requireDeadOwner: true });
  assert.ok(held);
  for (const requireEmptyDest of [false, true]) {
    const result = prepareExportDestination(dest, { requireEmptyDest });
    assert.equal(result.code, 'ECONFLICT');
    assert.deepEqual(events.splice(0), ['sibling', 'coord']);
    assert.ok(fs.existsSync(inner));
  }
});

test('#1340 audited rejection after acquisition unwinds all three locks in reverse order', t => {
  const { dest, events } = exportFixture(t);
  fs.writeFileSync(path.join(dest, 'existing'), 'keep', { mode: 0o600 });
  const result = prepareExportDestination(dest, { requireEmptyDest: true });
  assert.equal(result.code, 'ENOTEMPTY');
  assert.deepEqual(events, ['inner', 'sibling', 'coord']);
  assert.deepEqual(fs.readdirSync(dest), ['existing']);
});

for (const requireEmptyDest of [false, true]) {
  test(`#1340 ${requireEmptyDest ? 'audited' : 'direct'} export transfers live resources to the caller exactly once`, t => {
    const { dest, inner, sibling, coord, events } = exportFixture(t);
    const result = prepareExportDestination(dest, { requireEmptyDest });
    assert.equal(result.ok, true, result.code);
    using owner = result.resources;
    assert.equal(owner.disposed, false);
    assert.ok(fs.existsSync(inner) && fs.existsSync(sibling));
    assert.ok(fs.existsSync(coord), coord);
    assert.deepEqual(events, []);
    fs.writeFileSync(path.join(result.writeRoot, 'data'), 'content', { mode: 0o600 });
    owner.dispose();
    owner.dispose();
    assert.equal(fs.existsSync(coord), false, coord);
    assert.deepEqual(events, [...(requireEmptyDest ? ['stage'] : []), 'inner', 'sibling', 'coord']);
    assert.equal(fs.existsSync(result.writeRoot), !requireEmptyDest);
  });
}

test('#1340 publication releases the inner lock early and preserves the published directory', t => {
  const { dest, events } = exportFixture(t);
  const result = prepareExportDestination(dest, { requireEmptyDest: true });
  assert.equal(result.ok, true, result.code);
  using owner = result.resources;
  fs.writeFileSync(path.join(result.writeRoot, 'data'), 'content', { mode: 0o600 });
  assert.equal(publishAuditedExportStaging(result.stage).ok, true);
  assert.deepEqual(events, ['inner']);
  owner.dispose();
  assert.deepEqual(events, ['inner', 'sibling', 'coord']);
  assert.equal(fs.readFileSync(path.join(dest, 'data'), 'utf8'), 'content');
});

test('#1340 failed Windows ACL setup removes the empty stage before releasing locks', t => {
  const { dest, events } = exportFixture(t);
  const { rmdirSync } = fs;
  t.mock.method(fs, 'rmdirSync', (file, ...args) => {
    const result = rmdirSync(file, ...args);
    if (path.basename(file).startsWith('.hm-export-stage-')) events.push('empty stage');
    return result;
  });
  const winOps = {
    resolveSystemRoot: () => path.join(dest, 'system'),
    spawnSync: exe => path.win32.basename(exe).toLowerCase() === 'icacls.exe'
      ? { status: 1, stderr: 'denied' }
      : { status: 0, stdout: 'self=S-1-5-21-1000-2000-3000-1001\ntrusted=yes\n' },
  };
  const result = prepareExportDestination(dest, { requireEmptyDest: true, winOps });
  assert.equal(result.ok, false);
  assert.match(result.error, /Failed to restrict Windows ACL/);
  assert.deepEqual(events, ['empty stage', 'inner', 'sibling', 'coord']);
});

test('#1340 failed stage removal preserves the export error and releases remaining locks', t => {
  const { dest, events } = exportFixture(t);
  const original = new Error('export failed');
  const result = prepareExportDestination(dest, { requireEmptyDest: true });
  assert.equal(result.ok, true, result.code);
  const remove = t.mock.method(fs, 'rmSync', () => { throw new Error('busy'); });
  assert.throws(() => {
    using _owner = result.resources;
    throw original;
  }, err => err === original);
  assert.equal(remove.mock.callCount(), 1);
  remove.mock.restore();
  assert.deepEqual(events, ['inner', 'sibling', 'coord']);
});

test('#1340 release reads the lock without creating or writing a file', t => {
  const lock = path.join(fixture(t), 'writer.lock');
  using release = acquireWriterLock(lock);
  assert.ok(release);
  const open = t.mock.method(fs, 'openSync');
  release();
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  assert.deepEqual(open.mock.calls.filter(call => call.arguments[0] === lock).map(call => call.arguments),
    [[lock, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0), 0o600]]);
  assert.equal(fs.existsSync(lock), false);
});

test('#1340 a callable lock and its disposer share a single release', t => {
  const lock = path.join(fixture(t), 'writer.lock');
  for (const isWin of [true, false]) {
    using first = acquireWriterLock(lock, { isWin });
    first();
    using second = acquireWriterLock(lock, { isWin, waitMs: 0 });
    assert.ok(second);
    first[Symbol.dispose]();
    assert.ok(fs.existsSync(lock));
  }
  assert.equal(fs.existsSync(lock), false);
});

test('#1340 disposal closes fd zero once and preserves the original exception', () => {
  const original = new Error('read failed');
  const calls = [];
  assert.throws(() => {
    using _handle = ownFd(0, { closeSync(fd) { calls.push(fd); throw new Error('close failed'); } });
    throw original;
  }, err => err === original);
  assert.deepEqual(calls, [0]);
});

test('#1340 atomic publication requires a successful close and never retries a failed close', t => {
  const dir = fixture(t);
  const dest = path.join(dir, 'state');
  for (const failWrite of [true, false]) {
    let closes = 0;
    const fsOps = {
      ...fs,
      writeSync: failWrite ? () => { throw new Error('write failed'); } : fs.writeSync,
      closeSync(fd) {
        closes++;
        fs.closeSync(fd);
        throw new Error('close failed');
      },
    };
    assert.throws(() => writeFileAtomic(dest, 'data', { fsOps }), failWrite ? /write failed/ : /close failed/);
    assert.equal(closes, 1);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
});

test('#1340 read and remote lock cleanup tolerate close errors without masking results', async t => {
  const dir = fixture(t);
  const file = path.join(dir, 'data');
  const lock = path.join(dir, 'remote.lock');
  fs.writeFileSync(file, 'content', { mode: 0o600 });
  const { closeSync } = fs;
  t.mock.method(fs, 'closeSync', fd => {
    closeSync(fd);
    throw new Error('close failed');
  });
  assert.equal(readRegularFileNoFollowSafe(file, { noFollow: 0 }).raw, 'content');
  const original = new Error('operation failed');
  await assert.rejects(withRemoteFileLock(lock, async () => { throw original; }), err => err === original);
  assert.equal(fs.existsSync(lock), false);
});

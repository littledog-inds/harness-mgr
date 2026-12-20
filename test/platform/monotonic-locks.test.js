import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pruneBackupStore, pruneBackupStoreAsync } from '../../src/backup.js';
import {
  acquireFileLock, getCacheWipeLockPath, sleepSyncMs, withCacheWipeLock, withCacheWipeLockAsync,
} from '../../src/fs-safe.js';
import { pinSharedAncestorTimes } from '../helpers/coord-ancestors.js';
import { rmTemp } from '../helpers/rm-temp.js';

function fixture(t) {
  const base = process.platform === 'win32' ? os.userInfo().homedir : os.tmpdir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'hm-1334-')));
  t.after(() => rmTemp(root));
  return root;
}

// Advance only on contention waits. Step the wall clock once, after the first wait.
function mockWaits(t, jump) {
  const start = Date.now();
  const waits = [];
  let elapsed = 0;
  function readElapsed() {
    // A mixed-clock regression must fail instead of waiting until the Unix epoch offset.
    assert.ok(waits.length <= 4, 'lock exceeded the retry budget');
    return elapsed;
  }
  t.mock.method(Date, 'now', () => start + Math.floor(readElapsed()) + (waits.length ? jump : 0));
  t.mock.method(performance, 'now', readElapsed);
  function advance(ms) {
    waits.push(ms);
    // A fractional scheduling delay must not truncate the last wait to zero.
    elapsed += ms + (waits.length === 1 ? 0.25 : 0);
  }
  const realWait = Atomics.wait;
  t.mock.method(Atomics, 'wait', (view, index, value, ms) => {
    // sleepSyncMs uses one word. The Windows verifier waits on a two-word control view.
    if (view.length !== 1) return realWait(view, index, value, ms);
    advance(ms);
    return 'timed-out';
  });
  const realTimer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    // Leave Windows helper timeouts alone.
    if (ms > 60) return realTimer(fn, ms, ...args);
    advance(ms);
    queueMicrotask(() => fn(...args));
  });
  return waits;
}

test('#1334 Windows verifier waits do not consume the lock retry budget', t => {
  const waits = mockWaits(t, 1000);
  const ctrl = new Int32Array(new SharedArrayBuffer(8));
  // A completed worker response makes the native wait return immediately on every OS.
  Atomics.store(ctrl, 0, 1);
  assert.equal(Atomics.wait(ctrl, 0, 0, 1000), 'not-equal');
  assert.deepEqual(waits, []);
});

for (const jump of [-1000, 1000]) {
  test(`#1334 file lock preserves its last partial wait after a ${jump}ms clock step`, t => {
    const lock = path.join(fixture(t), 'busy.lock');
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
    const waits = mockWaits(t, jump);
    const result = acquireFileLock(lock, { timeoutMs: 27 });
    assert.equal(result.reason, 'timeout');
    assert.equal(result.error.code, 'EEXIST');
    assert.deepEqual(waits, [20, 7]);
  });

  for (const acquire of [withCacheWipeLock, withCacheWipeLockAsync]) {
    test(`#1334 ${acquire.name} stays bounded after a ${jump}ms clock step`, async t => {
      const root = fixture(t);
      pinSharedAncestorTimes(t, root);
      t.mock.method(os, 'userInfo', () => ({ homedir: root }));
      const target = path.join(root, 'cache');
      fs.mkdirSync(target, { mode: 0o700 });
      const lock = getCacheWipeLockPath(target, { create: true });
      assert.ok(lock);
      fs.writeFileSync(lock, `${process.pid}:0123456789abcdef\n`, { flag: 'wx', mode: 0o600 });
      const waits = mockWaits(t, jump);
      const result = await acquire(target, assert.fail, { waitMs: 27, onBusy: (_, code) => code });
      assert.equal(result, 'LOCK_BUSY');
      assert.deepEqual(waits, [10, 10, 7]);
    });
  }

  for (const prune of [pruneBackupStore, pruneBackupStoreAsync]) {
    test(`#1334 ${prune.name} stays bounded after a ${jump}ms clock step`, async t => {
      const backupDir = fixture(t);
      const lock = path.join(backupDir, '.store.lock');
      fs.writeFileSync(lock, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
      const waits = mockWaits(t, jump);
      const result = await prune({ backupDir, lockTimeoutMs: 27 });
      assert.equal(result.code, 'ELOCKED');
      assert.deepEqual(waits, [15, 12]);
    });
  }
}

test('#1334 the synchronous fallback stays bounded when Atomics.wait is unavailable', t => {
  t.mock.method(Atomics, 'wait', () => { throw new Error('unavailable'); });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed++);
  t.mock.method(Date, 'now', () => (elapsed++ === 0 ? 1000 : elapsed));
  sleepSyncMs(5);
  assert.equal(elapsed, 6);
});

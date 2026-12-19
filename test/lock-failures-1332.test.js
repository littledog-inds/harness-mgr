import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  getCacheWipeLockPath, tryCreateLockFile, withCacheWipeLock, withCacheWipeLockAsync, writeFileAtomic,
} from '../src/fs-safe.js';
import { appendJsonlFile } from '../scripts/lib/fuzz-monkey-ledger.mjs';
import { rmTemp } from './helpers/rm-temp.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.userInfo().homedir : os.tmpdir(), 'hm-lock-1332-')));
  t.after(() => rmTemp(dir));
  return dir;
}

// Close the real descriptor first, as an OS can do even when close reports an error.
// Keep the original inode alive under a different name when simulating a competing writer.
function inject(t, matches, operation, replace, code = 'EIO') {
  const { openSync, closeSync, writeSync, writeFileSync } = fs;
  const state = { closes: 0, error: Object.assign(new Error(operation), { code }) };
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    const fd = openSync(file, flags, ...args);
    if (fd === state.fd) state.fd = null; // The OS reused the number for another open.
    if ((flags === 'wx' || (flags & fs.constants.O_EXCL)) && matches(file)) {
      state.fd = fd;
      state.file = file;
      state.mode = args[0];
      if (replace) {
        const peer = openSync(file + '.peer', 'wx', 0o600);
        try { writeSync(peer, 'peer'); } finally { closeSync(peer); }
      }
    }
    return fd;
  });
  if (operation !== 'closeSync') {
    const write = operation === 'writeSync' ? writeSync : writeFileSync;
    t.mock.method(fs, operation, (fd, ...args) => {
      if (fd !== state.fd) return write(fd, ...args);
      writeSync(fd, 'partial');
      throw state.error;
    });
  }
  t.mock.method(fs, 'closeSync', fd => {
    if (fd !== state.fd) return closeSync(fd);
    state.closes++;
    if (state.closes > 1) throw new Error('duplicate close');
    closeSync(fd);
    if (replace) {
      fs.renameSync(state.file, state.file + '.old');
      fs.renameSync(state.file + '.peer', state.file);
    }
    if (operation === 'closeSync') throw state.error;
  });
  return state;
}

function check(t, state, replace) {
  t.mock.restoreAll();
  assert.equal(state.mode, 0o600);
  assert.equal(state.closes, 1);
  if (replace) assert.equal(fs.readFileSync(state.file, 'utf8'), 'peer');
  else assert.equal(fs.existsSync(state.file), false, 'failed attempt left an orphan');
}

for (const replace of [false, true]) {
  const outcome = replace ? 'keeps the replacement' : 'removes its file';
  for (const op of ['writeSync', 'closeSync']) {
    test(`PID lock ${op} failure closes once and ${outcome}`, t => {
      const file = path.join(tempDir(t), 'owner.lock');
      const state = inject(t, p => p === file, op, replace);
      const result = tryCreateLockFile(file, 'first');
      check(t, state, replace);
      assert.equal(result.ok, false);
      assert.equal(result.opened, true);
      assert.equal(result.error, state.error);
      const next = tryCreateLockFile(file, 'second');
      assert.equal(next.ok, !replace);
      if (replace) {
        assert.equal(next.opened, false);
        assert.equal(next.error.code, 'EEXIST');
        assert.equal(fs.readFileSync(file, 'utf8'), 'peer');
      }
    });

    test(`atomic stage ${op} failure closes once and ${outcome}`, t => {
      const dest = path.join(tempDir(t), 'state');
      fs.writeFileSync(dest, 'original', { mode: 0o600 });
      const state = inject(t, p => p.endsWith('.tmp'), op, replace);
      assert.throws(() => writeFileAtomic(dest, 'new'), err => err === state.error);
      check(t, state, replace);
      assert.equal(fs.readFileSync(dest, 'utf8'), 'original');
    });

    for (const fallback of [false, true]) {
      test(`ledger ${fallback ? 'fallback' : 'draft'} ${op} failure closes once and ${outcome}`, t => {
        const dest = path.join(tempDir(t), 'ledger.jsonl');
        const lock = dest + '.lock';
        if (fallback) t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('no links'), { code: 'EXDEV' }); });
        const state = inject(t, p => fallback ? p === lock : p.startsWith(lock + '.init.'), op, replace, 'EPERM');
        assert.throws(() => appendJsonlFile(dest, []), err => err === state.error);
        check(t, state, replace);
        assert.equal(fs.existsSync(dest), false);
        if (fallback) assert.ok(!fs.readdirSync(path.dirname(dest)).some(p => p.includes('.init.')));
        else assert.equal(fs.existsSync(lock), false);
        if (!replace) assert.equal(appendJsonlFile(dest, []).written, 0);
      });
    }
  }

  test(`ledger recovery guard close failure closes once and ${outcome}`, t => {
    const dest = path.join(tempDir(t), 'ledger.jsonl');
    const guard = dest + '.lock.recover';
    const state = inject(t, p => p.startsWith(guard + '.init.'), 'closeSync', replace);
    let attempts = 0;
    t.mock.method(fs, 'linkSync', () => {
      // Simulate a contender which disappears before inspection. Stop after the retry.
      if (++attempts === 1) throw Object.assign(new Error('busy'), { code: 'EEXIST' });
      throw new Error('retried');
    });
    assert.throws(() => appendJsonlFile(dest, []), /retried/);
    check(t, state, replace);
  });

  for (const acquire of [withCacheWipeLock, withCacheWipeLockAsync]) {
    for (const recovery of [false, true]) {
      for (const op of ['writeFileSync', 'closeSync']) {
        const kind = recovery ? 'recovery guard' : 'main lock';
        test(`${acquire.name} ${kind} ${op} failure closes once and ${outcome}`, async t => {
          const dir = path.join(tempDir(t), 'cache');
          const lock = getCacheWipeLockPath(dir, { create: true });
          assert.ok(lock);
          const file = recovery ? lock.replace(/\.lock$/, '.recover.lock') : lock;
          t.after(() => {
            for (const p of [lock, file, file + '.old', file + '.peer']) fs.rmSync(p, { force: true });
          });
          if (recovery) {
            fs.writeFileSync(lock, 'stale', { mode: 0o600, flag: 'wx' });
            fs.utimesSync(lock, 1, 1);
          }
          const state = inject(t, p => p.startsWith(file + '.init.'), op, replace);
          t.after(() => {
            if (state.file) {
              for (const p of [state.file, state.file + '.old', state.file + '.peer']) fs.rmSync(p, { force: true });
            }
          });
          const opts = { waitMs: 0, onBusy: (_, code) => code, onError: (_, code) => code };
          const result = await acquire(dir, () => 'entered', opts);
          check(t, state, replace);
          assert.equal(result, recovery ? 'LOCK_BUSY' : 'STORAGE_UNAVAILABLE');
          if (recovery) assert.equal(fs.readFileSync(lock, 'utf8'), 'stale');
          if (!replace) {
            assert.equal(await acquire(dir, () => 'entered', opts), 'entered');
            assert.equal(fs.existsSync(file), false);
          }
        });
      }
    }
  }
}

test('a zero-byte write followed by a failed close preserves the short-write error', t => {
  const file = path.join(tempDir(t), 'owner.lock');
  const state = inject(t, p => p === file, 'closeSync', false, 'EBADF');
  t.mock.method(fs, 'writeSync', () => 0);
  const result = tryCreateLockFile(file, 'first');
  check(t, state, false);
  assert.equal(result.error.code, 'EIO');
  assert.equal(result.opened, true);
});

test('a Windows cleanup retry rechecks the staging file identity after EPERM', t => {
  const dest = path.join(tempDir(t), 'state');
  let attempts = 0;
  let stage;
  const fsOps = {
    ...fs,
    writeSync() { throw Object.assign(new Error('write failed'), { code: 'EIO' }); },
    unlinkSync(file) {
      attempts++;
      if (attempts > 1) return fs.unlinkSync(file);
      stage = file;
      fs.renameSync(file, file + '.old');
      fs.writeFileSync(file, 'peer', { flag: 'wx', mode: 0o600 });
      throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
    },
  };
  assert.throws(() => writeFileAtomic(dest, 'new', { fsOps, platform: 'win32', retryDelaysMs: [0] }), { code: 'EIO' });
  assert.equal(attempts, 1);
  assert.equal(fs.readFileSync(stage, 'utf8'), 'peer');
});

test('ledger never cleans an existing draft when its exclusive open fails', t => {
  const dest = path.join(tempDir(t), 'ledger.jsonl');
  const { openSync } = fs;
  let draft;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file.startsWith(dest + '.lock.init.')) {
      draft = file;
      const fd = openSync(file, 'wx', 0o600);
      try { fs.writeSync(fd, 'peer'); } finally { fs.closeSync(fd); }
    }
    return openSync(file, ...args);
  });
  assert.throws(() => appendJsonlFile(dest, []), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(draft, 'utf8'), 'peer');
});

test('cleanup refuses a symlink to the original inode', t => {
  const file = path.join(tempDir(t), 'owner.lock');
  const { closeSync } = fs;
  let unsupported = false;
  t.mock.method(fs, 'closeSync', fd => {
    closeSync(fd);
    fs.renameSync(file, file + '.old');
    try {
      fs.symlinkSync(file + '.old', file, 'file');
    } catch (err) {
      if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(err.code)) throw err;
      unsupported = true;
    }
    throw Object.assign(new Error('close failed'), { code: 'EIO' });
  });
  const result = tryCreateLockFile(file, 'first');
  t.mock.restoreAll();
  if (unsupported) return t.skip('symlinks unavailable');
  assert.equal(result.error.code, 'EIO');
  assert.ok(fs.lstatSync(file).isSymbolicLink());
});

test('a transient descriptor stat failure cannot strand a lock on close failure', t => {
  const file = path.join(tempDir(t), 'owner.lock');
  const state = inject(t, p => p === file, 'closeSync', false);
  const { fstatSync } = fs;
  let calls = 0;
  t.mock.method(fs, 'fstatSync', (fd, ...args) => {
    if (fd === state.fd && ++calls === 1) throw Object.assign(new Error('stat failed'), { code: 'EIO' });
    return fstatSync(fd, ...args);
  });
  const result = tryCreateLockFile(file, 'first');
  check(t, state, false);
  assert.equal(result.error, state.error);
  assert.equal(calls, 2);
  assert.equal(tryCreateLockFile(file, 'next').ok, true);
});

test('hard-link publication cleans atomic and ledger drafts when birth time follows ctime', t => {
  const dir = tempDir(t);
  const dest = path.join(dir, 'state');
  const ledger = path.join(dir, 'ledger.jsonl');
  let linked = 0;
  for (const op of ['fstatSync', 'lstatSync']) {
    const original = fs[op];
    t.mock.method(fs, op, (...args) => {
      const st = original(...args);
      if (st?.isFile() && typeof st.ino === 'bigint') {
        if (st.nlink > 1n) linked++;
        st.birthtimeNs = st.ctimeNs = st.nlink > 1n ? 2n : 1n;
      }
      return st;
    });
  }
  writeFileAtomic(dest, 'new', { expectedHash: null });
  appendJsonlFile(ledger, [], { dedupe: false });
  assert.deepEqual(fs.readdirSync(dir), ['state']);
  if (!linked) t.skip('filesystem has no hard links');
});

test('the ownership fallback rejects a same-length replacement when descriptor stats fail', t => {
  const file = path.join(tempDir(t), 'owner.lock');
  const { closeSync } = fs;
  let peer;
  t.mock.method(fs, 'fstatSync', () => { throw Object.assign(new Error('stat failed'), { code: 'EIO' }); });
  t.mock.method(fs, 'closeSync', fd => {
    closeSync(fd);
    if (peer) return;
    fs.renameSync(file, file + '.old');
    peer = 'x'.repeat(fs.lstatSync(file + '.old').size);
    fs.writeFileSync(file, peer, { flag: 'wx', mode: 0o600 });
  });
  const result = tryCreateLockFile(file, 'first');
  t.mock.restoreAll();
  assert.equal(result.error.code, 'EIO');
  assert.equal(fs.readFileSync(file, 'utf8'), peer);
});

function cacheFixture(t) {
  const dir = path.join(tempDir(t), 'cache');
  const lock = getCacheWipeLockPath(dir, { create: true });
  assert.ok(lock);
  const guard = lock.replace(/\.lock$/, '.recover.lock');
  t.after(() => {
    for (const file of [lock, guard]) fs.rmSync(file, { force: true });
  });
  return { dir, lock, guard };
}

test('a synchronous caller fails fast between async stale unlink and guard release', async t => {
  const { dir, lock, guard } = cacheFixture(t);
  fs.writeFileSync(lock, 'stale', { flag: 'wx', mode: 0o600 });
  fs.utimesSync(lock, 1, 1);
  const { unlinkSync } = fs;
  let contender;
  let held;
  t.mock.method(fs, 'unlinkSync', file => {
    unlinkSync(file);
    if (file === lock && !contender) {
      contender = 'queued';
      queueMicrotask(() => {
        held = fs.existsSync(guard);
        contender = withCacheWipeLock(dir, () => 'entered', { waitMs: 0, onBusy: (_, code) => code });
      });
    }
  });
  const result = await withCacheWipeLockAsync(dir, () => 'entered', { waitMs: 0 });
  assert.equal(held, true);
  assert.equal(contender, 'LOCK_BUSY');
  assert.equal(result, 'entered');
  assert.equal(fs.existsSync(guard), false);
  assert.equal(withCacheWipeLock(dir, () => 'retry', { waitMs: 0 }), 'retry');
});

function failDraftStats(t, file, partial) {
  const state = inject(t, p => p.startsWith(file + '.init.'), partial ? 'writeFileSync' : 'closeSync', false);
  const { fstatSync } = fs;
  state.stats = 0;
  t.mock.method(fs, 'fstatSync', (fd, ...args) => {
    if (fd !== state.fd) return fstatSync(fd, ...args);
    state.stats++;
    throw Object.assign(new Error('stat failed'), { code: 'EIO' });
  });
  t.after(() => {
    if (state.file) fs.rmSync(state.file, { force: true });
  });
  return state;
}

for (const acquire of [withCacheWipeLock, withCacheWipeLockAsync]) {
  for (const recovery of [false, true]) {
    for (const partial of [false, true]) {
      const fault = partial ? 'partial write' : 'close error';
      test(`${acquire.name} never publishes a failed ${recovery ? 'guard' : 'lock'} after a ${fault} and two stat errors`, async t => {
        const { dir, lock, guard } = cacheFixture(t);
        if (recovery) {
          fs.writeFileSync(lock, 'stale', { flag: 'wx', mode: 0o600 });
          fs.utimesSync(lock, 1, 1);
        }
        const state = failDraftStats(t, recovery ? guard : lock, partial);
        const opts = { waitMs: 0, busyValue: 'failed' };
        assert.equal(await acquire(dir, () => 'entered', opts), 'failed');
        t.mock.restoreAll();
        assert.equal(state.stats, 2);
        assert.equal(state.closes, 1);
        assert.equal(fs.existsSync(guard), false);
        assert.equal(fs.existsSync(lock), recovery);
        if (!partial) assert.equal(fs.existsSync(state.file), false);
        assert.equal(await acquire(dir, () => 'entered', opts), 'entered');
      });
    }
  }

  test(`${acquire.name} never exposes a failed lock while a peer holds the guard`, async t => {
    const { dir, lock, guard } = cacheFixture(t);
    fs.writeFileSync(guard, 'recovering', { flag: 'wx', mode: 0o600 });
    const state = inject(t, p => p.startsWith(lock + '.init.'), 'closeSync', false);
    const opts = { waitMs: 0, busyValue: 'failed' };
    assert.equal(await acquire(dir, () => 'entered', opts), 'failed');
    check(t, state, false);
    assert.equal(fs.readFileSync(guard, 'utf8'), 'recovering');
    assert.equal(fs.existsSync(lock), false);
    fs.unlinkSync(guard);
    assert.equal(await acquire(dir, () => 'entered', opts), 'entered');
  });
}

test('a partial ledger guard and two stat errors cannot block the next recovery', t => {
  const dest = path.join(tempDir(t), 'ledger.jsonl');
  const lock = dest + '.lock';
  const guard = lock + '.recover';
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999999 }), { flag: 'wx', mode: 0o600 });
  const state = failDraftStats(t, guard, true);
  const { linkSync } = fs;
  let attempts = 0;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === lock && ++attempts === 2) throw new Error('retried');
    return linkSync(from, to);
  });
  assert.throws(() => appendJsonlFile(dest, []), /retried/);
  t.mock.restoreAll();
  assert.equal(state.stats, 2);
  assert.equal(state.closes, 1);
  assert.equal(fs.existsSync(guard), false);
  assert.equal(appendJsonlFile(dest, [], { dedupe: false }).written, 0);
  assert.equal(fs.existsSync(guard), false);
});

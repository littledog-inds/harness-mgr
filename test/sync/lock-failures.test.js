import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import {
  getCacheWipeLockPath, tryCreateLockFile, withCacheWipeLock, withCacheWipeLockAsync, writeFileAtomic,
} from '../../src/fs-safe.js';
import { runCacheWipeLockAsync } from '../../src/cache-wipe-lock-async.js';
import { OWNER_SCOPE } from '../../src/file-lock.js';
import { appendJsonlFile } from '../../scripts/lib/fuzz-monkey-ledger.mjs';
import { bindCoordProfile, isolateCoordProfile } from '../helpers/coord-ancestors.js';
import { rmTemp } from '../helpers/rm-temp.js';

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

    test(`ledger draft ${op} failure closes once and ${outcome}`, t => {
      const dest = path.join(tempDir(t), 'ledger.jsonl');
      const lock = dest + '.lock';
      const state = inject(t, p => p.startsWith(lock + '.init.'), op, replace, 'EPERM');
      assert.throws(() => appendJsonlFile(dest, []), err => err === state.error);
      check(t, state, replace);
      assert.equal(fs.existsSync(dest), false);
      assert.equal(fs.existsSync(lock), false);
      if (!replace) assert.equal(appendJsonlFile(dest, []).written, 0);
    });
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
          const { dir, lock, guard } = cacheFixture(t);
          const file = recovery ? guard : lock;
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
  const root = tempDir(t);
  const dir = path.join(root, 'cache');
  if (process.platform === 'win32') {
    // Other workers can invalidate the shared profile's timestamps before a zero-wait acquire.
    // Keep the private profile active across t.mock.restoreAll() and the fault-free retry.
    t.after(() => {
      t.mock.reset();
      mock.reset();
    });
    bindCoordProfile({ mock }, root);
  }
  const lock = getCacheWipeLockPath(dir, { create: true });
  assert.ok(lock);
  if (process.platform === 'win32') assert.equal(path.dirname(path.dirname(lock)), root);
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
        assert.equal(getCacheWipeLockPath(dir), lock);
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

function noLinks() {
  throw Object.assign(new Error('no links'), { code: 'EXDEV' });
}

// Emulate a native helper which can lose its success response after the move.
function simulateNativeMove(t, file, asyncMove, onMove, timeout = true) {
  const { linkSync } = fs;
  t.mock.method(fs, 'linkSync', (from, to) => to === file ? noLinks() : linkSync(from, to));
  if (asyncMove) t.mock.method(fs.promises, 'link', noLinks);
  const method = asyncMove ? 'execFile' : 'spawnSync';
  const original = childProcess[method];
  t.mock.method(childProcess, method, (cmd, args, opts, ...rest) => {
    const target = opts?.env?.HM_PUBLISH_PATH || args.at(-1);
    if (target !== file) return original(cmd, args, opts, ...rest);
    const source = opts.env.HM_STAGE_PATH || args.at(-2);
    assert.equal(path.dirname(source), path.dirname(file));
    try {
      fs.copyFileSync(source, file, fs.constants.COPYFILE_EXCL);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (asyncMove) return rest[0](err, '');
      return { status: 0, stdout: 'EEXIST' };
    }
    fs.unlinkSync(source);
    onMove();
    if (!timeout) return asyncMove ? rest[0](null, 'OK') : { status: 0, stdout: 'OK' };
    const error = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
    if (asyncMove) return rest[0](error, '');
    return { error, status: null, stdout: '' };
  });
}

for (const acquire of [withCacheWipeLock, withCacheWipeLockAsync]) {
  test(`${acquire.name} recognizes a successful native move after a timeout`, async t => {
    const { dir, lock } = cacheFixture(t);
    const asyncMove = acquire === withCacheWipeLockAsync;
    let pending;
    let moved = false;
    simulateNativeMove(t, lock, asyncMove, () => {
      moved = true;
      if (asyncMove) pending = withCacheWipeLock(dir, () => 'entered', { waitMs: 0, onBusy: reason => reason });
    });
    assert.equal(await acquire(dir, () => 'entered', { waitMs: 0 }), 'entered');
    assert.ok(moved);
    if (asyncMove) assert.match(pending, /active async operation/);
    assert.equal(fs.existsSync(lock), false);
    t.mock.restoreAll();
    assert.equal(withCacheWipeLock(dir, () => 'retry', { waitMs: 0 }), 'retry');
  });
}

test('async publication clears the pending marker on failure and preserves a peer', async t => {
  const { dir, lock } = cacheFixture(t);
  const { linkSync } = fs;
  t.mock.method(fs, 'linkSync', (from, to) => to === lock ? noLinks() : linkSync(from, to));
  t.mock.method(fs.promises, 'link', async () => {
    fs.writeFileSync(lock, 'peer', { mode: 0o600, flag: 'wx' });
    throw Object.assign(new Error('busy'), { code: 'EEXIST' });
  });
  const opts = { waitMs: 0, busyValue: 'busy' };
  assert.equal(await withCacheWipeLockAsync(dir, () => 'entered', opts), 'busy');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'peer');
  t.mock.restoreAll();
  fs.unlinkSync(lock);
  assert.equal(withCacheWipeLock(dir, () => 'retry', opts), 'retry');
});

test('ledger fallback publishes complete bytes without a second exclusive open', t => {
  const dest = path.join(tempDir(t), 'ledger.jsonl');
  const lock = dest + '.lock';
  const { openSync } = fs;
  let moves = 0;
  let publishedPid;
  simulateNativeMove(t, lock, false, () => {
    moves++;
    publishedPid = JSON.parse(fs.readFileSync(lock, 'utf8')).pid;
  });
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (file === lock) assert.ok(flags !== 'wx' && !(flags & fs.constants.O_EXCL));
    return openSync(file, flags, ...args);
  });
  assert.equal(appendJsonlFile(dest, [], { dedupe: false }).written, 0);
  assert.equal(moves, 1);
  assert.equal(publishedPid, process.pid);
  assert.deepEqual(fs.readdirSync(path.dirname(dest)), []);
});

test('ledger guard release retries a transient nonce read failure', t => {
  const dest = path.join(tempDir(t), 'ledger.jsonl');
  const lock = dest + '.lock';
  const guard = lock + '.recover';
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999999 }), { flag: 'wx', mode: 0o600 });
  simulateNativeMove(t, guard, false, () => {}, false);
  const { openSync, rmSync } = fs;
  let releasing = false;
  let reads = 0;
  t.mock.method(fs, 'rmSync', (file, opts) => {
    rmSync(file, opts);
    if (file === lock) releasing = true;
  });
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === guard && releasing && ++reads === 1) throw Object.assign(new Error('read failed'), { code: 'EIO' });
    return openSync(file, ...args);
  });
  assert.equal(appendJsonlFile(dest, [], { dedupe: false }).written, 0);
  assert.equal(fs.existsSync(guard), false);
  assert.equal(reads, 2);
});

for (const duringRelease of [false, true]) {
  test(`a changed ledger nonce on the same inode stops ${duringRelease ? 'guard release' : 'dead-owner recovery'}`, t => {
    const dest = path.join(tempDir(t), 'ledger.jsonl');
    const lock = dest + '.lock';
    const guard = lock + '.recover';
    const dead = JSON.stringify({ pid: 999999999 });
    fs.writeFileSync(lock, dead, { flag: 'wx', mode: 0o600 });
    const { openSync, linkSync } = fs;
    let attempts = 0;
    let recovering = false;
    let changed = false;
    t.mock.method(fs, 'linkSync', (from, to) => {
      if (to === lock && ++attempts === 2) throw new Error('retried');
      return linkSync(from, to);
    });
    simulateNativeMove(t, guard, false, () => {}, false);
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === lock && fs.existsSync(guard)) recovering = true;
      if (file === guard && recovering && !changed && fs.existsSync(lock) !== duringRelease) {
        changed = true;
        fs.writeFileSync(guard, 'x'.repeat(36), { flag: 'w', mode: 0o600 });
      }
      return openSync(file, ...args);
    });
    assert.throws(() => appendJsonlFile(dest, []), /retried/);
    t.mock.restoreAll();
    assert.ok(changed);
    assert.equal(fs.readFileSync(guard, 'utf8'), 'x'.repeat(36));
    if (duringRelease) assert.equal(fs.existsSync(lock), false);
    else assert.equal(fs.readFileSync(lock, 'utf8'), dead);
  });
}

for (const timeout of [false, true]) {
  test(`ledger guard recovery accepts a changed file ID after a native move (timeout=${timeout})`, t => {
    const dest = path.join(tempDir(t), 'ledger.jsonl');
    const lock = dest + '.lock';
    const guard = lock + '.recover';
    fs.writeFileSync(lock, JSON.stringify({ pid: 999999999 }), { flag: 'wx', mode: 0o600 });
    let moved = false;
    simulateNativeMove(t, guard, false, () => { moved = true; }, timeout);
    const { lstatSync } = fs;
    t.mock.method(fs, 'lstatSync', (file, opts) => {
      const st = lstatSync(file, opts);
      if (st && moved && file === guard && opts?.bigint) st.ino += 1n;
      return st;
    });
    assert.equal(appendJsonlFile(dest, [], { dedupe: false }).written, 0);
    assert.ok(moved);
    assert.equal(fs.existsSync(guard), false);
  });
}

test('ledger guard recovery and release complete short reads before checking the nonce', t => {
  const dest = path.join(tempDir(t), 'ledger.jsonl');
  const lock = dest + '.lock';
  const guard = lock + '.recover';
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999999 }), { flag: 'wx', mode: 0o600 });
  const abandoned = JSON.stringify({ pid: 999999999, scope: OWNER_SCOPE, nonce: 'expired' });
  fs.writeFileSync(guard, abandoned, { flag: 'wx', mode: 0o600 });
  const { openSync, readSync } = fs;
  let guardFd;
  const guardOpens = [];
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = openSync(file, ...args);
    if (fd === guardFd) guardFd = undefined;
    if (file === guard) {
      guardFd = fd;
      guardOpens.push(args);
    }
    return fd;
  });
  let shortReads = 0;
  t.mock.method(fs, 'readSync', (fd, buf, offset, length, pos) => {
    if (fd === guardFd && length > 7) {
      shortReads++;
      return readSync(fd, buf, offset, 7, pos);
    }
    return readSync(fd, buf, offset, length, pos);
  });
  assert.equal(appendJsonlFile(dest, [], { dedupe: false }).written, 0);
  assert.ok(shortReads >= 10);
  assert.ok(guardOpens.length > 1);
  for (const [flags, mode] of guardOpens) {
    assert.equal(typeof flags, 'number');
    assert.equal(flags & (fs.constants.O_CREAT | fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_TRUNC), 0);
    assert.equal(mode, 0o600);
  }
  assert.equal(fs.existsSync(guard), false);
  assert.equal(fs.existsSync(guard + '.reclaim1'), false);
});

for (const failures of [1, 2, 5, 6, 10]) {
  const code = failures === 1 ? 'EMFILE' : 'EBUSY';
  test(`native ledger move leaves no guard after ${failures} ${code} nonce read errors`, t => {
    const dest = path.join(tempDir(t), 'ledger.jsonl');
    const lock = dest + '.lock';
    const guard = lock + '.recover';
    fs.writeFileSync(lock, JSON.stringify({ pid: 999999999 }), { flag: 'wx', mode: 0o600 });
    let moves = 0;
    simulateNativeMove(t, guard, false, () => { moves++; }, false);
    const { openSync, unlinkSync } = fs;
    let busy = 0;
    let busyUnlink = false;
    t.mock.method(fs, 'unlinkSync', file => {
      if (file === guard && failures === 5 && !busyUnlink) {
        busyUnlink = true;
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
      return unlinkSync(file);
    });
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === guard && busy < failures) {
        busy++;
        throw Object.assign(new Error('busy'), { code });
      }
      return openSync(file, ...args);
    });
    assert.equal(appendJsonlFile(dest, [], { dedupe: false }).written, 0);
    assert.equal(busy, failures);
    assert.equal(busyUnlink, failures === 5);
    assert.equal(moves, failures < 5 ? 1 : 2);
    assert.equal(fs.existsSync(guard), false);
  });
}

test('ledger retries recovery when the guard is busy after the dead-owner read', t => {
  const dest = path.join(tempDir(t), 'ledger.jsonl');
  const lock = dest + '.lock';
  const guard = lock + '.recover';
  fs.writeFileSync(lock, JSON.stringify({ pid: 999999999 }), { flag: 'wx', mode: 0o600 });
  const { openSync } = fs;
  let recovering = false;
  let busy = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === lock && fs.existsSync(guard)) recovering = true;
    if (file === guard && recovering && !busy) {
      busy = true;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return openSync(file, ...args);
  });
  assert.equal(appendJsonlFile(dest, [], { dedupe: false }).written, 0);
  assert.ok(busy);
  assert.equal(fs.existsSync(guard), false);
});

test('pending native cleanup refuses a replacement and the next move cannot overwrite it', t => {
  const { dir, lock } = cacheFixture(t);
  let moves = 0;
  simulateNativeMove(t, lock, false, () => { moves++; }, false);
  const { openSync } = fs;
  let busy = true;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (busy && file === lock) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return openSync(file, ...args);
  });
  const opts = { waitMs: 0, busyValue: 'busy' };
  assert.equal(withCacheWipeLock(dir, () => 'entered', opts), 'busy');
  busy = false;
  fs.writeFileSync(lock, 'peer', { flag: 'w', mode: 0o600 });
  assert.equal(withCacheWipeLock(dir, () => 'entered', opts), 'busy');
  assert.equal(moves, 1);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'peer');
});

for (const api of ['ledger', 'sync', 'async']) {
  test(`a fresh process recovers a ${api} guard after a native move crosses the deadline`, t => {
    const ledger = api === 'ledger';
    const dest = path.join(tempDir(t), ledger ? 'ledger.jsonl' : 'cache');
    const preload = !ledger && process.platform === 'win32' ? isolateCoordProfile(t) : [];
    const lock = ledger ? dest + '.lock' : getCacheWipeLockPath(dest, { create: true });
    const guard = ledger ? lock + '.recover' : lock.replace(/\.lock$/, '.recover.lock');
    fs.writeFileSync(lock, 'stale', { flag: 'wx', mode: 0o600 });
    if (ledger) fs.writeFileSync(lock, JSON.stringify({ pid: 999999999 }));
    else fs.utimesSync(lock, 1, 1);
    t.after(() => {
      for (const file of [lock, guard, guard + '.reclaim1']) fs.rmSync(file, { force: true });
    });
    const worker = `
      import fs from 'node:fs';
      import childProcess from 'node:child_process';
      import assert from 'node:assert/strict';
      import { appendJsonlFile } from ${JSON.stringify(new URL('../../scripts/lib/fuzz-monkey-ledger.mjs', import.meta.url).href)};
      import { withCacheWipeLock, withCacheWipeLockAsync } from ${JSON.stringify(new URL('../../src/fs-safe.js', import.meta.url).href)};
      const [dest, phase, api, guard] = process.argv.slice(1);
      const opts = { waitMs: 0, busyValue: 'busy' };
      if (phase === 'publish') {
        const { linkSync, openSync } = fs;
        const now = Date.now;
        let moved = false;
        let busy = 0;
        Date.now = () => now() + (moved ? 6000 : 0);
        fs.linkSync = (from, to) => {
          if (to === guard) throw Object.assign(new Error('no links'), { code: 'EXDEV' });
          return linkSync(from, to);
        };
        const spawn = childProcess.spawnSync;
        childProcess.spawnSync = (cmd, args, opts) => {
          if ((opts.env?.HM_PUBLISH_PATH || args.at(-1)) !== guard) return spawn(cmd, args, opts);
          const source = opts.env.HM_STAGE_PATH || args.at(-2);
          fs.copyFileSync(source, guard, fs.constants.COPYFILE_EXCL);
          fs.unlinkSync(source);
          moved = true;
          return { status: 0, stdout: 'OK' };
        };
        fs.openSync = (file, ...args) => {
          if (file === guard && busy < 10) {
            busy++;
            throw Object.assign(new Error('busy'), { code: 'EBUSY' });
          }
          return openSync(file, ...args);
        };
        if (api === 'ledger') assert.throws(() => appendJsonlFile(dest, []), /Timed out waiting for ledger lock/);
        else assert.equal(withCacheWipeLock(dest, () => 'entered', opts), 'busy');
        assert.equal(busy, 10);
        assert.equal(JSON.parse(fs.readFileSync(guard, 'utf8')).pid, process.pid);
      } else if (api === 'ledger') {
        assert.equal(appendJsonlFile(dest, [], { dedupe: false }).written, 0);
      } else {
        const acquire = api === 'sync' ? withCacheWipeLock : withCacheWipeLockAsync;
        assert.equal(await acquire(dest, () => 'entered', opts), 'entered');
      }
    `;
    for (const phase of ['publish', 'recover']) {
      const child = childProcess.spawnSync(process.execPath, [...preload, '--input-type=module', '-e', worker, dest, phase, api, guard],
        { shell: false, encoding: 'utf8', timeout: 20000 });
      assert.equal(child.status, 0, child.stderr);
      assert.equal(fs.existsSync(guard), phase === 'publish');
    }
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(guard + '.reclaim1'), false);
  });
}

for (const live of [true, false]) {
  test(`ledger preserves a ${live ? 'live local' : 'foreign'} recovery guard`, t => {
    const dest = path.join(tempDir(t), 'ledger.jsonl');
    const lock = dest + '.lock';
    const guard = lock + '.recover';
    const record = JSON.stringify({ pid: live ? process.pid : 999999999, scope: live ? OWNER_SCOPE : 'foreign', nonce: 'peer' });
    fs.writeFileSync(lock, JSON.stringify({ pid: 999999999 }), { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(guard, record, { flag: 'wx', mode: 0o600 });
    const { linkSync } = fs;
    let attempts = 0;
    t.mock.method(fs, 'linkSync', (from, to) => {
      if (to === lock && ++attempts === 2) throw new Error('retried');
      return linkSync(from, to);
    });
    assert.throws(() => appendJsonlFile(dest, []), /retried/);
    assert.equal(fs.readFileSync(guard, 'utf8'), record);
    assert.equal(fs.existsSync(lock), true);
  });
}

test('async native move recovery rechecks the selected coordination parent', { skip: process.platform === 'win32' }, async t => {
  const dir = tempDir(t);
  const lock = path.join(dir, 'lock-test.lock');
  let moved = false;
  simulateNativeMove(t, lock, true, () => { moved = true; });
  let selections = 0;
  const result = await runCacheWipeLockAsync({
    validateTargetDirForLock: () => ({ ok: true }),
    computeCacheCoordKey: () => 'test',
    ensureCacheCoordDir: () => ++selections === 1 ? dir : null,
    handleLockUnavailable: (_, reason, code) => code,
    readSmallRecord: file => ({ raw: fs.readFileSync(file, 'utf8').trim() }),
  }, dir, () => 'entered');
  assert.ok(moved);
  assert.equal(selections, 2);
  assert.equal(result, 'STORAGE_UNAVAILABLE');
  assert.equal(fs.existsSync(lock), false);
});

test('a timed-out native reclaim move still serializes ledger recovery', t => {
  const dest = path.join(tempDir(t), 'ledger.jsonl');
  const guard = dest + '.lock.recover';
  const owner = { pid: 999999999, nonce: 'expired', scope: OWNER_SCOPE };
  for (const file of [dest + '.lock', guard]) fs.writeFileSync(file, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
  let moved = false;
  simulateNativeMove(t, guard + '.reclaim1', false, () => { moved = true; });
  assert.equal(appendJsonlFile(dest, [], { dedupe: false }).written, 0);
  assert.ok(moved);
  assert.deepEqual(fs.readdirSync(path.dirname(dest)), []);
});

test('guard inspection uses nonblocking opens and refuses special files', { skip: !fs.constants.O_NONBLOCK }, t => {
  const dest = path.join(tempDir(t), 'ledger.jsonl');
  const guard = dest + '.lock.recover';
  const { openSync, linkSync } = fs;
  fs.writeFileSync(dest + '.lock', '{}', { flag: 'wx', mode: 0o600 });
  fs.mkdirSync(guard);
  let inspected = false;
  let attempts = 0;
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (file === guard) inspected = Boolean(flags & fs.constants.O_NONBLOCK);
    return openSync(file, flags, ...args);
  });
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to === dest + '.lock' && ++attempts === 2) throw new Error('retried');
    if (to === guard) throw Object.assign(new Error('busy'), { code: 'EEXIST' });
    return linkSync(from, to);
  });
  assert.throws(() => appendJsonlFile(dest, []), /retried/);
  assert.ok(inspected);
  assert.ok(fs.lstatSync(guard).isDirectory());
});

test('async native move retries the first draft stat after the move', async t => {
  const { dir, lock } = cacheFixture(t);
  let moved = false;
  let injected = false;
  simulateNativeMove(t, lock, true, () => { moved = true; }, false);
  const { lstatSync } = fs;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (moved && !injected && file.startsWith(lock + '.init.')) {
      injected = true;
      throw Object.assign(new Error('stat failed'), { code: 'EIO' });
    }
    return lstatSync(file, ...args);
  });
  assert.equal(await withCacheWipeLockAsync(dir, () => 'entered'), 'entered');
  assert.ok(injected);
  assert.equal(fs.existsSync(lock), false);
  t.mock.restoreAll();
  assert.equal(withCacheWipeLock(dir, () => 'retry', { waitMs: 0 }), 'retry');
});

for (const acquire of [withCacheWipeLock, withCacheWipeLockAsync]) {
  for (const operation of ['openSync', 'unlinkSync']) {
    test(`${acquire.name} cannot defer abandoned guard removal after ${operation} fails`, async t => {
      const { dir, lock, guard } = cacheFixture(t);
      const next = guard + '.reclaim1';
      t.after(() => fs.rmSync(next, { force: true }));
      const dead = JSON.stringify({ pid: 999999999, nonce: 'dead', scope: OWNER_SCOPE });
      const peer = JSON.stringify({ pid: process.pid, nonce: 'peer', scope: OWNER_SCOPE });
      fs.writeFileSync(guard, dead, { flag: 'wx', mode: 0o600 });
      fs.writeFileSync(lock, 'stale', { flag: 'wx', mode: 0o600 });
      fs.utimesSync(lock, 1, 1);
      const original = fs[operation];
      let faults = 0;
      t.mock.method(fs, operation, (file, ...args) => {
        if (file === guard && fs.existsSync(next)) {
          faults++;
          throw Object.assign(new Error('busy'), { code: 'EMFILE' });
        }
        return original(file, ...args);
      });
      const opts = { waitMs: 0, busyValue: 'busy' };
      const removedStaleLock = operation === 'unlinkSync';
      assert.equal(await acquire(dir, () => 'entered', opts), removedStaleLock ? 'entered' : 'busy');
      t.mock.restoreAll();
      assert.ok(faults >= (removedStaleLock ? 1 : 2));
      if (removedStaleLock) {
        // Re-enter recovery after the failed guard unlink, with a peer holding the next claim.
        fs.writeFileSync(lock, 'stale', { flag: 'wx', mode: 0o600 });
        fs.utimesSync(lock, 1, 1);
      }
      assert.doesNotThrow(() => fs.writeFileSync(next, peer, { flag: 'wx', mode: 0o600 }),
        'the async or sync claimant must release its own guard');
      assert.equal(await acquire(dir, () => 'entered', opts), 'busy');
      assert.equal(fs.readFileSync(guard, 'utf8'), dead);
      assert.equal(fs.readFileSync(next, 'utf8'), peer);
      fs.unlinkSync(next);
      assert.equal(await acquire(dir, () => 'retry', opts), 'retry');
    });
  }
}

for (const acquire of [withCacheWipeLock, withCacheWipeLockAsync]) {
  test(`${acquire.name} leaves the base guard intact when a peer claims an intermediate generation`, async t => {
    const { dir, lock, guard } = cacheFixture(t);
    const first = guard + '.reclaim1';
    const second = guard + '.reclaim2';
    t.after(() => {
      for (const file of [first, second]) fs.rmSync(file, { force: true });
    });
    const dead = JSON.stringify({ pid: 999999999, nonce: 'dead', scope: OWNER_SCOPE });
    const peer = JSON.stringify({ pid: process.pid, nonce: 'peer', scope: OWNER_SCOPE });
    for (const file of [guard, first]) fs.writeFileSync(file, dead, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(lock, 'stale', { flag: 'wx', mode: 0o600 });
    fs.utimesSync(lock, 1, 1);
    const { linkSync } = fs;
    t.mock.method(fs, 'linkSync', (from, to) => {
      if (to === second) {
        // Another reclaimer retired only the first generation. A live peer took its place.
        fs.unlinkSync(first);
        fs.writeFileSync(first, peer, { flag: 'wx', mode: 0o600 });
      }
      return linkSync(from, to);
    });
    const opts = { waitMs: 0, busyValue: 'busy' };
    assert.equal(await acquire(dir, () => 'entered', opts), 'busy');
    assert.equal(fs.readFileSync(first, 'utf8'), peer);
    assert.equal(fs.existsSync(second), false);
    assert.equal(fs.readFileSync(guard, 'utf8'), dead);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'stale');
  });
}

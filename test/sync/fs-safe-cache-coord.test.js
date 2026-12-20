import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { pathToFileURL } from 'node:url';
import { getCacheWipeLockPath, readCacheWipeMarker, withCacheWipeLock, writeCacheWipeMarker } from '../../src/fs-safe.js';
import {
  clearWindowsCoordParentCache,
  hasFreshWindowsCoordParentCache,
  runWithActiveWindowsCoordParent,
  windowsCoordParent,
} from '../../src/windows-coord-parent.js';
import { resolveTrustedSystem32Exe } from '../../src/remote/win-security.js';
import { pinSharedAncestorTimes } from '../helpers/coord-ancestors.js';
import { rmTemp } from '../helpers/rm-temp.js';

// Mode bits and getuid()-based ownership checks only apply on POSIX, and root ignores 0o500.
const windows = process.platform === 'win32';
const skip = windows || process.getuid?.() === 0
  ? 'needs POSIX permissions and a non-root user'
  : false;
const coordName = `.hm-coord-${process.getuid?.() ?? 'user'}`;

/** Run `fn` with HOME and TMPDIR pointed at `home` and `tmp`, restoring them afterwards. */
function withEnv(home, tmp, fn) {
  const dirs = { HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  const saved = {};
  for (const [key, value] of Object.entries(dirs)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function setup(t) {
  const base = windows ? os.userInfo().homedir : os.tmpdir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(base, 'hm-826-')));
  t.after(() => {
    for (const d of ['parent', 'home']) {
      try { fs.chmodSync(path.join(root, d), 0o700); } catch { /* already gone */ }
    }
    rmTemp(root);
  });
  const dirs = {};
  for (const d of ['parent', 'home', 'tmp']) {
    dirs[d] = path.join(root, d);
    fs.mkdirSync(dirs[d], { mode: 0o700 });
  }
  if (!windows) fs.chmodSync(dirs.tmp, 0o1777); // shared, like /tmp
  return { root, ...dirs, target: path.join(dirs.parent, 'cache') };
}

describe('fs-safe-cache-coord', () => {
test('no trusted parent is writable: lock path and marker writer return null, tmpdir stays untouched', { skip }, t => {
  const s = setup(t);
  fs.chmodSync(s.parent, 0o500);
  fs.chmodSync(s.home, 0o500);
  withEnv(s.home, s.tmp, () => {
    assert.equal(getCacheWipeLockPath(s.target, { create: true }), null);
    assert.equal(writeCacheWipeMarker(s.target), null);
  });
  assert.deepEqual(fs.readdirSync(s.tmp), []);
});

test('an unwritable parent falls back to the home directory, not tmpdir', { skip }, t => {
  const s = setup(t);
  fs.chmodSync(s.parent, 0o500);
  withEnv(s.home, s.tmp, () => {
    const lock = getCacheWipeLockPath(s.target, { create: true });
    assert.equal(path.dirname(lock), path.join(s.home, coordName));
    const marker = writeCacheWipeMarker(s.target);
    assert.ok(marker);
    assert.equal(readCacheWipeMarker(s.target), marker);
  });
  assert.deepEqual(fs.readdirSync(s.tmp), []);
});

test('a hostile pre-created coordination directory in tmpdir is never read or created into', { skip }, t => {
  const s = setup(t);
  withEnv(s.home, s.tmp, () => assert.ok(writeCacheWipeMarker(s.target)));
  const planted = path.join(s.parent, coordName);
  fs.renameSync(planted, path.join(s.tmp, coordName));
  withEnv(s.home, s.tmp, () => {
    assert.equal(readCacheWipeMarker(s.target), null);
  });
  fs.chmodSync(s.parent, 0o500);
  fs.chmodSync(s.home, 0o500);
  withEnv(s.home, s.tmp, () => {
    assert.equal(writeCacheWipeMarker(s.target), null);
  });
});

test('reader and writer agree on the same trusted parent', t => {
  const s = setup(t);
  t.mock.method(os, 'userInfo', () => ({ homedir: s.home }));
  withEnv(s.home, s.tmp, () => {
    const marker = writeCacheWipeMarker(s.target);
    assert.ok(marker);
    assert.equal(readCacheWipeMarker(s.target), marker);
  });
});

test('a shared world-writable parent or home is skipped whatever TMPDIR says', { skip }, t => {
  const s = setup(t);
  fs.chmodSync(s.home, 0o500);
  const direct = path.join(s.tmp, 'cache');
  withEnv(s.home, s.tmp, () => {
    assert.equal(getCacheWipeLockPath(direct, { create: true }), null);
    assert.equal(writeCacheWipeMarker(direct), null);
  });
  fs.chmodSync(s.parent, 0o500);
  withEnv(s.tmp, s.tmp, () => {
    assert.equal(getCacheWipeLockPath(s.target, { create: true }), null);
  });
  assert.deepEqual(fs.readdirSync(s.tmp), []);
});

test('the lock path does not change with the process temp directory', t => {
  const s = setup(t);
  t.mock.method(os, 'userInfo', () => ({ homedir: s.home }));
  const other = path.join(s.tmp, 'job');
  fs.mkdirSync(other);
  const lockA = withEnv(s.home, s.tmp, () => getCacheWipeLockPath(s.target, { create: true }));
  const lockB = withEnv(s.home, other, () => getCacheWipeLockPath(s.target, { create: true }));
  assert.ok(lockA);
  assert.equal(lockA, lockB);
  const missing = path.join(s.tmp, 'absent');
  const lockC = withEnv(s.home, missing, () => getCacheWipeLockPath(s.target, { create: true }));
  assert.equal(lockC, lockA);
});

test('storage unavailable blocks the locked operation and ignores an old temp marker', t => {
  const s = setup(t);
  t.mock.method(os, 'userInfo', () => ({ homedir: s.home }));
  withEnv(s.home, s.tmp, () => {
    const lock = getCacheWipeLockPath(s.target, { create: true });
    assert.ok(lock);
    assert.ok(writeCacheWipeMarker(s.target));
    const planted = path.join(s.tmp, coordName);
    fs.renameSync(path.dirname(lock), planted);
    const before = fs.readdirSync(planted);
    // PowerShell, started with the redirected profile variables, can create AppData in the fake home.
    fs.rmSync(s.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmdirSync(s.parent);
    fs.writeFileSync(s.parent, '');
    assert.equal(readCacheWipeMarker(s.target), null);
    assert.equal(getCacheWipeLockPath(s.target, { create: true }), null);
    assert.equal(writeCacheWipeMarker(s.target), null);
    let ran = false;
    const reason = withCacheWipeLock(path.join(s.tmp, 'cache'), () => { ran = true; }, {
      onError: (_reason, code) => code,
    });
    assert.equal(ran, false);
    assert.equal(reason, 'STORAGE_UNAVAILABLE');
    assert.equal(fs.existsSync(s.home), false);
    assert.deepEqual(fs.readdirSync(planted), before);
  });
});

test('POSIX rejects replaceable ancestors and only creates below a trusted parent', { skip: windows }, t => {
  const s = setup(t);
  const nested = path.join(s.parent, 'one', 'two');
  const target = path.join(nested, 'cache');
  withEnv(s.home, s.tmp, () => {
    assert.equal(getCacheWipeLockPath(target), null);
    assert.equal(fs.existsSync(nested), false);
    assert.ok(writeCacheWipeMarker(target));
    assert.equal(fs.statSync(nested).mode & 0o077, 0);
    fs.chmodSync(s.parent, 0o770);
    assert.equal(readCacheWipeMarker(target), null);
    const lock = getCacheWipeLockPath(target, { create: true });
    assert.equal(path.dirname(lock), path.join(s.home, coordName));

    const alias = path.join(s.parent, 'alias');
    fs.symlinkSync(s.home, alias);
    const absent = path.join(alias, 'absent');
    assert.ok(writeCacheWipeMarker(path.join(absent, 'cache')));
    assert.equal(fs.existsSync(absent), false);
    assert.ok(writeCacheWipeMarker(path.join(s.tmp, 'predictable', 'cache')));
    assert.deepEqual(fs.readdirSync(s.tmp), []);
  });
});

test('Windows uses the OS profile when the cache parent and environment name writable locations', { skip: !windows }, t => {
  const s = setup(t);
  let profile = s.home;
  t.mock.method(os, 'userInfo', () => ({ homedir: profile }));
  withEnv(s.tmp, s.tmp, () => {
    // Surface the native ACL error if the runner rejects this newly created private profile.
    assert.equal(windowsCoordParent(coordName, true), profile);
    const lock = getCacheWipeLockPath(s.target, { create: true });
    assert.equal(path.dirname(lock), path.join(profile, coordName));
    const epoch = writeCacheWipeMarker(s.target);
    assert.ok(epoch);
    assert.equal(readCacheWipeMarker(s.target), epoch);
    assert.deepEqual(fs.readdirSync(s.parent), []);
    // PowerShell, started with the redirected profile variables, creates AppData in the fake profile.
    assert.deepEqual(fs.readdirSync(s.tmp).filter(n => n !== 'AppData'), []);
    const alias = path.join(s.parent, 'redirected');
    fs.symlinkSync(profile, alias, 'junction');
    profile = alias;
    assert.equal(readCacheWipeMarker(s.target), null);
    assert.equal(writeCacheWipeMarker(s.target), null);
    fs.mkdirSync(path.join(s.home, 'nested'));
    profile = path.join(alias, 'nested');
    assert.equal(writeCacheWipeMarker(s.target), null);
  });
});

test('Windows checks the ancestry of short profile names and returns the canonical lock path', { skip: !windows }, t => {
  const s = setup(t);
  const long = path.join(s.home, 'LongAccountProfileName');
  fs.mkdirSync(long);
  const cmd = resolveTrustedSystem32Exe('cmd.exe');
  const short = execFileSync(cmd, ['/d', '/u', '/c', 'for %I in (LongAccountProfileName) do @echo %~sI'], {
    cwd: s.home, shell: false, windowsHide: true, timeout: 5000,
  }).toString('utf16le').trim();
  if (short.toLowerCase() === long.toLowerCase()) return t.skip('8.3 names are disabled on this volume');
  t.mock.method(os, 'userInfo', () => ({ homedir: short }));
  assert.equal(getCacheWipeLockPath(s.target), null);
  assert.equal(fs.existsSync(path.join(long, coordName)), false);
  assert.equal(path.dirname(getCacheWipeLockPath(s.target, { create: true })), path.join(long, coordName));
  assert.ok(writeCacheWipeMarker(s.target));
  assert.ok(readCacheWipeMarker(s.target));
});

test('POSIX treats a foreign-owned ancestor as unavailable even with mode 0700', { skip: windows }, t => {
  const s = setup(t);
  const nested = path.join(s.parent, 'owned');
  fs.mkdirSync(nested, { mode: 0o700 });
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (dir, ...args) => {
    const st = lstat(dir, ...args);
    if (dir === s.parent) st.uid = process.getuid() + 1;
    return st;
  });
  withEnv(s.home, s.tmp, () => {
    const target = path.join(nested, 'cache');
    const lock = getCacheWipeLockPath(target, { create: true });
    assert.equal(path.dirname(lock), path.join(s.home, coordName));
    assert.deepEqual(fs.readdirSync(nested), []);
  });
});

test('Windows rejects a writable ACL on the coordination directory, profile, or an ancestor', { skip: !windows }, t => {
  const s = setup(t);
  let profile = s.home;
  t.mock.method(os, 'userInfo', () => ({ homedir: profile }));
  const grant = (dir, right) => execFileSync(resolveTrustedSystem32Exe('icacls.exe'), [
    dir, '/grant', `*S-1-1-0:${right}`,
  ], { shell: false, windowsHide: true, timeout: 5000 });
  withEnv(s.tmp, s.tmp, () => {
    assert.ok(writeCacheWipeMarker(s.target));
    const entry = path.join(s.home, coordName);
    grant(entry, '(WD)');
    assert.equal(readCacheWipeMarker(s.target), null);
    assert.equal(writeCacheWipeMarker(s.target), null);
    rmTemp(entry);
    grant(s.home, '(AD)');
    assert.equal(getCacheWipeLockPath(s.target, { create: true }), null);
    assert.deepEqual(fs.readdirSync(s.home), []);
    const nested = path.join(s.home, 'nested');
    fs.mkdirSync(nested);
    profile = nested;
    grant(s.home, '(DC)');
    assert.equal(writeCacheWipeMarker(s.target), null);
    assert.deepEqual(fs.readdirSync(nested), []);
  });
});

test('an available POSIX parent works when a container UID has no home', { skip: windows }, t => {
  const s = setup(t);
  t.mock.method(os, 'homedir', () => { throw new Error('no account home'); });
  const epoch = writeCacheWipeMarker(s.target);
  assert.ok(epoch);
  assert.equal(readCacheWipeMarker(s.target), epoch);
});

test('windowsCoordParent rejects a missing, non-directory, or symlinked profile before spawning PowerShell', t => {
  const s = setup(t);
  let profile = path.join(s.home, 'missing');
  t.mock.method(os, 'userInfo', () => ({ homedir: profile }));
  assert.equal(windowsCoordParent(coordName, true), null);
  assert.equal(fs.existsSync(profile), false);
  profile = path.join(s.home, 'file');
  fs.writeFileSync(profile, '');
  assert.equal(windowsCoordParent(coordName, true), null);
  profile = path.join(s.home, 'link');
  fs.symlinkSync(s.parent, profile, windows ? 'junction' : 'dir');
  assert.equal(windowsCoordParent(coordName, true), null);
});

test('runWithActiveWindowsCoordParent reuses validated parent without spawning PowerShell and fails closed on drift', t => {
  const s = setup(t);
  pinSharedAncestorTimes(t, s.root);
  const entry = path.join(s.home, coordName);
  fs.mkdirSync(entry, { mode: 0o700 });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.home }));
  const runPowerShell = t.mock.fn(() => new Map());
  const readParent = () => windowsCoordParent(coordName, false, { runPowerShell });

  assert.equal(runWithActiveWindowsCoordParent(s.home, s.home, readParent, entry), s.home);
  assert.equal(runPowerShell.mock.callCount(), 0);

  // Removing or symlinking the coord dir invalidates reuse.
  rmTemp(entry);
  assert.equal(runWithActiveWindowsCoordParent(s.home, s.home, readParent, entry), null);
  fs.symlinkSync(s.parent, entry, windows ? 'junction' : 'dir');
  assert.equal(runWithActiveWindowsCoordParent(s.home, s.home, readParent, entry), null);
  assert.equal(runPowerShell.mock.callCount(), 0);
  rmTemp(entry);
  fs.mkdirSync(entry, { mode: 0o700 });

  // Always pops the active scope when fn throws.
  assert.throws(() => runWithActiveWindowsCoordParent(s.home, s.home, () => { throw new Error('boom'); }, entry), /boom/);
  assert.equal(readParent(), null);
  assert.equal(runPowerShell.mock.callCount(), 1);
});

test('concurrent processes serialize cleanly through withCacheWipeLock with nested marker reads and writes', async t => {
  const s = setup(t);
  fs.mkdirSync(s.target, { recursive: true });
  const fsSafeUrl = pathToFileURL(path.resolve('src/fs-safe.js')).href;
  const script = `
    import { hasCacheWipeOccurred, readCacheWipeMarker, withCacheWipeLock, writeCacheWipeMarker } from ${JSON.stringify(fsSafeUrl)};
    const target = process.argv[1];
    const start = readCacheWipeMarker(target);
    const res = withCacheWipeLock(target, () => {
      hasCacheWipeOccurred(target, start);
      const token = writeCacheWipeMarker(target);
      const after = readCacheWipeMarker(target);
      return { ok: Boolean(token && after === token) };
    }, { onBusy: (r) => ({ ok: false, busy: r }), onError: (r, c) => ({ ok: false, error: r, code: c }) });
    process.stdout.write(JSON.stringify(res));
  `;
  const runWorker = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, s.target], {
      env: { ...process.env, HOME: s.home, USERPROFILE: s.home, TMPDIR: s.tmp, TMP: s.tmp, TEMP: s.tmp },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, out, err }));
  });

  const results = await Promise.all([runWorker(), runWorker(), runWorker(), runWorker()]);
  for (const r of results) {
    assert.equal(r.code, 0, `worker exited ${r.code}: ${r.err}`);
    assert.deepEqual(JSON.parse(r.out), { ok: true }, `unexpected worker result: ${r.out}`);
  }
});

test('Windows repeated withCacheWipeLock reuses persistent verifier and fails closed on ACL weakening', { skip: !windows }, t => {
  const s = setup(t);
  pinSharedAncestorTimes(t, s.root);
  clearWindowsCoordParentCache();
  t.after(() => clearWindowsCoordParentCache());
  fs.mkdirSync(s.target, { recursive: true });
  t.mock.method(os, 'userInfo', () => ({ homedir: s.home }));
  const entry = path.join(s.home, coordName);
  fs.mkdirSync(entry, { mode: 0o700 });

  // Unchanged directory populates and reuses the strict stat cache cleanly.
  assert.equal(windowsCoordParent(coordName, true), s.home);
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true), true);
  assert.equal(windowsCoordParent(coordName, true), s.home);

  // Repeated withCacheWipeLock calls succeed through the persistent verifier helper without
  // per-call PowerShell process startup, even as lockfile creation/unlink updates entry timestamps.
  assert.equal(withCacheWipeLock(s.target, () => 'first'), 'first');
  for (let i = 0; i < 3; i++) {
    assert.equal(withCacheWipeLock(s.target, () => `hit-${i}`), `hit-${i}`);
  }

  // Re-establish a fresh cache entry immediately before weakening the ACL on entry so this
  // explicitly verifies an ACL-only change invalidates a fresh cache entry on NTFS.
  assert.equal(windowsCoordParent(coordName, true), s.home);
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true), true);

  // Weakening ACL on entry must invalidate the fresh cache and fail closed immediately.
  execFileSync(resolveTrustedSystem32Exe('icacls.exe'), [entry, '/grant', '*S-1-1-0:(WD)'], {
    shell: false,
    windowsHide: true,
    timeout: 5000,
  });
  let ranAfterAcl = false;
  const code = withCacheWipeLock(
    s.target,
    () => { ranAfterAcl = true; },
    { onError: (_r, c) => c }
  );
  assert.equal(ranAfterAcl, false);
  assert.equal(code, 'STORAGE_UNAVAILABLE');
  assert.equal(hasFreshWindowsCoordParentCache(coordName, true), false);
});
});

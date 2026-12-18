import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { removeVerifiedEntry } from '../../src/remove-verified-entry.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../../src/win-system-root.js';
import { rmTemp } from '../helpers/rm-temp.js';

const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

function probeNativeMove(dir) {
  const probe = (cmd, args, opts = {}) => childProcess.spawnSync(cmd, args, {
    cwd: dir, env: {}, shell: false, stdio: 'ignore', timeout: 15_000, ...opts,
  }).status === 0;
  if (process.platform === 'linux') {
    return probe('/usr/bin/python3', ['-I', '-S', '-c',
      "import ctypes, sys; sys.exit(ctypes.CDLL(None).renameat2(-100, b'source', -100, b'target', 1) != 0)"]);
  }
  if (process.platform === 'darwin') {
    return probe('/usr/bin/ruby', ['--disable=gems', '-rfiddle/import', '-e',
      `module Lib
  extend Fiddle::Importer
  dlload Fiddle::Handle::DEFAULT
  extern 'int renamex_np(char*, char*, int)'
end
exit(Lib.renamex_np('source', 'target', 4).zero?)`]);
  }
  if (process.platform === 'win32') {
    const root = resolveAuthoritativeWindowsSystemRoot();
    if (!root) return false;
    const exe = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return probe(exe, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference = 'Stop'; [IO.File]::Move($env:HM_PROBE_SOURCE, $env:HM_PROBE_TARGET)"],
    { cwd: path.dirname(exe), env: { SystemRoot: root, windir: root,
      HM_PROBE_SOURCE: path.join(dir, 'source'), HM_PROBE_TARGET: path.join(dir, 'target') } });
  }
  return false;
}

function supportsNativeMove() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-probe-1094-'));
  try {
    fs.writeFileSync(path.join(dir, 'source'), 'probe', { mode: 0o600, flag: 'wx' });
    return probeNativeMove(dir) && !fs.existsSync(path.join(dir, 'source')) &&
      fs.readFileSync(path.join(dir, 'target'), 'utf8') === 'probe';
  } finally {
    rmTemp(dir);
  }
}

function supportsHardLinks() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-probe-link-1094-'));
  try {
    const src = path.join(dir, 'source');
    const dst = path.join(dir, 'link');
    fs.writeFileSync(src, 'probe', { mode: 0o600, flag: 'wx' });
    fs.linkSync(src, dst);
    return fs.existsSync(dst);
  } catch {
    return false;
  } finally {
    rmTemp(dir);
  }
}

function supportsSymlinks() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-probe-symlink-1094-'));
  try {
    const target = path.join(dir, 'target');
    const link = path.join(dir, 'link');
    fs.mkdirSync(target);
    fs.symlinkSync(target, link, directoryLink);
    return fs.lstatSync(link).isSymbolicLink();
  } catch {
    return false;
  } finally {
    rmTemp(dir);
  }
}

const nativeMove = supportsNativeMove();
const needsNativeMove = nativeMove ? false : 'the system helper or its no-replace operation is unavailable';
const needsHardLinks = supportsHardLinks() ? false : 'the fixture volume does not support hard links';
const needsSymlinks = supportsSymlinks() ? false : 'the fixture volume does not support symbolic links';
const helperSelectable = process.platform === 'linux' || process.platform === 'darwin' ||
  (process.platform === 'win32' && Boolean(resolveAuthoritativeWindowsSystemRoot()));

function makeFixture(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-remove-verified-1094-')));
  t.after(() => rmTemp(dir));
  return dir;
}

function linkError(code) {
  return () => {
    throw Object.assign(new Error(`Hard links unavailable (${code})`), { code });
  };
}

for (const code of ['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV']) {
  test(`#1094: verified removal succeeds when linkSync throws ${code}`, (t) => {
    const dir = makeFixture(t);
    const target = path.join(dir, 'entry.txt');
    fs.writeFileSync(target, 'verified-payload', { mode: 0o600 });

    const linkMock = t.mock.method(fs, 'linkSync', linkError(code));
    let seenHeld = null;
    const res = removeVerifiedEntry(target, (heldPath) => {
      seenHeld = heldPath;
      assert.equal(fs.existsSync(target), false, 'entry must be moved aside before verification');
      assert.ok(path.basename(path.dirname(heldPath)).startsWith('.hm-restore-'));
      return fs.readFileSync(heldPath, 'utf8') === 'verified-payload';
    });

    assert.deepEqual(res, { ok: true });
    assert.ok(seenHeld, 'verifyMoved must be called on the moved entry');
    assert.equal(linkMock.mock.callCount(), 0, 'happy-path verified removal should not probe linkSync');
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.readdirSync(dir), []);
  });
}

test('#1094: hard-link-capable conflict recovery restores unoccupied file without native helper', {
  skip: needsHardLinks,
}, (t) => {
  const dir = makeFixture(t);
  const target = path.join(dir, 'entry.txt');
  fs.writeFileSync(target, 'original-content', { mode: 0o600 });

  const spawnMock = t.mock.method(childProcess, 'spawnSync', () => {
    throw new Error('native helper should not be invoked when linkSync succeeds');
  });
  const res = removeVerifiedEntry(target, (heldPath) => {
    assert.equal(fs.readFileSync(heldPath, 'utf8'), 'original-content');
    return false;
  });

  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(res.error, 'Removal stopped. The original path retains the captured entry.');
  assert.equal(spawnMock.mock.callCount(), 0);
  assert.equal(fs.readFileSync(target, 'utf8'), 'original-content');
  assert.deepEqual(fs.readdirSync(dir), ['entry.txt']);
});

test('#1094: hard-link-capable conflict recovery preserves concurrent replacement and captured entry', {
  skip: needsHardLinks,
}, (t) => {
  const dir = makeFixture(t);
  const target = path.join(dir, 'entry.txt');
  fs.writeFileSync(target, 'captured-original', { mode: 0o600 });

  const spawnMock = t.mock.method(childProcess, 'spawnSync', () => {
    throw new Error('native helper must not run when linkSync fails with EEXIST');
  });
  const res = removeVerifiedEntry(target, () => {
    fs.writeFileSync(target, 'concurrent-replacement', { mode: 0o600 });
    return false;
  });

  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(spawnMock.mock.callCount(), 0);
  assert.equal(fs.readFileSync(target, 'utf8'), 'concurrent-replacement');
  const stageDirs = fs.readdirSync(dir).filter((name) => name.startsWith('.hm-restore-'));
  assert.equal(stageDirs.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, stageDirs[0], 'original'), 'utf8'), 'captured-original');
  assert.ok(res.error.includes(`${stageDirs[0]}/original`), res.error);
});

for (const code of ['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV']) {
  test(`#1094: conflict recovery falls back to publishNoReplace when linkSync throws ${code}`, {
    skip: needsNativeMove,
  }, (t) => {
    const dir = makeFixture(t);
    const target = path.join(dir, 'entry.txt');
    fs.writeFileSync(target, 'restored-without-hardlinks', { mode: 0o600 });

    t.mock.method(fs, 'linkSync', linkError(code));
    const res = removeVerifiedEntry(target, (heldPath) => {
      assert.equal(fs.readFileSync(heldPath, 'utf8'), 'restored-without-hardlinks');
      return false;
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'ECONFLICT');
    assert.equal(res.error, 'Removal stopped. The original path retains the captured entry.');
    assert.equal(fs.readFileSync(target, 'utf8'), 'restored-without-hardlinks');
    assert.deepEqual(fs.readdirSync(dir), ['entry.txt']);
  });
}

test('#1094: conflict recovery without hard links never overwrites a concurrent replacement', {
  skip: needsNativeMove,
}, (t) => {
  const dir = makeFixture(t);
  const target = path.join(dir, 'entry.txt');
  fs.writeFileSync(target, 'first-captured', { mode: 0o600 });

  t.mock.method(fs, 'linkSync', linkError('ENOTSUP'));
  const res = removeVerifiedEntry(target, () => {
    fs.writeFileSync(target, 'later-concurrent-write', { mode: 0o600 });
    return false;
  });

  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(target, 'utf8'), 'later-concurrent-write');
  const stageDirs = fs.readdirSync(dir).filter((name) => name.startsWith('.hm-restore-'));
  assert.equal(stageDirs.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, stageDirs[0], 'original'), 'utf8'), 'first-captured');
  assert.ok(res.error.includes(`${stageDirs[0]}/original`), res.error);
});

test('#1094: conflict preserves captured entry and returns ECONFLICT when both linkSync and native move return ENOTSUP', (t) => {
  const dir = makeFixture(t);
  const target = path.join(dir, 'entry.txt');
  fs.writeFileSync(target, 'preserved-in-stage', { mode: 0o600 });

  t.mock.method(fs, 'linkSync', linkError('ENOTSUP'));
  const spawnMock = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: 'ENOTSUP\n' }));
  const res = removeVerifiedEntry(target, () => false);

  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  if (helperSelectable) assert.equal(spawnMock.mock.callCount(), 1);
  assert.equal(fs.existsSync(target), false);
  const stageDirs = fs.readdirSync(dir).filter((name) => name.startsWith('.hm-restore-'));
  assert.equal(stageDirs.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, stageDirs[0], 'original'), 'utf8'), 'preserved-in-stage');
  assert.ok(res.error.includes(`${stageDirs[0]}/original`), res.error);
});

test('#1094: conflict preserves concurrent replacement when both linkSync and native move return ENOTSUP', (t) => {
  const dir = makeFixture(t);
  const target = path.join(dir, 'entry.txt');
  fs.writeFileSync(target, 'captured-before-race', { mode: 0o600 });

  t.mock.method(fs, 'linkSync', linkError('ENOTSUP'));
  t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: 'ENOTSUP\n' }));
  const res = removeVerifiedEntry(target, () => {
    fs.writeFileSync(target, 'concurrent-winner', { mode: 0o600 });
    return false;
  });

  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(target, 'utf8'), 'concurrent-winner');
  const stageDirs = fs.readdirSync(dir).filter((name) => name.startsWith('.hm-restore-'));
  assert.equal(stageDirs.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, stageDirs[0], 'original'), 'utf8'), 'captured-before-race');
});

test('#1094: interrupted native move that already moved held cleans up stage dir and reports restored path', {
  skip: helperSelectable ? false : 'no native move helper selectable on this platform',
}, (t) => {
  const dir = makeFixture(t);
  const target = path.join(dir, 'entry.txt');
  fs.writeFileSync(target, 'moved-before-exit', { mode: 0o600 });

  t.mock.method(fs, 'linkSync', linkError('ENOTSUP'));
  let capturedHeld = null;
  t.mock.method(childProcess, 'spawnSync', () => {
    // Simulate helper completing the atomic rename before crashing without printing OK.
    fs.renameSync(capturedHeld, target);
    return { status: 1, stdout: '' };
  });

  const res = removeVerifiedEntry(target, (heldPath) => {
    capturedHeld = heldPath;
    return false;
  });

  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(res.error, 'Removal stopped. The original path retains the captured entry.');
  assert.equal(fs.readFileSync(target, 'utf8'), 'moved-before-exit');
  assert.deepEqual(fs.readdirSync(dir), ['entry.txt']);
});

test('#1094: interrupted native move when parent dir moved returns ECONFLICT without claiming a known path', {
  skip: helperSelectable ? false : 'no native move helper selectable on this platform',
}, (t) => {
  const outer = makeFixture(t);
  const parent = path.join(outer, 'work');
  const relocated = path.join(outer, 'work-renamed');
  fs.mkdirSync(parent);
  const target = path.join(parent, 'entry.txt');
  fs.writeFileSync(target, 'still-under-renamed-parent', { mode: 0o600 });

  t.mock.method(fs, 'linkSync', linkError('ENOTSUP'));
  t.mock.method(childProcess, 'spawnSync', () => {
    // Another process renames the parent directory during recovery, so the helper fails.
    fs.renameSync(parent, relocated);
    return { status: 1, stdout: '' };
  });

  const res = removeVerifiedEntry(target, () => false);

  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(res.error, 'Removal stopped. Could not verify the location of the captured entry.');
  const stageDirs = fs.readdirSync(relocated).filter((name) => name.startsWith('.hm-restore-'));
  assert.equal(stageDirs.length, 1);
  assert.equal(fs.readFileSync(path.join(relocated, stageDirs[0], 'original'), 'utf8'), 'still-under-renamed-parent');
});

test('#1094: non-hardlink-unavailable linkSync failure (EIO) skips native fallback and preserves entry', (t) => {
  const dir = makeFixture(t);
  const target = path.join(dir, 'entry.txt');
  fs.writeFileSync(target, 'keep-safe', { mode: 0o600 });

  t.mock.method(fs, 'linkSync', linkError('EIO'));
  const spawnMock = t.mock.method(childProcess, 'spawnSync', () => {
    throw new Error('native fallback must not run for EIO');
  });
  const res = removeVerifiedEntry(target, () => false);

  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(spawnMock.mock.callCount(), 0);
  const stageDirs = fs.readdirSync(dir).filter((name) => name.startsWith('.hm-restore-'));
  assert.equal(stageDirs.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, stageDirs[0], 'original'), 'utf8'), 'keep-safe');
});

test('#1094: POSIX refuses capture when staging directory is writable by other users or owned by another uid', {
  skip: process.platform === 'win32' ? 'POSIX permission model only' : false,
}, (t) => {
  const realLstat = fs.lstatSync;
  const selfUid = typeof process.geteuid === 'function' ? process.geteuid() : 0;

  for (const [label, patch] of [
    ['world-writable 0777', (st) => ({ mode: (st.mode & ~0o777) | 0o777 })],
    ['group-writable 0770', (st) => ({ mode: (st.mode & ~0o777) | 0o770 })],
    ['foreign uid', () => ({ uid: selfUid + 1 })],
  ]) {
    const dir = makeFixture(t);
    const target = path.join(dir, 'entry.txt');
    fs.writeFileSync(target, 'must-not-capture', { mode: 0o600 });

    const mock = t.mock.method(fs, 'lstatSync', (p, ...rest) => {
      const st = realLstat(p, ...rest);
      if (st && typeof p === 'string' && path.basename(p).startsWith('.hm-restore-')) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, patch(st));
      }
      return st;
    });
    try {
      let verifyCalled = false;
      const res = removeVerifiedEntry(target, () => {
        verifyCalled = true;
        return true;
      });
      assert.equal(res.ok, false, label);
      assert.equal(res.code, 'EUNSAFE', label);
      assert.equal(verifyCalled, false, `${label}: must not move or verify`);
      assert.equal(fs.readFileSync(target, 'utf8'), 'must-not-capture', label);
      assert.deepEqual(fs.readdirSync(dir), ['entry.txt'], label);
    } finally {
      mock.mock.restore();
    }
  }

  // Standard single-user exFAT/udisks2 mount mask (0755 owned by current user) remains allowed.
  const dir = makeFixture(t);
  const target = path.join(dir, 'entry.txt');
  fs.writeFileSync(target, 'single-user-exfat', { mode: 0o600 });
  t.mock.method(fs, 'linkSync', linkError('ENOTSUP'));
  t.mock.method(fs, 'lstatSync', (p, ...rest) => {
    const st = realLstat(p, ...rest);
    if (st && typeof p === 'string' && path.basename(p).startsWith('.hm-restore-')) {
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        uid: selfUid,
        mode: (st.mode & ~0o777) | 0o755,
      });
    }
    return st;
  });
  const ok = removeVerifiedEntry(target, (heldPath) => fs.readFileSync(heldPath, 'utf8') === 'single-user-exfat');
  assert.deepEqual(ok, { ok: true });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('#1094: missing target returns ENOENT and cleans up sentinel and stage dir without hard links', (t) => {
  const dir = makeFixture(t);
  const missing = path.join(dir, 'does-not-exist.txt');

  t.mock.method(fs, 'linkSync', linkError('ENOTSUP'));
  const res = removeVerifiedEntry(missing, () => true);

  assert.equal(res.ok, false);
  assert.equal(res.code, 'ENOENT');
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('#1094: symlink removal and conflict recovery work when linkSync throws ENOTSUP', {
  skip: needsSymlinks,
}, (t) => {
  const dir = makeFixture(t);
  const targetDir = path.join(dir, 'real-dir');
  fs.mkdirSync(targetDir);
  const linkPath = path.join(dir, 'alias-link');
  fs.symlinkSync(targetDir, linkPath, directoryLink);

  t.mock.method(fs, 'linkSync', linkError('ENOTSUP'));

  // Conflict recovery via recoverLink puts the symlink back.
  const conflict = removeVerifiedEntry(
    linkPath,
    () => false,
    (heldPath, sourcePath) => {
      fs.symlinkSync(fs.readlinkSync(heldPath), sourcePath, directoryLink);
      return true;
    },
  );
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'ECONFLICT');
  assert.equal(conflict.error, 'Removal stopped. The original path retains the captured entry.');
  assert.ok(fs.lstatSync(linkPath).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(dir).sort(), ['alias-link', 'real-dir']);

  // Verified removal unlinks the symlink cleanly.
  const removed = removeVerifiedEntry(linkPath, (heldPath) => fs.lstatSync(heldPath).isSymbolicLink());
  assert.deepEqual(removed, { ok: true });
  assert.deepEqual(fs.readdirSync(dir), ['real-dir']);
});

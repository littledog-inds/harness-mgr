import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isWriteLockPath, writeTargetLockPath } from '../../src/atomic-stage.js';
import { applyRestore } from '../../src/backup-restore-io.js';
import { inspectRestorePath } from '../../src/backup-restore-path.js';
import { acquireWriterLock, OWNER_SCOPE, tryStrictWriterLockAsync } from '../../src/file-lock.js';
import { publishNoReplace } from '../../src/publish-no-replace.js';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-probe-801-'));
  try {
    fs.writeFileSync(path.join(dir, 'source'), 'probe', { mode: 0o600, flag: 'wx' });
    return probeNativeMove(dir) && !fs.existsSync(path.join(dir, 'source')) &&
      fs.readFileSync(path.join(dir, 'target'), 'utf8') === 'probe';
  } finally {
    rmTemp(dir);
  }
}

const nativeMove = supportsNativeMove();
const needsNativeMove = nativeMove ? false : 'the system helper or its no-replace operation is unavailable';

function restoreFixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-restore-801-')));
  t.after(() => rmTemp(base));
  const homeDir = path.join(base, 'home');
  const copy = path.join(homeDir, '.claude', 'skills', 'example');
  const canonical = path.join(homeDir, '.agents', 'skills', 'example');
  for (const dir of [copy, canonical]) fs.mkdirSync(dir, { recursive: true });
  return { base, homeDir, copy, canonical };
}

function lockFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-lock-801-'));
  t.after(() => rmTemp(dir));
  return { dir, lock: path.join(dir, 'writer.lock') };
}

function deadPid() {
  const res = childProcess.spawnSync(process.execPath, ['-e', '']);
  assert.ok(Number.isInteger(res.pid) && res.pid > 0);
  return res.pid;
}

function unsupportedLink() {
  throw Object.assign(new Error('Hard links unavailable'), { code: 'ENOTSUP' });
}

test('#801: raced link putback restores the writer file via no-replace move when hard links are unavailable', {
  skip: needsNativeMove,
}, t => {
  const { homeDir, copy, canonical } = restoreFixture(t);
  const file = path.join(copy, 'SKILL.md');
  fs.symlinkSync(canonical, file, directoryLink);
  const request = { ...inspectRestorePath(homeDir, file), mode: 0o600 };
  const savedCwd = process.cwd();
  process.chdir(request.anchor.path);
  try {
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(to) === 'original') {
        fs.unlinkSync(from);
        fs.writeFileSync(from, 'writer-no-hardlinks', { mode: 0o600 });
      }
      return rename(from, to);
    });
    t.mock.method(fs, 'linkSync', unsupportedLink);
    assert.throws(
      () => applyRestore(request, Buffer.from('snapshot')),
      err => err.code === 'ECONFLICT' && !/Original entry preserved/.test(err.message),
    );
    assert.equal(fs.readFileSync(file, 'utf8'), 'writer-no-hardlinks');
    assert.ok(fs.lstatSync(file).isFile());
    assert.deepEqual(fs.readdirSync(copy).filter(name => !name.startsWith('.hm-write')), ['SKILL.md']);
  } finally {
    process.chdir(savedCwd);
  }
});

test('#801: raced link putback without hard links never overwrites a newer entry at destination', {
  skip: needsNativeMove,
}, t => {
  const { homeDir, copy, canonical } = restoreFixture(t);
  const file = path.join(copy, 'SKILL.md');
  fs.symlinkSync(canonical, file, directoryLink);
  const request = { ...inspectRestorePath(homeDir, file), mode: 0o600 };
  const savedCwd = process.cwd();
  process.chdir(request.anchor.path);
  try {
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(to) === 'original') {
        fs.unlinkSync(from);
        fs.writeFileSync(from, 'first-writer', { mode: 0o600 });
        rename(from, to);
        fs.writeFileSync(from, 'newer-writer', { mode: 0o600 });
        return;
      }
      return rename(from, to);
    });
    t.mock.method(fs, 'linkSync', unsupportedLink);
    assert.throws(
      () => applyRestore(request, Buffer.from('snapshot')),
      err => err.code === 'ECONFLICT' && /Original entry preserved at /.test(err.message),
    );
    assert.equal(fs.readFileSync(file, 'utf8'), 'newer-writer');
    const stageDirs = fs.readdirSync(copy).filter(name => name.startsWith('.hm-restore-'));
    assert.equal(stageDirs.length, 1);
    assert.equal(fs.readFileSync(path.join(copy, stageDirs[0], 'original'), 'utf8'), 'first-writer');
  } finally {
    process.chdir(savedCwd);
  }
});

test('#801: raced link putback preserves moved file when both hard links and native move are unavailable', t => {
  const { homeDir, copy, canonical } = restoreFixture(t);
  // Use a non-8.3 name so Windows/non-POSIX alias checks do not require a strict directory lock
  // (which itself requires hard links or native move) before reaching moveLink's putback path.
  const file = path.join(copy, 'skill-notes.md');
  fs.symlinkSync(canonical, file, directoryLink);
  const request = { ...inspectRestorePath(homeDir, file), mode: 0o600 };
  const savedCwd = process.cwd();
  process.chdir(request.anchor.path);
  try {
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(to) === 'original') {
        fs.unlinkSync(from);
        fs.writeFileSync(from, 'writer-preserved', { mode: 0o600 });
      }
      return rename(from, to);
    });
    t.mock.method(fs, 'linkSync', unsupportedLink);
    const spawnMock = t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: 'ENOTSUP\n' }));
    assert.throws(
      () => applyRestore(request, Buffer.from('snapshot')),
      err => err.code === 'ECONFLICT' && /Original entry preserved at /.test(err.message),
    );
    assert.equal(spawnMock.mock.callCount(), 1);
    assert.equal(fs.existsSync(file), false);
    const stageDirs = fs.readdirSync(copy).filter(name => name.startsWith('.hm-restore-'));
    assert.equal(stageDirs.length, 1);
    assert.equal(fs.readFileSync(path.join(copy, stageDirs[0], 'original'), 'utf8'), 'writer-preserved');
  } finally {
    process.chdir(savedCwd);
  }
});

test('#801: publishNoReplace allowChildDir moves from a direct child dir and rejects unsafe paths', {
  skip: needsNativeMove,
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-child-move-801-'));
  t.after(() => rmTemp(dir));
  const stage = path.join(dir, '.hm-restore-stage');
  const nested = path.join(stage, 'deep');
  fs.mkdirSync(nested, { recursive: true });
  const src = path.join(stage, 'original');
  const deepSrc = path.join(nested, 'original');
  const dest = path.join(dir, 'target.txt');
  fs.writeFileSync(src, 'from-child', { mode: 0o600 });
  fs.writeFileSync(deepSrc, 'from-grandchild', { mode: 0o600 });

  // Default sibling-only mode still rejects a child subdirectory.
  assert.throws(() => publishNoReplace(src, dest), { code: 'EINVAL' });
  // Grandchild directory is rejected even with allowChildDir.
  assert.throws(() => publishNoReplace(deepSrc, dest, { allowChildDir: true }), { code: 'EINVAL' });

  // Symlinked / junction child directory is rejected even with allowChildDir.
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-child-outside-801-'));
  t.after(() => rmTemp(outside));
  fs.writeFileSync(path.join(outside, 'original'), 'outside', { mode: 0o600 });
  const linkStage = path.join(dir, '.hm-restore-link');
  fs.symlinkSync(outside, linkStage, directoryLink);
  assert.throws(() => publishNoReplace(path.join(linkStage, 'original'), dest, { allowChildDir: true }), { code: 'EINVAL' });

  // Direct child staging dir succeeds and consumes source without replacing an existing target.
  publishNoReplace(src, dest, { allowChildDir: true });
  assert.deepEqual(fs.readdirSync(stage), ['deep']);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'from-child');

  fs.writeFileSync(src, 'second', { flag: 'wx', mode: 0o600 });
  assert.throws(() => publishNoReplace(src, dest, { allowChildDir: true }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'from-child');
  assert.equal(fs.readFileSync(src, 'utf8'), 'second');

  // Works through a symlinked parent alias (like /var -> /private/var on macOS).
  const alias = path.join(outside, 'parent-alias');
  fs.symlinkSync(dir, alias, directoryLink);
  const dest2 = path.join(alias, 'target2.txt');
  publishNoReplace(path.join(alias, '.hm-restore-stage', 'original'), dest2, { allowChildDir: true });
  assert.equal(fs.readFileSync(path.join(dir, 'target2.txt'), 'utf8'), 'second');
});

test('#801: leftover guard draft does not block sync recovery of a subsequent stale lock', t => {
  const { dir, lock } = lockFixture(t);
  const dead = deadPid();
  const openedGuardDrafts = [];
  const realOpen = fs.openSync;
  const realUnlink = fs.unlinkSync;
  let blockFirstDraftUnlink = true;
  let capturing = false;

  t.mock.method(fs, 'openSync', (filePath, ...rest) => {
    if (capturing && typeof filePath === 'string' && filePath.startsWith(`${lock}.recover.`) && filePath.endsWith('.tmp')) {
      openedGuardDrafts.push(filePath);
    }
    return realOpen(filePath, ...rest);
  });
  t.mock.method(fs, 'unlinkSync', filePath => {
    if (blockFirstDraftUnlink && typeof filePath === 'string' && filePath.startsWith(`${lock}.recover.`) && filePath.endsWith('.tmp')) {
      blockFirstDraftUnlink = false;
      throw Object.assign(new Error('Simulated cleanup failure'), { code: 'EPERM' });
    }
    return realUnlink(filePath);
  });

  // First stale lock recovery leaves its guard draft behind on disk.
  fs.writeFileSync(lock, `${dead}.crashed1.${OWNER_SCOPE}`, { flag: 'wx', mode: 0o600 });
  capturing = true;
  const release1 = acquireWriterLock(lock, { waitMs: 0, requireDeadOwner: true });
  capturing = false;
  assert.equal(typeof release1, 'function');
  release1();

  assert.equal(openedGuardDrafts.length, 1);
  const firstDraft = openedGuardDrafts[0];
  assert.match(path.basename(firstDraft), new RegExp(`\\.recover\\.${process.pid}\\.guard-[0-9a-f]{16}\\.${OWNER_SCOPE}\\.tmp$`));
  // On filesystems without hard links native move consumes the draft; recreate it to assert non-collision.
  try {
    fs.writeFileSync(firstDraft, 'leftover', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  // Second stale lock recovery in the same process must use a fresh guard draft name and succeed.
  fs.writeFileSync(lock, `${dead}.crashed2.${OWNER_SCOPE}`, { flag: 'wx', mode: 0o600 });
  capturing = true;
  const release2 = acquireWriterLock(lock, { waitMs: 0, requireDeadOwner: true });
  capturing = false;
  assert.equal(typeof release2, 'function');
  release2();

  assert.equal(openedGuardDrafts.length, 2);
  assert.notEqual(openedGuardDrafts[1], firstDraft);
  assert.equal(fs.existsSync(firstDraft), true, 'the leftover draft from the first recovery is preserved');
  assert.deepEqual(fs.readdirSync(dir), [path.basename(firstDraft)]);
});

test('#801: leftover guard draft does not block async recovery of a subsequent stale lock', async t => {
  const { dir, lock } = lockFixture(t);
  const dead = deadPid();
  const openedGuardDrafts = [];
  const realOpen = fs.promises.open;
  const realUnlink = fs.promises.unlink;
  let blockFirstDraftUnlink = true;
  let capturing = false;

  t.mock.method(fs.promises, 'open', async (filePath, ...rest) => {
    if (capturing && typeof filePath === 'string' && filePath.startsWith(`${lock}.recover.`) && filePath.endsWith('.tmp')) {
      openedGuardDrafts.push(filePath);
    }
    return realOpen(filePath, ...rest);
  });
  t.mock.method(fs.promises, 'unlink', async filePath => {
    if (blockFirstDraftUnlink && typeof filePath === 'string' && filePath.startsWith(`${lock}.recover.`) && filePath.endsWith('.tmp')) {
      blockFirstDraftUnlink = false;
      throw Object.assign(new Error('Simulated cleanup failure'), { code: 'EPERM' });
    }
    return realUnlink(filePath);
  });

  // First stale lock recovery leaves its guard draft behind on disk.
  fs.writeFileSync(lock, `${dead}.crashed1.${OWNER_SCOPE}`, { flag: 'wx', mode: 0o600 });
  let release1;
  try {
    capturing = true;
    release1 = await tryStrictWriterLockAsync(lock);
  } catch (err) {
    if (err.code !== 'ENOTSUP') throw err;
    t.skip('this volume cannot publish a strict lock');
    return;
  } finally {
    capturing = false;
  }
  assert.equal(typeof release1, 'function');
  await release1();

  assert.equal(openedGuardDrafts.length, 1);
  const firstDraft = openedGuardDrafts[0];
  assert.match(path.basename(firstDraft), new RegExp(`\\.recover\\.${process.pid}\\.guard-[0-9a-f]{16}\\.${OWNER_SCOPE}\\.tmp$`));
  try {
    fs.writeFileSync(firstDraft, 'leftover', { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  // Second stale lock recovery in the same process must use a fresh guard draft name and succeed.
  fs.writeFileSync(lock, `${dead}.crashed2.${OWNER_SCOPE}`, { flag: 'wx', mode: 0o600 });
  capturing = true;
  const release2 = await tryStrictWriterLockAsync(lock).finally(() => { capturing = false; });
  assert.equal(typeof release2, 'function');
  await release2();

  assert.equal(openedGuardDrafts.length, 2);
  assert.notEqual(openedGuardDrafts[1], firstDraft);
  assert.equal(fs.existsSync(firstDraft), true, 'the leftover draft from the first recovery is preserved');
  assert.deepEqual(fs.readdirSync(dir), [path.basename(firstDraft)]);
});

for (const asyncLock of [false, true]) {
  const label = asyncLock ? 'async' : 'sync';
  test(`#801: legacy fixed guard draft and dead unique-token guard do not block ${label} recovery`, async t => {
    const { dir, lock } = lockFixture(t);
    const dead = deadPid();
    const legacyDraft = `${lock}.recover.${process.pid}.guard.${OWNER_SCOPE}.tmp`;
    fs.writeFileSync(legacyDraft, 'legacy-leftover', { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(lock, `${dead}.crashed.${OWNER_SCOPE}`, { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(`${lock}.recover`, `${dead}.guard-0123456789abcdef.${OWNER_SCOPE}`, { flag: 'wx', mode: 0o600 });

    let release;
    try {
      release = asyncLock
        ? await tryStrictWriterLockAsync(lock)
        : acquireWriterLock(lock, { waitMs: 0, requireDeadOwner: true });
    } catch (err) {
      if (err.code !== 'ENOTSUP') throw err;
      t.skip('this volume cannot publish a strict lock');
      return;
    }
    assert.equal(typeof release, 'function');
    await release();
    assert.equal(fs.readFileSync(legacyDraft, 'utf8'), 'legacy-leftover');
    assert.deepEqual(fs.readdirSync(dir), [path.basename(legacyDraft)]);
  });
}

test('#801: atomic write lock reservation recognizes unique recovery guard draft names', t => {
  const { dir } = lockFixture(t);
  const writeLock = writeTargetLockPath(path.join(dir, 'target.json'));
  assert.equal(isWriteLockPath(`${writeLock}.recover.${process.pid}.guard.${OWNER_SCOPE}.tmp`), true);
  assert.equal(isWriteLockPath(`${writeLock}.recover.${process.pid}.guard-0123456789abcdef.${OWNER_SCOPE}.tmp`), true);
  assert.equal(isWriteLockPath(`${writeLock}.recover7.${process.pid}.guard-fedcba9876543210.${OWNER_SCOPE}.tmp`), true);
  assert.equal(isWriteLockPath(`${writeLock}.recover.${process.pid}.guard-short.${OWNER_SCOPE}.tmp`), false);
});

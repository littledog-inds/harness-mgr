import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkAtomicAliasAsync, lockWriteTarget, writeTargetLockPath } from '../../src/atomic-stage.js';
import { readFileHash, writeFileAtomic } from '../../src/fs-safe.js';
import { createBackupSnapshot, restoreBackupSnapshot, restoreBackupSnapshotAsync } from '../../src/backup.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../../src/win-system-root.js';
import { rmTemp } from '../helpers/rm-temp.js';

function fixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-657-alias-')));
  t.after(() => rmTemp(dir));
  const file = path.join(dir, 'LongManagedFilenameForCommit.json');
  fs.writeFileSync(file, '{}', { mode: 0o600 });
  return { dir, file };
}

function supportsTestLinks(t, file) {
  const probe = file + '.probe';
  try { fs.linkSync(file, probe); }
  catch (err) {
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EACCES', 'EINVAL', 'UNKNOWN'].includes(err.code)) throw err;
    t.skip('The temporary volume cannot create the hard links used by this fixture');
    return false;
  }
  fs.unlinkSync(probe);
  return true;
}

function localTestVolume(dir) {
  try {
    const type = fs.statfsSync(dir).type;
    if (process.platform === 'linux') return [0xef53, 0x01021994, 0x9123683e, 0x58465342].includes(type);
    return process.platform === 'darwin' && type === fs.statfsSync('/System/Volumes/Data').type;
  } catch {
    return false;
  }
}

function mockPosixType() {
  if (process.platform === 'darwin') {
    try { return fs.statfsSync('/System/Volumes/Data').type; } catch { return 26; }
  }
  return 0xef53;
}

function checkSharedLock(file, alias) {
  const release = lockWriteTarget(file);
  try {
    assert.throws(() => lockWriteTarget(alias, { waitMs: 0 }), { code: 'ECONFLICT' });
  } finally {
    release();
  }
  lockWriteTarget(alias, { waitMs: 0 })();
}

for (const [kind, name, aliasName] of [
  ['ASCII case', 'Managed.json', 'MANAGED.JSON'],
  ['Unicode case', 'mañana.json', 'MAÑANA.JSON'],
  ['Unicode normalization', 'café.json', 'cafe\u0301.json'],
]) {
  test(`native ${kind} aliases share the commit lock`, t => {
    const { dir } = fixture(t);
    const file = path.join(dir, name);
    const alias = path.join(dir, aliasName);
    fs.writeFileSync(file, 'only one entry', { mode: 0o600 });
    if (!fs.existsSync(alias)) {
      t.skip(`The temporary volume distinguishes the two ${kind} spellings`);
      return;
    }
    assert.equal(fs.readFileSync(alias, 'utf8'), 'only one entry');
    checkSharedLock(file, alias);
  });
}

test('the final commit lock covers only the target directory', t => {
  const { dir, file } = fixture(t);
  const sibling = path.join(dir, 'another.json');
  fs.writeFileSync(sibling, '{}', { mode: 0o600 });
  const other = fixture(t);
  const release = lockWriteTarget(file);
  try {
    assert.throws(() => lockWriteTarget(sibling, { waitMs: 0 }), { code: 'ECONFLICT' });
    lockWriteTarget(other.file, { waitMs: 0 })();
  } finally {
    release();
  }
});

test('an occupied lock name with unrelated contents stays intact', t => {
  const { dir, file } = fixture(t);
  const slot = writeTargetLockPath(file);
  fs.writeFileSync(slot, 'unrelated file\n', { mode: 0o600 });
  fs.utimesSync(slot, new Date(0), new Date(0));
  assert.throws(() => lockWriteTarget(file, { waitMs: 0 }), { code: 'ECONFLICT', reason: 'lock-busy' });
  assert.equal(fs.readFileSync(slot, 'utf8'), 'unrelated file\n');
  assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(slot), path.basename(file)].sort());
});

test('native NTFS short names share the long name commit lock', { skip: process.platform !== 'win32' }, t => {
  const { dir, file } = fixture(t);
  const cmd = path.join(resolveAuthoritativeWindowsSystemRoot(), 'System32', 'cmd.exe');
  // The command is fixed. Its only path operand is the literal fixture name in cwd.
  const output = execFileSync(cmd, ['/d', '/u', '/c', 'for %I in (LongManagedFilenameForCommit.json) do @echo %~sI'], {
    cwd: dir, shell: false, windowsHide: true, timeout: 5000,
  }).toString('utf16le').trim();
  const shortBase = path.win32.basename(output);
  if (shortBase.toLowerCase() === path.basename(file).toLowerCase()) {
    t.skip('This volume has 8.3 filename generation disabled');
    return;
  }
  const alias = path.join(dir, shortBase);
  assert.equal(fs.realpathSync.native(alias), fs.realpathSync.native(file));
  checkSharedLock(file, alias);
});

test('atomic writers reserve the commit lock and its protocol names before creating anything', t => {
  const { dir, file } = fixture(t);
  const name = path.basename(writeTargetLockPath(file));
  for (const leaf of [name, name.toUpperCase(), name + ' .', name + '::$DATA', name.replace('k', 'K'),
    name + '.recover', name + '.recover7', name + '.12.0123456789abcdef.ns-abcdef012345.tmp',
    path.join(name, 'nested.json')]) {
    const dest = path.join(dir, leaf);
    for (const expectedHash of [undefined, null, 'a'.repeat(64)]) {
      assert.throws(() => writeFileAtomic(dest, 'user output', { expectedHash }), { code: 'EINVAL', reason: 'reserved-lock' });
    }
  }
  assert.deepEqual(fs.readdirSync(dir), [path.basename(file)]);
  const literal = path.join(dir, 'HM1234~1.TMP');
  writeFileAtomic(literal, 'first');
  writeFileAtomic(literal, 'second');
  assert.equal(fs.readFileSync(literal, 'utf8'), 'second');
  const ordinary = path.join(dir, name + '.notes');
  writeFileAtomic(ordinary, 'allowed', { expectedHash: null });
  assert.equal(fs.readFileSync(ordinary, 'utf8'), 'allowed');
});

test('a requested output cannot overwrite an occupied slot or a live owner token', t => {
  const { file } = fixture(t);
  const slot = writeTargetLockPath(file);
  const release = lockWriteTarget(file);
  try {
    const token = fs.readFileSync(slot, 'utf8');
    for (const expectedHash of [undefined, readFileHash(slot), null]) {
      assert.throws(() => writeFileAtomic(slot, 'user output', { expectedHash }), { reason: 'reserved-lock' });
    }
    assert.equal(fs.readFileSync(slot, 'utf8'), token);
  } finally {
    release();
  }
  fs.writeFileSync(slot, 'pre-existing user file', { mode: 0o600 });
  assert.throws(() => writeFileAtomic(slot, 'new', { expectedHash: readFileHash(slot) }), { reason: 'reserved-lock' });
  assert.equal(fs.readFileSync(slot, 'utf8'), 'pre-existing user file');
});

test('sync and async restore refuse a snapshot that would create a commit lock', async t => {
  const { dir, file } = fixture(t);
  const opts = { homeDir: dir, configDir: path.join(dir, 'config'), extraAllowedRoots: [dir] };
  const slot = writeTargetLockPath(file);
  fs.writeFileSync(slot, 'saved user bytes', { mode: 0o600 });
  const snap = createBackupSnapshot({ ...opts, targets: [slot] });
  assert.equal(snap.ok, true, snap.error);
  assert.ok(snap.snapshot.entries.some(e => e.path === slot));
  fs.unlinkSync(slot);
  for (const restore of [restoreBackupSnapshot, restoreBackupSnapshotAsync]) {
    const result = await restore(snap.snapshot.id, opts);
    assert.equal(result.code, 'EINVAL');
    assert.match(result.error, /reserved for the atomic write lock/);
    assert.equal(fs.existsSync(slot), false);
  }
});

test('a missing short name on an unknown filesystem preserves a competing publication', t => {
  const { dir } = fixture(t);
  const alias = path.join(dir, 'HM-WRI~1.LOC');
  const statfs = fs.statfsSync;
  t.mock.method(fs, 'statfsSync', (file, ...args) => file === '/System/Volumes/Data' ? statfs(file, ...args) : { type: 0 });
  const fsOps = { ...fs, linkSync(_from, to) {
    fs.writeFileSync(to, 'competing publication', { flag: 'wx' });
    throw Object.assign(new Error('Destination exists'), { code: 'EEXIST' });
  } };
  assert.throws(() => writeFileAtomic(alias, 'unconditional output', { fsOps }), { code: 'ECONFLICT' });
  assert.equal(fs.readFileSync(alias, 'utf8'), 'competing publication');
});

test('a short name published during mkdir survives when the resulting filesystem is unknown', t => {
  const { dir } = fixture(t);
  const posixType = mockPosixType();
  let currentType;
  t.mock.method(fs, 'statfsSync', file => ({ type: file === '/System/Volumes/Data' ? posixType : currentType }));
  for (const [parent, name, initialType] of [
    [dir, 'FILE.TXT', 0], [path.join(dir, 'new'), 'FILE.TXT', 0], [dir, 'OTHER.TXT', posixType],
  ]) {
    currentType = initialType;
    const dest = path.join(parent, name);
    const fsOps = { ...fs, mkdirSync(folder, opts) {
      fs.mkdirSync(folder, opts);
      currentType = 0;
      fs.writeFileSync(dest, 'competing publication', { flag: 'wx', mode: 0o600 });
    } };
    assert.throws(() => writeFileAtomic(dest, 'ours', { fsOps }), { code: 'ECONFLICT' });
    assert.equal(fs.readFileSync(dest, 'utf8'), 'competing publication');
  }
});

test('a missing short name uses the volume of the open stage even when the parent changes after mkdir', {
  skip: !['linux', 'darwin'].includes(process.platform),
}, t => {
  const { dir } = fixture(t);
  const dest = path.join(dir, 'FILE.TXT');
  const posixType = mockPosixType();
  let checkedStage = false;
  t.mock.method(fs, 'statfsSync', file => {
    if (file === dir || file === '/System/Volumes/Data') return { type: posixType };
    checkedStage = file.startsWith('/proc/self/fd/') || file.startsWith('/.vol/');
    return { type: 0 };
  });
  const fsOps = { ...fs, openSync(...args) {
    const fd = fs.openSync(...args);
    fs.writeFileSync(dest, 'competing publication', { flag: 'wx', mode: 0o600 });
    return fd;
  } };
  assert.throws(() => writeFileAtomic(dest, 'ours', { fsOps }), { code: 'ECONFLICT' });
  assert.equal(checkedStage, true);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'competing publication');
});

test('a missing short name on a local POSIX volume retains unconditional replacement', async t => {
  const { dir } = fixture(t);
  if (!localTestVolume(dir)) return t.skip('Requires a local APFS or Linux POSIX volume');
  const dest = path.join(dir, 'new', 'FILE.TXT');
  const fsOps = { ...fs, writeSync(...args) {
    fs.writeFileSync(dest, 'competing publication', { flag: 'wx' });
    return fs.writeSync(...args);
  } };
  writeFileAtomic(dest, 'last write', { fsOps });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'last write');
  fs.unlinkSync(dest);
  assert.equal(await checkAtomicAliasAsync(dest), 'ordinary');
});

test('a custom 8.3 alias resolves to the occupied lock on any client OS', async t => {
  const { dir, file } = fixture(t);
  if (!supportsTestLinks(t, file)) return;
  const slot = writeTargetLockPath(file);
  const release = lockWriteTarget(file);
  try {
    const alias = path.join(dir, 'OWNER.LCK');
    const token = fs.readFileSync(slot, 'utf8');
    fs.linkSync(slot, alias);
    for (const expectedHash of [undefined, null, readFileHash(slot)]) {
      assert.throws(() => writeFileAtomic(alias, 'new output', { expectedHash }), { reason: 'reserved-lock' });
    }
    await assert.rejects(checkAtomicAliasAsync(alias), { reason: 'reserved-lock' });
    assert.equal(fs.readFileSync(slot, 'utf8'), token);
  } finally { release(); }
});

test('an unconditional short-name overwrite needs no read permission for the old bytes', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, t => {
  const { dir, file } = fixture(t);
  if (!supportsTestLinks(t, file)) return;
  const dest = path.join(dir, 'OWNER.LCK');
  const original = path.join(dir, 'original');
  fs.writeFileSync(dest, 'private', { mode: 0o000 });
  fs.linkSync(dest, original);
  assert.throws(() => fs.readFileSync(dest), { code: 'EACCES' });
  let locked = false;
  const fsOps = { ...fs, renameSync(source, target) {
    locked = fs.existsSync(writeTargetLockPath(file));
    fs.renameSync(source, target);
  } };
  writeFileAtomic(dest, 'replacement', { fsOps });
  assert.ok(locked);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'replacement');
  fs.chmodSync(original, 0o600);
  assert.equal(fs.readFileSync(original, 'utf8'), 'private');
});

test('ordinary short names on a local volume permit replacement in an unlistable directory', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, t => {
  const { dir } = fixture(t);
  if (!localTestVolume(dir)) return t.skip('Requires a local APFS or Linux POSIX volume');
  const dest = path.join(dir, 'FILE.TXT');
  fs.writeFileSync(dest, 'private', { mode: 0o000 });
  fs.chmodSync(dir, 0o300);
  try {
    assert.throws(() => fs.readdirSync(dir), { code: 'EACCES' });
    writeFileAtomic(dest, 'replacement');
    assert.equal(fs.readFileSync(dest, 'utf8'), 'replacement');
  } finally { fs.chmodSync(dir, 0o700); }
});

test('native NTFS short names cannot overwrite a live commit lock', { skip: process.platform !== 'win32' }, t => {
  const { dir, file } = fixture(t);
  const release = lockWriteTarget(file);
  try {
    const slot = writeTargetLockPath(file);
    const token = fs.readFileSync(slot, 'utf8');
    const cmd = path.join(resolveAuthoritativeWindowsSystemRoot(), 'System32', 'cmd.exe');
    const output = execFileSync(cmd, ['/d', '/u', '/c', 'for %I in (.hm-write-directory.lock) do @echo %~sI'], {
      cwd: dir, shell: false, windowsHide: true, timeout: 5000,
    }).toString('utf16le').trim();
    const short = path.win32.basename(output);
    if (short.toLowerCase() === path.basename(slot)) return t.skip('This volume has 8.3 filenames disabled');
    const alias = path.join(dir, short);
    assert.equal(fs.realpathSync.native(alias), fs.realpathSync.native(slot));
    assert.throws(() => writeFileAtomic(alias, 'user output'), { reason: 'reserved-lock' });
    assert.equal(fs.readFileSync(slot, 'utf8'), token);
  } finally { release(); }
});

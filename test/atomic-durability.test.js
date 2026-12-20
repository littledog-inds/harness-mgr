import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess, { execFileSync, spawnSync, execFile } from 'node:child_process';
import os from 'node:os';
import { checkAtomicAliasAsync, lockWriteTarget, writeTargetLockPath, stageHasPosixNames } from '../src/atomic-stage.js';
import { pinSharedAncestorTimes } from './helpers/coord-ancestors.js';
import { CACHE_COORD_DIR_NAME } from '../src/coord-parents.js';
import { clearWindowsCoordParentCache } from '../src/windows-coord-parent.js';
import { getCacheWipeLockPath, readFileHash, writeFileAtomic } from '../src/fs-safe.js';
import { createBackupSnapshot, restoreBackupSnapshot, restoreBackupSnapshotAsync } from '../src/backup.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../src/win-system-root.js';
import { rmTemp } from './helpers/rm-temp.js';
import { syncBuiltinESMExports } from 'node:module';
import crypto, { createHash } from 'node:crypto';
import { loadSyncBaselines, saveSyncBaselines, setBaselineEntry, writeManagedFileAtomic } from '../src/sync/drift-store.js';
import { exportDotfiles, linkDotfiles, protectDotfilesSource, unlinkDotfiles } from '../src/dotfiles.js';
import { applyDoctorFix, planDoctorFix, applySkillDriftResolutions, planSkillDriftResolution } from '../src/doctor-fixers.js';
import { scanSkills } from '../src/ecosystem/skills.js';
import {
  getActiveRegistry,
  getRegistryCacheFilePath,
  readCachedRemoteRegistry,
  refreshRemoteRegistry,
  writeCachedRemoteRegistry,
} from '../src/registry.js';
import { ensureEnvironmentId, loadConfigReadOnly, saveConfigSafe } from '../src/config.js';
import { silencePathCheck } from '../src/doctor/path-check.js';
import { realpathPhysical } from '../src/physical-dir.js';
import { saveWslDistroCache } from '../src/wsl.js';
import { promisify } from 'node:util';
import { publishNoReplace } from '../src/publish-no-replace.js';
import { acquireWriterLock, OWNER_SCOPE, tryStrictWriterLockAsync } from '../src/file-lock.js';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { withoutV8Coverage } from '../scripts/lib/v8-coverage-env.mjs';

describe('async-restore-publication-657', () => {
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
});

describe('atomic-write-alias-657', () => {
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
});

describe('atomic-write-contention-657', () => {
function target(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-write-'));
  t.after(() => rmTemp(dir));
  return path.join(dir, 'state.json');
}

test('hashing rejects a special file before open', t => {
  const file = target(t);
  let attempted = false;
  const fsOps = {
    ...fs,
    lstatSync: () => ({ isFile: () => false }),
    openSync() { attempted = true; },
  };
  assert.throws(() => readFileHash(file, fsOps), { code: 'ECONFLICT' });
  assert.equal(attempted, false);
});

test('hashing reports a conflict if the path disappears after open', t => {
  const file = target(t);
  assert.equal(readFileHash(file), null);
  fs.writeFileSync(file, 'original');
  let opened;
  let closed;
  const fsOps = {
    ...fs,
    openSync(...args) {
      opened = fs.openSync(...args);
      return opened;
    },
    lstatSync(...args) {
      if (opened === undefined) return fs.lstatSync(...args);
      throw Object.assign(new Error('entry disappeared'), { code: 'ENOENT' });
    },
    closeSync(fd) {
      fs.closeSync(fd);
      closed = fd;
    },
  };
  assert.throws(() => readFileHash(file, fsOps), { code: 'ECONFLICT' });
  assert.equal(typeof opened, 'number');
  assert.equal(closed, opened);
});

test('hashing rejects an in-place edit between the initial stat and open', t => {
  const file = target(t);
  fs.writeFileSync(file, 'old');
  const fsOps = {
    ...fs,
    openSync(...args) {
      fs.appendFileSync(file, ' edit');
      return fs.openSync(...args);
    },
  };
  assert.throws(() => readFileHash(file, fsOps), { code: 'ECONFLICT' });
});

test('hashing rejects a same-size file with a newer change time at open', t => {
  const file = target(t);
  fs.writeFileSync(file, 'old');
  const fsOps = {
    ...fs,
    lstatSync(...args) {
      const entry = fs.lstatSync(...args);
      // Model an earlier snapshot without depending on the volume's timestamp resolution.
      if (args[1]?.throwIfNoEntry === false) entry.ctimeNs -= 1n;
      return entry;
    },
  };
  assert.throws(() => readFileHash(file, fsOps), { code: 'ECONFLICT' });
});

test('two writers cannot both commit from the same original bytes', t => {
  const file = target(t);
  const initial = '{"value":0}\n';
  fs.writeFileSync(file, initial, { mode: 0o600 });
  const expectedHash = readFileHash(file);
  const module = new URL('../src/fs-safe.js', import.meta.url);
  let attempted = false;
  const fsOps = {
    ...fs,
    renameSync(from, to) {
      // The first writer has finished its hash check. The second writer must not
      // report success for an update which the first rename will discard.
      const program = `
        import { writeFileAtomic } from ${JSON.stringify(module.href)};
        try {
          writeFileAtomic(process.argv[1], '{"value":2}', { expectedHash: process.argv[2] });
        } catch (err) {
          if (err.code !== 'ECONFLICT') throw err;
          process.stdout.write(err.code);
        }
      `;
      const contender = spawnSync(process.execPath, ['--input-type=module', '-e', program, file, expectedHash], {
        shell: false, encoding: 'utf8', timeout: 20_000,
      });
      assert.equal(contender.status, 0, contender.stderr);
      assert.equal(contender.stdout, 'ECONFLICT');
      attempted = true;
      fs.renameSync(from, to);
    },
  };
  writeFileAtomic(file, '{"value":1}', { expectedHash, fsOps });
  assert.equal(attempted, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { value: 1 });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('a Windows sharing violation rechecks the original bytes before retry', t => {
  const file = target(t);
  const original = Buffer.from([0xff, 0x0a]);
  const competing = Buffer.from([0xfe, 0x0a]); // Same length and same lenient UTF-8 text.
  fs.writeFileSync(file, original, { mode: 0o600 });
  const expectedHash = readFileHash(file);
  let attempts = 0;
  const fsOps = {
    ...fs,
    renameSync(from, to) {
      if (++attempts > 1) return fs.renameSync(from, to);
      fs.writeFileSync(file, competing);
      throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
    },
  };
  assert.throws(() => writeFileAtomic(file, 'ours', { expectedHash, fsOps, platform: 'win32', retryDelaysMs: [0] }),
    { code: 'ECONFLICT' });
  assert.equal(attempts, 1);
  assert.deepEqual(fs.readFileSync(file), competing);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('an external editor can replace the file while a guarded write stages its bytes', t => {
  const file = target(t);
  fs.writeFileSync(file, '{"value":0}', { mode: 0o600 });
  const expectedHash = readFileHash(file);
  const fsOps = {
    ...fs,
    fsyncSync(fd) {
      fs.fsyncSync(fd);
      const editor = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs';
        const file = process.argv[1];
        fs.writeFileSync(file + '.edit', '{"value":2}', { mode: 0o600, flag: 'wx' });
        fs.renameSync(file + '.edit', file);
      `, file], { shell: false, encoding: 'utf8', timeout: 20_000 });
      assert.equal(editor.status, 0, editor.stderr);
    },
  };
  assert.throws(() => writeFileAtomic(file, '{"value":1}', { expectedHash, fsOps }), { code: 'ECONFLICT' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"value":2}');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('a planned update cannot recreate a deleted file or replace a directory', t => {
  const file = target(t);
  fs.writeFileSync(file, '', { mode: 0o600 });
  const expectedHash = readFileHash(file);
  fs.unlinkSync(file);
  assert.throws(() => writeFileAtomic(file, 'ours', { expectedHash }), { code: 'ECONFLICT' });
  assert.equal(fs.existsSync(file), false);
  fs.mkdirSync(file);
  assert.throws(() => writeFileAtomic(file, 'ours', { expectedHash }), { code: 'ECONFLICT' });
  assert.deepEqual(fs.readdirSync(file), []);
});
});

describe('atomic-write-failures-558', () => {
test('atomic writes preserve the original file on short writes and flush errors', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-atomic-558-'));
  t.after(() => rmTemp(dir));
  const dest = path.join(dir, 'state');
  fs.writeFileSync(dest, 'original', { mode: 0o600 });
  const bytes = Uint8Array.from([1, 2, 3]).subarray(1);
  for (const [overrides, expected] of [
    [{ writeSync: () => 0 }, /Short write/],
    [{ fsyncSync() { throw Object.assign(new Error('flush failed'), { code: 'EIO' }); } }, /flush failed/],
  ]) {
    assert.throws(() => writeFileAtomic(dest, bytes, { fsOps: { ...fs, ...overrides } }), expected);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'original');
    assert.deepEqual(fs.readdirSync(dir), ['state']);
  }
  writeFileAtomic(dest, bytes);
  assert.deepEqual(fs.readFileSync(dest), Buffer.from([2, 3]));
});
});

describe('atomic-write-no-proc-657', () => {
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
});

describe('baseline-resave-657', () => {
function sandbox(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-baseline-657-'));
  t.after(() => rmTemp(configDir));
  return { configDir, baselinesPath: path.join(configDir, 'sync-baselines.json') };
}

const diskHash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

for (const initiallyExists of [false, true]) {
  test(`#657 repeat baseline saves track the published bytes when the file starts ${initiallyExists ? 'present' : 'absent'}`, t => {
    const opts = sandbox(t);
    const file = opts.baselinesPath;
    if (initiallyExists) fs.writeFileSync(file, '{"schemaVersion":1,"entries":{}}', { mode: 0o600 });
    const store = loadSyncBaselines(opts);
    assert.equal(store.ok, true);
    assert.equal(store.expectedHash, initiallyExists ? diskHash(file) : null);
    const target = path.join(opts.configDir, 'rules.md');
    for (const digit of ['1', '2']) {
      const sha256 = digit.repeat(64);
      setBaselineEntry(store, target, { kind: 'rules', targetId: 'gemini', sourcePath: target, sha256 });
      const result = saveSyncBaselines(store);
      assert.equal(result.ok, true, result.error);
      assert.equal(Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).entries)[0].sha256, sha256);
      assert.equal(store.expectedHash, diskHash(file));
    }

    const lastPublished = store.expectedHash;
    const competing = '{"schemaVersion":1,"entries":{}}\n';
    fs.writeFileSync(file, competing, { mode: 0o600 });
    assert.notEqual(diskHash(file), lastPublished);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal(saveSyncBaselines(store).ok, false);
      assert.equal(store.expectedHash, lastPublished);
      assert.equal(fs.readFileSync(file, 'utf8'), competing);
    }
  });
}

test('#657 a frozen loaded baseline store remains reusable and detects competing edits', t => {
  const opts = sandbox(t);
  const store = Object.freeze(loadSyncBaselines(opts));
  assert.equal(saveSyncBaselines(store).ok, true);
  const target = path.join(opts.configDir, 'rules.md');
  setBaselineEntry(store, target, { kind: 'rules', targetId: 'gemini', sourcePath: target, sha256: '3'.repeat(64) });
  assert.equal(saveSyncBaselines(store).ok, true);
  assert.equal(Object.values(JSON.parse(fs.readFileSync(opts.baselinesPath, 'utf8')).entries)[0].sha256, '3'.repeat(64));
  const competing = '{"schemaVersion":1,"entries":{}}\n';
  fs.writeFileSync(opts.baselinesPath, competing, { mode: 0o600 });
  assert.equal(saveSyncBaselines(store).ok, false);
  assert.equal(fs.readFileSync(opts.baselinesPath, 'utf8'), competing);
});

test('#657 a hand-built baseline store can still save without a revision field', t => {
  const opts = sandbox(t);
  const store = Object.freeze({ entries: {} });
  assert.equal(saveSyncBaselines(store, opts).ok, true);
  assert.equal(saveSyncBaselines(store, opts).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(opts.baselinesPath, 'utf8')).entries, {});
});
});

describe('competing-writes-657', () => {
function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-contention-')));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(homeDir);
  fs.mkdirSync(configDir);
  return { root, homeDir, configDir, repo: path.join(root, 'repo') };
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data, { mode: 0o600 });
}

// Run the edit on the first matching temporary file, after planning and before publication.
function editDuringWrite(t, prefix, edit) {
  const open = fs.openSync;
  let edited = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (!edited && typeof file === 'string' && path.basename(file).startsWith(prefix)) {
      edited = true;
      edit(file);
    }
    return open(file, ...args);
  });
  return () => assert.ok(edited, `did not reach ${prefix}`);
}

test('#657 doctor preserves a hook edited after backup and final reread', async (t) => {
  const opts = sandbox(t);
  const hook = path.join(opts.homeDir, 'hook.sh');
  write(hook, '#!/bin/sh\r\nexit 0\r\n');
  const plan = await planDoctorFix({ kind: 'hook-crlf', path: hook }, opts);
  assert.equal(plan.status, 'planned');
  const edited = editDuringWrite(t, '.hm-hook-lf.', () => write(hook, '# competing edit\n'));
  const result = await applyDoctorFix(plan, {
    ...opts,
    createBackup: (_action, paths) => ({ ok: true, snapshot: { id: 'original', entries: paths.map((p) => ({ kind: 'file', path: p })) } }),
  });
  edited();
  assert.equal(result.status, 'failed');
  assert.match(result.error, /changed/i);
  assert.equal(fs.readFileSync(hook, 'utf8'), '# competing edit\n');
});

test('#657 a concurrent dotfiles state change survives a link operation', (t) => {
  const opts = sandbox(t);
  write(path.join(opts.repo, 'rules', 'claude', 'CLAUDE.md'), '# rules\n');
  const statePath = path.join(opts.configDir, 'dotfiles-state.json');
  write(statePath, '{}\n');
  const replacement = '{"entries":{"other":{"kind":"file"}}}\n';
  const edited = editDuringWrite(t, '.dotfiles-state.', () => write(statePath, replacement));
  const result = linkDotfiles(opts.repo, { ...opts, preferCopy: true });
  edited();
  assert.equal(result.code, 'ECONFLICT');
  assert.equal(result.linked.length, 1);
  assert.equal(fs.readFileSync(statePath, 'utf8'), replacement);
  assert.equal(fs.existsSync(path.join(opts.configDir, 'dotfiles.lock')), false);
});

test('#657 export refuses a changed destination and does not publish a manifest', (t) => {
  const opts = sandbox(t);
  write(path.join(opts.homeDir, '.claude', 'CLAUDE.md'), '# source\n');
  const target = path.join(opts.repo, 'rules', 'claude', 'CLAUDE.md');
  write(target, '# old export\n');
  const edited = editDuringWrite(t, '.dotfiles-export.', () => write(target, '# concurrent\n'));
  const result = exportDotfiles(opts.repo, opts);
  edited();
  assert.equal(result.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(target, 'utf8'), '# concurrent\n');
  assert.equal(fs.existsSync(path.join(opts.repo, 'hm-dotfiles.json')), false);
});

test('#657 dotfiles protect preserves a concurrent edit to the planned gitignore', t => {
  const opts = sandbox(t);
  const target = path.join(opts.repo, '.gitignore');
  write(target, 'dist/\n');
  const edited = editDuringWrite(t, '.dotfiles-protect.', () => write(target, 'coverage/\n'));
  const result = protectDotfilesSource(opts.repo, opts);
  edited();
  assert.equal(result.code, 'ECONFLICT');
  assert.deepEqual(result.actions, []);
  assert.equal(fs.readFileSync(target, 'utf8'), 'coverage/\n');
});

test('#657 dotfiles protect reports the gitignore write and preserves a newly installed hook', t => {
  const opts = sandbox(t);
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(opts.root, 'empty.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
  write(gitEnv.GIT_CONFIG_GLOBAL, '');
  execFileSync('git', ['init', '-q', opts.repo], { env: gitEnv });
  const hook = path.join(opts.repo, '.git', 'hooks', 'pre-commit');
  const edited = editDuringWrite(t, '.dotfiles-protect.', () => write(hook, '# local hook\n'));
  const result = protectDotfilesSource(opts.repo, { ...opts, hook: true, gitEnv });
  edited();
  assert.equal(result.code, 'ECONFLICT');
  const gitignore = path.join(opts.repo, '.gitignore');
  assert.deepEqual(result.actions, [{ kind: 'gitignore', path: gitignore, action: 'create' }]);
  assert.match(fs.readFileSync(gitignore, 'utf8'), /^# >>> hm dotfiles protect >>>/);
  assert.equal(fs.readFileSync(hook, 'utf8'), '# local hook\n');
});

test('#657 unlink uses the state read before backup', (t) => {
  const opts = sandbox(t);
  write(path.join(opts.repo, 'rules', 'claude', 'CLAUDE.md'), '# source\n');
  assert.equal(linkDotfiles(opts.repo, { ...opts, preferCopy: true }).ok, true);
  const statePath = path.join(opts.configDir, 'dotfiles-state.json');
  const replacement = '{"entries":{"other":{"kind":"file"}}}\n';
  const result = unlinkDotfiles({
    ...opts,
    backupFn: (_action, paths) => {
      write(statePath, replacement);
      return { ok: true, snapshot: { id: 'original', entries: paths.map((file) => ({ kind: 'file', path: file })) } };
    },
  });
  assert.equal(result.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(statePath, 'utf8'), replacement);
  assert.equal(result.backupSnapshotId, 'original');
});

test('#657 directory export keeps the hash from the batch preflight', (t) => {
  const opts = sandbox(t);
  const skill = path.join(opts.homeDir, '.claude', 'skills', 'demo');
  for (const file of ['SKILL.md', 'z.md']) write(path.join(skill, file), '# source\n');
  const dest = path.join(opts.repo, 'skills', 'claude', 'demo');
  // Whichever file the walker publishes first, the other file was absent during preflight.
  let competitor;
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (!competitor && path.dirname(to) === dest) {
      competitor = path.join(dest, path.basename(to) === 'SKILL.md' ? 'z.md' : 'SKILL.md');
      write(competitor, '# concurrent\n');
    }
    return link(from, to);
  });
  const result = exportDotfiles(opts.repo, opts);
  assert.ok(competitor);
  assert.equal(result.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(competitor, 'utf8'), '# concurrent\n');
  assert.equal(fs.existsSync(path.join(opts.repo, 'hm-dotfiles.json')), false);
});

test('#657 export checks the manifest observed before the first exported file', (t) => {
  const opts = sandbox(t);
  write(path.join(opts.homeDir, '.claude', 'CLAUDE.md'), '# source\n');
  const manifest = path.join(opts.repo, 'hm-dotfiles.json');
  const edited = editDuringWrite(t, '.dotfiles-export.', () => write(manifest, '{"entries":[]}\n'));
  const result = exportDotfiles(opts.repo, opts);
  edited();
  assert.equal(result.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(manifest, 'utf8'), '{"entries":[]}\n');
  assert.equal(fs.readFileSync(path.join(opts.repo, 'rules', 'claude', 'CLAUDE.md'), 'utf8'), '# source\n');
});

test('#657 a directory copy leaves a competing file in place on conflict', (t) => {
  const opts = sandbox(t);
  write(path.join(opts.repo, 'skills', 'claude', 'demo', 'SKILL.md'), '# source\n');
  const target = path.join(opts.homeDir, '.claude', 'skills', 'demo', 'SKILL.md');
  const edited = editDuringWrite(t, '.dotfiles-copy.', () => write(target, '# concurrent\n'));
  const result = linkDotfiles(opts.repo, { ...opts, preferCopy: true });
  edited();
  assert.equal(result.ok, false);
  assert.equal(result.linked.length, 0);
  assert.match(result.errors[0].error, /changed/i);
  assert.equal(fs.readFileSync(target, 'utf8'), '# concurrent\n');
});

test('#657 skill sync preserves a competing manifest and skips the directory swap', async (t) => {
  const opts = sandbox(t);
  for (const [scope, version] of [['.agents', '2.0.0'], ['.claude', '1.0.0']]) {
    const dir = path.join(opts.homeDir, scope, 'skills', 'demo');
    write(path.join(dir, 'SKILL.md'), `---\nname: demo\ndescription: fixture\nversion: ${version}\n---\n`);
    write(path.join(dir, 'shared.bin'), Buffer.from([0, 1, 0, 255]));
  }
  const [skill] = scanSkills({ home: opts.homeDir, cwd: opts.homeDir });
  const plan = planSkillDriftResolution({ kind: 'skill-override', skill, path: skill.path }, { ...opts, strategy: 'copy' });
  assert.equal(plan.status, 'planned');
  let manifest;
  // The publisher chooses a random manifest name. Create that name at publication.
  for (const method of ['linkSync', 'renameSync']) {
    const publish = fs[method];
    t.mock.method(fs, method, (from, to) => {
      if (!manifest && path.basename(to).startsWith('skill-sync-manifest-')) {
        manifest = to;
        write(manifest, '{"concurrent":true}\n');
      }
      return publish(from, to);
    });
  }
  const result = await applySkillDriftResolutions([plan], opts);
  assert.ok(manifest, 'manifest publication was reached');
  assert.equal(result.results[0].status, 'failed');
  assert.equal(fs.readFileSync(manifest, 'utf8'), '{"concurrent":true}\n');
  assert.match(fs.readFileSync(path.join(opts.homeDir, '.claude', 'skills', 'demo', 'SKILL.md'), 'utf8'), /1\.0\.0/);
});

const registryUrl = 'https://example.com/registry.json';
const registry = (id) => ({ schemaVersion: 2, utilities: [{ id, name: id }] });

test('#657 registry cache reads formatted records and legacy multi-URL wrappers', (t) => {
  const { root } = sandbox(t);
  const data = { schemaVersion: 2, skills: [{ id: 'demo', name: 'demo', skillIds: Array(50_000).fill('x') }] };
  assert.ok(Buffer.byteLength(JSON.stringify(data)) < 512 * 1024);
  assert.equal(writeCachedRemoteRegistry(data, registryUrl, 1, root), true);
  const current = getRegistryCacheFilePath(registryUrl, root);
  assert.ok(fs.statSync(current).size > 512 * 1024);
  assert.equal(readCachedRemoteRegistry(registryUrl, root).data.skills[0].skillIds.length, 50_000);

  const legacyUrl = 'https://example.com/legacy.json';
  const entries = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`https://example.com/${i}.json`, { fetchedAt: 1, data }]));
  entries[legacyUrl] = { fetchedAt: 2, data: registry('legacy') };
  const legacyPath = path.join(root, 'registry-cache.json');
  write(legacyPath, JSON.stringify({ entries }, null, 2));
  assert.ok(fs.statSync(legacyPath).size > 4 * 1024 * 1024);
  assert.equal(readCachedRemoteRegistry(legacyUrl, root).data.utilities[0].id, 'legacy');
});

test('#657 registry leaves an oversized cache record untouched', (t) => {
  const { root } = sandbox(t);
  const cachePath = getRegistryCacheFilePath(registryUrl, root);
  write(cachePath, 'x');
  fs.truncateSync(cachePath, 5 * 1024 * 1024);
  let reads = 0;
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === cachePath) reads += 1;
    return open(file, ...args);
  });
  assert.equal(readCachedRemoteRegistry(registryUrl, root), null);
  assert.equal(writeCachedRemoteRegistry(registry('replacement'), registryUrl, 2, root), false);
  assert.equal(fs.statSync(cachePath).size, 5 * 1024 * 1024);
  assert.equal(reads, 0);
});

test('#657 registry cache comparison preserves an edit after its timestamp check', (t) => {
  const opts = sandbox(t);
  const cachePath = getRegistryCacheFilePath(registryUrl, opts.root);
  assert.equal(writeCachedRemoteRegistry(registry('first'), registryUrl, 1, opts.root), true);
  const competing = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  competing.fetchedAt = 3;
  const edited = editDuringWrite(t, '.' + path.basename(cachePath).slice(0, 12) + '.', () => write(cachePath, JSON.stringify(competing)));
  assert.equal(writeCachedRemoteRegistry(registry('second'), registryUrl, 2, opts.root), false);
  edited();
  assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, 'utf8')), competing);
});

function registrySandbox(t) {
  const opts = sandbox(t);
  if (process.platform === 'win32') {
    // Windows uses the account profile for wipe locks, even with a private cacheDir.
    // Other workers' lock files can invalidate the directory timestamps during a refresh.
    const user = os.userInfo();
    const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(user.homedir, 'hm-657-')));
    t.after(() => {
      clearWindowsCoordParentCache();
      rmTemp(profile);
    });
    t.mock.method(os, 'userInfo', () => ({ ...user, homedir: profile }));
    pinSharedAncestorTimes(t, profile);
  }
  const oldDir = process.env.HM_CONFIG_DIR;
  process.env.HM_CONFIG_DIR = opts.configDir;
  t.after(() => {
    if (oldDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = oldDir;
  });
  return opts.root;
}

if (process.platform === 'win32') {
  test('#657 registry refresh uses a private Windows coordination directory', async (t) => {
    const shared = os.userInfo().homedir;
    const cacheDir = registrySandbox(t);
    const profile = os.userInfo().homedir;
    assert.notEqual(profile, shared);
    assert.equal((await startRegistryRefresh(cacheDir, 'private')()).persisted, true);
    assert.equal(path.dirname(getCacheWipeLockPath(cacheDir)), path.join(profile, CACHE_COORD_DIR_NAME));
  });
}

test('#657 registry refresh preserves a new cache populated during the fetch', async (t) => {
  const cacheDir = registrySandbox(t);
  const result = await refreshRemoteRegistry({
    force: true, offline: false, registryUrl, cacheDir,
    fetchFn: async () => {
      assert.equal(writeCachedRemoteRegistry(registry('winner'), registryUrl, 1, cacheDir), true);
      return new Response(JSON.stringify(registry('late')));
    },
  });
  assert.equal(result.stale, true, result.error);
  assert.ok(result.registry.utilities.some((u) => u.id === 'winner'));
  assert.ok(!result.registry.utilities.some((u) => u.id === 'late'));
  const cached = JSON.parse(fs.readFileSync(getRegistryCacheFilePath(registryUrl, cacheDir), 'utf8'));
  assert.equal(cached.data.utilities[0].id, 'winner');
});

function startRegistryRefresh(cacheDir, id) {
  let send;
  const response = new Promise((resolve) => { send = resolve; });
  const refresh = refreshRemoteRegistry({ force: true, offline: false, registryUrl, cacheDir, fetchFn: () => response });
  return () => {
    send(new Response(JSON.stringify(registry(id))));
    return refresh;
  };
}

test('#657 a busy registry commit lock keeps the fetched data in memory until a retry can save it', async (t) => {
  const cacheDir = registrySandbox(t);
  const file = getRegistryCacheFilePath(registryUrl, cacheDir);
  assert.ok(writeCachedRemoteRegistry(registry('seed'), registryUrl, 1, cacheDir));
  const original = fs.readFileSync(file, 'utf8');
  const release = lockWriteTarget(file);
  try {
    const result = await startRegistryRefresh(cacheDir, 'fetched')();
    assert.equal(result.ok, true);
    assert.equal(result.cacheBusy, true);
    assert.equal(result.cached, false);
    assert.equal(result.persisted, false);
    assert.ok(!result.stale);
    assert.ok(result.registry.utilities.some(item => item.id === 'fetched'));
    assert.equal(result.status.cacheFile, null);
    assert.ok(getActiveRegistry({ registryUrl, cacheDir }).utilities.some(item => item.id === 'fetched'));
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  } finally {
    release();
  }
  assert.equal((await startRegistryRefresh(cacheDir, 'fetched')()).persisted, true);
  assert.equal(readCachedRemoteRegistry(registryUrl, cacheDir).data.utilities[0].id, 'fetched');
});

test('#657 registry refresh recognizes a competing record even when its commit lock stays busy', async (t) => {
  const cacheDir = registrySandbox(t);
  const file = getRegistryCacheFilePath(registryUrl, cacheDir);
  assert.ok(writeCachedRemoteRegistry(registry('seed'), registryUrl, 1, cacheDir));
  const external = JSON.parse(fs.readFileSync(file, 'utf8'));
  external.data.utilities[0].id = 'external';
  const bytes = JSON.stringify(external);
  const edited = editDuringWrite(t, '.' + path.basename(file).slice(0, 12) + '.', () => write(file, bytes));
  const release = lockWriteTarget(file);
  try {
    const result = await startRegistryRefresh(cacheDir, 'fetched')();
    edited();
    assert.equal(result.stale, true);
    assert.equal(result.persisted, false);
    assert.ok(!result.cacheBusy);
    assert.ok(result.registry.utilities.some(item => item.id === 'external'));
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  } finally {
    release();
  }
});

for (const first of ['older', 'newer']) {
  test(`#657 overlapping registry refreshes keep the newer request when the ${first} finishes first`, async (t) => {
    const cacheDir = registrySandbox(t);
    assert.ok(writeCachedRemoteRegistry(registry('seed'), registryUrl, 1, cacheDir));
    const older = startRegistryRefresh(cacheDir, 'older');
    const newer = startRegistryRefresh(cacheDir, 'newer');
    if (first === 'older') {
      assert.equal((await older()).persisted, true);
      assert.equal((await newer()).persisted, true);
    } else {
      assert.equal((await newer()).persisted, true);
      const late = await older();
      assert.equal(late.stale, true);
      assert.equal(late.persisted, false);
      assert.ok(late.registry.utilities.some((item) => item.id === 'newer'));
    }
    assert.equal(readCachedRemoteRegistry(registryUrl, cacheDir).data.utilities[0].id, 'newer');
  });
}

test('#657 a newer refresh preserves an outside edit to the older refresh result', async (t) => {
  const cacheDir = registrySandbox(t);
  const older = startRegistryRefresh(cacheDir, 'older');
  const newer = startRegistryRefresh(cacheDir, 'newer');
  assert.equal((await older()).persisted, true);

  const cachePath = getRegistryCacheFilePath(registryUrl, cacheDir);
  const edited = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  edited.data.utilities[0].name = 'Outside edit';
  const bytes = JSON.stringify(edited, null, 2);
  write(cachePath, bytes);

  const result = await newer();
  assert.equal(result.stale, true);
  assert.equal(result.persisted, false);
  assert.equal(fs.readFileSync(cachePath, 'utf8'), bytes);
  assert.equal(result.registry.utilities.find((item) => item.id === 'older')?.name, 'Outside edit');
});

test('#657 registry refresh reports no cached result after concurrent removal', async (t) => {
  const cacheDir = registrySandbox(t);
  assert.ok(writeCachedRemoteRegistry(registry('seed'), registryUrl, 1, cacheDir));
  const finish = startRegistryRefresh(cacheDir, 'fetched');
  const file = getRegistryCacheFilePath(registryUrl, cacheDir);
  fs.unlinkSync(file);
  const result = await finish();
  assert.equal(result.stale, true);
  assert.equal(result.cached, false);
  assert.equal(result.persisted, false);
  assert.ok(!result.registry.utilities.some(item => item.id === 'fetched'));
  assert.equal(fs.existsSync(file), false);
});

test('#657 directory export scans each destination directory for abandoned stages once', t => {
  const opts = sandbox(t);
  const src = path.join(opts.homeDir, '.claude', 'skills', 'demo');
  const dest = path.join(opts.repo, 'skills', 'claude', 'demo');
  const names = ['SKILL.md', 'a.md', 'b.md', 'c.md'];
  for (const name of names) write(path.join(src, name), name + '\n');
  const readDir = fs.readdirSync;
  let scans = 0;
  const fsOps = {
    ...fs,
    readdirSync(dir, options) {
      if (dir === dest && options?.withFileTypes) scans++;
      return readDir(dir, options);
    },
  };
  const result = exportDotfiles(opts.repo, { ...opts, fsOps });
  assert.equal(result.ok, true, result.error);
  assert.equal(scans, 1);
  for (const name of names) assert.equal(fs.readFileSync(path.join(dest, name), 'utf8'), name + '\n');
});
});

describe('config-write-contention-657', () => {
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-657-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return realpathPhysical(dir);
}

// Publish the competing bytes when the real writer opens its sibling temp, after it read its input.
function compete(t, file, prefix, contents) {
  const open = fs.openSync;
  let fired = false;
  t.mock.method(fs, 'openSync', function (name, ...args) {
    if (!fired && typeof name === 'string' && path.dirname(name) === path.dirname(file) &&
        path.basename(name).startsWith(prefix + '.') && name.endsWith('.tmp')) {
      fired = true;
      fs.writeFileSync(file, contents, { mode: 0o600 });
    }
    return open.call(fs, name, ...args);
  });
  return () => {
    assert.equal(fired, true, 'the competing writer ran');
    assert.equal(fs.readFileSync(file, 'utf8'), contents);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => /\.(tmp|lock)$/.test(name)), []);
  };
}

for (const existing of [true, false]) {
  test(`#657: config preserves an external ${existing ? 'edit' : 'create'} during save`, (t) => {
    const configDir = fixture(t);
    const file = path.join(configDir, 'config.json');
    if (existing) fs.writeFileSync(file, '{"mouse":true}\n', { mode: 0o600 });
    const check = compete(t, file, '.config', '{"theme":"dracula","mouse":false}\n');
    const res = saveConfigSafe({ density: 'compact' }, { configDir });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'ECONFLICT');
    check();
  });
}

test('#657: a stale CLI or TUI pin map cannot remove a newer pin', (t) => {
  const configDir = fixture(t);
  const original = loadConfigReadOnly({ configDir });
  assert.equal(saveConfigSafe({ pinnedVersions: { b: '2' } }, { configDir }).ok, true);
  const stale = saveConfigSafe({ pinnedVersions: { a: '1' } }, {
    configDir, expectedFields: { pinnedVersions: original.pinnedVersions },
  });
  assert.equal(stale.code, 'ECONFLICT');
  assert.deepEqual(loadConfigReadOnly({ configDir }).pinnedVersions, { b: '2' });
});

test('#657: environment ID creation honors an opt-out made after the initial read', (t) => {
  const configDir = fixture(t);
  const config = loadConfigReadOnly({ configDir });
  assert.equal(saveConfigSafe({ shareEnvironmentId: false }, { configDir }).ok, true);
  assert.deepEqual(ensureEnvironmentId({ configDir, config }), {
    environmentId: null, optedOut: true, persisted: false,
  });
  assert.equal(loadConfigReadOnly({ configDir }).environmentId, null);
});

test('#657: marker replacement preserves an intervening change and leaves remote control disabled', (t) => {
  const configDir = fixture(t);
  const file = path.join(configDir, 'remote-revocation');
  const check = compete(t, file, '.remote-revocation', '12345678-1234-4321-8123-123456789012\n');
  const res = saveConfigSafe({ remoteControlEnabled: false }, { configDir });
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(loadConfigReadOnly({ configDir }).remoteControlEnabled, false);
  check();
});

test('#657: startup path-check preserves a competing silence list', (t) => {
  const configDir = fixture(t);
  const file = path.join(configDir, 'path-check.json');
  assert.equal(silencePathCheck('initial', { configDir }).ok, true);
  const check = compete(t, file, '.hm-tmp', '{"silenced":["initial","other"]}\n');
  assert.equal(silencePathCheck('mine', { configDir }).ok, false);
  check();
});

test('#657: the WSL cache preserves a competing distro scan', (t) => {
  const file = path.join(fixture(t), 'wsl-cache.json');
  fs.writeFileSync(file, '{}\n', { mode: 0o600 });
  const check = compete(t, file, '.wsl-cache', '{"other":{"distro":"other","scanned":true}}\n');
  saveWslDistroCache('mine', { scanned: true }, file);
  check();
});

for (const positional of [['pin', 'mine', '1'], ['reset']]) {
  test(`#657: hm config ${positional[0]} preserves an edit between its read or backup and its write`, async (t) => {
    const dir = fixture(t);
    const configDir = path.join(dir, 'config');
    const isolated = {
      HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir,
      HM_CONFIG_DIR: configDir, HM_CACHE_DIR: path.join(dir, 'cache'), HM_BACKUP_DIR: path.join(dir, 'backup'),
    };
    for (const [key, value] of Object.entries(isolated)) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
    const { cmdConfig } = await import('../src/cli/config.js');
    assert.equal(saveConfigSafe({ pinnedVersions: { original: '1' } }, { configDir }).ok, true);
    const file = path.join(configDir, 'config.json');
    const link = fs.linkSync;
    const rival = '{"pinnedVersions":{"concurrent":"2"}}\n';
    let fired = false;
    t.mock.method(fs, 'linkSync', (from, to) => {
      if (to === file + '.lock' && !fired) {
        fired = true;
        fs.writeFileSync(file, rival, { mode: 0o600 });
      }
      return link(from, to);
    });
    await assert.rejects(cmdConfig({ positional, flags: new Set(['--yes', '--quiet']) }), /changed/i);
    assert.equal(fired, true);
    assert.equal(fs.readFileSync(file, 'utf8'), rival);
  });
}

test('#657: WSL cache and PATH silence saves preserve symlinks and their targets',
  { skip: process.platform === 'win32' }, (t) => {
    const configDir = fixture(t);
    const target = path.join(configDir, 'target');
    const bytes = '{"other":"keep"}\n';
    fs.writeFileSync(target, bytes, { mode: 0o600 });
    const wsl = path.join(configDir, 'wsl-cache.json');
    const silence = path.join(configDir, 'path-check.json');
    fs.symlinkSync(target, wsl);
    fs.symlinkSync(target, silence);
    saveWslDistroCache('mine', { scanned: true }, wsl);
    assert.equal(silencePathCheck('mine', { configDir }).ok, false);
    assert.equal(fs.lstatSync(wsl).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(silence).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(target, 'utf8'), bytes);
  });
});

describe('publish-no-replace-657', () => {
const nativePlatform = ['darwin', 'linux', 'win32'].includes(process.platform);
const run = promisify(execFile);

// Check the native operation on the same volume as the test fixtures, independently of production.
function probeNativeMove(dir) {
  const probe = (cmd, args, opts = {}) => childProcess.spawnSync(cmd, args, {
    cwd: dir, env: {}, shell: false, stdio: 'ignore', timeout: process.platform === 'win32' ? 45_000 : 15_000, ...opts,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-probe-move-'));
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

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-noreplace-'));
  const tmp = path.join(dir, "stage [$x] 'é'");
  const dest = path.join(dir, "dest; $x 'é'");
  t.after(() => {
    // exFAT on macOS lists decomposed names and AppleDouble companions. Unlink the
    // original names first so the filesystem also removes their metadata.
    for (const file of [tmp, dest]) {
      const entry = fs.lstatSync(file, { throwIfNoEntry: false });
      if (entry && !entry.isDirectory()) fs.unlinkSync(file);
    }
    rmTemp(dir);
  });
  fs.writeFileSync(tmp, 'complete\n', { mode: 0o600 });
  return { dir, tmp, dest, initialEntries: fs.readdirSync(dir).sort() };
}

test('#657: native no-replace move publishes complete bytes and consumes the temp', { skip: needsNativeMove }, (t) => {
  const { tmp, dest } = fixture(t);
  publishNoReplace(tmp, dest);
  assert.equal(fs.existsSync(tmp), false);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'complete\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(dest).mode & 0o777, 0o600);
});

test('#657: native no-replace move preserves an existing file, directory or dangling symlink', { skip: needsNativeMove }, (t) => {
  const { tmp, dest } = fixture(t);
  fs.writeFileSync(dest, 'other writer\n', { mode: 0o600 });
  assert.throws(() => publishNoReplace(tmp, dest), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'other writer\n');
  fs.unlinkSync(dest);
  fs.mkdirSync(dest);
  assert.throws(() => publishNoReplace(tmp, dest), { code: 'EEXIST' });
  assert.equal(fs.statSync(dest).isDirectory(), true);
  if (process.platform !== 'win32') {
    fs.rmdirSync(dest);
    fs.symlinkSync('absent', dest);
    assert.throws(() => publishNoReplace(tmp, dest), { code: 'EEXIST' });
    assert.equal(fs.readlinkSync(dest), 'absent');
  }
  assert.equal(fs.readFileSync(tmp, 'utf8'), 'complete\n');
});

test('#657: two native publishers have one winner', { skip: needsNativeMove }, async (t) => {
  const { dir, tmp, dest } = fixture(t);
  const other = path.join(dir, 'second-stage');
  fs.writeFileSync(other, 'second\n', { mode: 0o600 });
  const url = new URL('../src/publish-no-replace.js', import.meta.url);
  const script = `import { publishNoReplace } from ${JSON.stringify(url.href)};
    try { publishNoReplace(process.argv[1], process.argv[2]); console.log('OK'); }
    catch (e) { console.log(e.code); }`;
  const results = await Promise.all([tmp, other].map((file) =>
    run(process.execPath, ['--input-type=module', '-e', script, file, dest], { timeout: process.platform === 'win32' ? 60_000 : 30_000 })
  ));
  const statuses = results.map((res) => res.stdout.trim());
  assert.deepEqual([...statuses].sort(), ['EEXIST', 'OK']);
  assert.equal(fs.readFileSync(dest, 'utf8'), statuses[0] === 'OK' ? 'complete\n' : 'second\n');
});

test('#657: native no-replace reports a directory permission failure', {
  skip: needsNativeMove || process.platform === 'win32' || process.getuid?.() === 0,
}, (t) => {
  const { dir, tmp, dest } = fixture(t);
  fs.chmodSync(dir, 0o500);
  try {
    assert.throws(() => publishNoReplace(tmp, dest), (err) => ['EACCES', 'EPERM'].includes(err.code));
    assert.equal(fs.readFileSync(tmp, 'utf8'), 'complete\n');
    assert.equal(fs.existsSync(dest), false);
  } finally {
    fs.chmodSync(dir, 0o700);
  }
});

test('#657: unsupported filesystems and missing helpers leave the temp and destination alone', { skip: !nativePlatform }, (t) => {
  const { tmp, dest } = fixture(t);
  for (const result of [
    { status: 0, stdout: 'ENOTSUP\n' },
    { status: 0, stdout: 'EOPNOTSUPP\n' },
    { status: null, error: Object.assign(new Error(), { code: 'ENOENT' }) },
    { status: 0, stdout: '' },
  ]) {
    const mock = t.mock.method(childProcess, 'spawnSync', (_exe, _args, options) => {
      assert.equal(options.shell, false);
      assert.equal(path.isAbsolute(_exe), true);
      assert.equal(options.env.PYTHONPATH, undefined);
      assert.equal(options.env.RUBYOPT, undefined);
      assert.equal(options.timeout, process.platform === 'win32' ? 45_000 : 15_000);
      return result;
    });
    try {
      assert.throws(() => publishNoReplace(tmp, dest), { code: 'ENOTSUP' });
    } finally {
      mock.mock.restore();
    }
    assert.equal(fs.readFileSync(tmp, 'utf8'), 'complete\n');
    assert.equal(fs.existsSync(dest), false);
  }
});

function unsupportedLink() {
  throw Object.assign(new Error('Hard links unavailable'), { code: 'ENOTSUP' });
}

test('#657: sync creation on a volume without hard links honors native helper availability', (t) => {
  const { dir, dest, initialEntries } = fixture(t);
  t.mock.method(fs, 'linkSync', unsupportedLink);
  const res = writeManagedFileAtomic(dir, dest, 'complete rules\n', { expectedHash: null });
  if (nativeMove) {
    assert.equal(res.ok, true, res.error);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'complete rules\n');
  } else {
    assert.equal(res.code, 'ENOTSUP');
    assert.deepEqual(fs.readdirSync(dir).sort(), initialEntries);
  }
});

test('#657: strict lock creation fails cleanly on an unsupported volume', (t) => {
  const { dir, initialEntries } = fixture(t);
  const lock = path.join(dir, 'config.json.lock');
  t.mock.method(fs, 'linkSync', unsupportedLink);
  t.mock.method(childProcess, 'spawnSync', () => ({ status: 0, stdout: 'ENOTSUP' }));
  assert.throws(() => acquireWriterLock(lock, { waitMs: 0, requireDeadOwner: true }), { code: 'ENOTSUP' });
  assert.deepEqual(fs.readdirSync(dir).sort(), initialEntries);
});

test('#657: a host without native publication refuses a strict lock when hard links fail', {
  skip: nativeMove ? 'the volume supports native publication' : false,
}, (t) => {
  const { dir, initialEntries } = fixture(t);
  t.mock.method(fs, 'linkSync', unsupportedLink);
  assert.throws(() => acquireWriterLock(path.join(dir, 'missing.lock'), { waitMs: 0, requireDeadOwner: true }), { code: 'ENOTSUP' });
  assert.deepEqual(fs.readdirSync(dir).sort(), initialEntries);
});

test('#657: native lock publication leaves a complete owner recoverable after SIGKILL', { skip: needsNativeMove }, (t) => {
  const { dir, initialEntries } = fixture(t);
  const lock = path.join(dir, 'config.json.lock');
  const url = new URL('../src/file-lock.js', import.meta.url);
  const child = childProcess.spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import childProcess from 'node:child_process';
    import { acquireWriterLock } from ${JSON.stringify(url.href)};
    fs.linkSync = ${unsupportedLink.toString()};
    const realSpawn = childProcess.spawnSync;
    childProcess.spawnSync = (...args) => {
      const result = realSpawn(...args);
      if (result.status === 0 && result.stdout.trim() === 'OK') process.kill(process.pid, 'SIGKILL');
      return result;
    };
    acquireWriterLock(process.argv[1], { waitMs: 0, requireDeadOwner: true });
  `, lock], { env: withoutV8Coverage(), encoding: 'utf8', timeout: 30_000 });
  assert.ifError(child.error);
  if (process.platform !== 'win32' || child.signal) assert.equal(child.signal, 'SIGKILL', child.stderr);
  else assert.ok(Number.isInteger(child.status) && child.status !== 0, child.stderr);
  const owner = fs.readFileSync(lock, 'utf8').split('.');
  assert.equal(owner[0], String(child.pid));
  assert.match(owner[1], /^[0-9a-f]{16}$/);
  assert.equal(owner[2], OWNER_SCOPE);
  t.mock.method(fs, 'linkSync', unsupportedLink);
  const opts = { waitMs: 250, requireDeadOwner: true };
  const release = acquireWriterLock(lock, opts);
  assert.equal(typeof release, 'function');
  assert.equal(acquireWriterLock(lock, { ...opts, waitMs: 0 }), null, 'a living owner remains exclusive');
  release();
  assert.deepEqual(fs.readdirSync(dir).sort(), initialEntries);
});
});

describe('strict-lock-drafts-657', () => {
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-lock-draft-'));
  t.after(() => rmTemp(dir));
  return { dir, lock: path.join(dir, 'writer.lock') };
}

const strict = (lock, waitMs = 0) => acquireWriterLock(lock, { waitMs, requireDeadOwner: true });

test('#657 a synchronous writer reports contention immediately for its own async lock', async t => {
  const { lock } = fixture(t);
  let release;
  try {
    release = await tryStrictWriterLockAsync(lock);
  } catch (err) {
    if (err.code !== 'ENOTSUP') throw err;
    t.skip('this volume cannot publish a strict lock');
    return;
  }
  assert.ok(release);
  try {
    const token = fs.readFileSync(lock, 'utf8');
    assert.equal(token.split('.')[0], String(process.pid));
    const wait = t.mock.method(Atomics, 'wait');
    const helper = t.mock.method(childProcess, 'spawnSync', () => { throw new Error('Unexpected helper'); });
    const links = t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('No links'), { code: 'ENOTSUP' }); });
    assert.equal(strict(lock, 60), null);
    assert.equal(wait.mock.callCount(), 0);
    assert.equal(helper.mock.callCount(), 0);
    assert.equal(fs.readFileSync(lock, 'utf8'), token);
    links.mock.restore();
    helper.mock.restore();
  } finally {
    await release();
  }
  const next = strict(lock);
  assert.ok(next);
  next();
});

test('#657 a synchronous writer can wait for another worker thread to release a strict lock', async t => {
  const { lock } = fixture(t);
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const script = `
    import { parentPort, workerData } from 'node:worker_threads';
    const { tryStrictWriterLockAsync } = await import(workerData.module);
    let release;
    try {
      release = await tryStrictWriterLockAsync(workerData.lock);
      if (!release) throw new Error('Worker failed to acquire the uncontended lock');
      parentPort.postMessage('acquired');
    } catch (err) {
      if (err.code !== 'ENOTSUP') throw err;
      parentPort.postMessage('unsupported');
    }
    if (release) {
      Atomics.wait(workerData.gate, 0, 0, 30000);
      await release();
    }`;
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(script)}`), {
    workerData: { lock, gate, module: new URL('../src/file-lock.js', import.meta.url).href },
    execArgv: [],
  });
  const exited = new Promise(resolve => worker.once('exit', resolve));
  const signalRelease = () => {
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
  };
  try {
    const [state] = await once(worker, 'message');
    if (state === 'unsupported') {
      t.skip('this volume cannot publish a strict lock');
      return;
    }
    assert.equal(fs.readFileSync(lock, 'utf8').split('.')[0], String(process.pid));
    const wait = Atomics.wait;
    const waits = t.mock.method(Atomics, 'wait', (...args) => {
      // The holder is still active until the main thread reaches its contention wait.
      signalRelease();
      return wait(...args);
    });
    const release = strict(lock, 5000);
    assert.ok(release, 'another event loop can release the lock while this one waits');
    release();
    assert.ok(waits.mock.callCount() > 0);
  } finally {
    signalRelease();
    await exited;
  }
});

test('#657 a strict writer detects its own lock before async publication returns', async t => {
  const { lock } = fixture(t);
  const link = fs.promises.link;
  const waits = t.mock.method(Atomics, 'wait', () => 'timed-out');
  let checked = false;
  let linkUnavailable = false;
  t.mock.method(fs.promises, 'link', async (from, to) => {
    try { await link(from, to); }
    catch (err) { if (to === lock) linkUnavailable = true; throw err; }
    if (to === lock) {
      checked = true;
      assert.equal(strict(lock, 40), null);
      assert.equal(waits.mock.callCount(), 0);
    }
  });
  let release;
  try { release = await tryStrictWriterLockAsync(lock); }
  catch (err) { if (err.code !== 'ENOTSUP') throw err; }
  if (release) await release();
  if (linkUnavailable) t.skip('this checkpoint needs working hard links');
  else assert.ok(checked, 'restore must publish an owner before it returns');
});

test('#657 the same PID in a different scope keeps the normal contention wait', t => {
  const { lock } = fixture(t);
  const token = `${process.pid}.owner.other-scope`;
  fs.writeFileSync(lock, token, { flag: 'wx', mode: 0o600 });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => ++elapsed);
  const wait = t.mock.method(Atomics, 'wait', () => 'timed-out');
  assert.equal(strict(lock, 4), null);
  assert.ok(wait.mock.callCount() > 0);
  assert.equal(fs.readFileSync(lock, 'utf8'), token);
});

for (const asyncLock of [false, true]) {
  const label = asyncLock ? 'asynchronous' : 'synchronous';
  const acquire = asyncLock ? tryStrictWriterLockAsync : strict;

  test(`#657 the ${label} owner drops its local token on release`, async t => {
    const { lock } = fixture(t);
    let release;
    try { release = await acquire(lock); }
    catch (err) {
      if (err.code !== 'ENOTSUP') throw err;
      t.skip('this volume cannot publish a strict lock');
      return;
    }
    assert.ok(release);
    const token = fs.readFileSync(lock, 'utf8');
    let elapsed = 0;
    t.mock.method(performance, 'now', () => ++elapsed);
    const waits = t.mock.method(Atomics, 'wait', () => 'timed-out');
    assert.equal(strict(lock, 4), null);
    assert.equal(waits.mock.callCount(), 0);
    await release();
    fs.writeFileSync(lock, token, { flag: 'wx', mode: 0o600 });
    assert.equal(strict(lock, 4), null);
    assert.ok(waits.mock.callCount() > 0);
    assert.equal(fs.readFileSync(lock, 'utf8'), token);
  });

  test(`#657 a failed first write cleans up the ${label} writer's partial draft`, async t => {
    const { dir, lock } = fixture(t);
    const failure = Object.assign(new Error('Simulated full disk'), { code: 'ENOSPC' });
    if (asyncLock) {
      const open = fs.promises.open;
      t.mock.method(fs.promises, 'open', async (...args) => {
        const handle = await open(...args);
        if (String(args[0]).endsWith('.tmp')) {
          t.mock.method(handle, 'writeFile', async () => { await handle.write('partial'); throw failure; });
        }
        return handle;
      });
    } else {
      t.mock.method(fs, 'writeFileSync', fd => {
        assert.equal(typeof fd, 'number', 'the exclusive open must succeed before the first write');
        fs.writeSync(fd, 'partial');
        throw failure;
      });
    }
    await assert.rejects(async () => acquire(lock), { code: 'ENOSPC' });
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test(`#657 an exclusive open failure preserves another writer's ${label} draft`, async t => {
    const { dir, lock } = fixture(t);
    // Force the randomly named draft to collide without relying on chance.
    const bytes = Buffer.alloc(8, 7);
    t.mock.method(crypto, 'randomBytes', () => bytes);
    const draft = `${lock}.${process.pid}.${bytes.toString('hex')}.${OWNER_SCOPE}.tmp`;
    fs.writeFileSync(draft, 'other writer', { flag: 'wx', mode: 0o600 });
    const existing = fs.readdirSync(dir).sort();
    assert.equal(await acquire(lock), null);
    assert.deepEqual(fs.readdirSync(dir).sort(), existing);
    assert.equal(fs.readFileSync(draft, 'utf8'), 'other writer');
  });
}
});

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBackupSnapshot, createBackupSnapshotAsync } from '../../src/backup.js';
import { GLOBAL_FLAGS, ROOT_ALLOWED_FLAGS } from '../../src/cli/shared.js';
import { readRegularFileNoFollowSafe } from '../../src/fs-safe.js';
import { isHardLinkUnavailable } from '../../src/publish-no-replace.js';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bin = path.join(root, 'bin', 'hm.js');

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-376-'));
  t.after(() => rmTemp(dir));
  return fs.realpathSync(dir);
}

function runHm(dir, args, status = 0) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
      XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_DATA_HOME: dir,
      HM_CONFIG_DIR: dir, HM_CACHE_DIR: dir, HM_REMOTE_URL: '', HM_REMOTE_TOKEN: '',
      NO_COLOR: '1', HM_NO_WELCOME: '1',
    },
    encoding: 'utf8', shell: false, timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  return result;
}

function section(output, title) {
  const heading = title + ':\n';
  assert.ok(output.includes(heading), title);
  return output.split(heading)[1].split('\n\n')[0];
}

test('#376 unknown remote action takes precedence over target lookup', (t) => {
  const dir = sandbox(t);
  const error = runHm(dir, ['remote', 'not-a-subaction'], 2);
  assert.match(error.stderr, /Unknown `hm remote` subcommand "not-a-subaction"/);
  assert.equal(error.stdout, '');
  for (const action of ['info', 'ping']) {
    assert.match(runHm(dir, ['remote', action], 1).stderr, /No active local hm remote-control sessions/);
  }
  for (const alias of ['ls', 'list']) {
    assert.equal(JSON.parse(runHm(dir, ['remote', alias, '--json']).stdout).count, 0);
  }
});

test('#377 scoped help shows complete, aligned option names', (t) => {
  const dir = sandbox(t);
  for (const [cmd, expected] of [
    ['doctor', ['--allow-workspace-mcp']],
    ['remote', ['--allow-insecure-lan', '--remote-readonly', '--remote-allow-insecure-lan', '--remote-tls-cert']],
    ['status', ['--fresh']],
  ]) {
    const lines = section(runHm(dir, [cmd, '--help']).stdout, 'Options').split('\n');
    const rows = lines.map((line) => /^  (\S+)( +)(\S.*)$/.exec(line));
    assert.ok(rows.every(Boolean), cmd);
    const flags = rows.map((row) => row[1]);
    for (const flag of expected) assert.ok(flags.includes(flag), flag);
    const width = Math.max(16, ...flags.map((flag) => flag.length));
    for (const [, flag, gap] of rows) assert.equal(flag.length + gap.length, width + 1, flag);
  }
});

test('#378 root and scoped help agree on global flags and help topics', (t) => {
  const dir = sandbox(t);
  const general = runHm(dir, ['--help']).stdout;
  assert.match(section(general, 'Usage'), /^  hm version\s+/m);
  assert.equal(runHm(dir, ['help']).stdout, general);
  const help = runHm(dir, ['help', '--help']).stdout;
  assert.equal(section(help, 'Usage').trim(), 'hm help [subcommand]');
  assert.equal(runHm(dir, ['help', '-h']).stdout, help);
  const doctor = runHm(dir, ['doctor', '--help']).stdout;
  assert.equal(runHm(dir, ['help', 'doctor']).stdout, doctor);
  const globals = section(general, 'Global Options');
  assert.equal(section(help, 'Global Options'), globals);
  assert.equal(section(doctor, 'Global Options'), globals);
  assert.deepEqual(globals.split('\n').map((line) => line.trim().split(/\s+/)[0]), GLOBAL_FLAGS);
});

test('#378 the installed man page documents every root option in its proper section', () => {
  const man = fs.readFileSync(path.join(root, 'man', 'hm.1'), 'utf8').replaceAll('\\-', '-');
  const rootOptions = man.split('.SH ROOT OPTIONS\n')[1]?.split('.SH ')[0];
  const globals = man.split('.SH GLOBAL OPTIONS\n')[1]?.split('.SH ')[0];
  for (const flag of ROOT_ALLOWED_FLAGS) {
    const block = GLOBAL_FLAGS.includes(flag) ? globals : rootOptions;
    assert.ok(block?.includes('.B ' + flag + '\n'), flag);
  }
});

function store(t) {
  const homeDir = sandbox(t);
  const backupDir = path.join(homeDir, 'backups');
  fs.mkdirSync(backupDir);
  const target = path.join(homeDir, 'settings.json');
  fs.writeFileSync(target, '{}');
  return { opts: { homeDir, backupDir, targets: [target] }, lock: path.join(backupDir, '.store.lock') };
}

// Keep the owner alive until the parent observes contention, then release on request.
const ownerScript = `
  const fs = require('node:fs');
  const lock = process.argv[1];
  const fd = fs.openSync(lock, 'wx', 0o600);
  fs.writeSync(fd, JSON.stringify({ pid: process.pid }));
  process.on('disconnect', () => process.exit());
  process.once('message', () => {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
    process.disconnect();
  });
  process.send('ready');
`;

for (const [kind, snapshot] of [['sync', createBackupSnapshot], ['async', createBackupSnapshotAsync]]) {
  test(`#379 ${kind} backup reports a busy owner and succeeds after release`, { timeout: 15_000 }, async (t) => {
    const { opts, lock } = store(t);
    const owner = spawn(process.execPath, ['-e', ownerScript, lock], {
      // #431: disposable lock owner that `owner.kill()` can stop; keep it out of V8 coverage
      cwd: os.tmpdir(), env: withoutV8Coverage(), stdio: ['ignore', 'ignore', 'inherit', 'ipc'], shell: false,
    });
    const exited = once(owner, 'exit');
    const stopOwner = () => {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill();
    };
    t.signal.addEventListener('abort', stopOwner, { once: true });
    try {
      const [message] = await Promise.race([once(owner, 'message'), exited]);
      assert.equal(message, 'ready');
      const busy = await snapshot({ ...opts, lockTimeoutMs: 0 });
      assert.equal(busy.code, 'ELOCKED', busy.error);
      assert.match(busy.error, /locked by another hm process/);
      assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, owner.pid);

      const open = fs.openSync;
      let attempts = 0;
      t.mock.method(fs, 'openSync', function (file, flags, ...rest) {
        if (file === lock && (flags & fs.constants.O_EXCL)) {
          attempts++;
          if (attempts === 1) {
            try { return open(file, flags, ...rest); }
            finally { owner.send('release'); }
          }
        }
        return open(file, flags, ...rest);
      });
      const result = await snapshot({ ...opts, lockTimeoutMs: 3000 });
      assert.equal(result.ok, true, result.error);
      assert.ok(attempts >= 2);
      assert.equal(fs.existsSync(lock), false);
    } finally {
      t.signal.removeEventListener('abort', stopOwner);
      stopOwner();
      await exited;
    }
  });

  test(`#379 ${kind} backup bounds retries when the contested lock disappears`, async (t) => {
    const { opts, lock } = store(t);
    const open = fs.openSync;
    let attempts = 0;
    t.mock.method(fs, 'openSync', function (file, flags, ...rest) {
      if (file === lock && (flags & fs.constants.O_EXCL)) {
        assert.ok(++attempts < 30, 'unbounded acquisition attempts');
        throw Object.assign(new Error('contended'), { code: 'EEXIST' });
      }
      return open(file, flags, ...rest);
    });
    const busy = await snapshot({ ...opts, lockTimeoutMs: 35 });
    assert.equal(busy.code, 'ELOCKED', busy.error);
    assert.match(busy.error, /locked by another hm process/);
  });
}

for (const code of ['EACCES', 'EPERM', 'EBUSY']) {
test(`#379 Windows ${code} during acquisition and lock inspection reports contention`, {
  skip: process.platform !== 'win32',
}, (t) => {
  const { opts, lock } = store(t);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
  const denied = () => Object.assign(new Error('sharing violation'), { code });
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', function (file, flags, ...rest) {
    if (file === lock && (flags & fs.constants.O_EXCL)) throw denied();
    return open(file, flags, ...rest);
  });
  const native = fs.realpathSync.native;
  t.mock.method(fs.realpathSync, 'native', function (file, ...rest) {
    if (file === lock) throw denied();
    return native(file, ...rest);
  });
  const result = createBackupSnapshot({ ...opts, lockTimeoutMs: 0 });
  assert.equal(result.code, 'ELOCKED', result.error);
  assert.match(result.error, /locked by another hm process/);
});
}

// #556: Windows resolves a file unlinked while open to `\\$Extend\\$Deleted\\...`. `noFollow: 0` selects
// that canonical-path check on every platform.
for (const [name, during, expected] of [
  ['released', (lock) => fs.unlinkSync(lock), 'missing'],
  ['replaced', (lock) => {
    // Move the open file aside so Windows can immediately create the next owner at the old name.
    fs.renameSync(lock, lock + '.previous');
    fs.writeFileSync(lock, 'next owner');
  }, 'error'],
  ['unchanged but resolving elsewhere', () => {}, 'invalid'],
]) {
  test(`#556 a lock ${name} during the canonical-path check reads as ${expected}`, (t) => {
    const { lock } = store(t);
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid }));
    const native = fs.realpathSync.native;
    let calls = 0;
    t.mock.method(fs.realpathSync, 'native', function (file, ...rest) {
      if (file !== lock) return native(file, ...rest);
      if (++calls === 1) during(lock);
      return path.join(path.dirname(lock), '$Deleted', 'gone');
    });
    assert.equal(readRegularFileNoFollowSafe(lock, { noFollow: 0 }).status, expected);
    if (name === 'replaced') assert.equal(fs.readFileSync(lock, 'utf8'), 'next owner');
  });
}

// Model a delete-pending entry: Windows can deny metadata access until our reader closes.
for (const [afterClose, expected] of [['released', 'missing'], ['replaced', 'error'], ['directory', 'invalid'], ['denied', 'error']]) {
  test(`#756 EPERM during the canonical-path check with a ${afterClose} lock reads as ${expected}`, (t) => {
    const { lock } = store(t);
    fs.writeFileSync(lock, 'first owner');
    const open = fs.openSync;
    const close = fs.closeSync;
    const lstat = fs.lstatSync;
    const native = fs.realpathSync.native;
    const denied = () => Object.assign(new Error('delete pending'), { code: 'EPERM' });
    let reader = null;
    let pending = false;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      const fd = open(file, ...args);
      if (file === lock && !pending) reader = fd;
      return fd;
    });
    t.mock.method(fs.realpathSync, 'native', (file, ...args) => {
      if (file !== lock) return native(file, ...args);
      pending = true;
      throw denied();
    });
    t.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (file === lock && pending && (reader !== null || afterClose === 'denied')) throw denied();
      return lstat(file, ...args);
    });
    t.mock.method(fs, 'closeSync', (fd) => {
      close(fd);
      if (fd !== reader) return;
      reader = null;
      if (afterClose === 'denied') return;
      fs.unlinkSync(lock);
      if (afterClose === 'replaced') fs.writeFileSync(lock, 'next owner');
      if (afterClose === 'directory') fs.mkdirSync(lock);
    });
    const result = readRegularFileNoFollowSafe(lock, { noFollow: 0 });
    assert.deepEqual(result, { status: expected, raw: null, st: null });
    assert.equal(pending, true);
    if (afterClose === 'replaced') assert.equal(fs.readFileSync(lock, 'utf8'), 'next owner');
  });
}

test('#379 a directory or symlink at the lock path still fails as invalid', async (t) => {
  const { opts, lock } = store(t);
  fs.mkdirSync(lock);
  const directory = createBackupSnapshot({ ...opts, lockTimeoutMs: 0 });
  assert.equal(directory.code, 'EACCES', directory.error);
  assert.match(directory.error, /Refused symlinked or invalid backup store lockfile/);
  fs.rmdirSync(lock);

  if (process.platform === 'win32') {
    // A directory junction works without Windows Developer Mode or elevation.
    const target = path.join(opts.homeDir, 'target-dir');
    fs.mkdirSync(target);
    fs.symlinkSync(target, lock, 'junction');
  } else {
    fs.symlinkSync(opts.targets[0], lock);
  }
  const link = await createBackupSnapshotAsync({ ...opts, lockTimeoutMs: 0 });
  assert.equal(link.code, 'EACCES', link.error);
  assert.match(link.error, /Refused symlinked or invalid backup store lockfile/);
  assert.ok(fs.lstatSync(lock).isSymbolicLink());
});

test('#1180 readRegularFileNoFollowSafe accepts a hard-linked regular file when realpathSync.native returns the sibling link', (t) => {
  const { lock } = store(t);
  const sibling = `${lock}.stage.tmp`;
  fs.writeFileSync(sibling, 'machine-id-123\n', { mode: 0o600 });
  try {
    fs.linkSync(sibling, lock);
  } catch (err) {
    if (isHardLinkUnavailable(err?.code)) {
      t.skip(`hard links unsupported on temp volume (${err.code})`);
      return;
    }
    throw err;
  }

  const native = fs.realpathSync.native;
  const mock = t.mock.method(fs.realpathSync, 'native', function (file, ...rest) {
    if (file === lock) return native(sibling, ...rest);
    return native(file, ...rest);
  });
  try {
    const res = readRegularFileNoFollowSafe(lock, { noFollow: 0, maxBytes: 256 });
    assert.equal(res.status, 'ok');
    assert.equal(res.raw, 'machine-id-123\n');
    assert.equal(res.truncated, false);
  } finally {
    mock.mock.restore();
  }

  // Transient EPERM/EACCES/EBUSY inspecting the sibling hard link returns retryable 'error', not 'invalid'.
  const realLstatSync = fs.lstatSync;
  const siblingReal = native(sibling);
  const rpMock = t.mock.method(fs.realpathSync, 'native', function (file, ...rest) {
    if (file === lock) return siblingReal;
    return native(file, ...rest);
  });
  const lstatMock = t.mock.method(fs, 'lstatSync', function (file, ...rest) {
    if (file === siblingReal) throw Object.assign(new Error('delete pending'), { code: 'EPERM' });
    return realLstatSync.call(fs, file, ...rest);
  });
  try {
    assert.equal(readRegularFileNoFollowSafe(lock, { noFollow: 0, maxBytes: 256 }).status, 'error');
  } finally {
    lstatMock.mock.restore();
    rpMock.mock.restore();
  }

  // A hard-linked file whose canonical path resolves to a DIFFERENT inode must still be rejected.
  const other = `${lock}.other`;
  fs.writeFileSync(other, 'different-file\n', { mode: 0o600 });
  const badMock = t.mock.method(fs.realpathSync, 'native', function (file, ...rest) {
    if (file === lock) return native(other, ...rest);
    return native(file, ...rest);
  });
  try {
    assert.equal(readRegularFileNoFollowSafe(lock, { noFollow: 0, maxBytes: 256 }).status, 'invalid');
  } finally {
    badMock.mock.restore();
  }

  // A symlink pointing to a hard-linked regular file must still be rejected as invalid.
  if (process.platform !== 'win32') {
    const sym = `${lock}.symlink`;
    fs.symlinkSync(lock, sym);
    assert.equal(readRegularFileNoFollowSafe(sym, { noFollow: 0, maxBytes: 256 }).status, 'invalid');
  }
});

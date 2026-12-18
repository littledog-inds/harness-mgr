import assert from 'node:assert/strict';
import childProcess, { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { rmTemp } from '../helpers/rm-temp.js';
import { publishNoReplace } from '../../src/publish-no-replace.js';
import { acquireWriterLock, OWNER_SCOPE } from '../../src/file-lock.js';
import { writeManagedFileAtomic } from '../../src/sync/drift-store.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../../src/win-system-root.js';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';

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
  const url = new URL('../../src/publish-no-replace.js', import.meta.url);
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
  const url = new URL('../../src/file-lock.js', import.meta.url);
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

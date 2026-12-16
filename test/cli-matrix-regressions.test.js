import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBackupSnapshot, createBackupSnapshotAsync } from '../src/backup.js';
import { CACHE_COORD_DIR_NAME } from '../src/coord-parents.js';
import { GLOBAL_FLAGS, ROOT_ALLOWED_FLAGS } from '../src/cli/shared.js';
import { readRegularFileNoFollowSafe } from '../src/fs-safe.js';
import { isHardLinkUnavailable } from '../src/publish-no-replace.js';
import { withoutV8Coverage, disableV8CoverageForChildren } from '../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from './helpers/rm-temp.js';
import {
  buildExecutionMatrix,
  createIsolatedSandbox,
  extractCliMetadataFromSource,
  isSerialMatrixCase,
  refreshCheckExcerpt,
  runExecutionMatrix,
  runMatrixCase,
  runScheduledMatrixCases,
  DEFAULT_REPO_ROOT,
} from '../scripts/cli-matrix.mjs';

describe('cli-matrix-bugs-376-379', () => {
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
});

describe('cli-matrix-refresh-cache-569', () => {
const meta = extractCliMetadataFromSource(DEFAULT_REPO_ROOT);
const REFRESH_ALL_ID = 'json:refresh:--all --json';
const isExecuted = (c) => c.category !== 'help' && c.category !== 'invalid';

function matrixCases(sandbox, platform = process.platform) {
  return buildExecutionMatrix(meta, sandbox, { wslDryRunExit: [1], platform });
}

test('cli-matrix #569: every executed cache-writing case asks for its own cache dir, and no other case does', () => {
  const cases = matrixCases({ work: '/w', outDir: '/o' });
  const writesCache = (c) => {
    const args = Array.isArray(c.args) ? c.args : [];
    return (
      isExecuted(c) &&
      (c.command === 'refresh' ||
        (c.command === 'registry' && args.includes('update')) ||
        (c.command === 'discover' && (args.includes('--update') || args.includes('--fresh'))) ||
        (c.command === 'install' && !args.includes('--dry-run') && !args.includes('-n')))
    );
  };
  const isolated = cases.filter(writesCache);
  for (const id of [
    REFRESH_ALL_ID,
    'json:refresh:--fresh --json',
    'json:refresh:--all --wsl --json',
    'quiet:refresh:-q',
    'ascii:refresh:--ascii',
    'json:registry:update --json',
    'json:discover:--update --json',
    'opt:discover:--fresh',
    'opt:install:--no-desktop (nonexistent)',
  ]) {
    assert.ok(isolated.some((c) => c.id === id), `matrix has ${id}`);
  }
  for (const c of isolated) assert.equal(c.isolatedCache, true, c.id);
  for (const c of cases.filter((tc) => !isolated.includes(tc))) assert.ok(!c.isolatedCache, c.id);
});

test('cli-matrix #1092: only Windows serializes isolated cache writers that share the profile lock directory', () => {
  const sandbox = { work: '/w', outDir: '/o' };
  const cases = buildExecutionMatrix(meta, sandbox, { platform: 'win32' });
  const refresh = cases.find((tc) => tc.id === REFRESH_ALL_ID);
  assert.deepEqual(refresh.expectExit, [0]);
  assert.ok(!refresh.skipReason);
  assert.equal(isSerialMatrixCase(refresh), true);
  for (const tc of cases.filter((tc) => tc.isolatedCache)) {
    assert.equal(isSerialMatrixCase(tc), true, tc.id);
  }
  for (const tc of cases.filter((tc) => tc.command === 'refresh' && !isExecuted(tc))) {
    assert.equal(isSerialMatrixCase(tc), false, tc.id);
  }
  for (const tc of matrixCases(sandbox, 'linux').filter((tc) => tc.isolatedCache)) {
    assert.equal(isSerialMatrixCase(tc), false, tc.id);
  }
});

test('cli-matrix #1283: Windows refresh writers wait for parallel cases and each other', async () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    // Include the opt-in WSL writer without probing or starting a distro.
    const cases = buildExecutionMatrix(meta, { work: '/w', outDir: '/o' }, {
      platform, allowRealWsl: true, wslDryRunExit: [1],
    });
    const refresh = cases.find((tc) => tc.id === REFRESH_ALL_ID);
    const wsl = cases.find((tc) => tc.id === 'json:refresh:--all --wsl --json');
    const help = cases.find((tc) => tc.command === 'refresh' && tc.category === 'help');
    assert.ok(refresh && help && wsl && !wsl.skipReason);
    let active = 0;
    let peak = 0;
    let helpDone = false;
    const batch = [refresh, help, wsl, refresh, refresh, refresh];
    const results = await runScheduledMatrixCases(batch, 6, async (tc) => {
      if (tc === help) {
        await Promise.resolve();
        helpDone = true;
        return 'help';
      }
      if (platform === 'win32') assert.equal(helpDone, true);
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return tc === wsl ? 1 : 0;
    });
    assert.equal(peak, platform === 'win32' ? 1 : 5, platform);
    assert.deepEqual(results, platform === 'win32' ? ['help', 0, 1, 0, 0, 0] : [0, 'help', 1, 0, 0, 0]);
  }
});

test('cli-matrix #1092: a refresh exit failure reports the failed checks without child error text', async (t) => {
  t.after(disableV8CoverageForChildren());
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-1092-'));
  t.after(() => rmTemp(repoRoot));
  fs.mkdirSync(path.join(repoRoot, 'bin'));
  fs.writeFileSync(path.join(repoRoot, 'bin', 'hm.js'), `
    console.log(JSON.stringify({
      ok: false, harnesses: { cachePersisted: true },
      registry: { ok: false, persisted: false, error: 'private child error' },
      selfUpdate: { verified: true, persisted: true }
    }, null, 2));
    process.exitCode = 1;
  `);
  const { checks } = await runExecutionMatrix({ repoRoot, meta, caseId: REFRESH_ALL_ID, platform: 'win32' });
  assert.equal(checks[0].rule, 'exit-code');
  assert.match(checks[0].excerpt, /registry.persisted=false/);
  assert.doesNotMatch(checks[0].excerpt, /private child error/);
});

test('cli-matrix #569: concurrent isolated cases never see each other\'s cache; shared cases do', async (t) => {
  t.after(disableV8CoverageForChildren());
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-569-'));
  const sandbox = createIsolatedSandbox();
  t.after(() => {
    sandbox.cleanup();
    rmTemp(fixture);
  });
  // Exits 1 when another run already claimed this cache dir. The marker stays, so timing cannot hide sharing.
  const hmBin = path.join(fixture, 'hm.mjs');
  fs.writeFileSync(
    hmBin,
    `import fs from 'node:fs';
import path from 'node:path';
fs.writeFileSync(path.join(process.env.HM_CACHE_DIR, 'claimed'), '', { flag: 'wx' });
`,
    'utf8'
  );
  const run = async (tc) => {
    const results = await Promise.all(Array.from({ length: 5 }, () => runMatrixCase(tc, sandbox, { hmBin })));
    return results.map((r) => r.status).sort();
  };

  assert.deepEqual(await run({ args: [], isolatedCache: true }), [0, 0, 0, 0, 0]);
  assert.deepEqual(await run({ args: [] }), [0, 1, 1, 1, 1]);
});

function refreshCases(sandbox, platform = process.platform) {
  const [refresh] = buildExecutionMatrix(meta, sandbox, { caseId: REFRESH_ALL_ID, platform });
  assert.equal(refresh.id, REFRESH_ALL_ID);
  assert.equal(refresh.isolatedCache, true);
  return Array(5).fill(refresh);
}

test('cli-matrix #1092: five refreshes run one at a time on Windows and concurrently on Linux and macOS', async () => {
  for (const [platform, expected] of [['win32', 1], ['linux', 5], ['darwin', 5]]) {
    const cases = refreshCases({ work: '/w', outDir: '/o' }, platform);
    let active = 0;
    let peak = 0;
    const results = await runScheduledMatrixCases(cases, 5, async () => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return true;
    });
    assert.equal(results.length, 5, platform);
    assert.equal(peak, expected, platform);
  }
});

// Windows takes the lock parent from os.userInfo(), not USERPROFILE or HM_CACHE_DIR.
// Give each child a private profile before any probe starts. Keep the real ACL checks.
function refreshProfile(t, parent = os.userInfo().homedir, entry = new URL('../bin/hm.js', import.meta.url)) {
  const profile = fs.mkdtempSync(path.join(parent, 'hm-569-'));
  t.after(() => rmTemp(profile));
  const hmBin = path.join(profile, 'refresh.mjs');
  fs.writeFileSync(hmBin, `
    import os from 'node:os';
    const userInfo = os.userInfo;
    os.userInfo = (options) => ({ ...userInfo(options), homedir: ${JSON.stringify(profile)} });
    await import(${JSON.stringify(entry.href)});
  `);
  return hmBin;
}

test('cli-matrix #569: the Windows profile fixture gives each child a distinct account home', async (t) => {
  t.after(disableV8CoverageForChildren());
  const sandbox = createIsolatedSandbox();
  t.after(() => sandbox.cleanup());
  const account = path.join(sandbox.tmp, 'account.mjs');
  fs.writeFileSync(account, "import os from 'node:os'; console.log(JSON.stringify(os.userInfo().homedir));");
  const bins = Array.from({ length: 5 }, () => refreshProfile(t, sandbox.tmp, pathToFileURL(account)));
  const results = await Promise.all(bins.map((hmBin) => runMatrixCase({ args: [] }, sandbox, { hmBin })));
  const homes = results.map((res) => {
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  });
  assert.deepEqual(homes, bins.map((hmBin) => path.dirname(hmBin)));
  assert.equal(new Set(homes).size, 5);
});

async function checkRefreshBatch(t, bins) {
  t.after(disableV8CoverageForChildren());
  const sandbox = createIsolatedSandbox();
  t.after(() => sandbox.cleanup());
  const cases = refreshCases(sandbox);

  // HM_CACHE_DIR outranks HM_CONFIG_DIR for `version-cache.json`, so no run may rewrite a shared copy.
  const shared = [sandbox.cacheDir, sandbox.configDir].flatMap((dir) =>
    ['version-cache.json', 'self-update-cache.json'].map((name) => path.join(dir, name)));
  const readShared = () => shared.map((file) => fs.readFileSync(file, 'utf8'));
  const seeded = readShared();

  assert.equal(isSerialMatrixCase(cases[0]), process.platform === 'win32');
  const results = bins
    ? await Promise.all(bins.map((hmBin) => runMatrixCase(cases[0], sandbox, { hmBin, timeoutMs: 60_000 })))
    : await runScheduledMatrixCases(cases, 5, (item) =>
      runMatrixCase(item, sandbox, { timeoutMs: 60_000 }));
  assert.equal(results.length, 5);
  assert.equal(fs.readdirSync(sandbox.tmp).filter((name) => name.startsWith('case-cache-')).length, 5);
  assert.deepEqual(readShared(), seeded);

  for (const res of results) {
    assert.equal(res.status, 0, refreshCheckExcerpt(res.stdout));
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.harnesses.cachePersisted, true);
    assert.equal(payload.registry.persisted, true);
    assert.equal(payload.selfUpdate.persisted, true);
  }
}

test('cli-matrix #569 #1283: 5 `refresh --all --json` cases at concurrency 5 all persist and exit 0', async (t) => {
  await checkRefreshBatch(t);
});

test('cli-matrix #569: five Windows refreshes run concurrently with separate lock directories', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const bins = Array.from({ length: 5 }, () => refreshProfile(t));
  await checkRefreshBatch(t, bins);
  for (const hmBin of bins) {
    assert.ok(fs.statSync(path.join(path.dirname(hmBin), CACHE_COORD_DIR_NAME)).isDirectory());
  }
});

test('cli-matrix #569: the matrix runner gives a refresh case its own cache dir', async (t) => {
  t.after(disableV8CoverageForChildren());
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-569-repo-'));
  t.after(() => rmTemp(fixture));
  fs.mkdirSync(path.join(fixture, 'bin'));
  fs.writeFileSync(
    path.join(fixture, 'bin', 'hm.js'),
    `if (!/case-cache-[^\\\\/]+$/.test(process.env.HM_CACHE_DIR)) process.exit(1);\n`,
    'utf8'
  );

  const res = await runExecutionMatrix({ repoRoot: fixture, meta, caseId: 'quiet:refresh:-q' });

  assert.equal(res.checks[0].status, 'pass', res.checks[0].message);
});
});

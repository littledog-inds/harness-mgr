// #557: catch blocks in updater.js and doctor-fixers.js filter by error code. A missing path stays
// benign; EACCES / EIO are not silently treated as "absent" on paths that lead to a write or delete.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  planBackupCleanup,
  resolveLocalNpmPrefixFromInvocation,
  resolveWindowsCommand,
} from '../../src/updater.js';
import { detectBrewUninstallIdentityDrift, removeEmptiedParentDirs } from '../../src/doctor-fixers.js';

function fsError(code, target) {
  return Object.assign(new Error(`${code}: simulated failure, '${target}'`), { code });
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-557-uf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Replace `obj[key]` for the duration of the test. */
function patch(t, obj, key, impl) {
  const orig = obj[key];
  obj[key] = impl;
  t.after(() => {
    obj[key] = orig;
  });
  return orig;
}

// ---- updater.js: resolveWindowsCommand CWD-shadow probe -------------------------------------------

function winFs(statImpl) {
  return {
    statSync: statImpl,
    realpathSync: Object.assign((p) => p, { native: (p) => p }),
  };
}

for (const code of ['EACCES', 'EIO']) {
  test(`resolveWindowsCommand blocks the bare-name fallback when a CWD candidate fails with ${code}`, () => {
    const cwd = 'C:\\work\\proj';
    const res = resolveWindowsCommand('npm', {
      platform: 'win32',
      env: { PATH: '' },
      processCwd: cwd,
      fs: winFs((p) => {
        if (String(p).toLowerCase().startsWith(cwd.toLowerCase())) throw fsError(code, p);
        throw fsError('ENOENT', p);
      }),
    });
    assert.equal(res.path, null);
    assert.equal(res.blockedCwdShadow, true);
  });
}

test('resolveWindowsCommand keeps the bare-name fallback when CWD candidates are missing (ENOENT)', () => {
  const res = resolveWindowsCommand('npm', {
    platform: 'win32',
    env: { PATH: '' },
    processCwd: 'C:\\work\\proj',
    fs: winFs((p) => {
      throw fsError('ENOENT', p);
    }),
  });
  assert.equal(res.path, 'npm');
  assert.notEqual(res.blockedCwdShadow, true);
});

// ---- updater.js: isSharedOsTempDir via resolveLocalNpmPrefixFromInvocation -------------------------

test('resolveLocalNpmPrefixFromInvocation trusts no cwd when realpath fails with EACCES', (t) => {
  const dir = makeTempDir(t);
  const project = path.join(dir, 'proj');
  fs.mkdirSync(project);
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install'], project), project, 'precondition');
  const realNative = fs.realpathSync.native;
  patch(t, fs.realpathSync, 'native', (p, ...rest) => {
    if (path.resolve(String(p)) === path.resolve(project)) throw fsError('EACCES', p);
    return realNative(p, ...rest);
  });
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install'], project), null);
});

test('resolveLocalNpmPrefixFromInvocation still returns a missing (ENOENT) cwd by its resolved path', (t) => {
  const dir = makeTempDir(t);
  const missing = path.join(dir, 'not-created-yet');
  assert.equal(resolveLocalNpmPrefixFromInvocation('npm', ['install'], missing), missing);
});

// ---- updater.js: planBackupCleanup keep-latest ranking --------------------------------------------

function oldBinaries(dir) {
  return ['hm.old.1', 'hm.old.2'].map((name) => ({
    path: path.join(dir, name),
    name,
    type: 'old-binary',
    isDirectory: false,
    sizeBytes: 1,
    mtimeMs: 0,
  }));
}

for (const code of ['EACCES', 'EIO']) {
  test(`planBackupCleanup keeps (never deletes) an old binary whose stat fails with ${code}`, (t) => {
    const dir = makeTempDir(t);
    const [a, b] = oldBinaries(dir);
    const realStat = fs.statSync;
    patch(t, fs, 'statSync', (p, ...rest) => {
      if (p === a.path) throw fsError(code, p);
      if (p === b.path) return { mtimeMs: 1000 };
      return realStat(p, ...rest);
    });
    const plan = planBackupCleanup([a, b], { keepLatestOld: true });
    assert.ok(plan.kept.some((i) => i.path === a.path), 'unreadable file is kept');
    assert.ok(!plan.toRemove.some((i) => i.path === a.path), 'unreadable file is not deleted');
  });
}

test('planBackupCleanup ranks a vanished (ENOENT) old binary oldest, as before', (t) => {
  const dir = makeTempDir(t);
  const [a, b] = oldBinaries(dir);
  const realStat = fs.statSync;
  patch(t, fs, 'statSync', (p, ...rest) => {
    if (p === a.path) throw fsError('ENOENT', p);
    if (p === b.path) return { mtimeMs: 1000 };
    return realStat(p, ...rest);
  });
  const plan = planBackupCleanup([a, b], { keepLatestOld: true });
  assert.deepEqual(plan.kept.map((i) => i.path), [b.path]);
  assert.deepEqual(plan.toRemove.map((i) => i.path), [a.path]);
});

// ---- doctor-fixers.js: removeEmptiedParentDirs -----------------------------------------------------

function prunedTree(t) {
  // Native real path, as the prune fixer passes its verified realDir (macOS tmpdir is a /var ->
  // /private/var link; Windows runners hand out 8.3 short names that only .native expands)
  const root = fs.realpathSync.native(makeTempDir(t));
  const sub = path.join(root, 'a', 'b');
  fs.mkdirSync(sub, { recursive: true });
  const file = path.join(sub, 'old.jsonl');
  return { root, sub, file };
}

test('removeEmptiedParentDirs removes emptied parents and reports nothing', (t) => {
  const { root, sub, file } = prunedTree(t);
  assert.deepEqual(removeEmptiedParentDirs(root, [file]), []);
  assert.equal(fs.existsSync(sub), false);
  assert.equal(fs.existsSync(path.join(root, 'a')), false);
  assert.equal(fs.existsSync(root), true, 'the root itself is never removed');
});

for (const code of ['EACCES', 'EIO']) {
  test(`removeEmptiedParentDirs reports an rmdir failure with ${code} instead of swallowing it`, (t) => {
    const { root, sub, file } = prunedTree(t);
    const realRmdir = fs.rmdirSync;
    patch(t, fs, 'rmdirSync', (p, ...rest) => {
      if (path.resolve(String(p)) === path.resolve(sub)) throw fsError(code, p);
      return realRmdir(p, ...rest);
    });
    const warnings = removeEmptiedParentDirs(root, [file]);
    fs.rmdirSync = realRmdir;
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(`Could not remove emptied directory .*${code}`));
    assert.equal(fs.existsSync(sub), true);
  });
}

test('removeEmptiedParentDirs stays quiet for ENOENT and ENOTEMPTY races', (t) => {
  const { root, sub, file } = prunedTree(t);
  const realRmdir = fs.rmdirSync;
  let calls = 0;
  patch(t, fs, 'rmdirSync', (p, ...rest) => {
    calls++;
    if (path.resolve(String(p)) === path.resolve(sub)) throw fsError('ENOENT', p);
    if (path.resolve(String(p)) === path.resolve(path.join(root, 'a'))) throw fsError('ENOTEMPTY', p);
    return realRmdir(p, ...rest);
  });
  const warnings = removeEmptiedParentDirs(root, [file]);
  // Restore before teardown: the temp-dir cleanup hook runs first and also uses rmdirSync.
  fs.rmdirSync = realRmdir;
  assert.deepEqual(warnings, []);
  assert.ok(calls >= 1);
});

// ---- doctor-fixers.js: detectBrewUninstallIdentityDrift --------------------------------------------

function brewFixture(t) {
  const root = makeTempDir(t);
  const cellar = path.join(root, 'brew', 'Cellar', 'harness-mgr');
  const libexec = path.join(cellar, '2.8.0', 'libexec');
  fs.mkdirSync(libexec, { recursive: true });
  const doctorMod = { detectInstallModeNonblocking: () => ({ mode: 'homebrew', pkgInfo: { version: '2.8.0' } }) };
  const target = { version: '2.8.0', installDir: libexec };
  const isCellar = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase().endsWith('/cellar/harness-mgr');
  return { cellar, doctorMod, target, isCellar };
}

test('detectBrewUninstallIdentityDrift passes an unchanged keg', (t) => {
  const { doctorMod, target } = brewFixture(t);
  assert.equal(detectBrewUninstallIdentityDrift(target, doctorMod, false, ''), null);
});

for (const code of ['EACCES', 'EIO']) {
  test(`detectBrewUninstallIdentityDrift refuses when the Cellar cannot be listed (${code})`, (t) => {
    const { doctorMod, target, isCellar } = brewFixture(t);
    const realReaddir = fs.readdirSync;
    patch(t, fs, 'readdirSync', (p, ...rest) => {
      if (isCellar(p)) throw fsError(code, p);
      return realReaddir(p, ...rest);
    });
    const drift = detectBrewUninstallIdentityDrift(target, doctorMod, false, '');
    assert.match(drift || '', new RegExp(`Refusing brew uninstall: cannot list .* \\(${code}\\)`));
  });
}

test('detectBrewUninstallIdentityDrift treats a missing Cellar listing (ENOENT) as no siblings', (t) => {
  const { doctorMod, target, isCellar } = brewFixture(t);
  const realReaddir = fs.readdirSync;
  patch(t, fs, 'readdirSync', (p, ...rest) => {
    if (isCellar(p)) throw fsError('ENOENT', p);
    return realReaddir(p, ...rest);
  });
  assert.equal(detectBrewUninstallIdentityDrift(target, doctorMod, false, ''), null);
});

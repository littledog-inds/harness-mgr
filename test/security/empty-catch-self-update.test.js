// #557: self-update mutation paths must not swallow EACCES/EIO-class errors; ENOENT stays benign.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate module-level cache paths before importing self-update.js.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-557-su-env-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });
after(() => rmTemp(ISOLATED_ROOT));

async function importIsolated() {
  const overrides = {
    HOME: ISOLATED_HOME,
    USERPROFILE: ISOLATED_HOME,
    LOCALAPPDATA: ISOLATED_LOCAL,
    XDG_CONFIG_HOME: ISOLATED_LOCAL,
    XDG_CACHE_HOME: ISOLATED_LOCAL,
  };
  const saved = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, Object.hasOwn(process.env, k) ? process.env[k] : undefined);
    process.env[k] = v;
  }
  try {
    return await import('../../src/self-update.js');
  } finally {
    for (const [k, prev] of saved.entries()) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  }
}

const { readAppVersionFresh, removeVerifiedCollidingLauncher, runSelfUpdate } = await importIsolated();

function createTempDir(t, prefix = 'hm-557-su-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(dir));
  return dir;
}

const errWithCode = (code) => Object.assign(new Error(`${code}: injected`), { code });

function writeVerifiedWrapper(t) {
  const binDir = path.join(createTempDir(t), 'home', '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const launcherPath = path.join(binDir, 'hm');
  const body = ['#!/usr/bin/env sh', '# harness-mgr-shim', 'set -eu', "exec node '/opt/harness-mgr/app/bin/hm.js' \"$@\"", ''].join('\n');
  fs.writeFileSync(launcherPath, body, 'utf8');
  return { binDir, launcherPath, body };
}

const stageEntries = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith('.hm-eexist-stage-'));

test('removeVerifiedCollidingLauncher (#557): EIO on the staged copy is reported, not swallowed', (t) => {
  const { binDir, launcherPath, body } = writeVerifiedWrapper(t);
  const eioFs = {
    ...fs,
    unlinkSync: (p) => {
      if (String(p).includes('.hm-eexist-stage-')) throw errWithCode('EIO');
      return fs.unlinkSync(p);
    },
  };
  const res = removeVerifiedCollidingLauncher(launcherPath, { platform: 'darwin', fsOps: eioFs });
  assert.equal(res.ok, false);
  assert.equal(res.removed, false);
  assert.match(res.error, /EIO/);
  assert.equal(res.restored, true, 'the launcher is put back');
  assert.equal(fs.readFileSync(launcherPath, 'utf8'), body);
  assert.match(res.retainedPath, /\.hm-eexist-stage-/, 'the staging copy left on disk is reported');
  assert.match(res.cleanupError, /EIO/);
  assert.equal(fs.existsSync(res.retainedPath), true, 'the reported path is what stays on disk');
  assert.equal(stageEntries(binDir).length, 1);
});

test('removeVerifiedCollidingLauncher (#557): a staged copy already gone (ENOENT) is benign', (t) => {
  const { binDir, launcherPath, body } = writeVerifiedWrapper(t);
  let calls = 0;
  const flakyFs = {
    ...fs,
    unlinkSync: (p) => {
      // The first removal fails (forcing a restore); later calls hit the real fs, so the last one sees ENOENT.
      if (String(p).includes('.hm-eexist-stage-') && calls++ === 0) throw errWithCode('EIO');
      return fs.unlinkSync(p);
    },
  };
  const res = removeVerifiedCollidingLauncher(launcherPath, { platform: 'darwin', fsOps: flakyFs });
  assert.equal(res.ok, false);
  assert.equal(res.restored, true);
  assert.equal(res.retainedPath, undefined, 'nothing is retained');
  assert.equal(fs.readFileSync(launcherPath, 'utf8'), body);
  assert.deepEqual(stageEntries(binDir), [], 'the stage dir is removed');
});

function makeReleaseInstall(t) {
  const installDir = path.join(createTempDir(t, 'hm-557-su-rel-'), 'app');
  fs.mkdirSync(path.join(installDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.5.0' }));
  fs.writeFileSync(
    path.join(installDir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'harness-manager-installer', mode: 'release', version: 'v2.5.0' })
  );
  fs.writeFileSync(path.join(installDir, 'scripts', 'install.sh'), '#!/usr/bin/env bash\necho ok\n');
  return installDir;
}

test('runSelfUpdate release (#557): EACCES from chmod on the staged installer fails staging', async (t) => {
  const installDir = makeReleaseInstall(t);
  const realChmod = fs.chmodSync;
  t.mock.method(fs, 'chmodSync', (p, mode) => {
    if (String(p).includes('hm-self-update-')) throw errWithCode('EACCES');
    return realChmod(p, mode);
  });
  let launched = false;
  const res = await runSelfUpdate(() => {}, {
    installDir,
    platform: 'linux',
    expectedVersion: '2.6.0',
    runCommand: async () => {
      launched = true;
      return { ok: true, cancelled: false, code: 0 };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.mode, 'release');
  assert.match(res.error, /EACCES/);
  assert.equal(launched, false, 'the installer never runs after a failed chmod');
});

test('runSelfUpdate release (#557): a temp dir that cannot be removed is printed; ENOENT is not', async (t) => {
  const installDir = makeReleaseInstall(t);
  const realRm = fs.rmSync;
  let leftDir = null;
  const rmMock = t.mock.method(fs, 'rmSync', (p, opts) => {
    if (String(p).includes('hm-self-update-')) {
      leftDir = String(p);
      throw errWithCode('EBUSY');
    }
    return realRm(p, opts);
  });
  t.after(() => {
    rmMock.mock.restore();
    if (leftDir) rmTemp(leftDir);
  });
  const lines = [];
  await runSelfUpdate((line) => lines.push(String(line)), {
    installDir,
    platform: 'linux',
    expectedVersion: '2.6.0',
    fsOps: {
      copyFileSync: () => {
        throw errWithCode('ENOSPC');
      },
    },
  });
  assert.ok(leftDir, 'cleanup was attempted');
  assert.ok(
    lines.some((l) => l.includes('Could not remove temporary directory') && l.includes('EBUSY') && l.includes(leftDir)),
    'the leftover temp dir is printed with its error code'
  );

  // ENOENT: `force: true` ignores a missing dir, so no warning is printed.
  rmMock.mock.restore();
  const quiet = [];
  await runSelfUpdate((line) => quiet.push(String(line)), {
    installDir,
    platform: 'linux',
    expectedVersion: '2.6.0',
    fsOps: {
      copyFileSync: (_src, dest) => {
        fs.rmSync(path.dirname(dest), { recursive: true, force: true });
        throw errWithCode('ENOENT');
      },
    },
  });
  assert.equal(quiet.some((l) => l.includes('Could not remove temporary directory')), false);
});

test('readAppVersionFresh (#557): a missing package.json reads as 0.0.0', (t) => {
  assert.equal(readAppVersionFresh(createTempDir(t)), '0.0.0');
});

// A sandbox session (`HM_SANDBOX_ROOT`) with host discovery disabled still finds the utilities
// inside its root, and nothing outside it (#589).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isPathInsideDir } from '../../src/fs-safe.js';
import { rmTemp } from '../helpers/rm-temp.js';

const IS_WIN = process.platform === 'win32';
const UTILITIES_URL = new URL('../../src/utilities.js', import.meta.url).href;
const CHILD_SCRIPT = `
const { getInstalledUtilitiesAsync, scanInstalledUtilities } = await import(${JSON.stringify(UTILITIES_URL)});
const pick = (list) => list.map((u) => ({ id: u.id, installed: u.installed, activePath: u.activePath }));
const asyncList = await getInstalledUtilitiesAsync({ cwd: null, cacheOnly: true, skipCacheWrite: true });
const syncList = scanInstalledUtilities({});
process.stdout.write(JSON.stringify({ asyncList: pick(asyncList), syncList: pick(syncList) }));
`;

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTemp(dir));
  return dir;
}

function plantRg(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, IS_WIN ? 'rg.exe' : 'rg');
  // On Windows the scan only checks that the file exists; the content is never run.
  fs.writeFileSync(file, IS_WIN ? 'MZ' : '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  return file;
}

function makeFixture(t) {
  const root = tempDir(t, 'hm-589-root-');
  const outside = tempDir(t, 'hm-589-outside-');
  const home = path.join(root, 'home');
  const insideRg = plantRg(path.join(home, '.local', 'bin'));
  const outsideRg = plantRg(outside);
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  for (const d of ['AppData/Roaming', 'AppData/Local', '.cache', '.config']) {
    fs.mkdirSync(path.join(home, d), { recursive: true });
  }
  const env = {
    HM_DISABLE_HOST_DISCOVERY: '1',
    HM_SANDBOX_ROOT: root,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    HM_CACHE_DIR: path.join(root, 'cache'),
    HM_CONFIG_DIR: path.join(root, 'config'),
    // The outside directory comes first, so its `rg` would win if the scan searched it.
    PATH: [outside, path.join(root, 'bin')].join(path.delimiter),
    ...(IS_WIN ? { PATHEXT: '.EXE;.CMD', SystemRoot: process.env.SystemRoot } : {}),
  };
  return { root, outside, insideRg, outsideRg, env };
}

function runChild(env, cwd) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD_SCRIPT], {
    env,
    cwd,
    shell: false,
    timeout: 30_000,
    encoding: 'utf8',
  });
  assert.equal(res.error, undefined, `child failed to run: ${res.error?.message}`);
  assert.equal(res.status, 0, `child exited ${res.status} (${res.signal}): ${res.stderr}`);
  return JSON.parse(res.stdout);
}

test('#589: a sandbox utility scan finds ripgrep inside the root and never outside it', { timeout: 60_000 }, (t) => {
  const { root, outsideRg, env } = makeFixture(t);
  const out = runChild(env, root);
  for (const [name, list] of Object.entries(out)) {
    const rg = list.find((u) => u.id === 'util-ripgrep');
    assert.ok(rg?.activePath, `${name}: util-ripgrep is not reported`);
    assert.ok(isPathInsideDir(rg.activePath, root), `${name}: util-ripgrep resolved outside the root`);
    assert.notEqual(rg.activePath, outsideRg, `${name}: the outside rg won`);
    for (const u of list) {
      if (u.activePath) assert.ok(isPathInsideDir(u.activePath, root), `${name}: ${u.id} resolved outside the root`);
    }
  }
});

test('#589: without a sandbox root, disabled host discovery finds nothing', { timeout: 60_000 }, (t) => {
  const { root, env } = makeFixture(t);
  delete env.HM_SANDBOX_ROOT;
  const out = runChild(env, root);
  assert.deepEqual(out, { asyncList: [], syncList: [] });
});

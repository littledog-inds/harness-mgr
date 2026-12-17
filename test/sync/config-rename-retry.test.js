import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveConfig } from '../../src/config.js';

// Fails the first `failures` renames onto config.json with `code`; everything else is the real fs.
function flakyFs(code, failures) {
  const state = { attempts: 0 };
  const fsOps = {
    ...fs,
    renameSync(from, to) {
      if (path.basename(to) === 'config.json' && ++state.attempts <= failures) {
        throw Object.assign(new Error(`${code}: simulated sharing violation`), { code });
      }
      return fs.renameSync(from, to);
    },
  };
  return { fsOps, state };
}

function withConfigDir(fn) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-611-'));
  try {
    assert.equal(saveConfig({ theme: 'nord' }, { configDir }).ok, true);
    fn(configDir, path.join(configDir, 'config.json'));
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true });
  }
}

const readTheme = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).theme;
const tempFiles = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));

for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
  test(`#611: saveConfig recovers from a transient Windows ${code} on rename`, () => {
    withConfigDir((configDir, file) => {
      // Five failures outlast the 3-retry default of writeFileAtomic.
      const { fsOps, state } = flakyFs(code, 5);
      const res = saveConfig({ theme: 'dracula' }, { configDir, fsOps, platform: 'win32' });
      assert.equal(res.ok, true, res.ok ? '' : res.error);
      assert.equal(state.attempts, 6);
      assert.equal(readTheme(file), 'dracula');
      assert.deepEqual(tempFiles(configDir), []);
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    });
  });
}

test('#611: saveConfig gives up after a bounded number of rename retries', () => {
  withConfigDir((configDir, file) => {
    const { fsOps, state } = flakyFs('EPERM', Infinity);
    const res = saveConfig({ theme: 'dracula' }, { configDir, fsOps, platform: 'win32' });
    assert.equal(res.ok, false);
    assert.equal(res.ok === false && res.code, 'EPERM');
    assert.equal(state.attempts, 7);
    assert.equal(readTheme(file), 'nord');
    assert.deepEqual(tempFiles(configDir), []);
  });
});

test('#611: saveConfig does not retry a rename failure outside Windows', () => {
  withConfigDir((configDir) => {
    const { fsOps, state } = flakyFs('EPERM', Infinity);
    assert.equal(saveConfig({ theme: 'dracula' }, { configDir, fsOps, platform: 'linux' }).ok, false);
    assert.equal(state.attempts, 1);
  });
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureEnvironmentId, loadConfigReadOnly, saveConfigSafe } from '../../src/config.js';
import { silencePathCheck } from '../../src/doctor/path-check.js';
import { realpathPhysical } from '../../src/physical-dir.js';
import { saveWslDistroCache } from '../../src/wsl.js';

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
    const { cmdConfig } = await import('../../src/cli/config.js');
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

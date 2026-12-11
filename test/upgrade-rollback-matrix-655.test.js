// #655: bidirectional state matrix. Prev-release state (frozen fixtures) must load and survive HEAD
// commands; HEAD-written state must stay readable by prev-release rules. Set HM_UPGRADE_MATRIX_PREV_BIN
// to the bin/hm.js of an installed previous release to also run the rollback leg against the real binary.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { loadConfig, normalizeConfig, saveConfig } from '../src/config.js';
import { SYNC_BASELINES_SCHEMA_VERSION, loadSyncBaselines, saveSyncBaselines } from '../src/sync/drift-store.js';
import { INVENTORY_CACHE_SCHEMA_VERSION } from '../src/inventory-cache.js';
import { rmTemp } from './helpers/rm-temp.js';

const HM_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hm.js');
const PREV_BIN = process.env.HM_UPGRADE_MATRIX_PREV_BIN || '';

const PREV_CONFIG = {
  theme: 'dark',
  viewMode: 'simple',
  pinnedVersions: { claude: '1.2.3' },
  ui: {
    showRamChip: true,
    inspectorMode: 'split',
    tabs: { discover: false, futureTab: true },
    futureFlag: { nested: [1, 2] },
  },
  futureTopLevel: 'keep-me',
};
const SKILL_LOCK = { version: 3, skills: { demo: { source: 'o/r', sourceType: 'github', commit: 'a'.repeat(40) } } };
const DOTFILES_STATE = { schemaVersion: 1, sourceDir: null, updatedAt: null, entries: {} };

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-655-')));
  t.after(() => rmTemp(root));
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  const cacheDir = path.join(root, 'cache');
  for (const d of [home, configDir, cacheDir]) fs.mkdirSync(d, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: configDir,
    XDG_CACHE_HOME: cacheDir,
    HM_CONFIG_DIR: configDir,
    HM_NO_WELCOME: '1',
    HM_OFFLINE: '1',
    NO_COLOR: '1',
    CI: '1',
  };
  delete env.HM_BACKUP_DIR;
  return { root, home, configDir, cacheDir, env };
}

const writeJson = (file, doc) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function seedPrevState(sb) {
  writeJson(path.join(sb.configDir, 'config.json'), PREV_CONFIG);
  writeJson(path.join(sb.home, '.agents', '.skill-lock.json'), SKILL_LOCK);
  writeJson(path.join(sb.configDir, 'dotfiles-state.json'), DOTFILES_STATE);
  writeJson(path.join(sb.configDir, 'sync-baselines.json'), {
    schemaVersion: SYNC_BASELINES_SCHEMA_VERSION,
    entries: {},
  });
  writeJson(path.join(sb.configDir, 'inventory-cache.json'), {
    schemaVersion: INVENTORY_CACHE_SCHEMA_VERSION,
    platform: 'other',
    arch: 'other',
    savedAt: 1,
    buckets: {},
  });
  writeJson(path.join(sb.cacheDir, 'version-cache.json'), { schemaVersion: 1, entries: {} });
}

function runHm(sb, args, bin = HM_BIN) {
  return spawnSync(process.execPath, [bin, ...args], { cwd: sb.home, env: sb.env, encoding: 'utf8', timeout: 60_000 });
}

test('#655 normalizeUi preserves unknown nested ui.* keys', () => {
  const cfg = normalizeConfig(PREV_CONFIG);
  assert.deepEqual(cfg.ui.futureFlag, { nested: [1, 2] });
  assert.equal(cfg.ui.tabs.futureTab, true);
  assert.equal(cfg.ui.tabs.discover, false);
  assert.equal(cfg.ui.showRamChip, true);
  assert.equal(cfg.futureTopLevel, 'keep-me');
});

test('#655 normalizeUi still validates known keys and ignores __proto__', () => {
  const raw = JSON.parse('{"ui":{"showRamChip":"yes","inspectorMode":"bad","__proto__":{"x":1},"tabs":{"doctor":3,"__proto__":{"y":1}}}}');
  const { ui } = normalizeConfig(raw);
  assert.equal(ui.showRamChip, null);
  assert.equal(ui.inspectorMode, null);
  assert.equal(ui.tabs.doctor, null);
  assert.equal(ui.x, undefined);
  assert.equal(ui.tabs.y, undefined);
  assert.equal(Object.getPrototypeOf(ui), Object.prototype);
});

test('#655 upgrade: HEAD reads prev state, saves keep unknown ui keys, commands succeed', (t) => {
  const sb = sandbox(t);
  seedPrevState(sb);
  const opts = { configDir: sb.configDir };
  saveConfig({ theme: 'light' }, opts);
  const saved = readJson(path.join(sb.configDir, 'config.json'));
  assert.equal(saved.theme, 'light');
  assert.deepEqual(saved.ui.futureFlag, { nested: [1, 2] });
  assert.equal(saved.ui.tabs.futureTab, true);
  assert.equal(saved.futureTopLevel, 'keep-me');

  for (const args of [['status', '--json'], ['doctor', '--json'], ['refresh', '--local', '--json']]) {
    const res = runHm(sb, args);
    assert.ok(res.status === 0 || (args[0] === 'doctor' && res.status === 1), `${args.join(' ')}: ${res.stderr}`);
    assert.doesNotThrow(() => JSON.parse(res.stdout), `${args.join(' ')} emitted non-JSON`);
  }
  assert.deepEqual(readJson(path.join(sb.home, '.agents', '.skill-lock.json')), SKILL_LOCK);
  assert.deepEqual(readJson(path.join(sb.configDir, 'dotfiles-state.json')), DOTFILES_STATE);
  assert.equal(loadSyncBaselines({ configDir: sb.configDir }).ok, true);
  assert.equal(loadConfig(opts).ui.futureFlag.nested[1], 2);
});

test('#655 upgrade: backup create then restore round-trips prev config.json', (t) => {
  const sb = sandbox(t);
  seedPrevState(sb);
  const cfgFile = path.join(sb.configDir, 'config.json');
  const created = runHm(sb, ['backup', 'create', '--json']);
  assert.equal(created.status, 0, created.stderr);
  const id = JSON.parse(created.stdout).id ?? JSON.parse(created.stdout).snapshot?.id;
  assert.ok(id, created.stdout);
  const original = fs.readFileSync(cfgFile, 'utf8');
  writeJson(cfgFile, { theme: 'light' });
  const restored = runHm(sb, ['backup', 'restore', id, '--yes', '--json']);
  assert.equal(restored.status, 0, restored.stderr + restored.stdout);
  assert.equal(fs.readFileSync(cfgFile, 'utf8'), original);
  assert.equal(readJson(cfgFile).ui.futureFlag.nested.length, 2);
});

test('#655 rollback: HEAD-written state stays within prev-release read rules', (t) => {
  const sb = sandbox(t);
  seedPrevState(sb);
  const opts = { configDir: sb.configDir };
  saveConfig({ ui: { showWslChip: false, tabs: { ecosystem: true } } }, opts);
  const store = loadSyncBaselines(opts);
  saveSyncBaselines(store, opts);
  assert.equal(runHm(sb, ['status', '--json']).status, 0);

  const cfg = readJson(path.join(sb.configDir, 'config.json'));
  assert.equal(typeof cfg, 'object');
  assert.ok(!Array.isArray(cfg.ui) && typeof cfg.ui === 'object', 'ui stays an object');
  assert.equal(cfg.ui.futureFlag.nested.length, 2, 'unknown ui keys survive a HEAD write');
  assert.equal(readJson(path.join(sb.configDir, 'sync-baselines.json')).schemaVersion, SYNC_BASELINES_SCHEMA_VERSION);
  assert.equal(readJson(path.join(sb.configDir, 'dotfiles-state.json')).schemaVersion, 1);
  assert.equal(readJson(path.join(sb.configDir, 'inventory-cache.json')).schemaVersion, INVENTORY_CACHE_SCHEMA_VERSION);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(sb.configDir, 'config.json')).mode & 0o777, 0o600);
  }
});

test('#655 rollback: real previous release reads HEAD state (HM_UPGRADE_MATRIX_PREV_BIN)', { skip: !PREV_BIN }, (t) => {
  const sb = sandbox(t);
  seedPrevState(sb);
  saveConfig({ theme: 'light' }, { configDir: sb.configDir });
  const before = fs.readFileSync(path.join(sb.configDir, 'config.json'), 'utf8');
  for (const args of [['status', '--json'], ['doctor', '--json']]) {
    const res = runHm(sb, args, PREV_BIN);
    assert.ok(res.status === 0 || res.status === 1, `${args.join(' ')}: ${res.stderr}`);
  }
  assert.deepEqual(readJson(path.join(sb.configDir, 'config.json')).ui.futureFlag, { nested: [1, 2] });
  assert.equal(readJson(path.join(sb.configDir, 'config.json')).futureTopLevel, 'keep-me');
  assert.ok(before.length > 0);
});

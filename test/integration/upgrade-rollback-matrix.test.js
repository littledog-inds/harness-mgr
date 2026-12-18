// #655: bidirectional state matrix. Prev-release state (frozen fixtures) must load and survive HEAD
// commands; HEAD-written state must stay readable by prev-release rules. Set HM_UPGRADE_MATRIX_PREV_BIN
// to the bin/hm.js of an installed previous release to exercise both versions as writers and readers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadConfig, normalizeConfig, saveConfig } from '../../src/config.js';
import { SYNC_BASELINES_SCHEMA_VERSION, loadSyncBaselines, saveSyncBaselines } from '../../src/sync/drift-store.js';
import { INVENTORY_CACHE_SCHEMA_VERSION } from '../../src/inventory-cache.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { rmTemp } from '../helpers/rm-temp.js';

const HM_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'hm.js');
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
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(SystemRoot|ComSpec|PATHEXT|WINDIR|WSL_DISTRO_NAME|WSL_INTEROP)$/i.test(key))),
    PATH: path.dirname(process.execPath),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    HM_CACHE_DIR: cacheDir,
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
  return { root, home, configDir, cacheDir, env };
}

const writeJson = (file, doc) => {
  writeFileAtomic(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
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
  return spawnSync(process.execPath, [bin, ...args], { cwd: sb.home, env: sb.env, encoding: 'utf8', shell: false, timeout: 60_000 });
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

function command(sb, bin, ...args) {
  const res = runHm(sb, [...args, '--json'], bin);
  assert.ifError(res.error);
  assert.equal(res.status, 0, `${bin === HM_BIN ? 'HEAD' : 'published'} ${args[0]} ${args[1] ?? ''} failed`);
  return JSON.parse(res.stdout);
}

// These caches have no CLI setter. Exercise each package's own serializer and reader.
async function cacheModules(bin) {
  const src = new URL('../../src/', pathToFileURL(fs.realpathSync(bin)));
  const [inventory, versions] = await Promise.all([
    import(new URL('inventory-cache.js', src)),
    import(new URL('versions.js', src)),
  ]);
  return { inventory, versions };
}

test('#726 live npm upgrade and rollback preserve populated state', { skip: !PREV_BIN }, async (t) => {
  const sb = sandbox(t);
  const cfg = path.join(sb.configDir, 'config.json');
  const lock = path.join(sb.home, '.agents', '.skill-lock.json');
  const project = path.join(sb.home, 'project with spaces');
  const rules = path.join(project, 'AGENTS.md');
  const dotfiles = path.join(sb.home, 'dotfiles');
  const inventoryOpts = { configDir: sb.configDir, pathEnv: sb.env.PATH };
  const published = await cacheModules(PREV_BIN);
  const head = await cacheModules(HM_BIN);

  // The external skills installer supplies the initial lock. Each hm rewrites it on uninstall.
  const skills = {};
  for (const name of ['demo', 'remove-first', 'remove-second']) {
    skills[name] = SKILL_LOCK.skills.demo;
    writeFileAtomic(path.join(sb.home, '.agents', 'skills', name, 'SKILL.md'), `# ${name}\n`);
  }
  writeJson(lock, { ...SKILL_LOCK, skills });

  const legs = [
    { writer: PREV_BIN, reader: HM_BIN, from: published, to: head, marker: 1, remove: 'remove-first' },
    { writer: HM_BIN, reader: PREV_BIN, from: head, to: published, marker: 2, remove: 'remove-second' },
  ];
  for (const { writer, reader, from, to, marker, remove } of legs) {
    const text = `# Rules revision ${marker}\n`;
    writeFileAtomic(rules, text);
    command(sb, writer, 'rules', 'sync', '--cwd', project, '--targets', 'gemini', '--yes');
    const managed = fs.readFileSync(path.join(project, 'GEMINI.md'), 'utf8');
    assert.ok(managed.includes(text));
    const target = marker === 1 ? 'claude' : 'gemini';
    writeFileAtomic(path.join(dotfiles, 'rules', target, `${target.toUpperCase()}.md`), text);
    command(sb, writer, 'dotfiles', 'link', '--source', dotfiles, '--yes');
    command(sb, writer, 'uninstall', remove, '--yes');
    delete skills[remove];
    assert.deepEqual(readJson(lock).skills, skills);

    const mode = marker === 1 ? 'simple' : 'full';
    command(sb, writer, 'config', 'view', mode);
    assert.equal(readJson(cfg).viewMode, mode);
    if (writer === HM_BIN) {
      saveConfig({ ui: PREV_CONFIG.ui, futureTopLevel: 'keep-me' }, { configDir: sb.configDir });
      assert.deepEqual(readJson(cfg).ui.futureFlag, PREV_CONFIG.ui.futureFlag);
    }
    assert.equal(from.inventory.saveInventoryCache({ ecosystem: { skills: marker } }, inventoryOpts).ok, true);
    const version = { ts: 1, version: `1.0.${marker}` };
    assert.equal(from.versions.writeVersionCache({ 'npm:matrix': version }, sb.cacheDir), true);
    const created = command(sb, writer, 'backup', 'create');
    const id = created.id ?? created.snapshot?.id;
    assert.ok(id, 'backup create must return the snapshot id');

    const stateFiles = [
      cfg, lock, path.join(sb.configDir, 'sync-baselines.json'), path.join(sb.configDir, 'dotfiles-state.json'),
      path.join(sb.configDir, 'inventory-cache.json'), path.join(sb.cacheDir, 'version-cache.json'),
    ];
    const before = stateFiles.map((file) => fs.readFileSync(file));
    const checkState = () => stateFiles.forEach((file, i) => {
      assert.ok(fs.readFileSync(file).equals(before[i]), `${path.basename(file)} changed`);
    });
    const status = command(sb, reader, 'status');
    assert.equal(status.skills.find((skill) => skill.name === 'demo')?.commit, SKILL_LOCK.skills.demo.commit);
    assert.ok(command(sb, reader, 'doctor').summary);
    assert.equal(command(sb, reader, 'dotfiles', 'status', '--source', dotfiles).summary.linked, marker);
    const sync = command(sb, reader, 'rules', 'sync', '--cwd', project, '--targets', 'gemini', '--dry-run');
    const operation = sync.operations.find((op) => op.targetId === 'gemini');
    assert.equal(operation?.baselineHash, createHash('sha256').update(managed).digest('hex'));
    assert.equal(operation.plannedAction, 'unchanged');
    checkState();

    // A missing restore or a snapshot with no config must fail this byte comparison.
    writeJson(cfg, { theme: 'modified' });
    command(sb, reader, 'backup', 'restore', id, '--yes');
    checkState();
    assert.equal(to.inventory.loadInventoryCache(inventoryOpts)?.buckets.ecosystem.counts.skills, marker);
    assert.deepEqual(to.versions.readVersionCache(sb.cacheDir)['npm:matrix'], version);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureSource } from '../../scripts/lib/size-ratchet.mjs';
import { typecheckedFiles } from '../helpers/typecheck-coverage.js';

import * as settingsFacade from '../../src/tui/settings.js';
import * as settingsIndex from '../../src/tui/settings/index.js';
import * as schemaMod from '../../src/tui/settings/schema.js';
import * as validatorsMod from '../../src/tui/settings/validators.js';
import * as layoutMod from '../../src/tui/settings/layout.js';
import * as rowsMod from '../../src/tui/settings/rows.js';
import * as stateMod from '../../src/tui/settings/state.js';
import * as renderMod from '../../src/tui/settings/render.js';
import * as keysSubMod from '../../src/tui/settings/keys-submodals.js';
import * as keysMod from '../../src/tui/settings/keys.js';
import { visibleLength } from '../../src/ansi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// Exact 17 public exports of src/tui/settings.js before the #876 split.
const EXPECTED_SETTINGS_EXPORTS = [
  'SETTINGS_CATEGORIES',
  'buildSettingsModal',
  'createSettingsModalState',
  'formatNetworkTimeout',
  'getMainBodyLayout',
  'getPickerVisibleHeight',
  'getSettingsModalListLength',
  'getSettingsRows',
  'getVisibleSettingsRows',
  'handleSettingsModalKey',
  'handleSettingsModalPaste',
  'maskUrlInput',
  'redactRegistryUrl',
  'scrollSettingsModal',
  'settingsCategoryWidth',
  'syncSettingsModalHarnesses',
  'validateRegistryUrl',
];

const EXPORT_SUBMODULE_HOME = {
  SETTINGS_CATEGORIES: schemaMod,
  formatNetworkTimeout: schemaMod,
  maskUrlInput: validatorsMod,
  redactRegistryUrl: validatorsMod,
  validateRegistryUrl: validatorsMod,
  getSettingsRows: rowsMod,
  getVisibleSettingsRows: rowsMod,
  getMainBodyLayout: layoutMod,
  getPickerVisibleHeight: layoutMod,
  settingsCategoryWidth: layoutMod,
  createSettingsModalState: stateMod,
  getSettingsModalListLength: stateMod,
  scrollSettingsModal: stateMod,
  syncSettingsModalHarnesses: stateMod,
  buildSettingsModal: renderMod,
  handleSettingsModalPaste: keysSubMod,
  handleSettingsModalKey: keysMod,
};

function listSettingsSubmodules() {
  return fs
    .readdirSync(path.join(REPO_ROOT, 'src/tui/settings'))
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => `src/tui/settings/${name}`);
}

function readRel(rel) {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

function findImportCycles(files, readSource = readRel) {
  const fileSet = new Set(files);
  const graph = new Map();
  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    const deps = new Set();
    const re = /(?:import\s+['"](\.[^'"]+)['"]|(?:import|export)\s+[^'"]*?from\s+['"](\.[^'"]+)['"])/g;
    let m;
    while ((m = re.exec(readSource(rel))) !== null) {
      const spec = m[1] || m[2];
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), spec)).replace(/\\/g, '/');
      if (fileSet.has(target)) deps.add(target);
    }
    graph.set(rel, [...deps]);
  }
  const visiting = new Set();
  const visited = new Set();
  const cycles = [];
  const dfs = (node, stack) => {
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (visiting.has(dep)) cycles.push([...stack, dep].join(' -> '));
      else if (!visited.has(dep)) dfs(dep, [...stack, dep]);
    }
    visiting.delete(node);
    visited.add(node);
  };
  for (const rel of files) if (!visited.has(rel)) dfs(rel, [rel]);
  return cycles;
}

test('#876: src/tui/settings.js is a thin facade preserving all 17 exports and canonical references', () => {
  assert.deepEqual(Object.keys(settingsFacade).sort(), [...EXPECTED_SETTINGS_EXPORTS].sort());
  assert.deepEqual(Object.keys(settingsIndex).sort(), [...EXPECTED_SETTINGS_EXPORTS].sort());

  const facadeSrc = readRel('src/tui/settings.js');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:async\s+)?function\s/m, 'facade must not define functions');
  assert.doesNotMatch(facadeSrc, /^(?:export\s+)?(?:const|let|var)\s/m, 'facade must not define bindings');
  assert.ok(facadeSrc.split(/\r?\n/).length <= 60, 'facade stays thin');

  for (const [name, mod] of Object.entries(EXPORT_SUBMODULE_HOME)) {
    assert.ok(name in mod, `submodule must export ${name}`);
    assert.strictEqual(settingsFacade[name], mod[name], `settings.${name} must match canonical submodule export`);
    assert.strictEqual(settingsIndex[name], mod[name], `settings/index.${name} must match canonical submodule export`);
  }
});

test('#876: every module under src/tui/settings/ and src/tui/settings.js is <= 1000 LOC, functions <= 200 LOC, zero cycles', () => {
  const submodules = listSettingsSubmodules();
  assert.ok(submodules.length >= 6, `expected focused submodules, got ${submodules.length}`);

  const allFiles = ['src/tui/settings.js', ...submodules];
  const checked = typecheckedFiles(REPO_ROOT);
  for (const rel of allFiles) {
    const src = readRel(rel);
    const measured = measureSource(src);
    assert.ok(measured.lines <= 1000, `${rel} is ${measured.lines} LOC (cap 1000)`);
    for (const fn of measured.functions) {
      assert.ok(fn.lines <= 200, `${rel}::${fn.name} is ${fn.lines} LOC (cap 200)`);
    }
    assert.ok(checked.has(rel), `${rel} must be covered by jsconfig.typecheck.json`);
  }

  assert.deepEqual(findImportCycles(allFiles), []);

  // Verify findImportCycles detects side-effect import cycles too
  const syntheticSources = {
    'src/tui/settings/a.js': "import './b.js';\n",
    'src/tui/settings/b.js': "import { x } from './a.js';\nexport const y = x;\n",
  };
  const syntheticCycles = findImportCycles(Object.keys(syntheticSources), (rel) => syntheticSources[rel]);
  assert.equal(syntheticCycles.length, 1, 'side-effect import cycle must be detected');

  // Size ratchet must no longer list src/tui/settings.js or any src/tui/settings/* entry.
  const ratchet = JSON.parse(readRel('.size-ratchet.json'));
  assert.equal('src/tui/settings.js' in ratchet.files, false, 'src/tui/settings.js removed from file ratchet');
  for (const key of Object.keys(ratchet.files)) {
    assert.equal(key.startsWith('src/tui/settings/'), false, `${key} must not be in file ratchet`);
  }
  for (const key of Object.keys(ratchet.functions)) {
    assert.equal(key.startsWith('src/tui/settings.js::'), false, `${key} removed from function ratchet`);
    assert.equal(key.startsWith('src/tui/settings/'), false, `${key} must not be in function ratchet`);
  }
});

test('#876: validators and schema helpers handle edge cases and credential redaction', () => {
  assert.deepEqual(validatorsMod.validateRegistryUrl(''), { ok: true, value: null });
  assert.deepEqual(validatorsMod.validateRegistryUrl('   '), { ok: true, value: null });
  assert.equal(validatorsMod.validateRegistryUrl('http://example.com/registry.json').ok, false);
  assert.equal(validatorsMod.validateRegistryUrl('https://example.com/bad\npath').ok, false);
  assert.equal(validatorsMod.validateRegistryUrl('not-a-url').ok, false);
  assert.deepEqual(validatorsMod.validateRegistryUrl('https://example.com/registry.json'), {
    ok: true,
    value: 'https://example.com/registry.json',
  });

  assert.equal(
    validatorsMod.redactRegistryUrl('https://user:secret@example.com/path/reg.json?token=abc#frag'),
    'https://example.com/path/reg.json'
  );
  assert.equal(validatorsMod.redactRegistryUrl('not-a-url'), '<redacted-url>');
  assert.equal(validatorsMod.redactRegistryUrl(''), '');

  const authority = 'user:demo@host';
  assert.equal(validatorsMod.maskUrlInput(`https://${authority}`), 'https://**************');
  assert.equal(validatorsMod.maskUrlInput('plain'), '*****');
  assert.equal(validatorsMod.sanitizeEditableText('https://a\x00\x1b[31mb'), 'https://ab');
  assert.doesNotMatch(validatorsMod.sanitizeEditableText('https://a\r\n\t\x1b[31mb'), /[\r\n\t\x00-\x1f\x7f]/);
  assert.equal(validatorsMod.sanitizeSearchPaste('hello\r\n\tworld'), 'hello world');

  assert.equal(schemaMod.formatNetworkTimeout(null), 'Auto');
  assert.equal(schemaMod.formatNetworkTimeout(0), 'Auto');
  assert.equal(schemaMod.formatNetworkTimeout(15000), '15s');
  assert.equal(schemaMod.formatNetworkTimeout(1500), '1500ms');
  assert.deepEqual(schemaMod.normalizeIgnoredList([' Claude ', 'claude', 42, '', 'CODEX']), ['claude', 'codex']);
});

test('#876: rows, state sync, scrolling, rendering, and keyboard/paste flows work across all modes', () => {
  const harnesses = [
    { id: 'codex', name: 'Codex CLI', installed: true, installedVersion: '1.2.3' },
    { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '2.0.0' },
  ];
  const sm = settingsFacade.createSettingsModalState({ pinnedVersions: {}, ignoredHarnesses: [] }, harnesses);
  assert.equal(sm.confirmSelected, 1, 'safe default is Cancel');

  const allRows = settingsFacade.getSettingsRows(sm, 'default');
  const categoryIds = new Set(settingsFacade.SETTINGS_CATEGORIES.map((c) => c.id));
  const seenKeys = new Set();
  for (const row of allRows) {
    assert.ok(categoryIds.has(row.categoryId), `unknown categoryId ${row.categoryId}`);
    assert.equal(seenKeys.has(row.key), false, `duplicate row key ${row.key}`);
    seenKeys.add(row.key);
  }

  // Fuzzy multi-token search across categories
  sm.searchQuery = 'github token';
  const matches = settingsFacade.getVisibleSettingsRows(sm, 'default', allRows);
  assert.ok(matches.some((r) => r.key === 'useGithubToken'));
  sm.searchQuery = '';

  // Sync harnesses preserves highlighted ID when a newly discovered harness sorts ahead
  sm.mode = 'pick-pin';
  sm.subSelected = 1; // Codex CLI (after Claude Code alphabetically)
  settingsFacade.syncSettingsModalHarnesses(sm, [
    { id: 'aider', name: 'Aider', installed: true, installedVersion: '0.5.0' },
    ...harnesses,
  ]);
  assert.equal(sm.subSelected, 2, 'Codex CLI remains selected after Aider sorts ahead');
  assert.equal(settingsFacade.getSettingsModalListLength(sm), 3);

  // Scroll clamping
  assert.equal(settingsFacade.scrollSettingsModal(sm, 10, { totalW: 80, totalH: 20 }), true);
  assert.equal(sm.subSelected, 2);

  // Render every mode and verify strict viewport bounds + iterator protocol
  const password = 'mask-me';
  const registry = new URL('https://user@example.com/reg.json');
  registry.password = password;
  const modes = ['main', 'edit-url', 'pick-pin', 'pick-ignore', 'confirm-reset', 'confirm-clear-data'];
  for (const [w, h] of [
    [60, 16],
    [100, 30],
  ]) {
    for (const mode of modes) {
      sm.mode = mode;
      if (mode === 'edit-url') {
        sm.inputBuffer = registry.href;
        sm.maskSensitiveInput = true;
      }
      const res = settingsFacade.buildSettingsModal(sm, w, h, 'default');
      assert.ok(Array.isArray(res.lines) && res.lines.length > 0);
      assert.equal([...res].length, res.lines.length, 'modal result is iterable');
      assert.ok(res.lines.length <= h, `${mode} height ${res.lines.length} <= ${h}`);
      for (const line of res.lines) {
        assert.ok(visibleLength(line) <= w, `${mode} line width ${visibleLength(line)} <= ${w}`);
      }
      if (mode === 'edit-url') {
        const joined = res.lines.join('\n');
        assert.equal(joined.includes(password), false, 'maskSensitiveInput hides credentials');
      }
    }
  }

  // Edit-URL paste + validation + save flow
  const patches = [];
  const notices = [];
  const callbacks = {
    onSavePatch: (patch) => patches.push(patch),
    onNotice: (level, text) => notices.push({ level, text }),
    onClearLocalData: () => notices.push({ level: 'ok', text: 'cleared' }),
    onResetAll: () => notices.push({ level: 'ok', text: 'reset-all' }),
  };
  sm.mode = 'edit-url';
  sm.inputBuffer = '';
  sm.maskSensitiveInput = false;
  assert.equal(settingsFacade.handleSettingsModalPaste(sm, 'https://mirror.example.com/reg.json\n'), true);
  assert.equal(sm.inputBuffer, 'https://mirror.example.com/reg.json');
  settingsFacade.handleSettingsModalKey(sm, '\r', { name: 'return' }, callbacks);
  assert.equal(sm.mode, 'main');
  assert.deepEqual(patches[patches.length - 1], { registryUrl: 'https://mirror.example.com/reg.json' });

  // Confirm-clear-data safe cancel on Enter (default confirmSelected = 1) then confirm on 'y'
  sm.mode = 'confirm-clear-data';
  sm.confirmSelected = 1;
  settingsFacade.handleSettingsModalKey(sm, '\r', { name: 'return' }, callbacks);
  assert.equal(sm.mode, 'main');
  assert.equal(notices.some((n) => n.text === 'cleared'), false);

  sm.mode = 'confirm-clear-data';
  settingsFacade.handleSettingsModalKey(sm, 'y', { name: 'y' }, callbacks);
  assert.equal(sm.mode, 'main');
  assert.equal(notices.some((n) => n.text === 'cleared'), true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as tui from '../../src/tui.js';
import * as tuiInput from '../../src/tui/input.js';
import * as tuiEcosystem from '../../src/tui/ecosystem.js';
import * as tuiState from '../../src/tui/state.js';
import * as tuiLists from '../../src/tui/lists.js';
import * as tuiRender from '../../src/tui/render.js';
import * as tuiRenderPanels from '../../src/tui/render-panels.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const EXPECTED_TUI_EXPORTS = [
  'ALL_TABS',
  'TABS',
  'TAB_FILTERS',
  'TAB_SORTS',
  'buildDetailPopupPlainText',
  'buildFrameDiffPayload',
  'buildRedactedModalText',
  'buildScopedUpdateAllConfirm',
  'buildTerminalProgressSequence',
  'buildTerminalRestoreSequence',
  'buildTerminalTabTitle',
  'clearBatchSelection',
  'createAsyncRequestTracker',
  'createInitialTuiState',
  'createInputDemuxer',
  'createLatestSerialRunner',
  'dismissActiveModal',
  'formatSkillVersionTag',
  'getDesktopList',
  'getDiscoverList',
  'getDiscoverWslInstallCmd',
  'getDoctorItems',
  'getEcosystemRows',
  'getInstalledList',
  'getInstalledUnifiedList',
  'getListForTab',
  'getScopedUpdateTargets',
  'getSelectedBatchItems',
  'getVisibleTabs',
  'getWslFlatRows',
  'isBatchSelectableItem',
  'recordNoticeEntry',
  'renderFrame',
  'resolveSkillCopyVersionInfo',
  'resolveSkillDuplicateStatus',
  'runTui',
  'summarizeManualRefreshNotice',
  'syncSelectionForState',
  'toggleBatchSelectItem',
  'toggleBatchSelectVisibleOutdated',
  'verifyNoSymlinkedAncestors',
];

test('#148: src/tui.js preserves 100% of public exports identical to submodule implementations', () => {
  const actualExports = Object.keys(tui).sort();
  assert.deepEqual(actualExports, [...EXPECTED_TUI_EXPORTS].sort());

  // Existing submodule re-exports
  assert.strictEqual(tui.createInputDemuxer, tuiInput.createInputDemuxer);
  assert.strictEqual(tui.formatSkillVersionTag, tuiEcosystem.formatSkillVersionTag);
  assert.strictEqual(tui.resolveSkillDuplicateStatus, tuiEcosystem.resolveSkillDuplicateStatus);

  // src/tui/state.js re-exports
  const stateExports = [
    'ALL_TABS',
    'TABS',
    'TAB_FILTERS',
    'TAB_SORTS',
    'getVisibleTabs',
    'createAsyncRequestTracker',
    'createLatestSerialRunner',
    'createInitialTuiState',
    'recordNoticeEntry',
    'isBatchSelectableItem',
    'toggleBatchSelectItem',
    'clearBatchSelection',
    'buildScopedUpdateAllConfirm',
    'summarizeManualRefreshNotice',
    'verifyNoSymlinkedAncestors',
    'dismissActiveModal',
  ];
  for (const name of stateExports) {
    assert.strictEqual(tui[name], tuiState[name], `Expected tui.${name} === tuiState.${name}`);
  }

  // src/tui/lists.js re-exports
  const listExports = [
    'getInstalledList',
    'resolveSkillCopyVersionInfo',
    'getInstalledUnifiedList',
    'getDiscoverList',
    'getDiscoverWslInstallCmd',
    'getDoctorItems',
    'getWslFlatRows',
    'getDesktopList',
    'getEcosystemRows',
    'getSelectedBatchItems',
    'getScopedUpdateTargets',
    'toggleBatchSelectVisibleOutdated',
    'getListForTab',
    'syncSelectionForState',
  ];
  for (const name of listExports) {
    assert.strictEqual(tui[name], tuiLists[name], `Expected tui.${name} === tuiLists.${name}`);
  }

  // src/tui/render.js re-exports
  const renderExports = [
    'buildTerminalRestoreSequence',
    'buildFrameDiffPayload',
    'buildRedactedModalText',
    'buildDetailPopupPlainText',
    'buildTerminalTabTitle',
    'buildTerminalProgressSequence',
    'renderFrame',
  ];
  for (const name of renderExports) {
    assert.strictEqual(tui[name], tuiRender[name], `Expected tui.${name} === tuiRender.${name}`);
  }

  // Orchestrator entry point
  assert.equal(typeof tui.runTui, 'function');
  assert.equal(typeof tuiRenderPanels.buildMasterPanel, 'function');
  assert.equal(typeof tuiRenderPanels.buildInspectorPanel, 'function');
  assert.equal(typeof tuiRenderPanels.buildFooter, 'function');
});

test('#148: zero circular imports across src/tui.js and src/tui/*.js', () => {
  const tuiDir = path.join(REPO_ROOT, 'src', 'tui');
  const allFiles = [
    'src/tui.js',
    ...fs
      .readdirSync(tuiDir)
      .filter((f) => f.endsWith('.js'))
      .sort()
      .map((f) => `src/tui/${f}`),
  ];
  const fileSet = new Set(allFiles);
  const graph = new Map();

  for (const rel of allFiles) {
    const abs = path.join(REPO_ROOT, rel);
    const src = fs.readFileSync(abs, 'utf8');
    const deps = [];
    const re = /(?:import|export)\s+[^'"]*?from\s+['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const target = path.relative(REPO_ROOT, path.resolve(path.dirname(abs), m[1])).replace(/\\/g, '/');
      if (fileSet.has(target)) deps.push(target);
    }
    graph.set(rel, [...new Set(deps)]);
  }

  const visiting = new Set();
  const visited = new Set();
  const cycles = [];

  function dfs(node, stack) {
    visiting.add(node);
    for (const dep of graph.get(node) || []) {
      if (visiting.has(dep)) {
        cycles.push([...stack, dep].join(' -> '));
      } else if (!visited.has(dep)) {
        dfs(dep, [...stack, dep]);
      }
    }
    visiting.delete(node);
    visited.add(node);
  }

  for (const rel of allFiles) {
    if (!visited.has(rel)) dfs(rel, [rel]);
  }

  assert.deepEqual(cycles, [], `Circular imports detected: ${cycles.join('; ')}`);
});

test('#148: extracted pure list & render modules have zero static fs/subprocess imports and zero runtime fs I/O', () => {
  const pureFiles = ['src/tui/lists.js', 'src/tui/render-panels.js', 'src/tui/render.js'];
  for (const rel of pureFiles) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /\bfrom\s+['"](?:node:)?(?:fs|fs\/promises|child_process)['"]/,
      `${rel} must remain pure and never import fs or child_process`
    );
  }

  const state = tuiState.createInitialTuiState({
    sessionUiOverrides: { viewMode: 'full' },
    harnesses: [
      {
        id: 'codex',
        name: 'OpenAI Codex',
        installed: true,
        installedVersion: '0.20.0',
        latestVersion: '0.21.0',
        updateStatus: 'outdated',
        source: 'npm',
        activePath: '/usr/local/bin/codex',
        inPath: true,
        health: 'ok',
        duplicates: [],
      },
    ],
    ecosystem: {
      configs: [],
      mcpServers: [],
      mcpGroups: [],
      skills: [
        {
          name: 'demo-skill',
          harnesses: ['codex'],
          paths: ['/fake/skills/demo-skill/SKILL.md'],
          version: '1.0.0',
          copyVersions: { '/fake/skills/demo-skill/SKILL.md': '1.0.0' },
        },
      ],
      lsps: [],
      rules: [],
      hooks: [],
    },
    discoverCatalog: [
      {
        id: 'demo-tool',
        name: 'Demo Tool',
        kind: 'cli',
        installed: false,
        description: 'Pure render test item',
      },
    ],
    doctorDiagnostics: { items: [], counts: { error: 0, warn: 0, info: 0 } },
  });

  const watchedFns = [
    'existsSync',
    'readFileSync',
    'statSync',
    'lstatSync',
    'readdirSync',
    'realpathSync',
    'accessSync',
  ];
  const originals = new Map();
  const fsCalls = [];
  for (const fn of watchedFns) {
    originals.set(fn, fs[fn]);
    fs[fn] = (...args) => {
      fsCalls.push(`${fn}(${String(args[0] ?? '')})`);
      return originals.get(fn).apply(fs, args);
    };
  }

  try {
    tuiLists.resolveSkillCopyVersionInfo(state.ecosystem.skills[0]);
    tuiLists.getInstalledUnifiedList(state);
    const visibleTabs = tuiState.getVisibleTabs(state);
    assert.deepEqual(
      visibleTabs.map((t) => t.id),
      ['installed', 'discover', 'doctor', 'ecosystem'],
      'Render purity test must exercise all 4 tabs in Full View'
    );
    const visitedTabIds = [];
    for (let tab = 0; tab < visibleTabs.length; tab++) {
      state.tab = tab;
      visitedTabIds.push(visibleTabs[tab].id);
      tuiLists.getListForTab(state, tab);
      const frame = tuiRender.renderFrame(state, 110, 30);
      assert.equal(typeof frame, 'string');
      assert.ok(frame.length > 0);
      tuiRender.buildFrameDiffPayload(null, frame, 110, 30);
    }
    assert.deepEqual(visitedTabIds, ['installed', 'discover', 'doctor', 'ecosystem']);
    state.tab = 0;
    tuiRender.buildDetailPopupPlainText(state);
    tuiRender.buildTerminalTabTitle(state);
    tuiRender.buildTerminalProgressSequence(state);
  } finally {
    for (const [fn, orig] of originals.entries()) {
      fs[fn] = orig;
    }
  }

  assert.deepEqual(fsCalls, [], `Pure render/list modules performed fs I/O: ${fsCalls.join(', ')}`);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  setIconMode,
  setTheme,
  stripAnsi,
  visibleLength,
  listThemes,
} from '../../src/ansi.js';
import {
  renderFrame,
  verifyNoSymlinkedAncestors,
  toggleBatchSelectVisibleOutdated,
} from '../../src/tui.js';
import {
  buildDedupePickerModal,
  buildProcessesModal,
  renderTextModal,
  renderLogModal,
  getLogModalViewportHeight,
  scrollLogModal,
} from '../../src/tui/modals.js';
import { buildHelpOverlay } from '../../src/tui/render.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { resolveEffectiveUi, DEFAULT_CONFIG } from '../../src/config.js';
import {
  createSettingsModalState,
  handleSettingsModalKey,
  scrollSettingsModal,
  buildSettingsModal,
} from '../../src/tui/settings.js';
import {
  createCommandPaletteState,
  buildCommandPaletteItems,
  filterPaletteItems,
  buildCommandPaletteModal,
  handleCommandPaletteKey,
} from '../../src/tui/palette.js';
import { createWelcomeModalState } from '../../src/tui/welcome.js';
import { getEcosystemItems, getEcosystemHarnesses } from '../../src/tui/ecosystem.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { rmTemp } from '../helpers/rm-temp.js';

function buildRichState(overrides = {}) {
  const harnesses = overrides.harnesses ?? [
    {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '2.1.337',
      latestVersion: '2.1.337',
      updateStatus: 'up-to-date',
      source: 'native',
      activePath: 'C:\\Users\\dev\\.local\\bin\\claude.exe',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      duplicates: [],
      updateAction: { cmd: 'claude', args: ['update'], label: 'claude update' },
      doctorAction: { cmd: 'claude', args: ['doctor'], label: 'claude doctor' },
      runtime: { running: true, pidCount: 2, ramBytes: 500_000_000 },
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      vendor: 'SST',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '2.4.3',
      latestVersion: '2.4.5',
      updateStatus: 'outdated',
      source: 'npm',
      activePath: 'C:\\Users\\dev\\npm\\opencode.cmd',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      duplicates: [],
      updateAction: { cmd: 'npm', args: ['install', '-g', 'opencode-ai'], label: 'npm install -g opencode-ai' },
    },
    {
      id: 'agy',
      name: 'Antigravity CLI',
      vendor: 'Google',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '1.5.25',
      latestVersion: null,
      updateStatus: 'managed',
      latestSource: { type: 'none' },
      source: 'managed',
      activePath: 'C:\\Users\\dev\\AppData\\Local\\agy\\agy.exe',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      duplicates: [],
    },
    {
      id: 'herdr',
      name: 'Herdr TUI',
      vendor: 'Herdr',
      category: 'Agent TUI',
      installed: true,
      inPath: true,
      installedVersion: '0.9.5',
      latestVersion: '0.9.5',
      updateStatus: 'up-to-date',
      source: 'binary',
      activePath: 'C:\\Users\\dev\\bin\\herdr.exe',
      arch: 'x64',
      hostArch: 'arm64',
      archMismatch: true,
      archLabel: 'x64 (emulated on arm64)',
      duplicates: [],
    },
  ];

  const desktopInstalled = overrides.desktopInstalled ?? [
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      vendor: 'Anthropic',
      category: 'Desktop App',
      version: '1.1.412',
      source: 'MSIX',
      installPath: 'C:\\Program Files\\WindowsApps\\Claude\\claude.exe',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archLabel: 'arm64',
      harnessId: 'claude',
      runtime: { running: true, pidCount: 3, ramBytes: 400_000_000 },
      launchAction: { type: 'exe', exePath: 'C:\\Program Files\\WindowsApps\\Claude\\claude.exe' },
    },
    {
      id: 'cursor-ide',
      name: 'Cursor',
      vendor: 'Cursor',
      category: 'AI IDE',
      version: '3.33.23',
      source: 'Native',
      installPath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\cursor\\Cursor.exe',
      arch: 'x64',
      hostArch: 'arm64',
      archMismatch: true,
      archLabel: 'x64 (emulated on arm64)',
      harnessId: 'cursor',
      launchAction: { type: 'exe', exePath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\cursor\\Cursor.exe' },
    },
  ];

  const viewMode = overrides.viewMode ?? 'full';
  const cfg = { ...DEFAULT_CONFIG, viewMode };
  const effectiveUi = resolveEffectiveUi(cfg);

  const wslScans = overrides.wslScans ?? new Map([
    [
      'Ubuntu-24.04',
      {
        distro: 'Ubuntu-24.04',
        scanned: true,
        cached: false,
        harnesses: [
          {
            id: 'claude',
            name: 'Claude Code',
            installedVersion: '2.1.337',
            activePath: '/home/dev/.local/bin/claude',
            updateLabel: 'claude update',
          },
        ],
        lsps: [
          {
            id: 'opencode-ts',
            name: 'TypeScript LSP',
            binary: 'typescript-language-server',
            language: 'TypeScript',
            installed: null,
            onPath: false,
            workspaceRelative: true,
            opencodeConfigured: true,
            opencodeDisabled: false,
            path: null,
          },
          {
            id: 'pyright',
            name: 'Pyright',
            binary: 'pyright-langserver',
            language: 'Python',
            installed: true,
            onPath: true,
            path: '/usr/local/bin/pyright-langserver',
          },
        ],
      },
    ],
  ]);

  const state = {
    appVersion: '2.5.0',
    config: cfg,
    effectiveUi,
    tab: 0,
    selected: [0, 0, 0, 0],
    selectedKey: [null, null, null, null],
    loading: false,
    busy: false,
    spinIdx: 0,
    statusMessage: '',
    notice: null,
    noticeHistory: [],
    toast: null,
    batchSelected: new Set(),
    harnesses,
    artifacts: [],
    wslInfo: {
      available: true,
      distros: [{ name: 'Ubuntu-24.04', state: 'Running', version: '2', isDefault: true }],
    },
    wslScans,
    detectDesktopApps: true,
    desktopInfo: { apps: desktopInstalled, installed: desktopInstalled, appxAvailable: true },
    processInfo: {
      available: true,
      wslVm: { running: false, ramBytes: 0 },
      totalAiRamBytes: 900_000_000,
      activeProcesses: [],
    },
    ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [] },
    tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'all' },
    tabSort: { installed: 'default', discover: 'popular', doctor: 'severity', ecosystem: 'type' },
    inspectorScroll: 0,
    helpScroll: 0,
    filter: '',
    filtering: false,
    modal: null,
    textModal: null,
    themeModal: null,
    confirm: null,
    picker: null,
    actionMenu: null,
    settingsModal: null,
    paletteModal: null,
    welcomeModal: null,
    detailPopup: null,
    noticesModal: null,
    psModal: null,
    showHelp: false,
    ...overrides,
  };
  if (overrides.viewMode) {
    state.config = { ...DEFAULT_CONFIG, viewMode: overrides.viewMode };
    state.effectiveUi = resolveEffectiveUi(state.config);
  }
  state.discoverCatalog = overrides.discoverCatalog ?? buildDiscoverCatalog(state, { useRemoteCache: false });
  state.doctorDiagnostics =
    overrides.doctorDiagnostics ??
    runDoctorDiagnostics({
      harnesses: state.harnesses,
      artifacts: state.artifacts,
      ecosystem: state.ecosystem,
      desktopInfo: state.desktopInfo,
      detectDesktopApps: state.detectDesktopApps,
      configFiles: [],
      pathEnv: '',
      env: {},
      toolchains: [],
    });
  return state;
}

test('ui-invariants (#65): Installed LATEST column never renders CPU arch for desktop apps', () => {
  setTheme('copper-slate');
  setIconMode('unicode');

  for (const viewMode of ['simple', 'full']) {
    for (const cols of [100, 120, 160]) {
      const state = buildRichState({ viewMode });
      const plainLines = stripAnsi(renderFrame(state, cols, 28, {})).split('\n');
      const headerLine = plainLines.find((l) => l.includes('TYPE') && l.includes('LOCAL') && l.includes('LATEST') && l.includes('STATUS'));
      assert.ok(headerLine, `Missing Installed table header in ${viewMode} @ ${cols} cols`);

      const latestStart = headerLine.indexOf('LATEST');
      const statusStart = headerLine.indexOf('STATUS');
      assert.ok(latestStart > 0 && statusStart > latestStart, 'Valid LATEST..STATUS header offsets');

      const appRows = plainLines.filter((l) => l.includes('APP') && (l.includes('Claude Desktop') || l.includes('Cursor')));
      assert.equal(appRows.length, 2, `Expected 2 desktop app rows in ${viewMode} @ ${cols} cols`);

      for (const row of appRows) {
        const latestCell = row.slice(latestStart, statusStart).trim();
        assert.doesNotMatch(
          latestCell,
          /^(arm64|x64|ia32|x86_64|amd64)$/i,
          `Desktop app row placed architecture "${latestCell}" under LATEST column (${viewMode} @ ${cols} cols): ${row}`
        );
        assert.equal(
          latestCell,
          'via app',
          `Desktop app row should render "via app" under LATEST column (${viewMode} @ ${cols} cols): ${row}`
        );
      }

      // Emulated app must still keep its inline arch mismatch badge in NAME
      const cursorRow = appRows.find((r) => r.includes('Cursor'));
      assert.ok(cursorRow.includes('x64!'), `Emulated desktop app should retain x64! badge: ${cursorRow}`);
    }
  }
});

test('ui-invariants (#66): verifyNoSymlinkedAncestors returns defined .error with generalized label (never "skill" for cache)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-anc-'));
  try {
    const missingCache = path.join(tmpDir, 'nonexistent-cache');
    const res = verifyNoSymlinkedAncestors(tmpDir, missingCache, 'cache directory');
    assert.equal(res.ok, false);
    assert.equal(typeof res.error, 'string');
    assert.ok(res.error.length > 0, 'error must be non-empty string');
    assert.ok(!/skill/i.test(res.error), `Cache prune error must not mention "skill": ${res.error}`);
    assert.ok(!/\bundefined\b/.test(res.error), `Error must not contain "undefined": ${res.error}`);

    const skillRes = verifyNoSymlinkedAncestors(tmpDir, missingCache, 'skill');
    assert.equal(skillRes.ok, false);
    assert.match(skillRes.error, /skill/i);
  } finally {
    rmTemp(tmpDir);
  }
});

test('ui-invariants (#67/#75): workspace-relative WSL LSP is labeled workspace (never missing) and respects --ascii tree', () => {
  setTheme('copper-slate');
  setIconMode('unicode');

  const state = buildRichState({
    viewMode: 'full',
    tab: 0,
    tabFilter: { installed: 'wsl', discover: 'all', doctor: 'all', ecosystem: 'all' },
    selected: [2, 0, 0, 0], // 0: distro, 1: wsl harness, 2: workspace-relative wsl lsp
  });
  const plain = stripAnsi(renderFrame(state, 128, 28, {}));
  const tsLine = plain.split('\n').find((l) => l.includes('└─') && l.includes('TypeScript'));
  assert.ok(tsLine, 'Expected TypeScript LSP row in WSL view');
  assert.ok(!tsLine.includes('miss'), `Workspace-relative WSL LSP must not show miss: ${tsLine}`);
  assert.ok(tsLine.includes('workspace'), `Workspace-relative WSL LSP row should show workspace: ${tsLine}`);
  assert.ok(!plain.includes('missing binary'), 'Inspector must not label workspace-relative WSL LSP as missing binary');
  assert.ok(plain.includes('workspace-relative'), 'Inspector should label workspace-relative WSL LSP');

  // ASCII mode uses `- instead of └─ for WSL sub-rows (#75)
  setIconMode('ascii');
  const asciiPlain = stripAnsi(renderFrame(state, 128, 28, {}));
  setIconMode('unicode');
  assert.ok(!asciiPlain.includes('└─'), 'WSL sub-rows in ASCII mode must not contain Unicode └─');
  assert.ok(asciiPlain.includes('`- '), 'WSL sub-rows in ASCII mode must render `- tree branch');
});

test('ui-invariants (#68): Ecosystem recognizes desktop apps from state.desktopInfo.installed', () => {
  const ecoState = buildRichState({
    harnesses: [],
    ecosystem: {
      configs: [
        { id: 'claude-desktop', name: 'Claude Desktop', configured: false, configFiles: [] },
        { id: 'cursor', name: 'Cursor', configured: false, configFiles: [] },
        { id: 'codex', name: 'Codex CLI', configured: false, configFiles: [] },
      ],
      mcpServers: [],
      mcpGroups: [],
      skills: [],
      lsps: [],
      rules: [],
    },
  });
  const ecoHarnesses = getEcosystemHarnesses(ecoState);
  assert.ok(
    ecoHarnesses.includes('claude-desktop'),
    `Ecosystem must recognize claude-desktop from state.desktopInfo.installed; got: ${JSON.stringify(ecoHarnesses)}`
  );
  assert.ok(
    ecoHarnesses.includes('cursor'),
    `Ecosystem must recognize cursor-ide -> cursor from state.desktopInfo.installed; got: ${JSON.stringify(ecoHarnesses)}`
  );
  assert.ok(
    !ecoHarnesses.includes('codex'),
    `Uninstalled unconfigured codex should remain absent; got: ${JSON.stringify(ecoHarnesses)}`
  );
  const items = getEcosystemItems(ecoState);
  const cdItem = items.find((it) => it.config?.id === 'claude-desktop');
  assert.ok(cdItem, 'Expected Claude Desktop config row in Ecosystem items');
});

test('ui-invariants (#69): ignored outdated harness is excluded from TUI top-bar update chip', () => {
  setTheme('copper-slate');
  setIconMode('unicode');

  const state = buildRichState({
    viewMode: 'full',
    harnesses: [
      {
        id: 'opencode',
        name: 'OpenCode',
        vendor: 'SST',
        category: 'CLI Agent',
        installed: true,
        inPath: true,
        installedVersion: '2.4.3',
        latestVersion: '2.4.5',
        updateStatus: 'outdated',
        ignored: true,
        source: 'npm',
        activePath: 'C:\\Users\\dev\\npm\\opencode.cmd',
        arch: 'arm64',
        hostArch: 'arm64',
        archMismatch: false,
        duplicates: [],
      },
    ],
  });
  const topLines = stripAnsi(renderFrame(state, 120, 26, {})).split('\n').slice(0, 2).join('\n');
  assert.ok(!topLines.includes('1 update'), `Ignored outdated harness must not show in top-bar update chip: ${topLines}`);
  assert.ok(topLines.includes('up to date'), `Top bar should show up to date when only outdated harness is ignored: ${topLines}`);
});

test('ui-invariants (#70): Detail Popup omits dead inline action hints and duplicate divider lines', () => {
  setTheme('copper-slate');
  setIconMode('unicode');

  const cases = [
    { label: 'Installed CLI', tab: 0, selected: [0, 0, 0, 0], filter: 'all', forbidden: ['u  update', 'd  doctor', 'u update'] },
    { label: 'Desktop App', tab: 0, selected: [4, 0, 0, 0], filter: 'all', forbidden: ['l launch', 'a toggle apps'] },
    { label: 'Discover item', tab: 1, selected: [0, 0, 0, 0], filter: 'all', forbidden: ['i install', 'o web', 'Enter more'] },
    { label: 'WSL distro', tab: 0, selected: [0, 0, 0, 0], filter: 'wsl', forbidden: ['w scan', 'S stop distro'] },
    { label: 'WSL harness', tab: 0, selected: [1, 0, 0, 0], filter: 'wsl', forbidden: ['u update in WSL'] },
    { label: 'WSL LSP', tab: 0, selected: [2, 0, 0, 0], filter: 'wsl', forbidden: ['w rescan distro'] },
  ];

  for (const tc of cases) {
    const state = buildRichState({
      viewMode: 'simple',
      tab: tc.tab,
      selected: tc.selected,
      tabFilter: { installed: tc.filter, discover: 'all', doctor: 'all', ecosystem: 'all' },
      detailPopup: { open: true, scroll: 0 },
    });
    const plain = stripAnsi(renderFrame(state, 120, 28, {}));
    assert.ok(plain.includes('Item Details'), `${tc.label}: Detail Popup should be open`);
    assert.match(plain, /Esc.*Space.*close/i, `${tc.label}: Popup footer should be visible`);

    for (const dead of tc.forbidden) {
      assert.ok(
        !plain.includes(dead),
        `${tc.label}: Detail Popup rendered dead inline action hint "${dead}"`
      );
    }

    // No two horizontal separator rules back-to-back inside the popup box
    const lines = plain.split('\n');
    const ruleRows = lines
      .map((l, idx) => ({ idx, trimmed: l.trim() }))
      .filter(({ trimmed }) => /^│\s*─{10,}\s*│/.test(trimmed));
    for (let i = 1; i < ruleRows.length; i++) {
      assert.ok(
        ruleRows[i].idx - ruleRows[i - 1].idx > 2,
        `${tc.label}: Found duplicate consecutive separator rules at rows ${ruleRows[i - 1].idx} and ${ruleRows[i].idx}`
      );
    }
  }
});

test('ui-invariants (#71): batch checkboxes stay isolated per tab, and Installed B respects active filter/search', () => {
  setTheme('copper-slate');
  setIconMode('unicode');

  // Discover selection must NOT leak empty [ ] checkboxes onto selectable Installed rows (e.g. OpenCode)
  const firstDiscover = buildRichState().discoverCatalog.find((it) => it.defaultInstall?.cmd);
  assert.ok(firstDiscover, 'Need an installable Discover item');

  for (const viewMode of ['simple', 'full']) {
    const state = buildRichState({
      viewMode,
      tab: 0,
      batchSelected: new Set([firstDiscover.id]),
    });
    const plainLines = stripAnsi(renderFrame(state, 120, 28, {})).split('\n');
    const openCodeRow = plainLines.find((l) => l.includes('CLI') && l.includes('OpenCode'));
    assert.ok(openCodeRow, `Expected OpenCode CLI row in ${viewMode}`);
    assert.ok(
      !openCodeRow.includes('[ ]'),
      `Discover selection leaked empty [ ] checkbox onto Installed OpenCode row (${viewMode}): ${openCodeRow}`
    );
  }

  // Installed selection must NOT leak [ ] checkboxes onto Discover tab
  const discState = buildRichState({
    viewMode: 'full',
    tab: 1,
    batchSelected: new Set(['cli:opencode']),
  });
  const discPlain = stripAnsi(renderFrame(discState, 120, 28, {}));
  assert.ok(!discPlain.includes('[ ] '), 'Installed selection must not leak [ ] checkboxes onto Discover tab');

  // Installed B only toggles visible outdated/repair harnesses under active filter & search
  const twoOutdatedState = buildRichState({
    tab: 0,
    filter: 'opencode',
    harnesses: [
      {
        id: 'opencode',
        name: 'OpenCode',
        vendor: 'SST',
        category: 'CLI Agent',
        installed: true,
        inPath: true,
        installedVersion: '2.4.3',
        latestVersion: '2.4.5',
        updateStatus: 'outdated',
        source: 'npm',
        updateAction: { cmd: 'npm', args: ['install', '-g', 'opencode-ai'], label: 'npm i -g opencode-ai' },
      },
      {
        id: 'codex',
        name: 'Codex CLI',
        vendor: 'OpenAI',
        category: 'CLI Agent',
        installed: true,
        inPath: true,
        installedVersion: '0.1.0',
        latestVersion: '0.2.0',
        updateStatus: 'outdated',
        source: 'npm',
        updateAction: { cmd: 'npm', args: ['install', '-g', '@openai/codex'], label: 'npm i -g @openai/codex' },
      },
    ],
  });
  const res = toggleBatchSelectVisibleOutdated(twoOutdatedState);
  assert.equal(res.candidates.length, 1, 'B should only see the filtered OpenCode row');
  assert.ok(twoOutdatedState.batchSelected.has('cli:opencode'));
  assert.ok(!twoOutdatedState.batchSelected.has('cli:codex'), 'Hidden outdated harness must NOT be selected by B');
});

test('ui-invariants (#72): Log/Text/Inspector/Confirm/Settings/Palette scroll bounds & pure renderFrame', () => {
  setTheme('copper-slate');
  setIconMode('unicode');

  // 1. Log modal shared viewport height & scrollLogModal edge cases (line 0 never falsy, follow down stays clamped)
  const logLines = Array.from({ length: 40 }, (_, i) => `Log line ${i + 1}`);
  const batchModal = {
    title: 'Batch update',
    running: true,
    done: false,
    ok: false,
    startedAt: Date.now() - 1000,
    lastOutputAt: Date.now(),
    lines: logLines,
    follow: true,
    scrollOffset: 0,
    batch: { total: 4, completed: 1, current: 2, currentLabel: 'OpenCode' },
  };
  const vpH = getLogModalViewportHeight(batchModal, 20);
  const renderedLog = renderLogModal(batchModal, 80, 20, 0);
  assert.equal(renderedLog.length, 20);
  const maxOff = logLines.length - vpH;

  // Pressing down while following must stay at maxOff (not jump to 1)
  scrollLogModal(batchModal, 1, 20);
  assert.equal(batchModal.scrollOffset, maxOff);
  assert.equal(batchModal.follow, true);

  // Scrolling up from line 0 when paused must stay at 0 (never treat 0 as falsy and jump to maxOff)
  batchModal.follow = false;
  batchModal.scrollOffset = 0;
  scrollLogModal(batchModal, -1, 20);
  assert.equal(batchModal.scrollOffset, 0, 'scrollOffset=0 must never be treated as falsy');
  assert.equal(batchModal.follow, false);

  // 2. renderTextModal exposes opts.meta.maxScroll and renderFrame populates textModalMaxScroll & inspectorMaxScroll
  const tmMeta = {};
  const longText = {
    title: 'Notes',
    lines: Array.from({ length: 50 }, (_, i) => `Release note line ${i + 1}`),
    scrollOffset: 0,
  };
  renderTextModal(longText, 70, 14, { meta: tmMeta });
  assert.ok(tmMeta.maxScroll > 0, 'renderTextModal must populate opts.meta.maxScroll');

  const tmHitMap = {};
  renderFrame(buildRichState({ textModal: longText }), 100, 24, tmHitMap);
  assert.ok(tmHitMap.textModalMaxScroll > 0, 'renderFrame must populate hitMap.textModalMaxScroll');

  const inspHitMap = {};
  renderFrame(buildRichState({ viewMode: 'full', tab: 0 }), 104, 18, inspHitMap);
  assert.equal(typeof inspHitMap.inspectorMaxScroll, 'number');
  assert.ok(inspHitMap.inspectorMaxScroll >= 0, 'renderFrame must populate hitMap.inspectorMaxScroll');

  // 3. Settings modal keeps scrollStart / subScrollStart updated in handlers without mutating state in renderFrame
  const manyHarnesses = Array.from({ length: 25 }, (_, i) => ({
    id: `tool-${i}`,
    name: `Tool ${String(i).padStart(2, '0')}`,
    installed: true,
    installedVersion: '1.0.0',
  }));
  const sm = createSettingsModalState(DEFAULT_CONFIG, manyHarnesses);
  sm.mode = 'pick-pin';
  sm.subSelected = 0;
  sm.subScrollStart = 0;
  for (let i = 0; i < 15; i++) {
    handleSettingsModalKey(sm, '', { name: 'down' }, {}, { totalW: 90, totalH: 15 });
  }
  const scrolledStart = sm.subScrollStart;
  assert.ok(scrolledStart > 0, `Settings picker subScrollStart should advance when moving down, got ${scrolledStart}`);
  // Moving up by 1 stays inside the viewport without jumping scrollStart up
  handleSettingsModalKey(sm, '', { name: 'up' }, {}, { totalW: 90, totalH: 15 });
  assert.equal(sm.subScrollStart, scrolledStart, 'Moving up 1 row inside viewport must not jump subScrollStart');

  // Verify buildSettingsModal stays strictly pure
  const smBefore = JSON.stringify(sm);
  buildSettingsModal(sm, 90, 15, 'Copper Slate');
  assert.equal(JSON.stringify(sm), smBefore, 'buildSettingsModal must remain strictly pure');

  // scrollSettingsModal also keeps scrollStart synced
  scrollSettingsModal(sm, 5, { totalW: 90, totalH: 15 });
  assert.ok(sm.subScrollStart >= scrolledStart);

  // 4. Command Palette keeps scrollStart updated in handleCommandPaletteKey without mutating in render
  const pm = createCommandPaletteState();
  const paletteItems = buildCommandPaletteItems(buildRichState());
  const filtered = filterPaletteItems(paletteItems, '');
  assert.ok(filtered.length > 10, 'Need enough palette items to scroll');
  for (let i = 0; i < 12; i++) {
    handleCommandPaletteKey(pm, filtered, '', { name: 'down' }, { totalH: 14 });
  }
  const pmStart = pm.scrollStart;
  assert.ok(pmStart > 0, `Command palette scrollStart should advance when moving down, got ${pmStart}`);
  handleCommandPaletteKey(pm, filtered, '', { name: 'up' }, { totalH: 14 });
  assert.equal(pm.scrollStart, pmStart, 'Moving up 1 row inside palette viewport must not jump scrollStart');

  const pmBefore = JSON.stringify(pm);
  buildCommandPaletteModal(pm, paletteItems, 80, 14);
  assert.equal(JSON.stringify(pm), pmBefore, 'buildCommandPaletteModal must remain strictly pure');
});

test('ui-invariants (#73/#75): modal bounds at 60x18..120x28, Action Menu scrolling/hitMap, Discover rail 3-digit counts', () => {
  setTheme('copper-slate');
  setIconMode('unicode');

  const viewports = [
    [60, 18],
    [72, 22],
    [80, 24],
    [120, 28],
  ];

  // 1. Dedupe picker never overflows at W=60 and keeps Esc Cancel visible + caps 1-9
  const manyCopies = Array.from({ length: 11 }, (_, i) => ({
    role: i === 0 ? 'ACTIVE' : 'DUP',
    source: `src-${i}`,
    version: '1.0.0',
    sizeBytes: 1024 * 1024,
    path: `C:\\path\\copy-${i}\\tool.exe`,
  }));
  const dedupe60 = buildDedupePickerModal({ harness: { name: 'Claude Code' }, selected: 0, copies: manyCopies.slice(0, 2) }, 60);
  for (const line of dedupe60) {
    assert.ok(visibleLength(line) <= 60, `Dedupe modal overflowed 60 cols: ${visibleLength(line)}`);
  }
  const dedupe60Txt = stripAnsi(dedupe60.join('\n'));
  assert.ok(dedupe60Txt.includes('Esc') && dedupe60Txt.includes('Cancel'), `Dedupe footer clipped Esc Cancel at W=60:\n${dedupe60Txt}`);
  const dedupe11Txt = stripAnsi(buildDedupePickerModal({ harness: { name: 'Claude Code' }, selected: 0, copies: manyCopies }, 90).join('\n'));
  assert.ok(dedupe11Txt.includes('1-9') && !dedupe11Txt.includes('1-11'), `Dedupe modal must show 1-9 not 1-11:\n${dedupe11Txt}`);

  // 2. Help overlay capped to bodyH with scrolling support & updated shortcuts across all viewports
  for (const [W, H] of viewports) {
    const hm = {};
    const st = buildRichState({
      showHelp: true,
      helpScroll: 0,
      selfUpdate: { updateAvailable: true, latestVersion: '2.6.0' },
    });
    const out = renderFrame(st, W, H, hm);
    const lines = out.split('\n');
    assert.equal(lines.length, H, `Help overlay ${W}x${H} exact height`);
    for (const l of lines) assert.ok(visibleLength(l) <= W, `Help overlay ${W}x${H} overflow`);
    const bodyPlain = stripAnsi(lines.slice(2, H - 1).join('\n'));
    assert.ok(/[╭┌]/.test(bodyPlain) && /[╰└]/.test(bodyPlain), `Help overlay ${W}x${H} borders must not be sliced off`);
    if (H <= 24) {
      assert.ok(hm.helpMaxScroll > 0, `Help overlay at ${W}x${H} must expose helpMaxScroll > 0`);
      const stScrolled = buildRichState({ showHelp: true, helpScroll: hm.helpMaxScroll });
      const scrolledPlain = stripAnsi(renderFrame(stScrolled, W, H, {}));
      assert.ok(scrolledPlain.includes('WSL') || scrolledPlain.includes('Clean'), `Scrolled help overlay at ${W}x${H} should show lower shortcuts`);
    }
  }
  const helpFullPlain = stripAnsi(renderFrame(buildRichState({ showHelp: true, selfUpdate: { updateAvailable: true, latestVersion: '2.6.0' } }), 120, 32, {}));
  assert.ok(helpFullPlain.includes('Ctrl+U'), 'Help overlay must mention Ctrl+U self-update');
  assert.ok(!helpFullPlain.includes('(U to self-update)'), 'Help overlay must not claim U to self-update');
  const helpModalPlain = stripAnsi(buildHelpOverlay(100, { appVersion: '2.5.0', selfUpdate: { updateAvailable: true, latestVersion: '2.6.0' } }).join('\n'));
  assert.ok(helpModalPlain.includes('Ctrl+U'), 'buildHelpOverlay must stay in sync with Ctrl+U self-update');

  // 3. Action menu with 12 actions scrolls to fit bodyH, maps hitMap only to on-screen rows, and shows 1-9
  const twelveActions = Array.from({ length: 12 }, (_, i) => ({
    label: `Action #${i + 1}`,
    hint: `hint-${i + 1}`,
    run: () => {},
  }));
  for (const [W, H] of viewports) {
    const hm = {};
    const st = buildRichState({
      actionMenu: { title: 'Claude Code', subtitle: 'v2.1.337 · native', actions: twelveActions, selected: 10 },
    });
    const out = renderFrame(st, W, H, hm);
    const lines = out.split('\n');
    assert.equal(lines.length, H, `Action menu ${W}x${H} exact height`);
    for (const l of lines) assert.ok(visibleLength(l) <= W, `Action menu ${W}x${H} overflow`);
    const plain = stripAnsi(out);
    assert.ok(plain.includes('1-9') && !plain.includes('1-12'), `Action menu must show 1-9 not 1-12 at ${W}x${H}`);
    assert.ok(plain.includes('Action #11'), `Selected Action #11 must be visible in scrolled window at ${W}x${H}`);
    assert.ok(hm.modalItems.length > 0 && hm.modalItems.length <= twelveActions.length);
    for (const mi of hm.modalItems) {
      assert.ok(mi.rowStart >= 3 && mi.rowEnd <= H - 1, `Action menu hitMap row ${mi.rowStart} must stay on screen (3..${H - 1})`);
    }
    assert.ok(hm.modalItems.some((mi) => mi.idx === 10), 'Selected action index 10 must be registered in hitMap');
  }

  // 4. Processes modal fits 60x18..120x28 without clipping rows or Esc close
  const manyProcs = Array.from({ length: 10 }, (_, i) => ({
    name: `ai-agent-process-${i + 1}.exe`,
    pidCount: i + 1,
    ramBytes: (500 - i * 30) * 1024 * 1024,
  }));
  for (const [W, H] of viewports) {
    const st = buildRichState({
      psModal: true,
      processInfo: {
        available: true,
        wslVm: { running: true, ramBytes: 1024 * 1024 * 1024 },
        totalAiRamBytes: 2 * 1024 * 1024 * 1024,
        activeProcesses: manyProcs,
      },
    });
    const out = renderFrame(st, W, H, {});
    const lines = out.split('\n');
    assert.equal(lines.length, H, `Processes modal ${W}x${H} exact height`);
    for (const l of lines) assert.ok(visibleLength(l) <= W, `Processes modal ${W}x${H} overflow`);
    const bodyPlain = stripAnsi(lines.slice(2, H - 1).join('\n'));
    assert.ok(/[╭┌]/.test(bodyPlain) && /[╰└]/.test(bodyPlain), `Processes modal ${W}x${H} borders intact`);
    assert.ok(bodyPlain.includes('Esc') && /close/i.test(bodyPlain), `Processes modal ${W}x${H} must keep Esc Close visible`);
  }
  const directProcs = buildProcessesModal(
    { processInfo: { totalAiRamBytes: 100_000_000, wslVm: { running: false, ramBytes: 0 }, activeProcesses: manyProcs } },
    60,
    15
  );
  assert.ok(directProcs.length <= 15, `buildProcessesModal height ${directProcs.length} must not exceed totalH 15`);

  // 5. Discover category rail never clips 3-digit counts (e.g. 105)
  const bigCatalog = Array.from({ length: 105 }, (_, i) => ({
    id: `cli-item-${i}`,
    name: `Tool ${i}`,
    vendor: 'Vendor',
    category: 'CLI Agent',
    discoverKind: 'cli',
    stars: 1000 + i,
    via: 'npm',
    isNew: true,
    isHot: true,
    alreadyInstalled: false,
    defaultInstall: { cmd: 'npm', args: ['i', '-g', `tool-${i}`], label: `npm i -g tool-${i}` },
  }));
  const railState = buildRichState({
    viewMode: 'full',
    tab: 1,
    discoverLimit: 0, // unlimited -> 105 items in All / New & Hot / New / CLIs
    discoverCatalog: bigCatalog,
  });
  const railOut = stripAnsi(renderFrame(railState, 140, 28, {}));
  const railNewHotLine = railOut
    .split('\n')
    .map((line) => line.slice(0, 20))
    .find((col) => col.includes('New & Hot'));
  assert.ok(
    railNewHotLine && railNewHotLine.includes('105'),
    `Discover category rail must render 3-digit count 105 without clipping: ${railNewHotLine}`
  );
});

test('ui-invariants (#75): Welcome whats-new footer, Palette rules/hints, Doctor repair [o] hint', () => {
  setTheme('copper-slate');
  setIconMode('unicode');

  // 1. Welcome modal whats-new footer
  const wnState = buildRichState({
    welcomeModal: createWelcomeModalState({
      mode: 'whats-new',
      version: '2.5.0',
      whatsNew: { version: '2.5.0', date: '2026-12-06', items: [{ category: 'Added', text: 'Test item' }] },
    }),
  });
  const wnPlain = stripAnsi(renderFrame(wnState, 120, 28, {}));
  const wnLines = wnPlain.split('\n');
  assert.equal(wnLines[wnLines.length - 1].trim(), '', 'Outer footer must stay suppressed while Welcome modal is open');
  assert.ok(wnPlain.includes('scroll') && wnPlain.includes('Continue') && wnPlain.includes('Open Preferences'), `Unexpected whats-new internal footer: ${wnPlain}`);
  assert.ok(!wnPlain.includes('←→'), `whats-new footer must not show onboarding ←→ change hint: ${wnPlain}`);

  // 2. Command Palette: nav:ecosystem-rules routes to 'rule' (not 'rules'), no misleading single-key 'a'/'S' hints
  let jumpedSection = null;
  const paletteItems = buildCommandPaletteItems(buildRichState(), {
    jumpToEcosystem: (sec) => { jumpedSection = sec; },
    switchTab: (_t, sec) => { jumpedSection = sec; },
  });
  const rulesItem = paletteItems.find((it) => it.id === 'nav:ecosystem-rules');
  assert.ok(rulesItem, 'Palette should contain nav:ecosystem-rules');
  rulesItem.run();
  assert.equal(jumpedSection, 'rule', 'nav:ecosystem-rules must pass "rule" to jumpToEcosystem');

  const toggleAppsItem = paletteItems.find((it) => it.id === 'action:toggle-desktop-apps');
  assert.ok(toggleAppsItem && toggleAppsItem.hint !== 'a', `toggle-desktop-apps must not use misleading global hint "a": ${toggleAppsItem?.hint}`);
  const stopWslItem = paletteItems.find((it) => it.id === 'action:stop-wsl');
  if (stopWslItem) {
    assert.ok(stopWslItem.hint !== 'S', `stop-wsl must not use misleading global hint "S": ${stopWslItem.hint}`);
  }

  // 3. Doctor Inspector for repair item: only show [o] native doctor when h.doctorAction exists
  const repairNoDoc = {
    kind: 'repair',
    title: 'Broken Tool',
    detail: 'Installation corrupted',
    path: 'C:\\Users\\dev\\bin\\broken.exe',
    harness: { id: 'broken', name: 'Broken Tool', repairAction: { label: 'reinstall' } },
  };
  const docNoActionTxt = stripAnsi(buildDoctorInspectorPanel(buildRichState(), repairNoDoc, 60, 20, {}).join('\n'));
  assert.ok(!docNoActionTxt.includes('native doctor'), 'Repair item without doctorAction must not show native doctor hint');
  assert.ok(docNoActionTxt.includes('open folder'), 'Repair item with path and no doctorAction should show open folder hint');

  const repairWithDoc = {
    ...repairNoDoc,
    harness: { ...repairNoDoc.harness, doctorAction: { cmd: 'broken', args: ['doctor'], label: 'broken doctor' } },
  };
  const docWithActionTxt = stripAnsi(buildDoctorInspectorPanel(buildRichState(), repairWithDoc, 60, 20, {}).join('\n'));
  assert.ok(docWithActionTxt.includes('native doctor'), 'Repair item with doctorAction should show native doctor hint');
});

test('ui-invariants: zero undefined/null/NaN/[object Object] tokens across tabs, views, and modals', () => {
  setTheme('copper-slate');
  setIconMode('unicode');

  const modalVariants = [
    { name: 'base', patch: {} },
    { name: 'help', patch: { showHelp: true } },
    { name: 'theme', patch: { themeModal: { themes: listThemes(), selected: 0, originalThemeId: 'copper-slate' } } },
    { name: 'settings', patch: { settingsModal: createSettingsModalState(DEFAULT_CONFIG) } },
    { name: 'palette', patch: { paletteModal: createCommandPaletteState() } },
    { name: 'welcome', patch: { welcomeModal: createWelcomeModalState({ mode: 'whats-new', version: '2.5.0', whatsNew: { version: '2.5.0', date: '2026-12-06', items: [{ category: 'Added', text: 'Test item' }] } }) } },
    { name: 'detailPopup', patch: { detailPopup: { open: true, scroll: 0 } } },
  ];

  for (const viewMode of ['simple', 'full']) {
    for (let tab = 0; tab < 4; tab++) {
      const st = buildRichState({ viewMode, tab });
      const out = renderFrame(st, 120, 28, {});
      const lines = out.split('\n');
      assert.equal(lines.length, 28, `${viewMode} tab=${tab} exact row count`);
      for (let i = 0; i < lines.length; i++) {
        assert.ok(visibleLength(lines[i]) <= 120, `${viewMode} tab=${tab} row ${i} overflow`);
        const plain = stripAnsi(lines[i]);
        assert.ok(
          !/\b(undefined|null|NaN)\b|\[object Object\]/.test(plain),
          `${viewMode} tab=${tab} row ${i} leaked bad token: ${plain}`
        );
      }
    }
  }

  for (const mv of modalVariants) {
    const st = buildRichState({ viewMode: 'full', ...mv.patch });
    const out = renderFrame(st, 120, 28, {});
    const lines = out.split('\n');
    assert.equal(lines.length, 28, `modal=${mv.name} exact row count`);
    for (let i = 0; i < lines.length; i++) {
      assert.ok(visibleLength(lines[i]) <= 120, `modal=${mv.name} row ${i} overflow`);
      const plain = stripAnsi(lines[i]);
      assert.ok(
        !/\b(undefined|null|NaN)\b|\[object Object\]/.test(plain),
        `modal=${mv.name} row ${i} leaked bad token: ${plain}`
      );
    }
  }
});

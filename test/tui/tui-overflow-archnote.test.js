import test from 'node:test';
import assert from 'node:assert/strict';

import { getSubCategoriesForKind } from '../../src/discover.js';
import { IS_WIN } from '../../src/platform.js';
import {
  setColorEnabled,
  setIconMode,
  setTheme,
  getIconMode,
  getTheme,
  stripAnsi,
  sliceVisible,
  visibleLength,
} from '../../src/ansi.js';
import { DEFAULT_CONFIG, resolveEffectiveUi } from '../../src/config.js';
import { HARNESS_CATALOG, getHarnessById } from '../../src/catalog.js';
import { buildArchNote, buildFixArchAction } from '../../src/scanner.js';
import {
  createInitialTuiState,
  renderFrame,
  buildDetailPopupPlainText,
  getListForTab,
} from '../../src/tui.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { createMouseHandler } from '../../src/tui/mouse.js';
import { createKeypressHandler } from '../../src/tui/keypress.js';

function makeFixtureState(overrides = {}) {
  const viewMode = overrides.viewMode ?? 'full';
  const cfg = { ...DEFAULT_CONFIG, viewMode, ...overrides.configPatch };
  const effectiveUi = resolveEffectiveUi(cfg);
  const harnesses = overrides.harnesses ?? [
    {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '2.1.0',
      latestVersion: '2.2.0',
      updateStatus: 'outdated',
      source: 'native',
      activePath: 'C:\\Users\\dev\\.local\\bin\\claude.exe',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archStatus: 'native',
      archLabel: 'arm64',
      archNote: null,
      duplicates: [],
      updateAction: { cmd: 'claude', args: ['update'], label: 'claude update' },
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
      activePath: 'C:\\Users\\dev\\.local\\bin\\herdr.exe',
      arch: 'x64',
      hostArch: 'arm64',
      archMismatch: true,
      archStatus: 'emulated',
      archLabel: 'x64 (emulated on arm64)',
      archNote:
        'Herdr currently ships Windows x64 binaries (runs under Prism emulation); native ARM64 is tracked upstream.',
      duplicates: [],
    },
  ];
  const desktopInstalled = overrides.desktopInstalled ?? [
    {
      id: 'herdr-desktop',
      name: 'Herdr Desktop',
      vendor: 'Herdr',
      category: 'Desktop App',
      version: '0.4.0',
      source: 'Native',
      installPath: 'C:\\Users\\dev\\AppData\\Local\\Herdr\\Herdr.exe',
      arch: 'x64',
      hostArch: 'arm64',
      archMismatch: true,
      archStatus: 'emulated',
      archLabel: 'x64 (emulated on arm64)',
      archNote:
        'Herdr Desktop currently targets Windows x64; native ARM64 builds are tracked in herdrdev/herdr-app.',
      harnessId: 'herdr',
    },
  ];
  const utilities = overrides.utilities ?? [
    {
      id: 'ripgrep',
      name: 'ripgrep',
      vendor: 'BurntSushi',
      category: 'Search',
      installed: true,
      inPath: true,
      installedVersion: '14.1.0',
      latestVersion: '14.1.0',
      updateStatus: 'up-to-date',
      source: 'cargo',
      activePath: 'C:\\Users\\dev\\.cargo\\bin\\rg.exe',
    },
  ];
  const ecosystem = overrides.ecosystem ?? {
    configs: [],
    mcpServers: [
      {
        id: 'context7',
        name: 'context7',
        source: 'Claude Code',
        harness: 'Claude Code',
        harnessId: 'claude',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@upstash/context7-mcp'],
        configPath: '/home/dev/.claude.json',
        path: '/home/dev/.claude.json',
        status: 'ok',
        enabled: true,
      },
    ],
    mcpGroups: [],
    skills: [
      {
        id: 'tdd',
        name: 'test-driven-development',
        harness: 'Claude Code',
        harnessId: 'claude',
        scope: 'user',
        path: '/home/dev/.agents/skills/tdd/SKILL.md',
        paths: ['/home/dev/.agents/skills/tdd/SKILL.md'],
        duplicateStatus: 'unique',
      },
    ],
    lsps: [
      {
        id: 'ts-ls',
        name: 'typescript-language-server',
        command: 'typescript-language-server',
        language: 'TypeScript',
        installed: true,
        inPath: true,
        broken: false,
        path: '/usr/local/bin/typescript-language-server',
        version: '4.3.3',
      },
    ],
    rules: [],
    hooks: [],
  };
  const discoverCatalog = overrides.discoverCatalog ?? [
    {
      id: 'sk-workflow',
      name: 'Workflow Pack',
      vendor: 'obra',
      category: 'Agent Skill Pack',
      discoverKind: 'skill',
      skillCategory: 'workflow',
      stars: 12000,
      via: 'npx',
      description: 'Workflow skills.',
    },
    {
      id: 'sk-ai',
      name: 'AI Prompt Pack',
      vendor: 'obra',
      category: 'Agent Skill Pack',
      discoverKind: 'skill',
      skillCategory: 'ai',
      stars: 8000,
      via: 'npx',
      description: 'AI prompt skills.',
    },
    {
      id: 'cli-aider',
      name: 'Aider',
      vendor: 'Paul Gauthier',
      category: 'CLI Agent',
      discoverKind: 'cli',
      stars: 28000,
      via: 'uv',
      description: 'Pair programmer.',
    },
  ];
  const state = createInitialTuiState({
    config: cfg,
    effectiveUi,
    tab: 0,
    harnesses,
    utilities,
    desktopInfo: { apps: desktopInstalled, installed: desktopInstalled, appxAvailable: true },
    ecosystem,
    discoverCatalog,
    wslInfo: overrides.wslInfo ?? {
      available: true,
      distros: [{ name: 'Ubuntu-24.04', state: 'Running', version: '2', isDefault: true }],
    },
    ...overrides,
  });
  return state;
}

function makeInteractiveHarness(state, cols = 80, rows = 24) {
  const runtime = {
    exited: false,
    tuiSuspended: false,
    lastCols: cols,
    lastRows: rows,
    lastHitMap: {},
    lastClick: { tab: -1, idx: -1, ts: 0 },
    pendingReleaseNotesReqId: 0,
  };
  let lastFrame = '';
  const render = () => {
    const hm = {};
    lastFrame = renderFrame(state, cols, rows, hm);
    runtime.lastHitMap = hm;
    return lastFrame;
  };
  const core = {
    stdout: { rows, columns: cols },
    isSmallTerminal: () => false,
    releaseNotesTracker: { invalidate: () => {} },
    clearToastTimer: () => {},
    exitAltScreen: () => {},
    triggerExit: () => {},
    setNotice: () => {},
    copyTextToClipboard: () => {},
    copyDetailPopupContent: () => {},
    persistConfig: () => ({ ok: true }),
    resetTabSelection: () => {
      state.selected[0] = 0;
    },
    getActiveSelectionIdx: () => state.selected[0] || 0,
    getActiveItem: () => null,
    setSelection: (_t, idx) => {
      state.selected[0] = Math.max(0, idx);
    },
    selectVisibleTab: (idx) => {
      state.tab = idx;
    },
    applyConfigState: () => {},
    render,
    refreshAll: async () => {},
    runInModal: async () => {},
  };
  const services = { loadConfig: () => state.config };
  const actions = {
    confirmSelfUpdate: () => {},
    openThemeSelector: () => {},
    openSettingsModal: () => {},
    scrollDetailPopup: () => {},
    previewThemeIndex: () => {},
    saveSelectedTheme: () => {},
    cancelThemeSelector: () => {},
    switchToTab: () => {},
    getSettingsCallbacks: () => ({}),
    getCommandPaletteActions: () => ({}),
  };
  const actionMenu = { openActionMenu: () => {}, confirmDedupeSelection: () => {} };
  const handleMouse = createMouseHandler({ state, runtime, services, core, actions, actionMenu });
  const handleKeypress = createKeypressHandler({ state, runtime, services, core, actions, actionMenu });
  render();
  return {
    runtime,
    render,
    getLastFrame: () => lastFrame,
    handleMouse,
    handleKeypress,
  };
}

// ---------------------------------------------------------------------------
// #215: Clipped filter pill bar overflow arrows, windowing, ASCII, hitMap
// ---------------------------------------------------------------------------

test('#215: clipped Installed filter pill bar renders Unicode › and ASCII > within exact bounds', () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  try {
    setTheme('copper-slate');
    setColorEnabled(true);

    for (const [iconMode, expectedRight] of [
      ['unicode', '›'],
      ['ascii', '>'],
    ]) {
      setIconMode(iconMode);
      for (const [cols, rows, viewMode] of [
        [60, 18, 'full'],
        [80, 24, 'simple'],
        [120, 34, 'full'],
      ]) {
        const state = makeFixtureState({ viewMode });
        const hitMap = {};
        const frame = renderFrame(state, cols, rows, hitMap);
        const lines = frame.split('\n');
        assert.equal(lines.length, rows, `${iconMode} ${cols}x${rows}: exact row count`);
        for (const l of lines) {
          assert.ok(visibleLength(l) <= cols, `${iconMode} ${cols}x${rows}: line overflow ${visibleLength(l)} > ${cols}`);
        }
        const row4 = stripAnsi(lines[3]);
        // At 60x18 Full and 120x34 Full (and 80x24 Simple on Windows with WSL), pills clip and must show right overflow arrow
        const needsRightArrow = cols !== 80 || IS_WIN;
        if (needsRightArrow) {
          const rightArrow = (hitMap.filterPillArrows || []).find((a) => a.dir === 'right');
          assert.ok(rightArrow, `${iconMode} ${cols}x${rows} (${viewMode}): expected right overflow arrow in hitMap.filterPillArrows`);
          assert.equal(rightArrow.row, 4);
          assert.equal(
            sliceVisible(row4, rightArrow.startCol - 1, rightArrow.endCol),
            expectedRight,
            `${iconMode} ${cols}x${rows}: hitMap right arrow coords must match rendered "${expectedRight}" in: ${row4}`
          );
          const leftArrow = (hitMap.filterPillArrows || []).find((a) => a.dir === 'left');
          assert.equal(leftArrow, undefined, `${iconMode} ${cols}x${rows}: initial window should not show left arrow`);
        }
        // Every visible pill in hitMap must strictly match the rendered row4 text
        for (const pill of hitMap.filterPills) {
          assert.equal(pill.row, 4);
          const slice = sliceVisible(row4, pill.startCol - 1, pill.endCol);
          assert.ok(slice.trim().length > 0, `${iconMode} ${cols}x${rows}: pill ${pill.filterId} hitMap aligned to empty text`);
        }
      }
    }
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
    setColorEnabled(true);
  }
});

test('#215: active off-screen filter pill always scrolls into view with ‹ / < left arrow and pure renderFrame', () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  try {
    setTheme('copper-slate');

    for (const [iconMode, expectedLeft] of [
      ['unicode', '‹'],
      ['ascii', '<'],
    ]) {
      setIconMode(iconMode);
      const state = makeFixtureState({
        viewMode: 'full',
        tabFilter: { installed: 'issues', discover: 'all', doctor: 'all', ecosystem: 'all' },
      });
      const before = JSON.stringify({ tabFilter: state.tabFilter, tabFilterScroll: state.tabFilterScroll });
      const hitMap = {};
      const frame = renderFrame(state, 120, 34, hitMap);
      assert.equal(
        JSON.stringify({ tabFilter: state.tabFilter, tabFilterScroll: state.tabFilterScroll }),
        before,
        'renderFrame must remain strictly pure'
      );

      const lines = frame.split('\n');
      for (const l of lines) assert.ok(visibleLength(l) <= 120);
      const row4 = stripAnsi(lines[3]);

      const issuesPill = (hitMap.filterPills || []).find((p) => p.filterId === 'issues');
      assert.ok(issuesPill, `${iconMode}: active "issues" pill must be scrolled into view in hitMap.filterPills`);
      assert.match(
        sliceVisible(row4, issuesPill.startCol - 1, issuesPill.endCol),
        /Iss/i,
        `${iconMode}: issues pill hitMap must match rendered label`
      );

      const leftArrow = (hitMap.filterPillArrows || []).find((a) => a.dir === 'left');
      assert.ok(leftArrow, `${iconMode}: scrolled window must expose left overflow arrow`);
      assert.equal(
        sliceVisible(row4, leftArrow.startCol - 1, leftArrow.endCol),
        expectedLeft,
        `${iconMode}: left arrow hitMap must match rendered "${expectedLeft}"`
      );
    }
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
  }
});

test('#215: clicking › and ‹ arrows scrolls pill window, clicking revealed pill selects it, and g keeps active pill visible', async () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  try {
    setTheme('copper-slate');
    setIconMode('unicode');

    const state = makeFixtureState({ viewMode: 'full' });
    const h = makeInteractiveHarness(state, 120, 34);

    // Initially at windowStart=0; 'issues' is clipped off-screen right
    assert.ok(
      !h.runtime.lastHitMap.filterPills.some((p) => p.filterId === 'issues'),
      'Expected "issues" to start off-screen right in 120x34 Full View'
    );
    const rightArrow = (h.runtime.lastHitMap.filterPillArrows || []).find((a) => a.dir === 'right');
    assert.ok(rightArrow, 'Expected clickable right overflow arrow');

    // Click right arrow -> reveals 'issues' and shows left arrow
    await h.handleMouse({ btn: 0, col: rightArrow.startCol, row: rightArrow.row, release: false });
    const revealedIssues = (h.runtime.lastHitMap.filterPills || []).find((p) => p.filterId === 'issues');
    assert.ok(revealedIssues, 'Clicking right arrow must reveal off-screen "issues" pill');
    const leftArrow = (h.runtime.lastHitMap.filterPillArrows || []).find((a) => a.dir === 'left');
    assert.ok(leftArrow, 'After scrolling right, left arrow must appear');

    // Click left arrow -> returns to start where 'all' is visible again
    await h.handleMouse({ btn: 0, col: leftArrow.startCol, row: leftArrow.row, release: false });
    assert.ok(
      h.runtime.lastHitMap.filterPills.some((p) => p.filterId === 'all'),
      'Clicking left arrow must scroll back to reveal "all"'
    );

    // Click right arrow again, then click revealed 'issues' pill -> activates 'issues'
    const rightArrow2 = (h.runtime.lastHitMap.filterPillArrows || []).find((a) => a.dir === 'right');
    await h.handleMouse({ btn: 0, col: rightArrow2.startCol, row: rightArrow2.row, release: false });
    const issuesBtn = (h.runtime.lastHitMap.filterPills || []).find((p) => p.filterId === 'issues');
    await h.handleMouse({ btn: 0, col: issuesBtn.startCol, row: issuesBtn.row, release: false });
    assert.equal(state.tabFilter.installed, 'issues');
    assert.ok(
      h.runtime.lastHitMap.filterPills.some((p) => p.filterId === 'issues'),
      'Activated "issues" pill must stay visible'
    );

    // Cycle through ALL filters with `g`: every single active filter must remain visible in hitMap.filterPills
    for (let step = 0; step < 12; step++) {
      await h.handleKeypress('g', { name: 'g' });
      const activeId = state.tabFilter.installed;
      assert.ok(
        h.runtime.lastHitMap.filterPills.some((p) => p.filterId === activeId),
        `After pressing g (step ${step}), active filter "${activeId}" must be scrolled into view`
      );
      for (const line of h.getLastFrame().split('\n')) {
        assert.ok(visibleLength(line) <= 120, `Frame overflow after g step ${step}`);
      }
    }
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
  }
});

test('#215: Discover skill sub-filter pill bar (Row 5) and narrow Discover tab (W < 108) show overflow arrows & scroll', async () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  try {
    setTheme('copper-slate');
    setIconMode('unicode');

    // 1. Discover Skills sub-filter pill bar in Narrow (<100 cols) mode (Row 5 windowed pill row)
    const skillState = makeFixtureState({
      viewMode: 'full',
      tab: 1,
      tabFilter: { installed: 'all', discover: 'skill', doctor: 'all', ecosystem: 'all' },
      discoverSkillCategory: 'all',
      discoverCatalog: getSubCategoriesForKind('skill').map(({ slug }) => ({
        id: slug, name: slug, discoverKind: 'skill', skillCategory: slug,
      })),
    });
    const h = makeInteractiveHarness(skillState, 80, 24);
    const rightSkillArrow = (h.runtime.lastHitMap.skillCategoryArrows || []).find((a) => a.dir === 'right');
    assert.ok(rightSkillArrow && rightSkillArrow.row === 5, 'Discover Skills Row 5 must expose right overflow arrow');
    const row5 = stripAnsi(h.getLastFrame().split('\n')[4]);
    assert.equal(sliceVisible(row5, rightSkillArrow.startCol - 1, rightSkillArrow.endCol), '›');

    // Click right skill arrow -> reveals 'ai' category
    await h.handleMouse({ btn: 0, col: rightSkillArrow.startCol, row: rightSkillArrow.row, release: false });
    assert.ok(
      (h.runtime.lastHitMap.skillCategoryPills || []).some((p) => p.categoryId === 'ai' || p.categoryId === 'testing'),
      'Clicking Row 5 right arrow must reveal hidden skill categories'
    );
    assert.ok(
      (h.runtime.lastHitMap.skillCategoryArrows || []).some((a) => a.dir === 'left'),
      'After scrolling Row 5 right, left arrow must appear'
    );

    // Setting discoverSkillCategory to last category ('ai') auto-scrolls it into view
    skillState.discoverSkillCategory = 'ai';
    skillState.skillCategoryScroll = null;
    h.render();
    assert.ok(
      (h.runtime.lastHitMap.skillCategoryPills || []).some((p) => p.categoryId === 'ai'),
      'Active "ai" skill category must be scrolled into view'
    );

    // 2. Narrow Discover tab (80x24 Simple View, W < 108 collapses left rail to Row 4 pills)
    const narrowDisc = makeFixtureState({
      discoverCatalog: ['app', 'cli', 'utility', 'lsp', 'mcp', 'skill'].map((discoverKind) => ({
        id: discoverKind, name: discoverKind, discoverKind, isNew: true,
      })),
      viewMode: 'simple',
      tab: 1,
      tabFilter: { installed: 'all', discover: 'lsp', doctor: 'all', ecosystem: 'all' },
    });
    const narrowHm = {};
    const narrowFrame = renderFrame(narrowDisc, 80, 24, narrowHm);
    for (const l of narrowFrame.split('\n')) assert.ok(visibleLength(l) <= 80);
    assert.ok(
      (narrowHm.filterPills || []).some((p) => p.filterId === 'lsp'),
      'Active "lsp" Discover filter at 80x24 must be scrolled into view'
    );
    assert.ok(
      (narrowHm.filterPillArrows || []).some((a) => a.dir === 'left'),
      'Narrow Discover tab scrolled to "lsp" must show left overflow arrow'
    );
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
  }
});

test('#215: NO_COLOR mode renders overflow arrows and active pills without color SGR codes', () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  try {
    setTheme('copper-slate');
    setIconMode('unicode');
    setColorEnabled(false);

    const state = makeFixtureState({
      viewMode: 'full',
      tabFilter: { installed: 'issues', discover: 'all', doctor: 'all', ecosystem: 'all' },
    });
    const hitMap = {};
    const frame = renderFrame(state, 120, 34, hitMap);
    // NO_COLOR disables color SGR codes (38;/48;/30-37/40-47/90-97); structural bold/reverse may remain
    assert.ok(!/\x1b\[(?:38|48);|\x1b\[(?:3[0-7]|4[0-7]|9[0-7]|10[0-7])m/.test(frame), 'NO_COLOR frame must not emit color ANSI codes');
    const row4 = stripAnsi(frame.split('\n')[3]);
    const leftArrow = (hitMap.filterPillArrows || []).find((a) => a.dir === 'left');
    assert.ok(leftArrow, 'NO_COLOR clipped pill bar must still register left overflow arrow');
    assert.equal(sliceVisible(row4, leftArrow.startCol - 1, leftArrow.endCol), '‹');
  } finally {
    setColorEnabled(true);
    setTheme(prevTheme);
    setIconMode(prevIcon);
  }
});

test('#215: Windows WSL is immediately discoverable in default Simple View at 80x24 and 120x34', { skip: !IS_WIN }, () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  try {
    setTheme('copper-slate');
    setIconMode('unicode');

    for (const [cols, rows] of [
      [80, 24],
      [120, 34],
    ]) {
      const state = makeFixtureState({
        viewMode: 'simple',
        wslInfo: {
          available: true,
          distros: [{ name: 'Ubuntu-24.04', state: 'Running', version: '2', isDefault: true }],
        },
      });
      const hitMap = {};
      const frame = renderFrame(state, cols, rows, hitMap);
      const lines = frame.split('\n');
      assert.equal(lines.length, rows);
      for (const l of lines) assert.ok(visibleLength(l) <= cols);

      const wslPill = (hitMap.filterPills || []).find((p) => p.filterId === 'wsl');
      assert.ok(
        wslPill,
        `Windows default Simple View at ${cols}x${rows} must show clickable WSL filter pill without scrolling`
      );
      const row4 = stripAnsi(lines[3]);
      assert.match(
        sliceVisible(row4, wslPill.startCol - 1, wslPill.endCol),
        /WSL/,
        `Windows Simple View ${cols}x${rows}: WSL pill hitMap must match rendered WSL label`
      );
    }
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
  }
});

// ---------------------------------------------------------------------------
// #216: item.archNote in Inspector, Detail Popup, Detail Copy, and Catalog
// ---------------------------------------------------------------------------

test('#216: split Inspector renders wrapped item.archNote beneath Arch for CLI, TUI, and Desktop App within pane bounds', () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  try {
    setTheme('copper-slate');
    setIconMode('unicode');

    const cliItem = {
      id: 'goose',
      name: 'Goose',
      vendor: 'Block',
      category: 'Autonomous',
      installed: true,
      inPath: true,
      installedVersion: '1.62.0',
      latestVersion: '1.62.0',
      updateStatus: 'up-to-date',
      source: 'binary',
      activePath: 'C:\\Users\\dev\\bin\\goose.exe',
      arch: 'x64',
      hostArch: 'arm64',
      archMismatch: true,
      archStatus: 'emulated',
      archLabel: 'x64 (emulated on arm64)',
      archNote:
        'Goose currently ships Windows x64 binaries (runs under Prism emulation); native Windows ARM64 builds are not published upstream yet.',
      duplicates: [],
    };
    const tuiItem = {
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
      archStatus: 'emulated',
      archLabel: 'x64 (emulated on arm64)',
      archNote:
        'Herdr currently ships Windows x64 binaries (runs under Prism emulation); native ARM64 is tracked upstream.',
      duplicates: [],
    };
    const appItem = {
      id: 'herdr-desktop',
      name: 'Herdr Desktop',
      vendor: 'Herdr',
      category: 'Desktop App',
      version: '0.4.0',
      source: 'Native',
      installPath: 'C:\\Users\\dev\\AppData\\Local\\Herdr\\Herdr.exe',
      arch: 'x64',
      hostArch: 'arm64',
      archMismatch: true,
      archStatus: 'emulated',
      archLabel: 'x64 (emulated on arm64)',
      archNote:
        'Herdr Desktop currently targets Windows x64; native ARM64 builds are tracked in herdrdev/herdr-app.',
      harnessId: 'herdr',
    };

    const cases = [
      { label: 'CLI', id: 'goose', snippet: 'Prism emulation' },
      { label: 'TUI', id: 'herdr', snippet: 'tracked upstream' },
      { label: 'Desktop App', id: 'herdr-desktop', snippet: 'herdrdev/herdr-app' },
    ];

    for (const [cols, rows] of [
      [120, 34],
      [80, 24],
    ]) {
      for (const tc of cases) {
        const baseState = makeFixtureState({
          viewMode: 'full',
          harnesses: [cliItem, tuiItem],
          desktopInstalled: [appItem],
          utilities: [],
          ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] },
        });
        const idx = getListForTab(baseState, 'installed').findIndex((it) => it.id === tc.id);
        assert.ok(idx >= 0, `Could not find fixture item ${tc.id}`);
        // At 80x24 stacked Inspector (7 rows tall), scroll down 3 lines so Arch + archNote enter the 5-line viewport
        const state = {
          ...baseState,
          selected: [idx, 0, 0, 0],
          inspectorScroll: cols < 104 ? (tc.id === 'herdr-desktop' ? 2 : 3) : 0,
        };
        const frame = renderFrame(state, cols, rows, {});
        const lines = frame.split('\n');
        assert.equal(lines.length, rows);
        for (const l of lines) {
          assert.ok(visibleLength(l) <= cols, `${tc.label} @ ${cols}x${rows} overflowed ${cols}`);
        }
        const plain = stripAnsi(frame);
        const archRowIdx = lines.findIndex((l) => stripAnsi(l).includes('Arch'));
        assert.ok(archRowIdx >= 0, `${tc.label} @ ${cols}x${rows}: Arch row missing\n${plain}`);
        const noteRowIdx = lines.findIndex((l) => stripAnsi(l).includes(tc.snippet));
        assert.ok(
          noteRowIdx > archRowIdx && noteRowIdx <= archRowIdx + 5,
          `${tc.label} @ ${cols}x${rows}: expected archNote ("${tc.snippet}") right beneath Arch row (${archRowIdx}), found at ${noteRowIdx}\n${plain}`
        );
      }
    }
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
  }
});

test('#216: Detail Popup renders archNote beneath Arch, omits it when archMismatch is false, and Detail Copy includes redacted archNote', () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  try {
    setTheme('copper-slate');
    setIconMode('unicode');

    const tuiItem = {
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
      activePath: 'C:\\Users\\alice\\bin\\herdr.exe',
      arch: 'x64',
      hostArch: 'arm64',
      archMismatch: true,
      archStatus: 'emulated',
      archLabel: 'x64 (emulated on arm64)',
      archNote:
        'Herdr currently ships Windows x64 binaries (runs under Prism emulation); native ARM64 is tracked upstream.',
      duplicates: [],
    };
    const appItem = {
      id: 'herdr-desktop',
      name: 'Herdr Desktop',
      vendor: 'Herdr',
      category: 'Desktop App',
      version: '0.4.0',
      source: 'Native',
      installPath: 'C:\\Users\\alice\\AppData\\Local\\Herdr\\Herdr.exe',
      arch: 'x64',
      hostArch: 'arm64',
      archMismatch: true,
      archStatus: 'emulated',
      archLabel: 'x64 (emulated on arm64)',
      archNote:
        'Herdr Desktop currently targets Windows x64 (C:\\Users\\alice\\AppData\\Local\\Herdr); native ARM64 is tracked upstream.',
      harnessId: 'herdr',
    };
    const nativeItem = {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '2.1.0',
      latestVersion: '2.1.0',
      updateStatus: 'up-to-date',
      source: 'native',
      activePath: 'C:\\Users\\alice\\bin\\claude.exe',
      arch: 'arm64',
      hostArch: 'arm64',
      archMismatch: false,
      archStatus: 'native',
      archLabel: 'arm64',
      archNote: 'SHOULD_NOT_APPEAR_WHEN_NATIVE',
      duplicates: [],
    };

    const baseState = makeFixtureState({
      viewMode: 'simple',
      harnesses: [tuiItem, nativeItem],
      desktopInstalled: [appItem],
      utilities: [],
      ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] },
      detailPopup: { open: true, scroll: 0 },
    });
    const list = getListForTab(baseState, 'installed');
    const tuiIdx = list.findIndex((it) => it.id === 'herdr');
    const nativeIdx = list.findIndex((it) => it.id === 'claude');
    const appIdx = list.findIndex((it) => it.id === 'herdr-desktop');
    assert.ok(tuiIdx >= 0 && nativeIdx >= 0 && appIdx >= 0);

    // 1. TUI Detail Popup & Copy
    const tuiState = { ...baseState, selected: [tuiIdx, 0, 0, 0] };
    const tuiPopupFrame = renderFrame(tuiState, 80, 24, {});
    for (const l of tuiPopupFrame.split('\n')) assert.ok(visibleLength(l) <= 80);
    const tuiPlain = stripAnsi(tuiPopupFrame);
    assert.ok(tuiPlain.includes('Item Details'));
    assert.ok(
      tuiPlain.includes('Windows x64') && tuiPlain.includes('Prism') && tuiPlain.includes('emulation'),
      `TUI Detail Popup must display wrapped archNote:\n${tuiPlain}`
    );

    const tuiCopied = buildDetailPopupPlainText(tuiState, { homeDir: 'C:\\Users\\alice' });
    assert.ok(
      tuiCopied.includes('Herdr currently ships Windows x64 binaries (runs under Prism emulation); native ARM64 is tracked upstream.'),
      `Detail Popup copy for TUI must include full archNote:\n${tuiCopied}`
    );

    // 2. Desktop App Detail Popup & Copy (with home path redaction in archNote)
    const appState = { ...baseState, selected: [appIdx, 0, 0, 0] };
    const appPopupFrame = renderFrame(appState, 80, 24, {});
    for (const l of appPopupFrame.split('\n')) assert.ok(visibleLength(l) <= 80);
    const appPlain = stripAnsi(appPopupFrame);
    assert.ok(appPlain.includes('Herdr Desktop currently targets'), 'Desktop App Detail Popup must display archNote');

    const appCopied = buildDetailPopupPlainText(appState, { homeDir: 'C:\\Users\\alice' });
    assert.ok(appCopied.includes('Herdr Desktop currently targets Windows x64'), 'Detail Popup copy for App must include archNote');
    assert.ok(!appCopied.includes('C:\\Users\\alice'), 'Detail Popup copy must redact homeDir inside archNote');

    // 3. Native item (archMismatch: false) must NOT display archNote
    const nativeState = { ...baseState, selected: [nativeIdx, 0, 0, 0] };
    const nativePlain = stripAnsi(renderFrame(nativeState, 80, 24, {}));
    assert.ok(!nativePlain.includes('SHOULD_NOT_APPEAR_WHEN_NATIVE'), 'Native item must not display archNote');

    // 4. Incompatible arch with long unbroken URL token wraps safely within 60 cols
    const incompatState = makeFixtureState({
      viewMode: 'simple',
      harnesses: [
        {
          ...tuiItem,
          id: 'legacy-ppc',
          name: 'Legacy Tool',
          arch: 'ppc',
          archStatus: 'incompatible',
          archLabel: 'ppc (incompatible on arm64)',
          archNote: 'Binary incompatible: https://example.com/very-long-unbroken-tracking-url-for-arm64-port-status',
        },
      ],
      desktopInstalled: [],
      utilities: [],
      ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] },
      detailPopup: { open: true, scroll: 0 },
    });
    const incompatFrame = renderFrame(incompatState, 60, 18, {});
    for (const l of incompatFrame.split('\n')) assert.ok(visibleLength(l) <= 60, `Incompatible popup overflowed 60: ${visibleLength(l)}`);
    assert.ok(stripAnsi(incompatFrame).includes('Binary incompatible:'));
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
  }
});

test('#216: HARNESS_CATALOG includes verified arm64NativeStatus and arm64Note for x64-only harnesses (herdr, goose)', () => {
  const herdr = getHarnessById('herdr');
  assert.ok(herdr);
  assert.equal(herdr.arm64NativeStatus, 'x64-only');
  assert.equal(typeof herdr.arm64Note, 'string');
  assert.ok(herdr.arm64Note.length > 20);

  const goose = getHarnessById('goose');
  assert.ok(goose);
  assert.equal(goose.arm64NativeStatus, 'x64-only');
  assert.equal(typeof goose.arm64Note, 'string');
  assert.ok(goose.arm64Note.includes('x64') && goose.arm64Note.includes('ARM64'));

  // Sanity: all catalog entries with arm64NativeStatus === 'x64-only' must have a non-empty arm64Note
  for (const h of HARNESS_CATALOG) {
    if (h.arm64NativeStatus === 'x64-only') {
      assert.ok(typeof h.arm64Note === 'string' && h.arm64Note.trim().length > 0, `${h.id} missing arm64Note`);
    }
  }
});

test('#216: buildArchNote respects arm64NotePlatforms (no Windows Prism text on macOS) and buildFixArchAction never runs mutating updateAction for x64-only harnesses', () => {
  const goose = getHarnessById('goose');
  const herdr = getHarnessById('herdr');
  const x64OnArm64 = { arch: 'x64', hostArch: 'arm64', status: 'emulated', mismatch: true };

  // Windows ARM64: Goose and Herdr show their Windows Prism arm64Note
  for (const item of [goose, herdr]) {
    const winNote = buildArchNote(item, x64OnArm64, null, { platform: 'win32' });
    assert.equal(winNote, item.arm64Note, `${item.id} on win32/arm64 should use arm64Note`);

    // macOS Apple Silicon (Rosetta 2): must NOT show Windows / Prism text
    const macNote = buildArchNote(item, x64OnArm64, null, { platform: 'darwin' });
    assert.ok(macNote && !/windows|prism/i.test(macNote), `${item.id} on darwin/arm64 must not show Windows Prism text: ${macNote}`);
    assert.match(macNote, /emulated/i);
  }

  // Windows ARM64 x64-only fixArchAction must be informational-only (cmd: null), never executing mutating `goose update`
  const gooseWithUpdate = {
    ...goose,
    source: 'binary on PATH',
    updateAction: { label: 'goose update', cmd: 'goose', args: ['update'] },
  };
  const gooseFix = buildFixArchAction(gooseWithUpdate, x64OnArm64, { platform: 'win32' });
  assert.ok(gooseFix, 'Expected informational fixArchAction for Goose on win32/arm64');
  assert.equal(gooseFix.available, false);
  assert.equal(gooseFix.cmd, null, 'x64-only fixArchAction must not attach mutating updateAction.cmd');
  assert.deepEqual(gooseFix.args, []);
  assert.equal(gooseFix.note, goose.arm64Note);
  assert.match(gooseFix.label, /No native ARM64 build/i);
});

test('#215: switchToTab with explicit filter clears stale tabFilterScroll so returning to active filter brings pill back into view', () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  try {
    setTheme('copper-slate');
    setIconMode('unicode');

    const state = makeFixtureState({ viewMode: 'full' });
    let renderCount = 0;
    const actions = createTuiActions({
      state,
      runtime: { exited: false, lastCols: 120, lastRows: 34, lastHitMap: {} },
      services: { loadConfig: () => state.config },
      core: {
        stdout: { rows: 34, columns: 120 },
        releaseNotesTracker: { next: () => 1, isCurrent: () => true, invalidate: () => {} },
        setNotice: () => {},
        copyTextToClipboard: () => {},
        persistConfig: () => ({ ok: true }),
        resetTabSelection: () => {
          state.selected[0] = 0;
        },
        getActiveItem: () => null,
        applyConfigState: () => {},
        render: () => {
          renderCount += 1;
        },
        refreshAll: async () => {},
        runInModal: async () => {},
      },
      ui: {
        iconOverride: null,
        syncTerminalTitle: () => {},
      },
    });

    // Simulate user scrolling pill bar right while 'all' is active (hiding 'all' off-screen left)
    state.tabFilter.installed = 'all';
    state.tabFilterScroll = { installed: { offset: 3, anchorFilter: 'all' } };
    const scrolledHm = {};
    renderFrame(state, 120, 34, scrolledHm);
    assert.ok(
      !scrolledHm.filterPills.some((p) => p.filterId === 'all'),
      'Precondition: manual scroll offset 3 hides "all" off-screen left'
    );

    // Clicking the Installed top chip calls switchToTab('installed', 'all')
    actions.switchToTab('installed', 'all');
    assert.equal(renderCount, 1);
    assert.equal(
      state.tabFilterScroll.installed,
      undefined,
      'switchToTab with explicit filterId must clear stale tabFilterScroll for target tab'
    );

    const resetHm = {};
    renderFrame(state, 120, 34, resetHm);
    assert.ok(
      resetHm.filterPills.some((p) => p.filterId === 'all'),
      'After switchToTab("installed", "all"), "all" pill must be scrolled back into view'
    );
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
  }
});

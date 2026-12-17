// #751: compact Enter action menus (<= 3 primary actions + `More options ▸`) across every tab.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

const SAVED_ENV = { COLORTERM: process.env.COLORTERM, NO_COLOR: process.env.NO_COLOR, HM_NO_COLOR: process.env.HM_NO_COLOR };
process.env.COLORTERM = 'truecolor';
delete process.env.NO_COLOR;
delete process.env.HM_NO_COLOR;

const { getIconMode, isColorEnabled, setColorEnabled, setIconMode, stripAnsi, visibleLength } = await import('../../src/ansi.js');
const model = await import('../../src/tui/action-menu-model.js');
const {
  assembleActionMenu,
  splitActionHint,
  getActionMenuEntries,
  getActionMenuRows,
  openMoreOptions,
  closeMoreOptions,
  hasMoreOptions,
  MAX_PRIMARY_ACTIONS,
  MORE_OPTIONS_ID,
} = model;
const { buildActionMenuModal } = await import('../../src/tui/modals.js');
const { buildActionMenuModal: directBuild } = await import('../../src/tui/action-menu-modal.js');
const { handleActionMenuModalKeypress } = await import('../../src/tui/keypress/list-modals.js');
const { createMouseHandler } = await import('../../src/tui/mouse.js');
const { createActionMenuController } = await import('../../src/tui/action-menu.js');
const { createInitialTuiState } = await import('../../src/tui/state.js');
const { renderFrame } = await import('../../src/tui/render.js');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** Run `fn` with color and icon mode set, then restore them. */
async function withUi({ color = true, icons = 'unicode' } = {}, fn) {
  const prev = [isColorEnabled(), getIconMode()];
  try {
    setColorEnabled(color);
    setIconMode(icons);
    return await fn();
  } finally {
    setColorEnabled(prev[0]);
    setIconMode(prev[1]);
  }
}

/** A recording action. */
function act(label, extra = {}, log = []) {
  return { label, run: () => log.push(label), ...extra };
}

/** A Doctor-style menu: 4 primary candidates, utilities, a destructive action and tab actions. */
function sampleMenu(log = []) {
  return assembleActionMenu({
    title: 'Bad TOML',
    subtitle: 'parse error',
    tab: 'doctor',
    actions: [
      act('Fix TOML', { hint: '[f] confirm' }, log),
      act('Preview file', { hint: '[v]' }, log),
      act('Run native doctor', { hint: 'claude doctor', rank: 2 }, log),
      act('Ask Agent', { hint: '[a]' }, log),
      act('Open config file location', { hint: '[o] config.toml', tier: 'more' }, log),
      act('Delete redundant file', { destructive: true }, log),
      act('Copy path', { tier: 'more' }, log),
      act('Backups & Restore', { scope: 'tab' }, log),
      act('Report issue / Send diagnostics', { hint: '[!]', scope: 'tab' }, log),
    ],
  });
}

const labels = (list) => list.map((a) => a.label);

// 1. Model ------------------------------------------------------------------------------------------

test('#751: splitActionHint extracts leading keycaps and keeps the detail', () => {
  assert.deepEqual(splitActionHint('[f] confirm'), { shortcuts: ['f'], detail: 'confirm' });
  assert.deepEqual(splitActionHint('[f] / [K]'), { shortcuts: ['f', 'K'], detail: '' });
  assert.deepEqual(splitActionHint('[o] config.toml'), { shortcuts: ['o'], detail: 'config.toml' });
  assert.deepEqual(splitActionHint('npm i -g foo'), { shortcuts: [], detail: 'npm i -g foo' });
  assert.deepEqual(splitActionHint(undefined), { shortcuts: [], detail: '' });
  assert.deepEqual(splitActionHint('[x] y', 'X'), { shortcuts: ['X', 'x'], detail: 'y' });
  assert.deepEqual(splitActionHint('[X] backup first', 'X'), { shortcuts: ['X'], detail: 'backup first' });
  // Bounded keycap tokens: a pathological hint stays linear and is not treated as a keycap.
  const hostile = `[${'['.repeat(50000)}`;
  const t0 = Date.now();
  assert.deepEqual(splitActionHint(hostile).shortcuts, []);
  assert.ok(Date.now() - t0 < 200);
});

test('#751: assembleActionMenu caps primary rows at 3 and adds More options', () => {
  const menu = sampleMenu();
  assert.equal(MAX_PRIMARY_ACTIONS, 3);
  assert.equal(menu.assembled, true);
  assert.equal(menu.view, 'primary');
  const entries = getActionMenuEntries(menu);
  assert.deepEqual(labels(entries), ['Fix TOML', 'Preview file', 'Ask Agent', 'More options']);
  assert.equal(entries.at(-1).id, MORE_OPTIONS_ID);
  assert.ok(entries.length <= 4);
});

test('#751: More options lists Item (destructive last) then Tab', () => {
  const menu = sampleMenu();
  assert.ok(openMoreOptions(menu));
  const rows = getActionMenuRows(menu).map((r) => (r.kind === 'header' ? `# ${r.label}` : r.action.label));
  assert.deepEqual(rows, [
    '# Item',
    'Run native doctor',
    'Open config file location',
    'Copy path',
    'Delete redundant file',
    '# Tab',
    'Backups & Restore',
    'Report issue / Send diagnostics',
  ]);
  const entries = getActionMenuEntries(menu);
  assert.equal(entries.find((a) => a.label === 'Delete redundant file').destructive, true);
  assert.equal(entries.find((a) => a.label === 'Report issue / Send diagnostics').scope, 'tab');
});

test('#751: Esc from More options restores focus on the More options row', () => {
  const menu = sampleMenu();
  openMoreOptions(menu);
  menu.selected = 2;
  assert.ok(closeMoreOptions(menu));
  assert.equal(menu.view, 'primary');
  assert.equal(getActionMenuEntries(menu)[menu.selected].id, MORE_OPTIONS_ID);
  assert.equal(closeMoreOptions(menu), false, 'already on the primary view');
});

test('#751: small menus stay flat; empty primaries promote safe actions first', () => {
  const flat = assembleActionMenu({ actions: [act('A'), act('Copy', { tier: 'more' }), act('Tab', { scope: 'tab' })] });
  assert.equal(hasMoreOptions(flat), false);
  assert.deepEqual(labels(getActionMenuEntries(flat)), ['A', 'Copy', 'Tab']);
  assert.equal(openMoreOptions(flat), false);

  const noPrimary = assembleActionMenu({
    actions: [
      act('Remove copy', { destructive: true }),
      act('Copy path', { tier: 'more' }),
      act('Backups', { scope: 'tab' }),
      act('Report', { scope: 'tab' }),
      act('Run all doctors', { scope: 'tab' }),
    ],
  });
  assert.deepEqual(labels(getActionMenuEntries(noPrimary)), ['Copy path', 'Backups', 'Report', 'More options']);
  openMoreOptions(noPrimary);
  assert.deepEqual(labels(getActionMenuEntries(noPrimary)), ['Remove copy', 'Run all doctors']);
});

test('#751: rank orders primaries, ids dedupe, invalid actions drop', () => {
  const menu = assembleActionMenu({
    actions: [
      act('Preview', { id: 'preview' }),
      act('Resolve drift', { rank: 0 }),
      act('Alt fix', { rank: 2 }),
      act('Preview again', { id: 'preview' }),
      null,
      false,
      { label: 'No run' },
      { label: '', run: () => {} },
      act('Ask'),
    ],
  });
  assert.deepEqual(labels(getActionMenuEntries(menu)), ['Resolve drift', 'Preview', 'Ask', 'More options']);
  openMoreOptions(menu);
  assert.deepEqual(labels(getActionMenuEntries(menu)), ['Alt fix']);
});

test('#751: an explicit primary destructive action stays primary', () => {
  const menu = assembleActionMenu({
    actions: [act('Delete artifact', { tier: 'primary', destructive: true }), act('Ask'), act('Copy', { tier: 'more' })],
  });
  assert.deepEqual(labels(getActionMenuEntries(menu)), ['Delete artifact', 'Ask', 'Copy']);
});

// 2. Render -----------------------------------------------------------------------------------------

test('#751: primary view fits 80x24 with keycaps and no [10] labels', async () => {
  await withUi({ color: true, icons: 'unicode' }, () => {
    assert.equal(buildActionMenuModal, directBuild, 'modals.js re-exports the shared renderer');
    const lines = buildActionMenuModal(sampleMenu(), 80, 22);
    assert.ok(lines.length <= 22);
    for (const l of lines) assert.ok(visibleLength(l) <= 80, `overflow: ${stripAnsi(l)}`);
    const text = stripAnsi(lines.join('\n'));
    assert.match(text, /\[1\] Fix TOML/);
    assert.match(text, /\[4\] More options ▸/);
    assert.match(text, /More/);
    assert.ok(!/\[5\]/.test(text), 'at most 4 rows');
    assert.ok(!text.includes('Backups'), 'tab actions live in More options');
    assert.match(text, /1-4/);
  });
});

test('#751: More view renders Item/Tab headers, breadcrumb and Back hint', async () => {
  await withUi({ color: true, icons: 'unicode' }, () => {
    const menu = sampleMenu();
    openMoreOptions(menu);
    const meta = {};
    const lines = buildActionMenuModal(menu, 80, 22, meta);
    const text = stripAnsi(lines.join('\n'));
    assert.match(text, /More options/);
    assert.match(text, /Item ─/);
    assert.match(text, /Tab ─/);
    assert.match(text, /Back/);
    assert.ok(text.indexOf('Item') < text.indexOf('Delete redundant file'));
    assert.ok(text.indexOf('Delete redundant file') < text.indexOf('Tab ─'));
    // Headers are not selectable: hit rows skip them.
    assert.deepEqual(
      meta.items.map((it) => it.idx),
      [0, 1, 2, 3, 4, 5]
    );
    assert.deepEqual(
      meta.items.map((it) => it.rowOffset),
      [1, 2, 3, 4, 6, 7]
    );
  });
});

test('#751: NO_COLOR and ASCII render plain keycaps with no Unicode chrome', async () => {
  await withUi({ color: false, icons: 'ascii' }, () => {
    for (const view of ['primary', 'more']) {
      const menu = sampleMenu();
      if (view === 'more') openMoreOptions(menu);
      // NO_COLOR keeps only the reverse-video selection bar (SGR 7/27), like every other modal.
      const raw = buildActionMenuModal(menu, 80, 22).join('\n').replace(/\x1b\[(?:7|27)m/g, '');
      assert.ok(!raw.includes('\x1b['), `${view}: no color escapes under NO_COLOR`);
      assert.ok(/^[\x20-\x7e\n]*$/.test(raw), `${view}: ASCII-only output`);
      if (view === 'primary') {
        assert.match(raw, /More options >/);
        assert.match(raw, /\[f\] confirm/);
        assert.match(raw, /\[m\]/);
      } else {
        assert.match(raw, /Item -/);
        assert.match(raw, /\[Esc\]\/\[<-\] Back/);
      }
    }
  });
});

test('#751: legacy picker menus stay flat and never show unreachable [10] labels', async () => {
  await withUi({ color: false, icons: 'unicode' }, () => {
    const picker = { title: 'Pick', selected: 11, actions: Array.from({ length: 12 }, (_, i) => act(`Agent ${i + 1}`)) };
    assert.equal(getActionMenuEntries(picker).length, 12);
    const text = stripAnsi(buildActionMenuModal(picker, 80, 40).join('\n'));
    assert.match(text, /\[9\] Agent 9/);
    assert.ok(!text.includes('[10]'));
    assert.ok(!text.includes('[12]'));
    assert.match(text, /Agent 12/);
    assert.ok(!text.includes('More options'));
  });
});

// 3. Keypress ---------------------------------------------------------------------------------------

function keyCtx(menu) {
  const state = { actionMenu: menu };
  let renders = 0;
  const ctx = { state, runtime: { lastHitMap: { modalItems: [] } }, core: { render: () => (renders += 1) } };
  return { ctx, state, renders: () => renders };
}

const KEY = {
  esc: [undefined, { name: 'escape' }],
  left: [undefined, { name: 'left' }],
  right: [undefined, { name: 'right' }],
  down: [undefined, { name: 'down' }],
  up: [undefined, { name: 'up' }],
  enter: ['\r', { name: 'return' }],
  m: ['m', { name: 'm' }],
  q: ['q', { name: 'q' }],
  end: [undefined, { name: 'end' }],
};

test('#751: m / → / Enter open More options; Esc / ← return with focus on More', async () => {
  for (const opener of ['m', 'right', 'enter']) {
    for (const back of ['esc', 'left']) {
      const log = [];
      const { ctx, state } = keyCtx(sampleMenu(log));
      if (opener === 'enter') {
        await handleActionMenuModalKeypress(ctx, ...KEY.end);
        assert.equal(getActionMenuEntries(state.actionMenu)[state.actionMenu.selected].id, MORE_OPTIONS_ID);
      }
      await handleActionMenuModalKeypress(ctx, ...KEY[opener]);
      assert.equal(state.actionMenu.view, 'more', `${opener} opens More`);
      assert.equal(state.actionMenu.selected, 0);
      await handleActionMenuModalKeypress(ctx, ...KEY.down);
      await handleActionMenuModalKeypress(ctx, ...KEY[back]);
      assert.ok(state.actionMenu, `${back} must not close the whole menu`);
      assert.equal(state.actionMenu.view, 'primary');
      assert.equal(getActionMenuEntries(state.actionMenu)[state.actionMenu.selected].id, MORE_OPTIONS_ID);
      assert.deepEqual(log, [], 'navigation runs nothing');
    }
  }
});

test('#751: digit 4 opens More; digits and Enter inside More run the action and close', async () => {
  const log = [];
  const { ctx, state } = keyCtx(sampleMenu(log));
  await handleActionMenuModalKeypress(ctx, '4', { name: '4' });
  assert.equal(state.actionMenu.view, 'more');
  await handleActionMenuModalKeypress(ctx, '3', { name: '3' });
  assert.equal(state.actionMenu, null);
  assert.deepEqual(log, ['Copy path']);

  const log2 = [];
  const k2 = keyCtx(sampleMenu(log2));
  await handleActionMenuModalKeypress(k2.ctx, ...KEY.m);
  await handleActionMenuModalKeypress(k2.ctx, ...KEY.end);
  await handleActionMenuModalKeypress(k2.ctx, ...KEY.enter);
  assert.equal(k2.state.actionMenu, null);
  assert.deepEqual(log2, ['Report issue / Send diagnostics']);
});

test('#751: q closes from either view; primary digits run directly', async () => {
  const { ctx, state } = keyCtx(sampleMenu());
  await handleActionMenuModalKeypress(ctx, ...KEY.m);
  await handleActionMenuModalKeypress(ctx, ...KEY.q);
  assert.equal(state.actionMenu, null);

  const log = [];
  const k = keyCtx(sampleMenu(log));
  await handleActionMenuModalKeypress(k.ctx, '2', { name: '2' });
  assert.equal(k.state.actionMenu, null);
  assert.deepEqual(log, ['Preview file']);
});

test('#751: legacy menus keep ←/→ as up/down and ignore m', async () => {
  const log = [];
  const picker = { title: 'Pick', selected: 0, actions: [act('A', {}, log), act('B', {}, log), act('C', {}, log)] };
  const { ctx, state } = keyCtx(picker);
  await handleActionMenuModalKeypress(ctx, ...KEY.right);
  assert.equal(state.actionMenu.selected, 1);
  await handleActionMenuModalKeypress(ctx, ...KEY.m);
  assert.equal(state.actionMenu.selected, 1);
  assert.equal(state.actionMenu.view, undefined);
  await handleActionMenuModalKeypress(ctx, ...KEY.left);
  assert.equal(state.actionMenu.selected, 0);
  await handleActionMenuModalKeypress(ctx, ...KEY.esc);
  assert.equal(state.actionMenu, null);
  assert.deepEqual(log, []);
});

// 4. Mouse + full frame -----------------------------------------------------------------------------

function frameHarness(menu, cols = 80, rows = 24) {
  const state = createInitialTuiState({ tab: 'doctor', harnesses: [] });
  state.actionMenu = menu;
  const runtime = { exited: false, lastHitMap: {}, lastClick: { tab: -1, idx: -1, ts: 0 } };
  let frame = '';
  const render = () => {
    const hm = {};
    frame = renderFrame(state, cols, rows, hm);
    runtime.lastHitMap = hm;
  };
  const core = {
    render,
    setNotice: () => {},
    getActiveSelectionIdx: () => 0,
    isSmallTerminal: () => false,
    stdout: { rows, columns: cols },
  };
  const handleMouse = createMouseHandler({
    state,
    runtime,
    services: {},
    core,
    actions: {},
    actionMenu: { openActionMenu: () => {}, confirmDedupeSelection: () => {} },
  });
  render();
  return { state, runtime, render, handleMouse, frame: () => frame };
}

test('#751: full 80x24 frame maps clicks to rows; More row opens the submenu', async () => {
  await withUi({ color: true, icons: 'unicode' }, async () => {
    const log = [];
    const h = frameHarness(sampleMenu(log));
    const lines = h.frame().split('\n');
    assert.equal(lines.length, 24);
    for (const l of lines) assert.ok(visibleLength(l) <= 80);
    const items = h.runtime.lastHitMap.modalItems;
    assert.equal(items.length, 4);
    const moreHit = items.find((it) => it.idx === 3);
    assert.match(stripAnsi(lines[moreHit.rowStart - 1]), /More options ▸/);

    await h.handleMouse({ btn: 0, col: moreHit.startCol + 2, row: moreHit.rowStart, release: false });
    assert.equal(h.state.actionMenu.view, 'more');
    assert.deepEqual(log, []);

    // In More options the header rows are not clickable; each mapped row matches its label.
    const moreLines = h.frame().split('\n');
    const moreItems = h.runtime.lastHitMap.modalItems;
    const entries = getActionMenuEntries(h.state.actionMenu);
    assert.equal(moreItems.length, entries.length);
    for (const it of moreItems) {
      assert.ok(stripAnsi(moreLines[it.rowStart - 1]).includes(entries[it.idx].label), entries[it.idx].label);
    }
    const copyHit = moreItems.find((it) => entries[it.idx].label === 'Copy path');
    await h.handleMouse({ btn: 0, col: copyHit.startCol + 2, row: copyHit.rowStart, release: false });
    assert.equal(h.state.actionMenu, null);
    assert.deepEqual(log, ['Copy path']);
  });
});

test('#751: wheel stays inside the current view; clicking outside closes', async () => {
  const h = frameHarness(sampleMenu());
  for (let i = 0; i < 10; i++) await h.handleMouse({ btn: 65, col: 40, row: 12, release: false });
  assert.equal(h.state.actionMenu.selected, 3);
  await h.handleMouse({ btn: 0, col: 1, row: 1, release: false });
  assert.equal(h.state.actionMenu, null);
});

// 5. Cross-tab standardization ----------------------------------------------------------------------

function controllerFor(state, extraActions = {}, selectedIdx = 0) {
  const fn = () => {};
  return createActionMenuController({
    state,
    services: { loadConfig: () => state.config, openExternalTarget: fn, resolveStandaloneInstallerCommand: () => ({ ok: false }) },
    core: {
      setNotice: fn,
      copyTextToClipboard: fn,
      render: fn,
      getActiveSelectionIdx: () => selectedIdx,
      refreshTarget: fn,
      runInModal: fn,
    },
    actions: {
      openBackupsModal: fn,
      openBugReportModal: fn,
      askAgentForDoctorItem: fn,
      previewDoctorItem: fn,
      previewEcosystemItem: fn,
      confirmApplyDoctorItemFix: fn,
      copyRedactedDoctorReport: fn,
      runBatchNativeDoctors: fn,
      confirmUninstallItem: fn,
      openReleaseNotesModal: fn,
      openSessionsMenu: fn,
      toggleDesktopDetection: fn,
      scanTargetWslDistro: fn,
      confirmStopWsl: fn,
      buildInstalledEcoPreviewItem: (it) => it,
      getMultiCopyEntries: () => [],
      ...extraActions,
    },
  });
}

/** Asserts the #751 contract on an opened menu and returns its views. */
function assertStandardMenu(state, name) {
  const menu = state.actionMenu;
  assert.ok(menu, `${name}: menu opens`);
  assert.equal(menu.assembled, true, `${name}: built by assembleActionMenu`);
  const primary = getActionMenuEntries(menu);
  assert.ok(primary.length <= 4, `${name}: <= 4 primary rows (${labels(primary)})`);
  assert.ok(primary.filter((a) => !a.isMoreOptions).length <= 3, `${name}: <= 3 primary actions`);
  for (const a of menu.actions) {
    assert.ok(a.tier === 'primary' || a.tier === 'more', `${name}: ${a.label} tier`);
    assert.ok(a.scope === 'item' || a.scope === 'tab', `${name}: ${a.label} scope`);
  }
  let more = [];
  if (hasMoreOptions(menu)) {
    openMoreOptions(menu);
    more = getActionMenuEntries(menu);
    const firstTab = more.findIndex((a) => a.scope === 'tab');
    if (firstTab >= 0) assert.ok(more.slice(firstTab).every((a) => a.scope === 'tab'), `${name}: Tab section last`);
    const itemSection = firstTab >= 0 ? more.slice(0, firstTab) : more;
    const firstDestructive = itemSection.findIndex((a) => a.destructive);
    if (firstDestructive >= 0) {
      assert.ok(itemSection.slice(firstDestructive).every((a) => a.destructive), `${name}: destructive at Item bottom`);
    }
    closeMoreOptions(menu);
  }
  return { primary: labels(primary), more: labels(more), all: menu.actions };
}

test('#751: Doctor item menu puts the fix first and global actions in More/Tab', () => {
  const state = createInitialTuiState({
    tab: 'doctor',
    harnesses: [],
    doctorDiagnostics: {
      items: [
        {
          key: 'mcp-win:x',
          kind: 'mcp-windows',
          severity: 'error',
          title: 'npx MCP on Windows',
          detail: 'needs cmd /c',
          path: '/tmp/fake/.mcp.json',
          mcp: { name: 'x' },
        },
      ],
    },
  });
  controllerFor(state).openActionMenu();
  const { primary, more } = assertStandardMenu(state, 'doctor');
  assert.equal(primary[0], 'Auto-fix Windows MCP command (diff preview)');
  assert.ok(primary.includes('Ask Agent (redacted troubleshooting handoff)'));
  assert.equal(primary.at(-1), 'More options');
  for (const l of ['Open MCP config location', 'Copy path', 'Copy redacted Doctor report', 'Backups & Restore', 'Report issue / Send diagnostics']) {
    assert.ok(more.includes(l), `More has ${l}: ${more}`);
  }
  const report = state.actionMenu.actions.find((a) => a.label === 'Copy redacted Doctor report');
  assert.equal(report.scope, 'tab');
  assert.deepEqual(report.shortcuts, ['c']);
  assert.equal(report.detail, '', 'no prose next to the keycap');
});

test('#751: Doctor empty state promotes global actions into the primary rows', () => {
  const state = createInitialTuiState({ tab: 'doctor', harnesses: [], doctorDiagnostics: { items: [] } });
  controllerFor(state).openActionMenu();
  const { primary, more } = assertStandardMenu(state, 'doctor-empty');
  assert.equal(state.actionMenu.title, 'Doctor Actions');
  assert.deepEqual(primary, ['Copy redacted Doctor report', 'Backups & Restore', 'Report issue / Send diagnostics']);
  assert.deepEqual(more, []);
});

test('#751: Ecosystem menu keeps Open/Copy in More and Uninstall at the Item bottom', () => {
  const state = createInitialTuiState({
    tab: 'ecosystem',
    harnesses: [],
    ecosystem: { rules: [{ harness: 'claude', scope: 'global', path: '/tmp/fake/CLAUDE.md', fileName: 'CLAUDE.md' }], skills: [], mcp: [], hooks: [], lsps: [] },
  });
  controllerFor(state).openActionMenu();
  const { primary, more } = assertStandardMenu(state, 'ecosystem');
  assert.equal(primary[0], 'Preview CLAUDE.md');
  assert.equal(primary.at(-1), 'More options');
  for (const l of ['Open CLAUDE.md', 'Open containing folder', 'Copy path', 'Backups & Restore', 'Report issue / Send diagnostics']) {
    assert.ok(more.includes(l), `More has ${l}: ${more}`);
  }
});

test('#751: Installed utility menu keeps Uninstall destructive in More/Item', () => {
  const util = { id: 'util-bat', name: 'bat', installed: true, inPath: true, version: '0.24.0', source: 'PATH', activePath: '/usr/local/bin/bat', activeDir: '/usr/local/bin' };
  const state = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [util],
  });
  controllerFor(state).openActionMenu();
  const { more, all } = assertStandardMenu(state, 'installed-utility');
  const uninstall = all.find((a) => a.id === 'uninstall');
  assert.equal(uninstall.destructive, true);
  assert.equal(uninstall.tier, 'more');
  assert.deepEqual(uninstall.shortcuts, ['X']);
  // No item fix: safe utilities and tab actions fill the primary rows; Uninstall is never promoted.
  assert.deepEqual(state.actionMenu.actions.filter((a) => a.tier === 'primary').map((a) => a.label), ['Copy path', 'Refresh bat', 'Backups & Restore']);
  assert.deepEqual(more, ['Uninstall', 'Report issue / Send diagnostics']);
});

test('#751: Installed harness and Discover menus follow the same contract', () => {
  const harness = {
    id: 'claude',
    name: 'Claude Code',
    installed: true,
    inPath: true,
    installedVersion: '2.0.0',
    source: 'npm',
    activePath: '/usr/local/bin/claude',
    updateAction: { cmd: 'npm', args: ['i', '-g', 'x'], label: 'npm i -g x' },
    doctorAction: { cmd: 'claude', args: ['doctor'], label: 'claude doctor' },
  };
  const state = createInitialTuiState({ tab: 0, harnesses: [harness] });
  controllerFor(state).openActionMenu();
  const h = assertStandardMenu(state, 'installed-harness');
  assert.deepEqual(h.primary, ['Update harness', 'Run native doctor', 'Preview release notes / changelog', 'More options']);
  for (const l of ['Browse recent sessions', 'Copy binary path', 'Backups & Restore']) assert.ok(h.more.includes(l), l);

  const dstate = createInitialTuiState({
    tab: 1,
    harnesses: [],
    discoverCatalog: [
      {
        id: 'cli-x',
        name: 'X CLI',
        vendor: 'Acme',
        category: 'CLI Agent',
        discoverKind: 'cli',
        homepage: 'https://example.invalid/x',
        defaultInstall: { cmd: 'npm', args: ['i', '-g', 'x'], label: 'npm i -g x' },
      },
    ],
  });
  controllerFor(dstate, { confirmInstallDiscoverItem: () => {} }).openActionMenu();
  const d = assertStandardMenu(dstate, 'discover');
  assert.equal(d.primary[0], 'Install harness');
  assert.ok(d.more.includes('Copy install command'));
  assert.ok(d.more.includes('Open homepage in browser'));
});

test('#751: WSL rows (distro + harness) follow the same contract', () => {
  const wslInfo = { available: true, distros: [{ name: 'Ubuntu', state: 'Running', version: '2', isDefault: true }] };
  const wslScans = {
    Ubuntu: {
      scanned: true,
      harnesses: [{ id: 'codex', name: 'Codex', installedVersion: '1.0.0', activePath: '/usr/bin/codex', updateLabel: 'npm i -g codex' }],
      lsps: [],
    },
  };
  const filters = { installed: 'wsl', discover: 'all', doctor: 'all', ecosystem: 'all' };
  const state = createInitialTuiState({ tab: 0, harnesses: [], wslInfo, wslScans, tabFilter: filters });
  controllerFor(state, {}, 0).openActionMenu();
  const distro = assertStandardMenu(state, 'wsl-distro');
  assert.equal(distro.primary[0], 'Rescan distro');
  const shutdown = distro.all.find((a) => a.label === 'Shut down entire WSL2 VM');
  assert.equal(shutdown.scope, 'tab');
  assert.equal(shutdown.destructive, true);
  assert.equal(shutdown.tier, 'more');
  const terminate = distro.all.find((a) => a.label === 'Terminate Ubuntu');
  assert.equal(terminate.tier, 'primary');
  assert.deepEqual(terminate.shortcuts, ['S']);

  const hstate = createInitialTuiState({ tab: 0, harnesses: [], wslInfo, wslScans, tabFilter: filters });
  controllerFor(hstate, {}, 1).openActionMenu();
  const wh = assertStandardMenu(hstate, 'wsl-harness');
  assert.deepEqual(wh.primary.slice(0, 2), ['Update harness in WSL', 'Rescan WSL distro']);
  assert.ok(wh.more.includes('Copy WSL binary path'));
});

test('#751: every assembled tab action keeps its run handler (direct hotkey twins unchanged)', () => {
  const state = createInitialTuiState({
    tab: 'doctor',
    harnesses: [],
    doctorDiagnostics: { items: [{ key: 'a', kind: 'auth-perms', severity: 'warn', title: 'auth.json is 0644', path: '/tmp/fake/auth.json' }] },
  });
  const calls = [];
  controllerFor(state, {
    confirmApplyDoctorItemFix: (it) => calls.push(['f', it.key]),
    askAgentForDoctorItem: (it) => calls.push(['a', it.key]),
    copyRedactedDoctorReport: () => calls.push(['c']),
  }).openActionMenu();
  assertStandardMenu(state, 'doctor-auth');
  for (const key of ['f', 'a', 'c']) {
    const entry = state.actionMenu.actions.find((a) => a.shortcuts.includes(key));
    assert.ok(entry, `menu row with [${key}]`);
    entry.run();
  }
  assert.deepEqual(calls, [['f', 'a'], ['a', 'a'], ['c']]);
});

// 6. Review follow-ups ------------------------------------------------------------------------------

test('#751: overflowed primaries keep rank order ahead of explicit More actions', () => {
  const menu = assembleActionMenu({
    actions: [
      act('Fix'),
      act('Alt (rank 2)', { rank: 2 }),
      act('Copy', { tier: 'more' }),
      act('Preview'),
      act('Ask'),
      act('Discover'),
    ],
  });
  assert.deepEqual(labels(getActionMenuEntries(menu)), ['Fix', 'Preview', 'Ask', 'More options']);
  openMoreOptions(menu);
  assert.deepEqual(labels(getActionMenuEntries(menu)), ['Discover', 'Alt (rank 2)', 'Copy']);
});

test('#751: a one-row window never hides the selected action behind its header', async () => {
  await withUi({ color: false, icons: 'unicode' }, () => {
    const menu = sampleMenu();
    openMoreOptions(menu);
    const entries = getActionMenuEntries(menu);
    const firstTab = entries.findIndex((a) => a.scope === 'tab');
    menu.selected = firstTab;
    const meta = {};
    // totalH 7 leaves room for one list row.
    const text = stripAnsi(buildActionMenuModal(menu, 80, 7, meta).join('\n'));
    assert.deepEqual(meta.items.map((it) => it.idx), [firstTab]);
    assert.ok(text.includes(entries[firstTab].label), text);
  });
});

test('#751: clicking a section header keeps the More options menu open', async () => {
  const log = [];
  const h = frameHarness(sampleMenu(log));
  openMoreOptions(h.state.actionMenu);
  h.render();
  const headers = h.runtime.lastHitMap.actionMenuHeaderRows;
  assert.equal(headers.length, 2);
  const lines = h.frame().split('\n');
  assert.match(stripAnsi(lines[headers[0].row - 1]), /Item/);
  assert.match(stripAnsi(lines[headers[1].row - 1]), /Tab/);
  await h.handleMouse({ btn: 0, col: headers[0].startCol + 3, row: headers[0].row, release: false });
  assert.ok(h.state.actionMenu, 'header click must not close the menu');
  assert.equal(h.state.actionMenu.view, 'more');
  assert.deepEqual(log, []);
});

import test, { describe, after } from 'node:test';
import { isolateProcessEnv } from '../helpers/sandbox.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const __envIso = isolateProcessEnv(after, { prefix: "hm-tui-declutter-", extraEnv: {"COLORTERM": "truecolor"}, deleteKeys: ["NO_COLOR", "HM_NO_COLOR", "HM_OFFLINE"] });

const { getIconMode, isColorEnabled, setColorEnabled, setIconMode, stripAnsi, visibleLength } = await import('../../src/ansi.js');
const { getActionMenuEntries } = await import('../../src/tui/action-menu-model.js');
const model = await import('../../src/tui/action-menu-model.js');
const { buildActionMenuModal } = await import('../../src/tui/modals.js');
const { buildActionMenuModal: directBuild } = await import('../../src/tui/action-menu-modal.js');
const { handleActionMenuModalKeypress } = await import('../../src/tui/keypress/list-modals.js');
const { createMouseHandler } = await import('../../src/tui/mouse.js');
const { createActionMenuController } = await import('../../src/tui/action-menu.js');
const { createInitialTuiState } = await import('../../src/tui/state.js');
const { renderFrame, buildHelpOverlay } = await import('../../src/tui/render.js');
const { createInitialTuiState: createInitialTuiState__2, renderFrame: renderFrame__2, runTui } = await import('../../src/tui.js');
const {
  buildFooter,
  getFooterPrimaryVerb,
  compactFooterLabel,
  FOOTER_ITEM_BUDGET,
  buildInspectorPanel,
  renderFooterNotice,
} = await import('../../src/tui/render-panels.js');
const { isQuietTopChrome, TOP_CHIP_DROP_ORDER } = await import('../../src/tui/render-chips.js');
const { buildCommandPaletteItems } = await import('../../src/tui/palette.js');
const { buildShortcutPaletteItems, resolvePaletteTabId } = await import('../../src/tui/palette-shortcuts.js');
const { DEFAULT_CONFIG, resolveEffectiveUi } = await import('../../src/config.js');
const { handleInstalledTabKeypress } = await import('../../src/tui/keypress/installed-tab.js');
const {
  FORCE_UPDATE_LABEL,
  canOfferPrimaryUpdate,
  formatAlreadyUpToDateNotice,
  isItemAlreadyUpToDate,
} = await import('../../src/tui/update-gating.js');
const { runArtifactCleanupModal } = await import('../../src/tui/artifact-cleanup-modal.js');
const { handleRunModalKeypress } = await import('../../src/tui/keypress/run-modal.js');
const { handleLifecycleKeypress } = await import('../../src/tui/keypress/global.js');
const { parseFullChangelog, buildOverviewDigest, CHANGELOG_URL } = await import('../../src/tui/changelog.js');
const {
  parseChangelogForVersion,
  loadBundledWhatsNew,
  createWelcomeModalState,
  buildWelcomeModal,
  handleWelcomeModalKey,
} = await import('../../src/tui/welcome.js');
const { createSettingsActions } = await import('../../src/tui/actions/settings.js');
const journal = await import('../../src/error-journal.js');
const { resolveBugReportActiveContext } = await import('../../src/tui/error-inbox.js');

describe('tui-action-menu-declutter-751', () => {
// #751: compact Enter action menus (<= 3 primary actions + `More options ▸`) across every tab.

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
});

describe('tui-declutter-main-754', () => {
const createInitialTuiState = createInitialTuiState__2;
const renderFrame = renderFrame__2;

const MODES = [
  { label: 'color', color: true, icon: 'unicode' },
  { label: 'NO_COLOR', color: false, icon: 'unicode' },
  { label: 'ascii', color: false, icon: 'ascii' },
];
const SIZES = [
  [60, 20],
  [80, 24],
  [120, 36],
];

function withMode(mode, fn) {
  const prevIcon = getIconMode();
  const prevColor = isColorEnabled();
  try {
    setIconMode(mode.icon);
    setColorEnabled(mode.color);
    fn();
  } finally {
    setIconMode(prevIcon);
    setColorEnabled(prevColor);
  }
}

function forEachMode(fn) {
  for (const mode of MODES) withMode(mode, () => fn(mode));
}

function makeHarness(id, name, overrides = {}) {
  return {
    id,
    name,
    vendor: 'TestVendor',
    category: 'CLI Agent',
    installed: true,
    inPath: true,
    installedVersion: '1.0.0',
    latestVersion: '1.0.0',
    updateStatus: 'up-to-date',
    health: 'ok',
    source: 'npm',
    activePath: `/usr/local/bin/${id}`,
    duplicates: [],
    updateAction: { cmd: 'npm', args: ['install', '-g', `${id}@latest`], label: `npm i -g ${id}@latest` },
    ...overrides,
  };
}

function makeState({ viewMode = 'simple', ui = {}, ...overrides } = {}) {
  const config = { ...DEFAULT_CONFIG, viewMode, reducedMotion: true, ui: { ...DEFAULT_CONFIG.ui, ...ui } };
  return createInitialTuiState({
    config,
    sessionUiOverrides: {},
    effectiveUi: resolveEffectiveUi(config, {}),
    appVersion: '2.5.0',
    harnesses: [makeHarness('claude', 'Claude Code'), makeHarness('codex', 'Codex CLI')],
    doctorDiagnostics: { items: [], summary: { errors: 0, warnings: 0, info: 0, total: 0 } },
    ...overrides,
  });
}

const OUTDATED = [
  makeHarness('claude', 'Claude Code', { latestVersion: '2.0.0', updateStatus: 'outdated' }),
  makeHarness('codex', 'Codex CLI'),
];

/** NO_COLOR keycaps render as `[k]`; each footer item has exactly one keycap. */
function countFooterItems(state, width) {
  let n = 0;
  withMode({ color: false, icon: getIconMode() }, () => {
    n = (stripAnsi(buildFooter(state, width)).match(/\[[^\]]+\] /g) || []).length;
  });
  return n;
}

const footerCases = () => ({
  'installed idle': makeState(),
  'installed outdated': makeState({ harnesses: OUTDATED }),
  'installed needs-repair': makeState({ harnesses: [makeHarness('claude', 'Claude Code', { health: 'needs-repair' })] }),
  'installed batch': makeState({ harnesses: OUTDATED, batchSelected: new Set(['cli:claude']) }),
  'installed WSL filter': makeState({ tabFilter: { installed: 'wsl', discover: 'all', doctor: 'all', ecosystem: 'all' } }),
  'installed unfiled errors': makeState({ harnesses: OUTDATED, errorInboxUnfiled: 2 }),
  'discover': makeState({ tab: 1 }),
  'doctor (full)': makeState({ viewMode: 'full', tab: 2 }),
  'ecosystem (full)': makeState({ viewMode: 'full', tab: 3 }),
});

test('#754: main footer keeps a strict <= 5-item budget on every tab, size, and render mode', () => {
  assert.equal(FOOTER_ITEM_BUDGET, 5);
  forEachMode((mode) => {
    for (const [name, state] of Object.entries(footerCases())) {
      for (const [w] of SIZES) {
        const plain = stripAnsi(buildFooter(state, w));
        const where = `${mode.label} ${name} @${w}`;
        assert.ok(visibleLength(plain) <= w, `${where}: footer overflows: ${plain}`);
        assert.ok(countFooterItems(state, w) <= FOOTER_ITEM_BUDGET, `${where}: more than 5 items: ${plain}`);
        // Duplicated / pinned chrome is gone from the footer.
        for (const gone of ['prefs', 'simple', 'tabs', 'details', 'refresh', 'theme']) {
          assert.ok(!plain.includes(gone), `${where}: footer must not show "${gone}": ${plain}`);
        }
        assert.ok(/Enter\]?\s+(actions|menu)/.test(plain), `${where}: Enter actions leads the footer: ${plain}`);
      }
      // At 110 cols every standard item fits with full labels and room for context.
      const wide = stripAnsi(buildFooter(state, 110));
      assert.ok(wide.includes('commands') && wide.includes('quit'), `${mode.label} ${name}: ${wide}`);
      // At 60 cols commands can yield to context. Quit stays visible.
      const narrow = stripAnsi(buildFooter(state, 60));
      assert.ok(narrow.includes('quit') && /(?:cmds|commands|[·|])/.test(narrow), `${mode.label} ${name} @60: ${narrow}`);
    }
  });
});

test('#754: footer shows exactly one context-sensitive primary verb', () => {
  const verb = (state) => {
    const tabId = ['installed', 'discover', 'doctor', 'ecosystem'][state.tab] || 'installed';
    return getFooterPrimaryVerb(state, tabId, state.batchSelected?.size || 0);
  };
  assert.equal(verb(makeState()), null, 'up-to-date harness omits misleading u update (#931)');
  assert.deepEqual(
    verb(makeState({ harnesses: [makeHarness('claude', 'Claude Code', { latestVersion: null, updateStatus: 'unknown' })] })),
    ['u', 'update']
  );
  assert.deepEqual(verb(makeState({ harnesses: OUTDATED })), ['U', 'update all (1)']);
  assert.deepEqual(
    verb(makeState({ harnesses: [makeHarness('claude', 'Claude Code', { health: 'needs-repair' }), ...OUTDATED.slice(0, 1)] })),
    ['u', 'repair']
  );
  assert.deepEqual(verb(makeState({ harnesses: OUTDATED, batchSelected: new Set(['cli:claude']) })), [
    'u',
    'update selected (1)',
  ]);
  assert.deepEqual(verb(makeState({ tab: 1 })), ['i', 'install']);
  assert.deepEqual(verb(makeState({ harnesses: [] })), null, 'empty Installed list has no verb');
  const wsl = makeState({ tabFilter: { installed: 'wsl', discover: 'all', doctor: 'all', ecosystem: 'all' } });
  assert.deepEqual(getFooterPrimaryVerb(wsl, 'installed', 0), ['w', 'scan']);
  assert.equal(getFooterPrimaryVerb(makeState({ viewMode: 'full' }), 'doctor', 0), null, 'no finding, no verb');

  const batchFooter = stripAnsi(buildFooter(makeState({ harnesses: OUTDATED, batchSelected: new Set(['cli:claude']) }), 120));
  assert.ok(batchFooter.includes('Esc') && batchFooter.includes('clear'), `batch mode keeps Esc clear: ${batchFooter}`);
  assert.ok(!batchFooter.includes('update all'), batchFooter);

  const errFooter = stripAnsi(buildFooter(makeState({ harnesses: OUTDATED, errorInboxUnfiled: 1 }), 120));
  assert.ok(errFooter.includes('1 new error'), `unfiled error badge stays (#675): ${errFooter}`);
  assert.ok(!errFooter.includes('filter'), `the error badge takes the / filter slot: ${errFooter}`);
});

test('#754: compact footer labels shorten only known labels', () => {
  assert.equal(compactFooterLabel('actions'), 'menu');
  assert.equal(compactFooterLabel('commands'), 'cmds');
  assert.equal(compactFooterLabel('update all (3/5)'), 'all (3/5)');
  assert.equal(compactFooterLabel('install selected (2)'), 'sel (2)');
  assert.equal(compactFooterLabel('12 new errors'), '12 err');
  assert.equal(compactFooterLabel('quit'), 'quit');
  assert.equal(compactFooterLabel('filter'), 'filter');
});

test('#754: Row 1 is quiet in default Simple View: alerts only, plus one subtle healthy mark', () => {
  forEachMode((mode) => {
    for (const [w, h] of SIZES) {
      const where = `${mode.label} ${w}x${h}`;
      const hit = {};
      const row1 = stripAnsi(renderFrame(makeState({ wslInfo: { available: true, distros: [] } }), w, h, hit).split('\n')[0]);
      assert.ok(visibleLength(row1) <= w, `${where}: ${row1}`);
      for (const passive of ['up to date', 'WSL', ' CLI', ' app']) {
        assert.ok(!row1.includes(passive), `${where}: quiet Row 1 must hide "${passive}": ${row1}`);
      }
      assert.ok(row1.includes('healthy'), `${where}: one healthy mark: ${row1}`);
      assert.ok(row1.includes(mode.icon === 'ascii' ? '+ healthy' : '✓ healthy'), `${where}: ${row1}`);
      assert.deepEqual(hit.topChips.map((c) => c.id), ['healthy'], `${where}: only the healthy hitbox`);

      const outHit = {};
      const outRow = stripAnsi(renderFrame(makeState({ harnesses: OUTDATED }), w, h, outHit).split('\n')[0]);
      assert.ok(outRow.includes('1 update') && !outRow.includes('healthy'), `${where}: ${outRow}`);
      assert.deepEqual(outHit.topChips.map((c) => c.id), ['updates']);
    }
  });
});

test('#754: actionable doctor and REMOTE chips stay; healthy hides while loading or on a failed scan', () => {
  const doctorState = makeState({
    doctorDiagnostics: {
      items: [{ id: 'd1', severity: 'error', title: 'Broken config', kind: 'config' }],
      summary: { errors: 1, warnings: 0, info: 0, total: 1 },
    },
  });
  const docHit = {};
  const docRow = stripAnsi(renderFrame(doctorState, 120, 36, docHit).split('\n')[0]);
  assert.ok(docRow.includes('1 to fix') && !docRow.includes('healthy'), `doctor alert replaces healthy: ${docRow}`);
  assert.deepEqual(docHit.topChips.map((c) => c.id), ['doctor']);

  const remoteHit = {};
  const remote = makeState({ remoteControl: { enabled: true, isLan: true, readonly: true } });
  const remoteRow = stripAnsi(renderFrame(remote, 80, 24, remoteHit).split('\n')[0]);
  assert.ok(remoteRow.includes('REMOTE LAN RO') && remoteRow.includes('healthy'), remoteRow);
  assert.deepEqual(remoteHit.topChips.map((c) => c.id), ['healthy', 'remote']);

  for (const flag of [{ loading: true }, { inventoryStale: true }]) {
    const row = stripAnsi(renderFrame(makeState(flag), 120, 36, {}).split('\n')[0]);
    assert.ok(!row.includes('healthy'), `${JSON.stringify(flag)}: no healthy claim: ${row}`);
  }
});

test('#754: Full View and Preferences chip opt-ins keep full telemetry', () => {
  assert.equal(isQuietTopChrome({ viewMode: 'simple' }), true);
  assert.equal(isQuietTopChrome({ viewMode: 'full' }), false);
  for (const opt of ['showDoctorChip', 'showWslChip', 'showRamChip']) {
    assert.equal(isQuietTopChrome({ viewMode: 'simple', [opt]: true }), false, opt);
  }
  forEachMode((mode) => {
    const full = stripAnsi(renderFrame(makeState({ viewMode: 'full' }), 120, 36, {}).split('\n')[0]);
    assert.ok(full.includes('2 CLI') && full.includes('up to date'), `${mode.label} full: ${full}`);
    assert.ok(!full.includes('healthy'), `${mode.label} full: ${full}`);
    const optIn = stripAnsi(renderFrame(makeState({ ui: { showDoctorChip: true } }), 120, 36, {}).split('\n')[0]);
    assert.ok(optIn.includes('2 CLI') && optIn.includes('up to date'), `${mode.label} opt-in: ${optIn}`);
  });
  assert.equal(TOP_CHIP_DROP_ORDER.includes('remote'), false, 'REMOTE is never dropped (#511)');
});

test('#754: Row 2 drops the t theme hint; P prefs stays; the theme pill is a Row 1 Full View chip', () => {
  forEachMode((mode) => {
    for (const viewMode of ['simple', 'full']) {
      for (const [w, h] of SIZES) {
        const where = `${mode.label} ${viewMode} ${w}x${h}`;
        const hit = {};
        const lines = renderFrame(makeState({ viewMode }), w, h, hit).split('\n');
        const row2 = stripAnsi(lines[1]);
        assert.ok(!/(\[t\]|\bt\b)\s+\w/.test(row2), `${where}: no t theme hint in Row 2: ${row2}`);
        assert.equal(Object.hasOwn(hit, 'themeBtn'), false, `${where}: no Row 2 theme hitbox`);
        assert.equal(/(\[P\]|\bP\b)\s+prefs/.test(row2), w >= 78, `${where}: P prefs gated at 78: ${row2}`);
        assert.ok(row2.includes('help'), `${where}: ? help stays: ${row2}`);
        const footer = stripAnsi(lines[h - 1]);
        assert.ok(!footer.includes('prefs'), `${where}: no P prefs in footer: ${footer}`);
        const themeChip = hit.topChips.find((c) => c.id === 'theme');
        assert.equal(Boolean(themeChip), viewMode === 'full' && w >= 104, `${where}: theme pill gating`);
        for (const chip of hit.topChips) {
          assert.equal(chip.row, 1);
          assert.ok(chip.startCol >= 1 && chip.endCol <= w && chip.startCol <= chip.endCol, `${where}: ${JSON.stringify(chip)}`);
        }
      }
    }
  });
});

test('#754: help lists every direct hotkey the footer no longer shows', () => {
  withMode(MODES[1], () => {
    const help = stripAnsi(buildHelpOverlay(120, makeState(), 80).join('\n'));
    for (const key of ['r', 'B', 'c', 'g', 's', 'V', 'X', 'P', 't', 'Space', '/', ':', 'Enter', 'q', 'u', 'U', 'i', 'f']) {
      assert.ok(help.includes(`[${key}]`), `Help must document [${key}]`);
    }
  });
});

test('#754: Command Palette lists the hotkeys with their key, per active tab', () => {
  const hintsFor = (state) => new Set(buildCommandPaletteItems(state, {}).map((i) => i.hint));
  const common = ['/', 'g', 's', 'Doctor B', 'Doctor c', 'V', 'P', 't', 'Space', 'r', '?'];
  const installed = hintsFor(makeState());
  for (const k of [...common, 'u', 'U', 'X']) assert.ok(installed.has(k), `Installed palette hint ${k}`);
  assert.ok(!installed.has('i') && !installed.has('f'));
  const discover = hintsFor(makeState({ tab: 1 }));
  for (const k of [...common, 'i', 'X']) assert.ok(discover.has(k), `Discover palette hint ${k}`);
  assert.ok(
    buildCommandPaletteItems(makeState({ tab: 1 }), {}).some((i) => i.id === 'key:discover:c'),
    'Discover palette lists c (sub-category)'
  );
  const doctor = hintsFor(makeState({ viewMode: 'full', tab: 2 }));
  assert.ok(doctor.has('f') && doctor.has('B') && doctor.has('c') && !doctor.has('u'));

  const ids = buildCommandPaletteItems(makeState(), {}).map((i) => i.id);
  assert.equal(new Set(ids).size, ids.length, 'palette ids stay unique');

  const pressed = [];
  const items = buildShortcutPaletteItems(makeState(), { pressKey: (k) => pressed.push(k) }, ['installed', 'discover']);
  for (const item of items.filter((i) => i.id.startsWith('key:'))) item.run();
  assert.deepEqual(pressed, ['/', 'g', 's', 'u', 'U', 'X']);
  // Missing action handlers never throw.
  for (const item of items) assert.doesNotThrow(() => item.run());
});

test('#754: palette tab resolution matches the visible tab strip, including a revealed tab', () => {
  assert.equal(resolvePaletteTabId({ tab: 0 }, ['installed', 'discover']), 'installed');
  assert.equal(resolvePaletteTabId({ tab: 1 }, ['installed', 'discover']), 'discover');
  assert.equal(resolvePaletteTabId({ tab: 2, tempRevealedTab: 'doctor' }, ['installed', 'discover']), 'doctor');
  assert.equal(resolvePaletteTabId({ tab: 9 }, ['installed', 'discover']), 'discover', 'clamps high');
  assert.equal(resolvePaletteTabId({ tab: -3 }, ['installed']), 'installed', 'clamps low');
  assert.equal(resolvePaletteTabId({ tab: 'ecosystem' }, []), 'ecosystem');
  assert.equal(resolvePaletteTabId({}, undefined), 'installed');
});
});

describe('tui-hide-update-when-current-931', () => {
function makeCliHarness(overrides = {}) {
  return {
    id: 'herdr',
    name: 'Herdr TUI',
    vendor: 'Herdr',
    category: 'Agent TUI',
    itemKind: 'tui',
    installed: true,
    inPath: true,
    installedVersion: '0.9.5',
    latestVersion: '0.9.5',
    updateStatus: 'up-to-date',
    health: 'ok',
    source: 'cargo',
    activePath: '/usr/local/bin/herdr',
    duplicates: [],
    updateAction: { cmd: 'herdr', args: ['update'], label: 'herdr update' },
    repairAction: { cmd: 'herdr', args: ['update', '--force'], label: 'herdr update --force' },
    ...overrides,
  };
}

function makeUtility(overrides = {}) {
  return {
    id: 'util-rg',
    name: 'ripgrep',
    itemKind: 'utility',
    kind: 'utility',
    installed: true,
    inPath: true,
    version: '14.1.0',
    installedVersion: '14.1.0',
    latestVersion: '14.1.0',
    updateStatus: 'up-to-date',
    health: 'ok',
    source: 'brew',
    activePath: '/opt/homebrew/bin/rg',
    homepage: 'https://github.com/BurntSushi/ripgrep',
    updateAction: { cmd: 'brew', args: ['upgrade', 'ripgrep'], label: 'brew upgrade ripgrep' },
    repairAction: { cmd: 'brew', args: ['reinstall', 'ripgrep'], label: 'brew reinstall ripgrep' },
    ...overrides,
  };
}

function makeWslState({ harnessOverrides = {}, hostHarnesses = [] } = {}) {
  const distro = { name: 'Ubuntu', version: 2, state: 'Running', isDefault: true };
  const harness = {
    id: 'herdr',
    name: 'Herdr TUI',
    installedVersion: '0.9.5',
    activePath: '/home/dev/.cargo/bin/herdr',
    updateLabel: 'herdr update',
    updateNote: null,
    ...harnessOverrides,
  };
  const state = createInitialTuiState({
    tab: 0,
    harnesses: hostHarnesses,
    tabFilter: { installed: 'wsl', discover: 'all', doctor: 'all', ecosystem: 'all' },
    wslInfo: { available: true, distros: [distro] },
    wslScans: { Ubuntu: { scanned: true, harnesses: [harness], lsps: [], cached: false } },
  });
  // Row 0 = distro header, row 1 = wsl-harness.
  state.selected[0] = 1;
  return { state, wslItem: { kind: 'wsl-harness', distro, harness } };
}

function makeMenuController(state, { selectionIdx = 0, calls = null } = {}) {
  const log = calls || { updateHost: 0, updateWsl: 0, repairHost: 0, modal: [], notices: [] };
  const ctrl = createActionMenuController({
    state,
    services: {
      loadConfig: () => state.config,
      openExternalTarget: () => {},
      updateHostHarness: async (item) => {
        log.updateHost += 1;
        return { ok: true, item };
      },
      installDiscoverHarness: async () => ({ ok: true }),
      updateWslHarness: async (h) => {
        log.updateWsl += 1;
        return { ok: true, harness: h };
      },
      repairHostHarness: async (item) => {
        log.repairHost += 1;
        return { ok: true, item };
      },
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
    },
    core: {
      setNotice: (lvl, msg) => log.notices.push([lvl, msg]),
      copyTextToClipboard: () => {},
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => selectionIdx,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async (title, fn, opts) => {
        log.modal.push({ title, opts });
        return fn(() => {}, new AbortController().signal);
      },
    },
    actions: {
      openBackupsModal: () => {},
      openBugReportModal: () => {},
    },
  });
  return { ctrl, log };
}

function makeKeypressContext(state, activeItem) {
  const calls = { updateHost: 0, updateWsl: 0, repairHost: 0, modal: [], notices: [], renders: 0 };
  const ctx = {
    state,
    services: {
      updateHostHarness: async (item) => {
        calls.updateHost += 1;
        return { ok: true, item };
      },
      updateWslHarness: async (h) => {
        calls.updateWsl += 1;
        return { ok: true, harness: h };
      },
      repairHostHarness: async (item) => {
        calls.repairHost += 1;
        return { ok: true, item };
      },
      openExternalTarget: () => {},
      runNativeDoctor: async () => ({ ok: true }),
      launchDesktopApp: () => ({ ok: true }),
    },
    core: {
      setNotice: (lvl, msg) => calls.notices.push([lvl, msg]),
      getActiveItem: () => activeItem,
      render: () => {
        calls.renders += 1;
      },
      runInModal: async (title, fn, opts) => {
        calls.modal.push({ title, opts });
        return fn(() => {}, new AbortController().signal);
      },
    },
    actions: {
      confirmBatchUpdateInstalled: () => {},
    },
  };
  return { ctx, calls };
}

function splitMenuViews(menu) {
  const primary = getActionMenuEntries({ ...menu, view: 'primary' }).map((e) => e.label);
  const more = getActionMenuEntries({ ...menu, view: 'more' }).map((e) => e.label);
  return { primary, more };
}

test('#931: update-gating helpers classify ok/ahead vs outdated vs needs-repair vs unknown accurately', () => {
  const currentCli = makeCliHarness();
  assert.equal(isItemAlreadyUpToDate(currentCli), true);
  assert.equal(canOfferPrimaryUpdate(currentCli), false);
  assert.equal(formatAlreadyUpToDateNotice(currentCli), 'Herdr TUI is already up to date (0.9.5)');

  // Equal versions even without explicit updateStatus, or updateStatus: 'ok', or ahead.
  assert.equal(
    isItemAlreadyUpToDate(makeCliHarness({ updateStatus: 'ok', latestVersion: null })),
    true
  );
  assert.equal(
    isItemAlreadyUpToDate(makeCliHarness({ updateStatus: undefined, installedVersion: '1.2.0', latestVersion: '1.2.0' })),
    true
  );
  // Generic health `status: 'ok'` without a checked latestVersion must NOT suppress updates.
  assert.equal(
    isItemAlreadyUpToDate({ id: 'app-x', itemKind: 'app', status: 'ok', version: '1.0.0', latestVersion: null }),
    false
  );
  assert.equal(
    isItemAlreadyUpToDate(makeCliHarness({ updateStatus: 'ahead', installedVersion: '1.3.0', latestVersion: '1.2.0' })),
    true
  );

  // Outdated, unknown, and needs-repair (even when versions match) are NOT treated as already up to date.
  const outdated = makeCliHarness({ installedVersion: '0.9.4', latestVersion: '0.9.5', updateStatus: 'outdated' });
  assert.equal(isItemAlreadyUpToDate(outdated), false);
  assert.equal(canOfferPrimaryUpdate(outdated), true);

  const unknown = makeCliHarness({ latestVersion: null, updateStatus: 'unknown' });
  assert.equal(isItemAlreadyUpToDate(unknown), false);
  assert.equal(canOfferPrimaryUpdate(unknown), true);

  const repair = makeCliHarness({ health: 'needs-repair', updateStatus: 'up-to-date' });
  assert.equal(isItemAlreadyUpToDate(repair), false);
  assert.equal(canOfferPrimaryUpdate(repair), false);

  // Missing version omits empty parens in notice.
  assert.equal(
    formatAlreadyUpToDateNotice({ name: 'Custom CLI', installedVersion: null, version: null }),
    'Custom CLI is already up to date'
  );
});

test('#931: Installed CLI/TUI — ok hides u update everywhere, outdated & unknown keep it, needs-repair shows repair', async () => {
  // 1. Up-to-date (ok) CLI/TUI item (cross-platform Windows path included).
  const okItem = makeCliHarness({ activePath: 'C:\\Users\\dev\\.cargo\\bin\\herdr.exe' });
  const okState = createInitialTuiState({ tab: 0, harnesses: [okItem] });
  const okInsp = stripAnsi(buildInspectorPanel(okState, 72, 24, { itemOverride: okItem }).join('\n'));
  assert.doesNotMatch(okInsp, /\bu\]?\s+update\b/, `Up-to-date Inspector must not show u update:\n${okInsp}`);
  assert.equal(getFooterPrimaryVerb(okState, 'installed', 0), null);
  const okFooter = stripAnsi(buildFooter(okState, 120));
  assert.doesNotMatch(okFooter, /\bu\]?\s+update\b/, `Up-to-date footer must not show u update: ${okFooter}`);

  const { ctrl: okMenuCtrl, log: okMenuLog } = makeMenuController(okState);
  okMenuCtrl.openActionMenu();
  const okViews = splitMenuViews(okState.actionMenu);
  assert.ok(!okViews.primary.includes('Update harness'), `Primary menu must omit Update harness: ${okViews.primary}`);
  assert.ok(!okViews.primary.includes(FORCE_UPDATE_LABEL), `Primary menu must not promote Force update: ${okViews.primary}`);
  assert.ok(okViews.more.includes(FORCE_UPDATE_LABEL), `More options must offer Force update: ${okViews.more}`);
  // Explicitly triggering Force update from More options runs the update command.
  const forceEntry = okState.actionMenu.actions.find((a) => a.label === FORCE_UPDATE_LABEL);
  await forceEntry.run();
  assert.equal(okMenuLog.updateHost, 1);

  const okKp = makeKeypressContext(okState, okItem);
  await handleInstalledTabKeypress(okKp.ctx, 'u', {});
  assert.equal(okKp.calls.modal.length, 0, 'u on up-to-date CLI must not open update modal');
  assert.equal(okKp.calls.updateHost, 0, 'u on up-to-date CLI must not invoke updateHostHarness');
  assert.deepEqual(okKp.calls.notices, [['info', 'Herdr TUI is already up to date (0.9.5)']]);
  assert.equal(okState.statusMessage, 'Herdr TUI is already up to date (0.9.5)');

  // 2. Outdated CLI/TUI item keeps u update everywhere.
  const outItem = makeCliHarness({ installedVersion: '0.9.4', latestVersion: '0.9.5', updateStatus: 'outdated' });
  const outState = createInitialTuiState({ tab: 0, harnesses: [outItem] });
  const outInsp = stripAnsi(buildInspectorPanel(outState, 72, 24, { itemOverride: outItem }).join('\n'));
  assert.match(outInsp, /\bu\]?\s+update\b/);
  assert.deepEqual(getFooterPrimaryVerb(outState, 'installed', 0), ['U', 'update all (1)']);

  const { ctrl: outMenuCtrl } = makeMenuController(outState);
  outMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(outState.actionMenu).primary[0], 'Update harness');

  const outKp = makeKeypressContext(outState, outItem);
  await handleInstalledTabKeypress(outKp.ctx, 'u', {});
  assert.equal(outKp.calls.updateHost, 1);
  assert.equal(outKp.calls.modal.length, 1);

  // 3. Unknown latest version (?) keeps u update enabled.
  const unkItem = makeCliHarness({ latestVersion: null, updateStatus: 'unknown' });
  const unkState = createInitialTuiState({ tab: 0, harnesses: [unkItem] });
  const unkInsp = stripAnsi(buildInspectorPanel(unkState, 72, 24, { itemOverride: unkItem }).join('\n'));
  assert.match(unkInsp, /\bu\]?\s+update\b/);
  assert.deepEqual(getFooterPrimaryVerb(unkState, 'installed', 0), ['u', 'update']);
  const { ctrl: unkMenuCtrl } = makeMenuController(unkState);
  unkMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(unkState.actionMenu).primary[0], 'Update harness');
  const unkKp = makeKeypressContext(unkState, unkItem);
  await handleInstalledTabKeypress(unkKp.ctx, 'u', {});
  assert.equal(unkKp.calls.updateHost, 1);

  // 4. needs-repair shows u repair and runs repairHostHarness even when versions match.
  const repItem = makeCliHarness({ health: 'needs-repair', updateStatus: 'needs-repair' });
  const repState = createInitialTuiState({ tab: 0, harnesses: [repItem] });
  const repInsp = stripAnsi(buildInspectorPanel(repState, 72, 24, { itemOverride: repItem }).join('\n'));
  assert.match(repInsp, /\bu\]?\s+repair\b/);
  assert.doesNotMatch(repInsp, /\bu\]?\s+update\b/);
  assert.deepEqual(getFooterPrimaryVerb(repState, 'installed', 0), ['u', 'repair']);

  const { ctrl: repMenuCtrl } = makeMenuController(repState);
  repMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(repState.actionMenu).primary[0], 'Repair & verify');

  const repKp = makeKeypressContext(repState, repItem);
  await handleInstalledTabKeypress(repKp.ctx, 'u', {});
  assert.equal(repKp.calls.repairHost, 1);
  assert.equal(repKp.calls.updateHost, 0);
});

test('#931: WSL harness — up to date (Herdr TUI 0.9.5 -> 0.9.5) hides u update, outdated & unknown keep it, needs-repair shows repair', async () => {
  // 1. Up-to-date WSL harness (repro from issue #931: Herdr TUI 0.9.5 -> 0.9.5).
  const okWsl = makeWslState({
    hostHarnesses: [makeCliHarness({ id: 'herdr', latestVersion: '0.9.5' })],
  });
  const okInsp = stripAnsi(buildInspectorPanel(okWsl.state, 72, 24, { itemOverride: okWsl.wslItem }).join('\n'));
  assert.doesNotMatch(okInsp, /update in WSL|\bu\]?\s+update\b/, `Up-to-date WSL Inspector must hide u update:\n${okInsp}`);
  assert.deepEqual(getFooterPrimaryVerb(okWsl.state, 'installed', 0), ['w', 'scan']);
  const okFooter = stripAnsi(buildFooter(okWsl.state, 120));
  assert.doesNotMatch(okFooter, /\bu\]?\s+update\b/);

  const { ctrl: okMenuCtrl, log: okMenuLog } = makeMenuController(okWsl.state, { selectionIdx: 1 });
  okMenuCtrl.openActionMenu();
  const okViews = splitMenuViews(okWsl.state.actionMenu);
  assert.ok(!okViews.primary.includes('Update harness in WSL'), `WSL primary must omit Update: ${okViews.primary}`);
  assert.ok(!okViews.primary.includes(FORCE_UPDATE_LABEL), `WSL primary must not promote Force update: ${okViews.primary}`);
  assert.ok(okViews.more.includes(FORCE_UPDATE_LABEL), `WSL More options must contain Force update: ${okViews.more}`);
  await okWsl.state.actionMenu.actions.find((a) => a.label === FORCE_UPDATE_LABEL).run();
  assert.equal(okMenuLog.updateWsl, 1);

  const okKp = makeKeypressContext(okWsl.state, okWsl.wslItem);
  await handleInstalledTabKeypress(okKp.ctx, 'u', {});
  assert.equal(okKp.calls.modal.length, 0);
  assert.equal(okKp.calls.updateWsl, 0);
  assert.deepEqual(okKp.calls.notices, [['info', 'Herdr TUI is already up to date (0.9.5)']]);

  // 2. Outdated WSL harness keeps u update in WSL.
  const outWsl = makeWslState({
    harnessOverrides: { installedVersion: '0.9.4' },
    hostHarnesses: [makeCliHarness({ id: 'herdr', latestVersion: '0.9.5' })],
  });
  const outInsp = stripAnsi(buildInspectorPanel(outWsl.state, 72, 24, { itemOverride: outWsl.wslItem }).join('\n'));
  assert.match(outInsp, /update in WSL/);
  assert.deepEqual(getFooterPrimaryVerb(outWsl.state, 'installed', 0), ['u', 'update']);
  const { ctrl: outMenuCtrl } = makeMenuController(outWsl.state, { selectionIdx: 1 });
  outMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(outWsl.state.actionMenu).primary[0], 'Update harness in WSL');
  const outKp = makeKeypressContext(outWsl.state, outWsl.wslItem);
  await handleInstalledTabKeypress(outKp.ctx, 'u', {});
  assert.equal(outKp.calls.updateWsl, 1);

  // 3. Unknown latest version in WSL keeps u update available.
  const unkWsl = makeWslState({ hostHarnesses: [] });
  const unkInsp = stripAnsi(buildInspectorPanel(unkWsl.state, 72, 24, { itemOverride: unkWsl.wslItem }).join('\n'));
  assert.match(unkInsp, /update in WSL/);
  assert.deepEqual(getFooterPrimaryVerb(unkWsl.state, 'installed', 0), ['u', 'update']);

  // 4. WSL needs-repair with updateLabel keeps update enabled; without updateLabel withholds u hint.
  const repWsl = makeWslState({
    harnessOverrides: { health: 'needs-repair' },
    hostHarnesses: [makeCliHarness({ id: 'herdr', latestVersion: '0.9.5' })],
  });
  const repInsp = stripAnsi(buildInspectorPanel(repWsl.state, 72, 24, { itemOverride: repWsl.wslItem }).join('\n'));
  assert.match(repInsp, /update in WSL/);
  assert.deepEqual(getFooterPrimaryVerb(repWsl.state, 'installed', 0), ['u', 'update']);
  const { ctrl: repMenuCtrl } = makeMenuController(repWsl.state, { selectionIdx: 1 });
  repMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(repWsl.state.actionMenu).primary[0], 'Update harness in WSL');

  const repManualWsl = makeWslState({
    harnessOverrides: { health: 'needs-repair', updateLabel: null, updateNote: 'Manual install' },
    hostHarnesses: [makeCliHarness({ id: 'herdr', latestVersion: '0.9.5' })],
  });
  const repManualInsp = stripAnsi(buildInspectorPanel(repManualWsl.state, 72, 24, { itemOverride: repManualWsl.wslItem }).join('\n'));
  assert.doesNotMatch(repManualInsp, /update in WSL|repair in WSL/);
  assert.deepEqual(getFooterPrimaryVerb(repManualWsl.state, 'installed', 0), ['w', 'scan']);
});

test('#931: Utility — ok hides u update and keeps Force update under More options, outdated/unknown keep update, needs-repair repairs', async () => {
  const utilFilter = { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' };

  // 1. Up-to-date utility.
  const okUtil = makeUtility();
  const okState = createInitialTuiState({ tab: 0, harnesses: [], utilities: [okUtil], tabFilter: utilFilter });
  const okInsp = stripAnsi(buildInspectorPanel(okState, 72, 24, { itemOverride: okUtil }).join('\n'));
  assert.doesNotMatch(okInsp, /\bu\]?\s+update\b/, `Up-to-date utility Inspector must hide u update:\n${okInsp}`);
  assert.equal(getFooterPrimaryVerb(okState, 'installed', 0), null);
  const okFooter = stripAnsi(buildFooter(okState, 120));
  assert.doesNotMatch(okFooter, /\bu\]?\s+update\b/);

  const { ctrl: okMenuCtrl, log: okMenuLog } = makeMenuController(okState);
  okMenuCtrl.openActionMenu();
  const okViews = splitMenuViews(okState.actionMenu);
  assert.ok(!okViews.primary.includes('Update utility'), `Utility primary must omit Update utility: ${okViews.primary}`);
  assert.ok(!okViews.primary.includes(FORCE_UPDATE_LABEL), `Utility primary must never promote Force update: ${okViews.primary}`);
  assert.ok(okViews.more.includes(FORCE_UPDATE_LABEL), `Utility More options must offer Force update: ${okViews.more}`);
  await okState.actionMenu.actions.find((a) => a.label === FORCE_UPDATE_LABEL).run();
  assert.equal(okMenuLog.updateHost, 1);

  const okKp = makeKeypressContext(okState, okUtil);
  await handleInstalledTabKeypress(okKp.ctx, 'u', {});
  assert.equal(okKp.calls.modal.length, 0);
  assert.equal(okKp.calls.updateHost, 0);
  assert.deepEqual(okKp.calls.notices, [['info', 'ripgrep is already up to date (14.1.0)']]);
  assert.equal(okState.statusMessage, 'ripgrep is already up to date (14.1.0)');

  // 2. Outdated utility keeps u update everywhere.
  const outUtil = makeUtility({ version: '14.0.0', installedVersion: '14.0.0', latestVersion: '14.1.0', updateStatus: 'outdated' });
  const outState = createInitialTuiState({ tab: 0, harnesses: [], utilities: [outUtil], tabFilter: utilFilter });
  const outInsp = stripAnsi(buildInspectorPanel(outState, 72, 24, { itemOverride: outUtil }).join('\n'));
  assert.match(outInsp, /\bu\]?\s+update\b/);
  assert.deepEqual(getFooterPrimaryVerb(outState, 'installed', 0), ['U', 'update all (1)']);
  const { ctrl: outMenuCtrl } = makeMenuController(outState);
  outMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(outState.actionMenu).primary[0], 'Update utility');
  const outKp = makeKeypressContext(outState, outUtil);
  await handleInstalledTabKeypress(outKp.ctx, 'u', {});
  assert.equal(outKp.calls.updateHost, 1);

  // 3. Unknown latest version utility keeps u update available.
  const unkUtil = makeUtility({ latestVersion: null, updateStatus: 'unknown' });
  const unkState = createInitialTuiState({ tab: 0, harnesses: [], utilities: [unkUtil], tabFilter: utilFilter });
  const unkInsp = stripAnsi(buildInspectorPanel(unkState, 72, 24, { itemOverride: unkUtil }).join('\n'));
  assert.match(unkInsp, /\bu\]?\s+update\b/);
  assert.deepEqual(getFooterPrimaryVerb(unkState, 'installed', 0), ['u', 'update']);
  const { ctrl: unkMenuCtrl } = makeMenuController(unkState);
  unkMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(unkState.actionMenu).primary[0], 'Update utility');

  // 4. needs-repair utility shows u repair in Inspector, footer, Enter menu, and runs repair on u.
  const repUtil = makeUtility({ health: 'needs-repair', updateStatus: 'needs-repair' });
  const repState = createInitialTuiState({ tab: 0, harnesses: [], utilities: [repUtil], tabFilter: utilFilter });
  const repInsp = stripAnsi(buildInspectorPanel(repState, 72, 24, { itemOverride: repUtil }).join('\n'));
  assert.match(repInsp, /\bu\]?\s+repair\b/);
  assert.doesNotMatch(repInsp, /\bu\]?\s+update\b/);
  assert.deepEqual(getFooterPrimaryVerb(repState, 'installed', 0), ['u', 'repair']);
  const { ctrl: repMenuCtrl } = makeMenuController(repState);
  repMenuCtrl.openActionMenu();
  assert.equal(splitMenuViews(repState.actionMenu).primary[0], 'Repair & verify');
  const repKp = makeKeypressContext(repState, repUtil);
  await handleInstalledTabKeypress(repKp.ctx, 'u', {});
  assert.equal(repKp.calls.repairHost, 1);
  assert.equal(repKp.calls.updateHost, 0);
});
});

describe('tui-cleanup-modal-544', () => {
// #544: TUI artifact cleanup runs in a progress modal that blocks input and can be cancelled with Esc.

const ISOLATED_ROOT = __envIso.root;
// ---------------------------------------------------------------- 1. runArtifactCleanupModal unit

function fakeRunInModal() {
  const rec = { title: null, opts: null, lines: [], result: undefined, controller: new AbortController() };
  rec.runInModal = async (title, fn, opts) => {
    rec.title = title;
    rec.opts = opts;
    rec.result = await fn((line, isErr) => rec.lines.push({ line, isErr: Boolean(isErr) }), rec.controller.signal);
    return rec.result;
  };
  rec.text = () => rec.lines.map((l) => l.line).join('\n');
  return rec;
}

const ARTS = [
  { name: 'a.old', path: path.join(ISOLATED_ROOT, 'a.old'), sizeBytes: 100 },
  { name: 'b.old', path: path.join(ISOLATED_ROOT, 'b.old'), sizeBytes: 200 },
];

test('runArtifactCleanupModal: opts escCancels, forwards signal and opts, logs success', async () => {
  const rec = fakeRunInModal();
  const seen = [];
  const clean = async (arts, opts) => {
    seen.push({ arts, opts });
    return { removedCount: 2, freedBytes: 300, errors: [] };
  };
  const res = await runArtifactCleanupModal(rec.runInModal, clean, 'Cleaning .old backups', ARTS, {
    includeDirs: false,
    keepLatestOld: true,
  });
  assert.equal(rec.title, 'Cleaning .old backups');
  assert.equal(rec.opts.escCancels, true, 'cleanup modal must opt into Esc cancel');
  assert.equal(rec.opts.actionLabel, 'Cleaning .old backups');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].arts, ARTS);
  assert.equal(seen[0].opts.signal, rec.controller.signal, 'modal signal must reach cleanLeftoverArtifacts');
  assert.equal(seen[0].opts.includeDirs, false);
  assert.equal(seen[0].opts.keepLatestOld, true);
  assert.match(rec.text(), /Removed 2 artifact\(s\), freed /);
  assert.doesNotMatch(rec.text(), /Cancelled/);
  assert.deepEqual(res, { ok: true, cancelled: false });
});

test('runArtifactCleanupModal: cancelled run with EBUSY failure and backup warning keeps every detail', async () => {
  const rec = fakeRunInModal();
  const lockedPath = path.join(ISOLATED_ROOT, 'locked.old');
  const clean = async () => ({
    cancelled: true,
    removedCount: 1,
    freedBytes: 100,
    errors: [{ path: lockedPath, error: 'resource busy or locked', code: 'EBUSY' }],
    backupWarning: 'Pre-clean backup failed: x',
  });
  const res = await runArtifactCleanupModal(rec.runInModal, clean, 'Purging artifacts', ARTS, { includeDirs: true });
  const text = rec.text();
  assert.ok(text.includes(`Failed: ${lockedPath}: resource busy or locked`), text);
  assert.match(text, /Close any running copies of the tool or other apps using the file/);
  assert.ok(text.includes('Warning: Pre-clean backup failed: x'), text);
  assert.match(text, /Cancelled after removing 1 artifact\(s\), freed /);
  assert.doesNotMatch(text, /^Removed /m);
  const summary = rec.lines.at(-1);
  assert.equal(summary.isErr, true, 'cancel summary must be flagged as an error line');
  assert.deepEqual(res, { ok: false, cancelled: true });
});

test('runArtifactCleanupModal: EPERM on an old Windows binary reports the failure and how to retry', async () => {
  const rec = fakeRunInModal();
  const oldBinary = path.join(ISOLATED_ROOT, 'agy.exe.123.old');
  const clean = async () => ({
    removedCount: 0,
    freedBytes: 0,
    errors: [{ path: oldBinary, code: 'EPERM', error: 'Permission denied' }],
  });
  const res = await runArtifactCleanupModal(rec.runInModal, clean, 'Deleting agy.exe.123.old', [{ path: oldBinary }]);
  assert.ok(rec.text().includes(`Failed: ${oldBinary}: Permission denied`));
  assert.match(rec.text(), /EBUSY\/EPERM/);
  assert.match(rec.text(), /Close any running copies of the tool or other apps using the file, then try cleanup again/);
  assert.match(rec.text(), /Removed 0 artifact\(s\), freed 0 B/);
  assert.deepEqual(res, { ok: false, cancelled: false });
});

test('runArtifactCleanupModal: errors without cancel report failure, no lock hint for other codes', async () => {
  const rec = fakeRunInModal();
  const clean = async () => ({
    removedCount: 1,
    freedBytes: 100,
    errors: [{ path: path.join(ISOLATED_ROOT, 'x.old'), code: 'ENOENT' }],
  });
  const res = await runArtifactCleanupModal(rec.runInModal, clean, 'Cleaning .old backups', ARTS);
  assert.match(rec.text(), /Failed: .*x\.old: ENOENT/);
  assert.doesNotMatch(rec.text(), /try cleanup again/);
  assert.match(rec.text(), /Removed 1 artifact\(s\)/);
  assert.deepEqual(res, { ok: false, cancelled: false });
});

test('runArtifactCleanupModal: aborted signal counts as cancelled even if the service omits the flag', async () => {
  const rec = fakeRunInModal();
  const clean = async (_arts, opts) => {
    rec.controller.abort();
    assert.equal(opts.signal.aborted, true);
    return { removedCount: 0, freedBytes: 0, errors: [] };
  };
  const res = await runArtifactCleanupModal(rec.runInModal, clean, 'Cleaning .old backups', ARTS);
  assert.match(rec.text(), /Cancelled after removing 0 artifact\(s\)/);
  assert.deepEqual(res, { ok: false, cancelled: true });
});

// ---------------------------------------------------------------- 2. keypress handlers

function makeKeyCtx(modalPatch = {}) {
  let renders = 0;
  const modal = {
    title: 'Cleaning .old backups',
    running: true,
    done: false,
    escCancels: true,
    controller: new AbortController(),
    lines: ['Backing up before cleanup…'],
    follow: true,
    scrollOffset: 0,
    ...modalPatch,
  };
  const state = { modal, wslScans: new Map(), confirm: null };
  const core = {
    stdout: { rows: 30, columns: 120 },
    render: () => {
      renders++;
    },
    setNotice: () => {},
    copyTextToClipboard: () => {},
    refreshAll: async () => {},
    exitAltScreen: () => {},
    triggerExit: () => assert.fail('must not exit'),
    isSmallTerminal: () => false,
  };
  const ctx = { state, runtime: { lastRows: 30 }, services: {}, core, actions: {} };
  return { ctx, state, modal, renders: () => renders };
}

const ESC = { name: 'escape', sequence: '\x1b' };

test('run modal keys: Esc aborts a running modal that opted into escCancels', async () => {
  const { ctx, state, modal, renders } = makeKeyCtx();
  assert.equal(await handleRunModalKeypress(ctx, undefined, ESC), true);
  assert.equal(modal.controller.signal.aborted, true);
  assert.equal(state.modal, modal, 'Esc while running must cancel, not close the modal');
  assert.ok(renders() >= 1);
});

test('run modal keys: Esc does NOT abort a running modal without escCancels (update modal)', async () => {
  const { ctx, state, modal } = makeKeyCtx({ escCancels: false, title: 'Updating Claude Code' });
  assert.equal(await handleRunModalKeypress(ctx, undefined, ESC), true, 'Esc must be swallowed while running');
  assert.equal(modal.controller.signal.aborted, false);
  assert.equal(state.modal, modal);
});

for (const escCancels of [true, false]) {
  test(`run modal keys: 'x' aborts a running modal and 'X' does not (escCancels=${escCancels})`, async () => {
    const { ctx: upperCtx, state: upperState, modal: upperModal } = makeKeyCtx({ escCancels });
    assert.equal(await handleRunModalKeypress(upperCtx, 'X', { name: 'x', shift: true }), true);
    assert.equal(upperModal.controller.signal.aborted, false, 'uppercase X must not abort [x] cancel');
    assert.equal(upperState.modal, upperModal);

    const { ctx, state, modal } = makeKeyCtx({ escCancels });
    assert.equal(await handleRunModalKeypress(ctx, 'x', { name: 'x' }), true);
    assert.equal(modal.controller.signal.aborted, true);
    assert.equal(state.modal, modal);
  });
}

test('run modal keys: other keys while running are swallowed and leave the modal open and running', async () => {
  const keys = [
    ['q', { name: 'q' }],
    ['Q', { name: 'q', shift: true }],
    ['\r', { name: 'return' }],
    [' ', { name: 'space' }],
    ['1', { name: '1' }],
    ['O', { name: 'o', shift: true }],
    ['j', { name: 'j' }],
    ['z', { name: 'z' }],
    [undefined, { name: 'tab' }],
  ];
  for (const [str, key] of keys) {
    const { ctx, state, modal } = makeKeyCtx();
    assert.equal(await handleRunModalKeypress(ctx, str, key), true, `key ${JSON.stringify(str ?? key.name)} must be swallowed`);
    assert.equal(state.modal, modal, `key ${JSON.stringify(str ?? key.name)} must not close the modal`);
    assert.equal(modal.running, true);
    assert.equal(modal.controller.signal.aborted, false, `key ${JSON.stringify(str ?? key.name)} must not cancel`);
  }
});

test('run modal keys: Esc closes the modal once it finished', async () => {
  const { ctx, state, modal } = makeKeyCtx({ running: false, done: true, ok: false, cancelled: true });
  assert.equal(await handleRunModalKeypress(ctx, undefined, ESC), true);
  assert.equal(state.modal, null);
  assert.equal(modal.controller.signal.aborted, false);
});

test('small-terminal lock: Esc aborts only when escCancels; x always aborts', async () => {
  for (const [escCancels, str, key, expectAbort] of [
    [true, undefined, ESC, true],
    [false, undefined, ESC, false],
    [false, 'x', { name: 'x' }, true],
  ]) {
    const { ctx, modal } = makeKeyCtx({ escCancels });
    ctx.core.isSmallTerminal = () => true;
    assert.equal(await handleLifecycleKeypress(ctx, str, key), true);
    assert.equal(modal.controller.signal.aborted, expectAbort, `escCancels=${escCancels} key=${str ?? key.name}`);
  }
});

// ---------------------------------------------------------------- 3. end-to-end through runTui

function createMockTty({ cols = 120, rows = 34 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.chunks = [];
  const origWrite = stdout.write.bind(stdout);
  stdout.write = (chunk, ...rest) => {
    stdout.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return origWrite(chunk, ...rest);
  };
  stdout.getPlain = () => stripAnsi(stdout.chunks.join(''));
  stdout.clearOutput = () => {
    stdout.chunks.length = 0;
  };
  return { stdin, stdout, signalTarget: new EventEmitter(), exitCodes: [], exitFn() {} };
}

const flush = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 2000, stepMs = 12) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await flush(stepMs);
  }
  return Boolean(predicate());
}

async function assertWaitFor(predicate, label, timeoutMs = 2000) {
  assert.equal(await waitFor(predicate, timeoutMs), true, `Timed out waiting for: ${label}`);
}

async function sendKey(stdin, seq, waitMs = 30) {
  stdin.write(seq);
  await flush(waitMs);
}

function createServices(tmpDir, cleanLeftoverArtifacts) {
  let cfg = { ...DEFAULT_CONFIG, viewMode: 'full', mouse: false, theme: 'midnight', reducedMotion: true };
  const artifacts = [
    { name: 'tool-a.old', path: path.join(tmpDir, 'tool-a.old'), sizeBytes: 512, isDirectory: false },
    { name: 'tool-b.old', path: path.join(tmpDir, 'tool-b.old'), sizeBytes: 1024, isDirectory: false },
  ];
  const save = (patch) => {
    cfg = { ...cfg, ...patch };
    return { ok: true, config: { ...cfg } };
  };
  return {
    configFileExists: () => true,
    loadConfig: () => ({ ...cfg }),
    saveConfig: save,
    saveConfigSafe: save,
    replaceConfigSafe: (next) => save(next),
    loadWslCache: () => ({}),
    resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
    attachDiskFootprints: () => {},
    scanHostHarnessesFast: async () => ({ harnesses: [], artifacts }),
    scanHostHarnesses: async () => ({ harnesses: [], artifacts }),
    listWslDistros: async () => ({ available: false, distros: [] }),
    scanWslDistro: async () => ({ scanned: true, harnesses: [], mcps: [], skills: [], lsps: [] }),
    scanDesktopApps: async () => ({ apps: [] }),
    scanRunningProcesses: async () => ({ totalAiRamBytes: 0, byHarness: new Map(), byDesktop: new Map(), processes: [] }),
    scanInstalledUtilitiesAsync: async () => [],
    scanEcosystem: () => ({ mcps: [], skills: [], lsps: [], configs: [] }),
    checkLatestVersions: async () => {},
    checkUtilityLatestVersions: async () => {},
    checkSelfUpdate: async () => ({ currentVersion: '2.5.0', latestVersion: '2.5.0', updateAvailable: false }),
    refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
    copyToClipboardAsync: async () => true,
    openExternalTarget: () => ({ ok: true }),
    cleanLeftoverArtifacts,
    pruneHarnessCache: () => ({ ok: true, freedBytes: 0, removed: 0, errors: [] }),
    scanRecentSessions: () => [],
    shouldEmitTerminalOsc: () => false,
    shouldEmitOscProgress: () => false,
  };
}

test('runTui e2e: Doctor `O` runs cleanup in a blocking modal; Esc cancels through the signal', async () => {
  const tmpDir = fs.mkdtempSync(path.join(ISOLATED_ROOT, 'e2e-'));
  const tty = createMockTty();
  const calls = [];
  const cleanLeftoverArtifacts = (arts, opts) => {
    const call = { count: arts.length, opts, abortedSeen: false };
    calls.push(call);
    return new Promise((resolve) => {
      const done = () => {
        call.abortedSeen = opts.signal.aborted;
        resolve({ removedCount: 0, freedBytes: 0, errors: [], cancelled: true });
      };
      if (opts.signal.aborted) done();
      else opts.signal.addEventListener('abort', done, { once: true });
    });
  };

  let ctl;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      services: createServices(tmpDir, cleanLeftoverArtifacts),
    });
    assert.equal(ctl.state.loading, false);
    assert.equal(ctl.state.artifacts.length, 2, 'fixture artifacts must reach state');

    await sendKey(tty.stdin, '3');
    await assertWaitFor(() => ctl.state.tab === 2, 'Doctor tab');

    await sendKey(tty.stdin, 'O');
    await assertWaitFor(() => Boolean(ctl.state.confirm), 'cleanup confirm dialog');
    assert.match(ctl.state.confirm.title, /Clean \.old backups/);
    assert.equal(calls.length, 0, 'nothing runs before the confirm');

    await sendKey(tty.stdin, 'y', 50);
    await assertWaitFor(() => ctl.state.modal?.running === true && calls.length === 1, 'running cleanup modal');
    const modal = ctl.state.modal;
    assert.equal(modal.title, 'Cleaning .old backups');
    assert.equal(modal.escCancels, true);
    assert.equal(calls[0].count, 2);
    assert.ok(calls[0].opts.signal instanceof AbortSignal);
    assert.equal(calls[0].opts.signal.aborted, false);

    tty.stdout.clearOutput();
    ctl.render({ fullRedraw: true });
    const plain = tty.stdout.getPlain();
    assert.ok(plain.includes('Cleaning .old backups'), 'rendered modal shows the title');
    assert.match(plain, /Esc\s*\]?\s*cancel/, 'running footer names Esc as the cancel key');

    // Input is blocked: tab switch, quit and a doctor shortcut do nothing while it runs.
    await sendKey(tty.stdin, '1');
    await sendKey(tty.stdin, 'q');
    await sendKey(tty.stdin, 'C');
    assert.equal(ctl.state.tab, 2, 'tab switch must be blocked while the modal runs');
    assert.equal(ctl.state.modal, modal, 'modal stays open');
    assert.equal(ctl.state.confirm, null, 'no new confirm opens behind the modal');
    assert.equal(modal.running, true);
    assert.equal(calls[0].opts.signal.aborted, false, 'non-cancel keys must not abort');
    assert.equal(calls.length, 1);

    tty.stdin.write('\x1b');
    await assertWaitFor(() => modal.done === true, 'modal finishes after Esc');
    assert.equal(calls[0].abortedSeen, true, 'cleanLeftoverArtifacts must see signal.aborted');
    assert.equal(ctl.state.modal, modal, 'modal stays open to show the partial result');
    assert.equal(modal.cancelled, true);
    assert.equal(modal.ok, false);
    const logText = modal.lines.map((l) => stripAnsi(String(l))).join('\n');
    assert.match(logText, /Cancelled after removing 0 artifact\(s\)/);

    // Once finished, Esc closes it.
    tty.stdin.write('\x1b');
    await assertWaitFor(() => ctl.state.modal === null, 'modal closes on Esc after finish');
  } finally {
    ctl?.exitAltScreen?.();
    rmTemp(tmpDir);
  }
});
});

describe('tui-whats-new-tabs-513', () => {
const bundledText = fs.readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8');

const SAMPLE = [
  '# Changelog',
  '## [Unreleased]',
  '## [3.0.0] - 2027-01-03',
  'Summary sentence.',
  '',
  '> [!IMPORTANT]',
  '> **Config moved:** run `hm config migrate` once',
  '> before the next launch.',
  '',
  '### Highlights',
  '- **Big thing:** A headline.',
  '### Added',
  '- First added thing, with a very long trailing explanation that goes on and on past any sensible width (#1).',
  '- Second added.',
  '- Third added.',
  '- Fourth added.',
  '### Changed',
  '- A change.',
  '### Fixed',
  '- A fix that wraps',
  '  onto a second source line (#2).',
  '### Security',
  '- A security hardening.',
  '### Internal',
  '- SECRET_INTERNAL refactor.',
  '## [2.9.0] - 2026-12-08',
  '### Fixed',
  '- Older fix.',
  '## [2.8.0] - 2026-12-01',
  '### Added',
  '- Oldest thing.',
  '[Unreleased]: https://example.com/compare',
].join('\n');

function withDisplay({ icons = 'unicode', color = false }, fn) {
  const prev = getIconMode();
  setIconMode(icons);
  setColorEnabled(color);
  try {
    return fn();
  } finally {
    setColorEnabled(null);
    setIconMode(prev);
  }
}

function sampleState(mode = 'whats-new', extra = {}) {
  return createWelcomeModalState({
    mode,
    config: { ...DEFAULT_CONFIG, lastSeenVersion: '2.8.0', ...extra },
    whatsNew: { ...parseChangelogForVersion(SAMPLE, '3.0.0'), releases: parseFullChangelog(SAMPLE) },
  });
}

function render(wm, w = 110, h = 29) {
  const meta = {};
  const lines = buildWelcomeModal(wm, w, h, meta);
  return { lines, meta, text: lines.map((l) => stripAnsi(l)).join('\n') };
}

/** Body text with box borders removed and wrapping undone. */
function flat(text) {
  return text.split('\n').map((l) => l.slice(1, -1).trim()).join(' ').replace(/\s+/g, ' ');
}

const press = (wm, str, name, callbacks = {}, opts = {}) =>
  handleWelcomeModalKey(wm, str, { name }, callbacks, opts);

test('#513 parseFullChangelog returns every release with sections and the IMPORTANT callout', () => {
  const releases = parseFullChangelog(SAMPLE);
  assert.deepEqual(releases.map((r) => r.version), ['3.0.0', '2.9.0', '2.8.0']);
  assert.equal(releases[0].date, '2027-01-03');
  assert.equal(releases[0].important, 'Config moved: run hm config migrate once before the next launch.');
  assert.equal(releases[1].important, null);
  assert.ok(releases[0].items.some((i) => i.category === 'Fixed' && i.text === 'A fix that wraps onto a second source line (#2).'));
});

test('#513 parser has no per-release item cap', () => {
  const md = ['## [1.0.0]', '### Fixed', ...Array.from({ length: 60 }, (_, i) => `- fix ${i}`)].join('\n');
  assert.equal(parseChangelogForVersion(md, '1.0.0').items.length, 60);
});

test('#513 overview digest groups concise bullets, caps each group at 3, and drops Internal and Highlights', () => {
  const digest = buildOverviewDigest(parseFullChangelog(SAMPLE)[0].items);
  assert.deepEqual(digest.map((g) => g.title), ['NEW', 'FIXED', 'SECURITY & CRITICAL', 'CHANGED']);
  assert.equal(digest[0].items.length, 3);
  assert.equal(digest[0].items[0], 'First added thing');
  assert.ok(!JSON.stringify(digest).includes('SECRET_INTERNAL'));
  assert.ok(!JSON.stringify(digest).includes('Big thing'));
});

test('#513 overview digest falls back to Highlights when no standard section exists', () => {
  const digest = buildOverviewDigest([{ category: 'Highlights', text: 'Only highlight.' }]);
  assert.deepEqual(digest, [{ title: 'HIGHLIGHTS', items: ['Only highlight.'] }]);
});

test('#513 Overview is the landing tab with a tab bar, callout, headers, and no [Tag] prefixes', () => {
  withDisplay({}, () => {
    const wm = sampleState();
    assert.equal(wm.tab, 0);
    const { text } = render(wm, 110, 40);
    for (const label of ['Overview', 'This Release', 'Full Changelog', 'IMPORTANT', 'NEW', 'FIXED', 'SECURITY & CRITICAL', 'CHANGED']) {
      assert.ok(text.includes(label), `missing ${label}\n${text}`);
    }
    assert.ok(!text.includes('SECRET_INTERNAL'));
    assert.doesNotMatch(text, /\[(Added|Fixed|Highlights)\]/);
  });
});

test('#513 tab keys: Tab, Shift+Tab, 1-3, and arrows in whats-new mode', () => {
  const wm = sampleState();
  press(wm, '\t', 'tab');
  assert.equal(wm.tab, 1);
  press(wm, '', 'right');
  assert.equal(wm.tab, 2);
  press(wm, '\t', 'tab');
  assert.equal(wm.tab, 0);
  press(wm, '', 'left');
  assert.equal(wm.tab, 2);
  handleWelcomeModalKey(wm, undefined, { name: 'tab', shift: true });
  assert.equal(wm.tab, 1);
  wm.scroll = 5;
  press(wm, '1', '1');
  assert.deepEqual([wm.tab, wm.scroll], [0, 0]);
  press(wm, '3', '3');
  assert.equal(wm.tab, 2);
});

for (const mode of ['first-run', 'manual']) {
  test(`#513 ${mode}: Tab and 1-3 switch tabs while left/right keep editing Quick Setup`, () => {
    const wm = sampleState(mode);
    press(wm, '', 'right');
    assert.deepEqual([wm.tab, wm.draftViewMode], [0, 'full']);
    press(wm, '\t', 'tab');
    assert.deepEqual([wm.tab, wm.selectedRow], [1, 0]);
    press(wm, '', 'left');
    assert.deepEqual([wm.tab, wm.draftViewMode], [1, 'simple']);
    press(wm, '3', '3');
    assert.equal(wm.tab, 2);
  });

  test(`#513 ${mode}: down walks the setup rows then scrolls, up reverses`, () => {
    const wm = sampleState(mode);
    for (let i = 0; i < 4; i++) press(wm, '', 'down', {}, { maxScroll: 10 });
    assert.deepEqual([wm.selectedRow, wm.scroll], [2, 2]);
    for (let i = 0; i < 3; i++) press(wm, '', 'up', {}, { maxScroll: 10 });
    assert.deepEqual([wm.selectedRow, wm.scroll], [1, 0]);
  });

  test(`#513 ${mode}: footer shows scroll only when content overflows`, () => {
    withDisplay({}, () => {
      const wm = sampleState(mode);
      assert.match(render(wm, 60, 15).text, /\[↑↓\] scroll/);
      assert.doesNotMatch(render(wm, 110, 60).text, /scroll/);
    });
  });
}

test('#513 This Release shows every user-facing v2.11.0 item, including all Fixed and Security', () => {
  withDisplay({}, () => {
    const wm = createWelcomeModalState({ mode: 'whats-new', whatsNew: loadBundledWhatsNew('2.11.0') });
    wm.tab = 1;
    const body = flat(render(wm, 140, 600).text);
    const release = parseFullChangelog(bundledText).find((r) => r.version === '2.11.0');
    const userFacing = release.items.filter((i) => i.category !== 'Internal');
    assert.ok(userFacing.length > 24);
    for (const cat of ['Fixed', 'Security']) assert.ok(userFacing.some((i) => i.category === cat));
    for (const item of userFacing) assert.ok(body.includes(item.text.slice(0, 40)), `missing: ${item.text}`);
    for (const item of release.items.filter((i) => i.category === 'Internal')) {
      assert.ok(!body.includes(item.text.slice(0, 40)));
    }
  });
});

test('#513 Full Changelog renders every bundled release', () => {
  withDisplay({}, () => {
    const wm = createWelcomeModalState({ mode: 'whats-new', whatsNew: loadBundledWhatsNew('2.11.0') });
    wm.tab = 2;
    const { text, meta } = render(wm, 140, 2000);
    const versions = [...bundledText.matchAll(/^## \[(\d+\.\d+\.\d+)\]/gm)].map((m) => m[1]);
    for (const v of versions) assert.ok(text.includes(`v${v}`), `missing v${v}`);
    assert.ok(meta.releaseOffsets.length >= versions.length);
  });
});

test('#513 Full Changelog hides Internal notes like the other tabs', () => {
  withDisplay({}, () => {
    const wm = sampleState();
    wm.tab = 2;
    const { text } = render(wm, 110, 80);
    assert.ok(text.includes('A security hardening.'));
    assert.doesNotMatch(text, /SECRET_INTERNAL/);
    assert.doesNotMatch(text, /^│\s*Internal\s*│/m, 'no Internal section header');
  });
});

test('#513 Full Changelog says so when a release has only Internal notes', () => {
  withDisplay({}, () => {
    const md = '## [1.0.0]\n### Internal\n- SECRET_INTERNAL only.';
    const wm = createWelcomeModalState({ mode: 'whats-new', whatsNew: { version: '1.0.0', releases: parseFullChangelog(md) } });
    wm.whatsNew.items = parseFullChangelog(md)[0].items;
    for (const tab of [1, 2]) {
      wm.tab = tab;
      assert.ok(render(wm, 110, 29).text.includes('No user-facing changes.'), `tab ${tab}`);
    }
  });
});

test('#513 [ and ] jump between release headers on Full Changelog', () => {
  withDisplay({}, () => {
    const wm = sampleState();
    wm.tab = 2;
    const { meta } = render(wm, 60, 15);
    assert.equal(meta.releaseOffsets.length, 3);
    const opts = { maxScroll: meta.maxScroll, releaseOffsets: meta.releaseOffsets };
    press(wm, ']', undefined, {}, opts);
    assert.equal(wm.scroll, meta.releaseOffsets[1]);
    assert.match(render(wm, 60, 15).text, /v2\.9\.0/);
    press(wm, ']', undefined, {}, opts);
    assert.equal(wm.scroll, meta.releaseOffsets[2]);
    press(wm, ']', undefined, {}, opts);
    assert.equal(wm.scroll, meta.releaseOffsets[2], 'stays on the oldest release');
    press(wm, '[', undefined, {}, opts);
    assert.equal(wm.scroll, meta.releaseOffsets[1]);
  });
});

test('#513 Full Changelog marks releases newer than lastSeenVersion', () => {
  withDisplay({}, () => {
    const wm = sampleState();
    wm.tab = 2;
    const rows = render(wm, 110, 80).text.split('\n');
    const header = (v) => rows.find((l) => l.includes(`v${v} `) && !l.includes('Harness Manager'));
    assert.match(header('3.0.0'), /new since your last version/);
    assert.match(header('2.9.0'), /new since your last version/);
    assert.doesNotMatch(header('2.8.0'), /new since/);
  });
});

test('#513 bottom bar shows the GitHub changelog link and o / g opens it (uppercase O does not)', () => {
  withDisplay({}, () => {
    const wm = sampleState();
    assert.equal(CHANGELOG_URL, 'https://github.com/littledog-inds/harness-mgr/blob/main/CHANGELOG.md');
    assert.ok(render(wm, 110, 29).text.includes(`Full changelog: ${CHANGELOG_URL.slice('https://'.length)}`));
    assert.ok(render(wm, 60, 15).text.includes('[o] github.com/littledog-inds/harness-mgr'));
    let opened = 0;
    press(wm, 'O', 'o', { onOpenChangelog: () => opened++ });
    assert.equal(opened, 0, 'uppercase O must not trigger lowercase [o]');
    for (const key of ['o', 'g']) press(wm, key, key, { onOpenChangelog: () => opened++ });
    assert.equal(opened, 2);
  });
});

test('#513 opening the changelog reports success, and failure or a throwing opener degrades to a warning', () => {
  for (const [opener, level] of [
    [() => true, 'info'],
    [() => false, 'warn'],
    [() => { throw new Error('no browser'); }, 'warn'],
  ]) {
    const notices = [];
    const urls = [];
    const { getWelcomeCallbacks } = createSettingsActions({
      state: { welcomeModal: sampleState() },
      runtime: {},
      services: { openExternalTarget: (u) => { urls.push(u); return opener(); } },
      core: { setNotice: (lvl, msg) => notices.push([lvl, msg]), render: () => {} },
      actions: {},
    });
    getWelcomeCallbacks().onOpenChangelog();
    assert.deepEqual(urls, [CHANGELOG_URL]);
    assert.equal(notices[0][0], level);
    assert.ok(notices[0][1].includes(CHANGELOG_URL));
  }
});

test('#513 card widens to 96 columns from 104 and stays 82 below', () => {
  withDisplay({}, () => {
    assert.equal(visibleLength(render(sampleState(), 104, 29).lines[0]), 96);
    assert.equal(visibleLength(render(sampleState(), 140, 37).lines[0]), 96);
    assert.equal(visibleLength(render(sampleState(), 103, 29).lines[0]), 82);
  });
});

for (const icons of ['unicode', 'ascii']) {
  for (const color of [false, true]) {
    test(`#513 every tab and mode fits the bodies of 60x18, 110x32, 140x40 terminals (${icons}, color ${color ? 'on' : 'off'})`, () => {
      withDisplay({ icons, color }, () => {
        const whatsNew = loadBundledWhatsNew('2.11.0');
        for (const mode of ['first-run', 'whats-new', 'manual']) {
          for (const [w, h] of [[60, 15], [110, 29], [140, 37]]) {
            for (const tab of [0, 1, 2]) {
              const wm = createWelcomeModalState({ mode, whatsNew });
              wm.tab = tab;
              const { maxScroll } = render(wm, w, h).meta;
              for (let scroll = 0; scroll <= maxScroll; scroll += 7) {
                wm.scroll = scroll;
                const { lines, text } = render(wm, w, h);
                const where = `${mode} ${w}x${h} tab ${tab} scroll ${scroll}`;
                assert.ok(lines.length <= h, `${where}: ${lines.length} rows`);
                for (const l of lines) assert.ok(visibleLength(l) <= w, `${where}: ${stripAnsi(l)}`);
                if (icons === 'ascii') assert.doesNotMatch(text, /[^\x20-\x7e\n]/, where);
              }
            }
          }
        }
      });
    });
  }
}

const BULLETED_IMPORTANT = [
  '## [3.0.0]',
  '> [!IMPORTANT]',
  '> Before you upgrade:',
  '>',
  '> - **Config moved:** run `hm config migrate` once',
  '>   before the next launch.',
  '> * Read the [upgrade',
  '> notes](https://example.com/notes) and **restart',
  '> every** open session.',
  '> - Remove the old cache.',
  '',
  '### Fixed',
  '- A fix.',
].join('\n');

test('#590 parser starts each IMPORTANT bullet on its own line and joins wrapped source lines', () => {
  assert.equal(
    parseFullChangelog(BULLETED_IMPORTANT)[0].important,
    [
      'Before you upgrade:',
      '- Config moved: run hm config migrate once before the next launch.',
      '- Read the upgrade notes and restart every open session.',
      '- Remove the old cache.',
    ].join('\n'),
  );
});

test('#590 a blank quoted line ends the logical line in the IMPORTANT block', () => {
  const md = '## [1.0.0]\n> [!IMPORTANT]\n>\n> First paragraph\n> wraps here.\n>\n>\n> Second paragraph.\n>';
  assert.equal(parseFullChangelog(md)[0].important, 'First paragraph wraps here.\nSecond paragraph.');
});

for (const icons of ['unicode', 'ascii']) {
  test(`#590 each IMPORTANT bullet starts its own callout row (${icons})`, () => {
    withDisplay({ icons }, () => {
      const releases = parseFullChangelog(BULLETED_IMPORTANT);
      const wm = createWelcomeModalState({ mode: 'whats-new', whatsNew: { ...releases[0], releases } });
      const { text } = render(wm, 110, 40);
      const bar = icons === 'ascii' ? '|' : '│';
      // Drop the box border, then keep what follows the callout bar.
      const rows = text
        .split('\n')
        .map((l) => l.slice(1, -1).trim())
        .filter((l) => l.startsWith(`${bar} `))
        .map((l) => l.slice(2).trim());
      assert.deepEqual(rows, [
        'Before you upgrade:',
        '- Config moved: run hm config migrate once before the next launch.',
        '- Read the upgrade notes and restart every open session.',
        '- Remove the old cache.',
      ], text);
    });
  });
}

test('#590 numbered and + items in the IMPORTANT block keep their own lines', () => {
  const md = '## [1.0.0]\n> [!IMPORTANT]\n> Steps:\n> 1. Back up.\n> 2) Upgrade.\n> + Restart.';
  assert.equal(parseFullChangelog(md)[0].important, 'Steps:\n1. Back up.\n2) Upgrade.\n- Restart.');
});

test('#590 a wrapped source line starting with a number stays in its sentence', () => {
  const md = '## [1.0.0]\n> [!IMPORTANT]\n> Removed in version\n> 3. Upgrade now.';
  assert.equal(parseFullChangelog(md)[0].important, 'Removed in version 3. Upgrade now.');
});

for (const marker of ['- ', '12. ']) test(`#590 a wrapped IMPORTANT "${marker.trim()}" item hangs under its text`, () => {
  withDisplay({ icons: 'unicode' }, () => {
    const releases = parseFullChangelog(`## [1.0.0]\n> [!IMPORTANT]\n> ${marker}${'word '.repeat(30).trim()}`);
    const wm = createWelcomeModalState({ mode: 'whats-new', whatsNew: { ...releases[0], releases } });
    const { text } = render(wm, 60, 30);
    const rows = text.split('\n').filter((l) => l.includes('│ ') && l.includes('word'))
      .map((l) => l.slice(l.indexOf('│ ', 1) + 2));
    assert.ok(rows.length > 1, text);
    assert.ok(rows[0].startsWith(`${marker}word`), text);
    for (const row of rows.slice(1)) assert.ok(row.startsWith(`${' '.repeat(marker.length)}word`), text);
  });
});
});

describe('tui-notice-bug-report-863', () => {
// Footer warning/error notice report shortcut and direct Recorded Errors / notice routing via `!` (#863).

const ISOLATED_HOME = __envIso.homeDir;
const PROCESS_CONFIG = __envIso.configDir;
function resetJournal() {
  fs.rmSync(path.join(PROCESS_CONFIG, 'errors.jsonl'), { force: true });
  fs.rmSync(path.join(PROCESS_CONFIG, 'errors.jsonl.lock'), { force: true });
}

function createFakeTty(columns = 120, rows = 34) {
  const stdin = new EventEmitter();
  /** @type {any} */ (stdin).isTTY = true;
  /** @type {any} */ (stdin).isRaw = false;
  /** @type {any} */ (stdin).setRawMode = (v) => {
    /** @type {any} */ (stdin).isRaw = Boolean(v);
  };
  /** @type {any} */ (stdin).resume = () => {};
  /** @type {any} */ (stdin).pause = () => {};

  const chunks = [];
  const stdout = new EventEmitter();
  /** @type {any} */ (stdout).isTTY = true;
  /** @type {any} */ (stdout).columns = columns;
  /** @type {any} */ (stdout).rows = rows;
  /** @type {any} */ (stdout).write = (data) => {
    chunks.push(String(data));
    return true;
  };

  return {
    stdin,
    stdout,
    signalTarget: new EventEmitter(),
    chunks,
    exitFn: () => {},
    output: () => stripAnsi(chunks.join('')),
  };
}

async function sendKey(stdin, seq, delayMs = 35) {
  stdin.emit('data', Buffer.from(seq, 'utf8'));
  await new Promise((r) => setTimeout(r, delayMs));
}

async function waitFor(predicate, timeoutMs = 2500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return Boolean(predicate());
}

test('renderFooterNotice shows concise ! report / ! N error(s) hint on normal widths and omits it when width would squeeze message below 12 cols', () => {
  setIconMode('unicode');

  const warnNotice = {
    level: 'warn',
    text: 'Automatic backup is partial: 447 item(s) not captured (store-cap: ~/.claude/skills/synced/...)',
  };
  const errNotice = { level: 'error', text: 'Refresh failed: upstream timeout' };
  const okNotice = { level: 'ok', text: 'Local host refreshed' };
  const infoNotice = { level: 'info', text: 'Selection cleared' };

  // Normal width (100): warn/error without unfiled errors -> `! report` + `Esc dismiss`
  const warn100 = renderFooterNotice(warnNotice, 100, { unfiledErrors: 0 });
  const warn100Plain = stripAnsi(warn100);
  assert.ok(visibleLength(warn100) <= 100);
  assert.match(warn100Plain, /NOTE:/);
  assert.match(warn100Plain, /(?:\[!\]|!)\s+report/);
  assert.match(warn100Plain, /(?:\[Esc\]|Esc)\s+dismiss/);

  const err100 = renderFooterNotice(errNotice, 100, { unfiledErrors: 0 });
  const err100Plain = stripAnsi(err100);
  assert.ok(visibleLength(err100) <= 100);
  assert.match(err100Plain, /ERROR:/);
  assert.match(err100Plain, /(?:\[!\]|!)\s+report/);
  assert.match(err100Plain, /(?:\[Esc\]|Esc)\s+dismiss/);

  // Normal width with unfiled errors -> `! 1 error` / `! 3 errors`
  const warn1Err = stripAnsi(renderFooterNotice(warnNotice, 100, { unfiledErrors: 1 }));
  assert.match(warn1Err, /(?:\[!\]|!)\s+1 error\b/);
  assert.match(warn1Err, /(?:\[Esc\]|Esc)\s+dismiss/);

  const err3Errs = stripAnsi(renderFooterNotice(errNotice, 100, { unfiledErrors: 3 }));
  assert.match(err3Errs, /(?:\[!\]|!)\s+3 errors\b/);

  // Info / ok notices: no `!` hint when unfiled === 0, `! N errors` when unfiled > 0
  const okNoErr = stripAnsi(renderFooterNotice(okNotice, 100, { unfiledErrors: 0 }));
  assert.ok(!okNoErr.includes('report') && !okNoErr.includes('error'));
  assert.match(okNoErr, /(?:\[Esc\]|Esc)\s+dismiss/);

  const infoWithErr = stripAnsi(renderFooterNotice(infoNotice, 100, { unfiledErrors: 2 }));
  assert.match(infoWithErr, /(?:\[!\]|!)\s+2 errors\b/);

  // Narrow width where adding `! report` would drop message below 12 cols: omit `!`, keep >= 12 message cols
  const narrowMsg = 'ABCDEFGHIJKLMNOPQRSTUVWX';
  const narrowLine = renderFooterNotice({ level: 'error', text: narrowMsg }, 44, { unfiledErrors: 1 });
  const narrowPlain = stripAnsi(narrowLine);
  assert.ok(visibleLength(narrowLine) <= 44, `narrow footer exceeded 44 cols: ${narrowPlain}`);
  assert.ok(!narrowPlain.includes('error') && !narrowPlain.includes('report'), 'narrow footer omits ! hint');
  assert.match(narrowPlain, /(?:\[Esc\]|Esc)\s+dismiss/);
  assert.ok(narrowPlain.includes('ABCDEFGHIJKL'), `narrow footer truncated message below 12 cols: ${narrowPlain}`);

  // Width where `! 1234 errors` would squeeze message < 12 cols but `! report` still fits (>= 12 cols)
  const fallbackLine = renderFooterNotice({ level: 'error', text: narrowMsg }, 50, { unfiledErrors: 1234 });
  const fallbackPlain = stripAnsi(fallbackLine);
  assert.ok(visibleLength(fallbackLine) <= 50);
  assert.match(fallbackPlain, /(?:\[!\]|!)\s+report/);
  assert.ok(fallbackPlain.includes('ABCDEFGHIJK'), `message budget preserved: ${fallbackPlain}`);

  // Modal-open (`reportable: false`): omits `!` hint
  const nonReportable = stripAnsi(renderFooterNotice(warnNotice, 100, { unfiledErrors: 2, reportable: false }));
  assert.ok(!nonReportable.includes('2 errors') && !nonReportable.includes('report'));
  assert.match(nonReportable, /(?:\[Esc\]|Esc)\s+dismiss/);

  // ASCII mode: no Unicode glyphs
  setIconMode('ascii');
  const asciiLine = renderFooterNotice(warnNotice, 100, { unfiledErrors: 1 });
  const asciiPlain = stripAnsi(asciiLine);
  assert.ok(visibleLength(asciiLine) <= 100);
  assert.match(asciiPlain, /! NOTE:/);
  assert.match(asciiPlain, /(?:\[!\]|!)\s+1 error\b/);
  assert.ok(!/[─│╭╮╰╯·↑↓▲✗]/.test(asciiPlain), `ASCII mode leaked glyph: ${asciiPlain}`);
  setIconMode('unicode');
});

test('buildFooter surfaces ! hint on active notices and suppresses it while a modal is open', () => {
  const st = createInitialTuiState({ loading: false, appVersion: '2.14.1' });
  st.notice = { level: 'warn', text: 'Automatic backup is partial: 12 item(s) not captured' };
  st.errorInboxUnfiled = 1;

  const plain = stripAnsi(buildFooter(st, 120));
  assert.match(plain, /NOTE:/);
  assert.match(plain, /(?:\[!\]|!)\s+1 error\b/);
  assert.match(plain, /(?:\[Esc\]|Esc)\s+dismiss/);

  st.errorInboxUnfiled = 0;
  const plainNoJournal = stripAnsi(buildFooter(st, 120));
  assert.match(plainNoJournal, /(?:\[!\]|!)\s+report\b/);

  st.bugReportModal = { view: 'errors', title: 'Bug', body: 'x' };
  const modalPlain = stripAnsi(buildFooter(st, 120));
  assert.ok(!modalPlain.includes('report') && !modalPlain.includes('1 error'));
});

test('resolveBugReportActiveContext prioritizes unfiled errors, then active warn/error notice, then existing item/doctor/general context', () => {
  const claude = { id: 'claude', name: 'Claude Code', itemKind: 'cli' };
  const docFinding = { key: 'd1', kind: 'config-syntax', severity: 'error', title: 'Bad JSON' };
  const baseState = {
    notice: null,
    noticeHistory: [],
    errorInboxUnfiled: 0,
    doctorDiagnostics: { summary: { total: 1, errors: 1, warnings: 0, info: 0 }, items: [docFinding] },
  };

  // 1. Active warn notice + unfiled recorded error -> view: 'errors', underlying context stays 'item'
  const r1 = resolveBugReportActiveContext({
    state: { ...baseState, notice: { level: 'warn', text: 'Automatic backup is partial' }, errorInboxUnfiled: 1 },
    tid: 'installed',
    activeItem: claude,
    extraOpts: { includeDiagnostics: true },
    errorInbox: { entries: [{ id: 'abc', state: 'new' }], unfiled: 1 },
    unisolatedTestRunner: false,
  });
  assert.equal(r1.bugOpts.view, 'errors');
  assert.equal(r1.bugOpts.contextKind, 'item');
  assert.equal(r1.bugOpts.item, claude);
  assert.equal(r1.syncedUnfiled, 1);

  // 2. Dismissed notice + unfiled recorded error -> view: 'errors', underlying context stays 'item'
  const r2 = resolveBugReportActiveContext({
    state: { ...baseState, errorInboxUnfiled: 2 },
    tid: 'installed',
    activeItem: claude,
    extraOpts: { includeDiagnostics: true },
    errorInbox: { entries: [{ id: 'a', state: 'new' }, { id: 'b', state: 'new' }], unfiled: 2 },
    unisolatedTestRunner: false,
  });
  assert.equal(r2.bugOpts.view, 'errors');
  assert.equal(r2.bugOpts.contextKind, 'item');

  // 3. Non-journaled active warn notice (unfiled === 0) -> contextKind: 'notice', view: 'report', active notice first
  const r3 = resolveBugReportActiveContext({
    state: {
      ...baseState,
      notice: { level: 'warn', text: 'Non-journaled warning' },
      noticeHistory: [{ level: 'error', text: 'Older unrelated error', ts: 1 }],
    },
    tid: 'installed',
    activeItem: claude,
    extraOpts: { includeDiagnostics: true },
    errorInbox: { entries: [], unfiled: 0 },
    unisolatedTestRunner: false,
  });
  assert.equal(r3.bugOpts.view, 'report');
  assert.equal(r3.bugOpts.contextKind, 'notice');
  assert.equal(r3.bugOpts.noticeHistory[0].text, 'Non-journaled warning');
  assert.equal(r3.bugOpts.noticeHistory[1].text, 'Older unrelated error');

  // 3b. Non-journaled active error notice (unfiled === 0) -> contextKind: 'notice', view: 'report'
  const r3b = resolveBugReportActiveContext({
    state: { ...baseState, notice: { level: 'error', text: 'Non-journaled error notice' } },
    tid: 'installed',
    activeItem: claude,
    extraOpts: { includeDiagnostics: true },
    errorInbox: { entries: [], unfiled: 0 },
    unisolatedTestRunner: false,
  });
  assert.equal(r3b.bugOpts.view, 'report');
  assert.equal(r3b.bugOpts.contextKind, 'notice');
  assert.equal(r3b.bugOpts.noticeHistory[0].level, 'error');
  assert.equal(r3b.bugOpts.noticeHistory[0].text, 'Non-journaled error notice');

  // 4. Info/ok notice with 0 unfiled -> preserves item context
  const r4 = resolveBugReportActiveContext({
    state: { ...baseState, notice: { level: 'ok', text: 'All good' } },
    tid: 'installed',
    activeItem: claude,
    extraOpts: { includeDiagnostics: true },
    errorInbox: { entries: [], unfiled: 0 },
    unisolatedTestRunner: false,
  });
  assert.equal(r4.bugOpts.contextKind, 'item');
  assert.equal(r4.bugOpts.view, undefined);

  // 5. Doctor tab with no notice or unfiled error -> preserves doctor context
  const r5 = resolveBugReportActiveContext({
    state: baseState,
    tid: 'doctor',
    activeItem: docFinding,
    extraOpts: { includeDiagnostics: true },
    errorInbox: { entries: [], unfiled: 0 },
    unisolatedTestRunner: false,
  });
  assert.equal(r5.bugOpts.contextKind, 'doctor');
  assert.equal(r5.bugOpts.view, undefined);

  // 6. Explicit diagnosticScope: 'full' (Command Palette) is not hijacked to Recorded Errors
  const r6 = resolveBugReportActiveContext({
    state: { ...baseState, errorInboxUnfiled: 1 },
    tid: 'installed',
    activeItem: claude,
    extraOpts: { includeDiagnostics: true, diagnosticScope: 'full' },
    errorInbox: { entries: [{ id: 'a', state: 'new' }], unfiled: 1 },
    unisolatedTestRunner: false,
  });
  assert.equal(r6.bugOpts.view, undefined);
  assert.equal(r6.bugOpts.contextKind, 'item');
  assert.equal(r6.bugOpts.diagnosticScope, 'full');
});

test('TUI ! keypress with active backup warn notice + unfiled error lands on Recorded Errors and Tab toggles cleanly', async () => {
  resetJournal();
  const backupErr = Object.assign(new Error('Automatic backup is partial: 447 item(s) not captured'), { code: 'EBACKUP' });
  journal.recordError(backupErr, { configDir: PROCESS_CONFIG, kind: 'tui-toast', source: 'tui' });

  const tty = createFakeTty(120, 34);
  const ctl = await runTui({
    stdin: /** @type {any} */ (tty.stdin),
    stdout: /** @type {any} */ (tty.stdout),
    env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    signalTarget: /** @type {any} */ (tty.signalTarget),
    exitFn: tty.exitFn,
    skipInitialRefresh: true,
    escapeCodeTimeout: 20,
    initialState: {
      welcomeModal: null,
      loading: false,
      config: { ...DEFAULT_CONFIG, viewMode: 'full', bugReportEnabled: true, welcomeSeenVersion: '9.9.9' },
      harnesses: [
        { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.0.0', source: 'npm', health: 'ok' },
      ],
      notice: { level: 'warn', text: 'Automatic backup is partial: 447 item(s) not captured' },
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', bugReportEnabled: true, welcomeSeenVersion: '9.9.9' }),
      checkGhCliAvailability: async () => ({ available: true, authenticated: true, ghCmd: 'gh' }),
    },
  });

  try {
    ctl.render();
    const initialScreen = tty.output();
    assert.match(initialScreen, /NOTE:/);
    assert.match(initialScreen, /(?:\[!\]|!)\s+1 error\b/);

    // Press `!` while active warn notice + unfiled error exist -> opens directly on Recorded Errors (`view: 'errors'`)
    await sendKey(tty.stdin, '!', 60);
    assert.ok(await waitFor(() => Boolean(ctl.state.bugReportModal)), 'Bug report modal must open');
    assert.equal(ctl.state.bugReportModal.view, 'errors');
    assert.equal(ctl.state.bugReportModal.errorInbox.entries.length, 1);
    assert.equal(ctl.state.bugReportModal.errorInbox.unfiled, 1);
    assert.equal(ctl.state.bugReportModal.contextKind, 'item');

    // Tab toggles cleanly to the selected-item Bug Report Preview (`Claude Code`) and back to Recorded Errors
    await sendKey(tty.stdin, '\t', 40);
    assert.equal(ctl.state.bugReportModal.view, 'report');
    assert.equal(ctl.state.bugReportModal.contextKind, 'item');
    assert.match(ctl.state.bugReportModal.title, /Claude Code/);

    await sendKey(tty.stdin, '\t', 40);
    assert.equal(ctl.state.bugReportModal.view, 'errors');

    // Close modal, dismiss footer notice, then press `!` from the `! 1 new error` hint -> still lands on Recorded Errors
    await sendKey(tty.stdin, '\x1b', 80);
    assert.equal(await waitFor(() => ctl.state.bugReportModal === null), true, 'Esc must close bug report modal');
    await sendKey(tty.stdin, '\x1b', 80);
    assert.equal(await waitFor(() => ctl.state.notice === null), true, 'Esc must dismiss footer notice');

    await sendKey(tty.stdin, '!', 60);
    assert.ok(await waitFor(() => Boolean(ctl.state.bugReportModal)), 'Bug report modal must reopen');
    assert.equal(ctl.state.bugReportModal.view, 'errors');
    assert.equal(ctl.state.bugReportModal.contextKind, 'item');
  } finally {
    await ctl?.exit?.(0);
    resetJournal();
  }
});

test('TUI ! keypress with non-journaled warn notice pre-fills redacted notice report; item and doctor ! behavior stay intact when clear', async () => {
  resetJournal();
  const fakeToken = ['ghp', 'x'.repeat(36)].join('_');
  const sensitivePath = path.join(ISOLATED_HOME, '.config', 'secret.json');
  const rawNotice = `Background sync warning for ${sensitivePath} token=${fakeToken}`;

  const tty = createFakeTty(120, 34);
  const ctl = await runTui({
    stdin: /** @type {any} */ (tty.stdin),
    stdout: /** @type {any} */ (tty.stdout),
    env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    signalTarget: /** @type {any} */ (tty.signalTarget),
    exitFn: tty.exitFn,
    skipInitialRefresh: true,
    escapeCodeTimeout: 20,
    initialState: {
      welcomeModal: null,
      loading: false,
      config: { ...DEFAULT_CONFIG, viewMode: 'full', bugReportEnabled: true, welcomeSeenVersion: '9.9.9' },
      harnesses: [
        { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.0.0', source: 'npm', health: 'ok' },
      ],
      doctorDiagnostics: {
        summary: { total: 1, errors: 1, warnings: 0, info: 0 },
        items: [{ key: 'doc-1', kind: 'config-syntax', severity: 'error', title: 'Invalid settings.json', detail: 'Line 2' }],
      },
      notice: { level: 'warn', text: rawNotice },
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', bugReportEnabled: true, welcomeSeenVersion: '9.9.9' }),
      checkGhCliAvailability: async () => ({ available: true, authenticated: true, ghCmd: 'gh' }),
    },
  });

  try {
    ctl.render();
    assert.match(tty.output(), /(?:\[!\]|!)\s+report\b/);

    // 1. Active non-journaled warn notice -> pre-fills redacted `notice` context
    await sendKey(tty.stdin, '!', 60);
    assert.ok(await waitFor(() => Boolean(ctl.state.bugReportModal)), 'Bug report modal must open for notice');
    assert.equal(ctl.state.bugReportModal.view, 'report');
    assert.equal(ctl.state.bugReportModal.contextKind, 'notice');
    assert.match(ctl.state.bugReportModal.title, /Background sync warning/);
    assert.match(ctl.state.bugReportModal.body, /\[REDACTED\]/);
    assert.ok(!ctl.state.bugReportModal.title.includes(fakeToken), 'title must not leak token');
    assert.ok(!ctl.state.bugReportModal.body.includes(fakeToken), 'body must not leak token');
    assert.ok(!ctl.state.bugReportModal.body.includes(ISOLATED_HOME), 'body must not leak raw home path');

    // Tab still toggles to Recorded Errors and back
    await sendKey(tty.stdin, '\t', 40);
    assert.equal(ctl.state.bugReportModal.view, 'errors');
    await sendKey(tty.stdin, '\t', 40);
    assert.equal(ctl.state.bugReportModal.view, 'report');

    // Close modal and dismiss notice
    await sendKey(tty.stdin, '\x1b', 80);
    assert.equal(await waitFor(() => ctl.state.bugReportModal === null), true, 'Esc must close notice bug report modal');
    await sendKey(tty.stdin, '\x1b', 80);
    assert.equal(await waitFor(() => ctl.state.notice === null), true, 'Esc must dismiss footer notice');

    // 2. No active notice, no unfiled errors -> Installed tab `!` opens selected item (`Claude Code`)
    await sendKey(tty.stdin, '!', 60);
    assert.ok(await waitFor(() => Boolean(ctl.state.bugReportModal)), 'Bug report modal must open for item');
    assert.equal(ctl.state.bugReportModal.view, 'report');
    assert.equal(ctl.state.bugReportModal.contextKind, 'item');
    assert.match(ctl.state.bugReportModal.title, /Claude Code/);
    await sendKey(tty.stdin, '\x1b', 80);
    assert.equal(await waitFor(() => ctl.state.bugReportModal === null), true, 'Esc must close item bug report modal');

    // 3. No active notice, no unfiled errors -> Doctor tab `!` opens doctor finding
    await sendKey(tty.stdin, '3', 40); // Doctor tab in full view (1=Installed, 2=Discover, 3=Doctor)
    await sendKey(tty.stdin, '!', 60);
    assert.ok(await waitFor(() => Boolean(ctl.state.bugReportModal)), 'Bug report modal must open for doctor');
    assert.equal(ctl.state.bugReportModal.view, 'report');
    assert.equal(ctl.state.bugReportModal.contextKind, 'doctor');
    assert.match(ctl.state.bugReportModal.title, /Invalid settings\.json/);
  } finally {
    await ctl?.exit?.(0);
    resetJournal();
  }
});
});

// #691: minor TUI polish from v2.13.0 pre-release tui-design audit.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SAVED_ENV = {
  COLORTERM: process.env.COLORTERM,
  NO_COLOR: process.env.NO_COLOR,
  HM_NO_COLOR: process.env.HM_NO_COLOR,
};
process.env.COLORTERM = 'truecolor';
delete process.env.NO_COLOR;
delete process.env.HM_NO_COLOR;

const {
  compositeCenteredOverlay,
  dimBackdropLine,
  getIconMode,
  getTheme,
  isColorEnabled,
  renderBox,
  setColorEnabled,
  setIconMode,
  setTheme,
  stripAnsi,
  visibleLength,
} = await import('../../src/ansi.js');
const { checkFooterBudget } = await import('../../scripts/lib/ux-invariants.mjs');
const { reloadThemes } = await import('../../src/themes.js');
const { buildConfirmModal } = await import('../../src/tui/modals.js');
const { buildSkillDriftModal, SKILL_DRIFT_OPTIONS } = await import('../../src/tui/skill-drift.js');
const { handleSkillDriftModalKeypress } = await import('../../src/tui/keypress/skill-drift-modal.js');
const { handleConfirmModalKeypress } = await import('../../src/tui/keypress/list-modals.js');
const { createMouseHandler } = await import('../../src/tui/mouse.js');
const { createSkillDriftActions } = await import('../../src/tui/actions/skill-drift.js');
const { createUninstallActions } = await import('../../src/tui/actions/uninstall.js');
const { createInstallActions, mergeBatchHarnessToggles } = await import('../../src/tui/actions/install.js');
const { createInitialTuiState } = await import('../../src/tui/state.js');
const { buildHelpOverlay, renderFrame } = await import('../../src/tui/render.js');

after(() => {
  reloadThemes();
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function withUi({ color = true, icons = 'unicode', theme = null } = {}, fn) {
  const prev = [isColorEnabled(), getIconMode(), getTheme().id];
  const restore = () => {
    setColorEnabled(prev[0]);
    setIconMode(prev[1]);
    setTheme(prev[2]);
  };
  setColorEnabled(color);
  setIconMode(icons);
  if (theme) setTheme(theme);
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function makeMouseCtx(state, actions = {}) {
  const runtime = { exited: false, lastHitMap: {}, lastCols: 100, lastRows: 30, lastClick: {} };
  let renders = 0;
  let lastFrame = '';
  const render = () => {
    renders++;
    lastFrame = renderFrame(state, runtime.lastCols, runtime.lastRows, runtime.lastHitMap);
    return lastFrame;
  };
  const handler = createMouseHandler({
    state,
    runtime,
    services: { loadConfig: () => state.config },
    core: {
      stdout: { rows: runtime.lastRows },
      isSmallTerminal: () => false,
      persistConfig: () => ({ ok: true }),
      resetTabSelection: () => {},
      getActiveSelectionIdx: () => 0,
      setSelection: () => {},
      selectVisibleTab: () => {},
      applyConfigState: () => {},
      render,
    },
    actions,
    actionMenu: { openActionMenu: () => {}, confirmDedupeSelection: () => {} },
  });
  return { runtime, handler, render, getRenders: () => renders, getLastFrame: () => lastFrame };
}

function makeDriftItem(copies) {
  const copyHashes = copies.map((c, i) => ({
    path: c.path || `/opt/skills/s${i}/demo/SKILL.md`,
    realPath: c.path || `/opt/skills/s${i}/demo/SKILL.md`,
    scope: c.scope || `Scope ${i}`,
    hash: c.hash || `h${i}`,
    version: c.version ?? '1.0.0',
    lockSource: c.lock ? 'owner/pack' : undefined,
    isSymlink: Boolean(c.isSymlink),
    isDanglingSymlink: Boolean(c.isDanglingSymlink),
  }));
  return {
    kind: 'skill-override',
    title: 'Skill demo',
    skill: { name: 'demo', scopes: copyHashes.map((c) => c.scope), paths: copyHashes.map((c) => c.path), copyHashes },
    path: copyHashes[0]?.path || null,
  };
}

// ── 1. Confirm modal checkboxes mouse click hit-map parity ───────────────────────────────────────

test('#691(1): confirm modal toggles populate hitMap and mouse clicks flip checkboxes (single-line, wrapped, scrolled)', async () => {
  await withUi({ color: true, icons: 'unicode' }, async () => {
    let confirmed = null;
    const state = createInitialTuiState({ loading: false });
    state.mouseEnabled = true;
    state.confirm = {
      title: 'Install MCP Server',
      lines: ['Select target harnesses:'],
      toggles: [
        { id: 'claude', label: 'Claude Code', note: '~/.claude.json', checked: true },
        { id: 'codex', label: `Codex ${'very-long-config-segment-'.repeat(2)}`, note: 'codex-tail', checked: false },
      ],
      onConfirm: async (payload) => {
        confirmed = payload;
      },
    };
    const { runtime, handler, render, getLastFrame } = makeMouseCtx(state);
    runtime.lastCols = 60;
    runtime.lastRows = 18;
    render();

    const frameRows = getLastFrame().split('\n').map(stripAnsi);
    const claudeScreenRow = frameRows.findIndex((l) => l.includes('Claude Code')) + 1;
    const codexStartScreenRow = frameRows.findIndex((l) => l.includes('Codex ')) + 1;
    const codexWrapScreenRow = frameRows.findIndex((l) => l.includes('codex-tail')) + 1;
    assert.ok(claudeScreenRow > 0 && codexStartScreenRow > 0 && codexWrapScreenRow > codexStartScreenRow);

    assert.equal(runtime.lastHitMap.modalItems.length, 2, 'both toggle rows must be mapped');
    const [first, second] = runtime.lastHitMap.modalItems;
    assert.equal(first.rowStart, claudeScreenRow, 'first toggle hit row must match rendered Claude Code row');
    assert.equal(second.rowStart, codexStartScreenRow, 'second toggle hit start must match rendered Codex row');
    assert.equal(second.rowEnd, codexWrapScreenRow, 'second toggle hit end must cover wrapped Codex continuation');

    // Click actual rendered Claude Code row -> unchecks Claude Code without confirming
    await handler({ btn: 0, col: first.startCol, row: claudeScreenRow });
    assert.equal(state.confirm.toggles[0].checked, false);
    assert.equal(confirmed, null);

    // Click actual rendered continuation line of wrapped Codex row -> checks Codex
    await handler({ btn: 0, col: second.startCol + 2, row: codexWrapScreenRow });
    assert.equal(state.confirm.toggles[1].checked, true);
    assert.equal(confirmed, null);

    // Confirm button click still passes updated toggles
    const cb = runtime.lastHitMap.confirmBtns;
    await handler({ btn: 0, col: cb.yesStart, row: cb.row });
    assert.equal(state.confirm, null);
    assert.deepEqual(
      confirmed.toggles.map((t) => [t.id, t.checked]),
      [
        ['claude', false],
        ['codex', true],
      ]
    );
  });
});

test('#691(1): scrolled confirm modal maps only visible toggle rows at their scrolled screen positions', async () => {
  const state = createInitialTuiState({ loading: false });
  state.mouseEnabled = true;
  state.confirm = {
    title: 'Long Confirm',
    scrollOffset: 0,
    lines: Array.from({ length: 16 }, (_, i) => `Body line ${i + 1}`),
    toggles: [
      { id: 'h1', label: 'Harness One', checked: true },
      { id: 'h2', label: 'Harness Two', checked: true },
    ],
    onConfirm: async () => {},
  };
  const { runtime, handler, render, getLastFrame } = makeMouseCtx(state);
  runtime.lastCols = 70;
  runtime.lastRows = 18;
  render();
  assert.equal(runtime.lastHitMap.modalItems.length, 0, 'off-screen toggles below fold must not register hits');
  assert.ok(runtime.lastHitMap.confirmMaxScroll > 0);

  // Scroll to bottom so both toggles come into view and click the actual rendered screen row of Harness Two
  state.confirm.scrollOffset = runtime.lastHitMap.confirmMaxScroll;
  render();
  const scrolledRows = getLastFrame().split('\n').map(stripAnsi);
  const h2ScreenRow = scrolledRows.findIndex((l) => l.includes('Harness Two')) + 1;
  assert.ok(h2ScreenRow > 0, 'Harness Two must be visible after scrolling');
  assert.equal(runtime.lastHitMap.modalItems.length, 2, 'scrolled-in toggles must register hits');
  const h2Hit = runtime.lastHitMap.modalItems[1];
  assert.equal(h2Hit.rowStart, h2ScreenRow, 'hitMap rowStart must match rendered Harness Two row');
  await handler({ btn: 0, col: h2Hit.startCol, row: h2ScreenRow });
  assert.equal(state.confirm.toggles[1].checked, false);
});

// ── 2. Resolve Skill Drift wide Unicode column alignment ─────────────────────────────────────────

test('#691(2): Resolve Skill Drift aligns columns on wide Unicode scopes and versions using padRight(truncateVisible(...))', () => {
  withUi({ color: false, icons: 'unicode' }, () => {
    const item = makeDriftItem([
      { path: '/opt/skills/a/demo/SKILL.md', scope: 'Universal (~/.agents)', version: '2.0.0', lock: true },
      { path: '/opt/skills/b/demo/SKILL.md', scope: '工具箱', version: '版本1.0', lock: false, isSymlink: true },
      { path: '/opt/skills/c/demo/SKILL.md', scope: '日本語とても長いスコープ名', version: '長いバージョン文字列1234', lock: false },
    ]);
    const { lines } = buildSkillDriftModal({ item, selected: 0, scroll: 0 }, 78, 24);
    const plain = lines.map(stripAnsi);
    const linkCols = [];
    for (const line of plain) {
      const m = line.match(/\b(dir|symlink|junction)\b/);
      if (m) linkCols.push(visibleLength(line.slice(0, m.index)));
    }
    assert.equal(linkCols.length, 3, `expected 3 copy rows, got:\n${plain.join('\n')}`);
    assert.equal(new Set(linkCols).size, 1, `linkType column must align across wide Unicode rows, got [${linkCols.join(', ')}]`);
    for (const line of lines) {
      assert.equal(visibleLength(line), 78, `every box line must stay exact width 78`);
    }
  });
});

// ── 3. Resolve Skill Drift selected row uses paintSelectedRow ────────────────────────────────────

test('#691(3): Resolve Skill Drift uses paintSelectedRow (reverse-video under NO_COLOR, selBg + pointer with color)', () => {
  const item = makeDriftItem([{ path: '/opt/skills/a/demo/SKILL.md', scope: 'agents', version: '1.0.0' }]);
  withUi({ color: false, icons: 'unicode' }, () => {
    const { lines, firstOptionOffset } = buildSkillDriftModal({ item, selected: 1, scroll: 0 }, 78, 22);
    const unselectedRow = lines[firstOptionOffset];
    const selectedRow = lines[firstOptionOffset + 1];
    assert.equal(unselectedRow.includes('\x1b[7m'), false, 'unselected row must not use reverse-video');
    assert.ok(selectedRow.includes('\x1b[7m') && selectedRow.includes('\x1b[27m'), 'selected row must use reverse-video under NO_COLOR');
    assert.ok(stripAnsi(selectedRow).includes('▸'), 'unicode mode uses icons.pointer');
  });
  withUi({ color: true, icons: 'unicode', theme: 'catppuccin-mocha' }, () => {
    const { lines, firstOptionOffset } = buildSkillDriftModal({ item, selected: 0, scroll: 0 }, 78, 22);
    const selectedRow = lines[firstOptionOffset];
    assert.ok(selectedRow.includes('\x1b[48;2;'), 'color mode paints selection background across selected row');
    assert.ok(stripAnsi(selectedRow).includes('▸'), 'color unicode mode uses icons.pointer');
  });
});

// ── 4. Resolve Skill Drift keys, footer hints, outside-click dismiss, hitMap reset ───────────────

test('#691(4): Skill Drift keeps two footer actions with and without scrolling', () => {
  for (const icons of ['unicode', 'ascii']) {
    withUi({ color: icons === 'unicode', icons }, () => {
      for (const [w, h] of [[60, 18], [110, 32]]) {
        for (const copies of [1, 20]) {
          const state = createInitialTuiState({ loading: false });
          const item = makeDriftItem(Array.from({ length: copies }, () => ({})));
          state.skillDriftModal = { item, selected: 0, scroll: 0 };
          const frame = stripAnsi(renderFrame(state, w, h, {}));
          const { footerItems, footerLine } = checkFooterBudget(frame, { isModal: true });
          assert.equal(footerItems, 2, `${icons} ${w}x${h}: ${footerLine}`);
          assert.match(footerLine, /Enter.*Space.*run.*Esc.*q.*Close/);
          assert.match(frame, /Tab.*select/);
          assert.equal(frame.includes('PgUp/PgDn'), copies > 1);
        }
      }
    });
  }
});

test('#691(4): Resolve Skill Drift handles Space, Tab, Shift+Tab, Home, End, strict-case q, outside-click, and hitMap reset', async () => {
  const item = makeDriftItem(
    Array.from({ length: 10 }, (_, i) => ({
      path: `/opt/skills/s${i}/demo/SKILL.md`,
      scope: `Scope ${i}`,
      version: `1.0.${i}`,
    }))
  );
  const ran = [];
  let renders = 0;
  const state = createInitialTuiState({ loading: false });
  state.mouseEnabled = true;
  state.skillDriftModal = { item, selected: 0, scroll: 0 };
  const runtime = { lastHitMap: { skillDriftMaxScroll: 5 } };
  const ctx = {
    state,
    runtime,
    core: { render: () => renders++ },
    actions: { runSkillDriftOption: async (id) => ran.push(id) },
  };

  // Tab wraps forward; Shift+Tab wraps backward
  await handleSkillDriftModalKeypress(ctx, '\t', { name: 'tab', shift: false });
  assert.equal(state.skillDriftModal.selected, 1);
  await handleSkillDriftModalKeypress(ctx, '', { name: 'tab', shift: true });
  assert.equal(state.skillDriftModal.selected, 0);
  await handleSkillDriftModalKeypress(ctx, '', { name: 'tab', shift: true });
  assert.equal(state.skillDriftModal.selected, SKILL_DRIFT_OPTIONS.length - 1);
  await handleSkillDriftModalKeypress(ctx, '\t', { name: 'tab', shift: false });
  assert.equal(state.skillDriftModal.selected, 0);

  // End and Home jump to bounds
  await handleSkillDriftModalKeypress(ctx, '', { name: 'end' });
  assert.equal(state.skillDriftModal.selected, SKILL_DRIFT_OPTIONS.length - 1);
  await handleSkillDriftModalKeypress(ctx, '', { name: 'home' });
  assert.equal(state.skillDriftModal.selected, 0);

  // Space activates selected option
  await handleSkillDriftModalKeypress(ctx, ' ', { name: 'space' });
  assert.deepEqual(ran, ['link']);

  // Strict-case per #1022: uppercase Q does not cancel, lowercase q does
  await handleSkillDriftModalKeypress(ctx, 'Q', { name: 'q', shift: true });
  assert.deepEqual(ran, ['link']);
  await handleSkillDriftModalKeypress(ctx, 'q', { name: 'q', shift: false });
  assert.deepEqual(ran, ['link', 'cancel']);

  // Outside-click dismisses, inside non-option click keeps open, and frame-start resets hitMap
  const mState = createInitialTuiState({ loading: false });
  mState.mouseEnabled = true;
  const driftActions = createSkillDriftActions({
    state: mState,
    runtime: {},
    services: {},
    core: { setNotice: () => {}, render: () => {} },
    actions: {},
  });
  driftActions.openSkillDriftModal(item);
  const { runtime: mRuntime, handler, render } = makeMouseCtx(mState, driftActions);
  mRuntime.lastCols = 80;
  mRuntime.lastRows = 18;
  render();
  assert.ok(mRuntime.lastHitMap.skillDriftMaxScroll > 0, 'scrollable drift modal sets skillDriftMaxScroll');
  assert.ok(mRuntime.lastHitMap.skillDriftBounds, 'drift modal populates skillDriftBounds');

  // Inside modal header (not an option row) -> stays open
  const sb = mRuntime.lastHitMap.skillDriftBounds;
  await handler({ btn: 0, col: sb.startCol + 2, row: sb.startRow });
  assert.ok(mState.skillDriftModal, 'clicking inside modal frame must not dismiss it');

  // Outside modal -> dismisses via cancel
  await handler({ btn: 0, col: 1, row: sb.startRow });
  assert.equal(mState.skillDriftModal, null, 'clicking outside skillDriftBounds must dismiss the modal');

  // Frame-start reset clears skillDriftMaxScroll & skillDriftBounds on next normal AND small-terminal frames
  render();
  assert.equal(mRuntime.lastHitMap.skillDriftMaxScroll, 0);
  assert.equal(mRuntime.lastHitMap.skillDriftBounds, null);

  mRuntime.lastHitMap.skillDriftMaxScroll = 9;
  mRuntime.lastHitMap.skillDriftBounds = { startCol: 1, endCol: 10, startRow: 1, endRow: 10 };
  renderFrame(mState, 50, 14, mRuntime.lastHitMap);
  assert.equal(mRuntime.lastHitMap.skillDriftMaxScroll, 0, 'small-terminal frame must reset skillDriftMaxScroll');
  assert.equal(mRuntime.lastHitMap.skillDriftBounds, null, 'small-terminal frame must reset skillDriftBounds');
});

// ── 5. Uninstall modal preserves state.confirm on mismatch & guards rapid double-X ───────────────

test('#691(5): uninstall modal preserves toggle selections on validation mismatch (keyboard & mouse) and guards rapid double-X', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-uninstall-691-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { context7: { command: 'context7-mcp' } } }));
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '[mcp_servers.context7]\ncommand = "context7-mcp"\n');

  const rawRegistry = JSON.parse(fs.readFileSync(new URL('../../catalog/registry.json', import.meta.url), 'utf8'));
  const ctx7 = { ...rawRegistry.mcps.find((m) => m.id === 'mcp-context7'), discoverKind: 'mcp' };
  const state = createInitialTuiState({ loading: false });
  state.mouseEnabled = true;
  state.discoverCatalog = [ctx7];
  const notices = [];
  const uninstallCalls = [];
  let planCalls = 0;

  const services = {
    homeDir: home,
    loadConfig: () => state.config,
    uninstallPlanOpts: {
      resolveCommand: () => {
        planCalls++;
        return '/usr/local/lib/node_modules/@upstash/context7-mcp/bin/context7-mcp';
      },
      classify: () => 'npm',
    },
    uninstallCatalogItem: async (item, _onLine, opts) => {
      uninstallCalls.push({ id: item.id, opts });
      return { ok: true };
    },
  };
  const { runtime, handler, render } = makeMouseCtx(state);
  const core = {
    setNotice: (level, text) => notices.push({ level, text }),
    render,
    runInModal: async (_title, fn) => fn(() => {}, new AbortController().signal),
  };
  const { confirmUninstallItem } = createUninstallActions({ state, runtime, services, core, actions: {} });
  const row = { kind: 'mcp', name: 'context7', mcp: { name: 'context7' } };

  // Rapid double-X: second call while first is in flight is ignored
  await Promise.all([confirmUninstallItem(row), confirmUninstallItem(row)]);
  assert.ok(state.confirm, 'first X opens confirm modal');
  assert.equal(planCalls, 1, 'rapid double-X must not run planUninstall twice');

  // Another X while confirm is already open is a no-op
  const firstConfirmRef = state.confirm;
  await confirmUninstallItem(row);
  assert.equal(state.confirm, firstConfirmRef, 'X while confirm is open must keep existing modal');

  // Uncheck claude, leave codex + package checked -> keyboard 'y' fails validation and KEEPS state.confirm & toggle state
  state.confirm.toggles[0].checked = false;
  await handleConfirmModalKeypress({ state, runtime, core }, 'y', { name: 'y' });
  assert.equal(state.confirm, firstConfirmRef, 'keyboard mismatch must keep confirm modal open');
  assert.equal(state.confirm.toggles[0].checked, false, 'toggle selection must be preserved');
  assert.equal(uninstallCalls.length, 0);
  assert.match(notices.at(-1).text, /every harness/);

  // Mouse click on Confirm & Run with same mismatch ALSO keeps state.confirm open
  render();
  const cb = runtime.lastHitMap.confirmBtns;
  await handler({ btn: 0, col: cb.yesStart, row: cb.row });
  assert.equal(state.confirm, firstConfirmRef, 'mouse mismatch must keep confirm modal open');
  assert.equal(uninstallCalls.length, 0);

  // Uncheck everything -> info notice + keeps state.confirm open with all toggles unchecked
  for (const tg of state.confirm.toggles) tg.checked = false;
  await handleConfirmModalKeypress({ state, runtime, core }, 'y', { name: 'y' });
  assert.equal(state.confirm, firstConfirmRef, 'nothing-selected mismatch must keep confirm modal open');
  assert.equal(uninstallCalls.length, 0);
  assert.match(notices.at(-1).text, /Nothing selected/);

  // Re-check only codex (valid partial harness removal without package) -> closes state.confirm and executes uninstall
  state.confirm.toggles.find((x) => x.id === 'codex').checked = true;
  await handleConfirmModalKeypress({ state, runtime, core }, 'y', { name: 'y' });
  assert.equal(state.confirm, null, 'valid confirm must clear state.confirm');
  assert.equal(uninstallCalls.length, 1);
  assert.deepEqual(uninstallCalls[0].opts.harnessIds, ['codex']);
  assert.equal(uninstallCalls[0].opts.keepPackage, true);
});

// ── 6. Mixed MCP + Skill batch install picker capability tags ────────────────────────────────────

test('#691(6): mixed MCP + Skill batch install picker deduplicates harnesses with capability tags', () => {
  const mcp = [
    { id: 'claude', label: 'Claude Code', note: '~/.claude.json', checked: true },
    { id: 'windsurf', label: 'Windsurf', note: '~/.codeium/windsurf/mcp_config.json', checked: true },
  ];
  const skills = [
    { id: 'claude', label: 'Claude Code', note: '~/.claude/skills', checked: true },
    { id: 'opencode', label: 'OpenCode', note: '~/.config/opencode/skills', checked: true },
  ];

  // Mixed batch: tags shared harness as [MCP + Skills], single-capability harnesses as [MCP] / [Skills]
  const mixed = mergeBatchHarnessToggles(mcp, skills, true);
  assert.deepEqual(
    mixed.toggles.map((t) => [t.id, t.note]),
    [
      ['claude', '[MCP + Skills] ~/.claude.json'],
      ['windsurf', '[MCP] ~/.codeium/windsurf/mcp_config.json'],
      ['opencode', '[Skills] ~/.config/opencode/skills'],
    ]
  );

  // Single-kind batch: no redundant capability tag
  const mcpOnly = mergeBatchHarnessToggles(mcp, [], false);
  assert.deepEqual(
    mcpOnly.toggles.map((t) => [t.id, t.note]),
    [
      ['claude', '~/.claude.json'],
      ['windsurf', '~/.codeium/windsurf/mcp_config.json'],
    ]
  );
});

test('#691(6): confirmBatchInstallDiscover shows [MCP + Skills] in modal output for mixed batch', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-batch-691-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {} }));
  fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });

  const state = createInitialTuiState({ loading: false });
  state.harnesses = [{ id: 'claude', installed: true }];
  const actions = createInstallActions({
    state,
    runtime: {},
    services: { homeDir: home, installHarness: async () => ({ ok: true }) },
    core: {
      setNotice: () => {},
      render: () => {},
      runInModal: async (_t, fn) => fn(() => {}, new AbortController().signal),
      refreshAll: async () => {},
      getActiveSelectionIdx: () => 0,
    },
    actions: {},
  });

  actions.confirmBatchInstallDiscover([
    { id: 'mcp-demo', name: 'Demo MCP', discoverKind: 'mcp', mcpConfig: { serverName: 'demo', command: 'demo-mcp' }, defaultInstall: { label: 'npm i -g demo-mcp' } },
    { id: 'skill-demo', name: 'Demo Skill', discoverKind: 'skill', defaultInstall: { label: 'npx skills add owner/demo' } },
  ]);
  const claudeToggle = state.confirm.toggles.find((x) => x.id === 'claude');
  assert.ok(claudeToggle, 'Claude Code toggle must be present');
  assert.match(claudeToggle.note, /\[MCP \+ Skills\]/);
  const rendered = stripAnsi(buildConfirmModal(state.confirm, 80, 24).join('\n'));
  assert.ok(rendered.includes('[MCP + Skills]'), `rendered confirm modal must display [MCP + Skills]:\n${rendered}`);
});

// ── 7. Light-theme styleDimBackdrop uses theme muted/border instead of dark #5c6270 ──────────────

test('#691(7): light-theme dimBackdropLine uses theme muted/border instead of hardcoded dark #5c6270', (t) => {
  const DARK_DIM = '\x1b[38;2;92;98;112m';
  withUi({ color: true, icons: 'unicode', theme: 'catppuccin-latte' }, () => {
    const out = dimBackdropLine('Background line', 20);
    assert.equal(out.includes(DARK_DIM), false, 'catppuccin-latte must not use dark #5c6270 backdrop');
    assert.ok(out.includes('\x1b[38;2;140;143;161m'), 'catppuccin-latte must use theme muted RGB');
  });
  withUi({ color: true, icons: 'unicode', theme: 'gruvbox-light' }, () => {
    const out = dimBackdropLine('Background line', 20);
    assert.equal(out.includes(DARK_DIM), false, 'gruvbox-light must not use dark #5c6270 backdrop');
    assert.ok(out.includes('\x1b[38;2;146;131;116m'), 'gruvbox-light must use theme muted RGB');
  });
  withUi({ color: true, icons: 'unicode', theme: 'catppuccin-mocha' }, () => {
    const out = dimBackdropLine('Background line', 20);
    assert.ok(out.includes(DARK_DIM), 'dark themes keep dark backdrop RGB');
  });
  withUi({ color: true, icons: 'unicode', theme: 'system' }, () => {
    const out = dimBackdropLine('Background line', 20);
    assert.equal(/\x1b\[38;2;/.test(out), false, 'system theme must emit no truecolor backdrop');
    assert.ok(out.includes('\x1b[90m'));
  });
  withUi({ color: false, icons: 'unicode', theme: 'catppuccin-latte' }, () => {
    const out = dimBackdropLine('Background line', 20);
    assert.equal(out.includes('\x1b'), false, 'NO_COLOR must emit zero ANSI escapes');
  });

  // Custom light theme with dark muted falls back to light border
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-light-dim-691-'));
  t.after(() => {
    reloadThemes();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  fs.writeFileSync(
    path.join(tmpDir, 'border-light.json'),
    JSON.stringify({ id: 'border-light', name: 'Border Light', mode: 'light', palette: { text: '#222222', border: '#c8ccd4' } }),
    { mode: 0o600 }
  );
  reloadThemes({ themesDir: tmpDir });
  withUi({ color: true, icons: 'unicode', theme: 'border-light' }, () => {
    const out = dimBackdropLine('Background line', 20);
    assert.equal(out.includes(DARK_DIM), false);
    assert.ok(out.includes('\x1b[38;2;200;204;212m'), 'falls back to light border when muted is dark/omitted');
  });
});

// ── 8. No asymmetric bottom-only drop shadow under tightMargins at 60x18 ─────────────────────────

test('#691(8): compositeCenteredOverlay suppresses bottom-only shadow under tightMargins at 60x18', () => {
  const bg = Array.from({ length: 18 }, (_, i) => `row ${i} ${'.'.repeat(54)}`);
  for (const themeId of ['catppuccin-mocha', 'catppuccin-latte']) {
    withUi({ color: true, icons: 'unicode', theme: themeId }, () => {
      // Width 58 inside 60 => leftPad === 1 => tightMargins === true
      const tightModal = renderBox({ title: 'Tight', width: 58, height: 8, content: [' hello'], focused: true });
      const tightComp = compositeCenteredOverlay(bg, tightModal, 60, 18, { withMeta: true });
      const bottomRow = tightComp.lines[tightComp.topPad + tightComp.modalH];
      const rightRow = tightComp.lines[tightComp.topPad + 1];
      assert.equal(bottomRow.includes('\x1b[48;2;'), false, `${themeId}: tightMargins must not emit bottom-only shadow`);
      assert.equal(rightRow.includes('\x1b[48;2;'), false, `${themeId}: tightMargins must not emit right shadow`);

      // Width 44 inside 60 => leftPad === 8 => tightMargins === false => symmetric shadow on both edges
      const wideModal = renderBox({ title: 'Normal', width: 44, height: 8, content: [' hello'], focused: true });
      const wideComp = compositeCenteredOverlay(bg, wideModal, 60, 18, { withMeta: true });
      assert.ok(wideComp.lines[wideComp.topPad + wideComp.modalH].includes('\x1b[48;2;'), `${themeId}: normal modal keeps bottom shadow`);
      assert.ok(wideComp.lines[wideComp.topPad + 1].includes('\x1b[48;2;'), `${themeId}: normal modal keeps right shadow`);
    });
  }
});

// ── 9. Help overlay groups !/Ctrl+B alias cleanly under Bug+Diag (4 groups = 4 labels) ───────────

test('#691(9): help overlay groups !/Ctrl+B as a single Bug+Diag alias matching global.js', () => {
  withUi({ color: false, icons: 'unicode' }, () => {
    const plain = buildHelpOverlay(110, { viewMode: 'full' }, 32).map(stripAnsi);
    const row = plain.find((l) => l.includes('[Ctrl+U]') && l.includes('[Ctrl+B]'));
    assert.ok(row, 'expected Ctrl+U / Ctrl+B row in help overlay');
    assert.ok(row.includes('[!]/[Ctrl+B]'), `expected ! and Ctrl+B grouped as alias:\n${row}`);
    assert.ok(row.includes('Self-update / Bug+Diag / Help / Quit'), `expected 4 labels matching 4 key groups:\n${row}`);
  });
});

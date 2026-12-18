import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { stripAnsi, sliceVisible, visibleLength } from '../../src/ansi.js';
import { DEFAULT_CONFIG, normalizeConfig, getConfigValueCompletions } from '../../src/config.js';
import { createInitialTuiState, MODAL_PRECEDENCE } from '../../src/tui/state.js';
import { getDerivedStats } from '../../src/tui/derived.js';
import { createSystemActions } from '../../src/tui/actions/system.js';
import { createMouseHandler } from '../../src/tui/mouse.js';
import { InputController } from '../../src/tui/input-controller.js';
import { ScreenController } from '../../src/tui/screen-controller.js';
import { LifecycleController } from '../../src/tui/lifecycle-controller.js';
import { ConfigController } from '../../src/tui/config-controller.js';
import { MOUSE_OFF, MOUSE_CLICK, MOUSE_HOVER } from '../../src/tui/input.js';
import { renderFrame, buildTerminalRestoreSequence } from '../../src/tui/render.js';
import { canHover } from '../../src/tui/hover-controller.js';
import { resolveHoverTarget, describeHoverTarget } from '../../src/tui/hover.js';
import { createSettingsModalState, getVisibleSettingsRows, handleSettingsModalKey } from '../../src/tui/settings.js';

function mainState(overrides = {}) {
  return createInitialTuiState({
    config: normalizeConfig({ viewMode: 'full', hover: 'on', ui: { inspectorMode: 'popup' } }),
    harnesses: [
      { id: 'first', installed: true, name: 'First', updateStatus: 'up-to-date' },
      { id: 'second', installed: true, name: 'Second tool with a long 界 name that needs space', updateStatus: 'outdated' },
    ],
    ...overrides,
  });
}

test('SGR motion never enters modal routing, row selection, double-click, or Yes', async () => {
  for (const [prop] of [[null], ...MODAL_PRECEDENCE]) {
    const calls = [];
    const state = mainState();
    if (prop) state[prop] = { onConfirm: () => calls.push('confirm') };
    const map = {
      confirmBtns: { row: 7, yesStart: 4, yesEnd: 8 },
      rows: [{ idx: 1, row: 7, startCol: 2, endCol: 15 }],
    };
    const runtime = { lastClick: {}, get lastHitMap() { calls.push('hit'); return map; } };
    const handler = createMouseHandler({
      state, runtime, services: {}, actions: {},
      actionMenu: { openActionMenu: () => calls.push('menu') },
      core: { isSmallTerminal: () => false, render: () => calls.push('render'), setSelection: () => calls.push('select') },
    });
    for (const btn of [32, 32, 33, 34, 35, 36, 40, 48, 60, 96]) await handler({ btn, col: 5, row: 7 });
    assert.deepEqual(calls, [], prop || 'main');
    assert.deepEqual(runtime.lastClick, {});
    if (!prop || prop === 'confirm') {
      await handler({ btn: 0, col: 5, row: 7 });
      assert.ok(calls.includes(prop ? 'confirm' : 'select'), 'real left clicks still work');
    }
  }
});

test('hover is opt-in, cycles and resets in Appearance, and completes on the CLI', () => {
  assert.equal(DEFAULT_CONFIG.hover, 'off');
  assert.deepEqual(getConfigValueCompletions('hover'), ['off', 'auto', 'on']);
  for (const bad of [true, 1, 'yes', 'ON', {}, null]) assert.equal(normalizeConfig({ hover: bad }).hover, 'off');
  const sm = createSettingsModalState(normalizeConfig({}));
  Object.assign(sm, { searchQuery: 'hover', focusPane: 'items', selected: 0 });
  assert.equal(getVisibleSettingsRows(sm)[0].key, 'hover');
  const patches = [];
  for (const name of ['right', 'right', 'backspace']) {
    handleSettingsModalKey(sm, '', { name }, { onSavePatch: patch => patches.push(patch) });
  }
  assert.deepEqual(patches, [{ hover: 'auto' }, { hover: 'on' }, { hover: 'off' }]);
});

test('local Windows, macOS, Linux, WSL and tmux terminals respect hard and auto-only guards', () => {
  for (const env of [{ WT_SESSION: 'test' }, { TERM_PROGRAM: 'Apple_Terminal' }, { TERM: 'xterm' },
    { WSL_DISTRO_NAME: 'test' }, { TMUX: 'test' }]) {
    const session = { stdin: { isTTY: true }, stdout: { isTTY: true }, env, state: mainState() };
    for (const hover of ['off', 'auto', 'on']) {
      session.state = mainState({ config: normalizeConfig({ hover }) });
      assert.equal(canHover(session), hover !== 'off');
      for (const ssh of [{ SSH_TTY: 'tty' }, { SSH_CONNECTION: 'connection' }]) {
        assert.equal(canHover({ ...session, env: { ...env, ...ssh } }), hover === 'on');
      }
      session.state.effectiveUi.reducedMotion = true;
      assert.equal(canHover(session), hover === 'on');
      session.state.effectiveUi.reducedMotion = false;
      for (const patch of [{ stdin: {} }, { stdout: {} }, { env: { TERM: 'dumb' } }, { remoteRequested: true },
        { state: { ...session.state, remoteControl: { enabled: true } } },
        { state: { ...session.state, mouseEnabled: false } },
        { state: { ...session.state, config: { mouse: false, hover } } }]) {
        assert.equal(canHover({ ...session, ...patch }), false);
      }
    }
  }
});

function draw(state, width = 110, hoverId = null) {
  const map = { hoverId };
  const lines = renderFrame(state, width, 18, map).split('\n');
  assert.equal(lines.length, 18);
  for (const line of lines) assert.equal(visibleLength(line), width);
  return { map, lines, footer: stripAnsi(lines.at(-1)).trim() };
}

function cellText(lines, target) {
  return stripAnsi(sliceVisible(lines[target.row - 1], target.startCol - 1, target.endCol)).trim();
}

test('cell bounds, stable IDs, clipped Unicode names and footer priority at 60x18 and wide sizes', () => {
  for (const width of [60, 80, 110, 160]) {
    const state = mainState({ renderWin: true, wslInfo: { available: true, distros: [] },
      processInfo: { totalAiRamBytes: 1024 ** 3, totalHostBytes: 8 * 1024 ** 3 } });
    const { lines, map } = draw(state, width);
    const targets = map.hoverTargets;
    for (const prefix of ['chip:updates', 'chip:doctor', 'filter:', 'sort:']) {
      assert.ok(targets.some(t => t.id.startsWith(prefix)), prefix + ' at ' + width);
    }
    if (width >= 160) for (const id of ['chip:wsl', 'chip:ram']) assert.ok(targets.some(t => t.id === id));
    for (const t of targets) {
      assert.equal(resolveHoverTarget(map, t.startCol, t.row), t);
      assert.equal(resolveHoverTarget(map, t.endCol, t.row), t);
      assert.notEqual(resolveHoverTarget(map, t.endCol + 1, t.row), t);
      assert.ok(cellText(lines, t), t.id);
      assert.ok(describeHoverTarget(t, state));
    }
    const name = targets.find(t => t.id.endsWith(':name'));
    assert.match(cellText(lines, name), /Second/);
    const status = targets.find(t => t.id.endsWith(':status') && t.row === name.row);
    assert.match(cellText(lines, status), /(?:by hand|manual update)$/);
    assert.match(describeHoverTarget(status, state), /Update it outside hm/);
    const painted = draw(state, width, name.id);
    assert.match(painted.lines[name.row - 1], /\x1b\[4m/);
    assert.ok(painted.footer.endsWith(state.harnesses[1].name));
    if (width >= 110) assert.match(painted.footer, /actions/);
    assert.ok(draw({ ...state, statusMessage: 'Sort: Name' }, width, name.id).footer.endsWith(state.harnesses[1].name));
    assert.equal(draw({ ...state, busy: true, statusMessage: 'Busy' }, width, name.id).footer.includes('Second'), false);
    assert.match(draw({ ...state, notice: { level: 'error', text: 'Failed' } }, width, name.id).footer, /Failed/);
    state.harnesses.reverse();
    assert.equal(draw(state, width).map.hoverTargets.find(t => t.id.endsWith(':name')).id, name.id);
  }
});

test('Doctor uses fitted columns for all tiers and redacts before truncation or serialization', () => {
  const items = ['safe-auto', 'confirm-with-diff', 'manual-guided'].map((fixTier, i) => ({
    id: 'check-' + i, kind: 'repair', severity: 'error', fixTier,
    title: 'Long diagnostic title ' + i + ' '.repeat(15) + '\x1b[31mPASSWORD=private-value\nsecond line',
  }));
  const state = mainState({ tab: 2, doctorDiagnostics: { items } });
  const { lines, map } = draw(state, 60);
  const tiers = map.hoverTargets.filter(t => t.id.endsWith(':tier'));
  assert.deepEqual(tiers.map(t => cellText(lines, t)), ['[auto]', '[diff]', '[manual]']);
  assert.doesNotMatch(JSON.stringify(map.hoverTargets), /private-value|\\u001b|\\n/);
  for (const t of map.hoverTargets.filter(t => t.id.endsWith(':issue'))) {
    assert.match(describeHoverTarget(t, state), /Long diagnostic title.*second line/);
  }
  assert.equal(map.hoverTargets.filter(t => t.id.endsWith(':issue')).length, 3);
});

test('WSL paths use the full cell text and Ecosystem never exposes MCP commands', () => {
  const path = '/opt/example/long/installation/directory/bin/tool';
  const state = mainState({ renderWin: true, tabFilter: { installed: 'wsl' },
    wslInfo: { available: true, distros: [{ name: 'Test', version: 2, state: 'Running' }] },
    wslScans: new Map([['Test', { scanned: true, harnesses: [{ name: 'Tool', id: 'tool', activePath: path }] }]]) });
  const { lines, map } = draw(state, 60);
  const t = map.hoverTargets.find(target => target.id.endsWith(':path'));
  assert.match(cellText(lines, t), /^\/opt/);
  assert.equal(draw(state, 60, t.id).footer, path);
  const eco = mainState({ tab: 3, tabFilter: { ecosystem: 'mcp' }, ecosystemGroupedMcp: false });
  eco.ecosystem.mcpServers = [{ name: 'Very long server name for the test', command: 'private-command', source: 'test' }];
  const targets = draw(eco, 80).map.hoverTargets;
  assert.ok(targets.some(target => target.id.endsWith(':name')));
  assert.ok(targets.some(target => target.id.endsWith(':status')));
  assert.doesNotMatch(JSON.stringify(targets), /private-command/);
});

test('a stacked modal blocks background cells, even on the uncovered header', () => {
  const { map } = draw(mainState({ showHelp: true, confirm: {} }));
  assert.equal(map.topModal, 'help');
  assert.deepEqual(map.hoverTargets, []);
  const chip = map.topChips[0];
  map.hoverTargets.push(chip, { ...chip, modal: 'confirm' });
  assert.equal(resolveHoverTarget(map, chip.startCol, 1), null);
  const top = { ...chip, modal: 'help' };
  map.hoverTargets.push(top);
  assert.equal(resolveHoverTarget(map, chip.startCol, 1), top);
  assert.equal(resolveHoverTarget(map, 0, 1), null);
  assert.equal(resolveHoverTarget(map, NaN, 1), null);
  assert.equal(draw(mainState({ remoteControl: { enabled: true } })).map.hoverTargets, null);
});

// Exercise the real demuxer, keypress decoder, coalescer, derived view and terminal diff together.
function terminal(t, state = mainState()) {
  let now = 0;
  const timers = new Set();
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
    const timer = { fn, at: now + ms };
    timers.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => timers.delete(timer));
  function tick(ms) {
    now += ms;
    for (const timer of timers) if (timer.at <= now && timers.delete(timer)) timer.fn();
  }
  const writes = [];
  const frames = [];
  const dispatched = [];
  const notifications = [];
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stdout = { columns: 140, rows: 30, isTTY: true, write: str => writes.push(str) };
  const session = {
    state, stdin, stdout, env: {}, cfg: state.config, services: {},
    opts: { oscTitleEnabled: false, oscProgressEnabled: false, onFrame: frame => frames.push(frame) },
    notices: { clearToastTimer() {}, setNotice: (...args) => dispatched.push(args) },
    handoff: { tuiSuspended: false }, refresh: { bgHydrationController: null },
    remote: { remoteServer: { notifyRender: () => notifications.push(true) } },
    bindings: {
      handleMouse: async ev => dispatched.push(ev.btn),
      handleKeypress: async (str, key) => dispatched.push(key.name),
    },
  };
  session.lifecycle = new LifecycleController(session);
  const screen = session.screen = new ScreenController(session);
  const input = new InputController(session);
  const local = input.createInputChannel('local', stdin);
  const remote = input.createInputChannel('remote', new PassThrough());
  t.after(() => {
    screen.stopScreenUpdates();
    local.demuxer.cleanup();
    remote.demuxer.cleanup();
  });
  screen.render();
  notifications.length = writes.length = frames.length = 0;
  const send = (btn, target, count = 1, channel = local) => {
    channel.demuxer.feedRaw((`\x1b[<${btn};${target.startCol};${target.row}M`).repeat(count));
  };
  return { tick, send, screen, session, stdin, remote, frames, writes, dispatched, notifications };
}

test('1,000 packets paint once, coalesce the latest coordinates, reuse the frame and skip remote viewers', t => {
  const { send, tick, screen, remote, frames, writes, dispatched, notifications } = terminal(t);
  const [a, b] = screen.lastHitMap.hoverTargets;
  send(35, a, 2, remote);
  assert.equal(frames.length, 0);
  const builds = getDerivedStats().builds;
  send(35, a, 1000);
  tick(40);
  assert.equal(frames.length, 1);
  assert.equal(screen.lastHitMap.hoverId, a.id);
  assert.equal(writes.length, 1);
  assert.equal(getDerivedStats().builds, builds);
  assert.doesNotMatch(writes[0], /\x1b\[2J/);
  for (const btn of [32, 33, 34, 35]) send(btn, b);
  send(35, a);
  tick(40);
  assert.equal(frames.length, 1);
  send(35, b);
  tick(39);
  assert.equal(frames.length, 1);
  tick(1);
  assert.equal(frames.length, 2);
  assert.equal(screen.lastHitMap.hoverId, b.id);
  assert.deepEqual(dispatched, []);
  assert.deepEqual(notifications, []);
  tick(4999);
  assert.equal(frames.length, 2);
  tick(1);
  assert.equal(frames.length, 3);
  assert.equal(screen.lastHitMap.hoverId, null);
  screen.render();
  assert.equal(notifications.length, 1);
});

test('local F6 walks every description with hover and mouse off, without changing selection', t => {
  const state = mainState({ mouseEnabled: false, config: normalizeConfig({ viewMode: 'full', hover: 'off', mouse: false }) });
  const { stdin, screen, dispatched } = terminal(t, state);
  const before = [...state.selected];
  const { hoverTargets } = screen.lastHitMap;
  assert.ok(hoverTargets.length > 4);
  for (const target of hoverTargets) {
    stdin.write('\x1b[17~');
    assert.equal(screen.lastHitMap.hoverId, target.id);
    assert.ok(stripAnsi(screen.lastRenderedFrame.split('\n').at(-1)).trim().endsWith(describeHoverTarget(target, state)));
  }
  assert.deepEqual(state.selected, before);
  assert.deepEqual(dispatched, []);
  stdin.write('x');
  assert.equal(screen.lastHitMap.hoverId, null);
  assert.deepEqual(dispatched, ['x']);
});

test('key, wheel, click, resize, tab, modal, disable and handoff cancel queued and visible hover', t => {
  const { tick, send, session, screen, stdin, dispatched } = terminal(t);
  const { state, lifecycle } = session;
  const [a, b] = screen.lastHitMap.hoverTargets;
  const start = () => {
    tick(50);
    send(35, a);
    assert.equal(screen.lastHitMap.hoverId, a.id);
    send(35, b);
  };
  for (const clear of [
    () => stdin.write('x'), () => send(64, a), () => send(65, a), () => send(0, a), screen.onResize,
    () => { state.tab = 1; screen.render(); state.tab = 0; },
    () => { state.showHelp = true; screen.render(); state.showHelp = false; },
    () => { state.mouseEnabled = false; lifecycle.applyMouseMode(false); state.mouseEnabled = true; },
    () => { lifecycle.leaveScreenForJobSuspend(); session.handoff.tuiSuspended = false; },
  ]) {
    start();
    clear();
    screen.render();
    tick(100);
    assert.equal(screen.lastHitMap.hoverId, null);
  }
  assert.deepEqual(dispatched, ['x', 64, 65, 0]);
  start();
  state.harnesses = [];
  screen.render();
  assert.equal(screen.hover.beforeFrame().hoverId, null);
});

test('mode switches reset the prior mode and all terminal exits disable Any-Event reporting', t => {
  const { session, writes } = terminal(t);
  const { lifecycle, state } = session;
  const config = new ConfigController(session);
  assert.equal(MOUSE_OFF, '\x1b[?1003l\x1b[?1000l\x1b[?1006l');
  assert.equal(MOUSE_HOVER, '\x1b[?1003h\x1b[?1006h');
  assert.equal(MOUSE_CLICK, '\x1b[?1000h\x1b[?1006h');
  lifecycle.enterAltScreen();
  assert.equal(writes.at(-1), MOUSE_OFF + MOUSE_HOVER);
  state.config = { ...state.config, hover: 'off' };
  config.applyConfigState(state.config);
  assert.equal(writes.at(-1), MOUSE_OFF + MOUSE_CLICK);
  config.applyConfigState({ ...state.config, hover: 'auto' });
  assert.equal(writes.at(-1), MOUSE_OFF + MOUSE_HOVER);
  config.applyConfigState({ ...state.config, reducedMotion: true });
  assert.equal(writes.at(-1), MOUSE_OFF + MOUSE_CLICK);
  lifecycle.applyMouseMode(false);
  assert.equal(writes.at(-1), MOUSE_OFF);
  lifecycle.leaveScreenForJobSuspend();
  assert.ok(writes.at(-1).includes(MOUSE_OFF));
  assert.ok(buildTerminalRestoreSequence().includes(MOUSE_OFF));
  const supervisor = fs.readFileSync(new URL('../../src/tui/handoff.js', import.meta.url), 'utf8');
  assert.ok(supervisor.includes(String.raw`\x1b[?2004l\x1b[?1003l\x1b[?1000l\x1b[?1006l\x1b[?25h`));
});

test('Discover cell bounds follow compact rows and the category rail across layout changes', () => {
  const name = 'Discover tool with a particularly long name for a narrow list';
  for (const width of [60, 99, 110, 160]) {
    const state = mainState({
      tab: 1, config: normalizeConfig({ viewMode: 'full', density: 'compact' }),
      discoverCatalog: [{ id: 'tool', name, discoverKind: 'cli', via: 'web', description: 'test' }],
    });
    const { map, lines } = draw(state, width);
    const status = map.hoverTargets.find(t => t.id.endsWith(':status'));
    assert.match(cellText(lines, status), /\bavailable$/);
    assert.match(describeHoverTarget(status, state), /^Available to install/);
    assert.equal(status.row, map.rows[0].row);
    const title = map.hoverTargets.find(t => t.id.endsWith(':name'));
    if (width === 60 || width === 110) {
      assert.match(cellText(lines, title), /^Discover/);
      assert.equal(describeHoverTarget(title, state), name);
    }
  }
});

test('descriptions distinguish pointer focus from the selected action row and full refresh from restore', () => {
  const state = mainState({ renderWin: true, tabFilter: { installed: 'wsl' }, inventoryStale: true,
    wslInfo: { available: true, distros: ['One', 'Two'].map(name => ({ name, state: 'Stopped', version: 2 })) } });
  const { map } = draw(state);
  const stopped = map.hoverTargets.filter(t => t.id.endsWith(':status'));
  assert.equal(stopped.length, 2);
  assert.match(draw(state, 110, stopped[1].id).footer, /Select the distribution and press w/);
  assert.match(draw(state, 110, 'chip:updates').footer, /Press R to refresh all/);
  assert.equal(state.selected[0], 0);
});

test('desktop-managed and actionable updates describe the same action as the badge', () => {
  for (const [info, badge, description] of [
    [{ packageManager: 'app-bundle' }, /app-managed$/, /Update the app/],
    [{ updateAction: { cmd: 'brew' } }, /update$/, /press Enter/],
  ]) {
    const state = mainState({ harnesses: [{ id: 'tool', installed: true, name: 'Tool', updateStatus: 'outdated', ...info }] });
    const { map, lines } = draw(state);
    const status = map.hoverTargets.find(t => t.id.endsWith(':status'));
    assert.match(cellText(lines, status), badge);
    assert.match(describeHoverTarget(status, state), description);
  }
});

test('managed MCP servers, skills and language servers point to Ecosystem or Discover', () => {
  const state = mainState({ harnesses: [] });
  Object.assign(state.ecosystem, {
    mcpServers: [{ name: 'Server' }], skills: [{ name: 'Skill' }], lsps: [{ name: 'LSP', inPath: true }],
  });
  const managed = draw(state).map.hoverTargets.filter(t => t.id.endsWith(':status'));
  assert.equal(managed.length, 3);
  for (const target of managed) assert.match(describeHoverTarget(target, state), /Ecosystem or Discover/);
});

test('Ecosystem reports deleted shell profiles and the full clipped LSP config and path cell', () => {
  const state = mainState({ tab: 3, tabFilter: { ecosystem: 'shell' },
    shellProfiles: [{ id: 'test', name: 'profile', exists: false, drift: { status: 'missing' } }] });
  const backup = draw(state, 80).map.hoverTargets.find(t => t.id.endsWith(':status'));
  assert.match(draw(state, 80, backup.id).footer, /deleted since backup/);
  state.tabFilter.ecosystem = 'lsp';
  state.ecosystem.lsps = [
    { name: 'Server', configPath: '/etc/configuration-for-the-language-server.json', path: '/bin/foo', inPath: true },
    { name: 'Other', command: 'private-command-with-arguments', inPath: true },
  ];
  const paths = draw(state, 80).map.hoverTargets.filter(t => t.id.endsWith(':path'));
  assert.equal(paths.length, 1);
  assert.equal(paths[0].description, 'configuration-for-the-language-server.json · /bin/foo');
});

test('returned WSL scan and stop failures own the narrow footer even after busy clears', async () => {
  const distro = { name: 'Test', state: 'Running', version: 2 };
  const state = mainState({ wslInfo: { available: true, distros: [distro] } });
  state.config.activityLogEnabled = false;
  let fail = true;
  const actions = createSystemActions({
    state,
    services: {
      scanWslDistro: async () => fail ? { error: 'scan refused' } : { harnesses: [] },
      terminateWslDistro: async () => fail ? { ok: false, error: 'stop refused' } : { ok: true },
      listWslDistros: async () => state.wslInfo,
    },
    core: {
      render() {},
      wslScanTracker: { next: () => 1, isCurrent: id => id === 1 },
      beginBusy: message => { state.busy = true; state.statusMessage = message; },
      endBusy: () => { state.busy = false; },
      setNotice: (level, text) => { state.notice = { level, text }; },
    },
  });
  await actions.scanTargetWslDistro(distro.name);
  assert.equal(state.busy, false);
  assert.equal(state.notice.level, 'error');
  assert.match(draw(state, 60, 'chip:updates').footer, /WSL scan error/);
  assert.match(draw(state, 110, 'chip:updates').footer, /scan refused/);
  fail = false;
  const original = state.notice;
  await actions.scanTargetWslDistro('Other');
  assert.equal(state.notice, original);
  await actions.scanTargetWslDistro(distro.name);
  assert.equal(state.notice, null);
  assert.match(state.statusMessage, /Scanned Test/);

  async function stop() {
    actions.confirmStopWsl(distro);
    const { onConfirm } = state.confirm;
    state.confirm = null;
    await onConfirm();
  }
  fail = true;
  await stop();
  assert.equal(state.busy, false);
  assert.equal(state.notice.level, 'error');
  assert.match(draw(state, 60, 'chip:updates').footer, /WSL stop failed/);
  assert.match(draw(state, 110, 'chip:updates').footer, /stop refused/);
  fail = false;
  await stop();
  assert.equal(state.notice, null);
  assert.equal(state.statusMessage, 'Stopped Test');

  fail = true;
  await actions.scanTargetWslDistro(distro.name);
  const unrelated = state.notice = { level: 'warn', text: 'Other warning' };
  fail = false;
  await actions.scanTargetWslDistro(distro.name);
  assert.equal(state.notice, unrelated);
});

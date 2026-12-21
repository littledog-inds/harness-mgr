import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { emitKeypressEvents } from 'node:readline';
import { PassThrough } from 'node:stream';
import { rmTemp } from '../helpers/rm-temp.js';
import { loadConfig, normalizeConfig, replaceConfigSafe, saveConfigSafe } from '../../src/config.js';
import { SHORTCUTS, SHORTCUT_TABS, changeShortcut, checkKeybindings, resolveShortcut, shortcutEvent, shortcutsForTab } from '../../src/keybindings.js';
import { stripAnsi, theme, visibleLength } from '../../src/ansi.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { assembleActionMenu } from '../../src/tui/action-menu-model.js';
import { buildActionMenuModal } from '../../src/tui/action-menu-modal.js';
import { replayPaletteShortcut } from '../../src/tui/action-bindings.js';
import { createKeypressHandler } from '../../src/tui/keypress.js';
import { createSystemActions } from '../../src/tui/actions/system.js';
import { InputController } from '../../src/tui/input-controller.js';
import { createDoctorBatchActions } from '../../src/tui/actions/doctor-batch.js';
import { buildEcosystemInspectorPanel } from '../../src/tui/ecosystem/inspector.js';
import { createSettingsActions } from '../../src/tui/actions/settings.js';
import { buildSettingsModal, createSettingsModalState, getVisibleSettingsRows, handleSettingsModalKey, handleSettingsModalPaste, SETTINGS_CATEGORIES } from '../../src/tui/settings.js';
import { buildDoctorInspectorPanel, buildDoctorMasterPanel } from '../../src/tui/doctor.js';
import { buildDiscoverFeedPillRow } from '../../src/tui/discover-feeds.js';
import { buildEcosystemSectionRail } from '../../src/tui/ecosystem/master.js';
import { buildWindowedPillBar } from '../../src/tui/pill-bar.js';
import { buildFooter } from '../../src/tui/render-panels.js';
import { buildHelpOverlay } from '../../src/tui/render.js';
import { buildCommandPaletteItems } from '../../src/tui/palette.js';

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1281-')));
  t.after(() => rmTemp(root));
  return { configDir: path.join(root, 'config'), root };
}

function decode(bytes) {
  const stream = new PassThrough();
  emitKeypressEvents(stream);
  const events = [];
  stream.on('keypress', (str, key) => events.push([str, key]));
  stream.end(bytes);
  assert.equal(events.length, 1);
  return events[0];
}

const ask = 'doctor.askAgent';
const shortcuts = SETTINGS_CATEGORIES.findIndex((c) => c.id === 'shortcuts');
const text = (sm, w = 110, h = 30) => stripAnsi(buildSettingsModal(sm, w, h).lines.join('\n'));

test('#1281: every default and alias has a unique editable row, grouped by scope', () => {
  const sm = createSettingsModalState({});
  handleSettingsModalKey(sm, '[', {});
  assert.equal(sm.categoryIdx, shortcuts);
  const rows = getVisibleSettingsRows(sm).filter((r) => r.kind === 'shortcut');
  assert.deepEqual(rows.map((r) => r.key), SHORTCUTS.map((r) => r.id));
  assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
  assert.deepEqual([...new Set(rows.map((r) => r.section))], ['Global', 'Installed', 'Discover', 'Doctor', 'Ecosystem']);
  for (const row of rows) {
    assert.equal(row.value, row.defaultValue);
    assert.equal(row.modified, false);
    sm.selected = rows.indexOf(row);
    handleSettingsModalKey(sm, '\r', { name: 'return' });
    assert.equal(sm.shortcutPrompt.id, row.key);
    handleSettingsModalKey(sm, '\x1b', { name: 'escape' });
    assert.equal(sm.mode, 'main');
  }
  for (const [w, h] of [[60, 15], [76, 18], [120, 35]]) {
    const lines = buildSettingsModal(sm, w, h).lines;
    assert.ok(lines.length <= h && lines.every((l) => visibleLength(l) <= w));
    assert.match(stripAnsi(lines.join('\n')), /Ecosystem.*Default/);
  }
});

test('#1281: reserved keys, invalid maps and unknown ids never reach config.json', (t) => {
  const opts = sandbox(t);
  const keybindings = { [ask]: 'z' };
  assert.ok(saveConfigSafe({ keybindings, mouse: false }, opts).ok);
  const file = path.join(opts.configDir, 'config.json');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const before = fs.readFileSync(file, 'utf8');
  const bad = ['y', 'Ctrl+C', 'Ctrl+Z', 'Ctrl+I', 'Ctrl+J', 'Ctrl+M', 'Ctrl+H', 'Esc', 'Tab', 'Enter', 'F6',
    'Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown', '1', '9', '\n', ' ', '\x7f', 'ab', 'Alt+x', 'Ctrl+aa', {}, 1];
  for (const raw of [null, [], 'x', { unknown: 'z' }, JSON.parse('{"__proto__":"z"}'), ...bad.map((v) => ({ [ask]: v }))]) {
    assert.deepEqual(normalizeConfig({ keybindings: raw }).keybindings, {});
    assert.equal(saveConfigSafe({ keybindings: raw }, opts).code, 'EINVAL');
  }
  assert.equal(replaceConfigSafe({ keybindings: { [ask]: 'q' } }, opts).code, 'EINVAL');
  assert.equal(saveConfigSafe({ keybindings: {} }, { ...opts, expectedFields: { keybindings: {} } }).code, 'ECONFLICT');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual(loadConfig(opts).keybindings, keybindings);
});

test('#1281: collisions include hidden tabs, aliases and restored defaults, but allow distinct tab scopes', () => {
  for (const [id, key, owner] of [[ask, 'q', 'Quit'], [ask, 'Ctrl+A', 'Select all fixable'],
    ['global.help', 'a', 'Toggle desktop apps'], ['global.help', 'h', 'Shell profile history'], [ask, 'f', 'Fix selected']]) {
    assert.ok(changeShortcut({}, id, key).error.includes(owner));
  }
  const independent = { [ask]: 'z', 'discover.install': 'z', 'installed.update': 'z', 'ecosystem.hideUnconfigured': 'z' };
  assert.deepEqual(checkKeybindings(independent), { bindings: independent, error: '' });
  const swapped = { [ask]: 'f', 'doctor.fix': 'a' };
  assert.deepEqual(checkKeybindings(swapped).bindings, swapped);
  assert.match(changeShortcut(swapped, ask, 'default').error, /Fix selected/);
  const unsafe = { [ask]: 'q', 'doctor.fix': 'a', 'global.advisor': 'W', 'discover.install': 'z' };
  assert.deepEqual(normalizeConfig({ keybindings: unsafe }).keybindings, { 'discover.install': 'z' });
});

test('#1281: every rebind dispatches its original command once and disables its old key', () => {
  for (const tab of SHORTCUT_TABS) {
    for (const row of shortcutsForTab(tab)) {
      const state = { config: { keybindings: { [row.id]: 'z' } } };
      const result = resolveShortcut(state, tab, ...decode('z'));
      assert.deepEqual(result, shortcutEvent(row.key), row.id);
      assert.equal(resolveShortcut(state, tab, ...shortcutEvent(row.key)), null, row.id);
    }
  }
});

test('#1281: general search keeps Ask Agent Default first, Shortcuts filters by action', () => {
  const sm = createSettingsModalState({});
  sm.searchQuery = 'ask agent';
  const matches = getVisibleSettingsRows(sm);
  assert.equal(matches[0].key, 'askAgent');
  assert.ok(matches.some((row) => row.key === ask));
  sm.categoryIdx = shortcuts;
  assert.deepEqual(getVisibleSettingsRows(sm).map((r) => r.key), [ask]);
});

test('#1281: filter, block conflicts, retry capture, cancel, reset one and confirm reset all', () => {
  const sm = createSettingsModalState({ keybindings: { 'global.advisor': 'Z' } });
  sm.categoryIdx = shortcuts;
  const writes = [];
  const press = (str, key = {}) => handleSettingsModalKey(sm, str, key, { onSavePatch: (...args) => writes.push(args) });
  for (const ch of '/doctor ask agent') press(ch);
  press('\r');
  assert.deepEqual(getVisibleSettingsRows(sm).map((r) => r.key), [ask]);
  press('\r');
  assert.match(text(sm), /Press a new key, or Esc to cancel/);
  assert.equal(handleSettingsModalPaste(sm, 'Z\n'), false);
  for (const bytes of ['\x1b[A', '\x1b[6~', '\t', '\r', '\x03', '\x1a', '\x7f']) {
    press(...decode(bytes));
    assert.match(text(sm), /Reserved/);
  }
  press('Z');
  assert.match(text(sm), /Settings Advisor/);
  press('f');
  assert.match(text(sm), /Fix selected/);
  assert.equal(writes.length, 0);
  press('z');
  assert.equal(sm.mode, 'main');
  assert.deepEqual(writes[0], [{ keybindings: { 'global.advisor': 'Z', [ask]: 'z' } }, { keybindings: { 'global.advisor': 'Z' } }]);
  sm.searchQuery = 'z';
  const [row] = getVisibleSettingsRows(sm);
  assert.equal(row.key, ask);
  assert.equal(row.modified, true);
  assert.match(text(sm), /Ask Agent.*z.*Default.*a/);
  press('\r');
  press('\x1b');
  assert.equal(writes.length, 1);
  sm.searchQuery = 'doctor ask';
  press('r');
  assert.deepEqual(writes.at(-1)[0].keybindings, { 'global.advisor': 'Z' });
  press('\r');
  press(...decode('\x05'));
  assert.equal(sm.configSnapshot.keybindings[ask], 'Ctrl+E');
  press('', { name: 'backspace' });
  assert.deepEqual(sm.configSnapshot.keybindings, { 'global.advisor': 'Z' });
  press('\x1b');
  press('', { name: 'end' });
  press('\r');
  assert.match(text(sm), /Reset all shortcuts\?/);
  press('\r');
  press('n');
  assert.equal(writes.length, 4);
  press('\r');
  press('y');
  assert.deepEqual(writes.at(-1)[0], { keybindings: {} });
});

test('#1281: live Preferences save updates dispatch, footer, Help and palette without restart', async (t) => {
  const opts = sandbox(t);
  const finding = { key: 'manual', kind: 'config-secret', title: 'Manual', fixTier: 'manual-guided' };
  const state = createInitialTuiState({ tab: 2, tempRevealedTab: 'doctor', loading: false, doctorDiagnostics: { items: [finding] } });
  const calls = [];
  const ctx = {
    state, runtime: { lastHitMap: {}, lastCols: 100, lastRows: 32 }, actionMenu: {},
    services: { loadConfig: () => loadConfig(opts), snapshotSettingsSession: () => ({ ok: true }) },
    core: {
      isSmallTerminal: () => false, render() {}, setNotice() {}, stdout: {}, getActiveItem: () => finding,
      triggerExit: () => calls.push('exit'), persistConfig: (patch, expectedFields) => saveConfigSafe(patch, { ...opts, expectedFields }),
      applyConfigState: (cfg) => { state.config = cfg; },
    },
    actions: { askAgentForDoctorItem: () => calls.push('ask') },
  };
  ctx.actions.getSettingsCallbacks = createSettingsActions(ctx).getSettingsCallbacks;
  const dispatch = createKeypressHandler(ctx);
  const press = (bytes) => dispatch(...decode(bytes));
  const sm = state.settingsModal = createSettingsModalState(state.config);
  sm.categoryIdx = shortcuts;
  sm.selected = getVisibleSettingsRows(sm).findIndex((r) => r.key === ask);
  await press('\r');
  await press('\x03');
  assert.match(text(sm), /Reserved/);
  await press('\x05');
  assert.deepEqual(loadConfig(opts).keybindings, { [ask]: 'Ctrl+E' });
  state.settingsModal = null;
  await press('a');
  assert.deepEqual(calls, []);
  await press('\x05');
  assert.deepEqual(calls, ['ask']);
  assert.match(stripAnsi(buildFooter(state, 120)), /Ctrl\+E.*ask agent/i);
  assert.match(stripAnsi(buildHelpOverlay(120, { ...state, helpScroll: 999 }, 40).join('\n')), /Ctrl\+E.*Ask Agent/);
  const palette = buildCommandPaletteItems(state, { pressKey: (spec) => replayPaletteShortcut(state, dispatch, spec) });
  const item = palette.find((i) => i.id === 'key:doctor:a');
  assert.equal(item.hint, 'Ctrl+E');
  await item.run();
  assert.deepEqual(calls, ['ask', 'ask']);
  state.config.keybindings = { 'global.filter': 'z', 'global.palette': 'Z', 'global.help': 'Y' };
  assert.match(stripAnsi(buildFooter(state, 120)), /z.*filter.*Z.*commands/);
  await press('z');
  await press('z');
  await press('Y');
  assert.equal(state.filter, 'zY');
  assert.equal(state.showHelp, false);
  await press('\r');
  await press('Y');
  assert.equal(state.showHelp, true);
});

test('#1281: CLI preserves case, rejects conflicts and restores the previous shortcut snapshot with undo', (t) => {
  const { configDir, root } = sandbox(t);
  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const env = { ...process.env, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root, HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: path.join(root, 'cache'), HM_BACKUP_DIR: path.join(configDir, 'backups'), HM_OFFLINE: '1', NO_COLOR: '1' };
  function run(args, status = 0) {
    const r = spawnSync(process.execPath, [bin, ...args], { cwd: root, env, encoding: 'utf8', shell: false, windowsHide: true });
    assert.equal(r.status, status, r.stderr);
    return r.stdout;
  }
  run(['config', 'keybindings', ask, 'Z']);
  run(['config', 'keybindings', ask, 'q'], 2);
  assert.deepEqual(JSON.parse(run(['config', 'show', '--json'])).config.keybindings, { [ask]: 'Z' });
  run(['config', 'keybindings', ask, 'default']);
  assert.deepEqual(loadConfig({ configDir }).keybindings, {});
  run(['undo', '--action', 'config', '--yes', '--json']);
  assert.deepEqual(loadConfig({ configDir }).keybindings, { [ask]: 'Z' });
  run(['config', 'keybindings', 'reset']);
  assert.deepEqual(JSON.parse(run(['config', 'keybindings', '--json'])).value, {});
});

test('#1281: Windows WSL actions and native tab actions use the active scope and preserve case', async () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const keybindings = {
      'installed.scanWsl': 'z', 'installed.stopWsl': 'Z', 'installed.desktop': 'Y',
      'discover.hideInstalled': 'z', 'ecosystem.hideUnconfigured': 'z', 'global.advisor': 'Ctrl+E',
    };
    const config = normalizeConfig({ keybindings, viewMode: 'full' });
    assert.deepEqual(config.keybindings, keybindings);
    const state = createInitialTuiState({ platform, config, discoverHideInstalled: false });
    const calls = [];
    const dispatch = createKeypressHandler({
      state, services: {}, runtime: { lastHitMap: {} }, actionMenu: {},
      core: { isSmallTerminal: () => false, render() {}, resetTabSelection() {},
        getActiveItem: () => ({ kind: 'distro', distro: { name: 'Example' } }) },
      actions: {
        scanTargetWslDistro: (d) => calls.push('scan ' + d),
        confirmStopWsl: (d) => calls.push('stop ' + d.name),
        toggleDesktopDetection: () => calls.push('desktop'),
        openAdvisorModal: () => calls.push('advisor'),
      },
    });
    const press = (bytes) => dispatch(...decode(bytes));
    await press('W');
    await press('\x05');
    await press('a');
    await press('Y');
    assert.deepEqual(calls, ['advisor', 'desktop']);
    if (platform === 'win32') {
      state.tabFilter.installed = 'wsl';
      for (const ch of 'wSzZ') await press(ch);
      assert.deepEqual(calls.slice(2), ['scan Example', 'stop Example']);
    }
    if (platform === 'win32') {
      const wslPalette = buildCommandPaletteItems(state, { pressKey: press });
      const scan = wslPalette.find((i) => i.id === 'shortcut:installed.scanWsl');
      assert.equal(scan.hint, 'z');
      await scan.run();
      assert.equal(calls.at(-1), 'scan Example');
    }
    state.tab = 1;
    await press('H');
    assert.equal(state.discoverHideInstalled, false);
    await press('z');
    assert.equal(state.discoverHideInstalled, true);
    state.tab = 3;
    await press('H');
    assert.equal(state.ecosystemHideUnconfigured, false);
    await press('z');
    assert.equal(state.ecosystemHideUnconfigured, true);
    const items = buildCommandPaletteItems(state, {});
    assert.equal(items.find((i) => i.id === 'key:ecosystem:H').hint, 'z');
    assert.equal(items.find((i) => i.id === 'view:advisor').hint, 'Ctrl+E');
    assert.equal(items.find((i) => i.id === 'action:toggle-desktop-apps').hint, 'Installed Y');
  }
});

test('#1281: navigation and a scoped action in one input chunk use the new tab', async () => {
  const config = normalizeConfig({ keybindings: { 'installed.update': 'z', 'discover.hideInstalled': 'z' } });
  const state = createInitialTuiState({ config, discoverHideInstalled: false });
  const calls = [];
  const dispatch = createKeypressHandler({
    state, services: {}, runtime: { lastHitMap: {} }, actionMenu: {},
    core: {
      isSmallTerminal: () => false, render() {}, resetTabSelection() {},
      selectVisibleTab: (index) => { state.tab = index; },
      getActiveItem: (tab) => { calls.push(tab); return { name: 'Example', discoverKind: 'cli' }; },
    },
    actions: { confirmInstallDiscoverItem: () => calls.push('install') },
  });
  const stream = new PassThrough();
  const pending = [];
  emitKeypressEvents(stream);
  stream.on('keypress', (str, key) => pending.push(dispatch(str, key)));
  stream.end('2z12i');
  await Promise.all(pending);
  assert.equal(state.tab, 1);
  assert.equal(state.discoverHideInstalled, true);
  assert.deepEqual(calls, ['discover', 'install']);
});

test('#1281: multiword labels and selection remain usable after a filtered reset', () => {
  const sm = createSettingsModalState({ keybindings: { [ask]: 'z', 'discover.install': 'z', 'installed.update': 'z' } });
  sm.categoryIdx = shortcuts;
  for (const label of ['Report a bug', 'Toggle Simple / Full View']) {
    sm.searchQuery = label;
    assert.ok(getVisibleSettingsRows(sm).some((r) => r.label === label));
  }
  sm.searchQuery = 'z';
  sm.selected = 2;
  sm.scrollStart = 2;
  handleSettingsModalKey(sm, 'r', {});
  assert.equal(getVisibleSettingsRows(sm).length, 2);
  assert.equal(sm.selected, 1);
  assert.equal(sm.scrollStart, 0);
  handleSettingsModalKey(sm, '', { name: 'up' });
  assert.equal(sm.selected, 0);
});

test('#1281: tab controls, LSP inspector and Help agree on independent keys', () => {
  const config = normalizeConfig({ viewMode: 'full', keybindings: {
    'doctor.runAll': 'c', 'doctor.copyReport': 'B', 'doctor.fix': 'z', 'doctor.group': 'Y',
    'discover.feeds': 'z', 'ecosystem.hideUnconfigured': 'z',
  } });
  const item = { kind: 'lsp-broken', title: 'Example', detail: 'Missing', fixTier: 'confirm-with-diff' };
  const state = createInitialTuiState({ config, tab: 2, doctorDiagnostics: { items: [item] } });
  const plain = (lines) => stripAnsi(lines.join('\n'));
  assert.match(plain(buildDoctorMasterPanel(state, 116, 20)), /c\]?\s+doctors.*B\]?\s+report/);
  assert.match(plain(buildDoctorInspectorPanel(state, item, 96, 22)), /z\]?\s+install/);
  const pathItem = { ...item, kind: 'path-not-persisted', addPathDir: '/example/bin' };
  assert.match(plain(buildDoctorInspectorPanel(state, pathItem, 96, 22)), /z\]?\s+review PATH change/);
  assert.match(plain(buildEcosystemSectionRail(state, 40, 40)), /z\]?\s+hide unset/);
  const feeds = buildDiscoverFeedPillRow(state, { innerW: 98, row: 1, startCol: 1, isAscii: true, buildWindowedPillBar });
  assert.match(stripAnsi(feeds), /z\]?\s+Feeds/);
  const help = plain(buildHelpOverlay(120, state, 40));
  assert.doesNotMatch(help, /Category filter \(fix groups on Doctor\)/);
  assert.match(help, /Y\]?.*Doctor - Ask Agent/);
});

test('#1281: the Advisor notice keeps the rebound review key inside the click target', () => {
  const config = normalizeConfig({ keybindings: { 'global.advisor': 'Ctrl+E', 'global.notices': 'Z' } });
  const state = createInitialTuiState({ config });
  state.notice = { kind: 'advisor-upgrade', count: 6, summary: '6 new settings' };
  let target;
  const line = stripAnsi(buildFooter(state, 80, new Set(), '', (start, end) => { target = [start - 1, end]; }));
  const review = stripAnsi(theme.keyCap('Ctrl+E')) + ' review';
  assert.ok(line.includes(review + '  ' + stripAnsi(theme.keyCap('Z')) + ' log'), line);
  assert.deepEqual(target, [line.indexOf(review), line.indexOf(review) + review.length]);
});

test('#1281: Doctor jumps to Discover before the next buffered shortcut resolves', async () => {
  const keybindings = { 'doctor.runAll': 'z', 'discover.hideInstalled': 'z' };
  const state = createInitialTuiState({ tab: 2, config: normalizeConfig({ viewMode: 'full', keybindings }), discoverHideInstalled: false });
  const calls = [];
  const dispatch = createKeypressHandler({
    state, services: {}, runtime: { lastHitMap: {} }, actionMenu: {},
    core: {
      isSmallTerminal: () => false, render() {}, resetTabSelection() {},
      getActiveItem: () => ({ kind: 'lsp-broken', lsp: { name: 'Example' } }),
    },
    actions: {
      jumpToDiscoverForInstall: (kind) => { state.tab = 1; calls.push(kind); },
      runBatchNativeDoctors: () => calls.push('doctors'),
    },
  });
  await Promise.all([...('iz')].map((ch) => dispatch(...decode(ch))));
  assert.deepEqual(calls, ['lsp']);
  assert.equal(state.discoverHideInstalled, true);
});

test('#1281: a destructive WSL confirmation needs input after its opening chunk, including repeated rebound keys', async () => {
  assert.match(changeShortcut({}, 'installed.stopWsl', 'y').error, /Reserved/);
  assert.deepEqual(normalizeConfig({ keybindings: { 'installed.stopWsl': 'y' } }).keybindings, {});
  for (const bytes of ['Sy', 'ZZ', 'Sh\r', 'S\t ', 'S\x1b[D\r', 'S\x1bOD ', 'S\x1b[<0;5;4M']) {
    const keybindings = bytes === 'ZZ' ? { 'installed.stopWsl': 'Z' } : {};
    const distro = { name: 'Example', state: 'Running' };
    const config = normalizeConfig({ keybindings, activityLogEnabled: false });
    const state = createInitialTuiState({ config, platform: 'win32', wslInfo: { distros: [distro] } });
    state.tabFilter.installed = 'wsl';
    const calls = [];
    const ctx = {
      state, runtime: { lastHitMap: {} }, actionMenu: {}, actions: {},
      services: { terminateWslDistro: (name) => { calls.push(name); return { ok: true }; }, listWslDistros: () => ({ distros: [] }) },
      core: { isSmallTerminal: () => false, render() {}, getActiveItem: () => ({ kind: 'distro', distro }), beginBusy() {}, endBusy() {} },
    };
    ctx.actions = createSystemActions(ctx);
    const dispatch = createKeypressHandler(ctx);
    const input = new PassThrough();
    const controller = new InputController({
      state, lifecycle: { exited: false }, handoff: {}, bindings: { handleKeypress: dispatch, handleMouse: () => calls.push('mouse') },
      screen: { ...ctx.core, dispatchInput: (source, run) => run(source), hover: { clear() {} } },
      notices: { setNotice: (_, message) => calls.push(message) },
    });
    controller.createInputChannel('local', input);
    if (bytes === 'ZZ') {
      input.write('Z');
      input.write('Z');
    } else input.write(bytes);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [], bytes);
    assert.equal(state.confirm?.destructive, true);
    assert.equal(state.confirm.selected, 1);
    input.write('y');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ['Example']);
    input.end();
  }
});

test('#1281: buffered Enter and y cannot reset all shortcuts', async () => {
  const config = normalizeConfig({ keybindings: { [ask]: 'z' } });
  const sm = createSettingsModalState(config);
  sm.categoryIdx = shortcuts;
  sm.selected = SHORTCUTS.length;
  const state = createInitialTuiState({ config, settingsModal: sm });
  const writes = [];
  const dispatch = createKeypressHandler({
    state, services: {}, runtime: { lastHitMap: {}, lastRows: 30 }, actionMenu: {},
    core: { isSmallTerminal: () => false, render() {} },
    actions: { getSettingsCallbacks: () => ({ onSavePatch: (patch) => writes.push(patch) }) },
  });
  await Promise.all([dispatch(...decode('\r')), dispatch(...decode('y'))]);
  assert.deepEqual(writes, []);
  assert.equal(sm.shortcutPrompt.reset, true);
  await dispatch(...decode('y'));
  assert.deepEqual(writes, [{ keybindings: {} }]);
});

test('#1281: closing Help cannot approve a previously hidden confirmation in the same read', async () => {
  let approvals = 0;
  const confirm = { destructive: true, onConfirm: () => { approvals++; } };
  const state = createInitialTuiState({ showHelp: true, confirm });
  const dispatch = createKeypressHandler({
    state, services: {}, runtime: { lastHitMap: {} }, actionMenu: {}, actions: {},
    core: { isSmallTerminal: () => false, render() {} },
  });
  await Promise.all([dispatch(...decode('q')), dispatch(...decode('y'))]);
  assert.equal(state.showHelp, false);
  assert.equal(state.confirm, confirm);
  assert.equal(approvals, 0);
  await dispatch(...decode('y'));
  assert.equal(approvals, 1);
});

test('#1281: after a concurrent config edit the displayed and active shortcuts both reload', (t) => {
  const opts = sandbox(t);
  const config = loadConfig(opts);
  const sm = createSettingsModalState(config);
  const state = createInitialTuiState({ config, settingsModal: sm });
  const callbacks = createSettingsActions({
    state, runtime: {}, actions: {}, services: { loadConfig: () => loadConfig(opts) },
    core: { persistConfig: (patch, expectedFields) => saveConfigSafe(patch, { ...opts, expectedFields }) },
  }).getSettingsCallbacks();
  sm.categoryIdx = shortcuts;
  sm.selected = getVisibleSettingsRows(sm).findIndex((r) => r.key === ask);
  assert.ok(saveConfigSafe({ keybindings: { [ask]: 'z' } }, opts).ok);
  handleSettingsModalKey(sm, ...decode('\r'), callbacks);
  handleSettingsModalKey(sm, ...decode('Z'), callbacks);
  assert.equal(getVisibleSettingsRows(sm)[sm.selected].value, 'z');
  assert.equal(resolveShortcut(state, 'doctor', ...decode('z'))[0], 'a');
  assert.deepEqual(loadConfig(opts).keybindings, { [ask]: 'z' });
});

test('#1281: Doctor batch prompts follow the fix key when Ask Agent takes its default', () => {
  const config = normalizeConfig({ viewMode: 'full', keybindings: { 'doctor.fix': 'z', [ask]: 'f' } });
  const item = { key: 'hook', path: 'example.sh', kind: 'hook-crlf', severity: 'warn', fixTier: 'safe-auto', title: 'CRLF hook' };
  const state = createInitialTuiState({ config, tab: 2, doctorDiagnostics: { items: [item] } });
  const notices = [];
  const actions = createDoctorBatchActions({
    state, runtime: {}, actions: {}, services: {},
    core: { render() {}, setNotice: (_, msg) => notices.push(msg), getActiveItem: () => item },
  });
  actions.toggleDoctorBatchSelectAllFixable();
  assert.match(notices.at(-1), /press \[z\] to apply/);
  actions.openDoctorBatchGroupPicker();
  assert.match(state.actionMenu.subtitle, /press \[z\] to apply/);
});

test('#1281: shell inspector matches swapped restore and diff keys', () => {
  const config = normalizeConfig({ keybindings: { 'ecosystem.shellProfileDiff': 'u', 'ecosystem.shellProfileRestore': 'd' } });
  const state = createInitialTuiState({ config });
  const row = { kind: 'shell', name: 'Example', shell: { exists: true, drift: { snapshotId: 'sample' } } };
  const panel = stripAnsi(buildEcosystemInspectorPanel(state, row, 116, 30).join('\n'));
  assert.match(panel, /u\]?\s+diff vs backup/);
  assert.match(panel, /d\]?\s+restore/);
});

test('#1281: palette replay cannot answer a confirmation uncovered when the palette closes', async () => {
  let approvals = 0;
  const confirm = { selected: 0, destructive: true, onConfirm: () => { approvals++; } };
  const state = createInitialTuiState({ confirm, tab: 2 });
  const dispatch = createKeypressHandler({
    state, services: {}, runtime: { lastHitMap: {} }, actionMenu: {}, actions: {},
    core: { isSmallTerminal: () => false, render() {} },
  });
  for (const spec of ['y', 'Space', 'n']) {
    await replayPaletteShortcut(state, dispatch, spec);
    assert.equal(approvals, 0);
    assert.equal(state.confirm, confirm);
  }
  await dispatch(...decode('y'));
  assert.equal(approvals, 1);
});

test('#1281: held shortcuts cannot approve an update, submit reports or accept Advisor changes', (t) => {
  const opts = sandbox(t);
  const freed = {
    'global.inspectAlt': 'z', 'doctor.select': 'z',
    'global.category': 'Z', 'doctor.group': 'Z',
    'installed.desktop': 'Y', [ask]: 'Y', 'installed.updateAll': '0',
  };
  assert.equal(checkKeybindings(freed).error, '');
  const blocked = [
    ['global.selfUpdate', 'Space'], ['global.advisor', 'a'],
    ...['global.bugReport', 'global.bugReportAlt'].flatMap((id) => ['g', 'U', 'o', 'i', 'x', 'c', 'r'].map((k) => [id, k])),
  ];
  for (const [id, key] of blocked) {
    const keybindings = { ...freed, [id]: key };
    assert.match(changeShortcut(freed, id, key).error, /Reserved/, id + ' ' + key);
    assert.deepEqual(normalizeConfig({ keybindings }).keybindings, freed);
    assert.equal(saveConfigSafe({ keybindings }, opts).code, 'EINVAL');
  }
  assert.deepEqual(changeShortcut({}, 'doctor.select', 'Space'), { bindings: {}, error: '' });
});

test('#1281: a palette replay never types into a newly exposed modal', async () => {
  const state = createInitialTuiState({ tab: 2, tempRevealedTab: 'doctor', config: normalizeConfig({ viewMode: 'full', keybindings: { 'doctor.group': 'z', [ask]: 'g' } }) });
  const keys = [];
  const items = buildCommandPaletteItems(state, {
    pressKey: (spec) => replayPaletteShortcut(state, (str) => keys.push(str), spec),
  });
  const askItem = items.find((item) => item.id === 'key:doctor:a');
  assert.equal(askItem.hint, 'g');
  for (const modal of ['bugReportModal', 'advisorModal', 'settingsModal', 'actionMenu', 'picker', 'showHelp']) {
    state[modal] = {};
    await askItem.run();
    assert.deepEqual(keys, [], modal);
    state[modal] = null;
  }
  await askItem.run();
  assert.deepEqual(keys, ['g']);
});

test('#1281: Inspect and Resolve cannot repeat into Ask Agent or pin an override', () => {
  const freed = { 'installed.desktop': 'z', [ask]: 'z', 'global.previous': 'Z' };
  assert.equal(checkKeybindings(freed).error, '');
  for (const [id, key] of [['global.inspect', 'a'], ['global.inspectAlt', 'a'], ['doctor.fix', 'k'], ['ecosystem.skillDrift', 'k']]) {
    assert.match(changeShortcut(freed, id, key).error, /Reserved/);
    assert.deepEqual(normalizeConfig({ keybindings: { ...freed, [id]: key } }).keybindings, freed);
  }
});

test('#1281: skill drift and asynchronous viewers need fresh input after a shortcut', async () => {
  const config = normalizeConfig({ viewMode: 'full', keybindings: { 'global.inspect': 'j', 'global.next': 'z' } });
  const state = createInitialTuiState({ config, tab: 3 });
  const calls = [];
  const dispatch = createKeypressHandler({
    state, services: {}, runtime: { lastHitMap: {} }, actionMenu: {},
    core: { isSmallTerminal: () => false, render() {}, getActiveItem: () => ({ kind: 'skill', skill: { duplicateStatus: 'override' } }) },
    actions: {
      openSkillDriftModal: () => { state.skillDriftModal = {}; },
      runSkillDriftOption: (id) => calls.push(id),
      openDetailPopup: () => { queueMicrotask(() => { state.detailPopup = {}; }); },
      scrollDetailPopup: (delta) => calls.push(delta),
    },
  });
  await Promise.all([dispatch(...decode('f')), dispatch(...decode('k'))]);
  assert.ok(state.skillDriftModal);
  assert.deepEqual(calls, []);
  await dispatch(...decode('k'));
  assert.deepEqual(calls, ['keep']);
  state.skillDriftModal = null;
  await dispatch(...decode('j'));
  assert.ok(state.detailPopup);
  await dispatch(...decode('j'));
  assert.deepEqual(calls, ['keep']);
  await dispatch(...decode('k'));
  await dispatch(...decode('j'));
  assert.deepEqual(calls, ['keep', -1, 1]);
  await dispatch(...decode('q'));
  assert.equal(state.detailPopup, null);
});

test('#1281: Enter menu resolves active action keys without changing fixed controls', () => {
  const menu = assembleActionMenu({ tab: 'doctor', actions: [
    { label: 'Ask Agent', hint: '[a]', run() {} },
    { label: 'Fix', hint: '[f] / [K] confirm', run() {} },
    { label: 'Preview', hint: '[v]', run() {} },
    { label: 'Other', run() {} },
  ] });
  const config = normalizeConfig({ keybindings: { [ask]: 'z', 'doctor.fix': 'a', 'global.mouse': 'Y' } });
  const text = stripAnsi(buildActionMenuModal(menu, 92, 22, null, { config }).join('\n'));
  assert.match(text, /Ask Agent.*z/);
  assert.match(text, /Fix.*a.*K.*confirm/);
  assert.match(text, /Enter.*Run.*Esc/);
  assert.match(text, /More options.*m/);
  assert.doesNotMatch(text, /More options.*Y/);
});

test('#1281: a held key cannot start Ask Agent after switching from Installed to Doctor', async () => {
  const config = normalizeConfig({ viewMode: 'full', keybindings: { 'installed.doctor': 'z', [ask]: 'z' } });
  const state = createInitialTuiState({ config });
  const calls = [];
  const dispatch = createKeypressHandler({
    state, services: {}, runtime: { lastHitMap: {} }, actionMenu: {},
    core: { isSmallTerminal: () => false, render() {}, getActiveItem: () => ({ itemKind: 'skill' }) },
    actions: {
      openSkillInDoctor: () => { state.tab = 2; },
      askAgentForDoctorItem: () => calls.push('ask'),
    },
  });
  for (const ch of 'zzz') await dispatch(...decode(ch));
  assert.equal(state.tab, 2);
  assert.deepEqual(calls, []);
  await dispatch(...decode('0'));
  await dispatch(...decode('z'));
  assert.deepEqual(calls, ['ask']);
});

test('#1281: repeated cancellation cannot run a rebound update after the prompt closes', async () => {
  const config = normalizeConfig({ keybindings: { 'global.icons': 'z', 'installed.update': 'n' } });
  const state = createInitialTuiState({ config, confirm: { selected: 0 } });
  const calls = [];
  state.harnesses = [{ id: 'example', name: 'Example', updateAction: { cmd: 'example' }, health: 'outdated' }];
  const dispatch = createKeypressHandler({
    state, services: {}, runtime: { lastHitMap: {} }, actionMenu: {}, actions: {},
    core: {
      isSmallTerminal: () => false, render() {},
      getActiveItem: () => state.harnesses[0],
      runInModal: (title) => calls.push(title),
    },
  });
  for (const ch of 'nnn') await dispatch(...decode(ch));
  assert.equal(state.confirm, null);
  assert.deepEqual(calls, []);
  await dispatch(...decode('0'));
  await dispatch(...decode('n'));
  assert.deepEqual(calls, ['Updating Example']);
});

test('#1281: x remains available to cancel and cannot start an update even after moving dedupe', async (t) => {
  const keybindings = { 'installed.dedupe': 'Z', 'installed.update': 'x' };
  assert.match(changeShortcut({ 'installed.dedupe': 'Z' }, 'installed.update', 'x').error, /Reserved/);
  assert.equal(saveConfigSafe({ keybindings }, sandbox(t)).code, 'EINVAL');
  const config = normalizeConfig({ keybindings });
  assert.deepEqual(config.keybindings, { 'installed.dedupe': 'Z' });
  assert.deepEqual(changeShortcut(config.keybindings, 'installed.dedupe', 'default'), { bindings: {}, error: '' });
  const state = createInitialTuiState({ config });
  const controller = new AbortController();
  state.harnesses = [{ id: 'example', name: 'Example', updateAction: { cmd: 'example' }, health: 'outdated' }];
  const dispatch = createKeypressHandler({
    state, services: {}, runtime: { lastHitMap: {}, lastRows: 30 }, actionMenu: {}, actions: {},
    core: {
      isSmallTerminal: () => false, render() {},
      getActiveItem: () => state.harnesses[0],
      runInModal: () => { state.modal = { running: true, lines: [], controller }; },
    },
  });
  await dispatch(...decode('x'));
  await dispatch(...decode('x'));
  assert.equal(state.modal, null);
  await Promise.all([dispatch(...decode('u')), dispatch(...decode('x'))]);
  assert.equal(state.modal.running, true);
  assert.equal(controller.signal.aborted, false);
  await dispatch(...decode('x'));
  assert.equal(controller.signal.aborted, true);
});

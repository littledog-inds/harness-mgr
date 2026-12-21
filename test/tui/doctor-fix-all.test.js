import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isolateDoctorStore } from '../helpers/doctor-store.js';
import { isColorEnabled, setColorEnabled, stripAnsi, visibleLength } from '../../src/ansi.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { reviewDoctorFixAll } from '../../src/tui/actions/doctor-batch.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { buildDoctorMasterPanel } from '../../src/tui/doctor.js';
import { handleDoctorTabKeypress } from '../../src/tui/keypress/doctor-tab.js';
import { handleActionMenuModalKeypress, handleConfirmModalKeypress } from '../../src/tui/keypress/list-modals.js';

const beforeHook = '#!/bin/sh\r\necho ok\r\n';
const beforeToml = 'dir = "C:\\work\\project"\n';
const afterToml = 'dir = "C:\\\\work\\\\project"\n';
const manual = { kind: 'skill-duplicate', title: 'Read-only plugin cache', readOnlyPluginCache: true, key: 'cache' };
const read = (file) => fs.readFileSync(file, 'utf8');

function fixture(t, kinds) {
  isolateDoctorStore(t);
  const root = path.dirname(process.env.HM_CONFIG_DIR);
  const hook = path.join(root, 'test hook.sh');
  const toml = path.join(root, 'config.toml');
  fs.writeFileSync(hook, beforeHook, { mode: 0o600 });
  fs.writeFileSync(toml, beforeToml, { mode: 0o600 });
  const findings = {
    safe: { key: 'hook', kind: 'hook-crlf', path: hook, title: 'Hook line endings' },
    diff: { key: 'toml', kind: 'config-syntax', path: toml, winTomlBackslash: true, title: 'Windows path' },
    manual,
    shadow: { kind: 'hm-shadowed', title: 'Multiple installs', key: 'installs' },
    npm: {
      kind: 'repair', title: 'Local npm repair', key: 'repair:local',
      harness: { id: 'local', repairAction: { cmd: 'npm', label: 'npm rebuild local', localNpmRepair: {} } },
    },
  };
  const items = kinds.map((kind) => ({ severity: 'warn', ...findings[kind] }));
  const state = createInitialTuiState({ tab: 2, loading: false, harnesses: [], doctorDiagnostics: { items } });
  const backups = [];
  const notices = [];
  const lines = [];
  const services = {
    runDoctorDiagnostics: async () => ({ items: [] }),
    createBackup: async (action, paths) => {
      backups.push({ action, originals: new Map(paths.map((p) => [p, read(p)])) });
      return { ok: true, snapshot: { id: 'batch', entries: paths.map((p) => ({ path: p })), skipped: [] } };
    },
  };
  const core = {
    getActiveItem: () => items[0],
    render() {},
    setNotice: (level, message) => notices.push({ level, message }),
    refreshAll: async () => {},
    runInModal: async (_title, run) => run((line) => lines.push(line), new AbortController().signal),
  };
  const ctx = { state, core, services, runtime: { lastHitMap: {} } };
  ctx.actions = createTuiActions(ctx);
  return {
    state, services, hook, toml, backups, notices, lines,
    press: (str) => handleDoctorTabKeypress(ctx, str, { name: str.toLowerCase(), shift: str === str.toUpperCase() }),
    choose: (str) => handleActionMenuModalKeypress(ctx, str, { name: str }),
    confirm: (str) => handleConfirmModalKeypress(ctx, str, { name: str === '\r' ? 'return' : str }),
    preview: () => stripAnsi(state.confirm.lines.join('\n')),
    panel: (width = 100) => stripAnsi(buildDoctorMasterPanel(state, width, 16).join('\n')),
  };
}

test('#1440 unit: 0 safe-auto, 3 Tier 2 and 18 manual findings produce one review', async (t) => {
  isolateDoctorStore(t);
  const items = Array.from({ length: 18 }, (_, i) => ({ ...manual, key: `manual-${i}` }));
  for (const name of ['one', 'two', 'three']) {
    const file = path.join(path.dirname(process.env.HM_CONFIG_DIR), name + '.toml');
    fs.writeFileSync(file, beforeToml, { mode: 0o600 });
    items.push({ kind: 'config-syntax', key: name, path: file, winTomlBackslash: true });
  }
  const state = { doctorDiagnostics: { items } };
  const core = { render: t.mock.fn(), setNotice: assert.fail };
  await reviewDoctorFixAll({ state, core, services: {} }, assert.fail);
  assert.equal(core.render.mock.callCount(), 1);
  assert.match(state.confirm.title, /Apply 3/);
  assert.match(state.confirm.lines[0], /18 manual-guided/);
  assert.equal(state.confirm.lines.filter((line) => stripAnsi(line).includes('[diff]')).length, 3);
  assert.equal(state.confirm.selected, 1);
});

test('#1440 Doctor header counts all batch findings, respects filters, width and remapped keys', async (t) => {
  const color = isColorEnabled();
  t.after(() => setColorEnabled(color));
  setColorEnabled(false);
  const ui = fixture(t, ['safe', 'diff', 'manual', 'shadow']);
  assert.match(ui.panel(), /\[F\] fix all \(2\).*\[S\] select fixable/);
  assert.doesNotMatch(ui.panel(), /fix selected/);
  await ui.press('S');
  assert.match(ui.panel(), /\[f\] fix selected/);
  ui.state.config = { ...ui.state.config, keybindings: { 'doctor.fixAll': 'Z', 'doctor.fix': 'z', 'doctor.selectAllFixable': 'Y' } };
  assert.match(ui.panel(), /\[Z\] fix all \(2\).*\[z\] fix selected.*\[Y\] select fixable/);
  ui.state.filter = 'Read-only';
  assert.doesNotMatch(ui.panel(), /select fixable/);
  for (const width of [36, 60, 100]) {
    const panel = ui.panel(width);
    assert.match(panel, /\[Z\] fix all \(2\)/);
    assert.ok(panel.split('\n').every((row) => visibleLength(row) <= width));
  }
});

test('#1440 [F] Tier 1 only keeps safe-auto confirmation', async (t) => {
  const ui = fixture(t, ['safe', 'manual']);
  assert.equal(await ui.press('F'), true);
  assert.ok(!ui.state.actionMenu);
  assert.match(ui.state.confirm.title, /1 Tier 1 Safe-Auto/);
  assert.match(ui.preview(), /1 manual-guided/);
  assert.equal(read(ui.hook), beforeHook);
  assert.equal(ui.state.confirm.selected, 0);
});

test('#1440 [F] Tier 2 only opens the grouped diff, defaults to Cancel and backs up once on approval', async (t) => {
  const ui = fixture(t, ['diff', 'manual']);
  await ui.press('F');
  assert.ok(!ui.state.actionMenu);
  assert.equal(ui.state.confirm.destructive, true);
  assert.equal(ui.state.confirm.selected, 1);
  assert.match(ui.preview(), /1 manual-guided.*cannot safely auto-fix/);
  assert.match(ui.preview(), /1 pre-mutation backup/);
  assert.ok(ui.preview().includes('-' + beforeToml.trim()));
  assert.ok(ui.preview().includes('+' + afterToml.trim()));
  await ui.confirm('\r');
  assert.equal(ui.state.confirm, null);
  assert.equal(ui.backups.length, 0);
  assert.equal(read(ui.toml), beforeToml);
  await ui.press('F');
  await ui.confirm('y');
  assert.equal(ui.backups.length, 1);
  assert.equal(ui.backups[0].originals.get(ui.toml), beforeToml);
  assert.equal(read(ui.toml), afterToml);
});

test('#1440 mixed [F] offers safe-auto only without adding Tier 2 to the confirmation', async (t) => {
  const ui = fixture(t, ['safe', 'diff', 'manual']);
  // The real safe-auto backup only accepts hooks under an allowed root.
  t.mock.method(process, 'cwd', () => path.dirname(ui.hook));
  await ui.press('F');
  assert.match(ui.state.actionMenu.subtitle, /1 manual-guided/);
  assert.match(ui.state.actionMenu.actions[0].label, /Safe-auto only \(1\)/);
  assert.match(ui.state.actionMenu.actions[1].label, /All fixable \(2\).*diff/);
  await ui.choose('1');
  assert.match(ui.state.confirm.title, /1 Tier 1 Safe-Auto/);
  assert.match(ui.preview(), /1 manual-guided/);
  assert.doesNotMatch(ui.preview(), /config\.toml|\[diff\]/);
  await ui.confirm('y');
  assert.equal(read(ui.hook), beforeHook.replaceAll('\r', ''));
  assert.equal(ui.backups.length, 0);
  assert.equal(read(ui.toml), beforeToml);
});

test('#1440 mixed [F] All fixable spans filters and selections under one pre-mutation backup', async (t) => {
  const ui = fixture(t, ['safe', 'diff', 'manual', 'shadow']);
  ui.state.filter = 'Hook';
  await ui.press('S');
  await ui.press('F');
  await ui.choose('2');
  assert.equal(ui.state.confirm.selected, 1);
  assert.match(ui.preview(), /1 manual-guided/);
  assert.match(ui.preview(), /\[auto\] \[hook-crlf\]/);
  assert.match(ui.preview(), /\[diff\] \[mcp-windows\]/);
  assert.doesNotMatch(ui.preview(), /\[hm-shadowed\]/);
  assert.equal(ui.backups.length, 0);
  await ui.confirm('y');
  assert.equal(ui.backups.length, 1);
  assert.deepEqual(ui.backups[0].originals, new Map([[ui.hook, beforeHook], [ui.toml, beforeToml]]));
  assert.equal(read(ui.toml), afterToml);
  assert.equal(read(ui.hook), beforeHook.replaceAll('\r', ''));
});

test('#1440 [F] stops before Tier 2 mutation on denied authorization or backup failure', async (t) => {
  const ui = fixture(t, ['diff']);
  ui.services.authorizeMutation = () => false;
  await ui.press('F');
  await ui.confirm('y');
  assert.equal(ui.backups.length, 0);
  ui.services.authorizeMutation = () => true;
  ui.services.createBackup = async () => ({ ok: false, error: 'backup unavailable' });
  await ui.press('F');
  await ui.confirm('y');
  assert.match(ui.notices.at(-1).message, /backup unavailable/);
  assert.equal(read(ui.toml), beforeToml);
});

test('#1440 manual-only [F] explains the remaining findings without opening a confirmation', async (t) => {
  const ui = fixture(t, ['manual']);
  ui.state.doctorDiagnostics.items.push(
    { kind: 'path-hygiene', platform: 'win32', hygieneKind: 'skipped-wsl' },
    { kind: 'auth-perms', platform: 'win32' },
    ...['linux', 'darwin'].map((platform) => ({ kind: 'path-hygiene', platform, hygieneKind: 'dead' })),
  );
  assert.doesNotMatch(ui.panel(), /fix all|select fixable/);
  await ui.press('F');
  assert.match(ui.notices.at(-1).message, /5 manual-guided.*cannot safely auto-fix/);
  assert.ok(!ui.state.confirm && !ui.state.actionMenu);
  assert.equal(ui.backups.length, 0);
});

test('#1440 [F] counts grouped manual downgrades and ignores no-op safe fixes', async (t) => {
  const ui = fixture(t, ['safe']);
  fs.writeFileSync(ui.hook, 'echo ok\n');
  const file = path.join(path.dirname(ui.hook), 'config.yaml');
  for (const key of ['first', 'second']) {
    ui.state.doctorDiagnostics.items.push({ key, kind: 'mcp-windows', path: file });
  }
  await ui.press('F');
  assert.match(ui.notices.at(-1).message, /2 manual-guided/);
  assert.ok(!ui.state.confirm && !ui.state.actionMenu);
  assert.equal(ui.backups.length, 0);
});

test('#1440 [F] empty or individual-only findings give an actionable notice', async (t) => {
  const ui = fixture(t, ['shadow']);
  await ui.press('F');
  assert.match(ui.notices.at(-1).message, /choose which install to keep/);
  ui.state.doctorDiagnostics.items = [];
  await ui.press('F');
  assert.match(ui.notices.at(-1).message, /No Doctor fixes available/);
  assert.ok(!ui.state.confirm && !ui.state.actionMenu);
});

test('#1440 [F] excludes local npm repairs from batch counts and scope choices', async (t) => {
  const ui = fixture(t, ['npm', 'safe', 'diff']);
  assert.match(ui.panel(), /fix all \(2\)/);
  await ui.press('F');
  assert.match(ui.state.actionMenu.actions[1].label, /All fixable \(2\)/);
  await ui.choose('2');
  assert.match(ui.preview(), /postinstall individually/);
  assert.doesNotMatch(ui.preview(), /npm rebuild local/);
  await ui.confirm('\r');
  ui.state.doctorDiagnostics.items.pop();
  await ui.press('F');
  assert.ok(!ui.state.actionMenu);
  assert.match(ui.state.confirm.title, /1 Tier 1 Safe-Auto/);
  assert.match(ui.preview(), /postinstall individually/);
});

test('#1440 [F] directs npm-only repairs to individual approval', async (t) => {
  const ui = fixture(t, ['npm']);
  assert.doesNotMatch(ui.panel(), /fix all|select fixable/);
  await ui.press('F');
  assert.match(ui.notices.at(-1).message, /postinstall individually/);
  assert.ok(!ui.state.confirm && !ui.state.actionMenu);
});

test('#1440 safe-only review reports failed Tier 2 planning separately', async (t) => {
  const ui = fixture(t, ['safe', 'diff']);
  ui.state.doctorDiagnostics.items[1].path = path.join(path.dirname(ui.toml), 'missing.toml');
  const confirmSafe = t.mock.fn();
  await reviewDoctorFixAll({ state: ui.state, core: {}, services: {} }, confirmSafe);
  const [bundle, notes] = confirmSafe.mock.calls[0].arguments;
  assert.equal(bundle.tier1.length, 1);
  assert.deepEqual(bundle.failed, []);
  assert.match(notes.join(' '), /could not plan 1 fix/);
});

test('#1440 [F] explains skipped MCP fixes and streams warnings for partial file edits', async (t) => {
  const ui = fixture(t, []);
  // Do not let a native npx.exe on the host change the planner's decision.
  const originalPath = process.env.PATH;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  process.env.PATH = path.dirname(ui.toml);
  const file = path.join(path.dirname(ui.toml), 'mcp.json');
  const mcpServers = {
    skipped: { command: 'npx', args: ['a&b'] },
    eligible: { command: 'npx', args: ['example'] },
  };
  fs.writeFileSync(file, JSON.stringify({ mcpServers }), { mode: 0o600 });
  const item = (name) => ({ kind: 'mcp-windows', key: name, path: file, runner: 'npx', mcp: { name } });
  ui.state.doctorDiagnostics.items.push(item('skipped'));
  await ui.press('F');
  assert.match(ui.notices.at(-1).message, /configure a direct executable path/);
  assert.equal(ui.backups.length, 0);
  ui.state.doctorDiagnostics.items.push(item('eligible'));
  await ui.press('F');
  await ui.confirm('y');
  assert.match(ui.lines.join('\n'), /! Skipped unsafe cmd-metacharacter server/);
  const edited = JSON.parse(read(file)).mcpServers;
  assert.deepEqual(edited.skipped, mcpServers.skipped);
  assert.notEqual(edited.eligible.command, 'npx');
});

// v2.14.0 TUI/UX audit minor polish (#813): narrow Recorded Errors, Shell Profiles columns, Statuslines,
// Installed uninstall/update hints, and the Command Palette `Recorded Errors` entry.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate home/config/cache before importing app modules so the live TUI test never touches real user dirs.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-813-env-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_CONFIG = path.join(ISOLATED_ROOT, 'config');
const ISOLATED_CACHE = path.join(ISOLATED_ROOT, 'cache');
for (const d of [ISOLATED_HOME, ISOLATED_CONFIG, ISOLATED_CACHE]) fs.mkdirSync(d, { recursive: true });
const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'HM_CONFIG_DIR', 'HM_CACHE_DIR'];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
Object.assign(process.env, {
  HOME: ISOLATED_HOME,
  USERPROFILE: ISOLATED_HOME,
  APPDATA: ISOLATED_ROOT,
  LOCALAPPDATA: ISOLATED_ROOT,
  XDG_CONFIG_HOME: ISOLATED_ROOT,
  XDG_CACHE_HOME: ISOLATED_CACHE,
  HM_CONFIG_DIR: ISOLATED_CONFIG,
  HM_CACHE_DIR: ISOLATED_CACHE,
});
after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const [ansi, errorInbox, inboxKeys, modals, ecosystem, ecoTables, shell, panels, installedHints, palette, configMod, tuiMod, stateMod] =
  await Promise.all([
    import('../../src/ansi.js'),
    import('../../src/tui/error-inbox.js'),
    import('../../src/tui/keypress/error-inbox.js'),
    import('../../src/tui/modals.js'),
    import('../../src/tui/ecosystem.js'),
    import('../../src/tui/ecosystem-tables.js'),
    import('../../src/tui/shell-profiles.js'),
    import('../../src/tui/render-panels.js'),
    import('../../src/tui/installed-hints.js'),
    import('../../src/tui/palette.js'),
    import('../../src/config.js'),
    import('../../src/tui.js'),
    import('../../src/tui/state.js'),
  ]);
const { stripAnsi, visibleLength, setIconMode, setColorEnabled, isColorEnabled, icons, theme } = ansi;
const { renderErrorInboxView, renderReportTabTitle } = errorInbox;
const { handleErrorInboxKeypress } = inboxKeys;
const { renderBugReportModal } = modals;
const { buildEcosystemMasterPanel, getEcosystemItems } = ecosystem;
const { buildStatuslineTable, buildShellTable } = ecoTables;
const { buildShellProfileRows, renderShellInspector, shellPathEnvText } = shell;
const { buildInspectorPanel, buildFooter } = panels;
const { installedAppHints, installedCliHints } = installedHints;
const { buildCommandPaletteItems, filterPaletteItems } = palette;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Run `fn` under a given color and icon mode, then restore both. */
function withModes({ color = true, icon = 'unicode' } = {}, fn) {
  const prevColor = isColorEnabled();
  setColorEnabled(color);
  setIconMode(icon);
  try {
    return fn();
  } finally {
    setColorEnabled(prevColor);
    setIconMode('unicode');
  }
}

function assertBounded(lines, W, H, label) {
  assert.ok(lines.length <= H, `${label}: ${lines.length} rows > ${H}`);
  for (const l of lines) assert.ok(visibleLength(l) <= W, `${label}: row wider than ${W}: ${stripAnsi(l)}`);
}

function entry(i, extra = {}) {
  return {
    id: `e${String(i).padStart(3, '0')}`,
    fingerprint: `fp${i}`,
    count: i + 1,
    state: 'new',
    code: 'EFAIL',
    message: `boom ${i}`,
    kind: 'command',
    subcommand: 'update',
    lastSeen: '2026-12-01T10:20:30.000Z',
    issueLabels: [],
    ...extra,
  };
}

// ── 1. Recorded Errors ────────────────────────────────────────────────────────

test('#813.1: Bug Report title keeps a compact `Tab: Errors (N)` hint at 60x18 and the full hint when wide', () => {
  for (const icon of ['unicode', 'ascii']) {
    withModes({ color: false, icon }, () => {
      const body = Array.from({ length: 42 }, (_, i) => `line ${i}`).join('\n');
      const narrow = renderBugReportModal({ title: 'Bug', body, bugReportEnabled: true, errorTabCount: 2 }, 60, 18);
      assertBounded(narrow, 60, 18, `60x18 ${icon}`);
      const top = stripAnsi(narrow[0]);
      assert.match(top, /Tab: Errors \(2\)/, top);
      assert.match(top, /\d+-\d+\/\d+/, 'the scroll position stays in the right-hand title');
      if (icon === 'ascii') assert.ok(!top.includes('·'), 'ASCII mode uses `|` as the separator');

      const wide = stripAnsi(renderBugReportModal({ title: 'Bug', body: 'x', bugReportEnabled: true, errorTabCount: 2 }, 100, 28)[0]);
      assert.match(wide, /Bug Report Preview .{1} Tab: Recorded Errors \(2\)/);

      const none = stripAnsi(renderBugReportModal({ title: 'Bug', body: 'x', bugReportEnabled: true, errorTabCount: 0 }, 60, 18)[0]);
      assert.ok(!none.includes('Tab:'), 'no tab hint when the Recorded Errors tab is empty');
    });
  }
});

test('#813.1: renderReportTabTitle degrades in order and treats bad counts as zero', () => {
  withModes({ color: false }, () => {
    assert.equal(stripAnsi(renderReportTabTitle(3, 200, '·')), 'Bug Report Preview · Tab: Recorded Errors (3)');
    assert.equal(stripAnsi(renderReportTabTitle(3, 30, '·')), 'Bug Report · Tab: Errors (3)');
    assert.equal(stripAnsi(renderReportTabTitle(3, 5, '·')), 'Tab: Errors (3)');
    for (const bad of [undefined, null, 'x', -4, NaN]) {
      assert.equal(stripAnsi(renderReportTabTitle(bad, 200, '·')), 'Bug Report Preview');
    }
  });
});

test('#813.1: Recorded Errors empty state wraps at narrow widths instead of clipping', () => {
  for (const [W, H] of [[40, 10], [60, 18], [96, 28]]) {
    withModes({ color: false }, () => {
      const lines = renderErrorInboxView({ entries: [] }, W, H);
      assertBounded(lines, W, H, `${W}x${H}`);
      const flat = stripAnsi(lines.join(' ')).replace(/[│|]/g, ' ').replace(/\s+/g, ' ');
      assert.match(flat, /No errors recorded\. hm records redacted errors here when a command fails\./, `${W}x${H}: ${flat}`);
    });
  }
});

test('#813.1: the selected Recorded Errors row carries icons.pointer under NO_COLOR (unicode and ASCII)', () => {
  for (const icon of ['unicode', 'ascii']) {
    withModes({ color: false, icon }, () => {
      const inbox = { entries: [entry(0), entry(1), entry(2)], selected: 1 };
      const rows = renderErrorInboxView(inbox, 60, 18).map(stripAnsi);
      const sel = rows.find((r) => r.includes('e001'));
      const other = rows.find((r) => r.includes('e000'));
      assert.ok(sel.includes(`${icons.pointer} e001`), `selected row: ${sel}`);
      assert.ok(!other.includes(icons.pointer), `unselected row: ${other}`);
      assert.equal(icons.pointer, icon === 'ascii' ? '>' : '▸');
    });
  }
});

test('#813.1: a non-string lastSeen never crashes the Recorded Errors render', () => {
  for (const lastSeen of [undefined, null, 1733000000000, { at: 'x' }, '']) {
    withModes({ color: false }, () => {
      const lines = renderErrorInboxView({ entries: [entry(0, { lastSeen })], selected: 0 }, 60, 18);
      assertBounded(lines, 60, 18, `lastSeen=${JSON.stringify(lastSeen)}`);
      assert.match(stripAnsi(lines.join('\n')), /Last seen: — /);
    });
  }
});

test('#813.1: PageUp/PageDown move the Recorded Errors selection by one visible page and clamp', async () => {
  const inbox = { entries: Array.from({ length: 30 }, (_, i) => entry(i)), selected: 0 };
  const bm = { view: 'errors', errorInbox: inbox };
  const ctx = { state: { bugReportModal: bm }, core: { render: () => {} }, actions: {} };
  withModes({ color: false }, () => renderErrorInboxView(inbox, 60, 18));
  const page = inbox.pageSize;
  assert.ok(page >= 1 && page < 30, `renderer records the page size (${page})`);

  await handleErrorInboxKeypress(ctx, '', { name: 'pagedown' });
  assert.equal(inbox.selected, page);
  for (let i = 0; i < 10; i++) await handleErrorInboxKeypress(ctx, '', { name: 'pagedown' });
  assert.equal(inbox.selected, 29, 'PageDown clamps at the last entry');
  await handleErrorInboxKeypress(ctx, '', { name: 'pageup' });
  assert.equal(inbox.selected, 29 - page);
  for (let i = 0; i < 10; i++) await handleErrorInboxKeypress(ctx, '', { name: 'pageup' });
  assert.equal(inbox.selected, 0, 'PageUp clamps at the first entry');

  // Before the first render there is no measured page; fall back to 5 rows. An empty inbox stays at 0.
  const fresh = { entries: Array.from({ length: 12 }, (_, i) => entry(i)), selected: 0 };
  await handleErrorInboxKeypress({ ...ctx, state: { bugReportModal: { view: 'errors', errorInbox: fresh } } }, '', { name: 'pagedown' });
  assert.equal(fresh.selected, 5);
  const empty = { entries: [], selected: 0 };
  await handleErrorInboxKeypress({ ...ctx, state: { bugReportModal: { view: 'errors', errorInbox: empty } } }, '', { name: 'pagedown' });
  assert.equal(empty.selected, 0);
});

// ── 2. Shell Profiles ─────────────────────────────────────────────────────────

const PROFILE = {
  id: 'zshrc',
  name: '.zshrc',
  shell: 'zsh',
  path: path.join(ISOLATED_HOME, '.zshrc'),
  displayPath: '~/.zshrc',
  exists: true,
  size: 120,
  modified: '2026-12-01T00:00:00.000Z',
  pathAdditions: ['~/bin', '~/.local/bin', '/opt/tool/bin'],
  aiEnvNames: ['ANTHROPIC_MODEL', 'OPENAI_BASE_URL'],
  drift: { status: 'not-backed-up' },
};

test('#813.2: shellPathEnvText summarizes counts and omits the AI part when no AI variable is set', () => {
  assert.equal(shellPathEnvText(PROFILE), 'PATH+3 · AI env 2');
  assert.equal(shellPathEnvText({ pathAdditions: [], aiEnvNames: [] }), 'PATH+0');
  assert.equal(shellPathEnvText(null), 'PATH+0');
  assert.equal(shellPathEnvText({ pathAdditions: 'x', aiEnvNames: 7 }), 'PATH+0');
});

test('#813.2: Shell Profiles master table renders PROFILE | SHELL | PATH / AI ENV | BACKUP columns', () => {
  const state = { tab: 3, tabFilter: { ecosystem: 'shell' }, shellProfiles: [PROFILE], ecosystem: {}, selected: {} };
  for (const icon of ['unicode', 'ascii']) {
    for (const [W, H] of [[60, 18], [90, 24], [140, 40]]) {
      withModes({ color: false, icon }, () => {
        const lines = buildEcosystemMasterPanel(state, W, H);
        assertBounded(lines, W, H, `shell ${icon} ${W}x${H}`);
        const plain = lines.map(stripAnsi);
        const header = plain.find((l) => l.includes('PROFILE'));
        assert.ok(header, `header row at ${W}`);
        assert.match(header, /PROFILE\s+SHELL\s+PATH \/ AI\s/);
        assert.ok(!header.includes('TYPE'), 'the generic TYPE column is gone');
        const row = plain.find((l) => l.includes('~/.zshrc'));
        assert.match(row, /~\/\.zshrc\s+zsh\s+PATH\+3/);
        if (W >= 90) assert.match(row, /PATH\+3 . AI env 2\s+\S+ no backup/);
      });
    }
  }
});

test('#813.2: buildShellTable passes values through sanitizeText and never shows AI variable values', () => {
  withModes({ color: false }, () => {
    const [row] = buildShellProfileRows([{ ...PROFILE, displayPath: '~/.zshrc\u001b[31m', shell: 'zsh\u0007' }]);
    const table = buildShellTable(80, { statusBadge: () => 'B', harnessLabel: (id) => id });
    const line = table.renderDataRow(row, true);
    assert.ok(!line.includes('\u001b[31m') && !line.includes('\u0007'), JSON.stringify(line));
    assert.ok(!/ANTHROPIC_MODEL|OPENAI_BASE_URL/.test(line), 'only counts reach the row');
  });
});

test('#813.2: Shell inspector uses fitActionHints keycaps for v/d/h/u and stays within narrow widths', () => {
  const helpers = { sep: '---', kvRow: (k, v) => `${k}: ${v}` };
  const backed = buildShellProfileRows([{ ...PROFILE, drift: { status: 'changed', snapshotId: 'snap-1' } }])[0];
  const unbacked = buildShellProfileRows([PROFILE])[0];
  const deleted = buildShellProfileRows([{ ...PROFILE, exists: false, drift: { status: 'missing', snapshotId: 'snap-1' } }])[0];
  withModes({ color: false }, () => {
    const wide = stripAnsi(renderShellInspector(backed, 90, helpers).at(-1));
    for (const key of ['v', 'd', 'h', 'u', 'Enter']) assert.ok(wide.includes(`${key}]`) || wide.includes(` ${key} `), `${key} keycap: ${wide}`);
    assert.match(wide, /u\]? restore/);
    assert.match(stripAnsi(renderShellInspector(unbacked, 90, helpers).at(-1)), /r\]? refresh/);
    assert.ok(!/v\]? preview/.test(stripAnsi(renderShellInspector(deleted, 90, helpers).at(-1))), 'no preview for a deleted profile');
    for (const W of [24, 32, 40]) {
      const last = renderShellInspector(backed, W, helpers).at(-1);
      assert.ok(visibleLength(last) <= W, `hint row fits ${W}: ${stripAnsi(last)}`);
      assert.match(stripAnsi(last), /Enter/, 'the primary Enter hint survives narrow widths');
    }
    assert.ok(!renderShellInspector(backed, 90, { ...helpers, isPopup: true }).some((l) => /Enter/.test(stripAnsi(l))), 'popup omits hints');
  });
});

test('#813.2: docs/tui-guide.md documents the Shell Profiles d/h/u keys', () => {
  const guide = fs.readFileSync(path.join(ROOT, 'docs', 'tui-guide.md'), 'utf8');
  assert.match(guide, /\| `Ecosystem` \(Shell Profiles\) \| `d` \/ `h` \/ `u` \|/);
  assert.match(guide, /`PROFILE`, `SHELL`, `PATH \/ AI ENV`, and `BACKUP`/);
});

// ── 3. Statuslines ────────────────────────────────────────────────────────────

function statusline(extra = {}) {
  return {
    id: `statusline:claude:Global:statusLine:${extra.key || 'statusLine'}`,
    kind: 'statusline',
    harness: 'claude',
    scope: 'Global',
    path: path.join(ISOLATED_HOME, '.claude', 'settings.json'),
    key: 'statusLine',
    format: 'command',
    configured: true,
    command: 'npx -y ccstatusline@latest',
    segments: [],
    enabled: true,
    broken: false,
    issue: null,
    detail: 'npx -y ccstatusline@latest',
    ...extra,
  };
}

test('#813.3: Statuslines sort with an explicit rank after shell profiles and before unknown kinds', () => {
  const state = {
    tabFilter: { ecosystem: 'all' },
    tabSort: { ecosystem: 'type' },
    shellProfiles: [PROFILE],
    ecosystem: { statuslines: [statusline({ key: 'aaa-first-by-name' })] },
  };
  const kinds = getEcosystemItems(state).map((r) => r.kind);
  assert.ok(kinds.indexOf('shell') < kinds.indexOf('statusline'), kinds.join(','));
});

test('#813.3: Ecosystem search matches the statusline command', () => {
  const base = {
    tabFilter: { ecosystem: 'statusline' },
    ecosystem: { statuslines: [statusline({ detail: '' }), statusline({ key: 'other', command: 'starship prompt', detail: '' })] },
  };
  const hits = getEcosystemItems({ ...base, filter: 'ccstatusline' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].statusline.command, 'npx -y ccstatusline@latest');
  assert.equal(getEcosystemItems({ ...base, filter: 'starship' }).length, 1);
  assert.equal(getEcosystemItems({ ...base, filter: 'no-such-statusline' }).length, 0);
});

test('#813.3: a broken statusline renders its issue in theme.err; a healthy one stays muted', () => {
  withModes({ color: true }, () => {
    const errOpen = theme.err('\u0000').split('\u0000')[0];
    assert.ok(errOpen.length > 0, 'precondition: theme.err emits SGR when color is on');
    const table = buildStatuslineTable(100, { statusBadge: () => 'B', harnessLabel: (id) => id });
    const broken = { name: 'statusLine', source: 'Claude Code (Global)', statusline: statusline({ broken: true, issue: 'Statusline command not found on PATH: foo' }) };
    const healthy = { name: 'statusLine', source: 'Claude Code (Global)', statusline: statusline() };
    const brokenRow = table.renderDataRow(broken, false);
    assert.ok(brokenRow.includes(errOpen), 'broken issue uses the error color');
    assert.match(stripAnsi(brokenRow), /Statusline command not found/);
    assert.ok(!table.renderDataRow(healthy, false).includes(errOpen), 'healthy row has no error color');
    // A broken record without an issue string still says why.
    assert.match(stripAnsi(table.renderDataRow({ ...broken, statusline: statusline({ broken: true, issue: null, detail: '' }) }, false)), /broken statusline/);
  });
});

// ── 4. Installed inspector and footer hints ───────────────────────────────────

const keysOf = (hints) => hints.map((h) => h.key);

test('#813.4: app and CLI hint builders surface u update and X uninstall, with X dropped first', () => {
  assert.deepEqual(keysOf(installedAppHints({ itemKind: 'app', launchAction: { cmd: 'open' } })), ['l', 'u', 'X', 'a']);
  assert.deepEqual(keysOf(installedAppHints({ itemKind: 'app' })), ['u', 'X', 'a']);
  assert.deepEqual(keysOf(installedCliHints({ itemKind: 'cli', updateAction: { cmd: 'npm' }, inPath: true })), ['X', 'u']);
  assert.deepEqual(keysOf(installedCliHints({ itemKind: 'tui', health: 'needs-repair', inPath: true })), ['X', 'u']);
  assert.deepEqual(
    keysOf(installedCliHints({ itemKind: 'cli', inPath: false, addToPathAction: {}, duplicates: [1], doctorAction: {} })),
    ['x', 'p', 'd', 'X', 'Enter']
  );
});

test('#813.4: Installed inspector shows u update and X uninstall for apps and CLIs at every width', () => {
  const app = { itemKind: 'app', id: 'cursor', name: 'Cursor', vendor: 'Anysphere', version: '1.0.0', source: 'Homebrew', launchAction: { cmd: 'open' } };
  const cli = { itemKind: 'cli', id: 'claude', name: 'Claude Code', vendor: 'Anthropic', updateStatus: 'outdated', inPath: true, updateAction: { cmd: 'npm', label: 'npm i -g x' } };
  for (const icon of ['unicode', 'ascii']) {
    withModes({ color: false, icon }, () => {
      for (const [item, primary] of [[app, 'toggle apps'], [cli, 'update']]) {
        const wide = buildInspectorPanel({ tab: 0, inspectorScroll: 0 }, 70, 30, { itemOverride: item }).map(stripAnsi).join('\n');
        assert.match(wide, /uninstall/, `${item.itemKind} wide`);
        assert.match(wide, /update/, `${item.itemKind} wide`);
        for (const W of [30, 44]) {
          const lines = buildInspectorPanel({ tab: 0, inspectorScroll: 0 }, W, 30, { itemOverride: item });
          assertBounded(lines, W, 30, `${item.itemKind} ${icon} ${W}`);
          assert.ok(lines.map(stripAnsi).some((l) => l.includes(primary)), `${item.itemKind} keeps ${primary} at ${W}`);
        }
      }
    });
  }
});

test('#813.4: Installed footer keeps #754 five-item budget while palette exposes u update and X uninstall', () => {
  const base = {
    config: { ...configMod.DEFAULT_CONFIG, viewMode: 'simple', reducedMotion: true },
    appVersion: '2.5.0',
    harnesses: [{ id: 'claude', name: 'Claude Code', vendor: 'Anthropic', installed: true, inPath: true, installedVersion: '2.0.0', latestVersion: '2.1.0', updateStatus: 'outdated', health: 'ok', updateAction: { cmd: 'npm', label: 'npm i -g @anthropic-ai/claude-code' } }],
    detectDesktopApps: true,
    desktopInfo: {
      available: true,
      appxAvailable: false,
      apps: [],
      installed: [{ id: 'cursor-app', name: 'Cursor', installed: true, version: '0.45.0', source: 'installer', installPath: '/opt/cursor', runtime: { running: false, pidCount: 0, ramBytes: 0 } }],
    },
    doctorDiagnostics: { items: [], summary: { errors: 0, warnings: 0, info: 0, total: 0 } },
  };
  const cliState = stateMod.createInitialTuiState({ ...base, selected: [0, 0, 0, 0] });
  const appState = stateMod.createInitialTuiState({ ...base, selected: [1, 0, 0, 0] });
  withModes({ color: false }, () => {
    const appWide = stripAnsi(buildFooter(appState, 200));
    const cliWide = stripAnsi(buildFooter(cliState, 200));
    assert.match(appWide, /\[l\] launch/, appWide);
    assert.match(cliWide, /\[u\] update|\[U\] update all/, cliWide);
    for (const W of [60, 80, 120]) {
      for (const st of [appState, cliState]) assert.ok(visibleLength(buildFooter(st, W)) <= W);
    }
    const paletteIds = buildCommandPaletteItems(appState, {}).map((i) => i.id);
    assert.ok(paletteIds.includes('key:installed:u') && paletteIds.includes('key:installed:X'), 'palette exposes u and X on Installed');
  });
});

// ── 5. Command Palette ────────────────────────────────────────────────────────

test('#813.5: Command Palette has a Recorded Errors entry that opens the errors tab directly', () => {
  const calls = [];
  const items = buildCommandPaletteItems({ errorInboxUnfiled: 3 }, { openBugReport: (o) => calls.push(o) });
  const entryItem = items.find((i) => i.id === 'action:recorded-errors');
  assert.ok(entryItem, 'entry exists');
  assert.equal(entryItem.label, 'Recorded Errors');
  assert.equal(entryItem.badge, '3 new');
  entryItem.run();
  assert.deepEqual(calls, [{ view: 'errors' }]);
  assert.equal(filterPaletteItems(items, 'recorded errors')[0]?.id, 'action:recorded-errors');
  const quiet = buildCommandPaletteItems({}, {}).find((i) => i.id === 'action:recorded-errors');
  assert.equal(quiet.badge, undefined, 'no badge when nothing waits for upload');
  assert.doesNotThrow(() => quiet.run(), 'a missing action is a no-op');
  // The existing bug-report entry still opens the report tab.
  const reportCalls = [];
  buildCommandPaletteItems({}, { openBugReport: (o) => reportCalls.push(o) }).find((i) => i.id === 'action:report-bug').run();
  assert.deepEqual(reportCalls, [undefined]);
});

function createMockTty({ cols = 110, rows = 30 } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdin.isTTY = true;
  stdout.isTTY = true;
  stderr.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdin.setRawMode = () => stdin;
  stdout.resume();
  return { stdin, stdout, stderr, signalTarget: new EventEmitter(), exitFn: () => {} };
}

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

test('#813.5: live TUI: palette `Recorded Errors` opens the bug report straight on the errors view', async () => {
  const tty = createMockTty();
  let ctl;
  try {
    ctl = await tuiMod.runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      stderr: tty.stderr,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      skipInitialRefresh: true,
      initialState: { config: { ...configMod.DEFAULT_CONFIG, viewMode: 'full' } },
      services: { configFileExists: () => true, loadConfig: () => ({ ...configMod.DEFAULT_CONFIG, viewMode: 'full' }) },
    });
    tty.stdin.write(':');
    await tick();
    assert.ok(ctl.state.paletteModal, 'palette opens');
    tty.stdin.write('Recorded Errors');
    await tick();
    tty.stdin.write('\r');
    for (let i = 0; i < 100 && !ctl.state.bugReportModal; i++) await tick(20);
    assert.ok(ctl.state.bugReportModal, 'bug report modal opened');
    assert.equal(ctl.state.bugReportModal.view, 'errors');
    assert.ok(ctl.state.bugReportModal.errorInbox, 'errors view has its inbox state');
  } finally {
    try {
      ctl?.exit?.(0);
    } catch {}
  }
});

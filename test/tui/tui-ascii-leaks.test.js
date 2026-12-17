// `--ascii` TUI frames must be pure 7-bit ASCII on every screen and modal (#510).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ascii-510-'));
process.env.HM_CONFIG_DIR = path.join(root, 'config');
process.env.HM_CACHE_DIR = path.join(root, 'cache');

const { runTui } = await import('../../src/tui.js');
const { stripAnsi, visibleLength, setIconMode, setColorEnabled, isAsciiMode, getSpinnerFrame, SPINNER_FRAMES, SPINNER_FRAMES_ASCII, SPINNER_CYCLE, listThemes, buildAsciiFrame } = await import('../../src/ansi.js');
const { renderFrame } = await import('../../src/tui/render.js');
const { createInitialTuiState } = await import('../../src/tui/state.js');

const { auditAsciiScreens } = await import('../../scripts/lib/ascii-tui-audit.mjs');
const { findAsciiModeViolation } = await import('../../scripts/smoke-remote.mjs');
const { resolveRemoteTarget } = await import('../../src/remote/client.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const COLS = 140;
const ROWS = 40;

function createTty() {
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin });
  const stdout = new PassThrough();
  Object.assign(stdout, { isTTY: true, columns: COLS, rows: ROWS });
  const chunks = [];
  stdout.on('data', (chunk) => chunks.push(String(chunk)));
  return { stdin, stdout, chunks };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

async function press(stdin, keys) {
  stdin.write(keys);
  await settle();
}

function harness() {
  return {
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    category: 'CLI',
    installed: true,
    installedVersion: '2.1.341',
    latestVersion: '2.1.341',
    status: 'up-to-date',
    health: 'ok',
    activePath: '/usr/local/bin/claude',
    installations: [],
    duplicates: [],
  };
}

function assertAsciiFrame(ctl, label) {
  for (const [cols, rows] of [[COLS, ROWS], [60, 18]]) {
    const lines = stripAnsi(renderFrame(ctl.state, cols, rows)).split('\n');
    for (const [i, line] of lines.entries()) {
      const bad = line.match(/[^\x20-\x7e]/u);
      assert.equal(
        bad,
        null,
        `${label} ${cols}x${rows} row ${i + 1}: U+${bad?.[0].codePointAt(0).toString(16).toUpperCase()} in "${line.trim()}"`
      );
      assert.ok(visibleLength(line) <= cols, `${label} ${cols}x${rows} row ${i + 1} overflows`);
    }
  }
}

test('#510: every --ascii --no-color screen and modal renders zero non-ASCII characters', async () => {
  const tty = createTty();
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: new PassThrough(),
    exitFn: () => {},
    env: { HM_NO_WELCOME: '1', NO_COLOR: '1', TERM: 'xterm-256color' },
    flags: new Set(['--ascii', '--no-color']),
    iconOverride: 'ascii',
    escapeCodeTimeout: 10,
    skipInitialRefresh: true,
    inventoryCache: false,
  });
  setColorEnabled(false);
  try {
    const { state } = ctl;
    state.harnesses = [harness()];
    // A lone ESC is only delivered after readline's escape-sequence timeout.
    const esc = async () => {
      await press(tty.stdin, '\x1b');
      await new Promise((resolve) => setTimeout(resolve, 550));
    };

    state.loading = true;
    for (let spinIdx = 0; spinIdx < 10; spinIdx++) {
      state.spinIdx = spinIdx;
      assertAsciiFrame(ctl, `spinner ${spinIdx}`);
    }
    state.loading = false;

    assertAsciiFrame(ctl, 'installed (simple)');
    await press(tty.stdin, 'V');
    assertAsciiFrame(ctl, 'installed (full)');

    for (const [key, name] of [['2', 'discover'], ['3', 'doctor'], ['4', 'ecosystem']]) {
      await press(tty.stdin, key);
      assertAsciiFrame(ctl, name);
      for (let i = 0; i < 4; i++) {
        await press(tty.stdin, '\x1b[B');
        assertAsciiFrame(ctl, `${name} row ${i + 1}`);
      }
      if (name === 'discover') {
        await press(tty.stdin, ']');
        assertAsciiFrame(ctl, 'discover accordion');
      }
    }
    await press(tty.stdin, '1');

    for (const [key, field] of [
      [' ', 'detailPopup'],
      ['P', 'settingsModal'],
      ['t', 'themeModal'],
      [':', 'paletteModal'],
      ['!', 'bugReportModal'],
      ['\r', 'actionMenu'],
      ['?', null],
    ]) {
      await press(tty.stdin, key);
      if (field) assert.ok(state[field], `${field} did not open`);
      assertAsciiFrame(ctl, field || 'help');
      await esc();
    }

    for (const [query, field] of [
      ['About harness-mgr', 'aboutModal'],
      ['Welcome', 'welcomeModal'],
      ['Backups', 'backupModal'],
      ['Notices', 'noticesModal'],
      ['Processes', 'psModal'],
    ]) {
      await press(tty.stdin, ':');
      for (const ch of query) tty.stdin.write(ch);
      await settle();
      await press(tty.stdin, '\r');
      assert.ok(state[field], `${field} did not open (palette: ${query})`);
      assertAsciiFrame(ctl, field);
      await esc();
      if (state[field]) await esc();
    }

    // Everything written to the terminal, including the OSC tab title.
    const leaked = tty.chunks.join('').match(/.{0,30}[^\x00-\x7f].{0,30}/u);
    assert.equal(leaked, null, `terminal output leaked: ${JSON.stringify(leaked?.[0])}`);
    assert.equal(isAsciiMode(), false, 'rendering must not leave process-wide ASCII text mode on');
  } finally {
    ctl.exitAltScreen?.();
    setIconMode('unicode');
  }
});

test('#510: Discover STARS placeholder is a single ASCII dash', () => {
  setIconMode('ascii');
  try {
    const state = createInitialTuiState();
    state.tab = 1;
    state.discoverCatalog = [{ id: 'x', name: 'Nostars', discoverKind: 'cli', vendor: 'V', category: 'CLI' }];
    const frame = stripAnsi(renderFrame(state, COLS, ROWS));
    assert.match(frame, /STARS/);
    assert.match(frame, /Nostars\s+-\s/);
    assert.doesNotMatch(frame, /Nostars\s+--/);
  } finally {
    setIconMode('unicode');
  }
});

test('#510: the spinner cycles | / - \\ under ASCII icons and stays braille otherwise', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => getSpinnerFrame(i, true)), ['|', '/', '-', '\\', '|']);
  assert.equal(getSpinnerFrame(0, false), SPINNER_FRAMES[0]);
  assert.equal(SPINNER_CYCLE % SPINNER_FRAMES.length, 0);
  assert.equal(SPINNER_CYCLE % SPINNER_FRAMES_ASCII.length, 0);
});

test('#510: the smoke audit reports a leaked glyph and a modal that did not open', async () => {
  let modal = null;
  const call = async (method, params) => {
    if (method === 'key' && params.key === '?') modal = 'help';
    if (method === 'key' && params.key === 'Escape') modal = null;
    if (method === 'screen') return { text: modal === 'help' ? 'Help · keys' : 'plain', activeModal: modal };
    return { activeModal: modal };
  };
  const { failures } = await auditAsciiScreens({ call, findViolation: findAsciiModeViolation });
  assert.ok(failures.some((f) => f.label === 'help' && f.detail === 'non-ASCII U+B7'));
  assert.ok(failures.some((f) => f.label === 'about' && f.detail.startsWith('expected modal about')));
});

test('#510: an applied filter renders as typed on every tab, and the bundled theme name folds', () => {
  setIconMode('ascii');
  try {
    for (const tab of [0, 1, 2, 3]) {
      const state = createInitialTuiState({ config: { ui: { viewMode: 'full' } } });
      state.tab = tab;
      state.filter = 'a\u2014b';
      assert.ok(stripAnsi(renderFrame(state, COLS, ROWS)).includes('/a\u2014b'), `tab ${tab}`);
    }
  } finally {
    setIconMode('unicode');
  }
  const rose = listThemes().find((t) => t.id.startsWith('rose'));
  assert.equal(rose.name, 'Ros\u00e9 Pine');
  assert.equal(buildAsciiFrame(() => rose.name), 'Rose Pine');
});

test('#510: on Windows a sandbox session file resolves only with its own session directory', () => {
  const sessionDir = fs.mkdtempSync(path.join(root, 'sandbox-sessions-'));
  const sessionFile = path.join(sessionDir, 'session-1.json');
  fs.writeFileSync(sessionFile, JSON.stringify({ pid: 1, token: 'sandbox', httpUrl: 'http://127.0.0.1:9' }), { mode: 0o600 });
  const env = {};
  assert.equal(resolveRemoteTarget({ sessionFile, sessionDir, env, isWin: true }).token, 'sandbox');
  assert.throws(() => resolveRemoteTarget({ sessionFile, env, isWin: true }), /session/i);
});

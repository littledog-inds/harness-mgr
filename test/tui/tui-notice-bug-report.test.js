// Footer warning/error notice report shortcut and direct Recorded Errors / notice routing via `!` (#863).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { rmTemp } from '../helpers/rm-temp.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-863-notice-'));
const ISOLATED_HOME = path.join(ROOT, 'home');
const PROCESS_CONFIG = path.join(ROOT, 'process-config');
fs.mkdirSync(ISOLATED_HOME, { recursive: true });
fs.mkdirSync(PROCESS_CONFIG, { recursive: true });

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'HM_CONFIG_DIR',
  'HM_CACHE_DIR',
  'HM_OFFLINE',
];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
Object.assign(process.env, {
  HOME: ISOLATED_HOME,
  USERPROFILE: ISOLATED_HOME,
  APPDATA: ROOT,
  LOCALAPPDATA: ROOT,
  XDG_CONFIG_HOME: ROOT,
  XDG_CACHE_HOME: path.join(ROOT, 'cache'),
  HM_CONFIG_DIR: PROCESS_CONFIG,
  HM_CACHE_DIR: path.join(ROOT, 'cache'),
});
delete process.env.HM_OFFLINE;

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ROOT);
});

const journal = await import('../../src/error-journal.js');
const { DEFAULT_CONFIG } = await import('../../src/config.js');
const { stripAnsi, setIconMode, visibleLength } = await import('../../src/ansi.js');
const { renderFooterNotice, buildFooter } = await import('../../src/tui/render-panels.js');
const { resolveBugReportActiveContext } = await import('../../src/tui/error-inbox.js');
const { createInitialTuiState } = await import('../../src/tui/state.js');
const { runTui } = await import('../../src/tui.js');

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

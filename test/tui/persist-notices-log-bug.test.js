import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-864-')));
const ISOLATED_HOME = path.join(ROOT, 'home');
const ISOLATED_CONFIG = path.join(ROOT, 'config');
const ISOLATED_CACHE = path.join(ROOT, 'cache');
for (const d of [ISOLATED_HOME, ISOLATED_CONFIG, ISOLATED_CACHE]) {
  fs.mkdirSync(d, { recursive: true });
}

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'HM_CONFIG_DIR',
  'HM_CACHE_DIR',
];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
Object.assign(process.env, {
  HOME: ISOLATED_HOME,
  USERPROFILE: ISOLATED_HOME,
  APPDATA: ROOT,
  LOCALAPPDATA: ROOT,
  XDG_CONFIG_HOME: ROOT,
  XDG_CACHE_HOME: ISOLATED_CACHE,
  HM_CONFIG_DIR: ISOLATED_CONFIG,
  HM_CACHE_DIR: ISOLATED_CACHE,
});

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ROOT);
});

const [
  activityLog,
  tuiActivity,
  noticesModal,
  bugReportMod,
  ansiMod,
  configMod,
  tuiMod,
  tuiStateMod,
  renderPanelsMod,
] = await Promise.all([
  import('../../src/activity-log.js'),
  import('../../src/tui/actions/activity.js'),
  import('../../src/tui/notices-modal.js'),
  import('../../src/bug-report.js'),
  import('../../src/ansi.js'),
  import('../../src/config.js'),
  import('../../src/tui.js'),
  import('../../src/tui/state.js'),
  import('../../src/tui/render-panels.js'),
]);

const {
  ACTIVITY_ACTIONS,
  ACTIVITY_LOG_FILENAME,
  ACTIVITY_LOG_MAX_ENTRIES,
  appendActivity,
  readActivityLog,
  sanitizeActivityEntry,
} = activityLog;
const { recordTuiNotice, recordTuiActivity, noticeLevelToOutcome, loadPersistedActivity } = tuiActivity;
const {
  buildNoticesModal,
  buildNoticesSelectableItems,
  deduplicatePersistedActivity,
  buildBugReportOptsForNoticeItem,
  outcomeToNoticeLevel,
} = noticesModal;
const { buildBugReportDraft, canSubmitBugReportViaGh } = bugReportMod;
const { stripAnsi, setIconMode, setColorEnabled } = ansiMod;
const { DEFAULT_CONFIG } = configMod;
const { runTui } = tuiMod;
const { getTopActiveModal } = tuiStateMod;
const { renderFooterNotice } = renderPanelsMod;

let dirSeq = 0;
function makeConfigDir() {
  const dir = path.join(ROOT, `cfg-${++dirSeq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Assemble synthetic secrets at runtime so no literal token appears in source.
const FAKE_TOKEN = ['ghp_', 'AbC123', 'Def456', 'Ghi789', 'Jkl012', 'Mno345'].join('');
const FAKE_ENV_VAL = ['Super', 'Secret', 'EnvVal99'].join('');

function runHm(args, configDir) {
  const home = path.join(configDir, 'home');
  fs.mkdirSync(home, { recursive: true });
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: home,
      USERPROFILE: home,
      APPDATA: configDir,
      LOCALAPPDATA: configDir,
      XDG_CONFIG_HOME: configDir,
      XDG_CACHE_HOME: path.join(configDir, 'cache'),
      HM_CONFIG_DIR: configDir,
      HM_NO_AUTO_BACKUP: '1',
      HM_CACHE_DIR: path.join(configDir, 'cache'),
      NO_COLOR: '1',
      PAGER: '',
    },
  });
}

function createMockTty(cols = 100, rows = 30) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.setRawMode = (mode) => {
    stdin.isRaw = Boolean(mode);
  };
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.chunks = [];
  stdout.write = (chunk) => {
    stdout.chunks.push(String(chunk));
    return true;
  };
  const signalTarget = new EventEmitter();
  const exitCodes = [];
  return { stdin, stdout, signalTarget, exitCodes, exitFn: (code) => exitCodes.push(code) };
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function sendKey(stdin, seq, waitMs = 30) {
  stdin.write(seq);
  await delay(waitMs);
}

async function waitFor(pred, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return true;
    await delay(20);
  }
  return Boolean(pred());
}

test('#864 recordTuiNotice: persists all redacted levels, suppresses noise/duplicates, respects opt-out & rotation, and renders in hm log', () => {
  assert.ok(ACTIVITY_ACTIONS.includes('notice'), 'notice must be a valid activity action');
  assert.equal(noticeLevelToOutcome('error'), 'failed');
  assert.equal(noticeLevelToOutcome('warn'), 'warn');
  assert.equal(noticeLevelToOutcome('ok'), 'ok');
  assert.equal(noticeLevelToOutcome('info'), 'info');
  assert.equal(outcomeToNoticeLevel('failed'), 'error');
  assert.equal(outcomeToNoticeLevel('warn'), 'warn');

  const dir = makeConfigDir();
  const baseTs = Date.parse('2026-04-01T12:00:00.000Z');

  // Persist warn, error, ok, and info notices with secret/env/auth-path redaction
  const warnEntry = {
    ts: baseTs,
    level: 'warn',
    text: `Registry fallback using token=${FAKE_TOKEN} API_KEY=${FAKE_ENV_VAL} /Users/alice/.ssh/id_rsa`,
  };
  const errEntry = { ts: baseTs + 1000, level: 'error', text: 'Refresh failed: upstream timeout' };
  const okEntry = { ts: baseTs + 2000, level: 'ok', text: 'Local host refreshed' };
  const infoEntry = { ts: baseTs + 3000, level: 'info', text: 'Discover catalog is up to date' };

  const r1 = recordTuiNotice(warnEntry, { configDir: dir, config: { activityLogEnabled: true }, now: baseTs });
  assert.equal(r1.written, true);
  assert.equal(warnEntry.persistedTimestamp, '2026-04-01T12:00:00.000Z');
  assert.equal(recordTuiNotice(errEntry, { configDir: dir, config: { activityLogEnabled: true }, now: baseTs + 1000 }).written, true);
  assert.equal(recordTuiNotice(okEntry, { configDir: dir, config: { activityLogEnabled: true }, now: baseTs + 2000 }).written, true);
  assert.equal(recordTuiNotice(infoEntry, { configDir: dir, config: { activityLogEnabled: true }, now: baseTs + 3000 }).written, true);

  // Empty and policy-only noise are suppressed
  assert.equal(recordTuiNotice({ level: 'warn', text: '   ' }, { configDir: dir, enabled: true }).written, false);
  assert.equal(
    recordTuiNotice({ level: 'error', text: 'MUTATION_FORBIDDEN: read-only remote client' }, { configDir: dir, enabled: true }).reason,
    'policy-noise'
  );

  // Rapid duplicate notice within dedupe window is suppressed; after window it persists again
  assert.equal(
    recordTuiNotice({ level: 'ok', text: 'Local host refreshed' }, { configDir: dir, enabled: true, now: baseTs + 4000 }).reason,
    'duplicate'
  );
  assert.equal(
    recordTuiNotice({ level: 'ok', text: 'Local host refreshed' }, { configDir: dir, enabled: true, now: baseTs + 20_000 }).written,
    true
  );

  // Error toast immediately restating a failed TUI activity is not duplicated
  const failNow = Date.now();
  recordTuiActivity(
    { action: 'update', targets: ['Claude'], outcome: 'failed', summary: 'Updating Claude', error: 'npm ERR! EACCES denied' },
    { configDir: dir, config: { activityLogEnabled: true } }
  );
  const dupToast = recordTuiNotice(
    { level: 'error', text: 'Update failed: npm ERR! EACCES denied' },
    { configDir: dir, config: { activityLogEnabled: true }, now: failNow + 100 }
  );
  assert.equal(dupToast.written, false);
  assert.equal(dupToast.reason, 'recent-failure');

  // Verify on-disk contents are fully redacted
  const rawLog = fs.readFileSync(path.join(dir, ACTIVITY_LOG_FILENAME), 'utf8');
  assert.equal(rawLog.includes(FAKE_TOKEN), false, 'token must be redacted before writing to activity.jsonl');
  assert.equal(rawLog.includes(FAKE_ENV_VAL), false, 'env assignment value must be redacted');
  assert.equal(rawLog.includes('.ssh/id_rsa'), false, 'credential path must be redacted');

  // activityLogEnabled: false disables persistence
  const disabledDir = makeConfigDir();
  const disabledRes = recordTuiNotice(
    { level: 'warn', text: 'Should not write' },
    { configDir: disabledDir, config: { activityLogEnabled: false } }
  );
  assert.equal(disabledRes.written, false);
  assert.equal(disabledRes.reason, 'disabled');
  assert.equal(fs.existsSync(path.join(disabledDir, ACTIVITY_LOG_FILENAME)), false);

  // `hm log --action notice` renders cleanly in both text and JSON modes
  const cliText = runHm(['log', '--action', 'notice'], dir);
  assert.equal(cliText.status, 0, cliText.stderr);
  assert.match(cliText.stdout, /notice\s+warn/);
  assert.match(cliText.stdout, /notice\s+failed/);
  assert.match(cliText.stdout, /notice\s+info/);
  assert.match(cliText.stdout, /notice\s+ok/);
  assert.match(cliText.stdout, /Refresh failed: upstream timeout/);

  const cliJson = runHm(['log', '--action', 'notice', '--json'], dir);
  assert.equal(cliJson.status, 0, cliJson.stderr);
  const parsed = JSON.parse(cliJson.stdout);
  assert.equal(parsed.entries.every((e) => e.action === 'notice'), true);
  assert.ok(parsed.entries.length >= 4);

  // Bounded rotation cap is respected even with many notices
  const rotDir = makeConfigDir();
  for (let i = 0; i < ACTIVITY_LOG_MAX_ENTRIES + 15; i++) {
    recordTuiNotice(
      { level: 'info', text: `Notice burst ${i}` },
      { configDir: rotDir, enabled: true, now: baseTs + i * 1000, dedupeWindowMs: 0 }
    );
  }
  const rotRead = readActivityLog({ configDir: rotDir });
  assert.ok(rotRead.entries.length <= ACTIVITY_LOG_MAX_ENTRIES, 'activity.jsonl must stay bounded by rotation cap');
});

test('#864 deduplicatePersistedActivity: removes current-session duplicates while keeping older notices and non-notice activities', () => {
  const tsNow = Date.parse('2026-04-01T15:00:00.000Z');
  const session = [
    { ts: tsNow, level: 'warn', text: 'Partial backup warning', persistedTimestamp: '2026-04-01T15:00:00.000Z', persistedSummary: 'Partial backup warning' },
    { ts: tsNow - 2000, level: 'error', text: 'Network unreachable' },
  ];
  const persisted = [
    // Exact timestamp match to session[0] -> deduped
    sanitizeActivityEntry({ timestamp: '2026-04-01T15:00:00.000Z', source: 'tui', action: 'notice', outcome: 'warn', summary: 'Partial backup warning' }),
    // Tolerance match to session[1] (within 5s) -> deduped
    sanitizeActivityEntry({ timestamp: '2026-04-01T14:59:58.500Z', source: 'tui', action: 'notice', outcome: 'failed', summary: 'Network unreachable' }),
    // Older notice from an earlier session with the same text -> KEPT
    sanitizeActivityEntry({ timestamp: '2026-04-01T10:00:00.000Z', source: 'tui', action: 'notice', outcome: 'warn', summary: 'Partial backup warning' }),
    // Non-notice persisted activity -> KEPT
    sanitizeActivityEntry({ timestamp: '2026-04-01T14:59:59.000Z', source: 'cli', action: 'update', targets: ['claude'], outcome: 'ok', summary: 'hm update' }),
  ];

  const deduped = deduplicatePersistedActivity(session, persisted);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].timestamp, '2026-04-01T10:00:00.000Z');
  assert.equal(deduped[1].action, 'update');

  // Clearing session notices exposes all persisted records
  assert.equal(deduplicatePersistedActivity([], persisted).length, 4);

  const selectable = buildNoticesSelectableItems({ persisted }, session);
  assert.deepEqual(
    selectable.map((s) => `${s.kind}:${s.kind === 'session' ? s.entry.text : s.entry.action}`),
    ['session:Partial backup warning', 'session:Network unreachable', 'persisted:notice', 'persisted:update']
  );
});

test('#864 buildBugReportDraft(notice + selectedEntry): pre-fills for both session notices and persisted hm log entries with redaction', () => {
  const fakeHome = path.join(ROOT, 'fake-home');
  const sessionDraft = buildBugReportDraft({
    contextKind: 'notice',
    selectedEntry: {
      kind: 'session',
      timestamp: '2026-04-01T12:00:00.000Z',
      source: 'tui',
      action: 'notice',
      level: 'warn',
      outcome: 'warn',
      text: `Backup partial warning at ${fakeHome} token=${FAKE_TOKEN}`,
    },
    noticeHistory: [{ ts: Date.now(), level: 'info', text: 'Unrelated info' }],
    homeDir: fakeHome,
    appVersion: '2.14.1',
    includeDiagnostics: false,
  });
  assert.equal(canSubmitBugReportViaGh(sessionDraft), true);
  assert.match(sessionDraft.title, /Backup partial warning/);
  assert.match(sessionDraft.body, /### Selected Log Entry/);
  assert.match(sessionDraft.body, /Current session notice/);
  assert.match(sessionDraft.body, /2026-04-01T12:00:00\.000Z/);
  assert.equal(sessionDraft.body.includes(FAKE_TOKEN), false, 'session notice draft must redact secrets');
  assert.equal(sessionDraft.body.includes(fakeHome), false, 'session notice draft must redact homeDir');

  const persistedOpts = buildBugReportOptsForNoticeItem(
    {
      kind: 'persisted',
      timestamp: '2026-03-31T08:15:00.000Z',
      level: 'error',
      entry: sanitizeActivityEntry({
        timestamp: '2026-03-31T08:15:00.000Z',
        source: 'cli',
        action: 'install',
        targets: ['codex'],
        outcome: 'failed',
        durationMs: 2450,
        summary: 'hm install codex',
        error: `exit 1 with ${FAKE_TOKEN}`,
        command: `npm i -g codex --token=${FAKE_TOKEN}`,
      }),
    },
    []
  );
  const persistedDraft = buildBugReportDraft({
    ...persistedOpts,
    homeDir: fakeHome,
    appVersion: '2.14.1',
    includeDiagnostics: false,
  });
  assert.equal(canSubmitBugReportViaGh(persistedDraft), true);
  assert.match(persistedDraft.title, /Bug \(install\): codex/);
  assert.match(persistedDraft.body, /Saved activity log/);
  assert.match(persistedDraft.body, /2026-03-31T08:15:00\.000Z/);
  assert.match(persistedDraft.body, /\*\*Action:\*\* `install`/);
  assert.match(persistedDraft.body, /\*\*Targets:\*\* codex/);
  assert.match(persistedDraft.body, /\*\*Duration:\*\* 2\.5s/);
  assert.equal(persistedDraft.body.includes(FAKE_TOKEN), false, 'persisted draft must redact secrets');
});

test('#864 buildNoticesModal: renders selection cursor, narrow footers, hit regions, and N log footer hint', () => {
  setIconMode('ascii');
  setColorEnabled(false);
  const session = [
    { ts: Date.parse('2026-04-01T10:05:00Z'), level: 'warn', text: 'First warning notice' },
  ];
  const persisted = [
    sanitizeActivityEntry({ timestamp: '2026-03-30T08:30:00.000Z', source: 'tui', action: 'notice', outcome: 'warn', summary: 'Older saved warning' }),
    sanitizeActivityEntry({ timestamp: '2026-03-29T08:30:00.000Z', source: 'cli', action: 'update', targets: ['claude'], outcome: 'failed', summary: 'hm update claude', error: 'exit 1' }),
  ];

  // Wide layout shows all shortcuts and cursor on selected persisted entry
  const meta = {};
  const nm = { scrollOffset: 0, selectedIndex: 2, ensureSelectedVisible: true, persisted };
  const wide = buildNoticesModal(nm, session, 90, 22, meta).map(stripAnsi);
  const wideText = wide.join('\n');
  assert.match(wideText, /\[!\]\/\[B\] bug/);
  assert.match(wideText, /\[c\] copy/);
  assert.match(wideText, /\[C\] all/);
  assert.match(wideText, /\[X\] clear log/);
  assert.match(wideText, />\s+03-29.*fail.*hm update claude/);
  assert.equal(meta.totalItems, 3);
  assert.equal(meta.selectedIndex, 2);
  assert.equal(meta.visibleItems.length, 3);

  // Narrow terminal degrades cleanly without overflowing width or losing core shortcuts
  for (const [w, h] of [[60, 18], [44, 12]]) {
    const narrow = buildNoticesModal({ scrollOffset: 0, selectedIndex: 0, persisted }, session, w, h).map(stripAnsi);
    assert.ok(narrow.length <= h, `height ${narrow.length} must fit ${h}`);
    assert.ok(narrow.every((l) => l.length <= w), `every line must fit width ${w}`);
    const joined = narrow.join('\n');
    assert.ok(joined.includes('copy') && joined.includes('clear log'), `narrow ${w}x${h} footer must retain copy & clear log`);
  }

  // Main-view footer notice hints `N log` alongside `Esc dismiss` when wide enough
  const footerWide = stripAnsi(renderFooterNotice({ level: 'warn', text: 'Partial backup warning' }, 90, { showLogHint: true }));
  assert.match(footerWide, /\[N\] log/);
  assert.match(footerWide, /\[Esc\] dismiss/);
  const footerNarrow = stripAnsi(renderFooterNotice({ level: 'warn', text: 'Partial backup warning' }, 60, { showLogHint: true }));
  assert.equal(footerNarrow.includes('[N] log'), false);
  assert.match(footerNarrow, /\[Esc\] dismiss/);
});

test('#864 interactive TUI: setNotice persists & deduplicates in N, cursor + mouse select across session & persisted, c/C copy, and !/B file bugs for selected entry', async () => {
  // Seed a fresh isolated activity log with persisted entries from an earlier session
  const logPath = path.join(ISOLATED_CONFIG, ACTIVITY_LOG_FILENAME);
  fs.rmSync(logPath, { force: true });
  appendActivity(
    {
      timestamp: '2026-03-28T09:00:00.000Z',
      source: 'cli',
      action: 'install',
      targets: ['codex'],
      outcome: 'failed',
      durationMs: 1200,
      summary: 'hm install codex',
      error: 'permission denied',
    },
    { configDir: ISOLATED_CONFIG, enabled: true }
  );
  appendActivity(
    {
      timestamp: '2026-03-29T10:15:00.000Z',
      source: 'tui',
      action: 'notice',
      outcome: 'warn',
      summary: 'Earlier session registry fallback warning',
    },
    { configDir: ISOLATED_CONFIG, enabled: true }
  );

  const tty = createMockTty(100, 28);
  const copiedTexts = [];
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    skipInitialRefresh: true,
    initialState: {
      config: { ...DEFAULT_CONFIG, viewMode: 'full', activityLogEnabled: true, mouse: true },
      harnesses: [
        { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.0.0', source: 'npm', health: 'ok' },
      ],
      noticeHistory: [],
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', activityLogEnabled: true, mouse: true }),
      copyToClipboardAsync: async (text) => {
        copiedTexts.push(text);
        return true;
      },
      checkGhCliAvailability: async () => ({ available: true, authenticated: true, ghCmd: '/usr/bin/gh', reason: null }),
    },
  });

  try {
    // 1. Trigger a real setNotice() path (`B` on Installed tab with no outdated harnesses)
    await sendKey(tty.stdin, 'B', 50);
    assert.equal(
      await waitFor(() => ctl.state.noticeHistory.some((n) => n.text.includes('No outdated or needs-repair'))),
      true
    );

    // Confirm `setNotice` persisted the notice to activity.jsonl
    const persistedOnDisk = loadPersistedActivity(50, { configDir: ISOLATED_CONFIG });
    assert.ok(
      persistedOnDisk.some((e) => e.action === 'notice' && e.summary.includes('No outdated or needs-repair')),
      'setNotice() must persist TUI notices to <configDir>/activity.jsonl'
    );

    // Add a second session warning notice with a secret so we can test redaction + selection
    const secondSessionNotice = { ts: Date.now() - 1000, level: 'warn', text: 'Current session partial backup warning' };
    ctl.state.noticeHistory.push(secondSessionNotice);

    // 2. Open Activity & Notices (`N`): current-session persisted notice must be deduplicated
    await sendKey(tty.stdin, 'N', 50);
    assert.ok(ctl.state.noticesModal, 'N must open Activity & Notices');
    assert.equal(ctl.state.noticesModal.selectedIndex, 0);
    const selectableNow = buildNoticesSelectableItems(ctl.state.noticesModal, ctl.state.noticeHistory);
    // Expected order: [session:'Selection cleared', session:'Current session partial backup warning', persisted:'Earlier session registry fallback warning', persisted:'hm install codex']
    assert.equal(selectableNow.length, 4, `Expected deduplicated 4 items, got ${selectableNow.length}`);
    assert.equal(selectableNow[0].kind, 'session');
    assert.equal(selectableNow[1].kind, 'session');
    assert.equal(selectableNow[2].kind, 'persisted');
    assert.equal(selectableNow[3].kind, 'persisted');

    // 3. Navigate with j/k/arrows/End/Home/PgDn/PgUp across session + persisted entries
    await sendKey(tty.stdin, 'j', 30);
    assert.equal(ctl.state.noticesModal.selectedIndex, 1);
    await sendKey(tty.stdin, '\x1b[B', 30); // Down arrow -> moves into Saved history!
    assert.equal(ctl.state.noticesModal.selectedIndex, 2);
    await sendKey(tty.stdin, '\x1b[F', 30); // End -> last persisted entry
    assert.equal(ctl.state.noticesModal.selectedIndex, 3);
    await sendKey(tty.stdin, '\x1b[H', 30); // Home -> first session entry
    assert.equal(ctl.state.noticesModal.selectedIndex, 0);
    await sendKey(tty.stdin, '\x1b[6~', 30); // PgDn
    assert.equal(ctl.state.noticesModal.selectedIndex, 3);
    await sendKey(tty.stdin, '\x1b[5~', 30); // PgUp
    assert.equal(ctl.state.noticesModal.selectedIndex, 0);

    // 4. Select second session notice (`j`) and press `c` (copy selected only) vs `C` (copy full visible log)
    await sendKey(tty.stdin, 'j', 30);
    assert.equal(ctl.state.noticesModal.selectedIndex, 1);
    const beforeCopyCount = copiedTexts.length;
    await sendKey(tty.stdin, 'c', 50);
    assert.equal(await waitFor(() => copiedTexts.length > beforeCopyCount), true);
    const singleCopy = copiedTexts[copiedTexts.length - 1];
    assert.match(singleCopy, /Current session partial backup warning/);
    assert.equal(singleCopy.includes('hm install codex'), false, '`c` must copy only the selected entry');

    const beforeAllCopy = copiedTexts.length;
    await sendKey(tty.stdin, 'C', 50);
    assert.equal(await waitFor(() => copiedTexts.length > beforeAllCopy), true);
    const allCopy = copiedTexts[copiedTexts.length - 1];
    assert.match(allCopy, /Current session partial backup warning/);
    assert.match(allCopy, /Earlier session registry fallback warning/);
    assert.match(allCopy, /hm install codex/);

    // 5. File a bug from a selected in-memory session notice using `!`
    await sendKey(tty.stdin, '\x1b[H', 30); // Home -> index 0 (newest session notice)
    // Find index of 'Current session partial backup warning'
    const selList2 = buildNoticesSelectableItems(ctl.state.noticesModal, ctl.state.noticeHistory);
    const targetSessionIdx = selList2.findIndex((it) => it.kind === 'session' && it.entry.text === 'Current session partial backup warning');
    assert.ok(targetSessionIdx >= 0);
    ctl.state.noticesModal.selectedIndex = targetSessionIdx;
    ctl.render();
    await sendKey(tty.stdin, '!', 60);
    assert.equal(await waitFor(() => Boolean(ctl.state.bugReportModal)), true, '`!` in N must open bugReportModal');
    assert.equal(getTopActiveModal(ctl.state), 'bugReport');
    assert.equal(ctl.state.noticesModal, null);
    assert.equal(ctl.state.bugReportModal.contextKind, 'notice');
    assert.match(ctl.state.bugReportModal.body, /### Selected Log Entry/);
    assert.match(ctl.state.bugReportModal.body, /Current session partial backup warning/);
    assert.equal(ctl.state.bugReportModal.includeDiagnostics, true);
    await sendKey(tty.stdin, 'q', 40);
    assert.equal(ctl.state.bugReportModal, null);

    // 6. Re-open N, clear session notices with `X`, select the persisted `install codex` entry, and file bug via `B` and `!`
    await sendKey(tty.stdin, 'N', 50);
    assert.ok(ctl.state.noticesModal);
    await sendKey(tty.stdin, 'X', 40);
    assert.deepEqual(ctl.state.noticeHistory, [], 'X must clear session notices');
    assert.equal(ctl.state.noticesModal.selectedIndex, 0);

    // Mouse click on the persisted `install codex` item selects it via live hitMap!
    const persistedSelectable = buildNoticesSelectableItems(ctl.state.noticesModal, ctl.state.noticeHistory);
    const codexIdx = persistedSelectable.findIndex((it) => it.kind === 'persisted' && it.entry.action === 'install');
    assert.ok(codexIdx >= 0, 'persisted install codex entry must be selectable after clearing session notices');
    const hitItems = ctl.getLastHitMap().noticesItems || [];
    const codexHit = hitItems.find((h) => h.idx === codexIdx);
    assert.ok(codexHit, 'hitMap.noticesItems must expose clickable coordinates for persisted entries');
    await sendKey(tty.stdin, `\x1b[<0;${codexHit.startCol + 2};${codexHit.rowStart}M`, 40);
    await sendKey(tty.stdin, `\x1b[<0;${codexHit.startCol + 2};${codexHit.rowStart}m`, 40);
    assert.equal(ctl.state.noticesModal.selectedIndex, codexIdx, 'mouse click must select clicked persisted entry');

    // Press `B` to file a bug specifically for the persisted `hm install codex` entry
    await sendKey(tty.stdin, 'B', 60);
    assert.equal(await waitFor(() => Boolean(ctl.state.bugReportModal)), true, '`B` on persisted entry must open bugReportModal');
    assert.equal(ctl.state.bugReportModal.contextKind, 'notice');
    assert.match(ctl.state.bugReportModal.title, /Bug \(install\): codex/);
    assert.match(ctl.state.bugReportModal.body, /Saved activity log/);
    assert.match(ctl.state.bugReportModal.body, /hm install codex/);
    assert.match(ctl.state.bugReportModal.body, /permission denied/);
    await sendKey(tty.stdin, 'q', 40);
    assert.equal(ctl.state.bugReportModal, null);

    // Re-open N, navigate to persisted entry via End key, and file bug via `!`
    await sendKey(tty.stdin, 'N', 50);
    await sendKey(tty.stdin, '\x1b[F', 30); // End -> last persisted entry (`hm install codex`)
    await sendKey(tty.stdin, '!', 60);
    assert.equal(await waitFor(() => Boolean(ctl.state.bugReportModal)), true, '`!` on persisted entry must open bugReportModal');
    assert.match(ctl.state.bugReportModal.body, /hm install codex/);
    await sendKey(tty.stdin, 'q', 40);
    assert.equal(ctl.state.bugReportModal, null);

    // Re-open N, test mouse click outside closes modal
    await sendKey(tty.stdin, 'N', 50);
    assert.ok(ctl.state.noticesModal);
    await sendKey(tty.stdin, '\x1b[<0;1;1M', 40);
    await sendKey(tty.stdin, '\x1b[<0;1;1m', 40);
    assert.equal(ctl.state.noticesModal, null, 'mouse click outside modal must close Activity & Notices');
  } finally {
    ctl.exit(0);
  }
});

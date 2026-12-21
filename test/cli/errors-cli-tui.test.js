// `hm errors` CLI, failure capture (activity `error` field + journal), and the TUI Recorded Errors tab (#675).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-675-cli-'));
const ISOLATED_HOME = path.join(ROOT, 'home');
const PROCESS_CONFIG = path.join(ROOT, 'process-config');
fs.mkdirSync(ISOLATED_HOME, { recursive: true });
fs.mkdirSync(PROCESS_CONFIG, { recursive: true });
const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'HM_CONFIG_DIR', 'HM_CACHE_DIR', 'HM_OFFLINE'];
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
const { cmdErrors } = await import('../../src/cli/errors.js');
const shared = await import('../../src/cli/shared.js');
const { readActivityLog } = await import('../../src/activity-log.js');
const { stripAnsi, setIconMode, visibleLength } = await import('../../src/ansi.js');
const { renderErrorInboxView, createErrorInboxState } = await import('../../src/tui/error-inbox.js');
const { handleBugReportModalKeypress } = await import('../../src/tui/keypress/bug-report-modal.js');
const { createErrorInboxActions } = await import('../../src/tui/actions/error-inbox.js');
const { renderBugReportModal } = await import('../../src/tui/modals.js');
const { buildFooter } = await import('../../src/tui/render-panels.js');
const { createInitialTuiState } = await import('../../src/tui/state.js');

const HM_BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
let seq = 0;
function freshDir() {
  const dir = path.join(ROOT, `cfg-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function throwSite(message, code) {
  const err = /** @type {any} */ (new Error(message));
  if (code) err.code = code;
  return err;
}

function seed(dir, specs) {
  for (const s of specs) journal.recordError(throwSite(s.message, s.code), { configDir: dir, subcommand: s.subcommand || 'status' });
  return journal.readErrorJournal({ configDir: dir }).entries;
}

async function capture(fn) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  const origWrite = process.stdout.write;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  process.stdout.write = /** @type {any} */ ((chunk) => {
    out.push(String(chunk));
    return true;
  });
  const prevExit = process.exitCode;
  process.exitCode = 0;
  let thrown = null;
  let exitCode = 0;
  try {
    await fn();
  } catch (e) {
    thrown = e;
  } finally {
    exitCode = Number(process.exitCode) || 0;
    process.exitCode = prevExit;
    console.log = origLog;
    console.error = origErr;
    process.stdout.write = origWrite;
  }
  return { stdout: out.join('\n'), stderr: err.join('\n'), thrown, exitCode };
}

function ctxFor(positional, flags = []) {
  return { positional, flags: new Set(flags), signal: null, noInput: false, stdin: { isTTY: false }, stderr: { isTTY: false } };
}

function ghDeps(dir, extra = {}) {
  const submitted = [];
  let n = 900;
  return {
    submitted,
    deps: {
      configDir: dir,
      env: {},
      config: { bugReportEnabled: true },
      checkGh: async () => ({ available: true, authenticated: true, ghCmd: 'gh' }),
      runGh: async (args) => (args[1] === 'list' ? { ok: true, stdout: '[]' } : { ok: false, stdout: '' }),
      submit: async (draft) => {
        submitted.push(draft);
        return { ok: true, issueUrl: `https://github.com/littledog-inds/harness-mgr/issues/${++n}` };
      },
      ...extra,
    },
  };
}

test('hm errors --json lists recorded errors with status; --all includes dismissed ones', async () => {
  const dir = freshDir();
  const [a, b] = seed(dir, [
    { message: 'alpha failure', code: 'EA' },
    { message: 'beta failure', code: 'EB' },
  ]);
  journal.patchErrorEntries({ [b.fingerprint]: { state: 'dismissed' } }, { configDir: dir });
  const { deps } = ghDeps(dir);
  const r1 = await capture(() => cmdErrors(ctxFor([], ['--json']), deps));
  assert.equal(r1.thrown, null);
  const j1 = JSON.parse(r1.stdout);
  assert.equal(j1.total, 2);
  assert.equal(j1.shown, 1);
  assert.equal(j1.unfiled, 1);
  assert.equal(j1.entries[0].id, a.id);
  assert.equal(j1.entries[0].status, 'not uploaded');
  const r2 = await capture(() => cmdErrors(ctxFor(['list'], ['--json', '--all']), deps));
  assert.equal(JSON.parse(r2.stdout).shown, 2);
});

test('hm errors upload --dry-run previews without sending anything', async () => {
  const dir = freshDir();
  seed(dir, [{ message: 'dry failure', code: 'ED' }]);
  const { deps, submitted } = ghDeps(dir);
  const r = await capture(() => cmdErrors(ctxFor(['upload'], ['--dry-run', '--json']), deps));
  assert.equal(r.thrown, null);
  const j = JSON.parse(r.stdout);
  assert.equal(j.dryRun, true);
  assert.deepEqual(j.results.map((x) => x.action), ['would-create']);
  assert.equal(submitted.length, 0);
  assert.equal(journal.readErrorJournal({ configDir: dir }).entries[0].state, 'new');
});

test('hm errors upload --yes files all new errors in one batch, stores #NNN, and a rerun files nothing', async () => {
  const dir = freshDir();
  seed(dir, [
    { message: 'one failure', code: 'E1' },
    { message: 'two failure', code: 'E2' },
  ]);
  const { deps, submitted } = ghDeps(dir);
  const r = await capture(() => cmdErrors(ctxFor(['upload'], ['--yes', '--json']), deps));
  assert.equal(r.thrown, null, r.thrown?.message);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.deepEqual(j.results.map((x) => x.action), ['created', 'created']);
  assert.equal(submitted.length, 2);
  const saved = journal.readErrorJournal({ configDir: dir }).entries;
  assert.deepEqual(saved.map((e) => e.issueNumber).sort(), [901, 902]);
  assert.ok(saved.every((e) => e.state === 'uploaded' && e.issueUrl));

  const again = await capture(() => cmdErrors(ctxFor(['upload'], ['--yes', '--json']), deps));
  assert.deepEqual(JSON.parse(again.stdout).results, []);
  assert.equal(submitted.length, 2, 'already-linked errors are never uploaded again');

  // Text listing shows the assigned issue number and the live status.
  const list = await capture(() => cmdErrors(ctxFor([]), deps));
  const plain = stripAnsi(list.stdout);
  assert.match(plain, /#90[12]/);
  assert.match(plain, /open/);
});

test('hm errors upload refuses to run unconfirmed, offline, with bug reports off, or without gh', async () => {
  const dir = freshDir();
  seed(dir, [{ message: 'guarded failure', code: 'EG' }]);
  const { deps, submitted } = ghDeps(dir);
  const noConfirm = await capture(() => cmdErrors(ctxFor(['upload'], ['--json']), deps));
  assert.equal(noConfirm.thrown?.code, 'CONFIRMATION_REQUIRED');
  assert.equal(noConfirm.thrown?.exitCode, 2);
  const offline = await capture(() => cmdErrors(ctxFor(['upload'], ['--yes']), { ...deps, env: { HM_OFFLINE: '1' } }));
  assert.equal(offline.thrown?.code, 'OFFLINE');
  const disabled = await capture(() => cmdErrors(ctxFor(['upload'], ['--yes']), { ...deps, config: { bugReportEnabled: false } }));
  assert.equal(disabled.thrown?.code, 'BUG_REPORT_DISABLED');
  const noGh = await capture(() => cmdErrors(ctxFor(['upload'], ['--yes']), { ...deps, checkGh: async () => ({ authenticated: false, reason: 'gh CLI not found on PATH' }) }));
  assert.equal(noGh.thrown?.code, 'GH_UNAVAILABLE');
  const select = await capture(() => cmdErrors(ctxFor(['upload'], ['--select', '--yes']), deps));
  assert.equal(select.thrown?.code, 'CONFLICTING_OPTIONS');
  assert.equal(submitted.length, 0);
});

test('hm errors upload --dismiss-offline dismisses network errors; ids select a subset', async () => {
  const dir = freshDir();
  const entries = seed(dir, [
    { message: 'getaddrinfo ENOTFOUND registry.npmjs.org', code: 'ENOTFOUND' },
    { message: 'real defect one', code: 'EREAL1' },
    { message: 'real defect two', code: 'EREAL2' },
  ]);
  const real1 = entries.find((e) => e.code === 'EREAL1');
  const { deps, submitted } = ghDeps(dir);
  const r = await capture(() => cmdErrors(ctxFor(['upload', real1.id], ['--yes', '--json', '--dismiss-offline']), deps));
  assert.equal(r.thrown, null, r.thrown?.message);
  const j = JSON.parse(r.stdout);
  assert.deepEqual(j.results.map((x) => x.id), [real1.id]);
  assert.equal(submitted.length, 1);
  const after1 = journal.readErrorJournal({ configDir: dir }).entries;
  assert.equal(after1.find((e) => e.code === 'EREAL2').state, 'new');
  assert.equal(after1.find((e) => e.code === 'EREAL1').state, 'uploaded');

  const r2 = await capture(() => cmdErrors(ctxFor(['upload'], ['--yes', '--json', '--dismiss-offline']), deps));
  const j2 = JSON.parse(r2.stdout);
  assert.equal(j2.dismissed.length, 1);
  assert.equal(journal.readErrorJournal({ configDir: dir }).entries.find((e) => e.code === 'ENOTFOUND').state, 'dismissed');
});

test('hm errors dismiss and clear; unknown, ambiguous, and misplaced arguments are usage errors', async () => {
  const dir = freshDir();
  const [e] = seed(dir, [{ message: 'dismiss me', code: 'EX' }]);
  const { deps } = ghDeps(dir);
  const missing = await capture(() => cmdErrors(ctxFor(['dismiss']), deps));
  assert.equal(missing.thrown?.exitCode, 2);
  const unknown = await capture(() => cmdErrors(ctxFor(['dismiss', 'ffffffff']), deps));
  assert.equal(unknown.thrown?.code, 'ERROR_NOT_FOUND');
  const badAction = await capture(() => cmdErrors(ctxFor(['bogus']), deps));
  assert.equal(badAction.thrown?.code, 'INVALID_ARG');
  const badFlag = await capture(() => cmdErrors(ctxFor([], ['--dry-run']), deps));
  assert.equal(badFlag.thrown?.code, 'INVALID_OPTION');

  const ok = await capture(() => cmdErrors(ctxFor(['dismiss', e.id], ['--json']), deps));
  assert.deepEqual(JSON.parse(ok.stdout).dismissed, [e.id]);
  assert.equal(journal.readErrorJournal({ configDir: dir }).entries[0].state, 'dismissed');

  const clearNoYes = await capture(() => cmdErrors(ctxFor(['clear'], ['--json']), deps));
  assert.equal(clearNoYes.thrown?.code, 'CONFIRMATION_REQUIRED');
  const cleared = await capture(() => cmdErrors(ctxFor(['clear'], ['--yes', '--json']), deps));
  assert.equal(JSON.parse(cleared.stdout).cleared, true);
  assert.equal(journal.readErrorJournal({ configDir: dir }).exists, false);
});

test('a CLI command that fails via exitCode logs the redacted error to activity.jsonl and the journal', async () => {
  // Fresh process config so this test owns both files.
  for (const f of ['activity.jsonl', 'errors.jsonl']) fs.rmSync(path.join(PROCESS_CONFIG, f), { force: true });
  const ctx = { rawArgs: ['install', 'util-go'], signal: null, appVersion: '2.14.0' };
  const origWrite = process.stderr.write;
  const prevExit = process.exitCode;
  try {
    await shared.withCliActivity(ctx, { action: 'install', targets: ['util-go'] }, () => {
      process.stderr.write(`\u001b[31mGo: install failed (exit 1) GH_TOKEN=${['ghp', 'x'.repeat(36)].join('_')}\u001b[0m\n`);
      process.exitCode = 1;
    });
  } finally {
    process.exitCode = prevExit;
  }
  assert.equal(process.stderr.write, origWrite, 'the stderr tap is removed afterwards');
  const activity = readActivityLog();
  const entry = activity.entries.at(-1);
  assert.equal(entry.outcome, 'failed');
  assert.match(entry.error, /Go: install failed \(exit 1\)/);
  assert.ok(!entry.error.includes('ghp_'), 'the activity error is redacted');
  const recorded = journal.readErrorJournal().entries;
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].kind, 'installer');
  assert.equal(recorded[0].subcommand, 'install');
  assert.equal(recorded[0].code, 'EXIT_1');
  assert.ok(!recorded[0].message.includes('ghp_'));

  // A handler that returns `{ ok: false, error }` supplies the text directly; a thrown error records once.
  const prev2 = process.exitCode;
  try {
    await shared.withCliActivity(ctx, { action: 'update' }, () => {
      process.exitCode = 1;
      return { ok: false, error: 'registry returned HTTP 500' };
    });
  } finally {
    process.exitCode = prev2;
  }
  assert.equal(readActivityLog().entries.at(-1).error, 'registry returned HTTP 500');
  const boom = new Error('unexpected undefined in planner');
  await assert.rejects(shared.withCliActivity(ctx, { action: 'repair' }, () => { throw boom; }));
  shared.recordCliFailure(boom, 'repair', ctx); // the bin/hm.js catch sees the same object
  const all = journal.readErrorJournal().entries;
  assert.equal(all.filter((e) => e.message.includes('unexpected undefined')).length, 1);
  assert.equal(all.find((e) => e.message.includes('unexpected undefined')).count, 1);

  // Exit code 2 (usage error) gets an activity error text but no journal record.
  const count2 = journal.readErrorJournal().entries.length;
  const prev3 = process.exitCode;
  try {
    await shared.withCliActivity(ctx, { action: 'config' }, () => {
      process.stderr.write('Invalid value "bogus" for theme\n');
      process.exitCode = 2;
    });
  } finally {
    process.exitCode = prev3;
  }
  assert.match(readActivityLog().entries.at(-1).error, /Invalid value/);
  assert.equal(journal.readErrorJournal().entries.length, count2);

  // User-input failures (unknown id) are not defects and are not recorded.
  const before = journal.readErrorJournal().entries.length;
  shared.recordCliFailure(Object.assign(new Error('Unknown item "x".'), { code: 'NOT_FOUND' }), 'install', ctx);
  assert.equal(journal.readErrorJournal().entries.length, before);
});

test('hm errors runs end to end in a subprocess with an isolated config dir', () => {
  const dir = freshDir();
  seed(dir, [{ message: 'subprocess failure', code: 'ESUB' }]);
  const env = { ...process.env, HM_CONFIG_DIR: dir, HM_OFFLINE: '1', NO_COLOR: '1' };
  delete env.NODE_TEST_CONTEXT;
  env.HM_NO_AUTO_BACKUP = '1';
  const res = spawnSync(process.execPath, [HM_BIN, 'errors', '--json'], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr);
  const j = JSON.parse(res.stdout);
  assert.equal(j.unfiled, 1);
  const help = spawnSync(process.execPath, [HM_BIN, 'errors', '--help'], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /hm errors/);
  assert.match(help.stdout, /--dismiss-offline/);
  const usage = spawnSync(process.execPath, [HM_BIN, 'errors', 'upload', '--bogus'], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(usage.status, 2);
});

function sampleEntries(dir) {
  const entries = seed(dir, [
    { message: 'first tui failure', code: 'ET1' },
    { message: 'second tui failure', code: 'ET2' },
  ]);
  const linked = entries.find((e) => e.code === 'ET2');
  journal.patchErrorEntries(
    { [linked.fingerprint]: { state: 'uploaded', issueNumber: 321, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/321', issueState: 'closed', issueMilestone: 'v2.14.0' } },
    { configDir: dir }
  );
  return journal.readErrorJournal({ configDir: dir }).entries;
}

test('TUI Recorded Errors tab renders #NNN, live status, and stays within bounds (unicode and ASCII)', () => {
  const dir = freshDir();
  const inbox = createErrorInboxState({ configDir: dir });
  inbox.entries = sampleEntries(dir);
  for (const mode of ['unicode', 'ascii']) {
    setIconMode(mode);
    for (const [W, H] of [[60, 18], [96, 28], [140, 40]]) {
      const lines = renderErrorInboxView(inbox, W, H);
      assert.ok(lines.length <= H, `height ${H}`);
      for (const l of lines) assert.ok(visibleLength(l) <= W, `width ${W}: ${stripAnsi(l)}`);
      const plain = stripAnsi(lines.join('\n'));
      assert.match(plain, /Recorded Errors/);
      assert.match(plain, /#321/);
      assert.match(plain, /fixed in v2\.14\.0/);
      assert.match(plain, /not uploaded/);
      if (mode === 'ascii') assert.ok(!/[─│╭╮╰╯·↑↓]/.test(plain), 'ASCII mode uses no box-drawing glyphs');
    }
  }
  setIconMode('unicode');
  const empty = stripAnsi(renderErrorInboxView({ entries: [] }, 80, 20).join('\n'));
  assert.match(empty, /No errors recorded/);
  // The report tab names the errors tab only when it has content.
  const withTab = stripAnsi(renderBugReportModal({ title: 'Bug', body: 'x', bugReportEnabled: true, errorTabCount: 2 }, 100, 28).join('\n'));
  assert.match(withTab, /Tab: Recorded Errors \(2\)/);
  const without = stripAnsi(renderBugReportModal({ title: 'Bug', body: 'x', bugReportEnabled: true }, 100, 28).join('\n'));
  assert.ok(!without.includes('Recorded Errors'));
});

test('TUI keys: Tab opens the tab, U needs a second press, Esc cancels, r/x dispatch, Tab returns', async () => {
  const calls = [];
  const bm = { title: 'Bug', body: 'x', submitting: false, editingDescription: false, view: 'report' };
  const state = { bugReportModal: bm };
  const actions = {
    openRecordedErrors: (m) => {
      calls.push('open');
      m.view = 'errors';
      m.errorInbox = { entries: [{ id: 'a', state: 'new' }], selected: 0, confirmUpload: false, statusMessage: '' };
    },
    uploadRecordedErrors: async () => calls.push('upload'),
    refreshRecordedErrors: async () => calls.push('refresh'),
    dismissRecordedError: () => calls.push('dismiss'),
    closeBugReportModal: () => {
      calls.push('close');
      state.bugReportModal = null;
    },
  };
  const ctx = { state, runtime: { lastHitMap: {} }, core: { render: () => {}, setNotice: () => {}, copyTextToClipboard: () => {} }, actions };
  await handleBugReportModalKeypress(ctx, '\t', { name: 'tab' });
  assert.deepEqual(calls, ['open']);
  await handleBugReportModalKeypress(ctx, 'U', { name: 'u', shift: true });
  assert.equal(bm.errorInbox.confirmUpload, true);
  assert.ok(!calls.includes('upload'), 'one press only arms the upload');
  await handleBugReportModalKeypress(ctx, undefined, { name: 'escape' });
  assert.equal(bm.errorInbox.confirmUpload, false);
  assert.equal(state.bugReportModal, bm, 'Esc first cancels the armed upload');
  await handleBugReportModalKeypress(ctx, 'U', { name: 'u', shift: true });
  await handleBugReportModalKeypress(ctx, 'U', { name: 'u', shift: true });
  await handleBugReportModalKeypress(ctx, 'r', { name: 'r' });
  await handleBugReportModalKeypress(ctx, 'x', { name: 'x' });
  assert.deepEqual(calls, ['open', 'upload', 'refresh', 'dismiss']);
  await handleBugReportModalKeypress(ctx, '\t', { name: 'tab' });
  assert.equal(bm.view, 'report');
  // While editing the description, Tab stays inside the editor.
  bm.editingDescription = true;
  bm.editBuffer = '';
  await handleBugReportModalKeypress(ctx, '\t', { name: 'tab' });
  assert.equal(bm.view, 'report');
});

test('TUI actions upload all new errors in one shot, refresh status, dismiss, and update the footer badge', async () => {
  const dir = freshDir();
  sampleEntries(dir);
  const submitted = [];
  const state = { config: { bugReportEnabled: true }, bugReportModal: null, errorInboxUnfiled: 1 };
  const notices = [];
  const actions = createErrorInboxActions({
    state,
    render: () => {},
    setNotice: (level, text) => notices.push([level, text]),
    deps: {
      configDir: dir,
      env: {},
      checkGh: async () => ({ authenticated: true, ghCmd: 'gh' }),
      runGh: async (args) =>
        args[1] === 'list'
          ? { ok: true, stdout: '[]' }
          : { ok: true, stdout: JSON.stringify({ number: Number(args[2]), state: 'OPEN', labels: [{ name: 'status: in progress' }], url: `https://github.com/littledog-inds/harness-mgr/issues/${args[2]}` }) },
      submit: async (draft) => {
        submitted.push(draft);
        return { ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/555' };
      },
    },
  });
  const bm = { view: 'report' };
  state.bugReportModal = bm;
  actions.openRecordedErrors(bm);
  assert.equal(bm.view, 'errors');
  assert.equal(bm.errorInbox.entries.length, 2);
  await actions.uploadRecordedErrors(bm);
  assert.equal(submitted.length, 1, 'only the new error is filed; the linked one is skipped');
  assert.match(bm.errorInbox.statusMessage, /#555/);
  assert.equal(state.errorInboxUnfiled, 0);
  assert.ok(notices.some(([lvl]) => lvl === 'ok'));
  await actions.refreshRecordedErrors(bm);
  const refreshed = journal.readErrorJournal({ configDir: dir }).entries;
  assert.ok(refreshed.every((e) => e.issueState === 'open'));
  assert.ok(refreshed.some((e) => journal.describeIssueStatus(e) === 'in progress'));
  bm.errorInbox.selected = 0;
  actions.dismissRecordedError(bm);
  assert.equal(bm.errorInbox.entries.length, 1);

  // Remote input without --remote-allow-mutations: the gate refuses upload, refresh, and dismiss.
  journal.recordError(throwSite('gated new', 'EGATE'), { configDir: dir });
  const gated = [];
  const gatedActions = createErrorInboxActions({
    state,
    render: () => {},
    authorize: (op) => {
      gated.push(op);
      return false;
    },
    deps: { configDir: dir, env: {}, checkGh: async () => ({ authenticated: true }), submit: async () => { throw new Error('must not submit'); }, runGh: async () => { throw new Error('must not run gh'); } },
  });
  gatedActions.openRecordedErrors(bm);
  const beforeGate = journal.readErrorJournal({ configDir: dir }).entries.map((e) => e.state).join();
  await gatedActions.uploadRecordedErrors(bm);
  assert.match(bm.errorInbox.statusMessage, /Refused: remote input cannot create a GitHub issue/);
  await gatedActions.refreshRecordedErrors(bm);
  gatedActions.dismissRecordedError(bm);
  assert.deepEqual(gated, ['create a GitHub issue', 'refresh GitHub issue status', 'change the error journal']);
  assert.equal(journal.readErrorJournal({ configDir: dir }).entries.map((e) => e.state).join(), beforeGate);

  // A CLI run that filed an error after the tab opened is never filed again from the stale tab copy.
  journal.recordError(throwSite('raced new', 'ERACE'), { configDir: dir });
  const raceSubmits = [];
  const raceActions = createErrorInboxActions({
    state,
    render: () => {},
    deps: { configDir: dir, env: {}, checkGh: async () => ({ authenticated: true }), runGh: async () => ({ ok: true, stdout: '[]' }), submit: async (d) => { raceSubmits.push(d.title); return { ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/990' }; } },
  });
  raceActions.openRecordedErrors(bm);
  const raced = journal.readErrorJournal({ configDir: dir }).entries.filter((e) => e.state === 'new');
  journal.patchErrorEntries(Object.fromEntries(raced.map((e) => [e.fingerprint, { state: 'uploaded', issueNumber: 989, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/989' }])), { configDir: dir });
  await raceActions.uploadRecordedErrors(bm);
  assert.deepEqual(raceSubmits, []);

  // Offline: upload sends nothing.
  journal.recordError(throwSite('offline new', 'EOFF'), { configDir: dir });
  actions.openRecordedErrors(bm);
  const offlineActions = createErrorInboxActions({ state, render: () => {}, deps: { configDir: dir, env: { HM_OFFLINE: '1' }, submit: async () => { throw new Error('must not submit'); } } });
  await offlineActions.uploadRecordedErrors(bm);
  assert.match(bm.errorInbox.statusMessage, /Offline/);
});

test('footer shows a subtle badge only while unfiled errors exist', () => {
  const st = createInitialTuiState({ loading: false, appVersion: '2.14.0' });
  assert.equal(st.errorInboxUnfiled, 0);
  assert.ok(!stripAnsi(buildFooter(st, 120)).includes('new error'));
  st.errorInboxUnfiled = 3;
  assert.match(stripAnsi(buildFooter(st, 120)), /(?:\[!\]|!)\s+3 new errors/);
  st.errorInboxUnfiled = 1;
  assert.match(stripAnsi(buildFooter(st, 120)), /(?:\[!\]|!)\s+1 new error\b/);
});

async function runUpdateModal(run, label = 'Updating GitHub CLI (gh)') {
  const { RunModalController } = await import('../../src/tui/run-modal-controller.js');
  const noop = () => {};
  const state = {};
  const controller = new RunModalController({
    state, lifecycle: {}, screen: { render: noop, streamRepaint: { request: noop, cancel: noop } },
  });
  await controller.runInModal(label, (onLine, signal) => run(onLine, signal, state), { invalidates: false });
  return readActivityLog().entries.at(-1);
}

test('#1436: a silent Windows utility failure keeps the actual exit code in both logs', async () => {
  const { updateHostHarness } = await import('../../src/updater/actions.js');
  const item = { id: 'util-gh', kind: 'utility', name: 'GitHub CLI (gh)', updateAction: { cmd: 'winget', args: ['upgrade'] } };
  for (const code of [-1978335212, 0x8a150015]) {
    const entry = await runUpdateModal((onLine, signal) => updateHostHarness(item, onLine, {
      signal, offline: false, platform: 'win32',
      runCommand: async (_cmd, _args, opts) => {
        opts.onLine('private stdout', false);
        opts.onLine('private command', true, { stream: 'meta' });
        return { ok: false, code };
      },
    }));
    assert.equal(entry.error, `Updating GitHub CLI (gh) failed (exit code ${code})`);
    const recorded = journal.readErrorJournal().entries.find(e => e.code === `EXIT_${code}`);
    assert.equal(recorded.message, entry.error);
    assert.equal(recorded.kind, 'installer');
    assert.equal(recorded.subcommand, 'update');
  }
});

test('#1436: a real child with no stderr records distinct exit codes for the same target', async () => {
  const { runStreamingCommand } = await import('../../src/updater/runner.js');
  for (const code of [7, 8]) {
    await runUpdateModal((onLine, signal) => runStreamingCommand(
      process.execPath, ['-e', `console.log("private stdout"); process.exitCode = ${code}`], { onLine, signal }
    ));
  }
  const entries = journal.readErrorJournal().entries;
  for (const code of [7, 8]) {
    const failure = entries.find(e => e.code === `EXIT_${code}`);
    assert.equal(failure.message, `Updating GitHub CLI (gh) failed (exit code ${code})`);
  }
});

test('#1436: WSL stderr and launch errors are redacted in both logs', async () => {
  const { updateWslHarness } = await import('../../src/updater/actions.js');
  const label = 'Updating tool in WSL (test)';
  const secret = ['ghp', 'x'.repeat(36)].join('_');
  const entry = await runUpdateModal((onLine, signal) => updateWslHarness(
    { distro: 'test', updateLabel: 'tool update' }, onLine, {
      signal, offline: false, wslExe: 'wsl.exe',
      runCommand: async (_cmd, _args, opts) => {
        opts.onLine('first error', true);
        opts.onLine(`access denied token\x1b[31m${secret}\x1b[0m`, true);
        opts.onLine('  ', true);
        opts.onLine('private command', true, { stream: 'meta' });
        return { ok: false, exitCode: 42 };
      },
    }
  ), label);
  assert.match(entry.error, /failed \(exit code 42\): access denied/);
  assert.equal(journal.readErrorJournal().entries.find(e => e.code === 'EXIT_42').message, entry.error);

  const spawn = await runUpdateModal(async () => ({ ok: false, code: -1, error: `spawn failed GH_TOKEN=${secret}` }));
  assert.match(spawn.error, /failed: spawn failed/);
  for (const file of ['activity.jsonl', 'errors.jsonl']) {
    assert.ok(!fs.readFileSync(path.join(PROCESS_CONFIG, file), 'utf8').includes(secret));
  }
});

test('#1436: batch retries only preserve stderr from failed items', async () => {
  const { runBatchHarnessUpdates } = await import('../../src/tui/batch-update.js');
  const runBatch = firstFails => runUpdateModal((onLine, signal, state) => runBatchHarnessUpdates({
    state, onLine, signal, render: () => {},
    items: [{ id: 'first' }, { id: 'second' }, { id: 'third' }],
    guards: [() => false, () => false, () => false],
    updateHostHarness: async (item, emit) => {
      if (item.id === 'first') {
        emit(firstFails ? 'first failed' : 'warning', true);
        return { ok: !firstFails };
      }
      if (item.id === 'second') {
        emit('temporary error', true);
        emit('retry', false, { stream: 'meta', isRetryStart: true });
        return { ok: firstFails };
      }
      emit('unrelated warning', true);
      return { ok: true };
    },
  }), 'Update Selected (3)');
  assert.equal((await runBatch(true)).error, 'Update Selected (3) failed: first failed');
  assert.equal((await runBatch(false)).error, 'Update Selected (3) failed');
});

test('#1436: update diagnostics keep the final attempt and ignore non-failures', async () => {
  const killed = await runUpdateModal(async onLine => {
    onLine('stale failure', true);
    onLine('retry', false, { stream: 'meta', isRetryStart: true });
    return { ok: false, code: null, signal: 'SIGTERM' };
  });
  assert.equal(killed.error, 'Updating GitHub CLI (gh) failed (signal SIGTERM)');
  const before = journal.readErrorJournal().entries;
  for (const result of [{ ok: true }, { ok: false, cancelled: true }]) {
    const activity = await runUpdateModal(async () => ({ ...result, code: 130, error: 'ignore' }));
    assert.equal(activity.outcome, result.ok ? 'ok' : 'cancelled');
    assert.ok(!activity.error);
  }
  assert.deepEqual(journal.readErrorJournal().entries, before);
});

test('TUI toast dedupe skips only the toast that restates the failure just recorded', async () => {
  const { recordTuiActivity, isRecentTuiFailureToast } = await import('../../src/tui/actions/activity.js');
  const dir = freshDir();
  recordTuiActivity({ action: 'install', outcome: 'failed', summary: 'Installing Go', error: 'go: install failed (exit 1)' }, { configDir: dir });
  assert.equal(isRecentTuiFailureToast('Go: install failed (exit 1)'), true);
  assert.equal(isRecentTuiFailureToast('Theme file could not be parsed'), false);
  assert.equal(isRecentTuiFailureToast('failed'), false, 'a short unrelated toast is still recorded');
  recordTuiActivity({ action: 'update', outcome: 'failed', summary: 'Updating Go' }, { configDir: dir });
  assert.equal(isRecentTuiFailureToast('Updating Go failed'), true, 'the journaled fallback message is what is remembered');
  assert.equal(isRecentTuiFailureToast('go: install failed (exit 1)', Date.now() + 10_000), false);
});

test('TUI upload files only the errors that were shown when U U was pressed', async () => {
  const dir = freshDir();
  seed(dir, [{ message: 'shown before confirm', code: 'ESHOWN' }]);
  const titles = [];
  const state = { config: { bugReportEnabled: true }, bugReportModal: null };
  const actions = createErrorInboxActions({
    state,
    render: () => {},
    deps: { configDir: dir, env: {}, checkGh: async () => ({ authenticated: true }), runGh: async () => ({ ok: true, stdout: '[]' }), submit: async (d) => { titles.push(d.title); return { ok: true, issueUrl: `https://github.com/littledog-inds/harness-mgr/issues/${700 + titles.length}` }; } },
  });
  const bm = { view: 'report' };
  state.bugReportModal = bm;
  actions.openRecordedErrors(bm);
  // Recorded after the tab rendered: never seen, so never filed by this U U.
  journal.recordError(throwSite('arrived later', 'ELATE'), { configDir: dir });
  await actions.uploadRecordedErrors(bm);
  assert.equal(titles.length, 1);
  assert.match(titles[0], /ESHOWN/);
  assert.equal(journal.readErrorJournal({ configDir: dir }).entries.find((e) => e.code === 'ELATE').state, 'new');
});

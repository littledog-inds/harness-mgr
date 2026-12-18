// #544: TUI artifact cleanup runs in a progress modal that blocks input and can be cancelled with Esc.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate home/config/cache BEFORE importing app modules so tests never read or write real user files.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tui-cleanup-544-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });
const ENV_KEYS = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'HM_CONFIG_DIR'];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_LOCAL;
process.env.XDG_CONFIG_HOME = ISOLATED_LOCAL;
process.env.XDG_CACHE_HOME = ISOLATED_LOCAL;
process.env.HM_CONFIG_DIR = path.join(ISOLATED_LOCAL, 'harness-mgr');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const [
  { runArtifactCleanupModal },
  { handleRunModalKeypress },
  { handleLifecycleKeypress },
  { runTui },
  { DEFAULT_CONFIG },
  { stripAnsi },
] = await Promise.all([
  import('../../src/tui/artifact-cleanup-modal.js'),
  import('../../src/tui/keypress/run-modal.js'),
  import('../../src/tui/keypress/global.js'),
  import('../../src/tui.js'),
  import('../../src/config.js'),
  import('../../src/ansi.js'),
]);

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

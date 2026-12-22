import assert from 'node:assert/strict';
import fs from 'node:fs';
import { prepareRemoteSessionDir } from '../helpers/windows-identity.js';
import path from 'node:path';
import test from 'node:test';
import { HARNESS_ADVISOR_CATALOG } from '../../src/advisor.js';
import { getIconMode, getSpinnerFrame, OSC_PROGRESS_CLEAR, setColorEnabled, setIconMode, stripAnsi, visibleLength } from '../../src/ansi.js';
import { withApplyProgress } from '../../src/tui/apply-progress.js';
import { createAdvisorActions } from '../../src/tui/actions/advisor.js';
import { createBackupActions } from '../../src/tui/actions/backup.js';
import { createCleanupActions } from '../../src/tui/actions/cleanup.js';
import { createDoctorFixActions } from '../../src/tui/actions/doctor-fixes.js';
import { createDoctorBatchActions } from '../../src/tui/actions/doctor-batch.js';
import { handleAdvisorModalKey } from '../../src/tui/advisor.js';
import { createBackupModalState } from '../../src/tui/backup.js';
import { createKeypressHandler } from '../../src/tui/keypress.js';
import { renderFrame } from '../../src/tui/render.js';
import { RunModalController } from '../../src/tui/run-modal-controller.js';
import { ScreenController } from '../../src/tui/screen-controller.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { isolateProcessEnv, writeFileEnsure } from '../helpers/sandbox.js';

const active = '\x1b]9;4;3\x07';

function fixture(t, { icons = 'ascii', reducedMotion = false, osc = true } = {}) {
  const { homeDir, configDir } = isolateProcessEnv(fn => t.after(fn), {
    extraEnv: { NO_COLOR: '1' }, deleteKeys: ['CLAUDE_CONFIG_DIR'],
  });
  const previous = getIconMode();
  setIconMode(icons);
  setColorEnabled(false);
  const state = createInitialTuiState({ appVersion: '3.0.0', harnesses: [{ id: 'claude', installed: true }] });
  state.effectiveUi = { ...state.effectiveUi, reducedMotion };
  const frames = [];
  const output = [];
  const controller = new AbortController();
  const session = {
    state, cfg: {}, services: {}, lifecycle: { exited: false }, handoff: {}, remote: {}, refresh: { bgHydrationController: null },
    notices: { clearToastTimer() {} }, inventory: { invalidateInventory() {} },
    stdout: { columns: 110, rows: 32, write: bytes => output.push(bytes) },
    opts: { oscTitleEnabled: false, oscProgressEnabled: osc, onFrame: frame => frames.push(stripAnsi(frame)) },
  };
  const screen = session.screen = new ScreenController(session);
  t.after(() => { screen.stopScreenUpdates(); setIconMode(previous); setColorEnabled(null); });
  const core = {
    render: screen.render, beginBusy: screen.beginBusy, endBusy: screen.endBusy,
    advisorAbortSignal: controller.signal, isSmallTerminal: screen.isSmallTerminal,
    runInModal: new RunModalController(session).runInModal,
    setNotice: (level, text) => { state.notice = { level, text }; },
    refreshAfterMutation() {}, applyConfigState() {}, persistConfig: () => ({ ok: true, config: state.config }),
  };
  const services = { configDir, loadConfig: () => state.config };
  const ctx = { state, runtime: session.lifecycle, services, core, actions: {} };
  return { ctx, state, core, services, controller, screen, frames, output, homeDir, configDir };
}

function startAdvisor(f, external) {
  const { ctx, homeDir, core, state } = f;
  writeFileEnsure(path.join(homeDir, '.claude', 'settings.json'), '{}\n');
  const actions = createAdvisorActions(ctx);
  actions.openAdvisorModal({ scope: external ? 'harnesses' : 'hm', homeDir,
    harnessCatalog: HARNESS_ADVISOR_CATALOG.filter(r => r.id === 'claude-cleanup-period'),
    detectedHarnesses: state.harnesses });
  const am = state.advisorModal;
  const callbacks = actions.getAdvisorCallbacks();
  let pending;
  const key = str => handleAdvisorModalKey(am, str, { name: str }, {
    ...callbacks, onSave: (...args) => { pending = callbacks.onSave(...args); },
  });
  assert.ok(am.items.length);
  for (const _ of am.items) key(external ? 'a' : 'k');
  core.render();
  assert.match(f.frames.at(-1), external ? /Confirm Backup & Apply/ : /Save & Apply/);
  key('y');
  return { pending, key, am };
}

test('#1475 one foreground operation owns phase changes until finally, including thrown errors', async () => {
  const state = {};
  const frames = [];
  const ctx = { state, core: { render: () => frames.push(state.applyProgress?.phase) } };
  const gate = Promise.withResolvers();
  const pending = withApplyProgress(ctx, 'Backup', async phase => {
    await gate.promise;
    phase('Apply');
    throw new Error('write failed');
  });
  assert.deepEqual(frames, ['Backup']);
  await withApplyProgress(ctx, 'Duplicate', async () => assert.fail('duplicate mutation'));
  gate.resolve();
  await assert.rejects(pending, /write failed/);
  assert.deepEqual(frames, ['Backup', 'Apply', undefined]);
  assert.equal(state.applyProgress, null);
});

test('#1475 cold settings helper finishes before save, even across a real screen tick', { timeout: 15000 }, async t => {
  const f = fixture(t, { icons: 'unicode' });
  const loaded = Promise.withResolvers();
  const snapshot = Promise.withResolvers();
  const tick = Promise.withResolvers();
  const paints = f.screen.session.opts.onFrame;
  f.screen.session.opts.onFrame = frame => {
    paints(frame);
    if (f.state.spinIdx === 1) tick.resolve(stripAnsi(frame));
  };
  const order = [];
  f.services.snapshotSettingsSession = () => {
    order.push('snapshot');
    return order.length === 1 ? loaded.promise : snapshot.promise;
  };
  f.core.persistConfig = () => { order.push('write'); return { ok: true, config: f.state.config }; };
  const { pending } = startAdvisor(f, false);
  loaded.resolve({ createSessionSnapshot() {} });
  const frame = await tick.promise;
  assert.ok(frame.includes(getSpinnerFrame(1) + ' Creating backup…'));
  assert.deepEqual(order, ['snapshot', 'snapshot']);
  snapshot.resolve({ ok: true });
  await pending;
  assert.deepEqual(order, ['snapshot', 'snapshot', 'write']);
  assert.equal(f.screen.spinTimer, null);
  assert.equal(f.output.at(-1), OSC_PROGRESS_CLEAR);
});

test('#1475 Advisor paints immediately, ticks through backup, then applies and clears OSC', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const backup = Promise.withResolvers();
  let calls = 0;
  f.services.createBackupSnapshot = () => { calls++; return backup.promise; };
  const { pending, key, am } = startAdvisor(f, true);
  assert.equal(am.saving, true);
  assert.ok(f.frames.at(-1).includes(getSpinnerFrame(0) + ' Creating backup... 0s'));
  assert.doesNotMatch(f.frames.at(-1), /Confirm|Back  |Cancel|confirm before saving/);
  assert.ok(f.output.includes(active));
  key('y');
  key('q');
  assert.equal(calls, 1);
  t.mock.timers.tick(120);
  assert.ok(f.frames.at(-1).includes(getSpinnerFrame(1) + ' Creating backup... 0s'));
  t.mock.timers.tick(3000);
  assert.match(f.frames.at(-1), /Creating backup\.{3} 3s/);
  for (const [cols, rows] of [[60, 18], [110, 32], [160, 45]]) {
    const frame = renderFrame(f.state, cols, rows);
    assert.match(frame, /Creating backup\.{3} 3s/);
    assert.doesNotMatch(frame, /\x1b\[(?:3[0-9]|4[0-9]|9[0-7]|10[0-7])[;m]/);
    assert.doesNotMatch(stripAnsi(frame), /[^\x20-\x7e\n]/);
    assert.ok(frame.split('\n').every(line => visibleLength(line) <= cols));
  }
  backup.resolve({ ok: true, snapshot: { id: 'test', entries: [{ path: am.items[0].configPath }] } });
  await pending;
  assert.ok(f.frames.some(frame => frame.includes('Applying changes')));
  assert.ok(f.frames.some(frame => frame.includes('Saving config')));
  assert.equal(f.state.advisorModal, null);
  assert.equal(am.saving, false);
  assert.equal(f.screen.spinTimer, null);
  assert.equal(f.output.at(-1), OSC_PROGRESS_CLEAR);
  assert.equal(f.output.filter(s => s === active).length, 1);
});

test('#1475 hm-only save awaits the snapshot and clears a rejected save in reduced motion', async t => {
  const f = fixture(t, { icons: 'unicode', reducedMotion: true });
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const gate = Promise.withResolvers();
  let writes = 0;
  f.core.persistConfig = () => { writes++; };
  f.services.snapshotSettingsSession = () => gate.promise;
  const { pending, am } = startAdvisor(f, false);
  assert.equal(writes, 0);
  assert.match(f.frames.at(-1), /Creating backup… 0s/);
  assert.doesNotMatch(f.frames.at(-1), /Save & Apply/);
  t.mock.timers.tick(2000);
  assert.equal(f.state.spinIdx, 0);
  assert.match(f.frames.at(-1), /Creating backup… 2s/);
  gate.reject(new Error('snapshot unavailable'));
  await pending;
  assert.match(f.state.notice.text, /snapshot unavailable/);
  assert.equal(am.saving, false);
  assert.equal(f.screen.spinTimer, null);
  assert.ok(!f.output.includes(active));
});

test('#1475 exit during backup stops ticks and prevents late paints or writes', async t => {
  const f = fixture(t, { osc: false });
  const gate = Promise.withResolvers();
  f.services.createBackupSnapshot = () => gate.promise;
  let writes = 0;
  f.core.persistConfig = () => { writes++; };
  const { pending, am } = startAdvisor(f, true);
  assert.ok(f.screen.spinTimer);
  f.ctx.runtime.exited = true;
  f.controller.abort();
  f.screen.stopScreenUpdates();
  const count = f.frames.length;
  gate.resolve({ ok: false });
  await pending;
  assert.equal(f.frames.length, count);
  assert.equal(f.screen.spinTimer, null);
  assert.equal(am.saving, false);
  assert.equal(writes, 0);
  assert.ok(!f.output.some(bytes => bytes.includes(']9;4;')));
});

function confirm(state) {
  const { onConfirm } = state.confirm;
  state.confirm = null;
  return onConfirm();
}

for (const [service, phase] of [
  ['createBackupSnapshot', 'Creating backup'], ['restoreBackupSnapshot', 'Restoring backup'],
  ['setBackupSnapshotPinned', 'Updating backup pin'], ['deleteBackupSnapshot', 'Deleting backup'],
  ['exportBackupSnapshot', 'Exporting backup'], ['pruneBackupStore', 'Pruning backup store'],
]) {
  test('#1475 backup modal shows progress through failure of ' + service, async t => {
    const f = fixture(t, { icons: 'unicode' });
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    f.services[service] = () => { entered.resolve(); return gate.promise; };
    const actions = createBackupActions(f.ctx);
    const snap = { id: 'checkpoint', entries: [] };
    const bm = f.state.backupModal = createBackupModalState({ snapshots: [snap] });
    const start = {
      createBackupSnapshot: () => actions.createManualBackupAction(),
      restoreBackupSnapshot: () => { actions.confirmRestoreBackup(bm, null, snap); return confirm(f.state); },
      setBackupSnapshotPinned: () => actions.toggleBackupPinAction(bm),
      deleteBackupSnapshot: () => { actions.confirmDeleteBackup(bm); return confirm(f.state); },
      exportBackupSnapshot: () => actions.submitBackupExportAction(bm, f.homeDir),
      pruneBackupStore: () => { actions.confirmPruneBackups(bm); return confirm(f.state); },
    };
    const pending = start[service]();
    assert.ok(f.frames.at(-1)?.includes(getSpinnerFrame(0) + ' ' + phase + '… 0s'));
    await entered.promise;
    await createKeypressHandler(f.ctx)('q', { name: 'q' });
    assert.equal(f.state.backupModal, bm);
    gate.reject(new Error('test failure'));
    await pending;
    assert.match(f.state.notice.text, /test failure/);
    assert.ok(!f.frames.at(-1).includes(phase + '…'));
    assert.equal(f.screen.spinTimer, null);
    assert.equal(f.output.at(-1), OSC_PROGRESS_CLEAR);
  });
}

for (const skill of [true, false]) {
  test('#1475 exit during cleanup backup keeps the ' + (skill ? 'skill' : 'lockfile'), async t => {
    const f = fixture(t);
    const gate = Promise.withResolvers();
    f.services.createPreMutationBackupAsync = () => gate.promise;
    const actions = createCleanupActions(f.ctx);
    const file = writeFileEnsure(path.join(f.homeDir, '.claude', skill ? 'skills/demo/SKILL.md' : 'demo.lock'), 'demo');
    if (skill) actions.confirmRemoveSkillCopy(file, { name: 'demo' });
    else actions.confirmRemoveStaleLock({ path: file, harness: { id: 'claude' } });
    const pending = confirm(f.state);
    assert.match(f.frames.at(-1), skill ? /Backing up skill/ : /Backing up lockfile/);
    f.core.triggerExit = () => { f.ctx.runtime.exited = true; f.screen.stopScreenUpdates(); };
    await createKeypressHandler(f.ctx)('', { ctrl: true, name: 'c' });
    assert.equal(f.ctx.runtime.exited, true);
    gate.resolve({ ok: true, snapshot: { id: 'test', entries: [{ kind: 'file', path: file }] } });
    await pending;
    assert.equal(fs.readFileSync(file, 'utf8'), 'demo');
    assert.equal(f.screen.spinTimer, null);
    assert.equal(f.state.applyProgress, null);
  });
}

test('#1475 cleanup shows progress through a rejected prune and preserves background work', async t => {
  const f = fixture(t);
  const gate = Promise.withResolvers();
  f.services.pruneHarnessCache = () => gate.promise;
  f.screen.beginBusy('Background scan');
  createCleanupActions(f.ctx).confirmPruneHarnessCache({ name: 'tool', cacheDirs: [f.homeDir] });
  const pending = confirm(f.state);
  assert.match(f.frames.at(-1), /Pruning cache\.{3} 0s/);
  gate.reject(new Error('locked'));
  await assert.rejects(pending, /locked/);
  assert.ok(f.screen.spinTimer);
  assert.equal(f.state.statusMessage, 'Background scan');
  f.screen.endBusy(true);
  f.screen.render();
  assert.equal(f.screen.spinTimer, null);
  assert.equal(f.output.at(-1), OSC_PROGRESS_CLEAR);
});

for (const batch of [false, true]) {
  test('#1475 Doctor ' + (batch ? 'batch backup' : 'single fix') + ' paints during the first await', async t => {
    const f = fixture(t);
    const file = writeFileEnsure(path.join(f.homeDir, '.claude', 'settings.json'), '{"theme":"dark",\n}\n');
    const item = { key: 'config-syntax:claude:' + file, kind: 'config-syntax', severity: 'error',
      title: 'Trailing comma', path: file, harness: 'claude', configResult: { filePath: file, harness: 'claude',
        scope: 'global', format: 'json', valid: false, trailingComma: true, errorMessage: 'Trailing comma' } };
    f.state.doctorDiagnostics = { items: [item] };
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const opts = { homeDir: f.homeDir, configDir: f.configDir, backupDir: process.env.HM_BACKUP_DIR };
    const hold = () => { entered.resolve(); return gate.promise; };
    if (batch) {
      await createDoctorBatchActions(f.ctx).confirmApplySelectedDoctorBatch([item], { ...opts, createBackup: hold });
    } else {
      f.core.invalidateInventory = hold;
      await createDoctorFixActions(f.ctx).confirmApplyDoctorItemFix(item, opts);
    }
    const pending = confirm(f.state);
    await entered.promise;
    assert.match(f.frames.at(-1), batch ? /Creating pre-mutation backup/ : /Applying Doctor fix\.{3} 0s/);
    assert.ok(f.screen.spinTimer);
    assert.ok(f.output.includes(active));
    if (batch) assert.match(f.frames.at(-1), /running .*s/);
    else f.controller.abort();
    gate.resolve({ ok: false, error: 'backup refused' });
    await pending;
    assert.equal(f.screen.spinTimer, null);
    assert.ok(!f.state.modal?.running);
    assert.ok(!f.state.applyProgress);
  });
}

test('#1475 remote wait --idle and the terminal title track pending backup work', async t => {
  const f = fixture(t);
  const { startRemoteControlServer } = await import('../../src/remote/server.js');
  const { callRemote } = await import('../../src/remote/client.js');
  const { buildTerminalTabTitle } = await import('../../src/tui/render.js');
  const srv = await startRemoteControlServer({
    state: f.state, getDims: () => ({ cols: 110, rows: 32 }), getLastFrame: () => f.frames.at(-1),
  }, { sessionDir: await prepareRemoteSessionDir(fs.mkdtempSync(path.join(f.homeDir, 'ipc-'))) });
  const target = { transport: 'ipc', ipcEndpoint: srv.ipcEndpoint, token: srv.token };
  const gate = Promise.withResolvers();
  const pending = withApplyProgress(f.ctx, 'Restoring backup', () => gate.promise);
  try {
    const during = await callRemote(target, 'wait', { idle: true, timeoutMs: 50 });
    assert.equal(during.matched, false);
    assert.equal((await callRemote(target, 'state')).busy, true);
    assert.match(buildTerminalTabTitle(f.state), /Restoring backup/);
    gate.resolve();
    await pending;
    const after = await callRemote(target, 'wait', { idle: true });
    assert.equal(after.matched, true);
    assert.equal(after.state.busy, false);
  } finally {
    gate.resolve();
    await pending;
    srv.close();
  }
});

test('#1475 rescan keeps its own busy state but accepts input once cleanup finishes', async t => {
  const f = fixture(t);
  const prune = Promise.withResolvers();
  const scan = Promise.withResolvers();
  const entered = Promise.withResolvers();
  f.services.pruneHarnessCache = () => prune.promise;
  f.core.refreshAfterMutation = async () => {
    f.screen.beginBusy('Rescanning');
    f.core.render();
    entered.resolve();
    await scan.promise;
    f.screen.endBusy(true);
    f.core.render();
  };
  createCleanupActions(f.ctx).confirmPruneHarnessCache({ name: 'tool', cacheDirs: [f.homeDir] });
  const pending = confirm(f.state);
  prune.resolve({ removedCount: 1, freedBytes: 10 });
  await entered.promise;
  try {
    assert.equal(f.state.busy, true);
    f.state.filtering = true;
    await createKeypressHandler(f.ctx)('', { name: 'escape' });
    assert.equal(f.state.filtering, false);
    assert.equal(f.state.applyProgress, null);
  } finally {
    scan.resolve();
    await pending;
  }
  assert.equal(f.state.busy, false);
  assert.equal(f.screen.spinTimer, null);
});

test('#1475 clear the completed scan message when the foreground action finishes last', async t => {
  const f = fixture(t);
  const gate = Promise.withResolvers();
  f.screen.beginBusy('Background scan');
  const pending = withApplyProgress(f.ctx, 'Creating backup', () => gate.promise);
  f.screen.endBusy(true);
  assert.equal(f.state.busy, true);
  gate.resolve();
  await pending;
  assert.equal(f.state.busy, false);
  assert.equal(f.state.statusMessage, '');
  assert.doesNotMatch(f.frames.at(-1), /Background scan/);
});

test('#1475 preserve a scan result that ends with endBusy(false) while applying', async t => {
  const f = fixture(t);
  const gate = Promise.withResolvers();
  f.screen.beginBusy('Background scan');
  const pending = withApplyProgress(f.ctx, 'Creating backup', () => gate.promise);
  f.state.statusMessage = 'Scan complete';
  f.screen.endBusy(false);
  gate.resolve();
  await pending;
  assert.equal(f.state.busy, false);
  assert.equal(f.state.statusMessage, 'Scan complete');
  assert.match(f.frames.at(-1), /Scan complete/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import { writeFileAtomic } from '../../src/fs-safe.js';

import {
  createTroubleshootSession,
  enqueueTroubleshootOutboxEvent,
  readFieldFixRecords,
} from '../../src/troubleshoot-session.js';
import { createTroubleshootReturnController } from '../../src/tui/troubleshoot-return.js';
import { buildBugReportDraft } from '../../src/tui/bug-report.js';
import { renderBugReportModal } from '../../src/tui/modals.js';
import { stripAnsi } from '../../src/ansi.js';

function makeTempDir(prefix = 'hm-tui-ret-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred, timeoutMs = 5000, intervalMs = 15, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (pred()) return;
  throw new Error(`waitUntil timed out waiting for ${label}`);
}

test('#1026: TUI return loop handles recheck, bug-draft (immediate & mid-modal non-destructive queueing), and fix-report (Resolved vs Still detected + field-fixes.jsonl)', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const configDir = path.join(root, 'cfg');
  const session = createTroubleshootSession({
    baseDir: path.join(root, 'sessions'),
    trigger: 'doctor-item',
    item: { key: 'k1', kind: 'config-syntax', ruleId: 'config-syntax', harness: { id: 'claude' }, severity: 'error', title: 'Bad JSON' },
  });

  const notices = [];
  const openedModals = [];
  let refreshCount = 0;
  let activeDoctorItems = [];
  const state = {
    appVersion: '2.16.0',
    settingsModal: null,
    bugReportModal: null,
    doctorDiagnostics: { items: [] },
  };

  const ctl = createTroubleshootReturnController({
    state,
    configDir,
    pollIntervalMs: 30,
    setNotice: (level, text) => notices.push({ level, text }),
    render: () => {},
    openBugReportModal: (bugOpts) => {
      const draft = buildBugReportDraft({ ...bugOpts, appVersion: '2.16.0', state });
      const bm = { ...draft, contextKind: bugOpts.contextKind, bugReportEnabled: true, scrollOffset: 0 };
      state.bugReportModal = bm;
      openedModals.push({ bugOpts, bm });
    },
    refreshDoctor: async () => {
      refreshCount++;
      state.doctorDiagnostics = { items: activeDoctorItems };
      return state.doctorDiagnostics;
    },
    runTargetedRecheck: async () => ({ items: activeDoctorItems }),
  });
  t.after(() => ctl.stop());

  // 1. Recheck via mux split watcher poll
  ctl.watchSplitSession(session);
  enqueueTroubleshootOutboxEvent(session.sessionDir, 'recheck', { kind: 'config-syntax', resolved: true, remainingCount: 0 });
  await waitUntil(() => refreshCount >= 1 && notices.some((n) => /resolved/i.test(n.text)), 5000, 15, 'recheck poll');
  assert.equal(notices[0].level, 'ok');

  // 2. Bug-draft when user is MID-MODAL -> MUST NOT clobber active modal; queues non-destructive notice
  state.settingsModal = { open: true };
  const secret = ['sk', 'ant', 'api03', 'c'.repeat(28)].join('-');
  enqueueTroubleshootOutboxEvent(session.sessionDir, 'bug-draft', {
    title: `Parser bug with ${secret}`,
    summary: `Reproduced with ${secret}`,
    reproSteps: ['Run hm doctor'],
  });
  await waitUntil(() => ctl.getPendingCount() === 1, 5000, 15, 'queued bug-draft');
  assert.equal(openedModals.length, 0, 'Must NOT open Bug Report modal while user is mid-modal');
  assert.ok(state.settingsModal?.open === true, 'Active modal must stay untouched');
  assert.ok(notices.some((n) => /close the current modal/i.test(n.text)));

  // Closing the active modal and flushing opens the pre-filled Bug Report Preview modal
  state.settingsModal = null;
  assert.equal(ctl.openNextPendingDraft(), true);
  assert.equal(openedModals.length, 1);
  assert.equal(openedModals[0].bugOpts.contextKind, 'troubleshoot-bug');
  assert.ok(!openedModals[0].bm.body.includes(secret));
  assert.match(openedModals[0].bm.body, /Run hm doctor/);

  // 3. Fix-report -> Resolved (synchronous drain on full-screen resume)
  ctl.stop();
  state.bugReportModal = null;
  activeDoctorItems = [];
  enqueueTroubleshootOutboxEvent(session.sessionDir, 'fix-report', {
    ruleId: 'config-syntax',
    harness: 'claude',
    summary: 'Removed trailing comma',
    ruleImprovement: 'Add JSONC parser tolerance',
  });
  const resResolved = await ctl.drainNow(session);
  assert.equal(resResolved.ok, true);
  assert.equal(resResolved.drainedCount, 1);
  assert.equal(openedModals.length, 2);
  assert.equal(openedModals[1].bugOpts.contextKind, 'troubleshoot-fix');
  const renderedResolved = stripAnsi(renderBugReportModal(openedModals[1].bm, 100, 26).join('\n'));
  assert.match(renderedResolved, /Field Fix \/ Rule Improvement/);
  assert.match(renderedResolved, /Resolved/);

  // 4. Fix-report -> Still detected
  state.bugReportModal = null;
  activeDoctorItems = [{ key: 'k1', kind: 'config-syntax', ruleId: 'config-syntax', harness: { id: 'claude' }, title: 'Still broken' }];
  enqueueTroubleshootOutboxEvent(session.sessionDir, 'fix-report', {
    ruleId: 'config-syntax',
    harness: 'claude',
    summary: 'Partial fix attempt',
  });
  await ctl.drainNow(session);
  assert.equal(openedModals.length, 3);
  const renderedStill = stripAnsi(renderBugReportModal(openedModals[2].bm, 100, 26).join('\n'));
  assert.match(renderedStill, /Field Fix \/ Rule Improvement/);
  assert.match(renderedStill, /Still detected/);

  // Both fix reports recorded in redacted field-fixes.jsonl
  const fixLog = readFieldFixRecords({ configDir });
  assert.equal(fixLog.length, 2);
  assert.equal(fixLog[0].verifiedStatus, 'resolved');
  assert.equal(fixLog[1].verifiedStatus, 'still-detected');
});

test('#1026 review: multi-split watching, failed recheck stays Unverified, handler error preserves outbox file, and closing modal opens 2nd queued draft', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const sessionsBase = path.join(root, 'sessions');
  const s1 = createTroubleshootSession({ baseDir: sessionsBase, trigger: 'doctor-item', lines: ['a'] });
  const s2 = createTroubleshootSession({ baseDir: sessionsBase, trigger: 'text-modal', lines: ['b'] });

  // 1. Both split sessions stay watched simultaneously + failed recheck reports Unverified (not Still detected)
  const opened = [];
  const notices = [];
  let failOpenOnce = true;
  const state = { appVersion: '2.16.0', bugReportModal: null, doctorDiagnostics: { items: [{ key: 'stale', kind: 'config-syntax' }] } };
  const ctl = createTroubleshootReturnController({
    state,
    configDir: path.join(root, 'cfg'),
    pollIntervalMs: 25,
    setNotice: (level, text) => notices.push({ level, text }),
    render: () => {},
    openBugReportModal: (bugOpts) => {
      if (failOpenOnce) {
        failOpenOnce = false;
        throw new Error('simulated transient handler failure');
      }
      const draft = buildBugReportDraft({ ...bugOpts, appVersion: '2.16.0', state });
      const bm = { ...draft, contextKind: bugOpts.contextKind, bugReportEnabled: true, scrollOffset: 0 };
      state.bugReportModal = bm;
      opened.push({ bugOpts, bm });
    },
    runTargetedRecheck: async () => {
      throw new Error('recheck failed');
    },
  });
  t.after(() => ctl.stop());

  ctl.watchSplitSession(s1);
  ctl.watchSplitSession(s2);
  assert.equal(ctl.getWatchedCount(), 2, 'Starting a second split must keep watching the first split');

  // Transient handler error on first drain leaves event recoverable in outbox for next poll
  enqueueTroubleshootOutboxEvent(s1.sessionDir, 'bug-draft', { title: 'Draft from split 1', summary: 'Split 1 body' });
  await waitUntil(() => opened.length === 1, 5000, 15, 'retry after transient handler error');
  assert.match(opened[0].bm.title, /Draft from split 1/);

  // Failed fix recheck from s2 -> reports Unverified (not stale Still detected) and queues behind open modal
  enqueueTroubleshootOutboxEvent(s2.sessionDir, 'fix-report', { ruleId: 'config-syntax', summary: 'Fix while recheck fails' });
  await waitUntil(() => ctl.getPendingCount() === 1, 5000, 15, 's2 fix-report queued');
  state.bugReportModal = null;
  assert.equal(ctl.openNextPendingDraft(), true);
  assert.equal(opened.length, 2);
  assert.equal(opened[1].bugOpts.troubleshootEvent.verifiedStatus, 'unverified');
  assert.equal(opened[1].bugOpts.troubleshootEvent.remainingCount, null);
  const renderedUnverified = stripAnsi(renderBugReportModal(opened[1].bm, 100, 26).join('\n'));
  assert.match(renderedUnverified, /Unverified/);

  // 2. Real TUI modal-close path: two drafts arrive together -> closing 1st modal with Esc opens 2nd draft
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { DEFAULT_CONFIG } = await import('../../src/config.js');
  const { runTui } = await import('../../src/tui.js');
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = 100;
  stdout.rows = 30;
  const harnesses = [{ id: 'claude', name: 'Claude Code', installed: true, inPath: true, activePath: process.execPath, duplicates: [] }];
  let splitSessionDir = null;
  let tuiDoctorItems = [];
  const tuiFieldFixDir = path.join(root, 'tui-cfg');
  const tuiCtl = await runTui({
    stdin,
    stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    escapeCodeTimeout: 5,
    env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', askAgent: 'claude' }),
      saveConfig: () => {}, saveConfigSafe: () => ({ ok: true }), replaceConfigSafe: () => ({ ok: true }),
      loadWslCache: () => ({}), resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode' }), attachDiskFootprints: () => {},
      scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanRunningProcesses: async () => ({ available: false, byHarness: new Map(), byDesktop: new Map(), activeProcesses: [], totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 } }),
      scanInstalledUtilitiesAsync: async () => [],
      scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [] }),
      runDoctorDiagnostics: async () => ({ items: tuiDoctorItems, summary: { errors: tuiDoctorItems.length, warnings: 0, info: 0 } }),
      checkLatestVersions: async () => {}, checkUtilityLatestVersions: async () => {}, checkSelfUpdate: async () => null, refreshRemoteRegistry: async () => ({ ok: false }),
      copyToClipboardAsync: async () => true,
      troubleshootPollMs: 25,
      fieldFixConfigDir: tuiFieldFixDir,
      createTroubleshootSession: (opts) => createTroubleshootSession({ ...opts, baseDir: sessionsBase }),
      detectActiveMux: async () => ({ active: true, backend: 'tmux', inSessionEnv: true, supportsSplitHandoff: true }),
      openSplitHandoff: async (_cmd, _args, opts) => { splitSessionDir = opts.cwd; return { ok: true, backend: 'tmux' }; },
    },
  });
  try {
    await waitUntil(() => !tuiCtl.state.loading, 10000, 20, 'tui initial load');
    tuiCtl.state.textModal = { title: 'Err', lines: ['boom'], scrollOffset: 0 };
    stdin.write('a');
    await waitUntil(() => splitSessionDir !== null, 5000, 15, 'split launched');
    tuiCtl.state.textModal = null;
    enqueueTroubleshootOutboxEvent(splitSessionDir, 'bug-draft', { title: 'First queued draft', summary: 'Body 1' });
    enqueueTroubleshootOutboxEvent(splitSessionDir, 'bug-draft', { title: 'Second queued draft', summary: 'Body 2' });
    await waitUntil(() => tuiCtl.state.bugReportModal?.title?.includes('First queued draft'), 5000, 15, 'first draft opens');
    assert.equal(tuiCtl.state.pendingTroubleshootDraftCount, 1);
    stdin.write('\x1b'); // Esc closes 1st modal -> must open 2nd queued draft automatically
    await waitUntil(() => tuiCtl.state.bugReportModal?.title?.includes('Second queued draft'), 5000, 15, 'second draft opens on close');
    assert.equal(tuiCtl.state.pendingTroubleshootDraftCount, 0);
    stdin.write('\x1b'); // Esc closes 2nd modal
    await waitUntil(() => tuiCtl.state.bugReportModal === null, 5000, 15, 'second draft closed');
    // Default runTui refreshDoctor returns fresh diagnostics so fix-report verifies Resolved (not Unverified)
    tuiDoctorItems = [];
    enqueueTroubleshootOutboxEvent(splitSessionDir, 'fix-report', { ruleId: 'config-syntax', harness: 'claude', summary: 'Resolved via TUI refresh' });
    await waitUntil(() => tuiCtl.state.bugReportModal?.contextKind === 'troubleshoot-fix', 5000, 15, 'fix-report modal opens');
    assert.match(tuiCtl.state.bugReportModal.body, /Doctor Recheck:\*\* Resolved/);
    const tuiFixes = readFieldFixRecords({ configDir: tuiFieldFixDir });
    assert.equal(tuiFixes.length, 1);
    assert.equal(tuiFixes[0].verifiedStatus, 'resolved');
  } finally {
    tuiCtl.exit(0);
    await tuiCtl.waitForExit();
  }

  // 3. Explicit fullscreen drain overlapping an active split refresh is queued (never dropped)
  const fsSession = createTroubleshootSession({ baseDir: sessionsBase, trigger: 'run-modal', lines: ['err'] });
  const splitSession = createTroubleshootSession({ baseDir: sessionsBase, trigger: 'doctor-item', lines: ['doc'] });
  let releaseRefresh;
  const refreshBlocked = new Promise((r) => { releaseRefresh = r; });
  const overlapModals = [];
  const overlapState = { appVersion: '2.16.0', bugReportModal: null, doctorDiagnostics: { items: [] } };
  const overlapCtl = createTroubleshootReturnController({
    state: overlapState,
    configDir: path.join(root, 'overlap-cfg'),
    setNotice: () => {},
    render: () => {},
    openBugReportModal: (bugOpts) => {
      overlapModals.push(bugOpts);
      overlapState.bugReportModal = { contextKind: bugOpts.contextKind };
    },
    refreshDoctor: async () => {
      await refreshBlocked;
      return undefined; // simulates void refreshAll -> fix report must remain unverified, not resolved
    },
  });
  t.after(() => overlapCtl.stop());

  enqueueTroubleshootOutboxEvent(splitSession.sessionDir, 'recheck', { kind: 'path' });
  enqueueTroubleshootOutboxEvent(fsSession.sessionDir, 'fix-report', { ruleId: 'path', summary: 'Fixed PATH while split busy' });

  const splitDrainP = overlapCtl.drainNow(splitSession);
  const fullDrainP = overlapCtl.drainNow(fsSession);
  releaseRefresh();
  await Promise.all([splitDrainP, fullDrainP]);

  assert.equal(overlapModals.length, 1, 'Queued fullscreen drain must execute after split refresh completes');
  assert.equal(overlapModals[0].troubleshootEvent.verifiedStatus, 'unverified', 'Void refreshDoctor must not treat stale state as resolved');

  // 4. Spoofed recheck resolved:true is overridden by actual refresh result, and exit during async recheck preserves remaining outbox files
  const exitSession = createTroubleshootSession({ baseDir: sessionsBase, trigger: 'doctor-item', lines: ['doc'] });
  const spoofNotices = [];
  const spoofCtl = createTroubleshootReturnController({
    state: { appVersion: '2.16.0', bugReportModal: null },
    configDir: path.join(root, 'spoof-cfg'),
    setNotice: (level, text) => spoofNotices.push({ level, text }),
    render: () => {},
    openBugReportModal: () => {},
    refreshDoctor: async () => ({ items: [{ key: 'k1', kind: 'config-syntax', harness: { id: 'claude' } }] }),
  });
  t.after(() => spoofCtl.stop());
  enqueueTroubleshootOutboxEvent(exitSession.sessionDir, 'recheck', { kind: 'config-syntax', harness: 'claude', resolved: true, remainingCount: 0 });
  await spoofCtl.drainNow(exitSession);
  assert.equal(spoofNotices[0].level, 'info');
  assert.match(spoofNotices[0].text, /1 matching/);

  let exitedFlag = false;
  const exitCtl = createTroubleshootReturnController({
    state: { appVersion: '2.16.0', bugReportModal: null },
    configDir: path.join(root, 'exit-cfg'),
    setNotice: () => {},
    render: () => {},
    openBugReportModal: () => {},
    isExited: () => exitedFlag,
    refreshDoctor: async () => {
      exitedFlag = true;
      return { items: [] };
    },
  });
  t.after(() => exitCtl.stop());
  enqueueTroubleshootOutboxEvent(exitSession.sessionDir, 'recheck', { kind: 'config-syntax' });
  enqueueTroubleshootOutboxEvent(exitSession.sessionDir, 'bug-draft', { title: 'Unseen draft on exit', summary: 'Must stay in outbox' });
  await exitCtl.drainNow(exitSession);
  const remainingJson = fs.readdirSync(exitSession.outboxDir).filter((n) => n.endsWith('.json'));
  assert.equal(remainingJson.length, 2, 'Exiting mid-drain must leave unhandled recheck and unseen bug-draft in outbox');

  // 5. Fix-report checked against an explicit cwd or without a Doctor target stays unverified in TUI,
  //    explicit-workspace rechecks do not claim resolved from TUI cwd, and 9+ live splits never evict active sessions
  const cwdModals = [];
  const cwdNotices = [];
  const cwdCtl = createTroubleshootReturnController({
    state: { appVersion: '2.16.0', bugReportModal: null },
    configDir: path.join(root, 'cwd-cfg'),
    setNotice: (level, text) => cwdNotices.push({ level, text }),
    render: () => {},
    openBugReportModal: (bugOpts) => cwdModals.push(bugOpts),
    refreshDoctor: async () => ({ items: [] }),
  });
  t.after(() => cwdCtl.stop());
  const cwdSess = createTroubleshootSession({ baseDir: sessionsBase, trigger: 'doctor-item', lines: ['a'] });
  enqueueTroubleshootOutboxEvent(cwdSess.sessionDir, 'fix-report', { ruleId: 'config-syntax', summary: 'Fixed in other repo', explicitCwdUsed: true });
  enqueueTroubleshootOutboxEvent(cwdSess.sessionDir, 'fix-report', { summary: 'Fixed run-modal command failure' });
  enqueueTroubleshootOutboxEvent(cwdSess.sessionDir, 'recheck', { kind: 'config-syntax', explicitCwdUsed: true });
  await cwdCtl.drainNow(cwdSess);
  assert.equal(cwdModals[0].troubleshootEvent.verifiedStatus, 'unverified');
  assert.equal(cwdCtl.openNextPendingDraft(), true);
  assert.equal(cwdModals[1].troubleshootEvent.verifiedStatus, 'unverified');
  assert.ok(cwdNotices.some((n) => /explicit workspace/i.test(n.text) && !/resolved/i.test(n.text)));

  for (let i = 0; i < 9; i++) {
    cwdCtl.watchSplitSession(createTroubleshootSession({ baseDir: sessionsBase, trigger: 'text-modal', lines: [`s${i}`] }));
  }
  assert.equal(cwdCtl.getWatchedCount(), 9, 'Active split sessions must not be silently evicted');
});

test('#1026 PR #1032 review fixes: async modal reservation, failed ack stops batch, retry dedupe, drainNow pending catch, and host-scoped verification', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const sessionsBase = path.join(root, 'sessions');

  // 1. Async openBugReportModal reserves in-flight slot, awaits completion before acking, and preserves outbox on failure
  const asyncSess = createTroubleshootSession({ baseDir: sessionsBase, trigger: 'doctor-item', item: { key: 'k1', kind: 'config-syntax', harness: { id: 'claude' }, title: 'Bad cfg' } });
  enqueueTroubleshootOutboxEvent(asyncSess.sessionDir, 'bug-draft', { title: 'Async Draft 1', summary: 'First async draft' });
  enqueueTroubleshootOutboxEvent(asyncSess.sessionDir, 'bug-draft', { title: 'Async Draft 2', summary: 'Second async draft' });
  let releaseOpen;
  let openMode = 'fail';
  const asyncState = { appVersion: '2.16.0', bugReportModal: null };
  const asyncOpened = [];
  const asyncCtl = createTroubleshootReturnController({
    state: asyncState,
    configDir: path.join(root, 'async-cfg'),
    setNotice: () => {},
    render: () => {},
    openBugReportModal: (bugOpts) =>
      new Promise((resolve) => {
        releaseOpen = () => {
          if (openMode === 'fail') {
            resolve(false);
            return;
          }
          asyncState.bugReportModal = { title: bugOpts.troubleshootEvent.title };
          asyncOpened.push(bugOpts.troubleshootEvent.title);
          resolve(true);
        };
      }),
  });
  t.after(() => asyncCtl.stop());
  const failDrainP = asyncCtl.drainNow(asyncSess);
  await new Promise((r) => setTimeout(r, 15));
  // While first modal is opening asynchronously, outbox file must NOT be acknowledged yet
  assert.equal(fs.readdirSync(asyncSess.outboxDir).filter((n) => n.endsWith('.json')).length, 2);
  releaseOpen();
  const failRes = await failDrainP;
  assert.equal(failRes.drainedCount, 0, 'Failed async modal open must not acknowledge event');
  assert.equal(fs.readdirSync(asyncSess.outboxDir).filter((n) => n.endsWith('.json')).length, 2);

  openMode = 'ok';
  const okDrainP = asyncCtl.drainNow(asyncSess);
  await new Promise((r) => setTimeout(r, 15));
  // Calling openNextPendingDraft during in-flight async open must be a no-op
  assert.equal(asyncCtl.openNextPendingDraft(), false);
  releaseOpen();
  const okRes = await okDrainP;
  assert.equal(okRes.drainedCount, 2);
  assert.deepEqual(asyncOpened, ['Async Draft 1']);
  assert.equal(asyncCtl.getPendingCount(), 1);

  // 2. Retried fix-report deduplicates field-fixes.jsonl by eventId and fullscreen failure auto-retries via poll timer
  const retryCfg = path.join(root, 'retry-fix-cfg');
  const fixSess = createTroubleshootSession({ baseDir: sessionsBase, trigger: 'doctor-item', item: { key: 'k2', kind: 'config-syntax', harness: { id: 'claude' }, title: 'Bad cfg' } });
  enqueueTroubleshootOutboxEvent(fixSess.sessionDir, 'fix-report', { ruleId: 'config-syntax', harness: 'claude', summary: 'Fixed config once' });
  let failOnce = true;
  let openedAfterRetry = false;
  const retryCtl = createTroubleshootReturnController({
    state: { appVersion: '2.16.0', bugReportModal: null },
    configDir: retryCfg,
    pollIntervalMs: 25,
    setNotice: () => {},
    render: () => {},
    openBugReportModal: () => {
      if (failOnce) {
        failOnce = false;
        return false;
      }
      openedAfterRetry = true;
      return true;
    },
    runTargetedRecheck: async () => ({ items: [] }),
  });
  t.after(() => retryCtl.stop());
  await retryCtl.drainNow(fixSess);
  assert.equal(retryCtl.getWatchedCount(), 1, 'Failed one-shot fullscreen drain must schedule retry polling');
  await waitUntil(() => openedAfterRetry, 3000, 15, 'auto-retry opens fix-report modal');
  await waitUntil(() => retryCtl.getWatchedCount() === 0, 3000, 15, 'retry-only session unregisters once drained');
  assert.equal(readFieldFixRecords({ configDir: retryCfg }).length, 1, 'Retried fix-report must not duplicate field-fixes.jsonl entry');

  // 3. Failed outbox acknowledgement (file swapped before ack) stops batch with warning and does not advance
  const ackSess = createTroubleshootSession({ baseDir: sessionsBase, trigger: 'text-modal', lines: ['err'] });
  const ackTs = 1_700_000_005_000;
  const e1 = enqueueTroubleshootOutboxEvent(ackSess.sessionDir, 'bug-draft', { title: 'Ack Event 1', summary: 'Body 1' }, { now: ackTs });
  enqueueTroubleshootOutboxEvent(ackSess.sessionDir, 'bug-draft', { title: 'Ack Event 2', summary: 'Body 2' }, { now: ackTs });
  const ackNotices = [];
  const ackCtl = createTroubleshootReturnController({
    state: { appVersion: '2.16.0', bugReportModal: null },
    configDir: path.join(root, 'ack-cfg'),
    setNotice: (level, text) => ackNotices.push({ level, text }),
    render: () => {},
    openBugReportModal: () => {
      // Simulate file replaced on disk before ack runs (inode/size changes -> ack returns false)
      writeFileAtomic(e1.path, JSON.stringify({ replaced: true, pad: 'x'.repeat(200) }), { mode: 0o600, mkdir: false });
      return true;
    },
    now: () => ackTs,
  });
  t.after(() => ackCtl.stop());
  const ackRes = await ackCtl.drainNow(ackSess);
  assert.equal(ackRes.drainedCount, 0, 'Failed ack must not count event as drained or advance to Event 2');
  assert.ok(ackNotices.some((n) => n.level === 'warn' && /acknowledge/i.test(n.text)));

  // 4. Throwing openNextPendingDraft during drainNow does not reject drainNow
  const pendingState = { appVersion: '2.16.0', bugReportModal: { title: 'Busy' } };
  const pendingSess = createTroubleshootSession({ baseDir: sessionsBase, trigger: 'text-modal', lines: ['err'] });
  enqueueTroubleshootOutboxEvent(pendingSess.sessionDir, 'bug-draft', { title: 'Queued Throw Draft', summary: 'Body' });
  const pendingNotices = [];
  const pendingCtl = createTroubleshootReturnController({
    state: pendingState,
    configDir: path.join(root, 'pending-cfg'),
    setNotice: (level, text) => pendingNotices.push({ level, text }),
    render: () => {},
    openBugReportModal: () => {
      throw new Error('pending open boom');
    },
  });
  t.after(() => pendingCtl.stop());
  await pendingCtl.drainNow(pendingSess);
  assert.equal(pendingCtl.getPendingCount(), 1);
  pendingState.bugReportModal = null;
  const drainRes = await pendingCtl.drainNow(pendingSess);
  assert.equal(drainRes.ok, true, 'drainNow must not reject when opening a pending draft throws');
  assert.equal(pendingCtl.getPendingCount(), 1, 'Throwing pending draft must remain queued');
  assert.ok(pendingNotices.some((n) => n.level === 'warn' && /pending open boom/.test(n.text)));

  // 5. Host-scoped TUI verification passes cwd: null so project findings in process.cwd() do not produce false Still detected
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { DEFAULT_CONFIG } = await import('../../src/config.js');
  const { runTui } = await import('../../src/tui.js');
  const seenDoctorCwds = [];
  let hostSplitDir = null;
  const harnesses = [{ id: 'claude', name: 'Claude Code', installed: true, inPath: true, activePath: process.execPath, duplicates: [] }];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.isTTY = true;
  stdout.isTTY = true;
  stdin.setRawMode = () => {};
  const scopedTui = await runTui({
    stdin,
    stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    escapeCodeTimeout: 5,
    env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', askAgent: 'claude', welcomeCompleted: true, lastSeenVersion: '9.9.9' }),
      saveConfig: () => {}, saveConfigSafe: () => ({ ok: true }), replaceConfigSafe: () => ({ ok: true }),
      loadWslCache: () => ({}), resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode' }), attachDiskFootprints: () => {},
      scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanRunningProcesses: async () => ({ available: false, byHarness: new Map(), byDesktop: new Map(), activeProcesses: [], totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 } }),
      scanInstalledUtilitiesAsync: async () => [],
      scanEcosystem: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }),
      runDoctorDiagnostics: (opts) => {
        seenDoctorCwds.push(opts.cwd);
        // Project finding only exists when cwd is non-null (default TUI cwd)
        const hasProjectFinding = opts.cwd !== null;
        return {
          items: hasProjectFinding
            ? [{ key: 'cfg:proj:claude', kind: 'config-syntax', harness: { id: 'claude' }, title: 'Project cfg' }]
            : [],
          summary: { errors: hasProjectFinding ? 1 : 0, warnings: 0, info: 0 },
        };
      },
      checkLatestVersions: async () => {}, checkUtilityLatestVersions: async () => {}, checkSelfUpdate: async () => null, refreshRemoteRegistry: async () => ({ ok: false }),
      copyToClipboardAsync: async () => true,
      troubleshootPollMs: 25,
      fieldFixConfigDir: path.join(root, 'scoped-fix-cfg'),
      createTroubleshootSession: (opts) => createTroubleshootSession({ ...opts, baseDir: sessionsBase }),
      detectActiveMux: async () => ({ active: true, backend: 'tmux', inSessionEnv: true, supportsSplitHandoff: true }),
      openSplitHandoff: async (_cmd, _args, opts) => { hostSplitDir = opts.cwd; return { ok: true, backend: 'tmux' }; },
    },
  });
  try {
    await waitUntil(() => !scopedTui.state.loading, 10000, 20, 'scopedTui loaded');
    scopedTui.state.textModal = { title: 'Err', lines: ['global config syntax error'], scrollOffset: 0 };
    stdin.write('a');
    await waitUntil(() => hostSplitDir !== null, 5000, 15, 'host split launched');
    scopedTui.state.textModal = null;
    enqueueTroubleshootOutboxEvent(hostSplitDir, 'fix-report', { ruleId: 'config-syntax', harness: 'claude', summary: 'Fixed global config' });
    await waitUntil(() => scopedTui.state.bugReportModal?.contextKind === 'troubleshoot-fix', 5000, 15, 'host fix-report modal opens');
    assert.ok(seenDoctorCwds.includes(null), 'Host-scoped TUI fix verification must run Doctor with cwd: null');
    assert.match(scopedTui.state.bugReportModal.body, /Doctor Recheck:\*\* Resolved/);
  } finally {
    scopedTui.exitAltScreen({ skipTty: true });
    stdin.destroy();
    stdout.destroy();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from './helpers/rm-temp.js';

import {
  createTroubleshootSession,
  enqueueTroubleshootOutboxEvent,
  readFieldFixRecords,
} from '../src/troubleshoot-session.js';
import { createTroubleshootReturnController } from '../src/tui/troubleshoot-return.js';
import { buildBugReportDraft } from '../src/tui/bug-report.js';
import { renderBugReportModal } from '../src/tui/modals.js';
import { stripAnsi } from '../src/ansi.js';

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
  const { DEFAULT_CONFIG } = await import('../src/config.js');
  const { runTui } = await import('../src/tui.js');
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

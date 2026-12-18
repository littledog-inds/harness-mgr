import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import {
  DOCTOR_KIND_META,
  KIND_RANK,
  getDoctorKindRank,
  getDoctorKindCategory,
  checkCacheAndLocks,
  buildDoctorReport,
} from '../../src/doctor.js';
import {
  computeInMemoryDoctorDiagnostics,
  mergeDoctorDiagnostics,
} from '../../src/doctor-worker.js';
import {
  attachDiskFootprints,
  attachDiskFootprintsAsync,
  formatDiskFootprint,
  hasPrunableHarnessCache,
} from '../../src/sessions.js';
import {
  filterDoctorItemsByCategory,
  getDoctorDisplayItems,
  buildDoctorInspectorPanel,
} from '../../src/tui/doctor.js';
import { doesDoctorPlanDeleteFiles, createTuiActions } from '../../src/tui/actions.js';
import { createActionMenuController } from '../../src/tui/action-menu.js';
import { buildInspectorPanel } from '../../src/tui/render-panels.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { runTui } from '../../src/tui.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { stripAnsi, setIconMode, getIconMode } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

function createMockTty({ cols = 100, rows = 28 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;

  let outBuf = '';
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.write = (chunk) => {
    outBuf += String(chunk);
    return true;
  };

  const signalTarget = new EventEmitter();
  const exitCodes = [];
  const exitFn = (code = 0) => {
    exitCodes.push(code);
  };
  return {
    stdin,
    stdout,
    signalTarget,
    exitFn,
    exitCodes,
    getOutput: () => outBuf,
  };
}

const delay = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

async function sendKey(stdin, seq, waitMs = 30) {
  stdin.write(seq);
  await delay(waitMs);
}

async function waitFor(predicate, timeoutMs = 3000, stepMs = 15) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await delay(stepMs);
  }
  return false;
}

function makeTempDir(prefix, baseDir = os.tmpdir()) {
  const raw = fs.mkdtempSync(path.join(baseDir, prefix));
  return fs.realpathSync.native(raw);
}

// ═════════════════════════════════════════════════════════════════════════════
// #338: Doctor fix confirms that delete data open with Cancel selected
// ═════════════════════════════════════════════════════════════════════════════

test('#338 unit: doesDoctorPlanDeleteFiles identifies deleting plans regardless of tier', () => {
  // Tier 1 deleting plans
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'cache-bloat', fixTier: 'safe-auto', status: 'planned', cacheDirs: ['/tmp/c'] }), true);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'artifact', fixTier: 'safe-auto', status: 'planned', artifacts: [{ path: '/tmp/a.old' }] }), true);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'stale-lock', fixTier: 'safe-auto', status: 'planned', targetPath: '/tmp/a.lock' }), true);
  // Tier 2 deleting plans
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'state-bloat', fixTier: 'confirm-with-diff', status: 'planned' }), true);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'duplicate', fixTier: 'confirm-with-diff', status: 'planned' }), true);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'skill-duplicate', fixTier: 'confirm-with-diff', status: 'planned' }), true);
  // Explicit or structural deletion markers independent of kind/tier
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'custom-op', fixTier: 'safe-auto', status: 'planned', deletesFiles: true }), true);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'custom-op', fixTier: 'safe-auto', status: 'planned', deletePaths: ['/tmp/x'] }), true);

  // Non-deleting Tier 1 plans
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'auth-perms', fixTier: 'safe-auto', status: 'planned', targetPath: '/tmp/auth.json' }), false);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'hook-crlf', fixTier: 'safe-auto', status: 'planned', targetPath: '/tmp/hook.sh' }), false);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'path-hygiene', fixTier: 'safe-auto', status: 'planned' }), false);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'path', fixTier: 'safe-auto', status: 'planned' }), false);
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'repair', fixTier: 'safe-auto', status: 'planned' }), false);
  // Non-planned statuses
  assert.equal(doesDoctorPlanDeleteFiles({ kind: 'cache-bloat', fixTier: 'safe-auto', status: 'skipped', cacheDirs: ['/tmp/c'] }), false);
});

test('#338 interactive TUI: K, f, F, and Doctor action-menu opens Cancel-preselected destructive confirms for deleting plans', async () => {
  // Create temporary cache & artifact files inside os.homedir() so planCacheBloatFix's anchor check passes cross-platform
  const tmpRoot = makeTempDir('.hm-test-338-', os.homedir());
  const cacheDir = path.join(tmpRoot, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const cacheFile = path.join(cacheDir, 'blob.bin');
  fs.writeFileSync(cacheFile, Buffer.alloc(4096, 0x41));
  const staleCacheTime = new Date(Date.now() - 48 * 60 * 60 * 1000);
  fs.utimesSync(cacheFile, staleCacheTime, staleCacheTime);

  const artOld = path.join(tmpRoot, 'codex.exe.old.1');
  const artNew = path.join(tmpRoot, 'codex.exe.old.2');
  fs.writeFileSync(artOld, 'old-copy');
  fs.writeFileSync(artNew, 'new-copy');
  const oldTime = new Date(Date.now() - 120_000);
  const newTime = new Date(Date.now() - 10_000);
  fs.utimesSync(artOld, oldTime, oldTime);
  fs.utimesSync(artNew, newTime, newTime);

  const hookFile = path.join(tmpRoot, 'hook.sh');
  fs.writeFileSync(hookFile, '#!/bin/sh\r\necho hi\r\n');

  const harness = {
    id: 'codex',
    name: 'Codex CLI',
    installed: true,
    installedVersion: '1.0.0',
    source: 'npm',
    inPath: true,
    cacheBytes: 300 * 1024 * 1024,
    dataBytes: 300 * 1024 * 1024,
    cacheDirs: [cacheDir],
  };

  const cacheBloatItem = {
    key: 'cache-bloat:codex',
    kind: 'cache-bloat',
    fixTier: 'safe-auto',
    severity: 'warn',
    title: 'Codex CLI cache bloat',
    subtitle: '300.0 MB',
    detail: 'Cache exceeds threshold',
    harness,
    path: cacheDir,
    sizeBytes: 300 * 1024 * 1024,
    cacheDirs: [cacheDir],
    pruneTarget: { harnessId: 'codex', harness, cacheDirs: [cacheDir], canPrune: true },
    actions: ['prune-cache'],
  };

  const artifactOldObj = {
    name: path.basename(artOld),
    path: artOld,
    sizeBytes: 8,
    mtimeMs: oldTime.getTime(),
    type: 'old-binary',
    isDirectory: false,
  };
  const artifactNewObj = {
    name: path.basename(artNew),
    path: artNew,
    sizeBytes: 8,
    mtimeMs: newTime.getTime(),
    type: 'old-binary',
    isDirectory: false,
  };
  const artifactItem = {
    key: `art:${artOld}`,
    kind: 'artifact',
    fixTier: 'safe-auto',
    severity: 'info',
    title: path.basename(artOld),
    subtitle: '8 B',
    detail: artOld,
    path: artOld,
    sizeBytes: 8,
    artifact: artifactOldObj,
    actions: ['clean-artifact'],
  };

  const hookCrlfItem = {
    key: `hook-crlf:${hookFile}`,
    kind: 'hook-crlf',
    fixTier: 'safe-auto',
    severity: 'warn',
    title: 'Hook hook.sh has CRLF line endings',
    subtitle: 'CRLF',
    detail: hookFile,
    path: hookFile,
    sizeBytes: 0,
  };

  const tty = createMockTty();
  let ctl;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      skipInitialRefresh: true,
      escapeCodeTimeout: 20,
      initialState: {
        welcomeModal: null,
        tab: 2, // Doctor tab
        harnesses: [harness],
        artifacts: [artifactOldObj, artifactNewObj],
        doctorDiagnostics: {
          items: [cacheBloatItem, artifactItem],
          summary: { total: 2, errors: 0, warnings: 1, info: 1, byKind: { 'cache-bloat': 1, artifact: 1 } },
          pendingFsScan: false,
        },
        config: { ...DEFAULT_CONFIG, welcomeSeenVersion: '9.9.9', viewMode: 'full' },
      },
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, welcomeSeenVersion: '9.9.9', viewMode: 'full' }),
      },
    });

    // Ensure Doctor tab is active and cache-bloat item (index 0) is selected
    assert.equal(ctl.state.tab, 2);

    // 1. Press [K] on cache-bloat row -> destructive: true, selected: 1 (Cancel)
    await sendKey(tty.stdin, 'K', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.confirm)), 'Pressing [K] on cache-bloat must open confirm modal');
    assert.equal(ctl.state.confirm.destructive, true, '[K] cache-bloat confirm must be destructive');
    assert.equal(ctl.state.confirm.selected, 1, '[K] cache-bloat confirm must preselect Cancel (1)');
    // Pressing Enter immediately cancels without deleting cacheFile
    await sendKey(tty.stdin, '\r', 50);
    assert.equal(ctl.state.confirm, null, 'Enter on Cancel-preselected confirm must dismiss it');
    assert.equal(fs.existsSync(cacheFile), true, 'Cache file must NOT be deleted when pressing K then Enter');

    // 2. Press [f] on cache-bloat row -> destructive: true, selected: 1 (Cancel)
    await sendKey(tty.stdin, 'f', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.confirm)), 'Pressing [f] on cache-bloat must open confirm modal');
    assert.equal(ctl.state.confirm.destructive, true, '[f] cache-bloat confirm must be destructive');
    assert.equal(ctl.state.confirm.selected, 1, '[f] cache-bloat confirm must preselect Cancel (1)');
    await sendKey(tty.stdin, '\r', 50);
    assert.equal(fs.existsSync(cacheFile), true, 'Cache file must NOT be deleted when pressing f then Enter');

    // 3. Action-menu entry ("Prune harness cache") on cache-bloat row -> destructive: true, selected: 1 (Cancel)
    await sendKey(tty.stdin, '\r', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.actionMenu)), 'Enter on Doctor item must open action menu');
    const pruneIdx = ctl.state.actionMenu.actions.findIndex((a) => /prune harness cache/i.test(a.label));
    assert.ok(pruneIdx >= 0, 'Action menu must contain Prune harness cache entry');
    ctl.state.actionMenu.selected = pruneIdx;
    await sendKey(tty.stdin, '\r', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.confirm)), 'Action-menu Prune must open confirm modal');
    assert.equal(ctl.state.confirm.destructive, true, 'Action-menu Prune confirm must be destructive');
    assert.equal(ctl.state.confirm.selected, 1, 'Action-menu Prune confirm must preselect Cancel (1)');
    await sendKey(tty.stdin, '\r', 50);
    assert.equal(fs.existsSync(cacheFile), true, 'Cache file must NOT be deleted when confirming Cancel from action menu');

    // 4. Move to artifact row and press [f] -> destructive: true, selected: 1 (Cancel)
    await sendKey(tty.stdin, 'j', 40);
    await sendKey(tty.stdin, 'f', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.confirm)), 'Pressing [f] on artifact must open confirm modal');
    assert.equal(ctl.state.confirm.destructive, true, '[f] artifact confirm must be destructive');
    assert.equal(ctl.state.confirm.selected, 1, '[f] artifact confirm must preselect Cancel (1)');
    await sendKey(tty.stdin, '\r', 50);
    assert.equal(fs.existsSync(artOld), true, 'Artifact must NOT be deleted when pressing f then Enter');

    // 5. Press [F] (Fix All Tier 1 Safe-Auto) when bundle includes deleting plans -> destructive: true, selected: 1 (Cancel)
    await sendKey(tty.stdin, 'F', 60);
    assert.ok(await waitFor(() => Boolean(ctl.state.confirm)), 'Pressing [F] must open Fix All confirm modal');
    assert.equal(ctl.state.confirm.destructive, true, '[F] Fix All containing deleting plans must be destructive');
    assert.equal(ctl.state.confirm.selected, 1, '[F] Fix All containing deleting plans must preselect Cancel (1)');
    await sendKey(tty.stdin, '\r', 50);
    assert.equal(fs.existsSync(cacheFile), true, 'Fix All Enter on Cancel must NOT delete cache');
    assert.equal(fs.existsSync(artOld), true, 'Fix All Enter on Cancel must NOT delete artifact');

    // 6. Press [F] when bundle contains ONLY non-deleting Tier 1 fixes (hook-crlf) -> destructive: false, selected: 0
    ctl.state.doctorDiagnostics = {
      items: [hookCrlfItem],
      summary: { total: 1, errors: 0, warnings: 1, info: 0, byKind: { 'hook-crlf': 1 } },
      pendingFsScan: false,
    };
    await sendKey(tty.stdin, 'F', 60);
    assert.ok(await waitFor(() => Boolean(ctl.state.confirm)), 'Pressing [F] on non-deleting Tier 1 must open confirm');
    assert.equal(ctl.state.confirm.destructive, false, 'Non-deleting Fix All must NOT be marked destructive');
    assert.equal(ctl.state.confirm.selected, 0, 'Non-deleting Fix All may preselect Confirm (0)');
    await sendKey(tty.stdin, '\x1b', 80);
  } finally {
    await ctl?.exit?.(0);
    rmTemp(tmpRoot);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// #346: Doctor merge preserves hmInstall/liveProbes, shared kind table, report wait
// ═════════════════════════════════════════════════════════════════════════════

test('#346: mergeDoctorDiagnostics preserves hmInstall, liveProbes, and summary counters for buildDoctorReport', () => {
  const inMem = computeInMemoryDoctorDiagnostics({ harnesses: [], artifacts: [], ecosystem: null });
  const fsDiag = {
    items: [
      {
        key: 'hm-shadowed:path',
        kind: 'hm-shadowed',
        severity: 'warn',
        title: 'hm binary shadowed by older install',
        detail: 'Active hm shadows older copy',
        activeInstall: { execPath: '/usr/local/bin/hm', installType: 'npm', version: '2.9.1', stale: false },
        shadowedInstalls: [{ execPath: '/opt/old/hm', installType: 'npm', version: '2.8.0', stale: true }],
      },
      {
        key: 'hm-cloud-git:active',
        kind: 'hm-cloud-git',
        severity: 'warn',
        title: 'hm git clone in OneDrive',
        detail: 'Cloud sync locks .git',
      },
      {
        key: 'mcp-live-error:foo',
        kind: 'mcp-live-error',
        severity: 'error',
        title: 'MCP foo live handshake failed',
        detail: 'Exited with code 1',
      },
    ],
    summary: {
      total: 3,
      errors: 1,
      warnings: 2,
      info: 0,
      configsChecked: 2,
      configsInvalid: 0,
      configsSkipped: 0,
      toolchainsReady: 4,
      toolchainsTotal: 5,
      deadPathDirs: 1,
      duplicatePathDirs: 0,
      unprobedPathDirs: 0,
      shadowedHmInstalls: 1,
      cloudSyncedHmGit: true,
      liveProbesEnabled: true,
      liveMcpProbed: 2,
      liveMcpHealthy: 1,
      liveMcpFailed: 1,
      liveAuthExpired: 1,
      byKind: {},
      byTier: { 'safe-auto': 0, 'confirm-with-diff': 0, 'manual-guided': 3 },
    },
    configSyntax: [],
    pathHygiene: { totalEntries: 3, validDirs: ['/usr/bin'], deadDirs: ['/nope'], duplicates: [], unprobedDirs: [] },
    hmInstall: {
      active: { execPath: '/usr/local/bin/hm', installType: 'npm', version: '2.9.1', stale: false },
      shadowed: [{ execPath: '/opt/old/hm', installType: 'npm', version: '2.8.0', stale: true }],
      installs: [],
      isShadowed: true,
      cleanupCommands: [{ note: 'Remove old copy', command: 'rm /opt/old/hm' }],
      cloudSync: { provider: 'OneDrive', matchedSegment: 'OneDrive', path: '/Users/dev/OneDrive/hm' },
    },
    liveProbes: {
      enabled: true,
      mcpServers: [{ name: 'foo', harnessId: 'claude', scope: 'global', status: 'error', error: 'exit 1' }],
      auth: [{ harnessId: 'claude', name: 'Claude Code', tokenStatus: 'expired', expiryAge: '2d ago', conflicts: [] }],
      summary: { mcp: { probed: 2, healthy: 1, failed: 1 }, auth: { expired: 1, conflicts: 0 } },
    },
    toolchains: [],
    authPresence: { harnesses: [], envVars: [], overrides: [], items: [] },
    nativeDoctorTargets: [],
  };

  const merged = mergeDoctorDiagnostics(inMem, fsDiag);
  assert.deepEqual(merged.hmInstall, fsDiag.hmInstall, 'mergeDoctorDiagnostics must preserve hmInstall');
  assert.deepEqual(merged.liveProbes, fsDiag.liveProbes, 'mergeDoctorDiagnostics must preserve liveProbes');
  assert.equal(merged.summary.shadowedHmInstalls, 1, 'summary.shadowedHmInstalls must be preserved');
  assert.equal(merged.summary.cloudSyncedHmGit, true, 'summary.cloudSyncedHmGit must be preserved');
  assert.equal(merged.summary.liveProbesEnabled, true, 'summary.liveProbesEnabled must be preserved');
  assert.equal(merged.summary.liveMcpFailed, 1, 'summary.liveMcpFailed must be preserved');
  assert.equal(merged.summary.liveAuthExpired, 1, 'summary.liveAuthExpired must be preserved');

  // Verify buildDoctorReport on the merged result includes both Harness Manager Install and Live Probes sections
  const report = buildDoctorReport({ appVersion: '2.9.1', harnesses: [], diagnostics: merged });
  assert.match(report, /### Harness Manager Install/, 'Merged TUI report must include Harness Manager Install section');
  assert.match(report, /Shadowed Installs:\*\* 1/, 'Merged TUI report must include shadowed install details');
  assert.match(report, /Cloud-Synced Git Warning/, 'Merged TUI report must include cloud-sync git warning');
  assert.match(report, /## Live Probes/, 'Merged TUI report must include Live Probes section');
});

test('#346: shared kind table covers all new kinds in category filters and deterministic ordering', () => {
  const newKindsExpected = [
    ['gitignore-leak', 'config'],
    ['hm-shadowed', 'installs'],
    ['hm-cloud-git', 'installs'],
    ['mcp-live-error', 'ecosystem'],
    ['mcp-live-timeout', 'ecosystem'],
    ['mcp-context-cost', 'ecosystem'],
    ['mcp-live-skipped', 'ecosystem'],
    ['live-auth-expired', 'config'],
    ['live-auth-conflict', 'config'],
    ['live-auth-status', 'config'],
  ];

  for (const [kind, expectedCat] of newKindsExpected) {
    assert.ok(Object.prototype.hasOwnProperty.call(DOCTOR_KIND_META, kind), `DOCTOR_KIND_META must define ${kind}`);
    assert.ok(KIND_RANK[kind] < 99, `KIND_RANK[${kind}] must not fall back to 99`);
    assert.equal(getDoctorKindRank(kind), KIND_RANK[kind], `getDoctorKindRank(${kind}) must match KIND_RANK`);
    assert.equal(getDoctorKindCategory(kind), expectedCat, `getDoctorKindCategory(${kind}) must be ${expectedCat}`);

    const sampleItem = { key: `${kind}:1`, kind, severity: 'warn', title: `Sample ${kind}` };
    const matched = filterDoctorItemsByCategory([sampleItem], expectedCat);
    assert.equal(matched.length, 1, `${kind} must appear under category filter "${expectedCat}"`);
  }

  // Verify TUI sort-by-kind and doctor-worker merge sort agree identically with doctor.js KIND_RANK
  const unsorted = [
    { key: 'a', kind: 'mcp-live-skipped', severity: 'warn', title: 'z' },
    { key: 'b', kind: 'hm-shadowed', severity: 'warn', title: 'y' },
    { key: 'c', kind: 'gitignore-leak', severity: 'warn', title: 'x' },
    { key: 'd', kind: 'mcp-live-error', severity: 'warn', title: 'w' },
    { key: 'e', kind: 'live-auth-expired', severity: 'warn', title: 'v' },
  ];
  const state = createInitialTuiState({
    doctorDiagnostics: { items: unsorted, pendingFsScan: false },
    tabSort: { doctor: 'kind' },
  });
  const tuiOrdered = getDoctorDisplayItems(state).map((it) => it.kind);
  const workerOrdered = mergeDoctorDiagnostics(
    computeInMemoryDoctorDiagnostics(),
    { items: unsorted }
  ).items.map((it) => it.kind);
  const expectedOrder = [...unsorted]
    .sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind])
    .map((it) => it.kind);

  assert.deepEqual(tuiOrdered, expectedOrder, 'TUI getDoctorDisplayItems must use shared KIND_RANK order');
  assert.deepEqual(workerOrdered, expectedOrder, 'doctor-worker mergeDoctorDiagnostics must use shared KIND_RANK order');
});

test('#346: copyRedactedDoctorReport waits for superseding generation and warns if pendingFsScan remains true', async () => {
  // Case A: generation 1 resolves early (superseded while pendingFsScan still true), generation 2 finishes cleanly
  const copiedA = [];
  const noticesA = [];
  let genCall = 0;
  const stateA = createInitialTuiState({
    appVersion: '2.9.1',
    harnesses: [],
    doctorDiagnostics: {
      items: [],
      summary: { total: 0, errors: 0, warnings: 0, info: 0 },
      pendingFsScan: true,
    },
  });
  let resolveGen1;
  let resolveGen2;
  const p1 = new Promise((r) => { resolveGen1 = r; });
  const p2 = new Promise((r) => { resolveGen2 = r; });

  const actionsA = createTuiActions({
    state: stateA,
    runtime: { exited: false, lastCols: 100, lastRows: 28 },
    services: {
      copyToClipboardAsync: async (text) => {
        copiedA.push(text);
        return true;
      },
    },
    core: {
      render: () => {},
      setNotice: (level, text) => noticesA.push({ level, text }),
      copyTextToClipboard: (text, { onResult } = {}) => {
        copiedA.push(text);
        onResult?.(true);
      },
      waitForDoctorDiagnostics: () => {
        genCall += 1;
        return genCall === 1 ? p1 : p2;
      },
    },
  });

  actionsA.copyRedactedDoctorReport();
  // Generation 1 resolves early (superseded), pendingFsScan is STILL true
  resolveGen1();
  await delay(25);
  assert.equal(copiedA.length, 0, 'Must NOT emit report yet when generation 1 resolves while pendingFsScan is still true');

  // Generation 2 completes and sets full FS diagnostics with hmInstall
  stateA.doctorDiagnostics = {
    items: [],
    summary: { total: 0, errors: 0, warnings: 0, info: 0, shadowedHmInstalls: 1 },
    hmInstall: {
      active: { execPath: '/usr/local/bin/hm', installType: 'npm', version: '2.9.1', stale: false },
      shadowed: [{ execPath: '/opt/old/hm', installType: 'npm', version: '2.8.0', stale: true }],
      isShadowed: true,
      cleanupCommands: [],
      cloudSync: null,
    },
    pendingFsScan: false,
  };
  resolveGen2();
  assert.ok(await waitFor(() => copiedA.length === 1), 'Must emit report once generation 2 finishes');
  assert.match(copiedA[0], /### Harness Manager Install/, 'Report after generation 2 must include FS hmInstall data');
  assert.equal(copiedA[0].includes('Filesystem Doctor checks did not complete'), false, 'Complete report must not include incomplete warning');
  assert.equal(noticesA.at(-1)?.level, 'ok');

  // Case B: waitForDoctorDiagnostics resolves while pendingFsScan is STILL true (cancelled/failed) -> must warn!
  const copiedB = [];
  const noticesB = [];
  const stateB = createInitialTuiState({
    appVersion: '2.9.1',
    harnesses: [],
    doctorDiagnostics: {
      items: [],
      summary: { total: 0, errors: 0, warnings: 0, info: 0 },
      pendingFsScan: true,
    },
  });
  const stuckPromise = Promise.resolve();
  const actionsB = createTuiActions({
    state: stateB,
    runtime: { exited: false, lastCols: 100, lastRows: 28 },
    services: {},
    core: {
      render: () => {},
      setNotice: (level, text) => noticesB.push({ level, text }),
      copyTextToClipboard: (text, { onResult } = {}) => {
        copiedB.push(text);
        onResult?.(true);
      },
      waitForDoctorDiagnostics: () => stuckPromise,
    },
  });

  actionsB.copyRedactedDoctorReport();
  assert.ok(await waitFor(() => copiedB.length === 1), 'Must finish copy attempt when no newer generation exists');
  assert.match(copiedB[0], /Filesystem Doctor checks did not complete/i, 'Partial report must warn that FS checks may be missing');
  assert.equal(noticesB.at(-1)?.level, 'warn', 'Notice must warn when copied report is missing FS checks');
  assert.match(noticesB.at(-1)?.text || '', /incomplete|partial/i);
});

// ═════════════════════════════════════════════════════════════════════════════
// #351: Disk footprint entry caps mark sizes, keep cache actions, and flag bloat
// ═════════════════════════════════════════════════════════════════════════════

test('#351: capped and unscanned footprints stay marked in TUI/CLI, keep cache actions, and warn in checkCacheAndLocks', async () => {
  const tmpRoot = makeTempDir('hm-test-351-');
  try {
    const h1Data = path.join(tmpRoot, 'h1');
    const h1Cache = path.join(h1Data, 'cache');
    const h1CacheSub = path.join(h1Cache, 'sub');
    fs.mkdirSync(h1CacheSub, { recursive: true });
    for (let i = 0; i < 12; i++) {
      fs.writeFileSync(path.join(h1Data, `file-${i}.dat`), Buffer.alloc(1024, 0x42));
    }
    fs.writeFileSync(path.join(h1CacheSub, 'cached.dat'), Buffer.alloc(2048, 0x43));

    const h2Data = path.join(tmpRoot, 'h2');
    const h2Cache = path.join(h2Data, 'cache');
    fs.mkdirSync(h2Cache, { recursive: true });
    fs.writeFileSync(path.join(h2Cache, 'big.bin'), Buffer.alloc(4096, 0x44));

    const dataDirMap = {
      h1: { dataDirs: [h1Data], cacheDirs: [h1Cache] },
      h2: { dataDirs: [h2Data], cacheDirs: [h2Cache] },
    };

    // Tight caps: h1 hits per-harness/total cap (partial), h2 is completely unscanned (null bytes)
    const syncHarnesses = [{ id: 'h1', name: 'Harness One' }, { id: 'h2', name: 'Harness Two' }];
    attachDiskFootprints(syncHarnesses, { dataDirMap, maxEntriesPerHarness: 5, maxTotalEntries: 5 });

    assert.equal(syncHarnesses[0].diskFootprintCapped, true, 'h1 must be marked capped');
    assert.equal(syncHarnesses[0].diskFootprintUnscanned, false, 'h1 scanned partial entries so not unscanned');
    assert.ok(syncHarnesses[0].cacheDirs.includes(h1Cache), 'h1 must retain existing cacheDir when capped');
    assert.ok(syncHarnesses[0].dataDirs.includes(h1Data), 'h1 must retain existing dataDir when capped');

    assert.equal(syncHarnesses[1].diskFootprintCapped, true, 'h2 must be marked capped');
    assert.equal(syncHarnesses[1].diskFootprintUnscanned, true, 'h2 must be marked unscanned');
    assert.equal(syncHarnesses[1].dataBytes, null, 'h2 unscanned dataBytes is null');
    assert.equal(syncHarnesses[1].cacheBytes, null, 'h2 unscanned cacheBytes is null');
    assert.ok(syncHarnesses[1].cacheDirs.includes(h2Cache), 'h2 must still discover existing cacheDir via lstat');
    assert.ok(syncHarnesses[1].dataDirs.includes(h2Data), 'h2 must still discover existing dataDir via lstat');

    // Async variant matches sync behavior
    const asyncHarnesses = [{ id: 'h1', name: 'Harness One' }, { id: 'h2', name: 'Harness Two' }];
    await attachDiskFootprintsAsync(asyncHarnesses, { dataDirMap, maxEntriesPerHarness: 5, maxTotalEntries: 5 });
    assert.equal(asyncHarnesses[0].diskFootprintCapped, true);
    assert.ok(asyncHarnesses[0].cacheDirs.includes(h1Cache));
    assert.equal(asyncHarnesses[1].diskFootprintUnscanned, true);
    assert.ok(asyncHarnesses[1].cacheDirs.includes(h2Cache));
    assert.ok(asyncHarnesses[1].dataDirs.includes(h2Data));

    // formatDiskFootprint & hasPrunableHarnessCache helpers
    assert.equal(formatDiskFootprint(2048, { capped: false }), '2.0 KB');
    assert.equal(formatDiskFootprint(2048, { capped: true, ascii: false }), '≥ 2.0 KB');
    assert.equal(formatDiskFootprint(2048, { capped: true, ascii: true }), '>= 2.0 KB');
    assert.equal(formatDiskFootprint(null, { unscanned: true }), 'unscanned (cap reached)');
    assert.equal(hasPrunableHarnessCache(syncHarnesses[0]), true);
    assert.equal(hasPrunableHarnessCache(syncHarnesses[1]), true);
    assert.equal(hasPrunableHarnessCache({ cacheBytes: 0, cacheDirs: [] }), false);

    // TUI Installed inspector marks capped (`≥ X`) and unscanned (`unscanned (cap reached)`) instead of hiding Data row
    const prevIconMode = getIconMode();
    try {
      setIconMode('unicode');
      const cappedState = createInitialTuiState({ tab: 0, harnesses: [{ ...syncHarnesses[0], installed: true, dataBytes: 10240, cacheBytes: 0 }] });
      const cappedLines = stripAnsi(buildInspectorPanel(cappedState, 60, 22).join('\n'));
      assert.match(cappedLines, /Data\s+≥ 10\.0 KB/, 'Installed inspector must mark capped dataBytes with ≥');

      const unscannedState = createInitialTuiState({ tab: 0, harnesses: [{ ...syncHarnesses[1], installed: true }] });
      const unscannedLines = stripAnsi(buildInspectorPanel(unscannedState, 60, 22).join('\n'));
      assert.match(unscannedLines, /Data\s+unscanned \(cap reached\)/, 'Installed inspector must display Data row when unscanned');
    } finally {
      setIconMode(prevIconMode);
    }

    // TUI Action Menu keeps "Clear cache" available for capped (0 B) and unscanned (null) harnesses with existing cacheDirs
    for (const h of [
      { ...syncHarnesses[0], installed: true, cacheBytes: 0 },
      { ...syncHarnesses[1], installed: true },
    ]) {
      const st = createInitialTuiState({ tab: 0, harnesses: [h] });
      const menu = createActionMenuController({
        state: st,
        services: { loadConfig: () => ({ ...DEFAULT_CONFIG }) },
        core: {
          render: () => {},
          setNotice: () => {},
          copyTextToClipboard: () => {},
          getActiveSelectionIdx: () => 0,
          getActiveItem: () => h,
        },
        actions: { confirmPruneHarnessCache: () => {} },
      });
      menu.openActionMenu();
      assert.ok(st.actionMenu, 'Action menu must open for installed harness');
      const clearAction = st.actionMenu.actions.find((a) => /clear cache/i.test(a.label));
      assert.ok(clearAction, `Clear cache action must stay available for ${h.id} when cacheDirs exist`);
      assert.match(clearAction.label, /≥|unscanned/, `Clear cache label must indicate cap/unscanned for ${h.id}`);
    }

    // Doctor checkCacheAndLocks must NOT treat capped/unscanned totals below 250 MB as clean!
    const cleanHarness = {
      id: 'h3',
      name: 'Clean Harness',
      dataBytes: 1024,
      cacheBytes: 512,
      cacheDirs: [],
      diskFootprintCapped: false,
      diskFootprintUnscanned: false,
    };
    const res = checkCacheAndLocks([syncHarnesses[0], syncHarnesses[1], cleanHarness], {
      thresholdBytes: 250 * 1024 * 1024,
    });
    assert.equal(res.items.length, 2, 'Capped & unscanned harnesses must emit info notices; clean below-threshold must not');
    const item1 = res.items.find((it) => it.key === 'data-footprint:h1');
    const item2 = res.items.find((it) => it.key === 'data-footprint:h2');
    assert.ok(item1, 'Capped harness h1 must emit data-footprint info notice');
    assert.equal(item1.severity, 'info', 'Capped harness without proven cache bloat must emit info (never warn)');
    assert.equal(item1.footprintCapped, true);
    assert.match(item1.subtitle, /≥/, 'Capped data-footprint subtitle must include ≥');
    assert.equal(item1.pruneTarget?.canPrune, false, 'Capped footprint without proven cache bloat must not claim auto-prunable');
    assert.doesNotMatch(item1.detail, /can be safely pruned/i, 'Capped footprint notice must not claim safe pruning');

    assert.ok(item2, 'Unscanned harness h2 must emit data-footprint info notice');
    assert.equal(item2.severity, 'info', 'Unscanned harness without proven cache bloat must emit info (never warn)');
    assert.equal(item2.footprintUnscanned, true);
    assert.match(item2.subtitle, /unscanned/i, 'Unscanned data-footprint subtitle must indicate unscanned');
    assert.equal(item2.pruneTarget?.canPrune, false, 'Unscanned footprint must not claim auto-prunable');
    assert.doesNotMatch(item2.detail, /can be safely pruned/i, 'Unscanned footprint notice must not claim safe pruning');

    // Doctor inspector & CLI report show ≥ / unscanned markers
    const docInsp = stripAnsi(buildDoctorInspectorPanel(createInitialTuiState(), item1, 60, 22).join('\n'));
    assert.match(docInsp, /Footprint\s+≥/, 'Doctor inspector must mark capped data-footprint footprint with ≥');
    const mdReport = buildDoctorReport({
      appVersion: '2.9.1',
      harnesses: syncHarnesses,
      diagnostics: { items: res.items, summary: { total: 2, errors: 0, warnings: 2, info: 0 } },
    });
    assert.match(mdReport, /≥/, 'Markdown Doctor report must mark capped footprint with ≥');
    assert.match(mdReport, /unscanned/i, 'Markdown Doctor report must mark unscanned footprint');
  } finally {
    rmTemp(tmpRoot);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// #356: Bug-report description does not treat batched char + Enter as paste
// ═════════════════════════════════════════════════════════════════════════════

test('#356 interactive TUI: batched char+Enter commits bug-report description while multiline & bracketed pastes stay in edit mode', async () => {
  const tty = createMockTty();
  const ghSubmits = [];
  const openedUrls = [];
  let ctl;

  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      skipInitialRefresh: true,
      escapeCodeTimeout: 20,
      initialState: {
        welcomeModal: null,
        harnesses: [],
        config: { ...DEFAULT_CONFIG, bugReportEnabled: true, welcomeSeenVersion: '9.9.9' },
      },
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, bugReportEnabled: true, welcomeSeenVersion: '9.9.9' }),
        checkGhCliAvailability: async () => ({ available: true, authenticated: true, ghCmd: 'gh' }),
        submitBugReportViaGh: async (draft) => {
          ghSubmits.push(draft);
          return { ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/999' };
        },
        openBugReportInBrowser: async (draft) => {
          openedUrls.push(draft);
          return { ok: true };
        },
      },
    });

    // Open Bug Report modal via [!]
    await sendKey(tty.stdin, '!', 50);
    assert.ok(await waitFor(() => Boolean(ctl.state.bugReportModal)), 'Bug report modal must open');

    // Enter description edit mode via [e] and clear buffer with Ctrl+U
    await sendKey(tty.stdin, 'e', 30);
    assert.equal(ctl.state.bugReportModal.editingDescription, true);
    await sendKey(tty.stdin, '\x15', 25);

    // 1. Batched single char + Enter (`x\r`) in one stdin read must append 'x' AND commit!
    await sendKey(tty.stdin, 'x\r', 50);
    assert.equal(ctl.state.bugReportModal.editingDescription, false, 'Batched `x\\r` must commit edit instead of treating CR as pasted newline');
    assert.equal(ctl.state.bugReportModal.description, 'x', 'Committed description must contain `x` without trailing newline');

    // 2. Batched word + Enter (`fixed it\r`) in one stdin read must append text AND commit!
    await sendKey(tty.stdin, 'e', 30);
    await sendKey(tty.stdin, '\x15', 25);
    await sendKey(tty.stdin, 'fixed it\r', 50);
    assert.equal(ctl.state.bugReportModal.editingDescription, false, 'Batched `fixed it\\r` must commit edit');
    assert.equal(ctl.state.bugReportModal.description, 'fixed it');

    // 3. Multiline unbracketed pastes (`\n`, `\r\n`, mid-string `\r`) MUST still stay in edit mode and NEVER commit/submit!
    for (const [label, chunk, expectedBuf] of [
      ['LF multiline', 'line1\nline2', 'line1\nline2'],
      ['CRLF multiline', 'line1\r\nline2', 'line1\nline2'],
      ['trailing CRLF', 'line1\r\n', 'line1\n'],
      ['mid-string CR', 'line1\rline2', 'line1\nline2'],
      ['multiple CRs', 'line1\rline2\r', 'line1\nline2\n'],
    ]) {
      await sendKey(tty.stdin, 'e', 30);
      await sendKey(tty.stdin, '\x15', 25);
      await sendKey(tty.stdin, chunk, 40);
      assert.equal(ctl.state.bugReportModal.editingDescription, true, `${label} must stay in edit mode`);
      assert.equal(ctl.state.bugReportModal.editBuffer, expectedBuf, `${label} must preserve lines in editBuffer`);
      assert.equal(ghSubmits.length, 0, `${label} must never trigger gh submit`);
      assert.equal(openedUrls.length, 0, `${label} must never trigger browser open`);
      await sendKey(tty.stdin, '\x1b', 80); // exit edit mode cleanly
    }

    // 4. Bracketed paste containing trailing CR must STILL be treated as paste (not commit)
    await sendKey(tty.stdin, 'e', 30);
    await sendKey(tty.stdin, '\x15', 25);
    await sendKey(tty.stdin, '\x1b[200~pasted line\r\x1b[201~', 50);
    assert.equal(ctl.state.bugReportModal.editingDescription, true, 'Bracketed paste with CR must stay in edit mode');
    assert.equal(ctl.state.bugReportModal.editBuffer, 'pasted line\n');
  } finally {
    await ctl?.exit?.(0);
  }
});

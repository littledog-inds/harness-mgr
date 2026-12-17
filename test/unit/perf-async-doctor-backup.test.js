import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  IN_MEMORY_DOCTOR_KINDS,
  computeInMemoryDoctorDiagnostics,
  createDoctorWorkerRunner,
  mergeDoctorDiagnostics,
  runDoctorDiagnosticsAsync,
} from '../../src/doctor-worker.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import {
  attachDiskFootprints,
  attachDiskFootprintsAsync,
} from '../../src/sessions.js';
import {
  createBackupSnapshot,
  createBackupSnapshotAsync,
  createPreMutationBackupAsync,
  diffBackupSnapshot,
  diffBackupSnapshotAsync,
  getBackupSnapshotAsync,
  listBackupSnapshotsAsync,
  restoreBackupSnapshotAsync,
} from '../../src/backup.js';
import { runTui } from '../../src/tui.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { typecheckedFiles } from '../helpers/typecheck-coverage.js';

function makeTempDir(prefix = 'hm-267-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(dir) : fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function cleanupDir(dir) {
  try {
    rmTemp(dir);
  } catch {}
}

function writeEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function createMockTty({ cols = 120, rows = 34 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  let output = '';
  stdout.on('data', (chunk) => {
    output += chunk.toString('utf8');
  });
  return {
    stdin,
    stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    getOutput: () => output,
  };
}

async function waitFor(predicate, timeoutMs = 3000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(predicate());
}

// ── 1. Off-thread Doctor worker & generation cancellation ──

test('#267 doctor-worker: real worker thread produces identical FS-bound diagnostics without blocking main thread', async () => {
  const tmpDir = makeTempDir('hm-267-doc-worker-');
  try {
    const homeDir = path.join(tmpDir, 'home');
    const cwd = path.join(tmpDir, 'workspace');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    // Create an invalid Claude JSON config so FS-bound config-syntax validation emits an error
    const badCfg = writeEnsure(path.join(homeDir, '.claude', 'settings.json'), '{ "broken": ');

    const opts = {
      harnesses: [
        {
          id: 'claude',
          name: 'Claude Code',
          installed: true,
          health: 'ok',
          inPath: true,
          activePath: path.join(tmpDir, 'bin', 'claude'),
        },
      ],
      artifacts: [],
      ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] },
      homeDir,
      cwd,
      pathEnv: '',
      env: {},
    };

    const expected = runDoctorDiagnostics(opts);
    const ac = new AbortController();
    let timerTicks = 0;
    const tickHandle = setInterval(() => {
      timerTicks += 1;
    }, 5);
    let actual;
    try {
      actual = await runDoctorDiagnosticsAsync({
        ...opts,
        signal: ac.signal,
        fallbackFn: () => {
          throw new Error('Unexpected fallback in real worker test');
        },
      });
    } finally {
      clearInterval(tickHandle);
    }

    assert.ok(actual, 'worker must return diagnostics object');
    assert.ok(
      actual.items.some((it) => it.kind === 'config-syntax' && it.path === badCfg),
      'worker must detect FS-bound invalid JSON config'
    );
    assert.deepEqual(
      actual.items.map((it) => ({ key: it.key, kind: it.kind, severity: it.severity })),
      expected.items.map((it) => ({ key: it.key, kind: it.kind, severity: it.severity })),
      'worker diagnostics must match synchronous runDoctorDiagnostics'
    );
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0, 'must not leak abort listeners');
    assert.ok(timerTicks >= 1, `expected at least 1 event-loop heartbeat while worker ran (got ${timerTicks})`);
  } finally {
    cleanupDir(tmpDir);
  }
});

test('#267 doctor-worker: fallback works when worker unavailable or non-cloneable options passed, and honors AbortSignal', async () => {
  const tmpDir = makeTempDir('hm-267-doc-fallback-');
  try {
    const homeDir = path.join(tmpDir, 'home');
    writeEnsure(path.join(homeDir, '.claude', 'settings.json'), '{ invalid');

    // 1. Worker constructor failure falls back to setImmediate cleanly
    let factoryCalled = 0;
    const resFallback = await runDoctorDiagnosticsAsync({
      homeDir,
      cwd: null,
      pathEnv: '',
      env: {},
      workerFactory: () => {
        factoryCalled += 1;
        throw new Error('Workers disabled in sandbox');
      },
    });
    assert.equal(factoryCalled, 1);
    assert.ok(resFallback?.items?.some((it) => it.kind === 'config-syntax'));

    // 2. Non-cloneable lstatSync option falls back without invoking Worker
    let lstatInvoked = false;
    let workerCalledForNonCloneable = false;
    const resNonCloneable = await runDoctorDiagnosticsAsync({
      homeDir,
      cwd: null,
      pathEnv: '',
      env: {},
      lstatSync: (p) => {
        lstatInvoked = true;
        return fs.lstatSync(p);
      },
      workerFactory: () => {
        workerCalledForNonCloneable = true;
        throw new Error('Should not spawn worker for non-cloneable opts');
      },
    });
    assert.equal(workerCalledForNonCloneable, false);
    assert.ok(resNonCloneable);
    assert.equal(typeof lstatInvoked, 'boolean');

    // 3. Pre-aborted signal returns null immediately without spawning worker
    const preAborted = new AbortController();
    preAborted.abort();
    let spawnedWhenAborted = false;
    const abortedRes = await runDoctorDiagnosticsAsync({
      homeDir,
      cwd: null,
      signal: preAborted.signal,
      workerFactory: () => {
        spawnedWhenAborted = true;
        throw new Error('Should not spawn worker when pre-aborted');
      },
    });
    assert.equal(abortedRes, null);
    assert.equal(spawnedWhenAborted, false);

    // 4. Stalled async fallbackFn still honors AbortSignal immediately
    const stallAc = new AbortController();
    setTimeout(() => stallAc.abort(), 25);
    const stalledRes = await runDoctorDiagnosticsAsync({
      homeDir,
      cwd: null,
      signal: stallAc.signal,
      workerFactory: () => {
        throw new Error('force fallback');
      },
      fallbackFn: () => new Promise(() => {}),
    });
    assert.equal(stalledRes, null, 'aborting a stalled async fallbackFn must settle to null');
    assert.equal(getEventListeners(stallAc.signal, 'abort').length, 0);
  } finally {
    cleanupDir(tmpDir);
  }
});

test('#267 doctor-worker: createDoctorWorkerRunner cancels stale generation and terminates workers on dispose', async () => {
  const workers = [];
  const runner = createDoctorWorkerRunner({
    workerFactory: () => {
      const fake = new EventEmitter();
      fake.terminated = false;
      fake.terminate = async () => {
        fake.terminated = true;
        fake.emit('exit', 1);
      };
      workers.push(fake);
      return fake;
    },
  });

  const p1 = runner.run({ harnesses: [] });
  await waitFor(() => workers.length === 1);
  assert.equal(workers[0].terminated, false);

  // Start generation 2 -> must immediately terminate generation 1 worker and mark p1 stale
  const p2 = runner.run({ harnesses: [] });
  await waitFor(() => workers.length === 2);
  assert.equal(workers[0].terminated, true, 'superseding generation must terminate stale worker 1');
  const r1 = await p1;
  assert.equal(r1.stale, true);
  assert.equal(r1.diagnostics, null);

  // Resolve generation 2 cleanly
  workers[1].emit('message', { ok: true, result: { items: [{ key: 'fs:1', kind: 'config-syntax', severity: 'error', title: 'Bad JSON' }], summary: { total: 1, errors: 1, warnings: 0, info: 0 } } });
  const r2 = await p2;
  assert.equal(r2.stale, false);
  assert.equal(r2.diagnostics.items[0].key, 'fs:1');
  assert.equal(workers[1].terminated, true, 'completed worker must be terminated cleanly');

  // Start generation 3 and call dispose() -> must terminate active worker cleanly
  const p3 = runner.run({ harnesses: [] });
  await waitFor(() => workers.length === 3);
  await runner.dispose();
  assert.equal(workers[2].terminated, true, 'dispose must terminate in-flight worker');
  const r3 = await p3;
  assert.equal(r3.stale, true);
  assert.equal(runner.isRunning(), false);
});

test('#267 doctor-worker: computeInMemoryDoctorDiagnostics + mergeDoctorDiagnostics updates live inventory without duplicating FS findings', () => {
  const inMem = computeInMemoryDoctorDiagnostics({
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true, health: 'needs-repair', activePath: '/bin/claude' },
    ],
    artifacts: [{ name: 'stale-tmp', path: '/tmp/stale', sizeBytes: 1024, type: 'broken-dir' }],
    ecosystem: {
      mcpServers: [{ name: 'broken-mcp', broken: true, command: 'nope', harnessId: 'claude' }],
      skills: [
        {
          name: 'demo-skill',
          duplicateStatus: 'override',
          paths: ['/a/SKILL.md', '/b/SKILL.md'],
          scopes: ['global', 'workspace'],
          physicalCopyCount: 2,
        },
      ],
    },
  });

  assert.ok(inMem.items.some((it) => it.kind === 'repair'));
  assert.ok(inMem.items.some((it) => it.kind === 'artifact'));
  assert.ok(inMem.items.some((it) => it.kind === 'mcp-broken'));
  assert.ok(inMem.items.some((it) => it.kind === 'skill-override'));

  const fsDiag = {
    items: [
      // Stale in-memory kind from previous FS snapshot should be replaced by live inMem
      { key: 'repair:old', kind: 'repair', severity: 'error', title: 'Old repair' },
      // FS-bound finding and Windows mangled MCP finding (`mcp-win-mangled:*`) should be preserved
      { key: 'config-syntax:claude:settings.json', kind: 'config-syntax', severity: 'error', title: 'Invalid JSON' },
      { key: 'mcp-win-mangled:claude:demo', kind: 'mcp-broken', severity: 'error', title: 'Mangled cmd /c MCP' },
    ],
    summary: { configsChecked: 3, configsInvalid: 1, toolchainsReady: 4, toolchainsTotal: 8 },
    configSyntax: [{ filePath: 'settings.json', valid: false }],
    toolchains: [{ name: 'node', available: true }],
  };

  const merged = mergeDoctorDiagnostics(inMem, fsDiag);
  assert.equal(merged.items.some((it) => it.key === 'repair:old'), false, 'stale in-memory items from FS cache must be replaced');
  assert.equal(merged.items.some((it) => it.key === 'repair:claude'), true, 'live in-memory items must be included');
  assert.equal(merged.items.some((it) => it.key === 'config-syntax:claude:settings.json'), true, 'FS-bound findings must be preserved');
  assert.equal(merged.items.some((it) => it.key === 'mcp-win-mangled:claude:demo'), true, 'mcp-win-mangled:* findings must be preserved in TUI merge');
  assert.equal(merged.summary.configsChecked, 3);
  assert.equal(merged.summary.toolchainsReady, 4);
  assert.ok(IN_MEMORY_DOCTOR_KINDS.has('repair'));
});

test('#267 TUI integration: FS-bound Doctor runs at most ONCE per refresh with generation cancellation & clean teardown', async () => {
  const tty = createMockTty();
  const doctorCalls = [];
  const pendingResolvers = [];
  let ctl;
  try {
    const harnesses = [
      {
        id: 'claude',
        name: 'Claude Code',
        installed: true,
        health: 'needs-repair',
        inPath: true,
        activePath: '/usr/local/bin/claude',
      },
    ];

    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', detectDesktopApps: true }),
        saveConfig: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        saveConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        replaceConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        loadWslCache: () => ({}),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
        attachDiskFootprints: async () => {},
        scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanWslDistro: async () => ({ scanned: false, harnesses: [] }),
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({ available: true, processes: [], byHarness: new Map(), byDesktop: new Map(), wslVm: null }),
        scanInstalledUtilitiesAsync: async () => [],
        scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] }),
        runDoctorDiagnostics: (opts) => {
          doctorCalls.push({ signal: opts?.signal, harnesses: opts?.harnesses });
          return new Promise((resolve) => {
            pendingResolvers.push(resolve);
          });
        },
        checkLatestVersions: async () => {},
        checkUtilityLatestVersions: async () => {},
        checkSelfUpdate: async () => ({ currentVersion: '2.8.1', latestVersion: '2.8.1', updateAvailable: false }),
        refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
      },
    });

    // Pure in-memory finding must be present immediately BEFORE off-thread Doctor resolves!
    assert.ok(
      ctl.state.doctorDiagnostics?.items?.some((it) => it.key === 'repair:claude'),
      'in-memory repair finding must be computed instantaneously'
    );

    const startedFirst = await waitFor(() => doctorCalls.length >= 1, 1500);
    assert.equal(startedFirst, true, 'background hydration must launch off-thread Doctor task');
    // Give any duplicate calls a chance to fire — must remain strictly 1!
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(doctorCalls.length, 1, 'FS-bound Doctor must run at most ONCE per refresh generation');
    assert.equal(doctorCalls[0].signal?.aborted, false);

    // Superseding refreshAll must cancel generation 1's Doctor signal and discard its late result
    const secondRefresh = ctl.refreshAll(false, { deferBackgroundScans: true });
    assert.equal(doctorCalls[0].signal?.aborted, true, 'superseding refresh must abort stale Doctor signal');
    pendingResolvers[0]({
      items: [{ key: 'stale-gen-1', kind: 'config-syntax', severity: 'error', title: 'Stale Gen 1' }],
      summary: { total: 1, errors: 1, warnings: 0, info: 0 },
    });
    await secondRefresh;

    const startedSecond = await waitFor(() => doctorCalls.length >= 2, 1500);
    assert.equal(startedSecond, true, 'second refresh must trigger generation 2 Doctor');
    assert.equal(doctorCalls.length, 2, 'second refresh must invoke Doctor once (total 2)');

    // Resolving generation 2 commits its diagnostics
    pendingResolvers[1]({
      items: [{ key: 'fresh-gen-2', kind: 'config-syntax', severity: 'warn', title: 'Fresh Gen 2' }],
      summary: { total: 1, errors: 0, warnings: 1, info: 0 },
    });
    await ctl.waitForBackgroundHydration();
    assert.ok(
      ctl.state.doctorDiagnostics?.items?.some((it) => it.key === 'fresh-gen-2'),
      'current generation Doctor result must commit'
    );
    assert.equal(
      ctl.state.doctorDiagnostics?.items?.some((it) => it.key === 'stale-gen-1'),
      false,
      'stale generation Doctor result must never commit'
    );

    // Trigger generation 3 then exitAltScreen -> signal aborted immediately
    const thirdRefresh = ctl.refreshAll(false, { deferBackgroundScans: true });
    await thirdRefresh;
    await waitFor(() => doctorCalls.length >= 3, 1500);
    ctl.exitAltScreen();
    assert.equal(doctorCalls[2].signal?.aborted, true, 'exitAltScreen must abort active Doctor task');
    pendingResolvers[2]({ items: [{ key: 'after-exit', kind: 'config-syntax', severity: 'error', title: 'Late' }], summary: { total: 1, errors: 1, warnings: 0, info: 0 } });
    await ctl.waitForBackgroundHydration();
    assert.equal(
      ctl.state.doctorDiagnostics?.items?.some((it) => it.key === 'after-exit'),
      false,
      'late Doctor result after exitAltScreen must be discarded'
    );
  } finally {
    ctl?.exitAltScreen?.();
  }
});

// ── 2. Non-blocking, entry-capped, single-pass attachDiskFootprintsAsync ──

test('#267 sessions: attachDiskFootprintsAsync is single-pass (no double-walk/double-count of nested cacheDirs)', async () => {
  const tmpDir = makeTempDir('hm-267-footprint-single-');
  try {
    const dataRoot = path.join(tmpDir, '.claude');
    const cacheNested = path.join(dataRoot, 'debug');
    const cacheSubNested = path.join(cacheNested, 'sub');
    const standaloneCache = path.join(tmpDir, 'external-cache');
    const excludedDir = path.join(dataRoot, 'excluded-tree');

    writeEnsure(path.join(dataRoot, 'settings.json'), 'a'.repeat(500));
    writeEnsure(path.join(cacheNested, 'c1.log'), 'b'.repeat(200));
    writeEnsure(path.join(cacheSubNested, 'c2.log'), 'c'.repeat(150));
    writeEnsure(path.join(standaloneCache, 'ext.bin'), 'd'.repeat(300));
    writeEnsure(path.join(excludedDir, 'ignored.bin'), 'z'.repeat(9000));

    const readdirCounts = new Map();
    const lstatCounts = new Map();
    const spyFsp = {
      lstat: async (p) => {
        const key = path.resolve(p).toLowerCase();
        lstatCounts.set(key, (lstatCounts.get(key) || 0) + 1);
        return fs.promises.lstat(p);
      },
      readdir: async (p, o) => {
        const key = path.resolve(p).toLowerCase();
        readdirCounts.set(key, (readdirCounts.get(key) || 0) + 1);
        return fs.promises.readdir(p, o);
      },
    };

    const harnesses = [{ id: 'demo' }];
    await attachDiskFootprintsAsync(harnesses, {
      fsPromises: spyFsp,
      dataDirMap: {
        demo: {
          // Include overlapping dataDirs and nested + overlapping + standalone cacheDirs
          dataDirs: [dataRoot, cacheNested],
          excludeDataSubdirs: [excludedDir],
          cacheDirs: [cacheNested, cacheSubNested, standaloneCache],
        },
      },
    });

    // Data bytes = settings.json (500) + c1.log (200) + c2.log (150) = 850 (excludedDir ignored, standaloneCache not in dataDirs)
    assert.equal(harnesses[0].dataBytes, 850, 'dataBytes must count each dataDir file once and exclude excludedDir');
    // Cache bytes = c1.log (200) + c2.log (150) + ext.bin (300) = 650 (no double counting of cacheSubNested!)
    assert.equal(harnesses[0].cacheBytes, 650, 'cacheBytes must count nested + standalone cache files once without double-counting');
    assert.equal(harnesses[0].diskFootprintCapped, false);

    // Every directory must have been readdir'd AT MOST ONCE (strict single pass!)
    for (const [dirKey, count] of readdirCounts.entries()) {
      assert.equal(count, 1, `directory ${dirKey} was readdir'd ${count} times (must be single-pass = 1)`);
    }
    assert.equal(readdirCounts.has(path.resolve(excludedDir).toLowerCase()), false, 'excludedDir must never be walked');

    // Independent data vs cache depth budgets: with maxDepth=1, settings.json (depth 1) is in dataBytes,
    // while cacheNested/c1.log (depth 2 from dataRoot, depth 1 from cacheNested) is in cacheBytes ONLY.
    const hDepth = [{ id: 'demo' }];
    await attachDiskFootprintsAsync(hDepth, {
      maxDepth: 1,
      dataDirMap: {
        demo: {
          dataDirs: [dataRoot],
          excludeDataSubdirs: [excludedDir],
          cacheDirs: [cacheNested],
        },
      },
    });
    assert.equal(hDepth[0].dataBytes, 500, 'maxDepth=1 must not charge depth-2 cache file into dataBytes');
    assert.equal(hDepth[0].cacheBytes, 200, 'maxDepth=1 must still count depth-1 file inside cacheNested into cacheBytes');
  } finally {
    cleanupDir(tmpDir);
  }
});

test('#267 sessions: attachDiskFootprintsAsync enforces per-harness & total entry caps, stays non-blocking, and honors AbortSignal', async () => {
  const tmpDir = makeTempDir('hm-267-footprint-cap-');
  try {
    const dirA = path.join(tmpDir, 'harness-a');
    const dirB = path.join(tmpDir, 'harness-b');
    for (let i = 0; i < 120; i++) {
      writeEnsure(path.join(dirA, `file-${String(i).padStart(3, '0')}.txt`), 'x'.repeat(10));
      writeEnsure(path.join(dirB, `file-${String(i).padStart(3, '0')}.txt`), 'y'.repeat(10));
    }

    // 1. Per-harness entry cap, total entry cap, and unscanned 3rd harness preserves known cacheDirs
    const dirC = path.join(tmpDir, 'harness-c');
    const dirCCache = path.join(dirC, 'cache');
    writeEnsure(path.join(dirCCache, 'blob.bin'), 'z'.repeat(100));
    const hCap = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    await attachDiskFootprintsAsync(hCap, {
      maxEntriesPerHarness: 25,
      maxTotalEntries: 40,
      dataDirMap: {
        a: { dataDirs: [dirA], cacheDirs: [] },
        b: { dataDirs: [dirB], cacheDirs: [] },
        c: { dataDirs: [dirC], cacheDirs: [dirCCache] },
      },
    });
    assert.equal(hCap[0].diskFootprintCapped, true, 'harness a must report capped when exceeding maxEntriesPerHarness');
    assert.equal(hCap[0].diskFootprintEntries, 25);
    assert.equal(hCap[1].diskFootprintCapped, true, 'harness b must report capped when hitting maxTotalEntries');
    assert.equal(hCap[1].diskFootprintEntries, 15, 'total entries across a + b must not exceed maxTotalEntries (40)');
    assert.equal(hCap[2].diskFootprintCapped, true, 'harness c must report capped when budget is exhausted');
    assert.equal(hCap[2].diskFootprintUnscanned, true, 'unscanned harness c must distinguish unknown size from measured zero');
    assert.equal(hCap[2].dataBytes, null);
    assert.equal(hCap[2].cacheBytes, null);
    assert.deepEqual(hCap[2].cacheDirs, [dirCCache], 'unscanned harness must still preserve existing cache roots');

    // 2. Sync attachDiskFootprints also enforces caps cleanly
    const hSync = [{ id: 'a' }];
    attachDiskFootprints(hSync, {
      maxEntriesPerHarness: 10,
      dataDirMap: { a: { dataDirs: [dirA], cacheDirs: [] } },
    });
    assert.equal(hSync[0].diskFootprintCapped, true);
    assert.equal(hSync[0].diskFootprintEntries, 10);

    // 3. AbortSignal stops walk early with zero leaked abort listeners
    const ac = new AbortController();
    let seenEntries = 0;
    const abortFsp = {
      lstat: async (p) => {
        seenEntries += 1;
        if (seenEntries === 5) ac.abort();
        return fs.promises.lstat(p);
      },
      readdir: (p, o) => fs.promises.readdir(p, o),
    };
    const hAbort = [{ id: 'a' }];
    await attachDiskFootprintsAsync(hAbort, {
      signal: ac.signal,
      fsPromises: abortFsp,
      dataDirMap: { a: { dataDirs: [dirA], cacheDirs: [] } },
    });
    assert.ok(seenEntries < 30, `AbortSignal must halt walk early (visited ${seenEntries})`);
    assert.equal(getEventListeners(ac.signal, 'abort').length, 0, 'must not leak abort listeners');
  } finally {
    cleanupDir(tmpDir);
  }
});

// ── 3. Non-blocking Backup async APIs & .store.lock write-failure cleanup ──

test('#267 backup: diffBackupSnapshotAsync & async APIs never call Atomics.wait and keep event loop responsive under lock contention', async (t) => {
  const tmpDir = makeTempDir('hm-267-backup-async-');
  try {
    const homeDir = path.join(tmpDir, 'home');
    const configDir = path.join(tmpDir, 'config');
    const backupDir = path.join(configDir, 'backups');
    const targetFile = writeEnsure(path.join(homeDir, '.claude', 'settings.json'), '{"theme":"dark","fontSize":14}\n');
    const opts = { homeDir, configDir, backupDir };

    // Spy on Atomics.wait — MUST NEVER be called by any async backup API!
    let atomicsWaitCalls = 0;
    t.mock.method(Atomics, 'wait', () => {
      atomicsWaitCalls += 1;
      return 'ok';
    });

    const created = await createBackupSnapshotAsync({ ...opts, targets: [targetFile], trigger: 'manual', note: 'async-test' });
    assert.equal(created.ok, true, created.error);
    const snapId = created.snapshot.id;

    // Modify live file so diff shows a real change
    fs.writeFileSync(targetFile, '{"theme":"light","fontSize":14}\n', 'utf8');

    const listed = await listBackupSnapshotsAsync(opts);
    assert.equal(listed.ok, true);
    assert.equal(listed.snapshots.length, 1);

    // Hold .store.lock with live PID briefly (160ms) while diffBackupSnapshotAsync waits asynchronously
    const lockPath = path.join(backupDir, '.store.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'holder-test', createdAt: Date.now() }) + '\n');
    let ticksDuringLockWait = 0;
    const tickTimer = setInterval(() => {
      ticksDuringLockWait += 1;
    }, 10);
    const releaseTimer = setTimeout(() => {
      try {
        fs.unlinkSync(lockPath);
      } catch {}
    }, 160);

    let asyncDiff;
    try {
      asyncDiff = await diffBackupSnapshotAsync(snapId, targetFile, { ...opts, lockTimeoutMs: 2000 });
    } finally {
      clearTimeout(releaseTimer);
      clearInterval(tickTimer);
    }

    assert.equal(atomicsWaitCalls, 0, 'Async backup APIs must NEVER call Atomics.wait on the main thread');
    assert.ok(ticksDuringLockWait >= 2, `Event loop must stay responsive while awaiting backup lock (got ${ticksDuringLockWait} timer ticks)`);
    assert.equal(asyncDiff.ok, true, asyncDiff.error);
    assert.equal(asyncDiff.files.length, 1);
    assert.equal(asyncDiff.files[0].status, 'modified');

    // Parity check vs synchronous diffBackupSnapshot
    const syncDiff = diffBackupSnapshot(snapId, targetFile, opts);
    assert.equal(syncDiff.ok, true);
    assert.deepEqual(asyncDiff.files[0].unifiedLines, syncDiff.files[0].unifiedLines);

    // Async restore also succeeds without Atomics.wait
    const restored = await restoreBackupSnapshotAsync(snapId, { ...opts, targetPath: targetFile });
    assert.equal(restored.ok, true, restored.error);
    assert.equal(fs.readFileSync(targetFile, 'utf8'), '{"theme":"dark","fontSize":14}\n');
    assert.equal(atomicsWaitCalls, 0, 'restoreBackupSnapshotAsync must never call Atomics.wait');

    // Async pre-mutation backup also works without Atomics.wait
    const preAsync = await createPreMutationBackupAsync('remove-dup-skill', [targetFile], opts);
    assert.equal(preAsync.ok, true, preAsync.error);
    assert.equal(atomicsWaitCalls, 0, 'createPreMutationBackupAsync must never call Atomics.wait');

    // AbortSignal cancellation while lock is held
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'holder-abort', createdAt: Date.now() }) + '\n');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const abortedDiff = await diffBackupSnapshotAsync(snapId, targetFile, { ...opts, lockTimeoutMs: 5000, signal: ac.signal });
    assert.equal(abortedDiff.ok, false);
    assert.equal(abortedDiff.code, 'EABORTED');
    fs.unlinkSync(lockPath);
  } finally {
    cleanupDir(tmpDir);
  }
});

test('#267 backup: cleans up .store.lock if writeSync fails immediately after O_CREAT|O_EXCL succeeds (sync & async)', async (t) => {
  const tmpDir = makeTempDir('hm-267-lock-cleanup-');
  try {
    const homeDir = path.join(tmpDir, 'home');
    const configDir = path.join(tmpDir, 'config');
    const backupDir = path.join(configDir, 'backups');
    const targetFile = writeEnsure(path.join(homeDir, '.claude', 'settings.json'), '{"ok":true}\n');
    const opts = { homeDir, configDir, backupDir, targets: [targetFile] };
    const lockPath = path.join(backupDir, '.store.lock');

    // Pre-create backup store dirs so lock acquisition runs immediately
    const seed = createBackupSnapshot(opts);
    assert.equal(seed.ok, true);
    assert.equal(fs.existsSync(lockPath), false);

    // Mock fs.writeSync to fail once with ENOSPC during lock payload write
    const origWriteSync = fs.writeSync.bind(fs);
    let failNext = true;
    t.mock.method(fs, 'writeSync', (...args) => {
      if (failNext) {
        failNext = false;
        const err = new Error('No space left on device');
        err.code = 'ENOSPC';
        throw err;
      }
      return origWriteSync(...args);
    });

    // 1. Sync lock acquisition write failure -> must unlink .store.lock!
    const syncFail = createBackupSnapshot(opts);
    assert.equal(syncFail.ok, false);
    assert.equal(syncFail.code, 'ENOSPC');
    assert.equal(fs.existsSync(lockPath), false, 'sync withBackupStoreLock must unlink .store.lock after writeSync failure');

    // 2. Async lock acquisition write failure -> must unlink .store.lock!
    failNext = true;
    const asyncFail = await diffBackupSnapshotAsync(seed.snapshot.id, targetFile, opts);
    assert.equal(asyncFail.ok, false);
    assert.equal(asyncFail.code, 'ENOSPC');
    assert.equal(fs.existsSync(lockPath), false, 'async withBackupStoreLockAsync must unlink .store.lock after writeSync failure');

    // 3. Subsequent operation succeeds immediately without waiting for stale lock timeout!
    const afterRecover = await diffBackupSnapshotAsync(seed.snapshot.id, targetFile, { ...opts, lockTimeoutMs: 0 });
    assert.equal(afterRecover.ok, true, 'store must remain unlocked after lock write failure recovery');
  } finally {
    cleanupDir(tmpDir);
  }
});

test('#267 TUI backup modal: async list, get, diff, and restore work end-to-end without freezing UI', async () => {
  const tmpDir = makeTempDir('hm-267-tui-backup-');
  const tty = createMockTty();
  let ctl;
  try {
    const homeDir = path.join(tmpDir, 'home');
    const configDir = path.join(tmpDir, 'config');
    const backupDir = path.join(configDir, 'backups');
    const targetFile = writeEnsure(path.join(homeDir, '.claude', 'settings.json'), '{"v":1}\n');
    const bOpts = { homeDir, configDir, backupDir };

    const seed = await createBackupSnapshotAsync({ ...bOpts, targets: [targetFile], trigger: 'manual', note: 'seed' });
    assert.equal(seed.ok, true);
    fs.writeFileSync(targetFile, '{"v":2}\n', 'utf8');

    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      skipInitialRefresh: true,
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', detectDesktopApps: false }),
        saveConfig: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        saveConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        replaceConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        loadWslCache: () => ({}),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
        attachDiskFootprints: async () => {},
        scanHostHarnessesFast: async () => ({ harnesses: [], artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({ available: true, processes: [], byHarness: new Map(), byDesktop: new Map(), wslVm: null }),
        scanInstalledUtilitiesAsync: async () => [],
        scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] }),
        runDoctorDiagnostics: async () => ({ items: [], summary: { total: 0, errors: 0, warnings: 0, info: 0 } }),
        checkLatestVersions: async () => {},
        checkUtilityLatestVersions: async () => {},
        checkSelfUpdate: async () => ({ updateAvailable: false }),
        refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
        listBackupSnapshots: () => listBackupSnapshotsAsync(bOpts),
        getBackupSnapshot: (id) => getBackupSnapshotAsync(id, bOpts),
        createBackupSnapshot: (o) => createBackupSnapshotAsync({ ...bOpts, ...o, targets: [targetFile] }),
        diffBackupSnapshot: (id, p) => diffBackupSnapshotAsync(id, p, bOpts),
        restoreBackupSnapshot: (id, o) => restoreBackupSnapshotAsync(id, { ...bOpts, ...o }),
      },
    });

    // Open Backups modal via Command Palette (`:` -> `backups` -> Enter)
    tty.stdin.write(':');
    assert.equal(await waitFor(() => Boolean(ctl.state.paletteModal)), true, 'Command palette must open');
    tty.stdin.write('backups');
    await new Promise((r) => setTimeout(r, 25));
    tty.stdin.write('\r');
    const loadedSnaps = await waitFor(() => ctl.state.backupModal && !ctl.state.backupModal.loading && ctl.state.backupModal.snapshots.length === 1);
    assert.equal(loadedSnaps, true, 'Backups modal must load snapshots asynchronously');

    // Open snapshot files view with Enter
    tty.stdin.write('\r');
    const loadedFiles = await waitFor(() => ctl.state.backupModal?.view === 'files' && ctl.state.backupModal.activeSnapshot?.id === seed.snapshot.id);
    assert.equal(loadedFiles, true, 'Backups modal must load snapshot files asynchronously');

    // Open file diff view with 'v'
    tty.stdin.write('v');
    const loadedDiff = await waitFor(() => ctl.state.backupModal?.view === 'diff' && ctl.state.backupModal.diffLines.length > 0);
    assert.equal(loadedDiff, true, 'Backups modal must load file diff asynchronously via diffBackupSnapshotAsync');
    assert.ok(ctl.state.backupModal.diffLines.some((l) => l.includes('{"v":1}') || l.includes('{"v":2}')));

    // Press 'r' -> confirm restore -> restores file asynchronously and refreshes live diff to identical
    tty.stdin.write('r');
    assert.equal(await waitFor(() => Boolean(ctl.state.confirm)), true, 'Restore confirmation modal must open');
    // Confirm modal destructive default is Cancel (1); move left to Confirm (0) and press Enter
    tty.stdin.write('\x1b[D');
    assert.equal(await waitFor(() => ctl.state.confirm?.selected === 0), true, 'Left arrow must move confirm selection to Confirm');
    tty.stdin.write('\r');
    const restoredDone = await waitFor(() => fs.readFileSync(targetFile, 'utf8') === '{"v":1}\n' && !ctl.state.confirm);
    assert.equal(restoredDone, true, 'Async restore must restore file content cleanly');
    const refreshedDiff = await waitFor(() => ctl.state.backupModal?.diffLines?.some((l) => /no differences|identical/i.test(l)));
    assert.equal(refreshedDiff, true, 'Diff view must refresh asynchronously after restore');
  } finally {
    ctl?.exitAltScreen?.();
    cleanupDir(tmpDir);
  }
});

test('#267 TUI exit: drains and cooperatively aborts an active restore before exiting', async () => {
  const tty = createMockTty();
  let stderrText = '';
  const stderr = {
    write: (chunk) => {
      stderrText += String(chunk);
    },
  };
  let exitedCode = null;
  let restoreSignal = null;
  let resolveRestore = null;
  let ctl;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      stderr,
      signalTarget: tty.signalTarget,
      exitFn: (code) => {
        exitedCode = code;
      },
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      skipInitialRefresh: true,
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', detectDesktopApps: false }),
        saveConfig: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        saveConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        replaceConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        loadWslCache: () => ({}),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
        attachDiskFootprints: async () => {},
        scanHostHarnessesFast: async () => ({ harnesses: [], artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({ available: true, processes: [], byHarness: new Map(), byDesktop: new Map(), wslVm: null }),
        scanInstalledUtilitiesAsync: async () => [],
        scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] }),
        runDoctorDiagnostics: async () => ({ items: [], summary: { total: 0, errors: 0, warnings: 0, info: 0 } }),
        checkLatestVersions: async () => {},
        checkUtilityLatestVersions: async () => {},
        checkSelfUpdate: async () => ({ updateAvailable: false }),
        refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
        listBackupSnapshots: async () => ({
          ok: true,
          snapshots: [{ id: '20261208T120000Z-abcdef12', createdAt: '2026-12-08T12:00:00.000Z', trigger: 'manual', entryCount: 1, totalSizeBytes: 10 }],
          totalBlobBytes: 10,
          scanErrors: [],
        }),
        getBackupSnapshot: async () => ({
          ok: true,
          snapshot: {
            id: '20261208T120000Z-abcdef12',
            createdAt: '2026-12-08T12:00:00.000Z',
            trigger: 'manual',
            entries: [{ path: '/tmp/demo.json', kind: 'file', sizeBytes: 10 }],
          },
        }),
        restoreBackupSnapshot: (_id, opts) => {
          restoreSignal = opts?.signal || null;
          return new Promise((resolve) => {
            resolveRestore = resolve;
          });
        },
      },
    });

    // Open backups -> files -> confirm restore
    tty.stdin.write(':');
    assert.equal(await waitFor(() => Boolean(ctl.state.paletteModal)), true);
    tty.stdin.write('backups');
    await new Promise((r) => setTimeout(r, 20));
    tty.stdin.write('\r');
    assert.equal(await waitFor(() => ctl.state.backupModal?.snapshots?.length === 1), true);
    tty.stdin.write('\r');
    assert.equal(await waitFor(() => ctl.state.backupModal?.view === 'files'), true);
    tty.stdin.write('r');
    assert.equal(await waitFor(() => Boolean(ctl.state.confirm)), true);
    tty.stdin.write('\x1b[D');
    await new Promise((r) => setTimeout(r, 20));
    tty.stdin.write('\r');
    assert.equal(await waitFor(() => typeof resolveRestore === 'function'), true, 'restore must be in flight');

    // Trigger exit while restore is active: must abort restore and defer exitFn until restore settles
    ctl.exit(0);
    assert.equal(restoreSignal?.aborted, true, 'triggerExit must cooperatively abort active restore');
    assert.equal(exitedCode, null, 'exitFn must wait until active restore drains');

    resolveRestore({
      ok: false,
      code: 'EABORTED',
      restored: [{ path: '/tmp/demo.json' }],
      preRestoreSnapshotId: '20261208T120001Z-99999999',
    });
    assert.equal(await waitFor(() => exitedCode === 0), true, 'exitFn must fire once restore settles');
    assert.ok(stderrText.includes('20261208T120001Z-99999999'), 'stderr must surface pre-restore backup ID on interrupted restore');
  } finally {
    ctl?.exitAltScreen?.();
  }
});

// ── 4. jsconfig.typecheck.json includes src/doctor-worker.js ──

test('#267 config: jsconfig.typecheck.json includes src/doctor-worker.js', () => {
  const parsed = JSON.parse(fs.readFileSync(new URL('../../jsconfig.typecheck.json', import.meta.url), 'utf8'));
  assert.ok(Array.isArray(parsed.include), 'jsconfig.typecheck.json must have include array');
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  assert.ok(typecheckedFiles(repoRoot, parsed).has('src/doctor-worker.js'), 'jsconfig.typecheck.json must include src/doctor-worker.js');
});

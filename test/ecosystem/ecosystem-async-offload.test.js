import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';

import { IS_WIN } from '../../src/platform.js';
import { scanEcosystem, scanEcosystemAsync } from '../../src/ecosystem.js';
import { runTui } from '../../src/tui.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { stripAnsi } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

function makeTempDir(prefix = 'hm-w8-eco-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    rmTemp(dir);
  } catch {}
}

function createFakeBinary(dir, name, content = '#!/bin/sh\necho 1.0.0\n') {
  fs.mkdirSync(dir, { recursive: true });
  const fileName = IS_WIN && !/\.(?:exe|cmd|bat)$/i.test(name) ? `${name}.cmd` : name;
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, content, 'utf8');
  if (!IS_WIN) {
    fs.chmodSync(filePath, 0o755);
  }
  return filePath;
}

function createEcosystemFixture(tmpDir, { extraSkills = 0 } = {}) {
  const homeDir = path.join(tmpDir, 'home');
  const appDataDir = path.join(homeDir, 'AppData', 'Roaming');
  const localAppDataDir = path.join(homeDir, 'AppData', 'Local');
  const cwd = path.join(tmpDir, 'workspace');
  const binDir = path.join(tmpDir, 'bin');
  const cacheDir = path.join(tmpDir, 'cache');

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(localAppDataDir, { recursive: true });
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  createFakeBinary(binDir, 'fake-mcp-bin', 'echo mcp\n');
  createFakeBinary(binDir, 'typescript-language-server', 'echo 4.3.3\n');

  // 1. Claude config + MCPs + hooks
  fs.writeFileSync(
    path.join(homeDir, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        context7: { command: 'fake-mcp-bin', args: ['--serve'] },
        docs: { url: 'https://docs.example.test/mcp', type: 'http' },
      },
    }),
    'utf8'
  );
  fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: 'echo hook-ok' }],
          },
        ],
      },
    }),
    'utf8'
  );

  // 2. Codex TOML MCP
  fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.codex', 'config.toml'),
    ['[mcp_servers.context7]', 'command = "fake-mcp-bin"', ''].join('\n'),
    'utf8'
  );

  // 3. Skills (global + workspace override + optional bulk skills)
  const globalSkillDir = path.join(homeDir, '.agents', 'skills', 'code-review');
  fs.mkdirSync(globalSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(globalSkillDir, 'SKILL.md'),
    ['---', 'name: code-review', 'description: Global review skill', 'version: 1.2.0', '---', '# Review', ''].join('\n'),
    'utf8'
  );

  const wsSkillDir = path.join(cwd, '.agents', 'skills', 'code-review');
  fs.mkdirSync(wsSkillDir, { recursive: true });
  fs.writeFileSync(
    path.join(wsSkillDir, 'SKILL.md'),
    ['---', 'name: code-review', 'description: Workspace override skill', 'version: 1.3.0', '---', '# Workspace Review', ''].join('\n'),
    'utf8'
  );

  for (let i = 0; i < extraSkills; i++) {
    const skDir = path.join(homeDir, '.agents', 'skills', `bulk-skill-${String(i).padStart(3, '0')}`);
    fs.mkdirSync(skDir, { recursive: true });
    fs.writeFileSync(
      path.join(skDir, 'SKILL.md'),
      `---\nname: bulk-skill-${i}\ndescription: Bulk fixture ${i}\nversion: 0.1.${i % 10}\n---\n${'line\n'.repeat(40)}`,
      'utf8'
    );
  }

  // 4. Rules files (global + workspace)
  fs.writeFileSync(path.join(homeDir, '.claude', 'CLAUDE.md'), '# Global rules\n', 'utf8');
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), '# Workspace rules\n', 'utf8');

  // 5. OpenCode LSP config
  const ocDir = path.join(homeDir, '.config', 'opencode');
  fs.mkdirSync(ocDir, { recursive: true });
  const opencodeConfigPath = path.join(ocDir, 'opencode.json');
  fs.writeFileSync(
    opencodeConfigPath,
    JSON.stringify({
      lsp: {
        typescript: { command: ['typescript-language-server', '--stdio'] },
      },
    }),
    'utf8'
  );

  const registry = {
    lsps: [
      {
        id: 'lsp-ts',
        name: 'TypeScript LSP',
        checkCmd: 'typescript-language-server',
        language: 'TypeScript',
      },
    ],
  };

  return {
    homeDir,
    appDataDir,
    localAppDataDir,
    cwd,
    pathEnv: binDir,
    opencodeConfigPath,
    cacheDir,
    registry,
    skipCacheWrite: true,
    useVersionCache: false,
  };
}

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
  stdout.getOutput = () => stdout.chunks.join('');
  stdout.getPlain = () => stripAnsi(stdout.getOutput());

  const signalTarget = new EventEmitter();
  const exitCodes = [];
  const exitFn = (code) => exitCodes.push(code);

  return { stdin, stdout, signalTarget, exitCodes, exitFn };
}

function flush(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 2000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await flush(stepMs);
  }
  return Boolean(predicate());
}

test('scanEcosystemAsync: exact parity with scanEcosystem() on isolated MCP/skills/rules/hooks/LSP fixtures', async () => {
  const tmpDir = makeTempDir('hm-w8-parity-');
  try {
    const opts = createEcosystemFixture(tmpDir);
    const syncResult = scanEcosystem(opts);
    const asyncResult = await scanEcosystemAsync(opts);

    assert.ok(syncResult.mcpServers.length >= 3, 'fixture should include MCP servers across harnesses');
    assert.ok(syncResult.mcpGroups.length >= 2, 'fixture should include grouped MCP entries');
    assert.ok(syncResult.skills.length >= 1, 'fixture should include skills');
    assert.ok(syncResult.rules.length >= 2, 'fixture should include global and workspace rules');
    assert.ok(syncResult.hooks.length >= 1, 'fixture should include hooks');
    assert.ok(syncResult.lsps.length >= 1, 'fixture should include LSPs');

    assert.deepEqual(asyncResult, syncResult, 'scanEcosystemAsync() must match scanEcosystem() exactly');
  } finally {
    cleanupDir(tmpDir);
  }
});

test('scanEcosystemAsync: executes off main thread so timers and microtasks tick while scan runs', async () => {
  const tmpDir = makeTempDir('hm-w8-nonblock-');
  try {
    const opts = createEcosystemFixture(tmpDir, { extraSkills: 80 });
    let timerTicks = 0;
    let immediateTicks = 0;
    let microtaskRan = false;
    let settled = false;

    const scanPromise = scanEcosystemAsync(opts).finally(() => {
      settled = true;
    });

    queueMicrotask(() => {
      if (!settled) microtaskRan = true;
    });

    const interval = setInterval(() => {
      if (!settled) timerTicks += 1;
    }, 5);

    const tickImmediate = () => {
      if (settled) return;
      immediateTicks += 1;
      setImmediate(tickImmediate);
    };
    setImmediate(tickImmediate);

    try {
      const result = await scanPromise;
      assert.equal(microtaskRan, true, 'microtasks must run before worker-backed scanEcosystemAsync resolves');
      assert.ok(immediateTicks >= 1, `main event loop must tick setImmediate while worker scans (got ${immediateTicks})`);
      assert.ok(timerTicks >= 1, `main event loop timers must fire while worker scans (got ${timerTicks})`);
      assert.ok(result.skills.length >= 81, 'worker scan must discover all fixture skills');
    } finally {
      settled = true;
      clearInterval(interval);
    }
  } finally {
    cleanupDir(tmpDir);
  }
});

test('scanEcosystemAsync: pre-aborted AbortSignal skips worker spawn and leaks zero abort listeners', async () => {
  const controller = new AbortController();
  controller.abort();
  let workerSpawns = 0;

  const result = await scanEcosystemAsync({
    signal: controller.signal,
    workerFactory: () => {
      workerSpawns += 1;
      throw new Error('Should never spawn worker when signal is pre-aborted');
    },
  });

  assert.equal(workerSpawns, 0, 'pre-aborted signal must not spawn a worker');
  assert.deepEqual(result, {
    configs: [],
    mcpServers: [],
    mcpGroups: [],
    skills: [],
    lsps: [],
    rules: [],
    hooks: [],
    statuslines: [],
  });
  assert.equal(
    getEventListeners(controller.signal, 'abort').length,
    0,
    'pre-aborted signal must have zero abort listeners attached'
  );
});

test('scanEcosystemAsync: mid-flight AbortSignal terminates real worker cleanly and cleans up listeners', async () => {
  const tmpDir = makeTempDir('hm-w8-abort-real-');
  try {
    const opts = createEcosystemFixture(tmpDir, { extraSkills: 120 });
    const controller = new AbortController();

    const scanPromise = scanEcosystemAsync({ ...opts, signal: controller.signal });
    // Abort on next tick while real worker is loading/scanning
    setImmediate(() => controller.abort());

    const result = await scanPromise;
    assert.deepEqual(result, {
      configs: [],
      mcpServers: [],
      mcpGroups: [],
      skills: [],
      lsps: [],
      rules: [],
      hooks: [],
      statuslines: [],
    });
    assert.equal(
      getEventListeners(controller.signal, 'abort').length,
      0,
      'abort listener must be removed after mid-flight cancellation'
    );
  } finally {
    cleanupDir(tmpDir);
  }
});

test('scanEcosystemAsync: mid-flight abort and timeoutMs deterministically terminate worker and emit zero listener/timer leaks', async () => {
  // 1. Mid-flight AbortSignal cancellation via controlled mock worker
  const controller = new AbortController();
  let terminated = 0;
  let mockWorker = null;

  const abortPromise = scanEcosystemAsync({
    signal: controller.signal,
    workerFactory: () => {
      const w = new EventEmitter();
      w.terminate = async () => {
        terminated += 1;
        // Emit a late error during shutdown to ensure no uncaught EventEmitter 'error' throws
        w.emit('error', new Error('late shutdown error'));
        w.emit('exit', 1);
        return 1;
      };
      mockWorker = w;
      return w;
    },
  });

  assert.ok(mockWorker, 'workerFactory should be invoked synchronously');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1, 'abort listener should be registered while in flight');
  controller.abort();

  const abortRes = await abortPromise;
  assert.equal(terminated, 1, 'mid-flight abort must call worker.terminate() exactly once');
  assert.deepEqual(abortRes.mcpServers, []);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, 'abort listener must be cleaned up in finally');
  assert.equal(getEventListeners(mockWorker, 'error').length, 0, 'worker error listener must be detached after termination');
  assert.equal(getEventListeners(mockWorker, 'exit').length, 0, 'worker exit listener must be detached after termination');

  // 1b. Worker launch passes normalized env (canonical uppercase PATH on Windows) without blocking main thread on disk registry reads
  let capturedLaunchOpts = null;
  await scanEcosystemAsync({
    workerFactory: (_url, workerOpts) => {
      capturedLaunchOpts = workerOpts || null;
      const w = new EventEmitter();
      w.terminate = async () => {
        w.emit('exit', 0);
        return 0;
      };
      setImmediate(() => {
        w.emit('message', { ok: true, result: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] } });
      });
      return w;
    },
  });
  assert.ok(capturedLaunchOpts && typeof capturedLaunchOpts.env === 'object', 'worker launch must pass env object');
  if (IS_WIN) {
    assert.equal(typeof capturedLaunchOpts.env.PATH, 'string', 'Windows worker env must populate canonical uppercase PATH');
  }
  assert.equal(capturedLaunchOpts.workerData.registry, undefined, 'default worker launch must defer disk-backed registry loading to worker thread');

  // 2. timeoutMs cancellation terminates hanging worker cleanly
  let timeoutTerminated = 0;
  const timeoutRes = await scanEcosystemAsync({
    timeoutMs: 25,
    workerFactory: () => {
      const w = new EventEmitter();
      w.terminate = async () => {
        timeoutTerminated += 1;
        w.emit('exit', 1);
        return 1;
      };
      return w;
    },
  });
  assert.equal(timeoutTerminated, 1, 'timeoutMs must terminate hanging worker');
  assert.deepEqual(timeoutRes.skills, []);

  // 3. Normal worker completion also removes abort listener on non-aborted signal
  const okController = new AbortController();
  let okTerminated = 0;
  const expectedPayload = { configs: [], mcpServers: [{ name: 'ok' }], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] };
  const okRes = await scanEcosystemAsync({
    signal: okController.signal,
    workerFactory: () => {
      const w = new EventEmitter();
      w.terminate = async () => {
        okTerminated += 1;
        w.emit('exit', 0);
        return 0;
      };
      setImmediate(() => {
        w.emit('message', { ok: true, result: expectedPayload });
      });
      return w;
    },
  });
  assert.deepEqual(okRes, expectedPayload);
  assert.equal(okTerminated, 1);
  assert.equal(getEventListeners(okController.signal, 'abort').length, 0, 'normal completion must remove abort listener');

  // 4. Error thrown inside scanEcosystem inside worker rejects with reconstructed error
  await assert.rejects(
    () =>
      scanEcosystemAsync({
        workerFactory: () => {
          const w = new EventEmitter();
          w.terminate = async () => {
            w.emit('exit', 0);
            return 0;
          };
          setImmediate(() => {
            w.emit('message', {
              ok: false,
              error: { name: 'TypeError', message: 'boom in scan', code: 'ERR_TEST' },
            });
          });
          return w;
        },
      }),
    (err) => err instanceof Error && err.name === 'TypeError' && err.message === 'boom in scan' && err.code === 'ERR_TEST'
  );
});

test('scanEcosystemAsync: graceful setImmediate fallback for non-cloneable options and Worker construction/runtime failures', async () => {
  const tmpDir = makeTempDir('hm-w8-fallback-');
  try {
    const baseOpts = createEcosystemFixture(tmpDir);
    const syncBaseline = scanEcosystem(baseOpts);

    // 1. Non-cloneable function option (e.g. injected spawnSync mock) bypasses Worker and yields via setImmediate
    let workerSpawns = 0;
    let spawnSyncCalled = 0;
    let microtaskBeforeResolve = false;
    let resolved = false;
    const fnFallbackPromise = scanEcosystemAsync({
      ...baseOpts,
      probeLspVersions: true,
      allowUntrustedProbes: true,
      spawnSync: () => {
        spawnSyncCalled += 1;
        return { status: 0, stdout: '4.3.3\n', stderr: '', error: null, signal: null };
      },
      workerFactory: () => {
        workerSpawns += 1;
        throw new Error('Worker must not be spawned for non-cloneable options');
      },
    }).then((res) => {
      resolved = true;
      return res;
    });
    queueMicrotask(() => {
      if (!resolved) microtaskBeforeResolve = true;
    });
    const fnRes = await fnFallbackPromise;
    assert.equal(workerSpawns, 0, 'non-cloneable options must bypass Worker');
    assert.equal(microtaskBeforeResolve, true, 'fallback must yield via setImmediate');
    assert.ok(spawnSyncCalled >= 1, 'fallback must preserve injected spawnSync mock');
    assert.equal(fnRes.lsps[0].version, '4.3.3');

    // 2. Custom class-instance mock (prototype methods would be stripped by naive structuredClone) falls back cleanly
    class CustomFsMock {
      readFileSync() {
        return '';
      }
    }
    const classRes = await scanEcosystemAsync({
      ...baseOpts,
      fs: new CustomFsMock(),
      workerFactory: () => {
        workerSpawns += 1;
        throw new Error('Worker must not be spawned for class-instance mocks');
      },
    });
    assert.equal(workerSpawns, 0, 'class-instance options must bypass Worker');
    assert.deepEqual(classRes, syncBaseline);

    // 2b. Non-enumerable own option (e.g. non-enumerable homeDir) falls back instead of being silently dropped
    const directNonEnumOpts = Object.create(Object.prototype);
    Object.assign(directNonEnumOpts, baseOpts);
    delete directNonEnumOpts.homeDir;
    Object.defineProperty(directNonEnumOpts, 'homeDir', {
      value: baseOpts.homeDir,
      enumerable: false,
      configurable: true,
    });
    directNonEnumOpts.timeoutMs = 5000;
    directNonEnumOpts.workerFactory = () => {
      workerSpawns += 1;
      throw new Error('Worker must not be spawned when non-enumerable options exist');
    };
    const directNonEnumRes = await scanEcosystemAsync(directNonEnumOpts);
    assert.equal(workerSpawns, 0, 'non-enumerable options must bypass Worker');
    assert.deepEqual(directNonEnumRes, syncBaseline, 'non-enumerable homeDir must be preserved via fallback');

    // 2c. Fallback discards result if AbortSignal aborts during an injected callback
    const midFallbackAbortCtrl = new AbortController();
    const midAbortedRes = await scanEcosystemAsync({
      ...baseOpts,
      probeLspVersions: true,
      allowUntrustedProbes: true,
      signal: midFallbackAbortCtrl.signal,
      spawnSync: () => {
        midFallbackAbortCtrl.abort();
        return { status: 0, stdout: '4.3.3\n', stderr: '', error: null, signal: null };
      },
    });
    assert.deepEqual(midAbortedRes.skills, [], 'fallback must discard result if aborted during synchronous scan');
    assert.equal(getEventListeners(midFallbackAbortCtrl.signal, 'abort').length, 0);

    // 3. Fallback respects AbortSignal before setImmediate fires and cleans up listener
    const fallbackAbortCtrl = new AbortController();
    const abortedFallbackPromise = scanEcosystemAsync({
      ...baseOpts,
      signal: fallbackAbortCtrl.signal,
      spawnSync: () => ({ status: 0, stdout: '', stderr: '', error: null, signal: null }),
    });
    fallbackAbortCtrl.abort();
    const abortedFallbackRes = await abortedFallbackPromise;
    assert.deepEqual(abortedFallbackRes.skills, []);
    assert.equal(getEventListeners(fallbackAbortCtrl.signal, 'abort').length, 0);

    // 4. Worker constructor throwing (restricted environment) falls back cleanly with full parity
    const ctorFailRes = await scanEcosystemAsync({
      ...baseOpts,
      workerFactory: () => {
        throw new Error('ERR_WORKER_RESTRICTED');
      },
    });
    assert.deepEqual(ctorFailRes, syncBaseline, 'Worker construction failure must fall back cleanly');

    // 5. Worker emitting startup/runtime 'error' falls back cleanly with full parity
    let errWorkerTerminated = 0;
    const runtimeErrRes = await scanEcosystemAsync({
      ...baseOpts,
      workerFactory: () => {
        const w = new EventEmitter();
        w.terminate = async () => {
          errWorkerTerminated += 1;
          w.emit('exit', 1);
          return 1;
        };
        setImmediate(() => {
          w.emit('error', new Error('ERR_ACCESS_DENIED'));
        });
        return w;
      },
    });
    assert.equal(errWorkerTerminated, 1);
    assert.deepEqual(runtimeErrRes, syncBaseline, 'Worker runtime error must fall back cleanly');

    // 6. Expired timeoutMs after worker error does not launch a post-deadline fallback scan
    const expiredFallbackRes = await scanEcosystemAsync({
      ...baseOpts,
      timeoutMs: 20,
      workerFactory: () => {
        const w = new EventEmitter();
        w.terminate = async () => {
          await flush(30);
          w.emit('exit', 1);
          return 1;
        };
        setImmediate(() => {
          w.emit('error', new Error('ERR_WORKER_SLOW_FAIL'));
        });
        return w;
      },
    });
    assert.deepEqual(expiredFallbackRes.skills, [], 'expired deadline after worker failure must return empty result instead of running fallback');
  } finally {
    cleanupDir(tmpDir);
  }
});

test('runTui background hydration: wires AbortSignal to ecosystem scanner on exitAltScreen & superseding refreshAll, and hydrates real worker scan', async () => {
  const tmpDir = makeTempDir('hm-w8-tui-');
  let ctl;
  try {
    const ecoOpts = createEcosystemFixture(tmpDir);
    const tty = createMockTty({ cols: 120, rows: 34 });
    const receivedSignals = [];
    const harnesses = [
      {
        id: 'claude-code',
        name: 'Claude Code',
        binary: 'claude',
        installed: true,
        installedVersion: '1.2.3',
        latestVersion: '1.2.3',
        updateStatus: 'up-to-date',
        activePath: '/usr/local/bin/claude',
        source: 'npm',
        health: 'ok',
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
        loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', detectDesktopApps: false }),
        saveConfig: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        saveConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        replaceConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        loadWslCache: () => ({}),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
        attachDiskFootprints: () => {},
        scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanWslDistro: async () => ({ scanned: false, harnesses: [] }),
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({ available: true, processes: [], byHarness: new Map(), byDesktop: new Map(), wslVm: null }),
        scanInstalledUtilitiesAsync: async () => [],
        scanEcosystem: (callOpts) => {
          receivedSignals.push(callOpts?.signal || null);
          return scanEcosystemAsync({ ...ecoOpts, signal: callOpts?.signal });
        },
        checkLatestVersions: async () => {},
        checkUtilityLatestVersions: async () => {},
        checkSelfUpdate: async () => ({ currentVersion: '2.5.0', latestVersion: '2.5.0', updateAvailable: false }),
        refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
      },
    });

    // Frame 1 rendered immediately
    assert.ok(tty.stdout.getPlain().includes('Claude Code'));

    // Wait for worker-backed ecosystem hydration to complete
    await ctl.waitForBackgroundHydration();
    assert.ok(receivedSignals.length >= 1, 'TUI must invoke ecosystem scanner in background hydration');
    assert.ok(receivedSignals[0] instanceof AbortSignal, 'TUI must pass an AbortSignal to ecosystem scanner');
    assert.ok(ctl.state.ecosystem.mcpServers.length >= 3, 'Worker scan must hydrate state.ecosystem.mcpServers');
    assert.ok(ctl.state.ecosystem.skills.length >= 1, 'Worker scan must hydrate state.ecosystem.skills');
    assert.equal(getEventListeners(receivedSignals[0], 'abort').length, 0, 'Completed worker scan must leak zero abort listeners');

    // Now verify exitAltScreen aborts an in-flight ecosystem scan signal cleanly
    ctl.exitAltScreen();
    ctl = null;

    const tty2 = createMockTty({ cols: 120, rows: 34 });
    const pendingSignals = [];
    const pendingResolvers = [];

    ctl = await runTui({
      stdin: tty2.stdin,
      stdout: tty2.stdout,
      signalTarget: tty2.signalTarget,
      exitFn: tty2.exitFn,
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', detectDesktopApps: false }),
        saveConfig: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        saveConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        replaceConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        loadWslCache: () => ({}),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
        attachDiskFootprints: () => {},
        scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
        listWslDistros: async () => ({ available: false, distros: [] }),
        scanWslDistro: async () => ({ scanned: false, harnesses: [] }),
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({ available: true, processes: [], byHarness: new Map(), byDesktop: new Map(), wslVm: null }),
        scanInstalledUtilitiesAsync: async () => [],
        scanEcosystem: (callOpts) => {
          pendingSignals.push(callOpts?.signal || null);
          return new Promise((res) => {
            pendingResolvers.push(res);
          });
        },
        checkLatestVersions: async () => {},
        checkUtilityLatestVersions: async () => {},
        checkSelfUpdate: async () => ({ currentVersion: '2.5.0', latestVersion: '2.5.0', updateAvailable: false }),
        refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
      },
    });

    const gotFirst = await waitFor(() => pendingSignals.length >= 1, 1000);
    assert.equal(gotFirst, true, 'background hydration must start first ecosystem scan with AbortSignal');
    assert.equal(pendingSignals[0].aborted, false);

    // Superseding refreshAll must abort the first in-flight ecosystem scan signal
    const secondRefreshPromise = ctl.refreshAll(false, { deferBackgroundScans: true });
    assert.equal(pendingSignals[0].aborted, true, 'superseding refreshAll must abort previous in-flight ecosystem scan signal');
    pendingResolvers[0]({ configs: [], mcpServers: [{ name: 'stale-first' }], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] });
    await secondRefreshPromise;

    const gotSecond = await waitFor(() => pendingSignals.length >= 2, 1000);
    assert.equal(gotSecond, true, 'superseding refreshAll must start a new ecosystem scan');
    assert.equal(pendingSignals[1].aborted, false);

    // exitAltScreen must abort the active in-flight ecosystem scan signal and ignore late resolution
    ctl.exitAltScreen();
    assert.equal(pendingSignals[1].aborted, true, 'exitAltScreen must abort in-flight ecosystem scan signal');

    pendingResolvers[1]({ configs: [], mcpServers: [{ name: 'late' }], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] });
    await ctl.waitForBackgroundHydration();
    assert.equal(ctl.state.ecosystem.mcpServers.length, 0, 'Late ecosystem scan after exitAltScreen must be ignored');
  } finally {
    ctl?.exitAltScreen?.();
    cleanupDir(tmpDir);
  }
});

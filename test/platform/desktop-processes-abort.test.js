import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  execCaptureAbortable,
  probeWindowsDesktopMeta,
  scanDesktopApps,
  scanMacDesktopApps,
  parseInfoPlist,
  isLinuxZedEditorBinary,
} from '../../src/desktop.js';
import {
  resolveWindowsTasklistExe,
  readWindowsProcesses,
  readLinuxProcesses,
  readMacProcesses,
  scanRunningProcesses,
} from '../../src/processes.js';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

function createMockChild(pid = 42424) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdoutDestroyed = false;
  child.stderrDestroyed = false;
  child.stdout.destroy = () => {
    child.stdoutDestroyed = true;
  };
  child.stderr.destroy = () => {
    child.stderrDestroyed = true;
  };
  child.killCalls = [];
  child.kill = (sig) => {
    child.killCalls.push(sig ?? 'DEFAULT');
    return true;
  };
  return child;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitUntil(predicate, timeoutMs = 3000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return predicate();
}

// ── 1. execCaptureAbortable core lifecycle, listener cleanup, and real subprocess kill ──

test('execCaptureAbortable: pre-aborted signal returns immediately without spawning or leaking listeners', async () => {
  const controller = new AbortController();
  controller.abort();

  let spawnCount = 0;
  const res = await execCaptureAbortable('/usr/bin/fake', ['--version'], {
    signal: controller.signal,
    spawn: () => {
      spawnCount++;
      return createMockChild();
    },
  });

  assert.equal(spawnCount, 0);
  assert.equal(res.aborted, true);
  assert.equal(res.code, -1);
  assert.equal(res.stdout, '');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('execCaptureAbortable: mid-flight abort kills mock child, destroys stdio, removes listener, and ignores late events', async () => {
  const controller = new AbortController();
  const child = createMockChild(51515);
  let capturedOpts = null;

  const promise = execCaptureAbortable('/bin/ps', ['-eo', 'pid=,rss=,comm='], {
    signal: controller.signal,
    timeoutMs: 10000,
    platform: 'darwin',
    spawn: (_cmd, _args, opts) => {
      capturedOpts = opts;
      return child;
    },
  });

  assert.equal(capturedOpts.shell, false);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);

  child.stdout.emit('data', Buffer.from('partial output'));
  controller.abort();

  const res = await promise;
  assert.equal(res.aborted, true);
  assert.equal(res.code, -1);
  assert.equal(child.killCalls.length, 1);
  assert.equal(child.stdoutDestroyed, true);
  assert.equal(child.stderrDestroyed, true);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

  // Late events after abort settlement must be safe no-ops
  child.emit('error', new Error('EPIPE'));
  child.emit('close', 1, 'SIGKILL');
  assert.equal(child.killCalls.length, 1);
});

test('execCaptureAbortable: synchronous abort inside spawn() still terminates child and cleans up listener', async () => {
  const controller = new AbortController();
  const child = createMockChild(61616);

  const res = await execCaptureAbortable('/bin/ps', [], {
    signal: controller.signal,
    platform: 'darwin',
    spawn: () => {
      controller.abort();
      return child;
    },
  });

  assert.equal(res.aborted, true);
  assert.equal(child.killCalls.length, 1);
  assert.equal(child.stdoutDestroyed, true);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('execCaptureAbortable: normal completion removes abort listener and post-settlement abort does not kill child', async () => {
  const controller = new AbortController();
  const child = createMockChild(71717);

  const promise = execCaptureAbortable('/bin/ps', ['-eo', 'pid=,rss=,comm='], {
    signal: controller.signal,
    timeoutMs: 5000,
    platform: 'darwin',
    spawn: () => child,
  });

  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  child.stdout.emit('data', Buffer.from('  101 1024 /usr/bin/claude\n'));
  child.exitCode = 0;
  child.emit('close', 0, null);

  const res = await promise;
  assert.equal(res.aborted, false);
  assert.equal(res.code, 0);
  assert.equal(res.stdout, '  101 1024 /usr/bin/claude\n');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

  // Aborting after settlement must NOT touch the already-completed child
  controller.abort();
  assert.equal(child.killCalls.length, 0);
});

test('execCaptureAbortable: timeout kills child and removes abort listener', async () => {
  const controller = new AbortController();
  const child = createMockChild(81818);

  const res = await execCaptureAbortable('/bin/ps', [], {
    signal: controller.signal,
    timeoutMs: 30,
    platform: 'darwin',
    spawn: () => child,
  });

  assert.equal(res.timedOut, true);
  assert.equal(res.aborted, false);
  assert.equal(child.killCalls.length, 1);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('execCaptureAbortable: real subprocess mid-flight abort resolves promptly, removes listener, and terminates OS process', async () => {
  const controller = new AbortController();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-abort-real-'));
  const pidFile = path.join(tmpDir, 'child.pid');

  try {
    const childScript = `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
      setTimeout(() => {}, 30000);
    `;

    const startedAt = Date.now();
    const promise = execCaptureAbortable(process.execPath, ['-e', childScript], {
      env: withoutV8Coverage(), // #431: aborted (force-killed) fixture
      signal: controller.signal,
      timeoutMs: 15000,
    });

    const wrotePid = await waitUntil(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim().length > 0, 4000);
    assert.equal(wrotePid, true, 'Real child process should start and write its PID');
    const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0);

    controller.abort();
    const res = await promise;
    const elapsedMs = Date.now() - startedAt;

    assert.equal(res.aborted, true);
    assert.equal(res.timedOut, false);
    assert.ok(elapsedMs < 5000, `Aborted real subprocess should settle rapidly (took ${elapsedMs}ms)`);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

    const exited = await waitUntil(() => !isPidAlive(childPid), 4000);
    assert.equal(exited, true, `Aborted child PID ${childPid} should be terminated`);
  } finally {
    rmTemp(tmpDir);
  }
});

// ── 2. src/desktop.js AbortSignal propagation (Windows, macOS, Linux) ──

test('probeWindowsDesktopMeta: pre-aborted signal skips resolution and spawns nothing', async () => {
  const controller = new AbortController();
  controller.abort();

  let resolveCalls = 0;
  let spawnCalls = 0;
  const meta = await probeWindowsDesktopMeta(['Claude'], ['C:\\Apps\\claude.exe'], {
    signal: controller.signal,
    resolveWindowsCommand: () => {
      resolveCalls++;
      return { path: path.resolve('mock-pwsh.exe'), blockedCwdShadow: false, isBatch: false };
    },
    resolveWindowsPowerShellExe: () => {
      resolveCalls++;
      return path.resolve('mock-powershell.exe');
    },
    spawn: () => {
      spawnCalls++;
      return createMockChild();
    },
  });

  assert.equal(resolveCalls, 0);
  assert.equal(spawnCalls, 0);
  assert.equal(meta.aborted, true);
  assert.equal(meta.appxOk, false);
  assert.deepEqual(meta.appx, []);
  assert.deepEqual(meta.exeVersions, {});
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('probeWindowsDesktopMeta: mid-flight abort kills pwsh child and does NOT invoke Windows PowerShell fallback', async () => {
  const controller = new AbortController();
  const fakePwsh = path.resolve('mock-pwsh.exe');
  const fakeWinPs = path.resolve('mock-powershell.exe');
  const spawnedCmds = [];
  const child = createMockChild(91919);

  const promise = probeWindowsDesktopMeta(['Claude'], ['C:\\Apps\\claude.exe'], {
    signal: controller.signal,
    platform: 'win32',
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => fakeWinPs,
    spawn: (cmd) => {
      spawnedCmds.push(cmd);
      return child;
    },
  });

  assert.deepEqual(spawnedCmds, [fakePwsh]);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);

  controller.abort();
  const meta = await promise;

  assert.equal(meta.aborted, true);
  assert.equal(meta.appxOk, false);
  assert.deepEqual(spawnedCmds, [fakePwsh], 'Must not fall back to powershell.exe after abort');
  assert.equal(child.killCalls.length, 1);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('probeWindowsDesktopMeta: mid-flight abort during Windows PowerShell fallback kills fallback child and removes listener', async () => {
  const controller = new AbortController();
  const fakePwsh = path.resolve('mock-pwsh.exe');
  const fakeWinPs = path.resolve('mock-powershell.exe');
  const spawnedCmds = [];
  const pwshChild = createMockChild(91920);
  const winPsChild = createMockChild(91921);
  let fallbackSpawned = false;

  const promise = probeWindowsDesktopMeta(['Claude'], ['C:\\Apps\\claude.exe'], {
    signal: controller.signal,
    platform: 'win32',
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => fakeWinPs,
    spawn: (cmd) => {
      spawnedCmds.push(cmd);
      if (cmd === fakePwsh) {
        setImmediate(() => {
          pwshChild.stdout.emit(
            'data',
            Buffer.from(JSON.stringify({ appxOk: false, appx: [], exeVersions: { 'C:\\Apps\\claude.exe': '1.0.0' } }))
          );
          pwshChild.exitCode = 0;
          pwshChild.emit('close', 0, null);
        });
        return pwshChild;
      }
      fallbackSpawned = true;
      return winPsChild;
    },
  });

  const reachedFallback = await waitUntil(() => fallbackSpawned, 2000, 5);
  assert.equal(reachedFallback, true);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);

  controller.abort();
  const meta = await promise;

  assert.equal(meta.aborted, true);
  assert.deepEqual(spawnedCmds, [fakePwsh, fakeWinPs]);
  assert.equal(pwshChild.killCalls.length, 0, 'Completed pwsh child must not be killed');
  assert.equal(winPsChild.killCalls.length, 1, 'In-flight fallback powershell.exe child must be killed');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('probeWindowsDesktopMeta: mid-flight abort with injected execCapture settles cleanly without unhandled rejection', async () => {
  const controller = new AbortController();
  const fakePwsh = path.resolve('mock-pwsh.exe');
  const fakeWinPs = path.resolve('mock-powershell.exe');
  const deferred = createDeferred();
  const calls = [];
  let receivedSignal = null;

  const promise = probeWindowsDesktopMeta(['Claude'], [], {
    signal: controller.signal,
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => fakeWinPs,
    execCapture: (cmd, _args, opts) => {
      calls.push(cmd);
      receivedSignal = opts?.signal || null;
      return deferred.promise;
    },
  });

  assert.equal(receivedSignal, controller.signal);
  controller.abort();
  const meta = await promise;

  // Reject the abandoned mock promise after abort to confirm zero unhandled rejections
  deferred.reject(new Error('late rejection after abort'));
  await new Promise((r) => setImmediate(r));

  assert.equal(meta.aborted, true);
  assert.deepEqual(calls, [fakePwsh]);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('scanDesktopApps (Windows): pre-aborted returns immediately without fs/subprocess; mid-flight abort kills child; normal scan unchanged', async () => {
  // 1. Pre-aborted
  const preCtrl = new AbortController();
  preCtrl.abort();
  let fsChecks = 0;
  let spawnCalls = 0;

  const preRes = await scanDesktopApps({
    platform: 'win32',
    signal: preCtrl.signal,
    fs: {
      existsSync: () => {
        fsChecks++;
        return false;
      },
      statSync: () => {
        fsChecks++;
        return { isFile: () => false };
      },
    },
    spawn: () => {
      spawnCalls++;
      return createMockChild();
    },
  });

  assert.equal(preRes.aborted, true);
  assert.deepEqual(preRes.apps, []);
  assert.deepEqual(preRes.installed, []);
  assert.equal(fsChecks, 0);
  assert.equal(spawnCalls, 0);

  // 2. Mid-flight abort during PowerShell probe
  const midCtrl = new AbortController();
  const child = createMockChild(21212);
  const fakePwsh = path.resolve('mock-pwsh.exe');
  const testCatalog = [
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      vendor: 'Anthropic',
      category: 'Desktop App',
      harnessId: 'claude',
      appxNames: ['Claude'],
      exePaths: ['C:\\Fake\\claude.exe'],
    },
  ];

  const midPromise = scanDesktopApps({
    platform: 'win32',
    signal: midCtrl.signal,
    catalog: testCatalog,
    fs: {
      existsSync: () => false,
      statSync: () => ({ isFile: () => false }),
    },
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => path.resolve('mock-powershell.exe'),
    spawn: () => child,
  });

  midCtrl.abort();
  const midRes = await midPromise;
  assert.equal(midRes.aborted, true);
  assert.deepEqual(midRes.installed, []);
  assert.equal(child.killCalls.length, 1);
  assert.equal(getEventListeners(midCtrl.signal, 'abort').length, 0);

  // 3. Normal non-aborted Windows scan with AbortController
  const okCtrl = new AbortController();
  const okChild = createMockChild(21213);
  const payload = JSON.stringify({
    appxOk: true,
    appx: [
      {
        Name: 'Claude',
        Version: '1.4.0.0',
        Architecture: 'X64',
        InstallLocation: 'C:\\WindowsApps\\Claude',
        PackageFamilyName: 'Anthropic.Claude_abc',
        AppId: 'App',
      },
    ],
    exeVersions: {},
  });

  const okPromise = scanDesktopApps({
    platform: 'win32',
    signal: okCtrl.signal,
    hostArch: 'x64',
    catalog: testCatalog,
    fs: {
      existsSync: () => false,
      statSync: () => ({ isFile: () => false }),
    },
    resolveWindowsCommand: () => ({ path: fakePwsh, blockedCwdShadow: false, isBatch: false }),
    resolveWindowsPowerShellExe: () => path.resolve('mock-powershell.exe'),
    spawn: () => {
      setImmediate(() => {
        okChild.stdout.emit('data', Buffer.from(payload));
        okChild.exitCode = 0;
        okChild.emit('close', 0, null);
      });
      return okChild;
    },
  });

  const okRes = await okPromise;
  assert.equal(okRes.aborted, undefined);
  assert.equal(okRes.appxAvailable, true);
  assert.equal(okRes.installed.length, 1);
  assert.equal(okRes.installed[0].id, 'claude-desktop');
  assert.equal(okRes.installed[0].version, '1.4.0.0');
  assert.equal(getEventListeners(okCtrl.signal, 'abort').length, 0);
});

test('scanDesktopApps / scanMacDesktopApps / parseInfoPlist (macOS): pre-aborted & mid-loop abort skip fs and plutil', async () => {
  // 1. parseInfoPlist pre-aborted never reads file or calls plutil
  const preCtrl = new AbortController();
  preCtrl.abort();
  let plistReads = 0;
  let plutilCalls = 0;
  const parsed = parseInfoPlist('/Applications/Claude.app/Contents/Info.plist', {
    signal: preCtrl.signal,
    platform: 'darwin',
    fs: {
      openSync: () => {
        plistReads++;
        throw new Error('should not read');
      },
      existsSync: () => true,
    },
    spawnSync: () => {
      plutilCalls++;
      return { status: 0, stdout: '' };
    },
  });
  assert.equal(parsed, null);
  assert.equal(plistReads, 0);
  assert.equal(plutilCalls, 0);

  // 2. scanDesktopApps on darwin pre-aborted skips directory traversal
  let dirReads = 0;
  const macPreRes = await scanDesktopApps({
    platform: 'darwin',
    signal: preCtrl.signal,
    appDirs: ['/Applications'],
    fs: {
      existsSync: () => {
        dirReads++;
        return true;
      },
      readdirSync: () => {
        dirReads++;
        return [];
      },
    },
  });
  assert.equal(macPreRes.aborted, true);
  assert.deepEqual(macPreRes.apps, []);
  assert.equal(dirReads, 0);

  // 3. Mid-loop abort during scanMacDesktopApps stops iterating remaining appDirs
  const midCtrl = new AbortController();
  let visitedDirs = 0;
  const macMidRes = scanMacDesktopApps({
    signal: midCtrl.signal,
    appDirs: ['/Applications', '/Users/test/Applications'],
    fs: {
      existsSync: () => {
        visitedDirs++;
        midCtrl.abort();
        return false;
      },
      readdirSync: () => [],
    },
  });
  assert.equal(macMidRes.aborted, true);
  assert.equal(visitedDirs, 1, 'Should stop after abort without scanning second appDir');
});

test('scanDesktopApps / isLinuxZedEditorBinary (Linux): pre-aborted & mid-loop abort skip desktop scan and zed --version', async () => {
  // 1. isLinuxZedEditorBinary pre-aborted skips spawnSync
  const preCtrl = new AbortController();
  preCtrl.abort();
  let syncCalls = 0;
  const isZed = isLinuxZedEditorBinary('/usr/bin/zed', {
    signal: preCtrl.signal,
    spawnSync: () => {
      syncCalls++;
      return { status: 0, stdout: 'Zed 0.190.0' };
    },
  });
  assert.equal(isZed, false);
  assert.equal(syncCalls, 0);

  // 2. scanDesktopApps on linux pre-aborted touches no fs
  let fsReads = 0;
  const linuxPreRes = await scanDesktopApps({
    platform: 'linux',
    signal: preCtrl.signal,
    desktopDirs: ['/usr/share/applications'],
    fs: {
      existsSync: () => {
        fsReads++;
        return true;
      },
      readdirSync: () => {
        fsReads++;
        return [];
      },
    },
  });
  assert.equal(linuxPreRes.aborted, true);
  assert.deepEqual(linuxPreRes.apps, []);
  assert.equal(fsReads, 0);

  // 3. Mid-loop abort during Linux .desktop scan stops early
  const midCtrl = new AbortController();
  let checkedDirs = 0;
  const linuxMidRes = await scanDesktopApps({
    platform: 'linux',
    signal: midCtrl.signal,
    desktopDirs: ['/dir-one', '/dir-two'],
    fs: {
      existsSync: () => {
        checkedDirs++;
        midCtrl.abort();
        return false;
      },
      readdirSync: () => [],
    },
  });
  assert.equal(linuxMidRes.aborted, true);
  assert.equal(checkedDirs, 1);

  // 4. Normal non-aborted Linux scan with active AbortController works identically
  const okCtrl = new AbortController();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-linux-desktop-'));
  try {
    const desktopFile = path.join(tmpDir, 'cursor.desktop');
    fs.writeFileSync(desktopFile, '[Desktop Entry]\nName=Cursor\nExec=/opt/cursor/cursor %F\n', 'utf8');
    const okRes = await scanDesktopApps({
      platform: 'linux',
      signal: okCtrl.signal,
      home: tmpDir,
      desktopDirs: [tmpDir],
      pathEnv: '',
      catalog: [
        {
          id: 'cursor-ide',
          name: 'Cursor',
          vendor: 'Cursor',
          category: 'AI IDE',
          harnessId: 'cursor',
        },
      ],
    });
    assert.equal(okRes.aborted, undefined);
    assert.equal(okRes.installed.length, 1);
    assert.equal(okRes.installed[0].id, 'cursor-ide');
  } finally {
    rmTemp(tmpDir);
  }
});

// ── 3. src/processes.js AbortSignal propagation (Windows, macOS, Linux) ──

test('#1308: tasklist fallback rejects missing and CWD-only results and accepts an absolute PATH match', () => {
  const candidate = 'C:\\tools\\tasklist.exe';
  const files = new Set();
  const opts = {
    env: { PATH: '.;relative;C:\\tools' },
    fs: { statSync: (name) => ({ isFile: () => files.has(name) }) },
  };
  assert.equal(resolveWindowsTasklistExe(opts), null);
  files.add(path.win32.join(process.cwd(), 'tasklist.exe'));
  assert.equal(resolveWindowsTasklistExe(opts), null);
  files.add(candidate);
  assert.equal(resolveWindowsTasklistExe(opts), candidate);
});

test('resolveWindowsTasklistExe resolves trusted System32 absolute path rather than bare tasklist.exe', () => {
  const resolved = resolveWindowsTasklistExe({
    env: { SystemRoot: 'C:\\Windows' },
    fs: {
      statSync: (p) => ({
        isFile: () => p.toLowerCase() === 'c:\\windows\\system32\\cmd.exe' || p.toLowerCase() === 'c:\\windows\\system32\\tasklist.exe',
      }),
    },
  });
  assert.equal(resolved, 'C:\\Windows\\System32\\tasklist.exe');
});

test('readWindowsProcesses: pre-aborted skips spawn; mid-flight abort kills tasklist child & removes listener; normal scan parses CSV', async () => {
  const fakeTasklist = 'C:\\Windows\\System32\\tasklist.exe';

  // 1. Pre-aborted
  const preCtrl = new AbortController();
  preCtrl.abort();
  let spawnCount = 0;
  const preRows = await readWindowsProcesses({
    signal: preCtrl.signal,
    resolveWindowsTasklistExe: () => fakeTasklist,
    spawn: () => {
      spawnCount++;
      return createMockChild();
    },
  });
  assert.deepEqual(preRows, []);
  assert.equal(spawnCount, 0);
  assert.equal(getEventListeners(preCtrl.signal, 'abort').length, 0);

  // 2. Mid-flight abort
  const midCtrl = new AbortController();
  const child = createMockChild(31313);
  let spawnedCmd = null;
  let spawnedOpts = null;

  const midPromise = readWindowsProcesses({
    signal: midCtrl.signal,
    platform: 'win32',
    resolveWindowsTasklistExe: () => fakeTasklist,
    spawn: (cmd, _args, opts) => {
      spawnedCmd = cmd;
      spawnedOpts = opts;
      return child;
    },
  });

  assert.equal(spawnedCmd, fakeTasklist);
  assert.equal(spawnedOpts.shell, false);
  assert.equal(getEventListeners(midCtrl.signal, 'abort').length, 1);

  midCtrl.abort();
  const midRows = await midPromise;
  assert.deepEqual(midRows, []);
  assert.equal(child.killCalls.length, 1);
  assert.equal(child.stdoutDestroyed, true);
  assert.equal(getEventListeners(midCtrl.signal, 'abort').length, 0);

  // 3. Normal non-aborted scan with AbortController
  const okCtrl = new AbortController();
  const okChild = createMockChild(31314);
  const sampleCsv = '"claude.exe","1234","Console","1","45,000 K"\r\n"vmmemWSL","5678","Services","0","512,000 K"\r\n';
  const okPromise = readWindowsProcesses({
    signal: okCtrl.signal,
    platform: 'win32',
    resolveWindowsTasklistExe: () => fakeTasklist,
    spawn: () => {
      setImmediate(() => {
        okChild.stdout.emit('data', Buffer.from(sampleCsv));
        okChild.exitCode = 0;
        okChild.emit('close', 0, null);
      });
      return okChild;
    },
  });

  const okRows = await okPromise;
  assert.equal(okRows.length, 2);
  assert.equal(okRows[0].name, 'claude.exe');
  assert.equal(okRows[0].ramBytes, 45000 * 1024);
  assert.equal(okRows[1].lower, 'vmmemwsl');
  assert.equal(getEventListeners(okCtrl.signal, 'abort').length, 0);
});

test('readMacProcesses: pre-aborted skips /bin/ps; mid-flight abort kills child & removes listener; normal scan parses output', async () => {
  // 1. Pre-aborted
  const preCtrl = new AbortController();
  preCtrl.abort();
  let spawnCount = 0;
  const preRows = await readMacProcesses({
    signal: preCtrl.signal,
    spawn: () => {
      spawnCount++;
      return createMockChild();
    },
  });
  assert.deepEqual(preRows, []);
  assert.equal(spawnCount, 0);

  // 2. Mid-flight abort
  const midCtrl = new AbortController();
  const child = createMockChild(41414);
  let spawnedCmd = null;
  const midPromise = readMacProcesses({
    signal: midCtrl.signal,
    platform: 'darwin',
    spawn: (cmd) => {
      spawnedCmd = cmd;
      return child;
    },
  });

  assert.equal(spawnedCmd, '/bin/ps');
  assert.equal(getEventListeners(midCtrl.signal, 'abort').length, 1);

  midCtrl.abort();
  const midRows = await midPromise;
  assert.deepEqual(midRows, []);
  assert.equal(child.killCalls.length, 1);
  assert.equal(getEventListeners(midCtrl.signal, 'abort').length, 0);

  // 3. Normal non-aborted scan
  const okCtrl = new AbortController();
  const okChild = createMockChild(41415);
  const samplePs = '  201 102400 /Applications/Claude.app/Contents/MacOS/Claude\n  202  20480 /usr/local/bin/codex\n';
  const okPromise = readMacProcesses({
    signal: okCtrl.signal,
    platform: 'darwin',
    spawn: () => {
      setImmediate(() => {
        okChild.stdout.emit('data', Buffer.from(samplePs));
        okChild.exitCode = 0;
        okChild.emit('close', 0, null);
      });
      return okChild;
    },
  });

  const okRows = await okPromise;
  assert.equal(okRows.length, 2);
  assert.equal(okRows[0].appBundle.bundleLower, 'claude.app');
  assert.equal(okRows[1].name, 'codex');
  assert.equal(getEventListeners(okCtrl.signal, 'abort').length, 0);
});

test('readLinuxProcesses: pre-aborted skips /proc; mid-walk abort stops immediately; normal walk works', () => {
  // 1. Pre-aborted
  const preCtrl = new AbortController();
  preCtrl.abort();
  let readdirCount = 0;
  const preRows = readLinuxProcesses({
    signal: preCtrl.signal,
    fs: {
      readdirSync: () => {
        readdirCount++;
        return ['100', '200'];
      },
    },
  });
  assert.deepEqual(preRows, []);
  assert.equal(readdirCount, 0);

  // 2. Mid-walk abort stops after first PID
  const midCtrl = new AbortController();
  const readPaths = [];
  const midRows = readLinuxProcesses({
    signal: midCtrl.signal,
    procDir: '/mock-proc',
    fs: {
      readdirSync: () => ['100', '200', '300'],
      readFileSync: (p) => {
        readPaths.push(p);
        if (p === '/mock-proc/100/comm') return 'claude\n';
        if (p === '/mock-proc/100/status') {
          midCtrl.abort();
          return 'Uid:\t1000\nVmRSS:\t2048 kB\n';
        }
        throw new Error(`Should not read ${p} after abort`);
      },
    },
  });
  assert.deepEqual(midRows, []);
  assert.deepEqual(readPaths, ['/mock-proc/100/comm', '/mock-proc/100/status']);

  // 3. Normal non-aborted walk
  const okCtrl = new AbortController();
  const okRows = readLinuxProcesses({
    signal: okCtrl.signal,
    procDir: '/mock-proc',
    fs: {
      readdirSync: () => ['100', 'self'],
      readFileSync: (p) => {
        if (p === '/mock-proc/100/comm') return 'claude\n';
        if (p === '/mock-proc/100/status') return 'Uid:\t1000\nVmRSS:\t4096 kB\n';
        throw new Error('ENOENT');
      },
    },
  });
  assert.equal(okRows.length, 1);
  assert.equal(okRows[0].name, 'claude');
  assert.equal(okRows[0].ramBytes, 4096 * 1024);
});

test('scanRunningProcesses: pre-aborted & mid-flight abort across Windows, macOS, and Linux, plus normal parity', async () => {
  const harnesses = [{ id: 'claude', name: 'Claude Code', commands: ['claude'] }];
  const desktopApps = [
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      macAppNames: ['Claude.app'],
      exePaths: ['C:\\Apps\\Claude\\claude.exe'],
    },
  ];

  // 1. Pre-aborted across all three platforms
  for (const platform of ['win32', 'darwin', 'linux']) {
    const preCtrl = new AbortController();
    preCtrl.abort();
    let spawned = 0;
    let procReads = 0;
    const res = await scanRunningProcesses({
      platform,
      signal: preCtrl.signal,
      harnesses,
      desktopApps,
      resolveWindowsTasklistExe: () => 'C:\\Windows\\System32\\tasklist.exe',
      spawn: () => {
        spawned++;
        return createMockChild();
      },
      fs: {
        readdirSync: () => {
          procReads++;
          return [];
        },
      },
    });
    assert.equal(res.aborted, true, `pre-aborted ${platform} should set aborted: true`);
    assert.equal(res.available, false);
    assert.equal(res.byHarness.size, 0);
    assert.equal(res.byDesktop.size, 0);
    assert.deepEqual(res.activeProcesses, []);
    assert.equal(res.totalAiRamBytes, 0);
    assert.equal(spawned, 0, `pre-aborted ${platform} must spawn 0 subprocesses`);
    assert.equal(procReads, 0, `pre-aborted ${platform} must not read /proc`);
  }

  // 2. Mid-flight abort on Windows scanRunningProcesses kills child and removes listener
  const winCtrl = new AbortController();
  const winChild = createMockChild(52525);
  const winPromise = scanRunningProcesses({
    platform: 'win32',
    signal: winCtrl.signal,
    harnesses,
    desktopApps,
    resolveWindowsTasklistExe: () => 'C:\\Windows\\System32\\tasklist.exe',
    spawn: () => winChild,
  });

  winCtrl.abort();
  const winAborted = await winPromise;
  assert.equal(winAborted.aborted, true);
  assert.equal(winAborted.available, false);
  assert.equal(winChild.killCalls.length, 1);
  assert.equal(getEventListeners(winCtrl.signal, 'abort').length, 0);

  // 3. Mid-flight abort on macOS scanRunningProcesses kills /bin/ps child and removes listener
  const macCtrl = new AbortController();
  const macChild = createMockChild(52526);
  const macPromise = scanRunningProcesses({
    platform: 'darwin',
    signal: macCtrl.signal,
    harnesses,
    desktopApps,
    spawn: () => macChild,
  });

  macCtrl.abort();
  const macAborted = await macPromise;
  assert.equal(macAborted.aborted, true);
  assert.equal(macAborted.available, false);
  assert.equal(macChild.killCalls.length, 1);
  assert.equal(getEventListeners(macCtrl.signal, 'abort').length, 0);

  // 4. Normal non-aborted scanRunningProcesses on Windows with AbortController behaves identically
  const okCtrl = new AbortController();
  const okChild = createMockChild(52527);
  const okCsv = '"claude.exe","101","Console","1","10,000 K"\r\n"vmmem","202","Services","0","256,000 K"\r\n';
  const okRes = await scanRunningProcesses({
    platform: 'win32',
    signal: okCtrl.signal,
    harnesses,
    desktopApps,
    resolveWindowsTasklistExe: () => 'C:\\Windows\\System32\\tasklist.exe',
    spawn: () => {
      setImmediate(() => {
        okChild.stdout.emit('data', Buffer.from(okCsv));
        okChild.exitCode = 0;
        okChild.emit('close', 0, null);
      });
      return okChild;
    },
  });

  assert.equal(okRes.aborted, undefined);
  assert.equal(okRes.available, true);
  assert.equal(okRes.byHarness.get('claude')?.running, true);
  assert.equal(okRes.byHarness.get('claude')?.ramBytes, 10000 * 1024);
  assert.equal(okRes.wslVm.running, true);
  assert.equal(okRes.wslVm.ramBytes, 256000 * 1024);
  assert.equal(getEventListeners(okCtrl.signal, 'abort').length, 0);
});

// ── 4. #144: Detached POSIX process-group kill after leader exit & async scan event-loop yields ──

test('#144: execCaptureAbortable kills live detached POSIX process group (-pid) on abort/timeout and avoids signaling unverified PGID after leader exit', async () => {
  // 1. Live detached POSIX probe: abort sends SIGKILL to -pid and destroys pipes
  const abortCtrl = new AbortController();
  const childLiveAbort = createMockChild(44556);
  const killCallsLiveAbort = [];
  let spawnOptsAbort = null;

  const liveAbortPromise = execCaptureAbortable('/bin/ps', ['-eo', 'pid=,rss=,comm='], {
    signal: abortCtrl.signal,
    platform: 'linux',
    timeoutMs: 10000,
    spawn: (_cmd, _args, opts) => {
      spawnOptsAbort = opts;
      return childLiveAbort;
    },
    processKill: (pid, sig) => {
      killCallsLiveAbort.push({ pid, sig });
    },
  });

  assert.equal(spawnOptsAbort.detached, true);
  abortCtrl.abort();

  const liveAbortRes = await liveAbortPromise;
  assert.equal(liveAbortRes.aborted, true);
  assert.deepEqual(killCallsLiveAbort, [{ pid: -44556, sig: 'SIGKILL' }]);
  assert.equal(childLiveAbort.stdoutDestroyed, true);
  assert.equal(childLiveAbort.stderrDestroyed, true);
  assert.equal(getEventListeners(abortCtrl.signal, 'abort').length, 0);

  // 2. Live detached POSIX probe: timeout sends SIGKILL to -pid and destroys pipes
  const childLiveTimeout = createMockChild(44557);
  const killCallsLiveTimeout = [];

  const liveTimeoutRes = await execCaptureAbortable('/bin/ps', [], {
    platform: 'darwin',
    timeoutMs: 25,
    spawn: () => childLiveTimeout,
    processKill: (pid, sig) => {
      killCallsLiveTimeout.push({ pid, sig });
    },
  });

  assert.equal(liveTimeoutRes.timedOut, true);
  assert.equal(liveTimeoutRes.aborted, false);
  assert.deepEqual(killCallsLiveTimeout, [{ pid: -44557, sig: 'SIGKILL' }]);
  assert.equal(childLiveTimeout.stdoutDestroyed, true);
  assert.equal(childLiveTimeout.stderrDestroyed, true);

  // 3. After leader has already exited (child.exitCode set while pipe remains open),
  //    abort closes/destroys stdio pipes cleanly WITHOUT signaling a potentially recycled -pid
  const exitedCtrl = new AbortController();
  const childExited = createMockChild(44558);
  const killCallsExited = [];

  const exitedPromise = execCaptureAbortable('/bin/ps', [], {
    signal: exitedCtrl.signal,
    platform: 'linux',
    timeoutMs: 10000,
    spawn: () => childExited,
    processKill: (pid, sig) => {
      killCallsExited.push({ pid, sig });
    },
  });

  childExited.exitCode = 0;
  exitedCtrl.abort();

  const exitedRes = await exitedPromise;
  assert.equal(exitedRes.aborted, true);
  assert.deepEqual(killCallsExited, []);
  assert.equal(childExited.stdoutDestroyed, true);
  assert.equal(childExited.stderrDestroyed, true);

  // 4. Non-positive PID guard: never calls processKill(-0) or processKill(1)
  const zeroPidCtrl = new AbortController();
  const childZeroPid = createMockChild(0);
  const killCallsZeroPid = [];

  const zeroPidPromise = execCaptureAbortable('/bin/ps', [], {
    signal: zeroPidCtrl.signal,
    platform: 'linux',
    timeoutMs: 10000,
    spawn: () => childZeroPid,
    processKill: (pid, sig) => {
      killCallsZeroPid.push({ pid, sig });
    },
  });

  zeroPidCtrl.abort();
  const zeroPidRes = await zeroPidPromise;
  assert.equal(zeroPidRes.aborted, true);
  assert.deepEqual(killCallsZeroPid, []);
  assert.equal(childZeroPid.killCalls.length, 1);
  assert.equal(childZeroPid.stdoutDestroyed, true);
});

test('#144: async scanDesktopApps (Linux & macOS) and scanRunningProcesses (Linux /proc) yield to event loop so timers/setImmediate can abort mid-scan', async () => {
  // 1. Linux scanRunningProcesses yields during /proc walk and aborts mid-scan via setImmediate
  const procCtrl = new AbortController();
  const pids = Array.from({ length: 120 }, (_, i) => String(2000 + i));
  let procVisited = 0;
  setImmediate(() => procCtrl.abort());

  const procRes = await scanRunningProcesses({
    platform: 'linux',
    signal: procCtrl.signal,
    procDir: '/mock-proc',
    harnesses: [{ id: 'claude', name: 'Claude Code', commands: ['claude'] }],
    desktopApps: [],
    fs: {
      readdirSync: () => pids,
      readFileSync: (p) => {
        if (p.endsWith('/comm')) {
          procVisited++;
          return 'other\n';
        }
        return 'Uid:\t1000\nVmRSS:\t1024 kB\n';
      },
    },
  });
  assert.equal(procRes.aborted, true);
  assert.equal(procRes.available, false);
  assert.ok(
    procVisited > 0 && procVisited < pids.length,
    `Expected Linux /proc walk to abort mid-scan via event-loop yield (visited=${procVisited}/${pids.length})`
  );

  // 2. Linux scanDesktopApps yields during .desktop file scan and aborts mid-scan via setImmediate
  const linuxDeskCtrl = new AbortController();
  const desktopFiles = Array.from({ length: 80 }, (_, i) => `app-${i}.desktop`);
  let desktopReadCount = 0;
  setImmediate(() => linuxDeskCtrl.abort());

  const linuxDeskRes = await scanDesktopApps({
    platform: 'linux',
    signal: linuxDeskCtrl.signal,
    desktopDirs: ['/mock-apps'],
    pathEnv: '',
    fs: {
      existsSync: (p) => p === '/mock-apps',
      readdirSync: () => desktopFiles,
      readFileSync: () => {
        desktopReadCount++;
        return '[Desktop Entry]\nName=Other\nExec=/usr/bin/other\n';
      },
    },
  });
  assert.equal(linuxDeskRes.aborted, true);
  assert.deepEqual(linuxDeskRes.apps, []);
  assert.ok(
    desktopReadCount > 0 && desktopReadCount < desktopFiles.length,
    `Expected Linux desktop scan to abort mid-scan via event-loop yield (read=${desktopReadCount}/${desktopFiles.length})`
  );

  // 3. macOS scanDesktopApps yields during /Applications dirent scan and aborts mid-scan via setImmediate
  const macDeskCtrl = new AbortController();
  const macDirents = Array.from({ length: 80 }, (_, i) => ({
    name: `App${i}.app`,
    isDirectory: () => true,
    isSymbolicLink: () => false,
  }));
  let macStatCount = 0;
  setImmediate(() => macDeskCtrl.abort());

  const macDeskRes = await scanDesktopApps({
    platform: 'darwin',
    signal: macDeskCtrl.signal,
    appDirs: ['/MockApps'],
    fs: {
      existsSync: (p) => p === '/MockApps',
      readdirSync: (d) => (d === '/MockApps' ? macDirents : []),
      statSync: () => {
        macStatCount++;
        return { isFile: () => true, isDirectory: () => false };
      },
    },
  });
  assert.equal(macDeskRes.aborted, true);
  assert.deepEqual(macDeskRes.apps, []);
  assert.ok(
    macStatCount > 0 && macStatCount < macDirents.length,
    `Expected macOS desktop scan to abort mid-scan via event-loop yield (stat=${macStatCount}/${macDirents.length})`
  );

  // 4. Linux .desktop FIFO is opened non-blocking (O_NONBLOCK) and skipped cleanly when !isFile()
  const O_NONBLOCK = 0x800;
  const fifoPath = path.join('/mock-fifo-apps', 'evil.desktop');
  const realPath = path.join('/mock-fifo-apps', 'cursor.desktop');
  const realBuf = Buffer.from('[Desktop Entry]\nName=Cursor\nExec=/opt/cursor/cursor %F\n', 'utf8');
  const openedFlags = new Map();
  const fifoDeskRes = await scanDesktopApps({
    platform: 'linux',
    desktopDirs: ['/mock-fifo-apps'],
    pathEnv: '',
    catalog: [{ id: 'cursor-ide', name: 'Cursor', vendor: 'Cursor', category: 'AI IDE', harnessId: 'cursor' }],
    fs: {
      constants: { O_RDONLY: 0, O_NONBLOCK },
      existsSync: (p) => p === '/mock-fifo-apps',
      readdirSync: () => ['evil.desktop', 'cursor.desktop'],
      openSync: (p, flags) => {
        openedFlags.set(p, flags);
        assert.equal(flags & O_NONBLOCK, O_NONBLOCK, `openSync(${p}) must include O_NONBLOCK`);
        if (p === fifoPath) return 201;
        if (p === realPath) return 202;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      fstatSync: (fd) =>
        fd === 201 ? { isFile: () => false, size: 0 } : { isFile: () => true, size: realBuf.length },
      readSync: (fd, buf, off, len, pos) => {
        if (fd !== 202) throw new Error('Must never read from FIFO fd');
        const start = pos ?? 0;
        const n = Math.min(len, Math.max(0, realBuf.length - start));
        realBuf.copy(buf, off, start, start + n);
        return n;
      },
      closeSync: () => {},
    },
  });
  assert.equal(fifoDeskRes.installed.length, 1);
  assert.equal(fifoDeskRes.installed[0].id, 'cursor-ide');
  assert.equal((openedFlags.get(fifoPath) ?? 0) & O_NONBLOCK, O_NONBLOCK);

  // 5. Synchronous exported helpers remain synchronous
  const syncMac = scanMacDesktopApps({ appDirs: [], catalog: [] });
  assert.equal(typeof syncMac.then, 'undefined');
  assert.deepEqual(syncMac.apps, []);

  const syncProc = readLinuxProcesses({
    procDir: '/mock-empty',
    fs: { readdirSync: () => [] },
  });
  assert.ok(Array.isArray(syncProc));
  assert.deepEqual(syncProc, []);
});

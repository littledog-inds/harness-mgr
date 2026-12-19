import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import {
  resolveUtilityProbeInvocation,
  buildUtilityScanContext,
  scanInstalledUtilities,
  scanInstalledUtilitiesAsync,
} from '../src/utilities.js';
import {
  classifyScriptRuntimeArch,
  buildArchNote,
  buildFixArchAction,
} from '../src/scanner.js';
import {
  getLspExtraBinDirs,
  buildTrustedLspBinDirsSet,
  scanLsps,
  probeLspVersionsAsync,
} from '../src/ecosystem.js';
import { getReadNonBlockFlags } from '../src/arch.js';
import { IS_WIN, normalizeFsPath } from '../src/platform.js';
import { resolveLiveProbeCommand } from '../scripts/e2e-upgrade-smoke.mjs';
import { rmTemp } from './helpers/rm-temp.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    rmTemp(dir);
  } catch {}
}

function writeFileEnsure(filePath, content, mode = undefined) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  if (mode !== undefined && !IS_WIN) {
    fs.chmodSync(filePath, mode);
  }
}

function createMockSpawnEmitter(stdoutText, exitCode = 0, delayMs = 0) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.destroy = () => {};
  child.stderr.destroy = () => {};
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  const emit = () => {
    if (child.killed) return;
    if (stdoutText) child.stdout.emit('data', Buffer.from(stdoutText, 'utf8'));
    child.emit('close', exitCode, null);
  };
  if (delayMs > 0) {
    const t = setTimeout(emit, delayMs);
    t.unref?.();
  } else {
    queueMicrotask(emit);
  }
  return child;
}

function createHangingSpawnEmitter(t) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.destroy = () => {};
  child.stderr.destroy = () => {};
  child.killed = false;
  // Hold a referenced event-loop handle like a real live child process so Node 22
  // does not cancel the test while probeLspBinaryVersionAsync()'s unref'd timer waits.
  const keepAlive = setTimeout(() => {}, 60_000);
  const release = () => {
    clearTimeout(keepAlive);
  };
  t?.after?.(release);
  child.kill = () => {
    child.killed = true;
    release();
  };
  return child;
}

function createSyntheticPeX64(filePath) {
  const buf = Buffer.alloc(0x100, 0);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(0x80, 0x3c);
  buf[0x80] = 0x50; // 'P'
  buf[0x81] = 0x45; // 'E'
  buf[0x82] = 0x00;
  buf[0x83] = 0x00;
  buf.writeUInt16LE(0x8664, 0x84); // IMAGE_FILE_MACHINE_AMD64
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
}

function createSyntheticElfX64(filePath) {
  const buf = Buffer.alloc(64, 0);
  buf[0] = 0x7f;
  buf[1] = 0x45; // 'E'
  buf[2] = 0x4c; // 'L'
  buf[3] = 0x46; // 'F'
  buf[4] = 2; // 64-bit
  buf[5] = 1; // little-endian
  buf.writeUInt16LE(0x003e, 18); // EM_X86_64
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
  if (!IS_WIN) fs.chmodSync(filePath, 0o755);
}

function createSyntheticMachOX64(filePath) {
  const buf = Buffer.alloc(32, 0);
  buf.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64 (little-endian)
  buf.writeUInt32LE(0x01000007, 4); // CPU_TYPE_X86_64
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buf);
  if (!IS_WIN) fs.chmodSync(filePath, 0o755);
}

function createSyntheticNativeX64(filePath) {
  if (IS_WIN) {
    createSyntheticPeX64(filePath);
  } else if (process.platform === 'darwin') {
    createSyntheticMachOX64(filePath);
  } else {
    createSyntheticElfX64(filePath);
  }
}

// ── 1. resolveUtilityProbeInvocation & sync/async utility version probe parity ──

test('#1308: PowerShell probes reject bare and batch hosts and accept an absolute pwsh.exe', async (t) => {
  const dir = makeTempDir('hm-probe-1308-');
  t.after(() => cleanupDir(dir));
  const script = path.join(dir, 'example tool.ps1');
  const env = { PATH: dir, SystemRoot: 'relative' };
  writeFileEnsure(script, '');
  const exe = path.join(dir, 'pwsh.exe');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '--version'];
  for (const host of [null, 'pwsh.cmd', 'pwsh.exe']) {
    if (host) writeFileEnsure(path.join(dir, host), '');
    const accepted = IS_WIN && host === 'pwsh.exe';
    assert.deepEqual(resolveLiveProbeCommand(script, env, 'win32'), accepted ? { cmd: exe, args } : null);
    if (!IS_WIN) continue;
    assert.deepEqual(resolveUtilityProbeInvocation(script, { env }),
      accepted ? { runCmd: exe, runArgs: args, windowsVerbatimArguments: false } : null);
    const calls = [];
    await probeLspVersionsAsync([{ path: script, command: 'example' }], {
      env, allowUntrustedProbes: true, useVersionCache: false,
      spawn(cmd, argv) {
        calls.push([cmd, argv]);
        return createMockSpawnEmitter('example 1.2.3');
      },
    });
    assert.deepEqual(calls, accepted ? [[exe, args]] : []);
  }
});

test('#168-1: resolveUtilityProbeInvocation validates paths and shares invocation logic between sync and async probes', async () => {
  assert.equal(resolveUtilityProbeInvocation(''), null);
  assert.equal(resolveUtilityProbeInvocation(null), null);
  assert.equal(resolveUtilityProbeInvocation('C:\\bin\\bad\ntool.exe'), null);
  assert.equal(resolveUtilityProbeInvocation('/usr/bin/bad\x00tool'), null);

  const root = makeTempDir('hm-168-probe-inv-');
  try {
    const homeDir = path.join(root, 'home');
    const binDir = path.join(root, 'bin');
    const cwdDir = path.join(root, 'cwd');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cwdDir, { recursive: true });

    const binName = IS_WIN ? 'myutil.cmd' : 'myutil';
    const binPath = path.join(binDir, binName);
    if (IS_WIN) {
      writeFileEnsure(binPath, '@echo off\r\necho myutil 2.3.4\r\n');
    } else {
      writeFileEnsure(binPath, '#!/bin/sh\necho myutil 2.3.4\n', 0o755);
    }

    const directSpec = resolveUtilityProbeInvocation(binPath, { versionArgs: ['--version'] });
    assert.ok(directSpec, 'expected a valid invocation spec');
    if (IS_WIN) {
      assert.equal(directSpec.windowsVerbatimArguments, true);
      assert.ok(path.isAbsolute(directSpec.runCmd), 'Windows cmd.exe path must be absolute');
    } else {
      assert.equal(directSpec.runCmd, binPath);
      assert.deepEqual(directSpec.runArgs, ['--version']);
      assert.equal(directSpec.windowsVerbatimArguments, false);
    }

    if (IS_WIN) {
      // Also verify .ps1 and npm node shim handling
      const ps1Path = path.join(binDir, 'tool.ps1');
      writeFileEnsure(ps1Path, 'Write-Output "1.0.0"\r\n');
      const psSpec = resolveUtilityProbeInvocation(ps1Path, { versionArgs: ['--version'] });
      assert.ok(psSpec);
      assert.ok(path.isAbsolute(psSpec.runCmd));
      assert.ok(psSpec.runArgs.includes('-File'));
      assert.ok(psSpec.runArgs.includes(ps1Path));
      assert.equal(psSpec.windowsVerbatimArguments, false);

      const shimDir = path.join(root, 'npm-bin');
      const cliJs = path.join(shimDir, 'node_modules', 'demo-cli', 'bin', 'cli.js');
      writeFileEnsure(cliJs, 'console.log("3.1.0");\n');
      const npmCmd = path.join(shimDir, 'demo-cli.cmd');
      writeFileEnsure(
        npmCmd,
        '@ECHO off\r\nnode "%~dp0\\node_modules\\demo-cli\\bin\\cli.js" %*\r\n'
      );
      const shimSpec = resolveUtilityProbeInvocation(npmCmd, { versionArgs: ['--version'] });
      assert.ok(shimSpec);
      assert.equal(shimSpec.runCmd, process.execPath);
      assert.deepEqual(shimSpec.runArgs, [cliJs, '--version']);
      assert.equal(shimSpec.windowsVerbatimArguments, false);
    }

    const registry = {
      utilities: [{ id: 'util-demo', name: 'Demo', checkCmd: 'myutil' }],
    };

    const syncCalls = [];
    const syncRes = scanInstalledUtilities({
      registry,
      homeDir,
      cwd: cwdDir,
      allowCwdPath: true,
      pathEnv: binDir,
      probeVersions: true,
      allowUntrustedProbes: true,
      useVersionCache: false,
      spawnSync: (cmd, args, opts) => {
        syncCalls.push({ cmd, args: [...args], windowsVerbatimArguments: opts.windowsVerbatimArguments, shell: opts.shell });
        return { status: 0, stdout: 'myutil 2.3.4\n', stderr: '', error: null, signal: null };
      },
    });

    const asyncCalls = [];
    const asyncRes = await scanInstalledUtilitiesAsync({
      registry,
      homeDir,
      cwd: cwdDir,
      allowCwdPath: true,
      pathEnv: binDir,
      probeVersions: true,
      allowUntrustedProbes: true,
      useVersionCache: false,
      spawn: (cmd, args, opts) => {
        asyncCalls.push({ cmd, args: [...args], windowsVerbatimArguments: opts.windowsVerbatimArguments, shell: opts.shell });
        return createMockSpawnEmitter('myutil 2.3.4\n', 0);
      },
    });

    assert.equal(syncRes[0].version, '2.3.4');
    assert.equal(asyncRes[0].version, '2.3.4');
    assert.equal(syncCalls.length, 1);
    assert.equal(asyncCalls.length, 1);
    assert.deepEqual(syncCalls[0], asyncCalls[0]);
    assert.equal(syncCalls[0].shell, false);
  } finally {
    cleanupDir(root);
  }
});

// ── 2. buildUtilityScanContext shared between sync and async utility scans ──

test('#168-2: buildUtilityScanContext produces shared isolated setup for sync and async scans', async () => {
  const root = makeTempDir('hm-168-scan-ctx-');
  try {
    const homeDir = path.join(root, 'home');
    const appDataDir = path.join(root, 'appdata');
    const safeBin = path.join(root, 'safe-bin');
    const checkoutDir = path.join(root, 'repo');
    const checkoutBin = path.join(checkoutDir, 'bin');
    fs.mkdirSync(path.join(checkoutDir, '.git'), { recursive: true });
    fs.mkdirSync(checkoutBin, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });
    fs.mkdirSync(safeBin, { recursive: true });

    const localBin = path.join(homeDir, '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });

    const pathEnv = [safeBin, checkoutBin, localBin].join(path.delimiter);
    const ctx = buildUtilityScanContext({
      homeDir,
      appDataDir,
      cwd: checkoutDir,
      pathEnv,
      env: { PATH: pathEnv },
    });

    assert.equal(ctx.homeDir, homeDir);
    assert.equal(ctx.rawAppData, appDataDir);
    assert.equal(ctx.npmBinDir, path.join(appDataDir, 'npm'));
    // localBin is already on PATH so it must not be duplicated in wellKnownDirs
    assert.equal(
      ctx.wellKnownDirs.some((d) => normalizeFsPath(d) === normalizeFsPath(localBin)),
      false
    );
    // checkoutBin is inside excluded git root so it must not appear in safeProbeDirs
    assert.equal(
      ctx.safeProbeDirs.some((d) => normalizeFsPath(d) === normalizeFsPath(checkoutBin)),
      false
    );
    assert.ok(ctx.safeProbeDirs.some((d) => normalizeFsPath(d) === normalizeFsPath(safeBin)));

    // Place a binary in checkoutBin and one in safeBin; verify sync & async behave identically
    const safeName = IS_WIN ? 'goodtool.cmd' : 'goodtool';
    const badName = IS_WIN ? 'repotool.cmd' : 'repotool';
    writeFileEnsure(path.join(safeBin, safeName), IS_WIN ? '@echo off\r\n' : '#!/bin/sh\n', 0o755);
    writeFileEnsure(path.join(checkoutBin, badName), IS_WIN ? '@echo off\r\n' : '#!/bin/sh\n', 0o755);

    const registry = {
      utilities: [
        { id: 'u-good', name: 'Good', checkCmd: 'goodtool' },
        { id: 'u-repo', name: 'Repo', checkCmd: 'repotool' },
      ],
    };

    const probedSync = [];
    const syncOut = scanInstalledUtilities({
      registry,
      homeDir,
      appDataDir,
      cwd: checkoutDir,
      pathEnv,
      allowUntrustedProbes: true,
      useVersionCache: false,
      spawnSync: (cmd, args) => {
        probedSync.push(`${cmd} ${args.join(' ')}`);
        return { status: 0, stdout: '1.2.3\n', stderr: '', error: null, signal: null };
      },
    });

    const probedAsync = [];
    const asyncOut = await scanInstalledUtilitiesAsync({
      registry,
      homeDir,
      appDataDir,
      cwd: checkoutDir,
      pathEnv,
      allowUntrustedProbes: true,
      useVersionCache: false,
      spawn: (cmd, args) => {
        probedAsync.push(`${cmd} ${args.join(' ')}`);
        return createMockSpawnEmitter('1.2.3\n', 0);
      },
    });

    assert.deepEqual(syncOut, asyncOut);
    assert.equal(syncOut.find((u) => u.id === 'u-good')?.version, '1.2.3');
    assert.equal(syncOut.find((u) => u.id === 'u-repo')?.version, null);
    assert.equal(probedSync.length, 1);
    assert.equal(probedAsync.length, 1);
  } finally {
    cleanupDir(root);
  }
});

// ── 3. classifyScriptRuntimeArch, buildArchNote & buildFixArchAction deduplication ──

test('#168-3: classifyScriptRuntimeArch powers consistent arch notes and fix actions for js/* and py/*', () => {
  const root = makeTempDir('hm-168-arch-interp-');
  try {
    assert.equal(classifyScriptRuntimeArch({ activePath: path.join(root, 'missing', 'foo') }, { arch: 'x64', hostArch: 'arm64', mismatch: true }), null);

    // Managed pure-JS npm package (uninspected -> Node.js managed path)
    const npmItem = { id: 'demo', activePath: path.join(root, 'missing', 'demo'), source: 'npm (@demo/cli)' };
    const jsEval = { arch: 'js/x64', hostArch: 'arm64', status: 'emulated', mismatch: true };
    const npmRt = classifyScriptRuntimeArch(npmItem, jsEval);
    assert.equal(npmRt.family, 'js');
    assert.equal(npmRt.runtimeLabel, 'Node.js');
    assert.equal(npmRt.confirmedInspected, false);
    assert.equal(npmRt.isManagedPureJsNode, true);
    assert.match(buildArchNote(npmItem, jsEval, npmRt), /Pure-JS CLI runs on x64 Node\.js under emulation on a arm64 host/);
    const npmFix = buildFixArchAction(npmItem, jsEval);
    assert.equal(npmFix.label, 'Switch to native arm64 Node.js runtime');
    assert.match(npmFix.note, /Pure-JS CLI runs on x64 Node\.js under emulation on arm64/);

    // Inferred generic JS script
    const genericJsItem = { id: 'demo2', activePath: path.join(root, 'missing', 'script'), source: 'PATH' };
    const genericJsRt = classifyScriptRuntimeArch(genericJsItem, jsEval);
    assert.equal(genericJsRt.family, 'js');
    assert.equal(genericJsRt.runtimeLabel, 'JavaScript');
    assert.equal(genericJsRt.confirmedInspected, false);
    assert.equal(genericJsRt.isManagedPureJsNode, false);
    assert.match(buildArchNote(genericJsItem, jsEval, genericJsRt), /Script runtime arch \(x64\) was inferred/);
    const genericJsFix = buildFixArchAction(genericJsItem, jsEval);
    assert.equal(genericJsFix.label, 'Verify native arm64 JavaScript runtime');

    // Inferred Python script
    const pyItem = { id: 'aider', activePath: path.join(root, 'missing', 'aider'), source: 'pipx' };
    const pyEval = { arch: 'py/x64', hostArch: 'arm64', status: 'emulated', mismatch: true };
    const pyRt = classifyScriptRuntimeArch(pyItem, pyEval);
    assert.equal(pyRt.family, 'py');
    assert.equal(pyRt.runtimeLabel, 'Python');
    assert.equal(pyRt.confirmedInspected, false);
    assert.match(buildArchNote(pyItem, pyEval, pyRt), /Python runtime arch \(x64\) was inferred/);
    const pyFix = buildFixArchAction(pyItem, pyEval);
    assert.equal(pyFix.label, 'Verify native arm64 Python runtime');

    // Inspected explicit Bun shebang pointing to synthetic x64 binary
    const fakeBun = path.join(root, IS_WIN ? 'bun.exe' : 'bun');
    createSyntheticNativeX64(fakeBun);
    const bunScript = path.join(root, 'mycli');
    writeFileEnsure(bunScript, '#!/usr/bin/env bun\nconsole.log("hi");\n', 0o755);
    const bunItem = { id: 'bun-cli', activePath: bunScript, source: 'bun global' };
    const bunRt = classifyScriptRuntimeArch(bunItem, jsEval, { pathDirs: [root] });
    assert.equal(bunRt.family, 'js');
    assert.equal(bunRt.runtimeLabel, 'Bun');
    assert.equal(bunRt.confirmedInspected, true);
    assert.equal(bunRt.interp.runtimePath, fakeBun);
    assert.match(buildArchNote(bunItem, jsEval, bunRt), /Bun script runs on x64 Bun/);
    const bunFix = buildFixArchAction(bunItem, jsEval, { pathDirs: [root] });
    assert.equal(bunFix.label, 'Switch to native arm64 Bun runtime');
    assert.match(bunFix.note, /Bun script runs on x64 Bun/);

    // Non-script archNote branches
    assert.equal(buildArchNote(npmItem, { arch: 'arm64', hostArch: 'arm64', status: 'native', mismatch: false }), null);
    assert.match(
      buildArchNote(npmItem, { arch: 'x64', hostArch: 'arm64', status: 'incompatible', mismatch: true }),
      /incompatible with this arm64 host/
    );
    assert.equal(
      buildArchNote(
        { arm64NativeStatus: 'x64-only', arm64Note: 'Custom x64-only note' },
        { arch: 'x64', hostArch: 'arm64', status: 'emulated', mismatch: true }
      ),
      'Custom x64-only note'
    );
    assert.match(
      buildArchNote({ id: 'native' }, { arch: 'x64', hostArch: 'arm64', status: 'emulated', mismatch: true }),
      /Installed binary is x64 on a arm64 host \(running emulated\)/
    );
  } finally {
    cleanupDir(root);
  }
});

// ── 4. Shared LSP trusted bin dirs & probeDeadlineMs enforcement in probeLspVersionsAsync ──

test('#168-4: scanLsps and probeLspVersionsAsync share trusted bin dirs and enforce probeDeadlineMs', async (t) => {
  const root = makeTempDir('hm-168-lsp-deadline-');
  try {
    const homeDir = path.join(root, 'home');
    const cwdDir = path.join(root, 'cwd');
    const cargoBin = path.join(homeDir, '.cargo', 'bin');
    fs.mkdirSync(cargoBin, { recursive: true });
    fs.mkdirSync(cwdDir, { recursive: true });

    const extraDirs = getLspExtraBinDirs(homeDir);
    assert.ok(extraDirs.some((d) => normalizeFsPath(d) === normalizeFsPath(cargoBin)));

    const checkoutDir = path.join(root, 'checkout');
    fs.mkdirSync(checkoutDir, { recursive: true });
    const trustedSet = buildTrustedLspBinDirsSet([cargoBin, checkoutDir], [checkoutDir]);
    assert.equal(trustedSet.has(normalizeFsPath(cargoBin)), true);
    assert.equal(trustedSet.has(normalizeFsPath(checkoutDir)), false);

    // Place two trusted bundled LSPs (gopls, rust-analyzer) inside ~/.cargo/bin (off PATH)
    const bin1 = path.join(cargoBin, IS_WIN ? 'gopls.cmd' : 'gopls');
    const bin2 = path.join(cargoBin, IS_WIN ? 'rust-analyzer.cmd' : 'rust-analyzer');
    writeFileEnsure(bin1, IS_WIN ? '@echo off\r\n' : '#!/bin/sh\n', 0o755);
    writeFileEnsure(bin2, IS_WIN ? '@echo off\r\n' : '#!/bin/sh\n', 0o755);

    const registry = {
      lsps: [
        { id: 'lsp-gopls', name: 'gopls', checkCmd: 'gopls', language: 'Go' },
        { id: 'lsp-ra', name: 'rust-analyzer', checkCmd: 'rust-analyzer', language: 'Rust' },
      ],
    };

    // 4a. Discover off-PATH in ~/.cargo/bin and verify probeLspVersionsAsync trusts it without allowUntrustedProbes
    const discovered = scanLsps({
      registry,
      pathEnv: '',
      homeDir,
      cwd: cwdDir,
      allowCwdPath: true,
      opencodeConfigPath: path.join(homeDir, 'missing.json'),
      probeVersions: false,
      useVersionCache: false,
    });
    assert.equal(discovered.length, 2);

    // 4b. Already-expired deadline -> 0 spawns, sets undefined versions to null
    let expiredSpawns = 0;
    const expiredTargets = discovered.map((r) => ({ ...r, version: undefined }));
    await probeLspVersionsAsync(expiredTargets, {
      pathEnv: '',
      homeDir,
      cwd: cwdDir,
      allowCwdPath: true,
      useVersionCache: false,
      _probeDeadlineMs: Date.now() - 50,
      spawn: () => {
        expiredSpawns += 1;
        return createMockSpawnEmitter('1.0.0\n', 0);
      },
    });
    assert.equal(expiredSpawns, 0, 'expired deadline must spawn 0 probes');
    assert.equal(expiredTargets[0].version, null);
    assert.equal(expiredTargets[1].version, null);

    // 4c. Tight deadline across 2 sequential probes (concurrency: 1) driven by controlled clock:
    // First probe hangs -> killed cleanly when deadline expires; clock advances past deadline
    // during/after first spawn so second queued probe is deterministically skipped regardless of load.
    const spawnedChildren = [];
    const tightTargets = discovered.map((r) => ({ ...r, version: undefined }));
    let fakeNow = 10_000;
    const deadlineAt = fakeNow + 40;
    const startedAt = Date.now();
    await probeLspVersionsAsync(tightTargets, {
      pathEnv: '',
      homeDir,
      cwd: cwdDir,
      allowCwdPath: true,
      concurrency: 1,
      versionTimeoutMs: 5000,
      probeDeadlineMs: deadlineAt,
      _now: () => fakeNow,
      useVersionCache: false,
      spawn: () => {
        const child = createHangingSpawnEmitter(t);
        spawnedChildren.push(child);
        fakeNow = deadlineAt + 100;
        return child;
      },
    });
    const elapsedMs = Date.now() - startedAt;
    assert.equal(spawnedChildren.length, 1, 'second queued LSP must not spawn after deadline elapses');
    assert.equal(spawnedChildren[0].killed, true, 'first hanging LSP probe must be terminated at deadline');
    assert.ok(elapsedMs < 2000, `probeLspVersionsAsync should finish near deadline (elapsed=${elapsedMs}ms)`);
    assert.equal(tightTargets[0].version, null);
    assert.equal(tightTargets[1].version, null);

    // 4d. Both trusted ~/.cargo/bin LSPs probe successfully when within budget (without allowUntrustedProbes)
    let fastSpawns = 0;
    const partialTargets = discovered.map((r) => ({ ...r, version: undefined }));
    await probeLspVersionsAsync(partialTargets, {
      pathEnv: '',
      homeDir,
      cwd: cwdDir,
      allowCwdPath: true,
      concurrency: 1,
      versionTimeoutMs: 5000,
      _probeDeadlineMs: Date.now() + 5000,
      useVersionCache: false,
      spawn: () => {
        fastSpawns += 1;
        return createMockSpawnEmitter(fastSpawns === 1 ? 'gopls 0.18.2\n' : 'rust-analyzer 1.85.0\n', 0);
      },
    });
    assert.equal(fastSpawns, 2, 'trusted ~/.cargo/bin LSPs must both probe when within budget');
    assert.equal(partialTargets[0].version, '0.18.2');
    assert.equal(partialTargets[1].version, '1.85.0');
  } finally {
    cleanupDir(root);
  }
});

// ── 5. Shared getReadNonBlockFlags helper exported from src/arch.js ──

test('#168-5: getReadNonBlockFlags merges O_RDONLY and O_NONBLOCK from fsOps or node:fs fallback', () => {
  const expectedDefault = (fs.constants?.O_RDONLY || 0) | (fs.constants?.O_NONBLOCK || 0);
  assert.equal(getReadNonBlockFlags(), expectedDefault);
  assert.equal(getReadNonBlockFlags(fs), expectedDefault);
  assert.equal(
    getReadNonBlockFlags({ constants: { O_RDONLY: 0x04, O_NONBLOCK: 0x800 } }),
    0x804
  );
  assert.equal(
    getReadNonBlockFlags({ constants: {} }),
    expectedDefault
  );
  assert.equal(
    getReadNonBlockFlags({}),
    expectedDefault
  );
});

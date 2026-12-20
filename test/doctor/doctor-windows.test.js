import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDoctorDiagnostics, shouldReadWindowsUserPath } from '../../src/doctor/diagnostics.js';
import { applyPathHygieneFix, planPathHygieneFix } from '../../src/doctor/fixers/path-hygiene.js';
import { agyKeyringPresence } from '../../src/doctor/agy-auth.js';
import { findToolchainInstallerBinary } from '../../src/doctor-fix-toolchain.js';
import { buildSuiteArgs, SUITES, WINDOWS_MATRIX_TIMEOUT_MS } from '../../scripts/hostile-env-run.mjs';
import { createIsolatedSandbox, parseMatrixArgs, runHmSubprocess } from '../../scripts/cli-matrix.mjs';
import { rmTemp } from '../helpers/rm-temp.js';
import { collectWindowsMcpIssues, resolveWindowsMcpRunner } from '../../src/doctor/mcp.js';
import { checkEcosystemHealth, runDoctorDiagnostics as runDoctorDiagnostics__2, buildDoctorReport } from '../../src/doctor.js';
import {
  applyDoctorFix,
  planDoctorFix,
  planDoctorFixes,
  rewriteBareWinMcpInJsonText,
  rewriteBareWinMcpInTomlText,
} from '../../src/doctor-fixers.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildNodeUpgradePlan,
  probeWingetNodePackage,
  probeWingetNodePackageDetailed,
  resolveNodeRuntime,
} from '../../src/node-runtime.js';
import { probeWingetNodeOwnerAsync, refineWingetUtilityOwnershipAsync } from '../../src/winget-owner.js';
import { captureSubprocess, terminateChildProcess } from '../../src/subprocess.js';
import { buildDoctorJsonPayload } from '../../src/cli/doctor-json.js';

describe('doctor-host-discovery-win-1062', () => {
test('#1062: shouldReadWindowsUserPath skips host PowerShell registry reads when host discovery is disabled or sandboxed', () => {
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'win32', processEnv: {} }), true);
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'win32', platform: 'win32', processEnv: {} }), true);

  for (const val of ['1', 'true', 'TRUE', 'yes', 'Yes']) {
    assert.equal(
      shouldReadWindowsUserPath({ hostPlatform: 'win32', processEnv: { HM_DISABLE_HOST_DISCOVERY: val } }),
      false,
      `HM_DISABLE_HOST_DISCOVERY=${val}`
    );
  }
  assert.equal(
    shouldReadWindowsUserPath({ hostPlatform: 'win32', processEnv: { hm_disable_host_discovery: '1' } }),
    false
  );
  assert.equal(
    shouldReadWindowsUserPath({ hostPlatform: 'win32', processEnv: { HM_SANDBOX_ROOT: 'C:\\sandbox' } }),
    false
  );
  assert.equal(
    shouldReadWindowsUserPath({ hostPlatform: 'win32', processEnv: { hm_sandbox_root: 'C:\\sandbox' } }),
    false
  );

  // Explicit fixture overrides, simulated POSIX on Windows, and non-Windows hosts never invoke PowerShell.
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'win32', pathEnv: 'C:\\bin', processEnv: {} }), false);
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'win32', env: {}, processEnv: {} }), false);
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'win32', platform: 'linux', processEnv: {} }), false);
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'darwin', platform: 'win32', processEnv: {} }), false);
  assert.equal(shouldReadWindowsUserPath({ hostPlatform: 'linux', platform: 'win32', processEnv: {} }), false);
});

test('#1062: planPathHygieneFix and applyPathHygieneFix skip host Windows registry reads under HM_DISABLE_HOST_DISCOVERY and HM_SANDBOX_ROOT', async () => {
  const item = {
    kind: 'path-hygiene',
    key: 'path-hygiene:dead',
    title: 'Dead PATH entry',
    hygieneKind: 'dead',
    dirs: ['C:\\MissingDir'],
  };

  for (const env of [
    { HM_DISABLE_HOST_DISCOVERY: '1' },
    { hm_disable_host_discovery: 'true' },
    { HM_SANDBOX_ROOT: 'C:\\sandbox' },
  ]) {
    const planned = await planPathHygieneFix(item, { platform: 'win32', env });
    assert.equal(planned.ok, true);
    assert.equal(planned.status, 'skipped');
    assert.match(planned.reason, /disabled/i);

    const applied = await applyPathHygieneFix({ ...planned, kind: 'path-hygiene' }, { platform: 'win32', env });
    assert.equal(applied.ok, true);
    assert.equal(applied.status, 'skipped');
    assert.match(applied.message, /disabled/i);
  }

  // An explicit injected winUserPathAdapter still runs for unit-test fixtures even when HM_DISABLE_HOST_DISCOVERY=1.
  let reads = 0;
  const plannedWithMock = await planPathHygieneFix(item, {
    platform: 'win32',
    env: { HM_DISABLE_HOST_DISCOVERY: '1' },
    winUserPathAdapter: {
      async readUserPath() {
        reads++;
        return { value: 'C:\\Tools\\bin;C:\\Tools\\bin', kind: 'ExpandString' };
      },
    },
  });
  assert.equal(reads, 1);
  assert.equal(plannedWithMock.ok, true);
  assert.equal(plannedWithMock.status, 'planned');
});

test('#1062: agyKeyringPresence skips host keyring probes on all platforms when HM_DISABLE_HOST_DISCOVERY is set', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const home = platform === 'win32' ? 'C:\\Users\\example' : '/home/example';
    let calls = 0;
    const res = agyKeyringPresence(home, {
      platform,
      account: () => ({ homedir: home, uid: 1000 }),
      env: { HM_DISABLE_HOST_DISCOVERY: '1' },
      run: () => {
        calls++;
        return { status: 0, stdout: '' };
      },
      systemRoot: () => 'C:\\Windows',
    });
    assert.equal(res, null, platform);
    assert.equal(calls, 0, `${platform}: keyring helper must not spawn`);
  }
});

test('#1062: findToolchainInstallerBinary avoids host system bin fallback when HM_DISABLE_HOST_DISCOVERY is set', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1062-tc-'));
  try {
    const customBin = path.join(tmp, 'bin');
    fs.mkdirSync(customBin, { recursive: true });
    const isWin = process.platform === 'win32';
    const exeName = isWin ? 'fake-installer-1062.cmd' : 'fake-installer-1062';
    const exePath = path.join(customBin, exeName);
    fs.writeFileSync(exePath, isWin ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    // Still resolves binaries explicitly on PATH inside the sandbox.
    const found = findToolchainInstallerBinary('fake-installer-1062', {
      env: { HM_DISABLE_HOST_DISCOVERY: '1', PATH: customBin },
      homeDir: tmp,
    });
    assert.equal(found?.path, exePath);
    assert.equal(found?.onPath, true);

    // With empty PATH and empty home under HM_DISABLE_HOST_DISCOVERY=1, host system dirs are not probed.
    const hostSystemDirs =
      process.platform === 'darwin'
        ? ['/opt/homebrew/bin', '/usr/local/bin']
        : process.platform === 'linux'
          ? ['/home/linuxbrew/.linuxbrew/bin', '/usr/local/bin']
          : [];
    let hostBinName = null;
    for (const dir of hostSystemDirs) {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir)) {
        // Match SAFE_CMD_RE in src/doctor-fix-toolchain.js (must start with alphanumeric).
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(entry)) continue;
        try {
          const st = fs.statSync(path.join(dir, entry));
          if (st.isFile() && (st.mode & 0o111) !== 0) {
            hostBinName = entry;
            break;
          }
        } catch {
          // Ignore unreadable entries
        }
      }
      if (hostBinName) break;
    }
    if (hostBinName) {
      assert.ok(
        findToolchainInstallerBinary(hostBinName, { env: { PATH: '' }, homeDir: tmp }),
        `${hostBinName} should be found in host fallback dir when host discovery is allowed`
      );
      assert.equal(
        findToolchainInstallerBinary(hostBinName, { env: { HM_DISABLE_HOST_DISCOVERY: '1', PATH: '' }, homeDir: tmp }),
        null,
        `${hostBinName} must not be found when HM_DISABLE_HOST_DISCOVERY=1`
      );
    }
  } finally {
    rmTemp(tmp);
  }
});

test('#1062: hostile-env-run passes extended CLI matrix timeout on Windows while keeping POSIX args unchanged', () => {
  const winMatrixArgs = buildSuiteArgs('matrix', 'win32');
  assert.deepEqual(winMatrixArgs, ['scripts/cli-matrix.mjs', '--timeout-ms', String(WINDOWS_MATRIX_TIMEOUT_MS)]);
  assert.ok(WINDOWS_MATRIX_TIMEOUT_MS >= 45_000 && WINDOWS_MATRIX_TIMEOUT_MS <= 120_000);

  const parsed = parseMatrixArgs(winMatrixArgs.slice(1));
  assert.equal(parsed.error, null);
  assert.equal(parsed.timeoutMs, WINDOWS_MATRIX_TIMEOUT_MS);

  assert.deepEqual(buildSuiteArgs('matrix', 'linux'), [...SUITES.matrix.args]);
  assert.deepEqual(buildSuiteArgs('matrix', 'darwin'), [...SUITES.matrix.args]);
  assert.deepEqual(buildSuiteArgs('unit', 'win32', {}), [...SUITES.unit.args]);
  assert.deepEqual(buildSuiteArgs('mcp', 'win32'), [...SUITES.mcp.args]);
});

test('#1062: runDoctorDiagnostics with HM_DISABLE_HOST_DISCOVERY=1 skips host system toolchain dirs', () => {
  const prevDisable = process.env.HM_DISABLE_HOST_DISCOVERY;
  const prevPath = process.env.PATH;
  try {
    process.env.HM_DISABLE_HOST_DISCOVERY = '1';
    process.env.PATH = '';
    const diag = runDoctorDiagnostics({
      harnesses: [],
      artifacts: [],
      ecosystem: { mcpServers: [], lsps: [], hooks: [], skills: [] },
      utilities: [],
    });
    assert.ok(Array.isArray(diag.items));
    assert.equal(typeof diag.summary?.total, 'number');
    const hostSystemRoots = [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/local/go/bin',
      '/home/linuxbrew/.linuxbrew/bin',
      'c:\\program files\\',
      'c:\\program files (x86)\\',
    ];
    for (const it of diag.items) {
      if (it.kind !== 'path' && it.kind !== 'path-pending-restart') continue;
      const p = String(it.addPathDir || it.path || '').toLowerCase();
      for (const root of hostSystemRoots) {
        assert.ok(!p.startsWith(root), `unexpected host system dir leaked into doctor item: ${p}`);
      }
    }
  } finally {
    if (prevDisable === undefined) delete process.env.HM_DISABLE_HOST_DISCOVERY;
    else process.env.HM_DISABLE_HOST_DISCOVERY = prevDisable;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
  }
});

test('#1062: parallel doctor JSON matrix cases complete cleanly without timing out in the isolated sandbox', async () => {
  const sandbox = createIsolatedSandbox();
  try {
    const cases = [
      ['doctor', '--json'],
      ['doctor', '--fix', '--dry-run', '--json'],
      ['doctor', '--fix', '--safe-only', '--dry-run', '--json'],
      ['doctor', '--fix-path', '--dry-run', '--json'],
    ];
    const timeoutMs = process.platform === 'win32' ? WINDOWS_MATRIX_TIMEOUT_MS : 20_000;
    const results = await Promise.all(cases.map((args) => runHmSubprocess(args, sandbox, { timeoutMs })));
    for (let i = 0; i < cases.length; i++) {
      const res = results[i];
      const label = cases[i].join(' ');
      assert.equal(res.timedOut, false, `${label} timed out after ${res.durationMs}ms`);
      assert.equal(res.status, 0, `${label} exited ${res.status}: ${res.stderr}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(typeof parsed, 'object', `${label} returned non-object JSON`);
      assert.notEqual(parsed, null);
    }
  } finally {
    sandbox.cleanup();
  }
});
});

describe('doctor-win-mcp-runner-906', () => {
const runDoctorDiagnostics = runDoctorDiagnostics__2;

function makeTempDir(prefix = 'hm-906-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileEnsure(filePath, content = '') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

test('#906 resolveWindowsMcpRunner distinguishes native .exe/.com from .cmd/.bat shims and honors PATHEXT', (t) => {
  const root = makeTempDir('hm-906-resolve-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const exeDir = path.join(root, 'exe-bin');
  const cmdDir = path.join(root, 'cmd-bin');
  const batDir = path.join(root, 'bat-bin');
  const mixedDir = path.join(root, 'mixed-bin');
  const comDir = path.join(root, 'com-bin');
  const dirCollision = path.join(root, 'dir-collision');

  writeFileEnsure(path.join(exeDir, 'uvx.exe'), 'MZ-fake-pe');
  // npm installs both extensionless bash shim `npx` and Windows batch shim `npx.cmd`
  writeFileEnsure(path.join(cmdDir, 'npx'), '#!/bin/sh\n');
  writeFileEnsure(path.join(cmdDir, 'npx.cmd'), '@echo off\r\n');
  writeFileEnsure(path.join(cmdDir, 'uvx.cmd'), '@echo off\r\n');
  writeFileEnsure(path.join(batDir, 'uvx.bat'), '@echo off\r\n');
  writeFileEnsure(path.join(mixedDir, 'uvx.exe'), 'MZ-fake-pe');
  writeFileEnsure(path.join(mixedDir, 'uvx.cmd'), '@echo off\r\n');
  writeFileEnsure(path.join(comDir, 'uvx.com'), 'fake-com');
  fs.mkdirSync(path.join(dirCollision, 'uvx.exe'), { recursive: true });

  // Native .exe and .com
  const uvxExe = resolveWindowsMcpRunner('uvx', { pathEnv: exeDir });
  assert.equal(uvxExe.kind, 'native');
  assert.equal(uvxExe.ext, '.exe');
  assert.equal(uvxExe.path, path.join(exeDir, 'uvx.exe'));

  const uvxCom = resolveWindowsMcpRunner('UVX', { pathEnv: comDir });
  assert.equal(uvxCom.kind, 'native');
  assert.equal(uvxCom.ext, '.com');

  // Batch shims (.cmd / .bat) and extensionless POSIX shim ignored
  const npxCmd = resolveWindowsMcpRunner('npx', { pathEnv: cmdDir });
  assert.equal(npxCmd.kind, 'batch');
  assert.equal(npxCmd.ext, '.cmd');
  assert.equal(npxCmd.path, path.join(cmdDir, 'npx.cmd'));

  const uvxCmd = resolveWindowsMcpRunner('uvx', { pathEnv: cmdDir });
  assert.equal(uvxCmd.kind, 'batch');
  assert.equal(uvxCmd.ext, '.cmd');

  const uvxBat = resolveWindowsMcpRunner('uvx', { pathEnv: batDir });
  assert.equal(uvxBat.kind, 'batch');
  assert.equal(uvxBat.ext, '.bat');

  // PATHEXT ordering within same directory
  const defaultOrder = resolveWindowsMcpRunner('uvx', {
    env: { Path: mixedDir, PathExt: '.COM;.EXE;.BAT;.CMD' },
  });
  assert.equal(defaultOrder.kind, 'native');
  assert.equal(defaultOrder.ext, '.exe');

  const cmdFirstOrder = resolveWindowsMcpRunner('uvx', {
    env: { Path: mixedDir, PathExt: '.CMD;.EXE' },
  });
  assert.equal(cmdFirstOrder.kind, 'batch');
  assert.equal(cmdFirstOrder.ext, '.cmd');

  // PATH directory precedence (first dir wins)
  const cmdDirFirst = resolveWindowsMcpRunner('uvx', { pathEnv: `${cmdDir};${exeDir}` });
  assert.equal(cmdDirFirst.kind, 'batch');
  const exeDirFirst = resolveWindowsMcpRunner('uvx', { pathEnv: `${exeDir};${cmdDir}` });
  assert.equal(exeDirFirst.kind, 'native');

  // Directory named uvx.exe is ignored, relative PATH entries are skipped, empty env is unresolved
  assert.equal(resolveWindowsMcpRunner('uvx', { pathEnv: dirCollision }).kind, 'unresolved');
  assert.equal(resolveWindowsMcpRunner('uvx', { pathEnv: '.;relative\\bin' }).kind, 'unresolved');
  assert.equal(resolveWindowsMcpRunner('uvx', { env: {} }).kind, 'unresolved');

  // Windows drive-letter paths with mock fsOps (works identically on macOS/Linux/WSL/Windows)
  const fakeWinFiles = new Set(['c:\\tools\\uvx.exe', 'c:\\program files\\nodejs\\npx.cmd']);
  const mockFs = {
    statSync(p) {
      if (fakeWinFiles.has(String(p).toLowerCase())) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  };
  const winMockUvx = resolveWindowsMcpRunner('uvx', {
    env: { Path: 'C:\\Tools;C:\\Program Files\\nodejs', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    fsOps: mockFs,
  });
  assert.deepEqual(winMockUvx, { kind: 'native', path: 'C:\\Tools\\uvx.exe', ext: '.exe' });

  const winMockNpx = resolveWindowsMcpRunner('npx', {
    env: { Path: 'C:\\Tools;C:\\Program Files\\nodejs', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    fsOps: mockFs,
  });
  assert.deepEqual(winMockNpx, { kind: 'batch', path: 'C:\\Program Files\\nodejs\\npx.cmd', ext: '.cmd' });

  // Injectable resolveWindowsCommand override (including CWD-shadow block and bare fallback)
  assert.deepEqual(
    resolveWindowsMcpRunner('uvx', {
      resolveWindowsCommand: () => ({ path: 'C:\\Tools\\uvx.exe', isBatch: false }),
    }),
    { kind: 'native', path: 'C:\\Tools\\uvx.exe', ext: '.exe' }
  );
  assert.deepEqual(
    resolveWindowsMcpRunner('uvx', {
      resolveWindowsCommand: () => ({ path: 'uvx', isBatch: false }),
    }),
    { kind: 'unresolved', path: null, ext: null }
  );
  assert.deepEqual(
    resolveWindowsMcpRunner('uvx', {
      resolveWindowsCommand: () => ({ path: null, isBatch: false, blockedCwdShadow: true }),
    }),
    { kind: 'unresolved', path: null, ext: null }
  );
});

test('#906 collectWindowsMcpIssues & runDoctorDiagnostics skip bare uvx when uvx resolves to native .exe, keep flagging .cmd/.bat shims', (t) => {
  const root = makeTempDir('hm-906-doctor-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'work');
  const binNativeUvxBatchNpx = path.join(root, 'bin-native-uvx');
  const binBatchUvx = path.join(root, 'bin-batch-uvx');
  const binBatUvx = path.join(root, 'bin-bat-uvx');

  writeFileEnsure(path.join(binNativeUvxBatchNpx, 'uvx.exe'), 'MZ-fake-pe');
  writeFileEnsure(path.join(binNativeUvxBatchNpx, 'npx.cmd'), '@echo off\r\n');
  writeFileEnsure(path.join(binBatchUvx, 'uvx.cmd'), '@echo off\r\n');
  writeFileEnsure(path.join(binBatUvx, 'uvx.bat'), '@echo off\r\n');

  const claudeCfg = path.join(homeDir, '.claude.json');
  writeFileEnsure(
    claudeCfg,
    JSON.stringify({
      mcpServers: {
        serena: { command: 'uvx', args: ['--from', 'serena', 'serena-mcp'] },
        context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
      },
    })
  );
  const codexToml = path.join(homeDir, '.codex', 'config.toml');
  writeFileEnsure(
    codexToml,
    ['[mcp_servers.codexUvx]', 'command = "uvx"', 'args = ["mcp-server"]', ''].join('\n')
  );
  const opencodeCfg = path.join(cwd, 'opencode.json');
  writeFileEnsure(
    opencodeCfg,
    JSON.stringify({
      mcp: {
        ocUvx: { command: ['uvx', 'mcp-tool'] },
      },
    })
  );

  // (a) + (b): uvx -> uvx.exe (NOT flagged) while npx -> npx.cmd (flagged)
  const mixedRes = collectWindowsMcpIssues(
    { mcpServers: [] },
    { platform: 'win32', homeDir, cwd, pathEnv: binNativeUvxBatchNpx }
  );
  const mixedWarns = mixedRes.items.filter((it) => it.winMcpIssue === 'bare-runner');
  assert.equal(mixedWarns.length, 1, `Expected only npx.cmd warning, got: ${mixedWarns.map((w) => w.title).join(', ')}`);
  assert.equal(mixedWarns[0].runner, 'npx');
  assert.equal(mixedWarns[0].resolvedRunnerKind, 'batch');
  assert.equal(mixedWarns[0].resolvedRunnerExt, '.cmd');
  assert.ok(mixedWarns[0].title.includes('context7'));
  assert.equal(mixedWarns.some((it) => it.title.includes('serena') || it.title.includes('codexUvx') || it.title.includes('ocUvx')), false);

  // End-to-end runDoctorDiagnostics forwards pathEnv/env/pathExt to Windows MCP check
  const diag = runDoctorDiagnostics({
    platform: 'win32',
    homeDir,
    cwd,
    pathEnv: binNativeUvxBatchNpx,
    ecosystem: { mcpServers: [] },
  });
  const diagBare = diag.items.filter((it) => it.winMcpIssue === 'bare-runner');
  assert.equal(diagBare.length, 1);
  assert.equal(diagBare[0].runner, 'npx');

  // (c): bare uvx resolving to uvx.cmd -> warning fires
  const uvxCmdRes = checkEcosystemHealth(
    {
      mcpServers: [
        { name: 'serena', source: 'Claude Code', harnessId: 'claude', transport: 'stdio', command: 'uvx', enabled: true },
      ],
    },
    { platform: 'win32', pathEnv: binBatchUvx }
  );
  const uvxCmdWarn = uvxCmdRes.items.find((it) => it.winMcpIssue === 'bare-runner');
  assert.ok(uvxCmdWarn, 'Expected bare-runner warning when uvx resolves to uvx.cmd');
  assert.equal(uvxCmdWarn.runner, 'uvx');
  assert.equal(uvxCmdWarn.resolvedRunnerKind, 'batch');
  assert.equal(uvxCmdWarn.resolvedRunnerExt, '.cmd');
  assert.match(uvxCmdWarn.detail, /uvx\.cmd/i);

  // (c2): bare uvx resolving to uvx.bat -> warning fires
  const uvxBatRes = checkEcosystemHealth(
    {
      mcpServers: [
        { name: 'serena', source: 'Claude Code', harnessId: 'claude', transport: 'stdio', command: 'uvx', enabled: true },
      ],
    },
    { platform: 'win32', pathEnv: binBatUvx }
  );
  const uvxBatWarn = uvxBatRes.items.find((it) => it.winMcpIssue === 'bare-runner');
  assert.ok(uvxBatWarn, 'Expected bare-runner warning when uvx resolves to uvx.bat');
  assert.equal(uvxBatWarn.resolvedRunnerKind, 'batch');
  assert.equal(uvxBatWarn.resolvedRunnerExt, '.bat');

  // Non-Windows platforms never emit Windows bare-runner warnings
  for (const plat of ['darwin', 'linux']) {
    const nonWin = collectWindowsMcpIssues({ mcpServers: [] }, { platform: plat, homeDir, cwd, pathEnv: binBatchUvx });
    assert.equal(nonWin.items.length, 0);
  }
});

test('#906 bare-runner fixer never wraps native .exe runners in cmd /c across JSON, JSONC array, and Codex TOML', async (t) => {
  const root = makeTempDir('hm-906-fixer-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const binDir = path.join(root, 'bin');
  const batchUvxDir = path.join(root, 'batch-uvx');
  writeFileEnsure(path.join(binDir, 'uvx.exe'), 'MZ-fake-pe');
  writeFileEnsure(path.join(binDir, 'npx.cmd'), '@echo off\r\n');
  writeFileEnsure(path.join(batchUvxDir, 'uvx.cmd'), '@echo off\r\n');

  // 1. JSON with bare uvx resolving to uvx.exe -> planDoctorFix skips, never rewrites to cmd /c
  const uvxJsonPath = path.join(root, 'uvx-only.json');
  const origUvxJson =
    JSON.stringify({ mcpServers: { serena: { command: 'uvx', args: ['--from', 'serena', 'serena-mcp'] } } }, null, 2) + '\n';
  writeFileEnsure(uvxJsonPath, origUvxJson);

  const uvxItem = {
    key: 'mcp-win-runner:claude:serena',
    kind: 'mcp-windows',
    path: uvxJsonPath,
    winMcpIssue: 'bare-runner',
    runner: 'uvx',
    mcp: { name: 'serena', configPath: uvxJsonPath },
  };
  const uvxPlan = await planDoctorFix(uvxItem, { homeDir: root, platform: 'win32', pathEnv: binDir });
  assert.equal(uvxPlan.ok, true);
  assert.equal(uvxPlan.status, 'skipped');
  assert.match(uvxPlan.reason || '', /native Windows executable/i);
  assert.equal(fs.readFileSync(uvxJsonPath, 'utf8'), origUvxJson);

  // 2. OpenCode JSONC array command with native uvx.exe -> skipped
  const ocPath = path.join(root, 'opencode.jsonc');
  const origOc = '{\n  // comment\n  "mcp": { "serena": { "command": ["uvx", "serena-mcp"] } }\n}\n';
  writeFileEnsure(ocPath, origOc);
  const ocPlan = await planDoctorFix(
    {
      key: 'mcp-win-runner:opencode:serena',
      kind: 'mcp-windows',
      path: ocPath,
      winMcpIssue: 'bare-runner',
      runner: 'uvx',
      mcp: { name: 'serena', configPath: ocPath },
    },
    { homeDir: root, platform: 'win32', env: { PATH: binDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' } }
  );
  assert.equal(ocPlan.ok, true);
  assert.equal(ocPlan.status, 'skipped');
  assert.equal(fs.readFileSync(ocPath, 'utf8'), origOc);

  // 3. Codex TOML with native uvx.exe -> skipped, while TOML backslash + native uvx.exe fixes ONLY the backslash
  const tomlPath = path.join(root, 'config.toml');
  const origToml = [
    '[mcp_servers.serena]',
    'command = "uvx"',
    'args = ["--from", "serena", "serena-mcp"]',
    'cwd = "C:\\Users\\demo\\repo"',
    '',
  ].join('\n');
  writeFileEnsure(tomlPath, origToml);

  const tomlUvxOnlyPlan = await planDoctorFix(
    {
      key: 'mcp-win-runner:codex:serena',
      kind: 'mcp-windows',
      path: tomlPath,
      winMcpIssue: 'bare-runner',
      runner: 'uvx',
      mcp: { name: 'serena', configPath: tomlPath },
    },
    { homeDir: root, platform: 'win32', pathEnv: binDir }
  );
  assert.equal(tomlUvxOnlyPlan.ok, true);
  assert.equal(tomlUvxOnlyPlan.status, 'skipped');

  const combinedTomlPlans = await planDoctorFixes(
    {
      items: [
        {
          key: `config-syntax-warn:codex:${tomlPath}`,
          kind: 'config-syntax',
          path: tomlPath,
          configResult: { format: 'toml', warnings: [{ message: 'unescaped windows backslash' }] },
        },
        {
          key: 'mcp-win-runner:codex:serena',
          kind: 'mcp-windows',
          path: tomlPath,
          winMcpIssue: 'bare-runner',
          runner: 'uvx',
          mcp: { name: 'serena', configPath: tomlPath },
        },
      ],
    },
    { homeDir: root, platform: 'win32', pathEnv: binDir }
  );
  assert.equal(combinedTomlPlans.planned.length, 1);
  assert.equal(combinedTomlPlans.planned[0].status, 'planned');
  assert.ok(combinedTomlPlans.planned[0].afterText.includes('command = "uvx"'), 'native uvx.exe must remain unwrapped');
  assert.ok(combinedTomlPlans.planned[0].afterText.includes('cwd = "C:\\\\Users\\\\demo\\\\repo"'), 'backslash fix must still apply');

  // 4. Mixed JSON file: serena (uvx.exe -> skipped) + context7 (npx.cmd -> wrapped in cmd /c)
  const mixedPath = path.join(root, 'mixed.json');
  writeFileEnsure(
    mixedPath,
    JSON.stringify(
      {
        mcpServers: {
          serena: { command: 'uvx', args: ['serena-mcp'] },
          context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] },
        },
      },
      null,
      2
    ) + '\n'
  );
  const mixedPlans = await planDoctorFixes(
    {
      items: [
        {
          key: 'mcp-win-runner:claude:serena',
          kind: 'mcp-windows',
          path: mixedPath,
          winMcpIssue: 'bare-runner',
          runner: 'uvx',
          mcp: { name: 'serena', configPath: mixedPath },
        },
        {
          key: 'mcp-win-runner:claude:context7',
          kind: 'mcp-windows',
          path: mixedPath,
          winMcpIssue: 'bare-runner',
          runner: 'npx',
          mcp: { name: 'context7', configPath: mixedPath },
        },
      ],
    },
    { homeDir: root, platform: 'win32', pathEnv: binDir }
  );
  assert.equal(mixedPlans.planned.length, 1);
  assert.equal(mixedPlans.planned[0].status, 'planned');
  assert.ok(mixedPlans.planned[0].warnings?.some((w) => /serena/i.test(w)));

  const applied = await applyDoctorFix(mixedPlans.planned[0], {
    homeDir: root,
    platform: 'win32',
    createBackup: (_act, paths) => ({ ok: true, snapshot: { id: 'snap-906-1', entries: paths.map((p) => ({ kind: 'file', path: p })) } }),
  });
  assert.equal(applied.ok, true, applied.error || '');
  const afterMixed = JSON.parse(fs.readFileSync(mixedPath, 'utf8'));
  assert.equal(afterMixed.mcpServers.serena.command, 'uvx');
  assert.deepEqual(afterMixed.mcpServers.serena.args, ['serena-mcp']);
  assert.equal(afterMixed.mcpServers.context7.command, 'cmd');
  assert.deepEqual(afterMixed.mcpServers.context7.args, ['/c', 'npx', '-y', '@upstash/context7-mcp']);

  // 5. Bare uvx resolving to uvx.cmd shim -> cmd /c fix still plans and applies
  const shimUvxPath = path.join(root, 'uvx-shim.json');
  writeFileEnsure(
    shimUvxPath,
    JSON.stringify({ mcpServers: { serena: { command: 'uvx', args: ['serena-mcp'] } } }, null, 2) + '\n'
  );
  const shimPlan = await planDoctorFix(
    {
      key: 'mcp-win-runner:claude:serena',
      kind: 'mcp-windows',
      path: shimUvxPath,
      winMcpIssue: 'bare-runner',
      runner: 'uvx',
      mcp: { name: 'serena', configPath: shimUvxPath },
    },
    { homeDir: root, platform: 'win32', pathEnv: batchUvxDir }
  );
  assert.equal(shimPlan.ok, true);
  assert.equal(shimPlan.status, 'planned');
  const shimApplied = await applyDoctorFix(shimPlan, {
    homeDir: root,
    platform: 'win32',
    createBackup: (_act, paths) => ({ ok: true, snapshot: { id: 'snap-906-2', entries: paths.map((p) => ({ kind: 'file', path: p })) } }),
  });
  assert.equal(shimApplied.ok, true, shimApplied.error || '');
  const afterShim = JSON.parse(fs.readFileSync(shimUvxPath, 'utf8'));
  assert.equal(afterShim.mcpServers.serena.command, 'cmd');
  assert.deepEqual(afterShim.mcpServers.serena.args, ['/c', 'uvx', 'serena-mcp']);

  // 6. Direct text rewriters honor explicit pathEnv/env guard while staying pure when omitted
  const directJson = rewriteBareWinMcpInJsonText(origUvxJson, { serverName: 'serena', runner: 'uvx', pathEnv: binDir });
  assert.equal(directJson.changed, false);
  assert.deepEqual(directJson.skippedNativeRunners, ['serena']);

  const directToml = rewriteBareWinMcpInTomlText(origToml, { serverName: 'serena', runner: 'uvx', pathEnv: binDir });
  assert.equal(directToml.changed, false);
  assert.deepEqual(directToml.skippedNativeRunners, ['serena']);
});
});

describe('doctor-win-node-manager-parity-1074', () => {
const runDoctorDiagnostics = runDoctorDiagnostics__2;

// #1074: Deterministic Windows WinGet vs official-installer Node.js classification and
// parity between `hm doctor --json` and `hm doctor --report`.

const BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const NOW = Date.parse('2026-12-15T12:00:00Z');
const LTS = {
  status: 'cached',
  fetchedAt: '2026-12-15T00:00:00.000Z',
  activeLts: { version: '26.15.0', major: 26, codename: 'Lithium', date: '2026-12-07' },
  latestByMajor: { 22: '22.21.0', 24: '24.12.0', 26: '26.15.0' },
};
const WIN_PF_NODE = 'C:\\Program Files\\nodejs\\node.exe';
const WIN_ENV = {
  ProgramFiles: 'C:\\Program Files',
  USERPROFILE: 'C:\\Users\\dev',
  LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
};
const NODE_SPEC = {
  id: 'util-node',
  name: 'Node.js',
  checkCmd: 'node',
  installWin: {
    cmd: 'winget',
    args: ['install', '--id', 'OpenJS.NodeJS.LTS', '-e'],
    label: 'winget install --id OpenJS.NodeJS.LTS -e',
  },
};

const WINGET_NODE_CURRENT_STDOUT = [
  'Name    Id            Version Available Source',
  '----------------------------------------------',
  'Node.js OpenJS.NodeJS 26.12.1 26.15.0   winget',
  '',
].join('\r\n');

const WINGET_NODE_LTS_STDOUT = [
  'Name            Id                Version Available Source',
  '----------------------------------------------------------',
  'Node.js (LTS)   OpenJS.NodeJS.LTS 26.12.1 26.15.0   winget',
  '',
].join('\r\n');

const WINGET_NOT_FOUND_STDOUT = 'No installed package found matching input criteria.\r\n';
const WINGET_MSSTORE_AGREEMENT_STDERR =
  "The `msstore` source requires that you view the following agreements before using.\r\nFailed when searching source: msstore\r\n";

function tmpDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1074-')));
  t.after(() => rmTemp(dir));
  return dir;
}

function runDoctorPair(nodeRuntime) {
  const diag = runDoctorDiagnostics({
    harnesses: [],
    configFiles: [],
    pathEnv: '',
    pathExt: '',
    env: WIN_ENV,
    platform: 'win32',
    homeDir: 'C:\\Users\\dev',
    cwd: null,
    nodeRuntime,
    pinnedSkillOverrides: [],
  });
  const jsonPayload = buildDoctorJsonPayload(diag);
  const reportMd = buildDoctorReport({
    appVersion: '2.16.0',
    platform: 'win32',
    arch: 'arm64',
    nodeVersion: `v${nodeRuntime.version}`,
    homeDir: 'C:\\Users\\dev',
    harnesses: [],
    diagnostics: diag,
  });
  const jsonNodeItem = jsonPayload.items.find((it) => it.kind === 'node-outdated' || it.kind === 'node-eol');
  return { diag, jsonPayload, jsonNodeItem, reportMd };
}

test('#1074: Windows WinGet OpenJS.NodeJS vs OpenJS.NodeJS.LTS vs official parity between doctor --json and --report', async (t) => {
  const cacheDir = tmpDir(t);
  const baseOpts = {
    nodeVersion: '26.12.1',
    execPath: WIN_PF_NODE,
    platform: 'win32',
    env: WIN_ENV,
    homedir: 'C:\\Users\\dev',
    localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
    realpathSync: null,
    existsSync: () => false,
    readdirSync: () => [],
    cacheDir,
    ltsInfo: Promise.resolve(LTS),
    offline: false,
    now: NOW,
  };

  // 1. WinGet Current channel (OpenJS.NodeJS)
  const currentRt = await resolveNodeRuntime({
    ...baseOpts,
    runCapture: async (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS'
        ? { ok: true, code: 0, stdout: WINGET_NODE_CURRENT_STDOUT, stderr: '' }
        : { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' },
  });
  const currentPair = runDoctorPair(currentRt);
  assert.equal(currentPair.jsonPayload.nodeRuntime.manager.id, 'winget');
  assert.equal(currentPair.jsonPayload.nodeRuntime.manager.packageName, 'OpenJS.NodeJS');
  assert.equal(currentPair.jsonNodeItem.subtitle, 'WinGet');
  assert.equal(currentPair.jsonNodeItem.nodeUpgrade.managerId, 'winget');
  assert.equal(currentPair.jsonNodeItem.nodeUpgrade.auto, false);
  assert.deepEqual(currentPair.jsonNodeItem.nodeUpgrade.commands, [
    'winget uninstall --id OpenJS.NodeJS -e',
    'winget install --id OpenJS.NodeJS.LTS -e',
  ]);
  assert.ok(
    currentPair.jsonNodeItem.detail.includes(
      'Upgrade with WinGet: `winget uninstall --id OpenJS.NodeJS -e && winget install --id OpenJS.NodeJS.LTS -e`'
    )
  );
  assert.ok(
    currentPair.reportMd.includes(
      'Upgrade with WinGet: `winget uninstall --id OpenJS.NodeJS -e && winget install --id OpenJS.NodeJS.LTS -e`'
    )
  );

  // 2. WinGet LTS channel (OpenJS.NodeJS.LTS)
  const ltsRt = await resolveNodeRuntime({
    ...baseOpts,
    runCapture: async (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS.LTS'
        ? { ok: true, code: 0, stdout: WINGET_NODE_LTS_STDOUT, stderr: '' }
        : { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' },
  });
  const ltsPair = runDoctorPair(ltsRt);
  assert.equal(ltsPair.jsonPayload.nodeRuntime.manager.id, 'winget');
  assert.equal(ltsPair.jsonPayload.nodeRuntime.manager.packageName, 'OpenJS.NodeJS.LTS');
  assert.equal(ltsPair.jsonNodeItem.subtitle, 'WinGet');
  assert.equal(ltsPair.jsonNodeItem.nodeUpgrade.managerId, 'winget');
  assert.equal(ltsPair.jsonNodeItem.nodeUpgrade.auto, true);
  assert.deepEqual(ltsPair.jsonNodeItem.nodeUpgrade.commands, ['winget upgrade --id OpenJS.NodeJS.LTS -e']);
  assert.ok(ltsPair.jsonNodeItem.detail.includes('Upgrade with WinGet: `winget upgrade --id OpenJS.NodeJS.LTS -e`'));
  assert.ok(ltsPair.reportMd.includes('Upgrade with WinGet: `winget upgrade --id OpenJS.NodeJS.LTS -e`'));

  // 3. Official installer (WinGet confirms neither package is installed)
  const officialRt = await resolveNodeRuntime({
    ...baseOpts,
    runCapture: async () => ({ ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' }),
  });
  const officialPair = runDoctorPair(officialRt);
  assert.equal(officialPair.jsonPayload.nodeRuntime.manager.id, 'official');
  assert.equal(officialPair.jsonPayload.nodeRuntime.manager.packageName, null);
  assert.equal(officialPair.jsonPayload.nodeRuntime.manager.wingetProbe, undefined);
  assert.equal(officialPair.jsonNodeItem.subtitle, 'official installer');
  assert.equal(officialPair.jsonNodeItem.nodeUpgrade.managerId, 'official');
  assert.equal(officialPair.jsonNodeItem.nodeUpgrade.auto, false);
  assert.deepEqual(officialPair.jsonNodeItem.nodeUpgrade.commands, []);
  assert.doesNotMatch(officialPair.jsonNodeItem.detail, /Upgrade with official installer:/);
  assert.doesNotMatch(officialPair.jsonNodeItem.detail, /winget upgrade --id OpenJS\.NodeJS\.LTS -e/);
  assert.doesNotMatch(officialPair.reportMd, /Upgrade with official installer:/);
  assert.doesNotMatch(officialPair.reportMd, /winget upgrade --id OpenJS\.NodeJS\.LTS -e/);
  assert.match(officialPair.jsonNodeItem.detail, /Download the LTS installer from https:\/\/nodejs\.org\/en\/download/);
  assert.match(officialPair.reportMd, /Download the LTS installer from https:\/\/nodejs\.org\/en\/download/);
});

test('#1074: inconclusive/ambiguous/offline WinGet fallback signals explicitly and never recommends no-op winget LTS upgrade', async (t) => {
  const cacheDir = tmpDir(t);
  const baseOpts = {
    nodeVersion: '26.12.1',
    execPath: WIN_PF_NODE,
    platform: 'win32',
    env: WIN_ENV,
    homedir: 'C:\\Users\\dev',
    localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
    realpathSync: null,
    existsSync: () => false,
    readdirSync: () => [],
    cacheDir,
    ltsInfo: Promise.resolve(LTS),
    now: NOW,
  };

  // Inconclusive probe (both initial and --source winget retry time out)
  const inconclusiveRt = await resolveNodeRuntime({
    ...baseOpts,
    offline: false,
    runCapture: async () => ({ ok: false, timedOut: true, stdout: '', stderr: '' }),
  });
  const inconclusivePair = runDoctorPair(inconclusiveRt);
  assert.equal(inconclusiveRt.manager.id, 'official');
  assert.equal(inconclusiveRt.manager.wingetProbe, 'inconclusive');
  assert.deepEqual(inconclusivePair.jsonNodeItem.nodeUpgrade.commands, []);
  assert.doesNotMatch(inconclusivePair.jsonNodeItem.detail, /Upgrade with official installer:/);
  assert.doesNotMatch(inconclusivePair.jsonNodeItem.detail, /winget upgrade --id OpenJS\.NodeJS\.LTS -e/);
  assert.match(inconclusivePair.jsonNodeItem.detail, /WinGet ownership could not be verified automatically/);
  assert.match(inconclusivePair.jsonNodeItem.detail, /winget list --id OpenJS\.NodeJS/);
  assert.match(inconclusivePair.reportMd, /WinGet ownership could not be verified automatically/);
  assert.doesNotMatch(inconclusivePair.reportMd, /winget upgrade --id OpenJS\.NodeJS\.LTS -e/);

  // Ambiguous coexistence (both OpenJS.NodeJS.LTS and OpenJS.NodeJS installed)
  const ambiguousRt = await resolveNodeRuntime({
    ...baseOpts,
    offline: false,
    runCapture: async (_cmd, args) => ({
      ok: true,
      code: 0,
      stdout: args[2] === 'OpenJS.NodeJS.LTS' ? WINGET_NODE_LTS_STDOUT : WINGET_NODE_CURRENT_STDOUT,
      stderr: '',
    }),
  });
  const ambiguousPair = runDoctorPair(ambiguousRt);
  assert.equal(ambiguousRt.manager.id, 'official');
  assert.equal(ambiguousRt.manager.wingetProbe, 'ambiguous');
  assert.deepEqual(ambiguousPair.jsonNodeItem.nodeUpgrade.commands, []);
  assert.match(ambiguousPair.jsonNodeItem.detail, /Multiple Windows Node\.js installs or WinGet channels/);
  assert.match(ambiguousPair.reportMd, /Multiple Windows Node\.js installs or WinGet channels/);
  assert.doesNotMatch(ambiguousPair.reportMd, /winget upgrade --id OpenJS\.NodeJS\.LTS -e/);

  // Offline mode skips WinGet probe and coexistence FS checks and signals offline fallback
  let fsCheckedOffline = 0;
  const offlineRt = await resolveNodeRuntime({
    ...baseOpts,
    offline: true,
    existsSync: () => {
      fsCheckedOffline++;
      return false;
    },
    readdirSync: () => {
      fsCheckedOffline++;
      return [];
    },
    runCapture: async () => {
      throw new Error('must not run winget offline');
    },
  });
  assert.equal(offlineRt.manager.id, 'official');
  assert.equal(offlineRt.manager.wingetProbe, 'offline');
  assert.deepEqual(offlineRt.upgrade.commands, []);
  assert.ok(offlineRt.upgrade.notes.some((n) => /WinGet ownership could not be verified automatically/.test(n)));
  // Only Chocolatey check runs during classifyNodeManager; coexistence WinGet dir walk must not run offline.
  assert.equal(fsCheckedOffline, 2);

  // Disabled host discovery skips coexistence checks and reports skipped (not ambiguous)
  let readdirCalledSkipped = 0;
  const skippedRt = await resolveNodeRuntime({
    ...baseOpts,
    env: { ...WIN_ENV, HM_DISABLE_HOST_DISCOVERY: '1' },
    offline: false,
    readdirSync: () => {
      readdirCalledSkipped++;
      return ['OpenJS.NodeJS_1'];
    },
  });
  assert.equal(skippedRt.manager.id, 'official');
  assert.equal(skippedRt.manager.wingetProbe, 'skipped');
  assert.equal(readdirCalledSkipped, 0);
});

test('#1074: probeWingetNodePackage handles partial msstore failure, --source winget retry on source error or timeout, and adequate default timeout', async () => {
  // 1. Partial source failure (non-zero exit with valid table row for OpenJS.NodeJS)
  const partialRes = await probeWingetNodePackageDetailed({
    runCapture: async (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS'
        ? {
            ok: false,
            code: -1978335189,
            stdout: `${WINGET_MSSTORE_AGREEMENT_STDERR}${WINGET_NODE_CURRENT_STDOUT}`,
            stderr: '',
          }
        : { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' },
  });
  assert.deepEqual(partialRes, { packageId: 'OpenJS.NodeJS', status: 'owned' });

  // 2. msstore agreement failure retries with --source winget (never passes --accept-*)
  const retryCalls = [];
  const retryId = await probeWingetNodePackage({
    runCapture: async (_cmd, args) => {
      retryCalls.push(args);
      if (!args.includes('--source')) {
        return { ok: false, code: -1978335167, stdout: '', stderr: WINGET_MSSTORE_AGREEMENT_STDERR };
      }
      return args[2] === 'OpenJS.NodeJS'
        ? { ok: true, code: 0, stdout: WINGET_NODE_CURRENT_STDOUT, stderr: '' }
        : { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' };
    },
  });
  assert.equal(retryId, 'OpenJS.NodeJS');
  assert.ok(retryCalls.every((a) => !a.some((tok) => /accept/i.test(tok))), 'never accepts WinGet agreements');
  assert.ok(retryCalls.some((a) => a.includes('--source') && a.includes('winget')));

  // 3. Default all-sources timeout retries with --source winget within default 12s per-probe / 15s scan budget
  //    (6s first + 6s retry), and once --source winget succeeds, subsequent IDs go straight to --source winget.
  let clock = 1000;
  const timeoutBudgets = [];
  const timeoutRetry = await probeWingetNodeOwnerAsync({
    now: () => clock,
    runCapture: async (_cmd, args, opts) => {
      timeoutBudgets.push({ id: args[2], hasSource: args.includes('--source'), timeoutMs: opts.timeoutMs });
      if (!args.includes('--source')) {
        clock += 4000;
        return { ok: false, timedOut: true, stdout: '', stderr: '' };
      }
      clock += 1000;
      return args[2] === 'OpenJS.NodeJS'
        ? { ok: true, code: 0, stdout: WINGET_NODE_CURRENT_STDOUT, stderr: '' }
        : { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' };
    },
  });
  assert.deepEqual(timeoutRetry, { packageId: 'OpenJS.NodeJS', status: 'owned' });
  assert.deepEqual(timeoutBudgets, [
    { id: 'OpenJS.NodeJS.LTS', hasSource: false, timeoutMs: 4000 },
    { id: 'OpenJS.NodeJS.LTS', hasSource: true, timeoutMs: 4000 },
    { id: 'OpenJS.NodeJS', hasSource: true, timeoutMs: 5000 },
  ]);
});

test('#1074: unresponsive WinGet circuit breaker and scan budget cap slow multi-utility scans cleanly', async () => {
  const mkRow = (id, exeName) => ({
    id,
    installed: true,
    version: '1.0.0',
    activePath: `C:\\Program Files\\${id}\\${exeName}`,
    activeDir: `C:\\Program Files\\${id}`,
    source: 'PATH',
  });
  const mkSpec = (id, wingetId) => ({
    id,
    name: id,
    checkCmd: id,
    installWin: {
      cmd: 'winget',
      args: ['install', '--id', wingetId, '-e'],
      label: `winget install --id ${wingetId} -e`,
    },
  });

  // 1. When both default and --source winget time out, the per-scan circuit breaker trips and
  //    prevents later utility groups and shared Node probes from spawning doomed winget processes.
  const sharedCache = new Map();
  let hungClock = 1000;
  const hungCalls = [];
  const rows = [
    mkRow('util-a', 'a.exe'),
    mkRow('util-b', 'b.exe'),
    mkRow('util-c', 'c.exe'),
    mkRow('util-d', 'd.exe'),
  ];
  const specs = [
    mkSpec('util-a', 'Vendor.ToolA'),
    mkSpec('util-b', 'Vendor.ToolB'),
    mkSpec('util-c', 'Vendor.ToolC'),
    mkSpec('util-d', 'Vendor.ToolD'),
  ];
  await refineWingetUtilityOwnershipAsync(rows, specs, {
    platform: 'win32',
    env: WIN_ENV,
    homeDir: 'C:\\Users\\dev',
    localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
    realpathSync: null,
    offline: false,
    budgetMs: 60000,
    wingetProbeCache: sharedCache,
    now: () => hungClock,
    runCapture: async (_cmd, args) => {
      hungCalls.push({ id: args[2], hasSource: args.includes('--source') });
      hungClock += 6000;
      return { ok: false, timedOut: true, stdout: '', stderr: '' };
    },
  });
  // Only the initial concurrent wave (at most 2 groups) can spawn before unresponsive short-circuits the rest
  // even though ample budgetMs (60s) remains.
  assert.ok(hungCalls.some((c) => c.hasSource), 'expected a --source winget retry before tripping circuit breaker');
  const probedIds = new Set(hungCalls.map((c) => c.id));
  assert.ok(probedIds.size <= 2, `expected circuit breaker to skip remaining utility groups, probed: ${[...probedIds]}`);
  // A subsequent Node probe sharing the same scan cache must also short-circuit with zero spawns.
  const callsBeforeNode = hungCalls.length;
  const nodeAfterHung = await probeWingetNodeOwnerAsync({
    budgetMs: 60000,
    wingetProbeCache: sharedCache,
    now: () => hungClock,
    runCapture: async () => {
      hungCalls.push({ id: 'unexpected', hasSource: false });
      return { ok: false, timedOut: true, stdout: '', stderr: '' };
    },
  });
  assert.deepEqual(nodeAfterHung, { packageId: null, status: 'inconclusive' });
  assert.equal(hungCalls.length, callsBeforeNode, 'shared unresponsive scan state must not spawn more winget probes');

  // 2. Explicit scan budgetMs stops probing once exhausted without poisoning later scans.
  let budgetClock = 1000;
  const budgetCalls = [];
  const budgetRows = [mkRow('util-a', 'a.exe'), mkRow('util-b', 'b.exe'), mkRow('util-c', 'c.exe')];
  await refineWingetUtilityOwnershipAsync(budgetRows, specs.slice(0, 3), {
    platform: 'win32',
    env: WIN_ENV,
    homeDir: 'C:\\Users\\dev',
    localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
    realpathSync: null,
    offline: false,
    budgetMs: 5000,
    now: () => budgetClock,
    runCapture: async (_cmd, args) => {
      budgetCalls.push(args[2]);
      budgetClock += 5000;
      return { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' };
    },
  });
  assert.ok(budgetCalls.length <= 2, `expected budgetMs to halt remaining probes, got ${budgetCalls.length}`);
});

test('#1074: shared wingetProbeCache deduplicates concurrent resolveNodeRuntime and refineWingetUtilityOwnershipAsync probes', async (t) => {
  const cacheDir = tmpDir(t);
  const wingetProbeCache = new Map();
  const spawnedIds = [];
  const runCapture = async (_cmd, args) => {
    spawnedIds.push(args[2]);
    // Yield so both concurrent callers overlap in-flight.
    await new Promise((resolve) => setTimeout(resolve, 15));
    return args[2] === 'OpenJS.NodeJS'
      ? { ok: true, code: 0, stdout: WINGET_NODE_CURRENT_STDOUT, stderr: '' }
      : { ok: false, code: -1978335212, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' };
  };
  const utilRow = {
    id: 'util-node',
    installed: true,
    version: '26.12.1',
    activePath: WIN_PF_NODE,
    activeDir: 'C:\\Program Files\\nodejs',
    source: 'official installer',
    nodeRuntime: { managerId: 'official', managerLabel: 'official installer' },
  };
  const [rt] = await Promise.all([
    resolveNodeRuntime({
      nodeVersion: '26.12.1',
      execPath: WIN_PF_NODE,
      platform: 'win32',
      env: WIN_ENV,
      homedir: 'C:\\Users\\dev',
      localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
      realpathSync: null,
      existsSync: () => false,
      readdirSync: () => [],
      cacheDir,
      ltsInfo: Promise.resolve(LTS),
      offline: false,
      wingetProbeCache,
      runCapture,
      now: NOW,
    }),
    refineWingetUtilityOwnershipAsync([utilRow], [NODE_SPEC], {
      platform: 'win32',
      env: WIN_ENV,
      homeDir: 'C:\\Users\\dev',
      localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
      realpathSync: null,
      existsSync: () => false,
      readdirSync: () => [],
      offline: false,
      wingetProbeCache,
      runCapture,
    }),
  ]);
  assert.deepEqual(spawnedIds, ['OpenJS.NodeJS.LTS', 'OpenJS.NodeJS'], 'each WinGet Node ID must be probed only once per scan');
  assert.equal(rt.manager.id, 'winget');
  assert.equal(rt.manager.packageName, 'OpenJS.NodeJS');
  assert.equal(utilRow.source, 'winget');
  assert.equal(utilRow.wingetPackageId, 'OpenJS.NodeJS');
});

test('#1074: non-Windows platforms remain unaffected and live CLI doctor --json / --report agree on Node.js finding', (t) => {
  // Cross-platform plan sanity: macOS official keeps installer download; Linux official keeps archive guidance.
  const macPlan = buildNodeUpgradePlan({ id: 'official' }, { ltsMajor: 26, platform: 'darwin' });
  assert.deepEqual(macPlan.commands, []);
  assert.match(macPlan.notes[0], /Download the LTS installer/);
  const linuxPlan = buildNodeUpgradePlan({ id: 'official', installStyle: 'archive' }, { ltsMajor: 26, platform: 'linux' });
  assert.deepEqual(linuxPlan.commands, []);
  assert.match(linuxPlan.notes[0], /Linux LTS binary archive/);

  // Back-to-back CLI parity on the current host with a future Active LTS in the offline cache.
  const root = tmpDir(t);
  const cacheDir = path.join(root, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(cacheDir, 'node-lts.json'),
    JSON.stringify({
      schemaVersion: 1,
      fetchedAt: new Date().toISOString(),
      activeLts: { version: '99.1.0', major: 99, codename: 'Future', date: '2026-12-10' },
      latestByMajor: { 99: '99.1.0' },
    })
  );
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    HM_CONFIG_DIR: path.join(root, 'config'),
    HM_CACHE_DIR: cacheDir,
    XDG_CONFIG_HOME: path.join(root, '.config'),
    XDG_CACHE_HOME: path.join(root, '.cache'),
    HM_OFFLINE: '1',
    NO_COLOR: '1',
    HM_NO_DEPRECATION: '1',
  };
  const jsonRes = spawnSync(process.execPath, [BIN, 'doctor', '--json'], { env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const reportRes = spawnSync(process.execPath, [BIN, 'doctor', '--report'], { env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(reportRes.status, 0, reportRes.stderr);

  const parsed = JSON.parse(jsonRes.stdout);
  const nodeItem = parsed.items.find((it) => it.kind === 'node-outdated' || it.kind === 'node-eol');
  assert.ok(nodeItem, 'expected a Node.js doctor item against Active LTS v99.1.0');
  assert.ok(reportRes.stdout.includes(nodeItem.title), 'doctor --report must include the same Node.js finding title');
  if (nodeItem.nodeUpgrade.commands.length > 0) {
    assert.ok(
      reportRes.stdout.includes(nodeItem.nodeUpgrade.commands.join(' && ')),
      'doctor --report must match doctor --json nodeUpgrade.commands'
    );
  }
  if (parsed.nodeRuntime.manager.id === 'official') {
    assert.deepEqual(nodeItem.nodeUpgrade.commands, []);
    assert.doesNotMatch(nodeItem.detail, /Upgrade with official installer:/);
    assert.doesNotMatch(reportRes.stdout, /Upgrade with official installer:/);
  }
});

test('#1074: terminateChildProcess unrefs killed child handles by default, including captureSubprocess timeouts', async () => {
  const makeFakeChild = () => {
    const state = { killed: 0, unreffed: 0, stdoutDestroyed: 0, stderrDestroyed: 0 };
    const child = {
      pid: 42424,
      exitCode: null,
      signalCode: null,
      on() {},
      kill() {
        state.killed += 1;
      },
      unref() {
        state.unreffed += 1;
      },
      stdout: {
        on() {},
        destroy() {
          state.stdoutDestroyed += 1;
        },
      },
      stderr: {
        on() {},
        destroy() {
          state.stderrDestroyed += 1;
        },
      },
    };
    return { child, state };
  };

  // Default async teardown unrefs the child handle so callers that settle without awaiting exit never stall CLI exit.
  const defaultCase = makeFakeChild();
  terminateChildProcess(defaultCase.child, { isWin: true, isRealSpawn: false });
  assert.equal(defaultCase.state.killed, 1);
  assert.equal(defaultCase.state.stdoutDestroyed, 1);
  assert.equal(defaultCase.state.stderrDestroyed, 1);
  assert.equal(defaultCase.state.unreffed, 1, 'timed-out child handle must be unreffed after async teardown');

  // captureSubprocess settles immediately on timeout without awaiting child exit, so its child handle is unreffed.
  const timeoutCase = makeFakeChild();
  const res = await captureSubprocess('winget', ['list'], {
    timeoutMs: 15,
    platform: 'win32',
    spawn: () => /** @type {any} */ (timeoutCase.child),
  });
  assert.equal(res.timedOut, true);
  assert.equal(timeoutCase.state.killed, 1);
  assert.equal(timeoutCase.state.unreffed, 1, 'timed-out captureSubprocess child handle must be unreffed');
});

test('#1074: MCP and LSP bounded exit waits stay alive after terminateChildProcess unrefs the child', () => {
  const liveProbesHref = JSON.stringify(new URL('../../src/live-probes.js', import.meta.url).href);
  const lspProbeHref = JSON.stringify(new URL('../../src/doctor/lsp-live-probe.js', import.meta.url).href);
  const script = `
import { EventEmitter } from 'node:events';
const { probeStdioMcpServer } = await import(${liveProbesHref});
const { probeLspServerLive } = await import(${lspProbeHref});

const makeHangingChild = () => {
  const ch = new EventEmitter();
  ch.pid = 42424;
  ch.exitCode = null;
  ch.signalCode = null;
  ch.stdin = Object.assign(new EventEmitter(), { writable: true, write() { return true; }, end() {}, destroy() {} });
  ch.stdout = Object.assign(new EventEmitter(), { destroy() {} });
  ch.stderr = Object.assign(new EventEmitter(), { destroy() {} });
  ch.kill = () => {};
  ch.unref = () => { ch.unreffed = true; };
  return ch;
};

let mcpChild;
const mcpAc = new AbortController();
const mcpRes = await probeStdioMcpServer(
  { name: 'hang-mcp', command: process.execPath, args: ['-v'], scope: 'global' },
  {
    offline: false,
    configOffline: false,
    signal: mcpAc.signal,
    spawnFn: () => {
      mcpChild = makeHangingChild();
      setTimeout(() => mcpAc.abort(), 10);
      return mcpChild;
    },
  }
);

let lspChild;
const lspAc = new AbortController();
const lspRes = await probeLspServerLive(
  { serverId: 'hang-lsp', command: process.execPath, args: ['-v'] },
  {
    offline: false,
    configOffline: false,
    signal: lspAc.signal,
    spawnFn: () => {
      lspChild = makeHangingChild();
      setTimeout(() => lspAc.abort(), 10);
      return lspChild;
    },
  }
);

process.stdout.write(JSON.stringify({
  mcpStatus: mcpRes.status,
  mcpUnreffed: Boolean(mcpChild?.unreffed),
  lspStatus: lspRes.status,
  lspUnreffed: Boolean(lspChild?.unreffed),
}));
`;
  const childEnv = { ...process.env };
  delete childEnv.HM_OFFLINE;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: childEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(run.status, 0, `standalone top-level await must settle cleanly (stderr: ${run.stderr})`);
  const parsed = JSON.parse(run.stdout);
  assert.deepEqual(parsed, {
    mcpStatus: 'aborted',
    mcpUnreffed: true,
    lspStatus: 'aborted',
    lspUnreffed: true,
  });
});
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPathAndToolchains, getStandardToolchainBinDirs } from '../src/doctor/toolchains.js';
import { runDoctorDiagnostics } from '../src/doctor/diagnostics.js';
import { buildDoctorReport } from '../src/doctor/report.js';
import { planDoctorFixes } from '../src/doctor-fixers.js';
import { computeInMemoryDoctorDiagnostics, mergeDoctorDiagnostics } from '../src/doctor-worker.js';
import { doctorItemAllowsAddPath } from '../src/tui/keypress/doctor-tab.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(t, prefix = 'hm-738-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeFakeBin(dir, name, { executable = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, '#!/bin/sh\necho ok\n', 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, executable ? 0o755 : 0o644);
  }
  return filePath;
}

test('#738 Windows: cargo installed in ~/.cargo/bin and saved in User PATH becomes path-pending-restart (never plans rustup reinstall)', async (t) => {
  const home = makeTempDir(t);
  const cargoDir = path.join(home, '.cargo', 'bin');
  const cargoExe = writeFakeBin(cargoDir, 'cargo.exe');
  writeFakeBin(cargoDir, 'rustup.exe');

  let reads = 0;
  const diag = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: '',
    env: { USERPROFILE: home, PATHEXT: '.EXE;.CMD;.BAT' },
    readUserPath() {
      reads++;
      return { value: '%USERPROFILE%\\.cargo\\bin', kind: 'ExpandString', machine: '' };
    },
  });

  assert.equal(reads, 1, 'Windows User PATH should be read at most once');

  const cargoItem = diag.items.find((it) => it.key === 'toolchain:cargo');
  assert.ok(cargoItem, 'expected toolchain:cargo finding');
  assert.equal(cargoItem.kind, 'path-pending-restart');
  assert.equal(cargoItem.severity, 'info');
  assert.equal(cargoItem.fixTier, 'manual-guided');
  assert.equal(cargoItem.subtitle, 'pending shell restart');
  assert.match(cargoItem.title, /cargo.*pending shell restart/i);
  assert.match(cargoItem.detail, /Open a new terminal to load the saved PATH/);
  assert.equal(cargoItem.path, cargoExe);
  assert.equal(cargoItem.addPathDir, cargoDir);
  assert.deepEqual(cargoItem.actions, []);

  const cargoTool = diag.toolchains.find((tc) => tc.name === 'cargo');
  assert.equal(cargoTool?.available, false);
  assert.equal(cargoTool?.installed, true);
  assert.equal(cargoTool?.inPath, false);
  assert.equal(cargoTool?.offPath, true);
  assert.equal(cargoTool?.path, cargoExe);

  const bundle = await planDoctorFixes({ items: [cargoItem] }, { platform: 'win32' });
  assert.deepEqual(bundle.tier1, []);
  assert.deepEqual(bundle.tier2, []);
  assert.deepEqual(bundle.failed, []);
  assert.equal(bundle.skipped.length, 1);
  assert.equal(bundle.skipped[0].key, 'toolchain:cargo');
  assert.equal(
    [...bundle.tier1, ...bundle.tier2].some((p) => p.installAction?.label?.includes('Rustlang.Rustup')),
    false
  );

  const report = buildDoctorReport({ diagnostics: diag, homeDir: home });
  assert.match(report, /\|\s*`cargo`\s*\|\s*off PATH\s*\|/);
});

test('#738 Windows: cargo installed in ~/.cargo/bin off current and saved PATH offers safe add-path instead of rustup reinstall', async (t) => {
  const home = makeTempDir(t);
  const cargoDir = path.join(home, '.cargo', 'bin');
  const cargoExe = writeFakeBin(cargoDir, 'cargo.exe');

  const diag = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: '',
    env: { USERPROFILE: home, PATHEXT: '.EXE;.CMD;.BAT' },
    readUserPath: () => ({ value: '', kind: 'ExpandString', machine: '' }),
  });

  const cargoItem = diag.items.find((it) => it.key === 'toolchain:cargo');
  assert.ok(cargoItem);
  assert.equal(cargoItem.kind, 'path');
  assert.equal(cargoItem.severity, 'info');
  assert.equal(cargoItem.fixTier, 'safe-auto');
  assert.equal(cargoItem.path, cargoExe);
  assert.equal(cargoItem.addPathDir, cargoDir);
  assert.deepEqual(cargoItem.actions, ['add-path']);

  const bundle = await planDoctorFixes({ items: [cargoItem] }, { platform: 'win32' });
  assert.equal(bundle.tier2.length, 0, 'must not plan Tier-2 toolchain reinstall');
  assert.equal(
    [...bundle.tier1, ...bundle.tier2].some((p) => p.installAction?.label?.includes('Rustlang.Rustup')),
    false
  );
  if (process.platform === 'win32') {
    assert.equal(bundle.tier1.length, 1);
    assert.equal(bundle.tier1[0].kind, 'path');
    assert.equal(bundle.tier1[0].addPathDir, cargoDir);
  }
});

test('#738 Windows: custom dir saved in Machine PATH wins over unsaved standard dir and marks path-pending-restart', async (t) => {
  const home = makeTempDir(t);
  const unsavedCargoDir = path.join(home, '.cargo', 'bin');
  writeFakeBin(unsavedCargoDir, 'cargo.exe');

  const customMachineDir = path.join(home, 'custom-rust', 'bin');
  const customCargoExe = writeFakeBin(customMachineDir, 'cargo.exe');

  const diag = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: '',
    env: { USERPROFILE: home, PATHEXT: '.EXE' },
    readUserPath: () => ({ value: '', kind: 'ExpandString', machine: customMachineDir }),
  });

  const cargoItem = diag.items.find((it) => it.key === 'toolchain:cargo');
  assert.equal(cargoItem?.kind, 'path-pending-restart');
  assert.equal(cargoItem?.path, customCargoExe);
  assert.equal(cargoItem?.addPathDir, customMachineDir);
});

test('#738 Windows: genuinely missing required cargo still emits toolchain finding and plans rustup installer', async (t) => {
  const home = makeTempDir(t);
  const binDir = makeTempDir(t, 'hm-738-bin-');
  writeFakeBin(binDir, 'winget.exe');
  const winEnv = { USERPROFILE: home, PATH: binDir, PATHEXT: '.EXE' };
  const diag = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: binDir,
    env: winEnv,
    ecosystem: {
      lsps: [{ id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', enabled: true }],
    },
    readUserPath: () => ({ value: '', kind: 'ExpandString', machine: '' }),
  });

  const cargoItem = diag.items.find((it) => it.key === 'toolchain:cargo');
  assert.equal(cargoItem?.kind, 'toolchain');
  assert.equal(cargoItem?.title, 'Toolchain missing: cargo');
  assert.equal(cargoItem?.fixTier, 'confirm-with-diff');
  assert.deepEqual(cargoItem?.actions, ['install-toolchain', 'discover']);

  const bundle = await planDoctorFixes({ items: [cargoItem] }, { platform: 'win32', pathEnv: binDir, env: winEnv, cwd: home });
  assert.equal(bundle.tier2.length, 1);
  assert.equal(bundle.tier2[0].installAction?.label, 'winget install --id Rustlang.Rustup -e');
});

test('#738 Windows: WSL UNC paths in saved User PATH are skipped without probing', (t) => {
  const home = makeTempDir(t);
  const uncPaths = ['\\\\wsl.localhost\\Ubuntu\\home\\dev\\.cargo\\bin', '\\\\wsl$\\Debian\\usr\\bin'];
  const statCalls = [];
  const origStat = fs.statSync;
  t.mock.method(fs, 'statSync', (p, ...rest) => {
    statCalls.push(String(p));
    return origStat(p, ...rest);
  });

  const res = checkPathAndToolchains({
    platform: 'win32',
    pathEnv: '',
    homeDir: home,
    env: { USERPROFILE: home, PATHEXT: '.EXE' },
    toolchains: ['cargo'],
    savedPathDirs: uncPaths,
  });

  assert.equal(res.toolchains[0].available, false);
  assert.equal(
    statCalls.some((p) => p.toLowerCase().includes('wsl.localhost') || p.toLowerCase().includes('wsl$')),
    false,
    'must never stat WSL UNC paths'
  );
});

test('#738 POSIX (macOS/Linux): cargo in ~/.cargo/bin respects .cargo/env, managed/unmanaged exports, fish conf.d, and executable bit', async (t) => {
  for (const [platform, shell, profile] of [
    ['darwin', '/bin/zsh', '.zshrc'],
    ['linux', '/bin/bash', '.bashrc'],
  ]) {
    const home = makeTempDir(t);
    const cargoDir = path.join(home, '.cargo', 'bin');
    const cargoBin = writeFakeBin(cargoDir, 'cargo');
    const baseOpts = {
      homeDir: home,
      cwd: home,
      configFiles: [],
      platform,
      pathEnv: '',
      env: { SHELL: shell, HOME: home },
    };

    // 1. Not in shell profile -> off-PATH add-path finding (never brew install rustup)
    const unpersisted = runDoctorDiagnostics(baseOpts);
    const offItem = unpersisted.items.find((it) => it.key === 'toolchain:cargo');
    assert.equal(offItem?.kind, 'path', `${platform}: expected off-PATH kind`);
    assert.equal(offItem?.addPathDir, cargoDir);
    assert.equal(offItem?.path, cargoBin);
    const plan = await planDoctorFixes({ items: [offItem] }, { platform, hasBrew: true });
    assert.equal(plan.tier2.length, 0, `${platform}: must not plan rustup reinstall`);

    // 2. Official rustup `. "$HOME/.cargo/env"` in shell profile -> path-pending-restart
    fs.writeFileSync(path.join(home, profile), '. "$HOME/.cargo/env"\n', 'utf8');
    const envSourced = runDoctorDiagnostics(baseOpts);
    assert.equal(envSourced.items.find((it) => it.key === 'toolchain:cargo')?.kind, 'path-pending-restart');

    // 3. Home-prefixed `export PATH="$HOME/.cargo/bin:$PATH"` -> path-pending-restart
    fs.writeFileSync(path.join(home, profile), 'export PATH="$HOME/.cargo/bin:$PATH"\n', 'utf8');
    const homeExport = runDoctorDiagnostics(baseOpts);
    assert.equal(homeExport.items.find((it) => it.key === 'toolchain:cargo')?.kind, 'path-pending-restart');

    // 4. Traversal in shell profile is ignored safely
    fs.writeFileSync(path.join(home, profile), 'export PATH="$HOME/../../.cargo/bin:$PATH"\n', 'utf8');
    const traversal = runDoctorDiagnostics(baseOpts);
    assert.equal(traversal.items.find((it) => it.key === 'toolchain:cargo')?.kind, 'path');
  }

  // Fish conf.d/rustup.fish
  const fishHome = makeTempDir(t);
  const fishCargoDir = path.join(fishHome, '.cargo', 'bin');
  writeFakeBin(fishCargoDir, 'cargo');
  const fishConf = path.join(fishHome, '.config', 'fish', 'conf.d', 'rustup.fish');
  fs.mkdirSync(path.dirname(fishConf), { recursive: true });
  fs.writeFileSync(fishConf, 'fish_add_path -p "$HOME/.cargo/bin"\n', 'utf8');
  const fishDiag = runDoctorDiagnostics({
    homeDir: fishHome,
    cwd: fishHome,
    configFiles: [],
    platform: 'linux',
    pathEnv: '',
    env: { SHELL: '/usr/bin/fish', HOME: fishHome },
  });
  assert.equal(fishDiag.items.find((it) => it.key === 'toolchain:cargo')?.kind, 'path-pending-restart');

  // Non-executable file on POSIX must not count as installed toolchain
  if (process.platform !== 'win32') {
    const nonExecHome = makeTempDir(t);
    writeFakeBin(path.join(nonExecHome, '.cargo', 'bin'), 'cargo', { executable: false });
    const nonExecRes = checkPathAndToolchains({
      platform: 'linux',
      pathEnv: '',
      homeDir: nonExecHome,
      env: {},
      toolchains: ['cargo'],
    });
    assert.equal(nonExecRes.items.find((it) => it.key === 'toolchain:cargo')?.kind, 'toolchain');
  }
});

test('#738 env overrides (CARGO_HOME, GOBIN, UV_TOOL_BIN_DIR) and WSL /mnt mount filtering', (t) => {
  const root = makeTempDir(t);
  const isWinHost = process.platform === 'win32';
  const exeExt = isWinHost ? '.exe' : '';
  const cargoHome = path.join(root, 'custom-cargo');
  const goBin = path.join(root, 'custom-gobin');
  const uvBin = path.join(root, 'custom-uvbin');
  const cargoExe = writeFakeBin(path.join(cargoHome, 'bin'), `cargo${exeExt}`);
  const goExe = writeFakeBin(goBin, `go${exeExt}`);
  const uvExe = writeFakeBin(uvBin, `uv${exeExt}`);

  const res = checkPathAndToolchains({
    platform: process.platform,
    isWsl: false,
    pathEnv: '',
    homeDir: root,
    env: {
      CARGO_HOME: cargoHome,
      GOBIN: goBin,
      UV_TOOL_BIN_DIR: uvBin,
      ...(isWinHost ? { PATHEXT: '.EXE;.CMD;.BAT' } : {}),
    },
    toolchains: ['cargo', 'go', 'uv'],
  });

  assert.equal(res.toolchains.find((tc) => tc.name === 'cargo')?.path, cargoExe);
  assert.equal(res.toolchains.find((tc) => tc.name === 'go')?.path, goExe);
  assert.equal(res.toolchains.find((tc) => tc.name === 'uv')?.path, uvExe);
  for (const name of ['cargo', 'go', 'uv']) {
    assert.equal(res.items.find((it) => it.key === `toolchain:${name}`)?.kind, 'path');
  }

  // Cross-platform unit check: POSIX and Windows env overrides expand on any host OS
  const linuxDirs = getStandardToolchainBinDirs({
    platform: 'linux',
    homeDir: '/home/dev',
    env: { CARGO_HOME: '/opt/cargo', GOBIN: '/opt/gobin', UV_TOOL_BIN_DIR: '/opt/uvbin' },
  });
  assert.ok(linuxDirs.includes('/opt/cargo/bin'));
  assert.ok(linuxDirs.includes('/opt/gobin'));
  assert.ok(linuxDirs.includes('/opt/uvbin'));

  const winDirs = getStandardToolchainBinDirs({
    platform: 'win32',
    homeDir: 'C:\\Users\\dev',
    env: { CARGO_HOME: 'D:\\cargo', GOBIN: 'D:\\gobin', UV_TOOL_BIN_DIR: 'D:\\uvbin' },
  });
  assert.ok(winDirs.includes('D:\\cargo\\bin'));
  assert.ok(winDirs.includes('D:\\gobin'));
  assert.ok(winDirs.includes('D:\\uvbin'));

  // WSL skips /mnt/c Windows mounts in savedPathDirs / env overrides
  const wslRes = checkPathAndToolchains({
    platform: 'linux',
    isWsl: true,
    pathEnv: '',
    homeDir: root,
    env: { CARGO_HOME: '/mnt/c/Users/dev/.cargo' },
    savedPathDirs: ['/mnt/c/Users/dev/.cargo/bin'],
    toolchains: ['cargo'],
  });
  assert.equal(wslRes.items.find((it) => it.key === 'toolchain:cargo')?.kind, 'toolchain');
});

test('#738 sandbox confinement blocks host standard toolchain dirs and confines HM_SANDBOX_PROBES=1', (t) => {
  const sandboxRoot = makeTempDir(t);
  const insideHome = path.join(sandboxRoot, 'home');
  const outsideHome = makeTempDir(t);

  assert.deepEqual(
    getStandardToolchainBinDirs({
      platform: 'linux',
      homeDir: insideHome,
      includeSystemDirs: true,
      env: { HM_SANDBOX_ROOT: sandboxRoot },
    }),
    []
  );

  const confined = getStandardToolchainBinDirs({
    platform: 'linux',
    homeDir: insideHome,
    includeSystemDirs: true,
    env: { HM_SANDBOX_ROOT: sandboxRoot, HM_SANDBOX_PROBES: '1' },
  });
  assert.ok(confined.some((d) => d === path.join(insideHome, '.cargo', 'bin')));
  assert.equal(confined.includes('/usr/local/bin'), false);

  const outsideConfined = getStandardToolchainBinDirs({
    platform: 'linux',
    homeDir: outsideHome,
    includeSystemDirs: true,
    env: { HM_SANDBOX_ROOT: sandboxRoot, HM_SANDBOX_PROBES: '1' },
  });
  assert.deepEqual(outsideConfined, []);
});

test('#738 TUI mergeDoctorDiagnostics preserves both off-PATH and path-pending-restart toolchain items', (t) => {
  const home = makeTempDir(t);
  const cargoDir = path.join(home, '.cargo', 'bin');
  const uvDir = path.join(home, '.local', 'bin');
  writeFakeBin(cargoDir, 'cargo.exe');
  writeFakeBin(uvDir, 'uv.exe');

  const fsDiag = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: '',
    env: { USERPROFILE: home, PATHEXT: '.EXE' },
    readUserPath: () => ({ value: cargoDir, kind: 'ExpandString', machine: '' }),
  });

  assert.equal(fsDiag.items.find((it) => it.key === 'toolchain:cargo')?.kind, 'path-pending-restart');
  assert.equal(fsDiag.items.find((it) => it.key === 'toolchain:uv')?.kind, 'path');

  const merged = mergeDoctorDiagnostics(computeInMemoryDoctorDiagnostics({}), fsDiag);
  assert.equal(merged.items.find((it) => it.key === 'toolchain:cargo')?.kind, 'path-pending-restart');
  assert.equal(merged.items.find((it) => it.key === 'toolchain:uv')?.kind, 'path');
});

test('#738 lazy saved-PATH read is skipped when all toolchains are already on current PATH', (t) => {
  const binDir = makeTempDir(t);
  const tools = ['node', 'npm', 'npx', 'git', 'uv', 'uvx', 'cargo', 'go'];
  for (const name of tools) {
    writeFakeBin(binDir, `${name}.exe`);
  }
  let reads = 0;
  const diag = runDoctorDiagnostics({
    homeDir: binDir,
    cwd: binDir,
    configFiles: [],
    platform: 'win32',
    pathEnv: binDir,
    env: { USERPROFILE: binDir, PATHEXT: '.EXE' },
    readUserPath() {
      reads++;
      return { value: binDir, kind: 'ExpandString', machine: '' };
    },
  });

  assert.equal(reads, 0, 'must not spawn registry read when all toolchains are on PATH and no PATH findings exist');
  assert.equal(diag.summary.toolchainsReady, tools.length);
});

test('#738 CLI integration: hm doctor --json and --fix --dry-run never plan rustup reinstall when cargo exists in ~/.cargo/bin', (t) => {
  const nodeDir = path.dirname(process.execPath);
  const cargoName = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
  if (fs.existsSync(path.join(nodeDir, cargoName))) {
    t.skip('cargo co-located with node executable in PATH');
    return;
  }

  const home = makeTempDir(t);
  const cfgDir = path.join(home, 'hm-cfg');
  const cacheDir = path.join(home, 'hm-cache');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ detectDesktopApps: false }), 'utf8');

  const cargoDir = path.join(home, '.cargo', 'bin');
  writeFakeBin(cargoDir, cargoName);
  if (process.platform !== 'win32') {
    fs.writeFileSync(path.join(home, '.zshrc'), '. "$HOME/.cargo/env"\n', 'utf8');
  }

  const filteredPath = [
    nodeDir,
    ...String(process.env.PATH || process.env.Path || '')
      .split(path.delimiter)
      .filter((d) => d && !fs.existsSync(path.join(d, cargoName))),
  ].join(path.delimiter);

  const env = {
    HOME: home,
    USERPROFILE: home,
    SHELL: '/bin/zsh',
    HM_CONFIG_DIR: cfgDir,
    HM_CACHE_DIR: cacheDir,
    // A detached backup can recreate activity.jsonl while teardown removes the temporary home.
    HM_NO_AUTO_BACKUP: '1',
    HM_OFFLINE: '1',
    // A detached backup can recreate hm-cfg while teardown removes the temporary home.
    HM_NO_AUTO_BACKUP: '1',
    HM_DISABLE_HOST_DISCOVERY: '1',
    NO_COLOR: '1',
    PATH: filteredPath,
    ...(process.platform === 'win32'
      ? { Path: filteredPath, PATHEXT: '.EXE;.CMD;.BAT', SystemRoot: process.env.SystemRoot || 'C:\\Windows' }
      : {}),
  };

  const docRaw = execFileSync(process.execPath, [BIN, 'doctor', '--json'], {
    cwd: home,
    env,
    encoding: 'utf8',
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const docJson = JSON.parse(docRaw);
  const cargoItem = (docJson.items || []).find((it) => it.key === 'toolchain:cargo');
  assert.ok(cargoItem, 'expected toolchain:cargo diagnostic item');
  assert.notEqual(cargoItem.kind, 'toolchain', 'installed cargo off PATH must not be flagged as missing toolchain');
  if (process.platform !== 'win32') {
    assert.equal(cargoItem.kind, 'path-pending-restart');
  }

  const dryRes = spawnSync(process.execPath, [BIN, 'doctor', '--fix', '--dry-run', '--json'], {
    cwd: home,
    env,
    encoding: 'utf8',
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(dryRes.error, undefined);
  const dryJson = JSON.parse(dryRes.stdout);
  const cargoInstallPlan = (dryJson.planned || []).find(
    (p) => p.kind === 'toolchain' && (p.key === 'toolchain:cargo' || /rustup/i.test(String(p.summary || '')))
  );
  assert.equal(cargoInstallPlan, undefined, 'hm doctor --fix --dry-run must never plan rustup reinstall');
  assert.equal(
    (dryJson.failed || []).some((f) => f.key === 'toolchain:cargo'),
    false,
    'toolchain:cargo must not fail dry-run planning'
  );
});

test('#738 POSIX: group-writable off-PATH toolchain dir stays manual-guided without failing doctor --fix', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX group-writable mode bits only apply on POSIX');
    return;
  }
  const home = makeTempDir(t);
  const groupWritableDir = path.join(home, '.cargo', 'bin');
  writeFakeBin(groupWritableDir, 'cargo');
  fs.chmodSync(groupWritableDir, 0o775);

  const diag = runDoctorDiagnostics({
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: process.platform,
    pathEnv: '',
    env: { SHELL: '/bin/zsh', HOME: home },
  });

  const cargoItem = diag.items.find((it) => it.key === 'toolchain:cargo');
  assert.equal(cargoItem?.kind, 'path');
  assert.equal(cargoItem?.autoAddPath, false);
  assert.equal(cargoItem?.fixTier, 'manual-guided');
  assert.deepEqual(cargoItem?.actions, []);
  assert.equal(doctorItemAllowsAddPath(cargoItem), false);

  const bundle = await planDoctorFixes({ items: [cargoItem] }, { platform: process.platform });
  assert.deepEqual(bundle.tier1, []);
  assert.deepEqual(bundle.tier2, []);
  assert.deepEqual(bundle.failed, []);
  assert.equal(bundle.skipped.length, 1);
});

test('#738 Windows system dirs require includeSystemDirs and isolated calls do not inherit host process.env overrides', (t) => {
  const winNoSys = getStandardToolchainBinDirs({
    platform: 'win32',
    homeDir: 'C:\\Users\\dev',
    env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    includeSystemDirs: false,
  });
  assert.equal(winNoSys.some((d) => d.startsWith('C:\\Program Files')), false);

  const winWithSys = getStandardToolchainBinDirs({
    platform: 'win32',
    homeDir: 'C:\\Users\\dev',
    env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
    includeSystemDirs: true,
  });
  assert.ok(winWithSys.includes('C:\\Program Files\\nodejs'));
  assert.ok(winWithSys.includes('C:\\Program Files\\Go\\bin'));
  assert.ok(winWithSys.includes('C:\\Program Files (x86)\\Git\\cmd'));

  // Isolated runDoctorDiagnostics with explicit homeDir + pathEnv and no env must ignore host process.env overrides
  const root = makeTempDir(t);
  const isolatedHome = path.join(root, 'isolated-home');
  const hostFakeCargo = path.join(root, 'host-cargo');
  const hostFakePf = path.join(root, 'host-pf');
  fs.mkdirSync(isolatedHome, { recursive: true });
  const ext = process.platform === 'win32' ? '.exe' : '';
  writeFakeBin(path.join(hostFakeCargo, 'bin'), `cargo${ext}`);
  writeFakeBin(path.join(hostFakePf, 'nodejs'), `node${ext}`);

  const savedEnv = {
    CARGO_HOME: process.env.CARGO_HOME,
    ProgramFiles: process.env.ProgramFiles,
  };
  process.env.CARGO_HOME = hostFakeCargo;
  process.env.ProgramFiles = hostFakePf;
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const diag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    homeDir: isolatedHome,
    cwd: isolatedHome,
    pathEnv: isolatedHome,
    configFiles: [],
  });
  assert.equal(diag.items.find((it) => it.key === 'toolchain:cargo')?.kind, 'toolchain');
  assert.equal(diag.items.find((it) => it.key === 'toolchain:node')?.kind, 'toolchain');
  assert.equal(diag.summary.byTier['safe-auto'], 0);
});

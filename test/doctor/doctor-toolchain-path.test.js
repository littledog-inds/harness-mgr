import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkPathAndToolchains,
  getStandardToolchainBinDirs,
  collectRequiredToolchains,
  isOptionalUnrequiredToolchainItem,
  buildOptionalToolchainGuidance,
  isDefaultOptionalToolPath,
} from '../../src/doctor/toolchains.js';
import { runDoctorDiagnostics } from '../../src/doctor/diagnostics.js';
import {
  FIX_TIERS,
  getItemFixTier,
  isItemAutoFixable,
  planDoctorFix,
  planDoctorFixes,
  buildTier3RemediationSteps as buildTier3RemediationSteps__2,
  FIX_TIER_BY_KIND,
  WIN_WRITE_USER_PATH_PS,
  applyDoctorFix,
  computeCleanedUserPath,
} from '../../src/doctor-fixers.js';
import { buildTier3RemediationSteps } from '../../src/doctor-tier3.js';
import { loadBundledRegistry } from '../../src/registry.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { makeTempDir as makeSharedTempDir } from '../helpers/sandbox.js';
import { writeFakeBin as writeSharedFakeBin } from '../helpers/fake-bin.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildDoctorReport } from '../../src/doctor/report.js';
import { computeInMemoryDoctorDiagnostics, mergeDoctorDiagnostics } from '../../src/doctor-worker.js';
import { doctorItemAllowsAddPath } from '../../src/tui/keypress/doctor-tab.js';
import {
  runDoctorDiagnostics as runDoctorDiagnostics__2,
  checkPathAndToolchains as checkPathAndToolchains__2,
} from '../../src/doctor.js';
import { buildDoctorInspectorPanel, buildDoctorMasterPanel, getDoctorDisplayItems } from '../../src/tui/doctor.js';
import { createActionMenuController } from '../../src/tui/action-menu.js';
import { stripAnsi, setIconMode, getIconMode, setTheme, getTheme } from '../../src/ansi.js';
import { splitPathQuoteAware } from '../../src/doctor/path-split.js';
import { stripAnsi as stripAnsi__2 } from '../../src/text.js';
import { parsePosixPathAssignment } from '../../src/doctor/posix-path-profiles.js';
import { addDirToUserPath, resolveUserPathProfile } from '../../src/updater.js';
import { IS_WIN } from '../../src/platform.js';
import { getHarnessById } from '../../src/catalog.js';
import { DESKTOP_CATALOG, buildDesktopArchNote } from '../../src/desktop.js';
import { buildArchNote, buildFixArchAction } from '../../src/scanner.js';
import {
  isX64OnlyUpstreamArch,
  buildHarnessArchDoctorItem,
  buildDesktopArchDoctorItem,
  isX64OnlyArchFinding,
} from '../../src/doctor/arch.js';

describe('doctor-toolchain-924', () => {
const IS_WIN = process.platform === 'win32';
const POSIX_ONLY = { skip: IS_WIN };

function makeTempDir(prefix = 'hm-924-') {
  return makeSharedTempDir(prefix);
}

function makeFakeExecutable(dir, name, isWinTarget = false) {
  return writeSharedFakeBin(dir, name, {
    platform: isWinTarget ? 'win32' : 'linux',
    winExt: '.exe',
  });
}

test('#924 bare Linux/WSL (no cargo, no brew, no go): deduplicates uv+uvx, marks unavailable toolchains manual-guided, and never plans cargo install', async (t) => {
  const root = makeTempDir('hm-924-bare-wsl-');
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const pathEnv = IS_WIN ? '' : binDir;
  if (!IS_WIN) {
    makeFakeExecutable(binDir, 'node');
    makeFakeExecutable(binDir, 'npm');
    makeFakeExecutable(binDir, 'npx');
    makeFakeExecutable(binDir, 'git');
  }

  const env = { HOME: homeDir, PATH: pathEnv, HM_SANDBOX_ROOT: root };
  const bundled = loadBundledRegistry();

  const res = checkPathAndToolchains({
    platform: 'linux',
    isWsl: true,
    pathEnv,
    env,
    homeDir,
    cwd: root,
    hasBrew: false,
    ...(IS_WIN ? { toolchains: ['uv', 'uvx', 'cargo', 'go'] } : {}),
  });

  // Toolchains array still tracks both uv and uvx individually for status/readiness summaries.
  assert.equal(res.toolchains.find((tc) => tc.name === 'uv')?.available, false);
  assert.equal(res.toolchains.find((tc) => tc.name === 'uvx')?.available, false);
  assert.equal(res.toolchains.find((tc) => tc.name === 'cargo')?.available, false);
  assert.equal(res.toolchains.find((tc) => tc.name === 'go')?.available, false);

  // Findings deduplicate uv + uvx into ONE finding (`toolchain:uv`), never emitting `toolchain:uvx`.
  const tcItems = res.items.filter((it) => it.kind === 'toolchain');
  const tcKeys = tcItems.map((it) => it.key).sort();
  assert.deepEqual(tcKeys, ['toolchain:cargo', 'toolchain:go', 'toolchain:uv']);

  const uvItem = tcItems.find((it) => it.key === 'toolchain:uv');
  assert.ok(uvItem);
  assert.match(uvItem.title, /uv/i);
  assert.match(uvItem.detail, /uvx/i);
  assert.deepEqual(uvItem.toolchain.alsoMissing, ['uvx']);

  // Every unavailable toolchain on bare Linux/WSL is manual-guided and not auto-fixable.
  for (const it of tcItems) {
    assert.equal(it.installerAvailable, false, `${it.key} should have installerAvailable=false`);
    assert.deepEqual(it.actions, ['discover'], `${it.key} should not advertise install-toolchain`);
    assert.equal(getItemFixTier(it), FIX_TIERS.MANUAL_GUIDED, `${it.key} fixTier`);
    assert.equal(isItemAutoFixable(it), false, `${it.key} isItemAutoFixable`);
    const steps = buildTier3RemediationSteps(it);
    assert.ok(steps.length >= 2, `${it.key} should have remediation steps`);
  }

  // planDoctorFixes must NEVER plan `cargo install ...` or any unavailable package manager.
  const bundle = await planDoctorFixes(
    { items: res.items },
    { platform: 'linux', isWsl: true, env, pathEnv, homeDir, cwd: root, hasBrew: false, registry: bundled }
  );
  assert.equal(bundle.planned.length, 0, `Expected zero planned fixes on bare WSL, got: ${JSON.stringify(bundle.planned)}`);
  assert.equal(bundle.tier2.length, 0);
  assert.equal(bundle.skipped.length, 3);
  for (const s of bundle.skipped) {
    assert.equal(s.fixTier, FIX_TIERS.MANUAL_GUIDED);
    assert.ok(Array.isArray(s.remediationSteps) && s.remediationSteps.length > 0);
  }

  // Direct planDoctorFix on toolchain:uv also skips cleanly and never plans `cargo install uv --locked`.
  const directUv = await planDoctorFix(uvItem, {
    platform: 'linux',
    isWsl: true,
    env,
    pathEnv,
    homeDir,
    cwd: root,
    hasBrew: false,
    registry: bundled,
  });
  assert.equal(directUv.ok, true);
  assert.equal(directUv.status, 'skipped');
  assert.equal(directUv.fixTier, FIX_TIERS.MANUAL_GUIDED);
  assert.equal(directUv.installAction, null);
  assert.ok(Array.isArray(directUv.remediationSteps) && directUv.remediationSteps.length > 0);
});

test('#924 uv/uvx deduplication edge cases: reversed order and uv-present/uvx-missing', POSIX_ONLY, (t) => {
  const root = makeTempDir('hm-924-uvx-edge-');
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const emptyBin = path.join(root, 'empty-bin');
  const uvOnlyBin = path.join(root, 'uv-only-bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(emptyBin, { recursive: true });
  makeFakeExecutable(uvOnlyBin, 'uv');

  // Reversed toolchain list ['uvx', 'uv'] with both missing still emits only toolchain:uv.
  const reversed = checkPathAndToolchains({
    platform: 'linux',
    pathEnv: emptyBin,
    env: { HOME: homeDir, PATH: emptyBin, HM_SANDBOX_ROOT: root },
    homeDir,
    hasBrew: false,
    toolchains: ['uvx', 'uv'],
  });
  assert.deepEqual(reversed.items.map((it) => it.key), ['toolchain:uv']);

  // When uv IS available and only uvx is missing, toolchain:uvx IS emitted on its own.
  const onlyUvxMissing = checkPathAndToolchains({
    platform: 'linux',
    pathEnv: uvOnlyBin,
    env: { HOME: homeDir, PATH: uvOnlyBin, HM_SANDBOX_ROOT: root },
    homeDir,
    hasBrew: false,
    toolchains: ['uv', 'uvx'],
  });
  assert.deepEqual(onlyUvxMissing.items.map((it) => it.key), ['toolchain:uvx']);
  assert.equal(onlyUvxMissing.items[0].title, 'Toolchain missing: uvx');

  // When uv is installed off-PATH (#738) and uvx is truly missing, uv stays off-PATH and uvx is not swallowed.
  const uvOffPath = checkPathAndToolchains({
    platform: 'linux',
    pathEnv: emptyBin,
    env: { HOME: homeDir, PATH: emptyBin, HM_SANDBOX_ROOT: root },
    homeDir,
    savedPathDirs: [uvOnlyBin],
    hasBrew: false,
    toolchains: ['uv', 'uvx'],
  });
  const uvOffItem = uvOffPath.items.find((it) => it.key === 'toolchain:uv');
  const uvxMissItem = uvOffPath.items.find((it) => it.key === 'toolchain:uvx');
  assert.equal(uvOffItem?.kind, 'path');
  assert.equal(uvxMissItem?.kind, 'toolchain');
  assert.equal(uvxMissItem?.title, 'Toolchain missing: uvx');
});

test('#924 Linux/WSL with cargo present (no brew): plans cargo install uv --locked while keeping go manual-guided', POSIX_ONLY, async (t) => {
  const root = makeTempDir('hm-924-with-cargo-');
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const workDir = path.join(root, 'work');
  const cargoBin = path.join(homeDir, '.cargo', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  makeFakeExecutable(binDir, 'node');
  makeFakeExecutable(binDir, 'npm');
  makeFakeExecutable(binDir, 'npx');
  makeFakeExecutable(binDir, 'git');
  makeFakeExecutable(cargoBin, 'cargo');

  const pathEnv = `${binDir}:${cargoBin}`;
  const env = { HOME: homeDir, PATH: pathEnv, HM_SANDBOX_ROOT: root };
  const bundled = loadBundledRegistry();

  const res = checkPathAndToolchains({
    platform: 'linux',
    isWsl: true,
    pathEnv,
    env,
    homeDir,
    cwd: workDir,
    hasBrew: false,
    ecosystem: {
      mcpServers: [{ name: 'fetch', command: 'uvx', enabled: true, transport: 'stdio' }],
      lsps: [{ id: 'lsp-gopls', name: 'gopls', command: 'gopls', enabled: true }],
    },
  });

  const uvItem = res.items.find((it) => it.key === 'toolchain:uv');
  const goItem = res.items.find((it) => it.key === 'toolchain:go');
  assert.ok(uvItem && goItem);
  assert.equal(res.items.find((it) => it.key === 'toolchain:cargo'), undefined);

  assert.equal(getItemFixTier(uvItem), FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal(isItemAutoFixable(uvItem), true);
  assert.equal(getItemFixTier(goItem), FIX_TIERS.MANUAL_GUIDED);
  assert.equal(isItemAutoFixable(goItem), false);

  const bundle = await planDoctorFixes(
    { items: res.items },
    { platform: 'linux', isWsl: true, env, pathEnv, homeDir, cwd: workDir, hasBrew: false, registry: bundled }
  );
  assert.equal(bundle.tier2.length, 1);
  assert.equal(bundle.tier2[0].key, 'toolchain:uv');
  assert.equal(bundle.tier2[0].installAction?.cmd, 'cargo');
  assert.equal(bundle.tier2[0].installAction?.label, 'cargo install uv --locked');
  assert.equal(bundle.skipped.length, 1);
  assert.equal(bundle.skipped[0].key, 'toolchain:go');
  assert.equal(bundle.skipped[0].fixTier, FIX_TIERS.MANUAL_GUIDED);
});

test('#924 Linux/WSL with Linuxbrew present (no cargo, no go): plans brew installs for uv, cargo, go', POSIX_ONLY, async (t) => {
  const root = makeTempDir('hm-924-with-brew-');
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  makeFakeExecutable(binDir, 'node');
  makeFakeExecutable(binDir, 'npm');
  makeFakeExecutable(binDir, 'npx');
  makeFakeExecutable(binDir, 'git');
  makeFakeExecutable(binDir, 'brew');

  const env = { HOME: homeDir, PATH: binDir, HM_SANDBOX_ROOT: root };
  const bundled = loadBundledRegistry();

  const res = checkPathAndToolchains({
    platform: 'linux',
    isWsl: true,
    pathEnv: binDir,
    env,
    homeDir,
    cwd: workDir,
    ecosystem: {
      mcpServers: [{ name: 'fetch', command: 'uvx', enabled: true, transport: 'stdio' }],
      lsps: [
        { id: 'lsp-gopls', name: 'gopls', command: 'gopls', enabled: true },
        { id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', enabled: true },
      ],
    },
  });

  const tcItems = res.items.filter((it) => it.kind === 'toolchain');
  assert.deepEqual(tcItems.map((it) => it.key).sort(), ['toolchain:cargo', 'toolchain:go', 'toolchain:uv']);
  for (const it of tcItems) {
    assert.equal(getItemFixTier(it), FIX_TIERS.CONFIRM_WITH_DIFF, `${it.key} tier with brew`);
    assert.equal(isItemAutoFixable(it), true, `${it.key} auto-fixable with brew`);
  }

  const bundle = await planDoctorFixes(
    { items: res.items },
    { platform: 'linux', isWsl: true, env, pathEnv: binDir, homeDir, cwd: workDir, registry: bundled }
  );
  assert.equal(bundle.tier2.length, 3);
  assert.deepEqual(
    bundle.tier2.map((p) => p.installAction?.label).sort(),
    ['brew install go', 'brew install rustup', 'brew install uv']
  );
});

test('#924 cross-platform installer presence: Windows (with/without winget) and macOS (without brew/cargo)', async (t) => {
  const root = makeTempDir('hm-924-xplat-');
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const emptyBin = path.join(root, 'empty-bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(emptyBin, { recursive: true });
  const bundled = loadBundledRegistry();
  const env = { HOME: homeDir, USERPROFILE: homeDir, PATH: emptyBin, HM_SANDBOX_ROOT: root };

  const uvItem = { kind: 'toolchain', key: 'toolchain:uv', title: 'Toolchain missing: uv', toolchain: { name: 'uv' } };
  const goItem = { kind: 'toolchain', key: 'toolchain:go', title: 'Toolchain missing: go', toolchain: { name: 'go' } };

  // Bare macOS without brew or cargo -> manual-guided & skipped
  const macNoInstallers = { platform: 'darwin', env, pathEnv: emptyBin, homeDir, registry: bundled, resolveInstallerCommand: () => ({ ok: false }) };
  assert.equal(getItemFixTier(uvItem, macNoInstallers), FIX_TIERS.MANUAL_GUIDED);
  assert.equal(isItemAutoFixable(uvItem, macNoInstallers), false);
  assert.equal((await planDoctorFix(uvItem, macNoInstallers)).status, 'skipped');

  // Bare Windows without winget or cargo -> manual-guided & skipped
  const winNoInstallers = { platform: 'win32', env, pathEnv: emptyBin, homeDir, registry: bundled, resolveInstallerCommand: () => ({ ok: false }) };
  assert.equal(getItemFixTier(uvItem, winNoInstallers), FIX_TIERS.MANUAL_GUIDED);
  assert.equal(getItemFixTier(goItem, winNoInstallers), FIX_TIERS.MANUAL_GUIDED);
  assert.equal((await planDoctorFix(uvItem, winNoInstallers)).status, 'skipped');
  assert.equal((await planDoctorFix(goItem, winNoInstallers)).status, 'skipped');

  // Windows without winget, WITH cargo -> uv falls through to cargo, go remains manual-guided
  const winCargoOnly = {
    platform: 'win32',
    env,
    pathEnv: emptyBin,
    homeDir,
    registry: bundled,
    resolveInstallerCommand: (cmd) => ({ ok: cmd === 'cargo' }),
  };
  assert.equal(getItemFixTier(uvItem, winCargoOnly), FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal(getItemFixTier(goItem, winCargoOnly), FIX_TIERS.MANUAL_GUIDED);
  const winUvPlan = await planDoctorFix(uvItem, winCargoOnly);
  assert.equal(winUvPlan.status, 'planned');
  assert.equal(winUvPlan.installAction?.label, 'cargo install uv --locked');
  assert.equal((await planDoctorFix(goItem, winCargoOnly)).status, 'skipped');

  // Windows WITH winget -> both uv and go plan winget
  const winWithWinget = {
    platform: 'win32',
    env,
    pathEnv: emptyBin,
    homeDir,
    registry: bundled,
    resolveInstallerCommand: (cmd) => ({ ok: cmd === 'winget' }),
  };
  assert.equal(getItemFixTier(uvItem, winWithWinget), FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal((await planDoctorFix(uvItem, winWithWinget)).installAction?.cmd, 'winget');
  assert.equal((await planDoctorFix(goItem, winWithWinget)).installAction?.cmd, 'winget');
});

test('#924 security & prereq safety: ignores relative PATH CWD cargo, ignores WSL /mnt/c cargo, and blocks doomed LSP prereq', async (t) => {
  const root = makeTempDir('hm-924-sec-');
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const fakeCwd = path.join(root, 'untrusted-repo');
  const emptyBin = path.join(root, 'empty-bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(emptyBin, { recursive: true });
  makeFakeExecutable(fakeCwd, 'cargo');

  const bundled = loadBundledRegistry();
  const uvItem = { kind: 'toolchain', key: 'toolchain:uv', title: 'Toolchain missing: uv', toolchain: { name: 'uv' } };

  // Relative `.` in PATH pointing to untrusted repo containing `cargo` must NOT make uv auto-fixable.
  const relOpts = {
    platform: 'linux',
    isWsl: false,
    env: { HOME: homeDir, PATH: `.:${emptyBin}`, HM_SANDBOX_ROOT: root },
    pathEnv: `.:${emptyBin}`,
    homeDir,
    cwd: fakeCwd,
    hasBrew: false,
    registry: bundled,
  };
  assert.equal(getItemFixTier(uvItem, relOpts), FIX_TIERS.MANUAL_GUIDED);
  assert.equal((await planDoctorFix(uvItem, relOpts)).status, 'skipped');

  // WSL interop `/mnt/c/...` path on PATH must never satisfy native Linux cargo check.
  const wslOpts = {
    platform: 'linux',
    isWsl: true,
    env: { HOME: homeDir, PATH: `/mnt/c/Users/dev/.cargo/bin:${emptyBin}`, HM_SANDBOX_ROOT: root },
    pathEnv: `/mnt/c/Users/dev/.cargo/bin:${emptyBin}`,
    homeDir,
    cwd: root,
    hasBrew: false,
    registry: bundled,
  };
  assert.equal(getItemFixTier(uvItem, wslOpts), FIX_TIERS.MANUAL_GUIDED);
  assert.equal((await planDoctorFix(uvItem, wslOpts)).status, 'skipped');

  // LSP broken finding whose catalog installer needs `uv` must skip when uv, brew, and cargo are all absent.
  const uvLsp = bundled.lsps.find((l) => l.install?.cmd === 'uv' || l.installLinux?.cmd === 'uv');
  if (uvLsp) {
    const lspPlan = await planDoctorFix(
      { key: `lsp-broken:${uvLsp.id}`, kind: 'lsp-broken', title: `LSP ${uvLsp.name}`, lsp: { id: uvLsp.id, name: uvLsp.name, command: uvLsp.checkCmd } },
      { ...wslOpts, resolveInstallerCommand: () => ({ ok: false }) }
    );
    assert.equal(lspPlan.status, 'skipped');
    assert.equal(lspPlan.prereqAction, undefined);
  }
});

test('#924 integration: runDoctorDiagnostics + planDoctorFixes on bare Linux/WSL never plans cargo install', async (t) => {
  const root = makeTempDir('hm-924-e2e-');
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const pathEnv = IS_WIN ? '' : binDir;
  if (!IS_WIN) {
    makeFakeExecutable(binDir, 'node');
    makeFakeExecutable(binDir, 'npm');
    makeFakeExecutable(binDir, 'npx');
    makeFakeExecutable(binDir, 'git');
  }

  const env = { HOME: homeDir, PATH: pathEnv, HM_SANDBOX_ROOT: root };
  const diag = runDoctorDiagnostics({
    harnesses: [],
    ecosystem: { mcps: [], skills: [], rules: [], hooks: [], lsps: [], configs: [] },
    platform: 'linux',
    env,
    pathEnv,
    homeDir,
    cwd: root,
  });

  const tcItems = diag.items.filter((it) => it.kind === 'toolchain');
  const tcKeys = tcItems.map((it) => it.key);
  assert.ok(tcKeys.includes('toolchain:uv'), 'uv finding must exist');
  assert.ok(!tcKeys.includes('toolchain:uvx'), 'uvx must be deduplicated into uv');
  assert.ok(tcKeys.includes('toolchain:cargo'), 'cargo finding must exist');
  assert.ok(tcKeys.includes('toolchain:go'), 'go finding must exist');
  for (const it of tcItems) {
    assert.equal(it.fixTier, FIX_TIERS.MANUAL_GUIDED);
    assert.equal(isItemAutoFixable(it), false);
  }

  const fixes = await planDoctorFixes(diag, {
    platform: 'linux',
    env,
    pathEnv,
    homeDir,
    cwd: root,
    hasBrew: false,
    registry: loadBundledRegistry(),
  });
  const plannedToolchains = fixes.planned.filter((p) => p.kind === 'toolchain');
  assert.equal(plannedToolchains.length, 0);
  assert.equal(
    fixes.planned.some((p) => p.installAction?.cmd === 'cargo'),
    false,
    'planDoctorFixes must never emit a cargo install command when cargo is absent'
  );
});
});

describe('doctor-toolchain-off-path-738', () => {
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(t, prefix = 'hm-738-') {
  return makeSharedTempDir(t, prefix);
}

function writeFakeBin(dir, name, { executable = true } = {}) {
  return writeSharedFakeBin(dir, name, { platform: 'linux', stdout: 'ok', executable });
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
  fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ detectDesktopApps: false, activityLogEnabled: false }), 'utf8');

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
    HM_OFFLINE: '1',
    // A detached backup can recreate hm-cfg or write activity.jsonl during teardown.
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
});

describe('doctor-toolchain-optional-909', () => {
const runDoctorDiagnostics = runDoctorDiagnostics__2;
const buildTier3RemediationSteps = buildTier3RemediationSteps__2;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');

function makeTempDir(prefix = 'hm-909-') {
  return makeSharedTempDir(prefix);
}

function createFakeBin(dir, name) {
  return writeSharedFakeBin(dir, name);
}

test('#909: optional unrequired toolchains (go, cargo, uv, uvx, npx) are manual-guided and never auto-planned across win32/darwin/linux', async () => {
  const tmp = makeTempDir('hm-909-empty-');
  try {
    const diag = runDoctorDiagnostics({
      harnesses: [
        { id: 'claude', name: 'Claude Code', installed: true, packageManager: 'native', source: 'native installer' },
      ],
      ecosystem: { mcpServers: [], lsps: [], hooks: [] },
      homeDir: tmp,
      cwd: tmp,
      pathEnv: '',
      configFiles: [],
    });

    const optionalNames = ['go', 'cargo', 'uv', 'uvx', 'npx'];
    for (const name of optionalNames) {
      const tc = diag.toolchains.find((t) => t.name === name);
      assert.ok(tc, `expected ${name} in diagnostics.toolchains`);
      assert.equal(tc.available, false);
      assert.equal(tc.essential, false);
      assert.equal(tc.required, false);
      assert.deepEqual(tc.requiredBy, []);
    }

    // `uvx` is deduplicated into `toolchain:uv` when both uv and uvx are missing (#924)
    assert.equal(diag.items.find((it) => it.key === 'toolchain:uvx'), undefined);
    const optionalFindingNames = ['go', 'cargo', 'uv', 'npx'];
    for (const name of optionalFindingNames) {
      const item = diag.items.find((it) => it.key === `toolchain:${name}`);
      assert.ok(item, `expected toolchain:${name} diagnostic item`);
      if (name === 'uv') {
        assert.deepEqual(item.toolchain?.alsoMissing, ['uvx']);
      }
      assert.equal(item.severity, 'info');
      assert.equal(item.subtitle, 'optional');
      assert.equal(item.fixTier, FIX_TIERS.MANUAL_GUIDED);
      assert.equal(getItemFixTier(item), FIX_TIERS.MANUAL_GUIDED);
      assert.equal(getItemFixTier(item, { platform: 'darwin', hasBrew: true }), FIX_TIERS.MANUAL_GUIDED);
      assert.equal(isItemAutoFixable(item), false);
      assert.equal(isItemAutoFixable(item, { platform: 'darwin', hasBrew: true }), false);
      assert.equal(isOptionalUnrequiredToolchainItem(item), true);
      assert.deepEqual(item.actions, ['discover']);

      const singlePlan = await planDoctorFix(item, {
        platform: 'win32',
        resolveInstallerCommand: (cmd) => ({ ok: cmd === 'winget' }),
      });
      assert.equal(singlePlan.ok, true);
      assert.equal(singlePlan.status, 'skipped');
      assert.equal(singlePlan.fixTier, FIX_TIERS.MANUAL_GUIDED);
      assert.equal(singlePlan.installAction, null);
      assert.ok(Array.isArray(singlePlan.remediationSteps) && singlePlan.remediationSteps.length >= 2);
    }

    // Essential toolchains (node, npm, git) remain Tier 2 confirm-with-diff whenever an installer exists
    for (const name of ['node', 'npm', 'git']) {
      const item = diag.items.find((it) => it.key === `toolchain:${name}`);
      assert.ok(item);
      assert.equal(item.severity, 'warn');
      assert.equal(item.subtitle, 'core');
      assert.equal(item.fixTier, item.installerAvailable ? FIX_TIERS.CONFIRM_WITH_DIFF : FIX_TIERS.MANUAL_GUIDED);
      assert.equal(getItemFixTier(item, { platform: 'darwin', hasBrew: true }), FIX_TIERS.CONFIRM_WITH_DIFF);
      assert.equal(isItemAutoFixable(item, { platform: 'darwin', hasBrew: true }), true);
    }

    // Never plans winget GoLang.Go / brew install go / rustup / uv on win32, darwin, or linux
    for (const platOpts of [
      { platform: 'win32', resolveInstallerCommand: (cmd) => ({ ok: cmd === 'winget' }) },
      { platform: 'darwin', hasBrew: true, resolveInstallerCommand: (cmd) => ({ ok: cmd === 'brew' }) },
      { platform: 'linux', hasBrew: true, resolveInstallerCommand: (cmd) => ({ ok: cmd === 'brew' }) },
      { platform: 'linux', hasBrew: false, resolveInstallerCommand: () => ({ ok: false }) },
    ]) {
      const bundle = await planDoctorFixes(diag, platOpts);
      const plannedToolKeys = bundle.planned.filter((p) => p.kind === 'toolchain').map((p) => p.key);
      for (const opt of optionalNames) {
        assert.ok(
          !plannedToolKeys.includes(`toolchain:${opt}`),
          `must not plan optional unrequired ${opt} on ${platOpts.platform}: got ${JSON.stringify(plannedToolKeys)}`
        );
      }
      for (const opt of optionalFindingNames) {
        const skipRec = bundle.skipped.find((s) => s.key === `toolchain:${opt}`);
        assert.ok(skipRec, `expected toolchain:${opt} in skipped on ${platOpts.platform}`);
        assert.equal(skipRec.fixTier, FIX_TIERS.MANUAL_GUIDED);
        assert.match(skipRec.reason || '', /not required by any installed harness, MCP server, or LSP/i);
        assert.ok(Array.isArray(skipRec.remediationSteps) && skipRec.remediationSteps.length >= 2);
      }
      // Essential toolchains still planned when platform has an installer
      if (platOpts.platform !== 'linux' || platOpts.hasBrew) {
        assert.ok(plannedToolKeys.includes('toolchain:git'), `expected git planned on ${platOpts.platform}`);
        assert.ok(plannedToolKeys.includes('toolchain:node'), `expected node planned on ${platOpts.platform}`);
      }
    }
  } finally {
    rmTemp(tmp);
  }
});

test('#909: collectRequiredToolchains gates optional toolchains accurately on installed harnesses, MCPs, LSPs, and hooks across platforms', () => {
  // 1. Uninstalled harnesses, disabled MCPs/LSPs/hooks, remote MCPs, and homebrew-installed tools never trigger requirements
  const emptyReqs = collectRequiredToolchains({
    harnesses: [
      { id: 'aider', name: 'Aider', installed: false, packageManager: 'uv', source: 'uv tool' },
      { id: 'aider-brew', name: 'Aider', installed: true, packageManager: 'homebrew', source: 'homebrew', updateAction: { cmd: 'brew', args: ['upgrade', 'aider'] } },
    ],
    ecosystem: {
      mcpServers: [
        { name: 'disabled-uvx', command: 'uvx', enabled: false, disabled: true, transport: 'stdio' },
        { name: 'status-disabled', command: 'go', status: 'disabled', transport: 'stdio' },
        { name: 'remote-http', command: 'uvx', enabled: true, transport: 'http', url: 'https://example.test/mcp' },
      ],
      lsps: [
        { id: 'lsp-gopls', name: 'gopls', command: 'gopls', disabled: true },
        { id: 'lsp-terraform', name: 'terraform-ls', command: 'terraform-ls', source: 'homebrew', broken: false },
        { id: 'lsp-ruff', name: 'ruff', command: 'ruff', source: 'on PATH', broken: false },
      ],
      hooks: [
        { name: 'disabled-hook', command: 'cargo test', disabled: true },
      ],
    },
  });
  assert.equal(emptyReqs.size, 0, `expected zero requirements, got ${JSON.stringify([...emptyReqs.entries()])}`);

  // 2. Active consumers across Windows/POSIX paths and shell wrappers
  const activeReqs = collectRequiredToolchains({
    harnesses: [
      { id: 'aider', name: 'Aider', installed: true, packageManager: 'uv', source: 'uv tool' },
      { id: 'rust-agent', name: 'RustAgent', installed: true, source: 'cargo', updateAction: { cmd: 'C:\\Users\\demo\\.cargo\\bin\\cargo.exe', args: ['install'] } },
    ],
    ecosystem: {
      mcpServers: [
        { name: 'fetch-win', command: 'cmd.exe', args: ['/c', 'uvx', 'mcp-server-fetch'], enabled: true, transport: 'stdio' },
        { name: 'posix-env', command: 'env', args: ['FOO=1', '/usr/local/bin/npx', '-y', 'server'], enabled: true, transport: 'stdio' },
        { name: 'opencode-arr', command: ['uvx', 'mcp-server-git'], enabled: true, transport: 'stdio' },
      ],
      lsps: [
        { id: 'lsp-gopls', name: 'gopls', command: 'gopls', broken: true },
        { id: 'lsp-rust-analyzer', name: 'rust-analyzer', command: 'rust-analyzer', broken: false },
        { id: 'lsp-basedpyright', name: 'basedpyright', command: 'basedpyright-langserver', broken: true },
      ],
      hooks: [
        { name: 'pre-commit', command: 'sh', args: ['-c', 'go vet ./...'], enabled: true },
      ],
    },
  });

  assert.ok(activeReqs.get('go')?.includes('LSP: gopls'));
  assert.ok(activeReqs.get('go')?.includes('hook: pre-commit'));
  assert.ok(activeReqs.get('cargo')?.includes('harness: RustAgent'));
  assert.ok(activeReqs.get('cargo')?.includes('LSP: rust-analyzer'));
  assert.ok(activeReqs.get('uv')?.includes('harness: Aider'));
  assert.ok(activeReqs.get('uv')?.includes('MCP: fetch-win'));
  assert.ok(activeReqs.get('uv')?.includes('LSP: basedpyright'));
  assert.ok(activeReqs.get('uvx')?.includes('MCP: fetch-win'));
  assert.ok(activeReqs.get('uvx')?.includes('MCP: opencode-arr'));
  assert.ok(activeReqs.get('npx')?.includes('MCP: posix-env'));
});

test('#909: required optional toolchains are promoted to Tier 2 confirm-with-diff and planned on win32/darwin/linux', async () => {
  const tmp = makeTempDir('hm-909-req-');
  try {
    const binDir = path.join(tmp, 'win-bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'winget.exe'), 'MZ', 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(path.join(binDir, 'winget.exe'), 0o755);
    const winEnv = { USERPROFILE: tmp, PATH: binDir, PATHEXT: '.EXE', HM_SANDBOX_ROOT: tmp };
    const diag = runDoctorDiagnostics({
      harnesses: [],
      ecosystem: {
        lsps: [{ id: 'lsp-gopls', name: 'gopls', command: 'gopls', broken: true }],
        mcpServers: [{ name: 'fetch', command: 'uvx', enabled: true, transport: 'stdio' }],
      },
      homeDir: tmp,
      cwd: tmp,
      platform: 'win32',
      pathEnv: binDir,
      env: winEnv,
      readUserPath: () => ({ value: '', kind: 'ExpandString', machine: '' }),
      configFiles: [],
    });

    const goItem = diag.items.find((it) => it.key === 'toolchain:go');
    assert.ok(goItem);
    assert.equal(goItem.severity, 'warn');
    assert.equal(goItem.subtitle, 'required');
    assert.equal(goItem.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
    assert.equal(isItemAutoFixable(goItem), true);
    assert.deepEqual(goItem.actions, ['install-toolchain', 'discover']);
    assert.match(goItem.detail, /required by LSP: gopls/);

    const cargoItem = diag.items.find((it) => it.key === 'toolchain:cargo');
    assert.equal(cargoItem?.fixTier, FIX_TIERS.MANUAL_GUIDED);

    const winBundle = await planDoctorFixes(diag, {
      platform: 'win32',
      pathEnv: binDir,
      env: winEnv,
      cwd: tmp,
      resolveInstallerCommand: (cmd) => ({ ok: cmd === 'winget' }),
    });
    const winGo = winBundle.planned.find((p) => p.key === 'toolchain:go');
    assert.equal(winGo?.summary, 'Install via `winget install --id GoLang.Go -e`');
    // uv + uvx coalesce into one plan
    const winUvPlans = winBundle.planned.filter((p) => p.key === 'toolchain:uv' || p.key === 'toolchain:uvx');
    assert.equal(winUvPlans.length, 1);
    assert.equal(winUvPlans[0].summary, 'Install via `winget install --id astral-sh.uv -e`');
    assert.ok(!winBundle.planned.some((p) => p.key === 'toolchain:cargo'));

    const macBundle = await planDoctorFixes(diag, {
      platform: 'darwin',
      hasBrew: true,
      resolveInstallerCommand: (cmd) => ({ ok: cmd === 'brew' }),
    });
    const macGo = macBundle.planned.find((p) => p.key === 'toolchain:go');
    assert.equal(macGo?.summary, 'Install via `brew install go`');
    assert.ok(!macBundle.planned.some((p) => p.key === 'toolchain:cargo'));
  } finally {
    rmTemp(tmp);
  }
});

test('#909: WSL PATH check preserves /mnt skip while keeping optional unrequired toolchains manual-guided', () => {
  const tmp = makeTempDir('hm-909-wsl-');
  try {
    const res = checkPathAndToolchains({
      platform: 'linux',
      isWsl: true,
      cwd: tmp,
      pathEnv: `/mnt/c/Windows/System32:${tmp}`,
      toolchains: ['node', 'go', 'cargo'],
      harnesses: [],
      ecosystem: { mcpServers: [], lsps: [] },
      hasBrew: true,
    });
    const goItem = res.items.find((it) => it.key === 'toolchain:go');
    const cargoItem = res.items.find((it) => it.key === 'toolchain:cargo');
    const nodeItem = res.items.find((it) => it.key === 'toolchain:node');
    assert.equal(getItemFixTier(goItem), FIX_TIERS.MANUAL_GUIDED);
    assert.equal(getItemFixTier(cargoItem), FIX_TIERS.MANUAL_GUIDED);
    assert.equal(getItemFixTier(nodeItem), FIX_TIERS.CONFIRM_WITH_DIFF);
  } finally {
    rmTemp(tmp);
  }
});

test('#909: TUI Doctor inspector and action menu hide install action for unrequired optional toolchains and show Needed by when required', () => {
  setIconMode('ascii');
  const optionalGo = {
    key: 'toolchain:go',
    kind: 'toolchain',
    severity: 'info',
    fixTier: FIX_TIERS.MANUAL_GUIDED,
    title: 'Toolchain missing: go',
    subtitle: 'optional',
    detail: 'go executable was not found on PATH. Optional — not required by any installed harness, MCP server, or LSP.',
    toolchain: { name: 'go', available: false, path: null, essential: false, required: false, requiredBy: [] },
    discoverQuery: 'go',
    actions: ['discover'],
  };
  const requiredGo = {
    key: 'toolchain:go',
    kind: 'toolchain',
    severity: 'warn',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    title: 'Toolchain missing: go',
    subtitle: 'required',
    detail: 'go executable was not found on PATH (required by LSP: gopls).',
    toolchain: { name: 'go', available: false, path: null, essential: false, required: true, requiredBy: ['LSP: gopls'] },
    installerAvailable: true,
    discoverQuery: 'go',
    actions: ['install-toolchain', 'discover'],
  };

  const makeState = (item) => ({
    tab: 'doctor',
    selected: [0, 0, 0, 0],
    tabFilter: { doctor: 'all' },
    tabSort: { doctor: 'severity' },
    doctorDiagnostics: {
      items: [item],
      toolchains: [{ name: 'node', available: true }, item.toolchain],
      summary: { total: 1, errors: 0, warnings: item.severity === 'warn' ? 1 : 0, info: item.severity === 'info' ? 1 : 0 },
    },
  });

  const optLines = buildDoctorInspectorPanel(makeState(optionalGo), optionalGo, 70, 26).map(stripAnsi).join('\n');
  assert.match(optLines, /optional runtime/i);
  assert.match(optLines, /\[manual\]/);
  assert.match(optLines, /Next Steps:/);
  assert.doesNotMatch(optLines, /(?:\[f\]|\bf)\s+install/);
  assert.match(optLines, /(?:\[i\]|\bi)\s+discover/);

  const reqLines = buildDoctorInspectorPanel(makeState(requiredGo), requiredGo, 70, 26).map(stripAnsi).join('\n');
  assert.match(reqLines, /Needed by.*LSP: gopls/);
  assert.match(reqLines, /\[diff\]/);
  assert.match(reqLines, /(?:\[f\]|\bf)\s+install/);
  assert.match(reqLines, /(?:\[i\]|\bi)\s+discover/);

  // Action menu omits Install for optional unrequired toolchain, includes it for required toolchain
  const makeMenu = (item) => {
    const state = {
      ...makeState(item),
      actionMenu: null,
      harnesses: [],
      ecosystem: { mcpServers: [], lsps: [], hooks: [], skills: [] },
    };
    const ctrl = createActionMenuController({
      state,
      services: {},
      core: {
        render: () => {},
        setNotice: () => {},
        getActiveSelectionIdx: () => 0,
      },
      actions: {
        confirmApplyDoctorItemFix: () => {},
        jumpToDiscoverForInstall: () => {},
      },
    });
    ctrl.openActionMenu();
    return state.actionMenu?.actions || [];
  };

  const optActions = makeMenu(optionalGo);
  assert.ok(!optActions.some((a) => /Install go/i.test(a.label)), 'optional unrequired toolchain must not show Install in action menu');
  assert.ok(optActions.some((a) => /Find in Discover/i.test(a.label)));

  const reqActions = makeMenu(requiredGo);
  assert.ok(reqActions.some((a) => /Install go/i.test(a.label)), 'required toolchain must offer Install in action menu');
});

test('#909: buildOptionalToolchainGuidance and buildTier3RemediationSteps sanitize untrusted tool names safely', () => {
  const dirty = {
    kind: 'toolchain',
    toolchain: { name: 'go; rm -rf /', available: false, essential: false, required: false },
  };
  const steps = buildTier3RemediationSteps(dirty);
  assert.ok(steps.length >= 2);
  for (const s of steps) {
    assert.doesNotMatch(s, /rm -rf/);
  }
  const cleanSteps = buildOptionalToolchainGuidance({
    kind: 'toolchain',
    toolchain: { name: 'go', available: false, essential: false, required: false },
  });
  assert.ok(cleanSteps.some((s) => s.includes('hm install util-go')));
});

test('#909: CLI hm doctor --fix --dry-run --json never plans optional go/cargo/uv/uvx when unused', () => {
  const tmp = makeTempDir('hm-909-cli-');
  try {
    const binDir = path.join(tmp, 'bin');
    const cfgDir = path.join(tmp, 'cfg');
    const cacheDir = path.join(tmp, 'cache');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    // Put essential core tools (node, npm, git) in isolated PATH; omit go, cargo, uv, uvx
    createFakeBin(binDir, 'node');
    createFakeBin(binDir, 'npm');
    createFakeBin(binDir, 'git');

    const env = {
      HOME: tmp,
      USERPROFILE: tmp,
      APPDATA: path.join(tmp, 'appdata'),
      LOCALAPPDATA: path.join(tmp, 'localappdata'),
      XDG_CONFIG_HOME: path.join(tmp, 'xdg-cfg'),
      XDG_DATA_HOME: path.join(tmp, 'xdg-data'),
      HM_CONFIG_DIR: cfgDir,
      HM_NO_AUTO_BACKUP: '1',
      HM_CACHE_DIR: cacheDir,
      HM_SANDBOX_ROOT: tmp,
      HM_OFFLINE: '1',
      NO_COLOR: '1',
      PATH: binDir,
      ...(process.platform === 'win32'
        ? {
            Path: binDir,
            PATHEXT: '.EXE;.CMD;.BAT',
            SystemRoot: process.env.SystemRoot || 'C:\\Windows',
            COMSPEC: process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe',
            TEMP: process.env.TEMP || os.tmpdir(),
            TMP: process.env.TMP || os.tmpdir(),
          }
        : {
            SHELL: '/bin/sh',
            TMPDIR: process.env.TMPDIR || os.tmpdir(),
          }),
    };

    const rawFix = execFileSync(process.execPath, [BIN_PATH, 'doctor', '--fix', '--dry-run', '--json'], {
      env,
      cwd: tmp,
      encoding: 'utf8',
      timeout: 30_000,
    });
    const fixPayload = JSON.parse(rawFix);
    assert.equal(fixPayload.ok, true);
    assert.equal(fixPayload.dryRun, true);
    const plannedTools = (fixPayload.planned || []).filter((p) => p.kind === 'toolchain');
    assert.deepEqual(plannedTools, [], `expected zero optional toolchains planned, got: ${JSON.stringify(plannedTools)}`);

    const skippedGo = (fixPayload.skipped || []).find((s) => s.key === 'toolchain:go');
    assert.ok(skippedGo, 'expected toolchain:go in skipped list');
    assert.equal(skippedGo.fixTier, 'manual-guided');
    assert.match(skippedGo.reason || '', /not required/i);

    const rawDoc = execFileSync(process.execPath, [BIN_PATH, 'doctor', '--json'], {
      env,
      cwd: tmp,
      encoding: 'utf8',
      timeout: 30_000,
    });
    const docPayload = JSON.parse(rawDoc);
    const goDiag = (docPayload.items || []).find((it) => it.key === 'toolchain:go');
    assert.ok(goDiag, 'expected toolchain:go in doctor --json items');
    assert.equal(goDiag.severity, 'info');
    assert.equal(goDiag.fixTier, 'manual-guided');
    const goTool = (docPayload.toolchains || []).find((t) => t.name === 'go');
    assert.equal(goTool?.required, false);
    assert.deepEqual(goTool?.requiredBy, []);
  } finally {
    rmTemp(tmp);
  }
});
});

describe('doctor-path-hygiene-posix-tier-918', () => {
const runDoctorDiagnostics = runDoctorDiagnostics__2;
const checkPathAndToolchains = checkPathAndToolchains__2;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN_PATH = path.resolve(__dirname, '../../bin/hm.js');

function makeTempDir(prefix = 'hm-918-') {
  return makeSharedTempDir(prefix);
}

function withMockPlatform(platform, fn) {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    if (desc) Object.defineProperty(process, 'platform', desc);
  }
}

test('#918: getItemFixTier and isItemAutoFixable gate path-hygiene to win32 only (darwin, linux/WSL -> manual-guided)', () => {
  const deadItem = {
    key: 'path-hygiene:dead',
    kind: 'path-hygiene',
    hygieneKind: 'dead',
    severity: 'warn',
    title: 'PATH has 1 dead directory',
    dirs: ['/opt/does-not-exist/bin'],
  };
  const dupItem = {
    key: 'path-hygiene:duplicates',
    kind: 'path-hygiene',
    hygieneKind: 'duplicates',
    severity: 'info',
    title: 'PATH has 1 duplicate entry',
    dirs: ['/usr/local/bin'],
  };
  const skippedWslItem = {
    key: 'path-hygiene:wsl-skipped',
    kind: 'path-hygiene',
    hygieneKind: 'skipped-wsl',
    severity: 'info',
    title: 'PATH has 1 unprobed WSL UNC entry',
    dirs: ['\\\\wsl.localhost\\Ubuntu\\usr\\bin'],
  };
  const bareItem = { key: 'path-hygiene', kind: 'path-hygiene' };

  assert.equal(FIX_TIER_BY_KIND['path-hygiene'], FIX_TIERS.SAFE_AUTO);

  for (const plat of ['darwin', 'linux']) {
    for (const item of [deadItem, dupItem, skippedWslItem, bareItem]) {
      assert.equal(getItemFixTier(item, { platform: plat }), FIX_TIERS.MANUAL_GUIDED, `opts ${plat} ${item.key}`);
      assert.equal(isItemAutoFixable(item, { platform: plat }), false, `opts ${plat} ${item.key}`);
      assert.equal(
        getItemFixTier({ ...item, platform: plat }),
        FIX_TIERS.MANUAL_GUIDED,
        `item.platform ${plat} ${item.key}`
      );
      assert.equal(isItemAutoFixable({ ...item, platform: plat }), false, `item.platform ${plat} ${item.key}`);
    }

    withMockPlatform(plat, () => {
      assert.equal(getItemFixTier(deadItem), FIX_TIERS.MANUAL_GUIDED);
      assert.equal(isItemAutoFixable(deadItem), false);
      assert.equal(getItemFixTier(dupItem), FIX_TIERS.MANUAL_GUIDED);
      assert.equal(isItemAutoFixable(dupItem), false);
      assert.equal(getItemFixTier(skippedWslItem), FIX_TIERS.MANUAL_GUIDED);
      assert.equal(isItemAutoFixable(skippedWslItem), false);
    });
  }

  // On win32, dead & duplicates remain Tier 1 safe-auto, while skipped-wsl remains manual-guided
  assert.equal(getItemFixTier(deadItem, { platform: 'win32' }), FIX_TIERS.SAFE_AUTO);
  assert.equal(isItemAutoFixable(deadItem, { platform: 'win32' }), true);
  assert.equal(getItemFixTier(dupItem, { platform: 'win32' }), FIX_TIERS.SAFE_AUTO);
  assert.equal(isItemAutoFixable(dupItem, { platform: 'win32' }), true);
  assert.equal(getItemFixTier(skippedWslItem, { platform: 'win32' }), FIX_TIERS.MANUAL_GUIDED);
  assert.equal(isItemAutoFixable(skippedWslItem, { platform: 'win32' }), false);
  assert.equal(getItemFixTier(bareItem, { platform: 'win32' }), FIX_TIERS.SAFE_AUTO);
  assert.equal(isItemAutoFixable(bareItem, { platform: 'win32' }), false);

  withMockPlatform('win32', () => {
    assert.equal(getItemFixTier(deadItem), FIX_TIERS.SAFE_AUTO);
    assert.equal(isItemAutoFixable(deadItem), true);
    assert.equal(getItemFixTier(dupItem), FIX_TIERS.SAFE_AUTO);
    assert.equal(isItemAutoFixable(dupItem), true);
    assert.equal(getItemFixTier(skippedWslItem), FIX_TIERS.MANUAL_GUIDED);
    assert.equal(isItemAutoFixable(skippedWslItem), false);
  });
});

test('#918: runDoctorDiagnostics and planDoctorFixes agree on darwin/linux (manual-guided) and win32 (safe-auto)', async () => {
  const tmp = makeTempDir('hm-918-diag-');
  try {
    const liveDir = path.join(tmp, 'live-bin');
    const deadDir = path.join(tmp, 'missing-bin');
    fs.mkdirSync(liveDir, { recursive: true });

    for (const plat of ['darwin', 'linux']) {
      const diag = runDoctorDiagnostics({
        harnesses: [],
        artifacts: [],
        configFiles: [],
        homeDir: tmp,
        cwd: tmp,
        platform: plat,
        pathEnv: `${liveDir}:${deadDir}:${liveDir}`,
      });
      const hygieneItems = diag.items.filter((it) => it.kind === 'path-hygiene');
      assert.equal(hygieneItems.length, 2, `${plat} should report dead and duplicates`);
      for (const it of hygieneItems) {
        assert.equal(it.fixTier, FIX_TIERS.MANUAL_GUIDED, `${plat} ${it.key} must be manual-guided`);
        assert.deepEqual(it.actions, [], `${plat} ${it.key} must not advertise fix-path-hygiene`);
      }
      assert.equal(diag.summary.byTier['safe-auto'], 0, `${plat} safe-auto count must not include path-hygiene`);

      const bundle = await planDoctorFixes(diag, { platform: plat, kindFilter: 'path-hygiene' });
      assert.equal(bundle.tier1.length, 0);
      assert.equal(bundle.planned.length, 0);
      assert.equal(bundle.skipped.length, 2);
      for (const s of bundle.skipped) {
        assert.equal(s.fixTier, FIX_TIERS.MANUAL_GUIDED);
      }

      const directPlan = await planDoctorFix(hygieneItems[0], { platform: plat });
      assert.equal(directPlan.status, 'skipped');
      assert.equal(directPlan.fixTier, FIX_TIERS.MANUAL_GUIDED);
      assert.match(directPlan.manualGuidance || '', /shell profile/i);
    }

    // Windows keeps Tier 1 safe-auto and consolidates dead + duplicates into one HKCU plan
    const winDiag = runDoctorDiagnostics({
      harnesses: [],
      artifacts: [],
      configFiles: [],
      homeDir: tmp,
      cwd: tmp,
      platform: 'win32',
      pathEnv: `${liveDir};${deadDir};${liveDir};\\\\wsl.localhost\\Ubuntu\\usr\\bin`,
      readUserPath: () => null,
    });
    const winDead = winDiag.items.find((it) => it.key === 'path-hygiene:dead');
    const winDup = winDiag.items.find((it) => it.key === 'path-hygiene:duplicates');
    const winWsl = winDiag.items.find((it) => it.key === 'path-hygiene:wsl-skipped');
    assert.equal(winDead?.fixTier, FIX_TIERS.SAFE_AUTO);
    assert.equal(isItemAutoFixable(winDead), true, 'carried item.platform keeps isItemAutoFixable aligned');
    assert.deepEqual(winDead?.actions, ['fix-path-hygiene']);
    assert.equal(winDup?.fixTier, FIX_TIERS.SAFE_AUTO);
    assert.equal(isItemAutoFixable(winDup), true);
    assert.deepEqual(winDup?.actions, ['fix-path-hygiene']);
    assert.equal(winWsl?.fixTier, FIX_TIERS.MANUAL_GUIDED);
    assert.equal(isItemAutoFixable(winWsl), false);

    // Explicit WSL Linux checkPathAndToolchains run also emits manual-guided non-auto-fixable items
    const wslRes = checkPathAndToolchains({
      platform: 'linux',
      isWsl: true,
      pathEnv: `${liveDir}:${deadDir}:${liveDir}`,
      toolchains: [],
    });
    for (const it of wslRes.items) {
      assert.equal(getItemFixTier(it), FIX_TIERS.MANUAL_GUIDED);
      assert.equal(isItemAutoFixable(it), false);
      assert.deepEqual(it.actions, []);
    }

    let written = null;
    const existingSet = new Set(['c:', 'c:\\tools\\bin']);
    const statFn = (p) =>
      existingSet.has(String(p).replace(/[\\/]+$/, '').toLowerCase()) ? { isDirectory: () => true } : null;
    const adapter = {
      readUserPath: async () => ({ value: 'C:\\Tools\\bin;C:\\Tools\\missing;C:\\Tools\\bin', kind: 'ExpandString' }),
      writeUserPath: async (value, kind) => {
        written = { value, kind };
        return { ok: true };
      },
    };
    const winBundle = await planDoctorFixes(winDiag, {
      platform: 'win32',
      kindFilter: 'path-hygiene',
      statFn,
      winUserPathAdapter: adapter,
      configDir: tmp,
    });
    assert.equal(winBundle.tier1.length, 1);
    assert.equal(winBundle.tier1[0].fixTier, FIX_TIERS.SAFE_AUTO);
    assert.equal(winBundle.skipped.some((s) => s.key === 'path-hygiene:wsl-skipped' && s.fixTier === FIX_TIERS.MANUAL_GUIDED), true);

    const applied = await applyDoctorFix(winBundle.tier1[0], {
      platform: 'win32',
      statFn,
      winUserPathAdapter: adapter,
      configDir: tmp,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.status, 'applied');
    assert.deepEqual(written, { value: 'C:\\Tools\\bin', kind: 'ExpandString' });
  } finally {
    rmTemp(tmp);
  }
});

test('#918: WIN_WRITE_USER_PATH_PS preserves REG_EXPAND_SZ, verifies write, and broadcasts WM_SETTINGCHANGE', () => {
  assert.equal(typeof WIN_WRITE_USER_PATH_PS, 'string');
  assert.match(WIN_WRITE_USER_PATH_PS, /OpenSubKey\('Environment', \$true\)/);
  assert.match(WIN_WRITE_USER_PATH_PS, /DoNotExpandEnvironmentNames/);
  assert.match(WIN_WRITE_USER_PATH_PS, /user32\.dll/i);
  assert.match(WIN_WRITE_USER_PATH_PS, /SendMessageTimeout/);
  assert.match(WIN_WRITE_USER_PATH_PS, /WM_SETTINGCHANGE/);
  assert.match(WIN_WRITE_USER_PATH_PS, /0x001a/i);
  assert.match(WIN_WRITE_USER_PATH_PS, /0xffff/i);
  assert.match(WIN_WRITE_USER_PATH_PS, /'Environment'/);
  assert.match(WIN_WRITE_USER_PATH_PS, /0x0002/);
  // Broadcast must run AFTER registry handle close and before final OK output
  const closeIdx = WIN_WRITE_USER_PATH_PS.indexOf('$k.Close()');
  const bcastIdx = WIN_WRITE_USER_PATH_PS.indexOf('SendMessageTimeout');
  const okIdx = WIN_WRITE_USER_PATH_PS.indexOf("Write-Output 'OK'");
  assert.ok(closeIdx > 0 && bcastIdx > closeIdx && okIdx > bcastIdx);
});

test('#918: splitPathQuoteAware and checkPathAndToolchains handle quoted Windows semicolons and unbalanced quotes', () => {
  assert.deepEqual(splitPathQuoteAware('"C:\\Tools\\dir;with;semi";C:\\Bin;;""; "C:\\Program Files\\App" ', ';'), [
    { raw: '"C:\\Tools\\dir;with;semi"', unquoted: 'C:\\Tools\\dir;with;semi' },
    { raw: 'C:\\Bin', unquoted: 'C:\\Bin' },
    { raw: '"C:\\Program Files\\App"', unquoted: 'C:\\Program Files\\App' },
  ]);
  // Unbalanced quote must not swallow subsequent entries
  assert.deepEqual(splitPathQuoteAware('C:\\weird"dir;C:\\After', ';'), [
    { raw: 'C:\\weird"dir', unquoted: 'C:\\weird"dir' },
    { raw: 'C:\\After', unquoted: 'C:\\After' },
  ]);
  assert.deepEqual(splitPathQuoteAware('"C:\\a;b";C:\\weird"dir;C:\\After', ';'), [
    { raw: '"C:\\a;b"', unquoted: 'C:\\a;b' },
    { raw: 'C:\\weird"dir', unquoted: 'C:\\weird"dir' },
    { raw: 'C:\\After', unquoted: 'C:\\After' },
  ]);
  // Stray mid-entry quote BEFORE a later quoted entry must not merge them
  assert.deepEqual(splitPathQuoteAware('C:\\weird"dir;"C:\\a;b";C:\\Real', ';'), [
    { raw: 'C:\\weird"dir', unquoted: 'C:\\weird"dir' },
    { raw: '"C:\\a;b"', unquoted: 'C:\\a;b' },
    { raw: 'C:\\Real', unquoted: 'C:\\Real' },
  ]);

  const tmp = makeTempDir('hm-918-semi-');
  try {
    const semiDir = path.join(tmp, 'dir;with;semi');
    const deadDir = path.join(tmp, 'absent-dir');
    fs.mkdirSync(semiDir, { recursive: true });
    const fakeTool = path.join(semiDir, 'fake918tool.exe');
    fs.writeFileSync(fakeTool, 'stub', { mode: 0o755 });

    const res = checkPathAndToolchains({
      platform: 'win32',
      delimiter: ';',
      pathEnv: `"${semiDir}";${deadDir};"${semiDir}"`,
      pathExt: '.EXE',
      toolchains: ['fake918tool'],
    });
    assert.deepEqual(res.pathHygiene.validDirs, [semiDir]);
    assert.deepEqual(res.pathHygiene.deadDirs, [deadDir]);
    assert.deepEqual(res.pathHygiene.duplicates, [semiDir]);
    assert.equal(res.toolchains[0].available, true);
    assert.equal(res.toolchains[0].path, fakeTool);
  } finally {
    rmTemp(tmp);
  }
});

test('#918: TUI Doctor inspector only shows [f] clean User PATH on win32', () => {
  const item = {
    key: 'path-hygiene:dead',
    kind: 'path-hygiene',
    hygieneKind: 'dead',
    severity: 'warn',
    title: 'PATH has 1 dead directory',
    dirs: ['/opt/dead/bin'],
  };
  const state = { doctorDiagnostics: { items: [item] } };
  withMockPlatform('darwin', () => {
    const panel = buildDoctorInspectorPanel(state, item, 60, 24);
    const joined = panel.join('\n');
    assert.match(joined, /PATH Hygiene/);
    assert.doesNotMatch(joined, /clean User PATH/);
  });
  withMockPlatform('win32', () => {
    const panel = buildDoctorInspectorPanel(state, item, 60, 24);
    const joined = panel.join('\n');
    assert.match(joined, /clean User PATH/);
  });
});

test('#918: CLI hm doctor --json and hm doctor --fix --dry-run --json agree on POSIX', { skip: process.platform === 'win32' }, () => {
  const tmp = makeTempDir('hm-918-cli-');
  try {
    const home = path.join(tmp, 'home');
    const cfg = path.join(tmp, 'cfg');
    const liveDir = path.join(tmp, 'live-bin');
    const deadDir = path.join(tmp, 'dead-bin');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(cfg, { recursive: true });
    fs.mkdirSync(liveDir, { recursive: true });

    const nodeDir = path.dirname(process.execPath);
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: cfg,
      XDG_DATA_HOME: path.join(tmp, 'data'),
      XDG_CACHE_HOME: path.join(tmp, 'cache'),
      NO_COLOR: '1',
      PATH: `${nodeDir}:${liveDir}:${deadDir}:${liveDir}`,
    };

    const docRun = spawnSync(process.execPath, [BIN_PATH, 'doctor', '--json'], {
      cwd: tmp,
      env,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(docRun.status, 0, docRun.stderr || docRun.stdout);
    const docJson = JSON.parse(docRun.stdout);
    const docHygiene = docJson.items.filter((it) => it.kind === 'path-hygiene');
    assert.ok(docHygiene.some((it) => it.key === 'path-hygiene:dead'));
    assert.ok(docHygiene.some((it) => it.key === 'path-hygiene:duplicates'));
    for (const it of docHygiene) {
      assert.equal(it.fixTier, 'manual-guided', `doctor --json ${it.key} must be manual-guided`);
      assert.equal(it.fixTierBadge, '[manual]');
    }

    const fixRun = spawnSync(
      process.execPath,
      [BIN_PATH, 'doctor', '--fix', 'path-hygiene', '--dry-run', '--json'],
      {
        cwd: tmp,
        env,
        encoding: 'utf8',
        timeout: 30000,
      }
    );
    assert.equal(fixRun.status, 0, fixRun.stderr || fixRun.stdout);
    const fixJson = JSON.parse(fixRun.stdout);
    assert.equal(fixJson.summary.tier1, 0);
    assert.equal(fixJson.planned.length, 0);
    const skippedHygiene = fixJson.skipped.filter((it) => it.kind === 'path-hygiene');
    assert.equal(skippedHygiene.length, 2);
    for (const it of skippedHygiene) {
      assert.equal(it.fixTier, 'manual-guided');
      assert.equal(it.fixTierBadge, '[manual]');
    }
  } finally {
    rmTemp(tmp);
  }
});
});

describe('doctor-path-optional-tool-dir-737', () => {
const runDoctorDiagnostics = runDoctorDiagnostics__2;
const stripAnsi = stripAnsi__2;

function makeTempDir(t) {
  return makeSharedTempDir(t, 'hm-dotnet-path-737-');
}

test('#737 isDefaultOptionalToolPath matches ~/.dotnet/tools across Windows/macOS/Linux/WSL and blocks spoofing', () => {
  const winOpts = { platform: 'win32', env: { USERPROFILE: 'C:\\Users\\alice' } };
  for (const ok of [
    'C:\\Users\\alice\\.dotnet\\tools',
    'c:\\users\\alice\\.dotnet\\tools\\',
    'C:/Users/alice/.dotnet/tools/',
    '"C:\\Users\\alice\\.dotnet\\tools"',
    '%USERPROFILE%\\.dotnet\\tools',
    '%userprofile%/.dotnet/tools/',
    '%HOME%\\.dotnet\\tools',
    '~\\.dotnet\\tools',
  ]) {
    assert.equal(isDefaultOptionalToolPath(ok, winOpts), true, `Expected Windows match: ${ok}`);
  }
  for (const bad of [
    '',
    null,
    undefined,
    'C:\\Users\\bob\\.dotnet\\tools',
    'C:\\Users\\alice\\.dotnet\\tools\\..\\other',
    'C:\\Users\\alice\\.dotnet\\other',
    'C:\\Users\\alice\\.cargo\\bin',
    '%USERPROFILE%\\.dotnet\\tools\\..\\evil',
    '~\\.dotnet\\tools\\..\\evil',
  ]) {
    assert.equal(isDefaultOptionalToolPath(bad, winOpts), false, `Expected Windows non-match: ${String(bad)}`);
  }

  for (const [platform, home] of [
    ['darwin', '/Users/alice'],
    ['linux', '/home/alice'],
  ]) {
    const posixOpts = { platform, env: { HOME: home } };
    for (const ok of [
      `${home}/.dotnet/tools`,
      `${home}/.dotnet/tools/`,
      '~/.dotnet/tools',
      '~/.dotnet/tools/',
      '$HOME/.dotnet/tools',
      '${HOME}/.dotnet/tools',
    ]) {
      assert.equal(isDefaultOptionalToolPath(ok, posixOpts), true, `Expected ${platform} match: ${ok}`);
    }
    for (const bad of [
      `${home.replace('alice', 'bob')}/.dotnet/tools`,
      `${home}/.dotnet/tools/../other`,
      `${home}/.dotnet/tools/../../etc`,
      '~/.dotnet/tools/../other',
      '~/../alice/.dotnet/tools',
      `${home}/.cargo/bin`,
      '.dotnet/tools',
    ]) {
      assert.equal(isDefaultOptionalToolPath(bad, posixOpts), false, `Expected ${platform} non-match: ${bad}`);
    }
  }
});

test('#737 checkPathAndToolchains ignores absent ~/.dotnet/tools while keeping real dead dirs, duplicates, and file collisions', (t) => {
  const tmpHome = makeTempDir(t);
  const existingBin = path.join(tmpHome, 'bin');
  fs.mkdirSync(existingBin);
  const realMissing = path.join(tmpHome, 'definitely-missing-bin');
  const absentDotnetTools = path.join(tmpHome, '.dotnet', 'tools');

  // 1. Windows simulation: absent C:\Users\alice\.dotnet\tools is ignored; real dead dir is still flagged
  const winHome = 'C:\\Users\\alice';
  const winDotnet = `${winHome}\\.dotnet\\tools`;
  const winDead = 'C:\\Tools\\gone-bin';
  const winRes = checkPathAndToolchains({
    platform: 'win32',
    delimiter: ';',
    homeDir: winHome,
    env: { USERPROFILE: winHome },
    pathEnv: `${winDotnet};${winDead}`,
    toolchains: [],
  });
  assert.deepEqual(winRes.pathHygiene.deadDirs, [winDead]);
  assert.equal(winRes.items.some((it) => it.key === 'path-hygiene:dead' && it.detail.includes(winDead)), true);

  const winOnlyDotnet = checkPathAndToolchains({
    platform: 'win32',
    delimiter: ';',
    homeDir: winHome,
    env: { USERPROFILE: winHome },
    pathEnv: winDotnet,
    toolchains: [],
  });
  assert.deepEqual(winOnlyDotnet.pathHygiene.deadDirs, []);
  assert.equal(winOnlyDotnet.items.some((it) => it.key === 'path-hygiene:dead'), false);

  // 2. macOS / Linux / WSL simulation (synthetic POSIX paths work across all host OSes including Windows)
  for (const opts of [
    { platform: 'darwin', isWsl: false, simHome: '/Users/hm-synthetic-alice-737' },
    { platform: 'linux', isWsl: false, simHome: '/home/hm-synthetic-alice-737' },
    { platform: 'linux', isWsl: true, simHome: '/home/hm-synthetic-alice-737' },
  ]) {
    const simDotnet = `${opts.simHome}/.dotnet/tools`;
    const simMissing = `${opts.simHome}/definitely-missing-bin`;
    const res = checkPathAndToolchains({
      platform: opts.platform,
      isWsl: opts.isWsl,
      delimiter: ':',
      homeDir: opts.simHome,
      env: { HOME: opts.simHome },
      pathEnv: `${simDotnet}:${simMissing}`,
      toolchains: [],
    });
    assert.deepEqual(res.pathHygiene.deadDirs, [simMissing], `${opts.platform}/wsl=${opts.isWsl}`);
    const cleanOnly = checkPathAndToolchains({
      platform: opts.platform,
      isWsl: opts.isWsl,
      delimiter: ':',
      homeDir: opts.simHome,
      env: { HOME: opts.simHome },
      pathEnv: simDotnet,
      toolchains: [],
    });
    assert.deepEqual(cleanOnly.pathHygiene.deadDirs, [], `${opts.platform}/wsl=${opts.isWsl} clean`);
    assert.equal(cleanOnly.items.some((it) => it.key === 'path-hygiene:dead'), false);
  }

  // 3. Native-platform real filesystem checks (Windows, macOS, Linux)
  const nativeEnv = process.platform === 'win32' ? { USERPROFILE: tmpHome } : { HOME: tmpHome };
  const nativeBaseOpts = {
    platform: process.platform,
    delimiter: path.delimiter,
    homeDir: tmpHome,
    env: nativeEnv,
    toolchains: [],
  };

  const nativeMixed = checkPathAndToolchains({
    ...nativeBaseOpts,
    pathEnv: [existingBin, absentDotnetTools, realMissing].join(path.delimiter),
  });
  assert.deepEqual(nativeMixed.pathHygiene.deadDirs, [realMissing]);
  assert.equal(nativeMixed.pathHygiene.validDirs.includes(existingBin), true);

  const nativeClean = checkPathAndToolchains({
    ...nativeBaseOpts,
    pathEnv: [existingBin, absentDotnetTools].join(path.delimiter),
  });
  assert.deepEqual(nativeClean.pathHygiene.deadDirs, []);
  assert.equal(nativeClean.items.some((it) => it.key === 'path-hygiene:dead'), false);

  // 4. Duplicate absent ~/.dotnet/tools entries are still caught as duplicates
  const dupRes = checkPathAndToolchains({
    ...nativeBaseOpts,
    pathEnv: [absentDotnetTools, absentDotnetTools].join(path.delimiter),
  });
  assert.deepEqual(dupRes.pathHygiene.deadDirs, []);
  assert.equal(dupRes.pathHygiene.duplicates.length, 1);

  // 5. When ~/.dotnet/tools exists as a regular file (broken collision), still flag it as dead
  fs.mkdirSync(path.join(tmpHome, '.dotnet'), { recursive: true });
  fs.writeFileSync(absentDotnetTools, 'not a dir\n', 'utf8');
  const fileCollision = checkPathAndToolchains({
    ...nativeBaseOpts,
    pathEnv: absentDotnetTools,
  });
  assert.deepEqual(fileCollision.pathHygiene.deadDirs, [absentDotnetTools]);

  // 6. When ~/.dotnet/tools exists as a real directory, include it in validDirs
  fs.unlinkSync(absentDotnetTools);
  fs.mkdirSync(absentDotnetTools);
  const existingDotnet = checkPathAndToolchains({
    ...nativeBaseOpts,
    pathEnv: absentDotnetTools,
  });
  assert.deepEqual(existingDotnet.pathHygiene.deadDirs, []);
  assert.equal(existingDotnet.pathHygiene.validDirs.includes(absentDotnetTools), true);
});

test('#737 runDoctorDiagnostics suppresses false path-pending-restart for ~/.dotnet/tools and clarifies real pending restarts', (t) => {
  const home = makeTempDir(t);
  const winHome = 'C:\\Users\\alice';
  const winDotnet = `${winHome}\\.dotnet\\tools`;

  // Exact issue #737 repro: absent ~\.dotnet\tools in Windows process PATH while absent from registry PATH
  const noFalsePending = runDoctorDiagnostics({
    harnesses: [],
    homeDir: winHome,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: winDotnet,
    env: { USERPROFILE: winHome },
    readUserPath: () => ({ value: 'C:\\Tools\\bin', kind: 'ExpandString', machine: '' }),
  });
  assert.equal(noFalsePending.summary.deadPathDirs, 0);
  assert.equal(noFalsePending.items.some((it) => it.key === 'path-hygiene:dead'), false);
  assert.equal(noFalsePending.items.some((it) => it.kind === 'path-pending-restart'), false);

  // Genuine dead directory already cleaned from saved Windows registry PATH still becomes path-pending-restart
  const realPending = runDoctorDiagnostics({
    harnesses: [],
    homeDir: winHome,
    cwd: home,
    configFiles: [],
    platform: 'win32',
    pathEnv: 'C:\\GoneDir',
    env: { USERPROFILE: winHome },
    readUserPath: () => ({ value: 'C:\\Tools\\bin', kind: 'ExpandString', machine: '' }),
  });
  const pendingItem = realPending.items.find((it) => it.key === 'path-hygiene:dead');
  assert.equal(pendingItem?.kind, 'path-pending-restart');
  assert.equal(pendingItem?.severity, 'info');
  assert.match(pendingItem?.detail || '', /Saved PATH is already clean; open a new terminal to load the saved PATH\./);
});

test('#737 computeCleanedUserPath preserves absent ~/.dotnet/tools and WIN_WRITE_USER_PATH_PS broadcasts WM_SETTINGCHANGE', async (t) => {
  const winHome = 'C:\\Users\\alice';
  const existingDir = 'C:\\Tools\\bin';
  const deadDir = 'C:\\Tools\\gone-bin';
  const existingSet = new Set(['c:', existingDir.toLowerCase()]);
  const statFn = (p) => (existingSet.has(String(p).replace(/[\\/]+$/, '').toLowerCase()) ? { isDirectory: () => true } : null);

  // Preserves %USERPROFILE%\.dotnet\tools and literal C:\Users\alice\.dotnet\tools while pruning deadDir
  const raw = `${existingDir};%USERPROFILE%\\.dotnet\\tools;${deadDir}`;
  const cleaned = computeCleanedUserPath(raw, {
    platform: 'win32',
    homeDir: winHome,
    env: { USERPROFILE: winHome },
    statFn,
  });
  assert.equal(cleaned.changed, true);
  assert.deepEqual(cleaned.removedDead, [deadDir]);
  assert.deepEqual(cleaned.keptEntries, [existingDir, '%USERPROFILE%\\.dotnet\\tools']);

  // Duplicate %USERPROFILE%\.dotnet\tools is deduplicated down to one preserved entry
  const dupCleaned = computeCleanedUserPath('%USERPROFILE%\\.dotnet\\tools;%USERPROFILE%\\.dotnet\\tools', {
    platform: 'win32',
    homeDir: winHome,
    env: { USERPROFILE: winHome },
    statFn: () => {
      const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      throw err;
    },
  });
  assert.equal(dupCleaned.changed, true);
  assert.deepEqual(dupCleaned.removedDead, []);
  assert.deepEqual(dupCleaned.removedDuplicates, ['%USERPROFILE%\\.dotnet\\tools']);
  assert.deepEqual(dupCleaned.keptEntries, ['%USERPROFILE%\\.dotnet\\tools']);

  // When only %USERPROFILE%\.dotnet\tools is absent on disk, planDoctorFix reports noop (already clean)
  const noopPlan = await planDoctorFix(
    {
      key: 'path-hygiene:dead',
      kind: 'path-hygiene',
      hygieneKind: 'dead',
      severity: 'warn',
      title: 'PATH has 1 dead directory',
      dirs: [`${winHome}\\.dotnet\\tools`],
    },
    {
      platform: 'win32',
      homeDir: winHome,
      env: { USERPROFILE: winHome },
      statFn,
      winUserPathAdapter: {
        readUserPath: async () => ({ value: `${existingDir};%USERPROFILE%\\.dotnet\\tools`, kind: 'ExpandString' }),
        writeUserPath: async () => ({ ok: true }),
      },
    }
  );
  assert.equal(noopPlan.ok, true);
  assert.equal(noopPlan.status, 'noop');

  // Real fs.statSync path (native platform): absent ~/.dotnet/tools is kept, while file collision is pruned
  const tmpHome = makeTempDir(t);
  const realExisting = path.join(tmpHome, 'ok-bin');
  fs.mkdirSync(realExisting);
  const absentDotnet = path.join(tmpHome, '.dotnet', 'tools');
  const nativeEnv = process.platform === 'win32' ? { USERPROFILE: tmpHome } : { HOME: tmpHome };
  const nativeRaw = [realExisting, absentDotnet].join(path.delimiter);
  const fsKeep = computeCleanedUserPath(nativeRaw, {
    platform: process.platform,
    homeDir: tmpHome,
    env: nativeEnv,
  });
  assert.equal(fsKeep.changed, false);
  assert.deepEqual(fsKeep.keptEntries, [realExisting, absentDotnet]);

  fs.mkdirSync(path.join(tmpHome, '.dotnet'), { recursive: true });
  fs.writeFileSync(absentDotnet, 'file', 'utf8');
  const fsFileCollision = computeCleanedUserPath(nativeRaw, {
    platform: process.platform,
    homeDir: tmpHome,
    env: nativeEnv,
  });
  assert.equal(fsFileCollision.changed, true);
  assert.deepEqual(fsFileCollision.removedDead, [absentDotnet]);

  // Contract check: WIN_WRITE_USER_PATH_PS broadcasts WM_SETTINGCHANGE ('Environment') after verified registry write
  assert.match(WIN_WRITE_USER_PATH_PS, /SendMessageTimeout/);
  assert.match(WIN_WRITE_USER_PATH_PS, /0x001A/);
  assert.match(WIN_WRITE_USER_PATH_PS, /'Environment'/);
});

test('#737 TUI Doctor renders path-pending-restart with PATH badge and clear saved-PATH status', () => {
  const pendingItem = {
    key: 'path-hygiene:dead',
    kind: 'path-pending-restart',
    hygieneKind: 'dead',
    severity: 'info',
    fixTier: 'manual-guided',
    title: 'PATH has 1 dead directory (pending shell restart)',
    subtitle: 'pending shell restart',
    detail: '1 PATH entry does not exist on disk (e.g. C:\\GoneDir). Saved PATH is already clean; open a new terminal to load the saved PATH.',
    dirs: ['C:\\GoneDir'],
    path: 'C:\\GoneDir',
    actions: [],
  };
  const state = {
    selected: 0,
    inspectorScroll: 0,
    doctorDiagnostics: {
      items: [pendingItem],
      summary: { total: 1, errors: 0, warnings: 0, info: 1 },
    },
  };
  const master = stripAnsi(buildDoctorMasterPanel(state, 72, 16, {}).join('\n'));
  assert.match(master, /PATH/);
  assert.match(master, /\[info\]/);

  const inspector = stripAnsi(buildDoctorInspectorPanel(state, pendingItem, 72, 20, {}).join('\n'));
  assert.match(inspector, /Informational/);
  assert.match(inspector, /Saved PATH updated/);
  assert.match(inspector, /C:\\GoneDir/);
});
});

describe('doctor-posix-saved-path-917', () => {
const runDoctorDiagnostics = runDoctorDiagnostics__2;

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-917-'));
  t.after(() => rmTemp(dir));
  return dir;
}

function offPathHarness(dir, id = 'opencode', name = 'OpenCode') {
  return {
    harnesses: [
      {
        id,
        name,
        installed: true,
        inPath: false,
        activeDir: dir,
        activePath: path.posix.join(dir, id),
        addToPathAction: { dir },
      },
    ],
  };
}

test('#917 detects already-saved unquoted ~/.zshrc export PATH=...:$PATH and downgrades to path-pending-restart', async (t) => {
  const home = tempDir(t);
  const posixHome = '/Users/tester';
  const dir = `${posixHome}/.opencode/bin`;
  fs.writeFileSync(path.join(home, '.zshrc'), `# opencode\nexport PATH=${dir}:$PATH\n`, 'utf8');

  const diag = runDoctorDiagnostics({
    ...offPathHarness(dir),
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'darwin',
    env: { HOME: posixHome, SHELL: '/bin/zsh' },
    pathEnv: '/usr/bin:/bin',
  });

  const item = diag.items.find((it) => it.key === 'path:opencode');
  assert.ok(item, 'expected path:opencode diagnostic item');
  assert.equal(item.kind, 'path-pending-restart');
  assert.equal(item.severity, 'info');
  assert.equal(item.fixTier, 'manual-guided');
  assert.deepEqual(item.actions, []);
  assert.match(item.title, /pending shell restart/);

  // safe-auto fix planner must NOT plan a duplicate PATH mutation
  const plans = await planDoctorFixes({ items: diag.items }, { safeOnly: true, platform: 'darwin' });
  assert.deepEqual(plans.planned, []);
  assert.equal(plans.skipped.some((s) => s.key === 'path:opencode'), true);
});

test('#917 checks ~/.zshrc, ~/.zprofile, ~/.bashrc, and ~/.profile across quoting and $HOME/~/expanded forms', async (t) => {
  const posixHome = '/home/tester';
  const dir = `${posixHome}/.opencode/bin`;
  const spaceDir = `${posixHome}/my tools/bin`;
  const quoteDir = "/opt/agent's bin";

  const cases = [
    { label: 'zsh ~/.zprofile unquoted expanded', shell: '/bin/zsh', profile: '.zprofile', targetDir: dir, line: `export PATH=${dir}:$PATH` },
    { label: 'zsh ~/.zshrc double-quoted $HOME prepend', shell: '/bin/zsh', profile: '.zshrc', targetDir: dir, line: 'export PATH="$HOME/.opencode/bin:$PATH"' },
    { label: 'zsh ~/.zshrc double-quoted ${HOME} append', shell: '/bin/zsh', profile: '.zshrc', targetDir: dir, line: 'export PATH="${PATH}:${HOME}/.opencode/bin"' },
    { label: 'zsh ~/.zshrc conditional ${PATH:+:$PATH}', shell: '/bin/zsh', profile: '.zshrc', targetDir: dir, line: 'export PATH="$HOME/.opencode/bin${PATH:+:$PATH}"' },
    { label: 'zsh ~/.zshrc unquoted tilde prepend', shell: '/bin/zsh', profile: '.zshrc', targetDir: dir, line: 'export PATH=~/.opencode/bin:$PATH' },
    { label: 'zsh ~/.zshrc unquoted tilde append', shell: '/bin/zsh', profile: '.zshrc', targetDir: dir, line: 'export PATH="$PATH":~/.opencode/bin' },
    { label: 'zsh ~/.zshrc trailing slash and inline comment', shell: '/bin/zsh', profile: '.zshrc', targetDir: dir, line: `export PATH=${dir}/:$PATH # installer` },
    { label: 'bash ~/.bashrc unquoted expanded (WSL)', shell: '/bin/bash', profile: '.bashrc', targetDir: dir, line: `export PATH=${dir}:$PATH` },
    { label: 'bash ~/.profile Ubuntu indented PATH without export', shell: '/bin/bash', profile: '.profile', targetDir: dir, line: 'if [ -d "$HOME/.opencode/bin" ]; then\n  PATH="$HOME/.opencode/bin:$PATH"\nfi' },
    { label: 'sh ~/.profile single-quoted append', shell: '/bin/sh', profile: '.profile', targetDir: quoteDir, line: `export PATH="$PATH":'/opt/agent'\\''s bin'` },
    { label: 'dash ~/.profile double-quoted spaces', shell: '/bin/dash', profile: '.profile', targetDir: spaceDir, line: 'export PATH="$PATH:$HOME/my tools/bin"' },
    { label: 'unset SHELL checks ~/.zprofile', shell: '', profile: '.zprofile', targetDir: dir, line: 'export PATH="$HOME/.opencode/bin:$PATH"' },
  ];

  for (const tc of cases) {
    const home = tempDir(t);
    fs.writeFileSync(path.join(home, tc.profile), `${tc.line}\n`, 'utf8');
    const diag = runDoctorDiagnostics({
      ...offPathHarness(tc.targetDir),
      homeDir: home,
      cwd: home,
      configFiles: [],
      platform: 'linux',
      env: { HOME: posixHome, ...(tc.shell ? { SHELL: tc.shell } : {}) },
      pathEnv: '/usr/bin:/bin',
    });
    const item = diag.items.find((it) => it.key === 'path:opencode');
    assert.equal(item?.kind, 'path-pending-restart', tc.label);
    assert.equal(item?.fixTier, 'manual-guided', tc.label);
  }
});

test('#917 keeps path (safe-auto) when profile entry is commented, literal single-quoted var, unknown var, or unrelated', (t) => {
  const posixHome = '/Users/tester';
  const dir = `${posixHome}/.opencode/bin`;
  const negatives = [
    { label: 'commented out export', content: `# export PATH=${dir}:$PATH\n` },
    { label: 'single-quoted literal $HOME', content: `export PATH='$HOME/.opencode/bin':"$PATH"\n` },
    { label: 'single-quoted literal tilde', content: `export PATH='~/.opencode/bin':"$PATH"\n` },
    { label: 'unknown env var', content: 'export PATH="$OTHER_HOME/.opencode/bin:$PATH"\n' },
    { label: 'different directory', content: `export PATH=${posixHome}/.other/bin:$PATH\n` },
    { label: 'unterminated quote', content: `export PATH="${dir}:$PATH\n` },
    { label: 'command-prefix PATH assignment', content: `PATH=${dir}:$PATH some-cmd --flag\n` },
  ];

  for (const tc of negatives) {
    const home = tempDir(t);
    fs.writeFileSync(path.join(home, '.zshrc'), tc.content, 'utf8');
    const diag = runDoctorDiagnostics({
      ...offPathHarness(dir),
      homeDir: home,
      cwd: home,
      configFiles: [],
      platform: 'darwin',
      env: { HOME: posixHome, SHELL: '/bin/zsh' },
      pathEnv: '/usr/bin:/bin',
    });
    const item = diag.items.find((it) => it.key === 'path:opencode');
    assert.equal(item?.kind, 'path', tc.label);
    assert.equal(item?.fixTier, 'safe-auto', tc.label);
  }

  // A command-prefix PATH=... cmd must not wipe earlier saved PATH entries
  const home = tempDir(t);
  fs.writeFileSync(
    path.join(home, '.zshrc'),
    `export PATH=${dir}:$PATH\nPATH=/usr/bin:/bin env\n`,
    'utf8'
  );
  const diag = runDoctorDiagnostics({
    ...offPathHarness(dir),
    homeDir: home,
    cwd: home,
    configFiles: [],
    platform: 'darwin',
    env: { HOME: posixHome, SHELL: '/bin/zsh' },
    pathEnv: '/usr/bin:/bin',
  });
  assert.equal(diag.items.find((it) => it.key === 'path:opencode')?.kind, 'path-pending-restart');
});

test('#917 parsePosixPathAssignment handles mixed quoting, ${PATH:+$PATH:}, and multi-entry PATH lines', () => {
  const home = '/home/tester';
  assert.deepEqual(parsePosixPathAssignment('/a/b:$HOME/.local/bin:~/.opencode/bin:$PATH', home), {
    entries: ['/a/b', '/home/tester/.local/bin', '/home/tester/.opencode/bin'],
    referencesPath: true,
    hasUnknownExpansion: false,
  });
  assert.deepEqual(parsePosixPathAssignment('"${PATH:+$PATH:}$HOME/.opencode/bin"', home), {
    entries: ['/home/tester/.opencode/bin'],
    referencesPath: true,
    hasUnknownExpansion: false,
  });
  assert.deepEqual(parsePosixPathAssignment('"$PATH":\'/opt/a\'\\\'\'b/bin\'', home), {
    entries: ["/opt/a'b/bin"],
    referencesPath: true,
    hasUnknownExpansion: false,
  });
  assert.equal(parsePosixPathAssignment('"/unterminated:$PATH', home), null);
});

test('#917 resolveUserPathProfile targets ~/.profile for sh and dash, and addDirToUserPath appends instead of prepending', async (t) => {
  const home = tempDir(t);
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/bin/sh' } }).profilePath, path.join(home, '.profile'));
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/bin/dash' } }).profilePath, path.join(home, '.profile'));
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/bin/ksh' } }).profilePath, path.join(home, '.profile'));
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/bin/zsh' } }).profilePath, path.join(home, '.zshrc'));
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/bin/bash' } }).profilePath, path.join(home, '.bashrc'));
  assert.equal(resolveUserPathProfile({ isWin: true, homeDir: home, env: { SHELL: '/bin/sh' } }), null);

  if (IS_WIN) return;

  for (const shell of ['/bin/sh', '/bin/dash']) {
    const shHome = tempDir(t);
    const binDir = path.join(shHome, '.opencode', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const prevPath = process.env.PATH;
    try {
      process.env.PATH = '/usr/bin:/bin';
      const lines = [];
      const res = await addDirToUserPath(binDir, (line) => lines.push(line), {
        homeDir: shHome,
        env: { SHELL: shell },
      });
      assert.equal(res.ok, true, lines.join('\n'));
      const profilePath = path.join(shHome, '.profile');
      assert.equal(fs.existsSync(profilePath), true, `${shell} must write ~/.profile`);
      assert.equal(fs.existsSync(path.join(shHome, '.bashrc')), false, `${shell} must NOT write ~/.bashrc`);
      const text = fs.readFileSync(profilePath, 'utf8');
      const quotedBinDir = `'${binDir.replace(/'/g, `'\\''`)}'`;
      assert.ok(
        text.includes(`export PATH="$PATH":${quotedBinDir}`),
        `${shell} must append with export PATH="$PATH":'<dir>', got:\n${text}`
      );
      assert.equal(text.includes(`export PATH=${quotedBinDir}:"$PATH"`), false, 'must not prepend to PATH');
      assert.equal(process.env.PATH, `/usr/bin:/bin:${binDir}`, 'in-process PATH must also append');

      // Re-running is idempotent and does not append a duplicate line
      const res2 = await addDirToUserPath(binDir, () => {}, { homeDir: shHome, env: { SHELL: shell } });
      assert.equal(res2.ok, true);
      const textAfter = fs.readFileSync(profilePath, 'utf8');
      assert.equal(textAfter, text);
    } finally {
      process.env.PATH = prevPath;
    }
  }
});

test('#917 validateSafeUserPathDirTrust allows user-owned 0775 UPG dirs while refusing world-writable, root g+w, and foreign-group dirs', async (t) => {
  const makeFs = (overrides) => ({
    lstatSync: (p) => {
      if (overrides[p]) return overrides[p];
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    },
    realpathSync: (p) => p,
  });
  const dirStat = (uid, gid, mode) => ({
    isSymbolicLink: () => false,
    isDirectory: () => true,
    uid,
    ...(gid === undefined ? {} : { gid }),
    mode,
  });

  const target = '/home/tester/.opencode/bin';
  const item = { key: 'path:opencode', kind: 'path', title: 'OpenCode missing from PATH', addPathDir: target };

  // 1. Default Linux/WSL UPG 0775 user-owned directory & ancestor -> ALLOWED
  const upgFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(1000, 1000, 0o775),
    '/home/tester/.opencode': dirStat(1000, 1000, 0o775),
    '/home/tester/.opencode/bin': dirStat(1000, 1000, 0o775),
  });
  const upgPlan = await planDoctorFix(item, { platform: 'linux', fsOps: upgFs, currentUid: 1000, currentGid: 1000 });
  assert.equal(upgPlan.ok, true, upgPlan.error || '');
  assert.equal(upgPlan.status, 'planned');

  // 2. Missing gid on stat -> REFUSED (must prove genuine Linux UPG)
  const noGidFs = makeFs({
    '/home': dirStat(0, undefined, 0o755),
    '/home/tester': dirStat(1000, undefined, 0o755),
    '/home/tester/.opencode': dirStat(1000, undefined, 0o775),
    '/home/tester/.opencode/bin': dirStat(1000, undefined, 0o775),
  });
  const noGidPlan = await planDoctorFix(item, { platform: 'linux', fsOps: noGidFs, currentUid: 1000 });
  assert.equal(noGidPlan.ok, false);
  assert.match(noGidPlan.error || '', /group\/world-writable/);

  // 2b. macOS shared primary group `staff` (gid 20) 0775 -> REFUSED
  const macStaffFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(501, 20, 0o755),
    '/home/tester/.opencode': dirStat(501, 20, 0o775),
    '/home/tester/.opencode/bin': dirStat(501, 20, 0o775),
  });
  const macStaffPlan = await planDoctorFix(item, { platform: 'darwin', fsOps: macStaffFs, currentUid: 501, currentGid: 20 });
  assert.equal(macStaffPlan.ok, false);
  assert.match(macStaffPlan.error || '', /group\/world-writable/);

  // 2c. Linux shared primary group `users` (gid 100) 0775 -> REFUSED
  const linuxUsersFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(1000, 100, 0o755),
    '/home/tester/.opencode': dirStat(1000, 100, 0o775),
    '/home/tester/.opencode/bin': dirStat(1000, 100, 0o775),
  });
  const linuxUsersPlan = await planDoctorFix(item, {
    platform: 'linux',
    fsOps: linuxUsersFs,
    currentUid: 1000,
    currentGid: 100,
    etcGroupText: 'users:x:100:\n',
    username: 'tester',
  });
  assert.equal(linuxUsersPlan.ok, false);
  assert.match(linuxUsersPlan.error || '', /group\/world-writable/);

  // 2d. Linux /etc/group private group with matching username and no extra members -> ALLOWED; with extra member -> REFUSED
  const etcGroupPrivatePlan = await planDoctorFix(item, {
    platform: 'linux',
    fsOps: upgFs,
    currentUid: 1000,
    currentGid: 1000,
    etcGroupText: 'tester:x:1000:\n',
    username: 'tester',
  });
  assert.equal(etcGroupPrivatePlan.ok, true, etcGroupPrivatePlan.error || '');

  const etcGroupSharedPlan = await planDoctorFix(item, {
    platform: 'linux',
    fsOps: upgFs,
    currentUid: 1000,
    currentGid: 1000,
    etcGroupText: 'tester:x:1000:otheruser\n',
    username: 'tester',
  });
  assert.equal(etcGroupSharedPlan.ok, false);
  assert.match(etcGroupSharedPlan.error || '', /group\/world-writable/);

  // 3. World-writable 0777 leaf -> REFUSED
  const worldFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode/bin': dirStat(1000, 1000, 0o777),
  });
  const worldPlan = await planDoctorFix(item, { platform: 'linux', fsOps: worldFs, currentUid: 1000, currentGid: 1000 });
  assert.equal(worldPlan.ok, false);
  assert.match(worldPlan.error || '', /group\/world-writable/);

  // 4. User-owned 0775 with foreign/shared group -> REFUSED
  const foreignGroupFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode/bin': dirStat(1000, 42, 0o775),
  });
  const foreignGroupPlan = await planDoctorFix(item, {
    platform: 'linux',
    fsOps: foreignGroupFs,
    currentUid: 1000,
    currentGid: 1000,
  });
  assert.equal(foreignGroupPlan.ok, false);
  assert.match(foreignGroupPlan.error || '', /group\/world-writable/);

  // 5. Root-owned 0775 non-sticky directory -> REFUSED
  const rootGwFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode': dirStat(0, 0, 0o775),
    '/home/tester/.opencode/bin': dirStat(1000, 1000, 0o755),
  });
  const rootGwPlan = await planDoctorFix(item, { platform: 'linux', fsOps: rootGwFs, currentUid: 1000, currentGid: 1000 });
  assert.equal(rootGwPlan.ok, false);
  assert.match(rootGwPlan.error || '', /group\/world-writable/);

  // 6. Another user's 0775 directory -> REFUSED
  const otherUserFs = makeFs({
    '/home': dirStat(0, 0, 0o755),
    '/home/tester': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode': dirStat(1000, 1000, 0o755),
    '/home/tester/.opencode/bin': dirStat(2000, 2000, 0o775),
  });
  const otherUserPlan = await planDoctorFix(item, {
    platform: 'linux',
    fsOps: otherUserFs,
    currentUid: 1000,
    currentGid: 1000,
  });
  assert.equal(otherUserPlan.ok, false);
  assert.match(otherUserPlan.error || '', /owned by another user/);

  // 7. Real on-disk chmod 0775 lstat mode bits check on POSIX (without touching real os.homedir())
  if (!IS_WIN) {
    const tmp = tempDir(t);
    const realBin = path.join(tmp, 'bin');
    fs.mkdirSync(realBin, { recursive: true });
    fs.chmodSync(tmp, 0o775);
    fs.chmodSync(realBin, 0o775);
    const realSt = fs.lstatSync(realBin);
    assert.equal(realSt.mode & 0o777, 0o775);
    const asLinuxUpg = (st) => ({
      isSymbolicLink: () => st.isSymbolicLink(),
      isDirectory: () => st.isDirectory(),
      uid: 1000,
      gid: 1000,
      mode: st.mode,
    });
    const mappedFs = makeFs({
      '/home': dirStat(0, 0, 0o755),
      '/home/tester': asLinuxUpg(fs.lstatSync(tmp)),
      '/home/tester/.opencode': asLinuxUpg(fs.lstatSync(tmp)),
      '/home/tester/.opencode/bin': asLinuxUpg(realSt),
    });
    const realPlan = await planDoctorFix(item, {
      platform: 'linux',
      fsOps: mappedFs,
      currentUid: 1000,
      currentGid: 1000,
      etcGroupText: 'tester:x:1000:\n',
      username: 'tester',
    });
    assert.equal(realPlan.ok, true, realPlan.error || '');
    assert.equal(realPlan.status, 'planned');
  }
});
});

describe('doctor-wsl-path-hygiene-925', () => {
const POSIX = { skip: process.platform === 'win32' };
const WSL_DRV_RE = /^\/mnt\/[a-z](?:\/|$)/i;

function isMntDrivePath(p) {
  if (typeof p !== 'string') return false;
  const normalized = path.posix.normalize(p.replace(/\\/g, '/'));
  return WSL_DRV_RE.test(normalized);
}

function fakeDirStat() {
  return /** @type {any} */ ({
    isDirectory: () => true,
    isFile: () => false,
    isSymbolicLink: () => false,
    mode: 0o40755,
  });
}

function makeTempDir(t) {
  return makeSharedTempDir(t, 'hm-925-');
}

test('#925 WSL excludes dead and duplicate /mnt/<drive> entries while flagging real Linux entries and never stat-ing DrvFs', (t) => {
  const existingDirs = new Set(['/usr/local/bin', '/usr/bin', '/mnt/data/bin']);
  const statCalls = [];
  t.mock.method(fs, 'statSync', (p) => {
    const str = String(p);
    statCalls.push(str);
    if (existingDirs.has(str)) return fakeDirStat();
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });

  const pathEnv = [
    '/usr/local/bin',
    '/mnt/c/Program Files/Calibre2/',
    '/mnt/c/Program Files/PowerShell/7',
    '/mnt/c/Program Files/PowerShell/7',
    '/mnt/c/Program Files/PowerShell/7/',
    '" /mnt/c/Program Files/MissingApp/ "',
    '/mnt/D/Tools/bin',
    '/mnt/z',
    '/./mnt/c/Windows/System32',
    '/usr/../mnt/e/Legacy/bin',
    '/nonexistent/linux-tools',
    '/mnt/data/bin',
    '/mnt/data/missing',
    '/usr/local/bin',
    '/usr/bin',
  ].join(':');

  const res = checkPathAndToolchains({
    platform: 'linux',
    isWsl: true,
    cwd: '/home/dev',
    pathEnv,
    toolchains: [],
  });

  assert.deepEqual(res.pathHygiene.validDirs, ['/usr/local/bin', '/mnt/data/bin', '/usr/bin']);
  assert.deepEqual(res.pathHygiene.deadDirs, ['/nonexistent/linux-tools', '/mnt/data/missing']);
  assert.deepEqual(res.pathHygiene.duplicates, ['/usr/local/bin']);

  const deadItem = res.items.find((it) => it.key === 'path-hygiene:dead');
  const dupItem = res.items.find((it) => it.key === 'path-hygiene:duplicates');
  assert.ok(deadItem, 'real Linux dead dirs should still emit path-hygiene:dead');
  assert.equal(deadItem.severity, 'warn');
  assert.deepEqual(deadItem.dirs, ['/nonexistent/linux-tools', '/mnt/data/missing']);
  assert.ok(dupItem, 'real Linux duplicates should still emit path-hygiene:duplicates');
  assert.equal(dupItem.severity, 'info');
  assert.deepEqual(dupItem.dirs, ['/usr/local/bin']);

  // Verify statSafe/fs.statSync never touched any /mnt/<drive> path.
  assert.deepEqual(
    statCalls.filter((p) => isMntDrivePath(p)),
    [],
    `Unexpected DrvFs statSync call(s): ${statCalls.filter((p) => isMntDrivePath(p)).join(', ')}`
  );
  assert.ok(statCalls.includes('/usr/local/bin'));
  assert.ok(statCalls.includes('/nonexistent/linux-tools'));
  assert.ok(statCalls.includes('/mnt/data/missing'));
});

test('#925 WSL PATH with only valid Linux dirs and dead/duplicate /mnt/<drive> entries emits no path-hygiene findings', (t) => {
  const existingDirs = new Set(['/usr/local/bin', '/usr/bin']);
  const statCalls = [];
  t.mock.method(fs, 'statSync', (p) => {
    const str = String(p);
    statCalls.push(str);
    if (existingDirs.has(str)) return fakeDirStat();
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });

  const pathEnv = [
    '/usr/local/bin',
    '/usr/bin',
    '.',
    '/mnt/c/Program Files/Calibre2/',
    '/mnt/c/Program Files/PowerShell/7',
    '/mnt/c/Program Files/PowerShell/7',
    '/mnt/c/Windows/System32',
  ].join(':');

  const res = checkPathAndToolchains({
    platform: 'linux',
    isWsl: true,
    cwd: '/mnt/c/Users/dev/project',
    pathEnv,
    toolchains: [],
  });

  assert.deepEqual(res.pathHygiene.validDirs, ['/usr/local/bin', '/usr/bin']);
  assert.deepEqual(res.pathHygiene.deadDirs, []);
  assert.deepEqual(res.pathHygiene.duplicates, []);
  assert.equal(res.items.some((it) => it.kind === 'path-hygiene'), false);
  assert.deepEqual(statCalls.filter((p) => isMntDrivePath(p)), []);
});

test('#925 non-WSL Linux, macOS, and Windows keep their respective PATH hygiene behavior', (t) => {
  const existingDirs = new Set(['/usr/bin']);
  const statCalls = [];
  t.mock.method(fs, 'statSync', (p) => {
    const str = String(p);
    statCalls.push(str);
    if (existingDirs.has(str)) return fakeDirStat();
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  });

  const linuxPath = [
    '/usr/bin',
    '/mnt/c/Program Files/Calibre2/',
    '/mnt/c/Program Files/PowerShell/7',
    '/mnt/c/Program Files/PowerShell/7',
  ].join(':');

  // Plain non-WSL Linux still stats and checks /mnt/c/... entries.
  const plainLinux = checkPathAndToolchains({
    platform: 'linux',
    isWsl: false,
    pathEnv: linuxPath,
    toolchains: [],
  });
  assert.deepEqual(plainLinux.pathHygiene.deadDirs, [
    '/mnt/c/Program Files/Calibre2/',
    '/mnt/c/Program Files/PowerShell/7',
  ]);
  assert.deepEqual(plainLinux.pathHygiene.duplicates, ['/mnt/c/Program Files/PowerShell/7']);
  assert.ok(statCalls.some((p) => isMntDrivePath(p)), 'non-WSL Linux should stat /mnt/c/... normally');

  // macOS ignores isWsl: true and checks /mnt/c/... normally.
  statCalls.length = 0;
  const macRes = checkPathAndToolchains({
    platform: 'darwin',
    isWsl: true,
    pathEnv: linuxPath,
    toolchains: [],
  });
  assert.equal(macRes.pathHygiene.deadDirs.includes('/mnt/c/Program Files/Calibre2/'), true);
  assert.equal(macRes.pathHygiene.duplicates.includes('/mnt/c/Program Files/PowerShell/7'), true);

  // Windows ignores isWsl: true and skips WSL UNC paths without stat-ing them.
  statCalls.length = 0;
  const winRes = checkPathAndToolchains({
    platform: 'win32',
    isWsl: true,
    pathEnv: '\\\\wsl.localhost\\Ubuntu\\usr\\bin;C:\\MissingTools',
    toolchains: [],
  });
  assert.deepEqual(winRes.pathHygiene.unprobedDirs, ['\\\\wsl.localhost\\Ubuntu\\usr\\bin']);
  assert.deepEqual(winRes.pathHygiene.deadDirs, ['C:\\MissingTools']);
  assert.equal(statCalls.some((p) => p.includes('wsl.localhost')), false);
});

test('#925 runDoctorDiagnostics forwards isWsl to path-hygiene checks and skips /mnt/<drive> DrvFs stat calls', (t) => {
  const originalStatSync = fs.statSync;
  const existingDirs = new Set(['/usr/local/bin']);
  const mntStatCalls = [];
  t.mock.method(fs, 'statSync', (p, ...rest) => {
    const str = String(p);
    if (isMntDrivePath(str)) {
      mntStatCalls.push(str);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    if (existingDirs.has(str)) return fakeDirStat();
    if (str === '/nonexistent/linux-only-925') {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return originalStatSync(p, ...rest);
  });

  const pathEnv = [
    '/usr/local/bin',
    '/mnt/c/Program Files/Calibre2/',
    '/mnt/c/Program Files/PowerShell/7',
    '/mnt/c/Program Files/PowerShell/7',
    '/nonexistent/linux-only-925',
    '/usr/local/bin',
  ].join(':');

  const wslDiag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    configFiles: [],
    homeDir: null,
    cwd: null,
    platform: 'linux',
    isWsl: true,
    pathEnv,
    env: { PATH: pathEnv },
  });

  assert.deepEqual(mntStatCalls, [], 'runDoctorDiagnostics must not stat /mnt/<drive> paths under WSL');
  assert.deepEqual(wslDiag.pathHygiene.deadDirs, ['/nonexistent/linux-only-925']);
  assert.deepEqual(wslDiag.pathHygiene.duplicates, ['/usr/local/bin']);
  assert.equal(wslDiag.summary.deadPathDirs, 1);
  assert.equal(wslDiag.summary.duplicatePathDirs, 1);
  const deadItem = wslDiag.items.find((it) => it.key === 'path-hygiene:dead');
  const dupItem = wslDiag.items.find((it) => it.key === 'path-hygiene:duplicates');
  assert.deepEqual(deadItem?.dirs, ['/nonexistent/linux-only-925']);
  assert.deepEqual(dupItem?.dirs, ['/usr/local/bin']);

  // With isWsl: false, runDoctorDiagnostics reports /mnt/c/... entries normally.
  const plainDiag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    configFiles: [],
    homeDir: null,
    cwd: null,
    platform: 'linux',
    isWsl: false,
    pathEnv,
    env: { PATH: pathEnv },
  });
  assert.ok(mntStatCalls.length > 0, 'non-WSL runDoctorDiagnostics should stat /mnt/c/... entries');
  assert.ok(plainDiag.pathHygiene.deadDirs.includes('/mnt/c/Program Files/Calibre2/'));
  assert.ok(plainDiag.pathHygiene.duplicates.includes('/mnt/c/Program Files/PowerShell/7'));
});

test('#925 POSIX filesystem check: real Linux valid/dead/duplicate dirs work alongside skipped /mnt/<drive> entries', POSIX, (t) => {
  const root = makeTempDir(t);
  const validDir = path.join(root, 'bin');
  const deadDir = path.join(root, 'gone');
  fs.mkdirSync(validDir);
  const tool = path.join(validDir, 'demo-tool');
  fs.writeFileSync(tool, '#!/bin/sh\n', { mode: 0o755 });

  const originalStatSync = fs.statSync;
  const mntStats = [];
  t.mock.method(fs, 'statSync', (p, ...rest) => {
    const str = String(p);
    if (isMntDrivePath(str)) mntStats.push(str);
    return originalStatSync(p, ...rest);
  });

  const res = checkPathAndToolchains({
    platform: 'linux',
    isWsl: true,
    cwd: root,
    pathEnv: [
      validDir,
      '/mnt/c/Program Files/Calibre2/',
      '/mnt/c/Program Files/PowerShell/7',
      '/mnt/c/Program Files/PowerShell/7',
      deadDir,
      `${validDir}/`,
    ].join(':'),
    toolchains: ['demo-tool'],
  });

  assert.deepEqual(mntStats, []);
  assert.deepEqual(res.pathHygiene.validDirs, [validDir]);
  assert.deepEqual(res.pathHygiene.deadDirs, [deadDir]);
  assert.deepEqual(res.pathHygiene.duplicates, [`${validDir}/`]);
  assert.equal(res.toolchains[0].available, true);
  assert.equal(res.toolchains[0].path, tool);
});
});

describe('doctor-arch-x64-only-735', () => {
// Regression tests for #735: x64-only upstream binaries on ARM64 report severity 'info' in Doctor.



function makeScannedX64Harness(id, platform = 'win32') {
  const entry = getHarnessById(id);
  assert.ok(entry, `Expected catalog entry for ${id}`);
  const archEval = { arch: 'x64', hostArch: 'arm64', status: 'emulated', mismatch: true };
  const activePath =
    platform === 'win32'
      ? `C:\\Users\\dev\\.local\\bin\\${id}.exe`
      : `/usr/local/bin/${id}`;
  const item = {
    ...entry,
    installed: true,
    inPath: true,
    source: 'binary on PATH',
    activePath,
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    archMismatch: true,
    archLabel: 'x64 (emulated on arm64)',
    archNote: buildArchNote(entry, archEval, null, { platform }),
    duplicates: [],
  };
  item.fixArchAction = buildFixArchAction(item, archEval, { platform });
  return item;
}

function makeScannedX64DesktopApp(id, platform = 'win32') {
  const entry = DESKTOP_CATALOG.find((e) => e.id === id);
  assert.ok(entry, `Expected desktop catalog entry for ${id}`);
  const archEval = { arch: 'x64', hostArch: 'arm64', status: 'emulated', mismatch: true };
  const archNote = buildDesktopArchNote(entry, archEval, { platform });
  return {
    ...entry,
    installed: true,
    version: '0.9.5',
    source: platform === 'win32' ? 'Program Files' : 'Applications',
    installPath: platform === 'win32' ? `C:\\Program Files\\${id}\\${id}.exe` : `/Applications/${id}.app`,
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    archMismatch: true,
    archLabel: 'x64 (emulated on arm64)',
    archNote,
    arm64Note: archNote,
  };
}

test('#735 isX64OnlyUpstreamArch: classifies Windows/macOS/Linux/WSL and edge cases accurately', () => {
  const herdr = makeScannedX64Harness('herdr', 'win32');
  const goose = makeScannedX64Harness('goose', 'win32');
  const herdrDesktop = makeScannedX64DesktopApp('herdr-desktop', 'win32');
  const trae = makeScannedX64DesktopApp('trae', 'win32');

  // Windows ARM64: x64-only harnesses and desktop apps classify as informational upstream x64-only
  assert.equal(isX64OnlyUpstreamArch(herdr, { platform: 'win32' }), true);
  assert.equal(isX64OnlyUpstreamArch(goose, { platform: 'win32' }), true);
  assert.equal(isX64OnlyUpstreamArch(herdrDesktop, { platform: 'win32' }), true);
  assert.equal(isX64OnlyUpstreamArch(trae, { platform: 'win32' }), true);

  // macOS Apple Silicon & Linux/WSL ARM64: win32-scoped entries must NOT be suppressed as x64-only
  for (const plat of ['darwin', 'linux']) {
    assert.equal(isX64OnlyUpstreamArch(herdr, { platform: plat }), false, `herdr must stay warn on ${plat}`);
    assert.equal(isX64OnlyUpstreamArch(goose, { platform: plat }), false, `goose must stay warn on ${plat}`);
    assert.equal(isX64OnlyUpstreamArch(herdrDesktop, { platform: plat }), false, `herdr-desktop must stay warn on ${plat}`);
    assert.equal(isX64OnlyUpstreamArch(trae, { platform: plat }), false, `trae must stay warn on ${plat}`);
  }

  // Platform-specific macOS/Linux x64-only entries honor arm64NotePlatforms
  const macOnlyApp = {
    id: 'custom-mac-x64',
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    arm64NativeStatus: 'x64-only',
    arm64NotePlatforms: ['darwin'],
  };
  assert.equal(isX64OnlyUpstreamArch(macOnlyApp, { platform: 'darwin' }), true);
  assert.equal(isX64OnlyUpstreamArch(macOnlyApp, { platform: 'win32' }), false);
  assert.equal(isX64OnlyUpstreamArch(macOnlyApp, { platform: 'linux' }), false);

  const linuxOnlyTool = {
    id: 'custom-linux-x64',
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    arm64NativeStatus: 'x64-only',
    arm64NotePlatforms: ['linux'],
  };
  assert.equal(isX64OnlyUpstreamArch(linuxOnlyTool, { platform: 'linux' }), true);
  assert.equal(isX64OnlyUpstreamArch(linuxOnlyTool, { platform: 'win32' }), false);

  // Platform-agnostic x64-only entry (no arm64NotePlatforms) applies across ARM64 hosts
  const allPlatX64Only = {
    id: 'custom-any-x64',
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    arm64NativeStatus: 'x64-only',
  };
  for (const plat of ['win32', 'darwin', 'linux']) {
    assert.equal(isX64OnlyUpstreamArch(allPlatX64Only, { platform: plat }), true);
  }

  // Minimal harness fixture (without copied catalog fields) uses HARNESS_CATALOG fallback
  const minimalHerdr = { id: 'herdr', arch: 'x64', hostArch: 'arm64', archStatus: 'emulated', archMismatch: true };
  assert.equal(isX64OnlyUpstreamArch(minimalHerdr, { platform: 'win32' }), true);
  assert.equal(isX64OnlyUpstreamArch(minimalHerdr, { platform: 'darwin' }), false);

  // Explicit override on target takes precedence over catalog entry
  assert.equal(
    isX64OnlyUpstreamArch({ ...minimalHerdr, arm64NativeStatus: 'native' }, { platform: 'win32' }),
    false
  );

  // Non-x64-only harness stays false
  assert.equal(
    isX64OnlyUpstreamArch(
      { id: 'claude', arch: 'x64', hostArch: 'arm64', archStatus: 'emulated', archMismatch: true },
      { platform: 'win32' }
    ),
    false
  );

  // Incompatible binaries are never downgraded to info
  assert.equal(
    isX64OnlyUpstreamArch({ ...herdr, archStatus: 'incompatible' }, { platform: 'win32' }),
    false
  );

  // Actionable fixes (available or runnable cmd) are never downgraded to info
  assert.equal(
    isX64OnlyUpstreamArch(
      { ...herdr, fixArchAction: { available: true, cmd: 'npm', args: ['i', '-g', 'herdr@latest'] } },
      { platform: 'win32' }
    ),
    false
  );
  assert.equal(
    isX64OnlyUpstreamArch(
      { ...herdr, fixArchAction: { available: false, isCheckOnly: true, cmd: 'npm', args: ['view'] } },
      { platform: 'win32' }
    ),
    false
  );

  // Script runtime emulation (js/x64, py/x64) is user-fixable via native runtime, never x64-only info
  assert.equal(
    isX64OnlyUpstreamArch({ ...herdr, arch: 'js/x64' }, { platform: 'win32' }),
    false
  );
  assert.equal(
    isX64OnlyUpstreamArch({ ...herdr, arch: 'py/x64' }, { platform: 'win32' }),
    false
  );

  // Non-x64 architecture (e.g., x86) and non-arm64 host return false
  assert.equal(
    isX64OnlyUpstreamArch({ ...herdr, arch: 'x86' }, { platform: 'win32' }),
    false
  );
  assert.equal(
    isX64OnlyUpstreamArch({ ...herdr, hostArch: 'x64' }, { platform: 'win32' }),
    false
  );
});

test('#735 runDoctorDiagnostics & computeInMemoryDoctorDiagnostics: emit info for x64-only on win32/arm64 and keep warn/error for actionable/incompatible', () => {
  const herdrWin = makeScannedX64Harness('herdr', 'win32');
  const gooseWin = makeScannedX64Harness('goose', 'win32');
  const claudeActionable = {
    id: 'claude',
    name: 'Claude Code',
    installed: true,
    inPath: true,
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    archMismatch: true,
    archNote: 'Installed binary is x64 on a arm64 host (running emulated)',
    activePath: 'C:\\Users\\dev\\.local\\bin\\claude.exe',
    fixArchAction: {
      available: true,
      label: 'npm install -g --cpu=arm64 @anthropic-ai/claude-code@latest',
      cmd: 'npm',
      args: ['install', '-g', '--cpu=arm64', '@anthropic-ai/claude-code@latest'],
    },
  };
  const incompatibleCli = {
    id: 'legacy-cli',
    name: 'Legacy CLI',
    installed: true,
    inPath: true,
    arch: 'ppc',
    hostArch: 'arm64',
    archStatus: 'incompatible',
    archMismatch: true,
    activePath: 'C:\\Users\\dev\\bin\\legacy.exe',
    fixArchAction: null,
  };
  const herdrDesktop = makeScannedX64DesktopApp('herdr-desktop', 'win32');
  const traeDesktop = makeScannedX64DesktopApp('trae', 'win32');
  const vscodeEmulated = {
    id: 'vscode',
    name: 'VS Code',
    installed: true,
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    archMismatch: true,
    installPath: 'C:\\Users\\dev\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe',
  };

  const fullDiag = runDoctorDiagnostics({
    harnesses: [herdrWin, gooseWin, claudeActionable, incompatibleCli],
    desktopInfo: { installed: [herdrDesktop, traeDesktop, vscodeEmulated] },
    detectDesktopApps: true,
    platform: 'win32',
    configFiles: [],
    pathEnv: '',
    homeDir: null,
  });

  const memDiag = computeInMemoryDoctorDiagnostics({
    harnesses: [herdrWin, gooseWin, claudeActionable, incompatibleCli],
    desktopInfo: { installed: [herdrDesktop, traeDesktop, vscodeEmulated] },
    detectDesktopApps: true,
    platform: 'win32',
  });

  for (const [label, diag] of [
    ['runDoctorDiagnostics', fullDiag],
    ['computeInMemoryDoctorDiagnostics', memDiag],
  ]) {
    const byKey = new Map(diag.items.map((it) => [it.key, it]));

    // x64-only harnesses and desktop apps -> severity 'info', subtitle 'x64-only', no fix actions
    for (const key of ['arch:herdr', 'arch:goose', 'arch-app:herdr-desktop', 'arch-app:trae']) {
      const it = byKey.get(key);
      assert.ok(it, `${label}: expected ${key}`);
      assert.equal(it.severity, 'info', `${label}: ${key} must be severity 'info' on win32/arm64`);
      assert.equal(it.subtitle, 'x64-only', `${label}: ${key} must use subtitle 'x64-only'`);
      assert.deepEqual(it.actions, [], `${label}: ${key} must have no mutating actions`);
      assert.equal(it.fixTier, 'manual-guided', `${label}: ${key} must remain manual-guided`);
      assert.equal(isX64OnlyArchFinding(it, { platform: 'win32' }), true);
    }
    assert.match(byKey.get('arch:herdr').detail, /Prism emulation/i);

    // Actionable emulated harness -> severity 'warn', subtitle 'fixable'
    const claudeItem = byKey.get('arch:claude');
    assert.equal(claudeItem.severity, 'warn', `${label}: actionable arch mismatch must stay warn`);
    assert.equal(claudeItem.subtitle, 'fixable');
    assert.deepEqual(claudeItem.actions, ['fix-arch']);

    // Emulated desktop app with native ARM64 builds available -> severity 'warn', subtitle 'emulated'
    const vscodeItem = byKey.get('arch-app:vscode');
    assert.equal(vscodeItem.severity, 'warn', `${label}: vscode x64 on arm64 must stay warn`);
    assert.equal(vscodeItem.subtitle, 'emulated');

    // Incompatible binary -> severity 'error', subtitle 'incompatible'
    const legacyItem = byKey.get('arch:legacy-cli');
    assert.equal(legacyItem.severity, 'error', `${label}: incompatible binary must stay error`);
    assert.equal(legacyItem.subtitle, 'incompatible');
    assert.deepEqual(legacyItem.actions, []);
  }

  // Only x64-only items -> zero warnings and zero errors in summary (so --strict won't fail)
  const cleanX64Only = computeInMemoryDoctorDiagnostics({
    harnesses: [herdrWin, gooseWin],
    desktopInfo: { installed: [herdrDesktop] },
    detectDesktopApps: true,
    platform: 'win32',
  });
  assert.equal(cleanX64Only.summary.errors, 0);
  assert.equal(cleanX64Only.summary.warnings, 0);
  assert.equal(cleanX64Only.summary.info, 3);

  // On macOS/Linux ARM64, win32-only herdr stays 'warn' (Rosetta 2 / Linux emulation warning)
  for (const plat of ['darwin', 'linux']) {
    const herdrNonWin = makeScannedX64Harness('herdr', plat);
    const nonWinDiag = computeInMemoryDoctorDiagnostics({
      harnesses: [herdrNonWin],
      platform: plat,
    });
    const item = nonWinDiag.items.find((it) => it.key === 'arch:herdr');
    assert.ok(item);
    assert.equal(item.severity, 'warn', `herdr x64 on ${plat}/arm64 must stay warn`);
    assert.notEqual(item.subtitle, 'x64-only', `herdr x64 on ${plat}/arm64 must not be labeled x64-only`);
  }
});

test('#735 TUI Doctor: renders info badge/inspector for x64-only without fake [f] check update hint', () => {
  const prevTheme = getTheme()?.id || 'copper-slate';
  const prevIcon = getIconMode() || 'unicode';
  try {
    setTheme('copper-slate');
    setIconMode('unicode');

    const herdrWin = makeScannedX64Harness('herdr', 'win32');
    const herdrItem = buildHarnessArchDoctorItem(herdrWin, { platform: 'win32' });
    assert.equal(herdrItem.severity, 'info');

    // Fallback item builder in TUI Doctor uses platform and classifies herdr as info
    const fallbackItems = getDoctorDisplayItems({
      platform: 'win32',
      harnesses: [herdrWin],
      artifacts: [],
      tabFilter: { doctor: 'all' },
      tabSort: { doctor: 'severity' },
    });
    assert.equal(fallbackItems.length, 1);
    assert.equal(fallbackItems[0].severity, 'info');
    assert.equal(fallbackItems[0].subtitle, 'x64-only');

    // Master list renders info arch badge (○ arch) instead of warning icon (⚠ arch)
    const state = {
      platform: 'win32',
      harnesses: [herdrWin],
      artifacts: [],
      tabFilter: { doctor: 'all' },
      tabSort: { doctor: 'severity' },
      selected: [0, 0, 0, 0],
      scroll: [0, 0, 0, 0],
      doctorDiagnostics: {
        items: [herdrItem],
        summary: { errors: 0, warnings: 0, info: 1, total: 1 },
      },
    };
    const masterLines = buildDoctorMasterPanel(state, 96, 18, {});
    const masterPlain = stripAnsi(masterLines.join('\n'));
    assert.ok(masterPlain.includes('○ arch'), `Expected info arch badge in master list:\n${masterPlain}`);
    assert.equal(masterPlain.includes('⚠ arch'), false, 'x64-only info finding must not show warning icon');

    // Inspector shows x64-only (emulated), Prism detail, and MUST NOT advertise [f] check update when cmd is null
    const inspLines = buildDoctorInspectorPanel(state, herdrItem, 64, 24);
    const inspPlain = stripAnsi(inspLines.join('\n'));
    const inspFlat = inspPlain.replace(/\s+/g, ' ');
    assert.ok(inspPlain.includes('x64-only (emulated)'), `Expected x64-only header tag:\n${inspPlain}`);
    assert.ok(inspFlat.includes('Prism') && inspFlat.includes('emulation'), `Expected Prism detail:\n${inspPlain}`);
    assert.equal(
      inspPlain.includes('check update'),
      false,
      `Inspector must not advertise [f] check update when fixArchAction.cmd is null:\n${inspPlain}`
    );

    // Actionable warn item still advertises [f] reinstall arm64 and arch mismatch tag
    const fixableItem = buildHarnessArchDoctorItem(
      {
        id: 'codex',
        name: 'Codex CLI',
        installed: true,
        arch: 'x64',
        hostArch: 'arm64',
        archStatus: 'emulated',
        archMismatch: true,
        activePath: '/usr/local/bin/codex',
        fixArchAction: {
          available: true,
          label: 'npm install -g --cpu=arm64 @openai/codex@latest',
          cmd: 'npm',
          args: ['install', '-g', '--cpu=arm64', '@openai/codex@latest'],
        },
      },
      { platform: 'darwin' }
    );
    const fixInspPlain = stripAnsi(buildDoctorInspectorPanel(state, fixableItem, 64, 24).join('\n'));
    assert.ok(fixInspPlain.includes('arch mismatch'), `Expected arch mismatch tag:\n${fixInspPlain}`);
    assert.ok(fixInspPlain.includes('reinstall arm64'), `Expected reinstall arm64 hint:\n${fixInspPlain}`);

    // Incompatible error item renders error header and badge
    const errItem = buildDesktopArchDoctorItem(
      {
        id: 'legacy-app',
        name: 'Legacy App',
        arch: 'ppc',
        hostArch: 'arm64',
        archStatus: 'incompatible',
        archMismatch: true,
        installPath: '/Applications/Legacy.app',
      },
      { platform: 'darwin' }
    );
    assert.equal(errItem.severity, 'error');
    const errInspPlain = stripAnsi(buildDoctorInspectorPanel(state, errItem, 64, 24).join('\n'));
    assert.ok(errInspPlain.includes('incompatible arch'), `Expected incompatible arch tag:\n${errInspPlain}`);
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
  }
});

test('#735 buildTier3RemediationSteps: gives upstream-waiting guidance for x64-only info and keeps reinstall steps for warn/error', () => {
  const herdrWin = makeScannedX64Harness('herdr', 'win32');
  const herdrItem = buildHarnessArchDoctorItem(herdrWin, { platform: 'win32' });
  const x64OnlySteps = buildTier3RemediationSteps(herdrItem);
  assert.ok(x64OnlySteps.length >= 2);
  assert.match(x64OnlySteps.join(' '), /x64-only|no immediate action/i);
  assert.match(x64OnlySteps.join(' '), /upstream/i);

  const actionableWarnItem = buildHarnessArchDoctorItem(
    {
      id: 'claude',
      name: 'Claude Code',
      installed: true,
      arch: 'x64',
      hostArch: 'arm64',
      archStatus: 'emulated',
      archMismatch: true,
      activePath: '/usr/local/bin/claude',
    },
    { platform: 'darwin' }
  );
  const warnSteps = buildTier3RemediationSteps(actionableWarnItem);
  assert.match(warnSteps.join(' '), /Reinstall the native host-architecture build/i);

  // An item already classified as 'warn' (e.g. Herdr on darwin/arm64) must keep reinstall steps even when evaluated with win32 opts
  const herdrDarwinWarn = buildHarnessArchDoctorItem(makeScannedX64Harness('herdr', 'darwin'), { platform: 'darwin' });
  assert.equal(herdrDarwinWarn.severity, 'warn');
  assert.equal(isX64OnlyArchFinding(herdrDarwinWarn, { platform: 'win32' }), false);
  const darwinWarnSteps = buildTier3RemediationSteps(herdrDarwinWarn);
  assert.match(darwinWarnSteps.join(' '), /Reinstall the native host-architecture build/i);
});

test('#735 buildDoctorReport: emits [INFO] and 0 warning(s) for Herdr x64-only on Windows ARM64', () => {
  const herdrWin = makeScannedX64Harness('herdr', 'win32');
  const diag = computeInMemoryDoctorDiagnostics({
    harnesses: [herdrWin],
    platform: 'win32',
  });
  const md = buildDoctorReport({
    appVersion: '2.15.0',
    platform: 'win32',
    arch: 'arm64',
    harnesses: [herdrWin],
    diagnostics: diag,
  });
  assert.match(md, /0 error\(s\), 0 warning\(s\), 1 info/);
  assert.match(md, /\*\*\[INFO\]\*\* `arch` Herdr TUI · x64 on arm64/);
  assert.equal(md.includes('**[WARN]** `arch` Herdr TUI'), false);
});
});

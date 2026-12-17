import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { checkPathAndToolchains } from '../../src/doctor/toolchains.js';
import { runDoctorDiagnostics } from '../../src/doctor/diagnostics.js';
import {
  FIX_TIERS,
  getItemFixTier,
  isItemAutoFixable,
  planDoctorFix,
  planDoctorFixes,
} from '../../src/doctor-fixers.js';
import { buildTier3RemediationSteps } from '../../src/doctor-tier3.js';
import { loadBundledRegistry } from '../../src/registry.js';
import { rmTemp } from '../helpers/rm-temp.js';

const IS_WIN = process.platform === 'win32';
const POSIX_ONLY = { skip: IS_WIN };

function makeTempDir(prefix = 'hm-924-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeExecutable(dir, name, isWinTarget = false) {
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, isWinTarget && !/\.(?:exe|cmd|bat|com)$/i.test(name) ? `${name}.exe` : name);
  fs.writeFileSync(filePath, isWinTarget ? 'MZ' : '#!/bin/sh\nexit 0\n', 'utf8');
  if (!IS_WIN) {
    fs.chmodSync(filePath, 0o755);
  }
  return filePath;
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

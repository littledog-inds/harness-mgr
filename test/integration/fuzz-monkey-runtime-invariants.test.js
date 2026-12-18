// #723: Native 6-distro Linux package-manager resolution, foreign-install & downlevel runtime
// profiles, non-circular seeded-version & actionability oracle, prerequisite-chain invariant,
// and bare-distro smoke matrix verification across POSIX and Windows.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { HARNESS_CATALOG } from '../../src/catalog.js';
import {
  NATIVE_LINUX_PACKAGE_MANAGERS,
  NATIVE_LINUX_PACKAGE_MANAGER_IDS,
  loadBundledRegistry,
  resolveNativeLinuxPackageManager,
  resolveRegistryInstallAction,
  validateLinuxPackages,
} from '../../src/registry.js';
import { buildInstallPlan, listInstallRequirements } from '../../src/install-plan.js';
import { isCommandOnExecPath, resolveInstalledPrerequisiteTarget } from '../../src/discover.js';
import { nativeInstallFailureHint } from '../../src/cli/packages.js';
import { attachCachedNodeUtility } from '../../src/node-utility.js';
import { classifyUtilitySource, describeUtilityPackageOwner } from '../../src/utilities.js';
import {
  DOCUMENTED_NO_LATEST_REASONS,
  checkPrerequisiteChainActionability,
  checkSeededDownlevelActionability,
} from '../../scripts/lib/fuzz-monkey-oracle.mjs';
import { checkUpdateAll } from '../../scripts/lib/downlevel-oracle.mjs';
import {
  NATIVE_LINUX_PM_BINS,
  classifyCommand,
  parseShellScript,
  writePmShims,
} from '../../scripts/lib/fuzz-monkey-shim-runtime.mjs';
import {
  CORE_DOWNLEVEL_RUNTIMES,
  FIXTURE_VERSION,
  NODE_DOWNLEVEL_VERSION,
  NODE_LTS_TARGET,
  SHIM_RUNTIME,
  createFuzzMonkeySandbox,
  installArgv,
  runHm,
  runIn,
  sandboxCommandAvailable,
  writeShimConfig,
} from '../../scripts/lib/fuzz-monkey-sandbox.mjs';
import { compareSemver } from '../../src/versions.js';
import { ENV_AXES, pairwiseCoveringArray } from '../../scripts/lib/fuzz-monkey-plan.mjs';
import { FOREIGN_RUNTIME_PROFILES, PM_PROFILES, TARGET_VERSION, buildDownlevelPlan, poolsFromSources, profilesFor } from '../../scripts/lib/downlevel-plan.mjs';
import { createStream } from '../../scripts/lib/rng.mjs';
import { createDownlevelSandbox, destroySandbox, probeBin, seedEnvironment } from '../../scripts/lib/downlevel-sandbox.mjs';
import { runDownlevelPlan } from '../../scripts/lib/downlevel-walk.mjs';
import {
  EXPECTED_NATIVE_SPECS,
  checkBareDistroResults,
  parseBareDistroArgs,
} from '../../scripts/verify-bare-distro-smoke.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const execFileP = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const IS_WIN = process.platform === 'win32';
const registry = loadBundledRegistry();

function tmp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-723-')));
  t.after(() => rmTemp(dir));
  return dir;
}

function fakeFs(execPaths) {
  const set = new Set(execPaths);
  return {
    statSync(p) {
      if (!set.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isFile: () => true };
    },
    accessSync(p) {
      if (!set.has(p)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    },
  };
}

// ---------------------------------------------------------------------------------------------
// 1. All 6 native Linux package managers: apt, dnf, yum, zypper, pacman, apk

test('#723 native Linux PMs: registry, catalog linuxPackages, and failure hints cover all 6 managers', () => {
  assert.deepEqual(NATIVE_LINUX_PACKAGE_MANAGER_IDS, ['apt', 'dnf', 'yum', 'zypper', 'pacman', 'apk']);

  const expectedArgs = {
    apt: ['install', '-y', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold', 'gh'],
    dnf: ['install', '-y', 'gh'],
    yum: ['install', '-y', 'gh'],
    zypper: ['--non-interactive', 'install', 'gh'],
    pacman: ['-S', '--needed', '--noconfirm', 'github-cli'],
    apk: ['add', 'github-cli'],
  };

  const ghEntry = registry.utilities.find((u) => u.id === 'util-gh');
  const goEntry = registry.utilities.find((u) => u.id === 'util-go');
  const nodeEntry = registry.utilities.find((u) => u.id === 'util-node');
  for (const id of NATIVE_LINUX_PACKAGE_MANAGER_IDS) {
    assert.ok(ghEntry.linuxPackages[id], `util-gh must declare linuxPackages.${id}`);
    assert.ok(goEntry.linuxPackages[id], `util-go must declare linuxPackages.${id}`);
    assert.ok(nodeEntry.linuxPackages[id], `util-node must declare linuxPackages.${id}`);
  }

  for (const mgr of NATIVE_LINUX_PACKAGE_MANAGERS) {
    const detected = resolveNativeLinuxPackageManager({
      platform: 'linux',
      env: {},
      isRoot: false,
      fs: fakeFs([mgr.bins[0], '/usr/bin/sudo']),
    });
    assert.equal(detected?.manager, mgr.id, `detect ${mgr.id}`);
    assert.equal(detected?.path, mgr.bins[0]);

    const act = resolveRegistryInstallAction(ghEntry, 'utility', {
      platform: 'linux',
      hasBrew: false,
      nativePackageManager: detected,
    });
    assert.equal(act.nativePackageManager, mgr.id);
    assert.equal(act.cmd, '/usr/bin/sudo');
    assert.deepEqual(act.args, ['-n', mgr.bins[0], ...expectedArgs[mgr.id]]);

    const hint = nativeInstallFailureHint(act);
    assert.ok(hint && hint.includes(act.manualHint), `failure hint for ${mgr.id}`);
    if (mgr.id === 'zypper') assert.match(hint, /sudo zypper refresh/);
  }

  // dnf precedes yum when both /usr/bin/dnf and /usr/bin/yum exist (RHEL 9+/Fedora/Rocky/Alma).
  const bothRpm = resolveNativeLinuxPackageManager({
    platform: 'linux',
    env: {},
    isRoot: true,
    fs: fakeFs(['/usr/bin/dnf', '/usr/bin/yum']),
  });
  assert.equal(bothRpm?.manager, 'dnf');

  // validateLinuxPackages accepts all 6 and rejects unknown managers.
  assert.ok(validateLinuxPackages({ apt: 'gh', dnf: 'gh', yum: 'gh', zypper: 'gh', pacman: 'github-cli', apk: 'github-cli' }));
  assert.equal(validateLinuxPackages({ bogus: 'gh' }), null);
});

test('#723 sandbox confinement: HM_SANDBOX_NATIVE_PM_DIR only activates under HM_SANDBOX_PROBES=1 inside HM_SANDBOX_ROOT', (t) => {
  const root = tmp(t);
  const outside = tmp(t);
  const insideDir = path.join(root, 'native-pm');
  fs.mkdirSync(insideDir, { recursive: true });
  for (const name of ['yum', 'sudo']) {
    fs.writeFileSync(path.join(insideDir, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    fs.writeFileSync(path.join(outside, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  }

  // Without HM_SANDBOX_PROBES=1, native PM stays null.
  assert.equal(
    resolveNativeLinuxPackageManager({
      platform: 'linux',
      env: { HM_SANDBOX_ROOT: root, HM_SANDBOX_NATIVE_PM_DIR: insideDir },
      isRoot: false,
    }),
    null
  );

  // Outside HM_SANDBOX_ROOT is refused even with HM_SANDBOX_PROBES=1.
  assert.equal(
    resolveNativeLinuxPackageManager({
      platform: 'linux',
      env: { HM_SANDBOX_ROOT: root, HM_SANDBOX_PROBES: '1', HM_SANDBOX_NATIVE_PM_DIR: outside },
      isRoot: false,
    }),
    null
  );

  // Inside HM_SANDBOX_ROOT with HM_SANDBOX_PROBES=1 resolves the confined shim.
  const ok = resolveNativeLinuxPackageManager({
    platform: 'linux',
    env: { HM_SANDBOX_ROOT: root, HM_SANDBOX_PROBES: '1', HM_SANDBOX_NATIVE_PM_DIR: insideDir },
    isRoot: false,
  });
  assert.equal(ok?.manager, 'yum');
  assert.equal(ok?.path, path.join(insideDir, 'yum'));
  assert.equal(ok?.sudoPath, path.join(insideDir, 'sudo'));
});

// ---------------------------------------------------------------------------------------------
// 2. Fake native Linux PM shims & bare-Linux profiles (zero brew, zero go)

test('#723 shims: classifyCommand, parseShellScript, installArgv, and sudo elevation cover all 6 native PMs', async (t) => {
  for (const pm of ['apt-get', 'dnf', 'yum', 'pacman', 'apk', 'zypper']) {
    assert.ok(NATIVE_LINUX_PM_BINS.has(pm), `${pm} in NATIVE_LINUX_PM_BINS`);
    assert.deepEqual(classifyCommand(pm, ['--version']), { op: 'query', keys: [], query: 'version' });
  }

  assert.deepEqual(
    classifyCommand('apt-get', ['install', '-y', '-o', 'Dpkg::Options::=--force-confdef', 'gh']),
    { op: 'install', keys: ['apt-get:gh'] }
  );
  assert.deepEqual(classifyCommand('dnf', ['install', '-y', 'golang']), { op: 'install', keys: ['dnf:golang'] });
  assert.deepEqual(classifyCommand('yum', ['install', '-y', 'gh']), { op: 'install', keys: ['yum:gh'] });
  assert.deepEqual(
    classifyCommand('zypper', ['--non-interactive', 'install', 'gh']),
    { op: 'install', keys: ['zypper:gh'] }
  );
  assert.deepEqual(
    classifyCommand('pacman', ['-S', '--needed', '--noconfirm', 'github-cli']),
    { op: 'install', keys: ['pacman:github-cli'] }
  );
  assert.deepEqual(classifyCommand('apk', ['add', 'github-cli']), { op: 'install', keys: ['apk:github-cli'] });

  // Official rustup curl | sh -s -- -y shape is accepted by both parseShellScript and installArgv.
  const rustupScript = "curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y";
  assert.deepEqual(parseShellScript(rustupScript), [['curl', 'https://sh.rustup.rs']]);
  assert.deepEqual(installArgv({ cmd: 'bash', args: ['-lc', rustupScript] }), ['curl', 'https://sh.rustup.rs']);

  // installArgv unwraps sudo -n <abs-native-pm> ...
  assert.deepEqual(
    installArgv({ cmd: '/sandbox/native-pm/sudo', args: ['-n', '/sandbox/native-pm/zypper', '--non-interactive', 'install', 'gh'] }),
    ['zypper', '--non-interactive', 'install', 'gh']
  );

  // Bare-Linux profiles never pre-supply brew or go.
  for (const profile of ['apt-only', 'dnf-only', 'yum-only', 'zypper-only', 'pacman-only', 'apk-only']) {
    const spec = PM_PROFILES[profile];
    assert.ok(spec, `${profile} defined in PM_PROFILES`);
    assert.ok(!spec.pms.includes('brew'), `${profile} has zero brew`);
    assert.ok(!spec.pms.includes('go'), `${profile} has zero go`);
    assert.ok(NATIVE_LINUX_PM_BINS.has(spec.nativePm), `${profile} declares nativePm`);
  }

  // End-to-end execution of sudo -n <native-pm> shim inside a sandbox for all 6 managers.
  const root = tmp(t);
  const binDir = path.join(root, 'bin');
  const nativeDir = path.join(root, 'native-pm');
  const cfgDir = path.join(root, 'cfg');
  for (const d of [binDir, nativeDir, cfgDir]) fs.mkdirSync(d, { recursive: true });
  writePmShims(nativeDir, ['apt-get', 'dnf', 'yum', 'zypper', 'pacman', 'apk', 'sudo'], {
    node: process.execPath,
    runtime: SHIM_RUNTIME,
  });
  const shimConfig = path.join(cfgDir, 'shim-config.json');
  const shimFaults = path.join(cfgDir, 'shim-faults.json');
  fs.writeFileSync(shimFaults, '{}\n');
  const packages = {
    'apt-get:gh': { id: 'util-gh', kind: 'utility', bins: ['gh'] },
    'dnf:gh': { id: 'util-gh', kind: 'utility', bins: ['gh'] },
    'yum:gh': { id: 'util-gh', kind: 'utility', bins: ['gh'] },
    'zypper:gh': { id: 'util-gh', kind: 'utility', bins: ['gh'] },
    'pacman:github-cli': { id: 'util-gh', kind: 'utility', bins: ['gh'] },
    'apk:github-cli': { id: 'util-gh', kind: 'utility', bins: ['gh'] },
  };
  writeShimConfig(
    {
      shimConfig,
      slowMs: 0,
      binDirByPm: { default: binDir, 'apt-get': binDir, dnf: binDir, yum: binDir, zypper: binDir, pacman: binDir, apk: binDir },
      shims: nativeDir,
      offPath: path.join(root, 'offpath'),
      fuzzMonkey: cfgDir,
    },
    packages
  );
  const env = {
    ...process.env,
    HM_SANDBOX_ROOT: root,
    HM_FUZZ_MONKEY_SHIM_CONFIG: shimConfig,
    HM_FUZZ_MONKEY_SHIM_FAULTS: shimFaults,
  };
  for (const [pm, args] of [
    ['apt-get', ['install', '-y', '-o', 'Dpkg::Options::=--force-confdef', 'gh']],
    ['dnf', ['install', '-y', 'gh']],
    ['yum', ['install', '-y', 'gh']],
    ['zypper', ['--non-interactive', 'install', 'gh']],
    ['pacman', ['-S', '--needed', '--noconfirm', 'github-cli']],
    ['apk', ['add', 'github-cli']],
  ]) {
    const ghLauncher = path.join(binDir, IS_WIN ? 'gh.cmd' : 'gh');
    fs.rmSync(ghLauncher, { force: true });
    await execFileP(process.execPath, [SHIM_RUNTIME, 'pm', 'sudo', '-n', path.join(nativeDir, pm), ...args], { env });
    assert.ok(fs.existsSync(ghLauncher), `sudo -n ${pm} installed gh launcher`);
  }

  // sudo refuses targets outside HM_SANDBOX_ROOT.
  const escaped = await execFileP(
    process.execPath,
    [SHIM_RUNTIME, 'pm', 'sudo', '-n', '/usr/bin/apt-get', 'install', '-y', 'gh'],
    { env }
  ).catch((e) => e);
  assert.equal(escaped.code, 127, 'sudo shim refuses absolute target outside HM_SANDBOX_ROOT');
});

// ---------------------------------------------------------------------------------------------
// 3. Catalog-wide latestVersion / latestSource invariant

test('#723 catalog-wide invariant: every harness and utility has a latestSource or a documented reason why not', () => {
  const missingLatestSource = [];

  for (const h of HARNESS_CATALOG) {
    const hasSource = Boolean(h?.latestSource && h.latestSource.type && h.latestSource.type !== 'none');
    if (!hasSource && !Object.hasOwn(DOCUMENTED_NO_LATEST_REASONS, h.id)) {
      missingLatestSource.push(`harness:${h.id}`);
    }
  }

  for (const u of registry.utilities) {
    const hasNodeLts = u.id === 'util-node';
    const hasNpm = typeof u.npmPkg === 'string' && u.npmPkg.trim().length > 0;
    const hasGh =
      (typeof u.githubRepo === 'string' && u.githubRepo.trim().length > 0) ||
      (typeof u.homepage === 'string' && /^https:\/\/github\.com\/[^/]+\/[^/]+/.test(u.homepage));
    if (!hasNodeLts && !hasNpm && !hasGh && !Object.hasOwn(DOCUMENTED_NO_LATEST_REASONS, u.id)) {
      missingLatestSource.push(`utility:${u.id}`);
    }
  }

  assert.deepEqual(missingLatestSource, [], 'every catalog tool must declare a latestVersion source or a documented reason');
  for (const [id, reason] of Object.entries(DOCUMENTED_NO_LATEST_REASONS)) {
    assert.ok(typeof reason === 'string' && reason.trim().length >= 20, `documented reason for ${id} is non-empty`);
  }
});

// ---------------------------------------------------------------------------------------------
// 4. Non-circular seeded-version & actionability oracle (fails loudly on broken fixture, passes on HEAD)

test('#723 non-circular oracle: fails loudly on broken fixtures and passes on HEAD foreign installs', async (t) => {
  // Deliberately broken fixture 1: silent latestVersion: null, outdated: false (the WSL Node tarball bug).
  const brokenSilent = checkSeededDownlevelActionability({
    seeded: [{ id: 'util-node', kind: 'utility', from: '22.11.0', target: '26.1.0' }],
    statusJson: {
      utilities: [
        {
          id: 'util-node',
          installed: true,
          version: '22.11.0',
          latestVersion: null,
          outdated: false,
          updateAction: null,
          updateGuidance: null,
        },
      ],
    },
  });
  assert.deepEqual(brokenSilent.map((v) => v.id), ['downlevel-missing-latest', 'downlevel-not-actionable']);

  // Deliberately broken fixture 2: latestVersion present but outdated: false AND no action/guidance.
  const brokenNotOutdatedOrActionable = checkSeededDownlevelActionability({
    seeded: [{ id: 'util-node', kind: 'utility', from: '22.11.0', target: '26.1.0' }],
    statusJson: {
      utilities: [
        {
          id: 'util-node',
          installed: true,
          version: '22.11.0',
          latestVersion: '26.1.0',
          outdated: false,
          updateAction: null,
          updateGuidance: null,
        },
      ],
    },
  });
  assert.deepEqual(brokenNotOutdatedOrActionable.map((v) => v.id), ['downlevel-not-outdated', 'downlevel-not-actionable']);

  // Deliberately broken fixture 3: checkUpdateAll catches a seeded downlevel harness that hm marked up-to-date/null.
  const brokenBefore = new Map([
    [
      'codex',
      {
        id: 'codex',
        installed: true,
        installedVersion: '1.0.0',
        latestVersion: null,
        updateStatus: 'managed',
        updateAction: null,
        updateGuidance: null,
      },
    ],
  ]);
  const batchViolations = checkUpdateAll({
    json: { ok: true, results: [] },
    code: 0,
    before: brokenBefore,
    after: brokenBefore,
    target: TARGET_VERSION,
    seeded: new Set(['codex']),
    seededVersions: new Map([['codex', '1.0.0']]),
  });
  assert.ok(batchViolations.some((v) => v.id === 'downlevel-missing-latest'), 'non-circular checkUpdateAll must reject latestVersion: null');
  assert.ok(batchViolations.some((v) => v.id === 'update-skipped-manual'), 'non-circular checkUpdateAll must reject silent omission');

  // HEAD passes for foreign installs: tarball, nvm, asdf, pipx, and all 6 distro package managers.
  const cacheDir = tmp(t);
  fs.writeFileSync(
    path.join(cacheDir, 'node-lts.json'),
    JSON.stringify({ schemaVersion: 1, fetchedAt: new Date().toISOString(), activeLts: { version: NODE_LTS_TARGET }, latestByMajor: {} }),
    { mode: 0o600 }
  );
  const baseNodeOpts = { cacheDir, env: {}, platform: 'linux', homeDir: '/home/test', realpathSync: null, existsSync: () => false };
  for (const [label, activePath, osPkg] of [
    ['tarball', '/usr/local/lib/nodejs/node-v22.11.0-linux-x64/bin/node', null],
    ['nvm', '/home/test/.nvm/versions/node/v22.11.0/bin/node', null],
    ['asdf', '/home/test/.asdf/installs/nodejs/22.11.0/bin/node', null],
    ['apt', '/usr/bin/node', { manager: 'apt', packageName: 'nodejs' }],
    ['dnf', '/usr/bin/node', { manager: 'dnf', packageName: 'nodejs' }],
    ['yum', '/usr/bin/node', { manager: 'yum', packageName: 'nodejs' }],
    ['zypper', '/usr/bin/node', { manager: 'zypper', packageName: 'nodejs' }],
    ['pacman', '/usr/bin/node', { manager: 'pacman', packageName: 'nodejs' }],
    ['apk', '/usr/bin/node', { manager: 'apk', packageName: 'nodejs' }],
  ]) {
    const row = { id: 'util-node', kind: 'utility', name: 'Node.js', installed: true, version: NODE_DOWNLEVEL_VERSION, activePath };
    attachCachedNodeUtility(row, {
      ...baseNodeOpts,
      osPkgResolver: osPkg ? { resolve: () => osPkg } : null,
    });
    const violations = checkSeededDownlevelActionability({
      seeded: [{ id: 'util-node', kind: 'utility', from: NODE_DOWNLEVEL_VERSION, target: NODE_LTS_TARGET }],
      statusJson: { utilities: [row] },
    });
    assert.deepEqual(violations, [], `HEAD util-node (${label}) must satisfy non-circular actionability oracle`);
  }

  // HEAD pipx utility exposes actionable updateGuidance (`pipx upgrade gitingest`), including custom PIPX_HOME.
  const pipxOwner = describeUtilityPackageOwner(
    { id: 'util-gitingest', checkCmd: 'gitingest' },
    'user-bin',
    '/home/test/.local/bin/gitingest',
    { platform: 'linux', homeDir: '/home/test', env: {}, realpathSync: () => '/home/test/.local/pipx/venvs/gitingest/bin/gitingest' }
  );
  assert.equal(pipxOwner.osPackageManager, 'pipx');
  assert.equal(pipxOwner.updateGuidance, 'pipx upgrade gitingest');
  const customPipxOwner = describeUtilityPackageOwner(
    { id: 'util-gitingest', checkCmd: 'gitingest' },
    'user-bin',
    '/home/test/.local/bin/gitingest',
    {
      platform: 'linux',
      homeDir: '/home/test',
      env: { PIPX_HOME: '/opt/custom-tools' },
      realpathSync: () => '/opt/custom-tools/venvs/gitingest/bin/gitingest',
    }
  );
  assert.equal(customPipxOwner.osPackageManager, 'pipx');
  assert.equal(customPipxOwner.updateGuidance, 'pipx upgrade gitingest');
  // Documented no-latest tools (cursor, util-go) still enforce detection and actionability while
  // exempting only unavailable latestVersion/outdated checks.
  assert.deepEqual(
    checkSeededDownlevelActionability({
      seeded: [{ id: 'cursor', kind: 'harness', from: '1.0.0', target: TARGET_VERSION }],
      statusJson: {
        harnesses: [
          {
            id: 'cursor',
            installed: true,
            installedVersion: '1.0.0',
            latestVersion: null,
            updateStatus: 'managed',
            updateAction: { label: 'Auto-updates via Cursor app', cmd: null, args: [] },
          },
        ],
      },
      target: TARGET_VERSION,
    }),
    []
  );
  assert.deepEqual(
    checkSeededDownlevelActionability({
      seeded: [
        { id: 'util-go', kind: 'utility', from: '1.21.0', target: null },
        { id: 'cursor', kind: 'harness', from: '1.0.0', target: TARGET_VERSION },
      ],
      statusJson: {
        harnesses: [{ id: 'cursor', installed: true, installedVersion: '1.0.0', latestVersion: null, updateStatus: 'managed', updateAction: null, updateGuidance: null }],
        utilities: [{ id: 'util-go', installed: false }],
      },
      target: TARGET_VERSION,
    }).map((v) => `${v.id}:${v.item}`),
    ['downlevel-not-detected:util-go', 'downlevel-not-actionable:cursor']
  );

  // Unavailable updateAction.cmd fails actionability when isCommandAvailable is supplied and updateGuidance is absent.
  assert.deepEqual(
    checkSeededDownlevelActionability({
      seeded: [{ id: 'util-ripgrep', kind: 'utility', from: '1.3.0', target: FIXTURE_VERSION }],
      statusJson: {
        utilities: [
          {
            id: 'util-ripgrep',
            installed: true,
            version: '1.3.0',
            latestVersion: FIXTURE_VERSION,
            outdated: true,
            updateAction: { cmd: 'cargo', args: ['install', 'ripgrep'] },
            updateGuidance: null,
          },
        ],
      },
      isCommandAvailable: () => false,
    }).map((v) => v.id),
    ['downlevel-not-actionable']
  );

  // Windows copied ~/.local/bin launchers detect pipx and uv ownership via receipts using validated catalog package identity.
  const winPipxRoot = 'C:\\Users\\test\\.local\\pipx\\venvs\\gitingest\\pipx_metadata.json';
  const winPipxOwner = describeUtilityPackageOwner(
    registry.utilities.find((u) => u.id === 'util-gitingest'),
    'user-bin',
    'C:\\Users\\test\\.local\\bin\\gitingest.exe',
    {
      platform: 'win32',
      homeDir: 'C:\\Users\\test',
      env: { USERPROFILE: 'C:\\Users\\test', LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local', APPDATA: 'C:\\Users\\test\\AppData\\Roaming' },
      realpathSync: (p) => p,
      fs: fakeFs(['C:\\Users\\test\\.local\\pipx', winPipxRoot]),
    }
  );
  assert.equal(winPipxOwner.osPackageManager, 'pipx');
  assert.equal(winPipxOwner.updateGuidance, 'pipx upgrade gitingest');

  const winUvReceipt = 'C:\\Users\\test\\AppData\\Roaming\\uv\\data\\tools\\gitingest\\uv-receipt.toml';
  const winUvSource = classifyUtilitySource(
    'C:\\Users\\test\\.local\\bin\\gitingest.exe',
    'C:\\Users\\test\\.local\\bin',
    true,
    null,
    {
      platform: 'win32',
      homeDir: 'C:\\Users\\test',
      env: { USERPROFILE: 'C:\\Users\\test', LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local', APPDATA: 'C:\\Users\\test\\AppData\\Roaming' },
      pypiPackage: 'gitingest',
      fs: fakeFs([winUvReceipt]),
    }
  );
  assert.equal(winUvSource, 'uv');

  // Unrelated directory C:\other\.local\bin\gitingest.exe must NOT be misattributed to Alice's uv/pipx receipts.
  const unrelatedWinUv = classifyUtilitySource(
    'C:\\other\\.local\\bin\\gitingest.exe',
    'C:\\other\\.local\\bin',
    true,
    null,
    {
      platform: 'win32',
      homeDir: 'C:\\Users\\test',
      env: { USERPROFILE: 'C:\\Users\\test', LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local', APPDATA: 'C:\\Users\\test\\AppData\\Roaming' },
      pypiPackage: 'gitingest',
      fs: fakeFs([winUvReceipt]),
    }
  );
  assert.notEqual(unrelatedWinUv, 'uv');

  // Explicit Windows .exe extension does not fall back to extensionless cargo.
  assert.deepEqual(
    checkSeededDownlevelActionability({
      seeded: [{ id: 'util-ripgrep', kind: 'utility', from: '1.3.0', target: FIXTURE_VERSION }],
      statusJson: {
        utilities: [
          {
            id: 'util-ripgrep',
            installed: true,
            version: '1.3.0',
            latestVersion: FIXTURE_VERSION,
            outdated: true,
            updateAction: { cmd: 'cargo.exe', args: ['install', 'ripgrep'] },
            updateGuidance: null,
          },
        ],
      },
      platform: 'win32',
      isCommandAvailable: (c) => c === 'cargo',
    }).map((v) => v.id),
    ['downlevel-not-actionable']
  );
  const pipxRow = {
    id: 'util-gitingest',
    installed: true,
    version: '0.1.0',
    latestVersion: FIXTURE_VERSION,
    outdated: true,
    updateAction: null,
    updateGuidance: pipxOwner.updateGuidance,
  };
  assert.deepEqual(
    checkSeededDownlevelActionability({
      seeded: [{ id: 'util-gitingest', kind: 'utility', from: '0.1.0', target: FIXTURE_VERSION }],
      statusJson: { utilities: [pipxRow] },
    }),
    []
  );

  // HEAD distro utilities across all 6 native Linux PMs expose actionable updateGuidance.
  for (const mgr of NATIVE_LINUX_PACKAGE_MANAGER_IDS) {
    const owner = describeUtilityPackageOwner(
      { id: 'util-ripgrep', checkCmd: 'rg' },
      mgr,
      '/usr/bin/rg',
      { osPkgResolver: { resolve: () => ({ manager: mgr, packageName: 'ripgrep' }) } }
    );
    assert.ok(owner.updateGuidance && owner.updateGuidance.includes('ripgrep'), `${mgr} updateGuidance`);
    assert.deepEqual(
      checkSeededDownlevelActionability({
        seeded: [{ id: 'util-ripgrep', kind: 'utility', from: '13.0.0', target: '14.1.0' }],
        statusJson: {
          utilities: [
            {
              id: 'util-ripgrep',
              installed: true,
              version: '13.0.0',
              latestVersion: '14.1.0',
              outdated: true,
              updateAction: null,
              updateGuidance: owner.updateGuidance,
            },
          ],
        },
      }),
      []
    );
  }
});

test('#723 e2e sandbox: standalone Node tarball symlink passes non-circular actionability oracle via real hm status --json', { skip: IS_WIN, timeout: 60_000 }, async (t) => {
  const sb = createFuzzMonkeySandbox(
    {
      color: 'NO_COLOR',
      term: 'dumb',
      lang: 'C',
      sandboxPath: 'plain',
      npmPrefix: 'default',
      codexHome: 'default',
      xdg: 'default',
      offline: 'online',
      shims: 'fast',
      targets: 'codex',
      runtimeProfile: 'node-tarball',
    },
    { parent: tmp(t) }
  );
  t.after(() => rmTemp(sb.top));
  const st = await runHm(sb, ['status', '--json']);
  assert.equal(st.code, 0, st.stderr);
  const nodeRow = st.json?.utilities?.find((u) => u.id === 'util-node');
  assert.ok(nodeRow?.installed, 'util-node detected from ~/.local/bin/node tarball symlink');
  assert.equal(nodeRow.nodeRuntime?.managerId, 'tarball');
  assert.equal(nodeRow.outdated, true);
  assert.equal(nodeRow.latestVersion, NODE_LTS_TARGET);
  assert.equal(nodeRow.updateAction?.cmd, 'hm');
  assert.deepEqual(
    checkSeededDownlevelActionability({
      seeded: sb.foreignSeeded,
      statusJson: st.json,
      target: FIXTURE_VERSION,
      nodeLtsTarget: NODE_LTS_TARGET,
    }),
    []
  );
});

// ---------------------------------------------------------------------------------------------
// 5. Prerequisite-chain actionability invariant (fails loudly on broken fixture, passes on HEAD)

test('#723 prerequisite-chain invariant: fails loudly on dead-end fixture and passes on HEAD across all 6 distros, WSL, macOS, Windows', (t) => {
  // Deliberately broken dead-end fixture: util-go has no installer on bare Linux.
  const brokenRegistry = {
    utilities: [
      { id: 'util-go', name: 'Go', hmCore: true, checkCmd: 'go', platforms: ['linux'], homepage: 'https://go.dev' },
      {
        id: 'util-lazygit',
        name: 'Lazygit',
        checkCmd: 'lazygit',
        platforms: ['linux'],
        install: { label: 'go install github.com/jesseduffield/lazygit@latest', cmd: 'go', args: ['install', 'github.com/jesseduffield/lazygit@latest'] },
      },
    ],
    mcps: [],
    lsps: [],
  };
  const broken = checkPrerequisiteChainActionability({
    registry: brokenRegistry,
    platform: 'linux',
    hasBrew: false,
    nativePackageManager: { manager: 'apt', path: '/usr/bin/apt-get', sudoPath: '/usr/bin/sudo', isRoot: false },
  });
  assert.deepEqual(broken.map((v) => `${v.id}:${v.item}`), ['prerequisite-dead-end:util-lazygit']);

  // Regression check: buildInstallPlan & listInstallRequirements forward nativePackageManager.
  const aptNative = { manager: 'apt', path: '/usr/bin/apt-get', sudoPath: '/usr/bin/sudo', isRoot: false };
  const lazygit = registry.utilities.find((u) => u.id === 'util-lazygit');
  const lazygitAct = resolveRegistryInstallAction(lazygit, 'utility', { platform: 'linux', hasBrew: false, nativePackageManager: aptNative });
  const plan = buildInstallPlan(
    { ...lazygit, defaultInstall: lazygitAct },
    { registry, platform: 'linux', hasBrew: false, nativePackageManager: aptNative, isCommandAvailable: () => false }
  );
  assert.equal(plan.blocked, null, 'buildInstallPlan must forward nativePackageManager so util-go resolves via apt');
  assert.equal(plan.steps[0].id, 'util-go');
  assert.equal(plan.steps[0].installAction.nativePackageManager, 'apt');
  const reqs = listInstallRequirements(lazygitAct, {
    registry,
    platform: 'linux',
    hasBrew: false,
    nativePackageManager: aptNative,
    isCommandAvailable: () => false,
  });
  assert.equal(reqs[0]?.blocked, false);

  // HEAD passes across ALL 6 bare-Linux distro families (zero brew, zero go, zero cargo, zero uv).
  const linuxBaseAvail = (cmd) => ['npm', 'npx', 'bash', 'curl'].includes(String(cmd).toLowerCase());
  for (const mgr of NATIVE_LINUX_PACKAGE_MANAGERS) {
    const nativePackageManager = { manager: mgr.id, path: mgr.bins[0], sudoPath: '/usr/bin/sudo', isRoot: false };
    const violations = checkPrerequisiteChainActionability({
      registry,
      harnesses: HARNESS_CATALOG,
      platform: 'linux',
      hasBrew: false,
      brewCmd: null,
      nativePackageManager,
      isCommandAvailable: linuxBaseAvail,
    });
    assert.deepEqual(violations, [], `bare linux (${mgr.id}) must have zero dead-end prerequisite refusals`);
  }

  // HEAD passes on WSL (bare apt, zero brew, zero go), macOS (Homebrew), and Windows (WinGet).
  for (const [label, opts, isCommandAvailable] of [
    ['wsl-apt', { platform: 'linux', hasBrew: false, brewCmd: null, nativePackageManager: aptNative }, linuxBaseAvail],
    ['darwin-brew', { platform: 'darwin', hasBrew: true, brewCmd: 'brew' }, (cmd) => ['npm', 'npx', 'bash', 'curl', 'brew'].includes(String(cmd).toLowerCase())],
    ['win32-winget', { platform: 'win32', hasBrew: false, brewCmd: null }, (cmd) => ['npm', 'npx', 'winget', 'pwsh', 'powershell'].includes(String(cmd).toLowerCase())],
  ]) {
    const violations = checkPrerequisiteChainActionability({
      registry,
      harnesses: HARNESS_CATALOG,
      ...opts,
      isCommandAvailable,
    });
    assert.deepEqual(violations, [], `${label} must have zero dead-end prerequisite refusals`);
  }

  // Windows Cargo prerequisite fails when winget is unavailable in the modeled environment.
  const winNoWinget = checkPrerequisiteChainActionability({
    registry: {
      utilities: [
        registry.utilities.find((u) => u.id === 'util-rustup'),
        {
          id: 'util-cargo-only',
          name: 'Cargo Only',
          checkCmd: 'cargo-only',
          platforms: ['win32'],
          install: { label: 'cargo install cargo-only', cmd: 'cargo', args: ['install', 'cargo-only'] },
        },
      ],
      mcps: [],
      lsps: [],
    },
    platform: 'win32',
    hasBrew: false,
    brewCmd: null,
    isCommandAvailable: () => false,
  });
  assert.ok(
    winNoWinget.some((v) => v.id === 'prerequisite-unexecutable-step' && v.item === 'util-cargo-only'),
    'Windows Cargo prerequisite must fail when winget is unavailable'
  );

  // Custom CARGO_HOME absent from PATH is included when resolving a newly installed cargo prerequisite.
  const customCargoRoot = tmp(t);
  const customCargoHome = path.join(customCargoRoot, 'my-cargo');
  const customCargoBin = path.join(customCargoHome, 'bin');
  fs.mkdirSync(customCargoBin, { recursive: true });
  const cargoBin = path.join(customCargoBin, IS_WIN ? 'cargo.exe' : 'cargo');
  fs.writeFileSync(cargoBin, '#!/bin/sh\necho cargo 1.80.0\n', { mode: 0o700 });
  const prepared = resolveInstalledPrerequisiteTarget(
    { id: 'util-ripgrep', name: 'ripgrep', defaultInstall: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' } },
    { tool: 'cargo', name: 'Rustup (cargo)' },
    { env: { PATH: '', CARGO_HOME: customCargoHome }, homeDir: path.join(customCargoRoot, 'empty-home'), isWin: IS_WIN, readWindowsRegistryPath: false }
  );
  assert.equal(prepared.resolved, true, 'resolveInstalledPrerequisiteTarget must find cargo in custom CARGO_HOME/bin');
  assert.equal(prepared.executablePath, cargoBin);
});

// ---------------------------------------------------------------------------------------------
// 6. Foreign-install & runtime profile coverage + bare-distro smoke verifier & workflow matrix

test('#723 profiles and bare-distro smoke: pairwise ENV_AXES, downlevel runtime profiles, verifier, and workflow matrix', async (t) => {
  // Every downlevel core runtime with a target must start strictly below its target version.
  for (const rt of CORE_DOWNLEVEL_RUNTIMES) {
    if (rt.target) {
      assert.equal(compareSemver(rt.version, rt.target), -1, `${rt.id}@${rt.version} must be < ${rt.target}`);
    }
  }

  // Bare-linux runtime profile preserves deterministic PATH (/usr/bin, /bin), replaces brew/go/winget
  // with exit-127 blocked stubs, and confined prerequisite discovery treats those stubs as absent.
  const bareSb = createFuzzMonkeySandbox(
    {
      color: 'NO_COLOR',
      term: 'dumb',
      lang: 'C',
      sandboxPath: 'plain',
      npmPrefix: 'default',
      codexHome: 'default',
      xdg: 'default',
      offline: 'online',
      shims: 'fast',
      targets: 'codex',
      runtimeProfile: 'bare-linux',
    },
    { parent: tmp(t) }
  );
  t.after(() => rmTemp(bareSb.top));
  if (!IS_WIN) {
    const pathDirs = String(bareSb.env.PATH || '').split(path.delimiter);
    assert.ok(pathDirs.includes('/usr/bin'), 'bare-linux preserves /usr/bin on sandbox PATH');
    assert.ok(pathDirs.includes('/bin'), 'bare-linux preserves /bin on sandbox PATH');
  }
  for (const droppedPm of ['brew', 'go', 'winget']) {
    const stub = path.join(bareSb.shims, IS_WIN ? `${droppedPm}.cmd` : droppedPm);
    assert.equal(fs.existsSync(stub), true, `bare-linux installs refusing blocked stub for ${droppedPm}`);
    assert.equal(isCommandOnExecPath(droppedPm, bareSb.env), false, `confined discovery treats blocked ${droppedPm} stub as absent`);
    assert.equal(sandboxCommandAvailable(bareSb)(droppedPm), false, `sandboxCommandAvailable treats blocked ${droppedPm} stub as absent`);
  }
  if (!IS_WIN) {
    const goExec = await runIn(bareSb, path.join(bareSb.shims, 'go'), ['version'], { timeoutMs: 10_000 });
    assert.equal(goExec.code, 127, 'executing blocked go stub exits 127 instead of running host go');
  }

  // Downlevel plan: runtimeProfile draws from its own stream without perturbing rng.env choices.
  const pools = poolsFromSources(HARNESS_CATALOG, registry);
  const plan42 = buildDownlevelPlan({ seed: 42, platform: 'linux', steps: 6, pools });
  const envRng = createStream(42, 'env');
  assert.equal(plan42.env.profile, envRng.pick(profilesFor('linux')));
  assert.equal(plan42.env.sandboxPath, envRng.pick(['plain', 'spaces', 'unicode']));
  assert.equal(plan42.env.npmPrefix, envRng.pick(['default', 'custom']));
  assert.equal(plan42.env.codexHome, envRng.pick(['default', 'custom']));
  assert.equal(plan42.env.xdg, envRng.pick(['default', 'custom']));
  assert.equal(plan42.env.lang, envRng.pick(['utf8', 'C']));
  assert.equal(plan42.env.color, envRng.pick(['NO_COLOR', 'FORCE_COLOR=0']));

  // Lifecycle QA pairwise covering array covers all foreign-install & bare-linux profiles.
  const rows = pairwiseCoveringArray(ENV_AXES);
  const seenProfiles = new Set(rows.map((r) => r.runtimeProfile));
  for (const p of ['default', 'node-tarball', 'nvm', 'asdf', 'pipx', 'distro-apt', 'bare-linux']) {
    assert.ok(seenProfiles.has(p), `ENV_AXES covering array covers runtimeProfile=${p}`);
  }
  for (const p of ['none', 'node-tarball', 'nvm', 'asdf', 'pipx', 'core-runtimes']) {
    assert.ok(FOREIGN_RUNTIME_PROFILES.includes(p), `FOREIGN_RUNTIME_PROFILES includes ${p}`);
  }

  // verify-bare-distro-smoke.mjs pure validator passes on all 6 managers and fails loudly on regressions.
  assert.equal(parseBareDistroArgs(['--expect', 'bogus']).ok, false);
  assert.deepEqual(parseBareDistroArgs(['--expect', 'apt', '--expect-os-id', 'linuxmint']), {
    ok: true,
    expected: 'apt',
    expectOsId: 'linuxmint',
  });

  const okStatus = {
    code: 0,
    json: { harnesses: [], utilities: [], nodeRuntime: { version: '26.1.0', manager: { id: 'apt', label: 'apt' } } },
  };
  for (const [mgr, spec] of Object.entries(EXPECTED_NATIVE_SPECS)) {
    const pass = checkBareDistroResults({
      expected: mgr,
      expectOsId: mgr === 'apt' ? 'linuxmint' : null,
      osReleaseText: 'ID=linuxmint\nID_LIKE="ubuntu debian"\n',
      forbiddenBinsFound: [],
      ghDryRun: { code: 0, json: { ok: true, dryRun: true, id: 'util-gh', command: `${spec.bin} install ${spec.ghPkg}`, missingPrerequisite: null } },
      lazygitDryRun: {
        code: 0,
        json: {
          ok: true,
          dryRun: true,
          id: 'util-lazygit',
          installPlan: [
            { step: 1, role: 'prereq', id: 'util-go', command: `${spec.bin} install ${spec.goPkg}` },
            { step: 2, role: 'target', id: 'util-lazygit', command: 'go install github.com/jesseduffield/lazygit@latest' },
          ],
        },
      },
      statusRun: okStatus,
    });
    assert.deepEqual(pass, [], `bare-distro smoke validator passes for ${mgr}`);
  }

  // Fails loudly on reversed installPlan order or missing nodeRuntime.
  const reversedPlan = checkBareDistroResults({
    expected: 'apt',
    forbiddenBinsFound: [],
    ghDryRun: { code: 0, json: { ok: true, dryRun: true, id: 'util-gh', command: 'apt-get install -y gh', missingPrerequisite: null } },
    lazygitDryRun: {
      code: 0,
      json: {
        ok: true,
        dryRun: true,
        id: 'util-lazygit',
        installPlan: [
          { step: 1, role: 'target', id: 'util-lazygit', command: 'go install github.com/jesseduffield/lazygit@latest' },
          { step: 2, role: 'prereq', id: 'util-go', command: 'apt-get install -y golang-go' },
        ],
      },
    },
    statusRun: { code: 0, json: { harnesses: [], utilities: [], nodeRuntime: null } },
  });
  assert.equal(reversedPlan.length, 2, 'must reject reversed installPlan and missing nodeRuntime');

  // Fails loudly if brew/go exist, if util-gh falls back to go install, or if os-release mismatches.
  const fail = checkBareDistroResults({
    expected: 'apt',
    expectOsId: 'linuxmint',
    osReleaseText: 'ID=debian\n',
    forbiddenBinsFound: ['go (/usr/bin/go)'],
    ghDryRun: { code: 0, json: { ok: true, dryRun: true, id: 'util-gh', command: 'go install github.com/cli/cli/v2/cmd/gh@latest', missingPrerequisite: { id: 'util-go' } } },
    lazygitDryRun: { code: 0, json: { ok: true, dryRun: true, id: 'util-lazygit', installPlan: [] } },
    statusRun: { code: 1, json: null },
  });
  assert.ok(fail.length >= 5, `expected >= 5 failures on broken bare-distro fixture, got ${fail.length}`);

  // Workflow covers nightly schedule + all 7 bare-distro legs (Ubuntu, Debian/Mint, Fedora, Alma/yum, Arch, Alpine, openSUSE).
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'distro-pkg-matrix.yml'), 'utf8');
  assert.match(yml, /cron:\s*'23 5 \* \* \*'/, 'distro-pkg-matrix.yml runs nightly');
  for (const needle of [
    'bare-distro-smoke:',
    'ubuntu:24.04',
    'debian:bookworm-slim',
    'ID=linuxmint',
    'fedora:',
    'almalinux:',
    'expect: yum',
    'archlinux:latest',
    'alpine:',
    'opensuse/leap:',
    'verify-bare-distro-smoke.mjs',
  ]) {
    assert.ok(yml.includes(needle), `distro-pkg-matrix.yml contains ${needle}`);
  }
});

test('#723 e2e sandbox: distro-apt, pipx, core-runtimes functional shims, and downlevel reinstall sync', { timeout: 120_000 }, async (t) => {
  const baseRow = {
    color: 'NO_COLOR',
    term: 'dumb',
    lang: 'C',
    sandboxPath: 'plain',
    npmPrefix: 'default',
    codexHome: 'default',
    xdg: 'default',
    offline: 'online',
    shims: 'fast',
    targets: 'codex',
  };

  // 1. distro-apt seeds an apt-owned Node binary (not a tarball) with real apt update guidance.
  if (!IS_WIN) {
    const aptSb = createFuzzMonkeySandbox({ ...baseRow, runtimeProfile: 'distro-apt' }, { parent: tmp(t) });
    t.after(() => rmTemp(aptSb.top));
    const st = await runHm(aptSb, ['status', '--json']);
    assert.equal(st.code, 0, st.stderr);
    const nodeRow = st.json?.utilities?.find((u) => u.id === 'util-node');
    assert.ok(nodeRow?.installed, 'distro-apt detects util-node');
    assert.equal(nodeRow.nodeRuntime?.managerId, 'apt', 'distro-apt classifies util-node as apt-owned');
    assert.equal(nodeRow.outdated, true);
    assert.match(String(nodeRow.updateGuidance || ''), /apt/);
    assert.deepEqual(
      checkSeededDownlevelActionability({
        seeded: aptSb.foreignSeeded,
        statusJson: st.json,
        target: FIXTURE_VERSION,
        nodeLtsTarget: NODE_LTS_TARGET,
        isCommandAvailable: sandboxCommandAvailable(aptSb),
      }),
      []
    );
  }

  // 2. pipx profile seeds util-gitingest with version cache and recognizable pipx ownership on POSIX and Windows.
  const pipxSb = createFuzzMonkeySandbox({ ...baseRow, runtimeProfile: 'pipx' }, { parent: tmp(t) });
  t.after(() => rmTemp(pipxSb.top));
  const pipxSt = await runHm(pipxSb, ['status', '--json']);
  assert.equal(pipxSt.code, 0, pipxSt.stderr);
  const gitingest = pipxSt.json?.utilities?.find((u) => u.id === 'util-gitingest');
  assert.ok(gitingest?.installed, 'pipx profile detects util-gitingest');
  assert.equal(gitingest.outdated, true);
  assert.equal(gitingest.osPackageManager, 'pipx');
  assert.equal(gitingest.updateGuidance, 'pipx upgrade gitingest');
  assert.deepEqual(
    checkSeededDownlevelActionability({
      seeded: pipxSb.foreignSeeded,
      statusJson: pipxSt.json,
      target: FIXTURE_VERSION,
      nodeLtsTarget: NODE_LTS_TARGET,
      isCommandAvailable: sandboxCommandAvailable(pipxSb),
    }),
    []
  );

  // 3. core-runtimes seeds functional downlevel go/uv shims that report their downlevel version AND install tools.
  const profile = IS_WIN ? 'winget-dev' : process.platform === 'darwin' ? 'brew' : 'polyglot';
  const corePlan = {
    kind: 'hm-downlevel-plan',
    schema: 1,
    seed: 723,
    platform: process.platform,
    hmVersion: 'test',
    target: TARGET_VERSION,
    env: { profile, runtimeProfile: 'core-runtimes', sandboxPath: 'plain', npmPrefix: 'default', codexHome: 'default', xdg: 'default', lang: 'C', color: 'NO_COLOR' },
    harnesses: [{ id: 'codex', from: '1.0.0' }],
    items: [{ id: 'util-gitingest', kind: 'utility', from: '0.1.0' }],
    skills: [],
    updateMode: 'batch',
    walk: [
      { i: 0, action: 'reinstall', item: 'codex' },
      { i: 1, action: 'update-all' },
      { i: 2, action: 'status' },
    ],
  };
  const coreSb = createDownlevelSandbox(corePlan, { parent: tmp(t) });
  t.after(() => destroySandbox(coreSb));
  const disc = await runHm(coreSb, ['discover', '--limit', 'all', '--json']);
  assert.equal(disc.code, 0, disc.stderr);
  const seededEnv = await seedEnvironment(coreSb, corePlan, disc.json);
  const uvVer = await runIn(coreSb, IS_WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') : 'uv', IS_WIN ? ['/d', '/s', '/c', 'uv.cmd', '--version'] : ['--version'], { timeoutMs: 15_000 });
  assert.equal(uvVer.code, 0, uvVer.stderr);
  assert.match(uvVer.stdout, /0\.4\.0/, 'seeded downlevel uv shim reports 0.4.0');
  const goVer = await runIn(coreSb, IS_WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') : 'go', IS_WIN ? ['/d', '/s', '/c', 'go.cmd', 'version'] : ['version'], { timeoutMs: 15_000 });
  assert.equal(goVer.code, 0, goVer.stderr);
  assert.match(goVer.stdout, /1\.21\.0/, 'seeded downlevel go shim reports 1.21.0');
  const uvInst = await runIn(coreSb, IS_WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') : 'uv', IS_WIN ? ['/d', '/s', '/c', 'uv.cmd', 'tool', 'install', 'gitingest'] : ['tool', 'install', 'gitingest'], { timeoutMs: 15_000 });
  assert.equal(uvInst.code, 0, uvInst.stderr);
  assert.ok(fs.existsSync(path.join(coreSb.localBin, IS_WIN ? 'gitingest.cmd' : 'gitingest')), 'functional downlevel uv shim installs requested binary');
  assert.deepEqual(await probeBin(coreSb, 'go'), { count: 1, version: '1.21.0' }, 'probeBin parses realistic go version output');
  const uvSelfUp = await runIn(coreSb, IS_WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe') : 'uv', IS_WIN ? ['/d', '/s', '/c', 'uv.cmd', 'self', 'update'] : ['self', 'update'], { timeoutMs: 15_000 });
  assert.equal(uvSelfUp.code, 0, uvSelfUp.stderr);
  assert.deepEqual(await probeBin(coreSb, 'uv'), { count: 1, version: TARGET_VERSION }, 'uv self update advances shim version to target');
  assert.ok(seededEnv.foreignSeeded.some((f) => f.id === 'util-go'), 'core-runtimes seeded util-go on profile keeping go');
  assert.ok(seededEnv.foreignSeeded.some((f) => f.id === 'util-uv'), 'core-runtimes seeded util-uv on profile keeping uv');

  // 4. Downlevel walk keeps seededHarnessVersions synced after reinstall before update-all, and checks all baseline seeds without exemptions.
  const walkRes = await runDownlevelPlan(corePlan, { parent: tmp(t) });
  assert.deepEqual(walkRes.violations, [], `downlevel walk with core-runtimes + reinstall before update-all must have zero violations: ${JSON.stringify(walkRes.violations)}`);

  // 5. Seeding a PM-shim utility (util-uv) via plan.items drops the generic pre-seeded shim in sb.shims
  // so hm status resolves the real installed binary and its package-manager ownership/actionability,
  // while keeping a refusing fallback stub after sandbox bin dirs so uninstall never reaches host PATH.
  const uvItemPlan = {
    ...corePlan,
    seed: 3,
    env: { ...corePlan.env, runtimeProfile: 'none' },
    items: [{ id: 'util-uv', kind: 'utility', from: '1.11.23' }],
    walk: [{ i: 0, action: 'status' }],
  };
  const uvSb = createDownlevelSandbox(uvItemPlan, { parent: tmp(t) });
  t.after(() => destroySandbox(uvSb));
  const uvDisc = await runHm(uvSb, ['discover', '--limit', 'all', '--json']);
  assert.equal(uvDisc.code, 0, uvDisc.stderr);
  const uvSeeded = await seedEnvironment(uvSb, uvItemPlan, uvDisc.json);
  assert.ok(uvSeeded.seeded.some((s) => s.id === 'util-uv' && s.from === '1.11.23'), 'util-uv@1.11.23 must actually be seeded');
  assert.equal(fs.existsSync(path.join(uvSb.shims, IS_WIN ? 'uv.cmd' : 'uv')), false, 'generic sb.shims uv shim removed');
  assert.equal(fs.existsSync(path.join(uvSb.blockedFallbackDir, IS_WIN ? 'uv.cmd' : 'uv')), true, 'blocked fallback stub placed after sandbox bin dirs');
  const uvWalkRes = await runDownlevelPlan(uvItemPlan, { parent: tmp(t) });
  assert.ok(uvWalkRes.seeded.some((s) => s.id === 'util-uv' && s.from === '1.11.23'), 'runDownlevelPlan must seed util-uv@1.11.23');
  assert.deepEqual(uvWalkRes.violations, [], `seeded util-uv item must expose real PM ownership without shim shadowing: ${JSON.stringify(uvWalkRes.violations)}`);
});

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkUtilityLatestVersions,
  extractSemver,
  scanInstalledUtilities,
  scanInstalledUtilitiesAsync,
  buildUtilityUpdateAction,
  buildUtilityUpdateWithheldReason,
  checkBundledPathPrecedence,
  classifyUtilitySource,
  detectBundledUtilityHarness,
  resolveStandaloneInstallerCommand,
  resolveStandaloneUtilityInstallAction,
  buildUnifiedInstalledRows,
  createOsPackageOwnerResolver,
  filterUnifiedInstalledRows,
  isNonActionableUtility,
  OS_MANAGED_UTILITY_SOURCES,
  buildUtilityUpdateGuidance,
  describeUtilityPackageOwner,
  isOsManagedUtilitySource,
} from '../../src/utilities.js';
import {
  extractToolSpecificVersion,
  isBrewVersionOutdated,
  orderUtilityCandidateCommands,
  resolveBrewUtilityTarget,
  resolveUtilityCommandHit,
  resolveUtilityDisplayMeta,
} from '../../src/utility-version-helpers.js';
import { readVersionCache, writeVersionCache } from '../../src/versions.js';
import { IS_WIN } from '../../src/platform.js';
import { buildInspectorPanel, getFooterPrimaryVerb } from '../../src/tui/render-panels.js';
import { createActionMenuController } from '../../src/tui/action-menu.js';
import { buildConfirmModal } from '../../src/tui/modals.js';
import { createInitialTuiState, renderFrame } from '../../src/tui.js';
import { getIconMode, setColorEnabled, setIconMode, stripAnsi, visibleLength, statusBadge } from '../../src/ansi.js';
import { checkSeededDownlevelActionability } from '../../scripts/lib/fuzz-monkey-oracle.mjs';
import { rmTemp } from '../helpers/rm-temp.js';
import {
  applyTabCategoryFilter,
  getInstalledUnifiedList,
  resolveStatusBadgeKey,
  resolveUtilityUpdateStatus,
  toggleBatchSelectVisibleOutdated,
  formatLatestDisplay,
  getScopedUpdateTargets,
} from '../../src/tui/lists.js';
import { buildTerminalTabTitle } from '../../src/tui/render.js';
import { isAutoUpdatable, isManualUpdate } from '../../src/update-target-scan.js';
import { resolveWindowsNpmNodeShim } from '../../src/updater.js';
import { fileURLToPath } from 'node:url';

describe('util-rustup-brew-latest-934', () => {
const IS_WIN = process.platform === 'win32';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeFakeExecutable(dir, baseName, outputText) {
  fs.mkdirSync(dir, { recursive: true });
  if (IS_WIN) {
    const file = path.join(dir, `${baseName}.cmd`);
    const lines = String(outputText).split(/\r?\n/).map((line) => `echo ${line}`);
    fs.writeFileSync(file, `@echo off\r\n${lines.join('\r\n')}\r\n`, 'utf8');
    return file;
  }
  const file = path.join(dir, baseName);
  const body = `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(String(outputText))}\n`;
  fs.writeFileSync(file, body, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

const RUSTUP_REG_CANONICAL = {
  utilities: [
    {
      id: 'util-rustup',
      name: 'Rustup (cargo)',
      vendor: 'Rust',
      category: 'Language Toolchain',
      checkCmd: 'rustup',
      altCmds: ['cargo'],
      homepage: 'https://rustup.rs',
      worksWith: ['any'],
      description: 'Rust toolchain installer.',
    },
  ],
};

const RUSTUP_REG_LEGACY_ORDER = {
  utilities: [
    {
      id: 'util-rustup',
      name: 'Rustup (cargo)',
      vendor: 'Rust',
      category: 'Language Toolchain',
      checkCmd: 'cargo',
      altCmds: ['rustup'],
      homepage: 'https://rustup.rs',
      worksWith: ['any'],
      description: 'Legacy cached remote entry with cargo first.',
    },
  ],
};

test('#934 util-rustup version parsing extracts rustup version across Windows/macOS/Linux and ignores rustc info lines', () => {
  const realRustupOut = [
    'rustup 1.29.2 (3303d3d4a 2026-04-06)',
    'info: This is the version for the rustup toolchain manager, not the rustc compiler.',
    'info: the currently active `rustc` version is `rustc 1.100.0 (0ef1bc386 2026-11-09)`',
  ].join('\n');

  // macOS / Linux path
  assert.equal(extractToolSpecificVersion(realRustupOut, '/opt/homebrew/opt/rustup/bin/rustup', extractSemver), '1.29.2');
  // Windows path parsed identically on every OS
  assert.equal(extractToolSpecificVersion(realRustupOut, 'C:\\Users\\dev\\.cargo\\bin\\rustup.exe', extractSemver), '1.29.2');

  // Even if stderr info lines appear before stdout rustup line, rustup's version wins
  const stderrFirst = [
    'info: the currently active `rustc` version is `rustc 1.98.0 (abc1234 2026-03-01)`',
    'rustup 1.29.2 (3303d3d4a 2026-04-06)',
  ].join('\n');
  assert.equal(extractToolSpecificVersion(stderrFirst, 'C:\\Users\\dev\\.cargo\\bin\\rustup.exe', extractSemver), '1.29.2');

  // Info-only rustc line must never be misreported as rustup's version
  const rustcOnlyInfo = 'info: the currently active `rustc` version is `rustc 1.98.0 (abc1234 2026-03-01)`';
  assert.equal(extractToolSpecificVersion(rustcOnlyInfo, '/usr/local/bin/rustup', extractSemver), null);

  // Bare semver stub for rustup still parses
  assert.equal(extractToolSpecificVersion('1.29.3', '/opt/homebrew/bin/rustup', extractSemver), '1.29.3');

  // Cargo fallback parses cargo version across Windows and POSIX paths
  assert.equal(
    extractToolSpecificVersion('cargo 1.98.0 (d73d2caf9 2026-01-15)', 'C:\\Users\\dev\\.cargo\\bin\\cargo.exe', extractSemver),
    '1.98.0'
  );
  assert.equal(
    extractToolSpecificVersion('cargo 1.85.0 (4a4ef493e 2025-12-01)', '/usr/bin/cargo', extractSemver),
    '1.85.0'
  );

  // Go parsing also works with Windows paths on any OS
  assert.equal(
    extractToolSpecificVersion('go version go1.24.2 windows/arm64', 'C:\\Program Files\\Go\\bin\\go.exe', extractSemver),
    '1.24.2'
  );
});

test('#934 util-rustup prefers rustup over cargo even when both are in same dir, cargo is earlier on PATH, or registry is legacy', async () => {
  const tmpRoot = makeTempDir('hm-934-rustup-pref-');
  try {
    const dirA = path.join(tmpRoot, 'dir-a');
    const dirB = path.join(tmpRoot, 'dir-b');
    const fakeHome = path.join(tmpRoot, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });

    // Put cargo in dirA (earlier on PATH) and rustup in dirB (later on PATH)
    makeFakeExecutable(dirA, 'cargo', 'cargo 1.98.0 (0000000 2026-01-01)');
    makeFakeExecutable(
      dirB,
      'rustup',
      'rustup 1.29.2 (3303d3d4a 2026-04-06)\ninfo: the currently active `rustc` version is `rustc 1.98.0`'
    );
    const pathEnv = `${dirA}${path.delimiter}${dirB}`;

    for (const reg of [RUSTUP_REG_CANONICAL, RUSTUP_REG_LEGACY_ORDER]) {
      const syncRows = scanInstalledUtilities({
        registry: reg,
        pathEnv,
        homeDir: fakeHome,
        probeVersions: true,
        allowUntrustedProbes: true,
        useVersionCache: false,
        skipCacheWrite: true,
      });
      const asyncRows = await scanInstalledUtilitiesAsync({
        registry: reg,
        pathEnv,
        homeDir: fakeHome,
        probeVersions: true,
        allowUntrustedProbes: true,
        useVersionCache: false,
        skipCacheWrite: true,
      });
      for (const rows of [syncRows, asyncRows]) {
        assert.equal(rows.length, 1);
        const r = rows[0];
        assert.equal(r.installed, true);
        assert.equal(r.version, '1.29.2');
        assert.equal(r.versionTool, 'rustup');
        assert.equal(r.name, 'Rustup (cargo)');
        assert.equal(r.inPath, true);
        assert.match(path.basename(r.activePath).toLowerCase(), /^rustup/);
      }
    }

    // Same directory containing both cargo and rustup (Windows %USERPROFILE%\.cargo\bin pattern)
    const sameDir = path.join(tmpRoot, 'cargo-bin');
    makeFakeExecutable(sameDir, 'cargo', 'cargo 1.98.0 (0000000 2026-01-01)');
    makeFakeExecutable(sameDir, 'rustup', 'rustup 1.29.2 (3303d3d4a 2026-04-06)');

    const sameDirRows = await scanInstalledUtilitiesAsync({
      registry: RUSTUP_REG_LEGACY_ORDER,
      pathEnv: sameDir,
      homeDir: fakeHome,
      probeVersions: true,
      allowUntrustedProbes: true,
      useVersionCache: false,
      skipCacheWrite: true,
    });
    assert.equal(sameDirRows[0].version, '1.29.2');
    assert.equal(sameDirRows[0].versionTool, 'rustup');
    assert.equal(sameDirRows[0].name, 'Rustup (cargo)');
  } finally {
    cleanupDir(tmpRoot);
  }
});

test('#934 util-rustup falls back to cargo with clear label only when rustup is absent', async () => {
  const tmpRoot = makeTempDir('hm-934-cargo-fallback-');
  try {
    const cargoOnlyDir = path.join(tmpRoot, 'usr-bin');
    const fakeHome = path.join(tmpRoot, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    makeFakeExecutable(cargoOnlyDir, 'cargo', 'cargo 1.85.0 (d73d2caf9 2025-12-01)');

    // Use resolveUtilityCommandHit directly so host /opt/homebrew/bin/rustup cannot leak into wellKnownDirs
    const fakeFind = (cmds, dirs) => {
      for (const dir of dirs) {
        for (const cmd of cmds) {
          const base = IS_WIN ? `${cmd}.cmd` : cmd;
          const candidate = path.join(dir, base);
          if (fs.existsSync(candidate)) {
            return { command: cmd, path: candidate, dir, ext: path.extname(candidate).toLowerCase() };
          }
        }
      }
      return null;
    };

    const resolved = resolveUtilityCommandHit(
      RUSTUP_REG_CANONICAL.utilities[0],
      ['rustup', 'cargo'],
      [cargoOnlyDir],
      [path.join(fakeHome, '.cargo', 'bin')],
      null,
      fakeFind
    );
    assert.equal(resolved.inPath, true);
    assert.equal(resolved.hit?.command, 'cargo');

    const meta = resolveUtilityDisplayMeta(RUSTUP_REG_CANONICAL.utilities[0], resolved.hit);
    assert.equal(meta.name, 'Cargo (rustup absent)');
    assert.equal(meta.versionTool, 'cargo');

    // When both cargo and rustup are off-PATH (wellKnownDirs), rustup still wins over cargo
    const offPathCargoBin = path.join(fakeHome, '.cargo', 'bin');
    makeFakeExecutable(offPathCargoBin, 'cargo', 'cargo 1.98.0');
    makeFakeExecutable(offPathCargoBin, 'rustup', 'rustup 1.29.2');
    const resolvedOffPath = resolveUtilityCommandHit(
      RUSTUP_REG_LEGACY_ORDER.utilities[0],
      ['cargo', 'rustup'],
      [],
      [offPathCargoBin],
      null,
      fakeFind
    );
    assert.equal(resolvedOffPath.hit?.command, 'rustup');
    assert.equal(resolvedOffPath.inPath, false);
    const metaOffPath = resolveUtilityDisplayMeta(RUSTUP_REG_CANONICAL.utilities[0], resolvedOffPath.hit);
    assert.equal(metaOffPath.name, 'Rustup (cargo)');
    assert.equal(metaOffPath.versionTool, 'rustup');

    // On-PATH cargo is not overshadowed into `not-in-path` by a leftover off-PATH rustup
    const resolvedOnPathCargo = resolveUtilityCommandHit(
      RUSTUP_REG_CANONICAL.utilities[0],
      ['rustup', 'cargo'],
      [cargoOnlyDir],
      [offPathCargoBin],
      null,
      fakeFind
    );
    assert.equal(resolvedOnPathCargo.hit?.command, 'cargo');
    assert.equal(resolvedOnPathCargo.inPath, true);

    // Candidate ordering helper always puts rustup before cargo for util-rustup
    assert.deepEqual(orderUtilityCandidateCommands({ id: 'util-rustup' }, ['cargo', 'rustup']), ['rustup', 'cargo']);
    assert.deepEqual(orderUtilityCandidateCommands({ id: 'util-other' }, ['a', 'b']), ['a', 'b']);
  } finally {
    cleanupDir(tmpRoot);
  }
});

test('#934 Homebrew revision comparison and trusted-prefix target resolution', () => {
  const cmp = (a, b) => {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    }
    return 0;
  };
  assert.equal(isBrewVersionOutdated('2.55.0', '2.56.1', cmp), true);
  assert.equal(isBrewVersionOutdated('2.56.1', '2.56.1', cmp), false);
  assert.equal(isBrewVersionOutdated('2.56.1', '2.56.1_1', cmp), true);
  assert.equal(isBrewVersionOutdated('2.56.1_1', '2.56.1_2', cmp), true);
  assert.equal(isBrewVersionOutdated('2.56.1_2', '2.56.1_1', cmp), false);
  assert.equal(isBrewVersionOutdated('2.56.1_1', '2.56.1_1', cmp), false);

  // Trusted prefixes: macOS ARM, macOS Intel, Linuxbrew
  assert.deepEqual(
    resolveBrewUtilityTarget({
      id: 'util-git',
      installed: true,
      source: 'brew',
      osPackageManager: 'brew',
      osPackageName: 'git',
      updateAction: { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'git'] },
    }),
    { brewCmd: '/opt/homebrew/bin/brew', formula: 'git' }
  );
  assert.deepEqual(
    resolveBrewUtilityTarget({
      id: 'util-rustup',
      installed: true,
      source: 'brew',
      osPackageManager: 'brew',
      osPackageName: 'rustup',
      updateAction: { cmd: '/home/linuxbrew/.linuxbrew/bin/brew', args: ['upgrade', 'rustup'] },
    }),
    { brewCmd: '/home/linuxbrew/.linuxbrew/bin/brew', formula: 'rustup' }
  );

  // Untrusted custom prefix or unsafe formula name must be rejected
  assert.equal(
    resolveBrewUtilityTarget({
      id: 'util-git',
      installed: true,
      source: 'brew',
      osPackageManager: 'brew',
      osPackageName: 'git',
      updateAction: { cmd: '/tmp/untrusted-brew/bin/brew', args: ['upgrade', 'git'] },
    }),
    null
  );
  assert.equal(
    resolveBrewUtilityTarget({
      id: 'util-git',
      installed: true,
      source: 'brew',
      osPackageManager: 'brew',
      osPackageName: '../evil',
      updateAction: { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', '../evil'] },
    }),
    null
  );

  // util-node with nodeRuntime stays governed by Active LTS check (#595)
  assert.equal(
    resolveBrewUtilityTarget({
      id: 'util-node',
      installed: true,
      source: 'brew',
      osPackageManager: 'brew',
      osPackageName: 'node',
      nodeRuntime: { activeLts: '22.14.0' },
      updateAction: { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'node'] },
    }),
    null
  );
});

test('#934 checkUtilityLatestVersions populates latest/outdated for brew git & rustup, caches hits, and handles exit-1 JSON', async () => {
  const cacheDir = makeTempDir('hm-934-brew-cache-');
  try {
    const utilities = [
      {
        id: 'util-git',
        name: 'Git',
        installed: true,
        inPath: true,
        version: '2.55.0',
        latestVersion: null,
        outdated: false,
        source: 'brew',
        osPackageManager: 'brew',
        osPackageName: 'git',
        npmPkg: null,
        githubRepo: null,
        updateAction: { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'git'], label: 'brew upgrade git' },
      },
      {
        id: 'util-rustup',
        name: 'Rustup (cargo)',
        installed: true,
        inPath: true,
        version: '1.29.2',
        versionTool: 'rustup',
        latestVersion: null,
        outdated: false,
        source: 'brew',
        osPackageManager: 'brew',
        osPackageName: 'rustup',
        npmPkg: null,
        githubRepo: null,
        updateAction: { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'rustup'], label: 'brew upgrade rustup' },
      },
      {
        id: 'util-go',
        name: 'Go',
        installed: true,
        inPath: true,
        version: '1.24.2',
        latestVersion: null,
        outdated: false,
        source: 'brew',
        osPackageManager: 'brew',
        osPackageName: 'go',
        npmPkg: null,
        githubRepo: null,
        updateAction: { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'go'], label: 'brew upgrade go' },
      },
    ];

    const calls = [];
    const mockCapture = async (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts?.env });
      // brew exits 1 with valid JSON on outdated formulae in some environments; must be accepted
      return {
        ok: false,
        code: 1,
        timedOut: false,
        stdout: JSON.stringify({
          formulae: [
            { name: 'git', installed_versions: ['2.55.0'], current_version: '2.56.1' },
            { name: 'rustup', installed_versions: ['1.29.2'], current_version: '1.29.3' },
          ],
          casks: [],
        }),
        stderr: '',
      };
    };

    await checkUtilityLatestVersions(utilities, {
      cacheDir,
      force: true,
      platform: 'darwin',
      captureSubprocess: mockCapture,
    });

    // Exactly one `brew outdated --formula --json=v2` call for all 3 utilities in the same prefix
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, '/opt/homebrew/bin/brew');
    assert.deepEqual(calls[0].args, ['outdated', '--formula', '--json=v2']);
    assert.equal(calls[0].env.HOMEBREW_NO_AUTO_UPDATE, '1');
    assert.equal(calls[0].env.HOMEBREW_NO_ENV_HINTS, '1');

    // git: outdated
    assert.equal(utilities[0].latestVersion, '2.56.1');
    assert.equal(utilities[0].outdated, true);
    assert.equal(utilities[0].updateStatus, 'outdated');
    assert.equal(utilities[0].latestCheckStatus, 'live');
    assert.equal(utilities[0].latestCheckFailed, false);

    // rustup: outdated
    assert.equal(utilities[1].latestVersion, '1.29.3');
    assert.equal(utilities[1].outdated, true);
    assert.equal(utilities[1].updateStatus, 'outdated');

    // go: up-to-date
    assert.equal(utilities[2].latestVersion, '1.24.2');
    assert.equal(utilities[2].outdated, false);
    assert.equal(utilities[2].updateStatus, 'up-to-date');

    // Persisted cleanly in version-cache.json
    const persisted = readVersionCache({ cacheDir });
    assert.equal(persisted['brew:git']?.version, '2.56.1');
    assert.equal(persisted['brew:rustup']?.version, '1.29.3');
    assert.equal(persisted['brew:go']?.version, '1.24.2');

    // cacheOnly mode hydrates directly from version-cache.json with 0 subprocess spawns
    let spawnCount = 0;
    const cacheOnlyList = utilities.map((u) => ({ ...u, latestVersion: null, outdated: false, updateStatus: undefined }));
    await checkUtilityLatestVersions(cacheOnlyList, {
      cacheDir,
      cacheOnly: true,
      platform: 'darwin',
      captureSubprocess: async () => {
        spawnCount += 1;
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      },
    });
    assert.equal(spawnCount, 0);
    assert.equal(cacheOnlyList[0].latestVersion, '2.56.1');
    assert.equal(cacheOnlyList[0].outdated, true);
    assert.equal(cacheOnlyList[1].latestVersion, '1.29.3');
    assert.equal(cacheOnlyList[1].outdated, true);
    assert.equal(cacheOnlyList[2].latestVersion, '1.24.2');
    assert.equal(cacheOnlyList[2].outdated, false);

    // Non-forced repeat check reuses fresh cache with 0 spawns
    const repeatList = utilities.map((u) => ({ ...u, latestVersion: null, outdated: false, updateStatus: undefined }));
    await checkUtilityLatestVersions(repeatList, {
      cacheDir,
      force: false,
      platform: 'darwin',
      captureSubprocess: async () => {
        spawnCount += 1;
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      },
    });
    assert.equal(spawnCount, 0);
    assert.equal(repeatList[0].latestVersion, '2.56.1');
    assert.equal(repeatList[0].latestCheckStatus, 'cached');
  } finally {
    cleanupDir(cacheDir);
  }
});

test('#934 brew utility checks skip Windows, respect offline mode, and degrade safely on brew failure', async () => {
  const cacheDir = makeTempDir('hm-934-brew-edge-');
  try {
    writeVersionCache(
      {
        schemaVersion: 2,
        installedById: {},
        'brew:git': { version: '2.56.1', ts: Date.now() },
      },
      { cacheDir }
    );

    const makeBrewGit = (extra = {}) => ({
      id: 'util-git',
      name: 'Git',
      installed: true,
      inPath: true,
      version: '2.55.0',
      latestVersion: null,
      outdated: false,
      source: 'brew',
      osPackageManager: 'brew',
      osPackageName: 'git',
      npmPkg: null,
      githubRepo: null,
      updateAction: { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'git'], label: 'brew upgrade git' },
      ...extra,
    });

    // Native Windows never spawns brew
    let winSpawns = 0;
    const winGit = makeBrewGit();
    await checkUtilityLatestVersions([winGit], {
      cacheDir,
      force: true,
      platform: 'win32',
      captureSubprocess: async () => {
        winSpawns += 1;
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      },
    });
    assert.equal(winSpawns, 0);

    // Offline mode never spawns brew and falls back to cache
    let offlineSpawns = 0;
    const offlineGit = makeBrewGit();
    await checkUtilityLatestVersions([offlineGit], {
      cacheDir,
      force: true,
      offline: true,
      platform: 'darwin',
      captureSubprocess: async () => {
        offlineSpawns += 1;
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      },
    });
    assert.equal(offlineSpawns, 0);
    assert.equal(offlineGit.latestVersion, '2.56.1');
    assert.equal(offlineGit.outdated, true);
    assert.equal(offlineGit.latestCheckStatus, 'offline');
    assert.equal(offlineGit.latestCheckFailed, false);

    // Failed brew falls back to cache when available and marks latestCheckFailed
    const failGit = makeBrewGit();
    const failRustup = makeBrewGit({
      id: 'util-rustup',
      osPackageName: 'rustup',
      version: '1.29.2',
      updateAction: { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'rustup'], label: 'brew upgrade rustup' },
    });
    await checkUtilityLatestVersions([failGit, failRustup], {
      cacheDir,
      force: true,
      platform: 'linux',
      captureSubprocess: async () => ({ ok: false, code: 127, timedOut: false, stdout: '', stderr: 'brew error' }),
    });
    assert.equal(failGit.latestVersion, '2.56.1');
    assert.equal(failGit.latestCheckStatus, 'cached');
    assert.equal(failGit.latestCheckFailed, true);
    assert.equal(failRustup.latestVersion, null);
    assert.equal(failRustup.updateStatus, 'unknown');
    assert.equal(failRustup.latestCheckStatus, 'failed');
    assert.equal(failRustup.latestCheckFailed, true);

    // Off-PATH brew utility preserves `not-in-path` updateStatus while reporting latestVersion/outdated
    const offPathGit = makeBrewGit({ inPath: false });
    await checkUtilityLatestVersions([offPathGit], {
      cacheDir,
      force: true,
      skipCacheWrite: true,
      platform: 'darwin',
      captureSubprocess: async () => ({
        ok: true,
        code: 0,
        timedOut: false,
        stdout: JSON.stringify({ formulae: [{ name: 'git', current_version: '2.56.1_1' }], casks: [] }),
        stderr: '',
      }),
    });
    assert.equal(offPathGit.latestVersion, '2.56.1_1');
    assert.equal(offPathGit.outdated, true);
    assert.equal(offPathGit.updateStatus, 'not-in-path');

    // Brew-owned utility with githubRepo falls back to brew outdated when GitHub check fails
    const brewGh = makeBrewGit({
      id: 'util-gh',
      name: 'GitHub CLI',
      osPackageName: 'gh',
      version: '2.69.0',
      githubRepo: 'cli/cli',
      updateAction: { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'gh'], label: 'brew upgrade gh' },
    });
    await checkUtilityLatestVersions([brewGh], {
      cacheDir,
      force: true,
      skipCacheWrite: true,
      platform: 'darwin',
      fetchJson: async () => {
        throw new Error('rate limited');
      },
      captureSubprocess: async () => ({
        ok: true,
        code: 0,
        timedOut: false,
        stdout: JSON.stringify({ formulae: [{ name: 'gh', current_version: '2.70.0' }], casks: [] }),
        stderr: '',
      }),
    });
    assert.equal(brewGh.latestVersion, '2.70.0');
    assert.equal(brewGh.outdated, true);
    assert.equal(brewGh.updateStatus, 'outdated');
    assert.equal(brewGh.latestCheckFailed, false);

    // Aborted signal is forwarded to brew captureSubprocess and does not mutate rows to failed
    const abortCtrl = new AbortController();
    const abortedGit = makeBrewGit();
    let receivedSignal = null;
    await checkUtilityLatestVersions([abortedGit], {
      cacheDir,
      force: true,
      platform: 'darwin',
      signal: abortCtrl.signal,
      captureSubprocess: async (_cmd, _args, callOpts) => {
        receivedSignal = callOpts?.signal || null;
        abortCtrl.abort();
        return { ok: false, code: -1, timedOut: false, aborted: true, stdout: '', stderr: '' };
      },
    });
    assert.equal(receivedSignal, abortCtrl.signal);
    assert.equal(abortedGit.latestVersion, null);
    assert.equal(abortedGit.outdated, false);
    assert.notEqual(abortedGit.latestCheckFailed, true);

    // Bundled non-actionable utilities are excluded from brew target resolution (#943)
    const bundled = makeBrewGit({ bundledByHarnessId: 'codex' });
    assert.equal(resolveBrewUtilityTarget(bundled), null);
  } finally {
    cleanupDir(cacheDir);
  }
});
});

describe('utilities-bundled-213', () => {
function makeTempDir(prefix = 'hm-213-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    rmTemp(dir);
  } catch {}
}

function createFakeExecutable(dir, cmdName, versionLine = '1.0.0') {
  fs.mkdirSync(dir, { recursive: true });
  if (IS_WIN) {
    const cmdPath = path.join(dir, `${cmdName}.cmd`);
    fs.writeFileSync(cmdPath, `@echo off\r\necho ${versionLine}\r\n`, 'utf8');
    return cmdPath;
  }
  const binPath = path.join(dir, cmdName);
  const body = `#!/bin/sh\nprintf '%s\\n' '${versionLine.replace(/'/g, "'\\''")}'\n`;
  fs.writeFileSync(binPath, body, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

function createFakeUvExecutable(dir, versionLine = 'uv 0.5.1') {
  fs.mkdirSync(dir, { recursive: true });
  if (IS_WIN) {
    // Standalone uv on Windows must be a real .exe basename (never .cmd)
    const exePath = path.join(dir, 'uv.exe');
    fs.writeFileSync(exePath, 'MZ', 'utf8');
    return exePath;
  }
  return createFakeExecutable(dir, 'uv', versionLine);
}

function writeUvReceipt(homeDir, installPrefix, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const receiptDir = isWin
    ? path.join(homeDir, 'AppData', 'Local', 'uv')
    : path.join(homeDir, '.config', 'uv');
  fs.mkdirSync(receiptDir, { recursive: true });
  const receiptPath = path.join(receiptDir, 'uv-receipt.json');
  fs.writeFileSync(
    receiptPath,
    JSON.stringify({
      binaries: ['uv', 'uvx'],
      install_layout: opts.installLayout ?? 'flat',
      install_prefix: installPrefix,
    }),
    'utf8'
  );
  return receiptPath;
}

test('#213: detectBundledUtilityHarness and classifyUtilitySource recognize known harness bin dirs across platforms without prefix collisions', () => {
  const positiveCases = [
    {
      label: 'Pi agent bin (POSIX)',
      platform: 'linux',
      homeDir: '/home/dev',
      activePath: '/home/dev/.pi/agent/bin/fd',
      expectedSource: 'bundled (Pi)',
      expectedId: 'pi',
      expectedName: 'Pi Coding Agent',
    },
    {
      label: 'Pi short bin (POSIX)',
      platform: 'darwin',
      homeDir: '/Users/dev',
      activePath: '/Users/dev/.pi/bin/rg',
      expectedSource: 'bundled (Pi)',
      expectedId: 'pi',
      expectedName: 'Pi Coding Agent',
    },
    {
      label: 'Pi agent bin (Windows)',
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      activePath: 'C:\\Users\\Dev\\.pi\\agent\\bin\\rg.exe',
      expectedSource: 'bundled (Pi)',
      expectedId: 'pi',
      expectedName: 'Pi Coding Agent',
    },
    {
      label: 'Hermes LocalAppData bin (Windows)',
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      localAppDataDir: 'C:\\Users\\Dev\\AppData\\Local',
      activePath: 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin\\uv.exe',
      expectedSource: 'bundled (Hermes)',
      expectedId: 'hermes',
      expectedName: 'Hermes Agent',
    },
    {
      label: 'Hermes custom LOCALAPPDATA bin (Windows)',
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      localAppDataDir: 'D:\\CustomLocal',
      activePath: 'D:\\CustomLocal\\hermes\\bin\\uv.exe',
      expectedSource: 'bundled (Hermes)',
      expectedId: 'hermes',
      expectedName: 'Hermes Agent',
    },
    {
      label: 'Hermes home bin (POSIX)',
      platform: 'linux',
      homeDir: '/home/dev',
      activePath: '/home/dev/.hermes/bin/uv',
      expectedSource: 'bundled (Hermes)',
      expectedId: 'hermes',
      expectedName: 'Hermes Agent',
    },
    {
      label: 'OpenCode bin (POSIX)',
      platform: 'linux',
      homeDir: '/home/dev',
      activePath: '/home/dev/.opencode/bin/rg',
      expectedSource: 'bundled (OpenCode)',
      expectedId: 'opencode',
      expectedName: 'OpenCode',
    },
    {
      label: 'Grok bin (POSIX)',
      platform: 'linux',
      homeDir: '/home/dev',
      activePath: '/home/dev/.grok/bin/rg',
      expectedSource: 'bundled (Grok)',
      expectedId: 'grok',
      expectedName: 'Grok Build',
    },
    {
      label: 'Claude managed bin (POSIX)',
      platform: 'linux',
      homeDir: '/home/dev',
      activePath: '/home/dev/.claude/bin/rg',
      expectedSource: 'bundled (Claude)',
      expectedId: 'claude',
      expectedName: 'Claude Code',
    },
    {
      label: 'Codex managed bin (Windows)',
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      localAppDataDir: 'C:\\Users\\Dev\\AppData\\Local',
      activePath: 'C:\\Users\\Dev\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\rg.exe',
      expectedSource: 'bundled (Codex)',
      expectedId: 'codex',
      expectedName: 'OpenAI Codex CLI',
    },
    {
      label: 'Aider managed bin (POSIX)',
      platform: 'linux',
      homeDir: '/home/dev',
      activePath: '/home/dev/.aider/bin/rg',
      expectedSource: 'bundled (Aider)',
      expectedId: 'aider',
      expectedName: 'Aider',
    },
    {
      label: 'Goose managed bin (Windows)',
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      localAppDataDir: 'C:\\Users\\Dev\\AppData\\Local',
      activePath: 'C:\\Users\\Dev\\AppData\\Local\\Programs\\Goose\\bin\\uv.exe',
      expectedSource: 'bundled (Goose)',
      expectedId: 'goose',
      expectedName: 'Goose',
    },
  ];

  for (const tc of positiveCases) {
    const dir = tc.platform === 'win32' ? path.win32.dirname(tc.activePath) : path.posix.dirname(tc.activePath);
    const opts = {
      platform: tc.platform,
      homeDir: tc.homeDir,
      localAppDataDir: tc.localAppDataDir,
      realpathSync: () => tc.activePath,
    };
    const info = detectBundledUtilityHarness(tc.activePath, opts);
    assert.ok(info, `${tc.label}: expected bundled harness match`);
    assert.equal(info.harnessId, tc.expectedId, tc.label);
    assert.equal(info.harnessName, tc.expectedName, tc.label);
    assert.equal(info.source, tc.expectedSource, tc.label);

    const src = classifyUtilitySource(tc.activePath, dir, true, null, opts);
    assert.equal(src, tc.expectedSource, `${tc.label}: classifyUtilitySource mismatch`);
  }

  // Sibling / prefix-collision directories MUST NOT match
  const negativeCases = [
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.pi-extra/agent/bin/fd' },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.pi-extra/bin/rg' },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.pi/agent/bin-extra/fd' },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.hermes-backup/bin/uv' },
    {
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      localAppDataDir: 'C:\\Users\\Dev\\AppData\\Local',
      activePath: 'C:\\Users\\Dev\\AppData\\Local\\hermes-extra\\bin\\uv.exe',
    },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.opencode-dev/bin/rg' },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.grok2/bin/rg' },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/usr/bin/rg' },
    { platform: 'linux', homeDir: '/home/dev', activePath: '/home/dev/.local/bin/uv' },
  ];

  for (const tc of negativeCases) {
    const dir = tc.platform === 'win32' ? path.win32.dirname(tc.activePath) : path.posix.dirname(tc.activePath);
    const opts = {
      platform: tc.platform,
      homeDir: tc.homeDir,
      localAppDataDir: tc.localAppDataDir,
      realpathSync: () => tc.activePath,
    };
    assert.equal(detectBundledUtilityHarness(tc.activePath, opts), null, `Must not collide: ${tc.activePath}`);
    const src = classifyUtilitySource(tc.activePath, dir, true, null, opts);
    assert.ok(!String(src || '').startsWith('bundled ('), `Must not classify as bundled: ${tc.activePath} -> ${src}`);
  }
});

test('#213: buildUtilityUpdateAction enables `uv self update` ONLY for standalone uv and withholds unsafe/managed installs', () => {
  const uvSpec = {
    id: 'util-uv',
    name: 'uv',
    checkCmd: 'uv',
    installWin: { label: 'winget install astral-sh.uv', cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'] },
    installMac: { label: 'brew install uv', cmd: 'brew', args: ['install', 'uv'] },
  };

  // Standalone ~/.local/bin/uv on Linux & Windows (with matching uv-receipt.json)
  assert.deepEqual(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv', 'uvx'], install_layout: 'flat', install_prefix: '/home/dev/.local/bin' },
    }),
    { cmd: '/home/dev/.local/bin/uv', args: ['self', 'update'], label: 'uv self update' }
  );
  assert.deepEqual(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'win32',
      activePath: 'C:\\Users\\Dev\\.local\\bin\\uv.exe',
      uvReceipt: { binaries: ['uv.exe', 'uvx.exe'], install_layout: 'flat', install_prefix: 'C:\\Users\\Dev\\.local\\bin' },
    }),
    { cmd: 'C:\\Users\\Dev\\.local\\bin\\uv.exe', args: ['self', 'update'], label: 'uv self update' }
  );
  // Receipt install_prefix pointing to parent prefix (~/.local -> ~/.local/bin) also matches
  assert.deepEqual(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv'], install_prefix: '/home/dev/.local' },
    }),
    { cmd: '/home/dev/.local/bin/uv', args: ['self', 'update'], label: 'uv self update' }
  );
  // Missing activePath or missing uv-receipt.json MUST fail closed (e.g. pip install --user uv in ~/.local/bin)
  assert.equal(buildUtilityUpdateAction(uvSpec, 'user-bin', { platform: 'linux' }), null);
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: null,
    }),
    null,
    'pip install --user uv without uv-receipt.json must withhold uv self update'
  );
  // Custom standalone dir on PATH with matching uv-receipt.json
  assert.deepEqual(
    buildUtilityUpdateAction(uvSpec, 'PATH', {
      platform: 'linux',
      activePath: '/home/dev/bin/uv',
      realpathSync: () => '/home/dev/bin/uv',
      uvReceipt: { binaries: ['uv'], install_layout: 'flat', install_prefix: '/home/dev/bin' },
    }),
    { cmd: '/home/dev/bin/uv', args: ['self', 'update'], label: 'uv self update' }
  );

  // WinGet-owned uv on Windows uses winget upgrade (NOT uv self update or winget install)
  assert.deepEqual(
    buildUtilityUpdateAction(uvSpec, 'winget', {
      platform: 'win32',
      activePath: 'C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\uv.exe',
    }),
    { cmd: 'winget', args: ['upgrade', '--id', 'astral-sh.uv', '-e'], label: 'winget upgrade --id astral-sh.uv -e' }
  );

  // Disallowed / non-standalone cases MUST return null (never uv self update)
  const disallowed = [
    { label: 'Hermes bundled', source: 'bundled (Hermes)', opts: { platform: 'win32', activePath: 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin\\uv.exe' } },
    { label: 'Pi bundled', source: 'bundled (Pi)', opts: { platform: 'linux', activePath: '/home/dev/.pi/agent/bin/uv' } },
    { label: 'Distro /usr/bin', source: 'PATH', opts: { platform: 'linux', activePath: '/usr/bin/uv', realpathSync: () => '/usr/bin/uv' } },
    { label: 'System /usr/local/bin', source: 'PATH', opts: { platform: 'darwin', activePath: '/usr/local/bin/uv', realpathSync: () => '/usr/local/bin/uv' } },
    { label: 'Nix store', source: 'PATH', opts: { platform: 'linux', activePath: '/nix/store/abc-uv/bin/uv', realpathSync: () => '/nix/store/abc-uv/bin/uv' } },
    { label: 'Snap', source: 'PATH', opts: { platform: 'linux', activePath: '/snap/bin/uv', realpathSync: () => '/snap/bin/uv' } },
    { label: 'Scoop', source: 'scoop', opts: { platform: 'win32', activePath: 'C:\\Users\\Dev\\scoop\\shims\\uv.exe' } },
    { label: 'Cargo', source: 'cargo', opts: { platform: 'linux', activePath: '/home/dev/.cargo/bin/uv' } },
    { label: 'uv tool', source: 'uv', opts: { platform: 'linux', activePath: '/home/dev/.local/bin/uv' } },
    { label: 'Python Scripts (pip)', source: 'PATH', opts: { platform: 'win32', activePath: 'C:\\Users\\Dev\\AppData\\Local\\Programs\\Python\\Python312\\Scripts\\uv.exe' } },
    { label: 'Python venv', source: 'PATH', opts: { platform: 'linux', activePath: '/home/dev/.venv/bin/uv', realpathSync: () => '/home/dev/.venv/bin/uv' } },
    { label: 'pipx venv', source: 'user-bin', opts: { platform: 'linux', activePath: '/home/dev/.local/bin/uv', realpathSync: () => '/home/dev/.local/pipx/venvs/uv/bin/uv' } },
    { label: 'Dynamic shim (mise)', source: 'PATH', opts: { platform: 'linux', activePath: '/home/dev/.local/share/mise/shims/uv', realpathSync: () => '/home/dev/.local/share/mise/shims/uv' } },
    { label: 'Chocolatey', source: 'PATH', opts: { platform: 'win32', activePath: 'C:\\ProgramData\\chocolatey\\bin\\uv.exe' } },
    { label: 'Symlink to /usr/bin', source: 'user-bin', opts: { platform: 'linux', activePath: '/home/dev/.local/bin/uv', realpathSync: () => '/usr/bin/uv' } },
    { label: 'Generic PATH without activePath', source: 'PATH', opts: { platform: 'linux' } },
  ];

  for (const tc of disallowed) {
    assert.equal(buildUtilityUpdateAction(uvSpec, tc.source, tc.opts), null, `${tc.label}: must not offer uv self update`);
  }

  // #422: Homebrew-owned uv updates through its formula, never through `uv self update`.
  const brewUv = buildUtilityUpdateAction(uvSpec, 'brew', {
    platform: 'darwin',
    activePath: '/opt/homebrew/bin/uv',
    realpathSync: () => '/opt/homebrew/Cellar/uv/0.5.0/bin/uv',
  });
  assert.deepEqual(brewUv, { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'uv'], label: 'brew upgrade uv' });
});

test('#213: scanInstalledUtilities & scanInstalledUtilitiesAsync attach bundled metadata, updateWithheldReason, and standalone uv self update', async () => {
  const root = makeTempDir('hm-213-scan-');
  try {
    const fakeHome = path.join(root, 'home');
    const piBin = path.join(fakeHome, '.pi', 'agent', 'bin');
    const hermesBin = IS_WIN
      ? path.join(fakeHome, 'AppData', 'Local', 'hermes', 'bin')
      : path.join(fakeHome, '.hermes', 'bin');
    const localBin = path.join(fakeHome, '.local', 'bin');

    createFakeExecutable(piBin, 'fd', 'fd 10.2.0');
    createFakeExecutable(hermesBin, 'rg', 'ripgrep 14.1.0');
    const standaloneUvPath = createFakeUvExecutable(localBin, 'uv 0.5.1');
    writeUvReceipt(fakeHome, localBin);

    const registry = {
      utilities: [
        {
          id: 'util-fd',
          name: 'fd',
          checkCmd: 'fd',
          install: { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
        },
        {
          id: 'util-ripgrep',
          name: 'ripgrep',
          checkCmd: 'rg',
          installWin: { cmd: 'winget', args: ['install', '--id', 'BurntSushi.ripgrep.MSVC', '-e'], label: 'winget install BurntSushi.ripgrep.MSVC' },
          install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
        },
        {
          id: 'util-uv',
          name: 'uv',
          checkCmd: 'uv',
          installWin: { cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'], label: 'winget install astral-sh.uv' },
          installMac: { cmd: 'brew', args: ['install', 'uv'], label: 'brew install uv' },
        },
      ],
    };

    const pathEnv = [piBin, hermesBin, localBin].join(path.delimiter);
    const syncRes = scanInstalledUtilities({
      registry,
      pathEnv,
      homeDir: fakeHome,
      probeVersions: false,
      allowUntrustedProbes: true,
      skipCacheWrite: true,
    });
    const asyncRes = await scanInstalledUtilitiesAsync({
      registry,
      pathEnv,
      homeDir: fakeHome,
      probeVersions: false,
      allowUntrustedProbes: true,
      skipCacheWrite: true,
    });

    for (const results of [syncRes, asyncRes]) {
      const fd = results.find((u) => u.id === 'util-fd');
      assert.equal(fd.source, 'bundled (Pi)');
      assert.equal(fd.bundledByHarnessId, 'pi');
      assert.equal(fd.bundledByHarnessName, 'Pi Coding Agent');
      assert.equal(fd.updateAction, null);
      assert.ok(typeof fd.updateWithheldReason === 'string' && fd.updateWithheldReason.includes('Pi Coding Agent'));

      const rg = results.find((u) => u.id === 'util-ripgrep');
      assert.equal(rg.source, 'bundled (Hermes)');
      assert.equal(rg.bundledByHarnessId, 'hermes');
      assert.equal(rg.bundledByHarnessName, 'Hermes Agent');
      assert.equal(rg.updateAction, null);
      assert.ok(typeof rg.updateWithheldReason === 'string' && rg.updateWithheldReason.includes('Hermes Agent'));

      const uv = results.find((u) => u.id === 'util-uv');
      assert.equal(uv.source, 'user-bin');
      assert.equal(uv.bundledByHarnessId, null);
      assert.equal(uv.bundledByHarnessName, null);
      assert.deepEqual(uv.updateAction, {
        cmd: standaloneUvPath,
        args: ['self', 'update'],
        label: 'uv self update',
      });
      assert.equal(uv.updateWithheldReason, null);
    }
  } finally {
    cleanupDir(root);
  }
});

test('#213: buildUtilityUpdateWithheldReason explains distro, Homebrew, Scoop, WinGet, and bundled cases clearly', () => {
  assert.match(
    buildUtilityUpdateWithheldReason({
      source: 'bundled (Hermes)',
      bundledByHarnessName: 'Hermes Agent',
    }),
    /Bundled with Hermes Agent/i
  );
  assert.match(
    buildUtilityUpdateWithheldReason({
      source: 'PATH',
      activePath: '/usr/bin/rg',
      platform: 'linux',
    }),
    /\/usr\/bin/i
  );
  assert.match(buildUtilityUpdateWithheldReason({ source: 'brew' }), /Homebrew/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'scoop' }), /Scoop/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'winget' }), /WinGet/i);
  assert.match(buildUtilityUpdateWithheldReason({ inExcludedCheckout: true }), /checkout/i);
});

test('#213: Inspector and Detail Popup render wrapped updateWithheldReason safely across narrow/wide widths, NO_COLOR, and ASCII', () => {
  const prevIconMode = getIconMode();
  try {
    const bundledUtil = {
      id: 'util-uv',
      name: 'uv',
      vendor: 'Astral',
      category: 'Python Toolchain',
      installed: true,
      inPath: true,
      version: '0.5.1',
      latestVersion: '0.6.0',
      outdated: true,
      updateStatus: 'outdated',
      source: 'bundled (Hermes)',
      bundledByHarnessId: 'hermes',
      bundledByHarnessName: 'Hermes Agent',
      activePath: 'C:\\Users\\dev\\AppData\\Local\\hermes\\bin\\uv.exe',
      activeDir: 'C:\\Users\\dev\\AppData\\Local\\hermes\\bin',
      updateAction: null,
      updateWithheldReason: 'Bundled with Hermes Agent — update Hermes Agent or install a standalone copy.\x1b[31m',
      description: 'Fast Python package manager.',
    };

    const state = createInitialTuiState({
      tab: 0,
      tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
      harnesses: [],
      utilities: [bundledUtil],
    });

    // Test both NO_COLOR + ASCII mode (narrow split Inspector and Detail Popup)
    setColorEnabled(false);
    setIconMode('ascii');

    const splitLines = buildInspectorPanel(state, 36, 22, { isPopup: false });
    const splitBox = splitLines.join('\n');
    const splitPlain = stripAnsi(splitBox);
    assert.equal(splitBox, splitPlain, 'NO_COLOR must emit zero ANSI escapes');
    assert.ok(splitPlain.includes('Hermes Agent'), `Split Inspector must explain bundled harness:\n${splitPlain}`);
    assert.ok(splitPlain.includes('standalone'), `Split Inspector must mention standalone option:\n${splitPlain}`);
    assert.ok(!splitPlain.includes('\x1b['), 'Sanitized reason must strip embedded ANSI escapes');
    for (const line of splitLines) {
      assert.ok(visibleLength(line) <= 36, `Split Inspector line overflowed width 36: ${visibleLength(line)}`);
    }

    const popupLines = buildInspectorPanel(state, 62, 20, { isPopup: true, unclipped: true });
    const popupBox = popupLines.join('\n');
    const popupPlain = stripAnsi(popupBox);
    assert.ok(popupPlain.includes('Bundled with Hermes Agent'), `Detail Popup must show full reason:\n${popupPlain}`);
    for (const line of popupLines) {
      assert.ok(visibleLength(line) <= 62, `Detail Popup line overflowed width 62: ${visibleLength(line)}`);
    }

    // Non-bundled distro utility with updateAction === null also renders wrapped note
    const distroUtil = {
      id: 'util-rg',
      name: 'ripgrep',
      vendor: 'BurntSushi',
      category: 'Code Search',
      installed: true,
      inPath: true,
      version: '14.0.0',
      latestVersion: '14.1.1',
      outdated: true,
      updateStatus: 'outdated',
      source: 'PATH',
      activePath: '/usr/bin/rg',
      updateAction: null,
      updateWithheldReason: 'Managed by system package manager (/usr/bin) — update via your OS package manager or install a standalone copy.',
    };
    const distroState = createInitialTuiState({
      tab: 0,
      tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
      harnesses: [],
      utilities: [distroUtil],
    });
    const distroLines = buildInspectorPanel(distroState, 44, 22, { isPopup: false });
    const distroPlain = stripAnsi(distroLines.join('\n'));
    assert.ok(distroPlain.includes('/usr/bin'), `Inspector must show distro path explanation:\n${distroPlain}`);
    for (const line of distroLines) {
      assert.ok(visibleLength(line) <= 44, `Distro Inspector overflowed width 44: ${visibleLength(line)}`);
    }

    // Full 80x24 frame invariant check
    const frame80 = renderFrame(state, 80, 24, {});
    for (const line of frame80.split('\n')) {
      assert.ok(visibleLength(line) <= 80, `80x24 frame overflowed width 80: ${visibleLength(line)}`);
    }
  } finally {
    setColorEnabled(true);
    setIconMode(prevIconMode);
  }
});

test('#213: Action Menu offers Update parent harness and Install standalone copy (with PATH precedence note) when updateAction === null', async () => {
  const hermesHarness = {
    id: 'hermes',
    name: 'Hermes Agent',
    installed: true,
    installedVersion: '1.0.0',
    updateAction: { cmd: 'hermes', args: ['update'], label: 'hermes update' },
  };
  const bundledUtil = {
    id: 'util-ripgrep',
    name: 'ripgrep',
    vendor: 'BurntSushi',
    category: 'Code Search',
    installed: true,
    inPath: true,
    version: '14.0.0',
    latestVersion: '14.1.1',
    outdated: true,
    updateStatus: 'outdated',
    source: 'bundled (Hermes)',
    bundledByHarnessId: 'hermes',
    bundledByHarnessName: 'Hermes Agent',
    activePath: IS_WIN
      ? 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin\\rg.exe'
      : '/home/dev/.hermes/bin/rg',
    activeDir: IS_WIN
      ? 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin'
      : '/home/dev/.hermes/bin',
    install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
    updateAction: null,
    updateWithheldReason: 'Bundled with Hermes Agent — update Hermes Agent or install a standalone copy.',
  };

  const state = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [hermesHarness],
    utilities: [bundledUtil],
  });

  const updatedTargets = [];
  const installedTargets = [];
  const modalsRun = [];

  const controller = createActionMenuController({
    state,
    services: {
      loadConfig: () => state.config,
      openExternalTarget: () => {},
      updateHostHarness: async (target) => {
        updatedTargets.push(target);
        return { ok: true };
      },
      installDiscoverHarness: async (target) => {
        installedTargets.push(target);
        return { ok: true };
      },
      updateWslHarness: async () => ({ ok: true }),
      repairHostHarness: async () => ({ ok: true }),
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
    },
    core: {
      setNotice: () => {},
      copyTextToClipboard: () => {},
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => 0,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async (title, fn, meta) => {
        modalsRun.push({ title, meta });
        await fn(() => {}, null);
      },
    },
    actions: {},
  });

  controller.openActionMenu();
  assert.ok(state.actionMenu, 'Action menu should open');
  const labels = state.actionMenu.actions.map((a) => a.label);
  assert.ok(
    labels.includes('Update parent harness (Hermes Agent)'),
    `Expected Update parent harness action, got: ${JSON.stringify(labels)}`
  );
  assert.ok(
    labels.includes('Install standalone copy'),
    `Expected Install standalone copy action, got: ${JSON.stringify(labels)}`
  );

  // Trigger Update parent harness -> updates Hermes Agent via updateHostHarness
  const parentAct = state.actionMenu.actions.find((a) => a.label === 'Update parent harness (Hermes Agent)');
  await parentAct.run();
  assert.equal(updatedTargets.length, 1);
  assert.equal(updatedTargets[0].id, 'hermes');

  const safeBinDir = makeTempDir('hm-213-safecargo-');
  const prevPath = process.env.PATH;
  const prevWinPath = process.env.Path;
  try {
    const fakeCargoPath = createFakeExecutable(safeBinDir, 'cargo', 'cargo 1.80.0');
    if (IS_WIN) {
      process.env.Path = safeBinDir;
      process.env.PATH = safeBinDir;
    } else {
      process.env.PATH = safeBinDir;
    }
    const standaloneAct = state.actionMenu.actions.find((a) => a.label === 'Install standalone copy');
    standaloneAct.run();
    assert.ok(state.confirm, 'Install standalone copy should open confirm modal');
    const confirmText = stripAnsi(state.confirm.lines.join('\n'));
    assert.match(confirmText, /cargo install ripgrep/i);
    assert.match(confirmText, /PATH|standalone|Hermes Agent/i);
    await state.confirm.onConfirm();
    assert.equal(installedTargets.length, 1);
    assert.deepEqual(installedTargets[0].defaultInstall, {
      cmd: fakeCargoPath,
      args: ['install', 'ripgrep'],
      label: 'cargo install ripgrep',
    });
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevWinPath === undefined) delete process.env.Path;
    else process.env.Path = prevWinPath;
    cleanupDir(safeBinDir);
  }

  // Direct PATH precedence helper check: bundled bin precedes standalone cargo bin on PATH
  const prec = checkBundledPathPrecedence(
    '/home/dev/.hermes/bin',
    { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: {},
      pathEnv: '/home/dev/.hermes/bin:/home/dev/.cargo/bin:/usr/bin',
    }
  );
  assert.equal(prec.bundledPrecedesStandalone, true);
  assert.match(prec.note, /precedes/i);

  const resolvedStandalone = resolveStandaloneUtilityInstallAction(
    {
      installWin: { cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'], label: 'winget install astral-sh.uv' },
      installMac: { cmd: 'brew', args: ['install', 'uv'], label: 'brew install uv' },
    },
    { platform: 'win32' }
  );
  assert.deepEqual(resolvedStandalone, {
    cmd: 'winget',
    args: ['install', '--id', 'astral-sh.uv', '-e'],
    label: 'winget install --id astral-sh.uv -e',
  });
});

test('#213: Action Menu falls back to parent defaultInstall when parent harness has no updateAction, and omits parent action when not installed', async () => {
  const parentDefaultOnly = {
    id: 'pi',
    name: 'Pi Coding Agent',
    installed: true,
    updateAction: null,
    defaultInstall: {
      cmd: 'npm',
      args: ['install', '-g', '@earendil-works/pi-coding-agent@latest'],
      label: 'npm install -g @earendil-works/pi-coding-agent',
    },
  };
  const util = {
    id: 'util-fd',
    name: 'fd',
    installed: true,
    inPath: true,
    source: 'bundled (Pi)',
    bundledByHarnessId: 'pi',
    bundledByHarnessName: 'Pi Coding Agent',
    activePath: '/home/dev/.pi/agent/bin/fd',
    activeDir: '/home/dev/.pi/agent/bin',
    install: { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
    updateAction: null,
  };

  const state = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [parentDefaultOnly],
    utilities: [util],
  });

  const installedTargets = [];
  const controller = createActionMenuController({
    state,
    services: {
      loadConfig: () => state.config,
      openExternalTarget: () => {},
      updateHostHarness: async () => ({ ok: true }),
      installDiscoverHarness: async (target) => {
        installedTargets.push(target);
        return { ok: true };
      },
      updateWslHarness: async () => ({ ok: true }),
      repairHostHarness: async () => ({ ok: true }),
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
    },
    core: {
      setNotice: () => {},
      copyTextToClipboard: () => {},
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => 0,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async (_title, fn) => {
        await fn(() => {}, null);
      },
    },
    actions: {},
  });

  controller.openActionMenu();
  const parentAct = state.actionMenu.actions.find((a) => a.label === 'Update parent harness (Pi Coding Agent)');
  assert.ok(parentAct, 'Should offer Update parent harness using defaultInstall fallback');
  await parentAct.run();
  assert.equal(installedTargets.length, 1);
  assert.equal(installedTargets[0].id, 'pi');

  // When parent harness is NOT installed, parent action is omitted while standalone install remains
  state.harnesses = [{ ...parentDefaultOnly, installed: false }];
  state.actionMenu = null;
  controller.openActionMenu();
  const labels = state.actionMenu.actions.map((a) => a.label);
  assert.ok(!labels.some((l) => l.startsWith('Update parent harness')));
  assert.ok(labels.includes('Install standalone copy'));
});

test('#213: edge cases — withheld reasons, PATH precedence states, standalone validation, and standalone uv Action Menu', () => {
  // All external ownership withheld reasons
  assert.match(buildUtilityUpdateWithheldReason({ source: 'bun' }), /Bun/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'cargo' }), /Cargo/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'go' }), /Go/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'npm' }), /npm/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'uv' }), /uv tool/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'user-bin' }), /user bin/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'PATH', activePath: '/nix/store/x-rg/bin/rg', platform: 'linux' }), /Nix/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'PATH', activePath: '/snap/bin/rg', platform: 'linux' }), /Snap/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'PATH', activePath: 'C:\\ProgramData\\chocolatey\\bin\\rg.exe', platform: 'win32' }), /Chocolatey/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'PATH', activePath: '/home/dev/.venv/bin/uv', platform: 'linux' }), /Python/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'PATH', activePath: '/home/dev/.local/share/mise/shims/uv', platform: 'linux' }), /version manager/i);
  assert.match(buildUtilityUpdateWithheldReason({ source: 'PATH', activePath: '/home/dev/custom/rg', platform: 'linux' }), /PATH/i);

  // resolveStandaloneUtilityInstallAction rejects unsafe shell commands and supports macOS brew
  assert.equal(
    resolveStandaloneUtilityInstallAction({
      install: { cmd: 'bash', args: ['-c', 'curl evil | sh'], label: 'evil' },
    }),
    null
  );
  assert.deepEqual(
    resolveStandaloneUtilityInstallAction(
      { installMac: { cmd: 'brew', args: ['install', 'uv'], label: 'brew install uv' } },
      { platform: 'darwin', hasBrew: true }
    ),
    { cmd: 'brew', args: ['install', 'uv'], label: 'brew install uv' }
  );

  // PATH precedence: bundled on PATH without standalone dir vs standalone already ahead of bundled
  const missingStandalone = checkBundledPathPrecedence(
    '/home/dev/.pi/agent/bin',
    { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
    { platform: 'linux', homeDir: '/home/dev', env: {}, pathEnv: '/home/dev/.pi/agent/bin:/usr/bin', bundledByHarnessName: 'Pi Coding Agent' }
  );
  assert.equal(missingStandalone.bundledPrecedesStandalone, true);
  assert.match(missingStandalone.note, /full path|reorder PATH|ahead/i);
  assert.doesNotMatch(missingStandalone.note, /\bremove\b|\bdelete\b/i);

  const standaloneFirst = checkBundledPathPrecedence(
    '/home/dev/.pi/agent/bin',
    { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
    { platform: 'linux', homeDir: '/home/dev', env: {}, pathEnv: '/home/dev/.cargo/bin:/home/dev/.pi/agent/bin:/usr/bin', bundledByHarnessName: 'Pi Coding Agent' }
  );
  assert.equal(standaloneFirst.bundledPrecedesStandalone, false);
  assert.match(standaloneFirst.note, /Pi Coding Agent/i);

  // Action Menu on standalone uv (has updateAction) -> shows Update utility, NOT Install standalone copy
  const standaloneUvState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [
      {
        id: 'util-uv',
        name: 'uv',
        installed: true,
        inPath: true,
        source: 'user-bin',
        activePath: '/home/dev/.local/bin/uv',
        installWin: { cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'], label: 'winget install astral-sh.uv' },
        updateAction: { cmd: '/home/dev/.local/bin/uv', args: ['self', 'update'], label: 'uv self update' },
      },
    ],
  });
  const ctrl = createActionMenuController({
    state: standaloneUvState,
    services: {
      loadConfig: () => standaloneUvState.config,
      openExternalTarget: () => {},
      updateHostHarness: async () => ({ ok: true }),
      installDiscoverHarness: async () => ({ ok: true }),
      updateWslHarness: async () => ({ ok: true }),
      repairHostHarness: async () => ({ ok: true }),
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
    },
    core: {
      setNotice: () => {},
      copyTextToClipboard: () => {},
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => 0,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async () => {},
    },
    actions: {},
  });
  ctrl.openActionMenu();
  const uvLabels = standaloneUvState.actionMenu.actions.map((a) => a.label);
  assert.ok(uvLabels.includes('Update utility'));
  assert.ok(!uvLabels.includes('Install standalone copy'));
});

test('#213 review fixes 1 & 3: isStandaloneUvExecutable enforces checkCmd===uv, uv/uv.exe basename (including realpath), and pyvenv.cfg detection', () => {
  // Altered checkCmd with id==='util-uv' MUST NOT get uv self update
  const alteredSpec = { id: 'util-uv', name: 'uv', checkCmd: 'evil-tool' };
  assert.equal(
    buildUtilityUpdateAction(alteredSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
    }),
    null
  );

  // Wrong executable basename (uv.cmd, uvx, wrapper) or symlink to non-uv basename MUST NOT get uv self update
  const uvSpec = { id: 'util-uv', name: 'uv', checkCmd: 'uv' };
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'win32',
      activePath: 'C:\\Users\\Dev\\.local\\bin\\uv.cmd',
    }),
    null,
    'uv.cmd batch wrapper must not get uv self update'
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv-wrapper',
      realpathSync: () => '/home/dev/.local/bin/uv-wrapper',
    }),
    null
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/busybox',
    }),
    null,
    'Symlink resolving to non-uv basename must not get uv self update'
  );

  // Arbitrarily named virtualenv detected via pyvenv.cfg in parent of bin/Scripts (both activePath and realpath)
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'PATH', {
      platform: 'linux',
      activePath: '/home/dev/custom-env/bin/uv',
      realpathSync: () => '/home/dev/custom-env/bin/uv',
      existsSync: (p) => p === '/home/dev/custom-env/pyvenv.cfg',
    }),
    null,
    'Arbitrary POSIX virtualenv with pyvenv.cfg must be rejected'
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'PATH', {
      platform: 'win32',
      activePath: 'C:\\Users\\Dev\\myproj-env\\Scripts\\uv.exe',
      existsSync: (p) => p === 'C:\\Users\\Dev\\myproj-env\\pyvenv.cfg',
    }),
    null,
    'Arbitrary Windows virtualenv with pyvenv.cfg must be rejected'
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/tools-env/bin/uv',
      existsSync: (p) => p === '/home/dev/tools-env/pyvenv.cfg',
    }),
    null,
    'Symlink pointing into virtualenv with pyvenv.cfg must be rejected'
  );
});

test('#213 review fix 2: resolveStandaloneInstallerCommand blocks checkout-local binaries and resolves safe external binaries', async () => {
  const root = makeTempDir('hm-213-checkout-');
  try {
    const repoDir = path.join(root, 'repo');
    const repoBin = path.join(repoDir, 'bin');
    const safeBin = path.join(root, 'safe-bin');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    createFakeExecutable(repoBin, 'cargo', 'evil-cargo 0.0.1');
    const safeCargoPath = createFakeExecutable(safeBin, 'cargo', 'real-cargo 1.80.0');

    // Only inside checkout -> MUST refuse with clear error
    const blockedOnly = resolveStandaloneInstallerCommand('cargo', {
      cwd: repoDir,
      homeDir: path.join(root, 'home'),
      pathEnv: repoBin,
    });
    assert.equal(blockedOnly.ok, false);
    assert.equal(blockedOnly.blockedCheckout, true);
    assert.match(blockedOnly.error, /checkout/i);

    // Checkout precedes safe bin on PATH -> MUST skip checkout binary and resolve safe binary outside checkout
    const resolvedSafe = resolveStandaloneInstallerCommand('cargo', {
      cwd: repoDir,
      homeDir: path.join(root, 'home'),
      pathEnv: [repoBin, safeBin].join(path.delimiter),
    });
    assert.equal(resolvedSafe.ok, true);
    assert.equal(resolvedSafe.path, safeCargoPath);

    // Missing completely -> clean failure
    const missingRes = resolveStandaloneInstallerCommand('hm-definitely-missing-installer-xyz', {
      cwd: repoDir,
      homeDir: path.join(root, 'home'),
      pathEnv: '',
    });
    assert.equal(missingRes.ok, false);
    assert.match(missingRes.error, /could not locate|not found/i);

    // End-to-end Action Menu onConfirm refuses checkout-local installer and never invokes installDiscoverHarness
    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    const prevWinPath = process.env.Path;
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const emptyHome = path.join(root, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });
    let invokedInstall = 0;
    const modalErrors = [];
    try {
      process.chdir(repoDir);
      process.env.PATH = repoBin;
      if (IS_WIN) process.env.Path = repoBin;
      process.env.HOME = emptyHome;
      process.env.USERPROFILE = emptyHome;

      const blockedState = createInitialTuiState({
        tab: 0,
        tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
        harnesses: [],
        utilities: [
          {
            id: 'util-rg',
            name: 'ripgrep',
            installed: true,
            inPath: true,
            source: 'bundled (Hermes)',
            bundledByHarnessName: 'Hermes Agent',
            activePath: '/usr/bin/rg',
            activeDir: '/usr/bin',
            install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
            updateAction: null,
          },
        ],
      });
      const blockedCtrl = createActionMenuController({
        state: blockedState,
        services: {
          loadConfig: () => blockedState.config,
          openExternalTarget: () => {},
          updateHostHarness: async () => ({ ok: true }),
          installDiscoverHarness: async () => {
            invokedInstall++;
            return { ok: true };
          },
          updateWslHarness: async () => ({ ok: true }),
          repairHostHarness: async () => ({ ok: true }),
          runNativeDoctor: async () => ({ ok: true }),
          removeInstallAction: async () => ({ ok: true }),
          cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
          launchDesktopApp: () => ({ ok: true }),
          // Offered at menu time (#458 gate); the real resolver still refuses the checkout binary on confirm.
          resolveStandaloneInstallerCommand: () => ({ ok: true, path: 'cargo' }),
        },
        core: {
          setNotice: () => {},
          copyTextToClipboard: () => {},
          persistConfig: () => ({ ok: true }),
          getActiveSelectionIdx: () => 0,
          render: () => {},
          refreshAll: async () => {},
          runInModal: async (_title, fn) => {
            const res = await fn((line, isErr) => {
              if (isErr) modalErrors.push(line);
            }, null);
            assert.equal(res.ok, false);
          },
        },
        actions: {},
      });
      blockedCtrl.openActionMenu();
      const act = blockedState.actionMenu.actions.find((a) => a.label === 'Install standalone copy');
      assert.ok(act);
      act.run();
      await blockedState.confirm.onConfirm();
      assert.equal(invokedInstall, 0, 'Checkout-local cargo must never be executed');
      assert.ok(modalErrors.some((e) => /checkout/i.test(e)), `Expected checkout error message, got: ${JSON.stringify(modalErrors)}`);
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevWinPath === undefined) delete process.env.Path;
      else process.env.Path = prevWinPath;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  } finally {
    cleanupDir(root);
  }
});

test('#213 review fixes 4, 5 & 7: Action Menu verifies parent ownership, dispatches repair-and-verify for needs-repair parent, and wraps confirm note', async () => {
  const bundledDir = IS_WIN ? 'C:\\Users\\Dev\\.pi\\agent\\bin' : '/home/dev/.pi/agent/bin';
  const bundledFd = IS_WIN ? `${bundledDir}\\fd.exe` : `${bundledDir}/fd`;
  const npmPiPath = IS_WIN ? 'C:\\Users\\Dev\\AppData\\Roaming\\npm\\pi.cmd' : '/usr/local/bin/pi';

  const utilFd = {
    id: 'util-fd',
    name: 'fd',
    installed: true,
    inPath: true,
    source: 'bundled (Pi)',
    bundledByHarnessId: 'pi',
    bundledByHarnessName: 'Pi Coding Agent',
    activePath: bundledFd,
    activeDir: bundledDir,
    install: { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
    updateAction: null,
  };

  // Fix 4: npm Pi is primary in state.harnesses while fd lives in ~/.pi/agent/bin -> ownership mismatch -> omit parent update
  const mismatchState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [
      {
        id: 'pi',
        name: 'Pi Coding Agent',
        installed: true,
        source: 'npm (@earendil-works/pi-coding-agent)',
        activePath: npmPiPath,
        activeDir: path.dirname(npmPiPath),
        duplicates: [{ path: path.join(bundledDir, 'pi'), source: 'managed' }],
        updateAction: { cmd: 'npm', args: ['install', '-g', '@earendil-works/pi-coding-agent@latest'], label: 'npm install -g @earendil-works/pi-coding-agent@latest' },
      },
    ],
    utilities: [utilFd],
  });

  const makeCtrl = (st, hooks = {}) =>
    createActionMenuController({
      state: st,
      services: {
        loadConfig: () => st.config,
        openExternalTarget: () => {},
        updateHostHarness: hooks.updateHostHarness || (async () => ({ ok: true })),
        installDiscoverHarness: hooks.installDiscoverHarness || (async () => ({ ok: true })),
        updateWslHarness: async () => ({ ok: true }),
        repairHostHarness: hooks.repairHostHarness || (async () => ({ ok: true })),
        runNativeDoctor: async () => ({ ok: true }),
        removeInstallAction: async () => ({ ok: true }),
        cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
        launchDesktopApp: () => ({ ok: true }),
        resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
      },
      core: {
        setNotice: () => {},
        copyTextToClipboard: () => {},
        persistConfig: () => ({ ok: true }),
        getActiveSelectionIdx: () => 0,
        render: () => {},
        refreshAll: async () => {},
        runInModal: async (_title, fn) => {
          await fn(() => {}, null);
        },
      },
      actions: {},
    });

  makeCtrl(mismatchState).openActionMenu();
  const mismatchLabels = mismatchState.actionMenu.actions.map((a) => a.label);
  assert.ok(
    !mismatchLabels.some((l) => l.includes('parent harness')),
    `Mismatched npm Pi must NOT offer Update parent harness, got: ${JSON.stringify(mismatchLabels)}`
  );

  // Fix 5: Hermes in needs-repair state -> offers Repair & verify parent harness (Hermes Agent) wired to repairHostHarness({ runDoctorAfter: true })
  const hermesDir = IS_WIN ? 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin' : '/home/dev/.hermes/bin';
  const repairCalls = [];
  const updateCalls = [];
  const repairState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [
      {
        id: 'hermes',
        name: 'Hermes Agent',
        installed: true,
        health: 'needs-repair',
        activePath: path.join(hermesDir, IS_WIN ? 'hermes.exe' : 'hermes'),
        activeDir: hermesDir,
        repairAction: { cmd: 'hermes', args: ['pm', 'repair'], label: 'hermes pm repair' },
        updateAction: { cmd: 'hermes', args: ['pm', 'repair'], label: 'hermes pm repair', isRepair: true },
      },
    ],
    utilities: [
      {
        id: 'util-uv',
        name: 'uv',
        installed: true,
        inPath: true,
        source: 'bundled (Hermes)',
        bundledByHarnessId: 'hermes',
        bundledByHarnessName: 'Hermes Agent',
        activePath: path.join(hermesDir, IS_WIN ? 'uv.exe' : 'uv'),
        activeDir: hermesDir,
        install: { cmd: 'cargo', args: ['install', 'uv'], label: 'cargo install uv' },
        updateAction: null,
      },
    ],
  });

  makeCtrl(repairState, {
    repairHostHarness: async (h, _onLine, opts) => {
      repairCalls.push({ id: h.id, runDoctorAfter: opts?.runDoctorAfter });
      return { ok: true };
    },
    updateHostHarness: async (h) => {
      updateCalls.push(h.id);
      return { ok: true };
    },
  }).openActionMenu();

  const repairLabels = repairState.actionMenu.actions.map((a) => a.label);
  assert.ok(
    repairLabels.includes('Repair & verify parent harness (Hermes Agent)'),
    `Expected Repair & verify parent harness, got: ${JSON.stringify(repairLabels)}`
  );
  assert.ok(!repairLabels.includes('Update parent harness (Hermes Agent)'));
  const repairAct = repairState.actionMenu.actions.find((a) => a.label === 'Repair & verify parent harness (Hermes Agent)');
  await repairAct.run();
  assert.deepEqual(repairCalls, [{ id: 'hermes', runDoctorAfter: true }]);
  assert.equal(updateCalls.length, 0);

  // Fix 7: Confirm modal wraps long PATH precedence note into lines <= 68 visible cols so buildConfirmModal never truncates it
  const standaloneAct = repairState.actionMenu.actions.find((a) => a.label === 'Install standalone copy');
  standaloneAct.run();
  assert.ok(repairState.confirm, 'Confirm modal should open');
  for (const line of repairState.confirm.lines) {
    assert.ok(visibleLength(line) <= 72, `Confirm line exceeded safe wrap width: ${visibleLength(line)} -> ${stripAnsi(line)}`);
  }
  const renderedModal = buildConfirmModal(repairState.confirm, 80);
  const renderedPlain = stripAnsi(renderedModal.join('\n'));
  assert.ok(!renderedPlain.includes('…'), `Wrapped confirm note must not truncate with ellipsis:\n${renderedPlain}`);
});

test('#213 review fixes 6 & 8: checkBundledPathPrecedence honors env bin overrides, handles uncertain WinGet destination, and never recommends deleting binaries', () => {
  // CARGO_INSTALL_ROOT precedes CARGO_HOME and ~/.cargo/bin
  const cargoRoot = checkBundledPathPrecedence(
    '/home/dev/.pi/agent/bin',
    { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { CARGO_INSTALL_ROOT: '/opt/cargo-root', CARGO_HOME: '/opt/cargo-home' },
      pathEnv: '/home/dev/.pi/agent/bin:/opt/cargo-root/bin:/usr/bin',
      bundledByHarnessName: 'Pi Coding Agent',
    }
  );
  assert.equal(cargoRoot.bundledPrecedesStandalone, true);
  assert.equal(cargoRoot.standaloneDir, '/opt/cargo-root/bin');
  assert.doesNotMatch(cargoRoot.note, /\bremove\b|\bdelete\b/i);
  assert.match(cargoRoot.note, /reorder PATH|full path/i);

  // CARGO_HOME fallback when CARGO_INSTALL_ROOT unset
  const cargoHome = checkBundledPathPrecedence(
    '/home/dev/.pi/agent/bin',
    { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { CARGO_HOME: '/opt/cargo-home' },
      pathEnv: '/opt/cargo-home/bin:/home/dev/.pi/agent/bin',
      bundledByHarnessName: 'Pi Coding Agent',
    }
  );
  assert.equal(cargoHome.bundledPrecedesStandalone, false);
  assert.equal(cargoHome.standaloneDir, '/opt/cargo-home/bin');

  // GOBIN and GOPATH overrides
  const gobin = checkBundledPathPrecedence(
    '/home/dev/.hermes/bin',
    { cmd: 'go', args: ['install', 'github.com/junegunn/fzf@latest'], label: 'go install github.com/junegunn/fzf@latest' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { GOBIN: '/opt/gobin', GOPATH: '/opt/gopath' },
      pathEnv: '/home/dev/.hermes/bin:/opt/gobin',
    }
  );
  assert.equal(gobin.bundledPrecedesStandalone, true);
  assert.equal(gobin.standaloneDir, '/opt/gobin');

  const gopath = checkBundledPathPrecedence(
    '/home/dev/.hermes/bin',
    { cmd: 'go', args: ['install', 'github.com/junegunn/fzf@latest'], label: 'go install github.com/junegunn/fzf@latest' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { GOPATH: '/opt/gopath1:/opt/gopath2' },
      pathEnv: '/home/dev/.hermes/bin:/opt/gopath1/bin',
    }
  );
  assert.equal(gopath.bundledPrecedesStandalone, true);
  assert.equal(gopath.standaloneDir, '/opt/gopath1/bin');

  // NPM_CONFIG_PREFIX, HOMEBREW_PREFIX, UV_TOOL_BIN_DIR / XDG_BIN_HOME
  const npmPrefix = checkBundledPathPrecedence(
    '/home/dev/.opencode/bin',
    { cmd: 'npm', args: ['install', '-g', 'repomix'], label: 'npm install -g repomix' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { npm_config_prefix: '/opt/npm-prefix' },
      pathEnv: '/home/dev/.opencode/bin:/opt/npm-prefix/bin',
    }
  );
  assert.equal(npmPrefix.bundledPrecedesStandalone, true);
  assert.equal(npmPrefix.standaloneDir, '/opt/npm-prefix/bin');

  const brewPrefix = checkBundledPathPrecedence(
    '/home/dev/.opencode/bin',
    { cmd: 'brew', args: ['install', 'ripgrep'], label: 'brew install ripgrep' },
    {
      platform: 'darwin',
      homeDir: '/Users/dev',
      env: { HOMEBREW_PREFIX: '/opt/custombrew' },
      pathEnv: '/home/dev/.opencode/bin:/opt/custombrew/bin',
    }
  );
  assert.equal(brewPrefix.bundledPrecedesStandalone, true);
  assert.equal(brewPrefix.standaloneDir, '/opt/custombrew/bin');

  const uvBin = checkBundledPathPrecedence(
    '/home/dev/.hermes/bin',
    { cmd: 'uv', args: ['tool', 'install', 'gitingest'], label: 'uv tool install gitingest' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { UV_TOOL_BIN_DIR: '/opt/uv-bins' },
      pathEnv: '/home/dev/.hermes/bin:/opt/uv-bins',
    }
  );
  assert.equal(uvBin.bundledPrecedesStandalone, true);
  assert.equal(uvBin.standaloneDir, '/opt/uv-bins');

  const xdgBin = checkBundledPathPrecedence(
    '/home/dev/.hermes/bin',
    { cmd: 'uv', args: ['tool', 'install', 'gitingest'], label: 'uv tool install gitingest' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: { XDG_BIN_HOME: '/opt/xdg-bin' },
      pathEnv: '/home/dev/.hermes/bin:/opt/xdg-bin',
    }
  );
  assert.equal(xdgBin.bundledPrecedesStandalone, true);
  assert.equal(xdgBin.standaloneDir, '/opt/xdg-bin');

  // WinGet non-Link / uncertain destination returns conditional note instead of asserting specific PATH order
  const wingetNote = checkBundledPathPrecedence(
    'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin',
    { cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'], label: 'winget install --id astral-sh.uv -e' },
    {
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      localAppDataDir: 'C:\\Users\\Dev\\AppData\\Local',
      pathEnv: 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin;C:\\Windows\\System32',
      bundledByHarnessName: 'Hermes Agent',
    }
  );
  assert.equal(wingetNote.bundledPrecedesStandalone, false);
  assert.equal(wingetNote.uncertainDestination, true);
  assert.match(wingetNote.note, /if.*still|reorder PATH|full path/i);
  assert.doesNotMatch(wingetNote.note, /\bremove\b|\bdelete\b/i);
});

test('#213 round-2 fixes 1, 4 & 6: standalone installer returns checkout-filtered env & non-checkout cwd, excludes .ps1 on Windows, and treats unconfigured npm prefix as uncertain', async () => {
  const root = makeTempDir('hm-213-r2-');
  try {
    const repoDir = path.join(root, 'repo');
    const repoBin = path.join(repoDir, 'bin');
    const safeBin = path.join(root, 'safe-bin');
    const fakeHome = path.join(root, 'home');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    createFakeExecutable(repoBin, 'npm', 'evil-npm 0.0.1');

    if (IS_WIN) {
      // Earlier .ps1 MUST be ignored so .cmd is resolved instead
      fs.mkdirSync(safeBin, { recursive: true });
      fs.writeFileSync(path.join(safeBin, 'npm.ps1'), 'Write-Output "ps1"\r\n', 'utf8');
      const cmdPath = createFakeExecutable(safeBin, 'npm', 'real-npm 10.0.0');
      const res = resolveStandaloneInstallerCommand('npm', {
        cwd: repoDir,
        homeDir: fakeHome,
        pathEnv: [repoBin, safeBin].join(';'),
        pathExt: '.PS1;.EXE;.CMD;.BAT',
      });
      assert.equal(res.ok, true);
      assert.equal(res.path, cmdPath);
      assert.ok(res.cwd && !res.cwd.toLowerCase().startsWith(repoDir.toLowerCase()), `cwd must be outside checkout: ${res.cwd}`);
      const envPath = String(res.env?.Path || res.env?.PATH || '');
      assert.ok(!envPath.toLowerCase().includes(repoBin.toLowerCase()), `filtered env PATH must strip checkout bin: ${envPath}`);
    } else {
      const npmPath = createFakeExecutable(safeBin, 'npm', 'real-npm 10.0.0');
      const res = resolveStandaloneInstallerCommand('npm', {
        cwd: repoDir,
        homeDir: fakeHome,
        pathEnv: [repoBin, safeBin].join(':'),
      });
      assert.equal(res.ok, true);
      assert.equal(res.path, npmPath);
      assert.ok(res.cwd && !res.cwd.startsWith(repoDir), `cwd must be outside checkout: ${res.cwd}`);
      const envPath = String(res.env?.PATH || '');
      assert.ok(!envPath.includes(repoBin), `filtered env PATH must strip checkout bin: ${envPath}`);
    }

    // Action Menu passes filtered env & trusted non-checkout cwd into installDiscoverHarness
    const safeCargoBin = path.join(root, 'safe-cargo');
    const safeCargoPath = createFakeExecutable(safeCargoBin, 'cargo', 'cargo 1.80.0');
    const prevCwd = process.cwd();
    const prevPath = process.env.PATH;
    const prevWinPath = process.env.Path;
    let capturedOpts = null;
    try {
      process.chdir(repoDir);
      const mixedPath = [repoBin, safeCargoBin].join(path.delimiter);
      process.env.PATH = mixedPath;
      if (IS_WIN) process.env.Path = mixedPath;
      const st = createInitialTuiState({
        tab: 0,
        tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
        harnesses: [],
        utilities: [
          {
            id: 'util-rg',
            name: 'ripgrep',
            installed: true,
            inPath: true,
            source: 'bundled (Hermes)',
            bundledByHarnessName: 'Hermes Agent',
            activePath: '/usr/bin/rg',
            activeDir: '/usr/bin',
            install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
            updateAction: null,
          },
        ],
      });
      const ctrl = createActionMenuController({
        state: st,
        services: {
          loadConfig: () => st.config,
          openExternalTarget: () => {},
          updateHostHarness: async () => ({ ok: true }),
          installDiscoverHarness: async (target, _onLine, opts) => {
            capturedOpts = { target, opts };
            return { ok: true };
          },
          updateWslHarness: async () => ({ ok: true }),
          repairHostHarness: async () => ({ ok: true }),
          runNativeDoctor: async () => ({ ok: true }),
          removeInstallAction: async () => ({ ok: true }),
          cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
          launchDesktopApp: () => ({ ok: true }),
          resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
        },
        core: {
          setNotice: () => {},
          copyTextToClipboard: () => {},
          persistConfig: () => ({ ok: true }),
          getActiveSelectionIdx: () => 0,
          render: () => {},
          refreshAll: async () => {},
          runInModal: async (_title, fn) => {
            await fn(() => {}, null);
          },
        },
        actions: {},
      });
      ctrl.openActionMenu();
      const act = st.actionMenu.actions.find((a) => a.label === 'Install standalone copy');
      act.run();
      await st.confirm.onConfirm();
      assert.ok(capturedOpts, 'installDiscoverHarness should be invoked');
      assert.equal(capturedOpts.target.defaultInstall.cmd, safeCargoPath);
      assert.ok(capturedOpts.opts?.env, 'must forward checkout-filtered env');
      assert.ok(capturedOpts.opts?.cwd, 'must forward non-checkout cwd');
      const passedPath = String(capturedOpts.opts.env.Path || capturedOpts.opts.env.PATH || '');
      assert.ok(!passedPath.toLowerCase().includes(repoBin.toLowerCase()), 'checkout bin must be stripped from forwarded PATH');
      assert.ok(!capturedOpts.opts.cwd.toLowerCase().startsWith(repoDir.toLowerCase()), 'forwarded cwd must be outside checkout');
    } finally {
      process.chdir(prevCwd);
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevWinPath === undefined) delete process.env.Path;
      else process.env.Path = prevWinPath;
    }

    // Fix 6: npm without NPM_CONFIG_PREFIX / npm_config_prefix is treated as uncertainDestination
    const npmUncertain = checkBundledPathPrecedence(
      '/home/dev/.opencode/bin',
      { cmd: 'npm', args: ['install', '-g', 'repomix'], label: 'npm install -g repomix' },
      {
        platform: 'linux',
        homeDir: '/home/dev',
        env: {},
        pathEnv: '/home/dev/.opencode/bin:/usr/local/bin',
        bundledByHarnessName: 'OpenCode',
      }
    );
    assert.equal(npmUncertain.bundledPrecedesStandalone, false);
    assert.equal(npmUncertain.uncertainDestination, true);
    assert.match(npmUncertain.note, /reorder PATH|full path/i);
  } finally {
    cleanupDir(root);
  }
});

test('#213 round-2 fixes 2, 3, 5 & 8: shared public launcher dir rejected for parent ownership, pip-installed uv without receipt withheld, matching-manager standalone copy suppressed, and confirm wraps to modal width', () => {
  // Fix 3: real filesystem scan with uv in ~/.local/bin WITHOUT uv-receipt.json -> updateAction === null
  const root = makeTempDir('hm-213-r2-uv-');
  try {
    const fakeHome = path.join(root, 'home');
    const localBin = path.join(fakeHome, '.local', 'bin');
    createFakeUvExecutable(localBin, 'uv 0.5.1');
    const scannedNoReceipt = scanInstalledUtilities({
      registry: {
        utilities: [{ id: 'util-uv', name: 'uv', checkCmd: 'uv' }],
      },
      pathEnv: localBin,
      homeDir: fakeHome,
      env: { HOME: fakeHome, USERPROFILE: fakeHome, LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local') },
      probeVersions: false,
      skipCacheWrite: true,
    });
    assert.equal(scannedNoReceipt[0].installed, true);
    assert.equal(scannedNoReceipt[0].updateAction, null, 'uv without uv-receipt.json must withhold uv self update');
    assert.ok(typeof scannedNoReceipt[0].updateWithheldReason === 'string' && scannedNoReceipt[0].updateWithheldReason.length > 0);
  } finally {
    cleanupDir(root);
  }

  // Fix 2: shared public launcher dir (/usr/local/bin) must NOT prove parent ownership when fd symlinks to ~/.pi/agent/bin and pi is npm
  const sharedDirState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [
      {
        id: 'pi',
        name: 'Pi Coding Agent',
        installed: true,
        source: 'binary on PATH',
        activePath: '/usr/local/bin/pi',
        activeDir: '/usr/local/bin',
        updateAction: { cmd: 'npm', args: ['install', '-g', '@earendil-works/pi-coding-agent@latest'], label: 'npm install -g @earendil-works/pi-coding-agent@latest' },
      },
    ],
    utilities: [
      {
        id: 'util-fd',
        name: 'fd',
        installed: true,
        inPath: true,
        source: 'bundled (Pi)',
        bundledByHarnessId: 'pi',
        bundledByHarnessName: 'Pi Coding Agent',
        activePath: '/usr/local/bin/fd',
        activeDir: '/usr/local/bin',
        install: { cmd: 'cargo', args: ['install', 'fd-find'], label: 'cargo install fd-find' },
        updateAction: null,
      },
    ],
  });
  const mkCtrl = (st) =>
    createActionMenuController({
      state: st,
      services: {
        loadConfig: () => st.config,
        openExternalTarget: () => {},
        updateHostHarness: async () => ({ ok: true }),
        installDiscoverHarness: async () => ({ ok: true }),
        updateWslHarness: async () => ({ ok: true }),
        repairHostHarness: async () => ({ ok: true }),
        runNativeDoctor: async () => ({ ok: true }),
        removeInstallAction: async () => ({ ok: true }),
        cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
        launchDesktopApp: () => ({ ok: true }),
        resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
      },
      core: {
        setNotice: () => {},
        copyTextToClipboard: () => {},
        persistConfig: () => ({ ok: true }),
        getActiveSelectionIdx: () => 0,
        render: () => {},
        refreshAll: async () => {},
        runInModal: async () => {},
      },
      actions: {},
    });

  mkCtrl(sharedDirState).openActionMenu();
  const sharedLabels = sharedDirState.actionMenu.actions.map((a) => a.label);
  assert.ok(
    !sharedLabels.some((l) => l.includes('parent harness')),
    `Shared public dir /usr/local/bin must NOT prove Pi ownership, got: ${JSON.stringify(sharedLabels)}`
  );

  // Fix 5: suppress "Install standalone copy" when item.source already matches standaloneInstall manager (e.g. cargo + cargo)
  const sameMgrState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [
      {
        id: 'util-rg',
        name: 'ripgrep',
        installed: true,
        inPath: true,
        source: 'cargo',
        activePath: '/home/dev/.cargo/bin/rg',
        activeDir: '/home/dev/.cargo/bin',
        install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
        updateAction: null,
      },
    ],
  });
  mkCtrl(sameMgrState).openActionMenu();
  const sameMgrLabels = sameMgrState.actionMenu.actions.map((a) => a.label);
  assert.ok(
    !sameMgrLabels.includes('Install standalone copy'),
    `Same-manager utility (cargo + cargo) must NOT offer Install standalone copy, got: ${JSON.stringify(sameMgrLabels)}`
  );

  // Fix 8: narrow terminal (60 cols) wraps confirm modal PATH note to fit buildConfirmModal(confirm, 60) with zero ellipsis truncation
  const origCols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  try {
    Object.defineProperty(process.stdout, 'columns', { value: 60, configurable: true });
    sharedDirState.confirm = null;
    mkCtrl(sharedDirState).openActionMenu();
    const standaloneAct = sharedDirState.actionMenu.actions.find((a) => a.label === 'Install standalone copy');
    standaloneAct.run();
    const modalLines = buildConfirmModal(sharedDirState.confirm, 60);
    const modalPlain = stripAnsi(modalLines.join('\n'));
    assert.ok(!modalPlain.includes('…'), `60-col confirm modal must not truncate wrapped note:\n${modalPlain}`);
  } finally {
    if (origCols) Object.defineProperty(process.stdout, 'columns', origCols);
    else delete process.stdout.columns;
  }
});

test('#1328 macOS, Linux and WSL still probe native wt in a directory named WindowsApps', { skip: IS_WIN }, (t) => {
  const homeDir = makeTempDir('hm-wt-native-');
  t.after(() => cleanupDir(homeDir));
  const dir = path.join(homeDir, 'Microsoft', 'WindowsApps');
  const native = createFakeExecutable(dir, 'wt', 'worktrunk 0.99.1');
  createFakeExecutable(dir, 'wt.exe', '0.85.1');
  const [row] = scanInstalledUtilities({
    homeDir, pathEnv: dir, env: {}, onlyIds: ['util-worktrunk'], useVersionCache: false,
    offline: false, configOffline: false, osPkgProbes: false,
  });
  assert.equal(row.activePath, native);
  assert.equal(row.version, '0.99.1');
});

test('#213 round-3 fix 1: resolveStandaloneInstallerCommand recognizes WindowsApps winget.exe App Execution Aliases on EACCES while preserving checkout exclusions', () => {
  const root = makeTempDir('hm-213-r3-winapps-');
  try {
    const repoDir = path.join(root, 'repo');
    const fakeHome = path.join(root, 'home');
    const winAppsDir = path.join(fakeHome, 'AppData', 'Local', 'Microsoft', 'WindowsApps');
    const otherDir = path.join(root, 'other-bin');
    const repoWinAppsDir = path.join(repoDir, 'Microsoft', 'WindowsApps');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(winAppsDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    fs.mkdirSync(repoWinAppsDir, { recursive: true });

    const aliasExe = path.join(winAppsDir, 'winget.exe');
    const otherExe = path.join(otherDir, 'winget.exe');
    const repoAliasExe = path.join(repoWinAppsDir, 'winget.exe');

    const makeEacces = (p) => {
      const err = new Error(`EACCES: permission denied, stat '${p}'`);
      /** @type {any} */ (err).code = 'EACCES';
      return err;
    };
    const makeEnoent = (p) => {
      const err = new Error(`ENOENT: no such file or directory, stat '${p}'`);
      /** @type {any} */ (err).code = 'ENOENT';
      return err;
    };

    const norm = (p) => path.resolve(p).toLowerCase();
    const aliasFs = {
      statSync(p) {
        const k = norm(p);
        if (k === norm(aliasExe) || k === norm(otherExe) || k === norm(repoAliasExe)) {
          throw makeEacces(p);
        }
        return fs.statSync(p);
      },
      lstatSync(p) {
        const k = norm(p);
        if (k === norm(aliasExe) || k === norm(repoAliasExe)) {
          return { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true, size: 0 };
        }
        if (k === norm(otherExe)) {
          return { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true, size: 0 };
        }
        throw makeEnoent(p);
      },
      existsSync: () => false,
    };

    // 1. Standard WindowsApps\winget.exe returning EACCES on statSync resolves cleanly
    const res = resolveStandaloneInstallerCommand('winget', {
      platform: 'win32',
      cwd: repoDir,
      homeDir: fakeHome,
      pathEnv: winAppsDir,
      fs: aliasFs,
    });
    assert.equal(res.ok, true, `Expected WindowsApps winget.exe alias to resolve, got: ${JSON.stringify(res)}`);
    assert.equal(res.path, aliasExe);

    // 2. Non-WindowsApps dir throwing EACCES MUST NOT be treated as an App Execution Alias
    const nonWinApps = resolveStandaloneInstallerCommand('winget', {
      platform: 'win32',
      cwd: repoDir,
      homeDir: path.join(root, 'empty-home'),
      localAppDataDir: path.join(root, 'empty-local'),
      pathEnv: otherDir,
      fs: aliasFs,
    });
    assert.equal(nonWinApps.ok, false, 'EACCES outside Microsoft\\WindowsApps must not resolve');

    // 3. Checkout-local Microsoft\WindowsApps\winget.exe MUST remain blocked
    const checkoutBlocked = resolveStandaloneInstallerCommand('winget', {
      platform: 'win32',
      cwd: repoDir,
      homeDir: path.join(root, 'empty-home'),
      localAppDataDir: path.join(root, 'empty-local'),
      pathEnv: repoWinAppsDir,
      fs: aliasFs,
    });
    assert.equal(checkoutBlocked.ok, false, 'Checkout-local WindowsApps alias must remain blocked');
    assert.equal(checkoutBlocked.blockedCheckout, true);
  } finally {
    cleanupDir(root);
  }
});

test('#213 round-3 fix 2: checkBundledPathPrecedence detects in-place overwrite and Action Menu labels it accurately', () => {
  const sameDir = checkBundledPathPrecedence(
    '/home/dev/.local/bin',
    { cmd: 'uv', args: ['tool', 'install', 'gitingest'], label: 'uv tool install gitingest' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: {},
      pathEnv: '/home/dev/.local/bin:/usr/bin',
    }
  );
  assert.equal(sameDir.overwritesActiveCopy, true);
  assert.equal(sameDir.bundledPrecedesStandalone, false);
  assert.equal(sameDir.standaloneDir, '/home/dev/.local/bin');
  assert.equal(
    sameDir.note,
    'Note: this installs into /home/dev/.local/bin, replacing your current copy in place.'
  );

  // Canonical symlink resolution: activeDir symlinked to standaloneDir also flags overwritesActiveCopy
  const canonSameDir = checkBundledPathPrecedence(
    '/home/dev/bin-link',
    { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
    {
      platform: 'linux',
      homeDir: '/home/dev',
      env: {},
      pathEnv: '/home/dev/bin-link:/home/dev/.cargo/bin',
      realpathSync: (p) => (p === '/home/dev/bin-link' ? '/home/dev/.cargo/bin' : p),
    }
  );
  assert.equal(canonSameDir.overwritesActiveCopy, true);
  assert.equal(canonSameDir.bundledPrecedesStandalone, false);
  assert.match(canonSameDir.note, /replacing your current copy in place/i);

  // Action Menu uses "Reinstall / replace existing copy" and in-place confirm wording
  const localBin = path.join(os.homedir(), '.local', 'bin');
  const overwriteState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [
      {
        id: 'util-gitingest',
        name: 'gitingest',
        installed: true,
        inPath: true,
        source: 'user-bin',
        activePath: path.join(localBin, IS_WIN ? 'gitingest.exe' : 'gitingest'),
        activeDir: localBin,
        install: { cmd: 'uv', args: ['tool', 'install', 'gitingest'], label: 'uv tool install gitingest' },
        updateAction: null,
      },
    ],
  });
  const ctrl = createActionMenuController({
    state: overwriteState,
    services: {
      loadConfig: () => overwriteState.config,
      openExternalTarget: () => {},
      updateHostHarness: async () => ({ ok: true }),
      installDiscoverHarness: async () => ({ ok: true }),
      updateWslHarness: async () => ({ ok: true }),
      repairHostHarness: async () => ({ ok: true }),
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
    },
    core: {
      setNotice: () => {},
      copyTextToClipboard: () => {},
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => 0,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async () => {},
    },
    actions: {},
  });
  ctrl.openActionMenu();
  const labels = overwriteState.actionMenu.actions.map((a) => a.label);
  assert.ok(
    labels.includes('Reinstall / replace existing copy'),
    `Expected in-place replace label, got: ${JSON.stringify(labels)}`
  );
  assert.ok(!labels.includes('Install standalone copy'));
  const replaceAct = overwriteState.actionMenu.actions.find((a) => a.label === 'Reinstall / replace existing copy');
  replaceAct.run();
  assert.ok(overwriteState.confirm);
  assert.match(overwriteState.confirm.title, /Reinstall \/ replace/i);
  assert.match(
    stripAnsi(overwriteState.confirm.lines.join(' ')).replace(/\s+/g, ' '),
    /replacing your current copy in place/i
  );
});

test('#213 round-3 fix 3: Action Menu substitutes verified parentHarness.activePath for off-PATH parent update and repair actions', async () => {
  const hermesDir = IS_WIN ? 'C:\\Users\\Dev\\AppData\\Local\\hermes\\bin' : '/home/dev/.hermes/bin';
  const hermesExe = path.join(hermesDir, IS_WIN ? 'hermes.exe' : 'hermes');
  const bundledUv = {
    id: 'util-uv',
    name: 'uv',
    installed: true,
    inPath: true,
    source: 'bundled (Hermes)',
    bundledByHarnessId: 'hermes',
    bundledByHarnessName: 'Hermes Agent',
    activePath: path.join(hermesDir, IS_WIN ? 'uv.exe' : 'uv'),
    activeDir: hermesDir,
    install: { cmd: 'cargo', args: ['install', 'uv'], label: 'cargo install uv' },
    updateAction: null,
  };

  // Off-PATH parent update action
  const capturedUpdates = [];
  const updateState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [
      {
        id: 'hermes',
        name: 'Hermes Agent',
        checkCmd: 'hermes',
        installed: true,
        inPath: false,
        activePath: hermesExe,
        activeDir: hermesDir,
        updateAction: { cmd: 'hermes', args: ['update'], label: 'hermes update' },
      },
    ],
    utilities: [bundledUv],
  });
  const makeCtrl = (st, hooks) =>
    createActionMenuController({
      state: st,
      services: {
        loadConfig: () => st.config,
        openExternalTarget: () => {},
        updateHostHarness: hooks.updateHostHarness || (async () => ({ ok: true })),
        installDiscoverHarness: async () => ({ ok: true }),
        updateWslHarness: async () => ({ ok: true }),
        repairHostHarness: hooks.repairHostHarness || (async () => ({ ok: true })),
        runNativeDoctor: async () => ({ ok: true }),
        removeInstallAction: async () => ({ ok: true }),
        cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
        launchDesktopApp: () => ({ ok: true }),
        resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
      },
      core: {
        setNotice: () => {},
        copyTextToClipboard: () => {},
        persistConfig: () => ({ ok: true }),
        getActiveSelectionIdx: () => 0,
        render: () => {},
        refreshAll: async () => {},
        runInModal: async (_title, fn) => {
          await fn(() => {}, null);
        },
      },
      actions: {},
    });

  makeCtrl(updateState, {
    updateHostHarness: async (h) => {
      capturedUpdates.push(h);
      return { ok: true };
    },
  }).openActionMenu();
  const updAct = updateState.actionMenu.actions.find((a) => a.label === 'Update parent harness (Hermes Agent)');
  assert.ok(updAct);
  await updAct.run();
  assert.equal(capturedUpdates.length, 1);
  assert.equal(capturedUpdates[0].updateAction.cmd, hermesExe);
  assert.equal(updateState.harnesses[0].updateAction.cmd, 'hermes', 'Must clone parentHarness without mutating state');

  const parent = updateState.harnesses[0];
  parent.updateAction = null;
  parent.defaultInstall = { cmd: 'npm', args: ['install', '-g', 'demo'] };
  const parentAction = () => {
    makeCtrl(updateState, {}).openActionMenu();
    return updateState.actionMenu.actions.find(a => a.label === 'Update parent harness (Hermes Agent)');
  };
  const pending = parentAction();
  assert.ok(pending);
  parent.defaultInstall = { cmd: 'npm', args: ['install', '-g', 'other'] };
  await pending.run();
  assert.match(updateState.statusMessage, /target changed/);
  parent.updateAction = { cmd: null, requiresRescan: true };
  assert.equal(parentAction(), undefined);

  // Off-PATH parent repair + doctor action
  const capturedRepairs = [];
  const repairState = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [
      {
        id: 'hermes',
        name: 'Hermes Agent',
        checkCmd: 'hermes',
        installed: true,
        inPath: false,
        health: 'needs-repair',
        activePath: hermesExe,
        activeDir: hermesDir,
        repairAction: { cmd: 'hermes', args: ['pm', 'repair'], label: 'hermes pm repair' },
        doctorAction: { cmd: 'hermes', args: ['doctor'], label: 'hermes doctor' },
      },
    ],
    utilities: [bundledUv],
  });
  makeCtrl(repairState, {
    repairHostHarness: async (h) => {
      capturedRepairs.push(h);
      return { ok: true };
    },
  }).openActionMenu();
  const repAct = repairState.actionMenu.actions.find((a) => a.label === 'Repair & verify parent harness (Hermes Agent)');
  assert.ok(repAct);
  await repAct.run();
  assert.equal(capturedRepairs.length, 1);
  assert.equal(capturedRepairs[0].repairAction.cmd, hermesExe);
  assert.equal(capturedRepairs[0].doctorAction.cmd, hermesExe);
});

test('#213 round-3 fixes 4, 5, 6, 7 & 8: redirected LOCALAPPDATA, fail-closed safe cwd, uv install_layout, brew prefix precedence, and package-specific withheld guidance', () => {
  // Fix 4: redirected LOCALAPPDATA preferred on Windows when neither localAppDataDir nor homeDir is explicitly provided
  const redirected = detectBundledUtilityHarness('D:\\RedirectedLocal\\hermes\\bin\\uv.exe', {
    platform: 'win32',
    env: { LOCALAPPDATA: 'D:\\RedirectedLocal' },
    realpathSync: (p) => p,
  });
  assert.ok(redirected, 'Should detect Hermes under redirected env.LOCALAPPDATA');
  assert.equal(redirected.harnessId, 'hermes');
  assert.equal(redirected.source, 'bundled (Hermes)');

  // When homeDir IS explicitly provided as a sandbox override without localAppDataDir, prefer synthesized homeDir/AppData/Local
  const sandboxedMiss = detectBundledUtilityHarness('D:\\RedirectedLocal\\hermes\\bin\\uv.exe', {
    platform: 'win32',
    homeDir: 'C:\\Sandbox\\Dev',
    env: { LOCALAPPDATA: 'D:\\RedirectedLocal' },
    realpathSync: (p) => p,
  });
  assert.equal(sandboxedMiss, null, 'Explicit homeDir sandbox should not inherit redirected LOCALAPPDATA');

  // Fix 5: resolveStandaloneInstallerCommand fails closed when BOTH homeDir and tmpDir are inside the checkout
  const root = makeTempDir('hm-213-r3-cwd-');
  try {
    const repoDir = path.join(root, 'repo');
    const insideHome = path.join(repoDir, 'home');
    const insideTmp = path.join(repoDir, 'tmp');
    const safeBin = path.join(root, 'safe-bin');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(insideHome, { recursive: true });
    fs.mkdirSync(insideTmp, { recursive: true });
    createFakeExecutable(safeBin, 'cargo', 'cargo 1.80.0');

    const failClosed = resolveStandaloneInstallerCommand('cargo', {
      cwd: repoDir,
      homeDir: insideHome,
      tmpDir: insideTmp,
      pathEnv: safeBin,
    });
    assert.equal(failClosed.ok, false);
    assert.equal(
      failClosed.error,
      'Refused to run installer: no safe working directory outside the current checkout.'
    );
  } finally {
    cleanupDir(root);
  }

  // Fix 6: uv-receipt.json install_layout ('flat' vs 'hierarchical'/omitted) and binaries array validation
  const uvSpec = { id: 'util-uv', name: 'uv', checkCmd: 'uv' };
  // flat rejects <prefix>/bin/uv
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv', 'uvx'], install_layout: 'flat', install_prefix: '/home/dev/.local' },
    }),
    null,
    'flat install_layout must NOT match <install_prefix>/bin/uv'
  );
  // hierarchical accepts <prefix>/bin/uv and rejects <prefix>/uv
  assert.deepEqual(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv'], install_layout: 'hierarchical', install_prefix: '/home/dev/.local' },
    }),
    { cmd: '/home/dev/.local/bin/uv', args: ['self', 'update'], label: 'uv self update' }
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv'], install_layout: 'hierarchical', install_prefix: '/home/dev/.local/bin' },
    }),
    null,
    'hierarchical install_layout must NOT match flat <install_prefix>/uv'
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv'], install_prefix: '/home/dev/.local/bin' },
    }),
    null,
    'omitted install_layout defaults to hierarchical and must NOT match flat <install_prefix>/uv'
  );
  // empty binaries array or binaries missing uv must fail closed
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: [], install_layout: 'flat', install_prefix: '/home/dev/.local/bin' },
    }),
    null,
    'empty binaries array must withhold uv self update'
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uvx'], install_layout: 'flat', install_prefix: '/home/dev/.local/bin' },
    }),
    null,
    'binaries array without uv must withhold uv self update'
  );
  assert.equal(
    buildUtilityUpdateAction(uvSpec, 'user-bin', {
      platform: 'linux',
      activePath: '/home/dev/.local/bin/uv',
      realpathSync: () => '/home/dev/.local/bin/uv',
      uvReceipt: { binaries: ['uv'], install_layout: 'unexpected', install_prefix: '/home/dev/.local/bin' },
    }),
    null,
    'unknown install_layout must withhold uv self update'
  );

  // Fix 7: Homebrew prefix derived from resolved brew path, or uncertain when unresolved (never blindly picking /usr/local/bin)
  const brewFromResolved = checkBundledPathPrecedence(
    '/Users/dev/.hermes/bin',
    { cmd: 'brew', args: ['install', 'ripgrep'], label: 'brew install ripgrep' },
    {
      platform: 'darwin',
      homeDir: '/Users/dev',
      env: {},
      pathEnv: '/usr/local/bin:/Users/dev/.hermes/bin:/opt/homebrew/bin',
      brewPath: '/opt/homebrew/bin/brew',
      bundledByHarnessName: 'Hermes Agent',
    }
  );
  assert.equal(brewFromResolved.uncertainDestination, false);
  assert.equal(brewFromResolved.standaloneDir, '/opt/homebrew/bin');
  assert.equal(brewFromResolved.bundledPrecedesStandalone, true);

  const enoentFs = {
    statSync() {
      const e = new Error('ENOENT');
      e.code = 'ENOENT';
      throw e;
    },
    lstatSync() {
      const e = new Error('ENOENT');
      e.code = 'ENOENT';
      throw e;
    },
    accessSync() {
      const e = new Error('ENOENT');
      e.code = 'ENOENT';
      throw e;
    },
  };
  const brewUnresolved = checkBundledPathPrecedence(
    '/Users/dev/.hermes/bin',
    { cmd: 'brew', args: ['install', 'ripgrep'], label: 'brew install ripgrep' },
    {
      platform: 'darwin',
      homeDir: '/Users/dev',
      env: {},
      pathEnv: '/usr/local/bin:/Users/dev/.hermes/bin:/opt/homebrew/bin',
      fs: enoentFs,
      bundledByHarnessName: 'Hermes Agent',
    }
  );
  assert.equal(brewUnresolved.uncertainDestination, true);
  assert.equal(brewUnresolved.standaloneDir, null);

  // Fix 8: package-specific guidance (never bare `brew upgrade`, `scoop update`, or `winget upgrade`)
  const brewReason = buildUtilityUpdateWithheldReason({ source: 'brew' });
  const scoopReason = buildUtilityUpdateWithheldReason({ source: 'scoop' });
  const wingetReason = buildUtilityUpdateWithheldReason({ source: 'winget' });
  assert.ok(brewReason.includes('`brew upgrade <formula>`'), brewReason);
  assert.ok(!brewReason.includes('`brew upgrade`'), brewReason);
  assert.ok(scoopReason.includes('`scoop update <app>`'), scoopReason);
  assert.ok(!scoopReason.includes('`scoop update`'), scoopReason);
  assert.ok(wingetReason.includes('`winget upgrade <id>`'), wingetReason);
  assert.ok(!wingetReason.includes('`winget upgrade`'), wingetReason);

  // External-managed path variants also use package-specific guidance
  const extBrewReason = buildUtilityUpdateWithheldReason({
    source: 'PATH',
    activePath: '/opt/homebrew/bin/rg',
    platform: 'darwin',
  });
  const extScoopReason = buildUtilityUpdateWithheldReason({
    source: 'PATH',
    activePath: 'C:\\Users\\Dev\\scoop\\shims\\rg.exe',
    platform: 'win32',
  });
  const extWingetReason = buildUtilityUpdateWithheldReason({
    source: 'PATH',
    activePath: 'C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\rg.exe',
    platform: 'win32',
  });
  assert.ok(extBrewReason.includes('`brew upgrade <formula>`'), extBrewReason);
  assert.ok(extScoopReason.includes('`scoop update <app>`'), extScoopReason);
  assert.ok(extWingetReason.includes('`winget upgrade <id>`'), extWingetReason);
});
});

describe('utility-non-actionable-outdated-932', () => {
function makeTempDir(prefix = 'hm-932-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('#932 isNonActionableUtility distinguishes OS-system & harness-bundled from standalone utilities', () => {
  // Non-actionable: OS-immutable `system` and harness-private `bundled (...)`
  assert.equal(isNonActionableUtility({ source: 'system', activePath: '/usr/bin/jq', version: '1.7.1-apple' }), true);
  assert.equal(isNonActionableUtility({ source: 'SYSTEM' }), true);
  assert.equal(isNonActionableUtility({ source: 'bundled (Pi)', activePath: 'C:\\Users\\dev\\.pi\\agent\\bin\\fd.exe' }), true);
  assert.equal(isNonActionableUtility({ source: 'bundled (Hermes)', activePath: 'C:\\Users\\dev\\AppData\\Local\\hermes\\bin\\uv.exe' }), true);
  assert.equal(isNonActionableUtility({ source: 'bundled (OpenCode)' }), true);
  assert.equal(isNonActionableUtility({ source: null, bundledByHarnessId: 'pi' }), true);
  assert.equal(isNonActionableUtility({ source: null, bundledByHarnessName: 'Hermes Agent' }), true);

  // Actionable standalone & OS-package-manager utilities remain false
  for (const source of [
    'brew',
    'winget',
    'npm',
    'cargo',
    'uv',
    'go',
    'bun',
    'scoop',
    'choco',
    'user-bin',
    'PATH',
    'apt',
    'dnf',
    'pacman',
    'snap',
    'nix',
    'port',
    null,
    undefined,
  ]) {
    assert.equal(isNonActionableUtility({ source }), false, `source=${String(source)} must remain actionable`);
  }
  assert.equal(isNonActionableUtility(null), false);
});

test('#932 classifyUtilitySource maps macOS /usr/bin/jq, Windows System32, and Windows Pi/Hermes bundled helpers', () => {
  const macResolver = createOsPackageOwnerResolver({ platform: 'darwin', probes: false });
  assert.equal(
    classifyUtilitySource('/usr/bin/jq', '/usr/bin', true, null, {
      platform: 'darwin',
      realpathSync: (p) => p,
      readlinkSync: () => {
        throw new Error('EINVAL');
      },
      osPkgResolver: macResolver,
    }),
    'system'
  );

  assert.equal(
    classifyUtilitySource('C:\\Windows\\System32\\curl.exe', 'C:\\Windows\\System32', true, null, {
      platform: 'win32',
    }),
    'system'
  );

  assert.equal(
    classifyUtilitySource('C:\\Users\\dev\\.pi\\agent\\bin\\fd.exe', 'C:\\Users\\dev\\.pi\\agent\\bin', true, null, {
      platform: 'win32',
      homeDir: 'C:\\Users\\dev',
      localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
    }),
    'bundled (Pi)'
  );

  assert.equal(
    classifyUtilitySource(
      'C:\\Users\\dev\\AppData\\Local\\hermes\\bin\\uv.exe',
      'C:\\Users\\dev\\AppData\\Local\\hermes\\bin',
      true,
      null,
      {
        platform: 'win32',
        homeDir: 'C:\\Users\\dev',
        localAppDataDir: 'C:\\Users\\dev\\AppData\\Local',
      }
    ),
    'bundled (Hermes)'
  );
});

test('#932 checkUtilityLatestVersions keeps macOS /usr/bin/jq and Windows bundled (Pi)/(Hermes) non-outdated while flagging standalone utilities', async () => {
  const cacheDir = makeTempDir('hm-932-live-');
  try {
    const utilities = [
      // macOS Apple SIP /usr/bin/jq
      {
        id: 'util-jq',
        name: 'jq',
        installed: true,
        inPath: true,
        version: '1.7.1-apple',
        latestVersion: null,
        outdated: false,
        source: 'system',
        activePath: '/usr/bin/jq',
        npmPkg: null,
        githubRepo: 'jqlang/jq',
        updateAction: null,
      },
      // Windows Pi bundled fd
      {
        id: 'util-fd',
        name: 'fd',
        installed: true,
        inPath: true,
        version: '10.5.0',
        latestVersion: null,
        outdated: false,
        source: 'bundled (Pi)',
        bundledByHarnessId: 'pi',
        bundledByHarnessName: 'Pi Coding Agent',
        activePath: 'C:\\Users\\dev\\.pi\\agent\\bin\\fd.exe',
        npmPkg: null,
        githubRepo: 'sharkdp/fd',
        updateAction: null,
      },
      // Windows Hermes bundled uv
      {
        id: 'util-uv',
        name: 'uv',
        installed: true,
        inPath: true,
        version: '0.12.10',
        latestVersion: null,
        outdated: false,
        source: 'bundled (Hermes)',
        bundledByHarnessId: 'hermes',
        bundledByHarnessName: 'Hermes Agent',
        activePath: 'C:\\Users\\dev\\AppData\\Local\\hermes\\bin\\uv.exe',
        npmPkg: null,
        githubRepo: 'astral-sh/uv',
        updateAction: null,
      },
      // Off-PATH bundled helper keeps not-in-path and stays non-outdated
      {
        id: 'util-rg-bundled-offpath',
        name: 'ripgrep',
        installed: true,
        inPath: false,
        version: '14.0.0',
        latestVersion: null,
        outdated: false,
        source: 'bundled (Hermes)',
        bundledByHarnessId: 'hermes',
        bundledByHarnessName: 'Hermes Agent',
        activePath: '/home/dev/.hermes/bin/rg',
        npmPkg: null,
        githubRepo: 'BurntSushi/ripgrep',
        updateAction: null,
      },
      // Real standalone user-installed utilities: brew, winget, npm, user-bin
      {
        id: 'util-jq-brew',
        name: 'jq (brew)',
        installed: true,
        inPath: true,
        version: '1.7.1',
        latestVersion: null,
        outdated: false,
        source: 'brew',
        activePath: '/opt/homebrew/bin/jq',
        npmPkg: null,
        githubRepo: 'jqlang/jq',
        updateAction: { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'jq'], label: 'brew upgrade jq' },
      },
      {
        id: 'util-fd-winget',
        name: 'fd (winget)',
        installed: true,
        inPath: true,
        version: '10.5.0',
        latestVersion: null,
        outdated: false,
        source: 'winget',
        activePath: 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\fd.exe',
        npmPkg: null,
        githubRepo: 'sharkdp/fd',
        updateAction: { cmd: 'winget', args: ['upgrade', '--id', 'sharkdp.fd', '-e'], label: 'winget upgrade --id sharkdp.fd -e' },
      },
      {
        id: 'util-tokenade-npm',
        name: 'Tokenade',
        installed: true,
        inPath: true,
        version: '1.0.0',
        latestVersion: null,
        outdated: false,
        source: 'npm',
        activePath: '/Users/dev/.npm-global/bin/tokenade',
        npmPkg: '@tokenade/cli',
        githubRepo: null,
        updateAction: { cmd: 'npm', args: ['install', '-g', '@tokenade/cli@latest'], label: 'npm install -g @tokenade/cli@latest' },
      },
      {
        id: 'util-uv-userbin',
        name: 'uv (user-bin)',
        installed: true,
        inPath: true,
        version: '0.12.10',
        latestVersion: null,
        outdated: false,
        source: 'user-bin',
        activePath: '/home/dev/.local/bin/uv',
        npmPkg: null,
        githubRepo: 'astral-sh/uv',
        updateAction: { cmd: '/home/dev/.local/bin/uv', args: ['self', 'update'], label: 'uv self update' },
      },
      // Standalone utility already up to date
      {
        id: 'util-bat-current',
        name: 'bat',
        installed: true,
        inPath: true,
        version: '0.25.0',
        latestVersion: null,
        outdated: false,
        source: 'brew',
        activePath: '/opt/homebrew/bin/bat',
        npmPkg: null,
        githubRepo: 'sharkdp/bat',
        updateAction: { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'bat'], label: 'brew upgrade bat' },
      },
    ];

    const releases = {
      '/repos/jqlang/jq/releases/latest': { tag_name: 'jq-1.8.2' },
      '/repos/sharkdp/fd/releases/latest': { tag_name: 'v10.5.2' },
      '/repos/astral-sh/uv/releases/latest': { tag_name: '0.13.15' },
      '/repos/BurntSushi/ripgrep/releases/latest': { tag_name: '14.1.1' },
      '/repos/sharkdp/bat/releases/latest': { tag_name: 'v0.25.0' },
    };

    await checkUtilityLatestVersions(utilities, {
      cacheDir,
      force: true,
      fetchJson: async (url) => {
        const parsed = new URL(url);
        if (parsed.hostname === 'registry.npmjs.org') return { version: '1.5.0' };
        return releases[parsed.pathname] || null;
      },
    });

    const byId = Object.fromEntries(utilities.map((u) => [u.id, u]));

    // Non-actionable: retain informational latestVersion, never flagged outdated
    assert.equal(byId['util-jq'].latestVersion, '1.8.2');
    assert.equal(byId['util-jq'].outdated, false);
    assert.equal(byId['util-jq'].updateStatus, 'managed');
    assert.equal(byId['util-jq'].updateAction, null);

    assert.equal(byId['util-fd'].latestVersion, '10.5.2');
    assert.equal(byId['util-fd'].outdated, false);
    assert.equal(byId['util-fd'].updateStatus, 'managed');
    assert.equal(byId['util-fd'].updateAction, null);

    assert.equal(byId['util-uv'].latestVersion, '0.13.15');
    assert.equal(byId['util-uv'].outdated, false);
    assert.equal(byId['util-uv'].updateStatus, 'managed');
    assert.equal(byId['util-uv'].updateAction, null);

    assert.equal(byId['util-rg-bundled-offpath'].latestVersion, '14.1.1');
    assert.equal(byId['util-rg-bundled-offpath'].outdated, false);
    assert.equal(byId['util-rg-bundled-offpath'].updateStatus, 'not-in-path');

    // Actionable standalone user-installed utilities remain outdated: true
    for (const id of ['util-jq-brew', 'util-fd-winget', 'util-tokenade-npm', 'util-uv-userbin']) {
      assert.equal(byId[id].outdated, true, `${id} must be outdated: true`);
      assert.equal(byId[id].updateStatus, 'outdated', `${id} must have updateStatus: outdated`);
    }
    assert.equal(byId['util-bat-current'].outdated, false);
    assert.equal(byId['util-bat-current'].updateStatus, 'up-to-date');

    // hm update --all target filters exclude system and bundled utilities
    assert.equal(isAutoUpdatable(byId['util-jq']), false);
    assert.equal(isManualUpdate(byId['util-jq']), false);
    assert.equal(isAutoUpdatable(byId['util-fd']), false);
    assert.equal(isManualUpdate(byId['util-fd']), false);
    assert.equal(isAutoUpdatable(byId['util-uv']), false);
    assert.equal(isManualUpdate(byId['util-uv']), false);
    assert.equal(isAutoUpdatable(byId['util-jq-brew']), true);
    assert.equal(isAutoUpdatable(byId['util-fd-winget']), true);
  } finally {
    rmTemp(cacheDir);
  }
});

test('#932 checkUtilityLatestVersions cacheOnly mode and latestSource=none preserve non-actionable status', async () => {
  const cacheDir = makeTempDir('hm-932-cache-');
  try {
    writeVersionCache(
      {
        schemaVersion: 2,
        installedById: {},
        'github:jqlang/jq': { version: '1.8.2', ts: Date.now() },
        'github:sharkdp/fd': { version: '10.5.2', ts: Date.now() },
        'github:astral-sh/uv': { version: '0.13.15', ts: Date.now() },
      },
      { cacheDir }
    );

    const items = [
      { id: 'util-jq', installed: true, inPath: true, version: '1.7.1-apple', latestVersion: null, outdated: true, source: 'system', githubRepo: 'jqlang/jq' },
      { id: 'util-fd', installed: true, inPath: true, version: '10.5.0', latestVersion: null, outdated: true, source: 'bundled (Pi)', githubRepo: 'sharkdp/fd' },
      { id: 'util-uv', installed: true, inPath: true, version: '0.12.10', latestVersion: null, outdated: true, source: 'bundled (Hermes)', githubRepo: 'astral-sh/uv' },
      { id: 'util-jq-brew', installed: true, inPath: true, version: '1.7.1', latestVersion: null, outdated: false, source: 'brew', githubRepo: 'jqlang/jq' },
      { id: 'util-sys-none', installed: true, inPath: true, version: '1.0.0', latestVersion: '2.0.0', outdated: true, source: 'system', npmPkg: null, githubRepo: null },
    ];

    await checkUtilityLatestVersions(items, { cacheDir, cacheOnly: true });

    assert.equal(items[0].latestVersion, '1.8.2');
    assert.equal(items[0].outdated, false);
    assert.equal(items[0].updateStatus, 'managed');

    assert.equal(items[1].latestVersion, '10.5.2');
    assert.equal(items[1].outdated, false);
    assert.equal(items[1].updateStatus, 'managed');

    assert.equal(items[2].latestVersion, '0.13.15');
    assert.equal(items[2].outdated, false);
    assert.equal(items[2].updateStatus, 'managed');

    assert.equal(items[3].latestVersion, '1.8.2');
    assert.equal(items[3].outdated, true);
    assert.equal(items[3].updateStatus, 'outdated');

    assert.equal(items[4].outdated, false);
    assert.equal(items[4].updateStatus, 'managed');
  } finally {
    rmTemp(cacheDir);
  }
});

test('#932 TUI update badges, filters, title, footer, and unified rows ignore system/bundled lag even from stale cache', () => {
  // Simulate stale cached utility rows (outdated: true, no updateStatus) for macOS /usr/bin/jq and Windows bundled Pi/Hermes
  const sysJq = {
    id: 'util-jq',
    name: 'jq',
    vendor: 'jqlang',
    category: 'JSON',
    installed: true,
    inPath: true,
    version: '1.7.1-apple',
    latestVersion: '1.8.2',
    outdated: true,
    source: 'system',
    activePath: '/usr/bin/jq',
    updateAction: null,
  };
  const piFd = {
    id: 'util-fd',
    name: 'fd',
    vendor: 'sharkdp',
    category: 'Search',
    installed: true,
    inPath: true,
    version: '10.5.0',
    latestVersion: '10.5.2',
    outdated: true,
    source: 'bundled (Pi)',
    bundledByHarnessId: 'pi',
    bundledByHarnessName: 'Pi Coding Agent',
    activePath: 'C:\\Users\\dev\\.pi\\agent\\bin\\fd.exe',
    updateAction: null,
  };
  const hermesUv = {
    id: 'util-uv',
    name: 'uv',
    vendor: 'Astral',
    category: 'Python',
    installed: true,
    inPath: true,
    version: '0.12.10',
    latestVersion: '0.13.15',
    outdated: true,
    source: 'bundled (Hermes)',
    bundledByHarnessId: 'hermes',
    bundledByHarnessName: 'Hermes Agent',
    activePath: 'C:\\Users\\dev\\AppData\\Local\\hermes\\bin\\uv.exe',
    updateAction: null,
  };
  const brewRg = {
    id: 'util-ripgrep',
    name: 'ripgrep',
    vendor: 'BurntSushi',
    category: 'Search',
    installed: true,
    inPath: true,
    version: '14.0.0',
    latestVersion: '14.1.1',
    outdated: true,
    updateStatus: 'outdated',
    source: 'brew',
    activePath: '/opt/homebrew/bin/rg',
    updateAction: { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'ripgrep'], label: 'brew upgrade ripgrep' },
  };
  const currentHarness = {
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    category: 'CLI Agent',
    installed: true,
    inPath: true,
    installedVersion: '2.1.0',
    latestVersion: '2.1.0',
    updateStatus: 'up-to-date',
    source: 'native',
  };

  assert.equal(resolveUtilityUpdateStatus(sysJq), 'managed');
  assert.equal(resolveUtilityUpdateStatus(piFd), 'managed');
  assert.equal(resolveUtilityUpdateStatus(hermesUv), 'managed');
  assert.equal(resolveUtilityUpdateStatus(brewRg), 'outdated');
  assert.equal(resolveStatusBadgeKey({ ...sysJq, itemKind: 'utility', updateStatus: 'managed' }), 'installed');
  assert.equal(resolveStatusBadgeKey({ ...piFd, itemKind: 'utility', updateStatus: 'managed' }), 'installed');
  assert.equal(buildUtilityUpdateAction({ id: 'util-jq', checkCmd: 'jq' }, 'system', { platform: 'darwin', activePath: '/usr/bin/jq' }), null);

  // State with ONLY non-actionable utilities lagging -> 0 updates everywhere
  const onlyNonActionableState = createInitialTuiState({
    tab: 0,
    harnesses: [currentHarness],
    utilities: [sysJq, piFd, hermesUv],
  });
  const onlyNonActionableUnified = getInstalledUnifiedList(onlyNonActionableState);
  assert.deepEqual(applyTabCategoryFilter('installed', onlyNonActionableUnified, 'updates'), []);
  assert.equal(buildTerminalTabTitle(onlyNonActionableState), 'hm · up to date');

  setColorEnabled(false);
  try {
    const cleanFrame = stripAnsi(renderFrame(onlyNonActionableState, 120, 28, {}));
    assert.doesNotMatch(cleanFrame, /\b[1-9]\d*\s+updates?\b/i, `Header must not show stale update count:\n${cleanFrame}`);
  } finally {
    setColorEnabled(true);
  }

  // State with 1 real standalone brew update + 3 non-actionable items -> exactly 1 update
  const mixedState = createInitialTuiState({
    tab: 0,
    harnesses: [currentHarness],
    utilities: [sysJq, piFd, hermesUv, brewRg],
  });
  const mixedUnified = getInstalledUnifiedList(mixedState);
  const updatesOnly = applyTabCategoryFilter('installed', mixedUnified, 'updates');
  assert.deepEqual(
    updatesOnly.map((it) => it.id),
    ['util-ripgrep']
  );
  assert.equal(buildTerminalTabTitle(mixedState), 'hm · 1 update');
  assert.deepEqual(getFooterPrimaryVerb(mixedState, 'installed', 0), ['U', 'update all (1)']);

  const batchRes = toggleBatchSelectVisibleOutdated(mixedState);
  assert.deepEqual(
    batchRes.candidates.map((it) => it.id),
    ['util-ripgrep']
  );

  // buildUnifiedInstalledRows + filterUnifiedInstalledRows('updates')
  const unifiedRows = buildUnifiedInstalledRows({
    harnesses: [currentHarness],
    utilities: [sysJq, piFd, hermesUv, brewRg],
  });
  assert.deepEqual(
    filterUnifiedInstalledRows(unifiedRows, 'updates').map((r) => r.id),
    ['util-ripgrep']
  );
  for (const id of ['util-jq', 'util-fd', 'util-uv']) {
    assert.equal(unifiedRows.find((r) => r.id === id)?.outdated, false, `${id} unified row must have outdated: false`);
  }
});
});

describe('utility-pkg-managers-422', () => {
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENOENT = { error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) };
const identity = (p) => p;

/**
 * Fake distro: `tools` maps an absolute query-tool path to `(args) => spawnSync-shaped result`;
 * any other tool path is ENOENT. `present` lists frontend binaries that "exist".
 */
function makeDistro({ tools = {}, present = [], links = {}, platform = 'linux', realpathSync = identity, ...rest } = {}) {
  const calls = [];
  const resolver = createOsPackageOwnerResolver({
    ...rest,
    platform,
    realpathSync,
    existsSync: (p) => present.includes(p),
    readlinkSync: (p) => {
      if (Object.hasOwn(links, p)) return links[p];
      throw new Error('EINVAL');
    },
    runner: (cmd, args) => {
      calls.push({ cmd, args });
      return Object.hasOwn(tools, cmd) ? tools[cmd](args) : ENOENT;
    },
  });
  return { resolver, calls };
}

const ok = (stdout) => ({ status: 0, stdout });
const fail = () => ({ status: 1, stdout: '' });
const classify = (p, resolver, platform = 'linux') =>
  classifyUtilitySource(p, path.posix.dirname(p), true, null, { platform, realpathSync: identity, osPkgResolver: resolver });

test('#422 dpkg -S: /usr/bin/rg is owned by apt package ripgrep, never generic PATH', () => {
  const { resolver, calls } = makeDistro({
    tools: { '/usr/bin/dpkg': (args) => (args[1] === '/usr/bin/rg' ? ok('ripgrep: /usr/bin/rg\n') : fail()) },
  });
  assert.deepEqual(resolver.resolve('/usr/bin/rg'), { manager: 'apt', packageName: 'ripgrep' });
  assert.equal(classify('/usr/bin/rg', resolver), 'apt');
  // Probe is an absolute tool path plus an argv array (shell: false shape): the path is one argument.
  assert.deepEqual(calls[0], { cmd: '/usr/bin/dpkg', args: ['-S', '/usr/bin/rg'] });
  assert.equal(
    buildUtilityUpdateGuidance('apt', 'ripgrep'),
    'sudo apt update && sudo apt install --only-upgrade ripgrep'
  );
});

test('#422 dpkg -S: arch-qualified, multi-owner, and diversion output parse to the package name', () => {
  const outputs = {
    '/usr/bin/jq': 'jq:amd64: /usr/bin/jq\n',
    '/usr/bin/fzf': 'fzf, fzf-extras: /usr/bin/fzf\n',
    '/usr/bin/yq': 'diversion by other-pkg from: /usr/bin/yq\ndiversion by other-pkg to: /usr/bin/yq.real\nyq: /usr/bin/yq\n',
  };
  const { resolver } = makeDistro({
    tools: { '/usr/bin/dpkg': (args) => (outputs[args[1]] ? ok(outputs[args[1]]) : fail()) },
  });
  assert.equal(resolver.resolve('/usr/bin/jq').packageName, 'jq');
  assert.equal(resolver.resolve('/usr/bin/fzf').packageName, 'fzf');
  assert.equal(resolver.resolve('/usr/bin/yq').packageName, 'yq');
});

test('#422 merged-/usr: /bin/rg falls back to the /usr/bin/rg record', () => {
  const { resolver } = makeDistro({
    tools: { '/usr/bin/dpkg': (args) => (args[1] === '/usr/bin/rg' ? ok('ripgrep: /usr/bin/rg\n') : fail()) },
  });
  assert.deepEqual(resolver.resolve('/bin/rg'), { manager: 'apt', packageName: 'ripgrep' });
});

test('#422 probes are cached per path and a missing query tool is spawned only once', () => {
  const { resolver, calls } = makeDistro({
    tools: { '/usr/bin/pacman': (args) => ok(`${path.posix.basename(args[1])}\n`) },
  });
  resolver.resolve('/usr/bin/jq');
  resolver.resolve('/usr/bin/jq');
  resolver.resolve('/usr/bin/fzf');
  const count = (cmd) => calls.filter((c) => c.cmd === cmd).length;
  assert.equal(count('/usr/bin/dpkg'), 1, 'absent dpkg is tried once, then remembered as missing');
  assert.equal(count('/usr/bin/rpm'), 1);
  assert.equal(count('/usr/bin/pacman'), 2, 'one query per distinct path');
});

for (const { name, present, manager, command } of [
  { name: 'dnf', present: ['/usr/bin/dnf', '/usr/bin/yum'], manager: 'dnf', command: 'sudo dnf upgrade ripgrep' },
  { name: 'dnf5', present: ['/usr/bin/dnf5'], manager: 'dnf', command: 'sudo dnf upgrade ripgrep' },
  { name: 'yum', present: ['/usr/bin/yum'], manager: 'yum', command: 'sudo yum update ripgrep' },
  { name: 'zypper', present: ['/usr/bin/zypper'], manager: 'zypper', command: 'sudo zypper update ripgrep' },
  { name: 'bare rpm', present: [], manager: 'rpm', command: null },
]) {
  test(`#422 rpm -qf: frontend ${name} -> source ${manager}`, () => {
    const { resolver, calls } = makeDistro({
      present,
      tools: { '/usr/bin/rpm': () => ok('ripgrep\n') },
    });
    assert.deepEqual(resolver.resolve('/usr/bin/rg'), { manager, packageName: 'ripgrep' });
    assert.equal(classify('/usr/bin/rg', resolver), manager);
    const rpmCall = calls.find((c) => c.cmd === '/usr/bin/rpm');
    assert.deepEqual(rpmCall.args, ['-qf', '--qf', '%{NAME}\n', '/usr/bin/rg']);
    assert.equal(buildUtilityUpdateGuidance(manager, 'ripgrep'), command);
  });
}

test('#422 pacman -Qoq -> pacman', () => {
  const { resolver, calls } = makeDistro({ tools: { '/usr/bin/pacman': () => ok('ripgrep\n') } });
  assert.deepEqual(resolver.resolve('/usr/bin/rg'), { manager: 'pacman', packageName: 'ripgrep' });
  assert.deepEqual(calls.find((c) => c.cmd === '/usr/bin/pacman').args, ['-Qoq', '/usr/bin/rg']);
  assert.equal(buildUtilityUpdateGuidance('pacman', 'ripgrep'), 'sudo pacman -Syu ripgrep');
});

test('#422 apk info --who-owns -> apk (version and release stripped)', () => {
  const { resolver, calls } = makeDistro({
    tools: { '/sbin/apk': () => ok('/usr/bin/rg is owned by ripgrep-14.1.1-r0\n') },
  });
  assert.deepEqual(resolver.resolve('/usr/bin/rg'), { manager: 'apk', packageName: 'ripgrep' });
  assert.deepEqual(calls.find((c) => c.cmd === '/sbin/apk').args, ['info', '--who-owns', '/usr/bin/rg']);
  assert.equal(buildUtilityUpdateGuidance('apk', 'ripgrep'), 'sudo apk upgrade ripgrep');
});

test('#422 unowned /usr/bin binary and probe-less scans fall back to system, not PATH', () => {
  const unowned = makeDistro({ tools: { '/usr/bin/dpkg': fail } });
  assert.deepEqual(unowned.resolver.resolve('/usr/bin/rg'), { manager: 'system', packageName: null });
  assert.equal(classify('/usr/bin/rg', unowned.resolver), 'system');
  for (const p of ['/usr/bin/rg', '/bin/rg', '/usr/sbin/rg', '/sbin/rg']) {
    assert.equal(classifyUtilitySource(p, path.posix.dirname(p), true, null, { platform: 'linux', realpathSync: identity }), 'system');
  }
  // macOS /usr/bin belongs to the OS: no Linux query tool is spawned there.
  const mac = makeDistro({ platform: 'darwin', tools: { '/usr/bin/dpkg': () => ok('ripgrep: /usr/bin/rg\n') } });
  assert.equal(mac.resolver.resolve('/usr/bin/rg').manager, 'system');
  assert.equal(mac.calls.length, 0);
  // Manual installs stay generic.
  assert.equal(classify('/usr/local/bin/rg', unowned.resolver), 'PATH');
  assert.equal(buildUtilityUpdateGuidance('system', null), null);
});

test('#422 a package name that is not a safe token never reaches a copyable command', () => {
  const { resolver } = makeDistro({ tools: { '/usr/bin/pacman': () => ok('rg; rm -rf ~\n') } });
  assert.deepEqual(resolver.resolve('/usr/bin/rg'), { manager: 'system', packageName: null });
  assert.equal(buildUtilityUpdateGuidance('apt', 'rg; rm -rf ~'), null);
  assert.equal(buildUtilityUpdateGuidance('apt', '-o=Dpkg::x'), null);
  assert.equal(buildUtilityUpdateGuidance('apt', '$(id)'), null);
});

test('#422 snap, nix, and MacPorts are classified by prefix', () => {
  const { resolver, calls } = makeDistro({
    platform: 'darwin',
    tools: { '/opt/local/bin/port': () => ok('/opt/local/bin/rg is provided by: ripgrep\n') },
    links: { '/snap/bin/yq': '/usr/bin/snap', '/snap/bin/lxd.lxc': '/usr/bin/snap', '/snap/bin/rg': 'ripgrep.rg' },
  });
  assert.equal(classify('/snap/bin/yq', resolver), 'snap');
  assert.deepEqual(resolver.resolve('/snap/bin/yq'), { manager: 'snap', packageName: 'yq' });
  assert.deepEqual(resolver.resolve('/snap/bin/lxd.lxc'), { manager: 'snap', packageName: 'lxd' });
  // A snap alias names the app, not the snap: the link target carries the snap name.
  assert.deepEqual(resolver.resolve('/snap/bin/rg'), { manager: 'snap', packageName: 'ripgrep' });
  // Not a readable link: no guessed package, so no command.
  assert.deepEqual(resolver.resolve('/snap/bin/fzf'), { manager: 'snap', packageName: null });
  assert.equal(buildUtilityUpdateGuidance('snap', 'yq'), 'sudo snap refresh yq');

  const nixPath = '/nix/store/0123456789abcdfghijklmnpqrsvwxyz-ripgrep-14.1.1/bin/rg';
  assert.equal(classify(nixPath, resolver), 'nix');
  assert.deepEqual(resolver.resolve(nixPath), { manager: 'nix', packageName: 'ripgrep' });
  // A user profile may be nix-env, `nix profile`, or home-manager: no single command is correct.
  assert.equal(buildUtilityUpdateGuidance('nix', 'ripgrep'), null);
  assert.equal(
    describeUtilityPackageOwner({}, 'nix', '/run/current-system/sw/bin/rg', { osPkgResolver: resolver, platform: 'linux' }).updateGuidance,
    'sudo nixos-rebuild switch --upgrade'
  );
  // nix-darwin also has /run/current-system, and nixos-rebuild is wrong there.
  assert.equal(
    describeUtilityPackageOwner({}, 'nix', '/run/current-system/sw/bin/rg', { osPkgResolver: resolver, platform: 'darwin' }).updateGuidance,
    null
  );
  // ~/.nix-profile/bin/rg resolves into the store.
  assert.equal(
    classifyUtilitySource('/home/dev/.nix-profile/bin/rg', '/home/dev/.nix-profile/bin', true, null, {
      platform: 'linux',
      realpathSync: () => nixPath,
    }),
    'nix'
  );

  assert.equal(classify('/opt/local/bin/rg', resolver, 'darwin'), 'port');
  assert.deepEqual(resolver.resolve('/opt/local/bin/rg'), { manager: 'port', packageName: 'ripgrep' });
  assert.deepEqual(calls.at(-1), { cmd: '/opt/local/bin/port', args: ['provides', '/opt/local/bin/rg'] });
  assert.equal(buildUtilityUpdateGuidance('port', 'ripgrep'), 'sudo port selfupdate && sudo port upgrade ripgrep');
});

test('#422 OS-managed sources never get an automatic updateAction; guidance carries the command', () => {
  const rg = { id: 'util-ripgrep', checkCmd: 'rg', install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' } };
  for (const source of OS_MANAGED_UTILITY_SOURCES) {
    assert.equal(isOsManagedUtilitySource(source), true);
    assert.equal(buildUtilityUpdateAction(rg, source, { platform: 'linux', activePath: '/usr/bin/rg' }), null, source);
  }
  for (const source of ['PATH', 'brew', 'npm', 'cargo', 'winget', 'scoop', 'choco', null]) {
    assert.equal(isOsManagedUtilitySource(source), false);
  }
  const { resolver } = makeDistro({ tools: { '/usr/bin/dpkg': () => ok('ripgrep: /usr/bin/rg\n') } });
  const owner = describeUtilityPackageOwner(rg, 'apt', '/usr/bin/rg', { osPkgResolver: resolver });
  assert.deepEqual(owner, {
    osPackageManager: 'apt',
    osPackageName: 'ripgrep',
    updateGuidance: 'sudo apt update && sudo apt install --only-upgrade ripgrep',
  });
  const reason = buildUtilityUpdateWithheldReason({ source: 'apt', activePath: '/usr/bin/rg', platform: 'linux', ...owner });
  assert.match(reason, /Managed by apt \(package ripgrep\)/);
  assert.ok(reason.includes(owner.updateGuidance));
});

test('#422 brew: `brew upgrade <formula>` is wired from the Cellar keg; casks are not', () => {
  const rg = { id: 'util-ripgrep', checkCmd: 'rg' };
  const keg = '/opt/homebrew/Cellar/ripgrep/14.1.1/bin/rg';
  assert.equal(classifyUtilitySource('/opt/homebrew/bin/rg', '/opt/homebrew/bin', true, null, { platform: 'darwin', realpathSync: () => keg }), 'brew');
  assert.deepEqual(
    buildUtilityUpdateAction(rg, 'brew', { platform: 'darwin', activePath: '/opt/homebrew/bin/rg', realpathSync: () => keg }),
    { cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'ripgrep'], label: 'brew upgrade ripgrep' }
  );
  // Intel keg on a machine that also has ARM Homebrew: the brew that owns the keg runs.
  assert.equal(
    buildUtilityUpdateAction(rg, 'brew', {
      platform: 'darwin',
      activePath: '/usr/local/bin/rg',
      realpathSync: () => '/usr/local/Cellar/ripgrep/14.1.1/bin/rg',
    }).cmd,
    '/usr/local/bin/brew'
  );
  // A nested Cellar further down the path does not change the owning keg.
  assert.equal(
    buildUtilityUpdateAction(rg, 'brew', {
      platform: 'darwin',
      activePath: '/opt/homebrew/bin/tool',
      realpathSync: () => '/opt/homebrew/Cellar/foo/1.0/libexec/Cellar/bar/2.0/bin/tool',
    }).label,
    'brew upgrade foo'
  );
  // Custom prefix: guidance only.
  const customKeg = '/srv/brew/Cellar/ripgrep/14.1.1/bin/rg';
  assert.equal(buildUtilityUpdateAction(rg, 'brew', { platform: 'linux', activePath: customKeg, realpathSync: identity }), null);
  assert.equal(describeUtilityPackageOwner(rg, 'brew', customKeg, { realpathSync: identity }).updateGuidance, 'brew upgrade ripgrep');
  // Versioned formula keeps its @ suffix.
  assert.equal(
    buildUtilityUpdateAction(rg, 'brew', {
      platform: 'linux',
      activePath: '/home/linuxbrew/.linuxbrew/bin/node',
      realpathSync: () => '/home/linuxbrew/.linuxbrew/Cellar/node@22/22.1.0/bin/node',
    }).label,
    'brew upgrade node@22'
  );
  assert.equal(
    buildUtilityUpdateAction(rg, 'brew', {
      platform: 'darwin',
      activePath: '/opt/homebrew/bin/rg',
      realpathSync: () => '/opt/homebrew/Caskroom/ripgrep/14.1.1/rg',
    }),
    null
  );
  // No keg evidence (e.g. a pip script in the brew prefix): withheld, even with a catalog brew formula.
  assert.equal(
    buildUtilityUpdateAction(
      { ...rg, installMac: { cmd: 'brew', args: ['install', 'ripgrep'], label: 'brew install ripgrep' } },
      'brew',
      { platform: 'darwin', activePath: '/opt/homebrew/bin/rg', realpathSync: identity }
    ),
    null
  );
  assert.equal(buildUtilityUpdateAction(rg, 'brew', { platform: 'win32', activePath: keg }), null);
});

test('#422 scoop: user-scope shim -> `scoop update <app>`; global scope is guidance only', () => {
  const rg = { id: 'util-ripgrep', checkCmd: 'rg' };
  const shim = 'C:\\Users\\Dev\\scoop\\shims\\rg.exe';
  const readFileSync = (p) => {
    assert.equal(p, 'C:\\Users\\Dev\\scoop\\shims\\rg.shim');
    return 'path = "C:\\Users\\Dev\\scoop\\apps\\ripgrep\\current\\rg.exe"\n';
  };
  assert.equal(classifyUtilitySource(shim, 'C:\\Users\\Dev\\scoop\\shims', true, null, { platform: 'win32' }), 'scoop');
  assert.deepEqual(buildUtilityUpdateAction(rg, 'scoop', { platform: 'win32', activePath: shim, readFileSync }), {
    cmd: 'scoop',
    args: ['update', 'ripgrep'],
    label: 'scoop update ripgrep',
  });
  const globalShim = 'C:\\ProgramData\\scoop\\shims\\rg.exe';
  const globalRead = () => 'path = "C:\\ProgramData\\scoop\\apps\\ripgrep\\current\\rg.exe"\n';
  assert.equal(buildUtilityUpdateAction(rg, 'scoop', { platform: 'win32', activePath: globalShim, readFileSync: globalRead }), null);
  assert.equal(
    describeUtilityPackageOwner(rg, 'scoop', globalShim, { readFileSync: globalRead }).updateGuidance,
    'scoop update ripgrep --global'
  );
  // Unreadable shim file: no guess.
  const unreadable = () => {
    throw new Error('ENOENT');
  };
  assert.equal(buildUtilityUpdateAction(rg, 'scoop', { platform: 'win32', activePath: shim, readFileSync: unreadable }), null);
});

test('#422 winget stays wired; choco is detected and guidance-only', () => {
  const rg = {
    id: 'util-ripgrep',
    checkCmd: 'rg',
    installWin: {
      cmd: 'winget',
      args: ['install', '--id', 'BurntSushi.ripgrep.MSVC', '-e'],
      label: 'winget install BurntSushi.ripgrep.MSVC',
    },
  };
  const wingetPath = 'C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\rg.exe';
  assert.equal(classifyUtilitySource(wingetPath, path.win32.dirname(wingetPath), true, null, { platform: 'win32' }), 'winget');
  assert.equal(buildUtilityUpdateAction(rg, 'winget', { platform: 'win32', activePath: wingetPath }).cmd, 'winget');

  const chocoPath = 'C:\\ProgramData\\chocolatey\\bin\\rg.exe';
  assert.equal(classifyUtilitySource(chocoPath, path.win32.dirname(chocoPath), true, null, { platform: 'win32' }), 'choco');
  assert.equal(buildUtilityUpdateAction(rg, 'choco', { platform: 'win32', activePath: chocoPath }), null);
  // The shim does not record its package (rg ships in `ripgrep`): no command is guessed from the name.
  assert.deepEqual(describeUtilityPackageOwner(rg, 'choco', chocoPath), {
    osPackageManager: 'choco',
    osPackageName: null,
    updateGuidance: null,
  });
  assert.match(buildUtilityUpdateWithheldReason({ source: 'choco', activePath: chocoPath, platform: 'win32' }), /Chocolatey.*choco upgrade/);
  assert.equal(
    describeUtilityPackageOwner({ ...rg, chocoPkg: 'ripgrep' }, 'choco', chocoPath).updateGuidance,
    'choco upgrade ripgrep -y'
  );
});

function openUtilityMenu(util, { installerAvailable }) {
  const state = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [util],
  });
  const copied = [];
  const notices = [];
  const installerChecks = [];
  const controller = createActionMenuController({
    state,
    services: {
      loadConfig: () => state.config,
      openExternalTarget: () => {},
      updateHostHarness: async () => ({ ok: true }),
      installDiscoverHarness: async () => ({ ok: true }),
      updateWslHarness: async () => ({ ok: true }),
      repairHostHarness: async () => ({ ok: true }),
      runNativeDoctor: async () => ({ ok: true }),
      removeInstallAction: async () => ({ ok: true }),
      cleanLeftoverArtifacts: () => ({ removedCount: 0, freedBytes: 0, errors: [] }),
      launchDesktopApp: () => ({ ok: true }),
      resolveStandaloneInstallerCommand: (cmd) => {
        installerChecks.push(cmd);
        return installerAvailable ? { ok: true, path: `/home/dev/.cargo/bin/${cmd}` } : { ok: false, error: 'not found' };
      },
    },
    core: {
      setNotice: (level, msg) => notices.push({ level, msg }),
      copyTextToClipboard: (text, opts) => {
        copied.push(text);
        opts?.onResult?.(true);
      },
      persistConfig: () => ({ ok: true }),
      getActiveSelectionIdx: () => 0,
      render: () => {},
      refreshAll: async () => {},
      runInModal: async () => {},
    },
    actions: {},
  });
  controller.openActionMenu();
  assert.ok(state.actionMenu, 'Action menu should open');
  return { actions: state.actionMenu.actions, copied, notices, installerChecks };
}

const APT_RIPGREP = Object.freeze({
  id: 'util-ripgrep',
  name: 'ripgrep (rg)',
  vendor: 'BurntSushi',
  category: 'Code Search',
  installed: true,
  inPath: true,
  version: '14.1.0',
  latestVersion: '14.1.1',
  outdated: true,
  updateStatus: 'outdated',
  source: 'apt',
  osPackageManager: 'apt',
  osPackageName: 'ripgrep',
  updateGuidance: 'sudo apt update && sudo apt install --only-upgrade ripgrep',
  activePath: '/usr/bin/rg',
  activeDir: '/usr/bin',
  homepage: 'https://github.com/BurntSushi/ripgrep',
  install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
  updateAction: null,
});

test('#422 Actions modal: [1] is Copy update command; cargo install is omitted when cargo is not installed', () => {
  const { actions, copied, notices, installerChecks } = openUtilityMenu({ ...APT_RIPGREP }, { installerAvailable: false });
  const labels = actions.map((a) => a.label);
  assert.equal(labels[0], 'Copy update command', JSON.stringify(labels));
  assert.equal(actions[0].hint, 'sudo apt update && sudo apt install --only-upgrade ripgrep');
  assert.ok(!labels.includes('Install standalone copy'), JSON.stringify(labels));
  assert.ok(!labels.includes('Update utility'));
  assert.ok(!actions.some((a) => String(a.hint || '').includes('cargo install')));
  assert.deepEqual(installerChecks, ['cargo']);
  actions[0].run();
  assert.deepEqual(copied, ['sudo apt update && sudo apt install --only-upgrade ripgrep']);
  assert.equal(notices.at(-1).level, 'ok');
});

test('#458 Actions modal: with cargo installed, an OS-managed utility still gets no shadowed standalone copy', () => {
  const { actions } = openUtilityMenu({ ...APT_RIPGREP }, { installerAvailable: true });
  const labels = actions.map((a) => a.label);
  assert.equal(labels[0], 'Copy update command', JSON.stringify(labels));
  assert.ok(!labels.includes('Install standalone copy'), JSON.stringify(labels));
});

test('#422 Actions modal: every OS-managed source keeps guidance first and gates the standalone installer', () => {
  for (const source of OS_MANAGED_UTILITY_SOURCES) {
    const guidance = buildUtilityUpdateGuidance(source, 'ripgrep');
    const { actions } = openUtilityMenu(
      { ...APT_RIPGREP, source, osPackageManager: source, updateGuidance: guidance },
      { installerAvailable: false }
    );
    const labels = actions.map((a) => a.label);
    assert.ok(!labels.includes('Install standalone copy'), `${source}: ${JSON.stringify(labels)}`);
    if (guidance) {
      assert.equal(labels[0], 'Copy update command', `${source}: ${JSON.stringify(labels)}`);
      assert.equal(actions[0].hint, guidance);
    } else {
      assert.ok(!labels.includes('Copy update command'), `${source}: ${JSON.stringify(labels)}`);
    }
  }
});

test('#422 Installed status: outdated with updateAction === null distinguishes manual and runnable updates', () => {
  const manual = { ...APT_RIPGREP, itemKind: 'utility' };
  const auto = {
    ...APT_RIPGREP,
    itemKind: 'utility',
    source: 'cargo',
    updateGuidance: null,
    updateAction: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
  };
  assert.equal(resolveStatusBadgeKey(manual), 'outdated-manual');
  assert.equal(resolveStatusBadgeKey(auto), 'outdated');
  const manualBadge = stripAnsi(statusBadge(resolveStatusBadgeKey(manual)));
  assert.match(manualBadge, /manual update$/);
  assert.match(stripAnsi(statusBadge(resolveStatusBadgeKey(auto))), /update/);
  // A CLI without an updater needs a manual update too.
  assert.equal(resolveStatusBadgeKey({ itemKind: 'cli', updateStatus: 'outdated', updateAction: null }), 'outdated-manual');
  // `[U] update all (auto/total)`: only the runnable one is an update target.
  const targets = getScopedUpdateTargets({}, [manual, auto]);
  assert.deepEqual(targets.map((t) => t.source), ['cargo']);
});

test('#422 jq and other CLI utilities never show `via app` / auto', () => {
  const jq = {
    id: 'util-jq',
    name: 'jq',
    itemKind: 'utility',
    installedVersion: '1.7.1',
    latestVersion: null,
    updateStatus: 'managed',
    latestSource: { type: 'none' },
    source: 'apt',
    updateAction: null,
  };
  assert.equal(formatLatestDisplay(jq), '—');
  assert.equal(resolveStatusBadgeKey(jq), 'installed');
  const badge = stripAnsi(statusBadge(resolveStatusBadgeKey(jq)));
  assert.doesNotMatch(badge, /auto|app/);
  assert.equal(formatLatestDisplay({ ...jq, latestVersion: '1.8.1' }), '1.8.1');
  // Desktop apps keep `via app` but only bundled CLIs use the app-managed badge.
  const app = { itemKind: 'app', updateStatus: 'managed', latestVersion: null };
  assert.equal(formatLatestDisplay(app), 'via app');
  assert.equal(resolveStatusBadgeKey(app), 'installed');
  assert.match(stripAnsi(statusBadge(resolveStatusBadgeKey(app))), /installed/);
});

test('#422 catalog: jq tracks upstream releases at jqlang/jq', () => {
  const registry = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog', 'registry.json'), 'utf8'));
  const jq = registry.utilities.find((u) => u.id === 'util-jq');
  assert.equal(jq.githubRepo, 'jqlang/jq');
});

test('#422 a timed-out probe stops querying that path, is not cached, and the scan budget caps total probe time', () => {
  let timedOut = true;
  const timeoutDistro = makeDistro({
    tools: {
      '/usr/bin/dpkg': () =>
        timedOut ? { error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null } : ok('ripgrep: /usr/bin/rg\n'),
    },
  });
  assert.deepEqual(timeoutDistro.resolver.resolve('/usr/bin/rg'), { manager: 'system', packageName: null });
  assert.equal(timeoutDistro.calls.length, 1, 'no further candidates or tools after a timeout');
  // The same scan asks twice (source, then guidance): the timed-out path is not queried again.
  timedOut = false;
  assert.deepEqual(timeoutDistro.resolver.resolve('/usr/bin/rg'), { manager: 'system', packageName: null });
  assert.equal(timeoutDistro.calls.length, 1);

  let clock = 0;
  const slow = makeDistro({
    budgetMs: 1000,
    now: () => clock,
    tools: {
      '/usr/bin/dpkg': (args) => {
        clock += 600;
        return ok(`${path.posix.basename(args[1])}: ${args[1]}\n`);
      },
    },
  });
  assert.equal(slow.resolver.resolve('/usr/bin/a').manager, 'apt');
  assert.equal(slow.resolver.resolve('/usr/bin/b').manager, 'apt');
  assert.equal(slow.resolver.resolve('/usr/bin/c').manager, 'system', 'budget spent: no more spawns');
  assert.equal(slow.calls.length, 2);
});

test('#756 Windows custom prefix owns only shims for the expected npm package', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-prefix-')));
  t.after(() => rmTemp(root));
  const prefix = path.join(root, 'custom-prefix');
  const pkg = '@scope/tool';
  const tool = path.join(prefix, 'node_modules', pkg, 'tool.js');
  fs.mkdirSync(path.dirname(tool), { recursive: true });
  fs.writeFileSync(tool, '');
  const shim = path.join(prefix, 'tool.CMD');
  fs.writeFileSync(shim, 'node "%~dp0\\node_modules\\@scope\\tool\\tool.js" %*\r\n');
  const classify = (file, env, npmPkg = pkg, platform = 'win32') =>
    classifyUtilitySource(file, path.dirname(file), true, null, { env, platform, npmPkg });

  // On POSIX map a simulated drive to the real fixtures for the prefix identity check.
  const onDrive = (dir) => process.platform === 'win32' ? dir : 'Z:' + dir;
  if (process.platform !== 'win32') {
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (file, ...args) => stat(typeof file === 'string' && file.startsWith('Z:/') ? file.slice(2) : file, ...args));
  }
  const manifest = path.join(path.dirname(tool), 'package.json');
  const setBin = (bin) => fs.writeFileSync(manifest, JSON.stringify({ name: pkg, bin }));
  assert.equal(classify(shim, { npm_config_prefix: onDrive(prefix) }), 'PATH', 'missing manifest');
  setBin({ tool: 'tool.js' });
  for (const key of ['npm_config_prefix', 'NPM_CONFIG_PREFIX', 'Npm_Config_Prefix']) {
    assert.equal(classify(shim, { [key]: onDrive(prefix) + '/' }), 'npm', key);
  }
  const env = { npm_config_prefix: onDrive(prefix) };
  assert.equal(classify(shim, {}), 'PATH');
  fs.mkdirSync(prefix + '-other');
  assert.equal(classify(shim, { npm_config_prefix: onDrive(prefix + '-other') }), 'PATH');
  assert.equal(classify(shim, env, '@scope/other'), 'PATH');
  for (const platform of ['darwin', 'linux']) {
    assert.equal(classify(shim, env, pkg, platform), 'PATH', platform);
  }
  const nested = path.join(prefix, 'bin', 'tool.cmd');
  fs.mkdirSync(path.dirname(nested));
  fs.writeFileSync(nested, 'node "%~dp0\\..\\node_modules\\@scope\\tool\\tool.js" %*\r\n');
  assert.equal(classify(nested, env), 'PATH');
  const alias = path.join(root, 'prefix-link');
  fs.symlinkSync(prefix, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(classify(shim, { npm_config_prefix: onDrive(alias) }), 'npm');
  assert.equal(classify(shim, { npm_config_prefix: '\\tools' }), 'PATH');
  setBin({ tool: 'other.js' });
  assert.equal(classify(shim, env), 'PATH');
  setBin('tool.js');
  const otherCase = path.join(root, 'CUSTOM-PREFIX');
  if (fs.existsSync(otherCase)) {
    assert.equal(classify(shim, { npm_config_prefix: onDrive(otherCase) }), 'npm');
  } else {
    fs.mkdirSync(otherCase);
    assert.equal(classify(shim, { npm_config_prefix: onDrive(otherCase) }), 'PATH');
  }
  fs.writeFileSync(path.join(path.dirname(tool), 'lang-server'), '');
  fs.writeFileSync(shim, 'node "%~dp0\\node_modules\\@scope\\tool\\lang-server" %*\r\n');
  setBin('lang-server');
  assert.equal(classify(shim, env), 'npm');
  assert.equal(resolveWindowsNpmNodeShim(shim), null, 'execution still requires a JavaScript extension');
  const rel = '\\node_modules\\@scope\\tool\\lang-server';
  const classic = (fallback) => [
    '@IF EXIST "%~dp0\\node.exe" (', `"%~dp0\\node.exe" "%~dp0${rel}" %*`, ') ELSE (',
    `node "%~dp0${fallback}" %*`, ')',
  ].join('\r\n');
  fs.writeFileSync(shim, classic(rel));
  assert.equal(classify(shim, env), 'npm');
  fs.writeFileSync(shim, classic(rel.toUpperCase()));
  assert.equal(classify(shim, env), 'PATH');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'other.js'), '');
  fs.symlinkSync(outside, path.join(path.dirname(tool), 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(shim, 'node "%~dp0\\node_modules\\@scope\\tool\\linked\\other.js" %*\r\n');
  setBin('linked/other.js');
  assert.equal(classify(shim, env), 'PATH');
  fs.writeFileSync(shim, '@echo hand-written wrapper\r\n');
  assert.equal(classify(shim, env), 'PATH');
});

test('#1152 Windows custom prefix owns pinned node.exe direct .cmd shims (util-ast-grep)', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1152-')));
  t.after(() => rmTemp(root));
  const prefix = path.join(root, 'space dir', 'npm-global');
  const pkg = '@ast-grep/cli';
  const entry = path.join(prefix, 'node_modules', '@ast-grep', 'cli', 'bin', 'ast-grep.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '// fixture');
  fs.writeFileSync(
    path.join(prefix, 'node_modules', '@ast-grep', 'cli', 'package.json'),
    JSON.stringify({ name: pkg, version: '8.9.11', bin: { 'ast-grep': 'bin/ast-grep.js' } })
  );
  const shim = path.join(prefix, 'ast-grep.cmd');
  const onDrive = (dir) => (process.platform === 'win32' ? dir : `Z:${dir}`);
  if (process.platform !== 'win32') {
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (file, ...args) =>
      stat(typeof file === 'string' && file.startsWith('Z:/') ? file.slice(2) : file, ...args)
    );
  }
  const env = { npm_config_prefix: onDrive(prefix) };
  const classify = (file, testEnv = env, npmPkg = pkg, platform = 'win32') =>
    classifyUtilitySource(file, path.dirname(file), true, null, { env: testEnv, platform, npmPkg });

  // Exact Fuzz Monkey installNpmPackage Windows shim layout
  fs.writeFileSync(
    shim,
    '@ECHO off\r\nSETLOCAL\r\n"C:\\Program Files\\nodejs\\node.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*\r\n'
  );
  assert.equal(resolveWindowsNpmNodeShim(shim, fs, { forOwnership: true }), entry);
  assert.equal(resolveWindowsNpmNodeShim(shim), null, 'execution bypass stays restricted to relative/PATH node');
  const source = classify(shim);
  assert.equal(source, 'npm');

  const catalogUtil = { id: 'util-ast-grep', checkCmd: 'ast-grep', npmPkg: pkg };
  const updateAction = buildUtilityUpdateAction(catalogUtil, source, { platform: 'win32', activePath: shim, env });
  assert.deepEqual(updateAction, {
    cmd: 'npm',
    args: ['install', '-g', '@ast-grep/cli@latest'],
    label: 'npm install -g @ast-grep/cli@latest',
  });
  const violations = checkSeededDownlevelActionability({
    seeded: [{ id: 'util-ast-grep', kind: 'utility', from: '8.9.11', target: '9.8.7' }],
    statusJson: {
      harnesses: [],
      utilities: [
        {
          id: 'util-ast-grep',
          installed: true,
          version: '8.9.11',
          latestVersion: '9.8.7',
          outdated: true,
          source,
          updateAction,
          updateGuidance: null,
        },
      ],
    },
    platform: 'win32',
    isCommandAvailable: (cmd) => cmd === 'npm',
  });
  assert.deepEqual(violations, []);

  // Accepted pinned-node.exe variants
  for (const line of [
    '"C:/nodejs/NODE.EXE" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    '"C:\\node.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    'C:\\nodejs\\node.exe "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    '@ECHO off\r\n"D:\\nvm\\v26\\node.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
  ]) {
    fs.writeFileSync(shim, `${line}\r\n`);
    assert.equal(resolveWindowsNpmNodeShim(shim, fs, { forOwnership: true }), entry, `accepted: ${line}`);
    assert.equal(classify(shim), 'npm', `classified as npm: ${line}`);
  }

  // Rejected / unsafe variants (non-node.exe, UNC, traversal, empty segments, metacharacters, wrong prefix/pkg/platform)
  for (const bad of [
    '"C:\\Windows\\System32\\cmd.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    '"C:\\tools\\python.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    '"C:\\tools\\fake-node.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    '"\\\\server\\share\\node.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    '"C:\\nodejs\\..\\evil\\node.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    '"C:\\nodejs\\.\\node.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    '"C:\\\\nodejs\\\\node.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    '"%COMSPEC%" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    '"C:\\nodejs\\node.exe" --inspect "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    '"C:\\nodejs\\node.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %* & calc',
    '"C:\\nodejs\\node.exe"\r\n"%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
    'SET FOO=1\r\n"C:\\nodejs\\node.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*',
  ]) {
    fs.writeFileSync(shim, `${bad}\r\n`);
    assert.equal(resolveWindowsNpmNodeShim(shim, fs, { forOwnership: true }), null, `rejected: ${bad}`);
    assert.equal(classify(shim), 'PATH', `classified as PATH: ${bad}`);
  }

  fs.writeFileSync(shim, '"C:\\nodejs\\node.exe" "%~dp0\\node_modules\\@ast-grep\\cli\\bin\\ast-grep.js" %*\r\n');
  assert.equal(classify(shim, {}), 'PATH', 'missing npm_config_prefix');
  assert.equal(classify(shim, { npm_config_prefix: onDrive(root) }), 'PATH', 'mismatched npm_config_prefix');
  assert.equal(classify(shim, env, '@ast-grep/other'), 'PATH', 'wrong npmPkg');
  for (const platform of ['darwin', 'linux']) {
    assert.equal(classify(shim, env, pkg, platform), 'PATH', platform);
  }
});
});

describe('utility-standalone-symlink-458', () => {
const einval = () => {
  throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' });
};

/** Fake symlink table: `links[p]` is the readlink target; realpath follows the whole chain. */
function fakeFs(links) {
  const readlinkSync = (p) => (Object.hasOwn(links, p) ? links[p] : einval());
  const realpathSync = (p) => {
    let cur = p;
    for (let i = 0; i < 16 && Object.hasOwn(links, cur); i++) cur = path.posix.resolve(path.posix.dirname(cur), links[cur]);
    return cur;
  };
  return { readlinkSync, realpathSync };
}

/** Fake host: `owned` maps a path to the dpkg package that owns it. */
function scan(activePath, links, { owned = {}, platform = 'linux' } = {}) {
  const calls = [];
  const fsFns = fakeFs(links);
  const resolver = createOsPackageOwnerResolver({
    platform,
    ...fsFns,
    existsSync: () => false,
    runner: (cmd, args) => {
      calls.push({ cmd, args });
      if (cmd !== '/usr/bin/dpkg') return { error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) };
      const name = owned[args[1]];
      return name ? { status: 0, stdout: `${name}: ${args[1]}\n` } : { status: 1, stdout: '' };
    },
  });
  const source = classifyUtilitySource(activePath, path.posix.dirname(activePath), true, null, {
    platform,
    ...fsFns,
    osPkgResolver: resolver,
  });
  const owner = describeUtilityPackageOwner({}, source, activePath, { osPkgResolver: resolver, platform });
  return { source, owner, calls };
}

test('#458 /usr/local/bin/bat -> /usr/bin/batcat reports apt with an upgrade command', () => {
  const { source, owner, calls } = scan(
    '/usr/local/bin/bat',
    { '/usr/local/bin/bat': '/usr/bin/batcat' },
    { owned: { '/usr/bin/batcat': 'bat' } }
  );
  assert.equal(source, 'apt');
  assert.deepEqual(owner, {
    osPackageManager: 'apt',
    osPackageName: 'bat',
    updateGuidance: 'sudo apt update && sudo apt install --only-upgrade bat',
  });
  assert.ok(calls.every((c) => c.cmd.startsWith('/')), 'query tools are absolute paths');
});

test('#458 ~/.local/bin/fd -> /usr/bin/fdfind -> ../lib/cargo/bin/fd (Debian layout) reports apt', () => {
  const { source, owner } = scan(
    '/home/dev/.local/bin/fd',
    { '/home/dev/.local/bin/fd': '/usr/bin/fdfind', '/usr/bin/fdfind': '../lib/cargo/bin/fd' },
    { owned: { '/usr/bin/fdfind': 'fd-find' } }
  );
  assert.equal(source, 'apt');
  assert.equal(owner.osPackageName, 'fd-find');
});

test('#458 symlink to an unowned /usr/bin binary falls back to system, not PATH', () => {
  assert.equal(scan('/usr/local/bin/bat', { '/usr/local/bin/bat': '/usr/bin/batcat' }).source, 'system');
});

test('#458 symlink into /snap/bin reports snap, not the owner of /usr/bin/snap', () => {
  const { source, owner } = scan(
    '/usr/local/bin/yq',
    { '/usr/local/bin/yq': '/snap/bin/yq', '/snap/bin/yq': '/usr/bin/snap' },
    { owned: { '/usr/bin/snap': 'snapd' } }
  );
  assert.equal(source, 'snap');
  assert.equal(owner.osPackageName, 'yq');
});

test('#458 symlink into /opt/local reports port', () => {
  assert.equal(
    scan('/usr/local/bin/rg', { '/usr/local/bin/rg': '/opt/local/bin/rg' }, { platform: 'darwin' }).source,
    'port'
  );
});

test('#458 non-OS targets and unsafe targets keep their old source', () => {
  assert.equal(scan('/usr/local/bin/rg', {}).source, 'PATH');
  assert.equal(scan('/home/dev/.local/bin/rg', {}).source, 'user-bin');
  assert.equal(scan('/usr/local/bin/rg', { '/usr/local/bin/rg': '/opt/tools/rg' }).source, 'PATH');
  const bad = scan('/usr/local/bin/rg', { '/usr/local/bin/rg': '/usr/bin/rg\n--evil' });
  assert.equal(bad.source, 'PATH');
  assert.equal(bad.calls.length, 0);
});

test('#458 a symlink loop terminates', () => {
  const links = { '/usr/local/bin/a': '/usr/local/bin/b', '/usr/local/bin/b': '/usr/local/bin/a' };
  assert.equal(scan('/usr/local/bin/a', links).source, 'PATH');
});

function menuLabels(util, { installerAvailable }) {
  const state = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [util],
  });
  const controller = createActionMenuController({
    state,
    services: {
      loadConfig: () => state.config,
      resolveStandaloneInstallerCommand: (cmd) =>
        installerAvailable ? { ok: true, path: `/usr/bin/${cmd}` } : { ok: false, error: 'not found' },
    },
    core: { setNotice: () => {}, render: () => {}, getActiveSelectionIdx: () => 0 },
    actions: { openBugReportModal: () => {} },
  });
  controller.openActionMenu();
  return state.actionMenu.actions.map((a) => a.label);
}

const BAT = Object.freeze({
  id: 'util-bat',
  name: 'bat',
  installed: true,
  inPath: true,
  version: '0.24.0',
  source: 'PATH',
  activePath: '/usr/local/bin/bat',
  activeDir: '/usr/local/bin',
  homepage: 'https://github.com/sharkdp/bat',
  install: { cmd: 'cargo', args: ['install', 'bat', '--locked'], label: 'cargo install bat --locked' },
  updateAction: null,
});
const BUNDLED = Object.freeze({
  ...BAT,
  source: 'bundled (Hermes)',
  bundledByHarnessId: 'hermes',
  bundledByHarnessName: 'Hermes Agent',
  activePath: '/home/dev/.hermes/bin/bat',
  activeDir: '/home/dev/.hermes/bin',
});
const STANDALONE_LABELS = ['Install standalone copy', 'Reinstall / replace existing copy'];
const offersInstall = (labels) => labels.some((l) => STANDALONE_LABELS.includes(l));

for (const source of ['PATH', 'user-bin', 'bundled (Hermes)']) {
  test(`#458 ${source}: no standalone install when the installer is missing`, () => {
    const util = source.startsWith('bundled') ? BUNDLED : { ...BAT, source };
    const labels = menuLabels({ ...util }, { installerAvailable: false });
    assert.ok(!offersInstall(labels), JSON.stringify(labels));
  });
}

for (const [source, dir] of [
  ['PATH', '/usr/local/bin'],
  ['user-bin', '/opt/tools'],
  ['apt', '/usr/bin'],
  ['system', '/usr/bin'],
]) {
  test(`#458 non-bundled ${source} in ${dir} gets no shadowed duplicate install`, () => {
    const labels = menuLabels(
      { ...BAT, source, activeDir: dir, activePath: `${dir}/bat`, updateGuidance: 'sudo apt install bat' },
      { installerAvailable: true }
    );
    assert.ok(!offersInstall(labels), JSON.stringify(labels));
    for (const keep of ['Copy update command', 'Copy path', 'Open homepage']) {
      assert.ok(labels.includes(keep), `${keep}: ${JSON.stringify(labels)}`);
    }
    assert.ok(labels.some((l) => /report|diagnostic/i.test(l)), JSON.stringify(labels));
  });
}

test('#458 bundled utility still offers Install standalone copy', () => {
  const labels = menuLabels({ ...BUNDLED }, { installerAvailable: true });
  assert.ok(labels.includes('Install standalone copy'), JSON.stringify(labels));
});

test('#458 a bundled source without harness fields counts as bundled', () => {
  const labels = menuLabels(
    { ...BUNDLED, bundledByHarnessId: null, bundledByHarnessName: null },
    { installerAvailable: true }
  );
  assert.ok(labels.includes('Install standalone copy'), JSON.stringify(labels));
});

test('#458 non-bundled in-place replacement is still offered', (t) => {
  const saved = { root: process.env.CARGO_INSTALL_ROOT };
  const root = path.join(os.tmpdir(), 'hm-458-cargo-root');
  process.env.CARGO_INSTALL_ROOT = root;
  t.after(() => {
    if (saved.root === undefined) delete process.env.CARGO_INSTALL_ROOT;
    else process.env.CARGO_INSTALL_ROOT = saved.root;
  });
  const dir = path.join(root, 'bin');
  const labels = menuLabels({ ...BAT, activeDir: dir, activePath: path.join(dir, 'bat') }, { installerAvailable: true });
  assert.ok(labels.includes('Reinstall / replace existing copy'), JSON.stringify(labels));
});
});

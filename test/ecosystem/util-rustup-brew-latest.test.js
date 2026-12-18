import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkUtilityLatestVersions,
  extractSemver,
  scanInstalledUtilities,
  scanInstalledUtilitiesAsync,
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

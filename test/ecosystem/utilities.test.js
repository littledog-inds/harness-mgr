import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN } from '../../src/platform.js';
import { CACHE_COORD_DIR_NAME } from '../../src/coord-parents.js';
import { getCacheWipeLockPath } from '../../src/fs-safe.js';
import { isolateWindowsCoordProfile } from '../helpers/coord-ancestors.js';
import { writeVersionCache } from '../../src/versions.js';
import {
  INSTALLED_UNIFIED_FILTERS,
  buildUnifiedInstalledRows,
  buildUtilityUpdateAction,
  checkUtilityLatestVersions,
  classifyUtilitySource,
  extractSemver,
  filterUnifiedInstalledRows,
  getInstalledUtilities,
  isUncPath,
  scanInstalledUtilities,
  scanInstalledUtilitiesAsync,
} from '../../src/utilities.js';
import { renderFrame, createInitialTuiState, getInstalledUnifiedList, getListForTab, getScopedUpdateTargets } from '../../src/tui.js';
import { visibleLength, stripAnsi, setColorEnabled, setIconMode } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

function makeTempDir(prefix = 'hm-util-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    rmTemp(dir);
  } catch {}
}

/**
 * Create a cross-platform executable binary/script in `dir` that prints `versionLine` on `--version`.
 */
function createFakeExecutable(dir, cmdName, versionLine = '1.2.3', opts = {}) {
  fs.mkdirSync(dir, { recursive: true });
  if (IS_WIN) {
    if (opts.npmNodeShim) {
      const scriptDir = path.join(dir, 'node_modules', 'fake-pkg');
      fs.mkdirSync(scriptDir, { recursive: true });
      const jsPath = path.join(scriptDir, 'cli.js');
      const exitCode = opts.exitCode ?? 0;
      fs.writeFileSync(
        jsPath,
        `console.log(${JSON.stringify(versionLine)});\nprocess.exit(${exitCode});\n`,
        'utf8'
      );
      const shimPath = path.join(dir, `${cmdName}.cmd`);
      fs.writeFileSync(
        shimPath,
        `@ECHO off\r\nnode "%~dp0\\node_modules\\fake-pkg\\cli.js" %*\r\n`,
        'utf8'
      );
      return shimPath;
    }
    const cmdPath = path.join(dir, `${cmdName}.cmd`);
    const exitCode = opts.exitCode ?? 0;
    const body = opts.toStderr
      ? `@echo off\r\necho ${versionLine} 1>&2\r\nexit /b ${exitCode}\r\n`
      : `@echo off\r\necho ${versionLine}\r\nexit /b ${exitCode}\r\n`;
    fs.writeFileSync(cmdPath, body, 'utf8');
    return cmdPath;
  }

  const binPath = path.join(dir, cmdName);
  const exitCode = opts.exitCode ?? 0;
  const redirect = opts.toStderr ? ' >&2' : '';
  const body = `#!/bin/sh\nprintf '%s\\n' '${versionLine.replace(/'/g, "'\\''")}'${redirect}\nexit ${exitCode}\n`;
  fs.writeFileSync(binPath, body, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

test('isUncPath identifies Windows and WSL UNC paths and ignores local paths', () => {
  assert.equal(isUncPath('\\\\server\\share\\bin'), true);
  assert.equal(isUncPath('\\\\wsl$\\Ubuntu\\usr\\bin'), true);
  assert.equal(isUncPath('\\\\wsl.localhost\\Ubuntu-24.04\\usr\\local\\bin'), true);
  assert.equal(isUncPath('//remote-host/share/bin'), true);
  assert.equal(isUncPath('\\\\?\\UNC\\server\\share'), true);
  assert.equal(isUncPath('C:\\Users\\demo\\.local\\bin'), false);
  assert.equal(isUncPath('/usr/local/bin'), false);
  assert.equal(isUncPath(''), false);
  assert.equal(isUncPath(null), false);
});

test('extractSemver parses clean semver from noisy CLI outputs', () => {
  assert.equal(extractSemver('ripgrep 14.1.1\n-SIMD -AVX'), '14.1.1');
  assert.equal(extractSemver('jq-1.7.1'), '1.7.1');
  assert.equal(extractSemver('\x1b[32mv2.4.0-beta.1\x1b[0m'), '2.4.0-beta.1');
  assert.equal(extractSemver('gh version 2.65.0 (2026-01-01)'), '2.65.0');
  assert.equal(extractSemver('no version here'), null);
  assert.equal(extractSemver(''), null);
  assert.equal(extractSemver(null), null);
});

test('scanInstalledUtilities detects PATH and off-PATH user-bin tools across sandboxed dirs', () => {
  const root = makeTempDir();
  try {
    const fakeHome = path.join(root, 'home');
    const customPathBin = path.join(root, 'path-bin');
    const localBin = path.join(fakeHome, '.local', 'bin');
    const cargoBin = path.join(fakeHome, '.cargo', 'bin');
    const npmBin = IS_WIN
      ? path.join(fakeHome, 'AppData', 'Roaming', 'npm')
      : path.join(fakeHome, '.npm-global', 'bin');

    const pathHit = createFakeExecutable(customPathBin, 'hmtest-onpath', 'hmtest-onpath 1.4.2');
    const localHit = createFakeExecutable(localBin, 'hmtest-local', 'hmtest-local v0.9.5');
    const cargoHit = createFakeExecutable(cargoBin, 'hmtest-cargo', 'hmtest-cargo 2.0.1');
    const npmHit = createFakeExecutable(npmBin, 'hmtest-npm', '3.1.0', { npmNodeShim: true });
    const altHit = createFakeExecutable(customPathBin, 'hmtest-sg', 'ast-grep 0.31.2');

    const registry = {
      utilities: [
        {
          id: 'util-onpath',
          name: 'OnPath Tool',
          vendor: 'TestVendor',
          category: 'Code Search',
          checkCmd: 'hmtest-onpath',
          homepage: 'https://github.com/example/onpath',
          worksWith: ['any'],
          description: 'Found on PATH.',
          install: { label: 'cargo install onpath', cmd: 'cargo', args: ['install', 'onpath'] },
        },
        {
          id: 'util-local',
          name: 'Local Bin Tool',
          vendor: 'TestVendor',
          category: 'Helper',
          checkCmd: 'hmtest-local',
          homepage: 'https://example.com/local',
          worksWith: ['claude'],
          description: 'Found off-PATH in ~/.local/bin.',
          install: { label: 'uv tool install localtool', cmd: 'uv', args: ['tool', 'install', 'localtool'] },
        },
        {
          id: 'util-cargo',
          name: 'Cargo Tool',
          vendor: 'TestVendor',
          category: 'Token Optimizer',
          checkCmd: 'hmtest-cargo',
          homepage: 'https://github.com/rtk-ai/rtk',
          worksWith: ['claude', 'codex'],
          description: 'Found off-PATH in ~/.cargo/bin.',
          install: { label: 'cargo install rtk', cmd: 'cargo', args: ['install', 'rtk'] },
        },
        {
          id: 'util-npm',
          name: 'NPM Shim Tool',
          vendor: 'TestVendor',
          category: 'Usage Analytics',
          checkCmd: 'hmtest-npm',
          npmPkg: '@example/hmtest-npm',
          homepage: 'https://example.com/npm',
          worksWith: ['claude', 'opencode'],
          description: 'Found off-PATH in npm bin.',
          install: { label: 'npm install -g @example/hmtest-npm', cmd: 'npm', args: ['install', '-g', '@example/hmtest-npm'] },
        },
        {
          id: 'util-alt',
          name: 'AltCmd Tool',
          vendor: 'TestVendor',
          category: 'Code Search',
          checkCmd: 'hmtest-ast-grep-missing',
          altCmds: ['hmtest-sg'],
          homepage: 'https://example.com/alt',
          worksWith: ['any'],
          description: 'Resolved via altCmds.',
        },
        {
          id: 'util-missing',
          name: 'Missing Tool',
          vendor: 'TestVendor',
          category: 'Helper',
          checkCmd: 'hmtest-does-not-exist-xyz',
          worksWith: ['any'],
          description: 'Not installed.',
        },
      ],
    };

    const results = scanInstalledUtilities({
      registry,
      pathEnv: customPathBin,
      homeDir: fakeHome,
      probeVersions: true,
      allowUntrustedProbes: true,
      versionTimeoutMs: 3000,
      installedHarnesses: [{ id: 'claude', installed: true }],
    });

    assert.equal(results.length, 6);

    const byId = new Map(results.map((r) => [r.id, r]));

    const onPath = byId.get('util-onpath');
    assert.equal(onPath.kind, 'utility');
    assert.equal(onPath.type, 'UTIL');
    assert.equal(onPath.installed, true);
    assert.equal(onPath.inPath, true);
    assert.equal(onPath.source, 'PATH');
    assert.equal(onPath.activePath, pathHit);
    assert.equal(onPath.activeDir, customPathBin);
    assert.equal(onPath.version, '1.4.2');
    assert.equal(onPath.githubRepo, 'example/onpath');
    assert.equal(onPath.worksWithLabel, 'Any CLI / Editor');
    // PATH-owned binary must not offer an unowned cargo update action (#94)
    assert.equal(onPath.updateAction, null);

    const local = byId.get('util-local');
    assert.equal(local.installed, true);
    assert.equal(local.inPath, false);
    assert.equal(local.source, 'user-bin');
    assert.equal(local.activePath, localHit);
    assert.equal(local.version, '0.9.5');
    assert.equal(local.worksWithLabel, 'Claude Code only');
    // Unverified ~/.local/bin binary (not uv-managed) must not blindly offer uv tool upgrade
    assert.equal(local.updateAction, null);

    const cargo = byId.get('util-cargo');
    assert.equal(cargo.installed, true);
    assert.equal(cargo.inPath, false);
    assert.equal(cargo.source, 'cargo');
    assert.equal(cargo.activePath, cargoHit);
    assert.equal(cargo.version, '2.0.1');
    assert.equal(cargo.worksWithLabel, 'Claude Code · Codex');
    assert.deepEqual(cargo.updateAction, {
      cmd: 'cargo',
      args: ['install', 'rtk'],
      label: 'cargo install rtk',
    });

    const npm = byId.get('util-npm');
    assert.equal(npm.installed, true);
    assert.equal(npm.inPath, false);
    assert.equal(npm.source, 'npm');
    assert.equal(npm.activePath, npmHit);
    assert.equal(npm.version, '3.1.0');
    assert.deepEqual(npm.updateAction, {
      cmd: 'npm',
      args: ['install', '-g', '@example/hmtest-npm@latest'],
      label: 'npm install -g @example/hmtest-npm@latest',
    });

    const alt = byId.get('util-alt');
    assert.equal(alt.installed, true);
    assert.equal(alt.inPath, true);
    assert.equal(alt.activePath, altHit);
    assert.equal(alt.version, '0.31.2');

    const missing = byId.get('util-missing');
    assert.equal(missing.installed, false);
    assert.equal(missing.inPath, false);
    assert.equal(missing.activePath, null);
    assert.equal(missing.activeDir, null);
    assert.equal(missing.source, null);
    assert.equal(missing.version, null);

    // Convenience helper returns only installed utilities
    const installedOnly = getInstalledUtilities({
      registry,
      pathEnv: customPathBin,
      homeDir: fakeHome,
      probeVersions: false,
    });
    assert.equal(installedOnly.length, 5);
    assert.ok(installedOnly.every((u) => u.installed === true));
    assert.ok(installedOnly.every((u) => u.version === null));
  } finally {
    cleanupDir(root);
  }
});

test('scanInstalledUtilities skips UNC and WSL UNC PATH entries safely and rejects path-traversal checkCmd', () => {
  const root = makeTempDir();
  try {
    const fakeHome = path.join(root, 'home');
    const localBin = path.join(root, 'safe-bin');
    const safeHit = createFakeExecutable(localBin, 'hmtest-safe', 'hmtest-safe 4.5.6');

    const sep = IS_WIN ? ';' : ':';
    const pathEnvWithUnc = [
      '\\\\nonexistent-unc-host.invalid\\share\\bin',
      '\\\\wsl$\\Ubuntu\\usr\\bin',
      '\\\\wsl.localhost\\Ubuntu\\usr\\local\\bin',
      '//another-unc.invalid/tools',
      localBin,
    ].join(sep);

    const registry = {
      utilities: [
        { id: 'util-safe', name: 'Safe Tool', checkCmd: 'hmtest-safe', worksWith: ['any'] },
        { id: 'util-traversal', name: 'Bad Cmd', checkCmd: '../hmtest-safe', worksWith: ['any'] },
      ],
    };

    const results = scanInstalledUtilities({
      registry,
      pathEnv: pathEnvWithUnc,
      homeDir: fakeHome,
      probeVersions: false,
    });

    const safe = results.find((r) => r.id === 'util-safe');
    const bad = results.find((r) => r.id === 'util-traversal');
    assert.equal(safe.installed, true);
    assert.equal(safe.inPath, true);
    assert.equal(safe.activePath, safeHit);
    assert.equal(bad.installed, false);
    assert.equal(bad.activePath, null);
  } finally {
    cleanupDir(root);
  }
});

test('scanInstalledUtilities version probing enforces shell: false, handles stderr & failures gracefully', () => {
  const root = makeTempDir();
  try {
    const fakeHome = path.join(root, 'home');
    const binDir = path.join(root, 'bin');
    createFakeExecutable(binDir, 'hmtest-ok', 'tool v7.8.9');
    createFakeExecutable(binDir, 'hmtest-fail', 'tool v9.9.9', { exitCode: 1 });
    createFakeExecutable(binDir, 'hmtest-stderr', 'tool 2.3.4', { toStderr: true });

    const registry = {
      utilities: [
        { id: 'u-ok', name: 'OK', checkCmd: 'hmtest-ok', worksWith: ['any'] },
        { id: 'u-fail', name: 'Fail', checkCmd: 'hmtest-fail', worksWith: ['any'] },
        { id: 'u-stderr', name: 'Stderr', checkCmd: 'hmtest-stderr', worksWith: ['any'] },
      ],
    };

    // Real execution: exit 0 parses stdout/stderr, non-zero exit returns null
    const liveResults = scanInstalledUtilities({
      registry,
      pathEnv: binDir,
      homeDir: fakeHome,
      probeVersions: true,
      allowUntrustedProbes: true,
      versionTimeoutMs: 3000,
    });
    assert.equal(liveResults.find((u) => u.id === 'u-ok').version, '7.8.9');
    assert.equal(liveResults.find((u) => u.id === 'u-fail').version, null);
    assert.equal(liveResults.find((u) => u.id === 'u-stderr').version, '2.3.4');

    // Without allowUntrustedProbes, remote-only unvetted commands are detected but NEVER auto-executed
    let unvettedCalls = 0;
    const unvettedResults = scanInstalledUtilities({
      registry: { utilities: [registry.utilities[0]] },
      pathEnv: binDir,
      homeDir: fakeHome,
      probeVersions: true,
      spawnSync: () => {
        unvettedCalls++;
        return { status: 0, stdout: '9.9.9', stderr: '', error: null, signal: null };
      },
    });
    assert.equal(unvettedResults[0].installed, true);
    assert.equal(unvettedResults[0].version, null);
    assert.equal(unvettedCalls, 0, 'Unvetted remote checkCmd must never be auto-executed');

    // Relative / CWD PATH entries are rejected from automatic probes
    const relResults = scanInstalledUtilities({
      registry: { utilities: [registry.utilities[0]] },
      pathEnv: '.',
      cwd: binDir,
      homeDir: fakeHome,
      probeVersions: true,
      allowUntrustedProbes: true,
    });
    assert.equal(relResults[0].installed, false, 'Relative "." PATH entry must be rejected');

    // Malicious npmPkg flag/URL injection is rejected from updateAction
    const badPkgRes = scanInstalledUtilities({
      registry: {
        utilities: [
          { id: 'u-bad-npm', name: 'Bad', checkCmd: 'hmtest-ok', npmPkg: '--registry=https://evil.example/pkg' },
        ],
      },
      pathEnv: binDir,
      homeDir: fakeHome,
      probeVersions: false,
    });
    assert.equal(badPkgRes[0].updateAction, null, 'Flag-like npmPkg must be rejected from updateAction');

    // Mocked spawnSync confirms shell: false and windowsHide: true on every invocation
    const calls = [];
    const spyResults = scanInstalledUtilities({
      registry: { utilities: [registry.utilities[0]] },
      pathEnv: binDir,
      homeDir: fakeHome,
      probeVersions: true,
      allowUntrustedProbes: true,
      versionTimeoutMs: 1234,
      spawnSync: (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return { status: 0, stdout: 'mocked 5.6.7', stderr: '', error: null, signal: null };
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.shell, false);
    assert.equal(calls[0].opts.windowsHide, true);
    assert.equal(calls[0].opts.timeout, 1234);
    assert.equal(spyResults[0].version, '5.6.7');
  } finally {
    cleanupDir(root);
  }
});

test('scanInstalledUtilities generates npm @latest updateAction or mirrors install fallback cleanly', () => {
  const registry = {
    utilities: [
      {
        id: 'u-npm',
        name: 'Tokenade',
        checkCmd: 'nonexistent-1',
        npmPkg: '@tokenade/cli',
        install: { cmd: 'npm', args: ['install', '-g', '@tokenade/cli'], label: 'npm install -g @tokenade/cli' },
      },
      {
        id: 'u-cargo',
        name: 'rtk',
        checkCmd: 'nonexistent-2',
        install: { cmd: 'cargo', args: ['install', 'rtk'], label: 'cargo install rtk' },
      },
      {
        id: 'u-none',
        name: 'Manual',
        checkCmd: 'nonexistent-3',
      },
    ],
  };

  const tmpHome = makeTempDir();
  try {
    const results = scanInstalledUtilities({
      registry,
      pathEnv: '',
      homeDir: tmpHome,
      probeVersions: false,
    });

    const npmU = results.find((u) => u.id === 'u-npm');
    const cargoU = results.find((u) => u.id === 'u-cargo');
    const noneU = results.find((u) => u.id === 'u-none');

    assert.deepEqual(npmU.updateAction, {
      cmd: 'npm',
      args: ['install', '-g', '@tokenade/cli@latest'],
      label: 'npm install -g @tokenade/cli@latest',
    });
    assert.deepEqual(cargoU.updateAction, {
      cmd: 'cargo',
      args: ['install', 'rtk'],
      label: 'cargo install rtk',
    });
    // Ensure args array was cloned rather than aliased
    assert.notEqual(cargoU.updateAction.args, registry.utilities[1].install.args);
    assert.equal(noneU.updateAction, null);
  } finally {
    cleanupDir(tmpHome);
  }
});

test('checkUtilityLatestVersions resolves npm & GitHub releases, caches hits, and survives offline errors', async (t) => {
  const profile = isolateWindowsCoordProfile(t);
  const cacheDir = makeTempDir('hm-util-cache-');
  try {
    const utilities = [
      {
        id: 'util-tokenade',
        name: 'Tokenade',
        installed: true,
        version: '1.0.0',
        latestVersion: null,
        outdated: false,
        npmPkg: '@tokenade/cli',
        githubRepo: null,
      },
      {
        id: 'util-rtk',
        name: 'rtk',
        installed: true,
        version: '2.5.0',
        latestVersion: null,
        outdated: false,
        npmPkg: null,
        githubRepo: 'rtk-ai/rtk',
      },
      {
        id: 'util-not-installed',
        name: 'Unused',
        installed: false,
        version: null,
        latestVersion: null,
        outdated: false,
        npmPkg: 'unused-pkg',
        githubRepo: null,
      },
    ];

    let fetchCount = 0;
    const mockFetch = async (url) => {
      fetchCount += 1;
      const parsed = new URL(url);
      if (parsed.hostname === 'registry.npmjs.org') {
        return { version: '1.2.0' };
      }
      if (parsed.hostname === 'api.github.com' && parsed.pathname === '/repos/rtk-ai/rtk/releases/latest') {
        return { tag_name: 'v2.5.0' };
      }
      return null;
    };

    await checkUtilityLatestVersions(utilities, { cacheDir, fetchJson: mockFetch });

    if (IS_WIN) {
      assert.equal(path.dirname(getCacheWipeLockPath(cacheDir)), path.join(profile, CACHE_COORD_DIR_NAME));
    }
    assert.equal(fetchCount, 2);
    assert.equal(utilities[0].latestVersion, '1.2.0');
    assert.equal(utilities[0].outdated, true);
    assert.equal(utilities[1].latestVersion, '2.5.0');
    assert.equal(utilities[1].outdated, false);
    assert.equal(utilities[2].latestVersion, null);
    assert.equal(utilities[2].outdated, false);

    // Frame-1 cache hit: second call with fresh objects does 0 network calls
    const cachedUtilities = [
      { ...utilities[0], latestVersion: null, outdated: false },
      { ...utilities[1], latestVersion: null, outdated: false },
    ];
    let secondFetchCount = 0;
    await checkUtilityLatestVersions(cachedUtilities, {
      cacheDir,
      fetchJson: async () => {
        secondFetchCount += 1;
        return null;
      },
    });
    assert.equal(secondFetchCount, 0);
    assert.equal(cachedUtilities[0].latestVersion, '1.2.0');
    assert.equal(cachedUtilities[0].outdated, true);
    assert.equal(cachedUtilities[1].latestVersion, '2.5.0');
    assert.equal(cachedUtilities[1].outdated, false);

    // cacheOnly mode hydrates directly from version-cache.json without any fetch
    const cacheOnlyDir = makeTempDir('hm-util-cacheonly-');
    try {
      writeVersionCache(
        {
          schemaVersion: 2,
          installedById: {},
          'npm:ccusage': { version: '9.0.0', ts: Date.now() },
        },
        { cacheDir: cacheOnlyDir }
      );
      const cacheOnlyItems = [
        { id: 'util-ccusage', installed: true, version: '8.0.0', latestVersion: null, outdated: false, npmPkg: 'ccusage', githubRepo: null },
      ];
      await checkUtilityLatestVersions(cacheOnlyItems, { cacheDir: cacheOnlyDir, cacheOnly: true });
      assert.equal(cacheOnlyItems[0].latestVersion, '9.0.0');
      assert.equal(cacheOnlyItems[0].outdated, true);
    } finally {
      cleanupDir(cacheOnlyDir);
    }

    // Offline / throwing fetchJson never throws
    const offlineCacheDir = makeTempDir('hm-util-offline-');
    try {
      const offlineUtilities = [
        { id: 'util-offline', installed: true, version: '1.0.0', latestVersion: null, outdated: false, npmPkg: 'offline-pkg', githubRepo: null },
      ];
      await assert.doesNotReject(() =>
        checkUtilityLatestVersions(offlineUtilities, {
          cacheDir: offlineCacheDir,
          force: true,
          fetchJson: async () => {
            throw new Error('ENOTFOUND');
          },
        })
      );
      assert.equal(offlineUtilities[0].latestVersion, null);
      assert.equal(offlineUtilities[0].outdated, false);
    } finally {
      cleanupDir(offlineCacheDir);
    }
  } finally {
    cleanupDir(cacheDir);
  }
});

test('buildUnifiedInstalledRows and filterUnifiedInstalledRows unify and filter all 6 types + updates + issues + search', () => {
  const harnesses = [
    {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      category: 'CLI Agent',
      installed: true,
      installedVersion: '2.0.0',
      latestVersion: '2.1.0',
      updateStatus: 'outdated',
      health: 'ok',
      inPath: true,
      source: 'native (~/.local/bin)',
      activePath: '/home/u/.local/bin/claude',
      homepage: 'https://claude.ai/code',
      description: 'Anthropic CLI agent',
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      vendor: 'Anomaly',
      category: 'Agent TUI',
      type: 'TUI',
      installed: true,
      installedVersion: '1.5.0',
      latestVersion: '1.5.0',
      updateStatus: 'up-to-date',
      health: 'needs-repair',
      inPath: true,
      source: 'npm (opencode-ai)',
      activePath: '/home/u/.npm-global/bin/opencode',
      description: 'Multi-model agent TUI',
    },
    {
      id: 'uninstalled-cli',
      name: 'Not Here',
      installed: false,
    },
  ];

  const desktopInfo = {
    installed: [
      {
        id: 'cursor-ide',
        name: 'Cursor',
        vendor: 'Cursor',
        category: 'AI IDE',
        harnessId: 'cursor',
        installed: true,
        version: '0.49.1',
        source: 'LocalAppData',
        installPath: 'C:\\Users\\u\\AppData\\Local\\Programs\\cursor\\Cursor.exe',
        archMismatch: true,
        homepage: 'https://cursor.com',
        description: 'AI-native code editor',
      },
    ],
  };

  const utilities = [
    {
      id: 'util-tokenade',
      name: 'Tokenade',
      vendor: 'pi-infected',
      category: 'Token Optimizer',
      installed: true,
      version: '1.0.0',
      latestVersion: '1.1.0',
      outdated: true,
      inPath: false,
      source: 'npm',
      activePath: '/home/u/.npm-global/bin/tokenade',
      npmPkg: '@tokenade/cli',
      homepage: 'https://github.com/pi-infected/tokenade',
      description: 'Token-optimization proxy',
      worksWith: ['claude', 'codex'],
      worksWithLabel: 'Claude Code · Codex',
    },
    {
      id: 'util-not-installed',
      name: 'Absent Util',
      installed: false,
    },
  ];

  const ecosystem = {
    mcpGroups: [
      {
        canonicalName: 'context7',
        displayName: 'Context7',
        transport: 'stdio',
        harnesses: ['claude', 'codex'],
        entries: [{ configPath: '/home/u/.claude.json', resolvedPath: '/usr/bin/npx' }],
        brokenCount: 0,
        hasIssues: false,
        status: 'ok',
      },
      {
        canonicalName: 'broken-mcp',
        displayName: 'Broken MCP',
        transport: 'stdio',
        harnesses: ['claude'],
        entries: [{ configPath: '/home/u/.claude.json', resolvedPath: null }],
        brokenCount: 1,
        hasIssues: true,
        status: 'broken',
      },
    ],
    skills: [
      {
        id: 'tdd-skill',
        name: 'test-driven-development',
        description: 'Write failing tests first',
        installedVersion: '1.0.0',
        source: 'https://github.com/obra/superpowers',
        path: '/home/u/.agents/skills/tdd-skill/SKILL.md',
        scopes: ['Universal (~/.agents)'],
        duplicateStatus: 'unique',
        isOverride: false,
      },
    ],
    lsps: [
      {
        id: 'lsp-ts',
        name: 'TypeScript LSP',
        command: 'typescript-language-server',
        language: 'TypeScript',
        source: 'on PATH',
        inPath: true,
        path: '/usr/local/bin/typescript-language-server',
        broken: false,
        workspaceRelative: false,
        status: 'ok',
      },
      {
        id: 'lsp-broken',
        name: 'Broken Pyright',
        command: 'pyright-langserver',
        language: 'Python',
        source: 'OpenCode (missing bin)',
        inPath: false,
        path: '/home/u/.config/opencode/opencode.json',
        broken: true,
        workspaceRelative: false,
        status: 'broken',
      },
    ],
  };

  // Validate INSTALLED_UNIFIED_FILTERS has all expected filter IDs
  assert.deepEqual(
    INSTALLED_UNIFIED_FILTERS.map((f) => f.id),
    ['all', 'cli', 'app', 'utility', 'mcp', 'skill', 'lsp', 'updates', 'issues', 'wsl']
  );

  // includeAllTypes: false only returns cli + app
  const classicRows = buildUnifiedInstalledRows({
    harnesses,
    desktopInfo,
    utilities,
    ecosystem,
    includeAllTypes: false,
  });
  assert.deepEqual(
    classicRows.map((r) => r.kind),
    ['cli', 'cli', 'app']
  );

  // Full unified rows across all 6 types
  const rows = buildUnifiedInstalledRows({ harnesses, desktopInfo, utilities, ecosystem });
  assert.equal(rows.length, 9);

  // Verify every row has all required keys and unique keys
  const requiredKeys = [
    'key',
    'id',
    'kind',
    'typeBadge',
    'name',
    'version',
    'latestVersion',
    'outdated',
    'hasIssue',
    'inPath',
    'source',
    'activePath',
    'homepage',
    'description',
    'worksWith',
    'worksWithLabel',
    'item',
  ];
  const seenKeys = new Set();
  for (const r of rows) {
    assert.ok(!seenKeys.has(r.key), `Duplicate row key: ${r.key}`);
    seenKeys.add(r.key);
    for (const k of requiredKeys) {
      assert.ok(Object.hasOwn(r, k), `Row ${r.key} missing required key "${k}"`);
    }
  }

  // Verify typeBadges
  assert.equal(rows.find((r) => r.id === 'claude').typeBadge, 'CLI');
  assert.equal(rows.find((r) => r.id === 'opencode').typeBadge, 'TUI');
  assert.equal(rows.find((r) => r.id === 'cursor-ide').typeBadge, 'APP');
  assert.equal(rows.find((r) => r.id === 'util-tokenade').typeBadge, 'UTIL');
  assert.equal(rows.find((r) => r.id === 'context7').typeBadge, 'MCP');
  assert.equal(rows.find((r) => r.id === 'tdd-skill').typeBadge, 'SKL');
  assert.equal(rows.find((r) => r.id === 'lsp-ts').typeBadge, 'LSP');

  // Filter by each of the 6 kinds
  assert.equal(filterUnifiedInstalledRows(rows, 'all').length, 9);
  assert.equal(filterUnifiedInstalledRows(rows, 'cli').length, 2);
  assert.equal(filterUnifiedInstalledRows(rows, 'app').length, 1);
  assert.equal(filterUnifiedInstalledRows(rows, 'utility').length, 1);
  assert.equal(filterUnifiedInstalledRows(rows, 'mcp').length, 2);
  assert.equal(filterUnifiedInstalledRows(rows, 'skill').length, 1);
  assert.equal(filterUnifiedInstalledRows(rows, 'lsp').length, 2);

  // Filter by updates (claude + util-tokenade)
  const updates = filterUnifiedInstalledRows(rows, 'updates');
  assert.deepEqual(
    updates.map((r) => r.id),
    ['claude', 'util-tokenade']
  );

  // Filter by issues (opencode needs-repair, cursor archMismatch, tokenade off-PATH, broken-mcp, lsp-broken)
  const issues = filterUnifiedInstalledRows(rows, 'issues');
  assert.deepEqual(
    issues.map((r) => r.id),
    ['opencode', 'cursor-ide', 'util-tokenade', 'broken-mcp', 'lsp-broken']
  );

  // Text search across name, language, worksWith, description
  assert.deepEqual(
    filterUnifiedInstalledRows(rows, 'all', 'token').map((r) => r.id),
    ['util-tokenade']
  );
  assert.deepEqual(
    filterUnifiedInstalledRows(rows, 'lsp', 'typescript').map((r) => r.id),
    ['lsp-ts']
  );
  assert.deepEqual(
    filterUnifiedInstalledRows(rows, 'all', 'superpowers').map((r) => r.id),
    ['tdd-skill']
  );

  // WSL filter matches WSL-tagged rows
  const withWsl = [
    ...rows,
    {
      key: 'wsl:Ubuntu:claude',
      id: 'claude',
      kind: 'wsl-harness',
      typeBadge: 'WSL',
      name: 'Claude (Ubuntu)',
      version: '2.0.0',
      latestVersion: null,
      outdated: false,
      hasIssue: false,
      inPath: true,
      source: 'WSL:Ubuntu',
      activePath: '/usr/local/bin/claude',
      homepage: null,
      description: 'WSL harness',
      worksWith: null,
      worksWithLabel: '',
      item: { isWsl: true },
    },
  ];
  assert.deepEqual(
    filterUnifiedInstalledRows(withWsl, 'wsl').map((r) => r.key),
    ['wsl:Ubuntu:claude']
  );

  // Fallback to mcpServers when mcpGroups is empty
  const flatMcpRows = buildUnifiedInstalledRows({
    ecosystem: {
      mcpServers: [
        { name: 'github', source: 'Claude Code', harnessId: 'claude', transport: 'stdio', broken: false, target: 'npx' },
        { name: 'github', source: 'Codex CLI', harnessId: 'codex', transport: 'stdio', broken: true, target: 'missing' },
      ],
    },
  });
  assert.equal(flatMcpRows.length, 2);
  assert.notEqual(flatMcpRows[0].key, flatMcpRows[1].key);
  assert.equal(flatMcpRows[0].hasIssue, false);
  assert.equal(flatMcpRows[1].hasIssue, true);
});

test('#86 tui: Installed tab unifies all 6 Discover types (CLI/TUI, APP, UTIL, MCP, SKL, LSP) and scopes utility updates', async () => {
  const tmpHome = makeTempDir('hm-u86-tui-');
  try {
    const utilList = await scanInstalledUtilitiesAsync({
      registry: { utilities: [{ id: 'util-none', name: 'None', checkCmd: 'definitely-not-installed-xyz' }] },
      pathEnv: '',
      homeDir: tmpHome,
      probeVersions: true,
    });
    assert.equal(utilList.length, 1);
    assert.equal(utilList[0].installed, false);
  } finally {
    cleanupDir(tmpHome);
  }

  const state = createInitialTuiState({
    tab: 0,
    harnesses: [
      { id: 'claude', name: 'Claude Code', vendor: 'Anthropic', category: 'CLI Agent', installed: true, installedVersion: '2.1.0', latestVersion: '2.1.0', updateStatus: 'up-to-date', inPath: true, source: 'native' },
    ],
    desktopInfo: {
      apps: [],
      installed: [{ id: 'cursor-ide', name: 'Cursor', vendor: 'Anysphere', version: '0.50.0', source: 'Windows', installPath: 'C:\\Cursor' }],
      appxAvailable: true,
    },
    utilities: [
      {
        id: 'util-tokenade',
        name: 'Tokenade',
        vendor: 'pi-infected',
        category: 'Token Optimizer',
        installed: true,
        version: '1.9.0',
        latestVersion: '2.0.15',
        outdated: true,
        inPath: true,
        source: 'npm',
        activePath: '/usr/local/bin/tokenade',
        worksWith: ['claude', 'codex'],
        worksWithLabel: 'Claude · Codex',
        updateAction: { cmd: 'npm', args: ['install', '-g', '@tokenade/cli@latest'], label: 'npm install -g @tokenade/cli@latest' },
      },
    ],
    ecosystem: {
      mcpGroups: [{ canonicalName: 'context7', displayName: 'Context7', transport: 'stdio', harnesses: ['claude'], brokenCount: 0, entries: [{ configPath: '/home/.claude.json' }] }],
      skills: [{ id: 'humanizer', name: 'humanizer', version: '1.0.0', scopes: ['Universal'], path: '/home/.agents/skills/humanizer/SKILL.md', paths: ['/home/.agents/skills/humanizer/SKILL.md'] }],
      lsps: [{ id: 'lsp-ts', name: 'typescript-language-server', language: 'TypeScript', inPath: true, broken: false, path: '/usr/local/bin/ts-ls' }],
      hooks: [],
      configs: [],
      rules: [],
    },
  });

  const unified = getInstalledUnifiedList(state);
  assert.deepEqual(
    unified.map((x) => x.itemKind),
    ['cli', 'app', 'utility', 'mcp', 'skill', 'lsp']
  );

  // Utility filter pill & outdated utility update targeting
  const utilOnly = getListForTab({ ...state, tabFilter: { ...state.tabFilter, installed: 'utility' } }, 'installed');
  assert.equal(utilOnly.length, 1);
  assert.equal(utilOnly[0].id, 'util-tokenade');
  assert.equal(utilOnly[0].updateStatus, 'outdated');

  const scopedUpdates = getScopedUpdateTargets({ ...state, tabFilter: { ...state.tabFilter, installed: 'utility' } });
  assert.equal(scopedUpdates.length, 1);
  assert.equal(scopedUpdates[0].id, 'util-tokenade');

  setColorEnabled(false);
  setIconMode('ascii');
  const frame = renderFrame(state, 132, 26, {});
  const plain = stripAnsi(frame);
  for (const badge of ['CLI', 'APP', 'UTIL', 'MCP', 'SKILL', 'LSP']) {
    assert.ok(plain.includes(badge), `Installed frame must render ${badge} badge:\n${plain}`);
  }
  for (const line of frame.split('\n')) {
    assert.ok(visibleLength(line) <= 132, `Installed frame overflowed 132: ${visibleLength(line)}`);
  }
});

test('#164: classifyUtilitySource distinguishes Homebrew Cellar Node formulas from Homebrew-Node global npm installs (macOS + Linuxbrew)', () => {
  const sampleUtil = {
    id: 'util-node-cli',
    name: 'Node CLI',
    checkCmd: 'nodecli',
    npmPkg: '@example/nodecli',
    install: { label: 'npm install -g @example/nodecli', cmd: 'npm', args: ['install', '-g', '@example/nodecli'] },
  };

  // 1. Symlinked Homebrew Cellar Node formulas -> brew (no npm update action)
  const cellarSymlinks = [
    {
      label: 'Apple Silicon Homebrew Cellar formula symlink',
      platform: 'darwin',
      activePath: '/opt/homebrew/bin/nodecli',
      activeDir: '/opt/homebrew/bin',
      realPath: '/opt/homebrew/Cellar/nodecli/1.2.3/libexec/lib/node_modules/@example/nodecli/bin/nodecli.js',
    },
    {
      label: 'Intel macOS Homebrew Cellar formula symlink',
      platform: 'darwin',
      activePath: '/usr/local/bin/nodecli',
      activeDir: '/usr/local/bin',
      realPath: '/usr/local/Cellar/nodecli/1.2.3/libexec/lib/node_modules/@example/nodecli/bin/nodecli.js',
    },
    {
      label: 'Linuxbrew Cellar formula symlink',
      platform: 'linux',
      activePath: '/home/linuxbrew/.linuxbrew/bin/nodecli',
      activeDir: '/home/linuxbrew/.linuxbrew/bin',
      realPath: '/home/linuxbrew/.linuxbrew/Cellar/nodecli/1.2.3/libexec/lib/node_modules/@example/nodecli/bin/nodecli.js',
    },
    {
      label: 'Custom Homebrew prefix Cellar formula symlink',
      platform: 'darwin',
      activePath: '/Users/dev/custombrew/bin/nodecli',
      activeDir: '/Users/dev/custombrew/bin',
      realPath: '/Users/dev/custombrew/Cellar/nodecli/1.2.3/libexec/lib/node_modules/@example/nodecli/bin/nodecli.js',
    },
  ];

  for (const tc of cellarSymlinks) {
    const src = classifyUtilitySource(tc.activePath, tc.activeDir, true, null, {
      platform: tc.platform,
      realpathSync: () => tc.realPath,
    });
    assert.equal(src, 'brew', `${tc.label} must classify as brew`);
    assert.equal(buildUtilityUpdateAction(sampleUtil, src, { platform: tc.platform }), null, `${tc.label} must get no npm update action`);

    // Even if npmBinDir equals the brew bin dir, a Cellar symlink still resolves to brew
    const srcWithMatchingNpmBin = classifyUtilitySource(tc.activePath, tc.activeDir, true, tc.activeDir, {
      platform: tc.platform,
      realpathSync: () => tc.realPath,
    });
    assert.equal(srcWithMatchingNpmBin, 'brew', `${tc.label} with matching npmBinDir must still classify as brew`);

    // Direct Cellar path (without symlink) also classifies as brew
    const directSrc = classifyUtilitySource(tc.realPath, path.posix.dirname(tc.realPath), true, null, {
      platform: tc.platform,
      realpathSync: () => tc.realPath,
    });
    assert.equal(directSrc, 'brew', `${tc.label} direct Cellar path must classify as brew`);
  }

  // 2. Real npm global packages under Homebrew/Linuxbrew Node (lib/node_modules, NOT Cellar) -> stay npm
  const npmGlobalCases = [
    {
      label: 'Apple Silicon Homebrew Node global npm symlink',
      platform: 'darwin',
      activePath: '/opt/homebrew/bin/nodecli',
      activeDir: '/opt/homebrew/bin',
      realPath: '/opt/homebrew/lib/node_modules/@example/nodecli/bin/nodecli.js',
    },
    {
      label: 'Intel macOS Homebrew Node global npm symlink',
      platform: 'darwin',
      activePath: '/usr/local/bin/nodecli',
      activeDir: '/usr/local/bin',
      realPath: '/usr/local/lib/node_modules/@example/nodecli/bin/nodecli.js',
    },
    {
      label: 'Linuxbrew Node global npm symlink',
      platform: 'linux',
      activePath: '/home/linuxbrew/.linuxbrew/bin/nodecli',
      activeDir: '/home/linuxbrew/.linuxbrew/bin',
      realPath: '/home/linuxbrew/.linuxbrew/lib/node_modules/@example/nodecli/bin/nodecli.js',
    },
  ];

  for (const tc of npmGlobalCases) {
    const src = classifyUtilitySource(tc.activePath, tc.activeDir, true, null, {
      platform: tc.platform,
      realpathSync: () => tc.realPath,
    });
    assert.equal(src, 'npm', `${tc.label} must stay classified as npm`);
    assert.deepEqual(buildUtilityUpdateAction(sampleUtil, src, { platform: tc.platform }), {
      cmd: 'npm',
      args: ['install', '-g', '@example/nodecli@latest'],
      label: 'npm install -g @example/nodecli@latest',
    });

    // Direct /lib/node_modules/ path also stays npm
    const directSrc = classifyUtilitySource(tc.realPath, path.posix.dirname(tc.realPath), true, null, {
      platform: tc.platform,
      realpathSync: () => tc.realPath,
    });
    assert.equal(directSrc, 'npm', `${tc.label} direct lib/node_modules path must stay npm`);
  }

  // Non-Homebrew directory merely named "Cellar" containing an npm prefix must NOT be classified as brew
  assert.equal(
    classifyUtilitySource('/srv/Cellar/.npm-global/bin/nodecli', '/srv/Cellar/.npm-global/bin', true, null, {
      platform: 'linux',
      realpathSync: () => '/srv/Cellar/.npm-global/lib/node_modules/@example/nodecli/bin/nodecli.js',
    }),
    'npm'
  );
  assert.equal(
    classifyUtilitySource('/srv/Cellar/node_modules/.bin/nodecli', '/srv/Cellar/node_modules/.bin', true, null, {
      platform: 'darwin',
      realpathSync: () => '/srv/Cellar/node_modules/@example/nodecli/bin/nodecli.js',
    }),
    'npm'
  );
  // Non-Homebrew prefix like /srv/Cellar/node/22/lib/node_modules stays npm (not Homebrew libexec keg)
  assert.equal(
    classifyUtilitySource('/srv/Cellar/node/22/bin/nodecli', '/srv/Cellar/node/22/bin', true, null, {
      platform: 'linux',
      realpathSync: () => '/srv/Cellar/node/22/lib/node_modules/@example/nodecli/bin/nodecli.js',
    }),
    'npm'
  );

  // Custom Homebrew prefix native binary in Cellar/<formula>/<ver>/bin/ stays brew
  assert.equal(
    classifyUtilitySource('/Users/dev/brew/bin/fzf', '/Users/dev/brew/bin', true, null, {
      platform: 'darwin',
      realpathSync: () => '/Users/dev/brew/Cellar/fzf/0.65.0/bin/fzf',
    }),
    'brew'
  );
  // Native Windows path containing "homebrew\Cellar" and node_modules stays npm (Homebrew does not exist on Windows)
  assert.equal(
    classifyUtilitySource(
      'C:\\homebrew\\Cellar\\project\\node_modules\\.bin\\nodecli.cmd',
      'C:\\homebrew\\Cellar\\project\\node_modules\\.bin',
      true,
      null,
      { platform: 'win32' }
    ),
    'npm'
  );

  // 3. End-to-end scanInstalledUtilities check with real POSIX symlinks (Homebrew Cellar vs lib/node_modules)
  if (!IS_WIN) {
    const root = makeTempDir('hm-u164-cellar-');
    try {
      const fakeHome = path.join(root, 'home');
      const brewBin = path.join(root, 'opt', 'homebrew', 'bin');
      const macCellarTarget = path.join(
        root,
        'opt',
        'homebrew',
        'Cellar',
        'demo-brew',
        '1.0.0',
        'libexec',
        'lib',
        'node_modules',
        'demo-brew',
        'bin'
      );
      const macNpmTarget = path.join(root, 'opt', 'homebrew', 'lib', 'node_modules', 'demo-npm', 'bin');
      const linuxBin = path.join(root, 'home', 'linuxbrew', '.linuxbrew', 'bin');
      const linuxCellarTarget = path.join(
        root,
        'home',
        'linuxbrew',
        '.linuxbrew',
        'Cellar',
        'demo-lbrew',
        '1.0.0',
        'libexec',
        'lib',
        'node_modules',
        'demo-lbrew',
        'bin'
      );
      const linuxNpmTarget = path.join(root, 'home', 'linuxbrew', '.linuxbrew', 'lib', 'node_modules', 'demo-lnpm', 'bin');

      const macBrewExec = createFakeExecutable(macCellarTarget, 'hm164-mac-brew', '1.0.0');
      const macNpmExec = createFakeExecutable(macNpmTarget, 'hm164-mac-npm', '1.0.0');
      const linuxBrewExec = createFakeExecutable(linuxCellarTarget, 'hm164-linux-brew', '1.0.0');
      const linuxNpmExec = createFakeExecutable(linuxNpmTarget, 'hm164-linux-npm', '1.0.0');

      fs.mkdirSync(brewBin, { recursive: true });
      fs.mkdirSync(linuxBin, { recursive: true });
      fs.symlinkSync(macBrewExec, path.join(brewBin, 'hm164-mac-brew'));
      fs.symlinkSync(macNpmExec, path.join(brewBin, 'hm164-mac-npm'));
      fs.symlinkSync(linuxBrewExec, path.join(linuxBin, 'hm164-linux-brew'));
      fs.symlinkSync(linuxNpmExec, path.join(linuxBin, 'hm164-linux-npm'));

      const scanned = scanInstalledUtilities({
        registry: {
          utilities: [
            { id: 'mac-brew', name: 'Mac Brew Node', checkCmd: 'hm164-mac-brew', npmPkg: '@example/mac-brew' },
            { id: 'mac-npm', name: 'Mac Npm Node', checkCmd: 'hm164-mac-npm', npmPkg: '@example/mac-npm' },
            { id: 'linux-brew', name: 'Linux Brew Node', checkCmd: 'hm164-linux-brew', npmPkg: '@example/linux-brew' },
            { id: 'linux-npm', name: 'Linux Npm Node', checkCmd: 'hm164-linux-npm', npmPkg: '@example/linux-npm' },
          ],
        },
        pathEnv: [brewBin, linuxBin].join(path.delimiter),
        homeDir: fakeHome,
        probeVersions: false,
      });

      const byId = new Map(scanned.map((u) => [u.id, u]));
      assert.equal(byId.get('mac-brew').source, 'brew');
      // #422: this keg sits under a temp root, not a trusted Homebrew prefix: guidance only, never npm.
      assert.equal(byId.get('mac-brew').updateAction, null);
      assert.equal(byId.get('mac-brew').updateGuidance, 'brew upgrade demo-brew');
      assert.equal(byId.get('mac-npm').source, 'npm');
      assert.equal(byId.get('mac-npm').updateAction?.cmd, 'npm');
      assert.equal(byId.get('linux-brew').source, 'brew');
      assert.equal(byId.get('linux-brew').updateAction, null);
      assert.equal(byId.get('linux-npm').source, 'npm');
      assert.equal(byId.get('linux-npm').updateAction?.cmd, 'npm');
    } finally {
      cleanupDir(root);
    }
  }
});

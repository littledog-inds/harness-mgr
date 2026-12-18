import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildUtilityUninstallAction,
  buildUtilityUpdateAction,
  classifyUtilitySource,
  createWingetUtilityOwnerResolver,
  probeWingetUtilityPackageAsync,
  resolveStandaloneUtilityInstallAction,
  scanInstalledUtilities,
  scanInstalledUtilitiesAsync,
} from '../../src/utilities.js';
import {
  deriveWingetUpgradeAction,
  extractValidatedWingetId,
  isDirectWingetUtilityPath,
  isWindowsMsiUtilityPath,
  parseWingetListHasPackageId,
  refineWingetUtilityOwnershipAsync,
} from '../../src/winget-owner.js';
import { IS_WIN } from '../../src/platform.js';

const RG_SPEC = {
  id: 'util-ripgrep',
  name: 'ripgrep',
  checkCmd: 'rg',
  installWin: { cmd: 'winget', args: ['install', '--id', 'BurntSushi.ripgrep.MSVC', '-e'], label: 'winget install BurntSushi.ripgrep.MSVC' },
  installMac: { cmd: 'brew', args: ['install', 'ripgrep'], label: 'brew install ripgrep' },
  install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
};

const GITLEAKS_SPEC = {
  id: 'util-gitleaks',
  name: 'gitleaks',
  checkCmd: 'gitleaks',
  installWin: { cmd: 'winget', args: ['install', '--id', 'Gitleaks.Gitleaks', '-e'], label: 'winget install Gitleaks.Gitleaks' },
  installMac: { cmd: 'brew', args: ['install', 'gitleaks'], label: 'brew install gitleaks' },
};

const GH_SPEC = {
  id: 'util-gh',
  name: 'GitHub CLI (gh)',
  checkCmd: 'gh',
  githubRepo: 'cli/cli',
  installWin: { cmd: 'winget', args: ['install', '--id', 'GitHub.cli', '-e'], label: 'winget install --id GitHub.cli -e' },
  installMac: { cmd: 'brew', args: ['install', 'gh'], label: 'brew install gh' },
};

const WINGET_GH_OUTDATED_STDOUT = [
  '\r   - \r   \\ \r   | \r   / \r',
  'Name       Id         Version Available Source',
  '----------------------------------------------',
  'GitHub CLI GitHub.cli 2.106.1 2.107.0   winget',
  '',
].join('\n');

test('#933: buildUtilityUpdateAction emits winget upgrade (not winget install) for installed WinGet utilities', () => {
  for (const [spec, id] of [
    [RG_SPEC, 'BurntSushi.ripgrep.MSVC'],
    [GITLEAKS_SPEC, 'Gitleaks.Gitleaks'],
    [GH_SPEC, 'GitHub.cli'],
  ]) {
    assert.deepEqual(
      buildUtilityUpdateAction(spec, 'winget', { platform: 'win32' }),
      {
        cmd: 'winget',
        args: ['upgrade', '--id', id, '-e'],
        label: `winget upgrade --id ${id} -e`,
      },
      `${spec.id} must emit winget upgrade on Windows`
    );
    assert.equal(buildUtilityUpdateAction(spec, 'winget', { platform: 'darwin' }), null);
    assert.equal(buildUtilityUpdateAction(spec, 'winget', { platform: 'linux' }), null);
  }

  // Fresh standalone install still uses winget install, and uninstall still uses winget uninstall
  assert.deepEqual(resolveStandaloneUtilityInstallAction(GH_SPEC, { platform: 'win32' }), {
    cmd: 'winget',
    args: ['install', '--id', 'GitHub.cli', '-e'],
    label: 'winget install --id GitHub.cli -e',
  });
  assert.deepEqual(buildUtilityUninstallAction(GH_SPEC, 'winget', { platform: 'win32' }), {
    cmd: 'winget',
    args: ['uninstall', '--id', 'GitHub.cli', '-e'],
    label: 'winget uninstall --id GitHub.cli -e',
  });

  // Malicious / malformed WinGet install actions are rejected and never upgraded
  const badSpecs = [
    { installWin: { cmd: 'winget', args: ['install', '--id', 'GitHub.cli;calc', '-e'] } },
    { installWin: { cmd: 'winget', args: ['install', '--id', 'GitHub.cli', '-e', '--accept-source-agreements'] } },
    { installWin: { cmd: 'winget', args: ['upgrade', '--id', 'GitHub.cli', '-e'] } },
    { installWin: { cmd: 'winget', args: ['install', 'GitHub.cli'] } },
  ];
  for (const bad of badSpecs) {
    assert.equal(deriveWingetUpgradeAction(bad.installWin), null);
    assert.equal(extractValidatedWingetId(bad), null);
    assert.equal(buildUtilityUpdateAction(bad, 'winget', { platform: 'win32' }), null);
  }
});

test('#933: isDirectWingetUtilityPath and isWindowsMsiUtilityPath classify Windows paths safely', () => {
  assert.equal(isDirectWingetUtilityPath('C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\rg.exe'), true);
  assert.equal(isDirectWingetUtilityPath('C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\BurntSushi.ripgrep.MSVC_1\\rg.exe'), true);
  assert.equal(isDirectWingetUtilityPath('C:\\Program Files\\WinGet\\Packages\\Gitleaks.Gitleaks_1\\gitleaks.exe'), true);
  assert.equal(isDirectWingetUtilityPath('C:\\Program Files\\WinGet\\Links\\gitleaks.exe'), true);
  assert.equal(isDirectWingetUtilityPath('C:\\Program Files\\GitHub CLI\\gh.exe'), false);

  // MSI / Program Files / LocalAppData Programs matches on Windows
  assert.equal(isWindowsMsiUtilityPath('C:\\Program Files\\GitHub CLI\\gh.exe', { platform: 'win32' }), true);
  assert.equal(isWindowsMsiUtilityPath('C:\\Program Files (x86)\\Git\\cmd\\git.exe', { platform: 'win32' }), true);
  assert.equal(isWindowsMsiUtilityPath('D:\\Program Files\\Go\\bin\\go.exe', { platform: 'win32' }), true);
  assert.equal(isWindowsMsiUtilityPath('C:\\Users\\Dev\\AppData\\Local\\Programs\\Git\\cmd\\git.exe', { platform: 'win32' }), true);
  assert.equal(
    isWindowsMsiUtilityPath('E:\\CustomApps\\GitHub CLI\\gh.exe', {
      platform: 'win32',
      env: { ProgramFiles: 'E:\\CustomApps' },
    }),
    true
  );

  // Rejects prefix collisions, non-Windows, UNC, WindowsApps, Windows system, Python Scripts, direct WinGet, other managers
  const nonMsi = [
    ['C:\\Program Files-Evil\\GitHub CLI\\gh.exe', { platform: 'win32' }],
    ['C:\\Windows\\System32\\curl.exe', { platform: 'win32' }],
    ['C:\\Program Files\\WindowsApps\\GitHub.cli\\gh.exe', { platform: 'win32' }],
    ['C:\\Users\\Dev\\AppData\\Local\\Programs\\Python\\Python312\\Scripts\\uv.exe', { platform: 'win32' }],
    ['C:\\Program Files\\nodejs\\node_modules\\.bin\\foo.cmd', { platform: 'win32' }],
    ['C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\rg.exe', { platform: 'win32' }],
    ['C:\\Program Files\\WinGet\\Packages\\BurntSushi.ripgrep.MSVC_1\\rg.exe', { platform: 'win32' }],
    ['C:\\Users\\Dev\\bin\\gh.exe', { platform: 'win32' }],
    ['\\\\fileserver\\share\\Program Files\\GitHub CLI\\gh.exe', { platform: 'win32' }],
    ['C:\\Program Files\\GitHub CLI\\gh.exe', { platform: 'linux' }],
    ['C:\\Program Files\\GitHub CLI\\gh.exe', { platform: 'darwin' }],
    ['/usr/bin/gh', { platform: 'linux' }],
  ];
  for (const [p, opts] of nonMsi) {
    assert.equal(isWindowsMsiUtilityPath(p, opts), false, `must not treat ${p} as MSI path`);
  }
});

test('#933: parseWingetListHasPackageId matches exact token and rejects substrings or not-found output', () => {
  assert.equal(parseWingetListHasPackageId(WINGET_GH_OUTDATED_STDOUT, 'GitHub.cli'), true);
  assert.equal(parseWingetListHasPackageId('\x1b[32mGitHub.cli\x1b[0m 2.106.1', 'GitHub.cli'), true);
  assert.equal(parseWingetListHasPackageId('GitHub CLI  GitHub.cli.nightly  2.0.0  winget\n', 'GitHub.cli'), false);
  assert.equal(parseWingetListHasPackageId('No installed package found matching input criteria.\n', 'GitHub.cli'), false);
  assert.equal(parseWingetListHasPackageId('GitHub.cli', 'bad;id'), false);
});

test('#933: classifyUtilitySource + createWingetUtilityOwnerResolver detects WinGet-installed GitHub.cli in Program Files', () => {
  const calls = [];
  const resolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    runner: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { ok: args[2] === 'GitHub.cli', stdout: args[2] === 'GitHub.cli' ? WINGET_GH_OUTDATED_STDOUT : '', stderr: '', timedOut: false, error: null };
    },
  });

  const ghPath = 'C:\\Program Files\\GitHub CLI\\gh.exe';
  const source = classifyUtilitySource(ghPath, 'C:\\Program Files\\GitHub CLI', true, null, {
    platform: 'win32',
    wingetId: extractValidatedWingetId(GH_SPEC),
    wingetOwnerResolver: resolver,
  });
  assert.equal(source, 'winget');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['list', '--id', 'GitHub.cli', '-e', '--disable-interactivity']);
  assert.ok(!calls[0].args.some((a) => /accept/i.test(a)), 'never accepts WinGet agreements');
  assert.equal(calls[0].opts.shell, undefined);

  // Second query for the same ID reuses per-scan cache without spawning again
  assert.equal(
    classifyUtilitySource(ghPath, 'C:\\Program Files\\GitHub CLI', true, null, {
      platform: 'win32',
      wingetId: 'GitHub.cli',
      wingetOwnerResolver: resolver,
    }),
    'winget'
  );
  assert.equal(calls.length, 1);

  // Non-MSI path is never probed and stays PATH
  assert.equal(
    classifyUtilitySource('C:\\Users\\Dev\\bin\\gh.exe', 'C:\\Users\\Dev\\bin', true, null, {
      platform: 'win32',
      wingetId: 'GitHub.cli',
      wingetOwnerResolver: resolver,
    }),
    'PATH'
  );
  assert.equal(calls.length, 1);

  // Machine-scope WinGet Packages path is classified directly without probing
  assert.equal(
    classifyUtilitySource(
      'C:\\Program Files\\WinGet\\Packages\\Gitleaks.Gitleaks_1\\gitleaks.exe',
      'C:\\Program Files\\WinGet\\Packages\\Gitleaks.Gitleaks_1',
      true,
      null,
      { platform: 'win32', wingetId: 'Gitleaks.Gitleaks', wingetOwnerResolver: resolver }
    ),
    'winget'
  );
  assert.equal(calls.length, 1);

  // When WinGet does not report the package, Program Files binary stays PATH
  const notOwned = classifyUtilitySource('C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\cmd', true, null, {
    platform: 'win32',
    wingetId: 'Git.Git',
    wingetOwnerResolver: resolver,
  });
  assert.equal(notOwned, 'PATH');
  assert.equal(calls.length, 2);

  // Timed-out sync probe is recorded in scan-local cache so one scan never retries it
  let timeoutCalls = 0;
  const timeoutResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    timeoutMs: 2500,
    budgetMs: 1000,
    runner: (_cmd, _args, opts) => {
      timeoutCalls += 1;
      assert.ok(opts.timeoutMs <= 1000, 'sync probe timeout must stay within remaining scan budget');
      return { ok: false, stdout: '', stderr: '', timedOut: true, error: 'ETIMEDOUT' };
    },
  });
  assert.equal(timeoutResolver.isOwned('GitHub.cli', ghPath), false);
  assert.equal(timeoutResolver.isOwned('GitHub.cli', ghPath), false);
  assert.equal(timeoutCalls, 1);

  // Offline / cacheOnly / non-Windows resolvers never spawn
  let spawned = 0;
  for (const disabledOpts of [
    { platform: 'win32', offline: true },
    { platform: 'win32', cacheOnly: true },
    { platform: 'win32', probes: false },
    { platform: 'darwin' },
    { platform: 'linux' },
  ]) {
    const disabled = createWingetUtilityOwnerResolver({
      ...disabledOpts,
      env: {},
      runner: () => {
        spawned += 1;
        return { ok: true, stdout: WINGET_GH_OUTDATED_STDOUT };
      },
    });
    assert.equal(disabled.isOwned('GitHub.cli', ghPath), false);
  }
  assert.equal(spawned, 0);
});

test('#933: probeWingetUtilityPackageAsync and refineWingetUtilityOwnershipAsync upgrade util-gh rows safely', async () => {
  const calls = [];
  const runCapture = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { ok: args[2] === 'GitHub.cli', stdout: args[2] === 'GitHub.cli' ? WINGET_GH_OUTDATED_STDOUT : '', stderr: '' };
  };

  assert.equal(await probeWingetUtilityPackageAsync('GitHub.cli', { platform: 'win32', env: {}, runCapture }), true);
  assert.equal(await probeWingetUtilityPackageAsync('Git.Git', { platform: 'win32', env: {}, runCapture }), false);
  assert.equal(await probeWingetUtilityPackageAsync('GitHub.cli', { platform: 'linux', env: {}, runCapture }), false);
  assert.equal(await probeWingetUtilityPackageAsync('GitHub.cli', { platform: 'win32', env: {}, offline: true, runCapture }), false);

  const ac = new AbortController();
  ac.abort();
  assert.equal(await probeWingetUtilityPackageAsync('GitHub.cli', { platform: 'win32', env: {}, signal: ac.signal, runCapture }), false);

  calls.length = 0;
  const rows = [
    {
      id: 'util-gh',
      installed: true,
      activePath: 'C:\\Program Files\\GitHub CLI\\gh.exe',
      activeDir: 'C:\\Program Files\\GitHub CLI',
      source: 'PATH',
      updateAction: null,
      updateWithheldReason: 'Managed by system package manager (Program Files) — update via your OS package manager.',
      updateGuidance: null,
    },
    {
      id: 'util-ripgrep',
      installed: true,
      activePath: 'C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\rg.exe',
      activeDir: 'C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links',
      source: 'winget',
      updateAction: { cmd: 'winget', args: ['upgrade', '--id', 'BurntSushi.ripgrep.MSVC', '-e'], label: 'winget upgrade --id BurntSushi.ripgrep.MSVC -e' },
      updateWithheldReason: null,
      updateGuidance: null,
    },
    {
      id: 'util-gitleaks',
      installed: true,
      activePath: 'C:\\Program Files\\Gitleaks\\gitleaks.exe',
      activeDir: 'C:\\Program Files\\Gitleaks',
      source: 'PATH',
      updateAction: null,
      updateWithheldReason: 'withheld',
      updateGuidance: null,
    },
  ];

  await refineWingetUtilityOwnershipAsync(rows, [GH_SPEC, RG_SPEC, GITLEAKS_SPEC], {
    platform: 'win32',
    env: {},
    runCapture,
    isRowExcluded: (r) => r.id === 'util-gitleaks',
  });

  // Only util-gh was probed (util-ripgrep is already winget; util-gitleaks was excluded)
  assert.deepEqual(
    calls.map((c) => c.args),
    [['list', '--id', 'GitHub.cli', '-e', '--disable-interactivity']]
  );
  assert.equal(rows[0].source, 'winget');
  assert.deepEqual(rows[0].updateAction, {
    cmd: 'winget',
    args: ['upgrade', '--id', 'GitHub.cli', '-e'],
    label: 'winget upgrade --id GitHub.cli -e',
  });
  assert.equal(rows[0].updateWithheldReason, null);
  assert.equal(rows[0].updateGuidance, null);
  assert.equal(rows[2].source, 'PATH');
  assert.equal(rows[2].updateAction, null);
});

test('#933: scanInstalledUtilities and scanInstalledUtilitiesAsync end-to-end detect WinGet rg/gitleaks upgrades and MSI util-gh', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-winget-933-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const wingetLinksDir = path.join(tmpRoot, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links');
  const pfDir = path.join(tmpRoot, 'Program Files');
  const ghDir = path.join(pfDir, 'GitHub CLI');
  fs.mkdirSync(wingetLinksDir, { recursive: true });
  fs.mkdirSync(ghDir, { recursive: true });

  const makeExe = (dir, name) => {
    const p = path.join(dir, IS_WIN ? `${name}.cmd` : name);
    fs.writeFileSync(p, IS_WIN ? `@echo off\r\necho ${name} 1.0.0\r\n` : `#!/bin/sh\necho "${name} 1.0.0"\n`, {
      encoding: 'utf8',
      mode: 0o755,
    });
    return p;
  };

  makeExe(wingetLinksDir, 'rg');
  makeExe(wingetLinksDir, 'gitleaks');
  makeExe(ghDir, 'gh');

  const registry = { utilities: [RG_SPEC, GITLEAKS_SPEC, GH_SPEC] };
  const pathEnv = [wingetLinksDir, ghDir].join(path.delimiter);
  const env = { ProgramFiles: pfDir, HOME: tmpRoot, USERPROFILE: tmpRoot };

  const syncCalls = [];
  const syncList = scanInstalledUtilities({
    registry,
    platform: 'win32',
    pathEnv,
    homeDir: tmpRoot,
    env,
    probeVersions: false,
    skipCacheWrite: true,
    wingetProbeRunner: (cmd, args) => {
      syncCalls.push({ cmd, args });
      return { ok: args[2] === 'GitHub.cli', stdout: WINGET_GH_OUTDATED_STDOUT, stderr: '', timedOut: false, error: null };
    },
  });

  const asyncCalls = [];
  const asyncList = await scanInstalledUtilitiesAsync({
    registry,
    platform: 'win32',
    pathEnv,
    homeDir: tmpRoot,
    env,
    probeVersions: false,
    skipCacheWrite: true,
    wingetRunCapture: async (cmd, args) => {
      asyncCalls.push({ cmd, args });
      return { ok: args[2] === 'GitHub.cli', stdout: WINGET_GH_OUTDATED_STDOUT, stderr: '' };
    },
  });

  for (const [label, list, calls] of [
    ['sync', syncList, syncCalls],
    ['async', asyncList, asyncCalls],
  ]) {
    assert.deepEqual(
      calls.map((c) => c.args),
      [['list', '--id', 'GitHub.cli', '-e', '--disable-interactivity']],
      `${label}: only Program Files MSI candidate should invoke winget list`
    );

    const rg = list.find((u) => u.id === 'util-ripgrep');
    const gitleaks = list.find((u) => u.id === 'util-gitleaks');
    const gh = list.find((u) => u.id === 'util-gh');

    assert.equal(rg?.source, 'winget', `${label}: rg source`);
    assert.deepEqual(rg?.updateAction, {
      cmd: 'winget',
      args: ['upgrade', '--id', 'BurntSushi.ripgrep.MSVC', '-e'],
      label: 'winget upgrade --id BurntSushi.ripgrep.MSVC -e',
    });

    assert.equal(gitleaks?.source, 'winget', `${label}: gitleaks source`);
    assert.deepEqual(gitleaks?.updateAction, {
      cmd: 'winget',
      args: ['upgrade', '--id', 'Gitleaks.Gitleaks', '-e'],
      label: 'winget upgrade --id Gitleaks.Gitleaks -e',
    });

    assert.equal(gh?.source, 'winget', `${label}: gh source`);
    assert.deepEqual(gh?.updateAction, {
      cmd: 'winget',
      args: ['upgrade', '--id', 'GitHub.cli', '-e'],
      label: 'winget upgrade --id GitHub.cli -e',
    });
    assert.equal(gh?.updateWithheldReason, null, `${label}: gh withheld reason cleared`);
  }

  // cacheOnly and offline modes never spawn winget
  let blockedCalls = 0;
  const cachedList = await scanInstalledUtilitiesAsync({
    registry,
    platform: 'win32',
    pathEnv,
    homeDir: tmpRoot,
    env,
    probeVersions: false,
    cacheOnly: true,
    skipCacheWrite: true,
    wingetRunCapture: async () => {
      blockedCalls += 1;
      return { ok: true, stdout: WINGET_GH_OUTDATED_STDOUT };
    },
  });
  const offlineList = await scanInstalledUtilitiesAsync({
    registry,
    platform: 'win32',
    pathEnv,
    homeDir: tmpRoot,
    env,
    probeVersions: false,
    offline: true,
    skipCacheWrite: true,
    wingetRunCapture: async () => {
      blockedCalls += 1;
      return { ok: true, stdout: WINGET_GH_OUTDATED_STDOUT };
    },
  });
  assert.equal(blockedCalls, 0);
  assert.equal(cachedList.find((u) => u.id === 'util-gh')?.source, 'PATH');
  assert.equal(offlineList.find((u) => u.id === 'util-gh')?.source, 'PATH');
});

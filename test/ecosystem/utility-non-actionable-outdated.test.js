import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildUnifiedInstalledRows,
  buildUtilityUpdateAction,
  checkUtilityLatestVersions,
  classifyUtilitySource,
  createOsPackageOwnerResolver,
  filterUnifiedInstalledRows,
  isNonActionableUtility,
} from '../../src/utilities.js';
import { writeVersionCache } from '../../src/versions.js';
import {
  applyTabCategoryFilter,
  getInstalledUnifiedList,
  resolveStatusBadgeKey,
  resolveUtilityUpdateStatus,
  toggleBatchSelectVisibleOutdated,
} from '../../src/tui/lists.js';
import { buildTerminalTabTitle } from '../../src/tui/render.js';
import { getFooterPrimaryVerb } from '../../src/tui/render-panels.js';
import { createInitialTuiState, renderFrame } from '../../src/tui.js';
import { isAutoUpdatable, isManualUpdate } from '../../src/update-target-scan.js';
import { setColorEnabled, stripAnsi } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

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

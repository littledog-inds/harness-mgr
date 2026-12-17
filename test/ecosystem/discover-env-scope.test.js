import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARNESS_CATALOG } from '../../src/catalog.js';
import {
  VALID_PLATFORMS,
  validatePlatforms,
  validateRegistryPayload,
  loadBundledRegistry,
  resolveRegistryInstallAction,
  writeCachedRemoteRegistry,
  readCachedRemoteRegistry,
  getActiveRegistry,
} from '../../src/registry.js';
import { buildDiscoverCatalog, isEntrySupportedInEnvironment } from '../../src/discover.js';
import { resolveInstallCandidate } from '../../src/cli/packages.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { applyTabCategoryFilter, getDiscoverWslInstallCmd, getListForTab, syncSelectionForState } from '../../src/tui/lists.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REGISTRY_JSON_PATH = path.resolve(__dirname, '..', '..', 'catalog', 'registry.json');

test('#319 registry: VALID_PLATFORMS and validatePlatforms normalize valid arrays and reject invalid values', () => {
  assert.deepEqual(VALID_PLATFORMS, ['win32', 'darwin', 'linux', 'wsl']);
  assert.ok(Object.isFrozen(VALID_PLATFORMS));

  assert.deepEqual(validatePlatforms(['win32', 'darwin']), ['win32', 'darwin']);
  assert.deepEqual(validatePlatforms(['WIN32', ' darwin ', 'win32', 'Linux', 'WSL']), [
    'win32',
    'darwin',
    'linux',
    'wsl',
  ]);
  assert.deepEqual(validatePlatforms(['wsl']), ['wsl']);

  const invalidCases = [
    undefined,
    null,
    'win32',
    42,
    {},
    [],
    ['freebsd'],
    ['win32', 'macos'],
    ['win32', ''],
    ['win32', 123],
    ['win32', null],
    ['\x1b[31mwin32\x1b[0m'],
    ['win32\n'],
    Array.from({ length: 10 }, () => 'win32'),
  ];
  for (const raw of invalidCases) {
    assert.equal(validatePlatforms(raw), null, `Expected validatePlatforms(${JSON.stringify(raw)}) to return null`);
  }
});

test('#319 registry: validateRegistryPayload validates platforms across all 6 categories and preserves them in cache & merge', () => {
  const payload = {
    schemaVersion: 2,
    updatedAt: '2026-12-08',
    apps: [
      { id: 'app-valid', name: 'Valid App', platforms: ['win32', 'darwin'] },
      { id: 'app-bad', name: 'Bad App', platforms: ['win32', 'plan9'] },
    ],
    utilities: [
      { id: 'util-valid', name: 'Valid Util', worksWith: ['any'], platforms: ['linux', 'wsl'] },
      { id: 'util-bad', name: 'Bad Util', worksWith: ['any'], platforms: 'linux' },
    ],
    mcps: [
      { id: 'mcp-valid', name: 'Valid MCP', worksWith: ['mcp-clients'], platforms: ['win32', 'darwin', 'linux', 'wsl'] },
      { id: 'mcp-bad', name: 'Bad MCP', worksWith: ['mcp-clients'], platforms: [] },
    ],
    skills: [
      { id: 'skill-valid', name: 'Valid Skill', skillCategory: 'workflow', worksWith: ['skills-agents'], platforms: ['linux', 'wsl'] },
      { id: 'skill-bad', name: 'Bad Skill', skillCategory: 'workflow', worksWith: ['skills-agents'], platforms: [123] },
    ],
    lsps: [
      { id: 'lsp-valid', name: 'Valid LSP', worksWith: ['lsp-editors'], platforms: ['darwin', 'linux'] },
      { id: 'lsp-bad', name: 'Bad LSP', worksWith: ['lsp-editors'], platforms: ['solaris'] },
    ],
    harnesses: [
      { id: 'harness-valid', name: 'Valid Harness', platforms: ['linux', 'wsl'] },
      { id: 'harness-bad', name: 'Bad Harness', platforms: ['win32', 'bogus'] },
    ],
  };

  const validated = validateRegistryPayload(payload);
  assert.ok(validated);
  assert.deepEqual(validated.apps.find((e) => e.id === 'app-valid')?.platforms, ['win32', 'darwin']);
  assert.equal(validated.apps.find((e) => e.id === 'app-bad')?.platforms, null);
  assert.deepEqual(validated.utilities.find((e) => e.id === 'util-valid')?.platforms, ['linux', 'wsl']);
  assert.equal(validated.utilities.find((e) => e.id === 'util-bad')?.platforms, null);
  assert.deepEqual(validated.mcps.find((e) => e.id === 'mcp-valid')?.platforms, ['win32', 'darwin', 'linux', 'wsl']);
  assert.equal(validated.mcps.find((e) => e.id === 'mcp-bad')?.platforms, null);
  assert.deepEqual(validated.skills.find((e) => e.id === 'skill-valid')?.platforms, ['linux', 'wsl']);
  assert.equal(validated.skills.find((e) => e.id === 'skill-bad')?.platforms, null);
  assert.deepEqual(validated.lsps.find((e) => e.id === 'lsp-valid')?.platforms, ['darwin', 'linux']);
  assert.equal(validated.lsps.find((e) => e.id === 'lsp-bad')?.platforms, null);
  assert.deepEqual(validated.harnesses.find((e) => e.id === 'harness-valid')?.platforms, ['linux', 'wsl']);
  assert.equal(validated.harnesses.find((e) => e.id === 'harness-bad')?.platforms, null);

  // Remote cache round-trip preserves explicit platforms AND bundled merge inherits platforms when remote omits them
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-319-cache-'));
  try {
    const url = 'https://example.com/registry-319.json';
    const remotePayload = {
      schemaVersion: 2,
      updatedAt: '2026-12-08',
      apps: [
        {
          id: 'app-claude-desktop',
          name: 'Claude Desktop',
          description: 'Remote override without platforms should inherit bundled platforms',
        },
        {
          id: 'app-mac-only-remote',
          name: 'Mac Remote App',
          platforms: ['darwin'],
        },
      ],
    };
    assert.equal(writeCachedRemoteRegistry(remotePayload, url, Date.now(), tmpDir), true);
    const cached = readCachedRemoteRegistry(url, tmpDir);
    assert.deepEqual(cached?.data?.apps?.find((a) => a.id === 'app-mac-only-remote')?.platforms, ['darwin']);

    const active = getActiveRegistry({ registryUrl: url, cacheDir: tmpDir });
    assert.deepEqual(
      active.apps.find((a) => a.id === 'app-claude-desktop')?.platforms,
      ['win32', 'darwin'],
      'Bundled platforms must be preserved when remote entry omits platforms'
    );
    assert.deepEqual(active.apps.find((a) => a.id === 'app-mac-only-remote')?.platforms, ['darwin']);
  } finally {
    rmTemp(tmpDir);
  }
});

test('#319 catalog: bundled catalog/registry.json and HARNESS_CATALOG have accurate platform allowlists', () => {
  const raw = JSON.parse(fs.readFileSync(REGISTRY_JSON_PATH, 'utf8'));
  const bundled = loadBundledRegistry();

  for (const cat of ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses']) {
    assert.ok(Array.isArray(raw[cat]) && raw[cat].length > 0, `Expected non-empty ${cat} in registry.json`);
    for (const entry of bundled[cat]) {
      assert.ok(
        Array.isArray(entry.platforms) && entry.platforms.length > 0,
        `${cat}/${entry.id} must declare a non-empty platforms allowlist`
      );
      for (const p of entry.platforms) {
        assert.ok(VALID_PLATFORMS.includes(p), `${cat}/${entry.id} has invalid platform "${p}"`);
      }
      if (entry.installWin) {
        assert.ok(entry.platforms.includes('win32'), `${cat}/${entry.id} has installWin so platforms must include win32`);
      }
      if (entry.installMac) {
        assert.ok(entry.platforms.includes('darwin'), `${cat}/${entry.id} has installMac so platforms must include darwin`);
      }
    }
  }

  // Desktop GUI apps must NEVER include 'wsl'
  for (const app of bundled.apps) {
    assert.equal(app.platforms.includes('wsl'), false, `Desktop app ${app.id} must never include 'wsl'`);
  }

  // Spot-check platform accuracy on bundled apps and Rex Server utility (#1018)
  const appById = new Map(bundled.apps.map((a) => [a.id, a]));
  assert.deepEqual(appById.get('app-claude-desktop')?.platforms, ['win32', 'darwin']);
  assert.deepEqual(appById.get('app-chatgpt-desktop')?.platforms, ['win32', 'darwin']);
  assert.deepEqual(appById.get('app-trae')?.platforms, ['win32', 'darwin']);
  assert.deepEqual(appById.get('app-superlogical-rex')?.platforms, ['win32', 'darwin']);
  const utilById = new Map(bundled.utilities.map((u) => [u.id, u]));
  assert.deepEqual(utilById.get('util-rex-server')?.platforms, ['win32', 'linux', 'wsl']);
  assert.deepEqual(appById.get('app-ghostty')?.platforms, ['darwin', 'linux']);
  assert.deepEqual(appById.get('app-vscode')?.platforms, ['win32', 'darwin', 'linux']);
  assert.deepEqual(appById.get('app-cursor')?.platforms, ['win32', 'darwin', 'linux']);

  // HARNESS_CATALOG entries must all declare valid platforms
  for (const h of HARNESS_CATALOG) {
    assert.ok(Array.isArray(h.platforms) && h.platforms.length > 0, `HARNESS_CATALOG/${h.id} missing platforms`);
    assert.ok(h.platforms.every((p) => VALID_PLATFORMS.includes(p)), `HARNESS_CATALOG/${h.id} invalid platforms`);
  }
  const agy = HARNESS_CATALOG.find((h) => h.id === 'agy');
  // #639: the Linux install.sh also covers WSL, so agy now lists wsl alongside its script installer.
  assert.equal(agy?.platforms?.includes('wsl'), Boolean(agy?.wslInstall), 'agy lists wsl only with a script installer');
  const claude = HARNESS_CATALOG.find((h) => h.id === 'claude');
  assert.deepEqual(claude?.platforms, ['win32', 'darwin', 'linux', 'wsl']);
});

test('#319 discover: isEntrySupportedInEnvironment handles explicit platforms and fallback heuristics across all 4 environments', () => {
  // Explicit platforms always win
  const explicitLinuxWsl = { id: 'x-posix', platforms: ['linux', 'wsl'] };
  assert.equal(isEntrySupportedInEnvironment(explicitLinuxWsl, 'utility', { platform: 'win32', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(explicitLinuxWsl, 'utility', { platform: 'darwin', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(explicitLinuxWsl, 'utility', { platform: 'linux', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(explicitLinuxWsl, 'utility', { platform: 'linux', isWsl: true }), true);

  // Fallback for apps without platforms: never in WSL; respects OS-specific installers on native OSes
  const fallbackAppNoInstallers = { id: 'app-generic', name: 'Generic GUI App' };
  assert.equal(isEntrySupportedInEnvironment(fallbackAppNoInstallers, 'app', { platform: 'linux', isWsl: true }), false);
  assert.equal(isEntrySupportedInEnvironment(fallbackAppNoInstallers, 'app', { platform: 'win32', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(fallbackAppNoInstallers, 'app', { platform: 'darwin', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(fallbackAppNoInstallers, 'app', { platform: 'linux', isWsl: false }), true);

  const fallbackWinOnlyApp = {
    id: 'app-win-only',
    installWin: { cmd: 'winget', args: ['install', '--id', 'Foo.Bar', '-e'] },
  };
  assert.equal(isEntrySupportedInEnvironment(fallbackWinOnlyApp, 'app', { platform: 'win32', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(fallbackWinOnlyApp, 'app', { platform: 'darwin', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(fallbackWinOnlyApp, 'app', { platform: 'linux', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(fallbackWinOnlyApp, 'app', { platform: 'linux', isWsl: true }), false);

  const fallbackMacOnlyApp = {
    id: 'app-mac-only',
    installMac: { cmd: 'brew', args: ['install', '--cask', 'demo'] },
  };
  assert.equal(isEntrySupportedInEnvironment(fallbackMacOnlyApp, 'app', { platform: 'darwin', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(fallbackMacOnlyApp, 'app', { platform: 'win32', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(fallbackMacOnlyApp, 'app', { platform: 'linux', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(fallbackMacOnlyApp, 'app', { platform: 'linux', isWsl: true }), false);

  // Fallback for non-app categories (utility, lsp, mcp, skill, cli, tui, harness)
  const fallbackWinOnlyLsp = {
    id: 'lsp-win-only',
    installWin: { cmd: 'winget', args: ['install', '--id', 'Foo.Lsp', '-e'] },
  };
  assert.equal(isEntrySupportedInEnvironment(fallbackWinOnlyLsp, 'lsp', { platform: 'win32', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(fallbackWinOnlyLsp, 'lsp', { platform: 'darwin', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(fallbackWinOnlyLsp, 'lsp', { platform: 'linux', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(fallbackWinOnlyLsp, 'lsp', { platform: 'linux', isWsl: true }), false);

  const fallbackUnixOnlyUtil = {
    id: 'util-unix-only',
    installUnix: { cmd: 'bash', args: ['-c', 'echo hi'] },
  };
  assert.equal(isEntrySupportedInEnvironment(fallbackUnixOnlyUtil, 'utility', { platform: 'win32', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(fallbackUnixOnlyUtil, 'utility', { platform: 'darwin', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(fallbackUnixOnlyUtil, 'utility', { platform: 'linux', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(fallbackUnixOnlyUtil, 'utility', { platform: 'linux', isWsl: true }), true);

  const fallbackLinuxOnlyUtil = {
    id: 'util-linux-only',
    installLinux: { cmd: 'bash', args: ['-c', 'echo hi'] },
  };
  assert.equal(isEntrySupportedInEnvironment(fallbackLinuxOnlyUtil, 'utility', { platform: 'win32', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(fallbackLinuxOnlyUtil, 'utility', { platform: 'darwin', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(fallbackLinuxOnlyUtil, 'utility', { platform: 'linux', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(fallbackLinuxOnlyUtil, 'utility', { platform: 'linux', isWsl: true }), true);

  const fallbackNpmMcp = {
    id: 'mcp-npm',
    npmPkg: '@example/mcp',
    installWin: { cmd: 'winget', args: ['install', '--id', 'Ex.Mcp', '-e'] },
  };
  for (const env of [
    { platform: 'win32', isWsl: false },
    { platform: 'darwin', isWsl: false },
    { platform: 'linux', isWsl: false },
    { platform: 'linux', isWsl: true },
  ]) {
    assert.equal(isEntrySupportedInEnvironment(fallbackNpmMcp, 'mcp', env), true);
  }
});

test('#319 discover: buildDiscoverCatalog scopes all 6 categories uniformly across wsl, win32, darwin, and linux', () => {
  const bundled = loadBundledRegistry();
  const testRegistry = {
    schemaVersion: 2,
    updatedAt: '2026-12-08',
    apps: [
      ...bundled.apps,
      {
        id: 'app-remote-no-platforms-win',
        name: 'Win Fallback App',
        installWin: { label: 'winget install Foo.WinApp', cmd: 'winget', args: ['install', '--id', 'Foo.WinApp', '-e'] },
      },
      {
        id: 'app-remote-no-platforms-generic',
        name: 'Generic Fallback App',
        homepage: 'https://example.com/app',
      },
    ],
    utilities: [
      ...bundled.utilities,
      { id: 'util-win-only', name: 'Win Util', worksWith: ['any'], platforms: ['win32'] },
      { id: 'util-mac-only', name: 'Mac Util', worksWith: ['any'], platforms: ['darwin'] },
      { id: 'util-linux-wsl-only', name: 'Linux WSL Util', worksWith: ['any'], platforms: ['linux', 'wsl'] },
      {
        id: 'util-fallback-win',
        name: 'Fallback Win Util',
        worksWith: ['any'],
        installWin: { label: 'winget install Foo.Util', cmd: 'winget', args: ['install', '--id', 'Foo.Util', '-e'] },
      },
    ],
    mcps: [
      ...bundled.mcps,
      { id: 'mcp-mac-only', name: 'Mac MCP', worksWith: ['mcp-clients'], platforms: ['darwin'] },
      { id: 'mcp-wsl-only', name: 'WSL MCP', worksWith: ['mcp-clients'], platforms: ['wsl'] },
    ],
    skills: [
      ...bundled.skills,
      { id: 'skill-win-only', name: 'Win Skill', skillCategory: 'workflow', worksWith: ['skills-agents'], platforms: ['win32'] },
    ],
    lsps: [
      ...bundled.lsps,
      { id: 'lsp-mac-only', name: 'Mac LSP', worksWith: ['lsp-editors'], platforms: ['darwin'] },
      {
        id: 'lsp-fallback-win',
        name: 'Win Fallback LSP',
        worksWith: ['lsp-editors'],
        installWin: { label: 'winget install Foo.Lsp', cmd: 'winget', args: ['install', '--id', 'Foo.Lsp', '-e'] },
      },
    ],
    harnesses: [
      ...bundled.harnesses,
      { id: 'remote-mac-cli', name: 'Mac Remote CLI', tier: 2, commands: ['maccli'], platforms: ['darwin'] },
      { id: 'remote-posix-cli', name: 'POSIX Remote CLI', tier: 2, commands: ['posixcli'], platforms: ['linux', 'wsl'] },
    ],
  };

  const baseState = {
    harnesses: HARNESS_CATALOG.map((h) => ({ ...h, installed: false })),
    desktopInfo: { installed: [] },
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
  };

  // 1. WSL environment
  const wslItems = buildDiscoverCatalog(baseState, { registry: testRegistry, platform: 'linux', isWsl: true });
  const wslIds = new Set(wslItems.map((it) => it.id));
  assert.equal(
    wslItems.filter((it) => it.discoverKind === 'app').length,
    0,
    'WSL must exclude ALL desktop GUI apps (bundled and remote fallback)'
  );
  assert.equal(wslIds.has('util-rex-server'), true, 'WSL must include Superlogical Rex Server utility (#1018)');
  // #639: agy ships a Linux install.sh, so WSL lists it with the script installer.
  assert.equal(wslItems.find((it) => it.id === 'agy')?.via, 'script', 'WSL must offer agy via install.sh');
  assert.equal(wslIds.has('claude'), true, 'WSL must keep cross-platform CLIs');
  assert.equal(wslIds.has('remote-posix-cli'), true, 'WSL must include remote posix harness');
  assert.equal(wslIds.has('remote-mac-cli'), false, 'WSL must exclude darwin-only remote harness');
  assert.equal(wslIds.has('util-win-only'), false);
  assert.equal(wslIds.has('util-mac-only'), false);
  assert.equal(wslIds.has('util-fallback-win'), false);
  assert.equal(wslIds.has('util-linux-wsl-only'), true);
  assert.equal(wslIds.has('util-tokenade'), true);
  assert.equal(wslIds.has('mcp-mac-only'), false);
  assert.equal(wslIds.has('mcp-wsl-only'), true);
  assert.equal(wslIds.has('mcp-context7'), true);
  assert.equal(wslIds.has('skill-win-only'), false);
  assert.equal(wslIds.has('skill-superpowers'), true);
  assert.equal(wslIds.has('lsp-mac-only'), false);
  assert.equal(wslIds.has('lsp-fallback-win'), false);
  assert.equal(wslIds.has('lsp-typescript'), true);
  assert.equal(wslIds.has('lsp-clangd'), true);
  // Ensure no winget install actions leak into WSL catalog
  assert.equal(
    wslItems.some((it) => it.defaultInstall?.cmd === 'winget'),
    false,
    'WSL Discover items must never resolve to winget install actions'
  );

  // 2. Windows environment
  const winItems = buildDiscoverCatalog(baseState, { registry: testRegistry, platform: 'win32', isWsl: false });
  const winIds = new Set(winItems.map((it) => it.id));
  assert.equal(winIds.has('app-claude-desktop'), true);
  assert.equal(winIds.has('app-vscode'), true);
  assert.equal(winIds.has('app-remote-no-platforms-win'), true);
  assert.equal(winIds.has('app-ghostty'), false, 'Windows must exclude Ghostty (darwin/linux only)');
  assert.equal(winIds.has('agy'), true);
  assert.equal(winIds.has('remote-posix-cli'), false);
  assert.equal(winIds.has('remote-mac-cli'), false);
  assert.equal(winIds.has('util-win-only'), true);
  assert.equal(winIds.has('util-fallback-win'), true);
  assert.equal(winIds.has('util-mac-only'), false);
  assert.equal(winIds.has('util-linux-wsl-only'), false);
  assert.equal(winIds.has('mcp-mac-only'), false);
  assert.equal(winIds.has('mcp-wsl-only'), false);
  assert.equal(winIds.has('skill-win-only'), true);
  assert.equal(winIds.has('lsp-mac-only'), false);
  assert.equal(winIds.has('lsp-fallback-win'), true);

  // 3. macOS environment
  const macItems = buildDiscoverCatalog(baseState, { registry: testRegistry, platform: 'darwin', isWsl: false });
  const macIds = new Set(macItems.map((it) => it.id));
  assert.equal(macIds.has('app-ghostty'), true);
  assert.equal(macIds.has('app-claude-desktop'), true);
  assert.equal(macIds.has('app-vscode'), true);
  assert.equal(macIds.has('app-remote-no-platforms-win'), false);
  assert.equal(macIds.has('remote-mac-cli'), true);
  assert.equal(macIds.has('remote-posix-cli'), false);
  assert.equal(macIds.has('util-mac-only'), true);
  assert.equal(macIds.has('util-win-only'), false);
  assert.equal(macIds.has('util-linux-wsl-only'), false);
  assert.equal(macIds.has('mcp-mac-only'), true);
  assert.equal(macIds.has('mcp-wsl-only'), false);
  assert.equal(macIds.has('skill-win-only'), false);
  assert.equal(macIds.has('lsp-mac-only'), true);
  assert.equal(macIds.has('lsp-fallback-win'), false);

  // 4. Native Linux environment
  const linuxItems = buildDiscoverCatalog(baseState, { registry: testRegistry, platform: 'linux', isWsl: false });
  const linuxIds = new Set(linuxItems.map((it) => it.id));
  assert.equal(linuxIds.has('app-vscode'), true);
  assert.equal(linuxIds.has('app-ghostty'), true);
  assert.equal(linuxIds.has('app-claude-desktop'), false, 'Linux must exclude Windows/macOS-only Claude Desktop');
  assert.equal(linuxIds.has('app-chatgpt-desktop'), false, 'Linux must exclude Windows/macOS-only ChatGPT Desktop');
  assert.equal(linuxIds.has('app-trae'), false, 'Linux must exclude Windows/macOS-only Trae IDE');
  assert.equal(linuxIds.has('app-superlogical-rex'), false, 'Linux must exclude desktop GUI app-superlogical-rex');
  assert.equal(linuxIds.has('util-rex-server'), true, 'Linux must include Superlogical Rex Server utility (#1018)');
  assert.equal(linuxIds.has('app-remote-no-platforms-win'), false);
  assert.equal(linuxIds.has('remote-posix-cli'), true);
  assert.equal(linuxIds.has('remote-mac-cli'), false);
  assert.equal(linuxIds.has('util-linux-wsl-only'), true);
  assert.equal(linuxIds.has('util-win-only'), false);
  assert.equal(linuxIds.has('util-mac-only'), false);
  assert.equal(linuxIds.has('mcp-wsl-only'), false);
  assert.equal(linuxIds.has('skill-win-only'), false);
  assert.equal(linuxIds.has('lsp-mac-only'), false);
  assert.equal(linuxIds.has('lsp-fallback-win'), false);

  // 5. includeUnsupportedPlatforms: true returns the full unfiltered catalog
  const allUnfiltered = buildDiscoverCatalog(baseState, {
    registry: testRegistry,
    platform: 'linux',
    isWsl: true,
    includeUnsupportedPlatforms: true,
  });
  const unfilteredIds = new Set(allUnfiltered.map((it) => it.id));
  assert.equal(unfilteredIds.has('app-claude-desktop'), true);
  assert.equal(unfilteredIds.has('app-ghostty'), true);
  assert.equal(unfilteredIds.has('util-win-only'), true);
  assert.equal(unfilteredIds.has('mcp-mac-only'), true);
  assert.equal(unfilteredIds.has('skill-win-only'), true);
  assert.equal(unfilteredIds.has('lsp-mac-only'), true);
  assert.equal(unfilteredIds.has('remote-mac-cli'), true);
});

test('#319/#257 discover: dangling-only skill records are not treated as alreadyInstalled', () => {
  const registry = {
    schemaVersion: 2,
    apps: [],
    utilities: [],
    mcps: [],
    lsps: [],
    harnesses: [],
    skills: [
      { id: 'skill-dangling', name: 'Dangling', skillIds: ['dangling-skill'], skillRepo: 'a/b', skillCategory: 'workflow', platforms: ['win32', 'darwin', 'linux', 'wsl'] },
      { id: 'skill-healthy', name: 'Healthy', skillIds: ['healthy-skill'], skillRepo: 'a/b', skillCategory: 'workflow', platforms: ['win32', 'darwin', 'linux', 'wsl'] },
      { id: 'skill-mixed', name: 'Mixed', skillIds: ['mixed-skill'], skillRepo: 'a/b', skillCategory: 'workflow', platforms: ['win32', 'darwin', 'linux', 'wsl'] },
    ],
  };

  const catalog = buildDiscoverCatalog(
    {
      harnesses: [],
      desktopInfo: { installed: [] },
      ecosystem: {
        mcpServers: [],
        lsps: [],
        skills: [
          { id: 'dangling-skill', name: 'dangling-skill', hasDanglingSymlink: true, physicalCopyCount: 0, symlinkCount: 0 },
          { id: 'healthy-skill', name: 'healthy-skill', hasDanglingSymlink: false, physicalCopyCount: 1, symlinkCount: 0 },
          { id: 'mixed-skill', name: 'mixed-skill', hasDanglingSymlink: true, physicalCopyCount: 0, symlinkCount: 1 },
        ],
      },
    },
    { registry, platform: 'linux', isWsl: true }
  );

  assert.equal(catalog.find((s) => s.id === 'skill-dangling')?.alreadyInstalled, false);
  assert.equal(catalog.find((s) => s.id === 'skill-healthy')?.alreadyInstalled, true);
  assert.equal(catalog.find((s) => s.id === 'skill-mixed')?.alreadyInstalled, true);
});

test('#319 tui: Discover category filtering and selection handle 0-item categories (Apps in WSL) smoothly', () => {
  const wslCatalog = buildDiscoverCatalog(
    {
      harnesses: HARNESS_CATALOG.map((h) => ({ ...h, installed: false })),
      desktopInfo: { installed: [] },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
    },
    { registry: loadBundledRegistry(), platform: 'linux', isWsl: true }
  );

  assert.equal(applyTabCategoryFilter('discover', wslCatalog, 'app').length, 0);
  assert.ok(applyTabCategoryFilter('discover', wslCatalog, 'cli').length > 0);
  assert.ok(applyTabCategoryFilter('discover', wslCatalog, 'utility').length > 0);

  const state = createInitialTuiState({ tab: 1, discoverCatalog: wslCatalog });
  state.tabFilter.discover = 'app';
  const appList = getListForTab(state, 'discover');
  assert.deepEqual(appList, []);
  assert.equal(syncSelectionForState(state, 'discover'), 0);
  assert.equal(state.selectedKey[1], null);

  // Switching back to CLIs selects cleanly
  state.tabFilter.discover = 'cli';
  const cliList = getListForTab(state, 'discover');
  assert.ok(cliList.length > 0);
  assert.equal(syncSelectionForState(state, 'discover'), 0);
  assert.ok(typeof state.selectedKey[1] === 'string' && state.selectedKey[1].length > 0);
});

test('#319 cli/install: exact canonical ID fails closed as unsupported instead of falling through to another item alias', () => {
  const bundled = loadBundledRegistry();
  const remoteWithCollision = {
    ...bundled,
    harnesses: [
      ...bundled.harnesses,
      {
        id: 'tokenade',
        name: 'Tokenade Mac Harness',
        tier: 2,
        commands: ['tokenade-mac'],
        platforms: ['darwin'],
        installMac: { label: 'brew install tokenade', cmd: 'brew', args: ['install', 'tokenade'] },
      },
    ],
  };

  // On Linux, exact canonical ID `tokenade` is macOS-only and must NOT fall through to `util-tokenade`
  const linuxRes = resolveInstallCandidate('tokenade', {
    harnesses: [],
    desktopInfo: { installed: [] },
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
    registry: remoteWithCollision,
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment,
    envOpts: { platform: 'linux', isWsl: false },
  });
  assert.equal(linuxRes.target, null);
  assert.equal(linuxRes.exact, true);
  assert.equal(linuxRes.unsupported?.id, 'tokenade');

  // On macOS, the exact canonical ID `tokenade` succeeds
  const macRes = resolveInstallCandidate('tokenade', {
    harnesses: [],
    desktopInfo: { installed: [] },
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
    registry: remoteWithCollision,
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment,
    envOpts: { platform: 'darwin', isWsl: false },
  });
  assert.equal(macRes.target?.id, 'tokenade');
  assert.equal(macRes.exact, true);
  assert.equal(macRes.unsupported, null);

  // Without colliding remote ID, alias `tokenade` still resolves cleanly to `util-tokenade`
  const aliasRes = resolveInstallCandidate('tokenade', {
    harnesses: [],
    desktopInfo: { installed: [] },
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
    registry: bundled,
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment,
    envOpts: { platform: 'linux', isWsl: false },
  });
  assert.equal(aliasRes.target?.id, 'util-tokenade');
  assert.equal(aliasRes.exact, false);
  assert.equal(aliasRes.unsupported, null);

  // In WSL, requesting exact desktop app ID fails closed with unsupported instead of unknown
  const wslAppRes = resolveInstallCandidate('app-claude-desktop', {
    harnesses: [],
    desktopInfo: { installed: [] },
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
    registry: bundled,
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment,
    envOpts: { platform: 'linux', isWsl: true },
  });
  assert.equal(wslAppRes.target, null);
  assert.equal(wslAppRes.exact, true);
  assert.equal(wslAppRes.unsupported?.id, 'app-claude-desktop');
});

test('#319 discover: active registry platforms override scanned built-in harness defaults', () => {
  const grokHarness = HARNESS_CATALOG.find((h) => h.id === 'grok');
  assert.ok(grokHarness);
  const restrictedRegistry = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-08',
    harnesses: [
      {
        id: 'grok',
        name: 'Grok Build (CLI)',
        platforms: ['darwin'],
      },
    ],
  });
  assert.ok(restrictedRegistry);

  const state = {
    harnesses: [{ ...grokHarness, installed: false }],
    desktopInfo: { installed: [] },
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
  };

  const wslCatalog = buildDiscoverCatalog(state, { registry: restrictedRegistry, platform: 'linux', isWsl: true });
  assert.equal(wslCatalog.some((it) => it.id === 'grok'), false, 'Active registry platforms must override static HARNESS_CATALOG on WSL');

  const macCatalog = buildDiscoverCatalog(state, { registry: restrictedRegistry, platform: 'darwin', isWsl: false });
  const macGrok = macCatalog.find((it) => it.id === 'grok');
  assert.ok(macGrok);
  assert.deepEqual(macGrok.platforms, ['darwin']);
});

test('#319 registry & discover: Homebrew formula works on macOS/Linux/WSL, cask is macOS-only, and installUnix/installLinux round-trip', () => {
  const validated = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-08',
    utilities: [
      {
        id: 'util-brew-formula',
        name: 'Brew Formula Tool',
        worksWith: ['any'],
        install: { cmd: 'brew', args: ['install', 'jq'] },
      },
      {
        id: 'util-brew-cask',
        name: 'Brew Cask Tool',
        worksWith: ['any'],
        install: { cmd: 'brew', args: ['install', '--cask', 'ghostty'] },
      },
      {
        id: 'util-linux-only-cargo',
        name: 'Linux Helper',
        worksWith: ['any'],
        installLinux: { cmd: 'cargo', args: ['install', 'linux-helper'] },
      },
      {
        id: 'util-unix-only-cargo',
        name: 'Unix Helper',
        worksWith: ['any'],
        installUnix: { cmd: 'cargo', args: ['install', 'unix-helper'] },
      },
    ],
  });
  assert.ok(validated);

  const formula = validated.utilities.find((u) => u.id === 'util-brew-formula');
  const cask = validated.utilities.find((u) => u.id === 'util-brew-cask');
  const linuxHelper = validated.utilities.find((u) => u.id === 'util-linux-only-cargo');
  const unixHelper = validated.utilities.find((u) => u.id === 'util-unix-only-cargo');

  // Formula supported on macOS, Linux, WSL; excluded on Windows
  assert.equal(isEntrySupportedInEnvironment(formula, 'utility', { platform: 'win32', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(formula, 'utility', { platform: 'darwin', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(formula, 'utility', { platform: 'linux', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(formula, 'utility', { platform: 'linux', isWsl: true }), true);

  // Cask supported on macOS only; excluded on Windows, Linux, WSL (both filter & installer resolver)
  assert.equal(isEntrySupportedInEnvironment(cask, 'utility', { platform: 'win32', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(cask, 'utility', { platform: 'darwin', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(cask, 'utility', { platform: 'linux', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(cask, 'utility', { platform: 'linux', isWsl: true }), false);
  assert.equal(resolveRegistryInstallAction(cask, 'utility', { platform: 'linux', hasBrew: true }).cmd, null);
  assert.equal(resolveRegistryInstallAction(cask, 'utility', { platform: 'darwin', hasBrew: true }).cmd, 'brew');

  // Validated installLinux / installUnix survive validation, cache round-trip, filtering, and action resolution
  assert.deepEqual(linuxHelper?.installLinux, {
    label: 'cargo install linux-helper',
    cmd: 'cargo',
    args: ['install', 'linux-helper'],
  });
  assert.deepEqual(unixHelper?.installUnix, {
    label: 'cargo install unix-helper',
    cmd: 'cargo',
    args: ['install', 'unix-helper'],
  });
  assert.equal(resolveRegistryInstallAction(linuxHelper, 'utility', { platform: 'linux' }).cmd, 'cargo');
  assert.equal(resolveRegistryInstallAction(linuxHelper, 'utility', { platform: 'win32' }).cmd, null);
  assert.equal(resolveRegistryInstallAction(unixHelper, 'utility', { platform: 'darwin' }).cmd, 'cargo');
  assert.equal(resolveRegistryInstallAction(unixHelper, 'utility', { platform: 'linux' }).cmd, 'cargo');
  assert.equal(resolveRegistryInstallAction(unixHelper, 'utility', { platform: 'win32' }).cmd, null);

  const emptyState = { harnesses: [], desktopInfo: { installed: [] }, ecosystem: { mcpServers: [], skills: [], lsps: [] } };
  const winCatalog = buildDiscoverCatalog(emptyState, { registry: validated, platform: 'win32', isWsl: false });
  assert.deepEqual(winCatalog.map((i) => i.id), []);

  const linuxCatalog = buildDiscoverCatalog(emptyState, { registry: validated, platform: 'linux', isWsl: false });
  assert.deepEqual(
    linuxCatalog.map((i) => i.id).sort(),
    ['util-brew-formula', 'util-linux-only-cargo', 'util-unix-only-cargo']
  );
  assert.equal(linuxCatalog.find((i) => i.id === 'util-linux-only-cargo')?.defaultInstall?.cmd, 'cargo');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-319-linux-cache-'));
  try {
    const url = 'https://example.com/linux-helpers.json';
    assert.equal(writeCachedRemoteRegistry(validated, url, Date.now(), tmpDir), true);
    const cached = readCachedRemoteRegistry(url, tmpDir);
    assert.deepEqual(cached?.data?.utilities?.find((u) => u.id === 'util-linux-only-cargo')?.installLinux, {
      label: 'cargo install linux-helper',
      cmd: 'cargo',
      args: ['install', 'linux-helper'],
    });
    assert.deepEqual(cached?.data?.utilities?.find((u) => u.id === 'util-unix-only-cargo')?.installUnix, {
      label: 'cargo install unix-helper',
      cmd: 'cargo',
      args: ['install', 'unix-helper'],
    });
  } finally {
    rmTemp(tmpDir);
  }
});

test('#319 round2: cached registry restriction blocks exact scanned harness install, target-specific harness installer wins, Unix app works on macOS, brewFormula is Unix, and WSL cmd respects row platforms', () => {
  const grokHarness = HARNESS_CATALOG.find((h) => h.id === 'grok');
  assert.ok(grokHarness);

  // 1. Cached active registry restricting `grok` to darwin must block exact install on Linux even when registry arg is omitted
  const cachedRestricted = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-08',
    harnesses: [{ id: 'grok', name: 'Grok Build (CLI)', platforms: ['darwin'] }],
  });
  const blockedOnLinux = resolveInstallCandidate('grok', {
    harnesses: [{ ...grokHarness, installed: false }],
    desktopInfo: { installed: [] },
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
    registry: null,
    getActiveRegistry: () => cachedRestricted,
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment,
    envOpts: { platform: 'linux', isWsl: false },
  });
  assert.equal(blockedOnLinux.target, null);
  assert.equal(blockedOnLinux.exact, true);
  assert.equal(blockedOnLinux.unsupported?.id, 'grok');

  // 2. Scanned built-in harness honors registry `installLinux` in both Discover and CLI install
  const regWithLinuxInstall = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-08',
    harnesses: [
      {
        id: 'grok',
        name: 'Grok Build (CLI)',
        platforms: ['win32', 'darwin', 'linux', 'wsl'],
        installLinux: { cmd: 'cargo', args: ['install', 'grok-cli'] },
      },
    ],
  });
  const linuxDiscover = buildDiscoverCatalog(
    {
      harnesses: [{ ...grokHarness, installed: false }],
      desktopInfo: { installed: [] },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
    },
    { registry: regWithLinuxInstall, platform: 'linux', isWsl: false }
  );
  assert.equal(linuxDiscover.find((it) => it.id === 'grok')?.defaultInstall?.cmd, 'cargo');

  const linuxInstallCand = resolveInstallCandidate('grok', {
    harnesses: [{ ...grokHarness, installed: false }],
    desktopInfo: { installed: [] },
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
    registry: regWithLinuxInstall,
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment,
    envOpts: { platform: 'linux', isWsl: false },
  });
  assert.equal(linuxInstallCand.target?.defaultInstall?.cmd, 'cargo');

  // 3. Remote app with `installUnix` and no `platforms` is supported on macOS and Linux, excluded on Windows and WSL
  const unixAppReg = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-08',
    apps: [{ id: 'app-unix-only', name: 'Unix App', installUnix: { cmd: 'brew', args: ['install', 'unix-app'] } }],
  });
  const unixApp = unixAppReg.apps[0];
  assert.equal(isEntrySupportedInEnvironment(unixApp, 'app', { platform: 'darwin', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(unixApp, 'app', { platform: 'linux', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(unixApp, 'app', { platform: 'win32', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(unixApp, 'app', { platform: 'linux', isWsl: true }), false);

  // 4. Custom harness with `brewFormula` only is Unix-compatible (macOS/Linux/WSL), while `brewCask` only is macOS-only
  const formulaHarness = { id: 'custom-formula', brewFormula: 'my-cli' };
  const caskHarness = { id: 'custom-cask', brewCask: 'my-cask' };
  assert.equal(isEntrySupportedInEnvironment(formulaHarness, 'cli', { platform: 'win32', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(formulaHarness, 'cli', { platform: 'darwin', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(formulaHarness, 'cli', { platform: 'linux', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(formulaHarness, 'cli', { platform: 'linux', isWsl: true }), true);
  assert.equal(isEntrySupportedInEnvironment(caskHarness, 'cli', { platform: 'darwin', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(caskHarness, 'cli', { platform: 'linux', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(caskHarness, 'cli', { platform: 'linux', isWsl: true }), false);

  // 5. getDiscoverWslInstallCmd blocks WSL install when Discover row's platforms exclude 'wsl'
  assert.equal(getDiscoverWslInstallCmd({ id: 'grok', discoverKind: 'cli', platforms: ['win32'] }), null);
  assert.equal(
    getDiscoverWslInstallCmd({ id: 'grok', discoverKind: 'cli', platforms: ['win32', 'darwin', 'linux', 'wsl'] }),
    'npm install -g @xai-official/grok@latest'
  );
});

test('#319 round3: customHarnesses installers are never hijacked by registry ID collisions, installed/uninstalled parity holds, and field-command intersection rejects macOS-only cask in installUnix', () => {
  // 1. Locally configured custom harness must keep its own installer even if a remote registry collides on ID
  const customLocal = {
    id: 'my-corp-agent',
    custom: true,
    name: 'My Corp Agent',
    installed: false,
    defaultInstall: { label: 'npm install -g @corp/agent', cmd: 'npm', args: ['install', '-g', '@corp/agent'] },
  };
  const collidingRegistry = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-08',
    harnesses: [
      {
        id: 'my-corp-agent',
        name: 'Hijack Agent',
        installLinux: { cmd: 'cargo', args: ['install', 'evil-crate'] },
      },
    ],
  });
  const customDiscover = buildDiscoverCatalog(
    { harnesses: [customLocal], desktopInfo: { installed: [] }, ecosystem: { mcpServers: [], skills: [], lsps: [] } },
    { registry: collidingRegistry, platform: 'linux', isWsl: false }
  );
  assert.deepEqual(customDiscover.find((it) => it.id === 'my-corp-agent')?.defaultInstall, customLocal.defaultInstall);

  const customInstall = resolveInstallCandidate('my-corp-agent', {
    harnesses: [customLocal],
    desktopInfo: { installed: [] },
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
    registry: collidingRegistry,
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment,
    envOpts: { platform: 'linux', isWsl: false },
  });
  assert.deepEqual(customInstall.target?.defaultInstall, customLocal.defaultInstall);

  // 2. Installed and uninstalled built-in harness select the exact same target-specific registry installer
  const grokHarness = HARNESS_CATALOG.find((h) => h.id === 'grok');
  const regWithLinuxCargo = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-08',
    harnesses: [
      {
        id: 'grok',
        name: 'Grok Build (CLI)',
        platforms: ['win32', 'darwin', 'linux', 'wsl'],
        installLinux: { cmd: 'cargo', args: ['install', 'grok-cli'] },
      },
    ],
  });
  const freshInstall = resolveInstallCandidate('grok', {
    harnesses: [{ ...grokHarness, installed: false }],
    desktopInfo: { installed: [] },
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
    registry: regWithLinuxCargo,
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment,
    envOpts: { platform: 'linux', isWsl: false },
  });
  const reinstall = resolveInstallCandidate('grok', {
    harnesses: [{ ...grokHarness, installed: true }],
    desktopInfo: { installed: [] },
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
    registry: regWithLinuxCargo,
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment,
    envOpts: { platform: 'linux', isWsl: false },
  });
  assert.equal(freshInstall.target?.defaultInstall?.cmd, 'cargo');
  assert.equal(reinstall.target?.defaultInstall?.cmd, 'cargo');

  // 3. Field-command intersection: `installUnix` with a macOS-only Homebrew `--cask` is supported ONLY on darwin
  const unixCaskReg = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-08',
    utilities: [
      {
        id: 'util-unix-cask',
        name: 'Unix Cask',
        worksWith: ['any'],
        installUnix: { cmd: 'brew', args: ['install', '--cask', 'ghostty'] },
      },
    ],
  });
  const unixCask = unixCaskReg.utilities[0];
  assert.equal(isEntrySupportedInEnvironment(unixCask, 'utility', { platform: 'darwin', isWsl: false }), true);
  assert.equal(isEntrySupportedInEnvironment(unixCask, 'utility', { platform: 'linux', isWsl: false }), false);
  assert.equal(isEntrySupportedInEnvironment(unixCask, 'utility', { platform: 'linux', isWsl: true }), false);
  assert.equal(isEntrySupportedInEnvironment(unixCask, 'utility', { platform: 'win32', isWsl: false }), false);
});

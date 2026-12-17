import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DESKTOP_CATALOG, scanDesktopApps } from '../../src/desktop.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { loadBundledRegistry } from '../../src/registry.js';
import { resolveInstallCandidate } from '../../src/cli/packages.js';

const INSTALL = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1201.5006.0_arm64__2p2nqsd0c76g0';
const EXE = path.join(INSTALL, 'app', 'ChatGPT.exe');
const MANIFEST = path.join(INSTALL, 'AppxManifest.xml');

const enoent = () => {
  throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
};

async function scanWindows({ files = {}, installLocation = INSTALL, name = 'OpenAI.Codex' } = {}) {
  const fsOps = {
    existsSync: (p) => Object.hasOwn(files, p),
    statSync: (p) => (Object.hasOwn(files, p) ? { isFile: () => true } : enoent()),
    readFileSync: (p) => (Object.hasOwn(files, p) ? Buffer.from(files[p]) : enoent()),
    readdirSync: () => [],
  };
  const result = await scanDesktopApps({
    platform: 'win32',
    hostArch: 'arm64',
    fs: fsOps,
    resolveWindowsCommand: () => null,
    resolveWindowsPowerShellExe: () => path.resolve('/mock/powershell.exe'),
    execCapture: async () => ({
      code: 0,
      stdout: JSON.stringify({
        appxOk: true,
        appx: [
          {
            Name: name,
            Version: '26.1201.5006.0',
            Architecture: 'Arm64',
            InstallLocation: installLocation,
            PackageFamilyName: `${name}_2p2nqsd0c76g0`,
            AppId: 'App',
          },
        ],
        exeVersions: {},
      }),
    }),
  });
  return new Map(result.apps.map((a) => [a.id, a]));
}

const manifest = (displayName, exe) =>
  `<Package><Properties><DisplayName>${displayName}</DisplayName></Properties>` +
  `<Applications><Application Id="App" Executable="${exe}"/></Applications></Package>`;

test('#456: OpenAI.Codex with app/ChatGPT.exe is detected as ChatGPT Desktop', async () => {
  const apps = await scanWindows({ files: { [EXE]: '' } });
  const chatgpt = apps.get('chatgpt-desktop');
  assert.equal(chatgpt.installed, true);
  assert.equal(chatgpt.version, '26.1201.5006.0');
  assert.equal(chatgpt.installPath, INSTALL);
  assert.equal(chatgpt.launchAction.aumid, 'OpenAI.Codex_2p2nqsd0c76g0!App');
  assert.equal(apps.get('codex-desktop').installed, true);
});

for (const [label, xml] of [
  ['DisplayName ChatGPT', manifest('ChatGPT', 'app/Other.exe')],
  ['Executable app/ChatGPT.exe', manifest('ms-resource:AppName', 'app/ChatGPT.exe')],
]) {
  test(`#456: AppxManifest with ${label} is detected as ChatGPT Desktop`, async () => {
    const apps = await scanWindows({ files: { [MANIFEST]: xml } });
    assert.equal(apps.get('chatgpt-desktop').installed, true);
  });
}

test('#456: pure OpenAI Codex is not reported as ChatGPT Desktop', async () => {
  const xml = manifest('Codex', 'app/Codex.exe').replace('<Properties>', '<Properties><Description>Sign in with ChatGPT</Description>');
  const apps = await scanWindows({ files: { [MANIFEST]: xml } });
  assert.equal(apps.get('chatgpt-desktop').installed, false);
  assert.equal(apps.get('codex-desktop').installed, true);
});

test('#456: OpenAI.Codex without InstallLocation is not reported as ChatGPT Desktop', async () => {
  const apps = await scanWindows({ installLocation: null, files: { [path.join('app', 'ChatGPT.exe')]: '' } });
  assert.equal(apps.get('chatgpt-desktop').installed, false);
  assert.equal(apps.get('codex-desktop').installed, true);
});

test('#456: catalog installs ChatGPT Desktop with WinGet ID OpenAI.ChatGPT', () => {
  const entry = loadBundledRegistry().apps.find((a) => a.id === 'app-chatgpt-desktop');
  assert.equal(entry.installWin.label, 'winget install --id OpenAI.ChatGPT -e');
  assert.deepEqual(entry.installWin.args, ['install', '--id', 'OpenAI.ChatGPT', '-e']);
});

const emptyState = { harnesses: [], desktopInfo: { installed: [] }, ecosystem: { mcpServers: [], skills: [] } };

test('#456: detected ChatGPT Desktop is not offered in Discover', async () => {
  const apps = await scanWindows({ files: { [EXE]: '' } });
  const offered = (installed) =>
    buildDiscoverCatalog(
      { ...emptyState, desktopInfo: { installed } },
      { platform: 'win32', registry: loadBundledRegistry() }
    ).some((it) => it.id === 'app-chatgpt-desktop');
  assert.equal(offered([]), true);
  assert.equal(offered([...apps.values()].filter((a) => a.installed)), false);
});

test('#457: Discover excludes archived entries of every kind unless includeArchived is set', () => {
  const entry = (id, archived) => ({ id, name: id, archived, commands: [`hm-missing-${id}`] });
  const registry = {};
  for (const key of ['harnesses', 'apps', 'utilities', 'mcps', 'skills', 'lsps']) {
    registry[key] = [entry(`${key}-live`, false), entry(`${key}-dead`, true)];
  }
  const opts = { registry, includeUnsupportedPlatforms: true };
  const ids = buildDiscoverCatalog(emptyState, opts).map((it) => it.id).sort();
  assert.deepEqual(ids, Object.keys(registry).map((k) => `${k}-live`).sort());
  assert.equal(buildDiscoverCatalog(emptyState, { ...opts, includeArchived: true }).length, 12);
});

test('#457: app-void is gone from the catalog and Discover, but passive detection stays', () => {
  const bundled = loadBundledRegistry();
  assert.equal(bundled.apps.some((a) => a.id === 'app-void'), false);
  const items = buildDiscoverCatalog(emptyState, { registry: bundled, includeUnsupportedPlatforms: true });
  assert.equal(items.some((it) => it.id === 'app-void' || it.desktopId === 'void'), false);
  assert.ok(DESKTOP_CATALOG.some((e) => e.id === 'void'));
});

test('#456: commented-out ChatGPT text in the manifest does not count', async () => {
  const xml = `<!-- <DisplayName>ChatGPT</DisplayName> -->${manifest('Codex', 'app/Codex.exe')}`;
  const apps = await scanWindows({ files: { [MANIFEST]: xml } });
  assert.equal(apps.get('chatgpt-desktop').installed, false);
});

test('#456: ChatGPT Desktop launches the Application that runs ChatGPT.exe, not the first one', async () => {
  const xml =
    '<Package><Applications><Application Id="Codex" Executable="app/Codex.exe"/>' +
    '<Application Id="ChatGPT" Executable="app\\ChatGPT.exe"/></Applications></Package>';
  const apps = await scanWindows({ files: { [EXE]: '', [MANIFEST]: xml } });
  assert.equal(apps.get('chatgpt-desktop').launchAction.aumid, 'OpenAI.Codex_2p2nqsd0c76g0!ChatGPT');
  assert.equal(apps.get('codex-desktop').launchAction.aumid, 'OpenAI.Codex_2p2nqsd0c76g0!App');
});

test('#457: explicit install by ID still resolves an archived entry', () => {
  const registry = {
    harnesses: [],
    apps: [],
    utilities: [],
    skills: [],
    lsps: [],
    mcps: [{ id: 'mcp-old', name: 'Old MCP', archived: true, install: { label: 'npm i -g old', cmd: 'npm', args: ['i', '-g', 'old'] } }],
  };
  const found = resolveInstallCandidate('mcp-old', {
    ...emptyState,
    registry,
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment: () => true,
  });
  assert.equal(found.target?.id, 'mcp-old');
});

for (const [label, noise] of [
  ['CDATA containing a comment opener', '<Description><![CDATA[<!--]]></Description>'],
  ['a comment that contains a second opener', '<!-- Prefix: <!-->'],
]) {
  test(`#456: ${label} does not hide the ChatGPT Application`, async () => {
    const xml = `<Package>${noise}<Applications><Application Id="App" Executable="bin/ChatGPT.exe"/></Applications><!-- end --></Package>`;
    const apps = await scanWindows({ files: { [MANIFEST]: xml } });
    assert.equal(apps.get('chatgpt-desktop').installed, true);
  });
}

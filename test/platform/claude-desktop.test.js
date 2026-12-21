import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { verifyDesktopAppInstall } from '../../src/cli/app-install.js';
import { DESKTOP_CATALOG, scanDesktopApps } from '../../src/desktop.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { loadBundledRegistry } from '../../src/registry.js';

const claude = DESKTOP_CATALOG.find((app) => app.id === 'claude-desktop');
const exe = String.raw`C:\Apps\AnthropicClaude\claude.exe`;
const entry = { ...claude, exePaths: [exe] };
const registry = { apps: loadBundledRegistry().apps.filter((app) => app.id === 'app-claude-desktop') };
const family = 'Claude_pzs8sxrjxfjjc';
const arm = { Name: 'Claude', PackageFamilyName: family, Architecture: 'Arm64', Version: '2.0.0.0', AppId: 'App' };
const x64 = { ...arm, Architecture: 'X64', Version: '1.0.0.0' };
const other = { ...arm, PackageFamilyName: 'Claude_aaaaaaaaaaaaa' };

function discover(desktopInfo, platform = 'win32', isWsl = false) {
  return buildDiscoverCatalog({ harnesses: [], desktopInfo }, { registry, platform, isWsl, hostProbes: false })
    .find((item) => item.id === 'app-claude-desktop');
}

async function scan(appx, { hostArch = 'arm64', hasExe = false, appxOk = true } = {}) {
  const reg = path.resolve('mock-reg.exe');
  const powershell = path.resolve('mock-powershell.exe');
  const calls = [];
  const result = await scanDesktopApps({
    platform: 'win32', hostArch, catalog: [entry], cliCompanions: false,
    fs: { existsSync: (file) => hasExe && file === exe, statSync: () => ({ isFile: () => true }) },
    readPeArch: () => hostArch,
    resolveWindowsCommand: () => null,
    resolveWindowsPowerShellExe: () => powershell,
    resolveWindowsRegExe: () => reg,
    execCapture: async (cmd, args, { env }) => {
      calls.push(cmd);
      if (cmd === reg) {
        assert.equal(args[0], 'query');
        return { code: 1, stdout: '' };
      }
      assert.equal(cmd, powershell);
      assert.deepEqual(JSON.parse(env.HM_PROBE_APPX_JSON), ['Claude']);
      const exeVersions = hasExe ? { [exe]: '3.0.0' } : {};
      return { code: 0, stdout: JSON.stringify({ appxOk, appx, exeVersions }) };
    },
  });
  assert.deepEqual(calls, appxOk ? [powershell] : [powershell, reg]);
  return result;
}

test('#1329: Discover offers the exact WinGet desktop ID until the post-install scan finds Claude', async () => {
  const target = discover(await scan([]));
  assert.equal(target.defaultInstall.cmd, 'winget');
  assert.deepEqual(target.defaultInstall.args, ['install', '--id', 'Anthropic.Claude', '-e']);
  const result = await scan(arm);
  const check = await verifyDesktopAppInstall(target, async () => result, { platform: 'win32' });
  assert.equal(check.verified, true);
  assert.equal(check.version, arm.Version);
  assert.equal(discover(result), undefined);
});

test('#1329: Claude selects the native MSIX from its own family in either order', async () => {
  for (const packages of [[arm, x64], [x64, arm], [arm, other], [other, arm]]) {
    const { installed } = await scan(packages);
    assert.equal(installed.length, 1);
    assert.equal(installed[0].archStatus, 'native');
    assert.equal(installed[0].version, arm.Version);
    assert.equal(installed[0].launchAction.aumid, family + '!App');
  }
  const native = await scan([x64, arm], { hostArch: 'x64' });
  assert.equal(native.installed[0].arch, 'x64');
  const emulated = await scan([{ ...x64, Name: 'CLAUDE', PackageFamilyName: family.toUpperCase() }]);
  assert.equal(emulated.installed[0].archStatus, 'emulated');
});

test('#1329: unrelated or unconfirmed packages cannot hide Claude Desktop or verify its install', async () => {
  for (const pkg of [other, { ...arm, PackageFamilyName: null }, { ...arm, Name: 'Anthropic.ClaudeCode' }]) {
    const result = await scan([pkg]);
    assert.deepEqual(result.installed, []);
    const target = discover(result);
    assert.ok(target);
    assert.equal((await verifyDesktopAppInstall(target, async () => result)).verified, false);
  }
});

test('#1329: the per-user executable works when AppX is unavailable or another publisher matches by name', async () => {
  assert.ok(claude.exePaths.some((file) => /[\\/]AnthropicClaude[\\/]claude\.exe$/i.test(file)));
  for (const appxOk of [true, false]) {
    const result = await scan(appxOk ? [other] : [], { hasExe: true, appxOk });
    assert.equal(result.installed[0].launchAction.exePath, exe);
    assert.equal(result.installed[0].version, '3.0.0');
    assert.equal(discover(result), undefined);
  }
});

test('#1329: Claude Desktop uses a macOS cask and stays out of Linux and WSL Discover', () => {
  const mac = discover(undefined, 'darwin');
  assert.equal(mac.defaultInstall.cmd, 'brew');
  assert.deepEqual(mac.defaultInstall.args, ['install', '--cask', 'claude']);
  assert.equal(discover(undefined, 'linux'), undefined);
  assert.equal(discover(undefined, 'linux', true), undefined);
});

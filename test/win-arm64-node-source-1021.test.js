import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyNodeManager,
  isProgramFilesNode,
  probeWingetNodePackage,
  resolveNodeRuntime,
} from '../src/node-runtime.js';
import {
  attachCachedNodeUtility,
  buildNodeUtilityAction,
  classifyNodeUtilitySource,
  nodeManagerToUtilitySource,
  refreshNodeUtility,
} from '../src/node-utility.js';
import {
  buildUtilityUninstallAction,
  checkUtilityLatestVersions,
  classifyUtilitySource,
  createWingetUtilityOwnerResolver,
  scanInstalledUtilities,
  scanInstalledUtilitiesAsync,
} from '../src/utilities.js';
import {
  extractValidatedWingetIds,
  isDirectWingetUtilityPath,
  isWindowsMsiUtilityPath,
  refineWingetUtilityOwnershipAsync,
} from '../src/winget-owner.js';
import { IS_WIN } from '../src/platform.js';

const NODE_SPEC = {
  id: 'util-node',
  name: 'Node.js (node / npm / npx)',
  checkCmd: 'node',
  installWin: {
    cmd: 'winget',
    args: ['install', '--id', 'OpenJS.NodeJS.LTS', '-e'],
    label: 'winget install --id OpenJS.NodeJS.LTS -e',
  },
  installMac: {
    cmd: 'brew',
    args: ['install', 'node'],
    label: 'brew install node',
  },
};

const WINGET_NODE_LTS_STDOUT = [
  '\r   - \r   \\ \r   | \r   / \r',
  'Name          Id                Version Available Source',
  '--------------------------------------------------------',
  'Node.js (LTS) OpenJS.NodeJS.LTS 26.12.1 26.15.0   winget',
  '',
].join('\n');

const WINGET_NODE_CURRENT_STDOUT = [
  'Name    Id            Version Available Source',
  '----------------------------------------------',
  'Node.js OpenJS.NodeJS 26.12.1 26.15.0   winget',
  '',
].join('\n');

const WINGET_NOT_FOUND_STDOUT = 'No installed package found matching input criteria.\n';

function writeLtsCache(t, activeVersion = '26.15.0') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1021-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'node-lts.json'),
    JSON.stringify({
      schemaVersion: 1,
      fetchedAt: new Date().toISOString(),
      activeLts: { version: activeVersion, major: Number(activeVersion.split('.')[0]), codename: 'Lithium', date: '2026-12-07' },
      latestByMajor: { 26: activeVersion },
    }),
    { mode: 0o600 }
  );
  return dir;
}

test('#1021: Windows ARM64, x86, non-C, and LocalAppData Programs Node.js paths are recognized safely', () => {
  const validWinPaths = [
    ['C:\\Program Files\\nodejs\\node.exe', {}],
    ['D:\\Program Files\\nodejs\\node.exe', { SystemDrive: 'D:' }],
    ['E:\\CustomPF\\nodejs\\node.exe', { ProgramFiles: 'E:\\CustomPF' }],
  ];
  for (const [execPath, env] of validWinPaths) {
    assert.equal(isProgramFilesNode(execPath, env), true, `isProgramFilesNode must match ${execPath}`);
    assert.equal(isWindowsMsiUtilityPath(execPath, { platform: 'win32', env }), true, `isWindowsMsiUtilityPath must match ${execPath}`);
    const mgr = classifyNodeManager(execPath, { platform: 'win32', env, realpathSync: null, existsSync: () => false });
    assert.equal(mgr.id, 'official', `classifyNodeManager must classify ${execPath} as official`);
    const wgMgr = classifyNodeManager(execPath, {
      platform: 'win32',
      env,
      realpathSync: null,
      existsSync: () => false,
      wingetPackageId: 'OpenJS.NodeJS.LTS',
    });
    assert.deepEqual([wgMgr.id, wgMgr.packageName], ['winget', 'OpenJS.NodeJS.LTS']);
  }

  // Secondary architecture Program Files roots (including WOW64 ProgramFiles when ProgramW6432 is native)
  // classify as official installer without claiming primary native WinGet ownership
  for (const [execPath, env] of [
    ['C:\\Program Files (Arm)\\nodejs\\node.exe', {}],
    ['C:\\Program Files (x86)\\nodejs\\node.exe', {}],
    ['C:\\Program Files (x86)\\nodejs\\node.exe', { ProgramFiles: 'C:\\Program Files (x86)', ProgramW6432: 'C:\\Program Files' }],
    ['E:\\CustomArm\\nodejs\\node.exe', { 'ProgramFiles(Arm)': 'E:\\CustomArm' }],
  ]) {
    assert.equal(isProgramFilesNode(execPath, env), false, `secondary arch root must not trigger primary WinGet probe: ${execPath}`);
    const mgr = classifyNodeManager(execPath, {
      platform: 'win32',
      env,
      realpathSync: null,
      existsSync: () => false,
      wingetPackageId: 'OpenJS.NodeJS.LTS',
    });
    assert.equal(mgr.id, 'official', `secondary arch root must classify as official, not cross-arch winget: ${execPath}`);
  }

  // Machine-scope, user-scope, and redirected-folder direct WinGet paths classify directly as winget
  assert.equal(isDirectWingetUtilityPath('D:\\ProfileData\\Microsoft\\WinGet\\Links\\gh.exe'), true);
  assert.equal(isDirectWingetUtilityPath('E:\\Apps\\WinGet\\Links\\gh.exe'), true);
  for (const [p, expectedPkg] of [
    ['C:\\Program Files\\WinGet\\Packages\\OpenJS.NodeJS.LTS_Microsoft.Winget.Source_8wekyb3d8bbwe\\node.exe', 'OpenJS.NodeJS.LTS'],
    ['C:\\Program Files (Arm)\\WinGet\\Packages\\OpenJS.NodeJS_Microsoft.Winget.Source_8wekyb3d8bbwe\\node.exe', 'OpenJS.NodeJS'],
    ['C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS.LTS_1\\node.exe', 'OpenJS.NodeJS.LTS'],
  ]) {
    assert.equal(isDirectWingetUtilityPath(p), true, `isDirectWingetUtilityPath must match ${p}`);
    const mgr = classifyNodeManager(p, { platform: 'win32', env: {}, homedir: 'C:\\Users\\dev', realpathSync: null, existsSync: () => false });
    assert.deepEqual([mgr.id, mgr.packageName], ['winget', expectedPkg]);
  }

  // Copied/archived directory mimicking WinGet\Packages outside actual install roots must NOT classify as winget for Node.js
  const archivedFake = 'D:\\archive\\Program Files\\WinGet\\Packages\\OpenJS.NodeJS.LTS_copy\\node.exe';
  assert.equal(
    classifyNodeManager(archivedFake, { platform: 'win32', env: {}, homedir: 'C:\\Users\\dev', realpathSync: null, existsSync: () => false }).id,
    'unknown'
  );
  assert.equal(
    classifyUtilitySource(archivedFake, 'D:\\archive\\Program Files\\WinGet\\Packages\\OpenJS.NodeJS.LTS_copy', true, null, {
      platform: 'win32',
      env: {},
      homeDir: 'C:\\Users\\dev',
      utilityId: 'util-node',
    }),
    'PATH'
  );
  assert.equal(
    buildUtilityUninstallAction(NODE_SPEC, 'winget', { platform: 'win32', activePath: archivedFake }),
    null
  );
  // Redirected ProgramFiles WinGet\Packages remains recognized for non-Node utilities
  assert.equal(isDirectWingetUtilityPath('D:\\Apps\\Program Files\\WinGet\\Packages\\GitHub.cli_1\\gh.exe'), true);

  // Security / negative cases: mismatched drive/user/explicit roots, prefix collisions, traversal, node_modules, UNC, arbitrary paths
  const invalidPaths = [
    ['D:\\Program Files\\nodejs\\node.exe', { ProgramFiles: 'C:\\Program Files' }],
    ['E:\\Program Files\\nodejs\\node.exe', { ProgramFiles: 'E:\\Apps' }],
    ['C:\\Users\\dev\\AppData\\Local\\Programs\\nodejs\\node.exe', { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' }],
    ['C:\\Users\\other\\AppData\\Local\\Programs\\nodejs\\node.exe', { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' }],
    ['C:\\Program Files-Evil\\nodejs\\node.exe', {}],
    ['C:\\Program Files\\nodejs-fake\\node.exe', {}],
    ['C:\\Program Files\\nodejs\\..\\evil\\node.exe', {}],
    ['C:\\Program Files\\nodejs\\tools\\node.exe', {}],
    ['C:\\Program Files\\nodejs\\node_modules\\.bin\\node.exe', {}],
    ['\\\\fileserver\\share\\Program Files\\nodejs\\node.exe', {}],
    ['C:\\Tools\\node.exe', {}],
  ];
  for (const [p, env] of invalidPaths) {
    assert.equal(isProgramFilesNode(p, env), false, `isProgramFilesNode must reject ${p}`);
    assert.equal(
      classifyNodeManager(p, { platform: 'win32', env, realpathSync: null, existsSync: () => false }).id,
      'unknown',
      `classifyNodeManager must keep ${p} unknown`
    );
  }

  // Machine-wide x64 Chocolatey marker does not claim a separate Program Files (x86) copy
  assert.equal(
    classifyNodeManager('C:\\Program Files (x86)\\nodejs\\node.exe', {
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
      realpathSync: null,
      existsSync: (p) => p.toLowerCase() === 'c:\\programdata\\chocolatey\\lib\\nodejs-lts',
    }).id,
    'official'
  );

  // Symlink in /usr/local/bin pointing to an apt-owned /usr/bin/node preserves apt ownership,
  // and symlink in /usr/bin pointing to an /opt archive preserves archive ownership
  const symlinkedApt = classifyNodeManager('/usr/local/bin/node', {
    platform: 'linux',
    env: {},
    realpathSync: () => '/usr/bin/node',
    osPkgResolver: { resolve: () => ({ manager: 'apt', packageName: 'nodejs' }) },
  });
  assert.deepEqual([symlinkedApt.id, symlinkedApt.packageName], ['apt', 'nodejs']);
  const symlinkedOfficial = classifyNodeManager('/usr/bin/node', {
    platform: 'darwin',
    env: {},
    realpathSync: () => '/usr/local/bin/node',
  });
  assert.equal(symlinkedOfficial.id, 'official');
  const symlinkedVersionedDistro = classifyNodeManager('/usr/bin/node', {
    platform: 'linux',
    env: {},
    realpathSync: () => '/usr/bin/node22',
    osPkgResolver: { resolve: () => ({ manager: 'dnf', packageName: 'nodejs22' }) },
  });
  assert.deepEqual([symlinkedVersionedDistro.id, symlinkedVersionedDistro.packageName], ['dnf', 'nodejs22']);
  const symlinkedArchive = classifyNodeManager('/usr/bin/node', {
    platform: 'linux',
    env: {},
    realpathSync: () => '/opt/node-v26/bin/node',
  });
  assert.deepEqual([symlinkedArchive.id, symlinkedArchive.installStyle], ['official', 'archive']);

  // WinGet uninstall for util-node targets the exact detected channel, rejects conflicting cached IDs, and withholds when ambiguous
  assert.deepEqual(
    buildUtilityUninstallAction(NODE_SPEC, 'winget', {
      platform: 'win32',
      env: {},
      activePath: 'C:\\Program Files (Arm)\\WinGet\\Packages\\OpenJS.NodeJS_Microsoft.Winget.Source_8wekyb3d8bbwe\\node.exe',
    }),
    { cmd: 'winget', args: ['uninstall', '--id', 'OpenJS.NodeJS', '-e'], label: 'winget uninstall --id OpenJS.NodeJS -e' }
  );
  assert.deepEqual(
    buildUtilityUninstallAction(NODE_SPEC, 'winget', {
      platform: 'win32',
      env: {},
      activePath: 'C:\\Program Files (Arm)\\WinGet\\Packages\\OpenJS.NodeJS.LTS_Microsoft.Winget.Source_8wekyb3d8bbwe\\node.exe',
    }),
    { cmd: 'winget', args: ['uninstall', '--id', 'OpenJS.NodeJS.LTS', '-e'], label: 'winget uninstall --id OpenJS.NodeJS.LTS -e' }
  );
  assert.equal(
    buildUtilityUninstallAction({ ...NODE_SPEC, wingetPackageId: 'OpenJS.NodeJS.LTS' }, 'winget', {
      platform: 'win32',
      env: {},
      activePath: 'C:\\Program Files (Arm)\\WinGet\\Packages\\OpenJS.NodeJS_Microsoft.Winget.Source_8wekyb3d8bbwe\\node.exe',
    }),
    null,
    'conflicting cached LTS ID vs Current package path must withhold uninstall'
  );
  assert.equal(
    buildUtilityUninstallAction({ ...NODE_SPEC, wingetPackageId: 'OpenJS.NodeJS.LTS' }, 'winget', {
      platform: 'win32',
      env: {},
      homeDir: 'C:\\Users\\dev',
      activePath: 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\node.exe',
    }),
    null,
    'ambiguous WinGet link path must withhold uninstall even if cached wingetPackageId exists'
  );
  // Resolvable WinGet link pointing into an OpenJS package dir yields the target's exact channel
  assert.deepEqual(
    buildUtilityUninstallAction(NODE_SPEC, 'winget', {
      platform: 'win32',
      env: {},
      homeDir: 'C:\\Users\\dev',
      activePath: 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\node.exe',
      realpathSync: () => 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS_1\\node.exe',
    }),
    { cmd: 'winget', args: ['uninstall', '--id', 'OpenJS.NodeJS', '-e'], label: 'winget uninstall --id OpenJS.NodeJS -e' }
  );
  // Conflicting channel between symlink dir and resolved target must withhold packageName and uninstall
  const conflictingWinGet = classifyNodeManager(
    'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS.LTS_1\\node.exe',
    {
      platform: 'win32',
      env: {},
      homedir: 'C:\\Users\\dev',
      realpathSync: () => 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS_1\\node.exe',
      existsSync: () => false,
    }
  );
  assert.deepEqual([conflictingWinGet.id, conflictingWinGet.packageName], ['winget', null]);
  assert.equal(
    buildUtilityUninstallAction(NODE_SPEC, 'winget', {
      platform: 'win32',
      env: {},
      homeDir: 'C:\\Users\\dev',
      activePath: 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS.LTS_1\\node.exe',
      realpathSync: () => 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS_1\\node.exe',
    }),
    null
  );
  // Symlink inside OpenJS package directory pointing to a standalone Node elsewhere must NOT claim that package for uninstall
  const escapedWinGet = classifyNodeManager(
    'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS_1\\node.exe',
    {
      platform: 'win32',
      env: {},
      homedir: 'C:\\Users\\dev',
      realpathSync: () => 'C:\\Tools\\node.exe',
      existsSync: () => false,
    }
  );
  assert.equal(escapedWinGet.id, 'unknown');
  assert.equal(
    buildUtilityUninstallAction(NODE_SPEC, 'winget', {
      platform: 'win32',
      env: {},
      homeDir: 'C:\\Users\\dev',
      activePath: 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS_1\\node.exe',
      realpathSync: () => 'C:\\Tools\\node.exe',
    }),
    null
  );

  // Coexisting x86 MSI copy prevents claiming primary Program Files\nodejs as WinGet LTS even when env omits ProgramFiles(x86)
  assert.equal(
    classifyNodeManager('C:\\Program Files\\nodejs\\node.exe', {
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files' },
      wingetPackageId: 'OpenJS.NodeJS.LTS',
      realpathSync: null,
      existsSync: (p) => p.toLowerCase() === 'c:\\program files (x86)\\nodejs\\node.exe',
    }).id,
    'official'
  );

  // MSI Program Files path withholds automated uninstall so WinGet never removes a different copy
  assert.equal(
    buildUtilityUninstallAction({ ...NODE_SPEC, wingetPackageId: 'OpenJS.NodeJS.LTS' }, 'winget', {
      platform: 'win32',
      env: {},
      activePath: 'C:\\Program Files\\nodejs\\node.exe',
    }),
    null
  );
});

test('#1021: classifyUtilitySource classifies Windows ARM64 Node.js as winget, official installer, or owning manager instead of PATH', () => {
  assert.deepEqual(extractValidatedWingetIds(NODE_SPEC), ['OpenJS.NodeJS.LTS', 'OpenJS.NodeJS']);
  assert.deepEqual(
    extractValidatedWingetIds({
      id: 'util-gh',
      installWin: { cmd: 'winget', args: ['install', '--id', 'GitHub.cli', '-e'] },
    }),
    ['GitHub.cli']
  );

  const pfArm = 'C:\\Program Files (Arm)\\nodejs\\node.exe';
  const pf = 'C:\\Program Files\\nodejs\\node.exe';
  const winIso = { platform: 'win32', env: {}, realpathSync: null, existsSync: () => false };

  // WinGet LTS owner on primary native Program Files root
  const ltsCalls = [];
  const ltsResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    runner: (_cmd, args) => {
      ltsCalls.push(args);
      return args[2] === 'OpenJS.NodeJS.LTS'
        ? { ok: true, stdout: WINGET_NODE_LTS_STDOUT, stderr: '', timedOut: false, error: null }
        : { ok: false, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '', timedOut: false, error: null };
    },
  });
  assert.equal(
    classifyUtilitySource(pf, 'C:\\Program Files\\nodejs', true, null, {
      ...winIso,
      utilityId: 'util-node',
      wingetIds: extractValidatedWingetIds(NODE_SPEC),
      wingetOwnerResolver: ltsResolver,
    }),
    'winget'
  );
  assert.deepEqual(ltsCalls, [
    ['list', '--id', 'OpenJS.NodeJS.LTS', '-e', '--disable-interactivity'],
    ['list', '--id', 'OpenJS.NodeJS', '-e', '--disable-interactivity'],
  ]);

  // Secondary arch Program Files (Arm)/(x86) classifies as official installer without claiming primary WinGet LTS
  assert.equal(
    classifyUtilitySource(pfArm, 'C:\\Program Files (Arm)\\nodejs', true, null, {
      ...winIso,
      utilityId: 'util-node',
      wingetIds: extractValidatedWingetIds(NODE_SPEC),
      wingetOwnerResolver: ltsResolver,
    }),
    'official installer'
  );

  // Incomplete second channel probe (e.g. Current times out) must withhold WinGet ownership
  const partialTimeoutResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    runner: (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS.LTS'
        ? { ok: true, stdout: WINGET_NODE_LTS_STDOUT, stderr: '', timedOut: false, error: null }
        : { ok: false, stdout: '', stderr: '', timedOut: true, error: 'ETIMEDOUT' },
  });
  assert.equal(
    classifyUtilitySource(pf, 'C:\\Program Files\\nodejs', true, null, {
      ...winIso,
      utilityId: 'util-node',
      wingetIds: extractValidatedWingetIds(NODE_SPEC),
      wingetOwnerResolver: partialTimeoutResolver,
    }),
    'official installer'
  );

  // Coexisting OpenJS.NodeJS.LTS and OpenJS.NodeJS is ambiguous -> falls back to official installer
  const bothResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    runner: (_cmd, args) => ({
      ok: true,
      stdout: args[2] === 'OpenJS.NodeJS.LTS' ? WINGET_NODE_LTS_STDOUT : WINGET_NODE_CURRENT_STDOUT,
      stderr: '',
      timedOut: false,
      error: null,
    }),
  });
  assert.equal(
    classifyUtilitySource(pf, 'C:\\Program Files\\nodejs', true, null, {
      ...winIso,
      utilityId: 'util-node',
      wingetIds: extractValidatedWingetIds(NODE_SPEC),
      wingetOwnerResolver: bothResolver,
    }),
    'official installer'
  );

  // WinGet Current-channel owner (OpenJS.NodeJS)
  const curCalls = [];
  const curResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    runner: (_cmd, args) => {
      curCalls.push(args);
      return args[2] === 'OpenJS.NodeJS'
        ? { ok: true, stdout: WINGET_NODE_CURRENT_STDOUT, stderr: '', timedOut: false, error: null }
        : { ok: false, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '', timedOut: false, error: null };
    },
  });
  assert.equal(
    classifyUtilitySource(pf, 'C:\\Program Files\\nodejs', true, null, {
      ...winIso,
      utilityId: 'util-node',
      wingetIds: extractValidatedWingetIds(NODE_SPEC),
      wingetOwnerResolver: curResolver,
    }),
    'winget'
  );
  assert.deepEqual(curCalls, [
    ['list', '--id', 'OpenJS.NodeJS.LTS', '-e', '--disable-interactivity'],
    ['list', '--id', 'OpenJS.NodeJS', '-e', '--disable-interactivity'],
  ]);

  // Official nodejs.org MSI installer (WinGet reports neither package)
  const noneResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    runner: () => ({ ok: false, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '', timedOut: false, error: null }),
  });
  assert.equal(
    classifyUtilitySource(pf, 'C:\\Program Files\\nodejs', true, null, {
      ...winIso,
      utilityId: 'util-node',
      wingetIds: extractValidatedWingetIds(NODE_SPEC),
      wingetOwnerResolver: noneResolver,
    }),
    'official installer'
  );

  // Offline / cacheOnly never spawns winget and still classifies Program Files Node.js as official installer
  let offlineSpawns = 0;
  const offlineResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    offline: true,
    runner: () => {
      offlineSpawns += 1;
      return { ok: true, stdout: WINGET_NODE_LTS_STDOUT, stderr: '', timedOut: false, error: null };
    },
  });
  assert.equal(
    classifyUtilitySource(pf, 'C:\\Program Files\\nodejs', true, null, {
      ...winIso,
      utilityId: 'util-node',
      wingetIds: extractValidatedWingetIds(NODE_SPEC),
      wingetOwnerResolver: offlineResolver,
    }),
    'official installer'
  );
  assert.equal(offlineSpawns, 0);

  // nvm-windows and Chocolatey take precedence over WinGet without spawning winget
  let skippedSpawns = 0;
  const guardResolver = {
    isOwned() {
      skippedSpawns += 1;
      return true;
    },
  };
  assert.equal(
    classifyUtilitySource(pf, 'C:\\Program Files\\nodejs', true, null, {
      ...winIso,
      utilityId: 'util-node',
      env: { NVM_SYMLINK: 'C:\\Program Files\\nodejs' },
      wingetIds: extractValidatedWingetIds(NODE_SPEC),
      wingetOwnerResolver: guardResolver,
    }),
    'nvm-windows'
  );
  assert.equal(
    classifyUtilitySource(pf, 'C:\\Program Files\\nodejs', true, null, {
      ...winIso,
      utilityId: 'util-node',
      existsSync: (p) => p.toLowerCase() === 'c:\\programdata\\chocolatey\\lib\\nodejs-lts',
      wingetIds: extractValidatedWingetIds(NODE_SPEC),
      wingetOwnerResolver: guardResolver,
    }),
    'choco'
  );
  assert.equal(skippedSpawns, 0, 'nvm-windows and choco must not trigger WinGet probes');

  // Version managers & shims across Windows, macOS, Linux/WSL
  assert.equal(
    classifyUtilitySource('C:\\Users\\dev\\AppData\\Local\\Volta\\bin\\node.exe', 'C:\\Users\\dev\\AppData\\Local\\Volta\\bin', true, null, {
      platform: 'win32',
      homeDir: 'C:\\Users\\dev',
    }),
    'volta'
  );
  assert.equal(
    classifyUtilitySource('C:\\Users\\dev\\AppData\\Local\\mise\\shims\\node.exe', 'C:\\Users\\dev\\AppData\\Local\\mise\\shims', true, null, {
      platform: 'win32',
      homeDir: 'C:\\Users\\dev',
    }),
    'mise'
  );
  assert.equal(
    classifyUtilitySource('C:\\Users\\dev\\scoop\\apps\\nodejs-lts\\current\\node.exe', 'C:\\Users\\dev\\scoop\\apps\\nodejs-lts\\current', true, null, {
      platform: 'win32',
      homeDir: 'C:\\Users\\dev',
    }),
    'scoop'
  );
  assert.equal(
    classifyUtilitySource('C:\\Users\\dev\\.pi\\agent\\bin\\node.exe', 'C:\\Users\\dev\\.pi\\agent\\bin', true, null, {
      platform: 'win32',
      homeDir: 'C:\\Users\\dev',
    }),
    'bundled (Pi)'
  );
  assert.equal(
    classifyUtilitySource('/usr/local/bin/node', '/usr/local/bin', true, null, {
      platform: 'darwin',
      realpathSync: (p) => p,
    }),
    'official installer'
  );
  assert.equal(
    classifyUtilitySource('/home/dev/.nvm/versions/node/v26.12.1/bin/node', '/home/dev/.nvm/versions/node/v26.12.1/bin', true, null, {
      platform: 'linux',
      homeDir: '/home/dev',
      realpathSync: (p) => p,
    }),
    'nvm'
  );
  assert.equal(
    classifyUtilitySource('/home/dev/.asdf/shims/node', '/home/dev/.asdf/shims', true, null, {
      platform: 'linux',
      homeDir: '/home/dev',
      realpathSync: (p) => p,
    }),
    'asdf'
  );
  assert.equal(
    classifyUtilitySource('/usr/bin/node', '/usr/bin', true, null, {
      platform: 'linux',
      realpathSync: (p) => p,
      osPkgResolver: { resolve: () => ({ manager: 'apt', packageName: 'nodejs' }) },
    }),
    'apt'
  );
  // Truly custom path (even one mimicking WinGet\Links outside actual WinGet roots) stays generic PATH
  assert.equal(
    classifyUtilitySource('C:\\Tools\\node.exe', 'C:\\Tools', true, null, {
      platform: 'win32',
      utilityId: 'util-node',
    }),
    'PATH'
  );
  assert.equal(
    classifyUtilitySource('C:\\Tools\\WinGet\\Links\\node.exe', 'C:\\Tools\\WinGet\\Links', true, null, {
      platform: 'win32',
      env: {},
      homeDir: 'C:\\Users\\dev',
      utilityId: 'util-node',
    }),
    'PATH'
  );
  assert.equal(classifyNodeUtilitySource('/opt/custom/bin/node', { platform: 'linux', realpathSync: null }), null);
  assert.equal(nodeManagerToUtilitySource('unknown'), null);
});

test('#1021: sync and async scans preserve WinGet LTS, WinGet Current, and official installer ownership for util-node', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1021-scan-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const cacheDir = writeLtsCache(t, '26.15.0');

  const pfDir = path.join(tmpRoot, 'Program Files');
  const nodeDir = path.join(pfDir, 'nodejs');
  fs.mkdirSync(nodeDir, { recursive: true });
  const nodeExe = path.join(nodeDir, IS_WIN ? 'node.cmd' : 'node');
  fs.writeFileSync(
    nodeExe,
    IS_WIN ? '@echo off\r\necho v26.12.1\r\n' : '#!/bin/sh\necho "v26.12.1"\n',
    { encoding: 'utf8', mode: 0o755 }
  );

  const registry = { utilities: [NODE_SPEC] };
  const emptyChocoDir = path.join(tmpRoot, 'choco-empty');
  fs.mkdirSync(emptyChocoDir, { recursive: true });
  const env = {
    ProgramFiles: pfDir,
    ChocolateyInstall: emptyChocoDir,
    HOME: tmpRoot,
    USERPROFILE: tmpRoot,
    ...(IS_WIN && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(IS_WIN && process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
  };

  const scenarios = [
    {
      label: 'WinGet OpenJS.NodeJS.LTS',
      response: (id) => (id === 'OpenJS.NodeJS.LTS' ? { ok: true, stdout: WINGET_NODE_LTS_STDOUT, stderr: '' } : { ok: false, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' }),
      expectedSource: 'winget',
      expectedManager: 'winget',
      expectedPkg: 'OpenJS.NodeJS.LTS',
      expectedActionArgs: ['upgrade', '--id', 'OpenJS.NodeJS.LTS', '-e'],
    },
    {
      label: 'WinGet OpenJS.NodeJS (Current)',
      response: (id) => (id === 'OpenJS.NodeJS' ? { ok: true, stdout: WINGET_NODE_CURRENT_STDOUT, stderr: '' } : { ok: false, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' }),
      expectedSource: 'winget',
      expectedManager: 'winget',
      expectedPkg: 'OpenJS.NodeJS',
      expectedActionArgs: null,
      expectedGuidanceRe: /winget uninstall --id OpenJS\.NodeJS -e/,
    },
    {
      label: 'Official MSI installer (not in WinGet)',
      response: () => ({ ok: false, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' }),
      expectedSource: 'official installer',
      expectedManager: 'official',
      expectedPkg: undefined,
      expectedActionArgs: null,
      expectedGuidanceRe: /winget upgrade --id OpenJS\.NodeJS\.LTS -e/,
    },
  ];

  for (const sc of scenarios) {
    const syncList = scanInstalledUtilities({
      registry,
      platform: 'win32',
      pathEnv: nodeDir,
      homeDir: tmpRoot,
      env,
      cacheDir,
      probeVersions: false,
      skipCacheWrite: true,
      wingetProbeRunner: (_cmd, args) => ({ ...sc.response(args[2]), timedOut: false, error: null }),
    });
    const asyncList = await scanInstalledUtilitiesAsync({
      registry,
      platform: 'win32',
      pathEnv: nodeDir,
      homeDir: tmpRoot,
      env,
      cacheDir,
      probeVersions: true,
      useVersionCache: false,
      skipCacheWrite: true,
      wingetRunCapture: async (_cmd, args) => sc.response(args[2]),
    });

    for (const [mode, list] of [
      ['sync', syncList],
      ['async', asyncList],
    ]) {
      const row = list.find((u) => u.id === 'util-node');
      assert.ok(row, `${sc.label} (${mode}): util-node row present`);
      if (mode === 'sync') {
        row.version = '26.12.1';
        attachCachedNodeUtility(row, { platform: 'win32', homeDir: tmpRoot, env, cacheDir, realpathSync: null, existsSync: () => false });
      } else {
        assert.equal(row.version, '26.12.1', `${sc.label} (async): probed version`);
      }
      assert.equal(row.source, sc.expectedSource, `${sc.label} (${mode}): source`);
      assert.equal(row.nodeRuntime?.managerId, sc.expectedManager, `${sc.label} (${mode}): managerId`);
      assert.equal(row.wingetPackageId, sc.expectedPkg, `${sc.label} (${mode}): wingetPackageId`);
      assert.deepEqual(row.updateAction?.args ?? null, sc.expectedActionArgs, `${sc.label} (${mode}): updateAction`);
      if (sc.expectedGuidanceRe) {
        assert.match(row.updateGuidance || '', sc.expectedGuidanceRe, `${sc.label} (${mode}): guidance`);
      }
    }
  }
});

test('#1021: refineWingetUtilityOwnershipAsync and refreshNodeUtility upgrade official installer/PATH rows to winget and handle ANSI output', async (t) => {
  const cacheDir = writeLtsCache(t, '26.15.0');
  const stubLts = {
    status: 'cached',
    fetchedAt: new Date().toISOString(),
    activeLts: { version: '26.15.0', major: 26, codename: 'Lithium', date: '2026-12-07' },
    latestByMajor: { 26: '26.15.0' },
  };

  // ANSI-colored + case-variant output in probeWingetNodePackage
  const ansiCalls = [];
  const detectedId = await probeWingetNodePackage({
    runCapture: async (_cmd, args) => {
      ansiCalls.push(args);
      if (args[2] === 'OpenJS.NodeJS.LTS') {
        return { ok: true, stdout: '\x1b[32mopenjs.nodejs.lts\x1b[0m 26.12.1 26.15.0 winget\n' };
      }
      return { ok: false, stdout: WINGET_NOT_FOUND_STDOUT };
    },
  });
  assert.equal(detectedId, 'OpenJS.NodeJS.LTS');
  assert.ok(ansiCalls.every((a) => !a.some((tok) => /accept/i.test(tok))), 'never accepts WinGet agreements');

  // refineWingetUtilityOwnershipAsync upgrades an 'official installer' row for util-node to 'winget'
  const rows = [
    {
      id: 'util-node',
      installed: true,
      version: '26.12.1',
      activePath: 'C:\\Program Files\\nodejs\\node.exe',
      activeDir: 'C:\\Program Files\\nodejs',
      source: 'official installer',
      nodeRuntime: { managerId: 'official', managerLabel: 'official installer' },
    },
  ];
  await refineWingetUtilityOwnershipAsync(rows, [NODE_SPEC], {
    platform: 'win32',
    env: {},
    runCapture: async (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS'
        ? { ok: true, stdout: WINGET_NODE_CURRENT_STDOUT, stderr: '' }
        : { ok: false, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '' },
  });
  assert.equal(rows[0].source, 'winget');
  assert.equal(rows[0].wingetPackageId, 'OpenJS.NodeJS');
  // Current-channel OpenJS.NodeJS must not receive an unattended LTS upgrade action
  assert.equal(rows[0].updateAction, undefined);

  // Non-zero source failure on Current query ("Failed when opening source") is inconclusive -> must withhold WinGet LTS
  const sourceErrorResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    runner: (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS.LTS'
        ? { ok: true, stdout: WINGET_NODE_LTS_STDOUT, stderr: '', timedOut: false, error: null }
        : { ok: false, stdout: 'Failed when opening source(s); try the source reset command.', stderr: '', timedOut: false, error: null },
  });
  assert.equal(
    classifyUtilitySource('C:\\Program Files\\nodejs\\node.exe', 'C:\\Program Files\\nodejs', true, null, {
      platform: 'win32',
      env: {},
      realpathSync: null,
      existsSync: () => false,
      utilityId: 'util-node',
      wingetIds: extractValidatedWingetIds(NODE_SPEC),
      wingetOwnerResolver: sourceErrorResolver,
    }),
    'official installer'
  );
  assert.equal(
    await probeWingetNodePackage({
      runCapture: async (_cmd, args) =>
        args[2] === 'OpenJS.NodeJS.LTS'
          ? { ok: true, stdout: WINGET_NODE_LTS_STDOUT }
          : { ok: false, stdout: 'Failed when opening source(s).' },
    }),
    null
  );

  // Localized non-English Windows no-applications-found exit code (-1978335212 / 0x8A150014) confirms absence
  assert.equal(
    await probeWingetNodePackage({
      runCapture: async (_cmd, args) =>
        args[2] === 'OpenJS.NodeJS.LTS'
          ? { ok: true, code: 0, stdout: WINGET_NODE_LTS_STDOUT }
          : { ok: false, code: -1978335212, stdout: 'Es wurde kein installiertes Paket gefunden.\n' },
    }),
    'OpenJS.NodeJS.LTS'
  );

  // Truncated or unparseable WinGet stdout (ok: true with unreadable output or error after header) is inconclusive
  assert.equal(
    await probeWingetNodePackage({
      runCapture: async (_cmd, args) =>
        args[2] === 'OpenJS.NodeJS.LTS'
          ? { ok: true, code: 0, stdout: WINGET_NODE_LTS_STDOUT }
          : { ok: true, code: 0, stdout: 'truncated output', truncated: true },
    }),
    null
  );
  assert.equal(
    await probeWingetNodePackage({
      runCapture: async (_cmd, args) =>
        args[2] === 'OpenJS.NodeJS.LTS'
          ? { ok: true, code: 0, stdout: WINGET_NODE_LTS_STDOUT }
          : { ok: false, stdout: 'Name Id Version\nError: source failed\n', stderr: '' },
    }),
    null
  );

  // Ellipsis-truncated package ID or empty stdout without explicit not-found proof is inconclusive
  assert.equal(
    await probeWingetNodePackage({
      runCapture: async (_cmd, args) =>
        args[2] === 'OpenJS.NodeJS.LTS'
          ? { ok: true, code: 0, stdout: WINGET_NODE_LTS_STDOUT }
          : { ok: true, code: 0, stdout: 'Name Id Version\nNode.js OpenJS.NodeJ… 26.12.1\n' },
    }),
    null
  );
  assert.equal(
    await probeWingetNodePackage({
      runCapture: async (_cmd, args) =>
        args[2] === 'OpenJS.NodeJS.LTS'
          ? { ok: true, code: 0, stdout: WINGET_NODE_LTS_STDOUT }
          : { ok: true, code: 0, stdout: '' },
    }),
    null
  );

  // Moving from a portable WinGet LTS install to Program Files MSI does NOT transfer cached portable WinGet ID
  const portableToMsi = {
    id: 'util-node',
    installed: true,
    inPath: true,
    version: '26.12.1',
    activePath: 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS.LTS_1\\node.exe',
    source: 'winget',
  };
  attachCachedNodeUtility(portableToMsi, {
    platform: 'win32',
    env: {},
    homeDir: 'C:\\Users\\dev',
    cacheDir,
    realpathSync: null,
    existsSync: () => false,
  });
  assert.equal(portableToMsi.wingetPackageId, 'OpenJS.NodeJS.LTS');
  portableToMsi.activePath = 'C:\\Program Files\\nodejs\\node.exe';
  let transferredProbes = 0;
  await refreshNodeUtility(portableToMsi, {
    platform: 'win32',
    env: {},
    homeDir: 'C:\\Users\\dev',
    cacheDir,
    ltsInfo: stubLts,
    realpathSync: null,
    existsSync: () => false,
    runCapture: async () => {
      transferredProbes += 1;
      return { ok: false, stdout: WINGET_NOT_FOUND_STDOUT };
    },
  });
  assert.equal(transferredProbes, 2, 'path change from portable WinGet to MSI must re-probe WinGet');
  assert.equal(portableToMsi.source, 'official installer');
  assert.equal(portableToMsi.wingetPackageId, undefined);
  assert.equal(portableToMsi.updateAction, null);

  // Redirecting a symlink target from nvm to an unmanaged binary clears stale 'nvm' source
  let targetNow = '/home/dev/.nvm/versions/node/v26.12.1/bin/node';
  const redirectedSymlink = {
    id: 'util-node',
    installed: true,
    inPath: true,
    version: '26.12.1',
    activePath: '/home/dev/bin/node',
    source: 'nvm',
  };
  attachCachedNodeUtility(redirectedSymlink, {
    platform: 'linux',
    env: {},
    homeDir: '/home/dev',
    cacheDir,
    realpathSync: () => targetNow,
    existsSync: () => false,
  });
  assert.equal(redirectedSymlink.source, 'nvm');
  targetNow = '/opt/custom/bin/node';
  await refreshNodeUtility(redirectedSymlink, {
    platform: 'linux',
    env: {},
    homeDir: '/home/dev',
    cacheDir,
    ltsInfo: stubLts,
    realpathSync: () => targetNow,
    existsSync: () => false,
  });
  assert.equal(redirectedSymlink.source, 'PATH');
  assert.equal(redirectedSymlink.nodeRuntime.managerId, 'unknown');

  // Switching activePath from Homebrew Node to an unmanaged path resets stale 'brew' source to 'PATH'
  const brewRow = {
    id: 'util-node',
    installed: true,
    inPath: true,
    version: '26.12.1',
    activePath: '/opt/homebrew/bin/node',
    source: 'brew',
  };
  attachCachedNodeUtility(brewRow, {
    platform: 'darwin',
    env: {},
    homeDir: '/Users/dev',
    cacheDir,
    realpathSync: () => '/opt/homebrew/Cellar/node@26/26.12.1/bin/node',
    existsSync: () => false,
  });
  assert.equal(brewRow.source, 'brew');
  brewRow.activePath = '/opt/custom/bin/node';
  await refreshNodeUtility(brewRow, {
    platform: 'darwin',
    env: {},
    homeDir: '/Users/dev',
    cacheDir,
    ltsInfo: stubLts,
    realpathSync: null,
    existsSync: () => false,
  });
  assert.equal(brewRow.source, 'PATH');
  assert.equal(brewRow.nodeRuntime.managerId, 'unknown');

  // attachCachedNodeUtility preserves intermediate-symlink ownership (e.g. snap) instead of clobbering to PATH
  const snapRow = {
    id: 'util-node',
    installed: true,
    version: '26.12.1',
    activePath: '/home/dev/.local/bin/node',
    source: 'snap',
  };
  attachCachedNodeUtility(snapRow, {
    platform: 'linux',
    env: {},
    homeDir: '/home/dev',
    cacheDir,
    realpathSync: () => '/usr/bin/snap',
    existsSync: () => false,
  });
  assert.equal(snapRow.source, 'snap');

  // Incomplete async probe (Current timed out) must NOT claim LTS
  const partialRows = [
    {
      id: 'util-node',
      installed: true,
      version: '26.12.1',
      activePath: 'C:\\Program Files\\nodejs\\node.exe',
      activeDir: 'C:\\Program Files\\nodejs',
      source: 'official installer',
      nodeRuntime: { managerId: 'official', managerLabel: 'official installer' },
    },
  ];
  await refineWingetUtilityOwnershipAsync(partialRows, [NODE_SPEC], {
    platform: 'win32',
    env: {},
    runCapture: async (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS.LTS'
        ? { ok: true, stdout: WINGET_NODE_LTS_STDOUT, stderr: '' }
        : { ok: false, stdout: '', stderr: '', timedOut: true },
  });
  assert.equal(partialRows[0].source, 'official installer');
  assert.equal(partialRows[0].wingetPackageId, undefined);

  // refreshNodeUtility / checkUtilityLatestVersions upgrades legacy PATH/official installer row to winget when online probe succeeds
  const row = {
    id: 'util-node',
    installed: true,
    inPath: true,
    version: '26.12.1',
    activePath: 'C:\\Program Files\\nodejs\\node.exe',
    source: 'PATH',
    nodeRuntime: { managerId: 'official', managerLabel: 'official installer' },
  };
  let probeCount = 0;
  await checkUtilityLatestVersions([row], {
    platform: 'win32',
    env: {},
    homeDir: 'C:\\Users\\dev',
    cacheDir,
    realpathSync: null,
    existsSync: () => false,
    runCapture: async (_cmd, args) => {
      probeCount += 1;
      return args[2] === 'OpenJS.NodeJS.LTS'
        ? { ok: true, stdout: WINGET_NODE_LTS_STDOUT }
        : { ok: false, stdout: WINGET_NOT_FOUND_STDOUT };
    },
  });
  assert.equal(probeCount, 2);
  assert.equal(row.source, 'winget');
  assert.equal(row.wingetPackageId, 'OpenJS.NodeJS.LTS');
  assert.equal(row.nodeRuntime.managerId, 'winget');
  assert.equal(row.outdated, true);
  assert.equal(row.updateStatus, 'outdated');
  assert.deepEqual(row.updateAction?.args, ['upgrade', '--id', 'OpenJS.NodeJS.LTS', '-e']);

  // Offline/cacheOnly refresh preserves known wingetPackageId without spawning winget
  await refreshNodeUtility(row, {
    platform: 'win32',
    env: {},
    homeDir: 'C:\\Users\\dev',
    cacheDir,
    cacheOnly: true,
    realpathSync: null,
    existsSync: () => false,
    runCapture: async () => {
      probeCount += 1;
      return { ok: true, stdout: WINGET_NODE_LTS_STDOUT };
    },
  });
  assert.equal(probeCount, 2, 'offline/cacheOnly refresh preserves known wingetPackageId without spawning winget');

  // Online refresh re-probes WinGet and detects LTS -> Current swap even at the exact same MSI path
  await refreshNodeUtility(row, {
    platform: 'win32',
    env: {},
    homeDir: 'C:\\Users\\dev',
    cacheDir,
    ltsInfo: stubLts,
    realpathSync: null,
    existsSync: () => false,
    runCapture: async (_cmd, args) => {
      probeCount += 1;
      return args[2] === 'OpenJS.NodeJS'
        ? { ok: true, stdout: WINGET_NODE_CURRENT_STDOUT }
        : { ok: false, stdout: WINGET_NOT_FOUND_STDOUT };
    },
  });
  assert.equal(probeCount, 4, 'online refresh must re-probe WinGet to catch in-place channel changes');
  assert.equal(row.source, 'winget');
  assert.equal(row.wingetPackageId, 'OpenJS.NodeJS');
  assert.equal(row.updateAction, null, 'switched Current channel must withhold unattended LTS upgrade');

  // Removing FNM_DIR clears runtime-derived 'fnm' source back to 'PATH' even at the same activePath
  const fnmRow = {
    id: 'util-node',
    installed: true,
    inPath: true,
    version: '26.12.1',
    activePath: '/opt/custom-fnm/v26/bin/node',
    source: 'PATH',
  };
  attachCachedNodeUtility(fnmRow, {
    platform: 'linux',
    env: { FNM_DIR: '/opt/custom-fnm' },
    homeDir: '/home/dev',
    cacheDir,
    realpathSync: null,
    existsSync: () => false,
  });
  assert.equal(fnmRow.source, 'fnm');
  await refreshNodeUtility(fnmRow, {
    platform: 'linux',
    env: {},
    homeDir: '/home/dev',
    cacheDir,
    ltsInfo: stubLts,
    realpathSync: null,
    existsSync: () => false,
  });
  assert.equal(fnmRow.source, 'PATH');
  assert.equal(fnmRow.nodeRuntime.managerId, 'unknown');

  // Official MSI row (WinGet returns not found) stays 'official installer' and keeps outdated status
  const officialRow = {
    id: 'util-node',
    installed: true,
    inPath: true,
    version: '26.12.1',
    activePath: 'C:\\Program Files\\nodejs\\node.exe',
    source: 'PATH',
    nodeRuntime: { managerId: 'official', managerLabel: 'official installer' },
  };
  await checkUtilityLatestVersions([officialRow], {
    platform: 'win32',
    env: {},
    homeDir: 'C:\\Users\\dev',
    cacheDir,
    realpathSync: null,
    existsSync: () => false,
    runCapture: async () => ({ ok: false, stdout: WINGET_NOT_FOUND_STDOUT }),
  });
  assert.equal(officialRow.source, 'official installer');
  assert.equal(officialRow.outdated, true);
  assert.equal(officialRow.updateStatus, 'outdated');
  assert.equal(officialRow.updateAction, null);

  // Bundled copy and npm-owned symlink are never overwritten by attachCachedNodeUtility
  for (const preservedSource of ['bundled (Pi)', 'npm']) {
    const preservedRow = {
      id: 'util-node',
      installed: true,
      version: '26.12.1',
      activePath: preservedSource === 'npm' ? '/usr/local/bin/node' : 'C:\\Program Files\\nodejs\\node.exe',
      source: preservedSource,
    };
    attachCachedNodeUtility(preservedRow, {
      platform: preservedSource === 'npm' ? 'darwin' : 'win32',
      env: {},
      homeDir: preservedSource === 'npm' ? '/Users/dev' : 'C:\\Users\\dev',
      cacheDir,
      realpathSync: null,
      existsSync: () => false,
    });
    assert.equal(preservedRow.source, preservedSource);
  }

  // Vendor binary under Program Files\Vendor\node.exe is NOT probed or misclassified as WinGet OpenJS
  let vendorProbes = 0;
  const vendorResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    runner: () => {
      vendorProbes += 1;
      return { ok: true, stdout: WINGET_NODE_LTS_STDOUT, stderr: '', timedOut: false, error: null };
    },
  });
  assert.equal(
    classifyUtilitySource('C:\\Program Files\\Vendor\\node.exe', 'C:\\Program Files\\Vendor', true, null, {
      platform: 'win32',
      utilityId: 'util-node',
      wingetIds: extractValidatedWingetIds(NODE_SPEC),
      wingetOwnerResolver: vendorResolver,
    }),
    'PATH'
  );
  const vendorRows = [
    {
      id: 'util-node',
      installed: true,
      activePath: 'C:\\Program Files\\Vendor\\node.exe',
      activeDir: 'C:\\Program Files\\Vendor',
      source: 'PATH',
    },
  ];
  await refineWingetUtilityOwnershipAsync(vendorRows, [NODE_SPEC], {
    platform: 'win32',
    env: {},
    runCapture: async () => {
      vendorProbes += 1;
      return { ok: true, stdout: WINGET_NODE_LTS_STDOUT, stderr: '' };
    },
  });
  assert.equal(vendorProbes, 0, 'non-nodejs Program Files vendor binary must never probe WinGet for OpenJS');
  assert.equal(vendorRows[0].source, 'PATH');

  // Explicit force online refresh also re-probes WinGet and updates channel
  await refreshNodeUtility(row, {
    platform: 'win32',
    env: {},
    homeDir: 'C:\\Users\\dev',
    cacheDir,
    ltsInfo: stubLts,
    force: true,
    realpathSync: null,
    existsSync: () => false,
    runCapture: async (_cmd, args) => {
      probeCount += 1;
      return args[2] === 'OpenJS.NodeJS'
        ? { ok: true, stdout: WINGET_NODE_CURRENT_STDOUT }
        : { ok: false, stdout: WINGET_NOT_FOUND_STDOUT };
    },
  });
  assert.equal(probeCount, 6, 'force refresh must re-probe LTS and Current');
  assert.equal(row.source, 'winget');
  assert.equal(row.wingetPackageId, 'OpenJS.NodeJS');
  assert.equal(row.updateAction, null, 'switched Current channel must withhold unattended LTS upgrade');

  // Ambiguous WinGet\Links\node.exe clears stale wingetPackageId even though manager remains winget
  row.activePath = 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\node.exe';
  await refreshNodeUtility(row, {
    platform: 'win32',
    env: {},
    homeDir: 'C:\\Users\\dev',
    cacheDir,
    ltsInfo: stubLts,
    force: true,
    realpathSync: null,
    existsSync: () => false,
  });
  assert.equal(row.source, 'winget');
  assert.equal(row.wingetPackageId, undefined, 'ambiguous WinGet link must clear stale cached wingetPackageId');
  assert.equal(row.nodeRuntime.managerId, 'winget');

  // Both LTS and Current installed simultaneously -> probeWingetNodePackage returns null (ambiguous)
  assert.equal(
    await probeWingetNodePackage({
      runCapture: async (_cmd, args) => ({
        ok: true,
        stdout: args[2] === 'OpenJS.NodeJS.LTS' ? WINGET_NODE_LTS_STDOUT : WINGET_NODE_CURRENT_STDOUT,
      }),
    }),
    null
  );

  // If activePath changes to an unmanaged location, refresh clears stale winget source and wingetPackageId
  row.activePath = 'C:\\Tools\\node.exe';
  await refreshNodeUtility(row, {
    platform: 'win32',
    env: {},
    homeDir: 'C:\\Users\\dev',
    cacheDir,
    ltsInfo: stubLts,
    force: true,
    realpathSync: null,
    existsSync: () => false,
  });
  assert.equal(row.source, 'PATH');
  assert.equal(row.wingetPackageId, undefined);
  assert.equal(row.nodeRuntime.managerId, 'unknown');
});

test('#1021: review hardening — resolved target checks, portable coexistence, uninstall path guard, WeakMap target check, channel re-probe, distro symlink, drive inference, and local-bin delegation', async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1021-review-'));
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(cacheDir, 'node-lts.json'),
    JSON.stringify({
      schemaVersion: 1,
      fetchedAt: new Date().toISOString(),
      activeLts: { version: '24.12.0', major: 24, codename: 'Krypton', date: '2025-10-28' },
      latestByMajor: { 22: '22.15.0', 24: '24.12.0' },
    })
  );

  // 1. Program Files\nodejs\node.exe resolving to C:\Tools\node.exe must NOT classify as MSI or probe WinGet
  const retargetedRealpath = () => 'C:\\Tools\\node.exe';
  assert.equal(
    classifyNodeManager('C:\\Program Files\\nodejs\\node.exe', {
      platform: 'win32',
      env: {},
      wingetPackageId: 'OpenJS.NodeJS.LTS',
      realpathSync: retargetedRealpath,
      existsSync: () => false,
    }).id,
    'unknown'
  );
  // Non-Node utilities installed through a Program Files directory junction stay eligible unless targeting an
  // excluded dir, while a file symlink to an unrelated portable executable is rejected.
  // Node keeps its stricter resolved-target check via isEligibleNodeMsiBinary / classifyNodeManager.
  assert.equal(
    isWindowsMsiUtilityPath('C:\\Program Files\\GitHub CLI\\gh.exe', {
      platform: 'win32',
      env: {},
      realpathSync: (p) => String(p).replace(/^C:\\Program Files\\GitHub CLI/i, 'D:\\Apps\\GitHub CLI'),
    }),
    true
  );
  assert.equal(
    isWindowsMsiUtilityPath('C:\\Program Files\\GitHub CLI\\gh.exe', {
      platform: 'win32',
      env: {},
      realpathSync: (p) =>
        /gh\.exe$/i.test(String(p)) ? 'D:\\Tools\\gh.exe' : String(p),
    }),
    false
  );
  assert.equal(
    isWindowsMsiUtilityPath('C:\\Program Files\\GitHub CLI\\gh.exe', {
      platform: 'win32',
      env: {},
      realpathSync: (p) => String(p).replace(/^C:\\Program Files\\GitHub CLI/i, 'C:\\Users\\dev\\scoop\\apps\\gh\\current'),
    }),
    false
  );
  let retargetedProbes = 0;
  const retargetedResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    realpathSync: retargetedRealpath,
    runner: () => {
      retargetedProbes += 1;
      return { ok: true, stdout: WINGET_NODE_LTS_STDOUT };
    },
  });
  assert.equal(
    classifyNodeUtilitySource('C:\\Program Files\\nodejs\\node.exe', {
      platform: 'win32',
      env: {},
      realpathSync: retargetedRealpath,
      existsSync: () => false,
      wingetIds: extractValidatedWingetIds(NODE_SPEC),
      wingetOwnerResolver: retargetedResolver,
    }),
    null
  );
  assert.equal(retargetedProbes, 0);
  const retargetedRow = {
    id: 'util-node',
    installed: true,
    activePath: 'C:\\Program Files\\nodejs\\node.exe',
    source: 'official installer',
  };
  await refineWingetUtilityOwnershipAsync([retargetedRow], [NODE_SPEC], {
    platform: 'win32',
    env: {},
    realpathSync: retargetedRealpath,
    existsSync: () => false,
    runCapture: async () => {
      retargetedProbes += 1;
      return { ok: true, stdout: WINGET_NODE_LTS_STDOUT };
    },
  });
  assert.equal(retargetedRow.source, 'official installer');
  assert.equal(retargetedProbes, 0);
  const retargetedRt = await resolveNodeRuntime({
    platform: 'win32',
    env: {},
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    nodeVersion: '22.10.0',
    cacheDir,
    realpathSync: retargetedRealpath,
    existsSync: () => false,
    runCapture: async () => {
      retargetedProbes += 1;
      return { ok: true, stdout: WINGET_NODE_LTS_STDOUT };
    },
  });
  assert.equal(retargetedRt.manager.id, 'unknown');
  assert.equal(retargetedProbes, 0);

  // 2. buildUtilityUninstallAction for util-node must never return an uninstall without a confirmed direct WinGet path
  assert.equal(
    buildUtilityUninstallAction({ ...NODE_SPEC, wingetPackageId: 'OpenJS.NodeJS.LTS' }, 'winget', {
      platform: 'win32',
    }),
    null
  );
  assert.equal(
    buildUtilityUninstallAction(
      { ...NODE_SPEC, wingetPackageId: 'OpenJS.NodeJS.LTS', activePath: 'C:\\Program Files\\nodejs\\node.exe' },
      'winget',
      { platform: 'win32', env: {} }
    ),
    null
  );
  assert.equal(
    buildUtilityUninstallAction(
      {
        ...NODE_SPEC,
        wingetPackageId: 'OpenJS.NodeJS.LTS',
        activePath: 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\node.exe',
      },
      'winget',
      { platform: 'win32', env: {}, homeDir: 'C:\\Users\\dev', realpathSync: null }
    ),
    null
  );
  assert.deepEqual(
    buildUtilityUninstallAction(
      {
        ...NODE_SPEC,
        activePath: 'C:\\Program Files (Arm)\\WinGet\\Packages\\OpenJS.NodeJS.LTS_1\\node.exe',
      },
      'winget',
      { platform: 'win32', env: {}, realpathSync: null }
    ),
    { cmd: 'winget', args: ['uninstall', '--id', 'OpenJS.NodeJS.LTS', '-e'], label: 'winget uninstall --id OpenJS.NodeJS.LTS -e' }
  );

  // 3. Coexisting portable WinGet Node package prevents claiming Program Files MSI as WinGet-owned
  const portableExists = (p) =>
    p.toLowerCase() === 'c:\\users\\dev\\appdata\\local\\microsoft\\winget\\links\\node.exe';
  const portableReaddir = (dir) =>
    dir.toLowerCase().endsWith('\\winget\\packages') ? ['OpenJS.NodeJS.LTS_Microsoft.Winget.Source_8wekyb3d8bbwe'] : [];
  assert.equal(
    classifyNodeManager('C:\\Program Files\\nodejs\\node.exe', {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
      wingetPackageId: 'OpenJS.NodeJS.LTS',
      realpathSync: null,
      existsSync: portableExists,
    }).id,
    'official'
  );
  assert.equal(
    classifyNodeManager('C:\\Program Files\\nodejs\\node.exe', {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
      wingetPackageId: 'OpenJS.NodeJS.LTS',
      realpathSync: null,
      existsSync: () => false,
      readdirSync: portableReaddir,
    }).id,
    'official'
  );
  let portableProbes = 0;
  const portableRow = {
    id: 'util-node',
    installed: true,
    activePath: 'C:\\Program Files\\nodejs\\node.exe',
    source: 'official installer',
  };
  await refineWingetUtilityOwnershipAsync([portableRow], [NODE_SPEC], {
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
    realpathSync: null,
    existsSync: () => false,
    readdirSync: portableReaddir,
    runCapture: async () => {
      portableProbes += 1;
      return { ok: true, stdout: WINGET_NODE_LTS_STDOUT };
    },
  });
  assert.equal(portableRow.source, 'official installer');
  assert.equal(portableProbes, 0);

  // 4. buildNodeUtilityAction preserves original row WeakMap key so retargeted symlink invalidates stale wingetPackageId
  let linkTarget = 'C:\\Program Files\\nodejs\\node.exe';
  const trackedRow = {
    id: 'util-node',
    installed: true,
    inPath: true,
    version: '22.10.0',
    activePath: 'C:\\Program Files\\nodejs\\node.exe',
    source: 'winget',
    wingetPackageId: 'OpenJS.NodeJS.LTS',
  };
  attachCachedNodeUtility(trackedRow, {
    platform: 'win32',
    env: {},
    cacheDir,
    realpathSync: () => linkTarget,
    existsSync: () => false,
  });
  assert.equal(trackedRow.updateAction?.cmd, 'winget');
  // Retarget to another executable under the same literal path (samePath === true)
  linkTarget = 'C:\\Program Files\\nodejs\\node.cmd';
  assert.equal(
    buildNodeUtilityAction(trackedRow, {
      platform: 'win32',
      env: {},
      cacheDir,
      activePath: trackedRow.activePath,
      realpathSync: () => linkTarget,
      existsSync: () => false,
    }),
    null,
    'retargeted symlink must invalidate stale cached wingetPackageId even when literal activePath is unchanged'
  );

  // 5. Multi-channel sync resolver re-probes both Node channels rather than trusting cached absence
  let currentInstalled = false;
  let multiCalls = 0;
  const multiResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    realpathSync: null,
    existsSync: () => false,
    runner: (_cmd, args) => {
      multiCalls += 1;
      if (args[2] === 'OpenJS.NodeJS.LTS') return { ok: true, stdout: WINGET_NODE_LTS_STDOUT };
      if (args[2] === 'OpenJS.NodeJS' && currentInstalled) return { ok: true, stdout: WINGET_NODE_CURRENT_STDOUT };
      return { ok: false, stdout: WINGET_NOT_FOUND_STDOUT };
    },
  });
  const nodeIds = extractValidatedWingetIds(NODE_SPEC);
  assert.equal(multiResolver.resolveOwner(nodeIds, 'C:\\Program Files\\nodejs\\node.exe'), 'OpenJS.NodeJS.LTS');
  currentInstalled = true;
  assert.equal(
    multiResolver.resolveOwner(nodeIds, 'C:\\Program Files\\nodejs\\node.exe'),
    null,
    'newly installed Current channel must be detected on re-probe rather than masked by cached absence'
  );
  assert.equal(multiCalls, 4);

  // 6. Distro-owned /usr/bin/node symlink to /usr/bin/node-22 preserves distro ownership
  const hyphenatedDistro = classifyNodeManager('/usr/bin/node', {
    platform: 'linux',
    env: {},
    realpathSync: () => '/usr/bin/node-22',
    osPkgResolver: { resolve: (p) => (p === '/usr/bin/node' ? { manager: 'apt', packageName: 'nodejs' } : null) },
  });
  assert.deepEqual([hyphenatedDistro.id, hyphenatedDistro.packageName], ['apt', 'nodejs']);
  assert.equal(
    classifyNodeManager('/usr/bin/node', {
      platform: 'linux',
      env: {},
      realpathSync: () => '/usr/bin/node-22',
    }).id,
    'system'
  );

  // 7. Only ProgramFiles=C:\Program Files set (no SystemDrive / secondary vars) still infers C: standard secondary roots
  const pfOnlyEnv = { ProgramFiles: 'C:\\Program Files' };
  assert.equal(
    classifyNodeManager('C:\\Program Files (Arm)\\nodejs\\node.exe', {
      platform: 'win32',
      env: pfOnlyEnv,
      realpathSync: null,
      existsSync: () => false,
    }).id,
    'official'
  );
  assert.equal(
    classifyNodeManager('C:\\Program Files (x86)\\nodejs\\node.exe', {
      platform: 'win32',
      env: pfOnlyEnv,
      realpathSync: null,
      existsSync: () => false,
    }).id,
    'official'
  );
  assert.deepEqual(
    (() => {
      const m = classifyNodeManager(
        'C:\\Program Files (Arm)\\WinGet\\Packages\\OpenJS.NodeJS.LTS_Microsoft.Winget.Source_8wekyb3d8bbwe\\node.exe',
        { platform: 'win32', env: pfOnlyEnv, realpathSync: null, existsSync: () => false }
      );
      return [m.id, m.packageName];
    })(),
    ['winget', 'OpenJS.NodeJS.LTS']
  );
  // Explicit custom ProgramFiles root override still rejects standard Program Files paths on that drive
  assert.equal(
    classifyNodeManager('E:\\Program Files (Arm)\\nodejs\\node.exe', {
      platform: 'win32',
      env: { ProgramFiles: 'E:\\Apps' },
      realpathSync: null,
      existsSync: () => false,
    }).id,
    'unknown'
  );

  // 8. ~/.local/bin/node symlink resolving to nvm/Volta classifies as nvm/volta; unmanaged stays user-bin
  assert.equal(
    classifyUtilitySource('/home/dev/.local/bin/node', '/home/dev/.local/bin', true, null, {
      platform: 'linux',
      env: {},
      homeDir: '/home/dev',
      utilityId: 'util-node',
      realpathSync: () => '/home/dev/.nvm/versions/node/v22.12.0/bin/node',
    }),
    'nvm'
  );
  assert.equal(
    classifyUtilitySource('/home/dev/.local/bin/node', '/home/dev/.local/bin', true, null, {
      platform: 'linux',
      env: {},
      homeDir: '/home/dev',
      utilityId: 'util-node',
      realpathSync: () => '/home/dev/.volta/tools/image/node/22.12.0/bin/node',
    }),
    'volta'
  );
  assert.equal(
    classifyUtilitySource('/home/dev/.local/bin/node', '/home/dev/.local/bin', true, null, {
      platform: 'linux',
      env: {},
      homeDir: '/home/dev',
      utilityId: 'util-node',
      realpathSync: () => '/home/dev/.local/bin/node',
    }),
    'user-bin'
  );
});

test('#1021: second-pass review hardening & Windows 8.3 short-path root canonicalization', async (t) => {
  const cacheDir = writeLtsCache(t, '26.15.0');

  // 1. Windows 8.3 short-path ProgramFiles / LOCALAPPDATA roots (e.g. C:\Users\RUNNER~1\... on Windows CI)
  // canonicalize alongside realpathSync(execPath) while still rejecting retargeted symlinks.
  const shortToLong = (p) => String(p).replace(/RUNNER~1/gi, 'runneradmin');
  const shortPf = 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\hm-ci\\Program Files';
  const shortNode = `${shortPf}\\nodejs\\node.cmd`;
  const shortEnv = { ProgramFiles: shortPf, USERPROFILE: 'C:\\Users\\RUNNER~1' };
  assert.equal(isProgramFilesNode(shortToLong(shortNode), shortEnv, { platform: 'win32', realpathSync: shortToLong }), true);
  assert.equal(
    classifyNodeManager(shortNode, {
      platform: 'win32',
      env: shortEnv,
      wingetPackageId: 'OpenJS.NodeJS.LTS',
      realpathSync: shortToLong,
      existsSync: () => false,
    }).id,
    'winget'
  );
  const shortResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: shortEnv,
    realpathSync: shortToLong,
    existsSync: () => false,
    runner: (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS.LTS'
        ? { ok: true, stdout: WINGET_NODE_LTS_STDOUT }
        : { ok: false, stdout: WINGET_NOT_FOUND_STDOUT },
  });
  assert.equal(
    shortResolver.resolveOwner(extractValidatedWingetIds(NODE_SPEC), shortNode),
    'OpenJS.NodeJS.LTS',
    '8.3 short-path ProgramFiles root must still match realpath-expanded node binary'
  );

  // 2. Source-opening failure combined with not-found text/code is inconclusive in both probeWingetNodePackage and winget-owner
  const sourceOpenFail = {
    ok: false,
    code: -1978335212,
    stdout: 'No installed package found matching input criteria.',
    stderr: "Failed when opening source(s); try the 'source reset' command if the problem persists.",
  };
  assert.equal(
    await probeWingetNodePackage({
      runCapture: async (_cmd, args) =>
        args[2] === 'OpenJS.NodeJS.LTS' ? { ok: true, stdout: WINGET_NODE_LTS_STDOUT, stderr: '' } : sourceOpenFail,
    }),
    null,
    'probeWingetNodePackage must reject Failed when opening source(s) before accepting not-found'
  );
  const sourceOpenResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    realpathSync: null,
    existsSync: () => false,
    runner: (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS.LTS' ? { ok: true, stdout: WINGET_NODE_LTS_STDOUT, stderr: '' } : sourceOpenFail,
  });
  assert.equal(
    sourceOpenResolver.resolveOwner(extractValidatedWingetIds(NODE_SPEC), 'C:\\Program Files\\nodejs\\node.exe'),
    null,
    'sync resolver must reject Failed when opening source(s) even with not-found exit code/message'
  );
  const sourceOpenRow = {
    id: 'util-node',
    installed: true,
    activePath: 'C:\\Program Files\\nodejs\\node.exe',
    source: 'official installer',
  };
  await refineWingetUtilityOwnershipAsync([sourceOpenRow], [NODE_SPEC], {
    platform: 'win32',
    env: {},
    realpathSync: null,
    existsSync: () => false,
    runCapture: async (_cmd, args) =>
      args[2] === 'OpenJS.NodeJS.LTS' ? { ok: true, stdout: WINGET_NODE_LTS_STDOUT, stderr: '' } : sourceOpenFail,
  });
  assert.equal(sourceOpenRow.source, 'official installer');

  // 3. Unreadable WinGet Packages directory (EACCES) fails closed; missing directory (ENOENT) is ignored
  const eaccesReaddir = () => {
    const err = new Error('permission denied');
    err.code = 'EACCES';
    throw err;
  };
  const enoentReaddir = () => {
    const err = new Error('not found');
    err.code = 'ENOENT';
    throw err;
  };
  assert.equal(
    classifyNodeManager('C:\\Program Files\\nodejs\\node.exe', {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
      wingetPackageId: 'OpenJS.NodeJS.LTS',
      realpathSync: null,
      existsSync: () => false,
      readdirSync: eaccesReaddir,
    }).id,
    'official',
    'EACCES reading WinGet Packages must withhold WinGet ownership'
  );
  assert.equal(
    classifyNodeManager('C:\\Program Files\\nodejs\\node.exe', {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
      wingetPackageId: 'OpenJS.NodeJS.LTS',
      realpathSync: null,
      existsSync: () => false,
      readdirSync: enoentReaddir,
    }).id,
    'winget',
    'ENOENT reading WinGet Packages must still allow confirmed WinGet ownership'
  );

  // 4. Extended-length paths (\\?\C:\...) classify as direct WinGet packages and retain uninstall actions
  const extDirectPath = '\\\\?\\C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS.LTS_1\\node.exe';
  const extMgr = classifyNodeManager(extDirectPath, {
    platform: 'win32',
    env: { LOCALAPPDATA: '\\\\?\\C:\\Users\\dev\\AppData\\Local' },
    realpathSync: () => extDirectPath,
    existsSync: () => false,
  });
  assert.deepEqual([extMgr.id, extMgr.packageName], ['winget', 'OpenJS.NodeJS.LTS']);
  assert.deepEqual(
    buildUtilityUninstallAction({ ...NODE_SPEC, activePath: extDirectPath }, 'winget', {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
      realpathSync: () => extDirectPath,
    }),
    { cmd: 'winget', args: ['uninstall', '--id', 'OpenJS.NodeJS.LTS', '-e'], label: 'winget uninstall --id OpenJS.NodeJS.LTS -e' }
  );

  // 5. WinGet Links symlink resolving to an unmanaged executable does NOT classify as winget
  const wingetLinkNode = 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\node.exe';
  assert.equal(
    classifyNodeManager(wingetLinkNode, {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
      realpathSync: () => 'C:\\Tools\\node.exe',
      existsSync: () => false,
    }).id,
    'unknown',
    'WinGet link resolving to unmanaged executable must not claim winget'
  );
  assert.equal(
    classifyNodeManager(wingetLinkNode, {
      platform: 'win32',
      env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
      realpathSync: null,
      existsSync: () => false,
    }).id,
    'winget',
    'unresolved WinGet link keeps fallback winget classification'
  );

  // 6. Node version manager shim resolving to Homebrew Cellar (mise/shims/node -> Cellar/mise/.../bin/mise)
  // classifies as mise without stale brew metadata, while keeping brew/bundled/npm ownership intact.
  const miseShim = '/Users/dev/.local/share/mise/shims/node';
  const miseCellarTarget = '/opt/homebrew/Cellar/mise/2026.1.0/bin/mise';
  assert.equal(
    classifyUtilitySource(miseShim, '/Users/dev/.local/share/mise/shims', true, null, {
      platform: 'darwin',
      env: {},
      homeDir: '/Users/dev',
      utilityId: 'util-node',
      realpathSync: () => miseCellarTarget,
    }),
    'mise'
  );
  assert.equal(
    classifyUtilitySource('/opt/homebrew/bin/node', '/opt/homebrew/bin', true, null, {
      platform: 'darwin',
      env: {},
      homeDir: '/Users/dev',
      utilityId: 'util-node',
      realpathSync: () => '/opt/homebrew/Cellar/node/24.12.0/bin/node',
    }),
    'brew'
  );
  if (!IS_WIN) {
    const tmpMise = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1021-mise-'));
    t.after(() => fs.rmSync(tmpMise, { recursive: true, force: true }));
    const shimDir = path.join(tmpMise, '.local', 'share', 'mise', 'shims');
    fs.mkdirSync(shimDir, { recursive: true });
    fs.writeFileSync(path.join(shimDir, 'node'), '#!/bin/sh\necho v24.12.0\n', { mode: 0o755 });
    const miseScan = scanInstalledUtilities({
      registry: { utilities: [NODE_SPEC] },
      platform: 'darwin',
      pathEnv: shimDir,
      homeDir: tmpMise,
      env: { HOME: tmpMise },
      cacheDir,
      probeVersions: false,
      skipCacheWrite: true,
      realpathSync: () => miseCellarTarget,
    });
    const miseRow = miseScan.find((u) => u.id === 'util-node');
    assert.equal(miseRow?.source, 'mise');
    assert.equal(miseRow?.osPackageManager, null);
    assert.equal(miseRow?.osPackageName, null);
  }

  // 7. Sync scan carries confirmed WinGet package ID into runtime attachment without repeating channel probes
  const tmpBudget = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1021-budget-'));
  t.after(() => fs.rmSync(tmpBudget, { recursive: true, force: true }));
  const pfBudget = path.join(tmpBudget, 'Program Files');
  const nodeBudgetDir = path.join(pfBudget, 'nodejs');
  fs.mkdirSync(nodeBudgetDir, { recursive: true });
  fs.writeFileSync(
    path.join(nodeBudgetDir, IS_WIN ? 'node.cmd' : 'node'),
    IS_WIN ? '@echo off\r\necho v26.12.1\r\n' : '#!/bin/sh\necho "v26.12.1"\n',
    { mode: 0o755 }
  );
  const emptyChoco = path.join(tmpBudget, 'choco-empty');
  fs.mkdirSync(emptyChoco, { recursive: true });
  let fakeClock = 0;
  const budgetCalls = [];
  const budgetResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: { ProgramFiles: pfBudget, ChocolateyInstall: emptyChoco, HOME: tmpBudget, USERPROFILE: tmpBudget },
    homeDir: tmpBudget,
    budgetMs: 8000,
    now: () => fakeClock,
    existsSync: () => false,
    runner: (_cmd, args) => {
      budgetCalls.push(args);
      fakeClock += 3000;
      return args[2] === 'OpenJS.NodeJS.LTS'
        ? { ok: true, stdout: WINGET_NODE_LTS_STDOUT, stderr: '', timedOut: false, error: null }
        : { ok: false, stdout: WINGET_NOT_FOUND_STDOUT, stderr: '', timedOut: false, error: null };
    },
  });
  const budgetList = scanInstalledUtilities({
    registry: { utilities: [NODE_SPEC] },
    platform: 'win32',
    pathEnv: nodeBudgetDir,
    homeDir: tmpBudget,
    env: { ProgramFiles: pfBudget, ChocolateyInstall: emptyChoco, HOME: tmpBudget, USERPROFILE: tmpBudget },
    cacheDir,
    probeVersions: false,
    skipCacheWrite: true,
    existsSync: () => false,
    wingetOwnerResolver: budgetResolver,
  });
  const budgetRow = budgetList.find((u) => u.id === 'util-node');
  assert.equal(budgetCalls.length, 2, 'util-node sync scan must probe each WinGet channel only once');
  assert.equal(budgetRow?.source, 'winget');
  assert.equal(budgetRow?.wingetPackageId, 'OpenJS.NodeJS.LTS');
  assert.equal(budgetRow?.nodeRuntime?.managerId, 'winget');

  // 8. Exit-zero WinGet result with source-agreement notice retries with --source winget (sync & async)
  const ghSpec = {
    id: 'util-gh',
    name: 'GitHub CLI',
    checkCmd: 'gh',
    installWin: { cmd: 'winget', args: ['install', '--id', 'GitHub.cli', '-e'], label: 'winget install --id GitHub.cli -e' },
  };
  const agreementOkRes = {
    ok: true,
    code: 0,
    stdout: 'The `msstore` source requires that you view the following agreements before using.\nName Id Version Source\n---- -- ------- ------\nGitHub CLI GitHub.cli 2.88.0 winget\n',
    stderr: '',
  };
  const cleanWingetGh = {
    ok: true,
    code: 0,
    stdout: 'Name       Id         Version Source\n------------------------------------\nGitHub CLI GitHub.cli 2.88.0  winget\n',
    stderr: '',
  };
  const syncRetryArgs = [];
  const agreementSyncResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    realpathSync: null,
    runner: (_cmd, args) => {
      syncRetryArgs.push(args);
      return args.includes('--source') ? cleanWingetGh : agreementOkRes;
    },
  });
  assert.equal(agreementSyncResolver.isOwned('GitHub.cli', 'C:\\Program Files\\GitHub CLI\\gh.exe'), true);
  assert.equal(syncRetryArgs.length, 2);
  assert.ok(syncRetryArgs[1].includes('--source'));

  const asyncRetryArgs = [];
  const agreementAsyncRow = {
    id: 'util-gh',
    installed: true,
    activePath: 'C:\\Program Files\\GitHub CLI\\gh.exe',
    source: 'PATH',
  };
  await refineWingetUtilityOwnershipAsync([agreementAsyncRow], [ghSpec], {
    platform: 'win32',
    env: {},
    realpathSync: null,
    runCapture: async (_cmd, args) => {
      asyncRetryArgs.push(args);
      return args.includes('--source') ? cleanWingetGh : agreementOkRes;
    },
  });
  assert.equal(agreementAsyncRow.source, 'winget');
  assert.equal(asyncRetryArgs.length, 2);
  assert.ok(asyncRetryArgs[1].includes('--source'));

  // 9. POSIX classifyNodeManager never probes Windows Program Files / AppData roots via realpathSync
  const posixRealpathCalls = [];
  assert.equal(
    classifyNodeManager('/usr/bin/node', {
      platform: 'linux',
      env: { HOME: '/home/dev' },
      realpathSync: (p) => {
        posixRealpathCalls.push(p);
        return p;
      },
    }).id,
    'system'
  );
  assert.deepEqual(posixRealpathCalls, ['/usr/bin/node']);
});

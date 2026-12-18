import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DESKTOP_CATALOG,
  detectCompanionBinaries,
  getPathAnchoredProcessNames,
  isCompanionProcessPathAnchored,
  resolveCompanionCandidatePaths,
  scanDesktopApps,
  scanMacDesktopApps,
} from '../../src/desktop.js';
import {
  buildDynamicProcessRegistry,
  readLinuxProcesses,
  scanRunningProcesses,
} from '../../src/processes.js';
import { rmTemp } from '../helpers/rm-temp.js';

const MB = 1024 * 1024;
const REX = DESKTOP_CATALOG.find((entry) => entry.id === 'superlogical-rex');
const REX_SERVER = REX.companionBinaries.find((comp) => comp.id === 'rex-server');
const HOME = '/home/dev';

function makeTempDir(t, prefix = 'hm-273-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTemp(dir));
  return dir;
}

function writeExecutable(filePath, content = '#!/bin/sh\n') {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  fs.chmodSync(filePath, 0o755);
}

/** fs facade that sees only an explicit set of regular files (no real disk access). */
function makeVirtualFs(files, { realpaths = {}, modes = {} } = {}) {
  const set = new Set(files);
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  return {
    constants: fs.constants,
    existsSync: (p) => set.has(p),
    statSync: (p) => {
      if (!set.has(p)) throw enoent();
      return { isFile: () => true, isDirectory: () => false, size: 16, mode: modes[p] ?? 0o100755 };
    },
    readdirSync: () => [],
    readFileSync: () => { throw enoent(); },
    realpathSync: (p) => {
      if (realpaths[p]) return realpaths[p];
      if (!set.has(p)) throw enoent();
      return p;
    },
  };
}

async function scanRex(rawProcesses, opts = {}) {
  const res = await scanRunningProcesses({
    harnesses: [{ id: 'none', commands: [] }],
    desktopApps: [REX],
    home: HOME,
    fs: makeVirtualFs([]),
    ...opts,
    rawProcesses,
  });
  return { res, rex: res.byDesktop.get('superlogical-rex') || null };
}

// --- Catalog & registry -------------------------------------------------------------------

test('#273 catalog: superlogical-rex tracks rex-server names and companion paths', () => {
  assert.ok(REX.processNames.includes('rex-server'));
  assert.ok(REX.winOnlyProcessNames.includes('rex-server.exe'));
  assert.ok(REX.winOnlyProcessNames.includes('rex.exe'));
  assert.equal(REX.skipExeProcessDerivation, true);

  const winPaths = resolveCompanionCandidatePaths(REX_SERVER, { platform: 'win32' });
  assert.ok(
    winPaths.some((p) => /Superlogical[\\/]Rex[\\/]bin[\\/]rex-server\.exe$/.test(p) && /Local/i.test(p)),
    `expected %LOCALAPPDATA%\\Superlogical\\Rex\\bin\\rex-server.exe in ${JSON.stringify(winPaths)}`
  );
  assert.ok(winPaths.every((p) => p.toLowerCase().endsWith('rex-server.exe')));
  assert.ok(winPaths.some((p) => /Programs[\\/]Superlogical[\\/]Rex[\\/]rex-server\.exe$/.test(p)));

  assert.deepEqual(resolveCompanionCandidatePaths(REX_SERVER, { platform: 'linux', home: HOME }), [
    path.join(HOME, '.local', 'bin', 'rex-server'),
    '/usr/local/bin/rex-server',
  ]);
  assert.deepEqual(
    resolveCompanionCandidatePaths(REX_SERVER, { platform: 'darwin', home: '/Users/dev' }),
    [path.join('/Users/dev', '.local', 'bin', 'rex-server'), '/usr/local/bin/rex-server']
  );
});

test('#273 registry: rex-server names register on every platform, bare rex only on Windows', () => {
  for (const platform of ['linux', 'darwin']) {
    const names = buildDynamicProcessRegistry([{ id: 'none', commands: [] }], [REX], { platform })
      .desktopNames.get('superlogical-rex');
    assert.ok(names.includes('rex-server'), `${platform}: rex-server`);
    assert.ok(!names.includes('rex'), `${platform}: bare rex must not register`);
    assert.ok(!names.includes('rex.exe'), `${platform}: rex.exe must not register`);
  }
  const winNames = buildDynamicProcessRegistry([{ id: 'none', commands: [] }], [REX], { platform: 'win32' })
    .desktopNames.get('superlogical-rex');
  assert.ok(winNames.includes('rex-server.exe'));
  assert.ok(winNames.includes('rex.exe'));
  assert.ok(!winNames.includes('rex'), 'bare rex must not register on Windows');

  const anchored = getPathAnchoredProcessNames();
  assert.ok(anchored.has('rex-server'));
  assert.ok(anchored.has('rex-server.exe'));
  assert.ok(!anchored.has('rex'));
  assert.ok(!anchored.has('rex.exe'));
});

// --- Path anchor --------------------------------------------------------------------------

test('#273 anchor: accepts known install paths and Superlogical directories', () => {
  const linux = { platform: 'linux', home: HOME, fs: makeVirtualFs([]) };
  for (const p of [
    `${HOME}/.local/bin/rex-server`,
    '/usr/local/bin/rex-server',
    '/opt/Superlogical/Rex/bin/rex-server',
    '/opt/superlogical/rex/rex-server',
    `${HOME}/.local/share/superlogical/rex/bin/rex-server`,
    '/usr/local/bin/rex-server (deleted)',
  ]) {
    assert.equal(isCompanionProcessPathAnchored('rex-server', p, linux), true, p);
  }
  const win = { platform: 'win32', fs: makeVirtualFs([]) };
  for (const p of [
    'C:\\Users\\dev\\AppData\\Local\\Superlogical\\Rex\\bin\\rex-server.exe',
    'C:\\Program Files\\Superlogical\\Rex\\rex-server.exe',
    'D:\\Portable\\Superlogical\\Rex\\bin\\rex-server.exe',
    'c:/users/dev/appdata/local/SUPERLOGICAL/rex/bin/REX-SERVER.EXE',
  ]) {
    assert.equal(isCompanionProcessPathAnchored('rex-server.exe', p, win), true, p);
  }
});

test('#273 anchor: rejects unrelated, relative, traversal, and renamed paths', () => {
  const linux = { platform: 'linux', home: HOME, fs: makeVirtualFs([]) };
  for (const p of [
    `${HOME}/projects/dino/target/debug/rex-server`,
    '/usr/bin/rex-server',
    '/tmp/rex-server',
    'rex-server',
    './rex-server',
    '/opt/superlogical/../../tmp/rex-server',
    '/opt/Superlogical/Rex/bin/rex',
    '/opt/not-superlogical/rex/rex-server',
    '/opt/superlogical-fake/rex/rex-server',
    '/tmp/superlogical/rex-server',
    '/opt/superlogical/other/rex/rex-server',
    '/opt/rex/superlogical/rex-server',
    '',
    null,
    undefined,
  ]) {
    assert.equal(isCompanionProcessPathAnchored('rex-server', p, linux), false, String(p));
  }
  assert.equal(
    isCompanionProcessPathAnchored('rex-server.exe', 'C:\\Tools\\rex-server.exe', { platform: 'win32', fs: makeVirtualFs([]) }),
    false
  );
  // Linux paths are case-sensitive: a differently-cased sibling of a known path does not match.
  assert.equal(isCompanionProcessPathAnchored('rex-server', '/usr/local/BIN/rex-server', linux), false);
  // macOS volumes fold case by default.
  assert.equal(
    isCompanionProcessPathAnchored('rex-server', '/usr/local/BIN/rex-server', { platform: 'darwin', home: '/Users/dev', fs: makeVirtualFs([]) }),
    true
  );
});

test('#273 anchor: follows a symlinked install path to its real target', () => {
  const link = path.join(HOME, '.local', 'bin', 'rex-server');
  const target = `${HOME}/.cache/rex/0.9.1/rex-server`;
  const fsOps = makeVirtualFs([link], { realpaths: { [link]: target } });
  assert.equal(isCompanionProcessPathAnchored('rex-server', target, { platform: 'linux', home: HOME, fs: fsOps }), true);
  assert.equal(
    isCompanionProcessPathAnchored('rex-server', `${HOME}/.cache/other/rex-server`, { platform: 'linux', home: HOME, fs: fsOps }),
    false
  );
});

test('#273 anchor: names that no companion claims pass through', () => {
  assert.equal(isCompanionProcessPathAnchored('ghostty', null), true);
  assert.equal(isCompanionProcessPathAnchored('rex', '/tmp/rex', { platform: 'linux' }), true);
});

// --- RAM attribution ----------------------------------------------------------------------

test('#273 RAM: Windows rex-server.exe and rex.exe attribute to Superlogical Rex', async () => {
  const { res, rex } = await scanRex(
    [
      { name: 'rex.exe', lower: 'rex.exe', pid: 100, ramBytes: 80 * MB },
      { name: 'rex-server.exe', lower: 'rex-server.exe', pid: 101, ramBytes: 300 * MB },
      { name: 'rex-server.exe', lower: 'rex-server.exe', pid: 102, ramBytes: 20 * MB },
      { name: 'notepad.exe', lower: 'notepad.exe', pid: 103, ramBytes: 5 * MB },
    ],
    { platform: 'win32' }
  );
  assert.deepEqual(rex, { running: true, pidCount: 3, ramBytes: 400 * MB });
  assert.equal(res.totalAiRamBytes, 400 * MB);
  const serverRow = res.activeProcesses.find((p) => p.name === 'rex-server.exe');
  // #294: each row also carries its PIDs for the live pane join
  assert.deepEqual(serverRow, { name: 'rex-server.exe', pidCount: 2, ramBytes: 320 * MB, pids: [101, 102] });
});

test('#273 RAM: Windows rows that carry a path are checked against the anchor', async () => {
  const good = 'C:\\Users\\dev\\AppData\\Local\\Superlogical\\Rex\\bin\\rex-server.exe';
  const { rex } = await scanRex(
    [
      { name: 'rex-server.exe', lower: 'rex-server.exe', pid: 1, ramBytes: 10 * MB, exePath: good },
      { name: 'rex-server.exe', lower: 'rex-server.exe', pid: 2, ramBytes: 99 * MB, exePath: 'D:\\games\\dino\\rex-server.exe' },
      { name: 'rex-server.exe', lower: 'rex-server.exe', pid: 4, ramBytes: 55 * MB, exePath: 'C:\\Users\\dev\\Downloads\\Superlogical\\rex-server.exe' },
      { name: 'rex-server.exe', lower: 'rex-server.exe', pid: 3, ramBytes: 77 * MB, exePath: null },
    ],
    { platform: 'win32' }
  );
  assert.deepEqual(rex, { running: true, pidCount: 1, ramBytes: 10 * MB });
});

test('#273 RAM: Linux rex-server attributes only from an anchored executable path', async () => {
  const { res, rex } = await scanRex(
    [
      { name: 'rex-server', lower: 'rex-server', pid: 10, ramBytes: 120 * MB, exePath: `${HOME}/.local/bin/rex-server` },
      { name: 'rex-server', lower: 'rex-server', pid: 11, ramBytes: 30 * MB, exePath: '/usr/local/bin/rex-server' },
      { name: 'rex-server', lower: 'rex-server', pid: 12, ramBytes: 900 * MB, exePath: `${HOME}/code/dino/target/release/rex-server` },
      { name: 'rex-server', lower: 'rex-server', pid: 13, ramBytes: 900 * MB, exePath: null },
      { name: 'rex-server', lower: 'rex-server', pid: 14, ramBytes: 900 * MB },
    ],
    { platform: 'linux' }
  );
  assert.deepEqual(rex, { running: true, pidCount: 2, ramBytes: 150 * MB });
  assert.equal(res.totalAiRamBytes, 150 * MB);
  // #294: the PID list holds only the anchored processes
  assert.deepEqual(res.activeProcesses, [{ name: 'rex-server', pidCount: 2, ramBytes: 150 * MB, pids: [10, 11] }]);
});

test('#273 RAM: unrelated binaries named rex / rex.exe never attribute off Windows', async () => {
  for (const platform of ['linux', 'darwin']) {
    const { res, rex } = await scanRex(
      [
        { name: 'rex', lower: 'rex', pid: 20, ramBytes: 500 * MB, exePath: '/usr/bin/rex', comm: '/usr/bin/rex' },
        { name: 'rex.exe', lower: 'rex.exe', pid: 21, ramBytes: 500 * MB },
        { name: 'rex-serverd', lower: 'rex-serverd', pid: 22, ramBytes: 500 * MB },
        { name: 't-rex-server', lower: 't-rex-server', pid: 23, ramBytes: 500 * MB },
      ],
      { platform }
    );
    assert.equal(rex, null, platform);
    assert.equal(res.totalAiRamBytes, 0, platform);
  }
  const { rex: winRex } = await scanRex(
    [{ name: 'rex', lower: 'rex', pid: 30, ramBytes: 500 * MB }],
    { platform: 'win32' }
  );
  assert.equal(winRex, null, 'bare rex (no .exe) is not attributed on Windows');
});

test('#273 RAM: macOS rex-server attributes by full comm path and rejects strays', async () => {
  const macHome = '/Users/dev';
  const row = (pid, comm, mb) => ({ name: path.posix.basename(comm), lower: path.posix.basename(comm).toLowerCase(), comm, appBundle: null, pid, ramBytes: mb * MB });
  const { rex } = await scanRex(
    [
      row(40, `${macHome}/.local/bin/rex-server`, 60),
      row(41, '/usr/local/bin/rex-server', 40),
      row(42, `${macHome}/src/dino/rex-server`, 700),
      row(43, 'rex-server', 700),
    ],
    { platform: 'darwin', home: macHome }
  );
  assert.deepEqual(rex, { running: true, pidCount: 2, ramBytes: 100 * MB });
});

test('#273 RAM: readLinuxProcesses attaches /proc/<pid>/exe for rex-server rows only', async (t) => {
  const procDir = makeTempDir(t);
  const addProc = (pid, comm, rssKb) => {
    fs.mkdirSync(path.join(procDir, String(pid)));
    fs.writeFileSync(path.join(procDir, String(pid), 'comm'), `${comm}\n`);
    fs.writeFileSync(path.join(procDir, String(pid), 'status'), `Name:\t${comm}\nUid:\t1000\t1000\nVmRSS:\t${rssKb} kB\n`);
  };
  addProc(1, 'rex-server', 2048);
  addProc(2, 'rex-server', 4096);
  addProc(3, 'rex-server', 8192);
  addProc(4, 'bash', 1024);
  const exeLinks = {
    [`${procDir}/1/exe`]: `${HOME}/.local/bin/rex-server`,
    [`${procDir}/2/exe`]: '/srv/games/rex-server',
  };
  const fsOps = {
    ...fs,
    readlinkSync: (p) => {
      if (exeLinks[p]) return exeLinks[p];
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    },
    realpathSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
  };
  const rows = readLinuxProcesses({ procDir, fs: fsOps }).sort((a, b) => a.pid - b.pid);
  assert.deepEqual(rows.map((r) => [r.pid, r.exePath]), [
    [1, `${HOME}/.local/bin/rex-server`],
    [2, '/srv/games/rex-server'],
    [3, null],
    [4, undefined],
  ]);

  const res = await scanRunningProcesses({
    harnesses: [{ id: 'none', commands: [] }],
    desktopApps: [REX],
    platform: 'linux',
    home: HOME,
    procDir,
    fs: fsOps,
  });
  assert.deepEqual(res.byDesktop.get('superlogical-rex'), { running: true, pidCount: 1, ramBytes: 2048 * 1024 });
});

// --- Detection ----------------------------------------------------------------------------

test('#273 detect: headless rex-server on Linux/WSL needs no desktop GUI', async () => {
  const home = HOME;
  const serverPath = path.join(home, '.local', 'bin', 'rex-server');
  const seen = [];
  const res = await scanDesktopApps({
    platform: 'linux',
    home,
    fs: makeVirtualFs([serverPath]),
    catalog: [REX],
    desktopDirs: [],
    pathEnv: '',
    hostArch: 'arm64',
    readElfArch: (p) => { seen.push(p); return 'arm64'; },
  });
  assert.equal(res.installed.length, 1);
  const app = res.installed[0];
  assert.equal(app.id, 'superlogical-rex');
  assert.equal(app.installed, true);
  assert.equal(app.headless, true);
  assert.equal(app.source, 'Headless server');
  assert.equal(app.installPath, serverPath);
  assert.equal(app.version, 'installed');
  assert.equal(app.arch, 'arm64');
  assert.equal(app.archStatus, 'native');
  assert.equal(app.archMismatch, false);
  assert.equal(app.launchAction, null);
  assert.deepEqual(app.companions, [
    {
      id: 'rex-server',
      name: 'rex-server',
      installed: true,
      path: serverPath,
      version: null,
      arch: 'arm64',
      hostArch: 'arm64',
      archStatus: 'native',
      archMismatch: false,
      archLabel: app.companions[0].archLabel,
    },
  ]);
  assert.deepEqual(seen, [serverPath]);
});

test('#273 detect: headless arch mismatch is reported from the server binary', async () => {
  const home = HOME;
  const res = await scanDesktopApps({
    platform: 'linux',
    home,
    fs: makeVirtualFs([path.join(home, '.local', 'bin', 'rex-server')]),
    catalog: [REX],
    desktopDirs: [],
    pathEnv: '',
    hostArch: 'arm64',
    readElfArch: () => 'x64',
    linuxX64EmulationSupported: false,
  });
  const app = res.installed[0];
  assert.equal(app.headless, true);
  assert.equal(app.arch, 'x64');
  assert.equal(app.archMismatch, true);
  assert.equal(app.companions[0].archMismatch, true);
  assert.equal(app.archStatus, 'incompatible');
  assert.match(app.archLabel, /x64/);
  assert.equal(app.archNote, null, 'Rex has no catalog arch note; the label carries the mismatch');
});

test('#273 detect: nothing installed stays not installed, with an empty companion record', async () => {
  const home = HOME;
  const res = await scanDesktopApps({
    platform: 'linux',
    home,
    catalog: [REX],
    desktopDirs: [],
    pathEnv: '',
    hostArch: 'x64',
    fs: makeVirtualFs([]),
  });
  assert.equal(res.installed.length, 0);
  const app = res.apps[0];
  assert.equal(app.installed, false);
  assert.equal(app.headless, undefined);
  assert.equal(app.companions.length, 1);
  assert.equal(app.companions[0].installed, false);
  assert.equal(app.companions[0].path, null);
  assert.equal(app.companions[0].arch, null);
});

test('#273 detect: a file without an execute bit is rejected (virtual fs)', () => {
  const serverPath = path.join(HOME, '.local', 'bin', 'rex-server');
  const detect = (mode) =>
    detectCompanionBinaries(REX, {
      platform: 'linux',
      home: HOME,
      hostArch: 'x64',
      readElfArch: () => 'x64',
      fs: makeVirtualFs([serverPath], { modes: { [serverPath]: mode } }),
    })[0];
  assert.equal(detect(0o100644).installed, false);
  assert.equal(detect(0o100755).installed, true);
  assert.equal(detect(0o100755).path, serverPath);
  // Windows has no POSIX mode bits, so the mode never rejects a Windows candidate.
  const winServer = REX_SERVER.winPaths[0];
  const [win] = detectCompanionBinaries(REX, {
    platform: 'win32',
    hostArch: 'x64',
    readPeArch: () => 'x64',
    fs: makeVirtualFs([winServer], { modes: { [winServer]: 0o100666 } }),
  });
  assert.equal(win.installed, true);
});

// Real files: Windows hosts report no execute bits, so this test runs on POSIX hosts only.
test('#273 detect: non-executable files, directories, and look-alike names are rejected', { skip: process.platform === 'win32' }, (t) => {
  const home = makeTempDir(t);
  const binDir = path.join(home, '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const detect = () =>
    detectCompanionBinaries(REX, { platform: 'linux', home, hostArch: 'x64', readElfArch: () => 'x64', fs: scopedToHome(home) });

  // Look-alike names: a bare `rex` or `rex-server.bak` is not `rex-server`.
  writeExecutable(path.join(binDir, 'rex'));
  writeExecutable(path.join(binDir, 'rex-server.bak'));
  assert.equal(detect()[0].installed, false);

  // A directory named rex-server.
  fs.mkdirSync(path.join(binDir, 'rex-server'));
  assert.equal(detect()[0].installed, false);
  fs.rmdirSync(path.join(binDir, 'rex-server'));

  // A regular ELF file without an execute bit.
  const elfStub = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), Buffer.from('superlogical rex-server\0')]);
  fs.writeFileSync(path.join(binDir, 'rex-server'), elfStub);
  fs.chmodSync(path.join(binDir, 'rex-server'), 0o644);
  assert.equal(detect()[0].installed, false);

  fs.chmodSync(path.join(binDir, 'rex-server'), 0o755);
  const [found] = detect();
  assert.equal(found.installed, true);
  assert.equal(found.path, path.join(binDir, 'rex-server'));
  assert.equal(found.arch, 'x64');
});

/** Real fs limited to one temp home, so a rex-server on the host running the tests never leaks in. */
function scopedToHome(home) {
  const root = path.resolve(home);
  return {
    ...fs,
    existsSync: (p) => path.resolve(p).startsWith(root + path.sep) && fs.existsSync(p),
    statSync: (p) => {
      if (!path.resolve(p).startsWith(root + path.sep)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.statSync(p);
    },
  };
}

test('#273 detect: entries without companionBinaries are untouched', () => {
  const ghostty = DESKTOP_CATALOG.find((entry) => entry.id === 'ghostty');
  assert.deepEqual(detectCompanionBinaries(ghostty, { platform: 'linux', home: HOME, fs: makeVirtualFs([]) }), []);
  assert.deepEqual(detectCompanionBinaries(null), []);
});

test('#273 detect: Linux GUI install surfaces rex-server alongside, not as headless', async () => {
  const gui = '/opt/Superlogical/Rex/rex';
  const server = '/usr/local/bin/rex-server';
  const res = await scanDesktopApps({
    platform: 'linux',
    home: HOME,
    catalog: [REX],
    desktopDirs: [],
    pathEnv: '',
    hostArch: 'x64',
    readElfArch: () => 'x64',
    fs: makeVirtualFs([gui, server]),
  });
  const app = res.installed[0];
  assert.equal(app.installPath, gui);
  assert.equal(app.headless, undefined);
  assert.equal(app.source, 'Linux binary');
  assert.deepEqual(app.launchAction, { type: 'exe', exePath: gui, label: 'Launch Superlogical Rex' });
  assert.equal(app.companions[0].installed, true);
  assert.equal(app.companions[0].path, server);
  assert.equal(app.companions[0].arch, 'x64');
});

function makeWinProbe(calls, versions) {
  return async (cmd, args) => {
    calls.push({ cmd, args });
    return {
      code: 0,
      stdout: JSON.stringify({
        appxOk: true,
        appx: [],
        exeVersions: versions,
      }),
    };
  };
}

const MOCK_PWSH = path.resolve('mock-pwsh');
const winOpts = (extra) => ({
  platform: 'win32',
  catalog: [REX],
  hostArch: 'arm64',
  readPeArch: () => 'arm64',
  resolveWindowsCommand: () => ({ path: MOCK_PWSH, isBatch: false }),
  resolveWindowsPowerShellExe: () => MOCK_PWSH,
  ...extra,
});

test('#273 detect: Windows rex-server.exe version and arch surface next to rex.exe', async () => {
  const gui = REX.exePaths[0];
  const server = REX_SERVER.winPaths[0];
  assert.match(server, /Superlogical[\\/]Rex[\\/]bin[\\/]rex-server\.exe$/);
  const calls = [];
  const res = await scanDesktopApps(
    winOpts({
      fs: makeVirtualFs([gui, server]),
      execCapture: makeWinProbe(calls, { [gui]: '1.4.0', [server]: 'v1.4.2' }),
    })
  );
  const app = res.installed[0];
  assert.equal(app.installPath, gui);
  assert.equal(app.version, '1.4.0');
  assert.equal(app.headless, undefined);
  assert.equal(app.launchAction.exePath, gui);
  assert.deepEqual(app.companions.map((c) => [c.id, c.installed, c.path, c.version, c.arch, c.archStatus]), [
    ['rex-server', true, server, '1.4.2', 'arm64', 'native'],
  ]);
  assert.equal(calls.length, 1, 'one batched metadata probe');
  for (const call of calls) {
    assert.ok(Array.isArray(call.args), 'argv array (shell: false)');
    assert.notEqual(path.basename(String(call.cmd)).toLowerCase(), 'rex-server.exe', 'the server binary is never run');
  }
});

test('#273 detect: Windows server-only install reports headless with the server version', async () => {
  const server = REX_SERVER.winPaths[0];
  const res = await scanDesktopApps(
    winOpts({
      fs: makeVirtualFs([server]),
      execCapture: makeWinProbe([], { [server]: '2.0.1' }),
    })
  );
  const app = res.installed[0];
  assert.equal(app.headless, true);
  assert.equal(app.version, '2.0.1');
  assert.equal(app.installPath, server);
  assert.equal(app.source, 'Headless server');
  assert.equal(app.launchAction, null);
  assert.equal(app.companions[0].version, '2.0.1');
});

test('#273 detect: Windows ignores a stray rex-server.exe outside the catalog paths', async () => {
  const res = await scanDesktopApps(
    winOpts({
      fs: makeVirtualFs(['C:\\Tools\\rex-server.exe', 'C:\\Tools\\rex.exe']),
      execCapture: makeWinProbe([], {}),
    })
  );
  assert.equal(res.installed.length, 0);
  assert.equal(res.apps[0].companions[0].installed, false);
});

test('#273 detect: macOS sync scan reports a headless rex-server', () => {
  const home = '/Users/dev';
  const serverPath = path.join(home, '.local', 'bin', 'rex-server');
  const res = scanMacDesktopApps({
    platform: 'darwin',
    home,
    fs: makeVirtualFs([serverPath]),
    appDirs: [path.join(home, 'Applications')],
    catalog: [REX],
    hostArch: 'arm64',
    readMachOArch: () => 'arm64',
  });
  const app = res.apps[0];
  assert.equal(app.installed, true);
  assert.equal(app.headless, true);
  assert.equal(app.installPath, serverPath);
  assert.equal(app.companions[0].arch, 'arm64');
});

test('#273 detect: an aborted scan returns the aborted result', async () => {
  const ac = new AbortController();
  ac.abort();
  const res = await scanDesktopApps({ platform: 'linux', home: HOME, catalog: [REX], signal: ac.signal });
  assert.equal(res.aborted, true);
  assert.deepEqual(res.apps, []);
});

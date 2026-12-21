import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditDiscover, readCli } from '../../scripts/qa-discover-ground-truth.mjs';
import { createProbe } from '../../scripts/lib/discover-ground-truth.mjs';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { DESKTOP_CATALOG, scanDesktopApps } from '../../src/desktop.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { IS_WSL } from '../../src/platform.js';
import { LEGACY_LINUX_REX_GUI_PATHS } from '../../src/rex-sandbox.js';
import { loadBundledRegistry } from '../../src/registry.js';

const bundle = loadBundledRegistry();

const cursor = bundle.apps.find(a => a.id === 'app-cursor');
const claude = bundle.apps.find(a => a.id === 'app-claude-desktop');
const row = (item, discoverKind = 'app', alreadyInstalled = false) => ({ ...item, discoverKind, alreadyInstalled });
const system = 'C:\\Windows\\System32';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-discover-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function compare(discover, overrides = {}) {
  return auditDiscover({
    discover, status: { desktopApps: [], harnesses: [], utilities: [] },
    catalog: DESKTOP_CATALOG, registry: { apps: [], harnesses: [], utilities: [] },
    platform: 'linux', isWsl: false, probe: () => null, ...overrides,
  });
}

test('false negatives and both directions of disagreement fail, even after a clean row', () => {
  const rows = [row({ id: 'util-node' }, 'utility', true), row(cursor), row(claude),
    row({ id: 'codex' }, 'cli', true), row({ id: 'claude' }, 'tui'), row({ id: 'util-gh' }, 'utility')];
  const status = {
    desktopApps: [{ id: claude.desktopId }], utilities: [{ id: 'util-gh' }, { id: 'util-node' }],
    harnesses: [{ id: 'codex', installed: false }, { id: 'claude', installed: true, category: 'Agent TUI' }],
  };
  const result = compare(rows, { status, probe: item => item.id === cursor.id ? 'Windows exe' : null });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.differences, [
    'app-cursor discover=false status=false OS=Windows exe',
    'app-claude-desktop discover=false status=true',
    'codex discover=true status=false', 'claude discover=false status=true', 'util-gh discover=false status=true',
  ]);
  assert.throws(() => compare([]), /Invalid Discover/);
  assert.throws(() => compare([cursor, { discoverKind: 'app' }]), /Invalid Discover/);
});

test('uncapped Discover hides installed apps and harnesses, keeps utilities and excludes unsupported rows', () => {
  const registry = { apps: [cursor, claude], utilities: [{ id: 'util-gh' }], harnesses: [] };
  const status = { desktopApps: [{ id: cursor.desktopId }], harnesses: [{ id: 'codex', installed: true }], utilities: [] };
  const rows = [row({ id: 'util-gh' }, 'utility'), row({ id: 'mcp-example' }, 'mcp')];
  assert.deepEqual(compare(rows, { registry, status }), { checked: 3, observed: 0, differences: [], exitCode: 0 });
  assert.deepEqual(compare(rows, { registry }).differences, ['app-cursor discover=true status=false']);
  assert.deepEqual(compare([row(cursor)], { registry }).differences, ['util-gh discover=missing']);
  assert.equal(compare(rows, { registry, isWsl: true }).checked, 1);
});

test('MSIX metadata seed passes through the real desktop scan and Discover catalog', async () => {
  const app = DESKTOP_CATALOG.find(entry => entry.id === claude.desktopId);
  const pkg = { Name: app.appxNames[0], PackageFamilyName: app.appxFamilyName, Version: '1.2.3.4' };
  const desktopInfo = await scanDesktopApps({
    platform: 'win32', catalog: [{ ...app, exePaths: [] }], cliCompanions: false,
    resolveWindowsCommand: () => null, resolveWindowsPowerShellExe: () => process.execPath,
    execCapture: () => ({ code: 0, stdout: JSON.stringify({ appxOk: true, appx: [pkg] }) }),
  });
  assert.equal(desktopInfo.installed[0]?.id, claude.desktopId);
  const registry = { apps: [claude], utilities: [], harnesses: [] };
  const discover = buildDiscoverCatalog({ desktopInfo, harnesses: [] }, {
    registry, platform: 'win32', isWsl: false, includeInstalledApps: true, hostProbes: false,
  });
  const probe = createProbe({ platform: 'win32', system, file: () => false,
    exec: file => file.endsWith('powershell.exe') ? pkg.PackageFamilyName : '' });
  assert.equal(probe(claude, app), 'Get-AppxPackage');
  const status = { desktopApps: desktopInfo.installed, harnesses: [], utilities: [] };
  assert.equal(compare(discover, { status, registry, probe, platform: 'win32' }).exitCode, 0);
  const [name, publisher] = pkg.PackageFamilyName.split('_');
  const fromRegistry = suffix => createProbe({ platform: 'win32', system, file: () => false,
    exec: file => file.endsWith('reg.exe') ? 'HKEY_CURRENT_USER\\Packages\\' + name + '_1.0.0.0_x64__' + suffix : '' });
  assert.equal(fromRegistry(publisher)(claude, app), 'HKCU AppModel');
  assert.equal(fromRegistry('unrelated')(claude, app), null);
});

test('native seeded CLI scan finds the same app as the independent host probe', { skip: IS_WSL }, t => {
  const home = fixture(t);
  const env = { ...process.env, HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'),
    HM_CONFIG_DIR: path.join(home, 'config'), HM_CACHE_DIR: path.join(home, 'cache') };
  delete env.HM_SANDBOX_ROOT;
  delete env.HM_REPRO_OVERLAY;
  const app = DESKTOP_CATALOG.find(entry => entry.id === cursor.desktopId);
  let expected;
  let metadata = app;
  if (process.platform === 'darwin') {
    const plist = path.join(home, 'Applications', app.macAppNames[0], 'Contents', 'Info.plist');
    writeFileAtomic(plist, '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.example.qa</string></dict></plist>');
    expected = 'app bundle';
  } else if (process.platform === 'win32') {
    const exe = path.join(env.LOCALAPPDATA, 'Programs', 'cursor', 'Cursor.exe');
    writeFileAtomic(exe, 'fixture');
    metadata = { ...app, exePaths: [exe] };
    expected = 'Windows exe';
  } else {
    writeFileAtomic(path.join(home, '.local/share/applications/cursor.desktop'), '[Desktop Entry]\nType=Application\nName=Cursor\nExec=/bin/true\n');
    expected = '.desktop';
  }
  const appDirs = [path.join(home, process.platform === 'darwin' ? 'Applications' : '.local/share/applications')];
  const probe = createProbe({ home, env, appDirs, brew: false, exec: (file, args, opts) =>
    file === '/usr/bin/plutil' ? spawnSync(file, args, { input: opts.input, encoding: 'utf8', shell: false }).stdout : '',
    file: file => (file === '/bin/true' || file.startsWith(home)) && fs.statSync(file, { throwIfNoEntry: false })?.isFile() });
  assert.equal(probe(cursor, metadata), expected);
  const discover = readCli('discover', ['all', '--limit', 'all'], env);
  const status = readCli('status', [], env);
  assert.ok(status.desktopApps.some(entry => entry.id === app.id));
  assert.ok(!discover.some(entry => entry.id === cursor.id && !entry.alreadyInstalled));
  assert.ok(discover.some(entry => entry.id === 'util-node' && entry.alreadyInstalled));
});

test('live offline CLI audit', { skip: !process.env.HM_QA_LIVE_DISCOVER }, () => {
  const script = fileURLToPath(new URL('../../scripts/qa-discover-ground-truth.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', shell: false, timeout: 300000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /OS evidence for [1-9]/);
});

test('Windows checks all install scopes and searches PATH for companion commands without using cwd', () => {
  const env = { ProgramFiles: 'C:\\Apps', LOCALAPPDATA: 'C:\\Local' };
  const app = { exePaths: ['C:\\Apps\\Fixture\\Fixture.exe'], companionBinaries: [
    { kind: 'cli', command: 'fixture' },
  ] };
  for (const root of [env.ProgramFiles, env.LOCALAPPDATA, env.LOCALAPPDATA + '\\Programs']) {
    const probe = createProbe({ platform: 'win32', system, env, exec: () => '',
      file: file => file === root + '\\Fixture\\Fixture.exe' });
    assert.equal(probe(cursor, app), 'Windows exe');
  }
  const probe = createProbe({ platform: 'win32', system, env,
    exec(file, args) {
      if (!file.endsWith('where.exe')) return '';
      assert.deepEqual(args, ['$PATH:fixture']);
      return 'C:\\Tools\\fixture.cmd\r\n';
    },
    file: file => file.endsWith('fixture.cmd'),
  });
  assert.equal(probe(cursor, app), 'where.exe');
});

test('macOS checks LaunchServices, bundle identity, stale records and separate Homebrew lists', t => {
  const home = fixture(t);
  const location = path.join(home, 'Renamed.app');
  const stale = path.join(home, 'Stale.app');
  writeFileAtomic(path.join(location, 'Contents', 'Info.plist'), 'fixture');
  const probe = createProbe({ platform: 'darwin', home, appDirs: [], brew: '/opt/homebrew/bin/brew',
    exec(file, args, options) {
      if (file.endsWith('lsregister')) return 'path: ' + stale + '\npath: ' + location;
      if (file.endsWith('plutil')) {
        assert.equal(String(options.input), 'fixture');
        return 'org.example.fixture.beta';
      }
      if (args.includes('--prefix')) return '/opt/homebrew';
      if (file.endsWith('brew')) return args.includes('--formula') ? 'fixture-cli\n' : 'fixture-app\n';
      return '';
    },
  });
  assert.equal(probe({}, { macBundleIds: ['org.example.fixture.*'] }), 'CFBundleIdentifier');
  assert.equal(probe({}, { macBundleIds: ['org.example.other'], macAppNames: ['Renamed.app'] }), null);
  assert.equal(probe({}, { macAppNames: ['Stale.app'] }), null);
  const brew = (...args) => probe({ installMac: { cmd: 'brew', args: ['install', ...args] } });
  assert.equal(brew('--cask', 'fixture-app'), 'brew cask');
  assert.equal(brew('fixture-cli'), 'brew formula');
  assert.equal(brew('fixture-app'), null);
});

test('Linux and WSL check both launcher roots, /opt, /usr/bin, npm-only utilities and safe commands', t => {
  const home = fixture(t);
  const appDirs = ['global', 'user'].map(dir => path.join(home, dir));
  for (const [i, dir] of appDirs.entries()) {
    writeFileAtomic(path.join(dir, 'qa-' + i + '.desktop'), '[Desktop Entry]\nExec=/bin/true\n');
  }
  writeFileAtomic(path.join(appDirs[0], 'hidden.desktop'), '[Desktop Entry]\nHidden=true\nExec=/bin/false\n');
  const calls = [];
  const probe = createProbe({ platform: 'linux', isWsl: true, home, appDirs,
    env: { PATH: '/mnt/c/Windows:/usr/bin' },
    file: file => ['/bin/true', '/bin/false', '/usr/bin/native', '/opt/tool/bin/tool', '/usr/bin/alt', '/usr/lib/node_modules/@qa/pkg/package.json'].includes(file),
    exec(file, args, opts) {
      assert.equal(file, '/bin/sh');
      assert.equal(opts.env.PATH, '/usr/bin');
      assert.equal(args[1], 'command -v "$1"');
      calls.push(args.at(-1));
      return args.at(-1) === 'alt' ? '/usr/bin/alt' : '';
    },
  });
  for (const id of ['qa-0', 'qa-1']) assert.equal(probe({ id }, { id }), '.desktop');
  assert.equal(probe({ id: 'hidden' }, { id: 'hidden' }), null);
  assert.equal(probe({ checkCmd: 'native' }), '/usr/bin');
  assert.equal(probe({ commands: ['tool'] }), '/opt');
  assert.equal(probe({ npmPkg: '@qa/pkg' }), 'global npm package');
  assert.equal(probe({ checkCmd: 'bad; echo', altCmds: ['../escape', '--help', 'alt'] }), 'command -v');
  assert.deepEqual(calls, ['native', 'tool', 'alt']);
  assert.deepEqual(compare([row({ id: 'private', commands: ['tool'] }, 'tui')], { probe }).differences,
    ['[custom tui] discover=false status=untracked OS=/opt']);
});

test('a stale Linux launcher cannot prove installation without its absolute Exec target', t => {
  const home = fixture(t);
  const app = { id: 'fixture' };
  writeFileAtomic(path.join(home, 'fixture.desktop'), '[Desktop Entry]\nExec="/opt/QA App/missing" %U\n');
  const probe = createProbe({ platform: 'linux', home, appDirs: [home], file: () => false });
  assert.equal(probe(app, app), null);
});

test('LaunchServices record IDs preserve live bundles and ignore trashed copies', t => {
  const home = fixture(t);
  const paths = ['Live.app', '.Trash/Old.app'].map(name => path.join(home, name));
  for (const dir of paths) writeFileAtomic(path.join(dir, 'Contents', 'Info.plist'), 'fixture');
  const probe = createProbe({ platform: 'darwin', home, appDirs: [], brew: false,
    exec: file => file.endsWith('lsregister') ? paths.map(p => 'path: ' + p + ' (0x1a2c)').join('\n') : 'org.example.fixture' });
  assert.equal(probe({}, { macAppNames: ['Live.app'] }), 'app bundle');
  assert.equal(probe({}, { macAppNames: ['Old.app'] }), null);
});

test('a Homebrew library without the expected CLI does not prove utility installation', t => {
  const home = fixture(t);
  const probe = createProbe({ platform: 'darwin', home, appDirs: [], brew: '/opt/homebrew/bin/brew',
    file: () => false, exec: (file, args) => args.includes('--prefix') ? '/opt/homebrew' : args.includes('--formula') ? 'fixture' : '' });
  assert.equal(probe({ checkCmd: 'fixture', installMac: { cmd: 'brew', args: ['install', 'fixture'] } }), null);
});

test('the POSIX rex command needs native binary evidence', { skip: process.platform === 'win32' }, t => {
  const home = fixture(t);
  const target = path.join(home, 'rex');
  for (const [content, expected] of [['#!/usr/bin/perl', null], ['\x7fELF', 'command -v']]) {
    writeFileAtomic(target, content);
    const native = createProbe({ platform: 'linux', home, appDirs: [], isWsl: false,
      exec: () => target, file: file => file === target });
    assert.equal(native({ checkCmd: 'rex' }), expected);
  }
});

test('Homebrew on PATH finds an unlinked formula under its reported prefix', t => {
  const probe = createProbe({ platform: 'darwin', home: fixture(t), appDirs: [], brew: 'brew',
    file: file => file === '/opt/example/opt/fixture/bin/tool',
    exec: (_, args) => args.includes('--prefix') ? '/opt/example\n' : args.includes('--formula') ? 'fixture' : '' });
  assert.equal(probe({ checkCmd: 'tool', installMac: { cmd: 'brew', args: ['install', 'fixture'] } }), 'brew formula');
});

test('a POSIX rex symlink proves a native install unless it targets the legacy Linux GUI', { skip: process.platform === 'win32' }, t => {
  const home = fixture(t);
  const link = path.join(home, 'rex');
  const target = path.join(home, 'native');
  writeFileAtomic(target, '\x7fELF');
  fs.chmodSync(target, 0o700);
  fs.symlinkSync(target, link);
  const check = () => createProbe({ platform: 'linux', home, appDirs: [], isWsl: false,
    exec: () => link, file: p => p === link && fs.statSync(p).isFile() })({ checkCmd: 'rex' });
  assert.equal(check(), 'command -v');
  const gui = fs.realpathSync(target);
  LEGACY_LINUX_REX_GUI_PATHS.add(gui);
  t.after(() => LEGACY_LINUX_REX_GUI_PATHS.delete(gui));
  assert.equal(check(), null);
});

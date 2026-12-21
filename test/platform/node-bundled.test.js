// #1413, #1433: All probes use a read-only in-memory tree, including Windows on POSIX hosts.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectBundledNode } from '../../src/node-bundled.js';
import { detectNodeRuntimeSync, resolveNodeRuntime } from '../../src/node-runtime.js';
import { collectNodeRuntimeItems } from '../../src/doctor/node-runtime.js';
import { buildNodeUpgradeGuidance, planNodeUpgradeFix } from '../../src/doctor-fix-node.js';
import { planDoctorFix } from '../../src/doctor-fixers.js';
import { printRuntimeFindings } from '../../src/cli/doctor/render-findings.js';

const bundledNodeAdvice = opts => inspectBundledNode(opts)?.advice ?? null;
const active = 'C:\\Data\\Hermes\\node';
const tools = 'C:\\Data\\Hermes\\tools';
const pinned = '@ECHO off\r\nIF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\hm.js" %*\r\n)';
const npmShim = 'SET "dp0=%~dp0"\r\nSET "_prog=%dp0%\\node.exe"\r\nendLocal & "%_prog%" "%dp0%\\hm.js" %*';

function tree(entries, win = false) {
  const p = win ? path.win32 : path.posix;
  const key = file => win ? file.toLowerCase() : file;
  const files = new Map();
  const calls = [];
  for (const [file, text] of Object.entries(entries)) {
    files.set(key(file), Buffer.from(text));
    for (let dir = p.dirname(file); dir !== p.dirname(dir); dir = p.dirname(dir)) files.set(key(dir), null);
  }
  const stat = file => {
    calls.push(file);
    const bytes = files.get(key(file));
    if (bytes === undefined) throw new Error('absent');
    return { size: bytes?.length, mode: 0o755, dev: 1, ino: 2,
      isDirectory: () => !bytes, isFile: () => Boolean(bytes), isSymbolicLink: () => false };
  };
  return {
    calls,
    realpathSync: { native: file => file },
    lstatSync: stat, fstatSync: stat, openSync: file => file, closeSync() {},
    readSync: (file, buf, offset, length, start) => files.get(key(file)).copy(buf, offset, start, start + length),
    opendirSync(dir) {
      const names = [...files.keys()].filter(file => p.dirname(file) === key(dir));
      return { closeSync() {}, readSync() {
        const file = names.shift();
        return file ? { name: p.basename(file), isDirectory: () => !files.get(file) } : null;
      } };
    },
  };
}

function windows(files, env = {}) {
  return {
    execPath: active + '\\node.exe', platform: 'win32', nodeVersion: '22.23.2',
    env: Object.freeze({ LocalAppData: 'C:\\Data', Path: active, ...env }),
    fsOps: tree(files, true), realpathSync: null, existsSync: () => false, homedir: null,
    ltsInfo: { status: 'unavailable' }, osPkgResolver: null, cwd: null,
  };
}

function posix(platform, files = {}, env = {}, execPath = '/fixture/.hermes/node/bin/node') {
  return {
    platform, execPath, nodeVersion: '26.15.0', now: Date.UTC(2026, 11, 20),
    env: Object.freeze({ HOME: '/fixture', PATH: '/fixture/.hermes/node/bin:/usr/bin', ...env }),
    homedir: '/fixture', fsOps: tree(files), realpathSync: null, existsSync: () => false,
    osPkgResolver: null, ltsInfo: { status: 'offline' }, cwd: null,
  };
}

test('#1433: standalone LTS advice reaches sync and async Doctor, CLI and manual fixes without host probes', async () => {
  for (const [opts, expected] of [
    [windows({}), /winget install -e --id OpenJS\.NodeJS\.LTS.*Machine PATH.*User PATH.*new terminal/],
    [posix('darwin'), /brew install node@26/],
    [posix('linux'), /fnm install --lts/],
    [posix('linux', {}, { WSL_DISTRO_NAME: 'test', PATH: '/mnt/c/Windows:/usr/bin' }), /fnm install --lts/],
  ]) {
    for (const report of [detectNodeRuntimeSync(opts), await resolveNodeRuntime(opts)]) {
      assert.equal(report.bundledOnly, true);
      assert.equal(report.upgrade.auto, false);
      assert.deepEqual(report.upgrade.steps, []);
      assert.deepEqual(report.upgrade.commands, []);
      const items = collectNodeRuntimeItems(report);
      assert.equal(items.length, 1);
      const [item] = items;
      assert.equal(item.kind, opts.platform === 'win32' ? 'node-eol' : 'node-bundled');
      assert.match(item.detail, /bundled by Hermes Agent.*break that app.*no standalone Node.js/);
      assert.match(item.detail, expected);
      assert.match(item.detail, /npm prefix -g.*standalone prefix.*npm install -g harness-mgr@latest/);
      assert.doesNotMatch(item.detail, /fixture|behind|hermes update/);
      const fix = await planDoctorFix(item);
      assert.equal(fix.status, 'skipped');
      assert.ok(fix.remediationSteps.join(' ').includes('npm install -g harness-mgr@latest'));
      const lines = [];
      printRuntimeFindings({ items }, { logWrapped: line => lines.push(line), logPath() {}, finishFinding() {} });
      assert.equal(lines.filter(line => line.includes('npm install -g harness-mgr@latest')).length, 1);
    }
    assert.ok(opts.fsOps.calls.every(file => !file.startsWith('/mnt/')));
  }
});

test('#1433: app-specific embedded paths qualify but ordinary project, manager and standalone paths do not', async () => {
  for (const opts of [
    { ...windows({}), execPath: 'D:\\Editor\\Resources\\node\\node.exe' },
    posix('darwin', {}, {}, '/Applications/Editor.app/Contents/Resources/node/bin/node'),
    posix('linux', {}, {}, '/opt/editor/embedded/node/bin/node'),
  ]) {
    const report = await resolveNodeRuntime(opts);
    assert.equal(report.manager.id, 'bundled');
    assert.equal(report.bundledOnly, true);
    assert.match(report.upgrade.notes[0], /bundled by another app/);
    const [item] = collectNodeRuntimeItems(report);
    const fix = planNodeUpgradeFix(item);
    assert.match(fix.reason, /bundled by another app.*Leave the bundle intact/);
    assert.doesNotMatch(fix.reason, /upgrade Node.js with/);
  }
  for (const file of ['/opt/node/bin/node', '/fixture/projects/editor/node/bin/node', '/usr/bin/node',
    '/fixture/.nvm/versions/node/v26.0.0/bin/node', '/opt/editor/embedded/../bin/node']) {
    const opts = posix('linux', {}, {}, file);
    assert.equal(inspectBundledNode(opts), null);
    assert.deepEqual(opts.fsOps.calls, []);
  }
});

test('#1433: existing standalone binaries suppress install advice even without version metadata or on older releases', async () => {
  for (const file of [
    'C:\\Program Files\\nodejs\\node.exe', 'C:\\profile\\scoop\\apps\\nodejs-lts\\current\\node.exe',
    'D:\\scoop\\apps\\nodejs\\22.1.0\\node.exe', 'C:\\Data\\Volta\\tools\\image\\node\\22.0.0\\node.exe',
    'D:\\nvm\\v22.0.0\\node.exe', 'C:\\Data\\mise\\installs\\node\\24.0.0\\node.exe',
  ]) {
    const opts = windows({ [file]: 'binary' }, { USERPROFILE: 'C:\\profile', SCOOP: 'D:\\scoop', NVM_HOME: 'D:\\nvm' });
    assert.equal(inspectBundledNode(opts), null, file);
  }
  for (const file of [
    '/usr/bin/node', '/usr/local/bin/node', '/opt/homebrew/bin/node', '/opt/homebrew/opt/node@22/bin/node', '/opt/homebrew/Cellar/node/22.0.0/bin/node',
    '/fixture/.nvm/versions/node/v22.1.0/bin/node', '/fixture/.local/share/fnm/node-versions/v24.0.0/installation/bin/node',
    '/fixture/.volta/tools/image/node/24.1.0/bin/node', '/fixture/.local/share/mise/installs/node/24.1.0/bin/node',
    '/custom/bin/node',
  ]) {
    const opts = posix('darwin', { [file]: 'binary' }, { PATH: '/custom/bin' });
    assert.deepEqual(collectNodeRuntimeItems(await resolveNodeRuntime(opts)), [], file);
  }
});

test('#1433: outdated and current versions each produce a single accurate finding', async () => {
  for (const nodeVersion of ['26.14.0', '26.15.0']) {
    const opts = { ...posix('linux'), nodeVersion, ltsInfo: { activeLts: { major: 26, version: '26.15.0' } } };
    const items = collectNodeRuntimeItems(await resolveNodeRuntime(opts));
    assert.equal(items.length, 1);
    assert.equal(items[0].kind, nodeVersion === '26.14.0' ? 'node-outdated' : 'node-bundled');
    assert.equal(items[0].detail.split('npm install -g harness-mgr@latest').length, 2);
  }
});

test('#1433: PATH aliases to the active app and other app bundles do not count as standalone', async () => {
  for (const [target, only] of [['/fixture/.hermes/node/bin/node', true], ['/opt/node/bin/node', false]]) {
    const opts = posix('linux', {
      '/usr/bin/node': 'link', [target]: 'binary', '/opt/editor/embedded/bin/node': 'other',
    }, { PATH: '/usr/bin:/opt/editor/embedded/bin' });
    opts.fsOps.realpathSync.native = file => file === '/usr/bin/node' ? target : file;
    const items = collectNodeRuntimeItems(await resolveNodeRuntime(opts));
    assert.deepEqual(items.map(item => item.kind), only ? ['node-bundled'] : []);
  }
});

test('#1433: older Hermes tools on PATH are bundled, including aliases', async () => {
  const winDir = tools + '\\node-22.1.0-win-x64';
  const bin = '/fixture/.hermes/tools/node-v22.1.0-linux-x64/bin';
  const mac = posix('darwin', { '/usr/local/bin/node': 'link', '/fixture/.hermes/tools/node-24.0.0/bin/node': 'binary' });
  mac.fsOps.realpathSync.native = file => file === '/usr/local/bin/node' ? '/fixture/.hermes/tools/node-24.0.0/bin/node' : file;
  for (const opts of [
    windows({ [winDir + '\\node.exe']: 'binary' }, { Path: active + ';' + winDir }),
    posix('linux', { [bin + '/node']: 'binary' }, { PATH: bin }),
    mac,
  ]) {
    assert.equal(inspectBundledNode(opts)?.bundledOnly, true, opts.platform);
    for (const report of [detectNodeRuntimeSync(opts), await resolveNodeRuntime(opts)]) {
      assert.equal(report.bundledOnly, true, opts.platform);
      assert.match(collectNodeRuntimeItems(report)[0].detail, /no standalone Node.js/);
    }
  }
});

test('#1433: a newer LTS takes precedence over standalone install advice, including a pinned shim', async () => {
  for (const file of [tools + '\\node-26.1.0\\node.exe', 'C:\\Data\\Volta\\tools\\image\\node\\26.1.0\\node.exe']) {
    const opts = windows({ [active + '\\hm.cmd']: pinned, [file]: 'binary' });
    for (const report of [detectNodeRuntimeSync(opts), await resolveNodeRuntime(opts)]) {
      const items = collectNodeRuntimeItems(report);
      assert.equal(items.length, 1);
      assert.equal(report.bundledOnly, false);
      assert.match(items[0].detail, /Found Node.js v26.1.0.*hm.cmd pins/);
      assert.doesNotMatch(items[0].detail, /no standalone|winget install|harness-mgr@latest/);
    }
  }
});

test('#1433: manual handoff retains safe guidance without the full runtime report', () => {
  const steps = buildNodeUpgradeGuidance({ kind: 'node-bundled' });
  assert.match(steps[0], /Leave the app bundle intact.*standalone Node.js LTS/);
  assert.match(steps[1], /npm prefix -g.*npm install -g harness-mgr@latest/);
  assert.match(steps[2], /hm doctor/);
});

test('#1413: offline Doctor shows both paths and manual two-step remediation for an npm-pinned hm.cmd', async () => {
  const other = tools + '\\node-26.15.0-win-x64\\node.exe';
  for (const shim of [pinned, npmShim]) {
    const opts = windows({ [active + '\\hm.cmd']: shim, [other]: 'node' }, { Path: '"C:\\DATA\\Hermes\\node";C:\\bin' });
    const [item] = collectNodeRuntimeItems(await resolveNodeRuntime(opts));
    assert.equal(item.kind, 'node-eol');
    assert.equal(item.path, opts.execPath);
    assert.ok(item.detail.includes(opts.execPath));
    assert.ok(item.detail.includes(other));
    assert.match(item.detail, /hm\.cmd pins %~dp0\\node\.exe/);
    assert.match(item.detail, /Reordering PATH alone will not switch.*1\. Put Node 26 LTS first on PATH.*2\. Reinstall harness-mgr into that prefix/);
    const fix = planNodeUpgradeFix(item);
    assert.equal(fix.status, 'skipped');
    assert.equal(fix.fixTier, 'manual-guided');
    assert.match(fix.remediationSteps.join(' '), /npm install -g harness-mgr/);
    assert.deepEqual(item.nodeRuntime.upgrade.steps, []);
    assert.equal(opts.env.Path, '"C:\\DATA\\Hermes\\node";C:\\bin');
  }
});

test('#1413: Program Files version resource and earlier launchers determine Windows advice', () => {
  const other = 'D:\\Program Files\\nodejs\\node.exe';
  const version = Buffer.from('VS_VERSION_INFO\0Node.js\0FileVersion\0\0' + '26.0.0\0', 'utf16le');
  for (const first of ['hm.cmd', 'hm.exe', 'hm.bat']) {
    const opts = windows({
      [other]: version, [active + '\\hm.cmd']: pinned, ['C:\\first\\' + first]: pinned,
    }, { ProgramFiles: 'D:\\Program Files', Path: 'C:\\first;' + active });
    const note = bundledNodeAdvice(opts);
    assert.ok(note.includes(other));
    assert.doesNotMatch(note, /pins|Reinstall/);
  }
  for (const shim of ['node hm.js', 'REM "%~dp0\\node.exe" hm.js', 'IF EXIST "%~dp0\\node.exe" echo ok', pinned.padEnd(32769)]) {
    assert.doesNotMatch(bundledNodeAdvice(windows({ [active + '\\hm.cmd']: shim })), /hm.cmd pins/);
  }
  assert.match(bundledNodeAdvice(windows({ [active + '\\hm.cmd']: pinned })), /winget.*hm\.cmd pins/);
});

test('#1413: Windows manager roots and custom paths work without executing candidates', () => {
  for (const file of [
    'C:\\Roaming\\fnm\\node-versions\\v26.1.0\\installation\\node.exe',
    'C:\\Data\\Volta\\tools\\image\\node\\26.1.0\\node.exe',
    'D:\\mise\\installs\\node\\26.1.0\\node.exe',
  ]) {
    const opts = windows({ [file]: 'node' }, { APPDATA: 'C:\\Roaming', MISE_DATA_DIR: 'D:\\mise' });
    assert.ok(bundledNodeAdvice(opts).includes(file));
  }
});

test('#1413: Linux, macOS and WSL find local versions, hide home paths and ignore Windows mounts', async () => {
  for (const [platform, rel] of [
    ['linux', '.local/share/fnm/node-versions/v26.0.0/installation/bin/node'],
    ['darwin', '.volta/tools/image/node/26.1.0/bin/node'],
    ['linux', '.local/share/mise/installs/node/26.1.0/bin/node'],
    ['linux', '.hermes/tools/node-v26.1.0-linux-x64/bin/node'],
    ['linux', '.nvm/versions/node/v26.1.0/bin/node'],
  ]) {
    const home = '/fixture';
    const opts = {
      platform, execPath: home + '/.hermes/node/bin/node', nodeVersion: '24.1.0',
      env: Object.freeze({ HOME: home, PATH: '/mnt/c/Windows:/usr/bin', WSL_DISTRO_NAME: 'test' }),
      fsOps: tree({ [home + '/' + rel]: 'node' }), homedir: home,
      realpathSync: null, existsSync: () => false, osPkgResolver: null, ltsInfo: {}, cwd: null,
    };
    const [item] = collectNodeRuntimeItems(await resolveNodeRuntime(opts));
    assert.ok(item.detail.includes('~/.hermes/node/bin/node'));
    assert.ok(item.detail.includes('~/' + rel), item.detail);
    assert.doesNotMatch(item.detail, /fixture|hm\.cmd|Reinstall/);
    assert.ok(opts.fsOps.calls.every(file => !file.startsWith('/mnt/')));
  }
});

test('#1413: header evidence excludes stale labels, old, non-LTS and pre-release versions', () => {
  const opts = { platform: 'linux', execPath: '/opt/custom/node/bin/node', env: { HERMES_HOME: '/opt/custom' } };
  for (const [major, lts, release] of [[22, 1, 1], [27, 0, 1], [26, 1, 0], [26, 1, 1]]) {
    const fsOps = tree({
      '/usr/local/bin/node': 'node',
      '/usr/local/include/node/node_version.h': [
        '#define NODE_MAJOR_VERSION ' + major, '#define NODE_MINOR_VERSION 12', '#define NODE_PATCH_VERSION 1',
        '#define NODE_VERSION_IS_LTS ' + lts, '#define NODE_VERSION_IS_RELEASE ' + release,
      ].join('\n'),
    });
    const note = bundledNodeAdvice({ ...opts, fsOps });
    if (major === 26 && release) assert.match(note, /v26\.12\.1 at \/usr\/local\/bin\/node/);
    else assert.equal(note, null);
  }
});

test('#1413: reject unsafe roots, unknown versions, changed files and links', () => {
  const opts = windows({
    [tools + '\\node-26.0.0-rc.1\\node.exe']: 'node',
    [tools + '\\node-27.0.0\\node.exe']: 'node',
    [tools + '\\node-24.0.0\\node.exe']: 'node',
    [tools + '\\node-26.0.0\\README']: 'missing binary',
    [active + '\\hm.cmd']: pinned,
  }, { FNM_DIR: '..\\escape', VOLTA_HOME: '\\\\remote\\share', MISE_DATA_DIR: 'D:\\data\\..\\other' });
  opts.fsOps.fstatSync = file => ({ ...opts.fsOps.lstatSync(file), ino: 99 });
  assert.doesNotMatch(bundledNodeAdvice(opts), /Found Node|hm.cmd pins/);
  assert.ok(opts.fsOps.calls.every(file => !/remote|escape|other/.test(file)));
  const linked = windows({ [tools + '\\node-26.1.0\\node.exe']: 'node' });
  linked.fsOps.realpathSync.native = file => file === linked.execPath ? file : 'C:\\outside\\node.exe';
  assert.doesNotMatch(bundledNodeAdvice(linked), /Found Node/);
});

test('#1413: no probes for non-bundled or sandboxed Node', async () => {
  for (const overrides of [{ execPath: 'C:\\other\\node.exe' },
    { env: { HM_DISABLE_HOST_DISCOVERY: '1' } }, { env: { HM_SANDBOX_ROOT: 'C:\\sandbox' } }]) {
    const opts = { ...windows({}), ...overrides };
    await resolveNodeRuntime(opts);
    assert.deepEqual(opts.fsOps.calls, []);
  }
});

test('#1413: the CLI reports shadowing before dispatch on Node 22 and keeps project checks isolated', () => {
  const script = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  // The preload supplies a synthetic Windows installation only to the child process.
  const preload = `
    import { registerHooks } from 'node:module';
    import path from 'node:path';
    Object.defineProperty(process.versions, 'node', { value: '22.23.2' });
    Object.defineProperty(process, 'execPath', { value: ${JSON.stringify(active + '\\node.exe')} });
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const io = (${tree.toString()})(${JSON.stringify({
      [tools + '\\node-26.0.0\\node.exe']: 'node',
      [active + '\\hm.cmd']: npmShim,
    })}, true);
    globalThis.fixture = io;
    delete String.prototype.replaceAll;
    registerHooks({ resolve(specifier, context, next) {
      if (process.argv[2] === 'help' && specifier.endsWith('/node-bundled.js')) throw new Error('probe unavailable');
      if (specifier === 'node:fs' && context.parentURL?.endsWith('/src/node-bundled.js')) {
        const source = "import { constants } from 'node:fs'; export default { constants, ...globalThis.fixture };";
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
      }
      return next(specifier, context);
    } });
  `;
  for (const args of [['doctor'], ['doctor', '--project'], ['--version'], ['status'], ['help']]) {
    const fixture = args[0] === 'status' ? preload.replace('node-26.0.0', 'node-22.0.0') : preload;
    const res = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(fixture), script, ...args], {
      shell: false, encoding: 'utf8', timeout: 15000,
      env: { PATH: active, LOCALAPPDATA: 'C:\\Data', SystemRoot: process.env.SystemRoot },
    });
    assert.ifError(res.error);
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /^Unsupported: Node.js v22\.23\.2 detected\./);
    if (args.join(' ') === 'doctor') {
      assert.ok(res.stderr.includes(active + '\\node.exe'));
      assert.ok(res.stderr.includes(tools + '\\node-26.0.0\\node.exe'));
      assert.match(res.stderr, /Reordering PATH alone will not switch/);
      assert.doesNotMatch(res.stderr, /winget install/);
    } else if (args[0] === 'status') {
      assert.match(res.stderr, /winget install -e --id OpenJS.NodeJS.LTS/);
      assert.match(res.stderr, /hm.cmd pins/);
      assert.equal(res.stderr.split('npm install -g harness-mgr@latest').length, 2);
      assert.doesNotMatch(res.stderr, /Upgrade Node.js at|Found Node/);
    } else {
      assert.match(res.stderr, /requires Node.js >= 26.0.0/);
      assert.doesNotMatch(res.stderr, /Hermes|hm\.cmd|probe unavailable/);
    }
  }
});

test('#1413: npm shell shim in the active bin directory pins its sibling node', () => {
  const bin = '/opt/.hermes/node/bin';
  const note = bundledNodeAdvice({
    platform: 'linux', execPath: bin + '/node', env: { PATH: bin },
    fsOps: tree({ [bin + '/hm']: '#!/bin/sh\n  exec "$basedir/node" "$basedir/hm.js" "$@"' }),
  });
  assert.match(note, /hm pins \$basedir\/node.*Reinstall harness-mgr/);
});

test('#1413: a stale Windows install directory cannot override an older FileVersion', () => {
  const file = tools + '\\node-26.1.0\\node.exe';
  const resource = Buffer.from('VS_VERSION_INFO\0Node.js\0FileVersion\0' + '22.1.0\0', 'utf16le');
  assert.doesNotMatch(bundledNodeAdvice(windows({ [file]: resource })), /Found Node/);
});

test('#1413: empty Windows entries do not hide a pin, and uncertain shim precedence keeps conditional reinstall advice', () => {
  const uncertain = { Path: '%ROOT%;' + active };
  assert.doesNotMatch(bundledNodeAdvice(windows({ [active + '\\hm.cmd']: 'node hm.js' }, uncertain)), /pins/);
  const oversized = { [active + '\\hm.cmd']: pinned.padEnd(32769) };
  assert.doesNotMatch(bundledNodeAdvice(windows(oversized, uncertain)), /hm.cmd pins/);
  const unknown = windows({ ...oversized, [tools + '\\node-26.1.0\\node.exe']: 'node' });
  assert.match(bundledNodeAdvice(unknown), /could not determine.*Reinstall/);
  const unpinned = windows({ [tools + '\\node-26.1.0\\node.exe']: 'node' }, uncertain);
  assert.doesNotMatch(bundledNodeAdvice(unpinned), /Reinstall/);
  const files = { [active + '\\hm.cmd']: pinned, [tools + '\\node-26.1.0\\node.exe']: 'node' };
  assert.match(bundledNodeAdvice(windows(files, { Path: 'C:\\bin;;' + active })), /hm\.cmd pins/);
  for (const Path of ['C:\\bin;'.repeat(48) + active, '\\\\remote\\share;' + active, '%ROOT%;' + active]) {
    const opts = windows(files, { Path });
    const note = bundledNodeAdvice(opts);
    assert.match(note, /could not determine.*reordering PATH alone will not switch.*Reinstall harness-mgr/);
    assert.doesNotMatch(note, /hm\.cmd pins/);
    assert.ok(opts.fsOps.calls.every(file => !file.includes('remote')));
  }
  assert.match(bundledNodeAdvice(windows({ [active + '\\hm.cmd']: pinned }, { Path: '%ROOT%;' + active })), /Reinstall/);
});

test('#1413: Homebrew revisions retain their disk path and other profiles do not map to the current home', () => {
  const exe = '/opt/homebrew/Cellar/node/26.1.0_1/bin/node';
  const note = bundledNodeAdvice({
    platform: 'darwin', execPath: '/Users/fixture/.hermes/node/bin/node',
    env: { HOME: '/Users/current', PATH: '/usr/bin' }, fsOps: tree({ [exe]: 'node' }),
  });
  assert.ok(note.includes('v26.1.0 at ' + exe));
  assert.ok(note.includes('/Users/<user>/.hermes/node/bin/node'));
  assert.doesNotMatch(note, /fixture|~\//);
});

test('#1433: startup and both Doctor probes recognize Windows aliases without following linked shims', async () => {
  const alias = 'C:\\Alias';
  const opts = windows({ [active + '\\hm.cmd']: pinned }, { Path: alias });
  opts.execPath = alias + '\\node.exe';
  opts.realpathSync = opts.fsOps.realpathSync.native = file => file.replace(alias, active);
  assert.match(inspectBundledNode(opts).advice, /hm\.cmd pins/);
  for (const report of [detectNodeRuntimeSync(opts), await resolveNodeRuntime(opts)]) {
    assert.equal(report.bundledOnly, true);
    assert.match(report.upgrade.notes[0], /hm\.cmd pins/);
  }
  const offPath = windows({ [active + '\\hm.cmd']: pinned }, { Path: 'C:\\bin' });
  assert.match(inspectBundledNode(offPath).advice, /could not determine.*If it pins/);
});

// #1413: All probes use a read-only in-memory tree, including Windows on POSIX hosts.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bundledNodeAdvice } from '../../src/node-bundled.js';
import { resolveNodeRuntime } from '../../src/node-runtime.js';
import { collectNodeRuntimeItems } from '../../src/doctor/node-runtime.js';
import { planNodeUpgradeFix } from '../../src/doctor-fix-node.js';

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
    assert.equal(bundledNodeAdvice(windows({ [active + '\\hm.cmd']: shim })), null);
  }
  assert.match(bundledNodeAdvice(windows({ [active + '\\hm.cmd']: pinned })), /install it if needed/);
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
  assert.equal(bundledNodeAdvice(opts), null);
  assert.ok(opts.fsOps.calls.every(file => !/remote|escape|other/.test(file)));
  const linked = windows({ [tools + '\\node-26.1.0\\node.exe']: 'node' });
  linked.fsOps.realpathSync.native = () => 'C:\\outside\\node.exe';
  assert.equal(bundledNodeAdvice(linked), null);
});

test('#1413: no probes for supported, non-bundled or sandboxed Node', async () => {
  for (const overrides of [{ nodeVersion: '26.0.0' }, { execPath: 'C:\\other\\node.exe' },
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
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === 'node:fs' && context.parentURL?.endsWith('/src/node-bundled.js')) {
        const source = "import { constants } from 'node:fs'; export default { constants, ...globalThis.fixture };";
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
      }
      return next(specifier, context);
    } });
  `;
  for (const args of [['doctor'], ['doctor', '--project'], ['--version']]) {
    const res = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), script, ...args], {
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
    } else assert.doesNotMatch(res.stderr, /Hermes|hm\.cmd/);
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
  assert.equal(bundledNodeAdvice(windows({ [file]: resource })), null);
});

test('#1413: empty Windows entries do not hide a pin, and uncertain shim precedence keeps conditional reinstall advice', () => {
  const uncertain = { Path: '%ROOT%;' + active };
  assert.equal(bundledNodeAdvice(windows({ [active + '\\hm.cmd']: 'node hm.js' }, uncertain)), null);
  const oversized = { [active + '\\hm.cmd']: pinned.padEnd(32769) };
  assert.match(bundledNodeAdvice(windows(oversized, uncertain)), /could not determine.*Reinstall/);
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

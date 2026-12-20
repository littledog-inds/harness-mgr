import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { classifyNodeManager, NODE_LTS_CACHE_TTL_MS } from '../../src/node-runtime.js';
import { buildUtilityUpdateAction, checkUtilityLatestVersions, getInstalledUtilitiesAsync } from '../../src/utilities.js';
import { attachCachedNodeUtility } from '../../src/node-utility.js';
import { findSystemTar, updateNodeTarball } from '../../src/node-tarball-update.js';
import { updateHostHarness } from '../../src/updater.js';
import { resolveStatusBadgeKey } from '../../src/tui/lists.js';
import { rmTemp } from '../helpers/rm-temp.js';

const version = '26.1.0';
const old = '22.1.0';
const posix = { skip: !['linux', 'darwin'].includes(process.platform) };
const utility = { id: 'util-node', kind: 'utility', name: 'Node.js', installed: true, version: old };
const cli = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));

function temp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-node-')));
  t.after(() => rmTemp(dir));
  return dir;
}

function cached(t) {
  const cacheDir = temp(t);
  fs.writeFileSync(path.join(cacheDir, 'node-lts.json'), JSON.stringify({
    schemaVersion: 1, fetchedAt: new Date().toISOString(), activeLts: { version }, latestByMajor: {},
  }), { mode: 0o600 });
  return { cacheDir, env: {}, cwd: null, realpathSync: null, existsSync: () => false };
}

test('Node utility builds the owning manager steps or gives manual guidance', (t) => {
  const opts = cached(t);
  for (const [platform, activePath, manager, expected, guidance] of [
    ['win32', 'C:/Users/test/scoop/apps/nodejs-lts/current/node.exe', 'scoop', ['update', 'nodejs-lts']],
    ['win32', 'C:/Program Files/nodejs/node.exe', 'winget', ['upgrade', '--id', 'OpenJS.NodeJS.LTS', '-e']],
    ['darwin', '/opt/homebrew/Cellar/node@26/26.0.0/bin/node', 'brew', ['upgrade', 'node@26']],
    ['darwin', '/usr/local/Cellar/node/22.1.0/bin/node', 'brew', null, /install node@26/],
    ['linux', '/home/test/.volta/tools/image/node/22.1.0/bin/node', 'volta', ['install', 'node@lts']],
    ['linux', '/home/test/.local/share/mise/installs/node/22.1.0/bin/node', 'mise', ['use', '-g', 'node@lts']],
    ['linux', '/home/test/.nvm/versions/node/v22.1.0/bin/node', 'nvm', null, /nvm install --lts/],
    ['linux', '/home/test/.asdf/installs/nodejs/22.1.0/bin/node', 'asdf', null, /asdf install nodejs 26.1.0/],
    ['linux', '/usr/bin/node', 'apt', null, /sudo apt-get install --only-upgrade nodejs/],
    ['linux', '/usr/local/lib/nodejs/node-v22.1.0-linux-x64/bin/node', 'tarball', null, /SHASUMS256.txt/],
  ]) {
    const options = { ...opts, platform, activePath, homeDir: platform === 'win32' ? 'C:/Users/test' : '/home/test', wingetPackageId: 'OpenJS.NodeJS.LTS',
      osPkgResolver: { resolve: () => ({ manager: 'apt', packageName: 'nodejs' }) } };
    const row = { ...utility, activePath };
    attachCachedNodeUtility(row, options);
    assert.equal(row.nodeRuntime.managerId, manager);
    assert.equal(row.latestVersion, version);
    assert.equal(row.outdated, true);
    assert.deepEqual(buildUtilityUpdateAction(row, 'path', options), row.updateAction);
    assert.deepEqual(row.updateAction?.args ?? null, expected);
    if (guidance) assert.match(row.updateGuidance, guidance);
  }
});

test('fnm runs both allowlisted steps and stops on failure or tampering', async (t) => {
  const row = { ...utility, activePath: '/home/test/.local/share/fnm/node-versions/v22.1.0/installation/bin/node' };
  attachCachedNodeUtility(row, { ...cached(t), platform: 'linux', homeDir: '/home/test' });
  for (const fail of [false, true]) {
    const calls = [];
    const result = await updateHostHarness(row, () => {}, { runCommand: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { ok: !fail };
    } });
    assert.equal(result.ok, !fail);
    assert.deepEqual(calls, [['fnm', 'install', '--lts'], ...fail ? [] : [['fnm', 'default', 'lts-latest']]]);
  }
  row.updateAction.upgradeSteps[0].args.push('--unexpected');
  let calls = 0;
  const res = await updateHostHarness(row, () => {}, { runCommand: () => { calls++; } });
  assert.equal(res.ok, false);
  assert.equal(calls, 0);
});

test('Node utility refresh uses the Active LTS TTL and stale offline data', async (t) => {
  const cacheDir = temp(t);
  const opts = { cacheDir, env: {}, platform: 'linux', realpathSync: null, homeDir: '/home/test', now: Date.now() };
  const row = { ...utility, activePath: '/home/test/.volta/tools/image/node/22.1.0/bin/node' };
  attachCachedNodeUtility(row, opts);
  let requests = 0;
  const fetchFn = async (url) => {
    requests++;
    assert.equal(url, 'https://nodejs.org/dist/index.json');
    return Response.json([{ version: 'v27.0.0', lts: false }, { version: 'v' + version, lts: 'Test' }]);
  };
  const refresh = (extra) => checkUtilityLatestVersions([row], { ...opts, fetchFn, ...extra });
  await refresh({ cacheOnly: true });
  assert.deepEqual([requests, row.latestVersion], [0, null]);
  await refresh({});
  assert.deepEqual([row.latestVersion, row.outdated, row.updateStatus], [version, true, 'outdated']);
  assert.equal(resolveStatusBadgeKey({ ...row, itemKind: 'utility' }), 'outdated');
  row.version = version;
  await refresh({ now: opts.now + NODE_LTS_CACHE_TTL_MS - 1 });
  assert.deepEqual([requests, row.outdated, row.updateStatus], [1, false, 'up-to-date']);
  row.version = '27.0.0';
  await refresh({ now: opts.now + NODE_LTS_CACHE_TTL_MS, env: { HM_OFFLINE: '1' } });
  assert.deepEqual([requests, row.latestVersion, row.updateStatus], [1, version, 'ahead']);
  await refresh({ now: opts.now + NODE_LTS_CACHE_TTL_MS });
  assert.equal(requests, 2);
});

function fixture(t, includeCorepack = true) {
  const home = temp(t);
  const share = path.join(home, '.local', 'share');
  const bin = path.join(home, '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const name = (v) => `node-v${v}-${process.platform}-${process.arch}`;
  function makeTree(parent, v, corepack) {
    const root = path.join(parent, name(v));
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'bin/node'), '#!/bin/sh\necho v' + v + '\n', { mode: 0o755 });
    for (const tool of ['npm', 'npx', ...(corepack ? ['corepack'] : [])]) {
      fs.symlinkSync('node', path.join(root, 'bin', tool));
    }
    return root;
  }
  const previous = makeTree(share, old, true);
  const tools = ['node', 'npm', 'npx', 'corepack'];
  for (const tool of tools) fs.symlinkSync(path.join('..', 'share', name(old), 'bin', tool), path.join(bin, tool));
  const build = temp(t);
  makeTree(build, version, includeCorepack);
  const archive = execFileSync(findSystemTar(), ['-czf', '-', name(version)], { cwd: build });
  const digest = createHash('sha256').update(archive).digest('hex');
  const filename = name(version) + '.tar.gz';
  const sums = digest + '  ' + filename + '\n';
  const base = 'https://nodejs.org/dist/v' + version + '/';
  const fetchFn = async (url) => {
    if (url === base + 'SHASUMS256.txt') return new Response(sums);
    assert.equal(url, base + filename);
    return new Response(archive);
  };
  return { home, share, bin, previous, archive, dest: path.join(share, name(version)), active: path.join(bin, 'node'), tools, fetchFn, sums };
}

test('scan and update a standalone tarball with real extraction and atomic replacement', posix, async (t) => {
  const f = fixture(t, false);
  const opts = { ...cached(t), homeDir: f.home, env: { HOME: f.home, PATH: f.bin }, onlyIds: ['util-node'] };
  delete opts.realpathSync;
  const [row] = await getInstalledUtilitiesAsync(opts);
  assert.deepEqual([row.version, row.latestVersion, row.source, row.nodeRuntime.managerId], [old, version, 'standalone tarball', 'tarball']);
  const before = fs.lstatSync(f.active).ino;
  const result = await updateHostHarness(row, () => {}, { homeDir: f.home, fetchFn: f.fetchFn });
  assert.equal(result.ok, true, result.error);
  for (const tool of ['node', 'npm', 'npx']) assert.equal(fs.readlinkSync(path.join(f.bin, tool)), path.join(f.dest, 'bin', tool));
  assert.notEqual(fs.lstatSync(f.active).ino, before);
  assert.deepEqual(fs.readdirSync(f.bin).sort(), ['node', 'npm', 'npx']);
  assert.ok(fs.existsSync(path.join(f.previous, 'bin/node')));
});

test('a checksum mismatch, unrelated command, or partial swap leaves the previous release usable', posix, async (t) => {
  for (const mode of ['checksum', 'conflict', 'partial']) {
    const f = fixture(t);
    const links = f.tools.map((tool) => fs.readlinkSync(path.join(f.bin, tool)));
    if (mode === 'conflict') {
      fs.unlinkSync(path.join(f.bin, 'npm'));
      fs.writeFileSync(path.join(f.bin, 'npm'), 'keep');
    }
    const rename = fs.renameSync;
    let swapped = 0;
    const mock = t.mock.method(fs, 'renameSync', (from, to) => {
      if (mode === 'partial' && path.dirname(to) === f.bin && ++swapped === 3) throw new Error('swap failure');
      return rename(from, to);
    });
    const fetchFn = mode === 'checksum'
      ? (url) => url.endsWith('.txt') ? Promise.resolve(new Response(f.sums.replace(/^[a-f0-9]{64}/, '0'.repeat(64)))) : f.fetchFn(url)
      : f.fetchFn;
    await assert.rejects(updateNodeTarball(f.active, version, { fetchFn, homeDir: f.home }),
      mode === 'checksum' ? /SHA-256 mismatch/ : mode === 'conflict' ? /different install/ : /swap failure/);
    mock.mock.restore();
    for (const [i, tool] of f.tools.entries()) {
      if (tool === 'npm' && mode === 'conflict') assert.equal(fs.readFileSync(path.join(f.bin, tool), 'utf8'), 'keep');
      else assert.equal(fs.readlinkSync(path.join(f.bin, tool)), links[i]);
    }
    assert.deepEqual(fs.readdirSync(f.share), [path.basename(f.previous)]);
    assert.deepEqual(fs.readdirSync(f.bin).sort(), f.tools.sort());
  }
});

test('standalone detection and writes refuse redirected directories and unsupported layouts', posix, async (t) => {
  const f = fixture(t);
  for (const platform of ['linux', 'darwin']) {
    const target = '/opt/node-v22.1.0-' + platform + '-arm64/bin/node';
    assert.equal(classifyNodeManager('/home/test/.local/bin/node', { platform, realpathSync: () => target }).id, 'tarball');
  }
  fs.renameSync(f.bin, f.bin + '-elsewhere');
  fs.symlinkSync(f.bin + '-elsewhere', f.bin);
  let requests = 0;
  await assert.rejects(updateNodeTarball(f.active, version, { homeDir: f.home, fetchFn: () => { requests++; } }), /outside the writable/);
  await assert.rejects(updateNodeTarball(f.active, '../invalid', { homeDir: f.home }), /Invalid Node.js target/);
  assert.equal(requests, 0);
});

test('hm update util-node --dry-run previews the verified release without changing links or caching probes', posix, (t) => {
  const f = fixture(t);
  const { cacheDir } = cached(t);
  const env = { HOME: f.home, PATH: f.bin, HM_CACHE_DIR: cacheDir, HM_CONFIG_DIR: path.join(f.home, 'config'), NO_COLOR: '1' };
  const result = spawnSync(process.execPath, [cli, 'update', 'util-node', '--dry-run', '--json'], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 0, result.stderr);
  const preview = JSON.parse(result.stdout);
  assert.equal(preview.dryRun, true);
  assert.equal(preview.latestVersion, version);
  assert.match(preview.guidance, /SHASUMS256.txt/);
  const checkRes = spawnSync(process.execPath, [cli, 'update', 'util-node', '--check', '--json'], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(checkRes.status, 0, checkRes.stderr);
  const checkPreview = JSON.parse(checkRes.stdout);
  assert.deepEqual([checkPreview.ok, checkPreview.dryRun, checkPreview.checkOnly, checkPreview.latestVersion], [true, false, true, version]);
  assert.ok(fs.realpathSync(f.active).startsWith(f.previous + path.sep));
  assert.deepEqual(fs.readdirSync(f.share), [path.basename(f.previous)]);
  assert.deepEqual(fs.readdirSync(cacheDir), ['node-lts.json']);
});

test('CLI status on a cold cache and CLI update use the same Active LTS', posix, (t) => {
  const f = fixture(t);
  const cache = temp(t);
  const mock = path.join(f.home, 'release.cjs');
  fs.writeFileSync(path.join(f.home, 'release.tgz'), f.archive);
  fs.writeFileSync(mock, `
    const fs = require('node:fs');
    globalThis.fetch = async (url) => {
      if (url === 'https://nodejs.org/dist/index.json') return Response.json([{version:'v26.1.0', lts:'Test'}]);
      if (url === 'https://nodejs.org/dist/v26.1.0/SHASUMS256.txt') return new Response(${JSON.stringify(f.sums)});
      if (url === ${JSON.stringify('https://nodejs.org/dist/v26.1.0/' + path.basename(f.dest) + '.tar.gz')})
        return new Response(fs.readFileSync(require('node:path').join(__dirname, 'release.tgz')));
      return new Response(null, {status:404});
    };
  `);
  const env = { HOME: f.home, PATH: f.bin, HM_CACHE_DIR: cache, HM_CONFIG_DIR: path.join(f.home, 'config'), NO_COLOR: '1' };
  const run = (...args) => {
    const res = spawnSync(process.execPath, ['--require', mock, cli, ...args, '--json'], { env, encoding: 'utf8', timeout: 30000 });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const preview = run('update', 'util-node', '--dry-run');
  assert.equal(preview.latestVersion, version);
  assert.match(preview.guidance, /SHASUMS256.txt/);
  assert.deepEqual(fs.readdirSync(cache), []);
  const status = run('status', '--no-desktop');
  const row = status.utilities.find((r) => r.id === 'util-node');
  assert.deepEqual([row.latestVersion, row.outdated, row.updateStatus], [version, true, 'outdated']);
  assert.equal(row.nodeRuntime.activeLts, status.nodeRuntime.lts.activeVersion);
  assert.equal(run('update', 'util-node').ok, true);
  for (const tool of f.tools) assert.equal(fs.readlinkSync(path.join(f.bin, tool)), path.join(f.dest, 'bin', tool));
});

test('a busy update lock and an existing release directory preserve both installs', posix, async (t) => {
  const f = fixture(t);
  const lock = path.join(f.share, '.hm-node-update');
  fs.mkdirSync(lock);
  const opts = { homeDir: f.home, fetchFn: () => assert.fail('no download expected') };
  await assert.rejects(updateNodeTarball(f.active, version, opts), /Another update/);
  assert.ok(fs.statSync(lock).isDirectory());
  fs.rmdirSync(lock);
  fs.mkdirSync(f.dest);
  await assert.rejects(updateNodeTarball(f.active, version, opts), /already exists/);
  assert.ok(fs.statSync(f.dest).isDirectory());
  assert.ok(fs.realpathSync(f.active).startsWith(f.previous + path.sep));
});

test('tar lookup supports separate /bin and ignores PATH', () => {
  const tried = [];
  const fsOps = {
    statSync(file) { tried.push(file); return { isFile: () => file === '/bin/tar' }; },
    accessSync(file, mode) { assert.equal(file, '/bin/tar'); assert.equal(mode, fs.constants.X_OK); },
  };
  assert.equal(findSystemTar(fsOps), '/bin/tar');
  assert.deepEqual(tried, ['/usr/bin/tar', '/bin/tar']);
  assert.throws(() => findSystemTar({ statSync() { throw new Error('missing'); } }), /Install the system tar/);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { scanExtraUpdateTargets } from '../../src/update-target-scan.js';
import { rmTemp } from '../helpers/rm-temp.js';

const win = process.platform === 'win32';
const prior = '2026.12.18';
const current = '2026.12.25';

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm uv mcp ')));
  t.after(() => rmTemp(root));
  const tools = path.join(root, 'tools');
  const bin = path.join(root, 'local bin');
  fs.mkdirSync(bin);
  const env = { PATH: bin, UV_TOOL_DIR: tools, UV_TOOL_BIN_DIR: bin, HM_SANDBOX_ROOT: root, HM_SANDBOX_PROBES: '1' };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  return { root, tools, bin };
}

function install({ tools, bin }, pkg, windows = win) {
  const venv = path.join(tools, pkg);
  const name = pkg + (windows ? '.exe' : '');
  const launcher = path.join(bin, name);
  const target = path.join(venv, windows ? 'Scripts' : 'bin', name);
  const site = path.join(venv, windows ? 'Lib' : 'lib/python3.13', 'site-packages');
  const receipt = path.join(venv, 'uv-receipt.toml');
  const body = `[tool]
requirements = [{ name = "${pkg}" }]
entrypoints = [
    { name = "${name}", install-path = ${JSON.stringify(launcher)}, from = "${pkg}" },
]
`;
  writeFileAtomic(receipt, windows ? body.replaceAll('\n', '\r\n') : body);
  writeFileAtomic(target, 'fixture', { mode: 0o700 });
  if (windows) fs.copyFileSync(target, launcher);
  else fs.symlinkSync(target, launcher);
  const release = (version) => {
    const dir = path.join(site, pkg.replaceAll('-', '_') + '-' + version + '.dist-info');
    writeFileAtomic(path.join(dir, 'METADATA'), `Name: ${pkg}\r\nVersion: ${version}\r\n`);
    return dir;
  };
  return { launcher, target, receipt, body, release, dist: release(prior) };
}

async function scan() {
  const result = await scanExtraUpdateTargets({ kinds: ['mcp'], checkLatest: false });
  assert.deepEqual(result.failedKinds, []);
  return result.targets;
}

test('#1513 uv MCPs use the active distribution, refresh after upgrade and respect PATH precedence', async (t) => {
  const layout = sandbox(t);
  const git = install(layout, 'mcp-server-git');
  for (const suffix of ['fetch', 'sqlite']) install(layout, 'mcp-server-' + suffix);
  const targets = await scan();
  assert.deepEqual(targets.map((x) => x.id).sort(), ['mcp-fetch', 'mcp-git', 'mcp-sqlite']);
  for (const target of targets) {
    assert.equal(target.installedVersion, prior);
    assert.equal(target.kind, 'mcp');
    assert.equal(target.packageManager, 'uv');
    assert.deepEqual(target.latestSource, { type: 'pypi', pkg: target.command });
    assert.deepEqual(target.updateAction.args, ['tool', 'upgrade', target.command]);
    assert.equal(target.updateAction.cmd, 'uv');
  }
  const version = async () => (await scan()).find((row) => row.id === 'mcp-git')?.installedVersion;
  git.release(current);
  assert.equal(await version(), undefined, 'conflicting distributions');
  fs.renameSync(git.dist, path.join(layout.root, 'old'));
  assert.equal(await version(), current);
  const shadow = path.join(layout.root, 'shadow');
  writeFileAtomic(path.join(shadow, path.basename(git.launcher)), 'other', { mode: 0o700 });
  process.env.PATH = [shadow, layout.bin].join(path.delimiter);
  assert.equal(await version(), undefined);
  process.env.PATH = layout.bin;
  process.env.HM_SANDBOX_PROBES = '0';
  assert.deepEqual(await scan(), []);
});

test('#1513 reject a foreign receipt, metadata mismatch, or redirected distribution', async (t) => {
  const layout = sandbox(t);
  const git = install(layout, 'mcp-server-git');
  assert.equal((await scan()).length, 1);
  for (const text of ['', git.body.replace('mcp-server-git', 'other'), git.body.replace('install-path', 'other-path'),
    git.body.replace('entrypoints = [', ''), git.body.replace('from = "mcp-server-git"', 'from = "other"'),
    git.body.replace('name = "mcp-server-git"', 'name = "mcp-server-git", specifier = "==1.0.0"')]) {
    writeFileAtomic(git.receipt, text);
    assert.deepEqual(await scan(), []);
  }
  writeFileAtomic(git.receipt, git.body);
  const metadata = path.join(git.dist, 'METADATA');
  writeFileAtomic(metadata, 'Name: mcp-server-git\nVersion: 1.0.0\n');
  assert.deepEqual(await scan(), []);
  writeFileAtomic(metadata, 'Name: mcp-server-git\nVersion: ' + prior + '\n');
  const moved = path.join(layout.root, 'foreign');
  fs.renameSync(git.dist, moved);
  fs.symlinkSync(moved, git.dist, win ? 'junction' : 'dir');
  assert.deepEqual(await scan(), []);
});

test('#1513 Windows launcher must be the exact copy installed by uv', async (t) => {
  const { readMcpUvVersion } = await import('../../src/update-target-mcp-uv.js');
  const layout = sandbox(t);
  const pkg = 'mcp-server-git';
  const git = install(layout, pkg, true);
  const read = () => readMcpUvVersion(layout.tools, pkg, pkg, git.launcher, true);
  assert.equal(read(), prior);
  writeFileAtomic(git.launcher, 'stale');
  assert.equal(read(), null);
  fs.copyFileSync(git.target, git.launcher);
  assert.equal(read(), prior);
  const other = path.join(layout.root, 'other', path.basename(git.launcher));
  writeFileAtomic(other, 'fixture');
  assert.equal(readMcpUvVersion(layout.tools, pkg, pkg, other, true), null);
});

test('#1513 a damaged environment does not hide other update targets', async (t) => {
  const layout = sandbox(t);
  const pkg = 'mcp-server-git';
  install(layout, pkg);
  install(layout, 'mcp-server-fetch');
  const lib = path.join(layout.tools, pkg, win ? 'Lib' : 'lib');
  fs.renameSync(lib, path.join(layout.root, 'moved'));
  writeFileAtomic(lib, 'invalid');
  assert.deepEqual((await scan()).map((row) => row.id), ['mcp-fetch']);
});

test('#1513 a directory permission error affects only the unreadable uv tool', async (t) => {
  const layout = sandbox(t);
  const pkg = 'mcp-server-git';
  install(layout, pkg);
  install(layout, 'mcp-server-fetch');
  const lib = path.join(layout.tools, pkg, win ? 'Lib' : 'lib');
  const site = path.join(lib, win ? '' : 'python3.13', 'site-packages');
  const readable = async () => assert.deepEqual((await scan()).map((row) => row.id), ['mcp-fetch']);
  if (!win) {
    // Privileged users and some WSL mounts can still list a mode-0100 directory.
    const mode = fs.statSync(site).mode & 0o777;
    fs.chmodSync(site, 0o100);
    try {
      try {
        fs.readdirSync(site);
      } catch (err) {
        if (!['EACCES', 'EPERM'].includes(err.code)) throw err;
        await readable();
      }
    } finally {
      fs.chmodSync(site, mode);
    }
  }
  const original = fs.readdirSync;
  for (const code of ['EACCES', 'EPERM']) {
    const stub = t.mock.method(fs, 'readdirSync', (dir, ...args) => {
      if (dir === site) throw Object.assign(new Error(code), { code });
      return original(dir, ...args);
    });
    await readable();
    stub.mock.restore();
  }
  assert.equal((await scan()).length, 2);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { scanEcosystem } from '../../src/ecosystem.js';
import { detectPythonToolOwner } from '../../src/python-tool-owner.js';
import { buildLspUpdateTarget, createLspUpdateTargetResolver } from '../../src/update-targets.js';

test('#746 a configured Python root identifies the LSP package without a registry package hint', () => {
  for (const [manager, env, resolved, args] of [
    ['uv', { UV_TOOL_DIR: '/opt/tools' }, '/opt/tools/basedpyright/bin/server', ['tool', 'upgrade', 'basedpyright']],
    ['pipx', { PIPX_HOME: '/opt/tools/' }, '/opt/tools/venvs/basedpyright/bin/server', ['upgrade', 'basedpyright']],
  ]) {
    const opts = { env, platform: 'linux', homeDir: '/fixture', disableHostDiscoveryRoots: true, fs: { realpathSync: () => resolved } };
    const rec = { id: 'lsp-test', path: '/fixture/.local/bin/server' };
    const target = buildLspUpdateTarget(rec, opts);
    assert.deepEqual([target.updateAction.cmd, target.updateAction.args], [manager, args]);
    assert.deepEqual(target.latestSource, { type: 'pypi', pkg: 'basedpyright' });
    for (const other of [resolved.replace('/tools/', '/tools-extra/'), resolved.replace('/bin/', '/data/')]) {
      const unrelated = buildLspUpdateTarget(rec, { ...opts, fs: { realpathSync: () => other } });
      assert.equal(unrelated.updateAction.cmd, null);
    }
  }
});

test('#746 Windows launcher receipts count only inside the active manager root', () => {
  const home = 'C:\\fixture';
  const pkg = 'tool';
  const files = new Set();
  const dirs = new Set();
  const owner = (env) => detectPythonToolOwner({
    realPath: home + '\\.local\\bin\\tool.exe', platform: 'win32', pypiPackage: pkg, home, env,
    fs: { statSync: (p) => files.has(p) ? { isFile: () => true } : dirs.has(p) ? { isFile: () => false } : undefined },
  });
  const pipxReceipt = (root) => path.win32.join(root, 'venvs', pkg, 'pipx_metadata.json');
  const uvReceipt = (root) => path.win32.join(root, pkg, 'uv-receipt.toml');
  const local = home + '\\.local\\pipx';
  const data = home + '\\AppData\\Local\\pipx\\pipx';
  const roaming = home + '\\AppData\\Roaming\\uv\\data\\tools';
  const env = { Pipx_Home: 'D:\\python-tools', Uv_Tool_Dir: 'E:\\tools' };
  dirs.add(local);
  dirs.add(data);
  files.add(pipxReceipt(data));
  assert.equal(owner({}), null, 'pipx selects the existing legacy home even when it has no receipt');
  dirs.delete(local);
  assert.equal(owner({})?.manager, 'pipx');
  dirs.add(home + '\\pipx');
  assert.equal(owner({}), null, 'pipx versions disagree on the remaining two defaults');
  files.add(uvReceipt(roaming));
  assert.equal(owner(env), null, 'both default receipts are stale');
  files.add(uvReceipt(env.Uv_Tool_Dir));
  assert.equal(owner(env)?.manager, 'uv');
  files.add(pipxReceipt(env.Pipx_Home));
  assert.equal(owner(env)?.ambiguous, true);
  files.delete(uvReceipt(env.Uv_Tool_Dir));
  assert.equal(owner(env)?.manager, 'pipx');
});

test('#746 LSPs share one global npm inventory per scan and skip the inventory for other managers', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-746-npm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const prefix = fs.realpathSync(tmp);
  const win = process.platform === 'win32';
  const root = win ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules');
  const records = ['server-a', 'server-b'].map((name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    const bin = win ? path.join(prefix, name + '.cmd') : path.join(dir, name);
    fs.writeFileSync(bin, '', { mode: 0o755 });
    return { id: name, path: bin, npmPkg: name };
  });
  const original = fs.readdirSync;
  let reads = 0;
  t.mock.method(fs, 'readdirSync', function (dir, ...args) {
    if (dir === root) reads++;
    return original.call(fs, dir, ...args);
  });
  const opts = { npmPrefixDirs: [prefix] };
  const firstScan = createLspUpdateTargetResolver(opts);
  const unmanaged = firstScan({ id: 'other', path: path.join(prefix, 'unmanaged', 'server') });
  assert.equal(unmanaged.updateAction.cmd, null);
  assert.equal(reads, 0);
  for (const rec of records) assert.equal(firstScan(rec).packageName, rec.npmPkg);
  assert.equal(reads, 1);
  const { lsps } = scanEcosystem({
    ...opts, homeDir: prefix, cwd: prefix, env: {}, cacheDir: prefix, skipCacheWrite: true,
    pathEnv: records.map((rec) => path.dirname(rec.path)).join(path.delimiter),
    registry: { lsps: records.map(({ id, npmPkg }) => ({ id, name: id, checkCmd: id, npmPkg })) },
    includeLspUpdateTargets: true,
  });
  assert.deepEqual(lsps.map((lsp) => lsp.updateTarget.packageName), ['server-a', 'server-b']);
  assert.equal(reads, 2);
});

test('#746 sandbox LSP ownership reads only confined installations with real probes enabled', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-746-sandbox-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(fs.realpathSync(tmp), 'sandbox');
  const toolDir = path.join(root, 'tools');
  const bin = path.join(toolDir, 'language-tool', process.platform === 'win32' ? 'Scripts' : 'bin', 'server');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '');
  const record = { id: 'lsp-tool', path: bin };
  const env = { HM_SANDBOX_ROOT: root, UV_TOOL_DIR: toolDir };
  assert.equal(createLspUpdateTargetResolver({ env })(record).updateAction.cmd, null);
  const resolve = createLspUpdateTargetResolver({ env: { ...env, HM_SANDBOX_PROBES: '1' } });
  assert.equal(resolve(record).updateAction.cmd, 'uv');
  const outside = path.join(tmp, 'pipx', 'venvs', 'language-tool', 'bin', 'server');
  assert.equal(resolve({ ...record, path: outside }).updateAction.cmd, null);
  if (process.platform !== 'win32') {
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, '');
    const link = path.join(root, 'server');
    fs.symlinkSync(outside, link);
    assert.equal(resolve({ ...record, path: link }).updateAction.cmd, null);
  }
});

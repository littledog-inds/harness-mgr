import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateBashCompletion, generatePwshCompletion, generateZshCompletion } from '../../src/cli/completion.js';
import {
  CliError,
  ROOT_ALLOWED_FLAGS,
  ROOT_FLAG_DESCRIPTIONS,
  findCommandSpec,
  parseCliArgs,
  resolveRootUpdateAlias,
  validateFlagsForSpec,
  createCliContext,
} from '../../src/cli/shared.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { scanEcosystem } from '../../src/ecosystem.js';
import { detectPythonToolOwner } from '../../src/python-tool-owner.js';
import { buildLspUpdateTarget, createLspUpdateTargetResolver } from '../../src/update-targets.js';
import { cmdUpdate } from '../../src/cli/packages.js';

describe('root-update-alias-254', () => {
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bin = path.join(root, 'bin', 'hm.js');

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-update-254-'));
  t.after(() => rmTemp(dir));
  return fs.realpathSync(dir);
}

function spawnHm(dir, args) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd: dir,
    env: {
      ...process.env,
      HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
      XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_DATA_HOME: dir,
      HM_CONFIG_DIR: dir, HM_CACHE_DIR: dir, HM_REMOTE_URL: '', HM_REMOTE_TOKEN: '',
      NO_COLOR: '1', HM_NO_WELCOME: '1',
      // Unroutable proxy: release and registry checks fail fast and offline instead of reaching the network.
      HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', ALL_PROXY: '', NO_PROXY: '',
    },
    encoding: 'utf8', shell: false, timeout: 30_000,
  });
  assert.ifError(result.error);
  return result;
}

function runHm(dir, args, status = 0) {
  const result = spawnHm(dir, args);
  assert.equal(result.status, status, result.stderr);
  return result;
}

function resolve(argv) {
  const parsed = parseCliArgs(argv);
  return { cmd: resolveRootUpdateAlias(parsed.cmd, parsed.flags), flags: parsed.flags };
}

test('#254 root --update resolves to update and consumes the alias flag', () => {
  const { cmd, flags } = resolve(['--update', '--check', '--json', '--no-color', '--timeout', '5s']);
  assert.equal(cmd, 'update');
  assert.ok(!flags.has('--update'));
  assert.ok(validateFlagsForSpec(findCommandSpec(cmd), flags));

  for (const extra of ['--check', '--apply', '--force', '--yes', '-y', '--json', '--debug', '--no-input', '--ascii', '--unicode']) {
    const r = resolve(['--update', extra]);
    assert.equal(r.cmd, 'update', extra);
    assert.ok(validateFlagsForSpec(findCommandSpec(r.cmd), r.flags), extra);
  }
});

test('#254 the alias leaves subcommands and plain root invocations alone', () => {
  const discover = resolve(['discover', '--update']);
  assert.equal(discover.cmd, 'discover');
  assert.ok(discover.flags.has('--update'));
  assert.ok(validateFlagsForSpec(findCommandSpec('discover'), discover.flags));

  assert.ok(!resolve(['--json']).cmd);
  assert.equal(resolve(['status', '--update']).cmd, 'status');
});

test('#254 --update with an unrelated subcommand is a usage error with a hint', () => {
  for (const name of ['status', 'self-update', 'registry', 'help']) {
    assert.throws(
      () => validateFlagsForSpec(findCommandSpec(name), new Set(['--update'])),
      (err) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.exitCode, 2);
        assert.equal(err.code, 'ROOT_UPDATE_WITH_COMMAND');
        assert.match(err.message, new RegExp('cannot be combined with `hm ' + name + '`'));
        assert.match(err.hint, /hm --update/);
        assert.match(err.hint, /hm discover --update/);
        return true;
      },
      name
    );
  }
});

test('#254 CLI: hm --update --check --json matches hm self-update --check --json', (t) => {
  const dir = sandbox(t);
  const alias = spawnHm(dir, ['--update', '--check', '--json', '--timeout', '2s']);
  const direct = spawnHm(dir, ['self-update', '--check', '--json', '--timeout', '2s']);
  assert.equal(alias.status, direct.status);
  assert.deepEqual(Object.keys(JSON.parse(alias.stdout)).sort(), Object.keys(JSON.parse(direct.stdout)).sort());
  assert.ok(!/Unknown option/.test(alias.stderr), alias.stderr);
});

test('#254 CLI: hm --update --help shows update scoped help', (t) => {
  const dir = sandbox(t);
  const alias = runHm(dir, ['--update', '--help']).stdout;
  assert.equal(alias, runHm(dir, ['update', '--help']).stdout);
  assert.match(alias, /hm update — /);
  assert.equal(alias, runHm(dir, ['-U', '--help']).stdout);
});

test('#254 CLI: hm status --update exits 2 with a clear error and hint', (t) => {
  const dir = sandbox(t);
  const result = runHm(dir, ['status', '--update'], 2);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Option "--update" cannot be combined with `hm status`/);
  assert.match(result.stderr, /hm discover --update/);
  const json = runHm(dir, ['status', '--update', '--json'], 2);
  assert.match(json.stdout + json.stderr, /ROOT_UPDATE_WITH_COMMAND/);
});

test('#254 CLI: hm discover --update is still accepted by discover', (t) => {
  const dir = sandbox(t);
  const help = runHm(dir, ['discover', '--update', '--help']).stdout;
  assert.match(help, /--update\s+Refresh the remote Discover registry and show a change summary/);
  const result = spawnHm(dir, ['discover', '--update', '--json', '--timeout', '2s']);
  assert.notEqual(result.status, 2, result.stderr);
  assert.ok(!/cannot be combined|Unknown or unsupported option/.test(result.stderr), result.stderr);
});

test('#254 root help, man page, and completions document --update', (t) => {
  assert.ok(ROOT_ALLOWED_FLAGS.has('--update'));
  const desc = ROOT_FLAG_DESCRIPTIONS['--update'];
  assert.match(desc, /hm update/);

  const help = runHm(sandbox(t), ['--help']).stdout;
  const rootOptions = help.split('Root Options:\n')[1].split('\n\n')[0];
  const helpRow = rootOptions.split('\n').find((line) => /^\s+--update\s/.test(line));
  assert.ok(helpRow, rootOptions);
  assert.ok(helpRow.includes(desc), helpRow);

  const man = fs.readFileSync(path.join(root, 'man', 'hm.1'), 'utf8').replaceAll('\\-', '-');
  const manRoot = man.split('.SH ROOT OPTIONS\n')[1]?.split('.SH ')[0];
  assert.ok(manRoot?.includes('.B --update\n' + desc + '\n'), manRoot);

  const bash = generateBashCompletion();
  assert.match(bash, /local root_flags="[^"]*--update[^"]*-U[^"]*"/);
  assert.ok(bash.includes('"$global_flags $root_flags"'));
  const pwsh = generatePwshCompletion();
  assert.match(pwsh, /\$rootOnlyFlags = @\([^)]*'--update'[^)]*'-U'/);
  assert.match(pwsh, /'--update' = 'Shorthand for hm update/);
  assert.match(generateZshCompletion(), /'--update\[Shorthand for hm update/);
});
});

describe('update-owner-746', () => {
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
});

describe('update-registry-746', () => {
// Exercise the real scanner and CLI with isolated inventory and registry responses.

test('#746 registry failures reach batch JSON, including failures with a cached latest version', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-update-registry-'));
  t.after(() => rmTemp(dir));
  fs.mkdirSync(path.join(dir, 'ecosystem'));
  for (const file of ['update-target-scan.js', 'update-target-id.js']) {
    fs.copyFileSync(new URL('../../src/' + file, import.meta.url), path.join(dir, file));
  }
  const modules = {
    'package.json': '{"type":"module"}',
    'utilities.js': `
      export const getInstalledUtilitiesAsync = () => [{ id: 'util-x', installed: true }];
      export function checkUtilityLatestVersions([u]) {
        u.latestCheckFailed = true;
      }`,
    'ecosystem/lsps.js': `
      export const scanLsps = () => ['cached', 'current-check'].map(id => ({
        kind: 'lsp', id, installedVersion: '1', latestSource: { type: 'pypi', pkg: id },
        updateAction: { cmd: 'uv', args: ['tool', 'upgrade', id] },
      }));
      export function probeLspVersionsAsync() {}`,
    'update-targets.js': 'export const createLspUpdateTargetResolver = () => record => record;',
    'subprocess.js': 'export function captureSubprocess() { throw new Error("Unexpected subprocess"); }',
    'versions.js': `
      export function checkLatestVersions(adapters) {
        for (const a of adapters) {
          a.latestVersion = '2';
          a.updateStatus = 'outdated';
          a.latestCheckFailed = a.id === 'lsp:cached';
        }
      }`,
  };
  for (const [file, contents] of Object.entries(modules)) fs.writeFileSync(path.join(dir, file), contents);
  const { scanExtraUpdateTargets } = await import(pathToFileURL(path.join(dir, 'update-target-scan.js')).href);
  const scan = await scanExtraUpdateTargets({ kinds: ['utility', 'lsp'] });
  assert.deepEqual(scan.failedKinds, []);
  assert.deepEqual(scan.uncheckedKinds, ['utility', 'lsp']);
  assert.deepEqual(scan.targets.map(t => [t.id, t.updateStatus]), [
    ['util-x', 'unknown'], ['cached', 'unknown'], ['current-check', 'outdated'],
  ]);

  const output = [];
  t.mock.method(console, 'log', text => output.push(text));
  const previousExit = process.exitCode;
  t.after(() => { process.exitCode = previousExit; });
  const updated = [];
  await cmdUpdate(createCliContext(parseCliArgs(['update', '--all', '--json'])), {
    scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
    updater: { updateHostHarness: async (target) => (updated.push(target.id), { ok: true }) },
    versions: { checkLatestVersions: async () => {} },
    resolveOutsideCheckout: item => ({ ok: true, item }),
    extraTargets: async () => scan,
  });
  const json = JSON.parse(output.join('\n'));
  assert.deepEqual([json.ok, json.incomplete, json.failedKinds], [false, true, ['utility', 'lsp']]);
  assert.deepEqual(updated, ['current-check']);
  assert.equal(process.exitCode, 1);
});
});

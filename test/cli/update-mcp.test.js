import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { formatWindowsNpmCmdShim } from '../../scripts/lib/fuzz-monkey-shim-runtime.mjs';
import { readMcpNpmVersion } from '../../src/update-target-mcp.js';
import { checkLatestVersions, compareSemver } from '../../src/versions.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { loadBundledRegistry } from '../../src/registry.js';
import { parseUpdateTargetId } from '../../src/update-target-id.js';
import { matchExtraUpdateTargets, scanExtraUpdateTargets, isAutoUpdatable } from '../../src/update-target-scan.js';
import { buildSingleUpdatePreview } from '../../src/cli/update-plan.js';
import { checkExtraObservation } from '../../scripts/discover-live-upgrade-qa.mjs';

const server = loadBundledRegistry().mcps.find(m => m.id === 'mcp-filesystem');
const command = server.mcpConfig.command;
const pkg = server.npmPkg;
const win = process.platform === 'win32';

test('#1493 MCP aliases select the catalog id and preserve ambiguity across kinds', () => {
  const target = { kind: 'mcp', id: server.id, command };
  const targets = [target, { id: 'lsp-filesystem', kind: 'lsp' }];
  for (const id of ['MCP:Filesystem', 'mcp:mcp-filesystem', 'mcp-filesystem', command]) {
    assert.deepEqual(matchExtraUpdateTargets(targets, parseUpdateTargetId(id)), [target]);
  }
  assert.deepEqual(matchExtraUpdateTargets(targets, parseUpdateTargetId('filesystem')), targets);
});

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1493-')));
  t.after(() => rmTemp(root));
  const prefix = path.join(root, 'npm prefix');
  const bin = win ? prefix : path.join(prefix, 'bin');
  const dir = path.join(prefix, win ? '' : 'lib', 'node_modules', ...pkg.split('/'));
  const manifest = path.join(dir, 'package.json');
  const launcher = path.join(bin, command + (win ? '.cmd' : ''));
  const script = path.join(dir, 'index.js');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(script, 'throw Error("must never run the server")', { mode: 0o755 });
  if (win) fs.writeFileSync(launcher, formatWindowsNpmCmdShim(path.relative(bin, script)));
  else fs.symlinkSync(script, launcher);
  const write = (version, name = pkg) => fs.writeFileSync(manifest, JSON.stringify({ name, version, bin: { [command]: 'index.js' } }));
  write('1.0.0');
  const env = { HM_SANDBOX_ROOT: root, HM_SANDBOX_PROBES: '1', PATH: bin, HM_DISABLE_HOST_DISCOVERY: '0' };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  return { root, prefix, dir, bin, launcher, manifest, write };
}

async function scan() {
  const result = await scanExtraUpdateTargets({ kinds: ['mcp'], checkLatest: false });
  assert.deepEqual(result.failedKinds, []);
  return result.targets;
}

test('#1493 real npm launcher and manifest supply both versions to the live QA preview', async t => {
  const { root, prefix, write } = fixture(t);
  for (const expected of ['1.0.0', '2.0.0']) {
    write(expected);
    const targets = await scan();
    assert.deepEqual(targets.map(row => row.id), [server.id]);
    const [row] = targets;
    assert.deepEqual(row.latestSource, { type: 'npm', pkg });
    assert.equal(row.installedVersion, expected);
    assert.deepEqual(row.updateAction.args, ['install', '-g', '--prefix', prefix, pkg + '@latest']);
    assert.equal(isAutoUpdatable(row), false);
    const current = '2.0.0';
    const checked = { ...row };
    await checkLatestVersions([checked], {
      cacheDir: root, offline: false, includeStars: false, force: true,
      fetchJson: async url => {
        assert.ok(decodeURIComponent(url).endsWith('/' + pkg + '/latest'));
        return { version: current };
      },
    });
    assert.equal(isAutoUpdatable(checked), expected !== current);
    const item = { ...server, discoverKind: 'mcp', qaCategory: 'mcps', sandboxInstall: server.install };
    assert.equal(checkExtraObservation({
      item, expected, current, status: { ecosystemSummary: { mcps: 1 } },
      discover: [{ ...item, alreadyInstalled: true, configuredHarnesses: ['claude'] }],
      preview: buildSingleUpdatePreview(checked, { checkOnly: true }), npmPrefix: prefix,
    }), null);
  }
});

test('#1493 the CLI finds the bare MCP id with a local registry response without running the server or npm', t => {
  const { root, bin, prefix } = fixture(t);
  const cli = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const env = {
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root,
    HM_SANDBOX_ROOT: root, HM_SANDBOX_PROBES: '1', PATH: bin, SystemRoot: process.env.SystemRoot,
  };
  const stub = path.join(root, 'registry.mjs');
  fs.writeFileSync(stub, `globalThis.fetch = async url => decodeURIComponent(String(url)).endsWith('/${pkg}/latest')
    ? Response.json({ version: '2.0.0' }) : new Response(null, { status: 404 });`, { mode: 0o600 });
  const preview = JSON.parse(execFileSync(process.execPath, ['--import', pathToFileURL(stub).href, cli, 'update', server.id, '--check', '--json'], {
    env, encoding: 'utf8', timeout: 60000, shell: false, windowsHide: true,
  }));
  assert.equal(preview.kind, 'mcp');
  assert.equal(preview.id, server.id);
  assert.equal(preview.installedVersion, '1.0.0');
  assert.equal(preview.checkOnly, true);
  assert.equal(preview.latestVersion, '2.0.0');
  assert.equal(preview.updateStatus, 'outdated');
  assert.equal(preview.cmd, 'npm');
  assert.deepEqual(preview.args, ['install', '-g', '--prefix', prefix, pkg + '@latest']);
});

test('#1493 no target for an alias, malformed version, broken manifest, disabled probes or missing launcher', async t => {
  const { write, manifest, launcher } = fixture(t);
  assert.equal((await scan()).length, 1);
  write('1.0.0', 'other');
  assert.deepEqual(await scan(), []);
  for (const version of ['bad', '01.0.0', '1.0.0-alpha..1', '1.0.0 ']) {
    write(version);
    assert.deepEqual(await scan(), []);
  }
  fs.writeFileSync(manifest, '{');
  assert.deepEqual(await scan(), []);
  write('1.0.0');
  process.env.HM_SANDBOX_PROBES = '0';
  assert.deepEqual(await scan(), []);
  process.env.HM_SANDBOX_PROBES = '1';
  fs.unlinkSync(launcher);
  assert.deepEqual(await scan(), []);
});

test('#1493 npm accepts prerelease versions up to 256 characters', async t => {
  const { write } = fixture(t);
  const version = '1.0.0-' + 'a'.repeat(250);
  write(version);
  assert.equal((await scan())[0]?.installedVersion, version);
  for (const invalid of [version + 'b', '1.0.0-01', '1.0.0+meta..data', '9007199254740992.0.0']) {
    write(invalid);
    assert.deepEqual(await scan(), []);
  }
});

test('#1493 numeric prerelease comparisons preserve every digit', () => {
  const lower = '1.0.0-10000000000000019';
  const higher = '1.0.0-10000000000000020';
  assert.equal(compareSemver(lower, higher), -1);
  assert.equal(compareSemver(higher, lower), 1);
  assert.equal(compareSemver('1.0.0-9', '1.0.0-10'), -1);
});

test('#1493 npm version checks compare the full prerelease from the registry and cache', async t => {
  const { root, write } = fixture(t);
  // Cache coordination needs a private parent. Linux /tmp is shared.
  const cacheDir = path.join(root, 'cache');
  fs.mkdirSync(cacheDir, { mode: 0o700 });
  const base = '1.0.0-' + 'a'.repeat(41) + '.';
  write(base + '10000000000000019');
  const [row] = await scan();
  for (const [suffix, expected] of [['10000000000000019', 'up-to-date'], ['10000000000000020', 'outdated'], ['10000000000000018', 'ahead']]) {
    const checked = { ...row };
    const result = await checkLatestVersions([checked], {
      cacheDir, offline: false, includeStars: false, force: true,
      fetchJson: async () => ({ version: base + suffix }),
    });
    assert.equal(result.versionCachePersisted, true);
    assert.equal(checked.latestVersion, base + suffix);
    assert.equal(checked.updateStatus, expected);
    const cached = { ...row };
    await checkLatestVersions([cached], { cacheDir, offline: true, includeStars: false });
    assert.equal(cached.latestVersion, base + suffix);
    assert.equal(cached.updateStatus, expected);
  }
});

test('#1493 a sandbox traversal cannot expose a shadowed installation', { skip: win }, async t => {
  const { root, prefix, bin } = fixture(t);
  const tools = path.join(root, 'tools');
  fs.mkdirSync(tools);
  fs.writeFileSync(path.join(tools, command), 'unrelated', { mode: 0o755 });
  const traversal = prefix + '/../tools';
  process.env.PATH = [traversal, bin].join(path.delimiter);
  assert.deepEqual(await scan(), []);
  process.env.PATH = [bin, traversal].join(path.delimiter);
  assert.equal((await scan()).length, 1);
});

test('#1493 sandbox PATH entries preserve literal POSIX quotes and spaces', { skip: win }, async t => {
  const { bin } = fixture(t);
  for (const entry of [bin + ' ', '"' + bin + '"']) {
    process.env.PATH = entry;
    assert.deepEqual(await scan(), []);
  }
});

test('#1493 a checkout in the launcher directory protects a global npm prefix', { skip: win }, async t => {
  const { bin } = fixture(t);
  assert.equal((await scan()).length, 1);
  fs.mkdirSync(path.join(bin, '.git'));
  const work = path.join(bin, 'work');
  fs.mkdirSync(work);
  const cwd = process.cwd();
  try {
    process.chdir(work);
    assert.deepEqual(await scan(), []);
  } finally {
    process.chdir(cwd);
  }
});

test('#1493 never update a linked npm package or a launcher outside the sandbox', async t => {
  const { dir, root, launcher } = fixture(t);
  assert.equal((await scan()).length, 1);
  process.env.HM_SANDBOX_ROOT = dir;
  assert.deepEqual(await scan(), []);
  process.env.HM_SANDBOX_ROOT = root;
  const other = path.join(root, 'linked');
  fs.renameSync(dir, other);
  fs.symlinkSync(other, dir, win ? 'junction' : 'dir');
  assert.deepEqual(await scan(), []);
  assert.ok(fs.existsSync(launcher));
});

test('#1493 an unrelated or redirected bin is not evidence of ownership', async t => {
  const { manifest, dir } = fixture(t);
  fs.writeFileSync(path.join(dir, 'different.js'), '', { mode: 0o755 });
  for (const bin of [{ other: 'index.js' }, { [command]: 'different.js' }, { [command]: '../index.js' }, { [command]: 'dist/../index.js' }, { [command]: path.join(dir, 'index.js') }]) {
    fs.writeFileSync(manifest, JSON.stringify({ name: pkg, version: '1.0.0', bin }));
    assert.deepEqual(await scan(), []);
  }
});

test('#1493 npm updates use the checked physical prefix even through a directory link', async t => {
  const { root, prefix } = fixture(t);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(prefix, alias, win ? 'junction' : 'dir');
  process.env.PATH = win ? alias : path.join(alias, 'bin');
  const [row] = await scan();
  assert.equal(row.npmPrefix, prefix);
  assert.equal(row.updateAction.args[3], prefix);
});

test('#1493 an earlier relative PATH entry shadows a global npm server', async t => {
  const { root, bin } = fixture(t);
  const tools = path.join(root, 'tools');
  fs.mkdirSync(tools);
  fs.writeFileSync(path.join(tools, command + (win ? '.cmd' : '')), 'unrelated', { mode: 0o755 });
  const cwd = process.cwd();
  try {
    process.chdir(tools);
    process.env.PATH = '.' + path.delimiter + bin;
    assert.deepEqual(await scan(), []);
    delete process.env.HM_SANDBOX_ROOT;
    assert.deepEqual(await scan(), []);
    process.env.PATH = bin;
    assert.equal((await scan()).length, 1);
    if (!win) {
      process.env.PATH = 'missing/../../npm prefix/bin';
      assert.deepEqual(await scan(), []);
      process.env.PATH = path.delimiter + bin;
      assert.deepEqual(await scan(), []); // Empty PATH entry means the current directory.
      process.chdir(bin);
      delete process.env.PATH;
      assert.deepEqual(await scan(), []);
      process.env.PATH = '';
      const { mcpPathDir } = await import('../../src/update-target-mcp.js');
      assert.equal(mcpPathDir(''), bin);
      assert.deepEqual(await scan(), []); // A launcher in cwd can shadow, but is unsafe to update.
    }
  } finally {
    process.chdir(cwd);
  }
});

test('#1493 Windows extension order respects PATHEXT and rejects non-command suffixes', async t => {
  const { findMcpLauncher } = await import('../../src/update-target-mcp.js');
  const { root } = fixture(t);
  const bat = path.join(root, command + '.bat');
  const cmd = path.join(root, command + '.cmd');
  for (const file of [bat, cmd]) fs.writeFileSync(file, '', { mode: 0o755 });
  const earlier = path.join(root, 'earlier');
  fs.mkdirSync(earlier);
  for (const ext of ['', '.ps1']) fs.writeFileSync(path.join(earlier, command + ext), '', { mode: 0o755 });
  assert.equal(findMcpLauncher(command, [earlier, root], null, '.COM;.EXE;.BAT;.CMD'), bat);
  assert.equal(findMcpLauncher(command, [root], null, '.EXE'), null);
  assert.equal(findMcpLauncher(command, [root], null, '.BAT;.CMD'), bat);
  assert.equal(findMcpLauncher(command, [root], null, '.CMD;.BAT'), cmd);
  assert.equal(findMcpLauncher(command, [root], null, '.bad/../../foo;.BAT;.CMD'), bat);
});

test('#1493 reject remote and WSL interop directories before probing relative PATH entries', async () => {
  const { mcpPathDir } = await import('../../src/update-target-mcp.js');
  assert.equal(mcpPathDir('.', path.win32, '\\\\server\\share\\tools', false), null);
  assert.equal(mcpPathDir('\\\\?\\C:\\..\\UNC\\server\\share', path.win32, 'C:\\tools', false), null);
  const extended = '\\\\?\\C:\\tools';
  assert.equal(mcpPathDir(extended, path.win32, '\\\\server\\share\\work', false), extended);
  assert.equal(mcpPathDir('\\\\?\\UNC\\server\\share', path.win32, 'C:\\tools', false), null);
  assert.equal(mcpPathDir('/tools/npm', path.win32, 'D:/work', false), 'D:\\tools\\npm');
  assert.equal(mcpPathDir('bin', path.win32, 'C:\\tools', false), 'C:\\tools\\bin');
  assert.equal(mcpPathDir('bin', path.posix, '/mnt/c/tools', true), null);
  assert.equal(mcpPathDir('/mnt/d/bin', path.posix, '/opt', true), null);
  assert.equal(mcpPathDir('bin', path.posix, '/opt', true), '/opt/bin');
});

test('#1493 absolute MCP paths need no cwd and WSL never probes a mount before traversal', async t => {
  const { mcpPathDir } = await import('../../src/update-target-mcp.js');
  const probe = t.mock.method(fs.realpathSync, 'native', () => '/usr/bin');
  assert.equal(mcpPathDir('../../../usr/bin', path.posix, '/mnt/c/tools', true), null);
  assert.equal(mcpPathDir('../mnt/c/../../usr/bin', path.posix, '/opt', true), null);
  assert.equal(probe.mock.callCount(), 0);
  const cwd = t.mock.method(process, 'cwd', () => { throw new Error('removed cwd'); });
  try {
    assert.equal(mcpPathDir('/usr/bin', path.posix), '/usr/bin');
    assert.equal(cwd.mock.callCount(), 0);
    assert.equal(mcpPathDir('.', path.posix), null);
  } finally {
    cwd.mock.restore();
  }
});

test('#1493 Windows npm shims must invoke the declared bin, including with CRLF', t => {
  const { root } = fixture(t);
  const dir = path.join(root, 'node_modules', pkg);
  const script = path.join(dir, 'index.js');
  const launcher = path.join(root, command + '.cmd');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: pkg, version: '1.0.0', bin: { [command]: 'index.js' } }));
  fs.writeFileSync(script, '');
  const shim = formatWindowsNpmCmdShim(path.relative(root, script));
  const version = text => {
    fs.writeFileSync(launcher, text);
    return readMcpNpmVersion(dir, pkg, command, launcher, true);
  };
  assert.equal(version(shim), '1.0.0');
  assert.equal(version(shim.replace('%dp0%\\node_modules', '%~dp0\\node_modules')), '1.0.0');
  for (const prefix of ['rem ', 'echo ', 'exit /b 0\r\n', 'goto elsewhere\r\n']) {
    assert.equal(version(prefix + shim), null);
  }
  assert.equal(version(shim + 'other.exe'), null);
  assert.equal(version(shim.replace('_prog=node', '_prog=other')), null);
  assert.equal(version(shim.replace('"%_prog%"', 'other.exe')), null);
  assert.equal(version(shim.replace('index.js', 'other.js')), null);
  assert.equal(version(shim.replace('%dp0%\\node_modules', 'D:\\another-prefix\\node_modules')), null);
});

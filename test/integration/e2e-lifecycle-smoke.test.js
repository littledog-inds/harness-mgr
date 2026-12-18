// #615: install -> verify-working -> uninstall lifecycle smoke. Unit tests for the suite's argument
// gate, independent config readers, leak scanner, and offline fixtures, plus its CI wiring.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  EXIT_USAGE,
  codexServerFromToml,
  findIdentityLeaks,
  main,
  mcpHandshake,
  parseLifecycleArgs,
} from '../../scripts/e2e-lifecycle-smoke.mjs';
import {
  FIXTURE_SKILL_VERSION,
  FIXTURE_TOOL_NAME,
  FIXTURE_VERSION,
  LIFECYCLE_TARGETS,
  buildPackageTarball,
  fixturePackages,
  startFixtureRegistry,
} from '../../scripts/lib/lifecycle-fixtures.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => fs.readFileSync(path.join(REPO_ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

/** Unpack a fixture tarball: `{ name -> { mode, body } }`, checking every header checksum. */
function untar(tgz) {
  const buf = zlib.gunzipSync(tgz);
  const out = {};
  for (let off = 0; off + 512 <= buf.length; ) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.toString('utf8', 0, 100).replace(/\0.*$/s, '');
    const size = parseInt(h.toString('ascii', 124, 136), 8);
    const stored = parseInt(h.toString('ascii', 148, 156), 8);
    const copy = Buffer.from(h);
    copy.fill(0x20, 148, 156);
    assert.equal(copy.reduce((a, b) => a + b, 0), stored, `checksum of ${name}`);
    assert.equal(h.toString('ascii', 257, 262), 'ustar');
    out[name] = { mode: parseInt(h.toString('ascii', 100, 108), 8), body: buf.toString('utf8', off + 512, off + 512 + size) };
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-615-'));
  try {
    return fn(fs.realpathSync.native(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('#615: --live-network needs --sandbox or --live-mutate; unknown flags are usage errors', async () => {
  assert.deepEqual(parseLifecycleArgs([]), { ok: true, help: false, liveNetwork: false, keep: false });
  assert.equal(parseLifecycleArgs(['--live-network']).ok, false);
  assert.match(parseLifecycleArgs(['--live-network']).error, /--sandbox or --live-mutate/);
  assert.equal(parseLifecycleArgs(['--live-network', '--sandbox']).liveNetwork, true);
  assert.equal(parseLifecycleArgs(['--live-network', '--live-mutate']).liveNetwork, true);
  assert.equal(parseLifecycleArgs(['--keep']).keep, true);
  assert.equal(parseLifecycleArgs(['--bogus']).ok, false);
  assert.equal(parseLifecycleArgs(['__proto__']).ok, false);
  const errors = [];
  const write = process.stderr.write;
  process.stderr.write = (s) => (errors.push(String(s)), true);
  try {
    assert.equal(await main(['--live-network']), EXIT_USAGE);
  } finally {
    process.stderr.write = write;
  }
  assert.match(errors.join(''), /pass --sandbox or --live-mutate/);
});

test('#615: the Codex TOML reader finds one server table and stops at the next table', () => {
  const toml = 'model = "gpt-5"\n\n[mcp_servers.keep-me]\ncommand = "node"\nargs = ["keep.js"]\n\n[mcp_servers.context7]\ncommand = "context7-mcp"\nargs = []\n\n[profiles.x]\ncommand = "nope"\n';
  assert.deepEqual(codexServerFromToml(toml, 'context7'), { command: 'context7-mcp', args: [] });
  assert.deepEqual(codexServerFromToml(toml, 'keep-me'), { command: 'node', args: ['keep.js'] });
  assert.deepEqual(codexServerFromToml('[mcp_servers."a.b"]\r\ncommand = "x"\r\n', 'a.b'), { command: 'x', args: [] });
  assert.equal(codexServerFromToml(toml, 'missing'), null);
  assert.equal(codexServerFromToml('[mcp_servers.bad]\ncommand = not-a-string\n', 'bad'), null);
  assert.equal(codexServerFromToml(null, 'x'), null);
});

test('#615: the leak scanner finds home, user, hostname, and secret, and masks expected dirs', () => {
  // Assembled at run time so secret scanners do not flag this file.
  const secret = ['planted', 'marker', '615'].join('-');
  const opts = { home: '/home/alice-dev', user: 'alice-dev', hostname: 'build-host-42.example', secret, expectedDirs: ['/home/alice-dev/.nvm/bin'] };
  assert.deepEqual(findIdentityLeaks('all clean ~/.claude.json', opts), []);
  assert.deepEqual(findIdentityLeaks('node at /home/alice-dev/.nvm/bin/node', opts), []);
  assert.deepEqual(findIdentityLeaks('wrote /home/alice-dev/.claude.json', opts), ['home directory', 'user name']);
  assert.deepEqual(findIdentityLeaks('running on BUILD-HOST-42.example', opts), ['hostname']);
  assert.deepEqual(findIdentityLeaks(JSON.stringify({ value: secret.toUpperCase() }), opts), ['planted secret']);
  // A sandbox under the real home (Windows temp dir) is masked; the home itself is still a leak.
  const sandboxed = { ...opts, expectedDirs: ['/home/alice-dev/tmp/hm-lifecycle-x1'] };
  assert.deepEqual(findIdentityLeaks('prefix /home/alice-dev/tmp/hm-lifecycle-x1/npm-global/bin', sandboxed), []);
  assert.deepEqual(findIdentityLeaks('/home/alice-dev/tmp/hm-lifecycle-x1-other', sandboxed), ['home directory', 'user name']);
  // A JSON-escaped Windows home is caught too.
  const win = { ...opts, home: 'C:\\Users\\alice-dev', user: '', expectedDirs: [] };
  assert.deepEqual(findIdentityLeaks(JSON.stringify({ p: 'C:\\Users\\alice-dev\\x' }), win), ['home directory']);
  // Generic CI/container account names do not false-positive on ordinary prose (e.g. "task runner"),
  // while real home-directory leaks under those accounts are still caught.
  const ci = { ...opts, home: '/home/runner', user: 'runner', expectedDirs: [] };
  assert.deepEqual(findIdentityLeaks('Polyglot dev tool version manager, env loader, and task runner', ci), []);
  assert.deepEqual(findIdentityLeaks('wrote /home/runner/.claude.json', ci), ['home directory']);
  assert.deepEqual(findIdentityLeaks('HOME=/home/runner', ci), ['home directory']);
  assert.deepEqual(findIdentityLeaks('wrote /home/runner-other/.claude.json', ci), []);
});

test('#615: fixture tarballs are valid ustar archives under package/', () => {
  const files = untar(buildPackageTarball({ 'package.json': '{"name":"x"}\n', 'cli.js': 'x'.repeat(700) }));
  assert.deepEqual(Object.keys(files), ['package/package.json', 'package/cli.js']);
  assert.equal(files['package/cli.js'].body, 'x'.repeat(700));
  assert.equal(files['package/cli.js'].mode, 0o755);
  assert.equal(files['package/package.json'].mode, 0o644);
  // Deterministic: the same input gives the same bytes.
  assert.deepEqual(buildPackageTarball({ a: 'b' }), buildPackageTarball({ a: 'b' }));
  assert.throws(() => buildPackageTarball({ ['d/'.repeat(60)]: 'x' }), /too long/);
});

test('#615: the fixture registry serves packuments and tarballs with matching integrity, and 404s the rest', async () => {
  const registry = await startFixtureRegistry();
  try {
    const doc = await (await fetch(`${registry.url}${encodeURIComponent(LIFECYCLE_TARGETS.mcp.pkg)}`)).json();
    const meta = doc.versions[doc['dist-tags'].latest];
    assert.equal(meta.version, FIXTURE_VERSION);
    assert.deepEqual(meta.bin, { [LIFECYCLE_TARGETS.mcp.command]: 'server.js' });
    const tgz = Buffer.from(await (await fetch(meta.dist.tarball)).arrayBuffer());
    assert.equal(meta.dist.integrity, `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`);
    assert.equal(meta.dist.shasum, crypto.createHash('sha1').update(tgz).digest('hex'));
    assert.ok(untar(tgz)['package/server.js']);
    assert.equal((await fetch(`${registry.url}left-pad`)).status, 404);
    assert.ok(registry.requests.includes('GET left-pad'));
  } finally {
    await registry.close();
  }
});

test('#615: the fixture MCP server answers the initialize + tools/list handshake', async () => {
  const pkg = fixturePackages().find((p) => p.name === LIFECYCLE_TARGETS.mcp.pkg);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-615-mcp-'));
  try {
    const server = path.join(dir, 'server.js');
    fs.writeFileSync(server, pkg.files['server.js'], { mode: 0o600 });
    const hs = await mcpHandshake(process.execPath, [server], { env: process.env, cwd: dir, timeoutMs: 15_000 });
    assert.equal(hs.ok, true, hs.error);
    assert.deepEqual(hs.tools, [FIXTURE_TOOL_NAME]);
    assert.equal(hs.serverInfo.version, FIXTURE_VERSION);
    const bad = await mcpHandshake(process.execPath, ['-e', 'process.exit(3)'], { env: process.env, cwd: dir, timeoutMs: 15_000 });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /exited \(3\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#615: the fixture skills CLI installs the canonical copy and a lock entry, and rejects other input', () => {
  const pkg = fixturePackages().find((p) => p.name === 'skills');
  withTmp((dir) => {
    const pkgDir = path.join(dir, 'pkg');
    for (const [rel, body] of Object.entries(pkg.files)) {
      fs.mkdirSync(path.dirname(path.join(pkgDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(pkgDir, rel), body, { mode: 0o600 });
    }
    const home = path.join(dir, 'home');
    fs.mkdirSync(home);
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const name = LIFECYCLE_TARGETS.skill.skillName;
    const cli = (...args) => spawnSync(process.execPath, [path.join(pkgDir, 'cli.js'), ...args], { env, encoding: 'utf8', shell: false });
    const ok = cli('add', `https://github.com/${LIFECYCLE_TARGETS.skill.repo}`, '--skill', name, '-g', '-y');
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(fs.readFileSync(path.join(home, '.agents', 'skills', name, 'SKILL.md'), 'utf8'), new RegExp(`version: ${FIXTURE_SKILL_VERSION}`));
    const entry = JSON.parse(fs.readFileSync(path.join(home, '.agents', '.skill-lock.json'), 'utf8')).skills[name];
    assert.equal(entry.source, LIFECYCLE_TARGETS.skill.repo);
    assert.match(entry.skillFolderHash, /^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, '.agents', '.skill-lock.json')).mode & 0o777, 0o600);
    assert.equal(cli('add', 'https://evil.example/x/y', '--skill', name, '-g').status, 2);
    assert.equal(cli('add', `https://github.com/${LIFECYCLE_TARGETS.skill.repo}`, '--skill', '../x', '-g').status, 2);
    assert.equal(cli('add', `https://github.com/${LIFECYCLE_TARGETS.skill.repo}`, '--skill', 'other', '-g').status, 2);
  });
});

test('#615: fixture packages use the names of bundled catalog entries', () => {
  const registry = JSON.parse(read('catalog', 'registry.json'));
  const mcp = registry.mcps.find((m) => m.id === LIFECYCLE_TARGETS.mcp.id);
  assert.deepEqual(mcp.install.args, ['install', '-g', LIFECYCLE_TARGETS.mcp.pkg]);
  assert.equal(mcp.mcpConfig.command, LIFECYCLE_TARGETS.mcp.command);
  assert.equal(mcp.mcpConfig.serverName, LIFECYCLE_TARGETS.mcp.serverName);
  const util = registry.utilities.find((u) => u.id === LIFECYCLE_TARGETS.utility.id);
  assert.deepEqual(util.install.args, ['install', '-g', LIFECYCLE_TARGETS.utility.pkg]);
  assert.equal(util.checkCmd, LIFECYCLE_TARGETS.utility.command);
  const skill = registry.skills.find((s) => s.id === LIFECYCLE_TARGETS.skill.id);
  assert.equal(skill.skillRepo, LIFECYCLE_TARGETS.skill.repo);
  assert.equal(skill.skillSelector, LIFECYCLE_TARGETS.skill.skillName);
});

test('#615: test:e2e:lifecycle is declared, documented, and wired into CI and the release gate', () => {
  assert.equal(JSON.parse(read('package.json')).scripts['test:e2e:lifecycle'], 'node ./scripts/e2e-lifecycle-smoke.mjs');
  for (const file of [['.github', 'workflows', 'ci.yml'], ['.github', 'workflows', 'release.yml']]) {
    assert.ok(read(...file).includes('run: npm run test:e2e:lifecycle\n'), file.join('/'));
  }
  const ci = read('docs', 'ci.md');
  assert.ok(ci.includes('npm run test:e2e:lifecycle'));
  assert.ok(ci.includes('--live-network --sandbox'));
  assert.ok(read('CONTRIBUTING.md').includes('npm run test:e2e:lifecycle'));
  // Every child process in the suite and its fixtures runs without a shell.
  for (const file of ['scripts/e2e-lifecycle-smoke.mjs', 'scripts/lib/lifecycle-fixtures.mjs']) {
    const src = read(file);
    assert.doesNotMatch(src, /shell:\s*true/, file);
    for (const m of src.matchAll(/\bspawn\(/g)) assert.match(src.slice(m.index, m.index + 200), /shell: false/, file);
  }
});

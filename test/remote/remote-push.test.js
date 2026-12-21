import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { captureArtifact, parseArtifact } from '../../src/remote/push-artifact.js';
import { pushRoots } from '../../src/remote/push-files.js';
import { createPushSession } from '../../src/remote/push-session.js';
import { createStdioRpcDispatcher } from '../../src/remote/stdio-server.js';
import { decodeSetupBundle, encodeSetupBundle, sha256Hex } from '../../src/clone/bundle.js';
import { CUSTOM_THEME_TEMPLATE } from '../../src/themes.js';
import { openStdioRpcClient } from '../../src/fleet/transport.js';
import { cmdRemote } from '../../src/cli/remote.js';
import { parseCliArgs } from '../../src/cli/shared/args.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-push-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  function host(id) {
    const homeDir = path.join(dir, id);
    const configDir = path.join(homeDir, 'hm');
    fs.mkdirSync(homeDir, { mode: 0o700 });
    const opts = { homeDir, configDir, env: {}, readonly: false, isWsl: false };
    const file = (key) => path.join(homeDir, key);
    const put = (key, text) => {
      fs.mkdirSync(path.dirname(file(key)), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file(key), typeof text === 'string' ? text : JSON.stringify(text), { mode: 0o600 });
    };
    const get = (key) => fs.readFileSync(file(key), 'utf8');
    return { opts, file, put, get };
  }
  const src = host('source');
  const dst = host('target');
  const bundle = (selector) => captureArtifact(selector, pushRoots(src.opts));
  async function preview(selector, onDrift = 'refuse', opts = {}) {
    const rpc = createPushSession({ ...dst.opts, ...opts });
    const report = await rpc['push.preview']({ selector, bundle: bundle(selector), onDrift }, {});
    const apply = () => rpc['push.apply']({ previewId: report.previewId }, {});
    return { report, apply };
  }
  return { src, dst, bundle, preview };
}

const rule = 'rule:CLAUDE.md';
const file = '.claude/CLAUDE.md';
const mcp = 'mcp:demo';
const config = '.claude.json';

test('#671 Gold Setup v2 rules preview, mandatory real #259 backup, drift and repeat', async (t) => {
  const { src, dst, preview, bundle } = fixture(t);
  src.put(file, 'new\n');
  dst.put(file, 'old\n');
  const decoded = decodeSetupBundle(bundle(rule));
  assert.equal(decoded.envelope.format, 'hm-setup-bundle');
  assert.equal(decoded.envelope.redacted, true);
  assert.equal(decoded.payload.files[0].logicalPath, '$HOME/.claude/CLAUDE.md');
  const conflict = await preview(rule);
  assert.equal(conflict.report.status, 'conflict');
  assert.match(conflict.report.diff, /--- ~\/\.claude\/CLAUDE.md/);
  assert.match(conflict.report.diff, /-.*old/);
  assert.match(conflict.report.diff, /\+.*new/);
  assert.equal(fs.existsSync(dst.opts.configDir), false);
  await assert.rejects(conflict.apply);
  const kept = await preview(rule, 'keep-local');
  assert.equal(kept.report.status, 'skipped');
  await assert.rejects(kept.apply);
  assert.equal(dst.get(file), 'old\n');
  const write = await preview(rule, 'overwrite');
  assert.ok((await write.apply()).backupId);
  assert.equal(dst.get(file), 'new\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(dst.file(file)).mode & 0o777, 0o600);
  await assert.rejects(write.apply);
  assert.equal((await preview(rule)).report.status, 'unchanged');
  src.put(file, 'v2');
  assert.equal((await preview(rule)).report.status, 'planned');
  dst.put(file, 'local');
  assert.equal((await preview(rule)).report.status, 'conflict');
  fs.unlinkSync(dst.file(file));
  assert.equal((await preview(rule)).report.status, 'conflict');
});

test('#671 backup failure, empty receipt, revocation, stale preview and concurrent edits block apply', async (t) => {
  const { src, dst, preview } = fixture(t);
  src.put(file, 'next');
  dst.put(file, 'first');
  for (const result of [{ ok: false }, { ok: true, backupId: null }]) {
    const p = await preview(rule, 'overwrite', { backup: async (_, paths, opts) => {
      assert.ok(paths.includes(dst.file(file)));
      assert.equal(opts.expectedFileIds[dst.file(file)].sha256, sha256Hex('first'));
      return result;
    } });
    await assert.rejects(p.apply);
    assert.equal(dst.get(file), 'first');
  }
  const stale = await preview(rule, 'overwrite');
  dst.put(file, 'edit');
  await assert.rejects(stale.apply);
  for (const revoke of [false, true]) {
    let generation = 0;
    const p = await preview(rule, 'overwrite', {
      readControlConfig: () => ({ remoteControlRevocation: generation }),
      backup: async () => {
        if (revoke) generation++;
        else dst.put(file, 'during backup');
        return { ok: true, backupId: 'snapshot' };
      },
    });
    await assert.rejects(p.apply);
    assert.equal(dst.get(file), 'during backup');
  }
});

test('#671 skill subdirectories and executable bits survive, unrelated files stay local', async (t) => {
  const { src, dst, preview } = fixture(t);
  const base = '.agents/skills/sample/';
  src.put(base + 'SKILL.md', '# sample');
  src.put(base + 'scripts/run.sh', 'echo ready');
  fs.chmodSync(src.file(base + 'scripts/run.sh'), 0o700);
  dst.put(base + 'notes.md', 'local');
  await (await preview('skill:sample')).apply();
  assert.equal(dst.get(base + 'SKILL.md'), '# sample');
  assert.equal(dst.get(base + 'scripts/run.sh'), 'echo ready');
  assert.equal(dst.get(base + 'notes.md'), 'local');
  if (process.platform !== 'win32') assert.equal(fs.statSync(dst.file(base + 'scripts/run.sh')).mode & 0o777, 0o700);
});

test('#671 custom and built-in theme merge only the theme, canonical statusline and CODEX_HOME rebase', async (t) => {
  const { src, dst, preview, bundle } = fixture(t);
  src.put('hm/config.json', { theme: CUSTOM_THEME_TEMPLATE.id, privateSetting: 'source-only' });
  src.put('hm/themes/my-custom-theme.json', CUSTOM_THEME_TEMPLATE);
  dst.put('hm/config.json', { density: 'compact' });
  assert.doesNotMatch(JSON.stringify(decodeSetupBundle(bundle('theme'))), /source-only/);
  await (await preview('theme')).apply();
  assert.deepEqual(JSON.parse(dst.get('hm/config.json')), { density: 'compact', theme: CUSTOM_THEME_TEMPLATE.id });
  assert.deepEqual(JSON.parse(dst.get('hm/themes/my-custom-theme.json')), CUSTOM_THEME_TEMPLATE);
  src.put('hm/config.json', { theme: 'nord' });
  await (await preview('theme')).apply();
  assert.equal(JSON.parse(dst.get('hm/config.json')).theme, 'nord');
  src.put('hm/statusline.json', { preset: 'minimal' });
  await (await preview('statusline')).apply();
  assert.equal(JSON.parse(dst.get('hm/statusline.json')).preset, 'minimal');
  src.put('.codex/AGENTS.md', 'rules');
  await (await preview('rule:AGENTS.md', 'refuse', { env: { CODEX_HOME: dst.file('other') } })).apply();
  assert.equal(dst.get('other/AGENTS.md'), 'rules');
});

for (const [platform, isWsl] of [['win32', false], ['darwin', false], ['linux', false], ['linux', true]]) {
  test(`#671 MCP names only, shim and target presence on ${isWsl ? 'WSL' : platform}`, async (t) => {
    const { src, dst, preview, bundle } = fixture(t);
    src.put(config, { mcpServers: { demo: { command: 'npx.cmd', args: ['sample'], env: { A: 'source-value', B: '${NEEDED}' } } } });
    dst.put(config, { other: 'unrelated', mcpServers: { second: { command: 'keep' } } });
    const decoded = decodeSetupBundle(bundle(mcp)).payload;
    assert.doesNotMatch(JSON.stringify(decoded), /source-value/);
    const p = await preview(mcp, 'refuse', { platform, isWsl, env: { A: 'target-value' } });
    assert.deepEqual(p.report.requiredEnv, [{ name: 'A', present: true }, { name: 'NEEDED', present: false }]);
    assert.doesNotMatch(JSON.stringify(p.report), /source-value|target-value|unrelated/);
    await p.apply();
    const doc = JSON.parse(dst.get(config));
    assert.deepEqual(doc.mcpServers.demo.env, { A: '${A}', B: '${NEEDED}' });
    assert.equal(doc.mcpServers.demo.command, platform === 'win32' ? 'npx.cmd' : 'npx');
    assert.equal(doc.mcpServers.second.command, 'keep');
    assert.equal(doc.other, 'unrelated');
  });
}

test('#671 fail closed on plaintext, protected paths, malformed artifacts and forged bundles', async (t) => {
  const { src, dst, bundle, preview } = fixture(t);
  for (const bad of ['skill:../x', 'skill:AUX', 'skill:..', 'mcp:__proto__', 'rule:secret', 'theme:name', 'mcp:a:b']) {
    assert.throws(() => parseArtifact(bad));
  }
  src.put(file, 'password=' + 'private-value');
  assert.throws(() => bundle(rule));
  src.put(config, { mcpServers: { demo: { command: 'sample', args: ['--token', 'private-value'] } } });
  assert.throws(() => bundle(mcp));
  src.put('hm/statusline.json', { preset: 'unknown' });
  assert.throws(() => bundle('statusline'));
  const base = '.agents/skills/sample/';
  src.put(base + 'SKILL.md', 'test');
  const payload = decodeSetupBundle(bundle('skill:sample')).payload;
  payload.inventory.skills.custom[0].files.push({ relPath: '../bad', content: 'x', sha256: sha256Hex('x') });
  const forged = JSON.stringify(encodeSetupBundle(payload, { mode: 'redacted' }));
  const session = createPushSession(dst.opts);
  await assert.rejects(session['push.preview']({ selector: 'skill:sample', bundle: forged, onDrift: 'overwrite' }, {}));
  src.put(base + '.env', 'value');
  assert.throws(() => bundle('skill:sample'));
  src.put(file, 'safe');
  dst.put(file, 'password=' + 'private-value');
  assert.doesNotMatch((await preview(rule)).report.diff, /private-value/);
});

test('#671 refuses linked parents and hard links on either endpoint', async (t) => {
  const { src, dst, bundle, preview } = fixture(t);
  src.put(file, 'safe');
  fs.symlinkSync(src.file('.claude'), dst.file('.claude'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(preview(rule));
  fs.linkSync(src.file(file), src.file('alias'));
  assert.throws(() => bundle(rule));
});

const hosts = [{ name: 'one', kind: 'ssh', host: 'one' }, { name: 'two', kind: 'docker', container: 'two' }];
const registry = () => ({ hosts });
function cli(selector, ...args) {
  return parseCliArgs(['remote', 'push', selector, '--to', 'one,two,ONE', ...args]);
}

test('#671 CLI refuses invalid hosts, policies and secrets before it opens a transport', async (t) => {
  const { src } = fixture(t);
  let opened = false;
  const deps = { ...src.opts, readFleetRegistry: registry, openStdioRpcClient: () => { opened = true; } };
  src.put(file, 'safe');
  for (const ctx of [cli(rule, '--on-drift', 'pull'), cli(rule, '--force'), cli(rule, '--url', 'https://invalid.example'),
    { ...cli(rule), cliTo: 'one,unknown' }, { ...cli(rule), cliTo: '' }]) {
    await assert.rejects(cmdRemote(ctx, deps), { exitCode: 2 });
  }
  src.put(file, 'password=' + 'private-value');
  await assert.rejects(cmdRemote(cli(rule), deps), { code: 'ESECRET' });
  assert.equal(opened, false);
});

test('#671 normal stdio rejects push, opt-in refuses notifications, missing preview and read-only apply', async (t) => {
  const { src, dst, bundle } = fixture(t);
  src.put(file, 'ok');
  const msg = { id: 1, jsonrpc: '2.0', method: 'push.preview', params: { selector: rule, bundle: bundle(rule), onDrift: 'refuse' } };
  const ordinary = createStdioRpcDispatcher();
  assert.equal((await ordinary.handleMessage(msg)).error.code, -32601);
  const receiver = createStdioRpcDispatcher({ receivePush: true, readonly: true, homeDir: dst.opts.homeDir });
  const { id, ...notification } = msg;
  assert.equal(await receiver.handleMessage(notification), null);
  const apply = (previewId) => ({ id, jsonrpc: '2.0', method: 'push.apply', params: { previewId } });
  assert.ok((await receiver.handleMessage(apply('none'))).error);
  const { result } = await receiver.handleMessage(msg);
  assert.ok(result.previewId);
  assert.ok((await receiver.handleMessage(apply(result.previewId))).error);
});

test('#671 multi-target CLI sends a preview before apply over real stdio and dry-run never writes', async (t) => {
  const { src, dst } = fixture(t);
  const out = [];
  t.mock.method(console, 'log', (line) => out.push(line));
  t.mock.method(console, 'error', (line) => out.push(line));
  src.put(config, { mcpServers: { demo: { command: 'npx', env: { SAMPLE_KEY: 'local-only' } } } });
  const opened = [];
  const deps = {
    ...src.opts, readFleetRegistry: registry,
    openStdioRpcClient: async (host, opts) => openStdioRpcClient(host, {
      ...opts, resolveCommand: () => process.execPath,
      spawnFn: (_, args, options) => {
        assert.equal(options.shell, false);
        assert.ok(args.includes('--receive-push'));
        assert.equal(args.includes('--readonly'), opts.readonly);
        opened.push(host.name);
        const home = dst.file(host.name);
        fs.mkdirSync(home, { recursive: true });
        const env = { ...process.env, HOME: home, USERPROFILE: home, HM_CONFIG_DIR: path.join(home, 'hm'),
          HM_CACHE_DIR: path.join(home, 'cache'), SAMPLE_KEY: 'private-target', HM_NO_REMOTE: '0', HM_NO_TELEMETRY: '1' };
        return spawn(process.execPath, ['bin/hm.js', ...args.slice(args.indexOf('remote'))], { ...options, env });
      },
    }),
  };
  const initial = process.exitCode;
  t.after(() => { process.exitCode = initial; });
  for (const dry of [true, false]) {
    await cmdRemote({ ...cli(mcp, '--json', ...(dry ? ['--dry-run'] : [])), jsonMode: true }, deps);
    const result = JSON.parse(out.at(-1));
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.results.length, 2);
    for (const row of result.results) {
      assert.equal(row.status, dry ? 'planned' : 'applied');
      assert.match(row.diff, /npx/);
      assert.deepEqual(row.requiredEnv, [{ name: 'SAMPLE_KEY', present: true }]);
      assert.equal(fs.existsSync(dst.file(row.host + '/' + config)), !dry);
    }
  }
  assert.deepEqual(opened, ['one', 'two', 'one', 'two']);
  assert.doesNotMatch(out.join(' '), /local-only|private-target/);
});

test('#671 MCP header values and named credentials stay off the wire and out of previews', async (t) => {
  const { src, dst, bundle, preview } = fixture(t);
  const server = (text) => ({ mcpServers: { demo: {
    type: 'http', url: 'https://example.invalid/mcp', headers: { Authorization: text, 'X-Scope': '${SCOPE}' },
  } } });
  src.put(config, server('source-private'));
  dst.put(config, server('target-private'));
  const payload = decodeSetupBundle(bundle(mcp)).payload;
  assert.doesNotMatch(JSON.stringify(payload), /source-private/);
  const p = await preview(mcp, 'overwrite');
  assert.doesNotMatch(JSON.stringify(p.report), /source-private|target-private/);
  assert.deepEqual(p.report.requiredEnv.map((e) => e.name).sort(), ['MCP_DEMO_AUTHORIZATION', 'SCOPE']);
  await p.apply();
  assert.equal(JSON.parse(dst.get(config)).mcpServers.demo.headers.Authorization, '${MCP_DEMO_AUTHORIZATION}');
  src.put(config, { mcpServers: { demo: { command: 'node', env: { API_TOKEN: 'source-private' } } } });
  assert.doesNotMatch(JSON.stringify(decodeSetupBundle(bundle(mcp)).payload), /source-private/);
});

test('#671 new files also pass the backup gate and a parent swap cannot redirect a write', async (t) => {
  const { src, dst, preview } = fixture(t);
  src.put(file, 'safe');
  let calls = 0;
  const denied = await preview(rule, 'refuse', { backup: async () => { calls++; return { ok: false }; } });
  await assert.rejects(denied.apply);
  assert.equal(calls, 1);
  assert.equal(fs.existsSync(dst.file(file)), false);
  const swap = await preview(rule, 'refuse', { backup: async () => {
    fs.symlinkSync(src.opts.homeDir, dst.file('.claude'), process.platform === 'win32' ? 'junction' : 'dir');
    return { ok: true, backupId: null };
  } });
  await assert.rejects(swap.apply);
  assert.equal(fs.existsSync(src.file('CLAUDE.md')), false);
});

test('#671 uses HM_BACKUP_DIR without an explicit config root and refuses to shadow legacy settings', async (t) => {
  const { src, dst, preview } = fixture(t);
  const previous = process.env.HM_BACKUP_DIR;
  process.env.HM_BACKUP_DIR = dst.file('store');
  t.after(() => {
    if (previous === undefined) delete process.env.HM_BACKUP_DIR;
    else process.env.HM_BACKUP_DIR = previous;
  });
  const opts = {
    configDir: undefined, env: { XDG_CONFIG_HOME: dst.opts.homeDir, LOCALAPPDATA: dst.opts.homeDir },
    backup: async (_action, _paths, options) => {
      assert.equal(options.backupDir, dst.file('store'));
      return { ok: true, backupId: 'id' };
    },
  };
  src.put(file, 'new');
  dst.put(file, 'old');
  await (await preview(rule, 'overwrite', opts)).apply();
  assert.equal(dst.get(file), 'new');
  src.put('hm/config.json', { theme: 'nord' });
  dst.put('harness-manager/config.json', { density: 'compact' });
  await assert.rejects(preview('theme', 'overwrite', opts), { code: 'LEGACY_CONFIG' });
  assert.equal(fs.existsSync(dst.file('harness-mgr/config.json')), false);
});

test('#671 large shared Claude configs transfer only the selected definition and respect the backup cap', async (t) => {
  const { src, dst, preview, bundle } = fixture(t);
  const history = 'a'.repeat(600 * 1024);
  const definition = { type: 'http', url: 'https://example.invalid', headers: { Authorization: 'Bearer ${ACCESS}' } };
  src.put(config, { history, mcpServers: { demo: definition } });
  dst.put(config, { history });
  assert.ok(bundle(mcp).length < 8192);
  const change = await preview(mcp);
  assert.deepEqual(change.report.requiredEnv, [{ name: 'ACCESS', present: false }]);
  await change.apply();
  const doc = JSON.parse(dst.get(config));
  assert.equal(doc.history.length, history.length);
  assert.deepEqual(doc.mcpServers.demo.headers, definition.headers);
  dst.put(config, { history: history.repeat(4) });
  await assert.rejects(preview(mcp), { code: 'BACKUP_SIZE_LIMIT' });
  for (const invalid of [{ timeout: 30 }, { type: 'ws' }, { args: [false] }, { type: 'stdio' }]) {
    src.put(config, { mcpServers: { demo: { ...definition, ...invalid } } });
    assert.throws(() => bundle(mcp));
  }
});

test('#671 matching first push records a baseline without rewriting the matching file', async (t) => {
  const { src, dst, preview } = fixture(t);
  src.put(file, 'same');
  dst.put(file, 'same');
  const original = fs.statSync(dst.file(file));
  const p = await preview(rule);
  assert.match(p.report.diff, /baseline/);
  assert.equal(fs.existsSync(dst.opts.configDir), false);
  await p.apply();
  assert.equal(fs.statSync(dst.file(file)).ino, original.ino);
  src.put(file, 'different');
  assert.equal((await preview(rule)).report.status, 'planned');
});

test('#671 Windows to WSL preserves scripts and mode-only edits participate in drift', { skip: process.platform === 'win32' }, async (t) => {
  const { src, dst, preview } = fixture(t);
  src.opts.platform = 'win32';
  dst.opts.platform = 'linux';
  dst.opts.isWsl = true;
  const root = '.agents/skills/demo/';
  const script = root + 'run.sh';
  src.put(root + 'SKILL.md', 'test');
  dst.put(script, 'old');
  fs.chmodSync(dst.file(script), 0o700);
  src.put(script, 'new');
  src.put(root + 'new.sh', '#!/bin/sh\necho ready');
  await (await preview('skill:demo', 'overwrite')).apply();
  assert.equal(fs.statSync(dst.file(script)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(dst.file(root + 'new.sh')).mode & 0o777, 0o700);
  src.opts.platform = 'darwin';
  const p = await preview('skill:demo');
  assert.match(p.report.diff, /mode 700 -> 600/);
  await p.apply();
  assert.equal(fs.statSync(dst.file(script)).mode & 0o777, 0o600);
  fs.chmodSync(dst.file(script), 0o700);
  assert.equal((await preview('skill:demo')).report.status, 'conflict');
});

test('#671 client reports allowlisted failure codes by phase and propagates abort', async (t) => {
  const { src } = fixture(t);
  src.put(file, 'sample');
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  t.mock.method(console, 'error', (line) => lines.push(line));
  const initial = process.exitCode;
  t.after(() => { process.exitCode = initial; });
  const ctx = { ...cli(rule, '--json'), jsonMode: true };
  const deps = { ...src.opts, readFleetRegistry: registry,
    openStdioRpcClient: async (host) => {
      if (host.name === 'one') throw Object.assign(new Error('sensitive'), { code: 'SSH_UNAVAILABLE' });
      return {
        call: async () => { throw Object.assign(new Error('sensitive'), { code: 'sensitive' }); },
        close: async () => {},
      };
    },
  };
  await cmdRemote(ctx, deps);
  const { results } = JSON.parse(lines.at(-1));
  assert.equal(results[0].code, 'SSH_UNAVAILABLE');
  assert.equal(results[0].phase, 'connect');
  assert.equal(results[1].phase, 'preview');
  assert.equal(results[1].code, 'PUSH_FAILED');
  assert.doesNotMatch(lines.join(' '), /sensitive/);
  const controller = new AbortController();
  await assert.rejects(cmdRemote({ ...ctx, signal: controller.signal }, {
    ...deps, openStdioRpcClient: async () => { controller.abort(); throw new Error('disconnected'); },
  }), { name: 'AbortError' });
});

test('#671 real backup migrates the legacy store before creating a default snapshot', async (t) => {
  const { src, dst, preview } = fixture(t);
  const vars = ['HM_CONFIG_DIR', 'HM_BACKUP_DIR', 'HM_CACHE_DIR', 'XDG_CONFIG_HOME', 'LOCALAPPDATA', 'XDG_CACHE_HOME'];
  const previous = new Map(vars.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of vars) delete process.env[key];
  process.env.XDG_CONFIG_HOME = process.env.LOCALAPPDATA = dst.opts.homeDir;
  process.env.XDG_CACHE_HOME = dst.file('cache');
  src.put(file, 'new');
  dst.put(file, 'old');
  dst.put('harness-manager/backups/marker', 'existing');
  const p = await preview(rule, 'overwrite', { configDir: undefined, env: process.env });
  assert.equal(fs.existsSync(dst.file('harness-mgr/backups')), false);
  assert.ok((await p.apply()).backupId);
  assert.equal(dst.get('harness-mgr/backups/marker'), 'existing');
  assert.equal(dst.get(file), 'new');
});

test('#671 preview shows an authorization scheme change without revealing a value', async (t) => {
  const { src, dst, preview } = fixture(t);
  const def = (prefix) => ({ mcpServers: { demo: { type: 'http', url: 'https://example.invalid',
    headers: { Authorization: prefix + '${ACCESS}' } } } });
  src.put(config, def(''));
  dst.put(config, def('Bearer '));
  const p = await preview(mcp, 'overwrite', { env: { ACCESS: 'local-only' } });
  assert.match(p.report.diff, /-.*Bearer/);
  assert.doesNotMatch(p.report.diff, /local-only/);
  await p.apply();
  assert.equal(JSON.parse(dst.get(config)).mcpServers.demo.headers.Authorization, '${ACCESS}');
  src.put(config, def('Basic '));
  assert.match((await preview(mcp)).report.diff, /\+.*Basic/);
});

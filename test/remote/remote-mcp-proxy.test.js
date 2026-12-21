// #1225 — all SSH and network activity stays mocked.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { rmTemp } from '../helpers/rm-temp.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { parseFleetTargetSpec, writeFleetRegistry } from '../../src/fleet/registry.js';
import { installCliSignalHandlers } from '../../src/cli/shared/signals.js';
import { MAX_MCP_FRAME_BYTES, mcpFrameFilter } from '../../src/remote/mcp-frames.js';
import { mcpInvocation, runMcpProxy } from '../../src/remote/mcp-proxy.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-proxy-'));
const policy = path.join(root, 'fleet', 'mcp.json');
const cli = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const marker = 'private-fixture-value';
const req = '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"text":"λ"}}\n';
const res = '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n';
const notify = '{"jsonrpc":"2.0","method":"notifications/initialized"}\n';
const rpcError = '{"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"failed"}}\n';
const saved = { ...process.env };
const resolve = name => name;
const allow = {
  hosts: { lab: ['tools'], subsystem: ['tools'], container: ['tools'], missing: ['tools'] },
  servers: { tools: { command: 'node', args: ['-e', 'process.stdin.pipe(process.stdout)'] } },
};
function writePolicy(value) {
  writeFileAtomic(policy, JSON.stringify(value), { mode: 0o600 });
}

before(() => {
  Object.assign(process.env, {
    HM_CONFIG_DIR: root, HM_CACHE_DIR: root, HM_NO_REMOTE: '0', HM_OFFLINE: '1',
    HM_REMOTE_TOKEN: marker, GH_TOKEN: marker, UNRELATED_SECRET: marker, HM_NO_PATH_CHECK: '1',
  });
  writeFleetRegistry(['lab=ssh:lab.invalid', 'subsystem=wsl:Linux', 'container=docker:dev']
    .map(spec => parseFleetTargetSpec(spec).entry));
  writePolicy(allow);
});
after(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmTemp(root);
});

async function filter(chunks) {
  const frames = Readable.from(chunks).pipe(mcpFrameFilter());
  let out = '';
  for await (const bytes of frames) out += bytes.toString();
  return out;
}

test('MCP accepts split UTF-8, CRLF and coalesced messages without rewriting JSON', async () => {
  const bytes = Buffer.from(req.replaceAll('\n', '\r\n'));
  assert.equal(await filter([...Array.from(bytes, b => Buffer.from([b])), res + notify + rpcError]), req + res + notify + rpcError);
  const line = req.slice(0, -1).padEnd(MAX_MCP_FRAME_BYTES - 1);
  assert.equal(Buffer.byteLength(line), MAX_MCP_FRAME_BYTES);
  assert.equal(await filter([line, '\n']), line + '\n');
  await assert.rejects(filter([line, ' ']), /oversized/);
  // The byte limit applies before LF, including a CR split across chunks.
  const shorter = line.slice(0, -1);
  assert.equal(await filter([shorter, '\r', '\n']), shorter + '\n');
  await assert.rejects(filter([line, '\r', '\n']), /oversized/);
});

test('uncorrelated errors with missing or null IDs keep the session open for a later reply', async () => {
  for (const id of [null, undefined]) {
    const error = JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } }) + '\n';
    assert.equal(await filter([error, res]), error + res);
  }
  await assert.rejects(filter([rpcError.replace('"id":1', '"id":false')]), /invalid-frame/);
  await assert.rejects(filter([res.replace('"id":1', '"id":null')]), /invalid-frame/);
});

test('MCP rejects invalid bytes, truncated lines, non-RPC JSON and ambiguous envelopes', async () => {
  const bad = Buffer.from(req);
  bad[bad.indexOf('λ')] = 255;
  for (const line of [bad, req.trim(), '\n', 'banner\n', '[]\n', 'null\n', '{}\n', req.replace('2.0', '1.0'),
    req.replace('1,', 'null,'), req.replace('tools/list', ''), req.replace(',"id"', '\r,"id"'),
    req.replace('"method"', '"result":{},"method"'), res.replace('"result"', '"error":{},"result"'),
    rpcError.replace('-1', 'null'), res.replace(',"id":1', ''), '{"jsonrpc":"2.0","id":1}\n']) {
    await assert.rejects(filter([line]), /invalid-frame/);
  }
});

test('both allowlists default to deny and reject unsafe names, non-SSH and unlisted pairs', () => {
  for (const name of ['other', '*', 'tools;id', '../tools', 'constructor', '__proto__', '-o', 'tools\n', 'TOOLS']) {
    for (const from of [null, 'lab']) assert.equal(mcpInvocation(name, from, { resolve }), null);
  }
  for (const from of ['subsystem', 'container', 'missing', 'lab.invalid', 'other', '-o', 'lab ', 'LAB']) {
    assert.equal(mcpInvocation('tools', from, { resolve }), null);
  }
  assert.equal(mcpInvocation('tools', 'lab', { resolve: () => null }), null);
  try {
    process.env.HM_NO_REMOTE = '1';
    assert.throws(() => mcpInvocation('tools', 'lab', { resolve }), { code: 'REMOTE_DISABLED' });
  } finally {
    process.env.HM_NO_REMOTE = '0';
  }
});

test('source exports use fixed argv, exclude credentials and refuse unsafe policy files', () => {
  const source = mcpInvocation('tools', null, { resolve });
  assert.equal(source.command, 'node');
  assert.deepEqual(source.args, allow.servers.tools.args);
  assert.ok(!JSON.stringify(source).includes(marker));
  assert.ok(!('SSH_AUTH_SOCK' in source.env));
  try {
    for (const entry of [{ command: 'bad name' }, { command: '../bin' }, { command: 'node', args: [4] },
      { command: 'node', env: { EXTRA: marker } }]) {
      writePolicy({ servers: { tools: entry } });
      assert.equal(mcpInvocation('tools', null, { resolve }), null);
    }
    if (process.platform !== 'win32') {
      fs.chmodSync(policy, 0o666);
      assert.throws(() => mcpInvocation('tools', null), { code: 'FLEET_REGISTRY_UNSAFE' });
      fs.unlinkSync(policy);
      assert.equal(mcpInvocation('tools', 'lab'), null);
      fs.symlinkSync('hosts.json', policy);
      assert.throws(() => mcpInvocation('tools', 'lab'), { code: 'FLEET_REGISTRY_UNSAFE' });
      fs.unlinkSync(policy);
    }
  } finally {
    writePolicy(allow);
  }
});

function mockBridge(t, signal, platform = process.platform) {
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill() { this.killed = true; },
  });
  const input = new PassThrough();
  const output = new PassThrough();
  const events = [];
  const calls = [];
  const ctx = { positional: ['proxy-mcp', 'tools'], flags: new Set(['--from']), cliFrom: 'lab', signal };
  const done = runMcpProxy(ctx, false, {
    resolve, platform, input, output, audit: event => events.push(event),
    spawnFn(...args) { calls.push(args); return child; },
  });
  return { child, input, output, events, calls, done };
}

test('mock SSH stdio carries only valid frames, with no LAN sockets, stderr or credentials', async t => {
  const listen = t.mock.method(net.Server.prototype, 'listen', () => { throw new Error('unexpected listener'); });
  const connect = t.mock.method(net.Socket.prototype, 'connect', () => { throw new Error('unexpected socket'); });
  const { child, input, output, events, calls, done } = mockBridge(t);
  assert.equal(calls.length, 1);
  const [[cmd, args, options]] = calls;
  assert.equal(cmd, 'ssh');
  assert.equal(options.shell, false);
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
  assert.deepEqual(args.slice(-6), ['--', 'lab.invalid', 'hm', 'remote', 'serve-mcp', 'tools']);
  for (const option of ['-a', '-T', '-x', 'ForwardAgent=no', 'BatchMode=yes', 'ClearAllForwardings=yes', 'StrictHostKeyChecking=yes']) {
    assert.ok(args.includes(option));
  }
  let sent = '';
  child.stdin.on('data', chunk => { sent += chunk; });
  input.end(req + notify);
  await once(child.stdin, 'finish');
  assert.equal(sent, req + notify);
  child.stdout.end(res);
  child.emit('close', 0);
  await done;
  assert.equal(output.read().toString(), res);
  assert.deepEqual(events, ['start', 'complete']);
  assert.ok(!JSON.stringify([events, calls]).includes(marker));
  assert.equal(listen.mock.callCount() + connect.mock.callCount(), 0);
});

for (const platform of ['win32', 'darwin', 'linux', 'wsl']) {
  test(`${platform}: SSH uses pipes, no shell, and platform-specific teardown on broken stdin`, async t => {
    if (platform === 'wsl') process.env.WSL_DISTRO_NAME = 'Linux';
    try {
      const { child, calls, events, done } = mockBridge(t, undefined, platform === 'wsl' ? 'linux' : platform);
      const [[cmd, , opts]] = calls;
      assert.equal(cmd, 'ssh');
      assert.equal(opts.shell, false);
      assert.equal(opts.detached, platform !== 'win32');
      assert.ok(opts.windowsHide);
      assert.equal(opts.env.WSL_DISTRO_NAME, undefined);
      child.stdin.emit('error', Object.assign(new Error(marker), { code: 'EPIPE' }));
      await done;
      assert.ok(child.killed);
      assert.deepEqual(events, ['start', 'transport-error']);
    } finally {
      if (saved.WSL_DISTRO_NAME === undefined) delete process.env.WSL_DISTRO_NAME;
      else process.env.WSL_DISTRO_NAME = saved.WSL_DISTRO_NAME;
    }
  });
}

test('SIGINT cancels SSH and releases the input stream', async t => {
  const signals = new EventEmitter();
  const controller = new AbortController();
  const handlers = installCliSignalHandlers(controller, { signalTarget: signals, stderr: { write() {} } });
  t.after(() => handlers.cleanup());
  const { child, input, done, events } = mockBridge(t, controller.signal);
  signals.emit('SIGINT');
  await done;
  assert.ok(child.killed);
  assert.equal(input.listenerCount('data'), 0);
  assert.equal(process.exitCode, 130);
  assert.deepEqual(events, ['start', 'cancelled']);
});

for (const side of ['input', 'reply']) {
  for (const [event, frame] of [['invalid-frame', marker + '\n'], ['oversized', 'a'.repeat(MAX_MCP_FRAME_BYTES + 1)]]) {
    test(`${side} ${event} stops SSH without leaking bytes or diagnostics`, async t => {
      const { child, input, output, events, done } = mockBridge(t);
      (side === 'input' ? input : child.stdout).end(frame);
      await done;
      assert.equal(process.exitCode, 1);
      assert.ok(child.killed);
      assert.equal(child.stdin.read(), null);
      assert.equal(output.read(), null);
      assert.deepEqual(events, ['start', event]);
    });
  }
}

test('revocation blocks an in-flight reply and stops the transport', async t => {
  const { child, output, events, done } = mockBridge(t);
  const file = path.join(root, 'config.json');
  writeFileAtomic(file, JSON.stringify({ remoteControlEnabled: false }), { mode: 0o600 });
  t.after(() => fs.unlinkSync(file));
  child.stdout.write(res);
  await done;
  assert.deepEqual(events, ['start', 'revoked']);
  assert.equal(output.read(), null);
  assert.ok(child.killed);
});

test('child failure cannot expose SSH diagnostics', async t => {
  const { child, done, events } = mockBridge(t);
  child.emit('error', new Error(marker));
  await done;
  assert.deepEqual(events, ['start', 'transport-error']);
});

function run(args, input = '') {
  return spawnSync(process.execPath, [cli, 'remote', ...args], { input, encoding: 'utf8', timeout: 15000, shell: false });
}

test('live CLI parses both --from forms, rejects ambiguous options and logs no target values', () => {
  for (const args of [
    ['proxy-mcp', marker, '--from', 'lab'], ['proxy-mcp', 'tools', '--from=' + marker],
    ['proxy-mcp', 'tools'], ['proxy-mcp', 'tools', '--from', 'lab', '--from=lab'],
    ['proxy-mcp', 'tools', '--from', 'lab', '--lan'], ['serve-mcp', marker], ['sessions', '--from', marker],
  ]) {
    const result = run(args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    assert.ok(!result.stderr.includes(marker));
    if (args.includes(marker) && args[0] !== 'sessions') assert.match(result.stderr, /"event":"denied"/);
  }
});

test('live source CLI runs one allowlisted stdio program and keeps stdout protocol-only', () => {
  const result = run(['serve-mcp', 'tools'], req);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, req);
  assert.match(result.stderr, /"event":"complete"/);
  assert.ok(!result.stderr.includes(marker));
});

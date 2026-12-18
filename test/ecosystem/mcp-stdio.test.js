import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import { probeStdioMcpServer } from '../../src/probes/mcp-stdio.js';

// Real pipes and the current Node executable on Windows, macOS, Linux and WSL.
// Fail the child on any unexpected request, including a legacy handshake after discovery.
const fixture = String.raw`
const assert = require('node:assert/strict');
assert.equal(process.env.NODE_V8_COVERAGE, '', 'force-killed fixtures must not write V8 coverage');
const mode = process.argv[1];
const legacy = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const modern = '2026-07-28';
const meta = { 'io.modelcontextprotocol/protocolVersion': modern, 'io.modelcontextprotocol/clientCapabilities': {} };
const info = { name: 'fixture', version: '1.0' };
const seen = new Set();
const strict = mode.startsWith('strict');
let awaitingClose = false;
let phase = strict ? 'initialize' : 'server/discover';
let attempt = 0;
let page = 0;
let reply;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (awaitingClose) process.exit(1);
  if (strict && method === 'server/discover') {
    if (mode === 'strict') process.exit(1);
    if (mode === 'strict-reject') {
      const error = { code: -32002, message: 'Initialize first' };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error }) + '\n', () => process.exit(1));
      awaitingClose = true;
      return;
    }
    awaitingClose = true; // Close only after the speculative initialize arrives.
    return;
  }
  assert.equal(method, phase);
  if (method === 'notifications/initialized') {
    assert.equal(id, undefined);
    phase = 'tools/list';
    return;
  }
  assert.ok(id != null && !seen.has(id));
  seen.add(id);
  const send = payload => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...payload }) + '\n');
  if (method === 'server/discover') {
    assert.deepEqual(params._meta, meta);
    if (legacy.includes(mode)) {
      phase = 'initialize';
      if (mode !== legacy[0]) send({ error: { code: -32601, message: 'Unknown method' } });
      return;
    }
   const tools = mode.startsWith('bad-tools:') ? JSON.parse(mode.slice(10)) : {};
   reply = () => send({ result: { supportedVersions: [modern], capabilities: mode === 'empty' ? {} : { tools }, resultType: 'complete',
      cacheScope: 'private', ttlMs: 0, _meta: { 'io.modelcontextprotocol/serverInfo': info } } });
    phase = mode.startsWith('slow') ? 'initialize' : 'tools/list';
    if (!mode.startsWith('slow')) reply();
  } else if (mode.startsWith('slow') && method === 'initialize') {
    send({ error: { code: -32601, message: 'Unknown method' } });
    phase = 'tools/list';
    reply();
  } else if (method === 'initialize') {
    assert.equal(params.protocolVersion, legacy[attempt++]);
    if (strict) {
      phase = 'notifications/initialized';
      send({ result: { protocolVersion: legacy[0], capabilities: { tools: {} }, serverInfo: info } });
      return;
    }
    if (params.protocolVersion !== mode) {
      send({ error: { code: -32022, message: 'Unsupported version', data: { supported: [mode], requested: params.protocolVersion } } });
      return;
    }
    phase = 'notifications/initialized';
    send({ result: { protocolVersion: mode, capabilities: { tools: {} }, serverInfo: info } });
  } else {
    if (mode === 'slow-timeout') return;
    if (mode === 'missing') return send({ error: { code: -32601, message: 'Unknown method' } });
    const v2 = !strict && !legacy.includes(mode);
    assert.deepEqual(params._meta, v2 ? meta : undefined);
    assert.equal(params.cursor, page === 0 ? undefined : 'next');
    send({ result: { resultType: v2 && mode !== 'malformed' ? 'complete' : undefined,
      tools: [{ name: 'test' + page }], nextCursor: page++ === 0 ? 'next' : undefined } });
  }
});
`;

// The probe can kill the fixture while it exits after a rejection. Block Node's
// automatic coverage inheritance on both attempts, including custom spawns (#431).
function fixtureServer(mode) {
  return {
    name: 'fixture', command: process.execPath, args: ['--input-type=commonjs', '-e', fixture, mode],
    env: withoutV8Coverage({}),
  };
}

function probe(mode, timeoutMs = 5000) {
  return probeStdioMcpServer(fixtureServer(mode), { offline: false, configOffline: false, timeoutMs });
}

for (const version of ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
  test(`#1259: stdio discovery, negotiation and pagination with ${version}`, async () => {
    const result = await probe(version);
    assert.equal(result.status, 'ok', result.error);
    assert.equal(result.protocolVersion, version);
    assert.equal(result.toolCount, 2);
    assert.equal(result.serverInfo.name, 'fixture');
  });
}

test('#1259: slow discovery can finish after initialize fails and a server without tools needs no list', async () => {
  for (const mode of ['slow', 'empty']) {
    const result = await probe(mode);
    assert.equal(result.status, 'ok', result.error);
    assert.equal(result.protocolVersion, '2026-07-28');
    assert.equal(result.toolCount, mode === 'empty' ? 0 : 2);
  }
});

test('#1259: reject malformed advertised tools capabilities during discovery', async () => {
  for (const value of ['null', 'false', '[]']) {
    const result = await probe('bad-tools:' + value);
    assert.equal(result.status, 'error', value);
    assert.match(result.error, /Invalid server\/discover response/);
  }
});

test('#1259: a malformed v2 list is not a healthy legacy result', async () => {
  const result = await probe('malformed');
  assert.equal(result.status, 'error');
  assert.match(result.error, /resultType/);
});

test('#1259: hm live probe discovers the local hm MCP server without initialize', async () => {
  const args = [fileURLToPath(new URL('../../bin/hm.js', import.meta.url)), 'mcp-server'];
  const result = await probeStdioMcpServer({ name: 'fixture', command: process.execPath, args },
    { offline: false, configOffline: false, timeoutMs: 5000 });
  assert.equal(result.status, 'ok', result.error);
  assert.equal(result.serverInfo.name, 'harness-mgr');
  assert.equal(result.protocolVersion, '2026-07-28');
  assert.ok(result.toolCount > 0);
});

test('#1259: a strict legacy server can close on discovery and accept initialize on a fresh pipe', async () => {
  for (const mode of ['strict', 'strict-delayed', 'strict-reject']) {
    const result = await probe(mode);
    assert.equal(result.status, 'ok', result.error);
    assert.equal(result.protocolVersion, '2025-11-25');
    assert.equal(result.toolCount, 2);
  }
});

test('#1259: missing advertised tools/list is an error for v2', async () => {
  const result = await probe('missing');
  assert.equal(result.status, 'error');
  assert.match(result.error, /tools\/list failed .*?-32601/);
});

test('#1259: retry once when stdin closes before the buffered discovery rejection arrives', async () => {
  let starts = 0;
  const result = await probeStdioMcpServer(fixtureServer('strict-reject'), {
    offline: false, configOffline: false,
    spawnFn(command, args, options) {
      const child = spawn(command, args, { ...options, shell: false });
      if (++starts === 1) child.stdout.once('data', () => child.stdin.destroy());
      return child;
    },
  });
  assert.equal(result.status, 'ok', result.error);
  assert.equal(result.protocolVersion, '2025-11-25');
  assert.equal(result.toolCount, 2);
  assert.equal(starts, 2);
});

test('#1259: a v2 tool timeout supersedes an earlier speculative initialize error', async () => {
  const result = await probe('slow-timeout', 2000);
  assert.equal(result.protocolVersion, '2026-07-28');
  assert.equal(result.status, 'timeout');
  assert.equal(result.severity, 'warn');
});

test('#1259: flushing a final discovery rejection after SIGTERM never restarts the child', async () => {
  let starts = 0;
  const result = await probeStdioMcpServer({ name: 'fixture', command: process.execPath }, {
    offline: false, configOffline: false,
    spawnFn() {
      starts++;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stdin.once('data', chunk => {
        const { id } = JSON.parse(chunk.toString());
        queueMicrotask(() => {
          child.stdout.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Initialize first' } }));
          child.stdin.destroy();
          child.signalCode = 'SIGTERM';
          child.emit('close', null, child.signalCode);
        });
      });
      return child;
    },
  });
  assert.equal(result.status, 'error');
  assert.equal(starts, 1);
  assert.match(result.error, /terminated by signal SIGTERM/);
});

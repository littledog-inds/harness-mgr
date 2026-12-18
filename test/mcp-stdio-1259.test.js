import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { probeStdioMcpServer } from '../src/probes/mcp-stdio.js';

// Real pipes and the current Node executable on Windows, macOS, Linux and WSL.
// Fail the child on any unexpected request, including a legacy handshake after discovery.
const fixture = String.raw`
const assert = require('node:assert/strict');
const mode = process.argv[1];
const legacy = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const modern = '2026-07-28';
const meta = { 'io.modelcontextprotocol/protocolVersion': modern, 'io.modelcontextprotocol/clientCapabilities': {} };
const info = { name: 'fixture', version: '1.0' };
const seen = new Set();
let phase = 'server/discover';
let attempt = 0;
let page = 0;
let reply;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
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
    reply = () => send({ result: { supportedVersions: [modern], capabilities: mode === 'empty' ? {} : { tools: {} }, resultType: 'complete',
      cacheScope: 'private', ttlMs: 0, _meta: { 'io.modelcontextprotocol/serverInfo': info } } });
    phase = mode === 'slow' ? 'initialize' : 'tools/list';
    if (mode !== 'slow') reply();
  } else if (mode === 'slow' && method === 'initialize') {
    send({ error: { code: -32601, message: 'Unknown method' } });
    phase = 'tools/list';
    reply();
  } else if (method === 'initialize') {
    assert.equal(params.protocolVersion, legacy[attempt++]);
    if (params.protocolVersion !== mode) {
      send({ error: { code: -32022, message: 'Unsupported version', data: { supported: [mode], requested: params.protocolVersion } } });
      return;
    }
    phase = 'notifications/initialized';
    send({ result: { protocolVersion: mode, capabilities: { tools: {} }, serverInfo: info } });
  } else {
    const v2 = !legacy.includes(mode);
    assert.deepEqual(params._meta, v2 ? meta : undefined);
    assert.equal(params.cursor, page === 0 ? undefined : 'next');
    send({ result: { resultType: v2 && mode !== 'malformed' ? 'complete' : undefined,
      tools: [{ name: 'test' + page }], nextCursor: page++ === 0 ? 'next' : undefined } });
  }
});
`;

function probe(args) {
  return probeStdioMcpServer({ name: 'fixture', command: process.execPath, args },
    { offline: false, configOffline: false, timeoutMs: 5000 });
}

for (const version of ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
  test(`#1259: stdio discovery, negotiation and pagination with ${version}`, async () => {
    const result = await probe(['--input-type=commonjs', '-e', fixture, version]);
    assert.equal(result.status, 'ok', result.error);
    assert.equal(result.protocolVersion, version);
    assert.equal(result.toolCount, 2);
    assert.equal(result.serverInfo.name, 'fixture');
  });
}

test('#1259: slow discovery can finish after initialize fails and a server without tools needs no list', async () => {
  for (const mode of ['slow', 'empty']) {
    const result = await probe(['--input-type=commonjs', '-e', fixture, mode]);
    assert.equal(result.status, 'ok', result.error);
    assert.equal(result.protocolVersion, '2026-07-28');
    assert.equal(result.toolCount, mode === 'empty' ? 0 : 2);
  }
});

test('#1259: a malformed v2 list is not a healthy legacy result', async () => {
  const result = await probe(['--input-type=commonjs', '-e', fixture, 'malformed']);
  assert.equal(result.status, 'error');
  assert.match(result.error, /resultType/);
});

test('#1259: hm live probe discovers the local hm MCP server without initialize', async () => {
  const result = await probe([fileURLToPath(new URL('../bin/hm.js', import.meta.url)), 'mcp-server']);
  assert.equal(result.status, 'ok', result.error);
  assert.equal(result.serverInfo.name, 'harness-mgr');
  assert.equal(result.protocolVersion, '2026-07-28');
  assert.ok(result.toolCount > 0);
});

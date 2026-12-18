import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createMcpServer, runStdioMcpServer } from '../src/mcp-server.js';

const modern = '2026-07-28';
const versions = [modern, '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const versionKey = 'io.modelcontextprotocol/protocolVersion';
const capsKey = 'io.modelcontextprotocol/clientCapabilities';
const infoKey = 'io.modelcontextprotocol/serverInfo';
const meta = { [versionKey]: modern, [capsKey]: {} };
const rpc = (method, params = {}, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const v2 = (method, params = {}, id = 1) => rpc(method, { _meta: meta, ...params }, id);
const schemaTools = ['hm_backups_list', 'hm_doctor', 'hm_mcp_list', 'hm_skills', 'hm_status'];

for (const version of versions) {
  test(`#1259: ${version} discovery, batching, schemas, tool errors and cancellation`, async () => {
    const isModern = version === modern;
    const send = isModern ? v2 : rpc;
    let calls = 0;
    const server = createMcpServer({ session: null, appVersion: '1.0.0', toolHandlers: {
      hm_status: async () => { calls++; return { ok: true }; },
      hm_ps: (_, { signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({}))),
    } });
    const handle = server.handleMessage;
    if (isModern) {
      const { result } = await handle(v2('server/discover'));
      assert.deepEqual(result.supportedVersions, versions);
      assert.deepEqual(result.capabilities.tools, {});
      assert.deepEqual(result._meta[infoKey], { name: 'harness-mgr', version: '1.0.0' });
      assert.equal(result.resultType, 'complete');
      assert.equal(result.cacheScope, 'private');
      assert.ok(result.ttlMs > 0);
      assert.equal(server.isInitialized(), false);
    } else {
      const init = await handle(rpc('initialize', { protocolVersion: version }));
      assert.equal(init.result.protocolVersion, version);
      assert.equal(init.result.resultType, undefined);
      assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    }
    const ping = await handle(send('ping'));
    if (isModern) assert.equal(ping.error.code, -32601);
    else assert.deepEqual(ping.result, {});
    const batch = await handle([send('tools/call', { name: 'hm_status' })]);
    if (version <= '2025-03-26') assert.equal(batch[0].result.isError, false);
    else assert.equal(batch.error.code, -32600);
    assert.equal(calls, Number(version <= '2025-03-26'));

    const list = (await handle(send('tools/list'))).result;
    assert.equal(list.resultType, isModern ? 'complete' : undefined);
    assert.equal(list.cacheScope, isModern ? 'private' : undefined);
    if (isModern) assert.ok(list.ttlMs > 0);
    else assert.equal(list.ttlMs, undefined);
    assert.deepEqual(list.tools.filter(t => t.outputSchema).map(t => t.name).sort(),
      version >= '2025-06-18' ? schemaTools : []);
    const ok = await handle(send('tools/call', { name: 'hm_status' }));
    assert.equal(ok.result.isError, false);
    assert.equal(ok.result.resultType, isModern ? 'complete' : undefined);
    for (const args of [null, [], { unexpected: true }, { includeDesktop: 1 }]) {
      const bad = await handle(send('tools/call', { name: 'hm_status', arguments: args }));
      if (version >= '2025-11-25') {
        assert.equal(bad.result.isError, true);
        assert.match(bad.result.content[0].text, /arguments/);
        assert.equal(bad.result.resultType, isModern ? 'complete' : undefined);
      } else assert.equal(bad.error.code, -32602);
    }
    assert.equal(calls, 1 + Number(version <= '2025-03-26'));
    for (const params of [{}, { name: 1 }, { name: 'unknown' }]) {
      assert.equal((await handle(send('tools/call', params))).error.code, -32602);
    }
    const running = handle(send('tools/call', { name: 'hm_ps' }, 0));
    assert.equal((await handle(send('tools/list', {}, 0))).error.code, -32600);
    assert.ok((await handle(send('tools/list', {}, '0'))).result);
    const params = isModern ? { requestId: 0, _meta: meta } : { requestId: 0 };
    assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params }), null);
    const cancelled = await running;
    if (isModern) assert.equal(cancelled, null);
    else assert.equal(cancelled.result.isError, true);
    assert.ok((await handle(send('tools/list', {}, 0))).result);
  });
}

test('#1259: modern metadata is request-local and malformed requests cannot dispatch tools', async () => {
  let calls = 0;
  const { handleMessage: handle } = createMcpServer({ toolHandlers: { hm_ps: async () => { calls++; } } });
  for (const protocolVersion of [modern, 'future', undefined]) {
    assert.equal((await handle(rpc('initialize', { protocolVersion }))).result.protocolVersion, '2025-11-25');
  }
  await handle(rpc('initialize', { protocolVersion: '2024-11-05' }));
  assert.equal((await handle(v2('tools/list'))).result.resultType, 'complete');
  assert.equal((await handle(rpc('tools/list'))).result.resultType, undefined);
  assert.equal((await handle(v2('initialize'))).error.code, -32601);
  assert.equal((await handle(v2('server/discover', {}, null))).error.code, -32600);
  for (const method of ['server/discover', 'tools/list', 'tools/call']) {
    const { error } = await handle(v2(method, { name: 'hm_ps', _meta: { ...meta, [versionKey]: '2099-01-01' } }));
    assert.equal(error.code, -32022);
    assert.deepEqual(error.data, { requested: '2099-01-01', supported: versions });
    for (const caps of [undefined, null, []]) {
      const bad = await handle(v2(method, { name: 'hm_ps', _meta: { ...meta, [capsKey]: caps } }));
      assert.equal(bad.error.code, -32021);
    }
  }
  for (const _meta of [null, [], { [capsKey]: {} }]) {
    assert.equal((await handle(rpc('tools/call', { name: 'hm_ps', _meta }))).error.code, -32602);
  }
  for (const entry of [v2('tools/list'), rpc('initialize', { protocolVersion: '2025-06-18' })]) {
    assert.equal((await handle([rpc('tools/call', { name: 'hm_ps' }), entry])).error.code, -32600);
  }
  assert.equal(calls, 0);
});

test('#1259: stdio sends no frame when the v2 handler rejects on cancellation', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', c => { text += c; });
  let aborted = false;
  const done = runStdioMcpServer({ input, output, guardConsole: false, toolHandlers: {
    hm_ps: (_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => {
      aborted = true;
      reject(signal.reason);
    })),
  } });
  input.end([
    v2('tools/call', { name: 'hm_ps' }),
    { jsonrpc: '2.0', method: 'notifications/cancelled', params: { _meta: meta, requestId: 1 } },
    v2('tools/list', {}, 2),
  ].map(msg => JSON.stringify(msg)).join('\n') + '\n');
  await done;
  assert.equal(aborted, true);
  assert.equal(JSON.parse(text).id, 2);
});

// Independent validator for the small JSON Schema vocabulary on the wire.
function conforms(value, schema) {
  const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (schema.type && ![schema.type].flat().includes(kind) && !(schema.type === 'integer' && Number.isInteger(value))) return false;
  if (Object.hasOwn(schema, 'const') && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.minimum !== undefined && value < schema.minimum) return false;
  if (schema.required?.some(key => !Object.hasOwn(value, key))) return false;
  if (schema.oneOf && schema.oneOf.filter(branch => conforms(value, branch)).length !== 1) return false;
  return Object.entries(schema.properties ?? {}).every(([key, field]) => !Object.hasOwn(value, key) || conforms(value[key], field));
}

test('#1259: real handler projections conform to every outputSchema after redaction', async () => {
  const homeDir = process.cwd();
  const fixture = { name: 'fixture', password: 'must-not-escape', path: homeDir };
  const modules = {
    ecosystemShared: { isRemoteOrWslUncPath: () => false, resolveLocalPathSafe: path => ({ ok: true, isDirectory: true, path }) },
    registry: { getActiveRegistry: () => ({}) },
    scanner: { scanHostHarnesses: () => ({ harnesses: [] }), scanLeftoverArtifacts: () => [fixture] },
    versions: { hydrateHarnessesFromVersionCache() {} },
    doctorWorker: { runDoctorDiagnosticsAsync: async () => ({ items: [{ kind: 'example', path: homeDir }] }) },
    ecosystem: { scanEcosystemAsync: async () => ({
      skills: [{ ...fixture, paths: [homeDir] }], mcpServers: [fixture], mcpGroups: [{ servers: [fixture] }],
    }) },
    backup: { listBackupSnapshotsAsync: async () => ({ ok: true, snapshots: [fixture], storeDir: null }) },
  };
  const { handleMessage: handle } = createMcpServer({ session: null, homeDir, handlerDeps: {
    loadConfig: () => ({}), loadModule: async key => modules[key],
    runProjectDoctorAudit: async () => ({ exitCode: 0, cwd: homeDir, summary: {}, items: [fixture] }),
  } });
  const cases = {
    hm_status: [{ includeUtilities: false }, { includeUtilities: false, includeEcosystemSummary: false }],
    hm_doctor: [{}, { project: true }],
    hm_mcp_list: [{}, { grouped: true }],
    hm_skills: [{}, { query: 'fixture' }],
    hm_backups_list: [{}],
  };
  const { tools } = (await handle(v2('tools/list'))).result;
  const declared = tools.filter(t => t.outputSchema);
  assert.deepEqual(declared.map(t => t.name).sort(), Object.keys(cases).sort());
  for (const { name, outputSchema } of declared) {
    for (const args of cases[name]) {
      const { result } = await handle(v2('tools/call', { name, arguments: args }));
      assert.equal(result.isError, false, name);
      const text = result.content[0].text;
      assert.ok(!text.includes('must-not-escape') && !text.includes(JSON.stringify(homeDir).slice(1, -1)));
      assert.deepEqual(JSON.parse(text), result.structuredContent);
      assert.ok(conforms(result.structuredContent, outputSchema), name);
      for (const key of outputSchema.required) {
        const incomplete = { ...result.structuredContent };
        delete incomplete[key];
        assert.equal(conforms(incomplete, outputSchema), false, name + '.' + key);
      }
      if (name === 'hm_mcp_list') {
        assert.equal(conforms({ ...result.structuredContent, grouped: !args.grouped }, outputSchema), false);
        assert.match(text, /\[REDACTED\]/);
      }
    }
  }
});

test('#1259: overlapping batches cannot claim an active or queued request ID', async () => {
  let calls = 0;
  const { handleMessage: handle } = createMcpServer({ toolHandlers: {
    hm_ps: (_, { signal }) => new Promise(resolve => signal.addEventListener('abort', () => resolve({}))),
    hm_status: async () => { calls++; return {}; },
  } });
  const call = rpc('tools/call', { name: 'hm_status' }, 2);
  const batch = handle([rpc('tools/call', { name: 'hm_ps' }), call]);
  for (const attempt of [call, [call], [rpc('ping')], [rpc('ping', {}, 3), rpc('ping', {}, 3)]]) {
    assert.equal((await handle(attempt)).error.code, -32600);
  }
  assert.equal(calls, 0);
  await handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  assert.equal((await batch)[1].result.isError, false);
  assert.equal(calls, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { PassThrough, Transform } from 'node:stream';
import { createMcpServer, runStdioMcpServer } from '../../src/mcp-server.js';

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

test('#1259: concurrent initialization cannot change an admitted batch', async () => {
  const { handleMessage: handle } = createMcpServer();
  const init = (protocolVersion, id) => rpc('initialize', { protocolVersion }, id);
  await handle(init('2025-03-26', 0));
  const batch = handle([rpc('ping'), rpc('tools/list', {}, 2),
    rpc('tools/call', { name: 'hm_status', arguments: [] }, 3)]);
  await handle(init('2025-11-25', 4));
  const [, list, bad] = await batch;
  assert.equal(list.result.tools.some(tool => tool.outputSchema), false);
  assert.equal(bad.error.code, -32602);
  assert.ok((await handle(rpc('tools/list'))).result.tools.some(tool => tool.outputSchema));
});

test('#1259: an in-process client can reuse an ID from the response callback', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const ping = JSON.stringify(rpc('ping')) + '\n';
  const frames = [];
  output.on('data', chunk => {
    frames.push(JSON.parse(chunk.toString()));
    if (frames.length === 1) input.end(ping);
  });
  const done = runStdioMcpServer({ input, output, guardConsole: false });
  input.write(ping);
  await done;
  assert.deepEqual(frames.map(frame => frame.result), [{}, {}]);
});

test('#1259: split UTF-8 responses release the ID only on the final chunk', async () => {
  const input = new PassThrough();
  const output = new Transform({
    transform(chunk, _encoding, callback) {
      const split = chunk.indexOf('例') + 1;
      this.push(chunk.subarray(0, split));
      callback(null, chunk.subarray(split));
    },
  });
  const ping = JSON.stringify(rpc('ping', {}, '例')) + '\n';
  const chunks = [];
  output.on('data', chunk => {
    chunks.push(chunk);
    if (chunks.length === 1) input.write(ping);
    if (chunks.length === 2) input.end(ping);
  });
  const done = runStdioMcpServer({ input, output, guardConsole: false });
  input.write(ping);
  await done;
  const frames = Buffer.concat(chunks).toString().trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(frames.map(frame => frame.id), ['例', null, '例']);
  assert.equal(frames[1].error.code, -32600);
  assert.deepEqual(frames[2].result, {});
});

test('#1259: the paused input drain does not consume the output deadline', async t => {
  const moduleUrl = JSON.stringify(new URL('../../src/mcp-server.js', import.meta.url).href);
  const script = `
    import { runStdioMcpServer } from ${moduleUrl};
    await runStdioMcpServer({ maxQueuedResponses: 1, shutdownWriteGraceMs: 5 });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    shell: false, windowsHide: true, timeout: 8000,
  });
  t.after(() => { if (child.exitCode === null && !child.killed) child.kill(); });
  let text = '';
  child.stdout.setEncoding('utf8').on('data', chunk => {
    text += chunk;
    if (text.split('\n').length === 5) child.stdin.end();
  });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  child.stdin.write([1, 2, 3, 4].map(id => JSON.stringify(rpc('ping', {}, id)) + '\n').join(''));
  assert.equal(await closed, 0);
  assert.deepEqual(text.trim().split('\n').map(line => JSON.parse(line).id), [1, 2, 3, 4]);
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

test('#1259: completed entries keep their IDs until the entire batch returns', async () => {
  let calls = 0;
  let signalStarted;
  const started = new Promise(resolve => { signalStarted = resolve; });
  const { handleMessage: handle } = createMcpServer({ toolHandlers: {
    hm_status: async () => { calls++; return {}; },
    hm_ps: (_, { signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({}));
      signalStarted();
    }),
  } });
  const call = rpc('tools/call', { name: 'hm_status' });
  const batch = handle([call, rpc('tools/call', { name: 'hm_ps' }, 2)]);
  await started;
  assert.equal((await handle(call)).error.code, -32600);
  assert.equal(calls, 1);
  await handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
  await batch;
  assert.equal((await handle(call)).result.isError, false);
  assert.equal(calls, 2);
});

test('#1259: stdio backpressure cannot defer duplicate ID checks until after a write', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  let calls = 0;
  output.on('data', chunk => { text += chunk; });
  const done = runStdioMcpServer({
    input, output, allowWrite: true, maxQueuedResponses: 1, guardConsole: false,
    toolHandlers: { hm_backup_create: async () => { calls++; return {}; } },
  });
  const line = JSON.stringify(v2('tools/call', { name: 'hm_backup_create' })) + '\n';
  input.end(line.repeat(8));
  await done;
  assert.equal(calls, 1);
  const frames = text.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(frames[0].result.isError, false);
  assert.equal(frames.length, 8);
  for (const frame of frames.slice(1)) assert.equal(frame.error.code, -32600);
});

for (const mode of ['bytes', 'backpressured transform', 'utf8', 'objects']) {
  test(`#1259: reserve IDs through paused stdin and allow later reuse (${mode})`, async () => {
    const input = mode === 'backpressured transform'
      ? new PassThrough({ readableHighWaterMark: 128, writableHighWaterMark: 65536 })
      : new PassThrough({ objectMode: mode === 'objects' });
    if (mode === 'utf8') input.setEncoding('utf8');
    const output = new PassThrough();
    const responses = [];
    let calls = 0;
    let drained;
    const received = new Promise(resolve => { drained = resolve; });
    output.on('data', chunk => {
      responses.push(JSON.parse(chunk.toString()));
      if (responses.length === 6) drained();
    });
    const done = runStdioMcpServer({
      input, output, allowWrite: true, maxQueuedResponses: 1, guardConsole: false,
      toolHandlers: { hm_backup_create: async () => { calls++; return {}; } },
    });
    const write = JSON.stringify(v2('tools/call', { name: 'hm_backup_create' })) + '\n';
    const ping = id => JSON.stringify(rpc('ping', {}, id)) + '\n';
    input.write(write + ping(2) + ping(3));
    assert.equal(input.isPaused(), true);
    assert.equal(input.write(ping('例'.repeat(300))), true);
    assert.equal(input.write(write), true);
    assert.equal(input.write(write), true);
    if (mode === 'backpressured transform') assert.ok(input.writableLength > 0);
    await received;
    assert.equal(calls, 1);
    assert.deepEqual(responses.slice(4).map(frame => frame.error.code), [-32600, -32600]);
    input.end(write);
    await done;
    assert.equal(calls, 2);
    assert.equal(responses[6].result.isError, false);
  });
}

test('#1259: an immediate handler rejects duplicates beyond the first OS pipe read', () => {
  const moduleUrl = JSON.stringify(new URL('../../src/mcp-server.js', import.meta.url).href);
  const script = `
    import { runStdioMcpServer } from ${moduleUrl};
    let calls = 0;
    await runStdioMcpServer({ allowWrite: true, maxQueuedResponses: 1, toolHandlers: {
      hm_backup_create: async () => { calls++; return { calls }; },
    } });
    process.exitCode = calls === 1 ? 0 : 1;
  `;
  const write = v2('tools/call', { name: 'hm_backup_create' });
  const input = [write, rpc('ping', {}, 2), rpc('ping', {}, 3), rpc('ping', { pad: 'a'.repeat(150000) }, 4), write]
    .map(frame => JSON.stringify(frame) + '\n').join('');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    input, timeout: 10000, encoding: 'utf8', shell: false, windowsHide: true,
  });
  assert.equal(child.status, 0, String(child.error?.message ?? child.stderr + child.stdout));
  const frames = child.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(frames.length, 5);
  assert.equal(frames[4].error.code, -32600);
});

test('#1259: unread transform bytes are counted once for reuse during unrelated traffic', async () => {
  const input = new PassThrough({ readableHighWaterMark: 128, writableHighWaterMark: 65536 });
  const output = new PassThrough();
  const line = msg => JSON.stringify(msg) + '\n';
  const write = line(v2('tools/call', { name: 'hm_backup_create' }));
  let calls = 0;
  const frames = [];
  output.on('data', chunk => {
    frames.push(JSON.parse(chunk.toString()));
    if (frames.length === 2) input.end(write);
  });
  const done = runStdioMcpServer({
    input, output, allowWrite: true, maxQueuedResponses: 1, guardConsole: false,
    toolHandlers: { hm_backup_create: async () => { calls++; return {}; } },
  });
  input.write(write + line(rpc('ping', {}, 2)) + line(rpc('ping', {}, 3)));
  input.write(line(rpc('ping', { pad: 'a'.repeat(500) }, 4)));
  await done;
  assert.equal(frames.length, 5);
  assert.equal(calls, 2);
  assert.equal(frames[4].result.isError, false);
});

test('#1259: blank lines at the end of a paused backlog allow later ID reuse', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const frames = [];
  output.on('data', chunk => frames.push(JSON.parse(chunk.toString())));
  let started, release;
  const running = new Promise(resolve => { started = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const done = runStdioMcpServer({
    input, output, maxQueuedResponses: 1, guardConsole: false,
    toolHandlers: { hm_ps: () => { started(); return pending; } },
  });
  const line = msg => JSON.stringify(msg) + '\n';
  const ping = id => line(rpc('ping', {}, id));
  input.write(ping(1) + line(rpc('tools/call', { name: 'hm_ps' }, 2)) + ping(3) + ping(4) + '\r\n  \n');
  await running;
  assert.deepEqual(frames.map(frame => frame.id), [1]);
  input.end(ping(1));
  release({});
  await done;
  assert.deepEqual(frames.map(frame => frame.id), [1, 2, 3, 4, 1]);
  assert.deepEqual(frames.at(-1).result, {});
});

test('#1259: enforce the paused input limit within the first chunk', async () => {
  const input = new PassThrough();
  let calls = 0;
  let overflow = false;
  const done = runStdioMcpServer({
    input, output: new PassThrough().resume(), allowWrite: true, maxQueuedResponses: 1, guardConsole: false,
    debugLog: event => { if (event === 'mcp:input-overflow') overflow = true; },
    toolHandlers: { hm_backup_create: async () => { calls++; return {}; } },
  });
  const write = id => v2('tools/call', { name: 'hm_backup_create' }, id);
  const padded = [4, 5, 6].map(id => rpc('ping', { pad: 'x'.repeat(750000) }, id));
  input.end([write(1), rpc('ping', {}, 2), rpc('ping', {}, 3), ...padded, write(7)]
    .map(frame => JSON.stringify(frame) + '\n').join(''));
  await done;
  assert.equal(overflow, true);
  assert.equal(calls, 1);
});

test('#1259: stop on excess buffered input before dispatching any queued writes', async () => {
  const input = new PassThrough();
  let calls = 0;
  let overflow = false;
  const done = runStdioMcpServer({
    input, output: new PassThrough().resume(), allowWrite: true, maxQueuedResponses: 1, guardConsole: false,
    debugLog: event => { if (event === 'mcp:input-overflow') overflow = true; },
    toolHandlers: { hm_backup_create: async () => { calls++; return {}; } },
  });
  const write = JSON.stringify(v2('tools/call', { name: 'hm_backup_create' })) + '\n';
  input.write(write.repeat(4));
  input.end(Buffer.alloc(2 * 1024 * 1024 + 1, 32));
  await done;
  assert.equal(overflow, true);
  assert.equal(calls, 1);
});

test('#1259: a paused process stdin does not keep the server alive after overflow or abort', { timeout: 20000 }, async t => {
  const moduleUrl = JSON.stringify(new URL('../../src/mcp-server.js', import.meta.url).href);
  for (const mode of ['overflow', 'abort']) {
    const script = `
      import { runStdioMcpServer } from ${moduleUrl};
      const ctrl = new AbortController();
      let overflow = false;
      await runStdioMcpServer({
        maxQueuedResponses: 1, signal: ctrl.signal,
        debugLog: event => { if (event === 'mcp:input-overflow') overflow = true; },
        toolHandlers: { hm_ps: async () => {
          if (process.argv[1] === 'abort') setImmediate(() => ctrl.abort());
          return new Promise(resolve => ctrl.signal.addEventListener('abort', resolve));
        } },
      });
      process.exitCode = overflow || ctrl.signal.aborted ? 0 : 1;
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, mode], {
      shell: false, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], timeout: 8000,
    });
    t.after(() => { if (child.exitCode === null && !child.killed) child.kill(); });
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    child.stdin.on('error', () => {}); // The child can close before the last write drains.
    const requests = [rpc('tools/call', { name: 'hm_ps' }), rpc('ping', {}, 2), rpc('ping', {}, 3), rpc('ping', {}, 4)];
    child.stdin.write(requests.map(frame => JSON.stringify(frame) + '\n').join(''));
    if (mode === 'overflow') child.stdin.write(Buffer.alloc(3 * 1024 * 1024, 32));
    assert.equal(await closed, 0, mode);
  }
});

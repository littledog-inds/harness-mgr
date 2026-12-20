import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateInvocation } from '../../src/cli/safety.js';
import { findCommandSpec } from '../../src/cli/shared.js';
import { createMcpServer, runStdioMcpServer } from '../../src/mcp-server.js';
import { VERSION_KEY, CAPABILITIES_KEY, MODERN_VERSION, LEGACY_VERSIONS } from '../../src/mcp-server-protocol.js';
import { checkLatestVersions, readVersionCache, getVersionCachePath } from '../../src/versions.js';
import { collectLiveMcpTargets } from '../../src/live-probes.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { rmTemp } from '../helpers/rm-temp.js';

const meta = { [VERSION_KEY]: MODERN_VERSION, [CAPABILITIES_KEY]: {} };
const rpc = (method, params = {}, id = 1) => ({ jsonrpc: '2.0', id, method, params });
const call = (name, extra = {}, id = 1) => rpc('tools/call', { name, ...extra }, id);
const read = uri => rpc('resources/read', { uri });
const status = 'hm://status/summary';
const registrations = 'hm://mcp/registrations';
const latest = 'hm://backups/latest';
const rules = 'hm://doctor/rules/';
const live = 'hm_doctor_live';
const refresh = 'hm_refresh_versions';
const online = { allowNetwork: true, allowWrite: true, env: { HM_OFFLINE: '0' }, session: null };
const deps = modules => ({
  loadConfig: () => ({}),
  loadModule: async key => {
    if (!Object.hasOwn(modules, key)) throw new Error('Unexpected module ' + key);
    return modules[key];
  },
});

for (const version of [MODERN_VERSION, ...LEGACY_VERSIONS]) {
  test(`#1262: ${version} prompt and resource discovery and reads`, async () => {
    const modern = version === MODERN_VERSION;
    const server = createMcpServer({ session: null, handlerDeps: deps({}) });
    const send = (method, params) => server.handleMessage(rpc(method, { ...params, ...(modern ? { _meta: meta } : {}) }));
    const hello = await send(modern ? 'server/discover' : 'initialize', { protocolVersion: version });
    assert.deepEqual(hello.result.capabilities.prompts, modern ? {} : { listChanged: false });
    assert.deepEqual(hello.result.capabilities.resources, modern ? {} : { subscribe: false, listChanged: false });
    const list = await send('prompts/list');
    assert.deepEqual(list.result.prompts.map(p => p.name), ['hm-triage', 'hm-mcp-sync', 'hm-checkpoint']);
    for (const { name } of list.result.prompts) {
      const { result } = await send('prompts/get', { name, arguments: {} });
      assert.equal(result.messages[0].role, 'user');
      assert.equal(result.messages[0].content.type, 'text');
      assert.match(result.messages[0].content.text, /hm_(doctor|mcp_list|backup_create)/);
      assert.equal(result.resultType, modern ? 'complete' : undefined);
    }
    const resources = await send('resources/list');
    assert.deepEqual(resources.result.resources.map(r => r.uri), [status, registrations, latest]);
    const templates = await send('resources/templates/list');
    assert.equal(templates.result.resourceTemplates[0].uriTemplate, rules + '{ruleId}');
    const rule = await send('resources/read', { uri: rules + 'config-syntax:json' });
    assert.match(rule.result.contents[0].text, /RFC 8259/);
    const expanded = await send('resources/read', { uri: rules + 'config-syntax%3Ajson' });
    assert.equal(expanded.result.contents[0].text, rule.result.contents[0].text);
    for (const { result } of [list, resources, templates, rule]) {
      assert.equal(result.ttlMs, modern ? 60000 : undefined);
      assert.equal(result.cacheScope, modern ? 'private' : undefined);
      assert.equal(result.resultType, modern ? 'complete' : undefined);
    }
    assert.equal((await send('prompts/get', { name: 'hm-triage', arguments: { cwd: '.' } })).error.code, -32602);
    assert.equal((await send('resources/list', { cursor: false })).error.code, -32602);
    assert.equal((await send('resources/read', { uri: rules + 'repair' })).result.contents[0].mimeType, 'application/json');
  });
}

test('#1262: invalid identifiers never resolve paths or echo untrusted values', async () => {
  const { handleMessage } = createMcpServer({ session: null, handlerDeps: deps({}) });
  for (const name of ['private-marker', '__proto__', 'constructor', 7]) {
    const res = await handleMessage(rpc('prompts/get', { name }));
    assert.equal(res.error.code, -32602);
    assert.doesNotMatch(JSON.stringify(res), /private-marker/);
  }
  for (const path of ['../private-marker', '%2e%2e%2fprivate-marker', 'constructor', 'toString', 'repair?private-marker', '__proto__']) {
    const res = await handleMessage(read(rules + path));
    assert.equal(res.error.code, -32002);
    assert.doesNotMatch(JSON.stringify(res), /private-marker/);
  }
  for (const uri of [null, {}, '', false]) assert.equal((await handleMessage(read(uri))).error.code, -32602);
  assert.equal((await handleMessage(rpc('resources/read', { uri: status, _meta: { [VERSION_KEY]: MODERN_VERSION } }))).error.code, -32021);
});

test('#1262: cached inventory, registration matrix and latest metadata discard raw records on every platform', async () => {
  for (const location of ['/home/private-marker', '/Users/private-marker', 'C:\\Users\\private-marker', '\\\\wsl.localhost\\private-marker']) {
    const snapshot = { id: '20260101T000000Z-abcdef', createdAt: '2026-01-01T00:00:00.000Z', note: location, entryCount: 2 };
    const scans = [];
    const group = { canonicalName: 'example', harnesses: ['codex', location], missingHarnesses: ['claude'],
      status: 'ok', transport: 'http', entries: [{ url: 'https://example.invalid/private-marker', headers: { value: location } }] };
    const modules = {
      versions: { readVersionCache: () => ({ installedById: {
        codex: { installedVersion: '1.2.3', latestVersion: location, activePath: location },
        'private-marker': { installedVersion: '1.2.3' },
      } }) },
      ecosystemShared: { isRemoteOrWslUncPath: () => false, resolveLocalPathSafe: p => ({ ok: true, path: p, isDirectory: true }) },
      registry: { getActiveRegistry: () => ({}) },
      ecosystem: { scanEcosystemAsync: opts => {
        scans.push(opts);
        const mcpGroups = Array.from({ length: 51 }, () => ({ ...group }));
        mcpGroups[1].canonicalName = 'ghp-' + 'x'.repeat(32);
        return { mcpGroups };
      } },
      backup: { listBackupSnapshotsAsync: () => ({ ok: true, snapshots: [snapshot], storeDir: null }), isValidSnapshotId: id => id === snapshot.id },
    };
    const { handleMessage } = createMcpServer({ session: null, handlerDeps: deps(modules) });
    const get = async uri => {
      const res = await handleMessage(read(uri));
      assert.doesNotMatch(JSON.stringify(res), /private-marker|activePath|headers|note|storeDir/);
      assert.equal(res.result.contents[0].uri, uri);
      return JSON.parse(res.result.contents[0].text);
    };
    assert.deepEqual((await get(status)).harnesses, [{ id: 'codex', installedVersion: '1.2.3', latestVersion: null }]);
    const matrix = await get(registrations);
    assert.equal(matrix.truncated, true);
    assert.equal(matrix.registrations.length, 50);
    assert.equal(matrix.registrations[1].name, '[REDACTED]');
    assert.deepEqual(matrix.registrations[0].harnesses, ['codex']);
    assert.equal(scans[0].skipCacheWrite, true);
    assert.equal((await get(latest)).latest.id, snapshot.id);
    modules.backup.listBackupSnapshotsAsync = () => ({ ok: true, snapshots: [] });
    assert.deepEqual(await get(latest), { latest: null });
  }
});

test('#1262: reads share cancellation and admission limits, and hide storage errors', async () => {
  const { handleMessage } = createMcpServer({ session: null, maxConcurrentToolCalls: 1, handlerDeps: deps({
    backup: { listBackupSnapshotsAsync: ({ signal }) => new Promise(resolve => {
      const end = () => resolve({ ok: false, error: 'private-marker' });
      if (signal.aborted) end();
      else signal.addEventListener('abort', end, { once: true });
    }) },
    versions: { readVersionCache: () => { throw new Error('private-marker'); } },
  }) });
  const running = handleMessage(rpc('resources/read', { uri: latest, _meta: meta }, 2));
  assert.equal((await handleMessage(read(status))).error.code, -32000);
  await handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
  assert.equal(await running, null);
  const failed = await handleMessage(read(status));
  assert.equal(failed.error.code, -32603);
  assert.doesNotMatch(JSON.stringify(failed), /private-marker/);
});

test('#1262: network approval is strictly boolean and independent from write approval', async () => {
  for (const allowNetwork of [undefined, false, 1, 'true', true]) {
    for (const allowWrite of [false, true]) {
      const calls = [];
      const toolHandlers = { [live]: async () => calls.push(live), [refresh]: async () => calls.push(refresh) };
      const server = createMcpServer({ ...online, allowNetwork, allowWrite, toolHandlers, handlerDeps: deps({}) });
      const tools = (await server.handleMessage(rpc('tools/list'))).result.tools;
      for (const name of [live, refresh]) {
        const enabled = allowNetwork === true && (name === live || allowWrite);
        const tool = tools.find(t => t.name === name);
        assert.equal(Boolean(tool), enabled);
        if (enabled) {
          assert.equal(tool.annotations.openWorldHint, true);
          assert.equal(tool.annotations.readOnlyHint, name === live);
          assert.equal((await server.handleMessage(call(name, { arguments: { url: 'invalid' } }))).error.code, -32602);
        }
        const response = await server.handleMessage(call(name));
        assert.equal(response.result?.isError === false, enabled);
        assert.equal(calls.filter(n => n === name).length, Number(enabled));
      }
    }
  }
});

test('#1262: CLI, environment and saved offline policy block both handlers before I/O', async () => {
  for (const opts of [{ offline: true }, { env: { HM_OFFLINE: '1' } }, { env: {}, handlerDeps: { loadConfig: () => ({ offlineMode: true }) } }]) {
    let calls = 0;
    const handler = async () => ++calls;
    const { handleMessage } = createMcpServer({ ...online, handlerDeps: deps({}), ...opts, toolHandlers: { [live]: handler, [refresh]: handler } });
    for (const name of [live, refresh]) {
      const { result } = await handleMessage(call(name));
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /offline/);
    }
    assert.equal(calls, 0);
  }
});

test('#1262: bounded live probes skip commands and workspace entries, report progress and return only counts', async () => {
  const target = { transport: 'http', scope: 'global', url: 'https://example.invalid/private-marker' };
  let observed;
  const liveProbes = {
    collectLiveMcpTargets: () => [
      { ...target, transport: 'stdio' }, { ...target, workspaceScoped: true }, { ...target, disabled: true },
      { ...target, scope: 'project' }, { ...target, notApproved: true }, ...Array.from({ length: 9 }, () => ({ ...target })),
    ],
    runDoctorLiveProbes: async opts => {
      observed = opts;
      return { summary: { mcp: { healthy: 1 }, auth: { checked: 1 } }, auth: ['private-marker'] };
    },
  };
  const { handleMessage } = createMcpServer({ ...online, handlerDeps: deps({ liveProbes }) });
  const frames = [];
  const notify = f => frames.push(f);
  const res = await handleMessage(call(live, { _meta: { ...meta, progressToken: 0 } }), { notify });
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.truncated, true);
  assert.doesNotMatch(JSON.stringify(res), /private-marker/);
  assert.equal(observed.servers.length, 8);
  assert.ok(observed.servers.every(s => s.transport === 'http' && !s.disabled && !s.workspaceScoped && !s.notApproved && s.scope === 'global'));
  assert.equal(observed.runCliAuthProbes, false);
  assert.equal(fs.realpathSync(observed.cwd), fs.realpathSync(process.cwd()));
  assert.equal(observed.allowWorkspaceMcp, false);
  assert.equal(observed.timeoutMs, 3000);
  assert.deepEqual(frames.map(f => f.params), [0, 1, 2].map(progress => ({ progressToken: 0, progress, total: 2 })));
  await handleMessage(call(live), { notify });
  assert.equal(frames.length, 3);
});

test('#1262: refresh forces upstream checks and reports partial results and failed persistence', async () => {
  let observed;
  const versions = { checkLatestVersions: async (rows, opts) => {
    observed = { rows, opts };
    return [{ latestCheckStatus: 'fresh' }, { latestCheckStatus: 'cached', latestCheckError: 'private-marker' }];
  } };
  const { handleMessage } = createMcpServer({ ...online, handlerDeps: deps({ versions }) });
  const { result } = await handleMessage(call(refresh));
  assert.deepEqual(result.structuredContent, { total: 2, refreshed: 1, failed: 1 });
  assert.doesNotMatch(JSON.stringify(result), /private-marker/);
  assert.ok(observed.rows.length);
  assert.equal(observed.opts.force, true);
  assert.equal(observed.opts.includeStars, false);
  assert.ok(observed.opts.signal instanceof AbortSignal);
  assert.ok(!observed.opts.skipCacheWrite);
  versions.checkLatestVersions = async () => Object.assign([], { versionCachePersisted: false });
  assert.equal((await handleMessage(call(refresh))).result.isError, true);
});

test('#1262: stdio progress frames precede the result and use the supplied token', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let wire = '';
  output.on('data', data => { wire += data; });
  const done = runStdioMcpServer({ input, output, env: online.env, allowNetwork: true,
    toolHandlers: { [live]: async (_, { progress }) => { progress(1); return { ok: true }; } } });
  input.end(JSON.stringify(call(live, { _meta: { progressToken: 'job-1' } })) + '\n');
  await done;
  const frames = wire.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(frames[0], { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'job-1', progress: 1, total: 2 } });
  assert.equal(frames[1].result.isError, false);
});

test('#1262: --allow-network applies only to stdio startup', () => {
  const spec = findCommandSpec('mcp-server');
  const flags = new Set(['--allow-network']);
  assert.doesNotThrow(() => validateInvocation(spec, flags, []));
  for (const action of ['install', 'uninstall', 'verify']) {
    assert.throws(() => validateInvocation(spec, flags, [action]), { code: 'UNKNOWN_OPTION' }, action);
  }
});

test('#1262: real CLI flags register both tools but --offline refuses calls', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-'));
  t.after(() => rmTemp(home));
  const env = { ...process.env, HOME: home, USERPROFILE: home, HM_CONFIG_DIR: home, HM_CACHE_DIR: home, HM_OFFLINE: '0' };
  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const input = [rpc('tools/list'), call(live, {}, 2), call(refresh, {}, 3)].map(m => JSON.stringify(m)).join('\n') + '\n';
  const res = spawnSync(process.execPath, [bin, 'mcp-server', '--allow-network', '--allow-write', '--offline'], {
    input, env, shell: false, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(res.status, 0, res.stderr);
  const messages = res.stdout.trim().split('\n').map(line => JSON.parse(line));
  const tools = messages.find(m => m.id === 1).result.tools.map(t => t.name);
  assert.ok(tools.includes(live) && tools.includes(refresh));
  for (const id of [2, 3]) assert.match(messages.find(m => m.id === id).result.content[0].text, /offline/);
});

test('#1262: refresh persists via the real cache writer with stubbed upstream responses', async t => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cache-'));
  t.after(() => rmTemp(cacheDir));
  const versions = {
    checkLatestVersions: (rows, opts) => checkLatestVersions(rows, {
      ...opts, cacheDir, fetchJson: async () => ({ tag_name: 'v1.2.3', version: '1.2.3', info: { version: '1.2.3' } }),
    }),
  };
  const { handleMessage } = createMcpServer({ ...online, handlerDeps: deps({ versions }) });
  const { result } = await handleMessage(call(refresh));
  assert.equal(result.isError, false);
  assert.ok(result.structuredContent.refreshed > 0);
  assert.equal(readVersionCache({ cacheDir }).installedById.codex.latestVersion, '1.2.3');
  if (process.platform !== 'win32') assert.equal(fs.statSync(getVersionCachePath(cacheDir)).mode & 0o777, 0o600);
});

test('#1262: real target discovery excludes local commands and propagates cancellation to the probe', async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-targets-'));
  t.after(() => rmTemp(homeDir));
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({ mcpServers: {
    local: { command: 'never-run' }, remote: { type: 'http', url: 'https://example.invalid/mcp' },
  } }), { mode: 0o600, flag: 'wx' });
  let observed;
  const liveProbes = {
    collectLiveMcpTargets,
    runDoctorLiveProbes: async opts => {
      observed = opts;
      await new Promise(resolve => opts.signal.addEventListener('abort', resolve, { once: true }));
      return { summary: {} };
    },
  };
  const { handleMessage } = createMcpServer({ ...online, homeDir, handlerDeps: deps({ liveProbes }) });
  const frames = [];
  const running = handleMessage(call(live, { _meta: { ...meta, progressToken: 'job' } }), { notify: frame => frames.push(frame) });
  await new Promise(resolve => setImmediate(resolve));
  await handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  assert.equal(await running, null);
  assert.deepEqual(observed.servers.map(s => s.name), ['remote']);
  assert.equal(observed.signal.aborted, true);
  assert.deepEqual(frames.map(f => f.params.progress), [0, 1]);
});

test('#1262 review: a repo-local CODEX_HOME stays out of probes and global HTTP placeholders expand once', async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-scope-'));
  t.after(() => rmTemp(homeDir));
  const cwd = path.join(homeDir, 'repo');
  const codex = path.join(cwd, 'custom-codex');
  fs.mkdirSync(codex, { recursive: true });
  fs.writeFileSync(path.join(codex, 'config.toml'), '[mcp_servers.local]\nurl = "https://example.invalid/local"\n', { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(path.join(homeDir, '.claude.json'), JSON.stringify({
    mcpServers: { remote: { type: 'http', url: '{env:MCP_URL}' } },
  }), { mode: 0o600, flag: 'wx' });
  const env = { ...online.env, CODEX_HOME: codex, MCP_URL: 'https://example.invalid/global' };
  assert.ok(collectLiveMcpTargets({ cwd: null, env, homeDir }).some(s => s.name === 'local' && !s.workspaceScoped));
  for (const session of [null, { active: true, meta: { triggerScope: 'workspace', originCwd: cwd } }]) {
    let observed;
    const liveProbes = { collectLiveMcpTargets, runDoctorLiveProbes: async opts => {
      observed = opts;
      return { summary: { mcp: { total: opts.servers.length } } };
    } };
    const { handleMessage } = createMcpServer({
      ...online, env, homeDir, cwd: session ? homeDir : cwd, session, handlerDeps: deps({ liveProbes }),
    });
    const { result } = await handleMessage(call(live));
    assert.equal(result.isError, false);
    assert.deepEqual(observed.servers.map(s => [s.name, s.url, s._envExpanded]), [['remote', env.MCP_URL, true]]);
    assert.doesNotMatch(JSON.stringify(result), /example\.invalid/);
  }
});

test('#1262 review: both network tools fail closed when a saved config becomes unreadable', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-offline-'));
  t.after(() => rmTemp(dir));
  const original = process.env.HM_CONFIG_DIR;
  t.after(() => {
    if (original === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = original;
  });
  process.env.HM_CONFIG_DIR = dir;
  const file = path.join(dir, 'config.json');
  writeFileAtomic(file, '{"offlineMode":true}', { mode: 0o600 });
  let calls = 0;
  const handler = async () => ++calls;
  const { handleMessage } = createMcpServer({ ...online, env: {}, toolHandlers: { [live]: handler, [refresh]: handler } });
  for (const name of [live, refresh]) assert.equal((await handleMessage(call(name))).result.isError, true);
  writeFileAtomic(file, '{', { mode: 0o600 });
  for (const name of [live, refresh]) assert.equal((await handleMessage(call(name))).result.isError, true);
  assert.equal(calls, 0);
});

test('#1262 review: a failed refresh releases the queue only after its cache work ends', async () => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const order = [];
  const versions = { checkLatestVersions: async () => {
    if (order.length) {
      order.push('second');
      return [{ latestCheckStatus: 'fresh' }];
    }
    order.push('first');
    await blocked;
    order.push('end');
    throw new Error('private-marker');
  } };
  const { handleMessage } = createMcpServer({ ...online, handlerDeps: deps({ versions }) });
  const first = handleMessage(call(refresh));
  const second = handleMessage(call(refresh, {}, 2));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['first']);
  release();
  const failed = await first;
  assert.equal(failed.result.isError, true);
  assert.doesNotMatch(JSON.stringify(failed), /private-marker/);
  assert.equal((await second).result.structuredContent.refreshed, 1);
  assert.deepEqual(order, ['first', 'end', 'second']);
});

test('#1262 review: an incomplete scan never reports an empty store or an older snapshot as latest', async () => {
  for (const snapshots of [[], [{ id: '20260101T000000Z-abcdef' }]]) {
    const backup = {
      listBackupSnapshotsAsync: async () => ({ ok: true, snapshots, scanErrors: ['private-marker'] }),
      isValidSnapshotId: () => true,
    };
    const { handleMessage } = createMcpServer({ session: null, handlerDeps: deps({ backup }) });
    const response = await handleMessage(read(latest));
    assert.equal(response.error.code, -32603);
    assert.doesNotMatch(JSON.stringify(response), /private-marker|abcdef/);
  }
});

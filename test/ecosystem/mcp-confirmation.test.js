import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { rmTemp } from '../helpers/rm-temp.js';
import { validateValueAgainstJsonSchema } from '../../src/cli-json-schemas.js';
import { MCP_TOOL_OUTPUT_SCHEMAS } from '../../src/mcp-tool-schemas.js';
import { createMcpServer, createDefaultToolHandlers, runStdioMcpServer } from '../../src/mcp-server.js';
import { CAPABILITIES_KEY, VERSION_KEY, MODERN_VERSION } from '../../src/mcp-server-protocol.js';
import { planLspInstall } from '../../src/lsp-install.js';
import { claudeLspPaths, HM_LSP_PLUGIN_KEY } from '../../src/ecosystem/lsp-wiring.js';
import { manifestMcpRequirementKey } from '../../src/project-manifest.js';
import { FINDING_IO } from '../../src/doctor/fixers/dup-paragraph.js';
import { tryStrictWriterLockAsync } from '../../src/file-lock.js';

const meta = { [VERSION_KEY]: MODERN_VERSION, [CAPABILITIES_KEY]: { elicitation: { form: {} } } };
const args = { kind: 'mcp-windows' };
const accept = { action: 'accept', content: { confirm: true } };
const retry = (requestState, confirm = accept) => ({ requestState, inputResponses: { confirm } });
const rpc = (id, name, params) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, ...params } });
const read = (file) => fs.readFileSync(file, 'utf8');

function setEnv(t, key, value) {
  const prior = process.env[key];
  process.env[key] = value;
  t.after(() => { if (prior === undefined) delete process.env[key]; else process.env[key] = prior; });
}

// Stub only the inventory. Use the real planner, lock, backup store and atomic replacement.
function setup(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-confirm-')));
  t.after(() => rmTemp(home));
  const store = path.join(home, 'snapshots');
  setEnv(t, 'HM_BACKUP_DIR', store);
  const file = path.join(home, '.mcp.json');
  const config = { mcpServers: { demo: { command: 'npx', args: ['demo'], env: { CUSTOM: 'private-value' } } } };
  const before = JSON.stringify(config) + '\r\n';
  fs.writeFileSync(file, before);
  const item = { ...args, key: 'mcp:demo', path: file, runner: 'npx', mcp: { name: 'demo' } };
  const fixture = { home, file, store, before, item, time: 1, scans: 0,
    items: () => read(file).includes('cmd') ? [] : [item] };
  const modules = {
    ecosystemShared: { isRemoteOrWslUncPath: () => false, resolveLocalPathSafe: (p) => ({ ok: true, path: p, isDirectory: true }) },
    ecosystem: { scanEcosystemAsync: async () => ({}) },
    registry: { getActiveRegistry: () => ({}) },
    scanner: { scanHostHarnesses: async () => ({}), scanLeftoverArtifacts: () => [] },
    doctorWorker: { runDoctorDiagnosticsAsync: async () => { fixture.scans++; return { items: fixture.items() }; } },
    wsl: { listWslDistros: async () => ({ available: true, distros: [{ name: 'local-distro' }] }), loadWslCache: () => ({}) },
  };
  const handlerDeps = {
    getCwd: () => home, loadConfig: () => ({}), loadModule: async (name) => modules[name],
    isWin: true, resolveWslExe: () => 'wsl.exe', homeDir: home,
    runProjectDoctorAudit: async () => ({ items: [], summary: {} }),
  };
  const server = createMcpServer({ allowWrite: true, homeDir: home, now: () => fixture.time, handlerDeps });
  let id = 0;
  const call = async (params = {}, options = {}) =>
    (await server.handleMessage(rpc(++id, 'hm_doctor_fix', { arguments: args, _meta: meta, ...params }), options))?.result ?? null;
  return Object.assign(fixture, { server, handlerDeps, call });
}

function checkFixResult(result, planned, applied) {
  const check = validateValueAgainstJsonSchema(result, MCP_TOOL_OUTPUT_SCHEMAS.hm_doctor_fix.variants.default);
  assert.equal(check.ok, true, check.errors.join('; '));
  assert.deepEqual(result.summary, { planned, applied, skipped: 0, failed: 0 });
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.failed, []);
}

test('#1261 read-only refusal, dry run, redacted legacy fallback and v2 form', async (t) => {
  const f = setup(t);
  const disabled = await createMcpServer().handleMessage(rpc(1, 'hm_doctor_fix', { arguments: args, _meta: meta }));
  assert.equal(disabled.error.code, -32010);
  const dry = await f.call({ arguments: { ...args, dryRun: true } });
  const plan = dry.structuredContent;
  checkFixResult(plan, 1, 0);
  assert.equal(plan.cwd.includes(f.home), false);
  assert.match(plan.planId, /^[a-f0-9]{64}$/);
  assert.match(plan.diffText, /--- .*\n\+\+\+ /);
  assert.match(plan.diffText, /cmd/);
  assert.ok(plan.diffText.length <= 8192);
  for (const _meta of [undefined, { ...meta, [CAPABILITIES_KEY]: {} }, { ...meta, [CAPABILITIES_KEY]: { elicitation: { url: {} } } }]) {
    const res = await f.call({ _meta });
    checkFixResult(res.structuredContent, 1, 0);
    assert.equal(res.structuredContent.command, 'hm doctor --fix mcp-windows');
    assert.equal(res.structuredContent.planId, plan.planId);
    assert.equal(res.requestState, undefined);
    assert.doesNotMatch(JSON.stringify(res), /private-value/);
  }
  const prompt = await f.call();
  assert.equal(prompt.resultType, 'input_required');
  const form = prompt.inputRequests.confirm;
  assert.equal(form.method, 'elicitation/create');
  assert.equal(form.params.mode, 'form');
  assert.equal(form.params.requestedSchema.properties.confirm.type, 'boolean');
  assert.ok(form.params.message.includes(plan.planId));
  assert.ok(form.params.message.includes(plan.diffText));
  assert.doesNotMatch(JSON.stringify(prompt), /private-value/);
  assert.equal(form.params.message.includes(f.home), false);
  assert.equal(read(f.file), f.before);
  assert.equal(fs.existsSync(f.store), false);
});

test('#1261 host-only previews satisfy the Doctor schema without inventing a workspace', async (t) => {
  const f = setup(t);
  const server = createMcpServer({
    allowWrite: true, homeDir: f.home, handlerDeps: f.handlerDeps,
    session: { active: true, meta: { triggerScope: 'host' } },
  });
  const { result } = await server.handleMessage(rpc(1, 'hm_doctor_fix', { arguments: { ...args, dryRun: true } }));
  checkFixResult(result.structuredContent, 1, 0);
  assert.equal(result.structuredContent.cwd, '');
});

test('#1261 only the first valid retry commits, backs up and rechecks Doctor', async (t) => {
  const f = setup(t);
  const { requestState } = await f.call();
  const [first, replay] = await Promise.all([f.call(retry(requestState)), f.call(retry(requestState))]);
  assert.equal(first.isError, false, first.content[0].text);
  assert.equal(first.structuredContent.verified, true);
  checkFixResult(first.structuredContent, 1, 1);
  assert.ok(first.structuredContent.backupId);
  assert.equal(f.scans, 3);
  checkFixResult((await f.call()).structuredContent, 0, 0);
  assert.equal(replay.isError, true);
  assert.equal((await f.call(retry(requestState))).isError, true);
  const server = JSON.parse(read(f.file)).mcpServers.demo;
  assert.equal(server.command, 'cmd');
  assert.equal(server.env.CUSTOM, 'private-value');
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.file).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(f.store), true);
});

test('#1261 decline, cancellation, false, forged approval, changed arguments, MAC and expiry', async (t) => {
  const f = setup(t);
  for (const answer of [{ action: 'decline' }, { action: 'cancel' }, { action: 'accept', content: { confirm: false } },
    { action: 'accept', content: { confirm: 'true' } }, { approved: true }]) {
    const { requestState } = await f.call();
    assert.equal((await f.call(retry(requestState, answer))).isError, true);
    assert.equal((await f.call(retry(requestState))).isError, true);
  }
  const { requestState } = await f.call();
  const altered = requestState.slice(0, -1) + (requestState.endsWith('a') ? 'b' : 'a');
  for (const params of [retry(altered), { ...retry(requestState), arguments: { ...args, cwd: f.home } },
    { ...retry(requestState), arguments: { kind: 'auth-perms' } }, { ...retry(requestState), _meta: undefined },
    { arguments: { ...args, approved: true } }, { inputResponses: { confirm: accept } }]) {
    assert.equal((await f.call(params)).isError, true);
  }
  f.time += 120_000;
  assert.equal((await f.call(retry(requestState))).isError, true);
  assert.equal(read(f.file), f.before);
  assert.equal(fs.existsSync(f.store), false);
});

test('#1261 concurrent edit hidden by redaction, writer lock and backup failure leave bytes untouched', async (t) => {
  const f = setup(t);
  const { requestState } = await f.call();
  const changed = f.before.replace('private-value', 'changed-value');
  fs.writeFileSync(f.file, changed);
  assert.equal((await f.call(retry(requestState))).isError, true);
  assert.equal(read(f.file), changed);
  const unlock = await tryStrictWriterLockAsync(path.join(f.home, '.hm-mcp-doctor.lock'));
  try {
    assert.equal((await f.call(retry((await f.call()).requestState))).isError, true);
    assert.equal(fs.existsSync(f.store), false);
  } finally { await unlock(); }
  fs.writeFileSync(f.store, 'unavailable');
  assert.equal((await f.call(retry((await f.call()).requestState))).isError, true);
  assert.equal(read(f.file), changed);
});

test('#1261 cancellation while retry is in flight consumes state without a write', async (t) => {
  const f = setup(t);
  const { requestState } = await f.call();
  const pending = f.call(retry(requestState));
  await f.server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
  assert.equal(await pending, null);
  assert.equal((await f.call(retry(requestState))).isError, true);
  assert.equal(read(f.file), f.before);
  assert.equal(fs.existsSync(f.store), false);
});

test('#1261 no manual, installer, linked, remote or oversized config approvals', async (t) => {
  const f = setup(t);
  for (const kind of ['repair', 'toolchain', 'lsp-broken', 'project-harness-missing', 'node-outdated']) {
    assert.equal((await f.call({ arguments: { kind } })).isError, true);
  }
  for (const overrides of [{ manualOnly: true }, { fixTier: 'manual-guided' },
    { path: String.raw`\\wsl.localhost\distro\config.json` }]) {
    f.items = () => [{ ...f.item, ...overrides }];
    assert.deepEqual((await f.call()).structuredContent.planned, []);
  }
  const linked = path.join(f.home, 'linked');
  const real = path.join(f.home, 'real');
  fs.mkdirSync(real);
  fs.symlinkSync(real, linked, process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(real, 'config.json'), f.before);
  f.items = () => [{ ...f.item, path: path.join(linked, 'config.json') }];
  assert.deepEqual((await f.call()).structuredContent.planned, []);
  f.items = () => [f.item];
  fs.writeFileSync(f.file, f.before.replace('["demo"]', JSON.stringify(Array(1000).fill('demo'))));
  const large = await f.call();
  assert.equal(large.requestState, undefined);
  assert.ok(large.structuredContent.diffText.length <= 8192);
  assert.equal(large.structuredContent.truncated, true);
  assert.equal(fs.existsSync(f.store), false);
});

function lspFixture(t) {
  const f = setup(t);
  const dir = path.join(f.home, '.config', 'opencode');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'opencode.json');
  const bin = path.join(f.home, process.platform === 'win32' ? 'gopls.exe' : 'gopls');
  fs.writeFileSync(bin, '', { mode: 0o755 });
  setEnv(t, 'PATH', f.home + path.delimiter + process.env.PATH);
  const kind = 'lsp-unwired';
  const item = { key: 'lsp-unwired:lsp-gopls', kind, missingHarnesses: ['opencode'], lsp: { id: 'lsp-gopls' } };
  return { f, file, bin, item, params: { arguments: { kind } } };
}

test('#1261 LSP wiring needs an existing config and refuses manual Windows shims', async (t) => {
  const { f, file, item, params } = lspFixture(t);
  f.items = () => [item];
  assert.deepEqual((await f.call(params)).structuredContent.planned, []);
  fs.writeFileSync(file, '{}');
  f.items = () => [{ ...item, scriptShim: true }];
  assert.deepEqual((await f.call(params)).structuredContent.planned, []);
  f.items = () => read(file).includes('gopls') ? [] : [item];
  const prompt = await f.call(params);
  assert.equal(prompt.resultType, 'input_required');
  const result = await f.call({ ...params, ...retry(prompt.requestState) });
  assert.equal(result.structuredContent?.verified, true, result.content[0].text);
  assert.equal(JSON.parse(read(file)).lsp.gopls.command[0], 'gopls');
  assert.equal(read(f.file), f.before);
});

test('#1261 project MCP sync binds the canonical source and creates only the missing target', async (t) => {
  const f = setup(t);
  const kind = 'project-mcp-missing';
  const req = { name: 'sample', scope: 'project', harnesses: ['cursor'] };
  const source = path.join(f.home, 'hm.mcp.json');
  const target = path.join(f.home, '.cursor', 'mcp.json');
  fs.writeFileSync(path.join(f.home, 'hm.json'), JSON.stringify({ schemaVersion: 1, mcp: [{ name: req.name, scope: req.scope, harness: req.harnesses }] }));
  const argv = ['demo.js', '--url=https://example.invalid/private-route', '-HX-Demo: private-one',
    '-sH', 'X-Test: private-two', '-sHX-Test: private-three'];
  fs.writeFileSync(source, JSON.stringify({ mcpServers: { sample: { command: 'node', args: argv } } }));
  f.items = () => fs.existsSync(target) ? [] : [{ key: manifestMcpRequirementKey(req), kind, canSyncMcp: true }];
  const params = { arguments: { kind } };
  const prompt = await f.call(params);
  assert.equal(prompt.resultType, 'input_required', prompt.content?.[0]?.text);
  const legacy = await f.call({ ...params, _meta: undefined });
  assert.match(legacy.structuredContent.diffText, /demo.js/);
  assert.match(prompt.inputRequests.confirm.params.message, /demo.js/);
  assert.doesNotMatch(JSON.stringify([legacy, prompt]), /private-route|private-one|private-two|private-three/);
  fs.appendFileSync(source, '\n');
  assert.equal((await f.call({ ...params, ...retry(prompt.requestState) })).isError, true);
  assert.equal(fs.existsSync(target), false);
  const result = await f.call({ ...params, ...retry((await f.call(params)).requestState) });
  assert.equal(result.structuredContent?.verified, true, result.content[0].text);
  assert.equal(JSON.parse(read(target)).mcpServers.sample.command, 'node');
  assert.deepEqual(JSON.parse(read(target)).mcpServers.sample.args, argv);
});

test('#1261 progress is scoped to full host and WSL scans, for both protocol eras', async (t) => {
  const { server } = setup(t);
  for (const name of ['hm_doctor', 'hm_wsl_status']) {
    for (const _meta of [{}, meta]) {
      for (const progressToken of [0, 'scan', undefined, null, {}, false]) {
        const frames = [];
        const response = await server.handleMessage(rpc(1, name, { _meta: { ..._meta, progressToken } }),
          { notify: (frame) => frames.push(frame) });
        assert.equal(response.result.isError, false);
        assert.deepEqual(frames.map((f) => f.params.progress), [0, 'scan'].includes(progressToken) ? [0, 1, 2] : []);
        for (const frame of frames) {
          assert.equal(frame.method, 'notifications/progress');
          assert.equal(frame.id, undefined);
          assert.equal(frame.params.progressToken, progressToken);
          assert.equal(frame.params.total, 2);
          assert.doesNotMatch(frame.params.message, /local-distro|private-value/);
        }
      }
    }
  }
  const frames = [];
  await server.handleMessage(rpc(2, 'hm_doctor', { arguments: { project: true }, _meta: { progressToken: 1 } }),
    { notify: (frame) => frames.push(frame) });
  assert.deepEqual(frames, []);
});

test('#1261 stdio orders progress frames before the tool result', async (t) => {
  const { handlerDeps } = setup(t);
  const input = new PassThrough();
  const output = new PassThrough();
  let data = '';
  output.on('data', (chunk) => { data += chunk; });
  const done = runStdioMcpServer({ input, output, toolHandlers: createDefaultToolHandlers(handlerDeps) });
  input.end(JSON.stringify(rpc(1, 'hm_wsl_status', { _meta: { ...meta, progressToken: 7 } })) + '\n');
  await done;
  const frames = data.trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(frames.map((f) => f.params?.progressToken ?? f.id), [7, 7, 7, 1]);
  assert.equal(frames.at(-1).result.resultType, 'complete');
});

for (const change of ['cancel', 'expire', 'edit']) {
  test(`#1261 recheck after backup, before publication: ${change}`, async (t) => {
    const f = setup(t);
    const abort = new AbortController();
    const { requestState } = await f.call();
    const backup = FINDING_IO.invokeBackupStrict;
    const concurrent = f.before + ' ';
    const hook = t.mock.method(FINDING_IO, 'invokeBackupStrict', async (...params) => {
      const result = await backup(...params);
      if (change === 'cancel') abort.abort();
      if (change === 'expire') f.time += 120_000;
      if (change === 'edit') fs.writeFileSync(f.file, concurrent);
      return result;
    });
    const res = await f.call(retry(requestState), { signal: abort.signal });
    assert.equal(hook.mock.callCount(), 1);
    assert.ok((await hook.mock.calls[0].result).backupId);
    if (change === 'cancel') assert.equal(res, null);
    else assert.equal(res.isError, true);
    assert.equal(read(f.file), change === 'edit' ? concurrent : f.before);
    assert.equal(fs.existsSync(path.join(f.home, '.hm-mcp-doctor.lock')), false);
  });
}

test('#1261 server-local state and failed verification never report a verified repair', async (t) => {
  const f = setup(t);
  f.items = () => [f.item];
  const { requestState } = await f.call();
  const other = createMcpServer({ allowWrite: true, handlerDeps: f.handlerDeps, homeDir: f.home });
  const replay = await other.handleMessage(rpc(1, 'hm_doctor_fix', { _meta: meta, arguments: args, ...retry(requestState) }));
  assert.equal(replay.result.isError, true);
  assert.equal(read(f.file), f.before);
  const result = (await f.call(retry(requestState))).structuredContent;
  assert.equal(result.ok, false);
  assert.equal(result.verified, false);
  checkFixResult(result, 1, 1);
  assert.ok(result.backupId);
});

test('#1261 compact runner previews omit unrelated endpoints and opaque headers in both eras', async (t) => {
  const f = setup(t);
  const config = { mcpServers: {
    demo: { command: 'npx', args: ['demo', '-H', 'X-Test: private-header'] },
    second: { url: 'https://example.invalid/private-route' },
  } };
  fs.writeFileSync(f.file, JSON.stringify(config));
  const dry = await f.call({ _meta: undefined });
  const prompt = await f.call();
  assert.match(dry.structuredContent.diffText, /cmd/);
  assert.match(prompt.inputRequests.confirm.params.message, /cmd/);
  assert.doesNotMatch(JSON.stringify([dry, prompt]), /private-header|private-route/);
  assert.equal((await f.call(retry(prompt.requestState))).structuredContent.verified, true);
  const saved = JSON.parse(read(f.file)).mcpServers;
  assert.deepEqual(saved.demo.args.slice(2), config.mcpServers.demo.args);
  assert.deepEqual(saved.second, config.mcpServers.second);
});

test('#1261 a higher-priority OpenCode config appearing during backup stops publication', async (t) => {
  const f = setup(t);
  const file = path.join(f.home, 'opencode.json');
  fs.writeFileSync(file, f.before);
  f.items = () => [{ ...f.item, path: file }];
  const { requestState } = await f.call();
  assert.ok(requestState);
  const backup = FINDING_IO.invokeBackupStrict;
  t.mock.method(FINDING_IO, 'invokeBackupStrict', async (...params) => {
    const result = await backup(...params);
    fs.writeFileSync(file + 'c', '{}');
    return result;
  });
  assert.equal((await f.call(retry(requestState))).isError, true);
  assert.equal(read(file + 'c'), '{}');
  assert.equal(read(file), f.before);
});

test('#1261 the same finding key at a different path does not fail verification', async (t) => {
  const f = setup(t);
  const second = path.join(f.home, 'other.json');
  fs.writeFileSync(second, f.before);
  f.items = () => [...(read(f.file) === f.before ? [f.item] : []), { ...f.item, path: second }];
  const result = await f.call(retry((await f.call()).requestState));
  assert.equal(result.structuredContent.verified, true);
  assert.equal(read(second), f.before);
});

test('#1261 losing the selected executable during backup stops LSP wiring', async (t) => {
  const { f, file, bin, item, params } = lspFixture(t);
  fs.writeFileSync(file, '{}');
  f.items = () => [item];
  const { requestState } = await f.call(params);
  assert.ok(requestState);
  const backup = FINDING_IO.invokeBackupStrict;
  t.mock.method(FINDING_IO, 'invokeBackupStrict', async (...values) => {
    const result = await backup(...values);
    fs.renameSync(bin, bin + '.old');
    return result;
  });
  assert.equal((await f.call({ ...params, ...retry(requestState) })).isError, true);
  assert.equal(read(file), '{}');
  assert.equal(fs.existsSync(bin + '.old'), true);
});

test('#1261 a new lsp-broken finding prevents a verified result', async (t) => {
  const { f, file, item, params } = lspFixture(t);
  fs.writeFileSync(file, '{}');
  f.items = () => read(file) === '{}' ? [item] : [{ kind: 'lsp-broken', lsp: item.lsp }];
  const { requestState } = await f.call(params);
  const result = await f.call({ ...params, ...retry(requestState) });
  assert.equal(result.structuredContent.verified, false);
  assert.ok(result.structuredContent.backupId);
});

test('#1261 blocked output bounds progress but preserves a legacy batch result', async () => {
  const input = new PassThrough();
  const frames = [];
  let unblock;
  const output = new Writable({ write(chunk, _enc, done) {
    frames.push(JSON.parse(chunk.toString()));
    if (frames.length === 1) unblock = done;
    else done();
  } });
  let calls = 0;
  const toolHandlers = { hm_wsl_status: async (_, { progress }) => {
    progress(0, 'Start');
    progress(2, 'Complete');
    calls++;
    return {};
  } };
  const done = runStdioMcpServer({ input, output, toolHandlers, maxQueuedResponses: 1 });
  const batch = Array.from({ length: 10 }, (_, i) => rpc(i, 'hm_wsl_status', { _meta: { progressToken: i } }));
  input.end(JSON.stringify(batch) + '\n');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, batch.length);
  unblock();
  await done;
  assert.equal(frames.length, 2);
  assert.equal(frames[0].method, 'notifications/progress');
  assert.deepEqual(frames[1].map((r) => r.id), batch.map((r) => r.id));
});

function seedClaudePlugin(f, item) {
  const { plugin } = claudeLspPaths(f.home);
  const options = { harnessIds: ['claude'], homeDir: f.home, cwd: f.home };
  const target = planLspInstall(item.lsp, options).targets[0];
  for (const file of target.files) {
    fs.mkdirSync(path.dirname(file.absPath), { recursive: true });
    fs.writeFileSync(file.absPath, file.content);
  }
  return { plugin, options };
}

test('#1261 Claude LSP approval cannot drop external references or change plugin metadata', async (t) => {
  const { f, item, params } = lspFixture(t);
  item.missingHarnesses = ['claude'];
  f.items = () => [item];
  const { plugin, options } = seedClaudePlugin(f, item);
  const original = JSON.parse(read(plugin));
  for (const override of [{ lspServers: './servers.json' }, { lspServers: ['./servers.json'] },
    { lspServers: {}, name: 'other' }, { lspServers: {}, version: '' }]) {
    const before = JSON.stringify({ ...original, ...override });
    fs.writeFileSync(plugin, before);
    assert.equal(planLspInstall(item.lsp, options).targets[0].files.length, 1);
    assert.deepEqual((await f.call(params)).structuredContent.planned, []);
    assert.equal(read(plugin), before);
  }
  assert.equal(fs.existsSync(f.store), false);
  fs.writeFileSync(plugin, JSON.stringify({ ...original, lspServers: {} }));
  assert.equal((await f.call(params)).resultType, 'input_required');
});

for (const harness of ['cursor', 'claude', 'opencode']) {
  test(`#1261 ${harness} project previews mask endpoint templates and keep an env-named executable visible`, async (t) => {
    const f = setup(t);
    const kind = 'project-mcp-missing';
    const req = { name: 'env', scope: 'project', harnesses: [harness] };
    const source = path.join(f.home, 'hm.mcp.json');
    fs.writeFileSync(path.join(f.home, 'hm.json'), JSON.stringify({
      schemaVersion: 1, mcp: [{ name: req.name, scope: req.scope, harness }],
    }));
    f.items = () => [{ key: manifestMcpRequirementKey(req), kind, canSyncMcp: true }];
    const previews = async (entry) => {
      fs.writeFileSync(source, JSON.stringify({ mcpServers: { env: entry } }));
      const params = { arguments: { kind } };
      const legacy = await f.call({ ...params, _meta: undefined });
      const prompt = await f.call(params);
      assert.equal(prompt.resultType, 'input_required', prompt.content?.[0]?.text);
      assert.doesNotMatch(JSON.stringify([legacy, prompt]), /private-route|private-value/);
      return [legacy.structuredContent.diffText, prompt.inputRequests.confirm.params.message];
    };
    for (const text of await previews({ url: '${BASE_URL}/private-route' })) {
      assert.match(text, /REDACTED/);
    }
    for (const text of await previews({ command: 'node', args: ['-sH', 'X-Test: private-value'] })) {
      assert.match(text, /"command": "node"/);
    }
  });
}

test('#1261 Windows project previews match normalized paths and show runners for reserved names', async (t) => {
  const f = setup(t);
  const key = f.home + path.sep;
  for (const name of ['env', 'headers']) {
    const mcpServers = { [name]: { command: 'npx', args: ['private-value'] } };
    fs.writeFileSync(f.file, JSON.stringify({ projects: { [key]: { mcpServers } } }));
    f.item.mcp = { name, projectPath: f.home };
    const prompt = await f.call();
    assert.equal(prompt.resultType, 'input_required');
    const legacy = await f.call({ _meta: undefined });
    for (const text of [prompt.inputRequests.confirm.params.message, legacy.structuredContent.diffText]) {
      assert.match(text, /^-.*"npx"/m);
      assert.match(text, /^\+.*"cmd","\/c","npx"/m);
      assert.doesNotMatch(text, /private-value/);
    }
    assert.equal((await f.call(retry(prompt.requestState))).structuredContent.verified, true);
    assert.equal(JSON.parse(read(f.file)).projects[key].mcpServers[name].command, 'cmd');
  }
});

test('#1261 verification ignores unrelated broken servers in the same config', async (t) => {
  const { f, file, item, params } = lspFixture(t);
  const broken = { kind: 'lsp-broken', lsp: { configPath: file, configKey: 'other' } };
  fs.writeFileSync(file, JSON.stringify({ lsp: { other: { command: ['missing'] } } }));
  f.items = () => read(file).includes('gopls') ? [broken] : [broken, item];
  const result = await f.call({ ...params, ...retry((await f.call(params)).requestState) });
  assert.equal(result.structuredContent.verified, true);
  assert.deepEqual(JSON.parse(read(file)).lsp.other.command, ['missing']);
});

test('#1261 skip an ineligible OpenCode edit and stop if Claude is disabled during backup', async (t) => {
  const { f, file, item, params } = lspFixture(t);
  item.lsp.id = 'lsp-ruff';
  item.key = 'lsp-unwired:lsp-ruff';
  item.missingHarnesses = ['opencode', 'claude'];
  fs.writeFileSync(path.join(f.home, process.platform === 'win32' ? 'ruff.exe' : 'ruff'), '', { mode: 0o755 });
  fs.writeFileSync(file, '{"lsp":true}');
  const { plugin } = seedClaudePlugin(f, item);
  const before = JSON.stringify({ ...JSON.parse(read(plugin)), lspServers: {} });
  fs.writeFileSync(plugin, before);
  f.items = () => [item];
  const prompt = await f.call(params);
  assert.equal(prompt.resultType, 'input_required');
  assert.match(prompt.inputRequests.confirm.params.message, /plugin\.json/);
  const { settings } = claudeLspPaths(f.home);
  const backup = FINDING_IO.invokeBackupStrict;
  t.mock.method(FINDING_IO, 'invokeBackupStrict', async (...values) => {
    const result = await backup(...values);
    const config = JSON.parse(read(settings));
    config.enabledPlugins[HM_LSP_PLUGIN_KEY] = false;
    fs.writeFileSync(settings, JSON.stringify(config));
    return result;
  });
  assert.equal((await f.call({ ...params, ...retry(prompt.requestState) })).isError, true);
  assert.equal(JSON.parse(read(settings)).enabledPlugins[HM_LSP_PLUGIN_KEY], false);
  assert.equal(read(plugin), before);
  assert.equal(read(file), '{"lsp":true}');
});

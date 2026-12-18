// Issue #405: remaining read-only `hm mcp-server` tools, the opt-in `--allow-write` tools, and the
// five pre-commit review findings carried over from #285.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  JSON_RPC_ERRORS,
  MCP_TOOL_DEFINITIONS,
  MCP_WRITE_TOOL_DEFINITIONS,
  MCP_WRITE_TOOL_NAMES,
  createDefaultToolHandlers,
  createJsonRpcMessageParser,
  createMcpServer,
  formatJsonRpcFrame,
  validateSchemaValue,
} from '../../src/mcp-server.js';
import {
  DEFAULT_LIST_LIMIT,
  MAX_DIFF_FILES,
  MAX_LIST_LIMIT,
  MCP_DOCTOR_FIX_KINDS,
  boundList,
  projectBackupDiff,
  projectSkillRecord,
  resolveTrustedWslExe,
} from '../../src/mcp-server-tools.js';
import { FIX_TIER_BY_KIND } from '../../src/doctor-fixers.js';
import { readLinuxProcesses, scanRunningProcesses } from '../../src/processes.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';

const READ_TOOL_NAMES_405 = ['hm_skills', 'hm_mcp_list', 'hm_lsp_list', 'hm_hooks', 'hm_backup_diff', 'hm_wsl_status'];
const WRITE_TOOL_NAMES = ['hm_backup_create', 'hm_doctor_fix'];

// Assembled at run time so no secret-shaped literal sits in the source.
const SYNTHETIC_KEY = ['sk', 'ant', 'api03', 'Zq'.repeat(24)].join('-');

function makeIsolatedEnv(tmpDir) {
  const dirs = {
    fakeHome: path.join(tmpDir, 'home'),
    cfgDir: path.join(tmpDir, 'hm-config'),
    backupDir: path.join(tmpDir, 'hm-backups'),
    xdgCache: path.join(tmpDir, 'xdg-cache'),
    xdgConfig: path.join(tmpDir, 'xdg-config'),
    xdgData: path.join(tmpDir, 'xdg-data'),
    appData: path.join(tmpDir, 'appdata-roaming'),
    localAppData: path.join(tmpDir, 'appdata-local'),
  };
  for (const [key, dir] of Object.entries(dirs)) {
    if (key !== 'cfgDir' && key !== 'backupDir') fs.mkdirSync(dir, { recursive: true });
  }
  const env = {
    ...process.env,
    HOME: dirs.fakeHome,
    USERPROFILE: dirs.fakeHome,
    APPDATA: dirs.appData,
    LOCALAPPDATA: dirs.localAppData,
    HM_CONFIG_DIR: dirs.cfgDir,
    HM_BACKUP_DIR: dirs.backupDir,
    XDG_CONFIG_HOME: dirs.xdgConfig,
    XDG_CACHE_HOME: dirs.xdgCache,
    XDG_DATA_HOME: dirs.xdgData,
    NO_COLOR: '1',
  };
  return { ...dirs, env };
}

function parseFrames(rawBuf) {
  const messages = [];
  const errors = [];
  const parser = createJsonRpcMessageParser({
    onMessage: (msg) => messages.push(msg),
    onError: (err) => errors.push(err),
    maxMessageBytes: 4 * 1024 * 1024,
  });
  parser.push(rawBuf);
  parser.flush();
  return { messages, errors };
}

/**
 * Run `hm mcp-server`, sending each request only after the previous one was answered (the server
 * runs calls concurrently and caps them at 4); resolves once the server exits at EOF.
 */
function runServer(requests, env, extraArgs = [], timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, 'mcp-server', ...extraArgs], {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    const out = [];
    const err = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`hm mcp-server timed out; stderr: ${Buffer.concat(err).toString('utf8')}`));
    }, timeoutMs);
    let sent = 0;
    const sendNext = () => {
      if (sent < requests.length) child.stdin.write(formatJsonRpcFrame(requests[sent++], 'newline'));
      else if (!child.stdin.writableEnded) child.stdin.end();
    };
    child.stdout.on('data', (c) => {
      out.push(c);
      if (c.includes(10) && parseFrames(Buffer.concat(out)).messages.length >= sent) sendNext();
    });
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out);
      const { messages, errors } = parseFrames(stdout);
      resolve({ code, stdoutText: stdout.toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), messages, errors });
    });
    sendNext();
  });
}

const callReq = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

/** The response with JSON-RPC id `id`; asserts that it exists before anything indexes it. */
function responseById(messages, id) {
  const msg = messages.find((m) => m?.id === id);
  assert.ok(msg, `no response with id ${id}; got ids ${JSON.stringify(messages.map((m) => m?.id))}`);
  return msg;
}

function toolPayload(messages, id) {
  const msg = responseById(messages, id);
  assert.ok(msg.result, `response ${id} is a JSON-RPC error: ${JSON.stringify(msg.error)}`);
  assert.equal(msg.result.isError, false, msg.result.content?.[0]?.text);
  assert.ok(msg.result.structuredContent, `response ${id} has no structuredContent`);
  return msg.result.structuredContent;
}

/** `createDefaultToolHandlers` over stub modules; any module not stubbed fails the test. */
function makeHandlers(overrides = {}, deps = {}) {
  const calls = {};
  const record = (name, ret) => (...args) => {
    (calls[name] ||= []).push(args.length === 1 ? args[0] : args);
    return typeof ret === 'function' ? ret(...args) : ret;
  };
  const eco = overrides.eco || {};
  const modules = {
    ecosystemShared: {
      isRemoteOrWslUncPath: () => false,
      resolveLocalPathSafe: (p) => ({ ok: true, path: p, isDirectory: true }),
    },
    ecosystem: { scanEcosystemAsync: record('scanEcosystemAsync', async () => eco) },
    registry: { getActiveRegistry: record('getActiveRegistry', { source: 'bundled' }) },
    scanner: {
      scanHostHarnesses: record('scanHostHarnesses', async () => ({ harnesses: [], artifacts: [] })),
      scanLeftoverArtifacts: () => [],
    },
    doctorWorker: {
      runDoctorDiagnosticsAsync: record('runDoctorDiagnosticsAsync', async () => overrides.diagnostics || { items: [] }),
    },
    doctor: { isTrustedStaleLockPath: () => true },
    ...overrides.modules,
  };
  const handlers = createDefaultToolHandlers({
    loadModule: async (key) => {
      if (!modules[key]) throw new Error(`unexpected module load: ${key}`);
      return modules[key];
    },
    loadConfig: () => ({ customHarnesses: [] }),
    getCwd: () => REPO_ROOT,
    ...deps,
  });
  return { handlers, calls, record };
}

async function callThroughServer(handlers, name, args = {}, serverOpts = {}) {
  const server = createMcpServer({ toolHandlers: handlers, homeDir: '/home/tester', ...serverOpts });
  return server.handleMessage(callReq(1, name, args));
}

// ───────────────────────────── tool catalog and write gating ─────────────────────────────

test('#405: the six new read-only tools are advertised with read-only annotations and closed schemas', async () => {
  const names = MCP_TOOL_DEFINITIONS.map((t) => t.name);
  for (const name of READ_TOOL_NAMES_405) assert.ok(names.includes(name), `${name} is in the read-only catalog`);
  assert.equal(new Set(names).size, names.length, 'tool names are unique');
  assert.equal(names.length, 16);
  for (const def of MCP_TOOL_DEFINITIONS) {
    assert.equal(def.annotations.readOnlyHint, true, `${def.name} is read-only`);
    assert.equal(def.annotations.destructiveHint, false);
    assert.equal(def.annotations.openWorldHint, false);
    assert.equal(def.inputSchema.additionalProperties, false, `${def.name} rejects unknown arguments`);
    assert.ok(!MCP_WRITE_TOOL_NAMES.includes(def.name), 'no write tool sits in the read-only catalog');
  }

  const server = createMcpServer({});
  const list = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), names);
  assert.equal(server.isWriteEnabled(), false);
  assert.deepEqual(server.getTools().map((t) => t.name), names);
  const init = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
  assert.match(init.result.instructions, /Strictly read-only/);
});

test('#405: write tools are advertised only when allowWrite is exactly true', async () => {
  assert.deepEqual([...MCP_WRITE_TOOL_NAMES], WRITE_TOOL_NAMES);
  for (const def of MCP_WRITE_TOOL_DEFINITIONS) {
    assert.equal(def.annotations.readOnlyHint, false);
    assert.equal(def.annotations.openWorldHint, false);
    assert.equal(def.inputSchema.additionalProperties, false);
    assert.match(def.description, /--allow-write/);
  }
  assert.equal(MCP_WRITE_TOOL_DEFINITIONS.find((d) => d.name === 'hm_doctor_fix').annotations.destructiveHint, true);
  assert.equal(MCP_WRITE_TOOL_DEFINITIONS.find((d) => d.name === 'hm_backup_create').annotations.destructiveHint, true);

  for (const loose of [undefined, false, 'true', 1, {}, 'yes']) {
    const server = createMcpServer({ allowWrite: loose });
    const list = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(list.result.tools.some((t) => WRITE_TOOL_NAMES.includes(t.name)), false, `allowWrite=${JSON.stringify(loose)} stays read-only`);
    assert.equal(server.isWriteEnabled(), false);
  }

  const writable = createMcpServer({ allowWrite: true });
  const list = await writable.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), [...MCP_TOOL_DEFINITIONS.map((t) => t.name), ...WRITE_TOOL_NAMES]);
  assert.equal(writable.isWriteEnabled(), true);
  const init = await writable.handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
  assert.match(init.result.instructions, /Write mode is on/);
});

test('#405: calling a write tool without allowWrite is a JSON-RPC error and never reaches a handler', async () => {
  let ran = 0;
  const handlers = {
    hm_backup_create: async () => (ran++, { ok: true }),
    hm_doctor_fix: async () => (ran++, { ok: true }),
  };
  const server = createMcpServer({ toolHandlers: handlers });
  for (const name of WRITE_TOOL_NAMES) {
    const res = await server.handleMessage(callReq(7, name, {}));
    assert.equal(res.result, undefined, 'not a tool result');
    assert.equal(res.error.code, JSON_RPC_ERRORS.WRITE_DISABLED);
    assert.equal(res.error.code, -32010);
    assert.match(res.error.message, new RegExp(`"${name}"`));
    assert.match(res.error.message, /read-only/);
    assert.match(res.error.message, /hm mcp-server --allow-write/);
    // Arguments are not validated first: the refusal does not depend on the payload.
    const bad = await server.handleMessage(callReq(8, name, { nope: 1 }));
    assert.equal(bad.error.code, JSON_RPC_ERRORS.WRITE_DISABLED);
  }
  assert.equal(ran, 0);
  // A tool that never existed keeps the generic answer.
  const unknown = await server.handleMessage(callReq(9, 'hm_restore_everything', {}));
  assert.equal(unknown.error.code, JSON_RPC_ERRORS.INVALID_PARAMS);
  assert.match(unknown.error.message, /Unknown tool/);

  const writable = createMcpServer({ toolHandlers: handlers, allowWrite: true });
  const ok = await writable.handleMessage(callReq(10, 'hm_backup_create', {}));
  assert.equal(ok.result.isError, false);
  assert.equal(ran, 1);
});

test('#405: input schemas bound every new tool', () => {
  const schema = (name) => [...MCP_TOOL_DEFINITIONS, ...MCP_WRITE_TOOL_DEFINITIONS].find((d) => d.name === name).inputSchema;
  for (const name of ['hm_skills', 'hm_mcp_list', 'hm_lsp_list', 'hm_hooks']) {
    assert.equal(validateSchemaValue({ limit: 1 }, schema(name)).ok, true);
    assert.equal(validateSchemaValue({ limit: MAX_LIST_LIMIT }, schema(name)).ok, true);
    assert.equal(validateSchemaValue({ limit: MAX_LIST_LIMIT + 1 }, schema(name)).ok, false);
    assert.equal(validateSchemaValue({ limit: 0 }, schema(name)).ok, false);
    assert.equal(validateSchemaValue({ limit: 1.5 }, schema(name)).ok, false);
    assert.equal(validateSchemaValue({ write: true }, schema(name)).ok, false);
  }
  assert.equal(validateSchemaValue({}, schema('hm_backup_diff')).ok, false, 'id is required');
  assert.equal(validateSchemaValue({ id: 'x' }, schema('hm_backup_diff')).ok, true);
  assert.equal(validateSchemaValue({ id: 'x', maxLines: 2001 }, schema('hm_backup_diff')).ok, false);
  assert.equal(validateSchemaValue({ id: 'x'.repeat(129) }, schema('hm_backup_diff')).ok, false);
  assert.equal(validateSchemaValue({ distro: 'Ubuntu' }, schema('hm_wsl_status')).ok, false);
  assert.equal(validateSchemaValue({ note: 'n'.repeat(201) }, schema('hm_backup_create')).ok, false);
  assert.equal(validateSchemaValue({ kind: 'repair' }, schema('hm_doctor_fix')).ok, false, 'repair is not selectable');
  assert.equal(validateSchemaValue({ kind: 'mcp-windows' }, schema('hm_doctor_fix')).ok, false, 'a Tier 2 kind is not selectable');
  assert.equal(validateSchemaValue({ kind: 'auth-perms', dryRun: true }, schema('hm_doctor_fix')).ok, true);
  assert.equal(validateSchemaValue({ safeOnly: false }, schema('hm_doctor_fix')).ok, false, 'the tier cannot be widened');
});

test('#405/#584: every MCP-eligible Doctor fix kind is Tier 1 safe-auto except skill-override, and repair is excluded', () => {
  for (const kind of MCP_DOCTOR_FIX_KINDS) {
    if (kind === 'skill-override') continue;
    assert.equal(FIX_TIER_BY_KIND[kind], 'safe-auto', kind);
  }
  assert.equal(MCP_DOCTOR_FIX_KINDS.includes('repair'), false);
  const tier2 = Object.entries(FIX_TIER_BY_KIND).filter(([, tier]) => tier !== 'safe-auto').map(([kind]) => kind);
  assert.ok(tier2.length > 1);
  // #584: skill-override is the one Tier 2 kind, gated to identical or strictly-older copies.
  for (const kind of tier2) assert.equal(MCP_DOCTOR_FIX_KINDS.includes(kind), kind === 'skill-override', kind);
});

// ───────────────────────────── read-only tools ─────────────────────────────

test('#405 hm_skills: filters, bounds, projects onto an allowlist, and scans without cache writes', async () => {
  const skills = Array.from({ length: 130 }, (_, i) => ({
    id: `skill-${i}`,
    name: i === 7 ? 'Brainstorm Deluxe' : `Skill ${i}`,
    description: 'd'.repeat(900),
    scopes: ['user', 42],
    paths: Array.from({ length: 50 }, (_, j) => `/home/tester/.claude/skills/s${i}/copy${j}`),
    contentHash: 'abc',
    copyHashes: { a: 1 },
    apiKey: SYNTHETIC_KEY,
    env: { TOKEN: SYNTHETIC_KEY },
  }));
  const { handlers, calls } = makeHandlers({ eco: { skills } });
  const signal = new AbortController().signal;

  const all = await handlers.hm_skills({}, { signal });
  assert.equal(all.totalCount, 130);
  assert.equal(all.returnedCount, DEFAULT_LIST_LIMIT);
  assert.equal(all.truncated, true);
  assert.equal(all.query, null);
  assert.deepEqual(Object.keys(all.skills[0]).sort(), ['description', 'id', 'name', 'paths', 'scopes']);
  assert.ok(all.skills[0].description.length <= 301, 'long text is capped');
  assert.deepEqual(all.skills[0].scopes, ['user']);
  assert.equal(all.skills[0].paths.length, 20);
  assert.equal(JSON.stringify(all).includes(SYNTHETIC_KEY), false, 'unknown fields never pass the projection');

  const scan = calls.scanEcosystemAsync[0];
  assert.equal(scan.skipCacheWrite, true);
  assert.equal(scan.signal, signal);
  assert.equal(scan.cwd, REPO_ROOT);
  assert.equal(calls.getActiveRegistry[0].readOnly, true);

  const filtered = await handlers.hm_skills({ query: '  BRAINSTORM ', limit: 5 }, { signal });
  assert.deepEqual(filtered.skills.map((s) => s.id), ['skill-7']);
  assert.equal(filtered.truncated, false);
  assert.equal(filtered.query, 'brainstorm');
  assert.equal((await handlers.hm_skills({ limit: 3 }, { signal })).returnedCount, 3);
  assert.equal((await handlers.hm_skills({ cwd: '/work/repo' }, { signal })).totalCount, 130);
  assert.equal(calls.scanEcosystemAsync.at(-1).cwd, '/work/repo');

  assert.deepEqual(projectSkillRecord(null), {});
  assert.deepEqual(boundList(null, 5), { totalCount: 0, returnedCount: 0, truncated: false, items: [] });
  assert.equal(boundList([1, 2, 3], 99999).returnedCount, 3);
  assert.equal(boundList(Array(MAX_LIST_LIMIT + 9).fill(0), 99999).returnedCount, MAX_LIST_LIMIT, 'the cap holds without the schema');
  assert.equal(boundList(Array(300).fill(0), -1).returnedCount, DEFAULT_LIST_LIMIT);
});

test('#405 hm_mcp_list / hm_hooks / hm_lsp_list: endpoints keep their origin, commands their basename, and no secret leaks', async () => {
  const eco = {
    mcpServers: [
      { name: 'remote', transport: 'http', url: `https://mcp.example.test/v1/${SYNTHETIC_KEY}?key=${SYNTHETIC_KEY}`, target: `https://mcp.example.test/v1/${SYNTHETIC_KEY}` },
      { name: 'local', transport: 'stdio', command: 'npx', configPath: '/home/tester/.claude.json', env: { API_KEY: SYNTHETIC_KEY } },
    ],
    mcpGroups: [{ canonicalName: 'remote', entries: [{ harnessId: 'claude', url: `wss://mcp.example.test:8443/${SYNTHETIC_KEY}` }] }],
    hooks: [
      { id: 'h1', kind: 'hook', command: `/home/tester/bin/notify.sh --api-key ${SYNTHETIC_KEY}`, _raw: { secret: SYNTHETIC_KEY } },
      { id: 'h2', kind: 'hook', url: `https://hooks.example.test/in/${SYNTHETIC_KEY}` },
    ],
    lsps: Array.from({ length: 4 }, (_, i) => ({ id: `lsp-${i}`, name: `ls${i}`, path: `/home/tester/bin/ls${i}` })),
  };
  const { handlers } = makeHandlers({ eco });

  const servers = (await callThroughServer(handlers, 'hm_mcp_list')).result;
  assert.equal(servers.isError, false);
  assert.equal(servers.content[0].text.includes(SYNTHETIC_KEY), false);
  assert.equal(servers.structuredContent.grouped, false);
  assert.equal(servers.structuredContent.totalCount, 2);
  assert.equal(servers.structuredContent.mcpServers[0].url, 'https://mcp.example.test');
  assert.equal(servers.structuredContent.mcpServers[0].target, 'https://mcp.example.test');
  assert.deepEqual(servers.structuredContent.mcpServers[1].env, { API_KEY: '[REDACTED]' });
  assert.equal(servers.structuredContent.mcpServers[1].configPath, '~/.claude.json', 'home paths are abbreviated');
  assert.equal(servers.structuredContent.mcpGroups, undefined);

  const groups = (await callThroughServer(handlers, 'hm_mcp_list', { grouped: true, limit: 1 })).result;
  assert.equal(groups.content[0].text.includes(SYNTHETIC_KEY), false);
  assert.equal(groups.structuredContent.mcpGroups[0].entries[0].url, 'wss://mcp.example.test:8443');
  assert.equal(groups.structuredContent.mcpServers, undefined);

  const hooks = (await callThroughServer(handlers, 'hm_hooks')).result;
  assert.equal(hooks.content[0].text.includes(SYNTHETIC_KEY), false);
  assert.equal(hooks.structuredContent.hooks[0].command, 'notify.sh');
  assert.equal(hooks.structuredContent.hooks[0]._raw, undefined);
  assert.equal(hooks.structuredContent.hooks[1].url, 'https://hooks.example.test');

  const lsps = (await callThroughServer(handlers, 'hm_lsp_list', { limit: 2 })).result.structuredContent;
  assert.deepEqual({ total: lsps.totalCount, returned: lsps.returnedCount, truncated: lsps.truncated }, { total: 4, returned: 2, truncated: true });
  assert.equal(lsps.lsps[0].path, '~/bin/ls0');

  // An empty scan (for example an aborted one) yields empty bounded lists, never a crash.
  const empty = makeHandlers({ eco: {} }).handlers;
  assert.equal((await empty.hm_hooks({}, { signal: null })).totalCount, 0);
  assert.equal((await empty.hm_lsp_list({}, { signal: null })).totalCount, 0);
  assert.deepEqual((await empty.hm_mcp_list({ grouped: true }, { signal: null })).mcpGroups, []);
});

test('#405: the new read-only tools refuse a remote, UNC, or missing working directory before any scan', async () => {
  const shared = await import('../../src/ecosystem/shared.js');
  for (const name of ['hm_skills', 'hm_mcp_list', 'hm_lsp_list', 'hm_hooks']) {
    const { handlers, calls } = makeHandlers({ modules: { ecosystemShared: shared } });
    await assert.rejects(handlers[name]({ cwd: '\\\\fileserver\\share\\proj' }, { signal: null }), /does not allow remote, UNC, or WSL/);
    await assert.rejects(
      handlers[name]({ cwd: path.join(os.tmpdir(), 'hm-mcp-405-no-such-dir') }, { signal: null }),
      /must point to an existing local directory/
    );
    assert.equal(calls.scanEcosystemAsync, undefined, `${name} ran no scan`);
  }
});

test('#405 hm_backup_diff: lock-free, bounded, and validated before the store is touched', async () => {
  const diffCalls = [];
  const backup = {
    isValidSnapshotId: (id) => /^[0-9A-Za-z_-]+$/.test(id),
    getBackupStoreDir: () => path.join(os.tmpdir(), 'hm-mcp-405-absent-store'),
    diffBackupSnapshotAsync: async (id, target, opts) => {
      diffCalls.push({ id, target, opts });
      if (id === 'missing') return { ok: false, code: 'ENOENT', error: 'Snapshot "missing" not found' };
      return {
        ok: true,
        snapshotId: id,
        files: [
          { path: '/home/tester/.claude/a.json', kind: 'file', status: 'identical', unifiedLines: ['(no differences)'] },
          {
            path: '/home/tester/.claude/b.json',
            kind: 'file',
            status: 'modified',
            diff: { hunks: [{ raw: SYNTHETIC_KEY }] },
            stats: { added: 2, removed: 1, modified: 0, unchanged: 9, extra: 'x' },
            unifiedLines: ['--- backup', '+++ live', `+"apiKey": "${SYNTHETIC_KEY}"`, `+${'y'.repeat(5000)}`, ' tail'],
          },
          { path: '/home/tester/.claude/c.json', kind: 'file', status: 'error', error: 'blob missing', unifiedLines: [] },
        ],
      };
    },
  };
  const { handlers } = makeHandlers({ modules: { backup, platform: { getConfigDir: () => '/nope', getLegacyConfigDir: () => '/nope-legacy' } } });

  const res = (await callThroughServer(handlers, 'hm_backup_diff', { id: 'snap1', maxLines: 4 })).result;
  assert.equal(res.isError, false);
  assert.equal(res.content[0].text.includes(SYNTHETIC_KEY), false, 'the structured diff object and secret lines never leak');
  const body = res.structuredContent;
  assert.deepEqual(
    { ok: body.ok, hasErrors: body.hasErrors, total: body.totalFiles, identical: body.identicalFiles, changed: body.changedFiles, returned: body.returnedFiles, truncated: body.truncated },
    { ok: false, hasErrors: true, total: 3, identical: 1, changed: 2, returned: 2, truncated: true }
  );
  assert.equal(body.files[0].path, '~/.claude/b.json');
  assert.equal(body.files[0].lines.length, 4);
  assert.equal(body.files[0].totalLines, 5);
  assert.equal(body.files[0].linesTruncated, true);
  assert.ok(body.files[0].lines[3].length <= 2001, 'one long line is capped');
  assert.deepEqual(body.files[0].stats, { added: 2, removed: 1, modified: 0, unchanged: 9 });
  assert.equal(body.files[0].diff, undefined);
  assert.equal(body.files[1].error, 'blob missing');
  assert.equal(body.legacyStore, false);
  assert.equal(diffCalls[0].opts.lockless, true, 'no store lock file and no legacy migration');
  assert.equal(diffCalls[0].opts.backupDir, undefined);
  assert.equal(diffCalls[0].target, null);

  await handlers.hm_backup_diff({ id: 'snap1', path: 'settings.json' }, { signal: null });
  assert.equal(diffCalls.at(-1).target, 'settings.json');

  const before = diffCalls.length;
  await assert.rejects(handlers.hm_backup_diff({ id: '../../etc/passwd' }, { signal: null }), /must be a snapshot id/);
  await assert.rejects(handlers.hm_backup_diff({ id: '   ' }, { signal: null }), /must be a snapshot id/);
  await assert.rejects(handlers.hm_backup_diff({ id: 'snap1', path: '   ' }, { signal: null }), /must not be blank/);
  assert.equal(diffCalls.length, before, 'invalid input never reaches the store');
  await assert.rejects(handlers.hm_backup_diff({ id: 'missing' }, { signal: null }), /not found/);

  // Bounds hold without the schema.
  const many = { ok: true, snapshotId: 's', files: Array.from({ length: MAX_DIFF_FILES + 5 }, (_, i) => ({ path: `/f${i}`, kind: 'file', status: 'missing', unifiedLines: ['a', 'b'] })) };
  const bounded = projectBackupDiff(many, 7);
  assert.equal(bounded.returnedFiles, MAX_DIFF_FILES);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.files.reduce((n, f) => n + f.lines.length, 0), 7);
  assert.equal(bounded.ok, true);
  assert.deepEqual(projectBackupDiff({ ok: true, files: [] }, 10).files, []);
});

test('#405 hm_wsl_status: off Windows it reports unavailable; on Windows it lists distros and reads the cache only', async () => {
  const offWin = makeHandlers({}, { isWin: false });
  const off = await offWin.handlers.hm_wsl_status({}, { signal: null });
  assert.deepEqual(off, { available: false, platform: process.platform, reason: 'WSL exists only on Windows hosts.', distros: [] });

  // No trusted wsl.exe: the WSL module is not even loaded (the stub loader would throw).
  const noExe = makeHandlers({}, { isWin: true, resolveWslExe: () => null });
  const none = await noExe.handlers.hm_wsl_status({}, { signal: null });
  assert.equal(none.available, false);
  assert.match(none.reason, /wsl\.exe was not found/);

  const listCalls = [];
  const forbidden = (name) => () => {
    throw new Error(`${name} must never run from hm_wsl_status`);
  };
  const wsl = {
    listWslDistros: async (opts) => {
      listCalls.push(opts);
      return {
        available: true,
        error: null,
        distros: [
          { name: 'Ubuntu', state: 'Stopped', version: '2', isDefault: true },
          { name: 'Debian', state: 'Running', version: '2', isDefault: false },
        ],
      };
    },
    loadWslCache: () => ({
      Ubuntu: {
        scannedAt: Date.UTC(2026, 0, 2),
        harnesses: [
          { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.2.3', activePath: '/home/u/.local/bin/claude', auth: { token: SYNTHETIC_KEY } },
          { id: 'codex', name: 'Codex', installed: false },
        ],
        lsps: [{ id: 'gopls' }],
      },
    }),
    scanWslDistro: forbidden('scanWslDistro'),
    scanRunningWslDistros: forbidden('scanRunningWslDistros'),
    terminateWslDistro: forbidden('terminateWslDistro'),
    shutdownWsl: forbidden('shutdownWsl'),
  };
  const onWin = makeHandlers({ modules: { wsl } }, { isWin: true, resolveWslExe: () => 'C:\\Windows\\System32\\wsl.exe' });
  const signal = new AbortController().signal;
  const res = await onWin.handlers.hm_wsl_status({}, { signal });
  assert.equal(listCalls.length, 1);
  assert.equal(listCalls[0].wslExe, 'C:\\Windows\\System32\\wsl.exe', 'wsl.exe is never resolved from PATH');
  assert.equal(listCalls[0].signal, signal);
  assert.equal(res.available, true);
  assert.equal(JSON.stringify(res).includes(SYNTHETIC_KEY), false);
  assert.deepEqual(res.distros.map((d) => [d.name, d.state, d.running, d.isDefault]), [
    ['Ubuntu', 'Stopped', false, true],
    ['Debian', 'Running', true, false],
  ]);
  assert.deepEqual(res.distros[0].cachedScan, {
    scannedAt: '2026-01-02T00:00:00.000Z',
    harnessCount: 2,
    installedCount: 1,
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.2.3' },
      { id: 'codex', name: 'Codex', installed: false },
    ],
    lspCount: 1,
  });
  assert.equal(res.distros[1].cachedScan, null, 'a distro without a cache entry is not probed');

  const failing = makeHandlers(
    { modules: { wsl: { ...wsl, listWslDistros: async () => ({ available: false, error: 'WSL is not installed', distros: [] }) } } },
    { isWin: true, resolveWslExe: () => 'C:\\Windows\\System32\\wsl.exe' }
  );
  const bad = await failing.handlers.hm_wsl_status({}, { signal: null });
  assert.deepEqual([bad.available, bad.reason, bad.distros.length], [false, 'WSL is not installed', 0]);

  // A distro named like an Object.prototype key must not pick up an inherited "cache entry".
  const proto = makeHandlers(
    { modules: { wsl: { ...wsl, listWslDistros: async () => ({ available: true, distros: [{ name: 'constructor', state: 'Stopped', version: '2' }] }) } } },
    { isWin: true, resolveWslExe: () => 'C:\\Windows\\System32\\wsl.exe' }
  );
  assert.equal((await proto.handlers.hm_wsl_status({}, { signal: null })).distros[0].cachedScan, null);

  assert.equal(resolveTrustedWslExe({ SystemRoot: 'relative\\dir' }), null, 'a relative system root is rejected');
  assert.equal(resolveTrustedWslExe({ SystemRoot: 'Z:\\hm-mcp-405-no-such-root' }), null);
});

test('#405: wsl.listWslDistros runs the caller-supplied wsl.exe path', async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'wsl.js'), 'utf8');
  assert.match(src, /const wslExe = typeof opts\?\.wslExe === 'string' && opts\.wslExe\.trim\(\) \? opts\.wslExe : 'wsl\.exe';/);
  assert.match(src, /execCapture\(wslExe, \['--list', '--verbose'\]/);
});

// ───────────────────────────── write tools ─────────────────────────────

function makeFixModules({ bundle, backupResult, applyImpl } = {}) {
  const order = [];
  const planCalls = [];
  const applyCalls = [];
  const backupCalls = [];
  const modules = {
    doctorFixers: {
      planDoctorFixes: async (diagnostics, opts) => {
        order.push('plan');
        planCalls.push({ diagnostics, opts });
        return typeof bundle === 'function' ? bundle(opts) : bundle;
      },
      applyDoctorFix: async (plan, opts) => {
        order.push(`apply:${plan.key}`);
        applyCalls.push({ plan, opts });
        return applyImpl ? applyImpl(plan, opts) : { ...plan, ok: true, status: 'applied', message: `fixed ${plan.key}` };
      },
    },
    backup: {
      createBackupSnapshotAsync: async (opts) => {
        order.push('backup');
        backupCalls.push(opts);
        if (typeof backupResult === 'function') return backupResult(opts);
        return backupResult ?? { ok: true, snapshot: { id: 'snap-pre', entries: [], skipped: [] }, storeDir: '/store' };
      },
    },
  };
  return { modules, order, planCalls, applyCalls, backupCalls };
}

const plan = (key, kind, fixTier = 'safe-auto', extra = {}) => ({ ok: true, status: 'planned', key, kind, fixTier, title: `Fix ${key}`, ...extra });

test('#405 hm_doctor_fix: plans with safeOnly, leaves backups to each fixer, and applies only MCP-eligible Tier 1 plans', async () => {
  const bundle = {
    tier1: [
      plan('a', 'auth-perms', 'safe-auto', { targetPath: '/home/tester/.codex/auth.json', previewLines: [SYNTHETIC_KEY], item: { secret: SYNTHETIC_KEY } }),
      plan('r', 'repair'),
      plan('mislabelled', 'mcp-windows'),
      plan('wrong-tier', 'hook-crlf', 'confirm-with-diff'),
      { ...plan('not-planned', 'stale-lock'), status: 'noop' },
      plan('c', 'hook-crlf'),
    ],
    tier2: [plan('t2', 'skill-duplicate', 'confirm-with-diff')],
    skipped: [{ status: 'skipped', key: 's', kind: 'config-syntax', fixTier: 'manual-guided', reason: 'Manual-guided diagnostic', remediationSteps: [SYNTHETIC_KEY] }],
    failed: [{ status: 'failed', key: 'f', kind: 'stale-lock', error: 'untrusted lock path' }],
  };
  const fix = makeFixModules({ bundle });
  const { handlers, calls } = makeHandlers({ modules: fix.modules, diagnostics: { items: [{ key: 'a', kind: 'auth-perms' }] } });
  const res = (await callThroughServer(handlers, 'hm_doctor_fix', { kind: 'auth-perms' }, { allowWrite: true })).result;
  assert.equal(res.isError, false, res.content[0].text);
  const body = res.structuredContent;

  // #644: no whole-store snapshot; each fixer backs up the files it changes (one backup per fix).
  assert.deepEqual(fix.order, ['plan', 'apply:a', 'apply:c']);
  assert.equal(fix.applyCalls[0].opts.requireBackup, true, 'a fix that cannot back up changes nothing');
  assert.equal(fix.planCalls[0].opts.safeOnly, true);
  assert.equal(fix.planCalls[0].opts.kindFilter, 'auth-perms');
  assert.equal(fix.planCalls[0].opts.dryRun, false);
  assert.equal(typeof fix.planCalls[0].opts.isTrustedStaleLockPath, 'function');
  assert.deepEqual(fix.planCalls[0].diagnostics.items, [{ key: 'a', kind: 'auth-perms' }], 'the raw diagnostics are planned, not the projection');
  assert.equal(fix.backupCalls.length, 0);
  assert.equal(typeof fix.applyCalls[0].opts.onLine, 'function', 'fixer output never reaches stdout');
  assert.equal(calls.scanHostHarnesses[0].useCachedInstalledOnly, true);
  assert.equal(calls.scanHostHarnesses[0].skipCacheWrite, true);

  assert.equal(body.mode, 'apply');
  assert.equal(body.backupId, null, 'no applied fix reported a backup');
  assert.equal(body.ok, false, 'a planner failure is reported');
  assert.deepEqual(body.applied.map((r) => r.key), ['a', 'c']);
  assert.equal(body.applied[0].targetPath, '~/.codex/auth.json');
  assert.deepEqual(body.skipped.map((r) => r.key).sort(), ['mislabelled', 'not-planned', 'r', 's', 't2', 'wrong-tier']);
  assert.match(body.skipped.find((r) => r.key === 'r').reason, /package manager/);
  assert.match(body.skipped.find((r) => r.key === 't2').reason, /Tier 2 fixes are never applied/);
  assert.deepEqual(body.failed.map((r) => r.key), ['f']);
  assert.deepEqual(body.summary, { planned: 2, applied: 2, skipped: 6, failed: 1 });
  assert.equal(res.content[0].text.includes(SYNTHETIC_KEY), false, 'preview lines, items, and remediation text are not returned');
});

test('#405 hm_doctor_fix: a fix whose own backup fails is reported and changes nothing; no whole-store snapshot (#644)', async () => {
  const bundle = { tier1: [plan('a', 'hook-crlf'), plan('b', 'stale-lock')], tier2: [], skipped: [], failed: [] };
  const fix = makeFixModules({
    bundle,
    applyImpl: (p) =>
      p.key === 'a'
        ? { ...p, ok: false, status: 'failed', error: `Aborted: store is not writable ${SYNTHETIC_KEY}` }
        : { ...p, ok: true, status: 'applied', backupId: 'snap-b' },
  });
  const { handlers } = makeHandlers({ modules: fix.modules });
  const res = (await callThroughServer(handlers, 'hm_doctor_fix', {}, { allowWrite: true })).result;
  assert.equal(res.isError, false);
  const body = res.structuredContent;
  assert.deepEqual(fix.order, ['plan', 'apply:a', 'apply:b']);
  assert.equal(fix.backupCalls.length, 0);
  assert.deepEqual(body.failed.map((r) => r.key), ['a']);
  assert.deepEqual(body.applied.map((r) => [r.key, r.backupId]), [['b', 'snap-b']]);
  assert.equal(body.backupId, 'snap-b', 'the top-level id names the first applied backup');
  assert.equal(res.content[0].text.includes(SYNTHETIC_KEY), false);
});

test('#405 hm_doctor_fix: dry-run and an empty plan change nothing and take no backup', async () => {
  const bundle = { tier1: [plan('a', 'auth-perms'), plan('r', 'repair')], tier2: [], skipped: [], failed: [] };
  const fix = makeFixModules({ bundle });
  const { handlers } = makeHandlers({ modules: fix.modules });
  const dry = await handlers.hm_doctor_fix({ dryRun: true }, { signal: null });
  assert.deepEqual(fix.order, ['plan']);
  assert.equal(fix.planCalls[0].opts.dryRun, true);
  assert.equal(fix.planCalls[0].opts.kindFilter, undefined);
  assert.deepEqual([dry.mode, dry.backupId, dry.ok], ['dry-run', null, true]);
  assert.deepEqual(dry.planned.map((r) => r.key), ['a']);
  assert.deepEqual(dry.applied, []);
  assert.deepEqual(dry.summary, { planned: 1, applied: 0, skipped: 1, failed: 0 });

  const nothing = makeFixModules({ bundle: { tier1: [plan('r', 'repair')], tier2: [plan('t', 'duplicate', 'confirm-with-diff')], skipped: [], failed: [] } });
  const idle = await makeHandlers({ modules: nothing.modules }).handlers.hm_doctor_fix({}, { signal: null });
  assert.deepEqual(nothing.order, ['plan'], 'with nothing eligible no snapshot is created');
  assert.deepEqual([idle.mode, idle.backupId, idle.applied.length, idle.summary.skipped], ['apply', null, 0, 2]);

  // Tolerates a malformed planner result.
  const odd = makeFixModules({ bundle: null });
  const oddRes = await makeHandlers({ modules: odd.modules }).handlers.hm_doctor_fix({}, { signal: null });
  assert.deepEqual(oddRes.summary, { planned: 0, applied: 0, skipped: 0, failed: 0 });

  await assert.rejects(makeHandlers({ modules: fix.modules }).handlers.hm_doctor_fix({ kind: 'repair' }, { signal: null }), /Option "kind" must be one of/);
});

test('#405 hm_doctor_fix: one failing or throwing fix does not stop the rest, and cancellation stops before the next fix', async () => {
  const bundle = { tier1: [plan('a', 'auth-perms'), plan('b', 'hook-crlf'), plan('c', 'stale-lock'), plan('d', 'artifact')], tier2: [], skipped: [], failed: [] };
  const fix = makeFixModules({
    bundle,
    applyImpl: (p) => {
      if (p.key === 'a') throw new Error('EPERM: chmod');
      if (p.key === 'b') return { ...p, ok: false, status: 'failed', error: 'crlf rewrite failed' };
      if (p.key === 'c') return { ...p, ok: true, status: 'noop', reason: 'already clean' };
      return { ...p, ok: true, status: 'applied', freedBytes: 2048, backupId: 'snap-inner' };
    },
  });
  const res = await makeHandlers({ modules: fix.modules }).handlers.hm_doctor_fix({}, { signal: null });
  assert.deepEqual(fix.order, ['plan', 'apply:a', 'apply:b', 'apply:c', 'apply:d']);
  assert.equal(res.ok, false);
  assert.deepEqual(res.failed.map((r) => [r.key, r.status, r.error]), [['a', 'failed', 'EPERM: chmod'], ['b', 'failed', 'crlf rewrite failed']]);
  assert.deepEqual(res.skipped.map((r) => r.key), ['c']);
  assert.deepEqual(res.applied.map((r) => [r.key, r.freedBytes, r.backupId]), [['d', 2048, 'snap-inner']]);
  assert.equal(res.backupId, 'snap-inner');

  // Cancelled before planning: nothing is planned, backed up, or applied.
  const pre = new AbortController();
  pre.abort(new Error('Cancelled by client'));
  const early = makeFixModules({ bundle });
  await assert.rejects(makeHandlers({ modules: early.modules }).handlers.hm_doctor_fix({}, { signal: pre.signal }), /Cancelled by client/);
  assert.deepEqual(early.order, []);

  // Cancelled while the first fix runs: the remaining fixes never start.
  const mid = new AbortController();
  const late = makeFixModules({ bundle, applyImpl: (p) => (mid.abort(new Error('Cancelled by client')), { ...p, ok: true, status: 'applied' }) });
  const lateRes = await makeHandlers({ modules: late.modules }).handlers.hm_doctor_fix({}, { signal: mid.signal });
  assert.deepEqual(late.order, ['plan', 'apply:a']);
  assert.deepEqual(lateRes.skipped.map((r) => [r.key, r.reason]), ['b', 'c', 'd'].map((k) => [k, 'Cancelled before this fix started.']));
});

test('#405 hm_backup_create: returns a bounded summary, surfaces failures, and write tools never overlap', async () => {
  const entries = Array.from({ length: 400 }, (_, i) => ({ path: `/home/tester/.claude/f${i}`, sha256: 'x' }));
  let active = 0;
  let maxActive = 0;
  const backupCalls = [];
  const backup = {
    createBackupSnapshotAsync: async (opts) => {
      backupCalls.push(opts);
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active--;
      if (opts.note === 'boom') return { ok: false, error: 'ESTORECAP: backup store is full' };
      return {
        ok: true,
        snapshot: { id: `snap-${backupCalls.length}`, createdAt: '2026-01-02T00:00:00.000Z', trigger: opts.trigger, note: opts.note, entries, skipped: [{}, {}] },
        storeDir: '/home/tester/.config/harness-mgr/backups',
        deduplicatedCount: 3,
        newBlobCount: 397,
        totalRawBytes: 12345,
        retentionWarning: 'prune failed',
      };
    },
  };
  const { handlers } = makeHandlers({ modules: { backup } });
  const [a, b, c] = await Promise.allSettled([
    handlers.hm_backup_create({}, { signal: null }),
    handlers.hm_backup_create({ note: 'boom' }, { signal: null }),
    handlers.hm_backup_create({ note: '  before upgrade  ' }, { signal: null }),
  ]);
  assert.equal(maxActive, 1, 'write tools are serialized, and a failure does not block the next one');
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'rejected');
  assert.match(b.reason.message, /backup store is full/);
  assert.equal(c.status, 'fulfilled');
  // #644: a dedicated automatic trigger, so retention prunes agent-made snapshots.
  assert.deepEqual(backupCalls.map((o) => [o.trigger, o.note]), [
    ['auto:mcp-backup', 'Created by hm mcp-server'],
    ['auto:mcp-backup', 'boom'],
    ['auto:mcp-backup', 'before upgrade'],
  ]);
  assert.deepEqual(a.value, {
    ok: true,
    id: 'snap-1',
    createdAt: '2026-01-02T00:00:00.000Z',
    trigger: 'auto:mcp-backup',
    note: 'Created by hm mcp-server',
    entryCount: 400,
    skippedCount: 2,
    storeDir: '/home/tester/.config/harness-mgr/backups',
    deduplicatedCount: 3,
    newBlobCount: 397,
    totalRawBytes: 12345,
    retentionWarning: 'prune failed',
  });
  assert.equal(a.value.entries, undefined, 'the entry list is not returned');

  const noId = makeHandlers({ modules: { backup: { createBackupSnapshotAsync: async () => ({ ok: true, snapshot: {} }) } } });
  await assert.rejects(noId.handlers.hm_backup_create({}, { signal: null }), /Failed to create a backup snapshot/);
  const aborted = new AbortController();
  aborted.abort(new Error('Cancelled by client'));
  await assert.rejects(handlers.hm_backup_create({}, { signal: aborted.signal }), /Cancelled by client/);
  assert.equal(backupCalls.length, 3, 'a cancelled call never reaches the store');
});

// ───────────────────────────── CLI surface ─────────────────────────────

test('#405 CLI: --allow-write is registered for mcp-server only, documented in help and man, and unknown flags still exit 2', () => {
  const run = (args) => spawnSync(process.execPath, [BIN_PATH, ...args], { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true, timeout: 30000 });
  const help = run(['mcp-server', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /hm mcp-server \[--allow-write\]/);
  assert.match(help.stdout, /--allow-write\s+Expose the `hm mcp-server` write tools/);
  const unknown = run(['mcp-server', '--allow-writes']);
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, '', 'a usage error writes nothing to the protocol stream');
  const wrongCmd = run(['status', '--allow-write']);
  assert.equal(wrongCmd.status, 2, 'the flag belongs to mcp-server only');
  assert.equal(run(['mcp-server', '--allow-write', 'extra']).status, 2);

  const man = fs.readFileSync(path.join(REPO_ROOT, 'man', 'hm.1'), 'utf8');
  assert.match(man, /allow\\?-write/);
  const matrix = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'cli-matrix.mjs'), 'utf8');
  assert.match(matrix, /args: \['mcp-server', '--allow-write'\]/);
  const cliSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'cli', 'ecosystem.js'), 'utf8');
  assert.match(cliSrc, /allowWrite: Boolean\(flags\?\.has\?\.\('--allow-write'\)\)/);
  assert.equal(/HM_MCP_ALLOW_WRITE|allowWrite.*process\.env/.test(cliSrc), false, 'no environment variable enables write mode');
});

test('#405 docs: docs/mcp-server.md covers the four clients, every tool, and the security model', () => {
  const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'mcp-server.md'), 'utf8');
  for (const client of ['Claude Code', 'Codex', 'OpenCode', 'Cursor']) assert.match(doc, new RegExp(`### ${client}`), client);
  for (const def of [...MCP_TOOL_DEFINITIONS, ...MCP_WRITE_TOOL_DEFINITIONS]) {
    assert.ok(doc.includes(`\`${def.name}\``), `${def.name} is documented`);
  }
  for (const needle of ['--allow-write', '-32010', 'claude mcp add', '[mcp_servers.hm]', 'opencode.json', '.cursor/mcp.json', 'Security model']) {
    assert.ok(doc.includes(needle), `docs mention ${needle}`);
  }
  // Every JSON snippet in the document parses.
  const blocks = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 3);
  for (const block of blocks) assert.doesNotThrow(() => JSON.parse(block), block);
  for (const file of ['README.md', path.join('docs', 'cli-reference.md')]) {
    assert.match(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'), /mcp-server\.md/, `${file} links the MCP server guide`);
  }
});

// ───────────────────────────── end to end ─────────────────────────────

test('#405 e2e: the default server lists 16 tools, refuses write tools, and leaves the backup store untouched', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-405-ro-'));
  try {
    const iso = makeIsolatedEnv(tmpDir);
    const res = await runServer(
      [
        { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        callReq(2, 'hm_backup_create', { note: 'nope' }),
        callReq(3, 'hm_doctor_fix', {}),
        callReq(4, 'hm_wsl_status'),
        callReq(5, 'hm_skills', { limit: 2 }),
        callReq(6, 'hm_mcp_list', { grouped: true }),
        callReq(7, 'hm_lsp_list', { limit: 1 }),
        callReq(8, 'hm_hooks'),
        callReq(9, 'hm_backup_diff', { id: '20000101T000000Z-00000000' }),
        callReq(10, 'hm_backup_diff', {}),
      ],
      iso.env
    );
    assert.equal(res.code, 0, res.stderr);
    assert.deepEqual(res.errors, []);
    assert.equal(res.messages.length, 10);
    assert.deepEqual(responseById(res.messages, 1).result.tools.map((t) => t.name), MCP_TOOL_DEFINITIONS.map((t) => t.name));
    for (const id of [2, 3]) {
      const refused = responseById(res.messages, id);
      assert.equal(refused.result, undefined);
      assert.equal(refused.error.code, -32010);
      assert.match(refused.error.message, /--allow-write/);
    }
    assert.equal(fs.existsSync(iso.backupDir), false, 'no backup store was created');
    assert.equal(fs.existsSync(iso.cfgDir), false, 'no config directory was created');

    const wslStatus = toolPayload(res.messages, 4);
    assert.equal(typeof wslStatus.available, 'boolean');
    if (!IS_WIN) assert.deepEqual(wslStatus.distros, []);
    assert.ok(Array.isArray(toolPayload(res.messages, 5).skills));
    assert.ok(toolPayload(res.messages, 5).returnedCount <= 2);
    assert.ok(Array.isArray(toolPayload(res.messages, 6).mcpGroups));
    assert.ok(toolPayload(res.messages, 7).lsps.length <= 1);
    assert.ok(Array.isArray(toolPayload(res.messages, 8).hooks));
    const missing = responseById(res.messages, 9);
    assert.equal(missing.result.isError, true);
    assert.match(missing.result.content[0].text, /not found/);
    assert.equal(responseById(res.messages, 10).error.code, JSON_RPC_ERRORS.INVALID_PARAMS, 'id is required');
    assert.equal(res.stdoutText.includes(iso.fakeHome), false, 'the home path never appears raw');
  } finally {
    rmTemp(tmpDir);
  }
});

test('#405 e2e: --allow-write creates a snapshot, and hm_backup_diff reads it without a lock file or a leak', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-405-rw-'));
  try {
    const iso = makeIsolatedEnv(tmpDir);
    const settings = path.join(iso.fakeHome, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, '{\n  "theme": "dark"\n}\n');

    const created = await runServer(
      [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, callReq(2, 'hm_backup_create', { note: 'e2e 405' }), callReq(3, 'hm_backups_list')],
      iso.env,
      ['--allow-write']
    );
    assert.equal(created.code, 0, created.stderr);
    assert.deepEqual(responseById(created.messages, 1).result.tools.map((t) => t.name).slice(-2), WRITE_TOOL_NAMES);
    const snap = toolPayload(created.messages, 2);
    assert.equal(snap.ok, true);
    assert.equal(snap.note, 'e2e 405');
    assert.equal(snap.trigger, 'auto:mcp-backup');
    assert.ok(snap.entryCount >= 1, 'the settings file was captured');
    assert.equal(snap.entries, undefined);
    const listed = toolPayload(created.messages, 3);
    assert.deepEqual(listed.snapshots.map((s) => s.id), [snap.id]);
    assert.equal(created.stdoutText.includes(iso.fakeHome), false);
    if (!IS_WIN) {
      const manifest = fs.readdirSync(path.join(iso.backupDir, 'snapshots'))[0];
      assert.equal(fs.statSync(path.join(iso.backupDir, 'snapshots', manifest)).mode & 0o077, 0, 'snapshot manifests are owner-only');
    }

    // Change the live file; the read-only server (no --allow-write) diffs it.
    fs.writeFileSync(settings, `{\n  "theme": "light",\n  "apiKey": "${SYNTHETIC_KEY}"\n}\n`);
    const storeBefore = fs.readdirSync(iso.backupDir).sort();
    const diffed = await runServer(
      [callReq(1, 'hm_backup_diff', { id: snap.id }), callReq(2, 'hm_backup_diff', { id: snap.id, path: 'settings.json', maxLines: 3 })],
      iso.env
    );
    assert.equal(diffed.code, 0, diffed.stderr);
    const diff = toolPayload(diffed.messages, 1);
    assert.equal(diff.snapshotId, snap.id);
    assert.equal(diff.changedFiles, 1);
    assert.equal(diff.files[0].status, 'modified');
    assert.match(diff.files[0].path, /^~[\\/]\.claude[\\/]settings\.json$/);
    const text = diff.files[0].lines.join('\n');
    assert.match(text, /-\s+"theme": "dark"/);
    assert.match(text, /\+\s+"theme": "light"/);
    assert.equal(diffed.stdoutText.includes(SYNTHETIC_KEY), false, 'a secret added to the live file is redacted in the diff');
    const capped = toolPayload(diffed.messages, 2);
    assert.equal(capped.files[0].lines.length, 3);
    assert.equal(capped.truncated, true);
    assert.deepEqual(fs.readdirSync(iso.backupDir).sort(), storeBefore, 'the diff left no lock file or other change in the store');
  } finally {
    rmTemp(tmpDir);
  }
});

test('#405 e2e: hm_doctor_fix tightens auth-file permissions with no whole-store snapshot (#644)', { skip: IS_WIN }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-405-fix-'));
  try {
    const iso = makeIsolatedEnv(tmpDir);
    const authFile = path.join(iso.fakeHome, '.codex', 'auth.json');
    fs.mkdirSync(path.dirname(authFile), { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ OPENAI_API_KEY: SYNTHETIC_KEY }), { mode: 0o644 });
    fs.chmodSync(authFile, 0o644);
    const mode = () => fs.statSync(authFile).mode & 0o777;

    // 1. Read-only server: refused, nothing changes.
    const refused = await runServer([callReq(1, 'hm_doctor_fix', { kind: 'auth-perms' })], iso.env);
    assert.equal(responseById(refused.messages, 1).error.code, -32010);
    assert.equal(mode(), 0o644);

    // 2. Dry run: planned, not applied, no snapshot.
    const dry = await runServer([callReq(1, 'hm_doctor_fix', { kind: 'auth-perms', dryRun: true })], iso.env, ['--allow-write']);
    assert.equal(dry.code, 0, dry.stderr);
    const dryBody = toolPayload(dry.messages, 1);
    assert.equal(dryBody.mode, 'dry-run');
    assert.deepEqual(dryBody.planned.map((p) => [p.kind, p.fixTier]), [['auth-perms', 'safe-auto']]);
    assert.equal(mode(), 0o644);
    assert.equal(fs.existsSync(iso.backupDir), false, 'a dry run takes no backup');

    // 3. #644: no whole-store snapshot. A mode-only fix has no content to back up, so a broken
    // store does not block it; content-changing fixers back up their own files (unit tests).
    const blocked = path.join(tmpDir, 'blocked-store');
    fs.writeFileSync(blocked, 'not a directory');
    const closed = await runServer([callReq(1, 'hm_doctor_fix', { kind: 'auth-perms' })], { ...iso.env, HM_BACKUP_DIR: blocked }, ['--allow-write']);
    assert.equal(closed.code, 0, closed.stderr);
    const closedBody = toolPayload(closed.messages, 1);
    assert.deepEqual([closedBody.ok, closedBody.backupId, closedBody.applied.length], [true, null, 1]);
    assert.equal(mode(), 0o600);
    fs.chmodSync(authFile, 0o644);

    // 4. Real run: the chmod, and no snapshot in the store.
    const applied = await runServer([callReq(1, 'hm_doctor_fix', { kind: 'auth-perms' }), callReq(2, 'hm_backups_list')], iso.env, ['--allow-write']);
    assert.equal(applied.code, 0, applied.stderr);
    const body = toolPayload(applied.messages, 1);
    assert.equal(body.mode, 'apply');
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.deepEqual(body.applied.map((r) => [r.kind, r.status]), [['auth-perms', 'applied']]);
    assert.equal(mode(), 0o600);
    assert.equal(body.backupId, null);
    const snaps = toolPayload(applied.messages, 2).snapshots;
    assert.deepEqual(snaps, [], 'no whole-store snapshot is taken');
    for (const run of [refused, dry, closed, applied]) {
      assert.equal(run.stdoutText.includes(SYNTHETIC_KEY), false);
      assert.equal(run.stdoutText.includes(iso.fakeHome), false);
      assert.deepEqual(run.errors, []);
    }

    // 5. Idempotent: a second run finds nothing and takes no further snapshot.
    const again = await runServer([callReq(1, 'hm_doctor_fix', { kind: 'auth-perms' }), callReq(2, 'hm_backups_list')], iso.env, ['--allow-write']);
    const againBody = toolPayload(again.messages, 1);
    assert.deepEqual([againBody.applied.length, againBody.backupId], [0, null]);
    assert.equal(toolPayload(again.messages, 2).snapshots.length, snaps.length);
  } finally {
    rmTemp(tmpDir);
  }
});

// ───────────────────────────── review findings from #285 ─────────────────────────────

function fakeZedProc({ spawnLog }) {
  const files = {
    '/mock-proc/4242/comm': 'zed\n',
    '/mock-proc/4242/status': 'Name:\tzed\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t4096 kB\n',
    '/mock-proc/4242/cmdline': '/usr/bin/zed\0',
    '/mock-proc/4242/environ': 'DISPLAY=:0\0HOME=/home/u\0',
  };
  const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  const fakeFs = {
    readdirSync: (p) => (p === '/mock-proc' ? ['4242', 'self'] : []),
    readFileSync: (p) => {
      if (p in files) return files[p];
      throw enoent(p);
    },
    readlinkSync: (p) => {
      if (p === '/mock-proc/4242/exe') return '/usr/bin/zed';
      throw enoent(p);
    },
    realpathSync: (p) => p,
    existsSync: () => false,
    statSync: (p) => {
      throw enoent(p);
    },
    lstatSync: (p) => {
      throw enoent(p);
    },
    openSync: (p) => {
      throw enoent(p);
    },
    readSync: () => 0,
    closeSync: () => {},
  };
  const spawnSyncFake = (cmd, args) => {
    spawnLog.push([cmd, ...(args || [])]);
    return { status: 0, stdout: 'Zed 0.200.0\n', stderr: '' };
  };
  return { fakeFs, spawnSyncFake };
}

test('#405 finding 1: the Linux process scan never runs `/usr/bin/zed --version` under noExec', async () => {
  // Control: without noExec the verifier does probe the binary, so the fixture reaches that code path.
  const liveLog = [];
  const live = fakeZedProc({ spawnLog: liveLog });
  readLinuxProcesses({ procDir: '/mock-proc', fs: live.fakeFs, spawnSync: live.spawnSyncFake, home: '/home/u' });
  assert.deepEqual(liveLog, [['/usr/bin/zed', '--version']], 'control: the default scan identifies an ambiguous zed by running it');

  const log = [];
  const meta = fakeZedProc({ spawnLog: log });
  const rows = readLinuxProcesses({ procDir: '/mock-proc', fs: meta.fakeFs, spawnSync: meta.spawnSyncFake, home: '/home/u', noExec: true });
  assert.deepEqual(log, [], 'noExec: no binary is executed');
  assert.deepEqual(rows, [], 'an unverifiable /usr/bin/zed is not reported as Zed Editor');

  // The MCP tool asks for the metadata-only scan.
  const psCalls = [];
  const { handlers } = makeHandlers({
    modules: { processes: { scanRunningProcesses: async (opts) => (psCalls.push(opts), { available: true, activeProcesses: [] }) } },
  });
  await handlers.hm_ps({}, { signal: null });
  assert.equal(psCalls[0].noExec, true);
});

test('#405 finding 1: scanRunningProcesses forwards noExec to the async Linux reader', async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'processes.js'), 'utf8');
  assert.match(
    src,
    /await readLinuxProcessesAsync\((?:opts|\{\s*\.\.\.opts\b[^}]*\})\)/,
    'the scan options reach the Linux reader with noExec preserved'
  );
  assert.match(src, /noExec: opts\.noExec === true,/, 'the Zed verifier passes noExec on');
  const liveLog = [];
  const live = fakeZedProc({ spawnLog: liveLog });
  await scanRunningProcesses({
    platform: 'linux',
    procDir: '/mock-proc',
    fs: live.fakeFs,
    spawnSync: live.spawnSyncFake,
    home: '/home/u',
    harnesses: [],
    desktopApps: [],
    honorEmptyLists: true,
  });
  assert.deepEqual(liveLog, [['/usr/bin/zed', '--version']], 'control: async scan probes ambiguous zed without noExec');
  const noExecLog = [];
  const meta = fakeZedProc({ spawnLog: noExecLog });
  const res = await scanRunningProcesses({
    platform: 'linux',
    procDir: '/mock-proc',
    fs: meta.fakeFs,
    spawnSync: meta.spawnSyncFake,
    home: '/home/u',
    harnesses: [],
    desktopApps: [],
    honorEmptyLists: true,
    noExec: true,
  });
  assert.deepEqual(noExecLog, [], 'async scan with noExec never executes /usr/bin/zed');
  assert.equal(res.byDesktop.size, 0);
});

test('#405 finding 3: the desktop.js noExec comment matches the fail-closed return', async () => {
  const { isLinuxZedEditorBinary } = await import('../../src/desktop.js');
  const log = [];
  const { fakeFs, spawnSyncFake } = fakeZedProc({ spawnLog: log });
  assert.equal(isLinuxZedEditorBinary('/usr/bin/zed', { noExec: true, fs: fakeFs, desktopEntries: [], spawnSync: spawnSyncFake }), false);
  assert.deepEqual(log, []);
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'desktop.js'), 'utf8');
  const at = src.indexOf('if (opts.noExec === true) return false;');
  assert.ok(at > 0);
  const comment = src.slice(at - 300, at);
  assert.match(comment, /fails closed and is reported as not Zed Editor/);
  assert.equal(/identity stays unknown/.test(src), false, 'the stale "unknown" wording is gone');
});

test('#405 finding 2: Git resolves when the server runs from `/`, from $HOME, or from a deleted directory', { skip: IS_WIN }, async () => {
  const { checkGitignoreLeaksAsync } = await import('../../src/project-audit.js');
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-405-git-')));
  const savedCwd = process.cwd();
  const savedHome = process.env.HOME;
  try {
    const repo = path.join(tmp, 'repo');
    assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
    fs.writeFileSync(path.join(repo, 'CLAUDE.local.md'), 'local\n');
    const fakeHome = path.join(tmp, 'home');
    const userBin = path.join(fakeHome, '.local', 'bin');
    fs.mkdirSync(userBin, { recursive: true });
    const marker = path.join(tmp, 'ran');
    const userGit = path.join(userBin, 'git');
    // A user-installed git under $HOME: records that it ran, then fails so the audit falls back.
    fs.writeFileSync(userGit, `#!/bin/sh\necho ran >> "${marker}"\nexit 1\n`, { mode: 0o755 });
    const ran = () => fs.existsSync(marker);
    const reset = () => fs.rmSync(marker, { force: true });

    // Started in `/`: every PATH directory is "inside" the working directory.
    process.chdir('/');
    const fromRoot = await checkGitignoreLeaksAsync(repo, {});
    assert.notEqual(fromRoot.fallbackReason, 'git binary unavailable', 'the system git is found from `/`');

    // Started in $HOME: a git under ~/.local/bin stays usable.
    process.env.HOME = fakeHome;
    process.chdir(fakeHome);
    await checkGitignoreLeaksAsync(repo, { gitBin: userGit });
    assert.equal(ran(), true, 'a git under $HOME runs when $HOME is the working directory');
    reset();

    // Started in a parent of $HOME (for example /home or /Users).
    process.chdir(tmp);
    await checkGitignoreLeaksAsync(repo, { gitBin: userGit });
    assert.equal(ran(), true, 'a git under $HOME runs when a parent of $HOME is the working directory');
    reset();

    // Control: an ordinary working directory (not `/`, not $HOME) still excludes its own executables.
    const checkout = path.join(tmp, 'checkout');
    fs.mkdirSync(path.join(checkout, 'bin'), { recursive: true });
    const checkoutGit = path.join(checkout, 'bin', 'git');
    fs.copyFileSync(userGit, checkoutGit);
    fs.chmodSync(checkoutGit, 0o755);
    process.env.HOME = path.join(tmp, 'other-home');
    fs.mkdirSync(process.env.HOME);
    process.chdir(checkout);
    const blocked = await checkGitignoreLeaksAsync(repo, { gitBin: checkoutGit });
    assert.equal(ran(), false, 'a git inside the server working directory never runs');
    assert.equal(blocked.fallbackReason, 'git binary unavailable');
    // ...and the audited repository itself stays excluded even when it is $HOME.
    const repoGit = path.join(repo, 'git');
    fs.copyFileSync(userGit, repoGit);
    fs.chmodSync(repoGit, 0o755);
    process.env.HOME = repo;
    process.chdir('/');
    const inRepo = await checkGitignoreLeaksAsync(repo, { gitBin: repoGit });
    assert.equal(ran(), false, 'a git inside the audited repository never runs');
    assert.equal(inRepo.fallbackReason, 'git binary unavailable');
    fs.rmSync(repoGit);

    // Working directory deleted under the server: `process.cwd()` throws ENOENT.
    process.env.HOME = fakeHome;
    const doomed = path.join(tmp, 'doomed');
    fs.mkdirSync(doomed);
    process.chdir(doomed);
    fs.rmdirSync(doomed);
    assert.throws(() => process.cwd(), /ENOENT|uv_cwd/, 'control: the working directory is gone');
    const fromGone = await checkGitignoreLeaksAsync(repo, {});
    assert.notEqual(fromGone.fallbackReason, 'git binary unavailable', 'the audit still resolves git');
    await checkGitignoreLeaksAsync(repo, { gitBin: userGit });
    assert.equal(ran(), true);
  } finally {
    process.chdir(savedCwd);
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    rmTemp(tmp);
  }
});

test('#405 findings 4 and 5: the #285 tests pin their working directory and assert a response before indexing it', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'test', 'ecosystem', 'mcp-server.test.js'), 'utf8');
  const r7 = src.slice(src.indexOf("test('#285 R7 P1: URL-valued plugin names"), src.indexOf("test('#285 R7 P1: `cwd: null`"));
  assert.match(r7, /process\.chdir\(REPO_ROOT\);/);
  assert.match(r7, /process\.chdir\(savedCwd\);/);
  assert.equal(/byId\.get\(\d+\)\.msg/.test(src), false, 'no e2e test indexes a Map lookup directly');
  assert.equal(/\.messages\[0\]\.msg\.result/.test(src), false, 'no e2e test indexes the first frame without checking it');
  assert.equal(/messages\.find\([^)]*\)\.msg/.test(src), false);
  assert.match(src, /function frameById\(messages, id\)/);
});

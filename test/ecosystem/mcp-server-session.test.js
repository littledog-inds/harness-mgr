import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';

import {
  JSON_RPC_ERRORS,
  MCP_TOOL_DEFINITIONS,
  createDefaultToolHandlers,
  createMcpServer,
} from '../../src/mcp-server.js';
import {
  MCP_SESSION_TOOL_NAMES,
  checkRecheckDetectorCoverage,
  filterDoctorItemsForRecheck,
  resolveActiveMcpSession,
  resolveSessionDoctorCwd,
} from '../../src/mcp-server-session.js';
import {
  HM_TROUBLESHOOT_SESSION_DIR_ENV,
  createTroubleshootSession,
  drainTroubleshootOutbox,
} from '../../src/troubleshoot-session.js';

function makeTempDir(prefix = 'hm-mcp-sess-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function initServer(server) {
  await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

test('#1026: hm mcp-server registers session tools ONLY when a verified troubleshooting session is active and keeps --allow-write strictly argv-only', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const cacheDir = path.join(root, 'cache');
  const cacheEnv = { HM_CACHE_DIR: cacheDir };
  const session = createTroubleshootSession({
    cacheDir,
    trigger: 'doctor-item',
    allowWrite: true, // meta.allowWrite=true MUST NOT unlock write tools when server allowWrite=false
    item: { key: 'k1', kind: 'config-syntax', severity: 'error', title: 'Bad JSON', harness: { id: 'claude' } },
  });

  // 1. No session -> standard 12 tools only
  const plainServer = createMcpServer({ session: null, allowWrite: false });
  await initServer(plainServer);
  const plainTools = (await plainServer.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools.map((x) => x.name);
  assert.equal(plainTools.length, MCP_TOOL_DEFINITIONS.length);
  for (const name of MCP_SESSION_TOOL_NAMES) {
    assert.ok(!plainTools.includes(name), `Session tool ${name} must NOT be registered without an active session`);
  }

  // 2. Active session via cwd WITHOUT --allow-write -> 12 read + 4 session tools (NO write tools!)
  const cwdSessionServer = createMcpServer({ cwd: session.sessionDir, env: cacheEnv, allowWrite: false });
  await initServer(cwdSessionServer);
  const cwdTools = (await cwdSessionServer.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' })).result.tools.map((x) => x.name);
  assert.equal(cwdTools.length, MCP_TOOL_DEFINITIONS.length + 4);
  for (const name of MCP_SESSION_TOOL_NAMES) {
    assert.ok(cwdTools.includes(name), `Session tool ${name} must be registered when session discovered via cwd`);
  }
  assert.ok(!cwdTools.includes('hm_doctor_fix'));
  assert.ok(!cwdTools.includes('hm_backup_create'));

  // #1259: a client must not cache discovery or tool lists across session boundaries.
  const params = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } };
  for (const method of ['server/discover', 'tools/list']) {
    const { result } = await cwdSessionServer.handleMessage({ jsonrpc: '2.0', id: 4, method, params });
    assert.equal(result.ttlMs, 0);
    assert.equal(result.cacheScope, 'private');
    if (method === 'tools/list') {
      const recheck = result.tools.find(tool => tool.name === 'hm_doctor_recheck');
      assert.equal(recheck.annotations.readOnlyHint, false);
      assert.equal(recheck.annotations.idempotentHint, false);
      assert.equal(recheck.annotations.destructiveHint, false);
    }
  }

  // Calling write tool without --allow-write returns WRITE_DISABLED (-32010) even when session.meta.json says allowWrite: true
  const writeAttempt = await cwdSessionServer.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'hm_doctor_fix', arguments: { dryRun: true } },
  });
  assert.equal(writeAttempt.error?.code, JSON_RPC_ERRORS.WRITE_DISABLED);

  // 3. Active session via --session WITH --allow-write -> 12 read + 2 write + 4 session tools
  const writeSessionServer = createMcpServer({ sessionDir: session.sessionDir, env: cacheEnv, allowWrite: true });
  await initServer(writeSessionServer);
  const writeTools = (await writeSessionServer.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' })).result.tools.map((x) => x.name);
  assert.equal(writeTools.length, MCP_TOOL_DEFINITIONS.length + 6);
  assert.ok(writeTools.includes('hm_doctor_fix'));
  assert.ok(writeTools.includes('hm_session_context'));

  // 4. Env discovery works within trusted root, and rejects checkout-controlled dir outside trusted roots
  const resolvedEnv = resolveActiveMcpSession({ env: { ...cacheEnv, [HM_TROUBLESHOOT_SESSION_DIR_ENV]: session.sessionDir } });
  assert.equal(resolvedEnv.active, true);
  assert.equal(resolvedEnv.source, 'env');
  const rogueSess = createTroubleshootSession({ baseDir: path.join(root, 'fake-repo'), trigger: 'doctor-item', item: { key: 'k', kind: 'path', title: 'x' } });
  const rogueRes = resolveActiveMcpSession({ cwd: rogueSess.sessionDir, env: cacheEnv });
  assert.equal(rogueRes.active, false);
  assert.equal(rogueRes.code, 'UNTRUSTED_SESSION_ROOT');
});

test('#1026: resolveSessionDoctorCwd routes omitted cwd to null (host) or originCwd (workspace) and never scans the sandbox', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const originRepo = path.join(root, 'real-repo');
  fs.mkdirSync(originRepo, { recursive: true });

  const hostSession = createTroubleshootSession({
    baseDir: path.join(root, 'sessions'),
    trigger: 'doctor-item',
    triggerScope: 'host',
    originCwd: originRepo,
    item: { key: 'k-host', kind: 'path', severity: 'warn', title: 'Missing PATH' },
  });
  const wsSession = createTroubleshootSession({
    baseDir: path.join(root, 'sessions'),
    trigger: 'doctor-item',
    triggerScope: 'workspace',
    originCwd: originRepo,
    item: { key: 'k-ws', kind: 'instruction-hygiene', scope: 'workspace', severity: 'warn', title: 'Oversized AGENTS.md' },
  });

  const activeHost = resolveActiveMcpSession({ sessionDir: hostSession.sessionDir, env: {} });
  const activeWs = resolveActiveMcpSession({ sessionDir: wsSession.sessionDir, env: {} });
  const passthrough = async (p) => (p === undefined ? hostSession.sessionDir : path.resolve(p));

  assert.equal(await resolveSessionDoctorCwd(undefined, activeHost, passthrough), null);
  assert.equal(await resolveSessionDoctorCwd(undefined, activeWs, passthrough), path.resolve(originRepo));
  assert.equal(await resolveSessionDoctorCwd(originRepo, activeHost, passthrough), path.resolve(originRepo));

  // Verify default hm_doctor and hm_ecosystem handlers never pass sandboxDir as cwd
  const seenDoctorCwds = [];
  const seenEcoCwds = [];
  const handlers = createDefaultToolHandlers({
    session: activeHost,
    getCwd: () => hostSession.sessionDir,
    loadConfig: () => ({ keepLatestOldBackup: true }),
    loadModule: async (key) => {
      if (key === 'registry') return { getActiveRegistry: async () => ({}) };
      if (key === 'scanner') return { scanHostHarnesses: async () => ({ harnesses: [] }), scanLeftoverArtifacts: () => [] };
      if (key === 'ecosystem') {
        return {
          scanEcosystemAsync: async (opts) => {
            seenEcoCwds.push(opts.cwd);
            return { mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] };
          },
        };
      }
      if (key === 'doctorWorker') {
        return {
          runDoctorDiagnosticsAsync: async (opts) => {
            seenDoctorCwds.push(opts.cwd);
            return { items: [], summary: { errors: 0, warnings: 0, info: 0 } };
          },
        };
      }
      throw new Error(`Unexpected module ${key}`);
    },
  });

  await handlers.hm_doctor({}, { signal: null });
  await handlers.hm_ecosystem({ section: 'all' }, { signal: null });
  assert.deepEqual(seenDoctorCwds, [null], 'hm_doctor with omitted cwd in host session must pass cwd: null');
  assert.deepEqual(seenEcoCwds, [null, null], 'hm_ecosystem with omitted cwd in host session must pass cwd: null');
  await assert.rejects(() => handlers.hm_doctor({ project: true }, { signal: null }), /explicit local "cwd"/);
});

test('#1026: session MCP tools read context, recheck Doctor, draft bug, and report fix via atomic outbox', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const secret = ['sk', 'ant', 'api03', 'd'.repeat(28)].join('-');
  const session = createTroubleshootSession({
    baseDir: path.join(root, 'sessions'),
    trigger: 'doctor-item',
    triggerScope: 'host',
    item: { key: 'k1', kind: 'config-syntax', ruleId: 'config-syntax', severity: 'error', harness: { id: 'claude' }, title: 'Broken JSON' },
  });

  let doctorItems = [{ key: 'k1', kind: 'config-syntax', severity: 'error', harness: { id: 'claude' }, title: 'Broken JSON' }];
  const server = createMcpServer({
    sessionDir: session.sessionDir,
    env: {},
    allowWrite: false,
    handlerDeps: {
      loadConfig: () => ({ keepLatestOldBackup: true }),
      loadModule: async (key) => {
        if (key === 'registry') return { getActiveRegistry: async () => ({}) };
        if (key === 'scanner') return { scanHostHarnesses: async () => ({ harnesses: [] }), scanLeftoverArtifacts: () => [] };
        if (key === 'ecosystem') return { scanEcosystemAsync: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }) };
        if (key === 'doctorWorker') return { runDoctorDiagnosticsAsync: async () => ({ items: doctorItems, summary: { errors: doctorItems.length, warnings: 0, info: 0 } }) };
        throw new Error(`Unexpected module ${key}`);
      },
    },
  });
  await initServer(server);

  const callTool = async (id, name, args = {}) => {
    const res = await server.handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
    assert.ok(!res.error, `${name} returned JSON-RPC error: ${JSON.stringify(res.error)}`);
    return JSON.parse(res.result.content[0].text);
  };

  const ctxRes = await callTool(10, 'hm_session_context', {});
  assert.equal(ctxRes.sessionId, session.sessionId);
  assert.equal(ctxRes.context.primary.kind, 'config-syntax');
  assert.equal('token' in ctxRes, false);
  assert.equal('originCwd' in ctxRes, false);

  const recheck1 = await callTool(11, 'hm_doctor_recheck', {});
  assert.equal(recheck1.resolved, false);
  assert.equal(recheck1.remainingCount, 1);
  assert.equal(recheck1.notifiedTui, true);

  const draftRes = await callTool(12, 'hm_session_draft_bug', {
    title: `Doctor parser error with ${secret}`,
    summary: `Repro shows ${secret}`,
    reproSteps: ['Open Doctor tab', 'Inspect claude config'],
  });
  assert.equal(draftRes.ok, true);
  assert.equal(draftRes.reviewRequired, true);

  // Now simulate fixing the finding and calling hm_session_report_fix
  doctorItems = [];
  const fixRes = await callTool(13, 'hm_session_report_fix', {
    summary: 'Removed trailing comma in settings.json',
    ruleImprovement: 'Offer JSONC auto-fix for trailing commas',
  });
  assert.equal(fixRes.ok, true);
  assert.equal(fixRes.verifiedStatus, 'resolved');
  assert.equal(fixRes.remainingCount, 0);

  const drained = drainTroubleshootOutbox(session.sessionDir);
  assert.equal(drained.ok, true);
  assert.deepEqual(drained.events.map((e) => e.type), ['recheck', 'bug-draft', 'fix-report']);
  assert.ok(!JSON.stringify(drained.events).includes(secret), 'Outbox events must never contain raw secrets');
});

test('#1026 review: desktop-cli recheck and fix report enable includeDesktop so desktop findings are verified', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const session = createTroubleshootSession({
    baseDir: path.join(root, 'sessions'),
    trigger: 'doctor-item',
    item: { key: 'desktop-cli:cursor', kind: 'desktop-cli', ruleId: 'desktop-cli', severity: 'warn', title: 'Desktop mismatch' },
  });
  let desktopScans = 0;
  const server = createMcpServer({
    sessionDir: session.sessionDir,
    env: {},
    allowWrite: false,
    handlerDeps: {
      loadConfig: () => ({ keepLatestOldBackup: true }),
      loadModule: async (key) => {
        if (key === 'registry') return { getActiveRegistry: async () => ({}) };
        if (key === 'scanner') return { scanHostHarnesses: async () => ({ harnesses: [] }), scanLeftoverArtifacts: () => [] };
        if (key === 'desktop') return { scanDesktopApps: async () => { desktopScans++; return { apps: [], installed: [] }; } };
        if (key === 'ecosystem') return { scanEcosystemAsync: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }) };
        if (key === 'doctorWorker') {
          return {
            runDoctorDiagnosticsAsync: async (opts) => ({
              items: opts.detectDesktopApps ? [{ key: 'desktop-cli:cursor', kind: 'desktop-cli', severity: 'warn', title: 'Still present' }] : [],
              summary: { errors: 0, warnings: opts.detectDesktopApps ? 1 : 0, info: 0 },
            }),
          };
        }
        throw new Error(`Unexpected module ${key}`);
      },
    },
  });
  await initServer(server);

  const recRes = await server.handleMessage({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'hm_doctor_recheck', arguments: {} } });
  const recBody = JSON.parse(recRes.result.content[0].text);
  assert.equal(recBody.resolved, false);
  assert.equal(recBody.remainingCount, 1);

  const fixRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: { name: 'hm_session_report_fix', arguments: { summary: 'Attempted desktop fix' } },
  });
  const fixBody = JSON.parse(fixRes.result.content[0].text);
  assert.equal(fixBody.verifiedStatus, 'still-detected');
  assert.equal(desktopScans, 2);
});

test('#1026 R2: workspace-scoped recheck and fix report stay unverified when origin workspace is unavailable', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const missingRepo = path.join(root, 'deleted-repo');
  fs.mkdirSync(missingRepo, { recursive: true });
  const session = createTroubleshootSession({
    baseDir: path.join(root, 'sessions'),
    trigger: 'doctor-item',
    triggerScope: 'workspace',
    originCwd: missingRepo,
    item: { key: 'ws:1', kind: 'instruction-hygiene', scope: 'workspace', severity: 'warn', title: 'Repo rule' },
  });
  fs.rmSync(missingRepo, { recursive: true, force: true });

  const server = createMcpServer({
    sessionDir: session.sessionDir,
    env: {},
    allowWrite: false,
    handlerDeps: {
      loadConfig: () => ({ keepLatestOldBackup: true }),
      loadModule: async (key) => {
        if (key === 'registry') return { getActiveRegistry: async () => ({}) };
        if (key === 'scanner') return { scanHostHarnesses: async () => ({ harnesses: [] }), scanLeftoverArtifacts: () => [] };
        if (key === 'ecosystem') return { scanEcosystemAsync: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }) };
        if (key === 'ecosystemShared') return { isRemoteOrWslUncPath: () => false, resolveLocalPathSafe: () => ({ ok: false }) };
        if (key === 'doctorWorker') return { runDoctorDiagnosticsAsync: async () => ({ items: [], summary: { errors: 0, warnings: 0, info: 0 } }) };
        throw new Error(`Unexpected module ${key}`);
      },
    },
  });
  await initServer(server);

  const recRes = await server.handleMessage({ jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'hm_doctor_recheck', arguments: {} } });
  const recBody = JSON.parse(recRes.result.content[0].text);
  assert.equal(recBody.ok, false);
  assert.equal(recBody.verifiedStatus, 'unverified');
  assert.equal(recBody.resolved, null);

  const fixRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 31,
    method: 'tools/call',
    params: { name: 'hm_session_report_fix', arguments: { summary: 'Fixed workspace issue' } },
  });
  const fixBody = JSON.parse(fixRes.result.content[0].text);
  assert.equal(fixBody.verifiedStatus, 'unverified');
  assert.equal(fixBody.remainingCount, null);
});

test('#1026 R3: recheck and fix-report stay unverified when optional detector (node-eol / --live) did not run', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const mockLoader = {
    loadConfig: () => ({ keepLatestOldBackup: true }),
    loadModule: async (key) => {
      if (key === 'registry') return { getActiveRegistry: async () => ({}) };
      if (key === 'scanner') return { scanHostHarnesses: async () => ({ harnesses: [] }), scanLeftoverArtifacts: () => [] };
      if (key === 'ecosystem') return { scanEcosystemAsync: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }) };
      if (key === 'doctorWorker') return { runDoctorDiagnosticsAsync: async () => ({ items: [], summary: { errors: 0, warnings: 0, info: 0 } }) };
      throw new Error(`Unexpected module ${key}`);
    },
  };

  for (const kind of ['node-eol', 'node-outdated', 'live-auth-expired', 'mcp-live-error']) {
    const session = createTroubleshootSession({
      baseDir: path.join(root, 'sessions'),
      trigger: 'doctor-item',
      item: { key: `${kind}:1`, kind, ruleId: kind, severity: 'warn', title: `Optional detector finding (${kind})` },
    });
    const server = createMcpServer({ sessionDir: session.sessionDir, env: {}, allowWrite: false, handlerDeps: mockLoader });
    await initServer(server);

    const recRes = await server.handleMessage({ jsonrpc: '2.0', id: 40, method: 'tools/call', params: { name: 'hm_doctor_recheck', arguments: {} } });
    const recBody = JSON.parse(recRes.result.content[0].text);
    assert.equal(recBody.ok, false, `${kind} recheck must not claim ok/resolved when detector did not run`);
    assert.equal(recBody.verifiedStatus, 'unverified');
    assert.equal(recBody.resolved, null);
    assert.equal(recBody.remainingCount, null);

    const fixRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'hm_session_report_fix', arguments: { summary: `Attempted fix for ${kind}` } },
    });
    const fixBody = JSON.parse(fixRes.result.content[0].text);
    assert.equal(fixBody.verifiedStatus, 'unverified', `${kind} fix-report must stay unverified when detector did not run`);
    assert.equal(fixBody.remainingCount, null);
  }

  // Desktop detector requires positive evidence; repair requires liveHarnessProbe; config-secret runs in host Doctor
  assert.equal(checkRecheckDetectorCoverage({ kind: 'desktop-cli', diagnostics: { items: [] } }).covered, false);
  assert.equal(checkRecheckDetectorCoverage({ kind: 'desktop-cli', diagnostics: { items: [], detectDesktopApps: true } }).covered, true);
  assert.equal(checkRecheckDetectorCoverage({ kind: 'arch', primaryKey: 'arch-app:cursor', diagnostics: { items: [] } }).covered, false);
  assert.equal(checkRecheckDetectorCoverage({ kind: 'arch', primaryKey: 'arch-app:cursor', diagnostics: { items: [], detectDesktopApps: true } }).covered, true);
  assert.equal(checkRecheckDetectorCoverage({ kind: 'repair', detectors: { liveHarnessProbe: false } }).covered, false);
  assert.equal(checkRecheckDetectorCoverage({ kind: 'repair', detectors: { liveHarnessProbe: true } }).covered, true);
  assert.equal(checkRecheckDetectorCoverage({ kind: 'config-secret', targetCwd: null }).covered, true);

  // Targetless run-modal fix-report (no ruleId or harness) stays unverified
  const modalSess = createTroubleshootSession({ baseDir: path.join(root, 'modal-fix'), trigger: 'run-modal', lines: ['err'] });
  const modalSrv = createMcpServer({ sessionDir: modalSess.sessionDir, env: {}, allowWrite: false, handlerDeps: mockLoader });
  await initServer(modalSrv);
  const modalFix = await modalSrv.handleMessage({
    jsonrpc: '2.0',
    id: 46,
    method: 'tools/call',
    params: { name: 'hm_session_report_fix', arguments: { summary: 'Fixed npm permission issue' } },
  });
  assert.equal(JSON.parse(modalFix.result.content[0].text).verifiedStatus, 'unverified');

  // hm_doctor_recheck strips command-bearing detail from statusline-* items
  const slSession = createTroubleshootSession({
    baseDir: path.join(root, 'sessions'),
    trigger: 'doctor-item',
    item: { key: 'statusline-broken:claude', kind: 'statusline-broken', severity: 'error', harness: { id: 'claude' }, title: 'Statusline broken' },
  });
  const slServer = createMcpServer({
    sessionDir: slSession.sessionDir,
    env: {},
    allowWrite: false,
    handlerDeps: {
      loadConfig: () => ({ keepLatestOldBackup: true }),
      loadModule: async (key) => {
        if (key === 'registry') return { getActiveRegistry: async () => ({}) };
        if (key === 'scanner') return { scanHostHarnesses: async () => ({ harnesses: [] }), scanLeftoverArtifacts: () => [] };
        if (key === 'ecosystem') return { scanEcosystemAsync: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }) };
        if (key === 'doctorWorker') {
          return {
            runDoctorDiagnosticsAsync: async () => ({
              items: [{ key: 'statusline-broken:claude', kind: 'statusline-broken', severity: 'error', harness: { id: 'claude' }, title: 'Statusline broken', detail: '/bin/sl opaque_positional_secret_999' }],
              summary: { errors: 1, warnings: 0, info: 0 },
            }),
          };
        }
        throw new Error(`Unexpected module ${key}`);
      },
    },
  });
  await initServer(slServer);
  const slRec = await slServer.handleMessage({ jsonrpc: '2.0', id: 45, method: 'tools/call', params: { name: 'hm_doctor_recheck', arguments: {} } });
  const slText = slRec.result.content[0].text;
  assert.ok(!slText.includes('opaque_positional_secret_999'), 'hm_doctor_recheck must strip statusline command detail');

  // Explicit --session with invalid/expired directory rejects immediately instead of starting ordinary server
  assert.throws(
    () => createMcpServer({ sessionDir: path.join(root, 'nonexistent-session'), env: {}, allowWrite: true }),
    /Invalid or expired troubleshooting session/
  );
});

test('#1026 review fixes: workspace subtype coverage, explicit ruleId harness scoping, recheck error fallback, and expired implicit session host-only guard', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));

  // 1. Workspace coverage requires targetCwd for project-*, startup-budget, and duplicate-paragraph
  for (const [kind, primaryKey] of [
    ['project-manifest-invalid', 'project-manifest-invalid:hm.json'],
    ['project-mcp-missing', 'project-mcp-missing:foo'],
    ['instruction-size', 'instruction-size:startup-budget:claude'],
    ['instruction-hygiene', 'instruction-hygiene:duplicate-paragraph:deadbeef'],
  ]) {
    assert.equal(checkRecheckDetectorCoverage({ kind, primaryKey, targetCwd: null }).covered, false, `${kind}/${primaryKey} requires workspace`);
    assert.equal(checkRecheckDetectorCoverage({ kind, primaryKey, targetCwd: root }).covered, true);
  }

  // 2. Explicit ruleId in hm_session_report_fix does NOT inherit primaryHarness, and recheck error still queues Unverified
  const sess = createTroubleshootSession({
    baseDir: path.join(root, 'sess-explicit'),
    trigger: 'doctor-item',
    item: { key: 'cfg:claude', kind: 'config-syntax', ruleId: 'config-syntax', severity: 'error', harness: { id: 'claude' }, title: 'Claude cfg' },
  });
  let throwDiag = false;
  const server = createMcpServer({
    sessionDir: sess.sessionDir,
    env: {},
    allowWrite: false,
    handlerDeps: {
      loadConfig: () => ({ keepLatestOldBackup: true }),
      loadModule: async (key) => {
        if (key === 'registry') return { getActiveRegistry: async () => ({}) };
        if (key === 'scanner') return { scanHostHarnesses: async () => ({ harnesses: [] }), scanLeftoverArtifacts: () => [] };
        if (key === 'ecosystem') return { scanEcosystemAsync: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }) };
        if (key === 'doctorWorker') {
          return {
            runDoctorDiagnosticsAsync: async () => {
              if (throwDiag) throw new Error('transient doctor crash');
              return {
                items: [{ key: 'hook:codex', kind: 'hook-hygiene', ruleId: 'hook-hygiene', severity: 'warn', harness: { id: 'codex' }, title: 'Codex hook' }],
                summary: { errors: 0, warnings: 1, info: 0 },
              };
            },
          };
        }
        throw new Error(`Unexpected module ${key}`);
      },
    },
  });
  await initServer(server);

  const siblingFix = await server.handleMessage({
    jsonrpc: '2.0',
    id: 50,
    method: 'tools/call',
    params: { name: 'hm_session_report_fix', arguments: { ruleId: 'hook-hygiene', summary: 'Tried fixing codex hook' } },
  });
  const siblingBody = JSON.parse(siblingFix.result.content[0].text);
  assert.equal(siblingBody.verifiedStatus, 'still-detected', 'Explicit ruleId must not inherit primaryHarness and miss codex finding');
  assert.equal(siblingBody.remainingCount, 1);

  throwDiag = true;
  const errFix = await server.handleMessage({
    jsonrpc: '2.0',
    id: 51,
    method: 'tools/call',
    params: { name: 'hm_session_report_fix', arguments: { summary: 'Applied manual fix before doctor error' } },
  });
  assert.ok(!errFix.error, 'Non-cancellation recheck error must still queue fix report as unverified');
  const errBody = JSON.parse(errFix.result.content[0].text);
  assert.equal(errBody.queued, true);
  assert.equal(errBody.verifiedStatus, 'unverified');

  // 3. Global MCP server started in an expired troubleshooting dir disables session tools AND keeps omitted cwd host-only (null)
  const cacheDir = path.join(root, 'cache');
  const expired = createTroubleshootSession({
    cacheDir,
    now: Date.now() - 48 * 60 * 60 * 1000,
    trigger: 'doctor-item',
    item: { key: 'k1', kind: 'path', title: 'Expired' },
  });
  const seenCwds = [];
  const expiredSrv = createMcpServer({
    cwd: expired.sessionDir,
    env: { HM_CACHE_DIR: cacheDir },
    allowWrite: false,
    handlerDeps: {
      getCwd: () => expired.sessionDir,
      loadConfig: () => ({ keepLatestOldBackup: true }),
      loadModule: async (key) => {
        if (key === 'registry') return { getActiveRegistry: async () => ({}) };
        if (key === 'scanner') return { scanHostHarnesses: async () => ({ harnesses: [] }), scanLeftoverArtifacts: () => [] };
        if (key === 'ecosystem') return { scanEcosystemAsync: async (opts) => { seenCwds.push(opts.cwd); return { mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }; } };
        if (key === 'doctorWorker') return { runDoctorDiagnosticsAsync: async (opts) => { seenCwds.push(opts.cwd); return { items: [], summary: { errors: 0, warnings: 0, info: 0 } }; } };
        throw new Error(`Unexpected module ${key}`);
      },
    },
  });
  await initServer(expiredSrv);
  const expiredTools = (await expiredSrv.handleMessage({ jsonrpc: '2.0', id: 52, method: 'tools/list' })).result.tools.map((x) => x.name);
  assert.ok(!expiredTools.includes('hm_session_context'), 'Expired implicit session must not register session tools');
  await expiredSrv.handleMessage({ jsonrpc: '2.0', id: 53, method: 'tools/call', params: { name: 'hm_doctor', arguments: {} } });
  assert.deepEqual(seenCwds, [null, null], 'Expired implicit session must stay host-only and never scan the scratch dir');

  // 4. Ordinary project directory with a 24-hex basename (no session.meta.json, not in trusted root) keeps normal workspace diagnostics
  const hexCheckout = path.join(root, '0123456789abcdef01234567');
  fs.mkdirSync(hexCheckout, { recursive: true });
  const hexSeenCwds = [];
  const hexSrv = createMcpServer({
    cwd: hexCheckout,
    env: { HM_CACHE_DIR: cacheDir },
    allowWrite: false,
    handlerDeps: {
      getCwd: () => hexCheckout,
      loadConfig: () => ({ keepLatestOldBackup: true }),
      loadModule: async (key) => {
        if (key === 'ecosystemShared') {
          return {
            isRemoteOrWslUncPath: () => false,
            resolveLocalPathSafe: (p) => ({ ok: true, path: path.resolve(p), isDirectory: true }),
          };
        }
        if (key === 'registry') return { getActiveRegistry: async () => ({}) };
        if (key === 'scanner') return { scanHostHarnesses: async () => ({ harnesses: [] }), scanLeftoverArtifacts: () => [] };
        if (key === 'ecosystem') return { scanEcosystemAsync: async (opts) => { hexSeenCwds.push(opts.cwd); return { mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }; } };
        if (key === 'doctorWorker') return { runDoctorDiagnosticsAsync: async (opts) => { hexSeenCwds.push(opts.cwd); return { items: [], summary: { errors: 0, warnings: 0, info: 0 } }; } };
        throw new Error(`Unexpected module ${key}`);
      },
    },
  });
  await initServer(hexSrv);
  await hexSrv.handleMessage({ jsonrpc: '2.0', id: 54, method: 'tools/call', params: { name: 'hm_doctor', arguments: {} } });
  assert.equal(hexSeenCwds.length, 2);
  assert.ok(hexSeenCwds.every((c) => typeof c === 'string' && c.length > 0), 'Ordinary 24-hex checkout must not be forced into host-only mode');
});

test('#1026 PR #1032 review fixes: subrule matching, 300KiB session context, expiry revalidation, targetless recheck, and skill-budget coverage', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const wsDir = path.join(root, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });

  // 1. skill-budget, skill-eager-load, and skill-broken-reference require workspace cwd,
  //    skill-eager-load:startup-import is supported, and arch:x64-only requires desktop coverage
  for (const kind of ['skill-budget', 'skill-eager-load', 'skill-broken-reference', 'skill-eager-load:startup-import']) {
    assert.equal(checkRecheckDetectorCoverage({ kind, targetCwd: null }).covered, false, `${kind} requires workspace cwd`);
    assert.equal(checkRecheckDetectorCoverage({ kind, targetCwd: wsDir }).covered, true);
  }
  assert.equal(checkRecheckDetectorCoverage({ kind: 'arch:x64-only', diagnostics: { items: [] } }).covered, false);
  assert.equal(checkRecheckDetectorCoverage({ kind: 'arch:x64-only', diagnostics: { items: [], detectDesktopApps: true } }).covered, true);
  assert.equal(checkRecheckDetectorCoverage({ kind: 'arch:x64-only', harness: 'codex', primaryKey: 'arch:codex', diagnostics: { items: [] } }).covered, true, 'Harness arch:x64-only must not require desktop detector');
  assert.equal(
    checkRecheckDetectorCoverage({
      kind: 'skill-budget:monolithic-body',
      targetCwd: wsDir,
      diagnostics: { items: [{ key: 'skill-budget:scan-incomplete', kind: 'skill-budget' }] },
    }).covered,
    false,
    'Truncated skill scan must stay unverified for skill-budget subrule rechecks'
  );
  assert.equal(checkRecheckDetectorCoverage({ kind: 'instruction-hygiene:mdc-frontmatter', targetCwd: wsDir }).covered, false, 'Project-audit-only subrule must stay unverified on host diagnostics');
  assert.equal(checkRecheckDetectorCoverage({ kind: 'instruction-hygiene:mdc-frontmatter', targetCwd: wsDir, detectors: { projectAudit: true } }).covered, true);
  assert.equal(checkRecheckDetectorCoverage({ kind: 'config-syntax:escape', targetCwd: wsDir }).covered, false);
  assert.equal(checkRecheckDetectorCoverage({ kind: 'instruction-hygiene:nonexistent-subrule', targetCwd: wsDir }).covered, false);
  assert.equal(
    filterDoctorItemsForRecheck(
      [{ key: 'config-syntax:oversized:1', kind: 'config-syntax', ruleId: 'config-syntax:skipped', path: '/tmp/cfg.json' }],
      { kind: 'config-syntax:json' }
    ).length,
    0,
    'Canonical ruleId config-syntax:skipped must not re-infer config-syntax:json from filename'
  );
  assert.equal(
    filterDoctorItemsForRecheck(
      [{ key: 'instruction-hygiene:import-missing:/repo/CLAUDE.md:3:@missing.md', kind: 'instruction-hygiene', ruleId: 'instruction-hygiene:claude-import' }],
      { kind: 'instruction-hygiene:import-missing' }
    ).length,
    1,
    'Key-encoded subrule filter must still match when broader canonical ruleId is projected'
  );

  // 2. Canonical subrule filter matches findings whose subtype is encoded only in key
  const subSession = createTroubleshootSession({
    baseDir: path.join(root, 'sub-sess'),
    trigger: 'doctor-item',
    triggerScope: 'workspace',
    originCwd: wsDir,
    item: { key: 'instruction-hygiene:duplicate-paragraph:abc123', kind: 'instruction-hygiene', severity: 'warn', title: 'Duplicate paragraph', path: path.join(wsDir, 'CLAUDE.md') },
  });
  let currentNow = subSession.createdAt + 1000;
  const subSrv = createMcpServer({
    sessionDir: subSession.sessionDir,
    allowWrite: false,
    handlerDeps: {
      now: () => currentNow,
      loadConfig: () => ({ keepLatestOldBackup: true }),
      loadModule: async (key) => {
        if (key === 'ecosystemShared') return { isRemoteOrWslUncPath: () => false, resolveLocalPathSafe: (p) => ({ ok: true, path: path.resolve(p), isDirectory: true }) };
        if (key === 'registry') return { getActiveRegistry: async () => ({}) };
        if (key === 'scanner') return { scanHostHarnesses: async () => ({ harnesses: [] }), scanLeftoverArtifacts: () => [] };
        if (key === 'ecosystem') return { scanEcosystemAsync: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }) };
        if (key === 'doctorWorker') {
          return {
            runDoctorDiagnosticsAsync: async () => ({
              items: [{ key: 'instruction-hygiene:duplicate-paragraph:abc123', kind: 'instruction-hygiene', severity: 'warn', title: 'Duplicate paragraph' }],
              summary: { errors: 0, warnings: 1, info: 0 },
            }),
          };
        }
        throw new Error(`Unexpected module ${key}`);
      },
    },
  });
  await initServer(subSrv);
  const subRec = await subSrv.handleMessage({
    jsonrpc: '2.0',
    id: 60,
    method: 'tools/call',
    params: { name: 'hm_doctor_recheck', arguments: { kind: 'instruction-hygiene:duplicate-paragraph', notifyTui: false } },
  });
  assert.equal(subRec.result.structuredContent.ok, true);
  assert.equal(subRec.result.structuredContent.resolved, false, 'Subrule filter must match finding encoded only in key');
  assert.equal(subRec.result.structuredContent.remainingCount, 1);

  // 3. After 24h expiry, hm_doctor_recheck (even with notifyTui: false) and hm_session_report_fix must reject
  currentNow = subSession.expiresAt + 5000;
  const expRec = await subSrv.handleMessage({
    jsonrpc: '2.0',
    id: 61,
    method: 'tools/call',
    params: { name: 'hm_doctor_recheck', arguments: { kind: 'instruction-hygiene:duplicate-paragraph', notifyTui: false } },
  });
  assert.equal(expRec.result.isError, true, 'Expired session must be rejected by hm_doctor_recheck');
  assert.match(expRec.result.content[0].text, /expired/i);
  const expFix = await subSrv.handleMessage({
    jsonrpc: '2.0',
    id: 62,
    method: 'tools/call',
    params: { name: 'hm_session_report_fix', arguments: { summary: 'Too late fix' } },
  });
  assert.equal(expFix.result.isError, true, 'Expired session must be rejected by hm_session_report_fix');

  // 4. 300 KiB single output line survives hm_session_context response redaction, and Run/Text modal recheck without kind/harness stays unverified
  const longLine = `LINE_START_${'x'.repeat(300 * 1024)}_LINE_END`;
  const runSess = createTroubleshootSession({
    baseDir: path.join(root, 'run-sess'),
    trigger: 'run-modal',
    lines: [longLine],
  });
  let doctorCalled = 0;
  const runSrv = createMcpServer({
    sessionDir: runSess.sessionDir,
    allowWrite: false,
    handlerDeps: {
      loadConfig: () => ({ keepLatestOldBackup: true }),
      loadModule: async (key) => {
        if (key === 'registry') return { getActiveRegistry: async () => ({}) };
        if (key === 'scanner') return { scanHostHarnesses: async () => ({ harnesses: [] }), scanLeftoverArtifacts: () => [] };
        if (key === 'ecosystem') return { scanEcosystemAsync: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }) };
        if (key === 'doctorWorker') return { runDoctorDiagnosticsAsync: async () => { doctorCalled++; return { items: [], summary: { errors: 0, warnings: 0, info: 0 } }; } };
        throw new Error(`Unexpected module ${key}`);
      },
    },
  });
  await initServer(runSrv);
  const ctxRes = await runSrv.handleMessage({ jsonrpc: '2.0', id: 63, method: 'tools/call', params: { name: 'hm_session_context', arguments: {} } });
  const returnedLine = ctxRes.result.structuredContent.context.primary.lines[0];
  assert.ok(returnedLine.includes('LINE_START_') && returnedLine.includes('_LINE_END'), '300 KiB line must survive hm_session_context redaction');

  const noTargetRec = await runSrv.handleMessage({ jsonrpc: '2.0', id: 64, method: 'tools/call', params: { name: 'hm_doctor_recheck', arguments: {} } });
  assert.equal(noTargetRec.result.structuredContent.ok, false);
  assert.equal(noTargetRec.result.structuredContent.verified, false);
  assert.equal(noTargetRec.result.structuredContent.verifiedStatus, 'unverified');
  assert.equal(noTargetRec.result.structuredContent.notifiedTui, false);
  assert.equal(doctorCalled, 0, 'Targetless Run/Text modal recheck must not scan host or claim resolved');
});

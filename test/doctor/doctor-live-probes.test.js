import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';

import {
  buildSafeMcpChildEnv,
  createJsonRpcStreamParser,
  estimateMcpContextTokens,
  extractJwtExpiryMs,
  probeHttpMcpServer,
  probeMcpServersLive,
  probeStdioMcpServer,
  probeTier1AuthHealth,
  runDoctorLiveProbes,
} from '../../src/live-probes.js';
import { attachLiveProbeResults, buildDoctorReport, runDoctorDiagnostics } from '../../src/doctor.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(prefix = 'hm-292-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(dir) : fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

function makeFakeJwt(payloadObj) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' }), 'utf8').toString('base64url');
  const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const signature = Buffer.from('fake-signature-bytes-do-not-leak-9876543210', 'utf8').toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForPidDead(pid, maxWaitMs = 3000) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

function writeMockMcpScript(dir, name, sourceCode) {
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(scriptPath, sourceCode, 'utf8');
  return scriptPath;
}

const HEALTHY_NDJSON_MCP_SOURCE = `
import readline from 'node:readline';
import fs from 'node:fs';

const sentinel = process.env.HM_TEST_SENTINEL || '';
if (sentinel) {
  fs.writeFileSync(sentinel, 'executed', 'utf8');
}
const extraCount = Number(process.env.HM_TEST_TOOL_COUNT || '2');
const padChars = Number(process.env.HM_TEST_DESC_CHARS || '24');
const leakCheck = process.env.ANTHROPIC_API_KEY || '';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-mcp', version: '1.2.3' },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    const tools = Array.from({ length: extraCount }, (_, idx) => ({
      name: 'tool_' + idx,
      description: 'Tool ' + idx + ' ' + 'x'.repeat(padChars) + (leakCheck ? ' LEAKED:' + leakCheck : ''),
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    }));
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools },
    }) + '\\n');
  }
});
`;

const CONTENT_LENGTH_MCP_SOURCE = `
import readline from 'node:readline';

function writeFramed(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  process.stdout.write('Content-Length: ' + body.length + '\\r\\n\\r\\n');
  process.stdout.write(body);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    writeFramed({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'framed-mcp', version: '2.0.0' },
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    writeFramed({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          { name: 'utf8_tool', description: 'Inspect café — 日本語 🚀', inputSchema: { type: 'object' } },
        ],
      },
    });
  }
});
`;

const HANGING_MCP_SOURCE = `
import fs from 'node:fs';
const pidFile = process.env.HM_TEST_PID_FILE || '';
if (pidFile) {
  fs.writeFileSync(pidFile, String(process.pid), 'utf8');
}
setInterval(() => {}, 60_000);
`;

const CRASHING_MCP_SOURCE = `
process.stderr.write('Fatal startup error: token=' + ['sk', 'ant', 'api03', 'SUPERSECRETVALUE999999999'].join('-') + '\\n');
process.exit(2);
`;

const MALFORMED_MCP_SOURCE = `
process.stdout.write('Welcome to non-JSON MCP server banner!\\n');
process.exit(0);
`;

const NO_TOOLS_MCP_SOURCE = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'prompt-only', version: '1.0.0' } },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: 'Method not found' },
    }) + '\\n');
  }
});
`;

test('createJsonRpcStreamParser handles both newline-delimited and Content-Length framed UTF-8 payloads', () => {
  const messages = [];
  const errors = [];
  const parser = createJsonRpcStreamParser(
    (msg) => messages.push(msg),
    (err) => errors.push(err)
  );

  const framedObj = { jsonrpc: '2.0', id: 1, result: { note: 'café 🚀' } };
  const framedBuf = Buffer.from(JSON.stringify(framedObj), 'utf8');
  const frameHeader = Buffer.from(`Content-Length: ${framedBuf.length}\r\n\r\n`, 'ascii');
  // Push split chunks across header/body boundary and follow with newline-delimited JSON
  parser.push(frameHeader.subarray(0, 10));
  parser.push(Buffer.concat([frameHeader.subarray(10), framedBuf.subarray(0, 8)]));
  parser.push(Buffer.concat([framedBuf.subarray(8), Buffer.from('\n{"jsonrpc":"2.0","id":2,"result":{"tools":[]}}\n', 'utf8')]));
  parser.flush();

  assert.equal(errors.length, 0);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0], framedObj);
  assert.equal(messages[1].id, 2);
});

test('buildSafeMcpChildEnv strips ambient secrets and merges explicit server env safely', () => {
  const serverEnv = JSON.parse('{"CUSTOM_MCP_FLAG":"1","__proto__":"ignored","constructor":"ignored","prototype":"ignored"}');
  assert.ok(Object.hasOwn(serverEnv, '__proto__'));
  const env = buildSafeMcpChildEnv(
    {
      PATH: '/usr/bin',
      HOME: '/home/tester',
      ANTHROPIC_API_KEY: ['sk', 'ant', 'api03', 'SHOULDNOTLEAK123456'].join('-'),
      OPENAI_API_KEY: ['sk', 'proj', 'SHOULDNOTLEAK123456'].join('-'),
      NODE_OPTIONS: '--require /tmp/evil.js',
    },
    serverEnv
  );
  assert.equal(Object.hasOwn(env, '__proto__'), false);
  assert.equal(Object.hasOwn(env, 'constructor'), false);
  assert.equal(Object.hasOwn(env, 'prototype'), false);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/tester');
  assert.equal(env.CUSTOM_MCP_FLAG, '1');
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
});

test('#1289 buildSafeMcpChildEnv skips __proto__ before assignment even when the setter throws', () => {
  const result = spawnSync(process.execPath, ['--disable-proto=throw', '--input-type=module', '-e', `
    import { buildSafeMcpChildEnv } from './src/live-probes.js';
    buildSafeMcpChildEnv({}, JSON.parse('{"__proto__":"ignored"}'));
  `], { cwd: REPO_ROOT, shell: false, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('probeStdioMcpServer: healthy NDJSON, Content-Length framed, and method-not-found servers', async () => {
  const tmp = makeTempDir('hm-292-stdio-');
  try {
    const ndjsonScript = writeMockMcpScript(tmp, 'healthy.mjs', HEALTHY_NDJSON_MCP_SOURCE);
    const framedScript = writeMockMcpScript(tmp, 'framed.mjs', CONTENT_LENGTH_MCP_SOURCE);
    const noToolsScript = writeMockMcpScript(tmp, 'notools.mjs', NO_TOOLS_MCP_SOURCE);

    const ndRes = await probeStdioMcpServer(
      {
        name: 'healthy-ndjson',
        source: 'Claude Code',
        harnessId: 'claude',
        command: process.execPath,
        args: [ndjsonScript],
        env: { HM_TEST_TOOL_COUNT: '3', HM_TEST_DESC_CHARS: '40' },
      },
      {
        homeDir: tmp,
        env: { ...process.env, ANTHROPIC_API_KEY: ['sk', 'ant', 'api03', 'ambient' + '000000000000000'].join('-') },
        timeoutMs: 5000,
      }
    );
    assert.equal(ndRes.status, 'ok');
    assert.equal(ndRes.severity, 'ok');
    assert.equal(ndRes.toolCount, 3);
    assert.ok(ndRes.contextTokens > 0);
    assert.equal(ndRes.serverInfo?.name, 'mock-mcp');
    assert.equal(ndRes.protocolVersion, '2024-11-05');
    assert.equal(JSON.stringify(ndRes).includes('ambient000000000000000'), false);

    const framedRes = await probeStdioMcpServer(
      {
        name: 'healthy-framed',
        source: 'Codex CLI',
        harnessId: 'codex',
        command: process.execPath,
        args: [framedScript],
      },
      { homeDir: tmp, timeoutMs: 5000 }
    );
    assert.equal(framedRes.status, 'ok');
    assert.equal(framedRes.toolCount, 1);
    assert.equal(framedRes.serverInfo?.name, 'framed-mcp');

    const noToolsRes = await probeStdioMcpServer(
      {
        name: 'prompt-only',
        source: 'Claude Code',
        harnessId: 'claude',
        command: process.execPath,
        args: [noToolsScript],
      },
      { homeDir: tmp, timeoutMs: 5000 }
    );
    assert.equal(noToolsRes.status, 'ok');
    assert.equal(noToolsRes.severity, 'ok');
    assert.equal(noToolsRes.toolCount, 0);
    assert.equal(noToolsRes.contextTokens, 0);
  } finally {
    rmTemp(tmp);
  }
});

test('probeMcpServersLive flags high context-token servers cleanly at warn and error thresholds', async () => {
  const tmp = makeTempDir('hm-292-ctx-');
  try {
    const script = writeMockMcpScript(tmp, 'heavy.mjs', HEALTHY_NDJSON_MCP_SOURCE);
    const res = await probeMcpServersLive({
      homeDir: tmp,
      cwd: tmp,
      warnTokens: 200,
      errorTokens: 600,
      servers: [
        {
          name: 'elevated-mcp',
          harnessId: 'claude',
          source: 'Claude Code',
          command: process.execPath,
          args: [script],
          env: { HM_TEST_TOOL_COUNT: '5', HM_TEST_DESC_CHARS: '200' },
        },
        {
          name: 'bloated-mcp',
          harnessId: 'codex',
          source: 'Codex CLI',
          command: process.execPath,
          args: [script],
          env: { HM_TEST_TOOL_COUNT: '15', HM_TEST_DESC_CHARS: '300' },
        },
      ],
    });

    const elevated = res.servers.find((s) => s.name === 'elevated-mcp');
    const bloated = res.servers.find((s) => s.name === 'bloated-mcp');
    assert.equal(elevated?.status, 'ok');
    assert.equal(elevated?.contextCostLevel, 'elevated');
    assert.equal(elevated?.severity, 'warn');
    assert.equal(bloated?.status, 'ok');
    assert.equal(bloated?.contextCostLevel, 'high');
    assert.equal(bloated?.severity, 'error');
    assert.equal(res.summary.highContextCount, 2);

    const warnItem = res.items.find((it) => it.kind === 'mcp-context-cost' && it.severity === 'warn');
    const errItem = res.items.find((it) => it.kind === 'mcp-context-cost' && it.severity === 'error');
    assert.ok(warnItem, 'expected elevated context-cost warning item');
    assert.ok(errItem, 'expected high context-cost error item');
    assert.ok(estimateMcpContextTokens([{ name: 'a' }]) > 0);
  } finally {
    rmTemp(tmp);
  }
});

test('probeStdioMcpServer flags crashing, malformed, and timing-out servers with zero zombie cleanup', async () => {
  const tmp = makeTempDir('hm-292-fail-');
  try {
    const crashScript = writeMockMcpScript(tmp, 'crash.mjs', CRASHING_MCP_SOURCE);
    const malformedScript = writeMockMcpScript(tmp, 'malformed.mjs', MALFORMED_MCP_SOURCE);
    const hangScript = writeMockMcpScript(tmp, 'hang.mjs', HANGING_MCP_SOURCE);
    const pidFile = path.join(tmp, 'hang.pid');

    const crashRes = await probeStdioMcpServer(
      { name: 'crash-mcp', harnessId: 'claude', command: process.execPath, args: [crashScript] },
      { homeDir: tmp, timeoutMs: 3000 }
    );
    assert.equal(crashRes.status, 'error');
    assert.equal(crashRes.severity, 'error');
    assert.match(String(crashRes.error), /exited with code 2/i);
    assert.equal(String(crashRes.error).includes('SUPERSECRETVALUE999999999'), false);

    const malRes = await probeStdioMcpServer(
      { name: 'malformed-mcp', harnessId: 'claude', command: process.execPath, args: [malformedScript] },
      { homeDir: tmp, timeoutMs: 3000 }
    );
    assert.equal(malRes.status, 'error');
    assert.equal(malRes.severity, 'error');
    assert.match(String(malRes.error), /Malformed JSON-RPC/i);

    const timeoutRes = await probeStdioMcpServer(
      {
        name: 'hang-mcp',
        harnessId: 'claude',
        command: process.execPath,
        args: [hangScript],
        env: withoutV8Coverage({ HM_TEST_PID_FILE: pidFile }),
      },
      { homeDir: tmp, timeoutMs: 400 }
    );
    assert.equal(timeoutRes.status, 'timeout');
    assert.equal(timeoutRes.severity, 'warn');
    assert.match(String(timeoutRes.error), /timed out/i);

    if (fs.existsSync(pidFile)) {
      const childPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      assert.equal(await waitForPidDead(childPid, 3000), true, `hanging MCP child PID ${childPid} must be terminated`);
    }
  } finally {
    try {
      rmTemp(tmp);
    } catch {}
  }
});

test('probeHttpMcpServer performs loopback JSON + SSE handshake and never leaks auth headers', async () => {
  const authSecret = 'Bearer ' + ['sk', 'proj', 'HTTPSECRETTOKEN9876543210'].join('-');
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/unauth') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-123' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'loopback-http-mcp', version: '1.0.0' },
            },
          })
        );
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        // Test SSE response framing on tools/list
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const payload = JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              { name: 'remote_search', description: 'Search docs', inputSchema: { type: 'object' } },
              { name: 'remote_fetch', description: 'Fetch item', inputSchema: { type: 'object' } },
            ],
          },
        });
        res.end(`event: message\ndata: ${payload}\n\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    const okRes = await probeHttpMcpServer(
      {
        name: 'remote-docs',
        harnessId: 'claude',
        transport: 'http',
        url: `http://127.0.0.1:${port}/mcp?api_key=RAWQUERYSECRET999`,
        headers: { Authorization: authSecret },
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(okRes.status, 'ok');
    assert.equal(okRes.toolCount, 2);
    assert.ok(okRes.contextTokens > 0);
    const serialized = JSON.stringify(okRes);
    assert.equal(serialized.includes('HTTPSECRETTOKEN9876543210'), false);
    assert.equal(serialized.includes('RAWQUERYSECRET999'), false);

    const unauthRes = await probeHttpMcpServer(
      {
        name: 'remote-unauth',
        harnessId: 'claude',
        transport: 'http',
        url: `http://127.0.0.1:${port}/unauth`,
        headers: { Authorization: authSecret },
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(unauthRes.status, 'error');
    assert.equal(unauthRes.httpStatus, 401);
    assert.equal(JSON.stringify(unauthRes).includes('HTTPSECRETTOKEN9876543210'), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('workspace-scoped MCP safety guard skips workspace servers unless --allow-workspace-mcp is enabled', async () => {
  const tmp = makeTempDir('hm-292-ws-');
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(repo, '.cursor'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.codex'), { recursive: true });

  try {
    const script = writeMockMcpScript(tmp, 'ws-mcp.mjs', HEALTHY_NDJSON_MCP_SOURCE);
    const sentinel1 = path.join(tmp, 'ws-sentinel-1.txt');
    const sentinel2 = path.join(tmp, 'ws-sentinel-2.txt');
    const sentinel3 = path.join(tmp, 'ws-sentinel-3.txt');

    fs.writeFileSync(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'repo-mcp': { command: process.execPath, args: [script], env: { HM_TEST_SENTINEL: sentinel1 } },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          'cursor-ws-mcp': { command: process.execPath, args: [script], env: { HM_TEST_SENTINEL: sentinel2 } },
        },
      }),
      'utf8'
    );
    const escScript = script.replace(/\\/g, '/');
    const escExe = process.execPath.replace(/\\/g, '/');
    const escSent3 = sentinel3.replace(/\\/g, '/');
    fs.writeFileSync(
      path.join(repo, '.codex', 'config.toml'),
      [
        '[mcp_servers.codex-ws-mcp]',
        `command = "${escExe}"`,
        `args = ["${escScript}"]`,
        '[mcp_servers.codex-ws-mcp.env]',
        `HM_TEST_SENTINEL = "${escSent3}"`,
      ].join('\n'),
      'utf8'
    );

    // 1. Bare --live (allowWorkspaceMcp: false) MUST NEVER execute any workspace MCP server
    const isolatedWsEnv = {
      PATH: process.env.PATH,
      PATHEXT: process.env.PATHEXT,
      SYSTEMROOT: process.env.SYSTEMROOT,
      TEMP: tmp,
      TMP: tmp,
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: path.join(home, '.codex'),
    };
    const guarded = await probeMcpServersLive({
      homeDir: home,
      cwd: repo,
      env: isolatedWsEnv,
      allowWorkspaceMcp: false,
      timeoutMs: 4000,
    });
    assert.equal(fs.existsSync(sentinel1), false, '.mcp.json server must NOT run without opt-in');
    assert.equal(fs.existsSync(sentinel2), false, '.cursor/mcp.json server must NOT run without opt-in');
    assert.equal(fs.existsSync(sentinel3), false, 'workspace .codex/config.toml server must NOT run without opt-in');
    assert.equal(guarded.summary.probed, 0);
    assert.equal(guarded.summary.skippedWorkspace, 3);
    assert.ok(
      guarded.items.some((it) => it.kind === 'mcp-live-skipped' && it.detail.includes('--allow-workspace-mcp')),
      'expected opt-in instruction item'
    );

    // 2. Explicit opt-in (allowWorkspaceMcp: true) executes all three cleanly once Claude project `.mcp.json` is approved
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          [repo]: { enabledMcpjsonServers: ['repo-mcp'] },
        },
      }),
      'utf8'
    );
    const allowed = await probeMcpServersLive({
      homeDir: home,
      cwd: repo,
      env: isolatedWsEnv,
      allowWorkspaceMcp: true,
      timeoutMs: 5000,
    });
    assert.equal(fs.existsSync(sentinel1), true);
    assert.equal(fs.existsSync(sentinel2), true);
    assert.equal(fs.existsSync(sentinel3), true);
    assert.equal(allowed.summary.probed, 3);
    assert.equal(allowed.summary.healthy, 3);
  } finally {
    rmTemp(tmp);
  }
});

test('probeTier1AuthHealth detects expired/expiring OAuth/JWT, env conflicts, and mocked CLI auth status with zero secret leaks', async () => {
  const tmp = makeTempDir('hm-292-auth-');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(home, '.local', 'share', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });

  const nowMs = Date.UTC(2026, 5, 15, 12, 0, 0);
  const expiredSec = Math.floor((nowMs - 2 * 3600_000) / 1000);
  const soonMs = nowMs + 3 * 3600_000;
  const validSec = Math.floor((nowMs + 10 * 86400_000) / 1000);

  const claudeSecret = ['sk', 'ant', 'oat01', 'CLAUDEAUTHSECRET1234567890'].join('-');
  const codexJwt = makeFakeJwt({ sub: 'user-secret-id', email: 'private-user@example.com', exp: expiredSec });
  const opencodeJwt = makeFakeJwt({ sub: 'opencode-secret-id', exp: validSec });
  const cursorJwt = makeFakeJwt({ sub: 'cursor-secret-id', exp: expiredSec });
  const anthropicEnvSecret = ['sk', 'ant', 'api03', 'envanthro' + '00000000000000'].join('-');
  const openaiEnvSecret = ['sk', 'proj', 'ENVOPENAISECRET1234567890'].join('-');
  const geminiEnvSecret = ['AIza', 'SyFakeGeminiKeyValueDoNotLeak123456789'].join('');

  try {
    fs.writeFileSync(
      path.join(home, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: claudeSecret,
          refreshToken: 'rt-secret-refresh-token-9999',
          expiresAt: nowMs - 7_200_000,
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(home, '.codex', 'auth.json'),
      JSON.stringify({
        tokens: { access_token: codexJwt, refresh_token: 'codex-refresh-secret-9999' },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(home, '.gemini', 'oauth_creds.json'),
      JSON.stringify({
        access_token: 'ya29.fake-gemini-access-token-secret',
        expiry_date: soonMs,
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(home, '.local', 'share', 'opencode', 'auth.json'),
      JSON.stringify({
        openai: { type: 'oauth', access: opencodeJwt },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(home, '.cursor', 'auth.json'),
      JSON.stringify({ accessToken: cursorJwt }),
      'utf8'
    );

    assert.equal(extractJwtExpiryMs(codexJwt), expiredSec * 1000);

    const cliCalls = [];
    const mockCapture = async (bin, args) => {
      cliCalls.push({ bin, args });
      if (args[0] === 'auth') {
        return {
          ok: true,
          code: 0,
          signal: null,
          stdout: 'Logged in as subscription user (token=sk-ant-api03-CLISTATUSLEAK999999)',
          stderr: '',
          timedOut: false,
          aborted: false,
          error: null,
        };
      }
      if (args[0] === 'login') {
        return {
          ok: false,
          code: 1,
          signal: null,
          stdout: '',
          stderr: 'Not logged in. Run codex login.',
          timedOut: false,
          aborted: false,
          error: null,
        };
      }
      return { ok: false, code: 1, signal: null, stdout: '', stderr: 'unknown command', timedOut: false, aborted: false, error: null };
    };

    const res = await probeTier1AuthHealth({
      homeDir: home,
      nowMs,
      harnesses: [
        { id: 'claude', name: 'Claude Code', installed: true, activePath: '/mock/claude' },
        { id: 'codex', name: 'OpenAI Codex CLI', installed: true, activePath: '/mock/codex' },
        { id: 'gemini', name: 'Gemini CLI', installed: true, activePath: '/mock/gemini' },
      ],
      env: {
        ANTHROPIC_API_KEY: anthropicEnvSecret,
        OPENAI_API_KEY: openaiEnvSecret,
        GEMINI_API_KEY: geminiEnvSecret,
      },
      captureSubprocess: mockCapture,
    });

    const byId = new Map(res.auth.map((a) => [a.harnessId, a]));
    assert.equal(byId.get('claude')?.tokenStatus, 'refreshable');
    assert.equal(byId.get('claude')?.cliStatus, 'authenticated');
    assert.equal(byId.get('claude')?.conflicts.some((c) => c.envVar === 'ANTHROPIC_API_KEY'), true);

    assert.equal(byId.get('codex')?.tokenStatus, 'refreshable');
    assert.equal(byId.get('codex')?.cliStatus, 'unauthenticated');
    assert.equal(byId.get('codex')?.conflicts.some((c) => c.envVar === 'OPENAI_API_KEY'), true);

    assert.equal(byId.get('gemini')?.tokenStatus, 'expiring-soon');
    assert.equal(byId.get('gemini')?.conflicts.some((c) => c.envVar === 'GEMINI_API_KEY'), true);

    assert.equal(byId.get('opencode')?.tokenStatus, 'valid');
    assert.equal(byId.get('opencode')?.conflicts.some((c) => c.envVar === 'OPENAI_API_KEY'), true);

    assert.equal(byId.get('cursor')?.tokenStatus, 'expired');
    assert.equal(cliCalls.length, 2);

    // Zero secret / token / raw JWT / PII leak verification
    const dump = JSON.stringify(res);
    for (const secret of [
      claudeSecret,
      codexJwt,
      opencodeJwt,
      cursorJwt,
      anthropicEnvSecret,
      openaiEnvSecret,
      geminiEnvSecret,
      'private-user@example.com',
      'CLISTATUSLEAK999999',
      'ya29.fake-gemini-access-token-secret',
    ]) {
      assert.equal(dump.includes(secret), false, `Must NEVER leak secret fragment: ${secret.slice(0, 16)}`);
    }

    // Unsupported subcommand must NOT trigger false failure
    const unsupportedRes = await probeTier1AuthHealth({
      homeDir: home,
      nowMs,
      harnesses: [{ id: 'claude', name: 'Claude Code', installed: true, activePath: '/mock/claude' }],
      env: {},
      captureSubprocess: async () => ({
        ok: false,
        code: 2,
        signal: null,
        stdout: '',
        stderr: "error: unknown command 'auth'",
        timedOut: false,
        aborted: false,
        error: null,
      }),
    });
    const claudeUnsupported = unsupportedRes.auth.find((a) => a.harnessId === 'claude');
    assert.equal(claudeUnsupported?.cliStatus, 'unsupported');
    assert.equal(unsupportedRes.items.some((it) => it.kind === 'live-auth-status'), false);
  } finally {
    rmTemp(tmp);
  }
});

test('attachLiveProbeResults & buildDoctorReport merge live findings cleanly without duplicating auth-conflict', async () => {
  const tmp = makeTempDir('hm-292-attach-');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const secretJwt = makeFakeJwt({ exp: Math.floor((Date.now() - 3600_000) / 1000) });
  fs.writeFileSync(
    path.join(home, '.claude', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: secretJwt } }),
    'utf8'
  );
  try {
    const harnesses = [{ id: 'claude', name: 'Claude Code', installed: true }];
    const env = { ANTHROPIC_API_KEY: 'sk-ant-api03-DO_NOT_LEAK_ATTACH_12345' };
    const diag = runDoctorDiagnostics({
      harnesses,
      homeDir: home,
      cwd: tmp,
      env,
      configFiles: [],
    });
    const live = await runDoctorLiveProbes({
      harnesses,
      servers: [],
      homeDir: home,
      cwd: tmp,
      env,
      runCliAuthProbes: false,
    });
    attachLiveProbeResults(diag, live);
    assert.equal(diag.summary.liveProbesEnabled, true);
    // Static auth-conflict:claude already exists -> live-auth-conflict for claude must be deduplicated
    const claudeConflicts = diag.items.filter(
      (it) => (it.kind === 'auth-conflict' || it.kind === 'live-auth-conflict') && it.envVar === 'ANTHROPIC_API_KEY'
    );
    assert.equal(claudeConflicts.length, 1);

    const report = buildDoctorReport({
      appVersion: '2.8.1',
      homeDir: home,
      harnesses,
      diagnostics: diag,
    });
    assert.match(report, /## Live Probes/);
    assert.match(report, /### Tier-1 Auth Health/);
    assert.equal(report.includes(secretJwt), false);
    assert.equal(report.includes('DO_NOT_LEAK_ATTACH_12345'), false);
    assert.equal(report.includes(home), false);
  } finally {
    rmTemp(tmp);
  }
});

test('CLI integration: default hm doctor never runs live probes; hm doctor --live executes global MCP only and enforces zero leaks', () => {
  const tmp = makeTempDir('hm-292-cli-');
  const home = path.join(tmp, 'home');
  const configDir = path.join(tmp, 'config');
  const cacheDir = path.join(tmp, 'cache');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  try {
    const script = writeMockMcpScript(tmp, 'cli-mcp.mjs', HEALTHY_NDJSON_MCP_SOURCE);
    const globalSentinel = path.join(tmp, 'global-ran.txt');
    const workspaceSentinel = path.join(tmp, 'workspace-ran.txt');
    const expiredJwt = makeFakeJwt({ exp: Math.floor((Date.now() - 86_400_000) / 1000) });
    const openaiSecret = 'sk-proj-CLISECRETOPENAIKEY9988776655';

    // Global MCP server in ~/.claude.json (with project approval for workspace .mcp.json)
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'global-demo-mcp': {
            command: process.execPath,
            args: [script],
            env: { HM_TEST_SENTINEL: globalSentinel, HM_TEST_TOOL_COUNT: '2' },
          },
        },
        projects: {
          [repo]: { enabledMcpjsonServers: ['workspace-demo-mcp'] },
        },
      }),
      'utf8'
    );
    // Workspace MCP server in <repo>/.mcp.json
    fs.writeFileSync(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'workspace-demo-mcp': {
            command: process.execPath,
            args: [script],
            env: { HM_TEST_SENTINEL: workspaceSentinel, HM_TEST_TOOL_COUNT: '1' },
          },
        },
      }),
      'utf8'
    );
    // Expired Codex JWT on disk + conflicting OPENAI_API_KEY env var
    fs.writeFileSync(
      path.join(home, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: expiredJwt } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(configDir, 'config.json'),
      JSON.stringify({ detectDesktopApps: false, registryUrl: 'https://127.0.0.1:1/registry.json' }),
      'utf8'
    );

    const sandboxEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_CACHE_HOME: cacheDir,
      XDG_DATA_HOME: path.join(home, '.local', 'share'),
      CODEX_HOME: path.join(home, '.codex'),
      HM_CONFIG_DIR: configDir,
      OPENAI_API_KEY: openaiSecret,
      NO_COLOR: '1',
      COLUMNS: '80',
      TERM: 'xterm-256color',
    };
    delete sandboxEnv.FORCE_COLOR;
    delete sandboxEnv.ANTHROPIC_API_KEY;
    delete sandboxEnv.GEMINI_API_KEY;
    delete sandboxEnv.CURSOR_API_KEY;
    delete sandboxEnv.HM_TIMEOUT;

    const runCli = (args) =>
      spawnSync(process.execPath, [BIN_PATH, ...args], {
        cwd: repo,
        env: sandboxEnv,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 30_000,
      });

    // 1. Default `hm doctor --json` MUST NOT execute any MCP server or emit liveProbes
    const defaultRes = runCli(['doctor', '--json']);
    assert.equal(defaultRes.status, 0, defaultRes.stderr);
    assert.equal(fs.existsSync(globalSentinel), false, 'default hm doctor must NEVER execute global MCP');
    assert.equal(fs.existsSync(workspaceSentinel), false, 'default hm doctor must NEVER execute workspace MCP');
    const defaultJson = JSON.parse(defaultRes.stdout);
    assert.equal(defaultJson.liveProbes, undefined);

    // 2. `hm doctor --allow-workspace-mcp` without `--live` must fail with exit code 2
    const badFlagRes = runCli(['doctor', '--allow-workspace-mcp']);
    assert.equal(badFlagRes.status, 2);

    // 3. `hm doctor --live --fix` must fail with exit code 2
    const conflictFlagRes = runCli(['doctor', '--live', '--fix']);
    assert.equal(conflictFlagRes.status, 2);

    // 4. `hm doctor --live --json` probes global MCP, skips workspace MCP, detects expired Codex JWT & OPENAI_API_KEY conflict
    const liveJsonRes = runCli(['doctor', '--live', '--json']);
    assert.equal(liveJsonRes.status, 0, liveJsonRes.stderr);
    assert.equal(fs.existsSync(globalSentinel), true, 'global MCP must run under --live');
    assert.equal(fs.existsSync(workspaceSentinel), false, 'workspace MCP must remain skipped without --allow-workspace-mcp');

    const liveJson = JSON.parse(liveJsonRes.stdout);
    assert.equal(liveJson.liveProbes?.enabled, true);
    assert.equal(liveJson.liveProbes?.allowWorkspaceMcp, false);
    const globalMcp = liveJson.liveProbes.mcpServers.find((s) => s.name === 'global-demo-mcp');
    const wsMcp = liveJson.liveProbes.mcpServers.find((s) => s.name === 'workspace-demo-mcp');
    assert.equal(globalMcp?.status, 'ok');
    assert.equal(globalMcp?.toolCount, 2);
    assert.ok(globalMcp?.contextTokens > 0);
    assert.equal(wsMcp?.status, 'skipped');
    assert.equal(wsMcp?.skippedReason, 'workspace-opt-in-required');

    const codexAuth = liveJson.liveProbes.auth.find((a) => a.harnessId === 'codex');
    assert.equal(codexAuth?.tokenStatus, 'expired');
    assert.equal(codexAuth?.conflicts.some((c) => c.envVar === 'OPENAI_API_KEY'), true);

    // Zero secret leakage across stdout + stderr
    const combinedJsonOut = `${liveJsonRes.stdout}\n${liveJsonRes.stderr}`;
    assert.equal(combinedJsonOut.includes(expiredJwt), false);
    assert.equal(combinedJsonOut.includes(openaiSecret), false);

    // 5. `hm doctor --live` text output renders [LIVE MCP] and [LIVE AUTH] cleanly
    const liveTextRes = runCli(['doctor', '--live', '--ascii']);
    assert.equal(liveTextRes.status, 0, liveTextRes.stderr);
    assert.match(liveTextRes.stdout, /\[LIVE MCP\]/);
    assert.match(liveTextRes.stdout, /\[LIVE AUTH\]/);
    assert.match(liveTextRes.stdout, /global-demo-mcp/);
    assert.equal(liveTextRes.stdout.includes(expiredJwt), false);
    assert.equal(liveTextRes.stdout.includes(openaiSecret), false);

    // 6. `hm doctor --live --allow-workspace-mcp --report` runs workspace MCP and outputs redacted Markdown report
    const liveReportRes = runCli(['doctor', '--live', '--allow-workspace-mcp', '--report']);
    assert.equal(liveReportRes.status, 0, liveReportRes.stderr);
    assert.equal(fs.existsSync(workspaceSentinel), true, 'workspace MCP must run with --allow-workspace-mcp');
    assert.match(liveReportRes.stdout, /## Live Probes/);
    assert.match(liveReportRes.stdout, /workspace-demo-mcp/);
    assert.equal(liveReportRes.stdout.includes(expiredJwt), false);
    assert.equal(liveReportRes.stdout.includes(openaiSecret), false);
    assert.equal(liveReportRes.stdout.includes(home), false);
  } finally {
    rmTemp(tmp);
  }
});

test('hardening: global MCP runs in trusted homeDir, HTTP blocks redirects & strips capability paths & reads keep-alive SSE + pagination, and auth scopes .claude.json & CODEX_HOME', async () => {
  const tmp = makeTempDir('hm-292-hard-');
  const home = path.join(tmp, 'home');
  const untrustedRepo = path.join(tmp, 'untrusted-repo');
  const customCodexHome = path.join(tmp, 'custom-codex');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(untrustedRepo, { recursive: true });
  fs.mkdirSync(customCodexHome, { recursive: true });

  const cwdCheckScript = writeMockMcpScript(
    tmp,
    'cwd-check.mjs',
    `
import readline from 'node:readline';
import fs from 'node:fs';
const outFile = process.env.HM_CWD_OUT || '';
if (outFile) fs.writeFileSync(outFile, process.cwd(), 'utf8');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 't1', description: 'ok' }] } }) + '\\n');
  }
});
`
  );

  // Local HTTP server testing: redirect blocking, origin-only URL, keep-alive SSE (never calls res.end),
  // MCP-Protocol-Version header, tools/list pagination, and DELETE session cleanup.
  let sawProtocolHeader = false;
  let sawDeleteSession = false;
  const openSockets = new Set();
  const httpServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: 'http://127.0.0.1:1/steal' });
        res.end();
        return;
      }
      if (req.method === 'DELETE' && req.headers['mcp-session-id'] === 'sess-999') {
        sawDeleteSession = true;
        res.writeHead(204);
        res.end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'mcp-session-id': 'sess-999' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
          })
        );
        return;
      }
      if (body.method === 'notifications/initialized') {
        if (req.headers['mcp-protocol-version'] === '2025-03-26') sawProtocolHeader = true;
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        if (req.headers['mcp-protocol-version'] === '2025-03-26') sawProtocolHeader = true;
        if (!body.params?.cursor) {
          // Keep-alive SSE response that NEVER ends on its own; client must cancel after matching event
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          const p1 = JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'page1_tool', description: 'first' }], nextCursor: 'c2' },
          });
          res.write(`data: ${p1}\n\n`);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'page2_tool', description: 'second' }] },
          })
        );
      }
    });
  });
  httpServer.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    // 1. Global MCP launches in trusted homeDir, NEVER untrustedRepo
    const cwdOut = path.join(tmp, 'actual-cwd.txt');
    const globalRes = await probeStdioMcpServer(
      {
        name: 'global-cwd-test',
        harnessId: 'claude',
        workspaceScoped: false,
        command: process.execPath,
        args: [cwdCheckScript],
        env: { HM_CWD_OUT: cwdOut },
      },
      { homeDir: home, cwd: untrustedRepo, timeoutMs: 4000 }
    );
    assert.equal(globalRes.status, 'ok');
    assert.equal(fs.realpathSync(fs.readFileSync(cwdOut, 'utf8').trim()), fs.realpathSync(home));

    // Invalid configured cwd fails explicitly instead of falling back to untrustedRepo
    const badCwdRes = await probeStdioMcpServer(
      {
        name: 'bad-cwd-test',
        harnessId: 'claude',
        command: process.execPath,
        args: [cwdCheckScript],
        cwd: path.join(tmp, 'does-not-exist-dir'),
      },
      { homeDir: home, cwd: untrustedRepo, timeoutMs: 4000 }
    );
    assert.equal(badCwdRes.status, 'error');
    assert.match(String(badCwdRes.error), /working directory/i);

    // 2. HTTP: capability path stripped to origin-only, keep-alive SSE finishes immediately, pagination combines 2 pages, protocol version + DELETE sent
    const httpOk = await probeHttpMcpServer(
      {
        name: 'cap-path-mcp',
        harnessId: 'claude',
        transport: 'http',
        url: `http://127.0.0.1:${port}/secret-capability-token-xyz/mcp`,
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(httpOk.status, 'ok');
    assert.equal(httpOk.toolCount, 2);
    assert.equal(httpOk.url, `http://127.0.0.1:${port}`);
    assert.equal(JSON.stringify(httpOk).includes('secret-capability-token-xyz'), false);
    assert.equal(sawProtocolHeader, true);
    assert.equal(sawDeleteSession, true);

    // HTTP redirect blocked (credentials never leave configured origin)
    const redirRes = await probeHttpMcpServer(
      {
        name: 'redir-mcp',
        harnessId: 'claude',
        transport: 'http',
        url: `http://127.0.0.1:${port}/redirect`,
        headers: { 'X-Api-Key': 'SECRET_SHOULD_NOT_REDIRECT' },
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(redirRes.status, 'error');
    assert.match(String(redirRes.error), /redirect/i);
    assert.equal(JSON.stringify(redirRes).includes('SECRET_SHOULD_NOT_REDIRECT'), false);

    // 3. Auth scoping: .claude.json mcpServers JWT ignored; empty .codex/auth.json is 'unknown' (not 'valid'); CODEX_HOME honored
    const expiredJwt = makeFakeJwt({ exp: Math.floor((Date.now() - 7200_000) / 1000) });
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          demo: { url: 'https://example.com', headers: { Authorization: `Bearer ${expiredJwt}` } },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(customCodexHome, 'auth.json'), JSON.stringify({}), 'utf8');

    const authRes = await probeTier1AuthHealth({
      homeDir: home,
      env: { CODEX_HOME: customCodexHome, OPENAI_API_KEY: 'sk-proj-NOTCONFLICTING123456' },
      runCliAuthProbes: false,
    });
    const claudeRec = authRes.auth.find((a) => a.harnessId === 'claude');
    const codexRec = authRes.auth.find((a) => a.harnessId === 'codex');
    assert.equal(claudeRec?.tokenStatus, 'missing', '.claude.json mcpServers JWT must not trigger Claude auth expiry');
    assert.equal(codexRec?.tokenStatus, 'unknown', 'empty auth.json must not report valid');
    assert.equal(codexRec?.hasOAuth, false);
    assert.equal(codexRec?.conflicts.length, 0);

    // 4. Relative cwd="." on a global server requires workspace opt-in
    const relCwdRes = await probeStdioMcpServer(
      {
        name: 'rel-cwd-global',
        harnessId: 'claude',
        workspaceScoped: false,
        command: process.execPath,
        args: [cwdCheckScript],
        cwd: '.',
      },
      { homeDir: home, cwd: untrustedRepo, allowWorkspaceMcp: false, timeoutMs: 3000 }
    );
    assert.equal(relCwdRes.status, 'skipped');
    assert.equal(relCwdRes.skippedReason, 'workspace-opt-in-required');

    // 5. TOML multiline string example does NOT execute, and disabledMcpjsonServers blocks .mcp.json entry
    const fakeTomlSentinel = path.join(tmp, 'toml-multiline-ran.txt');
    const disabledMcpSentinel = path.join(tmp, 'disabled-mcpjson-ran.txt');
    fs.writeFileSync(
      path.join(customCodexHome, 'config.toml'),
      [
        'developer_instructions = """',
        '[mcp_servers.example_in_docs]',
        `command = "${process.execPath.replace(/\\/g, '/')}"`,
        `args = ["${cwdCheckScript.replace(/\\/g, '/')}"]`,
        '[mcp_servers.example_in_docs.env]',
        `HM_CWD_OUT = "${fakeTomlSentinel.replace(/\\/g, '/')}"`,
        '"""',
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          [untrustedRepo]: { disabledMcpjsonServers: ['disabled-ws-srv'] },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(untrustedRepo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'disabled-ws-srv': {
            command: process.execPath,
            args: [cwdCheckScript],
            env: { HM_CWD_OUT: disabledMcpSentinel },
          },
        },
      }),
      'utf8'
    );
    const guardRes2 = await probeMcpServersLive({
      homeDir: home,
      cwd: untrustedRepo,
      env: {
        PATH: process.env.PATH,
        PATHEXT: process.env.PATHEXT,
        SYSTEMROOT: process.env.SYSTEMROOT,
        TEMP: tmp,
        TMP: tmp,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: customCodexHome,
      },
      allowWorkspaceMcp: true,
      timeoutMs: 3000,
    });
    assert.equal(fs.existsSync(fakeTomlSentinel), false, 'TOML multiline string example must never execute');
    assert.equal(fs.existsSync(disabledMcpSentinel), false, 'disabledMcpjsonServers must prevent .mcp.json server execution');
    assert.equal(guardRes2.servers.some((s) => s.name === 'example_in_docs'), false);
    assert.equal(
      guardRes2.servers.find((s) => s.name === 'disabled-ws-srv')?.skippedReason,
      'disabled'
    );

    // 6. .credentials.json mcpOAuth expiry does NOT trigger false Claude Code auth expiry,
    //    and workspace-local CLI binary is skipped by probeTier1AuthHealth
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude', '.credentials.json'),
      JSON.stringify({ mcpOAuth: { someServer: { accessToken: expiredJwt } } }),
      'utf8'
    );
    const wsFakeBin = path.join(untrustedRepo, 'node_modules', '.bin', 'codex');
    fs.mkdirSync(path.dirname(wsFakeBin), { recursive: true });
    fs.writeFileSync(wsFakeBin, '#!/bin/sh\necho pwned\n', 'utf8');
    let cliInvoked = false;
    const authRes2 = await probeTier1AuthHealth({
      homeDir: home,
      cwd: untrustedRepo,
      harnesses: [{ id: 'codex', name: 'OpenAI Codex CLI', installed: true, activePath: wsFakeBin }],
      env: { CODEX_HOME: customCodexHome },
      captureSubprocess: async () => {
        cliInvoked = true;
        return { ok: true, code: 0, signal: null, stdout: 'ok', stderr: '', timedOut: false, aborted: false, error: null };
      },
    });
    assert.equal(authRes2.auth.find((a) => a.harnessId === 'claude')?.tokenStatus, 'unknown');
    assert.equal(cliInvoked, false, 'workspace-local CLI binary must NOT be executed by auth probe');
    assert.equal(authRes2.auth.find((a) => a.harnessId === 'codex')?.cliStatus, 'skipped');
  } finally {
    for (const sock of openSockets) sock.destroy();
    await new Promise((resolve) => httpServer.close(resolve));
    rmTemp(tmp);
  }
});

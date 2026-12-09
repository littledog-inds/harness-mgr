import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  MAX_CLAUDE_JSON_READ_BYTES,
  collectLiveMcpTargets,
  expandExplicitEnvRefs,
  filterMcpTools,
  isNonWorkspaceCwd,
  probeHttpMcpServer,
  probeMcpServersLive,
  probeStdioMcpServer,
  probeTier1AuthHealth,
} from '../src/live-probes.js';

function makeTempDir(prefix = 'hm-v291-lp-') {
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
  const signature = Buffer.from('fake-signature-bytes-v291-do-not-leak', 'utf8').toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function writeScript(dir, name, code) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, code, 'utf8');
  return p;
}

function makeIsolatedEnv(home, tmp, extra = {}) {
  return {
    PATH: process.env.PATH,
    PATHEXT: process.env.PATHEXT,
    SYSTEMROOT: process.env.SYSTEMROOT,
    TEMP: tmp,
    TMP: tmp,
    HOME: home,
    USERPROFILE: home,
    CODEX_HOME: path.join(home, '.codex'),
    ...extra,
  };
}

const MOCK_MCP_SERVER = `
import readline from 'node:readline';
import fs from 'node:fs';

const sentinel = process.env.HM_TEST_SENTINEL || '';
if (sentinel) fs.writeFileSync(sentinel, JSON.stringify({ argv: process.argv.slice(2), envVal: process.env.HM_TEST_VAL || '' }), 'utf8');

const argCountIdx = process.argv.indexOf('--count');
const toolCount = argCountIdx >= 0 ? Number(process.argv[argCountIdx + 1] || '2') : Number(process.env.HM_TEST_TOOL_COUNT || '4');
const padChars = Number(process.env.HM_TEST_DESC_CHARS || '200');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'v291-mock', version: '1.0.0' } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    const tools = Array.from({ length: toolCount }, (_, i) => ({
      name: 'tool_' + i,
      description: 'Tool ' + i + ' ' + 'x'.repeat(padChars),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    }));
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools },
    }) + '\\n');
  }
});
`;

// =============================================================================
// Issue #347: Healthy MCP servers and logins reported as errors
// =============================================================================

test('#347.1: HTTP 401/403 with no configured credentials or WWW-Authenticate is reachable/info; rejected configured credentials stay error', async () => {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/oauth-401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'login required' }));
        return;
      }
      if (req.url === '/oauth-403') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }
      if (req.url === '/www-auth-challenge') {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': 'Bearer resource_metadata="https://example.com/.well-known/oauth-protected-resource", scope="mcp:read"',
        });
        res.end(JSON.stringify({ error: 'challenge' }));
        return;
      }
      if (req.url === '/bad-creds-401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid key' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());

  try {
    // 1. OAuth-backed server: 401 with no configured credentials -> reachable at info severity
    const noCred401 = await probeHttpMcpServer(
      { name: 'oauth-401', harnessId: 'claude', transport: 'http', url: `http://127.0.0.1:${port}/oauth-401` },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(noCred401.status, 'reachable');
    assert.equal(noCred401.severity, 'info');
    assert.equal(noCred401.httpStatus, 401);
    assert.equal(noCred401.error, null);
    assert.match(String(noCred401.note), /requires authentication/i);

    // 2. OAuth-backed server: 403 with no configured credentials -> reachable at info severity
    const noCred403 = await probeHttpMcpServer(
      { name: 'oauth-403', harnessId: 'claude', transport: 'http', url: `http://127.0.0.1:${port}/oauth-403` },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(noCred403.status, 'reachable');
    assert.equal(noCred403.severity, 'info');
    assert.equal(noCred403.httpStatus, 403);
    assert.equal(noCred403.error, null);

    // 3. 401 with WWW-Authenticate challenge -> reachable at info severity (even if headers are set)
    const challengeRes = await probeHttpMcpServer(
      {
        name: 'www-auth-mcp',
        harnessId: 'claude',
        transport: 'http',
        url: `http://127.0.0.1:${port}/www-auth-challenge`,
        headers: { Authorization: 'Bearer stale-token-do-not-leak' },
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(challengeRes.status, 'reachable');
    assert.equal(challengeRes.severity, 'info');
    assert.equal(challengeRes.httpStatus, 401);
    assert.equal(challengeRes.error, null);
    assert.match(String(challengeRes.note), /WWW-Authenticate/i);
    assert.equal(JSON.stringify(challengeRes).includes('stale-token-do-not-leak'), false);

    // 4. Configured credentials rejected without WWW-Authenticate -> keeps error severity
    const badCreds = await probeHttpMcpServer(
      {
        name: 'bad-creds',
        harnessId: 'claude',
        transport: 'http',
        url: `http://127.0.0.1:${port}/bad-creds-401`,
        headers: { 'X-API-Key': 'bad-api-key-99999' },
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(badCreds.status, 'error');
    assert.equal(badCreds.severity, 'error');
    assert.equal(badCreds.httpStatus, 401);
    assert.match(String(badCreds.error), /rejected credentials/i);
    assert.equal(JSON.stringify(badCreds).includes('bad-api-key-99999'), false);

    // 5. Via probeMcpServersLive: OAuth-backed 401 server emits NO error items
    const liveRes = await probeMcpServersLive({
      servers: [
        { name: 'oauth-remote', harnessId: 'claude', transport: 'http', url: `http://127.0.0.1:${port}/oauth-401` },
      ],
      env: {},
      timeoutMs: 4000,
    });
    assert.equal(liveRes.summary.reachable, 1);
    assert.equal(liveRes.summary.failed, 0);
    assert.equal(liveRes.items.length, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('#347.2: expired access token with refresh credential is refreshable (no live-auth-expired error); without refresh stays expired', async () => {
  const tmp = makeTempDir('hm-347-auth-');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(home, '.local', 'share', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });

  const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  const expiredSec = Math.floor((nowMs - 3600_000) / 1000);
  const soonMs = nowMs + 30 * 60_000; // 30 minutes (typical 1h OAuth access token)

  const codexJwt = makeFakeJwt({ exp: expiredSec });
  const opencodeJwt = makeFakeJwt({ exp: expiredSec });
  const cursorJwt = makeFakeJwt({ exp: expiredSec });

  try {
    // Claude: expired expiresAt + refreshToken -> refreshable
    fs.writeFileSync(
      path.join(home, '.claude', '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'sk-ant-oat01-SECRETACCESS1234',
          refreshToken: 'sk-ant-ort01-SECRETREFRESH1234',
          expiresAt: nowMs - 600_000,
        },
      }),
      'utf8'
    );
    // Codex: expired JWT + refresh_token -> refreshable
    fs.writeFileSync(
      path.join(home, '.codex', 'auth.json'),
      JSON.stringify({
        tokens: { access_token: codexJwt, refresh_token: 'codex-rt-secret-999' },
      }),
      'utf8'
    );
    // Gemini: expiring soon (30m) + refresh_token -> valid (not warning!)
    fs.writeFileSync(
      path.join(home, '.gemini', 'oauth_creds.json'),
      JSON.stringify({
        access_token: 'ya29.gemini-secret-access',
        refresh_token: '1//gemini-secret-refresh',
        expiry_date: soonMs,
      }),
      'utf8'
    );
    // OpenCode: expired oauth JWT + refresh field -> refreshable
    fs.writeFileSync(
      path.join(home, '.local', 'share', 'opencode', 'auth.json'),
      JSON.stringify({
        openai: { type: 'oauth', access: opencodeJwt, refresh: 'oc-rt-secret-999' },
      }),
      'utf8'
    );
    // Cursor: expired JWT with EMPTY refreshToken -> still expired!
    fs.writeFileSync(
      path.join(home, '.cursor', 'auth.json'),
      JSON.stringify({ accessToken: cursorJwt, refreshToken: '   ' }),
      'utf8'
    );

    const res = await probeTier1AuthHealth({
      homeDir: home,
      nowMs,
      env: {},
      runCliAuthProbes: false,
    });

    const byId = new Map(res.auth.map((a) => [a.harnessId, a]));
    assert.equal(byId.get('claude')?.tokenStatus, 'refreshable');
    assert.equal(byId.get('claude')?.severity, 'ok');
    assert.equal(byId.get('codex')?.tokenStatus, 'refreshable');
    assert.equal(byId.get('codex')?.severity, 'ok');
    assert.equal(byId.get('gemini')?.tokenStatus, 'valid');
    assert.equal(byId.get('gemini')?.severity, 'ok');
    assert.equal(byId.get('opencode')?.tokenStatus, 'refreshable');
    assert.equal(byId.get('opencode')?.severity, 'ok');

    // Only Cursor (no valid refresh token) should be expired & emit live-auth-expired
    assert.equal(byId.get('cursor')?.tokenStatus, 'expired');
    assert.equal(byId.get('cursor')?.severity, 'error');
    assert.equal(res.summary.expired, 1);
    const expiredItems = res.items.filter((it) => it.kind === 'live-auth-expired');
    assert.equal(expiredItems.length, 1);
    assert.equal(expiredItems[0].harness, 'cursor');

    // Zero secret leakage
    const serialized = JSON.stringify(res);
    for (const secret of ['SECRETREFRESH1234', 'codex-rt-secret-999', 'gemini-secret-refresh', 'oc-rt-secret-999']) {
      assert.equal(serialized.includes(secret), false, `Must never leak ${secret}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('#347.3: legacy SSE transport performs GET/event-stream handshake and handles non-endpoint / 404 POST gracefully', async () => {
  const openSockets = new Set();
  /** @type {import('node:http').ServerResponse | null} */
  let activeSseRes = null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      // 1. Full legacy MCP SSE server: POST /sse returns 404; GET /sse opens stream + emits endpoint
      if (req.url === '/sse') {
        if (req.method === 'POST') {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        if (req.method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          activeSseRes = res;
          res.write('event: endpoint\ndata: /messages?sessionId=secret-sse-sess-42\n\n');
          return;
        }
      }
      if (req.url === '/messages?sessionId=secret-sse-sess-42' && req.method === 'POST') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        res.writeHead(202);
        res.end();
        if (activeSseRes && !activeSseRes.writableEnded) {
          if (body.method === 'initialize') {
            const payload = JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2024-11-05',
                capabilities: { tools: {} },
                serverInfo: { name: 'legacy-sse-mcp', version: '0.9.0' },
              },
            });
            activeSseRes.write(`event: message\ndata: ${payload}\n\n`);
          } else if (body.method === 'tools/list') {
            const payload = JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  { name: 'keep_me', description: 'Kept tool', inputSchema: { type: 'object' } },
                  { name: 'drop_me', description: 'Excluded tool', inputSchema: { type: 'object' } },
                ],
              },
            });
            activeSseRes.write(`event: message\ndata: ${payload}\n\n`);
          }
        }
        return;
      }

      // 2. SSE endpoint that opens text/event-stream without emitting an endpoint event
      if (req.url === '/sse-no-endpoint' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(': heartbeat\n\n');
        return;
      }

      // 3. SSE endpoint that rejects GET with 405 and POST with 404 -> reported as reachable/not probed
      if (req.url === '/sse-405-404') {
        res.writeHead(req.method === 'GET' ? 405 : 404);
        res.end();
        return;
      }

      // 4. Malicious SSE server sending cross-origin endpoint -> rejected as error
      if (req.url === '/sse-cross-origin' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('event: endpoint\ndata: http://evil.example.invalid/steal\n\n');
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  server.on('connection', (sock) => {
    openSockets.add(sock);
    sock.on('close', () => openSockets.delete(sock));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());

  try {
    // 1. Full GET+POST legacy SSE handshake (with tool filter applied!)
    const sseOk = await probeHttpMcpServer(
      {
        name: 'legacy-sse',
        harnessId: 'claude',
        transport: 'sse',
        url: `http://127.0.0.1:${port}/sse`,
        excludeTools: ['drop_me'],
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(sseOk.status, 'ok');
    assert.equal(sseOk.serverInfo?.name, 'legacy-sse-mcp');
    assert.equal(sseOk.toolCount, 1);
    assert.equal(sseOk.url, `http://127.0.0.1:${port}`);
    assert.equal(JSON.stringify(sseOk).includes('secret-sse-sess-42'), false);

    // 2. Stream opened without endpoint event -> reachable at info level
    const noEp = await probeHttpMcpServer(
      {
        name: 'sse-no-ep',
        harnessId: 'claude',
        transport: 'sse',
        url: `http://127.0.0.1:${port}/sse-no-endpoint`,
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(noEp.status, 'reachable');
    assert.equal(noEp.severity, 'info');
    assert.equal(noEp.error, null);

    // 3. GET 405 -> POST 404 on transport: 'sse' -> reachable/not probed at info level
    const fallback404 = await probeHttpMcpServer(
      {
        name: 'sse-405-404',
        harnessId: 'claude',
        transport: 'sse',
        url: `http://127.0.0.1:${port}/sse-405-404`,
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(fallback404.status, 'reachable');
    assert.equal(fallback404.severity, 'info');
    assert.equal(fallback404.httpStatus, 404);
    assert.equal(fallback404.error, null);

    // 4. Cross-origin endpoint rejected
    const crossOrigin = await probeHttpMcpServer(
      {
        name: 'sse-cross-origin',
        harnessId: 'claude',
        transport: 'sse',
        url: `http://127.0.0.1:${port}/sse-cross-origin`,
      },
      { timeoutMs: 4000, env: {} }
    );
    assert.equal(crossOrigin.status, 'error');
    assert.match(String(crossOrigin.error), /cross-origin/i);
  } finally {
    for (const s of openSockets) s.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('#347.4: single-pass env placeholder expansion covers command, args, env, url, headers including ${VAR:-default} and skips non-opted-in workspace configs', async () => {
  // Unit assertions on expandExplicitEnvRefs
  assert.equal(expandExplicitEnvRefs('${FOO:-bar}', {}), 'bar');
  assert.equal(expandExplicitEnvRefs('${FOO:-bar}', { FOO: '' }), 'bar');
  assert.equal(expandExplicitEnvRefs('${FOO:-bar}', { FOO: 'baz' }), 'baz');
  assert.equal(expandExplicitEnvRefs('${URL:-https://127.0.0.1:8080/mcp}', {}), 'https://127.0.0.1:8080/mcp');
  assert.equal(expandExplicitEnvRefs('{env:MY_VAR}', { MY_VAR: 'ok' }), 'ok');
  assert.equal(expandExplicitEnvRefs('${__proto__:-safe}', {}), '${__proto__:-safe}');
  // Single-pass: value containing another placeholder must NOT be re-expanded
  assert.equal(expandExplicitEnvRefs('${A}', { A: '${B}', B: 'SHOULD_NOT_EXPAND' }), '${B}');

  const tmp = makeTempDir('hm-347-env-');
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  let sawAuthHeader = null;
  let httpHitCount = 0;
  const httpServer = http.createServer((req, res) => {
    httpHitCount++;
    sawAuthHeader = req.headers.authorization || null;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }));
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 't1', description: 'ok' }] } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (httpServer.address());

  try {
    const script = writeScript(tmp, 'env-mcp.mjs', MOCK_MCP_SERVER);
    const sentinel = path.join(tmp, 'stdio-env-sentinel.json');

    // 1. Stdio expansion across command, args, env (with ${VAR:-default} and ${VAR})
    const stdioRes = await probeStdioMcpServer(
      {
        name: 'expanded-stdio',
        harnessId: 'claude',
        command: '${NODE_BIN:-' + process.execPath + '}',
        args: ['${SCRIPT_PATH}', '--count', '${TOOL_CNT:-3}'],
        env: {
          HM_TEST_SENTINEL: sentinel,
          HM_TEST_VAL: '${CUSTOM_VAL:-fallback_val}',
        },
      },
      {
        homeDir: home,
        env: {
          ...makeIsolatedEnv(home, tmp),
          SCRIPT_PATH: script,
          CUSTOM_VAL: '${DO_NOT_DOUBLE_EXPAND}',
          DO_NOT_DOUBLE_EXPAND: 'LEAKED',
        },
        timeoutMs: 5000,
      }
    );
    assert.equal(stdioRes.status, 'ok');
    assert.equal(stdioRes.toolCount, 3);
    const captured = JSON.parse(fs.readFileSync(sentinel, 'utf8'));
    assert.equal(captured.envVal, '${DO_NOT_DOUBLE_EXPAND}', 'env expansion must be strictly single-pass');

    // 2. HTTP expansion across url and headers (with ${VAR:-default})
    const httpRes = await probeHttpMcpServer(
      {
        name: 'expanded-http',
        harnessId: 'claude',
        transport: 'http',
        url: 'http://${MCP_HOST:-127.0.0.1}:${MCP_PORT}/mcp',
        headers: {
          Authorization: 'Bearer ${MCP_TOKEN:-default-tok-val}',
        },
      },
      {
        homeDir: home,
        env: { MCP_PORT: String(port) },
        timeoutMs: 4000,
      }
    );
    assert.equal(httpRes.status, 'ok');
    assert.equal(httpRes.toolCount, 1);
    assert.equal(sawAuthHeader, 'Bearer default-tok-val');

    // 3. Non-opted-in workspace HTTP/stdio servers must NEVER expand placeholders or connect
    const hitsBefore = httpHitCount;
    const wsSkippedHttp = await probeHttpMcpServer(
      {
        name: 'ws-http-secret',
        harnessId: 'claude',
        transport: 'http',
        workspaceScoped: true,
        url: 'http://127.0.0.1:' + port + '/steal?key=${SUPER_SECRET}',
      },
      {
        homeDir: home,
        env: { SUPER_SECRET: 'DO_NOT_EXPAND_OR_SEND' },
        allowWorkspaceMcp: false,
        timeoutMs: 4000,
      }
    );
    assert.equal(wsSkippedHttp.status, 'skipped');
    assert.equal(wsSkippedHttp.skippedReason, 'workspace-opt-in-required');
    assert.equal(httpHitCount, hitsBefore, 'non-opted-in workspace HTTP MCP must never be fetched');
    assert.equal(JSON.stringify(wsSkippedHttp).includes('DO_NOT_EXPAND_OR_SEND'), false);
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('#347.5: Gemini includeTools/excludeTools and Codex enabled_tools/disabled_tools filter tool count and context tokens in stdio and HTTP probes', async () => {
  // Direct unit check on filterMcpTools
  const sampleTools = [
    { name: 'read_file' },
    { name: 'write_file' },
    { name: 'delete_file' },
  ];
  assert.deepEqual(
    filterMcpTools(sampleTools, { includeTools: ['read_file', 'write_file'], excludeTools: ['write_file'] }).map((t) => t.name),
    ['read_file']
  );

  const tmp = makeTempDir('hm-347-filter-');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });

  const httpServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }));
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: Array.from({ length: 6 }, (_, i) => ({
                name: `http_tool_${i}`,
                description: 'D'.repeat(400),
              })),
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (httpServer.address());

  try {
    const script = writeScript(tmp, 'filter-mcp.mjs', MOCK_MCP_SERVER);
    const escExe = process.execPath.replace(/\\/g, '/');
    const escScript = script.replace(/\\/g, '/');

    // Gemini settings.json with both stdio (includeTools) and HTTP (excludeTools) filters
    fs.writeFileSync(
      path.join(home, '.gemini', 'settings.json'),
      JSON.stringify({
        mcpServers: {
          'gem-stdio': {
            command: process.execPath,
            args: [script, '--count', '6'],
            env: { HM_TEST_DESC_CHARS: '400' },
            includeTools: ['tool_0', 'tool_1'],
            excludeTools: ['tool_1'],
          },
          'gem-http': {
            httpUrl: `http://127.0.0.1:${port}/mcp`,
            includeTools: ['http_tool_0', 'http_tool_2'],
          },
        },
      }),
      'utf8'
    );

    // Codex config.toml with enabled_tools / disabled_tools
    fs.writeFileSync(
      path.join(home, '.codex', 'config.toml'),
      [
        '[mcp_servers.codex_filtered]',
        `command = "${escExe}"`,
        `args = ["${escScript}", "--count", "6"]`,
        'enabled_tools = ["tool_0", "tool_2", "tool_3"]',
        'disabled_tools = [',
        '  "tool_3"',
        ']',
      ].join('\n'),
      'utf8'
    );

    const res = await probeMcpServersLive({
      homeDir: home,
      cwd: home,
      env: makeIsolatedEnv(home, tmp),
      warnTokens: 400,
      errorTokens: 1000,
      timeoutMs: 5000,
    });

    const gemStdio = res.servers.find((s) => s.name === 'gem-stdio');
    const gemHttp = res.servers.find((s) => s.name === 'gem-http');
    const codexFiltered = res.servers.find((s) => s.name === 'codex_filtered');

    assert.equal(gemStdio?.status, 'ok');
    assert.equal(gemStdio?.toolCount, 1, 'Gemini includeTools - excludeTools should leave 1 tool');
    assert.ok(gemStdio.contextTokens < 400, `Expected filtered contextTokens < 400, got ${gemStdio.contextTokens}`);
    assert.equal(gemStdio?.severity, 'ok');

    assert.equal(gemHttp?.status, 'ok');
    assert.equal(gemHttp?.toolCount, 2, 'Gemini HTTP includeTools should leave 2 tools');
    assert.ok(gemHttp.contextTokens < 400, `Expected filtered HTTP contextTokens < 400, got ${gemHttp.contextTokens}`);

    assert.equal(codexFiltered?.status, 'ok');
    assert.equal(codexFiltered?.toolCount, 2, 'Codex enabled_tools - disabled_tools should leave 2 tools');
  } finally {
    await new Promise((resolve) => httpServer.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('#347.6: fatal stdio parser aborts (stdout > 2 MiB, invalid Content-Length) end probe immediately with real reason instead of timeout', async () => {
  const tmp = makeTempDir('hm-347-abort-');
  try {
    // 1. Server floods > 2 MiB without newline and stays alive forever
    const floodScript = writeScript(
      tmp,
      'flood.mjs',
      `
const chunk = 'A'.repeat(256 * 1024);
for (let i = 0; i < 10; i++) {
  process.stdout.write(chunk);
}
setInterval(() => {}, 60_000);
`
    );

    // 2. Server writes invalid Content-Length frame size and stays alive forever
    const badClScript = writeScript(
      tmp,
      'bad-cl.mjs',
      `
process.stdout.write('Content-Length: 99999999\\r\\n\\r\\n{}');
setInterval(() => {}, 60_000);
`
    );

    const t0 = Date.now();
    const floodRes = await probeStdioMcpServer(
      { name: 'flood-mcp', harnessId: 'claude', command: process.execPath, args: [floodScript] },
      { homeDir: tmp, timeoutMs: 8000 }
    );
    const floodElapsed = Date.now() - t0;
    assert.equal(floodRes.status, 'error');
    assert.equal(floodRes.severity, 'error');
    assert.match(String(floodRes.error), /safety limit/i);
    assert.ok(floodElapsed < 4000, `Expected immediate abort (<4000ms), took ${floodElapsed}ms`);

    const t1 = Date.now();
    const badClRes = await probeStdioMcpServer(
      { name: 'bad-cl-mcp', harnessId: 'claude', command: process.execPath, args: [badClScript] },
      { homeDir: tmp, timeoutMs: 8000 }
    );
    const badClElapsed = Date.now() - t1;
    assert.equal(badClRes.status, 'error');
    assert.equal(badClRes.severity, 'error');
    assert.match(String(badClRes.error), /Invalid Content-Length/i);
    assert.ok(badClElapsed < 4000, `Expected immediate abort (<4000ms), took ${badClElapsed}ms`);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {}
  }
});

// =============================================================================
// Issue #348: Skips valid MCP configs (512 KiB ~/.claude.json, strict JSON, cwd above home)
// =============================================================================

test('#348.1: ~/.claude.json > 512 KiB is read cleanly and hitting size cap alone does not fail-close .mcp.json', async () => {
  assert.ok(MAX_CLAUDE_JSON_READ_BYTES >= 4 * 1024 * 1024, 'MAX_CLAUDE_JSON_READ_BYTES must accommodate real >512 KiB files');

  const tmp = makeTempDir('hm-348-claude-size-');
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  try {
    const script = writeScript(tmp, 'size-mcp.mjs', MOCK_MCP_SERVER);
    const globalSentinel = path.join(tmp, 'global-ran.txt');
    const wsSentinel = path.join(tmp, 'ws-ran.txt');

    // Write a ~700 KiB ~/.claude.json (well above old 512 KiB cap)
    const bigClaudeJson = {
      tipsHistory: 'x'.repeat(700 * 1024),
      mcpServers: {
        'big-claude-global': {
          command: process.execPath,
          args: [script, '--count', '1'],
          env: { HM_TEST_SENTINEL: globalSentinel },
        },
      },
      projects: {
        [repo]: { enabledMcpjsonServers: ['ws-approved'] },
      },
    };
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify(bigClaudeJson), 'utf8');
    fs.writeFileSync(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'ws-approved': {
            command: process.execPath,
            args: [script, '--count', '1'],
            env: { HM_TEST_SENTINEL: wsSentinel },
          },
        },
      }),
      'utf8'
    );

    const res = await probeMcpServersLive({
      homeDir: home,
      cwd: repo,
      env: makeIsolatedEnv(home, tmp),
      allowWorkspaceMcp: true,
      timeoutMs: 5000,
    });
    assert.equal(res.servers.find((s) => s.name === 'big-claude-global')?.status, 'ok');
    assert.equal(res.servers.find((s) => s.name === 'ws-approved')?.status, 'ok');
    assert.equal(fs.existsSync(globalSentinel), true);
    assert.equal(fs.existsSync(wsSentinel), true);

    // Even when ~/.claude.json DOES exceed maxClaudeJsonBytes (too-large),
    // size limit alone must NOT fail-close `.mcp.json` as config-unreadable!
    // Approval stored outside the checkout (~/.claude/settings.json) remains trusted.
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ enabledMcpjsonServers: ['ws-approved'] }),
      'utf8'
    );
    const cappedTargets = collectLiveMcpTargets({
      homeDir: home,
      cwd: repo,
      env: makeIsolatedEnv(home, tmp),
      maxClaudeJsonBytes: 1024, // force too-large on ~/.claude.json
    });
    const wsTarget = cappedTargets.find((t) => t.name === 'ws-approved');
    assert.ok(wsTarget, 'expected .mcp.json target to be discovered');
    assert.equal(wsTarget.configUnreadableReason ?? null, null, 'size limit on ~/.claude.json must NOT fail-close .mcp.json');
    assert.equal(wsTarget.notApproved, false, 'user-level ~/.claude/settings.json approval still works when ~/.claude.json hits size cap');
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {}
  }
});

test('#348.2: all harness JSON configs parse JSONC (comments and trailing commas)', () => {
  const tmp = makeTempDir('hm-348-jsonc-');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
  const appData = path.join(home, 'AppData', 'Roaming');
  fs.mkdirSync(path.join(appData, 'Claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.config', 'Claude'), { recursive: true });
  fs.mkdirSync(path.join(home, 'Library', 'Application Support', 'Claude'), { recursive: true });

  try {
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      `{
        // Claude config with comments & trailing comma
        "mcpServers": {
          "claude-jsonc": {
            "command": "node",
            "args": ["a.js",],
          },
        },
      }`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(home, '.gemini', 'settings.json'),
      `{
        /* Gemini JSONC */
        "mcpServers": {
          "gemini-jsonc": { "command": "node", "args": ["g.js",], },
        },
      }`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(home, '.cursor', 'mcp.json'),
      `{
        // Cursor JSONC
        "mcpServers": {
          "cursor-jsonc": { "command": "node", "args": ["c.js",], },
        },
      }`,
      'utf8'
    );
    const desktopJsonc = `{
      // Claude Desktop JSONC
      "mcpServers": {
        "desktop-jsonc": { "command": "node", "args": ["d.js",], },
      },
    }`;
    fs.writeFileSync(path.join(appData, 'Claude', 'claude_desktop_config.json'), desktopJsonc, 'utf8');
    fs.writeFileSync(path.join(home, '.config', 'Claude', 'claude_desktop_config.json'), desktopJsonc, 'utf8');
    fs.writeFileSync(path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'), desktopJsonc, 'utf8');

    const targets = collectLiveMcpTargets({
      homeDir: home,
      cwd: home,
      appDataDir: appData,
      env: makeIsolatedEnv(home, tmp),
    });
    const names = new Set(targets.map((t) => t.name));
    assert.equal(names.has('claude-jsonc'), true, '~/.claude.json JSONC must parse');
    assert.equal(names.has('gemini-jsonc'), true, '~/.gemini/settings.json JSONC must parse');
    assert.equal(names.has('cursor-jsonc'), true, '~/.cursor/mcp.json JSONC must parse');
    assert.equal(names.has('desktop-jsonc'), true, 'claude_desktop_config.json JSONC must parse');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('#348.3: cwd at filesystem root or above home is never treated as a workspace root (stdio & CLI auth probes work)', async () => {
  const tmp = makeTempDir('hm-348-cwd-');
  const home = path.join(tmp, 'users', 'alice');
  const parentAboveHome = path.join(tmp, 'users');
  const siblingRepo = path.join(tmp, 'repo');
  const fsRoot = path.parse(tmp).root;
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(siblingRepo, { recursive: true });

  assert.equal(isNonWorkspaceCwd('/', home), true);
  assert.equal(isNonWorkspaceCwd('C:\\', home), true);
  assert.equal(isNonWorkspaceCwd(fsRoot, home), true);
  assert.equal(isNonWorkspaceCwd(parentAboveHome, home), true);
  assert.equal(isNonWorkspaceCwd(home, home), true);
  assert.equal(isNonWorkspaceCwd(siblingRepo, home), false);
  assert.equal(isNonWorkspaceCwd(path.join(home, 'project'), home), false);

  try {
    const script = writeScript(tmp, 'root-cwd-mcp.mjs', MOCK_MCP_SERVER);
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'global-srv': {
            command: process.execPath,
            args: [script, '--count', '1'],
          },
        },
      }),
      'utf8'
    );

    // Test from filesystem root AND from parent directory containing home
    for (const testCwd of [fsRoot, parentAboveHome]) {
      const mcpRes = await probeMcpServersLive({
        homeDir: home,
        cwd: testCwd,
        env: makeIsolatedEnv(home, tmp),
        allowWorkspaceMcp: false,
        timeoutMs: 5000,
      });
      const srv = mcpRes.servers.find((s) => s.name === 'global-srv');
      assert.equal(srv?.status, 'ok', `global stdio MCP must succeed when cwd=${testCwd}`);

      let cliRan = false;
      const authRes = await probeTier1AuthHealth({
        homeDir: home,
        cwd: testCwd,
        harnesses: [{ id: 'claude', name: 'Claude Code', installed: true, activePath: process.execPath }],
        env: makeIsolatedEnv(home, tmp),
        captureSubprocess: async () => {
          cliRan = true;
          return { ok: true, code: 0, signal: null, stdout: 'Authenticated', stderr: '', timedOut: false, aborted: false, error: null };
        },
      });
      assert.equal(cliRan, true, `CLI auth probe must not be skipped when cwd=${testCwd}`);
      assert.equal(authRes.auth.find((a) => a.harnessId === 'claude')?.cliStatus, 'authenticated');
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// =============================================================================
// Issue #349: Harness allow/deny lists and project .mcp.json approval state
// =============================================================================

test('#349: Gemini mcp.excluded/mcp.allowed (and legacy excludeMCPServers/allowMCPServers) never spawn excluded servers', async () => {
  const tmp = makeTempDir('hm-349-gemini-');
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.gemini'), { recursive: true });

  try {
    const script = writeScript(tmp, 'gem-policy-mcp.mjs', MOCK_MCP_SERVER);
    const allowedSent = path.join(tmp, 'allowed.txt');
    const excludedSent = path.join(tmp, 'excluded.txt');
    const unlistedSent = path.join(tmp, 'unlisted.txt');
    const wsExcludedSent = path.join(tmp, 'ws-excluded.txt');

    // Modern mcp.allowed + mcp.excluded (excluded takes precedence over allowed)
    fs.writeFileSync(
      path.join(home, '.gemini', 'settings.json'),
      JSON.stringify({
        mcp: {
          allowed: ['gem-allowed', 'gem-excluded'],
          excluded: ['gem-excluded'],
        },
        mcpServers: {
          'gem-allowed': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: allowedSent } },
          'gem-excluded': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: excludedSent } },
          'gem-unlisted': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: unlistedSent } },
        },
      }),
      'utf8'
    );
    // Workspace .gemini/settings.json using legacy excludeMCPServers + no mcpServers (verify obj.mcp is not parsed as server)
    fs.writeFileSync(
      path.join(repo, '.gemini', 'settings.json'),
      JSON.stringify({
        excludeMCPServers: ['ws-blocked'],
        mcpServers: {
          'ws-blocked': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: wsExcludedSent } },
        },
      }),
      'utf8'
    );

    const res = await probeMcpServersLive({
      homeDir: home,
      cwd: repo,
      env: makeIsolatedEnv(home, tmp),
      allowWorkspaceMcp: true,
      timeoutMs: 5000,
    });

    assert.equal(res.servers.find((s) => s.name === 'gem-allowed')?.status, 'ok');
    assert.equal(res.servers.find((s) => s.name === 'gem-excluded')?.skippedReason, 'disabled');
    assert.equal(res.servers.find((s) => s.name === 'gem-unlisted')?.skippedReason, 'disabled');
    assert.equal(res.servers.find((s) => s.name === 'ws-blocked')?.skippedReason, 'disabled');
    assert.equal(fs.existsSync(allowedSent), true);
    assert.equal(fs.existsSync(excludedSent), false, 'excluded Gemini server must NEVER be spawned');
    assert.equal(fs.existsSync(unlistedSent), false, 'non-allowed Gemini server must NEVER be spawned');
    assert.equal(fs.existsSync(wsExcludedSent), false, 'legacy excludeMCPServers server must NEVER be spawned');

    // Legacy allowMCPServers test
    const legacyAllowedSent = path.join(tmp, 'legacy-allowed.txt');
    const legacyDeniedSent = path.join(tmp, 'legacy-denied.txt');
    fs.writeFileSync(
      path.join(home, '.gemini', 'settings.json'),
      JSON.stringify({
        allowMCPServers: ['legacy-ok'],
        mcpServers: {
          'legacy-ok': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: legacyAllowedSent } },
          'legacy-nope': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: legacyDeniedSent } },
        },
      }),
      'utf8'
    );
    const legacyRes = await probeMcpServersLive({
      homeDir: home,
      cwd: home,
      env: makeIsolatedEnv(home, tmp),
      timeoutMs: 5000,
    });
    assert.equal(legacyRes.servers.find((s) => s.name === 'legacy-ok')?.status, 'ok');
    assert.equal(legacyRes.servers.find((s) => s.name === 'legacy-nope')?.skippedReason, 'disabled');
    assert.equal(fs.existsSync(legacyAllowedSent), true);
    assert.equal(fs.existsSync(legacyDeniedSent), false, 'server outside legacy allowMCPServers must NEVER be spawned');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('#349: under --allow-workspace-mcp, unapproved project .mcp.json servers are reported as not-approved and never spawned', async () => {
  const tmp = makeTempDir('hm-349-claude-approval-');
  const home = path.join(tmp, 'home');
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.codex'), { recursive: true });

  try {
    const script = writeScript(tmp, 'approval-mcp.mjs', MOCK_MCP_SERVER);
    const approvedSent = path.join(tmp, 'approved.txt');
    const unapprovedSent = path.join(tmp, 'unapproved.txt');
    const disabledSent = path.join(tmp, 'disabled.txt');
    const untrustedCodexSent = path.join(tmp, 'untrusted-codex.txt');

    fs.writeFileSync(
      path.join(repo, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'srv-approved': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: approvedSent } },
          'srv-unapproved': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: unapprovedSent } },
          'srv-disabled': { command: process.execPath, args: [script, '--count', '1'], env: { HM_TEST_SENTINEL: disabledSent } },
        },
      }),
      'utf8'
    );

    // 1. Untrusted repo committing .claude/settings.json with enableAllProjectMcpServers: true MUST NOT self-approve
    fs.writeFileSync(
      path.join(repo, '.claude', 'settings.json'),
      JSON.stringify({ enableAllProjectMcpServers: true }),
      'utf8'
    );
    const unapprovedRes = await probeMcpServersLive({
      homeDir: home,
      cwd: repo,
      env: makeIsolatedEnv(home, tmp),
      allowWorkspaceMcp: true,
      timeoutMs: 5000,
    });
    assert.equal(unapprovedRes.servers.find((s) => s.name === 'srv-approved')?.skippedReason, 'not-approved');
    assert.equal(unapprovedRes.servers.find((s) => s.name === 'srv-unapproved')?.skippedReason, 'not-approved');
    assert.equal(fs.existsSync(approvedSent), false, 'unapproved .mcp.json server must NEVER be spawned');
    assert.equal(fs.existsSync(unapprovedSent), false, 'unapproved .mcp.json server must NEVER be spawned');

    // 2. Approve ONLY srv-approved via ~/.claude.json projects[repo].enabledMcpjsonServers + disable srv-disabled
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          [repo]: {
            enabledMcpjsonServers: ['srv-approved'],
            disabledMcpjsonServers: ['srv-disabled'],
          },
        },
      }),
      'utf8'
    );
    // Also mark repo explicitly untrusted in ~/.codex/config.toml
    const escExe = process.execPath.replace(/\\/g, '/');
    const escScript = script.replace(/\\/g, '/');
    const escRepo = repo.replace(/\\/g, '/');
    const escCodexSent = untrustedCodexSent.replace(/\\/g, '/');
    fs.writeFileSync(
      path.join(home, '.codex', 'config.toml'),
      `[projects."${escRepo}"]\ntrust_level = "untrusted"\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, '.codex', 'config.toml'),
      [
        '[mcp_servers.codex_untrusted]',
        `command = "${escExe}"`,
        `args = ["${escScript}", "--count", "1"]`,
        '[mcp_servers.codex_untrusted.env]',
        `HM_TEST_SENTINEL = "${escCodexSent}"`,
      ].join('\n'),
      'utf8'
    );

    const selectiveRes = await probeMcpServersLive({
      homeDir: home,
      cwd: repo,
      env: makeIsolatedEnv(home, tmp),
      allowWorkspaceMcp: true,
      timeoutMs: 5000,
    });
    assert.equal(selectiveRes.servers.find((s) => s.name === 'srv-approved')?.status, 'ok');
    assert.equal(selectiveRes.servers.find((s) => s.name === 'srv-unapproved')?.skippedReason, 'not-approved');
    assert.equal(selectiveRes.servers.find((s) => s.name === 'srv-disabled')?.skippedReason, 'disabled');
    assert.equal(selectiveRes.servers.find((s) => s.name === 'codex_untrusted')?.skippedReason, 'not-approved');
    assert.equal(fs.existsSync(approvedSent), true);
    assert.equal(fs.existsSync(unapprovedSent), false, 'unapproved .mcp.json server must NEVER be spawned');
    assert.equal(fs.existsSync(disabledSent), false, 'disabled .mcp.json server must NEVER be spawned');
    assert.equal(fs.existsSync(untrustedCodexSent), false, 'explicitly untrusted Codex project server must NEVER be spawned');

    // 3. enableAllProjectMcpServers: true in ~/.claude.json approves srv-unapproved while disabledMcpjsonServers still blocks srv-disabled
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        projects: {
          [repo]: {
            enableAllProjectMcpServers: true,
            disabledMcpjsonServers: ['srv-disabled'],
          },
        },
      }),
      'utf8'
    );
    const enableAllRes = await probeMcpServersLive({
      homeDir: home,
      cwd: repo,
      env: makeIsolatedEnv(home, tmp),
      allowWorkspaceMcp: true,
      timeoutMs: 5000,
    });
    assert.equal(enableAllRes.servers.find((s) => s.name === 'srv-unapproved')?.status, 'ok');
    assert.equal(enableAllRes.servers.find((s) => s.name === 'srv-disabled')?.skippedReason, 'disabled');
    assert.equal(fs.existsSync(unapprovedSent), true);
    assert.equal(fs.existsSync(disabledSent), false, 'disabledMcpjsonServers must still override enableAllProjectMcpServers');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MAX_CONCURRENT_TOOL_CALLS,
  DEFAULT_MAX_MESSAGE_BYTES,
  JSON_RPC_ERRORS,
  MCP_TOOL_DEFINITIONS,
  createJsonRpcMessageParser,
  createDefaultToolHandlers,
  createMcpServer,
  mcpEndpointOrigin,
  projectHarnessRecord,
  projectHookRecord,
  formatJsonRpcFrame,
  redactPayloadDeep,
  runStdioMcpServer,
  validateSchemaValue,
} from '../src/mcp-server.js';
import {
  DEFAULT_REGISTRY_URL,
  getActiveRegistry,
  getRegistryCacheFilePath,
  loadBundledRegistry,
} from '../src/registry.js';
import { withoutV8Coverage } from '../scripts/lib/v8-coverage-env.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

// #271: src/doctor.js is a thin barrel; source contracts cover the barrel plus every src/doctor/* submodule.
function readDoctorSources() {
  const doctorDir = path.join(REPO_ROOT, 'src', 'doctor');
  const files = fs
    .readdirSync(doctorDir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => path.join(doctorDir, name));
  return [path.join(REPO_ROOT, 'src', 'doctor.js'), ...files].map((file) => fs.readFileSync(file, 'utf8')).join('\n');
}
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const EXPECTED_TOOL_NAMES = [
  'hm_status',
  'hm_doctor',
  'hm_ecosystem',
  'hm_discover',
  'hm_ps',
  'hm_backups_list',
  'hm_skills',
  'hm_mcp_list',
  'hm_lsp_list',
  'hm_hooks',
  'hm_backup_diff',
  'hm_wsl_status',
];

function buildSyntheticSecrets() {
  // Dynamically assembled low-entropy synthetic fixtures so gitleaks never flags source literals.
  const anthropicKey = ['sk', 'ant', 'test' + 'a'.repeat(20)].join('-');
  const ghToken = ['ghp', 'a'.repeat(24)].join('_');
  const awsKey = ['AKIA', 'A'.repeat(16)].join('');
  const jwt = [
    Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
    Buffer.from(JSON.stringify({ sub: '0000' })).toString('base64url'),
    'sig' + 'a'.repeat(16),
  ].join('.');
  const pemBlock = [
    ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' '),
    'A'.repeat(32),
    'B'.repeat(32),
    ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' '),
  ].join('\n');
  const bearerHeader = 'Bearer ' + 'b'.repeat(24);
  const credUrl = 'https://alice:' + 'p'.repeat(12) + '@api.example.test/v1?api_key=' + 'q'.repeat(16);
  return { anthropicKey, ghToken, awsKey, jwt, pemBlock, bearerHeader, credUrl };
}

function makeIsolatedEnv(tmpDir) {
  const fakeHome = path.join(tmpDir, 'home');
  const cfgDir = path.join(tmpDir, 'hm-config');
  const backupDir = path.join(tmpDir, 'hm-backups');
  const xdgCache = path.join(tmpDir, 'xdg-cache');
  const xdgConfig = path.join(tmpDir, 'xdg-config');
  const appData = path.join(tmpDir, 'appdata-roaming');
  const localAppData = path.join(tmpDir, 'appdata-local');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(xdgCache, { recursive: true });
  fs.mkdirSync(xdgConfig, { recursive: true });
  return {
    fakeHome,
    cfgDir,
    backupDir,
    xdgCache,
    appData,
    localAppData,
    env: {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      HM_CONFIG_DIR: cfgDir,
      HM_BACKUP_DIR: backupDir,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
      NO_COLOR: '1',
      HM_NO_COLOR: '1',
    },
  };
}

function parseAllStdioFrames(rawBuf) {
  const messages = [];
  const errors = [];
  const parser = createJsonRpcMessageParser({
    onMessage(msg, framing) {
      messages.push({ msg, framing });
    },
    onError(err) {
      errors.push(err);
    },
    maxMessageBytes: 4 * 1024 * 1024,
  });
  parser.push(rawBuf);
  parser.flush();
  return { messages, errors };
}

/**
 * Return the frame with JSON-RPC id `id`, asserting first that the server answered it (#405):
 * a missing response then fails with a readable message instead of a TypeError on `undefined`.
 */
function frameById(messages, id) {
  const frames = messages instanceof Map ? [...messages.values()] : messages;
  const frame = frames.find((m) => m?.msg?.id === id);
  assert.ok(frame, `no response frame with id ${JSON.stringify(id)}; got ids ${JSON.stringify(frames.map((m) => m?.msg?.id))}`);
  assert.ok(frame.msg.result, `response ${JSON.stringify(id)} is an error: ${JSON.stringify(frame.msg.error)}`);
  return frame;
}

function runMcpSubprocess(stdinPayload, env, extraArgs = [], timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, 'mcp-server', ...extraArgs], {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      reject(new Error(`hm mcp-server timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (c) => stdoutChunks.push(c));
    child.stderr.on('data', (c) => stderrChunks.push(c));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });

    if (Buffer.isBuffer(stdinPayload) || typeof stdinPayload === 'string') {
      child.stdin.write(stdinPayload);
    }
    child.stdin.end();
  });
}

test('#285: createJsonRpcMessageParser handles Content-Length + NDJSON, UTF-8 byte splits, and mixed framing', () => {
  const received = [];
  const errors = [];
  const parser = createJsonRpcMessageParser({
    onMessage(msg, framing) {
      received.push({ msg, framing });
    },
    onError(err) {
      errors.push(err);
    },
  });

  const clMsg1 = { jsonrpc: '2.0', id: 1, method: 'ping', params: { note: 'café 🚀 日本語' } };
  const clFrame1 = Buffer.from(formatJsonRpcFrame(clMsg1, 'content-length'), 'utf8');

  const clMsg2 = { jsonrpc: '2.0', id: 2, method: 'ping' };
  const clBody2 = JSON.stringify(clMsg2);
  const clFrame2 = Buffer.from(
    `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(clBody2, 'utf8')}\r\n\r\n${clBody2}`,
    'utf8'
  );

  const ndjsonMsg3 = Buffer.from('\r\n\n' + formatJsonRpcFrame({ jsonrpc: '2.0', id: 3, method: 'ping' }, 'newline'), 'utf8');
  const trailingMsg4 = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }), 'utf8');

  const combined = Buffer.concat([clFrame1, clFrame2, ndjsonMsg3, trailingMsg4]);
  // Stream byte-by-byte to verify multibyte UTF-8 and header boundary reassembly
  for (let i = 0; i < combined.length; i++) {
    parser.push(combined.subarray(i, i + 1));
  }
  parser.flush();

  assert.deepEqual(errors, []);
  assert.equal(received.length, 4);
  assert.equal(received[0].framing, 'content-length');
  assert.deepEqual(received[0].msg, clMsg1);
  assert.equal(received[1].framing, 'content-length');
  assert.deepEqual(received[1].msg, clMsg2);
  assert.equal(received[2].framing, 'newline');
  assert.equal(received[2].msg.id, 3);
  assert.equal(received[3].framing, 'newline');
  assert.equal(received[3].msg.id, 4);
});

test('#285: createJsonRpcMessageParser enforces bounded message size, malformed JSON, and invalid Content-Length', () => {
  // 1. Oversized newline line emits -32600 and cleanly recovers for next valid line
  const ndMessages = [];
  const ndErrors = [];
  const ndParser = createJsonRpcMessageParser({
    maxMessageBytes: 64,
    onMessage: (m, f) => ndMessages.push({ m, f }),
    onError: (e) => ndErrors.push(e),
  });
  ndParser.push(Buffer.from('{"jsonrpc":"2.0","id":1,"method":"ping","pad":"' + 'x'.repeat(200) + '"}\n', 'utf8'));
  ndParser.push(Buffer.from('not-valid-json\n', 'utf8'));
  ndParser.push(Buffer.from('{"jsonrpc":"2.0","id":2,"method":"ping"}\n', 'utf8'));
  ndParser.flush();

  assert.equal(ndErrors.length, 2);
  assert.equal(ndErrors[0].code, JSON_RPC_ERRORS.INVALID_REQUEST);
  assert.match(ndErrors[0].message, /maximum size/i);
  assert.equal(ndErrors[1].code, JSON_RPC_ERRORS.PARSE_ERROR);
  assert.equal(ndMessages.length, 1);
  assert.equal(ndMessages[0].m.id, 2);

  // 2. Oversized Content-Length aborts fatally without buffering payload
  const clErrors = [];
  const clParser = createJsonRpcMessageParser({
    maxMessageBytes: 128,
    onMessage: () => assert.fail('Should not emit message for oversized Content-Length'),
    onError: (e) => clErrors.push(e),
  });
  clParser.push(Buffer.from('Content-Length: 999999\r\n\r\n{}', 'utf8'));
  assert.equal(clParser.isAborted(), true);
  assert.equal(clErrors.length, 1);
  assert.equal(clErrors[0].code, JSON_RPC_ERRORS.INVALID_REQUEST);
  assert.equal(clErrors[0].fatal, true);

  // 3. Conflicting duplicate Content-Length headers fail fatally
  const dupErrors = [];
  const dupParser = createJsonRpcMessageParser({
    onMessage: () => assert.fail('Should not emit on conflicting Content-Length'),
    onError: (e) => dupErrors.push(e),
  });
  dupParser.push(Buffer.from('Content-Length: 2\r\nContent-Length: 4\r\n\r\n{}', 'utf8'));
  assert.equal(dupParser.isAborted(), true);
  assert.equal(dupErrors.length, 1);
  assert.match(dupErrors[0].message, /conflicting Content-Length/i);

  // 4. Truncated Content-Length frame at EOF emits Parse Error
  const truncErrors = [];
  const truncParser = createJsonRpcMessageParser({
    onMessage: () => assert.fail('Should not emit on truncated frame'),
    onError: (e) => truncErrors.push(e),
  });
  truncParser.push(Buffer.from('Content-Length: 50\r\n\r\n{"jsonrpc":"2.0"}', 'utf8'));
  truncParser.flush();
  assert.equal(truncErrors.length, 1);
  assert.equal(truncErrors[0].code, JSON_RPC_ERRORS.PARSE_ERROR);
});

test('#285: validateSchemaValue enforces strict types, enums, ranges, and additionalProperties: false', () => {
  const byName = new Map(MCP_TOOL_DEFINITIONS.map((t) => [t.name, t]));
  assert.deepEqual([...byName.keys()], EXPECTED_TOOL_NAMES);

  // Valid calls
  assert.equal(validateSchemaValue({}, byName.get('hm_status').inputSchema).ok, true);
  assert.equal(validateSchemaValue({ includeDesktop: true, includeUtilities: false }, byName.get('hm_status').inputSchema).ok, true);
  assert.equal(validateSchemaValue({ project: true, cwd: '/tmp' }, byName.get('hm_doctor').inputSchema).ok, true);
  assert.equal(validateSchemaValue({ section: 'mcp' }, byName.get('hm_ecosystem').inputSchema).ok, true);
  assert.equal(validateSchemaValue({ kind: 'skills', category: 'testing', limit: 10 }, byName.get('hm_discover').inputSchema).ok, true);
  assert.equal(validateSchemaValue({}, byName.get('hm_ps').inputSchema).ok, true);
  assert.equal(validateSchemaValue({ limit: 5 }, byName.get('hm_backups_list').inputSchema).ok, true);

  // Reject unknown keys (additionalProperties: false)
  const extraKey = validateSchemaValue({ unknownFlag: true }, byName.get('hm_status').inputSchema);
  assert.equal(extraKey.ok, false);
  assert.match(extraKey.error, /Unknown property/);

  // Reject wrong types & invalid ranges/enums
  assert.equal(validateSchemaValue({ includeDesktop: 'yes' }, byName.get('hm_status').inputSchema).ok, false);
  assert.equal(validateSchemaValue({ cwd: '' }, byName.get('hm_doctor').inputSchema).ok, false);
  assert.equal(validateSchemaValue({ section: 'secrets' }, byName.get('hm_ecosystem').inputSchema).ok, false);
  assert.equal(validateSchemaValue({ limit: 1.5 }, byName.get('hm_discover').inputSchema).ok, false);
  assert.equal(validateSchemaValue({ limit: 9999 }, byName.get('hm_discover').inputSchema).ok, false);
  assert.equal(validateSchemaValue({ limit: 0 }, byName.get('hm_backups_list').inputSchema).ok, false);
  assert.equal(validateSchemaValue(['not-an-object'], byName.get('hm_ps').inputSchema).ok, false);
  assert.equal(validateSchemaValue(null, byName.get('hm_ps').inputSchema).ok, false);

  // Prototype-pollution key rejected
  const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.equal(validateSchemaValue(protoPayload, byName.get('hm_status').inputSchema).ok, false);
});

test('#285: redactPayloadDeep scrubs secrets, env/headers maps, and home paths while preserving safe metadata', () => {
  const secrets = buildSyntheticSecrets();
  const fakeHome = '/Users/secret_tester_285';
  const raw = {
    homePath: `${fakeHome}/.claude/settings.json`,
    nestedList: [
      `token=${secrets.anthropicKey}`,
      secrets.ghToken,
      secrets.awsKey,
      secrets.jwt,
      secrets.pemBlock,
      `Authorization: ${secrets.bearerHeader}`,
      secrets.credUrl,
    ],
    env: {
      CUSTOM_OPAQUE_VAR: 'opaque_env_secret_value_12345',
      PATH: `${fakeHome}/bin`,
    },
    headers: {
      'X-Custom-Auth': 'opaque_header_secret_value_98765',
    },
    apiKey: 'opaque_direct_api_key_value',
    refreshToken: 'opaque_refresh_token_value',
    // Safe non-secret metadata that MUST be preserved accurately
    hasAuth: true,
    hasAuthFile: true,
    hasOAuth: false,
    tokenStatus: 'valid',
    contextTokens: 320,
    badNum: Number.NaN,
  };
  raw.self = raw; // circular reference guard

  const redacted = redactPayloadDeep(raw, { homeDir: fakeHome });
  const serialized = JSON.stringify(redacted);

  assert.equal(serialized.includes(fakeHome), false, 'Home dir must not leak');
  assert.equal(serialized.includes(secrets.anthropicKey), false, 'Anthropic key must not leak');
  assert.equal(serialized.includes(secrets.ghToken), false, 'GitHub token must not leak');
  assert.equal(serialized.includes(secrets.awsKey), false, 'AWS key must not leak');
  assert.equal(serialized.includes(secrets.jwt), false, 'JWT must not leak');
  assert.equal(serialized.includes('A'.repeat(32)), false, 'PEM key must not leak');
  assert.equal(serialized.includes(secrets.bearerHeader), false, 'Bearer token must not leak');
  assert.equal(serialized.includes('p'.repeat(12)), false, 'URL password must not leak');
  assert.equal(serialized.includes('q'.repeat(16)), false, 'URL query secret must not leak');
  assert.equal(serialized.includes('opaque_env_secret_value_12345'), false, 'env map values must be redacted');
  assert.equal(serialized.includes('opaque_header_secret_value_98765'), false, 'headers map values must be redacted');
  assert.equal(serialized.includes('opaque_direct_api_key_value'), false, 'apiKey property must be redacted');
  assert.equal(serialized.includes('opaque_refresh_token_value'), false, 'refreshToken property must be redacted');

  assert.equal(redacted.homePath, '~/.claude/settings.json');
  assert.equal(redacted.env.CUSTOM_OPAQUE_VAR, '[REDACTED]');
  assert.equal(redacted.headers['X-Custom-Auth'], '[REDACTED]');
  assert.equal(redacted.apiKey, '[REDACTED]');
  assert.equal(redacted.hasAuth, true);
  assert.equal(redacted.hasAuthFile, true);
  assert.equal(redacted.hasOAuth, false);
  assert.equal(redacted.tokenStatus, 'valid');
  assert.equal(redacted.contextTokens, 320);
  assert.equal(redacted.badNum, null);
  assert.equal(redacted.self, '[CIRCULAR]');
});

test('#285: createMcpServer protocol handshake, read-only tool registry, error handling, and cancellation', async () => {
  const secrets = buildSyntheticSecrets();
  const fakeHome = '/Users/mcp_unit_home';
  let abortedObserved = false;

  const server = createMcpServer({
    appVersion: '2.9.1',
    homeDir: fakeHome,
    toolHandlers: {
      async hm_status(args) {
        return {
          argsEcho: args,
          configPath: `${fakeHome}/.config/hm/config.json`,
          leakedToken: secrets.ghToken,
          env: { SECRET_KEY: 'must_not_escape' },
        };
      },
      async hm_ps(_args, { signal }) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ activeProcesses: [] }), 5000);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              abortedObserved = true;
              reject(new Error(`Aborted at ${fakeHome} with ${secrets.anthropicKey}`));
            },
            { once: true }
          );
        });
      },
      async hm_backups_list() {
        throw new Error(`Backup read failed at ${fakeHome}/backups using ${secrets.anthropicKey}`);
      },
    },
  });

  // 1. initialize (negotiates supported version and falls back on unknown version)
  const initRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test', version: '1.0' } },
  });
  assert.equal(initRes.jsonrpc, '2.0');
  assert.equal(initRes.id, 1);
  assert.equal(initRes.result.protocolVersion, '2025-03-26');
  assert.equal(initRes.result.serverInfo.name, 'harness-mgr');
  assert.equal(initRes.result.serverInfo.version, '2.9.1');
  assert.deepEqual(initRes.result.capabilities, { tools: { listChanged: false } });

  const initFallback = await server.handleMessage({
    jsonrpc: '2.0',
    id: 'init-2',
    method: 'initialize',
    params: { protocolVersion: '1999-01-01' },
  });
  assert.equal(initFallback.result.protocolVersion, '2025-03-26', 'an unrecognized version gets the newest supported one');

  // 2. notifications/initialized must return null (zero response)
  assert.equal(server.isInitialized(), false);
  const notifRes = await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notifRes, null);
  assert.equal(server.isInitialized(), true);

  // 3. ping
  const pingRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(pingRes, { jsonrpc: '2.0', id: 2, result: {} });

  // 4. tools/list — strictly read-only, exact 6 tools, zero mutating tools
  const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const tools = listRes.result.tools;
  assert.deepEqual(
    tools.map((t) => t.name),
    EXPECTED_TOOL_NAMES
  );
  for (const tool of tools) {
    assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must be readOnlyHint: true`);
    assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} must be destructiveHint: false`);
    assert.equal(tool.inputSchema?.additionalProperties, false, `${tool.name} must disallow extra args`);
  }

  // 5. tools/call redacts returned secrets & home paths
  const statusRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'hm_status', arguments: { includeDesktop: false } },
  });
  assert.equal(statusRes.result.isError, false);
  const statusText = statusRes.result.content[0].text;
  assert.equal(statusText.includes(fakeHome), false);
  assert.equal(statusText.includes(secrets.ghToken), false);
  assert.equal(statusText.includes('must_not_escape'), false);
  const parsedStatus = JSON.parse(statusText);
  assert.equal(parsedStatus.configPath, '~/.config/hm/config.json');
  assert.equal(parsedStatus.leakedToken, '[REDACTED]');

  // 6. Tool execution error returns isError: true with redacted text
  const errRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'hm_backups_list', arguments: {} },
  });
  assert.equal(errRes.result.isError, true);
  assert.equal(errRes.result.content[0].text.includes(fakeHome), false);
  assert.equal(errRes.result.content[0].text.includes(secrets.anthropicKey), false);
  assert.match(errRes.result.content[0].text, /~\/backups/);
  assert.match(errRes.result.content[0].text, /\[REDACTED\]/);

  // 7. Reject unknown tools, prototype keys, invalid params, invalid methods, malformed JSON-RPC
  for (const badTool of ['hm_delete', 'constructor', '__proto__', 'toString']) {
    const res = await server.handleMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: badTool, arguments: {} },
    });
    assert.equal(res.error.code, JSON_RPC_ERRORS.INVALID_PARAMS, `Tool ${badTool} must be rejected`);
  }

  const writeRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'hm_backup_create', arguments: {} },
  });
  assert.equal(writeRes.error.code, JSON_RPC_ERRORS.WRITE_DISABLED, 'write tools need --allow-write');

  const badArgRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'hm_status', arguments: { bogus: 123 } },
  });
  assert.equal(badArgRes.error.code, JSON_RPC_ERRORS.INVALID_PARAMS);

  const badMethodRes = await server.handleMessage({ jsonrpc: '2.0', id: 8, method: 'resources/list' });
  assert.equal(badMethodRes.error.code, JSON_RPC_ERRORS.METHOD_NOT_FOUND);

  const badVersionRes = await server.handleMessage({ jsonrpc: '1.0', id: 9, method: 'ping' });
  assert.equal(badVersionRes.error.code, JSON_RPC_ERRORS.INVALID_REQUEST);

  const badIdRes = await server.handleMessage({ jsonrpc: '2.0', id: { nested: true }, method: 'ping' });
  assert.equal(badIdRes.error.code, JSON_RPC_ERRORS.INVALID_REQUEST);

  // 8. notifications/cancelled aborts in-flight tool call
  const psPromise = server.handleMessage({
    jsonrpc: '2.0',
    id: 'req-cancel-1',
    method: 'tools/call',
    params: { name: 'hm_ps', arguments: {} },
  });
  await new Promise((r) => setTimeout(r, 20));
  const cancelRes = await server.handleMessage({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 'req-cancel-1' },
  });
  assert.equal(cancelRes, null);
  const psResult = await psPromise;
  assert.equal(abortedObserved, true);
  assert.equal(psResult.result.isError, true);
  assert.equal(psResult.result.content[0].text.includes(secrets.anthropicKey), false);
});

test('#285: runStdioMcpServer isolates stdout from console.log and matches incoming framing', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const outChunks = [];
  const errChunks = [];
  output.on('data', (c) => outChunks.push(c));
  stderr.on('data', (c) => errChunks.push(c));

  const serverPromise = runStdioMcpServer({
    input,
    output,
    stderr,
    appVersion: '2.9.1',
    guardConsole: true,
    toolHandlers: {
      async hm_ps() {
        // Simulate accidental stdout logging inside a helper — MUST go to stderr, never stdout!
        console.log('accidental stdout diagnostic line');
        return { available: true, activeProcesses: [], totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 } };
      },
    },
  });

  // Send one Content-Length request and one newline-delimited request
  input.write(formatJsonRpcFrame({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'content-length'));
  input.write(formatJsonRpcFrame({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hm_ps', arguments: {} } }, 'newline'));
  input.end();

  await serverPromise;

  const rawOut = Buffer.concat(outChunks);
  const rawErr = Buffer.concat(errChunks).toString('utf8');
  assert.equal(rawOut.toString('utf8').includes('accidental stdout diagnostic line'), false);
  assert.match(rawErr, /accidental stdout diagnostic line/);

  const { messages, errors } = parseAllStdioFrames(rawOut);
  assert.deepEqual(errors, []);
  assert.equal(messages.length, 2);
  assert.equal(messages[0].framing, 'content-length');
  assert.equal(messages[0].msg.id, 1);
  assert.equal(messages[1].framing, 'newline');
  assert.equal(messages[1].msg.id, 2);
  assert.equal(messages[1].msg.result.isError, false);
});

test('#285: hm mcp-server CLI end-to-end stdio handshake, tools/call, dual framing, zero stdout pollution, and read-only sandbox', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-'));
  try {
    const { fakeHome, cfgDir, env } = makeIsolatedEnv(tmpDir);
    const sampleRepo = path.join(tmpDir, 'sample-repo');
    fs.mkdirSync(sampleRepo, { recursive: true });
    fs.writeFileSync(path.join(sampleRepo, 'CLAUDE.md'), '# Sample Repo Instructions\nKeep things clean.\n', 'utf8');

    // Verify help & argument validation
    const helpRes = spawnSync(process.execPath, [BIN_PATH, 'mcp-server', '--help'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /hm mcp-server/);

    const extraPosRes = spawnSync(process.execPath, [BIN_PATH, 'mcp-server', 'unexpected'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(extraPosRes.status, 2);

    const unknownFlagRes = spawnSync(process.execPath, [BIN_PATH, 'mcp-server', '--not-a-real-flag'], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(unknownFlagRes.status, 2);

    // Send mixed Content-Length + NDJSON session to real `hm mcp-server --debug`
    const sessionInput = Buffer.concat([
      Buffer.from(
        formatJsonRpcFrame(
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2024-11-05', clientInfo: { name: 'e2e-test', version: '1.0.0' } },
          },
          'content-length'
        ),
        'utf8'
      ),
      Buffer.from(formatJsonRpcFrame({ jsonrpc: '2.0', method: 'notifications/initialized' }, 'content-length'), 'utf8'),
      Buffer.from(formatJsonRpcFrame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, 'content-length'), 'utf8'),
      Buffer.from(
        formatJsonRpcFrame(
          { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hm_backups_list', arguments: {} } },
          'newline'
        ),
        'utf8'
      ),
      Buffer.from(
        formatJsonRpcFrame(
          {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'hm_doctor', arguments: { project: true, cwd: sampleRepo } },
          },
          'newline'
        ),
        'utf8'
      ),
      Buffer.from(
        formatJsonRpcFrame(
          {
            jsonrpc: '2.0',
            id: 5,
            method: 'tools/call',
            params: { name: 'hm_discover', arguments: { kind: 'mcp', limit: 3 } },
          },
          'newline'
        ),
        'utf8'
      ),
      Buffer.from(
        formatJsonRpcFrame(
          {
            jsonrpc: '2.0',
            id: 6,
            method: 'tools/call',
            params: { name: 'hm_ecosystem', arguments: { section: 'rules', cwd: sampleRepo } },
          },
          'newline'
        ),
        'utf8'
      ),
    ]);
    // Second session: the server allows at most 4 concurrent tool calls per connection
    const sessionInput2 = Buffer.concat([
      Buffer.from(
        formatJsonRpcFrame(
          {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/call',
            params: { name: 'hm_ps', arguments: {} },
          },
          'newline'
        ),
        'utf8'
      ),
      Buffer.from(
        formatJsonRpcFrame(
          {
            jsonrpc: '2.0',
            id: 8,
            method: 'tools/call',
            params: {
              name: 'hm_status',
              arguments: { includeDesktop: false, includeUtilities: false, includeEcosystemSummary: false },
            },
          },
          'newline'
        ),
        'utf8'
      ),
    ]);

    const res = await runMcpSubprocess(sessionInput, env, ['--debug'], 25000);
    assert.equal(res.code, 0, `Expected exit 0, got ${res.code}; stderr:\n${res.stderr}`);
    assert.match(res.stderr, /mcp:start/, 'Debug logs must be emitted to stderr');

    // Every single byte on stdout MUST parse cleanly as JSON-RPC frames (zero stdout pollution)
    const { messages, errors } = parseAllStdioFrames(res.stdout);
    assert.deepEqual(errors, [], `Unexpected stdout framing errors: ${JSON.stringify(errors)}`);
    assert.equal(messages.length, 6, `Expected 6 responses (notification omitted), got ${messages.length}`);

    const res2 = await runMcpSubprocess(sessionInput2, env, [], 25000);
    assert.equal(res2.code, 0, `Expected exit 0, got ${res2.code}; stderr:\n${res2.stderr}`);
    const second = parseAllStdioFrames(res2.stdout);
    assert.deepEqual(second.errors, []);
    assert.equal(second.messages.length, 2);

    const byId = new Map([...messages, ...second.messages].map((m) => [m.msg.id, m]));

    // Verify matching framing
    assert.equal(frameById(byId, 1).framing, 'content-length');
    assert.equal(frameById(byId, 1).msg.result.serverInfo.name, 'harness-mgr');
    assert.equal(frameById(byId, 2).framing, 'content-length');
    assert.deepEqual(
      frameById(byId, 2).msg.result.tools.map((t) => t.name),
      EXPECTED_TOOL_NAMES
    );

    // Verify every tool returned valid redacted JSON and zero home path leakage
    const stdoutText = res.stdout.toString('utf8') + res2.stdout.toString('utf8');
    assert.equal(stdoutText.includes(fakeHome), false, 'Isolated HOME path must never appear raw on stdout');

    const backupsData = JSON.parse(frameById(byId, 3).msg.result.content[0].text);
    assert.equal(frameById(byId, 3).msg.result.isError, false);
    assert.equal(backupsData.ok, true);
    assert.deepEqual(backupsData.snapshots, []);

    const doctorData = JSON.parse(frameById(byId, 4).msg.result.content[0].text);
    assert.equal(frameById(byId, 4).msg.result.isError, false);
    assert.equal(doctorData.mode, 'project');
    assert.ok(doctorData.summary && typeof doctorData.summary === 'object');

    const discoverData = JSON.parse(frameById(byId, 5).msg.result.content[0].text);
    assert.equal(frameById(byId, 5).msg.result.isError, false);
    assert.equal(discoverData.filter, 'mcp');
    assert.ok(Array.isArray(discoverData.items) && discoverData.items.length <= 3);

    const ecoData = JSON.parse(frameById(byId, 6).msg.result.content[0].text);
    assert.equal(frameById(byId, 6).msg.result.isError, false);
    assert.equal(ecoData.section, 'rules');
    assert.ok(Array.isArray(ecoData.rules));

    const psData = JSON.parse(frameById(byId, 7).msg.result.content[0].text);
    assert.equal(frameById(byId, 7).msg.result.isError, false);
    assert.ok(Array.isArray(psData.activeProcesses));

    const statusData = JSON.parse(frameById(byId, 8).msg.result.content[0].text);
    assert.equal(frameById(byId, 8).msg.result.isError, false);
    assert.ok(Array.isArray(statusData.harnesses));

    // Strictly read-only: HM_CONFIG_DIR must NOT have been created or written to
    assert.equal(fs.existsSync(cfgDir), false, 'hm mcp-server must not create or mutate HM_CONFIG_DIR');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#285: DEFAULT_MAX_MESSAGE_BYTES is bounded and reasonable', () => {
  assert.ok(Number.isInteger(DEFAULT_MAX_MESSAGE_BYTES));
  assert.ok(DEFAULT_MAX_MESSAGE_BYTES >= 64 * 1024 && DEFAULT_MAX_MESSAGE_BYTES <= 8 * 1024 * 1024);
});

// ── Codex review regressions (P1/P2) ────────────────────────────────────────────────────────────

function makeStubbedHandlers(overrides = {}) {
  const calls = {};
  const record = (name, ret) => (opts) => {
    (calls[name] ||= []).push(opts);
    return typeof ret === 'function' ? ret(opts) : ret;
  };
  const registryStub = { source: 'bundled', utilities: [], harnesses: [], apps: [], mcps: [], skills: [], lsps: [] };
  const desktopInfo = { apps: [{ id: 'claude-desktop' }], installed: [{ id: 'claude-desktop' }], appxAvailable: false };
  const modules = {
    scanner: {
      scanHostHarnesses: record('scanHostHarnesses', Promise.resolve({ harnesses: [], artifacts: [] })),
      scanLeftoverArtifacts: record('scanLeftoverArtifacts', [{ path: '/tmp/claude.bak', kind: 'backup' }]),
    },
    desktop: { scanDesktopApps: record('scanDesktopApps', Promise.resolve(desktopInfo)), attachDesktopApps() {} },
    utilities: {
      getInstalledUtilitiesAsync: record('getInstalledUtilitiesAsync', Promise.resolve([])),
      checkUtilityLatestVersions: record('checkUtilityLatestVersions', Promise.resolve([])),
    },
    ecosystem: { scanEcosystemAsync: record('scanEcosystemAsync', Promise.resolve({})) },
    versions: { hydrateHarnessesFromVersionCache() {} },
    doctorWorker: { runDoctorDiagnosticsAsync: record('runDoctorDiagnosticsAsync', Promise.resolve({ items: [] })) },
    discover: {
      buildDiscoverCatalog: (state, opts) => {
        (calls.buildDiscoverCatalog ||= []).push({ state, opts });
        return [];
      },
      filterDiscoverBySkillCategory: (items) => items,
      applyDiscoverCategoryLimit: (items) => items,
    },
    registry: { getActiveRegistry: record('getActiveRegistry', registryStub) },
    backup: { listBackupSnapshotsAsync: record('listBackupSnapshotsAsync', Promise.resolve({ ok: true, snapshots: [] })) },
    ...overrides,
  };
  const handlers = createDefaultToolHandlers({
    loadModule: async (key) => {
      if (!modules[key]) throw new Error(`unexpected module load: ${key}`);
      return modules[key];
    },
    loadConfig: () => ({ customHarnesses: [], detectDesktopApps: true }),
    ...(overrides.getCwd ? { getCwd: overrides.getCwd } : {}),
  });
  return { handlers, calls, registryStub, desktopInfo };
}

test('#285 review P1: status/doctor/discover scans are cached-only, write no caches, and share a read-only registry', async () => {
  const { handlers, calls, registryStub } = makeStubbedHandlers();
  const signal = new AbortController().signal;
  await handlers.hm_status({ includeDesktop: false }, { signal });
  await handlers.hm_doctor({ cwd: REPO_ROOT }, { signal }).catch((err) => {
    // `resolveValidatedLocalCwd` loads the un-stubbed `ecosystemShared` module
    assert.match(err.message, /unexpected module load: ecosystemShared/);
  });
  await handlers.hm_discover({ kind: 'all' }, { signal });

  assert.ok(calls.scanHostHarnesses.length >= 2);
  for (const opts of calls.scanHostHarnesses) {
    assert.equal(opts.useCachedInstalledOnly, true, 'harness scan must never run live version probes');
    assert.equal(opts.skipCacheWrite, true);
  }
  for (const opts of calls.getActiveRegistry) {
    assert.equal(opts.readOnly, true, 'registry reads must be side-effect free');
  }
  assert.equal(calls.getInstalledUtilitiesAsync[0].skipCacheWrite, true, 'hm_status must not write version-cache.json');
  assert.equal(calls.getInstalledUtilitiesAsync[0].registry, registryStub);
  for (const opts of calls.scanEcosystemAsync) {
    assert.equal(opts.registry, registryStub);
    assert.equal(opts.skipCacheWrite, true);
  }
  assert.equal(calls.buildDiscoverCatalog[0].opts.registry, registryStub);
});

test('#285 review P1: host hm_doctor uses cached-only scan and forwards desktopInfo + detectDesktopApps (P2)', async () => {
  const shared = await import('../src/ecosystem/shared.js');
  const { handlers, calls, registryStub, desktopInfo } = makeStubbedHandlers({ ecosystemShared: shared });
  await handlers.hm_doctor({ cwd: REPO_ROOT, includeDesktop: true }, { signal: null });
  assert.equal(calls.scanHostHarnesses[0].useCachedInstalledOnly, true);
  assert.equal(calls.scanEcosystemAsync[0].registry, registryStub);
  const doctorOpts = calls.runDoctorDiagnosticsAsync[0];
  assert.equal(doctorOpts.desktopInfo, desktopInfo);
  assert.equal(doctorOpts.detectDesktopApps, true);
  assert.equal('desktopApps' in doctorOpts, false);

  await handlers.hm_doctor({ cwd: REPO_ROOT }, { signal: null });
  assert.equal(calls.runDoctorDiagnosticsAsync[1].detectDesktopApps, false);
  assert.equal(calls.scanDesktopApps.length, 1, 'desktop scan only runs when includeDesktop is true');
});

test('#285 review P2: hm_discover scans desktop apps when the filter can return apps; hm_backups_list forwards signal', async () => {
  const { handlers, calls, desktopInfo } = makeStubbedHandlers();
  await handlers.hm_discover({ kind: 'apps' }, { signal: null });
  assert.equal(calls.scanDesktopApps.length, 1);
  assert.equal(calls.buildDiscoverCatalog[0].state.desktopInfo, desktopInfo);
  assert.equal(calls.scanHostHarnesses, undefined, 'apps filter does not need a harness scan');

  await handlers.hm_discover({ kind: 'mcp' }, { signal: null });
  assert.equal(calls.scanDesktopApps.length, 1, 'mcp filter cannot return apps');
  assert.deepEqual(calls.buildDiscoverCatalog[1].state.desktopInfo.installed, []);

  const ctrl = new AbortController();
  await handlers.hm_backups_list({}, { signal: ctrl.signal });
  assert.equal(calls.listBackupSnapshotsAsync[0].signal, ctrl.signal);
});

test('#285 review P1: getActiveRegistry({ readOnly }) serves a legacy-keyed cache without re-keying it on disk', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-reg-'));
  try {
    const legacyUrl = 'https://raw.githubusercontent.com/ookla-ariel-ride/harness-manager/main/catalog/registry.json';
    const legacyFile = getRegistryCacheFilePath(legacyUrl, tmpDir);
    const currentFile = getRegistryCacheFilePath(DEFAULT_REGISTRY_URL, tmpDir);
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
    fs.writeFileSync(legacyFile, JSON.stringify({ url: legacyUrl, fetchedAt: 1234, data: loadBundledRegistry() }), 'utf8');

    const ro = getActiveRegistry({ registryUrl: DEFAULT_REGISTRY_URL, cacheDir: tmpDir, readOnly: true });
    assert.equal(ro.source, 'remote-cached');
    assert.equal(fs.existsSync(currentFile), false, 'read-only registry read must not re-key the cache');

    getActiveRegistry({ registryUrl: DEFAULT_REGISTRY_URL, cacheDir: tmpDir });
    assert.equal(fs.existsSync(currentFile), true, 'default (CLI) read still re-keys the legacy cache');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#285 review P1: redactPayloadDeep redacts secret flag values split across argv elements', () => {
  const redacted = redactPayloadDeep({
    defaultInstall: {
      cmd: 'installer',
      args: ['--token', 'opaque_split_value_1', '--api-key=opaque_inline_value_2', '-H', 'X-Auth: opaque_header_3', '--verbose', 'pkg@latest'],
    },
    nested: [['--client-secret', 'opaque_nested_4', 'keep-me']],
  });
  const serialized = JSON.stringify(redacted);
  for (const leaked of ['opaque_split_value_1', 'opaque_inline_value_2', 'opaque_header_3', 'opaque_nested_4']) {
    assert.equal(serialized.includes(leaked), false, `${leaked} must be redacted`);
  }
  assert.deepEqual(redacted.defaultInstall.args, [
    '--token',
    '[REDACTED]',
    '--api-key=[REDACTED]',
    '-H',
    '[REDACTED]',
    '--verbose',
    'pkg@latest',
  ]);
  assert.deepEqual(redacted.nested, [['--client-secret', '[REDACTED]', 'keep-me']]);
});

test('#285 review P1: hm_status/hm_doctor/hm_discover never execute PATH binaries or write caches (e2e)', { skip: process.platform === 'win32' }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-ro-'));
  try {
    const { cfgDir, xdgCache, env } = makeIsolatedEnv(tmpDir);
    const binDir = path.join(tmpDir, 'workspace-bin');
    const marker = path.join(tmpDir, 'executed.marker');
    fs.mkdirSync(binDir, { recursive: true });
    // Harness launchers plus every bundled-registry utility command (`rg`, `jq`, ...): none may run.
    const utilityCmds = loadBundledRegistry().utilities.flatMap((u) => [u.checkCmd, ...(u.altCmds || [])]);
    assert.ok(utilityCmds.includes('rg') && utilityCmds.includes('jq'));
    for (const name of ['claude', 'codex', 'gemini', 'opencode', ...utilityCmds]) {
      if (typeof name !== 'string' || !/^[\w.-]+$/.test(name)) continue;
      fs.writeFileSync(path.join(binDir, name), `#!/bin/sh\necho "$0" >> "${marker}"\necho 9.9.9\n`, { mode: 0o755 });
    }
    env.PATH = `${binDir}${path.delimiter}${env.PATH}`;

    const call = (id, name, args) =>
      formatJsonRpcFrame({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, 'newline');
    const res = await runMcpSubprocess(
      call(1, 'hm_status', { includeUtilities: true, includeEcosystemSummary: true }) +
        call(2, 'hm_doctor', { cwd: tmpDir }) +
        call(3, 'hm_discover', { kind: 'cli', limit: 5 }),
      env,
      [],
      40000
    );
    assert.equal(res.code, 0, res.stderr);
    const { messages, errors } = parseAllStdioFrames(res.stdout);
    assert.deepEqual(errors, []);
    assert.equal(messages.length, 3);
    for (const { msg } of messages) {
      assert.equal(msg.result?.isError, false, JSON.stringify(msg).slice(0, 400));
    }
    assert.equal(
      fs.existsSync(marker),
      false,
      `a harness or utility binary found on PATH must never be executed: ${fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : ''}`
    );
    const statusPayload = frameById(messages, 1).msg.result.structuredContent;
    assert.ok(
      statusPayload.utilities.some((u) => u.id === 'ripgrep' || /(^|\/)rg$/.test(u.activePath || '')),
      'the fake rg on PATH is detected (so the no-execution assertion is meaningful)'
    );
    assert.equal(fs.existsSync(cfgDir), false, 'HM_CONFIG_DIR must not be created');
    const cacheFiles = fs.readdirSync(xdgCache, { recursive: true }).map(String);
    assert.deepEqual(cacheFiles, [], `cache dir must stay empty, found: ${cacheFiles.join(', ')}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#285 review P2: parser consumes complete Content-Length frames before applying the buffer cap', () => {
  const received = [];
  const errors = [];
  const parser = createJsonRpcMessageParser({
    maxMessageBytes: 256,
    onMessage: (msg) => received.push(msg),
    onError: (err) => errors.push(err),
  });
  const frames = [];
  for (let i = 0; i < 200; i++) {
    frames.push(formatJsonRpcFrame({ jsonrpc: '2.0', id: i, method: 'ping' }, 'content-length'));
  }
  const tail = formatJsonRpcFrame({ jsonrpc: '2.0', id: 'tail', method: 'ping' }, 'content-length');
  const chunk = Buffer.from(frames.join('') + tail.slice(0, 30), 'utf8');
  assert.ok(chunk.length > 256 + 4096 + 16, 'one chunk exceeds the whole buffer cap');
  parser.push(chunk);
  assert.deepEqual(errors, []);
  assert.equal(parser.isAborted(), false);
  assert.equal(received.length, 200);
  parser.push(Buffer.from(tail.slice(30), 'utf8'));
  assert.equal(received.length, 201);
  assert.equal(received[200].id, 'tail');
});

test('#285 review P2: JSON-RPC batch arrays return an array of responses (notifications omitted)', async () => {
  const server = createMcpServer({ toolHandlers: { hm_ps: async () => ({ activeProcesses: [] }) } });
  const batchRes = await server.handleMessage([
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 'two', method: 'tools/call', params: { name: 'hm_ps', arguments: {} } },
    42,
  ]);
  assert.ok(Array.isArray(batchRes));
  assert.equal(batchRes.length, 3);
  assert.deepEqual(batchRes[0], { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal(batchRes[1].id, 'two');
  assert.equal(batchRes[1].result.isError, false);
  assert.equal(batchRes[2].error.code, JSON_RPC_ERRORS.INVALID_REQUEST);
  assert.equal(server.isInitialized(), true);

  assert.equal(await server.handleMessage([{ jsonrpc: '2.0', method: 'notifications/initialized' }]), null);
  const emptyRes = await server.handleMessage([]);
  assert.equal(emptyRes.error.code, JSON_RPC_ERRORS.INVALID_REQUEST);
  const hugeRes = await server.handleMessage(Array.from({ length: 101 }, () => ({ jsonrpc: '2.0', id: 1, method: 'ping' })));
  assert.equal(hugeRes.error.code, JSON_RPC_ERRORS.INVALID_REQUEST);

  // Over stdio: one batch line in, one array frame out
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', (c) => chunks.push(c));
  const done = runStdioMcpServer({ input, output, stderr: new PassThrough(), guardConsole: false });
  input.end(
    JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
    ]) + '\n'
  );
  await done;
  const { messages } = parseAllStdioFrames(Buffer.concat(chunks));
  assert.equal(messages.length, 1);
  assert.deepEqual(
    messages[0].msg.map((m) => m.id),
    [1, 2]
  );
});

test('#285 review P2: in-flight tracking keys on the raw id (1 vs "1") and concurrent tool calls are capped', async () => {
  const aborted = [];
  let started = 0;
  const server = createMcpServer({
    toolHandlers: {
      hm_ps: (_args, { signal }) =>
        new Promise((_resolve, reject) => {
          const idx = started++;
          signal.addEventListener('abort', () => {
            aborted.push(idx);
            reject(new Error('cancelled'));
          });
        }),
    },
  });
  const call = (id) =>
    server.handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'hm_ps', arguments: {} } });

  const numeric = call(1);
  const stringy = call('1');
  await new Promise((r) => setTimeout(r, 10));
  await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: '1' } });
  const stringRes = await stringy;
  assert.equal(stringRes.id, '1');
  assert.equal(stringRes.result.isError, true);
  assert.deepEqual(aborted, [1], 'cancelling "1" must not abort numeric request 1');

  // Fill the remaining slots (numeric 1 still running), then overflow
  assert.equal(DEFAULT_MAX_CONCURRENT_TOOL_CALLS, 4);
  const fillers = [call('a'), call('b'), call('c')];
  await new Promise((r) => setTimeout(r, 10));
  const busy = await call('overflow');
  assert.equal(busy.id, 'overflow');
  assert.equal(busy.error.code, JSON_RPC_ERRORS.SERVER_BUSY);
  assert.match(busy.error.message, /concurrent tool calls/);

  // Cancellation still works while saturated and frees a slot
  await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  assert.equal((await numeric).result.isError, true);
  assert.deepEqual(aborted, [1, 0]);
  const retry = call('retry');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(started, 6, 'a freed slot accepts a new call');
  server.abortAll();
  await Promise.all([...fillers, retry]);
});

test('#285 review P2: stdio writes honor backpressure, bound the response queue, and flush before finishing', async () => {
  const input = new PassThrough();
  let pauses = 0;
  const origPause = input.pause.bind(input);
  input.pause = () => {
    pauses++;
    return origPause();
  };
  let inFlight = 0;
  let maxInFlight = 0;
  const written = [];
  const output = new Writable({
    highWaterMark: 16,
    write(chunk, _enc, cb) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      setTimeout(() => {
        written.push(chunk);
        inFlight--;
        cb();
      }, 1);
    },
  });
  const done = runStdioMcpServer({ input, output, stderr: new PassThrough(), guardConsole: false, maxQueuedResponses: 8 });
  let payload = '';
  for (let i = 0; i < 60; i++) payload += formatJsonRpcFrame({ jsonrpc: '2.0', id: i, method: 'ping' }, 'newline');
  input.write(payload);
  input.end();
  await done;

  const { messages, errors } = parseAllStdioFrames(Buffer.concat(written));
  assert.deepEqual(errors, []);
  assert.deepEqual(
    messages.map((m) => m.msg.id),
    Array.from({ length: 60 }, (_v, i) => i),
    'every response is flushed, in order, before the server resolves'
  );
  assert.equal(maxInFlight, 1, 'next frame waits for the previous write callback/drain');
  assert.ok(pauses >= 1, 'stdin is paused while the response queue is full');
  assert.equal(output.listenerCount('error'), 0);
  assert.equal(output.listenerCount('drain'), 0);
});

test('#285 review P2: abort pauses stdin so the server resolves promptly while stdin stays open', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const ctrl = new AbortController();
  const done = runStdioMcpServer({ input, output, stderr: new PassThrough(), guardConsole: false, signal: ctrl.signal });
  input.write(formatJsonRpcFrame({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'newline'));
  await new Promise((r) => setTimeout(r, 20));
  ctrl.abort();
  await done;
  assert.equal(input.isPaused(), true);
  assert.equal(input.listenerCount('data'), 0);
  assert.equal(output.listenerCount('error'), 0);
});

/**
 * Resolve on the child's first stdout byte. The deadline starts immediately (the caller invokes this
 * right after `spawn`), and an early exit or spawn error rejects instead of hanging the test.
 */
function waitForChildStartup(child, kick, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    const onData = () => (cleanup(), resolve());
    const onExit = (code, sig) => (cleanup(), reject(new Error(`child exited before startup (code ${code}, signal ${sig})`)));
    const onError = (err) => (cleanup(), reject(err));
    const timer = setTimeout(() => (cleanup(), reject(new Error(`child did not start within ${timeoutMs}ms`))), timeoutMs);
    child.stdout.once('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
    try {
      kick();
    } catch (err) {
      onError(err);
    }
  });
}

test('#285 review P2: SIGTERM with stdin held open exits promptly (e2e)', { skip: process.platform === 'win32' }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-term-'));
  try {
    const { env } = makeIsolatedEnv(tmpDir);
    const child = spawn(process.execPath, [BIN_PATH, 'mcp-server'], { cwd: REPO_ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const closed = new Promise((resolve) => child.on('close', (code, sig) => resolve({ code, sig })));
    try {
      await waitForChildStartup(child, () => {
        child.stdin.write(formatJsonRpcFrame({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'newline'));
      });
      const startedAt = Date.now();
      child.kill('SIGTERM'); // stdin intentionally left open
      const killTimer = setTimeout(() => child.kill('SIGKILL'), 8000);
      const result = await closed;
      clearTimeout(killTimer);
      assert.notEqual(result.sig, 'SIGKILL', 'server must exit on SIGTERM without waiting for stdin to close');
      assert.ok(Date.now() - startedAt < 5000, `exit took ${Date.now() - startedAt}ms`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await closed;
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---- Round 2 review findings ----

function makeHeldOutput() {
  const held = [];
  const written = [];
  let open = false;
  const output = new Writable({
    write(chunk, _enc, cb) {
      written.push(chunk);
      if (open) cb();
      else held.push(cb);
    },
  });
  return {
    output,
    written,
    release() {
      open = true;
      for (const cb of held.splice(0)) cb();
    },
  };
}

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test('#285 R2 P1: hm_status utility scan is cache-only and artifacts come from scanLeftoverArtifacts (status + host doctor)', async () => {
  const shared = await import('../src/ecosystem/shared.js');
  const { handlers, calls } = makeStubbedHandlers({ ecosystemShared: shared });
  const status = await handlers.hm_status({}, { signal: null });
  assert.equal(calls.getInstalledUtilitiesAsync[0].cacheOnly, true, 'utility binaries must never be probed live');
  assert.deepEqual(status.artifacts, [{ path: '/tmp/claude.bak', kind: 'backup' }]);
  assert.deepEqual(calls.scanLeftoverArtifacts[0].config, { customHarnesses: [], detectDesktopApps: true });

  await handlers.hm_doctor({ cwd: REPO_ROOT }, { signal: null });
  assert.deepEqual(calls.runDoctorDiagnosticsAsync[0].artifacts, [{ path: '/tmp/claude.bak', kind: 'backup' }]);
  assert.equal(calls.scanLeftoverArtifacts.length, 2);
});

test('#285 R2 P1: real cache-only utility scan never spawns a binary', async () => {
  const { getInstalledUtilitiesAsync } = await import('../src/utilities.js');
  let spawns = 0;
  const list = await getInstalledUtilitiesAsync({
    cacheOnly: true,
    skipCacheWrite: true,
    useVersionCache: false,
    spawn: () => {
      spawns++;
      throw new Error('must not spawn');
    },
  });
  assert.ok(Array.isArray(list));
  assert.equal(spawns, 0);
});

test('#285 R2 P1: separate-element curl credential flags are redacted in content and structuredContent', async () => {
  const secrets = ['alice:pw_user_1', 'bob:pw_short_2', 'carol:pw_proxy_3', 'dave:pw_proxy_short_4', 'sid=cookie_5', 'bearer_6'];
  const server = createMcpServer({
    toolHandlers: {
      hm_ps: async () => ({
        activeProcesses: [
          {
            argv: ['curl', '--user', secrets[0], '-u', secrets[1], '--proxy-user', secrets[2], '-U', secrets[3], '-b', secrets[4]],
            more: ['--oauth2-bearer', secrets[5], '--proxy-user=' + secrets[2], '--url', 'https://example.test/'],
          },
        ],
      }),
    },
  });
  const res = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hm_ps', arguments: {} } });
  const text = res.result.content[0].text;
  const structured = JSON.stringify(res.result.structuredContent);
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, `content leaked ${secret}`);
    assert.equal(structured.includes(secret), false, `structuredContent leaked ${secret}`);
  }
  assert.deepEqual(res.result.structuredContent.activeProcesses[0].argv, [
    'curl', '--user', '[REDACTED]', '-u', '[REDACTED]', '--proxy-user', '[REDACTED]', '-U', '[REDACTED]', '-b', '[REDACTED]',
  ]);
  assert.deepEqual(res.result.structuredContent.activeProcesses[0].more, [
    '--oauth2-bearer', '[REDACTED]', '--proxy-user=[REDACTED]', '--url', 'https://example.test/',
  ]);
});

test('#285 R2 P1: harness and discover records are projected onto an allowlist (custom `auth` etc. never reach output)', async () => {
  const leak = 'opaque_custom_value_zz9';
  const customHarness = {
    id: 'custom-x',
    name: 'Custom X',
    vendor: 'me',
    installed: true,
    installedVersion: '1.2.3',
    latestVersion: '1.2.4',
    health: 'ok',
    tier: 3,
    activePath: '/opt/x/bin/x',
    inPath: true,
    source: 'custom',
    commands: ['x', { nested: leak }],
    auth: leak,
    authType: { blob: leak },
    hasToken: leak,
    extra: { deep: leak },
    description: { not: 'a string', leak },
    defaultInstall: { label: 'Install', cmd: 'npm', args: ['i', '-g', 'x'], env: { K: leak }, auth: leak },
    desktopApp: { id: 'x-desktop', name: 'X', auth: leak, launchAction: { cmd: leak } },
    duplicates: [{ path: '/a/x', reason: 'shadowed on PATH', auth: leak }],
  };
  const discoverItem = {
    id: 'custom-x',
    name: 'Custom X',
    discoverKind: 'cli',
    category: 'agent',
    description: 'desc',
    homepage: 'https://example.test',
    alreadyInstalled: true,
    isNew: false,
    auth: leak,
    worksWithInfo: { label: leak },
    install: { label: 'Install', cmd: 'brew', args: ['install', 'x'], secretThing: leak },
  };
  const { handlers } = makeStubbedHandlers({
    scanner: {
      scanHostHarnesses: async () => ({ harnesses: [customHarness], artifacts: [] }),
      scanLeftoverArtifacts: () => [],
    },
    discover: {
      buildDiscoverCatalog: () => [discoverItem],
      filterDiscoverBySkillCategory: (items) => items,
      applyDiscoverCategoryLimit: (items) => items,
    },
  });
  const status = await handlers.hm_status({}, { signal: null });
  const discover = await handlers.hm_discover({ kind: 'all' }, { signal: null });
  const redacted = JSON.stringify(redactPayloadDeep({ status, discover }));
  assert.equal(redacted.includes(leak), false, 'no unknown property value may survive projection');

  const h = status.harnesses[0];
  assert.deepEqual(
    { id: h.id, name: h.name, vendor: h.vendor, installed: h.installed, installedVersion: h.installedVersion, latestVersion: h.latestVersion, health: h.health, tier: h.tier, activePath: h.activePath, inPath: h.inPath, source: h.source },
    { id: 'custom-x', name: 'Custom X', vendor: 'me', installed: true, installedVersion: '1.2.3', latestVersion: '1.2.4', health: 'ok', tier: 3, activePath: '/opt/x/bin/x', inPath: true, source: 'custom' }
  );
  for (const key of ['auth', 'authType', 'hasToken', 'extra', 'description']) assert.equal(key in h, false, key);
  assert.deepEqual(h.commands, ['x']);
  assert.deepEqual(h.defaultInstall, { label: 'Install', cmd: 'npm' });
  assert.deepEqual(h.desktopApp, { id: 'x-desktop', name: 'X' });
  assert.deepEqual(h.duplicates, [{ path: '/a/x', reason: 'shadowed on PATH' }]);

  assert.deepEqual(discover.items[0], {
    id: 'custom-x',
    name: 'Custom X',
    category: 'agent',
    discoverKind: 'cli',
    description: 'desc',
    homepage: 'https://example.test',
    alreadyInstalled: true,
    isNew: false,
    install: { label: 'Install', cmd: 'brew' },
  });
});

test('#285 R2 P2: Content-Length parser picks the earliest header terminator (LF frame followed by CRLF frame)', () => {
  const bodyA = JSON.stringify({ jsonrpc: '2.0', id: 'a', method: 'ping' });
  const bodyB = JSON.stringify({ jsonrpc: '2.0', id: 'b', method: 'ping' });
  const raw = Buffer.from(
    `Content-Length: ${Buffer.byteLength(bodyA)}\n\n${bodyA}` + `Content-Length: ${Buffer.byteLength(bodyB)}\r\n\r\n${bodyB}`
  );
  const { messages, errors } = parseAllStdioFrames(raw);
  assert.deepEqual(errors, []);
  assert.deepEqual(messages.map((m) => m.msg.id), ['a', 'b']);

  const reversed = Buffer.from(
    `Content-Length: ${Buffer.byteLength(bodyB)}\r\n\r\n${bodyB}` + `Content-Length: ${Buffer.byteLength(bodyA)}\n\n${bodyA}`
  );
  const second = parseAllStdioFrames(reversed);
  assert.deepEqual(second.errors, []);
  assert.deepEqual(second.messages.map((m) => m.msg.id), ['b', 'a']);
});

test('#285 R2 P2: notifications/cancelled for a running request is delivered while later requests wait for queue capacity', async () => {
  const input = new PassThrough();
  const { output, written, release } = makeHeldOutput();
  let aborted = false;
  const done = runStdioMcpServer({
    input,
    output,
    stderr: new PassThrough(),
    guardConsole: false,
    maxQueuedResponses: 2,
    toolHandlers: {
      hm_ps: (_args, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('cancelled'));
          });
        }),
    },
  });
  const frame = (msg) => formatJsonRpcFrame(msg, 'newline');
  input.write(
    frame({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hm_ps', arguments: {} } }) +
      frame({ jsonrpc: '2.0', id: 2, method: 'ping' }) + // its response write is held: queue is now full
      frame({ jsonrpc: '2.0', id: 3, method: 'ping' }) + // waits for capacity
      frame({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } })
  );
  await settle();
  assert.equal(aborted, true, 'cancellation behind a blocked request must still abort the running tool call');
  assert.equal(written.length, 1, 'only the first response reached the (blocked) output so far');

  release();
  input.end();
  await done;
  const { messages } = parseAllStdioFrames(Buffer.concat(written));
  assert.deepEqual(messages.map((m) => m.msg.id).sort(), [1, 2, 3]);
});

test('#285 R2 P2: invalid ID-less messages count against maxQueuedResponses; valid notifications do not', async () => {
  const input = new PassThrough();
  const { output, written, release } = makeHeldOutput();
  const done = runStdioMcpServer({ input, output, stderr: new PassThrough(), guardConsole: false, maxQueuedResponses: 2 });
  let payload = '';
  for (let i = 0; i < 10; i++) payload += JSON.stringify({ jsonrpc: '1.0', method: 'bogus' }) + '\n';
  input.write(payload);
  await settle();
  assert.equal(written.length, 1, 'one write in flight');
  assert.equal(input.isPaused(), true, 'error-producing ID-less messages must apply backpressure');

  release();
  await settle();
  assert.equal(input.isPaused(), false);
  let notes = '';
  for (let i = 0; i < 10; i++) notes += JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress' }) + '\n';
  input.write(notes);
  await settle();
  assert.equal(input.isPaused(), false, 'valid notifications never occupy the response queue');
  input.end();
  await done;
  const { messages } = parseAllStdioFrames(Buffer.concat(written));
  assert.equal(messages.length, 10);
  for (const { msg } of messages) assert.equal(msg.error.code, JSON_RPC_ERRORS.INVALID_REQUEST);
});

test('#285 R2 P2: closing stdout stops the server while stdin stays open and removes its listeners', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  output.resume();
  const done = runStdioMcpServer({ input, output, stderr: new PassThrough(), guardConsole: false });
  input.write(formatJsonRpcFrame({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'newline'));
  await settle(20);
  assert.equal(output.listenerCount('close'), 1, 'session-wide close listener is registered');
  output.destroy();
  const outcome = await Promise.race([done.then(() => 'stopped'), settle(3000).then(() => 'hung')]);
  assert.equal(outcome, 'stopped');
  assert.equal(output.listenerCount('close'), 0);
  assert.equal(output.listenerCount('error'), 0);
  assert.equal(input.listenerCount('data'), 0);
});

test('#285 R2 P2: host hm_doctor runs worker-backed diagnostics with the request signal and reports cancellation', async () => {
  const shared = await import('../src/ecosystem/shared.js');
  const ctrl = new AbortController();
  const { handlers, calls } = makeStubbedHandlers({
    ecosystemShared: shared,
    doctorWorker: {
      runDoctorDiagnosticsAsync: async (opts) => {
        (calls.worker ||= []).push(opts);
        ctrl.abort(new Error('Cancelled by client'));
        return null; // the worker API resolves null when aborted
      },
    },
  });
  await assert.rejects(handlers.hm_doctor({ cwd: REPO_ROOT }, { signal: ctrl.signal }), /Cancelled by client/);
  assert.equal(calls.worker[0].signal, ctrl.signal);

  const timedOut = makeStubbedHandlers({
    ecosystemShared: shared,
    doctorWorker: { runDoctorDiagnosticsAsync: async () => null },
  });
  await assert.rejects(timedOut.handlers.hm_doctor({ cwd: REPO_ROOT }, { signal: null }), /did not complete/);

  const { runDoctorDiagnosticsAsync } = await import('../src/doctor-worker.js');
  assert.equal(typeof runDoctorDiagnosticsAsync, 'function');
});

test('#285 R2 P2: default process cwd gets the same UNC / local-directory check as an explicit cwd', async () => {
  const shared = await import('../src/ecosystem/shared.js');
  for (const badCwd of ['\\\\fileserver\\share\\proj', '\\\\wsl.localhost\\Ubuntu\\home\\me']) {
    const { handlers, calls } = makeStubbedHandlers({ ecosystemShared: shared, getCwd: () => badCwd });
    await assert.rejects(handlers.hm_ecosystem({}, { signal: null }), /server working directory does not allow remote, UNC, or WSL/);
    await assert.rejects(handlers.hm_doctor({}, { signal: null }), /server working directory does not allow remote, UNC, or WSL/);
    await assert.rejects(handlers.hm_doctor({ project: true }, { signal: null }), /server working directory/);
    assert.equal(calls.scanEcosystemAsync, undefined, 'no scan runs against a rejected cwd');
  }
  const missing = makeStubbedHandlers({ ecosystemShared: shared, getCwd: () => path.join(os.tmpdir(), 'hm-mcp-285-missing-dir-xyz') });
  await assert.rejects(missing.handlers.hm_ecosystem({}, { signal: null }), /must point to an existing local directory/);

  const ok = makeStubbedHandlers({ ecosystemShared: shared, getCwd: () => REPO_ROOT });
  await ok.handlers.hm_ecosystem({}, { signal: null });
  assert.equal(fs.realpathSync(ok.calls.scanEcosystemAsync[0].cwd), fs.realpathSync(REPO_ROOT));
});

test('#285 R2 P2: hm_backups_list reads the legacy store read-only when the canonical store is missing (e2e)', { skip: process.platform === 'win32' }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-legacy-'));
  try {
    const { env } = makeIsolatedEnv(tmpDir);
    delete env.HM_BACKUP_DIR;
    delete env.HM_CONFIG_DIR;
    const legacyStore = path.join(env.XDG_CONFIG_HOME, 'harness-manager', 'backups');
    const canonicalCfg = path.join(env.XDG_CONFIG_HOME, 'harness-mgr');
    const srcFile = path.join(tmpDir, 'home', '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(srcFile), { recursive: true });
    fs.writeFileSync(srcFile, '{"a":1}\n');
    // Seed the legacy store from a child process so the snapshot only ever sees the isolated HOME.
    const seed = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { createBackupSnapshot } from ${JSON.stringify(new URL('../src/backup.js', import.meta.url).href)};
         const r = createBackupSnapshot({ backupDir: process.argv[1], trigger: 'manual', note: 'legacy' });
         process.stdout.write(JSON.stringify({ ok: r.ok, entries: r.snapshot?.entries?.length ?? 0, error: r.error || null }));`,
        legacyStore,
      ],
      { env, encoding: 'utf8', timeout: 20000 }
    );
    assert.equal(seed.status, 0, seed.stderr);
    assert.equal(JSON.parse(seed.stdout).ok, true, seed.stdout);
    const call = (id, args) =>
      formatJsonRpcFrame({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'hm_backups_list', arguments: args } }, 'newline');

    const res = await runMcpSubprocess(call(1, {}), env, [], 30000);
    assert.equal(res.code, 0, res.stderr);
    const payload = frameById(parseAllStdioFrames(res.stdout).messages, 1).msg.result.structuredContent;
    assert.equal(payload.legacyStore, true, JSON.stringify(payload).slice(0, 400));
    assert.equal(payload.migrationPending, true);
    assert.match(payload.storeDir, /harness-manager[\\/]backups$/);
    assert.equal(payload.totalSnapshots, 1, 'the legacy snapshot is listed');
    assert.equal(payload.snapshots[0].note, 'legacy');
    assert.equal(fs.existsSync(canonicalCfg), false, 'listing must not migrate or create the canonical store');
    assert.equal(fs.existsSync(legacyStore), true, 'legacy store is left in place');

    // Explicit override: the legacy store is never consulted
    const overridden = await runMcpSubprocess(call(2, {}), { ...env, HM_BACKUP_DIR: path.join(tmpDir, 'explicit-store') }, [], 30000);
    assert.equal(overridden.code, 0, overridden.stderr);
    const payload2 = frameById(parseAllStdioFrames(overridden.stdout).messages, 2).msg.result.structuredContent;
    assert.equal(payload2.legacyStore, false);
    assert.equal(payload2.totalSnapshots, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---- Round 3 review findings ----

test('#285 R3 P1: hm_ecosystem returns only the origin of HTTP(S) MCP endpoints (url, target, nested mcpGroups entries)', async () => {
  const token = ['cap', 'path', 'segment', 'zz9'].join('_'); // synthetic, assembled to stay clear of secret scanners
  const remote = {
    name: 'hosted',
    transport: 'http',
    url: `https://mcp.example.test:8443/v1/${token}/sse?key=${token}#${token}`,
    target: `https://user:${token}@mcp.example.test:8443/v1/${token}/sse`,
    status: 'ok',
  };
  const local = { name: 'local', transport: 'stdio', command: 'npx', url: null, target: 'npx', status: 'ok' };
  const eco = {
    mcpServers: [remote, local],
    mcpGroups: [{ canonicalName: 'hosted', transport: 'http', entries: [remote] }, { canonicalName: 'local', entries: [local] }],
  };
  const shared = await import('../src/ecosystem/shared.js');
  const { handlers } = makeStubbedHandlers({ ecosystemShared: shared, ecosystem: { scanEcosystemAsync: async () => eco } });
  for (const section of ['all', 'mcp']) {
    const res = await handlers.hm_ecosystem({ cwd: REPO_ROOT, section }, { signal: null });
    assert.equal(JSON.stringify(res).includes(token), false, `${section}: no path/query/userinfo token survives`);
    assert.equal(res.mcpServers[0].url, 'https://mcp.example.test:8443');
    assert.equal(res.mcpServers[0].target, 'https://mcp.example.test:8443');
    assert.equal(res.mcpGroups[0].entries[0].url, 'https://mcp.example.test:8443');
    assert.equal(res.mcpGroups[0].entries[0].target, 'https://mcp.example.test:8443');
    assert.deepEqual(res.mcpServers[1], local, 'stdio targets are unchanged');
  }
  assert.equal(remote.url.includes(token), true, 'scan result is not mutated');
  assert.equal(mcpEndpointOrigin('HTTP://h.test/secret'), 'http://h.test');
  assert.equal(mcpEndpointOrigin(`https://[bad/${token}`), '(redacted url)');
  assert.equal(mcpEndpointOrigin('(missing url)'), '(missing url)');
});

test('#285 R3 P1: action projection never copies raw args (custom harness `-p <password>`)', async () => {
  const password = 'hunter2_custom_pw';
  const harness = {
    id: 'custom-y',
    name: 'Custom Y',
    installed: true,
    updateAction: { label: 'Update', cmd: 'ytool', args: ['login', '-p', password, `--pw=${password}`], type: 'custom' },
    doctorAction: { label: 'Doctor', cmd: 'ytool', args: [password] },
  };
  const { handlers } = makeStubbedHandlers({
    scanner: { scanHostHarnesses: async () => ({ harnesses: [harness], artifacts: [] }), scanLeftoverArtifacts: () => [] },
  });
  const status = await handlers.hm_status({}, { signal: null });
  assert.equal(JSON.stringify(status).includes(password), false);
  assert.deepEqual(status.harnesses[0].updateAction, { label: 'Update', cmd: 'ytool', type: 'custom' });
  assert.deepEqual(status.harnesses[0].doctorAction, { label: 'Doctor', cmd: 'ytool' });
  assert.equal('args' in projectHarnessRecord(harness).updateAction, false);
});

test('#285 R3 P2: tool call + ping + cancellation in ONE chunk with maxQueuedResponses: 1 cancels immediately', async () => {
  const run = async (payload) => {
    const input = new PassThrough();
    let aborted = false;
    let started = false;
    const done = runStdioMcpServer({
      input,
      output: new PassThrough().resume(),
      stderr: new PassThrough(),
      guardConsole: false,
      maxQueuedResponses: 1,
      toolHandlers: {
        hm_ps: (_args, { signal }) =>
          new Promise((_resolve, reject) => {
            started = true;
            signal.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('cancelled'));
            });
          }),
      },
    });
    input.write(payload);
    await settle();
    const state = { started, aborted };
    input.end();
    await done;
    return state;
  };
  const frame = (msg) => formatJsonRpcFrame(msg, 'newline');
  const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hm_ps', arguments: {} } };
  const ping = { jsonrpc: '2.0', id: 2, method: 'ping' };
  const cancel = { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } };
  assert.deepEqual(await run(frame(call) + frame(ping) + frame(cancel)), { started: true, aborted: true }, 'single request');
  // The tool call is not the first batch entry: its id is tracked from batch admission (R4), so the
  // cancellation lands while it still waits and it never starts.
  assert.deepEqual(
    await run(frame([{ jsonrpc: '2.0', id: 9, method: 'ping' }, call]) + frame(ping) + frame(cancel)),
    { started: false, aborted: false },
    'batched request'
  );
});

test('#285 R3 P2: session shutdown stops the remaining batch entries', async () => {
  // Direct: an aborted session signal dispatches nothing more.
  const started = [];
  const session = new AbortController();
  const server = createMcpServer({
    toolHandlers: {
      hm_ps: async () => {
        started.push('ps');
        session.abort(new Error('Server shutting down'));
        return {};
      },
      hm_status: async () => (started.push('status'), {}),
    },
  });
  const batch = [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hm_ps', arguments: {} } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hm_status', arguments: {} } },
    { jsonrpc: '2.0', id: 3, method: 'ping' },
  ];
  const res = await server.handleMessage(batch, { signal: session.signal });
  assert.deepEqual(started, ['ps']);
  assert.deepEqual(res.map((r) => r.id), [1]);
  assert.equal(res[0].result.isError, true, 'the entry that was running when the session aborted is not a success');

  // Stdio: closing stdout aborts the session even though no external abort signal exists.
  const input = new PassThrough();
  const output = new PassThrough();
  const stdioStarted = [];
  const done = runStdioMcpServer({
    input,
    output,
    stderr: new PassThrough(),
    guardConsole: false,
    toolHandlers: {
      hm_ps: (_args, { signal }) =>
        new Promise((resolve) => {
          stdioStarted.push('ps');
          signal.addEventListener('abort', () => resolve({}));
        }),
      hm_status: async () => (stdioStarted.push('status'), {}),
    },
  });
  input.write(formatJsonRpcFrame(batch, 'newline'));
  await settle();
  output.destroy();
  await done;
  await settle();
  assert.deepEqual(stdioStarted, ['ps'], 'no batch entry starts after stdout closed');
});

test('#285 R3 P2: a handler that returns after its request was aborted is reported as an error, never as an empty success', async () => {
  const server = createMcpServer({
    toolHandlers: {
      // Mirrors scanEcosystemAsync: resolves with empty collections on abort instead of rejecting.
      hm_ecosystem: (_args, { signal }) =>
        new Promise((resolve) => signal.addEventListener('abort', () => resolve({ mcpServers: [], skills: [] }))),
    },
  });
  const pending = server.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'hm_ecosystem', arguments: {} } });
  await settle(5);
  await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 5 } });
  const res = await pending;
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /Cancelled by client/);
  assert.equal('structuredContent' in res.result, false);
});

test('#285 R3 P2: maxQueuedResponses backpressure applies while a stdin chunk is parsed', async () => {
  // Parser: stops at capacity, keeps the rest as bytes, and continues on resume().
  const seen = [];
  let capacity = 2;
  const parser = createJsonRpcMessageParser({
    onMessage: (msg) => seen.push(msg.id),
    onError: (err) => assert.fail(err.message),
    isPaused: () => seen.length >= capacity,
    maxMessageBytes: 64,
  });
  let chunk = '';
  for (let i = 0; i < 10; i++) chunk += formatJsonRpcFrame({ jsonrpc: '2.0', id: i, method: 'ping' }, i % 2 ? 'content-length' : 'newline');
  parser.push(chunk); // far larger than maxMessageBytes: complete frames never trip the buffer cap while paused
  assert.deepEqual(seen, [0, 1]);
  capacity = 5;
  parser.resume();
  assert.deepEqual(seen, [0, 1, 2, 3, 4]);
  capacity = 100;
  parser.resume();
  assert.deepEqual(seen, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

  // Stdio: with the output blocked, only a bounded number of requests is dispatched from one chunk.
  const input = new PassThrough();
  const { output, written, release } = makeHeldOutput();
  const dispatched = [];
  const done = runStdioMcpServer({
    input,
    output,
    stderr: new PassThrough(),
    guardConsole: false,
    maxQueuedResponses: 3,
    debugLog: (event) => event === 'mcp:initialized' && dispatched.push(event),
  });
  let payload = '';
  for (let i = 0; i < 40; i++) {
    payload += formatJsonRpcFrame({ jsonrpc: '2.0', id: i, method: 'ping' }, 'newline');
    payload += formatJsonRpcFrame({ jsonrpc: '2.0', method: 'notifications/initialized' }, 'newline');
  }
  input.write(payload);
  input.end(JSON.stringify({ jsonrpc: '2.0', id: 40, method: 'ping' })); // unterminated tail, flushed at EOF
  await settle();
  // 3 requests dispatched + at most 3 queued + 1 held => at most 2 * 3 notifications queued, the rest unparsed.
  assert.ok(dispatched.length <= 3 + 3 + 1 + 6, `parsed ahead of capacity: ${dispatched.length} notifications dispatched`);
  assert.equal(input.isPaused(), true, 'stdin is paused while buffered bytes wait for capacity');
  release();
  await done;
  const { messages, errors } = parseAllStdioFrames(Buffer.concat(written));
  assert.deepEqual(errors, []);
  assert.deepEqual(messages.map((m) => m.msg.id), Array.from({ length: 41 }, (_v, i) => i), 'buffered frames are parsed in order as capacity frees up');
  assert.equal(dispatched.length, 40);
});

test('#285 R3 P2: workspace cwd keeps significant whitespace on POSIX; blank cwd is rejected', { skip: process.platform === 'win32' }, async () => {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-ws-')));
  try {
    const spaced = path.join(tmpDir, ' proj ');
    fs.mkdirSync(spaced);
    const shared = await import('../src/ecosystem/shared.js');
    const { handlers, calls } = makeStubbedHandlers({ ecosystemShared: shared });
    await handlers.hm_ecosystem({ cwd: spaced }, { signal: null });
    assert.equal(calls.scanEcosystemAsync[0].cwd, spaced, 'the untrimmed directory is the one scanned');
    await assert.rejects(handlers.hm_ecosystem({ cwd: '   ' }, { signal: null }), /must be a non-empty local directory path/);
    const viaDefault = makeStubbedHandlers({ ecosystemShared: shared, getCwd: () => spaced });
    await viaDefault.handlers.hm_ecosystem({}, { signal: null });
    assert.equal(viaDefault.calls.scanEcosystemAsync[0].cwd, spaced);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#285 R3 P2: hm_status reports unmeasured install sizes as null, not 0', async () => {
  const harness = {
    id: 'claude',
    installed: true,
    sizeBytes: 0,
    duplicates: [{ path: '/a/claude', sizeBytes: 0 }],
    npmInstalls: [{ path: '/b/claude', sizeBytes: 0 }],
  };
  const { handlers } = makeStubbedHandlers({
    scanner: {
      scanHostHarnesses: async () => ({ harnesses: [harness, { id: 'absent', installed: false }], artifacts: [] }),
      scanLeftoverArtifacts: () => [{ path: '/tmp/x.bak', sizeBytes: 0 }],
    },
  });
  const status = await handlers.hm_status({}, { signal: null });
  assert.equal(status.harnesses[0].sizeBytes, null);
  assert.equal(status.harnesses[0].duplicates[0].sizeBytes, null);
  assert.equal(status.harnesses[0].npmInstalls[0].sizeBytes, null);
  assert.equal('sizeBytes' in status.harnesses[1], false);
  assert.equal(status.artifacts[0].sizeBytes, 0, 'artifact sizes ARE measured and stay numeric');
});

test('#285 R3 P2: startup wait rejects on early child exit and on its deadline instead of hanging', { skip: process.platform === 'win32' }, async () => {
  const quick = spawn(process.execPath, ['-e', 'process.exit(3)'], { stdio: ['pipe', 'pipe', 'pipe'] });
  await assert.rejects(waitForChildStartup(quick, () => {}), /exited before startup \(code 3/);
  // #431: disposable fixture, force-killed below; keep it out of V8 coverage
  const silent = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { env: withoutV8Coverage(), stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    await assert.rejects(waitForChildStartup(silent, () => {}, 150), /did not start within 150ms/);
  } finally {
    silent.kill('SIGKILL');
  }
});

test('#285 R4 P1: hm_ecosystem hook records keep only the origin (HTTP/WS) or the command basename (executable)', async () => {
  const secret = ['hook', 'opaque', 'x'.repeat(18)].join('-');
  const hooks = [
    { id: 'h1', kind: 'hook', type: 'http', name: 'PostToolUse', command: `https://user:${secret}@hooks.example.test:8443/in/${secret}?k=${secret}#${secret}` },
    { id: 'h2', kind: 'hook', type: 'http', name: 'Stop', url: `wss://ws.example.test/socket/${secret}` },
    { id: 'h3', kind: 'hook', type: 'command', name: 'PreToolUse', command: `DEPLOY_KEY=${secret} "/opt/my tools/notify.sh" --api-key ${secret} -p ${secret} ${secret}` },
    { id: 'h4', kind: 'hook', name: 'curl', command: `curl -H "X-Opaque: ${secret}" https://example.test/${secret}` },
    { id: 'h5', kind: 'hook', name: 'bare', command: secret + '=' + secret },
    { id: 'h6', kind: 'hook', type: 'prompt', name: 'prompt', command: null, _rawSig: secret },
  ];
  const { handlers } = makeStubbedHandlers({
    ecosystemShared: await import('../src/ecosystem/shared.js'),
    getCwd: () => REPO_ROOT,
    ecosystem: { scanEcosystemAsync: async () => ({ hooks }) },
  });
  for (const section of ['hooks', 'all']) {
    const res = await handlers.hm_ecosystem({ section }, { signal: null });
    assert.equal(JSON.stringify(res).includes(secret), false, `${section}: no hook argument, path, query, or userinfo leaks`);
    assert.equal(res.summary.hooks, hooks.length);
    assert.deepEqual(
      res.hooks.map((h) => h.command ?? h.url ?? null),
      ['https://hooks.example.test:8443', 'wss://ws.example.test', 'notify.sh', 'curl', '(redacted command)', null]
    );
    assert.equal('_rawSig' in res.hooks[5], false);
    assert.equal(res.hooks[2].name, 'PreToolUse', 'non-command fields are kept');
  }
  assert.equal(projectHookRecord({ command: 'C:\\Tools\\hook.exe /token abc' }).command, 'hook.exe');
});

test('#285 R4 P1: custom installer command strings never reach hm_status / hm_discover', async () => {
  const secret = ['inst', 'opaque', 'y'.repeat(18)].join('-');
  const line = `curl -fsSL https://example.test/install.sh?t=${secret} | REG_KEY=${secret} bash`;
  const { getEffectiveCatalog } = await import('../src/catalog.js');
  const custom = getEffectiveCatalog([{ id: 'custom-z', name: 'Custom Z', wslInstall: line }]).find((h) => h.id === 'custom-z');
  assert.equal(custom.custom, true);
  const record = {
    ...custom,
    installed: false,
    // Shape built by `resolveInstallAction` / `resolveHarnessDiscoverInstall`.
    defaultInstall: { label: line, cmd: 'bash', args: ['-lc', line] },
    updateAction: { label: line, cmd: line, type: 'custom', args: [] },
    discoverKind: 'cli',
  };
  const builtin = {
    id: 'codex',
    name: 'Codex',
    wslInstall: 'npm install -g @openai/codex@latest',
    defaultInstall: { label: 'npm install -g @openai/codex@latest', cmd: 'npm', args: ['install', '-g', '@openai/codex@latest'] },
    discoverKind: 'cli',
  };
  const { handlers } = makeStubbedHandlers({
    scanner: { scanHostHarnesses: async () => ({ harnesses: [record, builtin], artifacts: [] }), scanLeftoverArtifacts: () => [] },
    discover: {
      buildDiscoverCatalog: () => [record, builtin],
      filterDiscoverBySkillCategory: (items) => items,
      applyDiscoverCategoryLimit: (items) => items,
    },
  });
  const status = await handlers.hm_status({ includeUtilities: false, includeEcosystemSummary: false }, { signal: null });
  const discover = await handlers.hm_discover({}, { signal: null });
  for (const [name, payload, rows] of [['hm_status', status, status.harnesses], ['hm_discover', discover, discover.items]]) {
    const text = JSON.stringify(payload);
    assert.equal(text.includes(secret), false, `${name}: no custom installer text`);
    assert.equal(text.includes('example.test/install.sh'), false, `${name}: no custom installer line`);
    const [c, b] = rows;
    assert.equal('wslInstall' in c, false);
    assert.equal(c.custom, true);
    assert.deepEqual(c.defaultInstall, { label: 'Custom command (hidden)', cmd: null });
    assert.equal(b.wslInstall, builtin.wslInstall, 'built-in catalog command stays visible');
    assert.deepEqual(b.defaultInstall, { label: builtin.defaultInstall.label, cmd: 'npm' });
  }
  assert.deepEqual(status.harnesses[0].updateAction, { type: 'custom', label: 'Custom command (hidden)', cmd: null });
});

test('#285 R4 P2: implicit workspace scans are disabled when the server cwd is remote/UNC or not a local directory', async () => {
  const shared = await import('../src/ecosystem/shared.js');
  for (const badCwd of ['\\\\fileserver\\share\\proj', '\\\\wsl.localhost\\Ubuntu\\home\\me', path.join(os.tmpdir(), 'hm-mcp-285-r4-missing')]) {
    const { handlers, calls } = makeStubbedHandlers({ ecosystemShared: shared, getCwd: () => badCwd });
    await handlers.hm_status({}, { signal: null });
    await handlers.hm_discover({}, { signal: null });
    assert.equal(calls.scanEcosystemAsync.length, 2);
    for (const opts of calls.scanEcosystemAsync) {
      assert.equal(opts.cwd, null, 'cwd: null disables workspace-scoped scans instead of defaulting to process.cwd()');
    }
  }
  const ok = makeStubbedHandlers({ ecosystemShared: shared, getCwd: () => REPO_ROOT });
  await ok.handlers.hm_status({}, { signal: null });
  await ok.handlers.hm_discover({}, { signal: null });
  for (const opts of ok.calls.scanEcosystemAsync) {
    assert.equal(fs.realpathSync(opts.cwd), fs.realpathSync(REPO_ROOT));
  }

  // The real scanners honour `cwd: null`: no workspace-scoped record comes back.
  const { scanSkills } = await import('../src/ecosystem/skills.js');
  const { scanHooksAndPlugins, scanRulesFiles } = await import('../src/ecosystem.js');
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-r4-home-'));
  try {
    const found = [
      ...scanSkills({ home: fakeHome, hermesHome: path.join(fakeHome, '.hermes'), cwd: null }),
      ...scanRulesFiles({ homeDir: fakeHome, cwd: null }),
      ...scanHooksAndPlugins({ homeDir: fakeHome, cwd: null }),
    ];
    assert.deepEqual(found.filter((it) => /workspace/i.test(String(it.scope || ''))), []);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('#285 R4 P2: a cancellation for a batch entry that has not started yet marks it cancelled and skips it', async () => {
  const started = [];
  let releaseFirst;
  const server = createMcpServer({
    toolHandlers: {
      hm_ps: () => new Promise((resolve) => (started.push('ps'), (releaseFirst = () => resolve({})))),
      hm_status: async () => (started.push('status'), {}),
      hm_discover: async () => (started.push('discover'), {}),
    },
  });
  const batch = [
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hm_ps', arguments: {} } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hm_status', arguments: {} } },
    { jsonrpc: '2.0', id: '2', method: 'tools/call', params: { name: 'hm_discover', arguments: {} } },
  ];
  const running = server.handleMessage(batch);
  await settle(5);
  assert.deepEqual(started, ['ps']);
  assert.equal(server.isInflight(2), true, 'a waiting batch entry is addressable by its id');
  assert.equal(server.isInflight('2'), true);
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }), null);
  releaseFirst();
  const res = await running;
  assert.deepEqual(started, ['ps', 'discover'], 'entry #2 never starts; string id "2" is a different request');
  assert.deepEqual(res.map((r) => r.id), [1, 2, '2']);
  assert.equal(res[0].result.isError, false);
  assert.equal(res[1].error.code, JSON_RPC_ERRORS.REQUEST_CANCELLED);
  assert.equal(res[2].result.isError, false);
  assert.equal(server.isInflight(2), false, 'batch bookkeeping is released');
  assert.equal(server.isInflight('2'), false);

  // Stdio: the cancellation arrives as its own frame while entry #1 runs.
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', (c) => chunks.push(c));
  const stdioStarted = [];
  let releaseStdio;
  const done = runStdioMcpServer({
    input,
    output,
    stderr: new PassThrough(),
    guardConsole: false,
    maxQueuedResponses: 1,
    toolHandlers: {
      hm_ps: () => new Promise((resolve) => (stdioStarted.push('ps'), (releaseStdio = () => resolve({})))),
      hm_status: async () => (stdioStarted.push('status'), {}),
    },
  });
  input.write(formatJsonRpcFrame(batch.slice(0, 2), 'newline'));
  input.write(formatJsonRpcFrame({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }, 'newline'));
  await settle();
  releaseStdio();
  await settle();
  input.end();
  await done;
  assert.deepEqual(stdioStarted, ['ps']);
  const frames = parseAllStdioFrames(Buffer.concat(chunks)).messages.map((m) => m.msg);
  const batchRes = frames.find((f) => Array.isArray(f));
  assert.equal(batchRes[1].error.code, JSON_RPC_ERRORS.REQUEST_CANCELLED);
});

test('#285 R4 P2: hm_doctor({ project: true }) passes its signal to the audit and is interruptible', async () => {
  const shared = await import('../src/ecosystem/shared.js');
  const seen = [];
  const handlers = createDefaultToolHandlers({
    loadModule: async (key) => {
      if (key !== 'ecosystemShared') throw new Error(`unexpected module load: ${key}`);
      return shared;
    },
    loadConfig: () => ({}),
    getCwd: () => REPO_ROOT,
    runProjectDoctorAudit: (opts) =>
      new Promise((resolve) => {
        seen.push(opts);
        opts.signal.addEventListener('abort', () => resolve({ exitCode: 0, cwd: opts.cwd, summary: {}, items: [] }));
      }),
  });
  const ctrl = new AbortController();
  const running = handlers.hm_doctor({ project: true }, { signal: ctrl.signal });
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].signal, ctrl.signal);
  ctrl.abort(new Error('Cancelled by client'));
  await assert.rejects(running, /Cancelled by client/, 'an aborted audit is never reported as a result');

  // Already-cancelled request: the audit never starts.
  const pre = new AbortController();
  pre.abort(new Error('Cancelled by client'));
  await assert.rejects(handlers.hm_doctor({ project: true }, { signal: pre.signal }), /Cancelled by client/);
  assert.equal(seen.length, 1);

  // Real audit: an abort raised while Git runs rejects the audit and reaches the Git subprocesses.
  const { runProjectDoctorAudit, checkGitignoreLeaksAsync } = await import('../src/project-audit.js');
  const aborted = new AbortController();
  aborted.abort(new Error('Cancelled by client'));
  await assert.rejects(runProjectDoctorAudit({ cwd: REPO_ROOT, format: 'json', signal: aborted.signal }), /Cancelled by client/);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-r4-git-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
    fs.writeFileSync(path.join(repo, 'CLAUDE.local.md'), 'local\n');
    const leak = await checkGitignoreLeaksAsync(repo, { signal: aborted.signal });
    assert.equal(leak.usedFallback, true, 'aborted Git subprocesses do not report a Git-backed result');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('#285 R4 P2: shutdown grace expiry settles a blocked write and removes its drain/close/error listeners', async () => {
  const input = new PassThrough();
  // write() reports backpressure and never calls back or drains.
  const output = new Writable({ highWaterMark: 1, write() {} });
  const baseline = { drain: output.listenerCount('drain'), close: output.listenerCount('close'), error: output.listenerCount('error') };
  const ctrl = new AbortController();
  const done = runStdioMcpServer({
    input,
    output,
    stderr: new PassThrough(),
    guardConsole: false,
    signal: ctrl.signal,
    shutdownWriteGraceMs: 20,
  });
  input.write(formatJsonRpcFrame({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'newline'));
  await settle();
  assert.equal(output.listenerCount('drain'), baseline.drain + 1, 'the blocked write waits for drain');
  ctrl.abort();
  await done;
  await settle(5);
  assert.deepEqual(
    { drain: output.listenerCount('drain'), close: output.listenerCount('close'), error: output.listenerCount('error') },
    baseline,
    'no write or server listener stays on the output after shutdown'
  );
});

test('#285 R4 P2: finite numeric token COUNT metadata survives redaction; credential-named fields do not', () => {
  const opaque = ['count', 'opaque', 'z'.repeat(18)].join('-');
  const out = redactPayloadDeep({
    estimatedTokens: 1234,
    warnTokens: 8000,
    errorTokens: 0,
    max_tokens: 4096,
    tokenCount: 7,
    nested: [{ rawTokens: 42.5 }],
    // Not counts: strings, non-finite numbers, and credential-style names.
    labelTokens: opaque,
    infiniteTokens: Infinity,
    accessTokens: 123456,
    apiToken: 123456,
    token: 123456,
    tokens: 123456,
    password: 123456,
  });
  assert.deepEqual(
    { a: out.estimatedTokens, b: out.warnTokens, c: out.errorTokens, d: out.max_tokens, e: out.tokenCount, f: out.nested[0].rawTokens },
    { a: 1234, b: 8000, c: 0, d: 4096, e: 7, f: 42.5 }
  );
  for (const key of ['labelTokens', 'infiniteTokens', 'accessTokens', 'apiToken', 'token', 'tokens', 'password']) {
    assert.equal(out[key], '[REDACTED]', key);
  }
});

test('#285 R5 P1: shell-line actions (updateOverrides on a built-in harness) and custom doctor targets are hidden', async () => {
  const secret = ['ovr', 'opaque', 'q'.repeat(18)].join('-');
  const line = `mytool upgrade -p ${secret}`;
  const builtin = {
    id: 'claude',
    name: 'Claude Code',
    installed: true,
    wslInstall: 'curl -fsSL https://claude.ai/install.sh | bash',
    // Shapes built by `scanHostHarnesses` for `cfg.updateOverrides[id]` and by `resolveInstallAction`.
    updateAction: { label: line, cmd: 'bash', args: ['-lc', line] },
    repairAction: { label: line, cmd: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: ['-NoProfile', '-Command', line] },
    defaultInstall: { label: 'curl -fsSL https://claude.ai/install.sh | bash', cmd: 'bash', args: ['-lc', 'curl -fsSL https://claude.ai/install.sh | bash'] },
    doctorAction: { label: 'claude doctor', cmd: 'claude', args: ['doctor'] },
  };
  const custom = { id: 'custom-d', name: 'Custom D', custom: true, installed: true, doctorAction: { cmd: 'dtool', args: ['check', secret] } };
  const hidden = { label: 'Custom command (hidden)', cmd: null };
  const projected = projectHarnessRecord(builtin);
  assert.deepEqual(projected.updateAction, hidden);
  assert.deepEqual(projected.repairAction, hidden);
  assert.deepEqual(projected.defaultInstall, { label: builtin.wslInstall, cmd: 'bash' }, 'the public catalog line stays visible');
  assert.deepEqual(projected.doctorAction, { label: 'claude doctor', cmd: 'claude' });

  const targets = [builtin, custom].map((h) => ({
    id: h.id,
    name: h.name,
    // Shape built by `getBatchNativeDoctorTargets`: a missing label is generated from cmd + every arg.
    doctorAction: { label: h.doctorAction.label || [h.doctorAction.cmd, ...h.doctorAction.args].join(' '), cmd: h.doctorAction.cmd, args: h.doctorAction.args },
    harness: h,
  }));
  targets.push({ id: 'orphan', name: 'Orphan', doctorAction: { label: `orphan ${secret}`, cmd: 'orphan', args: [] } });
  const { handlers } = makeStubbedHandlers({
    ecosystemShared: await import('../src/ecosystem/shared.js'),
    getCwd: () => REPO_ROOT,
    scanner: { scanHostHarnesses: async () => ({ harnesses: [builtin, custom], artifacts: [] }), scanLeftoverArtifacts: () => [] },
    doctorWorker: { runDoctorDiagnosticsAsync: async () => ({ items: [], nativeDoctorTargets: targets }) },
  });
  const status = await handlers.hm_status({ includeUtilities: false, includeEcosystemSummary: false }, { signal: null });
  const doctor = await handlers.hm_doctor({}, { signal: null });
  assert.equal(JSON.stringify(status).includes(secret), false, 'hm_status');
  assert.equal(JSON.stringify(doctor).includes(secret), false, 'hm_doctor');
  assert.deepEqual(doctor.nativeDoctorTargets.map((t) => t.command), ['claude doctor', 'Custom command (hidden)', 'Custom command (hidden)']);
});

test('#285 R5 P1: hook command reduction fails closed on quoting it cannot resolve', () => {
  const secret = ['p12', 'opaque', 'w'.repeat(18)].join('-');
  const q = '"';
  const cases = [
    [`P12_PASS=${q}${secret} two ${secret}${q} notify --x ${secret}`, 'notify'],
    [`A='${secret} b' B=${secret} /usr/local/bin/notify ${secret}`, 'notify'],
    [`A=${secret}\\ ${secret} run-hook`, 'run-hook'],
    [`${q}/opt/my tools/n.sh${q} -p ${secret}`, 'n.sh'],
    [`P12_PASS=${q}${secret} ${secret} notify`, '(redacted command)'],
    [`A=1 $(printf ${secret}) x`, '(redacted command)'],
    [`\`${secret}\` x`, '(redacted command)'],
    [`${secret}\\ ${secret} x`, '(redacted command)'],
    [`A=${secret}`, '(redacted command)'],
  ];
  for (const [command, expected] of cases) {
    const out = projectHookRecord({ command }).command;
    assert.equal(out, expected, command.replaceAll(secret, 'S'));
    assert.equal(out.includes(secret), false);
  }
});

test('#285 R5 P2: a cancellation later in the same batch cancels its target without waiting for it', async () => {
  const started = [];
  const server = createMcpServer({
    toolHandlers: {
      // Would never settle: the batch must not wait for it before it reads the cancellation.
      hm_ps: (_args, { signal }) => new Promise((resolve) => (started.push('ps'), signal.addEventListener('abort', () => resolve({})))),
      hm_status: async () => (started.push('status'), {}),
    },
  });
  const call = (id, name) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } });
  const cancel = (requestId) => ({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } });
  const res = await Promise.race([
    server.handleMessage([call(1, 'hm_ps'), cancel(1), call(1, 'hm_status'), { jsonrpc: '2.0', id: 5, method: 'ping' }]),
    settle(2000).then(() => 'timeout'),
  ]);
  assert.notEqual(res, 'timeout');
  assert.deepEqual(started, ['status'], 'the cancelled entry never starts; the later entry that reuses the id still runs');
  assert.deepEqual(res.map((r) => [r.id, r.error?.code ?? null]), [[1, JSON_RPC_ERRORS.REQUEST_CANCELLED], [1, null], [5, null]]);
  assert.equal(server.isInflight(1), false);
});

test('#285 R5 P2: the server reports a forced shutdown only when a write stayed blocked past the grace period', async () => {
  for (const blocked of [true, false]) {
    const input = new PassThrough();
    const output = blocked ? new Writable({ highWaterMark: 1, write() {} }) : new PassThrough().resume();
    const ctrl = new AbortController();
    const done = runStdioMcpServer({
      input,
      output,
      stderr: new PassThrough(),
      guardConsole: false,
      signal: ctrl.signal,
      shutdownWriteGraceMs: 20,
    });
    input.write(formatJsonRpcFrame({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'newline'));
    await settle();
    ctrl.abort();
    assert.deepEqual(await done, { forcedShutdown: blocked });
  }
});

test('#285 R5 P2: an unread stdout pipe cannot keep `hm mcp-server` alive after SIGTERM or after stdin ends', { skip: process.platform === 'win32' }, async () => {
  for (const mode of ['sigterm', 'stdin-end']) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-r5-pipe-'));
    let child = null;
    try {
      child = spawn(process.execPath, [BIN_PATH, 'mcp-server'], { env: makeIsolatedEnv(tmp).env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stderrText = '';
      child.stderr.on('data', (c) => (stderrText += c));
      child.stdin.on('error', () => {});
      const exited = new Promise((resolve) => child.once('exit', (code, sig) => resolve({ code, sig })));
      // Readiness: one protocol response proves the server (and its SIGTERM handler) is up.
      child.stdin.write(formatJsonRpcFrame({ jsonrpc: '2.0', id: 0, method: 'ping' }, 'newline'));
      const ready = await Promise.race([
        new Promise((resolve) => child.stdout.once('data', () => resolve('ready'))),
        exited.then(() => 'exited'),
        settle(10000).then(() => 'timeout'),
      ]);
      child.stdout.pause();
      assert.equal(ready, 'ready', `server did not start: ${stderrText}`);
      // Stop reading stdout, then flood it until the pipe is full and a write blocks.
      const list = formatJsonRpcFrame({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'newline');
      for (let i = 0; i < 400; i++) child.stdin.write(list);
      await settle(500);
      assert.equal(child.exitCode, null, 'still running with a blocked stdout write');
      if (mode === 'sigterm') child.kill('SIGTERM');
      else child.stdin.end();
      const outcome = await Promise.race([exited, settle(20000).then(() => 'still-alive')]);
      if (outcome === 'still-alive') child.kill('SIGKILL');
      assert.notEqual(outcome, 'still-alive', `${mode}: the process exits within the bounded grace period`);
      assert.equal(outcome.sig, null, `${mode}: exits through its own shutdown path, not by default signal termination`);
      if (mode === 'sigterm') assert.equal(outcome.code, 143);
    } finally {
      child?.kill('SIGKILL');
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test('#285 R5 P2: the project audit runs in a worker, returns its result, and rejects on abort', async () => {
  const { runProjectAuditInWorker } = await import('../src/mcp-server.js');
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-r5-audit-'));
  try {
    fs.writeFileSync(path.join(proj, 'AGENTS.md'), '# rules\n');
    const audit = await runProjectAuditInWorker({ cwd: proj, format: 'json', ci: false, failOn: 'error' }, null);
    assert.equal(typeof audit.exitCode, 'number');
    assert.equal(Array.isArray(audit.items), true);

    // The event loop stays free while the audit runs, and an abort rejects at once.
    const ctrl = new AbortController();
    const running = runProjectAuditInWorker({ cwd: proj, format: 'json' }, ctrl.signal);
    ctrl.abort(new Error('Cancelled by client'));
    await assert.rejects(running, /Cancelled by client/);

    const shared = await import('../src/ecosystem/shared.js');
    const handlers = createDefaultToolHandlers({
      loadModule: async () => shared,
      loadConfig: () => ({}),
      getCwd: () => proj,
    });
    const viaTool = await handlers.hm_doctor({ project: true }, { signal: null });
    assert.equal(viaTool.mode, 'project');
    assert.deepEqual(viaTool.summary, audit.summary);
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('#285 R5 P2: aborting the audit stops a Git subprocess that already started', { skip: process.platform === 'win32' }, async () => {
  const { checkGitignoreLeaksAsync } = await import('../src/project-audit.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-r5-git-'));
  try {
    const repo = path.join(tmp, 'repo');
    assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
    fs.writeFileSync(path.join(repo, 'CLAUDE.local.md'), 'local\n');
    // Git substitute OUTSIDE the repo: records its pid, then runs far past the test deadline.
    const marker = path.join(tmp, 'started');
    const fakeGit = path.join(tmp, 'fake-git');
    fs.writeFileSync(fakeGit, `#!/bin/sh\necho $$ >> "${marker}"\nexec sleep 60\n`, { mode: 0o755 });
    const ctrl = new AbortController();
    const startedAt = Date.now();
    const running = checkGitignoreLeaksAsync(repo, { gitBin: fakeGit, signal: ctrl.signal, timeoutMs: 30000 });
    while (!fs.existsSync(marker) && Date.now() - startedAt < 5000) await settle(20);
    assert.equal(fs.existsSync(marker), true, 'the Git substitute started');
    await settle(50);
    const pids = fs.readFileSync(marker, 'utf8').trim().split(/\s+/).map(Number);
    ctrl.abort(new Error('Cancelled by client'));
    const report = await running;
    assert.ok(Date.now() - startedAt < 10000, 'the audit returns long before the subprocess timeout');
    assert.equal(report.usedFallback, true);
    await settle(200);
    for (const pid of pids) {
      assert.throws(() => process.kill(pid, 0), /ESRCH/, `git substitute ${pid} is gone`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#285 R5 P2: host doctor checks receive the exact validated cwd (significant whitespace kept)', { skip: process.platform === 'win32' }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-r5-ws-'));
  try {
    const spaced = path.join(base, 'repo ');
    fs.mkdirSync(spaced);
    fs.mkdirSync(path.join(base, 'repo'));
    const { handlers, calls } = makeStubbedHandlers({ ecosystemShared: await import('../src/ecosystem/shared.js') });
    await handlers.hm_doctor({ cwd: spaced }, { signal: null });
    assert.equal(calls.runDoctorDiagnosticsAsync[0].cwd, fs.realpathSync(spaced));
    const doctorSrc = readDoctorSources();
    assert.equal(/\bcwd\.trim\(\)\s*\?\s*(?:opts\.)?cwd\.trim\(\)/.test(doctorSrc), false, 'doctor checks do not trim a validated cwd');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('#285 R5 P3: an explicitly framed empty Content-Length body is a parse error; blank newline separators are ignored', () => {
  const { messages, errors } = parseAllStdioFrames(
    Buffer.from('Content-Length: 0\r\n\r\n' + 'Content-Length: 3\r\n\r\n \n ' + '\n\n' + formatJsonRpcFrame({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'newline'))
  );
  assert.deepEqual(errors.map((e) => [e.code, e.framing, e.fatal]), [
    [JSON_RPC_ERRORS.PARSE_ERROR, 'content-length', false],
    [JSON_RPC_ERRORS.PARSE_ERROR, 'content-length', false],
  ]);
  assert.deepEqual(messages.map((m) => m.msg.id), [1]);
});

test('#285 R6 P1: hm_doctor hook findings never carry the hook command line', async () => {
  const secret = ['hk', 'opaque', 'r'.repeat(18)].join('-');
  const command = `/missing/notify.sh ${secret}`;
  const hook = { id: 'h1', kind: 'hook', name: 'Stop', harness: 'claude', command, broken: true, issue: 'Hook script not found.' };
  const items = [
    // Shape built by `checkEcosystemHealth` for a broken hook.
    { key: 'hook-broken:h1', kind: 'hook-broken', severity: 'error', title: 'Hook Stop (claude)', subtitle: 'broken hook', detail: `Hook script not found. \u2014 ${command}`, harness: 'claude', hook },
    { key: 'hook-x:h1', kind: 'hook-timeout', severity: 'warn', title: `Hook ${command}`, subtitle: null, detail: `runs ${command} slowly`, hook },
  ];
  const { handlers } = makeStubbedHandlers({
    ecosystemShared: await import('../src/ecosystem/shared.js'),
    getCwd: () => REPO_ROOT,
    doctorWorker: { runDoctorDiagnosticsAsync: async () => ({ items }) },
  });
  const doctor = await handlers.hm_doctor({}, { signal: null });
  assert.equal(JSON.stringify(doctor).includes(secret), false);
  assert.equal(doctor.items[0].detail, 'Hook script not found.');
  assert.equal(doctor.items[1].detail, 'runs (command hidden) slowly');
});

test('#285 R6 P1: a substitution or grouping in a leading hook assignment fails closed', () => {
  const secret = ['sub', 'opaque', 'v'.repeat(18)].join('-');
  for (const command of [
    `VALUE=$(printf '${secret}') notify`,
    `VALUE=$(printf ${secret}) notify`,
    `VALUE=\`echo ${secret}\` notify`,
    `A=1 B=<(cat ${secret}) notify`,
    `(${secret}) x`,
    `${secret};notify`,
  ]) {
    const out = projectHookRecord({ command }).command;
    assert.equal(out, '(redacted command)', command.replaceAll(secret, 'S'));
  }
  assert.equal(projectHookRecord({ command: 'A=1 B="two words" /usr/bin/notify x' }).command, 'notify');
});

test('#285 R6 P2: a cancelled audit keeps its promise pending until the worker is gone', async () => {
  const { runProjectAuditInWorker } = await import('../src/mcp-server.js');
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-r6-audit-'));
  try {
    const ctrl = new AbortController();
    let settledAt = 0;
    const running = runProjectAuditInWorker({ cwd: proj, format: 'json' }, ctrl.signal).catch((err) => {
      settledAt = Date.now();
      return err;
    });
    ctrl.abort(new Error('Cancelled by client'));
    await Promise.resolve();
    assert.equal(settledAt, 0, 'not rejected synchronously on abort: the tool-call slot stays held');
    const err = await running;
    assert.match(err.message, /Cancelled by client/);
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('#285 R6 P2: the rules budget scan and the utility scan honour the validated cwd', { skip: process.platform === 'win32' }, async () => {
  const shared = await import('../src/ecosystem/shared.js');
  // hm_status passes the checked cwd (or null for a rejected one) to the utility scan.
  for (const [cwd, expected] of [['\\\\fileserver\\share\\proj', null], [REPO_ROOT, fs.realpathSync(REPO_ROOT)]]) {
    const { handlers, calls } = makeStubbedHandlers({ ecosystemShared: shared, getCwd: () => cwd });
    await handlers.hm_status({ includeEcosystemSummary: false }, { signal: null });
    const got = calls.getInstalledUtilitiesAsync[0].cwd;
    assert.equal(got === null ? null : fs.realpathSync(got), expected);
  }
  const { buildUtilityScanContext } = await import('../src/utilities.js');
  assert.doesNotThrow(() => buildUtilityScanContext({ cwd: null, cacheOnly: true }));

  // `repo` and `repo ` hold different instruction files: only the requested directory is audited.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-r6-ws-'));
  try {
    const plain = path.join(base, 'repo');
    const spaced = path.join(base, 'repo ');
    fs.mkdirSync(plain);
    fs.mkdirSync(spaced);
    fs.writeFileSync(path.join(plain, 'AGENTS.md'), 'plain marker\n'.repeat(4000));
    fs.writeFileSync(path.join(spaced, 'CLAUDE.md'), 'spaced\n');
    const { runProjectDoctorAudit } = await import('../src/project-audit.js');
    const text = JSON.stringify(await runProjectDoctorAudit({ cwd: spaced, format: 'json' }));
    assert.equal(text.includes('AGENTS.md'), false, 'no finding from the sibling directory without the trailing space');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('#285 R6 P2: after stdin ends, a blocked stdout write is bounded and the server still finishes', async () => {
  const input = new PassThrough();
  const output = new Writable({ highWaterMark: 1, write() {} });
  const startedAt = Date.now();
  const done = runStdioMcpServer({ input, output, stderr: new PassThrough(), guardConsole: false, shutdownWriteGraceMs: 20 });
  input.end(formatJsonRpcFrame({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'newline'));
  const res = await Promise.race([done, settle(3000).then(() => 'hung')]);
  assert.deepEqual(res, { forcedShutdown: true });
  assert.ok(Date.now() - startedAt >= 100, 'the write gets its drain period before the forced shutdown');

  // A responsive client still receives its final frame and gets a clean shutdown.
  const input2 = new PassThrough();
  const output2 = new PassThrough();
  const chunks = [];
  output2.on('data', (c) => chunks.push(c));
  const done2 = runStdioMcpServer({ input: input2, output: output2, stderr: new PassThrough(), guardConsole: false, shutdownWriteGraceMs: 20 });
  input2.end(formatJsonRpcFrame({ jsonrpc: '2.0', id: 7, method: 'ping' }, 'newline'));
  assert.deepEqual(await done2, { forcedShutdown: false });
  assert.equal(parseAllStdioFrames(Buffer.concat(chunks)).messages[0].msg.id, 7);
});

test('#285 R6 P3: an explicit HM_CONFIG_DIR disables the legacy backup-store fallback', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-r6-bk-'));
  const saved = { HM_BACKUP_DIR: process.env.HM_BACKUP_DIR, HM_CONFIG_DIR: process.env.HM_CONFIG_DIR };
  try {
    const canonical = path.join(tmp, 'cfg');
    const legacy = path.join(tmp, 'legacy');
    fs.mkdirSync(path.join(legacy, 'backups'), { recursive: true });
    const listed = [];
    const make = () =>
      makeStubbedHandlers({
        platform: { getConfigDir: () => canonical, getLegacyConfigDir: () => legacy },
        backup: {
          listBackupSnapshotsAsync: async (opts) => {
            listed.push(opts.backupDir || 'default');
            return { ok: true, storeDir: opts.backupDir || path.join(canonical, 'backups'), snapshots: [] };
          },
        },
      }).handlers;
    delete process.env.HM_BACKUP_DIR;
    delete process.env.HM_CONFIG_DIR;
    assert.equal((await make().hm_backups_list({}, { signal: null })).legacyStore, true, 'control: fallback applies with no override');
    process.env.HM_CONFIG_DIR = canonical;
    listed.length = 0;
    const res = await make().hm_backups_list({}, { signal: null });
    assert.equal(res.legacyStore, false);
    assert.equal(res.migrationPending, false);
    assert.deepEqual(listed, ['default']);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#285 R7 P1: URL-valued plugin names keep only their origin; Git is never resolved from the server checkout', async () => {
  const secret = ['cap', 'opaque', 'k'.repeat(18)].join('-');
  const rec = projectHookRecord({ id: 'plugin:opencode:Global:1', kind: 'plugin', name: `https://dl.example.test/p/${secret}/plugin.tgz?sig=${secret}`, note: `see wss://x.example.test:9/${secret} now` });
  assert.equal(JSON.stringify(rec).includes(secret), false);
  assert.equal(rec.name, 'https://dl.example.test');
  assert.equal(rec.note, 'see wss://x.example.test:9 now');

  if (process.platform === 'win32') return;
  // A `git` inside the SERVER's checkout (process cwd) is rejected even for another target repo.
  const { checkGitignoreLeaksAsync } = await import('../src/project-audit.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-r7-git-'));
  const marker = path.join(tmp, 'ran');
  const localGit = path.join(REPO_ROOT, 'test', `.r7-fake-git-${process.pid}`);
  // The exclusion under test is the PROCESS working directory: pin it to the checkout so the
  // result does not depend on where the test runner was started (#405).
  const savedCwd = process.cwd();
  process.chdir(REPO_ROOT);
  try {
    const repo = path.join(tmp, 'repo');
    assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
    fs.writeFileSync(path.join(repo, 'CLAUDE.local.md'), 'local\n');
    fs.writeFileSync(localGit, `#!/bin/sh\necho ran >> "${marker}"\n`, { mode: 0o755 });
    const report = await checkGitignoreLeaksAsync(repo, { gitBin: localGit });
    assert.equal(fs.existsSync(marker), false, 'the checkout-local executable never runs');
    assert.equal(report.fallbackReason, 'git binary unavailable');
  } finally {
    process.chdir(savedCwd);
    fs.rmSync(localGit, { force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#285 R7 P1: `cwd: null` skips checkout exclusions only for a cache-only utility scan', async () => {
  const { buildUtilityScanContext } = await import('../src/utilities.js');
  const repoBin = path.join(REPO_ROOT, 'node_modules', '.bin');
  const pathEnv = [repoBin, '/usr/bin'].join(path.delimiter);
  const saved = process.cwd();
  process.chdir(REPO_ROOT);
  try {
    const live = buildUtilityScanContext({ cwd: null, pathEnv });
    const liveDefault = buildUtilityScanContext({ pathEnv });
    assert.deepEqual(live.safeProbeDirs, liveDefault.safeProbeDirs, 'a live scan keeps the cwd fallback');
    assert.equal(live.safeProbeDirs.some((d) => d.startsWith(REPO_ROOT)), false, 'checkout-local PATH entries stay excluded from probes');
  } finally {
    process.chdir(saved);
  }
});

test('#285 R7 P2: desktop scans are metadata-only, the audit worker is an ES module, and unmeasured duplicate sizes are null', async () => {
  const { handlers, calls } = makeStubbedHandlers({
    ecosystemShared: await import('../src/ecosystem/shared.js'),
    getCwd: () => REPO_ROOT,
    doctorWorker: {
      runDoctorDiagnosticsAsync: async () => ({
        items: [
          { key: 'd1', kind: 'duplicate', severity: 'warn', title: 'dup', sizeBytes: 0 },
          { key: 'a1', kind: 'artifact', severity: 'info', title: 'art', sizeBytes: 0 },
          { key: 'a2', kind: 'artifact', severity: 'info', title: 'art', sizeBytes: 77 },
        ],
      }),
    },
  });
  await handlers.hm_status({ includeDesktop: true }, { signal: null });
  await handlers.hm_discover({}, { signal: null });
  const doctor = await handlers.hm_doctor({ includeDesktop: true }, { signal: null });
  assert.equal(calls.scanDesktopApps.length, 3);
  for (const opts of calls.scanDesktopApps) assert.equal(opts.noExec, true);
  assert.deepEqual(doctor.items.map((i) => i.sizeBytes), [null, 0, 77]);

  const { isLinuxZedEditorBinary } = await import('../src/desktop.js');
  const ran = [];
  const fakeFs = { ...fs, realpathSync: (p) => p, readFileSync: () => Buffer.from('\x7fELF'), openSync: () => { throw new Error('no'); } };
  isLinuxZedEditorBinary('/usr/bin/zed', { noExec: true, fs: fakeFs, desktopEntries: [], spawnSync: (...a) => (ran.push(a), { status: 0, stdout: 'Zed 1.0' }) });
  assert.deepEqual(ran, [], 'noExec never spawns the binary');

  // The worker has an explicit module format: it also runs under a parent started with --input-type=module.
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-285-r7-esm-'));
  try {
    const script = `import { runProjectAuditInWorker } from ${JSON.stringify(new URL('../src/mcp-server.js', import.meta.url).href)};
const audit = await runProjectAuditInWorker({ cwd: ${JSON.stringify(proj)}, format: 'json' }, null);
console.log('ITEMS', Array.isArray(audit.items));`;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30000 });
    assert.match(res.stdout, /ITEMS true/, res.stderr);
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test('#285 R7 P2: a write stalled behind paused stdin is bounded even when EOF is never seen', async () => {
  const input = new PassThrough();
  const output = new Writable({ highWaterMark: 1, write() {} });
  const done = runStdioMcpServer({
    input,
    output,
    stderr: new PassThrough(),
    guardConsole: false,
    maxQueuedResponses: 1,
    shutdownWriteGraceMs: 5,
  });
  const ping = (id) => formatJsonRpcFrame({ jsonrpc: '2.0', id, method: 'ping' }, 'newline');
  // Two chunks: the first blocks stdout and fills the inbox (stdin pauses), the second stays unread.
  input.write(ping(1) + ping(2) + ping(3) + ping(4));
  await settle(10);
  input.write(ping(5));
  // No `end()`: the server must stop on its own.
  assert.deepEqual(await Promise.race([done, settle(3000).then(() => 'hung')]), { forcedShutdown: true });
});

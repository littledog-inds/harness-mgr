// Unit & integration tests for Issue #676:
// - Zero-daemon `hm remote serve --stdio [--readonly]` NDJSON JSON-RPC 2.0 server & F1 RPCs (#669)
// - Named fleet host registry (`hm fleet add|list|remove|ping`) for SSH/WSL/Docker/URL targets
// - SSH `-a -o ForwardAgent=no -o BatchMode=yes`, `shell: false`, zero open sockets,
//   stopped WSL non-wakeup guard, OSC-52 sanitization, and strict HM_NO_REMOTE=1 kill-switch.

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate the test process from any ambient HM_NO_REMOTE lock or developer config.json.
const PROCESS_ISOLATION_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-676-proc-'));
const PROCESS_CONFIG_DIR = path.join(PROCESS_ISOLATION_ROOT, 'config');
const PROCESS_CACHE_DIR = path.join(PROCESS_ISOLATION_ROOT, 'cache');
fs.mkdirSync(PROCESS_CONFIG_DIR, { recursive: true });
fs.mkdirSync(PROCESS_CACHE_DIR, { recursive: true });
const SAVED_PROC_ENV = {
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
  HM_CACHE_DIR: process.env.HM_CACHE_DIR,
  HM_NO_REMOTE: process.env.HM_NO_REMOTE,
};
process.env.HM_CONFIG_DIR = PROCESS_CONFIG_DIR;
process.env.HM_CACHE_DIR = PROCESS_CACHE_DIR;
delete process.env.HM_NO_REMOTE;

after(() => {
  for (const [k, v] of Object.entries(SAVED_PROC_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(PROCESS_ISOLATION_ROOT);
});

import { sanitizeRemotePayload, sanitizeRemoteString } from '../../src/remote/sanitize.js';
import {
  STDIO_RPC_ERRORS,
  STDIO_RPC_METHODS,
  createStdioRpcDispatcher,
  runStdioRpcServer,
} from '../../src/remote/stdio-server.js';
import {
  addFleetHost,
  assertWindowsPrivateAclChain,
  formatFleetTargetSpec,
  getFleetHost,
  getFleetRegistryPath,
  listFleetHosts,
  parseFleetTargetSpec,
  readFleetRegistry,
  removeFleetHost,
  validateSshHost,
} from '../../src/fleet/registry.js';
import {
  buildFleetTransportCommand,
  callFleetTarget,
  openStdioRpcClient,
  resolveFleetWslExe,
} from '../../src/fleet/transport.js';
import { cmdFleet } from '../../src/cli/fleet.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(t, prefix = 'hm-676-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmTemp(dir));
  return dir;
}

function buildIsolatedEnv(dir, extra = {}) {
  const home = path.join(dir, 'home');
  const config = path.join(dir, 'config');
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    APPDATA: config,
    LOCALAPPDATA: cache,
    HM_CONFIG_DIR: config,
    HM_CACHE_DIR: cache,
    HM_OFFLINE: '1',
    HM_NO_PATH_CHECK: '1',
    HM_NO_DEPRECATION: '1',
    NO_COLOR: '1',
    ...extra,
  };
  delete env.HM_NO_REMOTE;
  delete env.HM_REMOTE_TOKEN;
  delete env.HM_REMOTE_URL;
  if ('HM_NO_REMOTE' in extra) env.HM_NO_REMOTE = extra.HM_NO_REMOTE;
  if ('HM_REMOTE_TOKEN' in extra) env.HM_REMOTE_TOKEN = extra.HM_REMOTE_TOKEN;
  return { home, config, cache, env };
}

/**
 * Create an in-memory fake ChildProcess backed by a real `runStdioRpcServer` instance so we can test
 * mocked SSH/WSL/Docker transport dispatch end-to-end without network or external daemons.
 */
function createMockStdioChild(serverOpts = {}) {
  const child = /** @type {any} */ (new EventEmitter());
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 424242;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.kill = (sig = 'SIGTERM') => {
    child.killed = true;
    child.signalCode = String(sig);
    child.stdin.end();
    child.stdout.end();
    child.emit('close', null, String(sig));
    return true;
  };

  runStdioRpcServer({
    input: child.stdin,
    output: child.stdout,
    stderr: child.stderr,
    ...serverOpts,
  })
    .then(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.exitCode = 0;
        child.stdout.end();
        child.emit('close', 0, null);
      }
    })
    .catch((err) => {
      child.stderr.write(`${err?.message || err}\n`);
      child.exitCode = err?.exitCode || 2;
      child.stdout.end();
      child.emit('close', child.exitCode, null);
    });

  return child;
}

// ---------------------------------------------------------------------------
// 1. Terminal escape / OSC-52 sanitization
// ---------------------------------------------------------------------------
test('#676 sanitize: strips OSC-52 clipboard, OSC-8 hyperlinks, CSI, DCS, C0/C1, and proto pollution keys', () => {
  const osc52Bel = 'hello\x1b]52;c;ZXZpbA==\x07world';
  const osc52St = 'before\x1b]52;c;ZXZpbA==\x1b\\after';
  const c1Osc = 'a\x9d52;c;ZXZpbA==\x9cb';
  const csi = '\x1b[31mred\x1b[0m\x9b2J';
  const dcs = 'x\x1bP+q544e\x1b\\y';

  assert.equal(sanitizeRemoteString(osc52Bel), 'helloworld');
  assert.equal(sanitizeRemoteString(osc52St), 'beforeafter');
  assert.equal(sanitizeRemoteString(c1Osc), 'ab');
  assert.equal(sanitizeRemoteString(csi), 'red');
  assert.equal(sanitizeRemoteString(dcs), 'xy');

  const dirty = JSON.parse('{"__proto__":{"polluted":true},"ok":"v\\u001b]52;c;YQ==\\u0007","nested":[{"k\\u001b[31m":"\\u001b]8;;https://evil\\u0007click\\u001b]8;;\\u0007"}]}');
  const clean = sanitizeRemotePayload(dirty);
  assert.equal(Object.prototype.hasOwnProperty.call(clean, '__proto__'), false);
  assert.equal(clean.ok, 'v');
  assert.deepEqual(clean.nested, [{ k: 'click' }]);
});

// ---------------------------------------------------------------------------
// 2. F1 typed read-only stdio RPC server: framing, redaction, validation
// ---------------------------------------------------------------------------
test('#676 stdio-server: serves all F1 read-only RPCs with deep redaction and OSC-52 stripping', async () => {
  const secretToken = 'sk-ant-api03-TESTCANARYSECRETVALUE1234567890abcdef';
  const oscPayload = 'claude\x1b]52;c;Y2xpcGJvYXJk\x07-code';
  const fakeHome = '/Users/canary-user-676';

  const toolHandlers = {
    hm_status: async () => ({
      harnesses: [{ id: 'claude', name: oscPayload, activePath: `${fakeHome}/.local/bin/claude`, env: { API_KEY: secretToken } }],
      artifacts: [],
      desktopApps: [],
      utilities: [],
      ecosystemSummary: { mcps: 1, skills: 2, lsps: 0, hooks: 0, rules: 1 },
    }),
    hm_ecosystem: async () => ({
      section: 'all',
      summary: { mcpServers: 1, mcpGroups: 1, skills: 2, lsps: 0, configs: 1, rules: 1, hooks: 0 },
      mcpServers: [{ name: 'ctx\x1b[31m', token: secretToken }],
      mcpGroups: [],
      skills: [],
      lsps: [],
      configs: [],
      rules: [],
      hooks: [],
    }),
    hm_doctor: async (args) => ({
      mode: args.project ? 'project' : 'host',
      summary: { errors: 0, warnings: 1, info: 0, total: 1 },
      items: [{ key: 'k1', title: `Check ${fakeHome}/.config \x1b]52;c;YQ==\x07`, apiKey: secretToken }],
    }),
    hm_backups_list: async (args) => ({
      ok: true,
      storeDir: `${fakeHome}/.config/harness-mgr/backups`,
      totalSnapshots: 1,
      returnedSnapshots: 1,
      limitApplied: args.limit ?? null,
      snapshots: [{ id: 'snap-1', note: 'pre-edit \x1b]52;c;YQ==\x07' }],
    }),
    hm_ps: async () => ({
      available: true,
      wslVm: { running: false, ramBytes: 0 },
      totalAiRamBytes: 1024,
      activeProcesses: [{ name: 'claude', pid: 1234 }],
    }),
  };

  const collectUsage = ({ days, harnessId }) => ({
    days,
    harnessId,
    totals: { input: 100, output: 50, estimatedUsd: 0.01 },
    note: `secret=${secretToken}`,
  });

  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const outChunks = [];
  output.on('data', (c) => outChunks.push(c.toString('utf8')));

  const serving = runStdioRpcServer({
    input,
    output,
    stderr,
    env: {},
    homeDir: fakeHome,
    readonly: true,
    appVersion: '2.18.0-test',
    toolHandlers,
    collectUsage,
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
  });

  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', id: 2, method: 'info' },
    { jsonrpc: '2.0', id: 3, method: 'inventory' },
    { jsonrpc: '2.0', id: 4, method: 'doctor.report', params: { project: true } },
    { jsonrpc: '2.0', id: 5, method: 'usage.summary', params: { days: 14, harnessId: 'claude' } },
    { jsonrpc: '2.0', id: 6, method: 'backups.status', params: { limit: 5 } },
    { jsonrpc: '2.0', id: 7, method: 'ps' },
    // Notification (no id) must not emit a response
    { jsonrpc: '2.0', method: 'ping' },
    // Validation errors
    { jsonrpc: '2.0', id: 8, method: 'unknown.method' },
    { jsonrpc: '2.0', id: 9, method: 'usage.summary', params: { days: 999 } },
    { jsonrpc: '2.0', id: 10, method: 'ps', params: { unexpected: true } },
  ];

  // Feed requests with split chunks + malformed JSON line to validate NDJSON framing
  const wire = `${requests.map((r) => JSON.stringify(r)).join('\n')}\nnot-json-line\n`;
  input.write(wire.slice(0, 45));
  input.write(wire.slice(45));
  input.end();

  const stats = await serving;
  assert.ok(stats.servedCount >= 10);

  const rawOut = outChunks.join('');
  assert.equal(rawOut.includes(secretToken), false, 'raw secret must never cross stdio wire');
  assert.equal(rawOut.includes(fakeHome), false, 'raw home dir path must be redacted');
  assert.equal(rawOut.includes('\x1b'), false, 'OSC-52 / ANSI escape bytes must never cross wire');

  const frames = rawOut
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(frames.length, 11, '10 id-bearing requests + 1 parse error, 0 for notification');

  const byId = new Map(frames.filter((f) => f.id !== null).map((f) => [f.id, f]));
  assert.equal(byId.get(1).result.ok, true);
  assert.equal(byId.get(1).result.transport, 'stdio');
  assert.equal(byId.get(1).result.readonly, true);

  assert.deepEqual(byId.get(2).result.methods, [...STDIO_RPC_METHODS]);
  assert.equal(byId.get(3).result.harnesses[0].name, 'claude-code');
  assert.equal(byId.get(3).result.harnesses[0].env.API_KEY, '[REDACTED]');
  assert.equal(byId.get(3).result.ecosystem.mcpServers[0].name, 'ctx');
  assert.equal(byId.get(3).result.ecosystem.mcpServers[0].token, '[REDACTED]');

  assert.equal(byId.get(4).result.mode, 'project');
  assert.equal(byId.get(4).result.items[0].apiKey, '[REDACTED]');

  assert.equal(byId.get(5).result.days, 14);
  assert.equal(byId.get(5).result.harnessId, 'claude');

  assert.equal(byId.get(6).result.limitApplied, 5);
  assert.equal(byId.get(6).result.snapshots[0].note, 'pre-edit ');

  assert.equal(byId.get(7).result.activeProcesses[0].name, 'claude');

  assert.equal(byId.get(8).error.code, STDIO_RPC_ERRORS.METHOD_NOT_FOUND);
  assert.equal(byId.get(9).error.code, STDIO_RPC_ERRORS.INVALID_PARAMS);
  assert.equal(byId.get(10).error.code, STDIO_RPC_ERRORS.INVALID_PARAMS);

  const parseErr = frames.find((f) => f.id === null);
  assert.equal(parseErr.error.code, STDIO_RPC_ERRORS.PARSE_ERROR);
});

test('#676 stdio-server: rejects oversized NDJSON frames cleanly and recovers for subsequent frames', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const outChunks = [];
  output.on('data', (c) => outChunks.push(c.toString('utf8')));

  const serving = runStdioRpcServer({
    input,
    output,
    env: {},
    maxLineBytes: 128,
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
  });

  input.write(`${'x'.repeat(256)}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'ok-after', method: 'ping' })}\n`);
  input.end();

  await serving;
  const frames = outChunks
    .join('')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].error.code, STDIO_RPC_ERRORS.INVALID_REQUEST);
  assert.equal(frames[1].id, 'ok-after');
  assert.equal(frames[1].result.ok, true);
});

test('#676 stdio-server: mid-session revocation refuses subsequent RPCs with REMOTE_DISABLED', async () => {
  let revocation = 1;
  const dispatcher = createStdioRpcDispatcher({
    env: {},
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: revocation }),
  });
  const okRes = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(okRes.result.ok, true);

  revocation = 2;
  const revokedRes = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.equal(revokedRes.error.code, STDIO_RPC_ERRORS.REMOTE_DISABLED);
  assert.equal(revokedRes.error.data.code, 'REMOTE_DISABLED');
});

// ---------------------------------------------------------------------------
// 3. Live `hm remote serve --stdio` CLI subprocess: zero network sockets + kill-switch
// ---------------------------------------------------------------------------
test('#676 CLI live: hm remote serve --stdio --readonly speaks NDJSON and opens ZERO network sockets', async (t) => {
  const dir = makeTempDir(t);
  const { env } = buildIsolatedEnv(dir);

  // Preload guard that blocks AND logs BOTH listening sockets and outbound connections (including named ESM imports).
  const noSocketGuard = path.join(dir, 'no-socket-guard.mjs');
  const forbiddenLog = path.join(dir, 'forbidden-sockets.log');
  fs.writeFileSync(
    noSocketGuard,
    [
      "import fs from 'node:fs';",
      "import net from 'node:net';",
      "import http from 'node:http';",
      "import https from 'node:https';",
      "import dgram from 'node:dgram';",
      "import { syncBuiltinESMExports } from 'node:module';",
      `const logPath = ${JSON.stringify(forbiddenLog)};`,
      "const boom = (name) => () => { fs.appendFileSync(logPath, name + '\\n'); throw new Error('FORBIDDEN_SOCKET: ' + name); };",
      "net.createServer = boom('net.createServer');",
      "net.connect = boom('net.connect');",
      "net.createConnection = boom('net.createConnection');",
      "net.Server.prototype.listen = boom('net.Server.listen');",
      "net.Socket.prototype.connect = boom('net.Socket.connect');",
      "http.createServer = boom('http.createServer');",
      "http.request = boom('http.request');",
      "http.get = boom('http.get');",
      "https.createServer = boom('https.createServer');",
      "https.request = boom('https.request');",
      "https.get = boom('https.get');",
      "dgram.createSocket = boom('dgram.createSocket');",
      "syncBuiltinESMExports();",
    ].join('\n'),
    'utf8'
  );

  const child = spawn(
    process.execPath,
    ['--import', pathToFileURL(noSocketGuard).href, HM_BIN, 'remote', 'serve', '--stdio', '--readonly'],
    { env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  );

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'p1', method: 'ping' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'i1', method: 'info' })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'u1', method: 'usage.summary', params: { days: 7 } })}\n`);
  child.stdin.end();

  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, `expected exit 0, stderr=${stderr}`);
  assert.equal(stderr.includes('FORBIDDEN_SOCKET'), false, stderr);
  assert.equal(fs.existsSync(forbiddenLog), false, 'zero inbound or outbound sockets may be attempted');

  const lines = stdout.trim().split('\n');
  assert.equal(lines.length, 3, `stdout must contain strictly 3 NDJSON frames; got:\n${stdout}`);
  const frames = lines.map((l) => JSON.parse(l));
  assert.equal(frames.find((f) => f.id === 'p1').result.transport, 'stdio');
  assert.equal(frames.find((f) => f.id === 'p1').result.readonly, true);
  assert.ok(frames.find((f) => f.id === 'i1').result.methods.includes('inventory'));
  assert.ok(frames.find((f) => f.id === 'u1').result);
});

test('#676 CLI kill-switch: HM_NO_REMOTE=1 and remoteControlEnabled=false refuse hm remote serve --stdio and hm fleet ping', (t) => {
  const dir = makeTempDir(t);
  const { config, env } = buildIsolatedEnv(dir, { HM_NO_REMOTE: '1' });

  // 1. HM_NO_REMOTE=1 refuses `hm remote serve --stdio` with exit 2
  const serveLocked = spawnSync(process.execPath, [HM_BIN, 'remote', 'serve', '--stdio'], {
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(serveLocked.status, 2);
  assert.match(`${serveLocked.stdout}${serveLocked.stderr}`, /HM_NO_REMOTE|REMOTE_DISABLED/);

  // 2. Missing --stdio flag fails fast with exit 2
  const envEnabled = buildIsolatedEnv(dir).env;
  const missingFlag = spawnSync(process.execPath, [HM_BIN, 'remote', 'serve'], {
    env: envEnabled,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(missingFlag.status, 2);
  assert.match(`${missingFlag.stdout}${missingFlag.stderr}`, /--stdio/);

  // 3. remoteControlEnabled: false in config.json refuses `hm remote serve --stdio`
  fs.writeFileSync(path.join(config, 'config.json'), JSON.stringify({ remoteControlEnabled: false }), { mode: 0o600 });
  const serveConfigOff = spawnSync(process.execPath, [HM_BIN, 'remote', 'serve', '--stdio'], {
    env: envEnabled,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(serveConfigOff.status, 2);
  assert.match(`${serveConfigOff.stdout}${serveConfigOff.stderr}`, /remote-control|REMOTE_DISABLED/i);

  // 4. hm fleet ping refused under HM_NO_REMOTE=1 even before looking up host
  const pingLocked = spawnSync(process.execPath, [HM_BIN, 'fleet', 'ping', 'studio'], {
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(pingLocked.status, 2);
  assert.match(`${pingLocked.stdout}${pingLocked.stderr}`, /HM_NO_REMOTE|REMOTE_DISABLED/);
});

// ---------------------------------------------------------------------------
// 4. Fleet registry: SSH / WSL / Docker / URL, atomic 0600, no secrets, no WSL wakeup
// ---------------------------------------------------------------------------
test('#676 fleet registry: manages SSH, WSL, Docker, and URL targets atomically at 0600 without storing secrets', (t) => {
  const dir = makeTempDir(t);
  const configDir = path.join(dir, 'cfg');

  // Add all 4 target kinds
  const sshAdd = addFleetHost('ssh:studio.ts.net', { configDir, name: 'studio' });
  assert.equal(sshAdd.host.kind, 'ssh');
  assert.equal(sshAdd.host.name, 'studio');
  assert.equal(sshAdd.host.host, 'studio.ts.net');

  const wslAdd = addFleetHost('wsl:Ubuntu-24.04', { configDir });
  assert.equal(wslAdd.host.kind, 'wsl');
  assert.equal(wslAdd.host.distro, 'Ubuntu-24.04');
  assert.equal(wslAdd.host.name, 'Ubuntu-24-04');

  const dockerAdd = addFleetHost('devbox=docker:dev-container', { configDir });
  assert.equal(dockerAdd.host.kind, 'docker');
  assert.equal(dockerAdd.host.name, 'devbox');
  assert.equal(dockerAdd.host.container, 'dev-container');

  const urlAdd = addFleetHost('url:https://192.168.1.50:45821', {
    configDir,
    name: 'lab',
    tokenEnv: 'HM_REMOTE_LAB_TOKEN',
  });
  assert.equal(urlAdd.host.kind, 'url');
  assert.equal(urlAdd.host.url, 'https://192.168.1.50:45821');
  assert.equal(urlAdd.host.tokenEnv, 'HM_REMOTE_LAB_TOKEN');

  // Verify 0600 mode on POSIX and zero secret fields persisted
  const regPath = getFleetRegistryPath({ configDir });
  if (process.platform !== 'win32') {
    const mode = fs.statSync(regPath).mode & 0o777;
    assert.equal(mode, 0o600, `fleet.json must be mode 0600, got ${mode.toString(8)}`);
  }
  const rawDisk = fs.readFileSync(regPath, 'utf8');
  assert.equal(rawDisk.includes('Bearer'), false);
  assert.equal(rawDisk.includes('"token"'), false);

  // List & lookup (case-insensitive)
  const listed = listFleetHosts({ configDir });
  assert.equal(listed.hosts.length, 4);
  assert.equal(formatFleetTargetSpec(getFleetHost('STUDIO', { configDir })), 'ssh:studio.ts.net');

  // Duplicate rejected unless --force
  assert.throws(() => addFleetHost('ssh:other', { configDir, name: 'studio' }), (err) => err?.code === 'FLEET_HOST_EXISTS');
  const forced = addFleetHost('ssh:studio2.ts.net', { configDir, name: 'studio', force: true });
  assert.equal(forced.updated, true);
  assert.equal(getFleetHost('studio', { configDir }).host, 'studio2.ts.net');

  // Remove
  const removed = removeFleetHost('studio', { configDir });
  assert.equal(removed.removed.name, 'studio');
  assert.equal(listFleetHosts({ configDir }).hosts.length, 3);
  assert.throws(() => removeFleetHost('studio', { configDir }), (err) => err?.code === 'FLEET_HOST_NOT_FOUND');
});

test('#676 fleet registry: rejects option injection, embedded URL secrets, insecure non-loopback HTTP, and symlinked fleet.json', (t) => {
  // Option & shell injection attempts
  assert.equal(validateSshHost('-oProxyCommand=evil').ok, false);
  assert.equal(validateSshHost('host;whoami').ok, false);
  assert.equal(validateSshHost('user@host name').ok, false);
  assert.equal(validateSshHost('alice@studio.ts.net').ok, true);

  assert.equal(parseFleetTargetSpec('ssh:-oForwardAgent=yes').ok, false);
  assert.equal(parseFleetTargetSpec('wsl:-d').ok, false);
  assert.equal(parseFleetTargetSpec('docker:--privileged').ok, false);
  assert.equal(parseFleetTargetSpec('ssh:studio', { name: 'CON' }).ok, false);
  assert.equal(parseFleetTargetSpec('url:https://user:pass@192.168.1.50:45821').ok, false);
  assert.equal(parseFleetTargetSpec('url:https://192.168.1.50:45821/?token=abc').ok, false);
  assert.equal(parseFleetTargetSpec('url:http://192.168.1.50:45821').ok, false);
  assert.equal(parseFleetTargetSpec('url:http://192.168.1.50:45821', { allowInsecureHttp: true }).ok, true);
  assert.equal(parseFleetTargetSpec('url:http://127.0.0.1:45821').ok, true);

  // Symlinked fleet registry must be refused
  if (process.platform !== 'win32') {
    const dir = makeTempDir(t);
    const target = path.join(dir, 'other.json');
    fs.writeFileSync(target, '{"schemaVersion":1,"hosts":[]}', 'utf8');
    const cfgDir = path.join(dir, 'cfg');
    const fleetDir = path.join(cfgDir, 'fleet');
    fs.mkdirSync(fleetDir, { recursive: true, mode: 0o700 });
    fs.symlinkSync(target, path.join(fleetDir, 'hosts.json'));
    assert.throws(() => readFleetRegistry({ configDir: cfgDir }), (err) => err?.code === 'FLEET_REGISTRY_UNSAFE');
  }
});

test('#676 CLI live: hm fleet add|list|remove manages targets with --json/--plain and never wakes WSL', (t) => {
  const dir = makeTempDir(t);
  const { env } = buildIsolatedEnv(dir);
  // Preload guard: intercept both default and named child_process exports via syncBuiltinESMExports(),
  // refusing any ssh/wsl/docker launch while allowing Windows ACL helpers (icacls/powershell) on win32.
  const noSpawnGuard = path.join(dir, 'no-spawn-guard.mjs');
  fs.writeFileSync(
    noSpawnGuard,
    [
      "import cp from 'node:child_process';",
      "import path from 'node:path';",
      "import { syncBuiltinESMExports } from 'node:module';",
      "const FORBIDDEN = /^(?:wsl|ssh|docker)(?:\\.exe)?$/i;",
      "const guard = (orig, name) => function (file, ...rest) {",
      "  const base = path.basename(String(file || ''));",
      "  if (FORBIDDEN.test(base)) throw new Error('FORBIDDEN_TRANSPORT_SPAWN: ' + name + ' ' + base);",
      "  return orig.call(this, file, ...rest);",
      "};",
      "cp.spawn = guard(cp.spawn, 'spawn');",
      "cp.spawnSync = guard(cp.spawnSync, 'spawnSync');",
      "cp.execFile = guard(cp.execFile, 'execFile');",
      "cp.execFileSync = guard(cp.execFileSync, 'execFileSync');",
      "syncBuiltinESMExports();",
    ].join('\n'),
    'utf8'
  );
  const runCli = (args) =>
    spawnSync(process.execPath, ['--import', pathToFileURL(noSpawnGuard).href, HM_BIN, ...args], {
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });

  const add1 = runCli(['fleet', 'add', 'ssh:studio', '--json']);
  assert.equal(add1.status, 0, add1.stderr);
  assert.equal(JSON.parse(add1.stdout).host.target, 'ssh:studio');

  const add2 = runCli(['fleet', 'add', 'wsl:Ubuntu', '--json']);
  assert.equal(add2.status, 0, add2.stderr);
  assert.equal(JSON.parse(add2.stdout).host.kind, 'wsl');

  const add3 = runCli(['fleet', 'add', 'docker:dev', '--json']);
  assert.equal(add3.status, 0, add3.stderr);

  const add4 = runCli(['fleet', 'add', 'lab', 'url:https://192.168.1.50:45821', '--token-env', 'HM_REMOTE_LAB_TOKEN', '--json']);
  assert.equal(add4.status, 0, add4.stderr);

  const listJson = runCli(['fleet', 'list', '--json']);
  assert.equal(listJson.status, 0, listJson.stderr);
  const parsed = JSON.parse(listJson.stdout);
  assert.equal(parsed.count, 4);

  const listPlain = runCli(['fleet', 'list', '--plain']);
  assert.equal(listPlain.status, 0, listPlain.stderr);
  const plainLines = listPlain.stdout.trim().split('\n');
  assert.equal(plainLines.length, 4);
  assert.ok(plainLines.some((l) => l.startsWith('Ubuntu\twsl\twsl:Ubuntu\t')));

  const rm = runCli(['fleet', 'remove', 'Ubuntu', '--json']);
  assert.equal(rm.status, 0, rm.stderr);
  assert.equal(JSON.parse(rm.stdout).removed.name, 'Ubuntu');

  const afterList = runCli(['fleet', 'list', '--json']);
  assert.equal(JSON.parse(afterList.stdout).count, 3);
});

// ---------------------------------------------------------------------------
// 5. Mocked SSH / WSL / Docker / URL target dispatch + security invariants
// ---------------------------------------------------------------------------
test('#676 transport SSH: enforces -a -o ForwardAgent=no -o BatchMode=yes, shell:false, scrubbed env, and OSC-52 sanitization', async () => {
  const target = { name: 'studio', kind: /** @type {const} */ ('ssh'), host: 'alice@studio.ts.net', remoteHm: 'hm', addedAt: '2026-12-15T00:00:00.000Z' };

  // Kill-switch must refuse before resolving ssh or spawning
  assert.throws(
    () => buildFleetTransportCommand(target, { env: { HM_NO_REMOTE: '1' } }),
    (err) => err?.code === 'REMOTE_DISABLED'
  );

  const spawned = [];
  const spawnFn = (command, args, opts) => {
    spawned.push({ command, args, opts });
    return createMockStdioChild({
      env: {},
      readonly: true,
      appVersion: '2.18.0-ssh',
      toolHandlers: {
        hm_status: async () => ({ harnesses: [{ id: 'claude', name: 'Claude\x1b]52;c;ZXZpbA==\x07' }], artifacts: [], desktopApps: [], utilities: [], ecosystemSummary: null }),
        hm_ecosystem: async () => ({ section: 'all', summary: {}, mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }),
      },
      readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
    });
  };

  const result = await callFleetTarget(target, 'inventory', {}, {
    env: { HM_REMOTE_TOKEN: 'must-never-leak-to-ssh', PATH: '/usr/bin' },
    readonly: true,
    resolveCommand: (cmd) => `/usr/bin/${cmd}`,
    spawnFn,
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
  });

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, '/usr/bin/ssh');
  assert.equal(spawned[0].opts.shell, false);
  assert.equal(spawned[0].opts.windowsHide, true);
  assert.equal(spawned[0].opts.env.HM_REMOTE_TOKEN, undefined, 'HM_REMOTE_TOKEN must be scrubbed from ssh child env');

  const args = spawned[0].args;
  assert.ok(args.includes('-a'), 'ssh must pass -a');
  const faIdx = args.indexOf('ForwardAgent=no');
  assert.ok(faIdx > 0 && args[faIdx - 1] === '-o', 'ssh must pass -o ForwardAgent=no');
  const bmIdx = args.indexOf('BatchMode=yes');
  assert.ok(bmIdx > 0 && args[bmIdx - 1] === '-o', 'ssh must pass -o BatchMode=yes');
  assert.ok(args.includes('--'), 'ssh must pass -- before host');
  assert.deepEqual(args.slice(-6), ['alice@studio.ts.net', 'hm', 'remote', 'serve', '--stdio', '--readonly']);

  assert.equal(result.harnesses[0].name, 'Claude', 'OSC-52 must be stripped from returned strings');
});

test('#676 transport WSL: refuses stopped distro unless explicitly woken, uses trusted wsl.exe with shell:false', async () => {
  const target = { name: 'ubuntu', kind: /** @type {const} */ ('wsl'), distro: 'Ubuntu', remoteHm: 'hm', addedAt: '2026-12-15T00:00:00.000Z' };

  // Non-Windows host refuses cleanly
  assert.throws(
    () => buildFleetTransportCommand(target, { platform: 'darwin', env: {} }),
    (err) => err?.code === 'WSL_UNAVAILABLE'
  );

  // Stopped distro must NOT be woken when wakeStopped is false/omitted
  let spawnCalls = 0;
  await assert.rejects(
    () =>
      callFleetTarget(target, 'ping', {}, {
        platform: 'win32',
        env: {},
        resolveWslExe: () => 'C:\\Windows\\System32\\wsl.exe',
        listWslDistros: async () => ({ available: true, distros: [{ name: 'Ubuntu', state: 'Stopped', version: 2 }] }),
        spawnFn: () => {
          spawnCalls += 1;
          return createMockStdioChild();
        },
        readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
      }),
    (err) => err?.code === 'WSL_DISTRO_STOPPED'
  );
  assert.equal(spawnCalls, 0, 'wsl.exe -d must NEVER be spawned for a stopped distro unless explicitly targeted');

  // Running distro dispatches cleanly with exact argv and shell:false
  const spawned = [];
  const res = await callFleetTarget(target, 'ping', {}, {
    platform: 'win32',
    env: {},
    resolveWslExe: () => 'C:\\Windows\\System32\\wsl.exe',
    listWslDistros: async () => ({ available: true, distros: [{ name: 'Ubuntu', state: 'Running', version: 2 }] }),
    spawnFn: (command, args, opts) => {
      spawned.push({ command, args, opts });
      return createMockStdioChild({
        env: {},
        appVersion: '2.18.0-wsl',
        readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
      });
    },
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
  });

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, 'C:\\Windows\\System32\\wsl.exe');
  assert.equal(spawned[0].opts.shell, false);
  assert.deepEqual(spawned[0].args, ['-d', 'Ubuntu', '--', 'hm', 'remote', 'serve', '--stdio']);
  assert.equal(res.ok, true);
  assert.equal(res.appVersion, '2.18.0-wsl');

  // Explicit targeting (`wakeStopped: true`) bypasses the stopped guard and dispatches directly
  const explicitSpawned = [];
  const resWake = await callFleetTarget(target, 'ping', {}, {
    platform: 'win32',
    env: {},
    wakeStopped: true,
    resolveWslExe: () => 'C:\\Windows\\System32\\wsl.exe',
    spawnFn: (command, args, opts) => {
      explicitSpawned.push({ command, args, opts });
      return createMockStdioChild({
        env: {},
        appVersion: '2.18.0-wsl-explicit',
        readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
      });
    },
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
  });
  assert.equal(explicitSpawned.length, 1);
  assert.equal(resWake.appVersion, '2.18.0-wsl-explicit');

  // resolveFleetWslExe uses ONLY authoritative NT kernel SystemRoot and fails closed when unavailable
  assert.equal(
    resolveFleetWslExe({
      resolveSystemRoot: () => null,
      fs: /** @type {any} */ ({ statSync: () => ({ isFile: () => true }) }),
    }),
    null
  );
  assert.equal(
    resolveFleetWslExe({
      resolveSystemRoot: () => 'C:\\Windows',
      fs: /** @type {any} */ ({ statSync: (p) => ({ isFile: () => p === 'C:\\Windows\\System32\\wsl.exe' }) }),
    }),
    'C:\\Windows\\System32\\wsl.exe'
  );
});

test('#676 transport Docker: dispatches docker exec -i <container> hm remote serve --stdio with shell:false', async () => {
  const target = { name: 'dev', kind: /** @type {const} */ ('docker'), container: 'hm-dev-1', remoteHm: 'hm', addedAt: '2026-12-15T00:00:00.000Z' };

  const spawned = [];
  const client = await openStdioRpcClient(target, {
    env: { HM_REMOTE_TOKEN: 'drop-me' },
    resolveCommand: (cmd) => `/usr/local/bin/${cmd}`,
    spawnFn: (command, args, opts) => {
      spawned.push({ command, args, opts });
      return createMockStdioChild({
        env: {},
        appVersion: '2.18.0-docker',
        readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
      });
    },
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
  });

  try {
    const ping = await client.call('ping');
    const info = await client.call('info');
    assert.equal(ping.ok, true);
    assert.equal(info.appVersion, '2.18.0-docker');
  } finally {
    await client.close();
  }

  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, '/usr/local/bin/docker');
  assert.equal(spawned[0].opts.shell, false);
  assert.equal(spawned[0].opts.env.HM_REMOTE_TOKEN, undefined);
  assert.deepEqual(spawned[0].args, ['exec', '-i', 'hm-dev-1', 'hm', 'remote', 'serve', '--stdio']);
});

test('#676 transport URL + hm fleet ping: pulls local token from tokenEnv, sanitizes OSC-52, and enforces kill-switch', async (t) => {
  const dir = makeTempDir(t);
  const configDir = path.join(dir, 'cfg');
  addFleetHost('url:https://192.168.1.50:45821', { configDir, name: 'lab', tokenEnv: 'HM_REMOTE_LAB_TOKEN' });

  const host = getFleetHost('lab', { configDir });
  let capturedToken = null;
  const res = await callFleetTarget(host, 'ping', {}, {
    env: { HM_REMOTE_LAB_TOKEN: 'local-only-hub-token-value-1234567890' },
    resolveRemoteTargetFn: (opts) => {
      capturedToken = opts.token;
      return { transport: 'http', url: opts.url, token: opts.token };
    },
    callRemoteFn: async () => ({ ok: true, pid: 99, appVersion: '2.18.0\x1b]52;c;ZXZpbA==\x07', protocolVersion: 1 }),
  });

  assert.equal(capturedToken, 'local-only-hub-token-value-1234567890');
  assert.equal(res.appVersion, '2.18.0', 'URL transport must also strip OSC-52 escapes');

  // cmdFleet ping with injected dispatcher
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    await cmdFleet(
      { flags: new Set(['--json']), positional: ['ping', 'lab'], jsonMode: true, signal: null },
      {
        configDir,
        env: {},
        callFleetTarget: async () => ({ ok: true, appVersion: '2.18.0', protocolVersion: 1, readonly: true }),
      }
    );
  } finally {
    console.log = origLog;
  }
  const out = JSON.parse(logs.join('\n'));
  assert.equal(out.ok, true);
  assert.equal(out.host, 'lab');
  assert.equal(out.kind, 'url');
});

test('#676 review regressions: URL token scoping, token-file precedence, stdin EPIPE handling, registry size cap, and output backpressure', async (t) => {
  const dir = makeTempDir(t);
  const configDir = path.join(dir, 'cfg');

  // 1. Unset --token-env MUST NOT fall back to ambient HM_REMOTE_TOKEN
  addFleetHost('url:https://192.168.1.50:45821', { configDir, name: 'lab-scoped', tokenEnv: 'HM_REMOTE_LAB_ONLY_TOKEN' });
  const scopedHost = getFleetHost('lab-scoped', { configDir });
  let resolveCalled = false;
  await assert.rejects(
    () =>
      callFleetTarget(scopedHost, 'ping', {}, {
        env: { HM_REMOTE_TOKEN: 'unrelated-host-token-must-not-be-sent' },
        resolveRemoteTargetFn: () => {
          resolveCalled = true;
          return { transport: 'http', url: scopedHost.url, token: 'bad' };
        },
      }),
    (err) => err?.code === 'MISSING_REMOTE_TOKEN'
  );
  assert.equal(resolveCalled, false, 'resolveRemoteTarget must never be invoked when configured tokenEnv is unset');

  // 2. Explicit --token-file takes precedence over ambient HM_REMOTE_TOKEN
  const tokenFile = path.join(dir, 'host-token.txt');
  fs.writeFileSync(tokenFile, 'explicit-file-token-value\n', { mode: 0o600 });
  addFleetHost('url:https://192.168.1.51:45821', { configDir, name: 'lab-file', tokenFile });
  const fileHost = getFleetHost('lab-file', { configDir });
  let seenResolveOpts = null;
  await callFleetTarget(fileHost, 'ping', {}, {
    env: { HM_REMOTE_TOKEN: 'ambient-token-must-not-override-token-file' },
    resolveRemoteTargetFn: (opts) => {
      seenResolveOpts = opts;
      return { transport: 'http', url: opts.url, token: 'explicit-file-token-value' };
    },
    callRemoteFn: async () => ({ ok: true }),
  });
  assert.equal(seenResolveOpts.token, undefined);
  assert.equal(seenResolveOpts.tokenFile, path.resolve(tokenFile));
  assert.equal(seenResolveOpts.env.HM_REMOTE_TOKEN, undefined);

  // 3. Async EPIPE error on child.stdin rejects pending RPC instead of crashing process
  const sshTarget = { name: 'pipehost', kind: /** @type {const} */ ('ssh'), host: 'pipehost', remoteHm: 'hm', addedAt: '2026-12-15T00:00:00.000Z' };
  const client = await openStdioRpcClient(sshTarget, {
    env: {},
    resolveCommand: (cmd) => `/usr/bin/${cmd}`,
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
    spawnFn: () => {
      const child = /** @type {any} */ (new EventEmitter());
      child.stdin = new EventEmitter();
      child.stdin.write = () => {
        setImmediate(() => child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
        return false;
      };
      child.stdin.end = () => {};
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      return child;
    },
  });
  await assert.rejects(() => client.call('ping'), (err) => err?.code === 'WRITE_ERROR');
  await client.close();

  // 4. Oversized registry write is rejected before replacing fleet.json
  const hugeHosts = Array.from({ length: 180 }, (_, idx) => ({
    name: `host-${idx}`,
    kind: /** @type {const} */ ('url'),
    url: `https://host-${idx}.example.test:45821`,
    tokenEnv: 'HM_REMOTE_TOKEN',
    tokenFile: path.join(dir, 'a'.repeat(1600), `tok-${idx}`),
    addedAt: '2026-12-15T00:00:00.000Z',
  }));
  const { writeFleetRegistry } = await import('../../src/fleet/registry.js');
  assert.throws(
    () => writeFleetRegistry(hugeHosts, { configDir }),
    (err) => err?.code === 'FLEET_REGISTRY_TOO_LARGE'
  );

  // 5. Stdio server pauses input on backpressure and closes if writableLength exceeds cap
  const input = new PassThrough();
  let pauseCount = 0;
  let resumeCount = 0;
  const origPause = input.pause.bind(input);
  const origResume = input.resume.bind(input);
  input.pause = () => { pauseCount += 1; return origPause(); };
  input.resume = () => { resumeCount += 1; return origResume(); };

  const output = /** @type {any} */ (new EventEmitter());
  output.writableLength = 0;
  output.write = () => false; // simulate backpressure

  const serving = runStdioRpcServer({
    input,
    output,
    env: {},
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
  });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(pauseCount >= 1, 'input should be paused when output.write returns false');
  output.emit('drain');
  assert.ok(resumeCount >= 1, 'input should resume on output drain');
  input.end();
  await serving;
});

test('#676 round-2 review regressions: HM_CONFIG_DIR isolation, schemaVersion guard, RPC response validation, POSIX detached, inventory cwd counts, and silent full-queue notifications', async (t) => {
  const dir = makeTempDir(t);
  const sharedHome = path.join(dir, 'shared-home');
  const sharedXdg = path.join(dir, 'shared-xdg');
  const profileA = path.join(dir, 'profile-a');
  const profileB = path.join(dir, 'profile-b');
  fs.mkdirSync(sharedHome, { recursive: true });
  fs.mkdirSync(sharedXdg, { recursive: true });
  fs.mkdirSync(profileA, { recursive: true });
  fs.mkdirSync(profileB, { recursive: true });

  // 1. Two HM_CONFIG_DIR profiles sharing the same HOME / XDG_CONFIG_HOME stay completely isolated
  assert.equal(
    getFleetRegistryPath({ env: { HM_CONFIG_DIR: profileA } }),
    path.join(profileA, 'fleet', 'hosts.json')
  );
  assert.equal(
    getFleetRegistryPath({ env: { HM_CONFIG_DIR: profileB } }),
    path.join(profileB, 'fleet', 'hosts.json')
  );
  const baseEnv = {
    ...process.env,
    HOME: sharedHome,
    USERPROFILE: sharedHome,
    XDG_CONFIG_HOME: sharedXdg,
    APPDATA: sharedXdg,
    HM_OFFLINE: '1',
    HM_NO_PATH_CHECK: '1',
    HM_NO_DEPRECATION: '1',
    NO_COLOR: '1',
  };
  const runProfile = (cfgDir, args) =>
    spawnSync(process.execPath, [HM_BIN, ...args], {
      env: { ...baseEnv, HM_CONFIG_DIR: cfgDir },
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
  assert.equal(runProfile(profileA, ['fleet', 'add', 'studio', 'ssh:studio-a', '--json']).status, 0);
  assert.equal(runProfile(profileB, ['fleet', 'add', 'studio', 'ssh:studio-b', '--json']).status, 0);
  // Removing from profileA must NOT touch profileB
  assert.equal(runProfile(profileA, ['fleet', 'remove', 'studio', '--json']).status, 0);
  const listA = JSON.parse(runProfile(profileA, ['fleet', 'list', '--json']).stdout);
  const listB = JSON.parse(runProfile(profileB, ['fleet', 'list', '--json']).stdout);
  assert.equal(listA.count, 0);
  assert.equal(listB.count, 1);
  assert.equal(listB.hosts[0].host, 'studio-b');

  // 2. Unsupported schemaVersion in hosts.json is refused instead of silently downgraded
  const futureCfg = path.join(dir, 'future-cfg');
  fs.mkdirSync(path.join(futureCfg, 'fleet'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(futureCfg, 'fleet', 'hosts.json'),
    JSON.stringify({ schemaVersion: 99, hosts: [{ name: 'x', kind: 'ssh', host: 'x' }] }),
    { mode: 0o600 }
  );
  assert.throws(
    () => readFleetRegistry({ configDir: futureCfg }),
    (err) => err?.code === 'FLEET_REGISTRY_UNSUPPORTED_VERSION'
  );
  assert.throws(
    () => addFleetHost('ssh:studio', { configDir: futureCfg }),
    (err) => err?.code === 'FLEET_REGISTRY_UNSUPPORTED_VERSION'
  );

  // 3. Malformed JSON-RPC response (missing result & error, or object id) rejects cleanly instead of resolving null
  const sshTarget = { name: 'bad', kind: /** @type {const} */ ('ssh'), host: 'badhost', remoteHm: 'hm', addedAt: '2026-12-15T00:00:00.000Z' };
  let seenSpawnOpts = null;
  const badClient = await openStdioRpcClient(sshTarget, {
    env: {},
    platform: 'linux',
    resolveCommand: (cmd) => `/usr/bin/${cmd}`,
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
    spawnFn: (_cmd, _args, opts) => {
      seenSpawnOpts = opts;
      const child = /** @type {any} */ (new EventEmitter());
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      child.stdin.on('data', () => {
        // First emit an object-valued id frame (must not throw), then a malformed matching id frame with neither result nor error
        child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: { bad: true }, result: {} })}\n`);
        child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'rpc-1' })}\n`);
      });
      return child;
    },
  });
  assert.equal(seenSpawnOpts.detached, true, 'POSIX transport child must spawn in its own process group');
  await assert.rejects(() => badClient.call('ping'), (err) => err?.code === 'INVALID_RPC_RESPONSE');
  await badClient.close();

  // 4. inventory with cwd disables duplicate hm_status ecosystem scan and derives counts from requested workspace
  let capturedStatusArgs = null;
  const dispatcher = createStdioRpcDispatcher({
    env: {},
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
    toolHandlers: {
      hm_status: async (args) => {
        capturedStatusArgs = args;
        return { harnesses: [], artifacts: [], desktopApps: [], utilities: [], ecosystemSummary: null };
      },
      hm_ecosystem: async (args) => ({
        section: 'all',
        cwd: args.cwd,
        summary: { mcpServers: 3, mcpGroups: 2, skills: 5, lsps: 1, configs: 1, rules: 4, hooks: 2 },
        mcpServers: [],
        mcpGroups: [],
        skills: [],
        lsps: [],
        configs: [],
        rules: [],
        hooks: [],
      }),
    },
  });
  const invRes = await dispatcher.handleMessage({ jsonrpc: '2.0', id: 'inv-cwd', method: 'inventory', params: { cwd: '/tmp/ws-676' } });
  assert.equal(capturedStatusArgs.includeEcosystemSummary, false);
  assert.deepEqual(invRes.result.ecosystemSummary, { mcps: 2, skills: 5, lsps: 1, hooks: 2, rules: 4 });

  // 5. ID-less notifications stay silent when RPC queue is full
  const input = new PassThrough();
  const output = new PassThrough();
  const frames = [];
  output.on('data', (c) => {
    for (const line of c.toString('utf8').split('\n')) {
      if (line.trim()) frames.push(JSON.parse(line));
    }
  });
  let releaseBlocker;
  const blocker = new Promise((r) => { releaseBlocker = r; });
  const serving = runStdioRpcServer({
    input,
    output,
    env: {},
    maxConcurrent: 1,
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
    handlers: {
      ping: async () => {
        await blocker;
        return { ok: true };
      },
    },
  });
  // Fill 1 in-flight + 64 queued requests, then send an ID-less notification
  for (let i = 0; i < 65; i++) {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: `q-${i}`, method: 'ping' })}\n`);
  }
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'ping' })}\n`);
  releaseBlocker();
  input.end();
  await serving;
  assert.equal(frames.length, 65, 'notification received while queue was full must emit zero frames');
  assert.equal(frames.some((f) => f.id === null), false);
});

test('#676 round-3 review regressions: all 5 P1 and 9 P2 findings', async (t) => {
  const dir = makeTempDir(t);

  // P1 #1: usage.summary preserves numeric token counts in totals/daily/weekly while still redacting strings
  const usageDispatcher = createStdioRpcDispatcher({
    env: {},
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
    collectUsage: () => ({
      schemaVersion: 1,
      totals: {
        tokens: { input: 1200, output: 300, cacheRead: 50, cacheWrite: 10, total: 1560 },
        cost: { usd: 0.02, estimated: true, unpricedTokens: 0 },
        harnesses: [
          {
            harnessId: 'claude',
            harnessName: 'Claude Code',
            tokens: { input: 1200, output: 300, cacheRead: 50, cacheWrite: 10, total: 1560 },
            models: [{ model: 'claude-sonnet-4-6', tokens: { input: 1200, output: 300, cacheRead: 50, cacheWrite: 10, total: 1560 } }],
          },
        ],
      },
      daily: [{ date: '2026-12-15', tokens: { input: 1200, output: 300, cacheRead: 50, cacheWrite: 10, total: 1560 }, harnesses: [] }],
      weekly: [{ weekStart: '2026-12-14', tokens: { input: 1200, output: 300, cacheRead: 50, cacheWrite: 10, total: 1560 }, harnesses: [] }],
    }),
  });
  const usageRes = await usageDispatcher.handleMessage({ jsonrpc: '2.0', id: 'u-num', method: 'usage.summary', params: { days: 7 } });
  assert.deepEqual(usageRes.result.totals.tokens, { input: 1200, output: 300, cacheRead: 50, cacheWrite: 10, total: 1560 });
  assert.equal(usageRes.result.totals.harnesses[0].tokens.total, 1560);
  assert.equal(usageRes.result.totals.harnesses[0].models[0].tokens.input, 1200);
  assert.equal(usageRes.result.daily[0].tokens.output, 300);
  assert.equal(usageRes.result.weekly[0].tokens.total, 1560);

  // P1 #2: revocation during an in-flight async handler discards the result and returns REMOTE_DISABLED
  let rev = 10;
  const inflightDispatcher = createStdioRpcDispatcher({
    env: {},
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: rev }),
    handlers: {
      ping: async () => {
        rev = 11; // remote control switched off while handler was running
        return { ok: true, secretCheck: 'must-not-release' };
      },
    },
  });
  const revRes = await inflightDispatcher.handleMessage({ jsonrpc: '2.0', id: 'rev-1', method: 'ping' });
  assert.equal(revRes.result, undefined);
  assert.equal(revRes.error.code, STDIO_RPC_ERRORS.REMOTE_DISABLED);

  // P1 #3 + P1 #4: existing HM_CONFIG_DIR permissions are preserved, and writable registry file/dir fails closed
  if (process.platform !== 'win32') {
    const sharedCfg = path.join(dir, 'shared-cfg');
    fs.mkdirSync(sharedCfg, { recursive: true, mode: 0o755 });
    fs.chmodSync(sharedCfg, 0o755);
    addFleetHost('ssh:studio', { configDir: sharedCfg });
    assert.equal(fs.statSync(sharedCfg).mode & 0o777, 0o755, 'existing HM_CONFIG_DIR mode must not be altered');
    assert.equal(fs.statSync(path.join(sharedCfg, 'fleet')).mode & 0o777, 0o700, 'dedicated fleet subdir must be 0700');

    const regPath = getFleetRegistryPath({ configDir: sharedCfg });
    fs.chmodSync(regPath, 0o666);
    assert.throws(() => readFleetRegistry({ configDir: sharedCfg }), (err) => err?.code === 'FLEET_REGISTRY_UNSAFE');
    fs.chmodSync(regPath, 0o600);
  }

  // P1 #5: --token-env requires HM_REMOTE_* so every launch/scrub path removes it (including case variants)
  const scrubCfg = path.join(dir, 'scrub-cfg');
  assert.equal(parseFleetTargetSpec('url:https://192.168.1.50:45821', { tokenEnv: 'CUSTOM_UNPREFIXED_TOKEN' }).ok, false);
  addFleetHost('url:https://192.168.1.50:45821', { configDir: scrubCfg, name: 'lab', tokenEnv: 'HM_REMOTE_CUSTOM_TOKEN' });
  const sshHost = { name: 'studio', kind: /** @type {const} */ ('ssh'), host: 'studio', remoteHm: 'hm', addedAt: '2026-12-15T00:00:00.000Z' };
  const builtSsh = buildFleetTransportCommand(sshHost, {
    configDir: scrubCfg,
    env: { HM_REMOTE_CUSTOM_TOKEN: 'secret-1', hm_remote_custom_token: 'secret-2', HM_REMOTE_TOKEN: 'secret-3', SAFE_VAR: 'keep' },
    resolveCommand: (cmd) => `/usr/bin/${cmd}`,
  });
  assert.equal(builtSsh.env.HM_REMOTE_CUSTOM_TOKEN, undefined);
  assert.equal(builtSsh.env.hm_remote_custom_token, undefined);
  assert.equal(builtSsh.env.HM_REMOTE_TOKEN, undefined);
  assert.equal(builtSsh.env.SAFE_VAR, 'keep');

  // P2 #1: stdio server pauses stdin on abort so the process exits cleanly even when caller keeps stdin open
  const openIn = new PassThrough();
  let pausedOnFinish = false;
  const origInPause = openIn.pause.bind(openIn);
  openIn.pause = () => { pausedOnFinish = true; return origInPause(); };
  const openOut = new PassThrough();
  const ac = new AbortController();
  const abortServing = runStdioRpcServer({
    input: openIn,
    output: openOut,
    signal: ac.signal,
    env: {},
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
  });
  ac.abort(new Error('SIGTERM'));
  await abortServing;
  assert.equal(pausedOnFinish, true, 'input must be paused when stdio server finishes on abort');

  // P2 #2: hm fleet ping rejects add-only credential flags (--token-file, --token-env, --ca)
  await assert.rejects(
    () =>
      cmdFleet(
        { flags: new Set(['--token-file']), positional: ['ping', 'lab'], jsonMode: false, signal: null },
        { configDir: scrubCfg, env: {} }
      ),
    (err) => err?.code === 'INVALID_OPTION' && err?.exitCode === 2
  );

  // P2 #4: malformed JSON-RPC error object (non-string message / non-numeric code) rejects cleanly without crashing listener
  const badErrClient = await openStdioRpcClient(sshHost, {
    env: {},
    resolveCommand: (cmd) => `/usr/bin/${cmd}`,
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
    spawnFn: () => {
      const child = /** @type {any} */ (new EventEmitter());
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      child.stdin.on('data', () => {
        child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'rpc-1', error: { code: 'bad', message: { nested: true } } })}\n`);
      });
      return child;
    },
  });
  await assert.rejects(() => badErrClient.call('ping'), (err) => err?.code === 'INVALID_RPC_RESPONSE');
  await badErrClient.close();

  // P2 #5 + P2 #9: C1 controls in string IDs are JSON-escaped on wire, and malformed ID-less `{}` returns INVALID_REQUEST
  const c1In = new PassThrough();
  const c1Out = new PassThrough();
  const rawWire = [];
  c1Out.on('data', (c) => rawWire.push(c.toString('utf8')));
  const c1Serve = runStdioRpcServer({
    input: c1In,
    output: c1Out,
    env: {},
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
  });
  c1In.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'id\x9d52;c;evil\x9c', method: 'ping' })}\n`);
  c1In.write('{}\n');
  c1In.end();
  await c1Serve;
  const wireText = rawWire.join('');
  assert.equal(/[\x7f-\x9f]/.test(wireText), false, 'serialized wire frames must escape C1 controls');
  const wireFrames = wireText.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(wireFrames.length, 2);
  const pingFrame = wireFrames.find((f) => f.id !== null);
  const badFrame = wireFrames.find((f) => f.id === null);
  assert.equal(pingFrame.id, 'id\x9d52;c;evil\x9c', 'decoded JSON id is preserved');
  assert.equal(badFrame.error.code, STDIO_RPC_ERRORS.INVALID_REQUEST);

  // P2 #6 + P2 #7 + P2 #8: non-ENOENT error propagates, corrupt host entry throws instead of dropping, non-root URL path rejected
  assert.equal(parseFleetTargetSpec('url:https://192.168.1.50:45821/team-a').ok, false);
  const corruptCfg = path.join(dir, 'corrupt-cfg');
  fs.mkdirSync(path.join(corruptCfg, 'fleet'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(corruptCfg, 'fleet', 'hosts.json'),
    JSON.stringify({ schemaVersion: 1, hosts: [{ name: 'ok', kind: 'ssh', host: 'ok' }, { name: 'bad', kind: 'ssh', host: '-evil' }] }),
    { mode: 0o600 }
  );
  assert.throws(() => readFleetRegistry({ configDir: corruptCfg }), (err) => err?.code === 'FLEET_REGISTRY_CORRUPT');
  assert.throws(
    () =>
      readFleetRegistry({
        configDir: scrubCfg,
        fsOps: /** @type {any} */ ({
          lstatSync: () => {
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          },
        }),
      }),
    (err) => err?.code === 'EACCES'
  );

  // Additional hardening: missing host field, empty existing hosts.json, unsafe parent dir, and fail-closed scrubbing
  const missingFieldCfg = path.join(dir, 'missing-field-cfg');
  fs.mkdirSync(path.join(missingFieldCfg, 'fleet'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(missingFieldCfg, 'fleet', 'hosts.json'),
    JSON.stringify({ schemaVersion: 1, hosts: [{ name: 'broken', kind: 'ssh' }] }),
    { mode: 0o600 }
  );
  assert.throws(() => readFleetRegistry({ configDir: missingFieldCfg }), (err) => err?.code === 'FLEET_REGISTRY_CORRUPT');

  const emptyCfg = path.join(dir, 'empty-cfg');
  fs.mkdirSync(path.join(emptyCfg, 'fleet'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(emptyCfg, 'fleet', 'hosts.json'), '   \n', { mode: 0o600 });
  assert.throws(() => readFleetRegistry({ configDir: emptyCfg }), (err) => err?.code === 'FLEET_REGISTRY_CORRUPT');

  // hm fleet list on a corrupt registry stays strictly read-only (does not create errors.jsonl)
  const corruptListEnv = buildIsolatedEnv(dir).env;
  corruptListEnv.HM_CONFIG_DIR = emptyCfg;
  const corruptListRes = spawnSync(process.execPath, [HM_BIN, 'fleet', 'list', '--json'], {
    env: corruptListEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(corruptListRes.status, 1);
  assert.equal(fs.existsSync(path.join(emptyCfg, 'errors.jsonl')), false, 'failed fleet list must stay read-only');

  // Group/world-writable ancestor refuses fleet directory creation before mkdirSync
  if (process.platform !== 'win32') {
    const unsafeParent = path.join(dir, 'world-writable-parent');
    fs.mkdirSync(unsafeParent, { recursive: true, mode: 0o777 });
    fs.chmodSync(unsafeParent, 0o777);
    assert.throws(() => addFleetHost('ssh:studio', { configDir: unsafeParent }), (err) => err?.code === 'FLEET_REGISTRY_UNSAFE');
    assert.equal(fs.existsSync(path.join(unsafeParent, 'fleet')), false);
  }

  // Windows ACL check: rejects untrusted write ACE even when owner is self
  assert.throws(
    () =>
      assertWindowsPrivateAclChain('C:\\Users\\demo\\AppData\\Roaming\\harness-mgr\\fleet\\hosts.json', {
        resolveSystemRoot: () => 'C:\\Windows',
        spawnSync: () => ({
          status: 0,
          stdout: [
            'self=S-1-5-21-1000-2000-3000-1001',
            'owner0=S-1-5-18',
            'badwriter0=',
            'owner1=S-1-5-21-1000-2000-3000-1001',
            'badwriter1=S-1-5-32-545',
          ].join('\n'),
        }),
      }),
    (err) => err?.code === 'FLEET_REGISTRY_UNSAFE' && /S-1-5-32-545/.test(err.message)
  );

  // URL readonly:true blocks mutating methods BEFORE calling resolveRemoteTarget/callRemote
  const urlHost = getFleetHost('lab', { configDir: scrubCfg });
  let urlDispatched = false;
  await assert.rejects(
    () =>
      callFleetTarget(urlHost, 'quit', {}, {
        readonly: true,
        env: { HM_REMOTE_CUSTOM_TOKEN: 'fixture-val' },
        resolveRemoteTargetFn: () => {
          urlDispatched = true;
          return { transport: 'http', url: urlHost.url, token: 'fixture-val' };
        },
        callRemoteFn: async () => {
          urlDispatched = true;
          return { ok: true };
        },
      }),
    (err) => err?.code === 'READONLY_METHOD_FORBIDDEN'
  );
  assert.equal(urlDispatched, false);

  // URL target rechecks revocation after HTTP response returns
  let urlRev = 1;
  await assert.rejects(
    () =>
      callFleetTarget(urlHost, 'ping', {}, {
        env: { HM_REMOTE_CUSTOM_TOKEN: 'fixture-val' },
        readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: urlRev }),
        resolveRemoteTargetFn: () => ({ transport: 'http', url: urlHost.url, token: 'fixture-val' }),
        callRemoteFn: async () => {
          urlRev = 2; // revoked while HTTP request was in flight
          return { ok: true };
        },
      }),
    (err) => err?.code === 'REMOTE_DISABLED'
  );

  // Hub kill-switch revocation while stdio RPC is in flight refuses to resolve the response
  let hubRev = 1;
  const hubClient = await openStdioRpcClient(sshHost, {
    configDir: scrubCfg,
    env: {},
    resolveCommand: (cmd) => `/usr/bin/${cmd}`,
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: hubRev }),
    spawnFn: () => {
      const child = /** @type {any} */ (new EventEmitter());
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => true;
      child.stdin.on('data', () => {
        hubRev = 2; // hub switched remote control off before peer responded
        child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'rpc-1', result: { ok: true } })}\n`);
      });
      return child;
    },
  });
  await assert.rejects(() => hubClient.call('ping'), (err) => err?.code === 'REMOTE_DISABLED');
  await hubClient.close();

  // hm remote --url ... serve --stdio rejects client target selectors with exit 2
  const { env: isolatedEnv } = buildIsolatedEnv(dir);
  const badServe = spawnSync(
    process.execPath,
    [HM_BIN, 'remote', '--url', 'https://192.168.1.50:45821', 'serve', '--stdio'],
    { env: isolatedEnv, encoding: 'utf8', shell: false, windowsHide: true, timeout: 20_000 }
  );
  assert.equal(badServe.status, 2);
  assert.match(`${badServe.stdout}${badServe.stderr}`, /--url.*serve|INVALID_OPTION/);

  // hm remote spawn --stdio is rejected cleanly instead of ignoring --stdio
  const badSpawnStdio = spawnSync(process.execPath, [HM_BIN, 'remote', 'spawn', '--stdio'], {
    env: isolatedEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(badSpawnStdio.status, 2);
  assert.match(`${badSpawnStdio.stdout}${badSpawnStdio.stderr}`, /--stdio|INVALID_OPTION/);

  // Failed final write on a real Writable stream does not crash with unhandled 'error'
  const failIn = new PassThrough();
  const failOut = new Writable({
    write(_chunk, _enc, cb) {
      cb(Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
    },
  });
  const failServe = runStdioRpcServer({
    input: failIn,
    output: failOut,
    env: {},
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
  });
  failIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'w-err', method: 'ping' })}\n`);
  failIn.end();
  await failServe;

  // Stalled reader (write callback never invoked) finishes within writeStallTimeoutMs
  const stallIn = new PassThrough();
  const stallOut = new Writable({
    write(_chunk, _enc, _cb) {
      // Never invoke callback: simulates a client that stopped reading stdout
    },
  });
  const stallServe = runStdioRpcServer({
    input: stallIn,
    output: stallOut,
    env: {},
    writeStallTimeoutMs: 40,
    readControlConfig: () => ({ remoteControlEnabled: true, remoteControlRevocation: 0 }),
  });
  stallIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'stall-1', method: 'ping' })}\n`);
  stallIn.end();
  await stallServe;

  // hm fleet ping honors HM_TIMEOUT and hm fleet add/remove honor --quiet
  let seenPingTimeout = null;
  await cmdFleet(
    { flags: new Set(['--json']), positional: ['ping', 'lab'], jsonMode: true, quietMode: false, signal: null },
    {
      configDir: scrubCfg,
      env: { HM_TIMEOUT: '2s' },
      callFleetTarget: async (_h, _m, _p, opts) => {
        seenPingTimeout = opts.timeoutMs;
        return { ok: true, appVersion: '2.18.0', protocolVersion: 1 };
      },
    }
  );
  assert.equal(seenPingTimeout, 2000);

  const quietLogs = [];
  const origLog2 = console.log;
  console.log = (...a) => quietLogs.push(a.join(' '));
  try {
    await cmdFleet(
      { flags: new Set(['--quiet']), positional: ['add', 'quietbox', 'ssh:quietbox'], jsonMode: false, quietMode: true, signal: null },
      { configDir: scrubCfg }
    );
    await cmdFleet(
      { flags: new Set(['--quiet']), positional: ['remove', 'quietbox'], jsonMode: false, quietMode: true, signal: null },
      { configDir: scrubCfg }
    );
  } finally {
    console.log = origLog2;
  }
  assert.deepEqual(quietLogs, [], '--quiet suppresses informational Added/Removed stdout notices');
});

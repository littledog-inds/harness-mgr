#!/usr/bin/env node
// Live stdio MCP E2E gate (#477): drives the real `hm mcp-server` over JSON-RPC 2.0 in a throwaway
// sandbox HOME, first with `--allow-write`, then read-only. Exit 0 on pass, 1 on the first failure.
// Zero runtime dependencies; Node >=20 ESM; shell: false.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const HM_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hm.js');
const REQUEST_TIMEOUT_MS = 90_000;
const DISCOVER_MAX_BYTES = 128 * 1024;
// The sandbox user name. It must never reach the client: home paths are reported as `~`.
const USER_MARKER = 'hmleakuser477';
// Synthetic, assembled at run time so secret scanners do not flag this file.
const SECRET = ['sk', 'ant', 'api03', 'E2e477'.repeat(8)].join('-');

const READ_TOOLS = [
  'hm_backup_diff',
  'hm_backups_list',
  'hm_discover',
  'hm_doctor',
  'hm_ecosystem',
  'hm_hooks',
  'hm_lsp_list',
  'hm_mcp_list',
  'hm_ps',
  'hm_skills',
  'hm_status',
  'hm_wsl_status',
];
const WRITE_TOOLS = ['hm_backup_create', 'hm_doctor_fix'];

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, text, { mode: 0o600 });
}

function createSandbox() {
  // `.native` also expands Windows 8.3 names (`RUNNER~1`): HOME must be spelled the way the OS
  // reports paths under it, as a real profile directory is.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-e2e-mcp-')));
  const home = path.join(root, 'Users', USER_MARKER);
  const work = path.join(home, 'work');
  const dirs = {
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    TMPDIR: path.join(root, 'tmp'),
  };
  for (const dir of [work, ...Object.values(dirs)]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const settings = path.join(home, '.claude', 'settings.json');
  const hookScript = path.join(home, '.claude', 'hooks', 'e2e.sh');
  writeFile(hookScript, '#!/bin/sh\r\nexit 0\r\n');
  writeFile(
    settings,
    `${JSON.stringify(
      {
        theme: 'dark',
        env: { ANTHROPIC_API_KEY: SECRET },
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'bash ~/.claude/hooks/e2e.sh', timeout: 5 }] }] },
      },
      null,
      2
    )}\n`
  );
  writeFile(
    path.join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        e2e: { command: 'node', args: ['server.js', '--api-key', SECRET], env: { API_KEY: SECRET } },
        remote: { type: 'http', url: `https://mcp.example.test/${SECRET}` },
      },
    })
  );

  // Allowlisted environment: no host `*_HOME` / `*_CONFIG_DIR` / token variable can leak in.
  const inherited = {};
  for (const key of ['SystemRoot', 'windir', 'ComSpec', 'PATHEXT', 'SystemDrive', 'ProgramFiles', 'ProgramData']) {
    if (process.env[key]) inherited[key] = process.env[key];
  }
  const systemDirs =
    process.platform === 'win32' ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')] : ['/usr/bin', '/bin'];
  const env = {
    ...inherited,
    ...dirs,
    TEMP: dirs.TMPDIR,
    TMP: dirs.TMPDIR,
    PATH: [path.dirname(process.execPath), ...systemDirs].join(path.delimiter),
    HOME: home,
    USERPROFILE: home,
    USER: USER_MARKER,
    USERNAME: USER_MARKER,
    HM_CONFIG_DIR: path.join(home, '.hm-config'),
    HM_BACKUP_DIR: path.join(home, '.hm-backups'),
    NO_COLOR: '1',
  };
  return { root, work, env, settings, hookScript };
}

function startServer(sandbox, extraArgs) {
  const child = spawn(process.execPath, [HM_BIN, 'mcp-server', ...extraArgs], {
    cwd: sandbox.work,
    env: sandbox.env,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  const pending = new Map();
  let lastTextBytes = 0;
  const transcript = [];
  // Kept so noise that arrives while nothing is pending still fails `close()`.
  let protocolError = null;
  const failAll = (err) => {
    for (const { reject } of pending.values()) reject(err);
    pending.clear();
  };
  const closed = new Promise((resolve) => {
    child.on('close', (code) => {
      failAll(new Error(`mcp-server exited with code ${code}: ${stderr}`));
      resolve(code);
    });
  });
  child.on('error', failAll);
  child.stdin.on('error', failAll);
  createInterface({ input: child.stdout }).on('line', (line) => {
    transcript.push(line);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      protocolError ??= new Error(`non-JSON line on stdout: ${line.slice(0, 200)}`);
      failAll(protocolError);
      return;
    }
    pending.get(msg.id)?.resolve(msg);
    pending.delete(msg.id);
  });

  let nextId = 0;
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (method, params) => {
    const id = ++nextId;
    let timer;
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${method} timed out`)), REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject });
      send({ id, method, params });
    }).finally(() => clearTimeout(timer));
  };

  return {
    request,
    /** Call a tool that must succeed; returns its `structuredContent`. */
    async call(name, args = {}) {
      const started = Date.now();
      const msg = await request('tools/call', { name, arguments: args });
      assert.equal(msg.error, undefined, `${name}: ${JSON.stringify(msg.error)}`);
      const { result } = msg;
      assert.equal(result.isError, false, `${name}: ${result.content?.[0]?.text}`);
      assert.ok(result.structuredContent, `${name}: structuredContent`);
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent, `${name}: text matches structuredContent`);
      const bytes = (lastTextBytes = Buffer.byteLength(result.content[0].text));
      console.log(`  ok ${name} ${JSON.stringify(args).slice(0, 60)} (${Date.now() - started} ms, ${bytes} B)`);
      return result.structuredContent;
    },
    /** Size of the text block returned by the latest `call`. */
    lastTextBytes: () => lastTextBytes,
    async initialize() {
      const msg = await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'hm-e2e-mcp', version: '1' },
      });
      assert.equal(msg.result?.serverInfo?.name, 'harness-mgr', JSON.stringify(msg));
      assert.ok(msg.result.capabilities.tools);
      send({ method: 'notifications/initialized' });
    },
    async toolNames() {
      return (await request('tools/list', {})).result.tools.map((t) => t.name).sort();
    },
    /** Close stdin, then require a clean exit, an empty stderr, and a leak-free transcript. */
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
      const code = await closed;
      clearTimeout(timer);
      assert.ifError(protocolError);
      assert.equal(code, 0, `exit code; stderr: ${stderr}`);
      assert.equal(stderr, '', 'no stderr noise');
      const output = transcript.join('\n');
      assert.equal(output.includes(SECRET), false, 'planted secret leaked');
      const at = output.toLowerCase().indexOf(USER_MARKER);
      assert.equal(at, -1, `user name / home path leaked: …${output.slice(Math.max(0, at - 200), at + 60)}…`);
    },
    /** Kill and wait, so the sandbox is not removed under a live process. */
    async kill() {
      child.kill('SIGKILL');
      await closed;
    },
  };
}

async function runWriteSession(server, sandbox) {
  console.log('# mcp-server --allow-write');
  await server.initialize();
  assert.deepEqual(await server.toolNames(), [...READ_TOOLS, ...WRITE_TOOLS].sort());

  const backup = await server.call('hm_backup_create', { note: 'e2e' });
  assert.ok(backup.id && backup.entryCount > 0, JSON.stringify(backup));

  const edited = fs.readFileSync(sandbox.settings, 'utf8').replace('"dark"', '"e2e-edited-theme"');
  fs.writeFileSync(sandbox.settings, edited);
  const diff = await server.call('hm_backup_diff', { id: backup.id });
  assert.ok(
    diff.files.some((f) => f.lines.some((l) => l.includes('e2e-edited-theme'))),
    'diff contains the edit'
  );

  // `hook-crlf` only: its target is inside the sandbox on every OS (other kinds can reach host state).
  const kind = 'hook-crlf';
  const plan = await server.call('hm_doctor_fix', { dryRun: true, kind });
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.summary.planned, 1, JSON.stringify(plan));
  assert.ok(fs.readFileSync(sandbox.hookScript, 'utf8').includes('\r'), 'dry run changes nothing');
  const applied = await server.call('hm_doctor_fix', { kind });
  assert.equal(applied.summary.applied, 1, JSON.stringify(applied));
  assert.ok(applied.backupId, 'a pre-mutation backup was taken');
  assert.equal(fs.readFileSync(sandbox.hookScript, 'utf8').includes('\r'), false, 'the hook script now has LF endings');
  return backup.id;
}

async function runReadOnlySession(server, snapshotId) {
  console.log('# mcp-server (read-only)');
  await server.initialize();
  assert.deepEqual(await server.toolNames(), READ_TOOLS);

  // Harmless arguments: if the refusal ever regresses, the probe must not change host state.
  const probes = { hm_backup_create: {}, hm_doctor_fix: { dryRun: true, kind: 'hook-crlf' } };
  for (const name of WRITE_TOOLS) {
    const msg = await server.request('tools/call', { name, arguments: probes[name] });
    assert.equal(msg.error?.code, -32010, `${name} is refused`);
  }
  for (const args of [{ bogus: true }, { limit: 999 }]) {
    const msg = await server.request('tools/call', { name: 'hm_discover', arguments: args });
    assert.equal(msg.error?.code, -32602, `hm_discover ${JSON.stringify(args)}`);
  }
  for (const cwd of ['\\\\fileserver\\share', '\\\\wsl.localhost\\Ubuntu\\home']) {
    const msg = await server.request('tools/call', { name: 'hm_doctor', arguments: { cwd } });
    assert.equal(msg.result?.isError, true, `cwd ${cwd}`);
    assert.match(msg.result.content[0].text, /remote, UNC, or WSL/);
  }
  console.log('  ok adversarial rejections');

  const args = { hm_backup_diff: { id: snapshotId }, hm_discover: { limit: 10 } };
  for (const name of READ_TOOLS) {
    const payload = await server.call(name, args[name]);
    if (name === 'hm_discover') assert.ok(payload.returnedCount > 0);
    if (name === 'hm_mcp_list') assert.ok(payload.totalCount >= 2, 'the planted MCP servers are listed');
  }
  // The size budget applies to the default request (20 items per category).
  await server.call('hm_discover');
  const bytes = server.lastTextBytes();
  assert.ok(bytes < DISCOVER_MAX_BYTES, `hm_discover is ${bytes} B (budget ${DISCOVER_MAX_BYTES})`);
}

const sandbox = createSandbox();
let server;
try {
  server = startServer(sandbox, ['--allow-write']);
  const snapshotId = await runWriteSession(server, sandbox);
  await server.close();
  server = startServer(sandbox, []);
  await runReadOnlySession(server, snapshotId);
  await server.close();
  console.log('MCP E2E passed');
} catch (err) {
  await server?.kill();
  console.error(`MCP E2E failed: ${err?.stack || err}`);
  process.exitCode = 1;
} finally {
  fs.rmSync(sandbox.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

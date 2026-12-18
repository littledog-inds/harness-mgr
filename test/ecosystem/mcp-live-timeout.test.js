import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { buildTier3RemediationSteps } from '../../src/doctor-tier3.js';
import { probeMcpServersLive, probeStdioMcpServer } from '../../src/live-probes.js';
import { createMcpStderrTail } from '../../src/probes/mcp-timeout.js';
import { rmTemp } from '../helpers/rm-temp.js';

const retry = /hm doctor --live --timeout 30s/;

// No package downloads. Exercise the real stdio parser, timeout and cleanup with fake pipes.
function fakeSpawn(onInit = () => {}) {
  return (command, _args, options) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { this.signalCode = 'SIGKILL'; },
    });
    child.stdin.once('data', chunk => onInit(child, options, command, JSON.parse(chunk.toString())));
    return child;
  };
}

test('#1208: first-run advice reaches both the server error and Doctor steps across platforms', async () => {
  const cases = [
    ['${RUNNER}', 'uvx'], ['npx', 'npx'], ['/opt/bin/bunx', 'bunx'],
    ['C:\\Program Files\\tools\\PNPX.CMD', 'pnpx'], ['/mnt/c/tools/pipx.exe', 'pipx'],
    ['cmd.exe', 'npx', ['/C', 'npx.cmd']], ['node', 'npx', ['C:\\tools\\npx-cli.js']],
  ];
  const result = await probeMcpServersLive({
    servers: cases.map(([command, , args], i) => ({ name: String(i), command, args })),
    env: { RUNNER: '/private-dir/uvx' }, timeoutMs: 100, spawnFn: fakeSpawn(),
  });
  assert.equal(result.summary.timedOut, cases.length);
  assert.equal(result.summary.failed, 0);
  assert.doesNotMatch(JSON.stringify(result), /private-dir|Program Files|npx-cli/);
  for (const [i, [, runner]] of cases.entries()) {
    const item = result.items[i];
    assert.equal(item.kind, 'mcp-live-timeout');
    assert.equal(item.severity, 'warn');
    assert.equal(item.detail, result.servers[i].error);
    for (const text of [item.detail, buildTier3RemediationSteps(item).join(' ')]) {
      assert.ok(text.includes(runner), text);
      assert.match(text, /first run.*resolve and download/i);
      assert.match(text, retry);
      assert.doesNotMatch(text, /PATH|stderr|--allow-workspace-mcp/);
    }
  }
});

test('#1208: plain, initialized and remote servers get timeout advice without package or PATH guesses', async () => {
  const result = await probeMcpServersLive({
    servers: [
      { name: 'npx', command: 'not-uvx', args: ['npx'] },
      { name: 'ready', command: 'uvx' },
      { name: 'discovered', command: 'bunx' },
      { name: 'remote', transport: 'http', url: 'https://example.invalid/mcp', command: 'npx' },
    ],
    env: {}, timeoutMs: 150,
    spawnFn: fakeSpawn((child, _options, cmd, discovery) => {
      // Both servers stall on tools/list, after startup has completed.
      const reply = payload => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: discovery.id, ...payload }) + '\n');
      if (cmd === 'uvx') {
        child.stdin.once('data', chunk => {
          const { id, params } = JSON.parse(chunk.toString());
          reply({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} } } });
        });
        reply({ error: { code: -32601, message: 'Unknown method' } });
      } else if (cmd === 'bunx') {
        reply({ result: {
          resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} },
          cacheScope: 'private', ttlMs: 0,
        } });
      }
    }),
    fetchFn: async () => { throw new Error('timed out'); },
  });
  assert.equal(result.summary.timedOut, 4);
  for (const item of result.items) {
    for (const text of [item.detail, buildTier3RemediationSteps(item).join(' ')]) {
      assert.match(text, retry);
      assert.doesNotMatch(text, /first run|download|PATH/);
      assert.match(text, item.transport === 'http' ? /remote MCP endpoint/ : /server logs/);
    }
  }
  assert.match(buildTier3RemediationSteps({ kind: 'mcp-live-error' }).join(' '), /PATH/);
});

test('#1208: retry guidance preserves workspace opt-in and allows more time after 30s', async () => {
  const { items } = await probeMcpServersLive({
    servers: [{ name: 'local', workspaceScoped: true, command: 'npx' }],
    allowWorkspaceMcp: true, env: {}, timeoutMs: 100, spawnFn: fakeSpawn(),
  });
  assert.match(items[0].detail, /trust this workspace.*--timeout 30s --allow-workspace-mcp/);
  const steps = latencyMs => buildTier3RemediationSteps({ ...items[0], latencyMs }).join(' ');
  assert.match(steps(NaN), retry);
  assert.match(steps(30_000), /hm doctor --live --timeout 60s --allow-workspace-mcp/);
  assert.match(steps(60_000), /--timeout 120s/);
  assert.match(steps(120_000), /--timeout 300s/);
  assert.match(steps(300_000), /maximum timeout/);
  assert.doesNotMatch(steps(300_000), /--timeout/);
});

test('#1208: short env values do not erase network and authentication error codes', () => {
  const tail = createMcpStderrTail();
  tail.push('ECONNREFUSED E401 EACCES\nE403');
  assert.equal(tail.format(null, { LANG: 'C', DEBUG: '1', CUSTOM: 'E403' }), 'ECONNREFUSED E401 EACCES');
  tail.push('-suffix\nprefix-ENOENT');
  assert.doesNotMatch(tail.format(null, { A: 'E403-', B: '-ENOENT' }), /E403|ENOENT/);
});

test('#1208: stderr preserves diagnostics across chunks without exposing credentials or child env', async () => {
  const result = await probeMcpServersLive({
    servers: [{ name: 'slow', command: 'uvx', env: { CUSTOM: 'EACCES' }, envVars: ['OTHER'] }],
    env: { OTHER: 'opaque-fixture' }, timeoutMs: 100,
    spawnFn: fakeSpawn((child, options) => {
      child.stderr.write(Buffer.from('Downloading https://example.invalid/private?token=opaque-fixture\r\nAuthoriz'));
      child.stderr.write('ation: Bearer opaque-fixture\n' + options.env.CUSTOM + ' ' + options.env.OTHER);
      child.stderr.write('\n\x1b[31mFailed to fe');
      child.stderr.write('tch\x1b[0m: EAI_AGAIN');
    }),
  });
  assert.equal(result.servers[0].status, 'timeout');
  assert.match(result.servers[0].error, /stderr: Downloading .*Failed to fetch EAI_AGAIN/);
  assert.match(result.items[0].detail, /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(result), /opaque|fixture|EACCES|invalid|private|31m|Bearer/);
});

test('#1208: oversized and repeated stderr writes retain only bounded recent diagnostics', () => {
  const tail = createMcpStderrTail();
  assert.equal(tail.format(null, {}), '');
  tail.push(Buffer.from('ENOENT\n' + 'x'.repeat(64 * 1024) + '\nResolving\n'));
  tail.push('Downloading\r\n');
  assert.equal(tail.format(null, {}), '[REDACTED] / Resolving / Downloading');
  for (let i = 0; i < 2000; i++) tail.push('ETIMEDOUT ');
  tail.push('\nInstalling\nE403\nENOSPC');
  assert.equal(tail.format(null, {}), 'ETIMEDOUT ETIMEDOUT ETIMEDOUT / Installing / E403 / ENOSPC');
});

test('#1208: a child exit before timeout still suppresses stderr', async () => {
  const result = await probeStdioMcpServer({ command: 'uvx' }, {
    env: {}, timeoutMs: 100,
    spawnFn: fakeSpawn(child => {
      child.stderr.write('EACCES');
      child.emit('close', 1, null);
    }),
  });
  assert.equal(result.status, 'error');
  assert.doesNotMatch(JSON.stringify(result), /EACCES|stderr|--timeout/);
});

test('#1208: CLI help and a real hanging child honor --timeout over HM_TIMEOUT', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1208-'));
  t.after(() => rmTemp(home));
  const cwd = path.join(home, 'work');
  fs.mkdirSync(cwd);
  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const run = args => spawnSync(process.execPath, [bin, 'doctor', ...args], {
    cwd, encoding: 'utf8', shell: false, windowsHide: true, timeout: 30000,
    env: {
      ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'),
      APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
      XDG_CACHE_HOME: home, HM_CONFIG_DIR: path.join(home, 'config'), HM_TIMEOUT: '30s',
      HM_OFFLINE: '0', NO_COLOR: '1',
    },
  });
  const help = run(['--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout.replace(/\s+/g, ' '), /--timeout .*?hm doctor --live probes/);
  const script = 'console.error("Downloading", process.env.CUSTOM, "ENOTFOUND"); setInterval(() => {}, 1000)';
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: { slow: { command: process.execPath, args: ['-e', script], env: { CUSTOM: 'opaque-fixture' } } },
  }), { mode: 0o600, flag: 'wx' });
  const result = run(['--live', '--timeout', '1500ms', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const server = JSON.parse(result.stdout).liveProbes.mcpServers.find(s => s.name === 'slow');
  assert.equal(server.status, 'timeout');
  assert.match(server.error, /timed out after 1500ms.*stderr: Downloading ENOTFOUND/);
  assert.match(server.error, retry);
  assert.doesNotMatch(result.stdout + result.stderr, /opaque-fixture/);
});

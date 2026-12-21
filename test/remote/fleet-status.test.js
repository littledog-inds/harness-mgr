import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import { collectFleetStatus, inventoryVersions, applyGold } from '../../src/fleet/status.js';
import { fleetHtml } from '../../src/fleet/contact-sheet.js';
import { formatFleet, backupAge } from '../../src/fleet/display.js';
import { authStates, projectGitStatus, sessionCounts, quotaFromTail, recentQuota } from '../../src/fleet/readiness.js';
import { formatPreflight, projectPreflight, remotePreflight } from '../../src/fleet/preflight.js';
import { createStdioRpcDispatcher } from '../../src/remote/stdio-server.js';
import { addFleetHost } from '../../src/fleet/registry.js';
import { runWithInputSource } from '../../src/remote/capability.js';
import { createFleetController, renderFleet } from '../../src/tui/fleet.js';
import { createKeypressHandler } from '../../src/tui/keypress.js';
import { buildCommandPaletteItems } from '../../src/tui/palette.js';
import { getVisibleTabs, createInitialTuiState } from '../../src/tui/state.js';
import { renderFrame } from '../../src/tui/render.js';
import { stripAnsi, visibleLength } from '../../src/ansi.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fleet-'));
after(() => rmTemp(dir));
const saved = { ...process.env };
process.env.HM_CONFIG_DIR = dir;
delete process.env.HM_NO_REMOTE;
after(() => { process.env = saved; });
const now = Date.UTC(2026, 2, 8, 12);
const data = {
  inventory: { appVersion: '3.1.0', harnesses: [
    { id: 'codex', installed: true, installedVersion: '1.0.0', latestVersion: '2.0.0' },
    { id: 'other', installed: false },
  ] },
  'backups.status': { snapshots: [{ createdAt: new Date(now - 7200000).toISOString() }] },
  'doctor.report': { summary: { errors: 1, warnings: 2 } },
  ps: { available: true, activeProcesses: [{}, {}] },
};
const localHandlers = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, async () => v]));
const hosts = ['ssh', 'docker', 'wsl', 'url'].map(kind => ({ kind, name: kind }));

test('parallel F1 fan-out reuses and closes clients, isolates partial and offline rows, compares against gold', async () => {
  const opened = [], closed = [], requests = [];
  const run = collectFleetStatus({
    hosts, localHandlers, gold: 'SSH', now,
    openClient: async (host, opts) => {
      assert.equal(opts.readonly, true);
      assert.equal(opts.wakeStopped, false);
      opened.push(host.kind);
      if (host.kind === 'wsl') throw new Error('private stderr');
      return {
        async call(method, params) {
          requests.push([method, params]);
          if (method === 'ps' && host.kind === 'docker') throw new Error('private stderr');
          if (method === 'inventory') return { appVersion: '3.0.0', harnesses: [{ id: 'codex', version: '2.0.0' }] };
          return data[method];
        },
        async close() { closed.push(host.kind); },
      };
    },
    callFleetTarget: async (_, method, params) => {
      if (method === 'inventory') {
        assert.equal(params.includeContent, false);
        return { host: { appVersion: '3.1.0' }, harnesses: [] };
      }
      return data[method];
    },
  });
  assert.deepEqual(opened, ['ssh', 'docker', 'wsl']);
  const report = await run;
  assert.equal(requests.length, 8);
  assert.deepEqual(requests.find(([m]) => m === 'backups.status')[1], { limit: 1 });
  assert.deepEqual(closed.sort(), ['docker', 'ssh']);
  assert.deepEqual(report.rows.map(r => r.status), ['online', 'online', 'partial', 'offline', 'online']);
  assert.deepEqual(report.rows.map(r => r.drift), [100, 0, 0, null, 100]);
  const [row] = report.rows;
  assert.deepEqual([row.doctorScore, row.activeAgents, row.outdated, row.backupAgeSeconds], [86, 2, 1, 7200]);
  assert.equal(report.rows[2].activeAgents, null);
  assert.equal(report.rows[4].appVersion, '3.1.0');
  assert.equal(report.rows[4].outdated, 0);
  assert.ok(applyGold(report.rows, 'wsl').every(r => r.drift === null));
  assert.match(formatFleet(report), /local.*3\.1\.0.*86.*100%.*2h.*2.*1.*codex@1\.0\.0/);
  assert.doesNotMatch(JSON.stringify(report), /private stderr/);
  assert.match(fleetHtml(report), /Content-Security-Policy/);
  assert.match(fleetHtml(report), /offline/);
});

test('unknown version, no backup, failed probes, host collision, lock and bad gold', async () => {
  const report = await collectFleetStatus({
    localHandlers: { ...localHandlers, 'backups.status': () => ({ snapshots: [] }), ps: () => ({ available: false, activeProcesses: [] }) },
    hosts: [{ name: 'local', kind: 'ssh' }], openClient: () => { throw Error(); },
  });
  assert.equal(report.rows[1].name, '@local');
  assert.equal(backupAge(report.rows[0]), 'none');
  assert.equal(report.rows[0].activeAgents, null);
  assert.equal(backupAge(report.rows[1]), '?');
  assert.equal(inventoryVersions({ harnesses: [{ id: 'codex' }] }).harnesses[0].outdated, null);
  await assert.rejects(collectFleetStatus({ hosts, gold: 'absent' }), { code: 'UNKNOWN_HOST' });
  await assert.rejects(collectFleetStatus({ env: { HM_NO_REMOTE: '1' } }), { code: 'REMOTE_DISABLED' });
});

test('preflight reports only allowed fields and skew, never endpoint data or control sequences', () => {
  const report = projectPreflight('lab', {
    appVersion: '2.0.0', diskFreeBytes: 0, git: { branch: 'feature/test', dirty: true },
    sessions: { tmux: 2, rex: 0, herdr: -1, extra: 'private' }, codexQuota: 'limited',
    harnesses: [{ id: 'codex', status: 'present', version: '1.2.3', path: 'private' },
      { id: 'malformed\n', version: 'private' }, { id: 'extra', status: 'private', version: '1\x1b]52;private' }],
  }, data.inventory);
  assert.equal(report.hm.different, true);
  assert.equal(report.harnesses[0].version.different, true);
  assert.equal(report.harnesses[1].version.different, null);
  assert.equal(report.diskFreeBytes, 0);
  assert.deepEqual(report.sessions, { tmux: 2, rex: 0, herdr: null });
  assert.doesNotMatch(JSON.stringify(report), /private/);
  assert.match(formatPreflight(report), /auth: present.*\n.*\nCodex quota: limited[\s\S]*feature\/test dirty/);
});

test('git porcelain, CRLF, detached HEAD and unborn branches', () => {
  assert.deepEqual(projectGitStatus('## main...origin/main\r\n'), { branch: 'main', dirty: false });
  assert.deepEqual(projectGitStatus('## HEAD (no branch)\n?? private\n'), { branch: '(detached)', dirty: true });
  assert.deepEqual(projectGitStatus('## No commits yet on new\n'), { branch: 'new', dirty: false });
  assert.equal(projectGitStatus('not a repo'), null);
});

test('session probes run outside tmux, deduplicate workspaces and isolate backend errors', async () => {
  const opts = {
    env: {}, resolveBinary: name => name,
    runner: async (cmd, args, options) => {
      assert.equal(options.shell, false);
      if (cmd === 'tmux') {
        assert.deepEqual(args, ['list-sessions', '-F', '#{session_id}']);
        return { code: 0, stdout: '$1\r\n$2\r\n' };
      }
      if (cmd === 'rex') {
        assert.deepEqual(args, ['--autostart=false', 'ls', '--json']);
        return { code: 0, stdout: '[]' };
      }
      return { code: 0, stdout: JSON.stringify({ panes: [
        { pane_id: 'a', workspace_id: 'w' }, { pane_id: 'b', workspace_id: 'w' },
      ] }) };
    },
  };
  assert.deepEqual(await sessionCounts(opts), { tmux: 2, rex: 0, herdr: 1 });
  const failed = await sessionCounts({ ...opts, runner: async cmd => ({
    code: 1, stderr: cmd === 'tmux' ? 'no server running' : 'error',
  }) });
  assert.deepEqual(failed, { tmux: 0, rex: null, herdr: null });
  const noSocket = await sessionCounts({ ...opts, runner: async () => ({
    code: 1, stderr: 'error connecting to socket (No such file or directory)',
  }) });
  assert.equal(noSocket.tmux, 0);
  const denied = await sessionCounts({ ...opts, runner: async () => ({ code: 1, stderr: 'permission denied' }) });
  assert.equal(denied.tmux, null);
});

test('cached quota ignores stale, expired and malformed events and symlink leaves', () => {
  const event = used => JSON.stringify({ timestamp: new Date(now).toISOString(), payload: {
    type: 'token_count', rate_limits: { primary: { used_percent: used, resets_at: now / 1000 + 120 } },
  } });
  assert.equal(quotaFromTail(event(90), now), 'available');
  assert.equal(quotaFromTail(event(100), now + 121000), 'unknown');
  assert.equal(quotaFromTail(event(100), now + 7200000), 'unknown');
  assert.equal(quotaFromTail(event(90) + '\n' + event(100) + '\n{"rate_limits"', now), 'limited');
  const d = new Date(now);
  const folder = path.join(dir, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'rollout-1.jsonl'), event(90));
  if (process.platform !== 'win32') {
    fs.writeFileSync(path.join(dir, 'outside'), event(100));
    fs.symlinkSync(path.join(dir, 'outside'), path.join(folder, 'rollout-2.jsonl'));
  }
  assert.equal(recentQuota(dir, now, {}), 'available');
  assert.equal(recentQuota(dir, now, { CODEX_HOME: '~/empty' }), 'unknown');
  assert.equal(recentQuota(path.join(dir, 'separate'), now, { CODEX_HOME: path.join(dir, '.codex') }), 'available');
});

test('stdio preflight rejects path overrides and returns a compact read-only response', async () => {
  const dispatcher = createStdioRpcDispatcher({
    toolHandlers: { hm_status: async () => ({ harnesses: [{ id: 'example', installed: true, installedVersion: '1.2.3' }] }) },
  });
  const rpc = params => dispatcher.handleMessage({ jsonrpc: '2.0', method: 'preflight', params, id: 1 });
  assert.ok((await rpc({ cwd: '.' })).error);
  const { result } = await rpc({});
  assert.equal(result.harnesses[0].version, '1.2.3');
  assert.ok(result.diskFreeBytes >= 0);
  assert.equal(result.codexQuota, 'unknown');
  assert.deepEqual(Object.keys(result).sort(), ['appVersion', 'codexQuota', 'diskFreeBytes', 'git', 'harnesses', 'sessions']);
});

test('registered preflight uses one read-only call, hides transport failures and closes', async () => {
  addFleetHost('ssh:lab', { configDir: dir });
  let closed = 0;
  const openClient = async (_, options) => {
    assert.equal(options.readonly, true);
    return { call: async method => {
      assert.equal(method, 'preflight');
      return { appVersion: '1.0.0', harnesses: [], diskFreeBytes: 123 };
    }, close: () => closed++ };
  };
  const report = await remotePreflight('LAB', { configDir: dir, openClient });
  assert.equal(report.diskFreeBytes, 123);
  assert.equal(closed, 1);
  await assert.rejects(remotePreflight('lab', { configDir: dir, openClient: async () => { throw Error('private'); } }), /^Error: Preflight failed\./);
  await assert.rejects(remotePreflight('absent', { configDir: dir }), { code: 'UNKNOWN_HOST' });
});

test('Fleet tab opens via palette, renders the dashboard and changes gold without a new request', async () => {
  const state = createInitialTuiState();
  const items = buildCommandPaletteItems(state, { onSelectTabId: id => { state.tempRevealedTab = id; } });
  items.find(i => i.id === 'nav:fleet').run();
  state.tab = getVisibleTabs(state).findIndex(t => t.id === 'fleet');
  assert.ok(state.tab > 0);
  const report = await collectFleetStatus({ hosts: [hosts[0]], openClient: () => { throw Error(); }, localHandlers, now });
  let calls = 0;
  const ctl = createFleetController(state, () => {}, {}, async () => ({
    collectFleetStatus: async () => { calls++; return report; }, applyGold,
  }));
  await runWithInputSource('remote', () => ctl.refresh());
  assert.equal(calls, 0);
  await ctl.refresh();
  const frame = stripAnsi(renderFrame(state, 100, 24));
  assert.match(frame, /Gold: local/);
  assert.match(frame, /codex@1\.0\.0/);
  assert.match(frame, /offline/);
  report.rows[0].harnesses.push({ key: 'extra', version: '2.0.0' });
  ctl.keypress('', { name: 'pagedown' });
  assert.match(renderFleet(state.fleet, 60, 15).join('\n'), /2\/2 extra@2\.0\.0/);
  state.config = { ...state.config, keybindings: {} };
  let quit = false;
  const press = createKeypressHandler({
    state, runtime: {}, services: {}, actions: {}, actionMenu: {},
    core: { isSmallTerminal: () => false, fleetKeypress: ctl.keypress, triggerExit: () => { quit = true; } },
  });
  await press('j', { name: 'j' });
  await press('g', { name: 'g' });
  assert.equal(state.fleet.report.gold, 'ssh');
  assert.equal(calls, 1);
  assert.ok(renderFleet(state.fleet, 60, 15).every(line => visibleLength(line) === 60));
  await press('k', { name: 'k' });
  assert.equal(state.fleet.index, 0);
  await press('r', { name: 'r' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(state.fleet.report.gold, 'ssh');
  await press('q', { name: 'q' });
  assert.equal(quit, true);
});

test('tab cancellation detaches late results and ignores duplicate refreshes', async () => {
  const state = {};
  let calls = 0;
  const ctl = createFleetController(state, () => {}, {}, async () => {
    calls++;
    return { collectFleetStatus: async () => ({ rows: [] }) };
  });
  const pending = ctl.refresh();
  void ctl.refresh();
  ctl.cancel();
  await pending;
  assert.equal(calls, 1);
  assert.equal(state.fleet, null);
  assert.match(renderFleet(state.fleet, 60, 15)[0], /Press r/);
});

test('CLI JSON and HTML work with an empty registry, conflicts and locks fail early', () => {
  const home = fs.mkdtempSync(path.join(dir, 'cli-'));
  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const cli = (args, env = {}) => spawnSync(process.execPath, [bin, ...args], {
    cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home, HM_CONFIG_DIR: home,
      HM_CACHE_DIR: home, HM_NO_TELEMETRY: '1', ...env }, encoding: 'utf8', timeout: 30000,
  });
  const res = cli(['fleet', 'status', '--gold', 'local', '--json']);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(res.stdout);
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].name, 'local');
  assert.ok(report.rows[0].appVersion);
  const html = cli(['fleet', 'status', '--html']);
  assert.equal(html.status, 0, html.stderr);
  assert.match(html.stdout, /^<!doctype html>/);
  for (const args of [['fleet', 'status', '--gold', 'absent'], ['fleet', 'status', '--json', '--html'],
    ['fleet', 'list', '--html'], ['remote', 'preflight'], ['remote', 'preflight', 'absent'],
    ['remote', 'preflight', 'lab', '--pid', '42']]) {
    assert.equal(cli(args).status, 2, args.join(' '));
  }
  assert.equal(cli(['fleet', 'status'], { HM_NO_REMOTE: '1' }).status, 2);
});

test('both CLI commands use a registered URL, redact remote data and honor gold selection', async t => {
  const { createServer } = await import('node:http');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { randomUUID } = await import('node:crypto');
  const home = fs.mkdtempSync(path.join(dir, 'loopback-'));
  const credential = randomUUID();
  const methods = [];
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + credential) return res.writeHead(403).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    const { method } = JSON.parse(body);
    methods.push(method);
    const result = method === 'preflight' ? {
      ...data.inventory, git: { branch: 'main', dirty: true }, diskFreeBytes: 8000,
      sessions: { tmux: 1, rex: 0, herdr: 0 }, codexQuota: 'available',
      harnesses: [{ id: 'codex', version: '1.0.0', status: 'present' }],
    } : method === 'ps' ? { ...data.ps, activeAgents: 1 } : data[method];
    res.end(JSON.stringify({ ok: true, result: { ...result, extra: credential } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  addFleetHost('url:http://127.0.0.1:' + server.address().port, {
    configDir: home, name: 'test', tokenEnv: 'HM_REMOTE_TEST',
  });
  const cli = async args => {
    const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [bin, ...args, '--json'], {
      cwd: home, timeout: 30000, env: { ...process.env, HOME: home, USERPROFILE: home,
        HM_CACHE_DIR: home, HM_CONFIG_DIR: home, HM_REMOTE_TEST: credential, HM_OFFLINE: '0', HM_NO_TELEMETRY: '1' },
    });
    assert.ok(!(stdout + stderr).includes(credential));
    return JSON.parse(stdout);
  };
  const fleet = await cli(['fleet', 'status', '--gold', 'test']);
  assert.equal(fleet.gold, 'test');
  assert.equal(fleet.rows[1].activeAgents, 1);
  assert.equal(fleet.rows[1].drift, 0);
  const preflight = await cli(['remote', 'preflight', 'test']);
  assert.equal(preflight.harnesses[0].auth, 'present');
  assert.equal(preflight.git.dirty, true);
  assert.equal(preflight.sessions.tmux, 1);
  assert.deepEqual(methods.sort(), [...Object.keys(data), 'preflight'].sort());
});

test('preflight recognizes file-only logins and respects isolated Codex and Hermes homes', () => {
  const home = fs.mkdtempSync(path.join(dir, 'auth-'));
  const env = { HERMES_HOME: path.join(home, 'hermes') };
  const harnesses = ['codex', 'grok', 'hermes', 'pi'].map(id => ({ id, installed: true }));
  assert.equal(authStates(harnesses, home, env)[0].status, 'missing');
  for (const config of ['.codex', '.grok', 'hermes', '.pi/agent']) {
    const folder = path.join(home, config);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'auth.json'), '{}', { mode: 0o600 });
  }
  const states = authStates(harnesses, home, env);
  assert.deepEqual(states.map(h => h.status), ['present', 'present', 'present', 'present']);
  assert.ok(!JSON.stringify(states).includes(home));
  assert.equal(authStates(harnesses, home, { ...env, CODEX_HOME: '~/empty' })[0].status, 'missing');
});

test('preflight uses redirected LOCALAPPDATA for Hermes only on Windows', () => {
  const home = fs.mkdtempSync(path.join(dir, 'redirect-'));
  const redirected = path.join(home, 'custom-local');
  const folder = path.join(redirected, 'hermes');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'auth.json'), '{}', { mode: 0o600 });
  const harnesses = [{ id: 'hermes', installed: true }];
  const [auth] = authStates(harnesses, home, { LOCALAPPDATA: redirected });
  assert.equal(auth.status, process.platform === 'win32' ? 'present' : 'missing');
  assert.equal(authStates(harnesses, home, {})[0].status, 'missing');
});

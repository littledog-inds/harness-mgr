import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { prepareRemoteSessionDir } from '../helpers/windows-identity.js';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const ISOLATED_ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-remote-335-')));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_CONFIG = path.join(ISOLATED_ROOT, 'config');
const ISOLATED_CACHE = path.join(ISOLATED_ROOT, 'cache');
for (const d of [ISOLATED_HOME, ISOLATED_CONFIG, ISOLATED_CACHE]) {
  fs.mkdirSync(d, { recursive: true });
}

const SAVED_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
  HM_CACHE_DIR: process.env.HM_CACHE_DIR,
  HM_REMOTE_CONTROL: process.env.HM_REMOTE_CONTROL,
  HM_REMOTE_URL: process.env.HM_REMOTE_URL,
  HM_REMOTE_TOKEN: process.env.HM_REMOTE_TOKEN,
};

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_ROOT;
process.env.XDG_CONFIG_HOME = ISOLATED_ROOT;
process.env.XDG_CACHE_HOME = ISOLATED_CACHE;
process.env.HM_CONFIG_DIR = ISOLATED_CONFIG;
process.env.HM_CACHE_DIR = ISOLATED_CACHE;
delete process.env.HM_REMOTE_CONTROL;
delete process.env.HM_REMOTE_URL;
delete process.env.HM_REMOTE_TOKEN;

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    rmTemp(ISOLATED_ROOT);
  } catch {}
});

const [
  protocolMod,
  clientMod,
  configMod,
  tuiMod,
] = await Promise.all([
  import('../../src/remote/protocol.js'),
  import('../../src/remote/client.js'),
  import('../../src/config.js'),
  import('../../src/tui.js'),
]);

const {
  createSessionToken,
  verifyTokenConstantTime,
  parseListenSpec,
  encodeKeySpec,
  encodeMouseSgr,
  encodeBracketedPaste,
  listLocalSessions,
} = protocolMod;
const { resolveRemoteTarget, callRemote, watchRemoteEvents } = clientMod;
const { DEFAULT_CONFIG, generateEnvironmentId } = configMod;
const { runTui } = tuiMod;

function createMockTty({ cols = 120, rows = 34 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;

  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  let out = '';
  stdout.write = (chunk) => {
    out += String(chunk);
    return true;
  };
  stdout.getOutput = () => out;

  const signalTarget = new EventEmitter();
  const exitCodes = [];
  const exitFn = (code = 0) => exitCodes.push(code);
  return { stdin, stdout, signalTarget, exitCodes, exitFn };
}

function rawHttpRequest(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
  const u = new URL(urlStr);
  return new Promise((resolve, reject) => {
    const req = http.request(
      u,
      {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function runHmCli(args, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: ISOLATED_HOME,
    USERPROFILE: ISOLATED_HOME,
    LOCALAPPDATA: ISOLATED_ROOT,
    XDG_CONFIG_HOME: ISOLATED_ROOT,
    XDG_CACHE_HOME: ISOLATED_CACHE,
    HM_CONFIG_DIR: ISOLATED_CONFIG,
    HM_CACHE_DIR: ISOLATED_CACHE,
    HM_NO_WELCOME: '1',
    NO_COLOR: '1',
    TERM: 'xterm-256color',
    ...extraEnv,
  };
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: ISOLATED_ROOT,
    env,
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  });
}

test('#1290 listen specs distinguish omitted ports from empty or out-of-range ports', () => {
  for (const [spec, host, port] of [
    ['localhost', 'localhost', 0],
    ['[::1]', '::1', 0],
    ['[::1]:65535', '::1', 65535],
    [':0', '127.0.0.1', 0],
    ['8080', '127.0.0.1', 8080],
  ]) {
    assert.deepEqual(parseListenSpec(spec), { ok: true, host, port, isLan: false }, spec);
  }
  for (const spec of [':', 'localhost:', '[::1]:', '[::1]x', '[::1]:65536']) {
    assert.equal(parseListenSpec(spec).ok, false, spec);
  }
});

test('#335 protocol helpers: tokens, listen specs, key/mouse/paste encoding', () => {
  const tok = createSessionToken();
  assert.ok(tok.length >= 32);
  assert.equal(verifyTokenConstantTime(tok, tok), true);
  assert.equal(verifyTokenConstantTime(tok, tok + 'x'), false);
  assert.equal(verifyTokenConstantTime('', tok), false);

  assert.deepEqual(parseListenSpec('127.0.0.1:45821'), { ok: true, host: '127.0.0.1', port: 45821, isLan: false });
  assert.deepEqual(parseListenSpec('0.0.0.0:45821'), { ok: true, host: '0.0.0.0', port: 45821, isLan: true });
  assert.deepEqual(parseListenSpec('', { lan: true }), { ok: true, host: '0.0.0.0', port: 0, isLan: true });
  assert.equal(parseListenSpec('127.0.0.1:99999').ok, false);

  assert.equal(encodeKeySpec('enter'), '\r');
  assert.equal(encodeKeySpec('escape'), '\x1b');
  assert.equal(encodeKeySpec('down'), '\x1b[B');
  assert.equal(encodeKeySpec('ctrl+k'), '\x0b');
  assert.equal(encodeKeySpec('ctrl+b'), '\x02');
  assert.equal(encodeKeySpec('q'), 'q');
  assert.equal(encodeKeySpec('invalid-key-xyz'), null);
  assert.equal(encodeBracketedPaste('hello'), '\x1b[200~hello\x1b[201~');
  assert.equal(encodeMouseSgr('click', 10, 5), '\x1b[<0;10;5M\x1b[<0;10;5m');
});

test('#335 TUI remote control is strictly opt-in and off by default', async () => {
  const tty = createMockTty();
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    skipInitialRefresh: true,
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG }),
    },
  });
  try {
    assert.equal(ctl.remoteServer, null);
    assert.equal(ctl.state.remoteControl, null);
  } finally {
    ctl.exit(0);
  }
});

test('#335 local IPC + authenticated HTTP remote control, security checks, redaction, and teardown', async () => {
  const sessionDir = await prepareRemoteSessionDir(fs.mkdtempSync(path.join(ISOLATED_CACHE, 'sess-')));
  const envGuid = generateEnvironmentId();
  const secretToken = ['sk', 'ant', 'api03', 'remoteControlSecretValue987654321'].join('-');
  const tty = createMockTty({ cols: 120, rows: 34 });

  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    skipInitialRefresh: true,
    initialState: {
      config: { ...DEFAULT_CONFIG, viewMode: 'full', environmentId: envGuid },
      harnesses: [
        { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.2.3', source: 'npm', health: 'ok' },
        { id: 'codex', name: 'Codex CLI', installed: true, installedVersion: '0.9.0', source: 'npm', health: 'ok' },
      ],
      noticeHistory: [{ ts: Date.now(), level: 'warn', text: `Leak check Bearer ${secretToken}` }],
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', environmentId: envGuid }),
    },
    remoteControl: {
      enabled: true,
      ipc: true,
      http: true,
      listen: '127.0.0.1:0',
      sessionDir,
    },
  });

  const srv = ctl.remoteServer;
  assert.ok(srv, 'remoteServer must start when opted in');
  assert.ok(srv.ipcEndpoint, 'IPC endpoint must be active');
  assert.ok(srv.httpUrl, 'HTTP loopback endpoint must be active');
  assert.ok(srv.sessionFile && fs.existsSync(srv.sessionFile), 'Session descriptor must be written');

  try {
    // 1. Local IPC discovery & commands
    const ipcTarget = resolveRemoteTarget({ sessionDir, pid: process.pid });
    const pong = await callRemote(ipcTarget, 'ping');
    assert.equal(pong.pong, true);

    const info = await callRemote(ipcTarget, 'info');
    assert.equal(info.environmentId, envGuid);
    assert.ok(info.environment.osFamily);
    assert.ok(info.environment.nodeVersion);
    assert.equal(info.activeTab, 'installed');

    // Screen contains REMOTE indicator and redacts secrets; --ansi preserves safe SGR escapes while still redacting
    const screen = await callRemote(ipcTarget, 'screen', { hitmap: true });
    assert.ok(screen.text.includes('REMOTE'), 'Header must display REMOTE badge');
    assert.equal(screen.text.includes(secretToken), false, 'Screen must never expose raw secret');
    assert.ok(screen.hitMap && Array.isArray(screen.hitMap.tabs));
    const ansiScreen = await callRemote(ipcTarget, 'screen', { ansi: true });
    assert.ok(/\x1b\[[0-9;]*m/.test(ansiScreen.text), 'screen --ansi must preserve safe SGR ANSI escapes');
    assert.equal(ansiScreen.text.includes(secretToken), false, 'screen --ansi must still redact secrets');

    // Control TUI via IPC: switch tab, remote action select persists across render(), open & dismiss modal
    const tabRes = await callRemote(ipcTarget, 'action', { action: 'tab', value: 'doctor' });
    assert.equal(tabRes.activeTab, 'doctor');

    await callRemote(ipcTarget, 'action', { action: 'tab', value: 'installed' });
    const selRes = await callRemote(ipcTarget, 'action', { action: 'select', value: 'codex' });
    assert.equal(selRes.selectedIndex, 1);
    assert.equal(selRes.selectedItem.id, 'codex');
    ctl.render();
    const stAfterSelect = await callRemote(ipcTarget, 'state');
    assert.equal(stAfterSelect.selectedIndex, 1, 'action select must update selectedKey so render() preserves selection');
    assert.equal(stAfterSelect.selectedItem.id, 'codex');

    await callRemote(ipcTarget, 'key', { key: 'up' });
    await callRemote(ipcTarget, 'key', { key: 'down' });
    const stAfterMove = await callRemote(ipcTarget, 'state');
    assert.equal(stAfterMove.activeTab, 'installed');
    assert.equal(stAfterMove.selectedIndex, 1);
    assert.equal(stAfterMove.selectedItem.id, 'codex');

    await callRemote(ipcTarget, 'action', { action: 'open-modal', value: 'remote-info' });
    const stModal = await callRemote(ipcTarget, 'state');
    assert.equal(stModal.activeModal, 'text');
    await callRemote(ipcTarget, 'action', { action: 'dismiss' });
    assert.equal((await callRemote(ipcTarget, 'state')).activeModal, null);

    // #531: `screen` reports the modal of the frame it returns, not of state that has not been painted.
    const screenModal = async () => (await callRemote(ipcTarget, 'screen')).activeModal;
    ctl.render();
    ctl.state.showHelp = true;
    assert.equal(await screenModal(), null, 'unpainted modal must not be reported');
    ctl.render();
    ctl.state.showHelp = false;
    assert.equal(await screenModal(), 'help', 'a dismissed modal still on the last frame must be reported');
    ctl.render();
    assert.equal(await screenModal(), null);

    // Watch live events over IPC
    const seenEvents = [];
    const watchAc = new AbortController();
    const watchPromise = watchRemoteEvents(
      ipcTarget,
      (ev) => {
        seenEvents.push(ev);
        watchAc.abort();
      },
      { signal: watchAc.signal }
    );
    await new Promise((r) => setTimeout(r, 40));
    await callRemote(ipcTarget, 'key', { key: 'up' });
    await watchPromise;
    assert.ok(seenEvents.length >= 1, 'watchRemoteEvents must stream live TUI events');

    // 2. HTTP endpoint security & remote network client checks
    const unauthInfo = await rawHttpRequest(`${srv.httpUrl}/api/v1/info`);
    assert.equal(unauthInfo.status, 401, 'Unauthenticated GET /info must return 401');
    assert.equal(unauthInfo.text.includes(envGuid), false, '401 must not leak environmentId');

    const unauthUnknown = await rawHttpRequest(`${srv.httpUrl}/does-not-exist`);
    assert.equal(unauthUnknown.status, 401, 'Unknown routes without auth must return 401');

    const csrfReq = await rawHttpRequest(`${srv.httpUrl}/api/v1/info`, {
      headers: {
        Authorization: `Bearer ${srv.token}`,
        Origin: 'https://evil.example',
      },
    });
    assert.equal(csrfReq.status, 403, 'Requests with browser Origin header must be blocked (403)');

    // Authenticated HTTP remote client (simulating another machine on LAN via --url + HM_REMOTE_TOKEN)
    const httpTarget = resolveRemoteTarget({ url: srv.httpUrl, token: srv.token });
    const httpDiag = await callRemote(httpTarget, 'diagnostics');
    assert.equal(httpDiag.environment.environmentId, envGuid);
    assert.equal(JSON.stringify(httpDiag).includes(secretToken), false, 'Diagnostics over HTTP must redact secrets');

    await callRemote(httpTarget, 'action', { action: 'open-modal', value: 'help' });
    const waitRes = await callRemote(httpTarget, 'wait', { modal: 'help', timeoutMs: 1000 });
    assert.equal(waitRes.matched, true);
    await callRemote(httpTarget, 'action', { action: 'dismiss' });

    // Rate limiting: 10 failed auth attempts -> 11th returns 429, but never for the real token (#495)
    for (let i = 0; i < 10; i++) {
      const bad = await rawHttpRequest(`${srv.httpUrl}/api/v1/info`, {
        headers: { Authorization: 'Bearer wrong-token-value' },
      });
      assert.equal(bad.status, 401);
    }
    const locked = await rawHttpRequest(`${srv.httpUrl}/api/v1/info`, {
      headers: { Authorization: 'Bearer wrong' },
    });
    assert.equal(locked.status, 429, 'Rate limiter must return 429 after 10 auth failures');
    const owner = await rawHttpRequest(`${srv.httpUrl}/api/v1/info`, {
      headers: { Authorization: `Bearer ${srv.token}` },
    });
    assert.equal(owner.status, 200, 'A valid token is never locked out by bad attempts');
  } finally {
    const savedFile = srv.sessionFile;
    ctl.exit(0);
    assert.equal(fs.existsSync(savedFile), false, 'Session file must be removed cleanly on exit');
    assert.equal(listLocalSessions({ sessionDir }).length, 0);
  }
});

test('#335 readonly mode blocks mutating control commands while allowing inspection', async () => {
  const sessionDir = await prepareRemoteSessionDir(fs.mkdtempSync(path.join(ISOLATED_CACHE, 'sess-ro-')));
  const tty = createMockTty();
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    skipInitialRefresh: true,
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG }),
    },
    remoteControl: {
      enabled: true,
      ipc: true,
      http: true,
      listen: '127.0.0.1:0',
      readonly: true,
      sessionDir,
    },
  });

  try {
    const httpTarget = resolveRemoteTarget({ url: ctl.remoteServer.httpUrl, token: ctl.remoteServer.token });
    const info = await callRemote(httpTarget, 'info');
    assert.equal(info.readonly, true);
    const screen = await callRemote(httpTarget, 'screen');
    assert.ok(screen.text.includes('REMOTE RO'));

    await assert.rejects(
      () => callRemote(httpTarget, 'key', { key: 'down' }),
      (err) => err.code === 'READONLY_MODE' && err.statusCode === 403
    );
    await assert.rejects(
      () => callRemote(httpTarget, 'quit'),
      (err) => err.code === 'READONLY_MODE'
    );
  } finally {
    ctl.exit(0);
  }
});

test('#335 CLI headless spawn, remote URL diagnostics & bug-report, and clean quit', () => {
  const spawnRes = runHmCli(['remote', 'spawn', '--http', '--skip-refresh', '--full', '--json', '--show-token']);
  assert.equal(spawnRes.status, 0, spawnRes.stderr);
  const spawned = JSON.parse(spawnRes.stdout);
  assert.equal(spawned.ok, true);
  assert.ok(spawned.session.pid > 0);
  assert.ok(spawned.session.httpUrl);
  assert.ok(spawned.session.token);

  const pidStr = String(spawned.session.pid);
  try {
    const sessionsRes = runHmCli(['remote', 'sessions', '--json']);
    assert.equal(sessionsRes.status, 0, sessionsRes.stderr);
    const sessionsJson = JSON.parse(sessionsRes.stdout);
    assert.ok(sessionsJson.sessions.some((s) => s.pid === spawned.session.pid));

    // Control remotely via --url + HM_REMOTE_TOKEN (exact network workflow)
    const remoteEnv = { HM_REMOTE_TOKEN: spawned.session.token };
    const infoRes = runHmCli(['remote', '--url', spawned.session.httpUrl, 'info', '--json'], remoteEnv);
    assert.equal(infoRes.status, 0, infoRes.stderr);
    const infoJson = JSON.parse(infoRes.stdout);
    assert.equal(infoJson.pid, spawned.session.pid);

    const tabRes = runHmCli(['remote', '--url', spawned.session.httpUrl, 'action', 'tab', 'discover', '--json'], remoteEnv);
    assert.equal(tabRes.status, 0, tabRes.stderr);
    assert.equal(JSON.parse(tabRes.stdout).activeTab, 'discover');

    const screenRes = runHmCli(['remote', '--url', spawned.session.httpUrl, 'screen'], remoteEnv);
    assert.equal(screenRes.status, 0, screenRes.stderr);
    assert.ok(screenRes.stdout.includes('Discover'));

    const diagRes = runHmCli(['remote', '--url', spawned.session.httpUrl, 'diagnostics', '--json'], remoteEnv);
    assert.equal(diagRes.status, 0, diagRes.stderr);
    const diagJson = JSON.parse(diagRes.stdout);
    assert.equal(diagJson.schemaVersion, 1);
    assert.equal(diagJson.tui.activeTab, 'discover');

    const bugRes = runHmCli(['remote', '--url', spawned.session.httpUrl, 'bug-report', '--json'], remoteEnv);
    assert.equal(bugRes.status, 0, bugRes.stderr);
    const bugJson = JSON.parse(bugRes.stdout);
    assert.equal(bugJson.schemaVersion, 1);
    assert.ok(bugJson.body.includes('Diagnostic Snapshot'));

    // `hm remote diagnostics --save` rejects UNC save paths
    const badSaveRes = runHmCli(
      ['remote', '--url', spawned.session.httpUrl, 'diagnostics', '--save', '\\\\evil-host\\share\\diag.md'],
      remoteEnv
    );
    assert.notEqual(badSaveRes.status, 0, 'hm remote diagnostics --save must reject UNC paths');

    // Shell completions include remote
    for (const shell of ['pwsh', 'bash', 'zsh']) {
      const comp = runHmCli(['completion', shell]);
      assert.equal(comp.status, 0, comp.stderr);
      assert.ok(comp.stdout.includes('remote'), `${shell} completion must include remote`);
    }
  } finally {
    const quitRes = runHmCli(['remote', '--pid', pidStr, 'quit']);
    assert.equal(quitRes.status, 0, quitRes.stderr);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      try {
        process.kill(spawned.session.pid, 0);
      } catch {
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
});

test('#335 security hardening: LAN TLS fail-closed, invalid token rejection, HM_REMOTE_CONTROL+readonly, target precedence, stale-socket safety, rollback, IPC frame cap, item redaction', async () => {
  const sessionDir = await prepareRemoteSessionDir(fs.mkdtempSync(path.join(ISOLATED_CACHE, 'sess-sec-')));
  const tty = createMockTty();

  // 1. LAN bind without TLS fails closed and restores terminal cleanly (no leftover session file)
  await assert.rejects(
    () =>
      runTui({
        stdin: tty.stdin,
        stdout: tty.stdout,
        env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
        signalTarget: tty.signalTarget,
        exitFn: tty.exitFn,
        skipInitialRefresh: true,
        services: { configFileExists: () => true, loadConfig: () => ({ ...DEFAULT_CONFIG }) },
        remoteControl: { enabled: true, http: true, lan: true, listen: '0.0.0.0:0', sessionDir },
      }),
    /TLS|--remote-allow-insecure-lan/i
  );
  assert.equal(listLocalSessions({ sessionDir }).length, 0, 'Failed LAN startup must clean up session files');
  assert.ok(tty.stdout.getOutput().includes('\x1b[?1049l'), 'Failed remote startup must exit alt screen cleanly');

  // 2. Invalid short token is rejected instead of silently replaced
  const tty2 = createMockTty();
  await assert.rejects(
    () =>
      runTui({
        stdin: tty2.stdin,
        stdout: tty2.stdout,
        env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1', HM_REMOTE_TOKEN: 'short' },
        signalTarget: tty2.signalTarget,
        exitFn: tty2.exitFn,
        skipInitialRefresh: true,
        services: { configFileExists: () => true, loadConfig: () => ({ ...DEFAULT_CONFIG }) },
        remoteControl: { enabled: true, sessionDir },
      }),
    /at least 16 characters/i
  );

  // 3. Stale session descriptor pointing to a regular file must NOT unlink that file
  const victimFile = path.join(sessionDir, 'victim-regular-file.txt');
  fs.writeFileSync(victimFile, 'keep me', 'utf8');
  const staleDescPath = path.join(sessionDir, 'session-999999.json');
  fs.writeFileSync(
    staleDescPath,
    JSON.stringify({ pid: 999999, ipcEndpoint: victimFile, token: 'a'.repeat(32) }),
    'utf8'
  );
  const listed = listLocalSessions({ sessionDir });
  assert.equal(listed.length, 0);
  assert.equal(fs.existsSync(victimFile), true, 'listLocalSessions must never unlink non-socket files');

  // 4. HM_REMOTE_CONTROL=1 merges with CLI --remote-readonly and redacts item id/version secrets
  const secretVal = ['sk', 'ant', 'api03', 'itemFieldSecret999888777666'].join('-');
  const tty3 = createMockTty();
  const ctl = await runTui({
    stdin: tty3.stdin,
    stdout: tty3.stdout,
    env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1', HM_REMOTE_CONTROL: '1' },
    signalTarget: tty3.signalTarget,
    exitFn: tty3.exitFn,
    skipInitialRefresh: true,
    initialState: {
      config: { ...DEFAULT_CONFIG, viewMode: 'full' },
      harnesses: [
        { id: `claude-${secretVal}`, name: 'Claude', installed: true, installedVersion: `1.0.0-${secretVal}`, source: 'npm', health: 'ok' },
      ],
    },
    services: { configFileExists: () => true, loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full' }) },
    remoteControl: { enabled: false, readonly: true, sessionDir },
  });

  try {
    assert.ok(ctl.remoteServer, 'HM_REMOTE_CONTROL=1 must enable remote server');
    assert.equal(ctl.remoteServer.readonly, true, 'readonly flag must be preserved when HM_REMOTE_CONTROL=1 enables remote');

    // Target precedence: explicit --pid beats HM_REMOTE_URL env, and conflicting --url + --pid throws
    const resolvedPid = resolveRemoteTarget({
      pid: process.pid,
      sessionDir,
      env: { HM_REMOTE_URL: 'http://127.0.0.1:9', HM_REMOTE_TOKEN: 'x'.repeat(32) },
    });
    assert.equal(resolvedPid.transport, 'ipc');
    assert.throws(
      () => resolveRemoteTarget({ url: 'http://127.0.0.1:9', pid: process.pid, sessionDir }),
      /Conflicting remote target/i
    );

    // Malformed --pid with trailing junk is rejected
    assert.throws(
      () => resolveRemoteTarget({ pid: `${process.pid}abc`, sessionDir }),
      /Invalid PID/i
    );

    // State payload redacts secret in item id & version
    const st = await callRemote(resolvedPid, 'state');
    assert.equal(JSON.stringify(st).includes(secretVal), false, 'summarizeItemRedacted must scrub id and version');

    // Readonly blocks mutating RPC over IPC
    await assert.rejects(
      () => callRemote(resolvedPid, 'key', { key: 'down' }),
      (err) => err.code === 'READONLY_MODE'
    );

    // Oversized IPC frame (> 64 KiB) is rejected
    const oversizedErr = await new Promise((resolve) => {
      const sock = net.createConnection(ctl.remoteServer.ipcEndpoint);
      let resp = '';
      sock.on('data', (chunk) => { resp += String(chunk); });
      sock.on('close', () => resolve(resp));
      sock.on('error', () => resolve(resp));
      sock.write('{"id":1,"token":"' + ctl.remoteServer.token + '","pad":"' + 'A'.repeat(70_000) + '"}\n');
    });
    assert.ok(oversizedErr.includes('Payload too large') || oversizedErr === '', 'Oversized IPC frame must be rejected');
  } finally {
    ctl.exit(0);
  }
});

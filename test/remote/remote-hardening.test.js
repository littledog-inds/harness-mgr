import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareRemoteSessionDir } from '../helpers/windows-identity.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { disableV8CoverageForChildren } from '../../scripts/lib/v8-coverage-env.mjs';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';
import { waitForCondition } from '../helpers/wait-for.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-495-')));
const CONFIG_DIR = path.join(ROOT, 'config');
const CACHE_DIR = path.join(ROOT, 'cache');
const HOME_DIR = path.join(ROOT, 'home');
for (const d of [CONFIG_DIR, CACHE_DIR, HOME_DIR]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, {
  HOME: HOME_DIR,
  USERPROFILE: HOME_DIR,
  LOCALAPPDATA: ROOT,
  XDG_CONFIG_HOME: ROOT,
  XDG_CACHE_HOME: CACHE_DIR,
  HM_CONFIG_DIR: CONFIG_DIR,
  HM_CACHE_DIR: CACHE_DIR,
  HM_NO_AUTO_BACKUP: '1',
});
for (const k of ['HM_NO_REMOTE', 'HM_REMOTE_CONTROL', 'HM_REMOTE_URL', 'HM_REMOTE_TOKEN']) delete process.env[k];
after(() => {
  try {
    rmTemp(ROOT);
  } catch {}
});

const policy = await import('../../src/remote/policy.js');
const { OWNER_SCOPE } = await import('../../src/file-lock.js');
const protocol = await import('../../src/remote/protocol.js');
const { startRemoteControlServer, createAuthRateLimiter } = await import('../../src/remote/server.js');
const { resolveRemoteTarget, callRemote, watchRemoteEvents } = await import('../../src/remote/client.js');
const { replayTape, isNavigationReplayStep } = await import('../../src/remote/recorder.js');
const { renderAnsiToSvg, cropPngHeight } = await import('../../src/remote/ansi-render.js');
const { analyzeScreenGeometry } = await import('../../src/remote/geometry.js');
const { spawnHeadlessRemoteProcess } = await import('../../src/remote/headless.js');
const { buildSafeHandoffEnv } = await import('../../src/tui/troubleshoot.js');
const { DEFAULT_CONFIG, normalizeConfig, saveConfigSafe, loadConfig } = await import('../../src/config.js');
const { runTui } = await import('../../src/tui.js');

const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const resetConfig = () => fs.rmSync(CONFIG_FILE, { force: true });
const newSessionDir = () => fs.mkdtempSync(path.join(CACHE_DIR, 's-'));
const newTuiSessionDir = (platform, prepare) => prepareRemoteSessionDir(newSessionDir(), platform, prepare);

const strongToken = () => protocol.createSessionToken();
const lanIp = protocol.listLanIpv4Addresses().find((ip) => policy.isLanSourceAllowed(ip));

function hm(args, env = {}) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    encoding: 'utf8',
    env: withNoAutoBackup({ ...process.env, ...env }),
    timeout: 30_000,
  });
}

function hmInProcess(args, env = {}) {
  return runCliInProcess(args, { env: withNoAutoBackup({ ...process.env, ...env }) });
}

function fakeBridge(over = {}) {
  return {
    state: { tab: 0, config: { ...DEFAULT_CONFIG }, appVersion: '0.0.0', selected: {}, tabFilter: {}, tabSort: {} },
    getLastFrame: () => 'frame text',
    getLastHitMap: () => null,
    getDims: () => ({ cols: 100, rows: 30 }),
    injectInput: async () => {},
    resize: () => {},
    render: () => {},
    collectLiveDiagnostics: () => ({}),
    exit: () => {},
    ...over,
  };
}

async function withServer(opts, fn, bridge = fakeBridge()) {
  const sessionDir = await prepareRemoteSessionDir(opts.sessionDir ?? newSessionDir());
  const srv = await startRemoteControlServer(bridge, { ...opts, sessionDir });
  try {
    return await fn(srv);
  } finally {
    srv.close();
  }
}

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers, agent: false }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body: body ? JSON.parse(body) : null }));
    });
    req.on('error', reject);
  });
}

/** Send raw IPC lines and collect `count` response lines. */
function ipcExchange(endpoint, lines, count = lines.length) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(endpoint);
    let buf = '';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`IPC timeout: ${buf}`));
    }, 5000);
    sock.on('connect', () => sock.write(lines.map((l) => `${l}\n`).join('')));
    sock.on('data', (c) => {
      buf += c;
      const got = buf.split('\n').filter(Boolean);
      if (got.length >= count) {
        clearTimeout(timer);
        sock.destroy();
        resolve(got.map((l) => JSON.parse(l)));
      }
    });
    sock.on('error', reject);
  });
}

function mockTty() {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const stdout = new EventEmitter();
  Object.assign(stdout, { isTTY: true, columns: 120, rows: 34, write: () => true });
  return { stdin, stdout, signalTarget: new EventEmitter(), exitFn: () => {} };
}

const tuiOpts = (over = {}) => ({
  ...mockTty(),
  env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
  skipInitialRefresh: true,
  ...over,
});

// ---------------------------------------------------------------- 1. kill-switch

test('#495 policy: HM_NO_REMOTE always wins and config off disables', () => {
  assert.equal(policy.getRemoteDisableReason({ env: {}, config: { remoteControlEnabled: true } }), null);
  assert.match(policy.getRemoteDisableReason({ env: {}, config: { remoteControlEnabled: false } }), /remote-control on/);
  assert.match(policy.getRemoteDisableReason({ env: { HM_NO_REMOTE: '1' }, config: { remoteControlEnabled: true } }), /HM_NO_REMOTE/);
  assert.equal(policy.getRemoteDisableReason({ env: { HM_NO_REMOTE: '0' }, config: {} }), null);
});

test('#495 config: remoteControlEnabled defaults on and a malformed value fails closed', () => {
  assert.equal(DEFAULT_CONFIG.remoteControlEnabled, true);
  assert.equal(normalizeConfig({}).remoteControlEnabled, true);
  assert.equal(normalizeConfig({ remoteControlEnabled: 'false' }).remoteControlEnabled, false);
});

test('#495 an unparseable config.json fails closed', async () => {
  fs.writeFileSync(CONFIG_FILE, '{ "remoteControlEnabled": false,');
  try {
    const res = await hmInProcess(['remote', 'sessions']);
    assert.equal(res.status, 2, res.stderr);
  } finally {
    resetConfig();
  }
});

const REMOTE_ENTRY_POINTS = [
  ['remote', 'sessions'],
  ['remote', 'spawn'],
  ['remote', 'spawn', '--foreground'],
  ['remote', 'info'],
  ['remote', 'replay', 'missing.json', '--yes'],
  ['remote', 'quit'],
  ['--remote-control'],
  ['--remote-http'],
  ['--remote-lan'],
  ['--remote-listen', '127.0.0.1:0'],
  ['--remote-readonly'],
  ['--remote-allow-insecure-lan'],
  ['--remote-tls-cert', 'c.pem'],
  ['--remote-tls-key', 'k.pem'],
  ['--remote-ttl', '1h'],
];

test('#495 `hm config remote-control off` fails every remote entry point with exit 2', async () => {
  try {
    const off = await hmInProcess(['config', 'remote-control', 'off', '--json']);
    assert.equal(off.status, 0, off.stderr);
    assert.equal(JSON.parse(off.stdout).value, false);
    for (const args of REMOTE_ENTRY_POINTS) {
      const res = await hmInProcess(args);
      assert.equal(res.status, 2, `${args.join(' ')}: ${res.stdout}${res.stderr}`);
      assert.match(res.stderr, /Remote control is disabled/i, args.join(' '));
    }
    assert.equal((await hmInProcess([], { HM_REMOTE_CONTROL: '1' })).status, 2);
    assert.equal((await hmInProcess(['config', 'remote-control', 'on'])).status, 0);
    assert.equal((await hmInProcess(['remote', 'sessions'])).status, 0);
  } finally {
    resetConfig();
  }
});

test('#495 HM_NO_REMOTE=1 overrides an enabled config on every remote entry point', async () => {
  for (const args of REMOTE_ENTRY_POINTS) {
    const res = await hmInProcess(args, { HM_NO_REMOTE: '1' });
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, /HM_NO_REMOTE/);
  }
});

test('#495 runTui and the server refuse to start when disabled', async () => {
  await assert.rejects(
    runTui(tuiOpts({ env: { HM_NO_REMOTE: '1', TERM: 'xterm' }, remoteControl: { enabled: true } })),
    (err) => err.exitCode === 2 && err.code === 'REMOTE_DISABLED'
  );
  await assert.rejects(startRemoteControlServer(fakeBridge(), { env: { HM_NO_REMOTE: '1' } }), /HM_NO_REMOTE/);
});

test('#495 retries a Windows owner timeout on the same directory before TUI startup', async () => {
  const paths = [];
  const dir = await newTuiSessionDir('win32', (p) => {
    paths.push(p);
    if (paths.length === 1) throw new Error('Windows identity check failed: spawnSync powershell.exe ETIMEDOUT');
  });
  assert.deepEqual(paths, [dir, dir]);
  const denied = new Error('Windows identity check failed: access denied');
  let attempts = 0;
  await assert.rejects(newTuiSessionDir('win32', () => { attempts++; throw denied; }), denied);
  assert.equal(attempts, 1);
});

test('remote setup retries a timed-out owner probe before writing a session descriptor', async () => {
  const dir = newSessionDir();
  let attempts = 0;
  const prepared = await prepareRemoteSessionDir(dir, 'win32', (target) => {
    assert.equal(target, dir);
    assert.deepEqual(fs.readdirSync(target), []);
    if (++attempts === 1) {
      // Exercise the real spawnSync error through the Windows owner check on every OS.
      return protocol.ensurePrivateDir(target, fs, true, {
        resolveSystemRoot: () => 'C:\\Windows',
        spawnSync: () => spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 500)'], {
          timeout: 30, encoding: 'utf8', windowsHide: true,
        }),
      });
    }
    // The simulated timeout must not consume the real Windows setup retry.
    return prepareRemoteSessionDir(target);
  });
  assert.equal(attempts, 2);
  assert.equal(prepared, dir);
  const srv = await startRemoteControlServer(fakeBridge(), { sessionDir: prepared });
  try {
    assert.ok(fs.existsSync(srv.sessionFile));
  } finally {
    srv.close();
  }
});

test('remote setup skips the Windows probe on other platforms and propagates a second timeout', async () => {
  const dir = newSessionDir();
  let attempts = 0;
  const timeout = new Error('Windows identity check failed: spawnSync powershell.exe ETIMEDOUT');
  const probe = () => { attempts++; throw timeout; };
  assert.equal(await prepareRemoteSessionDir(dir, 'linux', probe), dir);
  assert.equal(attempts, 0);
  await assert.rejects(prepareRemoteSessionDir(dir, 'win32', probe), timeout);
  assert.equal(attempts, 2);
});

test('#495 disabling live closes the server, removes the session file, and a remote session cannot re-enable', async () => {
  resetConfig();
  const sessionDir = await newTuiSessionDir();
  const ctl = await runTui(tuiOpts({ remoteControl: { enabled: true, sessionDir } }));
  try {
    const { sessionFile } = ctl.remoteServer;
    assert.ok(fs.existsSync(sessionFile));
    assert.equal(ctl.persistConfig({ remoteControlEnabled: false }).ok, true);
    assert.equal(fs.existsSync(sessionFile), false);
    assert.equal(ctl.state.remoteControl, null);

    const again = ctl.persistConfig({ remoteControlEnabled: true });
    assert.equal(again.ok, false);
    assert.match(again.error, /remote session/i);
    assert.equal(loadConfig().remoteControlEnabled, false);
    ctl.replacePersistedConfig({ ...DEFAULT_CONFIG });
    assert.equal(loadConfig().remoteControlEnabled, false, 'reset-all must not re-enable');
  } finally {
    ctl.exit(0);
    resetConfig();
  }
});

test('#495 a running server closes when the config is switched off from another process', async () => {
  resetConfig();
  const ctl = await runTui(tuiOpts({ remoteControl: { enabled: true, sessionDir: await newTuiSessionDir() } }));
  try {
    const { sessionFile } = ctl.remoteServer;
    saveConfigSafe({ remoteControlEnabled: false });
    await waitForCondition(() => !fs.existsSync(sessionFile), {
      intervalMs: 10,
      timeoutMs: 6000,
      throwOnTimeout: false,
    });
    assert.equal(fs.existsSync(sessionFile), false);
  } finally {
    ctl.exit(0);
    resetConfig();
  }
});

// ---------------------------------------------------------------- 2. token & transport hygiene

test('#495 TUI startup scrubs HM_REMOTE_* from process.env after reading the token', async () => {
  const token = strongToken();
  const sessionDir = await newTuiSessionDir();
  const prevTerm = process.env.TERM;
  process.env.TERM = 'xterm-256color';
  process.env.HM_REMOTE_TOKEN = token;
  process.env.HM_REMOTE_CONTROL = '1';
  const ctl = await runTui(tuiOpts({ env: process.env, remoteControl: { sessionDir } }));
  try {
    assert.equal(ctl.remoteServer.token, token);
    assert.equal(process.env.HM_REMOTE_TOKEN, undefined);
    assert.equal(process.env.HM_REMOTE_CONTROL, undefined);
  } finally {
    ctl?.exit(0);
    if (prevTerm === undefined) delete process.env.TERM;
    else process.env.TERM = prevTerm;
    delete process.env.HM_REMOTE_TOKEN;
    delete process.env.HM_REMOTE_CONTROL;
  }
});

test('#495 handoff environments strip every HM_REMOTE_* variable', () => {
  const env = buildSafeHandoffEnv({
    PATH: '/usr/bin',
    HM_REMOTE_TOKEN: 'x',
    HM_REMOTE_CONTROL: '1',
    HM_REMOTE_URL: 'http://127.0.0.1:1',
    hm_remote_token: 'y',
    KEEP: '1',
  });
  assert.deepEqual(Object.keys(env).filter((k) => /^hm_remote_/i.test(k)), []);
  assert.equal(env.KEEP, '1');
});

test('#495 `hm remote spawn` omits the bearer token unless --show-token', async () => {
  for (const [extra, shown] of [[[], false], [['--show-token'], true]]) {
    const res = hm(['remote', 'spawn', '--skip-refresh', '--json', ...extra]);
    assert.equal(res.status, 0, res.stderr);
    const { session } = JSON.parse(res.stdout);
    try {
      assert.equal(typeof session.token === 'string', shown);
      assert.equal(session.headless, true);
      assert.equal(session.launchNonce, undefined);
      assert.ok(session.sessionFile);
      const token = JSON.parse(fs.readFileSync(session.sessionFile, 'utf8')).token;
      assert.equal(res.stdout.includes(token), shown);
    } finally {
      hm(['remote', '--pid', String(session.pid), 'quit']);
    }
  }
});

test('#495 client refuses to send a token over non-loopback http without --allow-insecure-http', async () => {
  const token = 'a'.repeat(32);
  assert.throws(() => resolveRemoteTarget({ url: 'http://192.168.1.50:1', token, env: {} }), /--allow-insecure-http/);
  assert.throws(() => resolveRemoteTarget({ env: { HM_REMOTE_URL: 'http://example.test:1', HM_REMOTE_TOKEN: token } }), /--allow-insecure-http/);
  assert.ok(resolveRemoteTarget({ url: 'http://192.168.1.50:1', token, env: {}, allowInsecureHttp: true }));
  for (const url of ['http://127.0.0.1:1', 'http://localhost:1', 'http://[::1]:1', 'https://192.168.1.50:1']) {
    assert.ok(resolveRemoteTarget({ url, token, env: {} }), url);
  }
  const res = await hmInProcess(['remote', '--url', 'http://192.168.1.50:1', 'ping'], { HM_REMOTE_TOKEN: token });
  assert.match(res.stderr, /--allow-insecure-http/);
});

test('#495 LAN source filter, TTL parser, and LAN token strength', () => {
  for (const ip of ['10.0.0.1', '172.16.5.5', '192.168.1.1', '169.254.1.1', '127.0.0.1', '::1', 'fd00::1', 'fe80::1%en0', '::ffff:192.168.1.1']) {
    assert.equal(policy.isLanSourceAllowed(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '2001:db8::1', '::ffff:8.8.8.8', '', undefined]) {
    assert.equal(policy.isLanSourceAllowed(ip), false, String(ip));
  }
  assert.equal(policy.parseRemoteTtl('8h'), 8 * 3600_000);
  assert.equal(policy.parseRemoteTtl('30m'), 1800_000);
  assert.equal(policy.parseRemoteTtl('90'), 90_000);
  for (const bad of ['0', '-1h', 'soon', '30d']) assert.equal(policy.parseRemoteTtl(bad), null, bad);
  assert.equal(policy.isStrongRemoteToken(strongToken()), true);
  assert.equal(policy.isStrongRemoteToken('a'.repeat(40)), false);
  assert.equal(policy.isStrongRemoteToken('abcdefghijklmnop'), false);
});

test('#495 insecure LAN rejects wildcard binds', async () => {
  for (const listen of ['0.0.0.0:0', '[::]:0']) {
    await assert.rejects(
      startRemoteControlServer(fakeBridge(), { listen, allowInsecureLan: true, sessionDir: newSessionDir() }),
      /explicit interface IP/i
    );
  }
});

test('#495 insecure LAN forces readonly, requires a strong token, and defaults to an 8h TTL', { skip: !lanIp }, async () => {
  await assert.rejects(
    startRemoteControlServer(fakeBridge(), { listen: `${lanIp}:0`, allowInsecureLan: true, token: 'abcdefghijklmnop', sessionDir: newSessionDir() }),
    /32 characters/
  );
  await withServer({ listen: `${lanIp}:0`, allowInsecureLan: true }, async (srv) => {
    assert.equal(srv.readonly, true);
    const ttl = Date.parse(srv.expiresAt) - Date.now();
    assert.ok(ttl > 7.9 * 3600_000 && ttl <= 8 * 3600_000, String(ttl));
  });
});

test('#495 --remote-ttl expiry closes the server and removes the session file', async () => {
  let reason = null;
  await withServer({ ttlMs: 40, onShutdown: (r) => (reason = r) }, async (srv) => {
    await waitForCondition(() => reason === 'ttl' && !fs.existsSync(srv.sessionFile), {
      intervalMs: 5,
      timeoutMs: 2000,
      throwOnTimeout: false,
    });
    assert.equal(fs.existsSync(srv.sessionFile), false);
    assert.equal(reason, 'ttl');
  });
});

// ---------------------------------------------------------------- 3. pre-auth crash, DoS, bounds

test('#495 malformed and deeply nested IPC frames never crash the host', async () => {
  await withServer({}, async (srv) => {
    const deep = `${'['.repeat(20_000)}${']'.repeat(20_000)}`;
    const replies = await ipcExchange(srv.ipcEndpoint, [
      `{"id":${deep},"method":"ping"}`,
      `{"id":{"a":1},"token":"${srv.token}","method":"ping"}`,
      'null',
      `{"id":"${'x'.repeat(500)}","token":"${srv.token}","method":"ping"}`,
      `{"id":7,"token":"${srv.token}","method":"ping"}`,
    ]);
    assert.equal(replies.length, 5);
    assert.equal(replies.filter((r) => r.id === null).length, 4);
    assert.equal(replies.find((r) => r.id === 7).ok, true);
  });
});

test('#495 rate limiter buckets IPv6 by /64, caps the map, and has a global ceiling', () => {
  assert.equal(policy.rateLimitKey('2001:db8:1:2:aaaa::1'), policy.rateLimitKey('2001:db8:1:2::ffff'));
  assert.notEqual(policy.rateLimitKey('2001:db8:1:2::1'), policy.rateLimitKey('2001:db8:1:3::1'));
  assert.equal(policy.rateLimitKey('::ffff:192.168.1.9'), '192.168.1.9');
  const limiter = createAuthRateLimiter({ maxBuckets: 8, globalMax: 20 });
  for (let i = 0; i < 19; i++) limiter.recordFailure(`k${i}`);
  assert.ok(limiter.size() <= 8);
  assert.equal(limiter.isBlocked('fresh'), false);
  limiter.recordFailure('k19');
  assert.equal(limiter.isBlocked('fresh'), true);
});

test('#495 a valid token passes while the failure bucket is full; browser and foreign-Host requests get 403 unaccounted', async () => {
  await withServer({ http: true, ipc: false }, async (srv) => {
    const url = `${srv.httpUrl}/api/v1/info`;
    const good = { Authorization: `Bearer ${srv.token}` };
    for (let i = 0; i < 15; i++) {
      assert.equal((await httpGet(url, { Host: 'evil.example' })).status, 403);
      assert.equal((await httpGet(url, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
      assert.equal((await httpGet(url, { 'Sec-Fetch-Mode': 'no-cors' })).status, 403);
    }
    assert.equal((await httpGet(url, { Authorization: 'Bearer nope' })).status, 401, 'rejected requests were not counted');
    for (let i = 0; i < 12; i++) await httpGet(url, { Authorization: 'Bearer nope' });
    assert.equal((await httpGet(url, { Authorization: 'Bearer nope' })).status, 429);
    const ok = await httpGet(url, good);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.result.ipcEndpoint, undefined);
  });
});

test('#495 HTTP info omits ipcEndpoint while IPC info keeps it', async () => {
  await withServer({ http: true }, async (srv) => {
    const viaHttp = await callRemote({ transport: 'http', url: srv.httpUrl, token: srv.token }, 'info');
    assert.equal(viaHttp.ipcEndpoint, undefined);
    const viaIpc = await callRemote({ transport: 'ipc', ipcEndpoint: srv.ipcEndpoint, token: srv.token }, 'info');
    assert.equal(viaIpc.ipcEndpoint, srv.ipcEndpoint);
  });
});

test('#495 server connection bounds are set', async () => {
  await withServer({ http: true }, async (srv) => {
    assert.deepEqual(srv.limits, {
      maxConnections: 64,
      keepAliveTimeout: 2000,
      handshakeTimeout: 5000,
      minTlsVersion: 'TLSv1.2',
      maxConnectionsPerIp: 16,
      maxEventSubscribers: 8,
      maxWaitsPerConnection: 4,
    });
  });
});

test('#495 at most 8 event subscribers', async () => {
  await withServer({}, async (srv) => {
    const socks = [];
    const replies = [];
    for (let i = 0; i < 9; i++) {
      replies.push(
        await new Promise((resolve) => {
          const s = net.createConnection(srv.ipcEndpoint);
          socks.push(s);
          s.once('data', (d) => resolve(JSON.parse(String(d).split('\n')[0])));
          s.write(`${JSON.stringify({ id: i, token: srv.token, method: 'subscribe' })}\n`);
        })
      );
    }
    socks.forEach((s) => s.destroy());
    assert.equal(replies.filter((r) => r.ok).length, 8);
    assert.equal(replies[8].code, 'TOO_MANY_SUBSCRIBERS');
  });
});

test('#495 at most 4 concurrent waits per connection, one frame scrub per render, waits cancelled on close', async () => {
  let frameReads = 0;
  const bridge = fakeBridge({
    getLastFrame: () => {
      frameReads++;
      return 'frame text';
    },
  });
  await withServer(
    {},
    async (srv) => {
      const sock = net.createConnection(srv.ipcEndpoint);
      const replies = [];
      sock.on('data', (d) => replies.push(...String(d).split('\n').filter(Boolean).map((l) => JSON.parse(l))));
      for (let i = 0; i < 5; i++) {
        sock.write(`${JSON.stringify({ id: i, token: srv.token, method: 'wait', params: { text: 'never', timeoutMs: 20_000 } })}\n`);
      }
      await waitForCondition(() => replies.length >= 1, { intervalMs: 5, timeoutMs: 2000, throwOnTimeout: false });
      assert.equal(replies.length, 1);
      assert.equal(replies[0].code, 'TOO_MANY_WAITS');
      frameReads = 0;
      srv.notifyRender();
      assert.equal(frameReads, 1);
      const sockClosed = new Promise((r) => sock.once('close', r));
      sock.destroy();
      await sockClosed;
      await waitForCondition(
        () => {
          frameReads = 0;
          srv.notifyRender();
          return frameReads === 0;
        },
        { intervalMs: 5, timeoutMs: 2000, throwOnTimeout: false }
      );
      assert.equal(frameReads, 0, 'waiters of a closed socket are dropped');
    },
    bridge
  );
});

// ---------------------------------------------------------------- 4. replay, output, bounds, lifecycle

test('#495 replay allows navigation steps only', async () => {
  const ok = [
    { type: 'resize', payload: { cols: 100, rows: 30 } },
    { type: 'key', payload: { key: 'down' } },
    { type: 'keys', payload: { keys: ['up', 'tab', 'escape'] } },
    { type: 'mouse', payload: { action: 'scroll-down', col: 1, row: 1 } },
    { type: 'action', payload: { action: 'tab', value: 'discover' } },
    { type: 'action', payload: { action: 'open-modal', value: 'help' } },
  ];
  const bad = [
    { type: 'key', payload: { key: 'enter' } },
    { type: 'key', payload: { key: 'u' } },
    { type: 'keys', payload: { keys: ['down', 'y'] } },
    { type: 'mouse', payload: { action: 'click', col: 1, row: 1 } },
    { type: 'action', payload: { action: 'quit' } },
    { type: 'action', payload: { action: 'refresh' } },
    { type: 'action', payload: { action: 'open-modal', value: 'settings' } },
    { type: 'action', payload: { action: 'tab', name: 'quit' , value: 'x', modal: 'settings' }, expect: true },
    { type: 'type', payload: { text: 'x' } },
  ];
  for (const e of ok) assert.equal(isNavigationReplayStep(e), true, JSON.stringify(e));
  for (const e of bad.filter((b) => !b.expect)) assert.equal(isNavigationReplayStep(e), false, JSON.stringify(e));
  // The server reads `action || name`, `value ?? modal`: the filter must judge the same fields.
  assert.equal(isNavigationReplayStep({ type: 'action', payload: { name: 'quit' } }), false);
  assert.equal(isNavigationReplayStep({ type: 'action', payload: { action: 'open-modal', modal: 'settings' } }), false);

  const sent = [];
  await replayTape(
    { events: [bad[0], ok[1]] },
    { call: async (method, params) => (method === 'record' ? { events: [{}] } : sent.push(params)) }
  );
  assert.deepEqual(sent, [{ key: 'down' }]);
});

test('#495 `hm remote replay` requires --yes and a headless session', async () => {
  const tape = path.join(ROOT, 'tape.json');
  fs.writeFileSync(tape, JSON.stringify({ schemaVersion: 1, events: [] }));
  const noYes = await hmInProcess(['remote', 'replay', tape]);
  assert.equal(noYes.status, 2);
  assert.match(noYes.stderr, /--yes/);

  // A non-headless target must be refused. The server runs here, so spawn the CLI asynchronously.
  const { spawn } = await import('node:child_process');
  await withServer({ sessionDir: protocol.getRemoteSessionDir() }, async (srv) => {
    const child = spawn(process.execPath, [BIN_PATH, 'remote', '--session', srv.sessionFile, 'replay', tape, '--yes']);
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    const code = await new Promise((r) => child.on('exit', r));
    assert.equal(code, 2, err);
    assert.match(err, /headless/);
  });
});

test('#495 client output is stripped of OSC/ANSI injection', async () => {
  const evil = 'ok\x1b]0;pwned\x07\x1b[2J\u009b31m!';
  await withServer(
    { sessionDir: protocol.getRemoteSessionDir() },
    async (srv) => {
      const { spawn } = await import('node:child_process');
      const child = spawn(process.execPath, [BIN_PATH, 'remote', '--session', srv.sessionFile, 'state'], {
        env: { ...process.env, NO_COLOR: '1' },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      assert.equal(await new Promise((r) => child.on('exit', r)), 0);
      assert.match(out, /Message:\s+ok/);
      assert.doesNotMatch(out, /[\x1b\x07\u009b]|pwned/);
    },
    fakeBridge({ state: { ...fakeBridge().state, statusMessage: evil, notice: { level: evil, text: evil } } })
  );
});

test('#495 screenshot and geometry work is bounded', () => {
  const huge = Array.from({ length: 5000 }, () => '+-'.repeat(2000)).join('\n');
  assert.throws(() => renderAnsiToSvg(huge), { code: 'CAPTURE_TOO_LARGE' }, 'clipped captures are never reported as whole');
  assert.throws(() => renderAnsiToSvg('x'.repeat(301), { cols: 80, rows: 24 }), { code: 'CAPTURE_TOO_LARGE' });
  const svg = renderAnsiToSvg('ok', { cols: 1e9, rows: 1e9 });
  const [, w, h] = svg.match(/width="(\d+)" height="(\d+)"/);
  assert.ok(Number(w) <= 300 * 9 + 30 && Number(h) <= 120 * 18 + 30, `${w}x${h}`);
  const report = analyzeScreenGeometry(huge, { cols: 1e9, rows: 1e9 });
  assert.ok(report.cols <= 300 && report.rows <= 120 && report.lineCount <= 120);

  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const bomb = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.alloc(10 * 1024 * 1024))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  assert.throws(() => cropPngHeight(bomb, 2), { code: 'PNG_RENDER_FAILED' }, 'inflate output beyond the IHDR size is refused');
});

test('#495 long socket paths fall back to a fresh private directory', { skip: process.platform === 'win32' }, () => {
  const longDir = path.join(ROOT, 'x'.repeat(100));
  const a = protocol.buildIpcEndpoint(longDir, 123, 'abc');
  const b = protocol.buildIpcEndpoint(longDir, 123, 'abc');
  try {
    assert.notEqual(path.dirname(a), path.dirname(b));
    const st = fs.lstatSync(path.dirname(a));
    assert.ok(st.isDirectory());
    assert.equal(st.mode & 0o777, 0o700);
  } finally {
    fs.rmdirSync(path.dirname(a));
    fs.rmdirSync(path.dirname(b));
  }
});

test('#495 --session files must be private, owned, and point at a socket', { skip: process.platform === 'win32' }, async () => {
  await withServer({}, async (srv) => {
    assert.equal(resolveRemoteTarget({ sessionFile: srv.sessionFile, env: {} }).transport, 'ipc');
    fs.chmodSync(srv.sessionFile, 0o644);
    assert.throws(() => resolveRemoteTarget({ sessionFile: srv.sessionFile, env: {} }), /0600/);
    fs.chmodSync(srv.sessionFile, 0o600);
    const link = path.join(ROOT, 'link.json');
    fs.symlinkSync(srv.sessionFile, link);
    assert.throws(() => resolveRemoteTarget({ sessionFile: link, env: {} }), /symlink|regular file/i);
    const fake = path.join(ROOT, 'fake.json');
    fs.writeFileSync(fake, JSON.stringify({ pid: process.pid, token: srv.token, ipcEndpoint: srv.sessionFile }), { mode: 0o600 });
    assert.throws(() => resolveRemoteTarget({ sessionFile: fake, env: {} }), /socket/i);
  });
});

test('#495 idle TTL shuts the server down', async () => {
  let reason = null;
  await withServer({ idleTtlMs: 40, onShutdown: (r) => (reason = r) }, async () => {
    await waitForCondition(() => reason === 'idle', { intervalMs: 5, timeoutMs: 2000, throwOnTimeout: false });
    assert.equal(reason, 'idle');
  });
});

test('#495 spawn requires the launch nonce and escalates SIGTERM to SIGKILL', { skip: process.platform === 'win32' }, async (t) => {
  t.after(disableV8CoverageForChildren());
  const sessionDir = newSessionDir();
  const stub = path.join(ROOT, 'stub.mjs');
  const pidFile = path.join(ROOT, 'stub.pid');
  // A child that publishes a stale-looking descriptor (no nonce) and ignores SIGTERM.
  fs.writeFileSync(
    stub,
    `import fs from 'node:fs';
process.on('SIGTERM', () => {});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
fs.writeFileSync(${JSON.stringify(sessionDir)} + '/session-' + process.pid + '.json', JSON.stringify({ pid: process.pid, token: 'x' }));
setInterval(() => {}, 1000);
`
  );
  await assert.rejects(
    spawnHeadlessRemoteProcess({ sessionDir, entry: stub, timeoutMs: 500, killGraceMs: 150 }),
    /Timed out/
  );
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await waitForCondition(() => !protocol.isProcessAlive(pid), {
    intervalMs: 10,
    timeoutMs: 3000,
    throwOnTimeout: false,
  });
  assert.equal(protocol.isProcessAlive(pid), false);
});

test('#495 the registry URL editor is masked while remote control is active', async () => {
  const { maskUrlInput } = await import('../../src/tui/settings.js');
  assert.equal(maskUrlInput('https://user:hunter2'), `https://${'*'.repeat(12)}`);
  assert.equal(maskUrlInput('abc'), '***');
});

// ---------------------------------------------------------------- review follow-ups

test('#495 the process HM_NO_REMOTE lock cannot be overridden by a supplied env', () => {
  process.env.HM_NO_REMOTE = '1';
  try {
    assert.match(policy.getRemoteDisableReason({ env: { HM_NO_REMOTE: '0' }, config: {} }), /HM_NO_REMOTE/);
  } finally {
    delete process.env.HM_NO_REMOTE;
  }
});

test('#495 a trusted session descriptor is checked on the same file handle it is read from', { skip: process.platform === 'win32' }, () => {
  const file = path.join(ROOT, 'desc.json');
  fs.writeFileSync(file, JSON.stringify({ pid: 1, token: 't' }), { mode: 0o600 });
  // A path swap after any path-based check must not matter: only fstat of the opened descriptor counts.
  const swapped = { ...fs, fstatSync: (fd) => Object.assign(fs.fstatSync(fd), { uid: process.getuid() + 1 }) };
  assert.throws(() => protocol.readTrustedSessionDescriptor(file, { fsOps: swapped }), /another user/);
  assert.equal(protocol.readTrustedSessionDescriptor(file).pid, 1);
});

test('#495 on Windows an explicit session file must live in the session directory, wherever that is', () => {
  // ROOT is outside the user profile: what `spawn` writes to a custom cache dir, clients accept.
  const inside = newSessionDir();
  const file = path.join(inside, 'session-1.json');
  fs.writeFileSync(file, JSON.stringify({ pid: 1, token: 't' }));
  assert.equal(protocol.readTrustedSessionDescriptor(file, { isWin: true, sessionDir: inside }).pid, 1);
  assert.throws(() => protocol.readTrustedSessionDescriptor(file, { isWin: true, sessionDir: newSessionDir() }), /session directory/);
});

test('#495 TTL: headless lifetime is capped and insecure-LAN keeps its 8h default', async () => {
  const hours = (srv) => (Date.parse(srv.expiresAt) - Date.now()) / 3600_000;
  await withServer({ ttlMs: 7 * 24 * 3600_000, maxTtlMs: 24 * 3600_000 }, async (srv) => assert.ok(hours(srv) <= 24));
  await withServer({ maxTtlMs: 24 * 3600_000 }, async (srv) => assert.ok(hours(srv) > 23));
  if (lanIp) {
    await withServer({ listen: `${lanIp}:0`, allowInsecureLan: true, maxTtlMs: 24 * 3600_000 }, async (srv) =>
      assert.ok(hours(srv) <= 8)
    );
  }
});

test('#495 screenshot and geometry of an oversized session fail loudly instead of clipping', async () => {
  const { spawn } = await import('node:child_process');
  await withServer(
    { sessionDir: protocol.getRemoteSessionDir() },
    async (srv) => {
      for (const args of [['screenshot', '--out', path.join(ROOT, 'big.svg')], ['screen', '--geometry']]) {
        const child = spawn(process.execPath, [BIN_PATH, 'remote', '--session', srv.sessionFile, ...args]);
        let err = '';
        child.stderr.on('data', (d) => (err += d));
        assert.equal(await new Promise((r) => child.on('exit', r)), 1, err);
        assert.match(err, /hm remote resize/);
      }
    },
    fakeBridge({ getDims: () => ({ cols: 320, rows: 34 }) })
  );
});

test('#495 a geometry audit that hits its work cap is reported incomplete, not ok', () => {
  const row = (a) => a.repeat(30);
  const frame = Array.from({ length: 10 }, () => [row('┌──┐ '), row('└──┘ ')]).flat().join('\n');
  const report = analyzeScreenGeometry(frame, { cols: 150, rows: 20 });
  assert.equal(report.incomplete, true);
  assert.equal(report.ok, false);
});

test('#495 queued keys stop as soon as the server closes', async () => {
  let injected = 0;
  let srvRef;
  const bridge = fakeBridge({
    injectInput: async () => {
      if (++injected === 2) srvRef.close();
    },
  });
  await withServer(
    {},
    async (srv) => {
      srvRef = srv;
      await assert.rejects(
        callRemote({ transport: 'ipc', ipcEndpoint: srv.ipcEndpoint, token: srv.token }, 'keys', { keys: ['down', 'down', 'down', 'down'] })
      );
      await waitForCondition(() => injected === 2, { intervalMs: 5, timeoutMs: 1000, throwOnTimeout: false });
      assert.equal(injected, 2);
    },
    bridge
  );
});

test('#495 a user-chosen token is rate-limited before it is compared; a generated one never locks the owner out', async () => {
  const token = strongToken();
  await withServer({ http: true, ipc: false, token }, async (srv) => {
    const url = `${srv.httpUrl}/api/v1/info`;
    for (let i = 0; i < 12; i++) await httpGet(url, { Authorization: 'Bearer nope' });
    assert.equal((await httpGet(url, { Authorization: `Bearer ${token}` })).status, 429);
  });
  assert.equal(policy.isStrongRemoteToken('abcdefgh01234567'.repeat(2)), false, 'a repeated sequence is not strong');
});

test('#495 plaintext guard applies to --pid and auto-discovered sessions too', () => {
  const sessionDir = newSessionDir();
  protocol.writeSessionDescriptor(sessionDir, { pid: process.pid, token: 't'.repeat(32), httpUrl: 'http://192.168.1.50:1' });
  for (const opts of [{ pid: process.pid }, {}]) {
    assert.throws(() => resolveRemoteTarget({ ...opts, sessionDir, env: {} }), /--allow-insecure-http/);
    assert.ok(resolveRemoteTarget({ ...opts, sessionDir, env: {}, allowInsecureHttp: true }));
  }
});

test('#495 the client library itself honours the kill-switch', async () => {
  const target = { transport: 'http', url: 'http://127.0.0.1:1', token: 't'.repeat(32) };
  process.env.HM_NO_REMOTE = '1';
  try {
    const locked = { code: 'REMOTE_DISABLED' };
    assert.throws(() => resolveRemoteTarget({ url: target.url, token: target.token }), locked);
    await assert.rejects(callRemote(target, 'ping'), locked);
    await assert.rejects(async () => watchRemoteEvents(target, () => {}), locked);
  } finally {
    delete process.env.HM_NO_REMOTE;
  }
});

test('#495 a bearer token never reaches processes started by status or screenshot', { skip: process.platform === 'win32' }, async () => {
  const bin = fs.mkdtempSync(path.join(ROOT, 'bin-'));
  const log = (name) => path.join(bin, `${name}.env`);
  // Each fake helper records what IT inherited.
  for (const name of ['claude', 'browser']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s' "\${HM_REMOTE_TOKEN-unset}" > '${log(name)}'\necho 1.0.0\n`, { mode: 0o755 });
  }
  const env = {
    ...process.env,
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    HM_REMOTE_TOKEN: strongToken(),
    HM_BROWSER_PATH: path.join(bin, 'browser'),
  };
  const status = spawnSync(process.execPath, [BIN_PATH, '--json', '--fresh'], { encoding: 'utf8', env, timeout: 60_000 });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(fs.readFileSync(log('claude'), 'utf8'), 'unset');

  const { spawn } = await import('node:child_process');
  await withServer({ sessionDir: protocol.getRemoteSessionDir() }, async (srv) => {
    const args = [BIN_PATH, 'remote', '--session', srv.sessionFile, 'screenshot', '--out', path.join(ROOT, 'shot.png')];
    const child = spawn(process.execPath, args, { env: { ...env, HM_REMOTE_TOKEN: srv.token }, stdio: 'ignore' });
    await new Promise((r) => child.on('exit', r));
    assert.equal(fs.readFileSync(log('browser'), 'utf8'), 'unset');
  });
});

test('#495 a FIFO config.json disables remote control without blocking', { skip: process.platform === 'win32' }, () => {
  resetConfig();
  assert.equal(spawnSync('mkfifo', [CONFIG_FILE]).status, 0);
  try {
    assert.equal(policy.readRemoteControlConfig().unreadable, true);
  } finally {
    resetConfig();
  }
});

test('#495 a clipped line makes the geometry audit incomplete', () => {
  const report = analyzeScreenGeometry(`${' '.repeat(5000)}x`, { cols: 80, rows: 24 });
  assert.equal(report.incomplete, true);
  assert.equal(report.ok, false);
});

test('#495 the persisted kill-switch wins over a stale in-memory config', async () => {
  saveConfigSafe({ remoteControlEnabled: false });
  try {
    assert.ok(policy.getRemoteDisableReason({ env: {}, config: { remoteControlEnabled: true } }));
    await assert.rejects(startRemoteControlServer(fakeBridge(), { sessionDir: newSessionDir() }), { code: 'REMOTE_DISABLED' });
  } finally {
    resetConfig();
  }
});

test('#495 a config directory that is a file fails closed', { skip: process.platform === 'win32' }, async () => {
  const notDir = path.join(ROOT, 'not-a-dir');
  fs.writeFileSync(notDir, 'x');
  const res = await hmInProcess(['remote', 'sessions'], { HM_CONFIG_DIR: notDir });
  assert.equal(res.status, 2, res.stderr);
});

test('#495 switching off then on again still revokes a running server', async () => {
  resetConfig();
  const ctl = await runTui(tuiOpts({ remoteControl: { enabled: true, sessionDir: await newTuiSessionDir() } }));
  try {
    const { sessionFile } = ctl.remoteServer;
    saveConfigSafe({ remoteControlEnabled: false });
    saveConfigSafe({ remoteControlEnabled: true });
    await waitForCondition(() => !fs.existsSync(sessionFile), {
      intervalMs: 10,
      timeoutMs: 6000,
      throwOnTimeout: false,
    });
    assert.equal(fs.existsSync(sessionFile), false);
  } finally {
    ctl.exit(0);
    resetConfig();
  }
});

test('#495 the plaintext guard applies to hand-built targets at send time', async () => {
  const target = { transport: 'http', url: 'http://192.168.1.50:1', token: strongToken() };
  await assert.rejects(callRemote(target, 'ping'), /--allow-insecure-http/);
  await assert.rejects(async () => watchRemoteEvents(target, () => {}), /--allow-insecure-http/);
});

test('#495 the detached launcher honours the parent lock even if the supplied env clears it', async () => {
  process.env.HM_NO_REMOTE = '1';
  try {
    await assert.rejects(spawnHeadlessRemoteProcess({ env: { HM_NO_REMOTE: '0' }, sessionDir: newSessionDir() }), {
      code: 'REMOTE_DISABLED',
    });
  } finally {
    delete process.env.HM_NO_REMOTE;
  }
});

test('#495 the client will not send a token to a socket in a directory others can write', { skip: process.platform === 'win32' }, async () => {
  await withServer({}, async (srv) => {
    const dir = path.dirname(srv.ipcEndpoint);
    fs.chmodSync(dir, 0o777);
    try {
      await assert.rejects(callRemote({ transport: 'ipc', ipcEndpoint: srv.ipcEndpoint, token: srv.token }, 'ping'), /socket/i);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });
});

test('#495 a dangling config.json symlink fails closed', { skip: process.platform === 'win32' }, () => {
  resetConfig();
  fs.symlinkSync(path.join(ROOT, 'gone.json'), CONFIG_FILE);
  try {
    assert.equal(policy.readRemoteControlConfig().unreadable, true);
  } finally {
    resetConfig();
  }
});

test('#495 a config reset keeps the revocation marker', async () => {
  const { replaceConfigSafe } = await import('../../src/config.js');
  try {
    saveConfigSafe({ remoteControlEnabled: false });
    const marker = policy.readRemoteControlConfig().remoteControlRevocation;
    assert.ok(marker);
    replaceConfigSafe({ ...DEFAULT_CONFIG });
    assert.equal(policy.readRemoteControlConfig().remoteControlRevocation, marker);
  } finally {
    resetConfig();
  }
});

test('#495 every spelling of a wildcard address is rejected for insecure LAN', () => {
  for (const host of ['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', '::ffff:0:0', '0000::0']) {
    assert.equal(policy.isWildcardAddress(host), true, host);
  }
  for (const host of ['192.168.1.5', 'fd00::1', '127.0.0.1']) assert.equal(policy.isWildcardAddress(host), false, host);
});

test('#495 a socket reached through a group-writable or foreign path component is refused', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const shared = fs.mkdtempSync('/tmp/hm495-');
  const sessionDir = path.join(shared, 'mid', 'remote');
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  try {
    await withServer({ sessionDir }, async (srv) => {
      const target = { transport: 'ipc', ipcEndpoint: srv.ipcEndpoint, token: srv.token };
      assert.equal((await callRemote(target, 'ping')).pong, true);
      fs.chmodSync(path.join(shared, 'mid'), 0o770);
      await assert.rejects(callRemote(target, 'ping'), /another user could modify/);
    });
  } finally {
    fs.rmSync(shared, { recursive: true, force: true });
  }
});

test('#495 IPC connections reject missing or non-local endpoints unconditionally', async () => {
  const target = { transport: 'ipc', ipcEndpoint: path.join(ROOT, 'absent.sock'), token: strongToken() };
  await assert.rejects(callRemote(target, 'ping'), /IPC endpoint|named pipe/);
  await assert.rejects(watchRemoteEvents(target, () => {}), /IPC endpoint|named pipe/);
  assert.throws(() => protocol.assertTrustedIpcEndpoint('\\\\otherhost\\pipe\\x', true), /named pipe/);
});

test('#495 a malformed legacy config also fails closed', { skip: process.platform === 'win32' }, () => {
  const xdg = fs.mkdtempSync(path.join(ROOT, 'xdg-'));
  fs.mkdirSync(path.join(xdg, 'harness-manager'));
  fs.writeFileSync(path.join(xdg, 'harness-manager', 'config.json'), '{ broken');
  const env = { ...process.env, XDG_CONFIG_HOME: xdg };
  delete env.HM_CONFIG_DIR;
  const policyUrl = new URL('../../src/remote/policy.js', import.meta.url).href;
  const res = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `import { readRemoteControlConfig } from '${policyUrl}'; console.log(Boolean(readRemoteControlConfig().unreadable));`],
    { encoding: 'utf8', env }
  );
  assert.equal(res.stdout.trim(), 'true', res.stderr);
});

test('#495 smoke-remote can consent to plaintext URL mode', () => {
  const script = path.join(REPO_ROOT, 'scripts', 'smoke-remote.mjs');
  assert.match(spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' }).stdout, /--allow-insecure-http/);
});

test('#495 the running server enforces its connection limits', async () => {
  await withServer({ http: true, ipc: false }, async (srv) => {
    const server = srv.getHttpServer();
    assert.equal(server.maxConnections, 64);
    assert.equal(server.keepAliveTimeout, 2000);
    const { hostname, port } = new URL(srv.httpUrl);
    const open = () =>
      new Promise((resolve) => {
        const s = net.connect(Number(port), hostname);
        const state = { s, closed: false };
        s.on('close', () => (state.closed = true));
        s.on('error', () => {});
        s.on('connect', () => resolve(state));
      });
    const conns = [];
    for (let i = 0; i < 17; i++) conns.push(await open());
    await waitForCondition(() => conns[16].closed, { intervalMs: 5, timeoutMs: 2000, throwOnTimeout: false });
    assert.equal(conns.filter((c) => !c.closed).length, 16);
    assert.equal(conns[16].closed, true);
    conns.forEach((c) => c.s.destroy());
  });
});

const hasOpenssl = spawnSync('openssl', ['version']).status === 0;

test('#495 the HTTPS server sets a TLS floor and drops stalled handshakes', { skip: !hasOpenssl }, async () => {
  const key = path.join(ROOT, 'key.pem');
  const cert = path.join(ROOT, 'cert.pem');
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert]);
  assert.equal(made.status, 0, String(made.stderr));
  await withServer({ http: true, ipc: false, tlsCert: cert, tlsKey: key }, async (srv) => {
    assert.equal(srv.getHttpServer().minVersion, 'TLSv1.2');
    const { port } = new URL(srv.httpUrl);
    const started = Date.now();
    await new Promise((resolve) => {
      const s = net.connect(Number(port), '127.0.0.1');
      s.on('error', () => {});
      s.on('close', resolve);
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed > 3000 && elapsed < 15_000, String(elapsed));
  });
});

test('#495 config writes are serialized, so a concurrent save cannot undo a switch-off', () => {
  resetConfig();
  const lock = `${CONFIG_FILE}.lock`;
  fs.writeFileSync(lock, `${process.pid}.held`);
  try {
    const blocked = saveConfigSafe({ theme: 'copper-slate' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'ECONFIGLOCKED');
  } finally {
    fs.rmSync(lock, { force: true });
  }
  assert.equal(saveConfigSafe({ remoteControlEnabled: false }).ok, true);
  assert.equal(fs.existsSync(lock), false);
  resetConfig();
});

test('#495 a group-writable ancestor is refused even for a private-looking group', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const shared = fs.mkdtempSync('/tmp/hm495-');
  const sessionDir = path.join(shared, 'mid', 'remote');
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  try {
    await withServer({ sessionDir }, async (srv) => {
      fs.chmodSync(path.join(shared, 'mid'), 0o770);
      assert.throws(() => protocol.assertTrustedIpcEndpoint(srv.ipcEndpoint), /another user could modify/);
    });
  } finally {
    fs.rmSync(shared, { recursive: true, force: true });
  }
});

test('#495 the socket path check follows symlinks before ".." like the kernel does', { skip: process.platform === 'win32' }, async () => {
  const base = fs.mkdtempSync('/tmp/hm495-');
  const open = path.join(base, 'open');
  const sessionDir = path.join(base, 'remote');
  fs.mkdirSync(path.join(open, 'inner'), { recursive: true });
  fs.mkdirSync(sessionDir, { mode: 0o700 });
  try {
    await withServer({ sessionDir }, async (srv) => {
      // `hop/../via` is lexically `base/via`, but the kernel resolves it to `open/via`.
      fs.symlinkSync(path.join(open, 'inner'), path.join(base, 'hop'));
      fs.symlinkSync(sessionDir, path.join(open, 'via'));
      fs.symlinkSync('hop/../via', path.join(base, 'entry'));
      const endpoint = path.join(base, 'entry', path.basename(srv.ipcEndpoint));
      assert.doesNotThrow(() => protocol.assertTrustedIpcEndpoint(endpoint));
      fs.chmodSync(open, 0o777);
      assert.throws(() => protocol.assertTrustedIpcEndpoint(endpoint), /another user could modify/);
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('#495 an enormous line is refused before it is parsed into cells', () => {
  const started = Date.now();
  assert.throws(() => renderAnsiToSvg('x'.repeat(900_000)), { code: 'CAPTURE_TOO_LARGE' });
  assert.ok(Date.now() - started < 500);
});

test('#495 help examples work with the safety flags', async () => {
  const help = (await hmInProcess(['remote', '--help'])).stdout;
  assert.match(help, /replay tape\.json --yes/);
  assert.doesNotMatch(help, /--url http:\/\/192/);
});

test('#495 a FIFO config lock fails the write instead of hanging', { skip: process.platform === 'win32' }, async () => {
  resetConfig();
  const lock = `${CONFIG_FILE}.lock`;
  assert.equal(spawnSync('mkfifo', [lock]).status, 0);
  try {
    const res = await hmInProcess(['config', 'remote-control', 'off']);
    assert.notEqual(res.status, null, 'must not hang');
    assert.notEqual(res.status, 0);
  } finally {
    fs.rmSync(lock, { force: true });
  }
});

test('#495 a remote-session reset keeps the switch off, decided under the write lock', async () => {
  const { replaceConfigSafe } = await import('../../src/config.js');
  try {
    saveConfigSafe({ remoteControlEnabled: false });
    assert.equal(replaceConfigSafe({ ...DEFAULT_CONFIG }, { keepRemoteDisabled: true }).config.remoteControlEnabled, false);
    assert.equal(saveConfigSafe({ remoteControlEnabled: true }, { keepRemoteDisabled: true }).config.remoteControlEnabled, false);
    assert.equal(replaceConfigSafe({ ...DEFAULT_CONFIG }).config.remoteControlEnabled, true);
  } finally {
    resetConfig();
  }
});

test('#495 writers through a symlinked config.json share the lock of the real file', { skip: process.platform === 'win32' }, () => {
  const realDir = fs.mkdtempSync(path.join(ROOT, 'real-'));
  const aliasDir = fs.mkdtempSync(path.join(ROOT, 'alias-'));
  const real = path.join(realDir, 'config.json');
  fs.writeFileSync(real, '{}');
  fs.symlinkSync(real, path.join(aliasDir, 'config.json'));
  fs.writeFileSync(`${real}.lock`, `${process.pid}.held`);
  assert.equal(saveConfigSafe({ theme: 'copper-slate' }, { configDir: aliasDir }).code, 'ECONFIGLOCKED');
});

test('#495 an old lock held by a live process is not reclaimed for config writes', () => {
  resetConfig();
  const lock = `${CONFIG_FILE}.lock`;
  fs.writeFileSync(lock, `${process.pid}.held`);
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(lock, old, old);
  try {
    assert.equal(saveConfigSafe({ theme: 'copper-slate' }).code, 'ECONFIGLOCKED');
  } finally {
    fs.rmSync(lock, { force: true });
  }
});

test('#495 a session directory the client would distrust falls back to a private socket directory', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const base = fs.mkdtempSync('/tmp/hm495-');
  const sessionDir = path.join(base, 'mid', 'remote');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.chmodSync(path.join(base, 'mid'), 0o770);
  try {
    await withServer({ sessionDir }, async (srv) => {
      assert.notEqual(path.dirname(srv.ipcEndpoint), sessionDir);
      assert.equal((await callRemote({ transport: 'ipc', ipcEndpoint: srv.ipcEndpoint, token: srv.token }, 'ping')).pong, true);
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('#495 restoring an older config.json cannot erase a revocation', () => {
  try {
    saveConfigSafe({ theme: 'copper-slate' });
    const snapshot = fs.readFileSync(CONFIG_FILE);
    const before = policy.readRemoteControlConfig().remoteControlRevocation;
    saveConfigSafe({ remoteControlEnabled: false });
    fs.writeFileSync(CONFIG_FILE, snapshot);
    assert.notEqual(policy.readRemoteControlConfig().remoteControlRevocation, before);
  } finally {
    resetConfig();
  }
});

test('#495 a remote-session reset of an unreadable config stays off', async () => {
  const { replaceConfigSafe } = await import('../../src/config.js');
  fs.writeFileSync(CONFIG_FILE, '{ broken');
  try {
    assert.equal(replaceConfigSafe({ ...DEFAULT_CONFIG }, { keepRemoteDisabled: true }).config.remoteControlEnabled, false);
  } finally {
    resetConfig();
  }
});

test('#495 --pid and auto-discovered descriptors must be private too', { skip: process.platform === 'win32' }, async () => {
  const sessionDir = newSessionDir();
  await withServer({ sessionDir }, async (srv) => {
    fs.chmodSync(srv.sessionFile, 0o644);
    for (const opts of [{ pid: process.pid }, {}]) {
      assert.throws(() => resolveRemoteTarget({ ...opts, sessionDir, token: strongToken(), env: {} }), /0600/);
    }
  });
});

test('#495 a dead config writer is recovered by one waiter at a time', () => {
  resetConfig();
  const lock = `${CONFIG_FILE}.lock`;
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(lock, `${dead}.crashed.${OWNER_SCOPE}`);
  fs.writeFileSync(`${lock}.recover`, 'other waiter');
  try {
    assert.equal(saveConfigSafe({ theme: 'copper-slate' }).code, 'ECONFIGLOCKED');
    fs.rmSync(`${lock}.recover`);
    assert.equal(saveConfigSafe({ theme: 'copper-slate' }).ok, true);
    assert.equal(fs.existsSync(`${lock}.recover`), false);
  } finally {
    fs.rmSync(lock, { force: true });
    resetConfig();
  }
});

test('#495 a row full of multi-code-unit emoji is audited completely', () => {
  const report = analyzeScreenGeometry('👨‍👩‍👧‍👦'.repeat(150), { cols: 300, rows: 24 });
  assert.equal(report.incomplete, false);
  assert.equal(report.ok, true);
});

test('#495 a first-time config writer merges what another writer created while it waited for the lock', (t) => {
  const configDir = fs.mkdtempSync(path.join(ROOT, 'first-writer-'));
  const configFile = path.join(configDir, 'config.json');
  const link = fs.linkSync;
  let raced = false;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (!raced && to === `${configFile}.lock`) {
      raced = true;
      fs.writeFileSync(configFile, JSON.stringify({ remoteControlEnabled: false }));
    }
    return link(from, to);
  });
  assert.equal(saveConfigSafe({ activityLogEnabled: false }, { configDir }).ok, true);
  assert.equal(raced, true);
  assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).remoteControlEnabled, false);
});

test('#495 config directories sharing one config.json through a symlink share the revocation marker', { skip: process.platform === 'win32' }, async () => {
  const { loadRemoteControlConfig } = await import('../../src/config.js');
  const real = fs.mkdtempSync(path.join(ROOT, 'real-'));
  const alias = fs.mkdtempSync(path.join(ROOT, 'alias-'));
  fs.writeFileSync(path.join(real, 'config.json'), '{}');
  fs.symlinkSync(path.join(real, 'config.json'), path.join(alias, 'config.json'));
  const revocation = (configDir) => loadRemoteControlConfig({ configDir }).remoteControlRevocation;
  for (const [writer, observer] of [[alias, real], [real, alias]]) {
    const before = revocation(observer);
    saveConfigSafe({ remoteControlEnabled: false }, { configDir: writer });
    saveConfigSafe({ remoteControlEnabled: true }, { configDir: writer });
    assert.notEqual(revocation(observer), before);
  }
});

test('#495 commands are refused as soon as the switch-off is saved, before the next poll', async () => {
  for (const turnBackOn of [false, true]) {
    resetConfig();
    const sessionDir = await newTuiSessionDir();
    const ctl = await runTui(tuiOpts({ remoteControl: { enabled: true, sessionDir } }));
    try {
      const target = resolveRemoteTarget({ sessionDir });
      await callRemote(target, 'ping');
      saveConfigSafe({ remoteControlEnabled: false });
      if (turnBackOn) saveConfigSafe({ remoteControlEnabled: true });
      // Resolved before the switch-off, so only the server can refuse.
      await assert.rejects(callRemote({ ...target }, 'key', { key: 'j' }));
    } finally {
      ctl.exit(0);
      resetConfig();
    }
  }
});

test('#495 a switch-off that only normalization produces still records a revocation', async () => {
  const { loadRemoteControlConfig } = await import('../../src/config.js');
  const configDir = fs.mkdtempSync(path.join(ROOT, 'normalized-'));
  saveConfigSafe({ remoteControlEnabled: 'false' }, { configDir });
  assert.ok(loadRemoteControlConfig({ configDir }).remoteControlRevocation);
});

test('#495 two config files in one directory do not share a revocation marker', { skip: process.platform === 'win32' }, async () => {
  const { loadRemoteControlConfig } = await import('../../src/config.js');
  const dotfiles = fs.mkdtempSync(path.join(ROOT, 'dotfiles-'));
  const [a, b] = ['a', 'b'].map((name) => {
    const configDir = fs.mkdtempSync(path.join(ROOT, `profile-${name}-`));
    fs.writeFileSync(path.join(dotfiles, `${name}.json`), '{}');
    fs.symlinkSync(path.join(dotfiles, `${name}.json`), path.join(configDir, 'config.json'));
    return configDir;
  });
  saveConfigSafe({ remoteControlEnabled: false }, { configDir: a });
  assert.ok(loadRemoteControlConfig({ configDir: a }).remoteControlRevocation);
  assert.equal(loadRemoteControlConfig({ configDir: b }).remoteControlRevocation, undefined);
});

test('#495 a recovery guard left by a crashed process does not block config writes for good', () => {
  resetConfig();
  const lock = `${CONFIG_FILE}.lock`;
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(lock, `${dead}.crashed.${OWNER_SCOPE}`);
  fs.writeFileSync(`${lock}.recover`, `${dead}.guard.${OWNER_SCOPE}`);
  try {
    assert.equal(saveConfigSafe({ theme: 'copper-slate' }).ok, true);
    assert.deepEqual(fs.readdirSync(path.dirname(CONFIG_FILE)).filter((f) => f.includes('.lock')), []);
  } finally {
    fs.rmSync(lock, { force: true });
    resetConfig();
  }
});

test('#495 a capture with bare carriage returns is measured per row', () => {
  assert.match(renderAnsiToSvg(Array.from({ length: 60 }, () => 'x'.repeat(100)).join('\r')), /<svg/);
});

test('#495 a command already authenticated is refused at dispatch after a switch-off', async () => {
  resetConfig();
  const sessionDir = await newTuiSessionDir();
  const ctl = await runTui(tuiOpts({ remoteControl: { enabled: true, sessionDir, http: true } }));
  try {
    const { httpUrl } = ctl.remoteServer;
    const { token } = JSON.parse(fs.readFileSync(ctl.remoteServer.sessionFile, 'utf8'));
    const body = JSON.stringify({ method: 'action', params: { action: 'tab', value: 'doctor' } });
    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        `${httpUrl}/api/v1/rpc`,
        { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on('error', reject);
      req.write(body.slice(0, 5));
      setTimeout(() => {
        saveConfigSafe({ remoteControlEnabled: false });
        req.end(body.slice(5));
      }, 30);
    });
    assert.equal(status, 403);
  } finally {
    ctl.exit(0);
    resetConfig();
  }
});

test('#495 on Windows a separately supplied token is never sent to an endpoint named by a session file', () => {
  const sessionDir = newSessionDir();
  const file = path.join(sessionDir, 'session-1.json');
  fs.writeFileSync(file, JSON.stringify({ pid: 1, token: 'theirs', httpUrl: 'http://127.0.0.1:9' }), { mode: 0o600 });
  const resolve = (token) => resolveRemoteTarget({ sessionFile: file, sessionDir, token, isWin: true });
  assert.throws(() => resolve('mine'), /session file/);
  assert.equal(resolve('theirs').token, 'theirs');
  assert.equal(resolve(undefined).token, 'theirs');
});

test('#495 a config lock is never visible without its owner', (t) => {
  const configDir = fs.mkdtempSync(path.join(ROOT, 'lock-owner-'));
  const lock = path.join(configDir, 'config.json.lock');
  const link = fs.linkSync;
  let published = null;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to === lock) published = fs.readFileSync(lock, 'utf8');
  });
  assert.equal(saveConfigSafe({ theme: 'copper-slate' }, { configDir }).ok, true);
  assert.match(String(published), /^\d+\./);
  // An ownerless lock proves nothing about its writer, however old it is.
  fs.writeFileSync(lock, '');
  fs.utimesSync(lock, new Date(0), new Date(0));
  assert.equal(saveConfigSafe({ theme: 'copper-slate' }, { configDir }).code, 'ECONFIGLOCKED');
});

test('#495 a lock that cannot be created reports the filesystem error, not contention', (t) => {
  const configDir = fs.mkdtempSync(path.join(ROOT, 'lock-full-'));
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (flags === 'wx' && path.basename(file).startsWith('config.json.lock.')) {
      throw Object.assign(new Error('ENOSPC: no space left'), { code: 'ENOSPC' });
    }
    return open(file, flags, ...args);
  });
  assert.equal(saveConfigSafe({ theme: 'copper-slate' }, { configDir }).code, 'ENOSPC');
});

test('#495 a row of long emoji sequences can be captured', () => {
  assert.match(renderAnsiToSvg('👨🏿‍👩🏿‍👧🏿‍👦🏿'.repeat(150), { cols: 300, rows: 24 }), /<svg/);
});

test('#495 replay does not dismiss the first-run welcome dialog', async () => {
  const sent = [];
  const result = await replayTape(
    { events: [{ seq: 1, type: 'key', payload: { key: 'escape' } }] },
    { call: async (method) => (method === 'state' ? { activeModal: 'welcome' } : sent.push(method)) }
  );
  assert.deepEqual(sent, []);
  assert.equal(result.skipped, 1);
});

test('#495 a lock written from another host or PID namespace is never reclaimed', () => {
  const configDir = fs.mkdtempSync(path.join(ROOT, 'foreign-lock-'));
  const lock = path.join(configDir, 'config.json.lock');
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(lock, `${dead}.abc.ns-elsewhere`);
  const result = saveConfigSafe({ theme: 'copper-slate' }, { configDir });
  assert.equal(result.code, 'ECONFIGLOCKED');
  assert.match(result.error, /delete/);
  assert.equal(fs.existsSync(lock), true);
});

test('#495 writing a revocation marker never overwrites an unrelated file', () => {
  const configDir = fs.mkdtempSync(path.join(ROOT, 'marker-clash-'));
  const other = path.join(configDir, 'remote-revocation');
  fs.writeFileSync(other, '{"theme":"mine"}');
  assert.equal(saveConfigSafe({ remoteControlEnabled: false }, { configDir }).ok, false);
  assert.equal(fs.readFileSync(other, 'utf8'), '{"theme":"mine"}');
});

test('#495 a lock stays owned when removing its draft file fails', (t) => {
  const configDir = fs.mkdtempSync(path.join(ROOT, 'draft-'));
  const rm = fs.rmSync;
  t.mock.method(fs, 'rmSync', (file, ...args) => {
    if (String(file).endsWith('.tmp') && String(file).includes('.lock.')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    return rm(file, ...args);
  });
  assert.equal(saveConfigSafe({ theme: 'copper-slate' }, { configDir }).ok, true);
});

test('#495 replay skips a key batch that contains Escape', async () => {
  const sent = [];
  const result = await replayTape(
    { events: [{ seq: 1, type: 'keys', payload: { keys: ['escape', 'escape'] } }] },
    { call: async (method) => sent.push(method) }
  );
  assert.deepEqual(sent, []);
  assert.equal(result.skipped, 1);
});

test('#1338 a pre-aborted HTTP watch resolves without opening a request', async (t) => {
  resetConfig();
  const request = t.mock.method(http, 'request', () => assert.fail('unexpected request'));
  const target = { transport: 'http', url: 'http://127.0.0.1' };
  await watchRemoteEvents(target, () => {}, { signal: AbortSignal.abort() });
  assert.equal(request.mock.callCount(), 0);
});

for (const transport of ['http', 'ipc']) {
  test('#1338 ' + transport + ' watch stops within a chunk when the first event cancels it', async (t) => {
    resetConfig();
    const controller = new AbortController();
    const events = '{"seq":1}\n{"seq":2}\n';
    const seen = [];
    const onEvent = (event) => {
      seen.push(event.seq);
      controller.abort();
    };
    if (transport === 'http') {
      t.mock.method(http, 'request', (_url, _opts, respond) => {
        const req = new PassThrough();
        req.once('finish', () => {
          const res = new PassThrough();
          respond(res);
          res.end(events);
        });
        return req;
      });
      await watchRemoteEvents({ transport, url: 'http://127.0.0.1' }, onEvent, { signal: controller.signal });
    } else {
      const target = { transport, ipcEndpoint: '\\\\.\\pipe\\hm-remote-4242-abc123' };
      await watchRemoteEvents(target, onEvent, {
        signal: controller.signal,
        isWin: true,
        verifyPipeServer: async () => {},
        connect: () => {
          const socket = new PassThrough();
          queueMicrotask(() => socket.end('{"id":"sub","ok":true}\n' + events));
          return socket;
        },
      });
    }
    assert.deepEqual(seen, [1]);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });
}

test('#495 an open watch ends when this machine switches remote control off', async () => {
  resetConfig();
  const server = http.createServer((req, res) => res.writeHead(200).write('\n'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const controller = new AbortController();
  const giveUp = setTimeout(() => controller.abort(), 6000);
  try {
    const target = { transport: 'http', url: `http://127.0.0.1:${server.address().port}`, token: 't' };
    const watch = watchRemoteEvents(target, () => {}, { signal: controller.signal });
    setTimeout(() => saveConfigSafe({ remoteControlEnabled: false }), 20);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    await assert.rejects(watch, { code: 'REMOTE_DISABLED', exitCode: 2 });
    assert.equal(controller.signal.aborted, false);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  } finally {
    clearTimeout(giveUp);
    server.closeAllConnections();
    server.close();
    resetConfig();
  }
});

test('#495 an unreadable revocation marker is never replaced', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const configDir = fs.mkdtempSync(path.join(ROOT, 'marker-unreadable-'));
  const other = path.join(configDir, 'remote-revocation');
  fs.writeFileSync(other, 'someone else', { mode: 0o000 });
  assert.equal(saveConfigSafe({ remoteControlEnabled: false }, { configDir }).ok, false);
  fs.chmodSync(other, 0o600);
  assert.equal(fs.readFileSync(other, 'utf8'), 'someone else');
});

test('#495 a lock without this host scope is never reclaimed', () => {
  const configDir = fs.mkdtempSync(path.join(ROOT, 'unscoped-lock-'));
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(path.join(configDir, 'config.json.lock'), String(dead));
  assert.equal(saveConfigSafe({ theme: 'copper-slate' }, { configDir }).code, 'ECONFIGLOCKED');
});

test('#495 a switch-off during connection retries stops the request', async () => {
  resetConfig();
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  try {
    const call = callRemote({ transport: 'http', url: `http://127.0.0.1:${port}`, token: 't' }, 'ping');
    saveConfigSafe({ remoteControlEnabled: false });
    await assert.rejects(call, { code: 'REMOTE_DISABLED' });
  } finally {
    resetConfig();
  }
});

test('#495 the server itself ends open subscriptions and waits on switch-off', async () => {
  resetConfig();
  try {
    await withServer({}, async (srv) => {
      const sub = net.createConnection(srv.ipcEndpoint);
      const ended = new Promise((resolve) => sub.once('close', resolve));
      await new Promise((resolve) => {
        sub.once('data', resolve);
        sub.write(`${JSON.stringify({ id: 1, token: srv.token, method: 'subscribe' })}\n`);
      });
      const waiting = callRemote(
        { transport: 'ipc', ipcEndpoint: srv.ipcEndpoint, token: srv.token },
        'wait',
        { text: 'never shown', timeoutMs: 20_000 },
        { timeoutMs: 25_000 }
      ).then((res) => assert.equal(res.matched, false), () => {});
      saveConfigSafe({ remoteControlEnabled: false });
      await Promise.all([ended, waiting]);
      assert.equal(fs.existsSync(srv.sessionFile), false);
    });
  } finally {
    resetConfig();
  }
});

test('#495 a FIFO config.json fails a save instead of blocking under the writer lock', { skip: process.platform === 'win32' }, () => {
  resetConfig();
  assert.equal(spawnSync('mkfifo', [CONFIG_FILE]).status, 0);
  try {
    const url = new URL('../../src/config.js', import.meta.url).href;
    const res = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `import { saveConfigSafe } from '${url}'; console.log(saveConfigSafe({ density: 'compact' }).ok);`],
      { encoding: 'utf8', timeout: 10_000 }
    );
    assert.equal(res.stdout.trim(), 'false', res.stderr);
  } finally {
    resetConfig();
  }
});

test('#495 a symlink at the revocation marker path is refused, dangling or not', { skip: process.platform === 'win32' }, () => {
  resetConfig();
  const marker = path.join(CONFIG_DIR, 'remote-revocation');
  const target = path.join(ROOT, 'marker-target');
  fs.rmSync(marker, { force: true });
  fs.symlinkSync(target, marker);
  try {
    assert.equal(policy.readRemoteControlConfig().unreadable, true);
    assert.equal(saveConfigSafe({ remoteControlEnabled: false }).ok, false);
    assert.equal(fs.lstatSync(marker).isSymbolicLink(), true);
    assert.equal(fs.existsSync(target), false);
  } finally {
    fs.rmSync(marker, { force: true });
    resetConfig();
  }
});

test('#495 on Windows --session honours cacheDir like PID discovery does', () => {
  const cacheDir = fs.mkdtempSync(path.join(ROOT, 'alt-cache-'));
  const dir = path.join(cacheDir, 'remote');
  fs.mkdirSync(dir);
  const sessionFile = path.join(dir, 'session-1.json');
  fs.writeFileSync(sessionFile, JSON.stringify({ pid: 1, token: 't', httpUrl: 'http://127.0.0.1:1' }), { mode: 0o600 });
  assert.equal(resolveRemoteTarget({ sessionFile, cacheDir, isWin: true, env: {} }).token, 't');
});

test('#495 a sandbox session cannot be started while the user switch is off', async () => {
  const { runSandboxForeground, spawnSandboxProcess } = await import('../../src/remote/sandbox.js');
  saveConfigSafe({ remoteControlEnabled: false });
  try {
    await assert.rejects(runSandboxForeground({}), { code: 'REMOTE_DISABLED' });
    await assert.rejects(spawnSandboxProcess({}), { code: 'REMOTE_DISABLED' });
  } finally {
    resetConfig();
  }
});

test('#495 sanitizeRemoteScreenOutput and screen CLI strip C1 controls, 8-bit OSC/CSI, and stray ESC in text, --ansi, --json, and --geometry', async () => {
  const { sanitizeRemoteScreenOutput } = await import('../../src/cli/remote.js');
  const hostile =
    'ok\x1b[32mgreen\x1b[0m\u009b31mred\u009d0;pwned\u009c\x1b]52;c;ZGF0YQ==\x07\x1bP1$r\x1b\\\u0080\u0090dcs\u009c\u009fapc\u009c\x1b[2J\x1b[unterminated ─';

  const plain = sanitizeRemoteScreenOutput(hostile, false);
  assert.doesNotMatch(plain, /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|pwned|ZGF0YQ|dcs|apc/);
  assert.ok(plain.includes('okgreenred'), plain);
  assert.ok(plain.includes('─'), 'box-drawing Unicode is preserved');

  const ansi = sanitizeRemoteScreenOutput(hostile, true);
  assert.ok(ansi.includes('\x1b[32mgreen\x1b[0m'), 'valid SGR colors are preserved in --ansi mode');
  assert.doesNotMatch(ansi, /[\x80-\x9f\x07]|pwned|ZGF0YQ|dcs|apc|\x1b\[2J|\x1b\[unterminated/);
  assert.ok(ansi.includes('─'));

  const { spawn } = await import('node:child_process');
  const runCli = (args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [BIN_PATH, ...args], {
        env: { ...process.env, NO_COLOR: '1' },
        timeout: 20_000,
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, out, err }));
    });

  const frame = `\x1b[36m┌─┐\x1b[0m\u009d0;pwned\u009c\u009b31m\u0085\n│a│\x1b]0;title\x07\n└─┘`;
  await withServer(
    { sessionDir: protocol.getRemoteSessionDir() },
    async (srv) => {
      const ansiRes = await runCli(['remote', '--session', srv.sessionFile, 'screen', '--ansi']);
      assert.equal(ansiRes.code, 0, ansiRes.err);
      assert.ok(ansiRes.out.includes('\x1b[36m┌─┐\x1b[0m'), ansiRes.out);
      assert.doesNotMatch(ansiRes.out, /[\x80-\x9f\x07]|pwned|title/);

      const jsonRes = await runCli(['remote', '--session', srv.sessionFile, 'screen', '--json']);
      assert.equal(jsonRes.code, 0, jsonRes.err);
      const parsed = JSON.parse(jsonRes.out);
      assert.doesNotMatch(parsed.text, /[\x1b\x80-\x9f\x07]|pwned|title/);
      assert.ok(parsed.text.includes('┌─┐'));

      const ansiJsonRes = await runCli(['remote', '--session', srv.sessionFile, 'screen', '--ansi', '--json']);
      assert.equal(ansiJsonRes.code, 0, ansiJsonRes.err);
      const parsedAnsi = JSON.parse(ansiJsonRes.out);
      assert.ok(parsedAnsi.text.includes('\x1b[36m┌─┐\x1b[0m'));
      assert.doesNotMatch(parsedAnsi.text, /[\x80-\x9f\x07]|pwned|title/);

      const geomRes = await runCli(['remote', '--session', srv.sessionFile, 'screen', '--geometry', '--json']);
      assert.equal(geomRes.code, 0, geomRes.err);
      assert.doesNotMatch(geomRes.out, /[\x1b\x80-\x9f\x07]|pwned|title/);
    },
    fakeBridge({ getLastFrame: () => frame, getDims: () => ({ cols: 40, rows: 10 }) })
  );
});

test('#495 loopback HTTP client bypasses HTTP_PROXY even under NODE_USE_ENV_PROXY=1', async () => {
  let proxyHits = 0;
  const trapProxy = http.createServer((req, res) => {
    proxyHits++;
    res.writeHead(502);
    res.end('proxy trap');
  });
  await new Promise((r) => trapProxy.listen(0, '127.0.0.1', r));
  const proxyPort = trapProxy.address().port;
  const { spawn } = await import('node:child_process');
  try {
    await withServer({ http: true, ipc: false }, async (srv) => {
      const res = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BIN_PATH, 'remote', '--url', srv.httpUrl, 'ping'], {
          env: {
            ...process.env,
            HM_REMOTE_TOKEN: srv.token,
            NODE_USE_ENV_PROXY: '1',
            HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
            http_proxy: `http://127.0.0.1:${proxyPort}`,
            NO_PROXY: '',
            no_proxy: '',
          },
          timeout: 20_000,
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, out, err }));
      });
      assert.equal(res.code, 0, res.err);
      assert.match(res.out, /pong/i);
      assert.equal(proxyHits, 0, 'loopback request must never hit HTTP_PROXY');
    });
  } finally {
    trapProxy.close();
  }
});

test('#495 server connection guard drops non-private source IPs in insecure LAN mode and enforces per-IP cap', async () => {
  const { acceptHttpConnection, REMOTE_SERVER_LIMITS } = await import('../../src/remote/server.js');
  const makeSock = (remoteAddress) => {
    const sock = new EventEmitter();
    sock.remoteAddress = remoteAddress;
    sock.destroyed = false;
    sock.destroy = () => {
      sock.destroyed = true;
    };
    return sock;
  };
  const perIp = new Map();
  const activeSockets = new Set();

  for (const publicIp of ['8.8.8.8', '2001:db8::1', '::ffff:1.1.1.1']) {
    const s = makeSock(publicIp);
    assert.equal(acceptHttpConnection(s, { insecureLan: true, perIp, activeSockets }), false, publicIp);
    assert.equal(s.destroyed, true, publicIp);
    assert.equal(activeSockets.has(s), false);
  }

  const kept = [];
  for (let i = 0; i < REMOTE_SERVER_LIMITS.maxConnectionsPerIp; i++) {
    const s = makeSock('192.168.1.42');
    assert.equal(acceptHttpConnection(s, { insecureLan: true, perIp, activeSockets }), true);
    assert.equal(s.destroyed, false);
    kept.push(s);
  }
  const overflow = makeSock('192.168.1.42');
  assert.equal(acceptHttpConnection(overflow, { insecureLan: true, perIp, activeSockets }), false);
  assert.equal(overflow.destroyed, true);

  kept[0].emit('close');
  const afterClose = makeSock('192.168.1.42');
  assert.equal(acceptHttpConnection(afterClose, { insecureLan: true, perIp, activeSockets }), true);
});

test('#495 Preferences exposes Remote Control toggle row in Advanced category', async () => {
  const { createSettingsModalState, getSettingsRows } = await import('../../src/tui/settings.js');
  const smOn = createSettingsModalState({ ...DEFAULT_CONFIG, remoteControlEnabled: true });
  const rowOn = getSettingsRows(smOn, 'default').find((r) => r.key === 'remoteControlEnabled');
  assert.ok(rowOn, 'remoteControlEnabled row exists in Preferences');
  assert.equal(rowOn.categoryId, 'advanced');
  assert.equal(rowOn.kind, 'boolean');
  assert.equal(rowOn.value, true);
  assert.equal(rowOn.displayValue, 'ON');

  const smOff = createSettingsModalState({ ...DEFAULT_CONFIG, remoteControlEnabled: false });
  const rowOff = getSettingsRows(smOff, 'default').find((r) => r.key === 'remoteControlEnabled');
  assert.equal(rowOff.value, false);
  assert.equal(rowOff.displayValue, 'OFF');
  assert.equal(rowOff.modified, true);
});

test('#484 a bridge that counts denials without a detail hook still reports the block', async () => {
  let denials = 0;
  const bridge = fakeBridge({
    injectInput: async () => {
      denials++;
    },
    getDenialCount: () => denials,
  });
  await withServer(
    {},
    async (srv) => {
      const res = await callRemote({ transport: 'ipc', ipcEndpoint: srv.ipcEndpoint, token: srv.token }, 'keys', { keys: ['down'] });
      assert.equal(denials, 1);
      assert.deepEqual(res.blocked, {});
    },
    bridge
  );
});

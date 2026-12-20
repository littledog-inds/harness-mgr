// #586: Windows named-pipe identity checks must obey --timeout and AbortSignal, give the
// connect/RPC phase only the remaining budget, end event subscriptions promptly on abort, and
// never open the pipe or send a bearer token once the probe is abandoned.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { rmTemp } from './helpers/rm-temp.js';

const IS_WIN = process.platform === 'win32';
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-586-')));
const CONFIG_DIR = path.join(ROOT, 'config');
const CACHE_DIR = path.join(ROOT, 'cache');
for (const d of [CONFIG_DIR, CACHE_DIR]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, { HM_CONFIG_DIR: CONFIG_DIR, HM_CACHE_DIR: CACHE_DIR, XDG_CONFIG_HOME: ROOT, LOCALAPPDATA: ROOT });
for (const k of ['HM_NO_REMOTE', 'HM_REMOTE_CONTROL', 'HM_REMOTE_URL', 'HM_REMOTE_TOKEN']) delete process.env[k];
after(() => {
  try {
    rmTemp(ROOT);
  } catch {
    // Best-effort temp cleanup.
  }
});

const win = await import('../src/remote/win-security.js');
const { callRemote, watchRemoteEvents } = await import('../src/remote/client.js');

const SELF = 'S-1-5-21-1000-2000-3000-1001';
const ROOT_DIR = 'C:\\Windows';
const ENDPOINT = '\\\\.\\pipe\\hm-remote-4242-abc123';
const SECRET_TOKEN = 'tok-586-' + 'z'.repeat(32);
const TARGET = { transport: 'ipc', ipcEndpoint: ENDPOINT, token: SECRET_TOKEN, session: { pid: 4242 } };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isAbortError = (err) =>
  err?.name === 'AbortError' && err?.code === 'ABORT_ERR' && err?.exitCode === 130 && /Operation cancelled/.test(err?.message || '');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Fake long-lived PowerShell helper spawn: `answer(name, child)` returns a line or null to stay silent. */
function fakeHelperSpawn(answer) {
  const children = [];
  const fn = (exe, args, options) => {
    const child = Object.assign(new EventEmitter(), {
      exe,
      args,
      options,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      refs: [],
      killed: false,
      kill() {
        this.killed = true;
      },
      ref() {
        this.refs.push('ref');
      },
      unref() {
        this.refs.push('unref');
      },
    });
    child.names = [];
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', (d) => {
      for (const name of String(d).split('\n').filter(Boolean)) {
        child.names.push(name);
        const line = answer(name, child);
        if (line !== null) child.stdout.write(`${line}\r\n`);
      }
    });
    children.push(child);
    return child;
  };
  fn.children = children;
  return fn;
}

/** Injected `connect` seam that records every connection attempt, written bytes, and destroy calls. */
function makeConnectRecorder({ onWrite = null } = {}) {
  const attempts = [];
  const written = [];
  let destroyed = 0;
  const connect = (endpoint) => {
    attempts.push(endpoint);
    const sock = Object.assign(new EventEmitter(), {
      encoding: null,
      destroyed: false,
      setEncoding(enc) {
        this.encoding = enc;
      },
      write(data) {
        const text = String(data);
        written.push(text);
        if (onWrite) onWrite(text, sock);
        return true;
      },
      destroy() {
        if (!this.destroyed) {
          this.destroyed = true;
          destroyed += 1;
          queueMicrotask(() => this.emit('close'));
        }
      },
    });
    queueMicrotask(() => {
      if (!sock.destroyed) sock.emit('connect');
    });
    return sock;
  };
  return {
    connect,
    attempts,
    written,
    get destroyed() {
      return destroyed;
    },
  };
}

test('#586 stalled identity probe rejects callRemote at about timeoutMs instead of waiting 30s', async () => {
  // 1) Custom verifyPipeServer seam that ignores options and never answers (repro with default 30s helper).
  const silent = fakeHelperSpawn(() => null);
  const helper = win.createPipeIdentityHelper({ spawn: silent, resolveSystemRoot: () => ROOT_DIR });
  const recorder = makeConnectRecorder();
  try {
    const t0 = Date.now();
    await assert.rejects(
      callRemote(TARGET, 'ping', {}, {
        isWin: true,
        timeoutMs: 250,
        connect: recorder.connect,
        verifyPipeServer: (ep, pid) => win.verifyWindowsPipeServerIdentity(ep, pid, { helper }),
      }),
      /Remote IPC request "ping" timed out after 250ms/
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 200 && elapsed < 2000, `expected timeout near 250ms, got ${elapsed}ms`);
    assert.equal(recorder.attempts.length, 0, 'must not connect when probe times out');
    assert.equal(recorder.written.length, 0, 'must not write token when probe times out');
  } finally {
    helper.close();
  }

  // 2) Forwarding verifyOpts into verifyWindowsPipeServerIdentity also unrefs the abandoned helper immediately.
  const silent2 = fakeHelperSpawn(() => null);
  const helper2 = win.createPipeIdentityHelper({ spawn: silent2, resolveSystemRoot: () => ROOT_DIR });
  try {
    const t0 = Date.now();
    await assert.rejects(
      callRemote(TARGET, 'info', {}, {
        isWin: true,
        timeoutMs: 250,
        connect: recorder.connect,
        verifyPipeServer: (ep, pid, verifyOpts) => win.verifyWindowsPipeServerIdentity(ep, pid, { helper: helper2, ...verifyOpts }),
      }),
      /Remote IPC request "info" timed out after 250ms/
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 200 && elapsed < 2000, `expected timeout near 250ms, got ${elapsed}ms`);
    assert.equal(silent2.children[0].refs.at(-1), 'unref', 'abandoned helper must not keep Node alive for 30s');
  } finally {
    helper2.close();
  }
});

for (const jump of [-1000, 1000]) {
  test(`#1334 IPC deducts probe time despite a ${jump}ms wall clock step`, async t => {
    let elapsed = 0;
    const timers = [];
    t.mock.method(performance, 'now', () => elapsed);
    t.mock.method(Date, 'now', () => 50_000 + (elapsed ? 125 + jump : 0));
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
      timers.push(ms);
      if (timers.length === 2) queueMicrotask(fn);
    });
    const recorder = makeConnectRecorder();
    await assert.rejects(callRemote(TARGET, 'ping', {}, {
      isWin: true,
      timeoutMs: 300,
      verifyPipeServer: async () => { elapsed = 125.25; },
      connect: recorder.connect,
    }), { message: 'Remote IPC request "ping" timed out after 300ms' });
    assert.deepEqual(timers, [300, 175]);
    assert.equal(recorder.destroyed, 1);
  });
}

test('#1334 an expired IPC probe cannot connect after a backward clock step', async t => {
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(Date, 'now', () => 50_000 - elapsed);
  const recorder = makeConnectRecorder();
  await assert.rejects(callRemote(TARGET, 'ping', {}, {
    isWin: true,
    timeoutMs: 200,
    verifyPipeServer: async () => { elapsed = 200; },
    connect: recorder.connect,
  }), { message: 'Remote IPC request "ping" timed out after 200ms' });
  assert.equal(recorder.attempts.length, 0);
});

test('#586 connect phase receives only the remaining budget after a slow probe succeeds', async () => {
  const timeoutMs = 1500;
  const probeDelayMs = 450;
  const recorder = makeConnectRecorder();
  const connectDelays = [];
  let inConnect = false;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn, delay, ...args) => {
    if (inConnect) connectDelays.push(Number(delay));
    return origSetTimeout(fn, delay, ...args);
  });
  try {
    const t0 = Date.now();
    let probeElapsed = 0;
    await assert.rejects(
      callRemote(TARGET, 'ping', {}, {
        isWin: true,
        timeoutMs,
        connect: (endpoint) => {
          inConnect = true;
          queueMicrotask(() => {
            inConnect = false;
          });
          return recorder.connect(endpoint);
        },
        verifyPipeServer: async () => {
          // callRemote checks the remote policy before callIpc starts its deadline.
          // Only time spent inside this probe is guaranteed to count against it.
          const probeStart = performance.now();
          await sleep(probeDelayMs);
          probeElapsed = performance.now() - probeStart;
        },
      }),
      new RegExp(`Remote IPC request "ping" timed out after ${timeoutMs}ms`)
    );
    const elapsed = Date.now() - t0;
    assert.ok(probeElapsed > 0, 'the probe must consume part of the deadline');
    assert.equal(recorder.attempts.length, 1, 'probe succeeded so connect phase ran');
    assert.equal(connectDelays.length, 1, 'connect phase should arm one remaining-budget timer');
    // A fresh timeoutMs connect timer after a slow probe would pass timeoutMs; remaining-budget enforcement deducts probeElapsed.
    assert.ok(
      connectDelays[0] > 0 && connectDelays[0] <= Math.ceil(timeoutMs - probeElapsed),
      `connect timer should receive at most ${Math.ceil(timeoutMs - probeElapsed)}ms, got ${connectDelays[0]}ms`
    );
    assert.ok(
      elapsed >= timeoutMs - 50 && elapsed < 5000,
      `total duration should honor ${timeoutMs}ms budget without hanging, got ${elapsed}ms`
    );
    assert.equal(recorder.destroyed, 1, 'socket must be destroyed when remaining budget expires');
    assert.ok(recorder.written[0].includes(SECRET_TOKEN), 'sanity check: connect seam observes the token when probe passes');
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test('#586 abort during the identity probe rejects callRemote immediately with the cancel error', async () => {
  const silent = fakeHelperSpawn(() => null);
  const helper = win.createPipeIdentityHelper({ spawn: silent, resolveSystemRoot: () => ROOT_DIR });
  const recorder = makeConnectRecorder();
  try {
    // Already aborted: neither probe nor connect runs.
    let probeCalled = false;
    await assert.rejects(
      callRemote(TARGET, 'ping', {}, {
        isWin: true,
        timeoutMs: 10_000,
        signal: AbortSignal.abort(),
        connect: recorder.connect,
        verifyPipeServer: () => {
          probeCalled = true;
          return new Promise(() => {});
        },
      }),
      isAbortError
    );
    assert.equal(probeCalled, false);
    assert.equal(recorder.attempts.length, 0);

    // Aborted while the probe is stalled in the 30s helper.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const t0 = Date.now();
    await assert.rejects(
      callRemote(TARGET, 'ping', {}, {
        isWin: true,
        timeoutMs: 10_000,
        signal: ac.signal,
        connect: recorder.connect,
        verifyPipeServer: (ep, pid, verifyOpts) => win.verifyWindowsPipeServerIdentity(ep, pid, { helper, ...verifyOpts }),
      }),
      isAbortError
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `abort should reject promptly, got ${elapsed}ms`);
    assert.equal(recorder.attempts.length, 0);
    assert.equal(recorder.written.length, 0);
    assert.equal(silent.children[0].refs.at(-1), 'unref');
  } finally {
    helper.close();
  }
});

test('#586 abort during the identity probe ends subscribeRemoteEvents promptly and resolves', async () => {
  const silent = fakeHelperSpawn(() => null);
  const helper = win.createPipeIdentityHelper({ spawn: silent, resolveSystemRoot: () => ROOT_DIR });
  const recorder = makeConnectRecorder();
  try {
    // Already aborted: resolves immediately without probing or connecting.
    let probeCalled = false;
    await watchRemoteEvents(TARGET, () => {}, {
      isWin: true,
      signal: AbortSignal.abort(),
      connect: recorder.connect,
      verifyPipeServer: () => {
        probeCalled = true;
        return new Promise(() => {});
      },
    });
    assert.equal(probeCalled, false);
    assert.equal(recorder.attempts.length, 0);

    // Aborted mid-probe: resolves (does not reject) promptly.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const t0 = Date.now();
    await watchRemoteEvents(TARGET, () => {}, {
      isWin: true,
      signal: ac.signal,
      connect: recorder.connect,
      verifyPipeServer: (ep, pid, verifyOpts) => win.verifyWindowsPipeServerIdentity(ep, pid, { helper, ...verifyOpts }),
    });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `watchRemoteEvents should resolve promptly on abort, got ${elapsed}ms`);
    assert.equal(recorder.attempts.length, 0);
    assert.equal(recorder.written.length, 0);
    assert.equal(silent.children[0].refs.at(-1), 'unref');

    // A probe error before abort still rejects as before.
    const ac2 = new AbortController();
    await assert.rejects(
      watchRemoteEvents(TARGET, () => {}, {
        isWin: true,
        signal: ac2.signal,
        connect: recorder.connect,
        verifyPipeServer: async () => {
          throw new Error('pipe squatted');
        },
      }),
      /pipe squatted/
    );
    assert.equal(recorder.attempts.length, 0);
  } finally {
    helper.close();
  }
});

test('#586 no token is sent when an abandoned probe resolves or rejects later', async () => {
  // 1) callRemote times out, then the stalled probe resolves (and another rejects) afterwards.
  {
    const gate = deferred();
    const recorder = makeConnectRecorder();
    await assert.rejects(
      callRemote(TARGET, 'ping', {}, {
        isWin: true,
        timeoutMs: 220,
        connect: recorder.connect,
        verifyPipeServer: () => gate.promise,
      }),
      /timed out after 220ms/
    );
    gate.resolve({ serverPid: 4242 });
    await sleep(30);
    assert.equal(recorder.attempts.length, 0, 'late probe resolution after timeout must never connect');
    assert.equal(recorder.written.length, 0, 'late probe resolution after timeout must never send token');
  }

  // 2) callRemote aborts, then the stalled probe resolves later.
  {
    const gate = deferred();
    const recorder = makeConnectRecorder();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);
    await assert.rejects(
      callRemote(TARGET, 'ping', {}, {
        isWin: true,
        timeoutMs: 10_000,
        signal: ac.signal,
        connect: recorder.connect,
        verifyPipeServer: () => gate.promise,
      }),
      isAbortError
    );
    gate.resolve({ serverPid: 4242 });
    await sleep(30);
    assert.equal(recorder.attempts.length, 0, 'late probe resolution after abort must never connect');
    assert.equal(recorder.written.length, 0, 'late probe resolution after abort must never send token');
  }

  // 3) watchRemoteEvents aborts, then the stalled probe resolves later.
  {
    const gate = deferred();
    const recorder = makeConnectRecorder();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);
    await watchRemoteEvents(TARGET, () => {}, {
      isWin: true,
      signal: ac.signal,
      connect: recorder.connect,
      verifyPipeServer: () => gate.promise,
    });
    gate.resolve({ serverPid: 4242 });
    await sleep(30);
    assert.equal(recorder.attempts.length, 0, 'late probe resolution after event abort must never connect');
    assert.equal(recorder.written.length, 0, 'late probe resolution after event abort must never send token');
  }

  // 4) Late probe rejection after abandonment causes no unhandled rejection.
  {
    const gate = deferred();
    const recorder = makeConnectRecorder();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(
      callRemote(TARGET, 'ping', {}, {
        isWin: true,
        timeoutMs: 10_000,
        signal: ac.signal,
        connect: recorder.connect,
        verifyPipeServer: () => gate.promise,
      }),
      isAbortError
    );
    gate.reject(new Error('late helper failure'));
    await sleep(30);
    assert.equal(recorder.attempts.length, 0);
  }
});

test('#586 pipe identity helper keeps FIFO framing on abandoned probes and preserves the helper backstop cap', async () => {
  // 1) Abandoned probe #1 stays in FIFO order so probe #2 gets probe #2's answer, not probe #1's.
  const spawnFn = fakeHelperSpawn(() => null);
  const helper = win.createPipeIdentityHelper({ spawn: spawnFn, resolveSystemRoot: () => ROOT_DIR, timeoutMs: 5000 });
  try {
    const ac1 = new AbortController();
    const p1 = win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-1111-a', 1111, { helper, signal: ac1.signal });
    const p2 = win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-2222-b', 2222, { helper });
    ac1.abort();
    await assert.rejects(p1, isAbortError);
    // Helper still has active p2, so it remains alive and answers in FIFO order.
    const [child] = spawnFn.children;
    assert.equal(child.killed, false);
    child.stdout.write(`ok\t1111\t${SELF}\t${SELF}\r\n`);
    child.stdout.write(`ok\t2222\t${SELF}\t${SELF}\r\n`);
    assert.deepEqual(await p2, { serverPid: 2222 });
    assert.equal(child.refs.at(-1), 'unref');
  } finally {
    helper.close();
  }

  // 2) The helper timeout cap remains armed as a backstop and kills a truly hung helper.
  const hungSpawn = fakeHelperSpawn(() => null);
  const backstopHelper = win.createPipeIdentityHelper({ spawn: hungSpawn, resolveSystemRoot: () => ROOT_DIR, timeoutMs: 120 });
  try {
    const ac = new AbortController();
    const p = win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-3333-a', 3333, { helper: backstopHelper, signal: ac.signal });
    ac.abort();
    await assert.rejects(p, isAbortError);
    assert.equal(hungSpawn.children[0].killed, false, 'abort does not kill the helper immediately');
    for (let i = 0; i < 40 && !hungSpawn.children[0].killed; i += 1) await sleep(25);
    assert.equal(hungSpawn.children[0].killed, true, 'the helper timeout cap still kills a hung helper as a backstop');
  } finally {
    backstopHelper.close();
  }

  // 3) Already-aborted signal never spawns a helper process.
  const never = fakeHelperSpawn(() => null);
  const hNever = win.createPipeIdentityHelper({ spawn: never, resolveSystemRoot: () => ROOT_DIR });
  await assert.rejects(
    win.verifyWindowsPipeServerIdentity(ENDPOINT, 4242, { helper: hNever, signal: AbortSignal.abort() }),
    isAbortError
  );
  assert.equal(never.children.length, 0);
});

test('#586 real Windows: abandoned pipe probe never connects or sends the token to a live named pipe', { skip: !IS_WIN }, async () => {
  const endpoint = `\\\\.\\pipe\\hm-remote-${process.pid}-t586${crypto.randomBytes(3).toString('hex')}`;
  let connections = 0;
  let received = '';
  const server = net.createServer((sock) => {
    connections += 1;
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      received += chunk;
    });
  });
  await new Promise((r) => server.listen(endpoint, r));
  const target = { transport: 'ipc', ipcEndpoint: endpoint, token: SECRET_TOKEN, session: { pid: process.pid } };
  try {
    const g1 = deferred();
    await assert.rejects(
      callRemote(target, 'ping', {}, { timeoutMs: 220, verifyPipeServer: () => g1.promise }),
      /timed out after 220ms/
    );
    g1.resolve({ serverPid: process.pid });

    const g2 = deferred();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 40);
    await watchRemoteEvents(target, () => {}, { signal: ac.signal, verifyPipeServer: () => g2.promise });
    g2.resolve({ serverPid: process.pid });

    await sleep(60);
    assert.equal(connections, 0);
    assert.equal(received, '');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

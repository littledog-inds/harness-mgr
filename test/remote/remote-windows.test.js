import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import test, { describe, after } from 'node:test';
import { isolateProcessEnv } from '../helpers/sandbox.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const __envIso = isolateProcessEnv(after, { prefix: "hm-remote-win-", extraEnv: {}, deleteKeys: ["HM_NO_REMOTE", "HM_REMOTE_CONTROL", "HM_REMOTE_URL", "HM_REMOTE_TOKEN"] });

const win = await import('../../src/remote/win-security.js');
const { resolveRemoteTarget, callRemote, watchRemoteEvents } = await import('../../src/remote/client.js');
const { cmdRemote } = await import('../../src/cli/remote.js');
const { CliError, formatCliError, renderCliError } = await import('../../src/cli/shared.js');
const protocol = await import('../../src/remote/protocol.js');

describe('remote-win-ownership-hint-587', () => {
// #587: Windows ownership refusals and identity-check failures keep the HM_CACHE_DIR / --url recovery
// hint through cmdRemote and CLI error rendering, while other target errors keep the generic hint.

const ROOT = __envIso.root;
const SELF = 'S-1-5-21-1000-2000-3000-1001';
const OTHER = 'S-1-5-21-1000-2000-3000-1002';
const ROOT_DIR = 'C:\\Windows';
const GENERIC_TARGET_HINT =
  "Run 'hm remote sessions' to list active local sessions, 'hm remote spawn' to start one, or pass '--url https://<host>:<port>' with HM_REMOTE_TOKEN.";

function fakeSpawn({ ownerFor = () => SELF, status = 0, stderr = 'probe failed\nsecond line' } = {}) {
  return (_exe, _args, options) => {
    if (status !== 0) return { status, stdout: '', stderr };
    const paths = (options.env.HM_OWNER_CHECK_PATHS || '').split('\n').filter(Boolean);
    const lines = [`self=${SELF}`, ...paths.map((p, i) => `owner${i}=${ownerFor(p)}`)];
    return { status: 0, stdout: lines.join('\r\n') + '\r\n', stderr: '' };
  };
}

function winOps(spawnFn, extra = {}) {
  return { spawnSync: spawnFn, resolveSystemRoot: () => ROOT_DIR, realpath: null, ...extra };
}

function fakeHelperSpawn(answer) {
  return () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill() {},
      ref() {},
      unref() {},
    });
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', (d) => {
      for (const name of String(d).split('\n').filter(Boolean)) {
        const line = answer(name, child);
        if (line !== null) child.stdout.write(`${line}\r\n`);
      }
    });
    return child;
  };
}

function makeCtx(positional, overrides = {}) {
  return {
    flags: new Set(),
    positional,
    jsonMode: false,
    signal: null,
    ...overrides,
  };
}

test('#587 win-security sets the HM_CACHE_DIR / --url recovery hint on owner-chain and identity-check errors', async () => {
  const hint = win.WINDOWS_REMOTE_RECOVERY_HINT;
  assert.match(hint, /HM_CACHE_DIR/);
  assert.match(hint, /--url/);

  const planted = fakeSpawn({ ownerFor: (p) => (p === 'C:\\Profiles' ? OTHER : SELF) });
  assert.throws(
    () => win.assertWindowsOwnerChain('C:\\Profiles\\me\\remote', winOps(planted)),
    (err) => /"C:\\Profiles" is owned by another user/.test(err.message) && err.hint === hint
  );

  const unreadable = fakeSpawn({ ownerFor: (p) => (p === 'C:\\Profiles' ? '?' : SELF) });
  assert.throws(
    () => win.assertWindowsOwnerChain('C:\\Profiles\\me\\remote', winOps(unreadable)),
    (err) => /Cannot read the owner of "C:\\Profiles"/.test(err.message) && err.hint === hint
  );

  const noSelf = () => ({ status: 0, stdout: 'owner0=S-1-5-18\n', stderr: '' });
  assert.throws(
    () => win.assertWindowsOwnerChain('C:\\x', winOps(noSelf)),
    (err) => /current Windows user/.test(err.message) && err.hint === hint
  );

  assert.throws(
    () => win.assertWindowsOwnerChain('C:\\x\ny', winOps(fakeSpawn())),
    (err) => /line break/.test(err.message) && err.hint === hint
  );

  assert.throws(
    () => win.resolveTrustedSystem32Exe('icacls.exe', { resolveSystemRoot: () => null }),
    (err) => /system root/.test(err.message) && err.hint === hint
  );

  assert.throws(
    () => win.runTrustedPowerShell('x', { spawnSync: fakeSpawn(), resolveSystemRoot: () => null }),
    (err) => /system root/.test(err.message) && err.hint === hint
  );

  assert.throws(
    () => win.runTrustedPowerShell('x', { spawnSync: fakeSpawn({ status: 1 }), resolveSystemRoot: () => ROOT_DIR }),
    (err) => err.message.endsWith('Windows identity check failed: probe failed') && err.hint === hint
  );

  const hErr = win.createPipeIdentityHelper({ spawn: fakeHelperSpawn(() => 'err\tConstrained Language Mode'), resolveSystemRoot: () => ROOT_DIR });
  await assert.rejects(
    win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-a', 4242, { helper: hErr }),
    (err) => /Windows identity check failed: Constrained Language Mode/.test(err.message) && err.hint === hint
  );
  hErr.close();

  const hTimeout = win.createPipeIdentityHelper({ spawn: fakeHelperSpawn(() => null), resolveSystemRoot: () => ROOT_DIR, timeoutMs: 25 });
  await assert.rejects(
    win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-a', 4242, { helper: hTimeout }),
    (err) => /Windows identity check failed: timed out/.test(err.message) && err.hint === hint
  );
  hTimeout.close();

  const hExit = win.createPipeIdentityHelper({
    spawn: fakeHelperSpawn((_name, child) => {
      child.stderr.write('#< CLIXML\r\nDefinePInvokeMethod blocked\r\n');
      setImmediate(() => child.emit('exit', 1));
      return null;
    }),
    resolveSystemRoot: () => ROOT_DIR,
  });
  await assert.rejects(
    win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-a', 4242, { helper: hExit }),
    (err) => /Windows identity check failed: DefinePInvokeMethod blocked/.test(err.message) && err.hint === hint
  );

  const hNoRoot = win.createPipeIdentityHelper({ spawn: fakeHelperSpawn(() => null), resolveSystemRoot: () => null });
  await assert.rejects(
    win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-a', 4242, { helper: hNoRoot }),
    (err) => /system root/.test(err.message) && err.hint === hint
  );

  // Pipe-squatter refusals keep no HM_CACHE_DIR hint.
  const hSquatter = win.createPipeIdentityHelper({ spawn: fakeHelperSpawn(() => `ok\t777\t${OTHER}\t${SELF}`), resolveSystemRoot: () => ROOT_DIR });
  await assert.rejects(
    win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-a', 4242, { helper: hSquatter }),
    (err) => /different process/.test(err.message) && err.hint === undefined
  );
  hSquatter.close();
});

test('#587 ownership refusal propagates HM_CACHE_DIR / --url recovery hint through cmdRemote and CLI output', async () => {
  const sessionDir = path.join(ROOT, 'own-refusal-cache', 'remote');
  fs.mkdirSync(sessionDir, { recursive: true });
  const sessionFile = path.join(sessionDir, `session-${process.pid}.json`);
  fs.writeFileSync(
    sessionFile,
    JSON.stringify({ pid: process.pid, token: 'tok-587', ipcEndpoint: `\\\\.\\pipe\\hm-remote-${process.pid}-abc` }),
    { mode: 0o600 }
  );

  const foreignOwner = fakeSpawn({ ownerFor: (p) => (p.endsWith('own-refusal-cache') ? OTHER : SELF) });
  const injectedResolve = (opts) => resolveRemoteTarget({ ...opts, sessionDir, isWin: true, winOps: winOps(foreignOwner) });

  // Explicit --session path
  let explicitErr;
  try {
    await cmdRemote(makeCtx(['ping'], { cliSessionFile: sessionFile }), { resolveRemoteTarget: injectedResolve });
  } catch (err) {
    explicitErr = err;
  }
  assert.ok(explicitErr instanceof CliError);
  assert.equal(explicitErr.code, 'REMOTE_TARGET_ERROR');
  assert.equal(explicitErr.exitCode, 1);
  assert.match(explicitErr.message, /owned by another user/);
  assert.equal(explicitErr.hint, win.WINDOWS_REMOTE_RECOVERY_HINT);
  assert.notEqual(explicitErr.hint, GENERIC_TARGET_HINT);

  const human = formatCliError(explicitErr, { color: false });
  assert.match(human, /Try: Set HM_CACHE_DIR to a directory under your own profile, or connect with --url\./);
  assert.doesNotMatch(human, /hm remote spawn/);

  const parsedJson = JSON.parse(formatCliError(explicitErr, { jsonMode: true }));
  assert.equal(parsedJson.ok, false);
  assert.equal(parsedJson.code, 'REMOTE_TARGET_ERROR');
  assert.equal(parsedJson.hint, win.WINDOWS_REMOTE_RECOVERY_HINT);

  // Auto-discovered local session path when owner cannot be read
  const unreadableOwner = fakeSpawn({ ownerFor: (p) => (p.endsWith('remote') ? '?' : SELF) });
  const injectedAuto = (opts) => resolveRemoteTarget({ ...opts, sessionDir, isWin: true, winOps: winOps(unreadableOwner) });
  let autoErr;
  try {
    await cmdRemote(makeCtx(['info']), { resolveRemoteTarget: injectedAuto });
  } catch (err) {
    autoErr = err;
  }
  assert.ok(autoErr instanceof CliError);
  assert.match(autoErr.message, /Cannot read the owner/);
  assert.equal(autoErr.hint, win.WINDOWS_REMOTE_RECOVERY_HINT);
});

test('#587 identity-check failure during remote commands keeps its hint through to CLI output', async () => {
  const endpoint = '\\\\.\\pipe\\hm-remote-4242-abc';
  const target = { transport: 'ipc', ipcEndpoint: endpoint, token: 'tok-587', session: { pid: 4242 } };
  const failingHelper = win.createPipeIdentityHelper({
    spawn: fakeHelperSpawn(() => 'err\tConstrained Language Mode'),
    resolveSystemRoot: () => ROOT_DIR,
  });
  const verifyPipeServer = (ep, pid) => win.verifyWindowsPipeServerIdentity(ep, pid, { helper: failingHelper });

  try {
    // RPC subcommand (ping)
    let pingErr;
    try {
      await cmdRemote(makeCtx(['ping']), {
        resolveRemoteTarget: () => target,
        callRemote: (t, m, p, o) => callRemote(t, m, p, { ...o, isWin: true, verifyPipeServer }),
      });
    } catch (err) {
      pingErr = err;
    }
    assert.ok(pingErr instanceof CliError);
    assert.equal(pingErr.code, 'REMOTE_ERROR');
    assert.equal(pingErr.exitCode, 1);
    assert.match(pingErr.message, /Windows identity check failed: Constrained Language Mode/);
    assert.equal(pingErr.hint, win.WINDOWS_REMOTE_RECOVERY_HINT);

    let stderrOut = '';
    const exitCode = renderCliError(pingErr, { jsonMode: false }, { color: false, stderr: { write: (s) => (stderrOut += s) } });
    assert.equal(exitCode, 1);
    assert.match(stderrOut, /Windows identity check failed: Constrained Language Mode/);
    assert.match(stderrOut, /Try: Set HM_CACHE_DIR to a directory under your own profile, or connect with --url\./);

    let stdoutOut = '';
    renderCliError(pingErr, { jsonMode: true }, { stdout: { write: (s) => (stdoutOut += s) } });
    const jsonErr = JSON.parse(stdoutOut);
    assert.equal(jsonErr.ok, false);
    assert.equal(jsonErr.code, 'REMOTE_ERROR');
    assert.equal(jsonErr.hint, win.WINDOWS_REMOTE_RECOVERY_HINT);

    // Streaming subcommand (watch)
    let watchErr;
    try {
      await cmdRemote(makeCtx(['watch']), {
        resolveRemoteTarget: () => target,
        watchRemoteEvents: (t, onEv, o) => watchRemoteEvents(t, onEv, { ...o, isWin: true, verifyPipeServer }),
      });
    } catch (err) {
      watchErr = err;
    }
    assert.ok(watchErr instanceof CliError);
    assert.equal(watchErr.code, 'REMOTE_ERROR');
    assert.equal(watchErr.hint, win.WINDOWS_REMOTE_RECOVERY_HINT);

    // Foreground spawn hitting owner-chain refusal
    let spawnErr;
    try {
      await cmdRemote(makeCtx(['spawn'], { flags: new Set(['--foreground']) }), {
        runHeadlessRemoteTui: async () => {
          win.assertWindowsOwnerChain('C:\\Profiles\\me\\remote', winOps(fakeSpawn({ ownerFor: (p) => (p === 'C:\\Profiles' ? OTHER : SELF) })));
        },
      });
    } catch (err) {
      spawnErr = err;
    }
    assert.ok(spawnErr instanceof CliError);
    assert.match(spawnErr.message, /owned by another user/);
    assert.equal(spawnErr.hint, win.WINDOWS_REMOTE_RECOVERY_HINT);
  } finally {
    failingHelper.close();
  }
});

test('#587 other target errors keep the generic hint and non-hinted RPC errors stay clean', async () => {
  const emptyDir = path.join(ROOT, 'empty-cache', 'remote');
  fs.mkdirSync(emptyDir, { recursive: true });
  const emptyResolve = (opts) => resolveRemoteTarget({ ...opts, sessionDir: emptyDir });

  // No active local sessions
  await assert.rejects(
    () => cmdRemote(makeCtx(['ping']), { resolveRemoteTarget: emptyResolve }),
    (err) => err instanceof CliError && err.code === 'REMOTE_TARGET_ERROR' && err.hint === GENERIC_TARGET_HINT
  );

  // Invalid PID
  await assert.rejects(
    () => cmdRemote(makeCtx(['ping'], { cliPid: 'not-a-pid' }), { resolveRemoteTarget: emptyResolve }),
    (err) => err instanceof CliError && err.code === 'REMOTE_TARGET_ERROR' && err.hint === GENERIC_TARGET_HINT
  );

  // Invalid URL
  await assert.rejects(
    () => cmdRemote(makeCtx(['ping'], { cliRemoteUrl: 'ftp://127.0.0.1:45821' }), { resolveRemoteTarget: emptyResolve }),
    (err) => err instanceof CliError && err.code === 'REMOTE_TARGET_ERROR' && err.hint === GENERIC_TARGET_HINT
  );

  // Whitespace-only hint falls back to generic hint
  await assert.rejects(
    () =>
      cmdRemote(makeCtx(['ping']), {
        resolveRemoteTarget: () => {
          throw Object.assign(new Error('No target'), { hint: '   ' });
        },
      }),
    (err) => err instanceof CliError && err.code === 'REMOTE_TARGET_ERROR' && err.hint === GENERIC_TARGET_HINT
  );

  // Plain RPC error without hint has no hint
  await assert.rejects(
    () =>
      cmdRemote(makeCtx(['ping']), {
        resolveRemoteTarget: () => ({ transport: 'http', url: 'https://127.0.0.1:1', token: 'tok' }),
        callRemote: async () => {
          throw new Error('Connection refused');
        },
      }),
    (err) => err instanceof CliError && err.code === 'REMOTE_ERROR' && err.hint === null
  );

  // Hint with terminal escape sequences is sanitized before reaching CliError
  await assert.rejects(
    () =>
      cmdRemote(makeCtx(['ping']), {
        resolveRemoteTarget: () => ({ transport: 'http', url: 'https://127.0.0.1:1', token: 'tok' }),
        callRemote: async () => {
          throw Object.assign(new Error('probe failed'), { hint: '\x1b]0;evil\x07Set HM_CACHE_DIR\nor use --url.' });
        },
      }),
    (err) => err instanceof CliError && err.hint === 'Set HM_CACHE_DIR or use --url.'
  );
});
});

describe('remote-win-pipe-timeout-586', () => {
// #586: Windows named-pipe identity checks must obey --timeout and AbortSignal, give the
// connect/RPC phase only the remaining budget, end event subscriptions promptly on abort, and
// never open the pipe or send a bearer token once the probe is abandoned.

const IS_WIN = process.platform === 'win32';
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
});

describe('remote-windows-identity-526', () => {
// #526: Windows owner-chain checks for the remote session directory and named-pipe server identity
// checks before a bearer token is sent. Mocked tests run everywhere; real ones run on Windows CI.

const IS_WIN = process.platform === 'win32';
const ROOT = __envIso.root;
const SELF = 'S-1-5-21-1000-2000-3000-1001';
const OTHER = 'S-1-5-21-1000-2000-3000-1002';
const ROOT_DIR = 'C:\\Windows';
const PS_EXE = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const ICACLS_EXE = 'C:\\Windows\\System32\\icacls.exe';

const decodeScript = (args) => Buffer.from(args[args.indexOf('-EncodedCommand') + 1], 'base64').toString('utf16le');

/** A fake `spawnSync` that answers the owner probe with `ownerFor(path)` and records every call. */
function fakeSpawn({ ownerFor = () => SELF, pipe = null, status = 0, icaclsStatus = 0 } = {}) {
  const calls = [];
  const fn = (exe, args, options) => {
    calls.push({ exe, args, options });
    if (exe === ICACLS_EXE) return { status: icaclsStatus, stdout: '', stderr: icaclsStatus ? 'denied' : '' };
    if (status !== 0) return { status, stdout: '', stderr: 'probe failed\nsecond line' };
    if (options.env.HM_PIPE_NAME) {
      const p = pipe || { pid: 4242, owner: SELF, self: SELF };
      return { status: 0, stdout: `probe=${p.pid}\t${p.owner}\t${p.self}\r\n`, stderr: '' };
    }
    const paths = (options.env.HM_OWNER_CHECK_PATHS || '').split('\n').filter(Boolean);
    const lines = [`self=${SELF}`, ...paths.map((p, i) => `owner${i}=${ownerFor(p)}`)];
    return { status: 0, stdout: lines.join('\r\n') + '\r\n', stderr: '' };
  };
  fn.calls = calls;
  return fn;
}
const winOps = (spawnFn, extra = {}) => ({ spawnSync: spawnFn, resolveSystemRoot: () => ROOT_DIR, realpath: null, ...extra });

test('#526 System32 programs come from the kernel system root, never the SystemRoot variable', (t) => {
  const saved = process.env.SystemRoot;
  t.after(() => (saved === undefined ? delete process.env.SystemRoot : (process.env.SystemRoot = saved)));
  process.env.SystemRoot = 'D:\\attacker';
  assert.equal(win.resolveTrustedSystem32Exe('icacls.exe', { resolveSystemRoot: () => ROOT_DIR }), ICACLS_EXE);
  assert.throws(() => win.resolveTrustedSystem32Exe('icacls.exe', { resolveSystemRoot: () => null }), /system root/);

  const spawnFn = fakeSpawn();
  win.runTrustedPowerShell('Write-Output 1', { spawnSync: spawnFn, resolveSystemRoot: () => ROOT_DIR, env: { HM_X: '1' } });
  const [call] = spawnFn.calls;
  assert.equal(call.exe, PS_EXE);
  assert.equal(call.options.shell, false);
  assert.ok(call.args.includes('-NoProfile') && call.args.includes('-NonInteractive'));
  assert.equal(decodeScript(call.args), 'Write-Output 1');
  assert.equal(call.options.env.SystemRoot, ROOT_DIR);
  assert.equal(call.options.env.windir, ROOT_DIR);
  assert.equal(call.options.env.HM_X, '1');

  const never = fakeSpawn();
  assert.throws(() => win.runTrustedPowerShell('x', { spawnSync: never, resolveSystemRoot: () => null }), /system root/);
  assert.equal(never.calls.length, 0);
  assert.throws(
    () => win.runTrustedPowerShell('x', { spawnSync: fakeSpawn({ status: 1 }), resolveSystemRoot: () => ROOT_DIR }),
    /Windows identity check failed: probe failed$/
  );
  const clixml = () => ({ status: 1, stdout: '', stderr: '#< CLIXML\r\n<Objs Version="1.1.0.1"></Objs>\r\nserver process unavailable\r\n' });
  assert.throws(
    () => win.runTrustedPowerShell('x', { spawnSync: clixml, resolveSystemRoot: () => ROOT_DIR }),
    /Windows identity check failed: server process unavailable$/
  );
});

test('#526 the owner chain covers every directory from the drive root, as written and as resolved', () => {
  assert.deepEqual(win.windowsPathChain('C:\\Users\\me\\cache\\remote'), [
    'C:\\',
    'C:\\Users',
    'C:\\Users\\me',
    'C:\\Users\\me\\cache',
    'C:\\Users\\me\\cache\\remote',
  ]);
  const chain = win.windowsPathChain('C:\\Users\\me\\link\\remote', () => '\\\\?\\D:\\real\\remote');
  assert.ok(chain.includes('D:\\real') && chain.includes('D:\\real\\remote') && chain.includes('C:\\Users\\me\\link'));
  assert.equal(win.windowsPathChain('C:\\a', () => 'c:\\A').length, 2, 'case-only duplicates are folded');
  assert.equal(win.windowsPathChain('C:\\a', () => { throw new Error('gone'); }).length, 2);
});

test('#526 a directory owned by another user anywhere in the chain is refused', () => {
  const ok = fakeSpawn({ ownerFor: (p) => (p === 'C:\\' ? win.TRUSTED_WINDOWS_OWNER_SIDS[2] : p === 'C:\\Users' ? 'S-1-5-18' : SELF) });
  const res = win.assertWindowsOwnerChain('C:\\Users\\me\\remote', winOps(ok));
  assert.equal(res.selfSid, SELF);
  assert.deepEqual(res.checked, ['C:\\', 'C:\\Users', 'C:\\Users\\me', 'C:\\Users\\me\\remote']);
  const script = decodeScript(ok.calls[0].args);
  assert.ok(!script.includes('C:\\Users\\me'), 'paths travel in the environment, not the script text');
  assert.doesNotMatch(script, /New-Object|Get-Acl|ConvertTo-Json/, 'no cmdlet triggers module autoloading');
  assert.equal(ok.calls[0].options.env.HM_OWNER_CHECK_PATHS, res.checked.join('\n'));

  const admins = fakeSpawn({ ownerFor: () => 'S-1-5-32-544' });
  assert.doesNotThrow(() => win.assertWindowsOwnerChain('C:\\shared\\remote', winOps(admins)));

  const planted = fakeSpawn({ ownerFor: (p) => (p === 'C:\\shared' ? OTHER : SELF) });
  assert.throws(
    () => win.assertWindowsOwnerChain('C:\\shared\\remote', winOps(planted)),
    (err) => /"C:\\shared" is owned by another user/.test(err.message) && !err.message.includes(OTHER)
  );
  const users = fakeSpawn({ ownerFor: (p) => (p === 'C:\\shared' ? 'S-1-5-32-545' : SELF) });
  assert.throws(() => win.assertWindowsOwnerChain('C:\\shared\\remote', winOps(users)), /owned by another user/);
  const unreadable = fakeSpawn({ ownerFor: (p) => (p === 'C:\\shared' ? '?' : SELF) });
  assert.throws(() => win.assertWindowsOwnerChain('C:\\shared\\remote', winOps(unreadable)), /Cannot read the owner of "C:\\shared"/);
  const noSelf = Object.assign(() => ({ status: 0, stdout: 'owner0=S-1-5-18\n' }), { calls: [] });
  assert.throws(() => win.assertWindowsOwnerChain('C:\\x', winOps(noSelf)), /current Windows user/);
  assert.throws(() => win.assertWindowsOwnerChain('C:\\x\ny', winOps(fakeSpawn())), /line break/);
});

test('#526 ensurePrivateDir checks the owner chain before icacls and grants only the current user', () => {
  const dir = path.join(ROOT, 'acl-ok');
  const spawnFn = fakeSpawn();
  protocol.ensurePrivateDir(dir, fs, true, winOps(spawnFn));
  assert.ok(fs.statSync(dir).isDirectory());
  assert.deepEqual(
    spawnFn.calls.map((c) => c.exe),
    [PS_EXE, ICACLS_EXE, ICACLS_EXE]
  );
  assert.ok(spawnFn.calls[0].options.env.HM_OWNER_CHECK_PATHS.split('\n').at(-1).endsWith('acl-ok'));
  assert.deepEqual(spawnFn.calls[1].args.slice(1), ['/reset']);
  assert.deepEqual(spawnFn.calls[2].args.slice(1), ['/inheritance:r', '/grant:r', `*${SELF}:(OI)(CI)F`]);
  assert.ok(spawnFn.calls.every((c) => c.options.shell === false));

  const planted = fakeSpawn({ ownerFor: (p) => (p.endsWith('acl-bad') ? OTHER : SELF) });
  assert.throws(() => protocol.ensurePrivateDir(path.join(ROOT, 'acl-bad'), fs, true, winOps(planted)), /owned by another user/);
  assert.equal(planted.calls.filter((c) => c.exe === ICACLS_EXE).length, 0, 'icacls never runs on an untrusted chain');

  const noRoot = fakeSpawn();
  assert.throws(
    () => protocol.ensurePrivateDir(path.join(ROOT, 'acl-noroot'), fs, true, winOps(noRoot, { resolveSystemRoot: () => null })),
    /system root/
  );
  assert.equal(noRoot.calls.length, 0, 'no program runs without a trusted system root');

  assert.throws(
    () => protocol.ensurePrivateDir(path.join(ROOT, 'acl-icacls'), fs, true, winOps(fakeSpawn({ icaclsStatus: 5 }))),
    /Failed to reset Windows ACL/
  );
});

test('#526 a Windows session file is read only when its owner chain is trusted', () => {
  const sessionDir = path.join(ROOT, 'sessions');
  fs.mkdirSync(sessionDir, { recursive: true });
  const file = path.join(sessionDir, 'session-1.json');
  fs.writeFileSync(file, JSON.stringify({ pid: 1, token: 't', ipcEndpoint: '\\\\.\\pipe\\hm-remote-1-a' }), { mode: 0o600 });
  const ok = fakeSpawn();
  assert.equal(protocol.readTrustedSessionDescriptor(file, { isWin: true, sessionDir, winOps: winOps(ok) }).pid, 1);
  assert.ok(ok.calls[0].options.env.HM_OWNER_CHECK_PATHS.split('\n').at(-1).endsWith('session-1.json'));

  const planted = fakeSpawn({ ownerFor: (p) => (p.endsWith('session-1.json') ? OTHER : SELF) });
  assert.throws(
    () => protocol.readTrustedSessionDescriptor(file, { isWin: true, sessionDir, winOps: winOps(planted) }),
    /owned by another user/
  );
  // The location rule still runs first, before any program starts.
  const outside = fakeSpawn();
  assert.throws(
    () => protocol.readTrustedSessionDescriptor(file, { isWin: true, sessionDir: ROOT, winOps: winOps(outside) }),
    /session directory/
  );
  assert.equal(outside.calls.length, 0);
});

test('#526 the pipe server must be the session process, run by the current user', () => {
  const endpoint = '\\\\.\\pipe\\hm-remote-4242-abc123';
  const ok = fakeSpawn();
  assert.deepEqual(win.assertWindowsPipeServerIdentity(endpoint, 4242, winOps(ok)), { serverPid: 4242 });
  assert.equal(ok.calls[0].options.env.HM_PIPE_NAME, 'hm-remote-4242-abc123');
  assert.match(decodeScript(ok.calls[0].args), /GetNamedPipeServerProcessId/);
  assert.match(decodeScript(ok.calls[0].args), /OpenProcessToken/);
  assert.doesNotMatch(decodeScript(ok.calls[0].args), /New-Object|Get-Acl|ConvertTo-Json/, 'no cmdlet triggers module autoloading');
  // Without a session PID, the PID in the pipe name is the expected server.
  assert.doesNotThrow(() => win.assertWindowsPipeServerIdentity(endpoint, undefined, winOps(fakeSpawn())));

  const squatter = fakeSpawn({ pipe: { pid: 777, owner: OTHER, self: SELF } });
  assert.throws(() => win.assertWindowsPipeServerIdentity(endpoint, 4242, winOps(squatter)), /different process/);
  const otherUser = fakeSpawn({ pipe: { pid: 4242, owner: OTHER, self: SELF } });
  assert.throws(
    () => win.assertWindowsPipeServerIdentity(endpoint, 4242, winOps(otherUser)),
    (err) => /another user/.test(err.message) && !err.message.includes(OTHER) && !err.message.includes(SELF)
  );
  const garbled = fakeSpawn({ pipe: { pid: 'x', owner: '', self: '' } });
  assert.throws(() => win.assertWindowsPipeServerIdentity(endpoint, 4242, winOps(garbled)), /different process/);
  assert.throws(() => win.assertWindowsPipeServerIdentity(endpoint, 4242, winOps(fakeSpawn({ status: 1 }))), /identity check failed/);

  for (const bad of ['\\\\.\\pipe\\other-4242', '\\\\host\\pipe\\hm-remote-1-a', '\\\\.\\pipe\\hm-remote-1-a"b', '\\\\.\\pipe\\hm-remote-0-a']) {
    const never = fakeSpawn();
    assert.throws(() => win.assertWindowsPipeServerIdentity(bad, null, winOps(never)), /not an hm named pipe/);
    assert.equal(never.calls.length, 0);
  }
  const mismatch = fakeSpawn();
  assert.throws(() => win.assertWindowsPipeServerIdentity(endpoint, 4243, winOps(mismatch)), /does not belong/);
  assert.equal(mismatch.calls.length, 0);
});

/** A fake long-lived PowerShell helper: `answer(name)` returns its reply line, or null to stay silent. */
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

test('#526 one long-lived helper answers every pipe probe in order', async () => {
  const spawnFn = fakeHelperSpawn((name) => (name.includes('-4242-') ? `ok\t4242\t${SELF}\t${SELF}` : `ok\t777\t${OTHER}\t${SELF}`));
  const helper = win.createPipeIdentityHelper({ spawn: spawnFn, resolveSystemRoot: () => ROOT_DIR });
  const [a, b] = await Promise.allSettled([
    win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-a', 4242, { helper }),
    win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-5555-b', 5555, { helper }),
  ]);
  assert.deepEqual(a, { status: 'fulfilled', value: { serverPid: 4242 } });
  assert.match(b.reason.message, /different process/);
  assert.deepEqual(await win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-c', 4242, { helper }), { serverPid: 4242 });
  assert.equal(spawnFn.children.length, 1, 'PowerShell starts once');
  const [child] = spawnFn.children;
  assert.equal(child.exe, PS_EXE);
  assert.equal(child.options.shell, false);
  assert.equal(child.options.env.SystemRoot, ROOT_DIR);
  assert.match(decodeScript(child.args), /ReadLine/);
  assert.doesNotMatch(decodeScript(child.args), /New-Object/);
  assert.deepEqual(child.names, ['hm-remote-4242-a', 'hm-remote-5555-b', 'hm-remote-4242-c'], 'only the validated pipe name is sent');
  assert.equal(child.refs.at(-1), 'unref', 'an idle helper never keeps Node alive');
  helper.close();
  assert.equal(child.killed, true);
});

test('#526 helper failures fail closed and the next probe starts a fresh helper', async () => {
  const wrongUser = fakeHelperSpawn(() => `ok\t4242\t${OTHER}\t${SELF}`);
  const h1 = win.createPipeIdentityHelper({ spawn: wrongUser, resolveSystemRoot: () => ROOT_DIR });
  await assert.rejects(
    win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-a', 4242, { helper: h1 }),
    (err) => /another user/.test(err.message) && !err.message.includes(OTHER)
  );
  h1.close();

  const errLine = fakeHelperSpawn(() => 'err\tserver process unavailable');
  const h2 = win.createPipeIdentityHelper({ spawn: errLine, resolveSystemRoot: () => ROOT_DIR });
  await assert.rejects(
    win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-a', 4242, { helper: h2 }),
    /identity check failed: server process unavailable/
  );
  h2.close();

  let calls = 0;
  const silentOnce = fakeHelperSpawn(() => (calls++ === 0 ? null : `ok\t4242\t${SELF}\t${SELF}`));
  const h3 = win.createPipeIdentityHelper({ spawn: silentOnce, resolveSystemRoot: () => ROOT_DIR, timeoutMs: 50 });
  await assert.rejects(win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-a', 4242, { helper: h3 }), /timed out/);
  assert.equal(silentOnce.children[0].killed, true);
  assert.deepEqual(await win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-b', 4242, { helper: h3 }), { serverPid: 4242 });
  assert.equal(silentOnce.children.length, 2);
  h3.close();

  const dies = fakeHelperSpawn((name, child) => {
    child.stderr.write('#< CLIXML\r\nDefinePInvokeMethod blocked\r\n');
    setImmediate(() => child.emit('exit', 1));
    return null;
  });
  const h4 = win.createPipeIdentityHelper({ spawn: dies, resolveSystemRoot: () => ROOT_DIR });
  await assert.rejects(
    win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-a', 4242, { helper: h4 }),
    /identity check failed: DefinePInvokeMethod blocked/
  );

  const never = fakeHelperSpawn(() => null);
  const h5 = win.createPipeIdentityHelper({ spawn: never, resolveSystemRoot: () => null });
  await assert.rejects(win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-a', 4242, { helper: h5 }), /system root/);
  await assert.rejects(win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\x', null, { helper: h5 }), /not an hm named pipe/);
  await assert.rejects(win.verifyWindowsPipeServerIdentity('\\\\.\\pipe\\hm-remote-4242-a', 1, { helper: h5 }), /does not belong/);
  assert.equal(never.children.length, 0);
});

test('#526 the client verifies the pipe server before it connects or sends the token', async () => {
  const endpoint = '\\\\.\\pipe\\hm-remote-4242-abc';
  const target = { transport: 'ipc', ipcEndpoint: endpoint, token: 'a'.repeat(43), session: { pid: 4242 } };
  const seen = [];
  const refuse = (ep, pid) => {
    seen.push([ep, pid]);
    throw new Error('pipe squatted');
  };
  await assert.rejects(callRemote(target, 'ping', {}, { isWin: true, verifyPipeServer: refuse }), /pipe squatted/);
  await assert.rejects(watchRemoteEvents(target, () => {}, { isWin: true, verifyPipeServer: refuse }), /pipe squatted/);
  assert.deepEqual(seen, [
    [endpoint, 4242],
    [endpoint, 4242],
  ]);
  // A hand-built target has no session, so the PID in the pipe name is what gets checked.
  const handBuilt = { transport: 'ipc', ipcEndpoint: endpoint, token: 'x' };
  await assert.rejects(callRemote(handBuilt, 'ping', {}, { isWin: true, verifyPipeServer: refuse }), /pipe squatted/);
  assert.deepEqual(seen.at(-1), [endpoint, undefined]);
  // A non-pipe endpoint fails the syntax check before any identity probe.
  const before = seen.length;
  await assert.rejects(
    callRemote({ ...target, ipcEndpoint: path.join(ROOT, 'x.sock') }, 'ping', {}, { isWin: true, verifyPipeServer: refuse }),
    /named pipe/
  );
  assert.equal(seen.length, before);
});

test('#526 POSIX clients never run the Windows pipe probe', { skip: IS_WIN }, async () => {
  let probed = false;
  await assert.rejects(
    callRemote({ transport: 'ipc', ipcEndpoint: path.join(ROOT, 'absent.sock'), token: 'x' }, 'ping', {}, {
      verifyPipeServer: () => {
        probed = true;
      },
    }),
    /IPC endpoint/
  );
  assert.equal(probed, false);
});

// ---- Real Windows (windows-latest CI) ----

function pipeName(pid, tag) {
  return `\\\\.\\pipe\\hm-remote-${pid}-${tag}${crypto.randomBytes(3).toString('hex')}`;
}

/** A pipe server in a separate process: a squatter, as far as this process's session is concerned. */
async function startForeignPipeServer(endpoint) {
  const script = `
    const net = require('node:net');
    let got = '';
    const srv = net.createServer((s) => s.on('data', (d) => { got += d; }));
    srv.listen(process.argv[1], () => process.stdout.write('ready\\n'));
    process.stdin.on('data', () => { process.stdout.write(JSON.stringify({ got }) + '\\n'); srv.close(); process.exit(0); });
  `;
  const child = spawn(process.execPath, ['-e', script, endpoint], {
    env: withoutV8Coverage(),
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('ready\n')) resolve();
    });
  });
  return {
    child,
    async received() {
      out = '';
      const done = new Promise((resolve) => child.stdout.on('data', () => out.includes('}\n') && resolve()));
      child.stdin.write('x');
      await done;
      return JSON.parse(out.trim()).got;
    },
  };
}

test('#526 real Windows: a pipe served by this process passes the identity check', { skip: !IS_WIN }, async () => {
  const endpoint = pipeName(process.pid, 'own');
  const server = net.createServer((s) => s.destroy());
  await new Promise((r) => server.listen(endpoint, r));
  try {
    assert.deepEqual(win.assertWindowsPipeServerIdentity(endpoint, process.pid), { serverPid: process.pid });
  } finally {
    server.close();
  }
});

test('#526 real Windows: a squatted pipe never receives the token', { skip: !IS_WIN }, async () => {
  // The pipe name claims this process, but another process serves it.
  const endpoint = pipeName(process.pid, 'sq');
  const squatter = await startForeignPipeServer(endpoint);
  try {
    assert.throws(() => win.assertWindowsPipeServerIdentity(endpoint, process.pid), /different process/);
    await assert.rejects(win.verifyWindowsPipeServerIdentity(endpoint, process.pid), /different process/);
    const token = crypto.randomBytes(32).toString('base64url');
    const target = { transport: 'ipc', ipcEndpoint: endpoint, token, session: { pid: process.pid } };
    await assert.rejects(callRemote(target, 'ping'), /different process/);
    await assert.rejects(watchRemoteEvents(target, () => {}), /different process/);
    assert.equal(await squatter.received(), '', 'the squatter saw only the empty identity probes');
  } finally {
    squatter.child.kill();
  }
});

test('#526 real Windows: the long-lived helper checks many connections quickly', { skip: !IS_WIN }, async () => {
  const endpoint = pipeName(process.pid, 'many');
  const server = net.createServer((s) => s.destroy());
  await new Promise((r) => server.listen(endpoint, r));
  const helper = win.createPipeIdentityHelper();
  try {
    await win.verifyWindowsPipeServerIdentity(endpoint, process.pid, { helper });
    const t0 = Date.now();
    for (let i = 0; i < 20; i++) {
      assert.deepEqual(await win.verifyWindowsPipeServerIdentity(endpoint, process.pid, { helper }), { serverPid: process.pid });
    }
    assert.ok(Date.now() - t0 < 10_000, `20 warm probes took ${Date.now() - t0} ms`);
  } finally {
    helper.close();
    server.close();
  }
});

test('#526 real Windows: the session directory chain is owned by this user or the system', { skip: !IS_WIN }, () => {
  const dir = path.join(ROOT, 'real-acl', 'remote');
  protocol.ensurePrivateDir(dir);
  const { selfSid, checked } = win.assertWindowsOwnerChain(dir, { realpath: fs.realpathSync.native });
  assert.match(selfSid, /^S-1-5-/);
  assert.equal(path.win32.dirname(checked[0]), checked[0], 'the chain starts at the drive root');
  const file = protocol.writeSessionDescriptor(dir, { pid: process.pid, token: 't', ipcEndpoint: pipeName(process.pid, 'f') });
  assert.equal(protocol.readTrustedSessionDescriptor(file, { sessionDir: dir }).pid, process.pid);
});

test('#526 real Windows: a directory owned by another principal is refused', { skip: !IS_WIN }, (t) => {
  const shared = path.join(ROOT, 'foreign-owner');
  fs.mkdirSync(shared, { recursive: true });
  const icacls = win.resolveTrustedSystem32Exe('icacls.exe');
  // BUILTIN\Users: any local user. Setting another owner needs SeRestorePrivilege (elevated CI runner).
  const res = spawnSync(icacls, [shared, '/setowner', '*S-1-5-32-545'], { encoding: 'utf8', shell: false, windowsHide: true });
  if (res.status !== 0) {
    t.skip('cannot assign another owner without SeRestorePrivilege');
    return;
  }
  assert.throws(() => protocol.ensurePrivateDir(path.join(shared, 'remote')), /owned by another user/);
});
});

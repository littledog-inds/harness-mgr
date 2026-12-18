// #587: Windows ownership refusals and identity-check failures keep the HM_CACHE_DIR / --url recovery
// hint through cmdRemote and CLI error rendering, while other target errors keep the generic hint.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { rmTemp } from '../helpers/rm-temp.js';

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-587-')));
const CONFIG_DIR = path.join(ROOT, 'config');
const CACHE_DIR = path.join(ROOT, 'cache');
for (const d of [CONFIG_DIR, CACHE_DIR]) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, { HM_CONFIG_DIR: CONFIG_DIR, HM_CACHE_DIR: CACHE_DIR, XDG_CONFIG_HOME: ROOT, LOCALAPPDATA: ROOT });
for (const k of ['HM_NO_REMOTE', 'HM_REMOTE_CONTROL', 'HM_REMOTE_URL', 'HM_REMOTE_TOKEN']) delete process.env[k];
after(() => {
  try {
    rmTemp(ROOT);
  } catch {}
});

const win = await import('../../src/remote/win-security.js');
const { resolveRemoteTarget, callRemote, watchRemoteEvents } = await import('../../src/remote/client.js');
const { cmdRemote } = await import('../../src/cli/remote.js');
const { CliError, formatCliError, renderCliError } = await import('../../src/cli/shared.js');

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

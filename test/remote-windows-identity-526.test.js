// #526: Windows owner-chain checks for the remote session directory and named-pipe server identity
// checks before a bearer token is sent. Mocked tests run everywhere; real ones run on Windows CI.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { rmTemp } from './helpers/rm-temp.js';
import { withoutV8Coverage } from '../scripts/lib/v8-coverage-env.mjs';

const IS_WIN = process.platform === 'win32';
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-526-')));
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

const win = await import('../src/remote/win-security.js');
const protocol = await import('../src/remote/protocol.js');
const { callRemote, watchRemoteEvents } = await import('../src/remote/client.js');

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

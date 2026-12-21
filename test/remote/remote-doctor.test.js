import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { isolateProcessEnv } from '../helpers/sandbox.js';

const { root, homeDir, configDir } = isolateProcessEnv(after, { prefix: 'hm-679-', deleteKeys: ['HM_NO_REMOTE'] });
const { grantCapability, GRANT_TTL_MS, REMOTE_SCOPES } = await import('../../src/remote/capability.js');
const { createDoctorSession } = await import('../../src/remote/doctor.js');
const { createStdioRpcDispatcher } = await import('../../src/remote/stdio-server.js');
const { buildFleetTransportCommand } = await import('../../src/fleet/transport.js');
const { cmdRemote } = await import('../../src/cli/remote.js');
const { parseCliArgs, createCliContext } = await import('../../src/cli/shared.js');
const { readActivityLog } = await import('../../src/activity-log.js');

const ctx = (...extra) => createCliContext(parseCliArgs(['remote', '--ssh', 'studio', 'doctor', '--fix', ...extra]));
const digest = 'a'.repeat(64);
const other = 'b'.repeat(64);

test('capabilities enforce scope, exact digest, single use even during execution, and TTL boundaries', async () => {
  let time = 0;
  const opts = { side: 'local', now: () => time, configDir };
  assert.deepEqual(REMOTE_SCOPES, ['read:inventory', 'read:screen', 'write:backup', 'write:doctor-tier1',
    'write:sync-artifact', 'write:update', 'exec:launch-harness']);
  assert.throws(() => grantCapability('exec', digest, opts), /Invalid/);
  assert.throws(() => grantCapability('write:update', 'short', opts), /Invalid/);
  for (const scope of REMOTE_SCOPES) {
    const run = grantCapability(scope, digest, opts);
    await assert.rejects(run('exec', digest, assert.fail), /denied/);
    await assert.rejects(run(scope, other, assert.fail), /denied/);
    time += GRANT_TTL_MS - 1;
    await run(scope, digest, () => assert.rejects(run(scope, digest, assert.fail), /denied/));
    await assert.rejects(run(scope, digest, assert.fail), /denied/);
  }
  const expired = grantCapability('write:backup', digest, opts);
  time += GRANT_TTL_MS;
  await assert.rejects(expired('write:backup', digest, assert.fail), /expired/);
  const backwards = grantCapability('write:backup', digest, opts);
  time--;
  await assert.rejects(backwards('write:backup', digest, assert.fail), /expired/);
});

function hook() {
  const folder = fs.mkdtempSync(path.join(homeDir, 'hooks-'));
  const file = path.join(folder, 'redact-this.sh');
  fs.writeFileSync(file, '#!/bin/sh\r\n# private-content\r\n', { mode: 0o700 });
  return { kind: 'hook-crlf', path: file, title: 'private-title', detail: '\x1b]52;private' };
}

function channel(items, overrides = {}, options = {}) {
  const doctorSession = createDoctorSession({ scan: async () => items, home: homeDir, configDir, ...overrides });
  const { handleMessage } = createStdioRpcDispatcher({ readonly: false, doctorSession, ...options });
  const request = (method, params = {}, id = 1) => handleMessage({ jsonrpc: '2.0', method, params, id });
  const call = async (method, params) => {
    const frame = await request(method, params);
    assert.ok(!frame.error, JSON.stringify(frame.error));
    return frame.result;
  };
  return { request, call, close() {} };
}

async function local(client, answer, ...flags) {
  const input = new PassThrough();
  const output = new PassThrough();
  input.isTTY = output.isTTY = answer !== null;
  let text = '';
  let sent = false;
  output.on('data', (chunk) => {
    text += chunk;
    if (text.includes('Enter cancels') && !sent) {
      sent = true;
      setImmediate(() => input.write(answer + '\n'));
    }
  });
  await cmdRemote(ctx(...flags), { input, output, configDir: path.join(root, 'client'),
    openStdioRpcClient(target, opts) {
      assert.equal(target.kind, 'ssh');
      assert.equal(target.host, 'studio');
      assert.equal(opts.doctorFix, true);
      return client;
    } });
  return text;
}

test('SSH Doctor previews structurally redacted findings, snapshots and applies only selected fix, audits both ends', async () => {
  const a = hook(), b = hook();
  const text = await local(channel([a, b, { kind: 'repair' }, { kind: 'private-title' }]), 'F2');
  assert.match(text, /Doctor: hook-crlf \(2\)/);
  assert.match(text, /F2 hook-crlf .*\n- 2 CRLF line endings\n\+ 2 LF line endings/);
  assert.match(text, /F2 backed up and applied/);
  assert.doesNotMatch(text, /private|redact-this|F3/);
  assert.match(fs.readFileSync(a.path, 'utf8'), /\r/);
  assert.doesNotMatch(fs.readFileSync(b.path, 'utf8'), /\r/);
  for (const [side, dir] of [['local', path.join(root, 'client')], ['remote', configDir]]) {
    const entries = readActivityLog({ configDir: dir }).entries.filter(e => e.action === 'remote');
    for (const phase of ['grant', 'execute', 'complete']) {
      for (const scope of ['write:backup', 'write:doctor-tier1']) {
        assert.ok(entries.some(e => e.summary.includes(`${side} ${phase} ${scope}`)), phase + scope);
      }
    }
    assert.doesNotMatch(JSON.stringify(entries), /redact-this|private-content/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'activity.jsonl')).mode & 0o777, 0o600);
  }
});

test('no implicit consent, no partial application for invalid or duplicate IDs, no --yes bypass', async () => {
  const a = hook();
  for (const answer of ['', null]) await local(channel([a]), answer);
  for (const answer of ['F1 F2', 'F1 F1', 'all', '1', 'f1']) {
    await assert.rejects(local(channel([a]), answer), /duplicate/);
  }
  await assert.rejects(local(channel([a]), 'F1', '--yes'), /Expected/);
  assert.match(fs.readFileSync(a.path, 'utf8'), /\r/);
});

test('no exec, notifications, extra fields, substituted hashes, cross-session use or replay', async () => {
  const a = hook();
  const c = channel([a]);
  const { fixes: [row] } = await c.call('doctor.preview');
  assert.match(row.hash, /^[a-f0-9]{64}$/);
  const params = { id: row.id, hash: row.hash };
  assert.equal((await c.request('exec')).error.data.code, 'METHOD_NOT_FOUND');
  assert.equal((await c.request('doctor.apply', { ...params, path: a.path })).error.data.code, 'INVALID_PARAMS');
  assert.equal(await c.request('doctor.apply', params, null), null);
  assert.ok((await c.request('doctor.apply', { ...params, hash: other })).error);
  const second = channel([a]);
  await second.call('doctor.preview');
  assert.ok((await second.request('doctor.apply', params)).error);
  assert.match(fs.readFileSync(a.path, 'utf8'), /\r/);
  const results = await Promise.all([c.request('doctor.apply', params), c.request('doctor.apply', params)]);
  assert.equal(results.filter(r => r.result?.ok).length, 1);
  assert.ok((await c.request('doctor.apply', params)).error);
});

test('stale, changed, incomplete, failed or revoked backups stop before any write', async () => {
  for (const mode of ['expired', 'changed', 'incomplete', 'failed', 'revoked', 'late']) {
    const a = hook();
    let time = 0, calls = 0;
    const c = channel([a], { now: () => time, backup: async () => {
      calls++;
      if (mode === 'failed') throw new Error('private-content');
      if (mode === 'revoked') process.env.HM_NO_REMOTE = '1';
      if (mode === 'late') time += GRANT_TTL_MS;
      return { ok: true, snapshot: { id: 'mock', entries: [] } };
    } });
    const { fixes: [{ id, hash }] } = await c.call('doctor.preview');
    if (mode === 'expired') time += GRANT_TTL_MS;
    if (mode === 'changed') fs.appendFileSync(a.path, '# changed');
    try {
      const frame = await c.request('doctor.apply', { id, hash });
      assert.ok(frame.error || frame.result.ok === false);
      assert.doesNotMatch(JSON.stringify(frame), /private-content/);
      assert.equal(calls, ['changed', 'expired'].includes(mode) ? 0 : 1, mode);
      assert.match(fs.readFileSync(a.path, 'utf8'), /\r/);
    } finally {
      delete process.env.HM_NO_REMOTE;
    }
  }
});

test('default stdio, explicit readonly, HM_NO_REMOTE and disabled audits fail closed', async () => {
  for (const opts of [{}, { readonly: true, doctorSession: assert.fail }]) {
    const rpc = createStdioRpcDispatcher(opts);
    assert.equal((await rpc.handleMessage({ jsonrpc: '2.0', id: 1, method: 'doctor.apply' })).error.data.code, 'METHOD_NOT_FOUND');
  }
  const c = channel([hook()]);
  process.env.HM_NO_REMOTE = '1';
  try {
    await assert.rejects(cmdRemote(ctx(), { openStdioRpcClient: assert.fail }), /HM_NO_REMOTE/);
    assert.equal((await c.request('doctor.preview')).error.data.code, 'REMOTE_DISABLED');
  } finally {
    delete process.env.HM_NO_REMOTE;
  }
  const dir = fs.mkdtempSync(path.join(root, 'off-'));
  fs.writeFileSync(path.join(dir, 'config.json'), '{"activityLogEnabled":false}', { mode: 0o600 });
  assert.throws(() => grantCapability('write:update', digest, { side: 'local', configDir: dir }), /activity log/);
});

test('SSH invocation stays fixed across Windows, macOS, Linux and WSL', () => {
  for (const platform of ['win32', 'darwin', 'linux', 'wsl']) {
    const opts = { platform: platform === 'wsl' ? 'linux' : platform, doctorFix: true,
      env: platform === 'wsl' ? { WSL_DISTRO_NAME: 'test' } : {}, resolveCommand: () => 'ssh' };
    const target = { kind: 'ssh', host: 'studio' };
    const spec = buildFleetTransportCommand(target, opts);
    assert.equal(spec.shell, false);
    assert.deepEqual(spec.args.slice(-7), ['--', 'studio', 'hm', 'remote', 'serve', '--stdio', '--fix']);
    assert.ok(spec.args.includes('ForwardAgent=no') && spec.args.includes('BatchMode=yes'));
    assert.throws(() => buildFleetTransportCommand({ ...target, host: '-oProxyCommand=x' }, opts));
    assert.throws(() => buildFleetTransportCommand(target, { ...opts, readonly: true }));
    assert.throws(() => buildFleetTransportCommand(target, { ...opts, receivePush: true }), /dedicated SSH/);
  }
});

test('a dedicated push receiver cannot also dispatch Doctor fixes', () => {
  assert.throws(() => createStdioRpcDispatcher({
    readonly: false, receivePush: true, doctorSession: createDoctorSession(),
  }), /separate sessions/);
});

test('a real stdio session applies two approvals through the fixed SSH transport', async () => {
  const { EventEmitter } = await import('node:events');
  const { openStdioRpcClient } = await import('../../src/fleet/transport.js');
  const { runStdioRpcServer } = await import('../../src/remote/stdio-server.js');
  const items = [hook(), hook()];
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  const serve = runStdioRpcServer({
    input: child.stdin, output: child.stdout, stderr: child.stderr, readonly: false,
    doctorSession: createDoctorSession({ scan: async () => items, home: homeDir, configDir }),
  }).finally(() => child.emit('close', 0));
  const client = await openStdioRpcClient({ kind: 'ssh', host: 'studio' }, {
    doctorFix: true, resolveCommand: () => 'ssh',
    spawnFn(command, args, options) {
      assert.equal(command, 'ssh');
      assert.equal(options.shell, false);
      assert.deepEqual(args.slice(-5), ['hm', 'remote', 'serve', '--stdio', '--fix']);
      return child;
    },
  });
  const text = await local(client, 'F2 F1');
  assert.match(text, /F2 backed up and applied.*F1 backed up and applied/s);
  assert.equal((await serve).servedCount, 3);
  for (const item of items) assert.doesNotMatch(fs.readFileSync(item.path, 'utf8'), /\r/);
});

test('stale lock removal requires a trusted harness directory, no symlink ancestors or paths outside home', async () => {
  const dir = path.join(homeDir, '.claude');
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'session.lock');
  fs.writeFileSync(lock, '9999999', { mode: 0o600 });
  const item = { kind: 'stale-lock', path: lock, harness: { id: 'claude' }, removeLockTarget: { path: lock } };
  const a = hook();
  const link = path.join(homeDir, 'linked');
  fs.symlinkSync(path.dirname(a.path), link, process.platform === 'win32' ? 'junction' : 'dir');
  const outside = path.join(root, 'outside.sh');
  fs.copyFileSync(a.path, outside);
  const c = channel([item, { ...a, path: path.join(link, path.basename(a.path)) }, { ...a, path: outside }]);
  const { fixes } = await c.call('doctor.preview');
  assert.equal(fixes.length, 1);
  const [{ id, hash, kind }] = fixes;
  assert.equal(kind, 'stale-lock');
  assert.equal((await c.call('doctor.apply', { id, hash })).ok, true);
  assert.equal(fs.existsSync(lock), false);
  assert.match(fs.readFileSync(a.path, 'utf8'), /\r/);
  assert.match(fs.readFileSync(outside, 'utf8'), /\r/);
});

test('even a matching snapshot cannot authorize a replacement file or expired approval', async () => {
  const { createPreMutationBackupAsync } = await import('../../src/backup.js');
  for (const mode of ['change', 'expire', 'disable']) {
    const a = hook();
    let time = 0;
    const c = channel([a], { now: () => time, backup: async (...args) => {
      const res = await createPreMutationBackupAsync(...args);
      assert.ok(res.snapshot?.entries?.length);
      if (mode === 'change') fs.appendFileSync(a.path, 'concurrent change');
      if (mode === 'expire') time += GRANT_TTL_MS;
      if (mode === 'disable') process.env.HM_NO_REMOTE = '1';
      return res;
    } });
    const { fixes: [{ id, hash }] } = await c.call('doctor.preview');
    try {
      const r = await c.request('doctor.apply', { id, hash });
      assert.ok(r.error || !r.result.ok);
      assert.match(fs.readFileSync(a.path, 'utf8'), /\r/);
      if (mode === 'change') assert.match(fs.readFileSync(a.path, 'utf8'), /concurrent change/);
    } finally {
      delete process.env.HM_NO_REMOTE;
    }
  }
});

test('CLI rejects legacy permission, mixed transports, remote exec and readonly conflicts before dispatch', async () => {
  for (const args of [
    ['serve', '--stdio', '--fix', '--receive-push'],
    ['spawn', '--remote-allow-mutations'], ['serve', '--stdio', '--fix', '--readonly'],
    ['--ssh', 'studio', 'doctor', '--fix', '--url', 'https://example.invalid'],
    ['--ssh', 'studio', 'exec', 'anything'], ['--ssh', 'studio', 'doctor'],
    ['--ssh', 'studio', 'doctor', '--fix', 'extra'], ['doctor', '--fix'],
  ]) {
    await assert.rejects(cmdRemote(createCliContext(parseCliArgs(['remote', ...args])), {
      openStdioRpcClient: assert.fail, runStdioRpcServer: assert.fail,
    }), (err) => err.exitCode === 2);
  }
});

test('hm remote serve --stdio advertises and runs the real Doctor scan only with --fix', () => {
  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const input = ['info', 'doctor.preview'].map((method, id) => JSON.stringify({ jsonrpc: '2.0', id, method })).join('\n') + '\n';
  for (const flags of [[], ['--readonly'], ['--fix']]) {
    const child = spawnSync(process.execPath, [bin, 'remote', 'serve', '--stdio', ...flags], {
      shell: false, windowsHide: true, cwd: homeDir, input, encoding: 'utf8', timeout: 60_000,
    });
    assert.equal(child.status, 0, child.stderr);
    const frames = child.stdout.trim().split('\n').map(line => JSON.parse(line));
    const info = frames.find(r => r.id === 0).result;
    const preview = frames.find(r => r.id === 1);
    assert.equal(info.methods.includes('doctor.apply'), flags.includes('--fix'));
    assert.equal(info.methods.includes('exec'), false);
    if (flags.includes('--fix')) {
      assert.ok(Array.isArray(preview.result?.fixes), JSON.stringify(preview.error));
      assert.ok(Array.isArray(preview.result.findings));
      assert.ok(!JSON.stringify(preview).includes('private-content'));
    } else {
      assert.equal(preview.error.data.code, 'METHOD_NOT_FOUND');
    }
  }
});

test('the real SSH Doctor scan finds a broken Hermes update with a dead owner', () => {
  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const win = process.platform === 'win32';
  const dir = win ? path.join(process.env.LOCALAPPDATA, 'hermes') : path.join(homeDir, '.hermes');
  const tools = fs.mkdtempSync(path.join(root, 'tools-'));
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, '.hermes-update-in-progress.lock');
  fs.writeFileSync(lock, '9999999', { mode: 0o600 });
  if (win) {
    fs.writeFileSync(path.join(tools, 'hermes.cmd'), '@ECHO off\r\nnode "%~dp0\\probe.mjs" %*\r\n');
    fs.writeFileSync(path.join(tools, 'probe.mjs'), 'console.error("retry limit reached"); process.exitCode = 1;');
  } else {
    fs.writeFileSync(path.join(tools, 'hermes'), '#!/bin/sh\necho "retry limit reached" >&2\nexit 1\n', { mode: 0o700 });
  }
  const env = { ...process.env, PATH: [tools, path.dirname(process.execPath)].join(path.delimiter) };
  delete env.HM_OFFLINE;
  delete env.HM_DISABLE_HOST_DISCOVERY;
  const child = spawnSync(process.execPath, [bin, 'remote', 'serve', '--stdio', '--fix'], {
    env, shell: false, windowsHide: true, cwd: homeDir, encoding: 'utf8', timeout: 60_000,
    input: '{"jsonrpc":"2.0","id":1,"method":"doctor.preview"}\n',
  });
  assert.equal(child.status, 0, child.stderr);
  const { result } = JSON.parse(child.stdout);
  assert.ok(result.fixes.some(row => row.harness === 'hermes' && row.kind === 'stale-lock'), child.stdout);
  assert.equal(fs.readFileSync(lock, 'utf8'), '9999999');
});

test('an SSH disconnect while a valid snapshot is pending prevents the write', async () => {
  const { runStdioRpcServer } = await import('../../src/remote/stdio-server.js');
  const { createPreMutationBackupAsync } = await import('../../src/backup.js');
  const { once } = await import('node:events');
  const input = new PassThrough(), output = new PassThrough();
  const a = hook();
  let backedUp = false;
  const doctorSession = createDoctorSession({ scan: async () => [a], home: homeDir, configDir,
    backup: async (...args) => {
      const res = await createPreMutationBackupAsync(...args);
      backedUp = Boolean(res.snapshot?.id);
      const end = once(input, 'end');
      input.end();
      await end;
      return res;
    },
  });
  const serving = runStdioRpcServer({ input, output, readonly: false, doctorSession });
  const response = once(output, 'data');
  input.write('{"jsonrpc":"2.0","id":1,"method":"doctor.preview"}\n');
  const { result: { fixes: [{ id, hash }] } } = JSON.parse((await response)[0]);
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'doctor.apply', params: { id, hash } }) + '\n');
  await serving;
  assert.equal(backedUp, true);
  assert.match(fs.readFileSync(a.path, 'utf8'), /\r/);
});

test('failed post-fix verification stops the client and records failure', async () => {
  const { applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const dir = fs.mkdtempSync(path.join(root, 'verify-'));
  const c = channel([hook()], { configDir: dir, applyFix: async (...args) => ({
    ...await applyDoctorFix(...args), verificationStatus: 'verification-failed',
  }) });
  await assert.rejects(local(c, 'F1'), /Remote Doctor stopped/);
  assert.ok(readActivityLog({ configDir: dir }).entries.some(e =>
    e.outcome === 'failed' && e.summary.includes('remote failed write:doctor-tier1')));
});

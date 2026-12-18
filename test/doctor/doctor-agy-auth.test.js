import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agyKeyringPresence, hasAgyTokenFile } from '../../src/doctor/agy-auth.js';
import { checkAuthPresence, runDoctorDiagnostics, buildDoctorReport } from '../../src/doctor.js';
import { rmTemp } from '../helpers/rm-temp.js';

const harness = { id: 'agy', name: 'Antigravity CLI', installed: true };
const canary = 'fixture-private-value';
const marker = 'antigravity-oauth-token';

function probe(platform, result, extra = {}) {
  const home = platform === 'win32' ? 'C:\\test-home' : '/test-home';
  const calls = [];
  const value = agyKeyringPresence(home, {
    platform, env: {}, account: () => ({ homedir: home, uid: 1000 }),
    systemRoot: () => 'D:\\Windows',
    run: (...args) => { calls.push(args); return result; },
    ...extra,
  });
  return { value, calls };
}

test('Windows queries only the Antigravity generic credential and ignores localized field labels', () => {
  const target = 'LegacyGeneric:target=gemini:antigravity';
  const { value, calls } = probe('win32', { status: 0, stdout: `Ziel: ${target}\r\nBenutzer: ${canary}\r\n` });
  assert.equal(value, true);
  assert.equal(calls.length, 1);
  const [exe, args, opts] = calls[0];
  assert.equal(exe, 'D:\\Windows\\System32\\cmdkey.exe');
  assert.deepEqual(args, ['/list:gemini:antigravity']);
  assert.equal(opts.shell, false);
  assert.deepEqual(opts.stdio, ['ignore', 'pipe', 'ignore']);
  assert.ok(opts.timeout > 0 && opts.maxBuffer > 0);
  assert.equal(probe('win32', { status: 0, stdout: '\r\n  * NONE *\r\n' }).value, false);
  assert.equal(probe('win32', { status: 0, stdout: `Target: ${target}-other` }).value, null);
  assert.equal(probe('win32', { status: 1, stdout: `Target: ${target}` }).value, null);
  assert.deepEqual(probe('win32', {}, { systemRoot: () => null }), { value: null, calls: [] });
});

test('macOS uses Keychain metadata and distinguishes absence from a locked or unavailable store', () => {
  const { value, calls } = probe('darwin', { status: 0 });
  assert.equal(value, true);
  assert.equal(calls[0][0], '/usr/bin/security');
  assert.deepEqual(calls[0][1], ['find-generic-password', '-s', 'gemini', '-a', 'antigravity']);
  assert.equal(calls[0][2].stdio, 'ignore');
  assert.equal(probe('darwin', { status: 44 }).value, false);
  assert.equal(probe('darwin', { status: 1 }).value, null);
  assert.equal(probe('darwin', { status: null, signal: 'SIGKILL' }).value, null);
});

test('Linux and WSL query Secret Service item paths on the local bus, including locked entries', () => {
  const reply = data => ({ status: 0, stdout: JSON.stringify({ type: 'aoao', data }) });
  for (const env of [{}, { WSL_DISTRO_NAME: 'fixture', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' }]) {
    const item = '/org/freedesktop/secrets/collection/login/1';
    const { value, calls } = probe('linux', reply([[item], []]), { env });
    assert.equal(value, true);
    assert.equal(calls[0][0], '/usr/bin/busctl');
    assert.deepEqual(calls[0][1], [
      '--address=unix:path=/run/user/1000/bus', '--auto-start=no', '--json=short', 'call',
      'org.freedesktop.secrets', '/org/freedesktop/secrets', 'org.freedesktop.Secret.Service', 'SearchItems',
      'a{ss}', '2', 'service', 'gemini', 'username', 'antigravity',
    ]);
    assert.equal(probe('linux', reply([[], [item]]), { env }).value, true);
    assert.equal(probe('linux', reply([[], []]), { env }).value, false);
  }
  for (const result of [reply([]), { status: 0, stdout: '{' }, { error: Error('ENOENT') }]) {
    assert.equal(probe('linux', result).value, null);
  }
  assert.deepEqual(probe('linux', {}, { env: { DBUS_SESSION_BUS_ADDRESS: 'tcp:host=invalid' } }),
    { value: null, calls: [] });
});

test('Doctor never queries host credentials for a sandbox or another home', () => {
  for (const platform of ['darwin', 'linux', 'win32']) {
    for (const extra of [{ env: { HM_SANDBOX_ROOT: '/fixture' } }, { account: () => ({ homedir: '/other' }) }]) {
      assert.deepEqual(probe(platform, { status: 0 }, extra), { value: null, calls: [] });
    }
  }
});

test('Doctor reports a keyring-only login and reports missing only after a negative check', () => {
  for (const [entry, status] of [[true, 'present'], [false, 'missing'], [null, 'unknown']]) {
    const auth = checkAuthPresence([harness], null, { env: {}, agyKeyringPresence: () => entry });
    const [record] = auth.harnesses;
    assert.equal(record.status, status);
    assert.equal(record.present, entry === true);
    assert.equal(record.hasAuthFile, false);
    assert.deepEqual(record.sources, entry ? ['OS keyring'] : []);
    assert.equal(auth.items.some(i => i.key === 'auth:agy'), entry === false);
    const report = buildDoctorReport({ diagnostics: { authPresence: auth } });
    assert.ok(report.includes(`| Antigravity CLI | harness | ${entry ? 'present (OS keyring)' : status} |`));
  }
});

test('Doctor recognizes the file fallback without opening it or consulting the host keyring', t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-agy-'));
  t.after(() => rmTemp(homeDir));
  const dir = path.join(homeDir, '.gemini', 'antigravity-cli');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, marker);
  fs.writeFileSync(file, canary, { mode: 0o600, flag: 'wx' });
  const diag = runDoctorDiagnostics({ harnesses: [harness], homeDir, cwd: homeDir, env: {}, pathEnv: '', configFiles: [] });
  const [record] = diag.authPresence.harnesses;
  assert.equal(record.status, 'present');
  assert.deepEqual(record.sources, ['auth file']);
  assert.equal(record.hasEnvKey, false);
  assert.equal(diag.items.some(i => i.key === 'auth:agy'), false);
  assert.equal(JSON.stringify(diag).includes(canary), false);
  let calls = 0;
  const opts = { homeDir, env: {}, agyKeyringPresence: () => { calls++; return false; } };
  checkAuthPresence([harness], null, opts);
  fs.unlinkSync(file);
  opts.env.GEMINI_API_KEY = canary;
  const viaKey = checkAuthPresence([harness], null, opts);
  assert.deepEqual(viaKey.harnesses[0].sources, ['GEMINI_API_KEY']);
  assert.equal(JSON.stringify(viaKey).includes(canary), false);
  checkAuthPresence([{ ...harness, installed: false }], null, { ...opts, env: {} });
  assert.equal(calls, 0);
});

test('The file check rejects directories, linked parents and leaf symlinks', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-agy-links-'));
  t.after(() => rmTemp(root));
  const home = path.join(root, 'home');
  const dir = path.join(home, '.gemini', 'antigravity-cli');
  fs.mkdirSync(path.join(dir, marker), { recursive: true });
  assert.equal(hasAgyTokenFile(home), false);
  fs.rmdirSync(path.join(dir, marker));
  fs.writeFileSync(path.join(dir, marker), '', { mode: 0o600, flag: 'wx' });
  assert.equal(hasAgyTokenFile(home), false);
  fs.unlinkSync(path.join(dir, marker));
  const other = path.join(root, 'other');
  fs.renameSync(dir, other);
  fs.writeFileSync(path.join(other, marker), canary, { mode: 0o600, flag: 'wx' });
  fs.symlinkSync(other, dir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(hasAgyTokenFile(home), false);
  fs.unlinkSync(dir);
  fs.mkdirSync(dir);
  try {
    fs.symlinkSync(path.join(other, marker), path.join(dir, marker), 'file');
  } catch (err) {
    if (process.platform === 'win32' && err.code === 'EPERM') return;
    throw err;
  }
  assert.equal(hasAgyTokenFile(home), false);
});

// Unit tests for test/helpers/in-process-cli.js and test/helpers/wait-for.js (#1138).

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { getIconMode, isColorEnabled } from '../../src/ansi.js';
import { isAsciiMode } from '../../src/text.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { waitForCondition, waitForEvent } from '../helpers/wait-for.js';

function makeSandbox(t, prefix = 'hm-helper-1138-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(root));
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  const cacheDir = path.join(root, 'cache');
  const backupDir = path.join(root, 'backups');
  for (const d of [home, configDir, cacheDir, backupDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const env = withNoAutoBackup({
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: configDir,
    XDG_CACHE_HOME: cacheDir,
    LOCALAPPDATA: cacheDir,
    APPDATA: configDir,
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: cacheDir,
    HM_BACKUP_DIR: backupDir,
    HM_NO_WELCOME: '1',
    HM_NO_DEPRECATION: '1',
    NO_COLOR: '1',
  });
  return { root, home, configDir, cacheDir, backupDir, env };
}

test('#1138 waitForCondition resolves immediately, polls cleanly, and enforces timeout/abort', async () => {
  assert.equal(await waitForCondition(() => 'ready'), 'ready');

  let ticks = 0;
  const hit = await waitForCondition(
    () => {
      ticks += 1;
      return ticks >= 3 ? { ok: true, ticks } : false;
    },
    { intervalMs: 5, timeoutMs: 1000, label: 'three ticks' }
  );
  assert.deepEqual(hit, { ok: true, ticks: 3 });

  await assert.rejects(
    waitForCondition(() => false, { intervalMs: 5, timeoutMs: 25, label: 'never-ready' }),
    /Timed out after 25ms waiting for never-ready/
  );
  assert.equal(await waitForCondition(() => false, { intervalMs: 5, timeoutMs: 20, throwOnTimeout: false }), false);

  const ac = new AbortController();
  const waitP = waitForCondition(() => false, { intervalMs: 10, timeoutMs: 5000, label: 'abortable', signal: ac.signal });
  setImmediate(() => ac.abort(new Error('cancelled-early')));
  await assert.rejects(waitP, /cancelled-early/);
});

test('#1138 waitForEvent filters events, times out, and cleans up listeners', async () => {
  const emitter = new EventEmitter();
  setImmediate(() => {
    emitter.emit('msg', { id: 1 });
    emitter.emit('msg', { id: 2 });
  });
  const [payload] = await waitForEvent(emitter, 'msg', {
    predicate: (msg) => msg.id === 2,
    timeoutMs: 1000,
  });
  assert.deepEqual(payload, { id: 2 });
  assert.equal(emitter.listenerCount('msg'), 0);

  await assert.rejects(waitForEvent(emitter, 'never', { timeoutMs: 20 }), /Timed out after 20ms waiting for event "never"/);
  assert.equal(emitter.listenerCount('never'), 0);
});

test('#1138 runCliInProcess executes CLI commands, captures stdout/stderr, and restores global state', async (t) => {
  const sb = makeSandbox(t);
  const beforeEnv = { ...process.env };
  const beforeAscii = isAsciiMode();
  const beforeIcon = getIconMode();
  const beforeColor = isColorEnabled();
  const beforeCwd = process.cwd();

  const verRes = await runCliInProcess(['--version'], { env: sb.env, cwd: sb.root });
  assert.equal(verRes.status, 0);
  assert.equal(verRes.signal, null);
  assert.equal(verRes.error, undefined);
  assert.match(verRes.stdout.trim(), /^hm v\d+\.\d+\.\d+/);
  assert.equal(verRes.stderr, '');

  const asciiHelp = await runCliInProcess(['--help', '--ascii'], { env: sb.env });
  assert.equal(asciiHelp.status, 0);
  assert.ok(asciiHelp.stdout.includes('Usage:'));
  assert.equal(/[^\x00-\x7f]/.test(asciiHelp.stdout), false, '--ascii help must fold to 7-bit ASCII');

  const badFlag = await runCliInProcess(['--unknown-flag-1138', '--json'], { env: sb.env });
  assert.equal(badFlag.status, 2);
  const parsedErr = JSON.parse(badFlag.stdout);
  assert.equal(parsedErr.ok, false);

  // Confirm env, cwd, ASCII mode, icon mode, and color state were all restored cleanly.
  assert.deepEqual({ ...process.env }, beforeEnv);
  assert.equal(process.cwd(), beforeCwd);
  assert.equal(isAsciiMode(), beforeAscii);
  assert.equal(getIconMode(), beforeIcon);
  assert.equal(isColorEnabled(), beforeColor);
});

test('#1138 runCliInProcess serializes concurrent invocations without interleaving env or output', async (t) => {
  const sb1 = makeSandbox(t, 'hm-helper-c1-');
  const sb2 = makeSandbox(t, 'hm-helper-c2-');

  const [r1, r2, r3] = await Promise.all([
    runCliInProcess(['config', 'density', 'compact', '--json'], { env: sb1.env }),
    runCliInProcess(['config', 'density', 'comfortable', '--json'], { env: sb2.env }),
    runCliInProcess(['config', '--json'], { env: sb1.env }),
  ]);

  assert.equal(r1.status, 0);
  assert.equal(r2.status, 0);
  assert.equal(r3.status, 0);
  assert.equal(JSON.parse(r3.stdout).config.density, 'compact');

  const check2 = await runCliInProcess(['config', '--json'], { env: sb2.env });
  assert.equal(JSON.parse(check2.stdout).config.density, 'comfortable');
});

test('#1138 runCliInProcess passes node:test V8 IPC frames through without polluting captured stdout', async (t) => {
  const sb = makeSandbox(t, 'hm-helper-v8-');
  const res = await runCliInProcess(['log', '--clear', '--yes', '--json'], { env: sb.env });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.cleared, false);
});

test('#1397: in-process CLI rejects older Node versions before dispatch', async () => {
  const original = Object.getOwnPropertyDescriptor(process.versions, 'node');
  try {
    Object.defineProperty(process.versions, 'node', { value: '24.10.99' });
    const result = await runCliInProcess(['--version']);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^Unsupported: Node\.js v24\.10\.99 detected\..*requires Node\.js >= 26\.0\.0/);
  } finally {
    Object.defineProperty(process.versions, 'node', original);
  }
});

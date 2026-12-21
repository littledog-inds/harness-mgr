import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCommandLifecycles } from '../../scripts/e2e-lifecycle-smoke.mjs';
import { listShellProfileLocations } from '../../src/shell-profiles/scan.js';
import { repairFixture, shellFixture } from '../../scripts/lib/lifecycle-commands.mjs';
import { findIdentityLeaks, hostFingerprint } from '../../scripts/lib/qa-privacy.mjs';

test('#1406: sandbox commands change only fixture state and never emit private data', async () => {
  await runCommandLifecycles();
});

test('#1406: Windows repair fixture strips quotes from both batch parameters', () => {
  const batch = repairFixture(true);
  assert.ok(batch.includes('if "%~1 %~2"=="pm repair"'));
  assert.ok(batch.includes('if "%~1"=="doctor"'));
});

test('#1406: fixture names are ambiguous, explicit accounts and home paths are private', () => {
  for (const user of ['matrix', 'claude', 'work']) {
    const opts = { home: '/home/' + user, user, hostname: '' };
    assert.deepEqual(findIdentityLeaks('matrix [repo] main=claude /fixture/work', opts), []);
    assert.deepEqual(findIdentityLeaks(JSON.stringify({ username: user }), opts), ['user name']);
    assert.deepEqual(findIdentityLeaks(opts.home + '/file', opts), ['home directory']);
  }
});

test('#1406: host fingerprints skip pipes and track oversized file metadata', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fingerprint-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, '.npmrc');
  if (process.platform !== 'win32') {
    assert.equal(spawnSync('mkfifo', [file], { shell: false }).status, 0);
    assert.equal(hostFingerprint(dir)['~/.npmrc'], 'invalid');
    fs.unlinkSync(file);
  }
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.ftruncateSync(fd, 5 * 1024 * 1024);
    const before = hostFingerprint(dir);
    fs.ftruncateSync(fd, 6 * 1024 * 1024);
    assert.notEqual(hostFingerprint(dir)['~/.npmrc'], before['~/.npmrc']);
  } finally {
    fs.closeSync(fd);
  }
});

test('#1406: shell fixtures select a registered profile on Windows and POSIX, including WSL', () => {
  for (const [platform, home] of [['win32', 'C:/sandbox home'], ['linux', '/sandbox home'], ['darwin', '/sandbox home'], ['linux', '/mnt/c/sandbox home']]) {
    const fixture = shellFixture(home, 'sample', platform);
    const selected = listShellProfileLocations({ home, platform }).find((item) => item.id === fixture.id);
    assert.equal(selected?.path, fixture.path);
    assert.equal(fixture.assignment, platform === 'win32' ? "$env:CONTEXT7_API_KEY = 'sample'" : 'export CONTEXT7_API_KEY=sample');
  }
});

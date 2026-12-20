import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir, rmTemp, withTempDir } from '../helpers/tmp.js';
import { HM_BIN, REPO_ROOT, runHm, runHmJson } from '../helpers/cli-runner.js';
import { createFakeTty } from '../helpers/fake-tty.js';
import { createSandbox } from '../helpers/sandbox.js';
import {
  FIXTURES_DIR,
  SNAPSHOTS_DIR,
  TEST_ROOT,
  fixturePath,
  makeFixtureBinary,
  readFixture,
} from '../helpers/fixtures.js';
import { sleep, waitFor } from '../helpers/async.js';

test('#264 tmp helpers: makeTempDir, rmTemp, and withTempDir clean up on success and error', async () => {
  const manual = makeTempDir('hm-tmp-manual-');
  assert.ok(fs.existsSync(manual));
  rmTemp(manual);
  assert.equal(fs.existsSync(manual), false);

  let insideDir = '';
  const result = await withTempDir('hm-tmp-ok-', async (dir) => {
    insideDir = dir;
    assert.ok(fs.existsSync(dir));
    return 42;
  });
  assert.equal(result, 42);
  assert.equal(fs.existsSync(insideDir), false);

  let failedDir = '';
  await assert.rejects(
    () =>
      withTempDir((dir) => {
        failedDir = dir;
        throw new Error('boom');
      }),
    /boom/
  );
  assert.equal(fs.existsSync(failedDir), false);

  await assert.rejects(() => withTempDir('prefix-only'), TypeError);
});

test('#264 sandbox + cli-runner helpers: isolate env and run hm --version / --json', () => {
  const sb = createSandbox({
    prefix: 'hm-cli-sb-',
    baseEnv: {
      ...process.env,
      HM_CACHE_DIR: '/host/leaked-cache',
      HM_BACKUP_DIR: '/host/leaked-backup',
      CODEX_HOME: '/host/leaked-codex',
    },
  });
  try {
    assert.ok(fs.existsSync(sb.home));
    assert.ok(fs.existsSync(sb.configDir));
    assert.ok(fs.existsSync(sb.cacheDir));
    assert.ok(fs.existsSync(sb.backupDir));
    assert.equal(sb.codexHome, path.join(sb.home, '.codex'));
    assert.equal(fs.existsSync(sb.codexHome), false, 'dotfile tests need to create a symlink here');
    assert.ok(fs.existsSync(sb.cwd));
    assert.equal(sb.env.HOME, sb.home);
    assert.equal(sb.env.USERPROFILE, sb.home);
    assert.equal(sb.env.HM_CONFIG_DIR, sb.configDir);
    assert.equal(sb.env.HM_CACHE_DIR, sb.cacheDir);
    assert.equal(sb.env.HM_BACKUP_DIR, sb.backupDir);
    assert.equal(sb.env.CODEX_HOME, sb.codexHome);
    assert.equal(sb.env.NO_COLOR, '1');

    const colorSb = createSandbox({ prefix: 'hm-cli-sb-color-', deleteEnv: ['NO_COLOR'] });
    try {
      assert.equal(colorSb.env.NO_COLOR, undefined);
      assert.equal(colorSb.cwd, colorSb.work);
    } finally {
      colorSb.cleanup();
    }

    assert.ok(fs.existsSync(HM_BIN));
    const ver = runHm(['--version'], { cwd: sb.cwd, env: sb.env });
    assert.equal(ver.status, 0, ver.stderr);
    assert.match(ver.stdout.trim(), /^hm v\d+\.\d+\.\d+/);

    const { data } = runHmJson(['config', '--json'], { cwd: sb.cwd, env: sb.env });
    assert.equal(typeof data, 'object');
    assert.ok(data !== null);

    assert.throws(() => runHmJson(['definitely-unknown-cmd-xyz'], { cwd: sb.cwd, env: sb.env }), /exited/);
  } finally {
    sb.cleanup();
  }
  assert.equal(fs.existsSync(sb.root), false);
});

test('#264 fake-tty helper: captures output, forwards input, and emits resize events', () => {
  const tty = createFakeTty({ cols: 100, rows: 30 });
  assert.equal(tty.stdin.isTTY, true);
  assert.equal(tty.stdout.isTTY, true);
  assert.equal(tty.stdout.columns, 100);
  assert.equal(tty.stdout.rows, 30);

  tty.stdin.setRawMode(true);
  assert.equal(tty.stdin.isRaw, true);
  assert.equal(tty.stdin.resume(), tty.stdin);
  assert.equal(tty.stdin.pause(), tty.stdin);
  assert.equal(tty.stdin.ref(), tty.stdin);
  assert.equal(tty.stdin.unref(), tty.stdin);
  assert.equal(tty.stdin.setEncoding('utf8'), tty.stdin);

  const received = [];
  tty.stdin.on('data', (chunk) => received.push(chunk));
  tty.write('j');
  tty.write(Buffer.from('q'));
  assert.deepEqual(received, ['j', 'q']);

  tty.stdout.write('hello ');
  tty.stdout.write(Buffer.from('world'));
  assert.equal(tty.getOutput(), 'hello world');
  tty.clearOutput();
  assert.equal(tty.getOutput(), '');

  let resized = 0;
  tty.stdout.on('resize', () => {
    resized++;
  });
  tty.resize(80, 24);
  assert.equal(resized, 1);
  assert.equal(tty.stdout.columns, 80);
  assert.equal(tty.stdout.rows, 24);
});

test('#264 fixtures helper: resolves fixtures, snapshots, and creates cross-platform stubs', async () => {
  assert.equal(TEST_ROOT, path.join(REPO_ROOT, 'test'));
  assert.equal(FIXTURES_DIR, path.join(TEST_ROOT, 'fixtures'));
  assert.ok(fs.existsSync(fixturePath('ci-triage-842', 'ebusy-flake.txt')));
  assert.ok(readFixture('ci-triage-842', 'ebusy-flake.txt').length > 0);
  assert.ok(fs.existsSync(SNAPSHOTS_DIR));

  await withTempDir('hm-fix-bin-', (dir) => {
    const winBin = makeFixtureBinary(dir, 'claude', '2.0.0 (Claude Code)', { platform: 'win32' });
    assert.ok(winBin.endsWith('claude.cmd'));
    assert.match(fs.readFileSync(winBin, 'utf8'), /@echo off\r\necho\(2\.0\.0 \^\(Claude Code\^\)/);

    const posixBin = makeFixtureBinary(dir, 'codex', "2.0.0 (Claude Code) 'beta'", { platform: 'linux' });
    assert.ok(posixBin.endsWith('codex'));
    if (process.platform !== 'win32') {
      const syntaxCheck = spawnSync('/bin/sh', ['-n', posixBin], { encoding: 'utf8', shell: false });
      assert.equal(syntaxCheck.status, 0, syntaxCheck.stderr);
      const runOut = spawnSync(posixBin, [], { encoding: 'utf8', shell: false });
      assert.equal(runOut.status, 0, runOut.stderr);
      assert.equal(runOut.stdout.trim(), "2.0.0 (Claude Code) 'beta'");
    }

    const customBin = makeFixtureBinary(dir, 'custom', 'unused', {
      platform: 'linux',
      body: '#!/bin/sh\necho custom-body\n',
    });
    assert.match(fs.readFileSync(customBin, 'utf8'), /echo custom-body/);
  });
});

test('#264 async helpers: sleep and waitFor resolve on truthy and fail clearly on timeout', async () => {
  await sleep(5);
  let count = 0;
  const val = await waitFor(
    async () => {
      count++;
      return count >= 3 ? 'ready' : false;
    },
    { timeoutMs: 2000, intervalMs: 5, label: 'counter' }
  );
  assert.equal(val, 'ready');

  await assert.rejects(
    () =>
      waitFor(
        () => {
          throw new Error('still busy');
        },
        { timeoutMs: 30, intervalMs: 5, label: 'busy-check' }
      ),
    /waitFor timed out after 30ms waiting for busy-check \(last error: still busy\)/
  );

  // Deadline is enforced even when awaiting a slow/hanging predicate promise
  await assert.rejects(
    () => waitFor(() => sleep(250).then(() => true), { timeoutMs: 15, intervalMs: 5, label: 'slow-predicate' }),
    /waitFor timed out after 15ms waiting for slow-predicate/
  );
});

test('#264 layout guard: no flat test/*.test.js files, snapshots present, and zero stale test refs', () => {
  const flatTests = fs
    .readdirSync(TEST_ROOT, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.test.js'))
    .map((d) => d.name);
  assert.deepEqual(flatTests, [], `Unexpected flat test files under test/: ${flatTests.join(', ')}`);

  const expectedSnaps = [
    'discover-skills-120x34.snap',
    'installed-ascii-120x34.snap',
    'installed-compact-60x18.snap',
    'installed-full-120x34.snap',
    'installed-simple-80x24.snap',
  ];
  for (const snap of expectedSnaps) {
    assert.ok(fs.existsSync(path.join(SNAPSHOTS_DIR, snap)), `Missing snapshot ${snap}`);
  }

  const scanTargets = [path.join(REPO_ROOT, 'package.json')];
  for (const dir of ['scripts', '.github']) {
    const absDir = path.join(REPO_ROOT, dir);
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (ent.isFile() && /\.(?:mjs|js|yml|yaml|json)$/.test(ent.name)) scanTargets.push(p);
      }
    };
    walk(absDir);
  }

  const testRefRe = /\btest\/[A-Za-z0-9_./-]+\.test\.js\b/g;
  const broken = [];
  for (const file of scanTargets) {
    const content = fs.readFileSync(file, 'utf8');
    for (const match of content.matchAll(testRefRe)) {
      const ref = match[0];
      if (!fs.existsSync(path.join(REPO_ROOT, ref))) {
        broken.push(`${path.relative(REPO_ROOT, file)} -> ${ref}`);
      }
    }
  }
  assert.deepEqual(broken, [], `Broken test path references:\n${broken.join('\n')}`);
});

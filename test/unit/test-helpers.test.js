import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { isolateCoordProfile } from '../helpers/coord-ancestors.js';
import path from 'node:path';
import { getCacheDir } from '../../src/platform-dirs.js';
import { createSandbox, isolateProcessEnv, makeTempDir, writeFileEnsure } from '../helpers/sandbox.js';
import { HM_BIN, REPO_ROOT, runHm, runHmJson } from '../helpers/run-hm.js';
import { createFakePathDir, writeFakeBin } from '../helpers/fake-bin.js';
import { createMockTty } from '../helpers/mock-tty.js';

test('helpers/sandbox creates isolated dirs, config, env, and cleans up via t.after', (t) => {
  const sb = createSandbox(t, {
    prefix: 'hm-helper-sb-',
    config: { detectDesktopApps: false },
    extraEnv: { HM_EXTRA_FLAG: 'yes' },
    deleteEnv: ['HM_NO_WELCOME'],
  });

  assert.ok(fs.existsSync(sb.homeDir));
  assert.ok(fs.existsSync(sb.configDir));
  assert.ok(fs.existsSync(sb.backupDir));
  assert.ok(fs.existsSync(sb.work));
  assert.equal(sb.env.HOME, sb.homeDir);
  assert.equal(sb.env.USERPROFILE, sb.homeDir);
  assert.equal(sb.env.HM_CONFIG_DIR, sb.configDir);
  assert.equal(sb.env.HM_EXTRA_FLAG, 'yes');
  assert.equal(sb.env.HM_NO_AUTO_BACKUP, '1');
  assert.equal(Object.hasOwn(sb.env, 'HM_NO_WELCOME'), false);

  const cfg = JSON.parse(fs.readFileSync(path.join(sb.configDir, 'config.json'), 'utf8'));
  assert.equal(cfg.detectDesktopApps, false);

  const written = sb.writeFile('nested/hello.txt', 'world');
  assert.equal(written, path.join(sb.homeDir, 'nested', 'hello.txt'));
  assert.equal(fs.readFileSync(written, 'utf8'), 'world');

  const tmp = makeTempDir(t, 'hm-helper-tmp-');
  const ensured = writeFileEnsure(path.join(tmp, 'a', 'b.txt'), 'ok');
  assert.equal(fs.readFileSync(ensured, 'utf8'), 'ok');
});

test('helpers/sandbox keeps the same cache when a child drops HM_CACHE_DIR', (t) => {
  const sb = createSandbox(t, { deleteEnv: ['HM_CACHE_DIR'] });
  assert.equal(Object.hasOwn(sb.env, 'HM_CACHE_DIR'), false);
  assert.equal(getCacheDir({ env: sb.env }), sb.cacheDir);
  assert.equal(sb.env.XDG_CACHE_HOME, sb.xdgCacheHome);
});

test('helpers/sandbox isolateProcessEnv keeps the same cache without HM_CACHE_DIR', (t) => {
  const iso = isolateProcessEnv((restore) => t.after(restore));
  assert.equal(getCacheDir(), iso.cacheDir);
  delete process.env.HM_CACHE_DIR;
  assert.equal(getCacheDir(), iso.cacheDir);
  assert.ok(fs.statSync(iso.cacheDir).isDirectory());
});

test('helpers/sandbox isolateProcessEnv isolates and restores process.env cleanly', () => {
  const prevHome = process.env.HOME;
  let capturedRestore;
  const iso = isolateProcessEnv((fn) => {
    capturedRestore = fn;
  }, { prefix: 'hm-iso-helper-', extraEnv: { HM_TEST_ISO: '1' } });

  assert.equal(process.env.HOME, iso.homeDir);
  assert.equal(process.env.HM_CONFIG_DIR, iso.configDir);
  assert.equal(process.env.HM_TEST_ISO, '1');

  capturedRestore();
  assert.equal(process.env.HOME, prevHome);
  assert.equal(Object.hasOwn(process.env, 'HM_TEST_ISO'), false);
  assert.equal(fs.existsSync(iso.root), false);
});

test('helpers/run-hm runs bin/hm.js and parses JSON output', (t) => {
  assert.ok(fs.existsSync(HM_BIN));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'package.json')));

  const sb = createSandbox(t, 'hm-helper-run-');
  const ver = runHm(['--version'], sb);
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(ver.code, 0);
  assert.match(ver.stdout.trim(), /\d+\.\d+\.\d+/);

  const st = runHmJson(['status', '--json', '--offline'], sb);
  assert.equal(st.status, 0);
  assert.equal(typeof st.json, 'object');
  assert.ok(st.json !== null);
});

test('helpers/fake-bin creates POSIX and Windows fake binaries with requested modes', (t) => {
  const dir = makeTempDir(t, 'hm-helper-bin-');

  const posixExec = writeFakeBin(dir, 'mytool', { platform: 'linux', stdout: 'hi', exitCode: 0 });
  assert.equal(path.basename(posixExec), 'mytool');
  assert.match(fs.readFileSync(posixExec, 'utf8'), /^#!\/bin\/sh/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(posixExec).mode & 0o111, 0o111);
  }

  const posixNonExec = writeFakeBin(dir, 'noexec', { platform: 'linux', executable: false });
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(posixNonExec).mode & 0o111, 0);
  }

  const winCmd = writeFakeBin(dir, 'wintool', { platform: 'win32', stdout: 'ok', exitCode: 2 });
  assert.equal(path.basename(winCmd), 'wintool.cmd');
  assert.match(fs.readFileSync(winCmd, 'utf8'), /exit \/b 2/);

  const winExe = writeFakeBin(dir, 'cargo.exe', { platform: 'win32' });
  assert.equal(path.basename(winExe), 'cargo.exe');
  assert.equal(fs.readFileSync(winExe, 'utf8'), 'MZ');

  const pathBundle = createFakePathDir(t, ['git', 'node'], { platform: 'linux' });
  assert.equal(pathBundle.pathEnv, pathBundle.binDir);
  assert.ok(fs.existsSync(pathBundle.bins.git));
  assert.ok(fs.existsSync(pathBundle.bins.node));
});

test('helpers/mock-tty captures output, dispatches keypresses, and resizes', () => {
  const tty = createMockTty({ cols: 90, rows: 24 });
  assert.equal(tty.stdin.isTTY, true);
  assert.equal(tty.stdout.columns, 90);
  assert.equal(tty.stdout.rows, 24);

  tty.stdin.setRawMode(true);
  assert.equal(tty.stdin.isRaw, true);

  const keys = [];
  tty.stdin.on('keypress', (s, k) => keys.push([s, k?.name]));
  tty.sendKey('q', { name: 'q' });
  assert.deepEqual(keys, [['q', 'q']]);

  tty.stdout.write('hello');
  assert.equal(tty.getOutput(), 'hello');
  tty.clearOutput();
  assert.equal(tty.getOutput(), '');

  let resized = false;
  tty.stdout.on('resize', () => {
    resized = true;
  });
  tty.resize(120, 40);
  assert.equal(resized, true);
  assert.equal(tty.stdout.columns, 120);
  assert.equal(tty.stdout.rows, 40);

  // Large writes (128 KiB+) are drained immediately without backpressure stalls.
  const largeOk = tty.stdout.write('A'.repeat(128 * 1024));
  assert.equal(largeOk, true);
  assert.equal(tty.getOutput().length, 128 * 1024);
  tty.clearOutput();
  assert.equal(tty.getOutput(), '');
});

test('helpers/fake-bin preserves literal multiline, blank lines, and shell metacharacters', (t) => {
  const dir = makeTempDir(t, 'hm-helper-bin-lit-');
  const literalOut = 'alpha\n\n$HOME & %PATH% | <tag>';
  const literalErr = 'err1\n\n$USER';

  if (process.platform === 'win32') {
    const cmdBin = writeFakeBin(dir, 'litcmd', { platform: 'win32', stdout: literalOut, stderr: literalErr, exitCode: 3 });
    const run = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', cmdBin], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(run.status, 3, run.stderr);
    assert.equal(run.stdout.replace(/\r\n/g, '\n'), `${literalOut}\n`);
    assert.equal(run.stderr.replace(/\r\n/g, '\n'), `${literalErr}\n`);
  } else {
    const shBin = writeFakeBin(dir, 'litsh', { platform: 'linux', stdout: literalOut, stderr: literalErr, exitCode: 3 });
    const run = spawnSync(shBin, [], { encoding: 'utf8', shell: false });
    assert.equal(run.status, 3, run.stderr);
    assert.equal(run.stdout, `${literalOut}\n`);
    assert.equal(run.stderr, `${literalErr}\n`);

    const winCmdPreview = writeFakeBin(dir, 'winprev', { platform: 'win32', stdout: literalOut, stderr: literalErr, exitCode: 3 });
    const winBody = fs.readFileSync(winCmdPreview, 'utf8');
    assert.match(winBody, /echo\./);
    assert.match(winBody, />&2 echo\(/);
  }
});

test('helpers/run-hm forwards input and timeout options from second argument', (t) => {
  const sb = createSandbox(t, 'hm-helper-run-opts-');
  const res = runHm(['--version'], { ...sb, input: 'n\n', timeout: 15_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout.trim(), /\d+\.\d+\.\d+/);
});

test('coordination profile is private and shared with the CLI child', (t) => {
  const parent = makeTempDir(t, 'hm-profile-');
  const args = isolateCoordProfile(t, parent);
  const profile = os.userInfo().homedir;
  assert.equal(path.dirname(profile), parent);
  const child = spawnSync(process.execPath, [...args, '-p', "require('node:os').userInfo().homedir"], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), profile);
});

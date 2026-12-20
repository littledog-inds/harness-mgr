// Issue #483: core/UI boundary, consolidated lock/process primitives, pruned dead exports.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as ansi from '../src/ansi.js';
import * as text from '../src/text.js';
import * as fsSafe from '../src/fs-safe.js';
import { terminateChildProcess } from '../src/subprocess.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (rel) => fs.readFileSync(path.resolve(ROOT, rel), 'utf8');

function listSources(dir = 'src') {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return listSources(rel);
    return e.name.endsWith('.js') ? [rel] : [];
  });
}

/** Static `import`/`export ... from` statements as `{ names, spec }`. */
function staticImports(rel) {
  const re = /^(?:import|export)\s+(?:\{([^}]*)\}|\*[^'"]*?|\w+)\s*from\s*['"]([^'"]+)['"]/gm;
  const source = read(rel);
  const sideEffects = [...source.matchAll(/^import\s*['"]([^'"]+)['"]/gm)].map((m) => ({ names: [], spec: m[1] }));
  return sideEffects.concat(
    [...source.matchAll(re)].map((m) => ({
      names: (m[1] || '')
        .split(',')
        .map((n) => n.trim().split(/\s+as\s+/)[0])
        .filter(Boolean),
      spec: m[2],
    }))
  );
}

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-483-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function deadPid() {
  return spawnSync(process.execPath, ['-e', ''], { shell: false }).pid;
}

// ── src/text.js ──────────────────────────────────────────────────────────────

test('ansi.js re-exports the pure text helpers from text.js', () => {
  for (const name of [
    'stripAnsi',
    'sanitizeText',
    'visibleLength',
    'truncateVisible',
    'asciiVerbatim',
    'asciiVerbatimData',
    'asciiSafe',
    'asciiFold',
    'sanitizeTextKeepVerbatim',
    'segmentGraphemes',
    'graphemeDisplayWidth',
    'isAsciiMode',
  ]) {
    assert.equal(typeof text[name], 'function', name);
    assert.equal(ansi[name], text[name], name);
  }
});

test('text.js has no imports, so core modules do not pull in UI code through it', () => {
  assert.deepEqual(staticImports('src/text.js'), []);
});

test('text.js helpers work without the UI layer', () => {
  assert.equal(text.stripAnsi('\x1b[31mred\x1b[0m'), 'red');
  assert.equal(text.sanitizeText('a\x07b\tc'), 'ab  c');
  assert.equal(text.visibleLength('\x1b[1m中a\x1b[0m'), 3);
  assert.equal(text.stripAnsi(text.truncateVisible('abcdef', 4)), 'abc…');
});

test('ASCII text mode set through ansi.js applies to text.js', () => {
  try {
    ansi.setAsciiMode(true);
    assert.equal(text.isAsciiMode(), true);
    assert.equal(text.asciiSafe('a — b'), 'a -- b');
    assert.equal(text.stripAnsi(text.truncateVisible('abcdefgh', 5)), 'ab...');
  } finally {
    ansi.setAsciiMode(false);
  }
  assert.equal(text.asciiSafe('a — b'), 'a — b');
});

test('truncateVisible follows the icon mode set through ansi.js', () => {
  const before = ansi.getIconMode();
  try {
    ansi.setIconMode('ascii');
    assert.equal(text.stripAnsi(text.truncateVisible('abcdef', 4)), 'abc.');
  } finally {
    ansi.setIconMode(before);
  }
});

test('no non-UI module imports ansi.js only for pure text helpers', () => {
  const pure = new Set(Object.keys(text));
  const offenders = [];
  for (const rel of listSources()) {
    if (/^src\/(tui|cli)(\/|\.js$)/.test(rel) || rel === 'src/ansi.js') continue;
    for (const { names, spec } of staticImports(rel)) {
      if (!/(^|\/)ansi\.js$/.test(spec)) continue;
      const leaked = names.filter((n) => pure.has(n));
      if (leaked.length) offenders.push(`${rel}: ${leaked.join(', ')}`);
    }
  }
  assert.deepEqual(offenders, []);
});

// ── src/bug-report.js ────────────────────────────────────────────────────────

test('cli/bug-report.js and the headless bug-report module import nothing from tui/', () => {
  for (const rel of ['src/cli/bug-report.js', 'src/bug-report.js', 'src/safe-env.js']) {
    const tui = staticImports(rel).filter(({ spec }) => /(^|\/)tui(\/|\.js$)/.test(spec));
    assert.deepEqual(tui, [], rel);
    assert.doesNotMatch(read(rel), /import\([^)]*tui\//, rel);
  }
});

test('tui/bug-report.js still exposes the headless bug-report API', async () => {
  const core = await import('../src/bug-report.js');
  const tui = await import('../src/tui/bug-report.js');
  for (const name of ['buildBugReportDraft', 'submitBugReportViaGh', 'openBugReportInBrowser', 'resolveSafeGhExecutable']) {
    assert.equal(tui[name], core[name], name);
  }
});

// ── src/fs-safe.js primitives ────────────────────────────────────────────────

test('sleepSyncMs blocks for about the requested time and ignores invalid input', () => {
  const start = process.hrtime.bigint();
  fsSafe.sleepSyncMs(30);
  assert.ok(Number(process.hrtime.bigint() - start) / 1e6 >= 20);
  for (const bad of [0, -5, NaN, Infinity, undefined]) fsSafe.sleepSyncMs(bad);
});

test('isPidAlive: own pid is alive; dead, zero, negative, and non-integer pids are not', () => {
  assert.equal(fsSafe.isPidAlive(process.pid), true);
  assert.equal(fsSafe.isPidAlive(deadPid()), false);
  for (const bad of [0, -1, 1.5, NaN, '12', null]) assert.equal(fsSafe.isPidAlive(bad), false, String(bad));
});

test('readRegularFileNoFollowSafe reads a regular file, bounded', (t) => {
  const file = path.join(tmpDir(t), 'f');
  fs.writeFileSync(file, 'abcdef');
  const full = fsSafe.readRegularFileNoFollowSafe(file);
  assert.equal(full.status, 'ok');
  assert.equal(full.raw, 'abcdef');
  assert.ok(full.st.isFile());
  assert.equal(fsSafe.readRegularFileNoFollowSafe(file, { maxBytes: 3 }).raw, 'abc');
});

test('readRegularFileNoFollowSafe reports missing files and refuses non-files', (t) => {
  const dir = tmpDir(t);
  assert.equal(fsSafe.readRegularFileNoFollowSafe(path.join(dir, 'nope')).status, 'missing');
  assert.notEqual(fsSafe.readRegularFileNoFollowSafe(dir).status, 'ok');
});

test('readRegularFileNoFollowSafe refuses a symlink', { skip: process.platform === 'win32' }, (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'target'), 'secret');
  fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'));
  const res = fsSafe.readRegularFileNoFollowSafe(path.join(dir, 'link'));
  assert.equal(res.status, 'invalid');
  assert.equal(res.raw, null);
});

test('acquireFileLock writes a 0600 owner record and release removes it', (t) => {
  const lockPath = path.join(tmpDir(t), 'x.lock');
  const lock = fsSafe.acquireFileLock(lockPath, { timeoutMs: 0 });
  assert.equal(lock.ok, true);
  const owner = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.ok(owner.token);
  if (process.platform !== 'win32') assert.equal(fs.statSync(lockPath).mode & 0o777, 0o600);
  lock.release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('acquireFileLock times out on a held lock and leaves it in place', (t) => {
  const lockPath = path.join(tmpDir(t), 'x.lock');
  const first = fsSafe.acquireFileLock(lockPath, { timeoutMs: 0 });
  const held = fs.readFileSync(lockPath, 'utf8');
  const second = fsSafe.acquireFileLock(lockPath, { timeoutMs: 40, retryMs: 10 });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'timeout');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), held);
  first.release();
});

test('acquireFileLock retries at once when reclaim removes the stale lock', (t) => {
  const lockPath = path.join(tmpDir(t), 'x.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), token: 'old' }));
  const lock = fsSafe.acquireFileLock(lockPath, {
    timeoutMs: 0,
    reclaim: () => {
      fs.unlinkSync(lockPath);
      return true;
    },
  });
  assert.equal(lock.ok, true);
  lock.release();
});

test('acquireFileLock reports non-contention errors', (t) => {
  const res = fsSafe.acquireFileLock(path.join(tmpDir(t), 'no-dir', 'x.lock'), { timeoutMs: 0 });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'error');
  assert.equal(res.error.code, 'ENOENT');
});

test('release never removes a lock that another owner replaced', (t) => {
  const lockPath = path.join(tmpDir(t), 'x.lock');
  const lock = fsSafe.acquireFileLock(lockPath, { timeoutMs: 0 });
  const other = JSON.stringify({ pid: process.pid, token: 'someone-else' });
  fs.writeFileSync(lockPath, other);
  lock.release();
  assert.equal(fs.readFileSync(lockPath, 'utf8'), other);
});

test('sleep and filesystem lock primitives each have a single implementation', () => {
  const sources = listSources();
  const sleepOwners = sources.filter(rel => /^(export )?function sleepSyncMs\b/m.test(read(rel)));
  assert.deepEqual(sleepOwners, ['src/file-lock.js']);
  const offenders = sources.filter(rel => rel !== 'src/fs-safe.js' &&
    /^(export )?function (isPidAlive\w*|acquireFileLock|releaseOwnedLock)\b/m.test(read(rel)));
  assert.deepEqual(offenders, []);
});

// ── process-tree kills ───────────────────────────────────────────────────────

function fakeChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.kill = (sig) => child.signals.push(sig);
  return child;
}

test('terminateChildProcess graceMs: SIGTERM to the group, then SIGKILL', async () => {
  const calls = [];
  const processKill = (pid, sig) => (calls.push([pid, sig]), true);
  terminateChildProcess(fakeChild(), { isWin: false, graceMs: 5, processKill });
  assert.deepEqual(calls, [[-4242, 'SIGTERM']]);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(calls.slice(1), [[-4242, 0], [-4242, 'SIGKILL']]);
});

test('terminateChildProcess graceMs: no SIGKILL after the leader exits', async () => {
  const calls = [];
  const child = fakeChild();
  terminateChildProcess(child, { isWin: false, graceMs: 5, processKill: (pid, sig) => (calls.push(sig), true) });
  child.exitCode = 0;
  child.emit('exit', 0);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(calls, ['SIGTERM']);
});

test('terminateChildProcess sync on Windows runs taskkill /T /F and falls back to child.kill', () => {
  const runs = [];
  const child = fakeChild();
  terminateChildProcess(child, {
    isWin: true,
    sync: true,
    timeoutMs: 3000,
    resolveWindowsTaskkillExe: () => 'C:\\Windows\\System32\\taskkill.exe',
    spawnSyncFn: (cmd, args, opts) => (runs.push({ cmd, args, opts }), { status: 1 }),
  });
  assert.deepEqual(runs[0].args, ['/PID', '4242', '/T', '/F']);
  assert.equal(runs[0].opts.shell, false);
  assert.equal(runs[0].opts.timeout, 3000);
  assert.deepEqual(child.signals, ['SIGKILL']);
});

test('updater.js (and src/updater/*) and cli/shared.js do not run taskkill or signal process groups for kills', () => {
  const updaterDir = path.join(ROOT, 'src', 'updater');
  const updaterFiles = [
    'src/updater.js',
    ...fs
      .readdirSync(updaterDir)
      .filter((name) => name.endsWith('.js'))
      .sort()
      .map((name) => `src/updater/${name}`),
  ];
  let updaterCombined = '';
  for (const rel of updaterFiles) {
    const src = read(rel);
    updaterCombined += `${src}\n`;
    assert.doesNotMatch(src, /['"]\/T['"],\s*['"]\/F['"]/, rel);
    assert.doesNotMatch(src, /process\.kill\(-[^)]*SIG/, rel);
  }
  assert.match(updaterCombined, /terminateChildProcess/, 'src/updater');

  const sharedSrc = read('src/cli/shared.js');
  assert.doesNotMatch(sharedSrc, /['"]\/T['"],\s*['"]\/F['"]/, 'src/cli/shared.js');
  assert.doesNotMatch(sharedSrc, /process\.kill\(-[^)]*SIG/, 'src/cli/shared.js');
  assert.match(sharedSrc, /terminateChildProcess/, 'src/cli/shared.js');
});

// ── dead exports / public API ────────────────────────────────────────────────

test('dead exports are pruned', async () => {
  const fixers = await import('../src/doctor-fixers.js');
  assert.equal(fixers.redactStructuredConfigForDiff, undefined);
  assert.equal(typeof fixers.buildRedactedUnifiedDiff, 'function');
});

test('public entry points still load with their exports', async () => {
  const api = await import('../src/api.js');
  const contracts = await import('../src/json-contracts.js');
  assert.ok(Object.keys(api).length > 0);
  assert.ok(Object.keys(contracts).length > 0);
});

// ── review follow-ups ────────────────────────────────────────────────────────

for (const [mode, opts] of [
  ['sync', { sync: true }],
  ['graceMs', { graceMs: 5 }],
]) {
  test(`terminateChildProcess ${mode} never signals the OS for a fake child`, async (t) => {
    const osKill = t.mock.method(process, 'kill', () => true);
    for (const isWin of [false, true]) {
      const child = fakeChild();
      const runs = [];
      terminateChildProcess(child, {
        ...opts,
        isWin,
        isRealSpawn: false,
        resolveWindowsTaskkillExe: () => 'C:\\Windows\\System32\\taskkill.exe',
        spawnSyncFn: (...a) => (runs.push(a), { status: 0 }),
      });
      assert.equal(child.signals.length, 1, `isWin=${isWin}`);
      assert.equal(runs.length, 0, `isWin=${isWin}`);
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(osKill.mock.callCount(), 0);
  });
}

test('readRegularFileNoFollowSafe says when it truncated the file', (t) => {
  const file = path.join(tmpDir(t), 'f');
  fs.writeFileSync(file, 'abcdef');
  assert.equal(fsSafe.readRegularFileNoFollowSafe(file).truncated, false);
  assert.equal(fsSafe.readRegularFileNoFollowSafe(file, { maxBytes: 3 }).truncated, true);
  assert.equal(fsSafe.readRegularFileNoFollowSafe(file, { maxBytes: 6, skipTruncated: true }).raw, 'abcdef');
  const read = t.mock.method(fs, 'readSync');
  const skipped = fsSafe.readRegularFileNoFollowSafe(file, { maxBytes: 5, skipTruncated: true });
  assert.equal(skipped.truncated, true);
  assert.equal(skipped.raw, '');
  assert.equal(read.mock.callCount(), 0);
});

test('dotfiles keeps a live lock whose record is too large to read in full', async (t) => {
  const { unlinkDotfiles } = await import('../src/dotfiles.js');
  const home = tmpDir(t);
  const configDir = path.join(home, 'cfg');
  fs.mkdirSync(configDir);
  const lockPath = path.join(configDir, 'dotfiles.lock');
  const record = JSON.stringify({ pid: process.pid, token: 'live', pad: 'x'.repeat(2_000_000) });
  fs.writeFileSync(lockPath, record);
  const old = new Date(Date.now() - 24 * 60 * 60 * 1000);
  fs.utimesSync(lockPath, old, old);
  unlinkDotfiles({ homeDir: home, configDir, lockTimeoutMs: 0 });
  assert.equal(fs.readFileSync(lockPath, 'utf8'), record);
});

test('the import scan sees side-effect imports', (t) => {
  const file = path.join(tmpDir(t), 'm.js');
  fs.writeFileSync(file, "import './ansi.js';\nimport { a } from './b.js';\n");
  assert.deepEqual(staticImports(file).map((i) => i.spec).sort(), ['./ansi.js', './b.js']);
});

test('dotfiles recovers an oversized lock whose owner is dead', async (t) => {
  const { unlinkDotfiles } = await import('../src/dotfiles.js');
  const home = tmpDir(t);
  const configDir = path.join(home, 'cfg');
  fs.mkdirSync(configDir);
  const lockPath = path.join(configDir, 'dotfiles.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), token: 'dead', pad: 'x'.repeat(10_000) }));
  unlinkDotfiles({ homeDir: home, configDir, lockTimeoutMs: 0 });
  assert.equal(fs.existsSync(lockPath), false);
});

test('acquireFileLock never sleeps past its timeout', (t) => {
  const lockPath = path.join(tmpDir(t), 'x.lock');
  const first = fsSafe.acquireFileLock(lockPath, { timeoutMs: 0 });
  const start = Date.now();
  assert.equal(fsSafe.acquireFileLock(lockPath, { timeoutMs: 20, retryMs: 5000 }).ok, false);
  assert.ok(Date.now() - start < 2000);
  first.release();
});

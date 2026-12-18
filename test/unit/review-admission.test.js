// #537: only one pre-commit review per worktree + HEAD may be admitted at a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  acquireReviewAdmission,
  readReviewRoundState,
  recordBlockedReviewRound,
  resolveReviewRoundDir,
} from '../../scripts/adversarial-review.mjs';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const SCRIPT = fileURLToPath(new URL('../../scripts/adversarial-review.mjs', import.meta.url));
const HEAD = '1'.repeat(40);
const POSIX_ONLY = { skip: process.platform === 'win32' ? 'POSIX fake CLI and signals' : false };
const FAST = { heartbeatMs: 25, leaseMs: 400 };

function tmpDir(t, beforeRemove = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-admit-'));
  t.after(() => {
    beforeRemove();
    return rmTemp(dir);
  });
  return dir;
}

const claimDir = (gitDir) => path.join(gitDir, 'hm-review-admission');
const claims = (gitDir) => (fs.existsSync(claimDir(gitDir)) ? fs.readdirSync(claimDir(gitDir)) : []);

function plantClaim(gitDir, { scope = 'f'.repeat(12), pid = 12345 } = {}) {
  fs.mkdirSync(claimDir(gitDir), { recursive: true });
  const file = path.join(claimDir(gitDir), `${HEAD}.${scope}.${pid}.${'a'.repeat(16)}.claim`);
  fs.writeFileSync(file, '', { mode: 0o600 });
  return file;
}

test('admission is exclusive per HEAD and released cleanly', async (t) => {
  const gitDir = tmpDir(t);
  const first = await acquireReviewAdmission(gitDir, HEAD, FAST);
  assert.equal(first.status, 'held');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(claimDir(gitDir), claims(gitDir)[0])).mode & 0o777, 0o600);
  }
  assert.equal((await acquireReviewAdmission(gitDir, HEAD, FAST)).status, 'busy');

  const otherHead = await acquireReviewAdmission(gitDir, '2'.repeat(40), FAST);
  assert.equal(otherHead.status, 'held', 'a different HEAD is independent');
  otherHead.release();

  first.release();
  first.release();
  assert.deepEqual(claims(gitDir), []);
  const again = await acquireReviewAdmission(gitDir, HEAD, FAST);
  assert.equal(again.status, 'held');
  again.release();
});

test('simultaneous contenders never admit more than one', async (t) => {
  const gitDir = tmpDir(t);
  const results = await Promise.all(Array.from({ length: 6 }, () => acquireReviewAdmission(gitDir, HEAD, FAST)));
  const held = results.filter((r) => r.status === 'held');
  assert.equal(held.length, 1);
  held[0].release();
});

test('a contender that ties withdraws, backs off, and retries', async (t) => {
  const gitDir = tmpDir(t);
  const realWrite = fs.writeFileSync;
  let rival = null;
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    realWrite(file, ...rest);
    if (rival || !String(file).endsWith('.claim')) return;
    rival = path.join(claimDir(gitDir), `${HEAD}.${'f'.repeat(12)}.1.${'b'.repeat(16)}.claim`);
    realWrite(rival, '');
    setImmediate(() => fs.rmSync(rival, { force: true }));
  });
  const got = await acquireReviewAdmission(gitDir, HEAD, FAST);
  assert.equal(got.status, 'held');
  assert.ok(rival, 'the tie path ran');
  assert.equal(claims(gitDir).length, 1);
  got.release();
});

test('a foreign-namespace claim with a live heartbeat is never taken over', async (t) => {
  const gitDir = tmpDir(t);
  const file = plantClaim(gitDir);
  let tick = Date.now();
  const beat = setInterval(() => {
    tick += 1000;
    fs.utimesSync(file, new Date(tick), new Date(tick));
  }, 20);
  t.after(() => clearInterval(beat));
  assert.equal((await acquireReviewAdmission(gitDir, HEAD, FAST)).status, 'busy');
  assert.ok(fs.existsSync(file));
});

test('a foreign-namespace claim without a heartbeat is reclaimed after the lease, whatever its clock says', async (t) => {
  for (const skewMs of [-3_600_000, 3_600_000]) {
    const gitDir = tmpDir(t);
    const file = plantClaim(gitDir);
    const at = new Date(Date.now() + skewMs);
    fs.utimesSync(file, at, at);
    const started = Date.now();
    const got = await acquireReviewAdmission(gitDir, HEAD, FAST);
    assert.equal(got.status, 'held');
    assert.ok(Date.now() - started >= FAST.leaseMs - 20, 'must observe a full lease first');
    assert.ok(!fs.existsSync(file));
    got.release();
  }
});

test('a holder that loses its claim is told', async (t) => {
  const gitDir = tmpDir(t);
  let lost = 0;
  const got = await acquireReviewAdmission(gitDir, HEAD, { ...FAST, onLost: () => (lost += 1) });
  t.after(() => got.release());
  assert.equal(got.isHeld(), true);
  fs.unlinkSync(path.join(claimDir(gitDir), claims(gitDir)[0]));
  assert.equal(got.isHeld(), false);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(lost, 1);
});

test('unusable admission directory fails closed', async (t) => {
  const gitDir = tmpDir(t);
  fs.writeFileSync(claimDir(gitDir), 'not a directory');
  assert.equal((await acquireReviewAdmission(gitDir, HEAD, FAST)).status, 'error');
});

test('a git dir that cannot hold a claim is an error, not "busy"', async (t) => {
  const root = tmpDir(t);
  const missing = await acquireReviewAdmission(path.join(root, 'nope'), HEAD, FAST);
  assert.equal(missing.status, 'error');
  assert.match(missing.message, /ENOENT/);
  if (process.platform === 'win32' || process.getuid() === 0) return;
  const readOnly = path.join(root, 'ro');
  fs.mkdirSync(readOnly, { mode: 0o500 });
  const denied = await acquireReviewAdmission(readOnly, HEAD, FAST);
  assert.equal(denied.status, 'error');
  assert.match(denied.message, /EACCES|EPERM/);
});

test('abandoned claims of an earlier HEAD are reaped so the directory can go away', async (t) => {
  const gitDir = tmpDir(t);
  const probe = await acquireReviewAdmission(gitDir, HEAD, FAST);
  const [, scope] = claims(gitDir)[0].split('.');
  probe.release();
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  const dead = plantClaim(gitDir, { scope, pid: deadPid });
  const ancient = plantClaim(gitDir, { pid: 777 });
  const longAgo = new Date(Date.now() - 48 * 3_600_000);
  fs.utimesSync(ancient, longAgo, longAgo);
  const recent = plantClaim(gitDir, { pid: 888 });

  const got = await acquireReviewAdmission(gitDir, '2'.repeat(40), FAST);
  assert.equal(got.status, 'held');
  assert.ok(!fs.existsSync(dead));
  assert.ok(!fs.existsSync(ancient));
  assert.ok(fs.existsSync(recent), 'a possibly live foreign claim stays');
  got.release();
});

// --- end to end through `--pre-commit` ---

// Fake codex: logs each launch with its pid and a grandchild pid, then blocks or hangs.
const FAKE_CODEX = `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const hang = process.env.FAKE_HANG === '1';
const grandchild = hang ? spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }) : null;
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, grandchild: grandchild?.pid }) + '\\n');
process.stdin.resume();
if (hang) setInterval(() => {}, 1000);
else setTimeout(() => { process.stdout.write('codex\\n- [P1] Bug.\\nVERDICT: BLOCK\\n'); process.exitCode = 0; process.stdin.destroy(); }, 1500);
`;

function readLaunches(log) {
  if (!fs.existsSync(log)) return [];
  // Polled while the fake CLI appends: only newline-terminated records are complete.
  return fs.readFileSync(log, 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l));
}

test('the launch log reader skips a record that is still being written', (t) => {
  const log = path.join(tmpDir(t), 'launches.log');
  assert.deepEqual(readLaunches(log), []);
  fs.writeFileSync(log, '');
  assert.deepEqual(readLaunches(log), []);
  fs.writeFileSync(log, '{"pid":1}\n{"pi');
  assert.deepEqual(readLaunches(log), [{ pid: 1 }]);
});

function setup(t) {
  const drivers = [];
  let launches = () => [];
  // One hook, so the launch log is read before the directory that holds it is removed.
  const root = tmpDir(t, () => {
    for (const child of drivers) child.kill('SIGKILL');
    for (const { pid, grandchild } of launches()) {
      for (const p of [pid, grandchild]) if (p) killQuietly(p);
    }
  });
  const [repo, bin, cache, gitDir] = ['repo', 'bin', 'cache', 'git-state'].map((n) => path.join(root, n));
  for (const d of [repo, bin, cache, gitDir]) fs.mkdirSync(d);
  const gitBin = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.symlinkSync(gitBin, path.join(bin, 'git'));
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(GIT_|HM_REVIEW|SKIP_CODEX|CODEX_REVIEW)/.test(k))
  );
  const gitEnv = { ...base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync(gitBin, ['init', '-q'], { cwd: repo, env: gitEnv });
  fs.writeFileSync(path.join(repo, 'a.js'), '1\n');
  execFileSync(gitBin, ['add', 'a.js'], { cwd: repo, env: gitEnv });
  fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}\n${FAKE_CODEX}`, { mode: 0o755 });
  const log = path.join(root, 'launches.log');
  const env = {
    ...withoutV8Coverage(base),
    PATH: bin,
    HM_REVIEW_GIT_DIR: gitDir,
    HM_REVIEW_HEAD_OID: HEAD,
    XDG_CACHE_HOME: cache,
    LOCALAPPDATA: cache,
    FAKE_LOG: log,
  };
  const roundDir = resolveReviewRoundDir(gitBin, env, HEAD);
  launches = () => readLaunches(log);
  return { repo, env, gitDir, roundDir, drivers, launches: () => launches() };
}

function killQuietly(pid) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

// A zombie still answers kill(pid, 0), so ask ps for its state.
function isRunning(pid) {
  const res = spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return res.status === 0 && !res.stdout.trim().startsWith('Z');
}

function startDriver({ repo, env, drivers }, extraEnv = {}) {
  const child = spawn(process.execPath, [SCRIPT, '--pre-commit', '--reviewer', 'codex'], {
    cwd: repo,
    env: { ...env, ...extraEnv },
  });
  drivers.push(child);
  let output = '';
  child.stdout.on('data', (c) => (output += c));
  child.stderr.on('data', (c) => (output += c));
  const done = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, output })));
  return { child, done };
}

async function waitFor(check, label) {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('concurrent hooks at maxRounds - 1 launch exactly one final review', POSIX_ONLY, async (t) => {
  const ctx = setup(t);
  recordBlockedReviewRound(ctx.roundDir, { headOid: HEAD });
  recordBlockedReviewRound(ctx.roundDir, { headOid: HEAD });

  const results = await Promise.all(Array.from({ length: 4 }, () => startDriver(ctx).done));

  assert.equal(ctx.launches().length, 1);
  assert.equal(readReviewRoundState(ctx.roundDir, HEAD).roundsBlocked, 3);
  for (const r of results) assert.equal(r.code, 1, r.output);
  assert.equal(results.filter((r) => /Round 3\/3/.test(r.output)).length, 1);
  assert.equal(results.filter((r) => /already running|ROUND LIMIT REACHED \(3\/3\) on HEAD [0-9a-f]+\.\n.*Refusing/.test(r.output)).length, 3);
  assert.deepEqual(claims(ctx.gitDir), []);
});

for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['SIGQUIT', 131]]) {
  test(`${signal} kills the reviewer tree, releases admission, and spends no round`, POSIX_ONLY, async (t) => {
    const ctx = setup(t);
    const { child, done } = startDriver(ctx, { FAKE_HANG: '1' });
    await waitFor(() => ctx.launches().length === 1, 'reviewer launch');
    const [{ pid, grandchild }] = ctx.launches();

    child.kill(signal);
    const result = await done;

    assert.equal(result.code, exitCode, result.output);
    await waitFor(() => !isRunning(pid) && !isRunning(grandchild), 'reviewer tree to die');
    assert.deepEqual(claims(ctx.gitDir), []);
    assert.equal(readReviewRoundState(ctx.roundDir, HEAD).roundsBlocked, 0);
  });
}

const processState = (pid) => spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();

test('Ctrl-Z stops the reviewer tree with the hook, and continuing resumes both', POSIX_ONLY, async (t) => {
  const ctx = setup(t);
  const { child, done } = startDriver(ctx, { FAKE_HANG: '1' });
  await waitFor(() => ctx.launches().length === 1, 'reviewer launch');
  const [{ pid, grandchild }] = ctx.launches();
  const all = [child.pid, pid, grandchild];

  child.kill('SIGTSTP');
  await waitFor(() => all.every((p) => processState(p).startsWith('T')), 'all to stop');
  child.kill('SIGCONT');
  await waitFor(() => all.every((p) => !processState(p).startsWith('T')), 'all to resume');

  child.kill('SIGTERM');
  assert.equal((await done).code, 143);
});

test('a hook that lost its claim reports no pass and records no round', POSIX_ONLY, async (t) => {
  const ctx = setup(t);
  recordBlockedReviewRound(ctx.roundDir, { headOid: HEAD });
  const { done } = startDriver(ctx);
  await waitFor(() => ctx.launches().length === 1, 'reviewer launch');
  fs.rmSync(claimDir(ctx.gitDir), { recursive: true });

  const result = await done;

  assert.equal(result.code, 1);
  assert.match(result.output, /Lost the review admission claim/);
  assert.doesNotMatch(result.output, /PASSED/);
  assert.equal(readReviewRoundState(ctx.roundDir, HEAD).roundsBlocked, 1);
});

test('a SIGKILLed hook takes its reviewer tree with it, and the next hook reclaims the claim', POSIX_ONLY, async (t) => {
  const ctx = setup(t);
  const crashed = startDriver(ctx, { FAKE_HANG: '1' });
  await waitFor(() => ctx.launches().length === 1, 'reviewer launch');
  const [{ pid, grandchild }] = ctx.launches();
  crashed.child.kill('SIGKILL');
  await crashed.done;
  assert.equal(claims(ctx.gitDir).length, 1);
  await waitFor(() => !isRunning(pid) && !isRunning(grandchild), 'orphaned reviewer tree to die');

  const next = await startDriver(ctx).done;

  assert.match(next.output, /Round 1\/3/);
  assert.equal(ctx.launches().length, 2);
  assert.deepEqual(claims(ctx.gitDir), []);
});

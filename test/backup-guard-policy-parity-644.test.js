// Pre-mutation backup gaps, one failure policy, `hm backup verify`, and sync/async parity (Issue #644).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withoutV8Coverage } from '../scripts/lib/v8-coverage-env.mjs';

import {
  createBackupSnapshot,
  diffBackupSnapshot,
  diffBackupSnapshotAsync,
  getBackupSnapshot,
  listBackupSnapshots,
  pruneBackupStore,
  restoreBackupSnapshot,
  restoreBackupSnapshotAsync,
  readBackupEntryBytes,
  tryWithBackupStoreLock,
} from '../src/backup.js';
import { QUARANTINE_DIR_NAME, verifyBackupStore } from '../src/backup-verify.js';
import { createDestructiveGate, createSessionSnapshot, snapshotBeforeMutationSync } from '../src/auto-backup.js';
import { createDestructiveGate as gateFromModule } from '../src/destructive-gate.js';
import { guardPreMutation, guardReinstall } from '../src/cli/pre-mutation.js';
import { applyDoctorFix } from '../src/doctor-fixers.js';
import { validateCliJsonPayload } from '../src/json-contracts.js';
import { MCP_BACKUP_TRIGGER } from '../src/mcp-server-tools.js';
import { saveConfig } from '../src/api.js';
import { exportDotfiles } from '../src/dotfiles.js';
import { realpathPhysical } from '../src/physical-dir.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HM_BIN = path.join(HERE, '..', 'bin', 'hm.js');
const BACKUP_URL = pathToFileURL(path.join(HERE, '..', 'src', 'backup.js')).href;
const IS_WIN = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

function sandbox(t) {
  const root = realpathPhysical(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-644-')));
  t.after(() => {
    // A test may leave a read-only directory behind on failure.
    try {
      fs.chmodSync(path.join(root, 'cfg', 'backups', 'blobs'), 0o700);
    } catch {
      // not every test creates the store
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'cfg');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  const write = (rel, body) => {
    const p = path.join(homeDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    return p;
  };
  const store = path.join(configDir, 'backups');
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: path.join(root, 'cache'),
    HM_BACKUP_DIR: store,
    NO_COLOR: '1',
    PAGER: '',
  };
  return { root, homeDir, configDir, store, write, env, opts: { homeDir, configDir } };
}

function runHm(args, s) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    cwd: s.root,
    env: s.env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 60_000,
  });
}

/** A child process that holds the store lock for `holdMs`; resolves once it holds it, with its exit. */
async function holdStoreLock(t, s, holdMs) {
  const script = path.join(s.root, 'hold-lock.mjs');
  fs.writeFileSync(
    script,
    `const { tryWithBackupStoreLock } = await import(process.argv[2]);
const res = await tryWithBackupStoreLock({ configDir: process.argv[3] }, () => {
  process.stdout.write('locked\\n');
  return new Promise((resolve) => setTimeout(() => resolve({ ok: true }), Number(process.argv[4])));
});
process.stdout.write(res.ok ? 'released\\n' : 'failed ' + res.error + '\\n');
`
  );
  const child = spawn(process.execPath, [script, BACKUP_URL, s.configDir, String(holdMs)], {
    env: withoutV8Coverage(),
    shell: false,
    windowsHide: true,
  });
  const done = new Promise((resolve) => child.on('exit', resolve));
  t.after(async () => {
    child.kill();
    await done;
  });
  await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('locked')) resolve(undefined);
      if (out.includes('failed')) reject(new Error(out));
    });
    child.on('exit', () => reject(new Error(`lock holder exited early: ${out}`)));
  });
  return { exited: done };
}

const triggerOf = (s, id) => getBackupSnapshot(id, s.opts).snapshot?.trigger;

// ── 1. Sync snapshots wait briefly for the lock; a session counts only after success ──────────

test('snapshotBeforeMutationSync waits for a briefly held store lock instead of skipping', async (t) => {
  const s = sandbox(t);
  const file = s.write('.claude/settings.json', '{"a":1}\n');
  createBackupSnapshot({ ...s.opts, targets: [file] }); // the store exists, so the child can lock it
  const { exited } = await holdStoreLock(t, s, 400);
  const started = Date.now();
  const res = snapshotBeforeMutationSync('config', [file], s.opts);
  assert.equal(res.ok, true, res.error);
  assert.ok(res.backupId);
  assert.ok(Date.now() - started >= 100, 'the backup waited for the lock');
  await exited;
});

test('snapshotBeforeMutationSync gives up within its short wait when the lock stays held', async (t) => {
  const s = sandbox(t);
  const file = s.write('.claude/settings.json', '{"a":1}\n');
  createBackupSnapshot({ ...s.opts, targets: [file] });
  await holdStoreLock(t, s, 10_000);
  const started = Date.now();
  const res = snapshotBeforeMutationSync('config', [file], s.opts);
  const waited = Date.now() - started;
  assert.equal(res.ok, false);
  assert.ok(waited >= 1000 && waited < 8000, `waited ${waited} ms`);
});

test('a sync snapshot does not wait on a store lock that this process holds', async (t) => {
  const s = sandbox(t);
  const file = s.write('.claude/settings.json', '{"a":1}\n');
  createBackupSnapshot({ ...s.opts, targets: [file] });
  let release;
  const holding = new Promise((resolve) => (release = resolve));
  let started;
  let res;
  const held = tryWithBackupStoreLock(s.opts, async () => {
    // The event loop cannot run while a sync wait blocks, so waiting here could never succeed.
    started = Date.now();
    res = snapshotBeforeMutationSync('config', [file], s.opts);
    await holding;
    return { ok: true };
  });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  assert.equal((await held).ok, true);
  assert.equal(res.ok, false);
  assert.ok(Date.now() - started < 1000, 'no event-loop freeze');
});

test('createSessionSnapshot marks the session done only after a snapshot succeeds', (t) => {
  const s = sandbox(t);
  fs.writeFileSync(path.join(s.configDir, 'config.json'), '{"theme":"dark"}\n');
  const take = createSessionSnapshot(s.opts);
  const session = {};
  fs.writeFileSync(s.store, 'not a directory');
  const failed = take(session);
  assert.equal(failed?.ok, false, 'the broken store fails the first attempt');
  fs.rmSync(s.store);
  const retried = take(session);
  assert.equal(retried?.ok, true, 'the same session tries again');
  assert.ok(retried.backupId);
  assert.equal(triggerOf(s, retried.backupId), 'auto:config');
  assert.equal(take(session), null, 'a session that succeeded is not snapshotted twice');
});

// ── 2. One failure policy for destructive deletes ─────────────────────────────────────────────

test('the destructive gate lives in one module that auto-backup re-exports', () => {
  assert.equal(createDestructiveGate, gateFromModule);
  let now = 0;
  const gate = gateFromModule({ ttlMs: 10, now: () => now });
  assert.equal(gate('k', { ok: false, error: 'disk full' }).proceed, false);
  assert.equal(gate('k', { ok: false, error: 'disk full' }).proceed, true, 'a prompt repeat overrides');
  assert.equal(gate('k', { ok: false }).proceed, false);
  now = 50;
  assert.equal(gate('k', { ok: false }).proceed, false, 'an expired override warns again');
  assert.deepEqual(gate('other', { ok: true }), { proceed: true });
});

test('guardPreMutation: a destructive action stops on a failed backup unless --force', async (t) => {
  const s = sandbox(t);
  const file = s.write('.claude/settings.json', '{"a":1}\n');
  const prev = { HOME: process.env.HOME, HM_BACKUP_DIR: process.env.HM_BACKUP_DIR, HM_CONFIG_DIR: process.env.HM_CONFIG_DIR };
  Object.assign(process.env, { HOME: s.homeDir, HM_BACKUP_DIR: s.store, HM_CONFIG_DIR: s.configDir });
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  fs.writeFileSync(s.store, 'not a directory');
  const ctx = (flags) => ({ flags: new Set(flags), signal: null });
  await assert.rejects(guardPreMutation(ctx([]), 'clean', [file], { destructive: true, allowSkipped: true }), (err) => {
    assert.equal(/** @type {any} */ (err).code, 'PRE_BACKUP_FAILED');
    assert.match(/** @type {any} */ (err).hint, /--force/);
    return true;
  });
  const errors = [];
  const origError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    assert.equal(await guardPreMutation(ctx(['--force']), 'clean', [file], { destructive: true }), null);
    assert.equal(await guardPreMutation(ctx([]), 'update', [file]), null, 'a non-destructive action warns and goes on');
  } finally {
    console.error = origError;
  }
  assert.equal(errors.length, 2);
});

function artifactPlan(file) {
  return {
    kind: 'artifact',
    status: 'planned',
    ok: true,
    includeDirs: false,
    artifacts: [{ path: file, name: path.basename(file), type: 'old-binary', isDirectory: false, sizeBytes: 3 }],
  };
}

/** Points the guarded cleanup (which reads no options) at a sandbox with a broken store. */
function brokenStoreEnv(t, s) {
  const keys = ['HOME', 'USERPROFILE', 'HM_CONFIG_DIR', 'HM_BACKUP_DIR', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) process.env[k] = s.env[k];
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  fs.writeFileSync(s.store, 'not a directory');
  return os.homedir() === s.homeDir;
}

test('Doctor artifact fix removes nothing when its backup fails, unless forced', async (t) => {
  const s = sandbox(t);
  if (!brokenStoreEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const artifact = s.write('bin/tool.old', 'old');
  const blocked = await applyDoctorFix(artifactPlan(artifact), {});
  assert.equal(blocked.status, 'failed');
  assert.match(blocked.error, /Pre-clean backup failed/);
  assert.match(blocked.error, /--force/);
  assert.equal(fs.existsSync(artifact), true, 'the artifact is kept');
  const repeated = await applyDoctorFix(artifactPlan(artifact), {});
  assert.equal(repeated.status, 'failed', 'a repeat outside the TUI is no override');
  assert.equal(fs.existsSync(artifact), true);
  const forced = await applyDoctorFix(artifactPlan(artifact), { force: true });
  assert.equal(forced.status, 'applied', forced.error);
  assert.match(forced.warnings[0], /Pre-clean backup failed/);
  assert.equal(fs.existsSync(artifact), false);
});

test('TUI artifact cleanup: a failed backup blocks the first attempt, a repeat removes', async (t) => {
  const s = sandbox(t);
  if (!brokenStoreEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const { runArtifactCleanupModal } = await import('../src/tui/artifact-cleanup-modal.js');
  const { createGuardedMutators } = await import('../src/auto-backup.js');
  const updater = await import('../src/updater.js');
  const clean = createGuardedMutators(updater, null).cleanLeftoverArtifacts;
  const artifact = s.write('bin/tui.old', 'old');
  const art = { path: artifact, name: 'tui.old', type: 'old-binary', isDirectory: false, sizeBytes: 3 };
  const lines = [];
  const runInModal = async (_title, fn) => fn((line, isErr) => lines.push([line, Boolean(isErr)]), new AbortController().signal);
  const first = await runArtifactCleanupModal(runInModal, clean, 'Deleting', [art], { includeDirs: true });
  assert.equal(first.ok, false);
  assert.equal(fs.existsSync(artifact), true);
  assert.ok(lines.some(([l, e]) => e && /Repeat the action/.test(l)), JSON.stringify(lines));
  const second = await runArtifactCleanupModal(runInModal, clean, 'Deleting', [art], { includeDirs: true });
  assert.equal(second.ok, true);
  assert.equal(fs.existsSync(artifact), false);
});

test('hm clean stops on a failed backup and --force continues', async (t) => {
  const s = sandbox(t);
  if (!brokenStoreEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const { cmdClean } = await import('../src/cli/doctor.js');
  const updater = await import('../src/updater.js');
  const artifact = s.write('bin/tool.old', 'old');
  const item = { path: artifact, name: 'tool.old', isDirectory: false, type: 'old-binary', sizeBytes: 3 };
  const seen = [];
  const preMutation = (ctx, action, targets, opts) => (seen.push(opts), guardPreMutation(ctx, action, targets, opts));
  const run = (flags) => cmdClean({ flags: new Set(['--all', '--yes', '-q', ...flags]), positional: [] }, { scanner: { scanLeftoverArtifacts: () => [item] }, updater, preMutation });
  const prevExit = process.exitCode;
  const origError = console.error;
  console.error = () => {};
  t.after(() => {
    process.exitCode = prevExit;
    console.error = origError;
  });
  await assert.rejects(run([]), (err) => /** @type {any} */ (err).code === 'PRE_BACKUP_FAILED');
  assert.equal(seen[0].destructive, true, 'every hm clean deletion is destructive');
  assert.equal(fs.existsSync(artifact), true, 'nothing was removed');
  await run(['--force']);
  assert.equal(fs.existsSync(artifact), false);
});

test('hm clean and hm log accept --force; hm doctor accepts --force', (t) => {
  const s = sandbox(t);
  for (const args of [['clean', '--dry-run', '--force'], ['log', '--json', '--force'], ['doctor', '--help']]) {
    const res = runHm(args, s);
    assert.notEqual(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
  }
  const help = runHm(['doctor', '--help'], s);
  assert.match(help.stdout, /--force/);
});

test('hm log --clear backs the log up first; a failed backup stops it unless --force', (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, `${JSON.stringify({ ts: new Date().toISOString(), action: 'update', outcome: 'ok', summary: 'one' })}\n`, { mode: 0o600 });
  const cleared = runHm(['log', '--clear', '--yes', '--json'], s);
  assert.equal(cleared.status, 0, cleared.stderr);
  const body = JSON.parse(cleared.stdout);
  assert.equal(body.cleared, true);
  assert.equal(typeof body.backupId, 'string');
  const snap = getBackupSnapshot(body.backupId, { backupDir: s.store });
  assert.equal(snap.snapshot.trigger, 'auto:log-clear');
  assert.ok(snap.snapshot.entries.some((e) => path.basename(e.path) === 'activity.jsonl'));

  fs.writeFileSync(log, `${JSON.stringify({ ts: new Date().toISOString(), action: 'update', outcome: 'ok', summary: 'two' })}\n`, { mode: 0o600 });
  fs.rmSync(s.store, { recursive: true, force: true });
  fs.writeFileSync(s.store, 'not a directory');
  const stopped = runHm(['log', '--clear', '--yes'], s);
  assert.equal(stopped.status, 1, stopped.stderr);
  assert.match(stopped.stderr, /--force/);
  assert.equal(fs.existsSync(log), true, 'the log is kept');
  const forced = runHm(['log', '--clear', '--yes', '--force'], s);
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(fs.existsSync(log), false);
});

test('clearActivityLog refuses when the log changed since its backup', async (t) => {
  const s = sandbox(t);
  const { activityLogFingerprint, clearActivityLog } = await import('../src/activity-log.js');
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, '{"a":1}\n', { mode: 0o600 });
  const before = activityLogFingerprint({ configDir: s.configDir });
  assert.match(String(before), /^file:/);
  fs.appendFileSync(log, '{"a":2}\n'); // another hm process appends after the backup read the log
  const refused = clearActivityLog({ configDir: s.configDir, expectedFingerprint: before });
  assert.deepEqual([refused.ok, refused.code, fs.existsSync(log)], [false, 'ECHANGED', true]);
  const ok = clearActivityLog({ configDir: s.configDir, expectedFingerprint: activityLogFingerprint({ configDir: s.configDir }) });
  assert.deepEqual([ok.ok, ok.removed, fs.existsSync(log)], [true, true, false]);
  assert.equal(activityLogFingerprint({ configDir: s.configDir }), null);
});

test('hm log --clear never backs up a symlinked log target and refuses a directory', { skip: IS_WIN }, (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  const target = s.write('notes/private.md', 'not an activity log\n');
  fs.symlinkSync(target, log);
  const cleared = runHm(['log', '--clear', '--yes', '--json'], s);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(JSON.parse(cleared.stdout).backupId, null, 'a link holds no records to back up');
  assert.equal(fs.existsSync(log), false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'not an activity log\n');
  assert.equal(fs.existsSync(s.store), false, 'the link target was not captured');
  fs.mkdirSync(log);
  fs.writeFileSync(path.join(log, 'inside.txt'), 'x');
  const dir = runHm(['log', '--clear', '--yes'], s);
  assert.equal(dir.status, 1);
  assert.match(dir.stderr, /not a regular file/);
  assert.equal(fs.existsSync(s.store), false, 'nothing inside the directory was captured');
});

test('fixes report the id of the snapshot their guard took (PATH, artifact)', async (t) => {
  const s = sandbox(t);
  const { withPreMutationSnapshot } = await import('../src/auto-backup.js');
  const profile = s.write('.zshrc', 'export A=1\n');
  const wrapped = withPreMutationSnapshot('path', () => [profile], async () => ({ ok: true }), s.opts);
  const res = await wrapped('/opt/tool/bin', null, {});
  assert.equal(typeof res.backupId, 'string');
  assert.equal(triggerOf(s, res.backupId), 'auto:path');
  const plain = withPreMutationSnapshot('path', () => [profile], async () => 'done', s.opts);
  assert.equal(await plain('/x'), 'done', 'a non-object result is passed through unchanged');
  const keys = ['HOME', 'USERPROFILE', 'HM_CONFIG_DIR', 'HM_BACKUP_DIR'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) process.env[k] = s.env[k];
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  if (os.homedir() !== s.homeDir) return t.skip('os.homedir() ignores HOME on this platform');
  const artifact = s.write('bin/tool.old', 'old text');
  const fixed = await applyDoctorFix(artifactPlan(artifact), {});
  assert.equal(fixed.status, 'applied', fixed.error);
  assert.equal(typeof fixed.backupId, 'string');
  assert.equal(listBackupSnapshots({ backupDir: s.store }).snapshots[0].id, fixed.backupId);
});

test('hm log --clear keeps a regular log that is too large to back up, unless --force', (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  const line = `${JSON.stringify({ ts: new Date().toISOString(), action: 'update', outcome: 'ok', summary: 'x'.repeat(200) })}\n`;
  fs.writeFileSync(log, line.repeat(Math.ceil((3 * 1024 * 1024) / line.length)), { mode: 0o600 });
  const stopped = runHm(['log', '--clear', '--yes'], s);
  assert.equal(stopped.status, 1, stopped.stderr);
  assert.match(stopped.stderr, /--force/);
  assert.equal(fs.existsSync(log), true);
  assert.equal(runHm(['log', '--clear', '--yes', '--force'], s).status, 0);
  assert.equal(fs.existsSync(log), false);
});

// ── 3. Pre-mutation backup gaps ───────────────────────────────────────────────────────────────

test('guardReinstall snapshots only a reinstall of a known harness', async () => {
  const calls = [];
  const preMutation = async (_ctx, action, ids) => calls.push([action, ...ids]);
  const install = async (target) => ({ ok: true, id: target.id });
  const wrapped = guardReinstall({}, install, preMutation);
  const cmd = { cmd: 'npm', args: ['i', '-g', 'x'] };
  assert.deepEqual(await wrapped({ id: 'claude', alreadyInstalled: true, defaultInstall: cmd }), { ok: true, id: 'claude' });
  await wrapped({ id: 'codex', installed: true, defaultInstall: cmd });
  await wrapped({ id: 'gemini', defaultInstall: cmd }, null, { replacesInPlace: true });
  await wrapped({ id: 'claude', defaultInstall: cmd }); // fresh install: binaries only
  await wrapped({ id: 'ripgrep', alreadyInstalled: true, defaultInstall: cmd }); // not a harness
  await wrapped({ id: 'claude', alreadyInstalled: true }); // no installer to run
  assert.deepEqual(calls, [['install', 'claude'], ['install', 'codex'], ['install', 'gemini']]);
  assert.equal(guardReinstall({}, install, undefined), install, 'test doubles without preMutation stay unwrapped');
});

test('hm install --force over an installed harness takes a pre-install snapshot', async (t) => {
  const { runInstallWithPrerequisiteCheck } = await import('../src/cli/packages.js');
  const calls = [];
  const target = { id: 'claude', name: 'Claude Code', alreadyInstalled: true, defaultInstall: { cmd: 'npm', args: ['i', '-g', 'x'] } };
  const ctx = { flags: new Set(['--force', '--yes', '--json']), signal: null, jsonMode: true };
  const origLog = console.log;
  console.log = () => {};
  t.after(() => {
    console.log = origLog;
  });
  const prevExit = process.exitCode;
  t.after(() => {
    process.exitCode = prevExit;
  });
  await runInstallWithPrerequisiteCheck(target, ctx, {
    isCommandAvailable: () => true, // npm is present, so no prerequisite step runs
    installDiscoverHarness: async () => {
      calls.push('install');
      return { ok: true, code: 0 };
    },
    preMutation: async (_ctx, action, ids) => calls.push(`${action}:${ids.join(',')}`),
  });
  assert.deepEqual(calls.slice(0, 2), ['install:claude', 'install']);
});

test('saveConfig() backs up the existing config, and a failed backup only warns', async (t) => {
  const s = sandbox(t);
  const first = await saveConfig({ theme: 'dark' }, { configDir: s.configDir });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.data.backupId, null, 'nothing to back up before the first save');
  const second = await saveConfig({ theme: 'light' }, { configDir: s.configDir });
  assert.equal(second.ok, true);
  assert.equal(typeof second.data.backupId, 'string');
  const snap = getBackupSnapshot(second.data.backupId, { configDir: s.configDir });
  assert.equal(snap.snapshot.trigger, 'auto:config');
  assert.ok(snap.snapshot.entries.some((e) => path.basename(e.path) === 'config.json'));
  assert.equal(path.dirname(snap.snapshot.entries[0].path), s.configDir);
  fs.rmSync(s.store, { recursive: true, force: true });
  fs.writeFileSync(s.store, 'not a directory');
  const third = await saveConfig({ theme: 'dark' }, { configDir: s.configDir });
  assert.equal(third.ok, true, 'the save goes on');
  assert.match(third.data.backupWarning, /Pre-save backup failed/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.configDir, 'config.json'), 'utf8')).theme, 'dark');
});

test('hm dotfiles export backs up files it overwrites in the export folder', (t) => {
  const s = sandbox(t);
  s.write('.claude/CLAUDE.md', '# rules\n');
  const dest = path.join(s.homeDir, 'src', 'agent-dotfiles');
  const first = runHm(['dotfiles', 'export', '--source', dest, '--yes', '--json'], s);
  assert.equal(first.status, 0, first.stderr);
  const exported = JSON.parse(first.stdout).exported;
  if (!exported.some((e) => e.action === 'create')) return t.skip('nothing allowlisted to export on this platform');
  assert.equal(listBackupSnapshots({ backupDir: s.store }).snapshots.length, 0, 'a fresh export overwrites nothing');
  s.write('.claude/CLAUDE.md', '# rules v2\n');
  const second = runHm(['dotfiles', 'export', '--source', dest, '--yes', '--json'], s);
  assert.equal(second.status, 0, second.stderr);
  const snaps = listBackupSnapshots({ backupDir: s.store }).snapshots;
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].trigger, 'auto:dotfiles-export');
  const entries = getBackupSnapshot(snaps[0].id, { backupDir: s.store }).snapshot.entries;
  assert.ok(entries.every((e) => e.path.startsWith(dest)), 'only files inside the export folder are captured');
  assert.ok(entries.some((e) => path.basename(e.path) === 'hm-dotfiles.json'), 'the rewritten manifest is captured');
});

test('hm dotfiles export backs up the files a directory export replaces, not the whole folder', (t) => {
  const s = sandbox(t);
  s.write('.agents/skills/demo/SKILL.md', '---\nname: demo\n---\n# Demo\n');
  const dest = path.join(s.homeDir, 'src', 'agent-dotfiles');
  const first = runHm(['dotfiles', 'export', '--source', dest, '--yes', '--json'], s);
  assert.equal(first.status, 0, first.stderr);
  const dirEntry = JSON.parse(first.stdout).exported.find((e) => e.kind === 'dir');
  if (!dirEntry) return t.skip('no skill directory export on this platform');
  const notes = path.join(dirEntry.destPath, 'NOTES.md');
  fs.writeFileSync(notes, 'private notes the export never touches\n');
  s.write('.agents/skills/demo/SKILL.md', '---\nname: demo\n---\n# Demo v2\n');
  const second = runHm(['dotfiles', 'export', '--source', dest, '--yes', '--json'], s);
  assert.equal(second.status, 0, second.stderr);
  const snap = listBackupSnapshots({ backupDir: s.store }).snapshots.find((x) => x.trigger === 'auto:dotfiles-export');
  const paths = getBackupSnapshot(snap.id, { backupDir: s.store }).snapshot.entries.map((e) => e.path);
  assert.ok(paths.includes(path.join(dirEntry.destPath, 'SKILL.md')), JSON.stringify(paths));
  assert.equal(paths.includes(notes), false, 'a file the export does not replace stays out of the backup');
  assert.equal(fs.readFileSync(notes, 'utf8'), 'private notes the export never touches\n');
});

test('a planned dotfiles export replaces only what its plan saw, and stops on anything else', (t) => {
  const s = sandbox(t);
  s.write('.claude/CLAUDE.md', '# rules\n');
  const dest = path.join(s.root, 'export');
  const opts = { homeDir: s.homeDir, configDir: s.configDir };
  const first = exportDotfiles(dest, opts);
  const out = first.exported?.find((e) => e.kind === 'file')?.destPath;
  if (!first.ok || !out) return t.skip('nothing allowlisted to export on this platform');
  s.write('.claude/CLAUDE.md', '# rules v2\n');
  const plan = new Map();
  assert.equal(exportDotfiles(dest, { ...opts, dryRun: true, overwritePlan: plan }).ok, true);
  assert.ok(plan.has(out), 'the existing file is planned with its hash');
  // Another process rewrites the destination after the plan (and so after its backup).
  fs.writeFileSync(out, 'edited after the backup\n');
  const stopped = exportDotfiles(dest, { ...opts, overwritePlan: plan });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(out, 'utf8'), 'edited after the backup\n', 'the unbacked edit survives');
  // A file the plan saw as absent must still be absent.
  const fresh = new Map();
  fs.rmSync(dest, { recursive: true, force: true });
  assert.equal(exportDotfiles(dest, { ...opts, dryRun: true, overwritePlan: fresh }).ok, true);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, 'created after the plan\n');
  assert.equal(exportDotfiles(dest, { ...opts, overwritePlan: fresh }).code, 'ECONFLICT');
  assert.equal(fs.readFileSync(out, 'utf8'), 'created after the plan\n');
});

test('Windows User PATH cleanup stores its record in the CAS store, not a loose file', async (t) => {
  const s = sandbox(t);
  let written = null;
  const adapter = {
    readUserPath: async () => ({ value: 'C:\\Tools\\bin;C:\\Tools\\bin', kind: 'ExpandString' }),
    writeUserPath: async (value, kind) => {
      written = { value, kind };
      return { ok: true };
    },
  };
  const plan = { kind: 'path-hygiene', status: 'planned', ok: true, hygieneKind: 'duplicates' };
  const statFn = () => ({ isDirectory: () => true });
  const res = await applyDoctorFix(plan, { platform: 'win32', winUserPathAdapter: adapter, configDir: s.configDir, statFn, env: {} });
  assert.equal(res.status, 'applied', res.error);
  assert.equal(written?.value, 'C:\\Tools\\bin');
  assert.equal(typeof res.backupId, 'string');
  assert.equal(res.backupPath, undefined);
  const snap = getBackupSnapshot(res.backupId, { configDir: s.configDir });
  assert.equal(snap.snapshot.trigger, 'auto:doctor-fix-path-hygiene');
  const listed = listBackupSnapshots({ configDir: s.configDir }).snapshots.map((x) => x.id);
  assert.ok(listed.includes(res.backupId), 'hm backup list shows it');
  assert.deepEqual(fs.readdirSync(s.store).filter((n) => n.startsWith('path-hygiene-')), [], 'no orphan JSON in the store');
  const recordEntry = snap.snapshot.entries[0];
  assert.match(path.basename(recordEntry.path), /^path-hygiene-\d+-[0-9a-f]{8}\.json$/, 'one record file per fix');
  assert.equal(path.dirname(recordEntry.path), s.configDir);
  if (!IS_WIN) assert.equal(recordEntry.mode & 0o777, 0o600);
  const record = JSON.parse(readBackupEntryBytes(res.backupId, recordEntry.path, { configDir: s.configDir }).buffer.toString('utf8'));
  assert.equal(record.previousValue, 'C:\\Tools\\bin;C:\\Tools\\bin');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fs.existsSync(recordEntry.path), false, 'the live record is removed once the snapshot holds it');

  // A later fix replaces the record and snapshots it again; the first snapshot keeps the old one.
  adapter.readUserPath = async () => ({ value: 'C:\\Other;C:\\Other', kind: 'String' });
  const again = await applyDoctorFix(plan, { platform: 'win32', winUserPathAdapter: adapter, configDir: s.configDir, statFn, env: {} });
  assert.equal(again.status, 'applied', again.error);
  assert.notEqual(again.backupId, res.backupId);
  const againEntry = getBackupSnapshot(again.backupId, { configDir: s.configDir }).snapshot.entries[0];
  assert.notEqual(againEntry.path, recordEntry.path);
  const againRecord = readBackupEntryBytes(again.backupId, againEntry.path, { configDir: s.configDir }).buffer.toString('utf8');
  assert.equal(JSON.parse(againRecord).previousValue, 'C:\\Other;C:\\Other');
});

test('Windows User PATH cleanup aborts before the registry write when the backup fails', async (t) => {
  const s = sandbox(t);
  fs.writeFileSync(s.store, 'not a directory');
  let written = false;
  const adapter = {
    readUserPath: async () => ({ value: 'C:\\a;C:\\a', kind: 'String' }),
    writeUserPath: async () => {
      written = true;
      return { ok: true };
    },
  };
  const res = await applyDoctorFix(
    { kind: 'path-hygiene', status: 'planned', ok: true, hygieneKind: 'duplicates' },
    { platform: 'win32', winUserPathAdapter: adapter, configDir: s.configDir, statFn: () => ({ isDirectory: () => true }), env: {} }
  );
  assert.equal(res.status, 'failed');
  assert.match(res.error, /^Aborted:/);
  assert.equal(written, false);
});

test('MCP hm_backup_create uses a dedicated prunable trigger', () => {
  assert.equal(MCP_BACKUP_TRIGGER, 'auto:mcp-backup');
  assert.ok(MCP_BACKUP_TRIGGER.startsWith('auto:'), 'automatic triggers fall under retention');
});

// ── 4. hm backup verify [--repair] ────────────────────────────────────────────────────────────

function storeWithSnapshots(t) {
  const s = sandbox(t);
  const a = s.write('.claude/settings.json', '{"a":1}\n');
  const b = s.write('.codex/config.toml', 'x = 1\n');
  const one = createBackupSnapshot({ ...s.opts, targets: [a], trigger: 'auto:test' });
  const two = createBackupSnapshot({ ...s.opts, targets: [b], trigger: 'auto:test' });
  assert.equal(one.ok && two.ok, true);
  return { s, one: one.snapshot, two: two.snapshot };
}

test('verify reports a healthy store and an absent store as healthy', (t) => {
  const { s, one, two } = storeWithSnapshots(t);
  const res = verifyBackupStore(s.opts);
  assert.equal(res.ok, true);
  assert.equal(res.healthy, true);
  assert.equal(res.checkedSnapshots, 2);
  assert.equal(res.checkedBlobs, new Set([...one.entries, ...two.entries].map((e) => e.sha256)).size);
  const empty = sandbox(t);
  const none = verifyBackupStore(empty.opts);
  assert.equal(none.healthy, true);
  assert.equal(none.checkedSnapshots, 0);
  assert.equal(fs.existsSync(empty.store), false, 'verify never creates a store');
});

test('a corrupt manifest wedges prune until verify --repair quarantines it', (t) => {
  const { s, two } = storeWithSnapshots(t);
  const snapshotsDir = path.join(s.store, 'snapshots');
  const badId = path.join(snapshotsDir, `${two.id}.json`);
  fs.writeFileSync(badId, '{ not json');
  fs.writeFileSync(path.join(snapshotsDir, 'not-a-snapshot.json'), '{}');
  fs.writeFileSync(path.join(snapshotsDir, '.hm-tmp-1-2-0123abcd'), 'in-flight temp file'); // ignored

  const wedged = pruneBackupStore(s.opts);
  assert.equal(wedged.ok, false);
  assert.match(wedged.error, /hm backup verify --repair/);

  const check = verifyBackupStore(s.opts);
  assert.equal(check.healthy, false);
  assert.deepEqual(check.corruptManifests.map((m) => m.file).sort(), [`${two.id}.json`, 'not-a-snapshot.json']);
  assert.equal(check.quarantined.length, 0, 'verify without --repair changes nothing');
  assert.equal(fs.existsSync(badId), true);

  const fixed = verifyBackupStore({ ...s.opts, repair: true });
  assert.equal(fixed.healthy, true);
  assert.equal(fixed.quarantined.length, 2);
  const qdir = path.join(s.store, QUARANTINE_DIR_NAME);
  for (const q of fixed.quarantined) {
    assert.equal(path.dirname(q.to), qdir);
    assert.equal(fs.existsSync(q.from), false);
    assert.equal(fs.existsSync(q.to), true);
  }
  assert.equal(fs.readFileSync(fixed.quarantined.find((q) => q.from === badId).to, 'utf8'), '{ not json', 'bytes are kept');
  if (!IS_WIN) assert.equal(fs.statSync(qdir).mode & 0o777, 0o700);
  assert.equal(fs.existsSync(path.join(snapshotsDir, '.hm-tmp-1-2-0123abcd')), true, 'temp files are left alone');

  const pruned = pruneBackupStore(s.opts);
  assert.equal(pruned.ok, true, pruned.error);
  assert.equal(verifyBackupStore(s.opts).healthy, true);
});

test('verify names the snapshots that need a missing or corrupt blob and never moves blobs', (t) => {
  const { s, one, two } = storeWithSnapshots(t);
  const blobsDir = path.join(s.store, 'blobs');
  const missingSha = one.entries[0].sha256;
  const corruptSha = two.entries[0].sha256;
  fs.rmSync(path.join(blobsDir, `${missingSha}.gz`));
  fs.writeFileSync(path.join(blobsDir, `${corruptSha}.gz`), 'not gzip');
  const res = verifyBackupStore({ ...s.opts, repair: true });
  assert.equal(res.healthy, false);
  assert.deepEqual(res.missingBlobs.map((b) => [b.sha256, b.snapshots]), [[missingSha, [one.id]]]);
  assert.deepEqual(res.corruptBlobs.map((b) => [b.sha256, b.snapshots]), [[corruptSha, [two.id]]]);
  assert.equal(res.quarantined.length, 0);
  assert.equal(fs.existsSync(path.join(blobsDir, `${corruptSha}.gz`)), true);
});

test('verify bounds each blob read by the capture limit, not by manifest sizeBytes', (t) => {
  const { s, two } = storeWithSnapshots(t);
  const manifestPath = path.join(s.store, 'snapshots', `${two.id}.json`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const bigSha = 'f'.repeat(64);
  manifest.entries.push({ ...manifest.entries[0], path: `${manifest.entries[0].path}.big`, sha256: bigSha, sizeBytes: 1e12 });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  // Larger than the capture limit plus the gzip margin: refused before any decompression.
  fs.writeFileSync(path.join(s.store, 'blobs', `${bigSha}.gz`), Buffer.alloc(3 * 1024 * 1024, 1));
  const res = verifyBackupStore(s.opts);
  assert.equal(res.corruptManifests.length, 0);
  assert.deepEqual(res.corruptBlobs.map((b) => [b.sha256, b.snapshots]), [[bigSha, [two.id]]]);
  assert.match(res.corruptBlobs[0].error, /oversized/);
});

test('verify --repair leaves a manifest with a read error in place', { skip: IS_WIN || IS_ROOT }, (t) => {
  const { s, two } = storeWithSnapshots(t);
  const manifest = path.join(s.store, 'snapshots', `${two.id}.json`);
  fs.chmodSync(manifest, 0o000);
  let res;
  try {
    res = verifyBackupStore({ ...s.opts, repair: true });
  } finally {
    fs.chmodSync(manifest, 0o600);
  }
  assert.equal(res.healthy, false, 'the store stays unhealthy');
  assert.deepEqual(res.corruptManifests.map((m) => [m.file, m.transient]), [[`${two.id}.json`, true]]);
  assert.equal(res.quarantined.length, 0);
  assert.equal(fs.existsSync(manifest), true, 'a readable-again manifest keeps protecting its blobs');
  assert.equal(verifyBackupStore(s.opts).healthy, true);
});

test('verify --repair refuses a quarantine path that is a symlink', (t) => {
  const { s, two } = storeWithSnapshots(t);
  const outside = path.join(s.root, 'outside');
  fs.mkdirSync(outside);
  try {
    fs.symlinkSync(outside, path.join(s.store, QUARANTINE_DIR_NAME), IS_WIN ? 'junction' : 'dir');
  } catch {
    return t.skip('cannot create a directory link here');
  }
  fs.writeFileSync(path.join(s.store, 'snapshots', `${two.id}.json`), 'garbage');
  const res = verifyBackupStore({ ...s.opts, repair: true });
  assert.equal(res.healthy, false);
  assert.match(res.corruptManifests[0].repairError, /not a directory/);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing is moved through the link');
});

test('hm backup verify: exit codes, --repair, --json contract, and flag checks', (t) => {
  const { s, two } = storeWithSnapshots(t);
  fs.writeFileSync(path.join(s.store, 'snapshots', `${two.id}.json`), 'garbage');
  const check = runHm(['backup', 'verify', '--json'], s);
  assert.equal(check.status, 1, check.stderr);
  const body = JSON.parse(check.stdout);
  assert.equal(body.healthy, false);
  assert.deepEqual(validateCliJsonPayload('backup', body).errors, []);
  const text = runHm(['backup', 'verify'], s);
  assert.equal(text.status, 1);
  assert.match(text.stderr, /hm backup verify --repair/);
  const repaired = runHm(['backup', 'verify', '--repair'], s);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.match(repaired.stdout, /quarantined 1 unreadable manifest/);
  assert.equal(runHm(['backup', 'verify'], s).status, 0);
  assert.equal(runHm(['backup', 'list', '--repair'], s).status, 2, '--repair belongs to verify only');
  assert.equal(runHm(['backup', 'verify', '--yes'], s).status, 2);
  assert.equal(runHm(['backup', 'verify', 'extra'], s).status, 2);
});

// ── 5. Sync/async parity ──────────────────────────────────────────────────────────────────────

test('sync and async diff return the same records for files, links, and missing files', async (t) => {
  const s = sandbox(t);
  const changed = s.write('.claude/settings.json', '{"a":1}\n');
  const same = s.write('.claude/CLAUDE.md', '# same\n');
  const gone = s.write('.codex/config.toml', 'x = 1\n');
  const targets = [changed, same, gone];
  let link = null;
  try {
    link = path.join(s.homeDir, '.claude', 'linked.md');
    fs.symlinkSync(same, link);
    targets.push(link);
  } catch {
    link = null; // no symlink privilege on this Windows account
  }
  const snap = createBackupSnapshot({ ...s.opts, targets });
  assert.equal(snap.ok, true, snap.error);
  fs.writeFileSync(changed, '{"a":2}\n');
  fs.rmSync(gone);
  const sync = diffBackupSnapshot(snap.snapshot.id, undefined, s.opts);
  const asyncRes = await diffBackupSnapshotAsync(snap.snapshot.id, undefined, s.opts);
  assert.equal(sync.ok, true, sync.error);
  assert.deepEqual(sync, asyncRes);
  const status = Object.fromEntries(sync.files.map((f) => [path.basename(f.path), f.status]));
  assert.equal(status['settings.json'], 'modified');
  assert.equal(status['CLAUDE.md'], 'identical');
  assert.equal(status['config.toml'], 'missing');
  if (link) assert.equal(status['linked.md'], 'identical');
});

test('sync diff takes no store lock: it runs while another process holds it', async (t) => {
  const s = sandbox(t);
  const file = s.write('.claude/settings.json', '{"a":1}\n');
  const snap = createBackupSnapshot({ ...s.opts, targets: [file] });
  const lockPath = path.join(s.store, '.store.lock');
  const res = diffBackupSnapshot(snap.snapshot.id, undefined, s.opts);
  assert.equal(res.ok, true);
  assert.equal(fs.existsSync(lockPath), false, 'diff leaves no lock file behind');
  await holdStoreLock(t, s, 10_000);
  const started = Date.now();
  const busy = diffBackupSnapshot(snap.snapshot.id, undefined, { ...s.opts, lockTimeoutMs: 5000 });
  assert.equal(busy.ok, true, busy.error);
  assert.ok(Date.now() - started < 2000, 'the diff did not wait for the lock');
});

test('restore surfaces a retention prune warning (sync and async)', { skip: IS_WIN || IS_ROOT }, async (t) => {
  for (const restore of [restoreBackupSnapshot, restoreBackupSnapshotAsync]) {
    const s = sandbox(t);
    const file = s.write('.claude/settings.json', '{"v":1}\n');
    const old = createBackupSnapshot({ ...s.opts, targets: [file], trigger: 'auto:test' });
    fs.writeFileSync(file, '{"v":3}\n');
    // A manual snapshot keeps the live bytes stored, so the pre-restore snapshot writes no new blob.
    const live = createBackupSnapshot({ ...s.opts, targets: [file], skipPrune: true });
    fs.writeFileSync(file, '{"v":2}\n');
    const keep = createBackupSnapshot({ ...s.opts, targets: [file], trigger: 'auto:test', skipPrune: true });
    fs.writeFileSync(file, '{"v":3}\n');
    assert.equal(old.ok && live.ok && keep.ok, true);
    // The prune after the restore drops `old`; its blob cannot be deleted from a read-only directory.
    const blobsDir = path.join(s.store, 'blobs');
    fs.chmodSync(blobsDir, 0o500);
    let res;
    try {
      res = await restore(keep.snapshot.id, { ...s.opts, maxSnapshots: 2 });
    } finally {
      fs.chmodSync(blobsDir, 0o700);
    }
    assert.equal(res.ok, true, res.error);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"v":2}\n');
    assert.match(String(res.retentionWarning), /Could not read or delete/);
  }
});

test('withPreMutationSnapshot: requireBackup turns a failed backup into a no-op failure (MCP)', async (t) => {
  const s = sandbox(t);
  const { withPreMutationSnapshot } = await import('../src/auto-backup.js');
  const profile = s.write('.zshrc', 'export A=1\n');
  fs.writeFileSync(s.store, 'not a directory');
  const ran = [];
  const warned = [];
  const wrapped = withPreMutationSnapshot('path', () => [profile], async (dir) => (ran.push(dir), { ok: true }), {
    ...s.opts,
    onWarn: (m) => warned.push(m),
  });
  const strict = await wrapped('/opt/tool/bin', null, { requireBackup: true });
  assert.equal(strict.ok, false);
  assert.match(strict.error, /Pre-path backup failed/);
  assert.deepEqual(ran, [], 'nothing changed without a backup');
  const lenient = await wrapped('/opt/tool/bin', null, {});
  assert.equal(lenient.ok, true, 'the CLI and TUI still warn and continue');
  assert.deepEqual(ran, ['/opt/tool/bin']);
  assert.equal(warned.length, 1);
});

// ── Round-3 review fixes ──────────────────────────────────────────────────────────────────────

test('hm log --clear removes a hard-linked log without backing up the other file', { skip: IS_WIN }, (t) => {
  const s = sandbox(t);
  const other = s.write('notes/keep.md', 'unrelated file\n');
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.linkSync(other, log);
  const cleared = runHm(['log', '--clear', '--yes', '--json'], s);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.equal(JSON.parse(cleared.stdout).backupId, null);
  assert.equal(fs.existsSync(log), false);
  assert.equal(fs.readFileSync(other, 'utf8'), 'unrelated file\n');
  assert.equal(fs.existsSync(s.store), false, 'the linked content was not captured');
});

function pathAdapter(values) {
  const calls = { reads: 0, writes: [] };
  return {
    calls,
    readUserPath: async () => values[Math.min(calls.reads++, values.length - 1)],
    writeUserPath: async (value, kind) => (calls.writes.push({ value, kind }), { ok: true }),
  };
}
const dupPlan = () => ({ kind: 'path-hygiene', status: 'planned', ok: true, hygieneKind: 'duplicates' });
const isDir = () => ({ isDirectory: () => true });

test('Windows User PATH cleanup refuses a remote backup store before it writes any record', { skip: !IS_WIN && 'UNC paths exist only on Windows' }, async (t) => {
  const s = sandbox(t);
  const adapter = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }]);
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32', winUserPathAdapter: adapter, configDir: s.configDir, backupDir: '\\\\server\\share\\hm-backups', statFn: isDir, env: {},
  });
  assert.equal(res.status, 'failed');
  assert.match(res.error, /remote/i);
  assert.deepEqual(adapter.calls.writes, []);
  assert.deepEqual(fs.readdirSync(s.configDir).filter((n) => n.startsWith('path-hygiene-')), [], 'no record was written');
});

test('Windows User PATH cleanup stops when the PATH changed during its backup, or on cancel', async (t) => {
  const s = sandbox(t);
  const changed = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }, { value: 'C:\\a;C:\\a;C:\\new', kind: 'String' }]);
  const res = await applyDoctorFix(dupPlan(), { platform: 'win32', winUserPathAdapter: changed, configDir: s.configDir, statFn: isDir, env: {} });
  assert.equal(res.status, 'failed');
  assert.match(res.error, /changed during the backup/);
  assert.deepEqual(changed.calls.writes, [], 'a newer PATH is never overwritten');

  const ctrl = new AbortController();
  ctrl.abort();
  const idle = pathAdapter([{ value: 'C:\\b;C:\\b', kind: 'String' }]);
  const cancelled = await applyDoctorFix(dupPlan(), { platform: 'win32', winUserPathAdapter: idle, configDir: s.configDir, statFn: isDir, env: {}, signal: ctrl.signal });
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(idle.calls.writes, []);
});

test('saveConfig() refuses to replace a config that changed after its backup', async (t) => {
  const s = sandbox(t);
  const cfg = path.join(s.configDir, 'config.json');
  fs.writeFileSync(cfg, '{"theme":"nord"}\n');
  const racing = {
    get theme() {
      fs.writeFileSync(cfg, '{"theme":"written-by-another-process"}\n'); // after the snapshot read the file
      return 'dracula';
    },
  };
  const res = await saveConfig(racing, { configDir: s.configDir, replace: true });
  assert.equal(res.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).theme, 'written-by-another-process', 'the unbacked write survives');
  const { backupConfigBeforeSave } = await import('../src/config-backup.js');
  const crypto = await import('node:crypto');
  const fresh = await backupConfigBeforeSave({ configDir: s.configDir }, null);
  assert.equal(fresh.expectedHash, crypto.createHash('sha256').update(fs.readFileSync(cfg)).digest('hex'));
});

test('a files-only pre-mutation backup never walks a target that became a directory', async (t) => {
  const s = sandbox(t);
  const { snapshotBeforeMutation } = await import('../src/auto-backup.js');
  const swapped = path.join(s.homeDir, 'export', 'CLAUDE.md');
  fs.mkdirSync(swapped, { recursive: true });
  fs.writeFileSync(path.join(swapped, 'unrelated.txt'), 'never captured\n');
  const res = await snapshotBeforeMutation('dotfiles-export', [swapped], { ...s.opts, fileTargets: [swapped] });
  assert.equal(res.ok, false, 'the type change is reported');
  const ids = listBackupSnapshots(s.opts).snapshots.map((x) => x.id);
  const captured = ids.flatMap((id) => getBackupSnapshot(id, s.opts).snapshot.entries.map((e) => e.path));
  assert.equal(captured.some((p) => p.endsWith('unrelated.txt')), false);
});

test('verify marks a blob it cannot open as unreadable, not corrupt', { skip: IS_WIN || IS_ROOT }, (t) => {
  const { s, one } = storeWithSnapshots(t);
  const blob = path.join(s.store, 'blobs', `${one.entries[0].sha256}.gz`);
  fs.chmodSync(blob, 0o000);
  let res;
  try {
    res = verifyBackupStore(s.opts);
  } finally {
    fs.chmodSync(blob, 0o600);
  }
  assert.equal(res.healthy, false);
  assert.deepEqual(res.corruptBlobs.map((b) => [b.sha256, b.transient]), [[one.entries[0].sha256, true]]);
  assert.equal(verifyBackupStore(s.opts).healthy, true, 'fixing the permissions restores it');
});

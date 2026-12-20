// Pre-mutation backup guards for update, repair, clean, dedupe and skill removal (Issue #259).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import {
  listBackupSnapshots,
  getBackupSnapshot,
} from '../../src/backup.js';
import {
  harnessBackupTargets,
  snapshotBeforeMutation,
  withPreMutationSnapshot,
  createDestructiveGate,
  createGuardedMutators,
  watchKeptInstall,
} from '../../src/auto-backup.js';
import { createCleanupActions } from '../../src/tui/actions/cleanup.js';

const HOUR = 3_600_000;

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-259-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'cfg', 'harness-mgr');
  fs.mkdirSync(configDir, { recursive: true });
  const write = (rel, body) => {
    const p = path.join(homeDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    return p;
  };
  const settings = write('.claude/settings.json', '{"a":1}\n');
  write('.claude/CLAUDE.md', '# rules\n');
  write('.codex/config.toml', 'x = 1\n');
  const store = path.join(configDir, 'backups');
  return { root, homeDir, configDir, store, write, settings, opts: { homeDir, configDir } };
}

const count = (s) => listBackupSnapshots(s.opts).snapshots?.length ?? 0;

test('harnessBackupTargets scopes to the harness and falls back to all for unknown ids', (t) => {
  const s = sandbox(t);
  const claude = harnessBackupTargets(['claude'], s.opts);
  assert.ok(claude.includes(s.settings));
  assert.ok(!claude.some((p) => p.includes('.codex')));
  const unknown = harnessBackupTargets(['mystery'], s.opts);
  assert.ok(unknown.some((p) => p.includes('.codex')));
});

test('snapshotBeforeMutation reports success, nothing-to-do, and failure', async (t) => {
  const s = sandbox(t);
  const ok = await snapshotBeforeMutation('update', [s.settings], s.opts);
  assert.equal(ok.ok, true);
  assert.equal(getBackupSnapshot(ok.backupId, s.opts).snapshot.trigger, 'auto:update');
  assert.deepEqual(await snapshotBeforeMutation('update', [path.join(s.homeDir, 'nope')], s.opts), { ok: true, backupId: null });
  fs.rmSync(s.store, { recursive: true, force: true });
  fs.writeFileSync(s.store, 'not a directory');
  const bad = await snapshotBeforeMutation('update', [s.settings], s.opts);
  assert.equal(bad.ok, false);
  assert.ok(bad.error);
});

test('withPreMutationSnapshot snapshots before running and warns on failure', async (t) => {
  const s = sandbox(t);
  const order = [];
  const wrapped = withPreMutationSnapshot(
    'update',
    () => [s.settings],
    async (h) => (order.push(`run:${h}:${count(s)}`), 'done'),
    { ...s.opts, onWarn: (m) => order.push(`warn:${m}`) }
  );
  assert.equal(await wrapped('claude'), 'done');
  assert.deepEqual(order, ['run:claude:1']);
  fs.rmSync(s.store, { recursive: true, force: true });
  fs.writeFileSync(s.store, 'x');
  assert.equal(await wrapped('claude'), 'done');
  assert.match(order[1], /^warn:/);
});

function sandboxEnv(t, s) {
  const next = {
    HOME: s.homeDir,
    USERPROFILE: s.homeDir,
    HM_CONFIG_DIR: s.configDir,
    HM_BACKUP_DIR: s.store,
    CODEX_HOME: path.join(s.homeDir, '.codex'),
    APPDATA: path.join(s.homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(s.homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(s.homeDir, '.config'),
    XDG_CACHE_HOME: path.join(s.homeDir, '.cache'),
  };
  const prev = Object.fromEntries(Object.keys(next).map((k) => [k, process.env[k]]));
  Object.assign(process.env, next);
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test('a failed backup blocks a destructive TUI action once; repeating it overrides', () => {
  const gate = createDestructiveGate();
  const failed = { ok: false, error: 'ENOSPC' };
  const first = gate('remove', failed);
  assert.equal(first.proceed, false);
  assert.match(first.error, /ENOSPC/);
  assert.equal(gate('remove', failed).proceed, true);
  assert.equal(gate('remove', failed).proceed, false);
  assert.equal(gate('other', { ok: true }).proceed, true);
});

test('guarded TUI mutators snapshot before update and refuse nothing when the backup works', async (t) => {
  const s = sandbox(t);
  sandboxEnv(t, s);
  if (os.homedir() !== s.homeDir) return t.skip('os.homedir() ignores HOME on this platform');
  const seen = [];
  const record = (name) => async () => (seen.push(`${name}:${count(s)}`), { ok: true });
  const guarded = createGuardedMutators(
    {
      updateHostHarness: record('update'),
      repairHostHarness: record('repair'),
      removeInstallAction: record('dedupe'),
    },
    { runSelfUpdate: record('self') }
  );
  await guarded.updateHostHarness({ id: 'claude', updateAction: { cmd: 'npm' } }, () => {});
  await guarded.repairHostHarness({ id: 'claude', repairAction: { cmd: 'npm' } }, () => {});
  await guarded.removeInstallAction({ label: 'x' }, () => {});
  assert.deepEqual(seen, ['update:1', 'repair:2', 'dedupe:3']);
});

test('a backup that skips an existing target is a failure, not an empty success', async (t) => {
  const s = sandbox(t);
  const big = s.write('.claude/settings.local.json', 'x'.repeat(3 * 1024 * 1024));
  const onlyBig = await snapshotBeforeMutation('dedupe', [big], s.opts);
  assert.equal(onlyBig.ok, false);
  assert.match(onlyBig.error, /settings\.local\.json/);
  assert.equal((await snapshotBeforeMutation('dedupe', [s.settings, big], s.opts)).ok, false);
  assert.equal((await snapshotBeforeMutation('clean', [big], { ...s.opts, allowSkipped: true })).ok, true);
});

test('hm clean does not delete a target replaced while its backup ran', async (t) => {
  const s = sandbox(t);
  const { cmdClean } = await import('../../src/cli/doctor.js');
  const updater = await import('../../src/updater.js');
  const doomed = path.join(s.root, 'tool.broken-1');
  fs.mkdirSync(doomed);
  const prevExit = process.exitCode;
  await cmdClean(
    { flags: new Set(['--all', '--yes', '-q']), positional: [] },
    {
      scanner: { scanLeftoverArtifacts: () => [{ path: doomed, name: 'tool.broken-1', isDirectory: true, type: 'broken-dir', sizeBytes: 0 }] },
      updater,
      preMutation: async () => {
        fs.rmSync(doomed, { recursive: true });
        fs.mkdirSync(doomed);
        fs.writeFileSync(path.join(doomed, 'precious'), 'x');
      },
    }
  );
  process.exitCode = prevExit;
  assert.equal(fs.existsSync(path.join(doomed, 'precious')), true);
});

test('cancelling during the dedupe backup removes nothing', async (t) => {
  sandboxEnv(t, sandbox(t));
  const ac = new AbortController();
  let removed = 0;
  const guarded = createGuardedMutators({ removeInstallAction: async () => ((removed += 1), { ok: true }) }, {});
  const pending = guarded.removeInstallAction({ label: 'cancel-me' }, () => {}, { signal: ac.signal });
  ac.abort();
  assert.equal((await pending).cancelled, true);
  assert.equal(removed, 0);
});

test('TUI cleanup deletes only the plan it checked before the backup', async (t) => {
  const s = sandbox(t);
  sandboxEnv(t, s);
  const updater = await import('../../src/updater.js');
  const older = s.write('bin/tool.exe.old.1', 'old');
  const newest = s.write('bin/tool.exe.old.2', 'new');
  const art = (p, mtimeMs) => ({ path: p, name: path.basename(p), type: 'old-binary', isDirectory: false, mtimeMs, sizeBytes: 3 });
  const seen = [];
  const guarded = createGuardedMutators(
    { ...updater, cleanLeftoverArtifacts: (list, o) => (seen.push(...list.map((a) => a.path)), updater.cleanLeftoverArtifacts(list, o)) },
    {}
  );
  const res = await guarded.cleanLeftoverArtifacts([art(older, 1000), art(newest, 2000)], { keepLatestOld: true });
  assert.deepEqual(seen, [older]);
  assert.equal(res.keptCount, 1);
  assert.equal(fs.existsSync(newest), true);
});

test('skill removal needs the skill file captured; expected asset exclusions are fine', async () => {
  const { missedSkillCapture } = await import('../../src/tui/actions/cleanup.js');
  const skill = path.resolve('/x/skill/SKILL.md');
  const entries = [{ path: skill, kind: 'file' }];
  const skip = (p, reason) => ({ path: path.resolve(p), reason });
  assert.equal(missedSkillCapture({ entries, skipped: [skip('/x/skill/a.png', 'binary')] }, skill), false);
  assert.equal(missedSkillCapture({ entries: [], skipped: [skip('/x/skill', 'excluded-dir')] }, skill), true);
  assert.equal(missedSkillCapture({ entries, skipped: [skip('/x/skill/b.md', 'read-error')] }, skill), true);
});

test('an unreadable hooks directory makes the pre-mutation backup fail', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('needs POSIX permissions');
  const s = sandbox(t);
  const hooks = path.dirname(s.write('.claude/hooks/a.sh', 'echo\n'));
  fs.chmodSync(hooks, 0o000);
  const res = await snapshotBeforeMutation('dedupe', harnessBackupTargets(['claude'], s.opts), s.opts);
  fs.chmodSync(hooks, 0o700);
  assert.equal(res.ok, false);
  assert.match(res.error, /hooks/);
});

async function runClean(artifact, preMutation) {
  const { cmdClean } = await import('../../src/cli/doctor.js');
  const updater = await import('../../src/updater.js');
  const prevExit = process.exitCode;
  await cmdClean(
    { flags: new Set(['--all', '--yes', '-q']), positional: [] },
    { scanner: { scanLeftoverArtifacts: () => [artifact] }, updater, preMutation }
  );
  process.exitCode = prevExit;
}

test('hm clean keeps a directory that gained a file while its backup ran', async (t) => {
  const s = sandbox(t);
  const dir = path.join(s.root, 'tool.broken-2');
  fs.mkdirSync(path.join(dir, 'inner'), { recursive: true });
  await runClean({ path: dir, name: 'tool.broken-2', isDirectory: true, type: 'broken-dir', sizeBytes: 0 }, async () => {
    fs.writeFileSync(path.join(dir, 'inner', 'late'), 'x');
  });
  assert.equal(fs.existsSync(path.join(dir, 'inner', 'late')), true);
});

test('hm clean still unlinks an unchanged leftover symlink', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const link = path.join(s.root, 'tool.old');
  fs.symlinkSync(s.settings, link);
  await runClean({ path: link, name: 'tool.old', isDirectory: false, type: 'old-binary', sizeBytes: 0 }, async () => {});
  assert.equal(fs.existsSync(link), false);
  assert.equal(fs.existsSync(s.settings), true);
});

const cannotUsePermissions = process.platform === 'win32' || process.getuid?.() === 0;

test('hm clean keeps a directory it cannot fingerprint', { skip: cannotUsePermissions }, async (t) => {
  const s = sandbox(t);
  const dir = path.join(s.root, 'tool.broken-3');
  const locked = path.join(dir, 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.chmodSync(locked, 0o000);
  await runClean({ path: dir, name: 'tool.broken-3', isDirectory: true, type: 'broken-dir', sizeBytes: 0 }, async () => {});
  fs.chmodSync(locked, 0o700);
  assert.equal(fs.existsSync(locked), true);
});

test('an inaccessible harness directory is a backup failure, not "nothing to back up"', { skip: cannotUsePermissions }, async (t) => {
  const s = sandbox(t);
  const claude = path.join(s.homeDir, '.claude');
  fs.chmodSync(claude, 0o000);
  const res = await snapshotBeforeMutation('dedupe', harnessBackupTargets(['claude'], s.opts), s.opts);
  fs.chmodSync(claude, 0o700);
  assert.equal(res.ok, false);
});

test('hm clean keeps a directory whose file was rewritten with the same size and mtime', async (t) => {
  const s = sandbox(t);
  const dir = path.join(s.root, 'tool.broken-4');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'f');
  fs.writeFileSync(file, 'aaaa');
  const stamp = new Date(Date.now() - HOUR);
  fs.utimesSync(file, stamp, stamp);
  await runClean({ path: dir, name: 'tool.broken-4', isDirectory: true, type: 'broken-dir', sizeBytes: 4 }, async () => {
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(file, 'bbbb');
    fs.utimesSync(file, stamp, stamp);
  });
  assert.equal(fs.existsSync(file), true);
});

test('discovery limits reach the pre-mutation guard even when every listed file is captured', async (t) => {
  const s = sandbox(t);
  for (let i = 0; i < 5; i++) s.write(`.claude/hooks/h${i}.sh`, 'echo\n');
  const targets = harnessBackupTargets(['claude'], { ...s.opts, maxWalkEntries: 2 });
  const res = await snapshotBeforeMutation('dedupe', targets, s.opts);
  assert.equal(res.ok, false);
  assert.match(res.error, /walk-limit/);
});

test('OpenCode targets include the shared ~/.agents/AGENTS.md', (t) => {
  const s = sandbox(t);
  const shared = s.write('.agents/AGENTS.md', 'x\n');
  assert.ok(harnessBackupTargets(['opencode'], s.opts).includes(shared));
});

test('cancelling during a TUI update backup does not run the update', async (t) => {
  const s = sandbox(t);
  const ac = new AbortController();
  let ran = 0;
  const wrapped = withPreMutationSnapshot('update', () => [s.settings], async () => (ran += 1), s.opts);
  const pending = wrapped({ id: 'claude' }, () => {}, { signal: ac.signal });
  ac.abort();
  assert.equal((await pending).cancelled, true);
  assert.equal(ran, 0);
});

test('logs excluded from a skill backup do not count as a failed capture', async () => {
  const { missedSkillCapture } = await import('../../src/tui/actions/cleanup.js');
  const skill = path.resolve('/x/skill/SKILL.md');
  const snapshot = { entries: [{ path: skill }], skipped: [{ path: '/x/skill/debug.log', reason: 'ephemeral-cache' }] };
  assert.equal(missedSkillCapture(snapshot, skill), false);
});

test('hm clean rechecks each target right before deleting it', async (t) => {
  const s = sandbox(t);
  const { removeCheckedArtifacts, treeIdentity } = await import('../../src/auto-backup.js');
  const [first, second] = ['a', 'b'].map((n) => ({ path: s.write(`${n}.old`, n), isDirectory: false }));
  const before = new Map([[first.path, await treeIdentity(first.path)], [second.path, await treeIdentity(second.path)]]);
  const removed = [];
  const res = await removeCheckedArtifacts([first, second], before, (list) => {
    removed.push(...list.map((a) => a.path));
    fs.writeFileSync(second.path, 'changed while the batch is running');
    return { removedCount: 1, freedBytes: 0, errors: [] };
  });
  assert.deepEqual(removed, [first.path]);
  assert.deepEqual(res.changed, [second.path]);
});

test('directory removal deletes only checked entries, never a late arrival', async (t) => {
  const s = sandbox(t);
  const { removeListedTree, treeIdentity } = await import('../../src/auto-backup.js');
  const dir = path.dirname(s.write('x.broken-7/inner/known', 'k'));
  const root = path.dirname(dir);
  const listed = [];
  await treeIdentity(root, listed);
  const late = path.join(dir, 'late');
  fs.writeFileSync(late, 'new');
  assert.throws(() => removeListedTree(listed), /ENOTEMPTY|EEXIST/);
  assert.equal(fs.existsSync(late), true);
  assert.equal(fs.existsSync(path.join(dir, 'known')), false);
});

test('TUI dedupe refuses when the kept install vanished during the backup', async (t) => {
  sandboxEnv(t, sandbox(t));
  let removed = 0;
  const guarded = createGuardedMutators({ removeInstallAction: async () => ((removed += 1), { ok: true }) }, {});
  const res = await guarded.removeInstallAction({ label: 'gone' }, () => {}, { keptPath: '/nonexistent/hm-kept' });
  assert.equal(res.ok, false);
  assert.equal(removed, 0);
});

test('the Doctor duplicate fixer is blocked when its backup fails', async () => {
  const { applyDuplicateWithBackup } = await import('../../src/doctor-fixers.js');
  let removed = 0;
  const res = await applyDuplicateWithBackup(
    { id: 'claude' },
    { preBackup: async () => ({ ok: false, error: 'store locked' }) },
    async () => ((removed += 1), { ok: true })
  );
  assert.equal(res.ok, false);
  assert.match(res.error, /store locked/);
  assert.equal(removed, 0);
});

test('a harness directory linked outside the allowed roots fails the backup', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const outside = path.join(s.root, 'elsewhere');
  fs.renameSync(path.join(s.homeDir, '.claude'), outside);
  fs.symlinkSync(outside, path.join(s.homeDir, '.claude'));
  const res = await snapshotBeforeMutation('dedupe', harnessBackupTargets(['claude'], s.opts), s.opts);
  assert.equal(res.ok, false);
  assert.match(res.error, /outside-root/);
});

test('CODEX_HOME profiles are backed up for codex', (t) => {
  const s = sandbox(t);
  const alt = s.write('alt-codex/config.toml', 'y = 2\n');
  assert.ok(harnessBackupTargets(['codex'], { ...s.opts, codexHome: path.dirname(alt) }).includes(alt));
});

test('#630: a CODEX_HOME outside HOME is captured and restored, not skipped as outside-root', async (t) => {
  const s = sandbox(t);
  const codexHome = path.join(s.root, 'codex elsewhere');
  fs.mkdirSync(codexHome, { recursive: true });
  const cfg = path.join(codexHome, 'config.toml');
  fs.writeFileSync(cfg, 'model = "a"\n');
  const opts = { ...s.opts, codexHome };
  const { createBackupSnapshot, restoreBackupSnapshot } = await import('../../src/backup.js');
  const snap = createBackupSnapshot(opts);
  assert.equal(snap.ok, true);
  assert.ok(!snap.snapshot.skipped.some((e) => e.path === cfg), JSON.stringify(snap.snapshot.skipped));
  assert.ok(snap.snapshot.entries.some((e) => e.path === cfg));
  fs.writeFileSync(cfg, 'model = "a"\r\n');
  const res = await restoreBackupSnapshot(snap.snapshot.id, { ...opts, yes: true });
  assert.equal(res.ok, true, res.error);
  assert.equal(fs.readFileSync(cfg, 'utf8'), 'model = "a"\n');
});

test('TUI cleanup keeps and reports an artifact it cannot verify', { skip: cannotUsePermissions }, async (t) => {
  const s = sandbox(t);
  sandboxEnv(t, s);
  const updater = await import('../../src/updater.js');
  const dir = path.join(s.root, 'x.broken-9');
  const locked = path.join(dir, 'locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.chmodSync(locked, 0o000);
  const guarded = createGuardedMutators(updater, {});
  const res = await guarded.cleanLeftoverArtifacts([{ path: dir, isDirectory: true, type: 'broken-dir' }], { includeDirs: true });
  fs.chmodSync(locked, 0o700);
  assert.equal(fs.existsSync(locked), true);
  assert.match(res.backupWarning, /changed or could not be checked/);
});

test('directory removal stops when a checked subdirectory is swapped for a link', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const { removeListedTree, treeIdentity } = await import('../../src/auto-backup.js');
  const inner = path.dirname(s.write('y.broken-1/inner/f', 'k'));
  const outside = path.dirname(s.write('precious/f', 'keep me'));
  const listed = [];
  await treeIdentity(path.dirname(inner), listed);
  fs.renameSync(inner, `${inner}.moved`);
  fs.symlinkSync(outside, inner);
  assert.throws(() => removeListedTree(listed), /changed/);
  assert.equal(fs.readFileSync(path.join(outside, 'f'), 'utf8'), 'keep me');
});

test('Codex override and shared instructions are in its pre-mutation targets', (t) => {
  const s = sandbox(t);
  const override = s.write('.codex/AGENTS.override.md', 'o\n');
  const shared = s.write('.agents/AGENTS.md', 's\n');
  const targets = harnessBackupTargets(['codex'], s.opts);
  assert.ok(targets.includes(override) && targets.includes(shared));
});

test('cancellation during the final check stops cleanup', async (t) => {
  const s = sandbox(t);
  const { removeCheckedArtifacts, treeIdentity } = await import('../../src/auto-backup.js');
  const item = { path: s.write('c.old', 'c'), isDirectory: false };
  const before = new Map([[item.path, await treeIdentity(item.path)]]);
  const ac = new AbortController();
  const pending = removeCheckedArtifacts([item], before, () => assert.fail('removed after cancel'), ac.signal);
  ac.abort();
  await pending;
  assert.equal(fs.existsSync(item.path), true);
});

test('TUI dedupe refuses when the kept executable is retargeted during the backup', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  sandboxEnv(t, s);
  const good = s.write('keep/bin', 'good');
  const dup = s.write('dup/bin', 'dup');
  const kept = path.join(s.homeDir, 'kept');
  fs.symlinkSync(good, kept);
  let removed = 0;
  const guarded = createGuardedMutators({ removeInstallAction: async () => ((removed += 1), { ok: true }) }, {});
  const pending = guarded.removeInstallAction({ label: 'retarget', path: path.dirname(dup) }, () => {}, { keptPath: kept });
  fs.rmSync(kept);
  fs.symlinkSync(dup, kept);
  assert.equal((await pending).ok, false);
  assert.equal(removed, 0);
});

test('pending pre-mutation backups can be awaited before exit', async (t) => {
  const s = sandbox(t);
  const { pendingMutationBackups, settleMutationBackups } = await import('../../src/auto-backup.js');
  const run = snapshotBeforeMutation('update', [s.settings], s.opts);
  assert.equal(pendingMutationBackups(), 1);
  await settleMutationBackups();
  assert.equal(pendingMutationBackups(), 0);
  await run;
});

test('removal footprints cover filePath, dir and prefix, so the kept install survives', async (t) => {
  const s = sandbox(t);
  const wrapper = path.join(s.homeDir, 'wrapper');
  const inWrapper = s.write('wrapper/node_modules/.bin/tool', 'kept');
  const prefix = path.join(s.homeDir, 'prefix');
  const inPrefix = s.write('prefix/lib/node_modules/@acme/tool/cli.js', 'kept');
  s.write('prefix/lib/node_modules/@acme/tool/package.json', '{"bin":{"tool":"cli.js"}}');
  const shim = s.write('prefix/bin/tool', 'shim');
  const neighbour = s.write('prefix/bin/other', 'native');
  const project = s.write('project/node_modules/tool/cli.js', 'kept');

  const refuses = async (kept, action) => (await watchKeptInstall(kept)([action])) !== null;
  assert.equal(await refuses(inWrapper, { type: 'file', filePath: inWrapper }), true);
  assert.equal(await refuses(inWrapper, { type: 'local-npm-dir', dir: wrapper, pkg: 'tool', verifiedWrapper: true }), true);
  assert.equal(await refuses(project, { type: 'npm-local', dir: path.join(s.homeDir, 'project'), pkg: 'tool' }), true);
  const global = { type: 'npm-global', pkg: '@acme/tool', prefix };
  assert.equal(await refuses(inPrefix, global), true);
  assert.equal(await refuses(shim, global), true);
  // Another install that merely shares the prefix is not part of the package.
  assert.equal(await refuses(neighbour, global), false);
  assert.equal(await refuses(neighbour, { type: 'file', filePath: shim }), false);
});

test('removing a link to the kept file is safe; removing a link the kept path goes through is not', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const real = s.write('real/tool', 'bin');
  const middle = path.join(s.homeDir, 'middle');
  const kept = path.join(s.homeDir, 'kept');
  fs.symlinkSync(real, middle);
  fs.symlinkSync(middle, kept);
  assert.equal(await watchKeptInstall(real)([{ type: 'file', filePath: middle }]), null);
  assert.match(await watchKeptInstall(kept)([{ type: 'file', filePath: middle }]), /chosen to keep/);
});

test('interactive dedupe aborts when the kept link is retargeted during the backup', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  sandboxEnv(t, s);
  const good = s.write('keep/tool', 'good');
  const dup = s.write('dup/tool', 'dup');
  const kept = path.join(s.homeDir, 'kept-tool');
  fs.symlinkSync(good, kept);
  const { cmdDedupe } = await import('../../src/cli/doctor.js');
  const harness = {
    id: 'claude',
    name: 'Claude Code',
    installed: true,
    health: 'ok',
    activePath: kept,
    source: 'native',
    installedVersion: '1.0.0',
    commands: ['claude'],
    duplicates: [{ path: dup, source: 'native', version: '1.0.0', removeAction: { type: 'file', filePath: dup, label: 'x' } }],
  };
  let removed = 0;
  const answers = new PassThrough();
  const output = new PassThrough();
  output.isTTY = true;
  answers.isTTY = true;
  let prompts = 0;
  output.on('data', (d) => {
    if (/\? \[|\[y\/N\]/.test(String(d))) setImmediate(() => answers.write(prompts++ === 0 ? '1\n' : 'y\n'));
  });
  await assert.rejects(
    cmdDedupe(
      { positional: ['claude'], flags: new Set(), stdin: answers, stderr: output, isInteractive: true },
      {
        scanner: { scanHostHarnesses: async () => ({ harnesses: [harness] }) },
        isInteractive: () => true,
        updater: { runDedupeRemovalPlan: async () => ((removed += 1), { ok: true }), removeInstallAction: () => {} },
        preMutation: async () => {
          fs.rmSync(kept);
          fs.symlinkSync(dup, kept);
        },
      }
    ),
    /now points elsewhere/
  );
  assert.equal(removed, 0);
});

test('Ctrl+C during the cleanup backup deletes nothing', async (t) => {
  const s = sandbox(t);
  sandboxEnv(t, s);
  const updater = await import('../../src/updater.js');
  const leftover = s.write('bin/tool.exe.old.1', 'old');
  const art = { path: leftover, name: 'tool.exe.old.1', type: 'old-binary', isDirectory: false, mtimeMs: 1, sizeBytes: 3 };
  const ac = new AbortController();
  const guarded = createGuardedMutators(updater, {});
  const pending = guarded.cleanLeftoverArtifacts([art], { keepLatestOld: false, signal: ac.signal });
  ac.abort();
  assert.equal((await pending).cancelled, true);
  assert.equal(fs.existsSync(leftover), true);
});

test('the skill-removal override applies only to the copy that was warned about', async (t) => {
  const s = sandbox(t);
  sandboxEnv(t, s);
  const skill = s.write('.claude/skills/demo/SKILL.md', '# demo\n');
  const state = {};
  const notices = [];
  const runtime = { exited: false };
  let onBackup = () => {};
  const { confirmRemoveSkillCopy } = createCleanupActions({
    state,
    runtime,
    services: { createPreMutationBackupAsync: async () => (onBackup(), { ok: false, error: 'disk full' }) },
    core: { setNotice: (level, text) => notices.push(text), render: () => {}, refreshAll: async () => {} },
    actions: { showErrorDetails: () => {} },
  });
  const attempt = async () => {
    confirmRemoveSkillCopy(skill, { name: 'demo' });
    assert.ok(state.confirm, notices.at(-1));
    await state.confirm.onConfirm();
    state.confirm = null;
  };

  await attempt();
  assert.equal(fs.existsSync(skill), true);
  // Reinstalled at the same path: warned afresh.
  fs.rmSync(path.dirname(skill), { recursive: true });
  s.write('.claude/skills/demo/SKILL.md', '# reinstalled demo\n');
  await attempt();
  assert.equal(fs.existsSync(skill), true);
  // Ctrl+C during the backup of the confirming attempt keeps the copy.
  onBackup = () => (runtime.exited = true);
  await attempt();
  assert.equal(fs.existsSync(skill), true);
  onBackup = () => {};
  runtime.exited = false;
  await attempt();
  assert.equal(fs.existsSync(skill), false);
});

test('files excluded by design in a harness tree do not block a destructive change', async (t) => {
  const s = sandbox(t);
  sandboxEnv(t, s);
  s.write('.claude/hooks/.DS_Store', Buffer.from([0, 1, 2, 0]));
  const res = await snapshotBeforeMutation('dedupe', harnessBackupTargets(['claude'], s.opts), s.opts);
  assert.equal(res.ok, true, res.error);
});

test('round 3: a withdrawal during backup cancels updates, repairs, arch fixes and parent reinstalls', async t => {
  const s = sandbox(t);
  sandboxEnv(t, s);
  if (os.homedir() !== s.homeDir) return t.skip('os.homedir() ignores HOME on this platform');
  const { approvedUpdateGuard } = await import('../../src/tui/update-gating.js');
  const { runBatchHarnessUpdates } = await import('../../src/tui/batch-update.js');
  const stale = () => assert.fail('obsolete command after backup');
  const guarded = createGuardedMutators({
    updateHostHarness: stale, repairHostHarness: stale, fixHarnessArch: stale, installDiscoverHarness: stale,
  }, null);
  for (const [name, key] of [
    ['updateHostHarness', 'updateAction'], ['repairHostHarness', 'repairAction'],
    ['fixHarnessArch', 'fixArchAction'], ['installDiscoverHarness', 'defaultInstall'],
  ]) {
    const item = { id: 'claude', installed: true, [key]: { cmd: 'npm', args: ['install', '-g', 'demo'] } };
    const state = { harnesses: [item] };
    const cancelIfChanged = approvedUpdateGuard(state, item, () => {});
    assert.equal(cancelIfChanged(), false);
    const pending = name === 'updateHostHarness'
      ? runBatchHarnessUpdates({ state, items: [item], updateHostHarness: guarded.updateHostHarness, render() {}, onLine() {} })
      : guarded[name](item, () => {}, { cancelIfChanged });
    state.harnesses = [{ ...item, [key]: null }];
    const result = await pending;
    assert.equal(result.cancelled, true, name);
    assert.equal(result.ok, false, name);
  }
  assert.ok(count(s) > 0);
});

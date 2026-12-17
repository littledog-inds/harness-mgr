// Follow-ups for the pre-mutation backup guards (Issue #544).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { listBackupSnapshots, getBackupSnapshot } from '../../src/backup.js';
import {
  createGuardedMutators,
  createMutationBatch,
  harnessBackupTargets,
  harnessBackupTargetsAsync,
  snapshotBeforeMutation,
  snapshotForBatch,
  watchKeptInstall,
  withPreMutationSnapshot,
} from '../../src/auto-backup.js';
import { applyDoctorFix, createDoctorFixBatches } from '../../src/doctor-fixers.js';
import { runSelfUpdate } from '../../src/self-update.js';
import { skillCaptureProblem, createCleanupActions } from '../../src/tui/actions/cleanup.js';

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-544-')));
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
  write('.claude/settings.json', '{"a":1}\n');
  write('.codex/config.toml', 'x = 1\n');
  write('.gemini/settings.json', '{}\n');
  const store = path.join(configDir, 'backups');
  return { root, homeDir, configDir, store, write, opts: { homeDir, configDir } };
}

/** Points every location hm resolves at the sandbox, so nothing reaches the real home or store. */
function sandboxEnv(t, s, extra = {}) {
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
    ...extra,
  };
  const prev = Object.fromEntries(Object.keys(next).map((k) => [k, process.env[k]]));
  Object.assign(process.env, next);
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  return os.homedir() === s.homeDir;
}

const count = (s) => listBackupSnapshots(s.opts).snapshots?.length ?? 0;

/** Silences console output of a CLI command and restores the exit code. */
async function quietly(fn) {
  const { log, error } = console;
  const write = process.stderr.write;
  const savedExit = process.exitCode;
  const out = [];
  console.log = (line = '') => out.push(String(line));
  console.error = (line = '') => out.push(String(line));
  process.stderr.write = (chunk) => (out.push(String(chunk)), true);
  let exitCode;
  try {
    await fn();
  } finally {
    exitCode = process.exitCode;
    console.log = log;
    console.error = error;
    process.stderr.write = write;
    process.exitCode = savedExit;
  }
  return { out: out.join('\n'), exitCode };
}

// ── 1. Doctor leftover-artifact fix keeps the backup warning ──────────────────────────────────

test('Doctor artifact fix reports the backup warning even when files were removed', async () => {
  const plan = { kind: 'artifact', status: 'planned', ok: true, artifacts: [{ path: '/a.old' }], includeDirs: false };
  const clean = async () => ({ removedCount: 2, freedBytes: 2048, errors: [], keptCount: 0, backupWarning: 'Pre-clean backup failed: disk full' });
  const res = await applyDoctorFix(plan, { cleanLeftoverArtifacts: clean });
  assert.equal(res.status, 'applied');
  assert.match(res.message, /Removed 2 leftover artifact/);
  assert.deepEqual(res.warnings, ['Pre-clean backup failed: disk full']);

  const failing = async () => ({
    removedCount: 1,
    freedBytes: 4,
    errors: [{ path: '/b.old', error: 'EACCES' }],
    backupWarning: 'Pre-clean backup failed: disk full',
  });
  const failed = await applyDoctorFix(plan, { cleanLeftoverArtifacts: failing });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.removedCount, 1);
  assert.deepEqual(failed.warnings, ['Pre-clean backup failed: disk full']);

  // Nothing removed and only a warning: still a failure that names the warning.
  const none = await applyDoctorFix(plan, {
    cleanLeftoverArtifacts: async () => ({ removedCount: 0, freedBytes: 0, errors: [], backupWarning: 'Kept 1 item(s)' }),
  });
  assert.equal(none.status, 'failed');
  assert.equal(none.error, 'Kept 1 item(s)');

  // No warning: no warnings to show.
  const clear = await applyDoctorFix(plan, { cleanLeftoverArtifacts: async () => ({ removedCount: 1, freedBytes: 1, errors: [] }) });
  assert.deepEqual(clear.warnings, []);
});

test('Doctor artifact fix through the real guarded cleanup: a failed backup keeps the file unless forced (#644)', async (t) => {
  const s = sandbox(t);
  const ok = sandboxEnv(t, s);
  if (!ok) return t.skip('os.homedir() ignores HOME on this platform');
  fs.writeFileSync(s.store, 'not a directory'); // the backup store cannot be created
  const artifact = path.join(s.homeDir, 'bin', 'tool.old');
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, 'old');
  const plan = {
    kind: 'artifact',
    status: 'planned',
    ok: true,
    includeDirs: false,
    artifacts: [{ path: artifact, name: 'tool.old', type: 'old-binary', isDirectory: false, sizeBytes: 3 }],
  };
  const blocked = await applyDoctorFix(plan, {});
  assert.equal(blocked.status, 'failed');
  assert.match(blocked.error, /Pre-clean backup failed.*--force/);
  assert.equal(fs.existsSync(artifact), true);
  const res = await applyDoctorFix(plan, { force: true });
  assert.equal(fs.existsSync(artifact), false);
  assert.equal(res.status, 'applied', res.error);
  assert.equal(res.warnings.length, 1);
  assert.match(res.warnings[0], /Pre-clean backup failed/);
});

// ── 2. One snapshot per batch ─────────────────────────────────────────────────────────────────

test('a batch of guarded updates and repairs takes one snapshot that covers every harness', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const calls = [];
  const guarded = createGuardedMutators(
    {
      updateHostHarness: async (h) => (calls.push(`update:${h.id}`), { ok: true }),
      repairHostHarness: async (h) => (calls.push(`repair:${h.id}`), { ok: true }),
    },
    null
  );
  const mutationBatch = createMutationBatch(['claude', 'codex', 'gemini']);
  const warn = [];
  const onLine = (line, isErr) => isErr && warn.push(line);
  await guarded.updateHostHarness({ id: 'claude', updateAction: { cmd: 'npm' } }, onLine, { mutationBatch });
  await guarded.updateHostHarness({ id: 'codex', updateAction: { cmd: 'npm' } }, onLine, { mutationBatch });
  await guarded.repairHostHarness({ id: 'gemini', repairAction: { cmd: 'npm' } }, onLine, { mutationBatch });
  assert.deepEqual(calls, ['update:claude', 'update:codex', 'repair:gemini']);
  assert.deepEqual(warn, []);
  const { snapshots } = listBackupSnapshots(s.opts);
  assert.equal(snapshots.length, 1);
  const files = getBackupSnapshot(snapshots[0].id, s.opts).snapshot.entries.map((e) => e.path);
  for (const dir of ['.claude', '.codex', '.gemini']) {
    assert.ok(files.some((f) => f.includes(`${path.sep}${dir}${path.sep}`)), `${dir} is in the batch snapshot`);
  }
  // Without a batch, each call takes its own snapshot (the old behaviour).
  await guarded.updateHostHarness({ id: 'claude', updateAction: { cmd: 'npm' } }, onLine, {});
  assert.equal(count(s), 2);
});

test('a failed batch snapshot warns once, and every mutation still runs', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  fs.writeFileSync(s.store, 'x');
  const ran = [];
  const warned = [];
  const update = withPreMutationSnapshot('update', () => [], async (h) => ran.push(h.id), {
    onWarn: (message) => warned.push(message),
  });
  const mutationBatch = createMutationBatch(['claude', 'codex']);
  await update({ id: 'claude' }, () => {}, { mutationBatch });
  await update({ id: 'codex' }, () => {}, { mutationBatch });
  assert.deepEqual(ran, ['claude', 'codex']);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /^Pre-update backup failed/);
});

test('an update with no command to run takes no snapshot', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const guarded = createGuardedMutators({ updateHostHarness: async () => ({ ok: false, skipped: true }) }, null);
  await guarded.updateHostHarness({ id: 'claude', updateAction: { cmd: null } }, () => {});
  assert.equal(count(s), 0);
});

test('TUI app, LSP and utility updates skip harness snapshots and respect cancellation', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const ran = [];
  const guarded = createGuardedMutators({
    updateHostHarness: async (target, _onLine, opts) => {
      ran.push([target.id, opts]);
      return { ok: true };
    },
  }, null);
  const opts = { signal: new AbortController().signal };
  const targets = [
    { kind: 'lsp', id: 'lsp-pyright' },
    { kind: 'app', id: 'desktop-editor' },
    { itemKind: 'utility', id: 'utility-tool' },
  ].map((target) => ({ ...target, updateAction: { cmd: 'npm' } }));
  for (const target of targets) {
    await guarded.updateHostHarness(target, () => {}, opts);
  }
  assert.equal(count(s), 0);
  const cancelled = await guarded.updateHostHarness(targets[0], () => {}, { signal: AbortSignal.abort() });
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(ran, targets.map((target) => [target.id, opts]));

  for (const itemKind of ['cli', 'tui']) {
    await guarded.updateHostHarness({ id: 'claude', itemKind, updateAction: { cmd: 'npm' } }, () => {}, opts);
  }
  assert.equal(count(s), 2);
});

test('a bulk TUI dedupe shares one snapshot across its removals', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const { runDedupeRemovalPlan } = await import('../../src/updater.js');
  const removed = [];
  const guarded = createGuardedMutators({ removeInstallAction: async (a) => (removed.push(a.filePath), { ok: true }) }, null);
  const items = ['one', 'two', 'three'].map((n) => ({ source: n, removeAction: { type: 'file', filePath: path.join(s.root, n) } }));
  const res = await runDedupeRemovalPlan(items, {
    showHeaders: false,
    mutationBatch: createMutationBatch(['claude']),
    removeAction: (a, log, o) => guarded.removeInstallAction(a, log, { ...o, harnessId: 'claude' }),
    env: {},
  });
  assert.equal(res.ok, true);
  assert.equal(removed.length, 3);
  assert.equal(count(s), 1);
});

test('hm update --all and hm repair --all take one snapshot for the whole batch', async () => {
  const { cmdUpdate } = await import('../../src/cli/packages.js');
  const { cmdRepair } = await import('../../src/cli/doctor.js');
  const { parseCliArgs, createCliContext } = await import('../../src/cli/shared.js');
  const outdated = (id) => ({
    id,
    name: id,
    installed: true,
    commands: [id],
    updateStatus: 'outdated',
    installedVersion: '1.0.0',
    latestVersion: '2.0.0',
    updateAction: { cmd: 'npm', args: ['i'], label: 'npm i' },
  });
  const guards = [];
  const preMutation = async (_ctx, action, ids) => guards.push([action, ids]);
  const updated = [];
  await quietly(() =>
    cmdUpdate(createCliContext(parseCliArgs(['update', '--all', '--json'])), {
      scanner: { scanHostHarnesses: async () => ({ harnesses: [outdated('alpha'), outdated('beta')] }) },
      versions: { checkLatestVersions: async () => {} },
      updater: { updateHostHarness: async (h) => (updated.push(h.id), { ok: true, code: 0 }) },
      preMutation,
    })
  );
  assert.deepEqual(updated, ['alpha', 'beta']);
  assert.deepEqual(guards, [['update', ['alpha', 'beta']]]);

  guards.length = 0;
  const broken = (id) => ({ id, name: id, installed: true, commands: [id], health: 'needs-repair', repairAction: { cmd: 'npm', label: 'fix' } });
  const repaired = [];
  await quietly(() =>
    cmdRepair(createCliContext(parseCliArgs(['repair', '--all', '-y'])), [broken('alpha'), broken('beta')], false, {
      repairHostHarness: async (h) => (repaired.push(h.id), { ok: true, code: 0 }),
      preMutation,
    })
  );
  assert.deepEqual(repaired, ['alpha', 'beta']);
  assert.deepEqual(guards, [['repair', ['alpha', 'beta']]]);
});

test('Doctor fix-all batches group repairs and duplicates by kind', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const plan = (kind, id) => ({ kind, item: { harness: { id } } });
  const batches = createDoctorFixBatches([plan('repair', 'claude'), plan('repair', 'codex'), plan('duplicate', 'gemini'), plan('path', 'x')]);
  assert.deepEqual(batches.repair.harnessIds, ['claude', 'codex']);
  assert.deepEqual(batches.duplicate.harnessIds, ['gemini']);
  const first = await snapshotForBatch(batches.repair, 'repair', s.opts);
  const again = await snapshotForBatch(batches.repair, 'repair', s.opts);
  assert.equal(first.ok, true, first.error);
  assert.equal(again.backupId, first.backupId);
  assert.equal(count(s), 1);
});

// ── 3. Remaining mutators ─────────────────────────────────────────────────────────────────────

test('architecture fix, reinstall, PATH edit and script approval snapshot first; no-op calls do not', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s, { SHELL: '/bin/zsh' })) return t.skip('os.homedir() ignores HOME on this platform');
  const updater = await import('../../src/updater.js');
  const zshrc = s.write('.zshrc', 'export A=1\n');
  const prefix = path.join(s.homeDir, 'tools');
  s.write('tools/package.json', '{"allowScripts":{}}\n');
  const order = [];
  const step = (name) => async () => (order.push(`${name}:${count(s)}`), { ok: true });
  const guarded = createGuardedMutators(
    {
      ...updater,
      fixHarnessArch: step('arch'),
      installDiscoverHarness: step('install'),
      addDirToUserPath: step('path'),
      approveAndRebuildNpmScripts: step('approve'),
    },
    null
  );
  await guarded.fixHarnessArch({ id: 'claude', fixArchAction: { cmd: 'npm', isCheckOnly: true } }, () => {});
  await guarded.fixHarnessArch({ id: 'claude', fixArchAction: { cmd: 'npm' } }, () => {});
  // A fresh install, or something that is not a harness, writes nothing worth a snapshot.
  await guarded.installDiscoverHarness({ id: 'claude', defaultInstall: { cmd: 'npm' } }, () => {});
  await guarded.installDiscoverHarness({ id: 'mcp-context7', alreadyInstalled: true, defaultInstall: { cmd: 'npm' } }, () => {});
  await guarded.installDiscoverHarness({ id: 'claude', alreadyInstalled: true, defaultInstall: { cmd: 'npm' } }, () => {});
  await guarded.addDirToUserPath(path.join(s.homeDir, 'bin'), () => {});
  await guarded.approveAndRebuildNpmScripts({ prefixDir: prefix, pkgNames: ['x'], onLine: () => {} });
  if (process.platform === 'win32') return; // the Windows user PATH lives in the registry
  assert.deepEqual(order, ['arch:0', 'arch:1', 'install:1', 'install:1', 'install:2', 'path:3', 'approve:4']);
  const { snapshots } = listBackupSnapshots(s.opts);
  const byTrigger = new Map(snapshots.map((x) => [x.trigger, x.id]));
  const files = (trigger) => getBackupSnapshot(byTrigger.get(trigger), s.opts).snapshot.entries.map((e) => e.path);
  assert.ok(files('auto:path').includes(zshrc));
  assert.ok(files('auto:allow-scripts').includes(path.join(prefix, 'package.json')));
  assert.ok(byTrigger.has('auto:arch-fix') && byTrigger.has('auto:install'));
});

test('resolveUserPathProfile names the file addDirToUserPath appends to', async () => {
  const { resolveUserPathProfile } = await import('../../src/updater.js');
  const home = path.join(os.tmpdir(), 'hm-544-home');
  assert.equal(resolveUserPathProfile({ isWin: true }), null);
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/bin/zsh' } }).profilePath, path.join(home, '.zshrc'));
  assert.equal(resolveUserPathProfile({ isWin: false, homeDir: home, env: {} }).profilePath, path.join(home, '.bashrc'));
  const fish = resolveUserPathProfile({ isWin: false, homeDir: home, env: { SHELL: '/usr/bin/fish' } });
  assert.match(fish.profilePath, /harness-mgr\.fish$/);
  assert.match(fish.legacyFishPath, /harness-manager\.fish$/);
});

// ── 4. Discovery yields to the event loop ─────────────────────────────────────────────────────

test('pre-mutation discovery and checks yield to the event loop', async (t) => {
  const s = sandbox(t);
  for (let i = 0; i < 400; i++) s.write(`.claude/hooks/h${i}.sh`, `echo ${i}\n`);
  let ticks = 0;
  let running = true;
  const spin = () => {
    if (!running) return;
    ticks++;
    setImmediate(spin);
  };
  setImmediate(spin);
  const targets = await harnessBackupTargetsAsync(['claude'], s.opts);
  const afterDiscovery = ticks;
  const res = await snapshotBeforeMutation('update', targets, s.opts);
  running = false;
  assert.equal(res.ok, true, res.error);
  assert.ok(afterDiscovery > 0, 'the event loop ran during discovery');
  assert.ok(ticks > afterDiscovery, 'the event loop ran during the snapshot checks');
  // Same selection as the synchronous variant, failures included.
  const sync = harnessBackupTargets(['claude'], s.opts);
  assert.deepEqual([...targets].sort(), [...sync].sort());
  assert.deepEqual(targets.missed, sync.missed);
  assert.ok(!targets.some((p) => p.includes(`${path.sep}skills${path.sep}`)), 'skills are not walked');
});

// ── 6. Cancelled clean and Doctor fix keep their partial report ───────────────────────────────

test('a cancelled Doctor artifact fix reports its partial counts and failures', async () => {
  const plan = { kind: 'artifact', status: 'planned', ok: true, artifacts: [{ path: '/a.old' }], includeDirs: false };
  const res = await applyDoctorFix(plan, {
    cleanLeftoverArtifacts: async () => ({
      removedCount: 1,
      freedBytes: 4,
      errors: [{ path: '/b.old', error: 'EBUSY: busy' }],
      cancelled: true,
      backupWarning: 'Pre-clean backup failed: x',
    }),
  });
  assert.equal(res.status, 'cancelled');
  assert.equal(res.ok, false);
  assert.equal(res.removedCount, 1);
  assert.equal(res.freedBytes, 4);
  assert.match(res.error, /Cancelled after it removed 1 leftover artifact\(s\)/);
  assert.match(res.error, /EBUSY: busy/);
  assert.deepEqual(res.warnings, ['Pre-clean backup failed: x']);
});

test('a cancelled hm clean reports partial counts and failures, then exits 130', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const { cmdClean } = await import('../../src/cli/doctor.js');
  const updater = await import('../../src/updater.js');
  const files = ['a.old', 'b.old', 'c.old'].map((n) => s.write(`bin/${n}`, 'old'));
  const controller = new AbortController();
  let calls = 0;
  const fakeUpdater = {
    ...updater,
    cleanLeftoverArtifacts: (list) => {
      calls++;
      if (calls === 1) {
        fs.rmSync(list[0].path);
        return { removedCount: 1, freedBytes: 3, errors: [] };
      }
      controller.abort(); // Ctrl+C while the second item fails
      return { removedCount: 0, freedBytes: 0, errors: [{ path: list[0].path, error: 'EPERM: locked' }] };
    },
  };
  const artifacts = files.map((p) => ({ path: p, name: path.basename(p), type: 'old-binary', isDirectory: false, sizeBytes: 3 }));
  const { out, exitCode } = await quietly(() =>
    cmdClean(
      { flags: new Set(['--all', '--yes', '--json']), positional: [], signal: controller.signal },
      { scanner: { scanLeftoverArtifacts: () => artifacts }, updater: fakeUpdater, preMutation: async () => {} }
    )
  );
  assert.equal(exitCode, 130);
  const json = JSON.parse(out.slice(out.indexOf('{')));
  assert.equal(json.cancelled, true);
  assert.equal(json.ok, false);
  assert.equal(json.removedCount, 1);
  assert.equal(json.freedBytes, 3);
  assert.equal(json.errors.length, 1);
  assert.match(json.errors[0].error, /EPERM/);
  assert.equal(fs.existsSync(files[2]), true, 'nothing runs after the cancel');

  // Text mode says the same.
  const again = ['d.old', 'e.old', 'f.old'].map((n) => s.write(`bin/${n}`, 'old'));
  const c2 = new AbortController();
  calls = 0;
  controller.abort = () => c2.abort();
  const text = await quietly(() =>
    cmdClean(
      { flags: new Set(['--all', '--yes']), positional: [], signal: c2.signal },
      {
        scanner: { scanLeftoverArtifacts: () => again.map((p) => ({ path: p, name: path.basename(p), type: 'old-binary', isDirectory: false, sizeBytes: 3 })) },
        updater: fakeUpdater,
        preMutation: async () => {},
      }
    )
  );
  assert.equal(text.exitCode, 130);
  assert.match(text.out, /Cancelled after removing 1 artifact\(s\), freed 3 B/);
  assert.match(text.out, /Failed to remove .*EPERM/);
});

test('Ctrl+C during the hm clean backup reports that nothing was removed', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const { cmdClean } = await import('../../src/cli/doctor.js');
  const updater = await import('../../src/updater.js');
  const file = s.write('bin/x.old', 'old');
  const controller = new AbortController();
  const preMutation = async () => {
    controller.abort();
    controller.signal.throwIfAborted();
  };
  const { out, exitCode } = await quietly(() =>
    cmdClean(
      { flags: new Set(['--all', '--yes']), positional: [], signal: controller.signal },
      {
        scanner: { scanLeftoverArtifacts: () => [{ path: file, name: 'x.old', type: 'old-binary', isDirectory: false, sizeBytes: 3 }] },
        updater,
        preMutation,
      }
    )
  );
  assert.equal(exitCode, 130);
  assert.equal(fs.existsSync(file), true);
  assert.match(out, /Cancelled after removing 0 artifact\(s\)/);
});

// ── 7. self-update takes no snapshot when there is nothing to update ──────────────────────────

function gitCheckout(t, version = '2.6.0') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-544-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version }));
  return dir;
}

function gitExec(dir, behind) {
  return async (_cmd, args) => {
    if (args.includes('--show-toplevel')) return { code: 0, stdout: `${dir}\n`, stderr: '' };
    if (args.includes('--abbrev-ref')) return { code: 0, stdout: 'main\n', stderr: '' };
    if (args[0] === 'rev-list') return { code: 0, stdout: `${behind}\n`, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
}

test('git self-update calls beforeChange only when there is something to pull', async (t) => {
  for (const [behind, expected] of [['0', 0], ['3', 1], ['not-a-number', 1]]) {
    const dir = gitCheckout(t);
    let hooks = 0;
    const pulled = [];
    const res = await runSelfUpdate(() => {}, {
      installDir: dir,
      execCapture: gitExec(dir, behind),
      runCommand: async (_cmd, args) => (pulled.push(args[0]), { ok: true, code: 0 }),
      beforeChange: async () => (hooks++, true),
    });
    assert.equal(hooks, expected, `behind=${behind}`);
    assert.ok(pulled.includes('pull'));
    assert.equal(res.mode, 'git');
  }
});

test('a beforeChange that returns false cancels self-update before anything changes', async (t) => {
  const dir = gitCheckout(t);
  const ran = [];
  const res = await runSelfUpdate(() => {}, {
    installDir: dir,
    execCapture: gitExec(dir, '2'),
    runCommand: async (_cmd, args) => (ran.push(args[0]), { ok: true, code: 0 }),
    beforeChange: async () => false,
  });
  assert.equal(res.cancelled, true);
  assert.deepEqual(ran, ['fetch']);
});

test('release self-update at the latest version never calls beforeChange', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-544-rel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.0' }));
  fs.writeFileSync(
    path.join(dir, '.hm-installer-release.json'),
    JSON.stringify({ managedBy: 'harness-manager-installer', mode: 'release', version: 'v2.6.0' })
  );
  let hooks = 0;
  const same = await runSelfUpdate(() => {}, { installDir: dir, expectedVersion: '2.6.0', beforeChange: async () => (hooks++, true) });
  assert.equal(same.ok, true);
  assert.equal(same.updated, false);
  assert.equal(hooks, 0);
  const newer = await runSelfUpdate(() => {}, { installDir: dir, expectedVersion: '2.7.0', beforeChange: async () => (hooks++, false) });
  assert.equal(hooks, 1);
  assert.equal(newer.cancelled, true);
});

test('the guarded TUI self-update snapshots hm config only when the update will change something', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  fs.writeFileSync(path.join(s.configDir, 'config.json'), '{}\n');
  const guarded = createGuardedMutators({}, {
    runSelfUpdate: async (_onLine, opts) => {
      if (opts.upToDate) return { ok: true, updated: false };
      const go = await opts.beforeChange();
      return { ok: go, updated: go };
    },
  });
  await guarded.runSelfUpdate(() => {}, { upToDate: true });
  assert.equal(count(s), 0);
  await guarded.runSelfUpdate(() => {}, {});
  assert.equal(count(s), 1);
  assert.equal(listBackupSnapshots(s.opts).snapshots[0].trigger, 'auto:self-update');
});

// ── 8. Windows custom global npm prefix ───────────────────────────────────────────────────────

test('the kept-install check finds a prefixless global uninstall under a custom Windows prefix', async (t) => {
  const s = sandbox(t);
  // Windows layout: <prefix>\node_modules\<pkg> with <prefix>\<name>.cmd shims, no lib\ or bin\.
  const prefix = path.join(s.homeDir, 'tools', 'node-global');
  s.write('tools/node-global/node_modules/@acme/tool/package.json', '{"bin":{"tool":"cli.js"}}');
  s.write('tools/node-global/node_modules/@acme/tool/cli.js', 'x');
  const shim = s.write('tools/node-global/tool.cmd', '@echo off');
  const other = path.join(s.homeDir, 'AppData', 'Roaming', 'npm');
  const action = { type: 'npm-global', pkg: '@acme/tool' };

  const asked = [];
  const check = (resolved) =>
    watchKeptInstall(shim, { platform: 'win32', resolveNpmPrefix: async () => (asked.push(1), resolved) })([action]);
  assert.match(await check(prefix), /chosen to keep/);
  assert.equal(await check(other), null, 'npm uninstalls from another prefix: the kept shim survives');
  assert.match(await check(null), /could not resolve the global npm prefix/);
  // The prefix is resolved once per check, not once per action.
  asked.length = 0;
  const once = watchKeptInstall(shim, { platform: 'win32', resolveNpmPrefix: async () => (asked.push(1), prefix) });
  await once([action, { ...action, pkg: '@acme/other' }]);
  await once([action]);
  assert.equal(asked.length, 1);
  // An explicit prefix needs no lookup.
  const never = watchKeptInstall(shim, { platform: 'win32', resolveNpmPrefix: async () => assert.fail('not asked') });
  assert.match(await never([{ ...action, prefix }]), /chosen to keep/);
});

// ── 9. Skill-removal notice names the skip that caused the block ──────────────────────────────

test('skillCaptureProblem names the skip that blocks, not the first one listed', () => {
  const skill = path.resolve('/x/skill/SKILL.md');
  const entries = [{ path: skill }];
  const skip = (p, reason) => ({ path: path.resolve(p), reason });
  assert.equal(skillCaptureProblem({ entries, skipped: [skip('/x/skill/a.png', 'binary')] }, skill), null);
  assert.deepEqual(
    skillCaptureProblem({ entries, skipped: [skip('/x/skill/a.png', 'binary'), skip('/x/skill/b.md', 'read-error')] }, skill),
    { path: path.resolve('/x/skill/b.md'), reason: 'read-error' }
  );
  // The skill file is missing: the skip of its directory is the cause, not an unrelated binary.
  assert.deepEqual(
    skillCaptureProblem({ entries: [], skipped: [skip('/x/skill/logo.png', 'binary'), skip('/x/skill', 'excluded-dir')] }, skill),
    { path: path.resolve('/x/skill'), reason: 'excluded-dir' }
  );
  assert.deepEqual(skillCaptureProblem({ entries: [], skipped: [skip('/x/skill/logo.png', 'binary')] }, skill), {
    path: skill,
    reason: 'not-captured',
  });
});

test('the blocked skill-removal notice names the skip that caused the block', async (t) => {
  const s = sandbox(t);
  sandboxEnv(t, s);
  const skill = s.write('.claude/skills/demo/SKILL.md', '# demo\n');
  const dir = path.dirname(skill);
  const notices = [];
  const state = {};
  const { confirmRemoveSkillCopy } = createCleanupActions({
    state,
    runtime: { exited: false },
    services: {
      createPreMutationBackupAsync: async () => ({
        ok: true,
        snapshot: {
          id: 'snap-1',
          entries: [{ path: skill }],
          skipped: [
            { path: path.join(dir, 'logo.png'), reason: 'binary' },
            { path: path.join(dir, 'notes.md'), reason: 'read-error' },
          ],
        },
      }),
    },
    core: { setNotice: (level, text) => notices.push(text), render: () => {}, refreshAll: async () => {} },
    actions: { showErrorDetails: () => {} },
  });
  confirmRemoveSkillCopy(skill, { name: 'demo' });
  assert.ok(state.confirm, notices.at(-1));
  await state.confirm.onConfirm();
  assert.equal(fs.existsSync(skill), true);
  assert.match(notices.at(-1), /read-error: notes\.md/);
  assert.doesNotMatch(notices.at(-1), /logo\.png/);
});

test('a cancelled hm doctor --fix still reports the cancelled fix and its counts, and exits 130', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s)) return t.skip('os.homedir() ignores HOME on this platform');
  const { runDoctorFixCli } = await import('../../src/cli/doctor.js');
  // Three rollback copies of one binary: the newest is kept, the two older ones are planned.
  const [first, second, newest] = ['tool.1.old', 'tool.2.old', 'tool.3.old'].map((n, i) => {
    const p = s.write(`bin/${n}`, 'old');
    fs.utimesSync(p, 1_000_000 + i * 1000, 1_000_000 + i * 1000);
    return p;
  });
  const item = (p) => ({ kind: 'artifact', key: `art:${p}`, title: path.basename(p), artifact: { path: p, name: path.basename(p), type: 'old-binary', isDirectory: false, sizeBytes: 3 } });
  const controller = new AbortController();
  // Ctrl+C while the artifact fix takes its pre-change backup (the store appears then).
  let finished = false;
  const poll = () => {
    if (finished) return;
    if (fs.existsSync(s.store)) controller.abort();
    else setImmediate(poll);
  };
  setImmediate(poll);
  t.after(() => (finished = true));
  const { out, exitCode } = await quietly(() =>
    runDoctorFixCli(
      { flags: new Set(['--fix', '--yes', '--json']), noInput: true, isInteractive: () => false },
      {
        diagnostics: { items: [item(first), item(second), item(newest)] },
        effectiveFormat: 'json',
        targetCwd: s.root,
        kindFilter: 'artifact',
        safeOnly: false,
        dryRun: false,
        assumeYes: true,
        signal: controller.signal,
        formatBytes: (b) => `${b} B`,
      }
    )
  );
  assert.equal(exitCode, 130, out);
  const json = JSON.parse(out.slice(out.indexOf('{')));
  assert.equal(json.cancelled, true);
  assert.equal(json.ok, false);
  assert.equal(json.failed.length, 1);
  assert.equal(json.failed[0].status, 'cancelled');
  assert.equal(json.failed[0].removedCount, 0);
  assert.match(json.failed[0].error, /Cancelled after it removed 0 leftover artifact/);
  assert.equal(fs.existsSync(first) && fs.existsSync(second) && fs.existsSync(newest), true, 'nothing is removed after the cancel');
});

test('PATH edits in one batch share one profile snapshot; a directory already named takes none', async (t) => {
  const s = sandbox(t);
  if (!sandboxEnv(t, s, { SHELL: '/bin/zsh' })) return t.skip('os.homedir() ignores HOME on this platform');
  if (process.platform === 'win32') return t.skip('the Windows user PATH lives in the registry');
  const updater = await import('../../src/updater.js');
  s.write('.zshrc', `export PATH='${path.join(s.homeDir, 'known')}':"$PATH"\n`);
  const appended = [];
  const guarded = createGuardedMutators({ ...updater, addDirToUserPath: async (dir) => (appended.push(dir), { ok: true }) }, null);
  await guarded.addDirToUserPath(path.join(s.homeDir, 'known'), () => {});
  assert.equal(count(s), 0, 'already in the profile: nothing to back up');
  const { path: mutationBatch } = createDoctorFixBatches([]);
  await guarded.addDirToUserPath(path.join(s.homeDir, 'a'), () => {}, { mutationBatch });
  await guarded.addDirToUserPath(path.join(s.homeDir, 'b'), () => {}, { mutationBatch });
  assert.equal(appended.length, 3);
  assert.equal(count(s), 1);
});

test('#1241 Doctor PATH snapshots and checks the profile in the selected store', async (t) => {
  if (process.platform === 'win32') return t.skip('the Windows user PATH lives in the registry');
  const s = sandbox(t);
  if (!sandboxEnv(t, s, { SHELL: '/bin/zsh', PATH: process.env.PATH || '' })) return t.skip('os.homedir() ignores HOME on this platform');
  const profile = s.write('.zshrc', '# original\n');
  const backupDir = path.join(s.root, 'selected');
  const res = await applyDoctorFix(
    { kind: 'path', status: 'planned', ok: true, addPathDir: '/usr/bin', item: { kind: 'path' } },
    { ...s.opts, backupDir, skipPostVerify: true, skipActivityLog: true, requireBackup: true }
  );
  assert.equal(res.ok, true, res.error);
  assert.equal(getBackupSnapshot(res.backupId, { backupDir }).ok, true);
  assert.match(res.afterSha256ByPath?.[profile] || '', /^[0-9a-f]{64}$/);
  assert.equal(count(s), 0);
});

test('Doctor repair and PATH fixes hand their fix-all batch to the mutator', async (t) => {
  const s = sandbox(t);
  sandboxEnv(t, s);
  const batches = createDoctorFixBatches([{ kind: 'repair', item: { harness: { id: 'claude' } } }]);
  const seen = [];
  const repair = await applyDoctorFix(
    { kind: 'repair', status: 'planned', ok: true, item: { harness: { id: 'claude', name: 'Claude Code', repairAction: { cmd: 'npm' } } } },
    { batches, repairHostHarness: async (_h, _onLine, o) => (seen.push(o.mutationBatch), { ok: true }) }
  );
  assert.equal(repair.status, 'applied', repair.error);
  // The PATH validator refuses shared temp roots such as /tmp (the sandbox on Linux), so it sees an
  // injected POSIX tree instead, as in the v2.9.1 PATH-fix tests. The batch hand-off is what is tested.
  const dirStat = { isSymbolicLink: () => false, isDirectory: () => true, uid: 501, mode: 0o755 };
  const fsOps = { lstatSync: () => dirStat, realpathSync: (p) => p };
  const pathFix = await applyDoctorFix(
    { kind: 'path', status: 'planned', ok: true, addPathDir: '/opt/hm-544/bin', item: { kind: 'path' } },
    {
      batches,
      platform: 'darwin',
      fsOps,
      currentUid: 501,
      addDirToUserPath: async (_d, _onLine, o) => (seen.push(o.mutationBatch), { ok: true }),
    }
  );
  assert.equal(pathFix.status, 'applied', pathFix.error);
  assert.deepEqual(seen, [batches.repair, batches.path]);
});

test('the cleanup modal repeats the [C] hint when only the rollback copy was kept', async () => {
  const { runArtifactCleanupModal } = await import('../../src/tui/artifact-cleanup-modal.js');
  const lines = [];
  await runArtifactCleanupModal(
    async (_title, fn) => fn((line) => lines.push(line), new AbortController().signal),
    async () => ({ removedCount: 0, freedBytes: 0, errors: [], keptCount: 1 }),
    'Cleaning .old backups',
    []
  );
  assert.ok(lines.some((l) => /press \[C\]/.test(l)), lines.join('\n'));
});

test('Ctrl+C during the npm prefix lookup is a cancel, not an unsafe removal', async (t) => {
  const s = sandbox(t);
  const shim = s.write('tools/tool.cmd', '@echo off');
  const controller = new AbortController();
  const resolveNpmPrefix = async () => (controller.abort(), null);
  const check = watchKeptInstall(shim, { platform: 'win32', resolveNpmPrefix });
  await assert.rejects(check([{ type: 'npm-global', pkg: 'tool' }], controller.signal), { name: 'AbortError' });
});

test('an already-cancelled self-update never calls beforeChange', async (t) => {
  const dir = gitCheckout(t);
  const controller = new AbortController();
  let hooks = 0;
  const res = await runSelfUpdate(() => {}, {
    installDir: dir,
    signal: controller.signal,
    execCapture: gitExec(dir, '2'),
    runCommand: async (_cmd, args) => {
      if (args[0] === 'fetch') controller.abort();
      return { ok: true, code: 0 };
    },
    beforeChange: async () => (hooks++, true),
  });
  assert.equal(hooks, 0);
  assert.equal(res.cancelled, true);
});

test('a symlinked shell profile never counts as already naming the directory', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  if (!sandboxEnv(t, s, { SHELL: '/bin/zsh' })) return t.skip('os.homedir() ignores HOME on this platform');
  const updater = await import('../../src/updater.js');
  const real = s.write('dotfiles/zshrc', `export PATH='${path.join(s.homeDir, 'known')}':"$PATH"\n`);
  fs.symlinkSync(real, path.join(s.homeDir, '.zshrc'));
  const guarded = createGuardedMutators({ ...updater, addDirToUserPath: async () => ({ ok: true }) }, null);
  await guarded.addDirToUserPath(path.join(s.homeDir, 'known'), () => {});
  assert.equal(count(s), 1, 'any doubt takes the snapshot');
});

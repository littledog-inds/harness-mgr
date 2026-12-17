// Automatic change-detected backups, config-write snapshots, and tiered retention (Issue #259).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  createBackupSnapshot,
  listBackupSnapshots,
  getBackupSnapshot,
  pruneBackupStore,
  restoreBackupSnapshot,
  setBackupSnapshotPinned,
} from '../../src/backup.js';
import {
  runAutoBackup,
  purgeLinkTargets,
  snapshotBeforeMutationSync,
  createSessionSnapshot,
} from '../../src/auto-backup.js';
import { normalizeConfig } from '../../src/config.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';

const BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-259-')));
  t.after(() => rmTemp(root));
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

function snapshotTree(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = fs.lstatSync(p);
      out.push(`${p} ${st.mtimeMs} ${st.size}`);
      if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
}

const count = (s) => listBackupSnapshots(s.opts).snapshots?.length ?? 0;

test('config defaults: auto backup on, 24h interval, invalid values fall back', () => {
  assert.equal(normalizeConfig({}).autoBackupEnabled, true);
  assert.equal(normalizeConfig({}).autoBackupIntervalHours, 24);
  assert.equal(normalizeConfig({ autoBackupIntervalHours: -1 }).autoBackupIntervalHours, 24);
  assert.equal(normalizeConfig({ autoBackupIntervalHours: 6 }).autoBackupIntervalHours, 6);
  assert.equal(normalizeConfig({ autoBackupEnabled: false }).autoBackupEnabled, false);
});

test('first run snapshots; unchanged files cause zero writes and a stat-only signature check', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  const first = await runAutoBackup({ ...s.opts, nowMs: t0 });
  assert.equal(first.status, 'created');
  assert.equal(listBackupSnapshots(s.opts).snapshots[0].trigger, 'auto:periodic');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(s.store, 'auto-state.json')).mode & 0o777, 0o600);
  }
  const before = snapshotTree(s.store);
  // The fast path is proven by its I/O, not by wall-clock time (#556): it opens only its own
  // config and state files, read-only, and hashes no watched file.
  const open = fs.openSync;
  const opened = [];
  const openSpy = t.mock.method(fs, 'openSync', function (file, flags, ...rest) {
    opened.push([path.basename(String(file)), flags]);
    return open(file, flags, ...rest);
  });
  const asyncOpenSpy = t.mock.method(fs.promises, 'open');
  const res = await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR });
  openSpy.mock.restore();
  asyncOpenSpy.mock.restore();

  assert.equal(res.status, 'unchanged');
  // Only the stat-signature return reports `signatureMs`; the hashing paths omit it.
  assert.equal(typeof res.signatureMs, 'number');
  assert.equal(asyncOpenSpy.mock.callCount(), 0);
  assert.ok(opened.some(([name]) => name === 'auto-state.json'));
  const writeBits = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT;
  for (const [name, flags] of opened) {
    assert.ok(['config.json', 'auto-state.json'].includes(name), `fast path opened ${name}`);
    assert.equal(flags & writeBits, 0, `fast path opened ${name} for writing`);
  }
  assert.deepEqual(snapshotTree(s.store), before);
});

test('changed files snapshot after the cooldown only, deduplicating unchanged blobs', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  fs.writeFileSync(s.settings, '{"a":22}\n');
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + HOUR })).status, 'cooldown');
  assert.equal(count(s), 1);
  const res = await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR });
  assert.equal(res.status, 'created');
  assert.equal(res.newBlobCount, 1);
  assert.equal(count(s), 2);
});

test('a touched file with identical content writes no snapshot', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  const later = new Date(t0 + 5000);
  fs.utimesSync(s.settings, later, later);
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR })).status, 'unchanged');
  assert.equal(count(s), 1);
});

test('newly created watched files are detected', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  s.write('.gemini/GEMINI.md', 'new\n');
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR })).status, 'created');
});

test('a held store lock skips silently without waiting', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  fs.writeFileSync(s.settings, '{"a":333}\n');
  const lock = path.join(s.store, '.store.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'other', createdAt: Date.now() }) + '\n');
  const started = Date.now();
  const res = await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR });
  assert.equal(res.status, 'locked');
  assert.ok(Date.now() - started < 1000);
  fs.unlinkSync(lock);
  assert.equal(count(s), 1);
});

test('two processes racing produce exactly one snapshot', async (t) => {
  const s = sandbox(t);
  const url = new URL('../../src/auto-backup.js', import.meta.url).href;
  const script = `const m = await import(${JSON.stringify(url)});
    const r = await m.runAutoBackup(${JSON.stringify(s.opts)});
    process.stdout.write(r.status);`;
  const { spawn } = await import('node:child_process');
  const run = () =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { shell: false });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.on('close', () => resolve(out));
    });
  const results = await Promise.all([run(), run()]);
  assert.equal(results.filter((r) => r === 'created').length, 1, results.join());
  assert.ok(results.every((r) => ['created', 'locked', 'cooldown'].includes(r)), results.join());
  assert.equal(count(s), 1);
});

test('disk-full and unwritable stores return an error result instead of throwing', async (t) => {
  const s = sandbox(t);
  const full = await runAutoBackup({
    ...s.opts,
    createSnapshot: async () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    },
  });
  assert.equal(full.status, 'error');
  assert.match(full.error, /ENOSPC/);

  fs.rmSync(s.store, { recursive: true, force: true });
  fs.writeFileSync(s.store, 'not a directory');
  const blocked = await runAutoBackup(s.opts);
  assert.equal(blocked.status, 'error');
});

test('autoBackupEnabled: false does nothing', async (t) => {
  const s = sandbox(t);
  fs.writeFileSync(path.join(s.configDir, 'config.json'), '{"autoBackupEnabled": false}\n');
  assert.equal((await runAutoBackup(s.opts)).status, 'disabled');
  assert.equal(fs.existsSync(s.store), false);
});

test('an aborted signal writes nothing', async (t) => {
  const s = sandbox(t);
  const ac = new AbortController();
  ac.abort();
  assert.equal((await runAutoBackup({ ...s.opts, signal: ac.signal })).status, 'aborted');
  assert.equal(fs.existsSync(s.store), false);
});

test('secrets and symlinks leaving allowed roots are never captured', async (t) => {
  const s = sandbox(t);
  s.write('.claude/hooks/.credentials.json', '{"token":"x"}');
  s.write('.claude/hooks/ok.sh', 'echo ok\n');
  const outside = path.join(s.root, 'outside.txt');
  fs.writeFileSync(outside, 'outside\n');
  if (process.platform !== 'win32') fs.symlinkSync(outside, path.join(s.homeDir, '.claude', 'hooks', 'link.sh'));
  const res = await runAutoBackup(s.opts);
  const paths = getBackupSnapshot(res.snapshotId, s.opts).snapshot.entries.map((e) => path.basename(e.path));
  assert.ok(paths.includes('ok.sh'));
  assert.ok(!paths.includes('.credentials.json'));
  assert.ok(!paths.includes('link.sh'));
});

function makeSnap(s, trigger, nowMs, body) {
  fs.writeFileSync(s.settings, body ?? `{"n":"${trigger}-${nowMs}"}\n`);
  const res = createBackupSnapshot({ ...s.opts, targets: [s.settings], trigger, nowMs, skipPrune: true });
  assert.equal(res.ok, true, res.error);
  return res.snapshot.id;
}

test('tiered retention keeps 20 pre-op, 14 daily and 8 weekly; manual and pinned survive', (t) => {
  const s = sandbox(t);
  const now = Date.UTC(2026, 11, 1, 12);
  const manual = makeSnap(s, 'manual', now - 300 * DAY);
  const pinned = makeSnap(s, 'auto:periodic', now - 299 * DAY);
  assert.equal(setBackupSnapshotPinned(pinned, true, s.opts).ok, true);
  for (let i = 0; i < 25; i++) makeSnap(s, 'auto:update', now - i * 1000);
  for (let i = 0; i < 120; i++) makeSnap(s, 'auto:periodic', now - i * DAY - HOUR);
  assert.equal(pruneBackupStore(s.opts).ok, true);
  let list = listBackupSnapshots(s.opts).snapshots;
  assert.equal(list.filter((x) => x.trigger === 'auto:update').length, 20);
  assert.equal(list.filter((x) => x.trigger === 'auto:periodic' && !x.pinned).length, 22);
  assert.ok(list.some((x) => x.id === manual));
  assert.ok(list.some((x) => x.id === pinned && x.pinned));

  pruneBackupStore({ ...s.opts, maxStoreBytes: 1 });
  list = listBackupSnapshots(s.opts).snapshots;
  assert.deepEqual(list.map((x) => x.id).sort(), [manual, pinned].sort());

  pruneBackupStore({ ...s.opts, maxStoreBytes: 1, includeManual: true });
  assert.deepEqual(listBackupSnapshots(s.opts).snapshots.map((x) => x.id), [pinned]);
});

test('prune sweeps stale temp files but leaves fresh ones', (t) => {
  const s = sandbox(t);
  makeSnap(s, 'manual', Date.now());
  const stale = path.join(s.store, 'snapshots', '.hm-tmp.1.1.abcdefabcdef.tmp');
  const fresh = path.join(s.store, 'snapshots', '.hm-tmp.1.2.abcdefabcdef.tmp');
  fs.writeFileSync(stale, 'x');
  fs.writeFileSync(fresh, 'x');
  const old = new Date(Date.now() - HOUR);
  fs.utimesSync(stale, old, old);
  pruneBackupStore(s.opts);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(fresh), true);
});

test('createSessionSnapshot writes once per session object', (t) => {
  const s = sandbox(t);
  const cfg = path.join(s.configDir, 'config.json');
  fs.writeFileSync(cfg, '{}\n');
  const take = createSessionSnapshot(s.opts);
  const session = {};
  take(session);
  take(session);
  take(session);
  assert.equal(count(s), 1);
  take({});
  assert.equal(count(s), 2);
});

test('restore is explicit and leaves a pre-restore undo snapshot', async (t) => {
  const s = sandbox(t);
  const first = await runAutoBackup(s.opts);
  fs.writeFileSync(s.settings, '{"a":9}\n');
  await runAutoBackup(s.opts);
  assert.equal(fs.readFileSync(s.settings, 'utf8'), '{"a":9}\n', 'auto backup never restores');
  const res = restoreBackupSnapshot(first.snapshotId, { ...s.opts, targetPath: s.settings });
  assert.equal(res.ok, true, res.error);
  assert.ok(res.preRestoreSnapshotId);
});

/** Point this process at the sandbox for code paths that take no explicit roots. */
function cliEnv(s) {
  return withNoAutoBackup({
    ...process.env,
    HOME: s.homeDir,
    USERPROFILE: s.homeDir,
    HOMEPATH: undefined,
    HOMEDRIVE: undefined,
    HM_CONFIG_DIR: s.configDir,
    HM_BACKUP_DIR: '',
    CODEX_HOME: path.join(s.homeDir, '.codex'),
    APPDATA: path.join(s.homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(s.homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(s.homeDir, '.config'),
    XDG_CACHE_HOME: path.join(s.homeDir, '.cache'),
    NO_COLOR: '1',
  });
}

function cliSubprocess(args) {
  return spawnSync(process.execPath, [BIN, ...args.argv], {
    shell: false,
    encoding: 'utf8',
    env: cliEnv(args.s),
  });
}

async function cli(_t, args) {
  return runCliInProcess(args.argv, {
    env: cliEnv(args.s),
  });
}

test('hm config writes take a pre-mutation snapshot (CLI subprocess E2E smoke)', (t) => {
  const s = sandbox(t);
  const cfg = path.join(s.configDir, 'config.json');
  fs.writeFileSync(cfg, '{}\n');
  const res = cliSubprocess({ s, argv: ['config', 'auto-backup', 'off'] });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).autoBackupEnabled, false);
  assert.equal(listBackupSnapshots({ configDir: s.configDir }).snapshots[0].trigger, 'auto:config');
});

test('hm config writes take a pre-mutation snapshot; hm config auto-backup toggles', async (t) => {
  const s = sandbox(t);
  const cfg = path.join(s.configDir, 'config.json');
  fs.writeFileSync(cfg, '{}\n');
  const res = await cli(t, { s, argv: ['config', 'auto-backup', 'off'] });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).autoBackupEnabled, false);
  assert.equal(listBackupSnapshots({ configDir: s.configDir }).snapshots[0].trigger, 'auto:config');
  assert.equal((await cli(t, { s, argv: ['config', 'auto-backup', '12'] })).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).autoBackupIntervalHours, 12);
});

test('hm config reset blocks when the safety backup fails, unless --force', async (t) => {
  const s = sandbox(t);
  const cfg = path.join(s.configDir, 'config.json');
  fs.writeFileSync(cfg, '{"mouse": false}\n');
  fs.writeFileSync(s.store, 'not a directory');
  const blocked = await cli(t, { s, argv: ['config', 'reset', '--yes'] });
  assert.equal(blocked.status, 1, blocked.stdout);
  assert.match(blocked.stderr, /--force/);
  assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).mouse, false);
  const forced = await cli(t, { s, argv: ['config', 'reset', '--yes', '--force'] });
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).mouse, true);
});

test('hm backup prune accepts --include-manual', async (t) => {
  const s = sandbox(t);
  const res = await cli(t, { s, argv: ['backup', 'prune', '--include-manual', '--json'] });
  assert.equal(res.status, 0, res.stderr);
});

test('Backups modal shows auto status, trigger badges, pin hint, and p toggles the pin', async () => {
  const { createBackupModalState, renderBackupModal } = await import('../../src/tui/backup.js');
  const { handleBackupModalKeypress } = await import('../../src/tui/keypress/backup-modal.js');
  const { stripAnsi } = await import('../../src/ansi.js');
  const createdAt = new Date(Date.now() - 2 * HOUR - 1000).toISOString();
  const bm = createBackupModalState({
    totalBlobBytes: 2048,
    snapshots: [
      { id: 'a', trigger: 'auto:periodic', createdAt, entryCount: 1 },
      { id: 'b', trigger: 'auto:update', createdAt, entryCount: 1 },
      { id: 'c', trigger: 'manual', createdAt, entryCount: 1, pinned: true },
    ],
  });
  const text = stripAnsi(renderBackupModal(bm, 120, 30).lines.join('\n'));
  assert.match(text, /Auto-backup: ON . last 2h ago . 3 snapshots . 2/);
  for (const badge of ['[auto]', '[pre-op]', '[manual]', '[pinned]']) assert.ok(text.includes(badge), badge);
  assert.match(text, /p\]?\s+pin/);

  const toggled = [];
  await handleBackupModalKeypress(
    { state: { backupModal: bm }, runtime: { lastHitMap: {} }, core: {}, actions: { toggleBackupPinAction: (m) => toggled.push(m) } },
    'p',
    { name: 'p' }
  );
  assert.deepEqual(toggled, [bm]);
});

test('Preferences exposes both auto-backup settings', async () => {
  const { createSettingsModalState, getSettingsRows } = await import('../../src/tui/settings.js');
  const rows = getSettingsRows(createSettingsModalState(normalizeConfig({})), 'x');
  assert.equal(rows.find((r) => r.key === 'autoBackupEnabled').displayValue, 'ON');
  assert.equal(rows.find((r) => r.key === 'autoBackupIntervalHours').displayValue, '24h');
});

test('hm config purge blocks when a theme cannot be captured', async (t) => {
  const s = sandbox(t);
  const configDir = path.join(s.root, 'cfg2', 'harness-mgr');
  fs.mkdirSync(path.join(configDir, 'themes'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), '{}\n');
  const theme = path.join(configDir, 'themes', 'huge.json');
  fs.writeFileSync(theme, 'x'.repeat(3 * 1024 * 1024));
  const env = { ...s, configDir };
  const res = await cli(t, { s: env, argv: ['config', 'purge', '--yes'] });
  assert.equal(res.status, 1, res.stdout);
  assert.match(res.stderr, /--force/);
  assert.equal(fs.existsSync(theme), true);
});

test('files added to a pre-existing empty directory are detected', async (t) => {
  const s = sandbox(t);
  fs.mkdirSync(path.join(s.homeDir, '.claude', 'hooks', 'sub'), { recursive: true });
  s.write('.claude/hooks/top.sh', 'echo\n');
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  s.write('.claude/hooks/sub/new.sh', 'echo new\n');
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR })).status, 'created');
});

test('finding nothing to back up does not start the cooldown', async (t) => {
  const s = sandbox(t);
  fs.rmSync(s.homeDir, { recursive: true, force: true });
  fs.mkdirSync(s.homeDir);
  const t0 = Date.now();
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 })).status, 'unchanged');
  s.write('.claude/settings.json', '{}\n');
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + HOUR })).status, 'created');
});

test('protected snapshots over the size budget are kept and reported', (t) => {
  const s = sandbox(t);
  makeSnap(s, 'manual', Date.now() - 1000, 'a'.repeat(10));
  makeSnap(s, 'manual', Date.now(), 'b'.repeat(10));
  const res = pruneBackupStore({ ...s.opts, maxStoreBytes: 1 });
  assert.equal(res.remainingSnapshots, 2);
  assert.match(res.warning, /exceeds/);
});

test('pinning refuses to grow a manifest past the size limit', (t) => {
  const s = sandbox(t);
  const id = makeSnap(s, 'manual', Date.now());
  const res = setBackupSnapshotPinned(id, true, { ...s.opts, maxManifestBytes: 10 });
  assert.equal(res.code, 'EMANIFESTSIZE');
  assert.equal(getBackupSnapshot(id, s.opts).ok, true);
});

test('the modal age ignores pre-op snapshots', async () => {
  const { createBackupModalState, renderBackupModal } = await import('../../src/tui/backup.js');
  const { stripAnsi } = await import('../../src/ansi.js');
  const bm = createBackupModalState({ snapshots: [{ id: 'a', trigger: 'auto:config', createdAt: new Date().toISOString() }] });
  assert.match(stripAnsi(renderBackupModal(bm, 120, 30).lines.join('\n')), /last never/);
});

test('profiles sharing one backup store keep separate signatures and cooldowns', async (t) => {
  const a = sandbox(t);
  const b = sandbox(t);
  const backupDir = path.join(a.root, 'shared-store');
  const t0 = Date.now();
  assert.equal((await runAutoBackup({ ...a.opts, backupDir, nowMs: t0 })).status, 'created');
  assert.equal((await runAutoBackup({ ...b.opts, backupDir, nowMs: t0 })).status, 'created');
  assert.equal((await runAutoBackup({ ...a.opts, backupDir, nowMs: t0 + 25 * HOUR })).status, 'unchanged');
});

test('an unreadable file is retried once it becomes readable', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('needs POSIX permissions');
  const s = sandbox(t);
  fs.chmodSync(s.settings, 0o000);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  fs.chmodSync(s.settings, 0o600);
  const res = await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR });
  assert.equal(res.status, 'created');
  assert.ok(getBackupSnapshot(res.snapshotId, s.opts).snapshot.entries.some((e) => e.path === s.settings));
});

test('periodic retention is kept per profile in a shared store', async (t) => {
  const a = sandbox(t);
  const b = sandbox(t);
  const backupDir = path.join(a.root, 'shared-store');
  const nowMs = Date.UTC(2026, 11, 1, 12);
  const first = await runAutoBackup({ ...a.opts, backupDir, nowMs });
  const second = await runAutoBackup({ ...b.opts, backupDir, nowMs: nowMs + 1000 });
  const ids = listBackupSnapshots({ ...a.opts, backupDir }).snapshots.map((x) => x.id).sort();
  assert.deepEqual(ids, [first.snapshotId, second.snapshotId].sort());
});

test('a same-size replacement that preserves mtime is still detected', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  const stamp = new Date(t0 - HOUR);
  fs.utimesSync(s.settings, stamp, stamp);
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  fs.writeFileSync(s.settings, '{"a":2}\n');
  fs.utimesSync(s.settings, stamp, stamp);
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR })).status, 'created');
});

test('an unreadable only directory is retried even though nothing was captured', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return t.skip('needs POSIX permissions');
  const s = sandbox(t);
  fs.rmSync(s.homeDir, { recursive: true, force: true });
  const hooks = path.dirname(s.write('.claude/hooks/a.sh', 'echo\n'));
  fs.chmodSync(hooks, 0o000);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  fs.chmodSync(hooks, 0o700);
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + HOUR })).status, 'created');
});

const cannotUsePermissions = process.platform === 'win32' || process.getuid?.() === 0;

test('a different XDG config root gets its own signature', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0, xdgConfigHome: path.join(s.homeDir, 'xdg-a') });
  s.write('xdg-b/opencode/opencode.json', '{}\n');
  const other = await runAutoBackup({ ...s.opts, nowMs: t0 + 1000, xdgConfigHome: path.join(s.homeDir, 'xdg-b') });
  assert.equal(other.status, 'created');
});

test('a snapshot that hit a capture limit is reported as partial', async (t) => {
  const s = sandbox(t);
  const res = await runAutoBackup({
    ...s.opts,
    createSnapshot: async () => ({ ok: true, snapshot: { id: 'x', skipped: [{ path: '/a', reason: 'store-cap' }] } }),
  });
  assert.equal(res.status, 'created');
  assert.match(res.warning, /partial.*store-cap/i);
});

test('hm config auto-backup honours --quiet', async (t) => {
  const s = sandbox(t);
  for (const value of ['off', '12']) {
    const res = await cli(t, { s, argv: ['config', 'auto-backup', value, '--quiet'] });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, '');
  }
});

test('a pruned periodic snapshot is replaced even when nothing changed', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  const first = await runAutoBackup({ ...s.opts, nowMs: t0 });
  fs.rmSync(path.join(s.store, 'snapshots', `${first.snapshotId}.json`));
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR })).status, 'created');
});

test('capture failures and retention warnings are surfaced', async (t) => {
  const s = sandbox(t);
  const none = await runAutoBackup({
    ...s.opts,
    createSnapshot: async () => ({ ok: true, snapshot: null, skipped: [{ path: '/a', reason: 'read-error' }] }),
  });
  assert.match(none.warning, /read-error/);
  const retention = await runAutoBackup({
    ...sandbox(t).opts,
    createSnapshot: async () => ({ ok: true, snapshot: { id: 'x', skipped: [] }, retentionWarning: 'prune stopped' }),
  });
  assert.match(retention.warning, /prune stopped/);
});

test('a symlinked config is backed up with its bytes, and fails when they are out of reach', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const real = s.write('dotfiles/claude-settings.json', '{"real":true}\n');
  fs.rmSync(s.settings);
  fs.symlinkSync(real, s.settings);
  const ok = await snapshotBeforeMutationSync('config', [s.settings], s.opts);
  assert.equal(ok.ok, true, ok.error);
  const entries = getBackupSnapshot(ok.backupId, s.opts).snapshot.entries;
  assert.ok(entries.some((e) => e.kind === 'file' && e.path === real));

  const outside = path.join(s.root, 'outside.json');
  fs.writeFileSync(outside, '{}\n');
  fs.rmSync(s.settings);
  fs.symlinkSync(outside, s.settings);
  assert.equal((await snapshotBeforeMutationSync('config', [s.settings], s.opts)).ok, false);
});

test('a change in an uncapturable binary asset writes no snapshot', async (t) => {
  const s = sandbox(t);
  const asset = s.write('.claude/skills/x/blob', Buffer.from([0, 1, 2, 3]));
  s.write('.claude/skills/x/SKILL.md', 'x\n');
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  fs.writeFileSync(asset, Buffer.from([0, 9, 9, 9, 9]));
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR })).status, 'unchanged');
});

test('a newly unreadable directory is reported even when captured content is unchanged', { skip: cannotUsePermissions }, async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  const hooks = path.join(s.homeDir, '.claude', 'hooks');
  fs.mkdirSync(hooks, { mode: 0o000 });
  const res = await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR });
  fs.chmodSync(hooks, 0o700);
  assert.equal(res.status, 'unchanged');
  assert.match(res.warning, /read-error/);
});

test('a credential hidden behind a long link chain is never stored', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const innocuous = s.write('chain/end.txt', 'TOKEN\n');
  let next = path.join(s.homeDir, '.claude', '.credentials.json');
  fs.symlinkSync(innocuous, next);
  for (let i = 0; i < 20; i++) {
    const link = path.join(s.homeDir, 'chain', `l${i}`);
    fs.symlinkSync(next, link);
    next = link;
  }
  const res = await snapshotBeforeMutationSync('config', [next], s.opts);
  const stored = res.backupId ? getBackupSnapshot(res.backupId, s.opts).snapshot.entries : [];
  assert.equal(res.ok, false);
  assert.ok(!stored.some((e) => e.path === innocuous));
});

test('a config.json that is a directory is never walked into the store', async (t) => {
  const s = sandbox(t);
  const { hmConfigTargets } = await import('../../src/auto-backup.js');
  fs.mkdirSync(path.join(s.configDir, 'config.json'));
  assert.deepEqual(hmConfigTargets(s.opts), []);
});

test('a file missing from the snapshot is retried rather than cached as captured', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0, createSnapshot: async () => ({ ok: true, snapshot: { id: undefined, entries: [], skipped: [] } }) });
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR })).status, 'created');
});

test('pre-mutation snapshots honour an explicit backupDir', async (t) => {
  const s = sandbox(t);
  const backupDir = path.join(s.root, 'explicit-store');
  const res = await snapshotBeforeMutationSync('config', [s.settings], { ...s.opts, backupDir });
  assert.equal(getBackupSnapshot(res.backupId, { ...s.opts, backupDir }).ok, true);
});

test('directory symlinks are never expanded into backup targets', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const personal = path.dirname(s.write('personal/diary.md', 'secret\n'));
  const link = path.join(s.homeDir, 'tool.old');
  fs.symlinkSync(personal, link);
  const res = await snapshotBeforeMutationSync('config', [link], { ...s.opts, allowSkipped: true });
  const entries = res.backupId ? getBackupSnapshot(res.backupId, s.opts).snapshot.entries : [];
  assert.ok(!entries.some((e) => e.path.endsWith('diary.md')));
});

test('a custom backup interval wraps to a preset in Preferences', async () => {
  const { createSettingsModalState, getSettingsRows, handleSettingsModalKey } = await import('../../src/tui/settings.js');
  const sm = createSettingsModalState(normalizeConfig({ autoBackupIntervalHours: 200 }));
  const rows = getSettingsRows(sm, 'x');
  const patches = [];
  sm.searchQuery = 'Automatic Backup Interval';
  sm.selected = 0;
  assert.ok(rows.some((r) => r.key === 'autoBackupIntervalHours'));
  handleSettingsModalKey(sm, '', { name: 'right' }, { onSavePatch: (p) => patches.push(p) });
  assert.deepEqual(patches, [{ autoBackupIntervalHours: 1 }]);
});

test('a link chain through a credential never stores the credential bytes', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const innocuous = s.write('store/blob.txt', 'TOKEN\n');
  const credential = path.join(s.homeDir, '.claude', '.credentials.json');
  fs.symlinkSync(innocuous, credential);
  fs.rmSync(s.settings);
  fs.symlinkSync(credential, s.settings);
  const res = await snapshotBeforeMutationSync('config', [s.settings], s.opts);
  assert.equal(res.ok, false);
  const stored = res.backupId ? getBackupSnapshot(res.backupId, s.opts).snapshot.entries : [];
  assert.ok(!stored.some((e) => e.path === innocuous));
});

test('a permission-only change is captured', async (t) => {
  if (process.platform === 'win32') return t.skip('needs POSIX modes');
  const s = sandbox(t);
  const hook = s.write('.claude/hooks/run.sh', 'echo\n');
  fs.chmodSync(hook, 0o644);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  fs.chmodSync(hook, 0o755);
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR })).status, 'created');
});

test('a link that physically lives under .ssh is refused even through a directory alias', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const innocuous = s.write('plain/data.txt', 'KEY\n');
  const ssh = path.join(s.homeDir, '.ssh');
  fs.mkdirSync(ssh);
  fs.symlinkSync(innocuous, path.join(ssh, 'hop'));
  fs.symlinkSync(ssh, path.join(s.homeDir, 'alias'));
  fs.rmSync(s.settings);
  fs.symlinkSync(path.join(s.homeDir, 'alias', 'hop'), s.settings);
  const res = await snapshotBeforeMutationSync('config', [s.settings], s.opts);
  assert.equal(res.ok, false);
  const stored = res.backupId ? getBackupSnapshot(res.backupId, s.opts).snapshot.entries : [];
  assert.ok(!stored.some((e) => e.path === innocuous));
});

test('remote CODEX_HOME paths are never touched during discovery', async (t) => {
  const s = sandbox(t);
  const { discoverBackupTargetsDetailedAsync } = await import('../../src/backup.js');
  const seen = [];
  await discoverBackupTargetsDetailedAsync({ ...s.opts, codexHome: '\\\\server\\share\\codex', onCandidate: (p) => seen.push(p) });
  assert.deepEqual(seen.filter((p) => p.includes('server')), []);
});

test('a malformed signature cache is rebuilt, not fatal', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  const file = path.join(s.store, 'auto-state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const scope of Object.values(state.scopes)) scope.signature = [null];
  fs.writeFileSync(file, JSON.stringify(state));
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR })).status, 'unchanged');
});

test('the modal age only counts this profile', async () => {
  const { createBackupModalState, renderBackupModal } = await import('../../src/tui/backup.js');
  const { stripAnsi } = await import('../../src/ansi.js');
  const bm = createBackupModalState({
    autoBackupScope: 'mine',
    snapshots: [{ id: 'a', trigger: 'auto:periodic', scope: 'theirs', createdAt: new Date().toISOString() }],
  });
  assert.match(stripAnsi(renderBackupModal(bm, 120, 30).lines.join('\n')), /last never/);
});

test('a file target that became a directory is not walked into the store', (t) => {
  const s = sandbox(t);
  const dir = path.dirname(s.write('was-a-file/private.txt', 'p'));
  const res = createBackupSnapshot({ ...s.opts, targets: [dir], fileTargets: [dir] });
  assert.equal(res.snapshot.entries.length, 0);
  assert.equal(res.snapshot.skipped[0].reason, 'not-regular-file');
});

test('a file that vanishes before an empty capture is retried', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0, createSnapshot: async () => ({ ok: true, snapshot: null, skipped: [] }) });
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + HOUR })).status, 'created');
});

test('a blocked reset never publishes an empty snapshot', async (t) => {
  const s = sandbox(t);
  const cfg = path.join(s.configDir, 'config.json');
  fs.writeFileSync(cfg, Buffer.from([0, 1, 2, 3]));
  assert.equal((await cli(t, { s, argv: ['config', 'reset', '--yes'] })).status, 1);
  assert.equal(listBackupSnapshots({ configDir: s.configDir }).snapshots?.length ?? 0, 0);
});

test('a purge blocked by an uncapturable file publishes nothing and prunes nothing', async (t) => {
  const s = sandbox(t);
  const configDir = path.join(s.root, 'cfg3', 'harness-mgr');
  fs.mkdirSync(path.join(configDir, 'themes'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), '{}\n');
  fs.writeFileSync(path.join(configDir, 'themes', 'huge.json'), 'x'.repeat(3 * 1024 * 1024));
  const res = await cli(t, { s: { ...s, configDir }, argv: ['config', 'purge', '--yes'] });
  assert.equal(res.status, 1, res.stdout);
  // Purge writes to the canonical store, not under the custom HM_CONFIG_DIR.
  const base = process.platform === 'win32' ? ['AppData', 'Local'] : ['.config'];
  const manifests = path.join(s.homeDir, ...base, 'harness-mgr', 'backups', 'snapshots');
  assert.deepEqual(fs.existsSync(manifests) ? fs.readdirSync(manifests) : [], []);
});

test('a discovery limit is reported even when captured content is unchanged', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 })).status, 'created');
  s.write(`.claude/skills/deep/${'d/'.repeat(12)}note.md`, 'x\n');
  const res = await runAutoBackup({ ...s.opts, nowMs: t0 + 2 * DAY });
  assert.match(res.warning || '', /max-depth/);
});

test('a malformed cached hash is recomputed, not fatal', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  const file = path.join(s.store, 'auto-state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const scope of Object.values(state.scopes)) {
    scope.signature = null;
    for (const p of Object.keys(scope.hashes)) scope.hashes[p] = { bad: true };
  }
  fs.writeFileSync(file, JSON.stringify(state));
  const res = await runAutoBackup({ ...s.opts, nowMs: t0 + 2 * DAY });
  assert.equal(res.status, 'unchanged', res.error);
});

test('a config link through `alias/..` backs up the file the writer would change', (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const real = s.write('dotfiles/settings.json', '{"real":true}\n');
  s.write('dotfiles/sub/keep.txt', 'x\n');
  const decoy = s.write('.claude/settings-decoy/settings.json', '{"decoy":true}\n');
  const dir = path.dirname(decoy);
  fs.symlinkSync(path.join(s.homeDir, 'dotfiles', 'sub'), path.join(dir, 'alias'));
  const link = path.join(dir, 'link.json');
  fs.symlinkSync('alias/../settings.json', link);
  const res = snapshotBeforeMutationSync('config', [link], s.opts);
  assert.equal(res.ok, true, res.error);
  const paths = getBackupSnapshot(res.backupId, s.opts).snapshot.entries.map((e) => e.path);
  assert.ok(paths.includes(real));
  assert.ok(!paths.includes(decoy));
});

test('hm config reset backs up the file a `alias/..` config link really points at', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const real = s.write('dotfiles/config.json', '{"viewMode":"compact"}\n');
  s.write('dotfiles/sub/keep.txt', 'x\n');
  const configDir = path.join(s.homeDir, 'cfg4', 'harness-mgr');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json.decoy'), '{}\n');
  fs.symlinkSync(path.join(s.homeDir, 'dotfiles', 'sub'), path.join(configDir, 'alias'));
  fs.symlinkSync('alias/../config.json', path.join(configDir, 'config.json'));
  const res = await cli(t, { s: { ...s, configDir }, argv: ['config', 'reset', '--yes'] });
  assert.equal(res.status, 0, res.stderr);
  const store = { ...s.opts, configDir, backupDir: path.join(configDir, 'backups') };
  const [snap] = listBackupSnapshots(store).snapshots;
  const paths = getBackupSnapshot(snap.id, store).snapshot.entries.map((e) => e.path);
  assert.deepEqual(paths, [real]);
});

test('an empty cached signature does not hide later edits', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  const file = path.join(s.store, 'auto-state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const scope of Object.values(state.scopes)) scope.signature = [];
  fs.writeFileSync(file, JSON.stringify(state));
  fs.writeFileSync(s.settings, '{"edited":true}\n');
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + 2 * DAY })).status, 'created');
});

test('a later partial capture does not evict the complete snapshot of the same day', (t) => {
  const s = sandbox(t);
  const noon = Date.UTC(2026, 0, 10, 12);
  const complete = makeSnap(s, 'auto:periodic', noon, '{"a":1}\n');
  const partial = createBackupSnapshot({
    ...s.opts,
    trigger: 'auto:periodic',
    nowMs: noon + HOUR,
    targets: [s.settings, path.join(s.homeDir, 'gone.json')],
  });
  assert.equal(partial.ok, true, partial.error);
  pruneBackupStore(s.opts);
  assert.equal(listBackupSnapshots(s.opts).snapshots.length, 2, String(complete));
});

test('a damaged manifest entry cannot make a new snapshot lose its blobs', (t) => {
  const s = sandbox(t);
  const noon = Date.UTC(2026, 0, 10, 12);
  const old = makeSnap(s, 'auto:periodic', noon);
  const manifest = path.join(s.store, 'snapshots', `${old}.json`);
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), skipped: [null] }));
  const res = createBackupSnapshot({ ...s.opts, targets: [s.settings], trigger: 'auto:periodic', nowMs: noon + 2 * DAY });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.retentionWarning, undefined);
});

test('hm config reset refuses to replace a config that is not a regular file', async (t) => {
  if (process.platform === 'win32') return t.skip('needs mkfifo');
  const s = sandbox(t);
  const configDir = path.join(s.homeDir, 'cfg5', 'harness-mgr');
  fs.mkdirSync(configDir, { recursive: true });
  const fifo = path.join(configDir, 'config.json');
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  const res = await cli(t, { s: { ...s, configDir }, argv: ['config', 'reset', '--yes'] });
  assert.equal(res.status, 1, res.stdout);
  assert.equal(fs.lstatSync(fifo).isFIFO(), true);
});

test('purge backs up the bytes of a config link whose target it also deletes', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const configDir = path.join(s.root, 'cfg6', 'harness-mgr');
  fs.mkdirSync(configDir, { recursive: true });
  const target = path.join(configDir, 'inventory-cache.json');
  fs.writeFileSync(target, '{"viewMode":"compact"}\n');
  fs.symlinkSync(target, path.join(configDir, 'config.json'));
  const res = await cli(t, { s: { ...s, configDir }, argv: ['config', 'purge', '--yes'] });
  assert.equal(res.status, 0, res.stderr);
  const canonical = path.join(s.homeDir, '.config', 'harness-mgr');
  const store = { ...s.opts, configDir: canonical, backupDir: path.join(canonical, 'backups') };
  const [snap] = listBackupSnapshots(store).snapshots;
  const entries = getBackupSnapshot(snap.id, store).snapshot.entries;
  assert.ok(entries.some((e) => e.kind === 'file' && e.path === target));
});

test('an unreadable config skips the periodic backup instead of assuming it is on', async (t) => {
  const s = sandbox(t);
  fs.mkdirSync(s.opts.configDir, { recursive: true });
  fs.writeFileSync(path.join(s.opts.configDir, 'config.json'), '{"autoBackupEnabled": false,');
  assert.equal((await runAutoBackup(s.opts)).status, 'error');
  assert.equal(count(s), 0);
});

test('purge link check covers nested links and refuses credential chains', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const { purgeLinkTargets } = await import('../../src/auto-backup.js');
  const s = sandbox(t);
  const dir = path.join(s.root, 'p', 'harness-mgr');
  fs.mkdirSync(path.join(dir, 'themes', 'vendor'), { recursive: true });
  const cache = path.join(dir, 'inventory-cache.json');
  fs.writeFileSync(cache, '{}\n');
  fs.writeFileSync(path.join(dir, 'personal.json'), '{}\n');
  fs.symlinkSync(cache, path.join(dir, 'themes', 'vendor', 'theme.json'));
  fs.symlinkSync(path.join(dir, 'personal.json'), path.join(dir, 'themes', 'kept.json'));
  const plans = [{ dir, files: new Set(['inventory-cache.json']), dirs: new Set(['themes']) }];
  assert.deepEqual(purgeLinkTargets(plans, [path.join(dir, 'themes')]), { targets: [cache], error: null });

  const credential = path.join(dir, '.credentials.json');
  fs.symlinkSync(cache, credential);
  fs.symlinkSync(credential, path.join(dir, 'themes', 'sneaky.json'));
  assert.match(purgeLinkTargets(plans, [path.join(dir, 'themes')]).error || '', /credential/);
});

test('a BOM-prefixed opt-out never turns into a backup', async (t) => {
  const s = sandbox(t);
  fs.mkdirSync(s.opts.configDir, { recursive: true });
  fs.writeFileSync(path.join(s.opts.configDir, 'config.json'), '\uFEFF{"autoBackupEnabled":false}');
  assert.notEqual((await runAutoBackup(s.opts)).status, 'created');
  assert.equal(count(s), 0);
});

test('purge link check matches an owned file spelled in another case', async (t) => {
  const { purgeLinkTargets } = await import('../../src/auto-backup.js');
  const s = sandbox(t);
  const dir = path.join(s.root, 'q', 'harness-mgr');
  fs.mkdirSync(path.join(dir, 'themes'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'inventory-cache.json'), '{}\n');
  const otherCase = path.join(dir, 'Inventory-Cache.json');
  if (process.platform === 'win32' || !fs.existsSync(otherCase)) return t.skip('needs a case-insensitive volume');
  fs.symlinkSync(otherCase, path.join(dir, 'themes', 'a.json'));
  const plans = [{ dir, files: new Set(['inventory-cache.json']), dirs: new Set(['themes']) }];
  assert.equal(purgeLinkTargets(plans, [path.join(dir, 'themes')]).targets.length, 1);
});

test('purge distinguishes adjacent 64-bit file IDs when deciding which link targets to back up', (t) => {
  const root = fs.realpathSync.native(sandbox(t).root);
  const configDir = path.join(root, 'harness-mgr');
  fs.mkdirSync(configDir);
  const configLink = path.join(configDir, 'config.json');
  const external = path.join(root, 'external.json');
  const owned = path.join(configDir, 'inventory-cache.json');
  fs.writeFileSync(external, '{}');
  fs.writeFileSync(owned, '{}');
  try {
    fs.symlinkSync(external, configLink, 'file');
  } catch (err) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(err.code)) {
      return t.skip('file symlink creation needs Windows developer mode or privilege');
    }
    throw err;
  }

  // Adjacent NTFS file IDs can round to the same Number. Model both Node stat modes.
  const firstId = 2n ** 53n;
  const ids = new Map([[configLink, firstId], [external, firstId + 1n], [owned, firstId + 2n]]);
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, options) => {
    const stat = lstat(file, options);
    const id = ids.get(file);
    if (id !== undefined) stat.ino = options?.bigint ? id : Number(id);
    return stat;
  });
  const plans = [{ dir: configDir, files: new Set(['config.json', 'inventory-cache.json']), dirs: new Set() }];
  assert.deepEqual(purgeLinkTargets(plans, [configLink]), { targets: [], error: null });
  fs.unlinkSync(configLink);
  fs.symlinkSync(owned, configLink, 'file');
  assert.deepEqual(purgeLinkTargets(plans, [configLink]), { targets: [owned], error: null });
});

test('purge refuses a theme link to a directory it would delete', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const { purgeLinkTargets } = await import('../../src/auto-backup.js');
  const s = sandbox(t);
  const dir = path.join(s.root, 'r', 'harness-mgr');
  fs.mkdirSync(path.join(dir, 'themes'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'registry-cache'));
  fs.symlinkSync(path.join(dir, 'registry-cache'), path.join(dir, 'themes', 'shared'));
  const plans = [{ dir, files: new Set(), dirs: new Set(['themes', 'registry-cache']) }];
  assert.match(purgeLinkTargets(plans, [path.join(dir, 'themes')]).error || '', /directory that purge deletes/);
});

test('a directory alias that passes through a link under .ssh is refused', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const innocuous = s.write('plain/data.txt', 'KEY\n');
  const ssh = path.join(s.homeDir, '.ssh');
  fs.mkdirSync(ssh);
  fs.symlinkSync(path.dirname(innocuous), path.join(ssh, 'dir'));
  fs.symlinkSync(path.join(ssh, 'dir'), path.join(s.homeDir, 'alias'));
  fs.rmSync(s.settings);
  fs.symlinkSync(path.join(s.homeDir, 'alias', 'data.txt'), s.settings);
  const res = await snapshotBeforeMutationSync('config', [s.settings], s.opts);
  assert.equal(res.ok, false);
  const stored = res.backupId ? getBackupSnapshot(res.backupId, s.opts).snapshot.entries : [];
  assert.ok(!stored.some((e) => e.path === innocuous));
});

test('hm config purge blocks on a theme link whose target cannot be recorded, unless --force', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const configDir = path.join(s.root, 'cfg3', 'harness-mgr');
  fs.mkdirSync(path.join(configDir, 'themes'), { recursive: true });
  fs.writeFileSync(path.join(configDir, 'config.json'), '{}\n');
  const link = path.join(configDir, 'themes', 'outside.json');
  fs.symlinkSync('/etc/hosts', link);
  const env = { ...s, configDir };
  const res = await cli(t, { s: env, argv: ['config', 'purge', '--yes'] });
  assert.equal(res.status, 1, res.stdout);
  assert.match(res.stderr, /outside-root/);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  const forced = await cli(t, { s: env, argv: ['config', 'purge', '--yes', '--force'] });
  assert.equal(forced.status, 0, forced.stderr);
});

test('a profile evicted from the scan cache keeps its cooldown', async (t) => {
  const s = sandbox(t);
  const backupDir = path.join(s.root, 'shared-store');
  const profile = (i) => ({ ...s.opts, configDir: path.join(s.root, `profile${i}`), backupDir });
  const t0 = Date.now();
  for (let i = 0; i < 10; i++) {
    assert.equal((await runAutoBackup({ ...profile(i), nowMs: t0 + i })).status, 'created');
  }
  assert.equal((await runAutoBackup({ ...profile(0), nowMs: t0 + HOUR })).status, 'cooldown');
});

test('hashing stops at the per-directory capture cap but still watches omitted files', async (t) => {
  const s = sandbox(t);
  const body = 'x'.repeat(2 * 1024 * 1024);
  const files = Array.from({ length: 14 }, (_, i) => s.write(`.claude/skills/big/f${String(i).padStart(2, '0')}.md`, body));
  const t0 = Date.now();
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 })).status, 'created');
  const [state] = Object.values(JSON.parse(fs.readFileSync(path.join(s.store, 'auto-state.json'), 'utf8')).scopes);
  assert.equal(files.filter((p) => state.hashes[p][3] === 'skip:cap').length, 2);
  assert.ok(files.every((p) => state.signature.some((sig) => sig[0] === p)));
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR })).status, 'unchanged');
});

test('files past the total hashing budget are tracked by stat', async (t) => {
  const s = sandbox(t);
  const t0 = Date.now();
  const opts = { ...s.opts, maxScanBytes: 1 };
  assert.equal((await runAutoBackup({ ...opts, nowMs: t0 })).status, 'created');
  const [state] = Object.values(JSON.parse(fs.readFileSync(path.join(s.store, 'auto-state.json'), 'utf8')).scopes);
  assert.match(state.hashes[s.settings][3], /^stat:/);
  assert.equal((await runAutoBackup({ ...opts, nowMs: t0 + 25 * HOUR })).status, 'unchanged');
  fs.writeFileSync(s.settings, '{"a":22}\n');
  assert.equal((await runAutoBackup({ ...opts, nowMs: t0 + 50 * HOUR })).status, 'created');
});

test('a file lost between scan and capture marks the snapshot partial before retention', async (t) => {
  const s = sandbox(t);
  const doomed = s.write('.claude/skills/x/SKILL.md', 'keep me\n');
  let expected;
  await runAutoBackup({
    ...s.opts,
    createSnapshot: async (o) => {
      expected = o.expectedPaths;
      return { ok: false, error: 'stop' };
    },
  });
  assert.ok(expected.some((e) => e.path === doomed && e.kind === 'file'));
  const { createBackupSnapshot } = await import('../../src/backup.js');
  const t0 = Math.floor(Date.now() / DAY) * DAY + HOUR;
  const periodic = { ...s.opts, trigger: 'auto:periodic', stopAtStoreCap: true };
  const first = createBackupSnapshot({ ...periodic, nowMs: t0 });
  fs.rmSync(doomed);
  fs.writeFileSync(s.settings, '{"a":2}\n');
  const second = createBackupSnapshot({ ...periodic, nowMs: t0 + HOUR, expectedPaths: expected });
  assert.ok(second.snapshot.skipped.some((k) => k.path === doomed && k.reason === 'not-found'));
  assert.ok(listBackupSnapshots(s.opts).snapshots.some((snap) => snap.id === first.snapshot.id));
});

test('purge link check records intermediate links that purge removes', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const { purgeLinkTargets } = await import('../../src/auto-backup.js');
  const s = sandbox(t);
  const dir = path.join(s.root, 'i', 'harness-mgr');
  fs.mkdirSync(path.join(dir, 'themes'), { recursive: true });
  const survivor = s.write('keep/data.json', '{}\n');
  const middle = path.join(dir, 'inventory-cache.json');
  fs.symlinkSync(survivor, middle);
  fs.symlinkSync(middle, path.join(dir, 'themes', 'a.json'));
  const plans = [{ dir, files: new Set(['inventory-cache.json']), dirs: new Set(['themes']) }];
  assert.deepEqual(purgeLinkTargets(plans, [path.join(dir, 'themes')]), { targets: [middle], error: null });
});

test('hm config purge records a dangling config.json link', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const configDir = path.join(s.root, 'cfg4', 'harness-mgr');
  fs.mkdirSync(configDir, { recursive: true });
  const cfg = path.join(configDir, 'config.json');
  const missing = path.join(s.homeDir, 'dotfiles', 'gone.json');
  fs.symlinkSync(missing, cfg);
  const res = await cli(t, { s: { ...s, configDir }, argv: ['config', 'purge', '--yes', '--json'] });
  assert.equal(res.status, 0, res.stderr);
  const { backupId } = JSON.parse(res.stdout);
  assert.ok(backupId);
});

test('a link past the directory byte cap is still tracked', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const big = 'x'.repeat(2 * 1024 * 1024);
  for (let i = 0; i < 12; i++) s.write(`.claude/skills/big/f${String(i).padStart(2, '0')}.md`, big);
  s.write('.claude/skills/big/f12.md', 'x'.repeat(1024 * 1024)); // exactly 25 MiB
  const link = path.join(s.homeDir, '.claude', 'skills', 'big', 'zz.md');
  fs.symlinkSync(s.settings, link);
  await runAutoBackup(s.opts);
  const [state] = Object.values(JSON.parse(fs.readFileSync(path.join(s.store, 'auto-state.json'), 'utf8')).scopes);
  assert.match(state.hashes[link][3], /^link:/);
});

test('an unreadable legacy config is not mistaken for a missing one', async (t) => {
  const s = sandbox(t);
  const { loadConfigStrict } = await import('../../src/config.js');
  const vars = ['HM_CONFIG_DIR', 'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'LOCALAPPDATA', 'APPDATA'];
  const saved = Object.fromEntries(vars.map((v) => [v, process.env[v]]));
  t.after(() => {
    for (const v of vars) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
  });
  delete process.env.HM_CONFIG_DIR;
  process.env.HOME = process.env.USERPROFILE = s.homeDir;
  process.env.XDG_CONFIG_HOME = process.env.LOCALAPPDATA = process.env.APPDATA = path.join(s.root, 'x');
  assert.ok(loadConfigStrict());
  // A directory where the legacy file should be: present, but not readable as a config.
  fs.mkdirSync(path.join(s.root, 'x', 'harness-manager', 'config.json'), { recursive: true });
  assert.equal(loadConfigStrict(), null);
});

test('a dangling config.json link never falls back to backups being on', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  fs.symlinkSync(path.join(s.root, 'unmounted', 'config.json'), path.join(s.configDir, 'config.json'));
  assert.equal((await runAutoBackup(s.opts)).status, 'error');
  assert.equal(count(s), 0);
});

test('a file that becomes a link during capture marks the snapshot partial', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const { createBackupSnapshot } = await import('../../src/backup.js');
  const swapped = s.write('.claude/skills/x/SKILL.md', 'bytes\n');
  fs.rmSync(swapped);
  fs.symlinkSync(s.settings, swapped);
  const res = createBackupSnapshot({ ...s.opts, expectedPaths: [{ path: swapped, kind: 'file' }] });
  assert.ok(res.snapshot.skipped.some((k) => k.path === swapped && k.reason === 'not-found'));
});

test('a link capture refuses does not use up the scan entry limit', async (t) => {
  const { isCapturableLink } = await import('../../src/backup.js');
  const s = sandbox(t);
  const link = path.join(s.homeDir, '.claude', 'x');
  assert.equal(isCapturableLink(link, 'settings.json', s.opts), true);
  assert.equal(isCapturableLink(link, path.parse(s.root).root + 'etc/hosts', s.opts), false);
  assert.equal(isCapturableLink(link, path.join(s.homeDir, '.ssh', 'config'), s.opts), false);
});

test('a config link whose path crosses a regular file backs up nothing else', async (t) => {
  if (process.platform === 'win32') return t.skip('POSIX path semantics');
  const s = sandbox(t);
  const other = s.write('d/other.json', '{}\n');
  s.write('d/regular', 'x\n');
  for (const raw of [`${s.homeDir}/d/regular/../other.json`, `${other}/`]) {
    fs.rmSync(s.settings, { force: true });
    fs.symlinkSync(raw, s.settings);
    const res = await snapshotBeforeMutationSync('config', [s.settings], s.opts);
    const stored = res.backupId ? getBackupSnapshot(res.backupId, s.opts).snapshot.entries : [];
    assert.ok(!stored.some((e) => e.path === other), raw);
  }
});

test('a vanished file is reported in the partial warning', async (t) => {
  const s = sandbox(t);
  const res = await runAutoBackup({
    ...s.opts,
    createSnapshot: async () => ({ ok: true, snapshot: { id: 'x', skipped: [{ path: '/a', reason: 'not-found' }] } }),
  });
  assert.match(res.warning, /partial.*not-found/i);
});

test('discovery never probes below a directory that links to a network share', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  fs.rmSync(path.join(s.homeDir, '.codex'), { recursive: true });
  fs.symlinkSync('//offline-host/share', path.join(s.homeDir, '.codex'));
  const { discoverBackupTargetsDetailed, discoverBackupTargetsDetailedAsync } = await import('../../src/backup.js');
  const below = path.join(s.homeDir, '.codex') + path.sep;
  for (const discover of [discoverBackupTargetsDetailed, discoverBackupTargetsDetailedAsync]) {
    const probed = [];
    await discover({ ...s.opts, onCandidate: (p) => probed.push(p) });
    assert.deepEqual(probed.filter((p) => p.startsWith(below)), []);
  }
});

test('an expected file with no file entry marks the snapshot partial, whatever the skip reason', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const { createBackupSnapshot: create } = await import('../../src/backup.js');
  const swapped = s.write('.claude/skills/x/SKILL.md', 'bytes\n');
  fs.rmSync(swapped);
  fs.symlinkSync(path.join(s.homeDir, '.ssh', 'id_rsa'), swapped);
  const res = create({ ...s.opts, expectedPaths: [{ path: swapped, kind: 'file' }] });
  assert.ok(res.snapshot.skipped.some((k) => k.path === swapped && k.reason === 'not-found'));
});

test('files past the hash budget are still expected in the capture', async (t) => {
  const s = sandbox(t);
  let expected;
  await runAutoBackup({
    ...s.opts,
    maxScanBytes: 1,
    createSnapshot: async (o) => {
      expected = o.expectedPaths;
      return { ok: false, error: 'stop' };
    },
  });
  assert.ok(expected.some((e) => e.path === s.settings && e.kind === 'file'));
});

test('retargeting a link that cannot be captured writes no snapshot', async (t) => {
  if (process.platform === 'win32') return t.skip('needs symlinks');
  const s = sandbox(t);
  const link = path.join(s.homeDir, '.claude', 'hooks', 'out.sh');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(path.join(s.root, 'one'), link);
  const t0 = Date.now();
  await runAutoBackup({ ...s.opts, nowMs: t0 });
  fs.rmSync(link);
  fs.symlinkSync(path.join(s.root, 'two'), link);
  assert.equal((await runAutoBackup({ ...s.opts, nowMs: t0 + 25 * HOUR })).status, 'unchanged');
});

test('a config.json that is not an object skips the periodic backup', async (t) => {
  for (const body of ['null', '[]']) {
    const s = sandbox(t);
    fs.writeFileSync(path.join(s.configDir, 'config.json'), body);
    assert.equal((await runAutoBackup(s.opts)).status, 'error', body);
  }
});

test('#1381 a soak session writes a periodic snapshot only inside its temporary root', async (t) => {
  const { startIsolatedSession } = await import('../../src/remote/soak-session.js');
  const s = sandbox(t);
  const external = path.join(s.root, 'caller backups');
  fs.mkdirSync(external);
  const entry = path.join(s.root, 'backup probe.mjs');
  const autoUrl = new URL('../../src/auto-backup.js', import.meta.url).href;
  const backupUrl = new URL('../../src/backup.js', import.meta.url).href;
  let soakRoot;

  // Use the real soak launcher and child environment. Starting a remote server here made
  // backup isolation depend on a cold Windows PowerShell owner check (45s ETIMEDOUT).
  const prepare = (root) => {
    soakRoot = root;
    const codex = path.join(root, 'home', '.codex');
    fs.mkdirSync(codex);
    fs.writeFileSync(path.join(codex, 'config.toml'), 'x = 1\n', { mode: 0o600 });
    fs.writeFileSync(entry, `
      import assert from 'node:assert/strict';
      import { runAutoBackup } from ${JSON.stringify(autoUrl)};
      import { getBackupSnapshot } from ${JSON.stringify(backupUrl)};
      const backupDir = ${JSON.stringify(path.join(root, 'backups'))};
      assert.equal(process.env.HM_BACKUP_DIR, backupDir);
      assert.equal(process.env.CODEX_HOME, ${JSON.stringify(codex)});
      const result = await runAutoBackup();
      assert.equal(result.status, 'created');
      const { snapshot } = getBackupSnapshot(result.snapshotId, { backupDir });
      assert.equal(snapshot.trigger, 'auto:periodic');
      assert.ok(snapshot.entries.some(e => e.path === ${JSON.stringify(path.join(codex, 'config.toml'))}));
    `, { flag: 'wx', mode: 0o600 });
    return {};
  };

  // The probe exits after its assertions without publishing a remote descriptor.
  await assert.rejects(startIsolatedSession({
    cols: 100, rows: 30, entry, prepare,
    baseEnv: { ...process.env, HM_BACKUP_DIR: external },
    env: { HM_BACKUP_DIR: external },
  }), /^Error: Headless hm remote session exited prematurely \(code 0\):/);
  assert.deepEqual(fs.readdirSync(external), []);
  assert.equal(fs.existsSync(soakRoot), false);
});

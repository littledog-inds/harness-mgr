// Regression tests for the adversarial review of the #644 backup guard (pinned log capture, linked
// config writes, verify without reopening blobs, future manifests, foreign logs, PATH staging,
// store identity, and the empty dotfiles export).
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  BACKUP_SCHEMA_VERSION,
  MAX_MANIFEST_BYTES,
  createBackupSnapshot,
  getBackupSnapshot,
  listBackupSnapshots,
  pruneBackupStore,
  tryWithBackupStoreLock,
} from '../../src/backup.js';
import { verifyBackupStore } from '../../src/backup-verify.js';
import { snapshotBeforeMutation } from '../../src/auto-backup.js';
import { activityLogFingerprint, pinActivityLog } from '../../src/activity-log.js';
import { applyDoctorFix } from '../../src/doctor-fixers.js';
import { saveConfig } from '../../src/api.js';
import { exportWithBackup } from '../../src/cli/dotfiles.js';
import { canonicalizeNonLinkPrefix, realpathPhysical } from '../../src/physical-dir.js';
import { runTrustedPowerShell } from '../../src/remote/win-security.js';
import { isSerialMatrixCase } from '../../scripts/cli-matrix.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HM_BIN = path.join(HERE, '..', '..', 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function sandbox(t) {
  const root = realpathPhysical(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-644r-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'cfg');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  const store = path.join(configDir, 'backups');
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    HM_CONFIG_DIR: configDir,
    HM_CACHE_DIR: path.join(root, 'cache'),
    HM_BACKUP_DIR: store,
    NO_COLOR: '1',
    PAGER: '',
  };
  return { root, homeDir, configDir, store, env, opts: { homeDir, configDir } };
}

function runHm(args, s, nodeArgs = []) {
  return spawnSync(process.execPath, [...nodeArgs, HM_BIN, ...args], {
    cwd: s.root, env: s.env, encoding: 'utf8', shell: false, windowsHide: true, timeout: 30_000,
  });
}

const blobExists = (s, digest) => fs.existsSync(path.join(s.store, 'blobs', `${digest}.gz`));
const capturedPaths = (s) => listBackupSnapshots(s.opts).snapshots.flatMap((x) => getBackupSnapshot(x.id, s.opts).snapshot.entries.map((e) => e.path));

// ── 1. The log backup reads only the inode that was checked ─────────────────────────────────

test('pinActivityLog returns an id only for the log its fingerprint describes', (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, '{"a":1}\n', { mode: 0o600 });
  const fp = activityLogFingerprint({ configDir: s.configDir });
  assert.match(fp, /^file:/);
  assert.equal(typeof pinActivityLog(fp, { configDir: s.configDir }), 'string');
  fs.appendFileSync(log, '{"a":2}\n');
  assert.equal(pinActivityLog(fp, { configDir: s.configDir }), null, 'a changed log is not pinned');
});

test('a pinned backup never captures a hard link swapped in after the check', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, '{"a":1}\n', { mode: 0o600 });
  const fileId = pinActivityLog(activityLogFingerprint({ configDir: s.configDir }), { configDir: s.configDir });
  const other = path.join(s.homeDir, 'private.txt');
  fs.writeFileSync(other, 'unrelated private bytes\n');
  fs.unlinkSync(log);
  fs.linkSync(other, log); // same path, other inode
  const res = await snapshotBeforeMutation('log-clear', [log], { ...s.opts, fileTargets: [log], expectedFileIds: { [log]: fileId } });
  assert.equal(res.ok, false);
  assert.match(res.error, /changed-identity/);
  assert.equal(blobExists(s, sha(fs.readFileSync(other))), false, 'the other file never reached the store');
});

test('a pinned backup never follows a symlink swapped in after the check', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, '{"a":1}\n', { mode: 0o600 });
  const fileId = pinActivityLog(activityLogFingerprint({ configDir: s.configDir }), { configDir: s.configDir });
  const other = path.join(s.homeDir, 'private.txt');
  fs.writeFileSync(other, 'link target bytes\n');
  fs.unlinkSync(log);
  fs.symlinkSync(other, log);
  const res = await snapshotBeforeMutation('log-clear', [log], { ...s.opts, fileTargets: [log], expectedFileIds: { [log]: fileId } });
  assert.equal(res.ok, false);
  assert.equal(blobExists(s, sha(fs.readFileSync(other))), false, 'the link target never reached the store');
  assert.equal(capturedPaths(s).includes(other), false);
});

test('a pinned backup skips the pinned log once it gains a second hard link', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, '{"a":1}\n', { mode: 0o600 });
  const fileId = pinActivityLog(activityLogFingerprint({ configDir: s.configDir }), { configDir: s.configDir });
  fs.linkSync(log, path.join(s.homeDir, 'second-name.jsonl'));
  const res = await snapshotBeforeMutation('log-clear', [log], { ...s.opts, fileTargets: [log], expectedFileIds: { [log]: fileId } });
  assert.equal(res.ok, false);
  assert.match(res.error, /changed-identity/);
});

test('a pinned backup fails when discovery no longer finds the pinned log', async (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl'); // never created: it moved away during discovery
  const res = await snapshotBeforeMutation('log-clear', [log], { ...s.opts, fileTargets: [log], expectedFileIds: { [log]: '1/2/3' } });
  assert.equal(res.ok, false, 'a missing pinned file is a failed capture, not nothing to back up');
  assert.match(res.error, /not-found/);
  const { snapshotBeforeMutationSync } = await import('../../src/auto-backup.js');
  assert.equal(snapshotBeforeMutationSync('log-clear', [log], { ...s.opts, expectedFileIds: { [log]: '1/2/3' } }).ok, false);
});

// ── 2. saveConfig() keeps conflict detection through a symlinked config ────────────────────

test('saveConfig() through a symlinked config refuses a target edited after its backup', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const real = path.join(s.homeDir, 'dotfiles', 'hm-config.json');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, '{"theme":"nord"}\n');
  fs.symlinkSync(real, path.join(s.configDir, 'config.json'));
  const racing = {
    get theme() {
      fs.writeFileSync(real, '{"theme":"written-by-another-process"}\n');
      return 'dracula';
    },
  };
  const res = await saveConfig(racing, { configDir: s.configDir, replace: true });
  assert.equal(res.ok, false);
  assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).theme, 'written-by-another-process', 'the unbacked edit survives');

  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const fresh = await backupConfigBeforeSave({ configDir: s.configDir }, null);
  assert.equal(fresh.expectedTarget, real);
  assert.equal(fresh.expectedHash, sha(fs.readFileSync(real)));
});

test('a config write refuses a link retargeted between its backup and the write', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const first = path.join(s.homeDir, 'a.json');
  const second = path.join(s.homeDir, 'b.json');
  fs.writeFileSync(first, '{"theme":"nord"}\n');
  fs.writeFileSync(second, '{"theme":"nord"}\n'); // same bytes: only the target check catches it
  const link = path.join(s.configDir, 'config.json');
  fs.symlinkSync(first, link);
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const { replaceConfigSafe } = await import('../../src/config.js');
  const backup = await backupConfigBeforeSave({ configDir: s.configDir }, null);
  assert.equal(backup.expectedTarget, first);
  fs.unlinkSync(link);
  fs.symlinkSync(second, link);
  const res = replaceConfigSafe({ theme: 'dracula' }, { configDir: s.configDir, expectedHash: backup.expectedHash, expectedTarget: backup.expectedTarget });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(second, 'utf8'), '{"theme":"nord"}\n', 'the unbacked target is untouched');
});

test('a config write refuses a link that appears where no config existed at backup time', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const link = path.join(s.configDir, 'config.json');
  const elsewhere = path.join(s.homeDir, 'elsewhere.json');
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const { replaceConfigSafe } = await import('../../src/config.js');
  const backup = await backupConfigBeforeSave({ configDir: s.configDir }, null);
  assert.equal(backup.expectedTarget, link, 'the planned path is pinned');
  assert.equal(backup.expectedHash, null);
  fs.symlinkSync(elsewhere, link); // dangling: the writer would create its target
  const res = replaceConfigSafe({ theme: 'dracula' }, { configDir: s.configDir, expectedHash: backup.expectedHash, expectedTarget: backup.expectedTarget });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(fs.existsSync(elsewhere), false, 'nothing was created through the new link');
});

test('a config write refuses a config directory link retargeted after the backup', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const dirA = path.join(s.root, 'cfg-a');
  const dirB = path.join(s.root, 'cfg-b');
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  fs.writeFileSync(path.join(dirA, 'config.json'), '{"theme":"nord"}\n');
  fs.writeFileSync(path.join(dirB, 'config.json'), '{"theme":"nord"}\n'); // same bytes in both
  const linkedDir = path.join(s.root, 'cfg-link');
  fs.symlinkSync(dirA, linkedDir, 'dir');
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const { replaceConfigSafe } = await import('../../src/config.js');
  const backup = await backupConfigBeforeSave({ configDir: linkedDir }, null);
  assert.equal(backup.expectedTarget, path.join(dirA, 'config.json'));
  fs.unlinkSync(linkedDir);
  fs.symlinkSync(dirB, linkedDir, 'dir');
  const res = replaceConfigSafe({ theme: 'dracula' }, { configDir: linkedDir, expectedHash: backup.expectedHash, expectedTarget: backup.expectedTarget });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(fs.readFileSync(path.join(dirB, 'config.json'), 'utf8'), '{"theme":"nord"}\n');
});

test('backupConfigBeforeSave captures the exact pinned symlink target and verifies its hash', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const real = path.join(s.configDir, 'targets', 'pinned-target.json');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(real, '{"theme":"nord"}\n');
  const link = path.join(s.configDir, 'config.json');
  fs.symlinkSync(real, link);
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const backup = await backupConfigBeforeSave({ configDir: s.configDir }, null);
  assert.equal(backup.ok, true, backup.error);
  assert.ok(backup.backupId, 'symlinked config produces a verified backup snapshot');
  assert.equal(backup.expectedTarget, real);
  const snap = getBackupSnapshot(backup.backupId, { configDir: s.configDir });
  assert.equal(snap.ok, true);
  assert.equal(snap.snapshot.entries.some((e) => e.kind === 'file' && e.path === real && e.sha256 === backup.expectedHash), true);
  const saved = await saveConfig({ theme: 'dracula' }, { configDir: s.configDir, replace: true });
  assert.equal(saved.ok, true, saved.error?.message);
  assert.ok(saved.data.backupId, 'end-to-end saveConfig backs up the linked target');
  assert.equal(saved.data.backupWarning, undefined);
  assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).theme, 'dracula');
});

test('saveConfig() patch mode succeeds end-to-end through a symlinked config and preserves the link (#837)', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const real = path.join(s.configDir, 'targets', 'linked-config.json');
  fs.mkdirSync(path.dirname(real), { recursive: true });
  const before = '{"theme":"nord","mouse":false}\n';
  fs.writeFileSync(real, before, { mode: 0o600 });
  const link = path.join(s.configDir, 'config.json');
  fs.symlinkSync(real, link);

  const saved = await saveConfig({ theme: 'dracula' }, { configDir: s.configDir });
  assert.equal(saved.ok, true, saved.error?.message);
  assert.ok(saved.data.backupId, 'patch saveConfig backs up the symlink target');
  assert.equal(saved.data.backupWarning, undefined);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'config.json remains a symlink');
  assert.equal(fs.readlinkSync(link), real);
  const after = JSON.parse(fs.readFileSync(real, 'utf8'));
  assert.equal(after.theme, 'dracula');
  assert.equal(after.mouse, false, 'patch mode preserves existing settings in the linked target');

  const snap = getBackupSnapshot(saved.data.backupId, { configDir: s.configDir });
  assert.equal(snap.ok, true);
  assert.equal(
    snap.snapshot.entries.some((e) => e.kind === 'file' && e.path === real && e.sha256 === sha(Buffer.from(before))),
    true,
    'backup snapshot stores the exact pre-save hash of the linked target',
  );
});

test('a first config write into a missing config directory pins the planned path against a directory symlink', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const missingDir = path.join(s.root, 'not-created-yet');
  const elsewhere = path.join(s.root, 'elsewhere-dir');
  fs.mkdirSync(elsewhere);
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const { replaceConfigSafe } = await import('../../src/config.js');
  const backup = await backupConfigBeforeSave({ configDir: missingDir }, null);
  assert.equal(backup.ok, true);
  assert.equal(backup.backupId, null);
  assert.equal(backup.expectedHash, null);
  assert.equal(backup.expectedTarget, path.join(missingDir, 'config.json'), 'planned path is pinned through nearest existing ancestor');
  fs.symlinkSync(elsewhere, missingDir, 'dir');
  const res = replaceConfigSafe({ theme: 'dracula' }, { configDir: missingDir, expectedHash: backup.expectedHash, expectedTarget: backup.expectedTarget });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ECONFLICT');
  assert.equal(fs.existsSync(path.join(elsewhere, 'config.json')), false, 'nothing was created in the linked destination');
});

test('backupConfigBeforeSave refuses a config symlink routed through a protected credential name before hashing', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const ordinary = path.join(s.configDir, 'targets', 'ordinary.json');
  fs.mkdirSync(path.dirname(ordinary), { recursive: true });
  fs.writeFileSync(ordinary, '{"theme":"nord"}\n');
  const credHop = path.join(s.configDir, '.env');
  fs.symlinkSync(ordinary, credHop);
  const link = path.join(s.configDir, 'config.json');
  fs.symlinkSync(credHop, link);
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const backup = await backupConfigBeforeSave({ configDir: s.configDir }, null);
  assert.equal(backup.ok, false, 'protected intermediate hop must be refused');
  assert.equal(backup.backupId, null);
  assert.equal(backup.expectedHash, undefined, 'refused before hashing any bytes');
  assert.match(backup.error || '', /protected-auth/);
  assert.equal(listBackupSnapshots({ configDir: s.configDir }).snapshots.length, 0);
});

test('backupConfigBeforeSave refuses a regular config reached through a protected directory symlink hop', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const realDir = path.join(s.root, 'ordinary-cfg-dir');
  fs.mkdirSync(realDir, { recursive: true });
  fs.writeFileSync(path.join(realDir, 'config.json'), '{"theme":"nord"}\n');
  const sshHop = path.join(s.root, '.ssh');
  fs.symlinkSync(realDir, sshHop, 'dir');
  const aliasDir = path.join(s.root, 'cfg-alias');
  fs.symlinkSync(sshHop, aliasDir, 'dir');
  const { backupConfigBeforeSave } = await import('../../src/config-backup.js');
  const backup = await backupConfigBeforeSave({ configDir: aliasDir }, null);
  assert.equal(backup.ok, false, 'protected directory symlink hop must be refused');
  assert.equal(backup.backupId, null);
  assert.equal(backup.expectedHash, undefined, 'refused before hashing any bytes');
  assert.match(backup.error || '', /protected-auth/);
  assert.equal(fs.existsSync(path.join(realDir, 'backups')), false, 'no backup store was created');
});

test('saveConfig refuses to overwrite a config under a protected directory without a backup or conflict guard', { skip: IS_WIN }, async (t) => {
  const s = sandbox(t);
  const sshDir = path.join(s.root, '.ssh');
  fs.mkdirSync(sshDir, { recursive: true });
  const protectedCfg = path.join(sshDir, 'config.json');
  fs.writeFileSync(protectedCfg, '{"theme":"nord"}\n');
  const res = await saveConfig({ theme: 'dracula' }, { configDir: sshDir, replace: true });
  assert.equal(res.ok, false, 'protected config save must be refused rather than overwriting unguarded');
  assert.equal(fs.readFileSync(protectedCfg, 'utf8'), '{"theme":"nord"}\n');
});

test('a pinned sync or async backup rejects a directory swapped in for the pinned file without walking it', async (t) => {
  const s = sandbox(t);
  const { snapshotBeforeMutationSync } = await import('../../src/auto-backup.js');
  const swapped = path.join(s.homeDir, 'pinned-now-dir');
  fs.mkdirSync(swapped, { recursive: true });
  fs.writeFileSync(path.join(swapped, 'secret.txt'), 'never-walk\n');
  const syncRes = snapshotBeforeMutationSync('config', [swapped], { ...s.opts, expectedFileIds: { [swapped]: '1/2/3' } });
  assert.equal(syncRes.ok, false);
  assert.match(syncRes.error || '', /changed-identity/);
  const asyncRes = await snapshotBeforeMutation('config', [swapped], { ...s.opts, expectedFileIds: { [swapped]: '1/2/3' } });
  assert.equal(asyncRes.ok, false);
  assert.match(asyncRes.error || '', /changed-identity/);
  assert.equal(listBackupSnapshots(s.opts).snapshots.length, 0);
});

test('saveConfig allows a regular config under an ordinary directory named keys', async (t) => {
  const s = sandbox(t);
  const keysCfg = path.join(s.root, 'keys', '.config', 'harness-mgr');
  const res = await saveConfig({ theme: 'dracula' }, { configDir: keysCfg, replace: true });
  assert.equal(res.ok, true, res.error?.message);
  assert.equal(JSON.parse(fs.readFileSync(path.join(keysCfg, 'config.json'), 'utf8')).theme, 'dracula');
});

test('an unlocked backup store accepts a case-only path alias on case-insensitive volumes', (t) => {
  const s = sandbox(t);
  const file = path.join(s.homeDir, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"a":1}\n');
  const snap = createBackupSnapshot({ ...s.opts, targets: [file], trigger: 'auto:test' });
  assert.equal(snap.ok, true, snap.error);
  const upperStore = path.join(path.dirname(s.store), 'BACKUPS');
  const sameFs = (() => {
    try {
      const a = fs.lstatSync(s.store, { bigint: true });
      const b = fs.lstatSync(upperStore, { bigint: true });
      return a.dev === b.dev && a.ino === b.ino;
    } catch { return false; }
  })();
  if (!sameFs) return t.skip('case-sensitive filesystem');
  const listed = listBackupSnapshots({ ...s.opts, backupDir: upperStore });
  assert.equal(listed.ok, true, listed.error);
  assert.equal(listed.snapshots.length, 1);
});

// ── 3. verify never reopens a blob that the bounded read rejected ──────────────────────────

function storeWithSnapshot(t) {
  const s = sandbox(t);
  const file = path.join(s.homeDir, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"a":1}\n');
  const snap = createBackupSnapshot({ ...s.opts, targets: [file], trigger: 'auto:test' });
  assert.equal(snap.ok, true, snap.error);
  return { s, snap: snap.snapshot };
}

test('hm backup verify reports a FIFO blob as corrupt without blocking on it', { skip: IS_WIN }, (t) => {
  const { s, snap } = storeWithSnapshot(t);
  const blob = path.join(s.store, 'blobs', `${snap.entries[0].sha256}.gz`);
  fs.unlinkSync(blob);
  const mk = spawnSync('mkfifo', [blob]);
  if (mk.status !== 0) return t.skip('mkfifo is not available');
  const run = runHm(['backup', 'verify', '--json'], s);
  assert.equal(run.error, undefined, 'verify returned before the timeout');
  const report = JSON.parse(run.stdout);
  assert.equal(report.healthy, false);
  assert.equal(report.corruptBlobs.length, 1);
  assert.equal(report.corruptBlobs[0].transient, undefined, 'a FIFO is damage, not a read error');
});

test('verify reports a symlinked blob as corrupt and never follows it', { skip: IS_WIN }, (t) => {
  const { s, snap } = storeWithSnapshot(t);
  const blob = path.join(s.store, 'blobs', `${snap.entries[0].sha256}.gz`);
  const copy = path.join(s.root, 'copy.gz');
  fs.renameSync(blob, copy);
  fs.symlinkSync(copy, blob);
  const res = verifyBackupStore(s.opts);
  assert.equal(res.corruptBlobs.length, 1);
  assert.equal(res.corruptBlobs[0].transient, undefined);
});

// ── 4. A manifest from a newer schema stays active ─────────────────────────────────────────

test('verify --repair keeps a newer-schema manifest active, so prune stays blocked', (t) => {
  const { s, snap } = storeWithSnapshot(t);
  const manifest = path.join(s.store, 'snapshots', `${snap.id}.json`);
  const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  fs.writeFileSync(manifest, JSON.stringify({ ...parsed, schema: BACKUP_SCHEMA_VERSION + 1 }));
  const res = verifyBackupStore({ ...s.opts, repair: true });
  assert.equal(res.healthy, false);
  assert.equal(res.quarantined.length, 0, 'never quarantined');
  assert.equal(res.corruptManifests[0].transient, true);
  assert.equal(res.corruptManifests[0].unsupported, true);
  const cli = runHm(['backup', 'verify'], s);
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stderr, /written by a newer hm/);
  assert.doesNotMatch(cli.stderr, /fix their permissions/);
  assert.doesNotMatch(cli.stderr, /verify --repair/, 'do not suggest --repair for non-quarantinable manifests');
  assert.equal(JSON.parse(fs.readFileSync(manifest, 'utf8')).schema, BACKUP_SCHEMA_VERSION + 1, 'left in place');
  assert.equal(pruneBackupStore(s.opts).ok, false, 'GC stays blocked');

  fs.writeFileSync(manifest, JSON.stringify({ ...parsed, schema: 'x' }));
  const bad = verifyBackupStore({ ...s.opts, repair: true });
  assert.equal(bad.quarantined.length, 1, 'a malformed manifest is still quarantined');
});

test('verify --repair keeps a manifest too large to parse active', (t) => {
  const { s, snap } = storeWithSnapshot(t);
  const manifest = path.join(s.store, 'snapshots', `${snap.id}.json`);
  const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  fs.writeFileSync(manifest, JSON.stringify({ ...parsed, schema: BACKUP_SCHEMA_VERSION + 1, pad: 'x'.repeat(MAX_MANIFEST_BYTES) }));
  const res = verifyBackupStore({ ...s.opts, repair: true });
  assert.equal(res.healthy, false);
  assert.equal(res.quarantined.length, 0, 'never quarantined');
  assert.equal(res.corruptManifests[0].oversized, true);
  assert.equal(pruneBackupStore(s.opts).ok, false, 'GC stays blocked');
});

// ── 5. A foreign-owned log needs --force ───────────────────────────────────────────────────

test('hm log --clear refuses a log owned by another user unless --force', { skip: IS_WIN || IS_ROOT }, (t) => {
  const s = sandbox(t);
  const log = path.join(s.configDir, 'activity.jsonl');
  fs.writeFileSync(log, '{"a":1}\n', { mode: 0o600 });
  // The child sees a different uid, so the (single-link, regular) log reads as another user's file.
  const preload = path.join(s.root, 'foreign-uid.mjs');
  const uid = process.getuid();
  fs.writeFileSync(preload, `process.getuid = () => ${uid + 4242};\n`);
  const args = ['--import', preload];
  const refused = runHm(['log', '--clear', '--yes', '--json'], s, args);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stdout + refused.stderr, /owned by another user/);
  assert.equal(fs.existsSync(log), true, 'nothing was deleted');
  const forced = runHm(['log', '--clear', '--yes', '--force', '--json'], s, args);
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(JSON.parse(forced.stdout).backupId, null);
  assert.equal(fs.existsSync(log), false);
});

// ── 6, 7. Windows PATH fix: linked config directory, cancel after the final read ───────────

function pathAdapter(values, onRead = () => {}) {
  const calls = { reads: 0, writes: [] };
  return {
    calls,
    readUserPath: async () => {
      onRead(calls.reads);
      return values[Math.min(calls.reads++, values.length - 1)];
    },
    writeUserPath: async (value, kind) => (calls.writes.push({ value, kind }), { ok: true }),
  };
}
const dupPlan = () => ({ kind: 'path-hygiene', status: 'planned', ok: true, hygieneKind: 'duplicates' });
const isDir = () => ({ isDirectory: () => true });

test('Windows User PATH cleanup refuses a linked config directory before it stages the record', { skip: IS_ROOT && 'root-owned links count as system layout' }, async (t) => {
  const s = sandbox(t);
  const real = path.join(s.root, 'elsewhere');
  fs.mkdirSync(real);
  const linked = path.join(s.root, 'linked-cfg');
  fs.symlinkSync(real, linked, IS_WIN ? 'junction' : 'dir');
  const adapter = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }]);
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32', winUserPathAdapter: adapter, configDir: linked, backupDir: path.join(s.root, 'store'), statFn: isDir, env: {},
  });
  assert.equal(res.status, 'failed');
  assert.match(res.error, /symlinked|non-directory/i);
  assert.deepEqual(adapter.calls.writes, []);
  assert.deepEqual(fs.readdirSync(real), [], 'no record was staged through the link');
});

test('Windows User PATH cleanup refuses a config directory under a linked parent and creates nothing', { skip: IS_ROOT && 'root-owned links count as system layout' }, async (t) => {
  const s = sandbox(t);
  const real = path.join(s.root, 'elsewhere');
  fs.mkdirSync(real);
  const linkedParent = path.join(s.root, 'linked-parent');
  fs.symlinkSync(real, linkedParent, IS_WIN ? 'junction' : 'dir');
  const adapter = pathAdapter([{ value: 'C:\\a;C:\\a', kind: 'String' }]);
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32', winUserPathAdapter: adapter, configDir: path.join(linkedParent, 'cfg'), backupDir: path.join(s.root, 'store'), statFn: isDir, env: {},
  });
  assert.equal(res.status, 'failed');
  assert.match(res.error, /linked or non-directory/);
  assert.deepEqual(adapter.calls.writes, []);
  assert.deepEqual(fs.readdirSync(real), [], 'no directory was created through the link');
});

test('Windows User PATH cleanup stops on a cancel that lands during the final PATH read', async (t) => {
  const s = sandbox(t);
  const ctrl = new AbortController();
  const value = { value: 'C:\\a;C:\\a', kind: 'String' };
  const adapter = pathAdapter([value, value], (n) => n === 1 && ctrl.abort());
  const res = await applyDoctorFix(dupPlan(), {
    platform: 'win32', winUserPathAdapter: adapter, configDir: s.configDir, statFn: isDir, env: {}, signal: ctrl.signal,
  });
  assert.equal(adapter.calls.reads, 2, 'the final read ran');
  assert.equal(res.status, 'cancelled');
  assert.deepEqual(adapter.calls.writes, [], 'the registry is never written after a cancel');
});

// ── 8. A sync caller sees an async hold on the same store under another spelling ───────────

test('a sync backup does not wait on a store this process holds under another path spelling', async (t) => {
  const s = sandbox(t);
  fs.mkdirSync(s.store, { recursive: true });
  const aliasStore = path.join(s.configDir, 'BACKUPS'); // the same store on a case-insensitive filesystem
  if (!fs.existsSync(aliasStore)) return t.skip('the filesystem is case-sensitive');
  const file = path.join(s.homeDir, 'f.txt');
  fs.writeFileSync(file, 'x\n');
  let inner;
  const held = await tryWithBackupStoreLock({ ...s.opts, backupDir: s.store }, async () => {
    const started = Date.now();
    inner = createBackupSnapshot({ ...s.opts, backupDir: aliasStore, targets: [file], trigger: 'auto:test' });
    inner.elapsedMs = Date.now() - started;
    return { ok: true };
  });
  assert.equal(held.ok, true, held.error);
  assert.equal(inner.ok, false, 'the held lock is reported, not waited for');
  assert.ok(inner.elapsedMs < 5_000, `returned in ${inner.elapsedMs} ms, below the 10 s lock wait`);
});

// ── 9. An empty export plan stops before a second scan ─────────────────────────────────────

test('hm dotfiles export with nothing to export never runs the real export', async () => {
  const calls = [];
  const run = (dir, opts) => {
    calls.push(Boolean(opts.dryRun));
    return { ok: true, dryRun: Boolean(opts.dryRun), destDir: dir, exported: [], skipped: [], manifestPath: null };
  };
  const res = await exportWithBackup({ flags: new Set() }, '/tmp/export', false, run);
  assert.deepEqual(calls, [true], 'only the plan ran');
  assert.equal(res.ok, true);
  assert.equal(res.dryRun, false);
  assert.deepEqual(res.exported, []);
});

test('canonicalizeNonLinkPrefix resolves non-link prefixes and stops before any symlink or junction', async (t) => {
  const s = sandbox(t);
  const realDir = path.join(s.root, 'real-dir');
  fs.mkdirSync(realDir, { recursive: true });
  const linkDir = path.join(s.root, 'link-dir');
  fs.symlinkSync(realDir, linkDir, IS_WIN ? 'junction' : 'dir');
  const throughLink = path.join(linkDir, 'nested', 'file.txt');
  assert.equal(canonicalizeNonLinkPrefix(throughLink), throughLink);
  const upperReal = path.join(s.root, 'REAL-DIR');
  if (process.platform !== 'linux' && fs.existsSync(upperReal)) {
    assert.equal(
      canonicalizeNonLinkPrefix(path.join(upperReal, 'not-yet', 'file.txt')),
      path.join(realDir, 'not-yet', 'file.txt'),
      'case-insensitive real ancestor expands to stored casing while preserving missing suffix',
    );
  }
  await t.test('Windows 8.3 directory ancestor expands while preserving missing suffix', { skip: !IS_WIN }, (st) => {
    const longDir = path.join(s.root, 'long-directory-name-for-83-alias');
    fs.mkdirSync(longDir, { recursive: true });
    const script = `$ErrorActionPreference = 'Stop'
$fso = [Activator]::CreateInstance([Type]::GetTypeFromProgID('Scripting.FileSystemObject'))
'short=' + $fso.GetFolder($env:HM_LONG_DIR).ShortPath`;
    const shortDir = runTrustedPowerShell(script, { env: { HM_LONG_DIR: longDir } }).get('short') || '';
    if (!shortDir || shortDir === longDir || !fs.existsSync(shortDir)) {
      st.skip('volume does not provide a distinct 8.3 short name');
      return;
    }
    assert.equal(
      canonicalizeNonLinkPrefix(path.join(shortDir, 'not-yet', 'file.txt')),
      path.join(longDir, 'not-yet', 'file.txt'),
    );
  });
});

test('cli-matrix serializes log --clear, errors clear, and non-help backup cases', () => {
  assert.equal(isSerialMatrixCase({ command: 'log', category: 'options', args: ['log', '--clear', '--yes'] }), true);
  assert.equal(isSerialMatrixCase({ command: 'errors', category: 'options', args: ['errors', 'clear', '--yes'] }), true);
  assert.equal(isSerialMatrixCase({ command: 'backup', category: 'json', args: ['backup', 'list', '--json'] }), true);
  assert.equal(isSerialMatrixCase({ command: 'log', category: 'options', args: ['log', '--action', 'update'] }), false);
  assert.equal(isSerialMatrixCase({ command: 'errors', category: 'options', args: ['errors', '--json'] }), false);
  assert.equal(isSerialMatrixCase({ command: 'log', category: 'invalid', args: ['log', '--clear', '--limit', '5'] }), false);
  assert.equal(isSerialMatrixCase({ command: 'backup', category: 'help', args: ['backup', '--help'] }), false);
});

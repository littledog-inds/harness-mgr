import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { inspectRestorePath } from '../../src/backup-restore-path.js';
import { applyRestore } from '../../src/backup-restore-io.js';
import { gzipSync } from 'node:zlib';
import {
  MAX_FILE_BYTES,
  createBackupSnapshot, createBackupSnapshotAsync,
  diffBackupSnapshot, diffBackupSnapshotAsync,
  getBackupSnapshotAsync, listBackupSnapshotsAsync,
  restoreBackupSnapshot, restoreBackupSnapshotAsync,
} from '../../src/backup.js';
import { rmTemp } from '../helpers/rm-temp.js';

function fixture(t, { precedingFiles = [] } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-backup-558-')));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(homeDir);
  const backupDir = path.join(root, 'store');
  const opts = { homeDir, configDir: path.join(homeDir, 'config'), backupDir };
  const target = path.join(homeDir, 'preferences');
  fs.writeFileSync(target, 'saved', { mode: 0o600 });
  const firstTargets = precedingFiles.map(name => path.join(homeDir, name));
  for (const file of firstTargets) fs.writeFileSync(file, 'saved first', { mode: 0o600 });
  const created = createBackupSnapshot({ ...opts, targets: [...firstTargets, target] });
  assert.equal(created.ok, true, created.error);
  const { snapshot } = created;
  assert.deepEqual(snapshot.entries.map(entry => entry.path), [...firstTargets, target]);
  const blob = path.join(backupDir, 'blobs', `${snapshot.entries.at(-1).sha256}.gz`);
  const manifest = path.join(backupDir, 'snapshots', `${snapshot.id}.json`);
  return { opts, target, firstTargets, snapshot, blob, manifest };
}

for (const [label, create, diff, restore] of [
  ['sync', createBackupSnapshot, diffBackupSnapshot, restoreBackupSnapshot],
  ['async', createBackupSnapshotAsync, diffBackupSnapshotAsync, restoreBackupSnapshotAsync],
]) {
  test(`${label} diff and restore reject corrupt blobs before changing live files`, async t => {
    const { opts, target, firstTargets: [first], snapshot, blob, manifest } = fixture(t, {
      precedingFiles: ['first-preferences'],
    });
    fs.writeFileSync(first, 'keep first');
    fs.writeFileSync(target, 'keep live');
    for (const [content, expected] of [
      [null, /missing or unreadable/i],
      [Buffer.alloc(MAX_FILE_BYTES + 128 * 1024 + 1), /oversized/],
      [Buffer.from('invalid gzip'), /decompress/],
      [gzipSync('different'), /integrity mismatch/],
    ]) {
      if (content === null) fs.unlinkSync(blob);
      else fs.writeFileSync(blob, content, { mode: 0o600 });
      const report = await diff(snapshot.id, target, opts);
      assert.equal(report.ok, true);
      assert.equal(report.files[0].status, 'error');
      assert.match(report.files[0].error, expected);
      const result = await restore(snapshot.id, opts);
      assert.equal(result.code, 'ECORRUPT');
      assert.equal(result.corruptedPath, target);
      assert.match(result.error, expected);
      assert.equal(fs.readFileSync(first, 'utf8'), 'keep first');
      assert.equal(fs.readFileSync(target, 'utf8'), 'keep live');
      assert.deepEqual(fs.readdirSync(path.dirname(manifest)), [path.basename(manifest)]);
    }
  });

  test(`${label} diff tracks link changes and restore skips the link`, async t => {
    const { opts, target } = fixture(t);
    const link = path.join(opts.homeDir, 'profile-link');
    const first = path.join(opts.homeDir, 'first');
    const second = path.join(opts.homeDir, 'second');
    for (const dir of [first, second]) fs.mkdirSync(dir);
    // Directory junctions do not need symlink privileges on Windows.
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(first, link, type);
    const created = await create({ ...opts, targets: [link] });
    assert.equal(created.ok, true, created.error);
    assert.equal(created.snapshot.entries[0].kind, 'symlink');
    const id = created.snapshot.id;
    const check = async (status, description) => {
      const report = await diff(id, link, opts);
      assert.equal(report.files[0].status, status);
      assert.match(report.files[0].unifiedLines.at(-1), description);
    };
    await check('identical', /symlink -> .*first/);
    fs.unlinkSync(link);
    await check('missing', /missing/);
    fs.symlinkSync(second, link, type);
    await check('modified', /symlink -> .*second/);
    fs.unlinkSync(link);
    fs.mkdirSync(link);
    await check('modified', /directory/);
    fs.rmdirSync(link);
    fs.copyFileSync(target, link);
    await check('modified', /regular file/);
    const result = await restore(id, opts);
    assert.deepEqual(result.restored, []);
    assert.deepEqual(result.skipped, [{ path: link, reason: 'symlink-not-restored' }]);
    assert.equal(fs.readFileSync(link, 'utf8'), 'saved');
  });

  test(`${label} diff and restore reject missing snapshots and invalid selectors`, async t => {
    const { opts, target, manifest, snapshot } = fixture(t);
    for (const [selector, code] of [[' ', 'EINVAL'], ['absent', 'ENOENT']]) {
      assert.equal((await diff(snapshot.id, selector, opts)).code, code);
      assert.equal((await restore(snapshot.id, { ...opts, targetPath: selector })).code, code);
    }
    fs.unlinkSync(manifest);
    for (const backupDir of [opts.backupDir, path.join(opts.homeDir, 'missing-store')]) {
      assert.equal((await diff(snapshot.id, target, { ...opts, backupDir })).code, 'ENOENT');
      assert.equal((await restore(snapshot.id, { ...opts, backupDir })).code, 'ENOENT');
    }
    assert.equal(fs.existsSync(path.join(opts.homeDir, 'missing-store')), false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'saved');
  });

  test(`${label} restore rejects invalid manifests and duplicate destinations`, async t => {
    const { opts, target, snapshot, manifest } = fixture(t);
    fs.writeFileSync(target, 'keep live');
    for (const [raw, code, message] of [
      ['{', 'ECORRUPT', /invalid JSON/],
      [JSON.stringify({ ...snapshot, schema: 0 }), 'ECORRUPT', /unsupported or corrupt manifest/],
      [JSON.stringify({ ...snapshot, id: null }), 'ECORRUPT', /ID mismatch/],
      [JSON.stringify({ ...snapshot, entries: [null] }), 'ECORRUPT', /malformed manifest entry/],
      [JSON.stringify({ ...snapshot, entries: [...snapshot.entries, ...snapshot.entries] }), 'EAMBIGUOUS', /duplicate/],
    ]) {
      fs.writeFileSync(manifest, raw);
      const result = await restore(snapshot.id, opts);
      assert.equal(result.code, code);
      assert.match(result.error, message);
      assert.equal(fs.readFileSync(target, 'utf8'), 'keep live');
    }
  });

  test(`${label} restore preserves an existing directory at the destination`, async t => {
    const { opts, target, snapshot, manifest } = fixture(t);
    fs.unlinkSync(target);
    fs.mkdirSync(target);
    const directory = await restore(snapshot.id, opts);
    assert.equal(directory.code, 'EACCES');
    assert.equal(directory.path, target);
    assert.equal(fs.statSync(target).isDirectory(), true);
    assert.deepEqual(fs.readdirSync(path.dirname(manifest)), [path.basename(manifest)]);
  });

  test(`${label} restore preserves a live binary that cannot be backed up`, async t => {
    const { opts, target, snapshot, manifest } = fixture(t);
    const binary = Buffer.from([0, 1]);
    fs.writeFileSync(target, binary, { mode: 0o600 });
    const report = await diff(snapshot.id, target, opts);
    assert.equal(report.files[0].error, 'live-file-is-binary');
    const result = await restore(snapshot.id, opts);
    assert.equal(result.code, 'EPREBACKUP');
    assert.deepEqual(result.missingPaths, [target]);
    assert.equal(result.preRestoreSnapshotId, null);
    assert.deepEqual(fs.readFileSync(target), binary);
    assert.deepEqual(fs.readdirSync(path.dirname(manifest)), [path.basename(manifest)]);
  });

  test(`${label} snapshot rolls back new blobs and preserves existing history on failure`, async t => {
    const { opts, target, snapshot, blob, manifest } = fixture(t);
    const newFile = path.join(opts.homeDir, 'new-file');
    fs.writeFileSync(newFile, 'different content', { mode: 0o600 });
    const missing = path.join(opts.homeDir, 'absent');
    const originalBlob = fs.readFileSync(blob);
    for (const [options, code] of [
      [{ maxManifestBytes: 1 }, 'EMANIFESTSIZE'],
      [{ requiredPaths: [missing] }, 'EPREBACKUP'],
      [{ requireComplete: true }, 'EPREBACKUP'],
      [{ maxStoreBytes: originalBlob.length }, 'ESTORECAP'],
    ]) {
      const result = await create({ ...opts, targets: [target, newFile, missing], ...options });
      assert.equal(result.code, code);
      assert.deepEqual(fs.readdirSync(path.dirname(blob)), [path.basename(blob)]);
      assert.deepEqual(fs.readFileSync(blob), originalBlob);
      assert.deepEqual(fs.readdirSync(path.dirname(manifest)), [path.basename(manifest)]);
      assert.deepEqual(JSON.parse(fs.readFileSync(manifest, 'utf8')), snapshot);
    }
  });

  test(`${label} retention preserves blobs when it cannot remove an older manifest`, async t => {
    const { opts, target, snapshot, manifest, blob } = fixture(t);
    const operations = label === 'sync' ? fs : fs.promises;
    const method = label === 'sync' ? 'unlinkSync' : 'unlink';
    const unlink = operations[method];
    t.mock.method(operations, method, file => {
      if (file === manifest) throw Object.assign(new Error('busy manifest'), { code: 'EBUSY' });
      return unlink(file);
    });
    fs.writeFileSync(target, 'new revision');
    const result = await create({ ...opts, targets: [target], includeManual: true, maxSnapshots: 1 });
    assert.equal(result.ok, true);
    assert.match(result.retentionWarning, /Failed to delete 1 snapshot/);
    assert.deepEqual(result.pruned.unlinkErrors, [{ id: snapshot.id, path: manifest, error: 'busy manifest' }]);
    assert.equal(result.pruned.remainingSnapshots, 2);
    assert.equal(result.pruned.removedBlobs, 0);
    assert.equal(fs.existsSync(blob), true);
    assert.equal((await diff(snapshot.id, target, opts)).files[0].status, 'modified');
  });

  test(`${label} retention skips garbage collection when a manifest is unreadable`, async t => {
    const { opts, target, manifest, blob } = fixture(t);
    fs.writeFileSync(manifest, '{');
    fs.writeFileSync(target, 'new revision');
    const result = await create({ ...opts, targets: [target] });
    assert.equal(result.ok, true);
    assert.equal(result.pruned.code, 'ESCANINCOMPLETE');
    assert.equal(result.pruned.gcSkipped, true);
    assert.equal(result.pruned.removedBlobs, 0);
    assert.match(result.retentionWarning, /could not be read cleanly/);
    assert.equal(fs.existsSync(blob), true);
    assert.equal(fs.readFileSync(manifest, 'utf8'), '{');
    assert.equal((await diff(result.snapshot.id, target, opts)).files[0].status, 'identical');
  });

  test(`${label} restore reports the rollback snapshot when it cannot replace a live file`, async t => {
    const { opts, target, snapshot } = fixture(t);
    fs.writeFileSync(target, 'keep live');
    const observe = (to) => {
      if (path.dirname(to) === path.join(opts.backupDir, 'snapshots')) fs.writeFileSync(target, 'concurrent edit');
    };
    if (label === 'sync') {
      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (from, to) => { rename(from, to); observe(to); });
    } else {
      const rename = fs.promises.rename;
      t.mock.method(fs.promises, 'rename', async (from, to) => { await rename(from, to); observe(to); });
    }
    const failed = await restore(snapshot.id, opts);
    assert.equal(failed.code, 'ECONFLICT');
    assert.equal(failed.failedPath, target);
    assert.deepEqual(failed.restored, []);
    assert.equal(fs.readFileSync(target, 'utf8'), 'concurrent edit');
    assert.deepEqual(fs.readdirSync(opts.homeDir), [path.basename(target)]);
    const rollback = await diff(failed.preRestoreSnapshotId, target, opts);
    assert.equal(rollback.files[0].status, 'modified');
    assert.ok(rollback.files[0].diff.ops.some(op => op.type === 'delete' && op.text === 'keep live'));
  });
}

test('cancelled backup operations preserve the existing snapshot and live file', async t => {
  const { opts, target, snapshot, manifest } = fixture(t);
  const signal = AbortSignal.abort();
  const cancelled = { ...opts, signal };
  fs.writeFileSync(target, 'keep live');
  for (const result of [
    await createBackupSnapshotAsync({ ...cancelled, targets: [target] }),
    await listBackupSnapshotsAsync(cancelled),
    await getBackupSnapshotAsync(snapshot.id, cancelled),
    await diffBackupSnapshotAsync(snapshot.id, target, cancelled),
    await restoreBackupSnapshotAsync(snapshot.id, cancelled),
  ]) assert.equal(result.code, 'EABORTED');
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep live');
  assert.deepEqual(fs.readdirSync(path.dirname(manifest)), [path.basename(manifest)]);
});

test('restore rechecks live bytes after staging the replacement', t => {
  const { opts, target, snapshot } = fixture(t);
  const bytes = Buffer.from('concurrent edit');
  const entry = snapshot.entries[0];
  const request = { ...inspectRestorePath(opts.homeDir, target), limit: MAX_FILE_BYTES,
    expectedHash: entry.sha256, sha256: createHash('sha256').update(bytes).digest('hex'), mode: 0o600 };
  const cwd = process.cwd();
  const open = fs.openSync;
  process.chdir(request.anchor.path);
  try {
    t.mock.method(fs, 'openSync', (name, ...args) => {
      const fd = open(name, ...args);
      if (path.basename(name).startsWith('.hm-tmp.')) fs.writeFileSync(target, 'live edit');
      return fd;
    });
    assert.throws(() => applyRestore(request, bytes), { code: 'ECONFLICT' });
    assert.equal(fs.readFileSync(target, 'utf8'), 'live edit');
    assert.deepEqual(fs.readdirSync(opts.homeDir), [path.basename(target)]);
  } finally {
    process.chdir(cwd);
  }
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createBackupSnapshot, getBackupSnapshot, restoreBackupSnapshot, restoreBackupSnapshotAsync,
} from '../../src/backup.js';
import { inspectRestorePath } from '../../src/backup-restore-path.js';
import { applyRestore } from '../../src/backup-restore-io.js';
import { runRestoreWorker } from '../../src/backup-restore-worker.js';
import { rmTemp } from '../helpers/rm-temp.js';

const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

function fixture(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-restore-')));
  t.after(() => rmTemp(base));
  const homeDir = path.join(base, 'home');
  const copy = path.join(homeDir, '.claude', 'skills', 'example');
  const canonical = path.join(homeDir, '.agents', 'skills', 'example');
  for (const dir of [copy, canonical]) fs.mkdirSync(dir, { recursive: true });
  const opts = { homeDir, configDir: path.join(base, 'config'), backupDir: path.join(base, 'store') };
  return { base, opts, copy, canonical };
}

function snapshot(opts, targets) {
  const result = createBackupSnapshot({ ...opts, targets });
  assert.equal(result.ok, true, result.error);
  assert.ok(result.snapshot.entries.length);
  return result.snapshot;
}

function cliRestore(id, opts, human = false) {
  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const args = [bin, 'backup', 'restore', id, opts.dryRun ? '--dry-run' : '--yes'];
  if (!human) args.push('--json');
  const result = spawnSync(process.execPath, args, {
    shell: false, encoding: 'utf8', timeout: 20_000,
    env: {
      ...process.env, HOME: opts.homeDir, USERPROFILE: opts.homeDir,
      HM_CONFIG_DIR: opts.configDir, HM_BACKUP_DIR: opts.backupDir,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return human ? result.stdout : JSON.parse(result.stdout);
}

for (const [label, restore] of [
  ['sync', restoreBackupSnapshot], ['async', restoreBackupSnapshotAsync], ['CLI', cliRestore],
]) {
  test(`#708 seed 300 (${label}): restore the older skill after deduplication`, async t => {
    const { opts, copy, canonical } = fixture(t);
    const skill = 'SKILL.md';
    const guide = path.join('references', 'guide.md');
    const canonicalOnly = 'new.md';
    fs.mkdirSync(path.join(copy, 'references'));
    fs.writeFileSync(path.join(copy, skill), '4.7.5', { mode: 0o600 });
    fs.writeFileSync(path.join(copy, guide), 'older guide', { mode: 0o600 });
    fs.writeFileSync(path.join(canonical, skill), '4.7.6');
    fs.writeFileSync(path.join(canonical, canonicalOnly), 'newer guide');
    const saved = snapshot(opts, [copy, canonical]);
    fs.rmSync(copy, { recursive: true });
    fs.symlinkSync(canonical, copy, directoryLink);
    const before = fs.statSync(path.join(canonical, skill), { bigint: true });

    const preview = await restore(saved.id, { ...opts, dryRun: true });
    assert.equal(preview.ok, true, preview.error);
    assert.equal(preview.preRestoreSnapshotId, null);
    assert.deepEqual([...new Set(preview.restored.map(e => e.detachLink).filter(Boolean))], [copy]);
    assert.ok(fs.lstatSync(copy).isSymbolicLink());
    if (label === 'CLI') {
      const human = cliRestore(saved.id, { ...opts, dryRun: true }, true);
      assert.ok(human.includes('[detach link] ' + copy));
    }
    const result = await restore(saved.id, opts);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.restored.length, 4);
    assert.ok(fs.lstatSync(copy).isDirectory());
    assert.equal(fs.readFileSync(path.join(copy, skill), 'utf8'), '4.7.5');
    assert.equal(fs.readFileSync(path.join(copy, guide), 'utf8'), 'older guide');
    assert.equal(fs.existsSync(path.join(copy, canonicalOnly)), false);
    assert.deepEqual(fs.readdirSync(canonical).sort(), [skill, canonicalOnly].sort());
    assert.equal(fs.readFileSync(path.join(canonical, skill), 'utf8'), '4.7.6');
    assert.equal(fs.readFileSync(path.join(canonical, canonicalOnly), 'utf8'), 'newer guide');
    const after = fs.statSync(path.join(canonical, skill), { bigint: true });
    assert.deepEqual([after.ino, after.mtimeNs, after.mode], [before.ino, before.mtimeNs, before.mode]);
    const rollback = getBackupSnapshot(result.preRestoreSnapshotId, opts);
    assert.deepEqual(rollback.snapshot.entries.filter(e => e.kind === 'symlink').map(e => e.path), [copy]);
    assert.deepEqual(rollback.snapshot.entries.filter(e => e.kind === 'file').map(e => e.path).sort(),
      [path.join(canonical, skill), path.join(canonical, canonicalOnly)].sort());
    // Never hide the restored directory or any user edits during recovery.
    const blocked = await restoreBackupSnapshotAsync(result.preRestoreSnapshotId, opts);
    assert.equal(blocked.code, 'ECONFLICT');
    fs.renameSync(copy, path.join(opts.homeDir, 'saved-copy'));
    const recovered = await restore(result.preRestoreSnapshotId, opts);
    assert.equal(recovered.ok, true, recovered.error);
    assert.ok(fs.lstatSync(copy).isSymbolicLink());
    assert.equal(fs.realpathSync(copy), fs.realpathSync(canonical));
  });
}

for (const [label, restore] of [['sync', restoreBackupSnapshot], ['async', restoreBackupSnapshotAsync]]) {
  test(`#708 ${label}: replace a leaf junction or symlink, including a dangling link`, async t => {
    const { opts, base, copy } = fixture(t);
    const file = path.join(copy, 'SKILL.md');
    fs.writeFileSync(file, 'snapshot', { mode: 0o600 });
    const { id } = snapshot(opts, [file]);
    const outside = path.join(base, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'sentinel'), 'preserve');
    const missing = path.join(base, 'missing');
    for (const target of [outside, missing]) {
      if (target === missing) fs.mkdirSync(missing);
      fs.unlinkSync(file);
      fs.symlinkSync(target, file, directoryLink);
      if (target === missing) fs.rmdirSync(missing);
      const raw = fs.readlinkSync(file);
      const result = await restore(id, opts);
      assert.equal(result.ok, true, result.error);
      assert.equal(result.restored[0].action, 'overwrite');
      const recovery = getBackupSnapshot(result.preRestoreSnapshotId, opts);
      assert.deepEqual(recovery.snapshot.entries.map(e => [e.kind, e.symlinkTarget]), [['symlink', raw]]);
      assert.equal(fs.readFileSync(file, 'utf8'), 'snapshot');
      assert.equal(fs.readFileSync(path.join(outside, 'sentinel'), 'utf8'), 'preserve');
      assert.ok(fs.lstatSync(file).isFile());
      assert.equal(fs.existsSync(path.join(base, 'missing')), false);
      if (target === missing) {
        fs.unlinkSync(file);
        const recovered = await restore(result.preRestoreSnapshotId, opts);
        assert.equal(recovered.ok, true, recovered.error);
        assert.ok(fs.lstatSync(file).isSymbolicLink());
        assert.equal(fs.readlinkSync(file), raw);
      }
    }
  });

  test(`#708 ${label}: corrupt snapshot leaves an ancestor link intact`, async t => {
    const { opts, copy, canonical } = fixture(t);
    const file = path.join(copy, 'SKILL.md');
    fs.writeFileSync(file, 'snapshot');
    const saved = snapshot(opts, [file]);
    fs.rmSync(copy, { recursive: true });
    fs.symlinkSync(canonical, copy, directoryLink);
    fs.unlinkSync(path.join(opts.backupDir, 'blobs', saved.entries[0].sha256 + '.gz'));
    const result = await restore(saved.id, opts);
    assert.equal(result.code, 'ECORRUPT');
    assert.ok(fs.lstatSync(copy).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(canonical), []);
  });
}

test('#708 preparation refuses an ancestor link that appeared after preflight', t => {
  const { opts, copy, canonical } = fixture(t);
  const file = path.join(copy, 'nested', 'SKILL.md');
  const item = { root: opts.homeDir, path: file, ...inspectRestorePath(opts.homeDir, file) };
  fs.rmdirSync(copy);
  fs.symlinkSync(canonical, copy, directoryLink);
  assert.throws(() => runRestoreWorker(item, Buffer.from("snapshot")), { code: 'ECONFLICT' });
  assert.ok(fs.lstatSync(copy).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(canonical), []);
});

test('#708 targeted restore keeps the configured home alias and detaches an outside ancestor', async t => {
  const { base, opts, copy } = fixture(t);
  const homeAlias = path.join(base, 'alias');
  fs.symlinkSync(opts.homeDir, homeAlias, directoryLink);
  const aliasOpts = { ...opts, homeDir: homeAlias };
  const aliasCopy = path.join(homeAlias, path.relative(opts.homeDir, copy));
  const target = path.join(aliasCopy, 'SKILL.md');
  const other = path.join(aliasCopy, 'other.md');
  fs.writeFileSync(target, 'older');
  fs.writeFileSync(other, 'unselected');
  const saved = snapshot(aliasOpts, [target, other]);
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'SKILL.md'), 'newer');
  fs.rmSync(copy, { recursive: true });
  fs.symlinkSync(outside, copy, directoryLink);
  const result = await restoreBackupSnapshotAsync(saved.id, { ...aliasOpts, targetPath: target });
  assert.equal(result.ok, true, result.error);
  assert.ok(fs.lstatSync(homeAlias).isSymbolicLink());
  assert.ok(fs.lstatSync(copy).isDirectory());
  assert.deepEqual(fs.readdirSync(copy), ['SKILL.md']);
  assert.equal(fs.readFileSync(target, 'utf8'), 'older');
  assert.equal(fs.readFileSync(path.join(outside, 'SKILL.md'), 'utf8'), 'newer');
});

test('#708 a failed leaf publication puts the original link back', t => {
  const { opts, copy, canonical } = fixture(t);
  const file = path.join(copy, 'SKILL.md');
  fs.symlinkSync(canonical, file, directoryLink);
  const request = { ...inspectRestorePath(opts.homeDir, file), mode: 0o600 };
  const savedCwd = process.cwd();
  process.chdir(request.anchor.path);
  try {
    t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); });
    assert.throws(() => applyRestore(request, Buffer.from('snapshot')), { code: 'ENOTSUP' });
    assert.ok(fs.lstatSync(file).isSymbolicLink());
    assert.equal(fs.realpathSync(file), canonical);
    assert.deepEqual(fs.readdirSync(copy), ['SKILL.md']);
  } finally {
    process.chdir(savedCwd);
  }
});

test('#657 a writer that replaced the link keeps its file at the destination', t => {
  const { opts, copy, canonical } = fixture(t);
  const file = path.join(copy, 'SKILL.md');
  fs.symlinkSync(canonical, file, directoryLink);
  const request = { ...inspectRestorePath(opts.homeDir, file), mode: 0o600 };
  const savedCwd = process.cwd();
  process.chdir(request.anchor.path);
  try {
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(to) === 'original') {
        fs.unlinkSync(from);
        fs.writeFileSync(from, 'writer');
      }
      return rename(from, to);
    });
    assert.throws(() => applyRestore(request, Buffer.from('snapshot')), { code: 'ECONFLICT' });
    assert.equal(fs.readFileSync(file, 'utf8'), 'writer');
    assert.ok(fs.lstatSync(file).isFile());
    assert.deepEqual(fs.readdirSync(copy).filter(name => !name.startsWith('.hm-write')), ['SKILL.md']);
  } finally {
    process.chdir(savedCwd);
  }
});

test('#708 detachment checks the parent identity as well as the link', t => {
  const { opts, base, copy, canonical } = fixture(t);
  const link = path.join(copy, 'link');
  fs.symlinkSync(canonical, link, directoryLink);
  const item = { root: opts.homeDir, path: link, ...inspectRestorePath(opts.homeDir, link) };
  const moved = path.join(base, 'moved');
  fs.renameSync(copy, moved);
  fs.mkdirSync(copy);
  fs.renameSync(path.join(moved, 'link'), link);
  assert.throws(() => runRestoreWorker(item, Buffer.from("snapshot")), { code: 'ECONFLICT' });
  assert.ok(fs.lstatSync(link).isSymbolicLink());
});

test('#708 two spellings of one directory link detach it once', t => {
  const { opts, base, copy, canonical } = fixture(t);
  const alias = path.join(base, 'alias');
  fs.symlinkSync(opts.homeDir, alias, directoryLink);
  const aliased = { ...opts, homeDir: alias };
  const first = path.join(copy, 'first');
  const second = path.join(alias, path.relative(opts.homeDir, copy), 'second');
  fs.writeFileSync(first, 'first');
  fs.writeFileSync(second, 'second');
  const saved = snapshot(aliased, [first, second]);
  fs.rmSync(copy, { recursive: true });
  fs.symlinkSync(canonical, copy, directoryLink);
  const result = restoreBackupSnapshot(saved.id, aliased);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(fs.readdirSync(copy).sort(), ['first', 'second']);
  assert.deepEqual(fs.readdirSync(canonical), []);
  const rollback = getBackupSnapshot(result.preRestoreSnapshotId, aliased);
  assert.equal(rollback.snapshot.entries.length, 1);
});

test('#708 refuse to detach a link on the path to the backup store through a home alias', t => {
  const { opts, base, copy, canonical } = fixture(t);
  const alias = path.join(base, 'alias');
  fs.symlinkSync(opts.homeDir, alias, directoryLink);
  const backupDir = path.join(alias, path.relative(opts.homeDir, copy), 'state', 'backups');
  const aliased = { ...opts, homeDir: alias, backupDir };
  const file = path.join(copy, 'SKILL.md');
  fs.writeFileSync(file, 'old');
  const saved = snapshot(aliased, [file]);
  fs.renameSync(path.join(copy, 'state'), path.join(canonical, 'state'));
  fs.rmSync(copy, { recursive: true });
  fs.symlinkSync(canonical, copy, directoryLink);
  const result = restoreBackupSnapshot(saved.id, aliased);
  assert.equal(result.code, 'EACCES');
  assert.ok(fs.lstatSync(copy).isSymbolicLink());
  assert.match(result.error, /ancestor of the backup store/);
  assert.ok(getBackupSnapshot(saved.id, aliased).ok);
});

test('#708 unrepresentable link text leaves the original link intact', {
  skip: process.platform === 'win32',
}, t => {
  const { opts, copy } = fixture(t);
  const file = path.join(copy, 'SKILL.md');
  fs.writeFileSync(file, 'old');
  const saved = snapshot(opts, [file]);
  fs.unlinkSync(file);
  const raw = Buffer.from([0xff]);
  fs.symlinkSync(raw, file);
  assert.equal(restoreBackupSnapshot(saved.id, opts).code, 'ENOTSUP');
  assert.deepEqual(fs.readlinkSync(file, { encoding: 'buffer' }), raw);
});

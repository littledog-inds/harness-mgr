import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPreMutationBackupAsync, publishDoctorCreation, diffBackupSnapshot, diffBackupSnapshotAsync, restoreBackupSnapshot, restoreBackupSnapshotAsync } from '../../src/backup.js';
import { createdFileId } from '../../src/backup-created-file.js';
import { applyDoctorFix, planDoctorFix } from '../../src/doctor-fixers.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { rmTemp } from '../helpers/rm-temp.js';

function fixture(t) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-created-')));
  t.after(() => rmTemp(homeDir));
  const cwd = path.join(homeDir, 'project');
  fs.mkdirSync(cwd);
  return { cwd, homeDir, configDir: path.join(homeDir, 'config') };
}

async function publish(id, file, hash, content, opts) {
  const result = await publishDoctorCreation(id, file, hash, () => {
    fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 });
    return createdFileId(fs.statSync(file));
  }, opts);
  assert.ok(result.ok, result.error);
}

test('an atomic create preserves a destination that appeared during the write', (t) => {
  const { cwd } = fixture(t);
  const file = path.join(cwd, 'AGENTS.md');
  assert.throws(() => writeFileAtomic(file, 'generated', {
    publishStaged: (temp) => fs.linkSync(temp, file), beforePublish: () => fs.writeFileSync(file, 'local changes'),
  }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'local changes');
  assert.deepEqual(fs.readdirSync(cwd), ['AGENTS.md']);
});

for (const restore of [restoreBackupSnapshot, restoreBackupSnapshotAsync]) {
  test(restore.name + ' refuses to remove changed data or follow a redirected creation path', async (t) => {
    const opts = fixture(t);
    const file = path.join(opts.cwd, 'AGENTS.md');
    const content = 'Use the project config.\n';
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    const backup = await createPreMutationBackupAsync('doctor-fix-project-instruction-missing', [file], {
      ...opts, expectedCreation: { path: file, hash },
    });
    assert.equal(backup.ok, true, backup.error);
    assert.equal(backup.snapshot.entries[0].kind, 'absent');
    const id = backup.snapshot.id;
    await publish(id, file, hash, content, opts);
    fs.writeFileSync(file, 'local changes');
    assert.equal((await restore(id, opts)).code, 'ECONFLICT');
    assert.equal(fs.readFileSync(file, 'utf8'), 'local changes');

    const other = path.join(opts.homeDir, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'AGENTS.md'), content);
    fs.renameSync(opts.cwd, path.join(opts.homeDir, 'original'));
    fs.symlinkSync(other, opts.cwd, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal((await restore(id, opts)).code, 'ECONFLICT');
    assert.equal(fs.readFileSync(file, 'utf8'), content);
    for (const diff of [diffBackupSnapshot, diffBackupSnapshotAsync]) {
      const result = await diff(id, file, opts);
      assert.equal(result.files[0].status, 'error');
      assert.match(result.files[0].error, /parent/i);
    }
  });
}

for (const concurrentCreate of [false, true]) {
  test('restore captures a changed file before unlink (new occupant: ' + concurrentCreate + ')', async (t) => {
    const opts = fixture(t);
    const file = path.join(opts.cwd, 'AGENTS.md');
    const content = 'Original generated content';
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    const snap = await createPreMutationBackupAsync('doctor-fix-project-instruction-missing', [file], {
      ...opts, expectedCreation: { path: file, hash },
    });
    await publish(snap.snapshot.id, file, hash, content, opts);
    let held;
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (from !== file) return rename(from, to);
      held = to;
      fs.writeFileSync(from, 'concurrent edit');
      rename(from, to);
      if (concurrentCreate) fs.writeFileSync(from, 'another edit');
    });
    const result = restoreBackupSnapshot(snap.snapshot.id, opts);
    assert.equal(result.code, 'ECONFLICT');
    assert.equal(fs.readFileSync(file, 'utf8'), concurrentCreate ? 'another edit' : 'concurrent edit');
    if (concurrentCreate) {
      assert.equal(fs.readFileSync(held, 'utf8'), 'concurrent edit');
      assert.ok(result.error.includes(path.basename(path.dirname(held))));
    } else {
      assert.deepEqual(fs.readdirSync(opts.cwd), ['AGENTS.md']);
    }
  });
}

test('restore leaves a replacement directory and its contents at the original path', async (t) => {
  const opts = fixture(t);
  const file = path.join(opts.cwd, 'AGENTS.md');
  const content = 'Generated instructions';
  const hash = crypto.createHash('sha256').update(content).digest('hex');
  const snapshot = await createPreMutationBackupAsync('doctor-fix-project-instruction-missing', [file], {
    ...opts, expectedCreation: { path: file, hash },
  });
  await publish(snapshot.snapshot.id, file, hash, content, opts);
  const rename = fs.renameSync;
  let replaced = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === file) {
      const reserved = fs.lstatSync(to);
      assert.ok(reserved.isFile());
      if (process.platform !== 'win32') assert.equal(reserved.mode & 0o777, 0o600);
      fs.unlinkSync(file);
      fs.mkdirSync(file);
      fs.writeFileSync(path.join(file, 'owned.txt'), 'Keep this file.');
      replaced = true;
    }
    return rename(from, to);
  });
  const result = restoreBackupSnapshot(snapshot.snapshot.id, opts);
  assert.ok(replaced);
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(path.join(file, 'owned.txt'), 'utf8'), 'Keep this file.');
  assert.deepEqual(fs.readdirSync(opts.cwd), ['AGENTS.md']);
});

test('a pending creation receipt cannot remove identical bytes from another writer', async (t) => {
  const opts = fixture(t);
  const file = path.join(opts.cwd, 'AGENTS.md');
  const hash = crypto.createHash('sha256').update('same bytes').digest('hex');
  const backup = await createPreMutationBackupAsync('doctor-fix-project-instruction-missing', [file], {
    ...opts, expectedCreation: { path: file, hash },
  });
  fs.writeFileSync(file, 'same bytes');
  const id = backup.snapshot.id;
  await assert.rejects(() => publishDoctorCreation(id, file, hash, () => {
    fs.writeFileSync(file, 'same bytes', { flag: 'wx' });
  }, opts), { code: 'EEXIST' });
  assert.equal(restoreBackupSnapshot(id, opts).code, 'EPENDING');
  assert.equal(fs.readFileSync(file, 'utf8'), 'same bytes');
});

test('a Doctor rewrite preserves the editor save that arrives during publication', async (t) => {
  const opts = fixture(t);
  const file = path.join(opts.cwd, '.mcp.json');
  fs.writeFileSync(file, '{"mcpServers":{},}');
  const plan = await planDoctorFix({ kind: 'config-syntax', path: file, configResult: {
    filePath: file, format: 'json', trailingComma: true, scope: 'project', harness: 'claude',
  } }, opts);
  assert.equal(plan.status, 'planned');
  const link = fs.linkSync;
  let edited = false;
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (path.basename(to) === 'staged') {
      fs.writeFileSync(file + '.editor', '{"edited": true}');
      fs.renameSync(file + '.editor', file);
      edited = true;
    }
  });
  const result = await applyDoctorFix(plan, opts);
  assert.ok(edited);
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"edited": true}');
});

test('a filesystem without hard links keeps the config in place throughout the edit', async (t) => {
  const opts = fixture(t);
  const file = path.join(opts.cwd, '.mcp.json');
  const original = '{"mcpServers":{},}';
  fs.writeFileSync(file, original);
  const plan = await planDoctorFix({ kind: 'config-syntax', path: file, configResult: {
    filePath: file, format: 'json', trailingComma: true, scope: 'project', harness: 'claude',
  } }, opts);
  assert.equal(plan.status, 'planned');
  const link = fs.linkSync;
  let refused = false;
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (!from.startsWith(opts.cwd + path.sep)) return link(from, to);
    refused = true;
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    throw Object.assign(new Error('Hard links unavailable'), { code: 'ENOTSUP' });
  });
  const result = await applyDoctorFix(plan, opts);
  assert.ok(refused);
  assert.equal(result.status, 'failed');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(opts.cwd), ['.mcp.json']);
});

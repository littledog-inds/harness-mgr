import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readFileHash, writeFileAtomic } from '../src/fs-safe.js';
import { rmTemp } from './helpers/rm-temp.js';

function target(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-write-'));
  t.after(() => rmTemp(dir));
  return path.join(dir, 'state.json');
}

test('two writers cannot both commit from the same original bytes', t => {
  const file = target(t);
  const initial = '{"value":0}\n';
  fs.writeFileSync(file, initial, { mode: 0o600 });
  const expectedHash = readFileHash(file);
  const module = new URL('../src/fs-safe.js', import.meta.url);
  let attempted = false;
  const fsOps = {
    ...fs,
    renameSync(from, to) {
      // The first writer has finished its hash check. The second writer must not
      // report success for an update which the first rename will discard.
      const program = `
        import { writeFileAtomic } from ${JSON.stringify(module.href)};
        try {
          writeFileAtomic(process.argv[1], '{"value":2}', { expectedHash: process.argv[2] });
        } catch (err) {
          if (err.code !== 'ECONFLICT') throw err;
          process.stdout.write(err.code);
        }
      `;
      const contender = spawnSync(process.execPath, ['--input-type=module', '-e', program, file, expectedHash], {
        shell: false, encoding: 'utf8', timeout: 20_000,
      });
      assert.equal(contender.status, 0, contender.stderr);
      assert.equal(contender.stdout, 'ECONFLICT');
      attempted = true;
      fs.renameSync(from, to);
    },
  };
  writeFileAtomic(file, '{"value":1}', { expectedHash, fsOps });
  assert.equal(attempted, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { value: 1 });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('a Windows sharing violation rechecks the original bytes before retry', t => {
  const file = target(t);
  const original = Buffer.from([0xff, 0x0a]);
  const competing = Buffer.from([0xfe, 0x0a]); // Same length and same lenient UTF-8 text.
  fs.writeFileSync(file, original, { mode: 0o600 });
  const expectedHash = readFileHash(file);
  let attempts = 0;
  const fsOps = {
    ...fs,
    renameSync(from, to) {
      if (++attempts > 1) return fs.renameSync(from, to);
      fs.writeFileSync(file, competing);
      throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' });
    },
  };
  assert.throws(() => writeFileAtomic(file, 'ours', { expectedHash, fsOps, platform: 'win32', retryDelaysMs: [0] }),
    { code: 'ECONFLICT' });
  assert.equal(attempts, 1);
  assert.deepEqual(fs.readFileSync(file), competing);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('an external editor can replace the file while a guarded write stages its bytes', t => {
  const file = target(t);
  fs.writeFileSync(file, '{"value":0}', { mode: 0o600 });
  const expectedHash = readFileHash(file);
  const fsOps = {
    ...fs,
    fsyncSync(fd) {
      fs.fsyncSync(fd);
      const editor = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs';
        const file = process.argv[1];
        fs.writeFileSync(file + '.edit', '{"value":2}', { mode: 0o600, flag: 'wx' });
        fs.renameSync(file + '.edit', file);
      `, file], { shell: false, encoding: 'utf8', timeout: 20_000 });
      assert.equal(editor.status, 0, editor.stderr);
    },
  };
  assert.throws(() => writeFileAtomic(file, '{"value":1}', { expectedHash, fsOps }), { code: 'ECONFLICT' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"value":2}');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
});

test('a planned update cannot recreate a deleted file or replace a directory', t => {
  const file = target(t);
  fs.writeFileSync(file, '', { mode: 0o600 });
  const expectedHash = readFileHash(file);
  fs.unlinkSync(file);
  assert.throws(() => writeFileAtomic(file, 'ours', { expectedHash }), { code: 'ECONFLICT' });
  assert.equal(fs.existsSync(file), false);
  fs.mkdirSync(file);
  assert.throws(() => writeFileAtomic(file, 'ours', { expectedHash }), { code: 'ECONFLICT' });
  assert.deepEqual(fs.readdirSync(file), []);
});

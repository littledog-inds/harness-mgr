import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readFileHash, writeFileAtomic } from '../../src/fs-safe.js';
import { rmTemp } from '../helpers/rm-temp.js';

function target(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-write-'));
  t.after(() => rmTemp(dir));
  return path.join(dir, 'state.json');
}

test('hashing rejects a special file before open', t => {
  const file = target(t);
  let attempted = false;
  const fsOps = {
    ...fs,
    lstatSync: () => ({ isFile: () => false }),
    openSync() { attempted = true; },
  };
  assert.throws(() => readFileHash(file, fsOps), { code: 'ECONFLICT' });
  assert.equal(attempted, false);
});

test('hashing reports a conflict if the path disappears after open', t => {
  const file = target(t);
  assert.equal(readFileHash(file), null);
  fs.writeFileSync(file, 'original');
  let opened;
  let closed;
  const fsOps = {
    ...fs,
    openSync(...args) {
      opened = fs.openSync(...args);
      return opened;
    },
    lstatSync(...args) {
      if (opened === undefined) return fs.lstatSync(...args);
      throw Object.assign(new Error('entry disappeared'), { code: 'ENOENT' });
    },
    closeSync(fd) {
      fs.closeSync(fd);
      closed = fd;
    },
  };
  assert.throws(() => readFileHash(file, fsOps), { code: 'ECONFLICT' });
  assert.equal(typeof opened, 'number');
  assert.equal(closed, opened);
});

test('hashing rejects an in-place edit between the initial stat and open', t => {
  const file = target(t);
  fs.writeFileSync(file, 'old');
  const fsOps = {
    ...fs,
    openSync(...args) {
      fs.appendFileSync(file, ' edit');
      return fs.openSync(...args);
    },
  };
  assert.throws(() => readFileHash(file, fsOps), { code: 'ECONFLICT' });
});

test('hashing rejects a same-size file with a newer change time at open', t => {
  const file = target(t);
  fs.writeFileSync(file, 'old');
  const fsOps = {
    ...fs,
    lstatSync(...args) {
      const entry = fs.lstatSync(...args);
      // Model an earlier snapshot without depending on the volume's timestamp resolution.
      if (args[1]?.throwIfNoEntry === false) entry.ctimeNs -= 1n;
      return entry;
    },
  };
  assert.throws(() => readFileHash(file, fsOps), { code: 'ECONFLICT' });
});

test('two writers cannot both commit from the same original bytes', t => {
  const file = target(t);
  const initial = '{"value":0}\n';
  fs.writeFileSync(file, initial, { mode: 0o600 });
  const expectedHash = readFileHash(file);
  const module = new URL('../../src/fs-safe.js', import.meta.url);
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

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { lockWriteTarget, writeTargetLockPath } from '../src/atomic-stage.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../src/win-system-root.js';
import { rmTemp } from './helpers/rm-temp.js';

function fixture(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-657-alias-')));
  t.after(() => rmTemp(dir));
  const file = path.join(dir, 'LongManagedFilenameForCommit.json');
  fs.writeFileSync(file, '{}', { mode: 0o600 });
  return { dir, file };
}

function checkSharedLock(file, alias) {
  const release = lockWriteTarget(file);
  try {
    assert.throws(() => lockWriteTarget(alias, { waitMs: 0 }), { code: 'ECONFLICT' });
  } finally {
    release();
  }
  lockWriteTarget(alias, { waitMs: 0 })();
}

for (const [kind, name, aliasName] of [
  ['ASCII case', 'Managed.json', 'MANAGED.JSON'],
  ['Unicode case', 'mañana.json', 'MAÑANA.JSON'],
  ['Unicode normalization', 'café.json', 'cafe\u0301.json'],
]) {
  test(`native ${kind} aliases share the commit lock`, t => {
    const { dir } = fixture(t);
    const file = path.join(dir, name);
    const alias = path.join(dir, aliasName);
    fs.writeFileSync(file, 'only one entry', { mode: 0o600 });
    if (!fs.existsSync(alias)) {
      t.skip(`The temporary volume distinguishes the two ${kind} spellings`);
      return;
    }
    assert.equal(fs.readFileSync(alias, 'utf8'), 'only one entry');
    checkSharedLock(file, alias);
  });
}

test('the final commit lock covers only the target directory', t => {
  const { dir, file } = fixture(t);
  const sibling = path.join(dir, 'another.json');
  fs.writeFileSync(sibling, '{}', { mode: 0o600 });
  const other = fixture(t);
  const release = lockWriteTarget(file);
  try {
    assert.throws(() => lockWriteTarget(sibling, { waitMs: 0 }), { code: 'ECONFLICT' });
    lockWriteTarget(other.file, { waitMs: 0 })();
  } finally {
    release();
  }
});

test('an occupied lock name with unrelated contents stays intact', t => {
  const { dir, file } = fixture(t);
  const slot = writeTargetLockPath(file);
  fs.writeFileSync(slot, 'unrelated file\n', { mode: 0o600 });
  fs.utimesSync(slot, new Date(0), new Date(0));
  assert.throws(() => lockWriteTarget(file, { waitMs: 0 }), { code: 'ECONFLICT' });
  assert.equal(fs.readFileSync(slot, 'utf8'), 'unrelated file\n');
  assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(slot), path.basename(file)].sort());
});

test('native NTFS short names share the long name commit lock', { skip: process.platform !== 'win32' }, t => {
  const { dir, file } = fixture(t);
  const cmd = path.join(resolveAuthoritativeWindowsSystemRoot(), 'System32', 'cmd.exe');
  // The command is fixed. Its only path operand is the literal fixture name in cwd.
  const output = execFileSync(cmd, ['/d', '/u', '/c', 'for %I in (LongManagedFilenameForCommit.json) do @echo %~sI'], {
    cwd: dir, shell: false, windowsHide: true, timeout: 5000,
  }).toString('utf16le').trim();
  const shortBase = path.win32.basename(output);
  if (shortBase.toLowerCase() === path.basename(file).toLowerCase()) {
    t.skip('This volume has 8.3 filename generation disabled');
    return;
  }
  const alias = path.join(dir, shortBase);
  assert.equal(fs.realpathSync.native(alias), fs.realpathSync.native(file));
  checkSharedLock(file, alias);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { readActivityLog, sanitizeActivityEntry } from '../../src/activity-log.js';
import { getBackupSnapshot, restoreBackupSnapshot, restoreBackupSnapshotAsync, tryWithBackupStoreLock } from '../../src/backup.js';
import { PATH_HYGIENE_TRIGGER, USER_PATH_KEY, readPathReceipt } from '../../src/backup-path-hygiene.js';
import { restoreRebasedSnapshot, restoreRebasedSnapshotAsync } from '../../src/backup-rebase.js';
import { cmdBackup, cmdUndo } from '../../src/cli/backup.js';
import { projectDoctorFixOutcomeRecord, recordDoctorFixActivity } from '../../src/doctor/fix-ledger.js';
import { applyDoctorFix, WIN_WRITE_USER_PATH_PS } from '../../src/doctor-fixers.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { rmTemp } from '../helpers/rm-temp.js';

const action = 'doctor-fix-path-hygiene';
const nextValue = '%TOOLS%\\bin;C:\\Tools & More\\工具';
const previousValue = `${nextValue};%TOOLS%\\bin`;

async function fixture(t, kind = 'ExpandString') {
  const configDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1203-')));
  const backupDir = path.join(configDir, 'backups');
  const env = { HM_CONFIG_DIR: configDir, HM_BACKUP_DIR: backupDir, HM_DISABLE_HOST_DISCOVERY: '1' };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  t.after(() => rmTemp(configDir));
  const live = { value: previousValue, kind };
  const writes = [];
  const adapter = {
    readUserPath: async () => ({ ...live }),
    async writeUserPath(value, valueKind, expected) {
      writes.push({ value, kind: valueKind, expected });
      Object.assign(live, { value, kind: valueKind });
      return { ok: true };
    },
  };
  const plan = { kind: 'path-hygiene', status: 'planned', ok: true, hygieneKind: 'duplicates' };
  const result = await applyDoctorFix(plan, {
    platform: 'win32', winUserPathAdapter: adapter, configDir,
    statFn: () => ({ isDirectory: () => true }), env: {},
  });
  assert.equal(result.status, 'applied', result.error);
  assert.equal(live.value, nextValue);
  writes.length = 0;
  const id = result.backupId;
  const { snapshot } = getBackupSnapshot(id);
  const file = snapshot.entries[0].path;
  const output = [];
  t.mock.method(console, 'log', (line) => output.push(line));
  const ctx = (flags = [], positional = ['restore', id]) => ({
    platform: 'win32', winUserPathAdapter: adapter, positional, flags: new Set(flags), cliAction: action,
  });
  t.after(() => assert.ok(output.every((line) => !String(line).includes('%TOOLS%'))));
  return { configDir, backupDir, plan, result, id, file, live, adapter, writes, ctx, output, snapshot };
}

for (const kind of ['String', 'ExpandString']) {
  test(`#1203 restore and undo a real Doctor receipt without expanding ${kind}`, async (t) => {
    const { id, live, writes, file, ctx, output, result, configDir, plan } = await fixture(t, kind);
    assert.match(result.message, /receipt only/i);
    recordDoctorFixActivity(plan, result, { configDir, enabled: true });
    const ledger = readActivityLog({ configDir }).entries.find((entry) => entry.backupId === id);
    for (const record of [projectDoctorFixOutcomeRecord(result, () => 1), ledger]) {
      assert.equal(record.manualRollbackOnly, true);
      assert.equal(record.restoreScope, 'receipt-only');
      assert.equal(record.valueKind, kind);
      assert.doesNotMatch(JSON.stringify(record), /%TOOLS%/);
    }
    for (const undo of [false, true]) {
      const command = undo ? cmdUndo : cmdBackup;
      const args = undo ? [] : ['restore', 'latest'];
      const flags = undo ? ['--action', '--json'] : ['--json'];
      await command(ctx([...flags, '--dry-run', '--yes'], args));
      const preview = JSON.parse(output.pop());
      assert.equal(preview.registryRestored, false);
      assert.equal(preview.registryKey, USER_PATH_KEY);
      assert.equal(writes.length, 0);
      await assert.rejects(command(ctx(flags, args)), { code: 'CONFIRMATION_REQUIRED' });
      assert.equal(writes.length, 0);
      await command(ctx([...flags, undo ? '-y' : '--yes'], args));
      const json = JSON.parse(output.pop());
      assert.equal(validateCliJsonPayload(undo ? 'undo' : 'backup', json).ok, true);
      assert.equal(json.registryRestored, true);
      assert.equal(json.valueKind, kind);
      assert.deepEqual(json.restored, []);
      assert.deepEqual(writes.splice(0), [{ value: previousValue, kind, expected: nextValue }]);
      assert.equal(live.value, previousValue);
      assert.equal(fs.existsSync(file), false);
      await assert.rejects(command(ctx([...flags, '--yes'], args)), { code: 'ECONFLICT' });
      live.value = nextValue;
    }
  });
}

test('#1203 drift in value, case, kind or presence refuses even with --yes', async (t) => {
  const { live, ctx, writes, file } = await fixture(t);
  for (const change of [{ value: nextValue.toLowerCase() }, { value: nextValue + ';D:\\extra' }, { kind: 'String' }, { missing: true }]) {
    Object.assign(live, { value: nextValue, kind: 'ExpandString', missing: false }, change);
    await assert.rejects(cmdUndo(ctx(['--action', '--yes'], [])), (err) => {
      assert.equal(err.code, 'ECONFLICT');
      assert.match(err.hint, /hm backup export .*previousValue.*valueKind/);
      assert.doesNotMatch(err.message + err.hint, /%TOOLS%/);
      return true;
    });
  }
  assert.deepEqual(writes, []);
  assert.equal(fs.existsSync(file), false);
});

test('#1203 macOS, Linux, WSL and sandboxed Windows never access the host or recreate the receipt', async (t) => {
  const { ctx, adapter, file, writes, id } = await fixture(t);
  let reads = 0;
  adapter.readUserPath = () => { reads++; };
  for (const platform of ['darwin', 'linux', 'win32']) {
    const opts = { ...ctx(['--yes']), platform, ...(platform === 'win32' ? { winUserPathAdapter: undefined } : {}) };
    await assert.rejects(cmdBackup(opts), (err) => {
      assert.equal(err.code, platform === 'win32' ? 'EACCES' : 'ENOTSUP');
      assert.match(err.message, /Windows/);
      assert.match(err.hint, /Registry Editor/);
      return true;
    });
  }
  for (const restore of [restoreBackupSnapshot, restoreBackupSnapshotAsync, restoreRebasedSnapshot, restoreRebasedSnapshotAsync]) {
    const result = await restore(id);
    assert.equal(result.ok, false);
    assert.match(result.error, /Windows User PATH/);
  }
  await assert.rejects(cmdBackup(ctx(['--yes'], ['restore', id, file])), { code: 'EINVAL' });
  await assert.rejects(cmdBackup(ctx(['--yes', '--exact'])), { code: 'EINVAL' });
  assert.equal(reads, 0);
  assert.deepEqual(writes, []);
  assert.equal(fs.existsSync(file), false);
});

test('#1203 interactive rollback prompts for Registry PATH, honors decline and checks again after approval', async (t) => {
  const { ctx, live, writes, id } = await fixture(t);
  const prompt = (answer, change = false) => {
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    stdin.isTTY = stderr.isTTY = true;
    stderr.on('data', (data) => {
      if (!String(data).includes('[y/N]')) return;
      assert.ok(String(data).includes(USER_PATH_KEY));
      if (change) live.value += ';D:\\new';
      setImmediate(() => stdin.end(answer + '\n'));
    });
    return cmdBackup({ ...ctx([], ['rollback', id]), stdin, stdout: { isTTY: true }, stderr, env: {}, noInput: false });
  };
  await prompt('n');
  assert.equal(writes.length, 0);
  await assert.rejects(prompt('y', true), { code: 'ECONFLICT' });
  assert.equal(writes.length, 0);
  live.value = nextValue;
  await prompt('yes');
  assert.equal(writes.length, 1);
});

test('#1203 corrupt CAS, cancellation, read and write failures never report success or show PATH data', async (t) => {
  const { ctx, adapter, backupDir, snapshot, output, file, writes } = await fixture(t);
  const command = () => cmdBackup(ctx(['--yes']));
  const fail = () => { throw new Error(previousValue); };
  const read = adapter.readUserPath;
  adapter.readUserPath = fail;
  await assert.rejects(command(), { code: 'EIO' });
  adapter.readUserPath = read;
  adapter.writeUserPath = fail;
  await assert.rejects(command(), (err) => err.code === 'EIO' && !err.message.includes('%TOOLS%'));
  adapter.writeUserPath = () => ({ ok: false, error: previousValue });
  await assert.rejects(command(), { code: 'EIO', message: /Check the Registry before retrying/ });
  adapter.writeUserPath = () => { throw Object.assign(new Error(), { status: 3 }); };
  await assert.rejects(command(), { code: 'ECONFLICT' });
  await assert.rejects(cmdBackup({ ...ctx(['--yes']), signal: AbortSignal.abort() }), { name: 'AbortError' });
  const locked = await tryWithBackupStoreLock({ backupDir }, async () => {
    await assert.rejects(command(), { code: 'ELOCKED', message: /busy/ });
    return { ok: true };
  });
  assert.equal(locked.ok, true);
  const blob = path.join(backupDir, 'blobs', snapshot.entries[0].sha256 + '.gz');
  const altered = blob + '.test';
  fs.writeFileSync(altered, gzipSync('{}'), { flag: 'wx', mode: 0o600 });
  fs.renameSync(altered, blob);
  await assert.rejects(command(), { code: 'ECORRUPT', hint: /Registry Editor/ });
  fs.unlinkSync(blob);
  await assert.rejects(command(), { code: 'ECORRUPT', hint: /Registry Editor/ });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(writes, []);
  assert.deepEqual(output, []);
});

test('#1203 Doctor reports drift on the write handle without disclosing PowerShell errors', async (t) => {
  const { adapter, configDir, live, plan } = await fixture(t);
  live.value = previousValue;
  adapter.writeUserPath = () => { throw Object.assign(new Error(previousValue), { status: 3 }); };
  const apply = () => applyDoctorFix(plan, {
    platform: 'win32', winUserPathAdapter: adapter, configDir,
    statFn: () => ({ isDirectory: () => true }), env: {},
  });
  const result = await apply();
  assert.equal(result.ok, false);
  assert.match(result.error, /User PATH changed before the write/);
  assert.doesNotMatch(result.error, /%TOOLS%/);
  adapter.writeUserPath = () => ({ ok: false, error: previousValue });
  const failed = await apply();
  assert.equal(failed.ok, false);
  assert.match(failed.error, /Check the Registry/);
  assert.doesNotMatch(failed.error, /%TOOLS%/);
});

test('#1203 reject malformed and ambiguous receipts and drop untrusted ledger fields', () => {
  const entry = { kind: 'file', path: 'C:\\cfg\\path-hygiene-123-abcdef01.json', sha256: 'a'.repeat(64) };
  const snapshot = { trigger: PATH_HYGIENE_TRIGGER, entries: [entry] };
  const receipt = { action, registryKey: USER_PATH_KEY, previousValue, nextValue, valueKind: 'String' };
  const read = (change = {}, snap = snapshot) => readPathReceipt(snap, () => ({
    ok: true, entry, buffer: Buffer.from(JSON.stringify({ ...receipt, ...change })),
  }));
  assert.equal(read({ nextValue: '' }).nextValue, '');
  for (const change of [{ action: 'other' }, { registryKey: 'other' }, { valueKind: 'Binary' }, { previousValue: null },
    { previousValue: 'a\nb' }, { nextValue: 1 }, { nextValue: previousValue }, { nextValue: 'x'.repeat(32768) }]) {
    assert.equal(read(change), null);
  }
  for (const entries of [[], [entry, entry], [{ ...entry, kind: 'symlink' }], [{ ...entry, sha256: 'b'.repeat(64) }]]) {
    assert.equal(read({}, { ...snapshot, entries }), null);
  }
  const clean = sanitizeActivityEntry({ action: 'repair', manualRollbackOnly: 'true', valueKind: previousValue, restoreScope: nextValue });
  assert.equal(clean.manualRollbackOnly, undefined);
  assert.doesNotMatch(JSON.stringify(clean), /%TOOLS%/);
});

test('#1203 PowerShell checks unexpanded PATH and kind on the write handle before a single verified Registry write', () => {
  const script = WIN_WRITE_USER_PATH_PS;
  const [before, after, extra] = script.split("$k.SetValue('Path', $newVal, $kind)");
  assert.equal(extra, undefined);
  assert.match(before, /DoNotExpandEnvironmentNames/);
  assert.match(before, /\$expected\.Equals\(\$live\).*GetValueKind.*exit 3/);
  assert.match(after, /\$newVal\.Equals\(\$verifyVal\).*\$verifyKind/);
});

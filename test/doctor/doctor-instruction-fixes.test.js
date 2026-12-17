import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { discoverProjectManifest, evaluateProjectManifest } from '../../src/project-manifest.js';
import { resolveTrustedSystem32Exe } from '../../src/remote/win-security.js';
import { runProjectDoctorAudit } from '../../src/project-audit.js';
import { checkInstructionAndRulesHygiene } from '../../src/doctor/instructions.js';
import { applyDoctorFix, getItemFixTier, planDoctorFix } from '../../src/doctor-fixers.js';
import { getBackupSnapshot, restoreBackupSnapshot, restoreBackupSnapshotAsync } from '../../src/backup.js';

function sandbox(t) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-633-instructions-')));
  const cwd = path.join(homeDir, 'repo');
  fs.mkdirSync(cwd);
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const opts = { cwd, homeDir, configDir: path.join(homeDir, '.hm'), extraAllowedRoots: [cwd] };
  const write = (rel, text) => {
    const file = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const issues = () => checkInstructionAndRulesHygiene(opts).items;
  const missing = () => evaluateProjectManifest({ cwd, manifestResult: discoverProjectManifest(cwd) })
    .items.find((i) => i.kind === 'project-instruction-missing');
  return { opts, cwd, write, issues, missing };
}

for (const [rel, spec] of [['CLAUDE.md', 'AGENTS.md'], ['.claude/CLAUDE.md', '../AGENTS.md']]) {
  test(`workspace ${rel} imports AGENTS.md after frontmatter, rescans and rolls back`, async (t) => {
    const sb = sandbox(t);
    sb.write('AGENTS.md', 'Run unit tests.\n');
    const before = '\uFEFF---\r\nname: project\r\n---\r\n\r\nSome local text';
    const file = sb.write(rel, before);
    const item = sb.issues().find((x) => x.kind === 'instruction-shadowing');
    assert.equal(getItemFixTier(item), 'confirm-with-diff');
    const plan = await planDoctorFix(item, sb.opts);
    assert.equal(plan.status, 'planned', plan.reason || plan.error);
    assert.ok(plan.diffText.includes(`@${spec}`));
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    const refused = await applyDoctorFix(plan, { ...sb.opts, createBackup: () => ({ ok: false }) });
    assert.equal(refused.ok, false);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    const done = await applyDoctorFix(plan, sb.opts);
    assert.equal(done.status, 'applied', done.error);
    assert.equal(fs.readFileSync(file, 'utf8'), `\uFEFF---\r\nname: project\r\n---\r\n@${spec}\r\n\r\nSome local text`);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!sb.issues().some((x) => x.kind === 'instruction-shadowing'));
    assert.equal((await planDoctorFix(item, sb.opts)).status, 'skipped');
    assert.equal(restoreBackupSnapshot(done.backupId, sb.opts).ok, true);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });
}

for (const [frontmatter, expected] of [
  ['---\n---\nAfter', '---\n---\n@AGENTS.md\n\nAfter'],
  ['\uFEFF---\r\n...', '\uFEFF---\r\n...\r\n@AGENTS.md'],
]) {
  test('Claude import follows adjacent frontmatter delimiters ' + JSON.stringify(frontmatter), async (t) => {
    const sb = sandbox(t);
    sb.write('AGENTS.md', 'Run the tests.');
    const file = sb.write('CLAUDE.md', frontmatter);
    const item = sb.issues().find((x) => x.kind === 'instruction-shadowing');
    const plan = await planDoctorFix(item, sb.opts);
    const result = await applyDoctorFix(plan, sb.opts);
    assert.equal(result.status, 'applied', result.error);
    assert.equal(fs.readFileSync(file, 'utf8'), expected);
    assert.ok(!sb.issues().some((x) => x.key === item.key));
  });
}

test('repo-only audit fixes missing Claude import without consulting global Claude settings', async (t) => {
  const sb = sandbox(t);
  sb.write('AGENTS.md', 'Canonical instructions');
  sb.write('CLAUDE.md', 'Local instructions');
  fs.mkdirSync(path.join(sb.opts.homeDir, '.claude'));
  fs.writeFileSync(path.join(sb.opts.homeDir, '.claude', 'settings.json'), '{"readAgentsMd":true}');
  const scan = () => runProjectDoctorAudit({ cwd: sb.cwd });
  const item = (await scan()).items.find((i) => i.kind === 'instruction-shadowing');
  assert.equal(getItemFixTier(item), 'confirm-with-diff');
  const plan = await planDoctorFix(item, sb.opts);
  const result = await applyDoctorFix(plan, sb.opts);
  assert.equal(result.status, 'applied', result.error || result.reason);
  assert.ok(!(await scan()).items.some((i) => i.key === item.key));
});

test('repo-only import scan, preview and apply never open settings through an escaping .claude link', async (t) => {
  const sb = sandbox(t);
  sb.write('AGENTS.md', 'Canonical instructions');
  sb.write('CLAUDE.md', 'Local instructions');
  const globalDir = path.join(sb.opts.homeDir, '.claude');
  fs.mkdirSync(globalDir);
  const outside = path.join(globalDir, 'settings.json');
  fs.writeFileSync(outside, '{"readAgentsMd":true}');
  fs.symlinkSync(globalDir, path.join(sb.cwd, '.claude'), process.platform === 'win32' ? 'junction' : 'dir');

  const open = fs.openSync;
  const opened = [];
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (typeof file === 'string' && path.basename(file) === 'settings.json' && fs.existsSync(file)) {
      opened.push(fs.realpathSync(file));
    }
    return open(file, ...args);
  });
  const audit = await runProjectDoctorAudit({ cwd: sb.cwd });
  const item = audit.items.find((x) => x.kind === 'instruction-shadowing');
  const plan = await planDoctorFix(item, sb.opts);
  assert.equal(plan.status, 'planned', plan.reason || plan.error);
  const result = await applyDoctorFix(plan, sb.opts);
  assert.equal(result.status, 'applied', result.error);
  assert.equal(fs.readFileSync(item.path, 'utf8'), '@AGENTS.md\n\nLocal instructions');
  assert.ok(!opened.includes(outside));
});

test('shadowing fix refuses a reverse import cycle and an ancestor instruction file', async (t) => {
  const sb = sandbox(t);
  sb.write('AGENTS.md', '@bridge.md\n');
  sb.write('bridge.md', '@CLAUDE.md\n');
  sb.write('CLAUDE.md', 'Local\n');
  const item = sb.issues().find((x) => x.kind === 'instruction-shadowing');
  assert.ok(item);
  assert.equal((await planDoctorFix(item, sb.opts)).status, 'skipped');
  const forged = { ...item, path: path.join(sb.opts.homeDir, 'CLAUDE.md') };
  assert.equal((await planDoctorFix(forged, sb.opts)).status, 'skipped');
});

for (const [target, source, input, expected] of [
  ['AGENTS.md', 'GEMINI.md', '<!-- hm-managed: source=AGENTS.md -->\r\n\r\nRun checks.\r\n', 'Run checks.\n'],
  ['AGENTS.md', 'CLAUDE.md', '@AGENTS.md\n\nUse a lock.\n', 'Use a lock.\n'],
  ['GEMINI.md', 'CLAUDE.md', 'Plain instructions\n', 'Plain instructions\n'],
  ['CLAUDE.md', 'AGENTS.md', 'Use tests.\n', '<!-- hm-managed: source=AGENTS.md -->\n@AGENTS.md\n'],
]) {
  test(`missing ${target} from ${source} rescans, preserves source, and restores absence`, async (t) => {
    const sb = sandbox(t);
    sb.write('hm.json', JSON.stringify({ schemaVersion: 1, instructions: [target] }));
    const sibling = sb.write(source, input);
    const item = sb.missing();
    assert.equal(getItemFixTier(item), 'confirm-with-diff');
    const plan = await planDoctorFix(item, sb.opts);
    assert.equal(plan.status, 'planned', plan.error || plan.reason);
    assert.ok(plan.diffText);
    assert.ok(!fs.existsSync(item.path));
    const done = await applyDoctorFix(plan, sb.opts);
    assert.equal(done.status, 'applied', done.error);
    assert.equal(fs.readFileSync(item.path, 'utf8'), expected);
    if (process.platform !== 'win32') assert.equal(fs.statSync(item.path).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(sibling, 'utf8'), input);
    assert.equal(sb.missing(), undefined);
    assert.equal((await planDoctorFix(item, sb.opts)).status, 'skipped');
    const rollback = await restoreBackupSnapshotAsync(done.backupId, sb.opts);
    assert.equal(rollback.ok, true, rollback.error);
    assert.ok(!fs.existsSync(item.path));
  });
}

test('missing file rejects stale source, new destination, ambiguous siblings, and forged destination', async (t) => {
  const sb = sandbox(t);
  sb.write('hm.json', JSON.stringify({ instructions: ['AGENTS.md'] }));
  sb.write('CLAUDE.md', 'Original\n');
  const item = sb.missing();
  const plan = await planDoctorFix(item, sb.opts);
  assert.equal(plan.status, 'planned', plan.reason || plan.error);
  const changed = await applyDoctorFix(plan, { ...sb.opts, createBackup: () => {
    sb.write('CLAUDE.md', 'Later revision\n');
    return { ok: true, snapshot: { id: 'mock', entries: [] } };
  } });
  assert.equal(changed.ok, false);
  assert.ok(!fs.existsSync(item.path));
  sb.write('GEMINI.md', 'A different body\n');
  assert.equal((await planDoctorFix(item, sb.opts)).status, 'skipped');
  sb.write('GEMINI.md', 'Later revision\n');
  const fresh = await planDoctorFix(item, sb.opts);
  sb.write('AGENTS.md', 'New document\n');
  assert.equal((await applyDoctorFix(fresh, sb.opts)).ok, false);
  assert.equal(fs.readFileSync(item.path, 'utf8'), 'New document\n');
  assert.equal((await planDoctorFix({ ...item, path: path.join(sb.cwd, '.git', 'config') }, sb.opts)).status, 'skipped');
});

function linkOrSkip(t, file, raw, type = 'file') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.symlinkSync(raw, file, type);
    return true;
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
    t.skip('Symlink creation unavailable');
    return false;
  }
}

for (const [folder, restore] of [['.claude/rules', restoreBackupSnapshot], ['.agents/skills', restoreBackupSnapshotAsync]]) {
  test(`dangling symlink in ${folder} rescans and restores its exact relative target`, async (t) => {
    const sb = sandbox(t);
    const link = path.join(sb.cwd, folder, 'gone');
    const raw = 'missing-sk-1234567890abcdefghijklmnop';
    if (!linkOrSkip(t, link, raw)) return;
    const item = sb.issues().find((i) => i.path === link && i.danglingInstructionLink);
    assert.equal(getItemFixTier(item), 'safe-auto');
    const plan = await planDoctorFix(item, sb.opts);
    assert.equal(plan.status, 'planned', plan.error || plan.reason);
    assert.ok(!JSON.stringify(plan).includes(raw));
    assert.equal(fs.readlinkSync(link), raw);
    const failed = await applyDoctorFix(plan, { ...sb.opts, createBackup: () => ({ ok: false }) });
    assert.equal(failed.ok, false);
    assert.equal(fs.readlinkSync(link), raw);
    const done = await applyDoctorFix(plan, sb.opts);
    assert.equal(done.status, 'applied', done.error);
    assert.ok(!fs.lstatSync(link, { throwIfNoEntry: false }));
    assert.ok(!sb.issues().some((x) => x.key === item.key));
    assert.equal((await planDoctorFix(item, sb.opts)).status, 'skipped');
    // The backup CLI defaults to the home allowlist for a project nested under HOME.
    const restoreOpts = { homeDir: sb.opts.homeDir, configDir: sb.opts.configDir };
    const dry = await restore(done.backupId, { ...restoreOpts, dryRun: true });
    assert.equal(dry.ok, true, dry.error);
    assert.ok(!fs.lstatSync(link, { throwIfNoEntry: false }));
    const occupant = sb.write('occupant', 'Someone created a file');
    fs.linkSync(occupant, link);
    assert.equal((await restore(done.backupId, restoreOpts)).ok, false);
    assert.equal(fs.readFileSync(occupant, 'utf8'), 'Someone created a file');
    assert.equal(fs.lstatSync(link, { bigint: true }).ino, fs.statSync(occupant, { bigint: true }).ino);
    fs.unlinkSync(link);
    const actual = await restore(done.backupId, restoreOpts);
    assert.equal(actual.ok, true, actual.error);
    assert.equal(fs.readlinkSync(link), raw);
  });
}

for (const type of ['dir', 'junction']) {
  test(`Windows restores a dangling ${type} with its original type`, { skip: process.platform !== 'win32' }, async (t) => {
    const sb = sandbox(t);
    const file = path.join(sb.cwd, '.agents', 'skills', 'gone');
    const target = path.join(path.dirname(file), 'missing');
    if (!linkOrSkip(t, file, type === 'junction' ? target : 'missing', type)) return;
    const raw = fs.readlinkSync(file);
    const item = sb.issues().find((x) => x.path === file && x.danglingInstructionLink);
    const plan = await planDoctorFix(item, sb.opts);
    const done = await applyDoctorFix(plan, sb.opts);
    assert.equal(done.status, 'applied', done.error);
    const backup = getBackupSnapshot(done.backupId, sb.opts);
    assert.ok(backup.ok, backup.error);
    assert.equal(backup.snapshot.entries[0].restoreLinkType, type);
    const restored = restoreBackupSnapshot(done.backupId, sb.opts);
    assert.ok(restored.ok, restored.error);
    assert.equal(fs.readlinkSync(file), raw);
    const tag = spawnSync(resolveTrustedSystem32Exe('fsutil.exe'), ['reparsepoint', 'query', file], { encoding: 'utf8' });
    assert.equal(tag.status, 0, tag.stderr || tag.stdout);
    assert.match(tag.stdout, type === 'junction' ? /0xa0000003/i : /0xa000000c/i);
    fs.mkdirSync(target);
    assert.ok(fs.statSync(file).isDirectory());
  });
}

test('canonical workspace instruction symlinks rescan and roll back, excluded targets remain manual', async (t) => {
  const sb = sandbox(t);
  for (const name of ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md']) {
    const file = path.join(sb.cwd, name);
    if (!linkOrSkip(t, file, 'retired.md')) return;
    const item = sb.issues().find((x) => x.path === file && x.subtitle === 'broken symlink');
    assert.equal(getItemFixTier(item), 'safe-auto', name);
    const plan = await planDoctorFix(item, sb.opts);
    const result = await applyDoctorFix(plan, sb.opts);
    assert.equal(result.status, 'applied', result.error);
    assert.ok(!sb.issues().some((x) => x.key === item.key));
    const restore = restoreBackupSnapshot(result.backupId, { homeDir: sb.opts.homeDir, configDir: sb.opts.configDir });
    assert.equal(restore.ok, true, restore.error);
    assert.equal(fs.readlinkSync(file), 'retired.md');
  }
  const unsafe = path.join(sb.cwd, '.claude', 'rules', 'alias.md');
  if (!linkOrSkip(t, unsafe, 'id_rsa')) return;
  assert.equal(getItemFixTier(sb.issues().find((x) => x.path === unsafe)), 'manual-guided');
});

test('dangling symlinks with non-UTF-8 target bytes remain intact', { skip: process.platform === 'win32' }, async (t) => {
  const sb = sandbox(t);
  const file = path.join(sb.cwd, 'CLAUDE.md');
  // These bytes decode to the same text as a target containing U+FFFD.
  const original = Buffer.from([0x6d, 0xff]);
  fs.symlinkSync(original, file);
  assert.deepEqual(fs.readlinkSync(file, { encoding: 'buffer' }), original);
  const item = sb.issues().find((x) => x.path === file && x.subtitle === 'broken symlink');
  assert.equal(getItemFixTier(item), 'manual-guided');
  const staleItem = { ...item, danglingInstructionLink: true };
  assert.equal((await planDoctorFix(staleItem, sb.opts)).status, 'skipped');

  fs.unlinkSync(file);
  fs.symlinkSync(original.toString('utf8'), file);
  const plan = await planDoctorFix(staleItem, sb.opts);
  assert.equal(plan.status, 'planned', plan.reason || plan.error);
  fs.unlinkSync(file);
  fs.symlinkSync(original, file);
  let backups = 0;
  const result = await applyDoctorFix(plan, { ...sb.opts, createBackup: () => { backups++; return { ok: false }; } });
  assert.equal(result.status, 'failed');
  assert.equal(backups, 0);
  assert.deepEqual(fs.readlinkSync(file, { encoding: 'buffer' }), original);
});

test('hm backup restore recreates a project link below HOME without --cwd', async (t) => {
  const sb = sandbox(t);
  const link = path.join(sb.cwd, '.agents', 'skills', 'gone');
  if (!linkOrSkip(t, link, 'absent')) return;
  const item = sb.issues().find((x) => x.path === link);
  const plan = await planDoctorFix(item, sb.opts);
  const applied = await applyDoctorFix(plan, sb.opts);
  assert.equal(applied.status, 'applied', applied.error);
  const home = sb.opts.homeDir;
  const cli = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const res = spawnSync(process.execPath, [cli, 'backup', 'restore', applied.backupId, '--yes', '--json'], {
    cwd: home, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, HOME: home, USERPROFILE: home, HM_CONFIG_DIR: sb.opts.configDir,
      HM_BACKUP_DIR: path.join(sb.opts.configDir, 'backups'), XDG_CACHE_HOME: path.join(home, '.cache'),
      XDG_CONFIG_HOME: path.join(home, '.config'), APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'), HM_NO_WELCOME: '1' },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).restored[0].action, 'create');
  assert.equal(fs.readlinkSync(link), 'absent');
});

test('dangling fix preserves a repaired symlink, a replacement file, and links outside managed roots', async (t) => {
  const sb = sandbox(t);
  const link = path.join(sb.cwd, '.claude', 'rules', 'test.md');
  if (!linkOrSkip(t, link, 'restored.md')) return;
  const item = sb.issues().find((x) => x.path === link);
  const plan = await planDoctorFix(item, sb.opts);
  const altered = await applyDoctorFix(plan, { ...sb.opts, createBackup: () => {
    sb.write('.claude/rules/restored.md', 'Target appeared');
    return { ok: true, snapshot: { id: 'test', entries: [{ path: link, kind: 'symlink', symlinkTarget: 'restored.md', restoreLinkType: 'file' }] } };
  } });
  assert.equal(altered.ok, false);
  assert.equal(fs.readFileSync(link, 'utf8'), 'Target appeared');
  fs.unlinkSync(link);
  fs.writeFileSync(link, 'A new file');
  assert.equal((await applyDoctorFix(plan, sb.opts)).ok, false);
  assert.equal(fs.readFileSync(link, 'utf8'), 'A new file');
  const elsewhere = path.join(sb.cwd, 'outside');
  if (!linkOrSkip(t, elsewhere, 'gone')) return;
  assert.equal((await planDoctorFix({ ...item, path: elsewhere }, sb.opts)).status, 'skipped');
});

test('dangling fix preserves a file that replaces the link immediately before the move', async (t) => {
  const sb = sandbox(t);
  const file = path.join(sb.cwd, 'CLAUDE.md');
  if (!linkOrSkip(t, file, 'absent.md')) return;
  const item = sb.issues().find((x) => x.path === file && x.danglingInstructionLink);
  const plan = await planDoctorFix(item, sb.opts);
  const rename = fs.renameSync;
  let replaced = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === file && !replaced) {
      fs.unlinkSync(file);
      fs.writeFileSync(file, 'New local instructions');
      replaced = true;
    }
    return rename(from, to);
  });
  const result = await applyDoctorFix(plan, sb.opts);
  assert.ok(replaced);
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'New local instructions');
});

test('dangling fix rechecks the referent at the original parent after the move', async (t) => {
  const sb = sandbox(t);
  const file = path.join(sb.cwd, 'CLAUDE.md');
  if (!linkOrSkip(t, file, 'available.md')) return;
  const item = sb.issues().find((x) => x.path === file && x.danglingInstructionLink);
  const plan = await planDoctorFix(item, sb.opts);
  const rename = fs.renameSync;
  let repaired = false;
  t.mock.method(fs, 'renameSync', (from, to) => {
    const result = rename(from, to);
    if (from === file && !repaired) {
      sb.write('available.md', 'Recovered instructions');
      repaired = true;
    }
    return result;
  });
  const result = await applyDoctorFix(plan, sb.opts);
  assert.ok(repaired);
  assert.equal(result.ok, false);
  assert.equal(fs.readlinkSync(file), 'available.md');
  assert.equal(fs.readFileSync(file, 'utf8'), 'Recovered instructions');
});

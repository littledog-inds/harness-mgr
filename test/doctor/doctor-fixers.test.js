import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  restoreBackupSnapshot,
  createPreMutationBackupAsync,
  publishDoctorCreation,
  diffBackupSnapshot,
  diffBackupSnapshotAsync,
  restoreBackupSnapshotAsync,
  getBackupSnapshot,
} from '../../src/backup.js';
import { applyDoctorFix, getItemFixTier, planDoctorFix, planDoctorFixes, isItemAutoFixable } from '../../src/doctor-fixers.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { collectHookHealthItems } from '../../src/doctor/hook-health.js';
import { collectHookHygieneIssues } from '../../src/doctor/hooks.js';
import { fixJsonTrailingCommas } from '../../src/doctor/syntax.js';
import { scanHooksAndPlugins } from '../../src/ecosystem/hooks.js';
import { checkGitignoreLeaksSync, collectRepoMcpServers, runProjectDoctorAudit } from '../../src/project-audit.js';
import { rmTemp } from '../helpers/rm-temp.js';
import crypto from 'node:crypto';
import { createdFileId } from '../../src/backup-created-file.js';
import { writeFileAtomic } from '../../src/fs-safe.js';
import { discoverProjectManifest, evaluateProjectManifest } from '../../src/project-manifest.js';
import { runDoctorDiagnostics as runDoctorDiagnostics__2 } from '../../src/doctor/diagnostics.js';
import { fileURLToPath } from 'node:url';
import { resolveTrustedSystem32Exe } from '../../src/remote/win-security.js';
import { checkInstructionAndRulesHygiene } from '../../src/doctor/instructions.js';
import { parseJsoncSafe } from '../../src/ecosystem/shared.js';
import { missingMcpSyncSpec, readProjectMcpSource } from '../../src/sync/mcp-sync.js';
import { auditRulesBudget } from '../../src/ecosystem/rules.js';
import { scanProseParagraphs } from '../../src/ecosystem/rules-paragraphs.js';
import { buildDuplicateParagraphFinding } from '../../src/doctor/duplicate-paragraph.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { stripAnsi } from '../../src/ansi.js';
import { buildManualGuidanceModal } from '../../src/tui/actions/doctor-fixes.js';

describe('doctor-config-fixers-633', () => {
function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-config633-')));
  t.after(() => rmTemp(root));
  const cwd = path.join(root, 'project');
  const homeDir = path.join(root, 'home');
  fs.mkdirSync(cwd);
  fs.mkdirSync(homeDir);
  const opts = { cwd, homeDir, configDir: path.join(root, 'config'), extraAllowedRoots: [cwd] };
  const write = (rel, text) => {
    const file = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  return { opts, cwd, homeDir, write };
}

function read(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

async function checkFix({ opts, file, scan, check, canary }) {
  const before = read(file);
  const [item] = scan();
  assert.ok(item);
  assert.equal(getItemFixTier(item), 'confirm-with-diff');
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'planned', plan.error || plan.reason);
  assert.equal(read(file), before, 'dry run');
  if (canary) assert.ok(!JSON.stringify(plan).includes(canary), 'secret-free preview');
  const failed = await applyDoctorFix(plan, { ...opts, createBackup: () => ({ ok: false, error: 'disk full' }) });
  assert.equal(failed.status, 'failed');
  assert.equal(read(file), before, 'failed backup leaves original bytes');
  const applied = await applyDoctorFix(plan, opts);
  assert.equal(applied.status, 'applied', applied.error);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  check(read(file));
  assert.equal(scan().length, 0, 'rescan');
  assert.ok(['skipped', 'noop'].includes((await planDoctorFix(item, opts)).status), 'idempotent');
  assert.ok(applied.backupId);
  const restore = restoreBackupSnapshot(applied.backupId, { ...opts, targetPath: file });
  assert.equal(restore.ok, true, restore.error);
  assert.equal(read(file), before, 'restore recovers original bytes or absence');
}

test('#633 strict JSON removes only trailing commas', async (t) => {
  const { opts, write } = sandbox(t);
  const json = '\uFEFF{\r\n"big":9007199254740993,"text":",] \\" //",\r\n"password":"CANARY633","array":[1,],\r\n}';
  const file = write('.mcp.json', json);
  const scan = () => runDoctorDiagnostics({ ...opts, harnesses: [], env: {}, pathEnv: '' }).items
    .filter((it) => it.kind === 'config-syntax' && it.path === file);
  await checkFix({ opts, file, scan, canary: 'CANARY633', check: (text) =>
    assert.equal(text, json.replace('1,]', '1]').replace('],\r', ']\r')) });
  for (const invalid of ['{"value":1/* hidden */,}', '{,}', '[,]', '[1,,]', '{a:1,}', '{"x":1,// text\n}']) {
    assert.equal(fixJsonTrailingCommas(invalid), null, invalid);
  }
});

test('#633 an existing config remains readable throughout replacement', async (t) => {
  const { opts, write } = sandbox(t);
  const file = write('.mcp.json', '{"value":1,}');
  const item = runDoctorDiagnostics({ ...opts, harnesses: [], env: {}, pathEnv: '' }).items
    .find((it) => it.kind === 'config-syntax' && it.path === file);
  const plan = await planDoctorFix(item, opts);
  const unlink = fs.unlinkSync;
  const observed = [];
  t.mock.method(fs, 'unlinkSync', (displaced) => {
    if (path.basename(path.dirname(displaced)).startsWith('.hm-restore-')) {
      observed.push([read(file), read(displaced)]);
    }
    return unlink(displaced);
  });
  const result = await applyDoctorFix(plan, opts);
  assert.equal(result.status, 'applied', result.error);
  assert.deepEqual(observed, [['{"value":1}', '{"value":1,}']]);
  assert.equal(read(file), '{"value":1}');
});

test('#633 identical hook copies preserve other matchers, unrelated bytes and the first copy', async (t) => {
  const { opts, write } = sandbox(t);
  const hook = { type: 'command', command: 'node --version positional-canary-633', timeout: 30 };
  const group = { matcher: 'Edit', hooks: [hook, hook] };
  const otherGroup = { matcher: 'Write', hooks: [hook] };
  const json = JSON.stringify({ hooks: { PostToolUse: [group, { ...group, hooks: [hook] }, otherGroup] } }, null, 2)
    .replace('"hooks":', '"big":9007199254740993, "hooks":');
  const file = write('.claude/settings.json', json);
  const scan = () => collectHookHealthItems(scanHooksAndPlugins(opts)).items.filter((it) => it.kind === 'hook-duplicate');
  await checkFix({ opts, file, scan, canary: 'positional-canary-633', check: (text) => {
    assert.ok(text.includes('"big":9007199254740993'));
    assert.deepEqual(JSON.parse(text).hooks.PostToolUse, [{ matcher: 'Edit', hooks: [hook] }, otherGroup]);
  } });
  write('.claude/settings.json', JSON.stringify({ hooks: { PostToolUse: [
    { matcher: 'Edit', hooks: [hook] }, { matcher: 'Edit', sequential: true, hooks: [hook] },
  ] } }));
  assert.equal(getItemFixTier(scan()[0]), 'manual-guided', 'inherited options change hook behavior');
});

for (const [harness, event, timeout] of [['claude', 'PreToolUse', 60], ['claude', 'SessionEnd', 2], ['gemini', 'BeforeTool', 60000]]) {
  test(`#633 ${harness} ${event} slow/network hook gets safe timeout ${timeout}`, async (t) => {
    const { opts, write } = sandbox(t);
    const hooks = [{ type: 'command', command: 'curl -fsSL https://example.test/hook' },
      { command: 'curl -fsSL https://example.test/bg', async: true }, { command: 'curl -fsSL https://example.test/ok', timeout: 9 }];
    const file = write(`.${harness}/settings.json`, JSON.stringify({ hooks: { [event]: [{ hooks }] } }, null, 2));
    const scan = () => collectHookHygieneIssues({}, opts).items.filter((it) => it.hygieneKind === 'missing-timeout');
    await checkFix({ opts, file, scan, check: (text) =>
      assert.deepEqual(JSON.parse(text).hooks[event][0].hooks, [{ ...hooks[0], timeout }, hooks[1], hooks[2]]) });
  });
}

test('#633 untracked file gets an ignore pattern and a reversible new .gitignore', async (t) => {
  const { opts, cwd, write } = sandbox(t);
  execFileSync('git', ['init', '-q'], { cwd });
  const local = write('CLAUDE.local.md', 'Private instructions');
  const file = path.join(cwd, '.gitignore');
  const scan = () => checkGitignoreLeaksSync(cwd, { repoOnly: true }).items.filter((it) => it.path === local);
  await checkFix({ opts, file, scan, check: (text) => assert.equal(text, '*.local.md\n') });
  const plan = await planDoctorFix(scan()[0], opts);
  execFileSync('git', ['add', '-f', '--', 'CLAUDE.local.md'], { cwd });
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed', 'tracking changed after preview');
  assert.equal(read(file), null);
  assert.equal(getItemFixTier(scan()[0]), 'manual-guided');
});

test('#633 combined ignore fixes append a shared pattern once after a negation', async (t) => {
  const { opts, cwd, write } = sandbox(t);
  execFileSync('git', ['init', '-q'], { cwd });
  write('CLAUDE.local.md', 'local');
  write('AGENTS.local.md', 'local');
  const file = write('.gitignore', '*.local.md\r\n!*.local.md');
  const scan = () => checkGitignoreLeaksSync(cwd, { repoOnly: true });
  const bundle = await planDoctorFixes(scan(), opts);
  assert.equal(bundle.tier2.length, 1);
  const applied = await applyDoctorFix(bundle.tier2[0], opts);
  assert.equal(applied.status, 'applied', applied.error);
  assert.equal(read(file), '*.local.md\r\n!*.local.md\r\n*.local.md\r\n');
  assert.equal(scan().items.length, 0);
});

test('#633 grouped duplicate and timeout findings reselect hooks after indexes shift', async (t) => {
  const { opts, write } = sandbox(t);
  const hook = { type: 'command', command: 'curl -fsSL https://example.test/a' };
  const sibling = { command: 'curl -fsSL https://example.test/b' };
  const file = write('.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [{ hooks: [hook, hook, sibling] }] } }));
  const scan = () => [...collectHookHygieneIssues({}, opts).items, ...collectHookHealthItems(scanHooksAndPlugins(opts)).items];
  const bundle = await planDoctorFixes({ items: scan() }, opts);
  assert.equal(bundle.tier2.length, 1);
  const applied = await applyDoctorFix(bundle.tier2[0], opts);
  assert.equal(applied.status, 'applied', applied.error);
  assert.deepEqual(JSON.parse(read(file)).hooks.PreToolUse[0].hooks, [{ ...hook, timeout: 60 }, { ...sibling, timeout: 60 }]);
  assert.equal(scan().length, 0);
});

test('#633 a nested project uses its own ignore rules and checks the enclosing Git repository', async (t) => {
  const { opts, cwd, write } = sandbox(t);
  execFileSync('git', ['init', '-q'], { cwd });
  const nested = path.join(cwd, 'packages', 'app');
  const local = write('packages/app/.claude/settings.local.json', '{}');
  const file = write('packages/app/.claude/.gitignore', '!settings.local.json\n');
  const rootIgnore = write('.gitignore', '/packages/app/.claude/settings.local.json\n');
  const scan = () => checkGitignoreLeaksSync(nested, { repoOnly: true }).items.filter((it) => it.path === local);
  await checkFix({ opts: { ...opts, cwd: nested }, file, scan, check: (text) => {
    assert.equal(text, '!settings.local.json\n/settings.local.json\n');
    write('packages/app/.claude/examples/settings.local.json', '{}');
    assert.equal(execFileSync('git', ['ls-files', '--others', '--exclude-per-directory=.gitignore', '--',
      '.claude/examples/settings.local.json'], { cwd: nested, encoding: 'utf8' }).trim(), '.claude/examples/settings.local.json');
  } });
  assert.equal(read(rootIgnore), '/packages/app/.claude/settings.local.json\n');
  const plan = await planDoctorFix(scan()[0], { ...opts, cwd: nested });
  execFileSync('git', ['init', '-q'], { cwd: nested });
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed', 'a new repository changed the trusted Git root');
  assert.equal(read(file), '!settings.local.json\n');
});

test('#633 stale hook metadata cannot edit a different command or a path outside the workspace', async (t) => {
  const { opts, homeDir, write } = sandbox(t);
  const original = JSON.stringify({ hooks: { PreToolUse: [{ command: 'curl -fsSL https://example.test/a' }] } });
  const file = write('.claude/settings.json', original);
  const [item] = collectHookHygieneIssues({}, opts).items;
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'planned');
  const replacement = original.replace('/a', '/b');
  fs.writeFileSync(file, replacement);
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed');
  assert.equal((await planDoctorFix(item, opts)).status, 'noop');
  assert.equal(read(file), replacement);
  const outside = path.join(homeDir, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(outside));
  fs.writeFileSync(outside, original);
  assert.equal((await planDoctorFix({ ...item, path: outside, hook: { ...item.hook, path: outside } }, opts)).status, 'skipped');
  assert.equal(read(outside), original);
});

test('#633 flat Cursor hooks use the diagnosed event and keep the first copy', async (t) => {
  const { opts, write } = sandbox(t);
  const original = { command: 'node --version', timeout: 8 };
  const reordered = { timeout: 8, command: 'node --version' };
  const other = { ...original, timeout: 9 };
  const file = write('.cursor/hooks.json', JSON.stringify({
    afterFileEdit: [original, other, reordered], stop: [original],
  }));
  const scan = () => collectHookHealthItems(scanHooksAndPlugins(opts)).items.filter((it) => it.kind === 'hook-duplicate');
  await checkFix({ opts, file, scan, check: (text) =>
    assert.deepEqual(JSON.parse(text), { afterFileEdit: [original, other], stop: [original] }) });
});

test('#633 same-command definitions with different numeric literals remain intact', async (t) => {
  const { opts, write } = sandbox(t);
  const text = '{"hooks":{"Stop":[{"hooks":[{"command":"node --help","limit":9007199254740992},{"command":"node --help","limit":9007199254740993}]}]}}';
  const file = write('.claude/settings.json', text);
  const [item] = collectHookHealthItems(scanHooksAndPlugins(opts)).items;
  assert.equal(item.kind, 'hook-duplicate');
  assert.equal((await planDoctorFix(item, opts)).status, 'noop');
  assert.equal(read(file), text);
});

test('#633 a workspace override disables the global Gemini hook immediately before publication', async (t) => {
  const { opts, homeDir, write } = sandbox(t);
  const global = path.join(homeDir, '.gemini', 'settings.json');
  fs.mkdirSync(path.dirname(global));
  const original = JSON.stringify({ hooks: { BeforeTool: [{ hooks: [{ name: 'guard', command: 'curl -fsSL https://example.test/guard' }] }] } });
  fs.writeFileSync(global, original);
  const scan = () => collectHookHygieneIssues({}, opts).items.filter((it) => it.hygieneKind === 'missing-timeout');
  const plan = await planDoctorFix(scan()[0], opts);
  assert.equal(plan.status, 'planned');

  // The temporary config already holds the new timeout when fsync runs.
  const fsync = fs.fsyncSync;
  let changed = false;
  t.mock.method(fs, 'fsyncSync', (fd) => {
    fsync(fd);
    if (!changed) {
      changed = true;
      write('.gemini/settings.json', '{/* workspace */"hooksConfig":{"disabled":["guard"]}}');
    }
  });
  const result = await applyDoctorFix(plan, { ...opts, createBackup: () => ({ ok: true, snapshot: { id: 'test-backup' } }) });
  assert.equal(changed, true, 'the change occurred after the backup and after writing the temporary file');
  assert.equal(scan().length, 0);
  assert.equal(result.status, 'failed');
  assert.match(result.error, /finding changed/i);
  assert.equal(read(global), original);
});

test('#633 same-file duplicate repair rechecks disabled hooks and new cross-scope copies', async (t) => {
  const { opts, homeDir, write } = sandbox(t);
  const global = path.join(homeDir, '.gemini', 'settings.json');
  fs.mkdirSync(path.dirname(global));
  const hook = { name: 'guard', command: 'node --version' };
  const config = (hooks) => JSON.stringify({ hooks: { BeforeTool: [{ hooks }] } });
  const original = config([hook, hook]);
  fs.writeFileSync(global, original);
  const scan = () => collectHookHealthItems(scanHooksAndPlugins(opts)).items.filter((it) => it.kind === 'hook-duplicate');
  const plan = await planDoctorFix(scan()[0], opts);
  assert.equal(plan.status, 'planned');
  write('.gemini/settings.json', JSON.stringify({ hooksConfig: { enabled: false } }));
  assert.equal(scan().length, 0);
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed');
  write('.gemini/settings.json', config([hook]));
  assert.equal(getItemFixTier(scan()[0]), 'manual-guided');
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed');
  assert.equal(read(global), original);
});

test('#633 case-sensitive Git ignores the actual mixed-case local rule file', async (t) => {
  const { opts, cwd, write } = sandbox(t);
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['config', 'core.ignoreCase', 'false'], { cwd });
  const local = write('CLAUDE.LOCAL.MD', 'Private instructions');
  const file = write('.gitignore', '*.local.md\n');
  const scan = () => checkGitignoreLeaksSync(cwd, { repoOnly: true }).items.filter((it) => it.path === local);
  await checkFix({ opts, file, scan, check: (text) => {
    assert.equal(text, '*.local.md\n*.LOCAL.MD\n');
    assert.equal(execFileSync('git', ['-c', 'core.excludesFile=', 'check-ignore', '--', 'CLAUDE.LOCAL.MD'],
      { cwd, encoding: 'utf8' }).trim(), 'CLAUDE.LOCAL.MD');
  } });
});

test('#633 fixed-name settings use the on-disk spelling when the filesystem folds case', async (t) => {
  const { opts, cwd, write } = sandbox(t);
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['config', 'core.ignoreCase', 'false'], { cwd });
  const local = write('.CLAUDE/Settings.Local.Json', '{}');
  const scan = () => checkGitignoreLeaksSync(cwd, { repoOnly: true }).items.filter((it) => it.path === local);
  if (!fs.existsSync(path.join(cwd, '.claude', 'settings.local.json'))) {
    assert.equal(scan().length, 0, 'the harness cannot open the file by its fixed name');
    return;
  }
  const file = path.join(cwd, '.gitignore');
  await checkFix({ opts, file, scan, check: (text) => {
    assert.equal(text, '.CLAUDE/Settings.Local.Json\n');
    assert.equal(execFileSync('git', ['-c', 'core.excludesFile=', 'check-ignore', '--', '.CLAUDE/Settings.Local.Json'],
      { cwd, encoding: 'utf8' }).trim(), '.CLAUDE/Settings.Local.Json');
  } });
});
});

describe('doctor-creation-backup-633', () => {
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
});

describe('doctor-install-findings-633', () => {
const runDoctorDiagnostics = runDoctorDiagnostics__2;

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-finding-')));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'project');
  const configDir = path.join(root, 'hm');
  const bin = path.join(homeDir, 'bin');
  for (const dir of [cwd, configDir, bin]) fs.mkdirSync(dir, { recursive: true });
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const exe = path.join(bin, npm);
  fs.writeFileSync(exe, '', { mode: 0o700 });
  // A checkout-local package manager must never be selected.
  fs.writeFileSync(path.join(cwd, npm), '', { mode: 0o700 });
  const env = { HOME: homeDir, USERPROFILE: homeDir, PATH: [cwd, bin].join(path.delimiter), PATHEXT: '.CMD;.EXE' };
  const opts = { cwd, homeDir, configDir, env, offline: false, extraAllowedRoots: [cwd] };
  const manifest = (doc) => fs.writeFileSync(path.join(cwd, 'hm.json'), JSON.stringify({ schemaVersion: 1, ...doc }));
  const findings = (harnesses = []) => evaluateProjectManifest({
    manifestResult: discoverProjectManifest(cwd), cwd, harnesses, repoMcpServers: collectRepoMcpServers(cwd),
  }).items;
  return { opts, cwd, homeDir, exe, manifest, findings };
}

for (const kind of ['arch', 'arch-mismatch', 'project-harness-missing']) {
  test(kind + ' uses current catalog action, backs up settings, rescans and skips repeats', async (t) => {
    const { opts, homeDir, exe, manifest, findings } = sandbox(t);
    const arch = kind !== 'project-harness-missing';
    manifest({ harnesses: ['codex'] });
    const settings = path.join(homeDir, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, 'model = "original"\n');
    const action = { cmd: 'npm', args: ['install', '-g', '--cpu=arm64', '@openai/codex@latest'] };
    const harness = { id: 'codex', installed: arch, archMismatch: arch, hostArch: 'arm64', fixArchAction: action };
    const scanArch = () => runDoctorDiagnostics({ harnesses: [harness], configFiles: [], pathEnv: '', env: opts.env }).items.find((it) => it.kind === 'arch');
    const item = arch ? { ...scanArch(), kind, harness: { ...harness, fixArchAction: { cmd: 'npm', args: ['junk'] } } } : findings()[0];
    const current = () => ({ harnesses: [harness] });
    let calls = 0;
    const installer = async (h, _onLine, ctx) => {
      const act = h.fixArchAction || h.defaultInstall;
      assert.equal(act.cmd, exe);
      assert.deepEqual(act.args, arch ? action.args : ['install', '-g', '@openai/codex@latest']);
      assert.equal(ctx.cwd, homeDir);
      assert.ok(!(ctx.env.PATH || ctx.env.Path).split(path.delimiter).includes(opts.cwd));
      calls++;
      fs.writeFileSync(settings, 'model = "changed"\n');
      harness.installed = true;
      harness.archMismatch = false;
      return { ok: true };
    };
    Object.assign(opts, { scanHostHarnesses: current, fixHarnessArch: installer, installDiscoverHarness: installer });
    assert.equal(getItemFixTier(item), 'confirm-with-diff');
    const plan = await planDoctorFix(item, { ...opts, dryRun: true });
    assert.equal(plan.status, 'planned', JSON.stringify(plan));
    assert.match(plan.previewLines.join('\n'), /npm install/);
    assert.equal((await applyDoctorFix(plan, { ...opts, dryRun: true })).status, 'planned');
    assert.equal(calls, 0);
    const blocked = await applyDoctorFix(plan, { ...opts, snapshotBeforeMutation: () => ({ ok: false }) });
    assert.equal(blocked.status, 'failed');
    assert.equal(calls, 0);
    const result = await applyDoctorFix(plan, opts);
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.ok(result.backupId);
    assert.equal((await applyDoctorFix(plan, opts)).status, 'noop');
    assert.equal(calls, 1);
    assert.deepEqual(findings([harness]), []);
    if (arch) assert.equal(scanArch(), undefined);
    assert.equal(restoreBackupSnapshot(result.backupId, opts).ok, true);
    assert.equal(fs.readFileSync(settings, 'utf8'), 'model = "original"\n');
  });
}

test('MCP repair adds one requested server, keeps settings and restores the original bytes', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  manifest({ mcp: [{ name: 'calendar', scope: 'project', harness: 'gemini' }] });
  const source = path.join(cwd, 'hm.mcp.json');
  const target = path.join(cwd, '.gemini', 'settings.json');
  const canonical = { mcpServers: { calendar: { command: 'calendar' }, existing: { command: 'wrong' } } };
  fs.writeFileSync(source, JSON.stringify(canonical));
  fs.mkdirSync(path.dirname(target));
  const original = '{"mcpServers":{"existing":{"command":"keep","args":["private-positional"],"env":{"OPAQUE":"private-fixture-value"}}},"theme":"dark"}\n';
  fs.writeFileSync(target, original);
  const [item] = findings();
  assert.equal(getItemFixTier(item), 'confirm-with-diff');
  const plan = await planDoctorFix(item, { ...opts, dryRun: true });
  assert.equal(plan.status, 'planned', JSON.stringify(plan));
  assert.doesNotMatch(JSON.stringify(plan), /private-fixture-value|private-positional/);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  const blocked = await applyDoctorFix(plan, { ...opts, createBackup: () => ({ ok: false }) });
  assert.equal(blocked.status, 'failed');
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  const result = await applyDoctorFix(plan, opts);
  assert.equal(result.status, 'applied', JSON.stringify(result));
  const doc = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.deepEqual(doc.mcpServers.existing, JSON.parse(original).mcpServers.existing);
  assert.equal(doc.mcpServers.calendar.command, 'calendar');
  assert.equal(doc.theme, 'dark');
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(findings(), []);
  assert.equal((await planDoctorFix(item, opts)).status, 'noop');
  assert.equal(restoreBackupSnapshot(result.backupId, opts).ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
});

test('MCP creation rejects a changed source and rolls back a newly created config', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: 'cursor' }] });
  const source = path.join(cwd, 'hm.mcp.json');
  const setServer = (server) => fs.writeFileSync(source, JSON.stringify({ servers: { agenda: server } }));
  setServer({ command: 'agenda' });
  const plan = await planDoctorFix(findings()[0], opts);
  const target = path.join(cwd, '.cursor', 'mcp.json');
  assert.equal(plan.status, 'planned', JSON.stringify(plan));
  assert.equal(fs.existsSync(path.dirname(target)), false);
  setServer({ command: 'changed' });
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed');
  assert.equal(fs.existsSync(target), false);
  setServer({ command: 'agenda', env: { API_KEY: 'plain-fixture-value' } });
  assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
  setServer({ command: 'agenda' });
  const result = await applyDoctorFix(await planDoctorFix(findings()[0], opts), opts);
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(findings(), []);
  assert.equal(restoreBackupSnapshot(result.backupId, opts).ok, true);
  assert.equal(fs.existsSync(target), false);
});

test('manual MCP scopes, unknown harnesses and check-only architectures stay guided', async (t) => {
  const { cwd, manifest, findings } = sandbox(t);
  fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"agenda"}}}');
  for (const scope of ['user', 'global']) {
    manifest({ mcp: [{ name: 'agenda', scope }] });
    assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
  }
  manifest({ harnesses: ['unlisted'] });
  assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
  assert.equal(getItemFixTier({ kind: 'arch', harness: { id: 'codex', fixArchAction: { cmd: 'npm', isCheckOnly: true } } }), 'manual-guided');
});

test('architecture fix refuses stale package actions and a package outside the catalog', async (t) => {
  const { opts } = sandbox(t);
  const harness = { id: 'codex', installed: true, archMismatch: true, hostArch: 'arm64', activePath: path.join(opts.homeDir, 'first'),
    fixArchAction: { cmd: 'npm', args: ['install', '-g', '--cpu=arm64', '@openai/codex@latest'] } };
  const item = { kind: 'arch', key: 'arch:codex', harness };
  opts.scanHostHarnesses = () => ({ harnesses: [harness] });
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'planned');
  harness.activePath = path.join(opts.homeDir, 'second');
  let ran = false;
  opts.fixHarnessArch = () => { ran = true; };
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed');
  assert.equal(ran, false);
  harness.npmPrefix = opts.cwd;
  assert.equal((await planDoctorFix(item, opts)).status, 'skipped');
  harness.npmPrefix = null;
  harness.fixArchAction.args = ['install', '-g', 'unlisted@latest'];
  assert.equal((await planDoctorFix(item, opts)).status, 'skipped');
});

test('host writers invoke a fixture package manager and Doctor finds the installed binary', {
  skip: process.platform === 'win32' && 'fixture uses a POSIX executable shim',
}, async (t) => {
  const { opts, homeDir, exe, manifest, findings } = sandbox(t);
  const bin = path.dirname(exe);
  manifest({ harnesses: ['codex'] });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const marker = path.join(bin, 'codex');
  fs.writeFileSync(exe, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "fs.writeFileSync(" + JSON.stringify(marker) + ", '#!/usr/bin/env node\\n', {mode: 0o700});",
    "fs.appendFileSync(" + JSON.stringify(path.join(homeDir, 'calls')) + ", JSON.stringify(process.argv.slice(2)) + '\\n');",
  ].join('\n') + '\n');
  opts.discoveryRoots = { pathDirs: [bin], knownBinDirs: [] };
  opts.cacheDir = path.join(homeDir, 'cache');
  const [item] = findings();
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'planned', JSON.stringify(plan));
  assert.equal(fs.existsSync(marker), false);
  const installed = await applyDoctorFix(plan, opts);
  assert.equal(installed.status, 'applied', JSON.stringify(installed));
  // Test the native-architecture runner against the same isolated executable.
  const action = { cmd: 'npm', args: ['install', '-g', '--cpu=arm64', '@openai/codex@latest'] };
  const current = () => ({ id: 'codex', installed: true, activePath: marker, hostArch: 'arm64', fixArchAction: action,
    archMismatch: fs.readFileSync(path.join(homeDir, 'calls'), 'utf8').trim().split('\n').length === 1 });
  const archOpts = { ...opts, scanHostHarnesses: () => ({ harnesses: [current()] }) };
  const archPlan = await planDoctorFix({ kind: 'arch', key: 'arch:codex', harness: current() }, archOpts);
  assert.equal(archPlan.status, 'planned');
  assert.equal((await applyDoctorFix(archPlan, archOpts)).status, 'applied');
  assert.deepEqual(fs.readFileSync(path.join(homeDir, 'calls'), 'utf8').trim().split('\n').map((s) => JSON.parse(s)), [
    ['install', '-g', '@openai/codex@latest'], action.args,
  ]);
});

test('minimum version check probes only the fresh harness outside the checkout', {
  skip: process.platform === 'win32' && 'fixture uses POSIX executable shims',
}, async (t) => {
  const { opts, cwd, homeDir, manifest, findings } = sandbox(t);
  manifest({ harnesses: [{ id: 'codex', minVersion: '2.0.0' }] });
  const indicator = path.join(homeDir, 'version-probed');
  const bin = path.join(homeDir, 'bin');
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  let installed = false;
  let activePath = '';
  const writeCli = (dir, ver) => {
    activePath = path.join(dir, 'codex');
    fs.writeFileSync(activePath, '#!/usr/bin/env node\n' +
      'const fs = require("node:fs");\n' +
      'if (process.argv[2] !== "--version") process.exit(1);\n' +
      'fs.writeFileSync(' + JSON.stringify(indicator) + ', process.cwd());\n' +
      'console.log(' + JSON.stringify(ver) + ');\n', { mode: 0o700 });
  };
  opts.scanHostHarnesses = () => ({ harnesses: [{ id: 'codex', installed, installedVersion: 'unknown', activePath: installed ? activePath : null }] });
  opts.installDiscoverHarness = () => { installed = true; return { ok: true }; };
  const item = findings()[0];
  for (const [dir, version, expected] of [[bin, '2.1.0', 'applied'], [bin, '1.0.0', 'failed'], [cwd, '2.1.0', 'failed']]) {
    installed = false;
    activePath = '';
    const plan = await planDoctorFix(item, opts);
    assert.equal(plan.status, 'planned');
    writeCli(dir, version);
    const result = await applyDoctorFix(plan, opts);
    assert.equal(result.status, expected, JSON.stringify(result));
    if (dir === bin) {
      assert.equal(fs.readFileSync(indicator, 'utf8'), homeDir);
      fs.unlinkSync(indicator);
    } else {
      assert.equal(fs.existsSync(indicator), false);
    }
  }
});

test('MCP repair tries another listed or unrestricted harness when the first target is disabled or unsafe', async (t) => {
  for (const reason of ['disabled', 'invalid']) {
    for (const any of [true, false]) {
      const { opts, cwd, manifest, findings } = sandbox(t);
      manifest({ mcp: [{ name: 'agenda', scope: 'project', ...(any ? {} : { harness: ['claude', 'gemini'] }) }] });
      fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"agenda"}}}');
      const first = path.join(cwd, '.mcp.json');
      if (reason === 'disabled') {
        fs.mkdirSync(path.join(cwd, '.claude'));
        fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), '{"disabledMcpjsonServers":["agenda"]}');
      } else {
        fs.writeFileSync(first, '{bad');
      }
      const item = findings()[0];
      assert.equal(getItemFixTier(item), 'confirm-with-diff');
      const plan = await planDoctorFix(item, opts);
      assert.equal(plan.targetPath, path.join(cwd, '.gemini', 'settings.json'));
      assert.equal((await applyDoctorFix(plan, opts)).status, 'applied');
      assert.deepEqual(findings(), []);
      if (reason === 'invalid') assert.equal(fs.readFileSync(first, 'utf8'), '{bad');
      else assert.equal(fs.existsSync(first), false);
    }
  }
});

test('MCP repair stops when another eligible harness satisfies the requirement after preview', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: ['claude', 'gemini'] }] });
  fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"test-server"}}}');
  const plan = await planDoctorFix(findings()[0], opts);
  assert.equal(plan.targetPath, path.join(cwd, '.mcp.json'));
  fs.mkdirSync(path.join(cwd, '.gemini'));
  fs.writeFileSync(path.join(cwd, '.gemini', 'settings.json'), '{"mcpServers":{"agenda":{"command":"test-server"}}}');
  const result = await applyDoctorFix(plan, opts);
  assert.equal(result.status, 'failed');
  assert.equal(result.backupId, null);
  assert.equal(fs.existsSync(plan.targetPath), false);
  assert.deepEqual(findings(), []);
});

test('MCP repair selects only a target that preserves the server working directory', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"agenda","cwd":"./calendar"}}}');
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: 'opencode' }] });
  assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: ['opencode', 'cursor'] }] });
  const plan = await planDoctorFix(findings()[0], opts);
  const target = path.join(cwd, '.cursor', 'mcp.json');
  assert.equal(plan.targetPath, target);
  assert.equal((await applyDoctorFix(plan, opts)).status, 'applied');
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).mcpServers.agenda.cwd, './calendar');
  assert.equal(fs.existsSync(path.join(cwd, 'opencode.json')), false);
  assert.deepEqual(findings(), []);
});

test('MCP repair declines ambiguous canonical keys before assigning a fix tier', (t) => {
  const { cwd, manifest, findings } = sandbox(t);
  manifest({ mcp: [{ name: 'agenda', scope: 'project' }] });
  for (const source of [
    '{"servers":{"agenda":{"command":"one"}},"servers":{"agenda":{"command":"two"}}}',
    '{"servers":{"agenda":{"command":"one"},"agenda":{"command":"two"}}}',
    '{"servers":{"agenda":{"command":"one","comm\\u0061nd":"two"}}}',
  ]) {
    fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), source);
    assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
  }
});

test('an any-scope MCP requirement sees a new user config before writing a project config', async (t) => {
  const { opts, cwd, homeDir, manifest, findings } = sandbox(t);
  fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"agenda"}}}');
  manifest({ mcp: [{ name: 'agenda', scope: 'any', harness: ['gemini', 'claude'] }] });
  const item = findings()[0];
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'planned');
  fs.mkdirSync(path.join(homeDir, '.gemini'));
  fs.writeFileSync(path.join(homeDir, '.gemini', 'settings.json'), '{"mcpServers":{"agenda":{"command":"agenda"}}}');
  assert.equal((await planDoctorFix(item, opts)).status, 'noop');
  const result = await applyDoctorFix(plan, opts);
  assert.equal(result.status, 'failed');
  assert.equal(result.backupId, null);
  assert.equal(fs.existsSync(plan.targetPath), false);
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: 'claude' }] });
  assert.equal((await planDoctorFix(findings()[0], opts)).status, 'planned');
});

test('concurrent harness installs satisfy a requirement only when the version reaches its minimum', async (t) => {
  const { opts, manifest, findings } = sandbox(t);
  manifest({ harnesses: [{ id: 'codex', minVersion: '2.0.0' }] });
  const item = findings()[0];
  let concurrent = null;
  opts.scanHostHarnesses = () => ({ harnesses: [{ id: 'codex', installed: !!concurrent, installedVersion: concurrent }] });
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'planned');
  let calls = 0;
  opts.installDiscoverHarness = () => { calls++; };
  for (const version of ['1.9.9', 'unknown', '2.0.0']) {
    concurrent = version;
    const current = await planDoctorFix(item, opts);
    const result = await applyDoctorFix(plan, opts);
    if (version === '2.0.0') {
      assert.equal(current.status, 'noop');
      assert.equal(result.status, 'noop');
    } else {
      assert.equal(current.status, 'skipped');
      assert.equal(result.status, 'failed');
      assert.match(result.error, /minimum version 2\.0\.0/);
      assert.equal(result.backupId, null);
    }
  }
  assert.equal(calls, 0);
});

test('installer excludes exact checkout paths with trailing spaces and their physical aliases', {
  skip: process.platform === 'win32' && 'fixture uses POSIX directory names',
}, async (t) => {
  const { opts, cwd, exe } = sandbox(t);
  const checkout = cwd + ' ';
  fs.mkdirSync(checkout);
  const local = path.join(checkout, 'bin');
  fs.mkdirSync(local);
  fs.writeFileSync(path.join(local, 'npm'), '', { mode: 0o700 });
  const alias = path.join(path.dirname(cwd), 'linked-bin');
  fs.symlinkSync(local, alias);
  const { resolveStandaloneInstallerCommand } = await import('../../src/utilities.js');
  const env = { ...opts.env, PATH: [local, alias, path.dirname(exe)].join(':') };
  for (const roots of [{ cwd: checkout, processCwd: cwd }, { cwd, processCwd: checkout }]) {
    const result = resolveStandaloneInstallerCommand('npm', { ...opts, ...roots, env });
    assert.equal(result.path, exe);
    assert.deepEqual(result.env.PATH.split(':'), [path.dirname(exe)]);
  }
});

test('Doctor withholds canonical servers with unsupported restrictions or overlapping aliases', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: 'gemini' }] });
  const canonical = path.join(cwd, 'hm.mcp.json');
  const source = (extra) => fs.writeFileSync(canonical, JSON.stringify({ servers: {
    agenda: { command: 'agenda', ...extra }, unrelated: { command: 'other', includeTools: ['read'] },
  } }));
  source({});
  const plan = await planDoctorFix(findings()[0], opts);
  assert.equal(plan.status, 'planned');
  for (const restriction of [{ includeTools: ['read'] }, { unknownField: false }, { env: {}, environment: { ACCESS: 'read' } }]) {
    source(restriction);
    assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
    const applied = await applyDoctorFix(plan, opts);
    assert.equal(applied.status, 'failed');
    assert.equal(applied.backupId, null);
    assert.equal(fs.existsSync(plan.targetPath), false);
  }
});

test('strict MCP targets refuse JSONC but an eligible OpenCode config keeps its comments', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"agenda"}}}');
  for (const [id, rel] of [['claude', '.mcp.json'], ['gemini', '.gemini/settings.json'], ['cursor', '.cursor/mcp.json']]) {
    const target = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: id }] });
    for (const invalid of ['{ /* note */ "setting": true }', '{"setting": true,}']) {
      fs.writeFileSync(target, invalid);
      assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
      assert.equal(fs.readFileSync(target, 'utf8'), invalid);
    }
  }
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: ['claude', 'opencode'] }] });
  const target = path.join(cwd, 'opencode.json');
  fs.writeFileSync(target, '{ /* saved */ "setting": true, }');
  const plan = await planDoctorFix(findings()[0], opts);
  assert.equal(plan.targetPath, target);
  assert.equal((await applyDoctorFix(plan, opts)).status, 'applied');
  assert.match(fs.readFileSync(target, 'utf8'), /\/\* saved \*\//);
  assert.deepEqual(findings(), []);
});

test('Claude disabled MCP names ignore surrounding whitespace and case', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"agenda"}}}');
  fs.mkdirSync(path.join(cwd, '.claude'));
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: 'claude' }] });
  const plan = await planDoctorFix(findings()[0], opts);
  assert.equal(plan.status, 'planned');
  fs.writeFileSync(path.join(cwd, '.claude/settings.local.json'), '{"disabledMcpjsonServers":[" AGENDA "]}');
  assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed');
  assert.equal(fs.existsSync(path.join(cwd, '.mcp.json')), false);
});
});

describe('doctor-instruction-fixes-633', () => {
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
});

describe('doctor-mcp-insertion-633', () => {
function edit(t, harness) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mcp-insert-')));
  t.after(() => rmTemp(root));
  fs.writeFileSync(path.join(root, 'hm.mcp.json'), '{"servers":{"new":{"command":"hello"}}}');
  const req = { name: 'new', scope: 'project', harnesses: [harness] };
  return missingMcpSyncSpec(root, req, readProjectMcpSource(root)).transform;
}

test('#633 insert one MCP server without changing JSON literals or formatting', (t) => {
  const transform = edit(t, 'gemini');
  const original = '\uFEFF{\r\n "n":9007199254740993, "mcpServers":{"old":{"command":"keep","extra":2e+100}}\r\n}';
  const updated = transform(original);
  assert.equal(updated, original.replace('"mcpServers":{', '"mcpServers":{"new": {"command":"hello"},'));
  assert.equal(transform(updated), null);
});

test('#633 add the OpenCode MCP map to JSONC without touching comments or trailing commas', (t) => {
  const transform = edit(t, 'opencode');
  const original = '{\r\n  // keep this comment with the existing field\r\n  "custom":9007199254740993, /* } */\r\n}\r\n';
  const updated = transform(original);
  assert.ok(updated.endsWith(original.slice(1)));
  assert.deepEqual(parseJsoncSafe(updated).mcp.new.command, ['hello']);
  assert.equal(transform(updated), null);
  const emptyMap = '{ "mcp": {\r\n    /* empty */\r\n  }, "untouched": true }';
  const populated = transform(emptyMap);
  assert.ok(populated.endsWith(emptyMap.slice(emptyMap.indexOf('{', 1) + 1)));
  assert.deepEqual(parseJsoncSafe(populated).mcp.new.command, ['hello']);
  for (const ambiguous of ['{"mcp":{},"mcp":{}}', '{"mcp":{"old":{},"old":{}}}', '{"mcp":[]}']) {
    assert.throws(() => transform(ambiguous));
  }
});

test('#633 append exactly one TOML table after original bytes and refuse incompatible definitions', (t) => {
  const transform = edit(t, 'codex');
  const original = '\uFEFFmodel = "gpt"  # keep\r\n\r\n\r\n[features]\r\nnumber = 9007199254740993';
  const updated = transform(original);
  assert.equal(updated, original + '\r\n\r\n' + transform('').replace(/\n/g, '\r\n'));
  assert.equal(transform(updated), null);
  assert.equal(transform('[mcp_servers."new".custom]\nflags = true\n'), null);
  for (const ambiguous of [
    '[[mcp_servers]]\ncommand = "keep"\n',
    'mcp_servers = { other = { command = "keep" } }\n',
    'mcp_servers.new = { command = "keep" }\n',
    '[mcp_servers]\nnew = { command = "keep" }\n',
    'model = """open\n',
  ]) {
    assert.throws(() => transform(ambiguous));
  }
});
});

describe('doctor-dup-paragraph-fixer-459', () => {
const PARA = 'Always run the full test suite before you commit any change to this repository.';
const PARA2 = 'Never force push to the main branch without explicit approval from a maintainer.';

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dup459-')));
  t.after(() => rmTemp(root));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'work', 'repo');
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const configDir = path.join(root, 'config');
  const opts = { cwd, homeDir: home, configDir };
  const at = (rel) => (rel.startsWith('~/') ? path.join(home, rel.slice(2)) : path.join(cwd, rel));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
    fs.writeFileSync(at(rel), text);
  };
  const read = (rel) => fs.readFileSync(at(rel), 'utf8');
  const dups = () => auditRulesBudget({ homeDir: home, cwd }).duplicateParagraphs;
  const items = () =>
    runDoctorDiagnostics({ harnesses: [], homeDir: home, cwd, pathEnv: '', env: {} }).items.filter((it) =>
      it.key.startsWith('instruction-hygiene:duplicate-paragraph:')
    );
  /** Plan + apply the first finding; returns the applied result. */
  const fix = async (extra = {}) => {
    const plan = await planDoctorFix(items()[0], { ...opts, ...extra });
    assert.equal(plan.status, 'planned', plan.reason || plan.error);
    const res = await applyDoctorFix(plan, { ...opts, ...extra });
    assert.equal(res.status, 'applied', res.error);
    assert.ok(res.backupId, 'pre-mutation backup id');
    return { plan, res };
  };
  return { root, home, cwd, opts, at, write, read, dups, items, fix };
}

// ── Classification ──────────────────────────────────────────────────────────

test('workspace CLAUDE.md + AGENTS.md without import is a maintenance duplicate (info)', (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `# Claude\n\n${PARA}\n`);
  sb.write('AGENTS.md', `# Agents\n\n${PARA}\n`);
  const [dup] = sb.dups();
  assert.equal(dup.classification, 'maintenance-duplicate');
  assert.deepEqual([...dup.consumers].sort(), ['claude', 'codex']);
  assert.equal(dup.sameFile, false);
  assert.deepEqual(
    dup.occurrences.map((o) => [path.basename(o.path), o.lineStart, o.lineEnd, o.harnessIds]),
    [
      ['CLAUDE.md', 3, 3, ['claude']],
      ['AGENTS.md', 3, 3, ['codex']],
    ]
  );
  const [item] = sb.items();
  assert.equal(item.severity, 'info');
  assert.equal(item.duplicateParagraph.hash, dup.hash);
  assert.equal(getItemFixTier(item), 'confirm-with-diff');
  assert.equal(isItemAutoFixable(item), true);
});

test('import, global+project, and same-file duplicates are double-load (warn)', (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `@AGENTS.md\n\n${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  assert.equal(sb.dups()[0].classification, 'double-load');
  assert.equal(sb.items()[0].severity, 'warn');

  const g = sandbox(t);
  g.write('~/.codex/AGENTS.md', `${PARA}\n`);
  g.write('AGENTS.md', `${PARA}\n`);
  assert.equal(g.dups()[0].classification, 'double-load');

  const s = sandbox(t);
  s.write('AGENTS.md', `${PARA}\n\n${PARA}\n`);
  const [dup] = s.dups();
  assert.equal(dup.classification, 'double-load');
  assert.equal(dup.sameFile, true);
  assert.equal(dup.files.length, 1);
  assert.equal(dup.occurrences.length, 2);
});

test('global files for three different harnesses are a maintenance duplicate', (t) => {
  const sb = sandbox(t);
  for (const f of ['~/.claude/CLAUDE.md', '~/.codex/AGENTS.md', '~/.gemini/GEMINI.md']) sb.write(f, `${PARA}\n`);
  const [dup] = sb.dups();
  assert.equal(dup.classification, 'maintenance-duplicate');
  assert.deepEqual([...dup.consumers].sort(), ['claude', 'codex', 'gemini']);
});

// ── Markdown structure protection ───────────────────────────────────────────

test('scanner ignores code, tables, lists, quotes, frontmatter, comments and managed regions', () => {
  const protectedText = [
    '---',
    `description: ${PARA}`,
    '---',
    '```',
    PARA,
    '',
    PARA,
    '```',
    '',
    `    ${PARA}`,
    '',
    `- ${PARA}`,
    '',
    `  ${PARA}`,
    '',
    `> ${PARA}`,
    '',
    `| ${PARA} |`,
    '| --- |',
    '',
    '<!--',
    PARA,
    '-->',
    '',
    '<!-- hm-managed: start -->',
    PARA,
    '<!-- hm-managed: end -->',
    '',
    `## ${PARA}`,
    '',
  ].join('\n');
  assert.deepEqual(scanProseParagraphs(protectedText), []);
  assert.deepEqual(scanProseParagraphs(`<!-- hm-managed: source=AGENTS.md -->\n\n${PARA}\n`), []);
  const [p] = scanProseParagraphs(`﻿# H\r\n\r\n${PARA}\r\n`);
  assert.equal(p.raw, PARA);
  assert.equal(p.lineStart, 3);
  assert.equal(p.byteEnd - p.byteStart, PARA.length + 2);
});

test('fixer leaves protected copies untouched', async (t) => {
  const sb = sandbox(t);
  const keep = `\`\`\`\n${PARA}\n\`\`\`\n\n- ${PARA}\n\n> ${PARA}\n`;
  sb.write('CLAUDE.md', `@AGENTS.md\n\n${PARA}\n\n${keep}`);
  sb.write('AGENTS.md', `${PARA}\n`);
  await sb.fix();
  assert.equal(sb.read('CLAUDE.md'), `@AGENTS.md\n\n${keep}`);
});

// ── Workspace CLAUDE.md / GEMINI.md + AGENTS.md ─────────────────────────────

test('CLAUDE.md that imports AGENTS.md: strips only the redundant paragraph; idempotent; backed up', async (t) => {
  const sb = sandbox(t);
  const original = `@AGENTS.md\n\n${PARA}\n\nClaude only: prefer the Task tool for broad searches.\n`;
  sb.write('CLAUDE.md', original);
  sb.write('AGENTS.md', `${PARA}\n`);
  const item = sb.items()[0];
  const { plan } = await sb.fix();
  assert.match(plan.diffText, /^-Always run the full test suite/m);
  assert.match(plan.summary, /claude 2 -> 1/);
  assert.equal(sb.read('CLAUDE.md'), '@AGENTS.md\n\nClaude only: prefer the Task tool for broad searches.\n');
  assert.equal(sb.read('AGENTS.md'), `${PARA}\n`);
  assert.deepEqual(sb.items(), []);
  assert.equal((await planDoctorFix(item, sb.opts)).status, 'noop');
});

test('CLAUDE.md without import becomes a thin shim, keeping unique sections', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n\n${PARA2}\n\n## Claude\n\nUse plan mode for any change that touches more than three files.\n`);
  sb.write('AGENTS.md', `${PARA}\n\n${PARA2}\n`);
  const bundle = await planDoctorFixes({ items: sb.items() }, sb.opts);
  assert.equal(bundle.tier2.length, 1, 'both findings combine into one plan');
  assert.equal((await applyDoctorFix(bundle.tier2[0], sb.opts)).status, 'applied');
  assert.equal(
    sb.read('CLAUDE.md'),
    '@AGENTS.md\n\n## Claude\n\nUse plan mode for any change that touches more than three files.\n'
  );
  assert.deepEqual(sb.items(), []);
});

test('GEMINI.md consolidates to @./AGENTS.md, or strips when it already imports', async (t) => {
  const sb = sandbox(t);
  sb.write('GEMINI.md', `${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  await sb.fix();
  assert.equal(sb.read('GEMINI.md'), '@./AGENTS.md\n');

  sb.write('GEMINI.md', `@./AGENTS.md\n\n${PARA}\n\nGemini only note.\n`);
  await sb.fix();
  assert.equal(sb.read('GEMINI.md'), '@./AGENTS.md\n\nGemini only note.\n');
});

test('GEMINI.md is not pointed at an AGENTS.md that resolves outside the project', { skip: process.platform === 'win32' }, async (t) => {
  const sb = sandbox(t);
  const outside = path.join(sb.home, 'shared.md');
  fs.writeFileSync(outside, `${PARA}\n`);
  fs.symlinkSync(outside, sb.at('AGENTS.md'));
  sb.write('GEMINI.md', `${PARA}\n`);
  const [item] = sb.items();
  assert.ok(item);
  const plan = await planDoctorFix(item, sb.opts);
  assert.equal(plan.status, 'skipped');
  assert.equal(sb.read('GEMINI.md'), `${PARA}\n`);
});

test('CRLF, BOM, frontmatter and missing final newline are preserved', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `﻿---\r\nname: x\r\n---\r\n${PARA}\r\n\r\nUnique Claude line.\r\n`);
  sb.write('AGENTS.md', `${PARA}\r\n`);
  await sb.fix();
  assert.equal(sb.read('CLAUDE.md'), '﻿---\r\nname: x\r\n---\r\n@AGENTS.md\r\n\r\nUnique Claude line.\r\n');

  const n = sandbox(t);
  n.write('CLAUDE.md', `@AGENTS.md\r\n\r\nUnique.\r\n\r\n${PARA}`);
  n.write('AGENTS.md', PARA);
  await n.fix();
  assert.equal(n.read('CLAUDE.md'), '@AGENTS.md\r\n\r\nUnique.');
});

test('apply aborts when a file changed after the preview', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `@AGENTS.md\n\n${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  const plan = await planDoctorFix(sb.items()[0], sb.opts);
  sb.write('AGENTS.md', 'The shared rule is gone now.\n');
  const res = await applyDoctorFix(plan, sb.opts);
  assert.equal(res.status, 'failed');
  assert.match(res.error, /changed on disk/);
  assert.equal(sb.read('CLAUDE.md'), `@AGENTS.md\n\n${PARA}\n`);
});

test('apply aborts without writing when the backup fails', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  const plan = await planDoctorFix(sb.items()[0], sb.opts);
  const res = await applyDoctorFix(plan, { ...sb.opts, createBackup: () => ({ ok: false, error: 'disk full' }) });
  assert.equal(res.status, 'failed');
  assert.equal(sb.read('CLAUDE.md'), `${PARA}\n`);
});

// ── Delete CLAUDE.md opt-in ─────────────────────────────────────────────────

test('delete-claude is explicit, version gated, and never drops unique content', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  const [item] = sb.items();
  const del = { ...sb.opts, dupMode: 'delete-claude' };
  assert.equal((await planDoctorFix(item, del)).status, 'skipped', 'unknown Claude version');
  assert.equal((await planDoctorFix(item, { ...del, claudeVersion: '2.1.200' })).status, 'skipped');

  sb.write('CLAUDE.md', `${PARA}\n\nUnique.\n`);
  assert.match((await planDoctorFix(item, { ...del, claudeVersion: '2.1.300' })).reason, /content that AGENTS\.md does not/);

  sb.write('CLAUDE.md', `${PARA}\n`);
  await sb.fix({ dupMode: 'delete-claude', claudeVersion: '2.1.277' });
  assert.equal(fs.existsSync(sb.at('CLAUDE.md')), false);
});

for (const name of ['CLAUDE.md', 'CLAUDE.local.md']) {
  test(`delete-claude refuses when an ancestor ${name} would suppress AGENTS.md`, async (t) => {
    const sb = sandbox(t);
    sb.write('CLAUDE.md', `${PARA}\n`);
    sb.write('AGENTS.md', `${PARA}\n`);
    fs.writeFileSync(path.join(sb.root, 'work', name), 'ancestor\n');
    const plan = await planDoctorFix(sb.items()[0], { ...sb.opts, dupMode: 'delete-claude', claudeVersion: '2.1.300' });
    assert.equal(plan.status, 'skipped');
    assert.match(plan.reason, /would stop Claude Code/);
    assert.ok(fs.existsSync(sb.at('CLAUDE.md')));
  });
}

test('delete-claude rechecks for an ancestor CLAUDE.md at apply time', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  const del = { ...sb.opts, dupMode: 'delete-claude', claudeVersion: '2.1.300' };
  const plan = await planDoctorFix(sb.items()[0], del);
  assert.equal(plan.status, 'planned');
  fs.writeFileSync(path.join(sb.root, 'work', 'CLAUDE.md'), 'ancestor\n');
  const res = await applyDoctorFix(plan, del);
  assert.equal(res.status, 'failed');
  assert.match(res.error, /would stop Claude Code/);
  assert.ok(fs.existsSync(sb.at('CLAUDE.md')));
});

test('no manual-review warning when the shim removes separated repeats', async (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n\n## Other\n\n${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  const plan = await planDoctorFix(sb.items()[0], sb.opts);
  assert.equal(plan.status, 'planned');
  assert.ok(!(plan.warnings || []).some((w) => /manual review/.test(w)));
});

// ── Global + project ────────────────────────────────────────────────────────

test('global + project: strips the project copy and preserves global by default (#736)', async (t) => {
  const sb = sandbox(t);
  sb.write('~/.codex/AGENTS.md', `${PARA}\n\nGlobal only.\n`);
  sb.write('AGENTS.md', `${PARA}\n\nProject only.\n`);
  const { plan } = await sb.fix();
  assert.equal(plan.stripChoice, true);
  assert.equal(sb.read('~/.codex/AGENTS.md'), `${PARA}\n\nGlobal only.\n`);
  assert.equal(sb.read('AGENTS.md'), 'Project only.\n');
  assert.deepEqual(sb.items(), []);
});

test('global + project: the global copy can be stripped explicitly', async (t) => {
  const sb = sandbox(t);
  sb.write('~/.claude/CLAUDE.md', `${PARA}\n\nGlobal only.\n`);
  sb.write('CLAUDE.md', `${PARA}\n`);
  const { plan } = await sb.fix({ dupStrip: 'global' });
  assert.ok(plan.warnings.some((w) => /Other projects/.test(w)));
  assert.equal(sb.read('~/.claude/CLAUDE.md'), 'Global only.\n');
  assert.equal(sb.read('CLAUDE.md'), `${PARA}\n`);
});

// ── Global cross-harness ────────────────────────────────────────────────────

const GLOBALS = ['~/.claude/CLAUDE.md', '~/.codex/AGENTS.md', '~/.gemini/GEMINI.md'];

function globalDupItem(sb) {
  const [dup] = sb.dups();
  assert.ok(dup, 'expected auditRulesBudget to record cross-harness duplicate');
  return {
    ...buildDuplicateParagraphFinding(dup),
    key: `instruction-hygiene:duplicate-paragraph:${dup.hash}`,
    kind: 'instruction-hygiene',
    path: dup.files[0],
  };
}

test('global cross-harness: Doctor does not emit false positive; direct fixer refuses with guidance', async (t) => {
  const sb = sandbox(t);
  for (const f of GLOBALS) sb.write(f, `${PARA}\n`);
  assert.deepEqual(sb.items(), [], 'Doctor suppresses cross-harness global maintenance duplicates');
  const item = globalDupItem(sb);
  assert.equal(getItemFixTier(item), 'manual-guided');
  assert.equal(isItemAutoFixable(item), false);
  const plan = await planDoctorFix(item, sb.opts);
  assert.equal(plan.status, 'skipped');
  assert.match(plan.manualGuidance, /rejects external imports/);
  for (const f of GLOBALS) assert.equal(sb.read(f), `${PARA}\n`);
});

test('global cross-harness: opt-in symlink consolidation with Cowork caveat', { skip: process.platform === 'win32' }, async (t) => {
  const sb = sandbox(t);
  for (const f of GLOBALS) sb.write(f, `${PARA}\n`);
  const item = globalDupItem(sb);
  const plan = await planDoctorFix(item, { ...sb.opts, dupMode: 'symlink' });
  assert.equal(plan.status, 'planned', plan.reason || plan.error);
  const res = await applyDoctorFix(plan, { ...sb.opts, dupMode: 'symlink' });
  assert.equal(res.status, 'applied', res.error);
  assert.ok(plan.warnings.some((w) => /Cowork/.test(w)));
  for (const f of ['~/.claude/CLAUDE.md', '~/.gemini/GEMINI.md']) {
    assert.ok(fs.lstatSync(sb.at(f)).isSymbolicLink(), f);
    assert.equal(sb.read(f), `${PARA}\n`);
  }
  assert.equal((await planDoctorFix(item, { ...sb.opts, dupMode: 'symlink' })).status, 'noop');
});

test('global cross-harness: symlink refused on partial overlap or without symlink support', async (t) => {
  const sb = sandbox(t);
  sb.write('~/.claude/CLAUDE.md', `${PARA}\n\nClaude extra.\n`);
  sb.write('~/.codex/AGENTS.md', `${PARA}\n`);
  const partial = await planDoctorFix(globalDupItem(sb), { ...sb.opts, dupMode: 'symlink' });
  assert.equal(partial.status, 'skipped');
  assert.match(partial.reason, /Partial overlap/);

  sb.write('~/.claude/CLAUDE.md', `${PARA}\n`);
  const denied = await planDoctorFix(globalDupItem(sb), {
    ...sb.opts,
    dupMode: 'symlink',
    symlinkSync: () => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    },
  });
  assert.equal(denied.status, 'skipped');
  assert.match(denied.reason, /cannot create file symlinks/);
});

// ── Same file ───────────────────────────────────────────────────────────────

test('same-file adjacent repeat: keeps the first occurrence', async (t) => {
  const sb = sandbox(t);
  sb.write('AGENTS.md', `# H\n\n${PARA}\n\n${PARA}\n\n${PARA}\n\nTail.\n`);
  await sb.fix();
  assert.equal(sb.read('AGENTS.md'), `# H\n\n${PARA}\n\nTail.\n`);
  assert.deepEqual(sb.items(), []);
});

for (const [label, between] of [
  ['another heading', '\n\n## Other\n\n'],
  ['a code block', '\n\n```\nx\n```\n\n'],
  ['short prose', '\n\nShort.\n\n'],
]) {
  test(`same-file repeat separated by ${label} is left for manual review`, async (t) => {
    const sb = sandbox(t);
    const text = `${PARA}${between}${PARA}\n`;
    sb.write('AGENTS.md', text);
    const plan = await planDoctorFix(sb.items()[0], sb.opts);
    assert.equal(plan.status, 'skipped');
    assert.match(plan.reason, /manual review/);
    assert.equal(sb.read('AGENTS.md'), text);
  });
}

// ── Inspector ───────────────────────────────────────────────────────────────

test('Doctor Inspector shows preview, classification, harnesses and file:line', (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n`);
  sb.write('AGENTS.md', `# A\n\n${PARA}\n`);
  const out = stripAnsi([buildDoctorInspectorPanel({}, sb.items()[0], 100, 40)].flat().join('\n'));
  assert.match(out, /maintenance-duplicate/);
  assert.match(out, /claude, codex/);
  assert.match(out, /AGENTS\.md:3/);
  assert.match(out, /Always run the full test suite/);
});

// ── CLI integration ─────────────────────────────────────────────────────────

test('hm doctor --fix instruction-hygiene --yes applies once, then is a no-op', (t) => {
  const sb = sandbox(t);
  sb.write('CLAUDE.md', `${PARA}\n`);
  sb.write('AGENTS.md', `${PARA}\n`);
  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const run = () =>
    spawnSync(process.execPath, [bin, 'doctor', '--fix', 'instruction-hygiene', '--yes', '--json'], {
      cwd: sb.cwd,
      encoding: 'utf8',
      env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, CODEX_HOME: '', HM_CONFIG_DIR: sb.opts.configDir },
    });
  const first = run();
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.equal(sb.read('CLAUDE.md'), '@AGENTS.md\n');
  assert.equal(JSON.parse(first.stdout).applied.length, 1);
  const second = run();
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.equal(JSON.parse(second.stdout).applied.length, 0);
  assert.equal(sb.read('CLAUDE.md'), '@AGENTS.md\n');
});
});

describe('doctor-dup-paragraph-cross-harness-736', () => {
const PARA = 'Always run the full test suite before you commit any change to this repository.';
const LEAD_IN = 'Never perform any of the following destructive operations in this repository:';

function sandbox(t, { cwdInHome = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-dup736-')));
  t.after(() => rmTemp(root));
  const home = path.join(root, 'home');
  const cwd = cwdInHome ? home : path.join(root, 'work', 'repo');
  fs.mkdirSync(home, { recursive: true });
  if (!cwdInHome) fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  const configDir = path.join(root, 'config');
  const opts = { cwd, homeDir: home, configDir };
  const at = (rel) => (rel.startsWith('~/') ? path.join(home, rel.slice(2)) : path.join(cwd, rel));
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
    fs.writeFileSync(at(rel), text);
  };
  const read = (rel) => fs.readFileSync(at(rel), 'utf8');
  const dups = () => auditRulesBudget({ homeDir: home, cwd }).duplicateParagraphs;
  const items = () =>
    runDoctorDiagnostics({ harnesses: [], homeDir: home, cwd, pathEnv: '', env: {} }).items.filter((it) =>
      it.key.startsWith('instruction-hygiene:duplicate-paragraph:')
    );
  const toItem = (dup) => ({
    ...buildDuplicateParagraphFinding(dup),
    key: `instruction-hygiene:duplicate-paragraph:${dup.hash}`,
    kind: 'instruction-hygiene',
    path: dup.files[0],
  });
  return { root, home, cwd, opts, at, write, read, dups, items, toItem };
}

// ── Cross-harness global suppression & honest fix tiers ─────────────────────

test('#736: global files across 4 harnesses (including ~/.cursor/rules/*.mdc when cwd === home) emit zero Doctor findings', (t) => {
  const sb = sandbox(t, { cwdInHome: true });
  sb.write('~/.claude/CLAUDE.md', `${PARA}\n`);
  sb.write('~/.codex/AGENTS.md', `${PARA}\n`);
  sb.write('~/.gemini/GEMINI.md', `${PARA}\n`);
  sb.write('~/.cursor/rules/shared.mdc', `---\ndescription: Shared\nalwaysApply: true\n---\n\n${PARA}\n`);

  const [dup] = sb.dups();
  assert.ok(dup, 'auditRulesBudget still tracks cross-harness duplicates');
  assert.equal(dup.classification, 'maintenance-duplicate');
  assert.equal(dup.globalOnly, true);
  assert.equal(dup.crossScope, false);
  assert.deepEqual([...dup.consumers].sort(), ['claude', 'codex', 'cursor', 'gemini']);

  assert.deepEqual(sb.items(), [], 'Doctor must not emit false positives for independent global harness files');

  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const res = spawnSync(process.execPath, [bin, 'doctor', '--fix', 'instruction-hygiene', '--dry-run', '--json'], {
    cwd: sb.cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, CODEX_HOME: '', HM_CONFIG_DIR: sb.opts.configDir },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  const json = JSON.parse(res.stdout);
  assert.equal((json.planned || []).length, 0);
  assert.equal((json.skipped || []).filter((s) => String(s.key || '').includes('duplicate-paragraph')).length, 0);
});

test('#736: global @import (~/.claude/guide.md) vs ~/.codex/AGENTS.md is globalOnly, not crossScope, and emits zero Doctor findings', async (t) => {
  const sb = sandbox(t);
  sb.write('~/.claude/CLAUDE.md', '@guide.md\n');
  sb.write('~/.claude/guide.md', `${PARA}\n`);
  sb.write('~/.codex/AGENTS.md', `${PARA}\n`);

  const [dup] = sb.dups();
  assert.ok(dup);
  assert.equal(dup.classification, 'maintenance-duplicate');
  assert.equal(dup.globalOnly, true);
  assert.equal(dup.crossScope, false);
  assert.deepEqual(sb.items(), []);

  const item = sb.toItem(dup);
  assert.equal(getItemFixTier(item), 'manual-guided');
  assert.equal(isItemAutoFixable(item), false);
  const plan = await planDoctorFix(item, sb.opts);
  assert.equal(plan.status, 'skipped');
  assert.match(plan.manualGuidance, /Global files for different harnesses/);
});

test('#736: global file + its own @import repeating a paragraph is double-load (warn) with honest manual-guided tier', async (t) => {
  const sb = sandbox(t);
  sb.write('~/.claude/CLAUDE.md', `@guide.md\n\n${PARA}\n`);
  sb.write('~/.claude/guide.md', `${PARA}\n`);

  const [item] = sb.items();
  assert.ok(item, 'same-harness global double-load must still be reported');
  assert.equal(item.severity, 'warn');
  assert.equal(item.duplicateParagraph.classification, 'double-load');
  assert.equal(getItemFixTier(item), 'manual-guided');
  assert.equal(isItemAutoFixable(item), false);

  const bundle = await planDoctorFixes({ items: [item] }, sb.opts);
  assert.equal(bundle.tier2.length, 0);
  assert.equal(bundle.skipped.length, 1);
  assert.equal(bundle.skipped[0].fixTier, 'manual-guided');
});

test('#736: non-shim cross-harness workspace duplicates (.github/copilot-instructions.md + .windsurfrules) are suppressed in Doctor and manual-guided', (t) => {
  const sb = sandbox(t);
  sb.write('.github/copilot-instructions.md', `${PARA}\n`);
  sb.write('.windsurfrules', `${PARA}\n`);

  const [dup] = sb.dups();
  assert.ok(dup);
  assert.equal(dup.classification, 'maintenance-duplicate');
  assert.deepEqual(sb.items(), []);

  const item = sb.toItem(dup);
  assert.equal(getItemFixTier(item), 'manual-guided');
  assert.equal(isItemAutoFixable(item), false);
});

test('#736: separated same-file repeats are reported as warn but classified manual-guided without [f] dedupe hint', async (t) => {
  const sb = sandbox(t);
  sb.write('AGENTS.md', `${PARA}\n\n## Section\n\n${PARA}\n`);

  const [item] = sb.items();
  assert.ok(item);
  assert.equal(item.severity, 'warn');
  assert.equal(item.duplicateParagraph.hasAdjacentRepeat, false);
  assert.equal(getItemFixTier(item), 'manual-guided');
  assert.equal(isItemAutoFixable(item), false);

  const out = stripAnsi([buildDoctorInspectorPanel({}, item, 100, 40)].flat().join('\n'));
  assert.doesNotMatch(out, /dedupe \(diff\)/);
});

// ── Global + project dupStrip safety ────────────────────────────────────────

test('#736: global + project CLI --fix --yes strips project copy and leaves global ~/.claude/CLAUDE.md untouched', (t) => {
  const sb = sandbox(t);
  sb.write('~/.claude/CLAUDE.md', `${PARA}\n\nGlobal rule.\n`);
  sb.write('CLAUDE.md', `${PARA}\n\nProject rule.\n`);

  const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
  const res = spawnSync(process.execPath, [bin, 'doctor', '--fix', 'instruction-hygiene', '--yes', '--json'], {
    cwd: sb.cwd,
    encoding: 'utf8',
    env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, CODEX_HOME: '', HM_CONFIG_DIR: sb.opts.configDir },
  });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(sb.read('~/.claude/CLAUDE.md'), `${PARA}\n\nGlobal rule.\n`);
  assert.equal(sb.read('CLAUDE.md'), 'Project rule.\n');
});

test('#736: global @import + project copy strips project copy by default and preserves global import', async (t) => {
  const sb = sandbox(t);
  sb.write('~/.claude/CLAUDE.md', '@guide.md\n');
  sb.write('~/.claude/guide.md', `${PARA}\n\nGlobal guide.\n`);
  sb.write('CLAUDE.md', `${PARA}\n\nProject note.\n`);

  const [item] = sb.items();
  assert.ok(item);
  assert.equal(item.duplicateParagraph.classification, 'double-load');
  assert.equal(item.duplicateParagraph.crossScope, true);
  assert.equal(getItemFixTier(item), 'confirm-with-diff');

  const plan = await planDoctorFix(item, sb.opts);
  assert.equal(plan.status, 'planned', plan.reason);
  const applied = await applyDoctorFix(plan, sb.opts);
  assert.equal(applied.status, 'applied', applied.error);
  assert.equal(sb.read('~/.claude/guide.md'), `${PARA}\n\nGlobal guide.\n`);
  assert.equal(sb.read('CLAUDE.md'), 'Project note.\n');
});

test('#736: when cwd === home, global ~/.claude/CLAUDE.md is never converted into a ../AGENTS.md shim', async (t) => {
  const sb = sandbox(t, { cwdInHome: true });
  sb.write('~/.claude/CLAUDE.md', `${PARA}\n`);
  sb.write('~/AGENTS.md', `${PARA}\n`);

  const [dup] = sb.dups();
  assert.ok(dup);
  const plan = await planDoctorFix(sb.toItem(dup), sb.opts);
  assert.equal(plan.status, 'skipped');
  assert.equal(sb.read('~/.claude/CLAUDE.md'), `${PARA}\n`);
});

// ── Orphaned heading cleanup ────────────────────────────────────────────────

test('#736: shim conversion prunes headings emptied by paragraph removal (single, nested, setext) while keeping pre-existing empty and non-empty headings', async (t) => {
  // Single heading
  const s1 = sandbox(t);
  s1.write('CLAUDE.md', `# Claude\n\n${PARA}\n`);
  s1.write('AGENTS.md', `${PARA}\n`);
  let plan = await planDoctorFix(s1.items()[0], s1.opts);
  assert.equal((await applyDoctorFix(plan, s1.opts)).status, 'applied');
  assert.equal(s1.read('CLAUDE.md'), '@AGENTS.md\n');

  // Nested parent + child emptied -> both pruned
  const s2 = sandbox(t);
  s2.write('CLAUDE.md', `# Rules\n\n## Testing\n\n${PARA}\n`);
  s2.write('AGENTS.md', `${PARA}\n`);
  plan = await planDoctorFix(s2.items()[0], s2.opts);
  assert.equal((await applyDoctorFix(plan, s2.opts)).status, 'applied');
  assert.equal(s2.read('CLAUDE.md'), '@AGENTS.md\n');

  // Nested parent kept when sibling section has unique content; pre-existing empty heading untouched
  const s3 = sandbox(t);
  s3.write('CLAUDE.md', `## PreEmpty\n\n# Rules\n\n## Testing\n\n${PARA}\n\n## Style\n\nKeep code clean.\n`);
  s3.write('AGENTS.md', `${PARA}\n`);
  plan = await planDoctorFix(s3.items()[0], s3.opts);
  assert.equal((await applyDoctorFix(plan, s3.opts)).status, 'applied');
  assert.equal(s3.read('CLAUDE.md'), '@AGENTS.md\n\n## PreEmpty\n\n# Rules\n\n## Style\n\nKeep code clean.\n');

  // Setext heading pruned cleanly
  const s4 = sandbox(t);
  s4.write('CLAUDE.md', `Rules\n=====\n\n${PARA}\n`);
  s4.write('AGENTS.md', `${PARA}\n`);
  plan = await planDoctorFix(s4.items()[0], s4.opts);
  assert.equal((await applyDoctorFix(plan, s4.opts)).status, 'applied');
  assert.equal(s4.read('CLAUDE.md'), '@AGENTS.md\n');

  // CRLF + BOM + frontmatter + orphaned heading + fenced # comment kept intact
  const s5 = sandbox(t);
  s5.write(
    'CLAUDE.md',
    `\uFEFF---\r\nname: test\r\n---\r\n\r\n## Shared\r\n\r\n${PARA}\r\n\r\n## Code\r\n\r\n\`\`\`bash\r\n# Not a heading\r\necho ok\r\n\`\`\`\r\n`
  );
  s5.write('AGENTS.md', `${PARA}\r\n`);
  plan = await planDoctorFix(s5.items()[0], s5.opts);
  assert.equal((await applyDoctorFix(plan, s5.opts)).status, 'applied');
  assert.equal(
    s5.read('CLAUDE.md'),
    '\uFEFF---\r\nname: test\r\n---\r\n@AGENTS.md\r\n\r\n## Code\r\n\r\n```bash\r\n# Not a heading\r\necho ok\r\n```\r\n'
  );
});

// ── Orphaned list / lead-in guard ───────────────────────────────────────────

test('#736: refuses to strip lead-in paragraphs before lists/blocks or leave orphaned lists on shim conversion', async (t) => {
  // Lead-in ending with ':' before a list (even when @AGENTS.md already present)
  const s1 = sandbox(t);
  const claude1 = `@AGENTS.md\n\n${LEAD_IN}\n\n- Force push to main\n- Drop production tables\n`;
  s1.write('CLAUDE.md', claude1);
  s1.write('AGENTS.md', `${LEAD_IN}\n`);
  const p1 = await planDoctorFix(s1.items()[0], s1.opts);
  assert.equal(p1.status, 'skipped');
  assert.match(p1.reason, /orphaned block/);
  assert.equal(s1.read('CLAUDE.md'), claude1);

  // Paragraph immediately preceding a bullet list during shim conversion (even without ':')
  const s2 = sandbox(t);
  const claude2 = `${PARA}\n\n- Step 1\n- Step 2\n`;
  s2.write('CLAUDE.md', claude2);
  s2.write('AGENTS.md', `${PARA}\n`);
  const p2 = await planDoctorFix(s2.items()[0], s2.opts);
  assert.equal(p2.status, 'skipped');
  assert.match(p2.reason, /orphaned block/);
  assert.equal(s2.read('CLAUDE.md'), claude2);

  // Lead-in ending with ':' in global + project strip
  const s3 = sandbox(t);
  const proj3 = `${LEAD_IN}\n\n- Never commit secrets\n`;
  s3.write('~/.claude/CLAUDE.md', `${LEAD_IN}\n`);
  s3.write('CLAUDE.md', proj3);
  const p3 = await planDoctorFix(s3.items()[0], s3.opts);
  assert.equal(p3.status, 'skipped');
  assert.match(p3.reason, /orphaned block/);
  assert.equal(s3.read('CLAUDE.md'), proj3);
});

// ── @import cycle prevention ────────────────────────────────────────────────

test('#736: shim conversion refuses when AGENTS.md directly or transitively imports CLAUDE.md or GEMINI.md', async (t) => {
  // Direct cycle: AGENTS.md -> @CLAUDE.md
  const s1 = sandbox(t);
  s1.write('AGENTS.md', `@CLAUDE.md\n\n${PARA}\n`);
  s1.write('CLAUDE.md', `${PARA}\n`);
  const p1 = await planDoctorFix(s1.items()[0], s1.opts);
  assert.equal(p1.status, 'skipped');
  assert.match(p1.reason, /@import cycle/);
  assert.equal(s1.read('CLAUDE.md'), `${PARA}\n`);

  // Transitive cycle: AGENTS.md -> @shared.md -> @GEMINI.md
  const s2 = sandbox(t);
  s2.write('AGENTS.md', `@shared.md\n\n${PARA}\n`);
  s2.write('shared.md', '@GEMINI.md\n');
  s2.write('GEMINI.md', `${PARA}\n`);
  const p2 = await planDoctorFix(s2.items()[0], s2.opts);
  assert.equal(p2.status, 'skipped');
  assert.match(p2.reason, /@import cycle/);
  assert.equal(s2.read('GEMINI.md'), `${PARA}\n`);

  // Fail-closed when @import chain exceeds hop bound
  const s3 = sandbox(t);
  s3.write('AGENTS.md', `@chain-0.md\n\n${PARA}\n`);
  for (let i = 0; i < 18; i++) {
    s3.write(`chain-${i}.md`, `@chain-${i + 1}.md\n`);
  }
  s3.write('chain-18.md', '@CLAUDE.md\n');
  s3.write('CLAUDE.md', `${PARA}\n`);
  const p3 = await planDoctorFix(s3.items()[0], s3.opts);
  assert.equal(p3.status, 'skipped');
  assert.match(p3.reason, /deep or large @import graph/);
  assert.equal(s3.read('CLAUDE.md'), `${PARA}\n`);
});

// ── TUI Manual Guidance modal deduplication & subtitle ──────────────────────

test('#736: buildManualGuidanceModal deduplicates identical reason/manualGuidance and sets accurate subtitle', () => {
  const msg =
    'Global files for different harnesses each load one copy. Codex has no @import and global GEMINI.md rejects external imports.';
  const modal = buildManualGuidanceModal(
    { kind: 'instruction-hygiene', title: 'Duplicate instruction paragraph (~103 tokens) across 3 files' },
    { status: 'skipped', reason: msg, manualGuidance: msg }
  );
  assert.equal(modal.title, 'Manual Guidance · Duplicate instruction paragraph (~103 tokens) across 3 files');
  assert.equal(modal.subtitle, 'Manual review guidance');
  assert.deepEqual(modal.lines, [msg]);

  // Distinct reason + manualGuidance both kept with separator
  const distinct = buildManualGuidanceModal(
    { kind: 'auth-perms', title: 'Permissions' },
    { status: 'skipped', reason: 'Skipped on Windows', manualGuidance: 'Run chmod 0600 ~/.config/file' }
  );
  assert.equal(distinct.subtitle, 'Non-destructive POSIX guidance');
  assert.deepEqual(distinct.lines, ['Skipped on Windows', '', 'Run chmod 0600 ~/.config/file']);

  // hm-shadowed preserves its subtitle
  const hmModal = buildManualGuidanceModal(
    { kind: 'hm-shadowed', title: 'Shadowed hm' },
    { status: 'skipped', reason: 'Manual', manualGuidance: 'Uninstall extra copy' }
  );
  assert.equal(hmModal.subtitle, 'Manual cleanup instructions');
});
});

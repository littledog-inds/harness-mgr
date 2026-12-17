import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { restoreBackupSnapshot } from '../../src/backup.js';
import { applyDoctorFix, getItemFixTier, planDoctorFix, planDoctorFixes } from '../../src/doctor-fixers.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { collectHookHealthItems } from '../../src/doctor/hook-health.js';
import { collectHookHygieneIssues } from '../../src/doctor/hooks.js';
import { fixJsonTrailingCommas } from '../../src/doctor/syntax.js';
import { scanHooksAndPlugins } from '../../src/ecosystem/hooks.js';
import { checkGitignoreLeaksSync } from '../../src/project-audit.js';
import { rmTemp } from '../helpers/rm-temp.js';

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

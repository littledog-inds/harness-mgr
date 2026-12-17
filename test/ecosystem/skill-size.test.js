import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanSkills } from '../../src/ecosystem/skills.js';
import { SKILL_SCOPE_HARNESSES } from '../../src/ecosystem/skill-budget.js';
import { installedPluginSkillRoots } from '../../src/skill-roots.js';
import { actOnLargeSkill } from '../../src/skill-size-actions.js';
import { keptFile, largeSkillFinding, leanCatalog, measureSkillFootprint } from '../../src/skill-overlap.js';
import { loadBundledRegistry } from '../../src/registry.js';
import { getItemFixTier } from '../../src/doctor-fixers.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { getBackupSnapshot, restoreBackupSnapshot } from '../../src/backup.js';
import { rmTemp } from '../helpers/rm-temp.js';

const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function skill(dir, name, lines, description = 'Review and refactor modules', category = '') {
  const file = path.join(dir, name, 'SKILL.md');
  write(file, `---\r\nname: ${name}\r\ndescription: ${description}\r\n${category}---\r\n` + 'Check café modules.\r\n'.repeat(lines));
  return path.dirname(file);
}
function link(target, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.symlinkSync(target, dest, 'junction');
}
function sandbox(t) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-size-')));
  t.after(() => rmTemp(homeDir));
  const root = path.join(homeDir, '.agents', 'skills');
  const src = skill(root, 'refactor', 501);
  const lean = skill(root, 'safe-refactor', 16);
  const cwd = path.join(homeDir, 'project');
  fs.mkdirSync(cwd);
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const backupDir = path.join(homeDir, 'backups');
  const opts = { homeDir, localAppData, cwd, backupDir };
  const args = (action, alt, extra) => actOnLargeSkill(action, 'refactor', alt, { ...opts, ...extra });
  const cli = (...argv) => {
    const res = spawnSync(process.execPath, [bin, ...argv], { cwd, encoding: 'utf8', shell: false, timeout: 60_000,
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir, LOCALAPPDATA: localAppData,
        APPDATA: path.join(homeDir, 'roaming'), XDG_CONFIG_HOME: path.join(homeDir, '.config'),
        HM_CONFIG_DIR: path.join(homeDir, 'config'), HM_BACKUP_DIR: path.join(homeDir, 'backups'), HM_OFFLINE: '1' } });
    return { ...res, json: () => { assert.equal(res.status, 0, res.stderr || res.stdout); return JSON.parse(res.stdout); } };
  };
  return { ...opts, root, src, lean, args, cli, scan: () => scanSkills(opts) };
}

test('offline size and overlap use exact bytes, body threshold, name stems, descriptions and category pins', (t) => {
  const sb = sandbox(t);
  skill(sb.root, 'short-review', 2, 'Review and refactor modules');
  skill(sb.root, 'unrelated', 2, 'Bake bread');
  skill(sb.root, 'boundary', 500, 'Study planets');
  write(path.join(sb.homeDir, '.agents', '.skill-lock.json'), JSON.stringify({ skills: { refactor: { source: 'github/awesome-copilot' } } }));
  const rows = sb.scan();
  const sk = rows.find((r) => r.id === 'refactor');
  const bytes = fs.statSync(path.join(sb.src, 'SKILL.md')).size;
  assert.deepEqual(sk.footprint, { bytes, lines: 505, tokens: Math.ceil(bytes / 4), capped: false, bloated: true, provenance: 'skills.sh' });
  assert.equal(rows.find((r) => r.id === 'boundary').footprint.bloated, false);
  assert.equal(rows.find((r) => r.id === 'short-review').footprint.provenance, 'user-authored');
  assert.deepEqual(sk.alternatives.map((a) => a.id).sort(), ['safe-refactor', 'short-review', 'skill-mattpocock']);
  assert.equal(largeSkillFinding(sk).kind, 'skill-overlap');
  assert.equal(getItemFixTier(largeSkillFinding(sk)), 'manual-guided');
});

test('marketplace and git copies retain their origin with or without frontmatter versions', (t) => {
  const sb = sandbox(t);
  const plug = skill(path.join(sb.homeDir, '.claude', 'plugins', 'cache', 'example', 'skills'), 'plugin', 510);
  link(plug, path.join(sb.homeDir, '.claude', 'skills', 'plugin'));
  write(path.join(sb.homeDir, '.agents', '.skill-lock.json'), JSON.stringify({ skills: { refactor: {} } }));
  write(path.join(sb.src, '.git', 'HEAD'), 'abcdef0123456789abcdef0123456789abcdef01\n');
  const rows = sb.scan();
  assert.equal(rows.find((r) => r.id === 'plugin').footprint.provenance, 'marketplace/plugin');
  assert.equal(rows.find((r) => r.id === 'refactor').footprint.provenance, 'git repo');
});

test('CLI replacement previews and backs up canonical files, named aliases and multiple harness links', (t) => {
  const sb = sandbox(t);
  const claude = path.join(sb.homeDir, '.claude', 'skills');
  const codex = path.join(sb.homeDir, '.codex', 'skills');
  link(sb.src, path.join(claude, 'alias'));
  link(sb.src, path.join(codex, 'refactor'));
  const foreignLock = path.join(sb.homeDir, '.claude', '.skill-lock.json');
  const foreignRecord = JSON.stringify({ skills: { alias: { source: 'example/other' } } });
  write(foreignLock, foreignRecord);
  const lock = path.join(sb.homeDir, '.agents', '.skill-lock.json');
  write(lock, JSON.stringify({ skills: { refactor: { version: '1' }, other: { version: '2' } } }));
  const cmd = ['skills', 'replace', 'refactor', 'safe-refactor', '--json'];
  const preview = sb.cli(...cmd, '--dry-run').json();
  assert.deepEqual(preview.removeLinks.sort(), ['claude/alias', 'codex/refactor']);
  assert.equal(fs.existsSync(sb.src), true);
  assert.equal(sb.cli(...cmd).status, 2);
  const done = sb.cli(...cmd, '--yes').json();
  assert.ok(done.backupId);
  assert.equal(fs.existsSync(sb.src), false);
  assert.equal(fs.lstatSync(path.join(claude, 'alias'), { throwIfNoEntry: false }), undefined);
  for (const dir of [claude, codex]) assert.equal(fs.realpathSync.native(path.join(dir, 'safe-refactor')), fs.realpathSync.native(sb.lean));
  assert.equal(fs.readFileSync(foreignLock, 'utf8'), foreignRecord);
  assert.deepEqual(JSON.parse(fs.readFileSync(lock)), { skills: { other: { version: '2' } } });
  if (process.platform !== 'win32') assert.equal(fs.statSync(lock).mode & 0o777, 0o600);
});

test('backup failures, conflicting destinations, and content changes preserve the original skill', async (t) => {
  const sb = sandbox(t);
  const dir = path.join(sb.homeDir, '.codex', 'skills');
  link(sb.src, path.join(dir, 'alias'));
  await assert.rejects(sb.args('remove', null, { snapshot: async () => ({ ok: false }) }), /backup failed/);
  assert.equal(fs.realpathSync(path.join(dir, 'alias')), sb.src);
  skill(dir, 'safe-refactor', 1);
  await assert.rejects(sb.args('replace', 'safe-refactor', { dryRun: true }), /different skill/);
  await assert.rejects(sb.args('remove', null, { snapshot: async () => {
    write(path.join(sb.src, 'new'), 'changed');
    return { ok: true, backupId: 'test-snapshot' };
  } }), /plan changed/);
  assert.equal(fs.realpathSync(path.join(dir, 'alias')), sb.src);
  assert.equal(fs.readFileSync(path.join(sb.src, 'new'), 'utf8'), 'changed');
});

test('CLI keep persists across scans and applies only to the chosen skill', (t) => {
  const sb = sandbox(t);
  const kept = keptFile(sb.homeDir, fs.realpathSync.native(path.join(sb.src, 'SKILL.md')));
  const finding = sb.cli('doctor', '--json').json().items.find((it) => it.kind === 'skill-overlap');
  assert.equal(finding.footprint.lines, 505);
  assert.equal(finding.alternatives[0].id, 'safe-refactor');
  assert.equal(sb.cli('skills', 'keep', 'refactor', '--dry-run', '--json').json().dryRun, true);
  assert.equal(fs.existsSync(kept), false);
  const keepDone = sb.cli('skills', 'keep', 'refactor', '--yes', '--json').json();
  assert.ok(keepDone.backupId);
  assert.equal(validateCliJsonPayload('skills', keepDone).ok, true);
  assert.match(fs.readFileSync(kept, 'utf8'), /^keep:[0-9a-f]{64}\n$/);
  const rows = sb.cli('skills', '--json').json();
  assert.equal(largeSkillFinding(rows.find((r) => r.id === 'refactor')), null);
  assert.equal(sb.cli('doctor', '--json').json().items.some((it) =>
    ['skill-overlap', 'skill-size', 'instruction-size'].includes(it.kind) && it.path === path.join(sb.src, 'SKILL.md')), false);
  assert.equal(sb.cli('skills', 'keep', 'refactor', '--yes', '--json').json().backupId, null);
  if (process.platform !== 'win32') assert.equal(fs.statSync(kept).mode & 0o777, 0o600);
  assert.ok(fs.existsSync(sb.src));
});

test('catalog preview is offline and a failed download keeps the original tree', async (t) => {
  const sb = sandbox(t);
  skill(sb.root, 'refactor', 650, 'Review changes', 'skillCategory: workflow\r\n');
  const id = 'skill-mattpocock';
  const preview = await sb.args('replace', id, { dryRun: true, fetchFn: () => assert.fail('preview requested a file') });
  assert.equal(preview.replacement.bytes, leanCatalog()[id].bytes);
  await assert.rejects(sb.args('replace', id, { fetchFn: async () => new Response('wrong content') }), /integrity check/);
  assert.ok(fs.existsSync(sb.src));
  assert.equal(fs.existsSync(path.join(sb.root, 'tdd')), false);
});

test('a home directory alias keeps the backup profile and covers the physical skill', async (t) => {
  const sb = sandbox(t);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-profile-'));
  t.after(() => rmTemp(temp));
  const alias = path.join(temp, 'home');
  link(sb.homeDir, alias);
  const result = await sb.args('keep', null, { homeDir: alias, snapshot: async (action, paths, opts) => {
    assert.equal(opts.homeDir, alias);
    assert.ok(opts.extraAllowedRoots.includes(fs.realpathSync.native(sb.homeDir)));
    assert.ok(paths.includes(fs.realpathSync.native(path.join(sb.src, 'SKILL.md'))));
    return { ok: true, backupId: 'example' };
  } });
  assert.equal(result.ok, true);
  assert.equal(sb.scan().find((s) => s.id === 'refactor').keptLarge, true);
});

test('catalog choice installs the full skill before replacing harness links', async (t) => {
  const sb = sandbox(t);
  skill(sb.root, 'refactor', 650, 'Review changes', 'skillCategory: workflow\r\n');
  const claude = path.join(sb.homeDir, '.claude', 'skills');
  link(sb.src, path.join(claude, 'old'));
  const result = await sb.args('replace', 'skill-mattpocock', {
    download: async (id) => {
      assert.equal(id, 'skill-mattpocock');
      return [{ name: 'SKILL.md', text: '# TDD\n', mode: 0o600 }, { name: 'notes/tips.md', text: 'Test first.\n', mode: 0o600 }];
    },
    snapshot: async () => {
      assert.equal(fs.existsSync(path.join(sb.root, 'tdd')), false);
      return { ok: true, backupId: 'example' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(sb.src), false);
  assert.equal(fs.realpathSync.native(path.join(claude, 'tdd')), fs.realpathSync.native(path.join(sb.root, 'tdd')));
  assert.equal(fs.readFileSync(path.join(claude, 'tdd', 'notes', 'tips.md'), 'utf8'), 'Test first.\n');
});

test('Doctor action menu previews removal, checks authorization, then removes the skill with a backup', async (t) => {
  const { createInitialTuiState } = await import('../../src/tui/state.js');
  const { createActionMenuController } = await import('../../src/tui/action-menu.js');
  const { handleDoctorTabKeypress } = await import('../../src/tui/keypress/doctor-tab.js');
  const sb = sandbox(t);
  for (const [key, value] of Object.entries({ HOME: sb.homeDir, USERPROFILE: sb.homeDir,
    LOCALAPPDATA: sb.localAppData, HM_CONFIG_DIR: path.join(sb.homeDir, 'config'), HM_BACKUP_DIR: path.join(sb.homeDir, 'backups') })) {
    const saved = process.env[key];
    process.env[key] = value;
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }
  const state = createInitialTuiState({ loading: false });
  const item = largeSkillFinding(sb.scan().find((s) => s.id === 'refactor'));
  state.doctorDiagnostics = { items: [item] };
  state.tab = 'doctor';
  state.tabFilter.doctor = 'all';
  const output = [];
  let allowed = false;
  const core = { getActiveItem: () => item, getActiveSelectionIdx: () => 0, render() {}, refreshAll() {},
    setNotice(_level, text) { throw new Error(text); },
    runInModal: (_title, fn) => fn((msg) => output.push(msg), new AbortController().signal) };
  const ctx = { state, services: { authorizeMutation: () => allowed }, actions: {}, core };
  const actionMenu = createActionMenuController(ctx);
  assert.ok(await handleDoctorTabKeypress({ ...ctx, actionMenu }, 'f', { name: 'f' }));
  const choices = state.actionMenu.actions;
  assert.ok(choices.some((c) => c.label.includes('Keep large skill')));
  assert.ok(choices.some((c) => c.label.includes('Replace with safe-refactor')));
  await choices.find((c) => c.label.includes('Remove large skill')).run();
  assert.equal(state.confirm.destructive, true);
  assert.equal(state.confirm.selected, 1);
  assert.ok(state.confirm.lines.some((l) => l.includes('universal/refactor')));
  await state.confirm.onConfirm();
  assert.ok(fs.existsSync(sb.src));
  allowed = true;
  await state.confirm.onConfirm();
  assert.ok(output.some((line) => line.startsWith('Backup:')));
  assert.equal(fs.existsSync(sb.src), false);
});

test('registered marketplace skills and harness roots across platforms preserve separate copies', async (t) => {
  const sb = sandbox(t);
  const plugin = path.join(sb.homeDir, '.claude', 'plugins', 'cache', 'market', 'plugin', 'v1');
  const dir = skill(path.join(plugin, 'skills'), 'plugin-skill', 520);
  write(path.join(sb.homeDir, '.claude', 'plugins', 'installed_plugins.json'),
    JSON.stringify({ plugins: { example: [{ installPath: plugin }] } }));
  assert.equal(sb.scan().find((r) => r.id === 'plugin-skill').footprint.provenance, 'marketplace/plugin');
  const plan = await actOnLargeSkill('remove', 'plugin-skill', null, { ...sb, dryRun: true });
  assert.equal(plan.canonical, 'claude-plugin/plugin-skill');
  assert.ok(fs.existsSync(dir));
  for (const platform of ['win32', 'darwin', 'linux', 'wsl']) {
    const hermes = platform === 'win32' ? path.join(sb.localAppData, 'hermes') : path.join(sb.homeDir, '.hermes');
    const alias = path.join(hermes, 'skills', 'alias');
    link(sb.src, alias);
    const preview = await sb.args('remove', null, { platform, dryRun: true });
    assert.ok(preview.removeLinks.includes('hermes/alias'));
    fs.unlinkSync(alias);
  }
});

test('CLI refuses traversal, malformed lockfiles and a changed confirmation plan', async (t) => {
  const sb = sandbox(t);
  assert.notEqual(sb.cli('skills', 'remove', '../refactor', '--yes').status, 0);
  const preview = await sb.args('remove', null, { dryRun: true });
  write(path.join(sb.src, 'companion.md'), 'new notes');
  await assert.rejects(sb.args('remove', null, { expected: preview }), /plan changed/);
  write(path.join(sb.homeDir, '.agents', '.skill-lock.json'), 'invalid');
  await assert.rejects(sb.args('remove', null, { dryRun: true }), /lockfile/);
  assert.ok(fs.existsSync(sb.src));
});

test('a large override has its own remove and keep target when the primary copy is lean', async (t) => {
  const sb = sandbox(t);
  skill(sb.root, 'refactor', 10);
  const override = skill(path.join(sb.homeDir, '.claude', 'skills'), 'refactor', 550);
  const sk = sb.scan().find((r) => r.id === 'refactor');
  const copy = sk.largeCopies[0];
  assert.equal(sk.footprint.bloated, false);
  assert.equal(copy.footprint.lines, 554);
  assert.equal(copy.dir, override);
  assert.ok(largeSkillFinding(copy).detail.includes(copy.selector));
  const result = sb.cli('skills', 'remove', copy.selector, '--yes', '--json').json();
  assert.equal(result.canonical, 'claude/refactor');
  assert.equal(fs.existsSync(override), false);
  assert.ok(fs.existsSync(sb.src));
});

test('static lean skills catalog stays aligned with bundled registry skillRepo and skillIds', () => {
  const bundled = loadBundledRegistry().skills;
  for (const [id, pin] of Object.entries(leanCatalog())) {
    const entry = bundled.find((r) => r.id === id);
    assert.ok(entry, `missing bundled registry entry for ${id}`);
    assert.equal(pin.skillRepo, entry.skillRepo);
    assert.ok(entry.skillIds.includes(pin.name), `${id} missing ${pin.name} in skillIds`);
  }
});

test('CLI rejects unsupported flags like --cwd and validates remove/replace/keep JSON and 5-column --plain output', (t) => {
  const sb = sandbox(t);
  for (const flag of ['--cwd', '--budget', '--strict', '--plain', '--paths', '--disable-model-invocation']) {
    const argv = flag === '--cwd' ? ['skills', 'remove', 'refactor', '--cwd', sb.homeDir, '--dry-run']
      : flag === '--paths' ? ['skills', 'remove', 'refactor', '--paths', 'src/**', '--dry-run']
      : ['skills', 'remove', 'refactor', flag, '--dry-run'];
    const res = sb.cli(...argv);
    assert.equal(res.status, 2, `expected exit 2 for ${flag}`);
  }
  const preview = sb.cli('skills', 'remove', 'refactor', '--dry-run', '--json').json();
  assert.equal(validateCliJsonPayload('skills', preview).ok, true);
  assert.equal(validateCliJsonPayload('skills', { ...preview, replacement: { kind: 'installed', id: 'x', name: 'x', lines: 1, bytes: 1 } }).ok, false);
  const replacePreview = sb.cli('skills', 'replace', 'refactor', 'safe-refactor', '--dry-run', '--json').json();
  assert.equal(validateCliJsonPayload('skills', replacePreview).ok, true);
  assert.equal(validateCliJsonPayload('skills', { ...replacePreview, replacement: {} }).ok, false);
  const plainRes = sb.cli('skills', '--plain');
  assert.equal(plainRes.status, 0, plainRes.stderr);
  const lines = plainRes.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.ok(lines.length >= 2);
  for (const line of lines) assert.equal(line.split('\t').length, 5, `expected 5 TSV columns: ${line}`);
});

test('stopwords do not cause false overlap, canonical ID is preserved, and new scopes map in SKILL_SCOPE_HARNESSES', (t) => {
  const sb = sandbox(t);
  skill(sb.root, 'pr-audit', 520, 'Review code in PRs or diffs as needed');
  skill(sb.root, 'kitchen', 5, 'Cook meals in oven or stove as planned');
  skill(sb.root, 'foo', 5, 'Shared frontmatter demo');
  const claudeBar = skill(path.join(sb.homeDir, '.claude', 'skills'), 'bar', 5, 'Shared frontmatter demo');
  write(path.join(sb.root, 'foo', 'SKILL.md'), '---\nname: SharedDemo\ndescription: Universal copy\n---\nbody\n');
  write(path.join(claudeBar, 'SKILL.md'), '---\nname: SharedDemo\ndescription: Claude copy\n---\nbody\n');
  link(claudeBar, path.join(sb.homeDir, '.codex', 'skills', 'bar-link'));
  const rows = sb.scan();
  assert.equal(rows.find((r) => r.id === 'pr-audit').alternatives.some((a) => a.id === 'kitchen'), false);
  const sharedRow = rows.find((r) => r.name === 'SharedDemo');
  assert.equal(sharedRow.id, 'foo');
  assert.deepEqual(SKILL_SCOPE_HARNESSES['Gemini (~/.gemini)'], ['gemini']);
  assert.deepEqual(SKILL_SCOPE_HARNESSES['OpenCode (~/.config/opencode/skill)'], ['opencode']);
  assert.deepEqual(SKILL_SCOPE_HARNESSES['Claude (plugin)'], ['claude']);
  // Remote/UNC symlink in ~/.claude/plugins is rejected before traversal
  const uncHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-unc-')));
  t.after(() => rmTemp(uncHome));
  fs.mkdirSync(path.join(uncHome, '.claude'), { recursive: true });
  let uncLinked = false;
  try {
    fs.symlinkSync('\\\\server\\share\\plugins', path.join(uncHome, '.claude', 'plugins'), 'dir');
    uncLinked = true;
  } catch (err) {
    if (process.platform !== 'win32' || (err?.code !== 'EPERM' && err?.code !== 'EACCES')) throw err;
  }
  if (uncLinked) assert.deepEqual(installedPluginSkillRoots(uncHome), []);
  assert.deepEqual(installedPluginSkillRoots('\\\\server\\share\\home'), []);
});

test('keep suppression invalidates when skill is removed or replaced with a new installation', async (t) => {
  const sb = sandbox(t);
  await sb.args('keep', null, { dryRun: false });
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, true);
  const kept = keptFile(sb.homeDir, fs.realpathSync.native(path.join(sb.src, 'SKILL.md')));
  assert.equal(fs.existsSync(kept), true);
  const removedKept = await sb.args('remove', null, { dryRun: false });
  assert.equal(fs.existsSync(kept), false);
  // Restoring the backup of a removed kept skill restores both SKILL.md and its keep decision
  const restoredKept = restoreBackupSnapshot(removedKept.backupId, { homeDir: sb.homeDir, backupDir: sb.backupDir });
  assert.equal(restoredKept.ok, true);
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, true);
  // Re-removing and installing fresh without restore does NOT inherit suppression
  await sb.args('remove', null, { dryRun: false });
  assert.equal(fs.existsSync(kept), false);
  skill(sb.root, 'refactor', 501);
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, false);
  await sb.args('keep', null, { dryRun: false });
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, true);
  skill(sb.root, 'refactor', 520, 'Different replacement skill');
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, false);
  // Re-keeping after content change (and after a legacy keep\n record) succeeds by replacing the stale record
  const rekept = await sb.args('keep', null, { dryRun: false });
  assert.equal(rekept.ok, true);
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, true);
  write(kept, 'keep\n');
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, false);
  const upgraded = await sb.args('keep', null, { dryRun: false });
  assert.equal(upgraded.ok, true);
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, true);
  // Truncated (>256 KiB) skill: same-size edit invalidates keep, while backup restore preserves keep
  const truncPath = path.join(sb.root, 'trunc-big', 'SKILL.md');
  const truncHeader = '---\nname: trunc-big\ndescription: Truncated skill\n---\n';
  const lineA = 'a'.repeat(512) + '\n';
  const lineB = 'b'.repeat(512) + '\n';
  write(truncPath, truncHeader + lineA.repeat(600));
  assert.equal(sb.scan().find((r) => r.id === 'trunc-big').contentHash, null);
  await actOnLargeSkill('keep', 'trunc-big', null, { ...sb, dryRun: false });
  assert.equal(sb.scan().find((r) => r.id === 'trunc-big').keptLarge, true);
  // Same-size, same-line edit invalidates keep
  write(truncPath, truncHeader + lineB.repeat(600));
  assert.equal(sb.scan().find((r) => r.id === 'trunc-big').keptLarge, false);
  // Re-keep, remove, then restore -> keptLarge survives restore!
  await actOnLargeSkill('keep', 'trunc-big', null, { ...sb, dryRun: false });
  assert.equal(sb.scan().find((r) => r.id === 'trunc-big').keptLarge, true);
  const truncRem = await actOnLargeSkill('remove', 'trunc-big', null, { ...sb, dryRun: false });
  assert.equal(truncRem.ok, true);
  const truncRest = restoreBackupSnapshot(truncRem.backupId, { homeDir: sb.homeDir, backupDir: sb.backupDir });
  assert.equal(truncRest.ok, true);
  assert.equal(sb.scan().find((r) => r.id === 'trunc-big').keptLarge, true);
});

test('in-place swap replaces oversized override with lean primary skill behind backup', async (t) => {
  const sb = sandbox(t);
  skill(sb.root, 'refactor', 10);
  const override = skill(path.join(sb.homeDir, '.claude', 'skills'), 'refactor', 550);
  const sk = sb.scan().find((r) => r.id === 'refactor');
  const copy = sk.largeCopies[0];
  assert.ok(copy.alternatives.some((a) => a.id === 'refactor'));
  const preview = await actOnLargeSkill('replace', copy.selector, 'refactor', { ...sb, dryRun: true });
  assert.equal(preview.canonical, 'claude/refactor');
  assert.deepEqual(preview.linkTo, ['claude/refactor']);
  const done = await actOnLargeSkill('replace', copy.selector, 'refactor', { ...sb, dryRun: false });
  assert.equal(done.ok, true);
  assert.ok(done.backupId);
  assert.equal(fs.lstatSync(override).isSymbolicLink(), true);
  assert.equal(fs.realpathSync.native(override), fs.realpathSync.native(sb.src));
});

test('file symlink alias in same root refuses deletion for both primary and secondary large copies', async (t) => {
  const sb = sandbox(t);
  const claude = path.join(sb.homeDir, '.claude', 'skills');
  link(sb.src, path.join(claude, 'dir-alias'));
  const wrapper = path.join(claude, 'file-alias');
  fs.mkdirSync(wrapper, { recursive: true });
  try {
    fs.symlinkSync(path.join(sb.src, 'SKILL.md'), path.join(wrapper, 'SKILL.md'), 'file');
  } catch (err) {
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      t.skip('Windows file symlinks require elevated privileges');
      return;
    }
    throw err;
  }
  await assert.rejects(sb.args('remove', null, { dryRun: true }), /file symlink|file-symlink/);
  assert.ok(fs.existsSync(sb.src));
  // Also test secondary large copy with an omitted file-symlink alias when both copies are linked
  skill(sb.root, 'refactor', 10);
  link(sb.src, path.join(sb.homeDir, '.cursor', 'skills', 'primary-link'));
  fs.unlinkSync(path.join(claude, 'dir-alias'));
  fs.rmSync(wrapper, { recursive: true, force: true });
  const bigOverride = skill(claude, 'refactor', 550);
  const codex = path.join(sb.homeDir, '.codex', 'skills');
  link(bigOverride, path.join(codex, 'dir-alias'));
  const codexWrap = path.join(codex, 'file-alias');
  fs.mkdirSync(codexWrap, { recursive: true });
  fs.symlinkSync(path.join(bigOverride, 'SKILL.md'), path.join(codexWrap, 'SKILL.md'), 'file');
  const copy = sb.scan().find((r) => r.id === 'refactor').largeCopies[0];
  assert.ok(copy.copyHashes.length >= 3);
  await assert.rejects(actOnLargeSkill('remove', copy.selector, null, { ...sb, dryRun: true }), /file symlink|file-symlink/);
});

test('external checkout link, workspace lockfiles outside HOME, custom HERMES_HOME, and WSL boundary work safely', async (t) => {
  const sb = sandbox(t);
  const backupDir = path.join(sb.homeDir, 'backups');
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ext-')));
  t.after(() => rmTemp(outside));
  // 1. External checkout link: keep, remove, manifest capture, and lockfile restore succeed without touching checkout
  const extSkill = skill(path.join(outside, 'checkout'), 'ext-big', 520);
  const extLink = path.join(sb.root, 'ext-big');
  const agentsLock = path.join(sb.homeDir, '.agents', '.skill-lock.json');
  write(agentsLock, JSON.stringify({ skills: { 'ext-big': { version: '1' } } }));
  link(extSkill, extLink);
  const keepRes = await actOnLargeSkill('keep', 'ext-big', null, { ...sb, backupDir, dryRun: false });
  assert.equal(keepRes.ok, true);
  assert.ok(keepRes.backupId);
  assert.equal(restoreBackupSnapshot(keepRes.backupId, { homeDir: sb.homeDir, backupDir }).ok, true);
  const remRes = await actOnLargeSkill('remove', 'ext-big', null, { ...sb, backupDir, dryRun: false });
  assert.equal(remRes.ok, true);
  assert.ok(remRes.backupId);
  assert.equal(fs.lstatSync(extLink, { throwIfNoEntry: false }), undefined);
  assert.ok(fs.existsSync(extSkill));
  const snap = getBackupSnapshot(remRes.backupId, { homeDir: sb.homeDir, backupDir });
  assert.equal(snap.ok, true);
  const normalizeLinkTarget = (raw) => {
    const resolved = path.resolve(path.dirname(extLink), String(raw).replace(/^\\\\\?\\/, ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  assert.ok(
    snap.snapshot.entries.some(
      (e) =>
        e.kind === 'symlink' &&
        e.path === extLink &&
        typeof e.symlinkTarget === 'string' &&
        e.symlinkTarget.length > 0 &&
        normalizeLinkTarget(e.symlinkTarget) === normalizeLinkTarget(extSkill)
    )
  );
  const extRestore = restoreBackupSnapshot(remRes.backupId, { homeDir: sb.homeDir, backupDir });
  assert.equal(extRestore.ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(agentsLock, 'utf8')), { skills: { 'ext-big': { version: '1' } } });
  // 2. Workspace outside HOME with workspace lockfiles + full round-trip restore via --cwd (extraAllowedRoots)
  const wsDir = path.join(outside, 'workspace');
  const wsSkill = skill(path.join(wsDir, '.agents', 'skills'), 'ws-big', 520);
  const wsLock = path.join(wsDir, '.agents', '.skill-lock.json');
  const rootLock = path.join(wsDir, 'skills-lock.json');
  write(wsLock, JSON.stringify({ skills: { 'ws-big': { version: '1' } } }));
  write(rootLock, JSON.stringify({ skills: { 'ws-big': { version: '1' } } }));
  const wsDone = await actOnLargeSkill('remove', 'ws-big', null, { ...sb, cwd: wsDir, backupDir, dryRun: false });
  assert.equal(wsDone.ok, true);
  assert.ok(wsDone.backupId);
  assert.equal(fs.existsSync(wsSkill), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(wsLock, 'utf8')), { skills: {} });
  assert.deepEqual(JSON.parse(fs.readFileSync(rootLock, 'utf8')), { skills: {} });
  const wsRestore = restoreBackupSnapshot(wsDone.backupId, { homeDir: sb.homeDir, backupDir, extraAllowedRoots: [wsDir] });
  assert.equal(wsRestore.ok, true);
  assert.equal(fs.existsSync(path.join(wsSkill, 'SKILL.md')), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(wsLock, 'utf8')), { skills: { 'ws-big': { version: '1' } } });
  assert.deepEqual(JSON.parse(fs.readFileSync(rootLock, 'utf8')), { skills: { 'ws-big': { version: '1' } } });
  // 3. Custom HERMES_HOME outside HOME (both via opts and via process.env.HERMES_HOME in CLI)
  const customHermes = path.join(outside, 'custom-hermes');
  const hermesAlias = path.join(customHermes, 'skills', 'hermes-alias');
  link(sb.src, hermesAlias);
  const hermesCli = spawnSync(process.execPath, [bin, 'skills', 'remove', 'refactor', '--dry-run', '--json'], {
    cwd: sb.cwd, encoding: 'utf8', shell: false, timeout: 60_000,
    env: {
      ...process.env, HOME: sb.homeDir, USERPROFILE: sb.homeDir, LOCALAPPDATA: sb.localAppData,
      HERMES_HOME: customHermes, HM_CONFIG_DIR: path.join(sb.homeDir, 'config'), HM_BACKUP_DIR: backupDir, HM_OFFLINE: '1',
    },
  });
  assert.equal(hermesCli.status, 0, hermesCli.stderr);
  assert.ok(JSON.parse(hermesCli.stdout).removeLinks.includes('hermes/hermes-alias'));
  const hermesRes = await sb.args('remove', null, { hermesHome: customHermes, backupDir, dryRun: false });
  assert.equal(hermesRes.ok, true);
  assert.ok(hermesRes.removeLinks.includes('hermes/hermes-alias'));
  assert.equal(fs.lstatSync(hermesAlias, { throwIfNoEntry: false }), undefined);
  // 4. WSL workspace boundary excludes /mnt/c/Users/<user> even when a matching alias exists there
  skill(sb.root, 'refactor', 501);
  const wslTarget = path.join(outside, 'wsl-winhome');
  const wslAlias = path.join(wslTarget, '.agents', 'skills', 'wsl-alias');
  link(sb.src, wslAlias);
  const wslLink = path.join(outside, 'wsl-cwd-link');
  link(wslTarget, wslLink);
  const nonWslPreview = await sb.args('remove', null, { cwd: wslLink, isWsl: false, dryRun: true });
  assert.ok(nonWslPreview.removeLinks.includes('workspace-agents/wsl-alias'));
  if (process.platform !== 'win32') {
    const wslPreview = await sb.args('remove', null, {
      cwd: wslLink,
      isWsl: true,
      realpathSync: (p) => (path.resolve(p) === path.resolve(wslLink) ? '/mnt/c/Users/testuser' : fs.realpathSync(p)),
      dryRun: true,
    });
    assert.equal(wslPreview.removeLinks.includes('workspace-agents/wsl-alias'), false);
  }
  // Cross-platform POSIX WSL path guard check (native win32 drive-letter paths are not POSIX WSL paths)
  let wslRealpathCalls = 0;
  const wslPosixPreview = await sb.args('remove', null, {
    cwd: '/home/testuser/winhome',
    isWsl: true,
    lstatSync: () => ({ isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false }),
    realpathSync: () => {
      wslRealpathCalls += 1;
      return '/mnt/c/Users/testuser';
    },
    dryRun: true,
  });
  assert.ok(wslRealpathCalls >= 2);
  assert.equal(wslPosixPreview.removeLinks.includes('workspace-agents/wsl-alias'), false);
});

test('primary selector mismatch, keep TOCTOU, in-place lockfile failure, and external HERMES_HOME uninstall', async (t) => {
  const sb = sandbox(t);
  // 1. Primary copy whose directory name differs from canonical sk.id uses its own selector
  const fooDir = skill(sb.root, 'foo', 5, 'Shared frontmatter');
  const barDir = skill(path.join(sb.homeDir, '.claude', 'skills'), 'bar', 520, 'Shared frontmatter');
  write(path.join(fooDir, 'SKILL.md'), '---\nname: SharedBig\ndescription: Shared\n---\nlean\n');
  write(path.join(barDir, 'SKILL.md'), '---\nname: SharedBig\ndescription: Shared\n---\n' + 'line\n'.repeat(520));
  link(barDir, path.join(sb.homeDir, '.codex', 'skills', 'bar-link'));
  const shared = sb.scan().find((r) => r.name === 'SharedBig');
  assert.equal(shared.id, 'foo');
  assert.match(shared.selector, /^bar@[0-9a-f]{16}$/);
  assert.equal(shared.scope, 'Claude (~/.claude)');
  await assert.rejects(actOnLargeSkill('remove', 'foo', null, { ...sb, dryRun: true }), /exact directory name/);
  const barRemoved = await actOnLargeSkill('remove', shared.selector, null, { ...sb, dryRun: false });
  assert.equal(barRemoved.ok, true);
  assert.equal(fs.existsSync(barDir), false);
  assert.equal(fs.existsSync(fooDir), true);

  // 2. Keep rejects if SKILL.md is replaced with identical bytes during backup
  const origBytes = fs.readFileSync(path.join(sb.src, 'SKILL.md'), 'utf8');
  await assert.rejects(
    sb.args('keep', null, {
      snapshot: async () => {
        fs.unlinkSync(path.join(sb.src, 'SKILL.md'));
        fs.writeFileSync(path.join(sb.src, 'SKILL.md'), origBytes);
        return { ok: true, backupId: 'snap-keep-toctou' };
      },
    }),
    /changed/
  );
  assert.equal(sb.scan().find((r) => r.id === 'refactor').keptLarge, false);

  // 3. In-place swap still installs replacement symlink when only the lockfile write fails
  skill(sb.root, 'refactor', 10);
  const claudeDir = path.join(sb.homeDir, '.claude');
  const bigClaude = skill(path.join(claudeDir, 'skills'), 'refactor', 550);
  const claudeLock = path.join(claudeDir, '.skill-lock.json');
  write(claudeLock, JSON.stringify({ skills: { refactor: { version: '1' } } }));
  const overrideCopy = sb.scan().find((r) => r.id === 'refactor').largeCopies[0];
  const canLockDir = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
  if (canLockDir) {
    fs.chmodSync(claudeDir, 0o500);
    t.after(() => { try { fs.chmodSync(claudeDir, 0o700); } catch {} });
  }
  const lockFailRes = await actOnLargeSkill('replace', overrideCopy.selector, 'refactor', { ...sb, dryRun: false });
  if (canLockDir) {
    fs.chmodSync(claudeDir, 0o700);
    assert.equal(lockFailRes.ok, false);
    assert.ok(lockFailRes.backupId);
  } else {
    assert.equal(lockFailRes.ok, true);
  }
  assert.equal(fs.lstatSync(bigClaude).isSymbolicLink(), true);
  assert.equal(fs.realpathSync.native(bigClaude), fs.realpathSync.native(sb.src));

  // 4. Ordinary skill uninstall covers external HERMES_HOME + legacy default Hermes root and passes backup extraAllowedRoots
  const { planSkillUninstall, skillUninstallExtraRoots } = await import('../../src/skill-uninstall.js');
  const { requiredUninstallSnapshot } = await import('../../src/uninstall.js');
  const extHermes = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-hermes-uninst-')));
  t.after(() => rmTemp(extHermes));
  const canonSkill = skill(sb.root, 'demo-hermes', 10);
  const extHermesLink = path.join(extHermes, 'skills', 'demo-hermes');
  const legacyHermesBase = process.platform === 'win32' ? path.join(sb.localAppData, 'hermes') : path.join(sb.homeDir, '.hermes');
  const legacyHermesLink = path.join(legacyHermesBase, 'skills', 'demo-hermes');
  link(canonSkill, extHermesLink);
  link(canonSkill, legacyHermesLink);
  const plan = planSkillUninstall(['demo-hermes'], { homeDir: sb.homeDir, localAppData: sb.localAppData, hermesHome: extHermes });
  const linkPaths = plan.skills[0].links.map((l) => l.path);
  assert.ok(linkPaths.includes(extHermesLink));
  assert.ok(linkPaths.includes(legacyHermesLink));
  const extraRoots = skillUninstallExtraRoots(plan);
  assert.ok(extraRoots.includes(path.join(extHermes, 'skills')));
  const snapFn = requiredUninstallSnapshot(null, { homeDir: sb.homeDir, backupDir: sb.backupDir, extraAllowedRoots: extraRoots });
  const backupId = await snapFn([extHermesLink, legacyHermesLink, canonSkill]);
  assert.ok(backupId);
  // Deduplicate harness roots when HERMES_HOME points to ~/.claude
  const dupLink = path.join(sb.homeDir, '.claude', 'skills', 'demo-hermes');
  link(canonSkill, dupLink);
  const dupPlan = planSkillUninstall(['demo-hermes'], { homeDir: sb.homeDir, hermesHome: path.join(sb.homeDir, '.claude') });
  assert.equal(dupPlan.skills[0].links.filter((l) => l.path === dupLink).length, 1);
  // Forced relink into custom HERMES_HOME succeeds via allowedSkillRoots and verifies under the same profile
  const { planSkillHarnessLinks, applySkillHarnessLinks, verifySkillHarnessLinks } = await import('../../src/skill-install.js');
  const altDir = skill(sb.root, 'other-target', 5);
  fs.unlinkSync(extHermesLink);
  link(altDir, extHermesLink);
  const linkPlan = await planSkillHarnessLinks(['demo-hermes'], ['hermes'], { homeDir: sb.homeDir, hermesHome: extHermes });
  const linkApplied = await applySkillHarnessLinks(linkPlan, { force: true, backupDir: sb.backupDir });
  assert.equal(linkApplied.ok, true);
  assert.equal(fs.realpathSync.native(extHermesLink), fs.realpathSync.native(canonSkill));
  const linkVerified = await verifySkillHarnessLinks(linkApplied);
  assert.equal(linkVerified.skills[0].harnesses[0].configured, true);
  // Remote HERMES_HOME is reported as blocked and apply returns ok: false
  const remotePlan = await planSkillHarnessLinks(['demo-hermes'], ['hermes'], { homeDir: sb.homeDir, hermesHome: '\\\\server\\share\\hermes' });
  assert.equal(remotePlan.skills[0].targets[0].status, 'blocked');
  assert.equal((await applySkillHarnessLinks(remotePlan)).ok, false);
  // Symlinked HERMES_HOME (including missing child or external symlinked parent) is blocked before writing through it
  const symHermes = path.join(sb.homeDir, 'sym-hermes');
  link(extHermes, symHermes);
  const symPlan = await planSkillHarnessLinks(['demo-hermes'], ['hermes'], { homeDir: sb.homeDir, hermesHome: symHermes });
  assert.equal(symPlan.skills[0].targets[0].status, 'blocked');
  const nestedSymPlan = await planSkillHarnessLinks(['demo-hermes'], ['hermes'], { homeDir: sb.homeDir, hermesHome: path.join(symHermes, 'missing-child') });
  assert.equal(nestedSymPlan.skills[0].targets[0].status, 'blocked');
  const extSymParent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ext-sym-')));
  t.after(() => rmTemp(extSymParent));
  const extSymDir = path.join(extSymParent, 'link-parent');
  link(extHermes, extSymDir);
  const extSymChild = path.join(extSymDir, 'sub-profile');
  fs.mkdirSync(extSymChild, { recursive: true });
  const extSymPlan = await planSkillHarnessLinks(['demo-hermes'], ['hermes'], { homeDir: sb.homeDir, hermesHome: extSymChild });
  assert.equal(extSymPlan.skills[0].targets[0].status, 'blocked');
  // External link replaced by a directory between planning and apply is refused without deleting the directory
  const { applySkillUninstallPlan } = await import('../../src/skill-uninstall.js');
  const swappedPlan = planSkillUninstall(['demo-hermes'], { homeDir: sb.homeDir, localAppData: sb.localAppData, hermesHome: extHermes });
  fs.unlinkSync(extHermesLink);
  const replacedFile = path.join(extHermesLink, 'keep.txt');
  write(replacedFile, 'do not delete');
  const swappedRes = await applySkillUninstallPlan(swappedPlan, { snapshot: async () => 'unused' });
  assert.equal(swappedRes.ok, false);
  assert.equal(fs.readFileSync(replacedFile, 'utf8'), 'do not delete');
  // Lean primary copy with selector is usable as a replacement alternative
  const leanAlt = skill(sb.root, 'lean-orig', 4, 'Shared replace target');
  const leanBar = skill(path.join(sb.homeDir, '.claude', 'skills'), 'lean-bar', 4, 'Shared replace target');
  write(path.join(leanAlt, 'SKILL.md'), '---\nname: LeanTarget\ndescription: Review and refactor modules\n---\nlean\n');
  write(path.join(leanBar, 'SKILL.md'), '---\nname: LeanTarget\ndescription: Review and refactor modules\n---\nlean\n');
  link(leanBar, path.join(sb.homeDir, '.codex', 'skills', 'lean-bar-link'));
  const bigRev = skill(sb.root, 'big-rev', 520, 'Review and refactor modules');
  assert.ok(fs.existsSync(bigRev));
  const bigRow = sb.scan().find((r) => r.id === 'big-rev');
  const selAlt = bigRow.alternatives.find((a) => a.name === 'lean-bar');
  assert.ok(selAlt && selAlt.id.startsWith('lean-bar@'));
  const selPreview = await actOnLargeSkill('replace', 'big-rev', selAlt.id, { ...sb, dryRun: true });
  assert.equal(selPreview.ok, true);
});

test('over-4MiB SKILL.md still counts lines past 256 KiB prefix and TUI renders large skill warning badge', async (t) => {
  const sb = sandbox(t);
  const bigFile = path.join(sb.root, 'huge-file', 'SKILL.md');
  const padLine = 'x'.repeat(2048) + '\n';
  const bigContent = '---\nname: huge-file\ndescription: Huge file\n---\n' + padLine.repeat(2100);
  write(bigFile, bigContent);
  const statBytes = Buffer.byteLength(bigContent, 'utf8');
  assert.ok(statBytes > 4 * 1024 * 1024);
  const fp = measureSkillFootprint(bigFile, { text: bigContent.slice(0, 256 * 1024), truncated: true, sizeBytes: statBytes }, 'user-authored');
  assert.equal(fp.bloated, true);
  assert.equal(fp.capped, true);
  // TUI ecosystem rendering shows warning status and badge for unique unsuppressed large skill
  const { getEcosystemItems, buildEcosystemMasterPanel } = await import('../../src/tui/ecosystem.js');
  const { createInitialTuiState } = await import('../../src/tui/state.js');
  const skills = sb.scan();
  const state = createInitialTuiState({ loading: false });
  state.tab = 'ecosystem';
  state.ecoSection = 'issues';
  state.ecosystem = { skills, mcpServers: [], mcpGroups: [], lsps: [], configs: [], rules: [], hooks: [] };
  const issueRows = getEcosystemItems(state);
  const bigRow = issueRows.find((r) => r.kind === 'skill' && r.skill?.id === 'refactor');
  assert.equal(bigRow.hasIssue, true);
  assert.equal(bigRow.isLargeSkill, true);
  const issuesScreen = buildEcosystemMasterPanel(state, 120, 30).join('\n');
  assert.ok(issuesScreen.includes('large skill'), 'Issues view should show large skill status');
  state.ecoSection = 'skill';
  const skillScreen = buildEcosystemMasterPanel(state, 120, 30).join('\n');
  assert.ok(skillScreen.includes('large skill'), 'Skills table should show large skill badge');
});

test('shared HERMES_HOME root installs once and remote HERMES_HOME still cleans local Hermes links', async (t) => {
  const sb = sandbox(t);
  const { planSkillHarnessLinks, applySkillHarnessLinks } = await import('../../src/skill-install.js');
  const { planSkillUninstall, applySkillUninstallPlan } = await import('../../src/skill-uninstall.js');
  const demoDir = skill(sb.root, 'shared-hermes-skill', 5, 'Shared root skill');
  const claudeHome = path.join(sb.homeDir, '.claude');
  const sharedPlan = await planSkillHarnessLinks(['shared-hermes-skill'], ['claude', 'hermes'], {
    homeDir: sb.homeDir,
    hermesHome: claudeHome,
  });
  const applied = await applySkillHarnessLinks(sharedPlan);
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.skills[0].targets.map((r) => r.status), ['linked', 'linked']);

  // Remote UNC HERMES_HOME must not hide the local default Hermes link during uninstall
  const defaultHermesSkills = process.platform === 'win32'
    ? path.join(sb.localAppData, 'hermes', 'skills')
    : path.join(sb.homeDir, '.hermes', 'skills');
  const localHermesLink = path.join(defaultHermesSkills, 'shared-hermes-skill');
  link(demoDir, localHermesLink);
  const uninstallPlan = planSkillUninstall(['shared-hermes-skill'], {
    homeDir: sb.homeDir,
    localAppData: sb.localAppData,
    hermesHome: '\\\\remote-host\\share\\hermes',
  });
  assert.ok(uninstallPlan.skills[0].links.some((l) => l.path === localHermesLink));
  const res = await applySkillUninstallPlan(uninstallPlan, { snapshot: async () => 'bak-remote-hermes' });
  assert.equal(res.ok, true);
  assert.equal(fs.lstatSync(localHermesLink, { throwIfNoEntry: false }), undefined);
});

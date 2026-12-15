import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanSkills } from '../src/ecosystem/skills.js';
import { actOnLargeSkill } from '../src/skill-size-actions.js';
import { keptFile, largeSkillFinding, leanCatalog } from '../src/skill-overlap.js';
import { loadBundledRegistry } from '../src/registry.js';
import { getItemFixTier } from '../src/doctor-fixers.js';
import { rmTemp } from './helpers/rm-temp.js';

const bin = fileURLToPath(new URL('../bin/hm.js', import.meta.url));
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
  const opts = { homeDir, localAppData, cwd };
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
  assert.equal(getItemFixTier(largeSkillFinding(sk)), 'confirm-with-diff');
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
  assert.ok(sb.cli('skills', 'keep', 'refactor', '--yes', '--json').json().backupId);
  assert.equal(fs.readFileSync(kept, 'utf8'), 'keep\n');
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
  const { createInitialTuiState } = await import('../src/tui/state.js');
  const { createActionMenuController } = await import('../src/tui/action-menu.js');
  const { handleDoctorTabKeypress } = await import('../src/tui/keypress/doctor-tab.js');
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

// #617: `hm install skill-*` links catalog skills from ~/.agents/skills into detected harnesses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import {
  applySkillHarnessLinks,
  detectSkillInstallHarnesses,
  parseSkillHarnessList,
  planSkillHarnessLinks,
  publicSkillPlan,
  resolveCatalogSkillNames,
  verifySkillHarnessLinks,
} from '../../src/skill-install.js';
import { createSkillHarnessLink } from '../../src/doctor-fixers.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { createCliContext, parseCliArgs } from '../../src/cli/shared.js';
import { cmdInstall } from '../../src/cli/packages.js';
import { linkSkillsAfterInstall, selectSkillHarnesses } from '../../src/cli/skill-install.js';

const IS_WIN = process.platform === 'win32';
const LINK = IS_WIN ? 'junction' : 'symlink';
const ROOT = {
  agents: ['.agents', 'skills'],
  claude: ['.claude', 'skills'],
  codex: ['.codex', 'skills'],
  cursor: ['.cursor', 'skills'],
};

function tmpHome(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-617-')));
  t.after(() => rmTemp(dir));
  return dir;
}
const dirOf = (home, scope, name) => path.join(home, ...ROOT[scope], name);
function putSkill(home, scope, name, version, body = 'Use it well.') {
  const dir = dirOf(home, scope, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: demo\nversion: ${version}\n---\n${body}\n`);
  return dir;
}
const readMd = (dir) => fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
const isLink = (p) => fs.lstatSync(p).isSymbolicLink();
const resolvesTo = (p, canon) => fs.realpathSync.native(p) === fs.realpathSync.native(canon);
function mockBackup(result = null) {
  const calls = [];
  const fn = async (action, targets) => {
    calls.push({ action, targets: [...targets] });
    return result || { ok: true, snapshot: { id: '20261211T000000Z-0badf00d', skipped: [] } };
  };
  return { fn, calls };
}
const statuses = (res) => Object.fromEntries(res.skills[0].targets.map((r) => [r.id, r.status]));

// ── 1. Selection ──────────────────────────────────────────────────────────────

test('parseSkillHarnessList accepts ids and aliases and reports unknown ids', () => {
  assert.deepEqual(parseSkillHarnessList('claude, codex-cli,agy,claude'), { ids: ['claude', 'codex', 'antigravity'], unknown: [] });
  assert.deepEqual(parseSkillHarnessList('claude,vim'), { ids: ['claude'], unknown: ['vim'] });
  assert.deepEqual(parseSkillHarnessList(''), { ids: [], unknown: [] });
});

test('detectSkillInstallHarnesses detects harness homes, skill roots and installed CLIs', (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.cursor', 'skills'), { recursive: true });
  const found = detectSkillInstallHarnesses({ homeDir: home, platform: 'linux', installedHarnessIds: ['agy'] });
  assert.deepEqual(found.filter((h) => h.detected).map((h) => h.id), ['claude', 'antigravity', 'cursor']);
  assert.equal(found.find((h) => h.id === 'claude').path, '~/.claude/skills');
  assert.ok(found.every((h) => !h.path.includes(home)), 'paths never name the home directory');
});

test('resolveCatalogSkillNames: selector, lockfile records for the repo, then catalog skillIds', (t) => {
  const home = tmpHome(t);
  assert.deepEqual(resolveCatalogSkillNames({ skillRepo: 'blader/humanizer@humanizer' }, { homeDir: home }), ['humanizer']);
  assert.deepEqual(resolveCatalogSkillNames({ skillRepo: 'acme/pack', skillSelector: 'one' }, { homeDir: home }), ['one']);
  assert.deepEqual(resolveCatalogSkillNames({ skillRepo: 'acme/pack', skillIds: ['a', '../x'] }, { homeDir: home }), ['a']);
  fs.mkdirSync(path.join(home, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.agents', '.skill-lock.json'),
    JSON.stringify({
      version: 3,
      skills: {
        zeta: { source: 'acme/pack', sourceUrl: 'https://github.com/acme/pack.git' },
        alpha: { source: 'other/repo', sourceUrl: 'https://github.com/Acme/Pack' },
        beta: { source: 'other/repo' },
        '../evil': { source: 'acme/pack' },
      },
    })
  );
  assert.deepEqual(resolveCatalogSkillNames({ skillRepo: 'acme/pack', skillIds: ['a'] }, { homeDir: home }), ['alpha', 'zeta']);
});

test('selectSkillHarnesses: --harnesses validates ids, --no-link skips, --yes takes every detected harness', async (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.codex'));
  const ctx = (argv) => createCliContext(parseCliArgs(['install', 'skill-x', ...argv]));
  const target = { id: 'skill-x', name: 'X', discoverKind: 'skill' };
  const deps = { homeDir: home, platform: 'linux' };
  assert.deepEqual((await selectSkillHarnesses(ctx(['--yes']), target, deps)).ids, ['claude', 'codex']);
  assert.deepEqual((await selectSkillHarnesses(ctx(['--harnesses', 'codex']), target, deps)).ids, ['codex']);
  assert.equal((await selectSkillHarnesses(ctx(['--no-link']), target, deps)).skipped, 'no-configure');
  assert.equal((await selectSkillHarnesses(ctx(['--no-configure']), target, deps)).skipped, 'no-configure');
  await assert.rejects(selectSkillHarnesses(ctx(['--harnesses', 'vim']), target, deps), (e) => e.exitCode === 2 && e.code === 'INVALID_OPTION');
  await assert.rejects(selectSkillHarnesses(ctx(['--harnesses', 'cursor']), target, deps), (e) => e.code === 'HARNESS_NOT_DETECTED');
  const answers = ['vim', 'codex'];
  const picked = await selectSkillHarnesses(ctx([]), target, { ...deps, canPromptInteractively: () => true, promptLine: async () => answers.shift() });
  assert.deepEqual(picked.ids, ['codex']);
});

// ── 2. Plan and apply ─────────────────────────────────────────────────────────

test('links into every harness: new links, older copies replaced after one backup, local edits kept', async (t) => {
  const home = tmpHome(t);
  const canon = putSkill(home, 'agents', 'demo', '2.0.0');
  putSkill(home, 'claude', 'demo', '1.0.0');
  putSkill(home, 'cursor', 'demo', '2.0.0', 'My local edit.');
  const plan = await planSkillHarnessLinks(['demo'], ['claude', 'codex', 'cursor'], { homeDir: home });
  assert.deepEqual(statuses(plan), { claude: 'replace', codex: 'link', cursor: 'conflict' });
  const pub = JSON.stringify(publicSkillPlan(plan));
  assert.ok(!pub.includes(home) && !pub.includes('_plan'), 'public plan hides internals and the home path');

  const backup = mockBackup();
  const applied = await applySkillHarnessLinks(plan, { createBackup: backup.fn });
  assert.equal(applied.ok, true);
  assert.equal(applied.backupId, '20261211T000000Z-0badf00d');
  assert.equal(backup.calls.length, 1, 'one backup for the batch');
  assert.ok(backup.calls[0].targets.some((p) => p.startsWith(dirOf(home, 'claude', 'demo'))), 'the replaced copy is backed up');
  assert.ok(!backup.calls[0].targets.some((p) => p.startsWith(dirOf(home, 'cursor', 'demo'))), 'the kept copy is not touched');
  assert.deepEqual(statuses(applied), { claude: 'replaced', codex: 'linked', cursor: 'conflict' });
  for (const scope of ['claude', 'codex']) {
    assert.ok(isLink(dirOf(home, scope, 'demo')), `${scope} is a ${LINK}`);
    assert.ok(resolvesTo(dirOf(home, scope, 'demo'), canon));
  }
  assert.match(readMd(dirOf(home, 'cursor', 'demo')), /My local edit/);

  const verified = await verifySkillHarnessLinks(applied);
  const rows = Object.fromEntries(verified.skills[0].harnesses.map((h) => [h.id, h]));
  assert.equal(rows.claude.configured, true);
  assert.equal(rows.claude.linkType, LINK);
  assert.equal(rows.claude.version, '2.0.0');
  assert.equal(rows.codex.configured, true);
  assert.equal(rows.cursor.configured, false);
  assert.equal(verified.skills[0].canonical.version, '2.0.0');
});

test('--force replaces a conflicting copy (after the backup) and a link to another directory', async (t) => {
  const home = tmpHome(t);
  const canon = putSkill(home, 'agents', 'demo', '2.0.0');
  putSkill(home, 'cursor', 'demo', '3.0.0');
  const elsewhere = path.join(home, 'dev', 'demo');
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.writeFileSync(path.join(elsewhere, 'SKILL.md'), '---\nname: demo\n---\nDev copy.\n');
  fs.mkdirSync(path.join(home, ...ROOT.claude), { recursive: true });
  fs.symlinkSync(elsewhere, dirOf(home, 'claude', 'demo'), IS_WIN ? 'junction' : 'dir');
  const plan = await planSkillHarnessLinks(['demo'], ['claude', 'cursor'], { homeDir: home });
  assert.deepEqual(statuses(plan), { claude: 'conflict', cursor: 'conflict' });
  assert.match(plan.skills[0].targets[1].reason, /newer copy \(3\.0\.0 > 2\.0\.0\)/);

  const kept = await applySkillHarnessLinks(plan, { createBackup: mockBackup().fn });
  assert.deepEqual(statuses(kept), { claude: 'conflict', cursor: 'conflict' });
  assert.ok(resolvesTo(dirOf(home, 'claude', 'demo'), elsewhere));

  const backup = mockBackup();
  const forced = await applySkillHarnessLinks(plan, { force: true, createBackup: backup.fn });
  assert.deepEqual(statuses(forced), { claude: 'linked', cursor: 'replaced' });
  assert.equal(backup.calls.length, 1);
  assert.ok(resolvesTo(dirOf(home, 'claude', 'demo'), canon));
  assert.ok(resolvesTo(dirOf(home, 'cursor', 'demo'), canon));
  assert.ok(fs.existsSync(path.join(elsewhere, 'SKILL.md')), 'the old link target is left alone');
});

test('a failed backup replaces nothing; new links are still created', async (t) => {
  const home = tmpHome(t);
  putSkill(home, 'agents', 'demo', '2.0.0');
  putSkill(home, 'claude', 'demo', '1.0.0');
  const plan = await planSkillHarnessLinks(['demo'], ['claude', 'codex'], { homeDir: home });
  const applied = await applySkillHarnessLinks(plan, { createBackup: mockBackup({ ok: false, error: 'disk full' }).fn });
  assert.equal(applied.ok, false);
  assert.deepEqual(statuses(applied), { claude: 'error', codex: 'linked' });
  assert.equal(isLink(dirOf(home, 'claude', 'demo')), false);
  assert.match(readMd(dirOf(home, 'claude', 'demo')), /version: 1\.0\.0/);
});

test('a real #259 pre-mutation snapshot holds the replaced copy', async (t) => {
  const home = tmpHome(t);
  const configDir = path.join(home, 'hm-config');
  const prev = process.env.HM_CONFIG_DIR;
  process.env.HM_CONFIG_DIR = configDir;
  t.after(() => (prev === undefined ? delete process.env.HM_CONFIG_DIR : (process.env.HM_CONFIG_DIR = prev)));
  putSkill(home, 'agents', 'demo', '2.0.0');
  putSkill(home, 'claude', 'demo', '1.0.0');
  const plan = await planSkillHarnessLinks(['demo'], ['claude'], { homeDir: home });
  const applied = await applySkillHarnessLinks(plan, { configDir });
  assert.equal(applied.ok, true, JSON.stringify(applied.skills[0].targets));
  assert.ok(applied.backupId);
  const { getBackupSnapshot } = await import('../../src/backup.js');
  const snap = getBackupSnapshot(applied.backupId, { configDir });
  assert.ok(JSON.stringify(snap).includes('SKILL.md'));
});

test('--strategy copy writes a full copy, and an identical copy is already present', async (t) => {
  const home = tmpHome(t);
  const canon = putSkill(home, 'agents', 'demo', '2.0.0');
  fs.mkdirSync(path.join(canon, 'refs'));
  fs.writeFileSync(path.join(canon, 'refs', 'guide.md'), 'guide\n');
  putSkill(home, 'cursor', 'demo', '2.0.0');
  fs.mkdirSync(path.join(dirOf(home, 'cursor', 'demo'), 'refs'));
  fs.writeFileSync(path.join(dirOf(home, 'cursor', 'demo'), 'refs', 'guide.md'), 'guide\n');
  const plan = await planSkillHarnessLinks(['demo'], ['claude', 'cursor'], { homeDir: home, strategy: 'copy' });
  assert.deepEqual(statuses(plan), { claude: 'link', cursor: 'present' });
  const applied = await applySkillHarnessLinks(plan, { createBackup: mockBackup().fn });
  assert.deepEqual(statuses(applied), { claude: 'linked', cursor: 'present' });
  const copy = dirOf(home, 'claude', 'demo');
  assert.equal(isLink(copy), false);
  assert.equal(fs.readFileSync(path.join(copy, 'refs', 'guide.md'), 'utf8'), 'guide\n');
  const verified = await verifySkillHarnessLinks(applied);
  assert.deepEqual(verified.skills[0].harnesses.map((h) => [h.id, h.configured, h.linkType]), [
    ['claude', true, 'copy'],
    ['cursor', true, 'copy'],
  ]);
  assert.equal(verified.skills[0].versionDrift, false);
});

test('an existing link to the canonical copy is present; a missing canonical copy blocks', async (t) => {
  const home = tmpHome(t);
  const canon = putSkill(home, 'agents', 'demo', '1.0.0');
  fs.mkdirSync(path.join(home, ...ROOT.claude), { recursive: true });
  fs.symlinkSync(canon, dirOf(home, 'claude', 'demo'), IS_WIN ? 'junction' : 'dir');
  const plan = await planSkillHarnessLinks(['demo', 'ghost'], ['claude'], { homeDir: home });
  assert.equal(plan.skills[0].targets[0].status, 'present');
  assert.equal(plan.skills[0].targets[0].linkType, LINK);
  assert.equal(plan.skills[1].targets[0].status, 'blocked');
  const preview = await planSkillHarnessLinks(['ghost'], ['claude'], { homeDir: home, preview: true });
  assert.equal(preview.skills[0].targets[0].status, 'pending');
});

test('createSkillHarnessLink never replaces an existing entry and refuses paths outside skill roots', (t) => {
  const home = tmpHome(t);
  const canon = putSkill(home, 'agents', 'demo', '1.0.0');
  const taken = putSkill(home, 'claude', 'demo', '0.1.0');
  for (const strategy of ['link', 'copy']) {
    const res = createSkillHarnessLink(canon, taken, { homeDir: home, strategy });
    assert.equal(res.ok, false, strategy);
    assert.equal(res.code, 'TARGET_EXISTS', strategy);
    assert.match(readMd(taken), /0\.1\.0/);
  }
  const empty = path.join(home, ...ROOT.cursor, 'demo');
  fs.mkdirSync(empty, { recursive: true });
  assert.equal(createSkillHarnessLink(canon, empty, { homeDir: home, strategy: 'copy' }).code, 'TARGET_EXISTS', 'an empty directory is not replaced');
  assert.deepEqual(fs.readdirSync(empty), []);
  const outsideHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-617-out-')));
  t.after(() => rmTemp(outsideHome));
  fs.symlinkSync(outsideHome, path.join(home, '.codex'), IS_WIN ? 'junction' : 'dir');
  assert.equal(createSkillHarnessLink(canon, dirOf(home, 'codex', 'demo'), { homeDir: home }).code, 'ROOT_UNSAFE');
  assert.deepEqual(fs.readdirSync(outsideHome), [], 'mkdir never creates a directory through a linked ancestor');
  const custom = path.join(home, 'opt', 'x', 'skills');
  const made = createSkillHarnessLink(canon, path.join(custom, 'demo'), { homeDir: home, allowedSkillRoots: [custom] });
  assert.equal(made.ok, true, 'a custom root under a missing anchor is created');
  const outside = createSkillHarnessLink(canon, path.join(home, 'elsewhere', 'demo'), { homeDir: home });
  assert.equal(outside.code, 'OUTSIDE_SKILL_ROOTS');
  assert.ok(!outside.error.includes(home), 'errors never name the home directory');
});

// ── 3. Scans see the links ────────────────────────────────────────────────────

test('hm skills and hm discover skills see links in the codex, cursor and opencode roots', async (t) => {
  const home = tmpHome(t);
  putSkill(home, 'agents', 'demo', '1.0.0');
  const plan = await planSkillHarnessLinks(['demo'], ['claude', 'codex', 'cursor', 'opencode'], { homeDir: home });
  const applied = await applySkillHarnessLinks(plan, { createBackup: mockBackup().fn });
  assert.equal(applied.ok, true);
  const skills = scanSkills({ home, cwd: home });
  const sk = skills.find((s) => s.name === 'demo');
  const scopes = sk.copyHashes.map((c) => c.scope).sort();
  assert.deepEqual(scopes, ['Claude (~/.claude)', 'Codex (~/.codex)', 'Cursor (~/.cursor)', 'OpenCode (~/.config/opencode)', 'Universal (~/.agents)']);
  assert.equal(sk.versionMismatch, false);
  const catalog = buildDiscoverCatalog(
    { harnesses: [], ecosystem: { skills } },
    { registry: { skills: [{ id: 'skill-demo', name: 'Demo', skillIds: ['demo'], skillRepo: 'acme/demo@demo', homepage: 'https://example.com' }] } }
  );
  const item = catalog.find((i) => i.id === 'skill-demo');
  assert.ok(item, 'the catalog lists the demo skill');
  assert.deepEqual(item.configuredHarnesses, ['claude', 'codex', 'cursor', 'opencode']);
});

// ── 4. CLI ────────────────────────────────────────────────────────────────────

const ENTRY = { id: 'skill-demo', name: 'Demo', skillRepo: 'acme/demo@demo', skillIds: ['demo'], discoverKind: 'skill', defaultInstall: { label: 'npx skills add', cmd: 'npx', args: [] } };

async function runInstall(home, argv, { install = null, extra = {} } = {}) {
  const prevExit = process.exitCode;
  const origLog = console.log;
  const origErr = console.error;
  const out = [];
  const err = [];
  let installs = 0;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  const backup = mockBackup();
  try {
    await cmdInstall(createCliContext(parseCliArgs(['install', 'skill-demo', ...argv])), {
      scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
      desktop: { scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }) },
      ecosystem: { scanEcosystemAsync: async () => ({}) },
      registry: { getActiveRegistry: () => null, refreshRemoteRegistry: async () => null },
      discover: {
        buildDiscoverCatalog: () => [{ ...ENTRY, alreadyInstalled: false }],
        isEntrySupportedInEnvironment: () => true,
        detectMissingInstallPrerequisite: () => null,
        resolveInstalledPrerequisiteTarget: () => ({ resolved: true }),
      },
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
      installDiscoverHarness: async () => {
        installs++;
        if (install) install();
        return { ok: true, code: 0 };
      },
      skillDrift: { scanSkills: async () => [], loadConfig: async () => ({}) },
      skillInstall: { homeDir: home, platform: process.platform, createBackup: backup.fn, ...extra },
    });
    return { exitCode: process.exitCode, out: out.join('\n'), err: err.join('\n'), installs, backup };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExit;
  }
}

test('hm install <skill> --yes --json installs, links every detected harness and reports zero drift', async (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.codex'));
  putSkill(home, 'claude', 'demo', '0.9.0');
  const r = await runInstall(home, ['--yes', '--json'], { install: () => putSkill(home, 'agents', 'demo', '1.0.0') });
  assert.equal(r.installs, 1);
  assert.equal(r.exitCode, 0, r.err);
  const json = JSON.parse(r.out);
  assert.equal(json.ok, true);
  assert.equal(json.skillLinks.configure, true);
  assert.equal(json.skillLinks.strategy, 'link');
  assert.equal(json.skillLinks.backupId, '20261211T000000Z-0badf00d');
  const [demo] = json.skillLinks.skills;
  assert.equal(demo.name, 'demo');
  assert.equal(demo.versionDrift, false);
  assert.deepEqual(demo.harnesses.map((h) => [h.id, h.status, h.configured, h.linkType, h.version]), [
    ['claude', 'replaced', true, LINK, '1.0.0'],
    ['codex', 'linked', true, LINK, '1.0.0'],
  ]);
  assert.ok(!r.out.includes(home), 'JSON output never names the home directory');
});

test('hm install <skill> --dry-run --json previews pending links and writes nothing', async (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, '.claude'));
  const r = await runInstall(home, ['--dry-run', '--json']);
  assert.equal(r.installs, 0);
  const json = JSON.parse(r.out);
  assert.equal(json.dryRun, true);
  assert.deepEqual(json.skillLinks.skills[0].harnesses.map((h) => [h.id, h.status]), [['claude', 'pending']]);
  assert.equal(fs.existsSync(path.join(home, ...ROOT.claude)), false);
});

test('hm install <skill> --no-link installs only; --strategy copy copies; conflicts need --force', async (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, '.codex'));
  const install = () => putSkill(home, 'agents', 'demo', '1.0.0');
  const none = await runInstall(home, ['--no-link', '--json'], { install });
  assert.deepEqual(JSON.parse(none.out).skillLinks, { configure: false, reason: 'no-configure', skills: [] });
  assert.equal(fs.existsSync(path.join(home, ...ROOT.codex)), false);

  const copy = await runInstall(home, ['--yes', '--json', '--strategy', 'copy'], { install });
  const row = JSON.parse(copy.out).skillLinks.skills[0].harnesses[0];
  assert.deepEqual([row.id, row.status, row.linkType], ['codex', 'linked', 'copy']);
  assert.equal(isLink(dirOf(home, 'codex', 'demo')), false);

  fs.appendFileSync(path.join(dirOf(home, 'codex', 'demo'), 'SKILL.md'), 'local edit\n');
  const kept = await runInstall(home, ['--yes', '--json'], { install });
  assert.equal(kept.exitCode, 0);
  assert.equal(JSON.parse(kept.out).skillLinks.skills[0].harnesses[0].status, 'conflict');
  assert.match(readMd(dirOf(home, 'codex', 'demo')), /local edit/);

  const forced = await runInstall(home, ['--yes', '--json', '--force'], { install });
  assert.equal(JSON.parse(forced.out).skillLinks.skills[0].harnesses[0].status, 'replaced');
  assert.equal(forced.backup.calls.length, 1);
  assert.ok(isLink(dirOf(home, 'codex', 'demo')));
});

test('interactive install asks before it replaces a conflicting copy', async (t) => {
  const home = tmpHome(t);
  putSkill(home, 'agents', 'demo', '1.0.0');
  putSkill(home, 'claude', 'demo', '1.0.0', 'Edited.');
  const origLog = console.log;
  const origErr = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    for (const answer of [false, true]) {
      const ctx = createCliContext(parseCliArgs(['install', 'skill-demo']));
      const res = await linkSkillsAfterInstall(ctx, ENTRY, { ids: ['claude'], detected: [], skipped: null }, {
        homeDir: home,
        canPromptInteractively: () => true,
        promptConfirm: async () => answer,
        createBackup: mockBackup().fn,
      });
      assert.equal(res.value.skills[0].harnesses[0].status, answer ? 'replaced' : 'conflict');
      assert.equal(isLink(dirOf(home, 'claude', 'demo')), answer);
    }
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
});

test('--strategy and --no-link are rejected on non-skill items', async () => {
  const { checkSkillInstallFlags } = await import('../../src/cli/skill-install.js');
  const ctx = (argv) => createCliContext(parseCliArgs(['install', 'x', ...argv]));
  for (const flag of [['--strategy', 'copy'], ['--no-link']]) {
    assert.throws(() => checkSkillInstallFlags(ctx(flag), { discoverKind: 'mcp' }), (e) => e.exitCode === 2 && e.code === 'INVALID_OPTION');
    assert.doesNotThrow(() => checkSkillInstallFlags(ctx(flag), { discoverKind: 'skill' }));
  }
});

// ── 5. TUI ────────────────────────────────────────────────────────────────────

test('TUI Discover install: skill confirm lists detected harnesses and links only the checked ones', async (t) => {
  const { createInstallActions } = await import('../../src/tui/actions/install.js');
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, '.claude'));
  fs.mkdirSync(path.join(home, '.codex'));
  const linked = [];
  const state = { harnesses: [], registry: null };
  const actions = createInstallActions({
    state,
    runtime: {},
    actions: {},
    services: {
      homeDir: home,
      isCommandAvailable: () => true,
      runStandaloneDiscoverInstall: async () => ({ ok: true, code: 0 }),
      runSkillHarnessLink: async (it, ids) => (linked.push([it.id, ids]), { ok: true, skills: [] }),
    },
    core: {
      env: {},
      setNotice: () => {},
      render: () => {},
      getActiveItem: () => null,
      runInModal: async (_title, fn) => fn(() => {}, new AbortController().signal),
    },
  });
  actions.confirmInstallDiscoverItem(ENTRY);
  const ids = state.confirm.toggles.map((x) => x.id);
  assert.ok(ids.includes('claude') && ids.includes('codex'), ids.join(','));
  const toggles = state.confirm.toggles.map((x) => ({ ...x, checked: x.id === 'codex' }));
  await state.confirm.onConfirm({ source: 'keyboard', toggles });
  assert.deepEqual(linked, [['skill-demo', ['codex']]]);

  actions.confirmBatchInstallDiscover([ENTRY]);
  await state.confirm.onConfirm({ source: 'keyboard', toggles: state.confirm.toggles.map((x) => ({ ...x, checked: x.id === 'claude' })) });
  assert.deepEqual(linked[1], ['skill-demo', ['claude']]);
});

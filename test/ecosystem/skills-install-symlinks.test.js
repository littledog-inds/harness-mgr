import test, { describe } from 'node:test';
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
import { createSkillHarnessLink, getItemFixTier } from '../../src/doctor-fixers.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { createCliContext, parseCliArgs } from '../../src/cli/shared.js';
import { cmdInstall } from '../../src/cli/packages.js';
import { linkSkillsAfterInstall, selectSkillHarnesses } from '../../src/cli/skill-install.js';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanEcosystem } from '../../src/ecosystem.js';
import { checkEcosystemHealth, runDoctorDiagnostics } from '../../src/doctor.js';
import {
  getEcosystemItems,
  buildEcosystemMasterPanel,
  buildEcosystemInspectorPanel,
  buildEcosystemActionMenu,
} from '../../src/tui/ecosystem.js';
import { stripAnsi } from '../../src/ansi.js';
import { IS_WIN } from '../../src/platform.js';
import { checkEcosystemHealth as checkEcosystemHealth__2 } from '../../src/doctor/ecosystem-health.js';
import { checkInstructionAndRulesHygiene } from '../../src/doctor/instructions.js';
import {
  buildRedactedDoctorHandoffPrompt,
  buildRedactedDoctorPreview,
  buildTier3RemediationSteps,
  redactDoctorText,
} from '../../src/doctor-tier3.js';
import { inferSkillHarnessFromScopeOrPath, isDanglingSymlinkFinding } from '../../src/doctor/dangling-preview.js';
import { stripExtendedLocalDrivePrefix } from '../../src/doctor/dangling-links.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { stripAnsi as stripAnsi__2 } from '../../src/text.js';

describe('skill-install-harness-617', () => {
// #617: `hm install skill-*` links catalog skills from ~/.agents/skills into detected harnesses.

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
});

describe('skill-symlinks-257', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN_HM = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');

function makeSandbox(prefix) {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = fs.realpathSync.native(rawRoot);
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const appData = path.join(homeDir, 'AppData', 'Roaming');
  const hermesHome = IS_WIN ? path.join(localAppData, 'hermes') : path.join(homeDir, '.hermes');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  return { root, homeDir, cwd, localAppData, appData, hermesHome };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createDirLink(targetDir, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(targetDir, linkPath, IS_WIN ? 'junction' : 'dir');
}

function runHmCli(args, { homeDir, cwd, root, localAppData, appData }) {
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    HM_CONFIG_DIR: path.join(root, 'hm-cfg'),
    NO_COLOR: '1',
    COLUMNS: '120',
  };
  return execFileSync(process.execPath, [BIN_HM, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('#257: 1 physical copy + 1 valid symlink/junction is healthy across ecosystem, doctor, CLI, and TUI', (t) => {
  const sb = makeSandbox('hm-257-healthy-');
  t.after(() => rmTemp(sb.root));

  const physicalDir = path.join(sb.homeDir, '.agents', 'skills', 'shared-skill');
  writeFileEnsure(
    path.join(physicalDir, 'SKILL.md'),
    '---\nname: shared-skill\nversion: 1.2.0\ndescription: Shared via symlink.\n---\n# Shared Skill\n'
  );
  const claudeLinkDir = path.join(sb.homeDir, '.claude', 'skills', 'shared-skill');
  createDirLink(physicalDir, claudeLinkDir);

  const eco = scanEcosystem({
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    localAppDataDir: sb.localAppData,
    appDataDir: sb.appData,
    pathEnv: '',
  });
  const sk = eco.skills.find((s) => s.name === 'shared-skill');
  assert.ok(sk, 'shared-skill should be discovered');
  assert.equal(sk.physicalCopyCount, 1);
  assert.equal(sk.symlinkCount, 1);
  assert.equal(sk.danglingCount, 0);
  assert.equal(sk.hasDanglingSymlink, false);
  assert.equal(sk.symlinkShared, true);
  assert.equal(sk.duplicate, false);
  assert.equal(sk.duplicateStatus, 'unique');
  assert.equal(sk.isIdenticalDuplicate, false);
  assert.equal(sk.isOverride, false);
  assert.equal(sk.physicalLocations.length, 1);
  assert.equal(sk.symlinkLocations.length, 1);
  assert.equal(sk.danglingLocations.length, 0);

  const physLoc = sk.physicalLocations[0];
  assert.equal(physLoc.isSymlink, false);
  assert.equal(physLoc.symlinkTarget, null);
  assert.equal(physLoc.isDanglingSymlink, false);

  const symLoc = sk.symlinkLocations[0];
  assert.equal(symLoc.isSymlink, true);
  assert.equal(symLoc.isDanglingSymlink, false);
  assert.ok(typeof symLoc.symlinkTarget === 'string' && symLoc.symlinkTarget.includes('shared-skill'));
  assert.ok(symLoc.symlinkTarget.startsWith('~'), `symlinkTarget should redact home dir to ~: ${symLoc.symlinkTarget}`);

  // Doctor: 0 duplicate warnings, 0 override warnings, 0 dangling errors
  const health = checkEcosystemHealth(eco);
  assert.equal(
    health.items.filter((it) => it.kind === 'skill-duplicate' || it.kind === 'skill-override').length,
    0,
    '1 physical copy + 1 valid symlink must produce 0 duplicate/override diagnostics'
  );
  assert.equal(
    health.items.filter((it) => it.kind === 'instruction-hygiene').length,
    0,
    'Valid symlink must not produce dangling symlink error'
  );

  const diag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    ecosystem: eco,
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    configFiles: [],
    pathEnv: '',
  });
  assert.equal(
    diag.items.some((it) => it.kind === 'skill-duplicate' || it.kind === 'skill-override'),
    false
  );
  assert.equal(
    diag.items.some((it) => it.kind === 'instruction-hygiene' && /dangling|broken symlink/i.test(it.title)),
    false
  );

  // CLI: hm skills --json exposes symlink fields per location
  const cliJson = JSON.parse(runHmCli(['skills', '--json'], sb));
  const cliSkill = cliJson.find((s) => s.name === 'shared-skill');
  assert.ok(cliSkill);
  assert.equal(cliSkill.physicalCopyCount, 1);
  assert.equal(cliSkill.symlinkCount, 1);
  assert.equal(cliSkill.danglingCount, 0);
  assert.equal(cliSkill.duplicate, false);
  assert.equal(cliSkill.copyHashes.length, 2);
  const cliPhys = cliSkill.copyHashes.find((c) => !c.isSymlink);
  const cliSym = cliSkill.copyHashes.find((c) => c.isSymlink);
  assert.ok(cliPhys && cliPhys.isSymlink === false && cliPhys.symlinkTarget === null && cliPhys.isDanglingSymlink === false);
  assert.ok(cliSym && cliSym.isSymlink === true && typeof cliSym.symlinkTarget === 'string' && cliSym.isDanglingSymlink === false);

  // CLI: hm skills human output shows 1 copy + 1 symlink and NOT identical/override
  const cliText = stripAnsi(runHmCli(['skills'], sb));
  assert.match(cliText, /1 copy \+ 1 symlink/i, `Expected '1 copy + 1 symlink' in hm skills output:\n${cliText}`);
  assert.match(cliText, /->[\s\S]*shared-skill/, `Expected symlink arrow target in hm skills output:\n${cliText}`);
  assert.equal(/\bidentical\b/i.test(cliText), false, `Healthy symlink skill must not show 'identical':\n${cliText}`);
  assert.equal(/\boverride\b/i.test(cliText), false, `Healthy symlink skill must not show 'override':\n${cliText}`);

  // TUI: healthy row, Inspector tags [symlink -> ...], Action Menu protects symlink from removal
  const state = { ecosystem: eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };
  const row = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'shared-skill');
  assert.ok(row);
  assert.equal(row.hasIssue, false);
  assert.equal(row.duplicateStatus, 'unique');

  const inspector = stripAnsi(buildEcosystemInspectorPanel(state, row, 80, 30).join('\n'));
  assert.match(inspector, /\[symlink[\s│]+->/, `Inspector must tag valid symlink entry:\n${inspector}`);
  assert.ok(inspector.includes('1 copy + 1 symlink'), `Inspector must show 1 copy + 1 symlink:\n${inspector}`);

  const menu = buildEcosystemActionMenu(row, {});
  assert.equal(
    menu.actions.some((a) => a.id.startsWith('remove-dup:') || a.id.startsWith('remove-skill:')),
    false,
    'Healthy symlink-shared skill must not offer duplicate removal actions'
  );
});

test('#257: 2 physical copies + 1 valid symlink separates physical duplicates from symlinks and protects symlinks from cleanup', (t) => {
  const sb = makeSandbox('hm-257-dup-and-sym-');
  t.after(() => rmTemp(sb.root));

  const identicalContent = '---\nname: dup-with-link\nversion: 2.0.0\ndescription: Two physical copies + one symlink.\n---\n# Body\n';
  const agentsDupDir = path.join(sb.homeDir, '.agents', 'skills', 'dup-with-link');
  const claudeDupDir = path.join(sb.homeDir, '.claude', 'skills', 'dup-with-link');
  const hermesDupLink = path.join(sb.hermesHome, 'skills', 'dup-with-link');
  writeFileEnsure(path.join(agentsDupDir, 'SKILL.md'), identicalContent);
  writeFileEnsure(path.join(claudeDupDir, 'SKILL.md'), identicalContent);
  createDirLink(agentsDupDir, hermesDupLink);

  // Also test customized override (2 different physical copies + 1 valid symlink to first physical copy)
  const agentsOvDir = path.join(sb.homeDir, '.agents', 'skills', 'ov-with-link');
  const claudeOvDir = path.join(sb.homeDir, '.claude', 'skills', 'ov-with-link');
  const hermesOvLink = path.join(sb.hermesHome, 'skills', 'ov-with-link');
  writeFileEnsure(
    path.join(agentsOvDir, 'SKILL.md'),
    '---\nname: ov-with-link\nversion: 1.0.0\ndescription: Override skill.\n---\n# Original\n'
  );
  writeFileEnsure(
    path.join(claudeOvDir, 'SKILL.md'),
    '---\nname: ov-with-link\nversion: 1.1.0\ndescription: Override skill.\n---\n# Customized\n'
  );
  createDirLink(agentsOvDir, hermesOvLink);

  // Also test reverse order: first-scanned root (Universal) is a symlink -> Claude (physical), plus Workspace (physical)
  const claudeRevDir = path.join(sb.homeDir, '.claude', 'skills', 'rev-order');
  const wsRevDir = path.join(sb.cwd, '.agents', 'skills', 'rev-order');
  const agentsRevLink = path.join(sb.homeDir, '.agents', 'skills', 'rev-order');
  const revContent = '---\nname: rev-order\ndescription: Reverse order symlink.\n---\n# Same\n';
  writeFileEnsure(path.join(claudeRevDir, 'SKILL.md'), revContent);
  writeFileEnsure(path.join(wsRevDir, 'SKILL.md'), revContent);
  createDirLink(claudeRevDir, agentsRevLink);

  const eco = scanEcosystem({
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    localAppDataDir: sb.localAppData,
    appDataDir: sb.appData,
    pathEnv: '',
  });

  // 1. Identical duplicate + valid symlink
  const dupSk = eco.skills.find((s) => s.name === 'dup-with-link');
  assert.ok(dupSk);
  assert.equal(dupSk.physicalCopyCount, 2);
  assert.equal(dupSk.symlinkCount, 1);
  assert.equal(dupSk.danglingCount, 0);
  assert.equal(dupSk.duplicate, true);
  assert.equal(dupSk.duplicateStatus, 'identical');
  assert.equal(dupSk.physicalLocations.length, 2);
  assert.equal(dupSk.symlinkLocations.length, 1);
  assert.equal(dupSk.symlinkLocations[0].scope, 'Hermes');

  // 2. Override + valid symlink
  const ovSk = eco.skills.find((s) => s.name === 'ov-with-link');
  assert.ok(ovSk);
  assert.equal(ovSk.physicalCopyCount, 2);
  assert.equal(ovSk.symlinkCount, 1);
  assert.equal(ovSk.duplicate, false);
  assert.equal(ovSk.duplicateStatus, 'override');

  // 3. Reverse scan order: Universal symlink -> Claude physical + Workspace physical
  const revSk = eco.skills.find((s) => s.name === 'rev-order');
  assert.ok(revSk);
  assert.equal(revSk.physicalCopyCount, 2);
  assert.equal(revSk.symlinkCount, 1);
  assert.equal(revSk.physicalLocations.length, 2);
  assert.equal(revSk.symlinkLocations.length, 1);
  assert.equal(revSk.symlinkLocations[0].scope, 'Universal (~/.agents)');

  // Doctor checks: physical copies only in duplicate/override list, +1 symlink annotated separately
  const health = checkEcosystemHealth(eco);
  const dupDiag = health.items.find((it) => it.key === 'skill-dup:dup-with-link');
  assert.ok(dupDiag, 'dup-with-link must emit skill-duplicate warning');
  assert.equal(dupDiag.severity, 'warn');
  assert.match(
    dupDiag.detail,
    /2 copies: Universal \(~\/\.agents\), Claude \(~\/\.claude\); \+1 symlink: Hermes ->/,
    `Unexpected skill-duplicate detail:\n${dupDiag.detail}`
  );
  assert.equal(dupDiag.detail.includes('3 copies'), false, 'Symlink must never be counted in duplicate copy count');

  const ovDiag = health.items.find((it) => it.key === 'skill-override:ov-with-link');
  assert.ok(ovDiag, 'ov-with-link must emit skill-override info');
  assert.equal(ovDiag.severity, 'info');
  assert.match(
    ovDiag.detail,
    /2 copies: Universal \(~\/\.agents\), Claude \(~\/\.claude\); \+1 symlink: Hermes ->/,
    `Override detail must exclude valid symlink from override count:\n${ovDiag.detail}`
  );
  assert.equal(ovDiag.detail.includes('3 scopes'), false);
  assert.equal(ovDiag.detail.includes('3 copies'), false);

  // CLI hm skills human output
  const cliText = stripAnsi(runHmCli(['skills'], sb));
  assert.match(cliText, /2 copies.*?\+1 symlink/i, `Expected '2 copies' and '+1 symlink' in hm skills:\n${cliText}`);
  assert.match(cliText, /Hermes ->/, `Expected Hermes symlink target in hm skills:\n${cliText}`);

  // TUI: Inspector tags [symlink -> ...] and Action Menu ONLY offers removing the physical duplicate (Claude), NEVER Hermes symlink
  const state = { ecosystem: eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };
  const dupRow = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'dup-with-link');
  assert.ok(dupRow);
  assert.equal(dupRow.hasIssue, true);

  const insp = stripAnsi(buildEcosystemInspectorPanel(state, dupRow, 90, 34).join('\n'));
  assert.match(insp, /\[symlink[\s│]+->/, `Inspector must tag valid symlink:\n${insp}`);
  assert.ok(insp.includes('+1 symlink'), `Inspector must separate +1 symlink in duplicate summary:\n${insp}`);

  const menu = buildEcosystemActionMenu(dupRow, {});
  const removeActions = menu.actions.filter((a) => a.id.startsWith('remove-dup:'));
  assert.equal(removeActions.length, 1, `Expected exactly 1 removable physical duplicate, got: ${JSON.stringify(removeActions)}`);
  assert.ok(removeActions[0].label.includes('Claude'), `Removable duplicate should be Claude physical copy: ${removeActions[0].label}`);
  assert.equal(
    menu.actions.some((a) => /hermes/i.test(a.label) && a.id.startsWith('remove-')),
    false,
    'Valid Hermes symlink must NEVER be offered for duplicate deletion'
  );
});

test('#257: dangling/broken skill symlinks are flagged as error in hm doctor (text & --json), tagged in hm skills, and redact secrets', (t) => {
  const sb = makeSandbox('hm-257-dangling-');
  t.after(() => rmTemp(sb.root));

  const fakeSecret = 'sk-proj-DanglingSecretToken9876543210';

  // 1. Standalone dangling skill directory symlink/junction (target contains fake secret to verify redaction)
  const tempTarget = path.join(sb.root, fakeSecret, 'gone-skill');
  fs.mkdirSync(tempTarget, { recursive: true });
  const danglingOnlyLink = path.join(sb.homeDir, '.claude', 'skills', 'gone-skill');
  createDirLink(tempTarget, danglingOnlyLink);
  fs.rmSync(tempTarget, { recursive: true, force: true });

  // 2. Healthy physical copy + dangling symlink for the same skill name -> NOT a duplicate, YES a dangling error
  const healthyDir = path.join(sb.homeDir, '.agents', 'skills', 'half-broken');
  writeFileEnsure(
    path.join(healthyDir, 'SKILL.md'),
    '---\nname: half-broken\ndescription: One physical copy and one broken link.\n---\n# Half Broken\n'
  );
  const goneHalfTarget = path.join(sb.root, 'deleted-half-target');
  fs.mkdirSync(goneHalfTarget, { recursive: true });
  const danglingHalfLink = path.join(sb.hermesHome, 'skills', 'half-broken');
  createDirLink(goneHalfTarget, danglingHalfLink);
  fs.rmSync(goneHalfTarget, { recursive: true, force: true });

  const eco = scanEcosystem({
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    localAppDataDir: sb.localAppData,
    appDataDir: sb.appData,
    pathEnv: '',
  });

  const goneSk = eco.skills.find((s) => s.name === 'gone-skill');
  assert.ok(goneSk, 'Dangling skill symlink must be recorded in scanSkills');
  assert.equal(goneSk.physicalCopyCount, 0);
  assert.equal(goneSk.symlinkCount, 0);
  assert.equal(goneSk.danglingCount, 1);
  assert.equal(goneSk.hasDanglingSymlink, true);
  assert.equal(goneSk.duplicate, false);
  assert.equal(goneSk.duplicateStatus, 'unique');
  assert.equal(goneSk.danglingLocations.length, 1);
  assert.equal(goneSk.danglingLocations[0].isSymlink, true);
  assert.equal(goneSk.danglingLocations[0].isDanglingSymlink, true);
  assert.ok(typeof goneSk.danglingLocations[0].symlinkTarget === 'string');
  assert.equal(
    goneSk.danglingLocations[0].symlinkTarget.includes(fakeSecret),
    false,
    'symlinkTarget must never expose raw secrets'
  );
  assert.ok(
    goneSk.danglingLocations[0].symlinkTarget.includes('[REDACTED]'),
    `Secret in symlinkTarget must be redacted: ${goneSk.danglingLocations[0].symlinkTarget}`
  );

  const halfSk = eco.skills.find((s) => s.name === 'half-broken');
  assert.ok(halfSk);
  assert.equal(halfSk.physicalCopyCount, 1);
  assert.equal(halfSk.danglingCount, 1);
  assert.equal(halfSk.hasDanglingSymlink, true);
  assert.equal(halfSk.duplicate, false);
  assert.equal(halfSk.duplicateStatus, 'unique');

  // hm skills --json tags dangling symlinks and exposes required fields
  const skillsJsonRaw = runHmCli(['skills', '--json'], sb);
  assert.equal(skillsJsonRaw.includes(fakeSecret), false, 'hm skills --json must never leak secrets');
  const skillsJson = JSON.parse(skillsJsonRaw);
  const jsonGone = skillsJson.find((s) => s.name === 'gone-skill');
  assert.ok(jsonGone);
  assert.equal(jsonGone.danglingCount, 1);
  assert.equal(jsonGone.copyHashes[0].isSymlink, true);
  assert.equal(jsonGone.copyHashes[0].isDanglingSymlink, true);
  assert.ok(typeof jsonGone.copyHashes[0].symlinkTarget === 'string');

  // hm skills human output tags dangling symlinks clearly
  const skillsText = stripAnsi(runHmCli(['skills'], sb));
  assert.match(skillsText, /broken symlink/i, `hm skills text should tag broken symlink:\n${skillsText}`);
  assert.equal(skillsText.includes(fakeSecret), false, 'hm skills text must never leak secrets');

  // hm doctor --json flags BOTH dangling symlinks as severity: 'error' with exact paths and deduplication
  const doctorJsonRaw = runHmCli(['doctor', '--json'], sb);
  assert.equal(doctorJsonRaw.includes(fakeSecret), false, 'hm doctor --json must never leak secrets');
  const doctorJson = JSON.parse(doctorJsonRaw);
  const danglingErrors = doctorJson.items.filter(
    (it) => it.severity === 'error' && /dangling skill symlink/i.test(it.title || '')
  );
  assert.equal(
    danglingErrors.length,
    2,
    `Expected exactly 2 deduplicated dangling skill symlink errors (gone-skill + half-broken), got ${danglingErrors.length}:\n${JSON.stringify(danglingErrors, null, 2)}`
  );
  assert.ok(
    danglingErrors.some((it) => it.path && it.path.toLowerCase() === danglingOnlyLink.toLowerCase()),
    'Doctor error must report exact path for gone-skill dangling symlink'
  );
  assert.ok(
    danglingErrors.some((it) => it.path && it.path.toLowerCase() === danglingHalfLink.toLowerCase()),
    'Doctor error must report exact path for half-broken Hermes dangling symlink'
  );
  assert.ok(
    danglingErrors.every((it) => /remove|relink/i.test(it.detail || '')),
    'Doctor dangling symlink errors must include actionable fix guidance'
  );
  assert.equal(
    doctorJson.items.some((it) => it.kind === 'skill-duplicate' && /half-broken/i.test(it.title || '')),
    false,
    'Physical copy + dangling symlink must NOT emit skill-duplicate'
  );

  // hm doctor text output surfaces dangling skill symlinks with exact path and actionable fix guidance
  const doctorText = stripAnsi(runHmCli(['doctor'], sb));
  assert.match(doctorText, /Dangling\s+skill\s+symlink:\s*gone-skill/i, `hm doctor text should report gone-skill:\n${doctorText}`);
  assert.match(doctorText, /Dangling\s+skill\s+symlink:\s*half-broken/i, `hm doctor text should report half-broken:\n${doctorText}`);
  assert.match(doctorText, /Remove\s+the\s+broken\s+symlink/i, `hm doctor text should include actionable guidance:\n${doctorText}`);
  assert.equal(doctorText.includes(fakeSecret), false, 'hm doctor text must never leak secrets');

  // TUI: dangling skill surfaces as issue and Inspector tags [broken symlink -> ...]
  const state = { ecosystem: eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };
  const goneRow = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'gone-skill');
  assert.ok(goneRow);
  assert.equal(goneRow.hasIssue, true);
  assert.equal(goneRow.hasDanglingSymlink, true);

  const master = stripAnsi(buildEcosystemMasterPanel(state, 100, 18).join('\n'));
  assert.ok(master.includes('broken symlink'), `Master panel must show broken symlink badge:\n${master}`);

  const insp = stripAnsi(buildEcosystemInspectorPanel(state, goneRow, 90, 26).join('\n'));
  assert.match(insp, /\[broken symlink[\s│]+->/, `Inspector must tag [broken symlink -> ...]:\n${insp}`);
  assert.equal(insp.includes(fakeSecret), false, 'Inspector must never leak raw secrets');
});

test('#257 Codex R1 regressions: protects symlink-referenced copies, aligns [d] & menu, excludes dangling from diff, detects ancestor links, and strips C1 controls', async (t) => {
  const { formatSymlinkTargetDisplay } = await import('../../src/ecosystem/shared.js');

  // 1. C1 control character stripping in formatSymlinkTargetDisplay
  const c1Clean = formatSymlinkTargetDisplay('/tmp/foo\x9b31mbar/skill', '/home/user');
  assert.equal(c1Clean, '/tmp/foo31mbar/skill', 'C1 control chars must be stripped from symlinkTarget');

  // 2. Physical copies in Universal & Claude + Hermes symlink pointing to CLAUDE (not Universal)
  //    -> Claude must be protected at paths[0], Universal offered at paths[1] and in Action Menu.
  const sb = makeSandbox('hm-257-r1-');
  t.after(() => rmTemp(sb.root));

  const body = '---\nname: target-second\nversion: 1.0.0\ndescription: Link points to Claude copy.\n---\n# Same\n';
  const agentsDir = path.join(sb.homeDir, '.agents', 'skills', 'target-second');
  const claudeDir = path.join(sb.homeDir, '.claude', 'skills', 'target-second');
  const hermesLink = path.join(sb.hermesHome, 'skills', 'target-second');
  writeFileEnsure(path.join(agentsDir, 'SKILL.md'), body);
  writeFileEnsure(path.join(claudeDir, 'SKILL.md'), body);
  createDirLink(claudeDir, hermesLink);

  // 3. Dangling Universal link + 2 physical copies in Claude & Hermes
  //    -> paths[0]=Claude, paths[1]=Hermes (matches Action Menu) AND `hm skills --diff` succeeds!
  const deadTarget = path.join(sb.root, 'gone-diff-target');
  fs.mkdirSync(deadTarget, { recursive: true });
  const danglingUniv = path.join(sb.homeDir, '.agents', 'skills', 'diff-with-dangling');
  createDirLink(deadTarget, danglingUniv);
  fs.rmSync(deadTarget, { recursive: true, force: true });
  const claudeDiffDir = path.join(sb.homeDir, '.claude', 'skills', 'diff-with-dangling');
  const hermesDiffDir = path.join(sb.hermesHome, 'skills', 'diff-with-dangling');
  writeFileEnsure(
    path.join(claudeDiffDir, 'SKILL.md'),
    '---\nname: diff-with-dangling\nversion: 1.0.0\ndescription: Claude version.\n---\n# Alpha\n'
  );
  writeFileEnsure(
    path.join(hermesDiffDir, 'SKILL.md'),
    '---\nname: diff-with-dangling\nversion: 2.0.0\ndescription: Hermes version.\n---\n# Beta\n'
  );

  // 4. Primary metadata consistency: Universal symlink -> external v1, Claude physical -> v2
  const extV1Dir = path.join(sb.root, 'ext-v1-skill');
  writeFileEnsure(
    path.join(extV1Dir, 'SKILL.md'),
    '---\nname: meta-order\nversion: 1.0.0\ndescription: External v1 description.\n---\n# V1\n'
  );
  createDirLink(extV1Dir, path.join(sb.homeDir, '.agents', 'skills', 'meta-order'));
  writeFileEnsure(
    path.join(sb.homeDir, '.claude', 'skills', 'meta-order', 'SKILL.md'),
    '---\nname: meta-order\nversion: 2.0.0\ndescription: Physical v2 description.\n---\n# V2\n'
  );

  // 5. Two dangling links with same skill name in different scopes (count 2 broken symlinks, 0 installed for it)
  const deadDup = path.join(sb.root, 'gone-twin');
  fs.mkdirSync(deadDup, { recursive: true });
  createDirLink(deadDup, path.join(sb.homeDir, '.claude', 'skills', 'twin-broken'));
  createDirLink(deadDup, path.join(sb.hermesHome, 'skills', 'twin-broken'));
  fs.rmSync(deadDup, { recursive: true, force: true });

  const eco = scanEcosystem({
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    localAppDataDir: sb.localAppData,
    appDataDir: sb.appData,
    pathEnv: '',
  });
  const state = { ecosystem: eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };

  // Check #2: target-second protects Claude (referenced by Hermes) and aligns paths[1] with Action Menu
  const tsSk = eco.skills.find((s) => s.name === 'target-second');
  assert.ok(tsSk);
  assert.equal(tsSk.paths[0], path.join(claudeDir, 'SKILL.md'), 'Referenced Claude copy must be protected at paths[0]');
  assert.equal(tsSk.paths[1], path.join(agentsDir, 'SKILL.md'), 'Unreferenced Universal copy must be at paths[1] for [d]');
  const tsRow = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'target-second');
  const tsMenu = buildEcosystemActionMenu(tsRow, {});
  const tsRm = tsMenu.actions.filter((a) => a.id.startsWith('remove-dup:'));
  assert.equal(tsRm.length, 1);
  assert.equal(tsRm[0].id, `remove-dup:${path.join(agentsDir, 'SKILL.md')}`, 'Menu must remove Universal and protect Claude');

  // Check #3: diff-with-dangling aligns paths[1] & menu to Hermes and succeeds in `hm skills --diff`
  const ddSk = eco.skills.find((s) => s.name === 'diff-with-dangling');
  assert.ok(ddSk);
  assert.equal(ddSk.paths[0], path.join(claudeDiffDir, 'SKILL.md'));
  assert.equal(ddSk.paths[1], path.join(hermesDiffDir, 'SKILL.md'));
  const ddRow = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'diff-with-dangling');
  const ddMenu = buildEcosystemActionMenu(ddRow, {});
  const ddRm = ddMenu.actions.filter((a) => a.id.startsWith('remove-dup:'));
  assert.equal(ddRm.length, 1);
  assert.equal(ddRm[0].id, `remove-dup:${path.join(hermesDiffDir, 'SKILL.md')}`);
  const diffJson = JSON.parse(runHmCli(['skills', '--diff', 'diff-with-dangling', '--json'], sb));
  assert.equal(diffJson.ok, true, 'hm skills --diff must succeed ignoring known dangling location');
  assert.equal(diffJson.identical, false);

  // Check #4: primary metadata matches chosen primary physical file (v2)
  const moSk = eco.skills.find((s) => s.name === 'meta-order');
  assert.ok(moSk);
  assert.equal(moSk.path, path.join(sb.homeDir, '.claude', 'skills', 'meta-order', 'SKILL.md'));
  assert.equal(moSk.version, '2.0.0');
  assert.equal(moSk.description, 'Physical v2 description.');
  const claudeCopy = moSk.copyHashes.find((c) => c.path === moSk.path);
  assert.equal(moSk.contentHash, claudeCopy.hash);

  // Check #5: hm ecosystem sums dangling link count (3 broken symlinks: 1 from diff-with-dangling + 2 from twin-broken)
  //           and excludes dangling-only twin-broken from installed count (3 installed, not 4)
  const ecoText = stripAnsi(runHmCli(['ecosystem'], sb));
  assert.match(ecoText, /Skills\s+\(3 installed · 3 broken symlinks\)/i, `Unexpected hm ecosystem Skills summary:\n${ecoText}`);

  // Check #6: Ancestor symlink above skills dir (`~/.claude -> ~/.agents`)
  const sbAnc = makeSandbox('hm-257-ancestor-');
  t.after(() => rmTemp(sbAnc.root));
  const agentsRoot = path.join(sbAnc.homeDir, '.agents');
  writeFileEnsure(
    path.join(agentsRoot, 'skills', 'anc-skill', 'SKILL.md'),
    '---\nname: anc-skill\ndescription: Ancestor link test.\n---\n# Anc\n'
  );
  createDirLink(agentsRoot, path.join(sbAnc.homeDir, '.claude'));
  const ancEco = scanEcosystem({
    homeDir: sbAnc.homeDir,
    cwd: sbAnc.cwd,
    localAppDataDir: sbAnc.localAppData,
    appDataDir: sbAnc.appData,
    pathEnv: '',
  });
  const ancSk = ancEco.skills.find((s) => s.name === 'anc-skill');
  assert.ok(ancSk);
  assert.equal(ancSk.physicalCopyCount, 1);
  assert.equal(ancSk.symlinkCount, 1);
  assert.equal(ancSk.symlinkShared, true);
  assert.equal(ancSk.duplicateStatus, 'unique');

  // Check #7: Unverified oversized copies + symlink must NOT show healthy shared copy text
  const unverifiedItem = {
    kind: 'skill',
    name: 'huge-unverified',
    duplicateStatus: 'unverified',
    skill: {
      name: 'huge-unverified',
      scopes: ['Universal (~/.agents)', 'Claude (~/.claude)'],
      paths: ['/a/SKILL.md', '/b/SKILL.md'],
      duplicateStatus: 'unverified',
      physicalCopyCount: 2,
      symlinkCount: 1,
      danglingCount: 0,
      copyHashes: [
        { path: '/a/SKILL.md', realPath: '/a/SKILL.md', scope: 'Universal (~/.agents)', hash: null, version: null, isSymlink: false, symlinkTarget: null, isDanglingSymlink: false },
        { path: '/b/SKILL.md', realPath: '/ext/SKILL.md', scope: 'Claude (~/.claude)', hash: null, version: null, isSymlink: true, symlinkTarget: '/ext/SKILL.md', isDanglingSymlink: false },
      ],
    },
  };
  const unvInsp = stripAnsi(buildEcosystemInspectorPanel(state, unverifiedItem, 80, 26).join('\n'));
  assert.equal(
    unvInsp.includes('Valid symlinks share one physical copy'),
    false,
    `Unverified 2-copy skill must not claim one healthy shared copy:\n${unvInsp}`
  );
  assert.ok(unvInsp.includes('unverified'), `Unverified skill should display unverified status:\n${unvInsp}`);
});

test('#257 Codex R2 regressions: cross-skill symlink protection, aliased-root dangling dedupe, lockfile version isolation, truncated hash null, and external-linked override removal', (t) => {
  const sb = makeSandbox('hm-257-r2-');
  t.after(() => rmTemp(sb.root));

  // 1. Cross-skill alias protection:
  //    Universal/foo + Claude/foo (no frontmatter name -> dir fallback),
  //    Hermes/foo -> Claude/foo AND Workspace/alias -> Universal/foo
  const fooBody = '# Foo skill without frontmatter name\n';
  const univFoo = path.join(sb.homeDir, '.agents', 'skills', 'foo');
  const claudeFoo = path.join(sb.homeDir, '.claude', 'skills', 'foo');
  writeFileEnsure(path.join(univFoo, 'SKILL.md'), fooBody);
  writeFileEnsure(path.join(claudeFoo, 'SKILL.md'), fooBody);
  createDirLink(claudeFoo, path.join(sb.hermesHome, 'skills', 'foo'));
  createDirLink(univFoo, path.join(sb.cwd, '.agents', 'skills', 'alias'));

  // 2. External symlink + independent Claude override -> Claude override IS removable from Action Menu
  const extSkillDir = path.join(sb.root, 'external-base-skill');
  writeFileEnsure(
    path.join(extSkillDir, 'SKILL.md'),
    '---\nname: ext-ov\ndescription: External base.\n---\n# Base\n'
  );
  createDirLink(extSkillDir, path.join(sb.homeDir, '.agents', 'skills', 'ext-ov'));
  const claudeExtOv = path.join(sb.homeDir, '.claude', 'skills', 'ext-ov');
  writeFileEnsure(
    path.join(claudeExtOv, 'SKILL.md'),
    '---\nname: ext-ov\ndescription: Local override.\n---\n# Override\n'
  );

  // 3. Truncated primary copy (>256 KiB) + small second copy -> primary contentHash stays null
  const hugeBody = '---\nname: trunc-primary\ndescription: Huge.\n---\n' + 'x'.repeat(270 * 1024);
  writeFileEnsure(path.join(sb.homeDir, '.agents', 'skills', 'trunc-primary', 'SKILL.md'), hugeBody);
  writeFileEnsure(
    path.join(sb.homeDir, '.claude', 'skills', 'trunc-primary', 'SKILL.md'),
    '---\nname: trunc-primary\ndescription: Small.\n---\n# Small\n'
  );

  const eco = scanEcosystem({
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    localAppDataDir: sb.localAppData,
    appDataDir: sb.appData,
    pathEnv: '',
  });
  const state = { ecosystem: eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };

  // Verify #1: both Universal/foo and Claude/foo are marked referencedBySymlink, menu offers 0 removals,
  // and paths[1] is the Hermes symlink (refused by validateSafeSkillDirRemoval)
  const fooSk = eco.skills.find((s) => s.name === 'foo');
  assert.ok(fooSk);
  assert.equal(fooSk.physicalLocations.every((c) => c.referencedBySymlink === true), true);
  assert.equal(fooSk.paths[1], path.join(sb.hermesHome, 'skills', 'foo', 'SKILL.md'));
  const fooRow = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'foo');
  const fooMenu = buildEcosystemActionMenu(fooRow, {});
  assert.equal(
    fooMenu.actions.some((a) => a.id.startsWith('remove-')),
    false,
    'Cross-skill referenced copies must not be offered for deletion'
  );

  // Verify #2: independent Claude override alongside external link IS offered for removal
  const extOvRow = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'ext-ov');
  assert.ok(extOvRow);
  const extOvMenu = buildEcosystemActionMenu(extOvRow, {});
  const extOvRm = extOvMenu.actions.filter((a) => a.id.startsWith('remove-dup:'));
  assert.equal(extOvRm.length, 1);
  assert.equal(extOvRm[0].id, `remove-dup:${path.join(claudeExtOv, 'SKILL.md')}`);

  // Verify #3: truncated primary keeps contentHash === null
  const truncSk = eco.skills.find((s) => s.name === 'trunc-primary');
  assert.ok(truncSk);
  assert.equal(truncSk.contentHash, null, 'Truncated primary copy must not inherit secondary copy contentHash');

  // 4. Aliased skill root (~/.claude/skills -> ~/.agents/skills) with 1 broken link -> deduplicated to 1 dangling entry & 1 Doctor error
  const sbAlias = makeSandbox('hm-257-aliased-root-');
  t.after(() => rmTemp(sbAlias.root));
  const sharedSkillsRoot = path.join(sbAlias.homeDir, '.agents', 'skills');
  fs.mkdirSync(sharedSkillsRoot, { recursive: true });
  const missingAliasTarget = path.join(sbAlias.root, 'missing-target');
  fs.mkdirSync(missingAliasTarget, { recursive: true });
  createDirLink(missingAliasTarget, path.join(sharedSkillsRoot, 'one-broken'));
  fs.rmSync(missingAliasTarget, { recursive: true, force: true });
  createDirLink(sharedSkillsRoot, path.join(sbAlias.homeDir, '.claude', 'skills'));

  const aliasEco = scanEcosystem({
    homeDir: sbAlias.homeDir,
    cwd: sbAlias.cwd,
    localAppDataDir: sbAlias.localAppData,
    appDataDir: sbAlias.appData,
    pathEnv: '',
  });
  const oneBroken = aliasEco.skills.find((s) => s.name === 'one-broken');
  assert.ok(oneBroken);
  assert.equal(oneBroken.danglingCount, 1, 'Aliased skill roots sharing one broken link must deduplicate to danglingCount === 1');
  const aliasHealth = checkEcosystemHealth(aliasEco);
  const aliasDangling = aliasHealth.items.filter(
    (it) => it.severity === 'error' && /dangling skill symlink/i.test(it.title || '')
  );
  assert.equal(aliasDangling.length, 1, 'Doctor must emit exactly 1 error for one broken link reached via aliased roots');

  // 5. Codex R3: nested symlink target inside physical copy directory protects parent copy from deletion
  const sbR3 = makeSandbox('hm-257-r3-');
  t.after(() => rmTemp(sbR3.root));
  const hostSkillDir = path.join(sbR3.homeDir, '.agents', 'skills', 'nested-host');
  const nestedTargetDir = path.join(hostSkillDir, 'vendor', 'nested-host');
  writeFileEnsure(
    path.join(hostSkillDir, 'SKILL.md'),
    '---\nname: nested-host\ndescription: Outer host skill.\n---\n# Same\n'
  );
  writeFileEnsure(
    path.join(nestedTargetDir, 'SKILL.md'),
    '---\nname: nested-host\ndescription: Nested vendored skill.\n---\n# Same\n'
  );
  createDirLink(nestedTargetDir, path.join(sbR3.homeDir, '.claude', 'skills', 'nested-host'));

  // 6. Codex R3: unversioned primary copy stays version: null even if earlier-scanned symlink target has v1.0.0
  const extVerDir = path.join(sbR3.root, 'ext-ver-1');
  writeFileEnsure(
    path.join(extVerDir, 'SKILL.md'),
    '---\nname: unver-primary\nversion: 1.0.0\ndescription: Versioned external.\n---\n# V1\n'
  );
  createDirLink(extVerDir, path.join(sbR3.homeDir, '.agents', 'skills', 'unver-primary'));
  writeFileEnsure(
    path.join(sbR3.homeDir, '.claude', 'skills', 'unver-primary', 'SKILL.md'),
    '---\nname: unver-primary\ndescription: Unversioned local copy.\n---\n# Local\n'
  );

  // 7. Codex R3: circular symlink loop distinguishes loop from missing target in Doctor
  const loopA = path.join(sbR3.homeDir, '.claude', 'skills', 'loop-a');
  const loopB = path.join(sbR3.homeDir, '.claude', 'skills', 'loop-b');
  createDirLink(loopB, loopA);
  createDirLink(loopA, loopB);

  const r3Eco = scanEcosystem({
    homeDir: sbR3.homeDir,
    cwd: sbR3.cwd,
    localAppDataDir: sbR3.localAppData,
    appDataDir: sbR3.appData,
    pathEnv: '',
  });
  const r3State = { ecosystem: r3Eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };

  // Verify nested symlink protection
  const nhSk = r3Eco.skills.find((s) => s.name === 'nested-host');
  assert.ok(nhSk);
  assert.equal(nhSk.physicalLocations[0].referencedBySymlink, true, 'Physical dir containing an active symlink target must be protected');
  const nhRow = getEcosystemItems(r3State).find((r) => r.kind === 'skill' && r.name === 'nested-host');
  const nhMenu = buildEcosystemActionMenu(nhRow, {});
  assert.equal(
    nhMenu.actions.some((a) => a.id.startsWith('remove-')),
    false,
    'Physical dir containing a linked nested skill must NEVER be offered for removal'
  );

  // Verify unversioned primary stays null
  const uvSk = r3Eco.skills.find((s) => s.name === 'unver-primary');
  assert.ok(uvSk);
  assert.equal(uvSk.version, null, 'Unversioned primary copy must keep version: null');
  assert.equal(uvSk.installedVersion, null, 'Unversioned primary copy without lockfile must keep installedVersion: null');

  // Verify unverified duplicate is NOT offered for removal in Action Menu
  const unvMenu = buildEcosystemActionMenu(
    {
      kind: 'skill',
      name: 'huge-unv',
      duplicateStatus: 'unverified',
      skill: {
        name: 'huge-unv',
        scopes: ['Universal (~/.agents)', 'Claude (~/.claude)'],
        paths: ['/a/SKILL.md', '/b/SKILL.md'],
        duplicateStatus: 'unverified',
        physicalCopyCount: 2,
        copyHashes: [
          { path: '/a/SKILL.md', realPath: '/a/SKILL.md', scope: 'Universal (~/.agents)', hash: null, version: null, isSymlink: false, symlinkTarget: null, isDanglingSymlink: false },
          { path: '/b/SKILL.md', realPath: '/b/SKILL.md', scope: 'Claude (~/.claude)', hash: null, version: null, isSymlink: false, symlinkTarget: null, isDanglingSymlink: false },
        ],
      },
    },
    {}
  );
  assert.equal(
    unvMenu.actions.some((a) => a.id.startsWith('remove-dup:')),
    false,
    'Unverified large copies must not be offered as removable duplicates'
  );

  // Verify circular symlink loop wording in Doctor
  const r3Health = checkEcosystemHealth(r3Eco);
  const loopDiag = r3Health.items.find((it) => it.severity === 'error' && /loop-a/i.test(it.title || ''));
  assert.ok(loopDiag, 'Circular symlink loop must be flagged as error in Doctor');
  assert.equal(loopDiag.subtitle, 'symlink loop');
  assert.match(loopDiag.detail, /circular symlink loop|symlink cycle/i, `Loop detail should describe cycle, not missing target:\n${loopDiag.detail}`);
});
});

describe('dangling-skill-symlink-preview-728', () => {
const checkEcosystemHealth = checkEcosystemHealth__2;
const stripAnsi = stripAnsi__2;

// #728: Dangling skill symlink preview metadata, harness attribution, remediation steps,
// Windows slash normalization, and Windows LOCALAPPDATA skill-install isolation.

function makeTmp(t, prefix = 'hm-728-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(dir));
  return dir;
}

function symlinkOrSkip(t, target, linkPath, type = 'dir') {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    fs.symlinkSync(target, linkPath, process.platform === 'win32' ? type : undefined);
    return true;
  } catch (err) {
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      t.skip('symlinks unavailable without Developer Mode or elevation on Windows');
      return false;
    }
    throw err;
  }
}

test('#728 end-to-end dangling skill symlink attributes harness, renders structured preview, and avoids generic hygiene steps', (t) => {
  const home = makeTmp(t, 'hm-728-e2e-');
  const cwd = path.join(home, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });

  const hermesHome = path.join(home, '.hermes');
  const hermesLink = path.join(hermesHome, 'skills', 'demo');
  const claudeLink = path.join(home, '.claude', 'skills', 'alpha');
  const sharedLink = path.join(home, '.agents', 'skills', 'shared-gone');

  const missingHermesTarget = path.join(home, '.agents', 'skills', 'missing-demo');
  const missingClaudeTarget = path.join(home, '.agents', 'skills', 'missing-alpha');
  const externalMissing = path.join(os.tmpdir(), 'hm-728-external-nonexistent-target');

  if (!symlinkOrSkip(t, missingHermesTarget, hermesLink, 'junction')) return;
  if (!symlinkOrSkip(t, missingClaudeTarget, claudeLink, 'junction')) return;
  if (!symlinkOrSkip(t, externalMissing, sharedLink, 'junction')) return;

  const skills = scanSkills({ homeDir: home, hermesHome, cwd });
  const health = checkEcosystemHealth({ skills }, { homeDir: home, cwd });

  const hermesItem = health.items.find((it) => it.path === hermesLink);
  const claudeItem = health.items.find((it) => it.path === claudeLink);
  const sharedItem = health.items.find((it) => it.path === sharedLink);
  assert.ok(hermesItem, 'Hermes dangling skill symlink finding emitted');
  assert.ok(claudeItem, 'Claude dangling skill symlink finding emitted');
  assert.ok(sharedItem, 'Shared dangling skill symlink finding emitted');

  assert.equal(hermesItem.harness, 'hermes');
  assert.equal(claudeItem.harness, 'claude');
  assert.equal(sharedItem.harness, null);
  assert.ok(hermesItem.actions.includes('preview'));

  // Auto-fixable Hermes dangling symlink preview
  const hermesTier = getItemFixTier(hermesItem);
  assert.equal(hermesTier, 'safe-auto');
  const hermesPv = buildRedactedDoctorPreview(hermesItem, { homeDir: home, fixTier: hermesTier });
  assert.match(hermesPv.text, /^Harness:\s+hermes$/m);
  assert.equal(hermesPv.text.includes('your harness'), false);
  assert.equal(hermesPv.text.includes('Unavailable (broken-symlink)'), false);
  assert.match(hermesPv.text, /^Type:\s+Symbolic link \(dangling\)$/m);
  assert.match(hermesPv.text, /^Target:\s+~\/\.agents\/skills\/missing-demo \(missing\)$/m);
  assert.match(hermesPv.text, /^Status:\s+Broken symlink — target does not exist$/m);
  assert.match(hermesPv.text, /`?\[f\]`? in Doctor/);
  assert.equal(hermesPv.text.includes('@import'), false);
  assert.equal(hermesPv.text.includes('.cursorrules'), false);
  assert.equal(hermesPv.text.includes('NUL corruption'), false);
  assert.equal(hermesPv.text.includes('or preview it ([v])'), false);

  // Manual shared dangling symlink (external target outside home/cwd)
  const sharedTier = getItemFixTier(sharedItem);
  assert.equal(sharedTier, 'manual-guided');
  const sharedPv = buildRedactedDoctorPreview(sharedItem, { homeDir: home, fixTier: sharedTier });
  assert.match(sharedPv.text, /^Harness:\s+Universal \(~\/\.agents\)$/m);
  assert.equal(sharedPv.text.includes('your harness'), false);
  assert.match(sharedPv.text, /Remove the broken symlink/);
  assert.equal(sharedPv.text.includes('hm doctor --fix instruction-hygiene'), false);

  // Ask Agent handoff inherits harness and tailored dangling symlink steps
  const prompt = buildRedactedDoctorHandoffPrompt(hermesItem, { homeDir: home, fixTier: hermesTier });
  assert.match(prompt, /\*\*Harness:\*\* hermes/);
  assert.equal(prompt.includes('@import'), false);
  assert.equal(prompt.includes('.cursorrules'), false);

  // Doctor Inspector renders Harness, redacted Target, and [f] remove link for auto-fixable links
  const insp = stripAnsi(buildDoctorInspectorPanel({ doctorDiagnostics: { items: [hermesItem] } }, hermesItem, 96, 26).join('\n'));
  assert.match(insp, /Harness\s+hermes/);
  assert.match(insp, /Target\s+~\/\.agents\/skills\/missing-demo/);
  assert.match(insp, /remove link/);
});

test('#728 instruction-skills check sets harness on dangling skill symlinks', (t) => {
  const home = makeTmp(t, 'hm-728-inst-');
  const cwd = path.join(home, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  const link = path.join(home, '.codex', 'skills', 'gone');
  if (!symlinkOrSkip(t, path.join(home, '.agents', 'skills', 'gone'), link, 'junction')) return;

  const res = checkInstructionAndRulesHygiene({ homeDir: home, cwd });
  const item = res.items.find((it) => it.path === link);
  assert.ok(item, 'dangling codex skill symlink emitted');
  assert.equal(item.harness, 'codex');
  assert.ok(item.actions.includes('preview'));
});

test('#728 circular symlink loop shows loop metadata and manual loop remediation steps', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX symlink loop semantics');
    return;
  }
  const home = makeTmp(t, 'hm-728-loop-');
  const skillsDir = path.join(home, '.claude', 'skills');
  fs.mkdirSync(skillsDir, { recursive: true });
  const linkA = path.join(skillsDir, 'loop-a');
  const linkB = path.join(skillsDir, 'loop-b');
  fs.symlinkSync(linkB, linkA);
  fs.symlinkSync(linkA, linkB);

  const item = {
    key: `instruction-hygiene:dangling-symlink:${linkA}`,
    kind: 'instruction-hygiene',
    severity: 'error',
    title: 'Dangling skill symlink: loop-a',
    subtitle: 'symlink loop',
    detail: `${linkA} is a circular symlink loop (cycles via ${linkB}).`,
    harness: 'claude',
    path: linkA,
    symlinkTarget: linkB,
    danglingInstructionLink: false,
  };
  const pv = buildRedactedDoctorPreview(item, { homeDir: home, fixTier: 'safe-auto' });
  assert.match(pv.text, /^Kind:\s+instruction-hygiene \[manual\]$/m, 'loop findings force [manual] badge');
  assert.match(pv.text, /^Type:\s+Symbolic link \(circular loop\)$/m);
  assert.match(pv.text, /^Status:\s+Circular symlink loop — cannot resolve target$/m);
  assert.match(pv.text, /Break the cycle/);
  assert.equal(pv.text.includes('Unavailable (loop)'), false);
  assert.equal(pv.text.includes('hm doctor --fix'), false);
});

test('#728 Windows home-path redaction normalizes mixed backslashes and masks spaced/WSL/extended paths', () => {
  const rawDetail =
    'C:\\Users\\alice\\AppData\\Local\\hermes\\skills\\demo is a dangling skill symlink ' +
    '(points to missing target C:\\Users\\alice\\AppData\\Local\\Temp\\hm-617-neSfPD\\.agents\\skills\\demo).';
  const redacted = redactDoctorText(rawDetail);
  assert.equal(redacted.includes('alice'), false);
  assert.equal(redacted.includes('\\'), false, `mixed backslashes must be normalized: ${redacted}`);
  assert.ok(redacted.includes('~/AppData/Local/hermes/skills/demo'));
  assert.ok(redacted.includes('~/AppData/Local/Temp/hm-617-neSfPD/.agents/skills/demo'));

  // Preview for issue #728 exact Windows Hermes item (not present on disk -> missing status)
  const item = {
    key: 'instruction-hygiene:dangling-symlink:c:/users/alice/appdata/local/hermes/skills/demo',
    kind: 'instruction-hygiene',
    severity: 'error',
    title: 'Dangling skill symlink: demo',
    subtitle: 'broken symlink',
    detail: rawDetail,
    harness: null,
    path: 'C:\\Users\\alice\\AppData\\Local\\hermes\\skills\\demo',
    symlinkTarget: '\\\\?\\C:\\Users\\alice\\AppData\\Local\\Temp\\hm-617-neSfPD\\.agents\\skills\\demo',
    danglingInstructionLink: false,
  };
  const pv = buildRedactedDoctorPreview(item, { fixTier: 'manual-guided' });
  assert.equal(pv.text.includes('alice'), false);
  assert.equal(pv.text.includes('\\\\?\\'), false);
  assert.equal(pv.text.includes('~/AppData\\Local'), false, `no mixed slashes in preview:\n${pv.text}`);
  assert.match(pv.text, /^Harness:\s+hermes$/m);
  assert.match(pv.text, /^File:\s+~\/AppData\/Local\/hermes\/skills\/demo$/m);
  assert.match(pv.text, /^Target:\s+~\/AppData\/Local\/Temp\/hm-617-neSfPD\/\.agents\/skills\/demo \(missing\)$/m);
  assert.match(pv.text, /Status:\s+Missing — symlink no longer exists on disk/);

  // Extended local drive helper
  assert.equal(stripExtendedLocalDrivePrefix('\\\\?\\C:\\Users\\alice\\demo'), 'C:\\Users\\alice\\demo');
  assert.equal(stripExtendedLocalDrivePrefix('\\\\server\\share\\demo'), '\\\\server\\share\\demo');

  // Spaced Windows profile and WSL UNC profile
  const spaced = redactDoctorText('C:\\Users\\Jane Smith\\AppData\\Local\\hermes\\skills\\demo');
  assert.equal(spaced.includes('Jane'), false);
  assert.equal(spaced.includes('Smith'), false);
  assert.equal(spaced, '~/AppData/Local/hermes/skills/demo');

  const wsl = redactDoctorText('\\\\wsl.localhost\\Ubuntu\\home\\janedoe\\.hermes\\skills\\demo');
  assert.equal(wsl.includes('janedoe'), false);
  assert.equal(wsl, '~/.hermes/skills/demo');
});

test('#728 security: dangling symlink preview redacts secrets, protected auth paths, UNC targets, and ANSI escapes', (t) => {
  const home = makeTmp(t, 'hm-728-sec-');
  const canary = 'sk-ant-api03-SecretCanaryToken9876543210';

  const secretItem = {
    key: 'instruction-hygiene:dangling-symlink:/tmp/demo',
    kind: 'instruction-hygiene',
    severity: 'error',
    title: 'Dangling skill symlink: demo',
    subtitle: 'broken symlink',
    detail: `Dangling link points to ${home}/${canary}/demo`,
    harness: 'hermes',
    path: path.join(home, '.hermes', 'skills', 'demo'),
    symlinkTarget: path.join(home, `${canary}\x1b[31m`, 'demo'),
  };
  const secretPv = buildRedactedDoctorPreview(secretItem, { homeDir: home });
  assert.equal(secretPv.text.includes(canary), false, 'secret token must never appear in preview');
  assert.equal(secretPv.text.includes('\x1b'), false, 'ANSI escape must be stripped from target');

  const authItem = {
    ...secretItem,
    detail: 'Dangling link to auth file',
    symlinkTarget: path.join(home, '.ssh', 'id_rsa'),
  };
  const authPv = buildRedactedDoctorPreview(authItem, { homeDir: home });
  assert.match(authPv.text, /Target:\s+\[protected path\]/);
  assert.equal(authPv.text.includes('id_rsa'), false);
  const authInsp = stripAnsi(buildDoctorInspectorPanel({ doctorDiagnostics: { items: [authItem] } }, authItem, 96, 24).join('\n'));
  assert.match(authInsp, /Target\s+\[protected path\]/);
  assert.equal(authInsp.includes('id_rsa'), false);

  const uncItem = {
    ...secretItem,
    detail: 'Dangling link to remote share',
    symlinkTarget: '\\\\fileserver\\private\\skills\\demo',
  };
  const uncPv = buildRedactedDoctorPreview(uncItem, { homeDir: home });
  assert.match(uncPv.text, /Target:\s+\[remote path withheld\]/);
  assert.equal(uncPv.text.includes('fileserver'), false);
  const uncInsp = stripAnsi(buildDoctorInspectorPanel({ doctorDiagnostics: { items: [uncItem] } }, uncItem, 96, 24).join('\n'));
  assert.match(uncInsp, /Target\s+\[remote path withheld\]/);
  assert.equal(uncInsp.includes('fileserver'), false);
});

test('#728 non-dangling instruction-hygiene items keep standard instruction-hygiene remediation steps', () => {
  const importDangling = {
    key: 'instruction-hygiene:import-dangling:/repo/CLAUDE.md:4:./missing.md',
    kind: 'instruction-hygiene',
    severity: 'warn',
    title: 'Broken @import (dangling symlink): @./missing.md',
    subtitle: 'dangling symlink · line 4',
    harness: 'claude',
    path: '/repo/CLAUDE.md',
  };
  assert.equal(isDanglingSymlinkFinding(importDangling), false);
  const steps = buildTier3RemediationSteps(importDangling).join('\n');
  assert.match(steps, /@import/);

  assert.equal(inferSkillHarnessFromScopeOrPath('Hermes', null), 'hermes');
  assert.equal(inferSkillHarnessFromScopeOrPath(null, 'C:\\Users\\alice\\AppData\\Local\\hermes\\skills\\demo'), 'hermes');
  assert.equal(inferSkillHarnessFromScopeOrPath(null, '/home/alice/.gemini/antigravity/skills/demo'), 'antigravity');
  assert.equal(inferSkillHarnessFromScopeOrPath('Universal (~/.agents)', '/home/alice/.agents/skills/demo'), null);
});

test('#728 detectSkillInstallHarnesses isolates win32 Hermes root to supplied homeDir instead of host LOCALAPPDATA', (t) => {
  const isolatedHome = makeTmp(t, 'hm-728-winhome-');
  const hostLocalAppData = makeTmp(t, 'hm-728-hostlocal-');
  fs.mkdirSync(path.join(hostLocalAppData, 'hermes', 'skills'), { recursive: true });

  const prevLocal = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = hostLocalAppData;
  try {
    const found = detectSkillInstallHarnesses({ homeDir: isolatedHome, platform: 'win32', installedHarnessIds: [] });
    const hermes = found.find((h) => h.id === 'hermes');
    assert.ok(hermes);
    assert.equal(hermes.detected, false, 'host LOCALAPPDATA\\hermes must not leak into isolated homeDir');
    assert.equal(hermes.path, '~/AppData/Local/hermes/skills');

    // When homeDir matches os.homedir(), redirected LOCALAPPDATA is still honoured
    const realHomeFound = detectSkillInstallHarnesses({ homeDir: os.homedir(), platform: 'win32', installedHarnessIds: [] });
    const realHermes = realHomeFound.find((h) => h.id === 'hermes');
    assert.ok(realHermes);
    assert.equal(realHermes.detected, true, 'real homeDir continues to honour redirected LOCALAPPDATA');
  } finally {
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
  }
});
});

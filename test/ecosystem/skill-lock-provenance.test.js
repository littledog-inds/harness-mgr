import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import { buildEcosystemInspectorPanel } from '../../src/tui/ecosystem.js';
import { stripAnsi } from '../../src/ansi.js';
import { getInstalledUnifiedList } from '../../src/tui/lists.js';
import { buildInspectorPanel } from '../../src/tui/render-panels.js';
import { createInitialTuiState, TABS } from '../../src/tui/state.js';

const HM_BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const COMMIT = '22f0b463e7a5e579904dd6211a520321035526f7';
const HASH = 'a7424777c0ffee00a7424777c0ffee00a7424777';
const UPDATED = '2026-12-07T21:33:50.394Z';

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function skillMd(name, version) {
  return `---\nname: ${name}\ndescription: ${name} skill.\n${version ? `version: ${version}\n` : ''}---\n`;
}

function sandbox(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-514-')));
  t.after(() => rmTemp(home));
  return home;
}

function addSkill(home, name, version = null, root = '.agents') {
  const dir = path.join(home, root, 'skills', name);
  write(path.join(dir, 'SKILL.md'), skillMd(name, version));
  return dir;
}

function writeLock(home, skills) {
  write(path.join(home, '.agents', '.skill-lock.json'), JSON.stringify({ version: 3, skills }));
}

const byName = (home) => new Map(scanSkills({ home, cwd: home }).map((s) => [s.name, s]));

const lockEntry = (extra = {}) => ({
  commit: COMMIT,
  skillFolderHash: HASH,
  source: 'obra/superpowers',
  sourceType: 'github',
  updatedAt: UPDATED,
  ...extra,
});

test('#514 version precedence: frontmatter > lock version > commit > plugin version > hash', (t) => {
  const home = sandbox(t);
  addSkill(home, 'from-frontmatter', '5.0.0');
  addSkill(home, 'from-lock-version');
  addSkill(home, 'from-commit');
  write(path.join(addSkill(home, 'from-commit'), 'plugin.json'), JSON.stringify({ version: '9.9.9' }));
  write(path.join(addSkill(home, 'from-plugin'), 'plugin.json'), JSON.stringify({ version: '3.1.0' }));
  addSkill(home, 'from-hash');
  writeLock(home, {
    'from-frontmatter': lockEntry({ version: '4.0.0' }),
    'from-lock-version': lockEntry({ version: '4.0.0' }),
    'from-commit': lockEntry(),
    'from-plugin': lockEntry({ commit: undefined }),
    'from-hash': lockEntry({ commit: undefined }),
  });

  const skills = byName(home);
  const shown = (name) => skills.get(name).version || skills.get(name).installedVersion;
  assert.equal(shown('from-frontmatter'), '5.0.0');
  assert.equal(skills.get('from-frontmatter').installedVersion, '5.0.0');
  assert.equal(shown('from-lock-version'), '4.0.0');
  assert.equal(shown('from-commit'), '@22f0b46');
  assert.equal(shown('from-plugin'), '3.1.0');
  assert.equal(shown('from-hash'), '#a742477');
});

test('#514 skill objects expose lockfile provenance and drop malformed values', (t) => {
  const home = sandbox(t);
  addSkill(home, 'brainstorming');
  addSkill(home, 'hostile');
  addSkill(home, 'unlocked');
  writeLock(home, {
    brainstorming: lockEntry(),
    hostile: { commit: '\u001b[31mnope', skillFolderHash: '../..', updatedAt: 'yesterday-ish', sourceType: 'a\nb' },
  });

  const skills = byName(home);
  const sk = skills.get('brainstorming');
  assert.equal(sk.installedVersion, '@22f0b46');
  assert.equal(sk.commit, COMMIT);
  assert.equal(sk.skillFolderHash, HASH);
  assert.equal(sk.sourceType, 'github');
  assert.equal(sk.updatedAt, UPDATED);
  assert.equal(sk.lockSource, 'obra/superpowers');
  for (const name of ['hostile', 'unlocked']) {
    assert.equal(skills.get(name).installedVersion, null);
    for (const key of ['commit', 'skillFolderHash', 'sourceType', 'updatedAt']) {
      assert.equal(key in skills.get(name), false, `${name}.${key}`);
    }
  }
});

test('#514 version and provenance come from a single lockfile; free-text timestamps are dropped', (t) => {
  const home = sandbox(t);
  addSkill(home, 'twice');
  addSkill(home, 'loose-date');
  writeLock(home, { twice: lockEntry(), 'loose-date': lockEntry({ updatedAt: 'foo 1' }) });
  write(
    path.join(home, '.agents', 'skills', 'skills-lock.json'),
    JSON.stringify({ skills: { twice: { version: '0.0.1' } } })
  );
  write(path.join(home, '.agents', '.skills-lock.json'), JSON.stringify({ skills: {} }));

  const skills = byName(home);
  // ~/.agents/skills is searched first, so its record wins whole: no commit borrowed from the other file.
  assert.equal(skills.get('twice').installedVersion, '0.0.1');
  assert.equal('commit' in skills.get('twice'), false);
  assert.equal('updatedAt' in skills.get('loose-date'), false);
});

test('#514 a lockfile that names no revision yields to one that does', (t) => {
  const home = sandbox(t);
  addSkill(home, 'split');
  writeLock(home, { split: { source: 'acme/fork', sourceType: 'github', skillFolderHash: HASH } });
  write(path.join(home, '.agents', '.skills-lock.json'), JSON.stringify({ skills: { split: { version: '1.2.0' } } }));

  const sk = byName(home).get('split');
  assert.equal(sk.installedVersion, '1.2.0');
  // The repo is never borrowed from the record that lost.
  assert.equal(sk.lockSource, null);
});

test('#514 an empty lock entry does not hide a later entry that has a source', (t) => {
  const home = sandbox(t);
  addSkill(home, 'blank');
  addSkill(home, 'metadata-only');
  writeLock(home, { blank: { source: 'acme/skills' }, 'metadata-only': { source: 'acme/skills' } });
  write(
    path.join(home, '.agents', 'skills', 'skills-lock.json'),
    JSON.stringify({ skills: { blank: {}, 'metadata-only': { sourceType: 'github' } } })
  );

  const skills = byName(home);
  assert.equal(skills.get('blank').lockSource, 'acme/skills');
  assert.equal(skills.get('metadata-only').lockSource, 'acme/skills');
});

test('#514 lockfile @sha and checkout git:sha are the same revision', (t) => {
  const home = sandbox(t);
  addSkill(home, 'same');
  writeLock(home, { same: lockEntry() });
  const clone = addSkill(home, 'same', null, '.claude');
  write(path.join(clone, '.git', 'HEAD'), `${COMMIT}\n`);

  const sk = byName(home).get('same');
  assert.deepEqual(sk.copyHashes.map((c) => c.version), ['@22f0b46', 'git:22f0b46']);
  assert.equal(sk.versionMismatch, false);
});

test('#514 a symlink from another agent root inherits the ~/.agents lock entry', (t) => {
  const home = sandbox(t);
  const target = addSkill(home, 'linked');
  const claudeRoot = path.join(home, '.claude', 'skills');
  fs.mkdirSync(claudeRoot, { recursive: true });
  // 'junction' needs no elevation on Windows and is ignored elsewhere.
  fs.symlinkSync(target, path.join(claudeRoot, 'linked'), 'junction');
  writeLock(home, { linked: lockEntry() });

  const sk = byName(home).get('linked');
  assert.equal(sk.versionMismatch, false);
  assert.deepEqual(sk.copyHashes.map((c) => c.version), ['@22f0b46', '@22f0b46']);
});

test('#514 skills inside the Claude plugin cache fall back to the plugin version', (t) => {
  const home = sandbox(t);
  const plugins = path.join(home, '.claude', 'plugins');
  const recorded = path.join(plugins, 'cache', 'market', 'recorded', 'abc');
  const manifest = path.join(plugins, 'cache', 'market', 'manifest', 'abc');
  write(path.join(recorded, 'skills', 'rec', 'SKILL.md'), skillMd('rec'));
  write(path.join(manifest, 'skills', 'man', 'SKILL.md'), skillMd('man'));
  write(path.join(manifest, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '2.2.0' }));
  const unversioned = path.join(plugins, 'cache', 'market', 'sha', 'abc');
  write(path.join(unversioned, 'skills', 'sha', 'SKILL.md'), skillMd('sha'));
  write(path.join(unversioned, 'plugin.json'), JSON.stringify({ version: COMMIT.slice(0, 12) }));
  write(
    path.join(plugins, 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'recorded@market': [{ installPath: recorded, version: '6.0.3' }] } })
  );
  const root = path.join(home, '.claude', 'skills');
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(path.join(recorded, 'skills', 'rec'), path.join(root, 'rec'), 'junction');
  fs.symlinkSync(path.join(manifest, 'skills', 'man'), path.join(root, 'man'), 'junction');
  fs.symlinkSync(path.join(unversioned, 'skills', 'sha'), path.join(root, 'sha'), 'junction');

  const skills = byName(home);
  assert.equal(skills.get('rec').installedVersion, '6.0.3');
  assert.equal(skills.get('man').installedVersion, '2.2.0');
  assert.equal(skills.get('sha').installedVersion, '@22f0b46');
});

test('#514 Skill Inspector shows source repo, full commit and updatedAt', (t) => {
  const home = sandbox(t);
  addSkill(home, 'brainstorming');
  writeLock(home, { brainstorming: lockEntry() });
  const sk = byName(home).get('brainstorming');

  const text = buildEcosystemInspectorPanel({}, { kind: 'skill', name: sk.name, skill: sk }, 70, 40)
    .map((line) => stripAnsi(line))
    .join('\n');
  for (const expected of ['@22f0b46', 'obra/superpowers', COMMIT, UPDATED]) {
    assert.ok(text.includes(expected), `missing ${expected} in:\n${text}`);
  }
});

test('#514 Installed tab: SKL row carries the revision and its inspector shows provenance', (t) => {
  const home = sandbox(t);
  addSkill(home, 'brainstorming');
  writeLock(home, { brainstorming: lockEntry() });
  const state = createInitialTuiState({ ecosystem: { skills: scanSkills({ home, cwd: home }) } });

  const row = getInstalledUnifiedList(state).find((it) => it.itemKind === 'skill');
  assert.equal(row.installedVersion, '@22f0b46');
  const tab = TABS.findIndex((entry) => entry.id === 'installed');
  const text = buildInspectorPanel({ ...state, tab }, 70, 60, { itemOverride: row, unclipped: true })
    .map((line) => stripAnsi(line))
    .join('\n');
  for (const expected of ['obra/superpowers', COMMIT, UPDATED]) {
    assert.ok(text.includes(expected), `missing ${expected} in:\n${text}`);
  }
});

test('#514 CLI: hm skills prints the revision; skills and status JSON carry provenance', (t) => {
  const home = sandbox(t);
  addSkill(home, 'brainstorming');
  writeLock(home, { brainstorming: lockEntry() });
  // Keep the detached auto-backup worker from racing teardown after the CLI exits.
  const configDir = path.join(home, 'hm-config');
  write(path.join(configDir, 'config.json'), JSON.stringify({ autoBackupEnabled: false }));
  const run = (...args) => {
    const res = spawnSync(process.execPath, [HM_BIN, ...args], {
      cwd: home,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home, HM_CONFIG_DIR: configDir, HM_BACKUP_DIR: path.join(home, 'backups'), NO_COLOR: '1', COLUMNS: '120' },
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };

  const table = run('skills');
  assert.match(table, /@22f0b46/);
  assert.doesNotMatch(table, /v@22f0b46/);

  const listed = JSON.parse(run('skills', '--json')).find((s) => s.name === 'brainstorming');
  assert.equal(listed.commit, COMMIT);
  assert.equal(listed.updatedAt, UPDATED);

  const status = JSON.parse(run('status', '--json'));
  assert.equal(status.ecosystemSummary.skills, 1);
  assert.equal(fs.existsSync(path.join(home, 'backups')), false);
  assert.deepEqual(status.skills, [
    {
      name: 'brainstorming',
      installedVersion: '@22f0b46',
      source: 'obra/superpowers',
      commit: COMMIT,
      sourceType: 'github',
      updatedAt: UPDATED,
    },
  ]);
});

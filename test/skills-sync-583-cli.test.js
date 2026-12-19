import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from './helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN_HM = path.resolve(__dirname, '..', 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';

function makeSandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-583-cli-')));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const appData = path.join(homeDir, 'AppData', 'Roaming');
  for (const d of [homeDir, cwd, localAppData, appData]) fs.mkdirSync(d, { recursive: true });
  return { root, homeDir, cwd, localAppData, appData, configDir: path.join(root, 'hm-cfg') };
}

function writeSkill(dir, name, version, body, extra = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const versionLine = version ? `version: ${version}\n` : '';
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: test skill\n${versionLine}---\n${body}\n`, 'utf8');
  for (const [file, content] of Object.entries(extra)) fs.writeFileSync(path.join(dir, file), content, 'utf8');
}

const agentsDir = (sb, name) => path.join(sb.homeDir, '.agents', 'skills', name);
const claudeDir = (sb, name) => path.join(sb.homeDir, '.claude', 'skills', name);

function runHm(sb, args) {
  const env = {
    ...process.env,
    HOME: sb.homeDir,
    USERPROFILE: sb.homeDir,
    LOCALAPPDATA: sb.localAppData,
    APPDATA: sb.appData,
    XDG_CONFIG_HOME: path.join(sb.homeDir, '.config'),
    XDG_CACHE_HOME: path.join(sb.homeDir, '.cache'),
    XDG_DATA_HOME: path.join(sb.homeDir, '.local', 'share'),
    HM_CONFIG_DIR: sb.configDir,
    HM_NO_AUTO_BACKUP: '1',
    NO_COLOR: '1',
    HM_NO_DEPRECATION: '1',
    COLUMNS: '120',
  };
  delete env.CI;
  const res = spawnSync(process.execPath, [BIN_HM, ...args], {
    cwd: sb.cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    timeout: 60_000,
  });
  return { code: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function runJson(sb, args) {
  const res = runHm(sb, [...args, '--json']);
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    assert.fail(`stdout is not JSON (exit ${res.code}): ${res.stdout}\n${res.stderr}`);
  }
  return { ...res, json };
}

/** A drifted skill: ~/.agents has the newer version (and a companion file), ~/.claude the older one. */
function seedNewerAgents(sb, name = 'alpha') {
  writeSkill(agentsDir(sb, name), name, '2.0.0', 'new body', { 'helper.txt': 'companion\n' });
  writeSkill(claudeDir(sb, name), name, '1.0.0', 'old body');
}

/** A drifted skill whose copies carry the same version. */
function seedEqualVersions(sb, name = 'beta') {
  writeSkill(agentsDir(sb, name), name, '1.0.0', 'agents body');
  writeSkill(claudeDir(sb, name), name, '1.0.0', 'claude body');
}

function snapshotTree(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) out[r] = `link:${fs.readlinkSync(p)}`;
      else if (ent.isDirectory()) walk(p, r);
      else out[r] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(dir, '');
  return out;
}

const skillOf = (json, name) => json.skills.find((s) => s.name === name);

test('#583 skills sync: usage errors exit 2', (t) => {
  const sb = makeSandbox(t);
  seedNewerAgents(sb);
  const cases = [
    { args: ['skills', 'sync'], code: 'MISSING_ARG' },
    { args: ['skills', 'sync', 'alpha', '--all'], code: 'CONFLICTING_OPTIONS' },
    { args: ['skills', 'sync', 'alpha', 'extra'], code: 'UNEXPECTED_ARG' },
    { args: ['skills', 'sync', '--all', '--plain'], code: 'CONFLICTING_OPTIONS' },
    { args: ['skills', 'sync', '--all', '--strategy', 'hardlink'], code: 'INVALID_OPTION' },
    { args: ['skills', '--all'], code: 'INVALID_OPTION' },
    { args: ['skills', '--strategy', 'copy'], code: 'INVALID_OPTION' },
    { args: ['skills', '--yes'], code: 'INVALID_OPTION' },
  ];
  for (const c of cases) {
    const res = runHm(sb, c.args);
    assert.equal(res.code, 2, `${c.args.join(' ')} -> ${res.code}\n${res.stderr}`);
    assert.match(res.stderr, new RegExp(`Code: ${c.code}`), `${c.args.join(' ')}: ${res.stderr}`);
  }
  assert.deepEqual(fs.readdirSync(path.join(sb.homeDir, '.claude', 'skills')), ['alpha']);
  assert.equal(fs.lstatSync(claudeDir(sb, 'alpha')).isSymbolicLink(), false);
});

test('#583 skills sync --dry-run (text and JSON) modifies nothing', (t) => {
  const sb = makeSandbox(t);
  seedNewerAgents(sb);
  const before = snapshotTree(sb.homeDir);

  const text = runHm(sb, ['skills', 'sync', '--all', '--dry-run']);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /Skill Sync \(dry-run\)/);
  assert.match(text.stdout, /\[planned\] alpha/);
  assert.match(text.stdout, /\+new body/);
  assert.match(text.stdout, /Dry-run only: no files were modified\./);

  const { code, json } = runJson(sb, ['skills', 'sync', 'alpha', '--dry-run']);
  assert.equal(code, 0);
  assert.equal(json.dryRun, true);
  assert.equal(json.backupId, null);
  const rec = skillOf(json, 'alpha');
  assert.equal(rec.status, 'planned');
  assert.equal(rec.canonical.scopeId, 'agents');
  assert.equal(rec.targets[0].scopeId, 'claude');
  assert.match(rec.diffText, /\+new body/);
  assert.ok(!JSON.stringify(json).includes(sb.homeDir), 'JSON output must not carry the absolute home path');

  assert.deepEqual(snapshotTree(sb.homeDir), before);
  assert.throws(() => fs.readdirSync(path.join(sb.configDir, 'backups')), { code: 'ENOENT' });
});

test('#583 skills sync without --yes in a non-interactive run exits 2 and changes nothing', (t) => {
  const sb = makeSandbox(t);
  seedNewerAgents(sb);
  const before = snapshotTree(sb.homeDir);
  const res = runHm(sb, ['skills', 'sync', 'alpha']);
  assert.equal(res.code, 2, res.stderr);
  assert.match(res.stderr, /Code: CONFIRMATION_REQUIRED/);
  assert.deepEqual(snapshotTree(sb.homeDir), before);
});

test('#583 skills sync --yes (link) replaces the stale copy with a link to ~/.agents', (t) => {
  const sb = makeSandbox(t);
  seedNewerAgents(sb);
  const older = snapshotTree(claudeDir(sb, 'alpha'));
  const canonical = snapshotTree(agentsDir(sb, 'alpha'));
  const { code, json, stderr } = runJson(sb, ['skills', 'sync', 'alpha', '--yes']);
  assert.equal(code, 0, stderr);
  assert.equal(skillOf(json, 'alpha').status, 'applied');
  assert.match(json.backupId, /\S/);
  const lst = fs.lstatSync(claudeDir(sb, 'alpha'));
  assert.equal(lst.isSymbolicLink(), true, IS_WIN ? 'expected a directory junction' : 'expected a symlink');
  assert.equal(fs.realpathSync.native(claudeDir(sb, 'alpha')), fs.realpathSync.native(agentsDir(sb, 'alpha')));
  assert.match(fs.readFileSync(path.join(claudeDir(sb, 'alpha'), 'SKILL.md'), 'utf8'), /new body/);

  // #708 seed 300: restore the actual safety snapshot created by skills sync.
  const restored = runJson(sb, ['backup', 'restore', json.backupId, '--yes']);
  assert.equal(restored.code, 0, restored.stderr);
  assert.ok(fs.lstatSync(claudeDir(sb, 'alpha')).isDirectory());
  assert.deepEqual(snapshotTree(claudeDir(sb, 'alpha')), older);
  assert.deepEqual(snapshotTree(agentsDir(sb, 'alpha')), canonical);
});

test('#583 skills sync --strategy copy mirrors every file and leaves no staging dirs', (t) => {
  const sb = makeSandbox(t);
  seedNewerAgents(sb);
  const res = runHm(sb, ['skills', 'sync', 'alpha', '--strategy', 'copy', '--yes']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /\[applied\] alpha/);
  assert.match(res.stdout, /Backup snapshot: \S+/);
  const target = claudeDir(sb, 'alpha');
  assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
  assert.deepEqual(snapshotTree(target), snapshotTree(agentsDir(sb, 'alpha')));
  assert.equal(fs.readFileSync(path.join(target, 'helper.txt'), 'utf8'), 'companion\n');
  const leftovers = fs.readdirSync(path.dirname(target)).filter((n) => n.startsWith('.hm-'));
  assert.deepEqual(leftovers, []);
});

test('#583 skills sync --all applies every drifted skill behind ONE backup snapshot', (t) => {
  const sb = makeSandbox(t);
  seedNewerAgents(sb, 'alpha');
  seedNewerAgents(sb, 'gamma');
  const { code, json, stderr } = runJson(sb, ['skills', 'sync', '--all', '--yes']);
  assert.equal(code, 0, stderr);
  assert.equal(json.ok, true);
  assert.equal(skillOf(json, 'alpha').status, 'applied');
  assert.equal(skillOf(json, 'gamma').status, 'applied');
  assert.match(json.backupId, /\S/);
  const list = runJson(sb, ['backup', 'list']);
  assert.equal(list.code, 0, list.stderr);
  assert.deepEqual(
    list.json.snapshots.map((s) => s.id),
    [json.backupId],
    'one batch snapshot for both skills'
  );
  assert.equal(list.json.snapshots[0].trigger, 'auto:skills-sync');
  assert.equal(list.json.snapshots[0].entryCount, 2);
});

test('#583 skills sync: equal versions need --source; --yes alone never overwrites', (t) => {
  const sb = makeSandbox(t);
  seedEqualVersions(sb);
  const before = snapshotTree(sb.homeDir);

  const first = runJson(sb, ['skills', 'sync', 'beta', '--yes']);
  assert.equal(first.code, 1, first.stderr);
  assert.equal(first.json.ok, false);
  const rec = skillOf(first.json, 'beta');
  assert.equal(rec.status, 'needs-source');
  assert.match(rec.hint, /--source <scope>/);
  assert.equal(first.json.backupId, null);
  assert.deepEqual(snapshotTree(sb.homeDir), before);

  const text = runHm(sb, ['skills', 'sync', 'beta', '--yes']);
  assert.equal(text.code, 1);
  assert.match(text.stderr, /Code: NEEDS_SOURCE/);
  assert.deepEqual(snapshotTree(sb.homeDir), before);

  const second = runJson(sb, ['skills', 'sync', 'beta', '--source', 'claude', '--yes']);
  assert.equal(second.code, 0, second.stderr);
  const applied = skillOf(second.json, 'beta');
  assert.equal(applied.status, 'applied');
  assert.equal(applied.canonical.scopeId, 'claude');
  assert.match(fs.readFileSync(path.join(agentsDir(sb, 'beta'), 'SKILL.md'), 'utf8'), /claude body/);
});

test('#583 skills sync: lock provenance beats a higher semver', (t) => {
  const sb = makeSandbox(t);
  writeSkill(agentsDir(sb, 'delta'), 'delta', null, 'locked body');
  writeSkill(claudeDir(sb, 'delta'), 'delta', '9.0.0', 'unlocked body');
  fs.writeFileSync(
    path.join(sb.homeDir, '.agents', '.skill-lock.json'),
    JSON.stringify({
      version: 3,
      skills: {
        delta: {
          source: 'example/skills',
          sourceType: 'github',
          skillFolderHash: '0123456789abcdef0123456789abcdef01234567',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    }),
    'utf8'
  );
  const { code, json, stderr } = runJson(sb, ['skills', 'sync', 'delta', '--dry-run']);
  assert.equal(code, 0, stderr);
  const rec = skillOf(json, 'delta');
  // The locked copy wins the ranking; its non-semver revision vs 9.0.0 still needs a confirmed source to apply.
  assert.ok(['planned', 'needs-source'].includes(rec.status), JSON.stringify(rec));
  assert.equal(rec.canonical.scopeId, 'agents');
  assert.equal(rec.canonical.lockProvenance, true);
  assert.equal(rec.targets[0].scopeId, 'claude');
});

test('#583 skills sync --all skips pinned skills; a named sync ignores the pin', (t) => {
  const sb = makeSandbox(t);
  seedNewerAgents(sb, 'alpha');
  seedNewerAgents(sb, 'omega');
  fs.mkdirSync(sb.configDir, { recursive: true });
  fs.writeFileSync(
    path.join(sb.configDir, 'config.json'),
    JSON.stringify({ pinnedSkillOverrides: { omega: { scopes: ['claude'], canonicalVersion: '2.0.0' } } }),
    'utf8'
  );
  const all = runJson(sb, ['skills', 'sync', '--all', '--dry-run']);
  assert.equal(all.code, 0, all.stderr);
  assert.equal(skillOf(all.json, 'alpha').status, 'planned');
  assert.equal(skillOf(all.json, 'omega').status, 'pinned');

  const named = runJson(sb, ['skills', 'sync', 'omega', '--dry-run']);
  assert.equal(named.code, 0, named.stderr);
  assert.equal(skillOf(named.json, 'omega').status, 'planned');
});

test('#583 skills sync: unknown skill is NOT_FOUND (exit 1); a non-drifted skill is a noop', (t) => {
  const sb = makeSandbox(t);
  writeSkill(agentsDir(sb, 'solo'), 'solo', '1.0.0', 'only copy');
  const missing = runHm(sb, ['skills', 'sync', 'nonexistent-skill-xyz', '--dry-run']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Code: NOT_FOUND/);
  const solo = runJson(sb, ['skills', 'sync', 'solo', '--yes']);
  assert.equal(solo.code, 0, solo.stderr);
  assert.equal(skillOf(solo.json, 'solo').status, 'noop');
  assert.equal(solo.json.backupId, null);
});

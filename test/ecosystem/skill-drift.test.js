// Skill version-drift engine (#583): winner inference, link/copy strategies, the shared
// pre-mutation backup, guardrails, safety checks, Doctor wiring, pins and redaction.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { rmTemp } from '../helpers/rm-temp.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import {
  FIX_TIER_BY_KIND,
  isItemAutoFixable,
  planDoctorFix,
  applyDoctorFix,
  planSkillDriftResolution,
  applySkillDriftResolutions,
} from '../../src/doctor-fixers.js';
import {
  SKILL_SYNC_STRATEGIES,
  skillScopeId,
  compareSkillCopyRank,
  rankSkillCopyRecords,
  evaluateSkillOverridePin,
  applySkillOverridePins,
  buildSkillOverridePin,
} from '../../src/skill-drift.js';
import { getBackupSnapshot } from '../../src/backup.js';
import { runDoctorDiagnostics } from '../../src/doctor/diagnostics.js';
import { computeInMemoryDoctorDiagnostics } from '../../src/doctor-worker.js';

const IS_WIN = process.platform === 'win32';
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'HM_CONFIG_DIR',
  'HM_BACKUP_DIR',
  'NO_COLOR',
];
// A fake GitHub token shape: `ghp_` + 36 alphanumerics. Built at runtime so no literal sits in the file.
const FAKE_TOKEN = 'ghp_' + 'A1b2C3d4E5'.repeat(3) + 'F6g7H8';

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-583-engine-')));
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'cfg');
  const localAppData = path.join(home, 'AppData', 'Local');
  for (const d of [home, configDir, localAppData]) fs.mkdirSync(d, { recursive: true });
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    HM_CONFIG_DIR: configDir,
    NO_COLOR: '1',
  });
  delete process.env.HM_BACKUP_DIR;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmTemp(root);
  });
  const opts = { homeDir: home, configDir };
  return { root, home, configDir, opts };
}

const SCOPE_DIRS = {
  agents: ['.agents', 'skills'],
  claude: ['.claude', 'skills'],
  antigravity: ['.gemini', 'antigravity', 'skills'],
};

/** Write a skill directory: SKILL.md (with optional version) plus companion files. */
function writeSkill(home, scope, name, { version = null, body = 'body', files = {}, base = null } = {}) {
  const dir = path.join(base || path.join(home, ...SCOPE_DIRS[scope]), name);
  fs.mkdirSync(dir, { recursive: true });
  const fm = ['---', `name: ${name}`, 'description: demo skill', ...(version ? [`version: ${version}`] : []), '---'];
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `${fm.join('\n')}\n${body}\n`);
  for (const [rel, spec] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const content = typeof spec === 'string' ? spec : spec.content;
    fs.writeFileSync(full, content);
    if (typeof spec === 'object' && spec.mode) fs.chmodSync(full, spec.mode);
  }
  return dir;
}

function scanOne(home, name, cwd = home) {
  const sk = scanSkills({ home, cwd }).find((s) => s.name === name);
  assert.ok(sk, `scanSkills should find ${name}`);
  return sk;
}

function itemFor(sk) {
  return { key: `skill-override:${sk.name}`, kind: 'skill-override', severity: 'info', skill: sk, path: sk.path };
}

/** Relative path -> { content hash, exec } for every file; directories as `dir`. */
function snapshotTree(dir) {
  const out = {};
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      const rel = path.relative(dir, full).replace(/\\/g, '/');
      if (ent.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(full)}`;
      else if (ent.isDirectory()) {
        out[rel] = 'dir';
        walk(full);
      } else {
        // One descriptor for both the mode and the bytes, so they describe the same file.
        const fd = fs.openSync(full, 'r');
        try {
          const { mode } = fs.fstatSync(fd);
          const hash = crypto.createHash('sha256').update(fs.readFileSync(fd)).digest('hex');
          out[rel] = `${hash}:${!IS_WIN && (mode & 0o111) !== 0 ? 'x' : '-'}`;
        } finally {
          fs.closeSync(fd);
        }
      }
    }
  };
  walk(dir);
  return out;
}

function stagingLeftovers(parent) {
  return fs.readdirSync(parent).filter((n) => n.includes('.hm-sync-') || n.includes('.hm-swap-'));
}

function mockBackup(result = null) {
  const calls = [];
  const fn = async (action, targets, callOpts) => {
    calls.push({ action, targets: [...targets], callOpts });
    return result || { ok: true, snapshot: { id: '20261211T000000Z-0badf00d', skipped: [] } };
  };
  return { fn, calls };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Winner inference (pure)
// ─────────────────────────────────────────────────────────────────────────────

test('#583 rank: lock provenance beats a higher semver', () => {
  assert.ok(compareSkillCopyRank({ hasLock: true, semver: '1.0.0' }, { hasLock: false, semver: '9.0.0' }) < 0);
  assert.ok(compareSkillCopyRank({ hasLock: false, semver: '9.0.0' }, { hasLock: true, semver: '1.0.0' }) > 0);
});

test('#583 rank: a higher semver beats a lower one, and any semver beats none', () => {
  assert.ok(compareSkillCopyRank({ semver: '1.10.0' }, { semver: '1.9.0' }) < 0);
  assert.ok(compareSkillCopyRank({ semver: '1.0.0' }, { semver: null, mtimeMs: 9e12 }) < 0);
  assert.ok(compareSkillCopyRank({ semver: null }, { semver: '0.0.1' }) > 0);
});

test('#583 rank: a prerelease ranks below its release', () => {
  assert.ok(compareSkillCopyRank({ semver: '1.0.0' }, { semver: '1.0.0-beta.1' }) < 0);
  assert.ok(compareSkillCopyRank({ semver: '1.0.0-beta.1' }, { semver: '1.0.0' }) > 0);
});

test('#583 rank: newer lock updatedAt, then newer mtime, then scope order, then path', () => {
  assert.ok(compareSkillCopyRank({ hasLock: true, lockUpdatedAt: 2000 }, { hasLock: true, lockUpdatedAt: 1000, mtimeMs: 9e12 }) < 0);
  assert.ok(compareSkillCopyRank({ mtimeMs: 2000, scopeId: 'claude' }, { mtimeMs: 1000, scopeId: 'agents' }) < 0);
  assert.ok(compareSkillCopyRank({ scopeId: 'agents', dir: '/z' }, { scopeId: 'claude', dir: '/a' }) < 0);
  assert.ok(compareSkillCopyRank({ scopeId: 'claude' }, { scopeId: 'workspace-claude' }) < 0, 'known scope before unknown');
  assert.ok(compareSkillCopyRank({ scopeId: 'custom', dir: '/a/x' }, { scopeId: 'custom', dir: '/b/x' }) < 0);
  assert.equal(compareSkillCopyRank({ scopeId: 'agents', dir: '/a' }, { scopeId: 'agents', dir: '/a' }), 0);
});

test('#583 rank: rankSkillCopyRecords orders records, skips links and duplicates, reads lock fields', () => {
  const sk = {
    name: 'demo',
    copyHashes: [
      { path: '/h/.claude/skills/demo/SKILL.md', scope: 'Claude (~/.claude)', version: '3.0.0', hash: 'c' },
      { path: '/h/.agents/skills/demo/SKILL.md', scope: 'Universal (~/.agents)', version: '1.0.0', hash: 'a', commit: 'abcdef1', updatedAt: '2026-01-02T00:00:00Z' },
      { path: '/h/.gemini/antigravity/skills/demo/SKILL.md', scope: 'Antigravity', version: '2.0.0', hash: 'g' },
      { path: '/h/.hermes/skills/demo/SKILL.md', scope: 'Hermes', version: '@abc1234', hash: 'h' },
      { path: '/h/.claude/skills/link/SKILL.md', scope: 'Claude (~/.claude)', version: '9.0.0', isSymlink: true },
      { path: '/h/.claude/skills/gone/SKILL.md', scope: 'Claude (~/.claude)', version: '9.0.0', isDanglingSymlink: true },
      { path: '/h/.claude/skills/demo/SKILL.md', scope: 'Claude (~/.claude)', version: '3.0.0', hash: 'c' },
    ],
  };
  const ranked = rankSkillCopyRecords(sk);
  assert.deepEqual(ranked.map((r) => r.scopeId), ['agents', 'claude', 'antigravity', 'hermes']);
  assert.equal(ranked[0].hasLock, true);
  assert.equal(ranked[0].lockUpdatedAt, Date.parse('2026-01-02T00:00:00Z'));
  assert.equal(ranked[0].dir, path.dirname('/h/.agents/skills/demo/SKILL.md'));
  assert.equal(ranked[3].semver, null, 'a commit pseudo-version is not semver');
  assert.equal(ranked[3].version, '@abc1234');
  assert.deepEqual(rankSkillCopyRecords({}), []);
});

test('#583 scope ids: labels, root directories and a slug fallback', () => {
  assert.equal(skillScopeId('Universal (~/.agents)'), 'agents');
  assert.equal(skillScopeId('Claude (~/.claude)'), 'claude');
  assert.equal(skillScopeId('OpenCode (~/.config/opencode/skill)'), 'opencode');
  assert.equal(skillScopeId(null, '/h/.config/opencode/skill/demo'), 'opencode');
  assert.equal(skillScopeId('Gemini (~/.gemini)'), 'gemini');
  assert.equal(skillScopeId('Claude (plugin)'), 'claude-plugin');
  assert.equal(skillScopeId('Workspace (.claude)'), 'workspace-claude');
  assert.equal(skillScopeId(null, '/h/.codex/skills/demo'), 'codex');
  assert.equal(skillScopeId('', '/h/.gemini/antigravity/skills/demo'), 'antigravity');
  assert.equal(skillScopeId('My Plugin Dir!'), 'my-plugin-dir');
  assert.equal(skillScopeId(undefined), 'custom');
  assert.deepEqual([...SKILL_SYNC_STRATEGIES], ['link', 'copy']);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Lock provenance from a real lock file
// ─────────────────────────────────────────────────────────────────────────────

test('#583 plan: the copy with ~/.agents/.skill-lock.json provenance is canonical over a higher semver', (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'demo', { version: '1.0.0', body: 'locked body' });
  writeSkill(sb.home, 'claude', 'demo', { version: '2.0.0', body: 'hand edited body' });
  fs.writeFileSync(
    path.join(sb.home, '.agents', '.skill-lock.json'),
    JSON.stringify({
      version: 3,
      skills: {
        demo: { source: 'example/skills', sourceType: 'github', skillFolderHash: 'abcdef1234567', updatedAt: '2026-11-01T00:00:00.000Z' },
      },
    })
  );
  const sk = scanOne(sb.home, 'demo');
  const plan = planSkillDriftResolution(itemFor(sk), sb.opts);
  assert.equal(plan.canonical.scopeId, 'agents');
  assert.equal(plan.canonical.lockProvenance, true);
  assert.match(plan.previewLines.join('\n'), /Canonical: ~[\\/]\.agents[\\/]skills[\\/]demo \[agents\] 1\.0\.0 \(lock provenance\)/);
  // The locked copy carries a LOWER version than the target, so hm asks before overwriting.
  assert.equal(plan.status, 'skipped');
  assert.equal(plan.needsSource, true);
  const confirmed = planSkillDriftResolution(itemFor(sk), { ...sb.opts, confirmAmbiguous: true });
  assert.equal(confirmed.status, 'planned');
  assert.equal(confirmed.canonical.scopeId, 'agents');
  assert.deepEqual(confirmed.targets.map((x) => x.scopeId), ['claude']);
});

test('#583 plan: a newer target version is labelled NEWER, not "equal or unknown version"', (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'demo', { version: '1.0.0', body: 'locked body' });
  writeSkill(sb.home, 'claude', 'demo', { version: '2.0.0', body: 'hand edited body' });
  fs.writeFileSync(path.join(sb.home, '.agents', '.skill-lock.json'), JSON.stringify({ skills: { demo: { source: 'example/skills', skillFolderHash: 'abcdef1234567' } } }));
  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'demo')), sb.opts);
  const linkLine = plan.previewLines.find((l) => l.includes('[claude]'));
  assert.doesNotMatch(linkLine, /equal or unknown version/);
  assert.match(linkLine, /NEWER version/);
  assert.equal(plan.targets[0].newerVersion, true);
  assert.equal(plan.status, 'skipped');
  assert.doesNotMatch(plan.reason, /equal or unknown versions/);
});

test('#583 plan: with no versions and no lock, the newer SKILL.md mtime is canonical', (t) => {
  const sb = sandbox(t);
  const a = writeSkill(sb.home, 'agents', 'demo', { body: 'agents body' });
  const c = writeSkill(sb.home, 'claude', 'demo', { body: 'claude body' });
  const old = new Date('2026-01-01T00:00:00Z');
  const recent = new Date('2026-06-01T00:00:00Z');
  fs.utimesSync(path.join(a, 'SKILL.md'), old, old);
  fs.utimesSync(path.join(c, 'SKILL.md'), recent, recent);
  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'demo')), sb.opts);
  assert.equal(plan.canonical.scopeId, 'claude');
  assert.equal(plan.status, 'skipped');
  assert.equal(plan.needsSource, true);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. link strategy
// ─────────────────────────────────────────────────────────────────────────────

test('#583 apply link: the stale copy becomes a directory link (symlink on POSIX, junction on Windows)', async (t) => {
  const sb = sandbox(t);
  const canonDir = writeSkill(sb.home, 'agents', 'demo', { version: '1.2.0', body: 'new body', files: { 'notes.md': 'n' } });
  const target = writeSkill(sb.home, 'claude', 'demo', { version: '1.1.0', body: 'old body' });
  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'demo')), sb.opts);
  assert.equal(plan.status, 'planned');
  assert.equal(plan.strategy, 'link');
  assert.equal(plan.needsConfirmation, false);
  assert.match(plan.summary, IS_WIN ? /junction/ : /symlink/);
  const res = await applySkillDriftResolutions([plan], sb.opts);
  const r = res.results[0];
  if (!r.ok && /EPERM/.test(String(r.error))) {
    t.skip('symlink creation not permitted on this host');
    return;
  }
  assert.equal(res.ok, true, r.error);
  assert.equal(r.status, 'applied');
  assert.equal(r.updated.length, 1);
  assert.match(r.updated[0], /^~[\\/]\.claude[\\/]skills[\\/]demo$/);
  assert.ok(res.backupId, 'a backup id is reported');
  assert.equal(r.backupId, res.backupId);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
  assert.equal(fs.realpathSync.native(target), fs.realpathSync.native(canonDir));
  if (!IS_WIN) assert.equal(fs.readlinkSync(target), canonDir);
  assert.match(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), /new body/);
  assert.deepEqual(stagingLeftovers(path.dirname(target)), []);
  // Original content is in the snapshot.
  const snap = getBackupSnapshot(res.backupId, { configDir: sb.configDir });
  assert.equal(snap.ok, true, snap.error);
  const entryPaths = snap.snapshot.entries.map((e) => path.resolve(e.path));
  assert.ok(entryPaths.includes(path.join(target, 'SKILL.md')), `snapshot entries: ${entryPaths.join(', ')}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. copy strategy
// ─────────────────────────────────────────────────────────────────────────────

test('#583 apply copy: mirrors added/removed/changed/nested files, keeps the exec bit, no loose modes or staging dirs, backs up the original', async (t) => {
  const sb = sandbox(t);
  const canonDir = writeSkill(sb.home, 'agents', 'demo', {
    version: '2.0.0',
    body: 'canonical body',
    files: {
      'common.txt': 'canonical common\n',
      'scripts/run.sh': { content: '#!/bin/sh\necho hi\n', mode: 0o755 },
      'docs/nested/deep.md': 'deep\n',
    },
  });
  const target = writeSkill(sb.home, 'claude', 'demo', {
    version: '1.0.0',
    body: 'stale body',
    files: { 'common.txt': 'stale common\n', 'stale.txt': 'remove me\n', 'old/dir/x.md': 'x\n' },
  });
  const originalSkillMd = fs.readFileSync(path.join(target, 'SKILL.md'));
  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'demo')), { ...sb.opts, strategy: 'copy' });
  assert.equal(plan.status, 'planned');
  assert.equal(plan.strategy, 'copy');
  const diff = plan.diffText;
  assert.match(diff, /Files added: .*scripts\/run\.sh/);
  assert.match(diff, /Files added: .*docs\/nested\/deep\.md/);
  assert.match(diff, /Files removed: .*stale\.txt/);
  assert.match(diff, /Files changed: .*common\.txt/);

  const res = await applySkillDriftResolutions([plan], sb.opts);
  const r = res.results[0];
  assert.equal(r.status, 'applied', r.error);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), false, 'copy strategy leaves a real directory');
  assert.deepEqual(snapshotTree(target), snapshotTree(canonDir));
  if (!IS_WIN) {
    assert.notEqual(fs.statSync(path.join(target, 'scripts', 'run.sh')).mode & 0o111, 0, 'exec bit kept');
    const walk = (d) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, ent.name);
        assert.equal(fs.lstatSync(full).mode & 0o022, 0, `${full} is group/world-writable`);
        if (ent.isDirectory()) walk(full);
      }
    };
    assert.equal(fs.lstatSync(target).mode & 0o022, 0);
    walk(target);
  }
  assert.deepEqual(stagingLeftovers(path.dirname(target)), []);

  assert.ok(res.backupId);
  const snap = getBackupSnapshot(res.backupId, { configDir: sb.configDir });
  assert.equal(snap.ok, true, snap.error);
  const entryPaths = snap.snapshot.entries.map((e) => path.resolve(e.path));
  for (const rel of ['SKILL.md', 'common.txt', 'stale.txt', path.join('old', 'dir', 'x.md')]) {
    assert.ok(entryPaths.includes(path.join(target, rel)), `backup captured ${rel}: ${entryPaths.join(', ')}`);
  }
  // The backup store lives under the sandboxed config dir.
  assert.ok(snap.storeDir.startsWith(sb.configDir), snap.storeDir);
  assert.notDeepEqual(fs.readFileSync(path.join(target, 'SKILL.md')), originalSkillMd);
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Batch backup
// ─────────────────────────────────────────────────────────────────────────────

test('#583 apply batch: two plans share ONE backup call and one backup id', async (t) => {
  const sb = sandbox(t);
  for (const name of ['alpha', 'beta']) {
    writeSkill(sb.home, 'agents', name, { version: '2.0.0', body: `${name} new` });
    writeSkill(sb.home, 'claude', name, { version: '1.0.0', body: `${name} old`, files: { 'extra.md': 'e' } });
  }
  const plans = ['alpha', 'beta'].map((n) => planSkillDriftResolution(itemFor(scanOne(sb.home, n)), sb.opts));
  assert.deepEqual(plans.map((p) => p.status), ['planned', 'planned']);
  const backup = mockBackup();
  const res = await applySkillDriftResolutions(plans, { ...sb.opts, createBackup: backup.fn });
  assert.equal(res.ok, true, JSON.stringify(res.results.map((r) => r.error)));
  assert.equal(backup.calls.length, 1, 'exactly one backup for the whole batch');
  assert.equal(backup.calls[0].action, 'skills-sync');
  const targets = backup.calls[0].targets.map((p) => path.resolve(p)).sort();
  const expected = ['alpha', 'beta']
    .flatMap((n) => ['SKILL.md', 'extra.md'].map((f) => path.join(sb.home, '.claude', 'skills', n, f)))
    .sort();
  assert.deepEqual(targets, expected);
  assert.match(backup.calls[0].callOpts.note, /alpha, beta/);
  assert.equal(res.backupId, '20261211T000000Z-0badf00d');
  assert.deepEqual(res.results.map((r) => r.backupId), [res.backupId, res.backupId]);
  assert.deepEqual(res.results.map((r) => r.status), ['applied', 'applied']);
});

test('#583 apply batch: non-planned plans are not applied and not in results', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'alpha', { version: '2.0.0', body: 'new' });
  const target = writeSkill(sb.home, 'claude', 'alpha', { version: '1.0.0', body: 'old' });
  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'alpha')), sb.opts);
  const backup = mockBackup();
  const res = await applySkillDriftResolutions([{ ...plan, status: 'skipped' }, null], { ...sb.opts, createBackup: backup.fn });
  assert.deepEqual(res.results, []);
  assert.equal(backup.calls.length, 0);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Guardrails
// ─────────────────────────────────────────────────────────────────────────────

function twoEqualVersionCopies(sb, version = '1.0.0') {
  const a = writeSkill(sb.home, 'agents', 'demo', { version, body: 'agents flavour' });
  const c = writeSkill(sb.home, 'claude', 'demo', { version, body: 'claude flavour' });
  return { a, c, sk: scanOne(sb.home, 'demo') };
}

test('#583 guard: equal versions are skipped with needsSource and nothing on disk changes', async (t) => {
  const sb = sandbox(t);
  const { a, c, sk } = twoEqualVersionCopies(sb);
  const before = [snapshotTree(a), snapshotTree(c)];
  for (const strategy of ['link', 'copy']) {
    const plan = planSkillDriftResolution(itemFor(sk), { ...sb.opts, strategy });
    assert.equal(plan.status, 'skipped');
    assert.equal(plan.needsSource, true);
    assert.equal(plan.needsConfirmation, true);
    assert.match(plan.reason, /hm skills sync demo --source <scope>/);
    assert.ok(plan.diffText.includes('--- a/SKILL.md'), 'the skipped plan still carries the diff');
    const backup = mockBackup();
    const res = await applySkillDriftResolutions([plan], { ...sb.opts, createBackup: backup.fn });
    assert.deepEqual(res.results, []);
    assert.equal(backup.calls.length, 0);
  }
  assert.deepEqual([snapshotTree(a), snapshotTree(c)], before);
});

test('#583 guard: missing versions are skipped with needsSource', (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'demo', { body: 'one' });
  writeSkill(sb.home, 'claude', 'demo', { body: 'two' });
  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'demo')), sb.opts);
  assert.equal(plan.status, 'skipped');
  assert.equal(plan.needsSource, true);
  assert.match(plan.previewLines.join('\n'), /no version/);
});

test('#583 guard: --source picks the winner; an unknown --source fails with SOURCE_NOT_FOUND', (t) => {
  const sb = sandbox(t);
  const { c, sk } = twoEqualVersionCopies(sb);
  const byScope = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: 'claude' });
  assert.equal(byScope.status, 'planned');
  assert.equal(byScope.canonical.scopeId, 'claude');
  assert.equal(byScope.explicitSource, 'claude');
  assert.deepEqual(byScope.targets.map((x) => x.scopeId), ['agents']);

  const byPath = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: path.join(c, 'SKILL.md') });
  assert.equal(byPath.status, 'planned');
  assert.equal(byPath.canonical.scopeId, 'claude');

  const byTilde = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: '~/.claude/skills/demo' });
  assert.equal(byTilde.canonical.scopeId, 'claude');

  const byLabel = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: 'Claude (~/.claude)' });
  assert.equal(byLabel.canonical.scopeId, 'claude');

  const missing = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: 'nowhere' });
  assert.equal(missing.status, 'failed');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'SOURCE_NOT_FOUND');
  assert.match(missing.error, /matches no copy of demo/);
});

test('#583 guard: confirmAmbiguous plans an equal-version resolution', (t) => {
  const sb = sandbox(t);
  const { sk } = twoEqualVersionCopies(sb);
  const plan = planSkillDriftResolution(itemFor(sk), { ...sb.opts, confirmAmbiguous: true });
  assert.equal(plan.status, 'planned');
  assert.equal(plan.needsConfirmation, true);
  assert.equal(plan.targets.length, 1);
});

test('#583 guard: identical trees are not ambiguous; copy strategy skips them', (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'demo', { version: '2.0.0', body: 'same' });
  writeSkill(sb.home, 'claude', 'demo', { version: '2.0.0', body: 'same' });
  writeSkill(sb.home, 'antigravity', 'demo', { version: '1.0.0', body: 'older' });
  const sk = scanOne(sb.home, 'demo');

  const link = planSkillDriftResolution(itemFor(sk), sb.opts);
  assert.equal(link.status, 'planned');
  assert.equal(link.needsConfirmation, false);
  assert.equal(link.canonical.scopeId, 'agents');
  const ids = Object.fromEntries(link.targets.map((x) => [x.scopeId, x]));
  assert.equal(ids.claude.identical, true);
  assert.equal(ids.antigravity.olderVersion, true);
  assert.doesNotMatch(link.diffText, /=== claude/, 'no diff for an identical copy');

  const copy = planSkillDriftResolution(itemFor(sk), { ...sb.opts, strategy: 'copy' });
  assert.equal(copy.status, 'planned');
  assert.deepEqual(copy.targets.map((x) => x.scopeId), ['antigravity']);
});

test('#583 guard: two identical copies under copy strategy are a noop', (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'demo', { version: '1.0.0', body: 'same' });
  writeSkill(sb.home, 'claude', 'demo', { version: '1.0.0', body: 'same' });
  const plan = planSkillDriftResolution({ skill: scanOne(sb.home, 'demo') }, { ...sb.opts, strategy: 'copy' });
  assert.equal(plan.status, 'noop');
  assert.equal(plan.key, 'skill-override:demo');
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Safety
// ─────────────────────────────────────────────────────────────────────────────

function trySymlink(t, target, linkPath, type) {
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') {
      t.skip('symlink creation not permitted on this host');
      return false;
    }
    throw err;
  }
}

test('#583 safety: a copy under a symlinked skill root is left alone', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'demo', { version: '2.0.0', body: 'new' });
  writeSkill(sb.home, 'antigravity', 'demo', { version: '1.0.0', body: 'old' });
  const outside = path.join(sb.root, 'outside', 'skills');
  const outsideCopy = writeSkill(sb.home, null, 'demo', { version: '1.0.0', body: 'outside', base: outside });
  fs.mkdirSync(path.join(sb.home, '.claude'), { recursive: true });
  if (!trySymlink(t, outside, path.join(sb.home, '.claude', 'skills'), IS_WIN ? 'junction' : 'dir')) return;
  const before = snapshotTree(outsideCopy);

  const sk = scanOne(sb.home, 'demo');
  const plan = planSkillDriftResolution(itemFor(sk), sb.opts);
  assert.equal(plan.status, 'planned');
  assert.deepEqual(plan.targets.map((x) => x.scopeId), ['antigravity']);
  const claude = plan.copies.find((c) => c.scopeId === 'claude');
  assert.ok(claude, JSON.stringify(plan.copies));
  assert.equal(claude.trusted, false);
  assert.ok((plan.warnings || []).some((w) => w.startsWith('Left alone:') && w.includes('.claude')), JSON.stringify(plan.warnings));

  const res = await applySkillDriftResolutions([plan], { ...sb.opts, createBackup: mockBackup().fn });
  assert.equal(res.results[0].status, 'applied', res.results[0].error);
  assert.deepEqual(snapshotTree(outsideCopy), before);
  assert.equal(fs.lstatSync(path.join(sb.home, '.claude', 'skills')).isSymbolicLink(), true);
});

test('#583 safety: a workspace copy outside the global skill roots is left alone and cannot be --source', (t) => {
  const sb = sandbox(t);
  const ws = path.join(sb.root, 'ws');
  writeSkill(sb.home, 'agents', 'demo', { version: '2.0.0', body: 'new' });
  writeSkill(sb.home, 'claude', 'demo', { version: '1.0.0', body: 'old' });
  const wsCopy = writeSkill(sb.home, null, 'demo', { version: '3.0.0', body: 'workspace', base: path.join(ws, '.claude', 'skills') });
  const sk = scanOne(sb.home, 'demo', ws);
  assert.ok(sk.copyHashes.some((r) => r.path.startsWith(ws)), 'the scanner saw the workspace copy');
  const plan = planSkillDriftResolution(itemFor(sk), sb.opts);
  assert.equal(plan.status, 'planned');
  assert.equal(plan.canonical.scopeId, 'agents', 'an untrusted copy never wins');
  assert.deepEqual(plan.targets.map((x) => x.scopeId), ['claude']);
  const wsEntry = plan.copies.find((c) => c.scopeId === 'workspace-claude');
  assert.equal(wsEntry.trusted, false);
  assert.match(wsEntry.reason, /outside known skill roots/);

  const bad = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: wsCopy });
  assert.equal(bad.status, 'failed');
  assert.equal(bad.code, 'SOURCE_NOT_FOUND');
  assert.match(bad.error, /outside the trusted skill roots/);
});

test('#583 safety: a copy with an internal symlink is excluded', (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'demo', { version: '2.0.0', body: 'new' });
  writeSkill(sb.home, 'antigravity', 'demo', { version: '1.0.0', body: 'old' });
  const linked = writeSkill(sb.home, 'claude', 'demo', { version: '1.0.0', body: 'with link' });
  const secret = path.join(sb.root, 'elsewhere.txt');
  fs.writeFileSync(secret, 'outside');
  if (!trySymlink(t, secret, path.join(linked, 'ref.txt'), 'file')) return;
  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'demo')), sb.opts);
  assert.equal(plan.status, 'planned');
  assert.deepEqual(plan.targets.map((x) => x.scopeId), ['antigravity']);
  const claude = plan.copies.find((c) => c.scopeId === 'claude');
  assert.equal(claude.trusted, false);
  assert.match(claude.reason, /internal symlink/);
});

test('#583 safety: a target changed after the preview fails and nothing is modified', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'demo', { version: '2.0.0', body: 'new' });
  const target = writeSkill(sb.home, 'claude', 'demo', { version: '1.0.0', body: 'old', files: { 'notes.md': 'a' } });
  for (const strategy of ['link', 'copy']) {
    const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'demo')), { ...sb.opts, strategy });
    assert.equal(plan.status, 'planned');
    fs.writeFileSync(path.join(target, 'notes.md'), `edited after preview (${strategy})`);
    const before = snapshotTree(target);
    const backup = mockBackup();
    const res = await applySkillDriftResolutions([plan], { ...sb.opts, createBackup: backup.fn });
    const r = res.results[0];
    assert.equal(r.status, 'failed');
    assert.equal(res.ok, false);
    assert.match(r.error, /changed since the preview/);
    assert.equal(backup.calls.length, 0, 'no backup when nothing will change');
    assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
    assert.deepEqual(snapshotTree(target), before);
  }
});

test('#583 safety: a canonical changed after the preview fails and nothing is modified', async (t) => {
  const sb = sandbox(t);
  const canon = writeSkill(sb.home, 'agents', 'demo', { version: '2.0.0', body: 'new' });
  const target = writeSkill(sb.home, 'claude', 'demo', { version: '1.0.0', body: 'old' });
  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'demo')), { ...sb.opts, strategy: 'copy' });
  fs.writeFileSync(path.join(canon, 'added-later.md'), 'surprise');
  const before = snapshotTree(target);
  const backup = mockBackup();
  const res = await applySkillDriftResolutions([plan], { ...sb.opts, createBackup: backup.fn });
  assert.equal(res.results[0].status, 'failed');
  assert.match(res.results[0].error, /canonical skill directory changed since the preview/);
  assert.equal(backup.calls.length, 0);
  assert.deepEqual(snapshotTree(target), before);
});

test('#583 safety: a failed backup aborts the apply and no file changes', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'demo', { version: '2.0.0', body: 'new' });
  const target = writeSkill(sb.home, 'claude', 'demo', { version: '1.0.0', body: 'old' });
  const before = snapshotTree(target);
  for (const strategy of ['link', 'copy']) {
    const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'demo')), { ...sb.opts, strategy });
    const backup = mockBackup({ ok: false, error: 'simulated backup failure' });
    const res = await applySkillDriftResolutions([plan], { ...sb.opts, createBackup: backup.fn });
    assert.equal(backup.calls.length, 1);
    assert.equal(res.ok, false);
    assert.equal(res.backupId, null);
    assert.equal(res.results[0].status, 'failed');
    assert.match(res.results[0].error, /Aborted: simulated backup failure/);
    assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
    assert.deepEqual(snapshotTree(target), before);
    assert.deepEqual(stagingLeftovers(path.dirname(target)), []);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. Doctor integration
// ─────────────────────────────────────────────────────────────────────────────

test('#583 doctor: skill-override is a confirm-with-diff fixer that plans and applies through the engine', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'demo', { version: '1.2.0', body: 'new body' });
  const target = writeSkill(sb.home, 'claude', 'demo', { version: '1.1.0', body: 'old body' });
  const item = itemFor(scanOne(sb.home, 'demo'));
  assert.equal(FIX_TIER_BY_KIND['skill-override'], 'confirm-with-diff');
  assert.equal(isItemAutoFixable(item), true);
  assert.equal(isItemAutoFixable({ kind: 'skill-override', skill: { paths: ['/one'] } }), false);

  const plan = await planDoctorFix(item, sb.opts);
  assert.equal(plan.status, 'planned');
  assert.equal(plan.kind, 'skill-override');
  assert.equal(plan.fixTier, 'confirm-with-diff');
  assert.match(plan.diffText, /--- a\/SKILL\.md/);
  assert.match(plan.diffText, /-old body/);
  assert.match(plan.diffText, /\+new body/);
  const preview = plan.previewLines.join('\n');
  assert.ok(preview.includes('~'), preview);
  assert.ok(!preview.includes(sb.home), 'previewLines never show the absolute home path');
  assert.ok(!plan.diffText.includes(sb.home));
  assert.ok(!plan.summary.includes(sb.home));

  const applied = await applyDoctorFix(plan, sb.opts);
  assert.equal(applied.ok, true, applied.error);
  assert.equal(applied.status, 'applied');
  assert.ok(applied.backupId);
  assert.match(applied.message, /backup: /);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
});

test('#583 doctor: planDoctorFix honours skillStrategy copy', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'demo', { version: '1.2.0', body: 'new body' });
  writeSkill(sb.home, 'claude', 'demo', { version: '1.1.0', body: 'old body' });
  const plan = await planDoctorFix(itemFor(scanOne(sb.home, 'demo')), { ...sb.opts, skillStrategy: 'copy' });
  assert.equal(plan.strategy, 'copy');
});

test('#583 doctor: an ambiguous item is skipped without confirmAmbiguous, so a --yes fix never overwrites silently', async (t) => {
  const sb = sandbox(t);
  const { a, c, sk } = twoEqualVersionCopies(sb);
  const before = [snapshotTree(a), snapshotTree(c)];
  const plan = await planDoctorFix(itemFor(sk), sb.opts);
  assert.equal(plan.status, 'skipped');
  assert.equal(plan.needsSource, true);
  const applied = await applyDoctorFix(plan, sb.opts);
  assert.equal(applied.status, 'skipped');
  assert.equal(applied.ok, true);
  assert.match(applied.message, /will not pick a winner silently/);
  assert.deepEqual([snapshotTree(a), snapshotTree(c)], before);

  const confirmed = await planDoctorFix(itemFor(sk), { ...sb.opts, confirmAmbiguous: true });
  assert.equal(confirmed.status, 'planned');
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. Pins
// ─────────────────────────────────────────────────────────────────────────────

function syntheticSkill(name = 'Demo', canonicalVersion = '1.2.0') {
  const base = '/sandbox-home';
  const rec = (scopeDir, scope, version, hash) => ({
    path: `${base}/${scopeDir}/skills/${name.toLowerCase()}/SKILL.md`,
    realPath: `${base}/${scopeDir}/skills/${name.toLowerCase()}/SKILL.md`,
    scope,
    version,
    hash,
    isSymlink: false,
    isDanglingSymlink: false,
  });
  const copyHashes = [
    rec('.agents', 'Universal (~/.agents)', canonicalVersion, 'aaa'),
    rec('.claude', 'Claude (~/.claude)', '1.0.0', 'bbb'),
  ];
  return {
    name,
    scopes: copyHashes.map((c) => c.scope),
    paths: copyHashes.map((c) => c.path),
    copyHashes,
    physicalCopyCount: 2,
    duplicateStatus: 'override',
    isOverride: true,
  };
}

test('#583 pins: covered scopes suppress; an unlisted scope keeps the alert', () => {
  const sk = syntheticSkill();
  assert.deepEqual(evaluateSkillOverridePin(sk, {}), { pinned: false, suppressed: false });
  assert.equal(evaluateSkillOverridePin(sk, { demo: { scopes: ['claude'], canonicalVersion: '1.2.0' } }).suppressed, true);
  assert.equal(evaluateSkillOverridePin(sk, { demo: { scopes: [], canonicalVersion: null } }).suppressed, true, 'empty scopes cover all');
  const notPinned = evaluateSkillOverridePin(sk, { demo: { scopes: ['antigravity'], canonicalVersion: '1.2.0' } });
  assert.equal(notPinned.suppressed, false);
  assert.equal(notPinned.reason, 'scope-not-pinned');
});

test('#583 pins: a minor bump stays suppressed; a major bump re-alerts with pinnedOverride', () => {
  const minor = syntheticSkill('Demo', '1.9.0');
  const pins = { demo: { scopes: ['claude'], canonicalVersion: '1.2.0', pinnedAt: '2026-12-01T00:00:00.000Z' } };
  assert.equal(evaluateSkillOverridePin(minor, pins).suppressed, true);

  const major = syntheticSkill('Demo', '2.0.0');
  const state = evaluateSkillOverridePin(major, pins);
  assert.equal(state.suppressed, false);
  assert.equal(state.reason, 'canonical-major-bump');
  assert.equal(state.pinnedVersion, '1.2.0');
  assert.equal(state.canonicalVersion, '2.0.0');

  const other = { kind: 'auth-perms', key: 'x' };
  const items = [other, { kind: 'skill-override', key: 'skill-override:Demo', detail: 'Original detail.', skill: major }];
  const out = applySkillOverridePins(items, pins);
  assert.equal(out.length, 2);
  assert.equal(out[0], other);
  assert.deepEqual(out[1].pinnedOverride, { pinnedVersion: '1.2.0', canonicalVersion: '2.0.0' });
  assert.match(out[1].detail, /^Pinned override re-opened: the canonical copy moved from 1\.2\.0 to 2\.0\.0 \(major bump\)\. Original detail\.$/);

  const minorOut = applySkillOverridePins([{ kind: 'skill-override', skill: minor }], pins);
  assert.deepEqual(minorOut, []);
  assert.equal(applySkillOverridePins(items, {}), items, 'no pins: same array back');
});

test('#583 pins: prototype-named skills and pin keys are safe', () => {
  const pins = { demo: { scopes: [], canonicalVersion: null } };
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.deepEqual(evaluateSkillOverridePin(syntheticSkill(name), pins), { pinned: false, suppressed: false }, name);
  }
  const protoPins = JSON.parse('{"__proto__": {"scopes": [], "canonicalVersion": null}}');
  assert.equal(evaluateSkillOverridePin(syntheticSkill('__proto__'), protoPins).suppressed, true);
  assert.equal(evaluateSkillOverridePin(syntheticSkill('demo'), protoPins).pinned, false);
  assert.equal({}.scopes, undefined, 'Object.prototype not polluted');
  assert.equal(evaluateSkillOverridePin(syntheticSkill(), { demo: 'not-an-object' }).pinned, false);
  assert.equal(evaluateSkillOverridePin(syntheticSkill(), null).pinned, false);
});

test('#583 pins: buildSkillOverridePin records drifting scopes and the canonical version', () => {
  const built = buildSkillOverridePin(syntheticSkill('Demo', '1.4.0'), { now: new Date('2026-12-11T00:00:00.000Z') });
  assert.deepEqual(built, { name: 'demo', pin: { scopes: ['claude'], canonicalVersion: '1.4.0', pinnedAt: '2026-12-11T00:00:00.000Z' } });
  assert.equal(evaluateSkillOverridePin(syntheticSkill('Demo', '1.4.0'), { [built.name]: built.pin }).suppressed, true);
  assert.equal(buildSkillOverridePin({}), null);
});

test('#583 pins: runDoctorDiagnostics and computeInMemoryDoctorDiagnostics drop a pinned finding', (t) => {
  sandbox(t);
  const eco = { skills: [syntheticSkill()] };
  const pins = { demo: { scopes: ['claude'], canonicalVersion: '1.2.0' } };
  const has = (diag) => diag.items.some((it) => it.kind === 'skill-override');

  assert.equal(has(runDoctorDiagnostics({ harnesses: [], artifacts: [], ecosystem: eco, configFiles: [], pinnedSkillOverrides: {} })), true);
  assert.equal(has(runDoctorDiagnostics({ harnesses: [], artifacts: [], ecosystem: eco, configFiles: [], pinnedSkillOverrides: pins })), false);
  assert.equal(has(computeInMemoryDoctorDiagnostics({ ecosystem: eco, pinnedSkillOverrides: {} })), true);
  assert.equal(has(computeInMemoryDoctorDiagnostics({ ecosystem: eco, pinnedSkillOverrides: pins })), false);

  const bumped = { skills: [syntheticSkill('Demo', '2.0.0')] };
  const reopened = computeInMemoryDoctorDiagnostics({ ecosystem: bumped, pinnedSkillOverrides: pins }).items.find((it) => it.kind === 'skill-override');
  assert.ok(reopened?.pinnedOverride, 'a major bump re-opens the finding');
});

test('#583 pins: diagnostics default to pinnedSkillOverrides from the config file', (t) => {
  const sb = sandbox(t);
  fs.writeFileSync(
    path.join(sb.configDir, 'config.json'),
    JSON.stringify({ pinnedSkillOverrides: { demo: { scopes: ['claude'], canonicalVersion: '1.2.0', pinnedAt: '2026-12-01T00:00:00.000Z' } } })
  );
  const eco = { skills: [syntheticSkill()] };
  const diag = computeInMemoryDoctorDiagnostics({ ecosystem: eco });
  assert.equal(diag.items.some((it) => it.kind === 'skill-override'), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 10. Secret redaction
// ─────────────────────────────────────────────────────────────────────────────

test('#583 redaction: a token in SKILL.md never reaches the plan diff or preview', (t) => {
  const sb = sandbox(t);
  assert.match(FAKE_TOKEN, /^ghp_[A-Za-z0-9]{36}$/);
  writeSkill(sb.home, 'agents', 'demo', { version: '1.2.0', body: `export GITHUB_TOKEN=${FAKE_TOKEN}` });
  writeSkill(sb.home, 'claude', 'demo', { version: '1.1.0', body: `use ${FAKE_TOKEN.slice(0, 4)}${FAKE_TOKEN.slice(4).split('').reverse().join('')} here` });
  for (const strategy of ['link', 'copy']) {
    const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'demo')), { ...sb.opts, strategy });
    assert.equal(plan.status, 'planned');
    const all = JSON.stringify({ d: plan.diffText, l: plan.diffLines, p: plan.previewLines, s: plan.summary });
    assert.ok(!all.includes(FAKE_TOKEN), 'token leaked into the plan');
    assert.ok(!plan.diffText.includes(FAKE_TOKEN.slice(4)), 'token body leaked into the diff');
    assert.match(plan.diffText, /REDACTED/);
  }
});

test('#583 safety: a stale copy with a unique binary file is refused at apply, and .git content is refused at plan and apply', async (t) => {
  const sb = sandbox(t);
  const binary = Buffer.from([0, 1, 2, 3, 255, 0, 7, 0, 9]);
  writeSkill(sb.home, 'agents', 'bin-demo', { version: '2.0.0', body: 'new' });
  const stale = writeSkill(sb.home, 'claude', 'bin-demo', { version: '1.0.0', body: 'old', files: { 'unique.bin': { content: binary } } });
  for (const strategy of ['link', 'copy']) {
    const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'bin-demo')), { ...sb.opts, strategy });
    assert.equal(plan.status, 'planned', `bin-demo/${strategy}`);
    const res = await applySkillDriftResolutions([plan], sb.opts);
    assert.equal(res.results[0].status, 'failed', `bin-demo/${strategy}`);
    assert.ok(res.results[0].error.includes('holds unique.bin'), res.results[0].error);
    assert.ok(!res.results[0].error.includes(sb.home), 'error is home-redacted');
    assert.equal(fs.lstatSync(stale).isSymbolicLink(), false, 'stale copy left in place');
    assert.ok(fs.existsSync(path.join(stale, 'unique.bin')), 'unique.bin still on disk');
  }

  writeSkill(sb.home, 'agents', 'git-demo', { version: '2.0.0', body: 'new' });
  const staleGit = writeSkill(sb.home, 'claude', 'git-demo', { version: '1.0.0', body: 'old', files: { '.git/refs/heads/main': 'deadbeef\n' } });
  for (const strategy of ['link', 'copy']) {
    const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'git-demo')), { ...sb.opts, strategy });
    assert.equal(plan.status, 'skipped', `git-demo/${strategy}`);
    assert.equal(plan.gitProtected, true, `git-demo/${strategy}`);
    assert.match(plan.reason, /\.git repository/i);
    assert.ok(!plan.reason.includes(sb.home), 'reason is home-redacted');
    assert.equal(fs.lstatSync(staleGit).isSymbolicLink(), false, 'git copy left in place');
    assert.ok(fs.existsSync(path.join(staleGit, '.git', 'refs', 'heads', 'main')), '.git still on disk');
  }
});

test('#583 safety: the same binary file in the canonical copy does not block the swap', async (t) => {
  const sb = sandbox(t);
  const binary = Buffer.from([0, 1, 2, 3, 255, 0, 7, 0, 9]);
  writeSkill(sb.home, 'agents', 'demo', { version: '2.0.0', body: 'new', files: { 'shared.bin': { content: binary } } });
  const stale = writeSkill(sb.home, 'claude', 'demo', { version: '1.0.0', body: 'old', files: { 'shared.bin': { content: binary } } });
  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'demo')), { ...sb.opts, strategy: 'copy' });
  const res = await applySkillDriftResolutions([plan], sb.opts);
  assert.equal(res.results[0].status, 'applied', res.results[0].error);
  assert.match(fs.readFileSync(path.join(stale, 'SKILL.md'), 'utf8'), /new/);
});

test('#583 privacy: reasons for copies left alone carry no absolute home path', (t) => {
  const sb = sandbox(t);
  const ws = path.join(sb.home, 'src', 'proj');
  writeSkill(sb.home, 'agents', 'demo', { version: '2.0.0', body: 'new' });
  writeSkill(sb.home, 'claude', 'demo', { version: '1.0.0', body: 'old' });
  const wsCopy = writeSkill(sb.home, null, 'demo', { version: '3.0.0', body: 'ws', base: path.join(ws, '.claude', 'skills') });
  const sk = scanOne(sb.home, 'demo', ws);
  const plan = planSkillDriftResolution(itemFor(sk), sb.opts);
  const text = JSON.stringify({ copies: plan.copies, warnings: plan.warnings, preview: plan.previewLines });
  assert.ok(!text.includes(sb.home), text);
  const bad = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: wsCopy });
  assert.equal(bad.code, 'SOURCE_NOT_FOUND');
  assert.ok(!bad.error.includes(sb.home), bad.error);
});

test('#583 pins: a pin hides the finding whichever unpinned copy a ranking would pick', () => {
  // No versions and no lock: the planner may pick claude (newer mtime), the record ranking agents.
  const sk = {
    name: 'demo',
    copyHashes: [
      { path: '/h/.agents/skills/demo/SKILL.md', scope: 'Universal (~/.agents)', hash: 'a' },
      { path: '/h/.claude/skills/demo/SKILL.md', scope: 'Claude (~/.claude)', hash: 'b' },
      { path: '/h/.gemini/antigravity/skills/demo/SKILL.md', scope: 'Antigravity', hash: 'c' },
    ],
  };
  assert.equal(evaluateSkillOverridePin(sk, { demo: { scopes: ['claude', 'antigravity'], canonicalVersion: null } }).suppressed, true);
  assert.equal(evaluateSkillOverridePin(sk, { demo: { scopes: ['agents', 'antigravity'], canonicalVersion: null } }).suppressed, true);
  assert.equal(evaluateSkillOverridePin(sk, { demo: { scopes: ['antigravity'], canonicalVersion: null } }).reason, 'scope-not-pinned');
});

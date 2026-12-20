import test, { describe } from 'node:test';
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
import {
  snapshotSkillVersions,
  findUpdatedSkillNames,
  findSkillUpdateDrift,
  formatSkillUpdateHint,
  autoSyncSkillDrift,
  runPostSkillUpdateCheck,
} from '../../src/skill-update-drift.js';
import { captureSkillSnapshot, reportPostSkillUpdate } from '../../src/cli/skill-update-hints.js';
import { createSkillUpdateWatcher } from '../../src/tui/skill-update-drift.js';
import { runInstallWithPrerequisiteCheck } from '../../src/cli/packages.js';
import { DEFAULT_CONFIG, normalizeConfig, CONFIG_KEY_REGISTRY } from '../../src/config.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

describe('skill-drift-583', () => {
// Skill version-drift engine (#583): winner inference, link/copy strategies, the shared
// pre-mutation backup, guardrails, safety checks, Doctor wiring, pins and redaction.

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
});

describe('skill-update-drift-584', () => {
// Post-update skill drift (#584): snapshot diffing, drift detection, hint text, opt-in
// auto-sync through the #583 resolver, CLI and TUI wiring, and the autoSyncSkills config key.

const IS_WIN = process.platform === 'win32';
const ANSI_RE = /\x1b\[[0-9;]*m/g; // eslint-disable-line no-control-regex

// ─────────────────────────────────────────────────────────────────────────────
// Synthetic scanned skills (shape of scanSkills() output: copyHashes records)
// ─────────────────────────────────────────────────────────────────────────────

const SCOPES = {
  agents: { label: 'Universal (~/.agents)', dir: '.agents' },
  claude: { label: 'Claude (~/.claude)', dir: '.claude' },
  antigravity: { label: 'Antigravity', dir: '.gemini/antigravity' },
  hermes: { label: 'Hermes', dir: '.hermes' },
};

/** copies: [{ scope, version, hash, isSymlink }] */
function mkSkill(name, copies, duplicateStatus = 'override') {
  return {
    name,
    duplicateStatus,
    copyHashes: copies.map(({ scope, version = null, hash = null, isSymlink = false }) => ({
      path: `/h/${SCOPES[scope].dir}/skills/${name}/SKILL.md`,
      scope: SCOPES[scope].label,
      version,
      hash,
      commit: null,
      updatedAt: null,
      isSymlink,
    })),
  };
}

const PDF_BEFORE = mkSkill(
  'pdf',
  [
    { scope: 'agents', version: '1.0.0', hash: 'a1' },
    { scope: 'claude', version: '1.0.0', hash: 'a1' },
  ],
  'identical'
);
const PDF_AFTER = mkSkill('pdf', [
  { scope: 'agents', version: '1.2.0', hash: 'b2' },
  { scope: 'claude', version: '1.0.0', hash: 'a1' },
]);
const PDF_HINT = 'pdf updated to v1.2.0 — claude still on v1.0.0; run hm skills sync pdf';

function safePlan(name) {
  return { status: 'planned', needsConfirmation: false, skillName: name, targets: [{ scopeId: 'claude', olderVersion: true }] };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Snapshot diffing
// ─────────────────────────────────────────────────────────────────────────────

test('#584 findUpdatedSkillNames: new skill, version bump and content change are reported; unchanged is not', () => {
  const before = snapshotSkillVersions([
    mkSkill('bump', [{ scope: 'agents', version: '1.0.0', hash: 'h1' }], 'none'),
    mkSkill('edit', [{ scope: 'agents', version: '1.0.0', hash: 'h1' }], 'none'),
    mkSkill('same', [{ scope: 'agents', version: '1.0.0', hash: 'h1' }], 'none'),
  ]);
  assert.ok(before instanceof Map);
  assert.deepEqual(before.get('bump'), { version: '1.0.0', hash: 'h1' });
  const after = [
    mkSkill('Bump', [{ scope: 'agents', version: '1.1.0', hash: 'h1' }], 'none'),
    mkSkill('edit', [{ scope: 'agents', version: '1.0.0', hash: 'h2' }], 'none'),
    mkSkill('same', [{ scope: 'agents', version: '1.0.0', hash: 'h1' }], 'none'),
    mkSkill('fresh', [{ scope: 'claude', version: '0.1.0', hash: 'h9' }], 'none'),
  ];
  assert.deepEqual(findUpdatedSkillNames(before, after).sort(), ['bump', 'edit', 'fresh']);
  assert.deepEqual(findUpdatedSkillNames(null, after), []);
  assert.deepEqual(findUpdatedSkillNames({ bump: {} }, after), []);
  assert.deepEqual(findUpdatedSkillNames(undefined, after), []);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Drift detection
// ─────────────────────────────────────────────────────────────────────────────

test('#584 findSkillUpdateDrift: override only, names filter, pins, symlinks and identical copies', () => {
  const identical = mkSkill('same', [{ scope: 'agents', version: '1.0.0', hash: 'x' }], 'identical');
  const linked = mkSkill('linked', [
    { scope: 'agents', version: '2.0.0', hash: 'n' },
    { scope: 'claude', version: '1.0.0', hash: 'o', isSymlink: true },
  ]);
  const sameHash = mkSkill('samehash', [
    { scope: 'agents', version: '2.0.0', hash: 'n' },
    { scope: 'claude', version: '2.0.0', hash: 'n' },
  ]);
  const skills = [PDF_AFTER, identical, linked, sameHash];

  const all = findSkillUpdateDrift(skills, null, {});
  assert.deepEqual(all.map((d) => d.name), ['pdf']);
  assert.deepEqual(all[0].canonical, { scopeId: 'agents', version: '1.2.0' });
  assert.deepEqual(all[0].stale, [{ scopeId: 'claude', version: '1.0.0' }]);
  assert.equal(all[0].skill, PDF_AFTER);

  assert.deepEqual(findSkillUpdateDrift(skills, ['PDF '], {}).map((d) => d.name), ['pdf'], 'case-insensitive filter');
  assert.deepEqual(findSkillUpdateDrift(skills, ['docx'], {}), []);
  assert.deepEqual(findSkillUpdateDrift(skills, [], {}), [], 'empty names array means none');

  const pins = { pdf: { scopes: [], canonicalVersion: '1.0.0' } };
  assert.deepEqual(findSkillUpdateDrift(skills, null, pins), [], 'same-major pin suppresses');
  const bumped = mkSkill('pdf', [
    { scope: 'agents', version: '2.0.0', hash: 'c3' },
    { scope: 'claude', version: '1.0.0', hash: 'a1' },
  ]);
  assert.equal(findSkillUpdateDrift([bumped], null, pins).length, 1, 'major bump past the pin re-opens drift');
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Hint text
// ─────────────────────────────────────────────────────────────────────────────

test('#584 formatSkillUpdateHint: exact text, version grouping, unversioned wording, unsafe names, control chars', () => {
  assert.equal(formatSkillUpdateHint(findSkillUpdateDrift([PDF_AFTER], null, {})[0]), PDF_HINT);

  assert.equal(
    formatSkillUpdateHint({
      name: 'pdf',
      canonical: { version: 'v1.2.0' },
      stale: [
        { scopeId: 'claude', version: '1.0.0' },
        { scopeId: 'hermes', version: '0.9.0' },
        { scopeId: 'antigravity', version: '1.0.0' },
      ],
    }),
    'pdf updated to v1.2.0 — claude, antigravity still on v1.0.0; hermes still on v0.9.0; run hm skills sync pdf'
  );

  assert.equal(
    formatSkillUpdateHint({ name: 'pdf', canonical: { version: '1.2.0' }, stale: [{ scopeId: 'claude', version: null }] }),
    'pdf updated to v1.2.0 — claude still on an unversioned copy; run hm skills sync pdf'
  );
  assert.equal(
    formatSkillUpdateHint({ name: 'pdf', canonical: { version: null }, stale: [{ scopeId: 'claude', version: '1.0.0' }] }),
    'pdf updated — claude still on v1.0.0; run hm skills sync pdf'
  );

  for (const bad of ['my skill', 'pdf;rm']) {
    const hint = formatSkillUpdateHint({ name: bad, canonical: { version: '1.0.0' }, stale: [{ scopeId: 'claude', version: '0.1.0' }] });
    assert.ok(hint.startsWith(`${bad} updated`), hint);
    assert.ok(hint.endsWith('run hm skills sync <name>'), hint);
  }

  const ctrl = formatSkillUpdateHint({
    name: 'pd\u001b[31mf\u0007',
    canonical: { version: '1.0.0' },
    stale: [{ scopeId: 'cla\nude', version: '0.1.0' }],
  });
  // eslint-disable-next-line no-control-regex
  assert.doesNotMatch(ctrl, /[\u0000-\u001f\u007f-\u009f]/);
  // #690: the whole escape sequence goes, not just its ESC byte.
  assert.equal(ctrl, 'pdf updated to v1.0.0 — claude still on v0.1.0; run hm skills sync <name>');
  // Unicode line and paragraph separators would split the hint across lines.
  const sep = formatSkillUpdateHint({ name: 'p df ', canonical: { version: '1.0.0' }, stale: [{ scopeId: 'claude', version: '0.1.0' }] });
  assert.equal(sep, 'pdf updated to v1.0.0 — claude still on v0.1.0; run hm skills sync <name>');
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. autoSyncSkillDrift with injected plan/apply
// ─────────────────────────────────────────────────────────────────────────────

test('#584 autoSyncSkillDrift: applies only safe plans, refuses the rest, maps apply results', async () => {
  const plans = {
    older: safePlan('older'),
    identical: { status: 'planned', needsConfirmation: false, targets: [{ identical: true }] },
    needsSource: { status: 'skipped', needsSource: true, targets: [{ olderVersion: true }] },
    confirm: { status: 'planned', needsConfirmation: true, targets: [{ olderVersion: true }] },
    equal: { status: 'planned', needsConfirmation: false, targets: [{ olderVersion: false }] },
    newer: { status: 'planned', needsConfirmation: false, targets: [{ olderVersion: true, newerVersion: true }] },
    noTargets: { status: 'planned', needsConfirmation: false, targets: [] },
    noop: { status: 'noop' },
    broken: { status: 'failed', error: 'boom' },
  };
  const planCalls = [];
  const applyCalls = [];
  const deps = {
    plan: (item, opts) => {
      planCalls.push([item, opts]);
      return plans[item.skill.id];
    },
    apply: async (ps, opts) => {
      applyCalls.push([ps, opts]);
      return {
        backupId: 'bk-1',
        results: [
          { skillName: 'older', status: 'applied', backupId: 'bk-1' },
          { skillName: 'identical', status: 'failed', error: 'disk full' },
        ],
      };
    },
  };
  const entries = Object.keys(plans).map((id) => ({ name: id, skill: { id } }));
  const res = await autoSyncSkillDrift(entries, deps);

  assert.equal(planCalls.length, entries.length);
  assert.deepEqual(planCalls[0], [{ kind: 'skill-override', key: 'skill-override:older', skill: { id: 'older' } }, { strategy: 'link' }]);
  assert.equal(applyCalls.length, 1);
  assert.deepEqual(applyCalls[0][0], [plans.older, plans.identical]);
  assert.deepEqual(applyCalls[0][1], { action: 'auto-sync-skills' });
  assert.equal(res.backupId, 'bk-1');
  assert.deepEqual(res.synced, [{ name: 'older', backupId: 'bk-1' }]);
  assert.deepEqual(res.failed, [
    { name: 'broken', error: 'boom' },
    { name: 'identical', error: 'disk full' },
  ]);
  assert.deepEqual(res.refused.map((r) => r.name), ['needsSource', 'confirm', 'equal', 'newer', 'noTargets', 'noop']);
  assert.equal(res.refused.find((r) => r.name === 'noop').reason, 'Already in sync');
  assert.match(res.refused[0].reason, /hm skills sync/);
});

test('#584 autoSyncSkillDrift: never calls apply when no plan is eligible', async () => {
  let applied = 0;
  const res = await autoSyncSkillDrift(
    [
      { name: 'a', skill: {} },
      { name: 'b', skill: {} },
    ],
    {
      plan: (item) => (item.key.endsWith(':a') ? { status: 'skipped', needsSource: true } : { status: 'planned', needsConfirmation: false, targets: [{}] }),
      apply: async () => {
        applied += 1;
        return { results: [] };
      },
    }
  );
  assert.equal(applied, 0);
  assert.deepEqual(res, {
    backupId: null,
    synced: [],
    refused: [
      { name: 'a', reason: 'A copy is equal, unversioned or newer than the canonical copy; review it with hm skills sync' },
      { name: 'b', reason: 'A copy is equal, unversioned or newer than the canonical copy; review it with hm skills sync' },
    ],
    failed: [],
  });
  assert.deepEqual(await autoSyncSkillDrift(null, { plan: () => null, apply: async () => assert.fail('apply') }), { backupId: null, synced: [], refused: [], failed: [] });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. runPostSkillUpdateCheck
// ─────────────────────────────────────────────────────────────────────────────

const DOCX_AFTER = mkSkill('docx', [
  { scope: 'agents', version: '3.0.0', hash: 'd2' },
  { scope: 'claude', version: '3.0.0', hash: 'd1' },
]);

function trackingDeps() {
  const calls = { plan: 0, apply: 0 };
  return {
    calls,
    deps: {
      plan: (item) => {
        calls.plan += 1;
        return item.skill.name === 'pdf' ? safePlan('pdf') : { status: 'skipped', needsSource: true };
      },
      apply: async (ps) => {
        calls.apply += 1;
        return { backupId: 'bk-9', results: ps.map((p) => ({ skillName: p.skillName, status: 'applied', backupId: 'bk-9' })) };
      },
    },
  };
}

test('#584 runPostSkillUpdateCheck: autoSyncSkills off hints every drifted skill and never plans', async () => {
  const { calls, deps } = trackingDeps();
  const res = await runPostSkillUpdateCheck({ skills: [PDF_AFTER, DOCX_AFTER], names: null, config: { autoSyncSkills: false }, deps });
  assert.deepEqual(calls, { plan: 0, apply: 0 });
  assert.equal(res.autoSync, null);
  assert.equal(res.hints.length, 2);
  assert.equal(res.hints[0], PDF_HINT);
  assert.match(res.hints[1], /^docx updated to v3\.0\.0 — claude still on v3\.0\.0; run hm skills sync docx$/);
  for (const d of res.drift) assert.equal('skill' in d, false);
  // A truthy non-boolean does not turn auto-sync on.
  await runPostSkillUpdateCheck({ skills: [PDF_AFTER], names: null, config: { autoSyncSkills: 'true' }, deps });
  assert.deepEqual(calls, { plan: 0, apply: 0 });
});

test('#584 runPostSkillUpdateCheck: autoSyncSkills on drops the hint for synced skills and keeps it for refused ones', async () => {
  const { calls, deps } = trackingDeps();
  const res = await runPostSkillUpdateCheck({ skills: [PDF_AFTER, DOCX_AFTER], names: ['pdf', 'docx'], config: { autoSyncSkills: true }, deps });
  assert.deepEqual(calls, { plan: 2, apply: 1 });
  assert.deepEqual(res.autoSync.synced, [{ name: 'pdf', backupId: 'bk-9' }]);
  assert.deepEqual(res.autoSync.refused.map((r) => r.name), ['docx']);
  assert.equal(res.hints.length, 1);
  assert.match(res.hints[0], /^docx updated/);
  assert.equal(res.drift.length, 2);
  for (const d of res.drift) assert.equal('skill' in d, false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Real-disk auto-sync through the #583 resolver
// ─────────────────────────────────────────────────────────────────────────────

const ENV_KEYS = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'HM_CONFIG_DIR', 'HM_BACKUP_DIR', 'NO_COLOR'];

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-584-sync-')));
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'cfg');
  const backupDir = path.join(root, 'backups');
  const localAppData = path.join(home, 'AppData', 'Local');
  for (const d of [home, configDir, backupDir, localAppData]) fs.mkdirSync(d, { recursive: true });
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
    HM_BACKUP_DIR: backupDir,
    NO_COLOR: '1',
  });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmTemp(root);
  });
  return { root, home, backupDir };
}

function writeSkill(home, scopeDir, name, { version = null, body = 'body' } = {}) {
  const dir = path.join(home, ...scopeDir, 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  const fm = ['---', `name: ${name}`, 'description: demo skill', ...(version ? [`version: ${version}`] : []), '---'];
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `${fm.join('\n')}\n${body}\n`);
  return dir;
}

function driftFor(home, name) {
  const skills = scanSkills({ home, cwd: home });
  const drift = findSkillUpdateDrift(skills, [name], {});
  assert.equal(drift.length, 1, `expected drift for ${name}`);
  return drift;
}

test('#584 auto-sync on disk: a strictly older claude copy is relinked behind a backup', async (t) => {
  const sb = sandbox(t);
  const canonDir = writeSkill(sb.home, ['.agents'], 'demo', { version: '1.2.0', body: 'new body' });
  const target = writeSkill(sb.home, ['.claude'], 'demo', { version: '1.0.0', body: 'old body' });
  const res = await autoSyncSkillDrift(driftFor(sb.home, 'demo'));
  if (res.failed.some((f) => /EPERM/.test(String(f.error)))) {
    t.skip('symlink creation not permitted on this host');
    return;
  }
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.refused, []);
  assert.equal(res.synced.length, 1);
  assert.equal(res.synced[0].name, 'demo');
  assert.ok(res.backupId, 'a backup id is reported');
  assert.equal(res.synced[0].backupId, res.backupId);
  assert.equal(fs.realpathSync.native(target), fs.realpathSync.native(canonDir));
  if (!IS_WIN) assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
  assert.match(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), /new body/);
  assert.ok(fs.readdirSync(sb.backupDir).length > 0, 'the backup lands in HM_BACKUP_DIR');
});

test('#584 auto-sync on disk: an equal-version local edit is refused and left unchanged', async (t) => {
  const sb = sandbox(t);
  const canonDir = writeSkill(sb.home, ['.agents'], 'demo', { version: '1.2.0', body: 'upstream body' });
  const target = writeSkill(sb.home, ['.claude'], 'demo', { version: '1.2.0', body: 'local edit' });
  const before = [canonDir, target].map((d) => fs.readFileSync(path.join(d, 'SKILL.md'), 'utf8'));
  const res = await autoSyncSkillDrift(driftFor(sb.home, 'demo'));
  assert.deepEqual(res.synced, []);
  assert.deepEqual(res.failed, []);
  assert.deepEqual(res.refused.map((r) => r.name), ['demo']);
  assert.equal(res.backupId, null);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
  assert.deepEqual([canonDir, target].map((d) => fs.readFileSync(path.join(d, 'SKILL.md'), 'utf8')), before);
});

test('#584 auto-sync on disk: an unversioned claude copy is refused and left unchanged', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, ['.agents'], 'demo', { version: '1.2.0', body: 'upstream body' });
  const target = writeSkill(sb.home, ['.claude'], 'demo', { body: 'unversioned local body' });
  const before = fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8');
  const drift = driftFor(sb.home, 'demo');
  assert.deepEqual(drift[0].stale, [{ scopeId: 'claude', version: null }]);
  const res = await autoSyncSkillDrift(drift);
  assert.deepEqual(res.synced, []);
  assert.deepEqual(res.refused.map((r) => r.name), ['demo']);
  assert.equal(res.backupId, null);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), before);
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. CLI helpers
// ─────────────────────────────────────────────────────────────────────────────

test('#584 captureSkillSnapshot: null for non-skill targets, a Map for skills, null when the scan throws', async () => {
  let scans = 0;
  const scan = () => {
    scans += 1;
    return [PDF_BEFORE];
  };
  assert.equal(await captureSkillSnapshot({ discoverKind: 'mcp' }, { scanSkills: scan }), null);
  assert.equal(await captureSkillSnapshot(null, { scanSkills: scan }), null);
  assert.equal(scans, 0);
  const snap = await captureSkillSnapshot({ discoverKind: 'skill' }, { scanSkills: scan });
  assert.ok(snap instanceof Map);
  assert.deepEqual(snap.get('pdf'), { version: '1.0.0', hash: 'a1' });
  const failing = () => {
    throw new Error('scan failed');
  };
  assert.equal(await captureSkillSnapshot({ discoverKind: 'skill' }, { scanSkills: failing }), null);
});

test('#584 reportPostSkillUpdate: Hint to stdout, stderr when quiet, silent with --json, null when the scan throws', async (t) => {
  const before = snapshotSkillVersions([PDF_BEFORE]);
  const opts = { scanSkills: () => [PDF_AFTER], loadConfig: () => ({ autoSyncSkills: false }) };
  const log = t.mock.method(console, 'log', () => {});
  const err = t.mock.method(console, 'error', () => {});
  const lines = (m) => m.mock.calls.map((c) => String(c.arguments[0]).replace(ANSI_RE, ''));

  const r1 = await reportPostSkillUpdate(before, opts);
  assert.deepEqual(r1.hints, [PDF_HINT]);
  assert.deepEqual(lines(log), [`Hint: ${PDF_HINT}`]);
  assert.deepEqual(lines(err), []);

  log.mock.resetCalls();
  await reportPostSkillUpdate(before, { ...opts, quiet: true });
  assert.deepEqual(lines(log), []);
  assert.deepEqual(lines(err), [`Hint: ${PDF_HINT}`]);

  err.mock.resetCalls();
  const r3 = await reportPostSkillUpdate(before, { ...opts, isJson: true });
  assert.deepEqual(r3.hints, [PDF_HINT]);
  assert.deepEqual(lines(log), []);
  assert.deepEqual(lines(err), []);

  assert.deepEqual(await reportPostSkillUpdate(before, { ...opts, scanSkills: () => [PDF_BEFORE] }), { hints: [], drift: [], autoSync: null });
  assert.equal(await reportPostSkillUpdate(null, opts), null);

  const throwing = () => {
    throw new Error('scan failed');
  };
  assert.equal(await reportPostSkillUpdate(before, { ...opts, scanSkills: throwing, isJson: true }), null);
  assert.deepEqual(lines(err), [], 'json mode stays silent on failure');
  assert.equal(await reportPostSkillUpdate(before, { ...opts, scanSkills: throwing }), null);
  assert.deepEqual(lines(err), ['Skill drift check skipped: scan failed']);
  assert.deepEqual(lines(log), []);
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. TUI watcher
// ─────────────────────────────────────────────────────────────────────────────

function watcherCore(config, deps) {
  const notices = [];
  const refreshes = [];
  const core = {
    state: { config },
    setNotice: (level, text) => notices.push([level, text]),
    refreshAfterMutation: async (target) => {
      refreshes.push(target);
    },
    deps,
  };
  return { core, notices, refreshes };
}

test('#584 TUI watcher: the first scan only records a baseline, even with drifted skills', async () => {
  const { core, notices } = watcherCore({ autoSyncSkills: true }, { plan: () => assert.fail('no plan on first load') });
  const w = createSkillUpdateWatcher(core);
  // The TUI starts with `ecosystem.skills: []`; the first real scan must not count every skill as new.
  assert.equal(w.onEcosystemRefreshed({ skills: [PDF_AFTER] }), null);
  assert.equal(w.onEcosystemRefreshed({ skills: [PDF_AFTER] }), null, 'an unchanged rescan is a no-op');
  assert.equal(w.onEcosystemRefreshed(null), null);
  assert.deepEqual(notices, []);
});

test('#584 TUI watcher: a later scan with an updated skill raises a warn notice', async () => {
  const { core, notices, refreshes } = watcherCore({ autoSyncSkills: false });
  const w = createSkillUpdateWatcher(core);
  w.onEcosystemRefreshed({ skills: [PDF_BEFORE] });
  const p = w.onEcosystemRefreshed({ skills: [PDF_AFTER] });
  assert.ok(p && typeof p.then === 'function');
  const report = await p;
  assert.deepEqual(report.hints, [PDF_HINT]);
  assert.deepEqual(notices, [['warn', PDF_HINT]]);
  assert.deepEqual(refreshes, []);
});

test('#584 TUI watcher: autoSyncSkills on raises an ok notice, refreshes the ecosystem bucket, and logs activity', async () => {
  const { deps } = trackingDeps();
  const activity = [];
  const { core, notices, refreshes } = watcherCore({ autoSyncSkills: true }, { ...deps, recordActivity: (e) => activity.push(e) });
  const w = createSkillUpdateWatcher(core);
  w.onEcosystemRefreshed({ skills: [PDF_BEFORE] });
  await w.onEcosystemRefreshed({ skills: [PDF_AFTER] });
  assert.deepEqual(notices, [['ok', 'Auto-synced pdf to the updated skill (backup: bk-9)']]);
  assert.deepEqual(refreshes, [{ kind: 'bucket', bucket: 'ecosystem', name: 'Ecosystem' }]);
  assert.equal(activity.length, 1);
  assert.equal(activity[0].action, 'repair');
  assert.equal(activity[0].source, 'tui');
  assert.equal(activity[0].outcome, 'ok');
  assert.deepEqual(activity[0].targets, ['pdf']);
});

test('#584 TUI watcher: a scan that lands while a check runs is re-checked afterwards', async () => {
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const planned = [];
  const deps = {
    plan: (item) => {
      planned.push(item.skill.name);
      return safePlan(item.skill.name);
    },
    apply: async (ps) => {
      await gate;
      return { backupId: 'bk-2', results: ps.map((p) => ({ skillName: p.skillName, status: 'applied' })) };
    },
    recordActivity: () => {},
  };
  const { core, notices } = watcherCore({ autoSyncSkills: true }, deps);
  const w = createSkillUpdateWatcher(core);
  w.onEcosystemRefreshed({ skills: [PDF_BEFORE] });
  const first = w.onEcosystemRefreshed({ skills: [PDF_AFTER] });
  assert.ok(first);
  // A second skill update lands mid-check: deferred, not dropped.
  const later = { skills: [PDF_AFTER, { ...PDF_AFTER, name: 'docx' }] };
  core.state.ecosystem = later;
  assert.equal(w.onEcosystemRefreshed(later), null);
  release();
  await first;
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(planned, ['pdf', 'docx']);
  assert.equal(notices.filter(([l]) => l === 'ok').length, 2);
});

test('#584 TUI watcher: failures, hints and syncs share one notice, the worst level wins, and text is cleaned', async () => {
  const evil = 'x\u001b[31mred';
  const deps = {
    plan: (item) => (item.skill.name === 'docx' ? { status: 'skipped', needsSource: true } : safePlan(item.skill.name)),
    apply: async (ps) => ({
      backupId: 'bk-3',
      results: ps.map((p) =>
        p.skillName === 'pdf'
          ? { skillName: 'pdf', status: 'applied', backupId: 'bk-3' }
          : { status: 'failed', error: `disk \u001b[2Jfull` }
      ),
    }),
    recordActivity: () => {},
  };
  const { core, notices } = watcherCore({ autoSyncSkills: true }, deps);
  const w = createSkillUpdateWatcher(core);
  w.onEcosystemRefreshed({ skills: [] });
  const evilSkill = { ...PDF_AFTER, name: evil };
  await w.onEcosystemRefreshed({ skills: [PDF_AFTER, DOCX_AFTER, evilSkill] });
  assert.equal(notices.length, 1, JSON.stringify(notices));
  const [level, text] = notices[0];
  assert.equal(level, 'error', 'a failure outranks hints and syncs');
  assert.equal(/[\u0000-\u001f]/.test(text), false, `no control characters: ${JSON.stringify(text)}`);
  // The failed result had no skillName: the plan's name is used instead.
  assert.match(text, /^Skill auto-sync failed for xred: disk full; /);
  assert.match(text, /docx updated to /);
  assert.match(text, /Auto-synced pdf to the updated skill \(backup: bk-3\)$/);
});

async function runSkillInstall({ json, scans, installOk = true, scanThrows = false }) {
  const target = {
    id: 'skill-demo',
    name: 'Demo skill',
    discoverKind: 'skill',
    defaultInstall: { label: 'node -e 0', cmd: 'node', args: ['-e', '0'] },
  };
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exitCode;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  let scanCount = 0;
  try {
    await runInstallWithPrerequisiteCheck(
      target,
      { flags: new Set(json ? ['--json'] : []), jsonMode: json, noInput: true, signal: null },
      {
        detectMissingInstallPrerequisite: () => null,
        resolveInstalledPrerequisiteTarget: () => null,
        installDiscoverHarness: async () => ({ ok: installOk, code: installOk ? 0 : 1 }),
        skillDrift: {
          scanSkills: () => {
            if (scanThrows && scanCount > 0) throw new Error('scan exploded');
            return scans[Math.min(scanCount++, scans.length - 1)];
          },
          loadConfig: () => ({ autoSyncSkills: false, pinnedSkillOverrides: {} }),
        },
      }
    );
    return { out, err, exitCode: process.exitCode };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = origExit;
  }
}

test('#584 CLI install: a skill install reports newly drifted copies in text and --json', async () => {
  const text = await runSkillInstall({ json: false, scans: [[PDF_BEFORE], [PDF_AFTER]] });
  assert.equal(text.exitCode, 0);
  // eslint-disable-next-line no-control-regex
  const plain = text.out.map((l) => l.replace(/\u001b\[[0-9;]*m/g, ''));
  assert.ok(plain.some((l) => l === `Hint: ${PDF_HINT}`), plain.join('\n'));

  const json = await runSkillInstall({ json: true, scans: [[PDF_BEFORE], [PDF_AFTER]] });
  const payload = JSON.parse(json.out.join('\n'));
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.skillDrift.hints, [PDF_HINT]);
  assert.equal(payload.skillDrift.autoSync, null);
  assert.equal(payload.skillDrift.drift[0].name, 'pdf');
});

test('#584 CLI install: a failed drift check or a failed install never adds drift output', async () => {
  const broken = await runSkillInstall({ json: true, scans: [[PDF_BEFORE]], scanThrows: true });
  const payload = JSON.parse(broken.out.join('\n'));
  assert.equal(payload.ok, true, 'the install still succeeds');
  assert.equal(broken.exitCode, 0);
  assert.equal('skillDrift' in payload, false);

  const failed = await runSkillInstall({ json: true, scans: [[PDF_BEFORE], [PDF_AFTER]], installOk: false });
  assert.equal('skillDrift' in JSON.parse(failed.out.join('\n')), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. Config
// ─────────────────────────────────────────────────────────────────────────────

test('#584 config: autoSyncSkills defaults off, rejects non-booleans, and is registered', () => {
  assert.equal(DEFAULT_CONFIG.autoSyncSkills, false);
  assert.equal(normalizeConfig({}).autoSyncSkills, false);
  assert.equal(normalizeConfig({ autoSyncSkills: 'true' }).autoSyncSkills, false);
  assert.equal(normalizeConfig({ autoSyncSkills: 1 }).autoSyncSkills, false);
  assert.equal(normalizeConfig({ autoSyncSkills: true }).autoSyncSkills, true);
  const entry = CONFIG_KEY_REGISTRY.find((e) => e.name === 'auto-sync-skills');
  assert.ok(entry);
  assert.equal(entry.configPath, 'autoSyncSkills');
  assert.equal(entry.kind, 'boolean');
});
});

describe('skills-sync-583-cli', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN_HM = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');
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
});

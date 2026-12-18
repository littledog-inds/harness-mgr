// Post-update skill drift (#584): snapshot diffing, drift detection, hint text, opt-in
// auto-sync through the #583 resolver, CLI and TUI wiring, and the autoSyncSkills config key.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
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

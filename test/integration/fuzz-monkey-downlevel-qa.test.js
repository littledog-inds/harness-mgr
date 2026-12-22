// Fuzz Monkey downlevel QA (#680): seeding plans, update verification, fingerprint dedupe, safe bug
// filing, the continuous-rounds CLI, and real sandbox rounds.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  ECO_KINDS,
  HARNESS_POOL,
  PM_PROFILES,
  TARGET_VERSION,
  WALK_ACTIONS,
  buildDownlevelPlan,
  buildWalk,
  downlevelVersion,
  planHash,
  poolsFromSources,
  profilesFor,
  validatePlan,
} from '../../scripts/lib/downlevel-plan.mjs';
import {
  checkBackupRecorded,
  checkCommandOnPath,
  checkHarnessUpdate,
  checkMcpWiring,
  checkSkillConverged,
  checkUpdateAll,
  checkUpdateOne,
  checkUserFiles,
  isUpdatable,
  maxVersion,
  statusById,
} from '../../scripts/lib/downlevel-oracle.mjs';
import {
  HARD_MAX_ISSUES,
  buildIssuePayload,
  dedupeFailures,
  failureFingerprint,
  fileBugs,
  normalizeError,
  planFiling,
  redactForIssue,
} from '../../scripts/lib/bug-filer.mjs';
import { collectFailures, failureRecords, ownedDir, parseDownlevelArgs, runRounds, seedSequence } from '../../scripts/fuzz-monkey-downlevel-qa.mjs';
import { createStream } from '../../scripts/lib/rng.mjs';
import { HARNESS_CATALOG } from '../../src/catalog.js';
import { compareSemver } from '../../src/versions.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUNNER = path.join(ROOT, 'scripts', 'fuzz-monkey-downlevel-qa.mjs');
const IS_WIN = process.platform === 'win32';
const execFileP = promisify(execFile);
const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'registry.json'), 'utf8'));
const pools = poolsFromSources(HARNESS_CATALOG, registry);
const plansFor = (platform, n = 200) => Array.from({ length: n }, (_, seed) => buildDownlevelPlan({ seed, platform, pools }));
const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-680-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// ---------------------------------------------------------------------------------------------
// Downlevel seeding plans

test('#680 plan: the same seed and platform give the same plan; seeds and platforms differ', () => {
  const a = buildDownlevelPlan({ seed: 42, platform: 'linux', pools });
  const b = buildDownlevelPlan({ seed: 42, platform: 'linux', pools });
  assert.equal(planHash(a), planHash(b));
  assert.deepEqual(a, b);
  assert.notEqual(planHash(a), planHash(buildDownlevelPlan({ seed: 43, platform: 'linux', pools })));
  assert.notEqual(planHash({ ...a, hash: 'x' }), planHash({ ...a, seed: 1 }));
  assert.equal(planHash({ ...a, hash: 'ignored' }), planHash(a));
});

test('#680 plan: every seeded harness and item starts strictly below the target version', () => {
  const rng = createStream(7, 'versions');
  for (let i = 0; i < 2000; i++) assert.ok(compareSemver(downlevelVersion(rng), TARGET_VERSION) < 0);
  for (const plan of plansFor('linux')) {
    assert.ok(plan.harnesses.length >= 2 && plan.harnesses.length <= 6, `seed ${plan.seed} picked ${plan.harnesses.length}`);
    assert.equal(new Set(plan.harnesses.map((h) => h.id)).size, plan.harnesses.length, 'no harness twice');
    for (const x of [...plan.harnesses, ...plan.items]) assert.ok(compareSemver(x.from, plan.target) < 0, `${x.id}@${x.from}`);
    for (const it of plan.items) assert.ok(ECO_KINDS.includes(it.kind) && it.id.startsWith({ utility: 'util-', mcp: 'mcp-', lsp: 'lsp-' }[it.kind]));
  }
});

test('#680 plan: seeds cover every named harness plus utilities, MCP servers, LSPs, and skill drift', () => {
  const plans = plansFor('darwin');
  const harnesses = new Set(plans.flatMap((p) => p.harnesses.map((h) => h.id)));
  for (const id of HARNESS_POOL) assert.ok(harnesses.has(id), `${id} never seeded`);
  assert.ok([...harnesses].some((id) => !HARNESS_POOL.includes(id)), 'the catalog tail is sampled too');
  for (const kind of ECO_KINDS) assert.ok(plans.some((p) => p.items.some((i) => i.kind === kind)), `${kind} never seeded`);
  const skills = plans.flatMap((p) => p.skills);
  assert.ok(skills.length > 50);
  for (const sk of skills) {
    assert.ok(sk.copies.length >= 2 && sk.copies.length <= 3);
    assert.equal(new Set(sk.copies.map((c) => c.scope)).size, sk.copies.length, 'one copy per scope');
    assert.ok(new Set(sk.copies.map((c) => c.version)).size >= 2, `${sk.name} has no version drift`);
  }
});

test('#680 plan: package-manager profiles vary per platform, including apt-only without brew', () => {
  assert.deepEqual(profilesFor('linux'), ['apt-only', 'dnf-only', 'yum-only', 'zypper-only', 'pacman-only', 'apk-only', 'linuxbrew', 'npm-only', 'polyglot']);
  assert.deepEqual(profilesFor('darwin'), ['brew', 'npm-only', 'polyglot']);
  assert.deepEqual(profilesFor('win32'), ['winget-only', 'winget-dev', 'npm-only', 'polyglot']);
  assert.deepEqual(profilesFor('freebsd'), profilesFor('linux'));
  for (const [name, p] of Object.entries(PM_PROFILES)) {
    for (const pm of ['npm', 'npx', 'bash', 'curl']) assert.ok(p.pms.includes(pm), `${name} lacks ${pm}`);
  }
  assert.ok(!PM_PROFILES['apt-only'].pms.includes('brew') && !PM_PROFILES['apt-only'].pms.includes('winget'));
  assert.ok(!PM_PROFILES['winget-only'].pms.includes('brew') && PM_PROFILES['winget-only'].pms.includes('winget'));
  assert.ok(PM_PROFILES.brew.pms.includes('brew'));
  for (const platform of ['linux', 'darwin', 'win32']) {
    const seen = new Set(plansFor(platform).map((p) => p.env.profile));
    assert.deepEqual([...seen].sort(), [...profilesFor(platform)].sort(), `${platform} draws every profile`);
  }
  assert.equal(buildDownlevelPlan({ seed: 1, platform: 'linux', pools, profile: 'apt-only' }).env.profile, 'apt-only');
  // `--profile <the seed's own profile>` replays the seed's plan exactly.
  for (let seed = 0; seed < 50; seed++) {
    const p = buildDownlevelPlan({ seed, platform: 'linux', pools });
    assert.equal(planHash(buildDownlevelPlan({ seed, platform: 'linux', pools, profile: p.env.profile })), planHash(p));
  }
  assert.throws(() => buildDownlevelPlan({ seed: 1, platform: 'darwin', pools, profile: 'apt-only' }), /not available on darwin/);
});

test('#680 walk: batch, one-at-a-time, and mixed update modes', () => {
  const plans = plansFor('linux', 300);
  for (const mode of ['batch', 'single', 'mixed']) assert.ok(plans.some((p) => p.updateMode === mode), `${mode} never drawn`);
  for (const plan of plans) {
    const actions = plan.walk.map((s) => s.action);
    assert.equal(actions.at(-1), 'status', 'every walk of 2+ steps ends with status');
    assert.ok(actions.some((a) => a.startsWith('update-')), `seed ${plan.seed} has no update`);
    assert.deepEqual(plan.walk.map((s) => s.i), plan.walk.map((_, i) => i));
    if (plan.updateMode === 'batch') assert.ok(!actions.includes('update-one'));
    if (plan.updateMode === 'single') assert.ok(!actions.includes('update-all'));
  }
  const all = new Set(plans.flatMap((p) => p.walk.map((s) => s.action)));
  for (const a of WALK_ACTIONS) assert.ok(all.has(a), `${a} never walked`);
});

test('#680 walk: single mode updates every seeded harness once, in a shuffled order', () => {
  const harnesses = ['claude', 'codex', 'gemini', 'pi', 'hermes'].map((id) => ({ id, from: '1.0.0' }));
  const orders = new Set();
  for (let seed = 0; seed < 30; seed++) {
    const walk = buildWalk(createStream(seed, 'walk'), { steps: 30, updateMode: 'single', harnesses, items: [], installPool: [] });
    const ones = walk.filter((s) => s.action === 'update-one').map((s) => s.item);
    assert.deepEqual([...ones].sort(), harnesses.map((h) => h.id).sort());
    orders.add(ones.join(','));
  }
  assert.ok(orders.size > 5, 'the order is shuffled per seed');
  const short = buildWalk(createStream(1, 'walk'), { steps: 1, updateMode: 'batch', harnesses, items: [], installPool: [] });
  assert.deepEqual(short, [{ i: 0, action: 'update-all' }], 'a one-step walk is the update itself');
  const two = buildWalk(createStream(1, 'walk'), { steps: 2, updateMode: 'batch', harnesses, items: [], installPool: [] });
  assert.deepEqual(two.map((s) => s.action), ['update-all', 'status']);
});

test('#680 validatePlan: replay tapes are checked before anything runs', () => {
  const plan = buildDownlevelPlan({ seed: 9, platform: 'linux', pools });
  assert.equal(validatePlan(plan).seed, 9);
  assert.equal(validatePlan({ kind: 'hm-downlevel-tape', plan }).seed, 9);
  const bad = (patch, re) => assert.throws(() => validatePlan({ ...plan, ...patch }), re);
  bad({ schema: 99 }, /schema mismatch/);
  bad({ kind: 'other' }, /schema mismatch/);
  bad({ walk: [{ i: 0, action: 'rm -rf' }] }, /unknown action/);
  bad({ walk: [{ i: 0, action: 'update-one', item: '../../etc' }] }, /bad item id/);
  for (const action of ['update-one', 'install', 'reinstall', 'uninstall']) {
    for (const item of [undefined, '--all', 4]) bad({ walk: [{ action, item }] }, /bad item id/);
  }
  assert.deepEqual(validatePlan({ ...plan, walk: [{ action: 'status' }, { i: 0, action: 'doctor' }] }).walk.map((s) => s.i), [0, 1]);
  bad({ env: { ...plan.env, profile: 'nope' } }, /unknown package-manager profile/);
  bad({ harnesses: [{ id: 'claude', from: 'latest' }] }, /bad harness/);
  bad({ items: [{ id: 'util-x', kind: 'app', from: '1.0.0' }] }, /bad item entry/);
  bad({ skills: [{ name: '../evil', copies: [] }] }, /bad skill name/);
  bad({ skills: [{ name: 'fuzz-monkey-drift-1-0', copies: [{ scope: '/etc', version: '1.0.0' }] }] }, /bad skill copy/);
  // Legacy chaos-drift-* skill names from pre-#840 tapes remain valid.
  assert.equal(validatePlan({ ...plan, skills: [{ name: 'chaos-drift-1-0', copies: [{ scope: '.claude/skills', version: '1.0.0' }] }] }).skills[0].name, 'chaos-drift-1-0');
  bad({ faults: { claude: 'explode' } }, /bad shim fault/);
  bad({ seed: '../../tmp/x' }, /bad seed/);
  bad({ seed: -1 }, /bad seed/);
  bad({ target: '99.0.0' }, /not 9\.8\.7/);
  assert.equal(validatePlan({ ...plan, faults: { claude: 'noop' } }).faults.claude, 'noop');
  assert.equal(validatePlan({ ...plan, walk: Array.from({ length: 200 }, (_, i) => ({ i, action: 'status' })) }).walk.length, 60);
});

// ---------------------------------------------------------------------------------------------
// Update verification

const entry = (over = {}) => ({ id: 'codex', installed: true, inPath: true, activePath: '/x/codex', installedVersion: '1.2.3', latestVersion: TARGET_VERSION, updateStatus: 'outdated', updateAction: { cmd: 'npm', args: [] }, duplicates: [], ...over });
const ids = (list) => list.map((v) => v.id);

test('#680 update guard stops on failed status or an unresolved installed path', async (t) => {
  const { updateGuard } = await import('../../scripts/lib/downlevel-walk.mjs');
  const root = fs.realpathSync(tmp(t));
  const activePath = path.join(root, 'fixture');
  fs.writeFileSync(activePath, '');
  const guard = (code, json, item = null) => updateGuard({ code, json }, root, item, 'hm update');
  const good = entry({ activePath });
  assert.equal(guard(0, [good]), null);
  for (const json of [null, [], [null], [{}]]) assert.equal(guard(0, json).id, 'status-failed');
  assert.equal(guard(1, [good]).id, 'status-failed');
  assert.equal(guard(0, [good], 'missing').id, 'status-failed');
  for (const unsafe of [null, process.execPath, path.join(root, 'missing')]) {
    assert.equal(guard(0, [entry({ activePath: unsafe })]).id, 'host-harness-visible');
  }
});

test('#680 oracle: a claimed update must advance the version to the target, on PATH, with no new copy', () => {
  const base = { id: 'codex', before: entry(), claimedOk: true, target: TARGET_VERSION, command: 'hm update <id>' };
  assert.deepEqual(checkHarnessUpdate({ ...base, after: entry({ installedVersion: TARGET_VERSION, updateStatus: 'up-to-date' }) }), []);
  assert.deepEqual(ids(checkHarnessUpdate({ ...base, after: entry() })), ['update-silent-noop']);
  assert.deepEqual(ids(checkHarnessUpdate({ ...base, after: entry({ installedVersion: '5.0.0' }) })), ['update-wrong-version']);
  assert.deepEqual(ids(checkHarnessUpdate({ ...base, after: entry({ installedVersion: null }) })), ['update-lost-version']);
  assert.deepEqual(ids(checkHarnessUpdate({ ...base, after: entry({ installed: false }) })), ['update-lost-install']);
  assert.deepEqual(ids(checkHarnessUpdate({ ...base, after: entry({ installedVersion: TARGET_VERSION, inPath: false, activePath: null }) })), ['update-off-path']);
  assert.deepEqual(ids(checkHarnessUpdate({ ...base, after: entry({ installedVersion: TARGET_VERSION, inPath: false, activePath: '/opt/off-path/codex' }) })), ['update-off-path']);
  assert.deepEqual(ids(checkHarnessUpdate({ ...base, after: entry({ installedVersion: TARGET_VERSION, duplicates: [{ path: '/y' }] }) })), ['update-dual-install']);
  // Already current: staying put is fine, going back is not.
  const current = { ...base, before: entry({ installedVersion: TARGET_VERSION, updateStatus: 'up-to-date' }) };
  assert.deepEqual(checkHarnessUpdate({ ...current, after: entry({ installedVersion: TARGET_VERSION }) }), []);
  assert.deepEqual(ids(checkHarnessUpdate({ ...current, after: entry({ installedVersion: '1.0.0' }) })), ['update-regressed']);
  // A reported failure that actually updated is a false failure; an honest failure is fine.
  assert.deepEqual(ids(checkHarnessUpdate({ ...base, claimedOk: false, after: entry({ installedVersion: TARGET_VERSION }) })), ['update-false-failure']);
  assert.deepEqual(checkHarnessUpdate({ ...base, claimedOk: false, after: entry() }), []);
  const v = checkHarnessUpdate({ ...base, after: entry() })[0];
  assert.equal(v.kind, 'harness');
  assert.equal(v.item, 'codex');
  assert.equal(v.command, 'hm update <id>');
});

test('#680 oracle: hm update --all must cover every outdated seeded harness and exit consistently', () => {
  const before = new Map([
    ['codex', entry()],
    ['claude', entry({ id: 'claude' })],
    ['cursor', entry({ id: 'cursor', updateStatus: 'managed', updateAction: { label: 'Manual' } })],
    ['other', entry({ id: 'other' })],
  ]);
  const after = new Map([...before].map(([k, e]) => [k, { ...e, installedVersion: TARGET_VERSION }]));
  const seeded = new Set(['codex', 'claude', 'cursor']);
  const ok = { ok: true, results: [{ id: 'codex', ok: true }, { id: 'claude', ok: true }], manualTargets: [] };
  assert.deepEqual(checkUpdateAll({ json: ok, code: 0, before, after, target: TARGET_VERSION, seeded }), []);
  const unchecked = { ...ok, ok: false, incomplete: true, failedKinds: ['utility', 'lsp'] };
  const checkBatch = (json, code) => ids(checkUpdateAll({ json, code, before, after, target: TARGET_VERSION, seeded }));
  assert.deepEqual(checkBatch(unchecked, 1), []);
  const mcp = { ...unchecked, failedKinds: ['mcp'] };
  assert.deepEqual(checkBatch(mcp, 1), []);
  assert.deepEqual(checkBatch(mcp, 0), ['update-exit-mismatch']);
  assert.deepEqual(checkBatch({ ...mcp, ok: true }, 1), ['update-exit-mismatch']);
  assert.deepEqual(checkBatch({ ...mcp, failedKinds: ['mcp', 'app'] }, 1), ['update-exit-mismatch']);
  assert.deepEqual(checkBatch({ ...unchecked, ok: true }, 0), ['update-exit-mismatch']);
  assert.deepEqual(checkBatch(unchecked, 0), ['update-exit-mismatch']);
  assert.deepEqual(checkBatch({ ...unchecked, failedKinds: ['app'] }, 1), ['update-exit-mismatch']);
  assert.deepEqual(checkBatch({ ...unchecked, failedKinds: [] }, 1), ['update-exit-mismatch']);
  for (const results of [{}, [{ id: 'codex' }], [{ ok: true }]]) {
    assert.deepEqual(ids(checkUpdateAll({ json: { results }, code: 0, before, after: before, target: TARGET_VERSION, seeded })), ['update-bad-json']);
  }
  const skipped = { ok: true, results: [{ id: 'codex', ok: true }], manualTargets: [] };
  assert.deepEqual(ids(checkUpdateAll({ json: skipped, code: 0, before, after, target: TARGET_VERSION, seeded })), ['update-skipped-outdated']);
  // An updatable harness parked in manualTargets is still skipped; a truly manual one may be there.
  const manual = { ok: true, results: [{ id: 'codex', ok: true }], manualTargets: [{ id: 'claude' }] };
  assert.deepEqual(ids(checkUpdateAll({ json: manual, code: 0, before, after, target: TARGET_VERSION, seeded })), ['update-skipped-outdated']);
  const manualBefore = new Map([['cursor', entry({ id: 'cursor', updateAction: null })]]);
  assert.deepEqual(ids(checkUpdateAll({ json: { ok: true, results: [] }, code: 0, before: manualBefore, after: manualBefore, target: TARGET_VERSION, seeded })), ['update-skipped-manual']);
  const realManual = { ok: true, results: [{ id: 'codex', ok: true }, { id: 'claude', ok: true }], manualTargets: [{ id: 'cursor' }] };
  assert.deepEqual(checkUpdateAll({ json: realManual, code: 0, before, after, target: TARGET_VERSION, seeded }), []);
  const failed = { ok: false, results: [{ id: 'codex', ok: false }, { id: 'claude', ok: true }] };
  const stale = new Map([...after, ['codex', entry()]]);
  assert.deepEqual(ids(checkUpdateAll({ json: failed, code: 0, before, after: stale, target: TARGET_VERSION, seeded })), ['update-exit-mismatch']);
  assert.deepEqual(checkUpdateAll({ json: failed, code: 1, before, after: stale, target: TARGET_VERSION, seeded }), []);
  for (const [json, code] of [[{ ...ok, ok: false }, 0], [{ ok: true, results: [] }, 1]]) {
    assert.deepEqual(ids(checkUpdateAll({ json, code, before, after, target: TARGET_VERSION, seeded: new Set() })), ['update-exit-mismatch']);
  }
  assert.deepEqual(ids(checkUpdateAll({ json: null, code: 1, before, after, target: TARGET_VERSION, seeded })), ['update-bad-json']);
});

test('#680 oracle: hm update <id> on a missing or manual-only harness must not claim success', () => {
  const after = entry({ installedVersion: TARGET_VERSION });
  assert.deepEqual(ids(checkUpdateOne({ id: 'pi', json: { ok: true }, code: 0, before: undefined, after: undefined, target: TARGET_VERSION })), ['update-missing-success']);
  assert.deepEqual(checkUpdateOne({ id: 'pi', json: { ok: false }, code: 1, before: { installed: false }, after: undefined, target: TARGET_VERSION }), []);
  assert.deepEqual(ids(checkUpdateOne({ id: 'codex', json: {}, code: 0, before: entry(), after: entry(), target: TARGET_VERSION })), ['update-bad-json']);
  const manual = entry({ updateAction: { label: 'Manual update required' } });
  assert.deepEqual(ids(checkUpdateOne({ id: 'codex', json: { ok: true }, code: 0, before: manual, after, target: TARGET_VERSION })), ['update-manual-success']);
  assert.deepEqual(checkUpdateOne({ id: 'codex', json: { ok: true }, code: 0, before: entry(), after, target: TARGET_VERSION }), []);
  assert.deepEqual(ids(checkUpdateOne({ id: 'codex', json: { ok: false }, code: 0, before: entry(), after: entry(), target: TARGET_VERSION })), ['update-exit-mismatch']);
  assert.deepEqual(ids(checkUpdateOne({ id: 'codex', json: { ok: true }, code: 1, before: entry(), after: entry(), target: TARGET_VERSION })), ['update-exit-mismatch']);
  assert.ok(isUpdatable(entry()));
  for (const over of [{ installed: false }, { ignored: true }, { pinnedVersion: '1.0.0' }, { updateStatus: 'up-to-date' }, { updateAction: null }]) assert.ok(!isUpdatable(entry(over)));
  assert.equal(statusById({ harnesses: [entry()] }).get('codex').id, 'codex');
  assert.equal(statusById([entry(), null, { id: 3 }]).size, 1);
  assert.equal(statusById(null).size, 0);
});

test('#680 oracle: PATH health, user files, MCP wiring, #259 backups, and skill convergence', () => {
  const base = { item: 'util-x', kind: 'utility', bin: 'x', target: TARGET_VERSION, command: 'hm install <id> --force' };
  assert.deepEqual(checkCommandOnPath({ ...base, before: { count: 1 }, after: { count: 1, version: TARGET_VERSION } }), []);
  assert.deepEqual(ids(checkCommandOnPath({ ...base, before: { count: 1 }, after: { count: 0, version: null } })), ['install-not-on-path']);
  assert.deepEqual(ids(checkCommandOnPath({ ...base, before: { count: 1 }, after: { count: 1, version: '1.0.0' } })), ['reinstall-stale-version']);
  assert.deepEqual(ids(checkCommandOnPath({ ...base, before: { count: 1 }, after: { count: 2, version: TARGET_VERSION } })), ['reinstall-dual-install']);
  assert.deepEqual(checkCommandOnPath({ ...base, before: { count: 2 }, after: { count: 2, version: TARGET_VERSION } }), []);

  assert.deepEqual(checkUserFiles({ a: '1', b: '2' }, { a: '1', b: '2' }, 'hm doctor --fix'), []);
  const changed = checkUserFiles({ a: '1', b: '2' }, { a: '1', b: 'absent' }, 'hm doctor --fix');
  assert.deepEqual(ids(changed), ['user-config-changed']);
  assert.match(changed[0].detail, /changed user files: b/);

  const keep = { command: 'node', args: ['keep.js'] };
  const claude = JSON.stringify({ mcpServers: { 'keep-me': keep, other: {} } });
  const gemini = JSON.stringify({ mcpServers: { 'keep-me': keep } });
  const codex = 'x = 1\n[mcp_servers.keep-me]\ncommand = "node"\nargs = [ "keep.js" ]\n\n[mcp_servers.other]\ncommand = "x"\n';
  assert.deepEqual(checkMcpWiring({ claude, codex, gemini }, 'c'), []);
  assert.deepEqual(checkMcpWiring({ claude, codex: "[mcp_servers.\"keep-me\"]\ncommand = 'node'\nargs = ['keep.js']\n", gemini }, 'c'), []);
  const lost = checkMcpWiring({ claude: '{bad', codex: '', gemini }, 'c');
  assert.deepEqual(ids(lost), ['mcp-wiring-lost']);
  assert.match(lost[0].detail, /claude, codex$/);
  // Present but rewired is as bad as gone.
  const rewired = checkMcpWiring({ claude: JSON.stringify({ mcpServers: { 'keep-me': { command: 'node', args: [] } } }), codex: '[mcp_servers.keep-me]\ncommand = "evil"\nargs = ["keep.js"]\n', gemini }, 'c');
  assert.match(rewired[0].detail, /claude, codex$/);

  const snaps = [{ id: 'a', trigger: 'auto:update' }];
  assert.deepEqual(checkBackupRecorded({ before: snaps, after: [...snaps, { id: 'b', trigger: 'auto:update' }], trigger: 'auto:update', command: 'c', kind: 'harness' }), []);
  assert.deepEqual(ids(checkBackupRecorded({ before: snaps, after: snaps, trigger: 'auto:update', command: 'c', kind: 'harness' })), ['backup-missing']);
  assert.deepEqual(ids(checkBackupRecorded({ before: [], after: [{ id: 'b', trigger: 'manual' }], trigger: 'auto:update', command: 'c', kind: 'harness' })), ['backup-missing']);

  const text = (v) => `---\nname: s\nversion: ${v}\n---\n\n# s ${v}\n`;
  const want = text('2.0.0');
  assert.equal(maxVersion(['1.9.0', '1.10.0', '1.2.0']), '1.10.0');
  assert.deepEqual(checkSkillConverged({ name: 's', copies: [{ scope: 'a', text: want }, { scope: 'b', text: want }] }, '2.0.0', want), []);
  assert.deepEqual(ids(checkSkillConverged({ name: 's', copies: [{ scope: 'a', text: want }, { scope: 'b', text: text('1.0.0') }] }, '2.0.0', want)), ['skill-drift-remains']);
  assert.deepEqual(ids(checkSkillConverged({ name: 's', copies: [{ scope: 'a', text: null }] }, '2.0.0', want)), ['skill-copy-lost']);
  // The version line alone is not enough: a truncated or damaged body still drifts.
  assert.deepEqual(ids(checkSkillConverged({ name: 's', copies: [{ scope: 'a', text: '---\nname: s\nversion: 2.0.0\n---\n' }] }, '2.0.0', want)), ['skill-drift-remains']);
});

// ---------------------------------------------------------------------------------------------
// Fingerprints, dedupe, and safe filing

const failure = (over = {}) => ({ id: 'update-silent-noop', kind: 'harness', item: 'claude', command: 'hm update <id>', detail: 'claude stayed at 1.2.3 after hm reported a successful update', platform: 'linux', seed: 5, profile: 'apt-only', replay: 'node scripts/fuzz-monkey-downlevel-qa.mjs --seed 5', steps: ['hm update <id> claude'], ...over });

test('#680 fingerprint: stable across run-specific noise, split by invariant, kind, command, and platform', () => {
  assert.equal(
    normalizeError('C:\\Users\\x\\AppData\\hm exited 3 at /tmp/hm-fuzz-monkey-AbC/sbx/bin/claude v1.2.3 "id" deadbeefcafe'),
    '<path> exited <n> at <path> <ver> id <hex>'
  );
  const a = failureFingerprint(failure());
  const noisy = failureFingerprint(failure({ detail: 'claude stayed at 4.5.6 after hm reported a successful update', item: 'other', seed: 99 }));
  assert.equal(a.fingerprint, noisy.fingerprint, 'versions, items, and seeds do not split a fingerprint');
  assert.match(a.fingerprint, /^[0-9a-f]{16}$/);
  const mac = failureFingerprint(failure({ platform: 'darwin' }));
  assert.notEqual(mac.fingerprint, a.fingerprint);
  assert.equal(mac.family, a.family, 'the family ignores the platform');
  for (const over of [{ id: 'update-wrong-version' }, { kind: 'utility' }, { command: 'hm update --all' }, { detail: 'something else broke' }]) {
    assert.notEqual(failureFingerprint(failure(over)).family, a.family, JSON.stringify(over));
  }
  const deduped = dedupeFailures([failure(), failure({ seed: 6 }), failure({ platform: 'win32' })]);
  assert.equal(deduped.length, 2);
  assert.equal(deduped[0].seed, 5, 'the first occurrence wins');
});

test('#680 filing plan: create, comment for a new platform, skip duplicates, cap new issues', () => {
  const linux = { ...failure(), ...failureFingerprint(failure()) };
  const mac = { ...failure({ platform: 'darwin' }), ...failureFingerprint(failure({ platform: 'darwin' })) };
  assert.deepEqual(planFiling([linux], new Map()).create.map((f) => f.fingerprint), [linux.fingerprint]);

  const open = () => new Map([[linux.family, { number: 77, text: buildIssuePayload(linux).body }]]);
  const p1 = planFiling([linux, mac], open());
  assert.equal(p1.create.length, 0);
  assert.deepEqual(p1.comment.map((c) => [c.number, c.failure.platform]), [[77, 'darwin']]);
  assert.deepEqual(p1.skip.map((s) => [s.reason, s.number]), [['already-reported', 77]]);
  // The same platform twice in one run comments once.
  assert.equal(planFiling([mac, mac], open()).comment.length, 1);

  // Two platforms of a new family in one run: one issue, not two.
  const p2 = planFiling([linux, mac], new Map());
  assert.equal(p2.create.length, 1);
  assert.deepEqual(p2.skip.map((s) => s.reason), ['same-family-this-run']);

  const many = Array.from({ length: 6 }, (_, i) => {
    const f = failure({ id: `inv-${i}` });
    return { ...f, ...failureFingerprint(f) };
  });
  const p3 = planFiling(many, new Map());
  assert.equal(p3.create.length, 3, 'at most 3 new issues per run by default');
  assert.deepEqual(p3.skip.map((s) => s.reason), ['issue-cap', 'issue-cap', 'issue-cap']);
  assert.equal(planFiling(many, new Map(), { maxIssues: 0 }).create.length, 0);
  assert.equal(planFiling([...many, ...many.map((f) => ({ ...f, family: `${f.family}x`, fingerprint: `${f.fingerprint}x` }))], new Map(), { maxIssues: 99 }).create.length, HARD_MAX_ISSUES);
});

test('#680 redaction: issue payloads never carry tokens, home or sandbox paths, user or host names', () => {
  const token = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
  const canary = ['ghp', 'Chaos680Canary'.repeat(3)].join('_');
  const detail = [
    `token ${token} and canary ${canary}`,
    'Authorization: Bearer abc.def.ghi',
    'from /Users/alice/src/x and /home/bob/.config and C:\\Users\\carol\\AppData\\x',
    'sandbox /private/var/folders/rk/abc/T/hm-fuzz-monkey-Zz9/sbx/home/.claude.json and /tmp/hm-chaos-Old/x',
    'host build-box-01.internal user jdoe-private',
  ].join('\n');
  const out = redactForIssue(detail, { secrets: [canary], home: '/home/zed', user: 'jdoe-private', host: 'build-box-01.internal' });
  for (const bad of [token, canary, 'alice', 'bob', 'carol', 'jdoe-private', 'build-box-01', 'hm-fuzz-monkey-Zz9', 'hm-chaos-Old', 'abc.def.ghi', '/var/folders']) {
    assert.ok(!out.includes(bad), `${bad} leaked: ${out}`);
  }
  assert.match(out, /<user>/);
  assert.match(out, /<host>/);
  // Generic CI accounts are not replaced (they would mangle ordinary words).
  assert.equal(redactForIssue('npm root of the runner', { user: 'root', host: 'localhost' }), 'npm root of the runner');
  assert.ok(redactForIssue('x'.repeat(5000)).length <= 1201);

  const f = failure({ detail, item: 'claude', os: 'Linux x64', hmVersion: '2.14.0' });
  const { title, body } = buildIssuePayload({ ...f, ...failureFingerprint(f) }, { secrets: [canary], identity: { home: '/home/zed', user: 'jdoe-private', host: 'build-box-01.internal' } });
  assert.ok(!/[\r\n]/.test(title) && title.length <= 140);
  assert.match(title, /^Fuzz Monkey \(downlevel\): update-silent-noop on harness `hm update <id>` \(linux\)$/);
  for (const bad of [token, canary, 'alice', 'jdoe-private', 'build-box-01']) assert.ok(!body.includes(bad), `${bad} leaked into the body`);
  assert.match(body, /<!-- hm-chaos-family: [0-9a-f]{16} -->/);
  assert.match(body, /<!-- hm-chaos-fingerprint: [0-9a-f]{16} -->/);
  assert.match(body, /node scripts\/fuzz-monkey-downlevel-qa\.mjs --seed 5/);
  const two = buildIssuePayload({ ...failure({ replay: 'node a.mjs --seed 1\nnode a.mjs --replay seed-1/tape.json' }), family: 'f', fingerprint: 'p' }).body;
  assert.match(two, /```sh\nnode a\.mjs --seed 1\nnode a\.mjs --replay seed-1\/tape\.json\n```/);
  assert.match(body, /Shrunk failing walk \(1 step\)/);
  assert.match(body, /Seed: `5`, package-manager profile `apt-only`/);
  assert.ok(!body.includes('```text\n```'), 'diagnostics are present');
  assert.match(buildIssuePayload({ ...f, ...failureFingerprint(f) }, { comment: true }).body, /^Seen again on a new platform: \*\*linux\*\*/);
  // A fenced block in the detail cannot close the diagnostics fence early.
  assert.ok(!buildIssuePayload({ ...failure({ detail: 'a ``` b' }), family: 'f', fingerprint: 'p' }).body.includes('a ``` b'));
});

/** A fake `gh` that records calls; `issues` maps a search family to `[{ number, text }]`. */
function fakeGh({ issues = {}, failCreate = false } = {}) {
  const calls = [];
  const gh = async (args, { input = null } = {}) => {
    calls.push({ args, input });
    if (args[0] === 'issue' && args[1] === 'list') {
      const fam = /hm-chaos-family: ([0-9a-f]+)/.exec(args[args.indexOf('--search') + 1])?.[1];
      return { code: 0, stdout: JSON.stringify((issues[fam] || []).map((i) => ({ number: i.number }))), stderr: '' };
    }
    if (args[0] === 'issue' && args[1] === 'view') {
      const n = Number(args[2]);
      const hit = Object.values(issues).flat().find((i) => i.number === n);
      return { code: 0, stdout: JSON.stringify({ body: hit?.text || '', comments: [{ body: 'unrelated' }] }), stderr: '' };
    }
    if (args[0] === 'issue' && args[1] === 'create') return failCreate ? { code: 1, stdout: '', stderr: 'boom' } : { code: 0, stdout: 'https://github.com/o/r/issues/101\n', stderr: '' };
    if (args[0] === 'issue' && args[1] === 'comment') return { code: 0, stdout: '', stderr: '' };
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  return { gh, calls };
}

test('#680 fileBugs: files new issues with labels and assignee, bodies only on stdin', async () => {
  const token = ['ghp', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2'].join('_');
  const { gh, calls } = fakeGh();
  const report = await fileBugs([failure({ detail: `boom ${token}` }), failure({ detail: `boom ${token}`, seed: 2 })], { repo: 'o/r', gh });
  assert.equal(report.created.length, 1, 'one fingerprint, one issue');
  assert.equal(report.created[0].url, 'https://github.com/o/r/issues/101');
  const create = calls.find((c) => c.args[1] === 'create');
  assert.deepEqual(create.args.slice(0, 4), ['issue', 'create', '--repo', 'o/r']);
  for (const want of [['--label', 'type: bug'], ['--label', 'triage: needed'], ['--assignee', 'ariel-ookla-ride'], ['--body-file', '-']]) {
    assert.ok(create.args.some((a, i) => a === want[0] && create.args[i + 1] === want[1]), `missing ${want.join(' ')}`);
  }
  assert.ok(!create.args.join(' ').includes('Diagnostics'), 'the body is not on the command line');
  assert.match(create.input, /Diagnostics/);
  assert.ok(!create.input.includes(token) && !create.args.join(' ').includes(token));
  // The search confirms nothing open before filing.
  assert.ok(calls.some((c) => c.args[1] === 'list' && c.args.includes('--state') && c.args.includes('open')));
});

test('#680 fileBugs: an open issue gets a comment for a new platform and nothing for a known one', async () => {
  const linux = { ...failure(), ...failureFingerprint(failure()) };
  const issues = { [linux.family]: [{ number: 55, text: buildIssuePayload(linux).body }] };
  const { gh, calls } = fakeGh({ issues });
  const known = await fileBugs([failure()], { repo: 'o/r', gh });
  assert.deepEqual(known.created, []);
  assert.deepEqual(known.commented, []);
  assert.deepEqual(known.skipped.map((s) => [s.reason, s.number]), [['already-reported', 55]]);
  const fresh = await fileBugs([failure({ platform: 'win32' })], { repo: 'o/r', gh });
  assert.deepEqual(fresh.commented.map((c) => c.number), [55]);
  const comment = calls.find((c) => c.args[1] === 'comment');
  assert.deepEqual(comment.args, ['issue', 'comment', '55', '--repo', 'o/r', '--body-file', '-']);
  assert.match(comment.input, /new platform: \*\*win32\*\*/);
  assert.ok(!calls.some((c) => c.args[1] === 'create'));
});

test('#680 fileBugs: a search hit without the family marker is not a duplicate; failures are reported', async () => {
  const f = { ...failure(), ...failureFingerprint(failure()) };
  const { gh } = fakeGh({ issues: { [f.family]: [{ number: 9, text: 'mentions the hash in prose only' }] }, failCreate: true });
  const report = await fileBugs([failure()], { repo: 'o/r', gh });
  assert.deepEqual(report.skipped.map((s) => s.reason), ['create-failed']);
  await assert.rejects(fileBugs([failure()], { repo: 'not a repo', gh }), /owner/);
  await assert.rejects(fileBugs([failure()], { repo: 'o/r', gh: async () => ({ code: 4, stdout: '', stderr: '' }) }), /gh issue list failed/);
  for (const stdout of ['{', '{}', '[{}]']) {
    const calls = [];
    const invalidList = async (args) => { calls.push(args[1]); return { code: 0, stdout, stderr: '' }; };
    await assert.rejects(fileBugs([failure()], { repo: 'o/r', gh: invalidList }), /gh issue list returned/);
    assert.deepEqual(calls, ['list']);
  }
  // A search hit we cannot read may be the duplicate: filing stops instead of filing blind.
  const unreadable = async (args) => (args[1] === 'list' ? { code: 0, stdout: '[{"number":12}]', stderr: '' } : args[1] === 'view' ? { code: 1, stdout: '', stderr: 'rate limited' } : { code: 0, stdout: '', stderr: '' });
  await assert.rejects(fileBugs([failure()], { repo: 'o/r', gh: unreadable }), /gh issue view 12 failed/);
});

test('#680 fileBugs dry run: payloads only, gh never called, cap still applies', async () => {
  const { gh, calls } = fakeGh();
  const many = Array.from({ length: 5 }, (_, i) => failure({ id: `inv-${i}` }));
  const report = await fileBugs(many, { repo: 'o/r', gh, dryRun: true });
  assert.equal(calls.length, 0);
  assert.equal(report.payloads.length, 3);
  assert.ok(report.payloads.every((p) => p.action === 'create' && p.title && p.body));
  assert.equal(report.skipped.filter((s) => s.reason === 'issue-cap').length, 2);
});

test('#680 runGh: gh runs through execFile without a shell', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'bug-filer.mjs'), 'utf8');
  assert.match(src, /execFile\('gh', args, \{ shell: false/);
  assert.ok(!/shell:\s*true/.test(src));
  for (const f of ['fuzz-monkey-downlevel-qa.mjs', 'lib/downlevel-walk.mjs', 'lib/downlevel-sandbox.mjs', 'lib/downlevel-plan.mjs', 'lib/downlevel-oracle.mjs']) {
    assert.ok(!/shell:\s*true/.test(fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8')), f);
  }
});

// ---------------------------------------------------------------------------------------------
// CLI and continuous rounds

test('#680 CLI args: rounds, profiles, bug filing, and conflicts', () => {
  const ok = (argv) => {
    const r = parseDownlevelArgs(argv);
    assert.ok(r.ok, r.error);
    return r;
  };
  const bad = (argv, re) => {
    const r = parseDownlevelArgs(argv);
    assert.equal(r.ok, false);
    assert.match(r.error, re);
  };
  assert.equal(ok(['--rounds', 'infinite']).rounds, Infinity);
  assert.equal(ok(['--rounds=5']).rounds, 5);
  assert.deepEqual(ok(['--seed', '3', '--seed', '4']).seeds, [3, 4]);
  assert.equal(ok(['--profile', 'apt-only']).profile, 'apt-only');
  assert.equal(ok(['--platform-label', 'linux-container']).platformLabel, 'linux-container');
  const dry = ok(['--dry-run-bugs']);
  assert.ok(dry.fileBugs && dry.dryRunBugs);
  assert.equal(ok(['--max-issues', '0']).maxIssues, 0);
  assert.equal(ok([]).shrink, true);
  assert.equal(ok(['--no-shrink']).shrink, false);
  bad(['--rounds', '0'], /--rounds/);
  bad(['--rounds', 'forever'], /--rounds/);
  bad(['--steps', '61'], /--steps/);
  bad(['--seed', '-1'], /--seed/);
  bad(['--profile', 'macports'], /--profile/);
  bad(['--platform-label', 'Linux Box'], /--platform-label/);
  bad(['--max-issues', '4'], /--max-issues/);
  bad(['--repo', 'a/b/c'], /--repo/);
  bad(['--replay', 't.json', '--seed', '1'], /cannot be combined/);
  bad(['--keep', '--rounds', '2'], /single round/);
  bad(['--plan-only', '--rounds', 'infinite'], /infinite/);
  bad(['--json=1'], /takes no value/);
  bad(['--seed'], /needs a value/);
  bad(['--bogus'], /Unknown option/);
});

test('#680 seeds: given seeds first, then consecutive or fresh random seeds per round', () => {
  assert.deepEqual([...seedSequence({ seeds: [7], rounds: 3 })], [7, 8, 9]);
  assert.deepEqual([...seedSequence({ seeds: [4294967295], rounds: 2 })], [4294967295, 0]);
  assert.deepEqual([...seedSequence({ seeds: [1, 5], rounds: null })], [1, 5]);
  let n = 100;
  assert.deepEqual([...seedSequence({ seeds: [], rounds: 3 }, () => n++)], [100, 101, 102]);
  const infinite = seedSequence({ seeds: [], rounds: Infinity }, () => 1);
  for (let i = 0; i < 1000; i++) assert.equal(infinite.next().value, 1);
  const real = [...seedSequence({ seeds: [], rounds: 20 })];
  assert.ok(real.every((s) => Number.isInteger(s) && s >= 0 && s < 2 ** 32));
  assert.ok(new Set(real).size > 15, 'fresh seeds rotate');
});

/** A fake round runner: fails when the walk has an `uninstall` step. */
const fakeRun = (seenPlans) => async (plan) => {
  seenPlans.push(plan);
  const bad = plan.walk.find((s) => s.action === 'uninstall');
  const violations = bad ? [{ step: bad.i, action: 'uninstall', id: 'uninstall-left-binary', kind: 'utility', item: bad.item, command: 'hm uninstall <id>', detail: `x is still on PATH at /tmp/hm-fuzz-monkey-q/x` }] : [];
  return { ok: !bad, violations, steps: plan.walk.map((s) => ({ i: s.i, label: s.action, violations: [] })), seeded: [], skipped: [], teardown: { ok: true } };
};

test('#680 rounds: infinite mode runs until told to stop and keeps only counts and failures', async () => {
  const seen = [];
  let calls = 0;
  const opts = { ...parseDownlevelArgs(['--rounds', 'infinite', '--steps', '4', '--no-shrink']) };
  const summary = await runRounds(opts, { log: () => {}, run: fakeRun(seen), shouldStop: () => ++calls > 25, random: (() => { let s = 0; return () => s++; })() });
  assert.equal(summary.rounds, 25);
  assert.equal(summary.passed + summary.failed, 25);
  assert.deepEqual(summary.results, [], 'infinite runs do not grow a per-round list');
  assert.equal(new Set(seen.map((p) => p.seed)).size, 25, 'every round gets a fresh seed and a fresh plan');
  assert.equal(summary.failureCount, summary.failed);
  assert.ok(summary.failures.length <= summary.failureCount);
  assert.equal(new Set(summary.failures.map((f) => failureFingerprint(f).fingerprint)).size, summary.failures.length, 'repeats are counted, not kept');
});

test('#680 rounds: a failing round is shrunk into a tape with failure records for the filer', async (t) => {
  const out = tmp(t);
  const seen = [];
  const seed = [...Array(400).keys()].find((s) => buildDownlevelPlan({ seed: s, platform: process.platform, pools, steps: 12 }).walk.findIndex((x) => x.action === 'uninstall') >= 2);
  const opts = parseDownlevelArgs(['--seed', String(seed), '--steps', '12', '--out', out, '--platform-label', 'test-leg']);
  const dir = path.join(out, `seed-${seed}`);
  const run = fakeRun(seen);
  let saved;
  const summary = await runRounds(opts, { log: () => {}, run: async (plan) => {
    if (seen.length === 1) saved = {
      tape: JSON.parse(fs.readFileSync(path.join(dir, 'tape.json'), 'utf8')),
      records: collectFailures(out),
    };
    return run(plan);
  } });
  assert.deepEqual(saved.tape.plan.walk, seen[0].walk);
  assert.equal(saved.records[0].seed, seed);
  assert.equal(summary.failed, 1);
  const tape = JSON.parse(fs.readFileSync(path.join(dir, 'tape.json'), 'utf8'));
  assert.equal(tape.kind, 'hm-downlevel-tape');
  assert.deepEqual(tape.plan.walk.map((s) => s.action), ['uninstall'], 'shrunk to the one step that fails');
  assert.equal(validatePlan(tape).walk.length, 1, 'the tape replays');
  const records = JSON.parse(fs.readFileSync(path.join(dir, 'failures.json'), 'utf8'));
  assert.equal(records[0].platform, 'test-leg');
  assert.equal(records[0].seed, seed);
  assert.match(records[0].replay, new RegExp(`--seed ${seed} --profile \\S+ --steps 12`));
  assert.match(records[0].replay, /--replay seed-\d+\/tape\.json/);
  assert.deepEqual(records[0].steps, [`hm uninstall <id> ${tape.plan.walk[0].item}`]);
  if (!IS_WIN) assert.equal(fs.statSync(path.join(dir, 'tape.json')).mode & 0o777, 0o600);
  assert.ok(JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8')).stepsDetail.length > 0);
  // The filer collects records from nested artifact folders.
  assert.equal(collectFailures(out).length, 1);
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
  const replay = path.join(dir, 'tape.json');
  await assert.rejects(runRounds({ ...opts, replay }, { log: () => {} }), /overlaps the output/);
  assert.deepEqual(JSON.parse(fs.readFileSync(replay, 'utf8')), tape);
  // A passing rerun of the seed removes its stale failure records, and nothing else.
  await runRounds(opts, { log: () => {}, run: async (p) => ({ ok: true, violations: [], steps: [], seeded: [], skipped: [], plan: p }) });
  assert.equal(collectFailures(out).length, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8'), 'mine');
  // A crashing runner is a failed round, not a crashed run.
  const crash = await runRounds(parseDownlevelArgs(['--seed', '1', '--rounds', '2']), { log: () => {}, run: async () => { throw new Error('no sandbox'); } });
  assert.equal(crash.failed, 2);
  assert.equal(crash.failures[0].id, 'runner-error');
});

test('#680 shrink: the tape must reproduce the same violation, not just the same id', async () => {
  const { shrinkPlan, sameViolation } = await import('../../scripts/fuzz-monkey-downlevel-qa.mjs');
  const plan = { ...buildDownlevelPlan({ seed: 1, platform: 'linux', pools }), walk: [{ action: 'uninstall', item: 'a' }, { action: 'status' }, { action: 'uninstall', item: 'b' }].map((x, i) => ({ i, ...x })) };
  // Every uninstall fails with the same id but names its own item.
  const run = async (p) => ({ violations: p.walk.filter((x) => x.action === 'uninstall').map((x) => ({ id: 'uninstall-left-binary', item: x.item, command: 'hm uninstall <id>' })) });
  const shrunk = await shrinkPlan(plan, { id: 'uninstall-left-binary', item: 'b', command: 'hm uninstall <id>' }, { run });
  assert.deepEqual(shrunk.walk.map((x) => x.item), ['b']);
  assert.ok(sameViolation({ id: 'x', item: 'a', command: 'c' }, { id: 'x', item: 'a', command: 'c' }));
  assert.ok(!sameViolation({ id: 'x', item: 'a', command: 'c' }, { id: 'x', item: 'b', command: 'c' }));
});

test('#680 collectFailures: nested reports merge; symlinked folders and junk are ignored', { skip: IS_WIN && 'symlinks need privileges on Windows' }, (t) => {
  const dir = tmp(t);
  const elsewhere = tmp(t);
  fs.mkdirSync(path.join(dir, 'fuzz-monkey-downlevel-linux', 'seed-1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fuzz-monkey-downlevel-linux', 'seed-1', 'failures.json'), JSON.stringify([failure(), { id: 3 }, null]));
  fs.writeFileSync(path.join(elsewhere, 'failures.json'), JSON.stringify([failure({ id: 'outside' })]));
  fs.symlinkSync(elsewhere, path.join(dir, 'link'));
  const got = collectFailures(dir);
  assert.deepEqual(got.map((f) => f.id), ['update-silent-noop']);
});

test('#680 CLI: help, usage errors, plan-only JSON, and a dry-run filing from records', async (t) => {
  const run = (args) => execFileP(process.execPath, [RUNNER, ...args], { maxBuffer: 8 << 20, timeout: 60_000 }).catch((e) => e);
  const help = await run(['--help']);
  assert.match(help.stdout, /--rounds <n\|infinite>/);
  const usage = await run(['--rounds', 'nope']);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /--rounds must be/);
  const plan = await run(['--seed', '11', '--plan-only', '--json']);
  const json = JSON.parse(plan.stdout);
  assert.equal(json.ok, true);
  assert.equal(json.results[0].plan.seed, 11);
  assert.equal(json.results[0].plan.target, TARGET_VERSION);

  const dir = tmp(t);
  fs.mkdirSync(path.join(dir, 'leg'), { recursive: true });
  const token = ['ghp', 'Q1w2E3r4T5y6U7i8O9p0A1s2D3f4G5h6J7k8'].join('_');
  fs.writeFileSync(path.join(dir, 'leg', 'failures.json'), JSON.stringify([failure({ detail: `boom ${token} at ${os.homedir()}/x` }), failure({ id: 'b' }), failure({ id: 'c' }), failure({ id: 'd' })]));
  const filed = await run(['--file-bugs-from', dir, '--dry-run-bugs', '--json']);
  assert.equal(filed.code ?? 0, 0, filed.stderr);
  const report = JSON.parse(filed.stdout).filing;
  assert.equal(report.dryRun, true);
  assert.equal(report.payloads.length, 3);
  assert.ok(!filed.stdout.includes(token), 'no token in the dry-run payloads');
  assert.ok(!filed.stdout.includes(os.homedir()), 'no home path in the dry-run payloads');
});

test('#680 CLI: GitHub refusing an issue fails the run', { skip: IS_WIN && 'POSIX gh stub' }, async (t) => {
  const dir = tmp(t);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  // A fake gh: no open issues, and every create is refused.
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\ncase "$2" in list) echo "[]" ;; *) echo "label not found" >&2; exit 1 ;; esac\n', { mode: 0o700 });
  fs.mkdirSync(path.join(dir, 'leg'));
  fs.writeFileSync(path.join(dir, 'leg', 'failures.json'), JSON.stringify([failure()]));
  const r = await execFileP(process.execPath, [RUNNER, '--file-bugs-from', path.join(dir, 'leg'), '--repo', 'o/r', '--json'], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` }, timeout: 60_000 }).catch((e) => e);
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).ok, false);
  assert.deepEqual(JSON.parse(r.stdout).filing.skipped.map((x) => x.reason), ['create-failed']);
});

test('#680/#727 workflow: scheduled hourly on all three OSes plus a no-brew container, with tapes, capped filing, and optional ledger publish', () => {
  const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'fuzz-monkey-downlevel.yml'), 'utf8');
  assert.match(yml, /cron: '17 \* \* \* \*'/);
  assert.match(yml, /workflow_dispatch:/);
  for (const os_ of ['ubuntu-latest', 'macos-latest', 'windows-latest']) assert.ok(yml.includes(`os: ${os_}`), os_);
  assert.match(yml, /image: node:26-bookworm-slim@sha256:[0-9a-f]{64}/);
  assert.match(yml, /--profile apt-only/);
  assert.match(yml, /--file-bugs-from "\$\{REPORTS\}" --repo "\$\{GITHUB_REPOSITORY\}" --max-issues 3/);
  assert.match(yml, /issues: write/);
  assert.match(yml, /^permissions:\n {2}contents: read$/m);
  assert.ok(!/\$\{\{\s*inputs\.[a-z_]+\s*\}\}"?\s*$/m.test(yml.split('\n').filter((l) => l.includes('run:')).join('\n')), 'no inputs expanded inside run scripts');
  assert.ok((yml.match(/if: always\(\)/g) || []).length >= 2, 'tapes upload even when a round fails');
});

test('#680 npm update confines the prefix and installs only the named package', async (t) => {
  const { classifyCommand } = await import('../../scripts/lib/fuzz-monkey-shim-runtime.mjs');
  const prefix = path.join(tmp(t), 'prefix with spaces');
  for (const args of [['--prefix', prefix], [`--prefix=${prefix}`]]) {
    assert.deepEqual(classifyCommand('npm', ['install', '-g', ...args, '@openai/codex@latest'], prefix), { op: 'install', keys: ['npm:@openai/codex'] });
  }
  assert.equal(classifyCommand('npm', ['install', '--prefix', path.dirname(prefix), 'codex'], prefix), null);
  assert.equal(classifyCommand('npm', ['install', '--prefix'], prefix), null);
});

test('#680 sandbox: a dropped manager that the host PATH still has gets a stub that runs nothing', { skip: IS_WIN && 'POSIX stub' }, async (t) => {
  const { hostResolves, writeBlockedStub } = await import('../../scripts/lib/downlevel-sandbox.mjs');
  const top = tmp(t);
  const hostDir = tmp(t);
  fs.writeFileSync(path.join(hostDir, 'cargo'), '#!/bin/sh\necho REAL\n', { mode: 0o700 });
  const shims = path.join(top, 'shims');
  fs.mkdirSync(shims);
  const sb = { top, env: { PATH: [shims, hostDir].join(path.delimiter) } };
  assert.ok(hostResolves(sb, 'cargo'));
  assert.ok(!hostResolves(sb, 'hm-fixture-manager-that-does-not-exist'));
  const stub = writeBlockedStub(shims, 'cargo');
  const r = await execFileP(stub, ['install', 'x']).catch((e) => e);
  assert.equal(r.code, 127);
  assert.match(r.stderr, /not available in this package-manager profile/);
  assert.ok(!String(r.stdout).includes('REAL'));
});

test('#680 output folders: a symlinked seed folder is refused, plan-only keeps old artifacts', async (t) => {
  const out = tmp(t);
  assert.doesNotThrow(() => ownedDir(path.join(out, 'missing')));
  fs.writeFileSync(path.join(out, 'file'), 'x');
  assert.throws(() => ownedDir(path.join(out, 'file')), /not a plain directory/);
  if (!IS_WIN) {
    const elsewhere = tmp(t);
    fs.writeFileSync(path.join(elsewhere, 'tape.json'), 'keep');
    fs.symlinkSync(elsewhere, path.join(out, 'seed-5'));
    await assert.rejects(runRounds(parseDownlevelArgs(['--seed', '5', '--out', out]), { log: () => {}, run: async () => ({ ok: true, violations: [], steps: [] }) }), /not a plain directory/);
    assert.equal(fs.readFileSync(path.join(elsewhere, 'tape.json'), 'utf8'), 'keep', 'nothing outside --out was removed');
  }
  const dir = path.join(out, 'seed-6');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'tape.json'), 'old failure');
  await runRounds(parseDownlevelArgs(['--seed', '6', '--plan-only', '--out', out]), { log: () => {} });
  assert.equal(fs.readFileSync(path.join(dir, 'tape.json'), 'utf8'), 'old failure');
  assert.ok(fs.existsSync(path.join(dir, 'plan.json')));
});

test('#680 failure records: only the shrunk violation points at the tape', () => {
  const plan = buildDownlevelPlan({ seed: 4, platform: 'linux', pools });
  const v1 = { step: 0, id: 'a', item: 'x', command: 'c', detail: 'd1' };
  const v2 = { step: 0, id: 'b', item: 'y', command: 'c', detail: 'd2' };
  const tape = { violation: v1, plan: { walk: [plan.walk[0]] } };
  const [r1, r2] = failureRecords({ plan, res: { violations: [v1, v2] }, tape, platform: 'linux', tapeFile: '/o/seed-4/tape.json' });
  assert.match(r1.replay, /--replay seed-4\/tape\.json/);
  assert.ok(!r2.replay.includes('--replay'));
  assert.match(r2.replay, /--seed 4 --profile/);
  assert.equal(r1.steps.length, 1);
});

test('#680 sandbox: destructive steps need an install record with existing local files', async (t) => {
  const { ownsInstall } = await import('../../scripts/lib/downlevel-sandbox.mjs');
  const top = fs.realpathSync(tmp(t));
  const sb = { top, fuzzMonkey: top };
  const file = path.join(top, 'installed');
  fs.writeFileSync(file, '');
  assert.equal(ownsInstall(sb, 'item'), false);
  for (const [files, expected] of [[[file], true], [[], false], [[process.execPath], false], [[file, file + '-missing'], false]]) {
    fs.writeFileSync(path.join(top, 'shim-installed.json'), JSON.stringify({ pkg: { id: 'item', files } }));
    assert.equal(ownsInstall(sb, 'item'), expected);
    assert.equal(ownsInstall(sb, 'another-item'), false);
  }
});

test('#680 sandbox: a failed version probe cannot prove the version', { skip: IS_WIN }, async (t) => {
  const { probeBin } = await import('../../scripts/lib/downlevel-sandbox.mjs');
  const top = fs.realpathSync(tmp(t));
  const dir = path.join(top, 'bin');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'fixture'), '#!/bin/sh\necho 9.8.7\nexit 1\n', { mode: 0o700 });
  assert.deepEqual(await probeBin({ top, shims: top, work: top, env: { PATH: dir } }, 'fixture'), { count: 1, version: null });
});

test('#680 sandbox: an npm fixture uses real Node even when PATH has a downlevel node', async (t) => {
  const { probeBin } = await import('../../scripts/lib/downlevel-sandbox.mjs');
  const { installNpmPackage } = await import('../../scripts/lib/fuzz-monkey-shim-runtime.mjs');
  const top = fs.realpathSync(tmp(t));
  const dir = path.join(top, 'bin with spaces');
  fs.mkdirSync(dir);
  const sb = { top, shims: top, work: top, env: { ...process.env, PATH: dir } };
  const previous = process.env.npm_config_prefix;
  try {
    process.env.npm_config_prefix = top;
    installNpmPackage('@test/fixture', { bins: ['cc'] }, { node: process.execPath, kind: 'utility', version: '1.2.3', binDir: dir });
  } finally {
    if (previous === undefined) delete process.env.npm_config_prefix;
    else process.env.npm_config_prefix = previous;
  }
  if (!IS_WIN) fs.writeFileSync(path.join(dir, 'node'), '#!/bin/sh\necho 0.1.2\n', { mode: 0o700 });
  else fs.writeFileSync(path.join(dir, 'node.cmd'), '@echo off\r\necho 0.1.2\r\n');
  assert.deepEqual(await probeBin(sb, 'cc'), { count: 1, version: '1.2.3' });
  if (IS_WIN) {
    fs.writeFileSync(path.join(dir, 'cc.cmd'), '@echo off\r\n"Z:\\missing\\node.exe" --version\r\n');
    assert.deepEqual(await probeBin(sb, 'cc'), { count: 1, version: null });
  }
});

test('#825 shims: installing a PM prerequisite writes a pm-mode shim, clears its blocked stub, and runs downstream installs', async (t) => {
  const { probeBin, writeBlockedStub } = await import('../../scripts/lib/downlevel-sandbox.mjs');
  const { SHIM_RUNTIME, setShimFaults, writeShimConfig } = await import('../../scripts/lib/fuzz-monkey-sandbox.mjs');
  const { writePmShims } = await import('../../scripts/lib/fuzz-monkey-shim-runtime.mjs');
  const top = fs.realpathSync(tmp(t));
  const shims = path.join(top, 'shims');
  const wingetBin = path.join(top, 'winget-bin');
  const localBin = path.join(top, 'local-bin');
  const chaos = path.join(top, 'chaos');
  const offPath = path.join(top, 'offpath');
  for (const d of [shims, wingetBin, localBin, chaos, offPath]) fs.mkdirSync(d, { recursive: true });
  const sb = {
    top,
    shims,
    work: top,
    fuzzMonkey: chaos,
    offPath,
    shimConfig: path.join(chaos, 'shim-config.json'),
    shimFaults: path.join(chaos, 'shim-faults.json'),
    binDirByPm: { winget: wingetBin, uv: localBin, default: localBin },
    env: {
      ...process.env,
      PATH: [shims, wingetBin, localBin, path.dirname(process.execPath)].join(path.delimiter),
      HM_SANDBOX_ROOT: top,
      HM_FUZZ_MONKEY_SHIM_CONFIG: path.join(chaos, 'shim-config.json'),
      HM_FUZZ_MONKEY_SHIM_FAULTS: path.join(chaos, 'shim-faults.json'),
    },
  };
  writeShimConfig(sb, {
    'winget:astral-sh.uv': { id: 'util-uv', kind: 'utility', bins: ['uv'] },
    'uv:gitingest': { id: 'util-gitingest', kind: 'utility', bins: ['gitingest'] },
  });
  setShimFaults(sb, {});
  const runPmDirect = (argv) => execFileP(process.execPath, [SHIM_RUNTIME, 'pm', ...argv], { env: sb.env });

  // Seed gitingest downlevel at 9.8.6, then block uv in shims/ (as winget-only does when host has uv).
  const cfg = JSON.parse(fs.readFileSync(sb.shimConfig, 'utf8'));
  fs.writeFileSync(sb.shimConfig, JSON.stringify({ ...cfg, pins: { 'util-gitingest': '9.8.6' } }, null, 2));
  await runPmDirect(['uv', 'tool', 'install', 'gitingest']);
  fs.writeFileSync(sb.shimConfig, JSON.stringify(cfg, null, 2));
  assert.deepEqual(await probeBin(sb, 'gitingest'), { count: 1, version: '9.8.6' });

  const blockedUv = writeBlockedStub(shims, 'uv');
  const liveWinget = writePmShims(shims, ['winget'], { node: process.execPath, runtime: SHIM_RUNTIME })[0];
  assert.ok(fs.existsSync(blockedUv));

  // Step 1: winget installs prerequisite util-uv.
  await runPmDirect(['winget', 'install', '--id', 'astral-sh.uv', '-e']);
  const uvLauncher = path.join(wingetBin, IS_WIN ? 'uv.cmd' : 'uv');
  assert.ok(fs.existsSync(uvLauncher), 'uv launcher written into wingetBin');
  assert.match(fs.readFileSync(uvLauncher, 'utf8'), /\bpm\s+(?:'uv'|uv)(?=\s)/, 'uv launcher must run in pm mode');
  assert.equal(fs.existsSync(blockedUv), false, 'blocked uv stub in shims/ must be removed');
  assert.equal(fs.existsSync(liveWinget), true, 'live shims in shims/ must stay untouched');
  assert.deepEqual(await probeBin(sb, 'uv'), { count: 1, version: TARGET_VERSION });

  // Step 2: executing the installed uv launcher installs gitingest at TARGET_VERSION.
  if (IS_WIN) {
    const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    await execFileP(cmd, ['/d', '/v:off', '/c', '.\\uv.cmd', 'tool', 'install', 'gitingest'], { cwd: wingetBin, env: sb.env });
  } else {
    await execFileP(uvLauncher, ['tool', 'install', 'gitingest'], { env: sb.env });
  }
  assert.deepEqual(await probeBin(sb, 'gitingest'), { count: 1, version: TARGET_VERSION }, 'the installed uv launcher must update gitingest');
});

test('#825 shims: removeBlockedShimStub enforces sandbox bounds and offpath/partial faults preserve stubs', async (t) => {
  const { writeBlockedStub } = await import('../../scripts/lib/downlevel-sandbox.mjs');
  const { SHIM_RUNTIME, setShimFaults, writeShimConfig } = await import('../../scripts/lib/fuzz-monkey-sandbox.mjs');
  const { SHIM_PM_BINS, classifyCommand, removeBlockedShimStub, writePmShims } = await import('../../scripts/lib/fuzz-monkey-shim-runtime.mjs');
  for (const pm of SHIM_PM_BINS) {
    assert.deepEqual(classifyCommand(pm, ['--version']), { op: 'query', keys: [], query: 'version' }, `${pm} --version`);
    assert.deepEqual(classifyCommand(pm, ['-V']), { op: 'query', keys: [], query: 'version' }, `${pm} -V`);
  }

  const top = fs.realpathSync(tmp(t));
  const outside = fs.realpathSync(tmp(t));
  const shims = path.join(top, 'shims');
  const wingetBin = path.join(top, 'winget-bin');
  const chaos = path.join(top, 'chaos');
  const offPath = path.join(top, 'offpath');
  for (const d of [shims, wingetBin, chaos, offPath]) fs.mkdirSync(d, { recursive: true });

  // Non-PM names, relative paths, non-stub files, and paths outside HM_SANDBOX_ROOT are never deleted.
  const outsideStub = writeBlockedStub(outside, 'uv');
  const realShim = writePmShims(shims, ['cargo'], { node: process.execPath, runtime: SHIM_RUNTIME })[0];
  const prevRoot = process.env.HM_SANDBOX_ROOT;
  try {
    process.env.HM_SANDBOX_ROOT = top;
    assert.equal(removeBlockedShimStub('relative/shims', 'uv'), false);
    assert.equal(removeBlockedShimStub(shims, '../uv'), false);
    assert.equal(removeBlockedShimStub(shims, 'gitingest'), false);
    assert.equal(removeBlockedShimStub(shims, 'cargo'), false, 'live pm shim without blocked marker stays');
    assert.equal(removeBlockedShimStub(outside, 'uv'), false, 'blocked stub outside HM_SANDBOX_ROOT stays');
  } finally {
    if (prevRoot === undefined) delete process.env.HM_SANDBOX_ROOT;
    else process.env.HM_SANDBOX_ROOT = prevRoot;
  }
  assert.ok(fs.existsSync(realShim));
  assert.ok(fs.existsSync(outsideStub));

  // offpath and partial faults must leave the blocked stub in shims/ intact.
  const sb = {
    top,
    shims,
    fuzzMonkey: chaos,
    offPath,
    shimConfig: path.join(chaos, 'shim-config.json'),
    shimFaults: path.join(chaos, 'shim-faults.json'),
    binDirByPm: { winget: wingetBin, default: wingetBin },
  };
  writeShimConfig(sb, { 'winget:astral-sh.uv': { id: 'util-uv', kind: 'utility', bins: ['uv'] } });
  const env = { ...process.env, HM_SANDBOX_ROOT: top, HM_FUZZ_MONKEY_SHIM_CONFIG: sb.shimConfig, HM_FUZZ_MONKEY_SHIM_FAULTS: sb.shimFaults };
  const blockedUv = writeBlockedStub(shims, 'uv');
  for (const fault of ['offpath', 'partial']) {
    setShimFaults(sb, { 'util-uv': fault });
    await execFileP(process.execPath, [SHIM_RUNTIME, 'pm', 'winget', 'install', '--id', 'astral-sh.uv', '-e'], { env });
    assert.ok(fs.existsSync(blockedUv), `${fault} fault must keep blocked uv stub`);
  }
  assert.equal(fs.statSync(path.join(wingetBin, IS_WIN ? 'uv.cmd' : 'uv')).size, 0, 'partial fault leaves empty launcher');
});

// ---------------------------------------------------------------------------------------------
// Real sandbox rounds (the real hm CLI against fake package managers)

const E2E = { timeout: 300_000, skip: IS_WIN && 'covered by fuzz-monkey-downlevel.yml on windows-latest' };

test('#680 e2e: a seeded round passes, and its sandbox is destroyed with the host unchanged', E2E, async (t) => {
  const { runDownlevelPlan } = await import('../../scripts/lib/downlevel-walk.mjs');
  const { hostManifest } = await import('../../scripts/lib/fuzz-monkey-sandbox.mjs');
  const parent = tmp(t);
  const host = hostManifest();
  // Exercise cleanup with an explicit fixture target regardless of other harnesses on this host.
  const plan = { ...buildDownlevelPlan({ seed: 3, platform: process.platform, pools, steps: 8 }),
    harnesses: [{ id: 'codex', from: '1.2.3' }, { id: 'gemini', from: '2.3.4' }],
    walk: [{ i: 0, action: 'update-one', item: 'codex' }, { i: 1, action: 'status' }] };
  const res = await runDownlevelPlan(plan, { parent });
  assert.deepEqual(res.violations, []);
  assert.ok(res.seeded.length >= 2, 'the round seeded downlevel items');
  assert.ok(res.seeded.every((s) => compareSemver(s.from, TARGET_VERSION) < 0));
  assert.equal(res.teardown.ok, true);
  assert.deepEqual(fs.readdirSync(parent), [], 'zero state carries over: the sandbox is gone');
  assert.deepEqual(hostManifest(), host);
});

test('#680 e2e: batch and single updates advance outdated harnesses, record backups, and converge skills', E2E, async (t) => {
  const { runDownlevelPlan } = await import('../../scripts/lib/downlevel-walk.mjs');
  const base = buildDownlevelPlan({ seed: 1, platform: process.platform, pools });
  const plan = {
    ...base,
    env: { ...base.env, profile: 'npm-only' },
    harnesses: [{ id: 'codex', from: '1.2.3' }, { id: 'gemini', from: '0.4.0' }, { id: 'claude', from: '2.0.1' }],
    items: [{ id: 'util-ccusage', kind: 'utility', from: '0.1.0' }, { id: 'mcp-memory', kind: 'mcp', from: '1.0.0' }],
    skills: [{ name: 'fuzz-monkey-drift-1-0', copies: [{ scope: '.claude/skills', version: '1.0.0' }, { scope: '.agents/skills', version: '3.1.0' }, { scope: '.codex/skills', version: '2.0.0' }] }],
    walk: [{ action: 'update-one', item: 'gemini' }, { action: 'update-all' }, { action: 'reinstall', item: 'util-ccusage' }, { action: 'sync' }, { action: 'undo' }, { action: 'status' }].map((s, i) => ({ i, ...s })),
  };
  const log = [];
  const res = await runDownlevelPlan(plan, { parent: tmp(t), log: (l) => log.push(l) });
  assert.deepEqual(res.violations, [], log.join('\n'));
  assert.deepEqual(res.seeded.map((s) => s.id).sort(), ['claude', 'codex', 'gemini', 'mcp-memory', 'util-ccusage']);
  const update = res.steps.find((s) => s.label === 'update-all');
  // Both ccusage and mcp-memory need the blocked npm registry. The batch still updates the harnesses.
  const batch = update.commands.find((c) => c.args[0] === 'update' && c.args[1] === '--all');
  assert.equal(batch.code, 1);
  assert.equal(batch.failedUpdates, 0);
  assert.deepEqual(batch.failedKinds, ['utility', 'mcp']);
});

test('#680 e2e: a self-updater that silently does nothing fails the round', E2E, async (t) => {
  const { runDownlevelPlan } = await import('../../scripts/lib/downlevel-walk.mjs');
  // A foreign runtime can fail the seed checks before the faulty self-updater runs.
  const plan = {
    ...buildDownlevelPlan({ seed: 1, platform: process.platform, pools, profile: 'npm-only', runtimeProfile: 'none' }),
    harnesses: [{ id: 'claude', from: '1.2.3' }],
    items: [],
    skills: [],
    faults: { claude: 'noop' },
    walk: [{ i: 0, action: 'update-one', item: 'claude' }],
  };
  const parent = tmp(t);
  const res = await runDownlevelPlan(plan, { parent });
  assert.deepEqual(res.foreignSeeded, []);
  assert.deepEqual(res.violations.map((v) => v.id), ['update-silent-noop'], JSON.stringify(res.violations));
  assert.equal(res.violations[0].item, 'claude');
  assert.equal(res.violations[0].command, 'hm update <id>');
  assert.deepEqual(fs.readdirSync(parent), [], 'a failing round is torn down too');
});

test('#680 e2e: the apt-only profile leaves no brew or winget on PATH, and native managers stay off', E2E, async (t) => {
  const { createDownlevelSandbox, destroySandbox, seedEnvironment } = await import('../../scripts/lib/downlevel-sandbox.mjs');
  const { runHm } = await import('../../scripts/lib/fuzz-monkey-sandbox.mjs');
  const base = buildDownlevelPlan({ seed: 2, platform: 'linux', pools, profile: 'apt-only' });
  const plan = { ...base, harnesses: [{ id: 'codex', from: '1.0.0' }], items: [], skills: [] };
  const sb = createDownlevelSandbox(plan, { parent: tmp(t) });
  try {
    const disc = await runHm(sb, ['discover', '--limit', 'all', '--json']);
    const seeded = await seedEnvironment(sb, plan, disc.json);
    assert.deepEqual(seeded.seeded.map((s) => s.id), ['codex']);
    const shims = fs.readdirSync(sb.shims).map((n) => n.replace(/\.cmd$/i, '')).sort();
    // Dropped managers the host PATH still has (say /usr/bin/cargo) get a refusing stub instead.
    assert.deepEqual(shims, [...PM_PROFILES['apt-only'].pms, ...seeded.blocked].sort());
    for (const pm of seeded.blocked) {
      const r = await execFileP(path.join(sb.shims, pm), ['--version']).catch((e) => e);
      assert.equal(r.code, 127, `${pm} stub must refuse`);
    }
    assert.ok(sb.env.HM_SANDBOX_ROOT, 'hm disables apt/dnf/pacman/apk and absolute-path brew in a sandbox');
    const status = await runHm(sb, ['status', '--json']);
    const codex = statusById(status.json).get('codex');
    assert.equal(codex.installedVersion, '1.0.0');
    assert.equal(codex.latestVersion, TARGET_VERSION);
    assert.equal(codex.updateStatus, 'outdated');
  } finally {
    assert.equal(destroySandbox(sb).ok, true);
  }
});

test('#680 e2e: a platform that can seed no planned harness falls back to an npm harness', E2E, async (t) => {
  const { runDownlevelPlan } = await import('../../scripts/lib/downlevel-walk.mjs');
  const base = buildDownlevelPlan({ seed: 2, platform: process.platform, pools });
  const plan = { ...base, harnesses: [{ id: 'no-such-harness', from: '1.0.0' }], items: [], skills: [],
    walk: [{ i: 0, action: 'update-one', item: 'no-such-harness' }] };
  const res = await runDownlevelPlan(plan, { parent: tmp(t) });
  assert.deepEqual(res.violations, []);
  assert.deepEqual(res.seeded.map((s) => s.id), ['codex']);
  assert.deepEqual(res.skipped.map((s) => s.id), ['no-such-harness']);
  assert.ok(res.steps[0].commands.some((c) => c.args.join(' ') === 'update codex --json' && c.code === 0));
});

test('#680 e2e: items the round did not install are only ever dry-run uninstalled', E2E, async (t) => {
  const { runDownlevelPlan } = await import('../../scripts/lib/downlevel-walk.mjs');
  const base = buildDownlevelPlan({ seed: 1, platform: process.platform, pools });
  const plan = { ...base, harnesses: [{ id: 'codex', from: '1.0.0' }], items: [], skills: [], walk: [{ i: 0, action: 'uninstall', item: 'util-ccusage' }, { i: 1, action: 'reinstall', item: 'util-ccusage' }] };
  const res = await runDownlevelPlan(plan, { parent: tmp(t) });
  assert.deepEqual(res.violations, []);
  const args = res.steps.flatMap((s) => s.commands.map((c) => c.args.join(' ')));
  assert.ok(args.includes('uninstall util-ccusage --dry-run --json'), args.join('\n'));
  assert.ok(args.includes('install util-ccusage --dry-run --json'), args.join('\n'));
});

test('#1163 Windows custom npm prefix shims resolve npm ownership and downlevel actionability', async (t) => {
  const { formatWindowsNpmCmdShim } = await import('../../scripts/lib/fuzz-monkey-shim-runtime.mjs');
  const { resolveWindowsNpmNodeShim } = await import('../../src/updater.js');
  const { buildUtilityUpdateAction, classifyUtilitySource } = await import('../../src/utilities.js');
  const { checkSeededDownlevelActionability } = await import('../../scripts/lib/fuzz-monkey-oracle.mjs');

  const root = fs.realpathSync.native(tmp(t));
  const prefix = path.join(root, 'sändbox-沙箱', 'custom npm prefix');
  const appDataNpmDir = path.join(root, 'AppData', 'Roaming', 'npm');
  fs.mkdirSync(prefix, { recursive: true });
  fs.mkdirSync(appDataNpmDir, { recursive: true });

  const onDrive = (dir) => (IS_WIN ? dir : `Z:${dir}`);
  if (!IS_WIN) {
    const stat = fs.statSync;
    t.mock.method(fs, 'statSync', (file, ...args) =>
      stat(typeof file === 'string' && file.startsWith('Z:/') ? file.slice(2) : file, ...args)
    );
  }

  const cases = [
    { id: 'util-skills-cli', npmPkg: 'skills', bin: 'skills', version: '8.17.5' },
    { id: 'util-tokenade', npmPkg: '@tokenade/cli', bin: 'tokenade', version: '1.2.3' },
  ];

  for (const c of cases) {
    const pkgDir = path.join(prefix, 'node_modules', ...c.npmPkg.split('/'));
    const scriptPath = path.join(pkgDir, 'bin', `${c.bin}.js`);
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(scriptPath, '');
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: c.npmPkg, version: c.version, bin: { [c.bin]: `bin/${c.bin}.js` } })
    );

    const shimPath = path.join(prefix, `${c.bin}.cmd`);
    const shimBody = formatWindowsNpmCmdShim(path.relative(prefix, scriptPath));
    assert.ok(shimBody.includes('SET "dp0=%~dp0"'), `${c.id}: quotes dp0 assignment`);
    fs.writeFileSync(shimPath, shimBody);

    assert.equal(resolveWindowsNpmNodeShim(shimPath), scriptPath, `${c.id}: exec shim resolves`);
    assert.equal(resolveWindowsNpmNodeShim(shimPath, fs, { forOwnership: true }), scriptPath, `${c.id}: owner shim resolves`);

    const source = classifyUtilitySource(shimPath, prefix, true, appDataNpmDir, {
      platform: 'win32',
      npmPkg: c.npmPkg,
      env: { npm_config_prefix: onDrive(prefix) },
    });
    assert.equal(source, 'npm', `${c.id}: custom npm prefix classifies as npm`);

    const catalogUtil = registry.utilities.find((u) => u.id === c.id);
    assert.ok(catalogUtil, `${c.id} exists in catalog`);
    const updateAction = buildUtilityUpdateAction(catalogUtil, source, { platform: 'win32', activePath: shimPath });
    assert.deepEqual(updateAction, {
      cmd: 'npm',
      args: ['install', '-g', `${c.npmPkg}@latest`],
      label: `npm install -g ${c.npmPkg}@latest`,
    });

    const violations = checkSeededDownlevelActionability({
      seeded: [{ id: c.id, kind: 'utility', from: c.version }],
      statusJson: {
        harnesses: [],
        utilities: [
          {
            id: c.id,
            installed: true,
            version: c.version,
            latestVersion: TARGET_VERSION,
            outdated: true,
            updateAction,
            updateGuidance: null,
          },
        ],
      },
      target: TARGET_VERSION,
      platform: 'win32',
      isCommandAvailable: (cmd) => ['npm', 'winget'].includes(String(cmd).toLowerCase()),
    });
    assert.deepEqual(violations, [], `${c.id}: zero downlevel-not-actionable violations`);
  }

  // Negative security check: non-standard hardcoded Node wrappers remain rejected.
  const customShimPath = path.join(prefix, 'skills-custom.cmd');
  const skillsScript = path.join(prefix, 'node_modules', 'skills', 'bin', 'skills.js');
  fs.writeFileSync(
    customShimPath,
    `@ECHO off\r\nSETLOCAL\r\n"C:\\node\\node.exe" "%~dp0\\node_modules\\skills\\bin\\skills.js" %*\r\n`
  );
  assert.equal(resolveWindowsNpmNodeShim(customShimPath), null);
  assert.equal(
    classifyUtilitySource(customShimPath, prefix, true, appDataNpmDir, {
      platform: 'win32',
      npmPkg: 'skills',
      env: { npm_config_prefix: onDrive(prefix) },
    }),
    'PATH'
  );
  assert.ok(fs.existsSync(skillsScript));
});

test('#1163 shim runtime fake downlevel node dispatches confined npm bin scripts in-process', async (t) => {
  const shimRuntime = path.join(ROOT, 'scripts', 'lib', 'fuzz-monkey-shim-runtime.mjs');
  const root = fs.realpathSync.native(tmp(t));
  const sandbox = path.join(root, 'sandbox');
  const outside = path.join(root, 'outside');
  const pkgDir = path.join(sandbox, 'custom npm prefix', 'node_modules', 'skills');
  const scriptPath = path.join(pkgDir, 'bin', 'skills.js');
  const outsidePkgDir = path.join(outside, 'node_modules', 'skills');
  const outsideScript = path.join(outsidePkgDir, 'bin', 'skills.js');

  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.mkdirSync(path.dirname(outsideScript), { recursive: true });
  fs.writeFileSync(scriptPath, '');
  fs.writeFileSync(outsideScript, '');
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'skills', kind: 'utility', version: '8.17.5' }));
  fs.writeFileSync(path.join(outsidePkgDir, 'package.json'), JSON.stringify({ name: 'skills', kind: 'utility', version: '1.2.3' }));

  const env = { ...process.env, HM_SANDBOX_ROOT: sandbox };
  const nodeSelf = await execFileP(process.execPath, [shimRuntime, 'bin', 'utility', 'node', '22.1.0', '--version'], { env });
  assert.equal(nodeSelf.stdout.trim(), '22.1.0');

  const confined = await execFileP(process.execPath, [shimRuntime, 'bin', 'utility', 'node', '22.1.0', scriptPath, '--version'], { env });
  assert.equal(confined.stdout.trim(), '8.17.5');

  const escaped = await execFileP(process.execPath, [shimRuntime, 'bin', 'utility', 'node', '22.1.0', outsideScript, '--version'], { env });
  assert.equal(escaped.stdout.trim(), '22.1.0');

  const missingScript = path.join(pkgDir, 'bin', 'missing.js');
  const missingRes = await execFileP(process.execPath, [shimRuntime, 'bin', 'utility', 'node', '22.1.0', missingScript, '--version'], { env }).catch((e) => e);
  assert.equal(missingRes.code, 1);

  // Manifest directly under sandbox parent or symlinked outside must never dispatch.
  const directBinScript = path.join(sandbox, 'bin', 'skills.js');
  fs.mkdirSync(path.dirname(directBinScript), { recursive: true });
  fs.writeFileSync(directBinScript, '');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'skills', kind: 'utility', version: '6.6.6' }));
  const parentManifest = await execFileP(process.execPath, [shimRuntime, 'bin', 'utility', 'node', '22.1.0', directBinScript, '--version'], { env });
  assert.equal(parentManifest.stdout.trim(), '22.1.0');
});

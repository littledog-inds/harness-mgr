import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDefaultToolHandlers,
  createMcpServer,
  validateSchemaValue,
  MCP_WRITE_TOOL_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
  projectDiscoverRecord,
} from '../../src/mcp-server.js';
import { MCP_DOCTOR_FIX_KINDS, MCP_WRITE_TOOL_DEFINITIONS as MCP_WRITE_TOOL_DEFINITIONS__2 } from '../../src/mcp-server-tools.js';
import { evaluateMcpCoverage, invalidProbes } from '../../scripts/lib/mcp-e2e-coverage.mjs';
import fs from 'node:fs';
import { getKnownInstallDirs } from '../../src/scanner.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { loadBundledRegistry } from '../../src/registry.js';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { scanEcosystem, groupMcpServers } from '../../src/ecosystem.js';
import { getEcosystemItems, buildEcosystemMasterPanel, buildEcosystemInspectorPanel } from '../../src/tui/ecosystem.js';
import { stripAnsi, icons } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

describe('mcp-doctor-fix-skill-override-584', () => {
// #584: `hm_doctor_fix` resolves `skill-override` drift over MCP, only when named with `kind`,
// only for copies that are identical or strictly older, with structuredContent parity and
// redacted paths. The live coverage is in scripts/e2e-mcp-smoke.mjs.


const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOME = '/home/tester';
const callReq = (id, name, args = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

const driftItem = (name) => ({ key: `skill-override:${name}`, kind: 'skill-override', title: `Skill drift ${name}` });

/** A `planSkillDrift`-shaped plan; `older: false` models an equal-version local edit. */
function skillPlan(name, { older = true, status = 'planned', needsSource = false } = {}) {
  return {
    ok: true,
    status,
    ...(needsSource ? { needsSource: true, reason: 'not older' } : {}),
    kind: 'skill-override',
    key: `skill-override:${name}`,
    title: `Resolve skill drift ${name}`,
    fixTier: 'confirm-with-diff',
    skillName: name,
    needsConfirmation: !older,
    summary: `Skill ${name}: replace with a symlink to ${HOME}/.agents/skills/${name} (1.2.0) in 1 copy`,
    canonical: { scope: 'Universal', scopeId: 'agents', path: `${HOME}/.agents/skills/${name}`, version: '1.2.0' },
    targets: [
      {
        dir: `${HOME}/.claude/skills/${name}`,
        path: `${HOME}/.claude/skills/${name}`,
        scopeId: 'claude',
        version: older ? '1.0.0' : '1.2.0',
        identical: false,
        olderVersion: older,
        newerVersion: false,
      },
    ],
    diffText: `=== claude (1.0.0) -> agents (1.2.0)\n--- a/SKILL.md\n+++ b/SKILL.md\n-old\n+new`,
    previewLines: [`Canonical: ${HOME}/.agents/skills/${name}`],
  };
}

function setup({ items, plans, tier1Bundle } = {}) {
  const calls = { plan: [], planBatch: [], apply: [], backup: [] };
  const modules = {
    ecosystemShared: { isRemoteOrWslUncPath: () => false, resolveLocalPathSafe: (p) => ({ ok: true, path: p, isDirectory: true }) },
    ecosystem: { scanEcosystemAsync: async () => ({}) },
    registry: { getActiveRegistry: () => ({ source: 'bundled' }) },
    scanner: { scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }), scanLeftoverArtifacts: () => [] },
    doctorWorker: { runDoctorDiagnosticsAsync: async () => ({ items }) },
    doctor: { isTrustedStaleLockPath: () => true },
    doctorFixers: {
      planDoctorFix: async (item, opts) => {
        calls.plan.push({ item, opts });
        if (plans[item.key] instanceof Error) throw plans[item.key];
        return plans[item.key];
      },
      planDoctorFixes: async (diagnostics, opts) => {
        calls.planBatch.push(opts);
        return tier1Bundle || { tier1: [], tier2: [], skipped: [], failed: [] };
      },
      applyDoctorFix: async (plan) => {
        calls.apply.push(plan);
        return { ...plan, ok: true, status: 'applied', backupId: 'skill-snap', message: `${plan.summary} (backup: skill-snap)` };
      },
    },
    backup: {
      createBackupSnapshotAsync: async (opts) => {
        calls.backup.push(opts);
        return { ok: true, snapshot: { id: 'mcp-snap' } };
      },
    },
  };
  const handlers = createDefaultToolHandlers({
    loadModule: async (key) => {
      if (!modules[key]) throw new Error(`unexpected module load: ${key}`);
      return modules[key];
    },
    loadConfig: () => ({ customHarnesses: [] }),
    getCwd: () => REPO_ROOT,
  });
  const call = async (args) => {
    const server = createMcpServer({ toolHandlers: handlers, homeDir: HOME, allowWrite: true });
    const res = (await server.handleMessage(callReq(1, 'hm_doctor_fix', args))).result;
    assert.equal(res.isError, false, res.content?.[0]?.text);
    assert.deepEqual(JSON.parse(res.content[0].text), res.structuredContent, 'text and structuredContent match');
    return res.structuredContent;
  };
  return { calls, call };
}

test('#584: skill-override is a selectable hm_doctor_fix kind', () => {
  assert.ok(MCP_DOCTOR_FIX_KINDS.includes('skill-override'));
  const schema = MCP_WRITE_TOOL_DEFINITIONS.find((t) => t.name === 'hm_doctor_fix').inputSchema;
  assert.equal(validateSchemaValue({ kind: 'skill-override', dryRun: true }, schema).ok, true);
  assert.equal(validateSchemaValue({ kind: 'skill-duplicate' }, schema).ok, false, 'other Tier 2 kinds stay closed');
});

test('#584: dry run plans the strictly-older copy, skips the local edit, and redacts paths', async () => {
  const { calls, call } = setup({
    items: [driftItem('pdf'), driftItem('notes'), { key: 'a', kind: 'auth-perms' }],
    plans: { 'skill-override:pdf': skillPlan('pdf'), 'skill-override:notes': skillPlan('notes', { older: false, status: 'skipped', needsSource: true }) },
  });
  const body = await call({ dryRun: true, kind: 'skill-override' });
  assert.equal(body.mode, 'dry-run');
  assert.equal(body.backupId, null);
  assert.equal(calls.backup.length, 0, 'a dry run takes no backup');
  assert.equal(calls.apply.length, 0);
  assert.equal(calls.planBatch.length, 0, 'the Tier 1 planner is not used for skill-override');
  assert.deepEqual(calls.plan.map((c) => c.item.key), ['skill-override:pdf', 'skill-override:notes'], 'only skill-override findings are planned');
  assert.equal(calls.plan[0].opts.strategy, 'link');
  assert.equal(calls.plan[0].opts.confirmAmbiguous, undefined, 'ambiguity is never confirmed on the caller\'s behalf');

  assert.equal(body.summary.planned, 1);
  const [pdf] = body.planned;
  assert.equal(pdf.skillName, 'pdf');
  assert.deepEqual(pdf.canonical, { scopeId: 'agents', version: '1.2.0' });
  assert.deepEqual(pdf.targets, [{ scopeId: 'claude', version: '1.0.0', identical: false, olderVersion: true }]);
  assert.match(pdf.diffText, /^=== claude/);
  const notes = body.skipped.find((r) => r.skillName === 'notes');
  assert.match(notes.reason, /local edits/);
  const text = JSON.stringify(body);
  assert.equal(text.includes(HOME), false, `home is redacted: ${text.slice(0, 300)}`);
  assert.equal(text.includes('"dir"'), false, 'raw target directories are not projected');
});

test('#584: apply relinks only safe plans and reports the resolver backup as the only one (#644)', async () => {
  const unsafe = { ...skillPlan('mislabelled'), needsConfirmation: true };
  const { calls, call } = setup({
    items: [driftItem('pdf'), driftItem('mislabelled'), driftItem('newer')],
    plans: {
      'skill-override:pdf': skillPlan('pdf'),
      'skill-override:mislabelled': unsafe,
      'skill-override:newer': {
        ...skillPlan('newer'),
        targets: [{ scopeId: 'claude', version: '9.0.0', identical: false, olderVersion: false, newerVersion: true }],
      },
    },
  });
  const body = await call({ kind: 'skill-override' });
  assert.equal(body.mode, 'apply');
  // #644: the skill resolver's own backup is the single backup; no whole-store snapshot first.
  assert.equal(body.backupId, 'skill-snap');
  assert.equal(calls.backup.length, 0);
  assert.deepEqual(calls.apply.map((p) => p.skillName), ['pdf'], 'a planned record that needs confirmation is re-checked and refused');
  assert.equal(body.applied[0].backupId, 'skill-snap');
  assert.deepEqual(body.skipped.map((r) => r.skillName).sort(), ['mislabelled', 'newer']);
});

test('#584: without kind, skill drift stays skipped with a pointer to kind "skill-override"', async () => {
  const { calls, call } = setup({
    items: [driftItem('pdf')],
    plans: {},
    tier1Bundle: {
      tier1: [],
      tier2: [],
      skipped: [{ status: 'skipped', key: 'skill-override:pdf', kind: 'skill-override', fixTier: 'confirm-with-diff', reason: 'Skipped Tier 2 fix because --safe-only is active' }],
      failed: [],
    },
  });
  const body = await call({ dryRun: true });
  assert.equal(calls.plan.length, 0);
  assert.equal(calls.planBatch[0].safeOnly, true);
  assert.match(body.skipped[0].reason, /kind "skill-override"/);
});

test('#584: a planner exception becomes a failed record, not a crash', async () => {
  const { call } = setup({ items: [driftItem('pdf')], plans: { 'skill-override:pdf': new Error('tree too large') } });
  const body = await call({ dryRun: true, kind: 'skill-override' });
  assert.equal(body.ok, false);
  assert.equal(body.summary.planned, 0);
  assert.equal(body.failed[0].key, 'skill-override:pdf');
  assert.match(body.failed[0].error, /tree too large/);
});
});

describe('mcp-e2e-coverage-554', () => {
const MCP_WRITE_TOOL_DEFINITIONS = MCP_WRITE_TOOL_DEFINITIONS__2;

/**
 * #554: the schema-driven coverage guard and invalid-argument generator used by
 * `scripts/e2e-mcp-smoke.mjs`.
 */


const tool = (name, properties = {}, required) => ({
  name,
  inputSchema: { type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false },
});
const SAMPLE = [
  tool('t_bare'),
  tool(
    't_opts',
    {
      flag: { type: 'boolean' },
      mode: { type: 'string', enum: ['a', 'b'] },
      limit: { type: 'integer', minimum: 1, maximum: 9 },
      id: { type: 'string', minLength: 1, maxLength: 4 },
    },
    ['id']
  ),
];
const FULL = [
  { name: 't_bare', args: {} },
  { name: 't_opts', args: { id: 'x', flag: true, mode: 'a', limit: 1 } },
  { name: 't_opts', args: { id: 'x', flag: false, mode: 'b', limit: 9 } },
];

test('#554: complete coverage reports nothing', () => {
  assert.deepEqual(evaluateMcpCoverage(SAMPLE, FULL, {}), []);
});

test('#554: an uncalled tool, property, enum value, boolean branch, or integer bound fails', () => {
  assert.deepEqual(evaluateMcpCoverage(SAMPLE, [{ name: 't_opts', args: { id: 'x', flag: true, mode: 'a', limit: 5 } }], {}), [
    'uncovered: t_bare',
    'uncovered: t_opts.flag=false',
    'uncovered: t_opts.mode=b',
    'uncovered: t_opts.limit=1',
    'uncovered: t_opts.limit=9',
  ]);
});

test('#554: a new tool or parameter cannot ship without a case', () => {
  const grown = [...SAMPLE, tool('t_new')];
  grown[1] = tool('t_opts', { ...SAMPLE[1].inputSchema.properties, fresh: { type: 'string' } }, ['id']);
  assert.deepEqual(evaluateMcpCoverage(grown, FULL, {}), ['uncovered: t_opts.fresh', 'uncovered: t_new']);
});

test('#554: a justified skip covers a property and its branches; stale or empty skips fail', () => {
  const cases = [FULL[0], { name: 't_opts', args: { id: 'x', mode: 'a', limit: 1 } }, { name: 't_opts', args: { id: 'x', limit: 9 } }];
  const reason = 'needs a live host probe that CI cannot provide';
  assert.deepEqual(evaluateMcpCoverage(SAMPLE, cases, { 't_opts.flag': reason, 't_opts.mode=b': reason }), []);
  assert.deepEqual(evaluateMcpCoverage(SAMPLE, FULL, { 't_opts.gone': reason }), ['stale skip: t_opts.gone']);
  assert.deepEqual(evaluateMcpCoverage(SAMPLE, FULL, { 't_opts.flag': reason }), ['stale skip: t_opts.flag']);
  assert.deepEqual(evaluateMcpCoverage(SAMPLE, cases, { 't_opts.flag': '', 't_opts.mode=b': reason }), [
    'skip without a reason: t_opts.flag',
  ]);
});

test('#554: every generated probe is rejected by the real validator for every shipped tool', () => {
  for (const def of [...MCP_TOOL_DEFINITIONS, ...MCP_WRITE_TOOL_DEFINITIONS]) {
    const base = def.name === 'hm_doctor_explain' ? { kind: 'config-syntax' } : def.inputSchema.required?.includes('id') ? { id: 'x' } : {};
    assert.equal(validateSchemaValue(base, def.inputSchema).ok, true, `${def.name} base arguments are valid`);
    const probes = invalidProbes(def, base);
    assert.ok(probes.some((p) => p.label === 'unknown property'), def.name);
    for (const prop of Object.keys(def.inputSchema.properties || {})) {
      assert.ok(probes.some((p) => p.label.startsWith(`${prop}: `)), `${def.name}.${prop} has a probe`);
    }
    for (const { label, args } of probes) {
      assert.equal(validateSchemaValue(args, def.inputSchema).ok, false, `${def.name} ${label}`);
    }
  }
});

test('#554: probes cover wrong type, bounds, lengths, enum, and missing required', () => {
  const labels = invalidProbes(SAMPLE[1], { id: 'x' }).map((p) => p.label);
  for (const label of [
    'flag: wrong type',
    'mode: wrong type',
    'mode: invalid enum',
    'limit: wrong type',
    'limit: non-integer',
    'limit: below minimum',
    'limit: above maximum',
    'id: too short',
    'id: too long',
    'id: missing required',
    'prototype key',
  ]) {
    assert.ok(labels.includes(label), label);
  }
});

test('#554: an integer enum gets an invalid-enum probe', () => {
  const probe = invalidProbes(tool('t', { n: { type: 'integer', enum: [1, 2] } })).find((p) => p.label === 'n: invalid enum');
  assert.deepEqual(probe?.args, { n: 3 });
});

test('#554: a property type the generator does not know fails loudly', () => {
  assert.throws(() => invalidProbes(tool('t', { list: { type: 'array' } })), /t\.list: no invalid probe for type "array"/);
});
});

describe('mcp-e2e-gate-477', () => {
// #477: live stdio MCP E2E gate wiring plus `hm_discover` payload / latency reductions.


const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => fs.readFileSync(path.join(REPO_ROOT, ...p), 'utf8').replace(/\r\n/g, '\n');

test('#477: discover records drop empty values and redundant installers but keep contract fields', () => {
  const out = projectDiscoverRecord({
    id: 'a',
    name: 'A',
    discoverKind: 'cli',
    installed: false,
    stars: 0,
    installedVersion: null,
    velocityLabel: '',
    latestSource: null,
    worksWith: null,
    platforms: null,
    defaultInstall: { label: 'npm i a', cmd: 'npm' },
    install: { label: 'npm i a', cmd: 'npm' },
    installWin: { label: 'winget a', cmd: 'winget' },
    installMac: { label: 'brew a', cmd: 'brew' },
  });
  assert.deepEqual(out, {
    id: 'a',
    name: 'A',
    discoverKind: 'cli',
    installed: false,
    stars: 0,
    worksWith: null,
    platforms: null,
    defaultInstall: { label: 'npm i a', cmd: 'npm' },
  });
  const noDefault = projectDiscoverRecord({ id: 'b', defaultInstall: null, install: { label: 'x', cmd: 'brew' } });
  assert.deepEqual(noDefault.install, { label: 'x', cmd: 'brew' }, 'the only installer is never dropped');
});

test('#477: every bundled catalog record keeps its identity and nullable contract fields', () => {
  const registry = loadBundledRegistry();
  const items = buildDiscoverCatalog({ harnesses: [], desktopInfo: { apps: [], installed: [] }, ecosystem: {} }, { registry });
  assert.ok(items.length > 20);
  for (const raw of items) {
    const it = projectDiscoverRecord(raw);
    assert.ok(it.id && typeof it.name === 'string' && it.discoverKind);
    // MCP items report "no restriction" as `null` (unlike `hm discover --json`, `worksWith` may be null).
    for (const key of ['platforms', 'worksWith']) {
      assert.ok(key in it, `${it.id}.${key} is kept`);
    }
    for (const [key, val] of Object.entries(it)) {
      if (key !== 'platforms' && key !== 'worksWith') assert.ok(val !== null && val !== '', `${it.id}.${key}`);
    }
    if (it.defaultInstall) assert.equal('installWin' in it || 'installMac' in it || 'install' in it, false, it.id);
  }
});

test('#477: tool results serialize compactly and match structuredContent', async () => {
  const server = createMcpServer({ toolHandlers: { hm_ps: async () => ({ available: true, activeProcesses: [{ pid: 1 }] }) } });
  const send = (msg) => server.handleMessage(msg);
  await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  const res = await send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hm_ps', arguments: {} } });
  assert.equal(res.result.content[0].text, JSON.stringify(res.result.structuredContent));
});

test('#477: hm_discover runs the ecosystem scan only when the filter can return MCPs, skills, or LSPs', async () => {
  const scans = [];
  const modules = {
    scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
    desktop: { scanDesktopApps: async () => ({ apps: [], installed: [] }) },
    ecosystem: {
      scanEcosystemAsync: async () => {
        scans.push(1);
        return {};
      },
    },
    ecosystemShared: await import('../../src/ecosystem/shared.js'),
    registry: { getActiveRegistry: () => ({}) },
    discover: { buildDiscoverCatalog: () => [], applyDiscoverCategoryLimit: (i) => i, filterDiscoverBySkillCategory: (i) => i },
  };
  const handlers = createDefaultToolHandlers({ loadModule: async (key) => modules[key], loadConfig: () => ({}) });
  for (const [kind, expected] of [['cli', 0], ['apps', 0], ['utils', 0], ['mcp', 1], ['skills', 1], ['lsp', 1], ['new', 1], ['all', 1]]) {
    scans.length = 0;
    await handlers.hm_discover({ kind }, { signal: null });
    assert.equal(scans.length, expected, kind);
  }
});

test('#477: macOS never probes the Linuxbrew prefix under the autofs-backed /home', () => {
  const linuxbrew = '/home/linuxbrew/.linuxbrew/bin';
  assert.equal(getKnownInstallDirs(null, { platform: 'darwin', homeDir: '/Users/x' }).includes(linuxbrew), false);
  assert.equal(getKnownInstallDirs(null, { platform: 'linux', homeDir: '/home/x' }).includes(linuxbrew), true);
});

test('#477, #777: test:e2e:mcp is declared, documented, and wired into nightly QA and the release gate', () => {
  assert.equal(JSON.parse(read('package.json')).scripts['test:e2e:mcp'], 'node ./scripts/e2e-mcp-smoke.mjs');
  for (const file of [['.github', 'workflows', 'nightly-qa.yml'], ['.github', 'workflows', 'release.yml']]) {
    assert.ok(read(...file).includes('run: npm run test:e2e:mcp\n'), file.join('/'));
  }
  assert.ok(read('docs', 'ci.md').includes('npm run test:e2e:mcp'));
});
});

describe('w5-cli-tui-mcp-skills-wiring', () => {
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempSandbox(prefix = 'hm-w5-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, cwd };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeSandboxEnv(homeDir) {
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    NO_COLOR: '1',
  };
  delete env.HERMES_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.CODEX_HOME;
  return env;
}

function runHmCli(args, { cwd, homeDir }) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env: makeSandboxEnv(homeDir),
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('#110 item 1: hm skills --diff rejects ambiguous partial queries with non-zero exit and candidate list (text + JSON)', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-110-skills-query-');
  try {
    // Multi-copy skills sharing a prefix plus an exact-name skill
    for (const [name, bodyA, bodyB] of [
      ['shared-alpha', 'Alpha v1\n', 'Alpha v2\n'],
      ['shared-beta', 'Beta v1\n', 'Beta v2\n'],
      ['shared', 'Exact v1\n', 'Exact v2\n'],
    ]) {
      writeFileEnsure(
        path.join(homeDir, '.agents', 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Test ${name}\n---\n${bodyA}`
      );
      writeFileEnsure(
        path.join(cwd, '.agents', 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Test ${name}\n---\n${bodyB}`
      );
    }

    // 1. Ambiguous partial query in text mode
    const ambigText = runHmCli(['skills', '--diff', 'shared-'], { cwd, homeDir });
    assert.equal(ambigText.status, 1, `Expected exit code 1, got ${ambigText.status}`);
    assert.match(ambigText.stderr, /ambiguous/i);
    assert.ok(ambigText.stderr.includes('shared-alpha'), `stderr missing shared-alpha: ${ambigText.stderr}`);
    assert.ok(ambigText.stderr.includes('shared-beta'), `stderr missing shared-beta: ${ambigText.stderr}`);

    // 2. Ambiguous partial query in --json mode
    const ambigJsonRes = runHmCli(['skills', '--diff', 'shared-', '--json'], { cwd, homeDir });
    assert.equal(ambigJsonRes.status, 1);
    const ambigJson = JSON.parse(ambigJsonRes.stdout);
    assert.equal(ambigJson.ok, false);
    assert.equal(ambigJson.ambiguous, true);
    assert.equal(ambigJson.skill, null);
    assert.deepEqual([...ambigJson.candidates].sort(), ['shared-alpha', 'shared-beta']);

    // 3. Exact match beats substring matches
    const exactRes = runHmCli(['skills', '--diff', 'shared', '--json'], { cwd, homeDir });
    assert.equal(exactRes.status, 0, exactRes.stderr);
    const exactJson = JSON.parse(exactRes.stdout);
    assert.equal(exactJson.ok, true);
    assert.equal(exactJson.skill, 'shared');
    assert.equal(exactJson.duplicateStatus, 'override');

    // 4. Unambiguous partial match succeeds
    const partialRes = runHmCli(['skills', '--diff', 'alpha', '--json'], { cwd, homeDir });
    assert.equal(partialRes.status, 0, partialRes.stderr);
    const partialJson = JSON.parse(partialRes.stdout);
    assert.equal(partialJson.ok, true);
    assert.equal(partialJson.skill, 'shared-alpha');
    assert.equal(partialJson.duplicateStatus, 'override');

    // 5. Missing skill still reports not found (not ambiguous)
    const missingRes = runHmCli(['skills', '--diff', 'no-such-skill', '--json'], { cwd, homeDir });
    assert.equal(missingRes.status, 1);
    const missingJson = JSON.parse(missingRes.stdout);
    assert.equal(missingJson.ok, false);
    assert.notEqual(missingJson.ambiguous, true);
    assert.equal(missingJson.skill, null);
  } finally {
    rmTemp(root);
  }
});

test('#110 item 2: hm skills --diff uses hasConfirmedDiff so truncated edits report override + truncated: true', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-110-skills-trunc-');
  try {
    // Exceed 256 KiB compareFilesRedacted byte cap (~270 KiB)
    const bigPad = `${'x'.repeat(1023)}\n`.repeat(275);

    // 1. Confirmed edit in the prefix before the 256 KiB cap
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'huge-edited', 'SKILL.md'),
      `---\nname: huge-edited\ndescription: Large edited skill\n---\nLEFT_HEAD_EDIT\n${bigPad}`
    );
    writeFileEnsure(
      path.join(cwd, '.agents', 'skills', 'huge-edited', 'SKILL.md'),
      `---\nname: huge-edited\ndescription: Large edited skill\n---\nRIGHT_HEAD_EDIT\n${bigPad}`
    );

    // 2. Identical prefix through 256 KiB cap, diverging only in the truncated tail
    writeFileEnsure(
      path.join(homeDir, '.agents', 'skills', 'huge-unverified', 'SKILL.md'),
      `---\nname: huge-unverified\ndescription: Large tail-only skill\n---\n${bigPad}TAIL_LEFT\n`
    );
    writeFileEnsure(
      path.join(cwd, '.agents', 'skills', 'huge-unverified', 'SKILL.md'),
      `---\nname: huge-unverified\ndescription: Large tail-only skill\n---\n${bigPad}TAIL_RIGHT\n`
    );

    const editedRes = runHmCli(['skills', '--diff', 'huge-edited', '--json'], { cwd, homeDir });
    assert.equal(editedRes.status, 0, editedRes.stderr);
    const editedJson = JSON.parse(editedRes.stdout);
    assert.equal(editedJson.ok, true);
    assert.equal(editedJson.truncated, true);
    assert.equal(editedJson.identical, false);
    assert.equal(editedJson.duplicateStatus, 'override');
    assert.equal(editedJson.pairs[0].hasConfirmedDiff, true);

    const unverifiedRes = runHmCli(['skills', '--diff', 'huge-unverified', '--json'], { cwd, homeDir });
    assert.equal(unverifiedRes.status, 0, unverifiedRes.stderr);
    const unverifiedJson = JSON.parse(unverifiedRes.stdout);
    assert.equal(unverifiedJson.ok, true);
    assert.equal(unverifiedJson.truncated, true);
    assert.equal(unverifiedJson.identical, false);
    assert.equal(unverifiedJson.duplicateStatus, 'unverified');
    assert.equal(unverifiedJson.pairs[0].hasConfirmedDiff, false);
  } finally {
    rmTemp(root);
  }
});

test('#110 item 3: hm mcp (--grouped & flat) and TUI Ecosystem render disabled MCPs explicitly as disabled', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-110-mcp-disabled-');
  try {
    // Claude config: one active ok server + one disabled server (with missing binary)
    writeFileEnsure(
      path.join(homeDir, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'active-srv': { command: process.execPath, args: ['-v'] },
          'paused-srv': { command: 'missing-disabled-binary', disabled: true },
        },
      })
    );
    // Codex config: same paused-srv disabled with different transport (http) to also exercise all-disabled multi-harness
    writeFileEnsure(
      path.join(homeDir, '.codex', 'config.toml'),
      [
        '[mcp_servers.paused-srv]',
        'url = "https://example.invalid/mcp"',
        'enabled = false',
        '',
        '[mcp_servers.active-srv]',
        `command = ${JSON.stringify(process.execPath)}`,
        'args = ["-v"]',
        '',
      ].join('\n')
    );

    // CLI: hm mcp --grouped
    const groupedRes = runHmCli(['mcp', '--grouped'], { cwd, homeDir });
    assert.equal(groupedRes.status, 0, groupedRes.stderr);
    const groupedLines = stripAnsi(groupedRes.stdout).split(/\r?\n/);
    const pausedGroupedLine = groupedLines.find((l) => l.includes('paused-srv'));
    const activeGroupedLine = groupedLines.find((l) => l.includes('active-srv'));
    assert.ok(pausedGroupedLine, `paused-srv missing from hm mcp --grouped:\n${groupedRes.stdout}`);
    assert.match(pausedGroupedLine, /\bdisabled\b/, `Expected disabled status on paused-srv row: ${pausedGroupedLine}`);
    assert.doesNotMatch(pausedGroupedLine, /\bok\b|\bsynced\b/, `Disabled group must not display ok/synced: ${pausedGroupedLine}`);
    assert.ok(activeGroupedLine && /\bok\b/.test(activeGroupedLine), `Expected ok on active-srv row: ${activeGroupedLine}`);

    // CLI: hm mcp (flat)
    const flatRes = runHmCli(['mcp'], { cwd, homeDir });
    assert.equal(flatRes.status, 0, flatRes.stderr);
    const flatLines = stripAnsi(flatRes.stdout).split(/\r?\n/).filter((l) => l.includes('paused-srv'));
    assert.ok(flatLines.length >= 2, `Expected flat paused-srv rows:\n${flatRes.stdout}`);
    for (const line of flatLines) {
      assert.ok(line.includes('[disabled]'), `Expected [disabled] tag on flat row: ${line}`);
      assert.equal(line.includes('[missing bin]'), false, `Disabled MCP must not show [missing bin]: ${line}`);
    }

    // TUI Ecosystem (grouped & flat)
    const eco = scanEcosystem({ homeDir, cwd, installedHarnesses: ['claude', 'codex'] });
    const groupedState = {
      ecosystem: eco,
      ecosystemGroupedMcp: true,
      tabFilter: { ecosystem: 'mcp' },
      tabSort: { ecosystem: 'name' },
    };
    const groupedItems = getEcosystemItems(groupedState);
    const pausedGroupRow = groupedItems.find((r) => r.kind === 'mcp-group' && r.name === 'paused-srv');
    assert.ok(pausedGroupRow, 'paused-srv group row should exist');
    assert.equal(pausedGroupRow.hasIssue, false);
    assert.equal(pausedGroupRow.isDisabled, true);
    assert.equal(pausedGroupRow.detail, 'disabled');
    assert.equal(pausedGroupRow.statusRank, 4);

    // Master panel (MCP grouped section)
    const mcpPanel = stripAnsi(buildEcosystemMasterPanel(groupedState, 96, 16).join('\n'));
    const pausedTuiLine = mcpPanel.split(/\r?\n/).find((l) => l.includes('paused-srv'));
    assert.ok(pausedTuiLine, `paused-srv row missing in TUI MCP panel:\n${mcpPanel}`);
    assert.match(pausedTuiLine, /\bdisabled\b/);
    assert.doesNotMatch(pausedTuiLine, /\bsynced\b|\bok\b/);

    // Master panel (`all` section renders status badge via renderRowStatusBadge)
    const allPanel = stripAnsi(
      buildEcosystemMasterPanel({ ...groupedState, tabFilter: { ecosystem: 'all' } }, 100, 18).join('\n')
    );
    const pausedAllLine = allPanel.split(/\r?\n/).find((l) => l.includes('paused-srv'));
    assert.ok(pausedAllLine && /\bdisabled\b/.test(pausedAllLine), `Expected disabled badge in All panel: ${pausedAllLine}`);

    // Inspector panel for grouped disabled MCP
    const groupInspector = stripAnsi(buildEcosystemInspectorPanel(groupedState, pausedGroupRow, 54, 24).join('\n'));
    assert.match(groupInspector, /Status\s+.*disabled/);
    assert.doesNotMatch(groupInspector, /Status\s+.*(synced|\bok\b)/);
    assert.doesNotMatch(groupInspector, /· ok\b/);

    // Flat mode TUI master + inspector
    const flatState = {
      ecosystem: eco,
      ecosystemGroupedMcp: false,
      tabFilter: { ecosystem: 'mcp' },
      tabSort: { ecosystem: 'name' },
    };
    const flatItems = getEcosystemItems(flatState);
    const pausedFlatRow = flatItems.find((r) => r.kind === 'mcp' && r.name === 'paused-srv');
    assert.ok(pausedFlatRow);
    assert.equal(pausedFlatRow.isDisabled, true);
    assert.equal(pausedFlatRow.hasIssue, false);
    const flatPanel = stripAnsi(buildEcosystemMasterPanel(flatState, 96, 16).join('\n'));
    const pausedFlatLine = flatPanel.split(/\r?\n/).find((l) => l.includes('paused-srv'));
    assert.ok(pausedFlatLine && pausedFlatLine.includes('disabled'), `Expected disabled in flat TUI row: ${pausedFlatLine}`);
    const flatInspector = stripAnsi(buildEcosystemInspectorPanel(flatState, pausedFlatRow, 54, 20).join('\n'));
    assert.match(flatInspector, /Status\s+.*disabled/);

    // Fallback grouping path (when eco.mcpGroups is omitted)
    const fallbackItems = getEcosystemItems({
      ecosystem: { mcpServers: eco.mcpServers },
      ecosystemGroupedMcp: true,
      tabFilter: { ecosystem: 'mcp' },
    });
    const fallbackPaused = fallbackItems.find((r) => r.name === 'paused-srv');
    assert.ok(fallbackPaused);
    assert.equal(fallbackPaused.mcpGroup.status, 'disabled');
    assert.equal(fallbackPaused.isDisabled, true);
    assert.equal(fallbackPaused.hasIssue, false);
  } finally {
    rmTemp(root);
  }
});

test('#110 item 4: buildBaseEcosystemRows honors g.transportMismatch boolean when a disabled peer uses another transport', () => {
  const groups = groupMcpServers(
    [
      // Active stdio + disabled http -> transports=['stdio','http'] but transportMismatch=false
      {
        name: 'db',
        source: 'Claude Code',
        harnessId: 'claude',
        transport: 'stdio',
        command: process.execPath,
        enabled: true,
        disabled: false,
        status: 'ok',
        broken: false,
        configPath: '/home/u/.claude.json',
      },
      {
        name: 'db',
        source: 'Codex CLI',
        harnessId: 'codex',
        transport: 'http',
        url: 'https://example.invalid/mcp',
        enabled: false,
        disabled: true,
        status: 'disabled',
        broken: false,
        configPath: '/home/u/.codex/config.toml',
      },
      // Active stdio + active http -> genuine transportMismatch=true
      {
        name: 'drift',
        source: 'Claude Code',
        harnessId: 'claude',
        transport: 'stdio',
        command: process.execPath,
        enabled: true,
        disabled: false,
        status: 'ok',
        broken: false,
        configPath: '/home/u/.claude.json',
      },
      {
        name: 'drift',
        source: 'Codex CLI',
        harnessId: 'codex',
        transport: 'http',
        url: 'https://example.invalid/drift',
        enabled: true,
        disabled: false,
        status: 'ok',
        broken: false,
        configPath: '/home/u/.codex/config.toml',
      },
    ],
    ['claude', 'codex']
  );

  const dbGroup = groups.find((g) => g.canonicalName === 'db');
  assert.deepEqual(dbGroup.transports, ['stdio', 'http']);
  assert.equal(dbGroup.transportMismatch, false);
  assert.equal(dbGroup.status, 'ok');

  const state = {
    ecosystem: { mcpGroups: groups, mcpServers: [] },
    ecosystemGroupedMcp: true,
    tabFilter: { ecosystem: 'all' },
  };
  const rows = getEcosystemItems(state);
  const dbRow = rows.find((r) => r.name === 'db');
  const driftRow = rows.find((r) => r.name === 'drift');

  assert.ok(dbRow);
  assert.equal(dbRow.transportMismatch, false);
  assert.equal(dbRow.hasIssue, false);
  assert.equal(dbRow.issueReason, null);

  assert.ok(driftRow);
  assert.equal(driftRow.transportMismatch, true);
  assert.equal(driftRow.hasIssue, true);
  assert.equal(driftRow.issueReason, 'transport mismatch');

  // Issues section includes only `drift`, NOT `db`
  const issueRows = getEcosystemItems({ ...state, tabFilter: { ecosystem: 'issues' } });
  assert.deepEqual(
    issueRows.map((r) => r.name),
    ['drift']
  );

  // Master & Inspector panels do NOT render mismatch for `db`, and DO render mismatch for `drift`
  const mcpPanel = stripAnsi(
    buildEcosystemMasterPanel({ ...state, tabFilter: { ecosystem: 'mcp' } }, 96, 16).join('\n')
  );
  const dbLine = mcpPanel.split(/\r?\n/).find((l) => l.includes('db'));
  const driftLine = mcpPanel.split(/\r?\n/).find((l) => l.includes('drift'));
  assert.ok(dbLine && !dbLine.includes('mismatch'), `db must not show mismatch: ${dbLine}`);
  assert.ok(dbLine.includes(`${icons.check}claude`), `active claude peer should show check marker: ${dbLine}`);
  assert.ok(dbLine.includes(`${icons.avail}codex`), `disabled codex peer should show disabled marker: ${dbLine}`);
  assert.ok(driftLine && driftLine.includes('mismatch'), `drift should show mismatch: ${driftLine}`);

  // Compact matrix (<22 cell harnesses column, e.g. 54-col panel) also marks disabled peers visibly under NO_COLOR
  const compactPanel = stripAnsi(
    buildEcosystemMasterPanel({ ...state, tabFilter: { ecosystem: 'mcp' } }, 54, 16).join('\n')
  );
  const compactDbLine = compactPanel.split(/\r?\n/).find((l) => l.includes('db'));
  assert.ok(compactDbLine && compactDbLine.includes(`${icons.avail}codex`), `compact matrix must mark disabled codex peer: ${compactDbLine}`);

  const dbInspector = stripAnsi(buildEcosystemInspectorPanel(state, dbRow, 56, 24).join('\n'));
  assert.equal(dbInspector.includes('(mismatch)'), false, `db inspector must not warn mismatch:\n${dbInspector}`);
  assert.ok(dbInspector.includes('disabled'), `db inspector should label disabled Codex peer:\n${dbInspector}`);
});

test('#110 item 5: flat MCP row keys include projectPath so global and project overrides in ~/.claude.json have distinct TUI identities', () => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-110-mcp-keys-');
  try {
    const projA = path.join(root, 'projects', 'app-alpha');
    const projB = path.join(root, 'projects', 'app-beta');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    const claudeCfgPath = path.join(homeDir, '.claude.json');
    writeFileEnsure(
      claudeCfgPath,
      JSON.stringify({
        mcpServers: {
          github: { command: process.execPath, args: ['--global'] },
        },
        projects: {
          [projA]: {
            mcpServers: {
              github: { command: process.execPath, args: ['--alpha'] },
            },
          },
          [projB]: {
            mcpServers: {
              github: { command: process.execPath, args: ['--beta'] },
            },
          },
        },
      })
    );

    const eco = scanEcosystem({ homeDir, cwd });
    const flatState = {
      ecosystem: eco,
      ecosystemGroupedMcp: false,
      tabFilter: { ecosystem: 'mcp' },
      tabSort: { ecosystem: 'name' },
    };
    const flatRows = getEcosystemItems(flatState).filter((r) => r.kind === 'mcp' && r.name === 'github');
    assert.equal(flatRows.length, 3, `Expected 3 flat github MCP rows (global + 2 projects), got ${flatRows.length}`);

    const keys = flatRows.map((r) => r.key);
    assert.equal(new Set(keys).size, 3, `Flat MCP row keys collided: ${JSON.stringify(keys)}`);

    const alphaRow = flatRows.find((r) => r.mcp?.projectPath === projA);
    const betaRow = flatRows.find((r) => r.mcp?.projectPath === projB);
    const globalRow = flatRows.find((r) => !r.mcp?.projectPath);
    assert.ok(globalRow && alphaRow && betaRow);
    assert.ok(alphaRow.key.includes(projA), `Expected alpha key to include projectPath: ${alphaRow.key}`);
    assert.ok(betaRow.key.includes(projB), `Expected beta key to include projectPath: ${betaRow.key}`);
    assert.equal(globalRow.key.includes(projA) || globalRow.key.includes(projB), false);

    // Search query matches projectPath and Inspector shows Project field
    const filteredAlpha = getEcosystemItems({ ...flatState, filter: 'app-alpha' });
    assert.equal(filteredAlpha.length, 1);
    assert.equal(filteredAlpha[0].key, alphaRow.key);

    const inspectorW = Math.max(64, projA.length + 24);
    const alphaInspector = stripAnsi(buildEcosystemInspectorPanel(flatState, alphaRow, inspectorW, 24).join('\n'));
    assert.ok(alphaInspector.includes('Project'), `Inspector should display Project field:\n${alphaInspector}`);
    assert.ok(alphaInspector.includes(projA), `Inspector should include full project path:\n${alphaInspector}`);
  } finally {
    rmTemp(root);
  }
});
});

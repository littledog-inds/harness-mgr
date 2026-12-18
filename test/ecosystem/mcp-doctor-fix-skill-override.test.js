// #584: `hm_doctor_fix` resolves `skill-override` drift over MCP, only when named with `kind`,
// only for copies that are identical or strictly older, with structuredContent parity and
// redacted paths. The live coverage is in scripts/e2e-mcp-smoke.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDefaultToolHandlers, createMcpServer, validateSchemaValue, MCP_WRITE_TOOL_DEFINITIONS } from '../../src/mcp-server.js';
import { MCP_DOCTOR_FIX_KINDS } from '../../src/mcp-server-tools.js';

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

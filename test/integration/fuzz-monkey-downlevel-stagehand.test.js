import assert from 'node:assert/strict';
import test from 'node:test';

import { checkSeededDownlevelActionability } from '../../scripts/lib/downlevel-oracle.mjs';
import { TARGET_VERSION, validatePlan } from '../../scripts/lib/downlevel-plan.mjs';
import { seededUtilitiesForStatus } from '../../scripts/lib/downlevel-sandbox.mjs';
import { runDownlevelPlan } from '../../scripts/lib/downlevel-walk.mjs';

test('#1287 missing commands still fail status unless both catalog and shims lack a command', () => {
  const catalog = [
    { id: 'util-library', checkCmd: null },
    { id: 'util-primary', checkCmd: 'primary' },
    { id: 'util-alternate', checkCmd: null, altCmds: ['alternate'] },
    { id: 'util-extra', checkCmd: null, altCmds: [] },
  ];
  const seeded = [...catalog, { id: 'util-unknown' }].map(({ id }) => ({
    id, kind: 'utility', from: '1.0.0', bins: id === 'util-extra' ? ['extra'] : [],
  }));
  seeded.push({ id: 'codex', kind: 'harness', from: '1.0.0', bins: ['codex'] });
  const violations = checkSeededDownlevelActionability({
    seeded: seededUtilitiesForStatus(seeded, catalog),
    target: TARGET_VERSION,
    statusJson: { utilities: [] },
  });
  assert.deepEqual(violations.map((v) => [v.id, v.item]), [
    ['downlevel-not-detected', 'util-primary'],
    ['downlevel-not-detected', 'util-alternate'],
    ['downlevel-not-detected', 'util-extra'],
    ['downlevel-not-detected', 'util-unknown'],
  ]);
});

test('#1287 seed 903685298 keeps the Stagehand install and forced reinstall through all 14 steps', async () => {
  // Freeze the walk so catalog additions cannot shuffle Stagehand out of the seed.
  // WSL uses the Linux profile. npm is present in every profile.
  const plan = validatePlan({
    kind: 'hm-downlevel-plan', schema: 1, seed: 903685298, platform: process.platform,
    target: TARGET_VERSION, updateMode: 'batch',
    env: {
      profile: process.platform === 'linux' ? 'dnf-only' : 'npm-only',
      runtimeProfile: 'node-tarball', sandboxPath: 'unicode', npmPrefix: 'default',
      codexHome: 'default', xdg: 'custom', lang: 'utf8', color: 'NO_COLOR',
    },
    harnesses: [
      { id: 'cursor', from: '4.18.16' }, { id: 'opencode', from: '9.8.6' },
      { id: 'codex', from: '8.0.11' }, { id: 'hermes', from: '1.19.16' },
      { id: 'gemini', from: '7.17.9' }, { id: 'herdr', from: '3.11.10' },
    ],
    items: [
      { id: 'util-lazygit', kind: 'utility', from: '4.19.10' },
      { id: 'util-stagehand', kind: 'utility', from: '3.20.14' },
      { id: 'mcp-sqlite', kind: 'mcp', from: '7.18.11' },
      { id: 'lsp-dockerfile', kind: 'lsp', from: '8.1.27' },
    ],
    skills: [],
    walk: [
      { action: 'status' }, { action: 'status' }, { action: 'update-all' },
      { action: 'reinstall', item: 'util-stagehand' }, { action: 'discover' },
      { action: 'reinstall', item: 'lsp-dockerfile' },
      { action: 'reinstall', item: 'mcp-sequential-thinking' },
      { action: 'reinstall', item: 'util-lazygit' }, { action: 'discover' },
      { action: 'install', item: 'util-lefthook' },
      { action: 'reinstall', item: 'mcp-sqlite' },
      { action: 'status' }, { action: 'undo' }, { action: 'status' },
    ],
  });
  const result = await runDownlevelPlan(plan);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.seeded.find((s) => s.id === 'util-stagehand'), {
    id: 'util-stagehand', kind: 'utility', from: '3.20.14', pm: 'npm',
  });
  assert.equal(result.steps.length, 14);
  assert.ok(result.steps[3].commands.some(({ args, code }) =>
    args[0] === 'install' && args[1] === 'util-stagehand' && args.includes('--force') && !args.includes('--dry-run') && code === 0));
  assert.equal(result.steps.at(-1).label, 'status');
});

// Regression tests for #1103: avoid double-seeding foreign runtime profiles when
// downlevel `plan.items` already seeded the same item via a shimmed package manager.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkCommandOnPath } from '../../scripts/lib/downlevel-oracle.mjs';
import {
  FOREIGN_RUNTIME_PROFILES,
  TARGET_VERSION,
  buildDownlevelPlan,
  poolsFromSources,
} from '../../scripts/lib/downlevel-plan.mjs';
import {
  createDownlevelSandbox,
  destroySandbox,
  ownsInstall,
  probeBin,
  seedEnvironment,
} from '../../scripts/lib/downlevel-sandbox.mjs';
import { runDownlevelPlan } from '../../scripts/lib/downlevel-walk.mjs';
import {
  FOREIGN_RUNTIME_PROFILE_ITEMS,
  NODE_DOWNLEVEL_VERSION,
  RUNTIME_PROFILES,
  SHIM_RUNTIME,
  createFuzzMonkeySandbox,
  runIn,
  seedForeignRuntimeProfile,
} from '../../scripts/lib/fuzz-monkey-sandbox.mjs';
import { HARNESS_CATALOG } from '../../src/catalog.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const IS_WIN = process.platform === 'win32';
const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'registry.json'), 'utf8'));
const pools = poolsFromSources(HARNESS_CATALOG, registry);

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1103-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const baseRow = Object.freeze({
  sandboxPath: 'plain',
  npmPrefix: 'default',
  codexHome: 'default',
  xdg: 'default',
  lang: 'C',
  color: 'NO_COLOR',
  offline: 'online',
  shims: 'fast',
  targets: 'none',
  runtimeProfile: 'default',
});

const syntheticDiscover = (extra = []) => [
  {
    id: 'codex',
    discoverKind: 'harness',
    commands: ['codex'],
    defaultInstall: { cmd: 'npm', args: ['install', '-g', '@openai/codex'] },
  },
  ...extra,
];

test('#1103: FOREIGN_RUNTIME_PROFILE_ITEMS covers all non-default profiles and skipIds suppresses duplicate seeding', (t) => {
  for (const profile of RUNTIME_PROFILES) {
    if (profile === 'default') continue;
    assert.ok(
      Object.hasOwn(FOREIGN_RUNTIME_PROFILE_ITEMS, profile),
      `RUNTIME_PROFILES entry ${profile} must map in FOREIGN_RUNTIME_PROFILE_ITEMS`
    );
    assert.ok(FOREIGN_RUNTIME_PROFILE_ITEMS[profile].length > 0);
  }
  for (const profile of FOREIGN_RUNTIME_PROFILES) {
    if (profile === 'none' || profile === 'core-runtimes') continue;
    assert.ok(
      Object.hasOwn(FOREIGN_RUNTIME_PROFILE_ITEMS, profile),
      `FOREIGN_RUNTIME_PROFILES entry ${profile} must map in FOREIGN_RUNTIME_PROFILE_ITEMS`
    );
  }

  const parent = tmp(t);
  for (const profile of Object.keys(FOREIGN_RUNTIME_PROFILE_ITEMS)) {
    const expectedIds = FOREIGN_RUNTIME_PROFILE_ITEMS[profile];
    const sb = createFuzzMonkeySandbox(baseRow, { parent });
    t.after(() => fs.rmSync(sb.top, { recursive: true, force: true }));
    const pathBefore = sb.env.PATH;

    assert.deepEqual(seedForeignRuntimeProfile(sb, profile, { skipIds: new Set(expectedIds) }), []);
    assert.equal(sb.env.PATH, pathBefore, `${profile}: PATH unchanged when skipped via Set`);
    assert.deepEqual(seedForeignRuntimeProfile(sb, profile, { skipIds: [...expectedIds] }), []);
    assert.equal(sb.env.PATH, pathBefore, `${profile}: PATH unchanged when skipped via Array`);
    assert.equal(fs.existsSync(path.join(sb.home, '.nvm')), false, `${profile}: no .nvm dir created`);
    assert.equal(fs.existsSync(path.join(sb.home, '.asdf')), false, `${profile}: no .asdf dir created`);
    assert.equal(fs.existsSync(path.join(sb.root, 'distro-bin')), false, `${profile}: no distro-bin created`);
    assert.equal(
      fs.existsSync(path.join(sb.localBin, IS_WIN ? 'gitingest.cmd' : 'gitingest')),
      false,
      `${profile}: no gitingest launcher created`
    );

    const unrelated = seedForeignRuntimeProfile(sb, profile, { skipIds: new Set(['util-unrelated']) });
    if (IS_WIN && (profile === 'distro-apt' || profile === 'bare-linux')) {
      assert.deepEqual(unrelated, []);
    } else {
      assert.ok(unrelated.length > 0, `${profile}: unrelated skipIds still seeds`);
    }
  }
});

test('#1103: seedEnvironment skips foreign runtime seeding for already-seeded util-node across nvm, asdf, node-tarball, and core-runtimes', async (t) => {
  const parent = tmp(t);
  const profile = IS_WIN ? 'winget-dev' : process.platform === 'darwin' ? 'brew' : 'polyglot';
  const discovered = syntheticDiscover([
    {
      id: 'util-node',
      discoverKind: 'utility',
      checkCmd: 'node',
      npmPkg: 'fake-node-runtime',
      defaultInstall: { cmd: 'npm', args: ['install', '-g', 'fake-node-runtime'] },
    },
  ]);

  for (const runtimeProfile of ['nvm', 'asdf', 'node-tarball', 'core-runtimes']) {
    const plan = {
      kind: 'hm-downlevel-plan',
      schema: 1,
      seed: 1103,
      platform: process.platform,
      hmVersion: 'test',
      target: TARGET_VERSION,
      env: {
        profile,
        runtimeProfile,
        sandboxPath: 'plain',
        npmPrefix: 'custom',
        codexHome: 'custom',
        xdg: 'custom',
        lang: 'C',
        color: 'NO_COLOR',
      },
      harnesses: [{ id: 'codex', from: '5.2.27' }],
      items: [{ id: 'util-node', kind: 'utility', from: '8.8.24' }],
      skills: [],
      updateMode: 'batch',
      walk: [{ i: 0, action: 'reinstall', item: 'util-node' }],
    };

    const sb = createDownlevelSandbox(plan, { parent });
    t.after(() => destroySandbox(sb));
    const seededEnv = await seedEnvironment(sb, plan, discovered);

    assert.ok(
      seededEnv.seeded.some((s) => s.id === 'util-node' && s.from === '8.8.24'),
      `${runtimeProfile}: util-node@8.8.24 seeded`
    );
    assert.equal(
      seededEnv.foreignSeeded.some((f) => f.id === 'util-node'),
      false,
      `${runtimeProfile}: foreignSeeded must not duplicate util-node`
    );
    assert.equal(ownsInstall(sb, 'util-node'), true, `${runtimeProfile}: shim owns util-node`);
    assert.equal(fs.existsSync(path.join(sb.home, '.nvm')), false, `${runtimeProfile}: no shadowing .nvm`);
    assert.equal(fs.existsSync(path.join(sb.home, '.asdf')), false, `${runtimeProfile}: no shadowing .asdf`);
    if (runtimeProfile === 'core-runtimes') {
      assert.ok(
        seededEnv.foreignSeeded.some((f) => f.id === 'util-uv'),
        'core-runtimes still seeds non-colliding util-uv'
      );
    }

    const before = await probeBin(sb, 'node');
    assert.deepEqual(before, { count: 1, version: '8.8.24' }, `${runtimeProfile}: single downlevel node on PATH`);

    // Simulate forced reinstall through the shimmed package manager (pins were cleared after seeding).
    const pmRes = await runIn(sb, process.execPath, [SHIM_RUNTIME, 'pm', 'npm', 'install', '-g', 'fake-node-runtime']);
    assert.equal(pmRes.code, 0, pmRes.stderr);

    const after = await probeBin(sb, 'node');
    assert.deepEqual(after, { count: 1, version: TARGET_VERSION }, `${runtimeProfile}: node advances to target`);
    assert.deepEqual(
      checkCommandOnPath({
        item: 'util-node',
        kind: 'utility',
        bin: 'node',
        before,
        after,
        target: TARGET_VERSION,
        command: 'hm install <id> --force',
      }),
      []
    );
  }
});

test('#1103: seedEnvironment still seeds foreign runtime when util-node is in plan.items but skipped by seedOne', async (t) => {
  const parent = tmp(t);
  const plan = {
    kind: 'hm-downlevel-plan',
    schema: 1,
    seed: 1103,
    platform: process.platform,
    hmVersion: 'test',
    target: TARGET_VERSION,
    env: {
      profile: 'npm-only',
      runtimeProfile: 'nvm',
      sandboxPath: 'plain',
      npmPrefix: 'default',
      codexHome: 'default',
      xdg: 'default',
      lang: 'C',
      color: 'NO_COLOR',
    },
    harnesses: [{ id: 'codex', from: '5.2.27' }],
    items: [{ id: 'util-node', kind: 'utility', from: '8.8.24' }],
    skills: [],
    updateMode: 'batch',
    walk: [{ i: 0, action: 'status' }],
  };
  const discovered = syntheticDiscover([
    {
      id: 'util-node',
      discoverKind: 'utility',
      checkCmd: 'node',
      defaultInstall: { cmd: null, args: [] },
    },
  ]);

  const sb = createDownlevelSandbox(plan, { parent });
  t.after(() => destroySandbox(sb));
  const seededEnv = await seedEnvironment(sb, plan, discovered);

  assert.equal(seededEnv.seeded.some((s) => s.id === 'util-node'), false);
  assert.ok(seededEnv.skipped.some((s) => s.id === 'util-node'));
  assert.ok(
    seededEnv.foreignSeeded.some((f) => f.id === 'util-node' && f.manager === 'nvm' && f.from === NODE_DOWNLEVEL_VERSION),
    'unseeded util-node must still get nvm foreign runtime coverage'
  );
  assert.deepEqual(await probeBin(sb, 'node'), { count: 1, version: NODE_DOWNLEVEL_VERSION });
});

test('#1103: runDownlevelPlan reinstall util-gitingest under pipx runtimeProfile avoids duplicate seeding on all platforms', async (t) => {
  const parent = tmp(t);
  const plan = {
    kind: 'hm-downlevel-plan',
    schema: 1,
    seed: 1103,
    platform: process.platform,
    hmVersion: 'test',
    target: TARGET_VERSION,
    env: {
      profile: 'polyglot',
      runtimeProfile: 'pipx',
      sandboxPath: 'plain',
      npmPrefix: 'custom',
      codexHome: 'custom',
      xdg: 'custom',
      lang: 'C',
      color: 'NO_COLOR',
    },
    harnesses: [{ id: 'codex', from: '5.2.27' }],
    items: [{ id: 'util-gitingest', kind: 'utility', from: '8.8.24' }],
    skills: [],
    updateMode: 'batch',
    walk: [{ i: 0, action: 'reinstall', item: 'util-gitingest' }],
  };

  const res = await runDownlevelPlan(plan, { parent });
  assert.deepEqual(res.violations, []);
  assert.equal(res.ok, true);
  assert.ok(res.seeded.some((s) => s.id === 'util-gitingest' && s.from === '8.8.24'));
  assert.equal(res.foreignSeeded.some((f) => f.id === 'util-gitingest'), false);
  assert.ok(res.upgraded.some((u) => u.id === 'util-gitingest' && u.to === TARGET_VERSION && u.ok));
});

test('#1103: seed 2729728966 apt-only plan triggers util-node + nvm collision and passes on Linux', async (t) => {
  // The planner shuffles the whole utility pool. Keep the #1103 pool so catalog
  // additions cannot change the selected runtime or subsequent random draws.
  const originalUtilities = new Set([
    'util-ast-grep', 'util-bat', 'util-ccstatusline', 'util-ccusage', 'util-delta',
    'util-eza', 'util-fd', 'util-fzf', 'util-gh', 'util-git', 'util-gitingest',
    'util-gitleaks', 'util-go', 'util-jq', 'util-lazygit', 'util-mcp-inspector',
    'util-node', 'util-repomix', 'util-rex-server', 'util-ripgrep', 'util-rtk',
    'util-rustup', 'util-skills-cli', 'util-tokenade', 'util-uv', 'util-yq',
  ]);
  const plan = buildDownlevelPlan({
    seed: 2729728966,
    platform: 'linux',
    steps: 14,
    pools: { ...pools, utility: pools.utility.filter((id) => originalUtilities.has(id)) },
    profile: 'apt-only',
  });
  assert.equal(plan.env.runtimeProfile, 'nvm');
  assert.ok(plan.items.some((i) => i.id === 'util-node'));
  assert.ok(plan.walk.some((s) => s.action === 'reinstall' && s.item === 'util-node'));

  if (process.platform !== 'linux') return;

  const parent = tmp(t);
  const shrunkPlan = {
    ...plan,
    walk: [{ i: 0, action: 'reinstall', item: 'util-node' }],
  };
  const shrunkRes = await runDownlevelPlan(shrunkPlan, { parent });
  assert.deepEqual(shrunkRes.violations, [], `shrunk seed 2729728966 failed: ${JSON.stringify(shrunkRes.violations)}`);
  assert.equal(shrunkRes.ok, true);

  const fullRes = await runDownlevelPlan(plan, { parent });
  assert.deepEqual(fullRes.violations, [], `full seed 2729728966 failed: ${JSON.stringify(fullRes.violations)}`);
  assert.equal(fullRes.ok, true);
});

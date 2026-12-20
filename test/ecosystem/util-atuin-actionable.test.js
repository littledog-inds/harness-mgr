import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPools } from '../../scripts/fuzz-monkey-downlevel-qa.mjs';
import { buildDownlevelPlan } from '../../scripts/lib/downlevel-plan.mjs';
import { runDownlevelPlan } from '../../scripts/lib/downlevel-walk.mjs';
import { loadBundledRegistry } from '../../src/registry.js';
import { buildUtilityUpdateAction, classifyUtilitySource } from '../../src/utilities.js';

const atuin = loadBundledRegistry().utilities.find((u) => u.id === 'util-atuin');
const cargoAction = { cmd: 'cargo', args: ['install', 'atuin'], label: 'cargo install atuin' };

test('#1286 Cargo-owned Atuin uses the Unix recipe even when macOS prefers Homebrew', () => {
  for (const opts of [{ platform: 'darwin' }, { platform: 'linux' }, { platform: 'linux', isWsl: true }]) {
    const dir = '/sandbox/.cargo/bin';
    const activePath = dir + '/atuin';
    const source = classifyUtilitySource(activePath, dir, true, null, { ...opts, realpathSync: (p) => p });
    assert.equal(source, 'cargo');
    assert.deepEqual(buildUtilityUpdateAction(atuin, source, { ...opts, activePath }), cargoAction);
  }
});

test('#1286 Atuin keeps Homebrew ownership and rejects unrelated or unsafe recipes', () => {
  const mac = { platform: 'darwin', activePath: '/opt/homebrew/bin/atuin',
    realpathSync: () => '/opt/homebrew/Cellar/atuin/8.5.11/bin/atuin' };
  assert.deepEqual(buildUtilityUpdateAction(atuin, 'brew', mac), {
    cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'atuin'], label: 'brew upgrade atuin',
  });
  for (const source of ['system', 'PATH', 'bundled (Hermes)', 'npm', 'go', 'uv']) {
    assert.equal(buildUtilityUpdateAction(atuin, source, { platform: 'darwin' }), null, source);
  }
  for (const args of [['install', '../local'], ['install', 'atuin', '--force'], ['install', 'atuin;exit']]) {
    const spec = { ...atuin, installUnix: { cmd: 'cargo', args } };
    assert.equal(buildUtilityUpdateAction(spec, 'cargo', mac), null);
  }
});

test('#1286 platform fallbacks respect scope, validation, and existing owner matches', () => {
  const locked = { cmd: 'cargo', args: ['install', 'atuin', '--locked'], label: 'untrusted' };
  const spec = { ...atuin, installLinux: locked };
  const win = { platform: 'win32' };
  const linux = { platform: 'linux' };
  assert.equal(buildUtilityUpdateAction(spec, 'cargo', win), null);
  assert.deepEqual(buildUtilityUpdateAction({ ...spec, install: cargoAction }, 'cargo', win), cargoAction);
  assert.deepEqual(buildUtilityUpdateAction(spec, 'cargo', { platform: 'darwin' }), cargoAction);
  assert.deepEqual(buildUtilityUpdateAction(spec, 'cargo', linux), { ...locked, label: 'cargo install atuin --locked' });
  assert.deepEqual(buildUtilityUpdateAction({ ...spec, install: cargoAction }, 'cargo', linux), cargoAction);
  assert.deepEqual(buildUtilityUpdateAction({ ...spec, installLinux: {} }, 'cargo', linux), cargoAction);
});

test('#1286 Unix recipes retain each package manager’s update syntax', () => {
  const opts = { platform: 'linux', isWsl: true };
  for (const [cmd, args] of [['npm', ['install', '-g', 'demo']], ['go', ['install', 'example.org/demo@latest']]]) {
    assert.deepEqual(buildUtilityUpdateAction({ installUnix: { cmd, args } }, cmd, opts),
      { cmd, args, label: [cmd, ...args].join(' ') });
  }
  const spec = { installLinux: { cmd: 'uv', args: ['tool', 'install', 'demo'] } };
  assert.deepEqual(buildUtilityUpdateAction(spec, 'uv', opts), {
    cmd: 'uv', args: ['tool', 'upgrade', 'demo'], label: 'uv tool upgrade demo',
  });
  assert.equal(buildUtilityUpdateAction(spec, 'uv', { platform: 'darwin' }), null);
});

test('#1286 npm-only seed 3210125681 keeps downlevel Atuin actionable', {
  skip: process.platform === 'win32' && 'Atuin has no Windows install recipe',
}, async () => {
  // The failure occurs at baseline status, before the walk. Pin the item so catalog
  // additions cannot change the random draw or silently remove regression coverage.
  const plan = buildDownlevelPlan({ seed: 3210125681, profile: 'npm-only', steps: 1, pools: loadPools() });
  const result = await runDownlevelPlan({
    ...plan,
    env: { ...plan.env, runtimeProfile: 'none' },
    harnesses: [{ id: 'codex', from: '1.0.0' }],
    items: [{ id: 'util-atuin', kind: 'utility', from: '8.5.11' }],
    skills: [],
  });
  assert.deepEqual(result.seeded.find((s) => s.id === 'util-atuin'), {
    id: 'util-atuin', kind: 'utility', from: '8.5.11', pm: 'cargo',
  });
  assert.deepEqual(result.violations, []);
  assert.equal(result.steps.length, 1);
});

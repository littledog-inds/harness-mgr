import assert from 'node:assert/strict';
import test from 'node:test';

import { TARGET_VERSION } from '../../scripts/lib/downlevel-plan.mjs';
import { createDownlevelSandbox, destroySandbox, seedEnvironment } from '../../scripts/lib/downlevel-sandbox.mjs';
import { checkSeededDownlevelActionability } from '../../scripts/lib/fuzz-monkey-oracle.mjs';
import { runHm, sandboxCommandAvailable } from '../../scripts/lib/fuzz-monkey-sandbox.mjs';
import { loadBundledRegistry } from '../../src/registry.js';
import { buildUtilityUpdateAction } from '../../src/utilities.js';

const zellij = loadBundledRegistry().utilities.find((u) => u.id === 'util-zellij');
const cargo = { cmd: 'cargo', args: ['install', 'zellij'], label: 'cargo install zellij' };

test('#1306 Cargo owns Zellij even when Homebrew is the preferred macOS installer', () => {
  for (const platform of ['darwin', 'linux', 'wsl']) {
    assert.deepEqual(buildUtilityUpdateAction(zellij, 'cargo', { platform }), cargo, platform);
  }
  assert.equal(buildUtilityUpdateAction(zellij, 'cargo', { platform: 'win32' }), null);
  for (const source of ['PATH', 'user-bin', 'pacman', 'apk', 'bundled (test)']) {
    assert.equal(buildUtilityUpdateAction(zellij, source, { platform: 'linux' }), null, source);
  }
  const activePath = '/opt/homebrew/Cellar/zellij/4.7.14/bin/zellij';
  assert.deepEqual(buildUtilityUpdateAction(zellij, 'brew', { platform: 'darwin', activePath }), {
    cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'zellij'], label: 'brew upgrade zellij',
  });
});

test('#1306 validate Cargo actions and restrict Linux installers to Linux and WSL', () => {
  const installLinux = { cmd: 'cargo', args: ['install', 'zellij', '--locked'], label: 'ignored' };
  const item = { installLinux, installUnix: cargo };
  for (const platform of ['linux', 'wsl']) {
    assert.deepEqual(buildUtilityUpdateAction(item, 'cargo', { platform }), {
      ...installLinux, label: 'cargo install zellij --locked',
    });
  }
  assert.deepEqual(buildUtilityUpdateAction(item, 'cargo', { platform: 'darwin' }), cargo);
  const invalid = { cmd: 'cargo', args: ['install', '--path', '.'] };
  assert.equal(buildUtilityUpdateAction({ installUnix: invalid }, 'cargo', { platform: 'linux' }), null);
  assert.deepEqual(buildUtilityUpdateAction({ installLinux: invalid, installUnix: cargo }, 'cargo', { platform: 'linux' }), cargo);
});

test('#1306 the shared owner lookup only uses installers for the current platform', () => {
  const installWin = { cmd: 'npm', args: ['install', '-g', 'example'], label: 'npm install -g example' };
  const installMac = { cmd: 'go', args: ['install', 'example.org/tool@latest'], label: 'go install example.org/tool@latest' };
  const item = { installWin, installMac };
  assert.deepEqual(buildUtilityUpdateAction(item, 'npm', { platform: 'win32' }), installWin);
  assert.deepEqual(buildUtilityUpdateAction(item, 'go', { platform: 'darwin' }), installMac);
  assert.equal(buildUtilityUpdateAction(item, 'npm', { platform: 'linux' }), null);
  assert.equal(buildUtilityUpdateAction(item, 'go', { platform: 'win32' }), null);
});

async function checkStatus(t, profile, from) {
  // Reproduce the baseline check before the random walk, independent of catalog ordering.
  const item = { id: 'util-zellij', kind: 'utility', from };
  const plan = {
    env: {
      profile, sandboxPath: 'spaces', npmPrefix: 'default', codexHome: 'default',
      xdg: 'default', lang: 'C', color: 'NO_COLOR',
    },
    harnesses: [{ id: 'codex', from: '1.0.0' }],
    items: [item],
  };
  const sb = createDownlevelSandbox(plan);
  t.after(() => assert.equal(destroySandbox(sb).ok, true));
  const disc = await runHm(sb, ['discover', '--limit', 'all', '--json']);
  assert.equal(disc.code, 0);
  const { seeded } = await seedEnvironment(sb, plan, disc.json);
  assert.equal(seeded.find((s) => s.id === item.id)?.pm, 'cargo');
  const status = await runHm(sb, ['status', '--json']);
  assert.equal(status.code, 0);
  const row = status.json.utilities.find((u) => u.id === item.id);
  assert.equal(row.source, 'cargo');
  assert.equal(row.version, item.from);
  assert.equal(row.latestVersion, TARGET_VERSION);
  assert.deepEqual(checkSeededDownlevelActionability({
    seeded: [item], statusJson: status.json, target: TARGET_VERSION, isCommandAvailable: sandboxCommandAvailable(sb),
  }), []);
  assert.deepEqual(row.updateAction, cargo);
  assert.equal(row.updateWithheldReason, null);
}

for (const [profile, from] of [['brew', '4.7.14'], ['polyglot', '6.12.8']]) {
  test(`#1306 hm status offers an executable Cargo update for Zellij ${from} (${profile})`, {
    skip: process.platform === 'win32' && 'Zellij has no native Windows installer',
    timeout: 120_000,
  }, (t) => checkStatus(t, profile, from));
}

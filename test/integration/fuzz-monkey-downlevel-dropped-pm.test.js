import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkUpdateAll } from '../../scripts/lib/downlevel-oracle.mjs';
import { TARGET_VERSION, buildDownlevelPlan, poolsFromSources } from '../../scripts/lib/downlevel-plan.mjs';
import { runDownlevelPlan } from '../../scripts/lib/downlevel-walk.mjs';
import { HARNESS_CATALOG } from '../../src/catalog.js';
import { classifyInstall, resolveUpdateAction } from '../../src/scanner.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const registry = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'registry.json'), 'utf8'));
const pools = poolsFromSources(HARNESS_CATALOG, registry);

const makeHarnessEntry = (id, overrides = {}) => ({
  id,
  installed: true,
  ignored: false,
  pinnedVersion: null,
  installedVersion: '8.19.25',
  latestVersion: TARGET_VERSION,
  updateStatus: 'outdated',
  inPath: true,
  duplicates: [],
  updateAction: { cmd: 'npm', args: ['install', '-g', `${id}@latest`], label: `npm install -g ${id}@latest` },
  updateGuidance: null,
  ...overrides,
});

const aiderUvAction = (cmd = 'uv') => ({
  label: 'uv tool upgrade aider-chat',
  cmd,
  args: ['tool', 'upgrade', 'aider-chat'],
});

test('#1153 checkUpdateAll allows a harness owning dropped PM across win32/darwin/linux without weakening negative checks', () => {
  const before = new Map([
    ['codex', makeHarnessEntry('codex', { installedVersion: '4.8.0' })],
    ['aider', makeHarnessEntry('aider', { updateAction: aiderUvAction('uv') })],
  ]);
  const after = new Map([
    ['codex', makeHarnessEntry('codex', { installedVersion: TARGET_VERSION, updateStatus: 'up-to-date' })],
    ['aider', makeHarnessEntry('aider', { updateAction: aiderUvAction('uv') })],
  ]);
  const seeded = new Set(['codex', 'aider']);
  const seededVersions = new Map([
    ['codex', '4.8.0'],
    ['aider', '8.19.25'],
  ]);
  const json = {
    ok: false,
    results: [
      { id: 'codex', ok: true },
      { id: 'aider', ok: false },
    ],
    manualTargets: [],
  };
  const isCommandAvailable = (cmd) => cmd === 'npm';

  for (const platform of ['win32', 'darwin', 'linux']) {
    for (const droppedPms of [new Map([['aider', 'uv']]), { aider: 'uv' }]) {
      const violations = checkUpdateAll({
        json,
        code: 1,
        before,
        after,
        target: TARGET_VERSION,
        seeded,
        seededVersions,
        isCommandAvailable,
        droppedPms,
        platform,
      });
      assert.deepEqual(violations, [], `expected no violations on ${platform} with dropped uv for aider`);
    }
  }

  // Case-insensitive match on Windows (`UV` vs `uv`), case-sensitive on POSIX, and strict explicit `.exe` check.
  assert.deepEqual(
    checkUpdateAll({
      json,
      code: 1,
      before: new Map([
        ['codex', before.get('codex')],
        ['aider', makeHarnessEntry('aider', { updateAction: aiderUvAction('UV') })],
      ]),
      after,
      target: TARGET_VERSION,
      seeded,
      seededVersions,
      isCommandAvailable,
      droppedPms: { aider: 'uv' },
      platform: 'win32',
    }),
    []
  );

  for (const posixPlatform of ['darwin', 'linux']) {
    const posixCaseMismatch = checkUpdateAll({
      json,
      code: 1,
      before: new Map([
        ['codex', before.get('codex')],
        ['aider', makeHarnessEntry('aider', { updateAction: aiderUvAction('UV') })],
      ]),
      after,
      target: TARGET_VERSION,
      seeded,
      seededVersions,
      isCommandAvailable,
      droppedPms: { aider: 'uv' },
      platform: posixPlatform,
    });
    assert.deepEqual(posixCaseMismatch.map((v) => `${v.id}:${v.item}`), ['downlevel-not-actionable:aider']);
  }

  const winExeMismatch = checkUpdateAll({
    json,
    code: 1,
    before: new Map([
      ['codex', before.get('codex')],
      ['aider', makeHarnessEntry('aider', { updateAction: aiderUvAction('uv.exe') })],
    ]),
    after,
    target: TARGET_VERSION,
    seeded,
    seededVersions,
    isCommandAvailable,
    droppedPms: { aider: 'uv' },
    platform: 'win32',
  });
  assert.deepEqual(winExeMismatch.map((v) => `${v.id}:${v.item}`), ['downlevel-not-actionable:aider']);

  // Negative 1: wrong unavailable PM (`pipx` / `cargo`) for aider still fails `downlevel-not-actionable`.
  for (const wrongCmd of ['pipx', 'cargo']) {
    const wrongPm = checkUpdateAll({
      json,
      code: 1,
      before: new Map([
        ['codex', before.get('codex')],
        ['aider', makeHarnessEntry('aider', { updateAction: { label: `${wrongCmd} upgrade aider-chat`, cmd: wrongCmd, args: ['upgrade', 'aider-chat'] } })],
      ]),
      after,
      target: TARGET_VERSION,
      seeded,
      seededVersions,
      isCommandAvailable,
      droppedPms: { aider: 'uv' },
      platform: 'win32',
    });
    assert.deepEqual(wrongPm.map((v) => `${v.id}:${v.item}`), ['downlevel-not-actionable:aider']);
  }

  // Negative 2: `Manual update required` with cmd: null and empty updateGuidance still fails.
  const manualFail = checkUpdateAll({
    json: { ok: true, results: [{ id: 'codex', ok: true }], manualTargets: [{ id: 'aider' }] },
    code: 0,
    before: new Map([
      ['codex', before.get('codex')],
      ['aider', makeHarnessEntry('aider', { updateAction: { label: 'Manual update required', cmd: null, args: [] }, updateGuidance: null })],
    ]),
    after,
    target: TARGET_VERSION,
    seeded,
    seededVersions,
    isCommandAvailable,
    droppedPms: { aider: 'uv' },
  });
  assert.deepEqual(manualFail.map((v) => `${v.id}:${v.item}`), ['downlevel-not-actionable:aider']);

  // Negative 3: missing latestVersion, not detected, or marked up-to-date still fail even when PM is allowed.
  const missingLatest = checkUpdateAll({
    json,
    code: 1,
    before: new Map([
      ['codex', before.get('codex')],
      ['aider', makeHarnessEntry('aider', { latestVersion: null, updateAction: aiderUvAction('uv') })],
    ]),
    after,
    target: TARGET_VERSION,
    seeded,
    seededVersions,
    isCommandAvailable,
    droppedPms: { aider: 'uv' },
  });
  assert.deepEqual(missingLatest.map((v) => `${v.id}:${v.item}`), ['downlevel-missing-latest:aider']);

  const notDetected = checkUpdateAll({
    json: { ok: true, results: [{ id: 'codex', ok: true }], manualTargets: [] },
    code: 0,
    before: new Map([
      ['codex', before.get('codex')],
      ['aider', makeHarnessEntry('aider', { installed: false, updateAction: aiderUvAction('uv') })],
    ]),
    after,
    target: TARGET_VERSION,
    seeded,
    seededVersions,
    isCommandAvailable,
    droppedPms: { aider: 'uv' },
  });
  assert.deepEqual(notDetected.map((v) => `${v.id}:${v.item}`), ['downlevel-not-detected:aider']);

  const notOutdated = checkUpdateAll({
    json,
    code: 1,
    before: new Map([
      ['codex', before.get('codex')],
      ['aider', makeHarnessEntry('aider', { updateStatus: 'up-to-date', updateAction: aiderUvAction('uv') })],
    ]),
    after,
    target: TARGET_VERSION,
    seeded,
    seededVersions,
    isCommandAvailable,
    droppedPms: { aider: 'uv' },
  });
  assert.deepEqual(notOutdated.map((v) => `${v.id}:${v.item}`), ['downlevel-not-outdated:aider']);

  // Negative 4: per-harness scoping — allowing `uv` for aider must NEVER allow `uv` for codex.
  const crossLeak = checkUpdateAll({
    json,
    code: 1,
    before: new Map([
      ['codex', makeHarnessEntry('codex', { installedVersion: '4.8.0', updateAction: aiderUvAction('uv') })],
      ['aider', makeHarnessEntry('aider', { updateAction: aiderUvAction('uv') })],
    ]),
    after,
    target: TARGET_VERSION,
    seeded,
    seededVersions,
    isCommandAvailable,
    droppedPms: { aider: 'uv' },
  });
  assert.deepEqual(crossLeak.map((v) => `${v.id}:${v.item}`), ['downlevel-not-actionable:codex']);
});

test('#1153 Windows aider receipt detection classifies uv tool ownership and upgrade command', () => {
  const aider = HARNESS_CATALOG.find((h) => h.id === 'aider');
  assert.ok(aider, 'aider exists in HARNESS_CATALOG');

  const home = 'C:\\Users\\test';
  const appData = 'C:\\Users\\test\\AppData\\Roaming';
  const binDir = 'C:\\Users\\test\\.local\\bin';
  const binPath = `${binDir}\\aider.cmd`;
  const receiptPath = `${appData}\\uv\\data\\tools\\aider-chat\\uv-receipt.toml`;
  const fakeFs = {
    existsSync: (p) => String(p).toLowerCase() === receiptPath.toLowerCase(),
    statSync: (p) => {
      if (String(p).toLowerCase() === receiptPath.toLowerCase()) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    lstatSync: () => ({ isSymbolicLink: () => false }),
    realpathSync: (p) => p,
  };

  const meta = classifyInstall(
    { path: binPath, dir: binDir, command: 'aider', ext: '.cmd' },
    aider,
    new Map(),
    [],
    { platform: 'win32', homeDir: home, env: { USERPROFILE: home, HOME: home, APPDATA: appData }, fs: fakeFs }
  );
  assert.equal(meta.source, 'uv tool');
  assert.equal(meta.packageManager, 'uv');
  assert.equal(meta.packageName, 'aider-chat');

  const action = resolveUpdateAction({ ...aider, ...meta });
  assert.deepEqual(action, {
    label: 'uv tool upgrade aider-chat',
    cmd: 'uv',
    args: ['tool', 'upgrade', 'aider-chat'],
  });
});

function assertAiderReplay(res, expectedSteps) {
  assert.equal(res.ok, true, JSON.stringify(res.violations));
  assert.deepEqual(res.violations, []);
  // The sandbox can skip an install and seed a fallback harness instead.
  assert.deepEqual(res.seeded.find((entry) => entry.id === 'aider'), {
    id: 'aider', kind: 'harness', from: '8.19.25', pm: 'uv',
  }, JSON.stringify(res.skipped));
  assert.equal(res.steps.length, expectedSteps);
  assert.ok(res.upgraded.some((entry) => entry.id === 'aider' && entry.from === '8.19.25'),
    'hm update --all must report the seeded aider even when uv is unavailable');
}

test('#1153 runDownlevelPlan allows seeded aider under npm-only profile on status and update-all', async () => {
  const base = buildDownlevelPlan({ seed: 4204096204, steps: 3, pools, profile: 'npm-only' });
  const targetedPlan = {
    ...base,
    env: { ...base.env, profile: 'npm-only', runtimeProfile: 'none' },
    harnesses: [
      { id: 'codex', from: '4.8.0' },
      { id: 'aider', from: '8.19.25' },
    ],
    items: [],
    skills: [],
    walk: [
      { i: 0, action: 'status' },
      { i: 1, action: 'update-all' },
      { i: 2, action: 'status' },
    ],
  };

  assertAiderReplay(await runDownlevelPlan(targetedPlan), 3);
});

test('#1153 issue replay seed 4204096204 (npm-only, 14 steps) passes with zero violations', async () => {
  const plan = buildDownlevelPlan({ seed: 4204096204, steps: 14, pools, profile: 'npm-only' });
  assertAiderReplay(await runDownlevelPlan(plan), 14);
});

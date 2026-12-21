import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkCacheAndLocks, getItemFixTier } from '../../src/doctor.js';
import { planDoctorFix, applyDoctorFix } from '../../src/doctor-fixers.js';
import { attachDiskFootprints, attachDiskFootprintsAsync, buildDataDirMap } from '../../src/sessions.js';
import { rmTemp } from '../helpers/rm-temp.js';

const nowMs = Date.UTC(2026, 0, 10);
const day = 24 * 60 * 60 * 1000;

function sandbox(t) {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cache-')));
  t.after(() => rmTemp(homeDir));
  const dataDirMap = buildDataDirMap({ homeDir });
  return { homeDir, dataDirMap, nowMs, thresholdBytes: 100 };
}

function file(dir, name, bytes, age = day) {
  const target = path.join(dir, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.alloc(bytes), { mode: 0o600 });
  const seconds = (nowMs - age) / 1000;
  fs.utimesSync(target, seconds, seconds);
  return target;
}

function diagnose(harness, opts, total, eligible, kind = 'cache-bloat') {
  const { items, cacheBloat, dataFootprints } = checkCacheAndLocks([harness], opts);
  const item = items.find((it) => it.kind === kind);
  assert.ok(item);
  const records = kind === 'cache-bloat' ? cacheBloat : dataFootprints;
  for (const value of [records[0], item, item.pruneTarget]) {
    assert.equal(value.cacheBytes, total);
    assert.equal(value.reclaimableCacheBytes, eligible);
  }
  return item;
}

for (const [platform, isWsl] of [['win32', false], ['darwin', false], ['linux', false], ['linux', true]]) {
  test(`#1210 ${isWsl ? 'WSL' : platform}: recent files report 0 B reclaimable and no Tier 1 prune`, async (t) => {
    const opts = { ...sandbox(t), platform, isWsl };
    const [dir] = opts.dataDirMap.opencode.cacheDirs;
    const active = file(dir, 'active', 120, day - 2000);
    file(dir, 'sub/future', 20, -2000);
    const [h] = attachDiskFootprints([{ id: 'opencode' }], opts);
    const item = diagnose(h, opts, 140, 0);
    assert.match(item.detail, /140 B/);
    assert.match(item.detail, /reclaimable cache: 0 B/);
    assert.doesNotMatch(item.detail, /safely pruned|with confirmation/i);
    assert.equal(item.severity, 'info');
    assert.equal(item.pruneTarget.canPrune, false);
    assert.deepEqual(item.actions, ['open-path']);
    assert.equal(getItemFixTier(item), 'manual-guided');
    const plan = await planDoctorFix(item, opts);
    assert.equal(plan.status, 'skipped');
    assert.equal(plan.estimatedBytes, 0);
    assert.equal(fs.statSync(active).size, 120);
  });
}

test('#1210 scan, plan and apply agree at the inclusive 24-hour cutoff', async (t) => {
  const opts = sandbox(t);
  const [dir] = opts.dataDirMap.codex.cacheDirs;
  const stale = file(dir, 'older', 80, day + 2000);
  const cutoff = file(dir, 'sub/cutoff', 40);
  const recent = file(dir, 'sub/recent', 110, day - 2000);
  const [h] = await attachDiskFootprintsAsync([{ id: 'codex' }], opts);
  const item = diagnose(h, opts, 230, 120);
  assert.match(item.detail, /230 B/);
  assert.match(item.detail, /reclaimable cache: 120 B/);
  assert.equal(getItemFixTier(item), 'confirm-with-diff');
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'planned');
  assert.equal(plan.estimatedBytes, 120);
  const result = await applyDoctorFix(plan, opts);
  assert.equal(result.freedBytes, 120);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(cutoff), false);
  assert.equal(fs.statSync(recent).size, 110);
});

test('#1210 large data and capped notices distinguish total cache from eligible files', (t) => {
  const opts = sandbox(t);
  const [dir] = opts.dataDirMap.claude.cacheDirs;
  file(dir, 'recent', 20, 0);
  file(dir, 'old', 10);
  const h = { id: 'claude', cacheBytes: 30, cacheDirs: [dir], dataBytes: 500 };
  for (const harness of [h, { ...h, dataBytes: 50, diskFootprintCapped: true }]) {
    const item = diagnose(harness, opts, 30, 10, 'data-footprint');
    assert.match(item.detail, /30 B/);
    assert.match(item.detail, /reclaimable cache: 10 B/);
    assert.equal(item.pruneTarget.canPrune, false);
  }
  const unscanned = diagnose({ ...h, diskFootprintUnscanned: true }, opts, null, null, 'data-footprint');
  assert.equal(unscanned.pruneTarget.canPrune, false);
});

test('#1210 respects custom age, disabled guard and retention-managed directories', async (t) => {
  const opts = sandbox(t);
  const [dir] = opts.dataDirMap.claude.cacheDirs;
  const debug = path.join(opts.homeDir, '.claude', 'debug');
  file(debug, 'managed', 15, day * 2);
  file(dir, 'old', 150, 60000);
  file(dir, 'recent', 10, 0);
  const h = { id: 'claude', cacheBytes: 175, cacheDirs: [debug, dir] };
  for (const [minAgeMs, expected] of [[day, 0], [60000, 150], [0, 160]]) {
    const options = { ...opts, minAgeMs };
    const item = diagnose(h, options, 175, expected);
    const plan = await planDoctorFix(item, options);
    assert.equal(plan.estimatedBytes, expected);
    assert.equal(plan.status, expected ? 'planned' : 'skipped');
  }
});

test('#1210 missing roots and symlinked ancestors never count as reclaimable', (t) => {
  const opts = sandbox(t);
  const dir = path.join(opts.homeDir, 'alias', 'cache');
  const h = { id: 'opencode', cacheDirs: [dir], cacheBytes: 200 };
  assert.equal(diagnose(h, opts, 200, 0).pruneTarget.canPrune, false);
  const real = path.join(opts.homeDir, 'real');
  file(real, 'cache/old', 200);
  fs.symlinkSync(real, path.dirname(dir), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(diagnose(h, opts, 200, 0).pruneTarget.canPrune, false);
});

test('#1210 Windows LOCALAPPDATA outside home and a file refreshed after diagnosis', async (t) => {
  const opts = { ...sandbox(t), platform: 'win32' };
  opts.localAppDataDir = path.join(opts.homeDir, 'Local');
  opts.homeDir = path.join(opts.homeDir, 'Home');
  fs.mkdirSync(opts.homeDir);
  const dir = path.join(opts.localAppDataDir, 'hermes', 'cache');
  file(dir, 'active', 125);
  const h = { id: 'hermes', cacheDirs: [dir], cacheBytes: 125 };
  const item = diagnose(h, opts, 125, 125);
  assert.equal(getItemFixTier(item), 'safe-auto');
  file(dir, 'active', 125, 0);
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'skipped');
  assert.equal(plan.estimatedBytes, 0);
  assert.equal(plan.fixTier, 'manual-guided');
});

test('#1210 a capped scan cannot double count overlapping roots or promise a blocked prune', (t) => {
  const opts = sandbox(t);
  const [dir] = opts.dataDirMap.claude.cacheDirs;
  const debug = path.join(opts.homeDir, '.claude', 'debug');
  file(dir, 'nested/old', 200);
  file(dir, 'active', 10, 0);
  file(debug, 'managed', 150);
  const h = { id: 'claude', cacheDirs: [dir], cacheBytes: 120, diskFootprintCapped: true };
  assert.equal(diagnose(h, opts, 210, 200).pruneTarget.canPrune, true);
  assert.equal(diagnose({ ...h, cacheDirs: [dir, path.join(dir, 'nested')] }, opts, 120, 0).pruneTarget.canPrune, false);
  assert.equal(diagnose({ ...h, cacheDirs: [dir, debug] }, opts, 360, 0).pruneTarget.canPrune, false);
});

test('#1210 a cap before the cache still permits a bounded cache measurement', (t) => {
  const opts = sandbox(t);
  const [dir] = opts.dataDirMap.opencode.cacheDirs;
  file(dir, 'old', 128);
  file(dir, 'recent', 40, 0);
  const h = { id: 'opencode', cacheDirs: [dir], cacheBytes: 0, diskFootprintCapped: true };
  const item = diagnose(h, opts, 168, 128);
  assert.equal(item.pruneTarget.canPrune, true);
  assert.match(item.subtitle, /≥ 168 B/);
  const unscanned = diagnose({ ...h, diskFootprintUnscanned: true }, opts, null, null, 'data-footprint');
  assert.equal(unscanned.pruneTarget.canPrune, false);
});

test('#1210 a protected cache nested inside a prune root blocks both directory orders', async (t) => {
  const opts = sandbox(t);
  const root = path.join(opts.homeDir, '.claude');
  const debug = path.join(root, 'debug');
  file(debug, 'managed', 150);
  for (const cacheDirs of [[root, debug], [debug, root]]) {
    const harness = { id: 'claude', cacheDirs, cacheBytes: 150 };
    const item = diagnose(harness, opts, 150, 0);
    assert.equal(item.pruneTarget.canPrune, false);
    const plan = await planDoctorFix({
      kind: 'cache-bloat', harness, cacheDirs, thresholdBytes: 100, pruneTarget: { canPrune: true },
    }, opts);
    assert.equal(plan.status, 'failed');
    assert.match(plan.error, /overlapping/);
  }
});

test('#1210 null options use the default thresholds without marking a missing cache as safe', () => {
  const h = { id: 'opencode', cacheBytes: 300 * 1024 * 1024, cacheDirs: ['/fake/.cache/opencode'] };
  assert.equal(diagnose(h, null, h.cacheBytes, 0).pruneTarget.canPrune, false);
});

test('#1210 exact duplicate paths count once and macOS case variants cannot hide protected roots', async (t) => {
  const opts = { ...sandbox(t), platform: 'darwin' };
  const root = path.join(opts.homeDir, '.claude');
  file(root, 'old', 150);
  const h = { id: 'claude', cacheBytes: 150, cacheDirs: [root, root + path.sep] };
  const item = diagnose(h, opts, 150, 150);
  const plan = await planDoctorFix(item, opts);
  assert.deepEqual(plan.cacheDirs, [root]);
  assert.equal(plan.estimatedBytes, 150);
  const protectedDir = path.join(opts.homeDir, '.CLAUDE', 'debug');
  const overlap = diagnose({ ...h, cacheDirs: [root, protectedDir] }, opts, 150, 0);
  assert.equal(overlap.pruneTarget.canPrune, false);
});

for (const [platform, isWsl] of [['win32', false], ['darwin', false], ['linux', false], ['linux', true]]) {
  test(`#1442 ${isWsl ? 'WSL' : platform}: eligible cache below 250 MB survives a capped footprint`, async (t) => {
    const opts = { ...sandbox(t), platform, isWsl, thresholdBytes: undefined };
    const minimum = 10 * 1024 * 1024;
    const dir = path.join(opts.homeDir, '.hermes', 'cache');
    const recent = file(dir, 'recent', 64, day - 2000);
    const stale = file(dir, 'stale', 0);
    fs.truncateSync(stale, minimum);
    fs.utimesSync(stale, 1, 1);
    const h = { id: 'hermes', cacheDirs: [dir], dataBytes: 231 * 1024 * 1024, cacheBytes: 0, diskFootprintCapped: true };
    const item = diagnose(h, opts, minimum + 64, minimum);
    assert.equal(item.footprintCapped, true);
    assert.equal(item.severity, 'warn');
    assert.match(item.detail, /entry cap reached/);
    assert.doesNotMatch(item.detail, /exceeds/);
    assert.deepEqual(item.actions, ['prune-cache']);
    assert.equal(getItemFixTier(item, opts), 'safe-auto');
    const plan = await planDoctorFix(item, opts);
    assert.equal(plan.status, 'planned');
    assert.equal(plan.estimatedBytes, minimum);
    assert.equal(plan.skippedRecentCount, 1);
    const complete = diagnose({ ...h, cacheBytes: minimum + 64, diskFootprintCapped: false }, opts, minimum + 64, minimum);
    assert.equal(getItemFixTier(complete, opts), 'safe-auto');
    const applied = await applyDoctorFix(plan, opts);
    assert.equal(applied.freedBytes, minimum);
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.statSync(recent).size, 64);
    assert.equal(diagnose(h, opts, 64, 0, 'data-footprint').pruneTarget.canPrune, false);
  });
}

test('#1442 capped logs need Tier 2 and a fresh measurement above the configured minimum', async (t) => {
  const opts = { ...sandbox(t), minReclaimableCacheBytes: 40 };
  const [dir] = opts.dataDirMap.codex.cacheDirs;
  file(dir, 'old', 39);
  file(dir, 'active', 20, 0);
  const h = { id: 'codex', cacheDirs: [dir], diskFootprintCapped: true, cacheBytes: 59 };
  assert.equal(diagnose(h, opts, 59, 39, 'data-footprint').pruneTarget.canPrune, false);
  file(dir, 'extra', 2);
  const item = diagnose(h, opts, 61, 41);
  assert.equal(getItemFixTier(item, opts), 'confirm-with-diff');
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.fixTier, 'confirm-with-diff');
  assert.equal(plan.estimatedBytes, 41);
  file(dir, 'extra', 2, 0);
  assert.equal((await planDoctorFix(item, opts)).status, 'skipped');
  const { items } = checkCacheAndLocks([{ ...h, diskFootprintCapped: false }], opts);
  assert.equal(items.some((it) => it.kind === 'cache-bloat'), false);
});

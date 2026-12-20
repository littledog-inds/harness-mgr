import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import { attachDiskFootprints, attachDiskFootprintsAsync, buildDataDirMap } from '../../src/sessions.js';
import { checkCacheAndLocks, getItemFixTier, runDoctorDiagnostics } from '../../src/doctor.js';

function sandbox(t) {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1209-')));
  t.after(() => rmTemp(homeDir));
  return homeDir;
}

function write(root, name, size) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(size));
}

async function scan(id, dataDirMap, opts = {}) {
  const sync = [{ id }];
  const asyncRows = [{ id }];
  attachDiskFootprints(sync, { dataDirMap, ...opts });
  await attachDiskFootprintsAsync(asyncRows, { dataDirMap, ...opts });
  assert.deepEqual(asyncRows, sync);
  return sync[0];
}

for (const platform of ['win32', 'darwin', 'linux', 'wsl']) {
  test(`#1209 ${platform} excludes only Hermes runtime roots and reads OpenCode under XDG`, async (t) => {
    const homeDir = sandbox(t);
    const localAppDataDir = path.join(homeDir, 'Local');
    const env = platform === 'wsl' ? { WSL_DISTRO_NAME: 'test' } : {};
    const opts = { homeDir, localAppDataDir, platform: platform === 'wsl' ? 'linux' : platform, env };
    const map = buildDataDirMap(opts);
    const root = platform === 'win32' ? path.join(localAppDataDir, 'hermes') : path.join(homeDir, '.hermes');
    for (const name of ['node', 'tools/python-3', 'runtime', 'installs', 'bin']) {
      write(root, name + '/binary', 500);
    }
    write(root, 'sessions/bin/history', 70);
    write(root, 'cache/entry', 12);
    write(root, 'node-data/state', 3);
    const h = await scan('hermes', map, { maxEntriesPerHarness: 8 });
    assert.equal(h.dataBytes, 85);
    assert.equal(h.cacheBytes, 12);
    assert.equal(h.diskFootprintEntries, 7);
    assert.equal(h.diskFootprintCapped, false);
    assert.equal(checkCacheAndLocks([h], { thresholdBytes: 100 }).items.length, 0);

    write(localAppDataDir, 'opencode/legacy', 300);
    write(homeDir, '.local/share/opencode/opencode.db', 20);
    write(homeDir, '.config/opencode/config', 1);
    assert.equal((await scan('opencode', map)).dataBytes, 21);
    const xdgDataHome = path.join(homeDir, 'custom data');
    write(xdgDataHome, 'opencode/opencode-beta.db', 60);
    const redirected = buildDataDirMap({ ...opts, env: { ...env, XDG_DATA_HOME: xdgDataHome } });
    assert.equal((await scan('opencode', redirected)).dataBytes, 61);
    assert.deepEqual(buildDataDirMap({ ...opts, xdgDataHome }).opencode, redirected.opencode);
    for (const invalid of ['relative', '//remote/share', path.join(homeDir, 'x') + '/../outside']) {
      assert.deepEqual(buildDataDirMap({ ...opts, xdgDataHome: invalid }).opencode, map.opencode);
    }
  });
}

test('#1209 Doctor distinguishes data and cache and ranks measured child trees across roots', async (t) => {
  const homeDir = sandbox(t);
  const map = buildDataDirMap({ homeDir });
  const [config, data] = map.opencode.dataDirs;
  write(data, 'opencode.db', 500);
  write(data, 'downloads/a', 25);
  write(data, 'downloads/archive/b', 20);
  write(data, 'bin/old', 30);
  write(config, 'plugins/a', 30);
  write(config, 'other/a', 29);
  write(map.opencode.cacheDirs[0], 'independent/cache', 10);
  const h = await scan('opencode', map);
  const result = checkCacheAndLocks([h], { thresholdBytes: 100 });
  assert.equal(result.cacheBloat.length, 0);
  assert.equal(result.dataFootprints[0].sizeBytes, 634);
  const [item] = result.items;
  assert.equal(item.kind, 'data-footprint');
  assert.equal(item.key, 'data-footprint:opencode');
  assert.equal(item.severity, 'info');
  assert.equal(getItemFixTier(item), 'manual-guided');
  assert.deepEqual(item.actions, ['open-path']);
  assert.match(item.detail, /downloads\/ 45 B, bin\/ 30 B, plugins\/ 30 B/);
  assert.doesNotMatch(item.detail, /other|opencode\.db|independent/);
  assert.ok(!item.detail.includes(homeDir));
  const doctor = runDoctorDiagnostics({
    homeDir, cwd: null, pathEnv: '', env: {}, harnesses: [h], cacheThresholdBytes: 100, configFiles: [],
  });
  assert.equal(doctor.summary.byKind['data-footprint'], 1);
  assert.equal(doctor.summary.byKind['cache-bloat'], undefined);
  assert.equal(doctor.items.find((i) => i.key === item.key).detail, item.detail);
  fs.utimesSync(path.join(map.opencode.cacheDirs[0], 'independent/cache'), 1, 1);
  const [cache] = checkCacheAndLocks([h], { homeDir, thresholdBytes: 9 }).items;
  assert.equal(cache.kind, 'cache-bloat');
  assert.deepEqual(cache.actions, ['prune-cache']);
  assert.doesNotMatch(cache.detail, /downloads/);
});

test('#1209 Antigravity conversations stay manual and respect the entry cap and depth limit', async (t) => {
  const homeDir = sandbox(t);
  const map = buildDataDirMap({ homeDir });
  const [root] = map.agy.dataDirs;
  write(root, 'conversations/a', 25);
  write(root, 'conversations/b', 25);
  const h = await scan('agy', map, { maxEntriesPerHarness: 2 });
  assert.equal(h.dataBytes, 25);
  assert.equal(h.diskFootprintCapped, true);
  const { items } = checkCacheAndLocks([h], { homeDir, thresholdBytes: 20, stateBloatThresholdBytes: 50 });
  assert.match(items.find((i) => i.kind === 'data-footprint').detail, /conversations\/ ≥ 25 B/);
  const state = items.find((i) => i.key === 'state-bloat:agy:conversations');
  assert.equal(state.sizeBytes, 50);
  assert.equal(getItemFixTier(state), 'manual-guided');
  assert.deepEqual(state.actions, ['open-path']);
  assert.equal((await scan('agy', map, { maxDepth: 1 })).dataBytes, 0);
  assert.equal((await scan('gemini', map)).dataBytes, 0);
});

test('#1209 OpenCode reports independent SQLite bundles, including orphan sidecars, under XDG', (t) => {
  const homeDir = sandbox(t);
  const xdgDataHome = path.join(homeDir, 'custom');
  const root = path.join(xdgDataHome, 'opencode');
  write(root, 'opencode.db', 100);
  write(root, 'opencode-1.2.db', 60);
  write(root, 'opencode-1.2.db-wal', 30);
  write(root, 'opencode-1.2.db-shm', 10);
  write(root, 'opencode-orphan.db-wal', 400);
  write(root, 'opencode-small.db', 99);
  write(root, 'opencode-ignored.db.bak', 900);
  write(root, 'other.db', 900);
  const opts = { homeDir, env: { XDG_DATA_HOME: xdgDataHome }, stateBloatThresholdBytes: 100 };
  const { items } = checkCacheAndLocks([], opts);
  assert.equal(items.length, 3);
  assert.equal(new Set(items.map((i) => i.key)).size, 3);
  assert.equal(items.find((i) => i.key === 'state-bloat:opencode:db').sizeBytes, 100);
  const variant = items.find((i) => i.path === path.join(root, 'opencode-1.2.db'));
  assert.equal(variant.sizeBytes, 100);
  assert.equal(variant.stateBloat.walBytes, 30);
  assert.match(variant.detail, /VACUUM/);
  const orphan = items.find((i) => i.path === root);
  assert.equal(orphan.severity, 'error');
  assert.doesNotMatch(orphan.detail, /VACUUM|sqlite3/);
  for (const i of items) {
    assert.ok(!i.detail.includes(homeDir));
    assert.deepEqual(i.actions, ['open-path']);
  }
  const capped = checkCacheAndLocks([], { ...opts, stateProbeMaxEntries: 1 });
  assert.ok(capped.items.some((i) => i.stateBloat.truncated && i.severity === 'info'));
  assert.ok(capped.items.some((i) => i.key === 'state-bloat:opencode:db'));
});

test('#1209 directory names cannot inject paths, credentials or controls into the breakdown', async (t) => {
  const homeDir = sandbox(t);
  const map = buildDataDirMap({ homeDir });
  const [root] = map.grok.dataDirs;
  const sensitive = ['sk', 'x'.repeat(20)].join('-');
  write(root, sensitive + '/entry', 55);
  write(root, 'token=private/entry', 40);
  if (process.platform !== 'win32') write(root, 'bad\nname/entry', 30);
  const h = await scan('grok', map);
  const [item] = checkCacheAndLocks([h], { thresholdBytes: 10 }).items;
  assert.match(item.detail, /55 B/);
  assert.doesNotMatch(item.detail, /private|\n|bad|xxxxxxxxxxx/);
  assert.ok(!JSON.stringify(h).includes(sensitive));
});

test('#1209 skips linked runtime data, OpenCode roots and conversations', async (t) => {
  const homeDir = sandbox(t);
  const target = path.join(homeDir, 'elsewhere');
  write(target, 'opencode-test.db', 900);
  const map = buildDataDirMap({ homeDir });
  for (const link of [map.opencode.dataDirs[1], path.join(map.agy.dataDirs[0], 'conversations')]) {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  }
  assert.equal((await scan('opencode', map)).dataBytes, 0);
  assert.equal((await scan('agy', map)).dataBytes, 0);
  assert.deepEqual(checkCacheAndLocks([], { homeDir, stateBloatThresholdBytes: 1 }).items, []);
});

test('#1305 capped cache probes start below the selected home even when the home is a link', async (t) => {
  const root = sandbox(t);
  const homeDir = path.join(root, 'home');
  const target = path.join(root, 'profile');
  fs.mkdirSync(target);
  fs.symlinkSync(target, homeDir, process.platform === 'win32' ? 'junction' : 'dir');
  const dataDirMap = buildDataDirMap({ homeDir });
  write(homeDir, '.cursor/state', 1);
  for (const id of ['claude', 'codex', 'gemini']) {
    const cache = dataDirMap[id].cacheDirs[0];
    write(cache, 'entry', 3);
    for (const scanFootprints of [attachDiskFootprints, attachDiskFootprintsAsync]) {
      const row = { id };
      await scanFootprints([{ id: 'cursor' }, row], { dataDirMap, maxTotalEntries: 1 });
      assert.equal(row.diskFootprintUnscanned, true);
      assert.deepEqual(row.cacheDirs, [cache]);
    }
  }
});

test('#1209 neither scanner follows a linked XDG parent or a linked database', async (t) => {
  const homeDir = sandbox(t);
  const target = path.join(homeDir, 'elsewhere');
  const xdgDataHome = path.join(homeDir, 'redirect', 'data');
  write(target, 'data/opencode/opencode-test.db', 900);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(target, path.dirname(xdgDataHome), linkType);
  const opts = { homeDir, xdgDataHome, stateBloatThresholdBytes: 1 };
  assert.equal((await scan('opencode', buildDataDirMap(opts))).dataBytes, 0);
  assert.deepEqual(checkCacheAndLocks([], opts).items, []);
  const map = buildDataDirMap({ homeDir });
  const root = map.opencode.dataDirs[1];
  write(root, 'opencode-test.db-wal', 20);
  fs.symlinkSync(target, path.join(root, 'opencode-test.db'), linkType);
  const [orphan] = checkCacheAndLocks([], { homeDir, stateBloatThresholdBytes: 20 }).items;
  assert.equal(orphan.stateBloat.dbIsSymlink, true);
  assert.equal(orphan.sizeBytes, 20);
  assert.doesNotMatch(orphan.detail, /VACUUM/);
});

test('#1209 an external XDG directory works through the system temporary path', async (t) => {
  // Keep the OS spelling (on macOS this usually starts with /var).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1209-external-'));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const xdgDataHome = path.join(root, 'data');
  fs.mkdirSync(homeDir);
  write(xdgDataHome, 'opencode/opencode-external.db', 80);
  const opts = { homeDir, xdgDataHome, stateBloatThresholdBytes: 80 };
  assert.equal((await scan('opencode', buildDataDirMap(opts))).dataBytes, 80);
  assert.equal(checkCacheAndLocks([], opts).items[0].sizeBytes, 80);
});

test('#1209 Windows preserves redirected LOCALAPPDATA only for the host home', (t) => {
  const isolated = sandbox(t);
  const redirected = path.join(isolated, 'redirected');
  const previous = process.env.LOCALAPPDATA;
  try {
    process.env.LOCALAPPDATA = redirected;
    const host = buildDataDirMap({ platform: 'win32', homeDir: os.homedir() });
    assert.equal(host.hermes.dataDirs[0], path.join(redirected, 'hermes'));
    const other = buildDataDirMap({ platform: 'win32', homeDir: isolated });
    assert.equal(other.hermes.dataDirs[0], path.join(isolated, 'AppData', 'Local', 'hermes'));
  } finally {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
  }
});

test('#1209 a directory at a database path does not get SQLite maintenance advice', (t) => {
  const homeDir = sandbox(t);
  const root = path.join(homeDir, '.local', 'share', 'opencode');
  write(root, 'opencode-dev.db/child', 100);
  write(root, 'opencode-dev.db-wal', 30);
  const [item] = checkCacheAndLocks([], { homeDir, stateBloatThresholdBytes: 30 }).items;
  assert.equal(item.sizeBytes, 30);
  assert.match(item.detail, /not a regular file/);
  assert.doesNotMatch(item.detail, /sqlite3|VACUUM/);
});

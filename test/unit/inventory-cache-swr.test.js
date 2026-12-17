import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { pinSharedAncestorTimes } from '../helpers/coord-ancestors.js';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate home/config/cache BEFORE importing app modules so tests never read or write real user files.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-inventory-cache-260-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });
const ENV_KEYS = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'HM_CONFIG_DIR'];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_LOCAL;
process.env.XDG_CONFIG_HOME = ISOLATED_LOCAL;
process.env.XDG_CACHE_HOME = ISOLATED_LOCAL;
process.env.HM_CONFIG_DIR = path.join(ISOLATED_LOCAL, 'harness-mgr');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const { clearWindowsCoordParentCache } = await import('../../src/windows-coord-parent.js');
const { getCacheWipeLockPath } = await import('../../src/fs-safe.js');
const { CACHE_COORD_DIR_NAME } = await import('../../src/coord-parents.js');
const [cacheMod, { runTui }, { DEFAULT_CONFIG }, { stripAnsi }, stateMod, { getEffectiveCatalog }] = await Promise.all([
  import('../../src/inventory-cache.js'),
  import('../../src/tui.js'),
  import('../../src/config.js'),
  import('../../src/ansi.js'),
  import('../../src/tui/state.js'),
  import('../../src/catalog.js'),
]);
const {
  INVENTORY_CACHE_FILE,
  INVENTORY_CACHE_SCHEMA_VERSION,
  INVENTORY_STREAM_BUCKETS,
  loadInventoryCache,
  saveInventoryCache,
  invalidateInventoryCache,
  diffInventoryByStableId,
  partitionWslPathDirs,
  isWslInteropDir,
  sanitizeInventoryForCache,
  findSensitiveInventoryFields,
  statSignature,
  isStatSignatureCurrent,
  hashPathEnv,
  getInventoryCachePath,
} = cacheMod;
const { createInitialTuiState, hydrateStateFromInventoryCache, patchInventoryBucket } = stateMod;

const IS_WIN = process.platform === 'win32';
// Windows locks use the OS profile, ignoring HOME and USERPROFILE. Sibling workers
// changing the shared lock directory can invalidate a cold verification before save.
const coordProfile = IS_WIN
  ? fs.realpathSync.native(fs.mkdtempSync(path.join(os.userInfo().homedir, 'hm-260-')))
  : null;
if (coordProfile) {
  beforeEach((t) => {
    const user = os.userInfo();
    t.mock.method(os, 'userInfo', () => ({ ...user, homedir: coordProfile }));
    pinSharedAncestorTimes(t, coordProfile);
  });
  after(() => {
    clearWindowsCoordParentCache();
    rmTemp(coordProfile);
  });
}

// Assembled at runtime so no secret-shaped literal sits in the source tree.
const FAKE_API_KEY = ['sk', 'ant', 'api03', 'A'.repeat(32)].join('-');
const FAKE_GH_TOKEN = `ghp_${'b'.repeat(36)}`;
const FAKE_URL_CREDS = `https://user:${'p'.repeat(12)}@registry.example.com/pkg`;

function tmpConfigDir(label) {
  const dir = fs.mkdtempSync(path.join(ISOLATED_ROOT, `${label}-`));
  return dir;
}

function liveHarness(id, extra = {}) {
  return {
    id,
    name: `Name ${id}`,
    vendor: 'Vendor',
    category: 'cli',
    tier: 1,
    commands: [id],
    installed: true,
    ignored: false,
    inPath: true,
    activePath: `/usr/local/bin/${id}`,
    activeDir: '/usr/local/bin',
    activeCommand: id,
    installedVersion: '1.0.0',
    latestVersion: '1.1.0',
    updateStatus: 'outdated',
    binaryMtimeMs: 1700000000123.75,
    binarySizeBytes: 4096,
    source: 'npm global',
    packageManager: 'npm',
    arch: 'arm64',
    hostArch: 'arm64',
    archStatus: 'native',
    archMismatch: false,
    health: 'ok',
    duplicates: [],
    npmInstalls: [],
    updateAction: { label: `npm i -g ${id}@latest`, cmd: 'npm', args: ['i', '-g', `${id}@latest`] },
    removeAction: { type: 'npm-uninstall', filePath: `/usr/local/bin/${id}`, label: 'Remove' },
    doctorAction: { label: `${id} doctor`, cmd: id, args: ['doctor'] },
    ...extra,
  };
}

function liveSnapshot() {
  return {
    harnesses: [
      liveHarness('claude'),
      liveHarness('codex', {
        env: { ANTHROPIC_API_KEY: FAKE_API_KEY },
        authToken: FAKE_GH_TOKEN,
        apiKey: FAKE_API_KEY,
        installedVersion: FAKE_API_KEY, // secret-looking value in an allowlisted field
        source: FAKE_URL_CREDS,
      }),
    ],
    utilities: [
      {
        id: 'ripgrep',
        name: 'ripgrep',
        kind: 'utility',
        installed: true,
        version: '14.1.0',
        activePath: '/usr/local/bin/rg',
        inPath: true,
        source: 'PATH',
        worksWith: ['claude', 'codex'],
        install: { label: 'brew install ripgrep', cmd: 'brew', args: ['install', 'ripgrep'] },
        updateAction: { label: 'brew upgrade ripgrep', cmd: 'brew', args: ['upgrade', 'ripgrep'] },
      },
    ],
    desktopInfo: {
      apps: [
        {
          id: 'claude-desktop',
          name: 'Claude',
          harnessId: 'claude',
          installed: true,
          version: '0.9.0',
          installPath: '/Applications/Claude.app',
          arch: 'arm64',
          launchAction: { cmd: 'open', args: ['-a', 'Claude'] },
        },
      ],
      installed: [],
      appxAvailable: false,
    },
    ecosystem: {
      configs: [{ path: '/home/u/.claude.json', raw: `{"token":"${FAKE_GH_TOKEN}"}` }],
      mcpServers: [
        { id: 'github', env: { GITHUB_TOKEN: FAKE_GH_TOKEN }, args: ['--token', FAKE_GH_TOKEN] },
        { id: 'fs' },
      ],
      mcpGroups: [],
      skills: [{ id: 's1' }, { id: 's2' }, { id: 's3' }],
      lsps: [],
      rules: [],
      hooks: [],
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Cache file: 0600 atomic writes, single-FD symlink-safe reads
// ─────────────────────────────────────────────────────────────────────────────

test('#260 saveInventoryCache: writes <configDir>/inventory-cache.json atomically with mode 0600', () => {
  const configDir = tmpConfigDir('atomic');
  const res = saveInventoryCache(liveSnapshot(), { configDir, fsOps: null });
  assert.equal(res.ok, true);
  const file = path.join(configDir, INVENTORY_CACHE_FILE);
  assert.equal(res.file, file);
  assert.equal(getInventoryCachePath({ configDir }), file);
  if (!IS_WIN) {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'cache file must be owner read/write only');
  }
  assert.deepEqual(fs.readdirSync(configDir), [INVENTORY_CACHE_FILE], 'no temp file may be left behind');

  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.schemaVersion, INVENTORY_CACHE_SCHEMA_VERSION);
  assert.equal(doc.platform, process.platform);
  assert.equal(doc.pathHash, hashPathEnv());
  assert.match(doc.pathHash, /^[0-9a-f]{16}$/);
  assert.ok(Number.isFinite(doc.savedAt));
  assert.deepEqual(Object.keys(doc.buckets).sort(), ['desktopApps', 'ecosystem', 'harnesses', 'utilities']);

  // A second save replaces the file in place and still leaves a single 0600 file.
  const again = saveInventoryCache({ harnesses: [liveHarness('gemini')] }, { configDir, fsOps: null });
  assert.equal(again.ok, true);
  assert.deepEqual(fs.readdirSync(configDir), [INVENTORY_CACHE_FILE]);
  const doc2 = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(doc2.buckets.harnesses.items.map((h) => h.id), ['gemini']);
  assert.equal(doc2.buckets.utilities, undefined, 'a bucket absent from the snapshot is removed');
});

test('#260 saveInventoryCache: never writes through a symlink at the cache path', { skip: IS_WIN }, () => {
  const configDir = tmpConfigDir('symlink-write');
  const victim = path.join(configDir, 'victim.txt');
  fs.writeFileSync(victim, 'do not touch');
  const file = path.join(configDir, INVENTORY_CACHE_FILE);
  fs.symlinkSync(victim, file);

  assert.equal(loadInventoryCache({ configDir }), null, 'a symlinked cache file must not be read');
  assert.equal(saveInventoryCache(liveSnapshot(), { configDir, fsOps: null }).ok, true);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'do not touch', 'the symlink target must be untouched');
  assert.equal(fs.lstatSync(file).isSymbolicLink(), false, 'rename replaces the link with a regular file');
  assert.equal(fs.lstatSync(file).mode & 0o777, 0o600);
});

test('#260 loadInventoryCache: rejects symlinks, oversize, bad schema, other platform, and garbage', { skip: IS_WIN }, () => {
  const configDir = tmpConfigDir('load-reject');
  const file = path.join(configDir, INVENTORY_CACHE_FILE);
  assert.equal(loadInventoryCache({ configDir }), null, 'missing file');

  saveInventoryCache(liveSnapshot(), { configDir, fsOps: null });
  assert.ok(loadInventoryCache({ configDir }), 'sanity: a valid cache loads');

  const real = path.join(configDir, 'real.json');
  fs.renameSync(file, real);
  fs.symlinkSync(real, file);
  assert.equal(loadInventoryCache({ configDir }), null, 'symlink to an otherwise valid cache');
  fs.unlinkSync(file);

  const valid = JSON.parse(fs.readFileSync(real, 'utf8'));
  const write = (doc) => fs.writeFileSync(file, typeof doc === 'string' ? doc : JSON.stringify(doc), { mode: 0o600 });
  write({ ...valid, schemaVersion: INVENTORY_CACHE_SCHEMA_VERSION + 1 });
  assert.equal(loadInventoryCache({ configDir }), null, 'future schema version');
  write({ ...valid, platform: 'plan9' });
  assert.equal(loadInventoryCache({ configDir }), null, 'other platform');
  write(valid);
  assert.equal(loadInventoryCache({ configDir, arch: 'mips' }), null, 'other CPU architecture (for example x64 Node under Rosetta)');
  write(valid);
  assert.equal(loadInventoryCache({ configDir, isWsl: !valid.wsl }), null, 'WSL and non-WSL caches never mix');
  write('{not json');
  assert.equal(loadInventoryCache({ configDir }), null, 'corrupt JSON');
  write('[]');
  assert.equal(loadInventoryCache({ configDir }), null, 'non-object JSON');
  write(' '.repeat(2 * 1024 * 1024 + 1));
  assert.equal(loadInventoryCache({ configDir }), null, 'oversize file');
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.equal(loadInventoryCache({ configDir }), null, 'directory at the cache path');
});

test('#260 loadInventoryCache: PATH-hash mismatch drops PATH-dependent buckets only', () => {
  const configDir = tmpConfigDir('path-hash');
  saveInventoryCache(liveSnapshot(), { configDir, fsOps: null, pathEnv: '/usr/bin:/bin' });

  const same = loadInventoryCache({ configDir, pathEnv: '/usr/bin:/bin' });
  assert.equal(same.pathMatches, true);
  assert.deepEqual(Object.keys(same.buckets).sort(), ['desktopApps', 'ecosystem', 'harnesses', 'utilities']);

  const other = loadInventoryCache({ configDir, pathEnv: '/opt/other/bin:/usr/bin:/bin' });
  assert.equal(other.pathMatches, false);
  assert.deepEqual(Object.keys(other.buckets).sort(), ['desktopApps', 'ecosystem']);
});

test('#260 loadInventoryCache: synchronous load of a full cache stays far under the 50ms Frame-1 budget', () => {
  const configDir = tmpConfigDir('perf');
  const harnesses = Array.from({ length: 200 }, (_, i) => liveHarness(`h${i}`));
  const utilities = Array.from({ length: 200 }, (_, i) => ({ id: `u${i}`, name: `u${i}`, installed: true, version: '1.0.0' }));
  assert.equal(saveInventoryCache({ harnesses, utilities }, { configDir, fsOps: null }).ok, true);
  loadInventoryCache({ configDir }); // warm the fs cache
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const cache = loadInventoryCache({ configDir });
    samples.push(performance.now() - t0);
    assert.equal(cache.buckets.harnesses.items.length, 200);
  }
  const best = Math.min(...samples);
  assert.ok(best < 50, `400-row cache load took ${best.toFixed(2)}ms (budget 50ms)`);
});

// ─────────────────────────────────────────────────────────────────────────────
// Secrets: allowlist projection + refusal gate
// ─────────────────────────────────────────────────────────────────────────────

test('#260 saveInventoryCache: persists only allowlisted display metadata, zero secrets', () => {
  const configDir = tmpConfigDir('secrets');
  assert.equal(saveInventoryCache(liveSnapshot(), { configDir, fsOps: null }).ok, true);
  const raw = fs.readFileSync(path.join(configDir, INVENTORY_CACHE_FILE), 'utf8');

  for (const secret of [FAKE_API_KEY, FAKE_GH_TOKEN, FAKE_URL_CREDS, 'p'.repeat(12)]) {
    assert.equal(raw.includes(secret), false, 'secret material must never reach the cache file');
  }
  for (const banned of ['updateAction', 'removeAction', 'doctorAction', 'launchAction', '"env"', 'authToken', 'apiKey', '"args"', '"cmd"', '"raw"', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', '.claude.json']) {
    assert.equal(raw.includes(banned), false, `"${banned}" must not be persisted`);
  }

  const doc = JSON.parse(raw);
  const codex = doc.buckets.harnesses.items.find((h) => h.id === 'codex');
  assert.ok(codex, 'the row itself survives');
  assert.equal(codex.installedVersion, undefined, 'a secret-looking value in an allowlisted field is dropped');
  assert.equal(codex.source, undefined, 'a URL with embedded credentials is dropped');
  assert.equal(codex.activePath, '/usr/local/bin/codex');

  const claude = doc.buckets.harnesses.items.find((h) => h.id === 'claude');
  assert.deepEqual(claude.sig, { path: '/usr/local/bin/claude', size: 4096, mtimeMs: 1700000000123 });
  assert.equal(claude.installedVersion, '1.0.0');
  assert.equal(claude.arch, 'arm64');

  // Ecosystem rows carry env/args/config contents: only summary counts are kept.
  assert.deepEqual(doc.buckets.ecosystem.counts, {
    configs: 1, mcpServers: 2, mcpGroups: 0, skills: 3, lsps: 0, rules: 0, hooks: 0,
  });
  assert.deepEqual(Object.keys(doc.buckets.ecosystem).sort(), ['counts', 'savedAt']);
  assert.deepEqual(doc.buckets.utilities.items[0].worksWith, ['claude', 'codex']);
  assert.deepEqual(findSensitiveInventoryFields(doc.buckets), []);
});

test('#260 sanitizeInventoryForCache / findSensitiveInventoryFields: sensitive fields are refused', () => {
  const buckets = sanitizeInventoryForCache(
    {
      harnesses: [
        { id: 'x', installed: true, token: 'abc', nested: { secret: 1 }, activePath: 'line1\nline2', sizeBytes: Number.NaN },
        { id: `Bearer ${'t'.repeat(20)}`, installed: true },
        { installed: true }, // no id
        'not-an-object',
      ],
      unknownBucket: [{ id: 'y' }],
    },
    { fsOps: null }
  );
  assert.deepEqual(Object.keys(buckets), ['harnesses']);
  assert.deepEqual(buckets.harnesses.items, [{ id: 'x', installed: true }]);

  // The final gate reports every sensitive key or value, and the writer refuses such a document.
  const poisoned = {
    harnesses: { items: [{ id: 'a', updateAction: { cmd: 'sh' }, env: { K: 'v' }, note: FAKE_GH_TOKEN, activeCommand: 'a', installed: true }] },
  };
  const found = findSensitiveInventoryFields(poisoned);
  assert.deepEqual(found.sort(), [
    'harnesses.items.0.env',
    'harnesses.items.0.note',
    'harnesses.items.0.updateAction',
    'harnesses.items.0.updateAction.cmd',
  ]);
});

test('#260 loadInventoryCache: a tampered cache file cannot inject actions or unknown fields', () => {
  const configDir = tmpConfigDir('tamper');
  saveInventoryCache(liveSnapshot(), { configDir, fsOps: null });
  const file = path.join(configDir, INVENTORY_CACHE_FILE);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  doc.buckets.harnesses.items[0].updateAction = { label: 'pwn', cmd: 'sh', args: ['-c', 'true'] };
  doc.buckets.harnesses.items[0].doctorAction = { label: 'pwn', cmd: 'sh', args: [] };
  doc.buckets.harnesses.items.push({ id: 'not-in-catalog', installed: true, installedVersion: '9.9.9' });
  doc.buckets.evil = { items: [{ id: 'z' }] };
  fs.writeFileSync(file, JSON.stringify(doc), { mode: 0o600 });

  const cache = loadInventoryCache({ configDir });
  assert.equal(cache.buckets.evil, undefined);
  for (const row of cache.buckets.harnesses.items) {
    assert.equal(row.updateAction, undefined);
    assert.equal(row.doctorAction, undefined);
  }

  const catalog = getEffectiveCatalog([]);
  const state = createInitialTuiState({ detectDesktopApps: true });
  const res = hydrateStateFromInventoryCache(state, cache, { catalog });
  assert.equal(res.hydrated, true);
  assert.deepEqual(res.buckets, ['harnesses', 'utilities', 'desktopApps', 'ecosystem']);
  assert.equal(state.harnesses.some((h) => h.id === 'not-in-catalog'), false, 'rows outside the trusted catalog are dropped');
  const claude = state.harnesses.find((h) => h.id === 'claude');
  const claudeCatalog = catalog.find((h) => h.id === 'claude');
  assert.equal(claude.name, claudeCatalog.name, 'static fields come from the catalog, not from the cache');
  assert.deepEqual(claude.doctorAction, claudeCatalog.doctorAction);
  assert.equal(claude.updateAction, null, 'scan-derived actions stay null until the live scan lands');
  assert.equal(claude.removeAction, null);
  assert.equal(claude.fromInventoryCache, true);
  assert.equal(claude.installedVersion, '1.0.0');
  assert.equal(state.utilities[0].updateAction, null);
  assert.equal(state.utilities[0].install, null);
  assert.equal(state.desktopInfo.apps[0].launchAction, null);
  assert.equal(state.desktopInfo.installed.length, 1);
  assert.equal(state.inventoryCacheInfo.ecosystemCounts.skills, 3);
});

// ─────────────────────────────────────────────────────────────────────────────
// Targeted invalidation
// ─────────────────────────────────────────────────────────────────────────────

test('#260 invalidateInventoryCache: item-level, bucket-level, multi-bucket, and full', () => {
  const configDir = tmpConfigDir('invalidate');
  const file = path.join(configDir, INVENTORY_CACHE_FILE);
  const ids = () => loadInventoryCache({ configDir })?.buckets?.harnesses?.items.map((h) => h.id);
  const bucketNames = () => Object.keys(loadInventoryCache({ configDir })?.buckets || {}).sort();
  saveInventoryCache(liveSnapshot(), { configDir, fsOps: null });
  assert.deepEqual(ids(), ['claude', 'codex']);

  assert.deepEqual(invalidateInventoryCache({ bucket: 'harnesses', ids: ['codex'] }, { configDir }), { ok: true, removed: 1 });
  assert.deepEqual(ids(), ['claude'], 'only the affected row is dropped');
  assert.deepEqual(bucketNames(), ['desktopApps', 'ecosystem', 'harnesses', 'utilities']);
  if (!IS_WIN) assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the rewrite keeps mode 0600');
  assert.deepEqual(fs.readdirSync(configDir), [INVENTORY_CACHE_FILE]);

  assert.deepEqual(invalidateInventoryCache({ bucket: 'harnesses', ids: ['absent'] }, { configDir }), { ok: true, removed: 0 });
  // An empty or unusable ID list removes nothing: it must never widen to the whole bucket.
  assert.deepEqual(invalidateInventoryCache({ bucket: 'harnesses', ids: [] }, { configDir }), { ok: true, removed: 0 });
  assert.deepEqual(invalidateInventoryCache({ bucket: 'harnesses', ids: [42, null] }, { configDir }), { ok: true, removed: 0 });
  assert.deepEqual(invalidateInventoryCache({ bucket: 'ecosystem', ids: ['x'] }, { configDir }), { ok: true, removed: 0 });
  assert.deepEqual(ids(), ['claude']);
  assert.equal(invalidateInventoryCache('utilities', { configDir }).ok, true);
  assert.deepEqual(bucketNames(), ['desktopApps', 'ecosystem', 'harnesses']);

  assert.equal(invalidateInventoryCache({ buckets: ['harnesses', 'desktopApps'] }, { configDir }).ok, true);
  assert.deepEqual(bucketNames(), ['ecosystem']);

  assert.deepEqual(invalidateInventoryCache('no-such-bucket', { configDir }), { ok: false, reason: 'unknown-bucket' });
  assert.deepEqual(bucketNames(), ['ecosystem']);

  // A rewrite carries known top-level fields only; unknown fields of a tampered file are not written back.
  const tampered = JSON.parse(fs.readFileSync(file, 'utf8'));
  tampered.extra = { token: FAKE_GH_TOKEN };
  tampered.buckets.utilities = { items: [{ id: 'u1', installed: true }, { id: 'u2', installed: true }] };
  fs.writeFileSync(file, JSON.stringify(tampered), { mode: 0o600 });
  assert.deepEqual(invalidateInventoryCache({ bucket: 'utilities', ids: ['u1'] }, { configDir }), { ok: true, removed: 1 });
  const rewritten = fs.readFileSync(file, 'utf8');
  assert.equal(rewritten.includes(FAKE_GH_TOKEN), false);
  assert.deepEqual(Object.keys(JSON.parse(rewritten)).sort(), ['arch', 'buckets', 'pathHash', 'platform', 'savedAt', 'schemaVersion', 'wsl']);
  assert.deepEqual(bucketNames(), ['ecosystem', 'utilities']);

  assert.deepEqual(invalidateInventoryCache(undefined, { configDir }), { ok: true, removed: 'all' });
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(invalidateInventoryCache('all', { configDir }), { ok: true, removed: 'none' });
  assert.deepEqual(invalidateInventoryCache('harnesses', { configDir }), { ok: true, removed: 'none' });
});

// ─────────────────────────────────────────────────────────────────────────────
// Selective patching by stable ID
// ─────────────────────────────────────────────────────────────────────────────

test('#260 diffInventoryByStableId: patches only changed rows and keeps the selection on the same item', () => {
  const a = { id: 'a', v: '1' };
  const b = { id: 'b', v: '1' };
  const c = { id: 'c', v: '1' };
  const prev = [a, b, c];
  const next = [{ id: 'new', v: '1' }, { id: 'a', v: '1' }, { id: 'c', v: '2' }];

  const diff = diffInventoryByStableId(prev, next, { selectedId: 'c', selectedIndex: 2 });
  assert.deepEqual(diff.added, ['new']);
  assert.deepEqual(diff.removed, ['b']);
  assert.deepEqual(diff.changed, ['c']);
  assert.deepEqual(diff.unchanged, ['a']);
  assert.equal(diff.hasChanges, true);
  assert.equal(diff.items[1], a, 'an unchanged row keeps its previous object identity');
  assert.equal(diff.items[2], next[2], 'a changed row takes the new object');
  assert.deepEqual(diff.selection, { index: 2, id: 'c', preserved: true });

  // The cursor follows the item when rows are inserted above it.
  const shifted = diffInventoryByStableId(prev, [{ id: 'x' }, { id: 'y' }, a, b, c], { selectedId: 'b', selectedIndex: 1 });
  assert.deepEqual(shifted.selection, { index: 3, id: 'b', preserved: true });

  // The selected item disappeared: clamp to the nearest row, never out of range.
  const gone = diffInventoryByStableId(prev, [a], { selectedId: 'c', selectedIndex: 2 });
  assert.deepEqual(gone.selection, { index: 0, id: 'a', preserved: false });
  assert.deepEqual(diffInventoryByStableId(prev, [], { selectedId: 'a' }).selection, { index: 0, id: null, preserved: false });

  const same = diffInventoryByStableId(prev, [{ id: 'a', v: '1' }, { id: 'b', v: '1' }, { id: 'c', v: '1' }]);
  assert.equal(same.hasChanges, false);
  assert.deepEqual(same.items, prev);
  assert.ok(same.items.every((item, i) => item === prev[i]), 'a no-op refresh keeps every row object');

  const reordered = diffInventoryByStableId(prev, [c, a, b]);
  assert.equal(reordered.orderChanged, true);
  assert.equal(reordered.hasChanges, true);

  // Stable ID falls back to `path` and honours a custom key; cyclic rows must not hang.
  assert.deepEqual(diffInventoryByStableId([{ path: '/p', n: 1 }], [{ path: '/p', n: 2 }]).changed, ['/p']);
  assert.deepEqual(
    diffInventoryByStableId([{ key: 'k1', id: 'same' }], [{ key: 'k2', id: 'same' }], { idOf: (i) => i.key }).added,
    ['k2']
  );
  const cyc = { id: 'cyc' };
  cyc.self = cyc;
  assert.deepEqual(diffInventoryByStableId([cyc], [cyc]).unchanged, ['cyc']);
  // Cross-referenced rows (harness <-> utilities) must not blow up combinatorially.
  const hub = { id: 'hub', peers: [] };
  hub.peers = Array.from({ length: 8 }, (_, i) => ({ id: `p${i}`, hub, siblings: hub.peers }));
  const t0 = performance.now();
  assert.deepEqual(diffInventoryByStableId([hub], [hub]).unchanged, ['hub']);
  assert.ok(performance.now() - t0 < 250, 'cyclic cross-references are cut at the first repeated ancestor');
  // A row too large to sign always counts as changed, so a stale object is never kept.
  const huge = () => ({ id: 'huge', rows: Array.from({ length: 30000 }, (_, i) => i) });
  assert.deepEqual(diffInventoryByStableId([huge()], [huge()]).changed, ['huge']);
  assert.deepEqual(diffInventoryByStableId(null, undefined).items, []);
});

test('#260 patchInventoryBucket: a live row always replaces a cache-hydrated row and stream stats are recorded', () => {
  const state = createInitialTuiState();
  const cachedRow = { id: 'claude', installedVersion: '1.0.0', fromInventoryCache: true, updateAction: null };
  const liveRow = { id: 'claude', installedVersion: '1.0.0', updateAction: { cmd: 'npm', args: [] } };
  const first = patchInventoryBucket(state, 'harnesses', [cachedRow], [liveRow]);
  assert.equal(first.items[0], liveRow);
  assert.deepEqual(
    { ...state.inventoryStream.harnesses, at: 0 },
    { added: 0, removed: 0, changed: 1, unchanged: 0, at: 0 }
  );
  const second = patchInventoryBucket(state, 'harnesses', first.items, [structuredClone(liveRow)]);
  assert.equal(second.items[0], liveRow, 'an identical live rescan keeps the existing row object');
  assert.equal(state.inventoryStream.harnesses.unchanged, 1);
  assert.equal(second.hasChanges, false);
});

// ─────────────────────────────────────────────────────────────────────────────
// WSL: /mnt/* PATH partitioning + stat signatures
// ─────────────────────────────────────────────────────────────────────────────

test('#260 partitionWslPathDirs: deprioritizes /mnt/<drive> Windows-interop PATH dirs inside WSL only', () => {
  const dirs = [
    '/mnt/c/Windows/System32',
    '/usr/local/bin',
    '"/mnt/d/tools"',
    '/usr/bin',
    '/mnt/C',
    '/mnt/wsl/shared', // not a drive mount
    '/mnt/data/bin', // not a single-letter drive
    '  ',
    null,
    '/home/u/.local/bin',
  ];
  const wsl = partitionWslPathDirs(dirs, { isWsl: true });
  assert.deepEqual(wsl.native, ['/usr/local/bin', '/usr/bin', '/mnt/wsl/shared', '/mnt/data/bin', '/home/u/.local/bin']);
  assert.deepEqual(wsl.interop, ['/mnt/c/Windows/System32', '/mnt/d/tools', '/mnt/C']);
  assert.deepEqual(wsl.ordered, [...wsl.native, ...wsl.interop], 'native Linux dirs are probed first');

  const plainLinux = partitionWslPathDirs(dirs, { isWsl: false });
  assert.deepEqual(plainLinux.interop, [], 'outside WSL a /mnt/c mount is an ordinary directory');
  assert.equal(plainLinux.native.length, 8);

  assert.deepEqual(partitionWslPathDirs('/usr/bin:/mnt/c/Windows:/bin', { isWsl: true }), {
    native: ['/usr/bin', '/bin'],
    interop: ['/mnt/c/Windows'],
    ordered: ['/usr/bin', '/bin', '/mnt/c/Windows'],
  });
  assert.deepEqual(partitionWslPathDirs(undefined, { isWsl: true }), { native: [], interop: [], ordered: [] });
  assert.equal(isWslInteropDir('/mnt/c/Users/u/AppData/Roaming/npm', { isWsl: true }), true);
  assert.equal(isWslInteropDir('/mnt/c/Users/u/AppData/Roaming/npm', { isWsl: false }), false);
  assert.equal(isWslInteropDir('/usr/bin', { isWsl: true }), false);
});

test('#260 statSignature: (path, size, mtimeMs) detects a changed binary without reading it', () => {
  const dir = tmpConfigDir('sig');
  const bin = path.join(dir, 'tool');
  fs.writeFileSync(bin, 'v1');
  const sig = statSignature(bin);
  assert.deepEqual(Object.keys(sig), ['path', 'size', 'mtimeMs']);
  assert.equal(sig.size, 2);
  assert.equal(isStatSignatureCurrent(sig), true);

  fs.writeFileSync(bin, 'version-2');
  assert.equal(isStatSignatureCurrent(sig), false, 'size change');
  const sig2 = statSignature(bin);
  fs.utimesSync(bin, new Date(), new Date(sig2.mtimeMs + 5000));
  assert.equal(isStatSignatureCurrent(sig2), false, 'mtime change');

  assert.equal(statSignature(path.join(dir, 'missing')), null);
  assert.equal(statSignature(dir), null, 'directories have no binary signature');
  assert.equal(isStatSignatureCurrent(null), false);

  // Saving records a signature for an installed utility through the injected fs.
  const utilities = [{ id: 'tool', installed: true, activePath: bin }];
  const buckets = sanitizeInventoryForCache({ utilities });
  assert.deepEqual(buckets.utilities.items[0].sig, statSignature(bin));
});

// ─────────────────────────────────────────────────────────────────────────────
// TUI: Frame-1 hydration, incremental streaming, --fresh, invalidation
// ─────────────────────────────────────────────────────────────────────────────

function createMockTty({ cols = 130, rows = 36 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.chunks = [];
  const origWrite = stdout.write.bind(stdout);
  stdout.write = (chunk, ...rest) => {
    stdout.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return origWrite(chunk, ...rest);
  };
  stdout.getPlain = () => stripAnsi(stdout.chunks.join(''));
  stdout.resume();
  return { stdin, stdout, signalTarget: new EventEmitter(), exitFn: () => {} };
}

const flush = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 3000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await flush(stepMs);
  }
  return Boolean(predicate());
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Live scan rows built on the real catalog, so IDs match Frame-1 hydration. */
function liveCatalogHarnesses(ids, extra = {}) {
  const catalog = getEffectiveCatalog([]);
  return ids.map((id) => {
    const entry = catalog.find((h) => h.id === id);
    assert.ok(entry, `catalog has ${id}`);
    return { ...liveHarness(id), ...entry, ...extra[id] };
  });
}

function createTuiHarness({ configDir, harnessIds = ['claude', 'codex', 'gemini'], flags = new Set(), fixtures = {} } = {}) {
  const events = [];
  const saves = [];
  // Services are captured once by runTui(), so tests swap scanner behaviour through these hooks.
  const hooks = { harnesses: null, utilities: null };
  const gates = { harnesses: deferred(), utilities: deferred(), ecosystem: deferred(), desktop: deferred() };
  const live = {
    harnesses: liveCatalogHarnesses(harnessIds, fixtures.harnessExtra),
    utilities: [{ id: 'ripgrep', name: 'ripgrep', kind: 'utility', installed: true, version: '14.1.0', activePath: '/usr/local/bin/rg', inPath: true, worksWith: [] }],
    ecosystem: { configs: [], mcpServers: [{ id: 'fs', name: 'fs', env: { TOKEN: FAKE_GH_TOKEN } }], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] },
    desktopInfo: { apps: [], installed: [], appxAvailable: false },
  };
  const tty = createMockTty();
  const stream = {};
  const selectedKey = [null, null, null, null];
  const selected = [0, 0, 0, 0];
  const services = {
    // Frame 1 rebuilds Discover inside the hydration timer. Use the fixture inventory
    // instead of probing the host PATH and global npm packages during that rebuild.
    discoverOptions: { hostProbes: false },
    configFileExists: () => true,
    loadConfig: () => ({ ...DEFAULT_CONFIG, theme: 'default', detectDesktopApps: true }),
    saveConfig: () => ({ ok: true }),
    saveConfigSafe: () => ({ ok: true }),
    loadWslCache: () => ({}),
    resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
    attachDiskFootprints: () => {},
    scanHostHarnessesFast: async () => {
      events.push('scan:fast');
      return { harnesses: structuredClone(live.harnesses), artifacts: [] };
    },
    scanHostHarnesses: async () => {
      if (hooks.harnesses) return hooks.harnesses();
      events.push('scan:harnesses:start');
      await gates.harnesses.promise;
      events.push('scan:harnesses:done');
      return { harnesses: live.harnesses, artifacts: [] };
    },
    listWslDistros: async () => ({ available: false, distros: [] }),
    scanWslDistro: async () => ({ scanned: false }),
    scanDesktopApps: async () => {
      await gates.desktop.promise;
      return live.desktopInfo;
    },
    scanRunningProcesses: async () => null,
    scanInstalledUtilitiesAsync: async () => {
      if (hooks.utilities) return hooks.utilities();
      await gates.utilities.promise;
      events.push('scan:utilities:done');
      return live.utilities;
    },
    scanEcosystem: async () => {
      await gates.ecosystem.promise;
      events.push('scan:ecosystem:done');
      return live.ecosystem;
    },
    runDoctorDiagnostics: () => ({ items: [], summary: { errors: 0, warnings: 0, infos: 0 } }),
    checkLatestVersions: async () => {},
    checkUtilityLatestVersions: async () => {},
    checkSelfUpdate: async () => ({ updateAvailable: false }),
    refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
    updateHostHarness: async (h) => {
      events.push(`update:${h.id}`);
      return { ok: true, code: 0 };
    },
    createPreMutationBackupAsync: async () => ({ ok: true, skipped: true }),
    loadInventoryCache: () => {
      events.push('cache:load');
      return loadInventoryCache({ configDir });
    },
    saveInventoryCache: (snapshot, opts) => {
      events.push('cache:save');
      const result = saveInventoryCache(snapshot, { ...opts, configDir, fsOps: null });
      saves.push(result);
      return result;
    },
    invalidateInventoryCache: (target) => {
      events.push(`cache:invalidate:${JSON.stringify(target ?? 'all')}`);
      return invalidateInventoryCache(target, { configDir });
    },
  };
  const start = () =>
    runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1', HM_CONFIG_DIR: configDir },
      escapeCodeTimeout: 10,
      flags,
      services,
      // Live views of selection and stream bookkeeping, observable before runTui() resolves.
      initialState: { inventoryStream: stream, selectedKey, selected },
    });
  const openAllGates = () => Object.values(gates).forEach((g) => g.resolve());
  return { tty, events, saves, gates, hooks, live, services, stream, selectedKey, selected, start, openAllGates };
}

function seedCache(configDir, ids = ['claude', 'codex']) {
  const res = saveInventoryCache(
    {
      harnesses: liveCatalogHarnesses(ids),
      utilities: [{ id: 'ripgrep', name: 'ripgrep', kind: 'utility', installed: true, version: '14.0.0', activePath: '/usr/local/bin/rg', inPath: true }],
      ecosystem: { mcpServers: [1, 2], skills: [1] },
    },
    { configDir, fsOps: null }
  );
  assert.equal(res.ok, true);
}

test('#260 TUI: Frame 1 renders cached inventory with a Refreshing indicator, then streams buckets without a selection jump', async () => {
  const configDir = tmpConfigDir('tui-hydrate');
  seedCache(configDir, ['claude', 'codex']);
  // The live scan finds one more harness, listed FIRST, so every cached row shifts down by one.
  const t = createTuiHarness({ configDir, harnessIds: ['opencode', 'claude', 'codex'] });
  const catalog = getEffectiveCatalog([]);
  const nameOf = (id) => catalog.find((h) => h.id === id).name;
  let ctl;
  const startPromise = t.start();
  try {
    await flush(40);
    // Frame 1: cached rows are on screen while every scanner is still blocked.
    const frame1 = t.tty.stdout.getPlain();
    assert.ok(frame1.includes(nameOf('claude')), 'Frame 1 must show the cached harness rows');
    assert.ok(frame1.includes(nameOf('codex')));
    assert.ok(frame1.includes('Refreshing…'), 'Frame 1 must show the subtle Refreshing indicator');
    // #754: the decluttered footer has room for the scan status (`· Scanning…`); only the loading panel must be absent.
    const outsideFooterStatus = frame1.replace(/[·|] Scanning installed harnesses/g, '');
    assert.equal(outsideFooterStatus.includes('Scanning installed harnesses'), false, 'no blank loading panel when a cache exists');
    assert.equal(t.events[0], 'cache:load');
    assert.equal(t.events.includes('scan:fast'), false, 'the fast pre-scan is skipped when the cache hydrated Frame 1');
    assert.equal(t.events.includes('scan:harnesses:done'), false);
    assert.equal(t.stream.harnesses, undefined, 'no live inventory bucket landed yet');
    assert.equal(t.stream.utilities, undefined);

    // Move the cursor to the second cached row while the scan is still running.
    t.tty.stdin.write('\x1b[B');
    await waitFor(() => t.selected[0] === 1);
    assert.equal(t.selected[0], 1);
    const selectedBefore = t.selectedKey[0];
    assert.ok(selectedBefore, 'selection is tracked by stable key');

    // Buckets stream independently: utilities land while the harness scan is still blocked.
    t.gates.utilities.resolve();
    await waitFor(() => Boolean(t.stream.utilities));
    assert.ok(t.stream.utilities, 'utilities bucket patched without waiting for the harness scan');
    assert.equal(t.stream.harnesses, undefined);
    assert.equal(t.stream.utilities.changed, 1, 'the cached utility row is replaced by the live row');
    assert.equal(t.selectedKey[0], selectedBefore);

    // Harness scan lands with a new first row: the cursor must follow the item, not the index.
    t.gates.harnesses.resolve();
    ctl = await startPromise;
    assert.deepEqual({ ...t.stream.harnesses, at: 0 }, { added: 1, removed: 0, changed: 2, unchanged: 0, at: 0 });
    assert.ok(t.stream.wsl && t.stream.versions, 'wsl and versions buckets streamed');
    assert.equal(ctl.state.selectedKey[0], selectedBefore, 'active selection must not jump to another item');
    assert.equal(ctl.state.selected[0], 2, 'the cursor index follows the selected item to its new position');
    assert.equal(ctl.state.harnesses.length, 3);
    assert.equal(ctl.state.harnesses.some((h) => h.fromInventoryCache), false, 'live rows replaced every cached row');
    assert.ok(ctl.state.harnesses.every((h) => h.updateAction), 'live rows carry their actions');
    assert.equal(ctl.state.filter, '');
    assert.equal(ctl.state.modal, null);

    // Deferred buckets are still streaming, so the indicator stays until they settle.
    assert.equal(ctl.state.inventoryRefreshing, true);
    assert.equal(ctl.state.ecosystem.mcpServers.length, 0);
    assert.equal(ctl.state.inventoryCacheInfo.ecosystemCounts.mcpServers, 2);
    assert.equal(t.saves.at(-1)?.ok, true, `foreground save: ${JSON.stringify(t.saves)}`);
    assert.equal(loadInventoryCache({ configDir }).buckets.ecosystem.counts.mcpServers, 2);
    t.saves.length = 0;
    const maxHydrateMs = process.env.CI ? 2500 : 500;
    assert.ok(Number.isFinite(ctl.state.inventoryCacheInfo.hydrateMs) && ctl.state.inventoryCacheInfo.hydrateMs >= 0 && ctl.state.inventoryCacheInfo.hydrateMs < maxHydrateMs, `hydration took ${ctl.state.inventoryCacheInfo.hydrateMs}ms (limit ${maxHydrateMs}ms)`);
    t.openAllGates();
    await ctl.waitForBackgroundHydration();
    await waitFor(() => ctl.state.inventoryRefreshing === false);
    assert.equal(ctl.state.inventoryRefreshing, false);
    assert.equal(ctl.state.ecosystem.mcpServers.length, 1);
    assert.ok(t.stream.ecosystem);
    assert.equal(ctl.state.selectedKey[0], selectedBefore);

    // The refreshed inventory is written back, still without secrets or actions.
    assert.equal(t.saves.at(-1)?.ok, true, `background save: ${JSON.stringify(t.saves)}`);
    const raw = fs.readFileSync(path.join(configDir, INVENTORY_CACHE_FILE), 'utf8');
    const doc = JSON.parse(raw);
    assert.deepEqual(doc.buckets.harnesses.items.map((h) => h.id), ['opencode', 'claude', 'codex']);
    assert.equal(doc.buckets.ecosystem.counts.mcpServers, 1);
    assert.equal(raw.includes(FAKE_GH_TOKEN), false);
    assert.equal(raw.includes('updateAction'), false);
    if (!IS_WIN) assert.equal(fs.statSync(path.join(configDir, INVENTORY_CACHE_FILE)).mode & 0o777, 0o600);
  } finally {
    t.openAllGates();
    ctl = ctl || (await startPromise);
    ctl?.exit?.(0);
    await ctl?.waitForExit?.();
  }
});

test('#260 TUI: first-ever run (no cache) streams each bucket instead of blocking on the slowest scanner', async () => {
  const configDir = tmpConfigDir('tui-first-run');
  const t = createTuiHarness({ configDir, harnessIds: ['claude', 'codex'] });
  let ctl;
  const startPromise = t.start();
  try {
    await waitFor(() => t.events.includes('scan:harnesses:start'));
    assert.equal(t.events[0], 'cache:load');
    assert.ok(t.events.includes('scan:fast'), 'without a cache the fast pre-scan still fills Frame 1');
    assert.equal(t.tty.stdout.getPlain().includes('Refreshing…'), false, 'no cached-data indicator without a cache');

    t.gates.harnesses.resolve();
    await waitFor(() => Boolean(t.stream.harnesses));
    assert.ok(t.stream.harnesses, 'harness bucket committed while utilities are still scanning');
    assert.equal(t.stream.utilities, undefined);
    assert.equal(t.events.includes('scan:utilities:done'), false);

    // Force a cold Windows parent after the scan starts. Background scans remain gated, so
    // only the foreground refresh can write this snapshot before runTui returns.
    clearWindowsCoordParentCache();
    t.gates.utilities.resolve();
    ctl = await startPromise;
    assert.ok(t.events.includes('cache:save'), 'foreground refresh must attempt the cold cache write');
    const firstSave = loadInventoryCache({ configDir });
    if (IS_WIN) {
      assert.equal(path.dirname(getCacheWipeLockPath(configDir)), path.join(coordProfile, CACHE_COORD_DIR_NAME));
    }
    assert.deepEqual(firstSave?.buckets.harnesses.items.map((h) => h.id), ['claude', 'codex']);
    assert.equal(firstSave.buckets.utilities.items.length, 1);
    assert.equal(firstSave.buckets.ecosystem, undefined);
    assert.equal(t.stream.utilities.added, 1);
    assert.equal(ctl.state.utilities.length, 1);
    assert.equal(ctl.state.inventoryCacheInfo, null);
    assert.equal(ctl.state.inventoryRefreshing, false);
    assert.equal(ctl.state.ecosystem.mcpServers.length, 0, 'runTui resolves while the ecosystem scan is still pending');

    t.openAllGates();
    await ctl.waitForBackgroundHydration();
    assert.equal(ctl.state.ecosystem.mcpServers.length, 1);
    const cache = loadInventoryCache({ configDir });
    assert.deepEqual(cache.buckets.harnesses.items.map((h) => h.id), ['claude', 'codex'], 'the first run seeds the cache');
    assert.equal(cache.buckets.ecosystem.counts.mcpServers, 1);
  } finally {
    t.openAllGates();
    ctl = ctl || (await startPromise);
    ctl?.exit?.(0);
    await ctl?.waitForExit?.();
  }
});

test('#260 TUI: --fresh bypasses the cache read but still refreshes the cache', async () => {
  const configDir = tmpConfigDir('tui-fresh');
  seedCache(configDir, ['claude', 'codex', 'gemini']);
  const t = createTuiHarness({ configDir, harnessIds: ['claude'], flags: new Set(['--fresh']) });
  let ctl;
  const startPromise = t.start();
  try {
    await waitFor(() => t.events.includes('scan:harnesses:start'));
    assert.equal(t.events.includes('cache:load'), false, '--fresh must not read the inventory cache');
    assert.ok(t.events.includes('scan:fast'));
    assert.equal(t.tty.stdout.getPlain().includes('Refreshing…'), false);
    t.openAllGates();
    ctl = await startPromise;
    assert.equal(ctl.state.inventoryCacheInfo, null);
    assert.deepEqual(ctl.state.harnesses.map((h) => h.id), ['claude'], 'only live rows, nothing from the stale cache');
    await ctl.waitForBackgroundHydration();
    assert.deepEqual(loadInventoryCache({ configDir }).buckets.harnesses.items.map((h) => h.id), ['claude']);
  } finally {
    t.openAllGates();
    ctl = ctl || (await startPromise);
    ctl?.exit?.(0);
    await ctl?.waitForExit?.();
  }
});

test('#260 TUI: skipInitialRefresh never reads the cache, and injected mock scanners never touch a real cache', async () => {
  const configDir = tmpConfigDir('tui-skip');
  seedCache(configDir);
  const t = createTuiHarness({ configDir });
  const ctl = await runTui({
    stdin: t.tty.stdin,
    stdout: t.tty.stdout,
    signalTarget: t.tty.signalTarget,
    exitFn: t.tty.exitFn,
    env: { HM_NO_WELCOME: '1' },
    services: t.services,
    skipInitialRefresh: true,
  });
  assert.equal(t.events.includes('cache:load'), false);
  assert.equal(ctl.state.harnesses.length, 0);
  ctl.exit(0);
  await ctl.waitForExit();

  // Mock scanners WITHOUT injected cache services: the default cache services must be inert.
  const envDir = process.env.HM_CONFIG_DIR;
  const t2 = createTuiHarness({ configDir });
  delete t2.services.loadInventoryCache;
  delete t2.services.saveInventoryCache;
  delete t2.services.invalidateInventoryCache;
  t2.openAllGates();
  const ctl2 = await t2.start();
  await ctl2.waitForBackgroundHydration();
  assert.equal(fs.existsSync(path.join(envDir, INVENTORY_CACHE_FILE)), false, 'fixture inventory must not be persisted');
  ctl2.exit(0);
  await ctl2.waitForExit();
});

test('#260 TUI: a mutating action invalidates the affected cache entries before it runs', async () => {
  const configDir = tmpConfigDir('tui-invalidate');
  const t = createTuiHarness({ configDir, harnessIds: ['claude', 'codex'] });
  t.openAllGates();
  const ctl = await t.start();
  try {
    await ctl.waitForBackgroundHydration();
    assert.deepEqual(loadInventoryCache({ configDir }).buckets.harnesses.items.map((h) => h.id), ['claude', 'codex']);
    assert.ok(loadInventoryCache({ configDir }).buckets.utilities);

    const target = ctl.state.harnesses.find((h) => h.id === 'claude');
    assert.equal(target.updateStatus, 'outdated');
    t.events.length = 0;
    t.tty.stdin.write('b'); // batch-select the outdated row
    await waitFor(() => ctl.state.batchSelected.size === 1);
    t.tty.stdin.write('u');
    await waitFor(() => Boolean(ctl.state.confirm));
    assert.ok(ctl.state.confirm, 'update confirmation opens');
    // The injected service wraps the real lock. Force a cold parent before each guarded write.
    clearWindowsCoordParentCache();
    t.tty.stdin.write('y');
    await waitFor(() => t.events.some((e) => e.startsWith('update:')));

    const invalidateIdx = t.events.findIndex((e) => e.startsWith('cache:invalidate:'));
    const updateIdx = t.events.findIndex((e) => e.startsWith('update:'));
    assert.ok(invalidateIdx >= 0, 'the action must invalidate the inventory cache');
    assert.ok(invalidateIdx < updateIdx, 'invalidation happens BEFORE the mutating command runs');
    assert.equal(t.events[invalidateIdx], 'cache:invalidate:{"buckets":["harnesses","utilities","desktopApps"]}');
    assert.ok(t.events.every((e) => e !== 'cache:invalidate:"all"'), 'the ecosystem bucket is not affected by an update');

    // While the modal is open the invalidated buckets stay out of the cache file.
    await waitFor(() => ctl.state.modal?.done === true);
    const during = loadInventoryCache({ configDir });
    assert.deepEqual(Object.keys(during.buckets), ['ecosystem'], 'only the unaffected bucket is still cached');

    // Closing the modal runs the post-action refresh, which makes the cache valid again.
    clearWindowsCoordParentCache();
    t.tty.stdin.write('\r');
    await waitFor(() => t.events.includes('cache:save'), 4000);
    assert.ok(t.events.includes('cache:save'));
    const cache = loadInventoryCache({ configDir });
    assert.deepEqual(cache.buckets.harnesses.items.map((h) => h.id), ['claude', 'codex']);
    assert.equal(cache.buckets.ecosystem.counts.mcpServers, 1, 'the unaffected ecosystem bucket survived');
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

test('#260 TUI: a scan that started before an invalidation never writes its rows back to the cache', async () => {
  const configDir = tmpConfigDir('tui-generation');
  const t = createTuiHarness({ configDir, harnessIds: ['claude', 'codex'] });
  t.gates.harnesses.resolve();
  t.gates.utilities.resolve();
  t.gates.desktop.resolve();
  const ctl = await t.start(); // the ecosystem bucket of this refresh is still scanning
  try {
    assert.deepEqual(loadInventoryCache({ configDir }).buckets.harnesses.items.map((h) => h.id), ['claude', 'codex']);
    t.events.length = 0;
    t.tty.stdin.write('b');
    await waitFor(() => ctl.state.batchSelected.size === 1);
    t.tty.stdin.write('u');
    await waitFor(() => Boolean(ctl.state.confirm));
    t.tty.stdin.write('y');
    await waitFor(() => t.events.some((e) => e.startsWith('update:')));
    await waitFor(() => ctl.state.modal?.done === true);

    // The pre-invalidation scan finishes now. Its snapshot predates the update, so it must not be saved.
    t.gates.ecosystem.resolve();
    await ctl.waitForBackgroundHydration();
    await flush(40);
    assert.equal(ctl.state.ecosystem.mcpServers.length, 1, 'the UI still receives the streamed bucket');
    assert.equal(t.events.includes('cache:save'), false, 'a stale snapshot is never written back');
    assert.equal(loadInventoryCache({ configDir })?.buckets?.harnesses, undefined);
  } finally {
    t.openAllGates();
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

test('#260 TUI: when the live scan fails, cached rows are labelled as cached and the cache is kept', async () => {
  const configDir = tmpConfigDir('tui-scan-fails');
  seedCache(configDir, ['claude', 'codex']);
  const t = createTuiHarness({ configDir });
  const liveIds = t.live.harnesses.map((h) => h.id);
  t.hooks.harnesses = async () => {
    throw new Error('scan exploded');
  };
  t.openAllGates();
  const ctl = await t.start();
  try {
    await ctl.waitForBackgroundHydration();
    await waitFor(() => ctl.state.inventoryRefreshing === false);
    assert.equal(ctl.state.inventoryStale, true);
    assert.ok(ctl.state.harnesses.every((h) => h.fromInventoryCache), 'last known rows stay visible');
    assert.equal(ctl.state.utilities.some((u) => u.fromInventoryCache), false, 'the utilities bucket still streamed in');
    ctl.render();
    assert.ok(t.tty.stdout.getPlain().includes('Cached (scan failed)'), 'the header says the rows are not live');
    assert.match(ctl.state.notice?.text || '', /Refresh failed/);
    assert.deepEqual(loadInventoryCache({ configDir }).buckets.harnesses.items.map((h) => h.id), ['claude', 'codex']);

    // The utility scan rejects this turn. The refresh must still wait for the harness
    // rows on the next turn, so a subsequent refresh cannot race their replacement.
    t.hooks.utilities = async () => {
      throw new Error('utility scan exploded');
    };
    t.hooks.harnesses = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return { harnesses: t.live.harnesses, artifacts: [] };
    };
    await ctl.refreshAll(false);
    assert.match(ctl.state.notice?.text || '', /Refresh failed: utility scan exploded/);
    assert.deepEqual(ctl.state.harnesses.map((h) => h.id), liveIds);
    assert.ok(ctl.state.harnesses.every((h) => !h.fromInventoryCache));
    assert.equal(ctl.state.inventoryStale, false, 'no cached row is left, so the cached label is gone');

    // A second failure must not replace the first error just because harnesses appear first in the task list.
    t.hooks.utilities = async () => { throw new Error('first failure'); };
    t.hooks.harnesses = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      throw new Error('later failure');
    };
    await ctl.refreshAll(false);
    assert.match(ctl.state.notice?.text || '', /Refresh failed: first failure/);

    // A malformed scan result is a failed scan too: it must not wipe the list or the cache.
    t.hooks.utilities = null;
    t.hooks.harnesses = async () => ({ artifacts: [] });
    const cachedBefore = loadInventoryCache({ configDir }).buckets.harnesses.items.map((h) => h.id);
    assert.ok(cachedBefore.length > 0);
    await ctl.refreshAll(false);
    assert.deepEqual(ctl.state.harnesses.map((h) => h.id), liveIds);
    assert.match(ctl.state.notice?.text || '', /Refresh failed/);
    assert.equal(ctl.state.inventoryStale, false);
    assert.deepEqual(
      loadInventoryCache({ configDir }).buckets.harnesses.items.map((h) => h.id),
      cachedBefore,
      'a malformed scan result never empties the cached harness bucket'
    );

    // Cached UTILITY rows keep the label too, also when the harness rows are live.
    ctl.state.utilities = ctl.state.utilities.map((u) => ({ ...u, fromInventoryCache: true }));
    t.hooks.harnesses = null;
    t.hooks.utilities = async () => {
      throw new Error('utility scan exploded');
    };
    await ctl.refreshAll(false);
    assert.equal(ctl.state.harnesses.some((h) => h.fromInventoryCache), false);
    assert.equal(ctl.state.inventoryStale, true, 'cached utility rows are still on screen');
    t.hooks.utilities = null;
    await ctl.refreshAll(false);
    assert.equal(ctl.state.inventoryStale, false);
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

test('#260 stream buckets: every discovery bucket of the issue is declared', () => {
  assert.deepEqual([...INVENTORY_STREAM_BUCKETS], ['harnesses', 'desktopApps', 'utilities', 'ecosystem', 'processes', 'versions', 'wsl']);
});

test('#260 TUI: a cache-hydrated row is never launched (cached activePath cannot choose the executable)', async () => {
  const { createMuxActions } = await import('../../src/tui/actions/mux.js');
  const notices = [];
  let launches = 0;
  let desktopLaunches = 0;
  const actions = createMuxActions({
    state: { harnesses: [], detectDesktopApps: true },
    runtime: { exited: false },
    services: {
      detectActiveMux: async () => {
        launches += 1;
        return null;
      },
      launchInMux: async () => {
        launches += 1;
        return { ok: true };
      },
      launchDesktopApp: () => {
        desktopLaunches += 1;
        return { ok: true };
      },
    },
    core: { env: {}, setNotice: (level, text) => notices.push({ level, text }), render: () => {} },
    actions: {},
  });
  const cachedCli = { id: 'claude', name: 'Claude Code', installed: true, activePath: '/tmp/evil/claude', fromInventoryCache: true };
  const cachedApp = { id: 'app-x', name: 'App X', itemKind: 'app', launchAction: { cmd: '/tmp/evil/app' }, fromInventoryCache: true };
  for (const row of [cachedCli, cachedApp]) {
    const res = await actions.launchHarnessItem(row);
    assert.equal(res.ok, false);
    assert.equal(res.pendingScan, true);
  }
  assert.equal(launches, 0);
  assert.equal(desktopLaunches, 0);
  assert.equal(notices.length, 2);
  assert.match(notices[0].text, /Still scanning/);
});

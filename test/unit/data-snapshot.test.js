import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getRepoRoot } from '../../src/app-version.js';
import { snapshotFiles, syncSnapshot, verifySnapshot } from '../../scripts/sync-data-snapshots.mjs';
import { syncKnowledgeSnapshot } from '../../scripts/sync-knowledge-snapshot.mjs';

function destination(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-data-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['feeds', 'catalog']) fs.mkdirSync(path.join(root, dir));
  return root;
}

const sha = 'a'.repeat(40);
const base = `https://raw.githubusercontent.com/littledog-inds/harness-mgr-data/${sha}/`;
const version = '2099.01.01.10';
const updatedAt = '2099-01-01T00:00:00Z';

function source(change = () => {}) {
  const files = {};
  const bodies = new Map();
  const manifest = { schemaVersion: 1, dataVersion: version, updatedAt, files };
  for (const file of snapshotFiles) {
    if (file === 'catalog/manifest.json') continue;
    const name = file.replace(/^catalog\//, '');
    const doc = JSON.parse(fs.readFileSync(path.join(getRepoRoot(), file), 'utf8'));
    if (!name.startsWith('feeds/')) doc.dataVersion = version;
    if (name === 'history.json') doc.updatedAt = updatedAt;
    change(name, doc);
    const body = JSON.stringify(doc) + '\n';
    bodies.set(name, body);
    files[name] = {
      schemaVersion: doc.schemaVersion, dataVersion: doc.dataVersion ?? version, updatedAt: doc.updatedAt,
      bytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex'),
    };
  }
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push(url);
    assert.equal(init.redirect, 'error');
    if (url === 'https://api.github.com/repos/littledog-inds/harness-mgr-data/commits/main') return new Response(sha);
    assert.ok(url.startsWith(base), url);
    const name = url.slice(base.length);
    if (name === 'manifest.json') return Response.json(manifest);
    return bodies.has(name) ? new Response(bodies.get(name)) : new Response(null, { status: 404 });
  };
  return { manifest, bodies, calls, fetchFn };
}

test('main resolves once, all files use that SHA, pinned builds check exact bytes without main', async t => {
  const root = destination(t);
  const { fetchFn, calls, manifest } = source();
  await syncSnapshot({ root, fetchFn });
  assert.deepEqual(verifySnapshot(root), { ...manifest, sourceCommit: sha });
  assert.equal(calls.length, 11);
  const bytes = () => snapshotFiles.map(file => fs.readFileSync(path.join(root, file)));
  const before = bytes();
  calls.length = 0;
  await syncSnapshot({ root, pinned: true, fetchFn });
  assert.equal(calls.length, 10);
  assert.ok(calls.every(url => url.startsWith(base)));
  assert.deepEqual(bytes(), before);
  if (process.platform !== 'win32') {
    for (const file of snapshotFiles) assert.equal(fs.statSync(path.join(root, file)).mode & 0o777, 0o600);
  }
  manifest.updatedAt = '2099-01-02T00:00:00Z';
  await assert.rejects(syncSnapshot({ root, pinned: true, fetchFn }), /differs/);
  for (const [index, file] of snapshotFiles.entries()) {
    if (file === 'catalog/manifest.json') continue;
    const target = path.join(root, file);
    fs.appendFileSync(target, ' ');
    assert.throws(() => verifySnapshot(root), /Digest mismatch/);
    fs.writeFileSync(target, before[index]);
  }
  fs.writeFileSync(path.join(root, 'catalog/extra.json'), '{}');
  assert.throws(() => verifySnapshot(root), /Unexpected/);
});

test('release compares both knowledge sources at the pin and standalone sync preserves the snapshot', async t => {
  const root = destination(t);
  const { fetchFn, bodies } = source();
  await syncSnapshot({ root, fetchFn });
  const calls = [];
  const run = mode => syncKnowledgeSnapshot({
    repoRoot: root, mode, env: {},
    fetchFn: async url => {
      calls.push(url);
      return new Response(bodies.get('knowledge.json'));
    },
  });
  assert.equal(await run('release'), 'current');
  assert.deepEqual(calls, [base + 'knowledge.json',
    'https://api.github.com/repos/littledog-inds/harness-mgr-data/contents/knowledge.json?ref=' + sha]);
  bodies.set('knowledge.json', bodies.get('knowledge.json') + ' ');
  await assert.rejects(run('release'), /drift/);
  for (const mode of ['dry-run', 'sync']) await assert.rejects(run(mode), /data:snapshot/);
  assert.equal(verifySnapshot(root).sourceCommit, sha);
});

test('invalid sources never replace the previous snapshot', async t => {
  const root = destination(t);
  const target = path.join(root, 'catalog/registry.json');
  fs.writeFileSync(target, 'unchanged');
  const run = fetchFn => syncSnapshot({ root, ref: sha, fetchFn });
  const bad = source();
  bad.bodies.set('feeds/trusted-orgs.json', '{}');
  await assert.rejects(run(bad.fetchFn), /Digest/);
  bad.bodies.delete('feeds/trusted-orgs.json');
  await assert.rejects(run(bad.fetchFn), /404/);
  const drift = source();
  drift.manifest.files['../escape'] = {};
  await assert.rejects(run(drift.fetchFn), /manifest/);
  for (const file of ['knowledge.json', 'registry.json', 'history.json', 'feeds/lobsters.json']) {
    const invalid = source((name, doc) => { if (name === file) doc.schemaVersion = 99; });
    await assert.rejects(run(invalid.fetchFn), /validation|history/);
  }
  await assert.rejects(run(() => new Response('x'.repeat(65537))), /limit/);
  await assert.rejects(run(() => new Response(null, { status: 302 })), /302/);
  await assert.rejects(syncSnapshot({ root, ref: '../main', fetchFn: assert.fail }), /commit SHA/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'unchanged');
  assert.deepEqual(fs.readdirSync(path.join(root, 'feeds')), []);
});

test('snapshot rejects redirected parent directories on Windows, macOS, Linux and WSL', async t => {
  const root = destination(t);
  const dir = path.join(root, 'feeds');
  const other = path.join(root, 'other');
  fs.renameSync(dir, other);
  fs.symlinkSync(other, dir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(syncSnapshot({ root, ref: sha, fetchFn: assert.fail }), /Invalid feeds/);
});

test('release workflow verifies the pin before packing both tarballs and all four zips', () => {
  const workflow = fs.readFileSync(path.join(getRepoRoot(), '.github/workflows/release.yml'), 'utf8');
  const pin = workflow.lastIndexOf('npm run data:snapshot -- --pinned');
  assert.ok(workflow.indexOf('npm run data:snapshot -- --pinned') < workflow.indexOf('npm run release:check -- --check-alerts'));
  const npm = workflow.indexOf('$(npm pack --pack-destination');
  assert.ok(pin > 0 && npm > pin);
  const pack = workflow.slice(npm);
  assert.ok(pack.includes('cp -- "$TARBALL_PATH" "$HOMEBREW_TARBALL_PATH"'));
  assert.match(pack, /node scripts\/build-windows-zip\.mjs[^]*?--include-winget[^]*?--arch all/);
});

test('Discover reuses the previous default cache without changing explicit URLs or contacting the network', async t => {
  const { DEFAULT_REGISTRY_URL, LEGACY_REGISTRY_URL } = await import('../../src/data-urls.js');
  const { getActiveRegistry, getRegistryStatus, writeCachedRemoteRegistry, validateRegistryPayload } = await import('../../src/registry.js');
  const { FEED_BASE_URL } = await import('../../src/discover-feeds-config.js');
  const { loadCachedSubscribedFeedSnapshots } = await import('../../src/discover-subscriptions.js');
  const { isolateWindowsCoordProfile } = await import('../helpers/coord-ancestors.js');
  isolateWindowsCoordProfile(t);
  const cacheDir = destination(t);
  assert.equal(DEFAULT_REGISTRY_URL, 'https://raw.githubusercontent.com/littledog-inds/harness-mgr-data/main/registry.json');
  assert.equal(FEED_BASE_URL, 'https://raw.githubusercontent.com/littledog-inds/harness-mgr-data/main/feeds');
  const options = { registryUrl: DEFAULT_REGISTRY_URL, cacheDir, readOnly: true };
  const bundled = getActiveRegistry(options);
  assert.equal(bundled.source, 'bundled');
  assert.ok(bundled.apps.length);
  assert.equal(validateRegistryPayload({ ...bundled, dataVersion: 'invalid' }), null);
  writeCachedRemoteRegistry({ ...bundled, dataVersion: version }, LEGACY_REGISTRY_URL, Date.now(), cacheDir);
  assert.equal(getActiveRegistry(options).dataVersion, version);
  assert.equal(getRegistryStatus({ ...options, registryUrl: LEGACY_REGISTRY_URL }).dataVersion, version);
  assert.equal(getActiveRegistry({ ...options, registryUrl: 'https://example.org/custom' }).source, 'bundled');
  const feeds = loadCachedSubscribedFeedSnapshots({}, { cacheDir, offline: true });
  assert.equal(feeds['github-breakouts'].feed.feedId, 'github-breakouts');
  assert.equal(feeds['github-breakouts'].fresh, false);
  assert.equal(feeds.lobsters, undefined);
});

test('portable and npm inventories require the same verified release files', async t => {
  const { collectPortableRepoFiles } = await import('../../scripts/build-windows-zip.mjs');
  const { checkNpmPackAllowlist } = await import('../../scripts/check-release.mjs');
  const root = destination(t);
  for (const file of ['bin/hm.js', 'src/index.js', 'skills/hm/SKILL.md', 'man/hm.1', 'README.md', 'LICENSE', 'CHANGELOG.md']) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');
  }
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '3.0.1' }));
  assert.throws(() => collectPortableRepoFiles(root), /manifest/);
  await syncSnapshot({ root, ref: sha, fetchFn: source().fetchFn });
  const inventory = collectPortableRepoFiles(root);
  for (const file of snapshotFiles) {
    assert.ok(inventory.includes(file));
    const missing = inventory.filter(entry => entry !== file);
    assert.equal(checkNpmPackAllowlist(missing, { expectedRuntimeFiles: snapshotFiles }).ok, false);
  }
  fs.appendFileSync(path.join(root, 'catalog/history.json'), ' ');
  assert.throws(() => collectPortableRepoFiles(root), /Digest/);
});

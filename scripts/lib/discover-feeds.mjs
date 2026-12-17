import { createHash } from 'node:crypto';
import { parseSafeSkillRepo } from '../../src/registry.js';
import {
  BUILTIN_FEED_IDS,
  FEED_SCHEMA_VERSION,
  MAX_FEED_ITEMS,
  normalizeFeedItem,
  sanitizeFeedText,
  sanitizeFeedUrl,
  serializeValidatedFeed,
} from '../../src/feed-schema.js';

export const ALLOWED_COLLECTOR_HOSTS = Object.freeze(
  new Set([
    'api.github.com',
    'hn.algolia.com',
    'api.npmjs.org',
    'registry.npmjs.org',
    'formulae.brew.sh',
    'pypi.org',
    'pypistats.org',
    'crates.io',
    'registry.modelcontextprotocol.io',
    'registry.smithery.ai',
    'glama.ai',
    'api.pulsemcp.com',
    'skills.sh',
    'lobste.rs',
    'raw.githubusercontent.com',
  ]),
);

export const TRUSTED_ORGS = Object.freeze([
  'anthropics',
  'openai',
  'modelcontextprotocol',
  'astral-sh',
  'zed-industries',
]);

const REGISTRY_CATEGORIES = ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses'];
const AWESOME_REPO_RE = /^awesome[-_]/i;
const DEFAULT_LIMIT = 30;

const TRACKED_NPM_PACKAGES = Object.freeze([
  '@modelcontextprotocol/sdk',
  '@upstash/context7-mcp',
  '@playwright/mcp',
  '@anthropic-ai/claude-code',
  '@openai/codex',
  '@google/gemini-cli',
  'opencode-ai',
  'repomix',
  'ccusage',
  'mcp-remote',
]);

const TRACKED_BREW_FORMULAS = Object.freeze([
  'ripgrep',
  'fd',
  'bat',
  'eza',
  'fzf',
  'jq',
  'yq',
  'lazygit',
  'git-delta',
  'uv',
  'gh',
  'gitleaks',
]);

const TRACKED_PYPI_PACKAGES = Object.freeze([
  'uv',
  'mcp',
  'fastmcp',
  'ruff',
  'ty',
  'aider-chat',
  'pydantic-ai',
  'claude-agent-sdk',
  'openai-agents',
  'gitingest',
]);

const BREAKOUT_TOPICS = Object.freeze([
  { topic: 'mcp-server', category: 'mcps' },
  { topic: 'agent-skills', category: 'skills' },
  { topic: 'coding-agent', category: 'harnesses' },
  { topic: 'language-server', category: 'lsps' },
  { topic: 'cli-tool', category: 'utilities' },
]);

const DEVTOOL_RELEVANCE_RE =
  /\b(?:mcp|model context protocol|agent|agentic|claude|codex|gemini|opencode|llm|cli|tui|lsp|language server|terminal|devtool|developer tool|skill|skills)\b/i;

const README_ONLY_DESC_RE = /\b(?:curated list|awesome list|collection of links|reading list)\b/i;

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

export function formatCompactCount(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '0';
  if (n >= 1_000_000) {
    const val = (n / 1_000_000).toFixed(1).replace(/\.0$/, '');
    return `${val}M`;
  }
  if (n >= 1000) {
    const val = (n / 1000).toFixed(1).replace(/\.0$/, '');
    return `${val}k`;
  }
  return String(Math.round(n));
}

export function inferFeedCategory(text, fallback = 'utilities') {
  const clean = sanitizeFeedText(String(text || ''), 280).toLowerCase();
  if (!clean) return fallback;
  if (/\bmcp\b|model context protocol/.test(clean)) return 'mcps';
  if (/\bskill\b|\bskills\b|agent-skill/.test(clean)) return 'skills';
  if (/\blsp\b|language server/.test(clean)) return 'lsps';
  if (/\bcoding agent\b|\bclaude code\b|\bcodex\b|\bopencode\b|\bgemini cli\b|\bharness\b/.test(clean)) {
    return 'harnesses';
  }
  if (/\bdesktop app\b|\bide\b|\beditor\b/.test(clean)) return 'apps';
  return fallback;
}

function isGitHubUrl(rawUrl) {
  const safe = sanitizeFeedUrl(rawUrl);
  if (!safe) return false;
  try {
    return new URL(safe).hostname.toLowerCase() === 'github.com';
  } catch {
    return false;
  }
}

function parseGitHubRepoUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const safe = sanitizeFeedUrl(rawUrl);
  if (!safe) return null;
  try {
    const u = new URL(safe);
    if (u.hostname.toLowerCase() !== 'github.com') return null;
    const segs = u.pathname.split('/').filter(Boolean);
    if (segs.length < 2) return null;
    const repoSeg = segs[1].replace(/\.git$/i, '');
    const parsed = parseSafeSkillRepo(`${segs[0]}/${repoSeg}`);
    return parsed && !parsed.skill ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeUrlKey(rawUrl) {
  const safe = sanitizeFeedUrl(rawUrl);
  if (!safe) return null;
  try {
    const u = new URL(safe);
    return `${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, '').toLowerCase()}`;
  } catch {
    return null;
  }
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function toIsoUtc(nowMs = Date.now()) {
  const ms = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function makeItemId(prefix, rawSlug) {
  const clean = sanitizeFeedText(String(rawSlug || ''), 64)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${prefix}-${clean || 'item'}`.slice(0, 79).replace(/[-._]+$/, '') || `${prefix}-item`;
}

function makeHashedItemId(prefix, rawIdentity, displaySlug = rawIdentity) {
  const digest = createHash('sha256').update(String(rawIdentity || '').toLowerCase()).digest('hex').slice(0, 8);
  const clean = sanitizeFeedText(String(displaySlug || ''), 56)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const maxBodyLen = Math.max(8, 79 - prefix.length - 1 - digest.length - 1);
  const body = (clean || 'item').slice(0, maxBodyLen).replace(/[-._]+$/, '') || 'item';
  return `${prefix}-${body}-${digest}`;
}

function resolveEntryGitHubRepo(entry) {
  if (!isPlainObject(entry)) return null;
  if (typeof entry.githubRepo === 'string' && entry.githubRepo.trim()) {
    const parsed = parseSafeSkillRepo(entry.githubRepo);
    if (parsed && !parsed.skill) return parsed;
  }
  if (typeof entry.skillRepo === 'string' && entry.skillRepo.trim()) {
    const parsed = parseSafeSkillRepo(entry.skillRepo);
    if (parsed) return parsed;
  }
  if (typeof entry.homepage === 'string' && entry.homepage.trim()) {
    return parseGitHubRepoUrl(entry.homepage);
  }
  return null;
}

const AMBIGUOUS_CATALOG_KEY = Symbol('ambiguous');

/**
 * Build an immutable lookup index from vetted catalog/registry.json entries.
 * Collisions are marked ambiguous so shared repositories never misattribute IDs.
 * @param {Record<string, unknown> | null | undefined} registry
 */
export function buildVettedCatalogIndex(registry) {
  const byRepo = new Map();
  const byNpm = new Map();
  const byBrew = new Map();
  const byPypi = new Map();
  const byCargo = new Map();
  const byUrl = new Map();

  if (!isPlainObject(registry)) {
    return { byRepo, byNpm, byBrew, byPypi, byCargo, byUrl };
  }

  const addOrMarkAmbiguous = (map, key, id) => {
    if (!key) return;
    const prev = map.get(key);
    if (prev === undefined) map.set(key, id);
    else if (prev !== id) map.set(key, AMBIGUOUS_CATALOG_KEY);
  };

  for (const cat of REGISTRY_CATEGORIES) {
    const entries = Array.isArray(registry[cat]) ? registry[cat] : [];
    for (const entry of entries) {
      if (!isPlainObject(entry) || typeof entry.id !== 'string' || !entry.id.trim()) continue;
      const id = entry.id.trim();

      for (const field of [entry.githubRepo, entry.skillRepo]) {
        if (typeof field === 'string') {
          const parsed = parseSafeSkillRepo(field);
          if (parsed) addOrMarkAmbiguous(byRepo, parsed.slug.toLowerCase(), id);
        }
      }
      if (typeof entry.homepage === 'string') {
        const gh = parseGitHubRepoUrl(entry.homepage);
        if (gh) addOrMarkAmbiguous(byRepo, gh.slug.toLowerCase(), id);
        const urlKey = normalizeUrlKey(entry.homepage);
        if (urlKey) addOrMarkAmbiguous(byUrl, urlKey, id);
      }
      if (typeof entry.npmPkg === 'string' && entry.npmPkg.trim()) {
        addOrMarkAmbiguous(byNpm, entry.npmPkg.trim().toLowerCase(), id);
      }
      if (Array.isArray(entry.npmPackages)) {
        for (const pkg of entry.npmPackages) {
          if (typeof pkg === 'string' && pkg.trim()) addOrMarkAmbiguous(byNpm, pkg.trim().toLowerCase(), id);
        }
      }
      for (const actionKey of ['install', 'installMac', 'installLinux', 'installUnix']) {
        const action = entry[actionKey];
        if (!isPlainObject(action) || !Array.isArray(action.args)) continue;
        const cmd = typeof action.cmd === 'string' ? action.cmd.toLowerCase() : '';
        const lastArg = action.args.filter((a) => typeof a === 'string' && !a.startsWith('-')).at(-1);
        if (!lastArg) continue;
        if (cmd === 'brew') addOrMarkAmbiguous(byBrew, lastArg.toLowerCase(), id);
        if (cmd === 'uv') addOrMarkAmbiguous(byPypi, lastArg.toLowerCase(), id);
        if (cmd === 'cargo') addOrMarkAmbiguous(byCargo, lastArg.toLowerCase(), id);
        if (cmd === 'npm') addOrMarkAmbiguous(byNpm, lastArg.toLowerCase(), id);
      }
    }
  }

  return { byRepo, byNpm, byBrew, byPypi, byCargo, byUrl };
}

export function matchVettedCatalogId(index, candidate = {}) {
  if (!index) return null;
  const pickUnique = (map, key) => {
    const val = map?.get(key);
    return typeof val === 'string' ? val : null;
  };
  if (typeof candidate.npmPkg === 'string') {
    const hit = pickUnique(index.byNpm, candidate.npmPkg.trim().toLowerCase());
    if (hit) return hit;
  }
  if (typeof candidate.brewFormula === 'string') {
    const hit = pickUnique(index.byBrew, candidate.brewFormula.trim().toLowerCase());
    if (hit) return hit;
  }
  if (typeof candidate.pypiPkg === 'string') {
    const hit = pickUnique(index.byPypi, candidate.pypiPkg.trim().toLowerCase());
    if (hit) return hit;
  }
  if (typeof candidate.crateName === 'string') {
    const hit = pickUnique(index.byCargo, candidate.crateName.trim().toLowerCase());
    if (hit) return hit;
  }
  if (typeof candidate.githubRepo === 'string') {
    const parsed = parseSafeSkillRepo(candidate.githubRepo);
    if (parsed) {
      const hit = pickUnique(index.byRepo, parsed.slug.toLowerCase());
      if (hit) return hit;
    }
  }
  if (typeof candidate.url === 'string') {
    const gh = parseGitHubRepoUrl(candidate.url);
    if (gh) {
      const hit = pickUnique(index.byRepo, gh.slug.toLowerCase());
      if (hit) return hit;
    }
    const urlKey = normalizeUrlKey(candidate.url);
    if (urlKey) {
      const hit = pickUnique(index.byUrl, urlKey);
      if (hit) return hit;
    }
  }
  return null;
}

function resolveCatalogItemUrl(rawUrl, fallbackUrl) {
  const direct = sanitizeFeedUrl(rawUrl);
  if (direct) return direct;
  return sanitizeFeedUrl(fallbackUrl);
}

// ---------------------------------------------------------------------------
// 1. github-breakouts
// ---------------------------------------------------------------------------

/**
 * Compute age-adjusted relative star velocity score weighted toward repos < 180d,
 * incorporating release cadence and contributor activity.
 */
export function computeBreakoutScore({
  stars = 0,
  starDelta7d = 0,
  ageDays = null,
  pushedAgeDays = 30,
  releases90d = 0,
  contributors = 0,
}) {
  const safeStars = Math.max(0, Number.isFinite(stars) ? stars : 0);
  const safeDelta = Math.max(0, Number.isFinite(starDelta7d) ? starDelta7d : 0);
  const hasKnownAge = typeof ageDays === 'number' && Number.isFinite(ageDays) && ageDays >= 0;
  const safeAge = hasKnownAge ? ageDays : null;
  const safePushedAge = Math.max(0, Number.isFinite(pushedAgeDays) ? pushedAgeDays : 30);
  const safeReleases = Math.max(0, Number.isFinite(releases90d) ? releases90d : 0);
  const safeContributors = Math.max(0, Number.isFinite(contributors) ? contributors : 0);

  const relativeVelocity = safeDelta / Math.max(safeStars, 100);
  const ageWeight =
    safeAge === null ? 1.0 : safeAge <= 180 ? 1 + (180 - safeAge) / 180 : safeAge <= 365 ? 1.0 : 0.7;
  const recencyBoost = safePushedAge <= 7 ? 1.25 : safePushedAge <= 14 ? 1.15 : safePushedAge <= 30 ? 1.0 : 0.2;
  const releaseBonus = Math.min(0.6, safeReleases * 0.15);
  const contributorBonus = safeContributors > 1 ? Math.min(0.5, Math.log2(safeContributors) * 0.15) : 0;
  const score = (relativeVelocity * 100 * ageWeight + releaseBonus * 10 + contributorBonus * 10) * recencyBoost;

  return {
    relativeVelocity: Number(relativeVelocity.toFixed(4)),
    ageWeight: Number(ageWeight.toFixed(3)),
    score: Number(score.toFixed(4)),
  };
}

/**
 * Filter out forks, archived/disabled/private repos, stale repos (>30d), and README-only repos.
 */
export function isReadmeOnlyOrStaleRepo(repo, nowMs = Date.now(), category = 'utilities') {
  if (!isPlainObject(repo)) return true;
  if (repo.fork === true || repo.archived === true || repo.disabled === true || repo.private === true) {
    return true;
  }
  const parsed = parseSafeSkillRepo(repo.githubRepo || repo.full_name);
  if (!parsed || parsed.skill) return true;
  if (category !== 'skills' && AWESOME_REPO_RE.test(parsed.repo)) return true;

  const pushedMs = parseTimestampMs(repo.pushedAt ?? repo.pushed_at ?? repo.lastPushedAt);
  if (pushedMs === null) return true;
  const pushedAgeDays = (nowMs - pushedMs) / 86400000;
  if (pushedAgeDays > 30) return true;

  const releases90d = typeof repo.releases90d === 'number' && Number.isFinite(repo.releases90d) ? repo.releases90d : 0;
  const contributors = typeof repo.contributors === 'number' && Number.isFinite(repo.contributors) ? repo.contributors : 0;
  const hasNoLanguage = repo.language === null || repo.language === '';
  const sizeKb = typeof repo.size === 'number' && Number.isFinite(repo.size) ? repo.size : null;

  if (hasNoLanguage && sizeKb !== null && sizeKb <= 20 && releases90d === 0 && contributors <= 1) {
    return true;
  }
  const desc = sanitizeFeedText(String(repo.description || ''), 220);
  if (hasNoLanguage && releases90d === 0 && README_ONLY_DESC_RE.test(desc)) {
    return true;
  }
  return false;
}

export function parseAndScoreGithubBreakouts(rawRepos, opts = {}) {
  if (!Array.isArray(rawRepos)) return [];
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : DEFAULT_LIMIT;
  const catalogIndex = opts.catalogIndex || null;
  const deduped = new Map();

  for (const raw of rawRepos) {
    if (!isPlainObject(raw)) continue;
    const parsed = parseSafeSkillRepo(raw.githubRepo || raw.full_name);
    if (!parsed || parsed.skill) continue;
    const category = inferFeedCategory(`${raw.category || ''} ${raw.description || ''}`, raw.category || 'utilities');
    if (isReadmeOnlyOrStaleRepo(raw, nowMs, category)) continue;

    const stars = typeof raw.stars === 'number' ? raw.stars : raw.stargazers_count;
    if (typeof stars !== 'number' || !Number.isFinite(stars) || stars < 25) continue;
    const pushedMs = parseTimestampMs(raw.pushedAt ?? raw.pushed_at ?? raw.lastPushedAt);
    const createdMs = parseTimestampMs(raw.createdAt ?? raw.created_at);
    if (pushedMs === null) continue;

    const ageDays = createdMs !== null ? Math.max(1, Math.round((nowMs - createdMs) / 86400000)) : null;
    const pushedAgeDays = Math.max(0, Math.round((nowMs - pushedMs) / 86400000));

    let starDelta7d = null;
    let estimatedDelta = false;
    if (typeof raw.starDelta7d === 'number' && Number.isFinite(raw.starDelta7d) && raw.starDelta7d > 0) {
      starDelta7d = Math.round(raw.starDelta7d);
    } else if (ageDays !== null && ageDays <= 180) {
      starDelta7d = Math.max(1, Math.round((stars / Math.max(ageDays, 7)) * 7));
      estimatedDelta = true;
    }
    if (!starDelta7d || starDelta7d <= 0) continue;

    const releases90d = typeof raw.releases90d === 'number' && Number.isFinite(raw.releases90d) ? raw.releases90d : 0;
    const contributors = typeof raw.contributors === 'number' && Number.isFinite(raw.contributors) ? raw.contributors : 0;
    const metrics = computeBreakoutScore({
      stars,
      starDelta7d,
      ageDays,
      pushedAgeDays,
      releases90d,
      contributors,
    });

    const url = resolveCatalogItemUrl(raw.html_url || raw.homepage, parsed.url);
    if (!url) continue;

    const item = normalizeFeedItem({
      id: makeHashedItemId('gh', parsed.slug, parsed.slug),
      name: sanitizeFeedText(String(raw.name || parsed.repo), 80) || parsed.repo,
      category,
      url,
      summary: sanitizeFeedText(String(raw.description || `Breakout GitHub repository (${parsed.slug}).`), 220),
      signals: {
        stars: Math.trunc(stars),
        starDelta7d,
        relativeVelocity: metrics.relativeVelocity,
        ...(ageDays !== null ? { ageDays } : {}),
        pushedAgeDays,
        releases90d,
        contributors,
        estimatedDelta,
        score: metrics.score,
      },
      vettedCatalogId: matchVettedCatalogId(catalogIndex, { githubRepo: parsed.slug, url }),
      sourceBadge: `Breakout +${formatCompactCount(starDelta7d)}/7d`,
    });
    if (!item) continue;

    const key = parsed.slug.toLowerCase();
    const prev = deduped.get(key);
    if (!prev || Number(item.signals.score) > Number(prev.signals.score)) {
      deduped.set(key, item);
    }
  }

  return [...deduped.values()]
    .sort((a, b) => Number(b.signals.score) - Number(a.signals.score) || a.id.localeCompare(b.id))
    .slice(0, limit);
}

async function enrichGitHubRepoActivity(repo, fetchJson, token, nowMs) {
  const parsed = parseSafeSkillRepo(repo.githubRepo || repo.full_name);
  if (!parsed || !fetchJson) return repo;
  let releases90d = typeof repo.releases90d === 'number' ? repo.releases90d : 0;
  let contributors = typeof repo.contributors === 'number' ? repo.contributors : 0;

  const relUrl = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/releases?per_page=10`;
  const relRes = await fetchJson(relUrl, { token });
  if (relRes?.ok && Array.isArray(relRes.data)) {
    const cutoffMs = nowMs - 90 * 86400000;
    releases90d = relRes.data.filter((r) => {
      const ms = parseTimestampMs(r?.published_at || r?.created_at);
      return ms !== null && ms >= cutoffMs;
    }).length;
  }

  const contribUrl = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/contributors?per_page=10`;
  const contribRes = await fetchJson(contribUrl, { token });
  if (contribRes?.ok && Array.isArray(contribRes.data)) {
    contributors = contribRes.data.length;
  }

  return { ...repo, releases90d, contributors };
}

export async function collectGithubBreakoutsFeed(ctx = {}) {
  const nowMs = typeof ctx.nowMs === 'number' ? ctx.nowMs : Date.now();
  const token = typeof ctx.token === 'string' ? ctx.token : '';
  const fetchJson = ctx.fetchJson;
  const catalogIndex = ctx.catalogIndex || buildVettedCatalogIndex(ctx.registry);
  const rawCandidates = [];
  let hadSuccess = false;
  const errors = [];

  // Pull positive 7d movers from catalog + history if available
  const latestSnap = Array.isArray(ctx.history?.snapshots) ? ctx.history.snapshots : [];
  const regEntries = [];
  if (isPlainObject(ctx.registry)) {
    for (const cat of REGISTRY_CATEGORIES) {
      const list = Array.isArray(ctx.registry[cat]) ? ctx.registry[cat] : [];
      for (const e of list) {
        if (isPlainObject(e)) regEntries.push({ ...e, category: cat });
      }
    }
  }
  if (regEntries.length > 0 && latestSnap.length > 0) {
    for (const e of regEntries) {
      const parsedRepo = resolveEntryGitHubRepo(e);
      if (parsedRepo && typeof e.starDelta7d === 'number' && e.starDelta7d > 0) {
        rawCandidates.push({
          ...e,
          githubRepo: parsedRepo.slug,
          pushed_at: e.lastPushedAt,
          created_at: e.createdAt ?? e.created_at ?? null,
        });
      }
    }
  }

  if (typeof fetchJson === 'function') {
    const pushedSince = new Date(nowMs - 30 * 86400000).toISOString().slice(0, 10);
    const createdSince = new Date(nowMs - 180 * 86400000).toISOString().slice(0, 10);
    for (const { topic, category } of BREAKOUT_TOPICS) {
      const q = `topic:${topic} pushed:>${pushedSince} created:>${createdSince} stars:>25`;
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=15`;
      const res = await fetchJson(url, { token });
      if (res?.ok && Array.isArray(res.data?.items)) {
        hadSuccess = true;
        for (const repo of res.data.items) {
          if (isPlainObject(repo)) rawCandidates.push({ ...repo, category });
        }
      } else {
        errors.push(`github-search(${topic}): ${res?.error || 'failed'}`);
        if (res?.rateLimited) break;
      }
    }

    // Enrich top pre-filtered search repos with release cadence & contributors (bounded to 10 distinct repos)
    const preScored = parseAndScoreGithubBreakouts(rawCandidates, { nowMs, catalogIndex, limit: 10 });
    const topSlugs = new Set(
      preScored.map((i) => parseGitHubRepoUrl(i.url)?.slug.toLowerCase()).filter(Boolean),
    );
    const enriched = [];
    const enrichedSlugs = new Set();
    for (const cand of rawCandidates) {
      const parsed = parseSafeSkillRepo(cand.githubRepo || cand.full_name);
      const slugKey = parsed ? parsed.slug.toLowerCase() : '';
      if (slugKey && topSlugs.has(slugKey) && !enrichedSlugs.has(slugKey) && enrichedSlugs.size < 10) {
        enrichedSlugs.add(slugKey);
        let targetCand = cand;
        if (!targetCand.created_at && !targetCand.createdAt) {
          const metaRes = await fetchJson(
            `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
            { token },
          );
          if (metaRes?.ok && isPlainObject(metaRes.data) && typeof metaRes.data.created_at === 'string') {
            targetCand = { ...targetCand, created_at: metaRes.data.created_at };
          }
        }
        enriched.push(await enrichGitHubRepoActivity(targetCand, fetchJson, token, nowMs));
      } else {
        enriched.push(cand);
      }
    }
    const items = parseAndScoreGithubBreakouts(enriched, {
      nowMs,
      catalogIndex,
      limit: ctx.limit || DEFAULT_LIMIT,
    });
    if (!hadSuccess && items.length === 0) {
      return { ok: false, feedId: 'github-breakouts', items: [], error: errors.join('; ') || 'All GitHub breakout queries failed' };
    }
    return {
      ok: true,
      feedId: 'github-breakouts',
      updatedAt: ctx.updatedAt || toIsoUtc(nowMs),
      items,
      warnings: errors,
    };
  }

  return {
    ok: true,
    feedId: 'github-breakouts',
    updatedAt: ctx.updatedAt || toIsoUtc(nowMs),
    items: parseAndScoreGithubBreakouts(rawCandidates, { nowMs, catalogIndex, limit: ctx.limit || DEFAULT_LIMIT }),
    warnings: errors,
  };
}

// ---------------------------------------------------------------------------
// 2. hackernews
// ---------------------------------------------------------------------------

export function parseAndScoreHackerNewsHits(hits, opts = {}) {
  if (!Array.isArray(hits)) return [];
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : DEFAULT_LIMIT;
  const catalogIndex = opts.catalogIndex || null;
  const deduped = new Map();

  for (const hit of hits) {
    if (!isPlainObject(hit)) continue;
    const objectId = sanitizeFeedText(String(hit.objectID || ''), 32);
    const title = sanitizeFeedText(String(hit.title || hit.story_title || ''), 140);
    if (!objectId || !title) continue;

    const points = typeof hit.points === 'number' && Number.isFinite(hit.points) ? Math.max(0, Math.trunc(hit.points)) : 0;
    const numComments =
      typeof hit.num_comments === 'number' && Number.isFinite(hit.num_comments)
        ? Math.max(0, Math.trunc(hit.num_comments))
        : 0;
    if (points < 5) continue;

    const isShowHn = /^show hn:/i.test(title) || (Array.isArray(hit._tags) && hit._tags.includes('show_hn'));
    const combinedText = `${title} ${hit.url || ''}`;
    if (!DEVTOOL_RELEVANCE_RE.test(combinedText) && !(isShowHn && isGitHubUrl(hit.url))) {
      continue;
    }

    const createdMs = parseTimestampMs(hit.created_at_i ?? hit.created_at) ?? nowMs;
    const ageHours = Math.max(1, (nowMs - createdMs) / 3600000);
    const velocity = Number(
      (((points + numComments * 1.5) / Math.pow(ageHours + 2, 1.2)) * (isShowHn ? 1.25 : 1.0)).toFixed(4),
    );

    const hnUrl = `https://news.ycombinator.com/item?id=${encodeURIComponent(objectId)}`;
    const targetUrl = sanitizeFeedUrl(hit.url) || hnUrl;
    const cleanTitle = title.replace(/^Show HN:\s*/i, '').trim() || title;

    const item = normalizeFeedItem({
      id: makeItemId('hn', objectId),
      name: cleanTitle,
      category: inferFeedCategory(combinedText, 'utilities'),
      url: targetUrl,
      summary: sanitizeFeedText(`${title} (${points} points, ${numComments} comments on Hacker News).`, 220),
      signals: {
        points,
        comments: numComments,
        velocity,
        showHn: isShowHn,
        hnUrl,
      },
      vettedCatalogId: matchVettedCatalogId(catalogIndex, { url: targetUrl }),
      sourceBadge: `HN ${points}pts`,
    });
    if (!item) continue;

    const prev = deduped.get(item.id);
    if (!prev || Number(item.signals.velocity) > Number(prev.signals.velocity)) {
      deduped.set(item.id, item);
    }
  }

  return [...deduped.values()]
    .sort((a, b) => Number(b.signals.velocity) - Number(a.signals.velocity) || Number(b.signals.points) - Number(a.signals.points))
    .slice(0, limit);
}

export async function collectHackerNewsFeed(ctx = {}) {
  const nowMs = typeof ctx.nowMs === 'number' ? ctx.nowMs : Date.now();
  const fetchJson = ctx.fetchJson;
  const catalogIndex = ctx.catalogIndex || buildVettedCatalogIndex(ctx.registry);
  if (typeof fetchJson !== 'function') {
    return { ok: false, feedId: 'hackernews', items: [], error: 'No fetchJson provided' };
  }

  const queries = [
    'https://hn.algolia.com/api/v1/search_by_date?tags=show_hn&hitsPerPage=30',
    'https://hn.algolia.com/api/v1/search?query=mcp%20agent%20cli&tags=story&hitsPerPage=30',
  ];
  const allHits = [];
  const warnings = [];
  let succeeded = 0;

  const results = await Promise.allSettled(queries.map((url) => fetchJson(url)));
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === 'fulfilled' && r.value?.ok && Array.isArray(r.value.data?.hits)) {
      succeeded++;
      allHits.push(...r.value.data.hits);
    } else {
      const reason = r.status === 'rejected' ? r.reason?.message : r.value?.error || 'invalid response';
      warnings.push(`hn.algolia.com[${i}]: ${reason}`);
    }
  }

  if (succeeded === 0) {
    return { ok: false, feedId: 'hackernews', items: [], error: warnings.join('; ') };
  }

  return {
    ok: true,
    feedId: 'hackernews',
    updatedAt: ctx.updatedAt || toIsoUtc(nowMs),
    items: parseAndScoreHackerNewsHits(allHits, { nowMs, catalogIndex, limit: ctx.limit || DEFAULT_LIMIT }),
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 3. npm-brew-movers (npm + Homebrew + PyPI + Crates.io)
// ---------------------------------------------------------------------------

function areValidNpmDailyRows(rows) {
  let prevDayMs = null;
  for (const row of rows) {
    if (!isPlainObject(row) || typeof row.downloads !== 'number' || !Number.isFinite(row.downloads) || row.downloads < 0) {
      return false;
    }
    if (row.day !== undefined) {
      if (typeof row.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.day)) return false;
      const dayMs = Date.parse(`${row.day}T00:00:00Z`);
      if (!Number.isFinite(dayMs)) return false;
      if (prevDayMs !== null && Math.round((dayMs - prevDayMs) / 86400000) !== 1) return false;
      prevDayMs = dayMs;
    }
  }
  return true;
}

export function parseNpmDownloadMover(pkgName, rangePayload, opts = {}) {
  if (typeof pkgName !== 'string' || !pkgName.trim() || !isPlainObject(rangePayload)) return null;
  const rows = Array.isArray(rangePayload.downloads) ? rangePayload.downloads : [];
  if (rows.length < 7) return null;

  const trailing7 = rows.slice(-7);
  if (!areValidNpmDailyRows(trailing7)) return null;
  const last7 = trailing7.reduce((a, r) => a + Math.trunc(r.downloads), 0);

  const trailing14 = rows.length >= 14 ? rows.slice(-14) : null;
  const hasFull14d = trailing14 !== null && areValidNpmDailyRows(trailing14);
  const prev7 = hasFull14d ? trailing14.slice(0, 7).reduce((a, r) => a + Math.trunc(r.downloads), 0) : null;
  const deltaPct = prev7 !== null && prev7 > 0 ? Math.round(((last7 - prev7) / prev7) * 100) : null;
  const cleanName = pkgName.trim();
  const url = `https://www.npmjs.com/package/${encodeURIComponent(cleanName).replace(/%40/g, '@').replace(/%2F/gi, '/')}`;

  return normalizeFeedItem({
    id: makeItemId('npm', cleanName),
    name: cleanName,
    category: inferFeedCategory(cleanName, 'utilities'),
    url,
    summary: sanitizeFeedText(
      deltaPct !== null
        ? `npm package ${cleanName}: ${formatCompactCount(last7)} downloads in the last 7d (${deltaPct >= 0 ? `+${deltaPct}%` : `${deltaPct}%`} vs prior 7d).`
        : `npm package ${cleanName}: ${formatCompactCount(last7)} downloads in the last 7d.`,
      220,
    ),
    signals: {
      ecosystem: 'npm',
      downloads7d: last7,
      ...(prev7 !== null ? { prevDownloads7d: prev7 } : {}),
      ...(deltaPct !== null ? { deltaPct } : {}),
      score: Number((Math.max(0, deltaPct || 0) * 0.6 + Math.log10(last7 + 1) * 15).toFixed(3)),
    },
    vettedCatalogId: matchVettedCatalogId(opts.catalogIndex, { npmPkg: cleanName, url }),
    sourceBadge: deltaPct !== null && deltaPct > 0 ? `npm +${deltaPct}%` : `npm ${formatCompactCount(last7)}/wk`,
  });
}

export function parseHomebrewMover(formulaPayload, opts = {}) {
  if (!isPlainObject(formulaPayload) || typeof formulaPayload.name !== 'string' || !formulaPayload.name.trim()) {
    return null;
  }
  const name = formulaPayload.name.trim();
  const install30 = formulaPayload.analytics?.install?.['30d']?.[name];
  const install90 = formulaPayload.analytics?.install?.['90d']?.[name];
  const count30 = typeof install30 === 'number' && Number.isFinite(install30) ? Math.trunc(install30) : 0;
  const count90 = typeof install90 === 'number' && Number.isFinite(install90) ? Math.trunc(install90) : 0;
  if (count30 <= 0) return null;

  const baseline30 = count90 > count30 ? (count90 - count30) / 2 : count30;
  const deltaPct = baseline30 > 0 ? Math.round(((count30 - baseline30) / baseline30) * 100) : 0;
  const url = `https://formulae.brew.sh/formula/${encodeURIComponent(name)}`;

  return normalizeFeedItem({
    id: makeItemId('brew', name),
    name,
    category: inferFeedCategory(`${name} ${formulaPayload.desc || ''}`, 'utilities'),
    url,
    summary: sanitizeFeedText(
      String(formulaPayload.desc || `Homebrew formula ${name} (${formatCompactCount(count30)} installs/30d).`),
      220,
    ),
    signals: {
      ecosystem: 'homebrew',
      installs30d: count30,
      installs90d: count90,
      deltaPct,
      score: Number((Math.max(0, deltaPct) * 0.5 + Math.log10(count30 + 1) * 16).toFixed(3)),
    },
    vettedCatalogId: matchVettedCatalogId(opts.catalogIndex, { brewFormula: name, url }),
    sourceBadge: `brew ${formatCompactCount(count30)}/30d`,
  });
}

export function parseHomebrewAnalyticsList(analyticsPayload, opts = {}) {
  if (!isPlainObject(analyticsPayload) || !Array.isArray(analyticsPayload.items)) return [];
  const allowSet = opts.allowFormulas instanceof Set ? opts.allowFormulas : new Set(TRACKED_BREW_FORMULAS);
  const out = [];
  for (const row of analyticsPayload.items) {
    if (!isPlainObject(row) || typeof row.formula !== 'string') continue;
    const name = row.formula.trim();
    if (!allowSet.has(name) && !DEVTOOL_RELEVANCE_RE.test(name)) continue;
    const countNum = typeof row.count === 'string'
      ? Number.parseInt(row.count.replace(/,/g, ''), 10)
      : typeof row.count === 'number'
        ? Math.trunc(row.count)
        : 0;
    if (!Number.isFinite(countNum) || countNum <= 0) continue;
    const item = parseHomebrewMover({ name, analytics: { install: { '30d': { [name]: countNum } } } }, opts);
    if (item) out.push(item);
  }
  return out;
}

export function parsePypiMover(pkgName, recentPayload, opts = {}) {
  if (typeof pkgName !== 'string' || !pkgName.trim() || !isPlainObject(recentPayload)) return null;
  const data = isPlainObject(recentPayload.data) ? recentPayload.data : recentPayload;
  const lastWeek = typeof data.last_week === 'number' && Number.isFinite(data.last_week) ? Math.trunc(data.last_week) : 0;
  const lastMonth = typeof data.last_month === 'number' && Number.isFinite(data.last_month) ? Math.trunc(data.last_month) : 0;
  if (lastWeek <= 0) return null;

  const avgWeekly = lastMonth > 0 ? lastMonth / 4.285 : lastWeek;
  const deltaPct = avgWeekly > 0 ? Math.round(((lastWeek - avgWeekly) / avgWeekly) * 100) : 0;
  const cleanName = pkgName.trim();
  const url = `https://pypi.org/project/${encodeURIComponent(cleanName)}/`;

  return normalizeFeedItem({
    id: makeItemId('pypi', cleanName),
    name: cleanName,
    category: inferFeedCategory(cleanName, 'utilities'),
    url,
    summary: sanitizeFeedText(
      `PyPI package ${cleanName}: ${formatCompactCount(lastWeek)} weekly downloads (${formatCompactCount(lastMonth)}/30d).`,
      220,
    ),
    signals: {
      ecosystem: 'pypi',
      downloads7d: lastWeek,
      downloads30d: lastMonth,
      deltaPct,
      score: Number((Math.max(0, deltaPct) * 0.6 + Math.log10(lastWeek + 1) * 14).toFixed(3)),
    },
    vettedCatalogId: matchVettedCatalogId(opts.catalogIndex, { pypiPkg: cleanName, url }),
    sourceBadge: deltaPct > 0 ? `PyPI +${deltaPct}%` : `PyPI ${formatCompactCount(lastWeek)}/wk`,
  });
}

export function parseCratesMovers(cratesPayload, opts = {}) {
  const crates = Array.isArray(cratesPayload?.crates)
    ? cratesPayload.crates
    : Array.isArray(cratesPayload)
      ? cratesPayload
      : [];
  const out = [];
  for (const crate of crates) {
    if (!isPlainObject(crate) || typeof crate.id !== 'string' || !crate.id.trim()) continue;
    const recent = typeof crate.recent_downloads === 'number' && Number.isFinite(crate.recent_downloads)
      ? Math.trunc(crate.recent_downloads)
      : 0;
    const total = typeof crate.downloads === 'number' && Number.isFinite(crate.downloads)
      ? Math.trunc(crate.downloads)
      : recent;
    if (recent <= 0) continue;

    const cleanId = crate.id.trim();
    const crateUrl = `https://crates.io/crates/${encodeURIComponent(cleanId)}`;
    const repoUrl = sanitizeFeedUrl(crate.repository) || crateUrl;
    const gh = parseGitHubRepoUrl(repoUrl);

    const item = normalizeFeedItem({
      id: makeItemId('crate', cleanId),
      name: sanitizeFeedText(String(crate.name || cleanId), 80) || cleanId,
      category: inferFeedCategory(`${cleanId} ${crate.description || ''}`, 'utilities'),
      url: repoUrl,
      summary: sanitizeFeedText(
        String(crate.description || `Crates.io crate ${cleanId} (${formatCompactCount(recent)} recent downloads).`),
        220,
      ),
      signals: {
        ecosystem: 'crates',
        recentDownloads: recent,
        totalDownloads: total,
        score: Number((Math.log10(recent + 1) * 18).toFixed(3)),
      },
      vettedCatalogId: matchVettedCatalogId(opts.catalogIndex, {
        crateName: cleanId,
        githubRepo: gh?.slug,
        url: repoUrl,
      }),
      sourceBadge: `crates ${formatCompactCount(recent)}/90d`,
    });
    if (item) out.push(item);
  }
  return out;
}

export function rankNpmBrewMovers(items, limit = DEFAULT_LIMIT) {
  const deduped = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || !item.id) continue;
    const prev = deduped.get(item.id);
    if (!prev || Number(item.signals?.score || 0) > Number(prev.signals?.score || 0)) {
      deduped.set(item.id, item);
    }
  }
  return [...deduped.values()]
    .sort((a, b) => Number(b.signals?.score || 0) - Number(a.signals?.score || 0) || a.id.localeCompare(b.id))
    .slice(0, limit);
}

export async function collectNpmBrewMoversFeed(ctx = {}) {
  const nowMs = typeof ctx.nowMs === 'number' ? ctx.nowMs : Date.now();
  const fetchJson = ctx.fetchJson;
  const catalogIndex = ctx.catalogIndex || buildVettedCatalogIndex(ctx.registry);
  if (typeof fetchJson !== 'function') {
    return { ok: false, feedId: 'npm-brew-movers', items: [], error: 'No fetchJson provided' };
  }

  const npmPackages = Array.isArray(ctx.npmPackages) ? ctx.npmPackages : TRACKED_NPM_PACKAGES;
  const brewFormulas = Array.isArray(ctx.brewFormulas) ? ctx.brewFormulas : TRACKED_BREW_FORMULAS;
  const pypiPackages = Array.isArray(ctx.pypiPackages) ? ctx.pypiPackages : TRACKED_PYPI_PACKAGES;

  const collected = [];
  const warnings = [];
  let succeededSources = 0;

  const [npmRes, brewRes, pypiRes, cratesRes] = await Promise.allSettled([
    (async () => {
      const settles = await Promise.allSettled(
        npmPackages.map(async (pkg) => {
          const url = `https://api.npmjs.org/downloads/range/last-month/${encodeURIComponent(pkg)}`;
          const res = await fetchJson(url);
          if (!res?.ok) throw new Error(res?.error || `npm failed for ${pkg}`);
          return parseNpmDownloadMover(pkg, res.data, { catalogIndex });
        }),
      );
      const items = settles.filter((s) => s.status === 'fulfilled' && s.value).map((s) => s.value);
      if (items.length === 0) throw new Error('All npm download queries failed');
      return items;
    })(),
    (async () => {
      const analyticsUrl = 'https://formulae.brew.sh/api/analytics/install/30d.json';
      const analyticsRes = await fetchJson(analyticsUrl);
      if (analyticsRes?.ok && Array.isArray(analyticsRes.data?.items)) {
        const parsed = parseHomebrewAnalyticsList(analyticsRes.data, { catalogIndex });
        if (parsed.length > 0) return parsed;
      }
      const settles = await Promise.allSettled(
        brewFormulas.map(async (formula) => {
          const url = `https://formulae.brew.sh/api/formula/${encodeURIComponent(formula)}.json`;
          const res = await fetchJson(url);
          if (!res?.ok) throw new Error(res?.error || `brew failed for ${formula}`);
          return parseHomebrewMover(res.data, { catalogIndex });
        }),
      );
      const items = settles.filter((s) => s.status === 'fulfilled' && s.value).map((s) => s.value);
      if (items.length === 0) throw new Error('All Homebrew analytics queries failed');
      return items;
    })(),
    (async () => {
      const settles = await Promise.allSettled(
        pypiPackages.map(async (pkg) => {
          const url = `https://pypistats.org/api/packages/${encodeURIComponent(pkg)}/recent`;
          const res = await fetchJson(url);
          if (!res?.ok) throw new Error(res?.error || `pypi failed for ${pkg}`);
          return parsePypiMover(pkg, res.data, { catalogIndex });
        }),
      );
      const items = settles.filter((s) => s.status === 'fulfilled' && s.value).map((s) => s.value);
      if (items.length === 0) throw new Error('All PyPI stats queries failed');
      return items;
    })(),
    (async () => {
      const url = 'https://crates.io/api/v1/crates?q=mcp&sort=recent-downloads&per_page=15';
      const res = await fetchJson(url);
      if (!res?.ok) throw new Error(res?.error || 'crates.io search failed');
      if (!Array.isArray(res.data?.crates) && !Array.isArray(res.data)) {
        throw new Error('Crates.io returned unexpected payload shape');
      }
      const items = parseCratesMovers(res.data, { catalogIndex });
      if (items.length === 0) throw new Error('Crates.io returned zero valid items');
      return items;
    })(),
  ]);

  for (const [label, r] of [['npm', npmRes], ['homebrew', brewRes], ['pypi', pypiRes], ['crates.io', cratesRes]]) {
    if (r.status === 'fulfilled') {
      succeededSources++;
      collected.push(...r.value);
    } else {
      warnings.push(`${label}: ${r.reason?.message || r.reason}`);
    }
  }

  if (succeededSources === 0) {
    return { ok: false, feedId: 'npm-brew-movers', items: [], error: warnings.join('; ') };
  }

  return {
    ok: true,
    feedId: 'npm-brew-movers',
    updatedAt: ctx.updatedAt || toIsoUtc(nowMs),
    items: rankNpmBrewMovers(collected, ctx.limit || DEFAULT_LIMIT),
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 4. mcp-skills-registries
// ---------------------------------------------------------------------------

function buildRegistryCandidate({
  idPrefix,
  rawId,
  explicitId = null,
  name,
  category,
  repoUrl,
  fallbackUrl,
  summary,
  sourceName,
  sourceBadge,
  score = 50,
  extraSignals = null,
  catalogIndex = null,
}) {
  const gh = parseGitHubRepoUrl(repoUrl) || parseGitHubRepoUrl(fallbackUrl);
  const url = resolveCatalogItemUrl(repoUrl, fallbackUrl);
  if (!url) return null;

  const id = explicitId || (gh ? makeHashedItemId(idPrefix, gh.slug, gh.slug) : makeItemId(idPrefix, rawId || name));

  return normalizeFeedItem({
    id,
    name: sanitizeFeedText(String(name || gh?.repo || rawId || ''), 80),
    category,
    url,
    summary: sanitizeFeedText(String(summary || ''), 220),
    signals: {
      registry: sourceName,
      score,
      sourcesCount: 1,
      ...extraSignals,
    },
    vettedCatalogId: matchVettedCatalogId(catalogIndex, { githubRepo: gh?.slug, url }),
    sourceBadge,
  });
}

export function parseOfficialMcpRegistry(payload, opts = {}) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.servers) ? payload.servers : [];
  const out = [];
  for (const row of list) {
    if (!isPlainObject(row)) continue;
    const srv = isPlainObject(row.server) ? row.server : row;
    const repoUrl = (isPlainObject(srv.repository) && srv.repository.url) || srv.websiteUrl || '';
    const item = buildRegistryCandidate({
      idPrefix: 'mcpreg',
      rawId: srv.name,
      name: srv.title || srv.name,
      category: 'mcps',
      repoUrl,
      fallbackUrl: srv.websiteUrl || 'https://registry.modelcontextprotocol.io',
      summary: srv.description || `Official MCP Registry server ${srv.name || ''}.`,
      sourceName: 'mcp-registry',
      sourceBadge: 'MCP Registry',
      score: 70,
      catalogIndex: opts.catalogIndex,
    });
    if (item) out.push(item);
  }
  return out;
}

export function parseSmitheryRegistry(payload, opts = {}) {
  const list = Array.isArray(payload?.servers) ? payload.servers : Array.isArray(payload) ? payload : [];
  const out = [];
  for (const srv of list) {
    if (!isPlainObject(srv)) continue;
    const qualified = typeof srv.qualifiedName === 'string' ? srv.qualifiedName.trim() : '';
    const useCount = typeof srv.useCount === 'number' && Number.isFinite(srv.useCount) ? Math.trunc(srv.useCount) : 0;
    const fallback = qualified
      ? `https://smithery.ai/server/${encodeURIComponent(qualified).replace(/%2F/gi, '/')}`
      : 'https://smithery.ai';
    const item = buildRegistryCandidate({
      idPrefix: 'smithery',
      rawId: qualified || srv.displayName,
      name: srv.displayName || qualified,
      category: 'mcps',
      repoUrl: srv.homepage || srv.repository || '',
      fallbackUrl: fallback,
      summary: srv.description || `Smithery MCP server ${srv.displayName || qualified}.`,
      sourceName: 'smithery',
      sourceBadge: useCount > 0 ? `Smithery ${formatCompactCount(useCount)}` : 'Smithery',
      score: 60 + Math.min(30, Math.log10(useCount + 1) * 8),
      catalogIndex: opts.catalogIndex,
    });
    if (item) {
      item.signals.useCount = useCount;
      out.push(item);
    }
  }
  return out;
}

export function parseGlamaRegistry(payload, opts = {}) {
  const list = Array.isArray(payload?.servers) ? payload.servers : Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const out = [];
  for (const srv of list) {
    if (!isPlainObject(srv)) continue;
    const repoUrl = srv.repository?.url || srv.url || '';
    const item = buildRegistryCandidate({
      idPrefix: 'glama',
      rawId: srv.slug || srv.id || srv.name,
      name: srv.name || srv.slug,
      category: 'mcps',
      repoUrl,
      fallbackUrl: typeof srv.slug === 'string' ? `https://glama.ai/mcp/servers/${encodeURIComponent(srv.slug)}` : 'https://glama.ai',
      summary: srv.description || `Glama MCP server ${srv.name || ''}.`,
      sourceName: 'glama',
      sourceBadge: 'Glama',
      score: 58,
      catalogIndex: opts.catalogIndex,
    });
    if (item) out.push(item);
  }
  return out;
}

export function parsePulseMcpRegistry(payload, opts = {}) {
  const list = Array.isArray(payload?.servers) ? payload.servers : Array.isArray(payload) ? payload : [];
  const out = [];
  for (const srv of list) {
    if (!isPlainObject(srv)) continue;
    const stars = typeof srv.github_stars === 'number' && Number.isFinite(srv.github_stars) ? Math.trunc(srv.github_stars) : 0;
    const item = buildRegistryCandidate({
      idPrefix: 'pulse',
      rawId: srv.name,
      name: srv.name,
      category: 'mcps',
      repoUrl: srv.source_code_url || srv.external_url || srv.url || '',
      fallbackUrl: 'https://www.pulsemcp.com',
      summary: srv.short_description || srv.description || `PulseMCP server ${srv.name || ''}.`,
      sourceName: 'pulsemcp',
      sourceBadge: stars > 0 ? `PulseMCP ${formatCompactCount(stars)}★` : 'PulseMCP',
      score: 56 + Math.min(25, Math.log10(stars + 1) * 7),
      catalogIndex: opts.catalogIndex,
    });
    if (item) {
      if (stars > 0) item.signals.stars = stars;
      out.push(item);
    }
  }
  return out;
}

export function parseSkillsShRegistry(payload, opts = {}) {
  const list = Array.isArray(payload?.skills) ? payload.skills : Array.isArray(payload) ? payload : [];
  const out = [];
  for (const skill of list) {
    if (!isPlainObject(skill)) continue;
    const installs = typeof skill.installs === 'number' && Number.isFinite(skill.installs) ? Math.trunc(skill.installs) : 0;
    const sourceRepo = typeof skill.source === 'string' ? parseSafeSkillRepo(skill.source) : null;
    const slug = typeof skill.skillId === 'string' ? skill.skillId : typeof skill.id === 'string' ? skill.id : skill.name;
    const fallback = slug ? `https://skills.sh/${encodeURIComponent(String(slug)).replace(/%2F/gi, '/')}` : 'https://skills.sh';
    const item = buildRegistryCandidate({
      idPrefix: 'skillsh',
      rawId: slug,
      name: skill.name || slug,
      category: 'skills',
      repoUrl: sourceRepo ? sourceRepo.url : skill.url || '',
      fallbackUrl: fallback,
      summary: skill.description || `skills.sh agent skill ${skill.name || slug || ''}.`,
      sourceName: 'skills.sh',
      sourceBadge: installs > 0 ? `skills.sh ${formatCompactCount(installs)}` : 'skills.sh',
      score: 62 + Math.min(30, Math.log10(installs + 1) * 8),
      catalogIndex: opts.catalogIndex,
    });
    if (item) {
      if (installs > 0) item.signals.installs = installs;
      out.push(item);
    }
  }
  return out;
}

export function parseClaudePluginMarketplace(payload, opts = {}) {
  const list = Array.isArray(payload?.plugins) ? payload.plugins : Array.isArray(payload) ? payload : [];
  const out = [];
  for (const plugin of list) {
    if (!isPlainObject(plugin)) continue;
    const srcRepo =
      (isPlainObject(plugin.source) && typeof plugin.source.repo === 'string' && parseSafeSkillRepo(plugin.source.repo)) ||
      null;
    const srcPath =
      typeof plugin.source === 'string'
        ? plugin.source.trim()
        : isPlainObject(plugin.source) && typeof plugin.source.path === 'string'
          ? plugin.source.path.trim()
          : isPlainObject(plugin.source) && typeof plugin.source.url === 'string'
            ? plugin.source.url.trim()
            : '';
    const repoUrl = srcRepo ? srcRepo.url : typeof plugin.homepage === 'string' ? plugin.homepage : '';
    const pluginName = sanitizeFeedText(String(plugin.name || ''), 64);
    if (!pluginName) continue;
    const pluginKey = `${pluginName}::${srcPath || srcRepo?.slug || repoUrl || 'marketplace'}`;
    const item = buildRegistryCandidate({
      idPrefix: 'cplug',
      rawId: pluginName,
      explicitId: makeHashedItemId('cplug', pluginKey, pluginName),
      name: pluginName,
      category: 'skills',
      repoUrl,
      fallbackUrl: 'https://github.com/anthropics/claude-plugins-official',
      summary: plugin.description || `Claude plugin marketplace entry ${pluginName}.`,
      sourceName: 'claude-plugins',
      sourceBadge: 'Claude Plugin',
      score: 64,
      extraSignals: { pluginKey: sanitizeFeedText(pluginKey, 64) },
      catalogIndex: opts.catalogIndex,
    });
    if (item) out.push(item);
  }
  return out;
}

export function mergeAndRankRegistryItems(items, limit = DEFAULT_LIMIT) {
  const groups = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || !item.id) continue;
    const pluginKey = typeof item.signals?.pluginKey === 'string' ? item.signals.pluginKey : '';
    const gh = parseGitHubRepoUrl(item.url);
    const key = pluginKey
      ? `cplug:${pluginKey.toLowerCase()}`
      : gh
        ? `gh:${gh.slug.toLowerCase()}`
        : `url:${normalizeUrlKey(item.url) || item.id}`;
    const regName = String(item.signals?.registry || 'registry');
    const itemScore = Number(item.signals?.score || 0);
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        bestItem: item,
        baseScore: itemScore,
        baseBadge: item.sourceBadge,
        registries: new Set([regName]),
      });
      continue;
    }
    existing.registries.add(regName);
    if (itemScore > existing.baseScore) {
      existing.bestItem = item;
      existing.baseScore = itemScore;
      existing.baseBadge = item.sourceBadge;
    }
  }

  const merged = [];
  for (const group of groups.values()) {
    const regList = [...group.registries];
    const sourcesCount = regList.length;
    const bonus = (sourcesCount - 1) * 12;
    const finalScore = Number((group.baseScore + bonus).toFixed(3));
    const badge =
      sourcesCount > 1
        ? sanitizeFeedText(`${group.baseBadge} (+${sourcesCount - 1})`, 40)
        : group.baseBadge;
    merged.push({
      ...group.bestItem,
      signals: {
        ...group.bestItem.signals,
        sourcesCount,
        registries: regList.slice(0, 6).join(','),
        score: finalScore,
      },
      sourceBadge: badge,
    });
  }

  return merged
    .sort((a, b) => Number(b.signals?.score || 0) - Number(a.signals?.score || 0) || a.id.localeCompare(b.id))
    .slice(0, limit);
}

function isValidRegistryPayloadShape(sourceName, data) {
  if (Array.isArray(data)) return true;
  if (!isPlainObject(data)) return false;
  switch (sourceName) {
    case 'mcp-registry':
    case 'smithery':
    case 'pulsemcp':
      return Array.isArray(data.servers);
    case 'glama':
      return Array.isArray(data.servers) || Array.isArray(data.data);
    case 'skills.sh':
      return Array.isArray(data.skills);
    case 'claude-plugins':
      return Array.isArray(data.plugins);
    default:
      return false;
  }
}

export async function collectMcpSkillsRegistriesFeed(ctx = {}) {
  const nowMs = typeof ctx.nowMs === 'number' ? ctx.nowMs : Date.now();
  const fetchJson = ctx.fetchJson;
  const catalogIndex = ctx.catalogIndex || buildVettedCatalogIndex(ctx.registry);
  if (typeof fetchJson !== 'function') {
    return { ok: false, feedId: 'mcp-skills-registries', items: [], error: 'No fetchJson provided' };
  }

  const sources = [
    ['mcp-registry', 'https://registry.modelcontextprotocol.io/v0/servers?limit=30', parseOfficialMcpRegistry],
    ['smithery', 'https://registry.smithery.ai/servers?pageSize=25', parseSmitheryRegistry],
    ['glama', 'https://glama.ai/api/mcp/v1/servers?first=25', parseGlamaRegistry],
    ['pulsemcp', 'https://api.pulsemcp.com/v0beta/servers?count_per_page=25', parsePulseMcpRegistry],
    ['skills.sh', 'https://skills.sh/api/skills', parseSkillsShRegistry],
    [
      'claude-plugins',
      'https://raw.githubusercontent.com/anthropics/claude-plugins-official/main/.claude-plugin/marketplace.json',
      parseClaudePluginMarketplace,
    ],
  ];

  const settled = await Promise.allSettled(
    sources.map(async ([name, url, parser]) => {
      const res = await fetchJson(url);
      if (!res?.ok) throw new Error(res?.error || `${name} failed`);
      if (!isValidRegistryPayloadShape(name, res.data)) {
        throw new Error(`${name} returned unexpected payload shape`);
      }
      return parser(res.data, { catalogIndex });
    }),
  );

  const merged = [];
  const warnings = [];
  let succeeded = 0;

  for (let i = 0; i < settled.length; i++) {
    const [name] = sources[i];
    const r = settled[i];
    if (r.status === 'fulfilled') {
      succeeded++;
      merged.push(...r.value);
    } else {
      warnings.push(`${name}: ${r.reason?.message || r.reason}`);
    }
  }

  if (succeeded === 0) {
    return { ok: false, feedId: 'mcp-skills-registries', items: [], error: warnings.join('; ') };
  }

  return {
    ok: true,
    feedId: 'mcp-skills-registries',
    updatedAt: ctx.updatedAt || toIsoUtc(nowMs),
    items: mergeAndRankRegistryItems(merged, ctx.limit || DEFAULT_LIMIT),
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 5. lobsters
// ---------------------------------------------------------------------------

export function parseAndScoreLobstersStories(stories, opts = {}) {
  if (!Array.isArray(stories)) return [];
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : DEFAULT_LIMIT;
  const catalogIndex = opts.catalogIndex || null;
  const deduped = new Map();

  for (const story of stories) {
    if (!isPlainObject(story)) continue;
    const shortId = sanitizeFeedText(String(story.short_id || ''), 32);
    const title = sanitizeFeedText(String(story.title || ''), 140);
    if (!shortId || !title) continue;

    const score = typeof story.score === 'number' && Number.isFinite(story.score) ? Math.max(0, Math.trunc(story.score)) : 0;
    const commentCount =
      typeof story.comment_count === 'number' && Number.isFinite(story.comment_count)
        ? Math.max(0, Math.trunc(story.comment_count))
        : 0;
    if (score < 2) continue;

    const createdMs = parseTimestampMs(story.created_at) ?? nowMs;
    const ageHours = Math.max(1, (nowMs - createdMs) / 3600000);
    const velocity = Number(((score + commentCount * 1.5) / Math.pow(ageHours + 2, 1.1)).toFixed(4));

    const commentsUrl = sanitizeFeedUrl(story.comments_url) || `https://lobste.rs/s/${encodeURIComponent(shortId)}`;
    const url = sanitizeFeedUrl(story.url) || commentsUrl;
    const tags = Array.isArray(story.tags)
      ? story.tags.map((t) => sanitizeFeedText(String(t || ''), 24)).filter(Boolean).slice(0, 5)
      : [];

    const item = normalizeFeedItem({
      id: makeItemId('lobsters', shortId),
      name: title,
      category: inferFeedCategory(`${title} ${tags.join(' ')}`, 'utilities'),
      url,
      summary: sanitizeFeedText(
        `${title}${tags.length ? ` [${tags.join(', ')}]` : ''} (${score} points, ${commentCount} comments on Lobste.rs).`,
        220,
      ),
      signals: {
        scorePoints: score,
        comments: commentCount,
        velocity,
        tags: tags.join(','),
        commentsUrl,
      },
      vettedCatalogId: matchVettedCatalogId(catalogIndex, { url }),
      sourceBadge: `Lobsters ${score}pts`,
    });
    if (!item) continue;

    const prev = deduped.get(item.id);
    if (!prev || Number(item.signals.velocity) > Number(prev.signals.velocity)) {
      deduped.set(item.id, item);
    }
  }

  return [...deduped.values()]
    .sort((a, b) => Number(b.signals.velocity) - Number(a.signals.velocity) || Number(b.signals.scorePoints) - Number(a.signals.scorePoints))
    .slice(0, limit);
}

export async function collectLobstersFeed(ctx = {}) {
  const nowMs = typeof ctx.nowMs === 'number' ? ctx.nowMs : Date.now();
  const fetchJson = ctx.fetchJson;
  const catalogIndex = ctx.catalogIndex || buildVettedCatalogIndex(ctx.registry);
  if (typeof fetchJson !== 'function') {
    return { ok: false, feedId: 'lobsters', items: [], error: 'No fetchJson provided' };
  }

  const feeds = ['https://lobste.rs/t/ai.json', 'https://lobste.rs/t/cli.json'];
  const settled = await Promise.allSettled(feeds.map((url) => fetchJson(url)));
  const stories = [];
  const warnings = [];
  let succeeded = 0;

  for (let i = 0; i < settled.length; i++) {
    const r = settled[i];
    if (r.status === 'fulfilled' && r.value?.ok && Array.isArray(r.value.data)) {
      succeeded++;
      stories.push(...r.value.data);
    } else {
      const reason = r.status === 'rejected' ? r.reason?.message : r.value?.error || 'invalid response';
      warnings.push(`${feeds[i]}: ${reason}`);
    }
  }

  if (succeeded === 0) {
    return { ok: false, feedId: 'lobsters', items: [], error: warnings.join('; ') };
  }

  return {
    ok: true,
    feedId: 'lobsters',
    updatedAt: ctx.updatedAt || toIsoUtc(nowMs),
    items: parseAndScoreLobstersStories(stories, { nowMs, catalogIndex, limit: ctx.limit || DEFAULT_LIMIT }),
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 6. trusted-orgs
// ---------------------------------------------------------------------------

export function parseAndScoreTrustedOrgActivity(repos, opts = {}) {
  if (!Array.isArray(repos)) return [];
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : DEFAULT_LIMIT;
  const catalogIndex = opts.catalogIndex || null;
  const allowedOrgs = new Set(TRUSTED_ORGS.map((o) => o.toLowerCase()));
  const deduped = new Map();

  for (const repo of repos) {
    if (!isPlainObject(repo)) continue;
    if (repo.fork === true || repo.archived === true || repo.disabled === true || repo.private === true) continue;
    const parsed = parseSafeSkillRepo(repo.full_name || repo.githubRepo);
    if (!parsed || parsed.skill) continue;
    const orgLower = parsed.owner.toLowerCase();
    if (!allowedOrgs.has(orgLower)) continue;

    const pushedMs = parseTimestampMs(repo.pushed_at ?? repo.pushedAt);
    const createdMs = parseTimestampMs(repo.created_at ?? repo.createdAt);
    const releaseMs = parseTimestampMs(repo.latestReleasePublishedAt);
    const latestTag = sanitizeFeedText(String(repo.latestReleaseTag || ''), 32);
    const stars = typeof repo.stargazers_count === 'number' ? repo.stargazers_count : repo.stars || 0;
    if (pushedMs === null) continue;

    const pushedAgeDays = Math.max(0, Math.round((nowMs - pushedMs) / 86400000));
    const createdAgeDays = createdMs !== null ? Math.max(0, Math.round((nowMs - createdMs) / 86400000)) : 365;
    const releaseAgeDays = releaseMs !== null ? Math.max(0, Math.round((nowMs - releaseMs) / 86400000)) : null;

    if (pushedAgeDays > 60 && (releaseAgeDays === null || releaseAgeDays > 60)) continue;

    const isNewRepo = createdMs !== null && createdAgeDays <= 90;
    const hasRecentRelease = releaseAgeDays !== null && releaseAgeDays <= 30 && Boolean(latestTag);
    const score = Number(
      (
        (isNewRepo ? 40 : 0) +
        (hasRecentRelease ? 35 : 0) +
        Math.max(0, 30 - pushedAgeDays) +
        Math.log10(Math.max(0, stars) + 1) * 10
      ).toFixed(3),
    );

    const url = resolveCatalogItemUrl(repo.html_url, parsed.url);
    if (!url) continue;

    const item = normalizeFeedItem({
      id: makeHashedItemId('org', parsed.slug, parsed.slug),
      name: sanitizeFeedText(String(repo.name || parsed.repo), 80) || parsed.repo,
      category: inferFeedCategory(`${parsed.repo} ${repo.description || ''}`, 'utilities'),
      url,
      summary: sanitizeFeedText(
        `${repo.description || parsed.slug}${hasRecentRelease ? ` (release ${latestTag})` : ''}`,
        220,
      ),
      signals: {
        org: parsed.owner,
        stars: Math.trunc(Math.max(0, stars)),
        pushedAgeDays,
        isNewRepo,
        ...(latestTag ? { latestTag } : {}),
        score,
      },
      vettedCatalogId: matchVettedCatalogId(catalogIndex, { githubRepo: parsed.slug, url }),
      sourceBadge: hasRecentRelease ? `${parsed.owner} ${latestTag}`.slice(0, 40) : `Org: ${parsed.owner}`,
    });
    if (!item) continue;

    const key = parsed.slug.toLowerCase();
    const prev = deduped.get(key);
    if (!prev || Number(item.signals.score) > Number(prev.signals.score)) {
      deduped.set(key, item);
    }
  }

  return [...deduped.values()]
    .sort((a, b) => Number(b.signals.score) - Number(a.signals.score) || a.id.localeCompare(b.id))
    .slice(0, limit);
}

export async function collectTrustedOrgsFeed(ctx = {}) {
  const nowMs = typeof ctx.nowMs === 'number' ? ctx.nowMs : Date.now();
  const fetchJson = ctx.fetchJson;
  const token = typeof ctx.token === 'string' ? ctx.token : '';
  const catalogIndex = ctx.catalogIndex || buildVettedCatalogIndex(ctx.registry);
  if (typeof fetchJson !== 'function') {
    return { ok: false, feedId: 'trusted-orgs', items: [], error: 'No fetchJson provided' };
  }

  const orgs = Array.isArray(ctx.trustedOrgs) ? ctx.trustedOrgs : TRUSTED_ORGS;
  const settled = await Promise.allSettled(
    orgs.map(async (org) => {
      const url = `https://api.github.com/orgs/${encodeURIComponent(org)}/repos?type=public&sort=pushed&per_page=15`;
      const res = await fetchJson(url, { token });
      if (!res?.ok || !Array.isArray(res.data)) throw new Error(res?.error || `org ${org} lookup failed`);
      const enriched = [];
      for (const repo of res.data.slice(0, 8)) {
        if (!isPlainObject(repo) || repo.fork || repo.archived || repo.disabled) continue;
        const parsed = parseSafeSkillRepo(repo.full_name);
        if (!parsed) continue;
        const relRes = await fetchJson(
          `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}/releases/latest`,
          { token },
        );
        enriched.push({
          ...repo,
          latestReleaseTag: relRes?.ok ? relRes.data?.tag_name : undefined,
          latestReleasePublishedAt: relRes?.ok ? relRes.data?.published_at : undefined,
        });
      }
      return enriched;
    }),
  );

  const allRepos = [];
  const warnings = [];
  let succeeded = 0;
  for (let i = 0; i < settled.length; i++) {
    const r = settled[i];
    if (r.status === 'fulfilled') {
      succeeded++;
      allRepos.push(...r.value);
    } else {
      warnings.push(`${orgs[i]}: ${r.reason?.message || r.reason}`);
    }
  }

  if (succeeded === 0) {
    return { ok: false, feedId: 'trusted-orgs', items: [], error: warnings.join('; ') };
  }

  return {
    ok: true,
    feedId: 'trusted-orgs',
    updatedAt: ctx.updatedAt || toIsoUtc(nowMs),
    items: parseAndScoreTrustedOrgActivity(allRepos, { nowMs, catalogIndex, limit: ctx.limit || DEFAULT_LIMIT }),
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Orchestrator & PR summary
// ---------------------------------------------------------------------------

const FEED_COLLECTORS = Object.freeze({
  'github-breakouts': collectGithubBreakoutsFeed,
  hackernews: collectHackerNewsFeed,
  'npm-brew-movers': collectNpmBrewMoversFeed,
  'mcp-skills-registries': collectMcpSkillsRegistriesFeed,
  lobsters: collectLobstersFeed,
  'trusted-orgs': collectTrustedOrgsFeed,
});

export async function aggregateAllFeeds(ctx = {}) {
  const requested = Array.isArray(ctx.feedIds) && ctx.feedIds.length > 0 ? ctx.feedIds : [...BUILTIN_FEED_IDS];
  const nowMs = typeof ctx.nowMs === 'number' ? ctx.nowMs : Date.now();
  const updatedAt = ctx.updatedAt || toIsoUtc(nowMs);
  const catalogIndex = ctx.catalogIndex || buildVettedCatalogIndex(ctx.registry);
  const sharedCtx = { ...ctx, nowMs, updatedAt, catalogIndex };

  const settled = await Promise.allSettled(
    requested.map(async (feedId) => {
      const collector = Object.hasOwn(FEED_COLLECTORS, feedId) ? FEED_COLLECTORS[feedId] : null;
      if (!collector) {
        return { feedId, ok: false, error: `Unknown feedId "${feedId}"`, warnings: [] };
      }
      const res = await collector(sharedCtx);
      if (!res?.ok) {
        return { feedId, ok: false, error: res?.error || 'Collector failed', warnings: res?.warnings || [] };
      }
      const payload = {
        schemaVersion: FEED_SCHEMA_VERSION,
        feedId,
        updatedAt: res.updatedAt || updatedAt,
        items: Array.isArray(res.items) ? res.items.slice(0, MAX_FEED_ITEMS) : [],
      };
      const serialized = serializeValidatedFeed(payload, { requireBuiltinFeedId: true });
      if (!serialized.ok || !serialized.json || !serialized.value) {
        return {
          feedId,
          ok: false,
          error: serialized.errors.join('; ') || 'Feed failed validation',
          warnings: res.warnings || [],
        };
      }
      return {
        feedId,
        ok: true,
        doc: serialized.value,
        json: serialized.json,
        warnings: res.warnings || [],
      };
    }),
  );

  const results = [];
  const warnings = [];
  let succeededCount = 0;
  let failedCount = 0;

  for (let i = 0; i < settled.length; i++) {
    const feedId = requested[i];
    const r = settled[i];
    const entry =
      r.status === 'fulfilled'
        ? r.value
        : { feedId, ok: false, error: r.reason?.message || String(r.reason), warnings: [] };
    results.push(entry);
    if (entry.ok) succeededCount++;
    else failedCount++;
    for (const w of entry.warnings || []) warnings.push(`[${feedId}] ${w}`);
    if (!entry.ok && entry.error) warnings.push(`[${feedId}] ${entry.error}`);
  }

  return { results, succeededCount, failedCount, warnings };
}

export function formatFeedsSummaryMarkdown(results) {
  const rows = Array.isArray(results) ? results : [];
  if (rows.length === 0) return '';
  const lines = [
    '### Discovery Feeds Refresh',
    '',
    '| Feed | Status | Items | Top Signal |',
    '| --- | --- | ---: | --- |',
  ];
  for (const r of rows) {
    if (!r || typeof r.feedId !== 'string') continue;
    const feedId = sanitizeFeedText(r.feedId, 48).replace(/[\\|<>[\]()!`*_~@]/g, '');
    const status = r.ok ? 'updated' : 'preserved (failed)';
    const count = r.ok && Array.isArray(r.doc?.items) ? String(r.doc.items.length) : '—';
    const top = r.ok && r.doc?.items?.[0]
      ? sanitizeFeedText(`${r.doc.items[0].name} (${r.doc.items[0].sourceBadge})`, 64).replace(/[\\|<>[\]()!`*_~@]/g, '')
      : sanitizeFeedText(r.error || '—', 64).replace(/[\\|<>[\]()!`*_~@]/g, '');
    lines.push(`| ${feedId} | ${status} | ${count} | ${top} |`);
  }
  return `${lines.join('\n')}\n`;
}

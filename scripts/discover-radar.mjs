#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFileAtomic } from '../src/fs-safe.js';
import { validateRegistryPayload, parseSafeSkillRepo, MAX_REGISTRY_BYTES } from '../src/registry.js';
import { alignCatalogCandidates, TYPESAFE_API_KEY_ENV } from './lib/jev-entity-align.mjs';
import {
  BUILTIN_FEED_IDS,
  MAX_FEED_BYTES,
  scanTextForSecretsOrInjection,
  validateFeedPayload,
} from '../src/feed-schema.js';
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
  rankNpmBrewMovers,
} from './lib/discover-feeds.mjs';

export {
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
  rankNpmBrewMovers,
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const REGISTRY_PATH = path.join(REPO_ROOT, 'catalog', 'registry.json');
const HISTORY_PATH = path.join(REPO_ROOT, 'catalog', 'history.json');

const REGISTRY_CATEGORIES = ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses'];
const ALLOWED_API_HOSTS = new Set(['api.github.com', 'registry.modelcontextprotocol.io', ...ALLOWED_COLLECTOR_HOSTS]);
const FETCH_TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;
const MAX_RESPONSE_BYTES = MAX_REGISTRY_BYTES; // 512 KiB
const MAX_FILE_BYTES = MAX_REGISTRY_BYTES; // 512 KiB
const STALE_PUSH_DAYS = 365;
const DISCOVERY_PUSH_WINDOW_DAYS = 30;
const MAX_URL_LENGTH = 2048;

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,48}$/i;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const AWESOME_REPO_RE = /^awesome[-_]/i;
const ANSI_OSC_RE_G = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CTRL_CHAR_RE_G = /[\x00-\x1f\x7f]/g;
const C1_CTRL_RE_G = /[\x80-\x9f]/g;
const WHITESPACE_RUN_RE_G = /\s+/g;

const CATEGORY_ID_PREFIX = Object.freeze({
  apps: 'app',
  utilities: 'util',
  mcps: 'mcp',
  skills: 'skill',
  lsps: 'lsp',
  harnesses: 'harness',
});

const GITHUB_DISCOVERY_TOPICS = Object.freeze([
  { topic: 'mcp-server', category: 'mcps' },
  { topic: 'agent-skills', category: 'skills' },
  { topic: 'coding-agent', category: 'harnesses' },
  { topic: 'language-server', category: 'lsps' },
]);

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function isSafeEntryId(val) {
  return (
    typeof val === 'string' &&
    SAFE_ID_RE.test(val) &&
    val !== '__proto__' &&
    val !== 'constructor' &&
    val !== 'prototype'
  );
}

/**
 * Strip ANSI escape sequences, control characters, and newlines; normalize whitespace; cap length.
 */
export function sanitizeText(val, maxLen = 220) {
  if (typeof val !== 'string') return '';
  const limit = Number.isInteger(maxLen) && maxLen > 0 ? maxLen : 220;
  const cleaned = val
    .replace(ANSI_OSC_RE_G, '')
    .replace(ANSI_CSI_RE_G, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CTRL_CHAR_RE_G, '')
    .replace(C1_CTRL_RE_G, '')
    .replace(WHITESPACE_RUN_RE_G, ' ')
    .trim();
  if (cleaned.length <= limit) return cleaned;
  return cleaned.slice(0, limit).trimEnd();
}

function escapeMarkdownText(val, maxLen = 220) {
  const clean = sanitizeText(val, maxLen);
  return clean
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([[\]()!`*_~])/g, '\\$1')
    .replace(/@/g, '&#64;');
}

function formatStarCount(n) {
  const safe = typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function parseIsoDateUtcMs(dateStr) {
  if (typeof dateStr !== 'string' || !SAFE_DATE_RE.test(dateStr)) return null;
  const year = Number.parseInt(dateStr.slice(0, 4), 10);
  const month = Number.parseInt(dateStr.slice(5, 7), 10);
  const day = Number.parseInt(dateStr.slice(8, 10), 10);
  const ms = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return ms;
}

function normalizeIsoDate(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (SAFE_DATE_RE.test(trimmed)) {
    return parseIsoDateUtcMs(trimmed) !== null ? trimmed : null;
  }
  if (trimmed.length >= 10 && SAFE_DATE_RE.test(trimmed.slice(0, 10))) {
    const ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) return null;
    const prefix = trimmed.slice(0, 10);
    return parseIsoDateUtcMs(prefix) !== null ? prefix : null;
  }
  return null;
}

function safeHttpsUrl(val) {
  if (typeof val !== 'string' || CTRL_CHAR_RE.test(val)) return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    if (!u.hostname) return null;
    const href = u.toString();
    if (!href || href.length > MAX_URL_LENGTH || CTRL_CHAR_RE.test(href)) return null;
    return href;
  } catch {
    return null;
  }
}

function parseGitHubRepoFromUrl(rawUrl) {
  const safe = safeHttpsUrl(rawUrl);
  if (!safe) return null;
  try {
    const u = new URL(safe);
    if (u.hostname.toLowerCase() !== 'github.com') return null;
    const segments = u.pathname.split('/').filter(Boolean);
    if (segments.length !== 2) return null;
    return parseSafeSkillRepo(`${segments[0]}/${segments[1]}`);
  } catch {
    return null;
  }
}

function extractEntryGitHubRepo(entry) {
  if (!isPlainObject(entry)) return null;
  if (typeof entry.githubRepo === 'string' && entry.githubRepo.trim()) {
    return parseSafeSkillRepo(entry.githubRepo);
  }
  if (typeof entry.skillRepo === 'string' && entry.skillRepo.trim()) {
    return parseSafeSkillRepo(entry.skillRepo);
  }
  if (typeof entry.homepage === 'string' && entry.homepage.trim()) {
    return parseGitHubRepoFromUrl(entry.homepage);
  }
  return null;
}

function resolveCandidateRepo(raw) {
  if (!isPlainObject(raw)) return null;
  if (raw.githubRepo !== undefined && raw.githubRepo !== null) {
    return parseSafeSkillRepo(raw.githubRepo);
  }
  if (raw.full_name !== undefined && raw.full_name !== null) {
    return parseSafeSkillRepo(raw.full_name);
  }
  if (raw.repo !== undefined && raw.repo !== null) {
    return parseSafeSkillRepo(raw.repo);
  }
  if (isPlainObject(raw.repository) && typeof raw.repository.url === 'string') {
    return parseGitHubRepoFromUrl(raw.repository.url);
  }
  if (typeof raw.html_url === 'string') {
    return parseGitHubRepoFromUrl(raw.html_url);
  }
  if (typeof raw.homepage === 'string') {
    return parseGitHubRepoFromUrl(raw.homepage);
  }
  return null;
}

function normalizeCandidateCategory(rawCategory) {
  const clean = sanitizeText(String(rawCategory || ''), 32).toLowerCase();
  if (!clean) return 'utilities';
  if (REGISTRY_CATEGORIES.includes(clean)) return clean;
  if (clean === 'mcp' || clean === 'mcp-server') return 'mcps';
  if (clean === 'skill' || clean === 'agent-skills') return 'skills';
  if (clean === 'lsp' || clean === 'language-server') return 'lsps';
  if (clean === 'harness' || clean === 'coding-agent') return 'harnesses';
  if (clean === 'utility') return 'utilities';
  if (clean === 'app') return 'apps';
  return clean;
}

function buildCandidateId(rawId, category, parsedRepo) {
  if (typeof rawId === 'string') {
    const trimmed = rawId.trim();
    if (isSafeEntryId(trimmed)) return trimmed;
  }
  const prefix = CATEGORY_ID_PREFIX[category] || 'cand';
  const repoSlug = parsedRepo.repo
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const base = repoSlug || parsedRepo.owner.toLowerCase().replace(/[^a-z0-9._-]+/g, '-') || 'item';
  const candidateId = `${prefix}-${base}`.slice(0, 48).replace(/[-._]+$/, '');
  return isSafeEntryId(candidateId) ? candidateId : `${prefix}-candidate`;
}

/**
 * Normalize history, record/replace snapshot for `snapshotDate`, keep at most `maxSnapshots`
 * most recent snapshots chronologically, and compute 7d (5–14d) & 30d (21–45d) star deltas.
 * When `observedIds` is provided (Set<string>), only observed IDs are recorded in today's snapshot
 * and have deltas computed (unobserved IDs get null deltas).
 * Pure and deterministic: never mutates caller arguments.
 */
export function updateCatalogHistory(history, registry, snapshotDate, maxSnapshots = 8, observedIds = null) {
  const effectiveDate = normalizeIsoDate(snapshotDate) || new Date().toISOString().slice(0, 10);
  const effectiveMs = parseIsoDateUtcMs(effectiveDate);
  const limit = Number.isInteger(maxSnapshots) && maxSnapshots > 0 ? maxSnapshots : 8;
  const observedSet =
    observedIds === null || observedIds === undefined
      ? null
      : observedIds instanceof Set
        ? observedIds
        : new Set(observedIds);

  const snapshotsByDate = new Map();
  if (isPlainObject(history) && Array.isArray(history.snapshots)) {
    for (const snap of history.snapshots) {
      if (!isPlainObject(snap)) continue;
      const date = normalizeIsoDate(snap.date);
      if (!date || !isPlainObject(snap.stars)) continue;
      const starMap = new Map();
      for (const [id, count] of Object.entries(snap.stars)) {
        if (!isSafeEntryId(id)) continue;
        if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
          starMap.set(id, Math.trunc(count));
        }
      }
      snapshotsByDate.set(date, starMap);
    }
  }

  const currentEntries = [];
  const currentStarMap = new Map();
  if (isPlainObject(registry)) {
    for (const cat of REGISTRY_CATEGORIES) {
      const list = Array.isArray(registry[cat]) ? registry[cat] : [];
      for (const entry of list) {
        if (!isPlainObject(entry) || !isSafeEntryId(entry.id)) continue;
        const isObserved = observedSet === null || observedSet.has(entry.id);
        const stars =
          typeof entry.stars === 'number' && Number.isFinite(entry.stars) && entry.stars >= 0
            ? Math.trunc(entry.stars)
            : null;
        currentEntries.push({ id: entry.id, stars, isObserved });
        if (isObserved && stars !== null) {
          currentStarMap.set(entry.id, stars);
        }
      }
    }
  }

  snapshotsByDate.set(effectiveDate, currentStarMap);

  const sortedDates = [...snapshotsByDate.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const keptDates = sortedDates.length > limit ? sortedDates.slice(sortedDates.length - limit) : sortedDates;

  const normalizedSnapshots = keptDates.map((date) => {
    const starMap = snapshotsByDate.get(date);
    const sortedIds = [...starMap.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const starsObj = {};
    for (const id of sortedIds) {
      starsObj[id] = starMap.get(id);
    }
    return { date, stars: starsObj };
  });

  const nextHistory = {
    schemaVersion: 1,
    snapshots: normalizedSnapshots,
  };

  const snapsWithAge = normalizedSnapshots.map((snap) => ({
    snap,
    ageDays: Math.round((effectiveMs - parseIsoDateUtcMs(snap.date)) / 86400000),
  }));
  const window7d = snapsWithAge
    .filter((s) => s.ageDays >= 5 && s.ageDays <= 14)
    .sort((a, b) => Math.abs(a.ageDays - 7) - Math.abs(b.ageDays - 7) || a.ageDays - b.ageDays);
  const window30d = snapsWithAge
    .filter((s) => s.ageDays >= 21 && s.ageDays <= 45)
    .sort((a, b) => Math.abs(a.ageDays - 30) - Math.abs(b.ageDays - 30) || a.ageDays - b.ageDays);

  const deltas = new Map();
  for (const { id, stars, isObserved } of currentEntries) {
    if (!isObserved || stars === null) {
      deltas.set(id, { starDelta7d: null, starDelta30d: null });
      continue;
    }
    let starDelta7d = null;
    for (const { snap } of window7d) {
      if (Object.hasOwn(snap.stars, id)) {
        starDelta7d = stars - snap.stars[id];
        break;
      }
    }
    let starDelta30d = null;
    for (const { snap } of window30d) {
      if (Object.hasOwn(snap.stars, id)) {
        starDelta30d = stars - snap.stars[id];
        break;
      }
    }
    deltas.set(id, { starDelta7d, starDelta30d });
  }

  return { history: nextHistory, deltas };
}

/**
 * Deduplicate, filter, score, and sanitize discovery candidates.
 * Pure and deterministic: never mutates caller arguments.
 */
export function scoreAndFilterCandidates(rawCandidates, existingReposSet, opts = {}) {
  if (!Array.isArray(rawCandidates)) return [];

  const minStars =
    typeof opts.minStars === 'number' && Number.isFinite(opts.minStars) && opts.minStars >= 0
      ? opts.minStars
      : 150;
  const limit =
    Number.isInteger(opts.limit) && opts.limit > 0
      ? opts.limit
      : 15;

  let nowMs = Date.now();
  if (typeof opts.now === 'number' && Number.isFinite(opts.now)) {
    nowMs = opts.now;
  } else if (typeof opts.now === 'string') {
    const parsedDateMs = parseIsoDateUtcMs(opts.now) ?? Date.parse(opts.now);
    if (Number.isFinite(parsedDateMs)) nowMs = parsedDateMs;
  }

  const normalizedExisting = new Set();
  if (existingReposSet && typeof existingReposSet[Symbol.iterator] === 'function') {
    for (const item of existingReposSet) {
      if (typeof item !== 'string') continue;
      const parsed = parseSafeSkillRepo(item) || parseGitHubRepoFromUrl(item);
      if (parsed) {
        normalizedExisting.add(parsed.slug.toLowerCase());
      } else {
        const trimmed = item.trim().toLowerCase();
        if (trimmed) normalizedExisting.add(trimmed);
      }
    }
  }

  const deduped = new Map();

  for (const raw of rawCandidates) {
    if (!isPlainObject(raw)) continue;
    if (raw.fork === true || raw.archived === true || raw.disabled === true) continue;

    // Reject explicit non-HTTPS URLs anywhere on the candidate
    if (typeof raw.html_url === 'string' && raw.html_url.trim() && !safeHttpsUrl(raw.html_url)) continue;
    if (typeof raw.url === 'string' && raw.url.trim() && !safeHttpsUrl(raw.url)) continue;

    let homepage = null;
    if (typeof raw.homepage === 'string' && raw.homepage.trim()) {
      homepage = safeHttpsUrl(raw.homepage);
      if (!homepage) continue;
    }

    const parsedRepo = resolveCandidateRepo(raw);
    if (!parsedRepo) continue;

    const repoKey = parsedRepo.slug.toLowerCase();
    if (normalizedExisting.has(repoKey)) continue;

    const category = normalizeCandidateCategory(raw.category);
    if (category !== 'skills' && AWESOME_REPO_RE.test(parsedRepo.repo)) continue;

    const rawStars = raw.stars !== undefined ? raw.stars : raw.stargazers_count;
    if (typeof rawStars !== 'number' || !Number.isFinite(rawStars) || rawStars < minStars) continue;
    const stars = Math.trunc(rawStars);

    const pushedAt = normalizeIsoDate(raw.pushedAt ?? raw.pushed_at ?? raw.updatedAt ?? raw.updated_at);
    const createdAt = normalizeIsoDate(raw.createdAt ?? raw.created_at);
    const source = sanitizeText(String(raw.source || 'github-search'), 48) || 'github-search';

    // Momentum + star score
    const starScore = Math.log10(stars + 1) * 40;
    let recencyBonus = 0;
    if (pushedAt) {
      const pushedMs = parseIsoDateUtcMs(pushedAt);
      if (pushedMs !== null) {
        const ageDays = Math.max(0, Math.round((nowMs - pushedMs) / 86400000));
        if (ageDays <= 7) recencyBonus = 25;
        else if (ageDays <= 14) recencyBonus = 18;
        else if (ageDays <= 30) recencyBonus = 10;
        else if (ageDays <= 90) recencyBonus = 4;
      }
    }

    let velocityBonus = 0;
    if (typeof raw.starDelta7d === 'number' && Number.isFinite(raw.starDelta7d) && raw.starDelta7d > 0) {
      velocityBonus = Math.min(30, Math.log10(raw.starDelta7d + 1) * 12);
    } else if (createdAt) {
      const createdMs = parseIsoDateUtcMs(createdAt);
      if (createdMs !== null) {
        const createdAgeDays = Math.round((nowMs - createdMs) / 86400000);
        if (createdAgeDays >= 0 && createdAgeDays <= 180) {
          velocityBonus = Math.min(25, (stars / Math.max(createdAgeDays, 7)) * 0.4);
        }
      }
    }

    const sourceBonus = source === 'mcp-registry' ? 5 : 0;
    const score = starScore + recencyBonus + velocityBonus + sourceBonus;

    const candidate = {
      id: buildCandidateId(raw.id, category, parsedRepo),
      name: sanitizeText(String(raw.name || parsedRepo.repo), 64) || parsedRepo.repo,
      category,
      githubRepo: parsedRepo.slug,
      homepage: homepage || parsedRepo.url,
      stars,
      pushedAt,
      description: sanitizeText(String(raw.description || ''), 220),
      source,
    };

    const existing = deduped.get(repoKey);
    if (!existing || score > existing.score || (score === existing.score && stars > existing.candidate.stars)) {
      deduped.set(repoKey, { score, candidate });
    }
  }

  const ranked = [...deduped.values()].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.candidate.stars !== a.candidate.stars) return b.candidate.stars - a.candidate.stars;
    const aKey = a.candidate.githubRepo.toLowerCase();
    const bKey = b.candidate.githubRepo.toLowerCase();
    return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
  });

  return ranked.slice(0, limit).map((item) => item.candidate);
}

/**
 * Run advisory deterministic + Jev entity alignment on discovered candidates against
 * `catalog/registry.json`. Never mutates caller inputs and never drops candidates or catalog entries.
 */
export async function alignDiscoveredCandidates(candidates, registry, opts = {}) {
  const safeCandidates = Array.isArray(candidates) ? candidates : [];
  const report = await alignCatalogCandidates(safeCandidates, registry, opts);
  const alignedCandidates = safeCandidates.map((cand, idx) => ({
    ...cand,
    alignment: report.results[idx] || null,
  }));
  return { alignedCandidates, report };
}

function formatAlignmentBadge(alignment) {
  if (!isPlainObject(alignment)) return '—';
  const cls = String(alignment.classification || 'borderline');
  const src =
    alignment.source === 'deterministic_fail_open'
      ? `fail-open: ${alignment.jev?.reason || 'unavailable'}`
      : String(alignment.source || 'deterministic');
  const hasMatched = typeof alignment.matchedEntryId === 'string' && Boolean(alignment.matchedEntryId);
  if (cls === 'already_tracked' && hasMatched) {
    return escapeMarkdownText(`${cls} -> ${alignment.matchedEntryId} (${src})`, 96);
  }
  if (cls === 'borderline' && hasMatched) {
    return escapeMarkdownText(`${cls} (near ${alignment.matchedEntryId}; ${src})`, 96);
  }
  return escapeMarkdownText(`${cls} (${src})`, 96);
}

/**
 * Format sanitized, escaped Markdown for a PR review summary.
 * Backwards-compatible when called without `alignmentReport` or candidate `alignment` annotations.
 */
export function formatCandidatesMarkdown(candidates, archivedEntries = [], alignmentReport = null) {
  const safeCandidates = Array.isArray(candidates) ? candidates : [];
  const safeArchived = Array.isArray(archivedEntries) ? archivedEntries : [];
  const hasAlignment =
    isPlainObject(alignmentReport) || safeCandidates.some((c) => isPlainObject(c) && isPlainObject(c.alignment));
  const lines = [];

  lines.push('### New Candidates to Review');
  lines.push('');

  if (safeCandidates.length === 0) {
    lines.push('_No new candidates met the discovery threshold this run._');
  } else {
    if (hasAlignment) {
      lines.push('| Category | Repo | Stars | Updated | Description | Source | Advisory Alignment |');
      lines.push('| --- | --- | ---: | --- | --- | --- | --- |');
    } else {
      lines.push('| Category | Repo | Stars | Updated | Description | Source |');
      lines.push('| --- | --- | ---: | --- | --- | --- |');
    }
    for (let i = 0; i < safeCandidates.length; i++) {
      const c = safeCandidates[i];
      if (!isPlainObject(c)) continue;
      const category = escapeMarkdownText(String(c.category || 'utilities'), 32);
      const parsedRepo = parseSafeSkillRepo(c.githubRepo);
      const repoCell = parsedRepo
        ? `[${escapeMarkdownText(parsedRepo.slug, 96)}](${parsedRepo.url})`
        : escapeMarkdownText(String(c.githubRepo || c.name || 'unknown'), 96);
      const starsCell = formatStarCount(c.stars);
      const updated = normalizeIsoDate(c.pushedAt) || '—';
      const desc = escapeMarkdownText(String(c.description || ''), 140) || '—';
      const source = escapeMarkdownText(String(c.source || 'github-search'), 48) || 'github-search';
      if (hasAlignment) {
        const alignment = isPlainObject(c.alignment)
          ? c.alignment
          : Array.isArray(alignmentReport?.results)
            ? alignmentReport.results[i]
            : null;
        lines.push(
          `| ${category} | ${repoCell} | ${starsCell} | ${updated} | ${desc} | ${source} | ${formatAlignmentBadge(alignment)} |`
        );
      } else {
        lines.push(`| ${category} | ${repoCell} | ${starsCell} | ${updated} | ${desc} | ${source} |`);
      }
    }
    if (isPlainObject(alignmentReport?.totals)) {
      const t = alignmentReport.totals;
      lines.push('');
      lines.push(
        `_Advisory entity alignment (report only; never drops entries): ` +
          `${t.deterministicResolved ?? 0} deterministic, ${t.borderlineSentToJev ?? 0} borderline sent to Jev ` +
          `(${t.jevSucceeded ?? 0} ok, ${t.jevFailedOpen ?? 0} fail-open), ` +
          `tracked=${t.alreadyTracked ?? 0}, new=${t.newCandidate ?? 0}, noise=${t.noise ?? 0}, borderline=${t.borderline ?? 0}._`
      );
    }
  }

  if (safeArchived.length > 0) {
    lines.push('');
    lines.push('### Archived / Stale Catalog Entries');
    lines.push('');
    for (const item of safeArchived) {
      if (!isPlainObject(item)) continue;
      const id = escapeMarkdownText(String(item.id || 'unknown'), 48);
      const name = escapeMarkdownText(String(item.name || item.id || 'unknown'), 64);
      const parsedRepo = parseSafeSkillRepo(item.githubRepo);
      const repoPart = parsedRepo
        ? ` ([${escapeMarkdownText(parsedRepo.slug, 96)}](${parsedRepo.url}))`
        : '';
      const reasons = [];
      if (item.archived === true) reasons.push('archived');
      const pushed = normalizeIsoDate(item.lastPushedAt);
      if (item.stale === true) {
        reasons.push(pushed ? `stale (last push ${pushed})` : 'stale');
      } else if (pushed) {
        reasons.push(`last push ${pushed}`);
      }
      const statusText = reasons.length > 0 ? reasons.join(', ') : 'needs review';
      lines.push(`- **${id}** — ${name}${repoPart}: ${escapeMarkdownText(statusText, 96)}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Bounded single-FD file I/O & atomic writes
// ---------------------------------------------------------------------------

function isInsideDir(targetPath, baseDir) {
  if (!targetPath || !baseDir) return false;
  const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const normBase = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir;
  const rel = path.relative(normBase, normTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function readFileBoundedSync(filePath, maxBytes = MAX_FILE_BYTES, { optional = false } = {}) {
  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    try {
      fd = fs.openSync(filePath, openFlags);
    } catch (err) {
      if (optional && err?.code === 'ENOENT') return null;
      if (err?.code === 'ELOOP') {
        throw new Error(`Refusing to read symlink: ${filePath}`);
      }
      throw err;
    }
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Path is not a regular file: ${filePath}`);
    }
    if (!fs.constants.O_NOFOLLOW) {
      // Windows lacks O_NOFOLLOW; confirm canonical target matches the requested path
      // without opening before checking, rejecting file symlinks safely.
      const resolvedInput = path.resolve(filePath);
      const realInput = fs.realpathSync.native(resolvedInput);
      const samePath =
        process.platform === 'win32'
          ? realInput.toLowerCase() === resolvedInput.toLowerCase()
          : realInput === resolvedInput;
      if (!samePath) {
        throw new Error(`Refusing to read symlink: ${filePath}`);
      }
    }
    if (stat.size > maxBytes) {
      throw new Error(`File ${filePath} exceeds ${maxBytes} byte limit (${stat.size} bytes)`);
    }

    const chunks = [];
    let totalBytes = 0;
    const chunkSize = 16 * 1024;
    while (true) {
      const remaining = maxBytes + 1 - totalBytes;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      totalBytes += bytesRead;
      if (totalBytes > maxBytes) {
        throw new Error(`File ${filePath} exceeded ${maxBytes} byte limit while reading`);
      }
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }
}

function reconstructSafeUtf8Document(content, maxBytes = MAX_FILE_BYTES) {
  const raw = String(content ?? '');
  const parts = [];
  let byteLen = 0;
  for (const ch of raw) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    // Reject unexpected control characters rather than silently altering validated payloads.
    if ((cp < 0x20 && cp !== 0x0a && cp !== 0x09) || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
      throw new Error(`Refusing to write disallowed control character U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
    }
    const cleanChar = String.fromCodePoint(cp);
    const charBytes = Buffer.byteLength(cleanChar, 'utf8');
    if (byteLen + charBytes > maxBytes) {
      throw new Error(`Refusing to write document exceeding ${maxBytes} byte limit`);
    }
    parts.push(cleanChar);
    byteLen += charBytes;
  }
  return parts.join('');
}

function writeFileAtomicSync(destPath, content, { maxBytes = MAX_FILE_BYTES, mode = 0o644 } = {}) {
  const dir = path.dirname(destPath);
  const base = path.basename(destPath);
  const rand = randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${rand}.tmp`);
  const safeText = reconstructSafeUtf8Document(content, maxBytes);
  const buf = Buffer.from(safeText, 'utf8');
  let fd = null;
  let createdTmp = false;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, mode);
    createdTmp = true;
    let offset = 0;
    while (offset < buf.length) {
      const written = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (written <= 0) {
        throw new Error(`Short write while saving ${destPath}`);
      }
      offset += written;
    }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
    if (createdTmp) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup
      }
    }
    throw err;
  }
}

function getAllowedOutputRoots() {
  const candidates = [REPO_ROOT, os.tmpdir()];
  if (typeof process.env.RUNNER_TEMP === 'string' && process.env.RUNNER_TEMP.trim()) {
    candidates.push(process.env.RUNNER_TEMP.trim());
  }
  const roots = [];
  for (const dir of candidates) {
    const abs = path.resolve(dir);
    try {
      const real = fs.realpathSync.native(abs);
      roots.push(real);
    } catch {
      // Ignore nonexistent temp root
    }
  }
  return roots;
}

export function resolveSafeSummaryPath(rawPath, extraProtectedPaths = [], flagName = '--pr-summary') {
  if (typeof rawPath !== 'string' || !rawPath.trim() || CTRL_CHAR_RE.test(rawPath)) {
    throw new Error(`Invalid ${flagName} path`);
  }
  const absTarget = path.resolve(rawPath.trim());
  const parentDir = path.dirname(absTarget);
  const fileName = path.basename(absTarget);
  if (
    !fileName ||
    fileName === '.' ||
    fileName === '..' ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('..')
  ) {
    throw new Error(`Invalid ${flagName} filename: ${rawPath}`);
  }

  let realParent;
  try {
    const parentStat = fs.lstatSync(parentDir);
    if (!parentStat.isDirectory() && !parentStat.isSymbolicLink()) {
      throw new Error(`${flagName} parent is not a directory: ${parentDir}`);
    }
    realParent = fs.realpathSync.native(parentDir);
  } catch (err) {
    throw new Error(`${flagName} parent directory does not exist or is inaccessible: ${err.message}`);
  }

  const allowedRoots = getAllowedOutputRoots();
  const safePath = path.join(realParent, fileName);
  if (!allowedRoots.some((root) => isInsideDir(safePath, root))) {
    throw new Error(`${flagName} path must resolve inside the repository or temp directory: ${rawPath}`);
  }
  const caseInsensitivePlatform = process.platform === 'win32' || process.platform === 'darwin';
  const normSafe = caseInsensitivePlatform ? safePath.toLowerCase() : safePath;
  let existingSafeStat = null;
  try {
    existingSafeStat = fs.lstatSync(safePath);
    if (existingSafeStat.isSymbolicLink() || existingSafeStat.isDirectory()) {
      throw new Error(`Refusing to overwrite symlink or directory at ${flagName}: ${rawPath}`);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const defaultProtectedFeeds = BUILTIN_FEED_IDS.map((id) => path.join(REPO_ROOT, 'feeds', `${id}.json`));
  const protectedTargets = [REGISTRY_PATH, HISTORY_PATH, ...defaultProtectedFeeds, ...extraProtectedPaths];
  for (const protectedInput of protectedTargets) {
    let realProtected = path.resolve(protectedInput);
    try {
      realProtected = fs.realpathSync.native(realProtected);
    } catch {
      // Keep resolved path when file does not exist yet
    }
    const normProtected = caseInsensitivePlatform ? realProtected.toLowerCase() : realProtected;
    if (normSafe === normProtected) {
      throw new Error(`Refusing to overwrite radar input file with ${flagName}: ${rawPath}`);
    }
    if (existingSafeStat) {
      try {
        const protStat = fs.lstatSync(realProtected);
        if (protStat.dev === existingSafeStat.dev && protStat.ino === existingSafeStat.ino && protStat.ino !== 0) {
          throw new Error(`Refusing to overwrite radar input file with ${flagName}: ${rawPath}`);
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }
  }

  return safePath;
}

// ---------------------------------------------------------------------------
// Bounded HTTPS-only network helpers
// ---------------------------------------------------------------------------

async function readResponseTextLimited(res, maxBytes = MAX_RESPONSE_BYTES) {
  const lenHdr = res.headers?.get?.('content-length');
  if (lenHdr !== null && lenHdr !== undefined) {
    const declared = Number(lenHdr);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel?.();
      } catch {
        // Ignore cancel error
      }
      return { ok: false, error: `Response exceeded ${maxBytes} byte limit` };
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel error
          }
          return { ok: false, error: `Response exceeded ${maxBytes} byte limit` };
        }
        chunks.push(buf);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore release error
      }
    }
    return { ok: true, text: new TextDecoder('utf-8').decode(Buffer.concat(chunks, totalBytes)) };
  }

  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    return { ok: false, error: `Response exceeded ${maxBytes} byte limit` };
  }
  return { ok: true, text: new TextDecoder('utf-8').decode(new Uint8Array(ab)) };
}

function validateAllowedApiUrl(rawUrl) {
  const safe = safeHttpsUrl(rawUrl);
  if (!safe) return null;
  try {
    const u = new URL(safe);
    if (u.protocol !== 'https:') return null;
    if (!ALLOWED_API_HOSTS.has(u.hostname.toLowerCase())) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export async function fetchJsonBounded(
  rawUrl,
  { token = '', timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES, fetchImpl = fetch } = {},
) {
  let curUrl = validateAllowedApiUrl(rawUrl);
  if (!curUrl) {
    return { ok: false, status: 0, rateLimited: false, error: 'URL rejected by HTTPS allowlist' };
  }

  try {
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const host = new URL(curUrl).hostname.toLowerCase();
      const headers = {
        Accept: host === 'api.github.com' ? 'application/vnd.github+json' : 'application/json',
        'User-Agent': 'harness-mgr-discover-radar',
      };
      if (host === 'api.github.com') {
        headers['X-GitHub-Api-Version'] = '2022-11-28';
        if (token) headers.Authorization = `Bearer ${token}`;
      }

      res = await fetchImpl(curUrl, {
        redirect: 'manual',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.status >= 300 && res.status < 400) {
        try {
          await res.body?.cancel?.();
        } catch {
          // Ignore cancel error
        }
        if (hop >= MAX_REDIRECTS) {
          return { ok: false, status: res.status, rateLimited: false, error: 'Too many redirects' };
        }
        const location = res.headers?.get?.('location');
        if (!location) {
          return { ok: false, status: res.status, rateLimited: false, error: `HTTP ${res.status} without Location` };
        }
        let nextUrl = null;
        try {
          nextUrl = validateAllowedApiUrl(new URL(location, curUrl).toString());
        } catch {
          nextUrl = null;
        }
        if (!nextUrl) {
          return { ok: false, status: res.status, rateLimited: false, error: 'Refused redirect outside HTTPS allowlist' };
        }
        curUrl = nextUrl;
        continue;
      }
      break;
    }

    if (!res) {
      return { ok: false, status: 0, rateLimited: false, error: 'No response' };
    }

    if (res.status === 403 || res.status === 429) {
      const remaining = res.headers?.get?.('x-ratelimit-remaining');
      const rateLimited = res.status === 429 || remaining === '0';
      try {
        await res.body?.cancel?.();
      } catch {
        // Ignore cancel error
      }
      return { ok: false, status: res.status, rateLimited, error: `HTTP ${res.status}` };
    }

    if (!res.ok) {
      try {
        await res.body?.cancel?.();
      } catch {
        // Ignore cancel error
      }
      return { ok: false, status: res.status, rateLimited: false, error: `HTTP ${res.status}` };
    }

    const bodyRes = await readResponseTextLimited(res, maxBytes);
    if (!bodyRes.ok) {
      return { ok: false, status: res.status, rateLimited: false, error: bodyRes.error };
    }

    const data = JSON.parse(bodyRes.text);
    return { ok: true, status: res.status, rateLimited: false, data };
  } catch (err) {
    return { ok: false, status: 0, rateLimited: false, error: err?.message || String(err) };
  }
}

function createGitHubRepoFetcher(token) {
  const cache = new Map();
  let rateLimited = false;

  async function fetchRepo(slug) {
    const parsed = parseSafeSkillRepo(slug);
    if (!parsed) return null;
    const key = parsed.slug.toLowerCase();
    if (cache.has(key)) return cache.get(key);
    if (rateLimited) return null;

    const url = `https://api.github.com/repos/${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`;
    const res = await fetchJsonBounded(url, { token });
    if (res.rateLimited) {
      console.warn(`[radar] GitHub API rate-limited (${res.status}); preserving existing data for remaining repos.`);
      rateLimited = true;
      return null;
    }
    if (!res.ok || !isPlainObject(res.data)) {
      console.warn(`[radar] Skipping GitHub repo ${parsed.slug}: ${res.error || 'invalid payload'}`);
      cache.set(key, null);
      return null;
    }

    const count = res.data.stargazers_count;
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      console.warn(`[radar] Skipping GitHub repo ${parsed.slug}: invalid stargazers_count`);
      cache.set(key, null);
      return null;
    }

    const info = {
      githubRepo: parsed.slug,
      stars: count,
      lastPushedAt: normalizeIsoDate(res.data.pushed_at),
      createdAt: normalizeIsoDate(res.data.created_at),
      archived: Boolean(res.data.archived),
      fork: Boolean(res.data.fork),
      disabled: Boolean(res.data.disabled),
      homepage: typeof res.data.homepage === 'string' && res.data.homepage.trim() ? safeHttpsUrl(res.data.homepage) : null,
      description: sanitizeText(String(res.data.description || ''), 220),
    };
    cache.set(key, info);
    return info;
  }

  return {
    fetchRepo,
    isRateLimited: () => rateLimited,
  };
}

// ---------------------------------------------------------------------------
// Discovery sources (fail-soft)
// ---------------------------------------------------------------------------

async function discoverFromMcpRegistry(repoFetcher, existingReposSet = null) {
  const candidates = [];
  const res = await fetchJsonBounded('https://registry.modelcontextprotocol.io/v0/servers?limit=30');
  if (!res.ok) {
    console.warn(`[radar] Official MCP Registry lookup failed (fail-soft): ${res.error}`);
    return candidates;
  }

  const rawList = Array.isArray(res.data)
    ? res.data
    : Array.isArray(res.data?.servers)
      ? res.data.servers
      : [];

  for (const item of rawList) {
    if (repoFetcher.isRateLimited()) break;
    if (!isPlainObject(item)) continue;
    const server = isPlainObject(item.server) ? item.server : item;
    const repoUrl =
      (isPlainObject(server.repository) && typeof server.repository.url === 'string' ? server.repository.url : null) ||
      (typeof server.websiteUrl === 'string' ? server.websiteUrl : null);
    const parsedRepo = repoUrl ? parseGitHubRepoFromUrl(repoUrl) : null;
    if (!parsedRepo) continue;
    if (existingReposSet && existingReposSet.has(parsedRepo.slug.toLowerCase())) continue;

    const repoInfo = await repoFetcher.fetchRepo(parsedRepo.slug);
    if (!repoInfo) continue;

    const websiteCandidate =
      typeof server.websiteUrl === 'string' && server.websiteUrl.trim()
        ? safeHttpsUrl(server.websiteUrl)
        : null;

    candidates.push({
      name: sanitizeText(String(server.title || server.name || parsedRepo.repo), 64),
      category: 'mcps',
      githubRepo: repoInfo.githubRepo,
      homepage: websiteCandidate || repoInfo.homepage || parsedRepo.url,
      stars: repoInfo.stars,
      pushedAt: repoInfo.lastPushedAt,
      createdAt: repoInfo.createdAt,
      archived: repoInfo.archived,
      fork: repoInfo.fork,
      disabled: repoInfo.disabled,
      description: sanitizeText(String(server.description || repoInfo.description || ''), 220),
      source: 'mcp-registry',
    });
  }

  return candidates;
}

async function discoverFromGitHubSearch(token, snapshotDate) {
  const candidates = [];
  const snapshotMs = parseIsoDateUtcMs(snapshotDate) ?? Date.now();
  const windowStartDate = new Date(snapshotMs - DISCOVERY_PUSH_WINDOW_DAYS * 86400000).toISOString().slice(0, 10);

  for (const { topic, category } of GITHUB_DISCOVERY_TOPICS) {
    const query = `topic:${topic} pushed:>${windowStartDate}`;
    const url =
      `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}` +
      '&sort=stars&order=desc&per_page=25';
    const res = await fetchJsonBounded(url, { token });
    if (res.rateLimited) {
      console.warn(`[radar] GitHub Search API rate-limited on topic:${topic} (fail-soft); stopping search queries.`);
      break;
    }
    if (!res.ok || !Array.isArray(res.data?.items)) {
      console.warn(`[radar] GitHub Search API failed for topic:${topic} (fail-soft): ${res.error || 'invalid response'}`);
      continue;
    }

    for (const item of res.data.items) {
      if (!isPlainObject(item)) continue;
      candidates.push({
        name: item.name,
        category,
        full_name: item.full_name,
        html_url: item.html_url,
        homepage: typeof item.homepage === 'string' && item.homepage.trim() ? item.homepage : undefined,
        stargazers_count: item.stargazers_count,
        pushed_at: item.pushed_at,
        created_at: item.created_at,
        fork: item.fork,
        archived: item.archived,
        disabled: item.disabled,
        description: item.description,
        source: 'github-search',
      });
    }
  }

  return candidates;
}

// ---------------------------------------------------------------------------
// CLI argument parsing & main flow
// ---------------------------------------------------------------------------

function parseCsvFeedIds(rawCsv) {
  const tokens = String(rawCsv || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error('Missing feed ID(s) for --feeds');
  }
  const unique = [];
  for (const id of tokens) {
    if (!BUILTIN_FEED_IDS.includes(id)) {
      throw new Error(`Unknown feed ID "${id}". Valid IDs: ${BUILTIN_FEED_IDS.join(', ')}`);
    }
    if (!unique.includes(id)) unique.push(id);
  }
  return unique;
}

export function resolveSafeFeedsDir(rawDir = null, { create = false, allowMissing = false } = {}) {
  const raw = rawDir === null || rawDir === undefined ? path.join(REPO_ROOT, 'feeds') : String(rawDir);
  if (!raw.trim() || CTRL_CHAR_RE.test(raw)) {
    throw new Error('Invalid --feeds-dir path');
  }
  const trimmed = raw.trim();
  if (trimmed.split(/[\\/]/).includes('..')) {
    throw new Error(`Path traversal ("..") is not allowed in --feeds-dir: ${raw}`);
  }
  const absTarget = path.resolve(trimmed);
  let cur = absTarget;
  const tailSegments = [];
  while (true) {
    try {
      fs.lstatSync(cur);
      break;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
      const parent = path.dirname(cur);
      if (parent === cur) throw err;
      tailSegments.unshift(path.basename(cur));
      cur = parent;
    }
  }
  if (tailSegments.length === 0) {
    const rawStat = fs.lstatSync(absTarget);
    if (rawStat.isSymbolicLink() || !rawStat.isDirectory()) {
      throw new Error(`--feeds-dir is not a regular directory: ${raw}`);
    }
  }
  const realAncestor = fs.realpathSync.native(cur);
  const candidateReal = tailSegments.length > 0 ? path.join(realAncestor, ...tailSegments) : realAncestor;
  const allowedRoots = getAllowedOutputRoots();
  if (!allowedRoots.some((root) => isInsideDir(candidateReal, root))) {
    throw new Error(`--feeds-dir must resolve inside the repository or temp directory: ${raw}`);
  }
  if (allowMissing && tailSegments.length > 0 && !create) {
    return candidateReal;
  }
  if (create && tailSegments.length > 0) {
    fs.mkdirSync(candidateReal, { recursive: true });
  }
  const stat = fs.lstatSync(candidateReal);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`--feeds-dir is not a regular directory: ${raw}`);
  }
  return fs.realpathSync.native(candidateReal);
}

export function validateFeedFile(filePath, { requireBuiltinFeedId = true, expectedFeedId = null } = {}) {
  const rawText = readFileBoundedSync(filePath, MAX_FEED_BYTES);
  const scanHits = scanTextForSecretsOrInjection(rawText);
  if (scanHits.length > 0) {
    return {
      ok: false,
      value: null,
      errors: [`${path.basename(filePath)} failed secret/injection scan (${scanHits.join(', ')})`],
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { ok: false, value: null, errors: [`${path.basename(filePath)} is invalid JSON: ${err.message}`] };
  }
  const res = validateFeedPayload(parsed, { requireBuiltinFeedId, maxBytes: MAX_FEED_BYTES });
  if (!res.ok || !res.value) {
    return res;
  }
  if (expectedFeedId && res.value.feedId !== expectedFeedId) {
    return {
      ok: false,
      value: null,
      errors: [`${path.basename(filePath)} feedId "${res.value.feedId}" does not match expected "${expectedFeedId}"`],
    };
  }
  return res;
}

function validateFeedsDirectory(feedsDir, feedIds = BUILTIN_FEED_IDS) {
  const errors = [];
  let validCount = 0;
  for (const feedId of feedIds) {
    const filePath = path.join(feedsDir, `${feedId}.json`);
    try {
      const res = validateFeedFile(filePath, { requireBuiltinFeedId: true, expectedFeedId: feedId });
      if (!res.ok) {
        for (const err of res.errors) errors.push(`${feedId}.json: ${err}`);
      } else {
        validCount++;
      }
    } catch (err) {
      errors.push(`${feedId}.json: ${err?.message || err}`);
    }
  }
  return { ok: errors.length === 0, validCount, errors };
}

function parseCliArgs(argv) {
  const parsed = {
    refreshStars: false,
    discoverCandidates: false,
    refreshFeeds: false,
    validateFeeds: false,
    feedIds: null,
    feedsDir: null,
    prSummaryPath: null,
    alignReportPath: null,
    noJev: false,
    dryRun: false,
    showHelp: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help') {
      parsed.showHelp = true;
      continue;
    }
    if (tok === '--refresh-stars') {
      parsed.refreshStars = true;
      continue;
    }
    if (tok === '--discover-candidates') {
      parsed.discoverCandidates = true;
      continue;
    }
    if (tok === '--refresh-feeds') {
      parsed.refreshFeeds = true;
      continue;
    }
    if (tok === '--validate-feeds') {
      parsed.validateFeeds = true;
      continue;
    }
    if (tok === '--no-jev') {
      parsed.noJev = true;
      continue;
    }
    if (tok === '--dry-run') {
      parsed.dryRun = true;
      continue;
    }
    if (tok === '--feeds') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) throw new Error('Missing feed list for --feeds');
      parsed.feedIds = parseCsvFeedIds(argv[++i]);
      continue;
    }
    if (tok.startsWith('--feeds=')) {
      parsed.feedIds = parseCsvFeedIds(tok.slice('--feeds='.length));
      continue;
    }
    if (tok === '--feeds-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) throw new Error('Missing directory path for --feeds-dir');
      parsed.feedsDir = argv[++i];
      continue;
    }
    if (tok.startsWith('--feeds-dir=')) {
      const val = tok.slice('--feeds-dir='.length);
      if (!val) throw new Error('Missing directory path for --feeds-dir=');
      parsed.feedsDir = val;
      continue;
    }
    if (tok === '--pr-summary') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing file path for --pr-summary');
      }
      parsed.prSummaryPath = argv[++i];
      continue;
    }
    if (tok.startsWith('--pr-summary=')) {
      const val = tok.slice('--pr-summary='.length);
      if (!val) throw new Error('Missing file path for --pr-summary=');
      parsed.prSummaryPath = val;
      continue;
    }
    if (tok === '--align-report') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing file path for --align-report');
      }
      parsed.alignReportPath = argv[++i];
      continue;
    }
    if (tok.startsWith('--align-report=')) {
      const val = tok.slice('--align-report='.length);
      if (!val) throw new Error('Missing file path for --align-report=');
      parsed.alignReportPath = val;
      continue;
    }
    throw new Error(`Unknown argument: ${JSON.stringify(tok)}`);
  }

  return parsed;
}

function validateRegistryStrict(registry) {
  const validated = validateRegistryPayload(registry);
  if (!validated) {
    throw new Error('Updated catalog/registry.json failed validateRegistryPayload()');
  }
  for (const cat of REGISTRY_CATEGORIES) {
    const rawCount = Array.isArray(registry[cat]) ? registry[cat].length : 0;
    const valCount = Array.isArray(validated[cat]) ? validated[cat].length : 0;
    if (rawCount !== valCount) {
      throw new Error(`Validation dropped entries in "${cat}": ${rawCount} -> ${valCount}`);
    }
  }
  const serialized = `${JSON.stringify(registry, null, 2)}\n`;
  const byteLen = Buffer.byteLength(serialized, 'utf8');
  if (byteLen > MAX_REGISTRY_BYTES) {
    throw new Error(`Updated catalog/registry.json exceeds ${MAX_REGISTRY_BYTES} byte limit (${byteLen} bytes)`);
  }
  return serialized;
}

async function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.showHelp || (!opts.refreshStars && !opts.discoverCandidates && !opts.refreshFeeds && !opts.validateFeeds)) {
    console.log(`Discover Catalog Radar

Usage:
  node scripts/discover-radar.mjs [options]

Options:
  --refresh-stars         Refresh GitHub stars, lastPushedAt, archived, history, and 7d/30d deltas
  --discover-candidates   Discover rising candidates from Official MCP Registry & GitHub Search
  --refresh-feeds         Aggregate and publish sanitized per-feed JSON snapshots under feeds/
  --validate-feeds        Strictly validate feed JSON snapshots against schema and secret/injection rules
  --feeds <ids>           Comma-separated built-in feed IDs (${BUILTIN_FEED_IDS.join(', ')})
  --feeds-dir <path>      Override feeds output/validation directory (must stay in repo or temp dir)
  --pr-summary <path>     Write sanitized Markdown review summary to <path>
  --align-report <path>   Write advisory entity-alignment JSON telemetry to <path> (atomic 0600)
  --no-jev                Run deterministic URL/name/BM25 alignment only (skip Jev API calls)
  --dry-run               Preview changes without writing files
  -h, --help              Show this help message
`);
    if (!opts.showHelp) {
      process.exitCode = 1;
    }
    return;
  }

  if (opts.validateFeeds && !opts.refreshStars && !opts.discoverCandidates && !opts.refreshFeeds) {
    const targetFeedIds = opts.feedIds || [...BUILTIN_FEED_IDS];
    const feedsDir = resolveSafeFeedsDir(opts.feedsDir, { create: false });
    const valRes = validateFeedsDirectory(feedsDir, targetFeedIds);
    if (!valRes.ok) {
      throw new Error(`Feed validation failed:\n  - ${valRes.errors.join('\n  - ')}`);
    }
    console.log(`[radar] Validated ${valRes.validCount} feed snapshot(s) in ${feedsDir}.`);
    return;
  }

  const resolvedFeedsDir = (opts.refreshFeeds || opts.validateFeeds)
    ? resolveSafeFeedsDir(opts.feedsDir, { create: Boolean(opts.refreshFeeds && !opts.dryRun), allowMissing: Boolean(opts.refreshFeeds && opts.dryRun) })
    : null;
  const protectedFeedPaths = resolvedFeedsDir
    ? BUILTIN_FEED_IDS.map((id) => path.join(resolvedFeedsDir, `${id}.json`))
    : [];
  const safeSummaryPath = opts.prSummaryPath ? resolveSafeSummaryPath(opts.prSummaryPath, protectedFeedPaths) : null;
  const safeAlignReportPath = opts.alignReportPath
    ? resolveSafeSummaryPath(opts.alignReportPath, safeSummaryPath ? [...protectedFeedPaths, safeSummaryPath] : protectedFeedPaths, '--align-report')
    : null;
  const token = typeof process.env.GITHUB_TOKEN === 'string' ? process.env.GITHUB_TOKEN.trim() : '';
  const typesafeApiKey =
    !opts.noJev && typeof process.env[TYPESAFE_API_KEY_ENV] === 'string'
      ? process.env[TYPESAFE_API_KEY_ENV].trim()
      : '';
  const snapshotDate = new Date().toISOString().slice(0, 10);
  const snapshotMs = parseIsoDateUtcMs(snapshotDate);

  const rawRegistryText = readFileBoundedSync(REGISTRY_PATH, MAX_FILE_BYTES);
  const registry = JSON.parse(rawRegistryText);
  if (!validateRegistryPayload(registry)) {
    throw new Error('Existing catalog/registry.json failed validateRegistryPayload()');
  }

  const rawHistoryText = readFileBoundedSync(HISTORY_PATH, MAX_FILE_BYTES, { optional: true });
  const existingHistory = rawHistoryText ? JSON.parse(rawHistoryText) : { schemaVersion: 1, snapshots: [] };

  const repoFetcher = createGitHubRepoFetcher(token);
  const archivedEntries = [];
  let registryChanged = false;

  if (opts.refreshStars) {
    let eligible = 0;
    let succeeded = 0;
    let updatedEntries = 0;
    const observedIds = new Set();

    for (const cat of REGISTRY_CATEGORIES) {
      const list = Array.isArray(registry[cat]) ? registry[cat] : [];
      for (const entry of list) {
        const parsedRepo = extractEntryGitHubRepo(entry);
        if (!parsedRepo) continue;
        eligible++;

        const repoInfo = await repoFetcher.fetchRepo(parsedRepo.slug);
        if (!repoInfo) continue;
        succeeded++;
        if (isSafeEntryId(entry.id)) {
          observedIds.add(entry.id);
        }

        let entryModified = false;
        if (entry.stars !== repoInfo.stars) {
          console.log(`[radar] ${entry.id} (${parsedRepo.slug}): stars ${entry.stars} -> ${repoInfo.stars}`);
          entry.stars = repoInfo.stars;
          entryModified = true;
        }
        if (repoInfo.lastPushedAt && entry.lastPushedAt !== repoInfo.lastPushedAt) {
          entry.lastPushedAt = repoInfo.lastPushedAt;
          entryModified = true;
        }
        if (repoInfo.archived) {
          if (entry.archived !== true) {
            entry.archived = true;
            entryModified = true;
          }
        } else if (entry.archived === true) {
          entry.archived = false;
          entryModified = true;
        }

        if (entryModified) {
          updatedEntries++;
          registryChanged = true;
        }

        const pushedMs = repoInfo.lastPushedAt ? parseIsoDateUtcMs(repoInfo.lastPushedAt) : null;
        const stale = pushedMs !== null && Math.round((snapshotMs - pushedMs) / 86400000) > STALE_PUSH_DAYS;
        if (repoInfo.archived || stale) {
          archivedEntries.push({
            id: entry.id,
            name: entry.name,
            githubRepo: parsedRepo.slug,
            archived: repoInfo.archived,
            stale,
            lastPushedAt: repoInfo.lastPushedAt,
          });
        }
      }
    }

    if (eligible > 0 && succeeded === 0) {
      throw new Error(
        `[radar] All ${eligible} GitHub API star lookups failed (0 succeeded); refusing to report no changes.`
      );
    }

    const { history: nextHistory, deltas } = updateCatalogHistory(
      existingHistory,
      registry,
      snapshotDate,
      8,
      observedIds
    );

    for (const cat of REGISTRY_CATEGORIES) {
      const list = Array.isArray(registry[cat]) ? registry[cat] : [];
      for (const entry of list) {
        if (!isPlainObject(entry) || !isSafeEntryId(entry.id)) continue;
        const delta = deltas.get(entry.id);
        if (!delta) continue;
        if (delta.starDelta7d !== null) {
          if (entry.starDelta7d !== delta.starDelta7d) {
            entry.starDelta7d = delta.starDelta7d;
            registryChanged = true;
          }
        } else if (entry.starDelta7d !== undefined && entry.starDelta7d !== null) {
          entry.starDelta7d = null;
          registryChanged = true;
        }
        if (delta.starDelta30d !== null) {
          if (entry.starDelta30d !== delta.starDelta30d) {
            entry.starDelta30d = delta.starDelta30d;
            registryChanged = true;
          }
        } else if (entry.starDelta30d !== undefined && entry.starDelta30d !== null) {
          entry.starDelta30d = null;
          registryChanged = true;
        }
      }
    }

    const nextHistoryText = `${JSON.stringify(nextHistory, null, 2)}\n`;
    const historyChanged = rawHistoryText !== nextHistoryText;

    if (registryChanged) {
      registry.updatedAt = snapshotDate;
    }

    const validatedRegistryText = validateRegistryStrict(registry);

    if (opts.dryRun) {
      console.log(
        `[radar] Dry-run: checked ${succeeded}/${eligible} repos (entries updated: ${updatedEntries}, ` +
          `registryChanged=${registryChanged}, historyChanged=${historyChanged}).`
      );
    } else {
      if (registryChanged) {
        writeFileAtomicSync(REGISTRY_PATH, validatedRegistryText);
        console.log(`[radar] Wrote updated catalog/registry.json (updatedAt=${registry.updatedAt}).`);
      } else {
        console.log(`[radar] Checked ${succeeded}/${eligible} GitHub entries; no registry changes detected.`);
      }
      if (historyChanged) {
        writeFileAtomicSync(HISTORY_PATH, nextHistoryText);
        console.log(`[radar] Wrote updated catalog/history.json (${nextHistory.snapshots.length} snapshots).`);
      }
    }
  }

  let candidates = [];
  let alignmentReport = null;
  if (opts.discoverCandidates) {
    const existingReposSet = new Set();
    for (const cat of REGISTRY_CATEGORIES) {
      const list = Array.isArray(registry[cat]) ? registry[cat] : [];
      for (const entry of list) {
        const parsedRepo = extractEntryGitHubRepo(entry);
        if (parsedRepo) existingReposSet.add(parsedRepo.slug.toLowerCase());
      }
    }

    const mcpCandidates = await discoverFromMcpRegistry(repoFetcher, existingReposSet);
    const ghCandidates = await discoverFromGitHubSearch(token, snapshotDate);
    const rawFiltered = scoreAndFilterCandidates([...mcpCandidates, ...ghCandidates], existingReposSet, {
      now: snapshotMs ?? Date.now(),
    });
    const aligned = await alignDiscoveredCandidates(rawFiltered, registry, {
      apiKey: typesafeApiKey,
      redactOpts: { secrets: [token, typesafeApiKey].filter(Boolean) },
    });
    candidates = aligned.alignedCandidates;
    alignmentReport = aligned.report;
    const t = alignmentReport.totals;
    console.log(
      `[radar] Discovered ${candidates.length} candidate(s) ` +
        `(mcp-registry raw=${mcpCandidates.length}, github-search raw=${ghCandidates.length}; ` +
        `alignment: deterministic=${t.deterministicResolved}, borderline=${t.borderlineSentToJev}, ` +
        `jev_ok=${t.jevSucceeded}, fail_open=${t.jevFailedOpen}).`
    );
  }

  let feedResults = [];
  if (opts.refreshFeeds) {
    const targetFeedIds = opts.feedIds || [...BUILTIN_FEED_IDS];
    const feedsDir = /** @type {string} */ (resolvedFeedsDir);
    const agg = await aggregateAllFeeds({
      feedIds: targetFeedIds,
      registry,
      history: existingHistory,
      catalogIndex: buildVettedCatalogIndex(registry),
      token,
      fetchJson: (url, reqOpts = {}) => fetchJsonBounded(url, { token: reqOpts.token || '' }),
    });
    feedResults = agg.results;
    for (const w of agg.warnings) {
      console.warn(`[radar] Feed warning: ${w}`);
    }
    if (agg.succeededCount === 0) {
      throw new Error(`[radar] All ${targetFeedIds.length} discovery feed(s) failed; aborting.`);
    }

    let writtenFeeds = 0;
    let unchangedFeeds = 0;
    for (const res of agg.results) {
      if (!res.ok || !res.json || !res.doc) continue;
      const destPath = path.join(feedsDir, `${res.feedId}.json`);
      const existingRaw = readFileBoundedSync(destPath, MAX_FEED_BYTES, { optional: true });
      let itemsUnchanged = false;
      if (existingRaw) {
        try {
          const existingDoc = JSON.parse(existingRaw);
          if (
            validateFeedPayload(existingDoc, { requireBuiltinFeedId: true }).ok &&
            existingDoc.feedId === res.feedId &&
            JSON.stringify(existingDoc.items) === JSON.stringify(res.doc.items)
          ) {
            itemsUnchanged = true;
          }
        } catch {
          itemsUnchanged = false;
        }
      }
      if (itemsUnchanged) {
        unchangedFeeds++;
        continue;
      }
      if (!opts.dryRun) {
        writeFileAtomicSync(destPath, res.json, { maxBytes: MAX_FEED_BYTES, mode: 0o644 });
      }
      writtenFeeds++;
    }
    console.log(
      `[radar] ${opts.dryRun ? 'Dry-run feeds' : 'Feeds'}: succeeded=${agg.succeededCount}/${targetFeedIds.length}, ` +
        `updated=${writtenFeeds}, unchanged=${unchangedFeeds}, failed=${agg.failedCount}.`,
    );
  }

  if (opts.validateFeeds) {
    const targetFeedIds = opts.feedIds || [...BUILTIN_FEED_IDS];
    const feedsDir = resolveSafeFeedsDir(opts.feedsDir, { create: false });
    const valRes = validateFeedsDirectory(feedsDir, targetFeedIds);
    if (!valRes.ok) {
      throw new Error(`Feed validation failed:\n  - ${valRes.errors.join('\n  - ')}`);
    }
    console.log(`[radar] Validated ${valRes.validCount} feed snapshot(s) in ${feedsDir}.`);
  }

  if (safeAlignReportPath && alignmentReport && !opts.dryRun) {
    writeFileAtomic(safeAlignReportPath, `${JSON.stringify(alignmentReport, null, 2)}\n`, { mode: 0o600 });
    console.log(`[radar] Wrote advisory alignment report to ${safeAlignReportPath}.`);
  }

  if (safeSummaryPath || (opts.dryRun && (opts.discoverCandidates || opts.refreshFeeds))) {
    const parts = [];
    if (opts.discoverCandidates || archivedEntries.length > 0) {
      parts.push(formatCandidatesMarkdown(candidates, archivedEntries, alignmentReport).trimEnd());
    }
    if (opts.refreshFeeds && feedResults.length > 0) {
      parts.push(formatFeedsSummaryMarkdown(feedResults).trimEnd());
    }
    const markdown = parts.length > 0 ? `${parts.join('\n\n')}\n` : formatCandidatesMarkdown(candidates, archivedEntries, alignmentReport);
    if (opts.dryRun) {
      console.log('\n--- PR Summary Preview ---\n' + markdown);
    } else if (safeSummaryPath) {
      const summaryMode = isInsideDir(safeSummaryPath, REPO_ROOT) ? 0o644 : 0o600;
      writeFileAtomicSync(safeSummaryPath, markdown, { mode: summaryMode });
      console.log(`[radar] Wrote PR summary to ${safeSummaryPath}.`);
    }
  }
}

function isMainModule() {
  if (typeof process.argv[1] !== 'string' || !process.argv[1]) return false;
  try {
    const resolvedArgv = path.resolve(process.argv[1]);
    if (pathToFileURL(resolvedArgv).href === import.meta.url) return true;
    const realArgv = fs.realpathSync.native(resolvedArgv);
    const realSelf = fs.realpathSync.native(__filename);
    return process.platform === 'win32'
      ? realArgv.toLowerCase() === realSelf.toLowerCase()
      : realArgv === realSelf;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli().catch((err) => {
    console.error(`[radar] Error: ${err?.message || err}`);
    process.exit(1);
  });
}

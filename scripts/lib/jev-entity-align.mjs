// Zero-dependency TypeSafe Jev entity-alignment and re-ranking helper (#853).
//
// Pattern: deterministic URL/name/BM25 matching runs first; only shortlisted borderline candidates
// are sent to TypeSafe's `jev-1.14.0` (`POST https://api.typesafe.ai/v1/systemone`) using batched
// `Score` + field `Noul` questions per candidate pair. Every network, timeout, HTTP, auth, or
// schema error fails open cleanly without throwing. Strictly advisory — never mutates catalog
// entries or closes issues.

import { redactForIssue } from './bug-filer.mjs';

export const JEV_URL = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-1.14.0';
export const JEV_TIMEOUT_MS = 15_000;
export const MAX_TIMEOUT_MS = 120_000;
export const MAX_RESPONSE_BYTES = 512 * 1024;
/** Jev 1.14 input price in USD per million tokens, used only for telemetry cost estimates. */
export const JEV_USD_PER_MTOK = 0.042;
export const TYPESAFE_API_KEY_ENV = 'TYPESAFE_API_KEY';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_URL_LENGTH = 2048;
const MAX_ISSUE_BODY_EXCERPT = 1500;
const MAX_CANDIDATE_DESC = 320;
const DEFAULT_CONCURRENCY = 3;

// Common English stop words excluded from BM25 scoring while keeping short technical tokens
// (ai, go, ts, js, ui, os, ci, pr, mcp, lsp, cli, tui, wsl, npm).
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'do', 'does',
  'for', 'from', 'had', 'has', 'have', 'if', 'in', 'into', 'is', 'it', 'its', 'may',
  'more', 'no', 'not', 'of', 'on', 'or', 'our', 'out', 'over', 'so', 'some', 'such',
  'than', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this',
  'to', 'up', 'use', 'used', 'using', 'was', 'we', 'were', 'what', 'when', 'where',
  'which', 'while', 'who', 'will', 'with', 'would', 'you', 'your',
]);

// Signals that a discovered repository may be catalog noise (list, template, tutorial, demo)
// and therefore warrants a borderline Jev relevance check rather than auto-accepting.
const NOISE_SIGNAL_PATTERNS = Object.freeze([
  { id: 'awesome-list', re: /\b(?:awesome|curated[\s-]+list|collection[\s-]+of|directory[\s-]+of|resources?[\s-]+list)\b/i },
  { id: 'template-boilerplate', re: /\b(?:boilerplate|starter[\s-]+(?:kit|template|repo)|template[\s-]+for|scaffold)\b/i },
  { id: 'tutorial-course', re: /\b(?:tutorial|workshop|course|cheatsheet|cheat[\s-]+sheet|handbook|study[\s-]+notes|learn[\s-]+how)\b/i },
  { id: 'demo-playground', re: /\b(?:demo[\s-]+app|playground|sandbox[\s-]+example|hello[\s-]+world|sample[\s-]+project)\b/i },
  { id: 'personal-dotfiles', re: /\b(?:my[\s-]+dotfiles|personal[\s-]+config|my[\s-]+prompts)\b/i },
]);

// ---------------------------------------------------------------------------
// Centralized Jev question wording, criteria, and decision thresholds
// ---------------------------------------------------------------------------
// Kept in one exported block so question wording and thresholds are easy to audit and tune.

export const JEV_ALIGN_THRESHOLDS = Object.freeze({
  // Catalog alignment thresholds (3-level Score 0..2 + Noul 0..1)
  catalogTrackedMinScore: 1.45,
  catalogTrackedMinTopProb: 0.5,
  catalogTrackedMinNoul: 0.7,
  catalogNoiseMinNoul: 0.7,
  catalogNoiseMaxScore: 0.65,
  catalogNoiseMinZeroProb: 0.5,
  catalogNewMinScore: 1.3,
  catalogNewMaxNoiseNoul: 0.3,
  // Catalog BM25 shortlisting
  catalogShortlistLimit: 3,
  catalogMinBm25SingleTerm: 1.8,
  catalogMinBm25MultiTerm: 1.0,
  catalogSparseDescChars: 16,
  // Duplicate issue re-ranking thresholds (3-level Score 0..2 + Noul 0..1)
  issueDupMinScore: 1.4,
  issueDupMinTopProb: 0.5,
  issueDupMinRootCauseNoul: 0.7,
  issueDupMinComponentNoul: 0.5,
  issueShortlistLimit: 5,
  issueMinBm25Score: 1.8,
  issueMinExactTitleChars: 12,
  issueMaxAdvisoryLinks: 3,
});

export const JEV_CATALOG_QUESTIONS = Object.freeze({
  candidateRelevance: Object.freeze({
    type: 'score',
    instructions:
      'How suitable is the repository in `candidate` for a catalog of installable AI coding harnesses, MCP servers, agent skills, LSP servers, CLI utilities, or developer apps?',
    criteria: Object.freeze([
      'Catalog noise: `candidate` is an awesome-list, curated link collection, tutorial, course, blog, personal dotfiles, boilerplate starter template, or unrelated non-developer repo.',
      'Borderline fit: `candidate` is tangentially related to AI coding tools, is an experiment/demo, or lacks clear standalone tool packaging.',
      'Strong catalog tool: `candidate` is a concrete, standalone installable AI coding harness, MCP server, agent skill, LSP server, CLI utility, or developer app.',
    ]),
  }),
  isCatalogNoise: Object.freeze({
    type: 'noul',
    instructions:
      'Is `candidate` catalog noise (such as a curated list, tutorial, boilerplate template, demo, personal dotfiles, or unrelated repo) rather than a standalone developer tool?',
    criteria: Object.freeze({
      true: '`candidate` is a curated list, tutorial, template/boilerplate, demo, personal config, or unrelated repository rather than an installable tool.',
      false: '`candidate` is a real, standalone developer tool, MCP server, agent skill, LSP server, harness, or utility.',
    }),
  }),
  pairAlignmentCriteria: Object.freeze([
    'Different tools: `candidate` and the existing catalog entry are distinct projects serving different purposes or built by different teams.',
    'Related but distinct: `candidate` is a plugin, third-party wrapper, fork, companion, or competing alternative to the existing catalog entry, not the same upstream project.',
    'Same tracked entity: `candidate` is the same upstream software tool or product already tracked by the existing catalog entry (for example a renamed repo, mirror, monorepo sub-package, or alternate URL).',
  ]),
  pairSameProjectCriteria: Object.freeze({
    true: 'Both records refer to the same upstream software project or product (including an org rename, mirror, or official companion repo for the same package).',
    false: 'The records refer to different software projects, or one is an independent third-party wrapper, fork, plugin, or competitor of the other.',
  }),
  pairSameIdentityCriteria: Object.freeze({
    true: 'The repository owner/slug, project name, vendor, or homepage fields identify the same product or official upstream offering.',
    false: 'The identifying metadata points to different vendors, products, or independent projects.',
  }),
});

export const JEV_ISSUE_QUESTIONS = Object.freeze({
  dupScoreCriteria: Object.freeze([
    'Unrelated issues: `new_issue` and the candidate open issue describe different bugs, features, or subsystems.',
    'Related topic: `new_issue` and the candidate open issue touch the same area or command, but report distinct symptoms, causes, or requested changes.',
    'Likely duplicate: `new_issue` and the candidate open issue describe the same underlying bug, root cause, or feature request.',
  ]),
  sameRootCauseCriteria: Object.freeze({
    true: 'Both issues describe the same underlying bug, error condition, or requested capability, even if worded differently.',
    false: 'The issues describe different defects, different error conditions, or distinct feature requests.',
  }),
  sameComponentCriteria: Object.freeze({
    true: 'Both issues affect the same CLI command, TUI view, platform/OS path, workflow, or subsystem.',
    false: 'The issues affect different commands, subsystems, or unrelated areas of the project.',
  }),
});

// ---------------------------------------------------------------------------
// JSDoc typedefs
// ---------------------------------------------------------------------------

/**
 * @typedef {{
 *   id: string,
 *   name?: string,
 *   category?: string,
 *   vendor?: string,
 *   githubRepo?: string | null,
 *   skillRepo?: string | null,
 *   homepage?: string | null,
 *   description?: string,
 * }} CatalogEntryLike
 */

/**
 * @typedef {{
 *   id?: string,
 *   name?: string,
 *   category?: string,
 *   githubRepo?: string | null,
 *   homepage?: string | null,
 *   stars?: number,
 *   pushedAt?: string | null,
 *   description?: string,
 *   source?: string,
 * }} CandidateRepoLike
 */

/**
 * @typedef {{
 *   number: number,
 *   title: string,
 *   body?: string | null,
 *   labels?: Array<string | { name?: string }>,
 *   state?: string,
 *   html_url?: string,
 *   pull_request?: unknown,
 * }} IssueLike
 */

/**
 * @typedef {{
 *   id: string,
 *   text: string,
 *   titleText?: string,
 *   doc?: unknown,
 * }} Bm25Document
 */

/**
 * @typedef {{
 *   id: string,
 *   score: number,
 *   matchedTerms: string[],
 *   doc: unknown,
 * }} Bm25Hit
 */

/**
 * @typedef {{
 *   score: number,
 *   probabilities: Record<string, number>,
 *   confidence: number | null,
 * }} ParsedScoreAnswer
 */

/**
 * @typedef {{
 *   inputTokens: number,
 *   outputTokens: number,
 *   estUsd: number,
 * }} JevUsage
 */

/**
 * @typedef {{
 *   status: 'ok',
 *   body: Record<string, unknown>,
 *   latencyMs: number,
 * } | {
 *   status: 'skipped' | 'error',
 *   reason: string,
 *   latencyMs: number,
 * }} JevCallResult
 */

// ---------------------------------------------------------------------------
// Normalization & redaction helpers
// ---------------------------------------------------------------------------

/**
 * Strip control characters and collapse whitespace, capped at `maxLen`.
 * @param {unknown} value
 * @param {number} [maxLen]
 * @returns {string}
 */
export function cleanText(value, maxLen = 500) {
  const str = String(value ?? '')
    .replace(/\r\n|\r|\n|\t/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen).trimEnd();
}

/**
 * Normalize a GitHub `owner/repo` slug or GitHub repository URL to lowercase `owner/repo`.
 * Returns null if invalid.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeRepoSlug(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CTRL_CHAR_RE.test(trimmed)) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (u.username || u.password) return null;
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      if (host !== 'github.com') return null;
      const segs = u.pathname.split('/').filter(Boolean);
      if (segs.length < 2) return null;
      const owner = segs[0];
      const repo = segs[1].replace(/\.git$/i, '');
      if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(owner)) return null;
      if (!/^[a-z0-9._-]{1,100}$/i.test(repo) || repo === '.' || repo === '..') return null;
      return `${owner}/${repo}`.toLowerCase();
    } catch {
      return null;
    }
  }

  const clean = trimmed.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  const parts = clean.split('/');
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(owner)) return null;
  if (!/^[a-z0-9._-]{1,100}$/i.test(repo) || repo === '.' || repo === '..') return null;
  return `${owner}/${repo}`.toLowerCase();
}

/**
 * Normalize an HTTP(S) URL for deterministic identity matching:
 * lowercase host (without `www.`), drop default port, normalize path (drop trailing slash / `.git`),
 * ignore query/hash. Returns null for invalid or non-identifiable URLs.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeUrlForMatch(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CTRL_CHAR_RE.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password || !parsed.hostname) return null;

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  const port = parsed.port && parsed.port !== '443' && parsed.port !== '80' ? `:${parsed.port}` : '';
  const segs = parsed.pathname
    .split('/')
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  if (segs.length > 0) {
    segs[segs.length - 1] = segs[segs.length - 1].replace(/\.git$/i, '');
  }

  // Avoid matching bare generic hosting domains without a specific project path.
  const genericHosts = new Set(['github.com', 'gitlab.com', 'npmjs.com', 'pypi.org', 'crates.io']);
  if (genericHosts.has(host) && segs.length < 2) return null;

  const normPath = segs.length > 0 ? `/${segs.join('/')}` : '';
  return `${host}${port}${normPath}`;
}

/**
 * Normalize an entity name or title for deterministic equality comparison.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeEntityName(raw) {
  return cleanText(raw, 200)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Tokenize text into normalized lowercase terms for BM25 indexing and matching.
 * Splits camelCase, snake_case, kebab-case, and paths without catastrophic backtracking.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function tokenize(raw) {
  const input = String(raw ?? '');
  if (!input) return [];
  // Insert space at camelCase boundaries (linear-time single pass regex).
  const splitCamel = input.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const rawTokens = splitCamel.toLowerCase().split(/[^a-z0-9]+/);
  /** @type {string[]} */
  const out = [];
  for (const tok of rawTokens) {
    if (tok.length < 2) continue;
    if (STOP_WORDS.has(tok)) continue;
    if (/^\d+$/.test(tok) && tok.length > 5) continue;
    out.push(tok);
  }
  return out;
}

/**
 * Redact secrets, tokens, home paths, usernames, and hostnames before sending untrusted text
 * (especially GitHub issue bodies) to an external API.
 *
 * @param {unknown} text
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string, max?: number }} [opts]
 * @returns {string}
 */
export function redactExternalText(text, opts = {}) {
  const max = typeof opts.max === 'number' && opts.max > 0 ? opts.max : MAX_ISSUE_BODY_EXCERPT;
  const raw = String(text ?? '').replace(/\r\n|\r/g, '\n');
  const redacted = redactForIssue(raw, {
    secrets: opts.secrets,
    home: opts.home,
    user: opts.user,
    host: opts.host,
    max: Math.max(max * 2, 4096),
  });
  const normalized = redacted.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]+/g, ' ').trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max - 1).trimEnd()}…`;
}

// ---------------------------------------------------------------------------
// Okapi BM25 deterministic shortlister
// ---------------------------------------------------------------------------

/**
 * Score and rank documents against a query using standard Okapi BM25.
 * Pure and deterministic: never mutates caller inputs.
 *
 * @param {string} queryText
 * @param {Bm25Document[]} docs
 * @param {{ k1?: number, b?: number, limit?: number, minScore?: number }} [opts]
 * @returns {Bm25Hit[]}
 */
export function rankByBm25(queryText, docs, opts = {}) {
  if (!Array.isArray(docs) || docs.length === 0) return [];
  const queryTerms = [...new Set(tokenize(queryText))];
  if (queryTerms.length === 0) return [];

  const k1 = typeof opts.k1 === 'number' && opts.k1 > 0 ? opts.k1 : 1.5;
  const b = typeof opts.b === 'number' && opts.b >= 0 && opts.b <= 1 ? opts.b : 0.75;
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : docs.length;
  const minScore = typeof opts.minScore === 'number' && Number.isFinite(opts.minScore) ? opts.minScore : 0;

  const prepared = docs.map((d) => {
    // Repeat title/name text once to boost title matches deterministically.
    const combined = d.titleText ? `${d.titleText} ${d.titleText} ${d.text || ''}` : String(d.text || '');
    const tokens = tokenize(combined);
    /** @type {Map<string, number>} */
    const tf = new Map();
    for (const t of tokens) {
      tf.set(t, (tf.get(t) ?? 0) + 1);
    }
    return { id: String(d.id), doc: d.doc ?? d, tf, len: tokens.length };
  });

  const N = prepared.length;
  const totalLen = prepared.reduce((acc, d) => acc + d.len, 0);
  const avgdl = totalLen > 0 ? totalLen / N : 1;

  /** @type {Map<string, number>} */
  const df = new Map();
  for (const term of queryTerms) {
    let count = 0;
    for (const d of prepared) {
      if (d.tf.has(term)) count += 1;
    }
    df.set(term, count);
  }

  /** @type {Bm25Hit[]} */
  const scored = [];
  for (const d of prepared) {
    if (d.len === 0) continue;
    let score = 0;
    /** @type {string[]} */
    const matchedTerms = [];
    for (const term of queryTerms) {
      const freq = d.tf.get(term) ?? 0;
      if (freq === 0) continue;
      matchedTerms.push(term);
      const docFreq = df.get(term) ?? 0;
      // BM25+ style positive IDF floor so small corpora (N <= 5) still reward exact term hits.
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const denom = freq + k1 * (1 - b + b * (d.len / avgdl));
      score += idf * ((freq * (k1 + 1)) / denom);
    }
    if (matchedTerms.length > 0 && score >= minScore) {
      scored.push({
        id: d.id,
        score: Math.round(score * 10_000) / 10_000,
        matchedTerms,
        doc: d.doc,
      });
    }
  }

  scored.sort((a, bHit) => {
    if (bHit.score !== a.score) return bHit.score - a.score;
    if (bHit.matchedTerms.length !== a.matchedTerms.length) {
      return bHit.matchedTerms.length - a.matchedTerms.length;
    }
    return a.id < bHit.id ? -1 : a.id > bHit.id ? 1 : 0;
  });

  return scored.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Deterministic catalog matching & borderline shortlisting
// ---------------------------------------------------------------------------

/**
 * Flatten a `catalog/registry.json` object into a list of normalized catalog entry summaries.
 * @param {Record<string, unknown> | CatalogEntryLike[]} registryOrEntries
 * @returns {Array<{ id: string, name: string, category: string, vendor: string, githubRepo: string | null, homepage: string | null, description: string }>}
 */
export function flattenCatalogEntries(registryOrEntries) {
  /** @type {Array<{ id: string, name: string, category: string, vendor: string, githubRepo: string | null, homepage: string | null, description: string }>} */
  const out = [];
  const categories = ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses'];

  const pushEntry = (/** @type {any} */ entry, /** @type {string} */ fallbackCategory) => {
    if (!entry || typeof entry !== 'object') return;
    const id = cleanText(entry.id, 64);
    if (!id) return;
    const githubRepo =
      normalizeRepoSlug(entry.githubRepo) ||
      normalizeRepoSlug(entry.skillRepo) ||
      normalizeRepoSlug(entry.homepage);
    const homepage = typeof entry.homepage === 'string' && entry.homepage.trim() ? cleanText(entry.homepage, 300) : null;
    out.push({
      id,
      name: cleanText(entry.name || id, 100),
      category: cleanText(fallbackCategory || entry.category || 'utilities', 32).toLowerCase(),
      vendor: cleanText(entry.vendor || '', 80),
      githubRepo,
      homepage,
      description: cleanText(entry.description || '', MAX_CANDIDATE_DESC),
    });
  };

  if (Array.isArray(registryOrEntries)) {
    for (const entry of registryOrEntries) pushEntry(entry, String(entry?.category || 'utilities'));
    return out;
  }
  if (registryOrEntries && typeof registryOrEntries === 'object') {
    for (const cat of categories) {
      const list = registryOrEntries[cat];
      if (!Array.isArray(list)) continue;
      for (const entry of list) pushEntry(entry, cat);
    }
  }
  return out;
}

/**
 * Detect heuristic catalog noise signals on a candidate repo (used ONLY to flag borderline
 * candidates for Jev review, never to silently drop them).
 *
 * @param {CandidateRepoLike} candidate
 * @returns {string[]}
 */
export function detectCatalogNoiseSignals(candidate) {
  const combined = `${cleanText(candidate?.name, 100)} ${cleanText(candidate?.githubRepo, 120)} ${cleanText(candidate?.description, MAX_CANDIDATE_DESC)}`;
  /** @type {string[]} */
  const signals = [];
  for (const rule of NOISE_SIGNAL_PATTERNS) {
    if (rule.re.test(combined)) signals.push(rule.id);
  }
  const desc = cleanText(candidate?.description, MAX_CANDIDATE_DESC);
  if (desc.length < JEV_ALIGN_THRESHOLDS.catalogSparseDescChars) {
    signals.push('sparse-description');
  }
  return signals;
}

/**
 * Stage 1 deterministic URL/name/BM25 matching for a discovered catalog candidate.
 * Only borderline candidates (`needsJev: true`) should be forwarded to Jev.
 *
 * @param {CandidateRepoLike} candidate
 * @param {Array<{ id: string, name: string, category: string, vendor: string, githubRepo: string | null, homepage: string | null, description: string }>} catalogEntries
 * @param {{ shortlistLimit?: number, minBm25SingleTerm?: number, minBm25MultiTerm?: number }} [opts]
 */
export function matchCatalogCandidateDeterministic(candidate, catalogEntries, opts = {}) {
  const shortlistLimit = opts.shortlistLimit ?? JEV_ALIGN_THRESHOLDS.catalogShortlistLimit;
  const minBm25Single = opts.minBm25SingleTerm ?? JEV_ALIGN_THRESHOLDS.catalogMinBm25SingleTerm;
  const minBm25Multi = opts.minBm25MultiTerm ?? JEV_ALIGN_THRESHOLDS.catalogMinBm25MultiTerm;

  const candRepo = normalizeRepoSlug(candidate?.githubRepo) || normalizeRepoSlug(candidate?.homepage);
  const candHomepage = normalizeUrlForMatch(candidate?.homepage);
  const candName = normalizeEntityName(candidate?.name);
  const candId = cleanText(candidate?.id, 64).toLowerCase();
  const candCategory = cleanText(candidate?.category || 'utilities', 32).toLowerCase();

  // 1. Exact deterministic URL, repo slug, ID, or exact name+category match -> already_tracked.
  for (const entry of catalogEntries) {
    if (candRepo && entry.githubRepo && candRepo === entry.githubRepo) {
      return {
        classification: 'already_tracked',
        source: 'deterministic',
        matchedEntryId: entry.id,
        matchReason: 'exact_github_repo',
        needsJev: false,
        borderlineReasons: [],
        shortlist: [],
      };
    }
    const entryHomepage = normalizeUrlForMatch(entry.homepage);
    if (candHomepage && entryHomepage && candHomepage === entryHomepage) {
      return {
        classification: 'already_tracked',
        source: 'deterministic',
        matchedEntryId: entry.id,
        matchReason: 'exact_homepage_url',
        needsJev: false,
        borderlineReasons: [],
        shortlist: [],
      };
    }
    if (candId && entry.id.toLowerCase() === candId) {
      return {
        classification: 'already_tracked',
        source: 'deterministic',
        matchedEntryId: entry.id,
        matchReason: 'exact_entry_id',
        needsJev: false,
        borderlineReasons: [],
        shortlist: [],
      };
    }
    const entryName = normalizeEntityName(entry.name);
    if (candName && candName.length >= 4 && entryName === candName && entry.category === candCategory) {
      return {
        classification: 'already_tracked',
        source: 'deterministic',
        matchedEntryId: entry.id,
        matchReason: 'exact_name_category',
        needsJev: false,
        borderlineReasons: [],
        shortlist: [],
      };
    }
  }

  // 2. BM25 shortlist over existing catalog entries to find borderline entity-alignment pairs.
  const queryText = [
    cleanText(candidate?.name, 100),
    cleanText(candidate?.githubRepo, 120),
    cleanText(candidate?.homepage, 200),
    cleanText(candidate?.description, MAX_CANDIDATE_DESC),
  ]
    .filter(Boolean)
    .join(' ');

  const docs = catalogEntries.map((entry) => ({
    id: entry.id,
    titleText: `${entry.name} ${entry.id} ${entry.vendor} ${entry.githubRepo || ''}`,
    text: `${entry.homepage || ''} ${entry.description}`,
    doc: entry,
  }));

  const bm25Hits = rankByBm25(queryText, docs, { limit: shortlistLimit * 2 });
  const shortlist = bm25Hits
    .filter(
      (hit) =>
        (hit.matchedTerms.length >= 2 && hit.score >= minBm25Multi) ||
        (hit.matchedTerms.length === 1 && hit.score >= minBm25Single),
    )
    .slice(0, shortlistLimit)
    .map((hit) => ({
      entry: /** @type {typeof catalogEntries[number]} */ (hit.doc),
      bm25Score: hit.score,
      matchedTerms: hit.matchedTerms,
    }));

  const noiseSignals = detectCatalogNoiseSignals(candidate);
  /** @type {string[]} */
  const borderlineReasons = [];
  if (shortlist.length > 0) borderlineReasons.push('bm25_catalog_overlap');
  if (noiseSignals.length > 0) borderlineReasons.push(...noiseSignals.map((s) => `noise_signal:${s}`));

  if (borderlineReasons.length > 0) {
    return {
      classification: 'borderline',
      source: 'deterministic',
      matchedEntryId: shortlist[0]?.entry.id ?? null,
      matchReason: null,
      needsJev: true,
      borderlineReasons,
      shortlist,
    };
  }

  return {
    classification: 'new_candidate',
    source: 'deterministic',
    matchedEntryId: null,
    matchReason: 'no_overlap_or_noise_signal',
    needsJev: false,
    borderlineReasons: [],
    shortlist: [],
  };
}

// ---------------------------------------------------------------------------
// Deterministic duplicate issue matching & BM25 shortlisting
// ---------------------------------------------------------------------------

/**
 * Extract label names cleanly from GitHub issue label objects or strings.
 * @param {IssueLike['labels']} labels
 * @returns {string[]}
 */
export function extractLabelNames(labels) {
  if (!Array.isArray(labels)) return [];
  /** @type {string[]} */
  const out = [];
  for (const l of labels) {
    const name = typeof l === 'string' ? l : l && typeof l === 'object' ? l.name : '';
    const cleaned = cleanText(name, 64);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

/**
 * Strip common issue-title prefixes (e.g. `fix(cli): `, `[BUG] `) for exact-title matching.
 * @param {string} title
 * @returns {string}
 */
function normalizeIssueTitle(title) {
  const stripped = cleanText(title, 240)
    .replace(/^(?:\[[a-z0-9 _-]{1,24}\]\s*)+/i, '')
    .replace(/^(?:feat|fix|chore|docs|bug|perf|refactor|ci|test)(?:\([^)]{1,40}\))?:\s*/i, '');
  return normalizeEntityName(stripped);
}

/**
 * Stage 1 deterministic matching + BM25 shortlisting for open duplicate issue candidates.
 * Excludes self, pull requests, and closed issues. Exact title matches are surfaced
 * deterministically without spending a Jev call; borderline BM25 top-K candidates go to Jev.
 *
 * @param {IssueLike} newIssue
 * @param {IssueLike[]} openIssues
 * @param {{ shortlistLimit?: number, minBm25Score?: number, minExactTitleChars?: number }} [opts]
 */
export function shortlistDuplicateIssues(newIssue, openIssues, opts = {}) {
  const shortlistLimit = opts.shortlistLimit ?? JEV_ALIGN_THRESHOLDS.issueShortlistLimit;
  const minBm25Score = opts.minBm25Score ?? JEV_ALIGN_THRESHOLDS.issueMinBm25Score;
  const minExactTitleChars = opts.minExactTitleChars ?? JEV_ALIGN_THRESHOLDS.issueMinExactTitleChars;

  const eligible = (Array.isArray(openIssues) ? openIssues : []).filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (!Number.isInteger(item.number) || item.number <= 0) return false;
    if (item.number === newIssue?.number) return false;
    if (item.pull_request) return false;
    if (typeof item.state === 'string' && item.state.toLowerCase() !== 'open') return false;
    return true;
  });

  const newNormTitle = normalizeIssueTitle(newIssue?.title || '');
  /** @type {Array<{ issue: IssueLike, matchReason: string, bm25Score: number | null, matchedTerms: string[] }>} */
  const deterministicMatches = [];
  /** @type {IssueLike[]} */
  const remaining = [];

  for (const item of eligible) {
    const itemNormTitle = normalizeIssueTitle(item.title || '');
    if (newNormTitle.length >= minExactTitleChars && itemNormTitle === newNormTitle) {
      deterministicMatches.push({
        issue: item,
        matchReason: 'exact_normalized_title',
        bm25Score: null,
        matchedTerms: tokenize(newNormTitle),
      });
    } else {
      remaining.push(item);
    }
  }

  const queryText = [
    cleanText(newIssue?.title, 240),
    cleanText(newIssue?.title, 240),
    extractLabelNames(newIssue?.labels).join(' '),
    cleanText(newIssue?.body, MAX_ISSUE_BODY_EXCERPT),
  ]
    .filter(Boolean)
    .join(' ');

  const queryUniqueTerms = [...new Set(tokenize(queryText))];
  const minTerms = queryUniqueTerms.length <= 2 ? 1 : 2;

  const docs = remaining.map((item) => ({
    id: String(item.number),
    titleText: `${cleanText(item.title, 240)} ${extractLabelNames(item.labels).join(' ')}`,
    text: cleanText(item.body, MAX_ISSUE_BODY_EXCERPT),
    doc: item,
  }));

  const hits = rankByBm25(queryText, docs, { limit: shortlistLimit * 2, minScore: minBm25Score });
  const shortlist = hits
    .filter((h) => h.matchedTerms.length >= minTerms)
    .slice(0, shortlistLimit)
    .map((h) => ({
      issue: /** @type {IssueLike} */ (h.doc),
      bm25Score: h.score,
      matchedTerms: h.matchedTerms,
    }));

  return {
    deterministicMatches,
    shortlist,
    totalEvaluated: eligible.length,
    needsJev: shortlist.length > 0,
  };
}

// ---------------------------------------------------------------------------
// Jev request builders & response parsers
// ---------------------------------------------------------------------------

/**
 * Make a stable, descriptive state key for a catalog entry ID.
 * @param {string} id
 * @param {number} index
 * @returns {string}
 */
function catalogStateKey(id, index) {
  const safe = String(id || '').replace(/[^a-zA-Z0-9_]/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  return safe ? `entry_${index + 1}_${safe}` : `entry_${index + 1}`;
}

/**
 * Build a single batched Jev `jev-1.14.0` request for one borderline catalog candidate
 * and its shortlisted existing catalog entries (`Score` + field `Noul`s).
 *
 * @param {CandidateRepoLike} candidate
 * @param {Array<{ entry: { id: string, name: string, category: string, vendor: string, githubRepo: string | null, homepage: string | null, description: string }, bm25Score: number, matchedTerms: string[] }>} shortlist
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string }} [redactOpts]
 */
export function buildCatalogAlignRequest(candidate, shortlist = [], redactOpts = {}) {
  /** @type {Record<string, Record<string, unknown>>} */
  const existingEntries = {};
  /** @type {Record<string, Record<string, unknown>>} */
  const questions = {
    candidate_relevance: {
      type: JEV_CATALOG_QUESTIONS.candidateRelevance.type,
      instructions: JEV_CATALOG_QUESTIONS.candidateRelevance.instructions,
      criteria: [...JEV_CATALOG_QUESTIONS.candidateRelevance.criteria],
    },
    is_catalog_noise: {
      type: JEV_CATALOG_QUESTIONS.isCatalogNoise.type,
      instructions: JEV_CATALOG_QUESTIONS.isCatalogNoise.instructions,
      criteria: { ...JEV_CATALOG_QUESTIONS.isCatalogNoise.criteria },
    },
  };

  /** @type {Array<{ entryId: string, stateKey: string, scoreQ: string, sameProjectQ: string, sameIdentityQ: string }>} */
  const pairMap = [];

  for (let i = 0; i < shortlist.length; i += 1) {
    const { entry } = shortlist[i];
    const key = catalogStateKey(entry.id, i);
    existingEntries[key] = {
      id: entry.id,
      name: entry.name,
      category: entry.category,
      vendor: entry.vendor,
      github_repo: entry.githubRepo,
      homepage: entry.homepage,
      description: entry.description,
    };

    const scoreQ = `pair_${i + 1}_alignment`;
    const sameProjectQ = `pair_${i + 1}_same_project`;
    const sameIdentityQ = `pair_${i + 1}_same_identity`;

    questions[scoreQ] = {
      type: 'score',
      instructions: `How closely does \`candidate\` align with the existing catalog entry \`existing_entries.${key}\`?`,
      criteria: [...JEV_CATALOG_QUESTIONS.pairAlignmentCriteria],
    };
    questions[sameProjectQ] = {
      type: 'noul',
      instructions: `Do \`candidate\` and \`existing_entries.${key}\` represent the same upstream software project or tool?`,
      criteria: { ...JEV_CATALOG_QUESTIONS.pairSameProjectCriteria },
    };
    questions[sameIdentityQ] = {
      type: 'noul',
      instructions: `Do the name, repository owner/slug, or homepage fields of \`candidate\` and \`existing_entries.${key}\` identify the same product or vendor offering?`,
      criteria: { ...JEV_CATALOG_QUESTIONS.pairSameIdentityCriteria },
    };

    pairMap.push({ entryId: entry.id, stateKey: key, scoreQ, sameProjectQ, sameIdentityQ });
  }

  /** @type {Record<string, unknown>} */
  const state = {
    candidate: {
      name: cleanText(candidate?.name, 100),
      category: cleanText(candidate?.category || 'utilities', 32).toLowerCase(),
      github_repo: cleanText(candidate?.githubRepo || '', 120),
      homepage: cleanText(candidate?.homepage || '', 240),
      stars: typeof candidate?.stars === 'number' && Number.isFinite(candidate.stars) ? Math.trunc(candidate.stars) : null,
      source: cleanText(candidate?.source || 'github-search', 48),
      description: redactExternalText(candidate?.description || '', { ...redactOpts, max: MAX_CANDIDATE_DESC }),
    },
  };
  if (shortlist.length > 0) {
    state.existing_entries = existingEntries;
  }

  return {
    request: {
      model: JEV_MODEL,
      state,
      questions,
    },
    pairMap,
  };
}

/**
 * Build a single batched Jev `jev-1.14.0` request to re-rank shortlisted open-issue duplicate
 * candidates against a newly opened issue (`Score` + field `Noul`s per candidate pair).
 *
 * @param {IssueLike} newIssue
 * @param {Array<{ issue: IssueLike, bm25Score: number, matchedTerms: string[] }>} shortlist
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string }} [redactOpts]
 */
export function buildIssueDuplicateRequest(newIssue, shortlist, redactOpts = {}) {
  /** @type {Record<string, Record<string, unknown>>} */
  const candidates = {};
  /** @type {Record<string, Record<string, unknown>>} */
  const questions = {};
  /** @type {Array<{ number: number, stateKey: string, scoreQ: string, sameRootCauseQ: string, sameComponentQ: string }>} */
  const pairMap = [];

  for (const item of shortlist) {
    const num = item.issue.number;
    const key = `issue_${num}`;
    candidates[key] = {
      number: num,
      title: redactExternalText(item.issue.title || '', { ...redactOpts, max: 240 }),
      labels: extractLabelNames(item.issue.labels),
      body_excerpt: redactExternalText(item.issue.body || '', { ...redactOpts, max: MAX_ISSUE_BODY_EXCERPT }),
    };

    const scoreQ = `${key}_dup_score`;
    const sameRootCauseQ = `${key}_same_root_cause`;
    const sameComponentQ = `${key}_same_component`;

    questions[scoreQ] = {
      type: 'score',
      instructions: `How likely is it that \`new_issue\` is a duplicate of the existing open issue \`candidates.${key}\`?`,
      criteria: [...JEV_ISSUE_QUESTIONS.dupScoreCriteria],
    };
    questions[sameRootCauseQ] = {
      type: 'noul',
      instructions: `Do \`new_issue\` and \`candidates.${key}\` describe the same underlying bug, root cause, or feature request?`,
      criteria: { ...JEV_ISSUE_QUESTIONS.sameRootCauseCriteria },
    };
    questions[sameComponentQ] = {
      type: 'noul',
      instructions: `Do \`new_issue\` and \`candidates.${key}\` affect the same CLI command, TUI view, platform, workflow, or subsystem?`,
      criteria: { ...JEV_ISSUE_QUESTIONS.sameComponentCriteria },
    };

    pairMap.push({ number: num, stateKey: key, scoreQ, sameRootCauseQ, sameComponentQ });
  }

  return {
    request: {
      model: JEV_MODEL,
      state: {
        new_issue: {
          number: newIssue.number,
          title: redactExternalText(newIssue.title || '', { ...redactOpts, max: 240 }),
          labels: extractLabelNames(newIssue.labels),
          body_excerpt: redactExternalText(newIssue.body || '', { ...redactOpts, max: MAX_ISSUE_BODY_EXCERPT }),
        },
        candidates,
      },
      questions,
    },
    pairMap,
  };
}

/**
 * Validate and extract a Jev `score` answer.
 * @param {unknown} raw
 * @param {number} expectedLevels
 * @returns {ParsedScoreAnswer | null}
 */
export function parseScoreAnswer(raw, expectedLevels = 3) {
  const ans = /** @type {any} */ (raw);
  if (!ans || typeof ans !== 'object' || ans.type !== 'score') return null;
  if (typeof ans.score !== 'number' || !Number.isFinite(ans.score)) return null;
  if (ans.score < 0 || ans.score > expectedLevels - 1 + 1e-6) return null;
  if (!ans.probabilities || typeof ans.probabilities !== 'object') return null;
  /** @type {Record<string, number>} */
  const probabilities = {};
  for (let lvl = 0; lvl < expectedLevels; lvl += 1) {
    const key = String(lvl);
    const p = ans.probabilities[key];
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) return null;
    probabilities[key] = p;
  }
  const confidence =
    typeof ans.confidence === 'number' && Number.isFinite(ans.confidence) && ans.confidence >= 0 && ans.confidence <= 1
      ? ans.confidence
      : null;
  return { score: ans.score, probabilities, confidence };
}

/**
 * Validate and extract a Jev `noul` answer.
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parseNoulAnswer(raw) {
  const ans = /** @type {any} */ (raw);
  if (!ans || typeof ans !== 'object' || ans.type !== 'noul') return null;
  if (typeof ans.noul !== 'number' || !Number.isFinite(ans.noul) || ans.noul < 0 || ans.noul > 1) return null;
  return ans.noul;
}

/**
 * Extract token usage and estimated USD cost from a Jev API response body.
 * @param {unknown} body
 * @returns {JevUsage}
 */
export function parseJevUsage(body) {
  const b = /** @type {any} */ (body);
  const inputRaw = Number(b?.usage?.input_tokens);
  const outputRaw = Number(b?.usage?.output_tokens);
  const inputTokens = Number.isFinite(inputRaw) && inputRaw >= 0 ? Math.trunc(inputRaw) : 0;
  const outputTokens = Number.isFinite(outputRaw) && outputRaw >= 0 ? Math.trunc(outputRaw) : 0;
  const estUsd = Math.round(((inputTokens / 1_000_000) * JEV_USD_PER_MTOK) * 1e8) / 1e8;
  return { inputTokens, outputTokens, estUsd };
}

// ---------------------------------------------------------------------------
// Bounded HTTPS-only Jev HTTP transport (fail-open, strict timeout)
// ---------------------------------------------------------------------------

/**
 * Validate the Jev endpoint URL: requires HTTPS (or HTTP strictly on loopback for local tests),
 * and rejects embedded credentials or control characters.
 *
 * @param {string} endpoint
 * @returns {string | null}
 */
export function validateJevEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint.trim() || CTRL_CHAR_RE.test(endpoint)) return null;
  let parsed;
  try {
    parsed = new URL(endpoint.trim());
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) return null;
  return parsed.toString();
}

/**
 * Read a Fetch Response body safely with a hard byte limit.
 * @param {any} res
 * @param {number} maxBytes
 * @returns {Promise<{ ok: true, text: string } | { ok: false, reason: string }>}
 */
async function readResponseTextBounded(res, maxBytes = MAX_RESPONSE_BYTES) {
  const lenHdr = res?.headers?.get?.('content-length');
  if (lenHdr !== null && lenHdr !== undefined) {
    const declared = Number(lenHdr);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel?.();
      } catch {
        // Ignore cancel failure
      }
      return { ok: false, reason: 'response_too_large' };
    }
  }

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    /** @type {Buffer[]} */
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value)
          ? value
          : value instanceof Uint8Array
            ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
            : Buffer.from(value);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel failure
          }
          return { ok: false, reason: 'response_too_large' };
        }
        chunks.push(buf);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore release failure
      }
    }
    return { ok: true, text: Buffer.concat(chunks, totalBytes).toString('utf8') };
  }

  if (typeof res?.text === 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { ok: false, reason: 'response_too_large' };
    }
    return { ok: true, text };
  }

  if (typeof res?.json === 'function') {
    const data = await res.json();
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { ok: false, reason: 'response_too_large' };
    }
    return { ok: true, text };
  }

  return { ok: false, reason: 'malformed_response' };
}

/**
 * Send one batched `POST /v1/systemone` request to Jev.
 * Strictly fail-open: never throws; never follows redirects with Authorization headers.
 *
 * @param {object} request
 * @param {{ apiKey?: string, endpoint?: string, fetchImpl?: typeof fetch, timeoutMs?: number, maxResponseBytes?: number }} [opts]
 * @returns {Promise<JevCallResult>}
 */
export async function callJevSystemOne(request, opts = {}) {
  const apiKey = typeof opts.apiKey === 'string' ? opts.apiKey.trim() : '';
  if (!apiKey) return { status: 'skipped', reason: 'no_api_key', latencyMs: 0 };

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') return { status: 'error', reason: 'no_fetch', latencyMs: 0 };

  const endpoint = validateJevEndpoint(opts.endpoint ?? JEV_URL);
  if (!endpoint) return { status: 'error', reason: 'invalid_endpoint', latencyMs: 0 };

  const rawTimeout = opts.timeoutMs ?? JEV_TIMEOUT_MS;
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 1
      ? Math.min(Math.trunc(rawTimeout), MAX_TIMEOUT_MS)
      : JEV_TIMEOUT_MS;
  const maxBytes =
    typeof opts.maxResponseBytes === 'number' && Number.isFinite(opts.maxResponseBytes) && opts.maxResponseBytes > 0
      ? Math.trunc(opts.maxResponseBytes)
      : MAX_RESPONSE_BYTES;

  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);

  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = /** @type {any} */ (err)?.name;
    const isTimeout = name === 'TimeoutError' || name === 'AbortError';
    return { status: 'error', reason: isTimeout ? 'timeout' : 'network', latencyMs: elapsed() };
  }

  const status = Number(res?.status) || 0;
  if (status >= 300 && status < 400) {
    try {
      await res?.body?.cancel?.();
    } catch {
      // Ignore cancel failure
    }
    return { status: 'error', reason: 'redirect_blocked', latencyMs: elapsed() };
  }

  if (status !== 200) {
    try {
      await res?.body?.cancel?.();
    } catch {
      // Ignore cancel failure
    }
    return { status: 'error', reason: `http_${status}`, latencyMs: elapsed() };
  }

  let readRes;
  try {
    readRes = await readResponseTextBounded(res, maxBytes);
  } catch (err) {
    const name = /** @type {any} */ (err)?.name;
    const isTimeout = name === 'TimeoutError' || name === 'AbortError';
    return { status: 'error', reason: isTimeout ? 'timeout' : 'read_error', latencyMs: elapsed() };
  }
  if (!readRes.ok) {
    return { status: 'error', reason: readRes.reason, latencyMs: elapsed() };
  }

  let body;
  try {
    body = JSON.parse(readRes.text);
  } catch {
    return { status: 'error', reason: 'malformed_json', latencyMs: elapsed() };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 'error', reason: 'malformed_json', latencyMs: elapsed() };
  }

  return { status: 'ok', body: /** @type {Record<string, unknown>} */ (body), latencyMs: elapsed() };
}

// ---------------------------------------------------------------------------
// Decision truth tables & high-level entity-alignment orchestrators
// ---------------------------------------------------------------------------

/**
 * Evaluate a parsed Jev response for a borderline catalog candidate using explicit truth-table logic.
 *
 * @param {Record<string, unknown>} body
 * @param {Array<{ entryId: string, stateKey: string, scoreQ: string, sameProjectQ: string, sameIdentityQ: string }>} pairMap
 * @param {typeof JEV_ALIGN_THRESHOLDS} [thresholds]
 */
export function evaluateCatalogAlignResponse(body, pairMap, thresholds = JEV_ALIGN_THRESHOLDS) {
  const answers = /** @type {any} */ (body)?.answers;
  if (!answers || typeof answers !== 'object') return null;

  const relevance = parseScoreAnswer(answers.candidate_relevance, 3);
  const isNoise = parseNoulAnswer(answers.is_catalog_noise);
  if (!relevance || isNoise === null) return null;

  /** @type {Array<{ entryId: string, alignmentScore: number, topLevelProb: number, sameProjectNoul: number, sameIdentityNoul: number, trackedMatch: boolean }>} */
  const pairs = [];
  for (const pm of pairMap) {
    const align = parseScoreAnswer(answers[pm.scoreQ], 3);
    const sameProject = parseNoulAnswer(answers[pm.sameProjectQ]);
    const sameIdentity = parseNoulAnswer(answers[pm.sameIdentityQ]);
    if (!align || sameProject === null || sameIdentity === null) return null;

    const topProb = align.probabilities['2'] ?? 0;
    const trackedMatch =
      align.score >= thresholds.catalogTrackedMinScore &&
      topProb >= thresholds.catalogTrackedMinTopProb &&
      (sameProject >= thresholds.catalogTrackedMinNoul || sameIdentity >= thresholds.catalogTrackedMinNoul);

    pairs.push({
      entryId: pm.entryId,
      alignmentScore: align.score,
      topLevelProb: topProb,
      sameProjectNoul: sameProject,
      sameIdentityNoul: sameIdentity,
      trackedMatch,
    });
  }

  pairs.sort((a, b) => {
    if (b.alignmentScore !== a.alignmentScore) return b.alignmentScore - a.alignmentScore;
    if (b.sameProjectNoul !== a.sameProjectNoul) return b.sameProjectNoul - a.sameProjectNoul;
    return a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0;
  });

  const bestTracked = pairs.find((p) => p.trackedMatch) ?? null;
  let classification = 'borderline';
  let matchedEntryId = null;

  if (bestTracked) {
    classification = 'already_tracked';
    matchedEntryId = bestTracked.entryId;
  } else if (
    isNoise >= thresholds.catalogNoiseMinNoul ||
    (relevance.score <= thresholds.catalogNoiseMaxScore && (relevance.probabilities['0'] ?? 0) >= thresholds.catalogNoiseMinZeroProb)
  ) {
    classification = 'noise';
  } else if (relevance.score >= thresholds.catalogNewMinScore && isNoise <= thresholds.catalogNewMaxNoiseNoul) {
    classification = 'new_candidate';
  }

  return {
    classification,
    matchedEntryId,
    relevanceScore: relevance.score,
    relevanceProbabilities: relevance.probabilities,
    isNoiseNoul: isNoise,
    pairs,
    usage: parseJevUsage(body),
    model: typeof body.model === 'string' ? body.model : JEV_MODEL,
  };
}

/**
 * Align one discovered catalog candidate against existing `catalog/registry.json` entries.
 * Deterministic URL/name/BM25 matching runs first; only borderline candidates call Jev.
 * Always advisory and fail-open.
 *
 * @param {CandidateRepoLike} candidate
 * @param {Array<{ id: string, name: string, category: string, vendor: string, githubRepo: string | null, homepage: string | null, description: string }>} catalogEntries
 * @param {{ apiKey?: string, endpoint?: string, fetchImpl?: typeof fetch, timeoutMs?: number, redactOpts?: { secrets?: string[], home?: string, user?: string, host?: string } }} [opts]
 */
export async function alignCatalogCandidate(candidate, catalogEntries, opts = {}) {
  const det = matchCatalogCandidateDeterministic(candidate, catalogEntries);
  if (!det.needsJev) {
    return {
      candidateRepo: cleanText(candidate?.githubRepo || candidate?.name || 'unknown', 120),
      classification: det.classification,
      source: 'deterministic',
      matchedEntryId: det.matchedEntryId,
      matchReason: det.matchReason,
      borderlineReasons: [],
      shortlistIds: [],
      jev: { status: 'skipped', reason: 'deterministic_resolved', latencyMs: 0 },
    };
  }

  const { request, pairMap } = buildCatalogAlignRequest(candidate, det.shortlist, opts.redactOpts);
  const callRes = await callJevSystemOne(request, {
    apiKey: opts.apiKey,
    endpoint: opts.endpoint,
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs,
  });

  if (callRes.status !== 'ok') {
    return {
      candidateRepo: cleanText(candidate?.githubRepo || candidate?.name || 'unknown', 120),
      classification: 'borderline',
      source: 'deterministic_fail_open',
      matchedEntryId: det.matchedEntryId,
      matchReason: null,
      borderlineReasons: det.borderlineReasons,
      shortlistIds: det.shortlist.map((s) => s.entry.id),
      jev: { status: callRes.status, reason: callRes.reason, latencyMs: callRes.latencyMs },
    };
  }

  const parsed = evaluateCatalogAlignResponse(callRes.body, pairMap);
  if (!parsed) {
    return {
      candidateRepo: cleanText(candidate?.githubRepo || candidate?.name || 'unknown', 120),
      classification: 'borderline',
      source: 'deterministic_fail_open',
      matchedEntryId: det.matchedEntryId,
      matchReason: null,
      borderlineReasons: det.borderlineReasons,
      shortlistIds: det.shortlist.map((s) => s.entry.id),
      jev: { status: 'error', reason: 'malformed_answers', latencyMs: callRes.latencyMs },
    };
  }

  return {
    candidateRepo: cleanText(candidate?.githubRepo || candidate?.name || 'unknown', 120),
    classification: parsed.classification,
    source: 'jev',
    matchedEntryId: parsed.matchedEntryId,
    matchReason: parsed.matchedEntryId ? 'jev_entity_alignment' : null,
    borderlineReasons: det.borderlineReasons,
    shortlistIds: det.shortlist.map((s) => s.entry.id),
    jev: {
      status: 'ok',
      model: parsed.model,
      latencyMs: callRes.latencyMs,
      relevanceScore: parsed.relevanceScore,
      isNoiseNoul: parsed.isNoiseNoul,
      pairs: parsed.pairs,
      usage: parsed.usage,
    },
  };
}

/**
 * Align an array of discovered candidates with bounded concurrency and aggregated telemetry.
 * Strictly advisory: preserves every candidate in the returned report without dropping any.
 *
 * @param {CandidateRepoLike[]} candidates
 * @param {Record<string, unknown> | CatalogEntryLike[]} registryOrEntries
 * @param {{ apiKey?: string, endpoint?: string, fetchImpl?: typeof fetch, timeoutMs?: number, concurrency?: number, redactOpts?: { secrets?: string[], home?: string, user?: string, host?: string } }} [opts]
 */
export async function alignCatalogCandidates(candidates, registryOrEntries, opts = {}) {
  const safeCandidates = Array.isArray(candidates) ? candidates : [];
  const entries = flattenCatalogEntries(registryOrEntries);
  const limit = Number.isInteger(opts.concurrency) && opts.concurrency > 0 ? opts.concurrency : DEFAULT_CONCURRENCY;

  /** @type {Array<Awaited<ReturnType<typeof alignCatalogCandidate>>>} */
  const results = Array.from({ length: safeCandidates.length });
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < safeCandidates.length) {
      const i = nextIdx++;
      results[i] = await alignCatalogCandidate(safeCandidates[i], entries, opts);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, safeCandidates.length) }, worker));

  const totals = {
    candidates: results.length,
    deterministicResolved: 0,
    borderlineSentToJev: 0,
    jevSucceeded: 0,
    jevFailedOpen: 0,
    alreadyTracked: 0,
    newCandidate: 0,
    noise: 0,
    borderline: 0,
    jevInputTokens: 0,
    jevOutputTokens: 0,
    jevEstUsd: 0,
    jevLatencyMs: 0,
  };

  for (const r of results) {
    if (r.source === 'deterministic') totals.deterministicResolved += 1;
    else {
      totals.borderlineSentToJev += 1;
      if (r.jev.status === 'ok') {
        totals.jevSucceeded += 1;
        const u = /** @type {any} */ (r.jev).usage;
        if (u) {
          totals.jevInputTokens += u.inputTokens;
          totals.jevOutputTokens += u.outputTokens;
          totals.jevEstUsd += u.estUsd;
        }
      } else {
        totals.jevFailedOpen += 1;
      }
      totals.jevLatencyMs += r.jev.latencyMs || 0;
    }

    if (r.classification === 'already_tracked') totals.alreadyTracked += 1;
    else if (r.classification === 'new_candidate') totals.newCandidate += 1;
    else if (r.classification === 'noise') totals.noise += 1;
    else totals.borderline += 1;
  }
  totals.jevEstUsd = Math.round(totals.jevEstUsd * 1e8) / 1e8;

  return {
    schemaVersion: 1,
    model: JEV_MODEL,
    advisoryOnly: true,
    totals,
    results,
  };
}

/**
 * Evaluate a batched Jev response for shortlisted open-issue duplicate candidates.
 *
 * @param {Record<string, unknown>} body
 * @param {Array<{ number: number, stateKey: string, scoreQ: string, sameRootCauseQ: string, sameComponentQ: string }>} pairMap
 * @param {Map<number, { issue: IssueLike, bm25Score: number, matchedTerms: string[] }>} shortlistByNumber
 * @param {typeof JEV_ALIGN_THRESHOLDS} [thresholds]
 */
export function evaluateIssueDuplicateResponse(body, pairMap, shortlistByNumber, thresholds = JEV_ALIGN_THRESHOLDS) {
  const answers = /** @type {any} */ (body)?.answers;
  if (!answers || typeof answers !== 'object') return null;

  /** @type {Array<{
   *   number: number,
   *   title: string,
   *   htmlUrl: string | null,
   *   source: 'jev',
   *   bm25Score: number,
   *   matchedTerms: string[],
   *   dupScore: number,
   *   topLevelProb: number,
   *   sameRootCauseNoul: number,
   *   sameComponentNoul: number,
   *   combinedScore: number,
   *   likelyDuplicate: boolean,
   * }>} */
  const ranked = [];

  for (const pm of pairMap) {
    const dup = parseScoreAnswer(answers[pm.scoreQ], 3);
    const sameRootCause = parseNoulAnswer(answers[pm.sameRootCauseQ]);
    const sameComponent = parseNoulAnswer(answers[pm.sameComponentQ]);
    if (!dup || sameRootCause === null || sameComponent === null) return null;

    const entry = shortlistByNumber.get(pm.number);
    if (!entry) continue;

    const topProb = dup.probabilities['2'] ?? 0;
    const normDup = dup.score / 2;
    const combinedScore = Math.round((0.5 * normDup + 0.35 * sameRootCause + 0.15 * sameComponent) * 10_000) / 10_000;
    const likelyDuplicate =
      dup.score >= thresholds.issueDupMinScore &&
      topProb >= thresholds.issueDupMinTopProb &&
      sameRootCause >= thresholds.issueDupMinRootCauseNoul &&
      sameComponent >= thresholds.issueDupMinComponentNoul;

    ranked.push({
      number: pm.number,
      title: cleanText(entry.issue.title, 200),
      htmlUrl: typeof entry.issue.html_url === 'string' ? entry.issue.html_url : null,
      source: 'jev',
      bm25Score: entry.bm25Score,
      matchedTerms: entry.matchedTerms,
      dupScore: dup.score,
      topLevelProb: topProb,
      sameRootCauseNoul: sameRootCause,
      sameComponentNoul: sameComponent,
      combinedScore,
      likelyDuplicate,
    });
  }

  ranked.sort((a, b) => {
    if (b.combinedScore !== a.combinedScore) return b.combinedScore - a.combinedScore;
    if (b.dupScore !== a.dupScore) return b.dupScore - a.dupScore;
    if (b.bm25Score !== a.bm25Score) return b.bm25Score - a.bm25Score;
    return a.number - b.number;
  });

  return {
    ranked,
    usage: parseJevUsage(body),
    model: typeof body.model === 'string' ? body.model : JEV_MODEL,
  };
}

/**
 * Re-rank top open-issue BM25 candidates for a newly opened issue using Jev (`jev-1.14.0`).
 * Deterministic exact title + BM25 shortlisting runs first; only shortlisted borderline issues
 * are sent to Jev in a single batched request. Strictly advisory and fail-open.
 *
 * @param {IssueLike} newIssue
 * @param {IssueLike[]} openIssues
 * @param {{ apiKey?: string, endpoint?: string, fetchImpl?: typeof fetch, timeoutMs?: number, shortlistLimit?: number, maxAdvisoryLinks?: number, redactOpts?: { secrets?: string[], home?: string, user?: string, host?: string } }} [opts]
 */
export async function rankDuplicateIssues(newIssue, openIssues, opts = {}) {
  const maxLinks = opts.maxAdvisoryLinks ?? JEV_ALIGN_THRESHOLDS.issueMaxAdvisoryLinks;
  const stage1 = shortlistDuplicateIssues(newIssue, openIssues, {
    shortlistLimit: opts.shortlistLimit,
  });

  const deterministicLinks = stage1.deterministicMatches.map((m) => ({
    number: m.issue.number,
    title: cleanText(m.issue.title, 200),
    htmlUrl: typeof m.issue.html_url === 'string' ? m.issue.html_url : null,
    source: /** @type {'deterministic'} */ ('deterministic'),
    matchReason: m.matchReason,
    bm25Score: null,
    matchedTerms: m.matchedTerms,
    dupScore: null,
    topLevelProb: null,
    sameRootCauseNoul: null,
    sameComponentNoul: null,
    combinedScore: 1,
    likelyDuplicate: true,
  }));

  if (!stage1.needsJev) {
    return {
      schemaVersion: 1,
      model: JEV_MODEL,
      advisoryOnly: true,
      issueNumber: newIssue.number,
      totalOpenIssuesEvaluated: stage1.totalEvaluated,
      shortlistCount: 0,
      jev: { status: 'skipped', reason: 'no_bm25_candidates', latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0, estUsd: 0 } },
      candidates: deterministicLinks,
      likelyDuplicates: deterministicLinks.slice(0, maxLinks),
    };
  }

  const { request, pairMap } = buildIssueDuplicateRequest(newIssue, stage1.shortlist, opts.redactOpts);
  const callRes = await callJevSystemOne(request, {
    apiKey: opts.apiKey,
    endpoint: opts.endpoint,
    fetchImpl: opts.fetchImpl,
    timeoutMs: opts.timeoutMs,
  });

  const bm25Fallback = stage1.shortlist.map((s) => ({
    number: s.issue.number,
    title: cleanText(s.issue.title, 200),
    htmlUrl: typeof s.issue.html_url === 'string' ? s.issue.html_url : null,
    source: /** @type {'bm25_fail_open'} */ ('bm25_fail_open'),
    matchReason: 'bm25_shortlist_only',
    bm25Score: s.bm25Score,
    matchedTerms: s.matchedTerms,
    dupScore: null,
    topLevelProb: null,
    sameRootCauseNoul: null,
    sameComponentNoul: null,
    combinedScore: 0,
    likelyDuplicate: false,
  }));

  if (callRes.status !== 'ok') {
    return {
      schemaVersion: 1,
      model: JEV_MODEL,
      advisoryOnly: true,
      issueNumber: newIssue.number,
      totalOpenIssuesEvaluated: stage1.totalEvaluated,
      shortlistCount: stage1.shortlist.length,
      jev: { status: callRes.status, reason: callRes.reason, latencyMs: callRes.latencyMs, usage: { inputTokens: 0, outputTokens: 0, estUsd: 0 } },
      candidates: [...deterministicLinks, ...bm25Fallback],
      // Fail-open: never surface unverified BM25-only candidates as likely duplicates.
      likelyDuplicates: deterministicLinks.slice(0, maxLinks),
    };
  }

  const shortlistByNumber = new Map(stage1.shortlist.map((s) => [s.issue.number, s]));
  const parsed = evaluateIssueDuplicateResponse(callRes.body, pairMap, shortlistByNumber);
  if (!parsed) {
    return {
      schemaVersion: 1,
      model: JEV_MODEL,
      advisoryOnly: true,
      issueNumber: newIssue.number,
      totalOpenIssuesEvaluated: stage1.totalEvaluated,
      shortlistCount: stage1.shortlist.length,
      jev: { status: 'error', reason: 'malformed_answers', latencyMs: callRes.latencyMs, usage: { inputTokens: 0, outputTokens: 0, estUsd: 0 } },
      candidates: [...deterministicLinks, ...bm25Fallback],
      likelyDuplicates: deterministicLinks.slice(0, maxLinks),
    };
  }

  const allCandidates = [...deterministicLinks, ...parsed.ranked];
  const likelyDuplicates = allCandidates.filter((c) => c.likelyDuplicate).slice(0, maxLinks);

  return {
    schemaVersion: 1,
    model: parsed.model,
    advisoryOnly: true,
    issueNumber: newIssue.number,
    totalOpenIssuesEvaluated: stage1.totalEvaluated,
    shortlistCount: stage1.shortlist.length,
    jev: { status: 'ok', reason: null, latencyMs: callRes.latencyMs, usage: parsed.usage },
    candidates: allCandidates,
    likelyDuplicates,
  };
}

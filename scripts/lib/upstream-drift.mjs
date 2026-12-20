// Live upstream drift checks for the catalog (#724). Pure Node built-ins, no runtime deps.
// Classification: a *finding* is definitive drift (404, moved repo, unparseable version, missing
// SKILL.md). An *inconclusive* subject hit a rate limit, timeout, or 5xx and is never reported as drift.
import { setTimeout as sleep } from 'node:timers/promises';
import { redactForIssue } from './bug-filer.mjs';

export const REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_DELAY_MS = 300;
export const JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-1.14.0';
export const JEV_TIMEOUT_MS = 10_000;
export const JEV_MIN_CONFIDENCE = 0.8;
export const JEV_SUPPRESS_CONFIDENCE = 0.85;
export const JEV_MAX_RELEASE_NOTES_CHARS = 8_000;
export const JEV_MAX_RESPONSE_BYTES = 256 * 1024;
export const DRIFT_JEV_MODE_ENV = 'HM_DRIFT_JEV_MODE';
export const TYPESAFE_API_KEY_ENV = 'TYPESAFE_API_KEY';
export const DRIFT_JEV_MODES = Object.freeze(['off', 'shadow', 'filter']);
export const RELEASE_RELEVANCE_LABELS = Object.freeze([
  'cli_flag_or_install_breaking',
  'config_or_auth_path_change',
  'new_binary_or_pkg_manager',
  'irrelevant_feature_or_docs',
]);
export const RELEVANT_RELEASE_LABELS = Object.freeze([
  'cli_flag_or_install_breaking',
  'config_or_auth_path_change',
  'new_binary_or_pkg_manager',
]);
export const IRRELEVANT_RELEASE_LABEL = 'irrelevant_feature_or_docs';
export const RELEASE_NOTES_FINDING_KIND = 'release-notes';
export const HARD_DRIFT_KINDS = Object.freeze(new Set([
  'npm-missing',
  'npm-invalid-name',
  'pypi-missing',
  'repo-invalid-name',
  'github-missing',
  'github-moved',
  'github-archived',
  'github-no-release',
  'version-unparseable',
  'skill-selector-missing',
  'skill-selector-conflict',
  'skill-selector-invalid',
  'endpoint-broken',
  'doctor-rule-stale',
  'doctor-rule-invalid-date',
]));
// Question wording lives here only so it can be audited and tuned in one place.
export const DRIFT_JEV_QUESTIONS = Object.freeze({
  release_relevance: Object.freeze({
    type: 'choice',
    instructions: 'Classify the upstream release notes in `release_notes` for `subject` by their highest-impact change affecting a CLI harness manager.',
    criteria: Object.freeze({
      cli_flag_or_install_breaking: 'The release notes describe a breaking change to CLI flags, commands, subcommands, exit codes, stdin/stdout contracts, install scripts, or package download URLs.',
      config_or_auth_path_change: 'The release notes describe a change to config file paths, config format or schema, MCP/rules/skills/hooks directories, environment variable names, credential files, or authentication/login paths.',
      new_binary_or_pkg_manager: 'The release notes introduce a new or renamed CLI binary, add a new package manager distribution channel (such as Homebrew, winget, npm, PyPI, or scoop), or drop support for an existing package manager.',
      irrelevant_feature_or_docs: 'The release notes cover only general product features, UI or TUI polish, model or prompt updates, internal refactors, routine bug fixes unrelated to CLI/install/config/auth/packaging, or documentation changes.',
    }),
  }),
  affects_harness_integration: Object.freeze({
    type: 'noul',
    instructions: 'Do `release_notes` describe any breaking CLI, install, binary, package manager, config path, or auth path change that could break an external harness manager?',
    criteria: Object.freeze({
      true: 'The release notes mention breaking CLI flags or commands, changed install scripts or URLs, renamed binaries, added or removed package managers, or moved config, MCP, skills, or authentication paths.',
      false: 'The release notes cover only UI tweaks, docs, model updates, internal refactors, or additive features that leave CLI invocation, installation, binary names, config paths, and auth paths unchanged.',
    }),
  }),
});
const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const CTRL_KEEP_WS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const CTRL_ALL_RE = /[\x00-\x1f\x7f-\x9f]+/g;
const EXTRA_SECRET_TOKEN_RE = /\b(?:ts|sk|api|key)_[A-Za-z0-9_-]{8,}\b/gi;
const BEARER_TOKEN_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const TYPESAFE_KEY_ASSIGN_RE = /(TYPESAFE_API_KEY\s*[:=]\s*)[^\s,;'"`]+/gi;
const SEMVER_RE = /^v?(\d+(?:\.\d+){0,3})(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const SELECTOR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REGISTRY_CATEGORIES = ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses'];
export const NODE_DIST_URL = 'https://nodejs.org/dist/index.json';

/**
 * Entries whose version is intentionally not resolved. Key: `<id>`, value: documented reason.
 * Entries with `latestSource.type === 'none'` are exempt without being listed here.
 * @type {Record<string, string>}
 */
export const VERSION_EXEMPTIONS = Object.freeze({
  'util-zoekt': 'Zoekt installs via go install at @latest and publishes no GitHub releases.',
});

/** @param {unknown} v */
export function isParseableVersion(v) {
  return typeof v === 'string' && SEMVER_RE.test(v.trim());
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const isValidRepo = (s) => REPO_RE.test(s) && !s.includes('..') && !s.endsWith('.');
const isValidSelector = (s) => SELECTOR_RE.test(s) && s.length <= 64 && !s.endsWith('.') && !s.includes('..');

/**
 * Build the deduplicated list of upstream checks for catalog entries.
 * @param {{ registry: any, harnesses: any[], exemptions?: Record<string,string> }} input
 * @returns {{ kind: string, subject: string, ids: string[], expectVersion: boolean, selectors?: string[], selectorIds?: Record<string, string[]> }[]}
 */
export function collectTargets({ registry, harnesses, exemptions = VERSION_EXEMPTIONS }) {
  /** @type {Map<string, any>} */
  const map = new Map();
  const add = (kind, subject, id, expectVersion = false, selector = null) => {
    if (!subject) return;
    const key = `${kind}:${subject.toLowerCase()}`;
    const t = map.get(key) || { kind, subject, ids: [], expectVersion: false, selectors: [], selectorIds: Object.create(null) };
    if (!t.ids.includes(id)) t.ids.push(id);
    if (expectVersion && !exemptions[id]) t.expectVersion = true;
    if (selector) {
      if (!t.selectors.includes(selector)) t.selectors.push(selector);
      const prev = Object.hasOwn(t.selectorIds, selector) ? t.selectorIds[selector] : [];
      t.selectorIds[selector] = [...new Set([...prev, id])];
    }
    map.set(key, t);
  };
  for (const h of harnesses || []) {
    const src = h?.latestSource;
    const type = src?.type;
    const ghReleaseRepo = type === 'github' ? str(src.repo) : null;
    if (type === 'npm') add('npm', str(src.pkg), h.id, true);
    else if (type === 'pypi') add('pypi', str(src.pkg), h.id, true);
    else if (ghReleaseRepo) add('github-release', ghReleaseRepo, h.id, true);
    for (const p of h?.npmPackages || []) add('npm', str(p), h.id);
    const ghRepo = str(h?.githubRepo);
    if (ghRepo && (!ghReleaseRepo || ghRepo.toLowerCase() !== ghReleaseRepo.toLowerCase())) {
      add('github-repo', ghRepo, h.id);
    }
  }
  for (const cat of REGISTRY_CATEGORIES) {
    for (const e of registry?.[cat] || []) {
      if (!e?.id) continue;
      const npm = str(e.npmPkg);
      add('npm', npm, e.id, cat === 'utilities' || cat === 'mcps' || cat === 'lsps');
      for (const p of e.npmPackages || []) add('npm', str(p), e.id);
      const repo = str(e.githubRepo);
      // Utilities with no npm package resolve their version from GitHub releases (src/utilities.js).
      if (repo && cat === 'utilities' && !npm) add('github-release', repo, e.id, true);
      else add('github-repo', repo, e.id);
      // Match the installer's skillRepo/skillSelector rules: reject extra `@`, trailing `@`, invalid explicit
      // selectors, and conflicting inline vs explicit selectors without tainting sibling entries on the repo.
      const rawSkillRepo = str(e.skillRepo);
      if (rawSkillRepo) {
        const atIdx = rawSkillRepo.indexOf('@');
        const hasExplicit = e.skillSelector !== undefined && e.skillSelector !== null;
        const explicit = str(e.skillSelector);
        if (atIdx !== -1 && (rawSkillRepo.indexOf('@', atIdx + 1) !== -1 || !str(rawSkillRepo.slice(atIdx + 1)))) {
          add('skill-repo', rawSkillRepo, e.id);
        } else {
          const skillRepo = atIdx === -1 ? rawSkillRepo : str(rawSkillRepo.slice(0, atIdx));
          const inline = atIdx === -1 ? null : str(rawSkillRepo.slice(atIdx + 1));
          if (!skillRepo) add('skill-repo', rawSkillRepo, e.id);
          else if (hasExplicit && !explicit) add('skill-selector-invalid', skillRepo, e.id);
          else if (inline && explicit && inline !== explicit) add('skill-selector-conflict', skillRepo, e.id);
          else add('skill-repo', skillRepo, e.id, false, explicit || inline);
        }
      }
    }
  }
  return [...map.values()];
}

/**
 * Rate-limited, timeout-bound HTTP client. Credentials go to api.github.com only.
 * @param {{ fetchImpl?: typeof fetch, delayMs?: number, githubToken?: string|null, sleepFn?: (ms:number)=>Promise<unknown> }} [opts]
 */
export function createHttp({ fetchImpl = fetch, delayMs = DEFAULT_DELAY_MS, githubToken = null, sleepFn = (ms) => sleep(ms) } = {}) {
  const lastByHost = new Map();
  /** @type {Map<string, number>} hosts blocked by a rate limit until this ms timestamp (Infinity = rest of run) */
  const blocked = new Map();

  /** @param {string} url @returns {Promise<{status:number, data:any, headers?:Headers, error?:string, rateLimited?:boolean}>} */
  async function getJson(url) {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.username || u.password) throw new Error(`Refusing non-https or credentialed URL: ${u.origin}`);
    if (blocked.has(u.host)) return { status: 0, data: null, error: 'host rate-limited earlier in this run', rateLimited: true };
    const headers = { accept: 'application/json', 'user-agent': 'hm-upstream-drift-monitor' };
    if (u.host === 'api.github.com') {
      headers.accept = 'application/vnd.github+json';
      headers['x-github-api-version'] = '2022-11-28';
      if (githubToken) headers.authorization = `Bearer ${githubToken}`;
    }
    let lastError = 'request failed';
    for (let attempt = 0; attempt < 2; attempt++) {
      const wait = (lastByHost.get(u.host) ?? 0) + delayMs - Date.now();
      if (wait > 0) await sleepFn(wait);
      lastByHost.set(u.host, Date.now());
      try {
        const res = await fetchImpl(u.href, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: 'follow' });
        if (res.status === 429 || (res.status === 403 && (await limited(res)))) {
          blocked.set(u.host, Number.POSITIVE_INFINITY);
          return { status: res.status, data: null, headers: res.headers, error: `HTTP ${res.status} rate limit`, rateLimited: true };
        }
        if (res.status >= 500) { lastError = `HTTP ${res.status}`; continue; }
        let data = null;
        if (res.ok) data = await res.json(); // a body failure throws and is retried as a network error
        return { status: res.status, data, headers: res.headers };
      } catch (err) {
        lastError = err?.name === 'TimeoutError' ? 'timeout' : `network error: ${err?.code || err?.name || 'unknown'}`;
      }
    }
    return { status: 0, data: null, error: lastError };
  }

  async function limited(res) {
    if (res.headers.get('x-ratelimit-remaining') === '0' || res.headers.has('retry-after')) return true;
    return /rate limit|abuse/i.test(await res.clone().text().catch(() => ''));
  }
  return { getJson, _blocked: blocked };
}

/** @typedef {{ label: string|null, confidence: number|null, relevant: boolean, suppressed: boolean, wouldSuppress: boolean, uncertain: boolean, failOpen: boolean, status: 'ok'|'skipped'|'error', reason: string, model: string, tag: string }} FindingRelevance */
/** @typedef {{ kind:string, subject:string, ids:string[], detail:string, tag?:string, releaseName?:string, releaseNotes?:string, relevance?: FindingRelevance }} Finding */
/** @typedef {{ subject:string, reason:string, kinds:string[] }} Inconclusive */
/** @typedef {{ subject:string, ids:string[], tag:string, releaseName:string, releaseNotes:string }} UpstreamReleaseInfo */

/**
 * Parse HM_DRIFT_JEV_MODE strictly to 'off' | 'shadow' | 'filter' (default 'off').
 * @param {unknown} raw
 * @returns {'off'|'shadow'|'filter'}
 */
export function parseDriftJevMode(raw) {
  if (typeof raw !== 'string') return 'off';
  const norm = raw.trim().toLowerCase();
  if (norm === 'shadow' || norm === 'filter' || norm === 'off') return norm;
  return 'off';
}

/**
 * Read HM_DRIFT_JEV_MODE from an environment object.
 * @param {Record<string, string|undefined>} [env]
 * @returns {'off'|'shadow'|'filter'}
 */
export function resolveDriftJevMode(env = process.env) {
  return parseDriftJevMode(env?.[DRIFT_JEV_MODE_ENV]);
}

/**
 * Sanitize short untrusted single-line text (tags, release titles, details).
 * @param {unknown} value
 * @param {number} [maxLen]
 * @returns {string}
 */
function sanitizeShortText(value, maxLen = 120) {
  const cleaned = String(value ?? '').replace(ANSI_ESCAPE_RE, '').replace(CTRL_ALL_RE, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/**
 * Bound and redact upstream release notes before sending them to Jev.
 * Strips ANSI/control characters, redacts credentials/tokens/home paths/user/host, and caps length.
 * @param {unknown} rawNotes
 * @param {{ maxChars?: number, secrets?: string[], home?: string, user?: string, host?: string }} [opts]
 * @returns {{ text: string, truncated: boolean, originalChars: number }}
 */
export function summarizeReleaseNotes(rawNotes, { maxChars = JEV_MAX_RELEASE_NOTES_CHARS, secrets = [], home, user, host } = {}) {
  const raw = String(rawNotes ?? '');
  const originalChars = raw.length;
  if (!raw.trim()) return { text: '', truncated: false, originalChars: 0 };
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : JEV_MAX_RELEASE_NOTES_CHARS;
  const normalized = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n|\r/g, '\n')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(CTRL_KEEP_WS_RE, '');
  let redacted = redactForIssue(normalized, {
    secrets,
    max: Number.MAX_SAFE_INTEGER,
    ...(home !== undefined ? { home } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(host !== undefined ? { host } : {}),
  });
  redacted = redacted
    .replace(BEARER_TOKEN_RE, 'Bearer [REDACTED]')
    .replace(TYPESAFE_KEY_ASSIGN_RE, '$1[REDACTED]')
    .replace(EXTRA_SECRET_TOKEN_RE, '[REDACTED]')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!redacted) return { text: '', truncated: false, originalChars };
  const truncated = redacted.length > limit || originalChars > 64 * 1024;
  const text = redacted.length > limit
    ? (limit <= 1 ? redacted.slice(0, limit) : `${redacted.slice(0, limit - 1)}…`)
    : redacted;
  return { text, truncated, originalChars };
}

/**
 * Build the POST https://api.typesafe.ai/v1/systemone payload for one upstream release.
 * @param {{ subject?: string, ids?: string[], tag?: string, releaseName?: string, releaseNotes?: string, kind?: string, detail?: string }} entry
 * @param {{ model?: string, maxChars?: number, secrets?: string[], redactOpts?: { home?: string, user?: string, host?: string, secrets?: string[] } }} [opts]
 */
export function buildDriftJevRequest(entry, { model = JEV_MODEL, maxChars = JEV_MAX_RELEASE_NOTES_CHARS, secrets = [], redactOpts = {} } = {}) {
  const combinedSecrets = [...(redactOpts.secrets || []), ...secrets];
  const mergedRedact = { ...redactOpts, secrets: combinedSecrets };
  const notes = summarizeReleaseNotes(entry?.releaseNotes ?? '', { ...mergedRedact, maxChars });
  const releaseName = summarizeReleaseNotes(entry?.releaseName ?? '', { ...mergedRedact, maxChars: 240 }).text;
  const detail = summarizeReleaseNotes(entry?.detail ?? '', { ...mergedRedact, maxChars: 400 }).text;
  const request = {
    model,
    state: {
      subject: sanitizeShortText(entry?.subject ?? '', 120),
      catalog_ids: Array.isArray(entry?.ids) ? entry.ids.slice(0, 20).map((id) => sanitizeShortText(id, 64)).filter(Boolean) : [],
      drift_kind: sanitizeShortText(entry?.kind || RELEASE_NOTES_FINDING_KIND, 64),
      drift_detail: detail,
      release_tag: sanitizeShortText(entry?.tag ?? '', 64),
      release_name: releaseName,
      release_notes: notes.text,
    },
    questions: DRIFT_JEV_QUESTIONS,
  };
  return { request, notesTruncated: notes.truncated, notesChars: notes.text.length };
}

/**
 * Validate and extract the Jev release-relevance Choice (+ optional companion Noul).
 * Returns null when the response body does not conform to the expected schema.
 * @param {unknown} body
 * @returns {{ label: string, confidence: number, probabilities: Record<string, number>, affectsIntegration: number|null, model: string, inputTokens: number, outputTokens: number } | null}
 */
export function parseDriftJevResponse(body) {
  const b = /** @type {any} */ (body);
  if (!b || typeof b !== 'object' || Array.isArray(b)) return null;
  const rel = b.answers && typeof b.answers === 'object' && !Array.isArray(b.answers) ? b.answers.release_relevance : null;
  if (!rel || typeof rel !== 'object' || rel.type !== 'choice' || !RELEASE_RELEVANCE_LABELS.includes(rel.choice)) return null;
  if (!rel.probabilities || typeof rel.probabilities !== 'object' || Array.isArray(rel.probabilities)) return null;
  /** @type {Record<string, number>} */
  const probabilities = {};
  let sum = 0;
  for (const label of RELEASE_RELEVANCE_LABELS) {
    if (Object.hasOwn(rel.probabilities, label)) {
      const p = rel.probabilities[label];
      if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1) return null;
      probabilities[label] = p;
      sum += p;
    } else {
      probabilities[label] = 0;
    }
  }
  if (!Object.hasOwn(rel.probabilities, rel.choice)) return null;
  if (sum < 0.95 || sum > 1.05) return null;
  const confidence = probabilities[rel.choice];
  for (const label of RELEASE_RELEVANCE_LABELS) {
    if (probabilities[label] > confidence + 1e-6) return null;
  }

  let affectsIntegration = null;
  if (Object.hasOwn(b.answers, 'affects_harness_integration') && b.answers.affects_harness_integration !== undefined) {
    const noulAns = b.answers.affects_harness_integration;
    if (!noulAns || typeof noulAns !== 'object' || noulAns.type !== 'noul' || typeof noulAns.noul !== 'number' || !Number.isFinite(noulAns.noul) || noulAns.noul < 0 || noulAns.noul > 1) {
      return null;
    }
    affectsIntegration = noulAns.noul;
  }

  const inTok = Number(b.usage?.input_tokens);
  const outTok = Number(b.usage?.output_tokens);
  return {
    label: rel.choice,
    confidence,
    probabilities,
    affectsIntegration,
    model: typeof b.model === 'string' && b.model.trim() ? sanitizeShortText(b.model, 64) : JEV_MODEL,
    inputTokens: Number.isSafeInteger(inTok) && inTok >= 0 ? inTok : 0,
    outputTokens: Number.isSafeInteger(outTok) && outTok >= 0 ? outTok : 0,
  };
}

/**
 * Decision table mapping a Jev classification + mode + thresholds to relevance/suppression.
 * Invariants:
 *  - Hard structural drift is never suppressed.
 *  - Shadow mode never suppresses.
 *  - Missing key, errors, timeouts, truncated notes, or uncertain confidence (<0.8) fail open to relevant.
 *  - Filter mode suppresses ONLY high-confidence (>=0.85) irrelevant_feature_or_docs on untruncated notes.
 * @param {{ status: 'ok'|'skipped'|'error', label?: string|null, confidence?: number|null, affectsIntegration?: number|null, notesTruncated?: boolean, reason?: string }} classification
 * @param {{ mode?: 'off'|'shadow'|'filter', minConfidence?: number, suppressConfidence?: number, isHardDrift?: boolean }} [opts]
 */
export function evaluateRelevanceDecision(classification, { mode = 'shadow', minConfidence = JEV_MIN_CONFIDENCE, suppressConfidence = JEV_SUPPRESS_CONFIDENCE, isHardDrift = false } = {}) {
  const effectiveMode = parseDriftJevMode(mode);
  if (effectiveMode === 'off') {
    return { relevant: true, suppressed: false, wouldSuppress: false, uncertain: false, failOpen: false, reason: 'mode_off' };
  }
  if (!classification || classification.status !== 'ok' || typeof classification.label !== 'string' || typeof classification.confidence !== 'number' || !Number.isFinite(classification.confidence)) {
    return { relevant: true, suppressed: false, wouldSuppress: false, uncertain: true, failOpen: true, reason: classification?.reason || 'fail_open' };
  }
  if (isHardDrift) {
    const uncertain = classification.confidence < minConfidence;
    return { relevant: true, suppressed: false, wouldSuppress: false, uncertain, failOpen: uncertain, reason: 'hard_drift_never_suppressed' };
  }
  if (classification.label !== IRRELEVANT_RELEASE_LABEL) {
    const uncertain = classification.confidence < minConfidence;
    return { relevant: true, suppressed: false, wouldSuppress: false, uncertain, failOpen: uncertain, reason: uncertain ? 'uncertain_confidence_fail_open' : 'relevant_label' };
  }
  if (classification.notesTruncated) {
    return { relevant: true, suppressed: false, wouldSuppress: false, uncertain: true, failOpen: true, reason: 'truncated_notes_fail_open' };
  }
  if (classification.confidence < minConfidence) {
    return { relevant: true, suppressed: false, wouldSuppress: false, uncertain: true, failOpen: true, reason: 'uncertain_confidence_fail_open' };
  }
  if (typeof classification.affectsIntegration === 'number' && classification.affectsIntegration >= 0.5) {
    return { relevant: true, suppressed: false, wouldSuppress: false, uncertain: true, failOpen: true, reason: 'companion_noul_relevant_fail_open' };
  }
  if (classification.confidence < suppressConfidence) {
    return { relevant: true, suppressed: false, wouldSuppress: false, uncertain: true, failOpen: true, reason: 'below_suppress_threshold' };
  }
  if (effectiveMode === 'filter') {
    return { relevant: false, suppressed: true, wouldSuppress: true, uncertain: false, failOpen: false, reason: 'filtered_irrelevant' };
  }
  return { relevant: false, suppressed: false, wouldSuppress: true, uncertain: false, failOpen: false, reason: 'shadow_irrelevant' };
}

/**
 * Cancel an unread fetch response body safely so the underlying socket is released.
 * @param {any} res
 */
async function cancelResponseBody(res) {
  try {
    if (res?.body && typeof res.body.cancel === 'function') {
      await res.body.cancel();
    }
  } catch {
    // Ignore stream cancellation errors on already-closed or stub responses.
  }
}

/**
 * Read a bounded JSON response body without allocating unbounded memory.
 * @param {any} res
 * @param {number} maxBytes
 * @returns {Promise<{ ok: true, data: unknown } | { ok: false, reason: 'response_too_large'|'malformed_json' }>}
 */
async function readBoundedJson(res, maxBytes) {
  const declared = Number(res?.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await cancelResponseBody(res);
    return { ok: false, reason: 'response_too_large' };
  }
  try {
    if (res?.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of res.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buf.length;
        if (bytes > maxBytes) {
          await cancelResponseBody(res);
          return { ok: false, reason: 'response_too_large' };
        }
        chunks.push(buf);
      }
      return { ok: true, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
    }
    if (typeof res?.text === 'function') {
      const text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false, reason: 'response_too_large' };
      return { ok: true, data: JSON.parse(text) };
    }
    if (typeof res?.json === 'function') {
      return { ok: true, data: await res.json() };
    }
  } catch {
    return { ok: false, reason: 'malformed_json' };
  }
  return { ok: false, reason: 'malformed_json' };
}

/**
 * Classify one upstream release note via Jev (`POST https://api.typesafe.ai/v1/systemone`, 10s timeout).
 * Never throws; all errors, timeouts, and missing keys fail open (`relevant: true, suppressed: false`).
 * @param {{ subject?: string, ids?: string[], tag?: string, releaseName?: string, releaseNotes?: string, kind?: string, detail?: string }} entry
 * @param {{ mode?: 'off'|'shadow'|'filter', apiKey?: string, fetchImpl?: typeof fetch, endpoint?: string, model?: string, timeoutMs?: number, maxChars?: number, minConfidence?: number, suppressConfidence?: number, isHardDrift?: boolean, redactOpts?: { home?: string, user?: string, host?: string, secrets?: string[] } }} [opts]
 */
export async function classifyReleaseNotes(entry, {
  mode = 'shadow',
  apiKey = '',
  fetchImpl = globalThis.fetch,
  endpoint = JEV_ENDPOINT,
  model = JEV_MODEL,
  timeoutMs = JEV_TIMEOUT_MS,
  maxChars = JEV_MAX_RELEASE_NOTES_CHARS,
  minConfidence = JEV_MIN_CONFIDENCE,
  suppressConfidence = JEV_SUPPRESS_CONFIDENCE,
  isHardDrift = false,
  redactOpts = {},
} = {}) {
  const effectiveMode = parseDriftJevMode(mode);
  const base = {
    subject: sanitizeShortText(entry?.subject ?? '', 120),
    ids: Array.isArray(entry?.ids) ? entry.ids.map((id) => sanitizeShortText(id, 64)).filter(Boolean) : [],
    tag: sanitizeShortText(entry?.tag ?? '', 64),
    releaseName: sanitizeShortText(entry?.releaseName ?? '', 160),
    mode: effectiveMode,
    model,
    label: /** @type {string|null} */ (null),
    confidence: /** @type {number|null} */ (null),
    probabilities: /** @type {Record<string, number>|null} */ (null),
    affectsIntegration: /** @type {number|null} */ (null),
    latencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    notesTruncated: false,
  };

  const finalize = (status, reason, extra = {}) => {
    const decision = evaluateRelevanceDecision({
      status,
      label: extra.label ?? null,
      confidence: extra.confidence ?? null,
      affectsIntegration: extra.affectsIntegration ?? null,
      notesTruncated: Boolean(extra.notesTruncated),
      reason,
    }, {
      mode: effectiveMode,
      minConfidence,
      suppressConfidence,
      isHardDrift,
    });
    return { ...base, ...extra, status, ...decision };
  };

  if (effectiveMode === 'off') return finalize('skipped', 'mode_off');
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key) return finalize('skipped', 'no_api_key');
  if (typeof fetchImpl !== 'function') return finalize('error', 'no_fetch');

  let parsedUrl;
  try {
    parsedUrl = new URL(endpoint);
  } catch {
    return finalize('error', 'invalid_endpoint');
  }
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
    return finalize('error', 'invalid_endpoint');
  }

  const built = buildDriftJevRequest(entry, { model, maxChars, secrets: [key], redactOpts });
  if (!built.request.state.release_notes && !built.request.state.release_name) {
    return finalize('skipped', 'empty_release_notes', { notesTruncated: built.notesTruncated });
  }

  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : JEV_TIMEOUT_MS;
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  const controller = new AbortController();
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  let timedOut = false;

  const work = (async () => {
    const res = await fetchImpl(parsedUrl.href, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(built.request),
      signal: controller.signal,
      redirect: 'error',
    });
    if (!res || res.status !== 200) {
      await cancelResponseBody(res);
      controller.abort();
      return { kind: 'http_error', status: Number(res?.status) || 0 };
    }
    const parsedBody = await readBoundedJson(res, JEV_MAX_RESPONSE_BYTES);
    if (!parsedBody.ok) {
      if (parsedBody.reason === 'response_too_large') controller.abort();
      return { kind: 'body_error', reason: parsedBody.reason };
    }
    const parsed = parseDriftJevResponse(parsedBody.data);
    if (!parsed) return { kind: 'body_error', reason: 'invalid_schema' };
    return { kind: 'ok', parsed };
  })();
  // Prevent unhandled rejection if timeout settles the race before the underlying fetch rejects.
  work.catch(() => {});

  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('timeout'));
      resolve({ kind: 'timeout' });
    }, effectiveTimeoutMs);
  });

  let outcome;
  try {
    outcome = await Promise.race([work, timeoutPromise]);
  } catch (err) {
    const name = /** @type {any} */ (err)?.name;
    const isTimeout = timedOut || controller.signal.aborted || name === 'TimeoutError' || name === 'AbortError';
    return finalize('error', isTimeout ? 'timeout' : 'network_error', { latencyMs: elapsed(), notesTruncated: built.notesTruncated });
  } finally {
    if (timer !== null) clearTimeout(timer);
  }

  const latencyMs = elapsed();
  if (outcome.kind === 'timeout') {
    return finalize('error', 'timeout', { latencyMs, notesTruncated: built.notesTruncated });
  }
  if (outcome.kind === 'http_error') {
    return finalize('error', `http_${outcome.status}`, { latencyMs, notesTruncated: built.notesTruncated });
  }
  if (outcome.kind === 'body_error') {
    return finalize('error', outcome.reason, { latencyMs, notesTruncated: built.notesTruncated });
  }
  const { parsed } = outcome;
  return finalize('ok', 'classified', {
    label: parsed.label,
    confidence: parsed.confidence,
    probabilities: parsed.probabilities,
    affectsIntegration: parsed.affectsIntegration,
    model: parsed.model,
    inputTokens: parsed.inputTokens,
    outputTokens: parsed.outputTokens,
    latencyMs,
    notesTruncated: built.notesTruncated,
  });
}

/**
 * Compact relevance metadata attached to findings for JSON reports and issue formatting.
 * @param {Awaited<ReturnType<typeof classifyReleaseNotes>>} c
 * @param {boolean} [forceUnsuppressed]
 * @returns {FindingRelevance}
 */
function toFindingRelevance(c, forceUnsuppressed = false) {
  return {
    label: c.label,
    confidence: c.confidence,
    relevant: forceUnsuppressed ? true : c.relevant,
    suppressed: forceUnsuppressed ? false : c.suppressed,
    wouldSuppress: forceUnsuppressed ? false : c.wouldSuppress,
    uncertain: c.uncertain,
    failOpen: c.failOpen,
    status: c.status,
    reason: forceUnsuppressed && c.suppressed ? 'hard_drift_never_suppressed' : c.reason,
    model: c.model,
    tag: c.tag,
  };
}

/**
 * Summarize an array of release-relevance classifications.
 * @param {'off'|'shadow'|'filter'} mode
 * @param {Awaited<ReturnType<typeof classifyReleaseNotes>>[]} items
 * @param {{ minConfidence?: number, suppressConfidence?: number, model?: string }} [opts]
 */
export function summarizeRelevanceStats(mode, items, { minConfidence = JEV_MIN_CONFIDENCE, suppressConfidence = JEV_SUPPRESS_CONFIDENCE, model = JEV_MODEL } = {}) {
  const list = Array.isArray(items) ? items : [];
  return {
    mode,
    model,
    minConfidence,
    suppressConfidence,
    evaluated: list.length,
    relevant: list.filter((r) => r.relevant).length,
    suppressed: list.filter((r) => r.suppressed).length,
    wouldSuppress: list.filter((r) => r.wouldSuppress).length,
    failOpen: list.filter((r) => r.failOpen).length,
  };
}

/**
 * Classify and optionally filter drift/release entries according to HM_DRIFT_JEV_MODE.
 * - `off`: returns entries untouched without calling Jev.
 * - `shadow`: attaches relevance metadata and keeps every entry (never suppresses).
 * - `filter`: suppresses ONLY high-confidence (>=0.85) irrelevant_feature_or_docs release entries;
 *   hard structural drift, breaking CLI/install/config/auth/binary releases, uncertain (<0.85),
 *   and errors/missing keys all fail open and are kept.
 * @param {Finding[]} entries
 * @param {{ mode?: 'off'|'shadow'|'filter', apiKey?: string, fetchImpl?: typeof fetch, endpoint?: string, model?: string, timeoutMs?: number, maxChars?: number, minConfidence?: number, suppressConfidence?: number, log?: (m:string)=>void, redactOpts?: { home?: string, user?: string, host?: string, secrets?: string[] } }} [opts]
 */
export async function applyReleaseRelevanceFilter(entries, {
  mode = 'off',
  apiKey = '',
  fetchImpl = globalThis.fetch,
  endpoint = JEV_ENDPOINT,
  model = JEV_MODEL,
  timeoutMs = JEV_TIMEOUT_MS,
  maxChars = JEV_MAX_RELEASE_NOTES_CHARS,
  minConfidence = JEV_MIN_CONFIDENCE,
  suppressConfidence = JEV_SUPPRESS_CONFIDENCE,
  log = () => {},
  redactOpts = {},
} = {}) {
  const effectiveMode = parseDriftJevMode(mode);
  const list = Array.isArray(entries) ? entries : [];
  if (effectiveMode === 'off') {
    return {
      mode: effectiveMode,
      kept: [...list],
      suppressed: [],
      releaseRelevance: [],
      summary: summarizeRelevanceStats(effectiveMode, [], { minConfidence, suppressConfidence, model }),
    };
  }
  const kept = [];
  const suppressed = [];
  const releaseRelevance = [];
  for (const entry of list) {
    const hasNotes = Boolean(
      (typeof entry?.releaseNotes === 'string' && entry.releaseNotes.trim())
      || (entry?.kind === RELEASE_NOTES_FINDING_KIND && typeof entry?.releaseName === 'string' && entry.releaseName.trim()),
    );
    if (!hasNotes) {
      kept.push(entry);
      continue;
    }
    const isHardDrift = Boolean(entry?.kind && HARD_DRIFT_KINDS.has(entry.kind));
    const c = await classifyReleaseNotes(entry, {
      mode: effectiveMode,
      apiKey,
      fetchImpl,
      endpoint,
      model,
      timeoutMs,
      maxChars,
      minConfidence,
      suppressConfidence,
      isHardDrift,
      redactOpts,
    });
    releaseRelevance.push(c);
    const tagged = { ...entry, relevance: toFindingRelevance(c, isHardDrift) };
    log(`[upstream-drift] jev-relevance ${c.subject}${c.tag ? ` (${c.tag})` : ''}: ${c.status === 'ok' ? `${c.label} confidence=${c.confidence.toFixed(2)} relevant=${c.relevant} suppressed=${c.suppressed}` : `fail-open (${c.reason})`}`);
    if (c.suppressed && !isHardDrift) suppressed.push(tagged);
    else kept.push(tagged);
  }
  return {
    mode: effectiveMode,
    kept,
    suppressed,
    releaseRelevance,
    summary: summarizeRelevanceStats(effectiveMode, releaseRelevance, { minConfidence, suppressConfidence, model }),
  };
}

/**
 * Run one target. Resolves to `{ findings, inconclusive, release }` for that subject.
 * @returns {Promise<{ findings: Finding[], inconclusive: { reason: string, kinds: string[] }|null, release: UpstreamReleaseInfo|null }>}
 */
async function checkTarget(t, http, tree, { collectReleaseNotes = false } = {}) {
  const out = { findings: [], inconclusive: null, release: null };
  const fail = (kind, detail) => out.findings.push({ kind, subject: t.subject, ids: t.ids, detail });
  const unsure = (r, kinds) => { out.inconclusive = { reason: r.error || `HTTP ${r.status}`, kinds }; return out; };
  const encodeRepo = (repo) => repo.split('/').map(encodeURIComponent).join('/');
  const captureRelease = (data) => {
    if (!collectReleaseNotes || !data || typeof data !== 'object') return;
    const tag = sanitizeShortText(data.tag_name ?? '', 64);
    const releaseName = sanitizeShortText(data.name ?? '', 160);
    const releaseNotes = typeof data.body === 'string' ? data.body : '';
    if (releaseNotes.trim() || releaseName) {
      out.release = { subject: t.subject, ids: t.ids, tag, releaseName, releaseNotes };
    }
  };

  if (t.kind === 'skill-selector-conflict') { fail('skill-selector-conflict', 'Inline and explicit skill selectors conflict'); return out; }
  if (t.kind === 'skill-selector-invalid') { fail('skill-selector-invalid', 'Explicit skill selector is empty or invalid'); return out; }
  if (t.kind === 'npm') {
    if (!NPM_NAME_RE.test(t.subject)) { fail('npm-invalid-name', 'Package name is not a valid npm name'); return out; }
    const r = await http.getJson(`https://registry.npmjs.org/${encodeURIComponent(t.subject).replaceAll('%40', '@')}/latest`);
    if (r.status === 404) fail('npm-missing', 'Package not found on the npm registry');
    else if (r.status !== 200) return unsure(r, t.expectVersion ? ['npm-missing', 'version-unparseable'] : ['npm-missing']);
    else if (t.expectVersion && !isParseableVersion(r.data?.version)) fail('version-unparseable', 'npm `latest` has no parseable version');
    return out;
  }
  if (t.kind === 'pypi') {
    const r = await http.getJson(`https://pypi.org/pypi/${encodeURIComponent(t.subject)}/json`);
    if (r.status === 404) fail('pypi-missing', 'Package not found on PyPI');
    else if (r.status !== 200) return unsure(r, t.expectVersion ? ['pypi-missing', 'version-unparseable'] : ['pypi-missing']);
    else if (t.expectVersion && !isParseableVersion(r.data?.info?.version)) fail('version-unparseable', 'PyPI has no parseable version');
    return out;
  }
  if (!isValidRepo(t.subject)) { fail('repo-invalid-name', 'Repository is not an `owner/name` slug'); return out; }
  const repoPath = encodeRepo(t.subject);
  const repoRes = await http.getJson(`https://api.github.com/repos/${repoPath}`);
  if (repoRes.status === 404) { fail('github-missing', 'Repository not found (deleted, private, or renamed without redirect)'); return out; }
  if (repoRes.status !== 200) {
    const kinds = ['github-missing', 'github-moved', 'github-archived'];
    if (t.kind === 'github-release' && t.expectVersion) kinds.push('github-no-release', 'version-unparseable');
    if (collectReleaseNotes && (t.kind === 'github-release' || t.kind === 'github-repo')) kinds.push(RELEASE_NOTES_FINDING_KIND);
    if (t.kind === 'skill-repo' && t.selectors.length) kinds.push('skill-selector-missing');
    return unsure(repoRes, kinds);
  }
  const fullName = repoRes.data?.full_name;
  if (typeof fullName === 'string' && fullName.toLowerCase() !== t.subject.toLowerCase()) {
    fail('github-moved', `Repository moved to \`${isValidRepo(fullName) ? fullName : 'another repository'}\``);
  }
  if (repoRes.data?.archived === true) fail('github-archived', 'Repository is archived');
  if (t.kind === 'github-release' && t.expectVersion) {
    const rel = await http.getJson(`https://api.github.com/repos/${repoPath}/releases/latest`);
    if (rel.status === 404) fail('github-no-release', 'No latest GitHub release to read a version from');
    else if (rel.status !== 200) {
      const kinds = ['github-no-release', 'version-unparseable'];
      if (collectReleaseNotes) kinds.push(RELEASE_NOTES_FINDING_KIND);
      return unsure(rel, kinds);
    } else {
      captureRelease(rel.data);
      const tag = rel.data?.tag_name;
      // tmux uses a single lowercase patch letter (e.g. 3.8a) instead of a third number.
      const tmuxPatch = t.subject.toLowerCase() === 'tmux/tmux' && typeof tag === 'string' && /^\d+\.\d+[a-z]$/.test(tag);
      if (!tmuxPatch && !isParseableVersion(String(tag ?? '').replace(/^[^\d]*(?=\d)/, ''))) {
        fail('version-unparseable', 'Latest release tag has no parseable version');
      }
    }
  } else if (collectReleaseNotes && t.kind === 'github-repo' && repoRes.data?.archived !== true) {
    const rel = await http.getJson(`https://api.github.com/repos/${repoPath}/releases/latest`);
    if (rel.status === 200) captureRelease(rel.data);
    else if (rel.status !== 404) return unsure(rel, [RELEASE_NOTES_FINDING_KIND]);
  }
  if (t.kind === 'skill-repo' && t.selectors.length) {
    const names = await tree(t.subject, repoRes.data?.default_branch, repoPath);
    if (names.error) { out.inconclusive = { reason: names.error, kinds: ['skill-selector-missing'] }; return out; }
    for (const sel of t.selectors) {
      const ids = (t.selectorIds && Object.hasOwn(t.selectorIds, sel) ? t.selectorIds[sel] : null) || t.ids;
      const miss = (detail) => out.findings.push({ kind: 'skill-selector-missing', subject: t.subject, ids, detail });
      if (!isValidSelector(sel)) miss(`Selector \`${sel}\` is not a valid skill name`);
      else if (!hasSkill(names.paths, sel, t.subject)) miss(`No \`SKILL.md\` found for selector \`${sel}\``);
    }
  }
  return out;
}

/**
 * Does a repo tree contain `<anything>/<selector>/SKILL.md`, or a root `SKILL.md` for a repo named like the selector?
 * @param {string[]} paths @param {string} selector @param {string} repo
 */
export function hasSkill(paths, selector, repo) {
  const sel = selector.toLowerCase();
  const rootOk = repo.split('/')[1]?.toLowerCase() === sel;
  return paths.some((p) => {
    const lower = p.toLowerCase();
    return lower.endsWith(`/${sel}/skill.md`) || lower === `${sel}/skill.md` || (rootOk && lower === 'skill.md');
  });
}

/**
 * Run every check. Never throws for network trouble: that becomes `inconclusive`.
 * When `jevMode` is `'shadow'` or `'filter'`, classifies fetched GitHub release notes via Jev.
 * @param {{ targets: any[], http: ReturnType<typeof createHttp>, nodeDist?: boolean, log?: (m:string)=>void, jevMode?: 'off'|'shadow'|'filter'|string, typesafeApiKey?: string, fetchImpl?: typeof fetch, jevEndpoint?: string, jevTimeoutMs?: number, jevMaxChars?: number, jevMinConfidence?: number, jevSuppressConfidence?: number, redactOpts?: { home?: string, user?: string, host?: string, secrets?: string[] } }} p
 */
export async function runChecks({
  targets,
  http,
  nodeDist = true,
  log = () => {},
  jevMode = 'off',
  typesafeApiKey = '',
  fetchImpl = globalThis.fetch,
  jevEndpoint = JEV_ENDPOINT,
  jevTimeoutMs = JEV_TIMEOUT_MS,
  jevMaxChars = JEV_MAX_RELEASE_NOTES_CHARS,
  jevMinConfidence = JEV_MIN_CONFIDENCE,
  jevSuppressConfidence = JEV_SUPPRESS_CONFIDENCE,
  redactOpts = {},
}) {
  const mode = parseDriftJevMode(jevMode);
  const collectReleaseNotes = mode !== 'off';
  /** @type {Finding[]} */ const findings = [];
  /** @type {Inconclusive[]} */ const inconclusive = [];
  /** @type {Map<string, Finding>} */ const releaseCandidatesByKey = new Map();
  const trees = new Map();
  const tree = async (repo, branch, repoPath) => {
    const key = repo.toLowerCase();
    if (!trees.has(key)) {
      const r = await http.getJson(`https://api.github.com/repos/${repoPath}/git/trees/${encodeURIComponent(branch || 'HEAD')}?recursive=1`);
      if (r.status !== 200) trees.set(key, { error: r.error || `HTTP ${r.status}` });
      else if (r.data?.truncated) trees.set(key, { error: 'repository tree truncated' });
      else trees.set(key, { paths: (r.data?.tree || []).filter((n) => n.type === 'blob').map((n) => String(n.path)) });
    }
    return trees.get(key);
  };
  for (const t of targets) {
    const res = await checkTarget(t, http, tree, { collectReleaseNotes });
    if (collectReleaseNotes && res.release) {
      const relKey = `${res.release.subject.toLowerCase()}|${(res.release.tag || '').toLowerCase()}`;
      const existing = releaseCandidatesByKey.get(relKey);
      if (existing) {
        existing.ids = [...new Set([...existing.ids, ...res.release.ids])];
        if (!existing.releaseNotes && res.release.releaseNotes) existing.releaseNotes = res.release.releaseNotes;
        if (!existing.releaseName && res.release.releaseName) existing.releaseName = res.release.releaseName;
      } else {
        releaseCandidatesByKey.set(relKey, {
          kind: RELEASE_NOTES_FINDING_KIND,
          subject: res.release.subject,
          ids: [...new Set(res.release.ids)],
          detail: `Upstream release \`${res.release.tag || 'latest'}\` release notes`,
          tag: res.release.tag,
          releaseName: res.release.releaseName,
          releaseNotes: res.release.releaseNotes,
        });
      }
    }
    findings.push(...res.findings);
    if (res.inconclusive) inconclusive.push({ subject: t.subject, reason: res.inconclusive.reason, kinds: res.inconclusive.kinds });
    log(`[upstream-drift] ${t.kind} ${t.subject}: ${res.findings.length ? `${res.findings.length} finding(s)` : res.inconclusive ? `inconclusive (${res.inconclusive.reason})` : 'ok'}`);
  }
  if (nodeDist) {
    const r = await http.getJson(NODE_DIST_URL);
    if (r.status === 200 && Array.isArray(r.data) && r.data.some((e) => e?.lts && isParseableVersion(e.version))) {
      log('[upstream-drift] nodejs.org dist index: ok');
    } else if (r.status === 200 || r.status === 404) {
      findings.push({ kind: 'endpoint-broken', subject: NODE_DIST_URL, ids: ['node-runtime'], detail: 'Index has no LTS release with a parseable version' });
    } else inconclusive.push({ subject: NODE_DIST_URL, reason: r.error || `HTTP ${r.status}`, kinds: ['endpoint-broken'] });
  }
  const baseResult = { findings, inconclusive, checked: targets.length + (nodeDist ? 1 : 0) };
  if (!collectReleaseNotes) return baseResult;
  const filtered = await applyReleaseRelevanceFilter([...releaseCandidatesByKey.values()], {
    mode,
    apiKey: typesafeApiKey,
    fetchImpl,
    endpoint: jevEndpoint,
    timeoutMs: jevTimeoutMs,
    maxChars: jevMaxChars,
    minConfidence: jevMinConfidence,
    suppressConfidence: jevSuppressConfidence,
    log,
    redactOpts,
  });
  /** @type {Map<string, Awaited<ReturnType<typeof classifyReleaseNotes>>>} */
  const relevanceBySubject = new Map();
  for (const c of filtered.releaseRelevance) relevanceBySubject.set(c.subject.toLowerCase(), c);
  for (const f of findings) {
    const match = relevanceBySubject.get(f.subject.toLowerCase());
    if (match) f.relevance = toFindingRelevance(match, HARD_DRIFT_KINDS.has(f.kind));
  }
  const stripRawNotes = ({ releaseNotes: _raw, ...rest }) => rest;
  findings.push(...filtered.kept.map(stripRawNotes));
  const suppressedFindings = filtered.suppressed.map(stripRawNotes);
  return {
    ...baseResult,
    jev: filtered.summary,
    releaseRelevance: filtered.releaseRelevance,
    suppressedFindings,
  };
}

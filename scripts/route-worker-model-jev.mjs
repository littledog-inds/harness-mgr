#!/usr/bin/env node
// Contributor/automation tooling: Jev (jev-1.14.0) dynamic model-tier router
// choosing between gemini-4-neon-high and gemini-pro-orchestrator (#1120).
// Zero runtime npm dependencies (Node >= 20, ESM).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireWriterLock } from '../src/file-lock.js';
import { readRegularFileNoFollowSafe, writeFileAtomic } from '../src/fs-safe.js';
import { redactSmokeText } from './lib/smoke-remote-core.mjs';

export const MODEL_NEON_HIGH = 'gemini-4-neon-high';
export const MODEL_PRO_ORCHESTRATOR = 'gemini-pro-orchestrator';
export const DEFAULT_JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const DEFAULT_JEV_MODEL = 'jev-1.14.0';
export const DEFAULT_TIMEOUT_MS = 10_000;
export const TYPESAFE_API_KEY_ENV = 'TYPESAFE_API_KEY';
export const BORDERLINE_LOW = 0.3;
export const BORDERLINE_HIGH = 0.7;

export const VALID_RISK_TIERS = Object.freeze(['low', 'medium', 'high']);
export const VALID_REVIEW_CHURN = Object.freeze(['low', 'high']);

const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const MAX_STDIN_BYTES = 1 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_REQUEST_BYTES = 48 * 1024;
const MAX_TIMEOUT_MS = 60_000;
const MAX_ERROR_SNIPPET_CHARS = 240;
const MAX_TITLE_CHARS = 500;
const MAX_BODY_CHARS = 12_000;
const MAX_AC_ITEMS = 25;
const MAX_AC_ITEM_CHARS = 400;
const MAX_TOUCHED_MODULES = 30;
const MAX_MODULE_CHARS = 200;
const MAX_LABELS = 40;
const MAX_LABEL_CHARS = 80;
const MAX_TELEMETRY_FILE_BYTES = 16 * 1024 * 1024;

const NONBLOCK_READ_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOCTTY || 0);
const NOFOLLOW_READ_FLAGS = NONBLOCK_READ_FLAGS | (fs.constants.O_NOFOLLOW || 0);

const PRO_MODEL_ALIASES = new Set([
  'gemini-pro-orchestrator',
  'pro-orchestrator',
  'pro',
  'orchestrator',
]);

const NEON_MODEL_ALIASES = new Set([
  'gemini-4-neon-high',
  'neon-high',
  'neon',
]);

const EXPLICIT_PRO_OVERRIDE_LABELS = new Set([
  'model: pro-orchestrator',
  'model:pro-orchestrator',
  'model: gemini-pro-orchestrator',
  'model:gemini-pro-orchestrator',
  'model: pro',
  'model:pro',
  'tier: pro',
  'tier:pro',
  'override: pro-orchestrator',
  'override:pro-orchestrator',
  'force: pro-orchestrator',
  'force:pro-orchestrator',
  'force-pro',
  'pro-orchestrator',
]);

const SECURITY_LABELS = new Set([
  'security',
  'type: security',
  'type:security',
  'area: security',
  'area:security',
  'security-advisory',
  'vulnerability',
  'cve',
  'ghsa',
]);

const RELEASE_LABELS = new Set([
  'release',
  'type: release',
  'type:release',
  'area: release',
  'area:release',
  'release-gate',
  'release: gate',
  'release-blocker',
]);

const REFACTOR_LABELS = new Set([
  'refactor',
  'type: refactor',
  'type:refactor',
  'refactoring',
]);

const SIMPLE_STATIC_NEON_LABELS = new Set([
  'type: docs',
  'type:docs',
  'type: chore',
  'type:chore',
  'docs',
  'documentation',
  'chore',
]);

// Keep all Jev question wording, criteria, and shared rules in one auditable block.
export const JEV_ROUTER_PROMPT = Object.freeze({
  questions: Object.freeze({
    needs_pro_model: Object.freeze({
      type: 'noul',
      instructions:
        'Does implementing this GitHub issue require a frontier reasoning model rather than a fast coding model?',
      criteria: Object.freeze({
        true:
          'The issue involves subtle concurrency, async races, TUI layout or input state machines, security boundaries, cross-platform OS edge cases, or complex multi-module interactions where a faster model is likely to introduce subtle defects.',
        false:
          'The issue is a straightforward, well-scoped mechanical change such as documentation, isolated CLI flags or scripts, config updates, or routine test additions with clear existing patterns to follow.',
      }),
    }),
    risk_tier: Object.freeze({
      type: 'choice',
      instructions:
        'What is the engineering regression and security risk tier of implementing this GitHub issue?',
      criteria: Object.freeze({
        low: 'Localized mechanical change with minimal blast radius, such as documentation, isolated helper scripts, formatting, or routine tests.',
        medium:
          'Moderate scope touching application logic, CLI behavior, or several files where regressions are possible but bounded.',
        high: 'High blast radius involving security boundaries, file or process safety, concurrency, TUI rendering or state machines, cross-platform OS quirks, or core shared modules.',
      }),
    }),
    expected_review_churn: Object.freeze({
      type: 'choice',
      instructions:
        'How likely is an autonomous implementation of this issue to trigger multiple rounds of adversarial code review findings?',
      criteria: Object.freeze({
        low: 'Clear, mechanical acceptance criteria with few subtle failure modes; likely to pass code review in 1 to 2 rounds.',
        high: 'Ambiguous edge cases, tricky invariants, cross-platform behavior, TUI or concurrency subtleties, or security-sensitive parsing likely to require 3 or more review rounds.',
      }),
    }),
  }),
});

/**
 * @typedef {{
 *   issue: number | string | null,
 *   title: string,
 *   body: string,
 *   labels: string[],
 *   acceptanceCriteria: string[],
 *   touchedModules: string[],
 *   modelOverride: string | null,
 *   forcePro: boolean,
 *   staticModel: string | null,
 *   effort: string | null,
 *   type: string | null,
 *   isRelease: boolean,
 *   isRefactor: boolean,
 *   isSecurity: boolean,
 * }} NormalizedIssue
 */

/**
 * @typedef {{
 *   triggered: boolean,
 *   reasons: string[],
 * }} PolicyFloorResult
 */

/**
 * @typedef {{
 *   issue: number | string | null,
 *   staticModel: string,
 *   jevModel: string | null,
 *   confidence: number | null,
 *   riskTier: 'low' | 'medium' | 'high' | null,
 *   overriddenByFloor: boolean,
 *   jevTokens: number,
 *   timestamp: string,
 *   shadow: boolean,
 *   selectedModel: string,
 *   expectedReviewChurn: 'low' | 'high' | null,
 *   wouldChange: boolean,
 *   direction: 'upgrade' | 'downgrade' | 'same',
 *   reason: string,
 *   floorReasons: string[],
 *   degraded: boolean,
 *   degradedReason: string | null,
 *   elapsedMs: number,
 * }} TelemetryRecord
 */

/**
 * @typedef {{
 *   schemaVersion: number,
 *   issue: number | string | null,
 *   model: string,
 *   selectedModel: string,
 *   staticModel: string,
 *   jevModel: string | null,
 *   shadow: boolean,
 *   overriddenByFloor: boolean,
 *   floorReasons: string[],
 *   confidence: number | null,
 *   riskTier: 'low' | 'medium' | 'high' | null,
 *   expectedReviewChurn: 'low' | 'high' | null,
 *   wouldChange: boolean,
 *   direction: 'upgrade' | 'downgrade' | 'same',
 *   borderline: boolean,
 *   reason: string,
 *   apiCalled: boolean,
 *   degraded: boolean,
 *   degradedReason: string | null,
 *   error: string | null,
 *   jevModelId: string,
 *   jevTokens: number,
 *   usage: { input_tokens: number, output_tokens: number } | null,
 *   elapsedMs: number,
 *   jev: {
 *     needsProModel: number | null,
 *     riskTier: 'low' | 'medium' | 'high' | null,
 *     riskTierConfidence: number | null,
 *     expectedReviewChurn: 'low' | 'high' | null,
 *     expectedReviewChurnConfidence: number | null,
 *   } | null,
 *   telemetry: TelemetryRecord,
 * }} RouteDecision
 */

/**
 * Strip C0/C1 control characters from single-line terminal or label strings.
 *
 * @param {unknown} value
 * @returns {string}
 */
function sanitizeSingleLine(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
}

/**
 * Strip unsafe control characters from multi-line prose while preserving newlines and tabs.
 *
 * @param {unknown} value
 * @returns {string}
 */
function sanitizeMultiline(value) {
  return String(value ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]+/g, ' ');
}

/**
 * Truncate text cleanly to a maximum character count without splitting a UTF-16 surrogate pair.
 *
 * @param {string} text
 * @param {number} maxChars
 * @returns {string}
 */
function truncateChars(text, maxChars) {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Truncate text to fit within a UTF-8 byte ceiling without splitting multi-byte sequences.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8Bytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(text, 'utf8');
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Collect local host identity tokens to scrub from outbound payloads and error logs.
 *
 * @param {string} [secretKey]
 * @param {string[]} [extraTokens]
 * @returns {string[]}
 */
function buildScrubTokens(secretKey = '', extraTokens = []) {
  /** @type {string[]} */
  const tokens = [];
  if (secretKey && secretKey.length >= 4) tokens.push(secretKey);
  try {
    const host = os.hostname();
    if (host && host.length >= 3) tokens.push(host);
  } catch {
    // Ignore restricted os.hostname().
  }
  for (const envName of ['USER', 'USERNAME', 'LOGNAME']) {
    const val = process.env[envName];
    if (typeof val === 'string' && val.trim().length >= 3) {
      tokens.push(val.trim());
    }
  }
  for (const token of extraTokens) {
    if (typeof token === 'string' && token.length >= 4) {
      tokens.push(token);
    }
  }
  return tokens;
}

/**
 * Redact API keys, bearer tokens, common credentials, home-directory usernames, and hostnames.
 *
 * @param {unknown} value
 * @param {string} [secretKey]
 * @param {{ multiline?: boolean, maxChars?: number, extraTokens?: string[] }} [options]
 * @returns {string}
 */
export function redactText(value, secretKey = '', options = {}) {
  const raw = typeof value === 'string' ? value : value instanceof Error ? value.message : String(value ?? '');
  const tokens = buildScrubTokens(secretKey, options.extraTokens);
  let text = redactSmokeText(raw, { extraTokens: tokens });
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(TYPESAFE_API_KEY\s*[:=]\s*)[^\s,;'"`]+/gi, '$1[REDACTED]')
    .replace(/\b(?:ts|sk|api|key)_[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]');

  text = options.multiline ? sanitizeMultiline(text).trim() : sanitizeSingleLine(text);

  if (typeof options.maxChars === 'number' && options.maxChars > 0 && text.length > options.maxChars) {
    return `${truncateChars(text, options.maxChars)}...`;
  }
  return text;
}

/**
 * Validate endpoint URL: requires HTTPS, or HTTP strictly for local loopback testing.
 *
 * @param {string} endpoint
 * @returns {string}
 */
export function validateEndpointUrl(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint.trim()) {
    throw new Error('Endpoint URL must be a non-empty string');
  }
  let parsed;
  try {
    parsed = new URL(endpoint.trim());
  } catch {
    throw new Error(`Invalid endpoint URL: ${redactText(endpoint, '', { maxChars: MAX_ERROR_SNIPPET_CHARS })}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Endpoint URL must not embed credentials');
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(`Endpoint URL must use https: (or http: on localhost/127.0.0.1/::1): ${parsed.protocol}`);
  }
  return parsed.toString();
}

/**
 * Normalize a model alias (`neon-high`, `gemini-4-neon-high`, `pro-orchestrator`, `gemini-pro-orchestrator`).
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeModelTier(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = sanitizeSingleLine(raw).toLowerCase();
  if (!cleaned) return null;
  if (PRO_MODEL_ALIASES.has(cleaned)) return MODEL_PRO_ORCHESTRATOR;
  if (NEON_MODEL_ALIASES.has(cleaned)) return MODEL_NEON_HIGH;
  return null;
}

/**
 * Match an "Acceptance Criteria" markdown heading with plain string checks (no ReDoS).
 *
 * @param {string} text
 * @returns {boolean}
 */
function isCriteriaHeading(text) {
  const title = text.trim().toLowerCase();
  if (!title.startsWith('acceptance criteria')) return false;
  const rest = title.slice('acceptance criteria'.length);
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (ch !== ' ' && ch !== '\t' && ch !== ':' && ch !== '#') return false;
  }
  return true;
}

/**
 * Extract checklist items from the `Acceptance Criteria` section of a markdown issue body.
 *
 * @param {string} body
 * @returns {string[]}
 */
export function extractAcceptanceCriteria(body) {
  if (typeof body !== 'string' || !body.trim()) return [];
  let sectionLevel = 0;
  let fence = '';
  let current = -1;
  /** @type {string[]} */
  const items = [];
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (fence) {
      let end = 0;
      while (trimmed[end] === fence[0]) end++;
      if (end >= fence.length && !trimmed.slice(end).trim()) fence = '';
      continue;
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      const ch = trimmed[0];
      let len = 0;
      while (len < trimmed.length && trimmed[len] === ch) len++;
      fence = ch.repeat(len);
      current = -1;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      if (isCriteriaHeading(heading[2])) sectionLevel = heading[1].length;
      else if (heading[1].length <= sectionLevel) sectionLevel = 0;
      current = -1;
      continue;
    }
    if (!sectionLevel) continue;
    const task = /^\s*[-*]\s+\[[ xX]\]\s+(.+)$/.exec(line);
    if (task?.[1].trim()) {
      current = items.push(task[1].trim()) - 1;
    } else if (current >= 0 && /^\s+\S/.test(line) && !/^\s*[-*+]\s/.test(line)) {
      items[current] += ` ${line.trim()}`;
    } else {
      current = -1;
    }
  }
  return items;
}

const KNOWN_REPO_ROOT_FILES = new Set([
  'package.json',
  'jsconfig.json',
  'jsconfig.typecheck.json',
  'README.md',
  'CHANGELOG.md',
  'SECURITY.md',
  'PRIVACY.md',
  'CONTRIBUTING.md',
]);

const REPO_PREFIXES = [
  'src/',
  'bin/',
  'scripts/',
  'test/',
  'catalog/',
  'docs/',
  'man/',
  'types/',
  '.github/',
  '.githooks/',
];

/**
 * Extract repo-relative touched module/file hints from issue text without backtracking regexes.
 *
 * @param {string} title
 * @param {string} body
 * @returns {string[]}
 */
export function extractTouchedModules(title, body) {
  const combined = `${title || ''}\n${body || ''}`;
  /** @type {Set<string>} */
  const found = new Set();
  const tokens = combined.split(/[\s"'`()[\]{}<>,;]+/);
  for (const rawTok of tokens) {
    if (!rawTok || rawTok.length > MAX_MODULE_CHARS) continue;
    let tok = rawTok.replaceAll('\\', '/');
    while (tok.startsWith('./')) tok = tok.slice(2);
    while (tok.length > 0 && '.:!?'.includes(tok[tok.length - 1])) {
      tok = tok.slice(0, -1);
    }
    if (!tok || tok.includes('..') || tok.includes('://')) continue;
    // Strip optional line suffix (`src/api.js:12` or `src/api.js#L12`).
    const hashIdx = tok.indexOf('#');
    if (hashIdx > 0) tok = tok.slice(0, hashIdx);
    const colonIdx = tok.indexOf(':');
    if (colonIdx > 0 && /^\d+(?:-\d+)?$/.test(tok.slice(colonIdx + 1))) {
      tok = tok.slice(0, colonIdx);
    }
    if (!tok || CTRL_CHAR_RE.test(tok)) continue;
    const isPrefixed = REPO_PREFIXES.some((prefix) => tok.startsWith(prefix) && tok.length > prefix.length);
    if (isPrefixed || KNOWN_REPO_ROOT_FILES.has(tok)) {
      if (/^[A-Za-z0-9._/-]+$/.test(tok)) {
        found.add(tok);
        if (found.size >= MAX_TOUCHED_MODULES) break;
      }
    }
  }
  return [...found];
}

/**
 * Normalize issue number/identifier from integer or numeric string.
 *
 * @param {unknown} raw
 * @returns {number | string | null}
 */
function normalizeIssueId(raw) {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === 'string') {
    const cleaned = sanitizeSingleLine(raw).replace(/^#/, '');
    if (!cleaned) return null;
    if (/^[1-9][0-9]{0,9}$/.test(cleaned)) {
      return Number.parseInt(cleaned, 10);
    }
    return truncateChars(cleaned, 64);
  }
  return null;
}

/**
 * Normalize an arbitrary GitHub issue JSON object into a clean typed structure.
 *
 * @param {unknown} rawInput
 * @returns {NormalizedIssue}
 */
export function normalizeIssueInput(rawInput) {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    throw new Error('Issue input must be a JSON object');
  }
  const obj = /** @type {Record<string, any>} */ (rawInput);
  const issue = normalizeIssueId(obj.number ?? obj.issue ?? obj.id);
  const title = typeof obj.title === 'string' ? sanitizeSingleLine(obj.title) : '';
  const body = typeof obj.body === 'string' ? sanitizeMultiline(obj.body) : '';

  /** @type {string[]} */
  const labels = [];
  if (Array.isArray(obj.labels)) {
    for (const item of obj.labels) {
      const name =
        typeof item === 'string'
          ? item
          : item && typeof item === 'object' && typeof item.name === 'string'
            ? item.name
            : '';
      const cleaned = truncateChars(sanitizeSingleLine(name), MAX_LABEL_CHARS);
      if (cleaned) labels.push(cleaned);
    }
  }

  const rawCriteria = Array.isArray(obj.acceptanceCriteria)
    ? obj.acceptanceCriteria
    : Array.isArray(obj.acceptance_criteria)
      ? obj.acceptance_criteria
      : null;
  const acceptanceCriteria = rawCriteria
    ? rawCriteria
        .filter((item) => typeof item === 'string' && item.trim().length > 0)
        .map((item) => sanitizeSingleLine(item))
    : extractAcceptanceCriteria(body);

  const rawModules = Array.isArray(obj.touchedModules)
    ? obj.touchedModules
    : Array.isArray(obj.touched_modules)
      ? obj.touched_modules
      : Array.isArray(obj.modules)
        ? obj.modules
        : Array.isArray(obj.files)
          ? obj.files
          : null;
  const touchedModules = rawModules
    ? rawModules
        .filter((item) => typeof item === 'string' && item.trim().length > 0)
        .map((item) => sanitizeSingleLine(item).replaceAll('\\', '/'))
    : extractTouchedModules(title, body);

  const rawOverride =
    obj.modelOverride ?? obj.model_override ?? obj.forceModel ?? obj.force_model ?? obj.override ?? null;
  const forcePro =
    obj.forcePro === true ||
    obj.force_pro === true ||
    rawOverride === true ||
    normalizeModelTier(rawOverride) === MODEL_PRO_ORCHESTRATOR;
  const modelOverride = typeof rawOverride === 'string' ? normalizeModelTier(rawOverride) : null;

  const staticModel = normalizeModelTier(obj.staticModel ?? obj.static_model);
  const effort = extractEffortTier(obj.effort, obj.size, labels);
  const rawType = typeof obj.type === 'string' ? obj.type : obj.type && typeof obj.type === 'object' ? obj.type.name : null;
  const type = typeof rawType === 'string' && rawType.trim() ? sanitizeSingleLine(rawType).toLowerCase() : null;

  return {
    issue,
    title,
    body,
    labels,
    acceptanceCriteria,
    touchedModules,
    modelOverride,
    forcePro,
    staticModel,
    effort,
    type,
    isRelease: obj.isRelease === true || obj.is_release === true,
    isRefactor: obj.isRefactor === true || obj.is_refactor === true,
    isSecurity: obj.isSecurity === true || obj.is_security === true,
  };
}

/**
 * Use the largest declared effort so stale fields or labels cannot mask an L/XL floor.
 *
 * @param {unknown} effort
 * @param {unknown} size
 * @param {string[]} labels
 * @returns {string | null}
 */
function extractEffortTier(effort, size, labels) {
  const tiers = ['XS', 'S', 'M', 'L', 'XL'];
  let largest = -1;
  for (const value of [effort, size]) {
    if (typeof value === 'string') largest = Math.max(largest, tiers.indexOf(sanitizeSingleLine(value).toUpperCase()));
  }
  for (const label of labels) {
    const match = /^(?:effort|size)\s*:\s*(xs|s|m|l|xl)$/i.exec(label.trim());
    if (match) largest = Math.max(largest, tiers.indexOf(match[1].toUpperCase()));
  }
  return tiers[largest] ?? null;
}

/**
 * Detect explicit machine override directives in issue body (`<!-- model: pro-orchestrator -->`
 * or a dedicated `model-override: pro-orchestrator` line).
 *
 * @param {string} body
 * @returns {boolean}
 */
function hasBodyProOverrideDirective(body) {
  if (!body) return false;
  if (/<!--\s*(?:model|force-model|model-override)\s*:\s*(?:gemini-)?pro-orchestrator\s*-->/i.test(body)) {
    return true;
  }
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (/^(?:model-override|force-model)\s*:\s*(?:gemini-)?pro-orchestrator\b/i.test(trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluate deterministic policy floors BEFORE any Jev call.
 * Release gates, refactors, L/XL effort, security advisories, and explicit overrides
 * ALWAYS force `gemini-pro-orchestrator`.
 *
 * @param {NormalizedIssue} issue
 * @returns {PolicyFloorResult}
 */
export function evaluateDeterministicFloor(issue) {
  /** @type {Set<string>} */
  const reasons = new Set();
  const lowerLabels = issue.labels.map((l) => l.trim().toLowerCase());
  const title = issue.title || '';

  // 1. Explicit owner/caller override
  if (
    issue.forcePro ||
    issue.modelOverride === MODEL_PRO_ORCHESTRATOR ||
    lowerLabels.some((l) => EXPLICIT_PRO_OVERRIDE_LABELS.has(l)) ||
    hasBodyProOverrideDirective(issue.body)
  ) {
    reasons.add('explicit_override');
  }

  // 2. Release gates
  if (
    issue.isRelease ||
    issue.type === 'release' ||
    lowerLabels.some((l) => RELEASE_LABELS.has(l) || l.startsWith('release:')) ||
    /^release(?:\([^)]{0,64}\))?:/i.test(title) ||
    /\brelease[- ]gate\b/i.test(title) ||
    /\bcut release\b/i.test(title)
  ) {
    reasons.add('release');
  }

  // 3. Refactors
  if (
    issue.isRefactor ||
    issue.type === 'refactor' ||
    lowerLabels.some((l) => REFACTOR_LABELS.has(l) || l.startsWith('refactor:')) ||
    /^refactor(?:\([^)]{0,64}\))?:/i.test(title)
  ) {
    reasons.add('refactor');
  }

  // 4. Effort L / XL
  const { effort } = issue;
  if (effort === 'L' || effort === 'XL') {
    reasons.add(`effort:${effort}`);
  }

  // 5. Security advisories & security issues
  if (
    issue.isSecurity ||
    issue.type === 'security' ||
    lowerLabels.some((l) => SECURITY_LABELS.has(l) || l.startsWith('security:') || l.startsWith('security/')) ||
    /^(?:security|sec)(?:\([^)]{0,64}\))?:/i.test(title) ||
    /^\[security\]/i.test(title) ||
    /\bsecurity advisory\b/i.test(title) ||
    /\bCVE-\d{4}-\d{4,}\b/i.test(title) ||
    /\bGHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}\b/i.test(title)
  ) {
    reasons.add('security');
  }

  const list = [...reasons];
  return { triggered: list.length > 0, reasons: list };
}

/**
 * Compute deterministic static label routing policy.
 *
 * - Floor items -> `gemini-pro-orchestrator`
 * - `effort: XS` / `effort: S` (non-floor) -> `gemini-4-neon-high`
 * - `effort: M` / `L` / `XL` -> `gemini-pro-orchestrator`
 * - Unlabeled effort with `type: docs` / `type: chore` -> `gemini-4-neon-high`
 * - Otherwise fail-safe -> `gemini-pro-orchestrator`
 *
 * @param {NormalizedIssue} issue
 * @param {PolicyFloorResult} [floorResult]
 * @returns {string}
 */
export function computeStaticModel(issue, floorResult = evaluateDeterministicFloor(issue)) {
  if (floorResult.triggered) {
    return MODEL_PRO_ORCHESTRATOR;
  }
  if (issue.staticModel) {
    return issue.staticModel;
  }
  const { effort } = issue;
  if (effort === 'XS' || effort === 'S') {
    return MODEL_NEON_HIGH;
  }
  if (effort === 'M' || effort === 'L' || effort === 'XL') {
    return MODEL_PRO_ORCHESTRATOR;
  }
  const lowerLabels = issue.labels.map((l) => l.trim().toLowerCase());
  if (
    issue.type === 'docs' ||
    issue.type === 'chore' ||
    lowerLabels.some((l) => SIMPLE_STATIC_NEON_LABELS.has(l))
  ) {
    return MODEL_NEON_HIGH;
  }
  return MODEL_PRO_ORCHESTRATOR;
}

/**
 * Build bounded, redacted issue state for Jev (`jev-1.14.0`).
 * Always redacts BEFORE truncating so truncation can never slice a secret or username in half.
 *
 * @param {NormalizedIssue} issue
 * @param {string} [secretKey]
 * @param {string[]} [extraTokens]
 * @returns {Record<string, any>}
 */
export function buildRedactedState(issue, secretKey = '', extraTokens = []) {
  const title = truncateChars(redactText(issue.title, secretKey, { extraTokens }), MAX_TITLE_CHARS);
  const labels = issue.labels
    .slice(0, MAX_LABELS)
    .map((label) => truncateChars(redactText(label, secretKey, { extraTokens }), MAX_LABEL_CHARS))
    .filter(Boolean);
  const body = truncateChars(
    redactText(issue.body, secretKey, { multiline: true, extraTokens }),
    MAX_BODY_CHARS
  );
  const acceptanceCriteria = issue.acceptanceCriteria
    .slice(0, MAX_AC_ITEMS)
    .map((item) => truncateChars(redactText(item, secretKey, { extraTokens }), MAX_AC_ITEM_CHARS))
    .filter(Boolean);
  const touchedModules = issue.touchedModules
    .slice(0, MAX_TOUCHED_MODULES)
    .map((mod) => truncateChars(redactText(mod, secretKey, { extraTokens }), MAX_MODULE_CHARS))
    .filter(Boolean);

  /** @type {Record<string, any>} */
  const state = { title, labels, body };
  if (acceptanceCriteria.length > 0) {
    state.acceptance_criteria = acceptanceCriteria;
  }
  if (touchedModules.length > 0) {
    state.touched_modules = touchedModules;
  }
  return state;
}

/**
 * Build one batched TypeSafe System One request payload with bounded redacted metadata.
 *
 * @param {NormalizedIssue} issue
 * @param {{ model?: string, secretKey?: string, extraTokens?: string[] }} [options]
 * @returns {{ model: string, state: Record<string, any>, questions: Record<string, any> }}
 */
export function buildJevRequestPayload(issue, options = {}) {
  const model = options.model || DEFAULT_JEV_MODEL;
  const state = buildRedactedState(issue, options.secretKey || '', options.extraTokens || []);
  const payload = {
    model,
    state,
    questions: {
      needs_pro_model: {
        type: JEV_ROUTER_PROMPT.questions.needs_pro_model.type,
        instructions: JEV_ROUTER_PROMPT.questions.needs_pro_model.instructions,
        criteria: { ...JEV_ROUTER_PROMPT.questions.needs_pro_model.criteria },
      },
      risk_tier: {
        type: JEV_ROUTER_PROMPT.questions.risk_tier.type,
        instructions: JEV_ROUTER_PROMPT.questions.risk_tier.instructions,
        criteria: { ...JEV_ROUTER_PROMPT.questions.risk_tier.criteria },
      },
      expected_review_churn: {
        type: JEV_ROUTER_PROMPT.questions.expected_review_churn.type,
        instructions: JEV_ROUTER_PROMPT.questions.expected_review_churn.instructions,
        criteria: { ...JEV_ROUTER_PROMPT.questions.expected_review_churn.criteria },
      },
    },
  };

  // Enforce hard request byte budget by trimming body first, then acceptance_criteria if needed.
  const fitsBudget = () => Buffer.byteLength(JSON.stringify(payload), 'utf8') <= MAX_REQUEST_BYTES;
  if (!fitsBudget() && typeof payload.state.body === 'string') {
    const excess = Buffer.byteLength(JSON.stringify(payload), 'utf8') - MAX_REQUEST_BYTES;
    const currentBodyBytes = Buffer.byteLength(payload.state.body, 'utf8');
    const targetBytes = Math.max(0, currentBodyBytes - excess - 256);
    payload.state.body = truncateUtf8Bytes(payload.state.body, targetBytes);
  }
  while (!fitsBudget() && Array.isArray(payload.state.acceptance_criteria) && payload.state.acceptance_criteria.length > 0) {
    payload.state.acceptance_criteria.pop();
    if (payload.state.acceptance_criteria.length === 0) {
      delete payload.state.acceptance_criteria;
    }
  }
  return payload;
}

/**
 * Map validated Jev judgments to a model recommendation using the deterministic decision truth table.
 *
 * @param {{
 *   staticModel: string,
 *   needsProModel: number,
 *   riskTier: 'low' | 'medium' | 'high',
 *   expectedReviewChurn: 'low' | 'high',
 *   borderlineLow?: number,
 *   borderlineHigh?: number,
 * }} params
 * @returns {{ jevModel: string, borderline: boolean, reason: string }}
 */
export function decideFromJevAnswers(params) {
  const borderlineLow = params.borderlineLow ?? BORDERLINE_LOW;
  const borderlineHigh = params.borderlineHigh ?? BORDERLINE_HIGH;
  const { staticModel, needsProModel, riskTier, expectedReviewChurn } = params;

  if (needsProModel >= borderlineLow && needsProModel <= borderlineHigh) {
    return {
      jevModel: staticModel,
      borderline: true,
      reason: 'borderline_confidence',
    };
  }

  if (needsProModel > borderlineHigh) {
    return {
      jevModel: MODEL_PRO_ORCHESTRATOR,
      borderline: false,
      reason: staticModel === MODEL_NEON_HIGH ? 'jev_upgrade' : 'jev_confirmed_pro',
    };
  }

  // Strong neon signal (needsProModel < borderlineLow).
  if (staticModel === MODEL_PRO_ORCHESTRATOR) {
    // Only downgrade a static pro-orchestrator item when risk and review churn are both low.
    if (riskTier === 'low' && expectedReviewChurn === 'low') {
      return {
        jevModel: MODEL_NEON_HIGH,
        borderline: false,
        reason: 'jev_downgrade',
      };
    }
    return {
      jevModel: MODEL_PRO_ORCHESTRATOR,
      borderline: false,
      reason: 'risk_churn_guard',
    };
  }

  if (riskTier === 'high' && expectedReviewChurn === 'high') {
    return {
      jevModel: staticModel,
      borderline: false,
      reason: 'conflicting_signal_fallback',
    };
  }

  return {
    jevModel: MODEL_NEON_HIGH,
    borderline: false,
    reason: 'jev_confirmed_neon',
  };
}

/**
 * Compute upgrade/downgrade direction between static policy and Jev recommendation.
 *
 * @param {string} staticModel
 * @param {string | null} jevModel
 * @returns {'upgrade' | 'downgrade' | 'same'}
 */
function computeDirection(staticModel, jevModel) {
  if (!jevModel || jevModel === staticModel) return 'same';
  if (staticModel === MODEL_NEON_HIGH && jevModel === MODEL_PRO_ORCHESTRATOR) return 'upgrade';
  if (staticModel === MODEL_PRO_ORCHESTRATOR && jevModel === MODEL_NEON_HIGH) return 'downgrade';
  return 'same';
}

/**
 * Build the structured JSON decision and JSONL telemetry record envelope.
 *
 * @param {{
 *   issue: number | string | null,
 *   staticModel: string,
 *   jevModel: string | null,
 *   shadow: boolean,
 *   overriddenByFloor: boolean,
 *   floorReasons: string[],
 *   confidence: number | null,
 *   riskTier: 'low' | 'medium' | 'high' | null,
 *   expectedReviewChurn: 'low' | 'high' | null,
 *   borderline: boolean,
 *   reason: string,
 *   apiCalled: boolean,
 *   degraded: boolean,
 *   degradedReason: string | null,
 *   error: string | null,
 *   jevModelId: string,
 *   usage: { input_tokens: number, output_tokens: number } | null,
 *   elapsedMs: number,
 *   jev: RouteDecision['jev'],
 *   timestamp?: string,
 * }} params
 * @returns {RouteDecision}
 */
function buildDecision(params) {
  const effectiveJevModel = params.jevModel;
  const selectedModel =
    params.overriddenByFloor || params.shadow || !effectiveJevModel
      ? params.staticModel
      : effectiveJevModel;
  const wouldChange = Boolean(effectiveJevModel && effectiveJevModel !== params.staticModel);
  const direction = computeDirection(params.staticModel, effectiveJevModel);
  const jevTokens = params.usage ? params.usage.input_tokens + params.usage.output_tokens : 0;
  const timestamp = params.timestamp || new Date().toISOString();

  /** @type {TelemetryRecord} */
  const telemetry = {
    issue: params.issue,
    staticModel: params.staticModel,
    jevModel: effectiveJevModel,
    confidence: params.confidence,
    riskTier: params.riskTier,
    overriddenByFloor: params.overriddenByFloor,
    jevTokens,
    timestamp,
    shadow: params.shadow,
    selectedModel,
    expectedReviewChurn: params.expectedReviewChurn,
    wouldChange,
    direction,
    reason: params.reason,
    floorReasons: params.floorReasons,
    degraded: params.degraded,
    degradedReason: params.degradedReason,
    elapsedMs: params.elapsedMs,
  };

  return {
    schemaVersion: 1,
    issue: params.issue,
    model: selectedModel,
    selectedModel,
    staticModel: params.staticModel,
    jevModel: effectiveJevModel,
    shadow: params.shadow,
    overriddenByFloor: params.overriddenByFloor,
    floorReasons: params.floorReasons,
    confidence: params.confidence,
    riskTier: params.riskTier,
    expectedReviewChurn: params.expectedReviewChurn,
    wouldChange,
    direction,
    borderline: params.borderline,
    reason: params.reason,
    apiCalled: params.apiCalled,
    degraded: params.degraded,
    degradedReason: params.degradedReason,
    error: params.error,
    jevModelId: params.jevModelId,
    jevTokens,
    usage: params.usage,
    elapsedMs: params.elapsedMs,
    jev: params.jev,
    telemetry,
  };
}

/**
 * Read a bounded JSON response body from a Web Response or test stub, honoring abort/timeout.
 *
 * @param {any} response
 * @param {<T>(work: Promise<T>) => Promise<T>} raceWithAbort
 * @returns {Promise<{ ok: boolean, data: any, reason?: string }>}
 */
async function readBoundedResponseJson(response, raceWithAbort) {
  if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    const iterator = response.body[Symbol.asyncIterator]();
    try {
      while (true) {
        const next = await raceWithAbort(Promise.resolve(iterator.next()));
        if (next.done) break;
        const buf = typeof next.value === 'string'
          ? Buffer.from(next.value, 'utf8')
          : Buffer.from(next.value);
        total += buf.length;
        if (total > MAX_RESPONSE_BYTES) {
          if (typeof response.body.cancel === 'function') {
            Promise.resolve()
              .then(() => response.body.cancel())
              .catch(() => {
                // Best-effort cancellation on oversized response.
              });
          }
          return { ok: false, data: null, reason: 'response_too_large' };
        }
        chunks.push(buf);
      }
    } finally {
      if (typeof iterator.return === 'function') {
        Promise.resolve()
          .then(() => iterator.return())
          .catch(() => {
            // Best-effort iterator cleanup.
          });
      }
    }
    const rawText = Buffer.concat(chunks).toString('utf8');
    try {
      return { ok: true, data: JSON.parse(rawText) };
    } catch {
      return { ok: false, data: null, reason: 'invalid_api_response' };
    }
  }

  if (typeof response.text === 'function') {
    const rawText = await raceWithAbort(Promise.resolve(response.text()));
    if (typeof rawText !== 'string' || Buffer.byteLength(rawText, 'utf8') > MAX_RESPONSE_BYTES) {
      return { ok: false, data: null, reason: 'response_too_large' };
    }
    try {
      return { ok: true, data: JSON.parse(rawText) };
    } catch {
      return { ok: false, data: null, reason: 'invalid_api_response' };
    }
  }

  if (typeof response.json === 'function') {
    let data;
    try {
      data = await raceWithAbort(Promise.resolve(response.json()));
    } catch (err) {
      const errName = /** @type {Error} */ (err)?.name;
      if (errName === 'TimeoutError' || errName === 'AbortError') {
        throw err;
      }
      return { ok: false, data: null, reason: 'invalid_api_response' };
    }
    if (Buffer.byteLength(JSON.stringify(data ?? null), 'utf8') > MAX_RESPONSE_BYTES) {
      return { ok: false, data: null, reason: 'response_too_large' };
    }
    return { ok: true, data };
  }

  return { ok: false, data: null, reason: 'invalid_api_response' };
}

/**
 * Validate a parsed Jev response envelope and extract typed answers + usage.
 *
 * @param {any} data
 * @param {string} requestedModel
 * @returns {{
 *   ok: true,
 *   model: string,
 *   needsProModel: number,
 *   riskTier: 'low' | 'medium' | 'high',
 *   riskTierConfidence: number | null,
 *   expectedReviewChurn: 'low' | 'high',
 *   expectedReviewChurnConfidence: number | null,
 *   usage: { input_tokens: number, output_tokens: number } | null,
 * } | { ok: false, detail: string }}
 */
function parseJevRouterResponse(data, requestedModel) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || !data.answers || typeof data.answers !== 'object' || Array.isArray(data.answers)) {
    return { ok: false, detail: 'Jev response missing valid answers map' };
  }

  const answers = data.answers;
  const needs = Object.prototype.hasOwnProperty.call(answers, 'needs_pro_model') ? answers.needs_pro_model : null;
  const risk = Object.prototype.hasOwnProperty.call(answers, 'risk_tier') ? answers.risk_tier : null;
  const churn = Object.prototype.hasOwnProperty.call(answers, 'expected_review_churn')
    ? answers.expected_review_churn
    : null;

  const validNeeds =
    needs &&
    typeof needs === 'object' &&
    needs.type === 'noul' &&
    typeof needs.noul === 'number' &&
    Number.isFinite(needs.noul) &&
    needs.noul >= 0 &&
    needs.noul <= 1;
  if (!validNeeds) {
    return { ok: false, detail: 'Invalid or missing needs_pro_model Noul answer' };
  }

  const validRisk =
    risk &&
    typeof risk === 'object' &&
    risk.type === 'choice' &&
    typeof risk.choice === 'string' &&
    VALID_RISK_TIERS.includes(risk.choice);
  if (!validRisk) {
    return { ok: false, detail: 'Invalid or missing risk_tier Choice answer' };
  }

  const validChurn =
    churn &&
    typeof churn === 'object' &&
    churn.type === 'choice' &&
    typeof churn.choice === 'string' &&
    VALID_REVIEW_CHURN.includes(churn.choice);
  if (!validChurn) {
    return { ok: false, detail: 'Invalid or missing expected_review_churn Choice answer' };
  }

  const riskTierConfidence =
    typeof risk.confidence === 'number' && Number.isFinite(risk.confidence) && risk.confidence >= 0 && risk.confidence <= 1
      ? risk.confidence
      : null;
  const expectedReviewChurnConfidence =
    typeof churn.confidence === 'number' && Number.isFinite(churn.confidence) && churn.confidence >= 0 && churn.confidence <= 1
      ? churn.confidence
      : null;

  const rawRespModel = typeof data.model === 'string' ? data.model.trim() : '';
  const model = rawRespModel && SAFE_MODEL_RE.test(rawRespModel) ? rawRespModel : requestedModel;

  const usage =
    data.usage &&
    typeof data.usage === 'object' &&
    Number.isSafeInteger(data.usage.input_tokens) &&
    data.usage.input_tokens >= 0 &&
    Number.isSafeInteger(data.usage.output_tokens) &&
    data.usage.output_tokens >= 0
      ? { input_tokens: data.usage.input_tokens, output_tokens: data.usage.output_tokens }
      : null;

  return {
    ok: true,
    model,
    needsProModel: needs.noul,
    riskTier: risk.choice,
    riskTierConfidence,
    expectedReviewChurn: churn.choice,
    expectedReviewChurnConfidence,
    usage,
  };
}

/**
 * Route an autonomous worker issue between `gemini-4-neon-high` and `gemini-pro-orchestrator`.
 *
 * 1. Enforce deterministic policy floors first (release, refactor, L/XL, security, explicit override).
 * 2. Compute deterministic static label routing policy as fallback/baseline.
 * 3. Send bounded redacted issue metadata to `jev-1.14.0` (`needs_pro_model`, `risk_tier`, `expected_review_churn`, 10s timeout).
 * 4. Fail open to static label routing on missing key, API/timeout error, invalid response, or borderline confidence (0.3-0.7).
 * 5. In `--shadow` mode, preserve `selectedModel = staticModel` while recording Jev's prediction in telemetry.
 *
 * @param {unknown} rawIssue
 * @param {{
 *   shadow?: boolean,
 *   apiKey?: string,
 *   env?: Record<string, string | undefined>,
 *   endpoint?: string,
 *   model?: string,
 *   timeoutMs?: number,
 *   borderlineLow?: number,
 *   borderlineHigh?: number,
 *   fetchImpl?: typeof fetch,
 *   signal?: AbortSignal,
 *   extraRedactTokens?: string[],
 *   now?: () => string,
 * }} [options]
 * @returns {Promise<RouteDecision>}
 */
export async function routeWorkerModel(rawIssue, options = {}) {
  const shadow = Boolean(options.shadow);
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Number(options.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be a positive finite number <= ${MAX_TIMEOUT_MS}, got: ${options.timeoutMs}`);
  }

  const borderlineLow = options.borderlineLow === undefined ? BORDERLINE_LOW : Number(options.borderlineLow);
  const borderlineHigh = options.borderlineHigh === undefined ? BORDERLINE_HIGH : Number(options.borderlineHigh);
  if (
    !Number.isFinite(borderlineLow) ||
    !Number.isFinite(borderlineHigh) ||
    borderlineLow < 0 ||
    borderlineHigh > 1 ||
    borderlineLow > borderlineHigh
  ) {
    throw new Error(`Invalid borderline thresholds: [${options.borderlineLow}, ${options.borderlineHigh}]`);
  }

  const requestedModel =
    typeof options.model === 'string' && options.model.trim() ? options.model.trim() : DEFAULT_JEV_MODEL;
  if (!SAFE_MODEL_RE.test(requestedModel)) {
    throw new Error(`Invalid model identifier: ${redactText(requestedModel, '', { maxChars: MAX_ERROR_SNIPPET_CHARS })}`);
  }

  const endpoint = validateEndpointUrl(options.endpoint || DEFAULT_JEV_ENDPOINT);
  const issue = normalizeIssueInput(rawIssue);
  const floor = evaluateDeterministicFloor(issue);
  const staticModel = computeStaticModel(issue, floor);
  const timestamp = typeof options.now === 'function' ? options.now() : new Date().toISOString();

  // 1. Deterministic policy floors ALWAYS short-circuit to pro-orchestrator ($0, no API call).
  if (floor.triggered) {
    return buildDecision({
      issue: issue.issue,
      staticModel: MODEL_PRO_ORCHESTRATOR,
      jevModel: null,
      shadow,
      overriddenByFloor: true,
      floorReasons: floor.reasons,
      confidence: null,
      riskTier: null,
      expectedReviewChurn: null,
      borderline: false,
      reason: 'deterministic_floor',
      apiCalled: false,
      degraded: false,
      degradedReason: null,
      error: null,
      jevModelId: requestedModel,
      usage: null,
      elapsedMs: 0,
      jev: null,
      timestamp,
    });
  }

  const env = options.env || process.env;
  const rawApiKey = options.apiKey !== undefined ? options.apiKey : env[TYPESAFE_API_KEY_ENV];
  const apiKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';

  /**
   * Fail open to deterministic static label routing.
   *
   * @param {string} degradedReason
   * @param {string} errorDetail
   * @param {boolean} apiCalled
   * @param {number} elapsedMs
   * @returns {RouteDecision}
   */
  const failOpen = (degradedReason, errorDetail, apiCalled, elapsedMs) =>
    buildDecision({
      issue: issue.issue,
      staticModel,
      jevModel: null,
      shadow,
      overriddenByFloor: false,
      floorReasons: [],
      confidence: null,
      riskTier: null,
      expectedReviewChurn: null,
      borderline: false,
      reason: 'fallback_static',
      apiCalled,
      degraded: true,
      degradedReason,
      error: errorDetail,
      jevModelId: requestedModel,
      usage: null,
      elapsedMs,
      jev: null,
      timestamp,
    });

  if (!apiKey) {
    return failOpen(
      'missing_api_key',
      `${TYPESAFE_API_KEY_ENV} is not set; falling back to static label policy`,
      false,
      0
    );
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return failOpen('api_error', 'Global fetch is unavailable; falling back to static label policy', false, 0);
  }

  const payload = buildJevRequestPayload(issue, {
    model: requestedModel,
    secretKey: apiKey,
    extraTokens: options.extraRedactTokens,
  });
  const payloadJson = JSON.stringify(payload);
  if (Buffer.byteLength(payloadJson, 'utf8') > MAX_REQUEST_BYTES) {
    return failOpen('request_too_large', 'Serialized Jev request exceeds byte budget', false, 0);
  }

  const controller = new AbortController();
  let timedOut = false;
  /** @type {(err: Error) => void} */
  let rejectAbort = () => {};
  const abortPromise = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  abortPromise.catch(() => {
    // Expected when the request settles before abort/timeout fires.
  });

  const timer = setTimeout(() => {
    timedOut = true;
    const timeoutErr = Object.assign(new Error(`Jev request timed out after ${timeoutMs}ms`), { name: 'TimeoutError' });
    controller.abort(timeoutErr);
    rejectAbort(timeoutErr);
  }, timeoutMs);

  const onExternalAbort = () => {
    const rawReason = options.signal?.reason;
    const msg = rawReason instanceof Error ? rawReason.message : 'Request aborted';
    const abortErr = Object.assign(new Error(msg, rawReason !== undefined ? { cause: rawReason } : undefined), {
      name: 'AbortError',
    });
    controller.abort(abortErr);
    rejectAbort(abortErr);
  };

  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      return failOpen('api_aborted', 'Request aborted before dispatch', false, 0);
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  /**
   * @template T
   * @param {Promise<T>} work
   * @returns {Promise<T>}
   */
  const raceWithAbort = (work) => {
    work.catch(() => {
      // Suppress late rejection if timeout/abort settled first.
    });
    return Promise.race([work, abortPromise]);
  };

  const start = performance.now();
  let parsedBody;
  try {
    const response = await raceWithAbort(
      Promise.resolve().then(() =>
        fetchImpl(endpoint, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: payloadJson,
          signal: controller.signal,
        })
      )
    );

    if (!response || typeof response.ok !== 'boolean') {
      return failOpen(
        'invalid_api_response',
        'Jev fetch returned an invalid response object',
        true,
        Math.round(performance.now() - start)
      );
    }

    if (!response.ok) {
      if (typeof response.body?.cancel === 'function') {
        Promise.resolve()
          .then(() => response.body.cancel())
          .catch(() => {
            // Best-effort cancellation of error response body without blocking on stalled streams.
          });
      }
      controller.abort();
      const status = Number(response.status);
      const statusText = Number.isInteger(status) && status >= 100 && status <= 599 ? `HTTP ${status}` : 'an HTTP error';
      return failOpen(
        'api_http_error',
        `Jev API returned ${statusText}`,
        true,
        Math.round(performance.now() - start)
      );
    }

    parsedBody = await readBoundedResponseJson(response, raceWithAbort);
  } catch (err) {
    const elapsedMs = Math.round(performance.now() - start);
    const errName = /** @type {Error} */ (err)?.name;
    if (timedOut || errName === 'TimeoutError') {
      return failOpen(
        'api_timeout',
        `Jev request timed out after ${timeoutMs}ms; falling back to static label policy`,
        true,
        elapsedMs
      );
    }
    if (options.signal?.aborted || errName === 'AbortError') {
      return failOpen(
        'api_aborted',
        `Jev request aborted (${redactText(err, apiKey, { maxChars: MAX_ERROR_SNIPPET_CHARS })})`,
        true,
        elapsedMs
      );
    }
    return failOpen(
      'api_error',
      `Jev request failed: ${redactText(err, apiKey, { maxChars: MAX_ERROR_SNIPPET_CHARS })}`,
      true,
      elapsedMs
    );
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }

  const elapsedMs = Math.round(performance.now() - start);
  if (!parsedBody.ok) {
    return failOpen(
      parsedBody.reason || 'invalid_api_response',
      parsedBody.reason === 'response_too_large'
        ? `Jev response exceeded maximum allowed size (${MAX_RESPONSE_BYTES} bytes)`
        : 'Failed to parse Jev JSON response',
      true,
      elapsedMs
    );
  }

  const parsed = parseJevRouterResponse(parsedBody.data, requestedModel);
  if (!parsed.ok) {
    return failOpen('invalid_api_response', parsed.detail, true, elapsedMs);
  }

  const verdict = decideFromJevAnswers({
    staticModel,
    needsProModel: parsed.needsProModel,
    riskTier: parsed.riskTier,
    expectedReviewChurn: parsed.expectedReviewChurn,
    borderlineLow,
    borderlineHigh,
  });

  return buildDecision({
    issue: issue.issue,
    staticModel,
    jevModel: verdict.jevModel,
    shadow,
    overriddenByFloor: false,
    floorReasons: [],
    confidence: parsed.needsProModel,
    riskTier: parsed.riskTier,
    expectedReviewChurn: parsed.expectedReviewChurn,
    borderline: verdict.borderline,
    reason: verdict.reason,
    apiCalled: true,
    degraded: false,
    degradedReason: null,
    error: null,
    jevModelId: parsed.model,
    usage: parsed.usage,
    elapsedMs,
    jev: {
      needsProModel: parsed.needsProModel,
      riskTier: parsed.riskTier,
      riskTierConfidence: parsed.riskTierConfidence,
      expectedReviewChurn: parsed.expectedReviewChurn,
      expectedReviewChurnConfidence: parsed.expectedReviewChurnConfidence,
    },
    timestamp,
  });
}

/**
 * Append one JSONL telemetry record safely with 0600 permissions and no symlink traversal.
 * On platforms without O_NOFOLLOW (Windows), serializes the read-modify-write via a cross-process
 * O_EXCL writer lock so concurrent workers cannot lose records.
 *
 * @param {string} filePath
 * @param {TelemetryRecord} record
 * @param {{ useLockedFallback?: boolean, lockWaitMs?: number }} [options]
 */
export function appendTelemetryJsonl(filePath, record, options = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || CTRL_CHAR_RE.test(filePath)) {
    throw new Error('Invalid telemetry output path');
  }
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const line = `${JSON.stringify(record)}\n`;
  const useLockedFallback = options.useLockedFallback ?? !fs.constants.O_NOFOLLOW;

  if (!useLockedFallback) {
    const flags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      fs.constants.O_NOFOLLOW |
      (fs.constants.O_NONBLOCK || 0) |
      (fs.constants.O_NOCTTY || 0);
    const fd = fs.openSync(resolved, flags, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw new Error('Refusing to append telemetry to non-regular file');
      }
      if (process.platform !== 'win32') {
        try {
          fs.fchmodSync(fd, 0o600);
        } catch {
          // Best-effort mode hardening on filesystems that disallow fchmod.
        }
      }
      fs.writeFileSync(fd, line, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return;
  }

  // On Windows (where O_NOFOLLOW is 0), serialize read-modify-write under an O_EXCL writer lock
  // so concurrent workers never overwrite each other's JSONL records.
  const lockPath = `${resolved}.lock`;
  const release = acquireWriterLock(lockPath, {
    waitMs: options.lockWaitMs,
    throwOnError: true,
  });
  if (!release) {
    throw new Error('Timed out acquiring telemetry writer lock');
  }
  try {
    const prior = readRegularFileNoFollowSafe(resolved, { maxBytes: MAX_TELEMETRY_FILE_BYTES });
    if (prior.status === 'invalid' || prior.status === 'error' || (prior.status === 'ok' && prior.truncated)) {
      throw new Error('Refusing to append telemetry to unsafe or oversized output target');
    }
    const existing = prior.status === 'ok' ? prior.raw : '';
    writeFileAtomic(resolved, existing + line, { mode: 0o600 });
  } finally {
    release();
  }
}

/**
 * Format human-readable summary of a routing decision.
 *
 * @param {RouteDecision} decision
 * @returns {string}
 */
export function formatTextDecision(decision) {
  const issueLabel = decision.issue !== null ? `#${sanitizeSingleLine(decision.issue)}` : '(unnumbered)';
  const confStr = decision.confidence === null ? 'n/a' : decision.confidence.toFixed(3);
  const riskStr = decision.riskTier || 'n/a';
  const churnStr = decision.expectedReviewChurn || 'n/a';
  const modeStr = decision.shadow ? 'shadow' : 'active';
  const lines = [
    `Issue ${issueLabel} [${modeStr}]: selected=${decision.selectedModel} (static=${decision.staticModel}, jev=${decision.jevModel || 'n/a'})`,
    `Reason: ${sanitizeSingleLine(decision.reason)} | Floor: ${decision.overriddenByFloor ? decision.floorReasons.join(', ') : 'none'}`,
    `Signals: needs_pro_model=${confStr} | risk_tier=${riskStr} | expected_review_churn=${churnStr} | tokens=${decision.jevTokens}`,
  ];
  if (decision.degraded) {
    lines.push(
      `Degraded (${sanitizeSingleLine(decision.degradedReason)}): ${sanitizeSingleLine(decision.error || 'fell back to static policy')}`
    );
  }
  return lines.join('\n');
}

/**
 * @returns {string}
 */
export function formatHelp() {
  return [
    'Usage:',
    '  node scripts/route-worker-model-jev.mjs [options]',
    '',
    'Zero-dependency Jev (jev-1.14.0) dynamic model-tier router choosing between',
    `${MODEL_NEON_HIGH} and ${MODEL_PRO_ORCHESTRATOR} for autonomous worker queues.`,
    '',
    'Options:',
    '  -i, --input <path>        Issue JSON file path (or "-" for stdin)',
    '  --issue-json <json>       Inline issue JSON string',
    '  --issue <number>          Issue number (when constructing issue via flags)',
    '  --title <text>            Issue title',
    '  --body <text>             Issue body',
    '  --label <name>            Issue label (repeatable)',
    '  --module <path>           Touched module hint (repeatable)',
    '  --ac <text>               Acceptance criterion (repeatable)',
    '  --override <model>        Explicit model override (pro-orchestrator)',
    '  --force-pro               Force gemini-pro-orchestrator via explicit deterministic override',
    '  --static-model <model>    Caller-computed static baseline model',
    '  --shadow                  Shadow mode: keep selectedModel=staticModel, log Jev prediction',
    '  --json                    Emit structured JSON decision (default)',
    '  --text                    Emit human-readable text summary',
    '  --telemetry-out <path>    Append JSONL telemetry record atomically/safely (0600)',
    '  --jsonl-out <path>        Alias for --telemetry-out',
    `  --timeout-ms <ms>         HTTP timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})`,
    `  --model <id>              TypeSafe model ID (default: ${DEFAULT_JEV_MODEL})`,
    `  --endpoint <url>          System One endpoint (default: ${DEFAULT_JEV_ENDPOINT})`,
    '  -h, --help                Show this help message',
    '',
    'Environment:',
    `  ${TYPESAFE_API_KEY_ENV}          TypeSafe API key (if absent, falls back to static policy)`,
  ].join('\n');
}

/**
 * Parse CLI arguments for `scripts/route-worker-model-jev.mjs`.
 *
 * @param {string[]} [argv]
 * @returns {{
 *   help: boolean,
 *   inputPath: string | null,
 *   issueJson: string | null,
 *   issue: string | null,
 *   title: string | null,
 *   body: string | null,
 *   labels: string[],
 *   modules: string[],
 *   acceptanceCriteria: string[],
 *   override: string | null,
 *   forcePro: boolean,
 *   staticModel: string | null,
 *   shadow: boolean,
 *   format: 'json' | 'text',
 *   telemetryOut: string | null,
 *   timeoutMs: number,
 *   model: string,
 *   endpoint: string,
 * }}
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  const parsed = {
    help: false,
    inputPath: /** @type {string | null} */ (null),
    issueJson: /** @type {string | null} */ (null),
    issue: /** @type {string | null} */ (null),
    title: /** @type {string | null} */ (null),
    body: /** @type {string | null} */ (null),
    labels: /** @type {string[]} */ ([]),
    modules: /** @type {string[]} */ ([]),
    acceptanceCriteria: /** @type {string[]} */ ([]),
    override: /** @type {string | null} */ (null),
    forcePro: false,
    staticModel: /** @type {string | null} */ (null),
    shadow: false,
    format: /** @type {'json' | 'text'} */ ('json'),
    telemetryOut: /** @type {string | null} */ (null),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    model: DEFAULT_JEV_MODEL,
    endpoint: DEFAULT_JEV_ENDPOINT,
  };

  /**
   * @param {string} flag
   * @param {number} idx
   * @returns {string}
   */
  const nextValue = (flag, idx) => {
    if (idx + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[idx + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      parsed.help = true;
      continue;
    }
    if (arg === '--shadow') {
      parsed.shadow = true;
      continue;
    }
    if (arg === '--json') {
      parsed.format = 'json';
      continue;
    }
    if (arg === '--text') {
      parsed.format = 'text';
      continue;
    }
    if (arg === '--format') {
      const fmt = nextValue(arg, i++);
      if (fmt !== 'json' && fmt !== 'text') {
        throw new Error(`Invalid --format "${fmt}"; expected json or text`);
      }
      parsed.format = fmt;
      continue;
    }
    if (arg === '-i' || arg === '--input') {
      parsed.inputPath = nextValue(arg, i++);
      continue;
    }
    if (arg === '--issue-json') {
      parsed.issueJson = nextValue(arg, i++);
      continue;
    }
    if (arg === '--issue') {
      parsed.issue = nextValue(arg, i++);
      continue;
    }
    if (arg === '--title') {
      parsed.title = nextValue(arg, i++);
      continue;
    }
    if (arg === '--body') {
      parsed.body = nextValue(arg, i++);
      continue;
    }
    if (arg === '--label') {
      parsed.labels.push(nextValue(arg, i++));
      continue;
    }
    if (arg === '--module') {
      parsed.modules.push(nextValue(arg, i++));
      continue;
    }
    if (arg === '--ac') {
      parsed.acceptanceCriteria.push(nextValue(arg, i++));
      continue;
    }
    if (arg === '--override') {
      parsed.override = nextValue(arg, i++);
      continue;
    }
    if (arg === '--force-pro') {
      parsed.forcePro = true;
      continue;
    }
    if (arg === '--static-model') {
      parsed.staticModel = nextValue(arg, i++);
      continue;
    }
    if (arg === '--telemetry-out' || arg === '--jsonl-out') {
      parsed.telemetryOut = nextValue(arg, i++);
      continue;
    }
    if (arg === '--timeout-ms') {
      parsed.timeoutMs = Number(nextValue(arg, i++));
      continue;
    }
    if (arg === '--model') {
      parsed.model = nextValue(arg, i++);
      continue;
    }
    if (arg === '--endpoint') {
      parsed.endpoint = nextValue(arg, i++);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return parsed;
}

/**
 * Read bounded UTF-8 text from an async iterable stream (such as process.stdin).
 *
 * @param {AsyncIterable<string | Buffer>} stream
 * @returns {Promise<string>}
 */
async function readBoundedStream(stream) {
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_STDIN_BYTES) {
      throw new Error(`Input exceeds maximum allowed size (${MAX_STDIN_BYTES} bytes)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Read a bounded UTF-8 regular file from disk using a single no-follow descriptor (avoids TOCTOU/symlink tricks).
 *
 * @param {string} filePath
 * @returns {string}
 */
function readBoundedFile(filePath) {
  if (CTRL_CHAR_RE.test(filePath)) {
    throw new Error('Input file path contains control characters');
  }
  if (!fs.constants.O_NOFOLLOW) {
    const res = readRegularFileNoFollowSafe(path.resolve(filePath), { maxBytes: MAX_STDIN_BYTES });
    if (res.status !== 'ok' || res.truncated) {
      throw new Error(`Cannot read regular input file: ${filePath}`);
    }
    return res.raw;
  }
  let fd;
  try {
    fd = fs.openSync(filePath, NOFOLLOW_READ_FLAGS);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Input path is not a regular file: ${filePath}`);
    }
    if (stat.size > MAX_STDIN_BYTES) {
      throw new Error(`Input file exceeds maximum allowed size (${MAX_STDIN_BYTES} bytes)`);
    }
    const chunkSize = Math.min(64 * 1024, MAX_STDIN_BYTES + 1);
    const buf = Buffer.allocUnsafe(chunkSize);
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > MAX_STDIN_BYTES) {
        throw new Error(`Input file exceeds maximum allowed size (${MAX_STDIN_BYTES} bytes)`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup.
      }
    }
  }
}

/**
 * CLI entry point with injectable I/O for unit and integration tests.
 *
 * @param {string[]} [argv]
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   stdin?: AsyncIterable<string | Buffer>,
 *   stdout?: { write: (s: string) => any },
 *   stderr?: { write: (s: string) => any },
 *   fetchImpl?: typeof fetch,
 *   now?: () => string,
 * }} [io]
 * @returns {Promise<number>}
 */
export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const env = io.env || process.env;

  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`Error: ${redactText(err, env[TYPESAFE_API_KEY_ENV])}\n`);
    return 1;
  }

  if (args.help) {
    stdout.write(`${formatHelp()}\n`);
    return 0;
  }

  const hasDirectIssueArgs =
    args.issue !== null ||
    args.title !== null ||
    args.body !== null ||
    args.labels.length > 0 ||
    args.modules.length > 0 ||
    args.acceptanceCriteria.length > 0;

  let rawIssue;
  try {
    if (args.issueJson !== null) {
      rawIssue = JSON.parse(args.issueJson);
    } else if (args.inputPath && args.inputPath !== '-') {
      rawIssue = JSON.parse(readBoundedFile(args.inputPath));
    } else if (hasDirectIssueArgs && !args.inputPath && !io.stdin) {
      rawIssue = {};
    } else if (!args.inputPath && !io.stdin && process.stdin.isTTY) {
      if (hasDirectIssueArgs) {
        rawIssue = {};
      } else {
        stderr.write(`Error: No issue JSON input provided and stdin is an interactive TTY.\n\n${formatHelp()}\n`);
        return 1;
      }
    } else {
      const rawText = await readBoundedStream(io.stdin || process.stdin);
      if (!rawText.trim() && hasDirectIssueArgs) {
        rawIssue = {};
      } else {
        rawIssue = JSON.parse(rawText);
      }
    }
  } catch (err) {
    stderr.write(`Error reading/parsing issue input: ${redactText(err, env[TYPESAFE_API_KEY_ENV])}\n`);
    return 1;
  }

  if (!rawIssue || typeof rawIssue !== 'object' || Array.isArray(rawIssue)) {
    stderr.write('Error: Issue input must be a JSON object\n');
    return 1;
  }

  // Apply explicit CLI overrides on top of JSON input when provided.
  const mergedIssue = { ...rawIssue };
  if (args.issue !== null) mergedIssue.number = args.issue;
  if (args.title !== null) mergedIssue.title = args.title;
  if (args.body !== null) mergedIssue.body = args.body;
  if (args.labels.length > 0) {
    mergedIssue.labels = [...(Array.isArray(mergedIssue.labels) ? mergedIssue.labels : []), ...args.labels];
  }
  if (args.modules.length > 0) {
    mergedIssue.touchedModules = [
      ...(Array.isArray(mergedIssue.touchedModules) ? mergedIssue.touchedModules : []),
      ...args.modules,
    ];
  }
  if (args.acceptanceCriteria.length > 0) {
    mergedIssue.acceptanceCriteria = [
      ...(Array.isArray(mergedIssue.acceptanceCriteria) ? mergedIssue.acceptanceCriteria : []),
      ...args.acceptanceCriteria,
    ];
  }
  if (args.forcePro) {
    mergedIssue.forcePro = true;
  }
  if (args.override !== null) {
    if (normalizeModelTier(args.override) !== MODEL_PRO_ORCHESTRATOR) {
      stderr.write(
        `Error: Invalid --override model "${sanitizeSingleLine(args.override)}"; explicit overrides only force ${MODEL_PRO_ORCHESTRATOR}\n`
      );
      return 1;
    }
    mergedIssue.modelOverride = MODEL_PRO_ORCHESTRATOR;
  }
  if (args.staticModel !== null) {
    if (!normalizeModelTier(args.staticModel)) {
      stderr.write(`Error: Invalid --static-model value "${sanitizeSingleLine(args.staticModel)}"\n`);
      return 1;
    }
    mergedIssue.staticModel = args.staticModel;
  }

  let decision;
  try {
    decision = await routeWorkerModel(mergedIssue, {
      shadow: args.shadow,
      timeoutMs: args.timeoutMs,
      model: args.model,
      endpoint: args.endpoint,
      env,
      fetchImpl: io.fetchImpl,
      now: io.now,
    });
  } catch (err) {
    stderr.write(`Error routing worker model: ${redactText(err, env[TYPESAFE_API_KEY_ENV])}\n`);
    return 1;
  }

  // Preserve the decision even if the explicitly requested JSONL write fails.
  if (args.format === 'text') {
    stdout.write(`${formatTextDecision(decision)}\n`);
  } else {
    stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
  }

  if (args.telemetryOut) {
    try {
      appendTelemetryJsonl(args.telemetryOut, decision.telemetry);
    } catch (err) {
      stderr.write(`Error writing telemetry JSONL: ${redactText(err, env[TYPESAFE_API_KEY_ENV])}\n`);
      return 1;
    }
  }

  return 0;
}

function isDirectMainExecution() {
  if (typeof process.argv[1] !== 'string' || !process.argv[1]) return false;
  const resolveCanon = (/** @type {string} */ p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const invoked = resolveCanon(process.argv[1]);
  const current = resolveCanon(fileURLToPath(import.meta.url));
  return process.platform === 'win32'
    ? invoked.toLowerCase() === current.toLowerCase()
    : invoked === current;
}

if (isDirectMainExecution()) {
  runCli().then((code) => {
    process.exitCode = code;
  });
}

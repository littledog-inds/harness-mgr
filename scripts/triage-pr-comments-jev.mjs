#!/usr/bin/env node
// Advisory/shadow-mode Jev (jev-1.14.0) PR comment wake-filter (#1122).
// Evaluates PR review comments, reviews, and required check states before autonomous FIXPR loops
// boot a coding worker. Deterministic safety floors (CHANGES_REQUESTED, CodeQL/security alerts,
// failing required checks) always wake FIXPR before calling Jev ($0). Missing TYPESAFE_API_KEY,
// timeout (10s), API errors, or borderline confidence (<0.8) fail safe to wake: true.
// Zero runtime npm dependencies (Node >= 20, ESM).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readRegularFileNoFollowSafe,
  withCacheWipeLock,
  writeFileAtomic,
} from '../src/fs-safe.js';
import { redactSensitiveOutput } from '../src/redaction.js';

export const DEFAULT_JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const DEFAULT_JEV_MODEL = 'jev-1.14.0';
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.8;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MAX_EXCERPT_BYTES = 2 * 1024;
export const TYPESAFE_API_KEY_ENV = 'TYPESAFE_API_KEY';
export const TELEMETRY_PATH_ENV = 'HM_PR_COMMENT_TELEMETRY_PATH';
export const MIN_SHADOW_EVENTS_FOR_PROMOTION = 50;

export const CATEGORY_ACTIONABLE = 'actionable_code_change';
export const CATEGORY_SECURITY_BLOCKING = 'security_or_blocking_alert';
export const CATEGORY_QUESTION_HUMAN = 'question_needs_human';
export const CATEGORY_ALREADY_ADDRESSED_INFO = 'already_addressed_or_info';
export const CATEGORY_NIT_DEFER = 'nit_defer';
export const CATEGORY_UNCLASSIFIED = 'unclassified';

export const CATEGORIES = Object.freeze([
  CATEGORY_ACTIONABLE,
  CATEGORY_SECURITY_BLOCKING,
  CATEGORY_QUESTION_HUMAN,
  CATEGORY_ALREADY_ADDRESSED_INFO,
  CATEGORY_NIT_DEFER,
]);

export const ROUTE_FIXPR = 'fixpr_worker';
export const ROUTE_HUMAN = 'human_notification';
export const ROUTE_SKIP = 'skip';

const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_STDIN_BYTES = 8 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_TELEMETRY_APPEND_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_SNIPPET_CHARS = 240;
const MAX_BATCH_COMMENTS = 25;
const TRUNCATION_SUFFIX = '\n...[truncated]';
const NONBLOCK_READ_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOCTTY || 0);

const FAILING_CHECK_CONCLUSIONS = new Set([
  'failure',
  'failed',
  'fail',
  'error',
  'timed_out',
  'action_required',
  'startup_failure',
  'cancelled',
  'cancel',
  'stale',
]);

const PASSING_CHECK_CONCLUSIONS = new Set([
  'success',
  'pass',
  'neutral',
  'skipped',
  'skipping',
]);

const REVIEW_STATES = new Set([
  'CHANGES_REQUESTED',
  'APPROVED',
  'COMMENTED',
  'DISMISSED',
  'PENDING',
]);

const PR_LIFECYCLE_STATES = new Set([
  'OPEN',
  'CLOSED',
  'MERGED',
  'DRAFT',
]);

const SECURITY_SOURCE_TAGS = new Set([
  'codeql',
  'security',
  'code_scanning',
  'secret_scanning',
]);

const GENERIC_ACCOUNTS = new Set([
  'root',
  'admin',
  'administrator',
  'user',
  'runner',
  'node',
  'ubuntu',
  'vscode',
  'codespace',
  'bot',
]);

const KNOWN_BOT_AUTHORS_RE =
  /^(?:dependabot|renovate|codecov|coveralls|sonarcloud|netlify|vercel|github-actions|github-code-scanning|github-advanced-security|codeql|semgrep|snyk|gitleaks|zizmor|trivy|socket-security|ossf-scorecard|mergify|kodiak|coderabbitai|copilot)(?:\[bot\]|-bot)?$/i;

const SECURITY_SCANNER_AUTHORS_RE =
  /^(?:github-code-scanning|github-advanced-security|codeql|semgrep|snyk|gitleaks|zizmor|trivy|socket-security|ossf-scorecard)(?:\[bot\]|-bot)?$/i;

const DEPENDABOT_AUTHOR_RE = /^dependabot(?:\[bot\]|-bot)?$/i;

const SECURITY_ALERT_BODY_RE =
  /\b(?:codeql|code[\s-]?scanning|sarif|secret[\s-]?scanning|gitleaks|zizmor|CVE-\d{4}-\d{4,7}|CWE-\d{1,5}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|security\s+(?:alert|advisory|vulnerability|issue|finding|warning|bug|risk)|command\s+injection|shell\s+injection|sql\s+injection|path\s+traversal|symlink\s+traversal|prototype\s+pollution|arbitrary\s+code\s+execution|privilege\s+escalation|(?:leaked|exposed|hardcoded)\s+(?:secret|token|credential|api[\s-]?key|password|key)|(?:js|py|go|java|cpp|rb|cs|actions)\/(?:[a-z0-9-]+-)?(?:injection|traversal|redos|race|sanitization|escaping|xss|ssrf|csrf|rce|deserialization|overflow|exposure|leak|bypass|spoofing|forgery|taint|prototype-pollution|shell-command|uncontrolled-data|insecure-[a-z0-9-]+))\b/i;

const DEPENDABOT_SECURITY_BODY_RE =
  /\b(?:security|vulnerability|advisory|CVE-\d{4}-\d{4,7}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})\b/i;

const WIN_USERS_PATH_RE =
  /([A-Za-z]:)(\\\\|\\|\/)Users\2(?:[^\\/\s"'`<>|,;:)\]}]+(?:[ \t]+[^\\/\s"'`<>|,;:)\]}]+){0,3}(?=[\\/])|[^\\/\s"'`<>|,;:)\]}]+)/gi;
const WSL_MNT_USERS_PATH_RE =
  /(\/mnt\/[a-z]\/Users\/)(?:[^/\s"'`<>|,;:)\]}]+(?:[ \t]+[^/\s"'`<>|,;:)\]}]+){0,3}(?=\/)|[^/\s"'`<>|,;:)\]}]+)/gi;
const WSL_UNC_HOME_PATH_RE =
  /(\\\\wsl(?:\$|\.localhost)\\[^\\\s]+\\home\\|\/\/wsl(?:\$|\.localhost)\/[^/\s]+\/home\/)(?:[^\\/\s"'`<>|,;:)\]}]+(?:[ \t]+[^\\/\s"'`<>|,;:)\]}]+){0,3}(?=[\\/])|[^\\/\s"'`<>|,;:)\]}]+)/gi;
const POSIX_HOME_PATH_RE =
  /(?<![A-Za-z0-9_.-])(\/(?:Users|home)\/)(?:[^/\s"'`<>|,;:)\]}]+(?:[ \t]+[^/\s"'`<>|,;:)\]}]+){0,3}(?=\/)|[^/\s"'`<>|,;:)\]}]+)/g;

const SECURITY_TOOL_NAME_RE =
  /(?:codeql|semgrep|snyk|gitleaks|zizmor|trivy|sarif|security|code[\s-]?scanning|secret[\s-]?scanning|dependabot)/i;

// Keep all Jev question wording, criteria, and shared state in one auditable block.
export const JEV_COMMENT_TRIAGE_PROMPT = Object.freeze({
  state: Object.freeze({
    task: 'pr-comment-wake-triage',
    rule: 'Classify each PR review comment into one category based strictly on the provided comment metadata and redacted excerpt. When unsure whether a comment requests code changes, prefer actionable_code_change over skipping.',
  }),
  question: 'Which category best describes this PR review comment?',
  criteria: Object.freeze({
    [CATEGORY_ACTIONABLE]:
      'The comment requests a concrete code, test, config, build, or documentation change on this PR that has not yet been addressed.',
    [CATEGORY_SECURITY_BLOCKING]:
      'The comment reports a security vulnerability, secret leak, CodeQL/SAST finding, crash, data-loss bug, or blocking defect that must be fixed before merge.',
    [CATEGORY_QUESTION_HUMAN]:
      'The comment asks a design, product, architecture, scope, or clarification question directed at a human maintainer rather than requesting a clear mechanical code change.',
    [CATEGORY_ALREADY_ADDRESSED_INFO]:
      'The comment is an automated status summary, build/coverage/hygiene bot notice, praise/LGTM, or feedback on a thread that is already resolved or outdated.',
    [CATEGORY_NIT_DEFER]:
      'The comment is an optional stylistic nit, minor naming preference, or non-blocking follow-up suggestion explicitly framed as nit, optional, or non-blocking.',
  }),
});

/**
 * @typedef {{
 *   id: string,
 *   kind: 'comment' | 'review' | 'security_alert',
 *   author: string,
 *   authorType: 'bot' | 'human',
 *   reviewState: string | null,
 *   path: string | null,
 *   line: number | null,
 *   body: string,
 *   resolved: boolean,
 *   outdated: boolean,
 *   isSecurityAlert: boolean,
 *   authorRequestedPolish: boolean,
 * }} NormalizedComment
 */

/**
 * @typedef {{
 *   name: string,
 *   conclusion: string,
 *   required: boolean,
 * }} FailingCheck
 */

/**
 * @typedef {{
 *   repo: string | null,
 *   pr: number | null,
 *   eventId: string | null,
 *   headSha: string | null,
 *   authorRequestedPolish: boolean,
 *   changesRequestedDecision: boolean,
 *   comments: NormalizedComment[],
 *   failingRequiredChecks: FailingCheck[],
 * }} NormalizedPrInput
 */

/**
 * @typedef {{
 *   index: number,
 *   id: string,
 *   kind: 'comment' | 'review' | 'security_alert',
 *   author: string,
 *   authorType: 'bot' | 'human',
 *   reviewState: string | null,
 *   path: string | null,
 *   line: number | null,
 *   category: string,
 *   wake: boolean,
 *   effectiveWake: boolean,
 *   confidence: number,
 *   reason: string,
 *   route: 'fixpr_worker' | 'human_notification' | 'skip',
 *   source: 'deterministic_floor' | 'jev' | 'fallback',
 *   deterministicFloor: boolean,
 *   floorRule: string | null,
 *   fallbackApplied: boolean,
 *   excerpt: string,
 *   excerptBytes: number,
 *   excerptTruncated: boolean,
 *   redacted: boolean,
 *   probabilities: Record<string, number> | null,
 * }} CommentTriageResult
 */

/**
 * @typedef {{
 *   schemaVersion: number,
 *   mode: 'shadow' | 'active',
 *   shadow: boolean,
 *   model: string,
 *   requestedModel: string,
 *   endpoint: string,
 *   threshold: number,
 *   timeoutMs: number,
 *   repo: string | null,
 *   pr: number | null,
 *   eventId: string | null,
 *   headSha: string | null,
 *   wake: boolean,
 *   recommendedWake: boolean,
 *   effectiveWake: boolean,
 *   shadowWouldSkip: boolean,
 *   route: 'fixpr_worker' | 'human_notification' | 'skip',
 *   effectiveRoute: 'fixpr_worker' | 'human_notification' | 'skip',
 *   deterministicFloor: boolean,
 *   floorRules: string[],
 *   failingRequiredChecks: FailingCheck[],
 *   apiCalled: boolean,
 *   degraded: boolean,
 *   degradedReason: string | null,
 *   error: string | null,
 *   latencyMs: number,
 *   usage: { input_tokens: number, output_tokens: number } | null,
 *   summary: {
 *     total: number,
 *     wakeCount: number,
 *     skipCount: number,
 *     humanRouteCount: number,
 *     deterministicFloorCount: number,
 *     jevClassifiedCount: number,
 *     fallbackCount: number,
 *     byCategory: Record<string, number>,
 *   },
 *   comments: CommentTriageResult[],
 * }} PrCommentTriageReport
 */

/**
 * @param {string} value
 * @returns {string}
 */
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip C0/C1 terminal control characters so untrusted input cannot inject escape sequences into text output.
 *
 * @param {unknown} value
 * @returns {string}
 */
function sanitizeForTerminal(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
}

/**
 * @returns {string}
 */
function safeOsUsername() {
  try {
    return os.userInfo().username || '';
  } catch {
    // Some minimal containers have no passwd entry for the current UID.
    return '';
  }
}

/**
 * Redact bearer tokens, API keys, and control characters from error or diagnostic messages.
 *
 * @param {unknown} value
 * @param {string[]} [extraSecrets]
 * @returns {string}
 */
export function redactSecrets(value, extraSecrets = []) {
  let text = typeof value === 'string' ? value : value instanceof Error ? value.message : String(value ?? '');
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      text = text.replaceAll(secret, '[REDACTED]');
    }
  }
  text = redactSensitiveOutput(text, { homeDir: os.homedir() })
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(TYPESAFE_API_KEY\s*[:=]\s*)[^\s,;'"`]+/gi, '$1[REDACTED]')
    .replace(/\b(?:ts|sk|api|key)_[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED]')
    .replace(WIN_USERS_PATH_RE, (_m, drive, sep) => `${drive}${sep}Users${sep}<user>`)
    .replace(WSL_MNT_USERS_PATH_RE, '$1<user>')
    .replace(WSL_UNC_HOME_PATH_RE, '$1<user>')
    .replace(POSIX_HOME_PATH_RE, '$1<user>')
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ')
    .trim();
  const user = safeOsUsername();
  const host = os.hostname();
  if (user && user.length >= 3 && !GENERIC_ACCOUNTS.has(user.toLowerCase())) {
    text = text.replace(new RegExp(`(?<![\\w-])${escapeRegExp(user)}(?![\\w-])`, 'gi'), '<user>');
  }
  if (host && host.length >= 3 && !/^localhost(?:\.localdomain)?$/i.test(host)) {
    text = text.replace(new RegExp(`(?<![\\w-])${escapeRegExp(host)}(?![\\w-])`, 'gi'), '<host>');
  }
  if (text.length > MAX_ERROR_SNIPPET_CHARS) {
    return `${text.slice(0, MAX_ERROR_SNIPPET_CHARS)}...`;
  }
  return text;
}

/**
 * Truncate UTF-8 text to at most `maxBytes` bytes without splitting a multi-byte UTF-8 sequence.
 *
 * @param {string} text
 * @param {number} [maxBytes]
 * @returns {{ text: string, bytes: number, truncated: boolean }}
 */
export function truncateUtf8Bytes(text, maxBytes = MAX_EXCERPT_BYTES) {
  const input = String(text ?? '');
  const initialBytes = Buffer.byteLength(input, 'utf8');
  if (initialBytes <= maxBytes) {
    return { text: input, bytes: initialBytes, truncated: false };
  }
  if (maxBytes <= 0) {
    return { text: '', bytes: 0, truncated: initialBytes > 0 };
  }
  const suffixBytes = Buffer.byteLength(TRUNCATION_SUFFIX, 'utf8');
  const useSuffix = maxBytes > suffixBytes;
  const contentCap = useSuffix ? maxBytes - suffixBytes : maxBytes;
  const buf = Buffer.from(input, 'utf8');
  let end = Math.min(contentCap, buf.length);
  // Walk back past UTF-8 continuation bytes (10xxxxxx) so multi-byte characters are never split.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  let sliced = buf.subarray(0, end).toString('utf8');
  // Avoid cutting cleanly mid-line if a nearby newline preserves most of the budget.
  const lastNl = sliced.lastIndexOf('\n');
  if (useSuffix && lastNl > 0 && lastNl >= sliced.length * 0.75) {
    sliced = sliced.slice(0, lastNl);
  }
  const finalText = useSuffix ? `${sliced}${TRUNCATION_SUFFIX}` : sliced;
  return {
    text: finalText,
    bytes: Buffer.byteLength(finalText, 'utf8'),
    truncated: true,
  };
}

/**
 * Redact secrets, tokens, home paths, personal usernames, hostnames, and control characters from a
 * PR comment, then enforce the UTF-8 byte cap (`<= 2 KiB` by default). Redaction runs BEFORE
 * truncation so a cap can never slice a secret or path in half.
 *
 * @param {unknown} rawText
 * @param {{
 *   maxBytes?: number,
 *   extraSecrets?: string[],
 *   homeDir?: string,
 *   user?: string,
 *   host?: string,
 * }} [options]
 * @returns {{ excerpt: string, excerptBytes: number, truncated: boolean, redacted: boolean }}
 */
export function redactCommentExcerpt(rawText, options = {}) {
  const maxBytes = options.maxBytes === undefined ? MAX_EXCERPT_BYTES : options.maxBytes;
  const homeDir = typeof options.homeDir === 'string' ? options.homeDir : os.homedir();
  const user = typeof options.user === 'string' ? options.user : safeOsUsername();
  const host = typeof options.host === 'string' ? options.host : os.hostname();
  const extraSecrets = Array.isArray(options.extraSecrets) ? options.extraSecrets : [];

  const normalized = String(rawText ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  let scrubbed = normalized;
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      scrubbed = scrubbed.replaceAll(secret, '[REDACTED]');
    }
  }

  scrubbed = redactSensitiveOutput(scrubbed, { homeDir });
  const redactorTruncated =
    normalized.length > 256 * 1024 ||
    scrubbed.includes('[... earlier output truncated ...]') ||
    scrubbed.includes('[... oversized single-line output truncated ...]');
  scrubbed = scrubbed
    .replace(/Bearer[ \t]+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/(TYPESAFE_API_KEY[ \t]*[:=][ \t]*)[^\s,;'"`]+/gi, '$1[REDACTED]')
    .replace(/\b(?:ts|sk|api|key)_[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED]')
    .replace(/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{10,}\b/g, '[REDACTED]')
    .replace(WIN_USERS_PATH_RE, (_m, drive, sep) => `${drive}${sep}Users${sep}<user>`)
    .replace(WSL_MNT_USERS_PATH_RE, '$1<user>')
    .replace(WSL_UNC_HOME_PATH_RE, '$1<user>')
    .replace(POSIX_HOME_PATH_RE, '$1<user>')
    .replace(/(?<![A-Za-z0-9_.-])\/root(?=\/|\b)/g, '~')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]+/g, ' ');

  if (user && user.length >= 3 && !GENERIC_ACCOUNTS.has(user.toLowerCase())) {
    const userRe = new RegExp(`(?<![\\w-])${escapeRegExp(user)}(?![\\w-])`, 'gi');
    scrubbed = scrubbed.replace(userRe, '<user>');
  }
  if (host && host.length >= 3 && !/^localhost(?:\.localdomain)?$/i.test(host)) {
    const hostRe = new RegExp(`(?<![\\w-])${escapeRegExp(host)}(?![\\w-])`, 'gi');
    scrubbed = scrubbed.replace(hostRe, '<host>');
  }

  const redacted = scrubbed !== normalized;
  const bounded = truncateUtf8Bytes(scrubbed, maxBytes);
  return {
    excerpt: bounded.text,
    excerptBytes: bounded.bytes,
    truncated: bounded.truncated || redactorTruncated,
    redacted,
  };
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
    throw new Error(`Invalid endpoint URL: ${redactSecrets(endpoint)}`);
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
 * Extract author login and bot classification from a comment or review record.
 *
 * @param {Record<string, any>} item
 * @returns {{ author: string, authorType: 'bot' | 'human' }}
 */
function extractAuthor(item) {
  const userObj = item.user && typeof item.user === 'object'
    ? item.user
    : item.author && typeof item.author === 'object'
      ? item.author
      : null;
  const rawLogin =
    (typeof item.author === 'string' && item.author.trim()) ||
    (typeof userObj?.login === 'string' && userObj.login.trim()) ||
    (typeof userObj?.name === 'string' && userObj.name.trim()) ||
    (typeof item.authorLogin === 'string' && item.authorLogin.trim()) ||
    'unknown';
  const author = sanitizeForTerminal(rawLogin) || 'unknown';
  const explicitBot =
    item.isBot === true ||
    item.is_bot === true ||
    String(item.authorType || item.author_type || '').toLowerCase() === 'bot' ||
    String(userObj?.type || '').toLowerCase() === 'bot';
  const inferredBot =
    author.toLowerCase().endsWith('[bot]') ||
    KNOWN_BOT_AUTHORS_RE.test(author);
  return {
    author,
    authorType: explicitBot || inferredBot ? 'bot' : 'human',
  };
}

/**
 * Normalize one check entry and return a `FailingCheck` when it represents a failing required check.
 *
 * @param {unknown} rawCheck
 * @param {boolean} [fromFailingList]
 * @returns {FailingCheck | null}
 */
function normalizeFailingRequiredCheck(rawCheck, fromFailingList = false) {
  if (typeof rawCheck === 'string') {
    const name = sanitizeForTerminal(rawCheck);
    if (!name || !fromFailingList) return null;
    return { name, conclusion: 'failure', required: true };
  }
  if (!rawCheck || typeof rawCheck !== 'object' || Array.isArray(rawCheck)) {
    return null;
  }
  const obj = /** @type {Record<string, any>} */ (rawCheck);
  if (obj.required === false || obj.isRequired === false || obj.is_required === false) {
    return null;
  }
  const name =
    sanitizeForTerminal(obj.name || obj.context || obj.check || obj.title || obj.workflowName || 'unnamed-check') ||
    'unnamed-check';
  const candidates = [obj.conclusion, obj.state, obj.bucket, obj.status]
    .map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : ''))
    .filter((v) => v.length > 0);
  const failingValue = candidates.find((v) => FAILING_CHECK_CONCLUSIONS.has(v));
  if (failingValue) {
    return { name, conclusion: failingValue, required: true };
  }
  const passingValue = candidates.find((v) => PASSING_CHECK_CONCLUSIONS.has(v));
  if (passingValue) {
    return null;
  }
  if (fromFailingList) {
    return { name, conclusion: candidates[0] || 'failure', required: true };
  }
  return null;
}

/**
 * Shared predicate for explicit security/CodeQL alert markers across standalone records and envelopes.
 *
 * @param {Record<string, any>} item
 * @param {string} [defaultKind]
 * @returns {boolean}
 */
function hasExplicitSecurityAlertMarker(item, defaultKind = 'comment') {
  const sourceTag = String(item.source || item.alertSource || '').trim().toLowerCase();
  const hasNativeRule = Boolean(
    item.rule &&
    typeof item.rule === 'object' &&
    !Array.isArray(item.rule) &&
    (item.rule.id || item.rule.security_severity_level || item.rule.name)
  );
  const hasNativeSecurityTool = Boolean(
    item.tool &&
    typeof item.tool === 'object' &&
    !Array.isArray(item.tool) &&
    typeof item.tool.name === 'string' &&
    SECURITY_TOOL_NAME_RE.test(item.tool.name)
  );
  const hasNativeAlertFields = Boolean(
    (item.most_recent_instance && typeof item.most_recent_instance === 'object') ||
    item.secret_type ||
    item.security_advisory ||
    item.security_vulnerability
  );
  return Boolean(
    defaultKind === 'security_alert' ||
    item.kind === 'security_alert' ||
    item.isSecurityAlert === true ||
    item.is_security_alert === true ||
    item.securityAlert === true ||
    Boolean(item.alertType) ||
    Boolean(item.ruleId) ||
    SECURITY_SOURCE_TAGS.has(sourceTag) ||
    hasNativeRule ||
    hasNativeSecurityTool ||
    hasNativeAlertFields
  );
}

/**
 * Select the effective review state across aliases (`reviewState`, `review_state`, `state`).
 * Conservatively prefers `CHANGES_REQUESTED` if any populated alias carries it.
 *
 * @param {unknown[]} values
 * @returns {string | null}
 */
function selectReviewState(values) {
  /** @type {string | null} */
  let first = null;
  for (const val of values) {
    if (typeof val === 'string' && val.trim()) {
      const upper = sanitizeForTerminal(val).toUpperCase();
      if (upper === 'CHANGES_REQUESTED') return 'CHANGES_REQUESTED';
      if (first === null) first = upper;
    }
  }
  return first;
}

/**
 * Normalize a comment, review, or security alert object into a uniform record.
 *
 * @param {unknown} rawItem
 * @param {number} index
 * @param {'comment' | 'review' | 'security_alert'} defaultKind
 * @param {boolean} prAuthorRequestedPolish
 * @returns {NormalizedComment}
 */
function normalizeCommentItem(rawItem, index, defaultKind, prAuthorRequestedPolish) {
  const item = rawItem && typeof rawItem === 'object' && !Array.isArray(rawItem)
    ? /** @type {Record<string, any>} */ (rawItem)
    : {};
  const id =
    item.id !== undefined && item.id !== null && String(item.id).trim()
      ? sanitizeForTerminal(String(item.id))
      : `${defaultKind}_${index}`;
  const { author, authorType } = extractAuthor(item);
  const reviewState = selectReviewState([item.reviewState, item.review_state, item.state]);
  const isSecurityAlert = hasExplicitSecurityAlertMarker(item, defaultKind);
  const kind = isSecurityAlert
    ? 'security_alert'
    : item.kind === 'review' || defaultKind === 'review' || Boolean(reviewState && !item.path)
      ? 'review'
      : 'comment';
  const rawPath =
    item.path ??
    item.file ??
    item.filePath ??
    item.file_path ??
    item.most_recent_instance?.location?.path;
  const filePath = typeof rawPath === 'string' && rawPath.trim() ? sanitizeForTerminal(rawPath) : null;
  const rawLine =
    item.line ??
    item.original_line ??
    item.start_line ??
    item.position ??
    item.most_recent_instance?.location?.start_line;
  const parsedLine = Number(rawLine);
  const line = Number.isInteger(parsedLine) && parsedLine > 0 ? parsedLine : null;
  const bodyParts = [];
  if (typeof item.title === 'string' && item.title.trim()) bodyParts.push(item.title.trim());
  if (typeof item.ruleId === 'string' && item.ruleId.trim()) bodyParts.push(`[${item.ruleId.trim()}]`);
  else if (typeof item.rule?.id === 'string' && item.rule.id.trim()) bodyParts.push(`[${item.rule.id.trim()}]`);
  if (typeof item.rule?.description === 'string' && item.rule.description.trim()) {
    bodyParts.push(item.rule.description.trim());
  }
  if (typeof item.body === 'string' && item.body.trim()) bodyParts.push(item.body.trim());
  else if (typeof item.message === 'string' && item.message.trim()) bodyParts.push(item.message.trim());
  else if (typeof item.most_recent_instance?.message?.text === 'string' && item.most_recent_instance.message.text.trim()) {
    bodyParts.push(item.most_recent_instance.message.text.trim());
  } else if (typeof item.text === 'string' && item.text.trim()) bodyParts.push(item.text.trim());
  else if (typeof item.secret_type_display_name === 'string' && item.secret_type_display_name.trim()) {
    bodyParts.push(item.secret_type_display_name.trim());
  }
  const body = bodyParts.join('\n');

  const resolved = item.resolved === true || item.isResolved === true || item.threadResolved === true || item.thread_resolved === true;
  const outdated = item.outdated === true || item.isOutdated === true;
  const authorRequestedPolish = Boolean(
    prAuthorRequestedPolish ||
    item.authorRequestedPolish === true ||
    item.author_requested_polish === true ||
    item.polishRequested === true
  );

  return {
    id,
    kind,
    author,
    authorType,
    reviewState,
    path: filePath,
    line,
    body,
    resolved,
    outdated,
    isSecurityAlert,
    authorRequestedPolish,
  };
}

/**
 * Normalize PR comment/review JSON input. Accepts:
 * - A PR event envelope `{ repo?, pr?, reviews?, comments?, reviewComments?, checks?, requiredChecks?, statusCheckRollup?, failingChecks?, securityAlerts?, authorRequestedPolish? }`
 * - An array of comment/review objects
 * - A single comment/review object
 *
 * @param {unknown} rawInput
 * @param {{ authorRequestedPolish?: boolean }} [options]
 * @returns {NormalizedPrInput}
 */
export function normalizePrInput(rawInput, options = {}) {
  if (rawInput === null || rawInput === undefined || typeof rawInput !== 'object') {
    throw new Error('Input must be a PR event JSON object or an array of comment/review objects');
  }

  const cliPolish = Boolean(options.authorRequestedPolish);

  /** @type {NormalizedComment[]} */
  const comments = [];
  /** @type {Map<string, number>} */
  const explicitIdToIndex = new Map();

  /**
   * Append one normalized item; skips null/non-object entries. When an explicit ID appears more
   * than once in the same GitHub ID namespace (`review`, `review_comment`, `issue_comment`,
   * `security_alert`), conservatively merges safety markers so a stricter review state, security
   * alert, or body is never discarded while keeping distinct GitHub numeric ID spaces separate.
   *
   * @param {unknown} rawItem
   * @param {'comment' | 'review' | 'security_alert'} defaultKind
   * @param {boolean} polishFlag
   * @param {'review' | 'review_comment' | 'issue_comment' | 'security_alert'} [idScope]
   */
  const pushItem = (rawItem, defaultKind, polishFlag, idScope) => {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      return;
    }
    const rec = /** @type {Record<string, any>} */ (rawItem);
    const normalizedItem = normalizeCommentItem(rec, comments.length, defaultKind, polishFlag);
    const effectiveScope =
      idScope ||
      (normalizedItem.kind === 'review'
        ? 'review'
        : normalizedItem.kind === 'security_alert'
          ? 'security_alert'
          : rec.path || rec.diff_hunk || rec.pull_request_review_id
            ? 'review_comment'
            : 'issue_comment');
    const explicitId =
      rec.id !== undefined && rec.id !== null && String(rec.id).trim()
        ? `${effectiveScope}:${sanitizeForTerminal(String(rec.id))}`
        : '';
    if (explicitId && explicitIdToIndex.has(explicitId)) {
      const existing = comments[/** @type {number} */ (explicitIdToIndex.get(explicitId))];
      if (normalizedItem.reviewState === 'CHANGES_REQUESTED' || (!existing.reviewState && normalizedItem.reviewState)) {
        existing.reviewState = normalizedItem.reviewState;
      }
      if (normalizedItem.isSecurityAlert) {
        existing.isSecurityAlert = true;
        existing.kind = 'security_alert';
      }
      if (normalizedItem.authorRequestedPolish) {
        existing.authorRequestedPolish = true;
      }
      existing.resolved = existing.resolved && normalizedItem.resolved;
      existing.outdated = existing.outdated && normalizedItem.outdated;
      if (
        (existing.author === 'unknown' && normalizedItem.author !== 'unknown') ||
        (!SECURITY_SCANNER_AUTHORS_RE.test(existing.author) && SECURITY_SCANNER_AUTHORS_RE.test(normalizedItem.author))
      ) {
        existing.author = normalizedItem.author;
        existing.authorType = normalizedItem.authorType;
      }
      if (normalizedItem.body && !existing.body.includes(normalizedItem.body)) {
        existing.body = existing.body ? `${existing.body}\n${normalizedItem.body}` : normalizedItem.body;
      }
      if (!existing.path && normalizedItem.path) existing.path = normalizedItem.path;
      if (!existing.line && normalizedItem.line) existing.line = normalizedItem.line;
      return;
    }
    const idx = comments.push(normalizedItem) - 1;
    if (explicitId) {
      explicitIdToIndex.set(explicitId, idx);
    }
  };

  /**
   * Normalize a review or comment entry and any nested inline comments it contains.
   *
   * @param {unknown} rawEntry
   * @param {'comment' | 'review'} defaultKind
   * @param {boolean} polishFlag
   * @param {'review' | 'review_comment' | 'issue_comment' | 'security_alert'} [entryScope]
   */
  const pushEntryWithNestedComments = (rawEntry, defaultKind, polishFlag, entryScope) => {
    pushItem(rawEntry, defaultKind, polishFlag, entryScope ?? (defaultKind === 'review' ? 'review' : undefined));
    if (rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry)) {
      const r = /** @type {Record<string, any>} */ (rawEntry);
      for (const nested of [r.comments, r.reviewComments, r.review_comments]) {
        if (!Array.isArray(nested)) continue;
        for (const comment of nested) {
          pushItem(comment, 'comment', polishFlag, 'review_comment');
        }
      }
    }
  };

  if (Array.isArray(rawInput)) {
    for (const item of rawInput) {
      pushEntryWithNestedComments(item, 'comment', cliPolish);
    }
    return {
      repo: null,
      pr: null,
      eventId: null,
      headSha: null,
      authorRequestedPolish: cliPolish,
      changesRequestedDecision: false,
      comments,
      failingRequiredChecks: [],
    };
  }

  const obj = /** @type {Record<string, any>} */ (rawInput);
  const reviewDecision = selectReviewState([obj.reviewDecision, obj.review_decision]);
  const changesRequestedDecision = reviewDecision === 'CHANGES_REQUESTED';
  const singularCheckObjects = [obj.check_run, obj.checkRun, obj.check_suite, obj.checkSuite, obj.check].filter(
    (entry) => Boolean(entry && typeof entry === 'object' && !Array.isArray(entry))
  );
  const isCommitStatusWebhook = Boolean(
    typeof obj.context === 'string' &&
    obj.context.trim() &&
    typeof obj.state === 'string' &&
    obj.state.trim() &&
    !REVIEW_STATES.has(obj.state.trim().toUpperCase()) &&
    !PR_LIFECYCLE_STATES.has(obj.state.trim().toUpperCase())
  );
  const isEnvelope =
    Array.isArray(obj.comments) ||
    Array.isArray(obj.reviews) ||
    Array.isArray(obj.reviewComments) ||
    Array.isArray(obj.review_comments) ||
    Boolean(obj.comment && typeof obj.comment === 'object' && !Array.isArray(obj.comment)) ||
    Boolean(obj.review && typeof obj.review === 'object' && !Array.isArray(obj.review)) ||
    Boolean(obj.alert && typeof obj.alert === 'object' && !Array.isArray(obj.alert)) ||
    singularCheckObjects.length > 0 ||
    isCommitStatusWebhook ||
    Array.isArray(obj.checks) ||
    Array.isArray(obj.requiredChecks) ||
    Array.isArray(obj.required_checks) ||
    Array.isArray(obj.statusCheckRollup) ||
    Array.isArray(obj.checkRuns) ||
    Array.isArray(obj.check_runs) ||
    Array.isArray(obj.failingChecks) ||
    Array.isArray(obj.failing_checks) ||
    Array.isArray(obj.securityAlerts) ||
    Array.isArray(obj.security_alerts) ||
    obj.checkConclusion !== undefined ||
    obj.check_conclusion !== undefined ||
    obj.reviewDecision !== undefined ||
    obj.review_decision !== undefined;

  const authorRequestedPolish = Boolean(
    cliPolish ||
    obj.authorRequestedPolish ||
    obj.author_requested_polish ||
    obj.polishRequested
  );

  const repo = typeof obj.repo === 'string' && obj.repo.trim()
    ? sanitizeForTerminal(obj.repo)
    : typeof obj.repository === 'string' && obj.repository.trim()
      ? sanitizeForTerminal(obj.repository)
      : typeof obj.repository?.full_name === 'string' && obj.repository.full_name.trim()
        ? sanitizeForTerminal(obj.repository.full_name)
        : null;
  const issuePrNumber =
    obj.issue && typeof obj.issue === 'object' && !Array.isArray(obj.issue) && obj.issue.pull_request
      ? obj.issue.number
      : undefined;
  const checkRunPrNumber =
    obj.check_run?.pull_requests?.[0]?.number ??
    obj.check_suite?.pull_requests?.[0]?.number;
  const rawPr =
    obj.pr ??
    obj.prNumber ??
    obj.pr_number ??
    obj.pullRequestNumber ??
    obj.pull_request?.number ??
    issuePrNumber ??
    checkRunPrNumber ??
    obj.number;
  const parsedPr = Number(rawPr);
  const pr = Number.isInteger(parsedPr) && parsedPr > 0 ? parsedPr : null;
  const eventId = typeof obj.eventId === 'string' && obj.eventId.trim()
    ? sanitizeForTerminal(obj.eventId)
    : typeof obj.event_id === 'string' && obj.event_id.trim()
      ? sanitizeForTerminal(obj.event_id)
      : null;
  const headSha = typeof obj.headSha === 'string' && obj.headSha.trim()
    ? sanitizeForTerminal(obj.headSha)
    : typeof obj.head_sha === 'string' && obj.head_sha.trim()
      ? sanitizeForTerminal(obj.head_sha)
      : typeof obj.pull_request?.head?.sha === 'string' && obj.pull_request.head.sha.trim()
        ? sanitizeForTerminal(obj.pull_request.head.sha)
        : null;

  /** @type {FailingCheck[]} */
  const failingRequiredChecks = [];
  const seenCheckKeys = new Set();

  /** @param {FailingCheck | null} check */
  const addFailingCheck = (check) => {
    if (!check) return;
    const key = `${check.name.toLowerCase()}:${check.conclusion}`;
    if (!seenCheckKeys.has(key)) {
      seenCheckKeys.add(key);
      failingRequiredChecks.push(check);
    }
  };

  for (const checkObj of singularCheckObjects) {
    addFailingCheck(normalizeFailingRequiredCheck(checkObj, false));
  }
  if (isCommitStatusWebhook) {
    addFailingCheck(normalizeFailingRequiredCheck(obj, false));
  }
  for (const rawConclusion of [obj.checkConclusion, obj.check_conclusion]) {
    if (typeof rawConclusion === 'string' && rawConclusion.trim()) {
      addFailingCheck(
        normalizeFailingRequiredCheck({
          name: obj.checkName || obj.check_name || 'required-check',
          conclusion: rawConclusion,
          required: obj.checkRequired !== false && obj.check_required !== false,
        })
      );
    }
  }

  if (!isEnvelope) {
    // Single comment, review, or security alert object.
    // Recognize native security alerts BEFORE checking PR lifecycle states (e.g. CodeQL alert with `state: 'open'`),
    // and treat bare metadata-only objects (`{ pr: 37 }`, `{}`) or PR lifecycle objects (`{ state: 'OPEN', pr: 37 }`) as empty events.
    const isSingleSecurityAlert = hasExplicitSecurityAlertMarker(obj, 'comment');
    const rawSingleState = selectReviewState([obj.reviewState, obj.review_state, obj.state]);
    const isBarePrLifecycle =
      !isSingleSecurityAlert &&
      Boolean(rawSingleState && PR_LIFECYCLE_STATES.has(rawSingleState)) &&
      obj.kind !== 'comment' &&
      obj.kind !== 'review';
    const hasSingleReviewOrContent = Boolean(
      isSingleSecurityAlert ||
      obj.kind === 'comment' ||
      obj.kind === 'review' ||
      (rawSingleState && REVIEW_STATES.has(rawSingleState)) ||
      (typeof obj.body === 'string' && obj.body.trim().length > 0) ||
      (typeof obj.message === 'string' && obj.message.trim().length > 0) ||
      (typeof obj.text === 'string' && obj.text.trim().length > 0) ||
      (typeof obj.title === 'string' && obj.title.trim().length > 0)
    );
    if (!isBarePrLifecycle && hasSingleReviewOrContent) {
      pushItem(obj, isSingleSecurityAlert ? 'security_alert' : 'comment', authorRequestedPolish);
    }
    return {
      repo,
      pr,
      eventId,
      headSha,
      authorRequestedPolish,
      changesRequestedDecision,
      comments,
      failingRequiredChecks,
    };
  }

  // Preserve a standalone review/alert/comment that also carries nested `comments: [...]` or `checks: []`,
  // while avoiding turning a PR object (`state: 'OPEN'`, PR description `body`) into a synthetic review.
  const rawTopState = selectReviewState([obj.reviewState, obj.review_state, obj.state]) || '';
  const isTopSecurityAlert = hasExplicitSecurityAlertMarker(obj, 'comment');
  const isTopReview = Boolean(
    obj.kind === 'review' ||
    (typeof obj.reviewState === 'string' && obj.reviewState.trim()) ||
    (typeof obj.review_state === 'string' && obj.review_state.trim()) ||
    REVIEW_STATES.has(rawTopState)
  );
  const hasTopBody = Boolean(
    (typeof obj.body === 'string' && obj.body.trim().length > 0) ||
      (typeof obj.message === 'string' && obj.message.trim().length > 0) ||
      (typeof obj.text === 'string' && obj.text.trim().length > 0)
  );
  const topAuthor = extractAuthor(obj).author;
  const isTopSecurityScannerAuthor = SECURITY_SCANNER_AUTHORS_RE.test(topAuthor);
  const looksLikePrMetadataObject = Boolean(
    PR_LIFECYCLE_STATES.has(rawTopState) ||
    obj.pull_request !== undefined ||
    Array.isArray(obj.reviews) ||
    typeof obj.title === 'string'
  );
  const isTopExplicitComment = Boolean(
    isTopSecurityScannerAuthor ||
    (hasTopBody && (obj.kind === 'comment' || !looksLikePrMetadataObject))
  );
  if (isTopSecurityAlert || isTopReview || isTopExplicitComment) {
    const topKind = isTopSecurityAlert ? 'security_alert' : isTopReview ? 'review' : 'comment';
    pushItem(obj, topKind, authorRequestedPolish);
  }

  for (const list of [obj.checks, obj.requiredChecks, obj.required_checks, obj.statusCheckRollup, obj.checkRuns, obj.check_runs]) {
    if (!Array.isArray(list)) continue;
    for (const check of list) {
      addFailingCheck(normalizeFailingRequiredCheck(check, false));
    }
  }
  for (const list of [obj.failingChecks, obj.failing_checks]) {
    if (!Array.isArray(list)) continue;
    for (const check of list) {
      addFailingCheck(normalizeFailingRequiredCheck(check, true));
    }
  }

  if (obj.review && typeof obj.review === 'object' && !Array.isArray(obj.review)) {
    pushEntryWithNestedComments(obj.review, 'review', authorRequestedPolish);
  }
  if (Array.isArray(obj.reviews)) {
    for (const review of obj.reviews) {
      pushEntryWithNestedComments(review, 'review', authorRequestedPolish);
    }
  }
  if (obj.comment && typeof obj.comment === 'object' && !Array.isArray(obj.comment)) {
    pushEntryWithNestedComments(obj.comment, 'comment', authorRequestedPolish, isTopReview ? 'review_comment' : undefined);
  }
  if (Array.isArray(obj.comments)) {
    for (const comment of obj.comments) {
      pushEntryWithNestedComments(comment, 'comment', authorRequestedPolish, isTopReview ? 'review_comment' : undefined);
    }
  }
  for (const list of [obj.reviewComments, obj.review_comments]) {
    if (!Array.isArray(list)) continue;
    for (const comment of list) {
      pushItem(comment, 'comment', authorRequestedPolish, 'review_comment');
    }
  }
  if (obj.alert && typeof obj.alert === 'object' && !Array.isArray(obj.alert)) {
    pushItem(obj.alert, 'security_alert', authorRequestedPolish, 'security_alert');
  }
  for (const list of [obj.securityAlerts, obj.security_alerts]) {
    if (!Array.isArray(list)) continue;
    for (const alert of list) {
      pushItem(alert, 'security_alert', authorRequestedPolish, 'security_alert');
    }
  }

  return {
    repo,
    pr,
    eventId,
    headSha,
    authorRequestedPolish,
    changesRequestedDecision,
    comments,
    failingRequiredChecks,
  };
}

/**
 * Evaluate deterministic wake floors on a single comment/review BEFORE calling Jev ($0).
 * Always wakes on CHANGES_REQUESTED reviews and CodeQL/security alerts.
 *
 * @param {NormalizedComment} comment
 * @returns {{ rule: string, category: string, reason: string } | null}
 */
export function evaluateDeterministicFloor(comment) {
  if (comment.reviewState === 'CHANGES_REQUESTED') {
    return {
      rule: 'changes_requested_review',
      category: CATEGORY_SECURITY_BLOCKING,
      reason: 'Deterministic safety floor: review state is CHANGES_REQUESTED',
    };
  }
  if (comment.isSecurityAlert || comment.kind === 'security_alert') {
    return {
      rule: 'security_or_codeql_alert',
      category: CATEGORY_SECURITY_BLOCKING,
      reason: 'Deterministic safety floor: explicit security or CodeQL alert',
    };
  }
  if (SECURITY_SCANNER_AUTHORS_RE.test(comment.author)) {
    return {
      rule: 'security_or_codeql_alert',
      category: CATEGORY_SECURITY_BLOCKING,
      reason: `Deterministic safety floor: security scanner comment from ${comment.author}`,
    };
  }
  if (DEPENDABOT_AUTHOR_RE.test(comment.author) && DEPENDABOT_SECURITY_BODY_RE.test(comment.body)) {
    return {
      rule: 'security_or_codeql_alert',
      category: CATEGORY_SECURITY_BLOCKING,
      reason: 'Deterministic safety floor: Dependabot security advisory comment',
    };
  }
  if (SECURITY_ALERT_BODY_RE.test(comment.body)) {
    return {
      rule: 'security_or_codeql_alert',
      category: CATEGORY_SECURITY_BLOCKING,
      reason: 'Deterministic safety floor: CodeQL or security alert pattern detected in comment',
    };
  }
  return null;
}

/**
 * Build one batched TypeSafe System One request payload with one Choice question per eligible comment.
 *
 * @param {Array<{
 *   questionKey: string,
 *   id: string,
 *   kind: string,
 *   authorType: string,
 *   reviewState: string | null,
 *   path: string | null,
 *   line: number | null,
 *   resolved: boolean,
 *   outdated: boolean,
 *   excerpt: string,
 * }>} eligibleEntries
 * @param {{ model?: string, authorRequestedPolish?: boolean }} [options]
 * @returns {{ model: string, state: Record<string, any>, questions: Record<string, any> }}
 */
export function buildJevRequestPayload(eligibleEntries, options = {}) {
  const model = options.model || DEFAULT_JEV_MODEL;
  /** @type {Record<string, any>} */
  const questions = {};
  for (const entry of eligibleEntries) {
    questions[entry.questionKey] = {
      type: 'choice',
      instructions: {
        question: JEV_COMMENT_TRIAGE_PROMPT.question,
        comment: {
          id: entry.id,
          kind: entry.kind,
          author_type: entry.authorType,
          review_state: entry.reviewState,
          file_path: entry.path,
          line: entry.line,
          thread_resolved: entry.resolved,
          outdated: entry.outdated,
          excerpt: entry.excerpt,
        },
      },
      criteria: { ...JEV_COMMENT_TRIAGE_PROMPT.criteria },
    };
  }
  return {
    model,
    state: {
      ...JEV_COMMENT_TRIAGE_PROMPT.state,
      author_requested_polish: Boolean(options.authorRequestedPolish),
    },
    questions,
  };
}

/**
 * Map a validated Jev Choice answer into `{ category, wake, route, confidence, reason, fallbackApplied }`.
 * Pure decision table in code: confidence < threshold always fails safe to `wake: true`.
 *
 * @param {{
 *   choice: string,
 *   confidence: number,
 *   threshold: number,
 *   authorRequestedPolish: boolean,
 * }} params
 * @returns {{
 *   category: string,
 *   wake: boolean,
 *   route: 'fixpr_worker' | 'human_notification' | 'skip',
 *   confidence: number,
 *   reason: string,
 *   fallbackApplied: boolean,
 * }}
 */
export function decideWakeFromChoice({ choice, confidence, threshold, authorRequestedPolish }) {
  if (confidence < threshold) {
    return {
      category: choice,
      wake: true,
      route: ROUTE_FIXPR,
      confidence,
      reason: `Borderline confidence (${confidence.toFixed(3)} < ${threshold}) for ${choice}; defaulting to wake: true`,
      fallbackApplied: true,
    };
  }
  if (choice === CATEGORY_ACTIONABLE) {
    return {
      category: choice,
      wake: true,
      route: ROUTE_FIXPR,
      confidence,
      reason: `Actionable code change requested (confidence ${confidence.toFixed(3)})`,
      fallbackApplied: false,
    };
  }
  if (choice === CATEGORY_SECURITY_BLOCKING) {
    return {
      category: choice,
      wake: true,
      route: ROUTE_FIXPR,
      confidence,
      reason: `Security or blocking alert classified by Jev (confidence ${confidence.toFixed(3)})`,
      fallbackApplied: false,
    };
  }
  if (choice === CATEGORY_QUESTION_HUMAN) {
    return {
      category: choice,
      wake: false,
      route: ROUTE_HUMAN,
      confidence,
      reason: `Human design or clarification question; route to human notification (confidence ${confidence.toFixed(3)})`,
      fallbackApplied: false,
    };
  }
  if (choice === CATEGORY_ALREADY_ADDRESSED_INFO) {
    return {
      category: choice,
      wake: false,
      route: ROUTE_SKIP,
      confidence,
      reason: `Informational or already-addressed comment; skip FIXPR wake (confidence ${confidence.toFixed(3)})`,
      fallbackApplied: false,
    };
  }
  if (choice === CATEGORY_NIT_DEFER) {
    if (authorRequestedPolish) {
      return {
        category: choice,
        wake: true,
        route: ROUTE_FIXPR,
        confidence,
        reason: `Nit comment with author polish requested; wake FIXPR (confidence ${confidence.toFixed(3)})`,
        fallbackApplied: false,
      };
    }
    return {
      category: choice,
      wake: false,
      route: ROUTE_SKIP,
      confidence,
      reason: `Optional nit comment; defer FIXPR wake (confidence ${confidence.toFixed(3)})`,
      fallbackApplied: false,
    };
  }
  return {
    category: CATEGORY_UNCLASSIFIED,
    wake: true,
    route: ROUTE_FIXPR,
    confidence: 0,
    reason: `Unknown category "${sanitizeForTerminal(choice)}"; defaulting to wake: true`,
    fallbackApplied: true,
  };
}

/**
 * Parse and validate a single Jev Choice answer entry.
 *
 * @param {unknown} rawAnswer
 * @returns {{ choice: string, confidence: number, probabilities: Record<string, number> | null } | null}
 */
export function parseChoiceAnswer(rawAnswer) {
  if (!rawAnswer || typeof rawAnswer !== 'object' || Array.isArray(rawAnswer)) {
    return null;
  }
  const ans = /** @type {Record<string, any>} */ (rawAnswer);
  if (ans.type !== 'choice' || typeof ans.choice !== 'string' || !CATEGORIES.includes(ans.choice)) {
    return null;
  }
  if (ans.probabilities !== undefined) {
    if (!ans.probabilities || typeof ans.probabilities !== 'object' || Array.isArray(ans.probabilities)) {
      return null;
    }
    /** @type {Record<string, number>} */
    const probabilities = {};
    let totalProb = 0;
    let maxProb = -1;
    for (const [key, value] of Object.entries(ans.probabilities)) {
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
        return null;
      }
      totalProb += value;
      if (value > maxProb) maxProb = value;
      if (CATEGORIES.includes(key)) {
        probabilities[key] = value;
      }
    }
    for (const category of CATEGORIES) {
      if (probabilities[category] === undefined) {
        probabilities[category] = 0;
      }
    }
    const chosenProb = ans.probabilities[ans.choice];
    if (typeof chosenProb !== 'number' || !Number.isFinite(chosenProb) || chosenProb < 0 || chosenProb > 1) {
      return null;
    }
    // Reject impossible probability distributions (must sum near 1.0 and choice must be a top probability).
    if (totalProb < 0.95 || totalProb > 1.05 || chosenProb + 1e-9 < maxProb) {
      return null;
    }
    return { choice: ans.choice, confidence: chosenProb, probabilities };
  }
  if (typeof ans.confidence === 'number' && Number.isFinite(ans.confidence) && ans.confidence >= 0 && ans.confidence <= 1) {
    return { choice: ans.choice, confidence: ans.confidence, probabilities: null };
  }
  return null;
}

/**
 * Read a bounded JSON response body from a Fetch Response object while honoring an abort race.
 *
 * @param {any} response
 * @param {<T>(work: Promise<T>) => Promise<T>} raceWithAbort
 * @returns {Promise<any>}
 */
async function readBoundedResponseJson(response, raceWithAbort) {
  if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    const readStream = (async () => {
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;
      for await (const chunk of response.body) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
        total += buf.length;
        if (total > MAX_RESPONSE_BYTES) {
          throw Object.assign(new Error(`Jev response exceeded ${MAX_RESPONSE_BYTES} bytes`), {
            code: 'EFBIG',
          });
        }
        chunks.push(buf);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    })();
    return raceWithAbort(readStream);
  }
  if (typeof response.text === 'function') {
    const raw = await raceWithAbort(Promise.resolve(response.text()));
    if (Buffer.byteLength(String(raw ?? ''), 'utf8') > MAX_RESPONSE_BYTES) {
      throw Object.assign(new Error(`Jev response exceeded ${MAX_RESPONSE_BYTES} bytes`), {
        code: 'EFBIG',
      });
    }
    return JSON.parse(String(raw));
  }
  if (typeof response.json === 'function') {
    return raceWithAbort(Promise.resolve(response.json()));
  }
  throw new Error('Response does not provide body, text(), or json()');
}

/**
 * Build the final report envelope and summary counts.
 *
 * @param {{
 *   shadow: boolean,
 *   model: string,
 *   requestedModel: string,
 *   endpoint: string,
 *   threshold: number,
 *   timeoutMs: number,
 *   repo: string | null,
 *   pr: number | null,
 *   eventId: string | null,
 *   headSha: string | null,
 *   changesRequestedDecision?: boolean,
 *   failingRequiredChecks: FailingCheck[],
 *   apiCalled: boolean,
 *   degraded: boolean,
 *   degradedReason: string | null,
 *   error: string | null,
 *   latencyMs: number,
 *   usage: { input_tokens: number, output_tokens: number } | null,
 *   comments: CommentTriageResult[],
 * }} params
 * @returns {PrCommentTriageReport}
 */
function buildReport(params) {
  const floorRuleSet = new Set();
  if (params.changesRequestedDecision) {
    floorRuleSet.add('changes_requested_review');
  }
  if (params.failingRequiredChecks.length > 0) {
    floorRuleSet.add('failing_required_check');
  }
  /** @type {Record<string, number>} */
  const byCategory = {};
  let wakeCount = 0;
  let skipCount = 0;
  let humanRouteCount = 0;
  let deterministicFloorCount = 0;
  let jevClassifiedCount = 0;
  let fallbackCount = 0;

  for (const c of params.comments) {
    byCategory[c.category] = (byCategory[c.category] || 0) + 1;
    if (c.wake) wakeCount += 1;
    else if (c.route === ROUTE_HUMAN) humanRouteCount += 1;
    else skipCount += 1;
    if (c.deterministicFloor) {
      deterministicFloorCount += 1;
      if (c.floorRule) floorRuleSet.add(c.floorRule);
    }
    if (c.source === 'jev') jevClassifiedCount += 1;
    if (c.fallbackApplied) fallbackCount += 1;
  }

  const hasFailingChecks = params.failingRequiredChecks.length > 0;
  const hasPrLevelFloor = hasFailingChecks || Boolean(params.changesRequestedDecision);
  const hasAnySignal = hasPrLevelFloor || params.comments.length > 0;
  const recommendedWake = hasPrLevelFloor || wakeCount > 0;
  const effectiveWake = params.shadow ? hasAnySignal : recommendedWake;
  const shadowWouldSkip = Boolean(params.shadow && hasAnySignal && !recommendedWake);
  const route = recommendedWake
    ? ROUTE_FIXPR
    : humanRouteCount > 0
      ? ROUTE_HUMAN
      : ROUTE_SKIP;
  const effectiveRoute = params.shadow && hasAnySignal ? ROUTE_FIXPR : route;

  return {
    schemaVersion: 1,
    mode: params.shadow ? 'shadow' : 'active',
    shadow: params.shadow,
    model: params.model,
    requestedModel: params.requestedModel,
    endpoint: params.endpoint,
    threshold: params.threshold,
    timeoutMs: params.timeoutMs,
    repo: params.repo,
    pr: params.pr,
    eventId: params.eventId,
    headSha: params.headSha,
    wake: effectiveWake,
    recommendedWake,
    effectiveWake,
    shadowWouldSkip,
    route,
    effectiveRoute,
    deterministicFloor: floorRuleSet.size > 0,
    floorRules: [...floorRuleSet],
    failingRequiredChecks: params.failingRequiredChecks,
    apiCalled: params.apiCalled,
    degraded: params.degraded,
    degradedReason: params.degradedReason,
    error: params.error,
    latencyMs: params.latencyMs,
    usage: params.usage,
    summary: {
      total: params.comments.length,
      wakeCount,
      skipCount,
      humanRouteCount,
      deterministicFloorCount,
      jevClassifiedCount,
      fallbackCount,
      byCategory,
    },
    comments: params.comments,
  };
}

/**
 * Evaluate PR comments, reviews, and required check states using deterministic wake floors first
 * and `jev-1.14.0` for remaining comments. Fail-safe defaults to `wake: true` on any error, missing
 * `TYPESAFE_API_KEY`, timeout (`10s`), or confidence `< 0.8`.
 *
 * @param {unknown} rawInput
 * @param {{
 *   shadow?: boolean,
 *   apiKey?: string,
 *   env?: Record<string, string | undefined>,
 *   endpoint?: string,
 *   model?: string,
 *   threshold?: number,
 *   timeoutMs?: number,
 *   maxExcerptBytes?: number,
 *   authorRequestedPolish?: boolean,
 *   fetchImpl?: typeof fetch,
 *   signal?: AbortSignal,
 *   identity?: { homeDir?: string, user?: string, host?: string },
 * }} [options]
 * @returns {Promise<PrCommentTriageReport>}
 */
export async function triagePrComments(rawInput, options = {}) {
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);

  const shadow = Boolean(options.shadow);
  const threshold = options.threshold === undefined ? DEFAULT_CONFIDENCE_THRESHOLD : Number(options.threshold);
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new Error(`threshold must be a finite number in (0, 1], got: ${options.threshold}`);
  }

  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Number(options.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be a positive finite number <= ${MAX_TIMEOUT_MS}, got: ${options.timeoutMs}`);
  }

  const maxExcerptBytes = options.maxExcerptBytes === undefined ? MAX_EXCERPT_BYTES : Number(options.maxExcerptBytes);
  if (!Number.isInteger(maxExcerptBytes) || maxExcerptBytes < 64 || maxExcerptBytes > MAX_EXCERPT_BYTES) {
    throw new Error(`maxExcerptBytes must be an integer in [64, ${MAX_EXCERPT_BYTES}], got: ${options.maxExcerptBytes}`);
  }

  const requestedModel = typeof options.model === 'string' && options.model.trim()
    ? options.model.trim()
    : DEFAULT_JEV_MODEL;
  if (!SAFE_MODEL_RE.test(requestedModel)) {
    throw new Error(`Invalid model identifier: ${redactSecrets(requestedModel)}`);
  }

  const endpoint = validateEndpointUrl(options.endpoint || DEFAULT_JEV_ENDPOINT);
  const env = options.env || process.env;
  const rawApiKey = options.apiKey !== undefined ? options.apiKey : env[TYPESAFE_API_KEY_ENV];
  const apiKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';
  const extraSecrets = [apiKey, env.TYPESAFE_API_KEY, env.GH_TOKEN, env.GITHUB_TOKEN].filter(
    (s) => typeof s === 'string' && s.length >= 4
  );

  const normalized = normalizePrInput(rawInput, {
    authorRequestedPolish: options.authorRequestedPolish,
  });

  const redactOpts = {
    maxBytes: maxExcerptBytes,
    extraSecrets,
    ...options.identity,
  };

  /** @type {CommentTriageResult[]} */
  const results = [];
  /** @type {Array<{
   *   resultIndex: number,
   *   questionKey: string,
   *   id: string,
   *   kind: string,
   *   authorType: string,
   *   reviewState: string | null,
   *   path: string | null,
   *   line: number | null,
   *   resolved: boolean,
   *   outdated: boolean,
   *   authorRequestedPolish: boolean,
   *   excerpt: string,
   * }>} */
  const eligible = [];

  const redactMeta = (/** @type {string | null} */ value, maxBytes = 256) => {
    if (!value) return null;
    const cleaned = redactCommentExcerpt(value, { ...redactOpts, maxBytes }).excerpt;
    return cleaned || null;
  };
  const redactedRepo = redactMeta(normalized.repo);
  const redactedEventId = redactMeta(normalized.eventId);
  const redactedHeadSha = redactMeta(normalized.headSha, 128);
  const redactedFailingChecks = normalized.failingRequiredChecks.map((check) => ({
    ...check,
    name: redactMeta(check.name) || 'unnamed-check',
  }));
  const failingCheckNames = redactedFailingChecks.map((c) => c.name);
  const hasFailingChecks = failingCheckNames.length > 0;
  const hasChangesRequestedDecision = normalized.changesRequestedDecision;
  // Keep per-comment failing-check reason bounded to avoid O(comments * checks) output blowup;
  // the complete list is preserved in `report.failingRequiredChecks`.
  const failingCheckSummary = hasFailingChecks
    ? failingCheckNames
        .slice(0, 3)
        .map((n) => (n.length > 80 ? `${n.slice(0, 80)}...` : n))
        .join(', ') +
      (failingCheckNames.length > 3 ? ` (+${failingCheckNames.length - 3} more)` : '')
    : '';

  for (let i = 0; i < normalized.comments.length; i += 1) {
    const comment = normalized.comments[i];
    const scrubbed = redactCommentExcerpt(comment.body, redactOpts);
    const scrubbedId =
      redactCommentExcerpt(comment.id, { ...redactOpts, maxBytes: 128 }).excerpt || `comment_${i}`;
    const scrubbedAuthor = redactCommentExcerpt(comment.author, {
      ...redactOpts,
      maxBytes: 128,
    }).excerpt || 'unknown';
    const scrubbedPath = comment.path
      ? redactCommentExcerpt(comment.path, { ...redactOpts, maxBytes: 256 }).excerpt
      : null;

    const floor = evaluateDeterministicFloor(comment);
    if (floor) {
      results.push({
        index: i,
        id: scrubbedId,
        kind: comment.kind,
        author: scrubbedAuthor,
        authorType: comment.authorType,
        reviewState: comment.reviewState,
        path: scrubbedPath,
        line: comment.line,
        category: floor.category,
        wake: true,
        effectiveWake: true,
        confidence: 1,
        reason: floor.reason,
        route: ROUTE_FIXPR,
        source: 'deterministic_floor',
        deterministicFloor: true,
        floorRule: floor.rule,
        fallbackApplied: false,
        excerpt: scrubbed.excerpt,
        excerptBytes: scrubbed.excerptBytes,
        excerptTruncated: scrubbed.truncated,
        redacted: scrubbed.redacted,
        probabilities: null,
      });
      continue;
    }

    if (hasFailingChecks || hasChangesRequestedDecision) {
      const floorRule = hasFailingChecks ? 'failing_required_check' : 'changes_requested_review';
      const floorReason = hasFailingChecks
        ? `Deterministic safety floor: failing required check(s): ${failingCheckSummary}`
        : 'Deterministic safety floor: PR reviewDecision is CHANGES_REQUESTED';
      results.push({
        index: i,
        id: scrubbedId,
        kind: comment.kind,
        author: scrubbedAuthor,
        authorType: comment.authorType,
        reviewState: comment.reviewState,
        path: scrubbedPath,
        line: comment.line,
        category: CATEGORY_SECURITY_BLOCKING,
        wake: true,
        effectiveWake: true,
        confidence: 1,
        reason: floorReason,
        route: ROUTE_FIXPR,
        source: 'deterministic_floor',
        deterministicFloor: true,
        floorRule,
        fallbackApplied: false,
        excerpt: scrubbed.excerpt,
        excerptBytes: scrubbed.excerptBytes,
        excerptTruncated: scrubbed.truncated,
        redacted: scrubbed.redacted,
        probabilities: null,
      });
      continue;
    }

    const resultIndex = results.length;
    results.push({
      index: i,
      id: scrubbedId,
      kind: comment.kind,
      author: scrubbedAuthor,
      authorType: comment.authorType,
      reviewState: comment.reviewState,
      path: scrubbedPath,
      line: comment.line,
      category: CATEGORY_UNCLASSIFIED,
      wake: true,
      effectiveWake: true,
      confidence: 0,
      reason: 'pending',
      route: ROUTE_FIXPR,
      source: 'fallback',
      deterministicFloor: false,
      floorRule: null,
      fallbackApplied: true,
      excerpt: scrubbed.excerpt,
      excerptBytes: scrubbed.excerptBytes,
      excerptTruncated: scrubbed.truncated,
      redacted: scrubbed.redacted,
      probabilities: null,
    });
    eligible.push({
      resultIndex,
      questionKey: `comment_${i}`,
      id: scrubbedId,
      kind: comment.kind,
      authorType: comment.authorType,
      reviewState: comment.reviewState,
      path: scrubbedPath,
      line: comment.line,
      resolved: comment.resolved,
      outdated: comment.outdated,
      authorRequestedPolish: comment.authorRequestedPolish,
      excerpt: scrubbed.excerpt,
    });
  }

  // Deterministic floors handled everything (or there are no comments); skip network call ($0).
  if (eligible.length === 0) {
    return buildReport({
      shadow,
      model: requestedModel,
      requestedModel,
      endpoint,
      threshold,
      timeoutMs,
      repo: redactedRepo,
      pr: normalized.pr,
      eventId: redactedEventId,
      headSha: redactedHeadSha,
      changesRequestedDecision: hasChangesRequestedDecision,
      failingRequiredChecks: redactedFailingChecks,
      apiCalled: false,
      degraded: false,
      degradedReason: null,
      error: null,
      latencyMs: elapsed(),
      usage: null,
      comments: results,
    });
  }

  /**
   * Fail-safe helper: default all specified eligible entries to `wake: true`.
   *
   * @param {typeof eligible} entries
   * @param {string} reasonCode
   * @param {string} detail
   */
  const applyFailSafe = (entries, reasonCode, detail) => {
    for (const entry of entries) {
      const target = results[entry.resultIndex];
      target.category = CATEGORY_UNCLASSIFIED;
      target.wake = true;
      target.effectiveWake = true;
      target.confidence = 0;
      target.reason = `${reasonCode}: ${detail}`;
      target.route = ROUTE_FIXPR;
      target.source = 'fallback';
      target.fallbackApplied = true;
      target.probabilities = null;
    }
  };

  if (!apiKey) {
    const detail = `${TYPESAFE_API_KEY_ENV} is not set; defaulting to wake: true`;
    applyFailSafe(eligible, 'missing_api_key', detail);
    return buildReport({
      shadow,
      model: requestedModel,
      requestedModel,
      endpoint,
      threshold,
      timeoutMs,
      repo: redactedRepo,
      pr: normalized.pr,
      eventId: redactedEventId,
      headSha: redactedHeadSha,
      changesRequestedDecision: hasChangesRequestedDecision,
      failingRequiredChecks: redactedFailingChecks,
      apiCalled: false,
      degraded: true,
      degradedReason: 'missing_api_key',
      error: detail,
      latencyMs: elapsed(),
      usage: null,
      comments: results,
    });
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    const detail = 'Global fetch is unavailable; defaulting to wake: true';
    applyFailSafe(eligible, 'api_error', detail);
    return buildReport({
      shadow,
      model: requestedModel,
      requestedModel,
      endpoint,
      threshold,
      timeoutMs,
      repo: redactedRepo,
      pr: normalized.pr,
      eventId: redactedEventId,
      headSha: redactedHeadSha,
      changesRequestedDecision: hasChangesRequestedDecision,
      failingRequiredChecks: redactedFailingChecks,
      apiCalled: false,
      degraded: true,
      degradedReason: 'api_error',
      error: detail,
      latencyMs: elapsed(),
      usage: null,
      comments: results,
    });
  }

  let responseModel = requestedModel;
  let apiCalled = false;
  let degraded = false;
  /** @type {string | null} */
  let degradedReason = null;
  /** @type {string | null} */
  let errorDetail = null;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let hasUsage = false;

  const overallDeadline = Date.now() + timeoutMs;

  for (let offset = 0; offset < eligible.length; offset += MAX_BATCH_COMMENTS) {
    const remainingEntries = eligible.slice(offset);
    const remainingMs = overallDeadline - Date.now();
    if (remainingMs <= 0) {
      const detail = `Jev request timed out after ${timeoutMs}ms; defaulting to wake: true`;
      applyFailSafe(remainingEntries, 'api_timeout', detail);
      degraded = true;
      degradedReason = degradedReason || 'api_timeout';
      errorDetail = errorDetail || detail;
      break;
    }

    const batch = eligible.slice(offset, offset + MAX_BATCH_COMMENTS);
    const payload = buildJevRequestPayload(batch, {
      model: requestedModel,
      authorRequestedPolish: normalized.authorRequestedPolish,
    });

    const controller = new AbortController();
    let timedOut = false;
    /** @type {(err: Error) => void} */
    let rejectAbort = () => {};
    const abortPromise = new Promise((_, reject) => {
      rejectAbort = reject;
    });
    // Prevent unhandled rejection when request settles before timeout/abort.
    abortPromise.catch(() => {
      // Expected when the request completes before timeout or abort.
    });

    const timer = setTimeout(() => {
      timedOut = true;
      const timeoutErr = Object.assign(new Error(`Jev request timed out after ${timeoutMs}ms`), {
        name: 'TimeoutError',
      });
      controller.abort(timeoutErr);
      rejectAbort(timeoutErr);
    }, remainingMs);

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
        const detail = 'Request aborted before dispatch; defaulting to wake: true';
        applyFailSafe(remainingEntries, 'api_error', detail);
        degraded = true;
        degradedReason = degradedReason || 'api_error';
        errorDetail = errorDetail || detail;
        break;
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
        // Suppress late rejection if timeout or external abort settled the race first.
      });
      return Promise.race([work, abortPromise]);
    };

    let data = null;
    let batchFailed = false;
    let stopDispatching = false;
    try {
      apiCalled = true;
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
            body: JSON.stringify(payload),
            signal: controller.signal,
          })
        )
      );

      if (!response || typeof response.ok !== 'boolean') {
        const detail = 'Jev fetch returned an invalid response object; defaulting to wake: true';
        applyFailSafe(batch, 'invalid_api_response', detail);
        degraded = true;
        degradedReason = degradedReason || 'invalid_api_response';
        errorDetail = errorDetail || detail;
        batchFailed = true;
      } else if (!response.ok) {
        controller.abort();
        if (response.body && typeof response.body.cancel === 'function') {
          try {
            // Fire-and-forget body cancellation so a stalled cancel() promise can never block fail-safe fallback.
            Promise.resolve(response.body.cancel()).catch(() => {
              // Best-effort cancellation of unused error response body.
            });
          } catch {
            // Best-effort synchronous cancellation guard.
          }
        }
        const status = Number(response.status);
        const statusText = Number.isInteger(status) && status >= 100 && status <= 599 ? `HTTP ${status}` : 'an HTTP error';
        const detail = `Jev API returned ${statusText}; defaulting to wake: true`;
        applyFailSafe(batch, 'api_http_error', detail);
        degraded = true;
        degradedReason = degradedReason || 'api_http_error';
        errorDetail = errorDetail || detail;
        batchFailed = true;
      } else {
        try {
          data = await readBoundedResponseJson(response, raceWithAbort);
        } catch (err) {
          if (timedOut || controller.signal.aborted) throw err;
          const detail = `Failed to parse Jev JSON response (${redactSecrets(err, extraSecrets)}); defaulting to wake: true`;
          applyFailSafe(batch, 'invalid_api_response', detail);
          degraded = true;
          degradedReason = degradedReason || 'invalid_api_response';
          errorDetail = errorDetail || detail;
          batchFailed = true;
        }
      }
    } catch (err) {
      const errName = /** @type {Error} */ (err)?.name;
      if (timedOut || errName === 'TimeoutError') {
        const detail = `Jev request timed out after ${timeoutMs}ms; defaulting to wake: true`;
        applyFailSafe(remainingEntries, 'api_timeout', detail);
        degraded = true;
        degradedReason = degradedReason || 'api_timeout';
        errorDetail = errorDetail || detail;
        stopDispatching = true;
      } else if (options.signal?.aborted || errName === 'AbortError') {
        const detail = `Jev request aborted (${redactSecrets(err, extraSecrets)}); defaulting to wake: true`;
        applyFailSafe(remainingEntries, 'api_timeout', detail);
        degraded = true;
        degradedReason = degradedReason || 'api_timeout';
        errorDetail = errorDetail || detail;
        stopDispatching = true;
      } else {
        const detail = `Jev request failed (${redactSecrets(err, extraSecrets)}); defaulting to wake: true`;
        applyFailSafe(batch, 'api_error', detail);
        degraded = true;
        degradedReason = degradedReason || 'api_error';
        errorDetail = errorDetail || detail;
      }
      batchFailed = true;
    } finally {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }

    if (stopDispatching) break;
    if (batchFailed) continue;

    if (!data || typeof data !== 'object' || Array.isArray(data) || !data.answers || typeof data.answers !== 'object' || Array.isArray(data.answers)) {
      const detail = 'Jev response missing valid answers map; defaulting to wake: true';
      applyFailSafe(batch, 'invalid_api_response', detail);
      degraded = true;
      degradedReason = degradedReason || 'invalid_api_response';
      errorDetail = errorDetail || detail;
      continue;
    }

    const rawRespModel = typeof data.model === 'string' ? data.model.trim() : '';
    if (rawRespModel && SAFE_MODEL_RE.test(rawRespModel)) {
      responseModel = rawRespModel;
    }
    if (
      data.usage &&
      typeof data.usage === 'object' &&
      Number.isInteger(data.usage.input_tokens) &&
      data.usage.input_tokens >= 0 &&
      Number.isInteger(data.usage.output_tokens) &&
      data.usage.output_tokens >= 0
    ) {
      totalInputTokens += data.usage.input_tokens;
      totalOutputTokens += data.usage.output_tokens;
      hasUsage = true;
    }

    for (const entry of batch) {
      const target = results[entry.resultIndex];
      const rawAnswer = Object.prototype.hasOwnProperty.call(data.answers, entry.questionKey)
        ? data.answers[entry.questionKey]
        : null;
      const parsedAnswer = parseChoiceAnswer(rawAnswer);
      if (!parsedAnswer) {
        degraded = true;
        degradedReason = degradedReason || 'partial_invalid_answers';
        errorDetail = errorDetail || 'One or more comment answers in Jev response were missing or invalid';
        target.category = CATEGORY_UNCLASSIFIED;
        target.wake = true;
        target.effectiveWake = true;
        target.confidence = 0;
        target.reason = `invalid_comment_answer: missing or invalid Choice answer for ${entry.questionKey}; defaulting to wake: true`;
        target.route = ROUTE_FIXPR;
        target.source = 'fallback';
        target.fallbackApplied = true;
        target.probabilities = null;
        continue;
      }

      const decision = decideWakeFromChoice({
        choice: parsedAnswer.choice,
        confidence: parsedAnswer.confidence,
        threshold,
        authorRequestedPolish: entry.authorRequestedPolish,
      });
      target.category = decision.category;
      target.wake = decision.wake;
      target.effectiveWake = shadow ? true : decision.wake;
      target.confidence = decision.confidence;
      target.reason = decision.reason;
      target.route = decision.route;
      target.source = 'jev';
      target.fallbackApplied = decision.fallbackApplied;
      target.probabilities = parsedAnswer.probabilities;
    }
  }

  return buildReport({
    shadow,
    model: responseModel,
    requestedModel,
    endpoint,
    threshold,
    timeoutMs,
    repo: redactedRepo,
    pr: normalized.pr,
    eventId: redactedEventId,
    headSha: redactedHeadSha,
    changesRequestedDecision: hasChangesRequestedDecision,
    failingRequiredChecks: redactedFailingChecks,
    apiCalled,
    degraded,
    degradedReason,
    error: errorDetail,
    latencyMs: elapsed(),
    usage: hasUsage ? { input_tokens: totalInputTokens, output_tokens: totalOutputTokens } : null,
    comments: results,
  });
}

/**
 * Build a privacy-safe shadow-mode JSONL telemetry record from a triage report.
 * Excludes raw comment text and secrets while preserving full category/confidence/wake metrics.
 *
 * @param {PrCommentTriageReport} report
 * @param {{ recordedAt?: string }} [options]
 * @returns {Record<string, any>}
 */
export function buildTelemetryRecord(report, options = {}) {
  return {
    schemaVersion: 1,
    recordedAt: options.recordedAt || new Date().toISOString(),
    mode: report.mode,
    shadow: report.shadow,
    repo: report.repo,
    pr: report.pr,
    eventId: report.eventId,
    headSha: report.headSha,
    model: report.model,
    threshold: report.threshold,
    wake: report.wake,
    recommendedWake: report.recommendedWake,
    effectiveWake: report.effectiveWake,
    shadowWouldSkip: report.shadowWouldSkip,
    route: report.route,
    effectiveRoute: report.effectiveRoute,
    deterministicFloor: report.deterministicFloor,
    floorRules: report.floorRules,
    failingRequiredChecks: report.failingRequiredChecks.map((c) => c.name),
    apiCalled: report.apiCalled,
    degraded: report.degraded,
    degradedReason: report.degradedReason,
    latencyMs: report.latencyMs,
    usage: report.usage,
    summary: report.summary,
    comments: report.comments.map((c) => ({
      id: c.id,
      kind: c.kind,
      authorType: c.authorType,
      reviewState: c.reviewState,
      category: c.category,
      wake: c.wake,
      effectiveWake: c.effectiveWake,
      confidence: c.confidence,
      route: c.route,
      source: c.source,
      deterministicFloor: c.deterministicFloor,
      floorRule: c.floorRule,
      fallbackApplied: c.fallbackApplied,
      excerptBytes: c.excerptBytes,
      excerptTruncated: c.excerptTruncated,
      redacted: c.redacted,
      reason: c.reason,
    })),
  };
}

/**
 * Summarize shadow-mode JSONL telemetry across PR events to track precision and verify zero
 * missed actionable comments over 50+ labeled shadow-mode PR events.
 *
 * @param {string} jsonlText
 * @param {{ minEvents?: number }} [options]
 * @returns {{
 *   events: number,
 *   shadowEvents: number,
 *   wouldSkipEvents: number,
 *   humanRoutedEvents: number,
 *   deterministicFloorEvents: number,
 *   degradedEvents: number,
 *   labeledEvents: number,
 *   labeledShadowEvents: number,
 *   missedActionableEvents: number,
 *   minEventsRequired: number,
 *   readyForPromotion: boolean,
 * }}
 */
export function summarizeShadowTelemetry(jsonlText, options = {}) {
  const minEvents =
    options.minEvents === undefined
      ? MIN_SHADOW_EVENTS_FOR_PROMOTION
      : typeof options.minEvents === 'number'
        ? options.minEvents
        : NaN;
  if (!Number.isInteger(minEvents) || minEvents < 1) {
    throw new Error(`minEvents must be a positive integer >= 1, got: ${options.minEvents}`);
  }
  const lines = String(jsonlText ?? '').split(/\r?\n/).filter((line) => line.trim());
  let events = 0;
  let shadowEvents = 0;
  let wouldSkipEvents = 0;
  let humanRoutedEvents = 0;
  let deterministicFloorEvents = 0;
  let degradedEvents = 0;
  let labeledEvents = 0;
  let unlabeledIdMissedCount = 0;
  /** @type {Map<string, { missed: boolean }>} */
  const distinctLabeledShadowById = new Map();

  for (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      // Ignore malformed lines when summarizing append-only telemetry logs.
      continue;
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    events += 1;
    const isShadow = record.shadow === true;
    if (isShadow) shadowEvents += 1;
    if (record.shadowWouldSkip === true) wouldSkipEvents += 1;
    if (record.route === ROUTE_HUMAN) humanRoutedEvents += 1;
    if (record.deterministicFloor) deterministicFloorEvents += 1;
    if (record.degraded) degradedEvents += 1;
    const hasRecommendation = typeof record.recommendedWake === 'boolean';
    if (typeof record.actualActionable === 'boolean') {
      labeledEvents += 1;
      if (isShadow && hasRecommendation) {
        const isMiss = record.actualActionable && record.recommendedWake === false;
        const eventId = typeof record.eventId === 'string' && record.eventId.trim() ? record.eventId.trim() : '';
        const isEmptyEvent =
          record.deterministicFloor !== true &&
          (!Array.isArray(record.failingRequiredChecks) || record.failingRequiredChecks.length === 0) &&
          ((record.summary && typeof record.summary === 'object' && record.summary.total === 0) ||
            (Array.isArray(record.comments) && record.comments.length === 0));
        const hasJevClassification =
          (record.summary && typeof record.summary === 'object' && Number(record.summary.jevClassifiedCount) > 0) ||
          (Array.isArray(record.comments) && record.comments.some((c) => c && c.source === 'jev'));
        // Require non-degraded Jev classifier evidence (not deterministic-only or empty events)
        // for promotion credit, while always preserving any recorded actionable miss.
        if (eventId && record.degraded !== true && !isEmptyEvent && hasJevClassification) {
          const prev = distinctLabeledShadowById.get(eventId);
          distinctLabeledShadowById.set(eventId, { missed: Boolean(prev?.missed || isMiss) });
        } else if (isMiss) {
          unlabeledIdMissedCount += 1;
        }
      }
    }
  }

  let distinctMissedCount = 0;
  for (const entry of distinctLabeledShadowById.values()) {
    if (entry.missed) distinctMissedCount += 1;
  }
  const labeledShadowEvents = distinctLabeledShadowById.size;
  const missedActionableEvents = distinctMissedCount + unlabeledIdMissedCount;

  return {
    events,
    shadowEvents,
    wouldSkipEvents,
    humanRoutedEvents,
    deterministicFloorEvents,
    degradedEvents,
    labeledEvents,
    labeledShadowEvents,
    missedActionableEvents,
    minEventsRequired: minEvents,
    readyForPromotion: labeledShadowEvents >= minEvents && missedActionableEvents === 0,
  };
}

/**
 * Validate every parent component of `rawPath` sequentially BEFORE OS-level `..` normalization
 * (specifically Windows Win32 `GetFileAttributes`, which collapses `file.json/..` before checking
 * whether `file.json` is a directory). Throws on non-directory ancestors, `ELOOP`, `EACCES`, or
 * `..` traversal through a missing directory.
 *
 * @param {string} rawPath
 */
function validateRawParentComponents(rawPath) {
  const parsedRoot = path.parse(rawPath).root;
  const remainder = rawPath.slice(parsedRoot.length);
  const segments = remainder.split(/[\\/]+/).filter((s) => s.length > 0);
  if (segments.length <= 1) return;

  let prefix = parsedRoot || '.';
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    const nextSeg = segments[i + 1];
    const candidate =
      prefix === '.'
        ? seg
        : prefix.endsWith('/') || prefix.endsWith('\\')
          ? `${prefix}${seg}`
          : `${prefix}${path.sep}${seg}`;
    try {
      const st = fs.statSync(candidate);
      if (!st.isDirectory()) {
        throw new Error(`Invalid output path (non-directory ancestor): ${redactSecrets(rawPath)}`);
      }
      prefix = candidate;
    } catch (err) {
      const code = /** @type {{ code?: string }} */ (err)?.code;
      if (code === 'ENOENT') {
        if (nextSeg === '..') {
          throw new Error(`Invalid output path (parent traversal through missing directory): ${redactSecrets(rawPath)}`);
        }
        // Remaining parent directories do not exist yet; ensure no later `..` attempts to traverse through them.
        for (let j = i + 1; j < segments.length - 1; j += 1) {
          if (segments[j] === '..') {
            throw new Error(`Invalid output path (parent traversal through missing directory): ${redactSecrets(rawPath)}`);
          }
        }
        return;
      }
      if (code === 'ENOTDIR') {
        throw new Error(`Invalid output path (non-directory ancestor): ${redactSecrets(rawPath)}`);
      }
      if (!code) throw err;
      throw new Error(`Unable to resolve output path (${code}): ${redactSecrets(rawPath)}`);
    }
  }
}

/**
 * Validate and resolve a destination file path by checking every parent component sequentially
 * (preventing Windows `file/..` collapse), walking upward from the raw path until an existing
 * ancestor directory is found, resolving symlinks in that ancestor via `realpathSync.native`, and
 * re-appending remaining components. Rejects directory-only suffixes (`/`, `\`, `.`, `..`) and
 * non-directory ancestors (`ENOTDIR`). Preserves the final component un-dereferenced so symlink
 * destination guards (`O_NOFOLLOW`) continue to trigger on final-component symlinks.
 *
 * @param {string} rawPath
 * @returns {string}
 */
function resolveWriterPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('Output path must be a non-empty file path');
  }
  if (/[\\/]+$/.test(rawPath) || /(?:^|[\\/])\.\.?$/.test(rawPath)) {
    throw new Error(`Invalid output file path (directory suffix): ${redactSecrets(rawPath)}`);
  }
  validateRawParentComponents(rawPath);
  /** @type {string[]} */
  const missing = [];
  let cursor = rawPath;
  while (true) {
    const base = path.basename(cursor);
    const parent = path.dirname(cursor);
    if (!parent || parent === cursor) break;
    missing.push(base);
    cursor = parent;
    try {
      const ancestorStat = fs.statSync(cursor);
      if (!ancestorStat.isDirectory()) {
        throw new Error(`Invalid output path (parent is not a directory): ${redactSecrets(rawPath)}`);
      }
      const realAncestor = fs.realpathSync.native(cursor);
      if (missing.includes('..')) {
        throw new Error(`Invalid output path (parent traversal through missing directory): ${redactSecrets(rawPath)}`);
      }
      return path.join(realAncestor, ...missing.reverse());
    } catch (err) {
      const code = /** @type {{ code?: string }} */ (err)?.code;
      if (code === 'ENOENT') {
        continue;
      }
      if (code === 'ENOTDIR') {
        throw new Error(`Invalid output path (non-directory ancestor): ${redactSecrets(rawPath)}`);
      }
      if (!code) throw err;
      throw new Error(`Unable to resolve output path (${code}): ${redactSecrets(rawPath)}`);
    }
  }
  throw new Error(`Unable to resolve existing ancestor for output path: ${redactSecrets(rawPath)}`);
}

/**
 * Canonicalize a file path (resolving symlinks BEFORE lexical `..` normalization on existing
 * targets/ancestors) for cross-platform alias detection.
 *
 * @param {string} filePath
 * @returns {string}
 */
function canonicalPathForAliasCheck(filePath) {
  const normCase = (/** @type {string} */ p) =>
    process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;
  try {
    return normCase(fs.realpathSync.native(filePath));
  } catch {
    try {
      return normCase(resolveWriterPath(filePath));
    } catch {
      // Invalid or non-existent input path; fall back to lexical normalization for alias comparison.
      return normCase(path.resolve(filePath));
    }
  }
}

/**
 * Check whether two output/input file paths point to the same target.
 *
 * @param {string | null | undefined} pathA
 * @param {string | null | undefined} pathB
 * @returns {boolean}
 */
export function sameOutputTarget(pathA, pathB) {
  if (!pathA || !pathB) return false;
  if (canonicalPathForAliasCheck(pathA) === canonicalPathForAliasCheck(pathB)) {
    return true;
  }
  try {
    const statA = fs.statSync(pathA, { bigint: true });
    const statB = fs.statSync(pathB, { bigint: true });
    if (statA.ino !== 0n && statA.dev === statB.dev && statA.ino === statB.ino) {
      return true;
    }
  } catch {
    // One or both paths do not exist yet; canonical ancestor check above covers directory aliases.
  }
  return false;
}

/**
 * Run `fn` under the repository's cross-process directory lock (`withCacheWipeLock` in `src/fs-safe.js`),
 * failing closed with an error if the lock cannot be acquired.
 *
 * @template T
 * @param {string} targetDir
 * @param {number} waitMs
 * @param {() => T} fn
 * @returns {T}
 */
function runWithTelemetryLock(targetDir, waitMs, fn) {
  return withCacheWipeLock(targetDir, fn, {
    waitMs,
    requireExistingDir: true,
    onBusy: (reason) => {
      throw new Error(`Could not acquire telemetry lock (busy): ${redactSecrets(reason)}`);
    },
    onError: (reason) => {
      throw new Error(`Could not acquire telemetry lock (error): ${redactSecrets(reason)}`);
    },
  });
}

/**
 * Append one JSONL line safely with 0600 permissions, non-blocking FIFO protection, symlink
 * refusal, missing-newline repair, and cross-process locking.
 *
 * @param {string} filePath
 * @param {string} line
 * @param {{ forceLockedAppend?: boolean, lockTimeoutMs?: number }} [options]
 */
export function appendJsonlSafe(filePath, line, options = {}) {
  const resolved = resolveWriterPath(filePath);
  const targetDir = path.dirname(resolved);
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const content = line.endsWith('\n') ? line : `${line}\n`;
  const lockTimeoutMs =
    typeof options.lockTimeoutMs === 'number' && Number.isFinite(options.lockTimeoutMs) && options.lockTimeoutMs >= 0
      ? options.lockTimeoutMs
      : 5_000;

  if (fs.constants.O_NOFOLLOW && !options.forceLockedAppend) {
    const flags =
      fs.constants.O_RDWR |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      fs.constants.O_NOFOLLOW |
      (fs.constants.O_NONBLOCK || 0) |
      (fs.constants.O_NOCTTY || 0);
    // Open, validate, tighten permissions, and append entirely inside the directory lock so a
    // concurrent atomic-replace writer cannot swap the inode underneath an open append descriptor.
    runWithTelemetryLock(targetDir, lockTimeoutMs, () => {
      const fd = fs.openSync(resolved, flags, 0o600);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) {
          throw new Error('Refusing to append telemetry to a non-regular file');
        }
        if ((stat.mode & 0o077) !== 0) {
          fs.fchmodSync(fd, 0o600);
        }
        let prefix = '';
        if (stat.size > 0) {
          const lastByte = Buffer.alloc(1);
          const bytesRead = fs.readSync(fd, lastByte, 0, 1, stat.size - 1);
          if (bytesRead === 1 && lastByte[0] !== 0x0a) {
            prefix = '\n';
          }
        }
        fs.writeFileSync(fd, prefix + content, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
    });
    return;
  }

  // On Windows (where O_NOFOLLOW is 0), serialize the read-and-atomic-replace cycle under the
  // repository's audited cross-process directory lock so concurrent CLI processes cannot lose events.
  runWithTelemetryLock(targetDir, lockTimeoutMs, () => {
    const prior = readRegularFileNoFollowSafe(resolved, { maxBytes: MAX_TELEMETRY_APPEND_BYTES });
    if (prior.status === 'invalid' || prior.status === 'error' || (prior.status === 'ok' && prior.truncated)) {
      throw new Error('Refusing to append telemetry to an unsafe or oversized output target');
    }
    const existing = prior.status === 'ok' ? prior.raw : '';
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    writeFileAtomic(resolved, existing + prefix + content, { mode: 0o600, mkdir: true });
  });
}

/**
 * Format a human-readable summary of a PR comment triage report.
 *
 * @param {PrCommentTriageReport} report
 * @returns {string}
 */
export function formatTextReport(report) {
  const lines = [
    `PR Comment Wake Filter (${sanitizeForTerminal(report.model)}, mode=${report.mode}, threshold=${report.threshold})`,
    `Wake: ${report.wake ? 'YES' : 'NO'} (recommended=${report.recommendedWake ? 'yes' : 'no'}, route=${report.route}, effectiveRoute=${report.effectiveRoute})`,
    `Comments: ${report.summary.total} | Wake: ${report.summary.wakeCount} | Human: ${report.summary.humanRouteCount} | Skip: ${report.summary.skipCount} | Floor: ${report.summary.deterministicFloorCount} | Fallback: ${report.summary.fallbackCount}`,
  ];
  if (report.failingRequiredChecks.length > 0) {
    lines.push(
      `Failing required checks: ${report.failingRequiredChecks.map((c) => `${sanitizeForTerminal(c.name)}(${c.conclusion})`).join(', ')}`
    );
  }
  if (report.degraded) {
    lines.push(
      `Degraded (${sanitizeForTerminal(report.degradedReason)}): ${sanitizeForTerminal(report.error || 'defaulting to wake: true')}`
    );
  }
  for (const c of report.comments) {
    lines.push(
      `- [${c.wake ? 'WAKE' : c.route === ROUTE_HUMAN ? 'HUMAN' : 'SKIP'}] ${sanitizeForTerminal(c.id)} category=${sanitizeForTerminal(c.category)} confidence=${c.confidence.toFixed(3)} source=${c.source} (${sanitizeForTerminal(c.reason)})`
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
    '  node scripts/triage-pr-comments-jev.mjs [options]',
    '',
    'Advisory/shadow-mode Jev (jev-1.14.0) PR comment wake-filter for autonomous FIXPR loops.',
    'Enforces deterministic wake floors for CHANGES_REQUESTED reviews, CodeQL/security alerts,',
    'and failing required checks before calling Jev. Defaults to wake: true on missing API key,',
    'timeout (10s), API error, or confidence < 0.8.',
    '',
    'Options:',
    '  -i, --input <path>        PR comment/review JSON file (or "-" for stdin)',
    '  --shadow                  Shadow mode: classify & log telemetry without suppressing wake',
    '  --json                    Output machine-readable JSON (default)',
    '  --text                    Output human-readable summary text',
    '  --format <json|text>      Output format (default: json)',
    '  --telemetry-out <path>    Append redacted JSONL telemetry record (0600, symlink-safe)',
    '  --out <path>              Write full JSON report atomically (0600)',
    `  -t, --threshold <num>     Confidence threshold in (0, 1] (default: ${DEFAULT_CONFIDENCE_THRESHOLD})`,
    `  --timeout-ms <ms>         HTTP timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})`,
    `  --model <id>              TypeSafe model ID (default: ${DEFAULT_JEV_MODEL})`,
    `  --endpoint <url>          System One endpoint (default: ${DEFAULT_JEV_ENDPOINT})`,
    '  --author-requested-polish Treat nit_defer comments as wakeable',
    '  -h, --help                Show this help message',
    '',
    'Environment:',
    `  ${TYPESAFE_API_KEY_ENV}          TypeSafe API key (if absent, defaults to wake: true)`,
    `  ${TELEMETRY_PATH_ENV}  Default JSONL telemetry path when --telemetry-out is omitted`,
  ].join('\n');
}

/**
 * Parse CLI arguments for `scripts/triage-pr-comments-jev.mjs`.
 *
 * @param {string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 * @returns {{
 *   help: boolean,
 *   inputPath: string | null,
 *   shadow: boolean,
 *   format: 'json' | 'text',
 *   telemetryOut: string | null,
 *   outPath: string | null,
 *   threshold: number,
 *   timeoutMs: number,
 *   model: string,
 *   endpoint: string,
 *   authorRequestedPolish: boolean,
 * }}
 */
export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const parsed = {
    help: false,
    inputPath: /** @type {string | null} */ (null),
    shadow: false,
    format: /** @type {'json' | 'text'} */ ('json'),
    telemetryOut:
      typeof env[TELEMETRY_PATH_ENV] === 'string' && env[TELEMETRY_PATH_ENV].trim()
        ? env[TELEMETRY_PATH_ENV].trim()
        : /** @type {string | null} */ (null),
    outPath: /** @type {string | null} */ (null),
    threshold: DEFAULT_CONFIDENCE_THRESHOLD,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    model: DEFAULT_JEV_MODEL,
    endpoint: DEFAULT_JEV_ENDPOINT,
    authorRequestedPolish: false,
  };

  const knownFlags = new Set([
    '-h',
    '--help',
    '--shadow',
    '--json',
    '--text',
    '--author-requested-polish',
    '-i',
    '--input',
    '--telemetry-out',
    '--out',
    '-t',
    '--threshold',
    '--timeout-ms',
    '--model',
    '--endpoint',
    '--format',
  ]);

  /**
   * @param {string} flag
   * @param {number} idx
   * @returns {string}
   */
  const nextValue = (flag, idx) => {
    if (idx + 1 >= argv.length || knownFlags.has(argv[idx + 1])) {
      throw new Error(`Missing value for ${flag}`);
    }
    return argv[idx + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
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
    if (arg === '--author-requested-polish') {
      parsed.authorRequestedPolish = true;
      continue;
    }
    if (arg === '-i' || arg === '--input') {
      parsed.inputPath = nextValue(arg, i++);
      continue;
    }
    if (arg === '--telemetry-out') {
      parsed.telemetryOut = nextValue(arg, i++);
      continue;
    }
    if (arg === '--out') {
      parsed.outPath = nextValue(arg, i++);
      continue;
    }
    if (arg === '-t' || arg === '--threshold') {
      parsed.threshold = Number(nextValue(arg, i++));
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
    if (arg === '--format') {
      const fmt = nextValue(arg, i++);
      if (fmt !== 'json' && fmt !== 'text') {
        throw new Error(`Invalid --format "${fmt}"; expected json or text`);
      }
      parsed.format = fmt;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }

  if (parsed.outPath) {
    parsed.outPath = resolveWriterPath(parsed.outPath);
  }
  if (parsed.telemetryOut) {
    parsed.telemetryOut = resolveWriterPath(parsed.telemetryOut);
  }

  if (parsed.outPath && parsed.telemetryOut && sameOutputTarget(parsed.outPath, parsed.telemetryOut)) {
    throw new Error('--out and --telemetry-out must not target the same file');
  }
  if (parsed.inputPath && parsed.inputPath !== '-') {
    if (parsed.outPath && sameOutputTarget(parsed.inputPath, parsed.outPath)) {
      throw new Error('--out must not target the same file as --input');
    }
    if (parsed.telemetryOut && sameOutputTarget(parsed.inputPath, parsed.telemetryOut)) {
      throw new Error('--telemetry-out must not target the same file as --input');
    }
  }

  return parsed;
}

/**
 * Read bounded UTF-8 bytes from an already-open regular file descriptor.
 *
 * @param {number} fd
 * @param {number} maxBytes
 * @returns {string}
 */
function readFdUtf8Bounded(fd, maxBytes) {
  const chunkSize = Math.min(64 * 1024, maxBytes + 1);
  const buf = Buffer.allocUnsafe(chunkSize);
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  while (true) {
    const n = fs.readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) {
      throw Object.assign(new Error(`Input exceeds maximum allowed size (${maxBytes} bytes)`), {
        code: 'EFBIG',
      });
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Read a bounded UTF-8 file from disk using a single descriptor (avoids TOCTOU and FIFO hangs).
 *
 * @param {string} filePath
 * @returns {string}
 */
function readBoundedFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, NONBLOCK_READ_FLAGS);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Input path is not a regular file: ${filePath}`);
    }
    if (stat.size > MAX_STDIN_BYTES) {
      throw new Error(`Input file exceeds maximum allowed size (${MAX_STDIN_BYTES} bytes)`);
    }
    return readFdUtf8Bounded(fd, MAX_STDIN_BYTES);
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup after read completion or error.
      }
    }
  }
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
 * CLI entry point (injectable I/O for unit and integration testing).
 *
 * @param {string[]} [argv]
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   stdin?: AsyncIterable<string | Buffer>,
 *   stdout?: { write: (s: string) => any },
 *   stderr?: { write: (s: string) => any },
 *   fetchImpl?: typeof fetch,
 * }} [io]
 * @returns {Promise<number>}
 */
export async function runCli(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const env = io.env || process.env;

  let args;
  try {
    args = parseCliArgs(argv, env);
  } catch (err) {
    stderr.write(`Error: ${redactSecrets(err)}\n`);
    return 2;
  }

  if (args.help) {
    stdout.write(`${formatHelp()}\n`);
    return 0;
  }

  let rawText;
  try {
    if (args.inputPath && args.inputPath !== '-') {
      rawText = readBoundedFile(args.inputPath);
    } else if (!args.inputPath && !io.stdin && process.stdin.isTTY) {
      stderr.write(`Error: No --input file provided and stdin is an interactive TTY.\n\n${formatHelp()}\n`);
      return 2;
    } else {
      rawText = await readBoundedStream(io.stdin || process.stdin);
    }
  } catch (err) {
    stderr.write(`Error reading input: ${redactSecrets(err)}\n`);
    return 2;
  }

  let rawJson;
  try {
    rawJson = JSON.parse(rawText);
  } catch (err) {
    stderr.write(`Error parsing input JSON: ${redactSecrets(err)}\n`);
    return 2;
  }

  let report;
  try {
    report = await triagePrComments(rawJson, {
      shadow: args.shadow,
      threshold: args.threshold,
      timeoutMs: args.timeoutMs,
      model: args.model,
      endpoint: args.endpoint,
      authorRequestedPolish: args.authorRequestedPolish,
      env,
      fetchImpl: io.fetchImpl,
    });
  } catch (err) {
    stderr.write(`Error triaging PR comments: ${redactSecrets(err)}\n`);
    return 2;
  }

  const serializedJson = `${JSON.stringify(report, null, 2)}\n`;
  if (args.outPath) {
    try {
      writeFileAtomic(args.outPath, serializedJson, { mode: 0o600, mkdir: true });
    } catch (err) {
      stderr.write(`Error writing output report: ${redactSecrets(err)}\n`);
      return 2;
    }
  }

  if (args.telemetryOut) {
    // Recheck output aliasing after `--out` has been created so case-insensitive filesystems
    // (such as WSL `/mnt/*` mounts where `process.platform === 'linux'`) catch inode collisions.
    if (args.outPath && sameOutputTarget(args.outPath, args.telemetryOut)) {
      stderr.write('Error: --out and --telemetry-out resolved to the same file\n');
      return 2;
    }
    try {
      const telemetryLine = JSON.stringify(buildTelemetryRecord(report));
      appendJsonlSafe(args.telemetryOut, telemetryLine);
    } catch (err) {
      stderr.write(`Error writing telemetry JSONL: ${redactSecrets(err)}\n`);
      return 2;
    }
  }

  if (args.format === 'text') {
    stdout.write(`${formatTextReport(report)}\n`);
  } else {
    stdout.write(serializedJson);
  }

  return 0;
}

function isDirectMainExecution() {
  if (typeof process.argv[1] !== 'string' || !process.argv[1]) return false;
  const resolveCanon = (/** @type {string} */ p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      // Fall back to lexical resolution when argv[1] is a non-existent or virtual path.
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

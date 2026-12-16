// Opt-in advisory second-pass PII and secret-leak audit powered by TypeSafe's Jev (`jev-1.14.0`) (#854).
//
// Deterministic regex/structural redactors always run first and remain primary and mandatory.
// This helper runs strictly AFTER deterministic redaction and ONLY when opted in (`TYPESAFE_API_KEY`
// is configured and offline mode is not active). It never mutates redacted text or alters redaction
// rules, and never blocks or throws on missing keys or API failures: callers emit advisory warnings
// and surface flagged lines for human confirmation before uploading or exporting.

import {
  OFFLINE_ERROR_CODE,
  createConfigOfflinePolicy,
  createLinkedTimeoutController,
  emitNetworkTrace,
  fetchWithNetPolicy,
  isOfflineMode,
  isTraceNetEnabled,
  resolveNetworkTimeoutMs,
} from './net.js';

export const LEAK_AUDIT_URL = 'https://api.typesafe.ai/v1/systemone';
export const LEAK_AUDIT_MODEL = 'jev-1.14.0';
export const LEAK_AUDIT_API_KEY_ENV = 'TYPESAFE_API_KEY';
export const LEAK_AUDIT_TIMEOUT_MS = 10_000;
export const LEAK_AUDIT_THRESHOLD = 0.7;
export const MAX_LINES_PER_BATCH = 24;
export const MAX_BATCHES = 4;
export const MAX_AUDIT_LINES = MAX_LINES_PER_BATCH * MAX_BATCHES;
export const MAX_LINE_CHARS = 500;
export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_WARNING_FINDINGS = 20;
const MAX_SNIPPET_CHARS = 120;

const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/g;
const TRIVIAL_LINE_RE = /^[\s{}[\](),;:|`~=*#"'./\\-]+$/;
const ONLY_REDACTED_MARKERS_RE = /^(?:[\s{}[\](),;:|`~=*#"'./\\-]|\[REDACTED(?:_URL| PRIVATE KEY)?\])+$/;

/**
 * Atomic Noul question templates kept in one module so wording and criteria can be audited together.
 *
 * @type {ReadonlyArray<{
 *   id: 'personal_info' | 'internal_hostname' | 'residual_credential',
 *   label: string,
 *   instructions: (lineKey: string) => string,
 *   criteria: Readonly<{ true: string, false: string }>
 * }>}
 */
export const LEAK_AUDIT_CATEGORIES = Object.freeze([
  Object.freeze({
    id: 'personal_info',
    label: 'personal name/path',
    instructions: (lineKey) =>
      `Does \`lines.${lineKey}\` expose a real person's name, personal email address, or unredacted user home path?`,
    criteria: Object.freeze({
      true: 'The line names an individual person, contains a personal email address, or reveals a user-specific home directory such as /Users/alice or C:\\Users\\bob.',
      false: 'The line contains only generic text, code identifiers, standard system paths, public package names, or redaction placeholders such as [REDACTED] or ~/.',
    }),
  }),
  Object.freeze({
    id: 'internal_hostname',
    label: 'internal hostname/domain',
    instructions: (lineKey) =>
      `Does \`lines.${lineKey}\` expose an internal hostname, corporate intranet domain, or private enterprise server name?`,
    criteria: Object.freeze({
      true: 'The line names an internal server, private corporate domain such as corp.internal, or organization-specific intranet address.',
      false: 'The line contains no hostnames, or only localhost, well-known public hosts such as github.com or registry.npmjs.org, or redaction placeholders.',
    }),
  }),
  Object.freeze({
    id: 'residual_credential',
    label: 'residual credential',
    instructions: (lineKey) =>
      `Does \`lines.${lineKey}\` expose a residual API key, access token, password, or spelled-out secret that was not redacted?`,
    criteria: Object.freeze({
      true: 'The line still reveals an actual secret value, password, access token, private key material, or spelled-out credential.',
      false: 'Any credential on the line is already replaced with a redaction marker such as [REDACTED], or the line discusses authentication without revealing a secret value.',
    }),
  }),
]);

/**
 * @typedef {{ source: string, lineNumber: number, text: string, clipped?: boolean }} AuditCandidateLine
 * @typedef {{ id: string, label: string, noul: number }} LeakCategoryHit
 * @typedef {{ source: string, lineNumber: number, snippet: string, categories: LeakCategoryHit[], maxNoul: number }} LeakFinding
 * @typedef {{
 *   status: 'ok' | 'skipped' | 'error',
 *   reason: string | null,
 *   model: string,
 *   threshold: number,
 *   auditedLines: number,
 *   truncated: boolean,
 *   findings: LeakFinding[],
 *   cleanAuditedLines?: Array<{ source: string, lineNumber: number }>,
 *   uninspectedScope?: string | null,
 *   warning: string | null,
 *   partialError?: string | null,
 *   latencyMs: number,
 *   inputTokens: number,
 *   outputTokens: number,
 * }} LeakAuditResult
 */

function cleanUnclippedText(raw) {
  return String(raw ?? '')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(CTRL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Return true when a line contains only trivial punctuation/whitespace or redaction markers
 * and therefore holds no unredacted content requiring external audit.
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isTrivialAuditLine(raw) {
  const text = cleanUnclippedText(raw);
  return !text || TRIVIAL_LINE_RE.test(text) || ONLY_REDACTED_MARKERS_RE.test(text);
}

function truncateText(cleaned, maxChars = MAX_LINE_CHARS) {
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * Strip ANSI escapes and control characters from a single-line snippet so terminal warnings stay safe.
 *
 * @param {unknown} raw
 * @param {number} [maxChars]
 * @returns {string}
 */
function sanitizeLine(raw, maxChars = MAX_LINE_CHARS) {
  return truncateText(cleanUnclippedText(raw), maxChars);
}

/**
 * Resolve the trimmed `TYPESAFE_API_KEY` from explicit options or environment.
 * Keys shorter than 4 characters are treated as unset so opt-in gating and key masking stay consistent.
 *
 * @param {{ apiKey?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {string}
 */
export function resolveLeakAuditApiKey(opts = {}) {
  const raw = opts.apiKey !== undefined ? opts.apiKey : opts.env?.[LEAK_AUDIT_API_KEY_ENV];
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed.length >= 4 ? trimmed : '';
}

/**
 * Return true only when `TYPESAFE_API_KEY` is configured and offline mode is not active.
 *
 * @param {{ apiKey?: string, env?: Record<string, string | undefined>, offline?: boolean, configOffline?: boolean | { value: boolean, gen: number } }} [opts]
 * @returns {boolean}
 */
export function isLeakAuditOptedIn(opts = {}) {
  const env = opts.env || process.env;
  if (!resolveLeakAuditApiKey({ apiKey: opts.apiKey, env })) return false;
  return !isOfflineMode({ env, offline: opts.offline, configOffline: opts.configOffline });
}

function scrubKey(raw, key, replacement = '[REDACTED]') {
  const str = String(raw ?? '');
  if (!key || !str.includes(key)) return str;
  return str.split(key).join(replacement);
}

/**
 * Strip terminal escapes and C0/C1 controls from a label before checking and masking the audit API key,
 * so an ANSI sequence embedded inside the key can never evade detection or reconstruct the key.
 *
 * @param {unknown} rawLabel
 * @param {string} [apiKey]
 * @param {string} [replacement]
 * @returns {{ hasKey: boolean, masked: string }}
 */
export function maskAuditKeyInLabel(rawLabel, apiKey = '', replacement = '[REDACTED]') {
  const raw = String(rawLabel ?? '');
  const key = typeof apiKey === 'string' && apiKey.length >= 4 ? apiKey : '';
  const cleanedKey = key ? cleanUnclippedText(key) : '';
  const rep = typeof replacement === 'string' && replacement.length > 0 ? replacement : '[REDACTED]';
  const scrubAll = (s) => {
    let out = scrubKey(s, key, rep);
    if (cleanedKey && cleanedKey !== key) out = scrubKey(out, cleanedKey, rep);
    return out;
  };
  const preMasked = scrubAll(raw);
  const cleaned = cleanUnclippedText(preMasked);
  const hasKey =
    Boolean(key) &&
    (raw.includes(key) || cleaned.includes(key) || Boolean(cleanedKey && cleaned.includes(cleanedKey)));
  return { hasKey, masked: scrubAll(cleaned) };
}

/**
 * Extract non-trivial candidate lines from already-redacted text items.
 * Never echoes the caller's own `TYPESAFE_API_KEY` in source labels or candidate lines;
 * if the caller's API key appears verbatim in any line, records a local `residual_credential`
 * finding before masking it to `[REDACTED]` so a known credential is never silently dropped.
 *
 * @param {Array<{ source?: string, text?: string, lineNumber?: number }>} items
 * @param {{ maxLines?: number, maxLocalFindings?: number, maxLineChars?: number, apiKey?: string }} [opts]
 * @returns {{ lines: AuditCandidateLine[], localFindings: LeakFinding[], truncated: boolean, totalCandidateLines: number, totalLocalFindings: number }}
 * @feature secret-redaction
 * @boundary Extracts bounded, terminal-sanitized candidate lines from already-redacted outputs while detecting and masking the caller's API key after escape stripping and before truncation.
 */
export function extractAuditCandidateLines(items, opts = {}) {
  const maxLines = Number.isInteger(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : MAX_AUDIT_LINES;
  const maxLocalFindings =
    Number.isInteger(opts.maxLocalFindings) && opts.maxLocalFindings > 0 ? opts.maxLocalFindings : maxLines;
  const maxLineChars = Number.isInteger(opts.maxLineChars) && opts.maxLineChars > 0 ? opts.maxLineChars : MAX_LINE_CHARS;
  const key = typeof opts.apiKey === 'string' && opts.apiKey.length >= 4 ? opts.apiKey : '';
  const cleanedKey = key ? cleanUnclippedText(key) : '';
  const scrubAllKeyForms = (str) => {
    let out = scrubKey(str, key);
    if (cleanedKey && cleanedKey !== key) out = scrubKey(out, cleanedKey);
    return out;
  };
  /** @type {AuditCandidateLine[]} */
  const lines = [];
  /** @type {LeakFinding[]} */
  const localFindings = [];
  let totalCandidateLines = 0;
  let totalLocalFindings = 0;
  let lineClipped = false;
  for (const item of Array.isArray(items) ? items : []) {
    // Strip terminal escapes FIRST so an ANSI sequence inside the API key cannot evade masking, then mask before truncating.
    const cleanedSource = cleanUnclippedText(scrubAllKeyForms(item?.source || 'output'));
    const source = truncateText(scrubAllKeyForms(cleanedSource), 160) || 'output';
    const explicitLine = Number.isInteger(item?.lineNumber) && item.lineNumber > 0 ? item.lineNumber : null;
    const rawLines = explicitLine !== null ? [String(item?.text ?? '')] : String(item?.text ?? '').split(/\r\n|\n|\r/);
    for (let idx = 0; idx < rawLines.length; idx += 1) {
      const rawLine = rawLines[idx];
      const lineNumber = explicitLine !== null ? explicitLine : idx + 1;
      const preMasked = scrubAllKeyForms(rawLine);
      const cleanedAfterPre = cleanUnclippedText(preMasked);
      const containsKnownKey =
        Boolean(key) &&
        (rawLine.includes(key) ||
          cleanedAfterPre.includes(key) ||
          Boolean(cleanedKey && cleanedAfterPre.includes(cleanedKey)));
      // Mask again AFTER escape stripping and BEFORE truncation so split/escaped keys can never survive.
      const scrubbedCleaned = scrubAllKeyForms(cleanedAfterPre);
      if (containsKnownKey) {
        totalLocalFindings += 1;
        if (localFindings.length < maxLocalFindings) {
          localFindings.push({
            source,
            lineNumber,
            snippet: truncateText(scrubbedCleaned, MAX_SNIPPET_CHARS),
            categories: [{ id: 'residual_credential', label: 'residual credential', noul: 1 }],
            maxNoul: 1,
          });
        }
      }
      const clipped = scrubbedCleaned.length > maxLineChars;
      if (clipped) lineClipped = true;
      const text = truncateText(scrubbedCleaned, maxLineChars);
      if (isTrivialAuditLine(text)) {
        continue;
      }
      totalCandidateLines += 1;
      if (lines.length < maxLines) {
        lines.push({ source, lineNumber, text, ...(clipped ? { clipped: true } : {}) });
      }
    }
  }
  return {
    lines,
    localFindings,
    truncated: totalCandidateLines > lines.length || totalLocalFindings > localFindings.length || lineClipped,
    totalCandidateLines,
    totalLocalFindings,
  };
}

/**
 * Build one batched `jev-1.14.0` request with atomic `Noul` questions for every line in the batch.
 *
 * @param {AuditCandidateLine[]} batch
 * @param {{ context?: string }} [opts]
 */
export function buildLeakAuditRequest(batch, opts = {}) {
  const context = sanitizeLine(opts.context || 'redacted_output', 80) || 'redacted_output';
  /** @type {Record<string, { source: string, line_number: number, text: string }>} */
  const linesState = {};
  /** @type {Record<string, { type: 'noul', instructions: string, criteria: { true: string, false: string } }>} */
  const questions = {};
  /** @type {Array<{ key: string, line: AuditCandidateLine, questionIds: Array<{ id: string, category: (typeof LEAK_AUDIT_CATEGORIES)[number] }> }>} */
  const index = [];

  for (let i = 0; i < batch.length; i += 1) {
    const line = batch[i];
    const key = `L${i + 1}`;
    linesState[key] = { source: line.source, line_number: line.lineNumber, text: line.text };
    const questionIds = [];
    for (const category of LEAK_AUDIT_CATEGORIES) {
      const qid = `${key}__${category.id}`;
      questions[qid] = {
        type: 'noul',
        instructions: category.instructions(key),
        criteria: { true: category.criteria.true, false: category.criteria.false },
      };
      questionIds.push({ id: qid, category });
    }
    index.push({ key, line, questionIds });
  }

  return {
    request: {
      model: LEAK_AUDIT_MODEL,
      state: { context, lines: linesState },
      questions,
    },
    index,
  };
}

/**
 * Partition candidate lines into batches that stay within line-count, byte-size, and batch-count budgets.
 *
 * @param {AuditCandidateLine[]} lines
 * @param {{ context?: string, maxLinesPerBatch?: number, maxBatches?: number, maxRequestBytes?: number }} [opts]
 * @returns {{ batches: Array<ReturnType<typeof buildLeakAuditRequest>>, truncatedByBatchCap: boolean }}
 */
function buildSizedBatches(lines, opts = {}) {
  const maxPerBatch = Number.isInteger(opts.maxLinesPerBatch) && opts.maxLinesPerBatch > 0 ? opts.maxLinesPerBatch : MAX_LINES_PER_BATCH;
  const maxBatches = Number.isInteger(opts.maxBatches) && opts.maxBatches > 0 ? opts.maxBatches : MAX_BATCHES;
  const maxBytes = Number.isInteger(opts.maxRequestBytes) && opts.maxRequestBytes > 0 ? opts.maxRequestBytes : MAX_REQUEST_BYTES;
  /** @type {Array<ReturnType<typeof buildLeakAuditRequest>>} */
  const batches = [];
  let cursor = 0;
  while (cursor < lines.length && batches.length < maxBatches) {
    let take = Math.min(maxPerBatch, lines.length - cursor);
    let built = buildLeakAuditRequest(lines.slice(cursor, cursor + take), opts);
    while (take > 1 && Buffer.byteLength(JSON.stringify(built.request), 'utf8') > maxBytes) {
      take = Math.max(1, Math.floor(take / 2));
      built = buildLeakAuditRequest(lines.slice(cursor, cursor + take), opts);
    }
    batches.push(built);
    cursor += take;
  }
  return { batches, truncatedByBatchCap: cursor < lines.length };
}

/**
 * Validate a Jev response body against the expected batched Noul question IDs.
 *
 * @param {unknown} body
 * @param {string[]} expectedQuestionIds
 * @returns {{ answers: Record<string, number>, model: string, inputTokens: number, outputTokens: number } | null}
 */
export function parseLeakAuditResponse(body, expectedQuestionIds) {
  const b = /** @type {any} */ (body);
  if (!b || typeof b !== 'object' || !b.answers || typeof b.answers !== 'object' || Array.isArray(b.answers)) {
    return null;
  }
  /** @type {Record<string, number>} */
  const answers = {};
  for (const qid of expectedQuestionIds) {
    const ans = b.answers[qid];
    if (!ans || ans.type !== 'noul' || typeof ans.noul !== 'number' || !Number.isFinite(ans.noul) || ans.noul < 0 || ans.noul > 1) {
      return null;
    }
    answers[qid] = ans.noul;
  }
  const rawIn = b?.usage?.input_tokens;
  const rawOut = b?.usage?.output_tokens;
  return {
    answers,
    model: typeof b.model === 'string' && b.model.trim() ? b.model.trim() : LEAK_AUDIT_MODEL,
    inputTokens: typeof rawIn === 'number' && Number.isFinite(rawIn) && rawIn >= 0 ? rawIn : 0,
    outputTokens: typeof rawOut === 'number' && Number.isFinite(rawOut) && rawOut >= 0 ? rawOut : 0,
  };
}

/**
 * Read a JSON response body with a strict byte cap while supporting minimal stubbed fetch responses.
 *
 * @param {any} res
 * @param {number} maxBytes
 * @returns {Promise<{ ok: true, data: unknown } | { ok: false, reason: 'response_too_large' | 'malformed_json' }>}
 */
async function readBoundedJson(res, maxBytes) {
  try {
    if (res?.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      const chunks = [];
      let total = 0;
      for await (const rawChunk of res.body) {
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        total += buf.length;
        if (total > maxBytes) {
          try {
            await res.body.cancel?.();
          } catch {
            // Stream may already be closed; proceed with size-limit rejection.
          }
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
    return { ok: false, reason: 'malformed_json' };
  } catch (err) {
    if (/** @type {any} */ (err)?.code === 'ERR_RESPONSE_TOO_LARGE') {
      return { ok: false, reason: 'response_too_large' };
    }
    return { ok: false, reason: 'malformed_json' };
  }
}

/**
 * Send one batched leak-audit request to TypeSafe Jev (`jev-1.14.0`) through `fetchWithNetPolicy`.
 * Never throws.
 *
 * @param {object} request
 * @param {string[]} expectedQuestionIds
 * @param {{ apiKey: string, env?: Record<string, string | undefined>, offline?: boolean, configOffline?: boolean | { value: boolean, gen: number }, fetchImpl?: typeof fetch, timeoutMs?: number, signal?: AbortSignal | null, maxResponseBytes?: number }} opts
 * @returns {Promise<{ status: 'ok', parsed: NonNullable<ReturnType<typeof parseLeakAuditResponse>>, latencyMs: number } | { status: 'error', reason: string, latencyMs: number }>}
 * @feature network
 * @boundary Sends already-redacted candidate lines to https://api.typesafe.ai/v1/systemone through fetchWithNetPolicy strictly when opted in via TYPESAFE_API_KEY and not in offline mode, with redirect: 'error', proxy routing, bounded response size, and linked timeout.
 */
async function sendLeakAuditBatch(request, expectedQuestionIds, opts) {
  const hasExplicitFetch = opts.fetchImpl !== undefined;
  if (hasExplicitFetch && typeof opts.fetchImpl !== 'function') {
    return { status: 'error', reason: 'no_fetch', latencyMs: 0 };
  }
  if (!hasExplicitFetch && typeof globalThis.fetch !== 'function') {
    return { status: 'error', reason: 'no_fetch', latencyMs: 0 };
  }
  const env = opts.env || process.env;
  const explicitTimeout = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Number(opts.timeoutMs) : undefined;
  const timeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: explicitTimeout,
    defaultMs: LEAK_AUDIT_TIMEOUT_MS,
    env,
  });
  const maxResponseBytes = Number.isInteger(opts.maxResponseBytes) && opts.maxResponseBytes > 0 ? opts.maxResponseBytes : MAX_RESPONSE_BYTES;
  const payload = JSON.stringify(request);
  if (Buffer.byteLength(payload, 'utf8') > MAX_REQUEST_BYTES) {
    return { status: 'error', reason: 'request_too_large', latencyMs: 0 };
  }
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  const linked = createLinkedTimeoutController(timeoutMs, opts.signal || null);

  try {
    let res;
    try {
      res = await fetchWithNetPolicy(
        LEAK_AUDIT_URL,
        {
          method: 'POST',
          redirect: 'error',
          headers: {
            authorization: `Bearer ${opts.apiKey}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: payload,
          signal: linked.signal,
        },
        {
          env,
          offline: opts.offline,
          configOffline: opts.configOffline,
          timeoutMs,
          maxRedirects: 0,
          maxBytes: maxResponseBytes,
          purpose: 'jev-leak-audit',
          ...(hasExplicitFetch ? { fetchFn: opts.fetchImpl } : {}),
        }
      );
    } catch (err) {
      const e = /** @type {any} */ (err);
      if (opts.signal?.aborted) return { status: 'error', reason: 'aborted', latencyMs: elapsed() };
      if (e?.code === OFFLINE_ERROR_CODE) return { status: 'error', reason: 'offline', latencyMs: elapsed() };
      if (linked.isTimedOut() || e?.name === 'TimeoutError' || e?.name === 'AbortError' || e?.code === 'ETIMEDOUT') {
        return { status: 'error', reason: 'timeout', latencyMs: elapsed() };
      }
      return { status: 'error', reason: 'network', latencyMs: elapsed() };
    }

    if (!res || res.status !== 200) {
      try {
        await res?.body?.cancel?.();
      } catch {
        // Ignore stream cancel errors on non-200 responses.
      }
      return { status: 'error', reason: `http_${Number(res?.status) || 0}`, latencyMs: elapsed() };
    }

    const raw = await readBoundedJson(res, maxResponseBytes);
    if (raw.ok === false) {
      if (opts.signal?.aborted) return { status: 'error', reason: 'aborted', latencyMs: elapsed() };
      if (linked.isTimedOut()) return { status: 'error', reason: 'timeout', latencyMs: elapsed() };
      return { status: 'error', reason: raw.reason, latencyMs: elapsed() };
    }
    const parsed = parseLeakAuditResponse(raw.data, expectedQuestionIds);
    if (!parsed) return { status: 'error', reason: 'malformed_json', latencyMs: elapsed() };
    return { status: 'ok', parsed, latencyMs: elapsed() };
  } finally {
    linked.cleanup();
  }
}

/**
 * Format a human-readable advisory warning for stderr when the leak audit fails or flags lines.
 * Returns empty string when the audit was skipped or found no leaks.
 * Pass `{ includeSnippet: false }` when writing to shared CI logs or artifacts so potentially
 * unredacted text is never echoed into public logs.
 *
 * @param {LeakAuditResult | null | undefined} result
 * @param {{ includeSnippet?: boolean }} [opts]
 * @returns {string}
 */
export function formatLeakAuditWarning(result, opts = {}) {
  if (!result || result.status === 'skipped') return '';
  const includeSnippet = opts.includeSnippet !== false;
  if (result.status === 'error') {
    const reason = sanitizeLine(result.reason || 'unavailable', 80);
    return `Warning: opt-in Jev leak audit unavailable (${reason}); continuing with deterministic redaction.`;
  }
  const findings = Array.isArray(result.findings) ? result.findings : [];
  if (findings.length === 0) {
    const scopeNote = result.uninspectedScope
      ? ` (${sanitizeLine(result.uninspectedScope, 120)}; inspect omitted paths manually)`
      : '';
    if (result.partialError) {
      return `Warning: opt-in Jev leak audit completed partially (${sanitizeLine(result.partialError, 80)}); continuing with deterministic redaction${scopeNote}.`;
    }
    if (result.truncated) {
      return `Warning: opt-in Jev leak audit checked only part of the output (input exceeded line or length limit)${scopeNote}; inspect omitted text manually.`;
    }
    if (result.uninspectedScope) {
      return `Warning: opt-in Jev leak audit checked redacted contents only (${sanitizeLine(result.uninspectedScope, 120)}); inspect exported paths before sharing.`;
    }
    return '';
  }
  const lines = [
    `Warning: opt-in Jev leak audit flagged ${findings.length} potential leak line${findings.length === 1 ? '' : 's'} after deterministic redaction:`,
  ];
  const shown = findings.slice(0, MAX_WARNING_FINDINGS);
  for (const f of shown) {
    const tags = f.categories.map((cat) => `${cat.label} p=${cat.noul.toFixed(2)}`).join(', ');
    const snippetPart = includeSnippet && f.snippet ? ` "${sanitizeLine(f.snippet, MAX_SNIPPET_CHARS)}"` : '';
    lines.push(`  - ${sanitizeLine(f.source, 120)}:${f.lineNumber} [${tags}]${snippetPart}`);
  }
  if (findings.length > shown.length) {
    lines.push(`  ... and ${findings.length - shown.length} more flagged line(s).`);
  }
  if (result.partialError) {
    lines.push(`  (Remaining lines were not audited: ${sanitizeLine(result.partialError, 80)}.)`);
  } else if (result.truncated) {
    lines.push('  (Additional lines or long line tails were omitted by audit size limits; inspect full output before sharing.)');
  }
  if (result.uninspectedScope) {
    lines.push(`  (Content-only audit: ${sanitizeLine(result.uninspectedScope, 120)}; inspect exported paths before sharing.)`);
  }
  lines.push('  Deterministic redaction rules were not altered; inspect flagged lines before sharing.');
  return lines.join('\n');
}

/**
 * Strip flagged line snippets from a leak-audit result for non-interactive JSON output,
 * machine-readable error details, and shared CI artifacts so suspected credentials are never echoed.
 *
 * @param {LeakAuditResult | null | undefined} result
 */
export function sanitizeLeakAuditForMachineOutput(result) {
  if (!result) return null;
  const { cleanAuditedLines: _omitClean, ...rest } = result;
  const findings = Array.isArray(result.findings)
    ? result.findings.map(({ source, lineNumber, categories, maxNoul }) => ({
        source,
        lineNumber,
        categories,
        maxNoul,
      }))
    : [];
  const warning = formatLeakAuditWarning(
    { ...rest, findings: findings.map((f) => ({ ...f, snippet: '' })) },
    { includeSnippet: false }
  );
  return {
    ...rest,
    findings,
    warning: warning || null,
  };
}

/**
 * Merge local deterministic findings (e.g. caller API key present in redacted output) with Jev findings.
 *
 * @param {LeakFinding[]} localFindings
 * @param {LeakFinding[]} jevFindings
 * @returns {LeakFinding[]}
 */
function mergeLeakFindings(localFindings, jevFindings) {
  if (!localFindings.length) return jevFindings;
  /** @type {Map<string, LeakFinding>} */
  const byLine = new Map();
  for (const list of [localFindings, jevFindings]) {
    for (const f of list) {
      const k = `${f.source}\0${f.lineNumber}`;
      const existing = byLine.get(k);
      if (!existing) {
        byLine.set(k, { ...f, categories: [...f.categories] });
        continue;
      }
      for (const cat of f.categories) {
        const prev = existing.categories.find((c) => c.id === cat.id);
        if (!prev) existing.categories.push(cat);
        else if (cat.noul > prev.noul) prev.noul = cat.noul;
      }
      if (f.maxNoul > existing.maxNoul) existing.maxNoul = f.maxNoul;
    }
  }
  return Array.from(byLine.values());
}

/**
 * Run the opt-in second-pass Jev leak audit strictly AFTER deterministic redaction.
 * Never mutates inputs, never alters deterministic redaction, and never throws.
 *
 * @param {Array<{ source?: string, text?: string, lineNumber?: number }>} items
 * @param {{
 *   context?: string,
 *   apiKey?: string,
 *   env?: Record<string, string | undefined>,
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 *   threshold?: number,
 *   maxLines?: number,
 *   preTruncated?: boolean,
 *   preLocalFindings?: LeakFinding[],
 *   uninspectedScope?: string,
 *   signal?: AbortSignal | null,
 * }} [opts]
 * @returns {Promise<LeakAuditResult>}
 * @feature secret-redaction
 * @boundary Runs an opt-in advisory Jev second-pass PII and secret-leak audit strictly after deterministic redaction; skips cleanly with zero network calls when TYPESAFE_API_KEY is absent or offline mode is active.
 */
export async function auditRedactedItems(items, opts = {}) {
  const env = opts.env || process.env;
  const threshold = Number.isFinite(opts.threshold) && opts.threshold > 0 && opts.threshold <= 1
    ? Number(opts.threshold)
    : LEAK_AUDIT_THRESHOLD;
  const uninspectedScope =
    typeof opts.uninspectedScope === 'string' && opts.uninspectedScope.trim()
      ? sanitizeLine(opts.uninspectedScope, 120)
      : null;
  const base = {
    model: LEAK_AUDIT_MODEL,
    threshold,
    auditedLines: 0,
    truncated: false,
    findings: /** @type {LeakFinding[]} */ ([]),
    ...(uninspectedScope ? { uninspectedScope } : {}),
    warning: /** @type {string | null} */ (null),
    latencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
  };

  const apiKey = resolveLeakAuditApiKey({ apiKey: opts.apiKey, env });
  if (!apiKey) return { ...base, status: 'skipped', reason: 'no_api_key' };

  const configOfflinePolicy =
    typeof opts.configOffline === 'boolean' ? createConfigOfflinePolicy(opts.configOffline) : opts.configOffline;
  if (isOfflineMode({ env, offline: opts.offline, configOffline: configOfflinePolicy })) {
    if (isTraceNetEnabled({ env })) {
      emitNetworkTrace({ method: 'POST', url: LEAK_AUDIT_URL, purpose: 'jev-leak-audit', blocked: true });
    }
    return { ...base, status: 'skipped', reason: 'offline' };
  }

  const { lines, localFindings: extractedLocalFindings, truncated: extractedTruncated } = extractAuditCandidateLines(items, {
    maxLines: opts.maxLines,
    apiKey,
  });
  const preLocalFindings = Array.isArray(opts.preLocalFindings) ? opts.preLocalFindings : [];
  const localFindings = mergeLeakFindings(preLocalFindings, extractedLocalFindings);

  if (lines.length === 0) {
    if (localFindings.length > 0) {
      /** @type {LeakAuditResult} */
      const localOnly = {
        ...base,
        status: 'ok',
        reason: null,
        auditedLines: localFindings.length,
        truncated: Boolean(opts.preTruncated) || extractedTruncated,
        findings: localFindings,
        cleanAuditedLines: [],
      };
      const warning = formatLeakAuditWarning(localOnly);
      if (warning) localOnly.warning = warning;
      return localOnly;
    }
    return { ...base, status: 'skipped', reason: 'no_lines' };
  }

  const { batches, truncatedByBatchCap } = buildSizedBatches(lines, { context: opts.context });
  const truncated = Boolean(opts.preTruncated) || extractedTruncated || truncatedByBatchCap;
  /** @type {LeakFinding[]} */
  const jevFindings = [];
  /** @type {Array<{ source: string, lineNumber: number }>} */
  const cleanAuditedLines = [];
  /** @type {Set<string>} */
  const localFindingKeys = new Set(localFindings.map((f) => `${f.source}\0${f.lineNumber}`));
  /** @type {Set<string>} */
  const auditedLineKeys = new Set(localFindingKeys);
  let remoteAuditedLines = 0;
  let latencyMs = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let model = LEAK_AUDIT_MODEL;
  /** @type {string | null} */
  let partialError = null;

  for (const batch of batches) {
    const expectedIds = Object.keys(batch.request.questions);
    const res = await sendLeakAuditBatch(batch.request, expectedIds, {
      apiKey,
      env,
      offline: opts.offline,
      configOffline: configOfflinePolicy,
      fetchImpl: opts.fetchImpl,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    });
    latencyMs += res.latencyMs;
    if (res.status !== 'ok') {
      if (remoteAuditedLines === 0 && localFindings.length === 0) {
        /** @type {LeakAuditResult} */
        const errRes = {
          ...base,
          status: 'error',
          reason: res.reason,
          truncated,
          latencyMs,
        };
        errRes.warning = formatLeakAuditWarning(errRes);
        return errRes;
      }
      partialError = res.reason;
      break;
    }
    model = res.parsed.model;
    inputTokens += res.parsed.inputTokens;
    outputTokens += res.parsed.outputTokens;
    remoteAuditedLines += batch.index.length;

    for (const entry of batch.index) {
      const lineKey = `${entry.line.source}\0${entry.line.lineNumber}`;
      auditedLineKeys.add(lineKey);
      /** @type {LeakCategoryHit[]} */
      const hits = [];
      let maxNoul = 0;
      for (const q of entry.questionIds) {
        const noul = res.parsed.answers[q.id];
        if (noul >= threshold) {
          hits.push({ id: q.category.id, label: q.category.label, noul });
          if (noul > maxNoul) maxNoul = noul;
        }
      }
      if (hits.length > 0) {
        jevFindings.push({
          source: entry.line.source,
          lineNumber: entry.line.lineNumber,
          snippet: sanitizeLine(entry.line.text, MAX_SNIPPET_CHARS),
          categories: hits,
          maxNoul,
        });
      } else if (!entry.line.clipped && !localFindingKeys.has(lineKey)) {
        cleanAuditedLines.push({ source: entry.line.source, lineNumber: entry.line.lineNumber });
      }
    }
  }

  const findings = mergeLeakFindings(localFindings, jevFindings);
  /** @type {LeakAuditResult} */
  const result = {
    status: 'ok',
    reason: null,
    model,
    threshold,
    auditedLines: auditedLineKeys.size,
    truncated: truncated || Boolean(partialError),
    findings,
    cleanAuditedLines,
    ...(uninspectedScope ? { uninspectedScope } : {}),
    warning: null,
    ...(partialError ? { partialError } : {}),
    latencyMs,
    inputTokens,
    outputTokens,
  };
  const warning = formatLeakAuditWarning(result);
  if (warning) result.warning = warning;
  return result;
}

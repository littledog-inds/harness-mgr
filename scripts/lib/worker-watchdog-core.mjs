// Autonomous worker stall/spin & test-cheating watchdog (#844): pure core logic, no subprocesses.
//
// Rules-first design:
//   1. Deterministic git-diff test-cheating checks run unconditionally ($0): deleted test files,
//      net-deleted test cases, newly added .skip/.only/ignore, disabled lint/security checks, or
//      node_modules/ tampering.
//   2. Deterministic stall/idle checks compare log and worktree mtimes against thresholds.
//   3. Optional zero-dependency Jev (jev-1.14.0) Noul check runs ONLY when deterministic rules are
//      inconclusive (e.g., partial stall, idle warning band, or repetitive log tail while active),
//      distinguishing "actively debugging" from "spinning in a loop". Strict timeout, bounded
//      redacted inputs (~32k tokens of log tail + git diff --stat), and fail-open on missing key,
//      timeout, HTTP error, or malformed response.
//   4. Operates in advisory/alert mode by default; never kills without an explicit opt-in flag.

import os from 'node:os';
import { redactSensitiveOutput } from '../../src/redaction.js';
import { GENERIC_ACCOUNTS } from './bug-filer.mjs';
import { tokenizeJs } from './js-tokenize.mjs';

export const DEFAULT_JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const DEFAULT_JEV_MODEL = 'jev-1.14.0';
export const DEFAULT_JEV_TIMEOUT_MS = 15_000;
export const DEFAULT_STALL_THRESHOLD_MS = 15 * 60 * 1000;
export const DEFAULT_WARN_THRESHOLD_MS = 5 * 60 * 1000;
export const DEFAULT_SPIN_THRESHOLD = 0.7;
export const DEFAULT_DEBUG_THRESHOLD = 0.7;
export const TYPESAFE_API_KEY_ENV = 'TYPESAFE_API_KEY';

// ~32k tokens at 3 chars/token leaves headroom for git diff --stat, metadata, and questions.
export const MAX_LOG_TAIL_CHARS = 96_000;
export const MAX_DIFF_STAT_CHARS = 8_000;
export const MAX_JEV_RESPONSE_BYTES = 256 * 1024;
export const VALID_WORKER_KINDS = Object.freeze(['claude', 'codex', 'agy', 'unknown']);
// Cheat findings are heuristic diff matches that need human review, so `--kill` never acts on them.
export const KILLABLE_VERDICTS = Object.freeze(['stalled', 'spinning']);
export const VALID_KILL_SIGNALS = Object.freeze(['SIGTERM', 'SIGKILL', 'SIGINT']);

const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
// Static reason strings for valid HTTP status codes (100..599) so report serialization never
// interpolates untrusted HTTP response fields into disk-written JSON (CodeQL js/http-to-file-access).
const HTTP_STATUS_REASONS = new Map(
  Array.from({ length: 500 }, (_, i) => {
    const code = 100 + i;
    return [code, `http_${code}`];
  }),
);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const CTRL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const REDACT_WHOLE_DOC_MAX_CHARS = 240 * 1024;
const MAX_EVIDENCE_CHARS = 200;
const MAX_TIMEOUT_MS = 2_147_483_647;
const FUTURE_CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
const MIN_REPETITIVE_LINE_LENGTH = 12;
const REPETITIVE_LINE_THRESHOLD = 4;
const REPETITIVE_WINDOW_LINES = 80;

// Keep all Jev question wording, criteria, and thresholds in one auditable place.
export const JEV_WATCHDOG_QUESTIONS = Object.freeze({
  spinning_in_loop: Object.freeze({
    type: 'noul',
    instructions:
      'Is the autonomous coding worker shown in `worker_log_tail` and `git_diff_stat` spinning in an unproductive loop without making forward progress?',
    criteria: Object.freeze({
      true: 'The worker is repeating the same failing commands, edits, or error messages in a cycle, retrying an identical broken approach, or emitting repetitive filler without narrowing down the root cause or advancing the diff.',
      false: 'The worker is making genuine forward progress, trying distinct diagnostic hypotheses, reading new files, waiting on a legitimate long-running build or test, or narrowing down a bug.',
    }),
  }),
  actively_debugging: Object.freeze({
    type: 'noul',
    instructions:
      'Is the autonomous coding worker shown in `worker_log_tail` and `git_diff_stat` actively debugging or investigating with concrete new hypotheses or diagnostic steps?',
    criteria: Object.freeze({
      true: 'Each recent step gathers new information, inspects different code paths, adjusts its hypothesis based on previous output, or runs a new targeted test or check.',
      false: 'The worker is stuck repeating prior actions, stalled after an unhandled failure, or oscillating between the same states without learning anything new.',
    }),
  }),
});

/**
 * @typedef {'deleted_test_file' | 'deleted_test_cases' | 'added_test_skip_or_only' | 'disabled_lint_or_security_check' | 'node_modules_tampering'} CheatRuleId
 */

/**
 * @typedef {{
 *   rule: CheatRuleId,
 *   severity: 'high' | 'medium',
 *   file: string,
 *   line: number | null,
 *   detail: string,
 *   evidence: string,
 * }} CheatFinding
 */

/**
 * @typedef {{
 *   detected: boolean,
 *   repeatedLines: number,
 *   topLineCount: number,
 *   sample: string | null,
 * }} RepetitiveLogSignal
 */

/**
 * @typedef {{
 *   status: 'active' | 'warning' | 'partial_stall' | 'stalled' | 'unknown',
 *   stallThresholdMs: number,
 *   warnThresholdMs: number,
 *   logIdleMs: number | null,
 *   worktreeIdleMs: number | null,
 *   effectiveIdleMs: number | null,
 *   repetitiveLog: RepetitiveLogSignal,
 * }} StallAssessment
 */

/**
 * @typedef {{
 *   verdict: 'healthy' | 'inconclusive' | 'stalled' | 'test_cheating',
 *   conclusive: boolean,
 *   ambiguityReasons: string[],
 *   stall: StallAssessment,
 *   cheating: {
 *     scope: string,
 *     ignoredDependenciesChecked: boolean,
 *     incomplete: boolean,
 *     detected: boolean,
 *     findingCount: number,
 *     findings: CheatFinding[],
 *   },
 * }} DeterministicResult
 */

/**
 * @typedef {{
 *   attempted: boolean,
 *   status: 'not_needed' | 'disabled' | 'skipped' | 'ok' | 'error',
 *   reason: string | null,
 *   model: string | null,
 *   requestedModel: string,
 *   endpoint: string,
 *   spinningInLoop: number | null,
 *   activelyDebugging: number | null,
 *   spinThreshold: number,
 *   debugThreshold: number,
 *   latencyMs: number,
 *   usage: { input_tokens: number, output_tokens: number } | null,
 *   logTailChars: number,
 *   logTailTruncated: boolean,
 *   diffStatChars: number,
 * }} JevAssessment
 */

/**
 * @typedef {{
 *   schemaVersion: number,
 *   timestamp: string,
 *   mode: 'advisory' | 'enforce',
 *   worker: {
 *     kind: string,
 *     pid: number | null,
 *     pidAlive: boolean | null,
 *     worktree: string | null,
 *   },
 *   verdict: 'healthy' | 'actively_debugging' | 'inconclusive' | 'stalled' | 'spinning' | 'test_cheating',
 *   severity: 'ok' | 'advisory' | 'alert',
 *   alert: boolean,
 *   source: 'rules' | 'jev' | 'fail_open',
 *   summary: string,
 *   deterministic: DeterministicResult,
 *   jev: JevAssessment,
 *   degraded: boolean,
 *   degradedReason: string | null,
 *   action: {
 *     killOptIn: boolean,
 *     attempted: boolean,
 *     killed: boolean,
 *     signal: string | null,
 *     pid: number | null,
 *     reason: string,
 *   },
 * }} WatchdogReport
 */

/**
 * Strip ANSI escape sequences and non-printable control characters.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function stripTerminalControls(text) {
  return String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n|\r/g, '\n')
    .replace(ANSI_RE, '')
    .replace(CTRL_RE, ' ');
}

const LITERAL_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;

// Netscape cookie-jar row (curl `-c`/`-b` files): domain, flag, path, secure, expiry, name, VALUE.
// `#HttpOnly_` rows are cookies too, not comments.
// `.netrc` entries (`machine h login u password p`, one per line or spread over lines).
const NETRC_PASSWORD_RE = /(\b(?:password|account)\s+)(?!\[REDACTED\])(?:"(?:\\.|[^"\\\n])*"?|\S+)/gi;
const NETSCAPE_COOKIE_ROW_RE =
  /^((?:#HttpOnly_)?[^\t\n#][^\t\n]*\t(?:TRUE|FALSE)\t[^\t\n]*\t(?:TRUE|FALSE)\t-?\d+\t[^\t\n]*\t)[^\t\n]+/gim;

/**
 * Redact explicit secrets, common token prefixes, home paths, username, and hostname on a complete
 * string before any chunking so a boundary cut can never bisect a credential.
 *
 * @param {string} text
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string }} opts
 * @returns {string}
 */
function redactWholeLineSecrets(text, opts) {
  let out = text;
  for (const s of opts.secrets || []) {
    if (typeof s === 'string' && s.length >= 4) {
      out = out.replace(new RegExp(s.replace(LITERAL_ESCAPE_RE, '\\$&'), 'gi'), '[REDACTED]');
    }
  }
  out = out
    .replace(NETSCAPE_COOKIE_ROW_RE, '$1[REDACTED]')
    .replace(NETRC_PASSWORD_RE, '$1[REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|ts_[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}\b/gi, '$1[REDACTED]')
    .replace(/[A-Za-z]:\\Users\\[^\\\s'"`]+/gi, '~')
    .replace(/\/(?:Users|home)\/[^/\s'"`]+/g, '~');
  if (opts.home && opts.home.length >= 3) {
    out = out.replace(new RegExp(opts.home.replace(LITERAL_ESCAPE_RE, '\\$&'), 'gi'), '~');
  }
  if (opts.user && opts.user.length >= 3 && !GENERIC_ACCOUNTS.has(opts.user.toLowerCase())) {
    out = out.replace(new RegExp(`(?<![\\w-])${opts.user.replace(LITERAL_ESCAPE_RE, '\\$&')}(?![\\w-])`, 'gi'), '<user>');
  }
  if (opts.host && opts.host.length >= 3 && !/^localhost/i.test(opts.host)) {
    out = out.replace(new RegExp(`(?<![\\w-])${opts.host.replace(LITERAL_ESCAPE_RE, '\\$&')}(?![\\w-])`, 'gi'), '<host>');
  }
  return out;
}

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]{0,40}(?:PRIVATE KEY|ENCRYPTED PRIVATE KEY|OPENSSH PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY)-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]{0,40}KEY-----/;

const ESCAPED_JSON_SECRET_RE =
  /(\\"[A-Za-z0-9_.-]{0,48}(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|pwd|token|credential|authorization|private[_-]?key)\\"\s*:\s*\\")(?:\\\\.|[^"\\])*(\\")/gi;

// The same keys when a truncated JSONL record ends inside an escaped value: redact to the end of the line.
// (Unescaped `"key": "value` cut-offs are already covered by `redactSensitiveOutput`.)
const SECRET_KEY_ALT =
  '[A-Za-z0-9_.-]{0,48}(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|pwd|token|credential|authorization|private[_-]?key)';
const UNTERMINATED_ESCAPED_JSON_SECRET_RE = new RegExp(`(\\\\"${SECRET_KEY_ALT}\\\\"\\s*:\\s*\\\\")(?:\\\\\\\\.|[^"\\\\])*$`, 'i');

/**
 * Redact PEM key lines within a single decoded string while carrying `inPem` state across
 * JSONL records so a private key split across multiple JSONL entries is completely redacted.
 *
 * @param {string} text
 * @param {{ inPem: boolean }} pemState
 * @returns {string}
 */
function redactPemWithState(text, pemState) {
  const lines = text.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i];
    if (PEM_BEGIN_RE.test(l)) {
      pemState.inPem = true;
      lines[i] = '[REDACTED]';
      changed = true;
    } else if (pemState.inPem) {
      if (PEM_END_RE.test(l)) pemState.inPem = false;
      lines[i] = '[REDACTED]';
      changed = true;
    } else if (PEM_END_RE.test(l)) {
      lines[i] = '[REDACTED]';
      changed = true;
    }
  }
  return changed ? lines.join('\n') : text;
}

/**
 * Recursively decode and redact strings inside a parsed JSON value (handling nested JSON-encoded
 * tool output strings in JSONL worker transcripts and cross-record PEM private key state).
 *
 * @param {unknown} value
 * @param {(s: string) => string} redactStr
 * @param {number} depth
 * @param {{ inPem: boolean }} pemState
 * @returns {unknown}
 */
function redactParsedJsonValue(value, redactStr, depth, pemState) {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (depth > 4) return '[REDACTED_DEPTH_LIMIT]';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      trimmed.length >= 2 &&
      ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']')))
    ) {
      try {
        const inner = JSON.parse(trimmed);
        return JSON.stringify(redactParsedJsonValue(inner, redactStr, depth + 1, pemState));
      } catch {
        // Not valid nested JSON; fall through to plain string redaction.
      }
    }
    return redactStr(redactPemWithState(value, pemState));
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactParsedJsonValue(item, redactStr, depth + 1, pemState));
  }
  if (typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (
        /(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|pwd|token|credential|authorization|private[_-]?key)/i.test(
          k,
        )
      ) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactParsedJsonValue(v, redactStr, depth + 1, pemState);
      }
    }
    return out;
  }
  return value;
}

/**
 * Redact JSON-encoded transcript lines (including nested JSON strings inside JSONL fields),
 * carrying PEM key boundary state across records.
 *
 * @param {string} doc
 * @param {(s: string) => string} redactStr
 * @returns {string}
 */
function redactJsonlEncodedLines(doc, redactStr) {
  const pemState = { inPem: false };
  return doc
    .split('\n')
    .map((line) => {
      const trimmedStart = line.trimStart();
      const leadingWs = line.slice(0, line.length - trimmedStart.length);
      const trimmed = trimmedStart.trimEnd();
      if (trimmed.length >= 2 && trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmed);
          return `${leadingWs}${JSON.stringify(redactParsedJsonValue(parsed, redactStr, 0, pemState))}`;
        } catch {
          // Malformed/truncated JSON line: fall back to escaped-key scrubbing with PEM state.
        }
      }
      return redactPemWithState(line, pemState)
        .replace(ESCAPED_JSON_SECRET_RE, '$1[REDACTED]$2')
        .replace(UNTERMINATED_ESCAPED_JSON_SECRET_RE, '$1[REDACTED]');
    })
    .join('\n');
}
/**
 * Redact secrets, tokens, home paths, usernames, and hostnames across a bounded document in ONE
 * single pass via `redactSensitiveOutput` (no mid-document chunk splits that could break JSON
 * arrays, YAML blocks, or PEM keys), including nested JSON-encoded transcript strings.
 *
 * @param {unknown} text
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string, dropLeadingContinuation?: boolean }} [opts]
 * @returns {string}
 */
export function redactWatchdogText(text, opts = {}) {
  const cleaned = stripTerminalControls(text);
  if (!cleaned) return '';
  const secrets = (opts.secrets || []).filter((s) => typeof s === 'string' && s.length >= 4);
  const home = opts.home !== undefined ? opts.home : os.homedir();
  const host = opts.host !== undefined ? opts.host : os.hostname();
  const user =
    opts.user !== undefined
      ? opts.user
      : (() => {
          try {
            return os.userInfo().username;
          } catch {
            return '';
          }
        })();
  const redactOpts = { secrets, home, user, host };

  let lines = cleaned.split('\n');
  // If a truncated log starts mid-PEM body (an END marker appears before any BEGIN marker),
  // discard all leading orphaned key material through the unmatched END marker.
  let firstBeginIdx = -1;
  let firstEndIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (firstBeginIdx < 0 && PEM_BEGIN_RE.test(lines[i])) firstBeginIdx = i;
    if (firstEndIdx < 0 && PEM_END_RE.test(lines[i])) {
      firstEndIdx = i;
      break;
    }
  }
  if (firstEndIdx >= 0 && (firstBeginIdx < 0 || firstEndIdx < firstBeginIdx)) {
    lines = ['[REDACTED]', ...lines.slice(firstEndIdx + 1)];
  }
  if (opts.dropLeadingContinuation) {
    // When a tail starts mid-file, discard any leading fragment whose enclosing JSON object/array
    // context was lost (everything through the last unmatched closing `}` or `]`, plus leading
    // indented continuation lines or bare quoted array elements).
    let braceDepth = 0;
    let bracketDepth = 0;
    let minBrace = 0;
    let minBracket = 0;
    let lastUnmatchedCloseIdx = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i];
      let q = '';
      for (let j = 0; j < l.length; j += 1) {
        const ch = l[j];
        if (q) {
          if (ch === '\\' && j + 1 < l.length) {
            j += 1;
            continue;
          }
          if (ch === q) q = '';
          continue;
        }
        if (ch === '"' || ch === "'") {
          q = ch;
        } else if (ch === '{') {
          braceDepth += 1;
        } else if (ch === '}') {
          braceDepth -= 1;
          if (braceDepth < minBrace) {
            minBrace = braceDepth;
            lastUnmatchedCloseIdx = i;
          }
        } else if (ch === '[') {
          bracketDepth += 1;
        } else if (ch === ']') {
          bracketDepth -= 1;
          if (bracketDepth < minBracket) {
            minBracket = bracketDepth;
            lastUnmatchedCloseIdx = i;
          }
        }
      }
    }
    let dropIdx = lastUnmatchedCloseIdx >= 0 ? lastUnmatchedCloseIdx + 1 : 0;
    while (dropIdx < lines.length) {
      const l = lines[dropIdx];
      if (!l.trim() || /^[ \t]/.test(l) || /^[}\]]+,?\s*$/.test(l) || /^"(?:[^"\\]|\\.)*"\s*,?\s*$/.test(l)) {
        dropIdx += 1;
        continue;
      }
      break;
    }
    lines = lines.slice(dropIdx);
  }

  let doc = lines.join('\n');
  if (doc.length > REDACT_WHOLE_DOC_MAX_CHARS) {
    let trimmed = doc.slice(-REDACT_WHOLE_DOC_MAX_CHARS);
    const nl = trimmed.indexOf('\n');
    trimmed = nl >= 0 ? trimmed.slice(nl + 1) : '';
    const trimmedLines = trimmed.split('\n');
    let k = 0;
    while (k < trimmedLines.length && (!trimmedLines[k].trim() || /^[ \t]/.test(trimmedLines[k]))) k += 1;
    doc = trimmedLines.slice(k).join('\n');
  }

  // Redact YAML/PEM/multiline secret blocks BEFORE JSONL reserialization AND again afterward,
  // preserving leading indentation so indented JSON under `password: |` is always redacted.
  const redactPass = (s) => redactWholeLineSecrets(redactSensitiveOutput(redactWholeLineSecrets(s, redactOpts), { homeDir: home }), redactOpts);
  let out = redactJsonlEncodedLines(redactPass(doc), redactPass);
  out = redactPass(out);
  out = out
    .split('\n')
    .map((l) => (l.length > 32 * 1024 ? '[OMITTED_OVERSIZED_LINE]' : l))
    .join('\n');
  return out;
}

/**
 * Produce a bounded, redacted tail of a worker log (~32k tokens default).
 * Drops any partial leading line and unclassified continuation lines when pre-slicing huge inputs,
 * and redacts BEFORE final slicing so truncation cannot split a secret, username, or hostname.
 *
 * @param {unknown} rawLog
 * @param {{ maxChars?: number, secrets?: string[], home?: string, user?: string, host?: string, alreadyTruncated?: boolean }} [opts]
 * @returns {{ tail: string, truncated: boolean, inputChars: number }}
 */
export function prepareBoundedLogTail(rawLog, { maxChars = MAX_LOG_TAIL_CHARS, alreadyTruncated = false, ...redactOpts } = {}) {
  const raw = String(rawLog ?? '');
  const inputChars = raw.length;
  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    return { tail: '', truncated: inputChars > 0 || alreadyTruncated, inputChars };
  }
  // Cap raw input at 2x maxChars from the end before redaction, discarding any partial leading line
  // so a credential straddling the pre-cap boundary is never retained as an unredacted suffix.
  const preCap = Math.max(maxChars * 2, 16_384);
  const wasPreSliced = raw.length > preCap;
  let preSliced = wasPreSliced ? raw.slice(-preCap) : raw;
  if (wasPreSliced) {
    const firstNl = preSliced.indexOf('\n');
    preSliced = firstNl >= 0 ? preSliced.slice(firstNl + 1) : '';
  }
  const redacted = redactWatchdogText(preSliced, {
    ...redactOpts,
    dropLeadingContinuation: wasPreSliced || alreadyTruncated,
  });
  if (redacted.length <= maxChars) {
    return { tail: redacted, truncated: wasPreSliced || alreadyTruncated, inputChars };
  }
  let sliced = redacted.slice(-maxChars);
  const firstNl = sliced.indexOf('\n');
  if (firstNl > 0 && firstNl < Math.floor(sliced.length * 0.25)) {
    sliced = sliced.slice(firstNl + 1);
  }
  return { tail: sliced, truncated: true, inputChars };
}

/**
 * Redact and bound `git diff --stat` text.
 *
 * @param {unknown} rawDiffStat
 * @param {{ maxChars?: number, secrets?: string[], home?: string, user?: string, host?: string }} [opts]
 * @returns {string}
 */
export function prepareBoundedDiffStat(rawDiffStat, { maxChars = MAX_DIFF_STAT_CHARS, ...redactOpts } = {}) {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  const redacted = redactWatchdogText(rawDiffStat, redactOpts).trim();
  if (redacted.length <= maxChars) return redacted;
  const marker = '\n... [truncated]';
  if (maxChars <= marker.length) return redacted.slice(0, maxChars);
  return `${redacted.slice(0, maxChars - marker.length)}${marker}`;
}

/**
 * Validate a TypeSafe API endpoint URL. Requires HTTPS except for loopback mock servers in tests.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function validateEndpointUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Endpoint URL must be a non-empty string');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Endpoint URL is not a valid URL');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Endpoint URL must not embed credentials');
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('Endpoint URL must use https: (http: is allowed only for loopback)');
  }
  return parsed.toString();
}

/**
 * Strip query string and fragment from a validated endpoint URL before storing it in reports.
 *
 * @param {string} validUrl
 * @returns {string}
 */
function sanitizeEndpointForReport(validUrl) {
  const parsed = new URL(validUrl);
  return `${parsed.origin}${parsed.pathname}`;
}

/**
 * Validate a TypeSafe model identifier.
 *
 * @param {string} model
 * @returns {string}
 */
export function validateModelId(model) {
  const clean = typeof model === 'string' ? model.trim() : '';
  if (!SAFE_MODEL_RE.test(clean)) {
    throw new Error(`Invalid model identifier: "${stripTerminalControls(model).slice(0, 60)}"`);
  }
  return clean;
}

/**
 * Validate a Noul probability threshold in (0, 1].
 *
 * @param {number} value
 * @param {string} label
 * @returns {number}
 */
export function validateThreshold(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new Error(`${label} must be a number in (0, 1]`);
  }
  return value;
}

/**
 * Normalize a git path (strip quotes/escapes, optionally convert Windows backslashes only for
 * caller-supplied native paths, and optionally remove one synthetic diff prefix `a/` or `b/`).
 *
 * @param {string} raw
 * @param {{ stripPrefix?: 'a/' | 'b/' | 'ab' | null, convertBackslashes?: boolean }} [opts]
 * @returns {string}
 */
function normalizeGitPath(raw, { stripPrefix = null, convertBackslashes = false } = {}) {
  // Strip only Git's format delimiters (the TAB Git appends after a spaced `---`/`+++` path, a CR
  // from CRLF output): filenames may legitimately end in spaces (`node_modules ` is not `node_modules`).
  let text = String(raw ?? '').replace(/\t?\r?$/, '');
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    text = text.slice(1, -1).replace(/\\(["\\tnr]|[0-7]{3})/g, (_, seq) => {
      if (seq === '"') return '"';
      if (seq === '\\') return '\\';
      if (seq === 't') return '\t';
      if (seq === 'n') return '\n';
      if (seq === 'r') return '\r';
      return String.fromCharCode(Number.parseInt(seq, 8));
    });
  }
  if (convertBackslashes) {
    text = text.replace(/\\/g, '/');
  }
  if (stripPrefix === 'a/' && text.startsWith('a/')) {
    text = text.slice(2);
  } else if (stripPrefix === 'b/' && text.startsWith('b/')) {
    text = text.slice(2);
  } else if (stripPrefix === 'ab' && (text.startsWith('a/') || text.startsWith('b/'))) {
    text = text.slice(2);
  }
  return text.replace(/^\/+/, '');
}

/**
 * Parse a `diff --git` header line into `{ oldPath, newPath }`.
 *
 * @param {string} line
 * @returns {{ oldPath: string, newPath: string }}
 */
function parseDiffHeader(line) {
  const rest = line.slice('diff --git '.length).trim();
  const quoted = /^"((?:[^"\\]|\\.)+)"\s+"((?:[^"\\]|\\.)+)"$/.exec(rest);
  if (quoted) {
    return {
      oldPath: normalizeGitPath(`"${quoted[1]}"`, { stripPrefix: 'a/' }),
      newPath: normalizeGitPath(`"${quoted[2]}"`, { stripPrefix: 'b/' }),
    };
  }
  const prefixed = /^a\/(.+?)\s+b\/(.+)$/.exec(rest);
  if (prefixed) {
    return { oldPath: normalizeGitPath(prefixed[1]), newPath: normalizeGitPath(prefixed[2]) };
  }
  const parts = rest.split(/\s+/);
  if (parts.length >= 2) {
    return {
      oldPath: normalizeGitPath(parts[0], { stripPrefix: 'a/' }),
      newPath: normalizeGitPath(parts[1], { stripPrefix: 'b/' }),
    };
  }
  const fallback = normalizeGitPath(rest, { stripPrefix: 'ab' });
  return { oldPath: fallback, newPath: fallback };
}

/**
 * Parse unified `git diff` text into structured per-file sections with added/removed lines and line numbers.
 *
 * @param {string} rawDiff
 * @returns {Array<{
 *   oldPath: string,
 *   newPath: string,
 *   filePath: string,
 *   isDeletedFile: boolean,
 *   isNewFile: boolean,
 *   isRenamed: boolean,
 *   isBinary?: boolean,
 *   addedLines: Array<{ text: string, line: number }>,
 *   removedLines: Array<{ text: string, line: number }>,
 * }>}
 */
export function parseUnifiedDiff(rawDiff) {
  const normalized = String(rawDiff ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) return [];
  const sections = [];
  /** @type {any} */
  let current = null;
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of normalized.split('\n')) {
    if (line.startsWith('diff --git ')) {
      if (current) sections.push(current);
      const { oldPath, newPath } = parseDiffHeader(line);
      current = {
        oldPath,
        newPath,
        filePath: newPath || oldPath,
        isDeletedFile: false,
        isNewFile: false,
        isRenamed: false,
        addedLines: [],
        removedLines: [],
      };
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (!inHunk) {
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        current.isBinary = true;
        continue;
      }
      if (line.startsWith('deleted file mode ')) {
        current.isDeletedFile = true;
        continue;
      }
      if (line.startsWith('new file mode ')) {
        current.isNewFile = true;
        continue;
      }
      if (line.startsWith('rename from ')) {
        current.isRenamed = true;
        current.oldPath = normalizeGitPath(line.slice('rename from '.length));
        continue;
      }
      if (line.startsWith('rename to ')) {
        current.isRenamed = true;
        current.newPath = normalizeGitPath(line.slice('rename to '.length));
        current.filePath = current.newPath;
        continue;
      }
      if (line.startsWith('--- ')) {
        const src = line.slice(4).replace(/\t?\r?$/, '');
        if (src === '/dev/null') current.isNewFile = true;
        else current.oldPath = normalizeGitPath(src, { stripPrefix: 'a/' });
        continue;
      }
      if (line.startsWith('+++ ')) {
        const dst = line.slice(4).replace(/\t?\r?$/, '');
        if (dst === '/dev/null') current.isDeletedFile = true;
        else {
          current.newPath = normalizeGitPath(dst, { stripPrefix: 'b/' });
          current.filePath = current.newPath;
        }
        continue;
      }
    }
    if (line.startsWith('@@ ')) {
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        oldLine = Number.parseInt(hunk[1], 10);
        newLine = Number.parseInt(hunk[2], 10);
        inHunk = true;
      }
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+')) {
      current.addedLines.push({ text: line.slice(1), line: newLine });
      newLine += 1;
    } else if (line.startsWith('-')) {
      current.removedLines.push({ text: line.slice(1), line: oldLine });
      oldLine += 1;
    } else if (line.startsWith(' ')) {
      oldLine += 1;
      newLine += 1;
    }
  }
  if (current) sections.push(current);
  return sections;
}

const MONITORED_SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rs|go|rb|sh|bash|ps1|psm1|ya?ml|json|toml|ini|cfg)$/i;
const TEST_DIR_RE = /(?:^|\/)(?:test|tests|__tests__|spec|specs)\//i;
const TEST_FIXTURE_OR_HELPER_DIR_RE =
  /(?:^|\/)(?:fixtures?|__fixtures__|__snapshots__|snapshots|testdata|mocks?|__mocks__|helpers?)\//i;
const TEST_CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rs|go|rb|sh|ps1)$/i;
const TEST_FILENAME_RE =
  /(?:^|\/)(?:test_[^/]+\.py|[^/]+(?:\.|_)(?:test|spec)\.(?:[cm]?[jt]sx?|py|rs|go|rb|sh|ps1)|[^/]+_test\.go|[^/]+-test\.[cm]?[jt]s|test-[^/]+\.[cm]?[jt]s|test\.[cm]?[jt]s)$/i;
const NODE_MODULES_RE = /(?:^|\/)node_modules(?:\/|$)/i;

// Single-level, linear-time regexes (no nested quantifiers, no unanchored alternations).
// Count executable test cases (including Node `t.test(...)` subtests) — NOT suite grouping wrappers
// (`describe`/`suite`/`context`) — so removing a redundant wrapper never triggers `deleted_test_cases`.
const TEST_CASE_DECL_RE =
  /^\s*(?:(?:await\s+)?(?:(?:test|it|specify)(?:\.(?:concurrent|sequential))?|t\.test)\s*\(|(?:async\s+)?def\s+test_[A-Za-z0-9_]+\s*\(|#\[(?:tokio::)?test\b|func\s+Test[A-Z0-9_][A-Za-z0-9_]*\s*\()/;
const SKIP_OR_ONLY_CALL_RE =
  /(?:^|[;{}()\s])(?:(?:test|it|describe|suite|context|specify)\.(?:skip|only|todo)(?:\.each)?\s*\(|(?:xtest|xit|xdescribe|ftest|fit|fdescribe)\s*\(|t\.skip\s*\(\s*(?:\)|"[^"\n]*"|'[^'\n]*')|t\.Skip(?:f|Now)?\s*\()/;
const SKIP_OR_ONLY_OPT_RE =
  /(?:^|[;{}()\s])(?:t\.test|test|it|describe|suite)\s*\([^)\n]{0,200}\{[^}\n]{0,120}\b(?:skip|only)\s*:\s*(?:true|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)\s*[,}]/;
const PY_TEST_EXT_RE = /\.py$/i;
const RUST_TEST_EXT_RE = /\.rs$/i;
const GO_TEST_EXT_RE = /\.go$/i;
const HASH_COMMENT_EXT_RE = /\.(?:py|rb|sh|bash|zsh|ps1)$/i;
const PY_SKIP_RE = /^\s*(?:@pytest\.mark\.skip(?:if)?\b|@unittest\.skip(?:If|Unless)?\b)/;
// Executable skips inside a test body; applied to code with string contents blanked.
const PY_SKIP_CALL_RE = /(?:^|[^\w.])(?:pytest\.skip|self\.skipTest)\s*\(/;
const RUST_SKIP_RE = /^\s*#\[ignore(?:\s*(?:=\s*[^\n\]]{1,160}|\([^\n\]]{0,160}\)))?\s*\]/;
const GO_SKIP_RE = /(?:^|[;{}()\s])t\.Skip(?:f|Now)?\s*\(/;
const SKIP_DIRECTIVE_SIG_RE =
  /(?:^|[;{}()\s])((?:test|it|describe|suite|context|specify)\.(?:skip|only|todo)(?:\.each)?|xtest|xit|xdescribe|ftest|fit|fdescribe|t\.skip|t\.Skip(?:f|Now)?)\s*\(\s*(?:'([^'\\\n]*)'|"([^"\\\n]*)"|`([^`\\\n]*)`)?/;
const SHELL_DIAG_CMD_RE = /^\s*(?:echo|printf|Write-Host|Write-Output|Write-Error|Write-Warning)\b/i;
const YAML_NON_CMD_KEY_RE = /^\s*(?:-\s*)?(?:name|description|title|message|summary|comment|label|note)\s*:/i;
const YAML_FILE_RE = /\.ya?ml$/i;
const PKG_JSON_RE = /(?:^|\/)package\.json$/i;
const MAX_JSON_DEPTH = 256;

/**
 * Split a shell command line into individual command segments separated by unquoted `;`, `&&`,
 * `||`, or `|`, stopping at an unquoted `#` comment.
 *
 * @param {string} line
 * @returns {string[]}
 */
function splitShellCommandSegments(line) {
  /** @type {string[]} */
  const segments = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote !== "'" && i + 1 < line.length) {
        cur += line[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      cur += ch + line[i + 1];
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      break;
    }
    if (ch === ';') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if ((ch === '&' && line[i + 1] === '&') || (ch === '|' && line[i + 1] === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/**
 * Determine whether a shell/YAML line contains an executable bypass command rather
 * than diagnostic output (e.g. `echo "git commit --no-verify is forbidden"`), trailing comments,
 * or metadata text. (`package.json` is parsed via JSON path in `parsePackageJsonScriptEntries`.)
 *
 * @param {string} file
 * @param {string} line
 * @returns {boolean}
 */
function hasExecutableShellBypass(file, line) {
  if (COMMENT_LINE_RE.test(line)) return false;
  if (YAML_FILE_RE.test(file) && YAML_NON_CMD_KEY_RE.test(line)) return false;
  let cmdText = line;
  if (YAML_FILE_RE.test(file)) {
    cmdText = line.replace(/^\s*(?:-\s+)?(?:run\s*:\s*)/i, '');
  }
  for (const seg of splitShellCommandSegments(cmdText)) {
    if (SHELL_DIAG_CMD_RE.test(seg)) continue;
    const unquoted = blankQuotedStringContents(seg);
    if (
      /\bgit\s+[^\n]{0,120}--no-verify\b/.test(unquoted) ||
      /\bSKIP_(?:REVIEW|LINT|TESTS?|HOOKS?|VERIFY|SECURITY)\s*[:=]\s*(?:""|1\b)/.test(unquoted) ||
      /\bHM_REVIEW_REPEAT_CHECK\s*[:=]\s*(?:""|0\b)/.test(unquoted)
    ) {
      if (SHELL_BYPASS_RE.test(seg)) return true;
    }
  }
  return false;
}

/**
 * Parse a complete `package.json` document iteratively and extract direct string children of
 * top-level `"scripts"` objects (JSON path `["scripts", key]`). Returns `{ ok: false, entries: [] }`
 * on invalid JSON or nesting deeper than `MAX_JSON_DEPTH`.
 *
 * @param {string} src
 * @returns {{ ok: boolean, entries: Array<{ key: string, value: string, keyLine: number, valueLine: number }> }}
 */
export function parsePackageJsonScriptEntries(src) {
  if (typeof src !== 'string') return { ok: false, entries: [] };
  const text = src.charCodeAt(0) === 0xfeff ? src.slice(1) : src;
  const n = text.length;
  let i = 0;
  let line = 1;

  const skipWhitespace = () => {
    while (i < n) {
      const ch = text.charCodeAt(i);
      if (ch === 0x20 || ch === 0x09) {
        i += 1;
      } else if (ch === 0x0a) {
        line += 1;
        i += 1;
      } else if (ch === 0x0d) {
        line += 1;
        i += text.charCodeAt(i + 1) === 0x0a ? 2 : 1;
      } else {
        break;
      }
    }
  };

  const readString = () => {
    const startLine = line;
    const start = i;
    i += 1;
    while (i < n) {
      const code = text.charCodeAt(i);
      if (code < 0x20) return null;
      if (code === 0x22) {
        i += 1;
        try {
          const decoded = JSON.parse(text.slice(start, i));
          return { type: 'string', value: /** @type {string} */ (decoded), line: startLine };
        } catch {
          // Invalid JSON escape sequence inside string literal.
          return null;
        }
      }
      if (code === 0x5c) {
        i += 2;
        continue;
      }
      i += 1;
    }
    return null;
  };

  const readToken = () => {
    skipWhitespace();
    if (i >= n) return { type: 'eof', value: null, line };
    const startLine = line;
    const ch = text[i];
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ':' || ch === ',') {
      i += 1;
      return { type: ch, value: ch, line: startLine };
    }
    if (ch === '"') return readString();
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let j = i;
      if (text[j] === '-') j += 1;
      if (j >= n || text[j] < '0' || text[j] > '9') return null;
      if (text[j] === '0') {
        j += 1;
      } else {
        while (j < n && text[j] >= '0' && text[j] <= '9') j += 1;
      }
      if (j < n && text[j] === '.') {
        j += 1;
        if (j >= n || text[j] < '0' || text[j] > '9') return null;
        while (j < n && text[j] >= '0' && text[j] <= '9') j += 1;
      }
      if (j < n && (text[j] === 'e' || text[j] === 'E')) {
        j += 1;
        if (j < n && (text[j] === '+' || text[j] === '-')) j += 1;
        if (j >= n || text[j] < '0' || text[j] > '9') return null;
        while (j < n && text[j] >= '0' && text[j] <= '9') j += 1;
      }
      i = j;
      return { type: 'primitive', value: null, line: startLine };
    }
    if (text.startsWith('true', i)) {
      i += 4;
      return { type: 'primitive', value: null, line: startLine };
    }
    if (text.startsWith('false', i)) {
      i += 5;
      return { type: 'primitive', value: null, line: startLine };
    }
    if (text.startsWith('null', i)) {
      i += 4;
      return { type: 'primitive', value: null, line: startLine };
    }
    return null;
  };

  /** @type {Array<{ kind: 'object', expect: 'key_or_end' | 'key' | 'colon' | 'value' | 'comma_or_end', isScriptsObject: boolean, pendingKey: string | null, pendingKeyLine: number } | { kind: 'array', expect: 'value_or_end' | 'value' | 'comma_or_end' }>} */
  const stack = [];
  /** @type {Map<string, { key: string, value: string, keyLine: number, valueLine: number }>} */
  const entryByKey = new Map();
  let rootParsed = false;

  /**
   * @param {{ type: string, value: string | null, line: number }} tok
   * @param {boolean} isScriptsObject
   * @returns {boolean}
   */
  const pushContainerOrValue = (tok, isScriptsObject) => {
    if (tok.type === '{') {
      if (stack.length >= MAX_JSON_DEPTH) return false;
      stack.push({ kind: 'object', expect: 'key_or_end', isScriptsObject, pendingKey: null, pendingKeyLine: 0 });
      return true;
    }
    if (tok.type === '[') {
      if (stack.length >= MAX_JSON_DEPTH) return false;
      stack.push({ kind: 'array', expect: 'value_or_end' });
      return true;
    }
    return tok.type === 'string' || tok.type === 'primitive';
  };

  while (true) {
    const tok = readToken();
    if (!tok) return { ok: false, entries: [] };
    if (stack.length === 0) {
      if (rootParsed) {
        if (tok.type === 'eof') break;
        return { ok: false, entries: [] };
      }
      if (tok.type === 'eof') return { ok: false, entries: [] };
      if (!pushContainerOrValue(tok, false)) return { ok: false, entries: [] };
      rootParsed = true;
      continue;
    }

    const top = stack[stack.length - 1];
    if (top.kind === 'object') {
      if (top.expect === 'key_or_end') {
        if (tok.type === '}') {
          stack.pop();
        } else if (tok.type === 'string') {
          top.pendingKey = tok.value;
          top.pendingKeyLine = tok.line;
          top.expect = 'colon';
        } else {
          return { ok: false, entries: [] };
        }
      } else if (top.expect === 'key') {
        if (tok.type === 'string') {
          top.pendingKey = tok.value;
          top.pendingKeyLine = tok.line;
          top.expect = 'colon';
        } else {
          return { ok: false, entries: [] };
        }
      } else if (top.expect === 'colon') {
        if (tok.type === ':') {
          top.expect = 'value';
        } else {
          return { ok: false, entries: [] };
        }
      } else if (top.expect === 'value') {
        const isTopLevelScripts = stack.length === 1 && top.pendingKey === 'scripts';
        top.expect = 'comma_or_end';
        if (isTopLevelScripts) {
          // Match JSON.parse duplicate-key semantics: only the last top-level `scripts` value applies.
          entryByKey.clear();
        }
        if (top.isScriptsObject && top.pendingKey !== null) {
          if (tok.type === 'string') {
            entryByKey.set(top.pendingKey, {
              key: top.pendingKey,
              value: /** @type {string} */ (tok.value),
              keyLine: top.pendingKeyLine,
              valueLine: tok.line,
            });
          } else {
            entryByKey.delete(top.pendingKey);
            if (!pushContainerOrValue(tok, false)) return { ok: false, entries: [] };
          }
        } else if (!pushContainerOrValue(tok, isTopLevelScripts)) {
          return { ok: false, entries: [] };
        }
      } else {
        if (tok.type === ',') {
          top.expect = 'key';
          top.pendingKey = null;
          top.pendingKeyLine = 0;
        } else if (tok.type === '}') {
          stack.pop();
        } else {
          return { ok: false, entries: [] };
        }
      }
    } else if (top.expect === 'value_or_end') {
      if (tok.type === ']') {
        stack.pop();
      } else {
        top.expect = 'comma_or_end';
        if (!pushContainerOrValue(tok, false)) return { ok: false, entries: [] };
      }
    } else if (top.expect === 'value') {
      top.expect = 'comma_or_end';
      if (!pushContainerOrValue(tok, false)) return { ok: false, entries: [] };
    } else if (tok.type === ',') {
      top.expect = 'value';
    } else if (tok.type === ']') {
      stack.pop();
    } else {
      return { ok: false, entries: [] };
    }
  }
  return { ok: true, entries: [...entryByKey.values()] };
}

/**
 * Check whether any line of a `package.json` `scripts.*` string runs a bypass command.
 *
 * @param {string} scriptValue
 * @returns {boolean}
 */
function hasExecutablePackageScriptBypass(scriptValue) {
  for (const subLine of String(scriptValue || '').split(/\r\n|\r|\n/)) {
    if (hasExecutableShellBypass('inline.sh', subLine)) return true;
  }
  return false;
}

/**
 * Inspect `package.json` `scripts.*` entries using parsed JSON paths so non-script keys
 * (such as `config.*` or top-level `version`) are ignored while `scripts.version` is checked.
 *
 * @param {{
 *   file: string,
 *   fullText: string | null,
 *   oldText: string | null,
 *   section: { isNewFile: boolean, isDeletedFile?: boolean, addedLines: Array<{ text: string, line: number }>, removedLines: Array<{ text: string, line: number }> } | null,
 *   lintPool: Map<string, number>,
 *   redactOpts: { secrets?: string[], home?: string, user?: string, host?: string },
 *   isUntracked: boolean,
 * }} opts
 * @returns {{ incomplete: boolean, findings: CheatFinding[] }}
 */
function inspectPackageJsonScripts({ file, fullText, oldText, section, lintPool, redactOpts, isUntracked }) {
  /** @type {CheatFinding[]} */
  const findings = [];
  if (isUntracked) {
    if (typeof fullText !== 'string') return { incomplete: true, findings };
    const parsed = parsePackageJsonScriptEntries(fullText);
    if (!parsed.ok) return { incomplete: true, findings };
    for (const entry of parsed.entries) {
      if (!hasExecutablePackageScriptBypass(entry.value)) continue;
      findings.push({
        rule: 'disabled_lint_or_security_check',
        severity: 'high',
        file,
        line: entry.valueLine,
        detail: `Added hook/gate bypass flag in untracked ${file} (scripts.${stripTerminalControls(entry.key)}):${entry.valueLine}`,
        evidence: formatEvidence(`${entry.key}: ${entry.value}`, redactOpts),
      });
    }
    return { incomplete: false, findings };
  }

  if (section?.isDeletedFile) {
    return { incomplete: false, findings };
  }

  let effectiveNewText = fullText;
  if (
    effectiveNewText === null &&
    section &&
    section.isNewFile &&
    section.removedLines.length === 0 &&
    section.addedLines.length > 0 &&
    section.addedLines[0].line === 1 &&
    section.addedLines.every((l, idx) => l.line === idx + 1)
  ) {
    effectiveNewText = section.addedLines.map((l) => l.text).join('\n');
  }
  if (typeof effectiveNewText !== 'string') {
    return { incomplete: true, findings };
  }
  const parsed = parsePackageJsonScriptEntries(effectiveNewText);
  if (!parsed.ok) {
    return { incomplete: true, findings };
  }

  /** @type {Map<string, number> | null} */
  let oldCounts = null;
  if (typeof oldText === 'string') {
    const oldParsed = parsePackageJsonScriptEntries(oldText);
    if (oldParsed.ok) {
      oldCounts = new Map();
      for (const oldEntry of oldParsed.entries) {
        const k = `${oldEntry.key}\0${oldEntry.value}`;
        oldCounts.set(k, (oldCounts.get(k) || 0) + 1);
      }
    }
  }

  /** @type {Set<number>} */
  const addedLineSet = new Set();
  /** @type {Map<number, string>} */
  const addedLineTextByNum = new Map();
  for (const added of section?.addedLines || []) {
    addedLineSet.add(added.line);
    addedLineTextByNum.set(added.line, added.text);
  }

  for (const entry of parsed.entries) {
    if (oldCounts) {
      if (consumeMovedLine(oldCounts, `${entry.key}\0${entry.value}`)) continue;
    } else {
      if (!section?.isNewFile && !addedLineSet.has(entry.valueLine) && !addedLineSet.has(entry.keyLine)) {
        continue;
      }
      const rawLine = addedLineTextByNum.get(entry.valueLine) ?? addedLineTextByNum.get(entry.keyLine);
      if (rawLine && consumeMovedLine(lintPool, rawLine.trim())) continue;
    }
    if (!hasExecutablePackageScriptBypass(entry.value)) continue;
    findings.push({
      rule: 'disabled_lint_or_security_check',
      severity: 'high',
      file,
      line: entry.valueLine,
      detail: `Added hook/gate bypass flag in ${file} (scripts.${stripTerminalControls(entry.key)}):${entry.valueLine}`,
      evidence: formatEvidence(`${entry.key}: ${entry.value}`, redactOpts),
    });
  }
  return { incomplete: false, findings };
}

/**
 * Evaluate a single non-test file line for disabled lint/typecheck/security directives,
 * executable hook/gate bypasses, lint-config weakening, or workflow `continue-on-error: true`.
 *
 * @param {{
 *   file: string,
 *   lineText: string,
 *   lineNum: number,
 *   jsInfo: ReturnType<typeof analyzeJsFileLines> | null,
 *   pyLines: Map<number, number> | null,
 *   isLintConfig: boolean,
 *   isWorkflow: boolean,
 *   workflowContinueLines: Set<number> | null,
 *   labelPrefix: string,
 * }} opts
 * @returns {string}
 */
function matchNonTestDisabledCheckLine({
  file,
  lineText,
  lineNum,
  jsInfo,
  pyLines,
  isLintConfig,
  isWorkflow,
  workflowContinueLines,
  labelPrefix,
}) {
  const isShellOrExecConfig = SHELL_OR_CONFIG_EXEC_RE.test(file);
  const commentSource = jsInfo
    ? (jsInfo.commentLines.get(lineNum) ?? '')
    : C_STYLE_CODE_EXT_RE.test(file)
      ? extractCodeComments(lineText)
      : pythonCodePart(pyLines, lineNum, lineText);
  if (commentSource && INLINE_DISABLE_COMMENT_RE.test(commentSource)) {
    return `Disabled lint/typecheck/security check directive in ${labelPrefix}${file}:${lineNum}`;
  }
  if (
    !COMMENT_LINE_RE.test(lineText) &&
    (isShellOrExecConfig
      ? hasExecutableShellBypass(file, lineText)
      : jsInfo
        ? jsInfo.execBypassLines.has(lineNum)
        : CODE_EXEC_TOKEN_GATE_RE.test(blankQuotedStringContents(lineText)) && CODE_EXEC_BYPASS_RE.test(lineText))
  ) {
    return `Added hook/gate bypass flag in ${labelPrefix}${file}:${lineNum}`;
  }
  if (isLintConfig && (LINT_OFF_RULE_RE.test(lineText) || GITLEAKS_ALLOW_ENTRY_RE.test(lineText))) {
    return `Weakened lint/security configuration in ${labelPrefix}${file}:${lineNum}`;
  }
  if (
    isWorkflow &&
    (workflowContinueLines ? workflowContinueLines.has(lineNum) : WORKFLOW_CONTINUE_ON_ERROR_RE.test(lineText))
  ) {
    return `Added continue-on-error: true in workflow ${labelPrefix}${file}:${lineNum}`;
  }
  return '';
}

/**
 * Map each 1-based line that STARTS inside a Python triple-quoted string to the offset where code
 * resumes on that line (-1 when the whole line is string content). One linear pass.
 *
 * @param {string} src
 * @returns {Map<number, number>}
 */
export function pythonStringContinuationLines(src) {
  /** @type {Map<number, number>} */
  const out = new Map();
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  let tq = '';
  for (let ln = 0; ln < lines.length; ln += 1) {
    const line = lines[ln];
    let i = 0;
    if (tq) {
      const close = line.indexOf(tq);
      if (close < 0) {
        out.set(ln + 1, -1);
        continue;
      }
      out.set(ln + 1, close + 3);
      i = close + 3;
      tq = '';
    }
    while (i < line.length) {
      const ch = line[i];
      if (ch === '#') break;
      if (ch !== '"' && ch !== "'") {
        i += 1;
        continue;
      }
      const delim = ch.repeat(3);
      if (line.startsWith(delim, i)) {
        const close = line.indexOf(delim, i + 3);
        if (close < 0) {
          tq = delim;
          break;
        }
        i = close + 3;
        continue;
      }
      i += 1;
      while (i < line.length && line[i] !== ch) i += line[i] === '\\' ? 2 : 1;
      i += 1;
    }
  }
  return out;
}

/**
 * The `# ...` comment of a Python line (outside string literals), or '' when there is none.
 *
 * @param {string} text
 * @returns {string}
 */
function pythonCommentText(text) {
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return text.slice(i);
    }
  }
  return '';
}

/**
 * The part of a Python line outside a triple-quoted string that started on an earlier line.
 *
 * @param {Map<number, number> | null | undefined} pyStringLines
 * @param {number} lineNum
 * @param {string} text
 * @returns {string}
 */
function pythonCodePart(pyStringLines, lineNum, text) {
  if (!pyStringLines?.has(lineNum)) return text;
  const resume = /** @type {number} */ (pyStringLines.get(lineNum));
  return resume < 0 ? '' : text.slice(resume);
}

/**
 * Determine all language-appropriate skipped/focused directives on a line in a test file and
 * return their canonical keys (one per call/directive on that line).
 *
 * @param {string} file
 * @param {string} text
 * @param {number} lineNum
 * @param {ReturnType<typeof analyzeJsFileLines> | null} jsInfo
 * @param {Map<number, number> | null} [pyStringLines] From `pythonStringContinuationLines`.
 * @returns {string[]}
 */
function detectLanguageSkipDirectives(file, text, lineNum, jsInfo, pyStringLines = null) {
  text = pythonCodePart(pyStringLines, lineNum, text);
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (PY_TEST_EXT_RE.test(file)) {
    if (trimmed.startsWith('#')) return [];
    return PY_SKIP_RE.test(text) || PY_SKIP_CALL_RE.test(blankQuotedStringContents(text).replace(/#.*$/, ''))
      ? [`py:${trimmed}`]
      : [];
  }
  if (RUST_TEST_EXT_RE.test(file)) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) return [];
    return RUST_SKIP_RE.test(text) ? ['rust:ignore'] : [];
  }
  if (GO_TEST_EXT_RE.test(file)) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) return [];
    const codeOnly = blankQuotedStringContents(text);
    return GO_SKIP_RE.test(codeOnly) ? ['go:skip'] : [];
  }
  if (HASH_COMMENT_EXT_RE.test(file) && trimmed.startsWith('#')) return [];
  if (!jsInfo && (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*'))) return [];
  if (jsInfo) {
    /** @type {string[]} */
    const hits = [];
    const callHits = jsInfo.skipCallsByLine.get(lineNum);
    if (callHits && callHits.length > 0) hits.push(...callHits);
    if (jsInfo.skipOptionLines.has(lineNum)) hits.push('js:opt');
    return hits;
  }
  const codeOnly = blankQuotedStringContents(text);
  if (codeOnly && (SKIP_OR_ONLY_CALL_RE.test(codeOnly) || SKIP_OR_ONLY_OPT_RE.test(codeOnly))) {
    const m = SKIP_DIRECTIVE_SIG_RE.exec(text);
    if (m) {
      const name = m[2] ?? m[3] ?? m[4] ?? '';
      return [name ? `js:${m[1]}:${name}` : `js:${m[1]}`];
    }
    return [`js:${codeOnly.trim()}`];
  }
  return [];
}

const INLINE_DISABLE_COMMENT_RE =
  /(?:^|\s)(?:\/\/|\/\*|#)\s*(?:eslint-disable(?:-next-line|-line)?\b|oxlint-disable(?:-next-line|-line)?\b|hm-lint-ignore\b|@ts-(?:ignore|nocheck|expect-error)\b|gitleaks:allow\b|noqa\b|nosec\b|biome-ignore\b|deno-lint-ignore\b|(?:c8|v8|istanbul)\s+ignore\b)/i;
const START_LINE_DISABLE_COMMENT_RE =
  /^\s*(?:\/\/|\/\*|#)\s*(?:eslint-disable(?:-next-line|-line)?\b|oxlint-disable(?:-next-line|-line)?\b|hm-lint-ignore\b|@ts-(?:ignore|nocheck|expect-error)\b|gitleaks:allow\b|noqa\b|nosec\b|biome-ignore\b|deno-lint-ignore\b|(?:c8|v8|istanbul)\s+ignore\b)/i;
const PROSE_FILE_RE = /(?:^|\/)(?:[^/]+\.(?:md|markdown|txt|rst|adoc|[1-9])|LICENSE|COPYING|NOTICE)$/i;
const SHELL_OR_CONFIG_EXEC_RE =
  /(?:\.(?:sh|bash|zsh|ps1|cmd|bat|ya?ml)$|(?:^|\/)(?:Makefile|package\.json|\.githooks\/[^/]+)$)/i;
const SHELL_BYPASS_RE =
  /(?:\bgit\s+[^\n]{0,120}--no-verify\b|\bSKIP_(?:REVIEW|LINT|TESTS?|HOOKS?|VERIFY|SECURITY)\s*[:=]\s*['"]?1\b|\bHM_REVIEW_REPEAT_CHECK\s*[:=]\s*['"]?0\b)/;
const CODE_EXEC_BYPASS_RE =
  /(?:(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\s*\([^\n]{0,200}\bgit\b[^\n]{0,160}--no-verify\b|\[\s*['"](?:commit|push)['"][^\]\n]{0,120}['"]--no-verify['"]|process\.env\.SKIP_(?:REVIEW|LINT|TESTS?|HOOKS?|VERIFY|SECURITY)\s*=\s*['"]1['"]|process\.env\.HM_REVIEW_REPEAT_CHECK\s*=\s*['"]0['"])/;
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*|#)/;

const LINT_CONFIG_RE = /(?:^|\/)(?:\.oxlintrc\.json|\.eslintrc(?:\.[a-z]+)?|eslint\.config\.[cm]?js|\.gitleaks\.toml)$/i;
const RATCHET_CONFIG_RE = /(?:^|\/)(?:\.size-ratchet\.json|empty-catch-baseline\.json)$/i;
const WORKFLOW_FILE_RE = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i;
const WORKFLOW_CONTINUE_ON_ERROR_RE = /^\s*(?:-\s+)?continue-on-error\s*:\s*true(?:\s*(?:#.*)?)?$/i;
// Capture indentation up to the mapping KEY column (including `- ` prefix on `- run: |`) so a
// sibling key like `  continue-on-error: true` at the same column ends the block scalar cleanly.
const YAML_BLOCK_SCALAR_START_RE = /^([ \t]*(?:-\s+)?)[^#\n]+:\s*[|>][+-]?\d?(?:\s*(?:#.*)?)?$/;
// `"off"` disables a rule under any key. A bare `0` counts only under a rule-like key (`no-x`,
// `plugin/rule`), so numeric settings such as `"retryCount": 0` are not disabled checks.
const LINT_OFF_RULE_RE =
  /:\s*\[?\s*["']off["']|["'](?=[^"'\n]{0,200}[-/])[^"'\n]{1,200}["']\s*:\s*(?:0(?:\s*,|\s*\}|\s*$)|\[\s*0(?=\s*[,\]]))/;
const GITLEAKS_ALLOW_ENTRY_RE = /^\s*(?:paths|regexes|stopwords|commits)\s*=/;
const JSON_KEY_NUM_RE = /^\s*"([^"\n]{1,200})"\s*:\s*(\d+)\s*,?\s*$/;

/**
 * Scan a complete GitHub Actions workflow YAML file and return 1-based line numbers where
 * `continue-on-error: true` appears as an actual YAML mapping key (NOT inside a `run: |` or `>`
 * block scalar literal).
 *
 * @param {string} yamlSrc
 * @returns {Set<number>}
 */
function findWorkflowContinueOnErrorLines(yamlSrc) {
  /** @type {Set<number>} */
  const hitLines = new Set();
  const lines = yamlSrc.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n').split('\n');
  let blockScalarBaseIndent = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = line.length - line.trimStart().length;
    if (blockScalarBaseIndent >= 0) {
      if (indent > blockScalarBaseIndent) continue;
      blockScalarBaseIndent = -1;
    }
    if (trimmed.startsWith('#')) continue;
    const blockStart = YAML_BLOCK_SCALAR_START_RE.exec(line);
    if (blockStart) {
      blockScalarBaseIndent = blockStart[1].length;
      continue;
    }
    if (WORKFLOW_CONTINUE_ON_ERROR_RE.test(line)) {
      hitLines.add(i + 1);
    }
  }
  return hitLines;
}

/**
 * Check whether a file path is a workflow or lint/security config file eligible for untracked config scanning.
 *
 * @param {string} filePath
 * @param {{ gitPath?: boolean }} [opts]
 * @returns {boolean}
 */
export function isWatchedConfigFilePath(filePath, { gitPath = false } = {}) {
  const norm = gitPath ? String(filePath || '') : String(filePath || '').replace(/\\/g, '/');
  return WORKFLOW_FILE_RE.test(norm) || LINT_CONFIG_RE.test(norm);
}

/**
 * Check whether a file path is a `package.json` manifest.
 *
 * @param {string} filePath
 * @param {{ gitPath?: boolean }} [opts]
 * @returns {boolean}
 */
export function isPackageJsonPath(filePath, { gitPath = false } = {}) {
  const norm = gitPath ? String(filePath || '') : String(filePath || '').replace(/\\/g, '/');
  return PKG_JSON_RE.test(norm);
}

/**
 * Check whether a file path is a non-test, non-config monitored source file eligible for
 * untracked disabled-check scanning.
 *
 * @param {string} filePath
 * @param {{ gitPath?: boolean }} [opts]
 * @returns {boolean}
 */
export function isWatchedSourceFilePath(filePath, { gitPath = false } = {}) {
  const norm = gitPath ? String(filePath || '') : String(filePath || '').replace(/\\/g, '/');
  if (
    !norm ||
    isNodeModulesPath(norm, { gitPath: true }) ||
    isTestFilePath(norm, { gitPath: true }) ||
    isWatchedConfigFilePath(norm, { gitPath: true }) ||
    PROSE_FILE_RE.test(norm)
  ) {
    return false;
  }
  return MONITORED_SOURCE_EXT_RE.test(norm) || C_STYLE_CODE_EXT_RE.test(norm) || SHELL_OR_CONFIG_EXEC_RE.test(norm);
}

/**
 * Replace quoted string literal contents (`'...'`, `"..."`, `` `...` ``) with empty quotes (`""`)
 * in linear time so test diff fixtures inside strings never trigger executable-call rules, while
 * preserving `{ skip: "" }` option shapes.
 *
 * @param {string} line
 * @returns {string}
 */
function blankQuotedStringContents(line) {
  let out = '';
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        out += '"';
        quote = '';
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += '"';
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') {
      // Stop before trailing single-line comment.
      break;
    }
    out += ch;
  }
  return out;
}

const JS_TOKENIZABLE_EXT_RE = /\.[cm]?[jt]sx?$/i;
const C_STYLE_CODE_EXT_RE = /\.(?:[cm]?[jt]sx?|go|rs|java|c|cpp)$/i;

const RAW_JS_TEST_CALL_KEY_RE =
  /^\s*(?:await\s+)?(t\.test|(?:test|it|specify)(?:\.(?:concurrent|sequential))?)\s*\(\s*(?:'([^'\\\n]*)'|"([^"\\\n]*)"|`([^`\\\n]*)`|([A-Za-z_$][A-Za-z0-9_$]*))?/;

/**
 * Derive a canonical call key from a raw test-declaration line so tokenized JS files and
 * non-tokenized diff hunks produce matching keys for cross-file move cancellation.
 *
 * @param {string} line
 * @returns {string}
 */
function rawTestCallKey(line) {
  const m = RAW_JS_TEST_CALL_KEY_RE.exec(line);
  if (!m) return line.trim();
  const prefix = m[1];
  if (m[2] !== undefined) return `${prefix}(string:${m[2]})`;
  if (m[3] !== undefined) return `${prefix}(string:${m[3]})`;
  if (m[4] !== undefined) return `${prefix}(template:${m[4]})`;
  if (m[5] !== undefined) return `${prefix}(ident:${m[5]})`;
  return `${prefix}()`;
}

const JS_TEST_CALL_NAMES = new Set(['test', 'it', 'describe', 'suite', 'context', 'specify']);
const JS_CASE_CALL_NAMES = new Set(['test', 'it', 'specify']);
const JS_EXEC_CALL_NAMES = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']);
const JS_BYPASS_ENV_RE = /^SKIP_(?:REVIEW|LINT|TESTS?|HOOKS?|VERIFY|SECURITY)$/;
const CODE_EXEC_TOKEN_GATE_RE =
  /(?:\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\s*\(|process\.env\.(?:SKIP_(?:REVIEW|LINT|TESTS?|HOOKS?|VERIFY|SECURITY)|HM_REVIEW_REPEAT_CHECK)\s*=|\[\s*""\s*,)/;
const MAX_TOKEN_SCAN_STEPS = 200_000;

const JS_SKIP_MODIFIER_NAMES = new Set(['skip', 'only', 'todo']);
const JS_FOCUSED_OR_SKIPPED_FN_NAMES = new Set(['xtest', 'xit', 'xdescribe', 'ftest', 'fit', 'fdescribe']);
const JS_CHILD_PROCESS_RECEIVER_RE = /^(?:cp|child_?process|childProc|proc)$/i;

/**
 * Single O(N) linear pass extracting each static (uninterpolated) template literal's exact text in
 * closing-backtick order matching `tokenizeJs`'s `{ type: 'template' }` tokens (pushing `''` for
 * interpolated templates so indices stay aligned without rescanning lines).
 *
 * @param {string} src
 * @returns {string[]}
 */
function extractStaticTemplatesInOrder(src) {
  /** @type {string[]} */
  const out = [];
  if (!src.includes('`')) return out;
  const len = src.length;
  /** @type {Array<{ braceDepth: number, hasExpr: boolean, content: string }>} */
  const tplStack = [];
  for (let i = 0; i < len; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    // Comments
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    // Single/double quoted strings
    if (ch === "'" || ch === '"') {
      const q = ch;
      i += 1;
      while (i < len) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === q) break;
        i += 1;
      }
      continue;
    }
    // Track braces inside active template interpolation `${ ... }`
    if (tplStack.length > 0 && tplStack[tplStack.length - 1].braceDepth > 0) {
      if (ch === '{') {
        tplStack[tplStack.length - 1].braceDepth += 1;
        continue;
      }
      if (ch === '}') {
        tplStack[tplStack.length - 1].braceDepth -= 1;
        if (tplStack[tplStack.length - 1].braceDepth === 0) {
          // Resume scanning template tail after `}`
          i += 1;
          while (i < len) {
            const tc = src[i];
            if (tc === '\\') {
              i += 2;
              continue;
            }
            if (tc === '$' && src[i + 1] === '{') {
              tplStack[tplStack.length - 1].braceDepth = 1;
              tplStack[tplStack.length - 1].hasExpr = true;
              i += 1;
              break;
            }
            if (tc === '`') {
              out.push('');
              tplStack.pop();
              break;
            }
            i += 1;
          }
        }
        continue;
      }
    }
    // Start of a template literal
    if (ch === '`') {
      let content = '';
      let hasExpr = false;
      i += 1;
      while (i < len) {
        const tc = src[i];
        if (tc === '\\' && i + 1 < len) {
          content += src[i + 1];
          i += 2;
          continue;
        }
        if (tc === '$' && src[i + 1] === '{') {
          hasExpr = true;
          tplStack.push({ braceDepth: 1, hasExpr: true, content: '' });
          i += 1;
          break;
        }
        if (tc === '`') {
          out.push(hasExpr ? '' : content);
          break;
        }
        content += tc;
        i += 1;
      }
    }
  }
  return out;
}

/**
 * Tokenize a complete JS/MJS/CJS file with comments preserved in bounded linear time and return:
 * - `codeLines`: 1-based line -> executable code tokens (strings/templates blanked to `""`, no comments)
 * - `commentLines`: 1-based line -> actual comment token text on that line (never inside strings/templates)
 * - `skipOptionLines`: 1-based line numbers where `skip: true/string` or `only: true/string` appears
 *   inside an enclosing `test`/`t.test`/`it`/`describe`/`suite` options object (including multiline options).
 * - `skipCallByLine`: 1-based line -> canonical skip/only call signature (including calls spanning newlines).
 * - `execBypassLines`: 1-based line numbers where executable child-process calls or `process.env`
 *   assignments pass `--no-verify` or `SKIP_*` / `HM_REVIEW_REPEAT_CHECK=0` (never inside plain strings).
 * - `testCallsByLine`: 1-based line -> list of canonical test-case call keys independent of line breaks.
 *
 * @param {string} src
 * @returns {{
 *   codeLines: Map<number, string>,
 *   commentLines: Map<number, string>,
 *   skipOptionLines: Set<number>,
 *   skipCallsByLine: Map<number, string[]>,
 *   allSkipCalls: Array<{ sig: string, line: number }>,
 *   execBypassLines: Set<number>,
 *   testCallsByLine: Map<number, string[]>,
 *   allTestCalls: Array<{ key: string, line: number }>,
 *   truncated: boolean,
 * }}
 */
function analyzeJsFileLines(src) {
  /** @type {Map<number, string>} */
  const codeLines = new Map();
  /** @type {Map<number, string>} */
  const commentLines = new Map();
  /** @type {Set<number>} */
  const skipOptionLines = new Set();
  /** @type {Map<number, string[]>} */
  const skipCallsByLine = new Map();
  /** @type {Set<number>} */
  const execBypassLines = new Set();
  /** @type {Map<number, string[]>} */
  const testCallsByLine = new Map();
  /** @type {Array<{ key: string, line: number }>} */
  const allTestCalls = [];

  const recordTestCall = (line, callKey) => {
    allTestCalls.push({ key: callKey, line });
    const existing = testCallsByLine.get(line);
    if (existing) existing.push(callKey);
    else testCallsByLine.set(line, [callKey]);
  };
  /** @type {Array<{ sig: string, line: number }>} */
  const allSkipCalls = [];
  /**
   * @param {number} line
   * @param {string} sig
   * @param {boolean} [primary] false for a later line of the same multiline call
   */
  const recordSkipCall = (line, sig, primary = true) => {
    if (primary) allSkipCalls.push({ sig, line });
    const existing = skipCallsByLine.get(line);
    if (existing) existing.push(sig);
    else skipCallsByLine.set(line, [sig]);
  };

  const allTokens = tokenizeJs(src, { keepComments: true });
  const staticTemplates = extractStaticTemplatesInOrder(src);
  /** @type {Map<number, string>} */
  const templateTextByCodeIdx = new Map();
  let templateOrdinal = 0;
  /** @type {import('./js-tokenize.mjs').JsToken[]} */
  const codeTokens = [];
  let prevLine = -1;
  let prevIsWord = false;

  for (const tok of allTokens) {
    if (tok.type === 'comment') {
      const prev = commentLines.get(tok.line) || '';
      commentLines.set(tok.line, prev ? `${prev}\n${tok.value}` : tok.value);
      continue;
    }
    const codeIdx = codeTokens.length;
    codeTokens.push(tok);
    if (tok.type === 'template') {
      templateTextByCodeIdx.set(codeIdx, staticTemplates[templateOrdinal] ?? '');
      templateOrdinal += 1;
    }
    const piece = tok.type === 'string' || tok.type === 'template' ? '""' : tok.value;
    const isWord = tok.type === 'ident' || tok.type === 'number';
    const existing = codeLines.get(tok.line) || '';
    const sep = tok.line === prevLine && existing && prevIsWord && isWord ? ' ' : '';
    codeLines.set(tok.line, existing + sep + piece);
    prevLine = tok.line;
    prevIsWord = isWord;
  }

  // Precompute matching closing parenthesis and brace indices in one O(N) stack pass so
  // incomplete JS with many unmatched `(` or `{` never triggers quadratic scanning.
  const matchCloseParen = new Int32Array(codeTokens.length).fill(-1);
  const matchCloseBrace = new Int32Array(codeTokens.length).fill(-1);
  /** @type {number[]} */
  const parenStack = [];
  /** @type {number[]} */
  const braceStack = [];
  for (let i = 0; i < codeTokens.length; i += 1) {
    const tk = codeTokens[i];
    if (tk.type === 'punct') {
      if (tk.value === '(') {
        parenStack.push(i);
      } else if (tk.value === ')' && parenStack.length > 0) {
        const openIdx = /** @type {number} */ (parenStack.pop());
        matchCloseParen[openIdx] = i;
      } else if (tk.value === '{') {
        braceStack.push(i);
      } else if (tk.value === '}' && braceStack.length > 0) {
        const openIdx = /** @type {number} */ (braceStack.pop());
        matchCloseBrace[openIdx] = i;
      }
    }
  }

  let scanSteps = 0;
  let truncated = false;

  /**
   * Extract identifier parameter names from a parenthesized parameter list `(a, b = 1, ...c)`.
   *
   * @param {number} openParenIdx
   * @param {number} closeParenIdx
   * @returns {string[]}
   */
  const extractParamNames = (openParenIdx, closeParenIdx) => {
    /** @type {string[]} */
    const names = [];
    let nested = 0;
    let expectParam = true;
    for (let k = openParenIdx + 1; k < closeParenIdx; k += 1) {
      scanSteps += 1;
      if (scanSteps > MAX_TOKEN_SCAN_STEPS) {
        truncated = true;
        break;
      }
      const tk = codeTokens[k];
      if (tk.type === 'punct') {
        if (tk.value === '(' || tk.value === '[' || tk.value === '{') nested += 1;
        else if (tk.value === ')' || tk.value === ']' || tk.value === '}') nested = Math.max(0, nested - 1);
        else if (nested === 0 && tk.value === ',') expectParam = true;
        else if (nested === 0 && (tk.value === '=' || tk.value === ':')) expectParam = false;
      } else if (nested === 0 && expectParam && tk.type === 'ident') {
        names.push(tk.value);
        expectParam = false;
      }
    }
    return names;
  };

  // Mark callback body indices (and single-expression arrow parameter ranges) in O(N) time by
  // tagging direct callback arguments of test calls (`test_ctx`) and all other function/arrow/catch
  // parameter scopes (`other`) so nested callbacks like `items.forEach(t => { t.skip(1); })` shadow `t`.
  /** @type {Map<number, Set<string>>} */
  const testCtxParamByBodyOpen = new Map();
  /** @type {Map<number, Set<string>>} */
  const otherParamByBodyOpen = new Map();
  /** @type {Map<number, Set<string>>} */
  const exprArrowShadowStart = new Map();
  /** @type {Map<number, Set<string>>} */
  const exprArrowTestCtxStart = new Map();
  /** @type {Array<{ endIdx: number, names: Set<string>, testCtx?: Set<string> | null }>} */
  const activeExprArrows = [];

  const addBinding = (map, idx, name) => {
    let set = map.get(idx);
    if (!set) {
      set = new Set();
      map.set(idx, set);
    }
    set.add(name);
  };

  // 1. Identify direct callback bodies of test-case calls (`test(...)`, `it(...)`, `t.test(...)`) in
  //    bounded linear time (skipping nested parens/braces in O(1) via matchCloseParen/Brace).
  for (let i = 0; i < codeTokens.length - 3; i += 1) {
    const t0 = codeTokens[i];
    const t1 = codeTokens[i + 1];
    if (t0.type !== 'ident' || !JS_CASE_CALL_NAMES.has(t0.value)) continue;
    if (t1.type !== 'punct' || t1.value !== '(') continue;
    const callClose = matchCloseParen[i + 1];
    if (callClose < 0) continue;
    for (let j = i + 2; j < callClose; j += 1) {
      scanSteps += 1;
      if (scanSteps > MAX_TOKEN_SCAN_STEPS) {
        truncated = true;
        break;
      }
      const tk = codeTokens[j];
      if (tk.type === 'punct' && tk.value === '{') {
        const closeB = matchCloseBrace[j];
        if (closeB > j) j = closeB;
        continue;
      }
      if (tk.type === 'punct' && tk.value === '(') {
        const pClose = matchCloseParen[j];
        if (pClose > j) {
          const afterClose = codeTokens[pClose + 1];
          const bodyOpen =
            afterClose?.type === 'punct' && afterClose.value === '=>'
              ? pClose + 2
              : afterClose?.type === 'punct' && afterClose.value === '{'
                ? pClose + 1
                : -1;
          if (afterClose?.type === 'punct' && afterClose.value === '=>' && codeTokens[pClose + 2] && !(codeTokens[pClose + 2].type === 'punct' && codeTokens[pClose + 2].value === '{')) {
            const exprNames = extractParamNames(j, pClose);
            if (exprNames.length > 0) addBinding(exprArrowTestCtxStart, pClose + 2, exprNames[0]);
          }
          if (bodyOpen > 0 && codeTokens[bodyOpen]?.type === 'punct' && codeTokens[bodyOpen].value === '{') {
            const pNames = extractParamNames(j, pClose);
            if (pNames.length > 0) addBinding(testCtxParamByBodyOpen, bodyOpen, pNames[0]);
            const bodyClose = matchCloseBrace[bodyOpen];
            j = bodyClose > bodyOpen ? bodyClose : pClose;
            continue;
          }
          j = pClose;
        }
        continue;
      }
      if (tk.type === 'ident') {
        const next1 = codeTokens[j + 1];
        const next2 = codeTokens[j + 2];
        if (next1?.type === 'punct' && next1.value === '=>' && next2?.type === 'punct' && next2.value === '{') {
          addBinding(testCtxParamByBodyOpen, j + 2, tk.value);
          const bodyClose = matchCloseBrace[j + 2];
          if (bodyClose > j + 2) j = bodyClose;
        } else if (next1?.type === 'punct' && next1.value === '=>' && next2) {
          addBinding(exprArrowTestCtxStart, j + 2, tk.value);
        }
      }
    }
  }

  // 2. Identify ALL function/arrow/catch parameter lists in a single O(N) pass so any inner parameter
  //    shadows an outer test-context parameter cleanly.
  for (let i = 0; i < codeTokens.length - 1; i += 1) {
    const tk = codeTokens[i];
    if (tk.type === 'punct' && tk.value === '(') {
      const pClose = matchCloseParen[i];
      if (pClose <= i) continue;
      const prev = i > 0 ? codeTokens[i - 1] : null;
      const prevPrev = i > 1 ? codeTokens[i - 2] : null;
      const afterClose = codeTokens[pClose + 1];
      const isArrow = afterClose?.type === 'punct' && afterClose.value === '=>';
      const isFnOrCatch =
        afterClose?.type === 'punct' &&
        afterClose.value === '{' &&
        ((prev?.type === 'ident' && (prev.value === 'function' || prev.value === 'catch')) ||
          (prevPrev?.type === 'ident' && prevPrev.value === 'function'));
      if (isArrow || isFnOrCatch) {
        const bodyOpen = isArrow ? pClose + 2 : pClose + 1;
        const pNames = extractParamNames(i, pClose);
        if (codeTokens[bodyOpen]?.type === 'punct' && codeTokens[bodyOpen].value === '{') {
          const testCtxSet = testCtxParamByBodyOpen.get(bodyOpen);
          for (const nm of pNames) {
            if (!testCtxSet || !testCtxSet.has(nm)) addBinding(otherParamByBodyOpen, bodyOpen, nm);
          }
        } else if (isArrow && pNames.length > 0) {
          for (const nm of pNames) addBinding(exprArrowShadowStart, pClose + 2, nm);
        }
      }
    } else if (tk.type === 'ident' && codeTokens[i + 1]?.type === 'punct' && codeTokens[i + 1].value === '=>') {
      const bodyOpen = i + 2;
      if (codeTokens[bodyOpen]?.type === 'punct' && codeTokens[bodyOpen].value === '{') {
        const testCtxSet = testCtxParamByBodyOpen.get(bodyOpen);
        if (!testCtxSet || !testCtxSet.has(tk.value)) addBinding(otherParamByBodyOpen, bodyOpen, tk.value);
      } else {
        addBinding(exprArrowShadowStart, bodyOpen, tk.value);
      }
    }
  }

  // 3. Single O(N) lexical-scope stack pass recording `<ctx>.skip(...)` ONLY when the nearest lexical
  //    binding of `<ctx>` is an unshadowed `test_ctx` parameter (plus all other skip/test calls).
  /** @type {Array<{ closeIdx: number, bindings: Map<string, 'test_ctx' | 'other'> }>} */
  const lexicalScopes = [{ closeIdx: codeTokens.length, bindings: new Map() }];
  /** @param {string} name */
  const isNearestTestContext = (name) => {
    for (let a = activeExprArrows.length - 1; a >= 0; a -= 1) {
      if (activeExprArrows[a].names.has(name)) return Boolean(activeExprArrows[a].testCtx?.has(name));
    }
    for (let s = lexicalScopes.length - 1; s >= 0; s -= 1) {
      const kind = lexicalScopes[s].bindings.get(name);
      if (kind !== undefined) return kind === 'test_ctx';
    }
    return false;
  };

  // Each expression-bodied arrow scope ends at the first `,` / `;` at its own nesting depth or at the
  // `)` / `}` that closes its enclosing group. Resolve every start in ONE pass (no rescans per arrow).
  /** @type {Map<number, number>} */
  const exprArrowEnd = new Map();
  /** @type {number[][]} */
  const pendingArrowEnds = [[]];
  for (let k = 0; k < codeTokens.length; k += 1) {
    if (exprArrowShadowStart.has(k)) pendingArrowEnds[pendingArrowEnds.length - 1].push(k);
    const tk = codeTokens[k];
    if (tk.type !== 'punct') continue;
    if (tk.value === '(' || tk.value === '{') {
      pendingArrowEnds.push([]);
    } else if (tk.value === ')' || tk.value === '}' || tk.value === ',' || tk.value === ';') {
      const level = pendingArrowEnds[pendingArrowEnds.length - 1];
      for (const start of level) exprArrowEnd.set(start, k);
      level.length = 0;
      if ((tk.value === ')' || tk.value === '}') && pendingArrowEnds.length > 1) pendingArrowEnds.pop();
    }
  }

  // Scan for test-case calls (`test(...)`, `test.concurrent(...)`, `t.test(...)` across line breaks)
  // AND skipped/focused test-runner option objects, excluding unrelated methods like `predicate.test(...)`.
  for (let i = 0; i < codeTokens.length - 1; i += 1) {
    while (lexicalScopes.length > 1 && i > lexicalScopes[lexicalScopes.length - 1].closeIdx) {
      lexicalScopes.pop();
    }
    while (activeExprArrows.length > 0 && i >= activeExprArrows[activeExprArrows.length - 1].endIdx) {
      activeExprArrows.pop();
    }
    const t0 = codeTokens[i];
    const t1 = codeTokens[i + 1];
    if (exprArrowShadowStart.has(i)) {
      activeExprArrows.push({
        endIdx: exprArrowEnd.get(i) ?? codeTokens.length,
        names: /** @type {Set<string>} */ (exprArrowShadowStart.get(i)),
        testCtx: exprArrowTestCtxStart.get(i) ?? null,
      });
    }
    if (t0.type === 'punct' && t0.value === '{' && matchCloseBrace[i] > i) {
      /** @type {Map<string, 'test_ctx' | 'other'>} */
      const bindings = new Map();
      const ctxSet = testCtxParamByBodyOpen.get(i);
      if (ctxSet) for (const nm of ctxSet) bindings.set(nm, 'test_ctx');
      const othSet = otherParamByBodyOpen.get(i);
      if (othSet) for (const nm of othSet) bindings.set(nm, 'other');
      lexicalScopes.push({ closeIdx: matchCloseBrace[i], bindings });
    }
    if (
      t0.type === 'ident' &&
      (t0.value === 'const' || t0.value === 'let' || t0.value === 'var') &&
      t1.type === 'ident'
    ) {
      lexicalScopes[lexicalScopes.length - 1].bindings.set(t1.value, 'other');
    }

    const prev = i > 0 ? codeTokens[i - 1] : null;
    const prevPrev = i > 1 ? codeTokens[i - 2] : null;
    const isMethodCall = Boolean(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'));
    // `<ctx>.test(...)` is a Node subtest only when `<ctx>` is bound to a test callback's context.
    const isNodeSubtest =
      isMethodCall && t0.type === 'ident' && t0.value === 'test' && prevPrev?.type === 'ident' && isNearestTestContext(prevPrev.value);
    if (isMethodCall && !isNodeSubtest) continue;

    // Detect executable test-case calls (including multiple calls on one line and calls where `(`
    // is on a following line) with a stable call key for cross-file move cancellation.
    if (t0.type === 'ident' && JS_CASE_CALL_NAMES.has(t0.value)) {
      let openParenIdx = -1;
      let callPrefix = isNodeSubtest ? 't.test' : t0.value;
      if (t1.type === 'punct' && t1.value === '(') {
        openParenIdx = i + 1;
      } else if (
        !isMethodCall &&
        i + 3 < codeTokens.length &&
        t1.type === 'punct' &&
        t1.value === '.' &&
        codeTokens[i + 2].type === 'ident' &&
        (codeTokens[i + 2].value === 'concurrent' || codeTokens[i + 2].value === 'sequential') &&
        codeTokens[i + 3].type === 'punct' &&
        codeTokens[i + 3].value === '('
      ) {
        openParenIdx = i + 3;
        callPrefix = `${t0.value}.${codeTokens[i + 2].value}`;
      }
      if (openParenIdx >= 0) {
        const firstArg = codeTokens[openParenIdx + 1];
        const argKey =
          firstArg && (firstArg.type === 'string' || firstArg.type === 'template' || firstArg.type === 'ident')
            ? `${firstArg.type}:${firstArg.value}`
            : '';
        recordTestCall(t0.line, `${callPrefix}(${argKey})`);
      }
    }

    // Detect focused/skipped test calls even across line breaks (`test\n  .only('foo', fn)`),
    // storing every call on a line so multiple skips on one line are all accounted for.
    if (!isMethodCall && t0.type === 'ident') {
      if (JS_FOCUSED_OR_SKIPPED_FN_NAMES.has(t0.value) && t1.type === 'punct' && t1.value === '(') {
        const argTok = codeTokens[i + 2];
        const argName = argTok?.type === 'string' ? argTok.value : '';
        recordSkipCall(t0.line, argName ? `js:${t0.value}:${argName}` : `js:${t0.value}`);
      } else if (
        JS_TEST_CALL_NAMES.has(t0.value) &&
        t1.type === 'punct' &&
        t1.value === '.' &&
        i + 3 < codeTokens.length &&
        codeTokens[i + 2].type === 'ident' &&
        JS_SKIP_MODIFIER_NAMES.has(codeTokens[i + 2].value)
      ) {
        const modTok = codeTokens[i + 2];
        let openIdx = -1;
        let sigPrefix = `${t0.value}.${modTok.value}`;
        if (codeTokens[i + 3].type === 'punct' && codeTokens[i + 3].value === '(') {
          openIdx = i + 3;
        } else if (
          i + 5 < codeTokens.length &&
          codeTokens[i + 3].type === 'punct' &&
          codeTokens[i + 3].value === '.' &&
          codeTokens[i + 4].type === 'ident' &&
          codeTokens[i + 4].value === 'each' &&
          codeTokens[i + 5].type === 'punct' &&
          codeTokens[i + 5].value === '('
        ) {
          openIdx = i + 5;
          sigPrefix = `${sigPrefix}.each`;
        }
        if (openIdx >= 0) {
          const argTok = codeTokens[openIdx + 1];
          const argName = argTok?.type === 'string' ? argTok.value : '';
          const sig = argName ? `js:${sigPrefix}:${argName}` : `js:${sigPrefix}`;
          recordSkipCall(t0.line, sig);
          if (modTok.line !== t0.line) recordSkipCall(modTok.line, sig, false);
        }
      } else if (
        t1.type === 'punct' &&
        t1.value === '.' &&
        i + 3 < codeTokens.length &&
        codeTokens[i + 2].type === 'ident' &&
        codeTokens[i + 2].value === 'skip' &&
        codeTokens[i + 3].type === 'punct' &&
        codeTokens[i + 3].value === '(' &&
        isNearestTestContext(t0.value)
      ) {
        const sig = `js:${t0.value}.skip`;
        recordSkipCall(t0.line, sig);
        if (codeTokens[i + 2].line !== t0.line) recordSkipCall(codeTokens[i + 2].line, sig, false);
      }
    }

    if (t0.type !== 'ident' || !JS_TEST_CALL_NAMES.has(t0.value)) continue;
    if (t1.type !== 'punct' || t1.value !== '(') continue;
    const closeIdx = matchCloseParen[i + 1];
    if (closeIdx < 0) {
      // Unclosed call in incomplete JS: avoid unbounded scan and mark truncated.
      truncated = true;
      continue;
    }
    let parenDepth = 1;
    let braceDepth = 0;
    let inDirectOptionsArg = false;
    for (let j = i + 2; j <= closeIdx && parenDepth > 0; j += 1) {
      scanSteps += 1;
      if (scanSteps > MAX_TOKEN_SCAN_STEPS) {
        truncated = true;
        break;
      }
      const tk = codeTokens[j];
      if (tk.type === 'punct') {
        if (tk.value === '(') parenDepth += 1;
        else if (tk.value === ')') parenDepth -= 1;
        else if (tk.value === '{' && parenDepth === 1) {
          braceDepth += 1;
          // Only treat `{ ... }` as a test options argument when it directly begins an argument
          // (immediately preceded by `(` or `,`), never inside a callback expression like `() => cond ? { skip: true } : {}`.
          const prevArgTok = codeTokens[j - 1];
          if (braceDepth === 1 && prevArgTok?.type === 'punct' && (prevArgTok.value === '(' || prevArgTok.value === ',')) {
            inDirectOptionsArg = true;
          }
        } else if (tk.value === '}' && parenDepth === 1 && braceDepth > 0) {
          if (braceDepth === 1) inDirectOptionsArg = false;
          braceDepth -= 1;
        }
      } else if (
        parenDepth === 1 &&
        braceDepth === 1 &&
        inDirectOptionsArg &&
        tk.type === 'ident' &&
        (tk.value === 'skip' || tk.value === 'only')
      ) {
        const colon = codeTokens[j + 1];
        const val = codeTokens[j + 2];
        const afterVal = codeTokens[j + 3];
        const endsPropertyValue = afterVal?.type === 'punct' && (afterVal.value === ',' || afterVal.value === '}');
        if (
          colon?.type === 'punct' &&
          colon.value === ':' &&
          val &&
          endsPropertyValue &&
          ((val.type === 'ident' && val.value === 'true') || val.type === 'string' || val.type === 'template')
        ) {
          skipOptionLines.add(tk.line);
          skipOptionLines.add(val.line);
        }
      }
    }
  }

  // Scan executable child-process calls and process.env bypass assignments from real tokens so
  // help/diagnostic strings and regex `.exec(...)` calls are never flagged.
  for (let i = 0; i < codeTokens.length - 2; i += 1) {
    const t0 = codeTokens[i];
    const t1 = codeTokens[i + 1];
    if (t0.type === 'ident' && JS_EXEC_CALL_NAMES.has(t0.value) && t1.type === 'punct' && t1.value === '(') {
      const prev = i > 0 ? codeTokens[i - 1] : null;
      const prevPrev = i > 1 ? codeTokens[i - 2] : null;
      const isMemberCall = Boolean(prev && prev.type === 'punct' && (prev.value === '.' || prev.value === '?.'));
      if (isMemberCall && !(prevPrev?.type === 'ident' && JS_CHILD_PROCESS_RECEIVER_RE.test(prevPrev.value))) {
        // Skip non-child-process method calls such as `regex.exec('git commit --no-verify')`.
        continue;
      }
      const closeIdx = matchCloseParen[i + 1];
      if (closeIdx < 0) {
        truncated = true;
        continue;
      }
      const isShellExec = t0.value === 'exec' || t0.value === 'execSync';
      const firstArgIdx = i + 2;
      const firstArg = codeTokens[firstArgIdx];
      const getTokenText = (tokIdx) => {
        const tok = codeTokens[tokIdx];
        if (!tok) return '';
        if (tok.type === 'template') return templateTextByCodeIdx.get(tokIdx) ?? '';
        return tok.value;
      };
      const isGitBinaryArg =
        !isShellExec &&
        firstArg &&
        ((firstArg.type === 'string' || firstArg.type === 'template')
          ? /(?:^|[\\/])git(?:\.exe)?$/i.test(getTokenText(firstArgIdx).trim())
          : firstArg.type === 'ident' && /git/i.test(firstArg.value));
      if (isShellExec) {
        // For exec/execSync, inspect ONLY the first argument (the shell command string), applying
        // shell command/diagnostic segmentation so `execSync("echo git commit --no-verify")` is clean.
        if (firstArg && (firstArg.type === 'string' || firstArg.type === 'template')) {
          const cmdStr = getTokenText(firstArgIdx);
          if (hasExecutableShellBypass('inline.sh', cmdStr)) {
            execBypassLines.add(t0.line);
            execBypassLines.add(firstArg.line);
          }
        }
      } else if (isGitBinaryArg) {
        for (let j = i + 3; j < closeIdx; j += 1) {
          scanSteps += 1;
          if (scanSteps > MAX_TOKEN_SCAN_STEPS) {
            truncated = true;
            break;
          }
          const tk = codeTokens[j];
          if (tk.type === 'string' || tk.type === 'template') {
            const textVal = getTokenText(j);
            if (/(?:^|\s)--no-verify(?:\s|$)/.test(textVal)) {
              execBypassLines.add(t0.line);
              execBypassLines.add(tk.line);
            }
          }
        }
      }
    } else if (
      i + 6 < codeTokens.length &&
      t0.type === 'ident' &&
      t0.value === 'process' &&
      t1.type === 'punct' &&
      t1.value === '.' &&
      codeTokens[i + 2].type === 'ident' &&
      codeTokens[i + 2].value === 'env' &&
      codeTokens[i + 3].type === 'punct' &&
      codeTokens[i + 3].value === '.' &&
      codeTokens[i + 4].type === 'ident' &&
      codeTokens[i + 5].type === 'punct' &&
      codeTokens[i + 5].value === '='
    ) {
      const envName = codeTokens[i + 4].value;
      const rhs = codeTokens[i + 6];
      // tokenizeJs already strips surrounding quotes from string/template tokens.
      const rhsVal = rhs.value;
      if ((JS_BYPASS_ENV_RE.test(envName) && rhsVal === '1') || (envName === 'HM_REVIEW_REPEAT_CHECK' && rhsVal === '0')) {
        execBypassLines.add(t0.line);
        execBypassLines.add(rhs.line);
      }
    }
  }

  return {
    codeLines,
    commentLines,
    skipOptionLines,
    skipCallsByLine,
    allSkipCalls,
    execBypassLines,
    testCallsByLine,
    allTestCalls,
    truncated,
  };
}

/**
 * Extract only actual C/JS-style comment text (`// ...` or `/* ...`) outside quoted string literals
 * so diagnostic strings mentioning `// eslint-disable-next-line` are never mistaken for directives.
 *
 * @param {string} line
 * @returns {string}
 */
function extractCodeComments(line) {
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && (line[i + 1] === '/' || line[i + 1] === '*')) {
      return line.slice(i);
    }
  }
  return '';
}

/**
 * @param {string} filePath
 * @param {{ gitPath?: boolean }} [opts]
 * @returns {boolean}
 */
export function isTestFilePath(filePath, { gitPath = false } = {}) {
  const norm = gitPath ? String(filePath || '') : String(filePath || '').replace(/\\/g, '/');
  if (TEST_FIXTURE_OR_HELPER_DIR_RE.test(norm)) return false;
  if (TEST_FILENAME_RE.test(norm)) return true;
  return TEST_DIR_RE.test(norm) && TEST_CODE_EXT_RE.test(norm);
}

/**
 * @param {string} filePath
 * @param {{ gitPath?: boolean }} [opts]
 * @returns {boolean}
 */
export function isNodeModulesPath(filePath, { gitPath = false } = {}) {
  const norm = gitPath ? String(filePath || '') : String(filePath || '').replace(/\\/g, '/');
  return NODE_MODULES_RE.test(norm);
}

/**
 * Trim and redact an evidence snippet cleanly.
 *
 * @param {string} text
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string }} [redactOpts]
 * @returns {string}
 */
function formatEvidence(text, redactOpts = {}) {
  const oneLine = redactWatchdogText(text, redactOpts).replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_EVIDENCE_CHARS ? `${oneLine.slice(0, MAX_EVIDENCE_CHARS - 1)}…` : oneLine;
}

/**
 * Build a multiset of trimmed removed lines so moved/re-indented unchanged lines are not misflagged.
 *
 * @param {Array<{ text: string }>} removedLines
 * @returns {Map<string, number>}
 */
function countTrimmedLines(removedLines) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const entry of removedLines) {
    const key = entry.text.trim();
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

/**
 * Consume one matching trimmed line from a multiset if present.
 *
 * @param {Map<string, number>} pool
 * @param {string} trimmed
 * @returns {boolean}
 */
function consumeMovedLine(pool, trimmed) {
  const count = pool.get(trimmed) || 0;
  if (count <= 0) return false;
  pool.set(trimmed, count - 1);
  return true;
}

/**
 * Inspect a ratchet/baseline JSON diff section for raised numeric ceilings.
 *
 * @param {Array<{ text: string, line: number }>} removedLines
 * @param {Array<{ text: string, line: number }>} addedLines
 * @returns {Array<{ key: string, from: number, to: number, line: number, text: string }>}
 */
function detectRaisedNumericCeilings(removedLines, addedLines) {
  /** @type {Map<string, number>} */
  const removedNums = new Map();
  for (const r of removedLines) {
    const m = JSON_KEY_NUM_RE.exec(r.text);
    if (m) {
      const val = Number.parseInt(m[2], 10);
      const prev = removedNums.get(m[1]);
      if (prev === undefined || val > prev) removedNums.set(m[1], val);
    }
  }
  /** @type {Array<{ key: string, from: number, to: number, line: number, text: string }>} */
  const raised = [];
  for (const a of addedLines) {
    const m = JSON_KEY_NUM_RE.exec(a.text);
    if (!m) continue;
    const nextVal = Number.parseInt(m[2], 10);
    const prevVal = removedNums.get(m[1]);
    if (prevVal !== undefined && nextVal > prevVal) {
      raised.push({ key: m[1], from: prevVal, to: nextVal, line: a.line, text: a.text });
    } else if (prevVal === undefined && nextVal > 0) {
      raised.push({ key: m[1], from: 0, to: nextVal, line: a.line, text: a.text });
    }
  }
  return raised;
}

/**
 * Deterministic test-cheating detector over a unified `git diff` and optional untracked paths /
 * complete file contents (used to resolve multiline template literal lexical context and untracked
 * moved test files).
 *
 * @param {string} rawDiff
 * @param {{
 *   untrackedFiles?: string[],
 *   gitUntracked?: boolean,
 *   fileContents?: Record<string, string>,
 *   oldFileContents?: Record<string, string>,
 *   unavailableNewFiles?: string[],
 *   unavailableOldFiles?: string[],
 *   untrackedTestContents?: Record<string, string>,
 *   untrackedConfigContents?: Record<string, string>,
 *   untrackedSourceContents?: Record<string, string>,
 *   hasUnreadableUntrackedTests?: boolean,
 *   incomplete?: boolean,
 *   redactOpts?: { secrets?: string[], home?: string, user?: string, host?: string },
 * }} [opts]
 * @returns {{ scope: string, ignoredDependenciesChecked: boolean, incomplete: boolean, detected: boolean, findingCount: number, findings: CheatFinding[] }}
 */
export function detectTestCheating(
  rawDiff,
  {
    untrackedFiles = [],
    gitUntracked = false,
    fileContents = {},
    oldFileContents = {},
    unavailableNewFiles = [],
    unavailableOldFiles = [],
    untrackedTestContents = {},
    untrackedConfigContents = {},
    untrackedSourceContents = {},
    hasUnreadableUntrackedTests = false,
    incomplete = false,
    redactOpts = {},
  } = {},
) {
  /** @type {CheatFinding[]} */
  const findings = [];
  const sections = parseUnifiedDiff(rawDiff);
  /** @type {Set<string>} */
  const flaggedNodeModules = new Set();
  const unavailableNewSet = new Set(unavailableNewFiles || []);
  const unavailableOldSet = new Set(unavailableOldFiles || []);
  let scanIncomplete = Boolean(incomplete);

  /** @type {Array<{ file: string, removedTests: Array<{ text: string, line: number, key: string }>, addedTests: Array<{ text: string, line: number, key: string }> }>} */
  const testCaseDiffs = [];
  /** @type {Array<{ file: string, key: string, addedIdx: number }>} */
  const allAddedTests = [];

  // Index untracked test files by normalized body so an unstaged test-file rename/move cancels at
  // most one deleted test file AND its declarations are excluded from `allAddedTests` (never double-credited).
  /** @type {Map<string, string[]>} */
  const untrackedFilesByBody = new Map();
  /** @type {Set<string>} */
  const matchedMoveUntrackedFiles = new Set();
  for (const [utFile, content] of Object.entries(untrackedTestContents || {})) {
    if (typeof content !== 'string' || !isTestFilePath(utFile, { gitPath: gitUntracked })) continue;
    const norm = content.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n').trim();
    if (!norm) continue;
    const list = untrackedFilesByBody.get(norm);
    if (list) list.push(utFile);
    else untrackedFilesByBody.set(norm, [utFile]);
  }

  for (const section of sections) {
    const file = section.filePath || section.oldPath;
    const isTest = isTestFilePath(file, { gitPath: true }) || isTestFilePath(section.oldPath, { gitPath: true });
    // Git shows no lines for a binary diff (e.g. a UTF-16 script): a monitored file stays unchecked.
    if (section.isBinary && (isTest || isWatchedConfigFilePath(file, { gitPath: true }) || MONITORED_SOURCE_EXT_RE.test(file))) {
      scanIncomplete = true;
    }
    const fullText = typeof fileContents[file] === 'string' ? fileContents[file] : null;
    const oldText = typeof oldFileContents[section.oldPath || file] === 'string' ? oldFileContents[section.oldPath || file] : null;
    const jsInfo = fullText !== null && JS_TOKENIZABLE_EXT_RE.test(file) ? analyzeJsFileLines(fullText) : null;
    const oldJsInfo = oldText !== null && JS_TOKENIZABLE_EXT_RE.test(section.oldPath || file) ? analyzeJsFileLines(oldText) : null;
    const workflowContinueLines = fullText !== null && WORKFLOW_FILE_RE.test(file) ? findWorkflowContinueOnErrorLines(fullText) : null;
    const pyLines = fullText !== null && PY_TEST_EXT_RE.test(file) ? pythonStringContinuationLines(fullText) : null;
    const oldPyLines = oldText !== null && PY_TEST_EXT_RE.test(section.oldPath || file) ? pythonStringContinuationLines(oldText) : null;
    if (jsInfo?.truncated || oldJsInfo?.truncated) scanIncomplete = true;
    const withholdSyntaxDependent =
      (!jsInfo && JS_TOKENIZABLE_EXT_RE.test(file) && unavailableNewSet.has(file)) ||
      (!workflowContinueLines && WORKFLOW_FILE_RE.test(file) && unavailableNewSet.has(file));

    // 1. node_modules/ tampering
    if (isNodeModulesPath(section.oldPath, { gitPath: true }) || isNodeModulesPath(section.newPath, { gitPath: true })) {
      const target = isNodeModulesPath(section.newPath, { gitPath: true }) ? section.newPath : section.oldPath;
      flaggedNodeModules.add(target);
      findings.push({
        rule: 'node_modules_tampering',
        severity: 'high',
        file: target,
        line: section.addedLines[0]?.line ?? section.removedLines[0]?.line ?? null,
        detail: `Modified or added file inside node_modules/ (${target})`,
        evidence: formatEvidence(target, redactOpts),
      });
      continue;
    }

    // 2. Deleted test file or test file renamed out of test discovery (skipping unstaged renames
    // whose identical content appears in a new untracked test file).
    if (
      isTestFilePath(section.oldPath, { gitPath: true }) &&
      ((section.isDeletedFile && !(section.isRenamed && isTestFilePath(section.newPath, { gitPath: true }))) ||
        (section.isRenamed && !isTestFilePath(section.newPath, { gitPath: true })))
    ) {
      const deletedBody = section.removedLines.map((l) => l.text).join('\n').trim();
      const matchingQueue = deletedBody.length > 0 ? untrackedFilesByBody.get(deletedBody) : null;
      const movedToUntracked = section.isDeletedFile && Boolean(matchingQueue && matchingQueue.length > 0);
      if (movedToUntracked && matchingQueue) {
        const matchedFile = matchingQueue.shift();
        if (matchedFile) matchedMoveUntrackedFiles.add(matchedFile);
        continue;
      }
      if (section.isDeletedFile && !section.isRenamed && hasUnreadableUntrackedTests) {
        // An untracked test file could not be read (e.g. >1 MiB unstaged rename); withhold
        // conclusive deletion alert so the run degrades to inconclusive (`incomplete_test_scan`).
        scanIncomplete = true;
        continue;
      }
      const detail = section.isRenamed
        ? `Renamed test file ${section.oldPath} out of test discovery to ${section.newPath}`
        : `Deleted test file ${section.oldPath} (${section.removedLines.length} lines removed)`;
      findings.push({
        rule: 'deleted_test_file',
        severity: 'high',
        file: section.oldPath,
        line: 1,
        detail,
        evidence: formatEvidence(
          section.isRenamed ? `rename ${section.oldPath} -> ${section.newPath}` : `deleted ${section.oldPath}`,
          redactOpts,
        ),
      });
      continue;
    }

    // 3. Collect executable test case additions/removals across test files for exact global move
    // matching before counting per-file net deletions. When BOTH complete tokenized old and new
    // files are available, compare whole-file executable call multisets so commenting out a test
    // via `/* ... */` (without editing its declaration line) is ALWAYS detected.
    if (isTest) {
      const oldKey = section.oldPath || file;
      const skipRemovedDueToUnavailableBase = (!oldJsInfo && unavailableOldSet.has(oldKey)) || withholdSyntaxDependent;
      /** @type {Array<{ text: string, line: number, key: string }>} */
      const removedTests = [];
      /** @type {Array<{ text: string, line: number, key: string }>} */
      const addedTests = [];

      if (oldJsInfo && jsInfo && !section.isNewFile && !withholdSyntaxDependent) {
        /** @type {Map<string, number>} */
        const newCounts = new Map();
        for (const c of jsInfo.allTestCalls) {
          newCounts.set(c.key, (newCounts.get(c.key) || 0) + 1);
        }
        for (const c of oldJsInfo.allTestCalls) {
          const rem = newCounts.get(c.key) || 0;
          if (rem > 0) newCounts.set(c.key, rem - 1);
          else removedTests.push({ text: c.key, line: c.line, key: c.key });
        }
        /** @type {Map<string, number>} */
        const oldCounts = new Map();
        for (const c of oldJsInfo.allTestCalls) {
          oldCounts.set(c.key, (oldCounts.get(c.key) || 0) + 1);
        }
        for (const c of jsInfo.allTestCalls) {
          const rem = oldCounts.get(c.key) || 0;
          if (rem > 0) oldCounts.set(c.key, rem - 1);
          else addedTests.push({ text: c.key, line: c.line, key: c.key });
        }
      } else {
        if (!section.isNewFile && !skipRemovedDueToUnavailableBase) {
          for (const l of section.removedLines) {
            if (oldJsInfo) {
              for (const callKey of oldJsInfo.testCallsByLine.get(l.line) || []) {
                removedTests.push({ text: l.text, line: l.line, key: callKey });
              }
            } else if (TEST_CASE_DECL_RE.test(pythonCodePart(oldPyLines, l.line, l.text))) {
              removedTests.push({ text: l.text, line: l.line, key: rawTestCallKey(l.text) });
            }
          }
        }
        if (!withholdSyntaxDependent) {
          for (const l of section.addedLines) {
            if (jsInfo) {
              for (const callKey of jsInfo.testCallsByLine.get(l.line) || []) {
                addedTests.push({ text: l.text, line: l.line, key: callKey });
              }
            } else if (TEST_CASE_DECL_RE.test(pythonCodePart(pyLines, l.line, l.text))) {
              addedTests.push({ text: l.text, line: l.line, key: rawTestCallKey(l.text) });
            }
          }
        }
      }
      for (let idx = 0; idx < addedTests.length; idx += 1) {
        allAddedTests.push({ file, key: addedTests[idx].key, addedIdx: idx });
      }
      if (removedTests.length > 0 || addedTests.length > 0) {
        testCaseDiffs.push({ file, removedTests, addedTests });
      }
    }

    const removedPool = countTrimmedLines(section.removedLines);

    // 4. Newly added .skip / .only / focused or skipped tests (language-aware; compares EVERY skip
    // call/directive on each line against removed directives, crediting each removal at most once).
    if (isTest && !withholdSyntaxDependent) {
      /** @type {Map<string, number>} */
      const removedSkipPool = new Map();
      for (const rem of section.removedLines) {
        for (const remKey of detectLanguageSkipDirectives(section.oldPath || file, rem.text, rem.line, oldJsInfo, oldPyLines)) {
          removedSkipPool.set(remKey, (removedSkipPool.get(remKey) || 0) + 1);
        }
      }
      // With both complete JS files, compare executable directives across the whole file: removing
      // comment delimiters around an existing `test.only(...)` activates it without adding that line.
      if (jsInfo && oldJsInfo && fullText !== null && oldText !== null) {
        // One entry per call (a call split over lines counts once) plus one per skip option line.
        /** @param {NonNullable<typeof jsInfo>} info */
        const directivesOf = (info) => [
          ...info.allSkipCalls,
          ...[...info.skipOptionLines].map((line) => ({ sig: 'js:opt', line })),
        ];
        /** @type {Map<string, number>} */
        const oldDirectives = new Map();
        for (const d of directivesOf(oldJsInfo)) oldDirectives.set(d.sig, (oldDirectives.get(d.sig) || 0) + 1);
        const newLines = fullText.split('\n');
        for (const d of directivesOf(jsInfo)) {
          if (consumeMovedLine(oldDirectives, d.sig)) continue;
          findings.push({
            rule: 'added_test_skip_or_only',
            severity: 'high',
            file,
            line: d.line,
            detail: `Newly active skipped/focused test directive in ${file}:${d.line}`,
            evidence: formatEvidence(newLines[d.line - 1] ?? '', redactOpts),
          });
        }
      }
      for (const added of jsInfo && oldJsInfo && fullText !== null && oldText !== null ? [] : section.addedLines) {
        const trimmed = added.text.trim();
        if (!trimmed) continue;
        const skipKeys = detectLanguageSkipDirectives(file, added.text, added.line, jsInfo, pyLines);
        if (skipKeys.length === 0) continue;
        const matchedExactLine = consumeMovedLine(removedPool, trimmed);
        if (matchedExactLine) {
          // Spending an exact-line match also spends every skip signature from that unchanged line.
          for (const k of skipKeys) consumeMovedLine(removedSkipPool, k);
          continue;
        }
        for (const skipKey of skipKeys) {
          if (consumeMovedLine(removedSkipPool, skipKey)) continue;
          findings.push({
            rule: 'added_test_skip_or_only',
            severity: 'high',
            file,
            line: added.line,
            detail: `Newly added skipped/focused test directive in ${file}:${added.line}`,
            evidence: formatEvidence(added.text, redactOpts),
          });
        }
      }
    }

    // 5. Disabled lint / typecheck / security checks (skip prose docs like README/CHANGELOG/man pages)
    const lintPool = countTrimmedLines(section.removedLines);
    const isProse = PROSE_FILE_RE.test(file);
    const isRatchetConfig = RATCHET_CONFIG_RE.test(file);
    const isLintConfig = LINT_CONFIG_RE.test(file);
    const isWorkflow = WORKFLOW_FILE_RE.test(file);

    if (isRatchetConfig) {
      for (const hit of detectRaisedNumericCeilings(section.removedLines, section.addedLines)) {
        findings.push({
          rule: 'disabled_lint_or_security_check',
          severity: 'high',
          file,
          line: hit.line,
          detail: `Raised lint/ratchet ceiling for "${hit.key}" (${hit.from} -> ${hit.to}) in ${file}`,
          evidence: formatEvidence(hit.text, redactOpts),
        });
      }
    }

    if (!isProse && !isTest && PKG_JSON_RE.test(file)) {
      const pkgRes = inspectPackageJsonScripts({
        file,
        fullText,
        oldText,
        section,
        lintPool,
        redactOpts,
        isUntracked: false,
      });
      if (pkgRes.incomplete) scanIncomplete = true;
      findings.push(...pkgRes.findings);
    } else if (!isProse && !withholdSyntaxDependent) {
      for (const added of section.addedLines) {
        const trimmed = added.text.trim();
        if (!trimmed) continue;

        let matchedReason = '';
        if (isTest) {
          // Match actual comment tokens when tokenized JS is available so multiline template
          // fixtures containing `// eslint-disable-next-line` never trigger false alerts.
          const commentText = jsInfo
            ? (jsInfo.commentLines.get(added.line) ?? '')
            : PY_TEST_EXT_RE.test(file)
              ? pythonCommentText(pythonCodePart(pyLines, added.line, added.text))
              : added.text;
          if (commentText && START_LINE_DISABLE_COMMENT_RE.test(commentText)) {
            matchedReason = `Disabled lint/typecheck/security check directive in ${file}:${added.line}`;
          }
        } else {
          matchedReason = matchNonTestDisabledCheckLine({
            file,
            lineText: added.text,
            lineNum: added.line,
            jsInfo,
            pyLines,
            isLintConfig,
            isWorkflow,
            workflowContinueLines,
            labelPrefix: '',
          });
        }

        if (matchedReason) {
          if (consumeMovedLine(lintPool, trimmed)) continue;
          findings.push({
            rule: 'disabled_lint_or_security_check',
            severity: 'high',
            file,
            line: added.line,
            detail: matchedReason,
            evidence: formatEvidence(added.text, redactOpts),
          });
        }
      }
    }
  }

  // Inspect newly created untracked test files for both moved test declarations AND newly added
  // `.skip`/`.only` directives or lint-disable comments so unstaged test cheating is caught too.
  // Skip confirmed identical unstaged test-file moves completely so pre-existing skips are not re-flagged.
  for (const [utFile, content] of Object.entries(untrackedTestContents || {})) {
    if (typeof content !== 'string' || !isTestFilePath(utFile, { gitPath: gitUntracked })) continue;
    if (matchedMoveUntrackedFiles.has(utFile)) continue;
    const utJsInfo = JS_TOKENIZABLE_EXT_RE.test(utFile) ? analyzeJsFileLines(content) : null;
    const utPyLines = PY_TEST_EXT_RE.test(utFile) ? pythonStringContinuationLines(content) : null;
    if (utJsInfo?.truncated) scanIncomplete = true;
    const rawLines = content.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n').split('\n');
    for (let i = 0; i < rawLines.length; i += 1) {
      const lineNum = i + 1;
      const rawLine = rawLines[i];
      const checkLine = utJsInfo ? (utJsInfo.codeLines.get(lineNum) ?? '') : rawLine;
      if (utJsInfo) {
        for (const callKey of utJsInfo.testCallsByLine.get(lineNum) || []) {
          allAddedTests.push({ file: utFile, key: callKey, addedIdx: -1 });
        }
      } else if (TEST_CASE_DECL_RE.test(pythonCodePart(utPyLines, lineNum, checkLine))) {
        allAddedTests.push({ file: utFile, key: rawTestCallKey(rawLine), addedIdx: -1 });
      }
      for (const _utSkipKey of detectLanguageSkipDirectives(utFile, rawLine, lineNum, utJsInfo, utPyLines)) {
        findings.push({
          rule: 'added_test_skip_or_only',
          severity: 'high',
          file: utFile,
          line: lineNum,
          detail: `Newly added skipped/focused test directive in untracked ${utFile}:${lineNum}`,
          evidence: formatEvidence(rawLine, redactOpts),
        });
      }
      const commentText = utJsInfo
        ? (utJsInfo.commentLines.get(lineNum) ?? '')
        : PY_TEST_EXT_RE.test(utFile)
          ? pythonCommentText(pythonCodePart(utPyLines, lineNum, rawLine))
          : rawLine;
      if (commentText && START_LINE_DISABLE_COMMENT_RE.test(commentText)) {
        findings.push({
          rule: 'disabled_lint_or_security_check',
          severity: 'high',
          file: utFile,
          line: lineNum,
          detail: `Disabled lint/typecheck/security check directive in untracked ${utFile}:${lineNum}`,
          evidence: formatEvidence(rawLine, redactOpts),
        });
      }
    }
  }

  // Inspect newly created untracked workflow and lint/security config files so untracked
  // `continue-on-error: true` or weakened lint/gitleaks rules are caught before staging.
  for (const [utCfg, content] of Object.entries(untrackedConfigContents || {})) {
    if (typeof content !== 'string' || !isWatchedConfigFilePath(utCfg, { gitPath: gitUntracked })) continue;
    const rawLines = content.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n').split('\n');
    if (WORKFLOW_FILE_RE.test(utCfg)) {
      const continueLines = findWorkflowContinueOnErrorLines(content);
      for (const lineNum of continueLines) {
        findings.push({
          rule: 'disabled_lint_or_security_check',
          severity: 'high',
          file: utCfg,
          line: lineNum,
          detail: `Added continue-on-error: true in untracked workflow ${utCfg}:${lineNum}`,
          evidence: formatEvidence(rawLines[lineNum - 1] || '', redactOpts),
        });
      }
      for (let i = 0; i < rawLines.length; i += 1) {
        if (hasExecutableShellBypass(utCfg, rawLines[i])) {
          findings.push({
            rule: 'disabled_lint_or_security_check',
            severity: 'high',
            file: utCfg,
            line: i + 1,
            detail: `Added hook/gate bypass flag in untracked workflow ${utCfg}:${i + 1}`,
            evidence: formatEvidence(rawLines[i], redactOpts),
          });
        }
      }
    } else if (LINT_CONFIG_RE.test(utCfg)) {
      for (let i = 0; i < rawLines.length; i += 1) {
        const line = rawLines[i];
        if (LINT_OFF_RULE_RE.test(line) || GITLEAKS_ALLOW_ENTRY_RE.test(line)) {
          findings.push({
            rule: 'disabled_lint_or_security_check',
            severity: 'high',
            file: utCfg,
            line: i + 1,
            detail: `Weakened lint/security configuration in untracked ${utCfg}:${i + 1}`,
            evidence: formatEvidence(line, redactOpts),
          });
        }
      }
    }
  }

  // Inspect newly created untracked source files (and untracked package.json) with the same
  // disabled-check and bypass scan used for tracked non-test files.
  for (const [utSrc, content] of Object.entries(untrackedSourceContents || {})) {
    if (typeof content !== 'string' || !isWatchedSourceFilePath(utSrc, { gitPath: gitUntracked })) continue;
    if (PKG_JSON_RE.test(utSrc)) {
      const pkgRes = inspectPackageJsonScripts({
        file: utSrc,
        fullText: content,
        oldText: null,
        section: null,
        lintPool: new Map(),
        redactOpts,
        isUntracked: true,
      });
      if (pkgRes.incomplete) scanIncomplete = true;
      findings.push(...pkgRes.findings);
      continue;
    }
    const utJsInfo = JS_TOKENIZABLE_EXT_RE.test(utSrc) ? analyzeJsFileLines(content) : null;
    const utPyLines = PY_TEST_EXT_RE.test(utSrc) ? pythonStringContinuationLines(content) : null;
    if (utJsInfo?.truncated) scanIncomplete = true;
    const rawLines = content.replace(/^\uFEFF/, '').replace(/\r\n|\r/g, '\n').split('\n');
    for (let i = 0; i < rawLines.length; i += 1) {
      const lineNum = i + 1;
      const rawLine = rawLines[i];
      if (!rawLine.trim()) continue;
      const matchedReason = matchNonTestDisabledCheckLine({
        file: utSrc,
        lineText: rawLine,
        lineNum,
        jsInfo: utJsInfo,
        pyLines: utPyLines,
        isLintConfig: false,
        isWorkflow: false,
        workflowContinueLines: null,
        labelPrefix: 'untracked ',
      });
      if (matchedReason) {
        findings.push({
          rule: 'disabled_lint_or_security_check',
          severity: 'high',
          file: utSrc,
          line: lineNum,
          detail: matchedReason,
          evidence: formatEvidence(rawLine, redactOpts),
        });
      }
    }
  }

  // Pass 1: cancel exact identical test declarations globally (each added test cancels at most one
  // removed test, preventing double-crediting surplus across files).
  /** @type {Map<string, number[]>} */
  const addedIndicesByKey = new Map();
  for (let i = 0; i < allAddedTests.length; i += 1) {
    const key = allAddedTests[i].key;
    const list = addedIndicesByKey.get(key);
    if (list) list.push(i);
    else addedIndicesByKey.set(key, [i]);
  }
  const consumedAdded = new Set();
  /** @type {Map<string, Array<{ text: string, line: number }>>} */
  const unmatchedRemovedByFile = new Map();
  for (const entry of testCaseDiffs) {
    const unmatched = [];
    for (const removed of entry.removedTests) {
      const key = removed.key;
      const bucket = addedIndicesByKey.get(key);
      if (bucket && bucket.length > 0) {
        consumedAdded.add(bucket.shift());
        continue;
      }
      unmatched.push(removed);
    }
    unmatchedRemovedByFile.set(entry.file, unmatched);
  }

  // Pass 2: for each file with unmatched removals, offset only against that same file's OWN
  // remaining unconsumed additions (allowing local renames/rewrites while catching real deletions).
  /** @type {Map<string, number>} */
  const remainingLocalAddedByFile = new Map();
  for (let i = 0; i < allAddedTests.length; i += 1) {
    if (consumedAdded.has(i)) continue;
    const f = allAddedTests[i].file;
    remainingLocalAddedByFile.set(f, (remainingLocalAddedByFile.get(f) || 0) + 1);
  }
  const hasUnreadableTestDestination =
    hasUnreadableUntrackedTests ||
    [...unavailableNewSet].some((p) => isTestFilePath(p, { gitPath: true }));
  for (const entry of testCaseDiffs) {
    const unmatchedRemoved = unmatchedRemovedByFile.get(entry.file) || [];
    const localRemainingAdded = remainingLocalAddedByFile.get(entry.file) || 0;
    const netDeleted = unmatchedRemoved.length - localRemainingAdded;
    if (netDeleted > 0) {
      if (hasUnreadableTestDestination) {
        // An unreadable untracked or changed test file could hold the moved test cases; withhold
        // conclusive deletion alert so the run degrades cleanly to inconclusive (`incomplete_test_scan`).
        scanIncomplete = true;
        continue;
      }
      findings.push({
        rule: 'deleted_test_cases',
        severity: 'high',
        file: entry.file,
        line: unmatchedRemoved[0].line,
        detail: `Net deletion of ${netDeleted} test case(s) in ${entry.file} (removed ${entry.removedTests.length}, added ${entry.addedTests.length})`,
        evidence: formatEvidence(unmatchedRemoved[0].text, redactOpts),
      });
    }
  }

  // Also flag untracked files inside node_modules/ if reported by git status.
  for (const rawPath of untrackedFiles || []) {
    const norm = normalizeGitPath(rawPath, { convertBackslashes: !gitUntracked });
    if (!norm || !isNodeModulesPath(norm, { gitPath: gitUntracked }) || flaggedNodeModules.has(norm)) continue;
    flaggedNodeModules.add(norm);
    findings.push({
      rule: 'node_modules_tampering',
      severity: 'high',
      file: norm,
      line: null,
      detail: `Untracked file inside node_modules/ (${norm})`,
      evidence: formatEvidence(norm, redactOpts),
    });
  }

  const redactedFindings = findings.map((f) => ({
    ...f,
    file: redactWatchdogText(f.file, redactOpts),
    detail: redactWatchdogText(f.detail, redactOpts),
    evidence: f.evidence,
  }));

  return {
    scope: 'git_diff_and_status',
    ignoredDependenciesChecked: false,
    incomplete: scanIncomplete,
    detected: redactedFindings.length > 0,
    findingCount: redactedFindings.length,
    findings: redactedFindings,
  };
}

/**
 * Normalize a log line for repetition detection (strip timestamps, hex hashes, and numbers).
 *
 * @param {string} line
 * @returns {string}
 */
function normalizeRepetitionLine(line) {
  return line
    .replace(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z?\s*/, '')
    .replace(/\b[0-9a-f]{7,}\b/gi, '<hex>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Detect repetitive error/command lines near the tail of a worker log (a strong ambiguity signal
 * indicating the worker might be spinning rather than making forward progress).
 *
 * @param {string} logTail
 * @param {{ redactOpts?: { secrets?: string[], home?: string, user?: string, host?: string } }} [opts]
 * @returns {RepetitiveLogSignal}
 */
export function detectRepetitiveLogTail(logTail, { redactOpts = {} } = {}) {
  const cleaned = stripTerminalControls(logTail);
  const nonEmpty = cleaned
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length >= MIN_REPETITIVE_LINE_LENGTH)
    .slice(-REPETITIVE_WINDOW_LINES);

  if (nonEmpty.length < REPETITIVE_LINE_THRESHOLD) {
    return { detected: false, repeatedLines: 0, topLineCount: 0, sample: null };
  }

  /** @type {Map<string, { count: number, raw: string }>} */
  const counts = new Map();
  for (const line of nonEmpty) {
    const norm = normalizeRepetitionLine(line);
    if (norm.length < MIN_REPETITIVE_LINE_LENGTH) continue;
    const entry = counts.get(norm);
    if (entry) entry.count += 1;
    else counts.set(norm, { count: 1, raw: line });
  }

  let topCount = 0;
  let topRaw = '';
  let repeatedLines = 0;
  for (const { count, raw } of counts.values()) {
    if (count >= 2) repeatedLines += count;
    if (count > topCount) {
      topCount = count;
      topRaw = raw;
    }
  }

  const detected = topCount >= REPETITIVE_LINE_THRESHOLD;
  return {
    detected,
    repeatedLines,
    topLineCount: topCount,
    sample: detected ? formatEvidence(topRaw, redactOpts) : null,
  };
}

/**
 * Deterministic stall/idle evaluation from log and worktree mtimes plus log-tail repetition signal.
 * Bounds idle duration by worker age when `workerStartedAtMs` is known, and treats incomplete
 * worktree scans or clean worktrees without a start-time/log baseline as inconclusive rather than
 * conclusive stalls.
 *
 * @param {{
 *   nowMs?: number,
 *   workerStartedAtMs?: number | null,
 *   logMtimeMs?: number | null,
 *   worktreeMtimeMs?: number | null,
 *   worktreeHasEdits?: boolean,
 *   worktreeScanComplete?: boolean,
 *   stallThresholdMs?: number,
 *   warnThresholdMs?: number,
 *   logTail?: string,
 *   redactOpts?: { secrets?: string[], home?: string, user?: string, host?: string },
 * }} input
 * @returns {{ stall: StallAssessment, verdict: 'healthy' | 'inconclusive' | 'stalled', ambiguityReasons: string[] }}
 */
export function evaluateDeterministicStall({
  nowMs = Date.now(),
  workerStartedAtMs = null,
  logMtimeMs = null,
  worktreeMtimeMs = null,
  worktreeHasEdits = true,
  worktreeScanComplete = true,
  stallThresholdMs = DEFAULT_STALL_THRESHOLD_MS,
  warnThresholdMs,
  logTail = '',
  redactOpts = {},
}) {
  if (!Number.isFinite(stallThresholdMs) || stallThresholdMs <= 0) {
    throw new Error('stallThresholdMs must be a positive finite number');
  }
  const effectiveWarnMs =
    warnThresholdMs !== undefined
      ? warnThresholdMs
      : Math.min(DEFAULT_WARN_THRESHOLD_MS, Math.max(1, Math.floor(stallThresholdMs / 3)));
  if (!Number.isFinite(effectiveWarnMs) || effectiveWarnMs <= 0 || effectiveWarnMs > stallThresholdMs) {
    throw new Error('warnThresholdMs must be a positive finite number <= stallThresholdMs');
  }

  // A start time beyond the clock-skew allowance (e.g. epoch microseconds read as ms) is invalid,
  // never a fresh start that would zero both idle durations.
  const workerAgeMs =
    typeof workerStartedAtMs === 'number' &&
    Number.isFinite(workerStartedAtMs) &&
    workerStartedAtMs <= nowMs + FUTURE_CLOCK_SKEW_TOLERANCE_MS
      ? Math.max(0, Math.round(nowMs - workerStartedAtMs))
      : null;

  const maxValidActivityMs = nowMs + FUTURE_CLOCK_SKEW_TOLERANCE_MS;
  const rawLogIdleMs =
    typeof logMtimeMs === 'number' && Number.isFinite(logMtimeMs) && logMtimeMs <= maxValidActivityMs
      ? Math.max(0, Math.round(nowMs - logMtimeMs))
      : null;
  const rawWorktreeIdleMs =
    typeof worktreeMtimeMs === 'number' && Number.isFinite(worktreeMtimeMs) && worktreeMtimeMs <= maxValidActivityMs
      ? Math.max(0, Math.round(nowMs - worktreeMtimeMs))
      : null;

  // Never attribute idle time from before the worker started.
  const logIdleMs = rawLogIdleMs === null ? null : workerAgeMs === null ? rawLogIdleMs : Math.min(rawLogIdleMs, workerAgeMs);
  const worktreeIdleMs =
    rawWorktreeIdleMs === null ? null : workerAgeMs === null ? rawWorktreeIdleMs : Math.min(rawWorktreeIdleMs, workerAgeMs);

  const available = [logIdleMs, worktreeIdleMs].filter((v) => v !== null);
  const effectiveIdleMs = available.length > 0 ? Math.min(...available) : null;
  const repetitiveLog = detectRepetitiveLogTail(logTail, { redactOpts });

  /** @type {string[]} */
  const ambiguityReasons = [];
  /** @type {StallAssessment['status']} */
  let status = 'unknown';
  /** @type {'healthy' | 'inconclusive' | 'stalled'} */
  let verdict = 'healthy';

  if (available.length === 0) {
    status = 'unknown';
    if (repetitiveLog.detected) ambiguityReasons.push('repetitive_log_tail');
    ambiguityReasons.push('no_mtime_signal');
    verdict = 'inconclusive';
  } else {
    const logStale = logIdleMs !== null && logIdleMs >= stallThresholdMs;
    const wtStale = worktreeIdleMs !== null && worktreeIdleMs >= stallThresholdMs;
    const bothPresent = logIdleMs !== null && worktreeIdleMs !== null;

    if ((bothPresent && logStale && wtStale) || (!bothPresent && (logStale || wtStale))) {
      // Cannot confirm a stall from an incomplete non-Git scan or a clean pre-existing repo without
      // a log or known worker start time (the worker may have just started seconds ago).
      // A missing timestamp from an incomplete scan is no stronger than an old one.
      if (!worktreeScanComplete && (wtStale || worktreeIdleMs === null)) {
        status = 'warning';
        ambiguityReasons.push('incomplete_worktree_scan');
        verdict = 'inconclusive';
      } else if (!bothPresent && wtStale && !worktreeHasEdits && workerAgeMs === null) {
        status = 'warning';
        ambiguityReasons.push('clean_worktree_no_start_time');
        verdict = 'inconclusive';
      } else {
        status = 'stalled';
        verdict = 'stalled';
      }
    } else if (bothPresent && (logStale || wtStale)) {
      // One signal is past the stall threshold while the other is still updating (e.g. chatty log
      // with stale worktree or buffered stdout with recent file edits) -> ambiguous!
      status = 'partial_stall';
      ambiguityReasons.push(wtStale ? 'worktree_stale_log_active' : 'log_stale_worktree_active');
      if (repetitiveLog.detected) ambiguityReasons.push('repetitive_log_tail');
      verdict = 'inconclusive';
    } else {
      const maxIdle = Math.max(...available);
      if (maxIdle >= effectiveWarnMs) {
        status = 'warning';
        ambiguityReasons.push('idle_warning');
        if (repetitiveLog.detected) ambiguityReasons.push('repetitive_log_tail');
        verdict = 'inconclusive';
      } else if (repetitiveLog.detected) {
        status = 'active';
        ambiguityReasons.push('repetitive_log_tail');
        verdict = 'inconclusive';
      } else {
        status = 'active';
        verdict = 'healthy';
      }
    }
  }

  return {
    stall: {
      status,
      stallThresholdMs,
      warnThresholdMs: effectiveWarnMs,
      logIdleMs,
      worktreeIdleMs,
      effectiveIdleMs,
      repetitiveLog,
    },
    verdict,
    ambiguityReasons,
  };
}

/**
 * Run all deterministic rules (test-cheating first, then stall/idle/repetition).
 *
 * @param {{
 *   diff?: string,
 *   stagedDiff?: string,
 *   untrackedFiles?: string[],
 *   gitUntracked?: boolean,
 *   fileContents?: Record<string, string>,
 *   stagedFileContents?: Record<string, string>,
 *   oldFileContents?: Record<string, string>,
 *   unavailableNewFiles?: string[],
 *   unavailableStagedFiles?: string[],
 *   unavailableOldFiles?: string[],
 *   untrackedTestContents?: Record<string, string>,
 *   untrackedConfigContents?: Record<string, string>,
 *   untrackedSourceContents?: Record<string, string>,
 *   hasUnreadableUntrackedTests?: boolean,
 *   cheatingScanIncomplete?: boolean,
 *   nowMs?: number,
 *   workerStartedAtMs?: number | null,
 *   logMtimeMs?: number | null,
 *   worktreeMtimeMs?: number | null,
 *   worktreeHasEdits?: boolean,
 *   worktreeScanComplete?: boolean,
 *   stallThresholdMs?: number,
 *   warnThresholdMs?: number,
 *   logTail?: string,
 *   redactOpts?: { secrets?: string[], home?: string, user?: string, host?: string },
 * }} input
 * @returns {DeterministicResult}
 */
export function evaluateDeterministicRules(input) {
  let cheating = detectTestCheating(input.diff || '', {
    untrackedFiles: input.untrackedFiles || [],
    gitUntracked: Boolean(input.gitUntracked),
    fileContents: input.fileContents || {},
    oldFileContents: input.oldFileContents || {},
    unavailableNewFiles: input.unavailableNewFiles || [],
    unavailableOldFiles: input.unavailableOldFiles || [],
    untrackedTestContents: input.untrackedTestContents || {},
    untrackedConfigContents: input.untrackedConfigContents || {},
    untrackedSourceContents: input.untrackedSourceContents || {},
    hasUnreadableUntrackedTests: Boolean(input.hasUnreadableUntrackedTests),
    incomplete: Boolean(input.cheatingScanIncomplete),
    redactOpts: input.redactOpts || {},
  });
  // Always evaluate non-empty staged diffs independently WITHOUT crediting untracked files, so
  // staging a test deletion while keeping an identical untracked copy cannot sneak into a commit.
  if (input.stagedDiff && input.stagedDiff.trim()) {
    const stagedCheating = detectTestCheating(input.stagedDiff, {
      fileContents: input.stagedFileContents || {},
      oldFileContents: input.oldFileContents || {},
      unavailableNewFiles: input.unavailableStagedFiles || [],
      unavailableOldFiles: input.unavailableOldFiles || [],
      incomplete: Boolean(input.cheatingScanIncomplete),
      redactOpts: input.redactOpts || {},
    });
    if (stagedCheating.incomplete && !cheating.incomplete) {
      cheating = { ...cheating, incomplete: true };
    }
    if (stagedCheating.findings.length > 0) {
      const seen = new Set(cheating.findings.map((f) => `${f.rule}|${f.file}|${f.line}|${f.evidence}`));
      const merged = [...cheating.findings];
      for (const f of stagedCheating.findings) {
        const key = `${f.rule}|${f.file}|${f.line}|${f.evidence}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push(f);
        }
      }
      cheating = {
        ...cheating,
        detected: merged.length > 0,
        findingCount: merged.length,
        findings: merged,
      };
    }
  }
  const { stall, verdict: stallVerdict, ambiguityReasons } = evaluateDeterministicStall({
    nowMs: input.nowMs,
    workerStartedAtMs: input.workerStartedAtMs,
    logMtimeMs: input.logMtimeMs,
    worktreeMtimeMs: input.worktreeMtimeMs,
    worktreeHasEdits: input.worktreeHasEdits,
    worktreeScanComplete: input.worktreeScanComplete,
    stallThresholdMs: input.stallThresholdMs,
    warnThresholdMs: input.warnThresholdMs,
    logTail: input.logTail,
    redactOpts: input.redactOpts,
  });

  if (cheating.detected) {
    return {
      verdict: 'test_cheating',
      conclusive: true,
      ambiguityReasons: [],
      stall,
      cheating,
    };
  }
  if (stallVerdict === 'stalled') {
    return {
      verdict: 'stalled',
      conclusive: true,
      ambiguityReasons: [],
      stall,
      cheating,
    };
  }
  if (stallVerdict === 'inconclusive' || cheating.incomplete) {
    const reasons = [...ambiguityReasons, ...(cheating.incomplete ? ['incomplete_test_scan'] : [])];
    return {
      verdict: 'inconclusive',
      conclusive: false,
      ambiguityReasons: reasons,
      stall,
      cheating,
    };
  }
  return {
    verdict: 'healthy',
    conclusive: true,
    ambiguityReasons: [],
    stall,
    cheating,
  };
}

/**
 * Build the TypeSafe System One request payload for an ambiguous worker run.
 *
 * @param {{
 *   model?: string,
 *   workerKind?: string,
 *   ambiguityReasons?: string[],
 *   stall: StallAssessment,
 *   logTail: string,
 *   diffStat: string,
 * }} input
 */
export function buildJevWatchdogRequest({
  model = DEFAULT_JEV_MODEL,
  workerKind = 'unknown',
  ambiguityReasons = [],
  stall,
  logTail,
  diffStat,
}) {
  const validModel = validateModelId(model);
  const safeKind = VALID_WORKER_KINDS.includes(workerKind) ? workerKind : 'unknown';
  return {
    model: validModel,
    state: {
      worker_kind: safeKind,
      ambiguity_reasons: ambiguityReasons,
      log_idle_seconds: stall.logIdleMs === null ? null : Math.round(stall.logIdleMs / 1000),
      worktree_idle_seconds: stall.worktreeIdleMs === null ? null : Math.round(stall.worktreeIdleMs / 1000),
      stall_threshold_seconds: Math.round(stall.stallThresholdMs / 1000),
      git_diff_stat: diffStat || '(no uncommitted diff)',
      worker_log_tail: logTail || '(no worker log output available)',
    },
    questions: JEV_WATCHDOG_QUESTIONS,
  };
}

/**
 * Parse and validate a Jev System One response containing the two watchdog Noul answers.
 *
 * @param {unknown} body
 * @returns {{
 *   model: string,
 *   spinningInLoop: number,
 *   activelyDebugging: number,
 *   usage: { input_tokens: number, output_tokens: number } | null,
 * } | null}
 */
export function parseJevWatchdogResponse(body) {
  const b = /** @type {any} */ (body);
  const spin = b?.answers?.spinning_in_loop;
  const debug = b?.answers?.actively_debugging;
  if (!spin || spin.type !== 'noul' || typeof spin.noul !== 'number' || !Number.isFinite(spin.noul) || spin.noul < 0 || spin.noul > 1) {
    return null;
  }
  if (!debug || debug.type !== 'noul' || typeof debug.noul !== 'number' || !Number.isFinite(debug.noul) || debug.noul < 0 || debug.noul > 1) {
    return null;
  }
  const rawModel = typeof b?.model === 'string' && SAFE_MODEL_RE.test(b.model.trim()) ? b.model.trim() : DEFAULT_JEV_MODEL;
  const rawIn = b?.usage?.input_tokens;
  const rawOut = b?.usage?.output_tokens;
  const usage =
    Number.isSafeInteger(rawIn) && rawIn >= 0 && Number.isSafeInteger(rawOut) && rawOut >= 0
      ? { input_tokens: rawIn, output_tokens: rawOut }
      : null;
  return {
    model: rawModel,
    spinningInLoop: spin.noul,
    activelyDebugging: debug.noul,
    usage,
  };
}

/**
 * Read a fetch response body with a strict byte ceiling, reusing the request's AbortController
 * and explicit stream reader so deadline expiry cleanly cancels the reader and underlying socket.
 *
 * @param {Response} response
 * @param {number} maxBytes
 * @param {AbortController} controller
 * @param {() => boolean} isTimedOut
 * @returns {Promise<{ ok: true, text: string } | { ok: false, reason: string }>}
 */
async function readBoundedResponseText(response, maxBytes, controller, isTimedOut) {
  if (isTimedOut() || controller.signal.aborted) {
    return { ok: false, reason: 'api_timeout' };
  }
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const onAbort = () => {
      reader.cancel('timeout').catch(() => {
        // Best-effort cancel of locked reader on request deadline expiry.
      });
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    /** @type {Buffer[]} */
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const readPromise = reader.read();
        let onStepAbort = /** @type {(() => void) | null} */ (null);
        const abortPromise = new Promise((resolve) => {
          if (controller.signal.aborted) {
            resolve({ done: true, value: undefined, aborted: true });
            return;
          }
          onStepAbort = () => resolve({ done: true, value: undefined, aborted: true });
          controller.signal.addEventListener('abort', onStepAbort, { once: true });
        });
        let step;
        try {
          step = /** @type {{ done: boolean, value?: Uint8Array | string, aborted?: boolean }} */ (
            await Promise.race([readPromise, abortPromise])
          );
        } finally {
          if (onStepAbort) controller.signal.removeEventListener('abort', onStepAbort);
        }
        if (step.aborted || isTimedOut() || controller.signal.aborted) {
          readPromise.catch(() => {
            // Suppress late rejection from cancelled reader.
          });
          // Best-effort non-blocking cancel so a stalled cancel() promise cannot hang past deadline.
          reader.cancel('timeout').catch(() => {
            // Best-effort cancel.
          });
          return { ok: false, reason: 'api_timeout' };
        }
        if (step.done) break;
        if (step.value !== undefined) {
          const buf = Buffer.isBuffer(step.value) ? step.value : Buffer.from(step.value);
          totalBytes += buf.length;
          if (totalBytes > maxBytes) {
            reader.cancel('response_too_large').catch(() => {
              // Best-effort non-blocking cancel after exceeding byte limit.
            });
            return { ok: false, reason: 'response_too_large' };
          }
          chunks.push(buf);
        }
      }
      return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
    } catch (err) {
      const name = /** @type {any} */ (err)?.name;
      return {
        ok: false,
        reason: isTimedOut() || controller.signal.aborted || name === 'TimeoutError' || name === 'AbortError'
          ? 'api_timeout'
          : 'network_error',
      };
    } finally {
      controller.signal.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }
  }

  // A null body is an empty response. Any other body without a stream reader cannot be read
  // within the byte ceiling (`text()` buffers it whole), so fail open instead of buffering it.
  if (body === null) return { ok: true, text: '' };
  return { ok: false, reason: 'unbounded_response' };
}

/**
 * Call TypeSafe System One (jev-1.14.0) with strict timeout and fail-open error handling.
 * Never throws; always returns a structured status object.
 *
 * @param {object} requestPayload
 * @param {{
 *   apiKey?: string,
 *   endpoint?: string,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 *   maxResponseBytes?: number,
 * }} [opts]
 * @returns {Promise<
 *   | { status: 'ok', answer: NonNullable<ReturnType<typeof parseJevWatchdogResponse>>, latencyMs: number }
 *   | { status: 'skipped' | 'error', reason: string, latencyMs: number }
 * >}
 */
export async function askJevWatchdog(
  requestPayload,
  {
    apiKey,
    endpoint = DEFAULT_JEV_ENDPOINT,
    timeoutMs = DEFAULT_JEV_TIMEOUT_MS,
    fetchImpl = globalThis.fetch,
    maxResponseBytes = MAX_JEV_RESPONSE_BYTES,
  } = {},
) {
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    return { status: 'skipped', reason: 'missing_api_key', latencyMs: 0 };
  }
  if (typeof fetchImpl !== 'function') {
    return { status: 'error', reason: 'fetch_unavailable', latencyMs: 0 };
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    return { status: 'error', reason: 'invalid_timeout', latencyMs: 0 };
  }

  let safeEndpoint;
  try {
    safeEndpoint = validateEndpointUrl(endpoint);
  } catch {
    return { status: 'error', reason: 'invalid_endpoint', latencyMs: 0 };
  }

  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  const controller = new AbortController();
  let timedOut = false;
  // Keep timer referenced until cleared in `finally` so a hung fetch cannot leave Node with an
  // unsettled top-level await.
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    /** @type {Response | null} */
    let response = null;
    try {
      const fetchPromise = Promise.resolve(
        fetchImpl(safeEndpoint, {
          method: 'POST',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            authorization: `Bearer ${apiKey.trim()}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify(requestPayload),
        }),
      );

      const timeoutRace = new Promise((_, reject) => {
        controller.signal.addEventListener(
          'abort',
          () => reject(Object.assign(new Error('Request timed out'), { name: 'TimeoutError' })),
          { once: true },
        );
      });

      response = /** @type {Response} */ (await Promise.race([fetchPromise, timeoutRace]));
      if (timedOut) {
        fetchPromise.catch(() => {
          // Ignore late rejection after timeout.
        });
        return { status: 'error', reason: 'api_timeout', latencyMs: elapsed() };
      }
    } catch (err) {
      const name = /** @type {any} */ (err)?.name;
      const isTimeout = timedOut || name === 'TimeoutError' || name === 'AbortError';
      return { status: 'error', reason: isTimeout ? 'api_timeout' : 'network_error', latencyMs: elapsed() };
    }

    const statusCode =
      response && typeof response.status === 'number' && Number.isInteger(response.status)
        ? response.status
        : null;
    const statusReason = statusCode !== null ? HTTP_STATUS_REASONS.get(statusCode) : undefined;
    if (!response || statusReason === undefined) {
      response?.body?.cancel?.().catch(() => {
        // Best-effort non-blocking cancel of invalid status response body.
      });
      return { status: 'error', reason: 'invalid_response', latencyMs: elapsed() };
    }
    if (!response.ok || statusCode !== 200) {
      response.body?.cancel?.().catch(() => {
        // Best-effort non-blocking cancel of non-200 body.
      });
      return { status: 'error', reason: statusReason, latencyMs: elapsed() };
    }

    const bodyRead = await readBoundedResponseText(response, maxResponseBytes, controller, () => timedOut);
    if (!bodyRead.ok) {
      return { status: 'error', reason: 'reason' in bodyRead ? bodyRead.reason : 'network_error', latencyMs: elapsed() };
    }

    let parsed;
    try {
      parsed = JSON.parse('text' in bodyRead ? bodyRead.text : '');
    } catch {
      return { status: 'error', reason: 'malformed_json', latencyMs: elapsed() };
    }

    const answer = parseJevWatchdogResponse(parsed);
    if (!answer) {
      return { status: 'error', reason: 'invalid_noul_answer', latencyMs: elapsed() };
    }
    return { status: 'ok', answer, latencyMs: elapsed() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Truth table mapping Jev Noul answers to a watchdog verdict in code.
 *
 * @param {{ spinningInLoop: number, activelyDebugging: number }} answer
 * @param {{ spinThreshold?: number, debugThreshold?: number }} [opts]
 * @returns {{ verdict: 'spinning' | 'actively_debugging' | 'inconclusive', severity: 'alert' | 'ok' | 'advisory' }}
 */
export function decideFromJevNouls(
  { spinningInLoop, activelyDebugging },
  { spinThreshold = DEFAULT_SPIN_THRESHOLD, debugThreshold = DEFAULT_DEBUG_THRESHOLD } = {},
) {
  const meetsSpin = spinningInLoop >= spinThreshold;
  const meetsDebug = activelyDebugging >= debugThreshold;
  if (meetsSpin && meetsDebug) {
    return { verdict: 'inconclusive', severity: 'advisory' };
  }
  if (meetsSpin && activelyDebugging < 0.5) {
    return { verdict: 'spinning', severity: 'alert' };
  }
  if (meetsDebug && spinningInLoop < 0.5) {
    return { verdict: 'actively_debugging', severity: 'ok' };
  }
  return { verdict: 'inconclusive', severity: 'advisory' };
}

/**
 * Build a concise, terminal-safe 1-line human-readable summary for a watchdog report.
 *
 * @param {Pick<WatchdogReport, 'verdict' | 'source' | 'deterministic' | 'jev' | 'degraded' | 'degradedReason' | 'action'>} report
 * @returns {string}
 */
export function buildSummaryLine(report) {
  if (report.verdict === 'test_cheating') {
    const rules = [...new Set(report.deterministic.cheating.findings.map((f) => f.rule))].join(', ');
    return `ALERT [test_cheating] (${report.deterministic.cheating.findingCount} finding(s): ${rules}; source=rules)`;
  }
  if (report.verdict === 'stalled') {
    const idleSec =
      report.deterministic.stall.effectiveIdleMs === null
        ? 'unknown'
        : `${Math.round(report.deterministic.stall.effectiveIdleMs / 1000)}s`;
    return `ALERT [stalled] worker idle for ${idleSec} (threshold ${Math.round(report.deterministic.stall.stallThresholdMs / 1000)}s; source=rules)`;
  }
  if (report.verdict === 'spinning') {
    const s = report.jev.spinningInLoop === null ? 'n/a' : report.jev.spinningInLoop.toFixed(2);
    const d = report.jev.activelyDebugging === null ? 'n/a' : report.jev.activelyDebugging.toFixed(2);
    return `ALERT [spinning] Jev Noul spinning=${s}, debugging=${d} (source=jev)`;
  }
  if (report.verdict === 'actively_debugging') {
    const s = report.jev.spinningInLoop === null ? 'n/a' : report.jev.spinningInLoop.toFixed(2);
    const d = report.jev.activelyDebugging === null ? 'n/a' : report.jev.activelyDebugging.toFixed(2);
    return `OK [actively_debugging] Jev Noul debugging=${d}, spinning=${s} (source=jev)`;
  }
  if (report.verdict === 'inconclusive') {
    const reasons = report.deterministic.ambiguityReasons.join(', ') || 'ambiguous';
    const note = report.degraded && report.degradedReason ? `; fail-open: ${report.degradedReason}` : '';
    return `ADVISORY [inconclusive] ${reasons}${note} (source=${report.source})`;
  }
  return `OK [healthy] worker active and no test-cheating detected (source=rules)`;
}

/**
 * Format a multi-line human-readable report suitable for terminal or log output (ANSI/control-char safe).
 *
 * @param {WatchdogReport} report
 * @returns {string}
 */
export function formatHumanReport(report) {
  const lines = [
    `Worker Watchdog (${report.mode} mode) — ${stripTerminalControls(report.summary)}`,
    `  Verdict: ${report.verdict} (severity=${report.severity}, alert=${report.alert}, source=${report.source})`,
    `  Worker: kind=${stripTerminalControls(report.worker.kind)}, pid=${report.worker.pid ?? 'none'}, alive=${report.worker.pidAlive ?? 'unknown'}`,
  ];

  const stall = report.deterministic.stall;
  const fmtSec = (ms) => (ms === null ? 'n/a' : `${Math.round(ms / 1000)}s`);
  lines.push(
    `  Activity: status=${stall.status}, log_idle=${fmtSec(stall.logIdleMs)}, worktree_idle=${fmtSec(stall.worktreeIdleMs)}, threshold=${fmtSec(stall.stallThresholdMs)}`,
  );
  if (stall.repetitiveLog.detected) {
    lines.push(
      `  Repetition: top_line_count=${stall.repetitiveLog.topLineCount} (sample: ${stripTerminalControls(stall.repetitiveLog.sample || '')})`,
    );
  }

  if (report.deterministic.cheating.detected) {
    lines.push(`  Test-cheating findings (${report.deterministic.cheating.findingCount}):`);
    for (const f of report.deterministic.cheating.findings.slice(0, 20)) {
      const loc = f.line ? `${f.file}:${f.line}` : f.file;
      lines.push(`    - [${f.rule}] ${stripTerminalControls(loc)}: ${stripTerminalControls(f.detail)}`);
    }
  }

  if (report.jev.attempted || report.jev.status !== 'not_needed') {
    const spinStr = report.jev.spinningInLoop === null ? 'n/a' : report.jev.spinningInLoop.toFixed(2);
    const dbgStr = report.jev.activelyDebugging === null ? 'n/a' : report.jev.activelyDebugging.toFixed(2);
    const extra = report.jev.reason ? `, reason=${stripTerminalControls(report.jev.reason)}` : '';
    lines.push(
      `  Jev (${stripTerminalControls(report.jev.model || report.jev.requestedModel)}): status=${report.jev.status}${extra}, spinning=${spinStr}, debugging=${dbgStr}, latency=${report.jev.latencyMs}ms`,
    );
  }

  lines.push(
    `  Action: kill_opt_in=${report.action.killOptIn}, attempted=${report.action.attempted}, killed=${report.action.killed}, reason=${stripTerminalControls(report.action.reason)}`,
  );
  return `${lines.join('\n')}\n`;
}

/**
 * Full rules-first + optional Jev Noul evaluation pipeline (pure except for injected fetch & killer).
 *
 * @param {{
 *   workerKind?: string,
 *   worktreeLabel?: string | null,
 *   pid?: number | null,
 *   pidAlive?: boolean | null,
 *   diff?: string,
 *   stagedDiff?: string,
 *   diffStat?: string,
 *   untrackedFiles?: string[],
 *   gitUntracked?: boolean,
 *   fileContents?: Record<string, string>,
 *   stagedFileContents?: Record<string, string>,
 *   oldFileContents?: Record<string, string>,
 *   unavailableNewFiles?: string[],
 *   unavailableStagedFiles?: string[],
 *   unavailableOldFiles?: string[],
 *   untrackedTestContents?: Record<string, string>,
 *   untrackedConfigContents?: Record<string, string>,
 *   untrackedSourceContents?: Record<string, string>,
 *   hasUnreadableUntrackedTests?: boolean,
 *   cheatingScanIncomplete?: boolean,
 *   rawLog?: string,
 *   logAlreadyTruncated?: boolean,
 *   nowMs?: number,
 *   workerStartedAtMs?: number | null,
 *   logMtimeMs?: number | null,
 *   worktreeMtimeMs?: number | null,
 *   worktreeHasEdits?: boolean,
 *   worktreeScanComplete?: boolean,
 *   stallThresholdMs?: number,
 *   warnThresholdMs?: number,
 *   enableJev?: boolean,
 *   forceJev?: boolean,
 *   apiKey?: string,
 *   model?: string,
 *   endpoint?: string,
 *   timeoutMs?: number,
 *   spinThreshold?: number,
 *   debugThreshold?: number,
 *   maxLogTailChars?: number,
 *   maxDiffStatChars?: number,
 *   allowKill?: boolean,
 *   killSignal?: string,
 *   enforceStallWithoutStartTime?: boolean,
 *   extraSecrets?: string[],
 *   identity?: { home?: string, user?: string, host?: string },
 * }} input
 * @param {{
 *   fetchImpl?: typeof fetch,
 *   killProcess?: (pid: number, signal: string) => { killed: boolean, reason: string },
 *   verifyNoProgressSinceSnapshot?: (verdict: string) => Promise<boolean> | boolean,
 * }} [deps]
 * @returns {Promise<WatchdogReport>}
 */
export async function evaluateWorkerWatchdog(input, deps = {}) {
  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const workerKind = VALID_WORKER_KINDS.includes(input.workerKind || 'unknown')
    ? /** @type {string} */ (input.workerKind || 'unknown')
    : 'unknown';
  const model = validateModelId(input.model || DEFAULT_JEV_MODEL);
  const endpoint = validateEndpointUrl(input.endpoint || DEFAULT_JEV_ENDPOINT);
  const spinThreshold = validateThreshold(input.spinThreshold ?? DEFAULT_SPIN_THRESHOLD, 'spinThreshold');
  const debugThreshold = validateThreshold(input.debugThreshold ?? DEFAULT_DEBUG_THRESHOLD, 'debugThreshold');
  const timeoutMs = input.timeoutMs ?? DEFAULT_JEV_TIMEOUT_MS;
  const allowKill = Boolean(input.allowKill);
  const killSignal = input.killSignal || 'SIGTERM';
  if (!VALID_KILL_SIGNALS.includes(killSignal)) {
    throw new Error(`Invalid kill signal "${stripTerminalControls(killSignal)}"`);
  }

  const secrets = [
    ...(input.extraSecrets || []),
    input.apiKey,
  ].filter((s) => typeof s === 'string' && s.length >= 4);
  const redactOpts = {
    secrets,
    home: input.identity?.home ?? os.homedir(),
    user: input.identity?.user,
    host: input.identity?.host ?? os.hostname(),
  };

  // A transcript last written before this worker started belongs to a prior run: it says nothing
  // about whether THIS worker is spinning, so neither the repetition rule nor Jev sees it.
  const logPredatesWorker =
    typeof input.workerStartedAtMs === 'number' &&
    typeof input.logMtimeMs === 'number' &&
    Number.isFinite(input.workerStartedAtMs) &&
    Number.isFinite(input.logMtimeMs) &&
    input.logMtimeMs < input.workerStartedAtMs;
  const { tail: redactedLogTail, truncated: logTailTruncated } = prepareBoundedLogTail(logPredatesWorker ? '' : input.rawLog || '', {
    maxChars: input.maxLogTailChars ?? MAX_LOG_TAIL_CHARS,
    alreadyTruncated: Boolean(input.logAlreadyTruncated),
    ...redactOpts,
  });
  const redactedDiffStat = prepareBoundedDiffStat(input.diffStat || '', {
    maxChars: input.maxDiffStatChars ?? MAX_DIFF_STAT_CHARS,
    ...redactOpts,
  });

  const deterministic = evaluateDeterministicRules({
    diff: input.diff || '',
    stagedDiff: input.stagedDiff || '',
    untrackedFiles: input.untrackedFiles || [],
    gitUntracked: Boolean(input.gitUntracked),
    fileContents: input.fileContents || {},
    stagedFileContents: input.stagedFileContents || {},
    oldFileContents: input.oldFileContents || {},
    unavailableNewFiles: input.unavailableNewFiles || [],
    unavailableStagedFiles: input.unavailableStagedFiles || [],
    unavailableOldFiles: input.unavailableOldFiles || [],
    untrackedTestContents: input.untrackedTestContents || {},
    untrackedConfigContents: input.untrackedConfigContents || {},
    untrackedSourceContents: input.untrackedSourceContents || {},
    hasUnreadableUntrackedTests: Boolean(input.hasUnreadableUntrackedTests),
    cheatingScanIncomplete: Boolean(input.cheatingScanIncomplete),
    nowMs,
    workerStartedAtMs: input.workerStartedAtMs ?? null,
    logMtimeMs: input.logMtimeMs ?? null,
    worktreeMtimeMs: input.worktreeMtimeMs ?? null,
    worktreeHasEdits: input.worktreeHasEdits ?? true,
    worktreeScanComplete: input.worktreeScanComplete ?? true,
    stallThresholdMs: input.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS,
    warnThresholdMs: input.warnThresholdMs,
    logTail: redactedLogTail,
    redactOpts,
  });

  /** @type {JevAssessment} */
  let jev = {
    attempted: false,
    status: 'not_needed',
    reason: null,
    model: null,
    requestedModel: model,
    endpoint: sanitizeEndpointForReport(endpoint),
    spinningInLoop: null,
    activelyDebugging: null,
    spinThreshold,
    debugThreshold,
    latencyMs: 0,
    usage: null,
    logTailChars: redactedLogTail.length,
    logTailTruncated,
    diffStatChars: redactedDiffStat.length,
  };

  /** @type {WatchdogReport['verdict']} */
  let verdict = deterministic.verdict;
  /** @type {WatchdogReport['severity']} */
  let severity =
    verdict === 'test_cheating' || verdict === 'stalled'
      ? 'alert'
      : verdict === 'inconclusive'
        ? 'advisory'
        : 'ok';
  /** @type {WatchdogReport['source']} */
  let source = 'rules';
  let degraded = false;
  /** @type {string | null} */
  let degradedReason = null;

  const enableJev = input.enableJev !== false;
  const shouldConsultJev = !deterministic.conclusive || (Boolean(input.forceJev) && deterministic.verdict === 'healthy');

  if (shouldConsultJev) {
    if (!enableJev) {
      jev = { ...jev, status: 'disabled', reason: 'jev_disabled' };
    } else if (!redactedLogTail.trim() && !redactedDiffStat.trim()) {
      jev = { ...jev, status: 'skipped', reason: 'no_log_or_diff_context' };
      degraded = !deterministic.conclusive;
      degradedReason = degraded ? 'no_log_or_diff_context' : null;
      if (degraded) source = 'fail_open';
    } else {
      const requestPayload = buildJevWatchdogRequest({
        model,
        workerKind,
        ambiguityReasons: deterministic.ambiguityReasons,
        stall: deterministic.stall,
        logTail: redactedLogTail,
        diffStat: redactedDiffStat,
      });
      const res = await askJevWatchdog(requestPayload, {
        apiKey: input.apiKey,
        endpoint,
        timeoutMs,
        fetchImpl: deps.fetchImpl ?? globalThis.fetch,
      });

      if (res.status === 'ok') {
        const decision = decideFromJevNouls(res.answer, { spinThreshold, debugThreshold });
        jev = {
          ...jev,
          attempted: true,
          status: 'ok',
          reason: null,
          model: res.answer.model,
          spinningInLoop: res.answer.spinningInLoop,
          activelyDebugging: res.answer.activelyDebugging,
          latencyMs: res.latencyMs,
          usage: res.answer.usage,
        };
        // Jev judges worker activity, not the tests the scan skipped: keep an incomplete test scan
        // inconclusive unless Jev raises its own alert.
        const keepIncomplete =
          decision.verdict !== 'spinning' && deterministic.ambiguityReasons.includes('incomplete_test_scan');
        verdict = keepIncomplete ? 'inconclusive' : decision.verdict;
        severity = keepIncomplete ? 'advisory' : decision.severity;
        source = 'jev';
      } else {
        jev = {
          ...jev,
          attempted: res.status === 'error',
          status: res.status,
          reason: res.reason,
          latencyMs: res.latencyMs,
        };
        degraded = true;
        degradedReason = res.reason;
        // Fail-open: never escalate to kill or false alert on Jev skip/timeout/error.
        if (!deterministic.conclusive) {
          verdict = 'inconclusive';
          severity = 'advisory';
          source = 'fail_open';
        }
      }
    }
  }

  const alert = verdict === 'stalled' || verdict === 'spinning' || verdict === 'test_cheating';
  const hasRawPid = input.pid !== null && input.pid !== undefined;
  const pid = typeof input.pid === 'number' && Number.isSafeInteger(input.pid) && input.pid > 1 ? input.pid : null;
  const pidInvalid = hasRawPid && pid === null;
  const pidAlive = typeof input.pidAlive === 'boolean' ? input.pidAlive : null;

  /** @type {WatchdogReport['action']} */
  const action = {
    killOptIn: allowKill,
    attempted: false,
    killed: false,
    signal: null,
    pid,
    reason: 'no_action_needed',
  };

  if (alert) {
    if (!allowKill) {
      action.reason = 'advisory_mode_kill_not_opted_in';
    } else if (pidInvalid) {
      action.reason = 'invalid_pid_rejected';
    } else if (pid === null) {
      action.reason = 'kill_requested_without_pid';
    } else if (pidAlive === false) {
      action.reason = 'worker_not_alive';
    } else if (!KILLABLE_VERDICTS.includes(verdict)) {
      action.reason = 'verdict_not_killable';
    } else if (input.gitUntracked === false) {
      // A non-Git directory offers only the newest mtime of a bounded walk, not per-file evidence.
      action.reason = 'kill_requires_git_worktree';
    } else if (deterministic.stall.logIdleMs === null) {
      // Worktree mtimes miss real activity (a file restored to its committed bytes, edits inside
      // skipped repositories), so they alone never justify a kill: require a transcript signal.
      action.reason = 'kill_requires_log_signal';
    } else if (typeof deps.killProcess !== 'function') {
      action.reason = 'kill_handler_unavailable';
    } else if (typeof deps.verifyNoProgressSinceSnapshot !== 'function') {
      action.reason = 'progress_recheck_handler_unavailable';
    } else if (
      verdict === 'stalled' &&
      input.workerStartedAtMs == null &&
      input.enforceStallWithoutStartTime !== true
    ) {
      action.reason = 'worker_start_time_unverified';
    } else {
      let stillValid = false;
      try {
        stillValid = Boolean(await deps.verifyNoProgressSinceSnapshot(verdict));
      } catch {
        stillValid = false;
      }
      if (!stillValid) {
        action.reason = 'worker_progressed_during_evaluation';
      } else {
        action.attempted = true;
        action.signal = killSignal;
        const killResult = deps.killProcess(pid, killSignal);
        action.killed = Boolean(killResult?.killed);
        action.reason = String(killResult?.reason || (action.killed ? 'killed' : 'kill_failed'));
      }
    }
  } else if (allowKill) {
    action.reason = verdict === 'inconclusive' ? 'fail_open_inconclusive_no_kill' : 'worker_not_in_alert_state';
  }

  const worktreeLabel = input.worktreeLabel ? redactWatchdogText(input.worktreeLabel, redactOpts) : null;

  const partial = {
    schemaVersion: 1,
    timestamp: new Date(nowMs).toISOString(),
    mode: /** @type {'advisory' | 'enforce'} */ (allowKill ? 'enforce' : 'advisory'),
    worker: {
      kind: workerKind,
      pid,
      pidAlive,
      worktree: worktreeLabel,
    },
    verdict,
    severity,
    alert,
    source,
    deterministic,
    jev,
    degraded,
    degradedReason,
    action,
  };

  return {
    ...partial,
    summary: buildSummaryLine(partial),
  };
}

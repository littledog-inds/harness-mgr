#!/usr/bin/env node
// Rules-first + TypeSafe Jev (jev-1.14.0) worker failure/timeout tail-log classifier (#1121).
//
// Reads a bounded tail of a worker log (default 4096 bytes), scrubs secrets/tokens/home paths/env
// vars, applies deterministic regex rules first (zero API calls on obvious signatures), and falls
// back to TypeSafe's Jev model only for ambiguous failures (tail strictly <= 4 KiB). Always fails
// open to `category: "unknown"` (`source: "fallback"`) on missing TYPESAFE_API_KEY, 10s timeout,
// network/HTTP error, malformed output, or borderline confidence (<0.75). Zero runtime npm deps.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { writeFileAtomic } from '../src/fs-safe.js';
import { redactForIssue } from './lib/bug-filer.mjs';

export const JEV_URL = 'https://api.typesafe.ai/v1/systemone';
export const JEV_MODEL = 'jev-1.14.0';
export const JEV_TIMEOUT_MS = 10_000;
export const DEFAULT_TAIL_BYTES = 4096;
export const MAX_JEV_TAIL_BYTES = 4096;
export const MAX_TAIL_BYTES = 65_536;
export const DEFAULT_MIN_CONFIDENCE = 0.75;
export const MIN_CLEAR_CAUSE_NOUL = 0.5;

const MAX_HINT_CHARS = 200;
const REDACT_CHUNK = 32 * 1024;
const MAX_JEV_RESPONSE_BYTES = 64 * 1024;

/** @typedef {'transient_infra_or_rate_limit' | 'git_merge_conflict' | 'flaky_ci_or_network' | 'codex_review_loop' | 'real_code_or_test_failure' | 'unknown'} FailureCategory */
/** @typedef {'transient_infra_or_rate_limit' | 'git_merge_conflict' | 'flaky_ci_or_network' | 'codex_review_loop' | 'real_code_or_test_failure'} JevFailureCategory */
/** @typedef {'rules' | 'jev' | 'fallback'} ClassificationSource */
/**
 * @typedef {{
 *   category: FailureCategory,
 *   recommendedAction: string,
 *   confidence: number,
 *   source: ClassificationSource,
 *   jevTokens: number,
 *   shadow: boolean,
 *   rule: string | null,
 *   reason: string | null,
 *   hint: string | null,
 * }} ClassificationResult
 */

/** @type {readonly FailureCategory[]} */
export const CATEGORIES = Object.freeze([
  'transient_infra_or_rate_limit',
  'git_merge_conflict',
  'flaky_ci_or_network',
  'codex_review_loop',
  'real_code_or_test_failure',
  'unknown',
]);

/** @type {readonly JevFailureCategory[]} */
export const JEV_CATEGORIES = Object.freeze([
  'transient_infra_or_rate_limit',
  'git_merge_conflict',
  'flaky_ci_or_network',
  'codex_review_loop',
  'real_code_or_test_failure',
]);

/** @type {Readonly<Record<FailureCategory, string>>} */
export const RECOMMENDED_ACTIONS = Object.freeze({
  transient_infra_or_rate_limit: 'backoff_requeue',
  git_merge_conflict: 'rebase_conflict_prompt',
  flaky_ci_or_network: 'rerun_failing_check',
  codex_review_loop: 'escalate_or_inject_round_summary',
  real_code_or_test_failure: 'resume_frontier_with_hint',
  unknown: 'default_retry_or_escalate',
});

const USAGE = `Usage: node scripts/classify-worker-failure-jev.mjs [options] [log-file]

Classify a worker failure/timeout tail log using deterministic rules first and
TypeSafe Jev (${JEV_MODEL}) only for ambiguous failures.

Options:
  --log <path>              Path to worker log file (or "-" for stdin)
  --tail-bytes <n>          Maximum tail bytes to read (default: ${DEFAULT_TAIL_BYTES}, max: ${MAX_TAIL_BYTES})
  --exit-code <n>           Optional worker process exit code
  --status <tag>            Optional worker status tag (e.g. FAILED_3, FAILED_EXIT_1)
  --min-confidence <0..1>   Minimum Jev probability threshold (default: ${DEFAULT_MIN_CONFIDENCE})
  --timeout-ms <n>          Jev HTTP timeout in milliseconds (default: ${JEV_TIMEOUT_MS})
  --json                    Emit machine-readable JSON output
  --shadow                  Shadow mode (report-only telemetry; marks shadow: true)
  --out <file>              Write JSON classification atomically (0600) to file
  -h, --help                Show this help

Environment:
  TYPESAFE_API_KEY          Enables Jev fallback for ambiguous redacted tails (<= ${MAX_JEV_TAIL_BYTES} B).
                            Missing key, timeout, API error, or confidence < ${DEFAULT_MIN_CONFIDENCE} fails open to "unknown".
`;

const TIMESTAMP_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const PASS_LINE_RE = /^\s*(?:✔|﹣|ok \d+ )/;
const TEST_TITLE_RE = /^\s*(?:# Subtest:|✖ (?!failing tests:)|not ok \d+ - )/;
const SENSITIVE_ENV_NAME_RE = /(?:TOKEN|KEY|SECRET|PASS|PWD|CRED|AUTH|COOKIE|PRIVATE|SIGNING|WEBHOOK|DSN|CERT)/i;
const EXTRA_ENV_ASSIGN_RE =
  /^([ \t]*(?:export[ \t]+|set[ \t]+)?[A-Za-z0-9_.-]{0,48}(?:DSN|WEBHOOK|CERT|PROXY_AUTH|SESSION_ID|SESSION_TOKEN|TYPESAFE_API_KEY)[ \t]*=[ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gim;
const TYPESAFE_KEY_RE = /\bts(?:[-_](?:live|test|key|api))?[-_][A-Za-z0-9_-]{12,}\b/g;
const WSL_USER_PATH_RE = /\/mnt\/[a-zA-Z]\/Users\/[^/\s'"`]+/g;
const WIN_FWD_USER_PATH_RE = /[A-Za-z]:\/Users\/[^/\s'"`]+/gi;

/**
 * Deterministic rules checked in priority order over redacted failure lines.
 * Zero nested quantifiers and no unanchored top-level alternations (CodeQL clean).
 *
 * @type {ReadonlyArray<{ id: string, category: JevFailureCategory, re: RegExp, allowTitles?: boolean }>}
 */
export const RULES = Object.freeze([
  // 1. Codex pre-commit / adversarial review loop (#858)
  {
    id: 'codex-repeated-high-escalated',
    category: 'codex_review_loop',
    re: /\[codex-review\]\s+(?:REPEATED HIGH FINDING ESCALATED|Refusing to start round \d+ automatically)/i,
  },
  {
    id: 'codex-review-reset-rounds',
    category: 'codex_review_loop',
    re: /\[codex-review\][^\n]{0,200}HM_REVIEW_RESET_ROUNDS=1|HM_REVIEW_RESET_ROUNDS=1[^\n]{0,200}(?:round|escalat|refus|ceiling)/i,
  },
  {
    id: 'codex-review-round-ceiling',
    category: 'codex_review_loop',
    re: /\b(?:codex(?:[- ]review)?\s+loop|review\s+round\s+ceiling|max(?:imum)?(?:\s+pre-commit)?\s+review\s+rounds?\s+(?:reached|exceeded|hit))\b/i,
  },

  // 2. Git merge / rebase / cherry-pick conflicts
  {
    id: 'git-conflict-header',
    category: 'git_merge_conflict',
    re: /\bCONFLICT \((?:content|add\/add|modify\/delete|rename\/[^\s)]{1,32}|file\/directory|submodule)\):/i,
  },
  {
    id: 'git-merge-failed',
    category: 'git_merge_conflict',
    re: /Automatic merge failed; fix conflicts|Exiting because of an unresolved conflict|You have unmerged paths\.|Resolve all conflicts manually|fix all conflicts manually, mark them as resolved/i,
  },
  {
    id: 'git-rebase-apply-failed',
    category: 'git_merge_conflict',
    re: /error: could not apply [0-9a-f]{7,40}\b|Patch failed at \d+/i,
  },

  // 3. Transient infra, rate limits, quotas, runner shutdown, disk full, OOM
  {
    id: 'http-429-rate-limit',
    category: 'transient_infra_or_rate_limit',
    re: /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+429|(?:status|code)(?:\s+code)?\s*[:=]?\s*429|error\s+429|429\s+Too Many Requests|Too Many Requests)\b|\(429\)/i,
  },
  {
    id: 'usage-or-rate-limit',
    category: 'transient_infra_or_rate_limit',
    re: /\b(?:usage limit|rate[- ]?limited|rate[- ]?limit\s+(?:exceeded|reached|hit|error)|hit\s+(?:the\s+|a\s+)?rate[- ]?limit|quota exceeded|insufficient_quota|RESOURCE_EXHAUSTED|overloaded_error|API is currently overloaded)\b/i,
  },
  {
    id: 'http-5xx-gateway',
    category: 'transient_infra_or_rate_limit',
    re: /\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|529[^\n]{0,60}overloaded)\b/i,
  },
  {
    id: 'runner-deprovisioned',
    category: 'transient_infra_or_rate_limit',
    re: /The runner has received a shutdown signal|The hosted runner (?:encountered an error|lost communication)|Received request to deprovision/i,
  },
  {
    id: 'disk-full-enospc',
    category: 'transient_infra_or_rate_limit',
    re: /\bENOSPC\b|No space left on device/i,
  },
  {
    id: 'oom-killed',
    category: 'transient_infra_or_rate_limit',
    re: /JavaScript heap out of memory|FATAL ERROR: Reached heap limit|\bOOMKilled\b/i,
  },

  // 4. Flaky CI, transient network, DNS/socket timeout, Windows file-lock flakes
  {
    id: 'network-timeout-or-reset',
    category: 'flaky_ci_or_network',
    re: /\b(?:ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH)\b/,
  },
  {
    id: 'socket-or-tls-network-error',
    category: 'flaky_ci_or_network',
    re: /socket hang up|TLS handshake timeout|Connection reset by peer|Could not resolve host|Failed to connect to [^\s]{1,120} port \d+/i,
  },
  {
    id: 'npm-network-error',
    category: 'flaky_ci_or_network',
    re: /npm (?:ERR!|error) (?:code |errno )?(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|E50[0-4])\b/i,
  },
  {
    id: 'win-ebusy-eperm-flake',
    category: 'flaky_ci_or_network',
    re: /\b(?:EBUSY|EPERM)\b[^\n]{0,200}\b(?:rmdir|rm|unlink|scandir)\b/i,
  },

  // 5. Real code, test, lint, typecheck, or compile failures
  {
    id: 'node-test-assertion-failure',
    category: 'real_code_or_test_failure',
    re: /\bAssertionError\b|\bERR_ASSERTION\b/,
  },
  {
    id: 'node-test-failing-summary',
    category: 'real_code_or_test_failure',
    re: /^\s*✖ failing tests:/,
    allowTitles: true,
  },
  {
    id: 'js-runtime-exception',
    category: 'real_code_or_test_failure',
    re: /\b(?:TypeError|ReferenceError|SyntaxError|RangeError): /,
  },
  {
    id: 'ts-compiler-error',
    category: 'real_code_or_test_failure',
    re: /\berror TS\d{4}:/,
  },
  {
    id: 'static-analysis-failure',
    category: 'real_code_or_test_failure',
    re: /^(?:\[typecheck\] tsc: FAIL|\[lint\] Failed with \d+ error|\s*- size-ratchet: )/m,
  },
  {
    id: 'test-runner-failure',
    category: 'real_code_or_test_failure',
    re: /^(?:FAIL\s+\S+\.(?:test|spec)\.[cm]?[jt]sx?\b|--- FAIL: )/m,
  },
  {
    id: 'rust-compiler-error',
    category: 'real_code_or_test_failure',
    re: /\berror\[E\d{4}\]:/,
  },
]);

// All Jev question wording lives here so it can be audited in one place.
export const JEV_QUESTIONS = Object.freeze({
  failure_category: {
    type: 'choice',
    instructions: 'Which failure category best explains why the autonomous worker failed in `log_tail`?',
    criteria: {
      transient_infra_or_rate_limit:
        'An upstream API rate limit, quota or usage limit, service overload, runner shutdown, disk-full error, or out-of-memory kill prevented the worker from continuing.',
      git_merge_conflict:
        'A git merge, rebase, or cherry-pick failed because of conflicting file edits or unmerged paths in the repository worktree.',
      flaky_ci_or_network:
        'A transient network timeout, DNS lookup failure, dropped socket, package registry hiccup, or flaky CI/OS file-lock error caused the command to fail.',
      codex_review_loop:
        'The pre-commit or adversarial Codex code review repeatedly blocked the commit, hit its round ceiling, or escalated a repeated HIGH finding.',
      real_code_or_test_failure:
        'The worker failed because of a code bug, failing unit or integration test, lint error, typecheck error, or build/compile failure in the changes.',
    },
  },
  has_clear_cause: {
    type: 'noul',
    instructions: 'Does `log_tail` contain enough failure evidence to identify the cause of the worker failure?',
    criteria: {
      true: 'The log tail includes concrete error messages, diagnostics, or status lines showing why the worker failed.',
      false: 'The log tail contains only generic progress messages, unrelated output, or too little evidence to determine why the worker failed.',
    },
  },
});

const HINT_PRIORITY_RE =
  /\[codex-review\]|CONFLICT \(|Automatic merge failed|error: could not apply|AssertionError|ERR_ASSERTION|\b(?:TypeError|ReferenceError|SyntaxError|RangeError): |\berror TS\d{4}:|^\[(?:lint|typecheck)\]|429|Too Many Requests|usage limit|rate[- ]?limit|ETIMEDOUT|ECONNRESET|ENOSPC|OOMKilled|FATAL ERROR|##\[error\]|\bError:/i;

/**
 * Slice the trailing `maxBytes` bytes from a Buffer without splitting a multi-byte UTF-8 sequence.
 *
 * @param {Buffer | Uint8Array} input
 * @param {number} [maxBytes]
 * @returns {{ text: string, truncated: boolean, totalBytes: number }}
 */
export function readTailBytesFromBuffer(input, maxBytes = DEFAULT_TAIL_BYTES) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const cap = Math.max(1, Math.min(MAX_TAIL_BYTES, Math.trunc(Number(maxBytes) || DEFAULT_TAIL_BYTES)));
  if (buf.length <= cap) {
    return { text: buf.toString('utf8'), truncated: false, totalBytes: buf.length };
  }
  let start = buf.length - cap;
  // Advance past UTF-8 continuation bytes (10xxxxxx) so slicing mid-codepoint never yields U+FFFD.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return { text: buf.subarray(start).toString('utf8'), truncated: true, totalBytes: buf.length };
}

/**
 * Cap a UTF-8 string to at most `maxBytes` trailing bytes without splitting multi-byte characters.
 *
 * @param {string} text
 * @param {number} [maxBytes]
 * @returns {string}
 */
export function capUtf8Tail(text, maxBytes = MAX_JEV_TAIL_BYTES) {
  const str = String(text ?? '');
  const cap = Math.max(1, Math.trunc(Number(maxBytes) || MAX_JEV_TAIL_BYTES));
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= cap) return str;
  let start = buf.length - cap;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8');
}

/**
 * Read at most `tailBytes` from the end of a regular file without following symlinks or loading
 * the entire file into memory.
 *
 * @param {string} filePath
 * @param {number} [tailBytes]
 * @returns {{ ok: boolean, text: string, truncated: boolean, totalBytes: number, reason: string | null }}
 */
export function readTailBytesFromFile(filePath, tailBytes = DEFAULT_TAIL_BYTES) {
  const fail = (/** @type {string} */ reason) => ({ ok: false, text: '', truncated: false, totalBytes: 0, reason });
  const cap = Math.max(1, Math.min(MAX_TAIL_BYTES, Math.trunc(Number(tailBytes) || DEFAULT_TAIL_BYTES)));
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const flags =
    fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOCTTY || 0);
  /** @type {number | null} */
  let fd = null;
  try {
    fd = fs.openSync(filePath, flags, 0o600);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return fail('not_regular_file');
    if (!noFollow) {
      // Windows lacks O_NOFOLLOW; reject symlinks by checking canonical target against parent+basename.
      const resolvedParent = fs.realpathSync.native(path.dirname(filePath));
      const expected = path.join(resolvedParent, path.basename(filePath)).toLowerCase();
      if (fs.realpathSync.native(filePath).toLowerCase() !== expected) {
        return fail('symlink_rejected');
      }
    }
    const size = Math.max(0, Number(st.size) || 0);
    const toRead = Math.min(size, cap);
    const startPos = Math.max(0, size - toRead);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = fs.readSync(fd, buf, offset, toRead - offset, startPos + offset);
      if (n <= 0) break;
      offset += n;
    }
    let sliceStart = 0;
    if (size > cap) {
      while (sliceStart < offset && (buf[sliceStart] & 0xc0) === 0x80) sliceStart += 1;
    }
    return {
      ok: true,
      text: buf.subarray(sliceStart, offset).toString('utf8'),
      truncated: size > cap,
      totalBytes: size,
      reason: null,
    };
  } catch (err) {
    const code = /** @type {{ code?: string }} */ (err)?.code;
    if (code === 'ELOOP') return fail('symlink_rejected');
    if (code === 'ENOENT') return fail('missing_log');
    if (code === 'EACCES' || code === 'EPERM') return fail('unreadable_log');
    return fail('read_error');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup on close error.
      }
    }
  }
}

/**
 * Read at most the trailing `tailBytes` bytes from a readable stream without buffering unbounded data.
 *
 * @param {AsyncIterable<string | Buffer | Uint8Array>} stream
 * @param {number} [tailBytes]
 * @returns {Promise<{ text: string, truncated: boolean, totalBytes: number }>}
 */
export async function readTailFromStream(stream, tailBytes = DEFAULT_TAIL_BYTES) {
  const cap = Math.max(1, Math.min(MAX_TAIL_BYTES, Math.trunc(Number(tailBytes) || DEFAULT_TAIL_BYTES)));
  /** @type {Buffer} */
  let tail = Buffer.alloc(0);
  let totalBytes = 0;
  for await (const chunk of stream) {
    const part = Buffer.isBuffer(chunk)
      ? chunk
      : chunk instanceof Uint8Array
        ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : Buffer.from(String(chunk), 'utf8');
    totalBytes += part.length;
    if (part.length >= cap) {
      tail = part.subarray(part.length - cap);
    } else {
      const combined = Buffer.concat([tail, part]);
      tail = combined.length > cap ? combined.subarray(combined.length - cap) : combined;
    }
  }
  const truncated = totalBytes > cap;
  let start = 0;
  if (truncated) {
    while (start < tail.length && (tail[start] & 0xc0) === 0x80) start += 1;
  }
  return { text: tail.subarray(start).toString('utf8'), truncated, totalBytes };
}

/**
 * Strip BOM, normalize CRLF/CR, and remove runner timestamps and ANSI escapes.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeTail(raw) {
  return String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .split(/\r\n|\n|\r/)
    .map((line) => line.replace(TIMESTAMP_RE, '').replace(ANSI_RE, ''))
    .join('\n');
}

/**
 * Collect sensitive environment values (length >= 8) so literal secret echoes are always scrubbed.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
export function collectEnvSecrets(env = process.env) {
  /** @type {string[]} */
  const secrets = [];
  if (!env || typeof env !== 'object') return secrets;
  for (const [name, value] of Object.entries(env)) {
    if (!SENSITIVE_ENV_NAME_RE.test(name)) continue;
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (trimmed.length >= 8) secrets.push(trimmed);
  }
  return secrets;
}

/**
 * Redact secrets, tokens, env-var assignments, home paths (macOS/Linux/WSL/Windows),
 * usernames, and hostnames from a normalized log tail.
 *
 * @param {unknown} text
 * @param {{ secrets?: string[], home?: string, user?: string, host?: string }} [opts]
 * @returns {string}
 */
export function redactTail(text, opts = {}) {
  const normalized = normalizeTail(text);
  /** @type {string[]} */
  const out = [];
  let chunk = '';
  const scrubChunk = (/** @type {string} */ textChunk) =>
    redactForIssue(textChunk, { ...opts, max: Number.MAX_SAFE_INTEGER })
      .replace(EXTRA_ENV_ASSIGN_RE, '$1[REDACTED]')
      .replace(TYPESAFE_KEY_RE, '[REDACTED]')
      .replace(WSL_USER_PATH_RE, '~')
      .replace(WIN_FWD_USER_PATH_RE, '~');
  const flush = () => {
    if (!chunk) return;
    out.push(scrubChunk(chunk));
    chunk = '';
  };
  for (const line of normalized.split('\n')) {
    if (line.length > REDACT_CHUNK) {
      flush();
      let scrubbedLine = '';
      for (let i = 0; i < line.length; i += REDACT_CHUNK) {
        scrubbedLine += scrubChunk(line.slice(i, i + REDACT_CHUNK));
      }
      out.push(scrubbedLine);
      continue;
    }
    if (chunk.length + line.length + 1 > REDACT_CHUNK) flush();
    chunk += chunk ? `\n${line}` : line;
  }
  flush();
  return out.join('\n');
}

/**
 * Compact 1-line redacted root-cause hint extracted from the tail lines.
 *
 * @param {string[]} lines
 * @returns {string | null}
 */
export function extractHint(lines) {
  const nonEmpty = lines.map((l) => l.trim()).filter((l) => l && !PASS_LINE_RE.test(l));
  if (nonEmpty.length === 0) return null;
  let picked = null;
  for (let i = nonEmpty.length - 1; i >= 0; i -= 1) {
    if (HINT_PRIORITY_RE.test(nonEmpty[i])) {
      picked = nonEmpty[i];
      break;
    }
  }
  const raw = (picked ?? nonEmpty[nonEmpty.length - 1]).replace(/\s+/g, ' ').trim();
  return raw.length > MAX_HINT_CHARS ? `${raw.slice(0, MAX_HINT_CHARS - 1)}…` : raw;
}

/**
 * Format a compact single-line hint string.
 *
 * @param {string} line
 * @returns {string}
 */
function formatHint(line) {
  const clean = String(line).replace(/\s+/g, ' ').trim();
  return clean.length > MAX_HINT_CHARS ? `${clean.slice(0, MAX_HINT_CHARS - 1)}…` : clean;
}

/**
 * Deterministic rules-first classification on an already-redacted log tail.
 * Returns null when the tail is ambiguous and should be routed to Jev.
 *
 * @param {string} redactedText
 * @param {{ exitCode?: number | null, exitStatus?: string | null }} [meta]
 * @returns {{ category: JevFailureCategory, recommendedAction: string, confidence: number, source: 'rules', jevTokens: 0, rule: string, hint: string | null } | null}
 */
export function classifyByRules(redactedText, meta = {}) {
  const lines = String(redactedText ?? '').split('\n');
  const activeLines = lines.filter((line) => line.trim() && !PASS_LINE_RE.test(line));
  const nonTitleLines = activeLines.filter((line) => !TEST_TITLE_RE.test(line));

  // Explicit git conflict markers in the tail (both <<<<<<< and >>>>>>> present).
  const hasConflictStart = nonTitleLines.some((l) => l.startsWith('<<<<<<< '));
  const hasConflictEnd = nonTitleLines.some((l) => l.startsWith('>>>>>>> '));

  for (const rule of RULES) {
    const pool = rule.allowTitles ? activeLines : nonTitleLines;
    const hit = pool.find((line) => rule.re.test(line));
    if (hit !== undefined) {
      return {
        category: rule.category,
        recommendedAction: RECOMMENDED_ACTIONS[rule.category],
        confidence: 1,
        source: 'rules',
        jevTokens: 0,
        rule: rule.id,
        hint: formatHint(hit),
      };
    }
    if (rule.id === 'git-rebase-apply-failed' && hasConflictStart && hasConflictEnd) {
      return {
        category: 'git_merge_conflict',
        recommendedAction: RECOMMENDED_ACTIONS.git_merge_conflict,
        confidence: 1,
        source: 'rules',
        jevTokens: 0,
        rule: 'git-conflict-markers',
        hint: 'Unresolved git conflict markers (<<<<<<< / >>>>>>>) in tail output',
      };
    }
  }

  // Deterministic OOM exit code (137 = SIGKILL) paired with a kill signature.
  if (meta.exitCode === 137 && nonTitleLines.some((l) => /\b(?:Killed|SIGKILL|out of memory)\b/i.test(l))) {
    return {
      category: 'transient_infra_or_rate_limit',
      recommendedAction: RECOMMENDED_ACTIONS.transient_infra_or_rate_limit,
      confidence: 1,
      source: 'rules',
      jevTokens: 0,
      rule: 'exit-137-killed',
      hint: extractHint(nonTitleLines),
    };
  }

  return null;
}

/**
 * Build the TypeSafe Jev request body with redacted tail strictly <= MAX_JEV_TAIL_BYTES.
 *
 * @param {{ tail: string, exitCode?: number | null, exitStatus?: string | null }} input
 */
export function buildJevRequest({ tail, exitCode = null, exitStatus = null }) {
  const boundedTail = capUtf8Tail(tail, MAX_JEV_TAIL_BYTES);
  /** @type {Record<string, unknown>} */
  const state = { log_tail: boundedTail };
  if (typeof exitStatus === 'string' && exitStatus.trim()) {
    state.exit_status = exitStatus.trim().slice(0, 64);
  }
  if (typeof exitCode === 'number' && Number.isInteger(exitCode)) {
    state.exit_code = exitCode;
  }
  return {
    model: JEV_MODEL,
    state,
    questions: JEV_QUESTIONS,
  };
}

/**
 * Strictly validate a Jev API response body; returns null on any malformed shape.
 *
 * @param {unknown} body
 * @returns {{ choice: JevFailureCategory, probabilities: Record<JevFailureCategory, number>, hasClearCause: number, model: string, inputTokens: number, outputTokens: number, totalTokens: number } | null}
 */
export function parseJevResponse(body) {
  if (!body || typeof body !== 'object') return null;
  const b = /** @type {any} */ (body);
  const cat = b?.answers?.failure_category;
  const clear = b?.answers?.has_clear_cause;
  if (!cat || cat.type !== 'choice' || !JEV_CATEGORIES.includes(cat.choice)) return null;
  if (!cat.probabilities || typeof cat.probabilities !== 'object') return null;
  if (typeof cat.probabilities[cat.choice] !== 'number') return null;
  /** @type {Record<string, number>} */
  const probabilities = {};
  for (const name of JEV_CATEGORIES) {
    const p = cat.probabilities[name];
    if (p !== undefined && (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1)) return null;
    probabilities[name] = typeof p === 'number' ? p : 0;
  }
  if (typeof probabilities[cat.choice] !== 'number' || !Number.isFinite(probabilities[cat.choice])) return null;
  if (
    !clear ||
    clear.type !== 'noul' ||
    typeof clear.noul !== 'number' ||
    !Number.isFinite(clear.noul) ||
    clear.noul < 0 ||
    clear.noul > 1
  ) {
    return null;
  }
  const rawIn = b?.usage?.input_tokens;
  const rawOut = b?.usage?.output_tokens;
  const inputTokens = typeof rawIn === 'number' && Number.isFinite(rawIn) && rawIn >= 0 ? Math.trunc(rawIn) : 0;
  const outputTokens = typeof rawOut === 'number' && Number.isFinite(rawOut) && rawOut >= 0 ? Math.trunc(rawOut) : 0;
  return {
    choice: /** @type {JevFailureCategory} */ (cat.choice),
    probabilities: /** @type {Record<JevFailureCategory, number>} */ (probabilities),
    hasClearCause: clear.noul,
    model: typeof b.model === 'string' && b.model ? b.model : JEV_MODEL,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

/**
 * Call TypeSafe Jev. Never throws: returns `{ status: 'ok', answer }` or `{ status: 'skipped' | 'error', reason }`.
 *
 * @param {object} request
 * @param {{ apiKey?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} [opts]
 * @returns {Promise<{ status: 'ok', answer: NonNullable<ReturnType<typeof parseJevResponse>> } | { status: 'skipped' | 'error', reason: string }>}
 */
export async function askJev(request, { apiKey, fetchImpl = globalThis.fetch, timeoutMs = JEV_TIMEOUT_MS } = {}) {
  const trimmedKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!trimmedKey) return { status: 'skipped', reason: 'missing_api_key' };
  if (typeof fetchImpl !== 'function') return { status: 'error', reason: 'no_fetch' };
  const safeTimeout = Math.max(1, Math.trunc(Number(timeoutMs) || JEV_TIMEOUT_MS));
  let res;
  try {
    res = await fetchImpl(JEV_URL, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${trimmedKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(safeTimeout),
    });
  } catch (err) {
    const name = /** @type {any} */ (err)?.name;
    return {
      status: 'error',
      reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error',
    };
  }
  if (!res || res.status !== 200) {
    try {
      await /** @type {any} */ (res)?.body?.cancel?.();
    } catch {
      // Best-effort cancellation of unused HTTP error response body.
    }
    return { status: 'error', reason: `http_${Number(res?.status) || 0}` };
  }
  let body;
  try {
    const stream = /** @type {any} */ (res).body;
    if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;
      for await (const chunk of stream) {
        const part = Buffer.isBuffer(chunk)
          ? chunk
          : chunk instanceof Uint8Array
            ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : Buffer.from(String(chunk), 'utf8');
        total += part.length;
        if (total > MAX_JEV_RESPONSE_BYTES) {
          try {
            await stream.cancel?.();
          } catch {
            // Best-effort cancellation of oversized response stream.
          }
          return { status: 'error', reason: 'malformed_output' };
        }
        chunks.push(part);
      }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } else {
      body = await res.json();
    }
  } catch (err) {
    const name = /** @type {any} */ (err)?.name;
    return {
      status: 'error',
      reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'malformed_output',
    };
  }
  const answer = parseJevResponse(body);
  return answer ? { status: 'ok', answer } : { status: 'error', reason: 'malformed_output' };
}

/**
 * Build a fail-open `unknown` fallback result.
 *
 * @param {{ reason: string, shadow: boolean, confidence?: number, jevTokens?: number, hint?: string | null }} opts
 * @returns {ClassificationResult}
 */
function fallbackResult({ reason, shadow, confidence = 0, jevTokens = 0, hint = null }) {
  return {
    category: 'unknown',
    recommendedAction: RECOMMENDED_ACTIONS.unknown,
    confidence,
    source: 'fallback',
    jevTokens,
    shadow,
    rule: null,
    reason,
    hint,
  };
}

/**
 * Classify a worker failure/timeout tail log: bounded tail -> redact -> rules-first -> Jev fallback -> fail-open unknown.
 *
 * @param {{
 *   rawLog: string | Buffer | Uint8Array | null | undefined,
 *   exitCode?: number | null,
 *   exitStatus?: string | null,
 *   tailBytes?: number,
 *   minConfidence?: number,
 *   timeoutMs?: number,
 *   shadow?: boolean,
 *   env?: Record<string, string | undefined>,
 *   identity?: { home?: string, user?: string, host?: string },
 *   secrets?: string[],
 *   fetchImpl?: typeof fetch,
 * }} opts
 * @returns {Promise<ClassificationResult>}
 */
export async function classifyWorkerFailure({
  rawLog,
  exitCode = null,
  exitStatus = null,
  tailBytes = DEFAULT_TAIL_BYTES,
  minConfidence = DEFAULT_MIN_CONFIDENCE,
  timeoutMs = JEV_TIMEOUT_MS,
  shadow = false,
  env = process.env,
  identity = {},
  secrets = [],
  fetchImpl = globalThis.fetch,
}) {
  const buf = Buffer.isBuffer(rawLog)
    ? rawLog
    : rawLog instanceof Uint8Array
      ? Buffer.from(rawLog.buffer, rawLog.byteOffset, rawLog.byteLength)
      : Buffer.from(String(rawLog ?? ''), 'utf8');

  const bounded = readTailBytesFromBuffer(buf, tailBytes).text;
  const allSecrets = [...collectEnvSecrets(env), ...(Array.isArray(secrets) ? secrets : [])];
  const redacted = redactTail(bounded, { ...identity, secrets: allSecrets });
  const lines = redacted.split('\n');
  const hint = extractHint(lines);

  if (!redacted.trim()) {
    return fallbackResult({ reason: 'empty_log', shadow, hint: null });
  }

  const ruleHit = classifyByRules(redacted, { exitCode, exitStatus });
  if (ruleHit) {
    return {
      category: ruleHit.category,
      recommendedAction: ruleHit.recommendedAction,
      confidence: ruleHit.confidence,
      source: 'rules',
      jevTokens: 0,
      shadow,
      rule: ruleHit.rule,
      reason: null,
      hint: ruleHit.hint ?? hint,
    };
  }

  const request = buildJevRequest({ tail: redacted, exitCode, exitStatus });
  const jevRes = await askJev(request, {
    apiKey: env?.TYPESAFE_API_KEY,
    fetchImpl,
    timeoutMs,
  });

  if (jevRes.status !== 'ok') {
    return fallbackResult({ reason: jevRes.reason, shadow, hint });
  }

  const { answer } = jevRes;
  const choiceProb = answer.probabilities[answer.choice] ?? 0;
  const threshold = Number.isFinite(minConfidence) ? minConfidence : DEFAULT_MIN_CONFIDENCE;

  if (answer.hasClearCause < MIN_CLEAR_CAUSE_NOUL) {
    return fallbackResult({
      reason: 'insufficient_evidence',
      shadow,
      confidence: Number(Math.min(choiceProb, answer.hasClearCause).toFixed(4)),
      jevTokens: answer.totalTokens,
      hint,
    });
  }

  if (choiceProb < threshold) {
    return fallbackResult({
      reason: 'low_confidence',
      shadow,
      confidence: Number(choiceProb.toFixed(4)),
      jevTokens: answer.totalTokens,
      hint,
    });
  }

  return {
    category: answer.choice,
    recommendedAction: RECOMMENDED_ACTIONS[answer.choice],
    confidence: Number(choiceProb.toFixed(4)),
    source: 'jev',
    jevTokens: answer.totalTokens,
    shadow,
    rule: null,
    reason: null,
    hint,
  };
}

/**
 * Parse and validate CLI arguments.
 *
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      log: { type: 'string' },
      'tail-bytes': { type: 'string' },
      'exit-code': { type: 'string' },
      status: { type: 'string' },
      'min-confidence': { type: 'string' },
      'timeout-ms': { type: 'string' },
      json: { type: 'boolean', default: false },
      shadow: { type: 'boolean', default: false },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) return { help: true };
  if (positionals.length > 1) throw new Error('expected at most one positional log file path');
  if (values.log !== undefined && !values.log.trim()) throw new Error('--log must be a non-empty path or "-"');
  if (values.out !== undefined && !values.out.trim()) throw new Error('--out must be a non-empty file path');
  if (values.log && positionals.length === 1) throw new Error('specify either --log or a positional path, not both');

  const logPath = values.log ?? positionals[0] ?? '-';

  let tailBytes = DEFAULT_TAIL_BYTES;
  if (values['tail-bytes'] !== undefined) {
    if (!/^[1-9]\d{0,6}$/.test(values['tail-bytes'])) {
      throw new Error(`--tail-bytes must be an integer between 1 and ${MAX_TAIL_BYTES}`);
    }
    tailBytes = Number(values['tail-bytes']);
    if (tailBytes < 1 || tailBytes > MAX_TAIL_BYTES) {
      throw new Error(`--tail-bytes must be an integer between 1 and ${MAX_TAIL_BYTES}`);
    }
  }

  /** @type {number | null} */
  let exitCode = null;
  if (values['exit-code'] !== undefined) {
    if (!/^-?\d{1,5}$/.test(values['exit-code'])) throw new Error('--exit-code must be an integer');
    exitCode = Number(values['exit-code']);
  }

  let minConfidence = DEFAULT_MIN_CONFIDENCE;
  if (values['min-confidence'] !== undefined) {
    const parsed = Number(values['min-confidence']);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
      throw new Error('--min-confidence must be a number between 0 and 1');
    }
    minConfidence = parsed;
  }

  let timeoutMs = JEV_TIMEOUT_MS;
  if (values['timeout-ms'] !== undefined) {
    if (!/^[1-9]\d{0,6}$/.test(values['timeout-ms'])) throw new Error('--timeout-ms must be a positive integer');
    timeoutMs = Number(values['timeout-ms']);
  }

  return {
    help: false,
    logPath,
    tailBytes,
    exitCode,
    exitStatus: values.status ?? null,
    minConfidence,
    timeoutMs,
    json: Boolean(values.json),
    shadow: Boolean(values.shadow),
    out: values.out || null,
  };
}

/**
 * Format a compact human-readable line for CLI output when `--json` is not set.
 *
 * @param {ClassificationResult} result
 * @returns {string}
 */
export function formatHumanResult(result) {
  const modeTag = result.shadow ? ' [shadow]' : '';
  const detail = result.rule
    ? ` rule=${result.rule}`
    : result.reason
      ? ` reason=${result.reason}`
      : '';
  const line = `category=${result.category} action=${result.recommendedAction} confidence=${result.confidence.toFixed(2)} source=${result.source} jevTokens=${result.jevTokens}${detail}${modeTag}`;
  return result.hint ? `${line}\nhint: ${result.hint}\n` : `${line}\n`;
}

/**
 * CLI entry point. Exits 2 on invalid arguments; fails open with exit 0 on runtime/API issues.
 *
 * @param {string[]} argv
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   stdin?: AsyncIterable<string | Buffer | Uint8Array>,
 *   fetchImpl?: typeof fetch,
 *   identity?: { home?: string, user?: string, host?: string },
 *   stdout?: (s: string) => void,
 *   stderr?: (s: string) => void,
 * }} [deps]
 * @returns {Promise<number>}
 */
export async function main(
  argv,
  {
    env = process.env,
    stdin = process.stdin,
    fetchImpl = globalThis.fetch,
    identity = {},
    stdout = (s) => process.stdout.write(s),
    stderr = (s) => process.stderr.write(s),
  } = {},
) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    stderr(`classify-worker-failure-jev: ${/** @type {Error} */ (err).message}\n${USAGE}`);
    return 2;
  }

  if (opts.help) {
    stdout(USAGE);
    return 0;
  }

  /** @type {ClassificationResult} */
  let result;
  if (opts.logPath === '-') {
    try {
      const read = await readTailFromStream(stdin, opts.tailBytes);
      result = await classifyWorkerFailure({
        rawLog: read.text,
        exitCode: opts.exitCode,
        exitStatus: opts.exitStatus,
        tailBytes: opts.tailBytes,
        minConfidence: opts.minConfidence,
        timeoutMs: opts.timeoutMs,
        shadow: opts.shadow,
        env,
        identity,
        fetchImpl,
      });
    } catch {
      result = fallbackResult({ reason: 'stdin_read_error', shadow: opts.shadow });
      stderr('classify-worker-failure-jev: failed to read stdin (fail-open fallback)\n');
    }
  } else {
    const fileRead = readTailBytesFromFile(opts.logPath, opts.tailBytes);
    if (!fileRead.ok) {
      result = fallbackResult({ reason: fileRead.reason, shadow: opts.shadow });
      stderr(`classify-worker-failure-jev: could not read log (${fileRead.reason}); failing open\n`);
    } else {
      result = await classifyWorkerFailure({
        rawLog: fileRead.text,
        exitCode: opts.exitCode,
        exitStatus: opts.exitStatus,
        tailBytes: opts.tailBytes,
        minConfidence: opts.minConfidence,
        timeoutMs: opts.timeoutMs,
        shadow: opts.shadow,
        env,
        identity,
        fetchImpl,
      });
    }
  }

  if (opts.out) {
    try {
      writeFileAtomic(path.resolve(opts.out), `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
    } catch (err) {
      stderr(`classify-worker-failure-jev: could not write --out: ${/** @type {Error} */ (err).message}\n`);
    }
  }

  stdout(opts.json ? `${JSON.stringify(result)}\n` : formatHumanResult(result));
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main(process.argv.slice(2));
}

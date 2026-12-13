#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../src/fs-safe.js';
import { isInsideDir } from './external-tool.mjs';

export const DEFAULT_JEV_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const DEFAULT_JEV_MODEL = 'jev-1.14.0';
export const DEFAULT_NOUL_THRESHOLD = 0.8;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const TYPESAFE_API_KEY_ENV = 'TYPESAFE_API_KEY';

export const AUDIT_TYPE_BOUNDED = 'bounded-evidence-verification';
export const AUDIT_TYPE_DISCOVERY = 'independent-discovery';
export const VALID_AUDIT_TYPES = Object.freeze([AUDIT_TYPE_BOUNDED, AUDIT_TYPE_DISCOVERY]);

const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
const HASH_LINE_SUFFIX_RE = /#L(\d+)(?:-L?(\d+))?$/;
const COLON_LINE_SUFFIX_RE = /:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const MAX_ERROR_SNIPPET_CHARS = 240;
const MAX_CITED_FILE_BYTES = 4 * 1024 * 1024;
const MAX_GROUNDED_EXCERPT_CHARS = 16 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_STDIN_BYTES = 32 * 1024 * 1024;
const MIN_EXCERPT_NONSPACE_CHARS = 4;
const SENSITIVE_BASENAME_RE =
  /^(?:\.env(?:\.[^/]+)?|\.npmrc|\.netrc|\.pypirc|\.htpasswd|id_(?:rsa|ed25519|ecdsa|dsa)|credentials\.json)$/i;
const ENV_TEMPLATE_BASENAME_RE = /^\.env\.(?:example|sample|template)$/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;
const NONBLOCK_READ_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOCTTY || 0);
const NOFOLLOW_READ_FLAGS = NONBLOCK_READ_FLAGS | (fs.constants.O_NOFOLLOW || 0);

// Keep all Jev question wording, criteria, and shared state in one auditable block.
export const JEV_VERIFICATION_PROMPT = Object.freeze({
  state: Object.freeze({
    task: 'bounded-evidence-verification',
    rule: 'Judge only whether the cited excerpt directly supports the stated claim without relying on outside context or unstated assumptions.',
  }),
  question: 'Does the cited excerpt directly support the stated claim?',
  criteria: Object.freeze({
    true: 'The cited excerpt explicitly states or directly demonstrates everything asserted by the claim.',
    false: 'The cited excerpt contradicts the claim, omits key facts required by the claim, or addresses a different subject.',
  }),
});

/**
 * @typedef {{
 *   id?: string,
 *   claim: string,
 *   citation: string,
 *   excerpt: string,
 * }} EvidenceClaimInput
 */

/**
 * @typedef {{ start: number, end: number }} LineRange
 */

/**
 * @typedef {{
 *   ok: boolean,
 *   raw: string,
 *   filePath: string | null,
 *   lines: LineRange | null,
 *   reason: string | null,
 *   detail: string | null,
 * }} ParsedCitation
 */

/**
 * @typedef {{
 *   exists: boolean,
 *   resolvedPath: string | null,
 *   lines: LineRange | null,
 *   lineCount: number | null,
 *   citedText: string | null,
 *   reason: string | null,
 *   detail: string | null,
 * }} CitationCheckResult
 */

/**
 * @typedef {{
 *   index: number,
 *   id: string,
 *   claim: string,
 *   citation: string,
 *   resolvedPath: string | null,
 *   lines: LineRange | null,
 *   citationExists: boolean,
 *   excerptMatchesFile: boolean | null,
 *   noul: number | null,
 *   threshold: number,
 *   status: 'supported' | 'escalate',
 *   escalated: boolean,
 *   reason: string,
 *   detail: string | null,
 * }} ClaimVerificationResult
 */

/**
 * @typedef {{
 *   index: number,
 *   id: string,
 *   claim: string,
 *   citation: string,
 *   noul: number | null,
 *   threshold: number,
 *   reason: string,
 *   detail: string | null,
 * }} EscalatedClaim
 */

/**
 * @typedef {{
 *   schemaVersion: number,
 *   model: string,
 *   requestedModel: string,
 *   endpoint: string,
 *   threshold: number,
 *   auditType: string,
 *   suppressIndependentDiscovery: false,
 *   canSkipSecondVerificationPass: boolean,
 *   apiCalled: boolean,
 *   degraded: boolean,
 *   degradedReason: string | null,
 *   error: string | null,
 *   usage: { input_tokens: number, output_tokens: number } | null,
 *   summary: {
 *     total: number,
 *     supported: number,
 *     escalated: number,
 *     deterministicFailures: number,
 *     jevEvaluated: number,
 *     jevSupported: number,
 *     jevEscalated: number,
 *   },
 *   results: ClaimVerificationResult[],
 *   escalate: EscalatedClaim[],
 * }} VerificationReport
 */

/**
 * Strip C0/C1 terminal control characters so untrusted input cannot inject escape sequences into text reports.
 *
 * @param {unknown} value
 * @returns {string}
 */
function sanitizeForTerminal(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
}

/**
 * Redact bearer tokens, API keys, and control characters from error strings.
 *
 * @param {unknown} value
 * @param {string} [secretKey]
 * @returns {string}
 */
export function redactSecrets(value, secretKey = '') {
  let text = typeof value === 'string' ? value : value instanceof Error ? value.message : String(value ?? '');
  if (secretKey && secretKey.length >= 4) {
    text = text.replaceAll(secretKey, '[REDACTED]');
  }
  text = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(TYPESAFE_API_KEY\s*[:=]\s*)[^\s,;'"`]+/gi, '$1[REDACTED]')
    .replace(/\b(?:ts|sk|api|key)_[A-Za-z0-9_-]{8,}\b/gi, '[REDACTED]')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim();
  if (text.length > MAX_ERROR_SNIPPET_CHARS) {
    return `${text.slice(0, MAX_ERROR_SNIPPET_CHARS)}...`;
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
 * Parse a citation path with optional line or line-range suffix (`file.js:10`, `file.js:10-20`,
 * `file.js:10:4-20:8`, `file.js#L10`, `file.js#L10-L20`).
 *
 * @param {unknown} rawCitation
 * @returns {ParsedCitation}
 */
export function parseCitation(rawCitation) {
  if (typeof rawCitation !== 'string' || !rawCitation.trim()) {
    return {
      ok: false,
      raw: typeof rawCitation === 'string' ? rawCitation : '',
      filePath: null,
      lines: null,
      reason: 'missing_citation',
      detail: 'Citation must be a non-empty file path string',
    };
  }
  const raw = rawCitation.trim();
  if (CTRL_CHAR_RE.test(raw)) {
    return {
      ok: false,
      raw,
      filePath: null,
      lines: null,
      reason: 'invalid_citation',
      detail: 'Citation contains control characters',
    };
  }
  if (URI_SCHEME_RE.test(raw) || raw.startsWith('\\\\') || raw.startsWith('//')) {
    return {
      ok: false,
      raw,
      filePath: null,
      lines: null,
      reason: 'invalid_citation',
      detail: 'Citation must be a local file path, not a URI or UNC path',
    };
  }

  let filePart = raw;
  /** @type {LineRange | null} */
  let lines = null;

  const hashMatch = HASH_LINE_SUFFIX_RE.exec(raw);
  if (hashMatch) {
    filePart = raw.slice(0, hashMatch.index);
    const start = Number.parseInt(hashMatch[1], 10);
    const end = hashMatch[2] ? Number.parseInt(hashMatch[2], 10) : start;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
      return {
        ok: false,
        raw,
        filePath: null,
        lines: null,
        reason: 'invalid_citation',
        detail: `Invalid line range in citation: ${raw}`,
      };
    }
    lines = { start, end };
  } else if (raw.includes('#')) {
    return {
      ok: false,
      raw,
      filePath: null,
      lines: null,
      reason: 'invalid_citation',
      detail: `Unsupported fragment syntax in citation: ${raw}`,
    };
  } else {
    const colonMatch = COLON_LINE_SUFFIX_RE.exec(raw);
    if (colonMatch) {
      filePart = raw.slice(0, colonMatch.index);
      const start = Number.parseInt(colonMatch[1], 10);
      const end = colonMatch[2] ? Number.parseInt(colonMatch[2], 10) : start;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
        return {
          ok: false,
          raw,
          filePath: null,
          lines: null,
          reason: 'invalid_citation',
          detail: `Invalid line range in citation: ${raw}`,
        };
      }
      lines = { start, end };
    }
  }

  const trimmedFile = filePart.trim();
  if (!trimmedFile) {
    return {
      ok: false,
      raw,
      filePath: null,
      lines: null,
      reason: 'invalid_citation',
      detail: 'Citation is missing a file path before line specifier',
    };
  }

  return {
    ok: true,
    raw,
    filePath: trimmedFile,
    lines,
    reason: null,
    detail: null,
  };
}

/**
 * Split file text into lines uniformly across LF (`\n`), CRLF (`\r\n`), and CR (`\r`).
 * Trailing final line break does not add an extra empty line.
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitTextLines(text) {
  if (!text) return [];
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const trimmedTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return trimmedTrailing.split('\n');
}

/**
 * Normalize whitespace, line endings, and curly quotes for deterministic excerpt grounding checks.
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeForExcerptMatch(text) {
  return text
    .replaceAll('\u201c', '"')
    .replaceAll('\u201d', '"')
    .replaceAll('\u2018', "'")
    .replaceAll('\u2019', "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Read bounded UTF-8 bytes from an already-open regular file descriptor.
 *
 * @param {number} fd
 * @param {number} maxBytes
 * @param {typeof fs} [fsOps]
 * @returns {string}
 */
function readFdUtf8Bounded(fd, maxBytes, fsOps = fs) {
  const chunkSize = Math.min(64 * 1024, maxBytes + 1);
  const buf = Buffer.allocUnsafe(chunkSize);
  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  while (true) {
    const n = fsOps.readSync(fd, buf, 0, buf.length, null);
    if (n <= 0) break;
    total += n;
    if (total > maxBytes) {
      throw Object.assign(new Error(`File exceeds maximum allowed size (${maxBytes} bytes)`), {
        code: 'EFBIG',
      });
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Normalize a relative citation path for cross-platform lookup on POSIX and Windows.
 *
 * @param {string} filePath
 * @param {string} platform
 * @returns {string}
 */
function normalizeCitationFilePath(filePath, platform) {
  if (platform === 'win32') return filePath;
  // Convert Windows-style relative separators (`src\api.js`) on POSIX/WSL hosts.
  return filePath.replaceAll('\\', '/');
}

/**
 * Detect whether a file path is a Windows drive-rooted path (`C:\...` or `C:/...`).
 *
 * @param {string} filePath
 * @returns {boolean}
 */
function isWindowsDrivePath(filePath) {
  return /^[A-Za-z]:[\\/]/.test(filePath);
}

/**
 * Reject sensitive repository paths (`.git/**`, `.env*`, private keys, credential files) so
 * model-generated citations can never exfiltrate local secrets to an external API.
 *
 * @param {string} relPosix
 * @returns {boolean}
 */
function isSensitiveCitationPath(relPosix) {
  const segments = relPosix.split('/');
  for (const seg of segments) {
    if (seg.toLowerCase() === '.git') return true;
  }
  const base = segments[segments.length - 1] || '';
  if (ENV_TEMPLATE_BASENAME_RE.test(base)) return false;
  if (SENSITIVE_BASENAME_RE.test(base) || SENSITIVE_EXT_RE.test(base)) return true;
  return false;
}

/**
 * Linear-time O(N) normalized substring search mapping the matched span back to full source lines.
 *
 * @param {string[]} allLines
 * @param {string} normExcerpt
 * @returns {{ startIdx: number, endIdx: number } | null}
 */
function findEnclosingLineSpan(allLines, normExcerpt) {
  /** @type {string[]} */
  const normChars = [];
  /** @type {number[]} */
  const lineOfChar = [];
  let pendingSpace = false;

  for (let lineIdx = 0; lineIdx < allLines.length; lineIdx++) {
    const line = allLines[lineIdx];
    for (let i = 0; i < line.length; i++) {
      let ch = line[i];
      if (ch === '\u201c' || ch === '\u201d') ch = '"';
      else if (ch === '\u2018' || ch === '\u2019') ch = "'";
      if (/\s/.test(ch)) {
        if (normChars.length > 0) pendingSpace = true;
        continue;
      }
      if (pendingSpace) {
        normChars.push(' ');
        lineOfChar.push(lineIdx);
        pendingSpace = false;
      }
      normChars.push(ch);
      lineOfChar.push(lineIdx);
    }
    if (normChars.length > 0) pendingSpace = true;
  }

  const normFull = normChars.join('');
  const matchStart = normFull.indexOf(normExcerpt);
  if (matchStart < 0) return null;
  const matchEnd = matchStart + normExcerpt.length - 1;
  return {
    startIdx: lineOfChar[matchStart],
    endIdx: lineOfChar[matchEnd],
  };
}

/**
 * Ground a caller-provided excerpt against actual file lines read from disk so Jev always sees
 * complete, unedited source lines (never a cherry-picked mid-line or mid-token substring).
 *
 * @param {string[]} allLines
 * @param {LineRange | null} lines
 * @param {string} excerpt
 * @returns {{ matched: boolean, groundedText: string | null, reason: string | null, detail: string | null }}
 */
function groundExcerptInSource(allLines, lines, excerpt) {
  const normExcerpt = normalizeForExcerptMatch(excerpt);
  if (!normExcerpt) {
    return {
      matched: false,
      groundedText: null,
      reason: 'missing_excerpt',
      detail: 'Cited excerpt must be a non-empty string',
    };
  }
  const nonSpaceLen = normExcerpt.replace(/\s+/g, '').length;
  if (nonSpaceLen < MIN_EXCERPT_NONSPACE_CHARS) {
    return {
      matched: false,
      groundedText: null,
      reason: 'excerpt_too_short',
      detail: `Cited excerpt must contain at least ${MIN_EXCERPT_NONSPACE_CHARS} non-whitespace characters`,
    };
  }

  if (lines) {
    const sliceText = allLines.slice(lines.start - 1, lines.end).join('\n');
    if (!normalizeForExcerptMatch(sliceText).includes(normExcerpt)) {
      return {
        matched: false,
        groundedText: null,
        reason: 'excerpt_mismatch',
        detail: `Provided excerpt was not found in cited lines ${lines.start}-${lines.end}`,
      };
    }
    if (sliceText.length > MAX_GROUNDED_EXCERPT_CHARS) {
      return {
        matched: false,
        groundedText: null,
        reason: 'cited_excerpt_too_large',
        detail: `Cited source slice (${sliceText.length} chars) exceeds ${MAX_GROUNDED_EXCERPT_CHARS}-char Jev bound`,
      };
    }
    return { matched: true, groundedText: sliceText, reason: null, detail: null };
  }

  // File-only citation: map the normalized match to its enclosing whole lines in O(N) time
  // and send only the matched lines (never the entire file).
  const span = findEnclosingLineSpan(allLines, normExcerpt);
  if (!span) {
    return {
      matched: false,
      groundedText: null,
      reason: 'excerpt_mismatch',
      detail: 'Provided excerpt was not found in cited file',
    };
  }

  const candidate = allLines.slice(span.startIdx, span.endIdx + 1).join('\n');
  if (candidate.length > MAX_GROUNDED_EXCERPT_CHARS) {
    return {
      matched: false,
      groundedText: null,
      reason: 'cited_excerpt_too_large',
      detail: `Enclosing source lines (${candidate.length} chars) exceed ${MAX_GROUNDED_EXCERPT_CHARS}-char Jev bound`,
    };
  }
  return { matched: true, groundedText: candidate, reason: null, detail: null };
}

/**
 * Deterministically check whether a cited file (and optional line range) exists inside `rootDir`.
 * Uses realpath containment and non-blocking `O_NOFOLLOW` open + `fstatSync` on the resolved leaf.
 *
 * @param {unknown} citation
 * @param {{ rootDir?: string, realRoot?: string, platform?: string, fsOps?: typeof fs }} [options]
 * @returns {CitationCheckResult}
 */
export function checkCitationExists(citation, options = {}) {
  const parsed = parseCitation(citation);
  if (!parsed.ok || !parsed.filePath) {
    return {
      exists: false,
      resolvedPath: null,
      lines: null,
      lineCount: null,
      citedText: null,
      reason: parsed.reason || 'invalid_citation',
      detail: parsed.detail || 'Invalid citation',
    };
  }

  const fsOps = options.fsOps || fs;
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path;

  let realRoot = options.realRoot || null;
  if (!realRoot) {
    const rootDir = options.rootDir || process.cwd();
    try {
      realRoot = fsOps.realpathSync(rootDir);
    } catch (err) {
      return {
        exists: false,
        resolvedPath: null,
        lines: parsed.lines,
        lineCount: null,
        citedText: null,
        reason: 'citation_not_found',
        detail: `Workspace root does not exist: ${redactSecrets(err)}`,
      };
    }
  }

  if (platform !== 'win32' && isWindowsDrivePath(parsed.filePath)) {
    return {
      exists: false,
      resolvedPath: null,
      lines: parsed.lines,
      lineCount: null,
      citedText: null,
      reason: 'citation_outside_root',
      detail: 'Windows drive-rooted citation cannot resolve inside POSIX workspace root',
    };
  }

  const normalizedInput = normalizeCitationFilePath(parsed.filePath, platform);
  const candidatePath = pathMod.resolve(realRoot, normalizedInput);
  if (!isInsideDir(candidatePath, realRoot, platform)) {
    return {
      exists: false,
      resolvedPath: null,
      lines: parsed.lines,
      lineCount: null,
      citedText: null,
      reason: 'citation_outside_root',
      detail: `Citation escapes workspace root: ${parsed.filePath}`,
    };
  }

  let realTarget;
  try {
    realTarget = fsOps.realpathSync(candidatePath);
  } catch (err) {
    const code = /** @type {Error} */ (err)?.code;
    const isNotFound = code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'ENAMETOOLONG';
    return {
      exists: false,
      resolvedPath: null,
      lines: parsed.lines,
      lineCount: null,
      citedText: null,
      reason: 'citation_not_found',
      detail: isNotFound
        ? `Cited file not found: ${parsed.filePath}`
        : `Unable to resolve cited file (${code || 'error'}): ${parsed.filePath}`,
    };
  }

  if (!isInsideDir(realTarget, realRoot, platform)) {
    return {
      exists: false,
      resolvedPath: null,
      lines: parsed.lines,
      lineCount: null,
      citedText: null,
      reason: 'citation_outside_root',
      detail: `Cited symlink resolves outside workspace root: ${parsed.filePath}`,
    };
  }

  const relPosix = pathMod.relative(realRoot, realTarget).split(pathMod.sep).join('/');
  if (!relPosix) {
    return {
      exists: false,
      resolvedPath: null,
      lines: parsed.lines,
      lineCount: null,
      citedText: null,
      reason: 'citation_not_a_file',
      detail: `Citation resolves to workspace root directory, not a file: ${parsed.filePath}`,
    };
  }
  if (isSensitiveCitationPath(relPosix)) {
    return {
      exists: false,
      resolvedPath: relPosix,
      lines: parsed.lines,
      lineCount: null,
      citedText: null,
      reason: 'citation_sensitive_path',
      detail: `Refusing to read sensitive path for external verification: ${relPosix}`,
    };
  }

  let fd;
  try {
    fd = fsOps.openSync(realTarget, NOFOLLOW_READ_FLAGS);
    const stat = fsOps.fstatSync(fd);
    if (!stat.isFile()) {
      return {
        exists: false,
        resolvedPath: relPosix,
        lines: parsed.lines,
        lineCount: null,
        citedText: null,
        reason: 'citation_not_a_file',
        detail: `Cited path is not a regular file: ${relPosix}`,
      };
    }

    if (typeof stat.size === 'number' && stat.size > MAX_CITED_FILE_BYTES) {
      return {
        exists: false,
        resolvedPath: relPosix,
        lines: parsed.lines,
        lineCount: null,
        citedText: null,
        reason: 'citation_file_too_large',
        detail: `Cited file ${relPosix} exceeds maximum verification size (${MAX_CITED_FILE_BYTES} bytes)`,
      };
    }

    const fileContent = readFdUtf8Bounded(fd, MAX_CITED_FILE_BYTES, fsOps);
    const allLines = splitTextLines(fileContent);
    const lineCount = allLines.length;

    let citedText = allLines.join('\n');
    if (parsed.lines) {
      if (parsed.lines.start > lineCount || parsed.lines.end > lineCount) {
        return {
          exists: false,
          resolvedPath: relPosix,
          lines: parsed.lines,
          lineCount,
          citedText: null,
          reason: 'citation_line_out_of_range',
          detail: `Cited lines ${parsed.lines.start}-${parsed.lines.end} exceed ${relPosix} line count (${lineCount})`,
        };
      }
      citedText = allLines.slice(parsed.lines.start - 1, parsed.lines.end).join('\n');
    }

    return {
      exists: true,
      resolvedPath: relPosix,
      lines: parsed.lines,
      lineCount,
      citedText,
      reason: null,
      detail: null,
    };
  } catch (err) {
    const code = /** @type {Error} */ (err)?.code;
    const reason =
      code === 'EISDIR'
        ? 'citation_not_a_file'
        : code === 'EFBIG'
          ? 'citation_file_too_large'
          : 'citation_not_found';
    return {
      exists: false,
      resolvedPath: relPosix,
      lines: parsed.lines,
      lineCount: null,
      citedText: null,
      reason,
      detail: `Unable to read cited file ${relPosix}: ${redactSecrets(err)}`,
    };
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup; open/read outcome was already decided.
      }
    }
  }
}

/**
 * Normalize structured input: accepts either `{ claim, citation, excerpt }[]` directly
 * or `{ claims: [...], auditType?: string }`.
 *
 * @param {unknown} rawInput
 * @returns {{ claims: EvidenceClaimInput[], auditType: string | null }}
 */
export function normalizeClaimsInput(rawInput) {
  if (Array.isArray(rawInput)) {
    return { claims: rawInput, auditType: null };
  }
  if (rawInput && typeof rawInput === 'object' && Array.isArray(/** @type {any} */ (rawInput).claims)) {
    const obj = /** @type {Record<string, any>} */ (rawInput);
    const auditType = typeof obj.auditType === 'string' && obj.auditType.trim() ? obj.auditType.trim() : null;
    return { claims: obj.claims, auditType };
  }
  throw new Error('Input must be an array of { claim, citation, excerpt } objects or { claims: [...] }');
}

/**
 * Build one batched TypeSafe System One request payload with one Noul question per eligible claim.
 *
 * @param {Array<{ questionKey: string, claim: string, citation: string, resolvedPath: string, excerpt: string }>} eligibleEntries
 * @param {{ model?: string }} [options]
 * @returns {{ model: string, state: Record<string, any>, questions: Record<string, any> }}
 */
export function buildJevRequestPayload(eligibleEntries, options = {}) {
  const model = options.model || DEFAULT_JEV_MODEL;
  /** @type {Record<string, any>} */
  const questions = {};
  for (const entry of eligibleEntries) {
    questions[entry.questionKey] = {
      type: 'noul',
      instructions: {
        question: JEV_VERIFICATION_PROMPT.question,
        claim: entry.claim,
        citation: entry.citation,
        resolved_path: entry.resolvedPath,
        excerpt: entry.excerpt,
      },
      criteria: {
        true: JEV_VERIFICATION_PROMPT.criteria.true,
        false: JEV_VERIFICATION_PROMPT.criteria.false,
      },
    };
  }
  return {
    model,
    state: { ...JEV_VERIFICATION_PROMPT.state },
    questions,
  };
}

/**
 * Build the explicit escalate list from per-claim results.
 *
 * @param {ClaimVerificationResult[]} results
 * @returns {EscalatedClaim[]}
 */
function buildEscalateList(results) {
  return results
    .filter((r) => r.escalated)
    .map((r) => ({
      index: r.index,
      id: r.id,
      claim: r.claim,
      citation: r.citation,
      noul: r.noul,
      threshold: r.threshold,
      reason: r.reason,
      detail: r.detail,
    }));
}

/**
 * Build summary counts and final report envelope.
 *
 * @param {{
 *   model: string,
 *   requestedModel: string,
 *   endpoint: string,
 *   threshold: number,
 *   auditType: string,
 *   apiCalled: boolean,
 *   degraded: boolean,
 *   degradedReason: string | null,
 *   error: string | null,
 *   usage: { input_tokens: number, output_tokens: number } | null,
 *   results: ClaimVerificationResult[],
 *   deterministicFailures: number,
 *   jevEvaluated: number,
 * }} params
 * @returns {VerificationReport}
 */
function buildReport(params) {
  const escalate = buildEscalateList(params.results);
  const supported = params.results.filter((r) => r.status === 'supported').length;
  const jevSupported = params.results.filter((r) => r.status === 'supported' && r.noul !== null).length;
  const jevEscalated = params.results.filter((r) => r.escalated && r.noul !== null).length;
  const canSkipSecondVerificationPass =
    params.auditType === AUDIT_TYPE_BOUNDED &&
    params.results.length > 0 &&
    escalate.length === 0 &&
    !params.degraded;

  return {
    schemaVersion: 1,
    model: params.model,
    requestedModel: params.requestedModel,
    endpoint: params.endpoint,
    threshold: params.threshold,
    auditType: params.auditType,
    suppressIndependentDiscovery: false,
    canSkipSecondVerificationPass,
    apiCalled: params.apiCalled,
    degraded: params.degraded,
    degradedReason: params.degradedReason,
    error: params.error,
    usage: params.usage,
    summary: {
      total: params.results.length,
      supported,
      escalated: escalate.length,
      deterministicFailures: params.deterministicFailures,
      jevEvaluated: params.jevEvaluated,
      jevSupported,
      jevEscalated,
    },
    results: params.results,
    escalate,
  };
}

/**
 * Verify a batch of `{ claim, citation, excerpt }` evidence claims:
 * 1. Deterministically verify citation path/line existence first ($0).
 * 2. Never auto-suppress independent discovery audits.
 * 3. Send one batched `jev-1.14.0` `Noul` per eligible claim (`POST /v1/systemone`, 15s timeout).
 * 4. Fail-open to escalate on missing API key, timeout, HTTP/network error, or invalid response.
 *
 * @param {EvidenceClaimInput[] | { claims: EvidenceClaimInput[], auditType?: string }} input
 * @param {{
 *   rootDir?: string,
 *   apiKey?: string,
 *   env?: Record<string, string | undefined>,
 *   endpoint?: string,
 *   model?: string,
 *   threshold?: number,
 *   timeoutMs?: number,
 *   auditType?: string,
 *   fetchImpl?: typeof fetch,
 *   signal?: AbortSignal,
 *   platform?: string,
 *   fsOps?: typeof fs,
 * }} [options]
 * @returns {Promise<VerificationReport>}
 */
export async function verifyEvidenceClaims(input, options = {}) {
  const normalized = normalizeClaimsInput(input);
  const threshold = options.threshold === undefined ? DEFAULT_NOUL_THRESHOLD : Number(options.threshold);
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new Error(`Threshold must be a finite number in (0, 1], got: ${options.threshold}`);
  }

  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : Number(options.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`timeoutMs must be a positive finite number <= ${MAX_TIMEOUT_MS}, got: ${options.timeoutMs}`);
  }

  const requestedModel = typeof options.model === 'string' && options.model.trim()
    ? options.model.trim()
    : DEFAULT_JEV_MODEL;
  if (!SAFE_MODEL_RE.test(requestedModel)) {
    throw new Error(`Invalid model identifier: ${redactSecrets(requestedModel)}`);
  }

  const auditType = options.auditType || normalized.auditType || AUDIT_TYPE_BOUNDED;
  if (!VALID_AUDIT_TYPES.includes(auditType)) {
    throw new Error(`Invalid auditType "${auditType}"; expected one of: ${VALID_AUDIT_TYPES.join(', ')}`);
  }

  const endpoint = validateEndpointUrl(options.endpoint || DEFAULT_JEV_ENDPOINT);
  const env = options.env || process.env;
  const rawApiKey = options.apiKey !== undefined ? options.apiKey : env[TYPESAFE_API_KEY_ENV];
  const apiKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';
  const rootDir = options.rootDir || process.cwd();
  const fsOps = options.fsOps || fs;
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;

  let realRoot = null;
  try {
    realRoot = fsOps.realpathSync(rootDir);
  } catch {
    // Handled per-claim inside checkCitationExists so every claim gets a structured result.
  }

  /** @type {ClaimVerificationResult[]} */
  const results = [];
  /** @type {Array<{ resultIndex: number, questionKey: string, claim: string, citation: string, resolvedPath: string, excerpt: string }>} */
  const eligible = [];
  let deterministicFailures = 0;

  for (let i = 0; i < normalized.claims.length; i++) {
    const rawItem = normalized.claims[i];
    const item = rawItem && typeof rawItem === 'object' ? rawItem : /** @type {any} */ ({});
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `claim_${i}`;
    const claim = typeof item.claim === 'string' ? item.claim.trim() : '';
    const citation = typeof item.citation === 'string' ? item.citation.trim() : '';
    const excerpt = typeof item.excerpt === 'string' ? item.excerpt.trim() : '';

    if (!claim) {
      deterministicFailures++;
      results.push({
        index: i,
        id,
        claim,
        citation,
        resolvedPath: null,
        lines: null,
        citationExists: false,
        excerptMatchesFile: null,
        noul: null,
        threshold,
        status: 'escalate',
        escalated: true,
        reason: 'invalid_claim',
        detail: 'Claim must be a non-empty string',
      });
      continue;
    }

    const citationCheck = checkCitationExists(citation, {
      rootDir,
      realRoot: realRoot || undefined,
      platform,
      fsOps,
    });
    if (!citationCheck.exists || !citationCheck.resolvedPath) {
      deterministicFailures++;
      results.push({
        index: i,
        id,
        claim,
        citation,
        resolvedPath: citationCheck.resolvedPath,
        lines: citationCheck.lines,
        citationExists: false,
        excerptMatchesFile: null,
        noul: null,
        threshold,
        status: 'escalate',
        escalated: true,
        reason: citationCheck.reason || 'citation_not_found',
        detail: citationCheck.detail,
      });
      continue;
    }

    if (!excerpt) {
      deterministicFailures++;
      results.push({
        index: i,
        id,
        claim,
        citation,
        resolvedPath: citationCheck.resolvedPath,
        lines: citationCheck.lines,
        citationExists: true,
        excerptMatchesFile: false,
        noul: null,
        threshold,
        status: 'escalate',
        escalated: true,
        reason: 'missing_excerpt',
        detail: 'Cited excerpt must be a non-empty string',
      });
      continue;
    }

    const citedLines = splitTextLines(citationCheck.citedText || '');
    const grounded = groundExcerptInSource(
      citedLines,
      citationCheck.lines ? { start: 1, end: citedLines.length } : null,
      excerpt
    );
    if (!grounded.matched || !grounded.groundedText) {
      deterministicFailures++;
      results.push({
        index: i,
        id,
        claim,
        citation,
        resolvedPath: citationCheck.resolvedPath,
        lines: citationCheck.lines,
        citationExists: true,
        excerptMatchesFile: false,
        noul: null,
        threshold,
        status: 'escalate',
        escalated: true,
        reason: grounded.reason || 'excerpt_mismatch',
        detail: grounded.detail || `Provided excerpt was not found in cited source ${citation}`,
      });
      continue;
    }

    const resultIndex = results.length;
    results.push({
      index: i,
      id,
      claim,
      citation,
      resolvedPath: citationCheck.resolvedPath,
      lines: citationCheck.lines,
      citationExists: true,
      excerptMatchesFile: true,
      noul: null,
      threshold,
      status: 'escalate',
      escalated: true,
      reason: 'pending',
      detail: null,
    });
    eligible.push({
      resultIndex,
      questionKey: `claim_${i}`,
      claim,
      citation,
      resolvedPath: citationCheck.resolvedPath,
      // Always send the real grounded complete source lines from disk, never a cherry-picked substring.
      excerpt: grounded.groundedText,
    });
  }

  // Zero auto-suppression of independent discovery audits: always escalate all claims.
  if (auditType === AUDIT_TYPE_DISCOVERY) {
    for (const entry of eligible) {
      const target = results[entry.resultIndex];
      target.status = 'escalate';
      target.escalated = true;
      target.reason = 'independent_discovery_audit';
      target.detail = 'Independent discovery audits require a second frontier model and are never auto-suppressed by Jev';
    }
    return buildReport({
      model: requestedModel,
      requestedModel,
      endpoint,
      threshold,
      auditType,
      apiCalled: false,
      degraded: false,
      degradedReason: null,
      error: null,
      usage: null,
      results,
      deterministicFailures,
      jevEvaluated: 0,
    });
  }

  // Skip network call ($0) when there are no eligible claims.
  if (eligible.length === 0) {
    return buildReport({
      model: requestedModel,
      requestedModel,
      endpoint,
      threshold,
      auditType,
      apiCalled: false,
      degraded: false,
      degradedReason: null,
      error: null,
      usage: null,
      results,
      deterministicFailures,
      jevEvaluated: 0,
    });
  }

  /**
   * Fail-open helper: mark every eligible claim as escalated with the degradation reason.
   *
   * @param {string} reason
   * @param {string} detail
   * @param {boolean} apiCalled
   * @returns {VerificationReport}
   */
  const failOpenAllEligible = (reason, detail, apiCalled) => {
    for (const entry of eligible) {
      const target = results[entry.resultIndex];
      target.status = 'escalate';
      target.escalated = true;
      target.noul = null;
      target.reason = reason;
      target.detail = detail;
    }
    return buildReport({
      model: requestedModel,
      requestedModel,
      endpoint,
      threshold,
      auditType,
      apiCalled,
      degraded: true,
      degradedReason: reason,
      error: detail,
      usage: null,
      results,
      deterministicFailures,
      jevEvaluated: 0,
    });
  };

  if (!apiKey) {
    return failOpenAllEligible(
      'missing_api_key',
      `${TYPESAFE_API_KEY_ENV} is not set; failing open to escalate to a second frontier model`,
      false
    );
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return failOpenAllEligible(
      'api_error',
      'Global fetch is unavailable; failing open to escalate to a second frontier model',
      false
    );
  }

  const payload = buildJevRequestPayload(eligible, { model: requestedModel });
  const controller = new AbortController();
  let timedOut = false;
  /** @type {(err: Error) => void} */
  let rejectAbort = () => {};
  const abortPromise = new Promise((_, reject) => {
    rejectAbort = reject;
  });
  // Prevent unhandled rejection if abort fires after fetch/body already settled.
  abortPromise.catch(() => {
    // Expected when the request completes before timeout/abort.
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
      return failOpenAllEligible('api_error', 'Request aborted before dispatch', false);
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  /**
   * Race a promise against the active timeout/abort controller without leaking unhandled rejections.
   *
   * @template T
   * @param {Promise<T>} work
   * @returns {Promise<T>}
   */
  const raceWithAbort = (work) => {
    work.catch(() => {
      // Suppress late rejection if timeout/abort wins the race first.
    });
    return Promise.race([work, abortPromise]);
  };

  let response;
  let data;
  try {
    response = await raceWithAbort(
      Promise.resolve().then(() =>
        fetchImpl(endpoint, {
          method: 'POST',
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
      return failOpenAllEligible('invalid_api_response', 'Jev fetch returned an invalid response object', true);
    }

    if (!response.ok) {
      let bodySnippet = '';
      try {
        if (typeof response.text === 'function') {
          bodySnippet = redactSecrets(await raceWithAbort(Promise.resolve(response.text())), apiKey);
        }
      } catch {
        // Ignore error body read failure; HTTP status already triggers fail-open escalation.
      }
      const statusText = Number.isFinite(response.status) ? `HTTP ${response.status}` : 'HTTP error';
      const detail = bodySnippet ? `Jev API returned ${statusText}: ${bodySnippet}` : `Jev API returned ${statusText}`;
      return failOpenAllEligible('api_http_error', detail, true);
    }

    try {
      data =
        typeof response.json === 'function'
          ? await raceWithAbort(Promise.resolve(response.json()))
          : JSON.parse(await raceWithAbort(Promise.resolve(response.text())));
    } catch (err) {
      if (timedOut || controller.signal.aborted) throw err;
      return failOpenAllEligible(
        'invalid_api_response',
        `Failed to parse Jev JSON response: ${redactSecrets(err, apiKey)}`,
        true
      );
    }
  } catch (err) {
    const errName = /** @type {Error} */ (err)?.name;
    if (timedOut || errName === 'TimeoutError') {
      return failOpenAllEligible(
        'api_timeout',
        `Jev request timed out after ${timeoutMs}ms; failing open to escalate`,
        true
      );
    }
    if (options.signal?.aborted || errName === 'AbortError') {
      return failOpenAllEligible(
        'api_timeout',
        `Jev request aborted (${redactSecrets(err, apiKey)}); failing open to escalate`,
        true
      );
    }
    return failOpenAllEligible(
      'api_error',
      `Jev request failed: ${redactSecrets(err, apiKey)}`,
      true
    );
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }

  if (!data || typeof data !== 'object' || Array.isArray(data) || !data.answers || typeof data.answers !== 'object' || Array.isArray(data.answers)) {
    return failOpenAllEligible(
      'invalid_api_response',
      'Jev response missing valid answers map',
      true
    );
  }

  const rawRespModel = typeof data.model === 'string' ? data.model.trim() : '';
  const responseModel = rawRespModel && SAFE_MODEL_RE.test(rawRespModel) ? rawRespModel : requestedModel;
  const usage =
    data.usage &&
    typeof data.usage === 'object' &&
    Number.isInteger(data.usage.input_tokens) &&
    data.usage.input_tokens >= 0 &&
    Number.isInteger(data.usage.output_tokens) &&
    data.usage.output_tokens >= 0
      ? { input_tokens: data.usage.input_tokens, output_tokens: data.usage.output_tokens }
      : null;

  let jevEvaluated = 0;
  let partialInvalid = false;

  for (const entry of eligible) {
    const target = results[entry.resultIndex];
    const answer = Object.prototype.hasOwnProperty.call(data.answers, entry.questionKey)
      ? data.answers[entry.questionKey]
      : null;

    const validAnswer =
      answer &&
      typeof answer === 'object' &&
      answer.type === 'noul' &&
      typeof answer.noul === 'number' &&
      Number.isFinite(answer.noul) &&
      answer.noul >= 0 &&
      answer.noul <= 1;

    if (!validAnswer) {
      partialInvalid = true;
      target.noul = null;
      target.status = 'escalate';
      target.escalated = true;
      target.reason = 'invalid_claim_answer';
      target.detail = `Missing or invalid Noul answer for ${entry.questionKey}`;
      continue;
    }

    jevEvaluated++;
    target.noul = answer.noul;
    if (answer.noul >= threshold) {
      target.status = 'supported';
      target.escalated = false;
      target.reason = 'supported';
      target.detail = null;
    } else {
      target.status = 'escalate';
      target.escalated = true;
      target.reason = 'below_threshold';
      target.detail = `Calibrated Noul probability ${answer.noul.toFixed(4)} is below threshold ${threshold}`;
    }
  }

  return buildReport({
    model: responseModel,
    requestedModel,
    endpoint,
    threshold,
    auditType,
    apiCalled: true,
    degraded: partialInvalid,
    degradedReason: partialInvalid ? 'partial_invalid_answers' : null,
    error: partialInvalid ? 'One or more claim answers in Jev response were missing or invalid' : null,
    usage,
    results,
    deterministicFailures,
    jevEvaluated,
  });
}

/**
 * Format a human-readable summary of a verification report.
 *
 * @param {VerificationReport} report
 * @returns {string}
 */
export function formatTextReport(report) {
  const safeModel = sanitizeForTerminal(report.model);
  const safeAuditType = sanitizeForTerminal(report.auditType);
  const lines = [
    `Jev Evidence Verification (${safeModel}, threshold=${report.threshold}, auditType=${safeAuditType})`,
    `Total: ${report.summary.total} | Supported: ${report.summary.supported} | Escalate: ${report.summary.escalated} | Deterministic failures: ${report.summary.deterministicFailures}`,
    `Can skip 2nd verification pass: ${report.canSkipSecondVerificationPass ? 'yes' : 'no'} (suppressIndependentDiscovery=false)`,
  ];
  if (report.degraded) {
    lines.push(
      `Degraded (${sanitizeForTerminal(report.degradedReason)}): ${sanitizeForTerminal(report.error || 'escalating affected claims')}`
    );
  }
  if (report.usage) {
    lines.push(`Token usage: input=${report.usage.input_tokens}, output=${report.usage.output_tokens}`);
  }
  const idCounts = new Map();
  for (const r of report.results) {
    idCounts.set(r.id, (idCounts.get(r.id) || 0) + 1);
  }
  const formatId = (/** @type {{ id: string, index: number }} */ item) => {
    const safeId = sanitizeForTerminal(item.id);
    return (idCounts.get(item.id) || 0) > 1 ? `${safeId}[#${item.index}]` : safeId;
  };
  for (const r of report.results) {
    const prob = r.noul === null ? 'n/a' : r.noul.toFixed(3);
    lines.push(
      `- [${r.status.toUpperCase()}] ${formatId(r)} (noul=${prob}, reason=${sanitizeForTerminal(r.reason)}) ${sanitizeForTerminal(r.citation)}`
    );
  }
  if (report.escalate.length > 0) {
    lines.push(`Escalation list (${report.escalate.length}): ${report.escalate.map(formatId).join(', ')}`);
  }
  return lines.join('\n');
}

/**
 * @returns {string}
 */
export function formatHelp() {
  return [
    'Usage:',
    '  node scripts/verify-evidence-jev.mjs [options]',
    '',
    'Bounded Jev (jev-1.14.0) evidence-claim verifier for two-model audit scripts.',
    'Deterministically verifies cited file/line paths first ($0), then sends one batched',
    'Noul per eligible claim to TypeSafe System One. Never auto-suppresses independent',
    'defect-discovery audits; fails open to escalate on missing key, timeout, or error.',
    '',
    'Options:',
    '  -i, --input <path>        JSON file of { claim, citation, excerpt }[] (or "-" for stdin)',
    '  -r, --root <dir>          Workspace root for resolving cited files (default: cwd)',
    `  -t, --threshold <num>     Noul support threshold in (0, 1] (default: ${DEFAULT_NOUL_THRESHOLD})`,
    `  --timeout-ms <ms>         HTTP timeout in milliseconds (default: ${DEFAULT_TIMEOUT_MS})`,
    `  --model <id>              TypeSafe model ID (default: ${DEFAULT_JEV_MODEL})`,
    `  --endpoint <url>          System One endpoint (default: ${DEFAULT_JEV_ENDPOINT})`,
    `  --audit-type <type>       ${AUDIT_TYPE_BOUNDED} (default) | ${AUDIT_TYPE_DISCOVERY}`,
    '  --format <json|text>      Output format (default: json)',
    '  --out <path>              Write JSON report atomically (0600) to file',
    '  --fail-on-escalate        Exit with code 2 when any claim is escalated',
    '  -h, --help                Show this help message',
    '',
    'Environment:',
    `  ${TYPESAFE_API_KEY_ENV}          TypeSafe API key (if absent, fails open to escalate)`,
  ].join('\n');
}

/**
 * Parse CLI arguments for `scripts/verify-evidence-jev.mjs`.
 *
 * @param {string[]} [argv]
 * @returns {{
 *   help: boolean,
 *   inputPath: string | null,
 *   rootDir: string,
 *   threshold: number,
 *   timeoutMs: number,
 *   model: string,
 *   endpoint: string,
 *   auditType: string | null,
 *   format: 'json' | 'text',
 *   outPath: string | null,
 *   failOnEscalate: boolean,
 * }}
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  const parsed = {
    help: false,
    inputPath: null,
    rootDir: process.cwd(),
    threshold: DEFAULT_NOUL_THRESHOLD,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    model: DEFAULT_JEV_MODEL,
    endpoint: DEFAULT_JEV_ENDPOINT,
    auditType: /** @type {string | null} */ (null),
    format: /** @type {'json' | 'text'} */ ('json'),
    outPath: /** @type {string | null} */ (null),
    failOnEscalate: false,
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
    if (arg === '--fail-on-escalate') {
      parsed.failOnEscalate = true;
      continue;
    }
    if (arg === '-i' || arg === '--input') {
      parsed.inputPath = nextValue(arg, i++);
      continue;
    }
    if (arg === '-r' || arg === '--root') {
      parsed.rootDir = nextValue(arg, i++);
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
    if (arg === '--audit-type') {
      parsed.auditType = nextValue(arg, i++);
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
    if (arg === '--out') {
      parsed.outPath = nextValue(arg, i++);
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
 * Read a bounded UTF-8 file from disk using a single descriptor (avoids TOCTOU).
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
    return readFdUtf8Bounded(fd, MAX_STDIN_BYTES, fs);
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
 * CLI entry point (injectable I/O for integration testing).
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
    args = parseCliArgs(argv);
  } catch (err) {
    stderr.write(`Error: ${redactSecrets(err)}\n`);
    return 1;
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
      return 1;
    } else {
      rawText = await readBoundedStream(io.stdin || process.stdin);
    }
  } catch (err) {
    stderr.write(`Error reading input: ${redactSecrets(err)}\n`);
    return 1;
  }

  let rawJson;
  try {
    rawJson = JSON.parse(rawText);
  } catch (err) {
    stderr.write(`Error parsing input JSON: ${redactSecrets(err)}\n`);
    return 1;
  }

  let report;
  try {
    report = await verifyEvidenceClaims(rawJson, {
      rootDir: args.rootDir,
      threshold: args.threshold,
      timeoutMs: args.timeoutMs,
      model: args.model,
      endpoint: args.endpoint,
      auditType: args.auditType || undefined,
      env,
      fetchImpl: io.fetchImpl,
    });
  } catch (err) {
    stderr.write(`Error verifying claims: ${redactSecrets(err)}\n`);
    return 1;
  }

  const serializedJson = `${JSON.stringify(report, null, 2)}\n`;
  if (args.outPath) {
    try {
      writeFileAtomic(path.resolve(args.outPath), serializedJson, { mode: 0o600, mkdir: true });
    } catch (err) {
      stderr.write(`Error writing output report: ${redactSecrets(err)}\n`);
      return 1;
    }
  }

  if (args.format === 'text') {
    stdout.write(`${formatTextReport(report)}\n`);
  } else {
    stdout.write(serializedJson);
  }

  if (args.failOnEscalate && report.escalate.length > 0) {
    return 2;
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

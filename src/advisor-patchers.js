// Safe config readers, comment-preserving JSON/TOML patchers, and secret-redacted diff builders
// for detected AI harness settings advisor recommendations (#895).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readRegularFileNoFollowSafe } from './fs-safe.js';
import { isProtectedBackupAuthPath } from './backup-path-rules.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { normalizeFsPath } from './platform.js';
import { stripAnsi } from './text.js';
import { computeRedactedLineDiff, renderUnifiedDiff } from './diff.js';
import { redactSecretsText } from './redaction.js';
import {
  SECRET_FIELD_KEY_RE,
  SENSITIVE_CONTAINER_KEY_RE,
  redactStructuredConfigText,
} from './structured-redaction.js';
export { inspectTomlScalarKey, patchTomlScalarConfig } from './advisor-toml.js';
import { maskTomlInlineTableStrings } from './advisor-toml.js';

export const MAX_HARNESS_CONFIG_BYTES = 512 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Compute SHA-256 hex digest for UTF-8 text.
 * @param {string} text
 * @returns {string}
 */
export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/**
 * Return true when `containingRoot` itself or any directory segment strictly between
 * `containingRoot` and `absPath` is a symbolic link.
 *
 * @param {string} absPath
 * @param {string | null | undefined} containingRoot
 * @returns {boolean}
 */
export function hasSymlinkedAncestorUnderRoot(absPath, containingRoot) {
  if (!containingRoot || typeof containingRoot !== 'string') return false;
  const resolvedTarget = path.resolve(absPath);
  const resolvedRoot = path.resolve(containingRoot);
  const relToTarget = path.relative(normalizeFsPath(resolvedRoot), normalizeFsPath(resolvedTarget));
  if (relToTarget !== '' && (path.isAbsolute(relToTarget) || relToTarget === '..' || relToTarget.startsWith(`..${path.sep}`))) {
    return false;
  }
  try {
    if (fs.lstatSync(resolvedRoot).isSymbolicLink()) return true;
  } catch {
    return false;
  }
  const relDir = path.relative(resolvedRoot, path.dirname(resolvedTarget));
  if (!relDir || relDir === '.' || relDir === '..' || relDir.startsWith(`..${path.sep}`) || path.isAbsolute(relDir)) return false;
  let cur = resolvedRoot;
  for (const seg of relDir.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

const DARWIN_SYSTEM_ROOT_LINKS = new Set(['/var', '/tmp', '/etc']);

function hasSymlinkedAncestorFromRoot(absPath) {
  const parentDir = path.dirname(path.resolve(absPath));
  const root = path.parse(parentDir).root;
  const rel = path.relative(root, parentDir);
  if (!rel) return false;
  let cur = root;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    if (process.platform === 'darwin' && DARWIN_SYSTEM_ROOT_LINKS.has(cur)) continue;
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch (err) {
      const code = /** @type {{ code?: string } | null | undefined} */ (err)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      return true;
    }
  }
  return false;
}

/**
 * Safely read a regular (non-symlink) harness config file using single-FD O_NOFOLLOW I/O.
 * Rejects remote/UNC paths and protected auth/credential files before any filesystem probe,
 * and optionally refuses symlinked ancestor directories relative to a containing root.
 *
 * @param {string} filePath
 * @param {{ maxBytes?: number, containingRoot?: string | null }} [opts]
 * @returns {{
 *   status: 'ok' | 'missing' | 'symlink' | 'protected' | 'non-file' | 'unreadable' | 'binary',
 *   path: string,
 *   content: string | null,
 *   mode: number | null,
 *   readOnly: boolean,
 *   sha256: string | null,
 *   reason: string | null,
 * }}
 */
export function readHarnessConfigSafe(filePath, opts = {}) {
  const rawPath = typeof filePath === 'string' ? filePath.trim() : '';
  if (!rawPath) {
    return { status: 'unreadable', path: '', content: null, mode: null, readOnly: false, sha256: null, reason: 'Invalid config path' };
  }
  if (isRemoteOrWslUncPath(rawPath)) {
    return {
      status: 'unreadable',
      path: rawPath,
      content: null,
      mode: null,
      readOnly: false,
      sha256: null,
      reason: 'Remote or UNC config path is not probed automatically; apply manually',
    };
  }
  const absPath = path.resolve(rawPath);
  if (isProtectedBackupAuthPath(absPath)) {
    return {
      status: 'protected',
      path: absPath,
      content: null,
      mode: null,
      readOnly: false,
      sha256: null,
      reason: 'Config path resolves to a protected auth/credential file; refusing to read or modify',
    };
  }
  const symlinkedAncestor =
    hasSymlinkedAncestorFromRoot(absPath) ||
    Boolean(opts.containingRoot && hasSymlinkedAncestorUnderRoot(absPath, opts.containingRoot));
  if (symlinkedAncestor) {
    return {
      status: 'symlink',
      path: absPath,
      content: null,
      mode: null,
      readOnly: false,
      sha256: null,
      reason: 'Config path traverses a symlinked directory; apply manually to keep symlinked dotfiles intact',
    };
  }
  const maxBytes =
    Number.isFinite(Number(opts.maxBytes)) && Number(opts.maxBytes) > 0
      ? Math.floor(Number(opts.maxBytes))
      : MAX_HARNESS_CONFIG_BYTES;

  let lst;
  try {
    lst = fs.lstatSync(absPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        status: 'missing',
        path: absPath,
        content: null,
        mode: null,
        readOnly: false,
        sha256: null,
        reason: 'Config file does not exist yet',
      };
    }
    return {
      status: 'unreadable',
      path: absPath,
      content: null,
      mode: null,
      readOnly: false,
      sha256: null,
      reason: `Cannot inspect config file (${err?.code || 'EIO'})`,
    };
  }

  if (lst.isSymbolicLink()) {
    return {
      status: 'symlink',
      path: absPath,
      content: null,
      mode: null,
      readOnly: false,
      sha256: null,
      reason: 'Config path is a symlink; apply manually to avoid unintended symlink edits',
    };
  }
  if (!lst.isFile()) {
    return {
      status: 'non-file',
      path: absPath,
      content: null,
      mode: null,
      readOnly: false,
      sha256: null,
      reason: 'Config path is not a regular file',
    };
  }

  const read = readRegularFileNoFollowSafe(absPath, { maxBytes, skipTruncated: true });
  if (read.status === 'missing') {
    return {
      status: 'missing',
      path: absPath,
      content: null,
      mode: null,
      readOnly: false,
      sha256: null,
      reason: 'Config file does not exist yet',
    };
  }
  if (read.status === 'invalid') {
    return {
      status: 'symlink',
      path: absPath,
      content: null,
      mode: null,
      readOnly: false,
      sha256: null,
      reason: 'Config path changed to a symlink or non-regular file',
    };
  }
  if (read.status !== 'ok') {
    return {
      status: 'unreadable',
      path: absPath,
      content: null,
      mode: null,
      readOnly: false,
      sha256: null,
      reason: 'Cannot read config file safely',
    };
  }
  if (read.truncated) {
    return {
      status: 'unreadable',
      path: absPath,
      content: null,
      mode: null,
      readOnly: false,
      sha256: null,
      reason: `Config file exceeds ${Math.round(maxBytes / 1024)} KiB auto-patch limit`,
    };
  }
  if (read.raw.includes('\u0000')) {
    return {
      status: 'binary',
      path: absPath,
      content: null,
      mode: null,
      readOnly: false,
      sha256: null,
      reason: 'Config file appears to contain binary data',
    };
  }
  const rawBytes = read.bytes || Buffer.from(read.raw, 'utf8');
  let decodedText = read.raw;
  try {
    decodedText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBytes);
  } catch {
    return {
      status: 'unreadable',
      path: absPath,
      content: null,
      mode: null,
      readOnly: false,
      sha256: null,
      reason: 'Config file is not valid UTF-8; apply manually to preserve encoding',
    };
  }

  const mode = typeof lst.mode === 'number' ? lst.mode & 0o777 : null;
  let readOnly = mode !== null && (mode & 0o222) === 0;
  if (!readOnly) {
    try {
      fs.accessSync(absPath, fs.constants.W_OK);
    } catch {
      readOnly = true;
    }
  }

  return {
    status: 'ok',
    path: absPath,
    content: decodedText,
    mode,
    readOnly,
    sha256: crypto.createHash('sha256').update(rawBytes).digest('hex'),
    reason: null,
  };
}

// ── Strict JSON Helpers ──────────────────────────────────────────────────────

function detectTextFormatting(rawText) {
  const eol = rawText.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = rawText.length === 0 || rawText.endsWith('\n');
  let indent = '  ';
  for (const line of rawText.split(/\r\n|\n/)) {
    const m = /^([ \t]+)\S/.exec(line);
    if (m) {
      indent = m[1].startsWith('\t') ? '\t' : m[1].length <= 8 ? m[1] : '  ';
      break;
    }
  }
  return { eol, hasTrailingNewline, indent };
}

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Strictly parse a JSON object config without stripping comments.
 * JSONC comments, trailing commas, syntax errors, and non-object roots fail closed.
 *
 * @param {string | null | undefined} rawText
 * @param {{ validateSchema?: (obj: Record<string, any>) => { ok: boolean, reason?: string } | boolean }} [opts]
 * @returns {{ ok: true, data: Record<string, any> } | { ok: false, code: string, reason: string }}
 */
export function parseStrictJsonObject(rawText, opts = {}) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, code: 'empty', reason: 'Config file is empty or missing' };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    const hasComments = /(?:^|[\s,{[\]])\/\/|\/\*/.test(rawText);
    return {
      ok: false,
      code: hasComments ? 'jsonc-comments' : 'invalid-json',
      reason: hasComments
        ? 'Config contains comments or JSONC syntax; apply manually to preserve comments'
        : 'Config file is not valid JSON; fix syntax or apply manually',
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      code: 'unrecognized-schema',
      reason: 'Config root is not a JSON object; apply manually',
    };
  }
  if (typeof opts.validateSchema === 'function') {
    const res = opts.validateSchema(parsed);
    if (res === false || (res && typeof res === 'object' && res.ok === false)) {
      return {
        ok: false,
        code: 'unrecognized-schema',
        reason: (typeof res === 'object' && res.reason) || 'Unrecognized config schema or version; apply manually',
      };
    }
  }
  return { ok: true, data: parsed };
}

/**
 * Safely read a nested property path from a parsed JSON object.
 *
 * @param {Record<string, any>} obj
 * @param {readonly string[]} segments
 * @returns {{ found: boolean, value: unknown, conflict: boolean }}
 */
export function getJsonNestedValue(obj, segments) {
  if (!isPlainObject(obj) || !Array.isArray(segments) || segments.length === 0) {
    return { found: false, value: undefined, conflict: true };
  }
  let cur = obj;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (typeof seg !== 'string' || !seg || FORBIDDEN_KEYS.has(seg)) {
      return { found: false, value: undefined, conflict: true };
    }
    if (!Object.hasOwn(cur, seg)) {
      return { found: false, value: undefined, conflict: false };
    }
    const next = cur[seg];
    if (i === segments.length - 1) {
      return { found: true, value: next, conflict: false };
    }
    if (!isPlainObject(next)) {
      return { found: false, value: undefined, conflict: true };
    }
    cur = next;
  }
  return { found: false, value: undefined, conflict: false };
}

function hasUnsafeJsonNumberToken(rawText) {
  let inString = false;
  let escaped = false;
  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || (ch === '-' && rawText[i + 1] >= '0' && rawText[i + 1] <= '9')) {
      let j = i + 1;
      while (j < rawText.length && /[0-9eE.+-]/.test(rawText[j])) j++;
      const token = rawText.slice(i, j);
      const num = Number(token);
      if (!Number.isFinite(num)) return true;
      if (Object.is(num, -0)) return true;
      const isZeroLiteral = /^-?0(?:\.0+)?(?:[eE][+-]?\d+)?$/.test(token);
      if (num === 0 && !isZeroLiteral) return true;
      if (num !== 0 && Math.abs(num) < 2.2250738585072014e-308) return true;
      if (/^-?\d+$/.test(token)) {
        try {
          const big = BigInt(token);
          if (big > BigInt(Number.MAX_SAFE_INTEGER) || big < BigInt(Number.MIN_SAFE_INTEGER)) return true;
        } catch {
          return true;
        }
      } else {
        const mantissa = token.split(/[eE]/)[0].replace(/^-/, '').replace('.', '').replace(/^0+/, '').replace(/0+$/, '');
        if (mantissa.length > 15) return true;
      }
      i = j - 1;
    }
  }
  return false;
}

function hasDuplicateJsonKeys(rawText) {
  /** @type {Array<{ type: 'object', keys: Set<string>, expectKey: boolean } | { type: 'array' }>} */
  const stack = [];
  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;
    if (ch === '{') {
      stack.push({ type: 'object', keys: new Set(), expectKey: true });
      continue;
    }
    if (ch === '[') {
      stack.push({ type: 'array' });
      continue;
    }
    if (ch === '}' || ch === ']') {
      stack.pop();
      continue;
    }
    if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top && top.type === 'object') top.expectKey = true;
      continue;
    }
    if (ch === ':') {
      const top = stack[stack.length - 1];
      if (top && top.type === 'object') top.expectKey = false;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let escaped = false;
      while (j < rawText.length) {
        const c = rawText[j];
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') break;
        j++;
      }
      const literal = rawText.slice(i, j + 1);
      i = j;
      const top = stack[stack.length - 1];
      if (top && top.type === 'object' && top.expectKey) {
        let key;
        try {
          key = JSON.parse(literal);
        } catch {
          return true;
        }
        if (top.keys.has(key)) return true;
        top.keys.add(key);
        top.expectKey = false;
      }
    }
  }
  return false;
}

/**
 * Patch a single JSON path while preserving unrelated keys, indentation, and line endings.
 *
 * @param {string} rawText
 * @param {readonly string[]} segments
 * @param {unknown} nextValue
 * @param {{ validateSchema?: (obj: Record<string, any>) => { ok: boolean, reason?: string } | boolean }} [opts]
 * @returns {{ ok: true, afterContent: string, changed: boolean } | { ok: false, code: string, reason: string }}
 */
export function patchJsonConfig(rawText, segments, nextValue, opts = {}) {
  const parsed = parseStrictJsonObject(rawText, opts);
  if (parsed.ok === false) return { ok: false, code: parsed.code, reason: parsed.reason };
  if (hasDuplicateJsonKeys(rawText)) {
    return {
      ok: false,
      code: 'duplicate-json-keys',
      reason: 'Config contains duplicate JSON keys that rewrite would drop; apply manually',
    };
  }
  if (hasUnsafeJsonNumberToken(rawText)) {
    return {
      ok: false,
      code: 'unsafe-json-number',
      reason: 'Config contains large or non-finite numbers that JSON rewrite could alter; apply manually',
    };
  }
  if (!Array.isArray(segments) || segments.length === 0) {
    return { ok: false, code: 'invalid-path', reason: 'Invalid JSON setting path' };
  }
  const cloned = JSON.parse(JSON.stringify(parsed.data));
  let cur = cloned;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (typeof seg !== 'string' || !seg || FORBIDDEN_KEYS.has(seg)) {
      return { ok: false, code: 'invalid-path', reason: 'Invalid JSON setting segment' };
    }
    if (!Object.hasOwn(cur, seg) || cur[seg] === undefined) {
      cur[seg] = {};
    } else if (!isPlainObject(cur[seg])) {
      return {
        ok: false,
        code: 'unrecognized-schema',
        reason: `Cannot auto-patch "${segments.join('.')}": "${seg}" is not a JSON object`,
      };
    }
    cur = cur[seg];
  }
  const leaf = segments[segments.length - 1];
  if (typeof leaf !== 'string' || !leaf || FORBIDDEN_KEYS.has(leaf)) {
    return { ok: false, code: 'invalid-path', reason: 'Invalid JSON leaf key' };
  }
  const prevVal = Object.hasOwn(cur, leaf) ? cur[leaf] : undefined;
  if (JSON.stringify(prevVal) === JSON.stringify(nextValue)) {
    return { ok: true, afterContent: rawText, changed: false };
  }
  cur[leaf] = nextValue;
  const fmt = detectTextFormatting(rawText);
  let serialized = JSON.stringify(cloned, null, fmt.indent);
  if (fmt.eol !== '\n') serialized = serialized.replace(/\n/g, fmt.eol);
  if (fmt.hasTrailingNewline) serialized += fmt.eol;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_HARNESS_CONFIG_BYTES) {
    // Preserve compact JSON if pretty-printing would expand past the safe read cap.
    const compact = JSON.stringify(cloned) + (fmt.hasTrailingNewline ? fmt.eol : '');
    if (Buffer.byteLength(compact, 'utf8') > MAX_HARNESS_CONFIG_BYTES) {
      return {
        ok: false,
        code: 'output-too-large',
        reason: 'Patched JSON exceeds safe config size limit; apply manually',
      };
    }
    serialized = compact;
  }
  try {
    JSON.parse(serialized);
  } catch {
    return { ok: false, code: 'verify-failed', reason: 'Generated JSON failed validation' };
  }
  return { ok: true, afterContent: serialized, changed: true };
}

// ── Quote-Aware YAML Inspection Helpers ─────────────────────────────────────

function stripYamlComment(rawLine) {
  let quote = null;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < rawLine.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(rawLine[i - 1]))) {
      return rawLine.slice(0, i);
    }
  }
  return rawLine;
}

function unquoteYamlScalar(rawVal, { lower = true } = {}) {
  const s = String(rawVal ?? '').trim();
  if (!s) return '';
  let decoded = s;
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      decoded = String(JSON.parse(s)).trim();
    } catch {
      decoded = s.slice(1, -1).trim();
    }
  } else if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    decoded = s.slice(1, -1).replace(/''/g, "'").trim();
  }
  return lower ? decoded.toLowerCase() : decoded;
}

function parseYamlFlowMapping(inner) {
  /** @type {string[]} */
  const entries = [];
  let start = 0;
  let quote = null;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && inner[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth < 0) return null;
    } else if (ch === ',' && depth === 0) {
      entries.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (quote || depth !== 0) return null;
  entries.push(inner.slice(start));
  return entries;
}

function splitYamlFlowKeyValue(entry) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < entry.length; i++) {
    const ch = entry[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && entry[i + 1] === "'") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
    else if (ch === ':' && depth === 0) {
      const rawKey = entry.slice(0, i).trim();
      const isQuotedKey =
        (rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'"));
      const next = entry[i + 1];
      if (!isQuotedKey && next !== undefined && !/\s/.test(next)) continue;
      return { key: unquoteYamlScalar(rawKey, { lower: false }), value: entry.slice(i + 1) };
    }
  }
  return null;
}

/**
 * Quote-aware inspector for `approvals.mode` in Hermes YAML configs.
 * Returns null on missing, malformed, or ambiguous syntax so manual review is kept.
 * @param {string | null | undefined} yamlText
 * @returns {string | null}
 */
export function detectHermesApprovalsMode(yamlText) {
  if (typeof yamlText !== 'string' || !yamlText.trim()) return null;
  let inApprovals = false;
  let approvalsChildIndent = null;
  /** @type {string[]} */
  const matches = [];
  for (const rawLine of yamlText.split(/\r\n|\n/)) {
    const stripped = stripYamlComment(rawLine);
    if (!stripped.trim()) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = stripped.trim();
    if (indent === 0) {
      const flowMatch = /^approvals\s*:\s*\{([\s\S]*)\}\s*$/.exec(trimmed);
      if (flowMatch) {
        const pairs = parseYamlFlowMapping(flowMatch[1]);
        if (!pairs) return null;
        for (const pair of pairs) {
          const kv = splitYamlFlowKeyValue(pair);
          if (kv && kv.key === 'mode') matches.push(unquoteYamlScalar(kv.value) || '');
        }
        inApprovals = false;
        approvalsChildIndent = null;
        continue;
      }
      inApprovals = /^approvals\s*:\s*$/.test(trimmed);
      approvalsChildIndent = null;
      continue;
    }
    if (!inApprovals) continue;
    if (approvalsChildIndent === null) approvalsChildIndent = indent;
    if (indent === approvalsChildIndent) {
      const m = /^mode\s*:\s+(.+?)\s*$/.exec(trimmed);
      if (m) matches.push(unquoteYamlScalar(m[1]) || '');
    }
  }
  return matches.length === 1 && matches[0] ? matches[0] : null;
}

// ── Secret-Redacted Diff & Snippet Helpers ───────────────────────────────────

/**
 * Scrub any secrets from a config snippet, command, or log text.
 * @param {string} text
 * @param {{ filePath?: string, format?: 'json' | 'toml' | 'yaml' | null }} [opts]
 * @returns {string}
 */
export function scrubAdvisorSecretText(text, opts = {}) {
  const raw = String(text ?? '');
  if (!raw) return '';
  const structured =
    opts.format || opts.filePath
      ? redactStructuredConfigText(raw, { filePath: opts.filePath || '', format: opts.format || undefined })
      : raw;
  return redactSecretsText(structured);
}

/**
 * Generate a secret-redacted before/after unified diff preview for a config mutation.
 * Never returns raw unredacted secrets.
 *
 * @param {string} beforeContent
 * @param {string} afterContent
 * @param {{
 *   filePath?: string,
 *   format?: 'json' | 'toml' | 'yaml' | null,
 *   homeDir?: string,
 *   maxLines?: number,
 *   contextLines?: number,
 * }} [opts]
 */
const PURE_ENV_PLACEHOLDER_RE =
  /^(?:|\[REDACTED[^\]]*\]|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|\{env:[A-Za-z_][A-Za-z0-9_]*\})$/;

function maskJsonSensitiveNode(node, insideSensitive) {
  if (node === null || node === undefined) return node;
  if (Array.isArray(node)) {
    return node.map((item) => maskJsonSensitiveNode(item, insideSensitive));
  }
  if (typeof node === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      const childSensitive = insideSensitive || SENSITIVE_CONTAINER_KEY_RE.test(k) || SECRET_FIELD_KEY_RE.test(k);
      out[k] = maskJsonSensitiveNode(v, childSensitive);
    }
    return out;
  }
  if (!insideSensitive) return node;
  if (typeof node === 'string' && PURE_ENV_PLACEHOLDER_RE.test(node.trim())) return node;
  return '[REDACTED]';
}

function maskAndCanonicalizeJsonForDiff(text) {
  if (typeof text !== 'string' || !text.trim()) return text;
  const parsed = parseStrictJsonObject(text);
  if (parsed.ok === false) return text;
  const masked = maskJsonSensitiveNode(parsed.data, false);
  // Canonicalize both before/after JSON to identical 2-space formatting so compact-JSON
  // reformatting never drags unrelated keys or command arguments into changed diff lines.
  return JSON.stringify(masked, null, 2) + '\n';
}

export function buildRedactedConfigDiffPreview(beforeContent, afterContent, opts = {}) {
  const format = opts.format || undefined;
  const filePath = opts.filePath || '';
  const safeBefore =
    format === 'toml'
      ? maskTomlInlineTableStrings(beforeContent)
      : format === 'json'
        ? maskAndCanonicalizeJsonForDiff(beforeContent)
        : beforeContent;
  const safeAfter =
    format === 'toml'
      ? maskTomlInlineTableStrings(afterContent)
      : format === 'json'
        ? maskAndCanonicalizeJsonForDiff(afterContent)
        : afterContent;
  const ctxLines = Number.isInteger(opts.contextLines) ? opts.contextLines : 0;
  const diffResult = computeRedactedLineDiff(safeBefore, safeAfter, {
    filePath,
    format,
    homeDir: opts.homeDir,
    contextLines: ctxLines,
  });
  const rendered = renderUnifiedDiff(diffResult, {
    width: 120,
    leftLabel: 'before',
    rightLabel: 'after',
    changesOnly: true,
    contextLines: ctxLines,
  });
  const maxLines = Number.isInteger(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : 40;
  // Document-level structured secret redaction already ran inside computeRedactedLineDiff().
  // Apply plain-text secret scrubbing only here so standalone diff lines are not reparsed as broken JSON.
  const rawLines = (Array.isArray(rendered) ? rendered : []).map((line) =>
    redactSecretsText(stripAnsi(String(line)))
  );
  const truncated = rawLines.length > maxLines;
  const lines = truncated
    ? [...rawLines.slice(0, maxLines - 1), `... (${rawLines.length - (maxLines - 1)} more diff lines)`]
    : rawLines;
  return {
    identical: Boolean(diffResult.identical),
    stats: {
      added: diffResult.stats?.added || 0,
      removed: diffResult.stats?.removed || 0,
      modified: diffResult.stats?.modified || 0,
    },
    lines,
    text: lines.join('\n'),
    truncated,
  };
}

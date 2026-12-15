// Safe config readers, comment-preserving JSON/TOML patchers, and secret-redacted diff builders
// for detected AI harness settings advisor recommendations (#895).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readRegularFileNoFollowSafe } from './fs-safe.js';
import { isProtectedBackupAuthPath } from './backup-path-rules.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { normalizeFsPath } from './platform.js';
import { parseJsoncWithSpans } from './jsonc.js';
export { inspectTomlScalarKey, patchTomlScalarConfig } from './advisor-toml.js';
export { buildRedactedConfigDiffPreview, scrubAdvisorSecretText } from './advisor-diff.js';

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
  let decodedText;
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

function stripUtf8Bom(rawText) {
  return typeof rawText === 'string' && rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
}

function detectTextFormatting(rawText) {
  const body = stripUtf8Bom(rawText);
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = body.length === 0 || body.endsWith('\n');
  let indent = '  ';
  for (const line of body.split(/\r\n|\n/)) {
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
 * Accepts an optional leading UTF-8 BOM; JSONC comments, trailing commas, syntax errors,
 * and non-object roots fail closed.
 *
 * @param {string | null | undefined} rawText
 * @param {{ validateSchema?: (obj: Record<string, any>) => { ok: boolean, reason?: string } | boolean }} [opts]
 * @returns {{ ok: true, data: Record<string, any> } | { ok: false, code: string, reason: string }}
 */
export function parseStrictJsonObject(rawText, opts = {}) {
  const body = stripUtf8Bom(rawText);
  if (typeof body !== 'string' || !body.trim()) {
    return { ok: false, code: 'empty', reason: 'Config file is empty or missing' };
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    const hasComments = /(?:^|[\s,{[\]])\/\/|\/\*/.test(body);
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
  const body = stripUtf8Bom(rawText);
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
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
    if ((ch >= '0' && ch <= '9') || (ch === '-' && body[i + 1] >= '0' && body[i + 1] <= '9')) {
      let j = i + 1;
      while (j < body.length && /[0-9eE.+-]/.test(body[j])) j++;
      const token = body.slice(i, j);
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
  const body = stripUtf8Bom(rawText);
  /** @type {Array<{ type: 'object', keys: Set<string>, expectKey: boolean } | { type: 'array' }>} */
  const stack = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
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
      while (j < body.length) {
        const c = body[j];
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') break;
        j++;
      }
      const literal = body.slice(i, j + 1);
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
 * Patch a single JSON path in-place via exact source spans while preserving UTF-8 BOM,
 * unrelated keys, compact objects, inline arrays, escapes, numeric spellings, indentation,
 * and line endings.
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
  for (const seg of segments) {
    if (typeof seg !== 'string' || !seg || FORBIDDEN_KEYS.has(seg)) {
      return { ok: false, code: 'invalid-path', reason: 'Invalid JSON setting segment' };
    }
  }

  let ast;
  try {
    ast = parseJsoncWithSpans(rawText);
  } catch {
    return { ok: false, code: 'invalid-json', reason: 'Config file is not valid JSON; fix syntax or apply manually' };
  }
  if (!ast || ast.type !== 'object') {
    return { ok: false, code: 'unrecognized-schema', reason: 'Config root is not a JSON object; apply manually' };
  }

  let curNode = ast;
  let missingIdx = -1;
  let existingLeafProp = null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const prop = curNode.props.find((p) => p.key === seg);
    if (!prop) {
      missingIdx = i;
      break;
    }
    if (i === segments.length - 1) {
      existingLeafProp = prop;
    } else {
      if (prop.valNode.type !== 'object') {
        return {
          ok: false,
          code: 'unrecognized-schema',
          reason: `Cannot auto-patch "${segments.join('.')}": "${seg}" is not a JSON object`,
        };
      }
      curNode = prop.valNode;
    }
  }

  if (existingLeafProp) {
    const currentRes = getJsonNestedValue(parsed.data, segments);
    if (currentRes.found && JSON.stringify(currentRes.value) === JSON.stringify(nextValue)) {
      return { ok: true, afterContent: rawText, changed: false };
    }
  }

  let serialized;
  if (existingLeafProp) {
    serialized =
      rawText.slice(0, existingLeafProp.valNode.start) +
      JSON.stringify(nextValue) +
      rawText.slice(existingLeafProp.valNode.end);
  } else {
    const fmt = detectTextFormatting(rawText);
    let insertVal = nextValue;
    for (let i = segments.length - 1; i > missingIdx; i--) {
      const wrap = {};
      Object.defineProperty(wrap, segments[i], {
        value: insertVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      insertVal = wrap;
    }
    const insertKey = segments[missingIdx];
    const objText = rawText.slice(curNode.start, curNode.end);
    const objIsMultiline = objText.includes('\n');
    const docIsMultiline = rawText.includes('\n');
    const lineIndentAt = (offset) => {
      const nl = rawText.lastIndexOf('\n', Math.max(0, offset - 1));
      const lineStart = nl < 0 ? (rawText.startsWith('\uFEFF') ? 1 : 0) : nl + 1;
      const prefix = rawText.slice(lineStart, offset);
      return /^[ \t]*$/.test(prefix) ? prefix : null;
    };

    if (curNode.props.length > 0) {
      const lastProp = curNode.props[curNode.props.length - 1];
      if (objIsMultiline) {
        const propIndent =
          lineIndentAt(lastProp.keyNode.start) ?? (lineIndentAt(curNode.start) ?? '') + fmt.indent;
        const rawValStr = JSON.stringify(insertVal, null, fmt.indent);
        const indentedVal = rawValStr
          .split('\n')
          .map((ln, idx) => (idx === 0 ? ln : propIndent + ln))
          .join(fmt.eol);
        const insertion = `,${fmt.eol}${propIndent}${JSON.stringify(insertKey)}: ${indentedVal}`;
        serialized = rawText.slice(0, lastProp.valNode.end) + insertion + rawText.slice(lastProp.valNode.end);
      } else {
        const betweenKeyVal = rawText.slice(lastProp.keyNode.end, lastProp.valNode.start);
        const spacedColon = /:\s/.test(betweenKeyVal);
        const sep = spacedColon ? ', ' : ',';
        const kvSep = spacedColon ? ': ' : ':';
        const insertion = `${sep}${JSON.stringify(insertKey)}${kvSep}${JSON.stringify(insertVal)}`;
        serialized = rawText.slice(0, lastProp.valNode.end) + insertion + rawText.slice(lastProp.valNode.end);
      }
    } else if (objIsMultiline || docIsMultiline) {
      const closeIndent = lineIndentAt(curNode.end - 1) ?? lineIndentAt(curNode.start) ?? '';
      const propIndent = closeIndent + fmt.indent;
      const rawValStr = JSON.stringify(insertVal, null, fmt.indent);
      const indentedVal = rawValStr
        .split('\n')
        .map((ln, idx) => (idx === 0 ? ln : propIndent + ln))
        .join(fmt.eol);
      const replacement = `{${fmt.eol}${propIndent}${JSON.stringify(insertKey)}: ${indentedVal}${fmt.eol}${closeIndent}}`;
      serialized = rawText.slice(0, curNode.start) + replacement + rawText.slice(curNode.end);
    } else {
      const replacement = `{${JSON.stringify(insertKey)}:${JSON.stringify(insertVal)}}`;
      serialized = rawText.slice(0, curNode.start) + replacement + rawText.slice(curNode.end);
    }
  }

  if (Buffer.byteLength(serialized, 'utf8') > MAX_HARNESS_CONFIG_BYTES) {
    return {
      ok: false,
      code: 'output-too-large',
      reason: 'Patched JSON exceeds safe config size limit; apply manually',
    };
  }
  try {
    JSON.parse(stripUtf8Bom(serialized));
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

function splitYamlMappingLine(trimmed) {
  let quote = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && trimmed[i + 1] === "'") {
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
    if (ch === ':') {
      const rawKey = trimmed.slice(0, i).trim();
      if (!rawKey) return null;
      const isQuotedKey =
        (rawKey.startsWith('"') && rawKey.endsWith('"') && rawKey.length >= 2) ||
        (rawKey.startsWith("'") && rawKey.endsWith("'") && rawKey.length >= 2);
      const next = trimmed[i + 1];
      if (!isQuotedKey && next !== undefined && !/\s/.test(next)) continue;
      return { key: unquoteYamlScalar(rawKey, { lower: false }), value: trimmed.slice(i + 1).trim() };
    }
  }
  return null;
}

/**
 * Quote-aware inspector for `approvals.mode` in Hermes YAML configs.
 * Returns null on missing, malformed, or ambiguous syntax (including duplicate top-level
 * `approvals` definitions, bare or quoted) so manual review is kept.
 * @param {string | null | undefined} yamlText
 * @returns {string | null}
 */
export function detectHermesApprovalsMode(yamlText) {
  const body = stripUtf8Bom(yamlText);
  if (typeof body !== 'string' || !body.trim()) return null;
  let inApprovals = false;
  let approvalsChildIndent = null;
  let approvalsDefs = 0;
  /** @type {string[]} */
  const matches = [];
  for (const rawLine of body.split(/\r\n|\n/)) {
    const stripped = stripYamlComment(rawLine);
    if (!stripped.trim()) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = stripped.trim();
    if (indent === 0) {
      const topKv = splitYamlMappingLine(trimmed);
      if (topKv && topKv.key === 'approvals') {
        approvalsDefs++;
        if (approvalsDefs > 1) return null;
        if (!topKv.value) {
          inApprovals = true;
          approvalsChildIndent = null;
        } else if (topKv.value.startsWith('{') && topKv.value.endsWith('}')) {
          const pairs = parseYamlFlowMapping(topKv.value.slice(1, -1));
          if (!pairs) return null;
          for (const pair of pairs) {
            const kv = splitYamlFlowKeyValue(pair);
            if (kv && kv.key === 'mode') matches.push(unquoteYamlScalar(kv.value) || '');
          }
          inApprovals = false;
          approvalsChildIndent = null;
        } else {
          inApprovals = false;
          approvalsChildIndent = null;
        }
        continue;
      }
      inApprovals = false;
      approvalsChildIndent = null;
      continue;
    }
    if (!inApprovals) continue;
    if (approvalsChildIndent === null) approvalsChildIndent = indent;
    if (indent === approvalsChildIndent) {
      const childKv = splitYamlMappingLine(trimmed);
      if (childKv && childKv.key === 'mode') {
        matches.push(unquoteYamlScalar(childKv.value) || '');
      }
    }
  }
  return approvalsDefs === 1 && matches.length === 1 && matches[0] ? matches[0] : null;
}

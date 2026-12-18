// Multiline-string and array-of-tables-aware Codex TOML scanner, value decoder, and MCP parser.

import { parseTomlStringValue } from '../../ecosystem/shared.js';
import { advanceTomlMultilineState } from '../../toml-scan.js';
import { findMcpServerNameProblems, normalizeMcpServerDef } from './normalize.js';

const CODEX_INLINE_SUB_KEYS = new Set(['env', 'http_headers', 'env_http_headers', 'headers']);

/**
 * Read a quoted TOML key segment that starts at `s[i]` (`"` basic or `'` literal) and decode the
 * basic-string escapes (`\u0061`, `\"`, `\\`...), so `["d\u0065mo"]` and `[demo]` name the same server.
 *
 * @param {string} s
 * @param {number} i
 * @returns {{ value: string, next: number, closed: boolean }}
 */
function readTomlQuotedKey(s, i) {
  const q = s[i];
  i++;
  let value = '';
  while (i < s.length && s[i] !== q) {
    if (q === '"' && s[i] === '\\' && i + 1 < s.length) {
      const next = s[i + 1];
      const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' }[next];
      if (simple !== undefined) {
        value += simple;
        i += 2;
        continue;
      }
      const hexLen = next === 'u' ? 4 : next === 'U' ? 8 : next === 'x' ? 2 : 0;
      const hex = s.slice(i + 2, i + 2 + hexLen);
      const cp = hexLen && hex.length === hexLen && /^[0-9A-Fa-f]+$/.test(hex) ? parseInt(hex, 16) : -1;
      if (cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        value += String.fromCodePoint(cp);
        i += 2 + hexLen;
        continue;
      }
      value += next;
      i += 2;
      continue;
    }
    value += s[i++];
  }
  const closed = i < s.length && s[i] === q;
  return { value, next: closed ? i + 1 : i, closed };
}

export function formatTomlKey(key) {
  const s = String(key ?? '');
  if (/^[A-Za-z0-9_-]+$/.test(s)) return s;
  return formatTomlString(s);
}

export function formatTomlString(val) {
  const s = String(val ?? '');
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

function parseTomlHeaderSegments(headerBody) {
  const segs = [];
  let i = 0;
  const s = headerBody.trim();
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) break;
    if (s[i] === '"' || s[i] === "'") {
      const read = readTomlQuotedKey(s, i);
      i = read.next;
      segs.push(read.value);
    } else {
      let tok = '';
      while (i < s.length && s[i] !== '.' && s[i] !== ' ' && s[i] !== '\t') {
        tok += s[i++];
      }
      if (tok) segs.push(tok);
    }
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (s[i] === '.') i++;
  }
  return segs;
}

/**
 * Parse a TOML `[table]` or `[[array.of.tables]]` header line (must only be called outside multiline strings).
 *
 * @param {string} line
 * @returns {{ isArrayTable: boolean, segments: string[] } | null}
 */
function parseTomlHeaderLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  const isArrayTable = trimmed.startsWith('[[');
  const openLen = isArrayTable ? 2 : 1;
  let inQuote = '';
  let closeIdx = -1;

  for (let i = openLen; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inQuote) {
      if (inQuote === '"' && ch === '\\') {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (isArrayTable) {
      if (ch === ']' && trimmed[i + 1] === ']') {
        closeIdx = i;
        break;
      }
    } else if (ch === ']') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return null;
  const trailing = trimmed.slice(closeIdx + openLen).trim();
  if (trailing && !trailing.startsWith('#')) return null;
  const segments = parseTomlHeaderSegments(trimmed.slice(openLen, closeIdx));
  return segments.length > 0 ? { isArrayTable, segments } : null;
}

/**
 * Structurally scan a TOML document into ordered sections, tracking multiline strings (`"""`/`'''`)
 * and BOTH `[table]` and `[[array.of.tables]]` boundaries so strings never look like tables and
 * `[[...]]` tables are never swallowed by a preceding `[mcp_servers.<name>]` section.
 *
 * @param {string} tomlText
 * @returns {Array<{
 *   isArrayTable: boolean,
 *   segments: string[] | null,
 *   mcpName: string | null,
 *   mcpSub: string | null,
 *   lines: string[],
 *   lineMultilineBefore: Array<null | '"""' | "'''">,
 * }>}
 */
export function scanTomlSections(tomlText) {
  const raw = typeof tomlText === 'string' ? tomlText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : '';
  const lines = raw.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  /** @type {Array<{ isArrayTable: boolean, segments: string[] | null, mcpName: string | null, mcpSub: string | null, lines: string[], lineMultilineBefore: Array<null | '"""' | "'''"> }>} */
  const sections = [];
  let cur = {
    isArrayTable: false,
    segments: /** @type {string[] | null} */ (null),
    mcpName: /** @type {string | null} */ (null),
    mcpSub: /** @type {string | null} */ (null),
    lines: /** @type {string[]} */ ([]),
    lineMultilineBefore: /** @type {Array<null | '"""' | "'''">} */ ([]),
  };

  /** @type {null | '"""' | "'''"} */
  let mlState = null;

  for (const line of lines) {
    if (mlState === null) {
      const hdr = parseTomlHeaderLine(line);
      if (hdr) {
        if (cur.lines.length > 0 || cur.segments !== null) {
          sections.push(cur);
        }
        const isMcp = !hdr.isArrayTable && hdr.segments.length >= 2 && hdr.segments[0].toLowerCase() === 'mcp_servers';
        cur = {
          isArrayTable: hdr.isArrayTable,
          segments: hdr.segments,
          mcpName: isMcp ? hdr.segments[1] : null,
          mcpSub: isMcp && hdr.segments[2] ? hdr.segments[2].toLowerCase() : null,
          lines: [line],
          lineMultilineBefore: [null],
        };
        mlState = advanceTomlMultilineState(line, null);
        continue;
      }
    }
    cur.lines.push(line);
    cur.lineMultilineBefore.push(mlState);
    mlState = advanceTomlMultilineState(line, mlState);
  }
  if (cur.lines.length > 0 || cur.segments !== null) {
    sections.push(cur);
  }
  return sections;
}

/**
 * Parse a `key = value` line, including quoted and dotted keys (`env.FOO = "x"`).
 * `key` is the FIRST key segment, `rest` the remaining dotted segments, and `rhsCol` the column in
 * the ORIGINAL line where the value starts (so callers can scan the complete value).
 *
 * @param {string} line
 * @returns {{ key: string, rest: string[], rhs: string, rhsCol: number } | null}
 */
export function parseTomlKeyValueLine(line) {
  const indent = line.length - line.trimStart().length;
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) return null;
  /** @type {string[]} */
  const segs = [];
  let i = 0;
  for (;;) {
    let seg = '';
    if (trimmed[i] === '"' || trimmed[i] === "'") {
      const read = readTomlQuotedKey(trimmed, i);
      if (!read.closed) return null;
      seg = read.value;
      i = read.next;
    } else {
      while (i < trimmed.length && /[A-Za-z0-9_-]/.test(trimmed[i])) {
        seg += trimmed[i++];
      }
    }
    if (!seg) return null;
    segs.push(seg);
    while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i++;
    if (trimmed[i] !== '.') break;
    i++;
    while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i++;
  }
  if (trimmed[i] !== '=') return null;
  return { key: segs[0], rest: segs.slice(1), rhs: trimmed.slice(i + 1).trim(), rhsCol: indent + i + 1 };
}

/**
 * Find the last line occupied by the TOML value that starts at `lines[startIdx][startCol]`.
 * Tracks the FULL value: basic/literal strings, multiline strings (`"""`/`'''`), nested arrays and
 * inline tables, and `#` comments, so a `]`, `}` or `#` inside a quoted string never ends the value.
 *
 * @param {string[]} lines
 * @param {number} startIdx
 * @param {number} startCol
 * @returns {number}
 */
export function findTomlValueEndLine(lines, startIdx, startCol) {
  return scanTomlValueEnd(lines, startIdx, startCol).endIdx;
}

/**
 * Same scan as `findTomlValueEndLine`, plus `closed`: false when the document ends inside a multiline
 * string, an array or an inline table.
 *
 * @param {string[]} lines
 * @param {number} startIdx
 * @param {number} startCol
 * @returns {{ endIdx: number, closed: boolean }}
 */
function scanTomlValueEnd(lines, startIdx, startCol) {
  let depth = 0;
  /** @type {null | '"""' | "'''"} */
  let ml = null;
  for (let li = startIdx; li < lines.length; li++) {
    const line = lines[li];
    let i = li === startIdx ? startCol : 0;
    while (i < line.length) {
      if (ml) {
        if (ml === '"""' && line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line.startsWith(ml, i)) {
          // Up to two extra quotes directly before the delimiter belong to the string content.
          let q = 3;
          while (q < 5 && line[i + q] === ml[0]) q++;
          i += q;
          ml = null;
          continue;
        }
        i++;
        continue;
      }
      const ch = line[i];
      if (ch === '#') break;
      if (line.startsWith('"""', i)) {
        ml = '"""';
        i += 3;
        continue;
      }
      if (line.startsWith("'''", i)) {
        ml = "'''";
        i += 3;
        continue;
      }
      if (ch === '"') {
        i++;
        while (i < line.length && line[i] !== '"') i += line[i] === '\\' ? 2 : 1;
        i++;
        continue;
      }
      if (ch === "'") {
        i++;
        while (i < line.length && line[i] !== "'") i++;
        i++;
        continue;
      }
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      i++;
    }
    if (ml === null && depth === 0) return { endIdx: li, closed: true };
  }
  return { endIdx: lines.length - 1, closed: false };
}

/**
 * Check the statement structure of a TOML document: every table header is closed and well formed,
 * every other statement is a `key = value` pair, and every value is terminated. A malformed line is
 * an ERROR, never skipped: an unclosed `[mcp_servers.demo` header would otherwise merge the server
 * into the section before it, the server would read as absent, and sync would plan its deletion.
 * Messages name the line number only and never contain a value.
 *
 * @param {string} tomlText
 * @returns {string[]}
 */
function findTomlSyntaxErrors(tomlText) {
  /** @type {string[]} */
  const errors = [];
  const raw = typeof tomlText === 'string' ? tomlText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : '';
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      if (!parseTomlHeaderLine(lines[i])) {
        errors.push(`line ${i + 1}: malformed TOML table header (unclosed "[" or invalid name)`);
      }
      continue;
    }
    const kv = parseTomlKeyValueLine(lines[i]);
    if (!kv || !kv.rhs || kv.rhs.startsWith('#')) {
      errors.push(`line ${i + 1}: malformed TOML line (expected \`key = value\` or a \`[table]\` header)`);
      continue;
    }
    const end = scanTomlValueEnd(lines, i, kv.rhsCol);
    if (!end.closed) {
      errors.push(`line ${i + 1}: unterminated TOML value (a multiline string, array or inline table is not closed)`);
    }
    i = end.endIdx;
  }
  return errors;
}

/**
 * Parse a TOML inline table of string values (`{ FOO = "bar", "X-Key" = 'v', M = """x""" }`, possibly
 * spanning lines) into a plain object. Multiline `"""`/`'''` strings are decoded. `table` is `null`
 * for a value that is not a closed inline table. `bad` names every entry that is not a decodable
 * string (`?` when the key itself does not parse), so the caller reports it and never drops it silently.
 *
 * @param {string} text value text starting at `{`
 * @returns {{ table: Record<string, string> | null, bad: string[] }}
 */
function parseTomlInlineStringTable(text) {
  const src = String(text ?? '').trimStart();
  if (src[0] !== '{') return { table: null, bad: [] };
  /** @type {string[]} */
  const parts = [];
  let cur = '';
  let depth = 0;
  let closed = false;
  for (let i = 0; i < src.length && !closed; i++) {
    const ch = src[i];
    if (src.startsWith('"""', i) || src.startsWith("'''", i)) {
      const ml = decodeTomlMultilineStringAt(src, i);
      if (!ml) return { table: null, bad: [] };
      cur += src.slice(i, ml.end);
      i = ml.end - 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) j += ch === '"' && src[j] === '\\' ? 2 : 1;
      cur += src.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth++;
      if (depth === 1) continue;
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) {
        parts.push(cur);
        closed = true;
        continue;
      }
    } else if (ch === ',' && depth === 1) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch === '\n' ? ' ' : ch;
  }
  if (!closed) return { table: null, bad: [] };
  /** @type {Record<string, string>} */
  const out = {};
  /** @type {string[]} */
  const bad = [];
  for (const part of parts) {
    if (!part.trim()) continue;
    const kv = parseTomlKeyValueLine(part);
    if (!kv || kv.rest.length > 0) {
      bad.push(kv ? [kv.key, ...kv.rest].join('.') : '?');
      continue;
    }
    const val =
      kv.rhs.startsWith('"""') || kv.rhs.startsWith("'''") ? decodeTomlMultilineString(kv.rhs) : parseTomlStringValue(kv.rhs);
    if (val === null) bad.push(kv.key);
    else out[kv.key] = val;
  }
  return { table: out, bad };
}

/**
 * Decode a complete TOML multiline string (`"""..."""` basic or `'''...'''` literal). `text` starts at
 * the opening delimiter and holds the whole value. Returns `null` for an unterminated string, an
 * unknown escape, or trailing non-comment text.
 *
 * @param {string} text
 * @returns {string | null}
 */
function decodeTomlMultilineString(text) {
  const read = decodeTomlMultilineStringAt(text, 0);
  if (!read) return null;
  const rest = text.slice(read.end).trim();
  return rest && !rest.startsWith('#') ? null : read.value;
}

/**
 * Decode the TOML multiline string whose opening delimiter is at `text[start]`. `end` is the index
 * after the closing delimiter. Returns `null` for an unterminated string or an unknown escape.
 *
 * @param {string} text
 * @param {number} start
 * @returns {{ value: string, end: number } | null}
 */
function decodeTomlMultilineStringAt(text, start) {
  const delim = text.slice(start, start + 3);
  if (delim !== '"""' && delim !== "'''") return null;
  const q = delim[0];
  const lineEndRe = /[ \t]*\n/y;
  let i = start + 3;
  if (text[i] === '\n') i++;
  let out = '';
  while (i < text.length) {
    const ch = text[i];
    if (q === '"' && ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) return null;
      // A backslash at the end of a line trims the newline and all following whitespace.
      lineEndRe.lastIndex = i + 1;
      const lineEnd = lineEndRe.exec(text);
      if (lineEnd) {
        i += 1 + lineEnd[0].length;
        while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n')) i++;
        continue;
      }
      const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' }[next];
      if (simple !== undefined) {
        out += simple;
        i += 2;
        continue;
      }
      const hexLen = next === 'u' ? 4 : next === 'U' ? 8 : next === 'x' ? 2 : 0;
      const hex = text.slice(i + 2, i + 2 + hexLen);
      if (!hexLen || hex.length !== hexLen || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
      out += String.fromCodePoint(cp);
      i += 2 + hexLen;
      continue;
    }
    if (text.startsWith(delim, i)) {
      // Up to two quotes directly before the closing delimiter belong to the string content.
      let extra = 0;
      while (extra < 2 && text[i + 3 + extra] === q) extra++;
      out += q.repeat(extra);
      return { value: out, end: i + 3 + extra };
    }
    out += ch;
    i++;
  }
  return null;
}

/**
 * Parse the COMPLETE TOML array of strings that starts at `lines[idx][rhsCol]`: basic, literal and
 * multiline (`"""`/`'''`) items, across lines and comments. `ok` is false for a value that is not an
 * array, an item that is not a decodable string, or an unterminated array.
 *
 * @param {string[]} lines
 * @param {number} idx
 * @param {number} rhsCol
 * @returns {{ ok: boolean, items: string[], endIdx: number }}
 */
function parseCodexTomlStringArray(lines, idx, rhsCol) {
  const endIdx = findTomlValueEndLine(lines, idx, rhsCol);
  const text = [lines[idx].slice(rhsCol), ...lines.slice(idx + 1, endIdx + 1)].join('\n');
  /** @type {string[]} */
  const items = [];
  const fail = { ok: false, items, endIdx };
  let i = 0;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  if (text[i] !== '[') return fail;
  i++;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === ',') {
      i++;
    } else if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === ']') {
      const rest = text.slice(i + 1).trim();
      return { ok: !rest || rest.startsWith('#'), items, endIdx };
    } else if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
      const ml = decodeTomlMultilineStringAt(text, i);
      if (!ml) return fail;
      items.push(ml.value);
      i = ml.end;
    } else if (ch === '"' || ch === "'") {
      const read = readTomlQuotedKey(text, i);
      if (!read.closed || text.slice(i, read.next).includes('\n')) return fail;
      items.push(read.value);
      i = read.next;
    } else {
      return fail;
    }
  }
  return fail;
}

/**
 * Read the COMPLETE TOML string value of the `key = value` pair on `lines[idx]`, including a
 * multiline string that continues on later lines. `value` is `null` when the value is not a
 * decodable string; `endIdx` is the last line that the value occupies.
 *
 * @param {string[]} lines
 * @param {number} idx
 * @param {{ rhs: string, rhsCol: number }} kv
 * @returns {{ value: string | null, endIdx: number }}
 */
function readTomlStringValueAt(lines, idx, kv) {
  if (kv.rhs.startsWith('"""') || kv.rhs.startsWith("'''")) {
    const endIdx = findTomlValueEndLine(lines, idx, kv.rhsCol);
    const text = [lines[idx].slice(kv.rhsCol).trimStart(), ...lines.slice(idx + 1, endIdx + 1)].join('\n');
    return { value: decodeTomlMultilineString(text), endIdx };
  }
  return { value: parseTomlStringValue(kv.rhs), endIdx: idx };
}

/**
 * Find MCP servers that a Codex TOML document defines WITHOUT a `[mcp_servers.<name>]` table header:
 * `mcp_servers.demo = { ... }` or `mcp_servers.demo.command = "x"` at the root, and `demo = { ... }`
 * or `demo.command = "x"` under `[mcp_servers]`. A `[mcp_servers.<name>]` block appended next to
 * such a definition makes the TOML invalid (duplicate table). `*` means the whole `mcp_servers`
 * table is one inline value.
 *
 * @param {ReturnType<typeof scanTomlSections>} sections
 * @returns {Set<string>}
 */
export function findInlineCodexServerNames(sections) {
  /** @type {Set<string>} */
  const names = new Set();
  for (const sec of sections) {
    const isRoot = sec.segments === null;
    const isMcpTable =
      !isRoot && !sec.isArrayTable && sec.segments?.length === 1 && sec.segments[0].toLowerCase() === 'mcp_servers';
    if (!isRoot && !isMcpTable) continue;
    for (let i = 0; i < sec.lines.length; i++) {
      if (sec.lineMultilineBefore[i] !== null) continue;
      const kv = parseTomlKeyValueLine(sec.lines[i]);
      if (!kv) continue;
      i = findTomlValueEndLine(sec.lines, i, kv.rhsCol);
      if (isMcpTable) {
        names.add(kv.key);
      } else if (kv.key.toLowerCase() === 'mcp_servers') {
        names.add(kv.rest.length > 0 ? kv.rest[0] : '*');
      }
    }
  }
  return names;
}

/**
 * Parse `[mcp_servers.<name>]` sections (including `.env`, `.http_headers`, `.env_http_headers`,
 * `env_vars`, and `bearer_token_env_var`) using the multiline-string & array-table-aware TOML scanner.
 *
 * @param {string} tomlText
 */
export function parseCodexTomlMcpServers(tomlText) {
  return parseCodexTomlMcpServersDetailed(tomlText).servers;
}

/**
 * Same as `parseCodexTomlMcpServers`, plus `errors`: one entry for every string field whose value
 * could not be decoded (not a string, unterminated, unknown escape). Multiline `"""`/`'''` strings
 * are decoded completely. Errors name the field only and never contain a value.
 *
 * @param {string} tomlText
 * @returns {{ servers: Array<NonNullable<ReturnType<typeof normalizeMcpServerDef>>>, errors: string[] }}
 */
export function parseCodexTomlMcpServersDetailed(tomlText) {
  /** @type {string[]} */
  const errors = [];
  if (typeof tomlText !== 'string' || !tomlText.trim()) return { servers: [], errors };
  // Syntax FIRST: a malformed header or line must fail before any server name is compared with a
  // baseline, so malformed TOML never reads as "server removed".
  errors.push(...findTomlSyntaxErrors(tomlText));
  const sections = scanTomlSections(tomlText);
  // An inline or dotted server definition is not read by this parser. It is an ERROR, never "no
  // server": read as absent, the server would be deleted from every managed target.
  for (const inlineName of findInlineCodexServerNames(sections)) {
    errors.push(
      inlineName === '*'
        ? 'mcp_servers: defined as one inline table (convert every server to a `[mcp_servers.<name>]` table)'
        : `mcp_servers.${inlineName}: defined as an inline table or dotted key (convert it to a \`[mcp_servers.${formatTomlKey(inlineName)}]\` table)`
    );
  }
  /** @type {Map<string, any>} */
  const byName = new Map();

  const ensureServer = (name) => {
    if (!byName.has(name)) {
      byName.set(name, {
        name,
        command: null,
        args: [],
        url: null,
        type: null,
        cwd: null,
        env: {},
        headers: {},
        enabled: true,
        disabled: false,
      });
    }
    return byName.get(name);
  };

  for (const sec of sections) {
    if (!sec.mcpName) continue;
    const curServer = ensureServer(sec.mcpName);
    const sub = sec.mcpSub;
    if (sub && sub !== 'env' && sub !== 'http_headers' && sub !== 'headers' && sub !== 'env_http_headers') {
      continue;
    }

    /** @param {string} subName @param {string} k @param {string | null} val */
    const assignSubValue = (subName, k, val) => {
      if (val === null) return;
      if (subName === 'env') {
        curServer.env[k] = val;
      } else if (subName === 'http_headers' || subName === 'headers') {
        curServer.headers[k] = val;
      } else if (subName === 'env_http_headers' && val.trim()) {
        curServer.headers[k] = `\${${val.trim()}}`;
      }
    };

    for (let i = 1; i < sec.lines.length; i++) {
      if (sec.lineMultilineBefore[i] !== null) continue;
      const line = sec.lines[i];
      const kv = parseTomlKeyValueLine(line);
      if (!kv) continue;

      // Read the complete string value (multiline included) and move past it. `strict` reports any
      // non-string value; otherwise only a quoted value that does not decode is an error.
      /** @param {string} label @param {boolean} strict */
      const readStr = (label, strict) => {
        const read = readTomlStringValueAt(sec.lines, i, kv);
        i = read.endIdx;
        if (read.value === null && (strict || kv.rhs[0] === '"' || kv.rhs[0] === "'")) {
          errors.push(
            `mcp_servers.${sec.mcpName}${sub ? `.${sub}` : ''}.${label}: unsupported TOML value (expected a string that sync can decode)`
          );
        }
        return read.value;
      };

      if (sub) {
        if (kv.rest.length === 0) assignSubValue(sub, kv.key, readStr(kv.key, false));
        continue;
      }

      const kLower = kv.key.toLowerCase();
      if (CODEX_INLINE_SUB_KEYS.has(kLower)) {
        // `env.FOO = "x"` (dotted key) or `env = { FOO = "x" }` (inline table) in the primary section.
        if (kv.rest.length === 1) {
          assignSubValue(kLower, kv.rest[0], readStr(`${kLower}.${kv.rest[0]}`, false));
        } else if (kv.rest.length === 0) {
          const endIdx = findTomlValueEndLine(sec.lines, i, kv.rhsCol);
          const valueText = [line.slice(kv.rhsCol), ...sec.lines.slice(i + 1, endIdx + 1)].join('\n');
          const inline = parseTomlInlineStringTable(valueText);
          if (!inline.table) {
            errors.push(`mcp_servers.${sec.mcpName}.${kLower}: unsupported TOML value (expected an inline table of strings that sync can decode)`);
          } else {
            for (const [tk, tv] of Object.entries(inline.table)) assignSubValue(kLower, tk, tv);
            for (const badKey of inline.bad) {
              errors.push(`mcp_servers.${sec.mcpName}.${kLower}.${badKey}: unsupported TOML value (expected a string that sync can decode)`);
            }
          }
          i = endIdx;
        }
        continue;
      }
      if (kv.rest.length > 0) continue;
      if (kLower === 'command') {
        const val = readStr('command', true);
        if (val !== null) curServer.command = val;
      } else if (kLower === 'url') {
        const val = readStr('url', true);
        if (val !== null) curServer.url = val;
      } else if (kLower === 'type' || kLower === 'transport') {
        const val = readStr(kLower, true);
        if (val !== null) curServer.type = val;
      } else if (kLower === 'cwd') {
        const val = readStr('cwd', true);
        if (val !== null) curServer.cwd = val;
      } else if (kLower === 'bearer_token_env_var') {
        const envVar = readStr('bearer_token_env_var', true);
        if (envVar !== null && envVar.trim()) {
          curServer.headers.Authorization = `Bearer \${${envVar.trim()}}`;
        }
      } else if (kLower === 'enabled') {
        if (/^false(?:\s*#.*)?$/i.test(kv.rhs)) {
          curServer.enabled = false;
          curServer.disabled = true;
        } else if (/^true(?:\s*#.*)?$/i.test(kv.rhs)) {
          curServer.enabled = true;
          curServer.disabled = false;
        }
      } else if (kLower === 'disabled') {
        if (/^true(?:\s*#.*)?$/i.test(kv.rhs)) {
          curServer.disabled = true;
          curServer.enabled = false;
        }
      } else if (kLower === 'args' || kLower === 'env_vars') {
        const parsedArr = parseCodexTomlStringArray(sec.lines, i, kv.rhsCol);
        i = parsedArr.endIdx;
        if (!parsedArr.ok) {
          errors.push(
            `mcp_servers.${sec.mcpName}.${kLower}: unsupported TOML value (expected an array of strings that sync can decode)`
          );
        } else if (kLower === 'args') {
          curServer.args = parsedArr.items;
        } else {
          for (const varName of parsedArr.items) {
            if (varName.trim()) curServer.env[varName.trim()] = `\${${varName.trim()}}`;
          }
        }
      }
    }
  }

  errors.push(...findMcpServerNameProblems(byName.keys()));
  const out = [];
  for (const raw of byName.values()) {
    const norm = normalizeMcpServerDef(raw.name, {
      ...raw,
      env: Object.keys(raw.env).length > 0 ? raw.env : undefined,
      headers: Object.keys(raw.headers).length > 0 ? raw.headers : undefined,
    }, { dialect: 'codex-toml' });
    if (norm) out.push(norm);
  }
  return { servers: out, errors };
}

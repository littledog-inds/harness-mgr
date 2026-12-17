// Single-source TOML line scanners, string/key decoders, header/assignment parsers,
// inline-table/array parsers, and string/key formatters (#300).
// Keep this file dependency-free; every module that reads or rewrites TOML imports from here.

/**
 * Advance TOML multiline-string state (`"""` / `'''`) across one physical line.
 * Returns the still-open delimiter after the line, or `null` when no multiline string is open.
 *
 * Honors basic-string escapes (`\"`), literal strings (no escapes), `#` comments outside strings,
 * and the TOML rule that up to two quotes directly before a closing delimiter belong to the content
 * (`"""a""""` closes with content `a"`), so a quote run never reopens a phantom single-line string.
 *
 * @param {string} line
 * @param {string | null} currentDelim
 * @returns {null | '"""' | "'''"}
 */
export function advanceTomlMultilineState(line, currentDelim) {
  /** @type {null | '"""' | "'''"} */
  let delim = currentDelim === '"""' || currentDelim === "'''" ? currentDelim : null;
  let inSingleQuote = null;
  let i = 0;
  const len = line.length;
  while (i < len) {
    if (delim) {
      if (delim === '"""' && line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith(delim, i)) {
        let run = 3;
        while (run < 5 && line[i + run] === delim[0]) run++;
        delim = null;
        i += run;
        continue;
      }
      i++;
      continue;
    }
    if (inSingleQuote) {
      if (inSingleQuote === '"' && line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line[i] === inSingleQuote) inSingleQuote = null;
      i++;
      continue;
    }
    const ch = line[i];
    if (ch === '#') break;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      delim = line[i] === '"' ? '"""' : "'''";
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") inSingleQuote = ch;
    i++;
  }
  return delim;
}

/**
 * Find the first unquoted occurrence of `target` outside `#` comments in a single TOML line.
 * Returns `-1` when not found and `-2` when an unclosed quote is encountered.
 *
 * @param {string} str
 * @param {string} target
 * @returns {number}
 */
export function findUnquotedChar(str, target) {
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < str.length) {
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
    if (ch === '#') return -1;
    if (ch === target) return i;
  }
  return quote ? -2 : -1;
}

/**
 * Strip a `#` comment outside single-line quotes from a TOML line, returning an error if a quote is unclosed.
 *
 * @param {string} line
 * @returns {{ ok: boolean, text?: string, errorMessage?: string }}
 */
export function stripTomlLineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < line.length) {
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
    if (ch === '#') {
      return { ok: true, text: line.slice(0, i) };
    }
  }
  if (quote) {
    return { ok: false, errorMessage: 'Unterminated string literal' };
  }
  return { ok: true, text: line };
}

/**
 * Strip a trailing `#` comment outside quotes from a TOML line and return the prefix string.
 *
 * @param {string} line
 * @returns {string}
 */
export function stripTomlTrailingComment(line) {
  let inStr = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inStr) {
      if (inStr === '"' && ch === '\\' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

/**
 * Strip a `#` comment from a TOML line while respecting both single-line and multiline string delimiters.
 *
 * @param {string} line
 * @returns {{ text: string, inMultiline: boolean }}
 */
export function stripTomlLineCommentSafe(line) {
  let delim = null;
  let single = null;
  for (let i = 0; i < line.length; i++) {
    if (delim) {
      if (delim === '"""' && line[i] === '\\') {
        i++;
        continue;
      }
      if (line.startsWith(delim, i)) {
        let run = 3;
        while (run < 5 && line[i + run] === delim[0]) run++;
        delim = null;
        i += run - 1;
        continue;
      }
      continue;
    }
    if (single) {
      if (single === '"' && line[i] === '\\') {
        i++;
        continue;
      }
      if (line[i] === single) single = null;
      continue;
    }
    const ch = line[i];
    if (ch === '#') return { text: line.slice(0, i), inMultiline: false };
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      delim = line[i] === '"' ? '"""' : "'''";
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") single = ch;
  }
  return { text: line, inMultiline: delim !== null };
}

/**
 * Decode the interior of a TOML basic string (`"..."`) with full TOML 1.0 escape semantics
 * (`\b`, `\t`, `\n`, `\f`, `\r`, `\"`, `\\`, `\uXXXX`, `\UXXXXXXXX`).
 * Returns `null` on any invalid escape sequence or invalid Unicode scalar value.
 *
 * @param {string} inner
 * @param {{ rejectSurrogates?: boolean }} [opts]
 * @returns {string | null}
 */
export function decodeTomlBasicString(inner, { rejectSurrogates = true } = {}) {
  let out = '';
  let i = 0;
  while (i < inner.length) {
    if (inner[i] !== '\\') {
      out += inner[i++];
      continue;
    }
    if (i + 1 >= inner.length) return null;
    const esc = inner[++i];
    if (esc === 'b') out += '\b';
    else if (esc === 't') out += '\t';
    else if (esc === 'n') out += '\n';
    else if (esc === 'f') out += '\f';
    else if (esc === 'r') out += '\r';
    else if (esc === '"') out += '"';
    else if (esc === '\\') out += '\\';
    else if (esc === 'u' || esc === 'U') {
      const width = esc === 'u' ? 4 : 8;
      const hex = inner.slice(i + 1, i + 1 + width);
      if (hex.length !== width || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (rejectSurrogates && cp >= 0xd800 && cp <= 0xdfff)) return null;
      out += String.fromCodePoint(cp);
      i += width;
    } else {
      return null;
    }
    i++;
  }
  return out;
}

/**
 * Decode a quoted TOML basic string literal including its surrounding `"..."` quotes.
 *
 * @param {string} lit
 * @returns {string | null}
 */
export function decodeTomlBasicStringLiteral(lit) {
  if (typeof lit !== 'string' || lit.length < 2 || !lit.startsWith('"') || !lit.endsWith('"')) return null;
  return decodeTomlBasicString(lit.slice(1, -1), { rejectSurrogates: true });
}

/**
 * Read a quoted TOML key starting at `s[i]` (`"` or `'`), decoding TOML basic-string escapes
 * (including TOML 1.1 `\e` and `\xNN` escapes, falling back to literal char for unrecognized escapes).
 *
 * @param {string} s
 * @param {number} i
 * @returns {{ value: string, next: number, closed: boolean }}
 */
export function readTomlQuotedKey(s, i) {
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

/**
 * Parse a single TOML quoted string token (`"..."` or `'...'`) starting at `startIdx`.
 *
 * @param {string} str
 * @param {number} [startIdx]
 * @returns {{ ok: boolean, value: string, nextIdx: number }}
 */
export function parseTomlStringToken(str, startIdx = 0) {
  if (typeof str !== 'string' || startIdx < 0 || startIdx >= str.length) {
    return { ok: false, value: '', nextIdx: startIdx };
  }
  const quote = str[startIdx];
  if (quote !== '"' && quote !== "'") {
    return { ok: false, value: '', nextIdx: startIdx };
  }
  if (quote === "'") {
    const closeIdx = str.indexOf("'", startIdx + 1);
    if (closeIdx === -1) return { ok: false, value: '', nextIdx: str.length };
    return { ok: true, value: str.slice(startIdx + 1, closeIdx), nextIdx: closeIdx + 1 };
  }
  let out = '';
  let i = startIdx + 1;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\' && i + 1 < str.length) {
      const next = str[i + 1];
      if (next === '"' || next === '\\' || next === '/') {
        out += next;
        i += 2;
      } else if (next === 'n') {
        out += '\n';
        i += 2;
      } else if (next === 'r') {
        out += '\r';
        i += 2;
      } else if (next === 't') {
        out += '\t';
        i += 2;
      } else if (next === 'b') {
        out += '\b';
        i += 2;
      } else if (next === 'f') {
        out += '\f';
        i += 2;
      } else if (next === 'u' && i + 5 < str.length && /^[0-9a-fA-F]{4}$/.test(str.slice(i + 2, i + 6))) {
        out += String.fromCharCode(parseInt(str.slice(i + 2, i + 6), 16));
        i += 6;
      } else if (next === 'U' && i + 9 < str.length && /^[0-9a-fA-F]{8}$/.test(str.slice(i + 2, i + 10))) {
        const cp = parseInt(str.slice(i + 2, i + 10), 16);
        if (cp <= 0x10ffff) out += String.fromCodePoint(cp);
        i += 10;
      } else {
        out += `\\${next}`;
        i += 2;
      }
      continue;
    }
    if (ch === '"') {
      return { ok: true, value: out, nextIdx: i + 1 };
    }
    out += ch;
    i++;
  }
  return { ok: false, value: '', nextIdx: str.length };
}

/**
 * Parse a TOML dotted key path (e.g. `projects."/work/repo"` or `mcp_servers."my.demo".env`)
 * into decoded key segments. Returns `null` if malformed.
 *
 * @param {string} rawKey
 * @param {{ strictEscapes?: boolean }} [opts]
 * @returns {string[] | null}
 */
export function parseTomlKeySegments(rawKey, { strictEscapes = false } = {}) {
  if (typeof rawKey !== 'string') return null;
  const s = rawKey.trim();
  if (!s) return null;
  /** @type {string[]} */
  const segments = [];
  let i = 0;

  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) return null;

    if (s[i] === '"') {
      const start = i++;
      let val = '';
      let closed = false;
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) {
          if (!strictEscapes) val += s[i + 1];
          i += 2;
          continue;
        }
        if (s[i] === '"') {
          closed = true;
          i++;
          break;
        }
        if (!strictEscapes) val += s[i];
        i++;
      }
      if (!closed) return null;
      if (strictEscapes) {
        const decoded = decodeTomlBasicStringLiteral(s.slice(start, i));
        if (decoded === null) return null;
        segments.push(decoded);
      } else {
        segments.push(val);
      }
    } else if (s[i] === "'") {
      const closeIdx = s.indexOf("'", i + 1);
      if (closeIdx === -1) return null;
      segments.push(s.slice(i + 1, closeIdx));
      i = closeIdx + 1;
    } else {
      const start = i;
      while (i < s.length && /[A-Za-z0-9_-]/.test(s[i])) i++;
      if (i === start) return null;
      segments.push(s.slice(start, i));
    }

    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) break;
    if (s[i] !== '.') return null;
    i++;
    if (i >= s.length) return null;
  }

  return segments.length > 0 ? segments : null;
}

/**
 * Parse a TOML `[table]` or `[[array.of.tables]]` header line into `{ isArrayTable, segments }`.
 * Respects quotes containing `]` and ignores trailing `#` comments. Must be called outside multiline strings.
 *
 * @param {string} line
 * @param {{ strictEscapes?: boolean, tolerantHeader?: boolean }} [opts]
 * @returns {{ isArrayTable: boolean, segments: string[] } | null}
 */
export function parseTomlHeaderLine(line, { strictEscapes = false, tolerantHeader = false } = {}) {
  const trimmed = String(line ?? '').trim();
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
  const body = trimmed.slice(openLen, closeIdx);
  if (tolerantHeader) {
    /** @type {string[]} */
    const segs = [];
    let i = 0;
    const s = body.trim();
    while (i < s.length) {
      while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
      if (i >= s.length) break;
      if (s[i] === '"' || s[i] === "'") {
        const read = readTomlQuotedKey(s, i);
        i = read.next;
        segs.push(read.value);
      } else {
        let tok = '';
        while (i < s.length && s[i] !== '.' && s[i] !== ' ' && s[i] !== '\t') tok += s[i++];
        if (tok) segs.push(tok);
      }
      while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
      if (s[i] === '.') i++;
    }
    return segs.length > 0 ? { isArrayTable, segments: segs } : null;
  }
  const segments = parseTomlKeySegments(body, { strictEscapes });
  return segments && segments.length > 0 ? { isArrayTable, segments } : null;
}

/**
 * Split a comment-stripped TOML assignment line on the first unquoted `=`.
 *
 * @param {string} cleanLine
 * @returns {{ keyPart: string, valPart: string } | null}
 */
export function splitTomlAssignment(cleanLine) {
  let inQuote = null;
  for (let i = 0; i < cleanLine.length; i++) {
    const ch = cleanLine[i];
    if (inQuote) {
      if (inQuote === '"' && ch === '\\' && i + 1 < cleanLine.length) {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === '=') {
      return {
        keyPart: cleanLine.slice(0, i).trim(),
        valPart: cleanLine.slice(i + 1).trim(),
      };
    }
  }
  return null;
}

/**
 * Parse a single-line TOML string value (quoted `"..."` or `'...'`, optionally followed by `# comment`).
 *
 * @param {string} rhs
 * @returns {string | null}
 */
export function parseTomlStringValue(rhs) {
  if (typeof rhs !== 'string') return null;
  const trimmed = rhs.trim();
  if (!trimmed || (trimmed[0] !== '"' && trimmed[0] !== "'")) return null;
  const tok = parseTomlStringToken(trimmed, 0);
  if (!tok.ok) return null;
  const rest = trimmed.slice(tok.nextIdx).trim();
  if (rest && !rest.startsWith('#')) return null;
  return tok.value;
}

/**
 * Parse a multiline TOML array of string tokens starting at `lines[startLineIdx][startCol]` (just after `[`).
 *
 * @param {string[]} lines
 * @param {number} startLineIdx
 * @param {number} startCol
 * @returns {{ ok: boolean, items: string[], endLineIdx: number }}
 */
export function parseTomlStringArray(lines, startLineIdx, startCol) {
  /** @type {string[]} */
  const items = [];
  let lineIdx = startLineIdx;
  let col = startCol;
  while (lineIdx < lines.length) {
    const line = lines[lineIdx];
    while (col < line.length) {
      const ch = line[col];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === ',') {
        col++;
        continue;
      }
      if (ch === '#') {
        break;
      }
      if (ch === ']') {
        return { ok: true, items, endLineIdx: lineIdx };
      }
      if (ch === '"' || ch === "'") {
        const tok = parseTomlStringToken(line, col);
        if (!tok.ok) return { ok: false, items, endLineIdx: lineIdx };
        items.push(tok.value);
        col = tok.nextIdx;
        continue;
      }
      // Unexpected bare token inside string array; advance to avoid infinite loop.
      col++;
    }
    lineIdx++;
    col = 0;
  }
  return { ok: false, items, endLineIdx: lines.length - 1 };
}

/**
 * Decode a TOML array of string literals (`"..."`, `'...'`), respecting comments and trailing commas.
 * Returns `{ ok: true, values: string[] }` or `{ ok: false }` if any element is non-string or invalid.
 *
 * @param {string} innerRaw
 * @returns {{ ok: true, values: string[] } | { ok: false }}
 */
export function decodeTomlStringArray(innerRaw) {
  /** @type {string[]} */
  const values = [];
  let i = 0;
  const len = innerRaw.length;
  const skipWs = () => {
    while (i < len) {
      const ch = innerRaw[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i++;
        continue;
      }
      if (ch === '#') {
        while (i < len && innerRaw[i] !== '\n') i++;
        continue;
      }
      break;
    }
  };
  skipWs();
  while (i < len) {
    const ch = innerRaw[i];
    if (ch === '"') {
      if (innerRaw.startsWith('"""', i)) return { ok: false };
      let j = i + 1;
      while (j < len) {
        if (innerRaw[j] === '\\') {
          j += 2;
          continue;
        }
        if (innerRaw[j] === '"') break;
        j++;
      }
      if (j >= len || innerRaw[j] !== '"') return { ok: false };
      const decoded = decodeTomlBasicString(innerRaw.slice(i + 1, j), { rejectSurrogates: false });
      if (decoded === null) return { ok: false };
      values.push(decoded);
      i = j + 1;
    } else if (ch === "'") {
      if (innerRaw.startsWith("'''", i)) return { ok: false };
      const j = innerRaw.indexOf("'", i + 1);
      if (j === -1) return { ok: false };
      values.push(innerRaw.slice(i + 1, j));
      i = j + 1;
    } else {
      return { ok: false };
    }
    skipWs();
    if (i < len) {
      if (innerRaw[i] === ',') {
        i++;
        skipWs();
      } else {
        return { ok: false };
      }
    }
  }
  return { ok: true, values };
}

/**
 * Decode the TOML multiline string (`"""..."""` basic or `'''...'''` literal) whose opening delimiter
 * is at `text[start]`. Returns `{ value, end }` or `null` for unterminated strings or unknown escapes.
 *
 * @param {string} text
 * @param {number} start
 * @returns {{ value: string, end: number } | null}
 */
export function decodeTomlMultilineStringAt(text, start) {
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
 * Decode a complete TOML multiline string (`"""..."""` or `'''...'''`).
 * Returns `null` for unterminated strings, unknown escapes, or trailing non-comment text.
 *
 * @param {string} text
 * @returns {string | null}
 */
export function decodeTomlMultilineString(text) {
  const read = decodeTomlMultilineStringAt(text, 0);
  if (!read) return null;
  const rest = text.slice(read.end).trim();
  return rest && !rest.startsWith('#') ? null : read.value;
}

/**
 * Parse a single-line TOML inline table `{ key = "val", "X-Key" = 'val2' }` into a string record.
 *
 * @param {string} rhs
 * @param {{ forbiddenKeys?: ReadonlySet<string> }} [opts]
 * @returns {{ ok: boolean, map: Record<string, string> }}
 */
export function parseTomlInlineStringTable(rhs, { forbiddenKeys = null } = {}) {
  const trimmed = String(rhs || '').trim();
  if (!trimmed.startsWith('{')) return { ok: false, map: {} };
  let quote = null;
  let closeIdx = -1;
  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < trimmed.length) {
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
    if (ch === '}') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return { ok: false, map: {} };
  const after = trimmed.slice(closeIdx + 1).trim();
  if (after && !after.startsWith('#')) return { ok: false, map: {} };
  const inner = trimmed.slice(1, closeIdx).trim();
  /** @type {Record<string, string>} */
  const map = {};
  if (!inner) return { ok: true, map };

  const pairs = [];
  let start = 0;
  let inQ = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inQ) {
      if (inQ === '"' && ch === '\\' && i + 1 < inner.length) {
        i++;
        continue;
      }
      if (ch === inQ) inQ = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQ = ch;
      continue;
    }
    if (ch === ',') {
      pairs.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (inQ) return { ok: false, map: {} };
  pairs.push(inner.slice(start));

  for (const rawPair of pairs) {
    const pair = rawPair.trim();
    if (!pair) continue;
    const eqM = pair.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*(.+)$/);
    if (!eqM) return { ok: false, map: {} };
    const key = eqM[1] ?? eqM[2] ?? eqM[3];
    if (!key || (forbiddenKeys && forbiddenKeys.has(key))) continue;
    const val = parseTomlStringValue(eqM[4]);
    if (val === null) return { ok: false, map: {} };
    map[key] = val;
  }
  return { ok: true, map };
}

/**
 * Format a JavaScript string as a valid TOML 1.0 basic string (`"..."`), escaping backslashes,
 * quotes, and control characters (`< 0x20` and `0x7f`).
 *
 * @param {string} val
 * @returns {string}
 */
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

/**
 * Format a TOML key segment (bare when `[A-Za-z0-9_-]+`, otherwise basic-quoted).
 *
 * @param {string} key
 * @returns {string}
 */
export function formatTomlKey(key) {
  const s = String(key ?? '');
  if (/^[A-Za-z0-9_-]+$/.test(s)) return s;
  return formatTomlString(s);
}

/**
 * Format a simple TOML scalar (`boolean`, finite `number`, or `string`). Returns `null` otherwise.
 *
 * @param {unknown} val
 * @returns {string | null}
 */
export function formatTomlScalar(val) {
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  if (typeof val === 'string') return formatTomlString(val);
  return null;
}

/**
 * Parse a simple TOML scalar (`true`/`false`, decimal integer, single-line basic or literal string).
 *
 * @param {string} valPart
 * @returns {{ ok: boolean, value: boolean | number | string | undefined }}
 */
export function parseSimpleTomlScalar(valPart) {
  const s = String(valPart ?? '').trim();
  if (!s) return { ok: false, value: undefined };
  if (s === 'true') return { ok: true, value: true };
  if (s === 'false') return { ok: true, value: false };
  if (/^[+-]?\d+$/.test(s)) return { ok: true, value: Number(s) };
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2 && !s.startsWith('"""')) {
    const decoded = decodeTomlBasicStringLiteral(s);
    if (decoded !== null) return { ok: true, value: decoded };
    return { ok: false, value: undefined };
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2 && !s.startsWith("'''")) {
    const inner = s.slice(1, -1);
    if (!inner.includes("'")) return { ok: true, value: inner };
  }
  return { ok: false, value: undefined };
}

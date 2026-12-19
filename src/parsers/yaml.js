// Single-source YAML scanning, scalar decoding, flow-collection, and block-scalar helpers (#300).
// Keep this file dependency-free; every module that scans or rewrites YAML imports from here.

/**
 * Strip a YAML scalar value: decodes single-quoted (`''` -> `'`) and double-quoted strings,
 * strips trailing `#` comments on bare scalars, and returns `null` for empty, `null`, or `~`.
 *
 * @param {string} rawVal
 * @returns {string | null}
 */
export function stripYamlScalar(rawVal) {
  if (typeof rawVal !== 'string') return null;
  const trimmed = rawVal.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  if (trimmed.startsWith('"')) {
    let out = '';
    let i = 1;
    let closed = false;
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (ch === '\\' && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next === '"' || next === '\\' || next === '/') {
          out += next;
        } else if (next === 'n') {
          out += '\n';
        } else if (next === 'r') {
          out += '\r';
        } else if (next === 't') {
          out += '\t';
        } else {
          out += `\\${next}`;
        }
        i += 2;
        continue;
      }
      if (ch === '"') {
        closed = true;
        i++;
        break;
      }
      out += ch;
      i++;
    }
    if (closed) {
      const rest = trimmed.slice(i).trim();
      if (!rest || rest.startsWith('#')) {
        const inner = out.trim();
        return inner.length > 0 ? inner : null;
      }
    }
  }

  if (trimmed.startsWith("'")) {
    let out = '';
    let i = 1;
    let closed = false;
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (ch === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        closed = true;
        i++;
        break;
      }
      out += ch;
      i++;
    }
    if (closed) {
      const rest = trimmed.slice(i).trim();
      if (!rest || rest.startsWith('#')) {
        const inner = out.trim();
        return inner.length > 0 ? inner : null;
      }
    }
  }

  const noComment = trimmed.replace(/\s+#.*$/, '').trim();
  if (!noComment || noComment === 'null' || noComment === '~') return null;
  return noComment;
}

/**
 * Strip a trailing `# comment` outside quotes from a YAML line.
 * Respects YAML's rule that `#` begins a comment only at column 0 or after whitespace.
 *
 * @param {string} rawLine
 * @returns {string}
 */
export function stripYamlComment(rawLine) {
  let quote = null;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < rawLine.length) {
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && rawLine[i + 1] === "'") {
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

/**
 * Unquote a YAML scalar string (`"..."` or `'...'`), optionally lowercasing the result.
 *
 * @param {string | null | undefined} rawVal
 * @param {{ lower?: boolean }} [opts]
 * @returns {string}
 */
export function unquoteYamlScalar(rawVal, { lower = true } = {}) {
  const s = String(rawVal ?? '').trim();
  if (!s) return '';
  let decoded = s;
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      decoded = String(JSON.parse(s)).trim();
    } catch {
      // Fallback to raw slice when YAML escape syntax differs from strict JSON escapes.
      decoded = s.slice(1, -1).trim();
    }
  } else if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    decoded = s.slice(1, -1).replace(/''/g, "'").trim();
  }
  return lower ? decoded.toLowerCase() : decoded;
}

/**
 * Quote a string as a YAML double-quoted scalar safely (escapes `\` before `"`).
 *
 * @param {string} value
 * @returns {string}
 */
export function yamlQuote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Scan a quoted YAML scalar starting at `startIdx` until its matching closing quote.
 *
 * @param {string} str
 * @param {'"' | "'"} quote
 * @param {number} [startIdx]
 * @returns {{ closed: boolean, endIdx: number }}
 */
export function scanYamlQuotedUntilClose(str, quote, startIdx = 0) {
  let i = startIdx;
  while (i < str.length) {
    if (quote === '"' && str[i] === '\\') {
      i += i + 1 < str.length ? 2 : 1;
      continue;
    }
    if (quote === "'" && str[i] === "'" && str[i + 1] === "'") {
      i += 2;
      continue;
    }
    if (str[i] === quote) {
      return { closed: true, endIdx: i + 1 };
    }
    i++;
  }
  return { closed: false, endIdx: str.length };
}

/**
 * Find the key/value mapping separator `:` in a trimmed YAML line, respecting quoted keys and comments.
 * Returns the colon index, `-1` if no mapping separator is present, or `-2` for an unclosed quote.
 *
 * @param {string} str
 * @returns {number}
 */
export function findYamlMappingColon(str) {
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < str.length) {
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && str[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && i === 0) {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(str[i - 1]))) return -1;
    if (ch === ':' && (i + 1 === str.length || /\s/.test(str[i + 1]))) {
      return i;
    }
  }
  return quote ? -2 : -1;
}

/**
 * Split a trimmed YAML mapping line into `{ key, value }` (quote-aware, unquoting quoted keys).
 *
 * @param {string} trimmed
 * @returns {{ key: string, value: string } | null}
 */
export function splitYamlMappingLine(trimmed) {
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
 * Split the interior of a YAML flow mapping (`{ ... }`) on top-level commas outside quotes/nested flow.
 * Returns `null` if quotes or braces/brackets are unbalanced.
 *
 * @param {string} inner
 * @returns {string[] | null}
 */
export function parseYamlFlowMapping(inner) {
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

/**
 * Split one entry from a YAML flow mapping into `{ key, value }` (quote- and nesting-aware).
 *
 * @param {string} entry
 * @returns {{ key: string, value: string } | null}
 */
export function splitYamlFlowKeyValue(entry) {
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
 * Parse inline YAML flow array items like `["*.ts", "*.tsx"]` or `[*.ts, *.tsx]` tolerantly.
 *
 * @param {string} raw
 * @returns {string[]}
 */
export function parseYamlFlowArray(raw) {
  const s = String(raw || '').trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return [];
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  /** @type {string[]} */
  const items = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        cur += ch + inner[i + 1];
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && inner[i + 1] === "'") {
        cur += "''";
        i++;
        continue;
      }
      if (ch === quote) {
        cur += ch;
        quote = '';
        continue;
      }
      cur += ch;
      continue;
    }
    if ((ch === '"' || ch === "'") && cur.trim().length === 0) {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ',') {
      const parsed = stripYamlScalar(cur);
      if (parsed) items.push(parsed);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const last = stripYamlScalar(cur);
  if (last) items.push(last);
  return items;
}

/**
 * Strictly parse a YAML inline flow string sequence (`["a", 'b', c]`), rejecting unclosed brackets/quotes,
 * non-comment trailing tokens, or null/empty items.
 *
 * @param {string} rawValue
 * @returns {{ ok: boolean, items: string[] }}
 */
export function parseYamlFlowStringArray(rawValue) {
  const trimmed = String(rawValue || '').trim();
  if (!trimmed.startsWith('[')) return { ok: false, items: [] };
  let quote = null;
  let atItemStart = true;
  let closeIdx = -1;
  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < trimmed.length) {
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
    if ((ch === '"' || ch === "'") && atItemStart) {
      quote = ch;
      atItemStart = false;
      continue;
    }
    if (ch === ']') {
      closeIdx = i;
      break;
    }
    if (ch === ',') {
      atItemStart = true;
    } else if (!/\s/.test(ch)) {
      atItemStart = false;
    }
  }
  if (closeIdx === -1) return { ok: false, items: [] };
  const afterClose = trimmed.slice(closeIdx + 1).trim();
  if (afterClose && !afterClose.startsWith('#')) return { ok: false, items: [] };
  const inner = trimmed.slice(1, closeIdx).trim();
  if (!inner) return { ok: true, items: [] };

  /** @type {string[]} */
  const items = [];
  let cur = '';
  let inQ = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inQ) {
      if (inQ === '"' && ch === '\\' && i + 1 < inner.length) {
        cur += ch + inner[++i];
        continue;
      }
      if (inQ === "'" && ch === "'" && inner[i + 1] === "'") {
        cur += "''";
        i++;
        continue;
      }
      if (ch === inQ) inQ = null;
      cur += ch;
      continue;
    }
    if ((ch === '"' || ch === "'") && cur.trim().length === 0) {
      inQ = ch;
      cur += ch;
      continue;
    }
    if (ch === ',') {
      const scalar = stripYamlScalar(cur);
      if (scalar === null) return { ok: false, items: [] };
      items.push(scalar);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (inQ) return { ok: false, items: [] };
  if (cur.trim()) {
    const scalar = stripYamlScalar(cur);
    if (scalar === null) return { ok: false, items: [] };
    items.push(scalar);
  }
  return { ok: true, items };
}

/**
 * YAML folding between two non-empty lines: one line break becomes a space and each blank
 * line is one newline. Next to a more-indented line, every line break is kept.
 *
 * @param {string[]} parts
 * @returns {string}
 */
export function foldYamlLines(parts) {
  let out = '';
  let prev = null;
  let blanks = 0;
  for (const line of parts) {
    if (line === '') {
      blanks++;
      continue;
    }
    if (prev === null) out = line;
    else if (/^\s/.test(line) || /^\s/.test(prev)) out += '\n'.repeat(blanks + 1) + line;
    else out += blanks ? '\n'.repeat(blanks) + line : ` ${line}`;
    prev = line;
    blanks = 0;
  }
  return out.trim();
}

/**
 * Read the indented body of a YAML block scalar (`|` literal or `>` folded) whose header is on line `start`.
 *
 * @param {string[]} lines
 * @param {number} start
 * @param {number} keyIndent
 * @param {'|' | '>' | string} style
 * @returns {{ text: string, last: number }} `last` is the index of the final consumed line
 */
export function readYamlBlockScalar(lines, start, keyIndent, style) {
  /** @type {string[]} */
  const parts = [];
  let bodyIndent = null;
  let j = start + 1;
  for (; j < lines.length; j++) {
    const line = lines[j];
    if (!line.trim()) {
      parts.push('');
      continue;
    }
    const ind = line.length - line.trimStart().length;
    if (ind <= keyIndent) break;
    if (bodyIndent === null) bodyIndent = ind;
    parts.push(line.slice(Math.min(bodyIndent, ind)));
  }
  while (parts.length && parts[parts.length - 1] === '') parts.pop();
  return { text: style === '|' ? parts.join('\n') : foldYamlLines(parts), last: j - 1 };
}

/**
 * End index (exclusive) of the YAML indented block owned by the key at `idx`.
 *
 * @param {string[]} lines
 * @param {number} idx
 * @returns {number}
 */
export function findYamlBlockEnd(lines, idx) {
  const keyIndent = lines[idx].length - lines[idx].trimStart().length;
  let end = idx + 1;
  for (let i = idx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t || t.startsWith('#')) continue;
    if (lines[i].length - lines[i].trimStart().length <= keyIndent) break;
    end = i + 1;
  }
  return end;
}

/**
 * Find the span `[start, end)` of a top-level YAML key (including any indented block lines)
 * inside a flat array of YAML lines (such as frontmatter lines).
 *
 * @param {string[]} lines
 * @param {(lowerKey: string) => boolean} matchKey
 * @returns {{ start: number, end: number, rawKey: string, comment: string } | null}
 */
export function findTopLevelYamlKeySpan(lines, matchKey) {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || /^[ \t]/.test(line) || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const rawKey = line.slice(0, colon).trim();
    if (!matchKey(rawKey.toLowerCase())) continue;
    const afterColon = line.slice(colon + 1);
    const commentIdx = afterColon.search(/[ \t]#/);
    const comment = commentIdx === -1 ? '' : afterColon.slice(commentIdx);
    let end = i + 1;
    while (end < lines.length) {
      const next = lines[end];
      if (!next.trim() || /^[ \t]/.test(next)) end++;
      else break;
    }
    // Keep trailing blank lines between keys untouched.
    while (end > i + 1 && !lines[end - 1].trim()) end--;
    return { start: i, end, rawKey, comment };
  }
  return null;
}

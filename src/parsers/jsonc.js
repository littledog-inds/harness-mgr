// Single-source JSON-with-comments (JSONC) parser helpers (#300).
// Provides the offset-preserving comment/trailing-comma stripper, comment detector,
// tolerant value parser, and span-recording AST parser used for in-place edits.
// Keep this file dependency-free; every module that reads JSONC imports from here.

import path from 'node:path';

/**
 * Strip BOM, line comments, block comments, and trailing commas from JSONC
 * while respecting quoted strings and preserving line numbers/offsets.
 *
 * @param {string} text
 * @returns {{ ok: boolean, text: string, errorLine: number | null, errorMessage: string | null }}
 */
export function stripJsoncComments(text) {
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  let out = '';
  let i = 0;
  let inString = false;
  let escaped = false;
  let line = 1;

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (inString) {
      out += ch;
      if (ch === '\n') line++;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    // Line comment //
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') {
        out += ' ';
        i++;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      const startLine = line;
      out += '  ';
      i += 2;
      let closed = false;
      while (i < src.length) {
        if (src[i] === '*' && src[i + 1] === '/') {
          out += '  ';
          i += 2;
          closed = true;
          break;
        }
        if (src[i] === '\n') {
          line++;
          out += '\n';
        } else if (src[i] === '\r') {
          out += '\r';
        } else {
          out += ' ';
        }
        i++;
      }
      if (!closed) {
        return { ok: false, text: out, errorLine: startLine, errorMessage: 'Unterminated block comment' };
      }
      continue;
    }

    if (ch === '\n') line++;
    out += ch;
    i++;
  }

  // Strip trailing commas before } or ] outside strings, replacing with spaces so offsets/lines stay identical.
  // Only strip when the preceding significant character is not [, {, ,, or : so [,] and {,} stay invalid JSON.
  const chars = out.split('');
  inString = false;
  escaped = false;
  let lastSignificant = '';
  for (let j = 0; j < chars.length; j++) {
    const ch = chars[j];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        lastSignificant = '"';
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < chars.length && /\s/.test(chars[k])) k++;
      if (
        (chars[k] === '}' || chars[k] === ']') &&
        lastSignificant &&
        lastSignificant !== '[' &&
        lastSignificant !== '{' &&
        lastSignificant !== ',' &&
        lastSignificant !== ':'
      ) {
        chars[j] = ' ';
        continue;
      }
    }
    if (!/\s/.test(ch)) {
      lastSignificant = ch;
    }
  }

  return { ok: true, text: chars.join(''), errorLine: null, errorMessage: null };
}

/**
 * Return true when JSON/JSONC text contains a `//` line comment or `/* ... *\/` block comment
 * outside string literals.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function jsoncHasComments(text) {
  const src = String(text ?? '');
  let inStr = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
      return true;
    }
  }
  return false;
}

/**
 * Parse JSONC text into a plain value, or `null` when it is not valid JSONC.
 *
 * @param {string} text
 * @returns {any}
 */
export function parseJsoncSafe(text) {
  const stripped = stripJsoncComments(text);
  if (!stripped.ok) return null;
  try {
    return JSON.parse(stripped.text);
  } catch {
    // Invalid JSON after stripping comments/trailing commas; return null for caller fallback.
    return null;
  }
}

/**
 * Parse a JSON or JSONC file safely, choosing JSONC comment/trailing-comma stripping when
 * `filePath` ends with `.jsonc` or is `opencode.json` (or when `allowComments` is true).
 *
 * @param {string} text
 * @param {string | { filePath?: string, allowComments?: boolean }} [filePathOrOpts]
 * @returns {any}
 */
export function parseJsonOrJsoncSafe(text, filePathOrOpts = '') {
  const opts = typeof filePathOrOpts === 'string' ? { filePath: filePathOrOpts } : (filePathOrOpts || {});
  const filePath = String(opts.filePath || '');
  const isJsonc =
    opts.allowComments === true ||
    filePath.toLowerCase().endsWith('.jsonc') ||
    path.basename(filePath).toLowerCase() === 'opencode.json';
  const clean = String(text ?? '').replace(/^\uFEFF/, '');
  if (isJsonc) return parseJsoncSafe(clean);
  try {
    return JSON.parse(clean);
  } catch {
    // Malformed strict JSON; return null for caller handling.
    return null;
  }
}

/**
 * Minimal token-aware JSON/JSONC AST parser recording exact source spans `{ start, end }`.
 * Handles `//` and `/* *\/` comments and trailing commas WITHOUT ever mutating quoted strings!
 * Accepts exactly the documents that {@link parseJsoncSafe} accepts; throws on invalid input.
 *
 * @param {string} src
 * @returns {any} root node (`{ type, start, end, value | items | props }`)
 */
export function parseJsoncWithSpans(src) {
  const len = src.length;
  let i = len > 0 && src.charCodeAt(0) === 0xfeff ? 1 : 0;

  const skipWsAndComments = () => {
    while (i < len) {
      const ch = src[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i++;
        continue;
      }
      if (ch === '/' && src[i + 1] === '/') {
        i += 2;
        while (i < len && src[i] !== '\n' && src[i] !== '\r') i++;
        continue;
      }
      if (ch === '/' && src[i + 1] === '*') {
        i += 2;
        while (i < len && !(src[i] === '*' && src[i + 1] === '/')) i++;
        if (i >= len) throw new Error('Unterminated block comment');
        i += 2;
        continue;
      }
      break;
    }
  };

  const parseString = () => {
    const start = i;
    i++; // opening "
    while (i < len) {
      const ch = src[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        const end = i + 1;
        i = end;
        return { type: 'string', value: JSON.parse(src.slice(start, end)), start, end };
      }
      i++;
    }
    throw new Error('Unterminated string literal');
  };

  const parseValue = () => {
    skipWsAndComments();
    if (i >= len) throw new Error('Unexpected end of JSON/JSONC');
    const ch = src[i];
    if (ch === '{') return parseObject();
    if (ch === '[') return parseArray();
    if (ch === '"') return parseString();
    const start = i;
    if (src.startsWith('true', i)) {
      i += 4;
      return { type: 'boolean', value: true, start, end: i };
    }
    if (src.startsWith('false', i)) {
      i += 5;
      return { type: 'boolean', value: false, start, end: i };
    }
    if (src.startsWith('null', i)) {
      i += 4;
      return { type: 'null', value: null, start, end: i };
    }
    const numMatch = src.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (numMatch) {
      i += numMatch[0].length;
      return { type: 'number', value: Number(numMatch[0]), start, end: i };
    }
    throw new Error(`Unexpected token "${ch}" at offset ${i}`);
  };

  const parseArray = () => {
    const start = i;
    i++; // [
    const items = [];
    skipWsAndComments();
    while (i < len && src[i] !== ']') {
      items.push(parseValue());
      skipWsAndComments();
      if (src[i] === ',') {
        i++;
        skipWsAndComments();
      } else {
        break;
      }
    }
    if (src[i] !== ']') throw new Error(`Expected ']' at offset ${i}`);
    const end = i + 1;
    i = end;
    return { type: 'array', items, start, end };
  };

  const parseObject = () => {
    const start = i;
    i++; // {
    const props = [];
    skipWsAndComments();
    while (i < len && src[i] !== '}') {
      if (src[i] !== '"') throw new Error(`Expected string key at offset ${i}`);
      const keyNode = parseString();
      skipWsAndComments();
      if (src[i] !== ':') throw new Error(`Expected ':' at offset ${i}`);
      i++;
      const valNode = parseValue();
      props.push({ key: keyNode.value, keyNode, valNode });
      skipWsAndComments();
      if (src[i] === ',') {
        i++;
        skipWsAndComments();
      } else {
        break;
      }
    }
    if (src[i] !== '}') throw new Error(`Expected '}' at offset ${i}`);
    const end = i + 1;
    i = end;
    return { type: 'object', props, start, end };
  };

  const root = parseValue();
  skipWsAndComments();
  if (i < len) throw new Error(`Trailing token at offset ${i}`);
  return root;
}

/**
 * Convert a {@link parseJsoncWithSpans} node to the plain value `JSON.parse` would return
 * (a `__proto__` key becomes an own property, never the prototype).
 *
 * @param {any} node
 * @returns {any}
 */
export function jsoncAstToPlain(node) {
  if (!node) return undefined;
  if (node.type === 'array') return node.items.map(jsoncAstToPlain);
  if (node.type === 'object') {
    /** @type {Record<string, any>} */
    const o = {};
    for (const p of node.props) {
      Object.defineProperty(o, p.key, { value: jsoncAstToPlain(p.valNode), enumerable: true, writable: true, configurable: true });
    }
    return o;
  }
  return node.value;
}

/**
 * Parse JSONC and reject ambiguous objects with duplicate keys before an edit uses their values.
 *
 * @param {string} text
 * @returns {any}
 */
export function parseUniqueJsoncWithSpans(text) {
  const root = parseJsoncWithSpans(text);
  const visit = [root];
  while (visit.length) {
    const node = visit.pop();
    if (node.type === 'object') {
      const keys = new Set();
      for (const p of node.props) {
        if (keys.has(p.key)) throw new Error('Duplicate JSON key');
        keys.add(p.key);
        visit.push(p.valNode);
      }
    } else if (node.type === 'array') {
      for (const child of node.items) visit.push(child);
    }
  }
  return root;
}

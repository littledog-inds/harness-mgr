// Shared zero-dependency JS tokenizer for scripts/lint.mjs and its static checks.

/**
 * @typedef {{ type: 'string' | 'template' | 'punct' | 'regex' | 'ident' | 'number' | 'comment', value: string, line: number, body?: string, flags?: string, control?: boolean }} JsToken
 * @typedef {{ line: number, message: string }} JsTokenizeError
 */

const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

const REGEX_PREV_PUNCT = new Set([
  '(',
  '[',
  '{',
  '${',
  ',',
  ';',
  ':',
  '?',
  '!',
  '~',
  '=',
  '+',
  '-',
  '*',
  '%',
  '&',
  '|',
  '^',
  '<',
  '>',
  '=>',
  '/',
]);


function isIdentStart(ch) {
  return /[\p{ID_Start}$_]/u.test(ch);
}

function isIdentPart(ch) {
  return /[\p{ID_Continue}$\u200c\u200d]/u.test(ch);
}

/** UTF-16 width of the identifier code point at `src[i]` (0 when it is not one). */
function identWidth(src, i, test) {
  const cp = String.fromCodePoint(src.codePointAt(i));
  return test(cp) ? cp.length : 0;
}

function skipIdentParts(src, i, len) {
  let w;
  while (i < len && (w = identWidth(src, i, isIdentPart)) > 0) i += w;
  return i;
}

const SIMPLE_ESCAPES = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v' };

/**
 * @param {string | undefined} ch
 * @returns {boolean}
 */
function isLineBreak(ch) {
  return ch === '\n' || ch === '\u2028' || ch === '\u2029';
}

/**
 * Decode the string-literal escape that starts at the backslash `src[i]`. Handles `\xHH`,
 * `\uHHHH`, `\u{...}`, the single-character escapes, `\0`, and line continuations. A malformed
 * or legacy-octal escape falls back to the escaped character itself.
 *
 * @param {string} src
 * @param {number} i  index of the backslash (`src[i + 1]` exists)
 * @returns {{ value: string, next: number, lines: number }}
 */
function decodeEscape(src, i) {
  const c = src[i + 1];
  if (isLineBreak(c)) return { value: '', next: i + 2, lines: 1 };
  if (c === '\r') {
    const crlf = src[i + 2] === '\n';
    return { value: '', next: i + (crlf ? 3 : 2), lines: 1 };
  }
  if (Object.hasOwn(SIMPLE_ESCAPES, c)) return { value: SIMPLE_ESCAPES[c], next: i + 2, lines: 0 };
  if (c === '0' && !/[0-9]/.test(src[i + 2] ?? '')) return { value: '\0', next: i + 2, lines: 0 };
  if (c === 'x') {
    const hex = src.slice(i + 2, i + 4);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) return { value: String.fromCharCode(parseInt(hex, 16)), next: i + 4, lines: 0 };
  } else if (c === 'u') {
    if (src[i + 2] === '{') {
      const close = src.indexOf('}', i + 3);
      const hex = close < 0 ? '' : src.slice(i + 3, close);
      if (/^[0-9a-fA-F]+$/.test(hex)) {
        const cp = parseInt(hex, 16);
        if (cp <= 0x10ffff) {
          return { value: String.fromCodePoint(cp), next: close + 1, lines: 0 };
        }
      }
    } else {
      const hex = src.slice(i + 2, i + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) return { value: String.fromCharCode(parseInt(hex, 16)), next: i + 6, lines: 0 };
    }
  }
  return { value: c, next: i + 2, lines: 0 };
}

const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

function canStartRegex(prevToken) {
  if (!prevToken) return true;
  // `if (x) /re/.test(s)`: a slash after a control-statement condition starts a regex.
  if (prevToken.type === 'punct' && prevToken.value === ')') return prevToken.control === true;
  if (prevToken.type === 'ident') return REGEX_PREV_KEYWORDS.has(prevToken.value);
  if (prevToken.type === 'punct') return REGEX_PREV_PUNCT.has(prevToken.value);
  return false;
}

/**
 * Lightweight JS tokenizer that strips regexes and template literal text so static/dynamic
 * ESM import/export specifiers and catch bodies can be read accurately, while reporting
 * unterminated comments, string literals, and template literals.
 *
 * @param {string} src
 * @param {{ keepComments?: boolean, onTemplateText?: (text: string, line: number) => void }} [options]
 * Regex tokens retain their body and flags.
 * @returns {{ tokens: JsToken[], errors: JsTokenizeError[] }}
 */
export function tokenizeJsWithDiagnostics(src, { keepComments = false, onTemplateText } = {}) {
  /** @type {JsToken[]} */
  const tokens = [];
  /** @type {JsTokenizeError[]} */
  const errors = [];
  /** @type {JsToken | null} */
  let lastCode = null;
  /** @type {JsToken | null} */
  let prevCode = null;
  // One entry per open `(`: true when it opens an if/while/for/with condition.
  /** @type {boolean[]} */
  const parenStack = [];
  /** @param {JsToken} tok */
  const push = (tok) => {
    tokens.push(tok);
    if (tok.type !== 'comment') {
      prevCode = lastCode;
      lastCode = tok;
    }
  };
  const len = src.length;
  let i = 0;
  let line = 1;
  // Stack of brace depths for active template literal `${ ... }` interpolations
  /** @type {number[]} */
  const templateBraceDepths = [];

  // Skip leading shebang
  if (src.startsWith('#!')) {
    while (i < len && !isLineBreak(src[i])) i++;
  }

  /** @param {number} startLine */
  function scanTemplateChunk(startLine, first = false) {
    let chunkLine = startLine;
    let text = '';
    while (i < len) {
      const ch = src[i];
      if (ch === '\\') {
        if (i + 1 >= len) {
          errors.push({ line: startLine, message: 'Unterminated template literal' });
          i++;
          return chunkLine;
        }
        if (onTemplateText) {
          const esc = decodeEscape(src, i);
          text += esc.value;
          chunkLine += esc.lines;
          i = esc.next;
          continue;
        }
        if (src[i + 1] === '\r' && src[i + 2] === '\n') {
          chunkLine++;
          i += 3;
          continue;
        }
        if (isLineBreak(src[i + 1]) || src[i + 1] === '\r') chunkLine++;
        i += 2;
        continue;
      }
      if (ch === '`' || (ch === '$' && src[i + 1] === '{')) onTemplateText?.(text, startLine);
      else if (onTemplateText) text += ch;
      if (ch === '`') {
        i++;
        push({ type: 'template', value: '`', line: chunkLine, ...(first && onTemplateText ? { body: text } : {}) });
        return chunkLine;
      }
      if (ch === '$' && src[i + 1] === '{') {
        i += 2;
        push({ type: 'punct', value: '${', line: chunkLine });
        templateBraceDepths.push(0);
        return chunkLine;
      }
      if (isLineBreak(ch)) chunkLine++;
      i++;
    }
    errors.push({ line: startLine, message: 'Unterminated template literal' });
    return chunkLine;
  }

  while (i < len) {
    const ch = src[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    if (isLineBreak(ch)) {
      line++;
      i++;
      continue;
    }

    // Comments
    if (ch === '/' && src[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < len && !isLineBreak(src[i])) i++;
      if (keepComments) push({ type: 'comment', value: src.slice(start, i), line });
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (isLineBreak(src[i])) line++;
        i++;
      }
      if (i >= len) {
        errors.push({ line: startLine, message: 'Unterminated block comment' });
      } else {
        i += 2;
      }
      if (keepComments) push({ type: 'comment', value: src.slice(start, Math.min(i, len)), line: startLine });
      continue;
    }

    // String literals
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const startLine = line;
      i++;
      let value = '';
      let closed = false;
      while (i < len) {
        if (src[i] === quote) {
          closed = true;
          i++;
          break;
        }
        if (src[i] === '\n' || src[i] === '\r') {
          break;
        }
        if (src[i] === '\\') {
          if (i + 1 < len) {
            const esc = decodeEscape(src, i);
            line += esc.lines;
            value += esc.value;
            i = esc.next;
            continue;
          }
          value += src[i];
          i++;
          break;
        }
        if (isLineBreak(src[i])) line++;
        value += src[i];
        i++;
      }
      if (!closed) {
        errors.push({ line: startLine, message: 'Unterminated string literal' });
      }
      push({ type: 'string', value, line: startLine });
      continue;
    }

    // Template literals
    if (ch === '`') {
      const startLine = line;
      i++;
      line = scanTemplateChunk(startLine, true);
      continue;
    }

    // Track braces inside template interpolations
    if (ch === '{' && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1]++;
      push({ type: 'punct', value: '{', line });
      i++;
      continue;
    }
    if (ch === '}' && templateBraceDepths.length > 0) {
      if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
        templateBraceDepths.pop();
        push({ type: 'punct', value: '}', line });
        i++;
        line = scanTemplateChunk(line);
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1]--;
      push({ type: 'punct', value: '}', line });
      i++;
      continue;
    }

    // Regex literal vs division operator
    if (ch === '/') {
      if (canStartRegex(lastCode)) {
        const startLine = line;
        const regexStart = i;
        i++;
        let inClass = false;
        while (i < len) {
          const rc = src[i];
          if (rc === '\\') {
            i += 2;
            continue;
          }
          if (rc === '[') {
            inClass = true;
            i++;
            continue;
          }
          if (rc === ']') {
            inClass = false;
            i++;
            continue;
          }
          if (rc === '/' && !inClass) {
            i++;
            i = skipIdentParts(src, i, len);
            break;
          }
          if (isLineBreak(rc)) {
            line++;
            i++;
            break;
          }
          i++;
        }
        const raw = src.slice(regexStart, i);
        const closeAt = raw.lastIndexOf('/');
        push({
          type: 'regex',
          value: '//',
          line: startLine,
          body: closeAt > 0 ? raw.slice(1, closeAt) : raw.slice(1),
          flags: closeAt > 0 ? raw.slice(closeAt + 1) : '',
        });
        continue;
      }
      push({ type: 'punct', value: '/', line });
      i++;
      continue;
    }

    // Identifiers / keywords
    const startWidth = identWidth(src, i, isIdentStart);
    if (startWidth > 0) {
      const start = i;
      i += startWidth;
      i = skipIdentParts(src, i, len);
      push({ type: 'ident', value: src.slice(start, i), line });
      continue;
    }

    // Numbers
    if (ch >= '0' && ch <= '9') {
      const start = i;
      i++;
      while (i < len && /[0-9A-Za-z_$]/.test(src[i])) i++;
      if (src[i] === '.' && /^[0-9_]+$/.test(src.slice(start, i))) {
        i++;
        while (i < len && /[0-9A-Za-z_$]/.test(src[i])) i++;
      }
      push({ type: 'number', value: src.slice(start, i), line });
      continue;
    }

    // Multi-char punctuators relevant to regex heuristic
    const two = src.slice(i, i + 2);
    if (two === '=>' || two === '++' || two === '--') {
      push({ type: 'punct', value: two, line });
      i += 2;
      continue;
    }

    if (ch === '(') {
      // `obj.if(x)` / `obj?.for(x)` are method calls, not control statements.
      const isMember = prevCode?.type === 'punct' && prevCode.value === '.';
      parenStack.push(!isMember && lastCode?.type === 'ident' && CONTROL_KEYWORDS.has(lastCode.value));
    }
    /** @type {JsToken} */
    const tok = { type: 'punct', value: ch, line };
    if (ch === ')' && parenStack.pop()) tok.control = true;
    push(tok);
    i++;
  }

  if (templateBraceDepths.length > 0) {
    errors.push({ line, message: 'Unterminated template interpolation' });
  }

  return { tokens, errors };
}

/**
 * Lightweight JS tokenizer that strips regexes and template literal text so static/dynamic
 * ESM import/export specifiers and catch bodies can be read accurately. Comments are dropped
 * unless `keepComments` is set; comment tokens never affect the regex-vs-division heuristic.
 *
 * @param {string} src
 * @param {{ keepComments?: boolean, onTemplateText?: (text: string, line: number) => void }} [options]
 * @returns {JsToken[]}
 */
export function tokenizeJs(src, options) {
  return tokenizeJsWithDiagnostics(src, options).tokens;
}

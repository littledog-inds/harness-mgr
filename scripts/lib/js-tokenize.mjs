// Shared zero-dependency JS tokenizer for scripts/lint.mjs and its static checks.

/**
 * @typedef {{ type: 'string' | 'template' | 'punct' | 'regex' | 'ident' | 'number', value: string, line: number, body?: string, flags?: string }} JsToken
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
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$'
  );
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function canStartRegex(prevToken) {
  if (!prevToken) return true;
  if (prevToken.type === 'ident') return REGEX_PREV_KEYWORDS.has(prevToken.value);
  if (prevToken.type === 'punct') return REGEX_PREV_PUNCT.has(prevToken.value);
  return false;
}

/**
 * Lightweight JS tokenizer that strips comments and template literal text.
 * Regex tokens keep `body` and `flags`; string tokens keep the unescaped `value`.
 *
 * @param {string} src
 * @returns {JsToken[]}
 */
export function tokenizeJs(src) {
  const tokens = [];
  const len = src.length;
  let i = 0;
  let line = 1;
  // Stack of brace depths for active template literal `${ ... }` interpolations
  const templateBraceDepths = [];

  // Skip leading shebang
  if (src.startsWith('#!')) {
    while (i < len && src[i] !== '\n') i++;
  }

  function scanTemplateChunk(startLine) {
    let chunkLine = startLine;
    while (i < len) {
      const ch = src[i];
      if (ch === '\\') {
        if (src[i + 1] === '\n') chunkLine++;
        i += 2;
        continue;
      }
      if (ch === '`') {
        i++;
        tokens.push({ type: 'template', value: '`', line: chunkLine });
        return chunkLine;
      }
      if (ch === '$' && src[i + 1] === '{') {
        i += 2;
        tokens.push({ type: 'punct', value: '${', line: chunkLine });
        templateBraceDepths.push(0);
        return chunkLine;
      }
      if (ch === '\n') chunkLine++;
      i++;
    }
    return chunkLine;
  }

  while (i < len) {
    const ch = src[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }

    // Comments
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }

    // String literals
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const startLine = line;
      i++;
      let value = '';
      while (i < len && src[i] !== quote) {
        if (src[i] === '\\') {
          if (i + 1 < len) {
            const next = src[i + 1];
            if (next === '\n') line++;
            else value += next;
            i += 2;
            continue;
          }
        }
        if (src[i] === '\n') line++;
        value += src[i];
        i++;
      }
      if (i < len && src[i] === quote) i++;
      tokens.push({ type: 'string', value, line: startLine });
      continue;
    }

    // Template literals
    if (ch === '`') {
      const startLine = line;
      i++;
      line = scanTemplateChunk(startLine);
      continue;
    }

    // Track braces inside template interpolations
    if (ch === '{' && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1]++;
      tokens.push({ type: 'punct', value: '{', line });
      i++;
      continue;
    }
    if (ch === '}' && templateBraceDepths.length > 0) {
      if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
        templateBraceDepths.pop();
        tokens.push({ type: 'punct', value: '}', line });
        i++;
        line = scanTemplateChunk(line);
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1]--;
      tokens.push({ type: 'punct', value: '}', line });
      i++;
      continue;
    }

    // Regex literal vs division operator
    if (ch === '/') {
      const prev = tokens[tokens.length - 1];
      if (canStartRegex(prev)) {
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
            while (i < len && isIdentPart(src[i])) i++;
            break;
          }
          if (rc === '\n') {
            line++;
            i++;
            break;
          }
          i++;
        }
        const raw = src.slice(regexStart, i);
        const closeAt = raw.lastIndexOf('/');
        tokens.push({
          type: 'regex',
          value: '//',
          line: startLine,
          body: closeAt > 0 ? raw.slice(1, closeAt) : raw.slice(1),
          flags: closeAt > 0 ? raw.slice(closeAt + 1) : '',
        });
        continue;
      }
      tokens.push({ type: 'punct', value: '/', line });
      i++;
      continue;
    }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(src[i])) i++;
      tokens.push({ type: 'ident', value: src.slice(start, i), line });
      continue;
    }

    // Numbers
    if (ch >= '0' && ch <= '9') {
      const start = i;
      i++;
      while (i < len && (isIdentPart(src[i]) || src[i] === '.')) i++;
      tokens.push({ type: 'number', value: src.slice(start, i), line });
      continue;
    }

    // Multi-char punctuators relevant to regex heuristic
    const two = src.slice(i, i + 2);
    if (two === '=>' || two === '++' || two === '--') {
      tokens.push({ type: 'punct', value: two, line });
      i += 2;
      continue;
    }

    tokens.push({ type: 'punct', value: ch, line });
    i++;
  }

  return tokens;
}

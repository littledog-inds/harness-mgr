// Structural parsing and masking for shell startup profiles (POSIX sh/bash/zsh, fish, PowerShell).
// Pure string functions: no filesystem access, no shell execution, no regex over unbounded nesting.
// Secret values are masked from the *assignment structure*, not from the value text, so a rotated or
// unusual token format cannot slip through. A generic redaction pass still runs afterwards.

import { redactSecretsText } from '../redaction.js';

export const REDACTED = '[REDACTED]';
const MAX_ENTRIES = 200;

const AI_ENV_RE =
  /^(?:OPENAI|ANTHROPIC|CLAUDE|CODEX|GEMINI|GOOGLE_GENAI|GOOGLE_API|VERTEX|AZURE_OPENAI|AWS_BEDROCK|MISTRAL|GROQ|COHERE|XAI|GROK|OPENROUTER|DEEPSEEK|PERPLEXITY|TOGETHER|FIREWORKS|REPLICATE|HF|HUGGINGFACE|HUGGING_FACE|OLLAMA|COPILOT|GH_COPILOT|CURSOR|WINDSURF|CLINE|OPENCODE|HERMES|AGY|ANTIGRAVITY|LITELLM|LANGCHAIN|LANGSMITH)(?:_|$)/i;
const SENSITIVE_ENV_RE =
  /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|AUTH|COOKIE|BEARER|PRIVATE|SESSION|SIGNATURE|CERT)|(?:^|_)PAT(?:_|$)/i;

/** @param {string} name */
export function isAiEnvName(name) {
  return AI_ENV_RE.test(String(name || ''));
}

/** AI variables and anything that looks like a credential: the value is always masked. */
export function isSensitiveEnvName(name) {
  const n = String(name || '');
  return isAiEnvName(n) || SENSITIVE_ENV_RE.test(n);
}

const isSpace = (ch) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

/**
 * Index after a balanced group that starts at `i` (`text[i]` is the opener). Unterminated groups run
 * to the end of the text so a multi-line secret fails closed.
 */
function skipBalanced(text, i, open, close, depthLimit = 32) {
  const n = text.length;
  let depth = 0;
  let j = i;
  while (j < n) {
    const ch = text[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      j = skipQuoted(text, j);
      continue;
    }
    if (ch === open) {
      depth++;
      if (depth > depthLimit) return n;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return n;
}

/** Index after the quoted string that starts at `i`. Unterminated quotes run to the end. */
function skipQuoted(text, i) {
  const quote = text[i];
  const n = text.length;
  let j = i + 1;
  while (j < n) {
    const ch = text[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === quote) return j + 1;
    j++;
  }
  return n;
}

/** Index after one POSIX/fish shell word that starts at `i`. */
function scanWord(text, i) {
  const n = text.length;
  let j = i;
  while (j < n) {
    const ch = text[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      j = skipQuoted(text, j);
      continue;
    }
    if (ch === '`') {
      j = skipQuoted(text, j);
      continue;
    }
    if (ch === '(' || (ch === '$' && text[j + 1] === '(')) {
      j = skipBalanced(text, ch === '(' ? j : j + 1, '(', ')');
      continue;
    }
    if (ch === '$' && text[j + 1] === '{') {
      j = skipBalanced(text, j + 1, '{', '}');
      continue;
    }
    if (isSpace(ch) || ch === ';' || ch === '|' || ch === '&' || ch === ')') break;
    j++;
  }
  return Math.min(j, n);
}

/** Step past a PowerShell backtick escape, consuming `\r\n` as a single line continuation. */
function psBacktickStep(text, j) {
  return text[j + 1] === '\r' && text[j + 2] === '\n' ? 3 : 2;
}

const isPsDash = (ch) => ch === '-' || ch === '\u2013' || ch === '\u2014' || ch === '\u2015';
const isPsSingleQuote = (ch) => ch === "'" || ch === '\u2018' || ch === '\u2019' || ch === '\u201a' || ch === '\u201b';
const isPsDoubleQuote = (ch) => ch === '"' || ch === '\u201c' || ch === '\u201d' || ch === '\u201e';

function scanPsQuoted(text, i, limit = text.length) {
  let j = i;
  if (isPsSingleQuote(text[j])) {
    j++;
    while (j < limit) {
      if (isPsSingleQuote(text[j])) {
        if (isPsSingleQuote(text[j + 1])) { j += 2; continue; }
        return { end: j + 1, closed: true };
      }
      j++;
    }
    return { end: limit, closed: false };
  }
  if (isPsDoubleQuote(text[j])) {
    j++;
    while (j < limit) {
      if (text[j] === '`') { j += psBacktickStep(text, j); continue; }
      if (isPsDoubleQuote(text[j])) {
        if (isPsDoubleQuote(text[j + 1])) { j += 2; continue; }
        return { end: j + 1, closed: true };
      }
      j++;
    }
    return { end: limit, closed: false };
  }
  return { end: i, closed: true };
}

function skipPsBalanced(text, i, open, close, limit = text.length, depthLimit = 32) {
  let depth = 0;
  let j = i;
  while (j < limit) {
    const ch = text[j];
    if (ch === '`') {
      j += psBacktickStep(text, j);
      continue;
    }
    if (isPsSingleQuote(ch) || isPsDoubleQuote(ch)) {
      const q = scanPsQuoted(text, j, limit);
      if (!q.closed) return limit + 1;
      j = q.end;
      continue;
    }
    if (ch === open) {
      depth++;
      if (depth > depthLimit) return limit + 1;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return limit + 1;
}

/** Index after a PowerShell value that starts at `i`: runs to an unquoted `;`, `&&`, `||`, or unescaped newline (and optionally `|` for cmdlets). */
function scanPsValue(text, i, stopAtPipe = false) {
  const n = text.length;
  let j = i;
  while (j < n) {
    const ch = text[j];
    if (ch === '`') {
      j += psBacktickStep(text, j);
      continue;
    }
    if ((ch === '@' && (text[j + 1] === '"' || text[j + 1] === "'")) && (text[j + 2] === '\n' || text[j + 2] === '\r')) {
      const closer = `\n${text[j + 1]}@`;
      const end = text.indexOf(closer, j + 2);
      if (end === -1) return n;
      j = end + closer.length;
      continue;
    }
    if (isPsSingleQuote(ch) || isPsDoubleQuote(ch)) {
      j = scanPsQuoted(text, j, n).end;
      continue;
    }
    if (ch === '<' && text[j + 1] === '#') {
      const closeIdx = text.indexOf('#>', j + 2);
      if (closeIdx === -1) return n;
      j = closeIdx + 2;
      continue;
    }
    if (ch === '(' || (ch === '$' && text[j + 1] === '(')) {
      j = Math.min(n, skipPsBalanced(text, ch === '(' ? j : j + 1, '(', ')', n));
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';' || (ch === '&' && text[j + 1] === '&') || (ch === '|' && (stopAtPipe || text[j + 1] === '|'))) break;
    j++;
  }
  return Math.min(j, n);
}

function lineStartOf(text, idx) {
  const nl = text.lastIndexOf('\n', idx - 1);
  return nl === -1 ? 0 : nl + 1;
}

/** True when the match sits on a `#` comment line. */
function isCommentLine(text, idx) {
  const start = lineStartOf(text, idx);
  return text.slice(start, idx).trimStart().startsWith('#');
}

/** Index after one PowerShell argument token starting at `i` (quoted string, here-string, group, or bare word). */
function scanPsArgToken(text, i, limit = text.length) {
  let j = i;
  while (j < limit) {
    const ch = text[j];
    if (ch === '`') {
      if (text[j + 1] === '\n' || text[j + 1] === '\r') break;
      j += 2;
      continue;
    }
    if (ch === '@' && (text[j + 1] === '"' || text[j + 1] === "'") && (text[j + 2] === '\n' || text[j + 2] === '\r')) {
      const closer = `\n${text[j + 1]}@`;
      const end = text.indexOf(closer, j + 2);
      if (end === -1) return limit;
      j = Math.min(limit, end + closer.length);
      continue;
    }
    if (isPsSingleQuote(ch) || isPsDoubleQuote(ch)) {
      j = scanPsQuoted(text, j, limit).end;
      continue;
    }
    if (ch === '<' && text[j + 1] === '#') break;
    if (ch === '(' || (ch === '$' && text[j + 1] === '(')) {
      j = Math.min(limit, skipPsBalanced(text, ch === '(' ? j : j + 1, '(', ')', limit));
      continue;
    }
    if (isSpace(ch) || ch === ';' || ch === '|' || (ch === '&' && text[j + 1] === '&')) break;
    j++;
  }
  return Math.min(j, limit);
}

const PS_ITEM_CMDLET_RE = /(?<![A-Za-z0-9_.$\\/-])(?:[A-Za-z][A-Za-z0-9_.-]*\\(?:Set-Item|New-Item|Set-Content)|Set-Item|New-Item|Set-Content|si|ni|sc)(?=[ \t`]|<#)/gi;
const PS_ENV_NAMED_PATH_RE = /^(?:(?:Microsoft\.PowerShell\.Core\\)?Environment::|Env:)\\?([A-Za-z_][A-Za-z0-9_]*)$/i;
const PS_ENV_DRIVE_ROOT_RE = /^(?:(?:Microsoft\.PowerShell\.Core\\)?Environment::|Env:)\\?$/i;
const PS_PARAM_NAME_RE = /^[-\u2013\u2014\u2015]([A-Za-z][A-Za-z0-9]*)(?::(.*))?$/s;
const PS_SWITCH_PARAMS = new Set(['force', 'passthru', 'whatif', 'confirm', 'nonewline', 'verbose', 'debug', 'usetransaction']);
const PS_COMMON_VALUE_PARAMS = new Set([
  'erroraction', 'ea', 'warningaction', 'wa', 'informationaction', 'ia', 'progressaction',
  'outvariable', 'ov', 'errorvariable', 'ev', 'warningvariable', 'wv', 'informationvariable', 'iv',
  'pipelinevariable', 'pv', 'outbuffer', 'ob', 'encoding', 'itemtype', 'stream', 'credential',
]);

function tokenizePsStmtArgs(src, start, end) {
  const tokens = [];
  let j = start;
  while (j < end) {
    while (j < end) {
      const ch = src[j];
      if (ch === ' ' || ch === '\t') {
        j++;
        continue;
      }
      if (ch === '`' && (src[j + 1] === '\n' || src[j + 1] === '\r')) {
        j += psBacktickStep(src, j);
        continue;
      }
      if (ch === '<' && src[j + 1] === '#') {
        const closeIdx = src.indexOf('#>', j + 2);
        if (closeIdx === -1 || closeIdx + 2 > end) { j = end; break; }
        j = closeIdx + 2;
        continue;
      }
      break;
    }
    if (
      j >= end ||
      src[j] === '#' ||
      src[j] === '|' ||
      src[j] === ';' ||
      src[j] === '\n' ||
      src[j] === '\r' ||
      (src[j] === '&' && src[j + 1] === '&')
    ) {
      break;
    }
    const tokEnd = scanPsArgToken(src, j, end);
    if (tokEnd <= j) break;
    tokens.push({ start: j, end: tokEnd, raw: src.slice(j, tokEnd) });
    j = tokEnd;
  }
  return tokens;
}

function classifyPsItemParam(paramLower) {
  if (paramLower === 'lp' || paramLower === 'l' || (paramLower.length >= 2 && 'literalpath'.startsWith(paramLower))) return 'path';
  if (paramLower.length >= 3 && 'pspath'.startsWith(paramLower)) return 'path';
  if (paramLower.length >= 3 && 'path'.startsWith(paramLower)) return 'path';
  if (paramLower.length >= 2 && 'name'.startsWith(paramLower)) return 'name';
  if (paramLower.length >= 2 && 'value'.startsWith(paramLower)) return 'value';
  if (PS_SWITCH_PARAMS.has(paramLower)) return 'switch';
  return 'other';
}

/** Index of the first unquoted `#` on the line `[lineStart, lineEnd)`, or `lineEnd` if none. */
function psLineCodeEnd(src, lineStart, lineEnd) {
  let j = lineStart;
  while (j < lineEnd) {
    const ch = src[j];
    if (ch === '`') { j += psBacktickStep(src, j); continue; }
    if (ch === "'") {
      j++;
      while (j < lineEnd) {
        if (src[j] === "'") { if (src[j + 1] === "'") { j += 2; continue; } break; }
        j++;
      }
      j++;
      continue;
    }
    if (ch === '"') {
      j++;
      while (j < lineEnd) {
        if (src[j] === '`') { j += psBacktickStep(src, j); continue; }
        if (src[j] === '"') { if (src[j + 1] === '"') { j += 2; continue; } break; }
        j++;
      }
      j++;
      continue;
    }
    if (ch === '#') return j;
    j++;
  }
  return lineEnd;
}

/**
 * When a sensitive PowerShell cmdlet (`Set-Content Env:TOKEN`) receives its value from the pipeline
 * (`'secret' | Set-Content Env:TOKEN`), locate the upstream pipeline expression span to mask it.
 */
function findPrecedingPsPipeValueSpan(src, head) {
  // Walk backward from `head` skipping whitespace, `<# ... #>` block comments, and `# ...` line comments.
  let p = head - 1;
  while (p >= 0) {
    while (p >= 0 && (src[p] === ' ' || src[p] === '\t')) p--;
    if (p >= 1 && src[p] === '>' && src[p - 1] === '#') {
      const openIdx = src.lastIndexOf('<#', p - 2);
      if (openIdx === -1) break;
      p = openIdx - 1;
      continue;
    }
    if (p >= 0 && (src[p] === '\n' || src[p] === '\r')) {
      while (p >= 0 && (src[p] === '\n' || src[p] === '\r')) p--;
      if (p < 0) break;
      const ls = lineStartOf(src, p);
      const codeEnd = psLineCodeEnd(src, ls, p + 1);
      p = codeEnd - 1;
      continue;
    }
    break;
  }
  if (p < 0 || src[p] !== '|' || (p > 0 && src[p - 1] === '|')) return null;
  const pipeIdx = p;

  // Locate the start of the upstream expression, stepping back over here-strings (`@'...'@` / `@"..."@`),
  // multiline quoted strings / parenthesized expressions, backtick continuations, and multiline pipes.
  let tailEnd = pipeIdx;
  while (tailEnd > 0 && (src[tailEnd - 1] === ' ' || src[tailEnd - 1] === '\t')) tailEnd--;
  let scanStart = lineStartOf(src, pipeIdx);

  // Case 0: PowerShell 7 leading-pipe continuation (`'secret'\n  | Set-Content Env:MY_TOKEN`).
  if (src.slice(scanStart, pipeIdx).trim() === '' && scanStart > 0) {
    let prevLineEnd = scanStart - 1;
    while (prevLineEnd >= 0) {
      while (prevLineEnd >= 0 && (src[prevLineEnd] === '\n' || src[prevLineEnd] === '\r')) prevLineEnd--;
      if (prevLineEnd < 0) break;
      const ls = lineStartOf(src, prevLineEnd);
      const codeEnd = psLineCodeEnd(src, ls, prevLineEnd + 1);
      if (src.slice(ls, codeEnd).trim().length > 0) {
        scanStart = ls;
        tailEnd = codeEnd;
        while (tailEnd > ls && (src[tailEnd - 1] === ' ' || src[tailEnd - 1] === '\t')) tailEnd--;
        break;
      }
      prevLineEnd = ls - 1;
    }
  }

  // Case 1: piped PowerShell here-string ending with `'@` or `"@` at start of line.
  if (tailEnd >= 2 && src[tailEnd - 1] === '@' && (src[tailEnd - 2] === "'" || src[tailEnd - 2] === '"') && lineStartOf(src, tailEnd - 2) === tailEnd - 2) {
    const opener = `@${src[tailEnd - 2]}`;
    let searchEnd = tailEnd - 2;
    let foundOpener = -1;
    while (searchEnd >= 2) {
      const idx = src.lastIndexOf(opener, searchEnd - 2);
      if (idx === -1) break;
      const after = src[idx + 2];
      if (after === '\n' || after === '\r' || after === ' ' || after === '\t') {
        foundOpener = idx;
        break;
      }
      searchEnd = idx;
    }
    scanStart = foundOpener >= 0 ? lineStartOf(src, foundOpener) : 0;
  }

  const scanForwardBalanced = (from) => {
    let segStart = from;
    let j = from;
    let unclosed = false;
    while (j < pipeIdx) {
      const ch = src[j];
      if (ch === '`') {
        j += psBacktickStep(src, j);
        continue;
      }
      if (ch === '@' && (src[j + 1] === '"' || src[j + 1] === "'") && (src[j + 2] === '\n' || src[j + 2] === '\r')) {
        const closer = `\n${src[j + 1]}@`;
        const end = src.indexOf(closer, j + 2);
        if (end === -1 || end + closer.length > pipeIdx) { unclosed = true; break; }
        j = end + closer.length;
        continue;
      }
      if (isPsSingleQuote(ch) || isPsDoubleQuote(ch)) {
        const q = scanPsQuoted(src, j, pipeIdx);
        if (!q.closed) { unclosed = true; break; }
        j = q.end;
        continue;
      }
      if (ch === '(' || (ch === '$' && src[j + 1] === '(')) {
        const closeEnd = skipPsBalanced(src, ch === '(' ? j : j + 1, '(', ')', pipeIdx);
        if (closeEnd > pipeIdx) { unclosed = true; break; }
        j = closeEnd;
        continue;
      }
      if (ch === ')') {
        unclosed = true;
        break;
      }
      if (ch === '{') {
        // Complete script block before `pipeIdx` (e.g. `ForEach-Object { $_.Trim() } | Set-Content`): skip it without resetting `segStart`.
        const closeBrace = skipPsBalanced(src, j, '{', '}', pipeIdx);
        if (closeBrace <= pipeIdx) {
          j = closeBrace;
          continue;
        }
        segStart = j + 1;
        j++;
        continue;
      }
      if (ch === ';') {
        segStart = j + 1;
        j++;
        continue;
      }
      if ((ch === '&' && src[j + 1] === '&') || (ch === '|' && src[j + 1] === '|')) {
        segStart = j + 2;
        j += 2;
        continue;
      }
      j++;
    }
    return { segStart, unclosed };
  };

  let backLines = 0;
  while (scanStart > 0 && backLines < 64) {
    backLines++;
    let prevEnd = scanStart - 1;
    if (prevEnd >= 0 && src[prevEnd] === '\n') prevEnd--;
    if (prevEnd >= 0 && src[prevEnd] === '\r') prevEnd--;
    while (prevEnd >= 0 && (src[prevEnd] === ' ' || src[prevEnd] === '\t')) prevEnd--;
    if (prevEnd >= 0 && (src[prevEnd] === '`' || (src[prevEnd] === '|' && (prevEnd === 0 || src[prevEnd - 1] !== '|')))) {
      scanStart = lineStartOf(src, prevEnd);
      continue;
    }
    if (scanForwardBalanced(scanStart).unclosed) {
      scanStart = lineStartOf(src, Math.max(0, scanStart - 1));
      continue;
    }
    break;
  }

  const { segStart } = scanForwardBalanced(scanStart);
  let s = segStart;
  let e = pipeIdx;
  while (s < e && isSpace(src[s])) s++;
  while (e > s && isSpace(src[e - 1])) e--;
  return e > s ? { start: s, end: e } : null;
}

function splitUnquotedCommas(raw) {
  const parts = [];
  let start = 0;
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (quote === '"' && ch === '`') { i++; continue; }
      if (ch === quote) {
        if (raw[i + 1] === quote) { i++; continue; }
        quote = '';
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ',') {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts.map((s) => stripQuotes(s)).filter(Boolean);
}

function parsePsItemCmdletEnvAssignments(src, head, argsStart, stmtEnd) {
  const tokens = tokenizePsStmtArgs(src, argsStart, stmtEnd);
  if (tokens.length === 0) return [];
  /** @type {string[]} */
  const pathVals = [];
  /** @type {string[]} */
  const nameVals = [];
  /** @type {{ start: number, end: number } | null} */
  let explicitValue = null;
  /** @type {{ start: number, end: number } | null} */
  let positionalValue = null;
  /** @type {Array<{ start: number, end: number }>} */
  const fallbackValueSpans = [];

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    const pm = PS_PARAM_NAME_RE.exec(tok.raw);
    if (pm) {
      const paramLower = pm[1].toLowerCase();
      const paramKind = classifyPsItemParam(paramLower);
      const hasColon = tok.raw.includes(':');
      const colonIdx = hasColon ? tok.raw.indexOf(':') : -1;
      const inlineVal = hasColon ? tok.raw.slice(colonIdx + 1) : '';

      const takeArg = () => {
        if (hasColon && inlineVal.length > 0) {
          return { start: tok.start + colonIdx + 1, end: tok.end, raw: inlineVal };
        }
        if (idx + 1 < tokens.length) {
          idx++;
          return tokens[idx];
        }
        return null;
      };

      const extendCommaList = (span, lastRaw) => {
        let curEnd = span.end;
        let curRaw = lastRaw;
        while (idx + 1 < tokens.length) {
          const nextTok = tokens[idx + 1];
          if (curRaw.endsWith(',')) {
            idx++;
            curEnd = nextTok.end;
            curRaw = nextTok.raw;
            continue;
          }
          if (nextTok.raw === ',') {
            idx++;
            curEnd = nextTok.end;
            curRaw = nextTok.raw;
            if (idx + 1 < tokens.length) {
              idx++;
              curEnd = tokens[idx].end;
              curRaw = tokens[idx].raw;
            }
            continue;
          }
          if (nextTok.raw.startsWith(',')) {
            idx++;
            curEnd = nextTok.end;
            curRaw = nextTok.raw;
            continue;
          }
          break;
        }
        return { start: span.start, end: curEnd };
      };

      if (paramKind === 'path') {
        const arg = takeArg();
        if (arg) {
          const fullSpan = extendCommaList({ start: arg.start, end: arg.end }, arg.raw);
          pathVals.push(...splitUnquotedCommas(src.slice(fullSpan.start, fullSpan.end)));
        }
      } else if (paramKind === 'name') {
        const arg = takeArg();
        if (arg) {
          const fullSpan = extendCommaList({ start: arg.start, end: arg.end }, arg.raw);
          nameVals.push(...splitUnquotedCommas(src.slice(fullSpan.start, fullSpan.end)));
        }
      } else if (paramKind === 'value') {
        const arg = takeArg();
        if (arg && arg.end > arg.start) explicitValue = extendCommaList({ start: arg.start, end: arg.end }, arg.raw);
      } else if (paramKind === 'other') {
        const isCommon = PS_COMMON_VALUE_PARAMS.has(paramLower);
        if (hasColon && inlineVal.length > 0) {
          if (!isCommon) fallbackValueSpans.push({ start: tok.start + colonIdx + 1, end: tok.end });
        } else if (!hasColon && idx + 1 < tokens.length && !isPsDash(tokens[idx + 1].raw[0])) {
          idx++;
          if (!isCommon) fallbackValueSpans.push({ start: tokens[idx].start, end: tokens[idx].end });
        }
      }
      continue;
    }

    const posCandidates = splitUnquotedCommas(tok.raw);
    const looksLikeEnvPath = posCandidates.some((c) => PS_ENV_NAMED_PATH_RE.test(c) || PS_ENV_DRIVE_ROOT_RE.test(c));
    if (pathVals.length === 0 && looksLikeEnvPath) {
      let curEnd = tok.end;
      let curRaw = tok.raw;
      while (idx + 1 < tokens.length) {
        const nextTok = tokens[idx + 1];
        if (curRaw.endsWith(',') || nextTok.raw.startsWith(',')) {
          idx++;
          curEnd = nextTok.end;
          curRaw = nextTok.raw;
          if (curRaw === ',' && idx + 1 < tokens.length) {
            idx++;
            curEnd = tokens[idx].end;
            curRaw = tokens[idx].raw;
          }
          continue;
        }
        break;
      }
      pathVals.push(...splitUnquotedCommas(src.slice(tok.start, curEnd)));
    } else if (pathVals.length > 0 && !positionalValue) {
      let curEnd = tok.end;
      let curRaw = tok.raw;
      while (idx + 1 < tokens.length) {
        const nextTok = tokens[idx + 1];
        if (curRaw.endsWith(',') || nextTok.raw.startsWith(',')) {
          idx++;
          curEnd = nextTok.end;
          curRaw = nextTok.raw;
          if (curRaw === ',' && idx + 1 < tokens.length) {
            idx++;
            curEnd = tokens[idx].end;
            curRaw = tokens[idx].raw;
          }
          continue;
        }
        break;
      }
      positionalValue = { start: tok.start, end: curEnd };
    } else {
      fallbackValueSpans.push({ start: tok.start, end: tok.end });
    }
  }

  /** @type {string[]} */
  const envNames = [];
  let hasEnvRoot = false;
  for (const pv of pathVals) {
    const namedPath = PS_ENV_NAMED_PATH_RE.exec(pv);
    if (namedPath) envNames.push(namedPath[1]);
    else if (PS_ENV_DRIVE_ROOT_RE.test(pv)) hasEnvRoot = true;
  }
  if (hasEnvRoot) {
    for (const nv of nameVals) {
      if (IDENT_RE.test(nv)) envNames.push(nv);
    }
  }
  const envName = envNames.find((name) => isSensitiveEnvName(name)) || envNames[0] || '';
  if (!envName) return [];
  const results = [];
  const directValue = explicitValue || positionalValue;
  if (directValue && directValue.end > directValue.start) {
    results.push({ kind: 'ps', name: envName, append: false, start: directValue.start, end: directValue.end, head });
    if (isSensitiveEnvName(envName) && fallbackValueSpans.length > 0) {
      const fbStart = fallbackValueSpans[0].start;
      const fbEnd = fallbackValueSpans[fallbackValueSpans.length - 1].end;
      if (fbEnd > fbStart) {
        results.push({ kind: 'ps', name: envName, append: false, start: fbStart, end: fbEnd, head, duplicateMask: true });
      }
    }
    return results;
  }
  if (!isSensitiveEnvName(envName)) return [];
  // Always check upstream pipeline input independently of trailing common/other parameters.
  const pipeSpan = findPrecedingPsPipeValueSpan(src, head);
  if (pipeSpan && pipeSpan.end > pipeSpan.start) {
    results.push({ kind: 'ps', name: envName, append: false, start: pipeSpan.start, end: pipeSpan.end, head: Math.min(head, pipeSpan.start) });
  }
  if (fallbackValueSpans.length > 0) {
    const fbStart = fallbackValueSpans[0].start;
    const fbEnd = fallbackValueSpans[fallbackValueSpans.length - 1].end;
    if (fbEnd > fbStart) {
      results.push({ kind: 'ps', name: envName, append: false, start: fbStart, end: fbEnd, head, ...(results.length > 0 ? { duplicateMask: true } : {}) });
    }
  }
  return results;
}

const POSIX_ASSIGN_RE = /(?<=^|[\s;&|({])([A-Za-z_][A-Za-z0-9_]*)(\+?)=/gm;
const FISH_SET_RE = /(?<=^|[\s;&|({])set(?=[ \t])/gm;
const FISH_FLAG_RE = /^-(?:-[A-Za-z][A-Za-z-]*|[A-Za-z]+)$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FISH_ADD_PATH_RE = /(?<=^|[\s;&|({])fish_add_path(?=[ \t])/gm;
const PS_ENV_ASSIGN_RE = /\$\{?env:([A-Za-z_][A-Za-z0-9_]*)\}?[ \t]*(\+?)=[ \t]*/gi;
const PS_SET_ENV_VAR_RE = /SetEnvironmentVariable\(\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1\s*,\s*/gi;

/**
 * Find every environment assignment in `text`, whatever the shell dialect.
 *
 * @param {string} text
 * @returns {{ kind: 'posix'|'fish'|'ps'|'fish-path', name: string, append: boolean, start: number, end: number, head: number, duplicateMask?: boolean }[]}
 */
export function collectAssignments(text) {
  const out = [];
  const src = String(text ?? '');
  const n = src.length;

  POSIX_ASSIGN_RE.lastIndex = 0;
  let m;
  while ((m = POSIX_ASSIGN_RE.exec(src)) !== null) {
    const start = m.index + m[0].length;
    if (start >= n || isSpace(src[start])) continue;
    const end = scanWord(src, start);
    out.push({ kind: 'posix', name: m[1], append: m[2] === '+', start, end, head: m.index });
    // Skip past the value only when it is masked anyway: a long benign value must not hide a later secret.
    if (isSensitiveEnvName(m[1])) POSIX_ASSIGN_RE.lastIndex = Math.max(POSIX_ASSIGN_RE.lastIndex, end);
  }

  FISH_SET_RE.lastIndex = 0;
  while ((m = FISH_SET_RE.exec(src)) !== null) {
    let j = m.index + m[0].length;
    let skip = false;
    let append = false;
    let name = '';
    while (j < n) {
      while (j < n && (src[j] === ' ' || src[j] === '\t')) j++;
      if (j >= n || src[j] === '\n' || src[j] === '\r' || src[j] === ';' || src[j] === '#') break;
      let k = j;
      while (k < n && src[k] !== ' ' && src[k] !== '\t' && src[k] !== '\n' && src[k] !== '\r' && src[k] !== ';') k++;
      const tok = src.slice(j, k);
      j = k;
      if (tok === '--') {
        while (j < n && (src[j] === ' ' || src[j] === '\t')) j++;
        if (j < n && src[j] !== '\n' && src[j] !== '\r' && src[j] !== ';' && src[j] !== '#') {
          let nk = j;
          while (nk < n && src[nk] !== ' ' && src[nk] !== '\t' && src[nk] !== '\n' && src[nk] !== '\r' && src[nk] !== ';') nk++;
          const cand = src.slice(j, nk);
          if (IDENT_RE.test(cand)) {
            name = cand;
            j = nk;
          }
        }
        break;
      }
      if (tok[0] === '-') {
        if (!FISH_FLAG_RE.test(tok)) break;
        const short = tok[1] !== '-';
        if (tok === '--erase' || tok === '--query' || (short && (tok.includes('e') || tok.includes('q')))) skip = true;
        if (tok === '--append' || (short && tok.includes('a'))) append = true;
        continue;
      }
      if (IDENT_RE.test(tok)) name = tok;
      break;
    }
    if (!name) continue;
    // Resume after the parsed flags and name so `set set NAME v` is not read as a second `set`.
    // Only flags, `--` and an identifier were consumed, so no later `set` can hide in that span.
    FISH_SET_RE.lastIndex = Math.max(FISH_SET_RE.lastIndex, j);
    if (skip) continue;
    while (j < n && (src[j] === ' ' || src[j] === '\t')) j++;
    if (j >= n || src[j] === '\n' || src[j] === '\r' || src[j] === ';') continue;
    const start = j;
    let end = j;
    while (j < n) {
      while (j < n && (src[j] === ' ' || src[j] === '\t')) j++;
      if (j >= n || src[j] === '\n' || src[j] === '\r' || src[j] === ';' || src[j] === '#') break;
      const w = scanWord(src, j);
      if (w <= j) break;
      end = w;
      j = w;
    }
    if (end > start) {
      out.push({ kind: 'fish', name, append, start, end, head: m.index });
      if (isSensitiveEnvName(name)) FISH_SET_RE.lastIndex = Math.max(FISH_SET_RE.lastIndex, end);
    }
  }

  FISH_ADD_PATH_RE.lastIndex = 0;
  while ((m = FISH_ADD_PATH_RE.exec(src)) !== null) {
    let j = m.index + m[0].length;
    const start = j;
    let end = j;
    while (j < n) {
      while (j < n && (src[j] === ' ' || src[j] === '\t')) j++;
      if (j >= n || src[j] === '\n' || src[j] === '\r' || src[j] === ';' || src[j] === '#') break;
      const w = scanWord(src, j);
      if (w <= j) break;
      end = w;
      j = w;
    }
    if (end > start) out.push({ kind: 'fish-path', name: 'PATH', append: true, start, end, head: m.index });
  }

  PS_ENV_ASSIGN_RE.lastIndex = 0;
  while ((m = PS_ENV_ASSIGN_RE.exec(src)) !== null) {
    const start = m.index + m[0].length;
    const end = scanPsValue(src, start);
    if (end <= start) continue;
    out.push({ kind: 'ps', name: m[1], append: m[2] === '+', start, end, head: m.index });
    if (isSensitiveEnvName(m[1])) PS_ENV_ASSIGN_RE.lastIndex = Math.max(PS_ENV_ASSIGN_RE.lastIndex, end);
  }

  PS_SET_ENV_VAR_RE.lastIndex = 0;
  while ((m = PS_SET_ENV_VAR_RE.exec(src)) !== null) {
    const start = m.index + m[0].length;
    const closeIdx = skipBalanced(src, m.index + m[0].indexOf('('), '(', ')');
    const end = Math.max(start, closeIdx - 1);
    if (end <= start) continue;
    out.push({ kind: 'ps', name: m[2], append: false, start, end, head: m.index });
    if (isSensitiveEnvName(m[2])) PS_SET_ENV_VAR_RE.lastIndex = Math.max(PS_SET_ENV_VAR_RE.lastIndex, end);
  }

  PS_ITEM_CMDLET_RE.lastIndex = 0;
  while ((m = PS_ITEM_CMDLET_RE.exec(src)) !== null) {
    const argsStart = m.index + m[0].length;
    const stmtEnd = scanPsValue(src, argsStart, true);
    const parsedList = parsePsItemCmdletEnvAssignments(src, m.index, argsStart, stmtEnd);
    if (parsedList.length === 0) continue;
    for (const item of parsedList) out.push(item);
    if (isSensitiveEnvName(parsedList[0].name)) PS_ITEM_CMDLET_RE.lastIndex = Math.max(PS_ITEM_CMDLET_RE.lastIndex, stmtEnd);
  }

  return out;
}

/**
 * Mask the value of every sensitive assignment (`export KEY=...`, `set -gx TOKEN ...`,
 * `$env:SECRET = ...`, `SetEnvironmentVariable('KEY', ...)`), then run the generic redaction pass.
 * Comment lines are masked too: a commented-out key is still a leaked key.
 *
 * @param {string} text
 * @returns {string}
 */
export function maskShellSecrets(text) {
  const src = String(text ?? '');
  if (!src) return '';
  // Structural pass first: it needs the original quoting to fail closed on unterminated values.
  const ranges = collectAssignments(src)
    .filter((a) => a.kind !== 'fish-path' && isSensitiveEnvName(a.name))
    .map((a) => [a.start, a.end])
    .sort((a, b) => a[0] - b[0]);
  // Generic pass second, on the text between masked values only: tokens, auth headers and URL credentials
  // outside assignments. It never sees the `[REDACTED]` markers, which it would otherwise reshape.
  const generic = (chunk) => (chunk ? redactSecretsText(chunk, { homeDir: '' }) || chunk : '');
  let out = '';
  let cursor = 0;
  for (const [s, e] of ranges) {
    if (e <= cursor) continue;
    out += generic(src.slice(cursor, Math.max(s, cursor))) + REDACTED;
    cursor = e;
  }
  return out + generic(src.slice(cursor));
}

const PATH_VAR_REF_RE = /^(?:\$\{?PATH\}?|\$env:PATH|%PATH%|\$fish_user_paths)$/i;

function stripQuotes(s) {
  let t = s.trim();
  while (t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0]) t = t.slice(1, -1).trim();
  return t;
}

function isPathVarRef(token) {
  const t = token.replace(/\$\{?env:path\}?/i, '$env:PATH');
  return PATH_VAR_REF_RE.test(t);
}

/** Split a raw (still quoted) value into PATH entries. */
function splitPosixPathValue(raw) {
  const value = raw.trim();
  const tokens = [];
  if (value.startsWith('(')) {
    const inner = value.slice(1, value.endsWith(')') ? -1 : undefined);
    let j = 0;
    while (j < inner.length) {
      while (j < inner.length && isSpace(inner[j])) j++;
      if (j >= inner.length) break;
      const e = scanWord(inner, j);
      if (e <= j) break;
      tokens.push(inner.slice(j, e));
      j = e;
    }
  } else {
    for (const part of stripQuotes(value).split(':')) tokens.push(part);
  }
  return tokens;
}

/** Quoted string literals inside a PowerShell value, or the bare value when it has none. */
function splitPsPathValue(raw) {
  const literals = [];
  const re = /'([^']*)'|"([^"]*)"/g;
  let m;
  while ((m = re.exec(raw)) !== null) literals.push(m[1] ?? m[2] ?? '');
  const sources = literals.length > 0 ? literals : [raw];
  const tokens = [];
  for (const s of sources) {
    // The last argument of SetEnvironmentVariable is a target scope, not a directory.
    if (/^(?:user|machine|process)$/i.test(s)) continue;
    for (const part of s.split(';')) tokens.push(part);
  }
  return tokens;
}

function cleanEntries(tokens) {
  const seen = new Set();
  const out = [];
  for (const t of tokens) {
    const entry = stripQuotes(String(t));
    if (!entry || isPathVarRef(entry)) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
    if (out.length >= MAX_ENTRIES) break;
  }
  return out;
}

/**
 * Summarise a profile: static PATH additions and the NAMES of AI environment variables.
 * Values of AI variables are never returned.
 *
 * @param {string} text
 * @returns {{ pathAdditions: string[], aiEnvNames: string[], maskedAssignments: number }}
 */
export function parseShellProfile(text) {
  const src = String(text ?? '');
  const pathTokens = [];
  const ai = new Set();
  let masked = 0;
  for (const a of collectAssignments(src).sort((x, y) => x.head - y.head)) {
    if (a.kind !== 'fish-path' && !a.duplicateMask && isSensitiveEnvName(a.name)) masked++;
    if (isCommentLine(src, a.head)) continue;
    if (a.kind !== 'fish-path' && isAiEnvName(a.name)) ai.add(a.name);
    const raw = src.slice(a.start, a.end);
    if (a.kind === 'posix' && /^path$/i.test(a.name) && a.name !== 'Path') {
      pathTokens.push(...splitPosixPathValue(raw));
    } else if (a.kind === 'ps' && /^path$/i.test(a.name)) {
      pathTokens.push(...splitPsPathValue(raw));
    } else if (a.kind === 'fish' && (/^path$/i.test(a.name) || a.name === 'fish_user_paths')) {
      for (const w of splitFishWords(raw)) pathTokens.push(...stripQuotes(w).split(':'));
    } else if (a.kind === 'fish-path') {
      for (const w of splitFishWords(raw)) {
        if (!w.startsWith('-')) pathTokens.push(stripQuotes(w));
      }
    }
  }
  return {
    pathAdditions: cleanEntries(pathTokens),
    aiEnvNames: [...ai].sort(),
    maskedAssignments: masked,
  };
}

function splitFishWords(raw) {
  const words = [];
  let j = 0;
  while (j < raw.length) {
    while (j < raw.length && isSpace(raw[j])) j++;
    if (j >= raw.length) break;
    const e = scanWord(raw, j);
    if (e <= j) break;
    words.push(raw.slice(j, e));
    j = e;
  }
  return words;
}

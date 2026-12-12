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

/** Index after a PowerShell value that starts at `i`: runs to an unquoted `;` or an unescaped newline. */
function scanPsValue(text, i) {
  const n = text.length;
  let j = i;
  while (j < n) {
    const ch = text[j];
    if (ch === '`') {
      j += 2;
      continue;
    }
    if ((ch === '@' && (text[j + 1] === '"' || text[j + 1] === "'")) && (text[j + 2] === '\n' || text[j + 2] === '\r')) {
      const closer = `\n${text[j + 1]}@`;
      const end = text.indexOf(closer, j + 2);
      return end === -1 ? n : end + closer.length;
    }
    if (ch === "'") {
      j++;
      while (j < n) {
        if (text[j] === "'") {
          if (text[j + 1] === "'") {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      j++;
      continue;
    }
    if (ch === '"') {
      j++;
      while (j < n) {
        if (text[j] === '`') {
          j += 2;
          continue;
        }
        if (text[j] === '"') {
          if (text[j + 1] === '"') {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      j++;
      continue;
    }
    if (ch === '(' || (ch === '$' && text[j + 1] === '(')) {
      j = skipBalanced(text, ch === '(' ? j : j + 1, '(', ')');
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';') break;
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

const POSIX_ASSIGN_RE = /(?<=^|[\s;&|({])([A-Za-z_][A-Za-z0-9_]*)(\+?)=/gm;
const FISH_SET_RE = /(?<=^|[\s;&|({])set(?=[ \t])/gm;
const FISH_FLAG_RE = /^-(?:-[A-Za-z][A-Za-z-]*|[A-Za-z]+)$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FISH_ADD_PATH_RE = /(?<=^|[\s;&|({])fish_add_path(?=[ \t])/gm;
const PS_ENV_ASSIGN_RE = /\$\{?env:([A-Za-z_][A-Za-z0-9_]*)\}?[ \t]*(\+?)=[ \t]*/gi;
const PS_SET_ENV_VAR_RE = /SetEnvironmentVariable\(\s*(['"])([A-Za-z_][A-Za-z0-9_]*)\1\s*,\s*/gi;
const PS_SET_ITEM_RE = /\bSet-Item[ \t]+(?:-Path[ \t]+)?['"]?Env:([A-Za-z_][A-Za-z0-9_]*)['"]?[ \t]+(?:-Value[ \t]+)?/gi;

/**
 * Find every environment assignment in `text`, whatever the shell dialect.
 *
 * @param {string} text
 * @returns {{ kind: 'posix'|'fish'|'ps'|'fish-path', name: string, append: boolean, start: number, end: number, head: number }[]}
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

  PS_SET_ITEM_RE.lastIndex = 0;
  while ((m = PS_SET_ITEM_RE.exec(src)) !== null) {
    const start = m.index + m[0].length;
    const end = scanPsValue(src, start);
    if (end <= start) continue;
    out.push({ kind: 'ps', name: m[1], append: false, start, end, head: m.index });
    if (isSensitiveEnvName(m[1])) PS_SET_ITEM_RE.lastIndex = Math.max(PS_SET_ITEM_RE.lastIndex, end);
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
    if (a.kind !== 'fish-path' && isSensitiveEnvName(a.name)) masked++;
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

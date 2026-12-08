// Pure diagnostic data engine + redacted Markdown support report generator (zero runtime dependencies)

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN, IS_MAC, normalizeFsPath } from './platform.js';
import { HARNESS_CATALOG } from './catalog.js';
import { isProtectedAuthFile, stripJsoncComments } from './ecosystem.js';
import { formatBytes } from './updater.js';

export { stripJsoncComments };

export const MAX_CONFIG_VALIDATION_BYTES = 512 * 1024; // 512 KiB safety cap
export const DEFAULT_CACHE_BLOAT_BYTES = 250 * 1024 * 1024; // 250 MB

export const CORE_TOOLCHAINS = ['node', 'npm', 'npx', 'git', 'uv', 'uvx', 'cargo', 'go'];
const ESSENTIAL_TOOLCHAINS = new Set(['node', 'npm', 'git']);

const BUILTIN_HARNESS_IDS = new Set(HARNESS_CATALOG.map((h) => h.id));
const HARNESS_OWNED_DIR_ALIASES = new Map([
  ['claude', ['claude', 'claude-code']],
  ['agy', ['agy', 'antigravity']],
  ['opencode', ['opencode', 'open-code']],
  ['pi', ['pi', 'pi-coding-agent']],
  ['kilocode', ['kilocode', 'kilo-code']],
]);
const LOCKFILE_NAME_RE = /^(?:\.?lock|.+[._-]lock)$/i;
const WSL_UNC_PATH_RE = /^(?:(?:\\\\|\/\/)(?:\?|\.)[\\/]UNC[\\/]|\\\\|\/\/)wsl(?:\.localhost|\$)(?:[\\/]|$)/i;
const MAC_CRYPTEX_PATH_RE =
  /^(?:\/private)?\/var\/run\/com\.apple\.security\.cryptexd(?:\/|$)|^\/System\/Cryptexes(?:\/|$)/;

export const STANDARD_AUTH_ENV_VARS = [
  { name: 'ANTHROPIC_API_KEY', harnessId: 'claude', label: 'Anthropic / Claude' },
  { name: 'OPENAI_API_KEY', harnessId: 'codex', label: 'OpenAI / Codex' },
  { name: 'GEMINI_API_KEY', harnessId: 'gemini', label: 'Google / Gemini' },
  { name: 'XAI_API_KEY', harnessId: 'grok', label: 'xAI / Grok' },
];

const HARNESS_ENV_VAR_MAP = new Map([
  ['claude', ['ANTHROPIC_API_KEY']],
  ['codex', ['OPENAI_API_KEY']],
  ['gemini', ['GEMINI_API_KEY', 'GOOGLE_API_KEY']],
  ['agy', ['GEMINI_API_KEY']],
  ['grok', ['XAI_API_KEY']],
  ['opencode', ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']],
  ['hermes', ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']],
]);

const SEVERITY_RANK = { error: 0, warn: 1, info: 2 };
const KIND_RANK = {
  repair: 0,
  'config-syntax': 1,
  'mcp-broken': 2,
  'lsp-broken': 3,
  'hook-broken': 4,
  'stale-lock': 5,
  'lsp-off-path': 6,
  path: 7,
  duplicate: 8,
  'skill-duplicate': 9,
  'hook-duplicate': 10,
  arch: 11,
  'cache-bloat': 12,
  'path-hygiene': 13,
  toolchain: 14,
  'skill-override': 15,
  auth: 16,
  artifact: 17,
  shim: 18,
};

function lstatSafe(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function statSafe(target) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

function realpathSafe(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function formatLimitBytes(bytes) {
  return formatBytes(bytes).replace(/\.0(?=\s)/, '');
}

export function isWslUncPath(dirPath) {
  return typeof dirPath === 'string' && WSL_UNC_PATH_RE.test(dirPath.trim());
}

/**
 * Returns true if `dirPath` is a default macOS Cryptex bootstrap PATH entry injected by `path_helper`.
 * Uses `path.posix.normalize` so traversal segments cannot spoof a Cryptex prefix.
 */
export function isMacCryptexPath(dirPath) {
  if (typeof dirPath !== 'string') return false;
  const trimmed = dirPath.trim();
  if (!trimmed || !trimmed.startsWith('/')) return false;
  const normalized = path.posix.normalize(trimmed);
  return MAC_CRYPTEX_PATH_RE.test(normalized);
}

function getWinPathExts(pathExtEnv) {
  const raw = pathExtEnv ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD;.PS1';
  const exts = [];
  const seen = new Set();
  for (const part of String(raw).split(';')) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    if (!seen.has(ext)) {
      seen.add(ext);
      exts.push(ext);
    }
  }
  for (const fallback of ['.exe', '.cmd', '.bat', '.ps1']) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      exts.push(fallback);
    }
  }
  return exts;
}

function isExecutableFilePure(candidate, isWin) {
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (!isWin) {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findToolInDirsPure(cmdName, dirs, isWin, winExts) {
  if (!cmdName || !Array.isArray(dirs) || dirs.length === 0) return null;
  const exts = isWin ? [...winExts, ''] : [''];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, cmdName + ext);
      if (isExecutableFilePure(candidate, isWin)) {
        return candidate;
      }
    }
  }
  return null;
}

function lineNumberAtOffset(text, offset) {
  if (!Number.isFinite(offset) || offset < 0) return null;
  const limit = Math.min(text.length, offset);
  let line = 1;
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

// `stripJsoncComments` is shared from `./ecosystem.js` and re-exported above.

/**
 * Sanitize a JSON.parse error message so no raw config snippets or secrets ever leak.
 */
function sanitizeJsonError(err, text) {
  const raw = String(err?.message || 'Invalid JSON syntax');
  let errorLine = null;

  const lineM = raw.match(/\bline\s+(\d+)\b/i);
  if (lineM) {
    errorLine = Number(lineM[1]);
  } else {
    const posM = raw.match(/\bposition\s+(\d+)\b/i);
    if (posM) {
      errorLine = lineNumberAtOffset(text, Number(posM[1]));
    }
  }

  let msg = 'Invalid JSON syntax';
  if (/Unexpected end of JSON/i.test(raw)) {
    msg = 'Unexpected end of JSON input';
    if (!errorLine) errorLine = text.split(/\r?\n/).length;
  } else if (/Expected property name/i.test(raw)) {
    msg = 'Expected property name or closing brace';
  } else if (/Expected double-quoted property name/i.test(raw)) {
    msg = 'Expected double-quoted property name';
  } else if (/Expected ['"]?,['"]? or ['"]?\}['"]?/i.test(raw)) {
    msg = "Expected ',' or '}' in object";
  } else if (/Expected ['"]?,['"]? or ['"]?\][\s'"]*/i.test(raw)) {
    msg = "Expected ',' or ']' in array";
  } else if (/Expected ['"]?:['"]?/i.test(raw)) {
    msg = "Expected ':' after property name";
  } else if (/Unterminated string/i.test(raw)) {
    msg = 'Unterminated string literal';
  } else if (/Bad control character/i.test(raw)) {
    msg = 'Invalid control character in string literal';
  } else if (/Bad escaped character/i.test(raw) || /Bad Unicode escape/i.test(raw)) {
    msg = 'Invalid escape sequence in string literal';
  } else if (/Unexpected non-whitespace character/i.test(raw)) {
    msg = 'Unexpected trailing characters after JSON value';
  } else if (/Unexpected token/i.test(raw)) {
    msg = 'Unexpected token in JSON';
  } else if (/No number after minus sign/i.test(raw)) {
    msg = 'Invalid number literal';
  }

  return { errorLine, errorMessage: msg };
}

function validateJsonOrJsonc(text, isJsonc) {
  const cleaned = String(text ?? '').replace(/^\uFEFF/, '');
  let parseTarget = cleaned;
  if (isJsonc) {
    const stripped = stripJsoncComments(cleaned);
    if (!stripped.ok) {
      return { valid: false, errorLine: stripped.errorLine, errorMessage: stripped.errorMessage };
    }
    parseTarget = stripped.text;
  }
  try {
    JSON.parse(parseTarget);
    return { valid: true, errorLine: null, errorMessage: null };
  } catch (err) {
    const { errorLine, errorMessage } = sanitizeJsonError(err, parseTarget);
    return { valid: false, errorLine, errorMessage };
  }
}

function isValidTomlKeyPath(keyStr) {
  const trimmed = keyStr.trim();
  if (!trimmed) return false;

  let i = 0;
  let expectSegment = true;
  while (i < trimmed.length) {
    while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i++;
    if (i >= trimmed.length) return !expectSegment;

    if (!expectSegment) {
      if (trimmed[i] !== '.') return false;
      i++;
      expectSegment = true;
      continue;
    }

    const ch = trimmed[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let closed = false;
      while (i < trimmed.length) {
        if (quote === '"' && trimmed[i] === '\\' && i + 1 < trimmed.length) {
          i += 2;
          continue;
        }
        if (trimmed[i] === quote) {
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) return false;
      expectSegment = false;
    } else {
      const start = i;
      while (i < trimmed.length && /[A-Za-z0-9_-]/.test(trimmed[i])) i++;
      if (i === start) return false;
      expectSegment = false;
    }
  }
  return !expectSegment;
}

/**
 * Lightweight zero-dep TOML syntax validator.
 * Checks balanced quotes/brackets, valid `[section]` / `[[array]]` headers, and valid `key = value` assignments
 * without ever embedding raw values in error messages.
 */
export function validateTomlSyntax(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let multilineQuote = null; // '"""' or "'''"
  let multilineStartLine = null;
  const bracketStack = []; // { ch: '[' | '{', line: number, expect: string }

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const raw = lines[idx];

    if (multilineQuote) {
      let i = 0;
      while (i < raw.length) {
        if (multilineQuote === '"""' && raw[i] === '\\' && i + 1 < raw.length) {
          i += 2;
          continue;
        }
        if (raw.startsWith(multilineQuote, i)) {
          multilineQuote = null;
          multilineStartLine = null;
          i += 3;
          const topFrame = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
          if (topFrame && (topFrame.ch === '{' || topFrame.ch === '[')) {
            topFrame.expect = 'comma';
          }
          // Scan remainder of closing line for brackets/comments
          const rest = raw.slice(i);
          const restScan = scanTomlValueFragment(rest, lineNum, bracketStack, {
            alreadyHasTopValue: bracketStack.length === 0,
          });
          if (!restScan.ok) return restScan;
          if (restScan.openedMultiline) {
            multilineQuote = restScan.openedMultiline;
            multilineStartLine = lineNum;
          }
          break;
        }
        i++;
      }
      continue;
    }

    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (bracketStack.length > 0) {
      const scan = scanTomlValueFragment(trimmed, lineNum, bracketStack);
      if (!scan.ok) return scan;
      if (scan.openedMultiline) {
        multilineQuote = scan.openedMultiline;
        multilineStartLine = lineNum;
      }
      continue;
    }

    // Section header: [section] or [[section]]
    if (trimmed.startsWith('[')) {
      const stripped = stripTomlLineComment(trimmed);
      if (!stripped.ok) {
        return { valid: false, errorLine: lineNum, errorMessage: stripped.errorMessage };
      }
      const header = stripped.text.trim();
      const isArrayTable = header.startsWith('[[');
      if (isArrayTable) {
        if (!header.endsWith(']]') || header.length < 5) {
          return { valid: false, errorLine: lineNum, errorMessage: 'Malformed [[array-of-tables]] header' };
        }
        const inner = header.slice(2, -2).trim();
        if (!isValidTomlKeyPath(inner)) {
          return { valid: false, errorLine: lineNum, errorMessage: 'Invalid key path in [[array-of-tables]] header' };
        }
      } else {
        if (!header.endsWith(']') || header.length < 3 || header.endsWith(']]')) {
          return { valid: false, errorLine: lineNum, errorMessage: 'Malformed [section] header' };
        }
        const inner = header.slice(1, -1).trim();
        if (!isValidTomlKeyPath(inner)) {
          return { valid: false, errorLine: lineNum, errorMessage: 'Invalid key path in [section] header' };
        }
      }
      continue;
    }

    // Key = value assignment
    const eqIdx = findUnquotedChar(trimmed, '=');
    if (eqIdx === -2) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated quoted key' };
    }
    if (eqIdx === -1) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Expected key = value assignment' };
    }

    const lhs = trimmed.slice(0, eqIdx).trim();
    if (!isValidTomlKeyPath(lhs)) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Invalid TOML key name' };
    }

    const rhs = trimmed.slice(eqIdx + 1).trim();
    if (!rhs || rhs.startsWith('#')) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Missing value after =' };
    }

    const valScan = scanTomlValueFragment(rhs, lineNum, bracketStack);
    if (!valScan.ok) return valScan;
    if (valScan.openedMultiline) {
      multilineQuote = valScan.openedMultiline;
      multilineStartLine = lineNum;
    }
  }

  if (multilineQuote) {
    return { valid: false, errorLine: multilineStartLine, errorMessage: 'Unterminated multiline string' };
  }
  if (bracketStack.length > 0) {
    const top = bracketStack[bracketStack.length - 1];
    return {
      valid: false,
      errorLine: top.line,
      errorMessage: top.ch === '[' ? 'Unclosed array bracket' : 'Unclosed inline table brace',
    };
  }
  return { valid: true, errorLine: null, errorMessage: null };
}

function findUnquotedChar(str, target) {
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

function stripTomlLineComment(line) {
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

const TOML_BARE_SCALAR_PATTERNS = [
  /^(?:true|false)$/,
  /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/,
  /^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/,
  /^0o[0-7](?:_?[0-7])*$/,
  /^0b[01](?:_?[01])*$/,
  /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)$/,
  /^[+-]?(?:inf|nan)$/,
  /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/,
];

function isValidTomlBareScalar(token) {
  const s = String(token ?? '').trim();
  if (!s) return false;
  return TOML_BARE_SCALAR_PATTERNS.some((re) => re.test(s));
}

function scanTomlValueFragment(str, lineNum, bracketStack, opts = {}) {
  let i = 0;
  let sawTopLevelValue = Boolean(opts.alreadyHasTopValue);

  while (i < str.length) {
    while (i < str.length && (str[i] === ' ' || str[i] === '\t')) i++;
    if (i >= str.length) break;

    const ch = str[i];
    if (ch === '#') break; // rest of line is a comment

    const top = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;

    // Inside an inline table expecting a key (or closing })
    if (top && top.ch === '{' && top.expect === 'key') {
      if (ch === '}') {
        bracketStack.pop();
        const parent = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
        if (parent && (parent.ch === '{' || parent.ch === '[')) parent.expect = 'comma';
        else if (!parent) sawTopLevelValue = true;
        i++;
        continue;
      }
      const restSlice = str.slice(i);
      const eqRel = findUnquotedChar(restSlice, '=');
      if (eqRel === -2) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unterminated quoted key in inline table' };
      }
      if (eqRel === -1) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Expected key = value in inline table' };
      }
      const keyPart = restSlice.slice(0, eqRel).trim();
      if (!isValidTomlKeyPath(keyPart)) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Invalid key in TOML inline table' };
      }
      i += eqRel + 1;
      top.expect = 'val';
      continue;
    }

    if (ch === ',') {
      if (!top) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unexpected comma in TOML value' };
      }
      if (top.ch === '{') {
        if (top.expect === 'val') {
          return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Missing value in TOML inline table' };
        }
        top.expect = 'key';
      } else if (top.ch === '[') {
        if (top.expect !== 'comma') {
          return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unexpected comma in TOML array' };
        }
        top.expect = 'val';
      }
      i++;
      continue;
    }

    if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{';
      if (!top || top.ch !== expected) {
        return {
          ok: false,
          valid: false,
          errorLine: lineNum,
          errorMessage: ch === ']' ? 'Unexpected closing bracket ]' : 'Unexpected closing brace }',
        };
      }
      if (ch === '}' && top.expect === 'val') {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Missing value in TOML inline table' };
      }
      bracketStack.pop();
      const parent = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
      if (parent && (parent.ch === '{' || parent.ch === '[')) parent.expect = 'comma';
      else if (!parent) sawTopLevelValue = true;
      i++;
      continue;
    }

    // If at top level and a complete value was already parsed, no further tokens are allowed
    if (!top && sawTopLevelValue) {
      return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unexpected trailing characters in TOML value' };
    }
    if (top && top.ch === '{' && top.expect === 'comma') {
      return { ok: false, valid: false, errorLine: lineNum, errorMessage: "Expected ',' or '}' in TOML inline table" };
    }
    if (top && top.ch === '[' && top.expect === 'comma') {
      return { ok: false, valid: false, errorLine: lineNum, errorMessage: "Expected ',' or ']' in TOML array" };
    }

    // Multiline strings """ or '''
    if ((ch === '"' && str.startsWith('"""', i)) || (ch === "'" && str.startsWith("'''", i))) {
      const delim = ch === '"' ? '"""' : "'''";
      if (!top) sawTopLevelValue = true;
      i += 3;
      let closed = false;
      while (i < str.length) {
        if (delim === '"""' && str[i] === '\\' && i + 1 < str.length) {
          i += 2;
          continue;
        }
        if (str.startsWith(delim, i)) {
          closed = true;
          i += 3;
          break;
        }
        i++;
      }
      if (!closed) {
        return { ok: true, openedMultiline: delim };
      }
      if (top && (top.ch === '{' || top.ch === '[')) top.expect = 'comma';
      continue;
    }

    // Single-line string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      if (!top) sawTopLevelValue = true;
      i++;
      let closed = false;
      while (i < str.length) {
        if (quote === '"' && str[i] === '\\' && i + 1 < str.length) {
          i += 2;
          continue;
        }
        if (str[i] === quote) {
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unterminated string literal' };
      }
      if (top && (top.ch === '{' || top.ch === '[')) top.expect = 'comma';
      continue;
    }

    if (ch === '[' || ch === '{') {
      if (!top) sawTopLevelValue = true;
      bracketStack.push(
        ch === '{'
          ? { ch: '{', line: lineNum, expect: 'key' }
          : { ch: '[', line: lineNum, expect: 'first' }
      );
      i++;
      continue;
    }

    // Bare scalar value (boolean, number/float/inf/nan, or RFC 3339 date/time)
    const start = i;
    while (
      i < str.length &&
      str[i] !== ',' &&
      str[i] !== ']' &&
      str[i] !== '}' &&
      str[i] !== '#' &&
      str[i] !== '[' &&
      str[i] !== '{' &&
      str[i] !== '"' &&
      str[i] !== "'"
    ) {
      i++;
    }
    const bareToken = str.slice(start, i).trim();
    if (!isValidTomlBareScalar(bareToken)) {
      return {
        ok: false,
        valid: false,
        errorLine: lineNum,
        errorMessage: 'Invalid TOML value (strings must be quoted)',
      };
    }
    if (!top) sawTopLevelValue = true;
    if (top && (top.ch === '{' || top.ch === '[')) top.expect = 'comma';
  }
  return { ok: true, openedMultiline: null };
}

function scanYamlQuotedUntilClose(str, quote, startIdx = 0) {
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

function checkYamlQuotedScalar(fragment, lineNum) {
  const s = fragment.trim();
  if (!s) return { ok: true, openedQuote: null };
  if (s[0] !== '"' && s[0] !== "'") return { ok: true, openedQuote: null };

  const quote = s[0];
  const scan = scanYamlQuotedUntilClose(s, quote, 1);
  if (scan.closed) {
    const rest = s.slice(scan.endIdx).trim();
    if (!rest || rest.startsWith('#')) return { ok: true, openedQuote: null };
    return { ok: false, errorLine: lineNum, errorMessage: 'Unexpected characters after closing quote' };
  }
  return { ok: true, openedQuote: quote };
}

function scanYamlFlow(fragment, lineNum, flowStack) {
  let i = 0;
  let quote = null;
  while (i < fragment.length) {
    const ch = fragment[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i += i + 1 < fragment.length ? 2 : 1;
        continue;
      }
      if (quote === "'" && ch === "'" && fragment[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(fragment[i - 1]))) {
      break;
    }
    if ((ch === '"' || ch === "'") && (i === 0 || /[\s\[{,:]/.test(fragment[i - 1]))) {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '[' || ch === '{') {
      flowStack.push({ ch, line: lineNum });
    } else if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{';
      if (flowStack.length === 0 || flowStack[flowStack.length - 1].ch !== expected) {
        return {
          ok: false,
          errorLine: lineNum,
          errorMessage: ch === ']' ? 'Unexpected closing bracket ]' : 'Unexpected closing brace }',
        };
      }
      flowStack.pop();
    }
    i++;
  }
  if (quote) {
    if (flowStack.length > 0) {
      return { ok: true, openedQuote: quote };
    }
    return { ok: false, errorLine: lineNum, errorMessage: 'Unterminated quoted string' };
  }
  return { ok: true, openedQuote: null };
}

function findYamlMappingColon(str) {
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

const YAML_BLOCK_SCALAR_RE = /^[|>](?:[+-]\d?|\d[+-]?)?(?:\s+#.*)?$/;
const YAML_NODE_PROP_ONLY_RE = /^(?:&[^\s,[\]{}]+|![^\s,[\]{}]*)(?:\s+(?:&[^\s,[\]{}]+|![^\s,[\]{}]*))?(?:\s+#.*)?$/;

/**
 * Lightweight zero-dep YAML syntax validator.
 * Rejects tab indentation, unbalanced quotes, unbalanced/mismatched flow brackets,
 * invalid nesting under inline scalar values, and malformed mapping/list lines without printing raw values.
 */
export function validateYamlSyntax(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const flowStack = [];
  let blockScalarIndent = null;
  let openQuote = null; // { quote: '"' | "'", startLine: number, minIndent: number, inFlow: boolean }
  const parentStack = []; // { indent: number, kind: 'mapping' | 'sequence' | 'flow', hasValue: boolean, canContinuePlain: boolean }

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const raw = lines[idx];
    const trimmed = raw.trim();

    if (!trimmed) continue;

    // Leading whitespace check
    const indentMatch = raw.match(/^([ \t]*)/);
    const leadingWs = indentMatch ? indentMatch[1] : '';

    if (blockScalarIndent !== null) {
      const spaceCount = leadingWs.replace(/\t/g, '  ').length;
      if (spaceCount > blockScalarIndent) {
        continue;
      }
      blockScalarIndent = null;
    }

    if (leadingWs.includes('\t')) {
      return {
        valid: false,
        errorLine: lineNum,
        errorMessage: 'Tab character used for indentation (YAML requires spaces)',
      };
    }

    const indent = leadingWs.length;

    // Continue an active multiline quoted scalar across indented continuation lines
    if (openQuote !== null) {
      if (!openQuote.inFlow && indent <= openQuote.minIndent) {
        return {
          valid: false,
          errorLine: openQuote.startLine,
          errorMessage: 'Unterminated quoted string',
        };
      }
      const scan = scanYamlQuotedUntilClose(trimmed, openQuote.quote, 0);
      if (!scan.closed) {
        continue;
      }
      const wasInFlow = openQuote.inFlow;
      openQuote = null;
      const rest = trimmed.slice(scan.endIdx).trim();
      if (wasInFlow) {
        if (rest) {
          const flowRes = scanYamlFlow(rest, lineNum, flowStack);
          if (!flowRes.ok) {
            return { valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
          }
          if (flowRes.openedQuote) {
            openQuote = { quote: flowRes.openedQuote, startLine: lineNum, minIndent: -1, inFlow: true };
          }
        }
      } else {
        if (rest && !rest.startsWith('#')) {
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: 'Unexpected characters after closing quote',
          };
        }
      }
      continue;
    }

    if (trimmed.startsWith('#')) {
      if (parentStack.length > 0) {
        parentStack[parentStack.length - 1].canContinuePlain = false;
      }
      continue;
    }
    if (trimmed === '---' || trimmed === '...') {
      parentStack.length = 0;
      continue;
    }

    if (flowStack.length > 0) {
      const flowRes = scanYamlFlow(trimmed, lineNum, flowStack);
      if (!flowRes.ok) {
        return { valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
      }
      if (flowRes.openedQuote) {
        openQuote = { quote: flowRes.openedQuote, startLine: lineNum, minIndent: -1, inFlow: true };
      }
      continue;
    }

    // Sequence item: `-` or `- ...`
    if (trimmed === '-' || /^-\s+/.test(trimmed)) {
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].indent > indent) {
        parentStack.pop();
      }
      while (
        parentStack.length > 0 &&
        parentStack[parentStack.length - 1].indent === indent &&
        parentStack[parentStack.length - 1].kind === 'sequence'
      ) {
        parentStack.pop();
      }
      const parent = parentStack.length > 0 ? parentStack[parentStack.length - 1] : null;
      if (parent && parent.hasValue) {
        // In YAML block context, a more-indented line starting with `-` / `- ` after a plain scalar
        // is a folded plain-scalar continuation (e.g. `description: first\n  - second`),
        // unless it contains a mapping `: ` indicator.
        if (parent.canContinuePlain && indent > parent.indent) {
          const contColonIdx = findYamlMappingColon(trimmed);
          if (contColonIdx === -1) {
            continue;
          }
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: 'Unexpected indented mapping under scalar value',
          };
        }
        return {
          valid: false,
          errorLine: lineNum,
          errorMessage: 'Unexpected sequence item under scalar value',
        };
      }

      let curIndent = indent;
      let rest = raw.slice(indent);
      while (rest === '-' || /^-\s+/.test(rest)) {
        const dashMatch = rest.match(/^(-\s+)/);
        if (!dashMatch) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: false, canContinuePlain: false });
          break;
        }
        const after = rest.slice(dashMatch[1].length);
        const afterTrimmed = after.trim();
        if (!afterTrimmed || afterTrimmed.startsWith('#') || YAML_NODE_PROP_ONLY_RE.test(afterTrimmed)) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: false, canContinuePlain: false });
          break;
        }
        if (afterTrimmed === '-' || /^-\s+/.test(afterTrimmed)) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: false, canContinuePlain: false });
          curIndent += dashMatch[1].length;
          rest = after;
          continue;
        }
        const itemIndent = curIndent + dashMatch[1].length;
        if (YAML_BLOCK_SCALAR_RE.test(afterTrimmed)) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: true, canContinuePlain: false });
          blockScalarIndent = curIndent;
          break;
        }
        if (afterTrimmed.startsWith('[') || afterTrimmed.startsWith('{')) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: true, canContinuePlain: false });
          const flowRes = scanYamlFlow(afterTrimmed, lineNum, flowStack);
          if (!flowRes.ok) return { valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
          if (flowRes.openedQuote) {
            openQuote = { quote: flowRes.openedQuote, startLine: lineNum, minIndent: -1, inFlow: true };
          }
          break;
        }
        const colonIdx = findYamlMappingColon(afterTrimmed);
        if (colonIdx === 0) {
          return { valid: false, errorLine: lineNum, errorMessage: 'Empty mapping key before :' };
        }
        if (colonIdx > 0) {
          const val = afterTrimmed.slice(colonIdx + 1).trim();
          const valCheck = validateYamlValuePart(val, lineNum, itemIndent, flowStack);
          if (!valCheck.ok) return valCheck;
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: false, canContinuePlain: false });
          parentStack.push({
            indent: itemIndent,
            kind: 'mapping',
            hasValue: valCheck.hasInlineValue,
            canContinuePlain: valCheck.isPlainScalar,
          });
          if (valCheck.startsBlockScalar) blockScalarIndent = itemIndent;
          if (valCheck.openedQuote) {
            openQuote = {
              quote: valCheck.openedQuote,
              startLine: lineNum,
              minIndent: valCheck.inFlow ? -1 : itemIndent,
              inFlow: Boolean(valCheck.inFlow),
            };
          }
          break;
        }
        const qCheck = checkYamlQuotedScalar(afterTrimmed, lineNum);
        if (!qCheck.ok) return { valid: false, errorLine: qCheck.errorLine, errorMessage: qCheck.errorMessage };
        const isQuoted = afterTrimmed[0] === '"' || afterTrimmed[0] === "'";
        parentStack.push({
          indent: curIndent,
          kind: 'sequence',
          hasValue: true,
          canContinuePlain: !isQuoted,
        });
        if (qCheck.openedQuote) {
          openQuote = { quote: qCheck.openedQuote, startLine: lineNum, minIndent: curIndent, inFlow: false };
        }
        break;
      }
      continue;
    }

    // Flow collection (`[...]` or `{...}`)
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].indent > indent) {
        parentStack.pop();
      }
      const parent = parentStack.length > 0 ? parentStack[parentStack.length - 1] : null;
      if (parent && parent.hasValue) {
        if (parent.canContinuePlain && indent > parent.indent) {
          if (findYamlMappingColon(trimmed) === -1) {
            continue;
          }
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: 'Unexpected indented mapping under scalar value',
          };
        }
        return {
          valid: false,
          errorLine: lineNum,
          errorMessage: 'Unexpected flow collection under scalar value',
        };
      }
      parentStack.push({ indent, kind: 'flow', hasValue: true, canContinuePlain: false });
      const flowRes = scanYamlFlow(trimmed, lineNum, flowStack);
      if (!flowRes.ok) return { valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
      if (flowRes.openedQuote) {
        openQuote = { quote: flowRes.openedQuote, startLine: lineNum, minIndent: -1, inFlow: true };
      }
      continue;
    }

    // Mapping entry: `key: value` or `key:`
    const colonIdx = findYamlMappingColon(trimmed);
    if (colonIdx === -2) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated quoted key' };
    }
    if (colonIdx === 0) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Empty mapping key before :' };
    }
    if (colonIdx > 0) {
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].indent >= indent) {
        parentStack.pop();
      }
      const parent = parentStack.length > 0 ? parentStack[parentStack.length - 1] : null;
      if (parent && parent.hasValue) {
        return {
          valid: false,
          errorLine: lineNum,
          errorMessage: 'Unexpected indented mapping under scalar value',
        };
      }
      const val = trimmed.slice(colonIdx + 1).trim();
      const valCheck = validateYamlValuePart(val, lineNum, indent, flowStack);
      if (!valCheck.ok) return valCheck;
      parentStack.push({
        indent,
        kind: 'mapping',
        hasValue: valCheck.hasInlineValue,
        canContinuePlain: valCheck.isPlainScalar,
      });
      if (valCheck.startsBlockScalar) blockScalarIndent = indent;
      if (valCheck.openedQuote) {
        openQuote = {
          quote: valCheck.openedQuote,
          startLine: lineNum,
          minIndent: valCheck.inFlow ? -1 : indent,
          inFlow: Boolean(valCheck.inFlow),
        };
      }
      continue;
    }

    // Allow indented plain-scalar continuation line only when immediately following an inline plain scalar at smaller indent
    const topParent = parentStack.length > 0 ? parentStack[parentStack.length - 1] : null;
    if (topParent && topParent.canContinuePlain && indent > topParent.indent) {
      const qCheck = checkYamlQuotedScalar(trimmed, lineNum);
      if (!qCheck.ok) return { valid: false, errorLine: qCheck.errorLine, errorMessage: qCheck.errorMessage };
      if (qCheck.openedQuote) {
        openQuote = { quote: qCheck.openedQuote, startLine: lineNum, minIndent: topParent.indent, inFlow: false };
      }
      continue;
    }

    return {
      valid: false,
      errorLine: lineNum,
      errorMessage: 'Expected YAML key: value mapping or - list item',
    };
  }

  if (openQuote) {
    return {
      valid: false,
      errorLine: openQuote.startLine,
      errorMessage: 'Unterminated quoted string',
    };
  }

  if (flowStack.length > 0) {
    const top = flowStack[flowStack.length - 1];
    return {
      valid: false,
      errorLine: top.line,
      errorMessage: top.ch === '[' ? 'Unclosed flow sequence [' : 'Unclosed flow mapping {',
    };
  }

  return { valid: true, errorLine: null, errorMessage: null };
}

function validateYamlValuePart(val, lineNum, indent, flowStack) {
  if (!val || val.startsWith('#') || YAML_NODE_PROP_ONLY_RE.test(val)) {
    return {
      ok: true,
      hasInlineValue: false,
      isPlainScalar: false,
      startsBlockScalar: false,
      openedQuote: null,
      inFlow: false,
    };
  }
  if (YAML_BLOCK_SCALAR_RE.test(val)) {
    return {
      ok: true,
      hasInlineValue: true,
      isPlainScalar: false,
      startsBlockScalar: true,
      openedQuote: null,
      inFlow: false,
    };
  }
  if (val.startsWith('[') || val.startsWith('{')) {
    const flowRes = scanYamlFlow(val, lineNum, flowStack);
    if (!flowRes.ok) {
      return { ok: false, valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
    }
    return {
      ok: true,
      hasInlineValue: true,
      isPlainScalar: false,
      startsBlockScalar: false,
      openedQuote: flowRes.openedQuote || null,
      inFlow: Boolean(flowRes.openedQuote),
    };
  }
  const qCheck = checkYamlQuotedScalar(val, lineNum);
  if (!qCheck.ok) {
    return { ok: false, valid: false, errorLine: qCheck.errorLine, errorMessage: qCheck.errorMessage };
  }
  const isQuoted = val[0] === '"' || val[0] === "'";
  return {
    ok: true,
    hasInlineValue: true,
    isPlainScalar: !isQuoted,
    startsBlockScalar: false,
    openedQuote: qCheck.openedQuote || null,
    inFlow: false,
  };
}

/**
 * Validate syntax of existing harness config files (JSON, JSONC, TOML, YAML).
 * Read-only, size-capped at 512 KiB, skips protected auth files, and never exposes secret values.
 */
export function validateConfigSyntax(opts = {}) {
  const home = opts.homeDir || os.homedir();
  const localAppData =
    opts.localAppDataDir ||
    (opts.homeDir ? path.join(home, 'AppData', 'Local') : process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'));
  const maxBytes = Number.isFinite(opts.maxBytes) ? opts.maxBytes : MAX_CONFIG_VALIDATION_BYTES;

  const defaultTargets = [
    { filePath: path.join(home, '.claude.json'), harness: 'claude', format: 'json' },
    { filePath: path.join(home, '.claude', 'settings.json'), harness: 'claude', format: 'json' },
    { filePath: path.join(home, '.config', 'opencode', 'opencode.json'), harness: 'opencode', format: 'jsonc' },
    { filePath: path.join(home, '.config', 'opencode', 'opencode.jsonc'), harness: 'opencode', format: 'jsonc' },
    { filePath: path.join(home, '.cursor', 'mcp.json'), harness: 'cursor', format: 'json' },
    { filePath: path.join(home, '.gemini', 'settings.json'), harness: 'gemini', format: 'json' },
    { filePath: path.join(home, '.codex', 'config.toml'), harness: 'codex', format: 'toml' },
    { filePath: path.join(home, '.hermes', 'config.yaml'), harness: 'hermes', format: 'yaml' },
  ];

  if (IS_WIN) {
    const winHermesYaml = path.join(localAppData, 'hermes', 'config.yaml');
    if (normalizeFsPath(winHermesYaml) !== normalizeFsPath(path.join(home, '.hermes', 'config.yaml'))) {
      defaultTargets.push({ filePath: winHermesYaml, harness: 'hermes', format: 'yaml' });
    }
  }

  const targets = Array.isArray(opts.files) ? opts.files : defaultTargets;
  const results = [];
  const seen = new Set();

  for (const target of targets) {
    if (!target?.filePath) continue;
    const norm = normalizeFsPath(target.filePath);
    if (seen.has(norm)) continue;
    seen.add(norm);

    if (isProtectedAuthFile(target.filePath)) continue;

    const st = statSafe(target.filePath);
    if (!st || !st.isFile()) continue;

    if (st.size > maxBytes) {
      const limitLabel = formatLimitBytes(maxBytes);
      results.push({
        filePath: target.filePath,
        harness: target.harness || 'unknown',
        format: String(target.format || 'json').toLowerCase(),
        status: 'skipped',
        valid: null,
        sizeBytes: st.size,
        maxBytes,
        errorLine: null,
        errorMessage: `Skipped (>${limitLabel} validation limit)`,
      });
      continue;
    }

    let raw;
    try {
      raw = fs.readFileSync(target.filePath, 'utf8');
    } catch {
      results.push({
        filePath: target.filePath,
        harness: target.harness || 'unknown',
        format: String(target.format || 'json').toLowerCase(),
        status: 'unreadable',
        valid: null,
        errorLine: null,
        errorMessage: 'Unable to read config file',
      });
      continue;
    }

    const fmt = String(target.format || 'json').toLowerCase();
    let res;
    if (fmt === 'json') {
      res = validateJsonOrJsonc(raw, false);
    } else if (fmt === 'jsonc') {
      res = validateJsonOrJsonc(raw, true);
    } else if (fmt === 'toml') {
      res = validateTomlSyntax(raw);
    } else if (fmt === 'yaml' || fmt === 'yml') {
      res = validateYamlSyntax(raw);
    } else {
      res = { valid: true, errorLine: null, errorMessage: null };
    }

    results.push({
      filePath: target.filePath,
      harness: target.harness || 'unknown',
      format: fmt,
      status: res.valid ? 'valid' : 'invalid',
      valid: Boolean(res.valid),
      errorLine: res.errorLine ?? null,
      errorMessage: res.errorMessage ?? null,
    });
  }

  return results;
}

/**
 * Inspect ecosystem scan results for broken MCP servers, broken LSP binaries, and off-PATH LSP directories.
 */
export function checkEcosystemHealth(ecosystem) {
  const items = [];
  const brokenMcps = [];
  const brokenLsps = [];
  const offPathLsps = [];
  const brokenHooks = [];
  const duplicateSkills = [];

  if (!ecosystem || typeof ecosystem !== 'object') {
    return { items, brokenMcps, brokenLsps, offPathLsps, brokenHooks, duplicateSkills };
  }

  for (const s of ecosystem.mcpServers || []) {
    if (!s || typeof s !== 'object') continue;
    if (s.enabled === false || s.disabled === true || s.status === 'disabled') continue;
    const isBroken = Boolean(s.broken || s.commandMissing || s.urlMissing || s.status === 'broken');
    if (!isBroken) continue;
    brokenMcps.push(s);

    const sourceLabel = s.source || s.harnessId || 'unknown';
    const reason = s.urlMissing
      ? `MCP server "${s.name}" is configured with a remote transport (${s.transport || 'http'}) but has no endpoint URL.`
      : s.malformedCommand
        ? `MCP server "${s.name}" has a malformed command entry in ${sourceLabel} config.`
        : `MCP server "${s.name}" command (${s.command || 'missing'}) was not found on PATH.`;

    items.push({
      key: `mcp-broken:${s.harnessId || sourceLabel}:${s.projectPath ? `${s.projectPath}:` : ''}${s.name}`,
      kind: 'mcp-broken',
      severity: 'error',
      title: `MCP ${s.name} (${sourceLabel})`,
      subtitle: s.urlMissing ? 'missing URL' : 'missing bin',
      detail: reason,
      harness: s.harnessId || sourceLabel,
      path: s.configPath || null,
      sizeBytes: 0,
      mcp: s,
      discoverQuery: s.name,
      actions: ['open-config', 'preview', 'discover'],
    });
  }

  for (const l of ecosystem.lsps || []) {
    if (!l || typeof l !== 'object') continue;
    const isBroken = Boolean(l.broken || l.status === 'broken');
    if (isBroken) {
      brokenLsps.push(l);
      const discoverQuery =
        l.command && l.command !== '(unparsed command)' ? l.command : l.name;
      items.push({
        key: `lsp-broken:${l.id || l.name}`,
        kind: 'lsp-broken',
        severity: 'error',
        title: `LSP ${l.name}`,
        subtitle: 'missing bin',
        detail: `Configured LSP binary (${l.command || l.name}) is missing or not executable (${l.source || 'config'}).`,
        harness: Array.isArray(l.configuredIn) && l.configuredIn[0] ? l.configuredIn[0] : null,
        path: l.configPath || l.path || null,
        sizeBytes: 0,
        lsp: l,
        discoverQuery,
        actions: ['discover', 'open-config', 'preview'],
      });
    } else if (!l.inPath && !l.workspaceRelative && l.path) {
      offPathLsps.push(l);
      const addPathDir = path.dirname(l.path);
      const discoverQuery = l.command || l.name;
      items.push({
        key: `lsp-off-path:${l.id || l.name}`,
        kind: 'lsp-off-path',
        severity: 'warn',
        title: `LSP ${l.name} off PATH`,
        subtitle: 'off PATH',
        detail: `Installed at ${l.path}, but ${addPathDir} is not in PATH.`,
        harness: Array.isArray(l.configuredIn) && l.configuredIn[0] ? l.configuredIn[0] : null,
        path: l.path,
        sizeBytes: 0,
        lsp: l,
        addPathDir,
        discoverQuery,
        actions: ['add-path', 'discover'],
      });
    }
  }

  const duplicateHookGroups = new Map();
  for (const h of ecosystem.hooks || []) {
    if (!h || typeof h !== 'object') continue;
    if (h.enabled === false || h.disabled === true || h.status === 'disabled') continue;
    const isBroken = Boolean(h.broken || h.status === 'broken');
    if (isBroken) {
      brokenHooks.push(h);
      const harnessLabel = h.harness || h.harnessId || 'unknown';
      const issueText = h.issue || 'Hook script is missing, invalid, or not executable.';
      items.push({
        key: `hook-broken:${h.id || `${harnessLabel}:${h.name}`}`,
        kind: 'hook-broken',
        severity: 'error',
        title: `Hook ${h.name || h.event || 'unnamed'} (${harnessLabel})`,
        subtitle: /not executable/i.test(issueText)
          ? 'not executable'
          : /invalid|parse|json|toml/i.test(issueText)
            ? 'invalid config'
            : 'broken hook',
        detail: `${issueText}${h.command ? ` — ${h.command}` : ''}`,
        harness: harnessLabel,
        path: h.path || null,
        sizeBytes: 0,
        hook: h,
        actions: h.path ? ['open-config', 'preview'] : [],
      });
    } else if (h.duplicateStatus === 'identical' && Array.isArray(h.paths) && h.paths.length > 1) {
      const harnessLabel = h.harness || h.harnessId || 'unknown';
      const locMap = new Map();
      for (const rawP of [...h.paths, ...(h.path ? [h.path] : [])]) {
        if (typeof rawP !== 'string' || !rawP) continue;
        const norm = normalizeFsPath(rawP);
        if (!norm || locMap.has(norm)) continue;
        locMap.set(norm, rawP);
      }
      if (locMap.size <= 1) continue;

      const hashes = Array.isArray(h.copyHashes)
        ? [...new Set(h.copyHashes.map((c) => c?.hash).filter((x) => typeof x === 'string' && x.length > 0))].sort()
        : [];
      const contentSig =
        hashes.length > 0
          ? `hash:${hashes.join(',')}`
          : typeof h.command === 'string' && h.command
            ? `cmd:${h.command}`
            : '';
      const sortedNormPaths = [...locMap.keys()].sort().join('\0');
      const groupKey = `${harnessLabel}\0${h.kind || 'hook'}\0${h.event || ''}\0${String(h.name || '').toLowerCase()}\0${contentSig}\0${sortedNormPaths}`;

      let group = duplicateHookGroups.get(groupKey);
      if (!group) {
        group = { representative: h, harnessLabel, locations: new Map() };
        duplicateHookGroups.set(groupKey, group);
      }
      for (const [norm, rawP] of locMap.entries()) {
        if (!group.locations.has(norm)) group.locations.set(norm, rawP);
      }
    }
  }

  const usedHookDupKeys = new Set();
  for (const group of duplicateHookGroups.values()) {
    const h = group.representative;
    const locations = [...group.locations.values()];
    if (locations.length <= 1) continue;
    const primaryPath = h.path || locations[0] || null;
    const baseKey = `hook-dup:${h.id || `${group.harnessLabel}:${h.name}`}`;
    let key = baseKey;
    let suffix = 2;
    while (usedHookDupKeys.has(key)) {
      key = `${baseKey}:${suffix++}`;
    }
    usedHookDupKeys.add(key);
    items.push({
      key,
      kind: 'hook-duplicate',
      severity: 'warn',
      title: `Hook ${h.name || h.event || 'unnamed'} (identical duplicate)`,
      subtitle: 'identical',
      detail: `Identical hook defined in ${locations.length} locations (${locations.join(', ')}).`,
      harness: group.harnessLabel,
      path: primaryPath,
      paths: locations,
      sizeBytes: 0,
      hook: { ...h, paths: locations },
      actions: primaryPath ? ['open-config', 'preview'] : [],
    });
  }

  for (const sk of ecosystem.skills || []) {
    if (!sk || typeof sk !== 'object') continue;
    const paths = Array.isArray(sk.paths) ? sk.paths : [];
    const scopes = Array.isArray(sk.scopes) ? sk.scopes : [];
    if (paths.length < 2 && scopes.length < 2) continue;

    // Distinguish symlink-shared skills resolving to the same canonical realpath from redundant physical copies.
    const distinctPhysical = new Set();
    if (Array.isArray(sk.copyHashes) && sk.copyHashes.length > 0) {
      for (const rec of sk.copyHashes) {
        const candidate = rec?.realPath || (rec?.path ? realpathSafe(rec.path) || rec.path : null);
        if (candidate) distinctPhysical.add(normalizeFsPath(candidate));
      }
    } else if (paths.length > 0) {
      for (const p of paths) {
        const candidate = realpathSafe(p) || p;
        if (candidate) distinctPhysical.add(normalizeFsPath(candidate));
      }
    }
    const physicalCount =
      typeof sk.physicalCopyCount === 'number'
        ? sk.physicalCopyCount
        : distinctPhysical.size > 0
          ? distinctPhysical.size
          : Math.max(paths.length, scopes.length);
    if (physicalCount < 2) continue;

    const status = sk.duplicateStatus || (sk.isDuplicate ? 'identical' : null);
    if (status === 'identical') {
      duplicateSkills.push(sk);
      items.push({
        key: `skill-dup:${sk.name}`,
        kind: 'skill-duplicate',
        severity: 'warn',
        title: `Skill ${sk.name} (identical duplicate)`,
        subtitle: 'identical',
        detail: `Matching SKILL.md across ${physicalCount} physical copies (${scopes.join(', ')}) — check companion files before deduplicating.`,
        harness: null,
        path: paths[0] || null,
        sizeBytes: 0,
        skill: sk,
        actions: paths[0] ? ['preview'] : [],
      });
    } else if (status === 'override') {
      duplicateSkills.push(sk);
      items.push({
        key: `skill-override:${sk.name}`,
        kind: 'skill-override',
        severity: 'info',
        title: `Skill ${sk.name} (customized override)`,
        subtitle: 'override (modified)',
        detail: `Customized local override across ${Math.max(paths.length, scopes.length)} scopes (${scopes.join(', ')}) — press [v] in Ecosystem or run \`hm skills --diff ${sk.name}\`.`,
        harness: null,
        path: paths[0] || null,
        sizeBytes: 0,
        skill: sk,
        actions: paths[0] ? ['preview'] : [],
      });
    }
  }

  return { items, brokenMcps, brokenLsps, offPathLsps, brokenHooks, duplicateSkills };
}

function isPathInsideDir(childPath, dirPath) {
  const normChild = normalizeFsPath(childPath);
  const normDir = normalizeFsPath(dirPath);
  if (!normChild || !normDir) return false;
  if (normChild === normDir) return true;
  const sep = normDir.endsWith(path.sep) ? '' : path.sep;
  return normChild.startsWith(normDir + sep);
}

function hasNoSymlinkUpToRoot(leafDir, trustedRoot) {
  const normRoot = normalizeFsPath(trustedRoot);
  let cur = path.resolve(leafDir);
  let guard = 0;
  while (guard++ < 64) {
    const st = lstatSafe(cur);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
    if (normalizeFsPath(cur) === normRoot) return true;
    const next = path.dirname(cur);
    if (next === cur) return false;
    cur = next;
  }
  return false;
}

function getTrustedHarnessOwnedDirs(harnessId, opts = {}) {
  const env = opts.env || process.env;
  const home = opts.homeDir || os.homedir();
  const localAppData =
    opts.localAppDataDir ||
    (opts.homeDir ? path.join(home, 'AppData', 'Local') : env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'));
  const appData =
    opts.appDataDir ||
    (opts.homeDir ? path.join(home, 'AppData', 'Roaming') : env.APPDATA || path.join(home, 'AppData', 'Roaming'));
  const xdgDataHome = opts.xdgDataHome || (opts.homeDir ? path.join(home, '.local', 'share') : env.XDG_DATA_HOME || path.join(home, '.local', 'share'));
  const xdgCacheHome = opts.xdgCacheHome || (opts.homeDir ? path.join(home, '.cache') : env.XDG_CACHE_HOME || path.join(home, '.cache'));
  const xdgConfigHome = opts.xdgConfigHome || (opts.homeDir ? path.join(home, '.config') : env.XDG_CONFIG_HOME || path.join(home, '.config'));

  const names = HARNESS_OWNED_DIR_ALIASES.get(harnessId) || [harnessId];
  const dirs = [];
  const seen = new Set();
  const addDir = (d) => {
    if (!d) return;
    const norm = normalizeFsPath(d);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    dirs.push(path.resolve(d));
  };

  // Under homeDir: only dot-prefixed harness-owned directories (e.g. ~/.hermes, ~/.claude)
  for (const name of names) {
    addDir(path.join(home, `.${name}`));
  }

  // Under platform app/XDG roots: harness-named or dot-prefixed subdirectories
  const containerRoots = [
    localAppData,
    appData,
    xdgDataHome,
    xdgCacheHome,
    xdgConfigHome,
    path.join(home, 'Library', 'Caches'),
    path.join(home, 'Library', 'Application Support'),
  ];
  for (const root of containerRoots) {
    if (!root) continue;
    for (const name of names) {
      addDir(path.join(root, name));
      addDir(path.join(root, `.${name}`));
    }
  }

  return dirs;
}

/**
 * Verify that `lockPath` is a trusted stale lockfile owned by a built-in (non-custom) harness:
 * - Built-in cataloged harness (`!harness.custom` and `BUILTIN_HARNESS_IDS.has(harness.id)`)
 * - Filename ends in `.lock` or `lock` and is not a protected auth file
 * - Regular non-symlink file with non-symlink parent directory (and no symlink ancestors up to the owned root)
 * - Located inside a known harness-owned directory under homeDir / LOCALAPPDATA / XDG_DATA_HOME / XDG_CACHE_HOME / XDG_CONFIG_HOME
 */
export function isTrustedStaleLockPath(harness, lockPath, opts = {}) {
  if (!harness || typeof harness !== 'object' || harness.custom) return false;
  const harnessId = typeof harness.id === 'string' ? harness.id.trim() : '';
  if (!harnessId || !BUILTIN_HARNESS_IDS.has(harnessId)) return false;

  if (typeof lockPath !== 'string') return false;
  const trimmed = lockPath.trim();
  if (!trimmed || trimmed.includes('\0')) return false;

  const resolved = path.resolve(trimmed);
  if (isProtectedAuthFile(resolved)) return false;

  const baseName = path.basename(resolved);
  if (!LOCKFILE_NAME_RE.test(baseName)) return false;

  const lst = lstatSafe(resolved);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;

  const parentDir = path.dirname(resolved);
  const parentLst = lstatSafe(parentDir);
  if (!parentLst || parentLst.isSymbolicLink() || !parentLst.isDirectory()) return false;

  const realParent = realpathSafe(parentDir);
  if (!realParent) return false;

  const ownedRoots = getTrustedHarnessOwnedDirs(harnessId, opts);
  for (const root of ownedRoots) {
    if (!isPathInsideDir(parentDir, root)) continue;
    if (!hasNoSymlinkUpToRoot(parentDir, root)) continue;
    const realRoot = realpathSafe(root);
    if (!realRoot || !isPathInsideDir(realParent, realRoot)) continue;
    return true;
  }

  return false;
}

/**
 * Flag harnesses exceeding the cache/disk bloat threshold and harnesses with lingering stale lockfiles.
 * Stale lockfiles are verified via `isTrustedStaleLockPath` to be owned by a built-in harness and non-symlink regular files.
 */
export function checkCacheAndLocks(harnesses, opts = {}) {
  const { thresholdBytes = DEFAULT_CACHE_BLOAT_BYTES } = opts || {};
  const items = [];
  const cacheBloat = [];
  const staleLocks = [];
  const limit = Number.isFinite(thresholdBytes) && thresholdBytes > 0 ? thresholdBytes : DEFAULT_CACHE_BLOAT_BYTES;

  for (const h of harnesses || []) {
    if (!h || typeof h !== 'object') continue;
    const cacheBytes = Number(h.cacheBytes || 0);
    const dataBytes = Number(h.dataBytes || 0);
    const diskBytes = Number(h.diskBytes || 0);
    const reclaimableCacheBytes = Math.max(cacheBytes, diskBytes);
    const isReclaimableCacheBloat = reclaimableCacheBytes > limit;
    const isDataFootprintBloat = !isReclaimableCacheBloat && dataBytes > limit;
    const bloatBytes = isReclaimableCacheBloat ? reclaimableCacheBytes : dataBytes;

    if (isReclaimableCacheBloat || isDataFootprintBloat) {
      const cacheDirs = isReclaimableCacheBloat && Array.isArray(h.cacheDirs) ? [...h.cacheDirs] : [];
      const canPrune = isReclaimableCacheBloat && cacheDirs.length > 0;
      const record = {
        harnessId: h.id,
        harnessName: h.name || h.id,
        sizeBytes: bloatBytes,
        cacheBytes,
        dataBytes,
        thresholdBytes: limit,
        cacheDirs,
        canPrune,
      };
      cacheBloat.push(record);
      items.push({
        key: `cache-bloat:${h.id}`,
        kind: 'cache-bloat',
        severity: 'warn',
        title: isReclaimableCacheBloat
          ? `${h.name || h.id} cache bloat`
          : `${h.name || h.id} large data footprint`,
        subtitle: formatBytes(bloatBytes),
        detail: isReclaimableCacheBloat
          ? `Cache footprint (${formatBytes(bloatBytes)}) exceeds ${formatBytes(limit)} threshold.${canPrune ? ` ${cacheDirs.length} cache director${cacheDirs.length === 1 ? 'y' : 'ies'} can be safely pruned.` : ''}`
          : (() => {
              const isMultiDataDir = Array.isArray(h.dataDirs) && h.dataDirs.length > 1;
              return `${isMultiDataDir ? 'Combined data directories' : 'Data directory'} (${formatBytes(bloatBytes)}) ${isMultiDataDir ? 'exceed' : 'exceeds'} ${formatBytes(limit)} threshold (reclaimable cache: ${formatBytes(cacheBytes)}). Inspect before removing session/config files.`;
            })(),
        harness: h,
        path: isReclaimableCacheBloat
          ? (cacheDirs[0] || null)
          : (Array.isArray(h.dataDirs) && h.dataDirs[0]) || null,
        sizeBytes: bloatBytes,
        cacheDirs,
        pruneTarget: {
          harnessId: h.id,
          harness: h,
          cacheDirs,
          canPrune,
        },
        actions: canPrune ? ['prune-cache'] : ['open-path'],
      });
    }

    if (!h.custom && typeof h.staleLockPath === 'string' && h.staleLockPath.trim()) {
      const lockPath = h.staleLockPath.trim();
      if (isTrustedStaleLockPath(h, lockPath, opts)) {
        const lst = lstatSafe(lockPath);
        if (lst && !lst.isSymbolicLink() && lst.isFile()) {
          const record = {
            harnessId: h.id,
            harnessName: h.name || h.id,
            path: lockPath,
            sizeBytes: lst.size,
          };
          staleLocks.push(record);
          items.push({
            key: `stale-lock:${h.id}:${lockPath}`,
            kind: 'stale-lock',
            severity: 'warn',
            title: `${h.name || h.id} stale lockfile`,
            subtitle: formatBytes(lst.size),
            detail: `Lingering lockfile (${path.basename(lockPath)}) detected on disk. Safe to remove if ${h.name || h.id} is not running.`,
            harness: h,
            path: lockPath,
            sizeBytes: lst.size,
            removeLockTarget: {
              harnessId: h.id,
              path: lockPath,
              isRegularFile: true,
              isSymlink: false,
            },
            actions: ['remove-lock'],
          });
        }
      }
    }
  }

  return { items, cacheBloat, staleLocks };
}

/**
 * Inspect PATH entries for dead directories & duplicate entries, and verify core toolchain availability
 * using pure filesystem lookup (zero subprocess spawns).
 * On Windows, skips WSL UNC paths (e.g. \\wsl.localhost\... or \\wsl$\...) before any fs.statSync call
 * so stopped WSL2 distributions are never woken.
 */
export function checkPathAndToolchains(opts = {}) {
  const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
  const isMac = opts.platform ? opts.platform === 'darwin' : IS_MAC;
  const delimiter = opts.delimiter || (isWin ? ';' : ':');
  const env = opts.env || process.env;
  const rawPath =
    opts.pathEnv !== undefined
      ? String(opts.pathEnv || '')
      : String(env.PATH || env.Path || '');

  const rawEntries = rawPath
    .split(delimiter)
    .map((p) => p.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);

  const seen = new Set();
  const validDirs = [];
  const deadDirs = [];
  const duplicates = [];
  const unprobedDirs = [];

  for (const dir of rawEntries) {
    if (isWin && isWslUncPath(dir)) {
      const normWsl = dir.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      if (seen.has(normWsl)) {
        duplicates.push(dir);
        continue;
      }
      seen.add(normWsl);
      unprobedDirs.push(dir);
      continue;
    }

    let norm;
    try {
      norm = path.resolve(dir);
    } catch {
      norm = dir;
    }
    norm = norm.length > 1 ? norm.replace(/[\\/]+$/, '') : norm;
    if (isWin) norm = norm.toLowerCase();

    if (seen.has(norm)) {
      duplicates.push(dir);
      continue;
    }
    seen.add(norm);

    const st = statSafe(dir);
    if (st && st.isDirectory()) {
      validDirs.push(dir);
    } else if (isMac && isMacCryptexPath(dir)) {
      // Default macOS Cryptex bootstrap PATH entries injected by path_helper are expected to be absent
      // on many macOS 13+ installs; ignore them rather than flagging as dead user PATH entries.
      continue;
    } else {
      deadDirs.push(dir);
    }
  }

  const winExts = isWin ? getWinPathExts(opts.pathExt ?? env.PATHEXT) : [''];
  const toolNames = Array.isArray(opts.toolchains) ? opts.toolchains : CORE_TOOLCHAINS;
  const toolchains = toolNames.map((name) => {
    const resolvedPath = findToolInDirsPure(name, validDirs, isWin, winExts);
    return {
      name,
      available: Boolean(resolvedPath),
      path: resolvedPath,
      essential: ESSENTIAL_TOOLCHAINS.has(name),
    };
  });

  const items = [];
  if (deadDirs.length > 0) {
    items.push({
      key: 'path-hygiene:dead',
      kind: 'path-hygiene',
      severity: 'warn',
      title: `PATH has ${deadDirs.length} dead director${deadDirs.length === 1 ? 'y' : 'ies'}`,
      subtitle: `${deadDirs.length} dead`,
      detail: `${deadDirs.length} PATH entr${deadDirs.length === 1 ? 'y does' : 'ies do'} not exist on disk (e.g. ${deadDirs[0]}).`,
      harness: null,
      path: deadDirs[0],
      sizeBytes: 0,
      dirs: deadDirs,
      hygieneKind: 'dead',
      actions: [],
    });
  }

  if (duplicates.length > 0) {
    items.push({
      key: 'path-hygiene:duplicates',
      kind: 'path-hygiene',
      severity: 'info',
      title: `PATH has ${duplicates.length} duplicate entr${duplicates.length === 1 ? 'y' : 'ies'}`,
      subtitle: `${duplicates.length} dupes`,
      detail: `${duplicates.length} duplicate director${duplicates.length === 1 ? 'y appears' : 'ies appear'} multiple times in PATH (e.g. ${duplicates[0]}).`,
      harness: null,
      path: duplicates[0],
      sizeBytes: 0,
      dirs: duplicates,
      hygieneKind: 'duplicates',
      actions: [],
    });
  }

  if (unprobedDirs.length > 0) {
    items.push({
      key: 'path-hygiene:wsl-skipped',
      kind: 'path-hygiene',
      severity: 'info',
      title: `PATH has ${unprobedDirs.length} unprobed WSL UNC entr${unprobedDirs.length === 1 ? 'y' : 'ies'}`,
      subtitle: `${unprobedDirs.length} skipped`,
      detail: `Skipped ${unprobedDirs.length} WSL UNC PATH entr${unprobedDirs.length === 1 ? 'y' : 'ies'} to avoid waking stopped WSL2 distributions.`,
      harness: null,
      path: unprobedDirs[0],
      sizeBytes: 0,
      dirs: unprobedDirs,
      hygieneKind: 'skipped-wsl',
      actions: [],
    });
  }

  for (const t of toolchains) {
    if (!t.available) {
      items.push({
        key: `toolchain:${t.name}`,
        kind: 'toolchain',
        severity: t.essential ? 'warn' : 'info',
        title: `Toolchain missing: ${t.name}`,
        subtitle: t.essential ? 'core' : 'optional',
        detail: `${t.name} executable was not found on PATH.`,
        harness: null,
        path: null,
        sizeBytes: 0,
        toolchain: t,
        actions: [],
      });
    }
  }

  return {
    pathHygiene: {
      totalEntries: rawEntries.length,
      validDirs,
      deadDirs,
      duplicates,
      unprobedDirs,
    },
    toolchains,
    items,
  };
}

function hasNonEmptyEnvVar(env, varName) {
  if (!env || typeof env !== 'object') return false;
  const val = env[varName];
  return typeof val === 'string' && val.trim().length > 0;
}

/**
 * Zero-leak auth presence check.
 * Reports strictly boolean `present` / `missing` for expected auth files and standard API key env vars
 * without ever reading, storing, or printing any secret value.
 */
export function checkAuthPresence(harnesses = [], ecosystem = null, opts = {}) {
  const env = opts.env || process.env;

  const envVars = STANDARD_AUTH_ENV_VARS.map((spec) => {
    const present = hasNonEmptyEnvVar(env, spec.name);
    return {
      name: spec.name,
      harnessId: spec.harnessId,
      label: spec.label,
      present,
      status: present ? 'present' : 'missing',
    };
  });

  const configById = new Map();
  for (const cfg of ecosystem?.configs || []) {
    if (cfg?.id) configById.set(cfg.id, cfg);
  }

  const installedHarnesses = (harnesses || []).filter((h) => h && h.installed);
  const authHarnesses = [];
  const items = [];

  for (const h of installedHarnesses) {
    const cfg = configById.get(h.id) || null;
    const expectedEnvNames = HARNESS_ENV_VAR_MAP.get(h.id) || [];
    const declaresAuthFile = Array.isArray(cfg?.configFiles)
      ? cfg.configFiles.some((f) => Boolean(f?.isAuth))
      : Boolean(cfg?.hasAuth || cfg?.primaryIsAuth);
    const expectsAuth = declaresAuthFile || expectedEnvNames.length > 0;
    const hasAuthFile = Boolean(cfg?.hasAuth);
    const presentEnvNames = expectedEnvNames.filter((name) => hasNonEmptyEnvVar(env, name));
    const hasEnvKey = presentEnvNames.length > 0;
    const present = hasAuthFile || hasEnvKey;

    const sources = [];
    if (hasAuthFile) sources.push('auth file');
    for (const name of presentEnvNames) sources.push(name);

    const status = present ? 'present' : expectsAuth ? 'missing' : 'n/a';

    const record = {
      id: h.id,
      name: h.name || h.id,
      present,
      status,
      hasAuthFile,
      hasEnvKey,
      expectedEnvVars: expectedEnvNames,
      sources,
    };
    authHarnesses.push(record);

    if (!present && expectsAuth) {
      const hint = expectedEnvNames.length > 0
        ? `Expected auth file or env var (${expectedEnvNames.join(' / ')}).`
        : 'Expected harness auth file was not found.';
      items.push({
        key: `auth:${h.id}`,
        kind: 'auth',
        severity: 'info',
        title: `${h.name || h.id} auth missing`,
        subtitle: 'missing',
        detail: `No authentication detected for ${h.name || h.id}. ${hint}`,
        harness: h,
        path: null,
        sizeBytes: 0,
        auth: record,
        actions: [],
      });
    }
  }

  return { harnesses: authHarnesses, envVars, items };
}

/**
 * Return installed harnesses that declare a native `doctorAction` command (e.g. `claude doctor`, `goose info -v`).
 */
export function getBatchNativeDoctorTargets(harnesses = []) {
  const targets = [];
  for (const h of harnesses || []) {
    if (!h || !h.installed || !Boolean(h.doctorAction?.cmd)) continue;
    const args = Array.isArray(h.doctorAction.args) ? h.doctorAction.args : [];
    const doctorAction = {
      label: h.doctorAction.label || [h.doctorAction.cmd, ...args].join(' '),
      cmd: h.doctorAction.cmd,
      args,
    };
    targets.push({
      id: h.id,
      name: h.name || h.id,
      doctorAction,
      harness: h,
    });
  }
  return targets;
}

/**
 * Unified Diagnostics Collector combining harness install health, config syntax,
 * ecosystem MCP/LSP health, cache bloat, stale lockfiles, PATH hygiene, toolchains, and auth presence.
 */
export function runDoctorDiagnostics({
  harnesses = [],
  artifacts = [],
  ecosystem = null,
  desktopInfo = null,
  detectDesktopApps = false,
  homeDir,
  localAppDataDir,
  pathEnv,
  pathExt,
  env,
  platform,
  cacheThresholdBytes = DEFAULT_CACHE_BLOAT_BYTES,
  configFiles,
} = {}) {
  const items = [];

  // 1. Existing harness health checks
  for (const h of harnesses || []) {
    if (!h || typeof h !== 'object') continue;
    if (h.health === 'needs-repair') {
      items.push({
        key: `repair:${h.id}`,
        kind: 'repair',
        severity: 'error',
        title: `${h.name || h.id} needs repair`,
        subtitle: h.repairAction?.label || 'manual',
        detail: h.healthNote || 'Run repair command',
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
        actions: ['repair', ...(h.doctorAction ? ['native-doctor'] : [])],
      });
    }
    if (h.installed && !h.inPath && h.addToPathAction) {
      const addPathDir = h.activeDir || h.addToPathAction.dir || (h.activePath ? path.dirname(h.activePath) : null);
      items.push({
        key: `path:${h.id}`,
        kind: 'path',
        severity: 'warn',
        title: `${h.name || h.id} missing from PATH`,
        subtitle: 'off PATH',
        detail: addPathDir || h.activePath || 'Binary directory is missing from PATH',
        harness: h,
        path: h.activePath || addPathDir || null,
        addPathDir,
        sizeBytes: 0,
        actions: ['add-path'],
      });
    }
    if (h.installed && Array.isArray(h.duplicates) && h.duplicates.length > 0) {
      for (const d of h.duplicates) {
        items.push({
          key: `dup:${h.id}:${d.path}`,
          kind: 'duplicate',
          severity: 'warn',
          title: `${h.name || h.id} · ${d.source}`,
          subtitle: d.sizeBytes ? formatBytes(d.sizeBytes) : d.reason || 'duplicate',
          detail: `${d.reason || 'duplicate install'} — ${d.path}${d.version ? ` (v${d.version})` : ''}`,
          harness: h,
          duplicate: d,
          path: d.path || null,
          sizeBytes: Number(d.sizeBytes || 0),
          actions: ['dedupe', 'remove-dup'],
        });
      }
    }
    if (h.installed && h.archMismatch) {
      const isIncompatible = h.archStatus === 'incompatible';
      items.push({
        key: `arch:${h.id}`,
        kind: 'arch',
        severity: isIncompatible ? 'error' : 'warn',
        title: `${h.name || h.id} · ${h.arch} on ${h.hostArch}`,
        subtitle: isIncompatible
          ? 'incompatible'
          : h.fixArchAction?.available
            ? 'fixable'
            : 'emulated',
        detail:
          h.archNote ||
          (isIncompatible
            ? `Incompatible ${h.arch} binary cannot run on ${h.hostArch} host`
            : `Running ${h.arch} binary on ${h.hostArch} host`),
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
        actions: h.fixArchAction?.cmd ? ['fix-arch'] : [],
      });
    }
    if (h.shimOnly) {
      items.push({
        key: `shim:${h.id}`,
        kind: 'shim',
        severity: 'info',
        title: `${h.name || h.id} (VS Code shim)`,
        subtitle: 'not installed',
        detail: h.activePath || 'Shim only',
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
        actions: [],
      });
    }
  }

  if (detectDesktopApps) {
    for (const app of desktopInfo?.installed || []) {
      if (app?.archMismatch) {
        const isIncompatible = app.archStatus === 'incompatible';
        items.push({
          key: `arch-app:${app.id}`,
          kind: 'arch',
          severity: isIncompatible ? 'error' : 'warn',
          title: `${app.name} · ${app.arch} on ${app.hostArch}`,
          subtitle: isIncompatible ? 'incompatible' : 'emulated',
          detail: isIncompatible
            ? `Desktop app binary (${app.arch}) is incompatible with ${app.hostArch} host`
            : app.arm64Note || `Desktop app is ${app.arch} on ${app.hostArch} host`,
          harness: null,
          desktopApp: app,
          path: app.installPath || null,
          sizeBytes: 0,
          actions: [],
        });
      }
    }
  }

  for (const a of artifacts || []) {
    if (!a || typeof a !== 'object') continue;
    items.push({
      key: `art:${a.path}`,
      kind: 'artifact',
      severity: a.type === 'broken-dir' ? 'warn' : 'info',
      title: a.name || path.basename(a.path || 'artifact'),
      subtitle: formatBytes(a.sizeBytes || 0),
      detail: a.path || '',
      harness: null,
      artifact: a,
      path: a.path || null,
      sizeBytes: Number(a.sizeBytes || 0),
      actions: ['clean-artifact'],
    });
  }

  // 2. Config syntax validation
  const configSyntax = validateConfigSyntax({ homeDir, localAppDataDir, files: configFiles });
  for (const cfg of configSyntax) {
    if (cfg.valid === true) continue;
    const baseName = path.basename(cfg.filePath);
    if (cfg.status === 'skipped') {
      const limitLabel = formatLimitBytes(cfg.maxBytes || MAX_CONFIG_VALIDATION_BYTES);
      items.push({
        key: `config-syntax:${cfg.harness}:${cfg.filePath}`,
        kind: 'config-syntax',
        severity: 'info',
        title: `Skipped (>${limitLabel}): ${baseName} (${cfg.harness})`,
        subtitle: `>${limitLabel}`,
        detail: cfg.errorMessage || `Skipped (>${limitLabel} validation limit)`,
        harness: cfg.harness,
        path: cfg.filePath,
        sizeBytes: Number(cfg.sizeBytes || 0),
        configResult: cfg,
        actions: ['preview', 'open-config'],
      });
      continue;
    }
    if (cfg.status === 'unreadable') {
      items.push({
        key: `config-syntax:${cfg.harness}:${cfg.filePath}`,
        kind: 'config-syntax',
        severity: 'warn',
        title: `Unreadable ${cfg.format.toUpperCase()}: ${baseName} (${cfg.harness})`,
        subtitle: 'unreadable',
        detail: cfg.errorMessage || 'Unable to read config file',
        harness: cfg.harness,
        path: cfg.filePath,
        sizeBytes: 0,
        configResult: cfg,
        actions: ['open-config'],
      });
      continue;
    }
    items.push({
      key: `config-syntax:${cfg.harness}:${cfg.filePath}`,
      kind: 'config-syntax',
      severity: 'error',
      title: `Invalid ${cfg.format.toUpperCase()}: ${baseName} (${cfg.harness})`,
      subtitle: cfg.errorLine ? `line ${cfg.errorLine}` : cfg.format.toUpperCase(),
      detail: `${cfg.errorMessage || 'Syntax error'}${cfg.errorLine ? ` (line ${cfg.errorLine})` : ''}`,
      harness: cfg.harness,
      path: cfg.filePath,
      sizeBytes: 0,
      configResult: cfg,
      actions: ['preview', 'open-config'],
    });
  }

  // 3. Ecosystem health (MCP & LSP)
  const ecosystemHealth = checkEcosystemHealth(ecosystem);
  items.push(...ecosystemHealth.items);

  // 4. Cache bloat & stale lockfiles
  const cacheAndLocks = checkCacheAndLocks(harnesses, {
    thresholdBytes: cacheThresholdBytes,
    homeDir,
    localAppDataDir,
    env,
  });
  items.push(...cacheAndLocks.items);

  // 5. PATH hygiene & toolchain readiness
  const pathAndTools = checkPathAndToolchains({ pathEnv, pathExt, env, platform });
  items.push(...pathAndTools.items);

  // 6. Zero-leak auth presence
  const authPresence = checkAuthPresence(harnesses, ecosystem, { env });
  items.push(...authPresence.items);

  // Sort deterministically by severity, kind rank, then title
  items.sort((a, b) => {
    const sDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (sDiff !== 0) return sDiff;
    const kDiff = (KIND_RANK[a.kind] ?? 99) - (KIND_RANK[b.kind] ?? 99);
    if (kDiff !== 0) return kDiff;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });

  const byKind = {};
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const it of items) {
    if (it.severity === 'error') errors++;
    else if (it.severity === 'warn') warnings++;
    else info++;
    byKind[it.kind] = (byKind[it.kind] || 0) + 1;
  }

  const nativeDoctorTargets = getBatchNativeDoctorTargets(harnesses);
  const summary = {
    total: items.length,
    errors,
    warnings,
    info,
    configsChecked: configSyntax.filter((c) => c.valid !== null).length,
    configsInvalid: configSyntax.filter((c) => c.valid === false).length,
    configsSkipped: configSyntax.filter((c) => c.status === 'skipped' || c.status === 'unreadable').length,
    toolchainsReady: pathAndTools.toolchains.filter((t) => t.available).length,
    toolchainsTotal: pathAndTools.toolchains.length,
    deadPathDirs: pathAndTools.pathHygiene.deadDirs.length,
    duplicatePathDirs: pathAndTools.pathHygiene.duplicates.length,
    unprobedPathDirs: pathAndTools.pathHygiene.unprobedDirs.length,
    nativeDoctorTargets: nativeDoctorTargets.length,
    byKind,
  };

  return {
    items,
    summary,
    configSyntax,
    pathHygiene: pathAndTools.pathHygiene,
    toolchains: pathAndTools.toolchains,
    authPresence,
    nativeDoctorTargets,
  };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redact home directory prefixes and defense-in-depth secret-like tokens before sharing a report.
 */
export function redactReportText(text, homeDir = os.homedir()) {
  if (text === null || text === undefined) return '';
  let out = String(text);

  const homes = new Set();
  for (const candidate of [homeDir, os.homedir(), process.env.USERPROFILE, process.env.HOME]) {
    if (typeof candidate === 'string' && candidate.trim().length > 1) {
      const clean = candidate.trim().replace(/[\\/]+$/, '');
      homes.add(clean);
      homes.add(clean.replace(/\\/g, '/'));
      homes.add(clean.replace(/\//g, '\\'));
    }
  }

  // Sort longest first so more specific prefixes replace cleanly
  const sortedHomes = [...homes].sort((a, b) => b.length - a.length);
  for (const h of sortedHomes) {
    const flags = IS_WIN ? 'gi' : 'g';
    const re = new RegExp(escapeRegExp(h) + '(?=[\\\\/\\s"\'`)|,;:]|$)', flags);
    out = out.replace(re, '~');
  }

  // Defense-in-depth scrub for common token patterns if any ever appeared in an external note
  out = out
    .replace(/\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{16,})\b/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');

  return out;
}

function escapeMdCell(str) {
  return String(str ?? '').replace(/[\\|]/g, '\\$&').replace(/\r?\n/g, ' ');
}

/**
 * Build a clean, shareable, strictly redacted Markdown diagnostic summary (`hm doctor --report`).
 */
export function buildDoctorReport({
  appVersion = 'unknown',
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.version,
  homeDir = os.homedir(),
  harnesses = [],
  diagnostics = null,
} = {}) {
  const diag = diagnostics || runDoctorDiagnostics({ harnesses, homeDir });
  const r = (val) => redactReportText(val, homeDir);
  const lines = [];

  lines.push('# Harness Manager Diagnostic Report');
  lines.push('');
  lines.push(`- **hm version:** \`${escapeMdCell(appVersion)}\``);
  lines.push(`- **Platform:** \`${escapeMdCell(platform)}\` (\`${escapeMdCell(arch)}\`)`);
  lines.push(`- **Node.js:** \`${escapeMdCell(nodeVersion)}\``);
  lines.push(`- **Generated:** \`${new Date().toISOString()}\``);
  lines.push('');

  const s = diag.summary || {
    errors: 0,
    warnings: 0,
    info: 0,
    configsChecked: 0,
    configsInvalid: 0,
    toolchainsReady: 0,
    toolchainsTotal: 0,
    deadPathDirs: 0,
    duplicatePathDirs: 0,
  };
  lines.push('## Summary');
  lines.push('');
  lines.push(
    `- **Issues:** ${s.errors} error(s), ${s.warnings} warning(s), ${s.info} info`
  );
  const skippedCfgNote = s.configsSkipped > 0 ? `, ${s.configsSkipped} skipped` : '';
  lines.push(
    `- **Configs Validated:** ${s.configsChecked} (${s.configsInvalid} invalid${skippedCfgNote})`
  );
  lines.push(
    `- **Core Toolchains:** ${s.toolchainsReady}/${s.toolchainsTotal} ready`
  );
  lines.push(
    `- **PATH Hygiene:** ${s.deadPathDirs} dead dir(s), ${s.duplicatePathDirs} duplicate(s)`
  );
  lines.push('');

  // Installed harnesses table
  lines.push('## Installed Harnesses');
  lines.push('');
  const installed = (harnesses || []).filter((h) => h && h.installed);
  if (installed.length === 0) {
    lines.push('_No harnesses detected._');
  } else {
    lines.push('| Harness | Version | Health | Source | Arch | PATH |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const h of installed) {
      lines.push(
        `| ${escapeMdCell(h.name || h.id)} | ${escapeMdCell(h.installedVersion || '—')} | ${escapeMdCell(h.health || 'ok')} | ${escapeMdCell(r(h.source || '—'))} | ${escapeMdCell(h.arch || '—')} | ${h.inPath ? 'yes' : 'no'} |`
      );
    }
  }
  lines.push('');

  // Toolchain readiness table
  lines.push('## Toolchain Readiness');
  lines.push('');
  const toolchains = diag.toolchains || [];
  if (toolchains.length === 0) {
    lines.push('_Not checked._');
  } else {
    lines.push('| Tool | Status | Resolved Path |');
    lines.push('| --- | --- | --- |');
    for (const t of toolchains) {
      lines.push(
        `| \`${escapeMdCell(t.name)}\` | ${t.available ? 'ready' : 'missing'} | ${t.path ? `\`${escapeMdCell(r(t.path))}\`` : '—'} |`
      );
    }
  }
  lines.push('');

  // PATH hygiene
  lines.push('## PATH Hygiene');
  lines.push('');
  const ph = diag.pathHygiene || { totalEntries: 0, validDirs: [], deadDirs: [], duplicates: [], unprobedDirs: [] };
  lines.push(`- **Total Entries:** ${ph.totalEntries}`);
  lines.push(`- **Valid Directories:** ${ph.validDirs.length}`);
  lines.push(`- **Dead Directories:** ${ph.deadDirs.length}`);
  lines.push(`- **Duplicate Entries:** ${ph.duplicates.length}`);
  if (ph.unprobedDirs?.length > 0) {
    lines.push(`- **Unprobed WSL UNC Entries (skipped):** ${ph.unprobedDirs.length}`);
  }
  if (ph.deadDirs.length > 0) {
    lines.push('');
    lines.push('Dead PATH directories (redacted):');
    for (const d of ph.deadDirs.slice(0, 10)) {
      lines.push(`- \`${r(d)}\``);
    }
    if (ph.deadDirs.length > 10) {
      lines.push(`- _...and ${ph.deadDirs.length - 10} more_`);
    }
  }
  lines.push('');

  // Config syntax status
  lines.push('## Config Syntax');
  lines.push('');
  const cfgs = diag.configSyntax || [];
  if (cfgs.length === 0) {
    lines.push('_No harness config files found._');
  } else {
    lines.push('| File | Harness | Format | Status |');
    lines.push('| --- | --- | --- | --- |');
    for (const c of cfgs) {
      let status;
      if (c.valid === true) {
        status = 'valid';
      } else if (c.status === 'skipped') {
        status = c.errorMessage || 'Skipped (>512 KB)';
      } else if (c.status === 'unreadable') {
        status = `unreadable: ${c.errorMessage || 'unable to read config file'}`;
      } else {
        status = `invalid${c.errorLine ? ` (line ${c.errorLine})` : ''}: ${c.errorMessage || 'syntax error'}`;
      }
      lines.push(
        `| \`${escapeMdCell(r(c.filePath))}\` | ${escapeMdCell(c.harness)} | ${escapeMdCell(c.format)} | ${escapeMdCell(r(status))} |`
      );
    }
  }
  lines.push('');

  // Auth presence (strictly boolean)
  lines.push('## Auth Presence (Boolean Only)');
  lines.push('');
  const auth = diag.authPresence || { harnesses: [], envVars: [] };
  lines.push('| Target | Kind | Status |');
  lines.push('| --- | --- | --- |');
  for (const ev of auth.envVars || []) {
    lines.push(`| \`${escapeMdCell(ev.name)}\` | env | ${ev.present ? 'present' : 'missing'} |`);
  }
  for (const ah of auth.harnesses || []) {
    const srcNote = ah.sources?.length ? ` (${ah.sources.join(', ')})` : '';
    const statusText = ah.present
      ? `present${escapeMdCell(srcNote)}`
      : ah.status === 'n/a'
        ? 'n/a'
        : 'missing';
    lines.push(
      `| ${escapeMdCell(ah.name)} | harness | ${statusText} |`
    );
  }
  lines.push('');

  // Issue checklist
  lines.push('## Diagnostic Checklist');
  lines.push('');
  const items = diag.items || [];
  if (items.length === 0) {
    lines.push('- [x] All diagnostic checks passed with no issues.');
  } else {
    for (const it of items) {
      const tag = String(it.severity || 'info').toUpperCase();
      const title = r(it.title || it.kind);
      const detail = it.detail ? ` — ${r(it.detail)}` : '';
      lines.push(`- [ ] **[${tag}]** \`${it.kind}\` ${title}${detail}`);
    }
  }
  lines.push('');

  return lines.join('\n');
}

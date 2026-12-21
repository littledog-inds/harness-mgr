import os from 'node:os';
import {
  redactPemBlocks,
  redactStandaloneJwts,
  redactCliArgCredentials,
} from '../redaction.js';
import { parseJsoncSafe } from '../ecosystem/shared.js';
import {
  ALREADY_REDACTED_VALUE_RE,
  AUTH_BASIC_RE,
  AUTH_BEARER_RE,
  AUTH_HEADER_RE,
  COOKIE_HEADER_RE,
  ENV_OR_HEADER_CONTAINER_RE,
  INLINE_SECRET_ASSIGN_RE,
  NUMERIC_STRING_RE,
  QUERY_SECRET_ASSIGN_RE,
  SAFE_PLACEHOLDER_VALUE_RE,
  SCRIPT_LIKE_EXT_RE,
  SECRET_ENV_VAR_NAME_RE,
  SECRET_JSON_KEY_RE,
  SECRET_TOKEN_RE,
  TOKEN_COUNT_KEY_RE,
  URL_CANDIDATE_RE,
} from './constants.js';
import {
  RedactionRefusedError,
  YAML_BARE_REDACTED_RE,
  YAML_QUOTED_REDACTED_RE,
  isCredentialFlagValue,
  isValueTakingSecretFlag,
  normalizeSafePlaceholdersForScan,
  redactAssignUnlessSafe,
  redactFlagValue,
  redactSecretUrlOnly,
  redactTextLossless,
  replaceHomePrefix,
  scrubSecretsOnly,
  yamlLinesLookValid,
} from './redact-text.js';

// `"max_tokens": 1024`: a numeric token count in JSON text, masked before the raw-text secret scan.
const JSON_TOKEN_COUNT_RE =
  /("(?:[A-Za-z0-9_.-]*(?:max|min|num|total|input|output|context|completion|prompt|thinking|reasoning|budget|limit|count)[A-Za-z0-9_-]*tokens?)"\s*:\s*)(?:-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|"\s*-?[0-9]+(?:\.[0-9]+)?\s*")(?=\s*[,}\]\r\n]|\s*$)/gi;

/**
 * Recursively redact secret keys, sensitive env vars, headers, tokens, CLI flag/value pairs and
 * home paths in a parsed JSON value while keeping the output valid JSON.
 *
 * @param {any} value
 * @param {{ homeDir?: string, inEnvOrHeaders?: boolean }} opts
 * @returns {{ value: any, redacted: boolean }}
 */
function redactJsonValueRecursive(value, opts) {
  const { homeDir, inEnvOrHeaders = false } = opts;
  if (typeof value === 'string') {
    if (SAFE_PLACEHOLDER_VALUE_RE.test(value.trim())) {
      return { value, redacted: false };
    }
    // Secret-only scrub: `redactTextLossless` strips every URL query, which breaks non-secret
    // settings such as `https://mcp.example.com/sse?transport=sse`.
    const scrubbed = scrubSecretsOnly(replaceHomePrefix(value, homeDir));
    return { value: scrubbed, redacted: scrubbed !== value };
  }
  if (Array.isArray(value)) {
    let anyRedacted = false;
    let previousIsSecretFlag = '';
    const out = value.map((item) => {
      // `["--token", "secret"]`: the element after a secret-bearing flag is its value; redact the pair as a unit.
      if (previousIsSecretFlag && (typeof item === 'string' || typeof item === 'number')) {
        const flag = previousIsSecretFlag;
        previousIsSecretFlag = '';
        const text = String(item).trim();
        if (SAFE_PLACEHOLDER_VALUE_RE.test(text) || ALREADY_REDACTED_VALUE_RE.test(text)) return item;
        const replacement = redactFlagValue(flag, text);
        if (replacement !== null) {
          anyRedacted = true;
          return replacement;
        }
      }
      previousIsSecretFlag = typeof item === 'string' && isValueTakingSecretFlag(item.trim()) ? item.trim() : '';
      const res = redactJsonValueRecursive(item, { homeDir, inEnvOrHeaders: false });
      if (res.redacted) anyRedacted = true;
      return res.value;
    });
    return { value: out, redacted: anyRedacted };
  }
  if (value && typeof value === 'object') {
    let anyRedacted = false;
    /** @type {Record<string, any>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const childIsEnvOrHeaders = ENV_OR_HEADER_CONTAINER_RE.test(k);
      const isSecretKey =
        SECRET_JSON_KEY_RE.test(k) ||
        (inEnvOrHeaders && SECRET_ENV_VAR_NAME_RE.test(k));

      const isTokenCount =
        (typeof v === 'number' || (typeof v === 'string' && NUMERIC_STRING_RE.test(v))) && TOKEN_COUNT_KEY_RE.test(k);
      if (isTokenCount) {
        out[k] = v;
        continue;
      }
      if (isSecretKey && !isTokenCount && v !== null && v !== undefined && typeof v !== 'boolean') {
        if (typeof v === 'string' && SAFE_PLACEHOLDER_VALUE_RE.test(v.trim())) {
          out[k] = v;
        } else {
          out[k] = '[REDACTED]';
          anyRedacted = true;
        }
        continue;
      }

      const childRes = redactJsonValueRecursive(v, { homeDir, inEnvOrHeaders: childIsEnvOrHeaders });
      if (childRes.redacted) anyRedacted = true;
      out[k] = childRes.value;
    }
    return { value: out, redacted: anyRedacted };
  }
  return { value, redacted: false };
}

const TOML_KEY_SEG_SRC = `(?:"(?:[^"\\\\\\n]|\\\\.)*"|'[^'\\n]*'|[A-Za-z0-9_-]+)`;
const TOML_KEY_PATH_RE = new RegExp(`${TOML_KEY_SEG_SRC}(?:[ \\t]*\\.[ \\t]*${TOML_KEY_SEG_SRC})*`, 'y');
const TOML_KEY_SEG_RE = new RegExp(TOML_KEY_SEG_SRC, 'g');
const TOML_KEY_PATH_SRC = `${TOML_KEY_SEG_SRC}(?:[ \\t]*\\.[ \\t]*${TOML_KEY_SEG_SRC})*`;
// A header is `[key.path]` or `[[key.path]]`; quoted segments may contain `]` (`[projects."a]b"]`).
const TOML_HEADER_RE = new RegExp(
  `\\[\\[[ \\t]*(${TOML_KEY_PATH_SRC})[ \\t]*\\]\\]|\\[[ \\t]*(${TOML_KEY_PATH_SRC})[ \\t]*\\]`,
  'y'
);
const TOML_BARE_VALUE_RE = /[A-Za-z0-9_+\-.:]+(?: [0-9][0-9:.+\-Z]*)?/y;
const TOML_BARE_VALID_RE =
  /^(?:true|false|[+-]?(?:inf|nan)|[+-]?[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?|0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+|\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;
const TOML_BARE_NUMBER_RE = /^[+-]?(?:[0-9][0-9_]*(?:\.[0-9_]+)?(?:[eE][+-]?[0-9_]+)?|0x[0-9A-Fa-f_]+|0o[0-7_]+|0b[01_]+)$/;
const TOML_ENV_CONTAINER_RE = ENV_OR_HEADER_CONTAINER_RE;

/** @param {string} rawKeyPath @returns {string[]} */
function tomlKeySegments(rawKeyPath) {
  return (rawKeyPath.match(TOML_KEY_SEG_RE) || []).map((seg) => {
    if (seg.length >= 2 && seg[0] === "'" && seg.endsWith("'")) return seg.slice(1, -1);
    if (seg.length >= 2 && seg[0] === '"' && seg.endsWith('"')) {
      return seg.slice(1, -1).replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2})|(["\\/bfnrt]))/g, (m, u4, u8, x2, esc) => {
        if (u4) return String.fromCodePoint(parseInt(u4, 16));
        if (u8) {
          const cp = parseInt(u8, 16);
          return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
        }
        if (x2) return String.fromCodePoint(parseInt(x2, 16));
        const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        return map[esc] ?? m;
      });
    }
    return seg;
  });
}

/**
 * @typedef {{ src: string, len: number, out: string[], pos: number, homeDir?: string, keepBareScalars: boolean }} TomlWalkState
 */

/** @param {string} inner @param {string | undefined} homeDir */
function scrubTomlInner(inner, homeDir) {
  let v = replaceHomePrefix(inner, homeDir);
  v = redactPemBlocks(v);
  v = v.replace(URL_CANDIDATE_RE, redactSecretUrlOnly);
  v = v
    .replace(SECRET_TOKEN_RE, '[REDACTED]')
    .replace(AUTH_BEARER_RE, '$1[REDACTED]')
    .replace(AUTH_BASIC_RE, '$1[REDACTED]')
    .replace(AUTH_HEADER_RE, '$1[REDACTED]')
    .replace(COOKIE_HEADER_RE, '$1[REDACTED]');
  v = redactCliArgCredentials(v, { strictShortFlags: true });
  v = v.replace(INLINE_SECRET_ASSIGN_RE, redactAssignUnlessSafe).replace(QUERY_SECRET_ASSIGN_RE, redactAssignUnlessSafe);
  return redactStandaloneJwts(v);
}

/** Copy spaces/tabs (and newlines + comments when `multiline`) to the output. @param {TomlWalkState} state @param {boolean} multiline */
function skipTomlTrivia(state, multiline) {
  for (;;) {
    const ch = state.src[state.pos];
    if (ch === ' ' || ch === '\t' || (multiline && ch === '\n')) {
      state.out.push(ch);
      state.pos += 1;
    } else if (ch === '#') {
      let end = state.src.indexOf('\n', state.pos);
      if (end === -1) end = state.len;
      state.out.push('#' + scrubSecretsOnly(replaceHomePrefix(state.src.slice(state.pos + 1, end), state.homeDir), 'comment.md'));
      state.pos = end;
      if (!multiline) return;
    } else {
      return;
    }
  }
}

/** @param {TomlWalkState} state @returns {{ raw: string, open: string, inner: string } | null} */
function readTomlString(state) {
  const q = state.src[state.pos];
  const triple = state.src.startsWith(q.repeat(3), state.pos);
  const open = triple ? q.repeat(3) : q;
  let j = state.pos + open.length;
  for (;;) {
    if (j >= state.len) return null;
    const ch = state.src[j];
    if (!triple && ch === '\n') return null;
    if (q === '"' && ch === '\\') {
      j += 2;
      continue;
    }
    if (state.src.startsWith(open, j)) {
      let end = j + open.length;
      // Up to two extra quotes may directly precede a multi-line closing delimiter.
      if (triple) {
        let extra = 0;
        while (extra < 2 && state.src[end] === q) {
          end += 1;
          extra += 1;
        }
      }
      const raw = state.src.slice(state.pos, end);
      state.pos = end;
      return { raw, open, inner: raw.slice(open.length, raw.length - open.length) };
    }
    j += 1;
  }
}

/**
 * @param {TomlWalkState} state
 * @param {{ secret: boolean, inEnv: boolean, countKey?: boolean, flag?: string }} ctx
 * @param {number} depth
 * @param {boolean} isArray
 * @returns {{ ok: boolean, stringText: string | null }}
 */
function readTomlCollection(state, ctx, depth, isArray) {
  const mark = state.out.length;
  state.out.push(state.src[state.pos]);
  state.pos += 1;
  let nextIsFlagValue = '';
  let first = true;
  for (;;) {
    skipTomlTrivia(state, true);
    if (state.pos >= state.len) return { ok: false, stringText: null };
    if (state.src[state.pos] === (isArray ? ']' : '}')) {
      state.out.push(state.src[state.pos]);
      state.pos += 1;
      break;
    }
    if (!first) {
      if (state.src[state.pos] !== ',') return { ok: false, stringText: null };
      state.out.push(',');
      state.pos += 1;
      skipTomlTrivia(state, true);
      if (state.src[state.pos] === (isArray ? ']' : '}')) {
        state.out.push(state.src[state.pos]);
        state.pos += 1;
        break;
      }
    }
    first = false;
    /** @type {{ secret: boolean, inEnv: boolean, countKey?: boolean, flag?: string }} */
    let childCtx;
    if (isArray) {
      childCtx = { secret: false, inEnv: false, flag: nextIsFlagValue };
    } else {
      TOML_KEY_PATH_RE.lastIndex = state.pos;
      const km = TOML_KEY_PATH_RE.exec(state.src);
      if (!km) return { ok: false, stringText: null };
      state.out.push(replaceHomePrefix(km[0], state.homeDir));
      state.pos += km[0].length;
      skipTomlTrivia(state, false);
      if (state.src[state.pos] !== '=') return { ok: false, stringText: null };
      state.out.push('=');
      state.pos += 1;
      skipTomlTrivia(state, false);
      const segs = tomlKeySegments(km[0]);
      const last = segs[segs.length - 1] || '';
      const envHere = ctx.inEnv || segs.slice(0, -1).some((seg) => TOML_ENV_CONTAINER_RE.test(seg));
      childCtx = {
        secret: segs.some((seg) => SECRET_JSON_KEY_RE.test(seg)) || (envHere && SECRET_ENV_VAR_NAME_RE.test(last)),
        inEnv: TOML_ENV_CONTAINER_RE.test(last),
        countKey: !ctx.secret && TOKEN_COUNT_KEY_RE.test(last),
      };
    }
    const child = readTomlValue(state, childCtx, depth + 1);
    if (!child.ok) return { ok: false, stringText: null };
    nextIsFlagValue =
      isArray && !childCtx.flag && child.stringText !== null && isValueTakingSecretFlag(child.stringText.trim())
        ? child.stringText.trim()
        : '';
  }
  if (ctx.secret) {
    state.out.length = mark;
    state.out.push('"[REDACTED]"');
  }
  return { ok: true, stringText: null };
}

/**
 * Parse one TOML value at `state.pos`; emit it (redacted when `secret`) and report the plain text of a string value.
 *
 * @param {TomlWalkState} state
 * @param {{ secret: boolean, inEnv: boolean, countKey?: boolean, flag?: string }} ctx `countKey`: the key names a
 *   token count, so a bare number under it is kept. `flag`: the preceding array element, a secret-bearing CLI flag.
 * @param {number} depth
 * @returns {{ ok: boolean, stringText: string | null }}
 */
function readTomlValue(state, ctx, depth) {
  if (depth > 64 || state.pos >= state.len) return { ok: false, stringText: null };
  const ch = state.src[state.pos];
  if (ch === '"' || ch === "'") {
    const str = readTomlString(state);
    if (!str) return { ok: false, stringText: null };
    const flagRepl = ctx.flag ? redactFlagValue(ctx.flag, str.inner.trim()) : null;
    if (!ctx.secret && flagRepl !== null && flagRepl !== '[REDACTED]') {
      // `["-H", "X-Functions-Key: value"]`: keep the header name, redact its value.
      state.out.push(`"${flagRepl.replace(/[\\"]/g, '\\$&')}"`);
      return { ok: true, stringText: str.inner };
    }
    if (ctx.countKey && NUMERIC_STRING_RE.test(str.inner)) {
      // `MAX_THINKING_TOKENS = "8000"`: a token count written as a string stays.
      state.out.push(str.raw);
    } else if (ctx.secret || flagRepl !== null) {
      const bare = str.inner.trim();
      state.out.push(SAFE_PLACEHOLDER_VALUE_RE.test(bare) || ALREADY_REDACTED_VALUE_RE.test(bare) ? str.raw : '"[REDACTED]"');
    } else {
      state.out.push(str.open + scrubTomlInner(str.inner, state.homeDir) + str.open);
    }
    return { ok: true, stringText: str.inner };
  }
  if (ch === '[' || ch === '{') {
    return readTomlCollection(state, ctx, depth, ch === '[');
  }
  TOML_BARE_VALUE_RE.lastIndex = state.pos;
  const bm = TOML_BARE_VALUE_RE.exec(state.src);
  if (!bm || !TOML_BARE_VALID_RE.test(bm[0])) return { ok: false, stringText: null };
  state.pos += bm[0].length;
  // A number under a credential key is a credential (`"X-Functions-Key" = 12345`); only token
  // counts, booleans and (for detection, `keepBareScalars`) dates/times stay.
  const isNumber = TOML_BARE_NUMBER_RE.test(bm[0]);
  const secretHere = ctx.secret || Boolean(ctx.flag && isNumber && isCredentialFlagValue(ctx.flag, bm[0]));
  const keepBare =
    !secretHere ||
    bm[0] === 'true' ||
    bm[0] === 'false' ||
    (ctx.countKey && isNumber) ||
    (state.keepBareScalars && !isNumber);
  state.out.push(keepBare ? bm[0] : '"[REDACTED]"');
  return { ok: true, stringText: null };
}

/**
 * Structure-preserving TOML redactor/validator. Walks the document (tables, dotted keys, basic,
 * literal and multi-line strings, arrays, inline tables, comments) and re-emits it with secret
 * values replaced by the quoted TOML string `"[REDACTED]"`, so the output stays valid TOML.
 * Returns `null` when the input is not TOML this walker accepts; running it over its own output
 * is the post-redaction validity check.
 *
 * @param {string} text
 * @param {{ homeDir?: string, keepBareScalars?: boolean }} [opts] `keepBareScalars` leaves unquoted
 *   dates/times under secret-looking keys untouched (secret detection, not export). Numbers under a
 *   credential key are redacted in both modes; token counts stay.
 * @returns {string | null}
 */
function redactTomlStructured(text, opts = {}) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  /** @type {TomlWalkState} */
  const state = {
    src,
    len: src.length,
    out: [],
    pos: 0,
    homeDir: opts.homeDir,
    keepBareScalars: Boolean(opts.keepBareScalars),
  };
  let failed = false;
  let sectionSecret = false;
  let sectionEnv = false;

  while (state.pos < state.len && !failed) {
    skipTomlTrivia(state, true);
    if (state.pos >= state.len) break;
    if (src[state.pos] === '[') {
      TOML_HEADER_RE.lastIndex = state.pos;
      const hm = TOML_HEADER_RE.exec(src);
      if (!hm) {
        failed = true;
        break;
      }
      const segs = tomlKeySegments(hm[1] ?? hm[2]);
      sectionSecret = segs.some((seg) => SECRET_JSON_KEY_RE.test(seg));
      sectionEnv = segs.some((seg) => TOML_ENV_CONTAINER_RE.test(seg));
      // Quoted table segments carry machine-local paths too (`[projects."/Users/me/repo"]`).
      state.out.push(replaceHomePrefix(hm[0], opts.homeDir));
      state.pos += hm[0].length;
    } else {
      TOML_KEY_PATH_RE.lastIndex = state.pos;
      const km = TOML_KEY_PATH_RE.exec(src);
      if (!km) {
        failed = true;
        break;
      }
      state.out.push(replaceHomePrefix(km[0], opts.homeDir));
      state.pos += km[0].length;
      skipTomlTrivia(state, false);
      if (src[state.pos] !== '=') {
        failed = true;
        break;
      }
      state.out.push('=');
      state.pos += 1;
      skipTomlTrivia(state, false);
      const segs = tomlKeySegments(km[0]);
      const last = segs[segs.length - 1] || '';
      const envHere = sectionEnv || segs.slice(0, -1).some((seg) => TOML_ENV_CONTAINER_RE.test(seg));
      const res = readTomlValue(
        state,
        {
          secret:
            sectionSecret ||
            segs.some((seg) => SECRET_JSON_KEY_RE.test(seg)) ||
            (envHere && SECRET_ENV_VAR_NAME_RE.test(last)),
          inEnv: TOML_ENV_CONTAINER_RE.test(last),
          countKey: !sectionSecret && TOKEN_COUNT_KEY_RE.test(last),
        },
        0
      );
      if (!res.ok) {
        failed = true;
        break;
      }
    }
    skipTomlTrivia(state, false);
    if (state.pos < state.len && src[state.pos] !== '\n') failed = true;
  }
  return failed ? null : state.out.join('');
}

/**
 * Detect whether a text payload contains unredacted plaintext secrets (API tokens, PEM keys,
 * JWTs, auth headers, URL credentials, CLI credential arguments, JSON/YAML/env secret fields
 * with non-placeholder values). A `.toml` file the structured walker cannot parse counts as
 * containing secrets, so `link` refuses it.
 *
 * @param {string} text
 * @param {string} [relPath]
 * @returns {boolean}
 */
export function detectPlaintextSecrets(text, relPath = '') {
  if (typeof text !== 'string' || !text) return false;
  const normalized = normalizeSafePlaceholdersForScan(text.replace(/\r\n?/g, '\n'));
  // Allow explicitly empty JSON secret fields (e.g. `"apiKey": ""` or `"token": null`)
  const withoutEmptyJsonScalars = normalized.replace(
    /(["'][A-Za-z0-9_.-]{0,48}(?:api[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|auth[_-]?tokens?|id[_-]?tokens?|session[_-]?tokens?|security[_-]?tokens?|secret[_-]?access[_-]?keys?|access[_-]?keys?(?:[_-]?id)?|secret[_-]?keys?|client[_-]?secrets?|private[_-]?keys?|signing[_-]?keys?|signing[_-]?secrets?|webhook[_-]?secrets?|passwords?|passwd|pwd|tokens?|secrets?|credentials?|authorization|_?auth|set[_-]?cookie|cookies?)["']\s*:\s*)(?:""|''|null|false|true)/gi,
    '$1"[REDACTED]"'
  );
  if (/\.jsonc?$/i.test(relPath)) {
    // The structured walker sees credential keys the raw-text patterns miss (`headers` entries such
    // as `Ocp-Apim-Subscription-Key`) and keeps numeric token counts (`"max_tokens": 1024`).
    const parsed = parseJsoncSafe(withoutEmptyJsonScalars);
    // Fail closed: JSON/JSONC the parser rejects (a truncated MCP config) is never cleared by the
    // generic text scan, which cannot see `headers`/`env` credential names.
    if (parsed === null || typeof parsed !== 'object') return text.trim() !== '';
    if (redactJsonValueRecursive(parsed, {}).redacted) return true;
    const withoutCounts = withoutEmptyJsonScalars.replace(JSON_TOKEN_COUNT_RE, '$1"[REDACTED]"');
    return scrubSecretsOnly(withoutCounts, relPath) !== withoutCounts;
  }
  if (/\.ya?ml$/i.test(relPath)) {
    // Fail closed on YAML the line check rejects, as for TOML and JSON.
    if (!yamlLinesLookValid(normalized)) return true;
    // `api_key: "[REDACTED]"` (the quoted marker export writes) is the same safe value as the bare
    // marker: compare both sides without the quotes so a quoting change is not a credential.
    const unquoted = withoutEmptyJsonScalars.replace(YAML_QUOTED_REDACTED_RE, '$1$3');
    return scrubSecretsOnly(unquoted, relPath).replace(YAML_QUOTED_REDACTED_RE, '$1$3') !== unquoted;
  }
  if (/\.toml$/i.test(relPath)) {
    // Raw-text patterns miss quoted keys (`"X-Api-Key" = "..."`) and `http_headers`/`env` tables;
    // the structured walker sees them. Bare numbers stay (`model_max_output_tokens = 4096`).
    // Fail closed: TOML the walker cannot parse is never cleared by the generic text scan.
    const structured = redactTomlStructured(withoutEmptyJsonScalars, { keepBareScalars: true });
    if (structured === null || structured !== withoutEmptyJsonScalars) return true;
  }
  const scrubbed = scrubSecretsOnly(withoutEmptyJsonScalars, relPath);
  return scrubbed !== withoutEmptyJsonScalars;
}

/**
 * Redact secrets and machine-specific home paths from dotfile text content for portable export.
 * Preserves valid JSON for `.json`/`.jsonc` files, valid TOML for `.toml` files and line-valid
 * YAML for `.yaml`/`.yml` files, and never truncates:
 * content that cannot be redacted losslessly and validly is reported through `refused` (with empty
 * `content`) so callers skip the file without writing it.
 *
 * @param {string} rawText
 * @param {string} relPath
 * @param {{ homeDir?: string }} [opts]
 * @returns {{ content: string, redacted: boolean, refused: string | null }}
 */
export function redactDotfileContent(rawText, relPath = '', opts = {}) {
  const text = String(rawText ?? '');
  const homeDir = opts.homeDir || os.homedir();
  const normalized = text.replace(/\r\n?/g, '\n');

  try {
    // `.jsonc` (commented OpenCode config) takes the structured path too: comments are dropped, the result is valid JSON.
    if (/\.jsonc?$/i.test(relPath)) {
      const parsed = parseJsoncSafe(text);
      if (parsed !== null && typeof parsed === 'object') {
        const res = redactJsonValueRecursive(parsed, { homeDir });
        const formatted = JSON.stringify(res.value, null, 2) + '\n';
        // Defense-in-depth: verify no residual plaintext secret survived JSON serialization
        if (detectPlaintextSecrets(formatted, relPath)) {
          const rescrubbed = redactTextLossless(formatted, homeDir);
          if (parseJsoncSafe(rescrubbed) === null) {
            return { content: '', redacted: true, refused: 'redaction-invalid-json' };
          }
          return { content: rescrubbed, redacted: true, refused: null };
        }
        return { content: formatted, redacted: res.redacted, refused: null };
      }
      // Not JSON/JSONC this parser accepts: fail closed. A text scan cannot see `headers`/`env`
      // credential names (`X-Functions-Key`), so it must never clear an unparseable file.
      if (!normalized.trim()) return { content: normalized, redacted: false, refused: null };
      return { content: '', redacted: true, refused: 'redaction-invalid-json' };
    }

    if (/\.ya?ml$/i.test(relPath)) {
      // Fail closed: YAML the line check rejects cannot be scanned key by key.
      if (!yamlLinesLookValid(normalized)) {
        return { content: '', redacted: true, refused: 'redaction-invalid-yaml' };
      }
      // Quote bare `[REDACTED]` placeholders so a redacted scalar stays a scalar (not a flow sequence).
      const scrubbed = scrubSecretsOnly(replaceHomePrefix(normalized, homeDir), relPath).replace(
        YAML_BARE_REDACTED_RE,
        '$1"$2"'
      );
      if (scrubbed !== normalized && !yamlLinesLookValid(scrubbed)) {
        return { content: '', redacted: true, refused: 'redaction-invalid-yaml' };
      }
      return { content: scrubbed, redacted: scrubbed !== normalized, refused: null };
    }

    if (/\.toml$/i.test(relPath)) {
      const structured = redactTomlStructured(normalized, { homeDir });
      if (structured !== null) {
        // Validate the redacted document is still TOML before it can be written.
        if (redactTomlStructured(structured, { homeDir }) === null) {
          return { content: '', redacted: true, refused: 'redaction-invalid-toml' };
        }
        return { content: structured, redacted: structured !== normalized, refused: null };
      }
      // Not TOML this walker accepts: fail closed. A generic text scan cannot see quoted keys or
      // `env`/`http_headers` tables, so it must never clear an unparseable file.
      return { content: '', redacted: true, refused: 'redaction-invalid-toml' };
    }

    if (/\.md$/i.test(relPath)) {
      // Preserve benign Markdown documentation links while strictly redacting home paths and all secrets
      const scrubbed = scrubSecretsOnly(replaceHomePrefix(normalized, homeDir), relPath);
      return { content: scrubbed, redacted: scrubbed !== normalized, refused: null };
    }

    if (SCRIPT_LIKE_EXT_RE.test(relPath) || normalized.startsWith('#!')) {
      // Hooks and other executable text: credential-aware short flags, so `git push -u origin main` stays runnable.
      // A shell does not expand `~` inside quotes (`"~/bin/helper"`), so shell and PowerShell hooks
      // get `$HOME`, which both expand in double quotes and unquoted; batch files get `%USERPROFILE%`.
      const firstLine = normalized.slice(0, normalized.indexOf('\n') === -1 ? 200 : normalized.indexOf('\n'));
      const homeToken =
        /\.(?:sh|bash|zsh|fish|ksh|ps1|psm1)$/i.test(relPath) || /^#!.*\b(?:sh|bash|zsh|ksh|fish|dash|pwsh)\b/.test(firstLine)
          ? '$HOME'
          : /\.(?:cmd|bat)$/i.test(relPath)
            ? '%USERPROFILE%'
            : '~';
      const scrubbed = scrubSecretsOnly(replaceHomePrefix(normalized, homeDir, homeToken), relPath);
      return { content: scrubbed, redacted: scrubbed !== normalized, refused: null };
    }

    const scrubbed = redactTextLossless(normalized, homeDir);
    return { content: scrubbed, redacted: scrubbed !== normalized, refused: null };
  } catch (err) {
    if (err instanceof RedactionRefusedError) {
      return { content: '', redacted: true, refused: err.reason };
    }
    throw err;
  }
}

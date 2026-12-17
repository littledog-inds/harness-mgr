import crypto from 'node:crypto';
import {
  redactPemBlocks,
  redactJsonSecretValues,
  redactYamlSecretBlocks,
  redactUrlMatch,
  redactStandaloneJwts,
  redactSensitiveOutput,
  redactCliArgCredentials,
} from '../redaction.js';
import {
  ALREADY_REDACTED_VALUE_RE,
  AUTH_BASIC_RE,
  AUTH_BEARER_RE,
  AUTH_HEADER_RE,
  COOKIE_HEADER_RE,
  ENV_LINE_SECRET_ASSIGN_RE,
  ENV_OR_HEADER_CONTAINER_RE,
  HEADER_ARG_BARE_RE,
  HEADER_ARG_QUOTED_RE,
  HEADER_FLAG_ARG_RE,
  INLINE_SECRET_ASSIGN_RE,
  MAX_DOTFILE_BYTES,
  PS_ENV_ITEM_RE,
  PS_ENV_ITEM_VALUE_FIRST_RE,
  PS_SET_ENV_CALL_RE,
  PS_VARIABLE_REFERENCE_RE,
  PS_VAR_ASSIGN_RE,
  QUERY_SECRET_ASSIGN_RE,
  REDACT_CHUNK_CHARS,
  SAFE_PLACEHOLDER_VALUE_RE,
  SECRET_CLI_FLAG_ARG_RE,
  SECRET_ENV_VAR_NAME_RE,
  SECRET_JSON_KEY_RE,
  SECRET_TOKEN_RE,
  TOKEN_COUNT_KEY_RE,
  URL_CANDIDATE_RE,
} from './constants.js';

/**
 * Replace safe template placeholders (`${ENV_VAR}`, `$ENV_VAR`, `<PLACEHOLDER>`, `YOUR_...`)
 * with `[REDACTED]` so secret detection ignores clean templates while catching real plaintext secrets.
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeSafePlaceholdersForScan(text) {
  return String(text || '')
    .replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, '[REDACTED]')
    .replace(/\$[A-Z][A-Z0-9_]{2,}/g, '[REDACTED]')
    .replace(/<[A-Z][A-Z0-9_.-]{1,48}>/g, '[REDACTED]')
    .replace(/\bYOUR_[A-Z0-9_]{2,48}\b/g, '[REDACTED]');
}

const URL_CAPABILITY_OR_CRED_HOST_RE =
  /(?:^|\.)(?:hooks\.slack\.com|discord(?:app)?\.com|webhook\.office\.com|logic\.azure\.com|api\.telegram\.org)$/i;
const URL_LIST_DELIM_RE = /([,;|]+)(?=[a-z][a-z0-9+.-]{1,23}:\/\/)/i;
// Query parameters that make a URL a bearer capability (AWS SigV4, GCS signed URLs, Azure SAS, generic HMAC).
const SIGNED_URL_PARAM_RE =
  /^(?:sig|signature|hmac|x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature|x-goog-credential|sas[_-]?token|shared[_-]?access[_-]?signature)$/i;

/**
 * Redact a URL only when it carries credentials, webhook capability paths, or secret query tokens,
 * preserving ordinary documentation links (e.g. `https://example.com/docs#section`).
 *
 * @param {string} rawMatch
 * @returns {string}
 */
export function redactSecretUrlOnly(rawMatch) {
  // A delimiter-separated URL list (`https://a.test/docs,https://user:pw@b.test`) is one regex
  // match; check every URL on its own so a clean first URL never shields a credentialed later one.
  const parts = rawMatch.split(URL_LIST_DELIM_RE);
  if (parts.length > 1) {
    return parts.map((part, i) => (i % 2 === 0 ? redactSecretUrlOnly(part) : part)).join('');
  }
  // Two URLs glued together without a delimiter cannot be split safely: use the fail-closed shared redactor.
  if (/:\/\/[\s\S]*[a-z][a-z0-9+.-]{1,23}:\/\//i.test(rawMatch)) return redactUrlMatch(rawMatch);
  try {
    const parsed = new URL(rawMatch.replace(/[.,;:!?)\]}'"]+$/, ''));
    const hasUserinfo = Boolean(parsed.username || parsed.password);
    const isCapabilityHost = URL_CAPABILITY_OR_CRED_HOST_RE.test(parsed.hostname);
    const isWebhookPath = /\/(?:webhooks?|incoming-webhooks?)\/[^/\s]{8,}/i.test(parsed.pathname);
    let hasSecretQuery = false;
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SIGNED_URL_PARAM_RE.test(k) || SECRET_ENV_VAR_NAME_RE.test(k) || SECRET_TOKEN_RE.test(v)) {
        SECRET_TOKEN_RE.lastIndex = 0;
        hasSecretQuery = true;
        break;
      }
      SECRET_TOKEN_RE.lastIndex = 0;
    }
    if (!hasUserinfo && !isCapabilityHost && !isWebhookPath && !hasSecretQuery) {
      return rawMatch;
    }
    return redactUrlMatch(rawMatch);
  } catch {
    // Unparseable: keep plain text, but never keep something that may carry `user:pass@`.
    return rawMatch.includes('@') ? redactUrlMatch(rawMatch) : rawMatch;
  }
}

const MD_CONTAINER_PREFIX_SRC = '[ \\t]*(?:(?:[-*+]|\\d{1,9}[.)])[ \\t]+|>[ \\t]?)*';
const MD_FENCE_RE = new RegExp(`^${MD_CONTAINER_PREFIX_SRC}(\`{3,}|~{3,})(.*)$`);
const MD_SECRET_KEY_LINE_RE = new RegExp(`^(${MD_CONTAINER_PREFIX_SRC})(["']?)([A-Za-z0-9_.-]+)\\2[ \\t]*:[ \\t]*(.*)$`);
const YAML_BLOCK_SCALAR_INDICATOR_RE = /^[|>][+-]?[0-9]?[+-]?[ \t]*(?:#.*)?$/;

/** Width of the leading whitespace and block-quote markers of a Markdown line. @param {string} line */
function markdownIndentWidth(line) {
  return /^[ \t]*(?:>[ \t]?)*[ \t]*/.exec(line)[0].length;
}

/**
 * Redact multi-line secret values in Markdown outside fenced blocks: indented code blocks, list
 * items and block quotes. A secret key with a block scalar marker (`password: |`) is redacted
 * together with its more-indented body lines; inside an indented code block (four spaces or a
 * tab) the same holds for a secret key whose value starts on the following, more-indented lines.
 *
 * @param {string[]} lines
 * @returns {string[]}
 */
function redactMarkdownProseSecretBlocks(lines) {
  const out = [];
  let dropWidth = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (dropWidth !== -1) {
      if (!line.trim() || markdownIndentWidth(line) > dropWidth) continue;
      dropWidth = -1;
    }
    const m = MD_SECRET_KEY_LINE_RE.exec(line);
    if (m && SECRET_JSON_KEY_RE.test(m[3])) {
      const value = m[4].trim();
      let multiline = YAML_BLOCK_SCALAR_INDICATOR_RE.test(value);
      if (!multiline && !value && /^(?: {4}|\t| {1,3}\t)/.test(line)) {
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j += 1;
        multiline = j < lines.length && markdownIndentWidth(lines[j]) > m[1].length;
      }
      if (multiline) {
        out.push(`${m[1]}${m[2]}${m[3]}${m[2]}: [REDACTED]`);
        dropWidth = m[1].length;
        continue;
      }
    }
    out.push(line);
  }
  return out;
}

/**
 * Apply YAML secret-block redaction (multi-line `password: |` values and their indented
 * continuation lines) inside Markdown YAML front matter and fenced code blocks. Prose outside them
 * is untouched; an unterminated front matter block or fence runs to the end of the text, so its
 * content is still redacted.
 *
 * @param {string} text
 * @returns {string}
 */
function redactMarkdownFencedSecretBlocks(text) {
  const lines = text.split('\n');
  const out = [];
  let startAt = 0;
  // YAML front matter (`---` on the first line up to the next `---`/`...` line, as in `SKILL.md`).
  // An unterminated block runs to the end of the text, so its content is still redacted.
  if (/^\uFEFF?---[ \t]*$/.test(lines[0])) {
    let close = lines.length;
    for (let i = 1; i < lines.length; i += 1) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
        close = i;
        break;
      }
    }
    out.push(lines[0]);
    if (close > 1) out.push(redactYamlSecretBlocks(redactYamlContainerSecrets(lines.slice(1, close).join('\n'))));
    startAt = close;
  }
  /** @type {string[]} */
  let body = [];
  /** @type {string[]} */
  let prose = [];
  /** @type {{ ch: string, len: number } | null} */
  let fence = null;
  const flushProse = () => {
    if (prose.length > 0) out.push(...redactMarkdownProseSecretBlocks(prose));
    prose = [];
  };
  for (const line of lines.slice(startAt)) {
    // A fence may be indented by any amount and sit inside list items or block quotes.
    const m = MD_FENCE_RE.exec(line);
    if (!fence) {
      if (m && !(m[1][0] === '`' && m[2].includes('`'))) {
        flushProse();
        out.push(line);
        fence = { ch: m[1][0], len: m[1].length };
      } else {
        prose.push(line);
      }
    } else if (m && m[1][0] === fence.ch && m[1].length >= fence.len && !m[2].trim()) {
      if (body.length > 0) out.push(redactYamlSecretBlocks(redactYamlContainerSecrets(body.join('\n'))));
      out.push(line);
      body = [];
      fence = null;
    } else {
      body.push(line);
    }
  }
  flushProse();
  if (fence && body.length > 0) out.push(redactYamlSecretBlocks(redactYamlContainerSecrets(body.join('\n'))));
  return out.join('\n');
}

const YAML_MAPPING_LINE_RE =
  /^(([ \t]*(?:-[ \t]+)*)(?:"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'|([^\s:#'"[{][^:\n]*?))[ \t]*:)(?:[ \t]+(.*))?[ \t]*$/;
const YAML_FLOW_PAIR_RE =
  /([{,][ \t]*)(?:"([^"\n]*)"|'([^'\n]*)'|([^\s,:{}"']+))([ \t]*:[ \t]*)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,{}]*?)(?=[ \t]*[,}])/g;

// A block mapping line whose value is only a number, bare or quoted (`max_tokens: 1024`, `MAX_THINKING_TOKENS: "8000"`).
const YAML_TOKEN_COUNT_LINE_RE =
  /^([ \t]*)(?:-[ \t]+)*["']?([A-Za-z0-9_.-]+)["']?[ \t]*:[ \t]+(?:"[ \t]*-?\d+(?:\.\d+)?[ \t]*"|'[ \t]*-?\d+(?:\.\d+)?[ \t]*'|-?\d+(?:\.\d+)?)[ \t]*(?:#.*)?$/;

const YAML_FLOW_ENV_ITEM_RE = /([[,][ \t]*["']?)([A-Za-z_][A-Za-z0-9_.-]*)=([^,\]"'\n]*)/g;
const YAML_FLOW_CONTAINER_KEY_RE = new RegExp(`(?:^|[{,\\s])["']?${ENV_OR_HEADER_CONTAINER_RE.source.slice(1, -1)}["']?[ \\t]*:`, 'i');

export const YAML_BARE_REDACTED_RE = /((?::|-)[ \t]+)(\[REDACTED[^\]\n"']*\])/g;
export const YAML_QUOTED_REDACTED_RE = /((?::|-)[ \t]+)(["'])(\[REDACTED[^\]\n"']*\])\2/g;

/** @param {string} raw @returns {boolean} */
export function isSafeOrRedactedScalar(raw) {
  const bare = raw.trim().replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
  return SAFE_PLACEHOLDER_VALUE_RE.test(bare) || ALREADY_REDACTED_VALUE_RE.test(bare);
}

/**
 * Apply the credential-name rules of `env`/`headers` containers (`ENV_OR_HEADER_CONTAINER_RE`) to
 * YAML mappings: under such a key every `*-Key`/`*_TOKEN`/... name is a credential, including
 * names the generic key patterns do not know (`X-Functions-Key`). Handles block mappings, block
 * and multi-line values (redacted with their body lines), one-line flow mappings and
 * `- NAME=value` list entries. Line-based (zero dependencies); values become a bare `[REDACTED]`.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactYamlContainerSecrets(text) {
  const lines = String(text).split('\n');
  const out = [];
  /** @type {number[]} */
  const containers = [];
  // Anchors that a container key or a merge key refers to (`headers: *common`, `<<: *common`): the
  // mapping under `common: &common` is then a header/env mapping wherever its anchor is defined.
  /** @type {Set<string>} */
  const containerAnchors = new Set();
  for (const line of lines) {
    const am = /^[ \t]*(?:-[ \t]+)*["']?([^\s:#'"]+)["']?[ \t]*:[ \t]*(\*[^\n]*|\[[^\n]*\*[^\n]*)$/.exec(line);
    if (am && (am[1] === '<<' || ENV_OR_HEADER_CONTAINER_RE.test(am[1]))) {
      for (const ref of am[2].matchAll(/\*([^\s,\]}]+)/g)) containerAnchors.add(ref[1]);
    }
  }
  /** @param {string} flow */
  const redactFlowPairs = (flow) =>
    flow
      .replace(YAML_FLOW_PAIR_RE, (pair, lead, dq, sq, plain, sep, raw) =>
        SECRET_ENV_VAR_NAME_RE.test(String(dq ?? sq ?? plain ?? '').trim()) && raw.trim() && !isSafeOrRedactedScalar(raw)
          ? `${pair.slice(0, pair.length - raw.length)}"[REDACTED]"`
          : pair
      )
      .replace(YAML_FLOW_ENV_ITEM_RE, (item, lead, name, raw) =>
        SECRET_ENV_VAR_NAME_RE.test(name) && raw.trim() && !isSafeOrRedactedScalar(raw) ? `${lead}${name}=[REDACTED]` : item
      );
  let dropCol = -1;
  let scalarCol = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) {
      if (dropCol === -1) out.push(line);
      continue;
    }
    const indent = /^[ \t]*/.exec(line)[0].length;
    if (dropCol !== -1) {
      if (indent > dropCol) continue;
      dropCol = -1;
    }
    if (scalarCol !== -1) {
      if (indent > scalarCol) {
        out.push(line);
        continue;
      }
      scalarCol = -1;
    }
    const trimmed = line.trimStart();
    if (trimmed.startsWith('#')) {
      out.push(line);
      continue;
    }
    const isListItem = /^-(?:[ \t]|$)/.test(trimmed);
    // A sequence may sit at the column of its parent key (`headers:` / `- X-Api-Key: ...`).
    while (containers.length > 0) {
      const top = containers[containers.length - 1];
      if (indent > top || (indent === top && isListItem)) break;
      containers.pop();
    }
    const inContainer = containers.length > 0;
    const m = YAML_MAPPING_LINE_RE.exec(line);
    if (!m) {
      const em = inContainer ? /^([ \t]*-[ \t]+)(["']?)([A-Za-z_][A-Za-z0-9_.-]*)=(.*)$/.exec(line) : null;
      if (em && SECRET_ENV_VAR_NAME_RE.test(em[3])) {
        const rawValue = em[2] && em[4].trimEnd().endsWith(em[2]) ? em[4].trimEnd().slice(0, -1) : em[4];
        if (!isSafeOrRedactedScalar(rawValue)) {
          out.push(`${em[1]}${em[2]}${em[3]}=[REDACTED]${em[2]}`);
          continue;
        }
      }
      // A flow collection without a block key (`- { headers: { X-Api-Key: ... } }`).
      out.push(/[{[]/.test(line) && (inContainer || YAML_FLOW_CONTAINER_KEY_RE.test(line)) ? redactFlowPairs(line) : line);
      continue;
    }
    const key = (m[3] ?? m[4] ?? m[5] ?? '').trim();
    const keyCol = m[2].length;
    // Node properties (`&anchor`, `!!tag`) come before the value and do not change what it is.
    const rawValue = (m[6] || '').trim();
    const props = /^(?:[&!][^\s]*[ \t]*)+/.exec(rawValue)?.[0] || '';
    const anchor = /&([^\s]+)/.exec(props)?.[1] || '';
    const value = rawValue.slice(props.length);
    const valueIsComment = value.startsWith('#');
    const isBlockScalar = YAML_BLOCK_SCALAR_INDICATOR_RE.test(value);
    if (inContainer && SECRET_ENV_VAR_NAME_RE.test(key)) {
      let redact = true;
      if (!value || valueIsComment) {
        // No inline value: a credential only when a nested value follows on deeper lines.
        let j = i + 1;
        while (j < lines.length && !lines[j].trim()) j += 1;
        redact = j < lines.length && /^[ \t]*/.exec(lines[j])[0].length > keyCol;
      } else if (!isBlockScalar) {
        redact = !isSafeOrRedactedScalar(value.replace(/[ \t]+#.*$/, ''));
      }
      if (redact) {
        out.push(`${m[1]} [REDACTED]`);
        dropCol = keyCol;
        continue;
      }
      out.push(line);
      continue;
    }
    const isContainerKey = ENV_OR_HEADER_CONTAINER_RE.test(key) || (anchor !== '' && containerAnchors.has(anchor));
    const opensBlock = !value || valueIsComment || /^\{[ \t]*(?:#.*)?$/.test(value);
    if (isContainerKey && opensBlock) {
      containers.push(keyCol);
    } else if (/[{[]/.test(value) && (inContainer || isContainerKey || YAML_FLOW_CONTAINER_KEY_RE.test(value))) {
      // Flow collections, also nested ones (`mcp: { headers: { X-Api-Key: ... } }`).
      const flow = redactFlowPairs(value);
      out.push(flow === value ? line : `${m[1]} ${props}${flow}`);
      continue;
    } else if (isBlockScalar) {
      scalarCol = indent;
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Keep an assignment whose value is already redacted or a safe template placeholder; redact every other value.
 *
 * @param {string} m
 * @param {string} prefix
 * @returns {string}
 */
export function redactAssignUnlessSafe(m, prefix) {
  const value = m.slice(prefix.length);
  const bare = value.replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
  if (SAFE_PLACEHOLDER_VALUE_RE.test(bare) || ALREADY_REDACTED_VALUE_RE.test(bare)) return m;
  return `${prefix}[REDACTED]`;
}

/**
 * Run content-level secret redaction WITHOUT replacing home directory paths,
 * used to detect whether text contains any live plaintext secret.
 *
 * @param {string} text
 * @param {string} [relPath]
 * @returns {string}
 */
export function scrubSecretsOnly(text, relPath = '') {
  let out = String(text ?? '').replace(/\r\n?/g, '\n');
  const trimmed = out.trim();
  const isJsonLike = /\.jsonc?$/i.test(relPath) || (trimmed.startsWith('{') && trimmed.endsWith('}'));
  const isToml = /\.toml$/i.test(relPath);
  const isYamlLike = /\.ya?ml$/i.test(relPath);
  const isMarkdown = /\.md$/i.test(relPath);
  // YAML token counts (`MAX_THINKING_TOKENS: "8000"`) are set aside as comment lines for the scan.
  /** @type {Map<string, string>} */
  const yamlCountLines = new Map();
  if (isYamlLike) {
    const nonce = crypto.randomBytes(6).toString('hex');
    out = out
      .split('\n')
      .map((line) => {
        const cm = YAML_TOKEN_COUNT_LINE_RE.exec(line);
        if (!cm || !TOKEN_COUNT_KEY_RE.test(cm[2])) return line;
        const marker = `${cm[1]}# hm-count-line-${nonce}-${yamlCountLines.size}`;
        yamlCountLines.set(marker, line);
        return marker;
      })
      .join('\n');
  }
  out = redactPemBlocks(out);
  out = redactJsonSecretValues(out);
  if (isYamlLike) out = redactYamlContainerSecrets(out);
  if (!isJsonLike && !isToml && (isYamlLike || !isMarkdown)) {
    out = redactYamlSecretBlocks(out);
  } else if (isMarkdown) {
    out = redactMarkdownFencedSecretBlocks(out);
  }
  out = out.replace(URL_CANDIDATE_RE, redactSecretUrlOnly);
  out = out
    .replace(SECRET_TOKEN_RE, '[REDACTED]')
    .replace(AUTH_BEARER_RE, '$1[REDACTED]')
    .replace(AUTH_BASIC_RE, '$1[REDACTED]')
    .replace(AUTH_HEADER_RE, '$1[REDACTED]')
    .replace(COOKIE_HEADER_RE, '$1[REDACTED]');
  // Header arguments (`curl -H "X-Functions-Key: ..."`): the `headers` credential-name rules.
  // `Authorization` and cookies have their own scheme-aware matchers above.
  /** @param {string} m @param {string} prefix @param {string} name @param {string} value */
  const redactHeaderArg = (m, prefix, name, value) =>
    /^(?:proxy-)?authorization$|cookie$/i.test(name) || !SECRET_ENV_VAR_NAME_RE.test(name) || isSafeOrRedactedScalar(value)
      ? m
      : `${prefix}[REDACTED]`;
  out = out
    .replace(HEADER_ARG_QUOTED_RE, (m, prefix, _q, name, value) => redactHeaderArg(m, prefix, name, value))
    .replace(HEADER_ARG_BARE_RE, redactHeaderArg);
  // PowerShell assignments. A value that is only a variable reference (`"$env:GITHUB_TOKEN"`) stays.
  /** @param {string} m @param {string} prefix @param {string} value @param {string | null} name */
  const redactPsValue = (m, prefix, value, name) => {
    const bare = value.replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
    if (name !== null && !SECRET_ENV_VAR_NAME_RE.test(name) && !SECRET_JSON_KEY_RE.test(name)) return m;
    if (PS_VARIABLE_REFERENCE_RE.test(bare) || isSafeOrRedactedScalar(value)) return m;
    return `${prefix}[REDACTED]`;
  };
  out = out
    .replace(PS_VAR_ASSIGN_RE, (m, prefix) => redactPsValue(m, prefix, m.slice(prefix.length), null))
    .replace(PS_ENV_ITEM_RE, (m, prefix, name, value) => redactPsValue(m, prefix, value, name))
    .replace(PS_ENV_ITEM_VALUE_FIRST_RE, (m, prefix, value, name) => redactPsValue(m, prefix, value, name))
    .replace(PS_SET_ENV_CALL_RE, (m, prefix, name, value) => redactPsValue(m, prefix, value, name));
  // Shared CLI-argument credential redaction (`--token x`, `--user a:b`, `"--password", "x"`).
  out = redactCliArgCredentials(out, { strictShortFlags: true });
  out = out
    .replace(ENV_LINE_SECRET_ASSIGN_RE, redactAssignUnlessSafe)
    .replace(INLINE_SECRET_ASSIGN_RE, redactAssignUnlessSafe)
    .replace(QUERY_SECRET_ASSIGN_RE, redactAssignUnlessSafe);
  out = redactStandaloneJwts(out);
  if (yamlCountLines.size > 0) {
    out = out
      .split('\n')
      .map((line) => yamlCountLines.get(line) ?? line)
      .join('\n');
  }
  return out;
}

/** Thrown inside redaction helpers when content cannot be redacted without losing data. */
export class RedactionRefusedError extends Error {
  /** @param {string} reason */
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Losslessly redact text of any size up to the dotfile cap. `redactSensitiveOutput` discards the
 * head of inputs over 256 KiB, so larger text is split at top-level line starts (never inside an
 * indented block, so multi-line YAML/JSON secret values stay in one chunk) and redacted per chunk.
 * Throws `RedactionRefusedError` when no safe split exists.
 *
 * @param {string} text
 * @param {string | undefined} homeDir
 * @returns {string}
 */
export function redactTextLossless(text, homeDir) {
  const norm = String(text ?? '').replace(/\r\n?/g, '\n');
  if (norm.length <= REDACT_CHUNK_CHARS) return redactSensitiveOutput(norm, { homeDir });
  if (norm.length > MAX_DOTFILE_BYTES) throw new RedactionRefusedError('exceeds-size-cap');
  const pre = redactPemBlocks(norm);
  const parts = [];
  let start = 0;
  while (start < pre.length) {
    if (pre.length - start <= REDACT_CHUNK_CHARS) {
      parts.push(pre.slice(start));
      break;
    }
    let cut = -1;
    let idx = pre.lastIndexOf('\n', start + REDACT_CHUNK_CHARS - 1);
    while (idx > start) {
      const next = pre[idx + 1];
      if (next !== undefined && !/[\s\]})]/.test(next)) {
        cut = idx + 1;
        break;
      }
      idx = pre.lastIndexOf('\n', idx - 1);
    }
    if (cut === -1) throw new RedactionRefusedError('exceeds-safe-redaction-bounds');
    parts.push(pre.slice(start, cut));
    start = cut;
  }
  return parts.map((part) => redactSensitiveOutput(part, { homeDir })).join('');
}

/**
 * Whether the argument after a secret-bearing flag is a credential. The short flags `-u`/`-U`/`-b`
 * also have harmless meanings (`git push -u origin`), so their value counts only when it has the
 * credential shape (`user:pass`, `name=value`); the same rule the text scanner uses.
 *
 * @param {string} flag
 * @param {string} value
 * @returns {boolean}
 */
export function isCredentialFlagValue(flag, value) {
  if (HEADER_FLAG_ARG_RE.test(flag)) return false;
  const short = /^-([uUb])$/.exec(flag);
  if (!short) return true;
  return short[1] === 'b' ? value.includes('=') : value.includes(':');
}

/**
 * Replacement for the argument that follows a secret-bearing or header flag in an argument array,
 * or `null` when it stays. After `-H`/`--header` the argument is `Name: value`: the value is
 * redacted when the name is a credential name by the `headers` container rules (`X-Functions-Key`).
 *
 * @param {string} flag
 * @param {string} value
 * @returns {string | null}
 */
export function redactFlagValue(flag, value) {
  if (HEADER_FLAG_ARG_RE.test(flag)) {
    const hm = /^([ \t]*([A-Za-z0-9_.-]+)[ \t]*:[ \t]*)([\s\S]+)$/.exec(value);
    if (!hm || !SECRET_ENV_VAR_NAME_RE.test(hm[2]) || isSafeOrRedactedScalar(hm[3])) return null;
    return `${hm[1]}[REDACTED]`;
  }
  return isCredentialFlagValue(flag, value) ? '[REDACTED]' : null;
}

/** @param {string} arg @returns {boolean} */
export function isValueTakingSecretFlag(arg) {
  return SECRET_CLI_FLAG_ARG_RE.test(arg) || HEADER_FLAG_ARG_RE.test(arg);
}

/**
 * Replace home-directory prefixes with `~` (plain, forward-slash, backslash and TOML/JSON-escaped variants).
 *
 * @param {string} text
 * @param {string | undefined} homeDir
 * @param {string} [homeToken] replacement for the home directory (`~`; `$HOME` in shell hooks, where a quoted `~` does not expand).
 * @returns {string}
 */
export function replaceHomePrefix(text, homeDir, homeToken = '~') {
  let out = text;
  if (typeof homeDir === 'string' && homeDir.trim().length > 1) {
    const cleanHome = homeDir.trim().replace(/[\\/]+$/, '');
    const back = cleanHome.replace(/\//g, '\\');
    const variants = [...new Set([cleanHome, cleanHome.replace(/\\/g, '/'), back, back.replace(/\\/g, '\\\\')])]
      .filter((h) => h.length > 1)
      .sort((a, b) => b.length - a.length);
    for (const h of variants) {
      const escaped = h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(escaped + '(?=[\\\\/\\s"\'`)|,;:]|$)', 'g'), () => homeToken);
    }
  }
  return out;
}

/**
 * Line-level YAML syntax check (zero-dependency, not a parser): every quoted scalar closes on its
 * line and every flow collection that opens a value is balanced, with only a comment after it.
 * Block scalar bodies are skipped. `redactDotfileContent` refuses a redaction that turns a
 * document passing this check into one failing it.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function yamlLinesLookValid(text) {
  let blockIndent = -1;
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    const indent = /^[ \t]*/.exec(line)[0].length;
    if (blockIndent !== -1) {
      if (indent > blockIndent) continue;
      blockIndent = -1;
    }
    if (line.trimStart().startsWith('#')) continue;
    const m = /^[ \t]*(?:-[ \t]+)*(?:(?:"[^"\n]*"|'[^'\n]*'|[^\s:#'"[{][^:#\n]*?)[ \t]*:(?:[ \t]+|$))?(.*)$/.exec(line);
    const value = m ? m[1] : line.trim();
    if (/^[|>][+-]?[0-9]?[+-]?[ \t]*(?:#.*)?$/.test(value)) {
      blockIndent = indent;
      continue;
    }
    let rest = null;
    if (value[0] === '"' || value[0] === "'") {
      const qm = (value[0] === '"' ? /^"(?:[^"\\]|\\.)*"/ : /^'(?:[^']|'')*'/).exec(value);
      if (!qm) return false;
      rest = value.slice(qm[0].length);
    } else if (value[0] === '[' || value[0] === '{') {
      let depth = 0;
      let quote = '';
      let i = 0;
      for (; i < value.length; i += 1) {
        const ch = value[i];
        if (quote) {
          if (quote === '"' && ch === '\\') i += 1;
          else if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '[' || ch === '{') depth += 1;
        else if ((ch === ']' || ch === '}') && --depth === 0) break;
      }
      if (depth !== 0 || quote) return false;
      rest = value.slice(i + 1);
    }
    if (rest !== null && !/^[ \t]*(?:#.*)?$/.test(rest)) return false;
  }
  return true;
}

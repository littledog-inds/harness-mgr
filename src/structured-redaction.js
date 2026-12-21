// Structural secret masking shared by doctor fix previews, backup diffs and redacted backup exports.
// A regex scan cannot see an opaque credential under `env`/`headers` (`"DD_APP_KEY": "a1b2..."`), so
// JSON/JSONC, TOML and YAML configs mask every string value inside those containers by structure.
import { parseJsoncWithSpans } from './parsers/jsonc.js';
import { redactSecretsText } from './redaction.js';

/** Containers whose child values are credentials or credential-bearing (env vars, HTTP headers, secrets). */
export const SENSITIVE_CONTAINER_KEY_RE =
  /^(?:env|envs|environment|env[_-]?vars?|environment[_-]?variables|(?:(?:http|request|default|extra|custom|additional|auth)[_-]?)?headers|httpHeaders|secrets?|auth)$/i;

/** Key names whose own value is a credential wherever they appear. */
export const SECRET_FIELD_KEY_RE =
  /(?:api[_-]?key|app[_-]?key|token|secret|password|passwd|credential|authorization|cookie|bearer|private[_-]?key)/i;

// Values that are not secrets: empty, already redacted, or a pure environment variable reference (no inline default value).
const PLACEHOLDER_VALUE_RE =
  /^(?:|\[REDACTED[^\]]*\]|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|\{env:[A-Za-z_][A-Za-z0-9_]*\})$/;
const MASK = '"[REDACTED]"';
const STRING_LITERAL_RE = /"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/g;

/**
 * @param {string} value Raw value text (quoted or plain).
 * @returns {boolean}
 */
function isPlaceholderValue(value) {
  let v = String(value ?? '').trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    v = v.slice(1, -1).trim();
  }
  return PLACEHOLDER_VALUE_RE.test(v);
}

export { parseJsoncWithSpans };

/**
 * Infer the structured format of a config from its path (extension) or, failing that, its content.
 *
 * @param {string} [filePath]
 * @param {string} [text]
 * @returns {'json' | 'toml' | 'yaml' | null}
 */
export function inferStructuredFormat(filePath = '', text = '') {
  const p = String(filePath || '');
  if (/\.json[c5]?$/i.test(p)) return 'json';
  if (/\.toml$/i.test(p)) return 'toml';
  if (/\.ya?ml$/i.test(p)) return 'yaml';
  if (/^﻿?\s*[{[]/.test(String(text || '')) && /\{/.test(String(text || ''))) return 'json';
  return null;
}

/**
 * Mask every string literal in `text` that is not a placeholder.
 *
 * @param {string} text
 * @param {{ masked: number }} counter
 * @returns {string}
 */
function maskStringLiterals(text, counter) {
  return text.replace(STRING_LITERAL_RE, (lit) => {
    if (isPlaceholderValue(lit)) return lit;
    counter.masked++;
    return MASK;
  });
}

/**
 * @param {string} src
 * @param {{ masked: number }} counter
 * @returns {string}
 */
function maskJson(src, counter) {
  let ast;
  try {
    ast = parseJsoncWithSpans(src);
  } catch {
    // Unparseable JSON fails closed: every `"key": "value"` string value is masked.
    return src.replace(/("(?:[^"\\\n]|\\.)*"\s*:\s*)("(?:[^"\\\n]|\\.)*")/g, (m, prefix, lit) => {
      if (isPlaceholderValue(lit)) return m;
      counter.masked++;
      return `${prefix}${MASK}`;
    });
  }
  /** @type {Array<{ start: number, end: number }>} */
  const edits = [];
  const maskNode = (node) => {
    if (node.type === 'string' && !isPlaceholderValue(node.value)) edits.push({ start: node.start, end: node.end });
  };
  const walk = (node, maskAll) => {
    if (!node) return;
    if (node.type === 'object') {
      for (const p of node.props) {
        const sensitive = maskAll || SENSITIVE_CONTAINER_KEY_RE.test(p.key) || SECRET_FIELD_KEY_RE.test(p.key);
        if (sensitive && p.valNode.type === 'string') maskNode(p.valNode);
        else walk(p.valNode, sensitive);
      }
    } else if (node.type === 'array') {
      for (const item of node.items) {
        if (maskAll && item.type === 'string') maskNode(item);
        else walk(item, maskAll);
      }
    }
  };
  walk(ast, false);
  edits.sort((a, b) => b.start - a.start);
  let out = src;
  for (const ed of edits) out = out.slice(0, ed.start) + MASK + out.slice(ed.end);
  counter.masked += edits.length;
  return out;
}

const TOML_KEY_SEG_RE = /"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+/g;
const TOML_KV_RE =
  /^(\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+))*)\s*=\s*)(.*)$/;

/**
 * @param {string} s
 * @returns {number}
 */
function bracketDelta(s) {
  let depth = 0;
  for (const ch of s.replace(STRING_LITERAL_RE, '')) {
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') depth--;
  }
  return depth;
}

function unescapeQuotedKey(raw) {
  if (typeof raw !== 'string' || raw.length < 2) return String(raw || '');
  const q = raw[0];
  if (q === "'" && raw.endsWith("'")) return raw.slice(1, -1);
  if (q === '"' && raw.endsWith('"')) {
    const inner = raw.slice(1, -1);
    return inner.replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2})|(["\\/bfnrt]))/g, (m, u4, u8, x2, esc) => {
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
  return raw;
}

function maskTomlInlineTable(rhs, counter, inheritSensitive = false) {
  return rhs.replace(
    /((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*)(\{[^{}]*\}|"(?:[^"\\]|\\.)*"|'[^']*')/g,
    (whole, prefix, val) => {
      const keyMatch = /^("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)/.exec(prefix);
      const key = keyMatch ? unescapeQuotedKey(keyMatch[1]) : '';
      const isSens = inheritSensitive || SENSITIVE_CONTAINER_KEY_RE.test(key) || SECRET_FIELD_KEY_RE.test(key);
      if (val.startsWith('{')) {
        return `${prefix}${maskTomlInlineTable(val, counter, isSens)}`;
      }
      if (!isSens) return whole;
      return `${prefix}${maskStringLiterals(val, counter)}`;
    }
  );
}

function maskYamlFlowMapping(value, counter, inheritSensitive = false) {
  return value.replace(
    /((?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[A-Za-z0-9_.-]+)\s*:\s*)(\{[^{}]*\}|\[[^[\]]*\]|"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s,{}[\]"'][^,{}[\]]*?(?=\s*[,}]))/g,
    (whole, prefix, val) => {
      const keyMatch = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[A-Za-z0-9_.-]+)/.exec(prefix);
      const key = keyMatch ? unescapeQuotedKey(keyMatch[1]) : '';
      const isSens = inheritSensitive || SENSITIVE_CONTAINER_KEY_RE.test(key) || SECRET_FIELD_KEY_RE.test(key);
      if (val.startsWith('{')) {
        return `${prefix}${maskYamlFlowMapping(val, counter, isSens)}`;
      }
      if (!isSens) return whole;
      return `${prefix}${maskYamlScalar(val, counter)}`;
    }
  );
}

/**
 * @param {string} src
 * @param {{ masked: number }} counter
 * @returns {string}
 */
function maskToml(src, counter) {
  let inSensitiveSection = false;
  /** @type {null | { quote: string, mask: boolean }} */
  let multiline = null;
  let openDepth = 0;
  let openMask = false;
  return src
    .split('\n')
    .map((rawLine) => {
      const cr = rawLine.endsWith('\r') ? '\r' : '';
      const line = cr ? rawLine.slice(0, -1) : rawLine;
      if (multiline) {
        const closeAt = line.indexOf(multiline.quote);
        const mask = multiline.mask;
        if (closeAt !== -1) multiline = null;
        if (!mask || !line.slice(0, closeAt === -1 ? line.length : closeAt).trim()) return rawLine;
        counter.masked++;
        return `[REDACTED]${closeAt !== -1 ? line.slice(closeAt) : ''}${cr}`;
      }
      if (openDepth > 0) {
        openDepth += bracketDelta(line);
        return openMask ? maskStringLiterals(line, counter) + cr : rawLine;
      }
      const trimmed = line.trim();
      const sec = /^\[\[?([^\]]+)\]\]?/.exec(trimmed);
      if (sec) {
        inSensitiveSection = String(sec[1])
          .match(TOML_KEY_SEG_RE)
          ?.some((seg) => SENSITIVE_CONTAINER_KEY_RE.test(unescapeQuotedKey(seg))) ?? false;
        return rawLine;
      }
      if (!trimmed || trimmed.startsWith('#')) return rawLine;
      const kv = TOML_KV_RE.exec(line);
      if (!kv) return rawLine;
      const [, prefix, rawKeyPath, rhs] = kv;
      const segs = (rawKeyPath.match(TOML_KEY_SEG_RE) || []).map((s) => unescapeQuotedKey(s));
      const sensitive =
        inSensitiveSection || segs.some((s) => SENSITIVE_CONTAINER_KEY_RE.test(s) || SECRET_FIELD_KEY_RE.test(s));
      const rhsTrim = rhs.trimStart();
      const ml = /^("""|''')/.exec(rhsTrim);
      if (ml && rhsTrim.indexOf(ml[1], 3) === -1) {
        multiline = { quote: ml[1], mask: sensitive };
        if (sensitive && rhsTrim.slice(3).trim()) {
          counter.masked++;
          const leadWs = rhs.slice(0, rhs.length - rhsTrim.length);
          return `${prefix}${leadWs}${ml[1]}[REDACTED]${cr}`;
        }
        return rawLine;
      }
      if (ml) {
        if (!sensitive) return rawLine;
        counter.masked++;
        return `${prefix}${MASK}${cr}`;
      }
      if (rhsTrim.startsWith('[') || rhsTrim.startsWith('{')) {
        const depth = bracketDelta(rhs);
        if (depth > 0) {
          openDepth = depth;
          openMask = sensitive;
        }
      }
      if (!sensitive) {
        if (rhsTrim.startsWith('{') || rhsTrim.startsWith('[')) {
          const maskedInline = maskTomlInlineTable(rhs, counter);
          if (maskedInline !== rhs) return `${prefix}${maskedInline}${cr}`;
        }
        return rawLine;
      }
      return `${prefix}${maskStringLiterals(rhs, counter)}${cr}`;
    })
    .join('\n');
}

/**
 * Mask a YAML scalar (keeps anchors, tags and aliases; drops a trailing comment).
 *
 * @param {string} value
 * @param {{ masked: number }} counter
 * @returns {string}
 */
function maskYamlScalar(value, counter) {
  const m = /^((?:[&!]\S+\s+)*)(.*)$/.exec(value);
  const lead = m?.[1] || '';
  let scalar = (m?.[2] || '').trim();
  if (!scalar.startsWith('"') && !scalar.startsWith("'")) scalar = scalar.replace(/\s+#.*$/, '');
  if (!scalar || scalar.startsWith('*') || isPlaceholderValue(scalar)) return value;
  if (scalar.startsWith('{') || scalar.startsWith('[')) {
    // Flow mapping: mask each value after `:`. Flow sequence: mask each item.
    const re = scalar.startsWith('{')
      ? /(:\s*)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s,{}[\]"'][^,{}[\]]*?)(?=\s*[,}])/g
      : /([[,]\s*)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s,{}[\]"'][^,{}[\]]*?)(?=\s*[,\]])/g;
    const masked = scalar.replace(re, (whole, sep, v) => {
      if (isPlaceholderValue(v)) return whole;
      counter.masked++;
      return `${sep}${MASK}`;
    });
    return `${lead}${masked}`;
  }
  const envItem = /^([A-Za-z_][A-Za-z0-9_]*=)(.*)$/.exec(scalar);
  if (envItem) {
    if (isPlaceholderValue(envItem[2])) return value;
    counter.masked++;
    return `${lead}"${envItem[1]}[REDACTED]"`;
  }
  counter.masked++;
  return `${lead}${MASK}`;
}

/**
 * @param {string} src
 * @param {{ masked: number }} counter
 * @returns {string}
 */
function maskYaml(src, counter) {
  let containerIndent = -1;
  let blockIndent = -1;
  let blockMask = false;
  return src
    .split('\n')
    .map((rawLine) => {
      const cr = rawLine.endsWith('\r') ? '\r' : '';
      const line = cr ? rawLine.slice(0, -1) : rawLine;
      const indent = /^[ \t]*/.exec(line)[0].length;
      if (!line.trim()) return rawLine;
      if (blockIndent >= 0) {
        if (indent > blockIndent) {
          if (!blockMask) return rawLine;
          counter.masked++;
          return `${line.slice(0, indent)}[REDACTED]${cr}`;
        }
        blockIndent = -1;
      }
      if (line.trim().startsWith('#')) return rawLine;
      // A compact sequence (`env:` then `- A=b` at the same column) stays inside the container.
      if (containerIndent >= 0 && (indent < containerIndent || (indent === containerIndent && !/^[ \t]*-(?:[ \t]|$)/.test(line)))) {
        containerIndent = -1;
      }
      const inContainer = containerIndent >= 0;
      const [, lead, rest] = /^([ \t]*(?:-[ \t]+)*)(.*)$/.exec(line) || ['', '', line];
      const kv = /^("(?:[^"\\]|\\.)*"|'[^']*'|[^\s#'"{[\]][^:#]*?)[ \t]*:(?:[ \t]+(.*))?$/.exec(rest);
      if (kv) {
        const key = unescapeQuotedKey(kv[1]);
        const value = kv[2] || '';
        const isContainer = SENSITIVE_CONTAINER_KEY_RE.test(key);
        const sensitive = inContainer || isContainer || SECRET_FIELD_KEY_RE.test(key);
        const valueNoComment = value.trim().replace(/^#.*$/, '');
        const valueCore = valueNoComment.replace(/^(?:[&!]\S+\s*)*/, '');
        if (/^[|>]/.test(valueCore)) {
          blockIndent = lead.length;
          blockMask = sensitive;
          return rawLine;
        }
        if (!valueCore) {
          if ((isContainer || SECRET_FIELD_KEY_RE.test(key)) && !inContainer) containerIndent = lead.length;
          return rawLine;
        }
        if (!sensitive) {
          if (valueCore.startsWith('{') || valueCore.startsWith('[')) {
            const maskedFlow = maskYamlFlowMapping(value, counter);
            if (maskedFlow !== value) {
              const valueStart = line.length - value.length;
              return `${line.slice(0, valueStart)}${maskedFlow}${cr}`;
            }
          }
          return rawLine;
        }
        const valueStart = line.length - value.length;
        return `${line.slice(0, valueStart)}${maskYamlScalar(value, counter)}${cr}`;
      }
      if (!inContainer) return rawLine;
      if (lead.includes('-') && rest) return `${lead}${maskYamlScalar(rest, counter)}${cr}`;
      if (!rest || isPlaceholderValue(rest)) return rawLine;
      counter.masked++;
      return `${line.slice(0, indent)}[REDACTED]${cr}`;
    })
    .join('\n');
}

/**
 * Structurally mask credential values in a JSON/JSONC, TOML or YAML config without changing its layout:
 * every string under an `env`/`environment`/`headers`/`http_headers`/`secrets` container, and every value of a
 * secret-named key, becomes `"[REDACTED]"`. Placeholders (`${VAR}`, `[REDACTED]`, empty) stay as they are.
 *
 * @param {string} rawText
 * @param {{ format?: 'json' | 'toml' | 'yaml' | null, filePath?: string }} [opts]
 * @returns {{ text: string, masked: number, format: 'json' | 'toml' | 'yaml' | null }}
 * @feature secret-redaction
 * @boundary Masks env, header and secret-key values in JSON/JSONC/TOML/YAML config text by structure.
 */
export function maskStructuredSecrets(rawText, opts = {}) {
  const src = String(rawText ?? '');
  const format = opts.format === undefined ? inferStructuredFormat(opts.filePath, src) : opts.format;
  const counter = { masked: 0 };
  if (!src || !format) return { text: src, masked: 0, format: format || null };
  const text = format === 'toml' ? maskToml(src, counter) : format === 'yaml' ? maskYaml(src, counter) : maskJson(src, counter);
  return { text, masked: counter.masked, format };
}

/**
 * Structural masking followed by the regex secret scrub: the text that diff and preview surfaces may show.
 *
 * @param {string} rawText
 * @param {{ format?: 'json' | 'toml' | 'yaml' | null, filePath?: string, homeDir?: string }} [opts]
 * @returns {string}
 * @feature secret-redaction
 * @boundary Returns config text safe to render: structural env/header masking plus regex secret redaction.
 */
export function redactStructuredConfigText(rawText, opts = {}) {
  const src = String(rawText ?? '');
  if (!src) return '';
  const { text } = maskStructuredSecrets(src, opts);
  return redactSecretsText(text, opts.homeDir === undefined ? {} : { homeDir: opts.homeDir });
}

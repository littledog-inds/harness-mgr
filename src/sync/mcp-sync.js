// Cross-format MCP sync engine (JSON <-> Codex TOML) with strict secret refusal,
// native env-var reference translation, multiline/array-table-aware TOML parsing,
// hash-guarded drift protection, and verified pre-mutation backups (Issue #289).

import path from 'node:path';
import { editOpenCodeJsonc, isOpenCodeV2, mcpMap, openCodeServers, setMcpMap } from '../opencode-mcp.js';
import { checkOpenCodeSyncLayer, guardOpenCodeSource, readOpenCodeLayer, recoverOpenCodeBaseline } from './opencode-layer.js';
import { resolveOpenCodeMcpConfig } from '../ecosystem/mcp-paths.js';
import { jsonDeepEqual } from '../json-equal.js';
import { jsoncAstToPlain, parseUniqueJsoncWithSpans } from '../jsonc.js';
import {
  assertSafeProjectPath,
  buildSyncDiffPreview,
  summarizeSyncDiff,
  withSyncCommitLock,
  classifyTargetDrift,
  createSyncPreMutationBackup,
  getBaselineEntry,
  loadSyncBaselines,
  checkSyncOutputSize,
  isSameFilePath,
  normalizeDriftPolicy,
  readFileUtf8Safe,
  sha256Hex,
  updateSyncBaselines,
  verifyExpectedFileState,
  writeManagedFileAtomic,
} from './drift-store.js';
import {
  parseJsoncSafe,
  parseTomlStringValue,
} from '../ecosystem/shared.js';
import {
  redactPemBlocks,
  redactSecretsText,
  redactStandaloneJwts,
  redactUrlMatch,
} from '../redaction.js';
import { lstatSafe } from '../fs-safe.js';
import { advanceTomlMultilineState } from '../toml-scan.js';

export const DEFAULT_MCP_SOURCES = Object.freeze(['hm.mcp.json', '.mcp.json']);

/**
 * Supported cross-format MCP sync targets relative to project root.
 */
export const MCP_SYNC_TARGETS = Object.freeze([
  Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    relPath: '.mcp.json',
    format: 'claude-json',
    aliases: Object.freeze(['claude-code']),
  }),
  Object.freeze({
    id: 'gemini',
    label: 'Gemini CLI',
    relPath: '.gemini/settings.json',
    format: 'gemini-json',
    aliases: Object.freeze(['gemini-cli']),
  }),
  Object.freeze({
    id: 'opencode',
    label: 'OpenCode',
    relPath: 'opencode.json',
    format: 'opencode-json',
    aliases: Object.freeze([]),
  }),
  Object.freeze({
    id: 'cursor',
    label: 'Cursor',
    relPath: '.cursor/mcp.json',
    format: 'cursor-json',
    aliases: Object.freeze(['cursor-ide']),
  }),
  Object.freeze({
    id: 'codex',
    label: 'Codex CLI',
    relPath: '.codex/config.toml',
    format: 'codex-toml',
    aliases: Object.freeze(['codex-cli']),
  }),
]);

const MCP_TARGET_ALIAS_MAP = new Map();
for (const t of MCP_SYNC_TARGETS) {
  MCP_TARGET_ALIAS_MAP.set(t.id, t);
  for (const alias of t.aliases) {
    MCP_TARGET_ALIAS_MAP.set(alias, t);
  }
}

export const VALID_MCP_TARGET_IDS = Object.freeze(MCP_SYNC_TARGETS.map((t) => t.id));

// --- Env-Var Placeholder Translation & Secret Refusal Heuristics ---

const ENV_REF_TOKEN_RE = /(?:\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\})/g;
const PURE_ENV_REF_RE = /^\s*(?:\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*))\s*$/;
const AUTH_SCHEME_ENV_REF_RE = /^\s*(Bearer|Basic|Token)\s+(?:\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}|\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*))\s*$/i;

// A value that is ONLY a bare `$VAR` reference, optionally behind an auth scheme (`Bearer $VAR`).
const BARE_ENV_REF_RE = /^(\s*(?:(?:Bearer|Basic|Token)\s+)?)\$([A-Za-z_][A-Za-z0-9_]*)(\s*)$/i;

const KNOWN_SECRET_TOKEN_RE =
  /(?:^|[\s"'=:,;/()[\]{}])(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|hf_[A-Za-z0-9]{16,}|sgp_[A-Za-z0-9]{16,}|dop_v1_[A-Za-z0-9]{16,}|pypi-[A-Za-z0-9_-]{16,})(?=$|[\s"'=:,;/()[\]{}])/i;

const LITERAL_AUTH_SCHEME_RE = /\b(?:Bearer|Basic|Token)\s+([^\s]+)/i;

const SECRET_KEY_NAME_RE =
  /(?:^|[_.-])(?:api[_-]?keys?|access[_-]?keys?(?:[_-]?id)?|secret[_-]?keys?|private[_-]?keys?|signing[_-]?keys?|client[_-]?secrets?|webhook[_-]?secrets?|access[_-]?tokens?|refresh[_-]?tokens?|auth[_-]?tokens?|id[_-]?tokens?|session[_-]?tokens?|security[_-]?tokens?|passwords?|passwd|pwd|tokens?|secrets?|credentials?|authorization|proxy[_-]?authorization|set[_-]?cookie|cookies?|bearer|pat|jwt|key)(?:$|[_.-])/i;

// Credential names that carry no delimiter around the secret word (`PGPASSWORD`, `GITHUBTOKEN`), and
// connection-string variables (`DATABASE_URL`) whose literal value normally embeds a password.
const CREDENTIAL_NAME_SUBSTRING_RE =
  /pass(?:word|wd|phrase)|secret|api[_-]?key|credential|token$|(?:^|[_.-])(?:dsn|connection[_-]?string)$|(?:database|db|redis|mongo(?:db)?|postgres(?:ql)?|pg|mysql|amqp|broker)[_-]?(?:url|uri|dsn)$/i;

const HAS_ENV_REF_RE = new RegExp(ENV_REF_TOKEN_RE.source);

const RESERVED_SERVER_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

const SECRET_CLI_FLAG_RE =
  /^--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|cookie|user|proxy-user|u|U|b)$/i;

const SECRET_CLI_FLAG_EQ_RE =
  /^(--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|cookie|user|proxy-user))=(.+)$/i;

const ENV_ASSIGN_ARG_RE = /^([A-Za-z_][A-Za-z0-9_.-]{0,64})=(.+)$/;

/**
 * Extract the referenced environment variable name from a pure placeholder (`${VAR}`, `${env:VAR}`, `{env:VAR}`, `$VAR`).
 *
 * @param {unknown} val
 * @returns {string | null}
 */
export function extractEnvVarName(val) {
  if (typeof val !== 'string') return null;
  const m = PURE_ENV_REF_RE.exec(val);
  if (!m) return null;
  return m[1] || m[2] || m[3] || null;
}

/**
 * Extract `{ scheme, varName }` from an auth header like `Bearer ${TOKEN}` or `Bearer {env:TOKEN}`.
 *
 * @param {unknown} val
 * @returns {{ scheme: string, varName: string } | null}
 */
function extractAuthSchemeEnvRef(val) {
  if (typeof val !== 'string') return null;
  const m = AUTH_SCHEME_ENV_REF_RE.exec(val);
  if (!m) return null;
  const varName = m[2] || m[3] || m[4] || '';
  return varName ? { scheme: m[1], varName } : null;
}

/**
 * Normalize `{env:VAR}`, `${env:VAR}` and a bare `$VAR` (a whole value, or behind an auth scheme such
 * as `Bearer $VAR`) into canonical `${VAR}` syntax without resolving values. Every target renderer
 * then sees one syntax, so OpenCode gets `{env:VAR}` and Codex gets its native env fields. A `$VAR`
 * embedded inside a longer string is NOT a recognized reference and stays literal text.
 *
 * @param {string} val
 * @returns {string}
 */
function canonicalizeEnvRefs(val) {
  if (typeof val !== 'string') return String(val ?? '');
  const bare = BARE_ENV_REF_RE.exec(val);
  if (bare) return `${bare[1]}\${${bare[2]}}${bare[3]}`;
  return val.replace(ENV_REF_TOKEN_RE, (_m, g1, g2) => `\${${g1 || g2}}`);
}

/**
 * Translate canonical `${VAR}` references into Cursor's native `${env:VAR}` syntax.
 *
 * @param {string} val
 * @returns {string}
 */
function translateToCursorEnvRefs(val) {
  if (typeof val !== 'string') return String(val ?? '');
  return val.replace(ENV_REF_TOKEN_RE, (_m, g1, g2) => `\${env:${g1 || g2}}`);
}

/**
 * Translate canonical `${VAR}` / `${env:VAR}` references into OpenCode `{env:VAR}` syntax.
 *
 * @param {string} val
 * @returns {string}
 */
function translateToOpenCodeEnvRefs(val) {
  if (typeof val !== 'string') return String(val ?? '');
  return val.replace(ENV_REF_TOKEN_RE, (_m, g1, g2) => `{env:${g1 || g2}}`);
}

/**
 * Return true when a value is strictly a safe environment-variable placeholder (e.g. `${API_KEY}` or `{env:API_KEY}`).
 *
 * @param {unknown} val
 * @returns {boolean}
 */
export function isSafeEnvVarRef(val) {
  return extractEnvVarName(val) !== null;
}

/**
 * Return true when a key/header name denotes a sensitive secret/credential field.
 *
 * @param {unknown} key
 * @returns {boolean}
 */
export function isSecretKeyName(key) {
  if (typeof key !== 'string' || !key.trim()) return false;
  const trimmed = key.trim();
  if (/^has[_-]?auth$/i.test(trimmed)) return false;
  return SECRET_KEY_NAME_RE.test(trimmed) || CREDENTIAL_NAME_SUBSTRING_RE.test(trimmed);
}

/**
 * Compute Shannon entropy (bits/char) for high-entropy literal token detection.
 *
 * @param {string} str
 * @returns {number}
 */
function shannonEntropy(str) {
  if (!str || str.length === 0) return 0;
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    counts.set(ch, (counts.get(ch) || 0) + 1);
  }
  let entropy = 0;
  const len = str.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/**
 * Return true if an opaque single token looks like a high-entropy plaintext secret.
 *
 * @param {string} val
 * @returns {boolean}
 */
function looksLikeHighEntropySecret(val) {
  if (typeof val !== 'string') return false;
  const s = val.trim();
  if (s.length < 24 || /\s/.test(s)) return false;
  if (isSafeEnvVarRef(s)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return false;
  if (/^(?:[A-Za-z]:[\\/]|\/|\.\.?[\\/]|~[\\/])/.test(s)) return false;
  if (/^@[a-z0-9._-]+\/[a-z0-9._-]+(?:@[\w.-]+)?$/i.test(s)) return false;
  if (!/^[A-Za-z0-9._~+/=-]+$/.test(s)) return false;

  const hasLower = /[a-z]/.test(s);
  const hasUpper = /[A-Z]/.test(s);
  const hasDigit = /[0-9]/.test(s);
  const classes = (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0);
  if (classes < 2) return false;
  return shannonEntropy(s) >= 3.8;
}

/**
 * Mask safe `${ENV_VAR}` / `{env:ENV_VAR}` placeholders with a benign token.
 *
 * @param {string} str
 * @returns {string}
 */
function maskSafeEnvRefs(str) {
  return String(str).replace(ENV_REF_TOKEN_RE, 'HM_ENV_REF');
}

/**
 * Inspect a URL for embedded credentials, non-env-ref secret query params, fragments, or webhook capability paths.
 * Cleanly permits query params whose values are validated `${ENV_VAR}` placeholders (e.g. `?api_key=${API_KEY}`).
 *
 * @param {string} rawUrl
 * @returns {string | null}
 */
function inspectUrlForSecrets(rawUrl) {
  const maskedUrl = maskSafeEnvRefs(rawUrl);
  let parsed;
  try {
    parsed = new URL(maskedUrl);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) {
    return 'URL contains embedded userinfo credentials';
  }

  // Extract raw query parameter values before URL-decoding so validated ${ENV_VAR} params are excluded from literal checks
  const qIdx = rawUrl.indexOf('?');
  const hIdx = rawUrl.indexOf('#');
  const rawQueryStr =
    qIdx !== -1
      ? rawUrl.slice(qIdx + 1, hIdx !== -1 && hIdx > qIdx ? hIdx : rawUrl.length)
      : '';
  const nonRefQueryPairs = [];
  if (rawQueryStr) {
    for (const part of rawQueryStr.split('&')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      const rk = eq !== -1 ? part.slice(0, eq) : part;
      const rv = eq !== -1 ? part.slice(eq + 1) : '';
      let decKey = rk;
      let decVal = rv;
      try { decKey = decodeURIComponent(rk); } catch {}
      try { decVal = decodeURIComponent(rv); } catch {}
      if (isSafeEnvVarRef(rv) || isSafeEnvVarRef(decVal)) {
        continue;
      }
      if (isSecretKeyName(decKey) && decVal.trim() !== '') {
        return `URL query parameter "${decKey}" contains a plaintext secret`;
      }
      if (KNOWN_SECRET_TOKEN_RE.test(decVal) || looksLikeHighEntropySecret(decVal)) {
        return `URL query parameter "${decKey}" contains a secret-like token`;
      }
      nonRefQueryPairs.push(`${rk}=${rv}`);
    }
  }

  if (parsed.hash && parsed.hash.length > 1 && parsed.hash !== '#HM_ENV_REF') {
    return 'URL fragment may contain a capability secret';
  }

  // Check path/host & non-env-ref query params against redactUrlMatch (capability webhooks, opaque query tokens, etc.)
  const baseUrlWithoutRefParams = `${parsed.protocol}//${parsed.host}${parsed.pathname}${
    nonRefQueryPairs.length > 0 ? `?${nonRefQueryPairs.join('&')}` : ''
  }`;
  if (redactUrlMatch(baseUrlWithoutRefParams) !== baseUrlWithoutRefParams) {
    return 'URL contains credential or capability webhook secret';
  }

  return null;
}

/**
 * Detect whether a literal string value contains a plaintext secret, API key, JWT, Bearer token, PEM, or credential.
 *
 * @param {string} rawVal
 * @param {{ isUrl?: boolean, isHeader?: boolean }} [opts]
 * @returns {string | null}
 */
function detectLiteralSecretInValue(rawVal, opts = {}) {
  if (typeof rawVal !== 'string' || !rawVal.trim()) return null;
  if (isSafeEnvVarRef(rawVal)) return null;
  if (opts.isHeader && AUTH_SCHEME_ENV_REF_RE.test(rawVal)) return null;

  if (redactPemBlocks(rawVal) !== rawVal) {
    return 'contains PEM private key block';
  }
  if (KNOWN_SECRET_TOKEN_RE.test(rawVal)) {
    return 'matches known API key/token prefix';
  }
  if (redactStandaloneJwts(rawVal) !== rawVal) {
    return 'contains plaintext JWT token';
  }

  const authMatch = LITERAL_AUTH_SCHEME_RE.exec(rawVal);
  if (authMatch && authMatch[1] && !isSafeEnvVarRef(authMatch[1])) {
    return 'contains literal Bearer/Basic/Token credential';
  }

  if (opts.isUrl) {
    const urlIssue = inspectUrlForSecrets(rawVal);
    if (urlIssue) return urlIssue;
    // Strip validated ?k=${VAR} params before running generic text redactor
    const strippedUrl = rawUrlStripValidatedQueryParams(rawVal);
    const masked = maskSafeEnvRefs(strippedUrl);
    const redacted = redactSecretsText(masked);
    if (redacted !== masked && redacted.includes('[REDACTED')) {
      return 'flagged by secret redaction pipeline';
    }
    return null;
  }

  const masked = maskSafeEnvRefs(rawVal);
  const redacted = redactSecretsText(masked);
  if (redacted !== masked && redacted.includes('[REDACTED')) {
    return 'flagged by secret redaction pipeline';
  }

  if (looksLikeHighEntropySecret(rawVal)) {
    return 'contains high-entropy literal token (use ${ENV_VAR} reference instead)';
  }

  return null;
}

function rawUrlStripValidatedQueryParams(rawUrl) {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return rawUrl;
  const hIdx = rawUrl.indexOf('#');
  const base = rawUrl.slice(0, qIdx);
  const query = rawUrl.slice(qIdx + 1, hIdx !== -1 && hIdx > qIdx ? hIdx : rawUrl.length);
  const hash = hIdx !== -1 && hIdx > qIdx ? rawUrl.slice(hIdx) : '';
  const kept = [];
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const rv = eq !== -1 ? part.slice(eq + 1) : '';
    let decVal = rv;
    try { decVal = decodeURIComponent(rv); } catch {}
    if (isSafeEnvVarRef(rv) || isSafeEnvVarRef(decVal)) continue;
    kept.push(part);
  }
  return `${base}${kept.length > 0 ? `?${kept.join('&')}` : ''}${hash}`;
}

/**
 * Inspect an MCP server definition across `command`, `args`, `url`, `env`, and `headers`
 * for ANY plaintext secrets/tokens. Preserves validated `${ENV_VAR}` / `{env:ENV_VAR}` references cleanly.
 * Never returns raw secret values in findings.
 *
 * @param {string} serverName
 * @param {Record<string, any>} server
 * @returns {{ safe: boolean, findings: Array<{ server: string, field: string, reason: string }> }}
 */
export function inspectMcpServerForSecrets(serverName, server) {
  /** @type {Array<{ server: string, field: string, reason: string }>} */
  const findings = [];
  const addFinding = (field, reason) => {
    findings.push({
      server: String(serverName || 'unknown'),
      field,
      reason: redactSecretsText(String(reason || 'plaintext secret detected')),
    });
  };

  if (!server || typeof server !== 'object') {
    return { safe: true, findings };
  }

  // 1. url
  if (typeof server.url === 'string' && server.url.trim()) {
    const urlReason = detectLiteralSecretInValue(server.url, { isUrl: true });
    if (urlReason) addFinding('url', urlReason);
  }

  // 2. command
  if (typeof server.command === 'string' && server.command.trim()) {
    const cmdReason = detectLiteralSecretInValue(server.command);
    if (cmdReason) addFinding('command', cmdReason);
  }

  // 3. args (including --flag=${VAR}, --flag ${VAR}, KEY=${VAR}, -H "Authorization: Bearer ${VAR}")
  if (Array.isArray(server.args)) {
    for (let i = 0; i < server.args.length; i++) {
      const arg = String(server.args[i] ?? '');
      const eqMatch = SECRET_CLI_FLAG_EQ_RE.exec(arg);
      if (eqMatch) {
        const rhs = eqMatch[2].replace(/^["']|["']$/g, '');
        if (!rhs.trim() || isSafeEnvVarRef(rhs)) {
          continue;
        }
        addFinding(`args[${i}]`, `CLI flag "${eqMatch[1]}" carries a plaintext secret (use \${ENV_VAR})`);
        continue;
      }
      if (SECRET_CLI_FLAG_RE.test(arg) && i + 1 < server.args.length) {
        const nextVal = String(server.args[i + 1] ?? '').replace(/^["']|["']$/g, '');
        // ANY non-empty following value is the credential, including dash-prefixed ones (`--token -secret`).
        if (nextVal.trim()) {
          if (isSafeEnvVarRef(nextVal)) {
            i++;
            continue;
          }
          addFinding(`args[${i + 1}]`, `value for CLI flag "${arg}" is a plaintext secret (use \${ENV_VAR})`);
          i++;
          continue;
        }
      }
      const envAssign = ENV_ASSIGN_ARG_RE.exec(arg);
      if (envAssign && isSecretKeyName(envAssign[1])) {
        const rhs = envAssign[2].replace(/^["']|["']$/g, '');
        if (!rhs.trim() || isSafeEnvVarRef(rhs)) {
          continue;
        }
        addFinding(`args[${i}]`, `argument "${envAssign[1]}" contains a plaintext secret (use \${ENV_VAR})`);
        continue;
      }
      if (/^--?H$|^--header$/i.test(arg) && i + 1 < server.args.length) {
        const hdrArg = String(server.args[i + 1] ?? '');
        const colonIdx = hdrArg.indexOf(':');
        if (colonIdx > 0) {
          const hKey = hdrArg.slice(0, colonIdx).trim();
          const hVal = hdrArg.slice(colonIdx + 1).trim();
          if (isSecretKeyName(hKey)) {
            if (!hVal || isSafeEnvVarRef(hVal) || AUTH_SCHEME_ENV_REF_RE.test(hVal)) {
              i++;
              continue;
            }
            addFinding(`args[${i + 1}]`, `header "${hKey}" contains a plaintext secret (use \${ENV_VAR})`);
            i++;
            continue;
          }
        }
      }
      const argReason = detectLiteralSecretInValue(arg, { isUrl: /^[a-z][a-z0-9+.-]*:\/\//i.test(arg) });
      if (argReason) addFinding(`args[${i}]`, argReason);
    }
  }

  // 4. env
  if (server.env && typeof server.env === 'object' && !Array.isArray(server.env)) {
    for (const [k, rawV] of Object.entries(server.env)) {
      if (rawV === null || rawV === undefined) continue;
      const v = String(rawV);
      if (!v.trim()) continue;
      if (isSafeEnvVarRef(v)) continue;
      if (isSecretKeyName(k)) {
        addFinding(`env.${k}`, `secret env variable "${k}" has a plaintext value (use \${${k}} reference instead)`);
        continue;
      }
      const valReason = detectLiteralSecretInValue(v);
      if (valReason) addFinding(`env.${k}`, valReason);
    }
  }

  // 5. headers
  if (server.headers && typeof server.headers === 'object' && !Array.isArray(server.headers)) {
    for (const [k, rawV] of Object.entries(server.headers)) {
      if (rawV === null || rawV === undefined) continue;
      const v = String(rawV);
      if (!v.trim()) continue;
      if (isSafeEnvVarRef(v) || AUTH_SCHEME_ENV_REF_RE.test(v)) continue;
      if (isSecretKeyName(k)) {
        addFinding(`headers.${k}`, `secret header "${k}" has a plaintext value (use \${ENV_VAR} reference instead)`);
        continue;
      }
      const valReason = detectLiteralSecretInValue(v, { isHeader: true });
      if (valReason) addFinding(`headers.${k}`, valReason);
    }
  }

  return { safe: findings.length === 0, findings };
}

// --- Target resolution ---

// Names that an earlier sync wrote to a target (`managedServers`) and that the canonical source no
// longer has: they are removed from that target. Target-only servers were never managed, and a
// server that is still in the source but refused (plaintext secret) is left alone.
/** @param {any} baselineEntry @param {Set<string>} activeNames @param {Set<string>} protectedNames @returns {string[]} */
const staleManagedNames = (baselineEntry, activeNames, protectedNames) =>
  Array.isArray(baselineEntry?.managedServers)
    ? baselineEntry.managedServers.filter((n) => !activeNames.has(n) && !protectedNames.has(n))
    : [];
// Baselines written before `managedServers` existed only have `servers` (every name in the target).
/** @param {any} baselineEntry @returns {string[]} */
const managedNamesOf = (baselineEntry) =>
  Array.isArray(baselineEntry?.managedServers) ? baselineEntry.managedServers
    : Array.isArray(baselineEntry?.servers) ? baselineEntry.servers : [];

function projectMcpTarget(target, dir, warnings = []) {
  if (target.id !== 'opencode') return target;
  const { file, warning } = resolveOpenCodeMcpConfig(dir);
  if (warning) warnings.push(warning);
  return { ...target, relPath: path.basename(file) };
}

/**
 * Parse and validate `--targets` for MCP sync.
 * Explicitly provided empty lists (e.g. `--targets ,` or `--targets ""`) are rejected.
 *
 * @param {string | string[] | null | undefined} rawTargets
 * @returns {{ ok: boolean, targets: Array<typeof MCP_SYNC_TARGETS[number]>, invalid: string[] }}
 */
export function resolveMcpSyncTargets(rawTargets) {
  if (rawTargets === null || rawTargets === undefined) {
    return { ok: true, targets: [...MCP_SYNC_TARGETS], invalid: [] };
  }
  const tokens = (Array.isArray(rawTargets) ? rawTargets : String(rawTargets).split(','))
    .map((s) => String(s ?? '').trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) {
    return { ok: false, targets: [], invalid: ['<empty>'] };
  }
  /** @type {Array<typeof MCP_SYNC_TARGETS[number]>} */
  const out = [];
  const seen = new Set();
  const invalid = [];
  let wantsAll = false;
  for (const tok of tokens) {
    if (tok === 'all') {
      wantsAll = true;
      continue;
    }
    const found = MCP_TARGET_ALIAS_MAP.get(tok);
    if (!found) {
      invalid.push(tok);
      continue;
    }
    if (!seen.has(found.id)) {
      seen.add(found.id);
      out.push(found);
    }
  }
  // Validate EVERY token before expanding `all` so `--targets typo,all` is still a usage error.
  if (invalid.length > 0) {
    return { ok: false, targets: [], invalid };
  }
  if (wantsAll) {
    return { ok: true, targets: [...MCP_SYNC_TARGETS], invalid: [] };
  }
  if (out.length === 0) {
    return { ok: false, targets: [], invalid: ['<empty>'] };
  }
  return { ok: true, targets: out, invalid: [] };
}

// --- Canonical MCP Normalization (dialect-aware) ---

/**
 * Infer JSON MCP source dialect and root key so pull writes back into the exact source schema.
 *
 * @param {Record<string, any>} obj
 * @param {string} absPath
 * @returns {{ rootKey: string, dialect: 'claude-json' | 'gemini-json' | 'opencode-json' | 'cursor-json' }}
 */
function detectJsonMcpSourceSchema(obj, absPath) {
  let rootKey = 'mcpServers';
  if (Object.prototype.hasOwnProperty.call(obj, 'mcpServers') && obj.mcpServers && typeof obj.mcpServers === 'object') {
    rootKey = 'mcpServers';
  } else if (Object.prototype.hasOwnProperty.call(obj, 'mcp') && obj.mcp && typeof obj.mcp === 'object') {
    rootKey = 'mcp';
  } else if (Object.prototype.hasOwnProperty.call(obj, 'servers') && obj.servers && typeof obj.servers === 'object') {
    rootKey = 'servers';
  } else if (Object.prototype.hasOwnProperty.call(obj, 'mcp_servers') && obj.mcp_servers && typeof obj.mcp_servers === 'object') {
    rootKey = 'mcp_servers';
  }

  const normPath = absPath.replace(/\\/g, '/').toLowerCase();
  /** @type {'claude-json' | 'gemini-json' | 'opencode-json' | 'cursor-json'} */
  let dialect = 'claude-json';
  if (rootKey === 'mcp' || normPath.endsWith('/opencode.json') || normPath.endsWith('/opencode.jsonc')) {
    dialect = 'opencode-json';
  } else if (normPath.includes('/.gemini/') && normPath.endsWith('/settings.json')) {
    dialect = 'gemini-json';
  } else if (normPath.includes('/.cursor/') && normPath.endsWith('/mcp.json')) {
    dialect = 'cursor-json';
  } else {
    const entries = obj[rootKey] && typeof obj[rootKey] === 'object' ? Object.values(obj[rootKey]) : [];
    if (entries.some((e) => e && typeof e === 'object' && typeof e.httpUrl === 'string')) {
      dialect = 'gemini-json';
    }
  }
  return { rootKey, dialect };
}

/**
 * Normalize a raw server config entry (Claude/Cursor/Gemini/OpenCode/Codex) into a canonical MCP definition.
 * Dialect-aware so Gemini `url` (SSE) vs `httpUrl` (streamable HTTP) and OpenCode `{env:VAR}` round-trip cleanly.
 *
 * @param {string} name
 * @param {Record<string, any>} raw
 * @param {{ dialect?: string }} [opts]
 */
export function normalizeMcpServerDef(name, raw, opts = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const cleanName = String(name || '').trim();
  if (!cleanName) return null;
  const dialect = opts?.dialect || 'claude-json';

  let command = null;
  /** @type {string[]} */
  let args = [];

  if (Array.isArray(raw.command)) {
    const parts = raw.command.map((x) => String(x ?? ''));
    command = parts[0] ? canonicalizeEnvRefs(parts[0].trim()) : null;
    args = parts.slice(1);
  } else if (typeof raw.command === 'string' && raw.command.trim()) {
    command = canonicalizeEnvRefs(raw.command.trim());
    if (Array.isArray(raw.args)) {
      args = raw.args.map((x) => String(x ?? ''));
    }
  }

  let url = null;
  const hasHttpUrl = typeof raw.httpUrl === 'string' && raw.httpUrl.trim().length > 0;
  const hasPlainUrl = typeof raw.url === 'string' && raw.url.trim().length > 0;
  for (const cand of [raw.httpUrl, raw.url, raw.serverUrl, raw.endpoint]) {
    if (typeof cand === 'string' && cand.trim()) {
      url = canonicalizeEnvRefs(cand.trim());
      break;
    }
  }

  const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : typeof raw.transport === 'string' ? raw.transport.trim().toLowerCase() : '';
  /** @type {'stdio' | 'http' | 'sse'} */
  let transport = 'stdio';
  if (rawType === 'sse') {
    transport = 'sse';
  } else if (rawType === 'http' || rawType === 'remote' || rawType === 'streamable-http' || rawType === 'streamablehttp') {
    transport = 'http';
  } else if (!command && url) {
    // Gemini distinguishes SSE (`url`) from streamable HTTP (`httpUrl`)
    if (dialect === 'gemini-json' && hasPlainUrl && !hasHttpUrl) {
      transport = 'sse';
    } else {
      transport = 'http';
    }
  } else {
    transport = 'stdio';
  }

  /** @type {Record<string, string> | null} */
  let env = null;
  const envSrc =
    raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)
      ? raw.env
      : raw.environment && typeof raw.environment === 'object' && !Array.isArray(raw.environment)
        ? raw.environment
        : null;
  if (envSrc) {
    const entries = Object.entries(envSrc)
      .filter(([k, v]) => typeof k === 'string' && k.trim() && v !== undefined && v !== null)
      .sort(([a], [b]) => a.localeCompare(b));
    if (entries.length > 0) {
      env = Object.fromEntries(entries.map(([k, v]) => [k, canonicalizeEnvRefs(String(v))]));
    }
  }

  /** @type {Record<string, string> | null} */
  let headers = null;
  const hdrSrc =
    raw.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers)
      ? raw.headers
      : raw.http_headers && typeof raw.http_headers === 'object' && !Array.isArray(raw.http_headers)
        ? raw.http_headers
        : null;
  if (hdrSrc) {
    const entries = Object.entries(hdrSrc)
      .filter(([k, v]) => typeof k === 'string' && k.trim() && v !== undefined && v !== null)
      .sort(([a], [b]) => a.localeCompare(b));
    if (entries.length > 0) {
      headers = Object.fromEntries(entries.map(([k, v]) => [k, canonicalizeEnvRefs(String(v))]));
    }
  }

  const disabled = raw.disabled === true || raw.enabled === false;
  const cwd = typeof raw.cwd === 'string' && raw.cwd.trim() ? canonicalizeEnvRefs(raw.cwd.trim()) : null;

  return {
    name: cleanName,
    transport,
    command,
    args: args.map((a) => canonicalizeEnvRefs(a)),
    url,
    env,
    headers,
    cwd,
    disabled,
  };
}

/**
 * Check that a normalized MCP server can start: a stdio server needs a non-empty `command`, a remote
 * (`http`/`sse`) server needs a non-empty `url`. Returns the problem, or `null` when the server is valid.
 *
 * @param {{ transport?: string, command?: string | null, url?: string | null } | null | undefined} server
 * @returns {string | null}
 */
export function validateMcpServerDef(server) {
  if (!server || typeof server !== 'object') return 'definition is not an object';
  if (RESERVED_SERVER_NAMES.has(String(/** @type {any} */ (server).name ?? ''))) {
    return 'server name is reserved (`__proto__`, `constructor` and `prototype` are not allowed)';
  }
  if (server.transport === 'http' || server.transport === 'sse') {
    return typeof server.url === 'string' && server.url.trim()
      ? null
      : `remote (${server.transport}) server needs a non-empty "url"`;
  }
  return typeof server.command === 'string' && server.command.trim()
    ? null
    : 'stdio server needs a non-empty "command"';
}

/**
 * Parse canonical MCP definitions from a JSON/JSONC object (`mcpServers`, `mcp`, `servers`, or `mcp_servers`).
 *
 * @param {Record<string, any>} obj
 * @param {{ dialect?: string, rootKey?: string }} [opts]
 */
export function extractCanonicalServersFromJson(obj, opts = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  const root = opts.rootKey
    ? mcpMap(obj, opts.rootKey)
    : obj.mcpServers || openCodeServers(obj.mcp) || obj.servers || obj.mcp_servers || null;
  if (!root || typeof root !== 'object' || Array.isArray(root)) return [];
  const servers = [];
  for (const [name, cfg] of Object.entries(root)) {
    const norm = normalizeMcpServerDef(name, cfg, { dialect: opts.dialect });
    if (norm) servers.push(norm);
  }
  return servers;
}

const MCP_JSON_ROOT_KEYS = Object.freeze(['mcpServers', 'mcp', 'servers', 'mcp_servers']);

/**
 * Check that a JSON MCP document HAS a recognized server map key. A document without one (a typo such
 * as `mcpServer`) is an error, never "no servers": read as empty, it would plan the removal of every
 * managed server. An intentionally empty config is written as `"mcpServers": {}`.
 *
 * @param {Record<string, any>} obj
 * @param {readonly string[]} [keys]
 * @returns {string | null} the problem, or `null` when a recognized key is present
 */
function findMissingMcpServerMap(obj, keys = MCP_JSON_ROOT_KEYS) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 'document is not a JSON object';
  if (keys.some((key) => Object.hasOwn(obj, key))) return null;
  const expected = keys.map((k) => `"${k}"`).join(' or ');
  return `no MCP server map found (expected a top-level ${expected} object; write "${keys[0]}": {} for an empty config)`;
}

/**
 * Find server names that are empty or that collide after normalization (`demo` and ` demo` both
 * become `demo`). Either case is an error: one definition would silently replace or drop the other.
 *
 * @param {Iterable<string>} rawNames
 * @returns {string[]} one message per problem
 */
function findMcpServerNameProblems(rawNames) {
  /** @type {string[]} */
  const problems = [];
  /** @type {Map<string, string>} */
  const seen = new Map();
  for (const rawName of rawNames) {
    const clean = String(rawName ?? '').trim();
    if (!clean) {
      problems.push(`${JSON.stringify(rawName)}: server name is empty`);
      continue;
    }
    const first = seen.get(clean);
    if (first !== undefined) {
      problems.push(`server names ${JSON.stringify(first)} and ${JSON.stringify(rawName)} collide (both normalize to "${clean}")`);
    } else {
      seen.set(clean, rawName);
    }
  }
  return problems;
}

/**
 * Find MCP server maps that are present but malformed (`"mcpServers": null`, an array, a string...).
 * A malformed map must stop sync with an error: read as "no servers", it would plan the removal of
 * every managed server.
 *
 * @param {Record<string, any>} obj
 * @param {readonly string[]} [keys]
 * @returns {string[]} one message per malformed map
 */
function findMalformedMcpServerMaps(obj, keys = MCP_JSON_ROOT_KEYS) {
  const problems = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return problems;
  for (const key of keys) {
    if (!Object.hasOwn(obj, key)) continue;
    const val = mcpMap(obj, key);
    if (val && typeof val === 'object' && !Array.isArray(val)) continue;
    const found = val === null ? 'null' : Array.isArray(val) ? 'an array' : `a ${typeof val}`;
    problems.push(`"${key}" must be an object that maps server names to definitions (found ${found})`);
  }
  return problems;
}

// --- Multiline-String & Array-of-Tables-Aware Codex TOML Parser & Updater ---

/**
 * Read a quoted TOML key segment that starts at `s[i]` (`"` basic or `'` literal) and decode the
 * basic-string escapes (`\u0061`, `\"`, `\\`...), so `["d\u0065mo"]` and `[demo]` name the same server.
 *
 * @param {string} s
 * @param {number} i
 * @returns {{ value: string, next: number, closed: boolean }}
 */
function readTomlQuotedKey(s, i) {
  const q = s[i];
  i++;
  let value = '';
  while (i < s.length && s[i] !== q) {
    if (q === '"' && s[i] === '\\' && i + 1 < s.length) {
      const next = s[i + 1];
      const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' }[next];
      if (simple !== undefined) {
        value += simple;
        i += 2;
        continue;
      }
      const hexLen = next === 'u' ? 4 : next === 'U' ? 8 : next === 'x' ? 2 : 0;
      const hex = s.slice(i + 2, i + 2 + hexLen);
      const cp = hexLen && hex.length === hexLen && /^[0-9A-Fa-f]+$/.test(hex) ? parseInt(hex, 16) : -1;
      if (cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
        value += String.fromCodePoint(cp);
        i += 2 + hexLen;
        continue;
      }
      value += next;
      i += 2;
      continue;
    }
    value += s[i++];
  }
  const closed = i < s.length && s[i] === q;
  return { value, next: closed ? i + 1 : i, closed };
}

function formatTomlKey(key) {
  const s = String(key ?? '');
  if (/^[A-Za-z0-9_-]+$/.test(s)) return s;
  return formatTomlString(s);
}

function formatTomlString(val) {
  const s = String(val ?? '');
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const code = s.charCodeAt(i);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

function parseTomlHeaderSegments(headerBody) {
  const segs = [];
  let i = 0;
  const s = headerBody.trim();
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) break;
    if (s[i] === '"' || s[i] === "'") {
      const read = readTomlQuotedKey(s, i);
      i = read.next;
      segs.push(read.value);
    } else {
      let tok = '';
      while (i < s.length && s[i] !== '.' && s[i] !== ' ' && s[i] !== '\t') {
        tok += s[i++];
      }
      if (tok) segs.push(tok);
    }
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (s[i] === '.') i++;
  }
  return segs;
}

/**
 * Parse a TOML `[table]` or `[[array.of.tables]]` header line (must only be called outside multiline strings).
 *
 * @param {string} line
 * @returns {{ isArrayTable: boolean, segments: string[] } | null}
 */
function parseTomlHeaderLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  const isArrayTable = trimmed.startsWith('[[');
  const openLen = isArrayTable ? 2 : 1;
  let inQuote = '';
  let closeIdx = -1;

  for (let i = openLen; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inQuote) {
      if (inQuote === '"' && ch === '\\') {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (isArrayTable) {
      if (ch === ']' && trimmed[i + 1] === ']') {
        closeIdx = i;
        break;
      }
    } else if (ch === ']') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return null;
  const trailing = trimmed.slice(closeIdx + openLen).trim();
  if (trailing && !trailing.startsWith('#')) return null;
  const segments = parseTomlHeaderSegments(trimmed.slice(openLen, closeIdx));
  return segments.length > 0 ? { isArrayTable, segments } : null;
}

/**
 * Structurally scan a TOML document into ordered sections, tracking multiline strings (`"""`/`'''`)
 * and BOTH `[table]` and `[[array.of.tables]]` boundaries so strings never look like tables and
 * `[[...]]` tables are never swallowed by a preceding `[mcp_servers.<name>]` section.
 *
 * @param {string} tomlText
 * @returns {Array<{
 *   isArrayTable: boolean,
 *   segments: string[] | null,
 *   mcpName: string | null,
 *   mcpSub: string | null,
 *   lines: string[],
 *   lineMultilineBefore: Array<null | '"""' | "'''">,
 * }>}
 */
function scanTomlSections(tomlText) {
  const raw = typeof tomlText === 'string' ? tomlText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : '';
  const lines = raw.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  /** @type {Array<{ isArrayTable: boolean, segments: string[] | null, mcpName: string | null, mcpSub: string | null, lines: string[], lineMultilineBefore: Array<null | '"""' | "'''"> }>} */
  const sections = [];
  let cur = {
    isArrayTable: false,
    segments: /** @type {string[] | null} */ (null),
    mcpName: /** @type {string | null} */ (null),
    mcpSub: /** @type {string | null} */ (null),
    lines: /** @type {string[]} */ ([]),
    lineMultilineBefore: /** @type {Array<null | '"""' | "'''">} */ ([]),
  };

  /** @type {null | '"""' | "'''"} */
  let mlState = null;

  for (const line of lines) {
    if (mlState === null) {
      const hdr = parseTomlHeaderLine(line);
      if (hdr) {
        if (cur.lines.length > 0 || cur.segments !== null) {
          sections.push(cur);
        }
        const isMcp = !hdr.isArrayTable && hdr.segments.length >= 2 && hdr.segments[0].toLowerCase() === 'mcp_servers';
        cur = {
          isArrayTable: hdr.isArrayTable,
          segments: hdr.segments,
          mcpName: isMcp ? hdr.segments[1] : null,
          mcpSub: isMcp && hdr.segments[2] ? hdr.segments[2].toLowerCase() : null,
          lines: [line],
          lineMultilineBefore: [null],
        };
        mlState = advanceTomlMultilineState(line, null);
        continue;
      }
    }
    cur.lines.push(line);
    cur.lineMultilineBefore.push(mlState);
    mlState = advanceTomlMultilineState(line, mlState);
  }
  if (cur.lines.length > 0 || cur.segments !== null) {
    sections.push(cur);
  }
  return sections;
}

/**
 * Parse a `key = value` line, including quoted and dotted keys (`env.FOO = "x"`).
 * `key` is the FIRST key segment, `rest` the remaining dotted segments, and `rhsCol` the column in
 * the ORIGINAL line where the value starts (so callers can scan the complete value).
 *
 * @param {string} line
 * @returns {{ key: string, rest: string[], rhs: string, rhsCol: number } | null}
 */
function parseTomlKeyValueLine(line) {
  const indent = line.length - line.trimStart().length;
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) return null;
  /** @type {string[]} */
  const segs = [];
  let i = 0;
  for (;;) {
    let seg = '';
    if (trimmed[i] === '"' || trimmed[i] === "'") {
      const read = readTomlQuotedKey(trimmed, i);
      if (!read.closed) return null;
      seg = read.value;
      i = read.next;
    } else {
      while (i < trimmed.length && /[A-Za-z0-9_-]/.test(trimmed[i])) {
        seg += trimmed[i++];
      }
    }
    if (!seg) return null;
    segs.push(seg);
    while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i++;
    if (trimmed[i] !== '.') break;
    i++;
    while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i++;
  }
  if (trimmed[i] !== '=') return null;
  return { key: segs[0], rest: segs.slice(1), rhs: trimmed.slice(i + 1).trim(), rhsCol: indent + i + 1 };
}

/**
 * Find the last line occupied by the TOML value that starts at `lines[startIdx][startCol]`.
 * Tracks the FULL value: basic/literal strings, multiline strings (`"""`/`'''`), nested arrays and
 * inline tables, and `#` comments, so a `]`, `}` or `#` inside a quoted string never ends the value.
 *
 * @param {string[]} lines
 * @param {number} startIdx
 * @param {number} startCol
 * @returns {number}
 */
function findTomlValueEndLine(lines, startIdx, startCol) {
  return scanTomlValueEnd(lines, startIdx, startCol).endIdx;
}

/**
 * Same scan as `findTomlValueEndLine`, plus `closed`: false when the document ends inside a multiline
 * string, an array or an inline table.
 *
 * @param {string[]} lines
 * @param {number} startIdx
 * @param {number} startCol
 * @returns {{ endIdx: number, closed: boolean }}
 */
function scanTomlValueEnd(lines, startIdx, startCol) {
  let depth = 0;
  /** @type {null | '"""' | "'''"} */
  let ml = null;
  for (let li = startIdx; li < lines.length; li++) {
    const line = lines[li];
    let i = li === startIdx ? startCol : 0;
    while (i < line.length) {
      if (ml) {
        if (ml === '"""' && line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line.startsWith(ml, i)) {
          // Up to two extra quotes directly before the delimiter belong to the string content.
          let q = 3;
          while (q < 5 && line[i + q] === ml[0]) q++;
          i += q;
          ml = null;
          continue;
        }
        i++;
        continue;
      }
      const ch = line[i];
      if (ch === '#') break;
      if (line.startsWith('"""', i)) {
        ml = '"""';
        i += 3;
        continue;
      }
      if (line.startsWith("'''", i)) {
        ml = "'''";
        i += 3;
        continue;
      }
      if (ch === '"') {
        i++;
        while (i < line.length && line[i] !== '"') i += line[i] === '\\' ? 2 : 1;
        i++;
        continue;
      }
      if (ch === "'") {
        i++;
        while (i < line.length && line[i] !== "'") i++;
        i++;
        continue;
      }
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      i++;
    }
    if (ml === null && depth === 0) return { endIdx: li, closed: true };
  }
  return { endIdx: lines.length - 1, closed: false };
}

/**
 * Check the statement structure of a TOML document: every table header is closed and well formed,
 * every other statement is a `key = value` pair, and every value is terminated. A malformed line is
 * an ERROR, never skipped: an unclosed `[mcp_servers.demo` header would otherwise merge the server
 * into the section before it, the server would read as absent, and sync would plan its deletion.
 * Messages name the line number only and never contain a value.
 *
 * @param {string} tomlText
 * @returns {string[]}
 */
function findTomlSyntaxErrors(tomlText) {
  /** @type {string[]} */
  const errors = [];
  const raw = typeof tomlText === 'string' ? tomlText.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : '';
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      if (!parseTomlHeaderLine(lines[i])) {
        errors.push(`line ${i + 1}: malformed TOML table header (unclosed "[" or invalid name)`);
      }
      continue;
    }
    const kv = parseTomlKeyValueLine(lines[i]);
    if (!kv || !kv.rhs || kv.rhs.startsWith('#')) {
      errors.push(`line ${i + 1}: malformed TOML line (expected \`key = value\` or a \`[table]\` header)`);
      continue;
    }
    const end = scanTomlValueEnd(lines, i, kv.rhsCol);
    if (!end.closed) {
      errors.push(`line ${i + 1}: unterminated TOML value (a multiline string, array or inline table is not closed)`);
    }
    i = end.endIdx;
  }
  return errors;
}

/**
 * Parse a TOML inline table of string values (`{ FOO = "bar", "X-Key" = 'v', M = """x""" }`, possibly
 * spanning lines) into a plain object. Multiline `"""`/`'''` strings are decoded. `table` is `null`
 * for a value that is not a closed inline table. `bad` names every entry that is not a decodable
 * string (`?` when the key itself does not parse), so the caller reports it and never drops it silently.
 *
 * @param {string} text value text starting at `{`
 * @returns {{ table: Record<string, string> | null, bad: string[] }}
 */
function parseTomlInlineStringTable(text) {
  const src = String(text ?? '').trimStart();
  if (src[0] !== '{') return { table: null, bad: [] };
  /** @type {string[]} */
  const parts = [];
  let cur = '';
  let depth = 0;
  let closed = false;
  for (let i = 0; i < src.length && !closed; i++) {
    const ch = src[i];
    if (src.startsWith('"""', i) || src.startsWith("'''", i)) {
      const ml = decodeTomlMultilineStringAt(src, i);
      if (!ml) return { table: null, bad: [] };
      cur += src.slice(i, ml.end);
      i = ml.end - 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== ch) j += ch === '"' && src[j] === '\\' ? 2 : 1;
      cur += src.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth++;
      if (depth === 1) continue;
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) {
        parts.push(cur);
        closed = true;
        continue;
      }
    } else if (ch === ',' && depth === 1) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += ch === '\n' ? ' ' : ch;
  }
  if (!closed) return { table: null, bad: [] };
  /** @type {Record<string, string>} */
  const out = {};
  /** @type {string[]} */
  const bad = [];
  for (const part of parts) {
    if (!part.trim()) continue;
    const kv = parseTomlKeyValueLine(part);
    if (!kv || kv.rest.length > 0) {
      bad.push(kv ? [kv.key, ...kv.rest].join('.') : '?');
      continue;
    }
    const val =
      kv.rhs.startsWith('"""') || kv.rhs.startsWith("'''") ? decodeTomlMultilineString(kv.rhs) : parseTomlStringValue(kv.rhs);
    if (val === null) bad.push(kv.key);
    else out[kv.key] = val;
  }
  return { table: out, bad };
}

/**
 * Decode a complete TOML multiline string (`"""..."""` basic or `'''...'''` literal). `text` starts at
 * the opening delimiter and holds the whole value. Returns `null` for an unterminated string, an
 * unknown escape, or trailing non-comment text.
 *
 * @param {string} text
 * @returns {string | null}
 */
function decodeTomlMultilineString(text) {
  const read = decodeTomlMultilineStringAt(text, 0);
  if (!read) return null;
  const rest = text.slice(read.end).trim();
  return rest && !rest.startsWith('#') ? null : read.value;
}

/**
 * Decode the TOML multiline string whose opening delimiter is at `text[start]`. `end` is the index
 * after the closing delimiter. Returns `null` for an unterminated string or an unknown escape.
 *
 * @param {string} text
 * @param {number} start
 * @returns {{ value: string, end: number } | null}
 */
function decodeTomlMultilineStringAt(text, start) {
  const delim = text.slice(start, start + 3);
  if (delim !== '"""' && delim !== "'''") return null;
  const q = delim[0];
  const lineEndRe = /[ \t]*\n/y;
  let i = start + 3;
  if (text[i] === '\n') i++;
  let out = '';
  while (i < text.length) {
    const ch = text[i];
    if (q === '"' && ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) return null;
      // A backslash at the end of a line trims the newline and all following whitespace.
      lineEndRe.lastIndex = i + 1;
      const lineEnd = lineEndRe.exec(text);
      if (lineEnd) {
        i += 1 + lineEnd[0].length;
        while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n')) i++;
        continue;
      }
      const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' }[next];
      if (simple !== undefined) {
        out += simple;
        i += 2;
        continue;
      }
      const hexLen = next === 'u' ? 4 : next === 'U' ? 8 : next === 'x' ? 2 : 0;
      const hex = text.slice(i + 2, i + 2 + hexLen);
      if (!hexLen || hex.length !== hexLen || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
      out += String.fromCodePoint(cp);
      i += 2 + hexLen;
      continue;
    }
    if (text.startsWith(delim, i)) {
      // Up to two quotes directly before the closing delimiter belong to the string content.
      let extra = 0;
      while (extra < 2 && text[i + 3 + extra] === q) extra++;
      out += q.repeat(extra);
      return { value: out, end: i + 3 + extra };
    }
    out += ch;
    i++;
  }
  return null;
}

/**
 * Parse the COMPLETE TOML array of strings that starts at `lines[idx][rhsCol]`: basic, literal and
 * multiline (`"""`/`'''`) items, across lines and comments. `ok` is false for a value that is not an
 * array, an item that is not a decodable string, or an unterminated array.
 *
 * @param {string[]} lines
 * @param {number} idx
 * @param {number} rhsCol
 * @returns {{ ok: boolean, items: string[], endIdx: number }}
 */
function parseCodexTomlStringArray(lines, idx, rhsCol) {
  const endIdx = findTomlValueEndLine(lines, idx, rhsCol);
  const text = [lines[idx].slice(rhsCol), ...lines.slice(idx + 1, endIdx + 1)].join('\n');
  /** @type {string[]} */
  const items = [];
  const fail = { ok: false, items, endIdx };
  let i = 0;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  if (text[i] !== '[') return fail;
  i++;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === ',') {
      i++;
    } else if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === ']') {
      const rest = text.slice(i + 1).trim();
      return { ok: !rest || rest.startsWith('#'), items, endIdx };
    } else if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
      const ml = decodeTomlMultilineStringAt(text, i);
      if (!ml) return fail;
      items.push(ml.value);
      i = ml.end;
    } else if (ch === '"' || ch === "'") {
      const read = readTomlQuotedKey(text, i);
      if (!read.closed || text.slice(i, read.next).includes('\n')) return fail;
      items.push(read.value);
      i = read.next;
    } else {
      return fail;
    }
  }
  return fail;
}

/**
 * Read the COMPLETE TOML string value of the `key = value` pair on `lines[idx]`, including a
 * multiline string that continues on later lines. `value` is `null` when the value is not a
 * decodable string; `endIdx` is the last line that the value occupies.
 *
 * @param {string[]} lines
 * @param {number} idx
 * @param {{ rhs: string, rhsCol: number }} kv
 * @returns {{ value: string | null, endIdx: number }}
 */
function readTomlStringValueAt(lines, idx, kv) {
  if (kv.rhs.startsWith('"""') || kv.rhs.startsWith("'''")) {
    const endIdx = findTomlValueEndLine(lines, idx, kv.rhsCol);
    const text = [lines[idx].slice(kv.rhsCol).trimStart(), ...lines.slice(idx + 1, endIdx + 1)].join('\n');
    return { value: decodeTomlMultilineString(text), endIdx };
  }
  return { value: parseTomlStringValue(kv.rhs), endIdx: idx };
}

/**
 * Find MCP servers that a Codex TOML document defines WITHOUT a `[mcp_servers.<name>]` table header:
 * `mcp_servers.demo = { ... }` or `mcp_servers.demo.command = "x"` at the root, and `demo = { ... }`
 * or `demo.command = "x"` under `[mcp_servers]`. A `[mcp_servers.<name>]` block appended next to
 * such a definition makes the TOML invalid (duplicate table). `*` means the whole `mcp_servers`
 * table is one inline value.
 *
 * @param {ReturnType<typeof scanTomlSections>} sections
 * @returns {Set<string>}
 */
function findInlineCodexServerNames(sections) {
  /** @type {Set<string>} */
  const names = new Set();
  for (const sec of sections) {
    const isRoot = sec.segments === null;
    const isMcpTable =
      !isRoot && !sec.isArrayTable && sec.segments?.length === 1 && sec.segments[0].toLowerCase() === 'mcp_servers';
    if (!isRoot && !isMcpTable) continue;
    for (let i = 0; i < sec.lines.length; i++) {
      if (sec.lineMultilineBefore[i] !== null) continue;
      const kv = parseTomlKeyValueLine(sec.lines[i]);
      if (!kv) continue;
      i = findTomlValueEndLine(sec.lines, i, kv.rhsCol);
      if (isMcpTable) {
        names.add(kv.key);
      } else if (kv.key.toLowerCase() === 'mcp_servers') {
        names.add(kv.rest.length > 0 ? kv.rest[0] : '*');
      }
    }
  }
  return names;
}

const CODEX_SYNC_MANAGED_KEYS = new Set([
  'command',
  'args',
  'cwd',
  'url',
  'type',
  'transport',
  'enabled',
  'disabled',
  'bearer_token_env_var',
  'env_vars',
  // Inline-table / dotted-key forms of the managed `[mcp_servers.<name>.<sub>]` sections.
  'env',
  'http_headers',
  'env_http_headers',
  'headers',
]);

const CODEX_INLINE_SUB_KEYS = new Set(['env', 'http_headers', 'env_http_headers', 'headers']);

/**
 * Extract non-sync-managed lines (e.g. `tool_timeout_sec`, `enabled_tools`, `disabled_tools`)
 * from an existing Codex `[mcp_servers.<name>]` primary section so harness-specific security settings are preserved.
 * Every key's COMPLETE value is tracked, so a managed key is dropped whole (multiline strings, inline
 * tables such as `env = { ... }`, arrays containing a quoted `]`) and no partial line or stale
 * inline credential is left behind.
 *
 * @param {string[]} sectionLines
 * @returns {string[]}
 */
function extractPreservedCodexServerLines(sectionLines) {
  const preserved = [];
  for (let i = 1; i < sectionLines.length; i++) {
    const line = sectionLines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) {
      preserved.push(line);
      continue;
    }
    const kv = parseTomlKeyValueLine(line);
    if (!kv) {
      preserved.push(line);
      continue;
    }
    const endIdx = findTomlValueEndLine(sectionLines, i, kv.rhsCol);
    if (!CODEX_SYNC_MANAGED_KEYS.has(kv.key.toLowerCase())) {
      for (let j = i; j <= endIdx; j++) preserved.push(sectionLines[j]);
    }
    i = endIdx;
  }
  return preserved;
}

/**
 * Return the lines of a primary `[mcp_servers.<name>]` section with the server switched off: every
 * `enabled` / `disabled` key is dropped and `enabled = false` follows the header. All other lines stay.
 *
 * @param {string[]} sectionLines
 * @returns {string[]}
 */
function disableCodexServerSection(sectionLines) {
  const out = [sectionLines[0], 'enabled = false'];
  for (let i = 1; i < sectionLines.length; i++) {
    const kv = parseTomlKeyValueLine(sectionLines[i]);
    if (!kv) {
      out.push(sectionLines[i]);
      continue;
    }
    const endIdx = findTomlValueEndLine(sectionLines, i, kv.rhsCol);
    const key = kv.key.toLowerCase();
    if (!(kv.rest.length === 0 && (key === 'enabled' || key === 'disabled'))) {
      for (let j = i; j <= endIdx; j++) out.push(sectionLines[j]);
    }
    i = endIdx;
  }
  return out;
}

/**
 * Translate a canonical MCP server into Codex TOML structure using native env-var syntax:
 * - `Authorization: Bearer ${TOKEN}` -> `bearer_token_env_var = "TOKEN"`
 * - `Header: ${VAR}` -> `[mcp_servers.<name>.env_http_headers]` `Header = "VAR"`
 * - `env: { FOO: "${FOO}" }` -> `env_vars = ["FOO"]`
 * - `env: { NODE_ENV: "production" }` -> `[mcp_servers.<name>.env]` `NODE_ENV = "production"`
 * Rejects unrepresentable mappings (e.g. renamed env passthrough `FOO = "${BAR}"` or partial header interpolation).
 *
 * @param {NonNullable<ReturnType<typeof normalizeMcpServerDef>>} server
 * @returns {{
 *   ok: boolean,
 *   reason: string | null,
 *   bearerTokenEnvVar: string | null,
 *   envVars: string[],
 *   literalEnv: Record<string, string>,
 *   envHttpHeaders: Record<string, string>,
 *   literalHttpHeaders: Record<string, string>,
 * }}
 */
function mapServerToCodexTomlFields(server) {
  /** @type {string | null} */
  let bearerTokenEnvVar = null;
  /** @type {string[]} */
  const envVars = [];
  /** @type {Record<string, string>} */
  const literalEnv = {};
  /** @type {Record<string, string>} */
  const envHttpHeaders = {};
  /** @type {Record<string, string>} */
  const literalHttpHeaders = {};

  if (server.env) {
    for (const k of Object.keys(server.env).sort()) {
      const v = server.env[k];
      const refName = extractEnvVarName(v);
      if (refName) {
        if (refName !== k) {
          return {
            ok: false,
            reason: `Codex TOML cannot map env.${k} from a different variable \${${refName}} without resolving its value.`,
            bearerTokenEnvVar: null,
            envVars: [],
            literalEnv: {},
            envHttpHeaders: {},
            literalHttpHeaders: {},
          };
        }
        envVars.push(refName);
      } else if (ENV_REF_TOKEN_RE.test(v)) {
        ENV_REF_TOKEN_RE.lastIndex = 0;
        return {
          ok: false,
          reason: `Codex TOML cannot interpolate partial env reference inside env.${k}.`,
          bearerTokenEnvVar: null,
          envVars: [],
          literalEnv: {},
          envHttpHeaders: {},
          literalHttpHeaders: {},
        };
      } else {
        ENV_REF_TOKEN_RE.lastIndex = 0;
        literalEnv[k] = v;
      }
    }
  }

  if (server.headers) {
    for (const k of Object.keys(server.headers).sort()) {
      const v = server.headers[k];
      const authRef = extractAuthSchemeEnvRef(v);
      if (authRef) {
        if (k.toLowerCase() === 'authorization' && authRef.scheme.toLowerCase() === 'bearer') {
          bearerTokenEnvVar = authRef.varName;
          continue;
        }
        return {
          ok: false,
          reason: `Codex TOML cannot represent header "${k}" with scheme "${authRef.scheme} \${${authRef.varName}}".`,
          bearerTokenEnvVar: null,
          envVars: [],
          literalEnv: {},
          envHttpHeaders: {},
          literalHttpHeaders: {},
        };
      }
      const pureRef = extractEnvVarName(v);
      if (pureRef) {
        envHttpHeaders[k] = pureRef;
        continue;
      }
      ENV_REF_TOKEN_RE.lastIndex = 0;
      if (ENV_REF_TOKEN_RE.test(v)) {
        ENV_REF_TOKEN_RE.lastIndex = 0;
        return {
          ok: false,
          reason: `Codex TOML cannot interpolate partial env reference inside header "${k}".`,
          bearerTokenEnvVar: null,
          envVars: [],
          literalEnv: {},
          envHttpHeaders: {},
          literalHttpHeaders: {},
        };
      }
      ENV_REF_TOKEN_RE.lastIndex = 0;
      literalHttpHeaders[k] = v;
    }
  }

  return {
    ok: true,
    reason: null,
    bearerTokenEnvVar,
    envVars,
    literalEnv,
    envHttpHeaders,
    literalHttpHeaders,
  };
}

/**
 * Serialize a single canonical MCP server into deterministic Codex TOML `[mcp_servers.<name>]` block(s),
 * preserving any extra harness-specific lines (`preservedLines`) from an existing entry.
 *
 * @param {NonNullable<ReturnType<typeof normalizeMcpServerDef>>} server
 * @param {string[]} [preservedLines]
 * @returns {{ ok: boolean, text: string | null, reason: string | null }}
 */
export function serializeCodexMcpServerBlock(server, preservedLines = []) {
  if (server.transport === 'sse') {
    return {
      ok: false,
      text: null,
      reason: 'Codex supports streamable HTTP only; a legacy SSE server cannot be represented.',
    };
  }
  // Codex reads these fields literally: a `${VAR}` reference would reach the server unexpanded.
  /** @type {Array<[string, unknown]>} */
  const literalFields =
    server.transport === 'http'
      ? [['url', server.url]]
      : [
          ['command', server.command],
          ...(server.args || []).map((a, i) => /** @type {[string, unknown]} */ ([`args[${i}]`, a])),
          ['cwd', server.cwd],
        ];
  const unresolved = literalFields.filter(([, v]) => typeof v === 'string' && HAS_ENV_REF_RE.test(v)).map(([f]) => f);
  if (unresolved.length > 0) {
    return {
      ok: false,
      text: null,
      reason: `Codex does not expand \${VAR} references in ${unresolved.join(', ')}.`,
    };
  }

  const mapped = mapServerToCodexTomlFields(server);
  if (!mapped.ok) {
    return { ok: false, text: null, reason: mapped.reason };
  }

  const key = formatTomlKey(server.name);
  const lines = [`[mcp_servers.${key}]`];

  if (server.transport === 'http') {
    if (server.url) {
      lines.push(`url = ${formatTomlString(server.url)}`);
    }
    if (mapped.bearerTokenEnvVar) {
      lines.push(`bearer_token_env_var = ${formatTomlString(mapped.bearerTokenEnvVar)}`);
    }
  } else {
    if (server.command) {
      lines.push(`command = ${formatTomlString(server.command)}`);
    }
    if (Array.isArray(server.args) && server.args.length > 0) {
      lines.push(`args = [${server.args.map((a) => formatTomlString(a)).join(', ')}]`);
    }
    if (server.cwd) {
      lines.push(`cwd = ${formatTomlString(server.cwd)}`);
    }
  }

  if (mapped.envVars.length > 0) {
    lines.push(`env_vars = [${mapped.envVars.map((v) => formatTomlString(v)).join(', ')}]`);
  }

  if (server.disabled) {
    lines.push('enabled = false');
  }

  for (const extraLine of preservedLines) {
    lines.push(extraLine);
  }

  if (Object.keys(mapped.literalEnv).length > 0) {
    lines.push('');
    lines.push(`[mcp_servers.${key}.env]`);
    for (const k of Object.keys(mapped.literalEnv).sort()) {
      lines.push(`${formatTomlKey(k)} = ${formatTomlString(mapped.literalEnv[k])}`);
    }
  }

  if (Object.keys(mapped.literalHttpHeaders).length > 0) {
    lines.push('');
    lines.push(`[mcp_servers.${key}.http_headers]`);
    for (const k of Object.keys(mapped.literalHttpHeaders).sort()) {
      lines.push(`${formatTomlKey(k)} = ${formatTomlString(mapped.literalHttpHeaders[k])}`);
    }
  }

  if (Object.keys(mapped.envHttpHeaders).length > 0) {
    lines.push('');
    lines.push(`[mcp_servers.${key}.env_http_headers]`);
    for (const k of Object.keys(mapped.envHttpHeaders).sort()) {
      lines.push(`${formatTomlKey(k)} = ${formatTomlString(mapped.envHttpHeaders[k])}`);
    }
  }

  return { ok: true, text: lines.join('\n'), reason: null };
}

/**
 * Update `.codex/config.toml` deterministically with synced `[mcp_servers.<name>]` blocks
 * without corrupting multiline strings, `[[array.of.tables]]`, unrelated sections, or preserved per-server settings.
 *
 * @param {string | null} existingToml
 * @param {Array<NonNullable<ReturnType<typeof normalizeMcpServerDef>>>} servers
 * @param {{ removeNames?: Iterable<string>, managedNames?: Iterable<string> }} [opts] `removeNames`:
 *   server names whose sections are dropped entirely. `managedNames`: names that an earlier sync wrote
 *   here; a managed server that is now disabled AND cannot be rendered has its existing block set to
 *   `enabled = false`, so the old definition never stays active while sync reports success
 * @returns {{ content: string, warnings: string[], code: string | null, error: string | null, written: string[], skipped: string[] }}
 *   `written`: names of the servers that the output holds as rendered here. `skipped`: names that Codex
 *   cannot represent (each one also has a warning). `error` is
 *   set (and `content` is the unchanged input) when a server to write or remove is defined as an inline
 *   table or dotted key: the rewrite is refused, so no duplicate TOML table is ever emitted
 */
export function updateCodexConfigToml(existingToml, servers, opts = {}) {
  const warnings = [];
  const removeSet = new Set(opts.removeNames || []);
  const managedSet = new Set(opts.managedNames || []);
  const raw = typeof existingToml === 'string' ? existingToml.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : '';
  const serverByName = new Map(servers.map((s) => [s.name, s]));

  /** @type {string[]} */
  const skipped = [];
  if (!raw.trim()) {
    const blocks = [];
    const written = [];
    for (const s of servers) {
      const ser = serializeCodexMcpServerBlock(s, []);
      if (!ser.ok || ser.text === null) {
        warnings.push(`Skipped MCP server "${s.name}" for Codex: ${ser.reason}`);
        skipped.push(s.name);
        continue;
      }
      blocks.push(ser.text);
      written.push(s.name);
    }
    return { content: blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '', warnings, code: null, error: null, written, skipped };
  }

  const sections = scanTomlSections(raw);

  const inlineNames = findInlineCodexServerNames(sections);
  if (inlineNames.size > 0) {
    const touched = [...new Set([...serverByName.keys(), ...removeSet])];
    const blocked = inlineNames.has('*') ? touched : touched.filter((n) => inlineNames.has(n));
    if (blocked.length > 0) {
      return {
        content: raw,
        warnings,
        written: [],
        skipped,
        code: 'CODEX_INLINE_SERVER_TABLE',
        error: `Refused to rewrite Codex TOML: MCP server(s) ${blocked.map((n) => `"${n}"`).join(', ')} are defined as an inline table or dotted key (for example \`mcp_servers.${formatTomlKey(blocked[0])} = { ... }\`). Convert each one to a \`[mcp_servers.<name>]\` table, then run sync again.`,
      };
    }
  }

  // Collect preserved extra lines for any existing primary [mcp_servers.<name>] section we are updating
  /** @type {Map<string, string[]>} */
  const preservedByServer = new Map();
  for (const sec of sections) {
    if (sec.mcpName && !sec.mcpSub && serverByName.has(sec.mcpName)) {
      preservedByServer.set(sec.mcpName, extractPreservedCodexServerLines(sec.lines));
    }
  }

  // Pre-serialize all target servers so unrepresentable servers are skipped cleanly without dropping existing entries
  /** @type {Map<string, string>} */
  const serializedByName = new Map();
  // Managed servers that are disabled in the source but cannot be rendered: their existing block is
  // kept and switched to `enabled = false` instead of staying active.
  /** @type {Set<string>} */
  const disableInPlace = new Set();
  for (const s of servers) {
    const ser = serializeCodexMcpServerBlock(s, preservedByServer.get(s.name) || []);
    if (!ser.ok || ser.text === null) {
      if (s.disabled && managedSet.has(s.name) && preservedByServer.has(s.name)) {
        disableInPlace.add(s.name);
        warnings.push(
          `Disabled previously synced MCP server "${s.name}" in the Codex config (\`enabled = false\`): it is disabled in the canonical source and its new definition cannot be rendered (${ser.reason})`
        );
        continue;
      }
      warnings.push(`Skipped MCP server "${s.name}" for Codex: ${ser.reason}`);
      skipped.push(s.name);
      continue;
    }
    serializedByName.set(s.name, ser.text);
  }

  const emittedServers = new Set();
  /** @type {string[]} */
  const outputBlocks = [];

  const trimTrailingBlanks = (arr) => {
    const copy = [...arr];
    while (copy.length > 0 && copy[copy.length - 1].trim() === '') {
      copy.pop();
    }
    return copy;
  };

  for (const sec of sections) {
    if (sec.mcpName && removeSet.has(sec.mcpName) && !serverByName.has(sec.mcpName)) {
      continue;
    }
    if (sec.mcpName && serializedByName.has(sec.mcpName)) {
      const isManagedSub =
        sec.mcpSub === null ||
        sec.mcpSub === 'env' ||
        sec.mcpSub === 'http_headers' ||
        sec.mcpSub === 'env_http_headers' ||
        sec.mcpSub === 'headers';
      if (isManagedSub) {
        if (!emittedServers.has(sec.mcpName)) {
          emittedServers.add(sec.mcpName);
          outputBlocks.push(/** @type {string} */ (serializedByName.get(sec.mcpName)));
        }
        continue;
      }
    }
    const secLines =
      sec.mcpName && sec.mcpSub === null && disableInPlace.has(sec.mcpName) ? disableCodexServerSection(sec.lines) : sec.lines;
    const trimmed = trimTrailingBlanks(secLines);
    if (trimmed.length > 0) {
      outputBlocks.push(trimmed.join('\n'));
    }
  }

  for (const server of servers) {
    if (serializedByName.has(server.name) && !emittedServers.has(server.name)) {
      emittedServers.add(server.name);
      outputBlocks.push(/** @type {string} */ (serializedByName.get(server.name)));
    }
  }

  return {
    content: outputBlocks.length > 0 ? `${outputBlocks.join('\n\n')}\n` : '',
    warnings,
    code: null,
    error: null,
    written: [...serializedByName.keys()],
    skipped,
  };
}

/**
 * Parse `[mcp_servers.<name>]` sections (including `.env`, `.http_headers`, `.env_http_headers`,
 * `env_vars`, and `bearer_token_env_var`) using the multiline-string & array-table-aware TOML scanner.
 *
 * @param {string} tomlText
 */
export function parseCodexTomlMcpServers(tomlText) {
  return parseCodexTomlMcpServersDetailed(tomlText).servers;
}

/**
 * Same as `parseCodexTomlMcpServers`, plus `errors`: one entry for every string field whose value
 * could not be decoded (not a string, unterminated, unknown escape). Multiline `"""`/`'''` strings
 * are decoded completely. Errors name the field only and never contain a value.
 *
 * @param {string} tomlText
 * @returns {{ servers: Array<NonNullable<ReturnType<typeof normalizeMcpServerDef>>>, errors: string[] }}
 */
export function parseCodexTomlMcpServersDetailed(tomlText) {
  /** @type {string[]} */
  const errors = [];
  if (typeof tomlText !== 'string' || !tomlText.trim()) return { servers: [], errors };
  // Syntax FIRST: a malformed header or line must fail before any server name is compared with a
  // baseline, so malformed TOML never reads as "server removed".
  errors.push(...findTomlSyntaxErrors(tomlText));
  const sections = scanTomlSections(tomlText);
  // An inline or dotted server definition is not read by this parser. It is an ERROR, never "no
  // server": read as absent, the server would be deleted from every managed target.
  for (const inlineName of findInlineCodexServerNames(sections)) {
    errors.push(
      inlineName === '*'
        ? 'mcp_servers: defined as one inline table (convert every server to a `[mcp_servers.<name>]` table)'
        : `mcp_servers.${inlineName}: defined as an inline table or dotted key (convert it to a \`[mcp_servers.${formatTomlKey(inlineName)}]\` table)`
    );
  }
  /** @type {Map<string, any>} */
  const byName = new Map();

  const ensureServer = (name) => {
    if (!byName.has(name)) {
      byName.set(name, {
        name,
        command: null,
        args: [],
        url: null,
        type: null,
        cwd: null,
        env: {},
        headers: {},
        enabled: true,
        disabled: false,
      });
    }
    return byName.get(name);
  };

  for (const sec of sections) {
    if (!sec.mcpName) continue;
    const curServer = ensureServer(sec.mcpName);
    const sub = sec.mcpSub;
    if (sub && sub !== 'env' && sub !== 'http_headers' && sub !== 'headers' && sub !== 'env_http_headers') {
      continue;
    }

    /** @param {string} subName @param {string} k @param {string | null} val */
    const assignSubValue = (subName, k, val) => {
      if (val === null) return;
      if (subName === 'env') {
        curServer.env[k] = val;
      } else if (subName === 'http_headers' || subName === 'headers') {
        curServer.headers[k] = val;
      } else if (subName === 'env_http_headers' && val.trim()) {
        curServer.headers[k] = `\${${val.trim()}}`;
      }
    };

    for (let i = 1; i < sec.lines.length; i++) {
      if (sec.lineMultilineBefore[i] !== null) continue;
      const line = sec.lines[i];
      const kv = parseTomlKeyValueLine(line);
      if (!kv) continue;

      // Read the complete string value (multiline included) and move past it. `strict` reports any
      // non-string value; otherwise only a quoted value that does not decode is an error.
      /** @param {string} label @param {boolean} strict */
      const readStr = (label, strict) => {
        const read = readTomlStringValueAt(sec.lines, i, kv);
        i = read.endIdx;
        if (read.value === null && (strict || kv.rhs[0] === '"' || kv.rhs[0] === "'")) {
          errors.push(
            `mcp_servers.${sec.mcpName}${sub ? `.${sub}` : ''}.${label}: unsupported TOML value (expected a string that sync can decode)`
          );
        }
        return read.value;
      };

      if (sub) {
        if (kv.rest.length === 0) assignSubValue(sub, kv.key, readStr(kv.key, false));
        continue;
      }

      const kLower = kv.key.toLowerCase();
      if (CODEX_INLINE_SUB_KEYS.has(kLower)) {
        // `env.FOO = "x"` (dotted key) or `env = { FOO = "x" }` (inline table) in the primary section.
        if (kv.rest.length === 1) {
          assignSubValue(kLower, kv.rest[0], readStr(`${kLower}.${kv.rest[0]}`, false));
        } else if (kv.rest.length === 0) {
          const endIdx = findTomlValueEndLine(sec.lines, i, kv.rhsCol);
          const valueText = [line.slice(kv.rhsCol), ...sec.lines.slice(i + 1, endIdx + 1)].join('\n');
          const inline = parseTomlInlineStringTable(valueText);
          if (!inline.table) {
            errors.push(`mcp_servers.${sec.mcpName}.${kLower}: unsupported TOML value (expected an inline table of strings that sync can decode)`);
          } else {
            for (const [tk, tv] of Object.entries(inline.table)) assignSubValue(kLower, tk, tv);
            for (const badKey of inline.bad) {
              errors.push(`mcp_servers.${sec.mcpName}.${kLower}.${badKey}: unsupported TOML value (expected a string that sync can decode)`);
            }
          }
          i = endIdx;
        }
        continue;
      }
      if (kv.rest.length > 0) continue;
      if (kLower === 'command') {
        const val = readStr('command', true);
        if (val !== null) curServer.command = val;
      } else if (kLower === 'url') {
        const val = readStr('url', true);
        if (val !== null) curServer.url = val;
      } else if (kLower === 'type' || kLower === 'transport') {
        const val = readStr(kLower, true);
        if (val !== null) curServer.type = val;
      } else if (kLower === 'cwd') {
        const val = readStr('cwd', true);
        if (val !== null) curServer.cwd = val;
      } else if (kLower === 'bearer_token_env_var') {
        const envVar = readStr('bearer_token_env_var', true);
        if (envVar !== null && envVar.trim()) {
          curServer.headers.Authorization = `Bearer \${${envVar.trim()}}`;
        }
      } else if (kLower === 'enabled') {
        if (/^false(?:\s*#.*)?$/i.test(kv.rhs)) {
          curServer.enabled = false;
          curServer.disabled = true;
        } else if (/^true(?:\s*#.*)?$/i.test(kv.rhs)) {
          curServer.enabled = true;
          curServer.disabled = false;
        }
      } else if (kLower === 'disabled') {
        if (/^true(?:\s*#.*)?$/i.test(kv.rhs)) {
          curServer.disabled = true;
          curServer.enabled = false;
        }
      } else if (kLower === 'args' || kLower === 'env_vars') {
        const parsedArr = parseCodexTomlStringArray(sec.lines, i, kv.rhsCol);
        i = parsedArr.endIdx;
        if (!parsedArr.ok) {
          errors.push(
            `mcp_servers.${sec.mcpName}.${kLower}: unsupported TOML value (expected an array of strings that sync can decode)`
          );
        } else if (kLower === 'args') {
          curServer.args = parsedArr.items;
        } else {
          for (const varName of parsedArr.items) {
            if (varName.trim()) curServer.env[varName.trim()] = `\${${varName.trim()}}`;
          }
        }
      }
    }
  }

  errors.push(...findMcpServerNameProblems(byName.keys()));
  const out = [];
  for (const raw of byName.values()) {
    const norm = normalizeMcpServerDef(raw.name, {
      ...raw,
      env: Object.keys(raw.env).length > 0 ? raw.env : undefined,
      headers: Object.keys(raw.headers).length > 0 ? raw.headers : undefined,
    }, { dialect: 'codex-toml' });
    if (norm) out.push(norm);
  }
  return { servers: out, errors };
}

// --- Format-Specific Target Rendering (preserving existing per-server security fields!) ---

/**
 * Merge sync-managed fields onto an existing target server entry so harness-specific security settings
 * (`excludeTools`, `includeTools`, `trust`, `timeout`, `autoApprove`, etc.) are preserved intact.
 *
 * @param {string} format
 * @param {NonNullable<ReturnType<typeof normalizeMcpServerDef>>} server
 * @param {Record<string, any> | null} existingEntry
 * @param {{ canonical?: boolean, v2?: boolean }} [opts] `canonical`: the entry goes into an hm-owned canonical SOURCE
 *   file (`hm.mcp.json`), where `disabled: true` is the canonical way to record a disabled server. It is
 *   NOT set when the source is Claude's live `.mcp.json`: Claude ignores the field and would start the server
 * @returns {{ skip: boolean, reason: string | null, entry: Record<string, any> | null }}
 */
function mergeServerForJsonTarget(format, server, existingEntry = null, opts = {}) {
  const isRemote = server.transport === 'http' || server.transport === 'sse';
  const base = existingEntry && typeof existingEntry === 'object' && !Array.isArray(existingEntry)
    ? { ...existingEntry }
    : {};

  // Never emit disabled servers as active configs in targets that lack a native disabled representation!
  // Claude Code does not honor a per-server `disabled` field in a project `.mcp.json`.
  const lacksDisabledState =
    format === 'gemini-json' || format === 'cursor-json' || (format === 'claude-json' && !opts.canonical);
  if (server.disabled && lacksDisabledState) {
    return {
      skip: true,
      reason: `Skipped disabled MCP server "${server.name}" for ${format} (target format does not represent disabled state natively).`,
      entry: null,
    };
  }

  for (const key of ['command', 'args', 'url', 'httpUrl', 'env', 'headers', 'cwd', 'type']) delete base[key];
  if (format === 'opencode-json') {
    delete base.environment;
    delete base.disabled;
    delete base.enabled;
    if (opts.v2) base.disabled = server.disabled;
    else base.enabled = !server.disabled;
    if (isRemote) {
      base.type = 'remote';
      if (server.url) base.url = translateToOpenCodeEnvRefs(server.url);
      if (server.headers) {
        base.headers = Object.fromEntries(
          Object.entries(server.headers).map(([k, v]) => [k, translateToOpenCodeEnvRefs(v)])
        );
      }
      return { skip: false, reason: null, entry: base };
    }
    base.type = 'local';
    if (opts.v2 && server.cwd) base.cwd = translateToOpenCodeEnvRefs(server.cwd);
    // Preserve empty string arguments unchanged in OpenCode command vector!
    base.command = [translateToOpenCodeEnvRefs(server.command || ''), ...(server.args || []).map((a) => translateToOpenCodeEnvRefs(a))];
    if (server.env) {
      base.environment = Object.fromEntries(
        Object.entries(server.env).map(([k, v]) => [k, translateToOpenCodeEnvRefs(v)])
      );
    }
    return { skip: false, reason: null, entry: base };
  }

  if (format === 'gemini-json') {
    if (isRemote) {
      if (server.transport === 'sse') {
        base.url = server.url;
      } else {
        base.httpUrl = server.url;
      }
      if (server.headers) base.headers = { ...server.headers };
      return { skip: false, reason: null, entry: base };
    }
    base.command = server.command;
    if (server.args.length > 0) base.args = [...server.args];
    if (server.env) base.env = { ...server.env };
    if (server.cwd) base.cwd = server.cwd;
    return { skip: false, reason: null, entry: base };
  }

  if (format === 'cursor-json') {
    // Cursor interpolates `${env:NAME}`; a plain `${NAME}` is not expanded.
    /** @param {Record<string, string>} map */
    const toCursorMap = (map) =>
      Object.fromEntries(Object.entries(map).map(([k, v]) => [k, translateToCursorEnvRefs(v)]));
    if (isRemote) {
      base.url = server.url ? translateToCursorEnvRefs(server.url) : server.url;
      if (server.headers) base.headers = toCursorMap(server.headers);
      return { skip: false, reason: null, entry: base };
    }
    base.command = server.command ? translateToCursorEnvRefs(server.command) : server.command;
    if (server.args.length > 0) base.args = server.args.map((a) => translateToCursorEnvRefs(a));
    if (server.env) base.env = toCursorMap(server.env);
    if (server.cwd) base.cwd = translateToCursorEnvRefs(server.cwd);
    return { skip: false, reason: null, entry: base };
  }

  // claude-json (.mcp.json)
  // Both spellings of the state: a stale `enabled: false` would otherwise keep the server disabled.
  delete base.disabled;
  delete base.enabled;
  if (isRemote) {
    base.type = server.transport;
    base.url = server.url;
    if (server.headers) base.headers = { ...server.headers };
    if (server.disabled) base.disabled = true;
    return { skip: false, reason: null, entry: base };
  }
  base.command = server.command;
  if (server.args.length > 0) base.args = [...server.args];
  if (server.env) base.env = { ...server.env };
  if (server.cwd) base.cwd = server.cwd;
  if (server.disabled) base.disabled = true;
  return { skip: false, reason: null, entry: base };
}

/**
 * Render the updated target file content (JSON or Codex TOML) preserving unrelated settings/sections
 * and per-server security restrictions.
 *
 * @param {typeof MCP_SYNC_TARGETS[number] | { id: 'agy', format: 'gemini-json', relPath: string }} targetDef
 * @param {string | null} existingContent
 * @param {Array<NonNullable<ReturnType<typeof normalizeMcpServerDef>>>} servers
 * @param {{ removeNames?: Iterable<string>, managedNames?: Iterable<string>, deferJsoncRefusal?: boolean }} [opts] `removeNames`:
 *   previously managed server names to delete from the target. `managedNames`: names that an earlier
 *   sync wrote to this target; a managed server that is now disabled is REMOVED from a target that
 *   cannot represent the disabled state (Gemini, Cursor), so no active copy stays behind.
 *   `deferJsoncRefusal`: for a commented JSONC file that needs a change, return the rendered content
 *   with `jsoncRefusal` set instead of failing; the caller must refuse before it WRITES that content
 * @returns {{ ok: boolean, content: string | null, warnings: string[], error: string | null, code?: string | null, written: string[], jsoncRefusal?: string | null }}
 *   `written`: names of the servers that the rendered content holds as rendered here (skipped servers are not in it)
 */
export function renderMcpTargetContent(targetDef, existingContent, servers, opts = {}) {
  const removeNames = [...(opts.removeNames || [])];
  const managedNames = new Set(opts.managedNames || []);
  if (targetDef.format === 'codex-toml') {
    const res = updateCodexConfigToml(existingContent, servers, { removeNames, managedNames });
    if (res.error) {
      return { ok: false, content: null, warnings: res.warnings, error: `${targetDef.relPath}: ${res.error}`, code: res.code, written: [] };
    }
    return {
      ok: true,
      content: res.content,
      warnings: res.warnings,
      error: null,
      written: res.written,
    };
  }

  /** @type {Record<string, any>} */
  let doc = {};
  /** @type {Record<string, any> | null} */
  let parsedExisting = null;
  if (typeof existingContent === 'string' && existingContent.trim()) {
    const parsed = parseJsoncSafe(existingContent);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        content: null,
        warnings: [],
        error: `Existing ${targetDef.relPath} is not a valid JSON object; refusing to overwrite corrupted config.`,
        written: [],
      };
    }
    parsedExisting = parsed;
    doc = { ...parsed };
  }

  const rootKey = targetDef.format === 'opencode-json' ? 'mcp' : 'mcpServers';
  if (rootKey === 'mcp' && findMalformedMcpServerMaps(doc, [rootKey]).length) {
    return { ok: false, content: null, warnings: [], error: `Invalid MCP map in ${targetDef.relPath}.`, written: [] };
  }
  const map = mcpMap(doc, rootKey);
  const existingMap = map && typeof map === 'object' && !Array.isArray(map) ? { ...map } : {};
  const v2 = rootKey === 'mcp' && isOpenCodeV2(doc.mcp);
  const warnings = [];
  /** @type {string[]} */
  const written = [];
  for (const name of removeNames) {
    delete existingMap[name];
  }

  for (const server of servers) {
    // Own properties only: `constructor` or `__proto__` must never resolve through the prototype.
    const existingEntry = Object.hasOwn(existingMap, server.name) ? existingMap[server.name] : null;
    const merged = mergeServerForJsonTarget(targetDef.format, server, existingEntry, { v2 });
    if (merged.skip) {
      // A disabled server is never installed as active. An entry that an earlier sync wrote is
      // removed too: left in place, it stays ACTIVE in a target that has no disabled state. A local
      // edit of the target file is still caught first, as drift, by the file-level hash check.
      if (server.disabled && managedNames.has(server.name) && Object.hasOwn(existingMap, server.name)) {
        delete existingMap[server.name];
        warnings.push(
          `Removed previously synced MCP server "${server.name}" from ${targetDef.relPath}: it is disabled in the canonical source and ${targetDef.format} cannot represent a disabled server.`
        );
      } else if (merged.reason) {
        warnings.push(merged.reason);
      }
      continue;
    }
    if (merged.entry) {
      if (targetDef.id === 'agy' && !server.disabled) {
        delete merged.entry.enabled;
        delete merged.entry.disabled;
      }
      Object.defineProperty(existingMap, server.name, {
        value: merged.entry,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      written.push(server.name);
    }
  }

  setMcpMap(doc, rootKey, existingMap);
  if (rootKey === 'mcp' && parsedExisting) {
    const content = editOpenCodeJsonc(existingContent, parsedExisting, doc);
    if (content === null) return { ok: false, content, warnings, error: `Cannot safely edit ${targetDef.relPath}. Check for duplicate keys.`, written: [] };
    return { ok: true, content, warnings, error: null, written };
  }
  // JSON.stringify drops JSONC comments. Keep the file as it is when nothing changes; otherwise refuse.
  if (parsedExisting && typeof existingContent === 'string' && jsoncHasComments(existingContent)) {
    if (jsonDeepEqual(parsedExisting, doc)) {
      return { ok: true, content: existingContent, warnings, error: null, written };
    }
    if (opts.deferJsoncRefusal) {
      return {
        ok: true,
        content: `${JSON.stringify(doc, null, 2)}\n`,
        warnings,
        error: null,
        written,
        jsoncRefusal: jsoncCommentsError(targetDef.relPath),
      };
    }
    return { ok: false, content: null, warnings, error: jsoncCommentsError(targetDef.relPath), code: 'JSONC_COMMENTS_PRESENT', written: [] };
  }
  return {
    ok: true,
    content: `${JSON.stringify(doc, null, 2)}\n`,
    warnings,
    error: null,
    written,
  };
}

/**
 * Return true when JSONC text holds a `//` or a block comment outside a string.
 *
 * @param {string} text
 * @returns {boolean}
 */
function jsoncHasComments(text) {
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      return true;
    }
  }
  return false;
}

/** @param {string} relPath */
function jsoncCommentsError(relPath) {
  return `Refused to rewrite ${relPath}: the file contains JSONC comments, and a rewrite would remove them. Remove the comments (or leave this file out with --targets), then run sync again.`;
}

/**
 * Redact unsafe MCP server fields (including high-entropy opaque args/env/headers/URLs flagged by
 * `inspectMcpServerForSecrets`) BEFORE building terminal or JSON diff previews.
 *
 * @param {typeof MCP_SYNC_TARGETS[number]} targetDef
 * @param {string | null} rawContent
 * @returns {string | null}
 */
const MCP_HEADER_ALIASES = Object.freeze(['headers', 'http_headers', 'httpHeaders']);
const MCP_ENV_ALIASES = Object.freeze(['env', 'environment']);

function sanitizeMcpContentForDiff(targetDef, rawContent) {
  if (rawContent === null || rawContent === undefined) return null;
  const text = String(rawContent);
  if (!text.trim()) return text;

  if (targetDef.format === 'codex-toml') {
    const parsedServers = parseCodexTomlMcpServers(text);
    const unsafeNames = new Set();
    for (const srv of parsedServers) {
      if (!inspectMcpServerForSecrets(srv.name, srv).safe) {
        unsafeNames.add(srv.name);
      }
    }
    if (unsafeNames.size === 0) {
      return redactSecretsText(text);
    }
    const sections = scanTomlSections(text);
    const emittedRedacted = new Set();
    const outBlocks = [];
    for (const sec of sections) {
      if (sec.mcpName && unsafeNames.has(sec.mcpName)) {
        if (!emittedRedacted.has(sec.mcpName)) {
          emittedRedacted.add(sec.mcpName);
          outBlocks.push(`[mcp_servers.${formatTomlKey(sec.mcpName)}]\n# [REDACTED: contains plaintext secret]`);
        }
        continue;
      }
      outBlocks.push(sec.lines.join('\n'));
    }
    return redactSecretsText(`${outBlocks.join('\n\n')}\n`);
  }

  const parsed = parseJsoncSafe(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return redactSecretsText(text);
  }
  const cloned = JSON.parse(JSON.stringify(parsed));
  let modified = false;
  for (const key of ['mcpServers', 'mcp', 'servers', 'mcp_servers']) {
    const map = mcpMap(cloned, key);
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [name, rawCfg] of Object.entries(map)) {
      const norm = normalizeMcpServerDef(name, rawCfg, { dialect: targetDef.format });
      if (!norm) continue;
      const sec = inspectMcpServerForSecrets(name, norm);
      if (!sec.safe) {
        modified = true;
        const entry = map[name];
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          for (const f of sec.findings) {
            if (f.field === 'url') {
              if (typeof entry.url === 'string') entry.url = '[REDACTED]';
              if (typeof entry.httpUrl === 'string') entry.httpUrl = '[REDACTED]';
            } else if (f.field === 'command') {
              if (Array.isArray(entry.command)) entry.command[0] = '[REDACTED]';
              else entry.command = '[REDACTED]';
            } else if (f.field.startsWith('args[')) {
              const idx = Number(f.field.slice(5, -1));
              if (Number.isInteger(idx)) {
                if (Array.isArray(entry.args) && idx < entry.args.length) entry.args[idx] = '[REDACTED]';
                else if (Array.isArray(entry.command) && idx + 1 < entry.command.length) entry.command[idx + 1] = '[REDACTED]';
              }
            } else if (f.field.startsWith('env.')) {
              const ek = f.field.slice(4);
              if (entry.env && typeof entry.env === 'object' && ek in entry.env) entry.env[ek] = '[REDACTED]';
              if (entry.environment && typeof entry.environment === 'object' && ek in entry.environment) entry.environment[ek] = '[REDACTED]';
            } else if (f.field.startsWith('headers.')) {
              const hk = f.field.slice(8);
              for (const alias of MCP_HEADER_ALIASES) {
                const hdrMap = entry[alias];
                if (hdrMap && typeof hdrMap === 'object' && !Array.isArray(hdrMap) && hk in hdrMap) hdrMap[hk] = '[REDACTED]';
              }
            }
          }
        }
      }
      // Inspect EVERY header alias on its own: normalization reads only one of them, so a credential in
      // `http_headers`/`httpHeaders` next to a clean `headers` map would otherwise reach the diff.
      const rawEntry = map[name];
      if (rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry)) {
        for (const alias of MCP_HEADER_ALIASES) {
          const hdrMap = rawEntry[alias];
          if (!hdrMap || typeof hdrMap !== 'object' || Array.isArray(hdrMap)) continue;
          const canonHeaders = Object.fromEntries(
            Object.entries(hdrMap)
              .filter(([, v]) => v !== undefined && v !== null)
              .map(([k, v]) => [k, canonicalizeEnvRefs(String(v))])
          );
          for (const f of inspectMcpServerForSecrets(name, { headers: canonHeaders }).findings) {
            const hk = f.field.slice('headers.'.length);
            if (hk in hdrMap) {
              hdrMap[hk] = '[REDACTED]';
              modified = true;
            }
          }
        }
        // Same for EVERY env alias: normalization reads `env` and ignores `environment` when both
        // exist, so a credential under the ignored alias would otherwise reach the diff.
        for (const alias of MCP_ENV_ALIASES) {
          const envMap = rawEntry[alias];
          if (!envMap || typeof envMap !== 'object' || Array.isArray(envMap)) continue;
          const canonEnv = Object.fromEntries(
            Object.entries(envMap)
              .filter(([, v]) => v !== undefined && v !== null)
              .map(([k, v]) => [k, canonicalizeEnvRefs(String(v))])
          );
          for (const f of inspectMcpServerForSecrets(name, { env: canonEnv }).findings) {
            if (!f.field.startsWith('env.')) continue;
            const ek = f.field.slice('env.'.length);
            if (ek in envMap) {
              envMap[ek] = '[REDACTED]';
              modified = true;
            }
          }
        }
      }
    }
  }
  return redactSecretsText(modified ? `${JSON.stringify(cloned, null, 2)}\n` : text);
}

/**
 * Extract normalized canonical MCP servers from a locally edited target file (for `--on-drift pull`).
 *
 * @param {typeof MCP_SYNC_TARGETS[number]} targetDef
 * @param {string} localContent
 */
export function parseServersFromTarget(targetDef, localContent) {
  if (targetDef.format === 'codex-toml') {
    const detailed = parseCodexTomlMcpServersDetailed(localContent);
    return { ok: true, servers: detailed.servers, error: null, errors: detailed.errors, missingRootKey: null };
  }
  const parsed = parseJsoncSafe(localContent);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, servers: [], error: `Target ${targetDef.relPath} is not valid JSON.`, errors: [], missingRootKey: null };
  }
  const rootKey = targetDef.format === 'opencode-json' ? 'mcp' : 'mcpServers';
  const malformed = findMalformedMcpServerMaps(parsed, [rootKey]);
  if (malformed.length > 0) {
    return { ok: false, servers: [], error: `Target ${targetDef.relPath} is malformed: ${malformed.join('; ')}.`, errors: [], missingRootKey: null };
  }
  // A non-object entry is an error, never an absent (deleted) server.
  /** @type {string[]} */
  const errors = [];
  for (const [name, cfg] of Object.entries(mcpMap(parsed, rootKey) || {})) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) errors.push(`"${name}": definition is not an object`);
  }
  errors.push(...findMcpServerNameProblems(Object.keys(mcpMap(parsed, rootKey) || {})));
  return {
    ok: true,
    servers: extractCanonicalServersFromJson(parsed, { dialect: targetDef.format, rootKey }),
    error: null,
    errors,
    // The server map key itself is absent: a pull must not read that as "every server was removed".
    missingRootKey: Object.hasOwn(parsed, rootKey) ? null : rootKey,
  };
}

/** @param {unknown} server @returns {string} sha256 of one normalized server definition */
function mcpServerHash(server) {
  return sha256Hex(JSON.stringify(server));
}

const MCP_SERVER_FIELDS = Object.freeze(['transport', 'command', 'args', 'url', 'env', 'headers', 'cwd', 'disabled']);

/**
 * Render one canonical server for `targetDef` and parse it back, giving the server exactly as that
 * target can represent it (e.g. OpenCode v1 has no `cwd`). Returns `null` when the target skips it.
 *
 * @param {typeof MCP_SYNC_TARGETS[number]} targetDef
 * @param {NonNullable<ReturnType<typeof normalizeMcpServerDef>>} server
 */
export function roundTripServerThroughTarget(targetDef, server, v2 = false) {
  const rendered = renderMcpTargetContent(targetDef, v2 ? '{"mcp":{"servers":{}}}' : null, [server]);
  if (!rendered.ok || rendered.content === null) return null;
  const parsed = parseServersFromTarget(targetDef, rendered.content);
  if (!parsed.ok) return null;
  return parsed.servers.find((s) => s.name === server.name) || null;
}

/**
 * Sorted MCP server names present in target file content (recorded in the baseline so a later
 * `--on-drift pull` can tell local additions and removals apart from never-synced servers).
 *
 * @param {typeof MCP_SYNC_TARGETS[number]} targetDef
 * @param {string | null} content
 * @returns {string[]}
 */
function listTargetServerNames(targetDef, content) {
  if (typeof content !== 'string' || !content.trim()) return [];
  const parsed = parseServersFromTarget(targetDef, content);
  return parsed.ok ? [...new Set(parsed.servers.map((s) => s.name))].sort() : [];
}

/**
 * Resolve the canonical MCP source path inside `projectRoot`.
 *
 * @param {string} projectRoot
 * @param {string | null | undefined} explicitSource
 */
function resolveCanonicalMcpSourcePath(projectRoot, explicitSource) {
  if (typeof explicitSource === 'string' && explicitSource.trim()) {
    return assertSafeProjectPath(projectRoot, explicitSource.trim(), { allowLeafSymlinkInsideRoot: false });
  }
  for (const candidate of DEFAULT_MCP_SOURCES) {
    const safe = assertSafeProjectPath(projectRoot, candidate, { allowLeafSymlinkInsideRoot: false });
    if (safe.ok && safe.absPath) {
      const lst = lstatSafe(safe.absPath);
      if (lst && !lst.isSymbolicLink() && lst.isFile()) {
        return safe;
      }
    }
  }
  return assertSafeProjectPath(projectRoot, DEFAULT_MCP_SOURCES[1], { allowLeafSymlinkInsideRoot: false });
}

// Doctor installs only definitions fully represented by its normalized schema.
// Dropping a vendor field such as includeTools can broaden a server's permissions.
const DOCTOR_MCP_FIELDS = new Set([...MCP_SERVER_FIELDS, 'type', 'enabled', 'environment', 'http_headers', 'httpUrl', 'serverUrl', 'endpoint']);
const DOCTOR_MCP_TRANSPORTS = new Set(['stdio', 'local', 'sse', 'http', 'remote', 'streamable-http', 'streamablehttp']);

function isPortableDoctorMcpEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  for (const [key, value] of Object.entries(raw)) {
    if (!DOCTOR_MCP_FIELDS.has(key)) return false;
    if (['env', 'environment', 'headers', 'http_headers'].includes(key)) {
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          Object.entries(value).some(([k, v]) => !k.trim() || typeof v !== 'string')) return false;
    } else if (key === 'enabled' || key === 'disabled') {
      if (typeof value !== 'boolean') return false;
    } else if (key === 'args' || (key === 'command' && Array.isArray(value))) {
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) return false;
    } else if (typeof value !== 'string' || !value.trim()) {
      return false;
    }
  }
  // The normalizer chooses one spelling per field. Decline overlapping values.
  for (const aliases of [['type', 'transport'], ['url', 'httpUrl', 'serverUrl', 'endpoint'],
    ['env', 'environment'], ['headers', 'http_headers'], ['enabled', 'disabled']]) {
    if (aliases.filter((key) => Object.hasOwn(raw, key)).length > 1) return false;
  }
  if (Object.hasOwn(raw, 'args') && typeof raw.command !== 'string') return false;
  const transport = raw.type || raw.transport;
  return !transport || DOCTOR_MCP_TRANSPORTS.has(transport.toLowerCase());
}

/**
 * Read the same canonical source as full sync. Doctor can preview one requested
 * entry without changing other servers or claiming ownership in sync baselines.
 */
export function readProjectMcpSource(projectRoot) {
  const source = resolveCanonicalMcpSourcePath(projectRoot, null);
  if (!source.ok || !source.absPath) return null;
  const read = readFileUtf8Safe(source.absPath, { allowSymlink: false });
  if (!read.ok || !read.exists || !read.content) return null;
  let doc;
  try {
    parseUniqueJsoncWithSpans(read.content);
    doc = source.relPath === '.mcp.json'
      ? JSON.parse(read.content.replace(/^\uFEFF/, ''))
      : parseJsoncSafe(read.content);
  } catch {
    return null;
  }
  if (findMissingMcpServerMap(doc) || findMalformedMcpServerMaps(doc).length) return null;
  const schema = detectJsonMcpSourceSchema(doc, source.absPath);
  if (findMcpServerNameProblems(Object.keys(mcpMap(doc, schema.rootKey))).length) return null;
  const unsupportedNames = new Set(
    Object.entries(mcpMap(doc, schema.rootKey)).filter(([, raw]) => !isPortableDoctorMcpEntry(raw))
      .map(([key]) => key.trim().toLowerCase())
  );
  return { path: source.absPath, hash: read.sha256, servers: extractCanonicalServersFromJson(doc, schema), unsupportedNames };
}

// Insert at the opening brace. This avoids moving or stripping even a
// trailing comment, a duplicate-looking string literal, or a large integer.
function insertMissingJsonServer(target, text, server, rendered) {
  const rootKey = 'mcpServers';
  let root;
  try {
    root = parseUniqueJsoncWithSpans(text);
  } catch {
    throw new Error('MCP target config is invalid.');
  }
  const map = root.props?.find((p) => p.key === rootKey)?.valNode;
  const container = map || root;
  if (container.type !== 'object') throw new Error('MCP target server map must be an object.');
  if (map?.props.some((p) => p.key.toLowerCase() === server.name.toLowerCase())) return null;
  const key = map ? server.name : rootKey;
  const value = map ? rendered[rootKey][server.name] : rendered[rootKey];
  const pos = container.start + 1;
  const firstLine = text.slice(pos).match(/^([ \t]*(?:\r?\n)[ \t]*)/);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const indent = firstLine ? firstLine[1].split('\n').at(-1) : '';
  const firstGap = firstLine ? eol + (container.props.length ? indent : indent + '  ') : '';
  const serialized = firstLine
    ? JSON.stringify(value, null, 2).replace(/\n/g, firstGap)
    : JSON.stringify(value);
  const entry = firstGap + JSON.stringify(key) + ': ' + serialized + (container.props.length ? ',' : '');
  return text.slice(0, pos) + entry + text.slice(pos);
}

export function missingMcpSyncSpec(projectRoot, req, source, repoServers = []) {
  if (!source || !['any', 'project'].includes(req.scope)) return null;
  const name = req.name.toLowerCase();
  if (source.unsupportedNames.has(name)) return null;
  const matches = source.servers.filter((s) => s.name.toLowerCase() === name);
  if (matches.length !== 1) return null;
  const server = matches[0];
  if (server.disabled || validateMcpServerDef(server) || !inspectMcpServerForSecrets(server.name, server).safe) return null;
  // A manifest accepts any one eligible harness. Leave disabled and uneditable
  // configs in place and try the next target without changing the canonical file.
  for (const def of MCP_SYNC_TARGETS) {
    const target = projectMcpTarget(def, projectRoot);
    if (req.harnesses.length && !req.harnesses.includes(target.id)) continue;
    if (repoServers.some((s) => typeof s?.name === 'string' && s.name.toLowerCase() === name &&
      (s.harnessId || s.harness) === target.id)) continue;
    const safe = assertSafeProjectPath(projectRoot, target.relPath);
    if (!safe.ok || !safe.absPath || isSameFilePath(source.path, safe.absPath)) continue;
    if (lstatSafe(path.dirname(safe.absPath))?.isSymbolicLink()) continue;
    const layer = readOpenCodeLayer(projectRoot, safe.absPath);
    if (!layer || Object.keys(layer.servers).some((key) => key.trim().toLowerCase() === name)) continue;
    const existing = readFileUtf8Safe(safe.absPath, { allowSymlink: false, maxBytes: 1024 * 1024 });
    if (!existing.ok || (target.format !== 'codex-toml' && existing.exists && !existing.content)) continue;
    const v2 = target.id === 'opencode' && isOpenCodeV2(parseJsoncSafe(existing.content)?.mcp);
    const projected = roundTripServerThroughTarget(target, server, v2);
    if (!projected || MCP_SERVER_FIELDS.some((field) => !jsonDeepEqual(server[field], projected[field]))) continue;
    const spec = missingMcpTargetSpec(projectRoot, source, server, target, safe.absPath);
    if (!spec) continue;
    try {
      if (spec.transform(existing.content || '') !== null) return spec;
    } catch {
      // Invalid config, unsupported syntax, or a rewrite that drops local settings.
    }
  }
  return null;
}

function missingMcpTargetSpec(projectRoot, source, server, target, targetPath) {
  const name = server.name.toLowerCase();
  if (target.id === 'claude') {
    for (const rel of ['.claude/settings.json', '.claude/settings.local.json']) {
      const safe = assertSafeProjectPath(projectRoot, rel);
      if (!safe.ok || !safe.absPath) return null;
      const settings = readFileUtf8Safe(safe.absPath, { allowSymlink: false });
      if (!settings.ok) return null;
      if (settings.exists) {
        let doc;
        try { doc = JSON.parse(settings.content.replace(/^\uFEFF/, '')); } catch { return null; }
        if (!doc || (Array.isArray(doc.disabledMcpjsonServers) && doc.disabledMcpjsonServers.some(
          (n) => typeof n === 'string' && n.trim().toLowerCase() === name
        ))) return null;
      }
    }
  }
  return {
    path: targetPath,
    targetId: target.id,
    sourceHash: source.hash,
    sourcePath: source.path,
    previewText(text) {
      if (!text) return '';
      const entry = parseServersFromTarget(target, text).servers.find((s) => s.name.toLowerCase() === name);
      if (!entry) return '';
      const v2 = target.id === 'opencode' && isOpenCodeV2(parseJsoncSafe(text)?.mcp);
      const single = renderMcpTargetContent(target, v2 ? '{"mcp":{"servers":{}}}' : null, [entry]);
      return sanitizeMcpContentForDiff(target, single.content || '');
    },
    transform(text) {
      if (text) {
        if (target.format !== 'opencode-json' && target.format !== 'codex-toml') {
          try { JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error('MCP target requires strict JSON.'); }
        }
        const current = parseServersFromTarget(target, text);
        if (!current.ok || current.errors.length) throw new Error('MCP target config is invalid.');
        if (current.servers.some((s) => s.name.toLowerCase() === name)) return null;
      }
      const openCode = target.format === 'opencode-json';
      const rendered = renderMcpTargetContent(target, openCode ? text : null, [server]);
      if (!rendered.ok || !rendered.content || !rendered.written.includes(server.name)) {
        throw new Error('Cannot add the MCP server without changing unrelated settings.');
      }
      if (!text || openCode) return rendered.content;
      if (target.format !== 'codex-toml') {
        return insertMissingJsonServer(target, text, server, JSON.parse(rendered.content));
      }
      // A table array or an existing table for this server can occupy the
      // name even when it does not parse as a usable MCP definition.
      const occupied = scanTomlSections(text).some(({ segments, isArrayTable }) =>
        segments?.[0]?.toLowerCase() === 'mcp_servers' &&
        ((isArrayTable && segments.length === 1) || segments[1]?.toLowerCase() === name));
      if (occupied) throw new Error('Codex TOML already defines this MCP table.');
      const eol = text.includes('\r\n') ? '\r\n' : '\n';
      const gap = text.endsWith('\n') ? eol : eol + eol;
      return text + gap + rendered.content.replace(/\n/g, eol);
    },
  };
}

/**
 * @overload
 * @param {{projectRoot: string, missingRequirement: import('../project-manifest.js').ManifestMcpReq, repoServers?: any[]}} opts
 * @returns {Promise<ReturnType<typeof missingMcpSyncSpec>>}
 */
/**
 * @overload
 * @param {Parameters<typeof syncAllMcpConfigs>[0]} [opts]
 * @returns {ReturnType<typeof syncAllMcpConfigs>}
 */
/**
 * A requested manifest entry uses the Doctor transaction for its preview, backup, and write.
 * @param {any} [opts]
 */
export async function syncMcpConfigs(opts = {}) {
  if ('missingRequirement' in opts) {
    return missingMcpSyncSpec(opts.projectRoot, opts.missingRequirement, readProjectMcpSource(opts.projectRoot), opts.repoServers);
  }
  return syncAllMcpConfigs(opts);
}

/**
 * Synchronize canonical non-secret MCP server definitions across JSON and Codex TOML targets
 * with strict secret refusal, native env-var translation, field-level redacted diff previews,
 * pre-write hash revalidation, POSIX 0600 / mode preservation, verified pre-mutation backups,
 * and AbortSignal cancellation.
 *
 * @param {{
 *   projectRoot?: string,
 *   sourcePath?: string | null,
 *   targets?: string | string[] | null,
 *   dryRun?: boolean,
 *   onDrift?: string | null,
 *   noInput?: boolean,
 *   configDir?: string,
 *   backupDir?: string,
 *   baselinesPath?: string,
 *   diffWidth?: number | null,
 *   sideBySide?: boolean,
 *   ascii?: boolean,
 *   signal?: AbortSignal | null,
 *   resolveDrift?: ((item: {
 *     targetId: string,
 *     label: string,
 *     relPath: string,
 *     absPath: string,
 *     reason: string,
 *     diff: ReturnType<typeof buildSyncDiffPreview>,
 *   }) => Promise<'keep-local' | 'pull' | 'overwrite' | null> | 'keep-local' | 'pull' | 'overwrite' | null) | null,
 * }} [opts]
 */
async function syncAllMcpConfigs(opts = {}) {
  const projectRoot = path.resolve(opts.projectRoot || process.cwd());
  const dryRun = Boolean(opts.dryRun);
  const signal = opts.signal || null;
  const rawOnDrift = opts.onDrift ?? null;
  const explicitPolicy = rawOnDrift ? normalizeDriftPolicy(rawOnDrift) : null;

  const abortedResult = (extra = {}) => ({
    ok: false,
    exitCode: 130,
    code: 'ABORT_ERR',
    error: 'MCP sync cancelled.',
    projectRoot,
    sourcePath: null,
    dryRun,
    syncedServers: [],
    refusedServers: [],
    warnings: [],
    operations: [],
    conflicts: [],
    backup: null,
    ...extra,
  });

  if (signal?.aborted) {
    return abortedResult();
  }

  const targetSel = resolveMcpSyncTargets(opts.targets);
  if ((rawOnDrift && !explicitPolicy) || !targetSel.ok) {
    const error = rawOnDrift && !explicitPolicy
      ? `Invalid \`--on-drift\` policy "${rawOnDrift}". Expected one of: keep-local, pull, overwrite.`
      : `Unknown or empty MCP sync target(s): ${targetSel.invalid.join(', ')}. Valid targets: ${VALID_MCP_TARGET_IDS.join(', ')}.`;
    return {
      ok: false, exitCode: 2, code: 'INVALID_OPTION', error, projectRoot, sourcePath: null, dryRun,
      syncedServers: [], refusedServers: [], warnings: [], operations: [], conflicts: [], backup: null,
    };
  }

  const safeSource = resolveCanonicalMcpSourcePath(projectRoot, opts.sourcePath);
  if (!safeSource.ok || !safeSource.absPath || !safeSource.relPath) {
    return {
      ok: false,
      exitCode: 1,
      code: 'UNSAFE_PATH',
      error: safeSource.error || 'Unsafe canonical MCP source path.',
      projectRoot,
      sourcePath: null,
      dryRun,
      syncedServers: [],
      refusedServers: [],
      warnings: [],
      operations: [],
      conflicts: [],
      backup: null,
    };
  }

  const sourceRead = readFileUtf8Safe(safeSource.absPath, { allowSymlink: false });
  if (!sourceRead.ok) {
    return {
      ok: false,
      exitCode: 1,
      code: 'SOURCE_READ_ERROR',
      error: sourceRead.error || `Failed to read canonical MCP source ${safeSource.relPath}.`,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      syncedServers: [],
      refusedServers: [],
      warnings: [],
      operations: [],
      conflicts: [],
      backup: null,
    };
  }
  if (!sourceRead.exists || sourceRead.content === null) {
    return {
      ok: false,
      exitCode: 1,
      code: 'SOURCE_NOT_FOUND',
      error: `Canonical MCP config not found: ${safeSource.relPath} (create hm.mcp.json or .mcp.json, or pass --source <path>).`,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      syncedServers: [],
      refusedServers: [],
      warnings: [],
      operations: [],
      conflicts: [],
      backup: null,
    };
  }

  const store = loadSyncBaselines({ configDir: opts.configDir, baselinesPath: opts.baselinesPath });
  if (!store.ok) {
    return {
      ok: false,
      exitCode: 1,
      code: store.code || 'BASELINE_READ_ERROR',
      error: store.error || 'Failed to load sync baseline store.',
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      syncedServers: [],
      refusedServers: [],
      warnings: [],
      operations: [],
      conflicts: [],
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  const initialSourceHash = sourceRead.sha256;
  const initialSourceContent = sourceRead.content;
  const isTomlSource = /\.toml$/i.test(safeSource.absPath);
  let rawServers;
  let parsedSourceJson = null;
  let sourceSchema = { rootKey: 'mcpServers', dialect: /** @type {'claude-json' | 'gemini-json' | 'opencode-json' | 'cursor-json'} */ ('claude-json') };

  const liveClaudeDef = MCP_SYNC_TARGETS.find((t) => t.format === 'claude-json');
  const sourceIsLiveClaudeConfig =
    !isTomlSource && Boolean(liveClaudeDef) && isSameFilePath(safeSource.absPath, path.resolve(projectRoot, /** @type {any} */ (liveClaudeDef).relPath));

  /** @type {string[]} */
  const sourceDefErrors = [];
  if (isTomlSource) {
    const detailed = parseCodexTomlMcpServersDetailed(sourceRead.content);
    rawServers = detailed.servers;
    sourceDefErrors.push(...detailed.errors);
  } else {
    try {
      parsedSourceJson = jsoncAstToPlain(parseUniqueJsoncWithSpans(sourceRead.content));
    } catch { /* Invalid or duplicate keys must never drive managed removals. */ }
    if (!parsedSourceJson || typeof parsedSourceJson !== 'object' || Array.isArray(parsedSourceJson)) {
      return {
        ok: false,
        exitCode: 1,
        code: 'INVALID_SOURCE',
        error: `Canonical MCP source ${safeSource.relPath} is not a valid JSON object with unique keys.`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun,
        syncedServers: [],
        refusedServers: [],
        warnings: [],
        operations: [],
        conflicts: [],
        backup: null,
      };
    }
    // A malformed server map is an error BEFORE any removal is planned, never "no servers".
    sourceDefErrors.push(...findMalformedMcpServerMaps(parsedSourceJson));
    // So is a source with NO recognized server map key (a typo such as `mcpServer`).
    const missingMap = findMissingMcpServerMap(parsedSourceJson);
    if (missingMap) sourceDefErrors.push(missingMap);
    sourceSchema = detectJsonMcpSourceSchema(parsedSourceJson, safeSource.absPath);
    rawServers = extractCanonicalServersFromJson(parsedSourceJson, sourceSchema);
    const rootMap = mcpMap(parsedSourceJson, sourceSchema.rootKey);
    if (rootMap && typeof rootMap === 'object' && !Array.isArray(rootMap)) {
      // Empty or colliding names (`demo` and ` demo`) are rejected before anything is rendered.
      sourceDefErrors.push(...findMcpServerNameProblems(Object.keys(rootMap)));
      for (const [name, cfg] of Object.entries(rootMap)) {
        if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
          sourceDefErrors.push(`"${name}": definition is not an object`);
        }
      }
    }
  }
  // Every server must be startable BEFORE any write is planned: `{ "demo": {} }` is rejected here.
  for (const srv of rawServers) {
    const problem = validateMcpServerDef(srv);
    if (problem) sourceDefErrors.push(`"${srv.name}": ${problem}`);
  }

  // STRICT SECRET REFUSAL: filter out every server containing plaintext secrets/tokens!
  /** @type {Array<NonNullable<ReturnType<typeof normalizeMcpServerDef>>>} */
  let safeServers = [];
  /** @type {Array<{ server: string, findings: Array<{ field: string, reason: string }>, warning: string }>} */
  const refusedServers = [];
  /** @type {string[]} */
  const warnings = [];

  /** @param {string} code @param {string} error @param {Record<string, any>} [extra] */
  const failResult = (code, error, extra = {}) => ({
    ok: false,
    exitCode: 1,
    code,
    error,
    projectRoot,
    sourcePath: safeSource.absPath,
    sourceRelPath: safeSource.relPath,
    dryRun,
    syncedServers: safeServers.map((s) => s.name),
    refusedServers,
    warnings,
    operations: [],
    conflicts: [],
    backup: null,
    baselinesPath: store.filePath,
    ...extra,
  });

  if (sourceDefErrors.length > 0) {
    return failResult(
      'INVALID_SERVER',
      `Invalid MCP server definition(s) in ${safeSource.relPath}: ${sourceDefErrors.join('; ')}. No file was changed.`
    );
  }

  for (const srv of rawServers) {
    const check = inspectMcpServerForSecrets(srv.name, srv);
    if (!check.safe) {
      const safeFindings = check.findings.map((f) => ({ field: f.field, reason: f.reason }));
      const fieldList = safeFindings.map((f) => f.field).join(', ');
      refusedServers.push({
        server: srv.name,
        findings: safeFindings,
        warning: `Refused to sync MCP server "${srv.name}": plaintext secret detected in ${fieldList} (replace with \${ENV_VAR} reference).`,
      });
      continue;
    }
    safeServers.push(srv);
  }

  const refusedSourceNames = refusedServers.map((r) => r.server);
  const refusedSourceSet = new Set(refusedSourceNames);

  const targets = targetSel.targets.map((target) => projectMcpTarget(target, projectRoot, warnings));
  const sourceLayer = guardOpenCodeSource(projectRoot, safeSource.absPath);
  const openCodeTargets = targets.filter((t) => {
    if (t.id !== 'opencode') return false;
    const safe = assertSafeProjectPath(projectRoot, t.relPath);
    return safe.ok && safe.absPath && !isSameFilePath(safe.absPath, safeSource.absPath);
  });
  const renameError = recoverOpenCodeBaseline(projectRoot, openCodeTargets, store, safeSource.absPath);
  if (renameError) return failResult('AMBIGUOUS_OPENCODE', renameError);
  const layer = checkOpenCodeSyncLayer(projectRoot, openCodeTargets, store, safeServers);
  if (layer?.error) return failResult('AMBIGUOUS_OPENCODE', layer.error);
  // With no server left to sync, continue only when a selected target still holds a stale managed server.
  const hasStaleManagedTarget =
    safeServers.length === 0 &&
    targets.some((t) => {
      const sp = assertSafeProjectPath(projectRoot, t.relPath, { allowLeafSymlinkInsideRoot: false });
      return (
        sp.ok && Boolean(sp.absPath) &&
        staleManagedNames(getBaselineEntry(store, /** @type {string} */ (sp.absPath)), new Set(), refusedSourceSet).length > 0
      );
    });

  if (safeServers.length === 0 && !hasStaleManagedTarget) {
    return {
      ok: true,
      exitCode: 0,
      code: refusedServers.length > 0 ? 'ALL_SERVERS_REFUSED' : 'NO_SERVERS',
      error: null,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      syncedServers: [],
      refusedServers,
      warnings,
      operations: [],
      conflicts: [],
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  const buildPlan = (serversToSync) => {
    const items = [];
    const syncNameSet = new Set(serversToSync.map((s) => s.name));
    for (const targetDef of targets) {
      const safeTarget = assertSafeProjectPath(projectRoot, targetDef.relPath, { allowLeafSymlinkInsideRoot: false });
      if (!safeTarget.ok || !safeTarget.absPath || !safeTarget.relPath) {
        items.push({
          targetDef,
          targetId: targetDef.id,
          label: targetDef.label,
          relPath: targetDef.relPath,
          absPath: null,
          status: 'error',
          reason: safeTarget.reason || 'unsafe-path',
          hasDrift: false,
          desiredContent: null,
          currentContent: null,
          currentHash: null,
          expectedHash: null,
          desiredHash: null,
          baselineHash: null,
          diff: null,
          error: safeTarget.error || 'Unsafe target path',
          resolution: null,
          plannedAction: null,
          appliedAction: null,
        });
        continue;
      }

      if (isSameFilePath(safeTarget.absPath, safeSource.absPath)) {
        items.push({
          targetDef,
          targetId: targetDef.id,
          label: targetDef.label,
          relPath: safeTarget.relPath,
          absPath: safeTarget.absPath,
          status: 'source',
          reason: 'is-canonical-source',
          hasDrift: false,
          desiredContent: null,
          currentContent: null,
          currentHash: initialSourceHash,
          expectedHash: initialSourceHash,
          desiredHash: initialSourceHash,
          baselineHash: null,
          diff: null,
          error: null,
          resolution: null,
          plannedAction: null,
          appliedAction: 'skipped-source',
        });
        continue;
      }

      const baselineEntry = getBaselineEntry(store, safeTarget.absPath);
      const staleManaged = staleManagedNames(baselineEntry, syncNameSet, refusedSourceSet);
      // No server to sync: only a target with a stale managed server has work to do.
      if (serversToSync.length === 0 && staleManaged.length === 0) continue;

      const currentRead = readFileUtf8Safe(safeTarget.absPath, { allowSymlink: false });
      if (serversToSync.length === 0 && currentRead.ok && !currentRead.exists) continue;
      if (!currentRead.ok) {
        items.push({
          targetDef,
          targetId: targetDef.id,
          label: targetDef.label,
          relPath: safeTarget.relPath,
          absPath: safeTarget.absPath,
          status: 'error',
          reason: 'read-error',
          hasDrift: false,
          desiredContent: null,
          currentContent: null,
          currentHash: null,
          expectedHash: null,
          desiredHash: null,
          baselineHash: null,
          diff: null,
          error: currentRead.error || 'Failed to read target file',
          resolution: null,
          plannedAction: null,
          appliedAction: null,
        });
        continue;
      }

      const rendered = renderMcpTargetContent(
        targetDef,
        currentRead.exists ? currentRead.content : null,
        serversToSync,
        { removeNames: staleManaged, managedNames: managedNamesOf(baselineEntry), deferJsoncRefusal: true }
      );
      for (const w of rendered.warnings) {
        if (!warnings.includes(w)) warnings.push(w);
      }
      if (!rendered.ok || rendered.content === null) {
        items.push({
          targetDef,
          targetId: targetDef.id,
          label: targetDef.label,
          relPath: safeTarget.relPath,
          absPath: safeTarget.absPath,
          status: 'error',
          reason: 'invalid-target-format',
          hasDrift: false,
          desiredContent: null,
          currentContent: currentRead.content,
          currentHash: currentRead.sha256,
          expectedHash: currentRead.exists ? currentRead.sha256 : null,
          desiredHash: null,
          baselineHash: null,
          diff: null,
          error: rendered.error || 'Failed to render target file',
          errorCode: rendered.code || null,
          resolution: null,
          plannedAction: null,
          appliedAction: null,
        });
        continue;
      }

      const drift = classifyTargetDrift({
        desiredContent: rendered.content,
        baselineEntry,
        currentRead,
      });
      // Target-only servers added since the last sync survive a render untouched, so the render matches
      // and the target looks `unchanged`. Compare against the baseline's recorded server names so that
      // `--on-drift pull` still sees (and pulls) them.
      /** @type {string[]} */
      let localAdditions = [];
      if (currentRead.exists && Array.isArray(baselineEntry?.servers)) {
        const known = new Set([...baselineEntry.servers, ...serversToSync.map((s) => s.name), ...refusedSourceNames]);
        localAdditions = listTargetServerNames(targetDef, currentRead.content).filter((n) => !known.has(n));
      }
      if (drift.status === 'unchanged' && localAdditions.length > 0 && explicitPolicy === 'pull') {
        drift.status = 'conflict';
        drift.reason = 'local-server-added';
        drift.hasDrift = true;
      }
      const diff =
        drift.status === 'create' || drift.status === 'update' || drift.status === 'conflict'
          ? buildSyncDiffPreview({
              targetLabel: safeTarget.relPath,
              currentContent: currentRead.exists ? sanitizeMcpContentForDiff(targetDef, currentRead.content) : null,
              desiredContent: sanitizeMcpContentForDiff(targetDef, rendered.content) || '',
              redact: true,
              width: opts.diffWidth ?? null,
              sideBySide: Boolean(opts.sideBySide),
              ascii: Boolean(opts.ascii),
            })
          : null;

      items.push({
        targetDef,
        targetId: targetDef.id,
        label: targetDef.label,
        relPath: safeTarget.relPath,
        absPath: safeTarget.absPath,
        status: drift.status,
        reason: drift.reason,
        hasDrift: drift.hasDrift,
        desiredContent: rendered.content,
        currentContent: currentRead.exists ? currentRead.content : null,
        currentHash: drift.currentHash,
        expectedHash: currentRead.exists ? drift.currentHash : null,
        desiredHash: drift.desiredHash,
        baselineHash: drift.baselineHash,
        diff,
        error: drift.error,
        resolution: null,
        plannedAction: null,
        appliedAction: null,
        localAdditions,
        writtenNames: rendered.written,
        jsoncRefusal: rendered.jsoncRefusal || null,
      });
    }
    return items;
  };

  const plan = buildPlan(safeServers);
  // Refuse oversized rendered output BEFORE any write or successful dry-run (the next run could not read it back).
  for (const item of plan) {
    if (item.status === 'error' || item.status === 'source') continue;
    const sizeError = checkSyncOutputSize(item.desiredContent, item.relPath);
    if (sizeError) {
      item.status = 'error';
      item.reason = 'output-too-large';
      item.error = sizeError;
      item.diff = null;
    }
  }
  const pathErrors = plan.filter((p) => p.status === 'error');
  if (pathErrors.length > 0) {
    return {
      ok: false,
      exitCode: 1,
      code: pathErrors.every((e) => e.reason === 'output-too-large')
        ? 'OUTPUT_TOO_LARGE'
        : pathErrors.find((e) => e.errorCode)?.errorCode || 'UNSAFE_TARGET',
      error: pathErrors.map((e) => `${e.relPath}: ${e.error}`).join('; '),
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      syncedServers: safeServers.map((s) => s.name),
      refusedServers,
      warnings,
      operations: summarizeMcpOperations(plan),
      conflicts: [],
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  const conflicts = plan.filter((p) => p.status === 'conflict');

  // Dry-run WITHOUT explicit --on-drift: return raw plan + conflicts preview with zero writes.
  if (dryRun && conflicts.length > 0 && !explicitPolicy) {
    return {
      ok: true,
      exitCode: 0,
      code: null,
      error: null,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun: true,
      pulledFrom: null,
      canonicalUpdated: false,
      canonicalDiff: null,
      syncedServers: safeServers.map((s) => s.name),
      refusedServers,
      warnings,
      operations: summarizeMcpOperations(plan),
      conflicts: summarizeMcpOperations(conflicts),
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  /** @type {Array<{ item: any, policy: 'keep-local' | 'pull' | 'overwrite' }>} */
  const resolvedConflicts = [];
  if (conflicts.length > 0) {
    if (explicitPolicy) {
      for (const item of conflicts) {
        item.resolution = explicitPolicy;
        resolvedConflicts.push({ item, policy: explicitPolicy });
      }
    } else if (typeof opts.resolveDrift === 'function' && !opts.noInput) {
      for (const item of conflicts) {
        if (signal?.aborted) {
          return abortedResult({
            sourcePath: safeSource.absPath,
            sourceRelPath: safeSource.relPath,
            syncedServers: safeServers.map((s) => s.name),
            refusedServers,
            warnings,
            operations: summarizeMcpOperations(plan),
            conflicts: summarizeMcpOperations(conflicts),
            baselinesPath: store.filePath,
          });
        }
        const choice = await opts.resolveDrift({
          targetId: item.targetId,
          label: item.label,
          relPath: item.relPath,
          absPath: item.absPath,
          reason: item.reason,
          diff: item.diff,
        });
        if (signal?.aborted) {
          return abortedResult({
            sourcePath: safeSource.absPath,
            sourceRelPath: safeSource.relPath,
            syncedServers: safeServers.map((s) => s.name),
            refusedServers,
            warnings,
            operations: summarizeMcpOperations(plan),
            conflicts: summarizeMcpOperations(conflicts),
            baselinesPath: store.filePath,
          });
        }
        const normChoice = normalizeDriftPolicy(choice);
        if (!normChoice) {
          return {
            ok: false,
            exitCode: 1,
            code: 'DRIFT_CONFLICT',
            error: `Sync aborted: unresolved drift conflict in ${item.relPath}.`,
            projectRoot,
            sourcePath: safeSource.absPath,
            sourceRelPath: safeSource.relPath,
            dryRun: false,
            syncedServers: safeServers.map((s) => s.name),
            refusedServers,
            warnings,
            operations: summarizeMcpOperations(plan),
            conflicts: summarizeMcpOperations(conflicts),
            backup: null,
            baselinesPath: store.filePath,
          };
        }
        item.resolution = normChoice;
        resolvedConflicts.push({ item, policy: normChoice });
      }
    } else {
      const conflictList = conflicts.map((c) => c.relPath).join(', ');
      return {
        ok: false,
        exitCode: 1,
        code: 'DRIFT_CONFLICT',
        error: `Drift conflict detected in ${conflicts.length} MCP target(s): ${conflictList}. Refusing to overwrite local edits without --on-drift <keep-local|pull|overwrite>.`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun: false,
        syncedServers: safeServers.map((s) => s.name),
        refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: null,
        baselinesPath: store.filePath,
      };
    }
  }

  // Handle bidirectional `pull` from a locally edited MCP target back into canonical source.
  const pullItems = resolvedConflicts.filter((rc) => rc.policy === 'pull').map((rc) => rc.item);
  /** @type {string | null} */
  let canonicalNewContent = null;
  /** @type {string | null} */
  let pulledFrom = null;
  /** @type {Set<string>} */
  const refusedPullNames = new Set();
  /** @type {string[]} */
  let removedPullNames = [];

  if (pullItems.length > 0) {
    if (pullItems.length > 1) {
      const names = pullItems.map((p) => p.relPath).join(', ');
      return {
        ok: false,
        exitCode: 1,
        code: 'AMBIGUOUS_PULL',
        error: `Multiple MCP targets drifted (${names}). Re-run with \`--targets <id> --on-drift pull\` to select one target to pull back into ${safeSource.relPath}.`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun,
        syncedServers: safeServers.map((s) => s.name),
        refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: null,
        baselinesPath: store.filePath,
      };
    }
    const pullItem = pullItems[0];
    const pullV2 = pullItem.targetId === 'opencode' && isOpenCodeV2(parseJsoncSafe(pullItem.currentContent)?.mcp);
    const parsedPulled = parseServersFromTarget(pullItem.targetDef, pullItem.currentContent || '');
    if (!parsedPulled.ok) {
      return {
        ok: false,
        exitCode: 1,
        code: 'PULL_FAILED',
        error: parsedPulled.error || `Failed to parse ${pullItem.relPath} for pull.`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun,
        syncedServers: safeServers.map((s) => s.name),
        refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: null,
        baselinesPath: store.filePath,
      };
    }

    // Reject a pull target with an undecodable value or a server that cannot start, before any write.
    const pullDefErrors = [...(parsedPulled.errors || [])];
    const pullBaselineNames = getBaselineEntry(store, pullItem.absPath)?.servers;
    if (parsedPulled.missingRootKey && Array.isArray(pullBaselineNames) && pullBaselineNames.length > 0) {
      pullDefErrors.push(
        `no "${parsedPulled.missingRootKey}" server map found (to remove every server, keep an empty "${parsedPulled.missingRootKey}": {} map)`
      );
    }
    for (const srv of parsedPulled.servers) {
      const problem = validateMcpServerDef(srv);
      if (problem) pullDefErrors.push(`"${srv.name}": ${problem}`);
    }
    if (pullDefErrors.length > 0) {
      return failResult(
        'INVALID_SERVER',
        `Refused pull from ${pullItem.relPath}: invalid MCP server definition(s): ${pullDefErrors.join('; ')}. No file was changed.`,
        { operations: summarizeMcpOperations(plan), conflicts: summarizeMcpOperations(conflicts) }
      );
    }

    // Secret-check pulled servers: NEVER pull secrets AND NEVER erase refused local definitions on the pull target!
    const pulledSafe = [];
    for (const srv of parsedPulled.servers) {
      const sec = inspectMcpServerForSecrets(srv.name, srv);
      if (!sec.safe) {
        refusedPullNames.add(srv.name);
        const safeFindings = sec.findings.map((f) => ({ field: f.field, reason: f.reason }));
        refusedServers.push({
          server: srv.name,
          findings: safeFindings,
          warning: `Refused to pull MCP server "${srv.name}" from ${pullItem.relPath}: plaintext secret detected in ${safeFindings.map((f) => f.field).join(', ')} (local definition left untouched).`,
        });
        continue;
      }
      pulledSafe.push(srv);
    }

    // Check which safe servers actually changed relative to canonical
    const canonByName = new Map(safeServers.map((s) => [s.name, s]));
    // Compare each pulled server against the canonical server AS RENDERED FOR THIS TARGET, and merge
    // only the fields that differ. A lossy target (OpenCode v1 drops `cwd`) then never erases fields it
    // cannot represent, and servers the user did not touch are not rewritten at all.
    // The per-server hashes of the last sync tell WHICH side changed a server: only a server that
    // changed in the target is imported, a canonical edit to another server stays, and a server
    // that changed on both sides is a conflict. A baseline without hashes keeps the older comparison.
    const pullBaseline = getBaselineEntry(store, pullItem.absPath);
    /** @param {string} name @returns {string | null} */
    const baselineHashOf = (name) =>
      pullBaseline?.serverHashes && Object.hasOwn(pullBaseline.serverHashes, name) ? pullBaseline.serverHashes[name] : null;
    const pullManagedSet = new Set(Array.isArray(pullBaseline?.managedServers) ? pullBaseline.managedServers : []);
    /** @type {string[]} */
    const pullConflictNames = [];
    const changedSafePulled = [];
    for (const srv of pulledSafe) {
      if (refusedSourceSet.has(srv.name)) {
        // The canonical definition holds a plaintext secret and was refused: never replace it.
        const w = `Skipped pull of MCP server "${srv.name}" from ${pullItem.relPath}: its definition in ${safeSource.relPath} was refused (plaintext secret) and was left untouched.`;
        if (!warnings.includes(w)) warnings.push(w);
        continue;
      }
      const prev = canonByName.get(srv.name);
      const baseHash = baselineHashOf(srv.name);
      if (!prev) {
        // Baseline FIRST: a server that sync wrote here earlier and that the canonical source no longer
        // has was REMOVED there. It is not a new target server. Unchanged in the target, the canonical
        // deletion stands (the render removes it); edited in the target too, both sides changed.
        if (pullManagedSet.has(srv.name)) {
          if (!baseHash || mcpServerHash(srv) !== baseHash) pullConflictNames.push(srv.name);
          continue;
        }
        changedSafePulled.push(srv);
        continue;
      }
      if (baseHash && mcpServerHash(srv) === baseHash) continue;
      const asTarget = roundTripServerThroughTarget(pullItem.targetDef, prev, pullV2);
      if (!asTarget) {
        if (baseHash) pullConflictNames.push(srv.name);
        else if (JSON.stringify(prev) !== JSON.stringify(srv)) changedSafePulled.push(srv);
        continue;
      }
      if (JSON.stringify(asTarget) === JSON.stringify(srv)) continue;
      if (baseHash && mcpServerHash(asTarget) !== baseHash) {
        pullConflictNames.push(srv.name);
        continue;
      }
      /** @type {any} */
      const merged = { ...prev };
      for (const field of MCP_SERVER_FIELDS) {
        if (JSON.stringify(srv[field]) !== JSON.stringify(asTarget[field])) merged[field] = srv[field];
      }
      if (JSON.stringify(merged) !== JSON.stringify(prev)) changedSafePulled.push(merged);
    }

    // Servers that the last sync wrote to this target and the user has since deleted there are local
    // REMOVALS: propagate them instead of silently restoring the server while reporting `pulled`.
    const pulledNames = new Set(parsedPulled.servers.map((s) => s.name));
    removedPullNames = Array.isArray(pullBaseline?.servers)
      ? pullBaseline.servers.filter((n) => !pulledNames.has(n) && canonByName.has(n))
      : [];
    // A server deleted in the target and edited in the canonical source since the last sync is a conflict.
    for (const name of removedPullNames) {
      const baseHash = baselineHashOf(name);
      if (!baseHash) continue;
      const asTarget = roundTripServerThroughTarget(pullItem.targetDef, /** @type {any} */ (canonByName.get(name)), pullV2);
      if (!asTarget || mcpServerHash(asTarget) !== baseHash) pullConflictNames.push(name);
    }
    if (pullConflictNames.length > 0) {
      return failResult(
        'PULL_CONFLICT',
        `Refused pull from ${pullItem.relPath}: MCP server(s) ${pullConflictNames.map((n) => `"${n}"`).join(', ')} changed in both ${pullItem.relPath} and ${safeSource.relPath} since the last sync. Make the two definitions agree (or use --on-drift overwrite or keep-local), then run sync again. No file was changed.`,
        { pulledFrom: pullItem.relPath, operations: summarizeMcpOperations(plan), conflicts: summarizeMcpOperations(conflicts) }
      );
    }
    if ((removedPullNames.length || changedSafePulled.length) && sourceLayer?.conflicts(removedPullNames, changedSafePulled)) {
      return failResult('AMBIGUOUS_OPENCODE', 'Pull would change an overlapping OpenCode registration. Check opencode.json and opencode.jsonc.');
    }
    for (const name of removedPullNames) {
      const w = `Pulled removal of MCP server "${name}" from ${pullItem.relPath}: removed from ${safeSource.relPath} and from targets that sync previously wrote it to.`;
      if (!warnings.includes(w)) warnings.push(w);
    }

    // If a refused credential-bearing server exists on the pull target and NO safe servers changed,
    // abort cleanly so we never overwrite the user's local credential-bearing definition with an older canonical copy!
    if (refusedPullNames.size > 0 && changedSafePulled.length === 0 && removedPullNames.length === 0) {
      return {
        ok: false,
        exitCode: 1,
        code: 'PULL_REFUSED_SECRET',
        error: `Refused pull from ${pullItem.relPath}: local changes contain plaintext secrets (${[...refusedPullNames].join(', ')}). Local configuration was left untouched.`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun,
        pulledFrom: pullItem.relPath,
        syncedServers: safeServers.map((s) => s.name),
        refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: null,
        baselinesPath: store.filePath,
      };
    }

    // Merge ONLY safe pulled servers onto safeServers
    const mergedMap = new Map(safeServers.map((s) => [s.name, s]));
    for (const srv of changedSafePulled) {
      mergedMap.set(srv.name, srv);
    }
    for (const name of removedPullNames) {
      mergedMap.delete(name);
    }
    safeServers = [...mergedMap.values()];
    pulledFrom = pullItem.relPath;

    if (changedSafePulled.length > 0 || removedPullNames.length > 0) {
      if (isTomlSource) {
        const upd = updateCodexConfigToml(initialSourceContent, changedSafePulled, { removeNames: removedPullNames });
        if (upd.error) {
          return failResult(upd.code || 'PULL_FAILED', `${safeSource.relPath}: ${upd.error}`, {
            pulledFrom,
            operations: summarizeMcpOperations(plan),
            conflicts: summarizeMcpOperations(conflicts),
          });
        }
        for (const w of upd.warnings) {
          if (!warnings.includes(w)) warnings.push(w);
        }
        if (upd.skipped.length > 0) {
          return failResult(
            'PULL_UNREPRESENTABLE',
            `Refused pull from ${pullItem.relPath}: ${safeSource.relPath} cannot represent MCP server(s) ${upd.skipped.map((n) => `"${n}"`).join(', ')} (${upd.warnings.join(' ')}) No file was changed.`,
            { pulledFrom, operations: summarizeMcpOperations(plan), conflicts: summarizeMcpOperations(conflicts) }
          );
        }
        canonicalNewContent = upd.content;
      } else {
        // Write back into the source's ACTUAL root key (`servers`, `mcp_servers`, `mcp`, `mcpServers`) & dialect,
        // merging ONLY changed servers so untouched servers keep all source-only settings!
        const updatedDoc = parsedSourceJson ? { ...parsedSourceJson } : {};
        const rootKey = sourceSchema.rootKey;
        const existingCanonMap = { ...mcpMap(updatedDoc, rootKey) };
        const v2 = rootKey === 'mcp' && isOpenCodeV2(updatedDoc.mcp);
        for (const name of removedPullNames) {
          delete existingCanonMap[name];
        }
        /** @type {string[]} */
        const unrepresentable = [];
        for (const srv of changedSafePulled) {
          const existingEntry = Object.hasOwn(existingCanonMap, srv.name) ? existingCanonMap[srv.name] : null;
          // Claude's live `.mcp.json` has no disabled state: `disabled: true` there is ignored and the
          // server would start. Only an hm-owned source records a disabled server.
          const merged = mergeServerForJsonTarget(sourceSchema.dialect, srv, existingEntry, { canonical: !sourceIsLiveClaudeConfig, v2 });
          if (merged.skip || !merged.entry) {
            unrepresentable.push(
              srv.disabled && sourceIsLiveClaudeConfig
                ? `"${srv.name}" (it is disabled in ${pullItem.relPath}, and Claude ignores \`disabled\` in ${safeSource.relPath}; remove the server or use hm.mcp.json as the source)`
                : `"${srv.name}"${merged.reason ? ` (${merged.reason})` : ''}`
            );
            continue;
          }
          // The pulled server must read back from the source format unchanged. A format that drops a
          // field (OpenCode v1 has no `cwd`) would otherwise lose the edit while sync reports `pulled`.
          const readBack = normalizeMcpServerDef(srv.name, merged.entry, { dialect: sourceSchema.dialect });
          const lostFields = MCP_SERVER_FIELDS.filter(
            (field) => JSON.stringify(readBack ? readBack[field] : null) !== JSON.stringify(srv[field])
          );
          if (lostFields.length > 0) {
            unrepresentable.push(`"${srv.name}" (the ${sourceSchema.dialect} source format cannot store: ${lostFields.join(', ')})`);
            continue;
          }
          Object.defineProperty(existingCanonMap, srv.name, {
            value: merged.entry,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
        // Never report `pulled` while the canonical file drops the pulled server.
        if (unrepresentable.length > 0) {
          return failResult(
            'PULL_UNREPRESENTABLE',
            `Refused pull from ${pullItem.relPath}: ${safeSource.relPath} cannot represent MCP server(s) ${unrepresentable.join(', ')}. No file was changed.`,
            { pulledFrom, operations: summarizeMcpOperations(plan), conflicts: summarizeMcpOperations(conflicts) }
          );
        }
        setMcpMap(updatedDoc, rootKey, existingCanonMap);
        if (rootKey === 'mcp') {
          canonicalNewContent = editOpenCodeJsonc(initialSourceContent, parsedSourceJson, updatedDoc);
          if (canonicalNewContent === null) return failResult('INVALID_SOURCE', 'Cannot safely edit OpenCode source. Check for duplicate keys.');
        } else if (jsoncHasComments(initialSourceContent)) {
          if (!jsonDeepEqual(parsedSourceJson, updatedDoc)) {
            return failResult('JSONC_COMMENTS_PRESENT', jsoncCommentsError(safeSource.relPath), {
              pulledFrom,
              operations: summarizeMcpOperations(plan),
              conflicts: summarizeMcpOperations(conflicts),
            });
          }
        } else {
          canonicalNewContent = `${JSON.stringify(updatedDoc, null, 2)}\n`;
        }
      }
    }
  }

  if (layer?.conflicts(safeServers)) return failResult('AMBIGUOUS_OPENCODE', 'Pulled server also exists in opencode.json.');
  const keepLocalIds = new Set(
    resolvedConflicts.filter((rc) => rc.policy === 'keep-local').map((rc) => rc.item.targetId)
  );
  const overwriteIds = new Set(
    resolvedConflicts.filter((rc) => rc.policy === 'overwrite').map((rc) => rc.item.targetId)
  );
  const pullIds = new Set(pullItems.map((p) => p.targetId));

  const canonicalWillChange = canonicalNewContent !== null && canonicalNewContent !== initialSourceContent;
  const canonicalSourceTargetDef = isTomlSource
    ? MCP_SYNC_TARGETS.find((t) => t.format === 'codex-toml')
    : MCP_SYNC_TARGETS.find((t) => t.format === sourceSchema.dialect) || MCP_SYNC_TARGETS[0];
  const canonicalDiff = canonicalWillChange && canonicalNewContent !== null
    ? buildSyncDiffPreview({
        targetLabel: safeSource.relPath,
        currentContent: sanitizeMcpContentForDiff(canonicalSourceTargetDef, initialSourceContent),
        desiredContent: sanitizeMcpContentForDiff(canonicalSourceTargetDef, canonicalNewContent) || '',
        redact: true,
        width: opts.diffWidth ?? null,
        sideBySide: Boolean(opts.sideBySide),
        ascii: Boolean(opts.ascii),
      })
    : null;

  /** @type {Array<{ item: any, desired: string, desiredHash: string, action: string, skipBaseline?: boolean, baselineMeta: { servers: string[], managedServers: string[], serverHashes: Record<string, string> } }>} */
  const writeQueue = [];
  /** @type {Array<{ path: string, kind: string, targetId: string, sourcePath: string, sha256: string, servers?: string[], managedServers?: string[], serverHashes?: Record<string, string> }>} */
  const baselineUpdates = [];
  // Targets that need no write but get a baseline update: they are rechecked under the commit lock too.
  /** @type {any[]} */
  const baselineOnlyItems = [];
  // Items whose action needs no target write but only becomes true once the canonical source is written.
  /** @type {Array<{ item: any, action: string }>} */
  const appliedAfterSourceWrite = [];
  // Server names to record in a target's baseline. Local additions that were NOT pulled stay out, so a
  // later `--on-drift pull` still sees them as additions.
  // `managedServers` are ONLY the names that the renderer wrote to this target in this run
  // (`item.writtenNames`), plus the names that an earlier sync wrote and the source still has
  // (refused, or skipped by this target's renderer), so a later removal from the source still
  // propagates. A skipped server that sync never wrote is not managed: a local server with the same
  // name is never deleted later.
  // `serverHashes` record each server as the target holds it, so a later pull can tell which side changed.
  const safeNameSet = new Set(safeServers.map((s) => s.name));
  const baselineMetaFor = (item, content, prevBaseline) => {
    const unpulled = new Set(pullIds.has(item.targetId) ? [] : item.localAdditions || []);
    const parsed = typeof content === 'string' && content.trim() ? parseServersFromTarget(item.targetDef, content) : null;
    const presentServers = parsed?.ok ? parsed.servers : [];
    const present = [...new Set(presentServers.map((s) => s.name))].sort();
    const written = new Set(item.writtenNames || []);
    const prevManaged = new Set(Array.isArray(prevBaseline?.managedServers) ? prevBaseline.managedServers : []);
    const inSource = (n) => safeNameSet.has(n) || refusedSourceSet.has(n) || refusedPullNames.has(n);
    return {
      servers: present.filter((n) => !unpulled.has(n)),
      managedServers: present.filter((n) => written.has(n) || (prevManaged.has(n) && inSource(n))),
      serverHashes: Object.fromEntries(
        presentServers
          .filter((srv) => !unpulled.has(srv.name))
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
          .map((srv) => [srv.name, mcpServerHash(srv)])
      ),
    };
  };
  /** @type {string[]} */
  const rerenderErrors = [];
  /** @type {string[]} */
  const jsoncRefusals = [];

  for (const item of plan) {
    if (item.status === 'source') {
      item.plannedAction = 'skipped-source';
      item.appliedAction = 'skipped-source';
      continue;
    }
    if (keepLocalIds.has(item.targetId)) {
      item.plannedAction = 'kept-local';
      item.appliedAction = 'kept-local';
      item.diff = null;
      continue;
    }

    const isPullTarget = pullIds.has(item.targetId);
    // Exclude any refused local server names when rendering back to the pull target so they are NEVER overwritten!
    const targetServers =
      isPullTarget && refusedPullNames.size > 0
        ? safeServers.filter((s) => !refusedPullNames.has(s.name))
        : safeServers;

    // Remove only what sync itself wrote to this target: managed servers that the canonical source
    // no longer has (removed there directly, or by an earlier or current pull). Target-only servers
    // and refused servers stay. Baselines without `managedServers` fall back to the pulled removals.
    const itemBaseline = getBaselineEntry(store, item.absPath);
    const protectedNames = isPullTarget ? new Set([...refusedSourceSet, ...refusedPullNames]) : refusedSourceSet;
    const legacyPullRemovals =
      !Array.isArray(itemBaseline?.managedServers) && Array.isArray(itemBaseline?.servers)
        ? removedPullNames.filter((n) => itemBaseline.servers.includes(n))
        : [];
    const removeNames = [
      ...new Set([...staleManagedNames(itemBaseline, safeNameSet, protectedNames), ...legacyPullRemovals]),
    ];

    let desired = item.desiredContent;
    if (canonicalWillChange || removedPullNames.length > 0 || (isPullTarget && refusedPullNames.size > 0)) {
      const rerender = renderMcpTargetContent(item.targetDef, item.currentContent, targetServers, {
        removeNames,
        managedNames: managedNamesOf(itemBaseline),
        deferJsoncRefusal: true,
      });
      for (const w of rerender.warnings) {
        if (!warnings.includes(w)) warnings.push(w);
      }
      if (rerender.ok && rerender.content !== null) {
        desired = rerender.content;
        item.writtenNames = rerender.written;
        item.jsoncRefusal = rerender.jsoncRefusal || null;
      } else {
        // Never fall back to the content planned before the pull: it does not match the new source.
        rerenderErrors.push(rerender.error || `Failed to render ${item.relPath}`);
        continue;
      }
    }
    const desiredHash = sha256Hex(desired);
    item.desiredContent = desired;
    item.desiredHash = desiredHash;

    if (canonicalWillChange || isPullTarget) {
      item.diff =
        item.currentHash === desiredHash
          ? null
          : buildSyncDiffPreview({
              targetLabel: item.relPath,
              currentContent: item.currentContent !== null ? sanitizeMcpContentForDiff(item.targetDef, item.currentContent) : null,
              desiredContent: sanitizeMcpContentForDiff(item.targetDef, desired) || '',
              redact: true,
              width: opts.diffWidth ?? null,
              sideBySide: Boolean(opts.sideBySide),
              ascii: Boolean(opts.ascii),
            });
    }

    const skipBaseline = isPullTarget && refusedPullNames.size > 0;
    if (item.currentHash === desiredHash) {
      const noWriteAction = isPullTarget ? 'pulled' : 'unchanged';
      item.plannedAction = noWriteAction;
      if (canonicalWillChange && !dryRun) {
        appliedAfterSourceWrite.push({ item, action: noWriteAction });
      } else {
        item.appliedAction = noWriteAction;
      }
      const { servers, managedServers, serverHashes } = baselineMetaFor(item, desired, itemBaseline);
      if (
        !skipBaseline &&
        (!itemBaseline ||
          itemBaseline.recoveredFrom ||
          itemBaseline.sha256 !== desiredHash ||
          JSON.stringify(itemBaseline.servers || null) !== JSON.stringify(servers) ||
          JSON.stringify(itemBaseline.managedServers || null) !== JSON.stringify(managedServers) ||
          JSON.stringify(itemBaseline.serverHashes || null) !== JSON.stringify(serverHashes))
      ) {
        baselineOnlyItems.push(item);
        baselineUpdates.push({
          path: item.absPath,
          kind: 'mcp',
          targetId: item.targetId,
          sourcePath: safeSource.absPath,
          sha256: desiredHash,
          servers,
          managedServers,
          serverHashes,
        });
      }
      continue;
    }

    if (
      item.status === 'create' ||
      item.status === 'update' ||
      overwriteIds.has(item.targetId) ||
      isPullTarget ||
      (canonicalWillChange && item.status === 'unchanged')
    ) {
      const action =
        item.status === 'create'
          ? 'created'
          : isPullTarget
            ? 'pulled'
            : overwriteIds.has(item.targetId)
              ? 'overwritten'
              : 'updated';
      // The refusal for a commented JSONC file applies only here, where the resolved plan WRITES the
      // file. A target that `--on-drift keep-local` keeps never reaches this point.
      if (item.jsoncRefusal) {
        jsoncRefusals.push(item.jsoncRefusal);
        continue;
      }
      // Planned, not applied: `appliedAction` is set only after this item's write succeeds.
      item.plannedAction = action;
      item.appliedAction = dryRun ? `would-${action}` : null;
      writeQueue.push({
        item,
        desired,
        desiredHash,
        action,
        skipBaseline,
        baselineMeta: baselineMetaFor(item, desired, itemBaseline),
      });
    }
  }

  if (rerenderErrors.length > 0) {
    for (const w of writeQueue) w.item.appliedAction = null;
    return failResult('RENDER_FAILED', `${rerenderErrors.join('; ')}. No file was changed.`, {
      pulledFrom,
      operations: summarizeMcpOperations(plan),
      conflicts: summarizeMcpOperations(conflicts),
    });
  }

  if (jsoncRefusals.length > 0) {
    for (const w of writeQueue) w.item.appliedAction = null;
    return failResult('JSONC_COMMENTS_PRESENT', `${jsoncRefusals.join('; ')} No file was changed.`, {
      pulledFrom,
      operations: summarizeMcpOperations(plan),
      conflicts: summarizeMcpOperations(conflicts),
    });
  }

  const oversized = [
    canonicalWillChange ? checkSyncOutputSize(canonicalNewContent, safeSource.relPath) : null,
    ...writeQueue.map((w) => checkSyncOutputSize(w.desired, w.item.relPath)),
  ].filter(Boolean);
  if (oversized.length > 0) {
    for (const w of writeQueue) w.item.appliedAction = null;
    return {
      ok: false,
      exitCode: 1,
      code: 'OUTPUT_TOO_LARGE',
      error: oversized.join('; '),
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun,
      pulledFrom,
      syncedServers: safeServers.map((s) => s.name),
      refusedServers,
      warnings,
      operations: summarizeMcpOperations(plan),
      conflicts: summarizeMcpOperations(conflicts),
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  // Dry-run with resolved plan: return complete preview (including canonicalDiff) with ZERO writes.
  if (dryRun) {
    return {
      ok: true,
      exitCode: 0,
      code: null,
      error: null,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun: true,
      pulledFrom,
      canonicalUpdated: canonicalWillChange,
      canonicalDiff: summarizeSyncDiff(canonicalDiff),
      syncedServers: safeServers.map((s) => s.name),
      refusedServers,
      warnings,
      operations: summarizeMcpOperations(plan),
      conflicts: summarizeMcpOperations(conflicts),
      backup: null,
      baselinesPath: store.filePath,
    };
  }

  if (signal?.aborted) {
    return abortedResult({
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      pulledFrom,
      syncedServers: safeServers.map((s) => s.name),
      refusedServers,
      warnings,
      operations: summarizeMcpOperations(plan),
      conflicts: summarizeMcpOperations(conflicts),
      baselinesPath: store.filePath,
    });
  }

  // Mandatory verified pre-mutation backup whenever ANY file will be written.
  let backupResult = null;
  if (canonicalWillChange || writeQueue.length > 0) {
    // The canonical source is snapshotted ONLY when sync will modify it (pull). An unchanged source may
    // hold refused plaintext credentials, which must never be copied into the backup store.
    /** @type {string[]} */
    const pathsToBackup = [];
    const requiredBackupPaths = [];
    if (canonicalWillChange) {
      pathsToBackup.push(safeSource.absPath);
      requiredBackupPaths.push(safeSource.absPath);
    }
    for (const w of writeQueue) {
      if (w.item.absPath) {
        pathsToBackup.push(w.item.absPath);
        if (w.item.expectedHash !== null) {
          requiredBackupPaths.push(w.item.absPath);
        }
      }
    }
    backupResult = await createSyncPreMutationBackup('mcp-sync', pathsToBackup, {
      projectRoot,
      requiredPaths: requiredBackupPaths,
      configDir: opts.configDir,
      backupDir: opts.backupDir,
      signal,
      note: pulledFrom
        ? `Pre-mutation backup before MCP sync (pull from ${pulledFrom})`
        : `Pre-mutation backup before MCP sync (${safeSource.relPath})`,
    });
    if (signal?.aborted || backupResult.code === 'ABORT_ERR') {
      return abortedResult({
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        pulledFrom,
        syncedServers: safeServers.map((s) => s.name),
        refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: backupResult,
        baselinesPath: store.filePath,
      });
    }
    if (!backupResult.ok) {
      return {
        ok: false,
        exitCode: 1,
        code: backupResult.code || 'BACKUP_FAILED',
        error: `Aborted MCP sync because pre-mutation backup failed: ${backupResult.error}`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun: false,
        pulledFrom,
        syncedServers: safeServers.map((s) => s.name),
        refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: backupResult,
        baselinesPath: store.filePath,
      };
    }
  }

  // The commit section runs under the sync commit lock: final hash recheck -> writes -> baseline update.
  // A competing sync process waits, then fails its own recheck instead of discarding these writes.
  const commitFailure = () => {
    if (layer?.changed() || (canonicalWillChange && sourceLayer?.changed())) {
      return failResult('CONCURRENT_MODIFICATION', 'OpenCode sibling changed. Run sync again.');
    }
    // Pre-commit TOCTOU verification for canonical source AND all targets before writing anything!
    // The canonical source is rechecked even when only targets are written or only a baseline is
    // recorded: the targets and the baselines were derived from it.
    {
      const srcCheck = verifyExpectedFileState(safeSource.absPath, initialSourceHash);
      if (!srcCheck.ok) {
        return {
          ok: false,
          exitCode: 1,
          code: srcCheck.code || 'CONCURRENT_MODIFICATION',
          error: srcCheck.error || `Canonical source changed before write: ${safeSource.relPath}`,
          projectRoot,
          sourcePath: safeSource.absPath,
          sourceRelPath: safeSource.relPath,
          dryRun: false,
          pulledFrom,
          syncedServers: safeServers.map((s) => s.name),
          refusedServers,
          warnings,
          operations: summarizeMcpOperations(plan),
          conflicts: summarizeMcpOperations(conflicts),
          backup: backupResult,
          baselinesPath: store.filePath,
        };
      }
    }
    // Every pull input is rechecked too, including one that needs no write itself, and so is every
    // target whose baseline is about to be recorded without a write.
    const preWriteChecks = writeQueue.map((w) => w.item);
    for (const p of [...(canonicalWillChange ? pullItems : []), ...baselineOnlyItems]) {
      if (!preWriteChecks.includes(p)) preWriteChecks.push(p);
    }
    for (const checkItem of preWriteChecks) {
      if (checkItem.targetId === 'opencode' && resolveOpenCodeMcpConfig(projectRoot).file !== checkItem.absPath) {
        return failResult('CONCURRENT_MODIFICATION', 'Active OpenCode config changed. Run sync again.');
      }
      const entry = { item: checkItem };
      const targetCheck = verifyExpectedFileState(entry.item.absPath, entry.item.expectedHash);
      if (!targetCheck.ok) {
        return {
          ok: false,
          exitCode: 1,
          code: targetCheck.code || 'CONCURRENT_MODIFICATION',
          error: targetCheck.error || `Target changed before write: ${entry.item.relPath}`,
          projectRoot,
          sourcePath: safeSource.absPath,
          sourceRelPath: safeSource.relPath,
          dryRun: false,
          pulledFrom,
          syncedServers: safeServers.map((s) => s.name),
          refusedServers,
          warnings,
          operations: summarizeMcpOperations(plan),
          conflicts: summarizeMcpOperations(conflicts),
          backup: backupResult,
          baselinesPath: store.filePath,
        };
      }
    }

    // Write the canonical source first. OpenCode configs may contain inline credentials.
    if (canonicalWillChange && canonicalNewContent !== null) {
      const srcWrite = writeManagedFileAtomic(projectRoot, safeSource.absPath, canonicalNewContent, {
        defaultMode: 0o600,
        preserveMode: sourceSchema.dialect !== 'opencode-json',
        expectedHash: initialSourceHash,
        tmpPrefix: '.hm-mcp-src',
        signal,
      });
      if (!srcWrite.ok) {
        return {
          ok: false,
          exitCode: srcWrite.code === 'ABORT_ERR' ? 130 : 1,
          code: srcWrite.code || 'WRITE_FAILED',
          error: `Failed to update canonical MCP source ${safeSource.relPath}: ${srcWrite.error}`,
          projectRoot,
          sourcePath: safeSource.absPath,
          sourceRelPath: safeSource.relPath,
          dryRun: false,
          pulledFrom,
          syncedServers: safeServers.map((s) => s.name),
          refusedServers,
          warnings,
          operations: summarizeMcpOperations(plan),
          conflicts: summarizeMcpOperations(conflicts),
          backup: backupResult,
          baselinesPath: store.filePath,
        };
      }
    }
    for (const deferred of appliedAfterSourceWrite) {
      deferred.item.appliedAction = deferred.action;
    }

    // New files and OpenCode configs use 0600. Other existing targets retain their mode.
    for (const entry of writeQueue) {
      const res = writeManagedFileAtomic(projectRoot, entry.item.absPath, entry.desired, {
        defaultMode: 0o600,
        preserveMode: entry.item.targetId !== 'opencode',
        expectedHash: entry.item.expectedHash,
        tmpPrefix: `.hm-mcp-${entry.item.targetId}`,
        signal,
      });
      if (!res.ok) {
        return {
          ok: false,
          exitCode: res.code === 'ABORT_ERR' ? 130 : 1,
          code: res.code || 'WRITE_FAILED',
          error: `Failed to write ${entry.item.relPath}: ${res.error}`,
          projectRoot,
          sourcePath: safeSource.absPath,
          sourceRelPath: safeSource.relPath,
          dryRun: false,
          pulledFrom,
          syncedServers: safeServers.map((s) => s.name),
          refusedServers,
          warnings,
          operations: summarizeMcpOperations(plan),
          conflicts: summarizeMcpOperations(conflicts),
          backup: backupResult,
          baselinesPath: store.filePath,
        };
      }
      entry.item.appliedAction = entry.action;
      entry.item.currentHash = entry.desiredHash;
      if (!entry.skipBaseline) {
        baselineUpdates.push({
          path: entry.item.absPath,
          kind: 'mcp',
          targetId: entry.item.targetId,
          sourcePath: safeSource.absPath,
          sha256: entry.desiredHash,
          ...entry.baselineMeta,
        });
      }
    }

    // Retire a renamed file only when its replacement baseline is committed.
    const removePaths = baselineUpdates.map((u) => getBaselineEntry(store, u.path)?.recoveredFrom).filter(Boolean);
    const saveRes = updateSyncBaselines(baselineUpdates, {
      removePaths,
      lockHeld: true,
      configDir: opts.configDir,
      baselinesPath: opts.baselinesPath,
    });
    if (!saveRes.ok) {
      return {
        ok: false,
        exitCode: 1,
        code: 'BASELINE_SAVE_FAILED',
        error: `MCP configs synced, but failed to persist baselines: ${saveRes.error}`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun: false,
        pulledFrom,
        syncedServers: safeServers.map((s) => s.name),
        refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: backupResult,
        baselinesPath: store.filePath,
      };
    }
    return null;
  };
  if (canonicalWillChange || writeQueue.length > 0 || baselineUpdates.length > 0) {
    const commit = withSyncCommitLock({ configDir: opts.configDir, baselinesPath: opts.baselinesPath }, commitFailure);
    if (!commit.ok) {
      return {
        ok: false,
        exitCode: 1,
        code: 'SYNC_LOCK_FAILED',
        error: `Sync aborted before writing: ${commit.error}`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun: false,
        pulledFrom,
        syncedServers: safeServers.map((s) => s.name),
        refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: backupResult,
        baselinesPath: store.filePath,
      };
    }
    if (commit.value) return commit.value;
  }

  return {
    ok: true,
    exitCode: 0,
    code: null,
    error: null,
    projectRoot,
    sourcePath: safeSource.absPath,
    sourceRelPath: safeSource.relPath,
    dryRun: false,
    pulledFrom,
    canonicalUpdated: canonicalWillChange,
    canonicalDiff: summarizeSyncDiff(canonicalDiff),
    syncedServers: safeServers.map((s) => s.name),
    refusedServers,
    warnings,
    operations: summarizeMcpOperations(plan),
    conflicts: summarizeMcpOperations(conflicts),
    backup: backupResult,
    baselinesPath: store.filePath,
  };
}

/**
 * Strip raw contents and guarantee redacted diff previews in operation summaries.
 *
 * @param {any[]} items
 */
function summarizeMcpOperations(items) {
  return items.map((item) => ({
    targetId: item.targetId,
    label: item.label,
    relPath: item.relPath,
    absPath: item.absPath,
    status: item.status,
    reason: item.reason,
    hasDrift: Boolean(item.hasDrift),
    resolution: item.resolution || null,
    plannedAction: item.plannedAction || null,
    appliedAction: item.appliedAction || null,
    currentHash: item.currentHash || null,
    desiredHash: item.desiredHash || null,
    baselineHash: item.baselineHash || null,
    diff: summarizeSyncDiff(item.diff),
    error: item.error || null,
  }));
}

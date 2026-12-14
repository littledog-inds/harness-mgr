// Env-var placeholder translation and plaintext secret refusal heuristics for MCP sync.

import {
  redactPemBlocks,
  redactSecretsText,
  redactStandaloneJwts,
  redactUrlMatch,
} from '../../redaction.js';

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

const SECRET_CLI_FLAG_RE =
  /^--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|cookie|user|proxy-user|u|U|b)$/i;

const SECRET_CLI_FLAG_EQ_RE =
  /^(--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|cookie|user|proxy-user))=(.+)$/i;

const ENV_ASSIGN_ARG_RE = /^([A-Za-z_][A-Za-z0-9_.-]{0,64})=(.+)$/;

/**
 * Return true when a string contains any `${VAR}`, `${env:VAR}`, or `{env:VAR}` placeholder token.
 *
 * @param {unknown} val
 * @returns {boolean}
 */
export function hasEnvRefToken(val) {
  return typeof val === 'string' && HAS_ENV_REF_RE.test(val);
}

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
export function extractAuthSchemeEnvRef(val) {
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
export function canonicalizeEnvRefs(val) {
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
export function translateToCursorEnvRefs(val) {
  if (typeof val !== 'string') return String(val ?? '');
  return val.replace(ENV_REF_TOKEN_RE, (_m, g1, g2) => `\${env:${g1 || g2}}`);
}

/**
 * Translate canonical `${VAR}` / `${env:VAR}` references into OpenCode `{env:VAR}` syntax.
 *
 * @param {string} val
 * @returns {string}
 */
export function translateToOpenCodeEnvRefs(val) {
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
      try { decKey = decodeURIComponent(rk); } catch { /* malformed percent-encoding: inspect raw key */ }
      try { decVal = decodeURIComponent(rv); } catch { /* malformed percent-encoding: inspect raw value */ }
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
    try { decVal = decodeURIComponent(rv); } catch { /* malformed percent-encoding: inspect raw value */ }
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

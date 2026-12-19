import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';
import zlib from 'node:zlib';

export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 300_000;
export const DEFAULT_NETWORK_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB hard memory cap for proxied responses
export const OFFLINE_ERROR_CODE = 'ERR_HM_OFFLINE';

const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CTRL_CHAR_RE_G = /[\x00-\x1f\x7f]/g;
const DURATION_RE = /^([+-]?)(\d+(?:\.\d+)?|\.\d+)[ \t]*(ms|s|m)?$/i;
const BARE_POS_NUM_RE = /^\+?(?:\d+(?:\.\d+)?|\.\d+)$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const ALLOWED_PROXY_PROTOCOLS = new Set(['http:', 'https:']);
const ALLOWED_TARGET_PROTOCOLS = new Set(['http:', 'https:']);
const PUBLIC_METADATA_TRACE_HOSTS = new Set([
  'registry.npmjs.org',
  'pypi.org',
  'api.github.com',
  'github.com',
  'raw.githubusercontent.com',
]);
const SUPPORTED_CONTENT_ENCODINGS = new Set(['gzip', 'x-gzip', 'deflate', 'br', 'identity']);
const MAX_PROXY_URL_LENGTH = 2048;
const MAX_ENCODING_LAYERS = 3;

let defaultCliTimeoutMs = null;
let defaultConfigTimeoutMs = null;
let cliOfflineMode = null;
let configOfflineMode = false;
let configOfflineSwitchGen = 0;
let configUseGithubToken = true;
let cliTraceNet = false;
let networkTraceWriter = null;
let networkDebugLogger = null;
let localCacheWipeGen = 0;
const activeNetworkControllers = new Set();

function abortActiveRequestsIfOffline(fromConfigSwitch = false) {
  for (const entry of Array.from(activeNetworkControllers)) {
    // When the user explicitly flips Offline Mode ON via setConfigOfflineMode(true),
    // ignore a request's stale startup `configOffline: false` default unless a higher-priority
    // override (explicit `offline: false`, CLI `--offline=false`, or `HM_OFFLINE=0`) protects it.
    const effectiveConfigOffline = fromConfigSwitch ? undefined : entry.configOffline;
    if (isOfflineMode({ env: entry.env, offline: entry.explicitOffline, configOffline: effectiveConfigOffline })) {
      try {
        entry.abort(makeOfflineError(entry.purpose || 'offline mode enabled'));
      } catch { /* best-effort abort; remaining requests must still be cancelled */ }
    }
  }
}

/**
 * Increment the shared local-cache wipe generation so in-flight async cache writers
 * (version checks, release notes, self-update checks) skip recreating files after a wipe.
 *
 * @returns {number}
 */
export function bumpLocalCacheWipeGeneration() {
  localCacheWipeGen += 1;
  return localCacheWipeGen;
}

/**
 * Return the current local-cache wipe generation counter.
 *
 * @returns {number}
 */
export function getLocalCacheWipeGeneration() {
  return localCacheWipeGen;
}

/**
 * Register (or clear with `null`) an optional diagnostic logger `(event, details) => void`
 * invoked for outbound network requests and errors with redacted proxy/URL details.
 */
export function setNetworkDebugLogger(fn) {
  networkDebugLogger = typeof fn === 'function' ? fn : null;
}

/**
 * Parse an environment boolean flag (`1`/`true`/`yes`/`on` => `true`, `0`/`false`/`no`/`off` => `false`, else `null`).
 *
 * @param {unknown} raw
 * @returns {boolean | null}
 */
function parseEnvBool(raw) {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  if (!norm) return null;
  if (norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on') return true;
  if (norm === '0' || norm === 'false' || norm === 'no' || norm === 'off') return false;
  return null;
}

/**
 * Configure (or reset with `null`) the CLI `--offline` kill-switch for this process.
 *
 * @param {boolean | null | undefined} enabled
 * @returns {boolean | null}
 */
export function setCliOfflineMode(enabled) {
  cliOfflineMode = typeof enabled === 'boolean' ? enabled : null;
  if (cliOfflineMode === true) {
    abortActiveRequestsIfOffline();
  }
  return cliOfflineMode;
}

/**
 * Return the CLI `--offline` override state (`true`, `false`, or `null` when unset).
 *
 * @returns {boolean | null}
 */
export function getCliOfflineMode() {
  return cliOfflineMode;
}

/**
 * Configure the saved `config.offlineMode` default (below `--offline` and `HM_OFFLINE`).
 *
 * @param {boolean} enabled
 * @returns {boolean}
 */
export function setConfigOfflineMode(enabled) {
  const next = Boolean(enabled);
  if (next !== configOfflineMode) {
    configOfflineMode = next;
    configOfflineSwitchGen += 1;
  }
  if (configOfflineMode) {
    abortActiveRequestsIfOffline(true);
  }
  return configOfflineMode;
}

/**
 * Snapshot a per-call `configOffline` default tied to the current `setConfigOfflineMode()`
 * generation so it preserves the caller's starting config selection while immediately yielding
 * to any later live `setConfigOfflineMode()` toggle during retries or multi-step operations.
 *
 * @param {boolean} initialValue
 * @returns {{ value: boolean, gen: number }}
 */
export function createConfigOfflinePolicy(initialValue) {
  return Object.freeze({ value: Boolean(initialValue), gen: configOfflineSwitchGen });
}

/**
 * Return the saved `config.offlineMode` default.
 *
 * @returns {boolean}
 */
export function getConfigOfflineMode() {
  return configOfflineMode;
}

/**
 * Resolve whether outbound networking is blocked using strict precedence:
 * explicit `offline` call opt > CLI `--offline` > `HM_OFFLINE` env > saved `config.offlineMode` > `false`.
 *
 * @param {{ env?: Record<string, string | undefined>, offline?: boolean, configOffline?: boolean | { value: boolean, gen: number } }} [opts]
 * @returns {boolean}
 */
export function isOfflineMode({ env = process.env, offline = undefined, configOffline = undefined } = {}) {
  if (typeof offline === 'boolean') return offline;
  if (cliOfflineMode !== null) return cliOfflineMode;
  const envVal = parseEnvBool(env && typeof env === 'object' ? env.HM_OFFLINE : undefined);
  if (envVal !== null) return envVal;
  if (typeof configOffline === 'boolean') return configOffline;
  if (configOffline && typeof configOffline === 'object' && typeof configOffline.value === 'boolean') {
    return configOffline.gen === configOfflineSwitchGen ? configOffline.value : configOfflineMode;
  }
  return configOfflineMode;
}

/**
 * Inspect whether CLI `--offline` or `HM_OFFLINE` overrides `config.offlineMode` for this session.
 *
 * @param {{ env?: Record<string, string | undefined> }} [opts]
 * @returns {{ locked: boolean, enabled: boolean, source: '--offline' | 'HM_OFFLINE' | null }}
 */
export function getOfflineOverrideReason({ env = process.env } = {}) {
  if (cliOfflineMode !== null) {
    return { locked: true, enabled: cliOfflineMode, source: '--offline' };
  }
  const envVal = parseEnvBool(env && typeof env === 'object' ? env.HM_OFFLINE : undefined);
  if (envVal !== null) {
    return { locked: true, enabled: envVal, source: 'HM_OFFLINE' };
  }
  return { locked: false, enabled: configOfflineMode, source: null };
}

/**
 * Configure the saved `config.useGithubToken` default (below `HM_NO_GITHUB_AUTH`).
 *
 * @param {boolean} enabled
 * @returns {boolean}
 */
export function setConfigUseGithubToken(enabled) {
  configUseGithubToken = enabled !== false;
  return configUseGithubToken;
}

/**
 * Return the saved `config.useGithubToken` default.
 *
 * @returns {boolean}
 */
export function getConfigUseGithubToken() {
  return configUseGithubToken;
}

/**
 * Resolve whether ambient `GITHUB_TOKEN` / `GH_TOKEN` may be attached to `https://api.github.com`.
 * Precedence: explicit `useGithubToken` opt > `HM_NO_GITHUB_AUTH` env > saved `config.useGithubToken` > `true`.
 *
 * @param {{ env?: Record<string, string | undefined>, useGithubToken?: boolean }} [opts]
 * @returns {boolean}
 */
export function isGithubAuthEnabled({ env = process.env, useGithubToken = undefined } = {}) {
  if (typeof useGithubToken === 'boolean') return useGithubToken;
  const noAuth = parseEnvBool(env && typeof env === 'object' ? env.HM_NO_GITHUB_AUTH : undefined);
  if (noAuth === true) return false;
  if (noAuth === false) return true;
  return configUseGithubToken;
}

/**
 * Inspect whether `HM_NO_GITHUB_AUTH` overrides `config.useGithubToken` for this session.
 *
 * @param {{ env?: Record<string, string | undefined> }} [opts]
 * @returns {{ locked: boolean, enabled: boolean, source: 'HM_NO_GITHUB_AUTH' | null }}
 */
export function getGithubAuthOverrideReason({ env = process.env } = {}) {
  const noAuth = parseEnvBool(env && typeof env === 'object' ? env.HM_NO_GITHUB_AUTH : undefined);
  if (noAuth !== null) {
    return { locked: true, enabled: !noAuth, source: 'HM_NO_GITHUB_AUTH' };
  }
  return { locked: false, enabled: configUseGithubToken, source: null };
}

/**
 * Return true when `err` represents an outbound request blocked by offline mode.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isOfflineError(err) {
  return Boolean(err && typeof err === 'object' && /** @type {{ code?: unknown }} */ (err).code === OFFLINE_ERROR_CODE);
}

export function makeOfflineError(purpose = null) {
  const detail = purpose ? ` (${purpose})` : '';
  const err = new Error(`Offline mode is active; blocked outbound request${detail}`);
  err.name = 'OfflineError';
  /** @type {any} */ (err).code = OFFLINE_ERROR_CODE;
  return err;
}

/**
 * Configure the CLI `--trace-net` switch for live redacted outbound URL logging to stderr.
 *
 * @param {boolean} enabled
 * @returns {boolean}
 */
export function setCliTraceNet(enabled) {
  cliTraceNet = Boolean(enabled);
  return cliTraceNet;
}

/**
 * Register (or reset with `null`) a custom writer `(line: string) => void` for `--trace-net` output.
 * Defaults to `process.stderr.write`.
 *
 * @param {((line: string) => void) | null} fn
 */
export function setNetworkTraceWriter(fn) {
  networkTraceWriter = typeof fn === 'function' ? fn : null;
}

/**
 * Return true when live network request tracing is enabled via `--trace-net` or `HM_DEBUG_NET=1`.
 *
 * @param {{ env?: Record<string, string | undefined>, traceNet?: boolean }} [opts]
 * @returns {boolean}
 */
export function isTraceNetEnabled({ env = process.env, traceNet = undefined } = {}) {
  if (typeof traceNet === 'boolean') return traceNet;
  if (cliTraceNet) return true;
  return parseEnvBool(env && typeof env === 'object' ? env.HM_DEBUG_NET : undefined) === true;
}

function sanitizePurposeForTrace(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(CTRL_CHAR_RE_G, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function inferRequestPurpose(rawUrl) {
  try {
    const u = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
    const host = u.hostname.toLowerCase();
    if (host === 'registry.npmjs.org') return 'npm package metadata';
    if (host === 'pypi.org') return 'PyPI package metadata';
    if (host === 'api.github.com') return 'GitHub API metadata';
    if (host === 'github.com') return 'GitHub release lookup';
    if (host === 'raw.githubusercontent.com') return 'Discover registry';
  } catch { /* unparseable URL falls back to generic label */ }
  return 'outbound HTTP(S) request';
}

function redactUrlForTrace(rawUrl, { tracePath = false } = {}) {
  try {
    const u = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
    if (tracePath && PUBLIC_METADATA_TRACE_HOSTS.has(u.hostname.toLowerCase())) {
      return `${u.protocol}//${u.host}${u.pathname}`;
    }
    // For configured/custom endpoints (MCP servers, custom registries, remote debug servers)
    // and redirects, log origin only so private paths or capability tokens can never leak.
    return `${u.protocol}//${u.host}`;
  } catch {
    return '<invalid-url>';
  }
}

function redactProxyOriginForTrace(proxyUrl) {
  if (proxyUrl === null || proxyUrl === undefined) return '';
  const raw = proxyUrl instanceof URL ? proxyUrl.href : String(proxyUrl).trim();
  if (!raw || CTRL_CHAR_RE.test(raw)) return '<redacted-invalid-proxy-url>';
  try {
    const u = new URL(raw);
    if (!ALLOWED_PROXY_PROTOCOLS.has(u.protocol) || !u.host) {
      return '<redacted-invalid-proxy-url>';
    }
    return `${u.protocol}//${u.host}`;
  } catch {
    return '<redacted-invalid-proxy-url>';
  }
}

export function emitNetworkTrace({ method, url, purpose, proxy = null, hop = 0, blocked = false, tracePath = false }) {
  const safeMethod = String(method || 'GET').toUpperCase().replace(CTRL_CHAR_RE_G, '');
  const redactedUrl = redactUrlForTrace(url, { tracePath: Boolean(tracePath) && hop === 0 });
  const safePurpose = sanitizePurposeForTrace(purpose) || inferRequestPurpose(url);
  const statusPrefix = blocked ? 'BLOCKED (offline) ' : '';
  const hopPart = hop > 0 ? ` [redirect #${hop}]` : '';
  const proxyPart = proxy && proxy !== 'direct' ? ` via ${redactProxyOriginForTrace(proxy)}` : '';
  const line = `[hm:net] ${statusPrefix}${safeMethod} ${redactedUrl}${hopPart}${proxyPart} (${safePurpose})\n`;
  if (networkTraceWriter) {
    networkTraceWriter(line);
  } else {
    process.stderr.write(line);
  }
}

function redactUrlForDebug(rawUrl) {
  try {
    const u = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}

function scrubUrlsInErrorText(text) {
  return String(text || '').replace(/https?:\/\/[^\s'")>]+/gi, (match) => {
    // Strip trailing punctuation (preserving closing IPv6 bracket when part of host)
    const trimmed = match.replace(/[.,;]+$/, '');
    const suffix = match.slice(trimmed.length);
    try {
      const u = new URL(trimmed);
      const hasCreds = Boolean(u.username || u.password);
      const hasQuery = Boolean(u.search);
      if (!hasCreds && !hasQuery) return match;
      const credPrefix = hasCreds ? '***@' : '';
      const querySuffix = hasQuery ? '?<redacted>' : '';
      return `${u.protocol}//${credPrefix}${u.host}${u.pathname}${querySuffix}${suffix}`;
    } catch {
      return `<redacted-url>${suffix}`;
    }
  });
}

function stripBrackets(host) {
  if (typeof host !== 'string') return '';
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function canonicalizeHost(rawHost) {
  const clean = stripBrackets(String(rawHost || '').trim()).toLowerCase().replace(/\.+$/, '');
  if (!clean) return '';
  if (net.isIPv6(clean)) {
    try {
      return stripBrackets(new URL(`http://[${clean}]/`).hostname.toLowerCase());
    } catch {
      return clean;
    }
  }
  if (/[^\x00-\x7f]/.test(clean)) {
    try {
      return stripBrackets(new URL(`http://${clean}/`).hostname.toLowerCase()).replace(/\.+$/, '');
    } catch {
      return clean;
    }
  }
  return clean;
}

function safeDecodeURIComponent(str) {
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function makeAbortError(reason) {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason.trim() ? reason.trim() : 'The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function makeTooLargeError(maxBytes) {
  const err = new Error(`Response exceeded ${maxBytes} byte limit`);
  err.code = 'ERR_RESPONSE_TOO_LARGE';
  return err;
}

/**
 * Look up a single proxy/bypass env var matching curl & Node conventions:
 * lowercase (`https_proxy`) -> uppercase (`HTTPS_PROXY`) -> mixed-case fallback.
 * Preserves an explicitly set empty lowercase value (e.g. `no_proxy=''` overriding `NO_PROXY='*'`).
 */
function getSingleEnvVarCaseInsensitive(env, upperName) {
  if (!env || typeof env !== 'object') return '';
  const lowerName = upperName.toLowerCase();
  if (Object.hasOwn(env, lowerName) && typeof env[lowerName] === 'string') {
    return env[lowerName].trim();
  }
  if (Object.hasOwn(env, upperName) && typeof env[upperName] === 'string') {
    return env[upperName].trim();
  }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lowerName && typeof env[key] === 'string') {
      return env[key].trim();
    }
  }
  return '';
}

function getEnvCaseInsensitive(env, ...upperNames) {
  for (const name of upperNames) {
    const val = getSingleEnvVarCaseInsensitive(env, name);
    if (val) return val;
  }
  return '';
}

function parseValidatedProxyUrl(rawProxy) {
  if (!rawProxy || rawProxy.length > MAX_PROXY_URL_LENGTH || CTRL_CHAR_RE.test(rawProxy)) {
    return null;
  }
  try {
    const parsedProxy = new URL(rawProxy);
    if (!ALLOWED_PROXY_PROTOCOLS.has(parsedProxy.protocol)) return null;
    if (!parsedProxy.hostname) return null;
    return parsedProxy.href;
  } catch {
    return null;
  }
}

function hasAnyConfiguredProxyEnv(env) {
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) {
    if (getSingleEnvVarCaseInsensitive(env, name)) return true;
  }
  return false;
}

function tokenizeNodeOptions(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const tokens = [];
  let current = '';
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === '\\')) {
        current += raw[++i];
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function parseUseEnvProxyFromTokens(tokens) {
  let state = null;
  for (const rawTok of tokens) {
    if (typeof rawTok !== 'string' || !rawTok.startsWith('--')) continue;
    const eqIdx = rawTok.indexOf('=');
    const flagName = (eqIdx === -1 ? rawTok : rawTok.slice(0, eqIdx)).replaceAll('_', '-');
    if (flagName === '--use-env-proxy') state = true;
    else if (flagName === '--no-use-env-proxy') state = false;
  }
  return state;
}

function isNodeUseEnvProxyEnabled(env) {
  // Command-line Node flags (`process.execArgv`) take precedence over `NODE_OPTIONS` / `NODE_USE_ENV_PROXY`,
  // matching Node.js's own flag resolution order.
  if (Array.isArray(process.execArgv)) {
    const execState = parseUseEnvProxyFromTokens(process.execArgv);
    if (execState !== null) return execState;
  }
  if (env && typeof env === 'object') {
    const optTokens = tokenizeNodeOptions(env.NODE_OPTIONS);
    const optState = parseUseEnvProxyFromTokens(optTokens);
    if (optState !== null) return optState;
    if (env.NODE_USE_ENV_PROXY === '1') return true;
    if (env.NODE_USE_ENV_PROXY === '0') return false;
  }
  return false;
}

function resolveProxyConfig(targetUrl, env = process.env) {
  let parsedTarget;
  try {
    parsedTarget = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    return { mode: 'direct', proxyHref: null, error: null };
  }
  if (!ALLOWED_TARGET_PROTOCOLS.has(parsedTarget.protocol)) {
    return { mode: 'direct', proxyHref: null, error: null };
  }

  const noProxy = getSingleEnvVarCaseInsensitive(env, 'NO_PROXY');
  if (noProxy && shouldBypassProxy(parsedTarget, noProxy)) {
    return { mode: 'direct', proxyHref: null, error: null };
  }

  const rawProxy =
    parsedTarget.protocol === 'https:'
      ? isNodeUseEnvProxyEnabled(env)
        ? getEnvCaseInsensitive(env, 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY')
        : getEnvCaseInsensitive(env, 'HTTPS_PROXY', 'ALL_PROXY')
      : getEnvCaseInsensitive(env, 'HTTP_PROXY', 'ALL_PROXY');

  if (!rawProxy) {
    return { mode: 'direct', proxyHref: null, error: null };
  }

  const validHref = parseValidatedProxyUrl(rawProxy);
  if (!validHref) {
    return {
      mode: 'invalid',
      proxyHref: null,
      error: 'Invalid proxy URL configured (<redacted-invalid-proxy-url>): expected a valid http:// or https:// URL.',
    };
  }
  return { mode: 'proxy', proxyHref: validHref, error: null };
}

/**
 * Parse a CLI or env timeout duration into milliseconds.
 *
 * Accepted formats:
 * - Finite positive number (bare seconds, e.g. `5` -> `5000`, `2.5` -> `2500`)
 * - Duration string with `ms`, `s`, or `m` suffix (e.g. `'500ms'`, `'5s'`, `'1.5s'`, `'2m'`)
 * - Bare numeric string interpreted as seconds (e.g. `'5'` -> `5000`, `'2.5'` -> `2500`)
 *
 * Valid resolved range: 100ms to 300000ms (300s / 5m).
 */
export function parseTimeoutDurationMs(raw) {
  let ms;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return {
        ok: false,
        error: `Timeout must be a finite positive duration such as 10s, 5000ms, or 2m (valid range: ${MIN_TIMEOUT_MS}ms to ${MAX_TIMEOUT_MS}ms / 5m).`,
      };
    }
    if (raw <= 0) {
      return {
        ok: false,
        error: `Timeout must be greater than 0 (valid range: ${MIN_TIMEOUT_MS}ms to ${MAX_TIMEOUT_MS}ms / 5m).`,
      };
    }
    ms = Math.round(raw * 1000);
  } else if (typeof raw === 'string') {
    if (raw.length > 64 || CTRL_CHAR_RE.test(raw)) {
      return {
        ok: false,
        error: `Invalid timeout value: use a positive duration such as 10s, 5000ms, or 2m (valid range: ${MIN_TIMEOUT_MS}ms to ${MAX_TIMEOUT_MS}ms / 5m).`,
      };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return {
        ok: false,
        error: `Timeout cannot be empty (use a positive duration such as 10s, 5000ms, or 2m; valid range: ${MIN_TIMEOUT_MS}ms to ${MAX_TIMEOUT_MS}ms).`,
      };
    }
    const match = DURATION_RE.exec(trimmed);
    if (!match) {
      return {
        ok: false,
        error: `Invalid timeout "${trimmed}": expected positive seconds or a duration with "ms", "s", or "m" suffix such as 10s, 5000ms, or 2m (valid range: ${MIN_TIMEOUT_MS}ms to ${MAX_TIMEOUT_MS}ms).`,
      };
    }
    const sign = match[1];
    const numStr = match[2];
    const unit = (match[3] || 's').toLowerCase();
    if (sign === '-') {
      return {
        ok: false,
        error: `Invalid timeout "${trimmed}": must be greater than 0 (valid range: ${MIN_TIMEOUT_MS}ms to ${MAX_TIMEOUT_MS}ms / 5m).`,
      };
    }
    const num = Number(numStr);
    if (!Number.isFinite(num) || num <= 0) {
      return {
        ok: false,
        error: `Invalid timeout "${trimmed}": must be greater than 0 (valid range: ${MIN_TIMEOUT_MS}ms to ${MAX_TIMEOUT_MS}ms / 5m).`,
      };
    }
    ms = unit === 'ms' ? Math.round(num) : unit === 'm' ? Math.round(num * 60_000) : Math.round(num * 1000);
  } else {
    return {
      ok: false,
      error: `Invalid timeout: expected a positive duration such as 10s, 5000ms, or 2m (valid range: ${MIN_TIMEOUT_MS}ms to ${MAX_TIMEOUT_MS}ms / 5m).`,
    };
  }

  if (!Number.isFinite(ms) || ms < MIN_TIMEOUT_MS || ms > MAX_TIMEOUT_MS) {
    return {
      ok: false,
      error: `Timeout ${ms}ms is out of range (valid range: ${MIN_TIMEOUT_MS}ms to ${MAX_TIMEOUT_MS}ms / 5m).`,
    };
  }
  return { ok: true, ms };
}

/**
 * Configure (or reset with `null`/`undefined`) the process-wide CLI `--timeout` override in milliseconds.
 */
export function setDefaultCliTimeoutMs(ms) {
  if (ms === null || ms === undefined) {
    defaultCliTimeoutMs = null;
    return null;
  }
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    throw new RangeError(`CLI timeout must be a finite number in milliseconds (${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}).`);
  }
  const rounded = Math.round(ms);
  if (rounded < MIN_TIMEOUT_MS || rounded > MAX_TIMEOUT_MS) {
    throw new RangeError(`CLI timeout ${rounded}ms is out of range (${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}ms).`);
  }
  defaultCliTimeoutMs = rounded;
  return defaultCliTimeoutMs;
}

export const setDefaultNetworkTimeoutMs = setDefaultCliTimeoutMs;

/**
 * Return the configured process-wide CLI `--timeout` override in milliseconds, or `null` when unset.
 */
export function getDefaultCliTimeoutMs() {
  return defaultCliTimeoutMs;
}

/**
 * Configure (or reset with `null`/`undefined`) the persistent config-level `networkTimeout`
 * fallback in milliseconds. Strictly below explicit call timeouts, CLI `--timeout`, and `HM_TIMEOUT`.
 */
export function setConfigNetworkTimeoutMs(ms) {
  if (ms === null || ms === undefined) {
    defaultConfigTimeoutMs = null;
    return null;
  }
  if (typeof ms !== 'number' || !Number.isFinite(ms)) {
    throw new RangeError(`Config network timeout must be a finite number in milliseconds (${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}).`);
  }
  const rounded = Math.round(ms);
  if (rounded < MIN_TIMEOUT_MS || rounded > MAX_TIMEOUT_MS) {
    throw new RangeError(`Config network timeout ${rounded}ms is out of range (${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}ms).`);
  }
  defaultConfigTimeoutMs = rounded;
  return defaultConfigTimeoutMs;
}

/**
 * Return the configured config-level `networkTimeout` in milliseconds, or `null` when unset.
 */
export function getConfigNetworkTimeoutMs() {
  return defaultConfigTimeoutMs;
}

/**
 * Inspect whether CLI `--timeout` or `HM_TIMEOUT` overrides `config.networkTimeout` for this session.
 *
 * @param {{ env?: Record<string, string | undefined> }} [opts]
 * @returns {{ locked: boolean, ms: number | null, source: '--timeout' | 'HM_TIMEOUT' | null }}
 */
export function getNetworkTimeoutOverrideReason({ env = process.env } = {}) {
  if (defaultCliTimeoutMs !== null) {
    return { locked: true, ms: defaultCliTimeoutMs, source: '--timeout' };
  }
  const envRes = validateEnvTimeout(env);
  if (envRes.ok && envRes.configured && envRes.ms !== null) {
    return { locked: true, ms: envRes.ms, source: 'HM_TIMEOUT' };
  }
  return { locked: false, ms: null, source: null };
}

/**
 * Validate `HM_TIMEOUT` from `env` so CLI startup can reject invalid values with exit code 2.
 */
export function validateEnvTimeout(env = process.env) {
  const raw = env && typeof env === 'object' ? env.HM_TIMEOUT : undefined;
  if (raw === undefined || raw === null) {
    return { ok: true, configured: false, ms: null };
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    return { ok: true, configured: false, ms: null };
  }
  const parsed = parseTimeoutDurationMs(raw);
  if (!parsed.ok) {
    return {
      ok: false,
      configured: true,
      ms: null,
      error: `Invalid HM_TIMEOUT: ${parsed.error}`,
    };
  }
  return { ok: true, configured: true, ms: parsed.ms };
}

/**
 * Resolve the effective network timeout in milliseconds using strict precedence:
 * Explicit call override (`timeoutMs`) > CLI `--timeout` (`getDefaultCliTimeoutMs()`) > Env (`HM_TIMEOUT`) > Config (`configTimeoutMs` / `getConfigNetworkTimeoutMs()`) > Default (`defaultMs`).
 *
 * For `timeoutMs`, numeric values and bare numeric strings (e.g. `250`, `'250'`) are interpreted as milliseconds
 * (preserving backwards compatibility with `Number(opts.timeoutMs)`), while unit-suffixed strings (`'5s'`, `'500ms'`, `'2m'`)
 * are parsed via `parseTimeoutDurationMs`.
 */
export function resolveNetworkTimeoutMs({
  timeoutMs = undefined,
  defaultMs = DEFAULT_NETWORK_TIMEOUT_MS,
  configTimeoutMs = undefined,
  env = process.env,
} = {}) {
  if (timeoutMs !== undefined && timeoutMs !== null) {
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.round(timeoutMs)));
    }
    if (typeof timeoutMs === 'string' && timeoutMs.trim()) {
      const trimmed = timeoutMs.trim();
      if (BARE_POS_NUM_RE.test(trimmed)) {
        const numericMs = Number(trimmed);
        if (Number.isFinite(numericMs) && numericMs > 0) {
          return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.round(numericMs)));
        }
      } else {
        const parsed = parseTimeoutDurationMs(trimmed);
        if (parsed.ok) return parsed.ms;
      }
    }
  }

  if (defaultCliTimeoutMs !== null) {
    return defaultCliTimeoutMs;
  }

  const envRes = validateEnvTimeout(env);
  if (envRes.ok && envRes.configured && envRes.ms !== null) {
    return envRes.ms;
  }

  const effectiveConfigMs =
    configTimeoutMs !== undefined
      ? configTimeoutMs
      : defaultConfigTimeoutMs;
  if (
    typeof effectiveConfigMs === 'number' &&
    Number.isFinite(effectiveConfigMs) &&
    effectiveConfigMs >= MIN_TIMEOUT_MS &&
    effectiveConfigMs <= MAX_TIMEOUT_MS
  ) {
    return Math.round(effectiveConfigMs);
  }

  if (typeof defaultMs === 'number' && Number.isFinite(defaultMs) && defaultMs > 0) {
    return Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.round(defaultMs)));
  }
  return DEFAULT_NETWORK_TIMEOUT_MS;
}

function parseCanonicalPort(rawPort) {
  if (!rawPort || !/^\d{1,5}$/.test(rawPort)) return null;
  const num = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return String(num);
}

function parseNoProxyEntry(rawEntry) {
  const entry = rawEntry.trim();
  if (!entry) return null;
  if (entry === '*') return { wildcard: true, host: '*', port: null, isIp: false, subdomainOnly: false };

  let hostPart = entry;
  let portPart = null;

  if (entry.startsWith('[')) {
    const closeIdx = entry.indexOf(']');
    if (closeIdx <= 1) return null;
    hostPart = entry.slice(1, closeIdx);
    const tail = entry.slice(closeIdx + 1);
    if (tail) {
      if (!tail.startsWith(':')) return null;
      const canonical = parseCanonicalPort(tail.slice(1));
      if (!canonical) return null;
      portPart = canonical;
    }
  } else {
    const firstColon = entry.indexOf(':');
    const lastColon = entry.lastIndexOf(':');
    if (firstColon !== -1 && firstColon === lastColon) {
      hostPart = entry.slice(0, firstColon);
      const canonical = parseCanonicalPort(entry.slice(firstColon + 1));
      if (!canonical) return null;
      portPart = canonical;
    }
  }

  let normalizedHost = hostPart.trim().toLowerCase();
  if (normalizedHost === '*') {
    return { wildcard: true, host: '*', port: portPart, isIp: false, subdomainOnly: false };
  }
  let subdomainOnly = false;
  if (normalizedHost.startsWith('*.')) {
    subdomainOnly = true;
    normalizedHost = normalizedHost.slice(2);
  } else if (normalizedHost.startsWith('.')) {
    normalizedHost = normalizedHost.replace(/^\.+/, '');
  }
  normalizedHost = canonicalizeHost(normalizedHost);
  if (!normalizedHost) return null;

  return {
    wildcard: false,
    host: normalizedHost,
    port: portPart,
    isIp: net.isIP(normalizedHost) !== 0,
    subdomainOnly,
  };
}

/**
 * Determine whether `targetUrl` matches a `NO_PROXY` / `no_proxy` bypass rule list.
 * Supports `*`, exact case-insensitive hostnames, canonical IPv6 bracket-safe hosts,
 * `.example.com` / `example.com` domain suffix matching, `*.example.com` subdomain-only
 * matching (excluding apex `example.com`), optional `:port` rules, and IPv4/localhost entries.
 */
export function shouldBypassProxy(targetUrl, noProxyRaw) {
  if (typeof noProxyRaw !== 'string' || !noProxyRaw.trim()) return false;

  let parsed;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl));
  } catch {
    return false;
  }

  const targetHost = canonicalizeHost(parsed.hostname);
  if (!targetHost) return false;
  const targetPort =
    parsed.port || (parsed.protocol === 'https:' ? '443' : parsed.protocol === 'http:' ? '80' : '');

  for (const rawEntry of noProxyRaw.split(/[\s,]+/)) {
    const rule = parseNoProxyEntry(rawEntry);
    if (!rule) continue;
    if (rule.port !== null && rule.port !== targetPort) continue;
    if (rule.wildcard) return true;

    if (rule.isIp) {
      if (!rule.subdomainOnly && targetHost === rule.host) return true;
      continue;
    }

    if (rule.subdomainOnly) {
      if (targetHost.endsWith(`.${rule.host}`)) return true;
      continue;
    }

    if (targetHost === rule.host || targetHost.endsWith(`.${rule.host}`)) {
      return true;
    }
  }

  return false;
}

/**
 * Resolve the effective proxy URL for `targetUrl` using standard environment variables:
 * - Checks `no_proxy` / `NO_PROXY` first (lowercase preferred, matching curl & Node)
 * - For `https:`: `https_proxy` / `HTTPS_PROXY` -> `all_proxy` / `ALL_PROXY`
 * - For `http:`: `http_proxy` / `HTTP_PROXY` -> `all_proxy` / `ALL_PROXY`
 * Validates that the proxy URL uses `http:` or `https:` with no control characters.
 * Returns the canonical proxy URL string, or `null` for direct connections / invalid proxy URLs.
 *
 * @feature network
 * @boundary Reads HTTP(S)_PROXY/ALL_PROXY/NO_PROXY environment variables and validates http(s) proxy URLs without leaking credentials.
 */
export function resolveProxyUrl(targetUrl, env = process.env) {
  const cfg = resolveProxyConfig(targetUrl, env);
  return cfg.mode === 'proxy' ? cfg.proxyHref : null;
}

/**
 * Redact any embedded username/password credentials from a proxy URL so credentials
 * never appear in error messages, exceptions, or diagnostic logs. Fails closed on
 * unparseable strings.
 *
 * @feature secret-redaction
 * @feature network
 * @boundary Strips embedded username/password credentials from proxy URLs fail-closed before logging or error reporting.
 */
export function redactProxyUrl(proxyUrl) {
  if (proxyUrl === null || proxyUrl === undefined) return '';
  const raw = proxyUrl instanceof URL ? proxyUrl.href : String(proxyUrl).trim();
  if (!raw || CTRL_CHAR_RE.test(raw)) return '<redacted-invalid-proxy-url>';
  try {
    const u = new URL(raw);
    if (!ALLOWED_PROXY_PROTOCOLS.has(u.protocol) || !u.host) {
      return '<redacted-invalid-proxy-url>';
    }
    const pathSuffix = u.pathname && u.pathname !== '/' ? u.pathname : '';
    if (u.username || u.password) {
      return `${u.protocol}//***@${u.host}${pathSuffix}`;
    }
    return `${u.protocol}//${u.host}${pathSuffix}`;
  } catch {
    return '<redacted-invalid-proxy-url>';
  }
}

function sanitizeNetworkError(err, proxyHref = null, targetHref = null) {
  let msg = err instanceof Error ? err.message : String(err || 'Network request failed');
  msg = msg.replace(CTRL_CHAR_RE_G, ' ').trim() || 'Network request failed';

  if (targetHref && typeof targetHref === 'string') {
    const redactedTarget = redactUrlForDebug(targetHref);
    msg = msg.replaceAll(targetHref, redactedTarget);
    try {
      const parsedTarget = new URL(targetHref);
      msg = msg.replaceAll(parsedTarget.href, redactedTarget);
    } catch { /* targetHref was not a full URL; raw replacement above suffices */ }
  }

  if (proxyHref) {
    const redacted = redactProxyUrl(proxyHref);
    msg = msg.replaceAll(proxyHref, redacted);
    try {
      const parsed = new URL(proxyHref);
      msg = msg.replaceAll(parsed.href, redacted);
      if (parsed.username || parsed.password) {
        const rawUser = parsed.username;
        const rawPass = parsed.password;
        const decUser = safeDecodeURIComponent(rawUser);
        const decPass = safeDecodeURIComponent(rawPass);
        const basicToken = Buffer.from(`${decUser}:${decPass}`).toString('base64');
        if (basicToken) msg = msg.replaceAll(basicToken, '***');
        for (const secret of [rawPass, decPass, rawUser, decUser]) {
          if (secret && secret.length >= 3) {
            msg = msg.replaceAll(secret, '***');
          }
        }
      }
    } catch {
      // Fallback regex below handles malformed proxy URLs
    }
  }

  msg = scrubUrlsInErrorText(msg)
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{4,}/gi, 'Basic ***')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1***@');

  const out = err instanceof TypeError ? new TypeError(msg) : new Error(msg);
  if (err && typeof err === 'object') {
    if (typeof err.name === 'string' && err.name) out.name = err.name;
    if (typeof err.code === 'string' && err.code) out.code = err.code;
  }
  return out;
}

/**
 * Create an AbortController linked to both an optional external `AbortSignal` and a timeout timer.
 * Compatible with Node 20.0+ (does not use `AbortSignal.any`). Always call `cleanup()` in `finally`.
 */
export function createLinkedTimeoutController(timeoutMs, externalSignal = null) {
  const ctrl = new AbortController();
  let timedOut = false;
  let onExternalAbort = null;

  if (externalSignal) {
    if (externalSignal.aborted) {
      ctrl.abort(externalSignal.reason);
    } else {
      onExternalAbort = () => ctrl.abort(externalSignal.reason);
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const effectiveMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(MAX_TIMEOUT_MS, Math.max(1, Math.round(timeoutMs)))
      : DEFAULT_NETWORK_TIMEOUT_MS;

  const timer = ctrl.signal.aborted
    ? null
    : setTimeout(() => {
        timedOut = true;
        const err = new Error(`Request timed out after ${effectiveMs}ms`);
        err.name = 'TimeoutError';
        err.code = 'ETIMEDOUT';
        ctrl.abort(err);
      }, effectiveMs);

  const cleanup = () => {
    if (timer !== null) clearTimeout(timer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
      onExternalAbort = null;
    }
  };

  return {
    ctrl,
    signal: ctrl.signal,
    isTimedOut: () => timedOut,
    cleanup,
  };
}

function applyResponseMeta(res, { url = null, redirected = null } = {}) {
  if (!res || typeof res !== 'object') return res;
  const defs = {};
  if (typeof url === 'string' && url) {
    defs.url = { value: url, enumerable: true, configurable: true };
  }
  if (typeof redirected === 'boolean') {
    defs.redirected = { value: redirected, enumerable: true, configurable: true };
  }
  if (Object.keys(defs).length > 0) {
    try {
      Object.defineProperties(res, defs);
    } catch { /* non-configurable Response property; keep native value */ }
  }
  return res;
}

/**
 * Tie the linked timeout timer and external AbortSignal listener lifecycle directly to the
 * underlying response `ReadableStream` so EVERY body consumer (`text()`, `json()`, `arrayBuffer()`,
 * `blob()`, `formData()`, `body.getReader()`, `for await`) shares a single stream lifecycle and
 * cleans up deterministically on stream close, error, cancel, or abort.
 */
function attachResponseBodyCleanup(res, cleanup, linkedSignal, meta = {}) {
  const hasRealBody = Boolean(
    res &&
      typeof res === 'object' &&
      res.body &&
      typeof res.body.getReader === 'function' &&
      !NULL_BODY_STATUSES.has(res.status)
  );
  if (!hasRealBody) {
    cleanup();
    return applyResponseMeta(res, meta);
  }

  let cleaned = false;
  let streamController = null;
  let reader = null;
  const sourceBody = res.body;
  const cleanupOnce = () => {
    if (cleaned) return;
    cleaned = true;
    linkedSignal?.removeEventListener('abort', onAbort);
    cleanup();
  };

  const onAbort = () => {
    const abortErr = makeAbortError(linkedSignal?.reason);
    cleanupOnce();
    try {
      streamController?.error(abortErr);
    } catch { /* stream already closed or errored */ }
    if (reader) {
      Promise.resolve(reader.cancel(abortErr)).catch(() => {});
    } else {
      Promise.resolve(sourceBody.cancel?.(abortErr)).catch(() => {});
    }
  };

  const targetHref = typeof meta.targetHref === 'string' ? meta.targetHref : meta.url || null;

  const raceWithSignal = (promise) => {
    if (!linkedSignal) return promise;
    if (linkedSignal.aborted) {
      Promise.resolve(promise).catch(() => {});
      return Promise.resolve();
    }
    return new Promise(/** @param {(value?: any) => void} resolve */ (resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        linkedSignal.removeEventListener('abort', done);
        resolve();
      };
      linkedSignal.addEventListener('abort', done, { once: true });
      Promise.resolve(promise).then(done, done);
    });
  };

  const managedStream = new ReadableStream(
    {
      start(controller) {
        streamController = controller;
        reader = sourceBody.getReader();
        if (linkedSignal) {
          if (linkedSignal.aborted) {
            onAbort();
          } else {
            linkedSignal.addEventListener('abort', onAbort, { once: true });
          }
        }
      },
      async pull(controller) {
        if (linkedSignal?.aborted) {
          onAbort();
          return;
        }
        try {
          const { done, value } = await reader.read();
          if (done) {
            cleanupOnce();
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (err) {
          cleanupOnce();
          controller.error(sanitizeNetworkError(err, null, targetHref));
        }
      },
      async cancel(reason) {
        try {
          const cancelPromise = reader ? reader.cancel(reason) : sourceBody.cancel?.(reason);
          await raceWithSignal(cancelPromise);
        } finally {
          cleanupOnce();
        }
      },
    },
    { highWaterMark: 0 }
  );

  const finalUrl = meta.url ?? (typeof res.url === 'string' && res.url ? res.url : null);
  const finalRedirected =
    typeof meta.redirected === 'boolean'
      ? meta.redirected
      : typeof res.redirected === 'boolean'
        ? res.redirected
        : null;

  if (typeof globalThis.Response === 'function' && res instanceof globalThis.Response) {
    const wrapped = new Response(managedStream, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
    return applyResponseMeta(wrapped, { url: finalUrl, redirected: finalRedirected });
  }

  // Non-native response-like object with a Web ReadableStream: back all body methods with
  // a Response constructed over `managedStream` so consumers never hit the locked original body.
  const bodyHelper =
    typeof globalThis.Response === 'function'
      ? new Response(managedStream, { status: 200, headers: res.headers })
      : null;
  const BODY_METHODS = new Set(['text', 'json', 'arrayBuffer', 'blob', 'bytes', 'formData']);

  return applyResponseMeta(
    new Proxy(res, {
      get(target, prop) {
        if (prop === 'body') return bodyHelper ? bodyHelper.body : managedStream;
        if (bodyHelper && typeof prop === 'string' && BODY_METHODS.has(prop) && typeof bodyHelper[prop] === 'function') {
          return (...args) => bodyHelper[prop](...args);
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    }),
    { url: finalUrl, redirected: finalRedirected }
  );
}

function normalizeRequestHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;

  const addPair = (key, val) => {
    if (val === undefined || val === null) return;
    const k = String(key).trim().toLowerCase();
    const v = String(val);
    if (!k || CTRL_CHAR_RE.test(k) || CTRL_CHAR_RE.test(v)) return;
    out[k] = v;
  };

  try {
    const normalized = new Headers(rawHeaders);
    normalized.forEach((val, key) => addPair(key, val));
    return out;
  } catch {
    if (typeof rawHeaders === 'object') {
      for (const [key, val] of Object.entries(rawHeaders)) {
        addPair(key, val);
      }
    }
    return out;
  }
}

function stripProxyAuthFromInit(init) {
  if (!init || !init.headers) return init;
  const raw = init.headers;
  const isIterable =
    raw &&
    typeof raw === 'object' &&
    (Array.isArray(raw) || raw instanceof Headers || typeof raw[Symbol.iterator] === 'function');
  if (!isIterable && raw && typeof raw === 'object') {
    let hasProxyAuth = false;
    for (const key of Object.keys(raw)) {
      if (key.trim().toLowerCase() === 'proxy-authorization') {
        hasProxyAuth = true;
        break;
      }
    }
    if (!hasProxyAuth) return init;
    const nextObj = {};
    for (const [key, val] of Object.entries(raw)) {
      if (key.trim().toLowerCase() === 'proxy-authorization') continue;
      nextObj[key] = val;
    }
    return { ...init, headers: nextObj };
  }
  try {
    const nextHeaders = new Headers(raw);
    nextHeaders.delete('proxy-authorization');
    return { ...init, headers: nextHeaders };
  } catch {
    return init;
  }
}

function buildBasicProxyAuthHeader(proxyUrlObj) {
  if (!proxyUrlObj.username && !proxyUrlObj.password) return null;
  const user = safeDecodeURIComponent(proxyUrlObj.username || '');
  const pass = safeDecodeURIComponent(proxyUrlObj.password || '');
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

function prepareProxiedBody(body, headers) {
  if (body === null || body === undefined) {
    return null;
  }
  if (typeof body === 'string') {
    return Buffer.from(body, 'utf8');
  }
  if (Buffer.isBuffer(body)) {
    return body;
  }
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  if (body instanceof URLSearchParams) {
    if (!Object.hasOwn(headers, 'content-type')) {
      headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
    }
    return Buffer.from(body.toString(), 'utf8');
  }
  throw new TypeError(
    'Unsupported request body type for proxied fetch (supported: string, Buffer, ArrayBuffer, ArrayBufferView, URLSearchParams)'
  );
}

function parseContentEncodings(contentEncodingHeader) {
  if (!contentEncodingHeader) return { encodings: [], supported: false, tooDeep: false };
  const rawStr = Array.isArray(contentEncodingHeader)
    ? contentEncodingHeader.join(',')
    : String(contentEncodingHeader);
  const encodings = rawStr
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e && e !== 'identity');
  if (encodings.length === 0) return { encodings: [], supported: false, tooDeep: false };
  if (encodings.length > MAX_ENCODING_LAYERS) return { encodings, supported: false, tooDeep: true };
  return {
    encodings,
    supported: encodings.every((e) => SUPPORTED_CONTENT_ENCODINGS.has(e)),
    tooDeep: false,
  };
}

function decompressSingleLayer(inputBuf, encoding, maxBytes, useRawDeflate = false, cancelCtx = null) {
  return new Promise((resolve, reject) => {
    if (cancelCtx?.isCancelled?.()) {
      reject(cancelCtx.getError?.() || makeAbortError());
      return;
    }

    let stream;
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      stream = zlib.createGunzip();
    } else if (encoding === 'deflate') {
      stream = useRawDeflate ? zlib.createInflateRaw() : zlib.createInflate();
    } else if (encoding === 'br') {
      stream = zlib.createBrotliDecompress();
    } else {
      resolve(inputBuf);
      return;
    }

    const chunks = [];
    let total = 0;
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      cancelCtx?.setActiveStream?.(null);
      fn(val);
    };

    cancelCtx?.setActiveStream?.(stream);

    stream.on('data', (chunk) => {
      if (cancelCtx?.isCancelled?.()) {
        finish(reject, cancelCtx.getError?.() || makeAbortError());
        stream.destroy();
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        finish(reject, makeTooLargeError(maxBytes));
        stream.destroy();
        return;
      }
      chunks.push(buf);
    });
    stream.once('end', () => finish(resolve, Buffer.concat(chunks, total)));
    stream.on('error', (err) => finish(reject, err));
    stream.once('close', () => {
      if (!settled) {
        finish(reject, cancelCtx?.isCancelled?.() ? (cancelCtx.getError?.() || makeAbortError()) : new Error('Decompression stream closed prematurely'));
      }
    });

    stream.end(inputBuf);
  });
}

async function decodeEncodings(rawBuf, encodings, maxBytes, cancelCtx = null) {
  if (encodings.length === 0 || rawBuf.length === 0) return rawBuf;
  let curBuf = rawBuf;
  for (let i = encodings.length - 1; i >= 0; i--) {
    if (cancelCtx?.isCancelled?.()) {
      throw cancelCtx.getError?.() || makeAbortError();
    }
    const enc = encodings[i];
    if (enc === 'deflate') {
      try {
        curBuf = await decompressSingleLayer(curBuf, enc, maxBytes, false, cancelCtx);
      } catch (err) {
        if (err?.code === 'ERR_RESPONSE_TOO_LARGE' || cancelCtx?.isCancelled?.()) throw err;
        curBuf = await decompressSingleLayer(curBuf, enc, maxBytes, true, cancelCtx);
      }
    } else {
      curBuf = await decompressSingleLayer(curBuf, enc, maxBytes, false, cancelCtx);
    }
  }
  return curBuf;
}

function buildHeadersFromNode(rawHeaders, stripEncodingHeaders = false) {
  const headers = new Headers();
  if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v === undefined) continue;
      const lowerKey = k.toLowerCase();
      if (stripEncodingHeaders && (lowerKey === 'content-encoding' || lowerKey === 'content-length')) {
        continue;
      }
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, String(item));
      } else {
        headers.set(k, String(v));
      }
    }
  }
  return headers;
}

/**
 * Construct a header-time cancellable `Response` backed by a Node `IncomingMessage`.
 *
 * - Immediately discards intermediate redirects when `redirectMode === 'follow'` (with Location)
 *   or `redirectMode === 'error'`, and null-body (`HEAD`/`204`/`205`/`304`) responses.
 * - For all other statuses (including `200`, `302` under `redirect: 'manual'`, `401`, `500`),
 *   pauses `nodeRes` and resolves immediately with a cancellable `ReadableStream`:
 *   - Calling `res.body.cancel()` destroys the socket right away without buffering or enforcing `maxBytes`.
 *   - Reading the body streams chunks (or decodes gzip/deflate/br on demand) while enforcing `maxBytes`
 *     on both raw and decompressed bytes and honoring `signal` abort/timeout until stream settlement.
 */
function buildStreamingNodeResponse(
  nodeRes,
  { method, url, redirected, redirectMode, maxBytes, signal, proxyHref = null, onFinish = null }
) {
  const status = typeof nodeRes.statusCode === 'number' ? nodeRes.statusCode : 0;
  const statusText = typeof nodeRes.statusMessage === 'string' ? nodeRes.statusMessage : '';

  const isDiscardableRedirect =
    REDIRECT_STATUSES.has(status) &&
    ((redirectMode === 'follow' && Boolean(nodeRes.headers?.location)) || redirectMode === 'error');
  const isNullBody = method === 'HEAD' || NULL_BODY_STATUSES.has(status);

  if (isDiscardableRedirect || isNullBody) {
    const headers = buildHeadersFromNode(nodeRes.headers, false);
    try {
      nodeRes.destroy();
    } catch { /* best-effort response teardown */ }
    onFinish?.();
    const response =
      typeof globalThis.Response === 'function' && status >= 200 && status <= 599
        ? new Response(null, { status, statusText, headers })
        : {
            ok: status >= 200 && status < 300,
            status,
            statusText,
            headers,
            body: null,
            async arrayBuffer() {
              return new ArrayBuffer(0);
            },
            async text() {
              return '';
            },
            async json() {
              return JSON.parse('');
            },
          };
    return { response: applyResponseMeta(response, { url, redirected: Boolean(redirected) }), streaming: false };
  }

  const encInfo = parseContentEncodings(nodeRes.headers?.['content-encoding']);
  const headers = buildHeadersFromNode(nodeRes.headers, encInfo.supported);

  // Pause IncomingMessage at header time so no body bytes are buffered if caller cancels immediately
  nodeRes.pause();

  let done = false;
  let started = false;
  let endedBeforePull = Boolean(nodeRes.readableEnded);
  let errorBeforePull = null;
  let streamController = null;
  let totalRawBytes = 0;
  let activeDecoder = null;
  let cancelErr = null;
  // Coalesce compressed chunks into a single bounded slab (<= maxBytes) to avoid per-chunk Buffer overhead
  let encodedSlab = null;

  const appendEncodedChunk = (buf) => {
    const needed = totalRawBytes + buf.byteLength;
    if (!encodedSlab) {
      const initialCap = Math.min(maxBytes, Math.max(4096, needed));
      encodedSlab = Buffer.allocUnsafe(initialCap);
    } else if (needed > encodedSlab.length) {
      let nextCap = encodedSlab.length;
      while (nextCap < needed) {
        nextCap = Math.min(maxBytes, nextCap * 2);
      }
      const resized = Buffer.allocUnsafe(nextCap);
      encodedSlab.copy(resized, 0, 0, totalRawBytes);
      encodedSlab = resized;
    }
    buf.copy(encodedSlab, totalRawBytes);
  };

  const teardown = (destroyRes = true) => {
    if (done) return;
    done = true;
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    if (activeDecoder) {
      const dec = activeDecoder;
      activeDecoder = null;
      try {
        dec.destroy();
      } catch { /* best-effort decoder teardown */ }
    }
    if (destroyRes) {
      try {
        nodeRes.destroy();
      } catch { /* best-effort response teardown */ }
    }
    onFinish?.();
  };

  const failStream = (err) => {
    const cleanErr = sanitizeNetworkError(err, proxyHref);
    cancelErr = cleanErr;
    if (done) return;
    if (streamController && started) {
      teardown(true);
      try {
        streamController.error(cleanErr);
      } catch { /* stream already closed or errored */ }
    } else {
      errorBeforePull = cleanErr;
      teardown(true);
    }
  };

  const onAbort = () => {
    failStream(makeAbortError(signal?.reason));
  };

  if (signal) {
    if (signal.aborted) {
      errorBeforePull = sanitizeNetworkError(makeAbortError(signal.reason), proxyHref);
      cancelErr = errorBeforePull;
      teardown(true);
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  nodeRes.on('error', (err) => failStream(err));
  nodeRes.once('aborted', () => failStream(new Error('Response stream aborted')));
  nodeRes.once('close', () => { if (!done && !nodeRes.complete) failStream(new Error('Response connection closed prematurely')); });
  nodeRes.once('end', () => {
    if (done) return;
    if (!started) {
      endedBeforePull = true;
      return;
    }
    if (encInfo.supported) {
      const rawBuf = encodedSlab ? encodedSlab.subarray(0, totalRawBytes) : Buffer.alloc(0);
      const cancelCtx = {
        isCancelled: () => done || Boolean(signal?.aborted),
        getError: () => cancelErr || makeAbortError(signal?.reason),
        setActiveStream: (s) => {
          activeDecoder = s;
        },
      };
      decodeEncodings(rawBuf, encInfo.encodings, maxBytes, cancelCtx)
        .then((decodedBuf) => {
          if (done) return;
          teardown(false);
          if (decodedBuf.length > 0) {
            streamController.enqueue(new Uint8Array(decodedBuf.buffer, decodedBuf.byteOffset, decodedBuf.byteLength));
          }
          streamController.close();
        })
        .catch((err) => failStream(err));
    } else {
      teardown(false);
      try {
        streamController.close();
      } catch { /* stream already closed or errored */ }
    }
  });

  const bodyStream = new ReadableStream(
    {
      start(controller) {
        streamController = controller;
      },
      pull(controller) {
        if (errorBeforePull) {
          const err = errorBeforePull;
          errorBeforePull = null;
          controller.error(err);
          return;
        }
        if (done) {
          try {
            controller.close();
          } catch { /* stream already closed or errored */ }
          return;
        }

        if (!started) {
          started = true;
          if (encInfo.tooDeep) {
            failStream(new Error(`Unsupported stacked Content-Encoding depth (${encInfo.encodings.length})`));
            return;
          }
          const declaredLen = Number(nodeRes.headers?.['content-length']);
          if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
            failStream(makeTooLargeError(maxBytes));
            return;
          }
          if (endedBeforePull) {
            teardown(false);
            controller.close();
            return;
          }

          nodeRes.on('data', (chunk) => {
            if (done) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (totalRawBytes + buf.byteLength > maxBytes) {
              totalRawBytes += buf.byteLength;
              failStream(makeTooLargeError(maxBytes));
              return;
            }
            if (encInfo.supported) {
              appendEncodedChunk(buf);
              totalRawBytes += buf.byteLength;
            } else {
              totalRawBytes += buf.byteLength;
              controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
              if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                nodeRes.pause();
              }
            }
          });
        }

        if (!done && !endedBeforePull) {
          nodeRes.resume();
        }
      },
      cancel() {
        teardown(true);
      },
    },
    { highWaterMark: 0 }
  );

  const response =
    typeof globalThis.Response === 'function' && status >= 200 && status <= 599
      ? new Response(bodyStream, { status, statusText, headers })
      : {
          ok: status >= 200 && status < 300,
          status,
          statusText,
          headers,
          body: bodyStream,
          async arrayBuffer() {
            return new Response(bodyStream).arrayBuffer();
          },
          async text() {
            return new Response(bodyStream).text();
          },
          async json() {
            return new Response(bodyStream).json();
          },
        };

  return { response: applyResponseMeta(response, { url, redirected: Boolean(redirected) }), streaming: true };
}

function sendDirectViaNodeHttp({
  targetUrl,
  method,
  headers,
  body,
  signal,
  maxBytes,
  redirected,
  redirectMode,
  tlsCa,
  onStreamDone,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      onStreamDone?.();
      reject(makeAbortError(signal.reason));
      return;
    }

    const reqHeaders = { ...headers };
    delete reqHeaders['proxy-authorization'];
    let bodyBuf;
    try {
      bodyBuf = prepareProxiedBody(body, reqHeaders);
    } catch (err) {
      onStreamDone?.();
      reject(err);
      return;
    }

    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const targetHost = stripBrackets(targetUrl.hostname);
    const targetPort = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;
    const isIpTarget = net.isIP(targetHost) !== 0;

    reqHeaders.host = targetUrl.host;
    reqHeaders.connection = 'close';
    if (!Object.hasOwn(reqHeaders, 'accept-encoding') && !Object.hasOwn(reqHeaders, 'range')) {
      reqHeaders['accept-encoding'] = 'gzip, deflate, br';
    }

    const reqOpts = {
      host: targetHost,
      port: targetPort,
      method,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      headers: reqHeaders,
      agent: false,
      ...(isHttps
        ? {
            servername: isIpTarget ? '' : targetHost,
            rejectUnauthorized: true,
            ...(tlsCa ? { ca: tlsCa } : {}),
          }
        : {}),
    };

    let settled = false;
    let req = null;
    const finishHeaders = (fn, val, releaseStreamCleanup = true) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (releaseStreamCleanup) onStreamDone?.();
      fn(val);
    };

    const onAbort = () => {
      const err = makeAbortError(signal?.reason);
      finishHeaders(reject, sanitizeNetworkError(err, null), true);
      req?.destroy(err);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      req = transport.request(reqOpts, (res) => {
        const built = buildStreamingNodeResponse(res, {
          method,
          url: targetUrl.href,
          redirected,
          redirectMode,
          maxBytes,
          signal,
          proxyHref: null,
          onFinish: onStreamDone,
        });
        finishHeaders(resolve, built, false);
      });
    } catch (err) {
      finishHeaders(reject, sanitizeNetworkError(err, null), true);
      return;
    }

    req.on('error', (err) => {
      finishHeaders(reject, sanitizeNetworkError(err, null), true);
    });

    if (bodyBuf !== null) req.end(bodyBuf);
    else req.end();
  });
}

function sendHttpViaProxy({
  targetUrl,
  proxyHref,
  method,
  headers,
  body,
  signal,
  maxBytes,
  redirected,
  redirectMode,
  tlsCa,
  onStreamDone,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      onStreamDone?.();
      reject(makeAbortError(signal.reason));
      return;
    }

    const reqHeaders = { ...headers };
    delete reqHeaders['proxy-authorization'];
    let bodyBuf;
    try {
      bodyBuf = prepareProxiedBody(body, reqHeaders);
    } catch (err) {
      onStreamDone?.();
      reject(err);
      return;
    }

    const proxy = new URL(proxyHref);
    const transport = proxy.protocol === 'https:' ? https : http;
    const proxyHost = stripBrackets(proxy.hostname);
    const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80;
    const isIpProxy = net.isIP(proxyHost) !== 0;

    reqHeaders.host = targetUrl.host;
    reqHeaders.connection = 'close';
    if (!Object.hasOwn(reqHeaders, 'accept-encoding') && !Object.hasOwn(reqHeaders, 'range')) {
      reqHeaders['accept-encoding'] = 'gzip, deflate, br';
    }

    const proxyAuth = buildBasicProxyAuthHeader(proxy);
    if (proxyAuth) {
      reqHeaders['proxy-authorization'] = proxyAuth;
    }

    // Build absolute-URI without embedded target credentials or URL fragment (RFC 9110)
    const cleanTarget = new URL(targetUrl.href);
    cleanTarget.username = '';
    cleanTarget.password = '';
    cleanTarget.hash = '';

    // For IP-literal HTTPS proxies, pass `servername: ''` explicitly so Node's HTTPS agent does NOT
    // derive `servername` from `reqHeaders.host` (the destination origin!) and verifies IP SAN against `proxyHost`.
    const reqOpts = {
      host: proxyHost,
      port: proxyPort,
      method,
      path: cleanTarget.href,
      headers: reqHeaders,
      agent: false,
      ...(proxy.protocol === 'https:'
        ? {
            servername: isIpProxy ? '' : proxyHost,
            rejectUnauthorized: true,
            ...(tlsCa ? { ca: tlsCa } : {}),
          }
        : {}),
    };

    let settled = false;
    let req = null;
    const finishHeaders = (fn, val, releaseStreamCleanup = true) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (releaseStreamCleanup) onStreamDone?.();
      fn(val);
    };

    const onAbort = () => {
      const err = makeAbortError(signal?.reason);
      finishHeaders(reject, sanitizeNetworkError(err, proxyHref), true);
      req?.destroy(err);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      req = transport.request(reqOpts, (res) => {
        const built = buildStreamingNodeResponse(res, {
          method,
          url: targetUrl.href,
          redirected,
          redirectMode,
          maxBytes,
          signal,
          proxyHref,
          onFinish: onStreamDone,
        });
        finishHeaders(resolve, built, false);
      });
    } catch (err) {
      finishHeaders(reject, sanitizeNetworkError(err, proxyHref), true);
      return;
    }

    req.on('error', (err) => {
      finishHeaders(reject, sanitizeNetworkError(err, proxyHref), true);
    });

    if (bodyBuf !== null) req.end(bodyBuf);
    else req.end();
  });
}

function sendHttpsViaConnectProxy({
  targetUrl,
  proxyHref,
  method,
  headers,
  body,
  signal,
  maxBytes,
  redirected,
  redirectMode,
  tlsCa,
  onStreamDone,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      onStreamDone?.();
      reject(makeAbortError(signal.reason));
      return;
    }

    // NEVER forward Proxy-Authorization to the origin server over the TLS tunnel
    const originHeaders = { ...headers };
    delete originHeaders['proxy-authorization'];
    let bodyBuf;
    try {
      bodyBuf = prepareProxiedBody(body, originHeaders);
    } catch (err) {
      onStreamDone?.();
      reject(err);
      return;
    }

    const proxy = new URL(proxyHref);
    const connectTransport = proxy.protocol === 'https:' ? https : http;
    const proxyHost = stripBrackets(proxy.hostname);
    const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80;
    const isIpProxy = net.isIP(proxyHost) !== 0;

    const targetHost = stripBrackets(targetUrl.hostname);
    const targetPort = targetUrl.port ? Number(targetUrl.port) : 443;
    const isIpTarget = net.isIP(targetHost) !== 0;
    const authority = net.isIPv6(targetHost) ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`;

    const connectHeaders = {
      Host: authority,
    };
    const proxyAuth = buildBasicProxyAuthHeader(proxy);
    if (proxyAuth) {
      connectHeaders['Proxy-Authorization'] = proxyAuth;
    }

    let settled = false;
    let connectReq = null;
    let rawSocket = null;
    let tlsSocket = null;
    let originReq = null;

    const cleanupSockets = () => {
      try { tlsSocket?.destroy(); } catch { /* best-effort socket teardown */ }
      try { rawSocket?.destroy(); } catch { /* best-effort socket teardown */ }
    };
    const cleanupAll = () => { cleanupSockets(); onStreamDone?.(); };

    const finishHeaders = (fn, val, releaseCleanup = true) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (releaseCleanup) cleanupAll();
      fn(val);
    };
    const failWith = (err) => finishHeaders(reject, sanitizeNetworkError(err, proxyHref), true);

    const onAbort = () => {
      const err = makeAbortError(signal?.reason);
      failWith(err);
      try { connectReq?.destroy(err); } catch { /* best-effort request teardown */ }
      try { originReq?.destroy(err); } catch { /* best-effort request teardown */ }
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    // For IP-literal HTTPS proxies, pass `servername: ''` explicitly so Node's HTTPS agent does NOT
    // derive `servername` from `connectHeaders.Host` (the destination authority!) and verifies proxy IP SAN.
    const connectOpts = {
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: connectHeaders,
      agent: false,
      ...(proxy.protocol === 'https:'
        ? {
            servername: isIpProxy ? '' : proxyHost,
            rejectUnauthorized: true,
            ...(tlsCa ? { ca: tlsCa } : {}),
          }
        : {}),
    };

    try {
      connectReq = connectTransport.request(connectOpts);
    } catch (err) {
      failWith(err);
      return;
    }
    connectReq.on('error', failWith);

    connectReq.once('connect', (connectRes, socket, head) => {
      rawSocket = socket;
      socket.on('error', (err) => failWith(tlsSocket?.errored || err));
      if (signal?.aborted) { failWith(makeAbortError(signal.reason)); return; }

      // Per RFC 9110 §9.3.6, any 2xx response to CONNECT establishes the tunnel
      const connectStatus = typeof connectRes.statusCode === 'number' ? connectRes.statusCode : 0;
      if (connectStatus < 200 || connectStatus > 299) {
        finishHeaders(reject, new Error(`Proxy CONNECT failed with HTTP ${connectStatus} via ${redactProxyUrl(proxyHref)}`), true);
        return;
      }

      if (head && head.length > 0) socket.unshift(head);

      try {
        // Always pass `host: targetHost` so Node verifies certificate IP SANs against `targetHost`
        // when `servername` is omitted for IP literals (RFC 6066 forbids IP addresses in SNI).
        tlsSocket = tls.connect({
          socket,
          host: targetHost,
          ...(isIpTarget ? {} : { servername: targetHost }),
          rejectUnauthorized: true,
          ...(tlsCa ? { ca: tlsCa } : {}),
        });
      } catch (err) {
        failWith(err);
        return;
      }

      let tlsHandshaked = false;
      const onTlsClose = () => {
        if (tlsHandshaked || settled) return;
        if (tlsSocket?.errored) { failWith(tlsSocket.errored); return; }
        process.nextTick(() => {
          if (tlsHandshaked || settled) return;
          failWith(tlsSocket?.errored || Object.assign(new Error('TLS tunnel closed before handshake completed'), { code: 'ECONNRESET' }));
        });
      };
      tlsSocket.on('error', failWith);
      tlsSocket.once('close', onTlsClose);

      // Wait for verified TLS handshake (`secureConnect`) before creating `originReq` so
      // `http.ClientRequest`'s `socketCloseListener` cannot race with `TLSSocket._destroy(verifyError)`
      // and mask TLS cert errors with `ECONNRESET socket hang up`.
      tlsSocket.once('secureConnect', () => {
        tlsHandshaked = true;
        tlsSocket.off('close', onTlsClose);
        if (settled || signal?.aborted) { failWith(makeAbortError(signal?.reason)); return; }

        originHeaders.host = targetUrl.host;
        originHeaders.connection = 'close';
        if (!Object.hasOwn(originHeaders, 'accept-encoding') && !Object.hasOwn(originHeaders, 'range')) {
          originHeaders['accept-encoding'] = 'gzip, deflate, br';
        }

        try {
          // IMPORTANT: Do NOT pass `agent: false` here — in Node's http client, `agent: false`
          // instantiates a new default Agent and ignores `createConnection`, opening a direct socket!
          // Using `http.request` with `createConnection: () => tlsSocket` (and no `agent`) sends
          // the HTTP/1.1 request strictly over the established TLS CONNECT tunnel without pooling.
          originReq = http.request(
            {
              host: targetHost,
              port: targetPort,
              method,
              path: `${targetUrl.pathname}${targetUrl.search}`,
              headers: originHeaders,
              createConnection: () => tlsSocket,
            },
            (originRes) => {
              const built = buildStreamingNodeResponse(originRes, {
                method,
                url: targetUrl.href,
                redirected,
                redirectMode,
                maxBytes,
                signal,
                proxyHref,
                onFinish: cleanupAll,
              });
              finishHeaders(resolve, built, false);
            }
          );
        } catch (err) {
          failWith(err);
          return;
        }

        originReq.on('error', failWith);
        if (bodyBuf !== null) originReq.end(bodyBuf);
        else originReq.end();
      });
    });

    connectReq.end();
  });
}

/**
 * Proxy- and timeout-aware Fetch wrapper using zero external runtime dependencies.
 *
 * - Resolves timeout via `resolveNetworkTimeoutMs` and links external `init.signal` + timeout cleanly
 *   (keeping the deadline active until response streams settle, then cleaning up deterministically).
 * - Honors an explicitly injected `netOpts.fetchFn`, or delegates directly to `globalThis.fetch` when
 *   no proxy environment variables are configured (and no explicit `maxRedirects` override is set).
 * - When any proxy env var (`http_proxy`/`HTTP_PROXY`/`https_proxy`/`HTTPS_PROXY`/`all_proxy`/`ALL_PROXY`)
 *   is configured, evaluates `resolveProxyUrl` on every hop (using explicit direct Node HTTP(S) sockets on
 *   bypassed hops so `--use-env-proxy` cannot hijack direct hops), returns header-time cancellable streaming
 *   `Response` objects, decodes `gzip`/`deflate`/`br` within `maxBytes`, strips `Proxy-Authorization` from
 *   direct/origin requests and `Authorization`/`Cookie` on cross-origin redirects, and redacts credentials
 *   and URL query secrets in all errors and debug logs.
 *
 * @feature network
 * @boundary Executes outbound HTTP(S) requests with --offline/HM_OFFLINE/offlineMode kill-switch enforcement, --trace-net/HM_DEBUG_NET redacted stderr tracing, timeout linking, proxy/NO_PROXY routing, redirect header stripping, response size caps, and error credential redaction.
 */
export async function fetchWithNetPolicy(url, init = {}, netOpts = {}) {
  const env = netOpts.env !== undefined ? netOpts.env : process.env;
  const explicitFetchFn = typeof netOpts.fetchFn === 'function' ? netOpts.fetchFn : null;
  const fetchFn = explicitFetchFn || globalThis.fetch;

  const timeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: netOpts.timeoutMs,
    defaultMs: netOpts.defaultTimeoutMs,
    env,
  });
  const hasExplicitMaxRedirects =
    typeof netOpts.maxRedirects === 'number' &&
    Number.isInteger(netOpts.maxRedirects) &&
    netOpts.maxRedirects >= 0;
  const maxBytes =
    typeof netOpts.maxBytes === 'number' && Number.isFinite(netOpts.maxBytes) && netOpts.maxBytes > 0
      ? Math.trunc(netOpts.maxBytes)
      : DEFAULT_MAX_RESPONSE_BYTES;

  const externalSignal = init?.signal || null;
  if (externalSignal?.aborted) {
    throw makeAbortError(externalSignal.reason);
  }

  const targetHref = url instanceof URL ? url.href : String(url);
  const debugLog = typeof netOpts.debugLog === 'function' ? netOpts.debugLog : networkDebugLogger;
  const traceEnabled = isTraceNetEnabled({ env, traceNet: netOpts.traceNet });
  const tracePath = netOpts.tracePath === true;
  const purpose = sanitizePurposeForTrace(netOpts.purpose || netOpts.reason || '') || inferRequestPurpose(targetHref);
  const initialMethod = (init?.method || 'GET').toUpperCase();

  // Enforce global offline kill-switch BEFORE opening any socket or invoking fetchFn.
  if (isOfflineMode({ env, offline: netOpts.offline, configOffline: netOpts.configOffline })) {
    debugLog?.('net:offline', {
      method: initialMethod,
      url: redactUrlForTrace(targetHref, { tracePath }),
      purpose,
    });
    if (traceEnabled) {
      emitNetworkTrace({ method: initialMethod, url: targetHref, purpose, blocked: true, tracePath });
    }
    throw makeOfflineError(purpose);
  }

  // Validate initial target URL protocol & forbid embedded origin credentials before selecting any transport
  let initialUrl;
  try {
    initialUrl = new URL(targetHref);
  } catch (err) {
    const cleanErr = sanitizeNetworkError(err, null, targetHref);
    debugLog?.('net:error', { url: redactUrlForDebug(targetHref), proxy: 'direct', error: cleanErr.message });
    throw cleanErr;
  }
  if (!ALLOWED_TARGET_PROTOCOLS.has(initialUrl.protocol)) {
    const err = new TypeError(`Unsupported URL protocol "${initialUrl.protocol}" (expected http: or https:)`);
    debugLog?.('net:error', { url: redactUrlForDebug(initialUrl), proxy: 'direct', error: err.message });
    throw err;
  }
  if (initialUrl.username || initialUrl.password) {
    const err = new TypeError('Request URL must not include embedded credentials');
    debugLog?.('net:error', { url: redactUrlForDebug(initialUrl), proxy: 'direct', error: err.message });
    throw err;
  }

  const explicitEnvOverridesAmbientProxy =
    netOpts.env !== undefined && netOpts.env !== process.env && hasAnyConfiguredProxyEnv(process.env);
  const useNodeDirectTransport = !explicitFetchFn && (hasAnyConfiguredProxyEnv(env) || explicitEnvOverridesAmbientProxy);
  const allowProxyRouting = !explicitFetchFn && hasAnyConfiguredProxyEnv(env);
  const useManualLoop = useNodeDirectTransport || hasExplicitMaxRedirects || traceEnabled;
  // Preserve Fetch's default 20-redirect cap when entering the manual loop solely to trace
  // direct fetch requests without an explicit maxRedirects override or proxy transport.
  const FETCH_SPEC_DEFAULT_MAX_REDIRECTS = 20;
  const maxRedirects = hasExplicitMaxRedirects
    ? netOpts.maxRedirects
    : !useNodeDirectTransport && traceEnabled
      ? FETCH_SPEC_DEFAULT_MAX_REDIRECTS
      : DEFAULT_MAX_REDIRECTS;
  let lastProxyHref = null;

  const linked = createLinkedTimeoutController(timeoutMs, externalSignal);
  const activeEntry = {
    abort: (reason) => linked.ctrl.abort(reason),
    env,
    explicitOffline: netOpts.offline,
    configOffline: netOpts.configOffline,
    purpose,
  };
  activeNetworkControllers.add(activeEntry);
  const cleanupLinked = () => {
    activeNetworkControllers.delete(activeEntry);
    linked.cleanup();
  };
  const cleanInit = stripProxyAuthFromInit(init);
  let ownershipTransferred = false;
  try {
    if (!useManualLoop) {
      debugLog?.('net:request', {
        method: initialMethod,
        url: redactUrlForDebug(initialUrl),
        timeoutMs,
        proxy: 'direct',
        purpose,
      });
      if (traceEnabled) {
        emitNetworkTrace({ method: initialMethod, url: initialUrl, purpose, proxy: 'direct', hop: 0, tracePath });
      }
      const directRes = await fetchFn(initialUrl.href, {
        ...cleanInit,
        signal: linked.signal,
      });
      if (
        directRes &&
        directRes.body &&
        typeof directRes.body.getReader === 'function' &&
        !NULL_BODY_STATUSES.has(directRes.status)
      ) {
        const wrapped = attachResponseBodyCleanup(directRes, cleanupLinked, linked.signal, {
          targetHref: initialUrl.href,
        });
        ownershipTransferred = true;
        return wrapped;
      }
      return directRes;
    }

    let currentUrl = initialUrl;
    let currentMethod = initialMethod;
    let currentHeaders = normalizeRequestHeaders(cleanInit?.headers);
    delete currentHeaders['proxy-authorization'];
    let currentBody = cleanInit?.body ?? null;
    const redirectMode = cleanInit?.redirect || 'follow';

    for (let hop = 0; hop <= maxRedirects; hop++) {
      // Re-check offline mode before any redirect hop in case the user enabled Offline Mode mid-request.
      if (hop > 0 && isOfflineMode({ env, offline: netOpts.offline, configOffline: netOpts.configOffline })) {
        debugLog?.('net:offline', {
          method: currentMethod,
          url: redactUrlForTrace(currentUrl, { tracePath: false }),
          hop,
          purpose,
        });
        if (traceEnabled) {
          emitNetworkTrace({
            method: currentMethod,
            url: currentUrl,
            purpose,
            blocked: true,
            hop,
            tracePath: false,
          });
        }
        throw makeOfflineError(purpose);
      }
      if (linked.signal.aborted) {
        throw makeAbortError(linked.signal.reason);
      }

      const proxyCfg = allowProxyRouting
        ? resolveProxyConfig(currentUrl, env)
        : { mode: 'direct', proxyHref: null, error: null };
      if (proxyCfg.mode === 'invalid') {
        throw new Error(proxyCfg.error);
      }
      const hopProxyHref = proxyCfg.mode === 'proxy' ? proxyCfg.proxyHref : null;
      if (hopProxyHref) lastProxyHref = hopProxyHref;
      debugLog?.('net:request', {
        method: currentMethod,
        url: redactUrlForDebug(currentUrl),
        timeoutMs,
        hop,
        proxy: hopProxyHref ? redactProxyUrl(hopProxyHref) : 'direct',
        purpose,
      });
      if (traceEnabled) {
        emitNetworkTrace({
          method: currentMethod,
          url: currentUrl,
          purpose,
          proxy: hopProxyHref || 'direct',
          hop,
          tracePath: tracePath && hop === 0,
        });
      }

      let res;
      let hopUsedNodeStream = false;
      let hopStreaming = false;
      let hopUsedFetchFn = false;

      // Only transfer linked.cleanup() when this hop turns out to be the final streaming response
      let finalStreamOwner = false;
      const onNodeHopStreamDone = () => {
        if (finalStreamOwner) {
          cleanupLinked();
        }
      };

      if (!hopProxyHref) {
        if (useNodeDirectTransport) {
          // Proxy env is active (or explicitly overridden against ambient process.env proxy),
          // so use direct Node HTTP(S) transport rather than globalThis.fetch so Node's
          // `--use-env-proxy` cannot silently route a direct/bypassed hop through a proxy.
          hopUsedNodeStream = true;
          const built = await sendDirectViaNodeHttp({
            targetUrl: currentUrl,
            method: currentMethod,
            headers: currentHeaders,
            body: currentBody,
            signal: linked.signal,
            maxBytes,
            redirected: hop > 0,
            redirectMode,
            tlsCa: netOpts.tlsCa,
            onStreamDone: onNodeHopStreamDone,
          });
          res = built.response;
          hopStreaming = built.streaming;
        } else {
          hopUsedFetchFn = true;
          const hopInit = {
            ...cleanInit,
            method: currentMethod,
            headers: currentHeaders,
            redirect: 'manual',
            signal: linked.signal,
          };
          if (currentBody !== null && currentBody !== undefined) {
            hopInit.body = currentBody;
          } else {
            delete hopInit.body;
          }
          res = await fetchFn(currentUrl.href, hopInit);
        }
      } else if (currentUrl.protocol === 'https:') {
        hopUsedNodeStream = true;
        const built = await sendHttpsViaConnectProxy({
          targetUrl: currentUrl,
          proxyHref: hopProxyHref,
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody,
          signal: linked.signal,
          maxBytes,
          redirected: hop > 0,
          redirectMode,
          tlsCa: netOpts.tlsCa,
          onStreamDone: onNodeHopStreamDone,
        });
        res = built.response;
        hopStreaming = built.streaming;
      } else {
        hopUsedNodeStream = true;
        const built = await sendHttpViaProxy({
          targetUrl: currentUrl,
          proxyHref: hopProxyHref,
          method: currentMethod,
          headers: currentHeaders,
          body: currentBody,
          signal: linked.signal,
          maxBytes,
          redirected: hop > 0,
          redirectMode,
          tlsCa: netOpts.tlsCa,
          onStreamDone: onNodeHopStreamDone,
        });
        res = built.response;
        hopStreaming = built.streaming;
      }

      const finalMeta = { url: currentUrl.href, redirected: hop > 0, targetHref: currentUrl.href };
      const returnFinalResponse = () => {
        if (hopUsedNodeStream) {
          if (hopStreaming) {
            finalStreamOwner = true;
            ownershipTransferred = true;
          }
          return res;
        }
        if (hopUsedFetchFn) {
          const hasStream = Boolean(
            res && res.body && typeof res.body.getReader === 'function' && !NULL_BODY_STATUSES.has(res.status)
          );
          const wrapped = attachResponseBodyCleanup(res, cleanupLinked, linked.signal, finalMeta);
          if (hasStream) ownershipTransferred = true;
          return wrapped;
        }
        return res;
      };

      if (REDIRECT_STATUSES.has(res.status)) {
        if (redirectMode === 'manual') {
          return returnFinalResponse();
        }
        if (redirectMode === 'error') {
          try {
            await res.body?.cancel?.();
          } catch { /* best-effort body cancel before throwing */ }
          throw new TypeError(`Unexpected redirect (HTTP ${res.status})`);
        }
        const location = res.headers?.get?.('location');
        if (!location) {
          return returnFinalResponse();
        }

        // Cancel/drain the redirect response body before moving to the next hop or throwing
        try {
          await res.body?.cancel?.();
        } catch { /* best-effort body cancel before redirect hop */ }

        if (hop >= maxRedirects) {
          throw new Error(`Maximum redirect limit (${maxRedirects}) exceeded`);
        }

        let nextUrl;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new Error('Invalid redirect Location URL');
        }
        if (!ALLOWED_TARGET_PROTOCOLS.has(nextUrl.protocol)) {
          throw new Error(`Refused redirect to disallowed protocol ${nextUrl.protocol}`);
        }
        if (nextUrl.username || nextUrl.password) {
          throw new TypeError('Refused redirect to URL with embedded credentials');
        }

        // Strict origin check via URL.origin: strip Authorization & Cookie on cross-origin redirects
        if (nextUrl.origin !== currentUrl.origin) {
          delete currentHeaders.authorization;
          delete currentHeaders.cookie;
        }
        delete currentHeaders['proxy-authorization'];

        if (
          (res.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD') ||
          ((res.status === 301 || res.status === 302) && currentMethod === 'POST')
        ) {
          currentMethod = 'GET';
          currentBody = null;
          delete currentHeaders['content-length'];
          delete currentHeaders['content-type'];
        }

        currentUrl = nextUrl;
        continue;
      }

      return returnFinalResponse();
    }

    throw new Error(`Maximum redirect limit (${maxRedirects}) exceeded`);
  } catch (err) {
    if (isOfflineError(err)) throw err;
    if (isOfflineError(linked.signal?.reason)) throw linked.signal.reason;
    const cleanErr = sanitizeNetworkError(err, lastProxyHref, targetHref);
    debugLog?.('net:error', {
      url: redactUrlForDebug(targetHref),
      proxy: lastProxyHref ? redactProxyUrl(lastProxyHref) : 'direct',
      error: cleanErr.message,
    });
    throw cleanErr;
  } finally {
    if (!ownershipTransferred) {
      cleanupLinked();
    }
  }
}

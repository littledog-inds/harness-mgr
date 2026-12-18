// Shared constants, limits, regex patterns, and lazy net loader for live diagnostic probes.
// Zero runtime dependencies.

export const DEFAULT_LIVE_PROBE_TIMEOUT_MS = 5000;
export const DEFAULT_MCP_CONTEXT_WARN_TOKENS = 4000;
export const DEFAULT_MCP_CONTEXT_ERROR_TOKENS = 15000;
export const DEFAULT_AUTH_EXPIRY_SOON_MS = 24 * 60 * 60 * 1000; // 24 hours
// HTTP and legacy SSE retain their existing handshake. Stdio discovers v2 first.
export const STDIO_DISCOVERY_GRACE_MS = 1000;
export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const MAX_STDIO_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
export const MAX_AUTH_FILE_BYTES = 256 * 1024; // 256 KiB safety cap
export const MAX_CONFIG_READ_BYTES = 512 * 1024; // 512 KiB safety cap
export const MAX_CLAUDE_JSON_READ_BYTES = 16 * 1024 * 1024; // 16 MiB cap for ~/.claude.json (stores project history/caches)
export const MAX_CONCURRENT_MCP_PROBES = 4;
export const MAX_TOOLS_LIST_PAGES = 20;
export const MAX_HEADER_BYTES = 4096;
export const MAX_JSON_WALK_DEPTH = 6;
export const MAX_JSON_WALK_NODES = 500;

const NET_MODULE_URL = new URL('../net.js', import.meta.url);

/** @type {Promise<{ fetchWithNetPolicy: any, isOfflineMode: any, isOfflineError: any, resolveNetworkTimeoutMs: any }> | null} */
let cachedNetModulePromise = null;

/**
 * Lazily load `../net.js` for `fetchWithNetPolicy`, `isOfflineMode`, `isOfflineError`, and `resolveNetworkTimeoutMs`.
 *
 * @returns {Promise<{ fetchWithNetPolicy: any, isOfflineMode: any, isOfflineError: any, resolveNetworkTimeoutMs: any }>}
 */
export function loadNetModule() {
  if (!cachedNetModulePromise) {
    cachedNetModulePromise = /** @type {Promise<{ fetchWithNetPolicy: any, isOfflineMode: any, isOfflineError: any, resolveNetworkTimeoutMs: any }>} */ (
      import(NET_MODULE_URL.href)
    );
  }
  return cachedNetModulePromise;
}

export const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
export const SAFE_HTTP_HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
export const SAFE_PROTOCOL_VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
export const JWT_TOKEN_RE = /^eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}$/;
export const EXPIRY_KEY_RE = /^(?:expires?_?at|expiry_?date|expires|exp)$/i;
export const PRIMARY_TOKEN_KEY_RE = /^(?:access_?token|oauth|claudeaioauth|tokens?|credentials?|auth)$/i;
export const ID_TOKEN_KEY_RE = /^id_?token$/i;
export const ENV_REF_PLACEHOLDER_RE =
  /\{env:([A-Za-z_][A-Za-z0-9_]{0,127})\}|\$\{([A-Za-z_][A-Za-z0-9_]{0,127})(?::-([^}\r\n]{0,1024}))?\}/g;
export const UNSUPPORTED_CLI_SUBCOMMAND_RE =
  /(?:unknown\s+(?:command|subcommand|option|flag)|unrecognized\s+(?:command|subcommand|option|argument)|invalid\s+(?:command|subcommand)|not\s+a\s+valid\s+(?:command|subcommand)|no\s+such\s+command|did\s+you\s+mean)/i;
export const UNAUTHENTICATED_OUTPUT_RE =
  /(?:\bnot\s+logged\s+in\b|\bunauthenticated\b|\blogged\s+out\b|\bno\s+active\s+(?:login|session|credentials?)\b|\bplease\s+log\s*in\b|\bsign\s+in\s+required\b|\btoken\s+(?:has\s+)?expired\b|\bexpired\s+(?:token|session|credentials?)\b|"(?:loggedIn|authenticated)"\s*:\s*false)/i;
export const CONTENT_LENGTH_PREFIX_RE = /^content-length\s*:/i;
export const CONTENT_LENGTH_LINE_RE = /^content-length\s*:\s*(\d{1,9})$/i;
export const KNOWN_GEMINI_AUTH_TYPES = new Set([
  'oauth-personal',
  'gemini-api-key',
  'vertex-ai',
  'cloud-shell',
  'compute-default-credentials',
]);

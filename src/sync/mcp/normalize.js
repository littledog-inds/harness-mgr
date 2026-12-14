// Dialect-aware canonical MCP server normalization, validation, and hashing.

import { OPENCODE_CONFIG_NAMES } from '../../opencode-config.js';
import { mcpMap, openCodeServers } from '../../opencode-mcp.js';
import { sha256Hex } from '../drift-store.js';
import { canonicalizeEnvRefs } from './secrets.js';

const RESERVED_SERVER_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

export const MCP_JSON_ROOT_KEYS = Object.freeze(['mcpServers', 'mcp', 'servers', 'mcp_servers']);

export const MCP_SERVER_FIELDS = Object.freeze(['transport', 'command', 'args', 'url', 'env', 'headers', 'cwd', 'disabled']);

/**
 * Infer JSON MCP source dialect and root key so pull writes back into the exact source schema.
 *
 * @param {Record<string, any>} obj
 * @param {string} absPath
 * @returns {{ rootKey: string, dialect: 'claude-json' | 'gemini-json' | 'opencode-json' | 'cursor-json' }}
 */
export function detectJsonMcpSourceSchema(obj, absPath) {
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
  if (rootKey === 'mcp' || OPENCODE_CONFIG_NAMES.some((name) => normPath.endsWith('/' + name))) {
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

/**
 * Check that a JSON MCP document HAS a recognized server map key. A document without one (a typo such
 * as `mcpServer`) is an error, never "no servers": read as empty, it would plan the removal of every
 * managed server. An intentionally empty config is written as `"mcpServers": {}`.
 *
 * @param {Record<string, any>} obj
 * @param {readonly string[]} [keys]
 * @returns {string | null} the problem, or `null` when a recognized key is present
 */
export function findMissingMcpServerMap(obj, keys = MCP_JSON_ROOT_KEYS) {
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
export function findMcpServerNameProblems(rawNames) {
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
export function findMalformedMcpServerMaps(obj, keys = MCP_JSON_ROOT_KEYS) {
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

/** @param {unknown} server @returns {string} sha256 of one normalized server definition */
export function mcpServerHash(server) {
  return sha256Hex(JSON.stringify(server));
}

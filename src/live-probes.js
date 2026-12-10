// Opt-in live diagnostic probes: MCP server handshakes, context-token estimates,
// and strictly read-only Tier-1 auth liveness/conflict health checks (Issue #292).
// Zero runtime dependencies; always `shell: false`; zero secret leakage.

import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { getWinPathExts, isPathInsideDir, lstatSafe, realpathSafe, statSafe } from './fs-safe.js';
import { readFileBoundedSingleFd } from './diff.js';
import { captureSubprocess, terminateChildProcess } from './subprocess.js';
import { redactSensitiveOutput } from './redaction.js';
import { resolveWindowsNpmNodeShim } from './updater.js';
import { extractUrlString, isRemoteTransport, normalizeTransport } from './ecosystem/mcp.js';
import {
  expandHomePath,
  findExecutableInDirs,
  isAbsolutePathAnyPlatform,
  isRemoteOrWslUncPath,
  isWorkspaceRelativePath,
  isWslUncPath,
  parseJsoncSafe,
  parsePathEnvDirs,
  parseTomlStringArray,
  parseTomlStringValue,
  resolveExplicitFileExecutable,
  resolveLocalPathSafe,
  stripYamlScalar,
} from './ecosystem/shared.js';

const DEFAULT_LIVE_PROBE_TIMEOUT_MS = 5000;
const DEFAULT_MCP_CONTEXT_WARN_TOKENS = 4000;
const DEFAULT_MCP_CONTEXT_ERROR_TOKENS = 15000;
const DEFAULT_AUTH_EXPIRY_SOON_MS = 24 * 60 * 60 * 1000; // 24 hours
export const MCP_PROTOCOL_VERSION = '2024-11-05';
const MAX_STDIO_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB safety cap
const MAX_AUTH_FILE_BYTES = 256 * 1024; // 256 KiB safety cap
const MAX_CONFIG_READ_BYTES = 512 * 1024; // 512 KiB safety cap
export const MAX_CLAUDE_JSON_READ_BYTES = 16 * 1024 * 1024; // 16 MiB cap for ~/.claude.json (stores project history/caches)
const MAX_CONCURRENT_MCP_PROBES = 4;
const MAX_TOOLS_LIST_PAGES = 20;
const MAX_HEADER_BYTES = 4096;
const MAX_JSON_WALK_DEPTH = 6;
const MAX_JSON_WALK_NODES = 500;
const NET_MODULE_URL = new URL('./net.js', import.meta.url);

/** @type {Promise<{ fetchWithNetPolicy: any, isOfflineMode: any, isOfflineError: any, resolveNetworkTimeoutMs: any }> | null} */
let cachedNetModulePromise = null;

/**
 * Lazily load `./net.js` for `fetchWithNetPolicy`, `isOfflineMode`, `isOfflineError`, and `resolveNetworkTimeoutMs`.
 *
 * @returns {Promise<{ fetchWithNetPolicy: any, isOfflineMode: any, isOfflineError: any, resolveNetworkTimeoutMs: any }>}
 */
function loadNetModule() {
  if (!cachedNetModulePromise) {
    cachedNetModulePromise = /** @type {Promise<{ fetchWithNetPolicy: any, isOfflineMode: any, isOfflineError: any, resolveNetworkTimeoutMs: any }>} */ (
      import(NET_MODULE_URL.href)
    );
  }
  return cachedNetModulePromise;
}

const SAFE_BASELINE_ENV_KEYS = new Set([
  'PATH',
  'Path',
  'PATHEXT',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'LANG',
  'LC_ALL',
  'TERM',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);

const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
const SAFE_HTTP_HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const SAFE_PROTOCOL_VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const JWT_TOKEN_RE = /^eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}$/;
const EXPIRY_KEY_RE = /^(?:expires?_?at|expiry_?date|expires|exp)$/i;
const PRIMARY_TOKEN_KEY_RE = /^(?:access_?token|oauth|claudeaioauth|tokens?|credentials?|auth)$/i;
const ID_TOKEN_KEY_RE = /^id_?token$/i;
const ENV_REF_PLACEHOLDER_RE =
  /\{env:([A-Za-z_][A-Za-z0-9_]{0,127})\}|\$\{([A-Za-z_][A-Za-z0-9_]{0,127})(?::-([^}\r\n]{0,1024}))?\}/g;
const UNSUPPORTED_CLI_SUBCOMMAND_RE =
  /(?:unknown\s+(?:command|subcommand|option|flag)|unrecognized\s+(?:command|subcommand|option|argument)|invalid\s+(?:command|subcommand)|not\s+a\s+valid\s+(?:command|subcommand)|no\s+such\s+command|did\s+you\s+mean)/i;
const UNAUTHENTICATED_OUTPUT_RE =
  /(?:\bnot\s+logged\s+in\b|\bunauthenticated\b|\blogged\s+out\b|\bno\s+active\s+(?:login|session|credentials?)\b|\bplease\s+log\s*in\b|\bsign\s+in\s+required\b|\btoken\s+(?:has\s+)?expired\b|\bexpired\s+(?:token|session|credentials?)\b|"(?:loggedIn|authenticated)"\s*:\s*false)/i;
const CONTENT_LENGTH_PREFIX_RE = /^content-length\s*:/i;
const CONTENT_LENGTH_LINE_RE = /^content-length\s*:\s*(\d{1,9})$/i;
const KNOWN_GEMINI_AUTH_TYPES = new Set([
  'oauth-personal',
  'gemini-api-key',
  'vertex-ai',
  'cloud-shell',
  'compute-default-credentials',
]);

/**
 * Bounded synchronous local text read via `resolveLocalPathSafe` + single-descriptor
 * `readFileBoundedSingleFd` (verifies `dev`/`ino` identity, rejects FIFOs/non-files,
 * enforces `maxBytes` on one descriptor, and returns the resolved target path).
 *
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {{ ok: boolean, reason: string | null, text: string | null, resolvedPath: string | null }}
 */
function readTextBoundedSafe(filePath, maxBytes) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, reason: 'invalid-path', text: null, resolvedPath: null };
  }
  if (isRemoteOrWslUncPath(filePath)) {
    return { ok: false, reason: 'remote-path', text: null, resolvedPath: null };
  }
  const localRes = resolveLocalPathSafe(filePath, { rejectProtectedAuth: false });
  if (!localRes.ok) {
    // When an ancestor directory is a symlink (e.g. macOS /var -> /private/var),
    // resolveLocalPathSafe reports 'broken-symlink' even when the leaf simply does not exist.
    const reason =
      localRes.reason === 'broken-symlink' && lstatSafe(filePath) === null
        ? 'not-found'
        : localRes.reason || 'unreadable';
    return { ok: false, reason, text: null, resolvedPath: null };
  }
  if (!localRes.isFile || !localRes.path) {
    return { ok: false, reason: 'not-file', text: null, resolvedPath: localRes.path || null };
  }
  const readRes = readFileBoundedSingleFd(localRes.path, maxBytes, {
    expectedIdentity: localRes.identity || null,
  });
  if (!readRes.ok) {
    return { ok: false, reason: readRes.error || 'unreadable', text: null, resolvedPath: localRes.path };
  }
  if (readRes.truncated) {
    return { ok: false, reason: 'too-large', text: null, resolvedPath: localRes.path };
  }
  return { ok: true, reason: null, text: readRes.text, resolvedPath: localRes.path };
}

/**
 * Read and parse a JSON or JSONC object file safely within `maxBytes` on a single verified FD.
 *
 * @param {string} filePath
 * @param {boolean} [isJsonc]
 * @param {number} [maxBytes]
 * @returns {{ ok: boolean, reason: string | null, value: any, resolvedPath: string | null }}
 */
function readJsonObjectBoundedSafe(filePath, isJsonc = true, maxBytes = MAX_CONFIG_READ_BYTES) {
  const res = readTextBoundedSafe(filePath, maxBytes);
  if (!res.ok || res.text === null) {
    return { ok: false, reason: res.reason, value: null, resolvedPath: res.resolvedPath };
  }
  try {
    const clean = res.text.replace(/^\uFEFF/, '');
    const parsed = isJsonc ? parseJsoncSafe(clean) : JSON.parse(clean);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'invalid-json', value: null, resolvedPath: res.resolvedPath };
    }
    return { ok: true, reason: null, value: parsed, resolvedPath: res.resolvedPath };
  } catch {
    return { ok: false, reason: 'invalid-json', value: null, resolvedPath: res.resolvedPath };
  }
}

/**
 * Return true if `dirPath` is a filesystem root (e.g. `/`, `C:\`, `D:\`).
 *
 * @param {string | null | undefined} dirPath
 * @returns {boolean}
 */
function isFsRootPath(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  const trimmed = dirPath.trim();
  if (trimmed === '/' || /^[A-Za-z]:[\\/]*$/.test(trimmed)) return true;
  const resolved = path.resolve(trimmed);
  if (path.dirname(resolved) === resolved) return true;
  if (path.parse(resolved).root === resolved) return true;
  return false;
}

/**
 * Return true if `cwd` must NOT be treated as a workspace root — specifically when it is
 * missing, remote, a filesystem root (`/` or `C:\`), equal to `homeDir`, or an ancestor
 * directory containing `homeDir` (e.g. `/home`, `/Users`, `C:\Users`).
 *
 * @param {string | null | undefined} cwd
 * @param {string | null | undefined} homeDir
 * @returns {boolean}
 */
export function isNonWorkspaceCwd(cwd, homeDir = null) {
  if (typeof cwd !== 'string' || !cwd.trim()) return true;
  const trimmedCwd = cwd.trim();
  if (isRemoteOrWslUncPath(trimmedCwd)) return true;
  if (isFsRootPath(trimmedCwd)) return true;
  const resolvedCwd = path.resolve(trimmedCwd);
  const realCwd = realpathSafe(resolvedCwd) || resolvedCwd;
  if (isFsRootPath(resolvedCwd) || isFsRootPath(realCwd)) return true;

  if (typeof homeDir === 'string' && homeDir.trim()) {
    const resolvedHome = path.resolve(homeDir.trim());
    const realHome = realpathSafe(resolvedHome) || resolvedHome;
    if (
      isPathInsideDir(resolvedHome, resolvedCwd) ||
      isPathInsideDir(realHome, realCwd) ||
      isPathInsideDir(resolvedHome, realCwd) ||
      isPathInsideDir(realHome, resolvedCwd)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Walk upward from `cwd` (bounded depth, stopping before `homeDir` or filesystem root) to locate an enclosing
 * Git repository root so workspace trust checks protect the entire checkout even when `hm`
 * is invoked from a subdirectory.
 *
 * @param {string} cwd
 * @param {string | null | undefined} homeDir
 * @returns {string}
 */
function resolveEnclosingWorkspaceRoot(cwd, homeDir) {
  const start = path.resolve(cwd);
  const resolvedHome =
    typeof homeDir === 'string' && homeDir.trim()
      ? path.resolve(homeDir.trim())
      : null;
  const realHome = resolvedHome ? realpathSafe(resolvedHome) || resolvedHome : null;
  const tmpRoot = path.resolve(os.tmpdir());
  const normTmp = normalizeFsPath(realpathSafe(tmpRoot) || tmpRoot);
  let cur = start;
  for (let depth = 0; depth < 16; depth++) {
    const realCur = realpathSafe(cur) || cur;
    if (isFsRootPath(cur) || isFsRootPath(realCur)) break;
    const normCur = normalizeFsPath(realCur);
    if (normCur === normTmp) break;
    if (resolvedHome && (isPathInsideDir(resolvedHome, cur) || (realHome && isPathInsideDir(realHome, realCur)))) {
      break;
    }
    if (statSafe(path.join(cur, '.git'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return start;
}

/**
 * Return true if `targetPath` (or its resolved symlink target) falls inside the workspace `cwd`
 * or its enclosing repository root when `cwd` is a valid workspace (not a filesystem root,
 * `homeDir`, or an ancestor of `homeDir`). Never touches remote UNC paths.
 *
 * @param {string | null | undefined} targetPath
 * @param {string | null | undefined} cwd
 * @param {string | null | undefined} homeDir
 * @returns {boolean}
 */
function isInsideWorkspaceDir(targetPath, cwd, homeDir) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  if (typeof cwd !== 'string' || !cwd.trim()) return false;
  if (isRemoteOrWslUncPath(targetPath) || isRemoteOrWslUncPath(cwd)) return false;
  if (isNonWorkspaceCwd(cwd, homeDir)) return false;

  const workspaceRoot = resolveEnclosingWorkspaceRoot(cwd.trim(), homeDir);
  const resolvedCwd = path.resolve(cwd.trim());
  const realCwd = realpathSafe(resolvedCwd) || resolvedCwd;
  const realRoot = realpathSafe(workspaceRoot) || workspaceRoot;

  const roots = [resolvedCwd, realCwd, workspaceRoot, realRoot];
  const candidates = [path.resolve(targetPath.trim())];
  const localRes = resolveLocalPathSafe(targetPath.trim(), { rejectProtectedAuth: false });
  if (localRes.reason === 'remote-unc') return false;
  if (localRes.ok && localRes.path) {
    candidates.push(path.resolve(localRes.path));
    const realTarget = realpathSafe(localRes.path);
    if (realTarget) candidates.push(path.resolve(realTarget));
  }

  for (const cand of candidates) {
    for (const root of roots) {
      if (isPathInsideDir(cand, root)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Format an origin-only URL (`scheme://host[:port]`) so capability paths, query strings,
 * userinfo, and fragments can NEVER leak into JSON/report/debug output.
 *
 * @param {string | null | undefined} rawUrl
 * @returns {string | null}
 */
function formatOriginOnlyUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return null;
    if (!parsed.host) return null;
    return `${proto}//${parsed.host}`;
  } catch {
    return null;
  }
}

/**
 * Format a compact single-line redacted identifier (e.g., serverInfo name/version).
 *
 * @param {unknown} raw
 * @param {string | undefined} homeDir
 * @param {number} [maxChars]
 * @returns {string}
 */
function sanitizeIdentifier(raw, homeDir, maxChars = 80) {
  if (raw === null || raw === undefined) return '';
  const redacted = redactSensitiveOutput(String(raw), homeDir)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Estimate context-window tokens consumed by an MCP server's tool definitions.
 *
 * @param {unknown[]} tools
 * @returns {number}
 */
export function estimateMcpContextTokens(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return 0;
  try {
    const serialized = JSON.stringify(tools);
    if (!serialized) return 0;
    return Math.ceil(serialized.length / 4);
  } catch {
    return 0;
  }
}

/**
 * Format a human-readable relative duration (e.g. `2h`, `3d`, `15m`).
 *
 * @param {number} ms
 * @returns {string}
 */
function formatDurationCompact(ms) {
  const absMs = Math.max(0, Math.abs(Number(ms) || 0));
  if (absMs < 60_000) {
    return `${Math.max(1, Math.round(absMs / 1000))}s`;
  }
  if (absMs < 3_600_000) {
    return `${Math.round(absMs / 60_000)}m`;
  }
  if (absMs < 86_400_000 * 2) {
    return `${Math.round(absMs / 3_600_000)}h`;
  }
  return `${Math.round(absMs / 86_400_000)}d`;
}

/**
 * Expand explicit `{env:VAR}`, `${VAR}`, or `${VAR:-default}` references in a configured value
 * from `baseEnv` in a single pass without inheriting unreferenced ambient environment variables.
 *
 * @param {string} rawVal
 * @param {Record<string, string | undefined>} baseEnv
 * @returns {string}
 */
export function expandExplicitEnvRefs(rawVal, baseEnv) {
  if (typeof rawVal !== 'string' || (!rawVal.includes('{env:') && !rawVal.includes('${'))) {
    return rawVal;
  }
  const envObj = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};
  return rawVal.replace(ENV_REF_PLACEHOLDER_RE, (match, envBrace, dollarBrace, defaultVal) => {
    const varName = envBrace || dollarBrace;
    if (!varName || FORBIDDEN_ENV_KEYS.has(varName)) return match;
    const hasOwn = Object.prototype.hasOwnProperty.call(envObj, varName);
    const val = hasOwn ? envObj[varName] : undefined;
    if (defaultVal !== undefined) {
      return typeof val === 'string' && val.length > 0 ? val : defaultVal;
    }
    return typeof val === 'string' ? val : match;
  });
}

/**
 * Expand explicit env placeholders (`{env:VAR}`, `${VAR}`, `${VAR:-default}`) across
 * `command`, `args`, `env`, `url`, `headers`, and `cwd` in a single pass.
 * Must ONLY be called after workspace opt-in checks have passed.
 *
 * @param {Record<string, any>} server
 * @param {Record<string, string | undefined>} baseEnv
 * @returns {Record<string, any>}
 */
function expandMcpServerPlaceholders(server, baseEnv) {
  if (!server || typeof server !== 'object' || server._envExpanded) return server;
  const expandRecord = (rec) => {
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return rec;
    /** @type {Record<string, string>} */
    const out = {};
    for (const [k, v] of Object.entries(rec)) {
      if (FORBIDDEN_ENV_KEYS.has(k)) continue;
      if (typeof v === 'string') {
        out[k] = expandExplicitEnvRefs(v, baseEnv);
      } else if (typeof v === 'number' || typeof v === 'boolean') {
        out[k] = String(v);
      }
    }
    return out;
  };
  return {
    ...server,
    command: typeof server.command === 'string' ? expandExplicitEnvRefs(server.command, baseEnv) : server.command,
    args: Array.isArray(server.args)
      ? server.args.map((a) => (typeof a === 'string' ? expandExplicitEnvRefs(a, baseEnv) : a))
      : server.args,
    env: expandRecord(server.env),
    url: typeof server.url === 'string' ? expandExplicitEnvRefs(server.url, baseEnv) : server.url,
    headers: expandRecord(server.headers),
    cwd: typeof server.cwd === 'string' ? expandExplicitEnvRefs(server.cwd, baseEnv) : server.cwd,
    _envExpanded: true,
  };
}

/**
 * Normalize an optional string array (e.g. Gemini `includeTools`/`excludeTools` or Codex `enabled_tools`/`disabled_tools`).
 * Returns `null` if the input is not an array; preserves explicit empty arrays `[]`.
 *
 * @param {unknown} raw
 * @returns {string[] | null}
 */
function normalizeToolFilterList(raw) {
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((item) => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim());
}

/**
 * Apply per-server tool allow/deny filters (`includeTools` / `excludeTools` for Gemini,
 * `enabled_tools` / `disabled_tools` for Codex) before computing tool counts and context tokens.
 *
 * @param {unknown[]} tools
 * @param {Record<string, any> | null | undefined} server
 * @returns {unknown[]}
 */
export function filterMcpTools(tools, server) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  const rawInclude =
    normalizeToolFilterList(server?.includeTools) ??
    normalizeToolFilterList(server?.enabledTools) ??
    normalizeToolFilterList(server?.enabled_tools);
  const rawExclude =
    normalizeToolFilterList(server?.excludeTools) ??
    normalizeToolFilterList(server?.disabledTools) ??
    normalizeToolFilterList(server?.disabled_tools);
  if (rawInclude === null && rawExclude === null) return tools;

  const includeSet =
    rawInclude !== null
      ? new Set(
          rawInclude
            .map((entry) => {
              const parenIdx = entry.indexOf('(');
              return parenIdx > 0 ? entry.slice(0, parenIdx).trim() : entry;
            })
            .filter(Boolean)
        )
      : null;
  const excludeSet =
    rawExclude !== null
      ? new Set(rawExclude.filter((entry) => !entry.includes('(')))
      : null;

  return tools.filter((tool) => {
    const name = typeof /** @type {any} */ (tool)?.name === 'string' ? /** @type {any} */ (tool).name.trim() : '';
    if (!name) return includeSet === null;
    if (excludeSet && excludeSet.has(name)) return false;
    if (includeSet !== null && !includeSet.has(name)) return false;
    return true;
  });
}

/**
 * Strip relative and workspace-local directories from a `PATH` string for global probes.
 *
 * @param {string} rawPath
 * @param {string | null | undefined} cwd
 * @param {string | null | undefined} homeDir
 * @returns {string}
 */
function filterTrustedPathEnv(rawPath, cwd, homeDir) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  const kept = [];
  for (const dir of parsePathEnvDirs(rawPath)) {
    const expanded = homeDir ? expandHomePath(dir, homeDir) : dir;
    if (!isAbsolutePathAnyPlatform(expanded)) continue;
    if (isRemoteOrWslUncPath(expanded) || (IS_WIN && isWslUncPath(expanded))) continue;
    if (cwd && isInsideWorkspaceDir(expanded, cwd, homeDir)) continue;
    kept.push(dir);
  }
  return kept.join(path.delimiter);
}

/**
 * Build a scrubbed baseline child environment merged with explicit server env entries
 * and explicitly requested `envVars` passthrough names (e.g. Codex `env_vars`).
 * Optionally strips workspace-local `PATH` entries AFTER all merges (covering all case variants).
 *
 * @param {Record<string, string | undefined>} baseEnv
 * @param {Record<string, unknown> | null | undefined} serverEnv
 * @param {string[] | null | undefined} [explicitEnvVarNames]
 * @param {{ stripWorkspacePath?: boolean, cwd?: string | null, homeDir?: string | null, skipEnvExpansion?: boolean }} [opts]
 * @returns {Record<string, string>}
 */
export function buildSafeMcpChildEnv(baseEnv = process.env, serverEnv = null, explicitEnvVarNames = null, opts = {}) {
  /** @type {Record<string, string>} */
  const out = {};
  const skipEnvExpansion = Boolean(opts.skipEnvExpansion);
  if (baseEnv && typeof baseEnv === 'object') {
    for (const [k, v] of Object.entries(baseEnv)) {
      if (!SAFE_BASELINE_ENV_KEYS.has(k) || typeof v !== 'string') continue;
      if (FORBIDDEN_ENV_KEYS.has(k)) continue;
      out[k] = v;
    }
    if (Array.isArray(explicitEnvVarNames)) {
      for (const rawName of explicitEnvVarNames) {
        if (typeof rawName !== 'string') continue;
        const name = rawName.trim();
        if (!SAFE_ENV_KEY_RE.test(name) || FORBIDDEN_ENV_KEYS.has(name)) continue;
        const val = baseEnv[name];
        if (typeof val === 'string') {
          out[name] = val;
        }
      }
    }
  }
  if (serverEnv && typeof serverEnv === 'object' && !Array.isArray(serverEnv)) {
    for (const [k, v] of Object.entries(serverEnv)) {
      if (typeof k !== 'string' || !SAFE_ENV_KEY_RE.test(k) || FORBIDDEN_ENV_KEYS.has(k)) continue;
      if (typeof v === 'string') {
        out[k] = skipEnvExpansion ? v : expandExplicitEnvRefs(v, baseEnv);
      } else if (typeof v === 'number' || typeof v === 'boolean') {
        out[k] = String(v);
      }
    }
  }
  if (opts.stripWorkspacePath) {
    for (const k of Object.keys(out)) {
      if (k.toLowerCase() === 'path') {
        out[k] = filterTrustedPathEnv(out[k], opts.cwd, opts.homeDir);
      }
    }
  }
  return out;
}

/**
 * Incremental JSON-RPC stdio stream parser supporting both `Content-Length` framed
 * messages and newline-delimited JSON-RPC messages.
 *
 * @param {(msg: any) => void} onMessage
 * @param {(reason: string, fatal?: boolean) => void} onMalformed
 * @param {number} [maxBufferBytes]
 */
export function createJsonRpcStreamParser(onMessage, onMalformed, maxBufferBytes = MAX_STDIO_RESPONSE_BYTES) {
  let buf = Buffer.alloc(0);
  let aborted = false;

  const emitJsonLine = (rawText) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        onMessage(parsed);
      } else {
        onMalformed('JSON-RPC response must be a JSON object', false);
      }
    } catch {
      onMalformed('Malformed JSON-RPC output on stdout', false);
    }
  };

  const drain = () => {
    while (!aborted && buf.length > 0) {
      let skip = 0;
      while (skip < buf.length && (buf[skip] === 0x0d || buf[skip] === 0x0a)) {
        skip++;
      }
      if (skip > 0) {
        buf = buf.subarray(skip);
        if (buf.length === 0) break;
      }

      const headProbe = buf.subarray(0, Math.min(buf.length, 32)).toString('ascii');
      if (CONTENT_LENGTH_PREFIX_RE.test(headProbe)) {
        let sepIdx = buf.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (sepIdx === -1) {
          sepIdx = buf.indexOf('\n\n');
          sepLen = 2;
        }
        if (sepIdx === -1) {
          if (buf.length > MAX_HEADER_BYTES) {
            aborted = true;
            onMalformed('Oversized Content-Length header', true);
          }
          return;
        }
        const headerBlock = buf.subarray(0, sepIdx).toString('ascii');
        let contentLength = -1;
        for (const hLine of headerBlock.split(/\r?\n/)) {
          const m = hLine.trim().match(CONTENT_LENGTH_LINE_RE);
          if (m) {
            contentLength = Number.parseInt(m[1], 10);
            break;
          }
        }
        if (!Number.isInteger(contentLength) || contentLength < 0 || contentLength > maxBufferBytes) {
          aborted = true;
          onMalformed('Invalid Content-Length frame size', true);
          return;
        }
        const bodyStart = sepIdx + sepLen;
        if (buf.length < bodyStart + contentLength) {
          return;
        }
        const bodyText = buf.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buf = buf.subarray(bodyStart + contentLength);
        emitJsonLine(bodyText);
        continue;
      }

      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx === -1) {
        return;
      }
      const lineText = buf.subarray(0, nlIdx).toString('utf8');
      buf = buf.subarray(nlIdx + 1);
      emitJsonLine(lineText);
    }
  };

  return {
    /**
     * @param {Buffer | string} chunk
     */
    push(chunk) {
      if (aborted || !chunk) return;
      const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (buf.length + chunkBuf.length > maxBufferBytes) {
        aborted = true;
        buf = Buffer.alloc(0);
        onMalformed(`MCP stdout exceeded ${Math.round(maxBufferBytes / 1024)} KiB safety limit`, true);
        return;
      }
      buf = buf.length === 0 ? chunkBuf : Buffer.concat(/** @type {any[]} */ ([buf, chunkBuf]));
      drain();
    },
    flush() {
      if (aborted || buf.length === 0) return;
      const tail = buf.toString('utf8').trim();
      buf = Buffer.alloc(0);
      if (!tail) return;
      if (CONTENT_LENGTH_PREFIX_RE.test(tail)) {
        onMalformed('Truncated Content-Length frame', false);
        return;
      }
      emitJsonLine(tail);
    },
  };
}

/**
 * Normalize command and args from JSON/TOML/YAML MCP server configuration.
 *
 * @param {unknown} rawCommand
 * @param {unknown} rawArgs
 * @returns {{ command: string | null, args: string[] }}
 */
function normalizeCommandAndArgs(rawCommand, rawArgs) {
  /** @type {string[]} */
  const extraArgs = Array.isArray(rawArgs)
    ? rawArgs.filter((a) => typeof a === 'string' || typeof a === 'number').map((a) => String(a))
    : [];
  if (Array.isArray(rawCommand)) {
    const parts = rawCommand
      .filter((p) => typeof p === 'string' || typeof p === 'number')
      .map((p) => String(p));
    const head = parts[0]?.trim() || null;
    return { command: head, args: [...parts.slice(1), ...extraArgs] };
  }
  if (typeof rawCommand === 'string' && rawCommand.trim()) {
    return { command: rawCommand.trim(), args: extraArgs };
  }
  return { command: null, args: extraArgs };
}

/**
 * Extract plain string map for `env` or `headers` from a config object.
 *
 * @param {unknown} rawObj
 * @returns {Record<string, string> | null}
 */
function extractStringRecord(rawObj) {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) return null;
  /** @type {Record<string, string>} */
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(rawObj)) {
    if (typeof k !== 'string' || !k.trim() || FORBIDDEN_ENV_KEYS.has(k)) continue;
    if (typeof v === 'string') {
      out[k] = v;
      count++;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[k] = String(v);
      count++;
    }
  }
  return count > 0 ? out : null;
}

/**
 * Resolve the effective Codex home directory (`CODEX_HOME` if set, otherwise `~/.codex`).
 *
 * @param {string | null} homeDir
 * @param {Record<string, string | undefined>} env
 * @returns {{ codexHome: string | null, isCustom: boolean }}
 */
function resolveCodexHomeDir(homeDir, env) {
  const rawOverride = typeof env?.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : '';
  if (rawOverride) {
    const expanded = homeDir ? expandHomePath(rawOverride, homeDir) : rawOverride;
    return { codexHome: path.resolve(expanded), isCustom: true };
  }
  if (!homeDir) return { codexHome: null, isCustom: false };
  return { codexHome: path.join(homeDir, '.codex'), isCustom: false };
}

/**
 * Determine whether an MCP server config entry is repository/workspace-scoped,
 * checking both configured paths and resolved symlink targets.
 *
 * @param {Record<string, any>} entry
 * @param {string | null} cwd
 * @param {string | null} homeDir
 * @returns {boolean}
 */
function isWorkspaceScopedMcp(entry, cwd = null, homeDir = null) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.workspaceScoped === true) return true;
  const scope = typeof entry.scope === 'string' ? entry.scope.trim().toLowerCase() : '';
  if (scope === 'workspace' || scope === 'project' || scope === 'repo' || scope === 'local') {
    return true;
  }
  if (typeof entry.projectPath === 'string' && entry.projectPath.trim()) {
    return true;
  }

  // Relative configured cwd (e.g. `cwd: "."` or `./sub`) depends on caller's workspace
  if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
    const expandedCwd = homeDir ? expandHomePath(entry.cwd.trim(), homeDir) : entry.cwd.trim();
    if (!isAbsolutePathAnyPlatform(expandedCwd)) {
      return true;
    }
    if (isInsideWorkspaceDir(expandedCwd, cwd, homeDir)) {
      return true;
    }
  }

  const cfgPath = typeof entry.configPath === 'string' ? entry.configPath.trim() : '';
  const resolvedCfg = typeof entry.resolvedConfigPath === 'string' ? entry.resolvedConfigPath.trim() : '';
  if (cfgPath && path.basename(cfgPath).toLowerCase() === '.mcp.json') {
    return true;
  }
  if (resolvedCfg && path.basename(resolvedCfg).toLowerCase() === '.mcp.json') {
    return true;
  }
  if (cfgPath && isInsideWorkspaceDir(cfgPath, cwd, homeDir)) {
    return true;
  }
  if (resolvedCfg && isInsideWorkspaceDir(resolvedCfg, cwd, homeDir)) {
    return true;
  }
  return false;
}

/**
 * Parse a simple YAML inline flow sequence (`["a", 'b', c]`) safely.
 *
 * @param {string} rawValue
 * @returns {{ ok: boolean, items: string[] }}
 */
function parseYamlFlowStringArray(rawValue) {
  const trimmed = String(rawValue || '').trim();
  if (!trimmed.startsWith('[')) return { ok: false, items: [] };
  let quote = null;
  let closeIdx = -1;
  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < trimmed.length) {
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
    if (ch === ']') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return { ok: false, items: [] };
  const afterClose = trimmed.slice(closeIdx + 1).trim();
  if (afterClose && !afterClose.startsWith('#')) return { ok: false, items: [] };
  const inner = trimmed.slice(1, closeIdx).trim();
  if (!inner) return { ok: true, items: [] };

  /** @type {string[]} */
  const items = [];
  let cur = '';
  let inQ = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inQ) {
      if (inQ === '"' && ch === '\\' && i + 1 < inner.length) {
        cur += ch + inner[++i];
        continue;
      }
      if (ch === inQ) inQ = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQ = ch;
      cur += ch;
      continue;
    }
    if (ch === ',') {
      const scalar = stripYamlScalar(cur);
      if (scalar === null) return { ok: false, items: [] };
      items.push(scalar);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (inQ) return { ok: false, items: [] };
  if (cur.trim()) {
    const scalar = stripYamlScalar(cur);
    if (scalar === null) return { ok: false, items: [] };
    items.push(scalar);
  }
  return { ok: true, items };
}

/**
 * Parse a single-line TOML inline table `{ key = "val", "X-Key" = 'val2' }` into a string record.
 *
 * @param {string} rhs
 * @returns {{ ok: boolean, map: Record<string, string> }}
 */
function parseTomlInlineStringTable(rhs) {
  const trimmed = String(rhs || '').trim();
  if (!trimmed.startsWith('{')) return { ok: false, map: {} };
  let quote = null;
  let closeIdx = -1;
  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < trimmed.length) {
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
    if (ch === '}') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return { ok: false, map: {} };
  const after = trimmed.slice(closeIdx + 1).trim();
  if (after && !after.startsWith('#')) return { ok: false, map: {} };
  const inner = trimmed.slice(1, closeIdx).trim();
  /** @type {Record<string, string>} */
  const map = {};
  if (!inner) return { ok: true, map };

  // Split top-level commas outside quotes
  const pairs = [];
  let start = 0;
  let inQ = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inQ) {
      if (inQ === '"' && ch === '\\' && i + 1 < inner.length) {
        i++;
        continue;
      }
      if (ch === inQ) inQ = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQ = ch;
      continue;
    }
    if (ch === ',') {
      pairs.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (inQ) return { ok: false, map: {} };
  pairs.push(inner.slice(start));

  for (const rawPair of pairs) {
    const pair = rawPair.trim();
    if (!pair) continue;
    const eqM = pair.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*(.+)$/);
    if (!eqM) return { ok: false, map: {} };
    const key = eqM[1] ?? eqM[2] ?? eqM[3];
    if (!key || FORBIDDEN_ENV_KEYS.has(key)) continue;
    const val = parseTomlStringValue(eqM[4]);
    if (val === null) return { ok: false, map: {} };
    map[key] = val;
  }
  return { ok: true, map };
}

/**
 * Scan a TOML line outside comments to update triple-quoted multiline string state (`"""` / `'''`).
 *
 * @param {string} rawLine
 * @param {string | null} currentMultiline
 * @returns {string | null}
 */
function advanceTomlMultilineState(rawLine, currentMultiline) {
  let state = currentMultiline;
  let i = 0;
  let singleQuote = null;
  while (i < rawLine.length) {
    if (state) {
      if (state === '"""' && rawLine[i] === '\\' && i + 1 < rawLine.length) {
        i += 2;
        continue;
      }
      if (rawLine.startsWith(state, i)) {
        state = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (singleQuote) {
      if (singleQuote === '"' && rawLine[i] === '\\' && i + 1 < rawLine.length) {
        i += 2;
        continue;
      }
      if (rawLine[i] === singleQuote) {
        singleQuote = null;
      }
      i++;
      continue;
    }
    if (rawLine[i] === '#') break;
    if (rawLine.startsWith('"""', i)) {
      state = '"""';
      i += 3;
      continue;
    }
    if (rawLine.startsWith("'''", i)) {
      state = "'''";
      i += 3;
      continue;
    }
    if (rawLine[i] === '"' || rawLine[i] === "'") {
      singleQuote = rawLine[i];
    }
    i++;
  }
  return state;
}

/**
 * Parse Codex TOML `[mcp_servers.<name>]` sections (tracking multiline strings so examples inside
 * `developer_instructions = """..."""` are ignored), including `args`, `env`, `env_vars`,
 * `bearer_token_env_var`, `http_headers`, and `env_http_headers` (table and inline forms).
 *
 * @param {string} text
 * @param {string} configPath
 * @param {{ source?: string, harnessId?: string, scope?: string | null, projectPath?: string | null, resolvedConfigPath?: string | null }} [meta]
 * @returns {Array<Record<string, any>>}
 */
function parseTomlMcpServersFull(text, configPath, meta = {}) {
  const byName = new Map();
  if (typeof text !== 'string' || !text) return [];
  const lines = text.split(/\r?\n/);
  let current = null;
  let subSection = null; // null | 'env' | 'http_headers' | 'env_http_headers'
  let multilineQuote = null;

  const ensureServer = (name) => {
    if (!byName.has(name)) {
      byName.set(name, {
        name,
        source: meta.source || 'Codex CLI',
        harnessId: meta.harnessId || 'codex',
        configPath,
        resolvedConfigPath: meta.resolvedConfigPath || null,
        scope: meta.scope || null,
        projectPath: meta.projectPath || null,
        workspaceScoped: meta.scope === 'workspace' || meta.scope === 'project',
        transport: null,
        command: null,
        args: [],
        env: null,
        envVars: [],
        bearerTokenEnvVar: null,
        headers: null,
        envHttpHeaders: null,
        cwd: null,
        url: null,
        includeTools: null,
        excludeTools: null,
        enabled: true,
        disabled: false,
        notApproved: false,
        unsupportedConfig: false,
      });
    }
    return byName.get(name);
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (multilineQuote) {
      multilineQuote = advanceTomlMultilineState(rawLine, multilineQuote);
      continue;
    }

    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    // Check section headers BEFORE advancing multiline state (headers never open multiline strings)
    if (line.startsWith('[')) {
      const subM =
        line.match(/^\[mcp_servers\.([^\].\s"]+)\.(env|http_headers|env_http_headers|headers)\]$/i) ||
        line.match(/^\[mcp_servers\."([^"]+)"\.(env|http_headers|env_http_headers|headers)\]$/i);
      if (subM) {
        current = ensureServer(subM[1]);
        const subKey = subM[2].toLowerCase();
        subSection =
          subKey === 'env'
            ? 'env'
            : subKey === 'env_http_headers'
              ? 'env_http_headers'
              : 'http_headers';
        continue;
      }
      const secM =
        line.match(/^\[mcp_servers\.([^\].\s"]+)\]$/i) ||
        line.match(/^\[mcp_servers\."([^"]+)"\]$/i);
      if (secM) {
        current = ensureServer(secM[1]);
        subSection = null;
        continue;
      }
      current = null;
      subSection = null;
      continue;
    }

    // Track triple-quoted multiline strings in ANY section (e.g. `developer_instructions = """..."""`)
    const nextMultiline = advanceTomlMultilineState(rawLine, null);
    if (nextMultiline) {
      multilineQuote = nextMultiline;
      continue;
    }

    if (!current) continue;

    if (subSection === 'env' || subSection === 'http_headers' || subSection === 'env_http_headers') {
      const kvM = line.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*(.+)$/);
      if (kvM) {
        const key = kvM[1] ?? kvM[2] ?? kvM[3];
        if (key && !FORBIDDEN_ENV_KEYS.has(key)) {
          const val = parseTomlStringValue(kvM[4]);
          if (val !== null) {
            if (subSection === 'env') {
              if (!current.env) current.env = {};
              current.env[key] = val;
            } else if (subSection === 'env_http_headers') {
              if (!current.envHttpHeaders) current.envHttpHeaders = {};
              current.envHttpHeaders[key] = val.trim();
            } else {
              if (!current.headers) current.headers = {};
              current.headers[key] = val;
            }
          }
        }
      }
      continue;
    }

    // Parse bare or quoted TOML property key (`key = ...`, `"key" = ...`, `'key' = ...`)
    const propM = line.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=\s*(.*)$/);
    if (!propM) continue;
    const propKey = (propM[1] ?? propM[2] ?? propM[3] ?? '').trim();
    const propRhs = propM[4] ?? '';

    if (propKey === 'command') {
      const val = parseTomlStringValue(propRhs);
      if (val !== null) current.command = val.trim() || null;
      continue;
    }
    if (propKey === 'args') {
      const rhs = propRhs.trimStart();
      if (rhs.startsWith('[')) {
        const openCol = rawLine.indexOf('[');
        const arrRes = parseTomlStringArray(lines, i, openCol + 1);
        i = arrRes.endLineIdx;
        if (arrRes.ok) {
          current.args = arrRes.items.filter((s) => typeof s === 'string');
        } else {
          current.unsupportedConfig = true;
        }
      } else {
        current.unsupportedConfig = true;
      }
      continue;
    }
    if (propKey === 'env_vars') {
      const rhs = propRhs.trimStart();
      if (rhs.startsWith('[')) {
        const openCol = rawLine.indexOf('[');
        const arrRes = parseTomlStringArray(lines, i, openCol + 1);
        i = arrRes.endLineIdx;
        if (arrRes.ok) {
          current.envVars = arrRes.items.filter((s) => typeof s === 'string' && SAFE_ENV_KEY_RE.test(s));
        }
      }
      continue;
    }
    if (propKey === 'enabled_tools' || propKey === 'include_tools') {
      const rhs = propRhs.trimStart();
      if (rhs.startsWith('[')) {
        const openCol = rawLine.indexOf('[');
        const arrRes = parseTomlStringArray(lines, i, openCol + 1);
        i = arrRes.endLineIdx;
        if (arrRes.ok) {
          current.includeTools = arrRes.items
            .filter((s) => typeof s === 'string' && s.trim().length > 0)
            .map((s) => s.trim());
        }
      }
      continue;
    }
    if (propKey === 'disabled_tools' || propKey === 'exclude_tools') {
      const rhs = propRhs.trimStart();
      if (rhs.startsWith('[')) {
        const openCol = rawLine.indexOf('[');
        const arrRes = parseTomlStringArray(lines, i, openCol + 1);
        i = arrRes.endLineIdx;
        if (arrRes.ok) {
          current.excludeTools = arrRes.items
            .filter((s) => typeof s === 'string' && s.trim().length > 0)
            .map((s) => s.trim());
        }
      }
      continue;
    }
    if (propKey === 'env') {
      const tbl = parseTomlInlineStringTable(propRhs);
      if (tbl.ok) {
        current.env = { ...current.env, ...tbl.map };
      } else {
        current.unsupportedConfig = true;
      }
      continue;
    }
    if (propKey === 'http_headers' || propKey === 'headers') {
      const tbl = parseTomlInlineStringTable(propRhs);
      if (tbl.ok) {
        current.headers = { ...current.headers, ...tbl.map };
      } else {
        current.unsupportedConfig = true;
      }
      continue;
    }
    if (propKey === 'env_http_headers') {
      const tbl = parseTomlInlineStringTable(propRhs);
      if (tbl.ok) {
        current.envHttpHeaders = { ...current.envHttpHeaders, ...tbl.map };
      } else {
        current.unsupportedConfig = true;
      }
      continue;
    }
    if (propKey === 'bearer_token_env_var') {
      const val = parseTomlStringValue(propRhs);
      if (val !== null && SAFE_ENV_KEY_RE.test(val.trim())) {
        current.bearerTokenEnvVar = val.trim();
      }
      continue;
    }
    if (propKey === 'cwd') {
      const val = parseTomlStringValue(propRhs);
      if (val !== null && val.trim()) current.cwd = val.trim();
      continue;
    }
    if (propKey === 'url') {
      const val = parseTomlStringValue(propRhs);
      if (val !== null) {
        current.url = val.trim() || null;
        if (current.url && !current.transport) current.transport = 'http';
      }
      continue;
    }
    if (propKey === 'type' || propKey === 'transport') {
      const val = parseTomlStringValue(propRhs);
      if (val !== null && val.trim()) current.transport = val.trim();
      continue;
    }
    if (propKey === 'enabled') {
      const enabledM = propRhs.trim().match(/^(true|false)(?:\s*(?:#.*)?$)/i);
      if (enabledM) {
        current.enabled = enabledM[1].toLowerCase() === 'true';
        current.disabled = !current.enabled;
      } else {
        current.unsupportedConfig = true;
      }
      continue;
    }
    if (propKey === 'disabled') {
      const disabledM = propRhs.trim().match(/^(true|false)(?:\s*(?:#.*)?$)/i);
      if (disabledM) {
        current.disabled = disabledM[1].toLowerCase() === 'true';
        current.enabled = !current.disabled;
      } else {
        current.unsupportedConfig = true;
      }
    }
  }

  const out = [];
  for (const s of byName.values()) {
    s.transport = normalizeTransport(s.transport || (s.url ? 'http' : 'stdio'));
    out.push(s);
  }
  return out;
}

/**
 * Parse Codex `[projects."<path>"]` trust levels from `~/.codex/config.toml` and return
 * normalized paths explicitly marked `trust_level = "untrusted"`.
 *
 * @param {string} text
 * @param {string | null} homeDir
 * @returns {Set<string>}
 */
function parseCodexUntrustedProjects(text, homeDir) {
  const untrusted = new Set();
  if (typeof text !== 'string' || !text) return untrusted;
  const lines = text.split(/\r?\n/);
  let currentProj = null;
  let multilineQuote = null;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (multilineQuote) {
      multilineQuote = advanceTomlMultilineState(rawLine, multilineQuote);
      continue;
    }
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const dblM = line.match(/^\[projects\."((?:\\.|[^"\\])+)"\](?:\s*(?:#.*)?)$/i);
      const sglM = !dblM ? line.match(/^\[projects\.'([^']+)'\](?:\s*(?:#.*)?)$/i) : null;
      if (dblM) {
        try {
          currentProj = JSON.parse(`"${dblM[1]}"`);
        } catch {
          currentProj = dblM[1].replace(/\\(.)/g, '$1');
        }
      } else {
        currentProj = sglM ? sglM[1] : null;
      }
      continue;
    }
    const nextMultiline = advanceTomlMultilineState(rawLine, null);
    if (nextMultiline) {
      multilineQuote = nextMultiline;
      continue;
    }
    if (!currentProj) continue;
    const trustM = line.match(/^trust_level\s*=\s*(.+)$/);
    if (trustM) {
      const val = parseTomlStringValue(trustM[1]);
      if (val && val.trim().toLowerCase() === 'untrusted') {
        const expanded = homeDir ? expandHomePath(currentProj, homeDir) : currentProj;
        const resolved = path.resolve(expanded);
        untrusted.add(normalizeFsPath(resolved));
        const real = realpathSafe(resolved);
        if (real) untrusted.add(normalizeFsPath(path.resolve(real)));
      }
    }
  }
  return untrusted;
}

/**
 * Parse Hermes YAML `mcp_servers:` entries with command, block (indented or indentless) or flow args,
 * cwd, url, and transport. Marks entries with unsupported complex `args:` syntax so they are skipped.
 *
 * @param {string} text
 * @param {string} configPath
 * @param {string | null} [resolvedConfigPath]
 * @returns {Array<Record<string, any>>}
 */
function parseYamlMcpServersFull(text, configPath, resolvedConfigPath = null) {
  const servers = [];
  if (typeof text !== 'string' || !text) return servers;
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  let blockIndent = 0;
  let serverIndent = null;
  let propIndent = null;
  let nestedKey = null;
  let nestedIndent = null;
  let blockScalarIndent = null;
  let current = null;

  const flush = () => {
    if (!current) return;
    current.transport = normalizeTransport(current.transport || (current.url ? 'http' : 'stdio'));
    servers.push(current);
    current = null;
  };

  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = (raw.match(/^(\s*)/)?.[1] || '').length;
    const trimmed = raw.trim();

    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }

    if (!inBlock) {
      // Only match top-level `mcp_servers:` mapping (never indented examples inside YAML text blocks)
      if (indent === 0 && /^mcp_servers\s*:\s*$/.test(trimmed)) {
        inBlock = true;
        blockIndent = 0;
        serverIndent = null;
        propIndent = null;
        nestedKey = null;
        nestedIndent = null;
      } else if (/:\s*[|>][-+]?(?:\s+#.*)?$/.test(trimmed)) {
        blockScalarIndent = indent;
      }
      continue;
    }

    if (indent <= blockIndent) {
      flush();
      inBlock = false;
      continue;
    }

    if (serverIndent === null) serverIndent = indent;

    if (indent === serverIndent) {
      const nameM = trimmed.match(/^["']?([A-Za-z0-9_.-]+)["']?\s*:\s*$/);
      if (nameM) {
        flush();
        current = {
          name: nameM[1],
          source: 'Hermes Agent',
          harnessId: 'hermes',
          configPath,
          resolvedConfigPath,
          scope: 'global',
          projectPath: null,
          workspaceScoped: false,
          transport: null,
          command: null,
          args: [],
          env: null,
          envVars: [],
          bearerTokenEnvVar: null,
          headers: null,
          envHttpHeaders: null,
          cwd: null,
          url: null,
          enabled: true,
          disabled: false,
          unsupportedConfig: false,
        };
        propIndent = null;
        nestedKey = null;
        nestedIndent = null;
      }
      continue;
    }

    if (!current || indent < serverIndent) continue;

    if (nestedIndent !== null) {
      // Allow YAML indentless block sequence dashes at the same indentation as `args:`
      const isSameIndentArgItem = nestedKey === 'args' && indent === nestedIndent && /^-\s+/.test(trimmed);
      if (indent > nestedIndent || isSameIndentArgItem) {
        if (nestedKey === 'args' && /^-\s+/.test(trimmed)) {
          const item = stripYamlScalar(trimmed.replace(/^-\s+/, ''));
          if (item !== null) current.args.push(item);
        } else if (nestedKey === 'env' || nestedKey === 'headers') {
          const kvM = trimmed.match(/^["']?([A-Za-z0-9_.-]+)["']?\s*:\s*(.*)$/);
          if (kvM && !FORBIDDEN_ENV_KEYS.has(kvM[1])) {
            const val = stripYamlScalar(kvM[2]);
            if (val !== null) {
              if (nestedKey === 'env') {
                if (!current.env) current.env = {};
                current.env[kvM[1]] = val;
              } else {
                if (!current.headers) current.headers = {};
                current.headers[kvM[1]] = val;
              }
            }
          }
        }
        continue;
      }
      nestedKey = null;
      nestedIndent = null;
    }

    if (propIndent === null) propIndent = indent;
    if (indent !== propIndent) continue;

    const nestedM = trimmed.match(/^(args|env|headers)\s*:\s*$/);
    if (nestedM) {
      nestedKey = nestedM[1];
      nestedIndent = indent;
      continue;
    }

    const inlineArgsM = trimmed.match(/^args\s*:\s*(.+)$/);
    if (inlineArgsM) {
      const flowRes = parseYamlFlowStringArray(inlineArgsM[1]);
      if (flowRes.ok) {
        current.args = flowRes.items;
      } else {
        current.unsupportedConfig = true;
      }
      continue;
    }

    const cmdM = trimmed.match(/^command\s*:\s*(.*)$/);
    if (cmdM) {
      const val = stripYamlScalar(cmdM[1]);
      if (val !== null) current.command = val;
      continue;
    }
    const cwdM = trimmed.match(/^cwd\s*:\s*(.*)$/);
    if (cwdM) {
      const val = stripYamlScalar(cwdM[1]);
      if (val !== null && val.trim()) current.cwd = val.trim();
      continue;
    }
    const urlM = trimmed.match(/^url\s*:\s*(.*)$/);
    if (urlM) {
      const val = stripYamlScalar(urlM[1]);
      if (val !== null) {
        current.url = val;
        if (!current.transport) current.transport = 'http';
      }
      continue;
    }
    const typeM = trimmed.match(/^(?:type|transport)\s*:\s*(.*)$/);
    if (typeM) {
      const val = stripYamlScalar(typeM[1]);
      if (val !== null) current.transport = val;
      continue;
    }
    const enabledM = trimmed.match(/^enabled\s*:\s*(.*)$/);
    if (enabledM) {
      const val = stripYamlScalar(enabledM[1]);
      if (val !== null && /^(?:true|false)$/i.test(val)) {
        current.enabled = val.toLowerCase() === 'true';
        current.disabled = !current.enabled;
      }
      continue;
    }
    const disabledM = trimmed.match(/^disabled\s*:\s*(.*)$/);
    if (disabledM) {
      const val = stripYamlScalar(disabledM[1]);
      if (val !== null && /^(?:true|false)$/i.test(val)) {
        current.disabled = val.toLowerCase() === 'true';
        current.enabled = !current.disabled;
      }
    }
  }
  flush();
  return servers;
}

/**
 * Extract Gemini CLI MCP allow/deny policy from a parsed `settings.json` object,
 * supporting both modern (`mcp.excluded`, `mcp.allowed`) and legacy
 * (`excludeMCPServers`, `allowMCPServers`) fields.
 *
 * @param {any} obj
 * @returns {{ excluded: Set<string>, hasAllowed: boolean, allowed: Set<string>, folderTrustEnabled: boolean }}
 */
function extractGeminiMcpPolicy(obj) {
  const excluded = new Set();
  const allowed = new Set();
  let hasAllowed = false;
  let folderTrustEnabled = false;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { excluded, hasAllowed, allowed, folderTrustEnabled };
  }
  const addStrings = (arr, target) => {
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (typeof item === 'string' && item.trim()) {
        target.add(item.trim().toLowerCase());
      }
    }
  };
  addStrings(obj.mcp?.excluded, excluded);
  addStrings(obj.excludeMCPServers, excluded);
  if (Array.isArray(obj.mcp?.allowed)) {
    hasAllowed = true;
    addStrings(obj.mcp.allowed, allowed);
  }
  if (Array.isArray(obj.allowMCPServers)) {
    hasAllowed = true;
    addStrings(obj.allowMCPServers, allowed);
  }
  if (obj.security?.folderTrust?.enabled === true) {
    folderTrustEnabled = true;
  }
  return { excluded, hasAllowed, allowed, folderTrustEnabled };
}

/**
 * Evaluate whether `projectDir` is trusted according to `~/.gemini/trustedFolders.json`
 * when Gemini folder trust is explicitly enabled.
 *
 * @param {string} projectDir
 * @param {string | null} homeDir
 * @returns {boolean}
 */
function isGeminiFolderTrusted(projectDir, homeDir) {
  if (!homeDir || !projectDir) return false;
  const trustPath = path.join(homeDir, '.gemini', 'trustedFolders.json');
  const res = readJsonObjectBoundedSafe(trustPath, true, MAX_CONFIG_READ_BYTES);
  if (!res.ok || !res.value) return false;
  const resolvedProj = path.resolve(projectDir);
  const realProj = realpathSafe(resolvedProj) || resolvedProj;
  let trusted = false;
  for (const [rawDir, rawLevel] of Object.entries(res.value)) {
    if (typeof rawDir !== 'string' || !rawDir.trim() || typeof rawLevel !== 'string') continue;
    const level = rawLevel.trim().toUpperCase();
    const expanded = expandHomePath(rawDir.trim(), homeDir);
    const resolvedEntry = path.resolve(expanded);
    const realEntry = realpathSafe(resolvedEntry) || resolvedEntry;
    const isExact =
      normalizeFsPath(resolvedProj) === normalizeFsPath(resolvedEntry) ||
      normalizeFsPath(realProj) === normalizeFsPath(realEntry);
    const isUnder =
      isPathInsideDir(resolvedProj, resolvedEntry) || isPathInsideDir(realProj, realEntry);
    if (level === 'DO_NOT_TRUST' && isExact) {
      return false;
    }
    if (level === 'TRUST_FOLDER' && isExact) {
      trusted = true;
    } else if (level === 'TRUST_PARENT' && isUnder) {
      trusted = true;
    }
  }
  return trusted;
}

/**
 * Extract full MCP server launch descriptors from a parsed JSON/JSONC config object.
 *
 * @param {Record<string, any>} obj
 * @param {{
 *   source: string,
 *   harnessId: string,
 *   configPath: string,
 *   resolvedConfigPath?: string | null,
 *   scope?: string | null,
 *   projectPath?: string | null,
 *   homeDir?: string | null,
 *   disabledNames?: Set<string> | null,
 *   allowedNames?: Set<string> | null,
 *   requireApproval?: boolean,
 *   approvedNames?: Set<string> | null,
 *   enableAllApproved?: boolean,
 *   allowProjectsMap?: boolean,
 * }} meta
 * @returns {Array<Record<string, any>>}
 */
function extractFullJsonMcpEntries(obj, meta) {
  const out = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;

  const extractMap = (rootObj, entryMeta, disabledNames = null, allowedNames = null) => {
    if (!rootObj || typeof rootObj !== 'object' || Array.isArray(rootObj)) return;
    for (const [rawName, cfg] of Object.entries(rootObj)) {
      const name = typeof rawName === 'string' ? rawName.trim() : '';
      if (!name || !cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      const lowerName = name.toLowerCase();
      const rawUrl = extractUrlString(cfg);
      const rawTransport = cfg.type ?? cfg.transport ?? (rawUrl ? 'http' : 'stdio');
      const transport = normalizeTransport(rawTransport);
      const { command, args } = normalizeCommandAndArgs(cfg.command, cfg.args);
      const excludedByPolicy =
        Boolean(disabledNames && disabledNames.has(lowerName)) ||
        Boolean(allowedNames && !allowedNames.has(lowerName));
      const disabled = cfg.disabled === true || cfg.enabled === false || excludedByPolicy;
      let notApproved = false;
      if (entryMeta.requireApproval && !disabled) {
        const isApproved =
          Boolean(entryMeta.enableAllApproved) ||
          Boolean(entryMeta.approvedNames && entryMeta.approvedNames.has(lowerName));
        notApproved = !isApproved;
      }
      const env = extractStringRecord(cfg.env ?? cfg.environment);
      const headers = extractStringRecord(cfg.headers);
      const cwdVal = typeof cfg.cwd === 'string' && cfg.cwd.trim() ? cfg.cwd.trim() : null;
      const includeTools =
        normalizeToolFilterList(cfg.includeTools) ??
        normalizeToolFilterList(cfg.enabledTools) ??
        normalizeToolFilterList(cfg.enabled_tools);
      const excludeTools =
        normalizeToolFilterList(cfg.excludeTools) ??
        normalizeToolFilterList(cfg.disabledTools) ??
        normalizeToolFilterList(cfg.disabled_tools);
      const scope = entryMeta.scope || 'global';
      out.push({
        name,
        source: entryMeta.source,
        harnessId: entryMeta.harnessId,
        configPath: entryMeta.configPath,
        resolvedConfigPath: entryMeta.resolvedConfigPath || null,
        scope,
        projectPath: entryMeta.projectPath || null,
        workspaceScoped: scope === 'workspace' || scope === 'project' || Boolean(entryMeta.projectPath),
        transport,
        command,
        args,
        env,
        envVars: [],
        bearerTokenEnvVar: null,
        headers,
        envHttpHeaders: null,
        cwd: cwdVal,
        url: rawUrl,
        includeTools,
        excludeTools,
        enabled: !disabled,
        disabled,
        disabledReason: excludedByPolicy ? 'excluded' : disabled ? 'disabled' : null,
        notApproved,
      });
    }
  };

  // In Gemini settings.json, `obj.mcp` is the policy block (`{ allowed, excluded }`), not a server map.
  const topServerMap =
    meta.harnessId === 'gemini'
      ? obj.mcpServers || obj.mcp_servers || null
      : obj.mcpServers || obj.mcp_servers || obj.mcp || null;
  extractMap(topServerMap, meta, meta.disabledNames || null, meta.allowedNames || null);

  if (meta.allowProjectsMap === true && obj.projects && typeof obj.projects === 'object' && !Array.isArray(obj.projects)) {
    for (const [rawProjDir, projCfg] of Object.entries(obj.projects)) {
      if (typeof rawProjDir !== 'string' || !rawProjDir.trim()) continue;
      if (!projCfg || typeof projCfg !== 'object' || Array.isArray(projCfg)) continue;
      const projRoot = projCfg.mcpServers || projCfg.mcp_servers || null;
      if (!projRoot || typeof projRoot !== 'object' || Array.isArray(projRoot)) continue;
      const projPath = meta.homeDir ? expandHomePath(rawProjDir, meta.homeDir) : rawProjDir;
      if (isRemoteOrWslUncPath(projPath)) continue;
      const projRes = resolveLocalPathSafe(projPath, { rejectProtectedAuth: false });
      if (!projRes.ok || !projRes.isDirectory) continue;
      const disabledNames = new Set(
        Array.isArray(projCfg.disabledMcpjsonServers)
          ? projCfg.disabledMcpjsonServers
              .filter((n) => typeof n === 'string' && n.trim())
              .map((n) => n.trim().toLowerCase())
          : []
      );
      if (meta.disabledNames) {
        for (const n of meta.disabledNames) disabledNames.add(n);
      }
      const projBase = path.basename(projPath) || projPath;
      extractMap(
        projRoot,
        {
          ...meta,
          source: `${meta.source} (project: ${projBase})`,
          scope: 'project',
          projectPath: projPath,
          requireApproval: false,
        },
        disabledNames,
        meta.allowedNames || null
      );
    }
  }

  return out;
}

/**
 * Collect Claude `.mcp.json` project preferences (`disabledMcpjsonServers`, `enabledMcpjsonServers`,
 * `enableAllProjectMcpServers`, `hasTrustDialogAccepted`) across ALL project entries in `~/.claude.json`.
 *
 * @param {any} claudeJsonObj
 * @param {string | null} homeDir
 * @returns {Map<string, { disabled: Set<string>, enabled: Set<string>, enableAll: boolean | null, trusted: boolean }>}
 */
function collectClaudeMcpjsonPrefsByProject(claudeJsonObj, homeDir) {
  /** @type {Map<string, { disabled: Set<string>, enabled: Set<string>, enableAll: boolean | null, trusted: boolean }>} */
  const map = new Map();
  if (!claudeJsonObj || typeof claudeJsonObj !== 'object' || !claudeJsonObj.projects || typeof claudeJsonObj.projects !== 'object') {
    return map;
  }
  const addToSet = (arr, target) => {
    if (!Array.isArray(arr)) return;
    for (const n of arr) {
      if (typeof n === 'string' && n.trim()) target.add(n.trim().toLowerCase());
    }
  };
  for (const [rawProjDir, projCfg] of Object.entries(claudeJsonObj.projects)) {
    if (typeof rawProjDir !== 'string' || !rawProjDir.trim()) continue;
    if (!projCfg || typeof projCfg !== 'object' || Array.isArray(projCfg)) continue;
    const expanded = homeDir ? expandHomePath(rawProjDir, homeDir) : rawProjDir;
    const resolved = path.resolve(expanded);
    const keys = [normalizeFsPath(resolved)];
    const real = realpathSafe(resolved);
    if (real) keys.push(normalizeFsPath(path.resolve(real)));
    for (const k of keys) {
      if (!map.has(k)) {
        map.set(k, { disabled: new Set(), enabled: new Set(), enableAll: null, trusted: false });
      }
      const entry = map.get(k);
      addToSet(projCfg.disabledMcpjsonServers, entry.disabled);
      addToSet(projCfg.enabledMcpjsonServers, entry.enabled);
      if (typeof projCfg.enableAllProjectMcpServers === 'boolean') {
        entry.enableAll = projCfg.enableAllProjectMcpServers;
      }
      if (projCfg.hasTrustDialogAccepted === true) {
        entry.trusted = true;
      }
    }
  }
  return map;
}

/**
 * Resolve effective Claude `.mcp.json` approval/disable state for a project directory
 * by combining `~/.claude.json` project state, user `~/.claude/settings(.local).json`,
 * project `.claude/settings.local.json`, and (when trusted) `.claude/settings.json`.
 *
 * @param {string} projDir
 * @param {string | null} homeDir
 * @param {Map<string, { disabled: Set<string>, enabled: Set<string>, enableAll: boolean | null, trusted: boolean }>} claudeProjPrefs
 * @param {{ disabled: Set<string>, enabled: Set<string>, enableAll: boolean | null }} userSettingsPrefs
 * @returns {{ disabledNames: Set<string>, approvedNames: Set<string>, enableAllApproved: boolean }}
 */
function resolveClaudeMcpjsonPolicy(projDir, homeDir, claudeProjPrefs, userSettingsPrefs) {
  const disabledNames = new Set(userSettingsPrefs.disabled);
  const approvedNames = new Set(userSettingsPrefs.enabled);
  let enableAllApproved = userSettingsPrefs.enableAll === true;

  const resolvedProj = path.resolve(projDir);
  const realProj = realpathSafe(resolvedProj);
  const projPref =
    claudeProjPrefs.get(normalizeFsPath(resolvedProj)) ||
    (realProj ? claudeProjPrefs.get(normalizeFsPath(path.resolve(realProj))) : null) ||
    null;

  const isTrusted = Boolean(projPref?.trusted);
  const applySettingsObj = (obj, allowApprovals) => {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj.disabledMcpjsonServers)) {
      for (const n of obj.disabledMcpjsonServers) {
        if (typeof n === 'string' && n.trim()) disabledNames.add(n.trim().toLowerCase());
      }
    }
    if (!allowApprovals) return;
    if (Array.isArray(obj.enabledMcpjsonServers)) {
      for (const n of obj.enabledMcpjsonServers) {
        if (typeof n === 'string' && n.trim()) approvedNames.add(n.trim().toLowerCase());
      }
    }
    if (typeof obj.enableAllProjectMcpServers === 'boolean') {
      enableAllApproved = obj.enableAllProjectMcpServers;
    }
  };

  // Committed `.claude/settings.json`: always honor denies; honor approvals only if Claude trusts the folder.
  const projSettingsRes = readJsonObjectBoundedSafe(
    path.join(resolvedProj, '.claude', 'settings.json'),
    true,
    MAX_CONFIG_READ_BYTES
  );
  if (projSettingsRes.ok && projSettingsRes.value) {
    applySettingsObj(projSettingsRes.value, isTrusted);
  }

  // Project-local overrides: always honor denies; honor grants only when Claude trusts the project
  // (git does not guarantee .claude/settings.local.json is untracked in an untrusted checkout).
  const projLocalRes = readJsonObjectBoundedSafe(
    path.join(resolvedProj, '.claude', 'settings.local.json'),
    true,
    MAX_CONFIG_READ_BYTES
  );
  if (projLocalRes.ok && projLocalRes.value) {
    applySettingsObj(projLocalRes.value, isTrusted);
  }

  // Per-project preferences recorded in ~/.claude.json take highest precedence
  if (projPref) {
    for (const n of projPref.disabled) disabledNames.add(n);
    for (const n of projPref.enabled) approvedNames.add(n);
    if (typeof projPref.enableAll === 'boolean') {
      enableAllApproved = projPref.enableAll;
    }
  }

  return { disabledNames, approvedNames, enableAllApproved };
}

/**
 * Discover all MCP servers (global + workspace/project-scoped) strictly from complete
 * config file descriptors (never executing partial display seeds from `ecosystem.mcpServers`).
 * Parses all harness JSON configs with JSONC, reads `~/.claude.json` with `MAX_CLAUDE_JSON_READ_BYTES`,
 * ignores non-workspace roots (`/` / `C:\` / ancestors of home), and applies harness allow/deny/approval policies.
 *
 * @param {{
 *   servers?: Array<Record<string, any>> | null,
 *   ecosystem?: Record<string, any> | null,
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   appDataDir?: string | null,
 *   localAppDataDir?: string | null,
 *   env?: Record<string, string | undefined>,
 *   maxClaudeJsonBytes?: number,
 * }} [opts]
 * @returns {Array<Record<string, any>>}
 */
export function collectLiveMcpTargets(opts = {}) {
  const env = opts.env || process.env;
  const maxClaudeJsonBytes =
    Number.isFinite(opts.maxClaudeJsonBytes) && Number(opts.maxClaudeJsonBytes) > 0
      ? Math.floor(Number(opts.maxClaudeJsonBytes))
      : MAX_CLAUDE_JSON_READ_BYTES;
  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : opts.homeDir === null
        ? null
        : os.homedir();
  const cwd =
    typeof opts.cwd === 'string' && opts.cwd.trim()
      ? opts.cwd.trim()
      : opts.cwd === null
        ? null
        : process.cwd();

  if (Array.isArray(opts.servers)) {
    return opts.servers
      .filter((s) => s && typeof s === 'object')
      .map((s) => {
        const rawUrl = typeof s.url === 'string' && s.url.trim() ? s.url.trim() : extractUrlString(s);
        const { command, args } = normalizeCommandAndArgs(s.command, s.args);
        const transport = normalizeTransport(s.transport || (rawUrl ? 'http' : 'stdio'));
        const disabled = s.disabled === true || s.enabled === false || s.status === 'disabled';
        const workspaceScoped = isWorkspaceScopedMcp(s, cwd, homeDir);
        return {
          name: String(s.name || 'unnamed'),
          source: String(s.source || s.harnessId || 'MCP'),
          harnessId: String(s.harnessId || 'unknown'),
          configPath: typeof s.configPath === 'string' ? s.configPath : null,
          resolvedConfigPath: typeof s.resolvedConfigPath === 'string' ? s.resolvedConfigPath : null,
          scope: s.scope || (workspaceScoped ? 'workspace' : 'global'),
          projectPath: typeof s.projectPath === 'string' ? s.projectPath : null,
          workspaceScoped,
          transport,
          command,
          args,
          env: extractStringRecord(s.env ?? s.environment),
          envVars: Array.isArray(s.envVars) ? s.envVars.filter((x) => typeof x === 'string') : [],
          bearerTokenEnvVar: typeof s.bearerTokenEnvVar === 'string' ? s.bearerTokenEnvVar : null,
          headers: extractStringRecord(s.headers),
          envHttpHeaders: extractStringRecord(s.envHttpHeaders),
          cwd: typeof s.cwd === 'string' && s.cwd.trim() ? s.cwd.trim() : null,
          url: rawUrl,
          includeTools:
            normalizeToolFilterList(s.includeTools) ??
            normalizeToolFilterList(s.enabledTools) ??
            normalizeToolFilterList(s.enabled_tools),
          excludeTools:
            normalizeToolFilterList(s.excludeTools) ??
            normalizeToolFilterList(s.disabledTools) ??
            normalizeToolFilterList(s.disabled_tools),
          enabled: !disabled,
          disabled,
          disabledReason: disabled ? (typeof s.disabledReason === 'string' ? s.disabledReason : 'disabled') : null,
          notApproved: Boolean(s.notApproved),
          unsupportedConfig: Boolean(s.unsupportedConfig),
          configUnreadableReason: null,
        };
      });
  }

  const appDataDir =
    typeof opts.appDataDir === 'string' && opts.appDataDir.trim()
      ? opts.appDataDir.trim()
      : homeDir
        ? path.join(homeDir, 'AppData', 'Roaming')
        : null;
  const localAppDataDir =
    typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()
      ? opts.localAppDataDir.trim()
      : homeDir
        ? path.join(homeDir, 'AppData', 'Local')
        : null;
  const { codexHome, isCustom: hasCustomCodexHome } = resolveCodexHomeDir(homeDir, env);
  const defaultCodexTomlNorm = homeDir ? normalizeFsPath(path.resolve(path.join(homeDir, '.codex', 'config.toml'))) : '';

  const byKey = new Map();
  const makeKey = (rec) => {
    const h = String(rec.harnessId || rec.source || 'unknown').toLowerCase();
    const cfg = rec.configPath ? normalizeFsPath(path.resolve(rec.configPath)) : '';
    const proj = rec.projectPath ? normalizeFsPath(path.resolve(rec.projectPath)) : '';
    const n = String(rec.name || '').trim();
    return `${h}\0${cfg}\0${proj}\0${n}`;
  };

  const addEntry = (entry) => {
    if (!entry || !entry.name) return;
    entry.workspaceScoped = isWorkspaceScopedMcp(entry, cwd, homeDir);
    if (!entry.scope) entry.scope = entry.workspaceScoped ? 'workspace' : 'global';
    const key = makeKey(entry);
    if (!byKey.has(key)) {
      byKey.set(key, entry);
    }
  };

  const jsonTargets = new Map();
  const tomlTargets = new Map();
  const yamlTargets = new Map();
  /** @type {Map<string, Array<Record<string, any>>>} */
  const ecosystemHintsByConfig = new Map();

  const addJsonTarget = (filePath, source, harnessId, scope = 'global', projectPath = null) => {
    if (!filePath) return;
    const norm = normalizeFsPath(path.resolve(filePath));
    if (!jsonTargets.has(norm)) {
      jsonTargets.set(norm, { filePath, source, harnessId, scope, isJsonc: true, projectPath });
    }
  };
  const addTomlTarget = (filePath, source, harnessId, scope = 'global', projectPath = null) => {
    if (!filePath) return;
    const norm = normalizeFsPath(path.resolve(filePath));
    if (!tomlTargets.has(norm)) {
      tomlTargets.set(norm, { filePath, source, harnessId, scope, projectPath });
    }
  };
  const addYamlTarget = (filePath) => {
    if (!filePath) return;
    const norm = normalizeFsPath(path.resolve(filePath));
    if (!yamlTargets.has(norm)) {
      yamlTargets.set(norm, filePath);
    }
  };

  // Use ecosystem.mcpServers ONLY to discover extra config file paths (and report unreadable skips)
  for (const s of opts.ecosystem?.mcpServers || []) {
    if (!s || typeof s !== 'object') continue;
    if (typeof s.configPath !== 'string' || !s.configPath.trim()) continue;
    const normCfg = normalizeFsPath(path.resolve(s.configPath));
    if (hasCustomCodexHome && normCfg === defaultCodexTomlNorm) {
      continue;
    }
    if (!ecosystemHintsByConfig.has(normCfg)) {
      ecosystemHintsByConfig.set(normCfg, []);
    }
    ecosystemHintsByConfig.get(normCfg).push(s);

    const lower = s.configPath.toLowerCase();
    const workspaceScoped = isWorkspaceScopedMcp(s, cwd, homeDir);
    if (lower.endsWith('.json') || lower.endsWith('.jsonc')) {
      addJsonTarget(
        s.configPath,
        s.source || s.harnessId || 'MCP',
        s.harnessId || 'unknown',
        workspaceScoped ? 'workspace' : 'global',
        s.projectPath || null
      );
    } else if (lower.endsWith('.toml')) {
      addTomlTarget(
        s.configPath,
        s.source || 'Codex CLI',
        s.harnessId || 'codex',
        workspaceScoped ? 'workspace' : 'global',
        s.projectPath || null
      );
    } else if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
      addYamlTarget(s.configPath);
    }
  }

  // Standard global harness MCP configs
  const claudeJsonPath = homeDir ? path.join(homeDir, '.claude.json') : null;
  const claudeJsonNorm = claudeJsonPath ? normalizeFsPath(path.resolve(claudeJsonPath)) : '';
  const globalGeminiSettingsPath = homeDir ? path.join(homeDir, '.gemini', 'settings.json') : null;
  const globalGeminiNorm = globalGeminiSettingsPath ? normalizeFsPath(path.resolve(globalGeminiSettingsPath)) : '';
  const globalCodexTomlPath = codexHome ? path.join(codexHome, 'config.toml') : null;
  const globalCodexTomlNorm = globalCodexTomlPath ? normalizeFsPath(path.resolve(globalCodexTomlPath)) : '';

  if (homeDir) {
    addJsonTarget(claudeJsonPath, 'Claude Code', 'claude', 'global');
    addJsonTarget(path.join(homeDir, '.claude', 'settings.json'), 'Claude Code', 'claude', 'global');
    addJsonTarget(path.join(homeDir, '.cursor', 'mcp.json'), 'Cursor', 'cursor', 'global');
    addJsonTarget(globalGeminiSettingsPath, 'Gemini CLI', 'gemini', 'global');
    addJsonTarget(path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'), 'Antigravity', 'agy', 'global');
    addJsonTarget(path.join(homeDir, '.config', 'opencode', 'opencode.json'), 'OpenCode', 'opencode', 'global');
    addJsonTarget(path.join(homeDir, '.config', 'opencode', 'opencode.jsonc'), 'OpenCode', 'opencode', 'global');
    if (IS_WIN && appDataDir) {
      addJsonTarget(
        path.join(appDataDir, 'Claude', 'claude_desktop_config.json'),
        'Claude Desktop',
        'claude-desktop',
        'global'
      );
    } else if (process.platform === 'darwin') {
      addJsonTarget(
        path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
        'Claude Desktop',
        'claude-desktop',
        'global'
      );
      addJsonTarget(
        path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json'),
        'Claude Desktop',
        'claude-desktop',
        'global'
      );
    } else {
      addJsonTarget(
        path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json'),
        'Claude Desktop',
        'claude-desktop',
        'global'
      );
    }
    if (globalCodexTomlPath) {
      addTomlTarget(globalCodexTomlPath, 'Codex CLI', 'codex', 'global');
    }
    const hermesHome = IS_WIN && localAppDataDir
      ? path.join(localAppDataDir, 'hermes')
      : path.join(homeDir, '.hermes');
    addYamlTarget(path.join(hermesHome, 'config.yaml'));
  }

  // Workspace / repository-scoped MCP configs (strictly guarded unless --allow-workspace-mcp).
  // Never treat a filesystem root, home directory, or ancestor of home as a workspace root.
  const hasWorkspaceCwd = Boolean(cwd && !isNonWorkspaceCwd(cwd, homeDir));
  const wsGeminiSettingsPath = hasWorkspaceCwd && cwd ? path.join(cwd, '.gemini', 'settings.json') : null;
  const wsGeminiNorm = wsGeminiSettingsPath ? normalizeFsPath(path.resolve(wsGeminiSettingsPath)) : '';
  if (hasWorkspaceCwd && cwd) {
    addJsonTarget(path.join(cwd, '.mcp.json'), 'Workspace (.mcp.json)', 'claude', 'workspace', cwd);
    addJsonTarget(path.join(cwd, '.cursor', 'mcp.json'), 'Workspace (.cursor/mcp.json)', 'cursor', 'workspace', cwd);
    addTomlTarget(path.join(cwd, '.codex', 'config.toml'), 'Workspace (.codex/config.toml)', 'codex', 'workspace', cwd);
    addJsonTarget(wsGeminiSettingsPath, 'Workspace (.gemini/settings.json)', 'gemini', 'workspace', cwd);
    addJsonTarget(path.join(cwd, 'opencode.json'), 'Workspace (opencode.json)', 'opencode', 'workspace', cwd);
    addJsonTarget(path.join(cwd, 'opencode.jsonc'), 'Workspace (opencode.jsonc)', 'opencode', 'workspace', cwd);
  }

  const addUnreadableSkipsForConfig = (normCfg, reason) => {
    const hints = ecosystemHintsByConfig.get(normCfg);
    if (!hints || hints.length === 0) return;
    for (const s of hints) {
      const workspaceScoped = isWorkspaceScopedMcp(s, cwd, homeDir);
      addEntry({
        name: String(s.name || 'unnamed'),
        source: String(s.source || s.harnessId || 'MCP'),
        harnessId: String(s.harnessId || 'unknown'),
        configPath: s.configPath || null,
        resolvedConfigPath: null,
        scope: s.scope || (workspaceScoped ? 'workspace' : 'global'),
        projectPath: s.projectPath || null,
        workspaceScoped,
        transport: normalizeTransport(s.transport || (s.url ? 'http' : 'stdio')),
        command: null,
        args: [],
        env: null,
        envVars: [],
        bearerTokenEnvVar: null,
        headers: null,
        envHttpHeaders: null,
        cwd: null,
        url: null,
        includeTools: null,
        excludeTools: null,
        enabled: !(s.disabled === true || s.enabled === false || s.status === 'disabled'),
        disabled: Boolean(s.disabled === true || s.enabled === false || s.status === 'disabled'),
        notApproved: false,
        configUnreadableReason: reason || 'unreadable',
      });
    }
  };

  // Pre-read ~/.claude.json (with large cap + JSONC) so project `.mcp.json` respects
  // `disabledMcpjsonServers`, `enabledMcpjsonServers`, and `enableAllProjectMcpServers`.
  // A size cap alone ('too-large') does not fail-close the `.mcp.json` set.
  let claudeJsonRes = null;
  let claudeMcpjsonPrefsByProject = new Map();
  let claudeDisablePrefsReadError = null;
  const globalClaudeDisabledServers = new Set();
  if (claudeJsonPath) {
    claudeJsonRes = readJsonObjectBoundedSafe(claudeJsonPath, true, maxClaudeJsonBytes);
    if (claudeJsonRes.ok && claudeJsonRes.value) {
      claudeMcpjsonPrefsByProject = collectClaudeMcpjsonPrefsByProject(claudeJsonRes.value, homeDir);
      if (Array.isArray(claudeJsonRes.value.disabledMcpServers)) {
        for (const n of claudeJsonRes.value.disabledMcpServers) {
          if (typeof n === 'string' && n.trim()) globalClaudeDisabledServers.add(n.trim().toLowerCase());
        }
      }
    } else if (claudeJsonRes.reason && claudeJsonRes.reason !== 'not-found' && claudeJsonRes.reason !== 'too-large') {
      claudeDisablePrefsReadError = claudeJsonRes.reason;
    }
  }

  // Read user-level Claude settings (~/.claude/settings.json and ~/.claude/settings.local.json)
  // for global `disabledMcpjsonServers`, `enabledMcpjsonServers`, `enableAllProjectMcpServers`.
  const claudeUserSettingsPrefs = { disabled: new Set(), enabled: new Set(), enableAll: null };
  /** @type {Map<string, { ok: boolean, reason: string | null, value: any, resolvedPath: string | null }>} */
  const preReadJsonCache = new Map();
  if (claudeJsonRes && claudeJsonNorm) {
    preReadJsonCache.set(claudeJsonNorm, claudeJsonRes);
  }
  if (homeDir) {
    for (const rel of ['settings.json', 'settings.local.json']) {
      const sp = path.join(homeDir, '.claude', rel);
      const sRes = readJsonObjectBoundedSafe(sp, true, MAX_CONFIG_READ_BYTES);
      preReadJsonCache.set(normalizeFsPath(path.resolve(sp)), sRes);
      if (sRes.ok && sRes.value) {
        if (Array.isArray(sRes.value.disabledMcpServers)) {
          for (const n of sRes.value.disabledMcpServers) {
            if (typeof n === 'string' && n.trim()) globalClaudeDisabledServers.add(n.trim().toLowerCase());
          }
        }
        if (Array.isArray(sRes.value.disabledMcpjsonServers)) {
          for (const n of sRes.value.disabledMcpjsonServers) {
            if (typeof n === 'string' && n.trim()) claudeUserSettingsPrefs.disabled.add(n.trim().toLowerCase());
          }
        }
        if (Array.isArray(sRes.value.enabledMcpjsonServers)) {
          for (const n of sRes.value.enabledMcpjsonServers) {
            if (typeof n === 'string' && n.trim()) claudeUserSettingsPrefs.enabled.add(n.trim().toLowerCase());
          }
        }
        if (typeof sRes.value.enableAllProjectMcpServers === 'boolean') {
          claudeUserSettingsPrefs.enableAll = sRes.value.enableAllProjectMcpServers;
        }
      }
    }
  }

  // Pre-read Gemini global + workspace settings.json to collect `mcp.excluded` / `mcp.allowed`
  // (and legacy `excludeMCPServers` / `allowMCPServers`) policies.
  let globalGeminiPolicy = extractGeminiMcpPolicy(null);
  if (globalGeminiSettingsPath) {
    const gRes = readJsonObjectBoundedSafe(globalGeminiSettingsPath, true, MAX_CONFIG_READ_BYTES);
    preReadJsonCache.set(globalGeminiNorm, gRes);
    if (gRes.ok && gRes.value) {
      globalGeminiPolicy = extractGeminiMcpPolicy(gRes.value);
    }
  }
  let wsGeminiPolicy = extractGeminiMcpPolicy(null);
  if (wsGeminiSettingsPath) {
    const wgRes = readJsonObjectBoundedSafe(wsGeminiSettingsPath, true, MAX_CONFIG_READ_BYTES);
    preReadJsonCache.set(wsGeminiNorm, wgRes);
    if (wgRes.ok && wgRes.value) {
      wsGeminiPolicy = extractGeminiMcpPolicy(wgRes.value);
    }
  }

  const intersectAllowedSets = (sets) => {
    const active = sets.filter(Boolean);
    if (active.length === 0) return null;
    if (active.length === 1) return active[0];
    const out = new Set();
    for (const item of active[0]) {
      if (active.every((s) => s.has(item))) out.add(item);
    }
    return out;
  };

  for (const [normCfg, target] of jsonTargets.entries()) {
    const capBytes = normCfg === claudeJsonNorm ? maxClaudeJsonBytes : MAX_CONFIG_READ_BYTES;
    const res = preReadJsonCache.has(normCfg)
      ? preReadJsonCache.get(normCfg)
      : readJsonObjectBoundedSafe(target.filePath, true, capBytes);
    if (!res || !res.ok || !res.value) {
      if (res?.reason && res.reason !== 'not-found') {
        addUnreadableSkipsForConfig(normCfg, res.reason);
      }
      continue;
    }

    const isMcpJsonFile = path.basename(target.filePath).toLowerCase() === '.mcp.json';
    let disabledNames = null;
    let allowedNames = null;
    let requireApproval = false;
    let approvedNames = null;
    let enableAllApproved = false;
    let forceNotApproved = false;

    if (isMcpJsonFile) {
      const projDir = path.resolve(target.projectPath || path.dirname(target.filePath));
      const policy = resolveClaudeMcpjsonPolicy(projDir, homeDir, claudeMcpjsonPrefsByProject, claudeUserSettingsPrefs);
      disabledNames = new Set([...policy.disabledNames, ...globalClaudeDisabledServers]);
      approvedNames = policy.approvedNames;
      enableAllApproved = policy.enableAllApproved;
      requireApproval = true;
    } else if (target.harnessId === 'claude' && globalClaudeDisabledServers.size > 0) {
      disabledNames = new Set(globalClaudeDisabledServers);
    } else if (target.harnessId === 'gemini') {
      const filePolicy = extractGeminiMcpPolicy(res.value);
      const mergedExcluded = new Set([...globalGeminiPolicy.excluded, ...filePolicy.excluded]);
      if (hasWorkspaceCwd) {
        for (const n of wsGeminiPolicy.excluded) mergedExcluded.add(n);
      }
      if (mergedExcluded.size > 0) {
        disabledNames = mergedExcluded;
      }
      const allowedSets = [];
      if (globalGeminiPolicy.hasAllowed) allowedSets.push(globalGeminiPolicy.allowed);
      if (filePolicy.hasAllowed) allowedSets.push(filePolicy.allowed);
      if (target.scope === 'workspace' && wsGeminiPolicy.hasAllowed) allowedSets.push(wsGeminiPolicy.allowed);
      allowedNames = intersectAllowedSets(allowedSets);

      if (target.scope === 'workspace' && globalGeminiPolicy.folderTrustEnabled) {
        const projDir = path.resolve(target.projectPath || path.dirname(path.dirname(target.filePath)));
        if (!isGeminiFolderTrusted(projDir, homeDir)) {
          forceNotApproved = true;
        }
      }
    }

    const isTrustedClaudeUserJson = Boolean(
      target.harnessId === 'claude' &&
      target.scope === 'global' &&
      path.basename(target.filePath).toLowerCase() === '.claude.json'
    );
    for (const entry of extractFullJsonMcpEntries(res.value, {
      source: target.source,
      harnessId: target.harnessId,
      configPath: target.filePath,
      resolvedConfigPath: res.resolvedPath,
      scope: target.scope,
      projectPath: target.projectPath,
      homeDir,
      disabledNames,
      allowedNames,
      requireApproval,
      approvedNames,
      enableAllApproved,
      allowProjectsMap: isTrustedClaudeUserJson,
    })) {
      if (forceNotApproved && !entry.disabled) {
        entry.notApproved = true;
      }
      if (isMcpJsonFile && claudeDisablePrefsReadError && !entry.disabled) {
        entry.configUnreadableReason = `claude-disable-prefs-${claudeDisablePrefsReadError}`;
      }
      addEntry(entry);
    }
  }

  // Pre-read global Codex config.toml to detect any explicitly untrusted projects
  let codexUntrustedProjects = new Set();
  /** @type {Map<string, { ok: boolean, reason: string | null, text: string | null, resolvedPath: string | null }>} */
  const preReadTomlCache = new Map();
  if (globalCodexTomlPath) {
    const cRes = readTextBoundedSafe(globalCodexTomlPath, MAX_CONFIG_READ_BYTES);
    preReadTomlCache.set(globalCodexTomlNorm, cRes);
    if (cRes.ok && cRes.text) {
      codexUntrustedProjects = parseCodexUntrustedProjects(cRes.text, homeDir);
    }
  }

  for (const [normCfg, target] of tomlTargets.entries()) {
    const res = preReadTomlCache.has(normCfg)
      ? preReadTomlCache.get(normCfg)
      : readTextBoundedSafe(target.filePath, MAX_CONFIG_READ_BYTES);
    if (!res || !res.ok || !res.text) {
      if (res?.reason && res.reason !== 'not-found') {
        addUnreadableSkipsForConfig(normCfg, res.reason);
      }
      continue;
    }
    let isUntrustedCodexProj = false;
    if (target.harnessId === 'codex' && target.scope === 'workspace' && codexUntrustedProjects.size > 0) {
      const projDir = path.resolve(target.projectPath || path.dirname(path.dirname(target.filePath)));
      const realProj = realpathSafe(projDir);
      isUntrustedCodexProj =
        codexUntrustedProjects.has(normalizeFsPath(projDir)) ||
        Boolean(realProj && codexUntrustedProjects.has(normalizeFsPath(path.resolve(realProj))));
    }
    for (const entry of parseTomlMcpServersFull(res.text, target.filePath, {
      source: target.source,
      harnessId: target.harnessId,
      scope: target.scope,
      projectPath: target.projectPath,
      resolvedConfigPath: res.resolvedPath,
    })) {
      if (isUntrustedCodexProj && !entry.disabled) {
        entry.notApproved = true;
      }
      addEntry(entry);
    }
  }

  for (const [normCfg, yamlPath] of yamlTargets.entries()) {
    const res = readTextBoundedSafe(yamlPath, MAX_CONFIG_READ_BYTES);
    if (!res.ok || !res.text) {
      if (res.reason && res.reason !== 'not-found') {
        addUnreadableSkipsForConfig(normCfg, res.reason);
      }
      continue;
    }
    for (const entry of parseYamlMcpServersFull(res.text, yamlPath, res.resolvedPath)) {
      addEntry(entry);
    }
  }

  return [...byKey.values()];
}

/**
 * Resolve a trusted working directory for spawning a global (non-workspace) MCP server
 * or read-only native CLI probe so launchers never resolve repository-local packages from `process.cwd()`.
 *
 * @param {string | null | undefined} homeDir
 * @returns {string}
 */
function resolveTrustedGlobalCwd(homeDir) {
  if (typeof homeDir === 'string' && homeDir.trim() && statSafe(homeDir.trim())?.isDirectory()) {
    return homeDir.trim();
  }
  const fallbackHome = os.homedir();
  if (fallbackHome && statSafe(fallbackHome)?.isDirectory()) {
    return fallbackHome;
  }
  return path.parse(process.cwd()).root || '/';
}

/**
 * Resolve a stdio MCP server command into an executable path + prefix args suitable for `shell: false`.
 * For global servers without `--allow-workspace-mcp`, excludes workspace PATH dirs and rejects
 * executables (or symlink/shim targets) located inside the untrusted workspace.
 *
 * @param {Record<string, any>} server
 * @param {{
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   env?: Record<string, string | undefined>,
 *   pathExt?: string,
 *   trustedBaseDir?: string | null,
 *   allowWorkspaceMcp?: boolean,
 * }} opts
 * @returns {{ ok: boolean, command: string | null, prefixArgs: string[], error: string | null, workspaceBlocked?: boolean }}
 */
function resolveStdioExecutable(server, opts = {}) {
  const rawCmd = typeof server.command === 'string' ? server.command.trim() : '';
  if (!rawCmd) {
    return { ok: false, command: null, prefixArgs: [], error: 'Missing MCP server command' };
  }
  const homeDir = opts.homeDir || os.homedir();
  const isWorkspace = Boolean(server.workspaceScoped);
  const blockWorkspaceExe = !opts.allowWorkspaceMcp && !isWorkspace;
  const winExts = IS_WIN ? getWinPathExts(opts.pathExt ?? opts.env?.PATHEXT) : null;

  let resolved = null;
  const isPathLike =
    isAbsolutePathAnyPlatform(rawCmd) ||
    /^~[\\/]/.test(rawCmd) ||
    rawCmd.includes('\\') ||
    rawCmd.includes('/');

  if (isPathLike) {
    if (isRemoteOrWslUncPath(rawCmd)) {
      return { ok: false, command: null, prefixArgs: [], error: 'Remote or WSL UNC command paths are not probed live' };
    }
    if (isWorkspaceRelativePath(rawCmd)) {
      const relBase = opts.trustedBaseDir || (isWorkspace ? server.projectPath || opts.cwd : null);
      if (!relBase) {
        return {
          ok: false,
          command: null,
          prefixArgs: [],
          error: 'Relative command path requires a configured working directory or workspace opt-in',
          workspaceBlocked: blockWorkspaceExe,
        };
      }
      resolved = resolveExplicitFileExecutable(path.resolve(relBase, rawCmd), homeDir, winExts);
    } else {
      resolved = resolveExplicitFileExecutable(rawCmd, homeDir, winExts);
    }
  } else {
    const filterTrustedDirs = (rawPathEnv) =>
      parsePathEnvDirs(rawPathEnv)
        .map((d) => expandHomePath(d, homeDir))
        .filter((d) => {
          if (!isAbsolutePathAnyPlatform(d)) return false;
          if (isRemoteOrWslUncPath(d) || (IS_WIN && isWslUncPath(d))) return false;
          if (blockWorkspaceExe && isInsideWorkspaceDir(d, opts.cwd, homeDir)) return false;
          return true;
        });

    const serverPathEnv = server.env?.PATH || server.env?.Path || null;
    if (serverPathEnv) {
      const hit = findExecutableInDirs(rawCmd, filterTrustedDirs(serverPathEnv), winExts);
      resolved = hit ? hit.path : null;
    }
    if (!resolved) {
      const envPath = opts.env?.PATH ?? opts.env?.Path ?? process.env.PATH ?? process.env.Path ?? '';
      const hit = findExecutableInDirs(rawCmd, filterTrustedDirs(envPath), winExts);
      resolved = hit ? hit.path : null;
    }
  }

  if (!resolved) {
    return { ok: false, command: null, prefixArgs: [], error: `Command "${path.basename(rawCmd)}" not found on PATH or disk` };
  }

  if (blockWorkspaceExe && isInsideWorkspaceDir(resolved, opts.cwd, homeDir)) {
    return {
      ok: false,
      command: null,
      prefixArgs: [],
      error: 'Resolved executable lies inside workspace and requires --allow-workspace-mcp',
      workspaceBlocked: true,
    };
  }

  if (IS_WIN && /\.(?:cmd|bat)$/i.test(resolved)) {
    const verifiedScript = resolveWindowsNpmNodeShim(resolved);
    if (verifiedScript) {
      if (blockWorkspaceExe && isInsideWorkspaceDir(verifiedScript, opts.cwd, homeDir)) {
        return {
          ok: false,
          command: null,
          prefixArgs: [],
          error: 'Resolved shim script lies inside workspace and requires --allow-workspace-mcp',
          workspaceBlocked: true,
        };
      }
      return { ok: true, command: process.execPath, prefixArgs: [verifiedScript], error: null };
    }
    return {
      ok: false,
      command: null,
      prefixArgs: [],
      error: `Unrecognized Windows batch wrapper "${path.basename(resolved)}" cannot be spawned with shell: false`,
    };
  }

  return { ok: true, command: resolved, prefixArgs: [], error: null };
}

/**
 * Perform a live stdio JSON-RPC `initialize` -> `notifications/initialized` -> `tools/list`
 * (including cursor pagination) handshake against a single MCP server and guarantee child teardown.
 *
 * @param {Record<string, any>} server
 * @param {{
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   appVersion?: string,
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   env?: Record<string, string | undefined>,
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   allowWorkspaceMcp?: boolean,
 *   spawnFn?: typeof spawn,
 *   warnTokens?: number,
 *   errorTokens?: number,
 * }} [opts]
 * @returns {Promise<Record<string, any>>}
 * @feature subprocess
 * @boundary Spawns opt-in local stdio MCP servers with sanitized child environment, shell: false, bounded JSON-RPC framing, and workspace trust checks.
 */
export async function probeStdioMcpServer(server, opts = {}) {
  const startedAt = Date.now();
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env || process.env;
  const { resolveNetworkTimeoutMs, isOfflineMode } = await loadNetModule();
  const timeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: opts.timeoutMs,
    defaultMs: DEFAULT_LIVE_PROBE_TIMEOUT_MS,
    env,
  });
  const warnTokens = Number.isFinite(opts.warnTokens) ? Number(opts.warnTokens) : DEFAULT_MCP_CONTEXT_WARN_TOKENS;
  const errorTokens = Number.isFinite(opts.errorTokens) ? Number(opts.errorTokens) : DEFAULT_MCP_CONTEXT_ERROR_TOKENS;
  const appVersion = typeof opts.appVersion === 'string' && opts.appVersion.trim() ? opts.appVersion.trim() : '0.0.0';
  const abortSignal = opts.signal || null;
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn;
  const isRealSpawn = spawnFn === spawn;
  const allowWorkspaceMcp = Boolean(opts.allowWorkspaceMcp);

  const baseRecord = {
    name: String(server.name || 'unnamed'),
    source: String(server.source || server.harnessId || 'MCP'),
    harnessId: String(server.harnessId || 'unknown'),
    transport: 'stdio',
    scope: server.scope || (server.workspaceScoped ? 'workspace' : 'global'),
    workspaceScoped: Boolean(server.workspaceScoped),
    projectPath: server.projectPath ? redactSensitiveOutput(server.projectPath, homeDir) : null,
    rawProjectPath: server.projectPath || null,
    configPath: server.configPath ? redactSensitiveOutput(server.configPath, homeDir) : null,
    rawConfigPath: server.configPath || null,
    toolCount: /** @type {number | null} */ (null),
    contextTokens: /** @type {number | null} */ (null),
    contextCostLevel: 'none',
    toolsTruncated: false,
    latencyMs: 0,
    serverInfo: null,
    protocolVersion: null,
    status: 'error',
    severity: 'error',
    error: /** @type {string | null} */ (null),
    note: /** @type {string | null} */ (null),
    skippedReason: /** @type {string | null} */ (null),
  };

  if (abortSignal?.aborted) {
    return { ...baseRecord, status: 'aborted', severity: 'info', error: 'Probe aborted', latencyMs: Date.now() - startedAt };
  }

  if (isOfflineMode({ env, offline: opts.offline, configOffline: opts.configOffline })) {
    return {
      ...baseRecord,
      status: 'skipped',
      severity: 'info',
      offline: true,
      error: null,
      note: 'Skipped stdio MCP live probe because offline mode is active',
      skippedReason: 'offline-mode',
      latencyMs: Date.now() - startedAt,
    };
  }

  if (server.workspaceScoped && opts.allowWorkspaceMcp === false) {
    return {
      ...baseRecord,
      workspaceScoped: true,
      status: 'skipped',
      severity: 'info',
      error: null,
      note: 'Skipped workspace/repo-scoped MCP server for safety. Re-run with --live --allow-workspace-mcp to opt in.',
      skippedReason: 'workspace-opt-in-required',
      latencyMs: Date.now() - startedAt,
    };
  }

  // Check raw relative cwd before expanding env placeholders so non-opted-in configs never expand ambient env.
  if (typeof server.cwd === 'string' && server.cwd.trim() && !server.workspaceScoped && !allowWorkspaceMcp) {
    const rawTrimCwd = server.cwd.trim();
    if (!rawTrimCwd.includes('${') && !rawTrimCwd.includes('{env:')) {
      const preExpandedCwd = homeDir ? expandHomePath(rawTrimCwd, homeDir) : rawTrimCwd;
      if (!isAbsolutePathAnyPlatform(preExpandedCwd)) {
        return {
          ...baseRecord,
          workspaceScoped: true,
          status: 'skipped',
          severity: 'info',
          error: null,
          note: 'Skipped MCP server with relative working directory for safety. Re-run with --live --allow-workspace-mcp to opt in.',
          skippedReason: 'workspace-opt-in-required',
          latencyMs: Date.now() - startedAt,
        };
      }
    }
  }

  // Single-pass expansion covering command, args, env, url, headers, cwd (never runs on skipped workspace configs).
  const effectiveServer = expandMcpServerPlaceholders(server, env);

  // Resolve and validate child working directory:
  // Global servers NEVER inherit or resolve relative paths against the untrusted caller cwd.
  let childCwd;
  if (typeof effectiveServer.cwd === 'string' && effectiveServer.cwd.trim()) {
    const expandedCwd = homeDir ? expandHomePath(effectiveServer.cwd.trim(), homeDir) : effectiveServer.cwd.trim();
    if (!effectiveServer.workspaceScoped && !isAbsolutePathAnyPlatform(expandedCwd)) {
      return {
        ...baseRecord,
        workspaceScoped: true,
        status: 'skipped',
        severity: 'info',
        error: null,
        note: 'Skipped MCP server with relative working directory for safety. Re-run with --live --allow-workspace-mcp to opt in.',
        skippedReason: 'workspace-opt-in-required',
        latencyMs: Date.now() - startedAt,
      };
    }
    const resolvedCwd = !isAbsolutePathAnyPlatform(expandedCwd) && effectiveServer.workspaceScoped && (effectiveServer.projectPath || opts.cwd)
      ? path.resolve(effectiveServer.projectPath || opts.cwd, expandedCwd)
      : path.resolve(expandedCwd);
    const cwdCheck = resolveLocalPathSafe(resolvedCwd, { rejectProtectedAuth: false });
    if (!cwdCheck.ok || !cwdCheck.isDirectory || !cwdCheck.path) {
      return {
        ...baseRecord,
        status: 'error',
        severity: 'error',
        error: 'Configured MCP working directory does not exist or is inaccessible',
        latencyMs: Date.now() - startedAt,
      };
    }
    if (!allowWorkspaceMcp && isInsideWorkspaceDir(cwdCheck.path, opts.cwd, homeDir)) {
      return {
        ...baseRecord,
        workspaceScoped: true,
        status: 'skipped',
        severity: 'info',
        error: null,
        note: 'Skipped MCP server targeting workspace directory for safety. Re-run with --live --allow-workspace-mcp to opt in.',
        skippedReason: 'workspace-opt-in-required',
        latencyMs: Date.now() - startedAt,
      };
    }
    childCwd = cwdCheck.path;
  } else if (effectiveServer.workspaceScoped) {
    const wsDir = effectiveServer.projectPath || opts.cwd || null;
    if (wsDir && statSafe(wsDir)?.isDirectory()) {
      childCwd = wsDir;
    } else {
      childCwd = resolveTrustedGlobalCwd(homeDir);
    }
  } else {
    childCwd = resolveTrustedGlobalCwd(homeDir);
  }

  const resolvedExe = isRealSpawn
    ? resolveStdioExecutable(effectiveServer, {
        homeDir,
        cwd: opts.cwd,
        env,
        trustedBaseDir: childCwd,
        allowWorkspaceMcp,
      })
    : {
        ok: Boolean(effectiveServer.command),
        command: effectiveServer.command || null,
        prefixArgs: [],
        error: effectiveServer.command ? null : 'Missing MCP server command',
        workspaceBlocked: false,
      };

  if (!resolvedExe.ok || !resolvedExe.command) {
    if (resolvedExe.workspaceBlocked) {
      return {
        ...baseRecord,
        workspaceScoped: true,
        status: 'skipped',
        severity: 'info',
        error: null,
        note: 'Skipped MCP server whose executable resolves inside the workspace. Re-run with --live --allow-workspace-mcp to opt in.',
        skippedReason: 'workspace-opt-in-required',
        latencyMs: Date.now() - startedAt,
      };
    }
    return {
      ...baseRecord,
      status: 'error',
      severity: 'error',
      error: resolvedExe.error || 'Command not found',
      latencyMs: Date.now() - startedAt,
    };
  }

  const spawnArgs = [...resolvedExe.prefixArgs, ...(Array.isArray(effectiveServer.args) ? effectiveServer.args : [])];
  const childEnv = buildSafeMcpChildEnv(env, effectiveServer.env, effectiveServer.envVars, {
    stripWorkspacePath: !allowWorkspaceMcp && !effectiveServer.workspaceScoped,
    cwd: opts.cwd,
    homeDir,
    skipEnvExpansion: true,
  });

  return await new Promise((resolve) => {
    let settled = false;
    let terminated = false;
    let phase = 'init'; // 'init' | 'tools'
    let expectedToolsReqId = 2;
    let pagesFetched = 0;
    let totalSerializedToolBytes = 0;
    /** @type {any[]} */
    const allTools = [];
    const seenCursors = new Set();
    let serverInfo = null;
    let protocolVersion = null;
    let malformedError = null;
    let child = null;
    let timer = null;

    const killChildOnce = () => {
      if (terminated || !child) return;
      terminated = true;
      try {
        child.stdin?.end?.();
      } catch {}
      try {
        child.stdin?.destroy?.();
      } catch {}
      terminateChildProcess(child, { isWin: IS_WIN, isRealSpawn });
    };

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        try {
          abortSignal.removeEventListener?.('abort', onAbort);
        } catch {}
      }
      killChildOnce();
    };

    const waitForChildExit = () => {
      if (!child) return Promise.resolve();
      const alreadyExited =
        typeof child.exitCode === 'number' || typeof child.signalCode === 'string';
      if (alreadyExited || typeof child.once !== 'function') return Promise.resolve();
      return new Promise((done) => {
        let doneCalled = false;
        const complete = () => {
          if (doneCalled) return;
          doneCalled = true;
          clearTimeout(exitTimer);
          child.off?.('exit', complete);
          child.off?.('close', complete);
          done(undefined);
        };
        const exitTimer = setTimeout(complete, 300);
        exitTimer.unref?.();
        child.once('exit', complete);
        child.once('close', complete);
      });
    };

    const finish = (patch) => {
      if (settled) return;
      settled = true;
      const elapsedMs = Date.now() - startedAt;
      cleanup();
      void waitForChildExit().then(() => {
        resolve({
          ...baseRecord,
          serverInfo,
          protocolVersion,
          latencyMs: elapsedMs,
          ...patch,
        });
      });
    };

    const finalizeToolsSuccess = (toolsTruncated = false, note = null) => {
      const effectiveTools = filterMcpTools(allTools, effectiveServer);
      const toolCount = effectiveTools.length;
      const contextTokens = estimateMcpContextTokens(effectiveTools);
      const contextCostLevel =
        contextTokens > errorTokens
          ? 'high'
          : contextTokens > warnTokens
            ? 'elevated'
            : 'normal';
      const severity =
        contextCostLevel === 'high'
          ? 'error'
          : contextCostLevel === 'elevated'
            ? 'warn'
            : 'ok';
      finish({
        status: 'ok',
        severity,
        toolCount,
        contextTokens,
        contextCostLevel,
        toolsTruncated,
        error: null,
        note: note || (toolsTruncated ? 'Tool list pagination reached safety bound; token estimate is a lower bound' : null),
      });
    };

    const onAbort = () => {
      finish({ status: 'aborted', severity: 'info', error: 'Probe aborted' });
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
        return;
      }
      abortSignal.addEventListener?.('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      finish({
        status: 'timeout',
        severity: 'warn',
        error: `MCP handshake timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    const writeJsonRpc = (payload) => {
      if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
        return true;
      } catch {
        return false;
      }
    };

    const parser = createJsonRpcStreamParser(
      (msg) => {
        if (settled) return;
        if (msg.id === undefined || msg.id === null) return;

        if (phase === 'init' && msg.id === 1) {
          if (msg.error) {
            const code = typeof msg.error?.code === 'number' ? msg.error.code : 'unknown';
            finish({ status: 'error', severity: 'error', error: `initialize failed (JSON-RPC error ${code})` });
            return;
          }
          if (!msg.result || typeof msg.result !== 'object' || Array.isArray(msg.result)) {
            finish({ status: 'error', severity: 'error', error: 'Invalid initialize response (missing result object)' });
            return;
          }
          if (msg.result.serverInfo && typeof msg.result.serverInfo === 'object') {
            serverInfo = {
              name: typeof msg.result.serverInfo.name === 'string'
                ? sanitizeIdentifier(msg.result.serverInfo.name, homeDir, 80)
                : null,
              version: typeof msg.result.serverInfo.version === 'string'
                ? sanitizeIdentifier(msg.result.serverInfo.version, homeDir, 40)
                : null,
            };
          }
          if (typeof msg.result.protocolVersion === 'string' && SAFE_PROTOCOL_VERSION_RE.test(msg.result.protocolVersion.trim())) {
            protocolVersion = msg.result.protocolVersion.trim();
          }

          phase = 'tools';
          writeJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
          const sent = writeJsonRpc({ jsonrpc: '2.0', id: expectedToolsReqId, method: 'tools/list', params: {} });
          if (!sent) {
            finish({ status: 'error', severity: 'error', error: 'Failed to send tools/list request (stdin closed)' });
          }
          return;
        }

        if (phase === 'tools' && msg.id === expectedToolsReqId) {
          if (msg.error) {
            if (msg.error.code === -32601 && pagesFetched === 0) {
              finalizeToolsSuccess(false, 'Server does not implement tools/list');
              return;
            }
            const code = typeof msg.error?.code === 'number' ? msg.error.code : 'unknown';
            finish({ status: 'error', severity: 'error', error: `tools/list failed (JSON-RPC error ${code})` });
            return;
          }
          if (!msg.result || typeof msg.result !== 'object' || !Array.isArray(msg.result.tools)) {
            finish({ status: 'error', severity: 'error', error: 'Invalid tools/list response (missing tools array)' });
            return;
          }

          pagesFetched++;
          for (const t of msg.result.tools) {
            const bytes = Buffer.byteLength(JSON.stringify(t ?? null), 'utf8');
            if (totalSerializedToolBytes + bytes > MAX_STDIO_RESPONSE_BYTES) {
              finalizeToolsSuccess(true);
              return;
            }
            totalSerializedToolBytes += bytes;
            allTools.push(t);
          }

          const nextCursor = typeof msg.result.nextCursor === 'string' && msg.result.nextCursor.length > 0
            ? msg.result.nextCursor
            : null;
          if (nextCursor) {
            if (pagesFetched >= MAX_TOOLS_LIST_PAGES || seenCursors.has(nextCursor)) {
              finalizeToolsSuccess(true);
              return;
            }
            seenCursors.add(nextCursor);
            expectedToolsReqId++;
            const sentNext = writeJsonRpc({
              jsonrpc: '2.0',
              id: expectedToolsReqId,
              method: 'tools/list',
              params: { cursor: nextCursor },
            });
            if (!sentNext) {
              finalizeToolsSuccess(true);
            }
            return;
          }

          finalizeToolsSuccess(false);
        }
      },
      (reason, fatal = false) => {
        if (!malformedError) {
          malformedError = reason;
        }
        if (fatal) {
          finish({
            status: 'error',
            severity: 'error',
            error: reason,
          });
        }
      },
      MAX_STDIO_RESPONSE_BYTES
    );

    try {
      child = spawnFn(resolvedExe.command, spawnArgs, {
        shell: false,
        windowsHide: true,
        detached: !IS_WIN,
        stdio: ['pipe', 'pipe', 'pipe'],
        cwd: childCwd,
        env: childEnv,
      });

      if (!child) {
        finish({ status: 'error', severity: 'error', error: 'Failed to spawn MCP server process' });
        return;
      }

      child.on?.('error', (err) => {
        const code = typeof err?.code === 'string' && err.code ? ` (${err.code})` : '';
        finish({
          status: 'error',
          severity: 'error',
          error: `Failed to spawn MCP server${code}`,
        });
      });

      child.stdin?.on?.('error', () => {});
      child.stdout?.on?.('error', () => {});
      child.stderr?.on?.('error', () => {});
      child.stderr?.resume?.();

      child.stdout?.on?.('data', (chunk) => {
        if (settled) return;
        parser.push(chunk);
      });

      child.on?.('close', (code, exitSignal) => {
        if (settled) return;
        parser.flush();
        if (settled) return;
        if (malformedError) {
          finish({
            status: 'error',
            severity: 'error',
            error: malformedError,
          });
          return;
        }
        const exitDesc = exitSignal
          ? `terminated by signal ${exitSignal}`
          : typeof code === 'number'
            ? `exited with code ${code}`
            : 'exited unexpectedly';
        finish({
          status: 'error',
          severity: 'error',
          error: `MCP server ${exitDesc} before completing handshake`,
        });
      });

      if (settled || abortSignal?.aborted) {
        onAbort();
        return;
      }

      const initSent = writeJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: {
            name: 'harness-mgr',
            version: appVersion,
          },
        },
      });
      if (!initSent) {
        finish({ status: 'error', severity: 'error', error: 'Failed to write initialize request to stdin' });
      }
    } catch (err) {
      const code = typeof err?.code === 'string' && err.code ? ` (${err.code})` : '';
      finish({
        status: 'error',
        severity: 'error',
        error: `Failed to spawn MCP server${code}`,
      });
    }
  });
}

/**
 * Safely cancel an unused HTTP Response body so underlying timers/sockets settle immediately.
 *
 * @param {any} res
 */
async function cancelResponseBody(res) {
  try {
    if (res?.body && typeof res.body.cancel === 'function') {
      await res.body.cancel();
    }
  } catch {
    // Ignore cancellation errors on already-closed streams
  }
}

/**
 * Read an HTTP `application/json` or `text/event-stream` JSON-RPC response incrementally
 * with a hard byte limit (`maxBytes`), strict `id === expectedId` matching, and early SSE
 * stream cancellation as soon as the matching event arrives (never waiting for EOF).
 *
 * @param {any} res
 * @param {{ expectedId: number, maxBytes: number }} opts
 * @returns {Promise<{ ok: boolean, message: any, error: string | null }>}
 */
async function readHttpJsonRpcResponse(res, { expectedId, maxBytes }) {
  const ct = String(res?.headers?.get?.('content-type') || '').toLowerCase();
  const isSse = ct.includes('text/event-stream');

  if (!res?.body || typeof res.body.getReader !== 'function') {
    const rawText = typeof res?.text === 'function' ? await res.text() : '';
    if (Buffer.byteLength(rawText, 'utf8') > maxBytes) {
      return { ok: false, message: null, error: 'HTTP MCP response exceeded byte limit' };
    }
    return parseFullHttpJsonRpcText(rawText, isSse, expectedId);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf8');
  let totalBytes = 0;

  try {
    if (isSse) {
      let lineBuf = '';
      /** @type {string[]} */
      let eventDataLines = [];

      const flushEvent = () => {
        if (eventDataLines.length === 0) return null;
        const joined = eventDataLines.join('\n').trim();
        eventDataLines = [];
        if (!joined || joined === '[DONE]') return null;
        try {
          const parsed = JSON.parse(joined);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id === expectedId) {
            return parsed;
          }
        } catch {}
        return null;
      };

      const processLines = (textChunk) => {
        lineBuf += textChunk;
        while (true) {
          const nlIdx = lineBuf.indexOf('\n');
          if (nlIdx === -1) break;
          let line = lineBuf.slice(0, nlIdx);
          lineBuf = lineBuf.slice(nlIdx + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);

          if (line === '') {
            const matched = flushEvent();
            if (matched) return matched;
            continue;
          }
          if (line.startsWith(':')) continue;
          if (line.startsWith('data:')) {
            const val = line.slice(5);
            eventDataLines.push(val.startsWith(' ') ? val.slice(1) : val);
          }
        }
        return null;
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            return { ok: false, message: null, error: 'HTTP SSE response exceeded byte limit' };
          }
          const matched = processLines(decoder.decode(value, { stream: true }));
          if (matched) {
            await reader.cancel().catch(() => {});
            return { ok: true, message: matched, error: null };
          }
        }
      }
      const tail = decoder.decode();
      if (tail) {
        const matched = processLines(tail);
        if (matched) return { ok: true, message: matched, error: null };
      }
      if (lineBuf.startsWith('data:')) {
        const val = lineBuf.slice(5);
        eventDataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
      const finalMatched = flushEvent();
      if (finalMatched) {
        return { ok: true, message: finalMatched, error: null };
      }
      return { ok: false, message: null, error: 'SSE response did not contain a matching JSON-RPC response' };
    }

    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, message: null, error: 'HTTP MCP response exceeded byte limit' };
        }
        text += decoder.decode(value, { stream: true });
      }
    }
    text += decoder.decode();
    return parseFullHttpJsonRpcText(text, false, expectedId);
  } finally {
    try {
      reader.releaseLock?.();
    } catch {}
  }
}

/**
 * Parse a complete buffered HTTP JSON or SSE body requiring strict `id === expectedId`.
 *
 * @param {string} bodyText
 * @param {boolean} isSse
 * @param {number} expectedId
 * @returns {{ ok: boolean, message: any, error: string | null }}
 */
function parseFullHttpJsonRpcText(bodyText, isSse, expectedId) {
  if (isSse) {
    /** @type {string[]} */
    let dataLines = [];
    const checkEvent = () => {
      if (dataLines.length === 0) return null;
      const joined = dataLines.join('\n').trim();
      dataLines = [];
      if (!joined || joined === '[DONE]') return null;
      try {
        const parsed = JSON.parse(joined);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id === expectedId) {
          return parsed;
        }
      } catch {}
      return null;
    };
    for (const rawLine of String(bodyText || '').split(/\r?\n/)) {
      if (rawLine === '') {
        const hit = checkEvent();
        if (hit) return { ok: true, message: hit, error: null };
        continue;
      }
      if (rawLine.startsWith('data:')) {
        const val = rawLine.slice(5);
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    }
    const lastHit = checkEvent();
    if (lastHit) return { ok: true, message: lastHit, error: null };
    return { ok: false, message: null, error: 'SSE response did not contain a matching JSON-RPC response' };
  }

  try {
    const parsed = JSON.parse(String(bodyText || ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, message: null, error: 'HTTP JSON-RPC response must be a JSON object' };
    }
    if (parsed.id !== expectedId) {
      return { ok: false, message: null, error: 'HTTP JSON-RPC response ID did not match request' };
    }
    return { ok: true, message: parsed, error: null };
  } catch {
    return { ok: false, message: null, error: 'Invalid JSON in HTTP MCP response' };
  }
}

/**
 * Return true if an HTTP header name is a credential/authentication header.
 *
 * @param {string} headerName
 * @returns {boolean}
 */
function isCredentialHeaderName(headerName) {
  const lower = String(headerName || '').trim().toLowerCase();
  if (!lower) return false;
  if (lower === 'authorization' || lower === 'proxy-authorization' || lower === 'cookie' || lower === 'apikey') {
    return true;
  }
  const parts = lower.split(/[-_]+/);
  return (
    parts.includes('auth') ||
    parts.includes('authorization') ||
    parts.includes('token') ||
    parts.includes('secret') ||
    parts.includes('apikey') ||
    (parts.includes('api') && parts.includes('key'))
  );
}

/**
 * Classify an HTTP 401/403 response from a remote MCP server:
 * - No configured credentials or a `WWW-Authenticate` challenge -> reachable / auth-required at info level.
 * - Configured credentials rejected without `WWW-Authenticate` -> error severity.
 *
 * @param {any} res
 * @param {number} httpStatus
 * @param {boolean} hasConfiguredCredentials
 * @returns {{ status: string, severity: string, error: string | null, note: string | null }}
 */
function classifyHttpAuthFailure(res, httpStatus, hasConfiguredCredentials) {
  const wwwAuth = String(res?.headers?.get?.('www-authenticate') || '').trim();
  const hasWwwAuthenticate = wwwAuth.length > 0;
  if (!hasConfiguredCredentials || hasWwwAuthenticate) {
    return {
      status: 'reachable',
      severity: 'info',
      error: null,
      note: hasWwwAuthenticate
        ? `Remote MCP endpoint is reachable and requested authentication via WWW-Authenticate (HTTP ${httpStatus})`
        : `Remote MCP endpoint is reachable and requires authentication (HTTP ${httpStatus}; no credentials configured)`,
    };
  }
  return {
    status: 'error',
    severity: 'error',
    error: `Remote MCP endpoint rejected credentials (HTTP ${httpStatus})`,
    note: null,
  };
}

/**
 * Create a bounded incremental reader for a legacy MCP HTTP+SSE (`GET text/event-stream`) channel
 * supporting `event: endpoint` discovery and `id`-matched JSON-RPC `message` events.
 *
 * @param {any} res
 * @param {number} maxBytes
 */
function createLegacySseChannel(res, maxBytes) {
  /** @type {string | null} */
  let endpointUri = null;
  /** @type {Map<number, any>} */
  const rpcById = new Map();
  let closed = false;
  /** @type {string | null} */
  let streamError = null;
  /** @type {Set<{ check: () => void }>} */
  const waiters = new Set();
  let reader = null;

  const notifyWaiters = () => {
    for (const w of Array.from(waiters)) {
      w.check();
    }
  };

  let curEvent = 'message';
  /** @type {string[]} */
  let curDataLines = [];

  const flushEvent = () => {
    if (curDataLines.length === 0) {
      curEvent = 'message';
      return;
    }
    const eventName = (curEvent || 'message').trim().toLowerCase();
    const joined = curDataLines.join('\n').trim();
    curEvent = 'message';
    curDataLines = [];
    if (!joined || joined === '[DONE]') return;
    if (eventName === 'endpoint') {
      if (!endpointUri) {
        endpointUri = joined;
        notifyWaiters();
      }
      return;
    }
    try {
      const parsed = JSON.parse(joined);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id !== undefined && parsed.id !== null) {
        rpcById.set(parsed.id, parsed);
        notifyWaiters();
      }
    } catch {
      // Ignore non-JSON SSE events (e.g. heartbeat pings)
    }
  };

  let lineBuf = '';
  const feedText = (chunkText) => {
    lineBuf += chunkText;
    while (true) {
      const nlIdx = lineBuf.indexOf('\n');
      if (nlIdx === -1) break;
      let line = lineBuf.slice(0, nlIdx);
      lineBuf = lineBuf.slice(nlIdx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        flushEvent();
        continue;
      }
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        curEvent = line.slice(6).trim() || 'message';
      } else if (line.startsWith('data:')) {
        const val = line.slice(5);
        curDataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    }
  };

  const pumpPromise = (async () => {
    if (!res?.body || typeof res.body.getReader !== 'function') {
      try {
        const text = typeof res?.text === 'function' ? await res.text() : '';
        if (Buffer.byteLength(text, 'utf8') > maxBytes) {
          streamError = 'HTTP SSE response exceeded byte limit';
        } else {
          feedText(`${text}\n\n`);
        }
      } catch {
        streamError = 'Failed to read SSE response stream';
      } finally {
        closed = true;
        notifyWaiters();
      }
      return;
    }

    reader = res.body.getReader();
    const decoder = new TextDecoder('utf8');
    let totalBytes = 0;
    try {
      for (;;) {
        if (closed) break;
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            streamError = 'HTTP SSE response exceeded byte limit';
            await reader.cancel().catch(() => {});
            break;
          }
          feedText(decoder.decode(value, { stream: true }));
        }
      }
      const tail = decoder.decode();
      if (tail) feedText(tail);
      if (lineBuf.trim()) feedText('\n\n');
    } catch {
      if (!closed) {
        streamError = 'SSE stream interrupted';
      }
    } finally {
      closed = true;
      try {
        reader.releaseLock?.();
      } catch {}
      notifyWaiters();
    }
  })();

  const waitForCondition = (getVal, waitMs, timeoutReason) => {
    const immediate = getVal();
    if (immediate !== null) return Promise.resolve({ ok: true, value: immediate, error: null });
    if (closed) {
      return Promise.resolve({ ok: false, value: null, error: streamError || timeoutReason });
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        waiters.delete(entry);
        resolve(result);
      };
      const entry = {
        check() {
          const val = getVal();
          if (val !== null) {
            done({ ok: true, value: val, error: null });
          } else if (closed) {
            done({ ok: false, value: null, error: streamError || timeoutReason });
          }
        },
      };
      const t = setTimeout(() => {
        done({ ok: false, value: null, error: timeoutReason });
      }, Math.max(50, waitMs));
      t.unref?.();
      waiters.add(entry);
    });
  };

  return {
    waitForEndpoint(waitMs) {
      return waitForCondition(() => endpointUri, waitMs, 'no-endpoint-event');
    },
    waitForRpcId(expectedId, waitMs) {
      return waitForCondition(
        () => (rpcById.has(expectedId) ? rpcById.get(expectedId) : null),
        waitMs,
        'SSE response did not contain a matching JSON-RPC response'
      );
    },
    async close() {
      closed = true;
      notifyWaiters();
      try {
        if (reader) {
          await reader.cancel().catch(() => {});
        } else {
          await cancelResponseBody(res);
        }
      } catch {}
      await pumpPromise.catch(() => {});
    },
  };
}

/**
 * Build sanitized outbound HTTP headers (never logged or returned), expanding explicit
 * `{env:VAR}` / `${VAR}` / `${VAR:-default}` references, Codex `env_http_headers`, and optional `bearerTokenEnvVar`.
 * Also reports whether any credential header was configured.
 *
 * @param {Record<string, string> | null | undefined} configuredHeaders
 * @param {{
 *   baseEnv?: Record<string, string | undefined>,
 *   envHttpHeaders?: Record<string, string> | null,
 *   bearerTokenEnvVar?: string | null,
 *   sessionId?: string | null,
 *   protocolVersion?: string | null,
 *   skipEnvExpansion?: boolean,
 *   isSseGet?: boolean,
 * }} [extra]
 * @returns {{ headers: Record<string, string>, hasConfiguredCredentials: boolean }}
 */
function buildHttpMcpHeadersWithMeta(configuredHeaders, extra = {}) {
  const baseEnv = extra.baseEnv || {};
  const skipEnvExpansion = Boolean(extra.skipEnvExpansion);
  /** @type {Record<string, string>} */
  const headers = extra.isSseGet
    ? { Accept: 'text/event-stream' }
    : {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
  let hasAuthHeader = false;
  let hasConfiguredCredentials = false;
  if (configuredHeaders && typeof configuredHeaders === 'object') {
    for (const [k, v] of Object.entries(configuredHeaders)) {
      if (typeof k !== 'string' || typeof v !== 'string') continue;
      const key = k.trim();
      const expandedVal = skipEnvExpansion ? v : expandExplicitEnvRefs(v, baseEnv);
      if (!SAFE_HTTP_HEADER_NAME_RE.test(key) || CTRL_CHAR_RE.test(expandedVal)) continue;
      const lower = key.toLowerCase();
      if (lower === 'host' || lower === 'content-length') continue;
      if (lower === 'authorization') hasAuthHeader = true;
      if (isCredentialHeaderName(key) && expandedVal.trim().length > 0) {
        hasConfiguredCredentials = true;
      }
      headers[key] = expandedVal;
    }
  }
  if (extra.envHttpHeaders && typeof extra.envHttpHeaders === 'object') {
    for (const [hdrName, envVarName] of Object.entries(extra.envHttpHeaders)) {
      if (typeof hdrName !== 'string' || typeof envVarName !== 'string') continue;
      const key = hdrName.trim();
      const varName = envVarName.trim();
      if (!SAFE_HTTP_HEADER_NAME_RE.test(key) || !SAFE_ENV_KEY_RE.test(varName)) continue;
      const lower = key.toLowerCase();
      if (lower === 'host' || lower === 'content-length') continue;
      const val = baseEnv[varName];
      if (typeof val === 'string' && val.trim() && !CTRL_CHAR_RE.test(val.trim())) {
        if (lower === 'authorization') hasAuthHeader = true;
        if (isCredentialHeaderName(key)) hasConfiguredCredentials = true;
        headers[key] = val.trim();
      }
    }
  }
  if (!hasAuthHeader && typeof extra.bearerTokenEnvVar === 'string' && SAFE_ENV_KEY_RE.test(extra.bearerTokenEnvVar)) {
    const tok = baseEnv[extra.bearerTokenEnvVar];
    if (typeof tok === 'string' && tok.trim() && !CTRL_CHAR_RE.test(tok.trim())) {
      headers.Authorization = `Bearer ${tok.trim()}`;
      hasConfiguredCredentials = true;
    }
  }
  if (extra.sessionId && !CTRL_CHAR_RE.test(extra.sessionId)) {
    headers['mcp-session-id'] = extra.sessionId;
  }
  if (extra.protocolVersion && SAFE_PROTOCOL_VERSION_RE.test(extra.protocolVersion)) {
    headers['MCP-Protocol-Version'] = extra.protocolVersion;
  }
  return { headers, hasConfiguredCredentials };
}

/**
 * Perform a bounded live HTTP/SSE MCP handshake using `fetchWithNetPolicy`.
 * Blocks redirects (`maxRedirects: 0`) so credentials/sessions never leave the configured origin,
 * enforces streaming byte limits, sends `MCP-Protocol-Version`, supports legacy `sse` GET/event-stream
 * handshakes, follows `tools/list` pagination, applies tool filters, cancels all unused bodies,
 * best-effort terminates stateful sessions, and publishes origin-only URLs.
 *
 * @param {Record<string, any>} server
 * @param {{
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   appVersion?: string,
 *   homeDir?: string | null,
 *   env?: Record<string, string | undefined>,
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   allowWorkspaceMcp?: boolean,
 *   fetchFn?: typeof fetch,
 *   warnTokens?: number,
 *   errorTokens?: number,
 *   debugLog?: ((msg: string, details?: unknown) => void) | null,
 * }} [opts]
 * @returns {Promise<Record<string, any>>}
 * @feature network
 * @boundary Performs opt-in HTTP/SSE JSON-RPC MCP initialize and tools/list probes with timeout enforcement and redacted error reporting.
 */
export async function probeHttpMcpServer(server, opts = {}) {
  const startedAt = Date.now();
  const homeDir = opts.homeDir ?? os.homedir();
  const env = opts.env || process.env;
  const { fetchWithNetPolicy, isOfflineError, resolveNetworkTimeoutMs } = await loadNetModule();
  const timeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: opts.timeoutMs,
    defaultMs: DEFAULT_LIVE_PROBE_TIMEOUT_MS,
    env,
  });
  const warnTokens = Number.isFinite(opts.warnTokens) ? Number(opts.warnTokens) : DEFAULT_MCP_CONTEXT_WARN_TOKENS;
  const errorTokens = Number.isFinite(opts.errorTokens) ? Number(opts.errorTokens) : DEFAULT_MCP_CONTEXT_ERROR_TOKENS;
  const appVersion = typeof opts.appVersion === 'string' && opts.appVersion.trim() ? opts.appVersion.trim() : '0.0.0';

  const prelimBaseRecord = {
    name: String(server.name || 'unnamed'),
    source: String(server.source || server.harnessId || 'MCP'),
    harnessId: String(server.harnessId || 'unknown'),
    transport: normalizeTransport(server.transport || 'http'),
    scope: server.scope || (server.workspaceScoped ? 'workspace' : 'global'),
    workspaceScoped: Boolean(server.workspaceScoped),
    projectPath: server.projectPath ? redactSensitiveOutput(server.projectPath, homeDir) : null,
    rawProjectPath: server.projectPath || null,
    configPath: server.configPath ? redactSensitiveOutput(server.configPath, homeDir) : null,
    rawConfigPath: server.configPath || null,
    url: /** @type {string | null} */ (null),
    toolCount: /** @type {number | null} */ (null),
    contextTokens: /** @type {number | null} */ (null),
    contextCostLevel: 'none',
    toolsTruncated: false,
    latencyMs: 0,
    httpStatus: /** @type {number | null} */ (null),
    serverInfo: null,
    protocolVersion: null,
    status: 'error',
    severity: 'error',
    error: /** @type {string | null} */ (null),
    note: /** @type {string | null} */ (null),
    skippedReason: /** @type {string | null} */ (null),
  };

  if (opts.signal?.aborted) {
    return { ...prelimBaseRecord, status: 'aborted', severity: 'info', error: 'Probe aborted', latencyMs: Date.now() - startedAt };
  }

  if (server.workspaceScoped && opts.allowWorkspaceMcp === false) {
    return {
      ...prelimBaseRecord,
      workspaceScoped: true,
      status: 'skipped',
      severity: 'info',
      error: null,
      note: 'Skipped workspace/repo-scoped MCP server for safety. Re-run with --live --allow-workspace-mcp to opt in.',
      skippedReason: 'workspace-opt-in-required',
      latencyMs: Date.now() - startedAt,
    };
  }

  // Single-pass expansion covering url, headers, command, args, env (never runs on skipped workspace configs).
  const effectiveServer = expandMcpServerPlaceholders(server, env);
  const rawUrl = typeof effectiveServer.url === 'string' ? effectiveServer.url.trim() : '';
  const originUrl = formatOriginOnlyUrl(rawUrl);
  const baseRecord = { ...prelimBaseRecord, url: originUrl };

  if (!rawUrl) {
    return { ...baseRecord, status: 'error', severity: 'error', error: 'Missing remote MCP URL', latencyMs: Date.now() - startedAt };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { ...baseRecord, status: 'error', severity: 'error', error: 'Invalid remote MCP URL', latencyMs: Date.now() - startedAt };
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return {
      ...baseRecord,
      status: 'skipped',
      severity: 'info',
      error: null,
      note: `Unsupported live probe transport protocol (${parsedUrl.protocol})`,
      skippedReason: 'unsupported-protocol',
      latencyMs: Date.now() - startedAt,
    };
  }

  opts.debugLog?.('live-probe:mcp-http', { name: baseRecord.name, origin: originUrl });

  const netOpts = {
    timeoutMs,
    env,
    maxRedirects: 0,
    maxBytes: MAX_STDIO_RESPONSE_BYTES,
    debugLog: () => {},
    ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
    ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
    ...(typeof opts.fetchFn === 'function' ? { fetchFn: opts.fetchFn } : {}),
  };

  const remainingTimeoutMs = () => Math.max(100, timeoutMs - (Date.now() - startedAt));
  const urlHasUserinfo = Boolean(parsedUrl.username || parsedUrl.password);
  const buildHeadersMeta = (extra = {}) => {
    const res = buildHttpMcpHeadersWithMeta(effectiveServer.headers, {
      baseEnv: env,
      envHttpHeaders: effectiveServer.envHttpHeaders,
      bearerTokenEnvVar: effectiveServer.bearerTokenEnvVar,
      skipEnvExpansion: true,
      ...extra,
    });
    return {
      headers: res.headers,
      hasConfiguredCredentials: res.hasConfiguredCredentials || urlHasUserinfo,
    };
  };

  const buildToolsOkResult = (allTools, { httpStatus, serverInfo, protocolVersion, toolsTruncated, customNote }) => {
    const effectiveTools = filterMcpTools(allTools, effectiveServer);
    const toolCount = effectiveTools.length;
    const contextTokens = estimateMcpContextTokens(effectiveTools);
    const contextCostLevel =
      contextTokens > errorTokens
        ? 'high'
        : contextTokens > warnTokens
          ? 'elevated'
          : 'normal';
    const severity =
      contextCostLevel === 'high'
        ? 'error'
        : contextCostLevel === 'elevated'
          ? 'warn'
          : 'ok';
    return {
      ...baseRecord,
      httpStatus,
      serverInfo,
      protocolVersion,
      status: 'ok',
      severity,
      toolCount,
      contextTokens,
      contextCostLevel,
      toolsTruncated,
      error: null,
      note: customNote || (toolsTruncated ? 'Tool list pagination reached safety bound; token estimate is a lower bound' : null),
      latencyMs: Date.now() - startedAt,
    };
  };

  let sessionId = null;
  let negotiatedProtocolVersion = null;
  let sseChannel = null;
  /** @type {AbortController | null} */
  let sseAbortController = null;
  let onExternalAbortForSse = null;

  try {
    const initPayload = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'harness-mgr', version: appVersion },
      },
    };

    // Legacy SSE transport (`type: "sse"`): perform GET `Accept: text/event-stream` handshake first.
    if (baseRecord.transport === 'sse') {
      sseAbortController = new AbortController();
      if (opts.signal) {
        onExternalAbortForSse = () => sseAbortController?.abort();
        if (opts.signal.aborted) sseAbortController.abort();
        else opts.signal.addEventListener?.('abort', onExternalAbortForSse, { once: true });
      }
      const { headers: sseGetHeaders, hasConfiguredCredentials: sseHasCreds } = buildHeadersMeta({ isSseGet: true });
      const sseRes = await fetchWithNetPolicy(
        rawUrl,
        {
          method: 'GET',
          headers: sseGetHeaders,
          signal: sseAbortController.signal,
        },
        { ...netOpts, timeoutMs: remainingTimeoutMs(), purpose: 'live MCP SSE probe' }
      );
      const sseStatus = Number(sseRes?.status ?? 0) || null;
      if (sseStatus && sseStatus >= 300 && sseStatus < 400) {
        await cancelResponseBody(sseRes);
        return {
          ...baseRecord,
          httpStatus: sseStatus,
          status: 'error',
          severity: 'error',
          error: `Remote MCP SSE endpoint redirected (HTTP ${sseStatus}); redirects are blocked to keep credentials on-origin`,
          latencyMs: Date.now() - startedAt,
        };
      }
      if (sseStatus === 401 || sseStatus === 403) {
        await cancelResponseBody(sseRes);
        const authResult = classifyHttpAuthFailure(sseRes, sseStatus, sseHasCreds);
        return {
          ...baseRecord,
          httpStatus: sseStatus,
          ...authResult,
          latencyMs: Date.now() - startedAt,
        };
      }
      if (sseStatus !== 405) {
        if (!sseRes?.ok) {
          await cancelResponseBody(sseRes);
          return {
            ...baseRecord,
            httpStatus: sseStatus,
            status: 'error',
            severity: 'error',
            error: `Remote MCP SSE endpoint returned HTTP ${sseStatus ?? 'error'}`,
            latencyMs: Date.now() - startedAt,
          };
        }
        const sseCt = String(sseRes?.headers?.get?.('content-type') || '').toLowerCase();
        if (!sseCt.includes('text/event-stream')) {
          await cancelResponseBody(sseRes);
          return {
            ...baseRecord,
            httpStatus: sseStatus,
            status: 'reachable',
            severity: 'info',
            error: null,
            note: `Legacy SSE endpoint returned HTTP ${sseStatus} (non-event-stream; handshake not probed)`,
            latencyMs: Date.now() - startedAt,
          };
        }

        sseChannel = createLegacySseChannel(sseRes, MAX_STDIO_RESPONSE_BYTES);
        const epWait = await sseChannel.waitForEndpoint(Math.min(remainingTimeoutMs(), 1500));
        if (!epWait.ok || !epWait.value) {
          return {
            ...baseRecord,
            httpStatus: sseStatus,
            status: 'reachable',
            severity: 'info',
            error: null,
            note: 'Legacy SSE endpoint is reachable (text/event-stream opened; no endpoint event received)',
            latencyMs: Date.now() - startedAt,
          };
        }

        let endpointUrl;
        try {
          endpointUrl = new URL(epWait.value, parsedUrl);
        } catch {
          return {
            ...baseRecord,
            httpStatus: sseStatus,
            status: 'error',
            severity: 'error',
            error: 'Legacy SSE server returned an invalid endpoint URI',
            latencyMs: Date.now() - startedAt,
          };
        }
        if (endpointUrl.origin !== parsedUrl.origin) {
          return {
            ...baseRecord,
            httpStatus: sseStatus,
            status: 'error',
            severity: 'error',
            error: 'Legacy SSE endpoint redirected to a different origin; cross-origin endpoints are blocked',
            latencyMs: Date.now() - startedAt,
          };
        }

        const sendSseRpc = async (payload, expectedId, extraHeaders = {}) => {
          const { headers: postHeaders, hasConfiguredCredentials: postCreds } = buildHeadersMeta(extraHeaders);
          const postRes = await fetchWithNetPolicy(
            endpointUrl.href,
            {
              method: 'POST',
              headers: postHeaders,
              body: JSON.stringify(payload),
              signal: opts.signal || undefined,
            },
            { ...netOpts, timeoutMs: remainingTimeoutMs(), purpose: 'live MCP SSE JSON-RPC' }
          );
          const postStatus = Number(postRes?.status ?? 0) || null;
          if (postStatus && postStatus >= 300 && postStatus < 400) {
            await cancelResponseBody(postRes);
            return {
              ok: false,
              earlyReturn: {
                ...baseRecord,
                httpStatus: postStatus,
                status: 'error',
                severity: 'error',
                error: `Legacy SSE message endpoint redirected (HTTP ${postStatus}); redirects are blocked`,
                latencyMs: Date.now() - startedAt,
              },
            };
          }
          if (postStatus === 401 || postStatus === 403) {
            await cancelResponseBody(postRes);
            return {
              ok: false,
              earlyReturn: {
                ...baseRecord,
                httpStatus: postStatus,
                ...classifyHttpAuthFailure(postRes, postStatus, postCreds),
                latencyMs: Date.now() - startedAt,
              },
            };
          }
          if (postStatus === 404 || postStatus === 405) {
            await cancelResponseBody(postRes);
            return {
              ok: false,
              earlyReturn: {
                ...baseRecord,
                httpStatus: postStatus,
                status: 'reachable',
                severity: 'info',
                error: null,
                note: `Legacy SSE event-stream opened; message POST endpoint returned HTTP ${postStatus} (not probed)`,
                latencyMs: Date.now() - startedAt,
              },
            };
          }
          if (!postRes?.ok) {
            await cancelResponseBody(postRes);
            return {
              ok: false,
              earlyReturn: {
                ...baseRecord,
                httpStatus: postStatus,
                status: 'error',
                severity: 'error',
                error: `Legacy SSE message POST returned HTTP ${postStatus ?? 'error'}`,
                latencyMs: Date.now() - startedAt,
              },
            };
          }
          if (expectedId === null) {
            await cancelResponseBody(postRes);
            return { ok: true, httpStatus: postStatus, message: null };
          }
          // Hybrid servers may return the JSON-RPC response directly on POST 200; standard SSE returns 202 and sends on GET stream.
          const postCt = String(postRes?.headers?.get?.('content-type') || '').toLowerCase();
          if (postStatus === 200 && (postCt.includes('application/json') || postCt.includes('text/event-stream'))) {
            const direct = await readHttpJsonRpcResponse(postRes, {
              expectedId,
              maxBytes: MAX_STDIO_RESPONSE_BYTES,
            });
            if (direct.ok && direct.message) {
              return { ok: true, httpStatus: postStatus, message: direct.message };
            }
          } else {
            await cancelResponseBody(postRes);
          }
          const sseMsg = await sseChannel.waitForRpcId(expectedId, remainingTimeoutMs());
          if (!sseMsg.ok || !sseMsg.value) {
            return {
              ok: false,
              earlyReturn: {
                ...baseRecord,
                httpStatus: postStatus || sseStatus,
                status: 'error',
                severity: 'error',
                error: sseMsg.error || 'SSE stream did not return a matching JSON-RPC response',
                latencyMs: Date.now() - startedAt,
              },
            };
          }
          return { ok: true, httpStatus: postStatus || sseStatus, message: sseMsg.value };
        };

        const sseInit = await sendSseRpc(initPayload, 1);
        if (!sseInit.ok) return sseInit.earlyReturn;
        if (sseInit.message?.error) {
          const code = typeof sseInit.message.error?.code === 'number' ? sseInit.message.error.code : 'unknown';
          return {
            ...baseRecord,
            httpStatus: sseInit.httpStatus,
            status: 'error',
            severity: 'error',
            error: `initialize failed (JSON-RPC error ${code})`,
            latencyMs: Date.now() - startedAt,
          };
        }
        if (!sseInit.message?.result || typeof sseInit.message.result !== 'object' || Array.isArray(sseInit.message.result)) {
          return {
            ...baseRecord,
            httpStatus: sseInit.httpStatus,
            status: 'error',
            severity: 'error',
            error: 'Invalid initialize response (missing result object)',
            latencyMs: Date.now() - startedAt,
          };
        }

        const sseInitResult = sseInit.message.result;
        const sseServerInfo =
          sseInitResult.serverInfo && typeof sseInitResult.serverInfo === 'object'
            ? {
                name: typeof sseInitResult.serverInfo.name === 'string'
                  ? sanitizeIdentifier(sseInitResult.serverInfo.name, homeDir, 80)
                  : null,
                version: typeof sseInitResult.serverInfo.version === 'string'
                  ? sanitizeIdentifier(sseInitResult.serverInfo.version, homeDir, 40)
                  : null,
              }
            : null;
        if (typeof sseInitResult.protocolVersion === 'string' && SAFE_PROTOCOL_VERSION_RE.test(sseInitResult.protocolVersion.trim())) {
          negotiatedProtocolVersion = sseInitResult.protocolVersion.trim();
        }
        const effectiveProto = negotiatedProtocolVersion || MCP_PROTOCOL_VERSION;

        try {
          await sendSseRpc(
            { jsonrpc: '2.0', method: 'notifications/initialized' },
            null,
            { protocolVersion: effectiveProto }
          );
        } catch {
          // Non-fatal
        }

        /** @type {any[]} */
        const sseTools = [];
        const seenCursors = new Set();
        let cursor = null;
        let reqId = 2;
        let pagesFetched = 0;
        let totalToolBytes = 0;
        let toolsTruncated = false;
        let lastHttpStatus = sseInit.httpStatus;
        let customNote = null;

        while (pagesFetched < MAX_TOOLS_LIST_PAGES) {
          const remMs = timeoutMs - (Date.now() - startedAt);
          if (remMs <= 50) {
            if (pagesFetched > 0) {
              toolsTruncated = true;
              break;
            }
            return {
              ...baseRecord,
              httpStatus: lastHttpStatus,
              serverInfo: sseServerInfo,
              protocolVersion: negotiatedProtocolVersion,
              status: 'timeout',
              severity: 'warn',
              error: `Remote MCP handshake timed out after ${timeoutMs}ms`,
              latencyMs: Date.now() - startedAt,
            };
          }
          const toolsStep = await sendSseRpc(
            {
              jsonrpc: '2.0',
              id: reqId,
              method: 'tools/list',
              params: cursor ? { cursor } : {},
            },
            reqId,
            { protocolVersion: effectiveProto }
          );
          if (!toolsStep.ok) {
            return {
              ...toolsStep.earlyReturn,
              serverInfo: sseServerInfo,
              protocolVersion: negotiatedProtocolVersion,
            };
          }
          lastHttpStatus = toolsStep.httpStatus || lastHttpStatus;
          if (toolsStep.message?.error) {
            if (toolsStep.message.error.code === -32601 && pagesFetched === 0) {
              customNote = 'Server does not implement tools/list';
              break;
            }
            const code = typeof toolsStep.message.error?.code === 'number' ? toolsStep.message.error.code : 'unknown';
            return {
              ...baseRecord,
              httpStatus: lastHttpStatus,
              serverInfo: sseServerInfo,
              protocolVersion: negotiatedProtocolVersion,
              status: 'error',
              severity: 'error',
              error: `tools/list failed (JSON-RPC error ${code})`,
              latencyMs: Date.now() - startedAt,
            };
          }
          if (!toolsStep.message?.result || typeof toolsStep.message.result !== 'object' || !Array.isArray(toolsStep.message.result.tools)) {
            return {
              ...baseRecord,
              httpStatus: lastHttpStatus,
              serverInfo: sseServerInfo,
              protocolVersion: negotiatedProtocolVersion,
              status: 'error',
              severity: 'error',
              error: 'Invalid tools/list response (missing tools array)',
              latencyMs: Date.now() - startedAt,
            };
          }
          pagesFetched++;
          for (const t of toolsStep.message.result.tools) {
            const bytes = Buffer.byteLength(JSON.stringify(t ?? null), 'utf8');
            if (totalToolBytes + bytes > MAX_STDIO_RESPONSE_BYTES) {
              toolsTruncated = true;
              break;
            }
            totalToolBytes += bytes;
            sseTools.push(t);
          }
          if (toolsTruncated) break;
          const nextCursor =
            typeof toolsStep.message.result.nextCursor === 'string' && toolsStep.message.result.nextCursor.length > 0
              ? toolsStep.message.result.nextCursor
              : null;
          if (!nextCursor) break;
          if (pagesFetched >= MAX_TOOLS_LIST_PAGES || seenCursors.has(nextCursor)) {
            toolsTruncated = true;
            break;
          }
          seenCursors.add(nextCursor);
          cursor = nextCursor;
          reqId++;
        }

        return buildToolsOkResult(sseTools, {
          httpStatus: lastHttpStatus,
          serverInfo: sseServerInfo,
          protocolVersion: negotiatedProtocolVersion,
          toolsTruncated,
          customNote,
        });
      }
      // GET returned 405: fall through to Streamable HTTP POST below
      await cancelResponseBody(sseRes);
    }

    const { headers: initHeaders, hasConfiguredCredentials: initHasCreds } = buildHeadersMeta();
    const initRes = await fetchWithNetPolicy(
      rawUrl,
      {
        method: 'POST',
        headers: initHeaders,
        body: JSON.stringify(initPayload),
        signal: opts.signal || undefined,
      },
      { ...netOpts, timeoutMs: remainingTimeoutMs(), purpose: 'live MCP HTTP initialize' }
    );

    const httpStatus = Number(initRes?.status ?? 0) || null;
    if (httpStatus && httpStatus >= 300 && httpStatus < 400) {
      await cancelResponseBody(initRes);
      return {
        ...baseRecord,
        httpStatus,
        status: 'error',
        severity: 'error',
        error: `Remote MCP endpoint redirected (HTTP ${httpStatus}); redirects are blocked to keep credentials on-origin`,
        latencyMs: Date.now() - startedAt,
      };
    }
    if (httpStatus === 401 || httpStatus === 403) {
      await cancelResponseBody(initRes);
      const authResult = classifyHttpAuthFailure(initRes, httpStatus, initHasCreds);
      return {
        ...baseRecord,
        httpStatus,
        ...authResult,
        latencyMs: Date.now() - startedAt,
      };
    }
    if (httpStatus === 405 || (baseRecord.transport === 'sse' && httpStatus === 404)) {
      await cancelResponseBody(initRes);
      return {
        ...baseRecord,
        httpStatus,
        status: 'reachable',
        severity: 'info',
        error: null,
        note: `Endpoint returned HTTP ${httpStatus} on POST (streamable HTTP handshake unsupported; legacy GET SSE not probed)`,
        latencyMs: Date.now() - startedAt,
      };
    }
    if (!initRes?.ok) {
      await cancelResponseBody(initRes);
      return {
        ...baseRecord,
        httpStatus,
        status: 'error',
        severity: 'error',
        error: `Remote MCP initialize returned HTTP ${httpStatus ?? 'error'}`,
        latencyMs: Date.now() - startedAt,
      };
    }

    const rawSessionId = initRes.headers?.get?.('mcp-session-id') || null;
    sessionId = typeof rawSessionId === 'string' && rawSessionId.trim() && !CTRL_CHAR_RE.test(rawSessionId)
      ? rawSessionId.trim()
      : null;

    const parsedInit = await readHttpJsonRpcResponse(initRes, {
      expectedId: 1,
      maxBytes: MAX_STDIO_RESPONSE_BYTES,
    });
    if (!parsedInit.ok || !parsedInit.message) {
      return {
        ...baseRecord,
        httpStatus,
        status: 'error',
        severity: 'error',
        error: parsedInit.error || 'Invalid initialize response from HTTP MCP server',
        latencyMs: Date.now() - startedAt,
      };
    }
    if (parsedInit.message.error) {
      const code = typeof parsedInit.message.error?.code === 'number' ? parsedInit.message.error.code : 'unknown';
      return {
        ...baseRecord,
        httpStatus,
        status: 'error',
        severity: 'error',
        error: `initialize failed (JSON-RPC error ${code})`,
        latencyMs: Date.now() - startedAt,
      };
    }
    if (!parsedInit.message.result || typeof parsedInit.message.result !== 'object' || Array.isArray(parsedInit.message.result)) {
      return {
        ...baseRecord,
        httpStatus,
        status: 'error',
        severity: 'error',
        error: 'Invalid initialize response (missing result object)',
        latencyMs: Date.now() - startedAt,
      };
    }

    const initResult = parsedInit.message.result;
    const serverInfo =
      initResult.serverInfo && typeof initResult.serverInfo === 'object'
        ? {
            name: typeof initResult.serverInfo.name === 'string'
              ? sanitizeIdentifier(initResult.serverInfo.name, homeDir, 80)
              : null,
            version: typeof initResult.serverInfo.version === 'string'
              ? sanitizeIdentifier(initResult.serverInfo.version, homeDir, 40)
              : null,
          }
        : null;
    if (typeof initResult.protocolVersion === 'string' && SAFE_PROTOCOL_VERSION_RE.test(initResult.protocolVersion.trim())) {
      negotiatedProtocolVersion = initResult.protocolVersion.trim();
    }
    const effectiveProto = negotiatedProtocolVersion || MCP_PROTOCOL_VERSION;

    try {
      const notifRes = await fetchWithNetPolicy(
        rawUrl,
        {
          method: 'POST',
          headers: buildHeadersMeta({ sessionId, protocolVersion: effectiveProto }).headers,
          body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
          signal: opts.signal || undefined,
        },
        { ...netOpts, timeoutMs: Math.min(remainingTimeoutMs(), 2000), purpose: 'live MCP HTTP initialized' }
      );
      await cancelResponseBody(notifRes);
    } catch {
      // Non-fatal for servers that do not acknowledge initialized notifications
    }

    /** @type {any[]} */
    const allTools = [];
    const seenCursors = new Set();
    let cursor = null;
    let reqId = 2;
    let pagesFetched = 0;
    let totalToolBytes = 0;
    let toolsTruncated = false;
    let lastHttpStatus = httpStatus;
    let customNote = null;

    while (pagesFetched < MAX_TOOLS_LIST_PAGES) {
      const remMs = timeoutMs - (Date.now() - startedAt);
      if (remMs <= 50) {
        if (pagesFetched > 0) {
          toolsTruncated = true;
          break;
        }
        return {
          ...baseRecord,
          httpStatus: lastHttpStatus,
          serverInfo,
          protocolVersion: negotiatedProtocolVersion,
          status: 'timeout',
          severity: 'warn',
          error: `Remote MCP handshake timed out after ${timeoutMs}ms`,
          latencyMs: Date.now() - startedAt,
        };
      }

      const { headers: toolsHeaders, hasConfiguredCredentials: toolsHasCreds } = buildHeadersMeta({
        sessionId,
        protocolVersion: effectiveProto,
      });
      const toolsRes = await fetchWithNetPolicy(
        rawUrl,
        {
          method: 'POST',
          headers: toolsHeaders,
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: reqId,
            method: 'tools/list',
            params: cursor ? { cursor } : {},
          }),
          signal: opts.signal || undefined,
        },
        { ...netOpts, timeoutMs: remMs, purpose: 'live MCP HTTP tools/list' }
      );
      lastHttpStatus = Number(toolsRes?.status ?? 0) || lastHttpStatus;
      if (lastHttpStatus >= 300 && lastHttpStatus < 400) {
        await cancelResponseBody(toolsRes);
        return {
          ...baseRecord,
          httpStatus: lastHttpStatus,
          serverInfo,
          protocolVersion: negotiatedProtocolVersion,
          status: 'error',
          severity: 'error',
          error: `Remote MCP tools/list redirected (HTTP ${lastHttpStatus}); redirects are blocked`,
          latencyMs: Date.now() - startedAt,
        };
      }
      if (lastHttpStatus === 401 || lastHttpStatus === 403) {
        await cancelResponseBody(toolsRes);
        const authResult = classifyHttpAuthFailure(toolsRes, lastHttpStatus, toolsHasCreds);
        return {
          ...baseRecord,
          httpStatus: lastHttpStatus,
          serverInfo,
          protocolVersion: negotiatedProtocolVersion,
          ...authResult,
          latencyMs: Date.now() - startedAt,
        };
      }
      if (!toolsRes?.ok) {
        await cancelResponseBody(toolsRes);
        return {
          ...baseRecord,
          httpStatus: lastHttpStatus,
          serverInfo,
          protocolVersion: negotiatedProtocolVersion,
          status: 'error',
          severity: 'error',
          error: `Remote MCP tools/list returned HTTP ${lastHttpStatus ?? 'error'}`,
          latencyMs: Date.now() - startedAt,
        };
      }

      const parsedTools = await readHttpJsonRpcResponse(toolsRes, {
        expectedId: reqId,
        maxBytes: Math.max(1024, MAX_STDIO_RESPONSE_BYTES - totalToolBytes),
      });
      if (!parsedTools.ok || !parsedTools.message) {
        return {
          ...baseRecord,
          httpStatus: lastHttpStatus,
          serverInfo,
          protocolVersion: negotiatedProtocolVersion,
          status: 'error',
          severity: 'error',
          error: parsedTools.error || 'Invalid tools/list response from HTTP MCP server',
          latencyMs: Date.now() - startedAt,
        };
      }
      if (parsedTools.message.error) {
        if (parsedTools.message.error.code === -32601 && pagesFetched === 0) {
          customNote = 'Server does not implement tools/list';
          break;
        }
        const code = typeof parsedTools.message.error?.code === 'number' ? parsedTools.message.error.code : 'unknown';
        return {
          ...baseRecord,
          httpStatus: lastHttpStatus,
          serverInfo,
          protocolVersion: negotiatedProtocolVersion,
          status: 'error',
          severity: 'error',
          error: `tools/list failed (JSON-RPC error ${code})`,
          latencyMs: Date.now() - startedAt,
        };
      }
      if (!parsedTools.message.result || typeof parsedTools.message.result !== 'object' || !Array.isArray(parsedTools.message.result.tools)) {
        return {
          ...baseRecord,
          httpStatus: lastHttpStatus,
          serverInfo,
          protocolVersion: negotiatedProtocolVersion,
          status: 'error',
          severity: 'error',
          error: 'Invalid tools/list response (missing tools array)',
          latencyMs: Date.now() - startedAt,
        };
      }

      pagesFetched++;
      for (const t of parsedTools.message.result.tools) {
        const bytes = Buffer.byteLength(JSON.stringify(t ?? null), 'utf8');
        if (totalToolBytes + bytes > MAX_STDIO_RESPONSE_BYTES) {
          toolsTruncated = true;
          break;
        }
        totalToolBytes += bytes;
        allTools.push(t);
      }
      if (toolsTruncated) break;

      const nextCursor =
        typeof parsedTools.message.result.nextCursor === 'string' && parsedTools.message.result.nextCursor.length > 0
          ? parsedTools.message.result.nextCursor
          : null;
      if (!nextCursor) break;
      if (pagesFetched >= MAX_TOOLS_LIST_PAGES || seenCursors.has(nextCursor)) {
        toolsTruncated = true;
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
      reqId++;
    }

    return buildToolsOkResult(allTools, {
      httpStatus: lastHttpStatus,
      serverInfo,
      protocolVersion: negotiatedProtocolVersion,
      toolsTruncated,
      customNote,
    });
  } catch (err) {
    if (opts.signal?.aborted) {
      return {
        ...baseRecord,
        status: 'aborted',
        severity: 'info',
        error: 'Probe aborted',
        latencyMs: Date.now() - startedAt,
      };
    }
    if (isOfflineError(err)) {
      return {
        ...baseRecord,
        status: 'skipped',
        severity: 'info',
        offline: true,
        skippedReason: 'offline-mode',
        note: 'Skipped HTTP MCP probe (offline mode enabled)',
        error: null,
        latencyMs: Date.now() - startedAt,
      };
    }
    const isTimeout = err?.name === 'AbortError' || /timed?\s*out/i.test(String(err?.message || ''));
    const isRedirect = /redirect/i.test(String(err?.message || ''));
    const errCode = typeof err?.code === 'string' && err.code ? ` (${err.code})` : '';
    return {
      ...baseRecord,
      status: isTimeout ? 'timeout' : 'error',
      severity: isTimeout ? 'warn' : 'error',
      error: isTimeout
        ? `Remote MCP handshake timed out after ${timeoutMs}ms`
        : isRedirect
          ? 'Remote MCP endpoint attempted redirect; redirects are blocked to keep credentials on-origin'
          : `Remote MCP connection failed${errCode}`,
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    if (opts.signal && onExternalAbortForSse) {
      try {
        opts.signal.removeEventListener?.('abort', onExternalAbortForSse);
      } catch {}
    }
    if (sseAbortController) {
      try {
        sseAbortController.abort();
      } catch {}
    }
    if (sseChannel) {
      await sseChannel.close().catch(() => {});
    }
    if (sessionId && !opts.signal?.aborted) {
      try {
        const delRes = await fetchWithNetPolicy(
          rawUrl,
          {
            method: 'DELETE',
            headers: buildHeadersMeta({
              sessionId,
              protocolVersion: negotiatedProtocolVersion || MCP_PROTOCOL_VERSION,
            }).headers,
            signal: opts.signal || undefined,
          },
          { ...netOpts, timeoutMs: 500, purpose: 'live MCP HTTP session close' }
        );
        await cancelResponseBody(delRes);
      } catch {
        // Ignore session teardown errors
      }
    }
  }
}

/**
 * Run opt-in live MCP server handshake and context-cost probes across discovered or supplied servers.
 * Enforces the workspace/repo-scoped MCP safety guard unless `allowWorkspaceMcp: true` is explicitly passed.
 *
 * @param {{
 *   servers?: Array<Record<string, any>> | null,
 *   ecosystem?: Record<string, any> | null,
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   appDataDir?: string | null,
 *   localAppDataDir?: string | null,
 *   env?: Record<string, string | undefined>,
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   allowWorkspaceMcp?: boolean,
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   appVersion?: string,
 *   warnTokens?: number,
 *   errorTokens?: number,
 *   concurrency?: number,
 *   maxClaudeJsonBytes?: number,
 *   spawnFn?: typeof spawn,
 *   fetchFn?: typeof fetch,
 *   debugLog?: ((msg: string, details?: unknown) => void) | null,
 * }} [opts]
 */
export async function probeMcpServersLive(opts = {}) {
  const allowWorkspaceMcp = Boolean(opts.allowWorkspaceMcp);
  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : opts.homeDir === null
        ? null
        : os.homedir();
  const cwd =
    typeof opts.cwd === 'string' && opts.cwd.trim()
      ? opts.cwd.trim()
      : opts.cwd === null
        ? null
        : process.cwd();
  const warnTokens = Number.isFinite(opts.warnTokens) ? Number(opts.warnTokens) : DEFAULT_MCP_CONTEXT_WARN_TOKENS;
  const errorTokens = Number.isFinite(opts.errorTokens) ? Number(opts.errorTokens) : DEFAULT_MCP_CONTEXT_ERROR_TOKENS;
  const maxConcurrency =
    Number.isInteger(opts.concurrency) && opts.concurrency > 0
      ? Math.min(opts.concurrency, 8)
      : MAX_CONCURRENT_MCP_PROBES;

  const targets = collectLiveMcpTargets({
    servers: opts.servers,
    ecosystem: opts.ecosystem,
    homeDir,
    cwd,
    appDataDir: opts.appDataDir,
    localAppDataDir: opts.localAppDataDir,
    env: opts.env,
    maxClaudeJsonBytes: opts.maxClaudeJsonBytes,
  });

  /** @type {Array<Record<string, any>>} */
  const results = Array.from({ length: targets.length });
  let nextIdx = 0;

  const probeOne = async (target) => {
    const redactedCfg = target.configPath ? redactSensitiveOutput(target.configPath, homeDir) : null;
    const redactedProj = target.projectPath ? redactSensitiveOutput(target.projectPath, homeDir) : null;
    const baseSkip = {
      name: target.name,
      source: target.source,
      harnessId: target.harnessId,
      transport: target.transport,
      scope: target.scope,
      workspaceScoped: Boolean(target.workspaceScoped),
      projectPath: redactedProj,
      rawProjectPath: target.projectPath || null,
      configPath: redactedCfg,
      rawConfigPath: target.configPath || null,
      toolCount: null,
      contextTokens: null,
      contextCostLevel: 'none',
      latencyMs: 0,
      serverInfo: null,
      protocolVersion: null,
      status: 'skipped',
      severity: 'info',
      error: null,
    };

    if (target.disabled || target.enabled === false) {
      return {
        ...baseSkip,
        note:
          target.disabledReason === 'excluded'
            ? 'Server is excluded by harness MCP configuration'
            : 'Server is disabled in configuration',
        skippedReason: 'disabled',
      };
    }

    if (target.configUnreadableReason) {
      return {
        ...baseSkip,
        note: `Skipped because full MCP configuration could not be read (${target.configUnreadableReason})`,
        skippedReason: 'config-unreadable',
      };
    }

    if (target.unsupportedConfig) {
      return {
        ...baseSkip,
        note: 'Skipped because MCP configuration uses unsupported syntax',
        skippedReason: 'unsupported-config',
      };
    }

    if (target.workspaceScoped && !allowWorkspaceMcp) {
      opts.debugLog?.('live-probe:mcp-skipped-workspace', {
        name: target.name,
        harnessId: target.harnessId,
        scope: target.scope,
      });
      return {
        ...baseSkip,
        workspaceScoped: true,
        note: 'Skipped workspace/repo-scoped MCP server for safety. Re-run with --live --allow-workspace-mcp to opt in.',
        skippedReason: 'workspace-opt-in-required',
      };
    }

    if (target.notApproved) {
      return {
        ...baseSkip,
        note: 'Skipped project MCP server because it is not approved in harness configuration',
        skippedReason: 'not-approved',
      };
    }

    if (isRemoteTransport(target.transport)) {
      return await probeHttpMcpServer(target, {
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        appVersion: opts.appVersion,
        homeDir,
        env: opts.env,
        ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
        ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
        allowWorkspaceMcp,
        fetchFn: opts.fetchFn,
        warnTokens,
        errorTokens,
        debugLog: opts.debugLog,
      });
    }

    return await probeStdioMcpServer(target, {
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      appVersion: opts.appVersion,
      homeDir,
      cwd,
      env: opts.env,
      ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
      ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
      allowWorkspaceMcp,
      spawnFn: opts.spawnFn,
      warnTokens,
      errorTokens,
    });
  };

  const worker = async () => {
    while (nextIdx < targets.length) {
      const idx = nextIdx++;
      results[idx] = await probeOne(targets[idx]);
    }
  };

  const workerCount = Math.min(maxConcurrency, Math.max(1, targets.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  /** @type {Array<Record<string, any>>} */
  const items = [];
  let probed = 0;
  let healthy = 0;
  let reachable = 0;
  let failed = 0;
  let timedOut = 0;
  let skipped = 0;
  let skippedWorkspace = 0;
  let highContextCount = 0;
  let totalTools = 0;
  let totalContextTokens = 0;

  for (const r of results) {
    if (!r) continue;
    // Stable per-server key including project identity so multi-project entries in ~/.claude.json never collide
    const serverKeyId = `${r.harnessId}:${r.name}:${r.configPath || ''}:${r.rawProjectPath || ''}`;

    if (r.status === 'skipped') {
      skipped++;
      if (r.skippedReason === 'workspace-opt-in-required') {
        skippedWorkspace++;
        items.push({
          key: `mcp-live-skipped:${serverKeyId}`,
          kind: 'mcp-live-skipped',
          severity: 'info',
          title: `Skipped workspace MCP server: ${r.name} (${r.source})`,
          subtitle: 'opt-in required',
          detail: `Workspace/repo-scoped MCP server "${r.name}" was skipped for safety. Re-run with \`hm doctor --live --allow-workspace-mcp\` to probe repository MCP servers.`,
          harness: r.harnessId,
          path: r.rawConfigPath || null,
          sizeBytes: 0,
          actions: [],
        });
      }
      continue;
    }

    if (r.status === 'aborted' || r.status === 'offline') {
      skipped++;
      continue;
    }

    probed++;
    if (r.status === 'ok') {
      healthy++;
      totalTools += Number(r.toolCount || 0);
      totalContextTokens += Number(r.contextTokens || 0);
      if (r.contextCostLevel === 'high' || r.contextCostLevel === 'elevated') {
        highContextCount++;
        const isHigh = r.contextCostLevel === 'high';
        const threshold = isHigh ? errorTokens : warnTokens;
        items.push({
          key: `mcp-context-cost:${serverKeyId}`,
          kind: 'mcp-context-cost',
          severity: isHigh ? 'error' : 'warn',
          title: `High MCP context cost: ${r.name} (${r.source})`,
          subtitle: `~${r.contextTokens} tokens (${r.toolCount} tools)`,
          detail: `MCP server "${r.name}" exposes ${r.toolCount} tool(s) consuming ~${r.contextTokens} estimated context tokens (exceeds ${threshold} token threshold). Disable unused tools or trim server scope to save context window.`,
          harness: r.harnessId,
          path: r.rawConfigPath || null,
          sizeBytes: 0,
          actions: [],
        });
      }
    } else if (r.status === 'reachable') {
      reachable++;
    } else if (r.status === 'timeout') {
      timedOut++;
      items.push({
        key: `mcp-live-timeout:${serverKeyId}`,
        kind: 'mcp-live-timeout',
        severity: 'warn',
        title: `MCP handshake timed out: ${r.name} (${r.source})`,
        subtitle: `${r.latencyMs}ms timeout`,
        detail: r.error || `MCP server "${r.name}" did not respond within the live probe timeout.`,
        harness: r.harnessId,
        path: r.rawConfigPath || null,
        sizeBytes: 0,
        actions: [],
      });
    } else {
      failed++;
      items.push({
        key: `mcp-live-error:${serverKeyId}`,
        kind: 'mcp-live-error',
        severity: 'error',
        title: `MCP live probe failed: ${r.name} (${r.source})`,
        subtitle: r.transport,
        detail: r.error || `MCP server "${r.name}" failed live JSON-RPC handshake.`,
        harness: r.harnessId,
        path: r.rawConfigPath || null,
        sizeBytes: 0,
        actions: [],
      });
    }
  }

  return {
    servers: results.filter(Boolean).map(({ rawConfigPath: _rawCfg, rawProjectPath: _rawProj, ...pub }) => pub),
    items,
    summary: {
      total: targets.length,
      probed,
      healthy,
      reachable,
      failed,
      timedOut,
      skipped,
      skippedWorkspace,
      highContextCount,
      totalTools,
      totalContextTokens,
    },
  };
}

/**
 * Decode ONLY the numeric `exp` claim (Unix epoch milliseconds) from a JWT string,
 * immediately discarding the payload so no secret or PII is retained.
 *
 * @param {unknown} rawToken
 * @returns {number | null}
 */
export function extractJwtExpiryMs(rawToken) {
  if (typeof rawToken !== 'string') return null;
  const trimmed = rawToken.trim();
  if (!JWT_TOKEN_RE.test(trimmed)) return null;
  const parts = trimmed.split('.');
  if (parts.length !== 3) return null;
  try {
    const decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(decoded);
    const exp = payload?.exp;
    if (typeof exp === 'number' && Number.isFinite(exp) && exp > 1_000_000_000 && exp < 9_999_999_999) {
      return Math.round(exp * 1000);
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Parse an explicit expiry timestamp field value into epoch milliseconds.
 *
 * @param {unknown} val
 * @returns {number | null}
 */
function parseExpiryTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    if (val >= 1_000_000_000 && val <= 9_999_999_999) {
      return Math.round(val * 1000);
    }
    if (val >= 1_000_000_000_000 && val <= 99_999_999_999_999) {
      return Math.round(val);
    }
    return null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    if (/^\d{10,14}$/.test(trimmed)) {
      return parseExpiryTimestampMs(Number(trimmed));
    }
    if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed) && parsed > 1_000_000_000_000) {
        return parsed;
      }
    }
  }
  return null;
}

/**
 * Return true if an auth credential object contains a non-empty refresh credential
 * (`refresh_token`, `refreshToken`, or OAuth `refresh`).
 *
 * @param {any} obj
 * @param {string | null} nodeType
 * @returns {boolean}
 */
function hasRefreshCredentialOnObject(obj, nodeType) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (nodeType === 'api') return false;
  for (const [k, v] of Object.entries(obj)) {
    const lower = k.toLowerCase();
    if (
      lower === 'refresh_token' ||
      lower === 'refreshtoken' ||
      (lower === 'refresh' && nodeType === 'oauth')
    ) {
      if (typeof v === 'string' && v.trim().length > 0) return true;
    }
  }
  return false;
}

/**
 * Inspect a parsed auth JSON object strictly for credential presence and expiry metadata
 * without ever retaining raw token strings, emails, or account values.
 *
 * @param {any} rootObj
 * @returns {{
 *   hasOAuthData: boolean,
 *   hasApiKeyData: boolean,
 *   expiries: Array<{ expMs: number, priority: number, source: string, refreshable: boolean }>,
 *   providersWithOAuth: Set<string>,
 * }}
 */
function inspectAuthObjectMetadata(rootObj) {
  /** @type {Array<{ expMs: number, priority: number, source: string, refreshable: boolean }>} */
  const expiries = [];
  const providersWithOAuth = new Set();
  let hasOAuthData = false;
  let hasApiKeyData = false;
  let visited = 0;

  const walk = (node, depth, keyHint, parentProvider, parentType, parentHasRefresh = false) => {
    if (depth > MAX_JSON_WALK_DEPTH || visited >= MAX_JSON_WALK_NODES) return;
    if (node === null || node === undefined) return;
    visited++;

    if (typeof node === 'string') {
      const jwtExp = extractJwtExpiryMs(node);
      if (jwtExp !== null && parentType !== 'api') {
        hasOAuthData = true;
        const isIdTok = ID_TOKEN_KEY_RE.test(keyHint);
        expiries.push({ expMs: jwtExp, priority: isIdTok ? 2 : 1, source: 'jwt', refreshable: Boolean(parentHasRefresh) });
        if (parentProvider) providersWithOAuth.add(parentProvider);
      }
      return;
    }

    if (Array.isArray(node)) {
      for (const item of node) {
        if (visited >= MAX_JSON_WALK_NODES) break;
        walk(item, depth + 1, keyHint, parentProvider, parentType, parentHasRefresh);
      }
      return;
    }

    if (typeof node !== 'object') return;

    const nodeType = typeof node.type === 'string' ? node.type.trim().toLowerCase() : parentType;
    const objHasRefresh = hasRefreshCredentialOnObject(node, nodeType);
    if (nodeType === 'api' && typeof node.key === 'string' && node.key.trim().length > 0) {
      hasApiKeyData = true;
    }

    for (const [k, v] of Object.entries(node)) {
      if (visited >= MAX_JSON_WALK_NODES) break;
      const lowerKey = k.toLowerCase();
      let nextProvider = parentProvider;
      if (depth === 0 && (lowerKey === 'anthropic' || lowerKey === 'openai' || lowerKey === 'google' || lowerKey === 'gemini')) {
        nextProvider = lowerKey === 'google' ? 'gemini' : lowerKey;
      }

      if ((lowerKey === 'openai_api_key' || lowerKey === 'api_key' || lowerKey === 'apikey') && typeof v === 'string' && v.trim()) {
        hasApiKeyData = true;
      }

      if (
        nodeType !== 'api' &&
        (lowerKey === 'access_token' ||
          lowerKey === 'accesstoken' ||
          lowerKey === 'refresh_token' ||
          lowerKey === 'refreshtoken' ||
          (lowerKey === 'refresh' && nodeType === 'oauth') ||
          lowerKey === 'id_token' ||
          lowerKey === 'idtoken' ||
          lowerKey === 'claudeaioauth' ||
          lowerKey === 'oauthaccount' ||
          (lowerKey === 'type' && typeof v === 'string' && v.trim().toLowerCase() === 'oauth'))
      ) {
        if (v !== null && v !== undefined && v !== '') {
          const isEmptyObj = typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0;
          if (!isEmptyObj) {
            hasOAuthData = true;
            if (nextProvider) providersWithOAuth.add(nextProvider);
          }
        }
      }

      if (EXPIRY_KEY_RE.test(k) && nodeType !== 'api') {
        const expMs = parseExpiryTimestampMs(v);
        if (expMs !== null) {
          hasOAuthData = true;
          const prio = PRIMARY_TOKEN_KEY_RE.test(keyHint) ? 0 : 1;
          expiries.push({ expMs, priority: prio, source: 'field', refreshable: objHasRefresh });
          if (nextProvider) providersWithOAuth.add(nextProvider);
          continue;
        }
      }

      walk(v, depth + 1, k, nextProvider, nodeType, objHasRefresh);
    }
  };

  walk(rootObj, 0, '', null, null, false);
  return { hasOAuthData, hasApiKeyData, expiries, providersWithOAuth };
}

/**
 * Check if an env var is non-empty.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} varName
 * @returns {boolean}
 */
function hasNonEmptyEnv(env, varName) {
  if (!env || typeof env !== 'object') return false;
  const val = env[varName];
  return typeof val === 'string' && val.trim().length > 0;
}

/**
 * Read Gemini CLI's selected auth mode (`security.auth.selectedType`) safely.
 *
 * @param {string} homeDir
 * @returns {string | null}
 */
function readGeminiSelectedAuthTypeSafe(homeDir) {
  const res = readJsonObjectBoundedSafe(path.join(homeDir, '.gemini', 'settings.json'), true, MAX_CONFIG_READ_BYTES);
  const raw = res.ok ? res.value?.security?.auth?.selectedType : null;
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  return KNOWN_GEMINI_AUTH_TYPES.has(norm) ? norm : null;
}

/**
 * Tier-1 harness metadata definitions for live read-only auth health probes.
 *
 * @param {string} homeDir
 * @param {string | null} xdgDataHome
 * @param {Record<string, string | undefined>} env
 */
function getTier1AuthSpecs(homeDir, xdgDataHome, env) {
  const opencodeDataDir = xdgDataHome || path.join(homeDir, '.local', 'share');
  const { codexHome } = resolveCodexHomeDir(homeDir, env);
  return [
    {
      id: 'claude',
      name: 'Claude Code',
      authFiles: [
        // Scope BOTH Claude credential files to harness account fields so `mcpOAuth` or `mcpServers` tokens never trigger false Claude expiry
        { path: path.join(homeDir, '.claude', '.credentials.json'), oauthOnly: false, scopedKeys: ['claudeAiOauth', 'oauthAccount'], maxBytes: MAX_AUTH_FILE_BYTES },
        { path: path.join(homeDir, '.claude.json'), oauthOnly: true, scopedKeys: ['oauthAccount', 'claudeAiOauth'], maxBytes: MAX_CLAUDE_JSON_READ_BYTES },
      ],
      conflictEnvVars: ['ANTHROPIC_API_KEY'],
      cliProbeArgs: ['auth', 'status'],
    },
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      authFiles: codexHome
        ? [{ path: path.join(codexHome, 'auth.json'), oauthOnly: false, scopedKeys: null }]
        : [],
      conflictEnvVars: ['OPENAI_API_KEY'],
      cliProbeArgs: ['login', 'status'],
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      authFiles: [
        { path: path.join(homeDir, '.gemini', 'oauth_creds.json'), oauthOnly: false, scopedKeys: null },
        { path: path.join(homeDir, '.gemini', 'tokens.json'), oauthOnly: false, scopedKeys: null },
      ],
      conflictEnvVars: ['GEMINI_API_KEY'],
      cliProbeArgs: null,
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      authFiles: [
        { path: path.join(opencodeDataDir, 'opencode', 'auth.json'), oauthOnly: false, scopedKeys: null },
        { path: path.join(homeDir, '.config', 'opencode', 'auth.json'), oauthOnly: false, scopedKeys: null },
      ],
      conflictEnvVars: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY'],
      providerEnvMap: {
        anthropic: 'ANTHROPIC_API_KEY',
        openai: 'OPENAI_API_KEY',
        gemini: 'GEMINI_API_KEY',
      },
      cliProbeArgs: null,
    },
    {
      id: 'cursor',
      name: 'Cursor',
      authFiles: [
        { path: path.join(homeDir, '.cursor', 'auth.json'), oauthOnly: false, scopedKeys: null },
      ],
      conflictEnvVars: ['CURSOR_API_KEY'],
      cliProbeArgs: null,
    },
  ];
}

/**
 * Verify and resolve a harness CLI binary for read-only native auth status probing with `shell: false`.
 * Requires an explicit absolute path (never bare-name fallback), rejects workspace-local binaries
 * (e.g. `<repo>/node_modules/.bin/codex`) unless authorized, and unwraps verified Windows npm `.cmd` shims.
 *
 * @param {string | null | undefined} rawBin
 * @param {string[]} args
 * @param {{ cwd?: string | null, homeDir?: string | null, isRealCapture?: boolean }} opts
 * @returns {{ ok: boolean, cmd: string, args: string[], reason?: string }}
 */
function resolveCliProbeInvocation(rawBin, args, opts = {}) {
  if (typeof rawBin !== 'string' || !rawBin.trim()) {
    return { ok: false, cmd: '', args, reason: 'missing-path' };
  }
  const trimmed = rawBin.trim();
  if (!isAbsolutePathAnyPlatform(trimmed)) {
    return { ok: false, cmd: trimmed, args, reason: 'non-absolute-path' };
  }
  if (isInsideWorkspaceDir(trimmed, opts.cwd, opts.homeDir)) {
    return { ok: false, cmd: trimmed, args, reason: 'workspace-binary' };
  }
  if (opts.isRealCapture) {
    const localRes = resolveLocalPathSafe(trimmed, { rejectProtectedAuth: false });
    if (!localRes.ok || !localRes.isFile || !localRes.path) {
      return { ok: false, cmd: trimmed, args, reason: 'not-found' };
    }
    if (isInsideWorkspaceDir(localRes.path, opts.cwd, opts.homeDir)) {
      return { ok: false, cmd: trimmed, args, reason: 'workspace-binary' };
    }
  }
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(trimmed)) {
    const scriptPath = resolveWindowsNpmNodeShim(trimmed);
    if (scriptPath) {
      if (isInsideWorkspaceDir(scriptPath, opts.cwd, opts.homeDir)) {
        return { ok: false, cmd: trimmed, args, reason: 'workspace-binary' };
      }
      return { ok: true, cmd: process.execPath, args: [scriptPath, ...args] };
    }
    return { ok: false, cmd: trimmed, args, reason: 'unrecognized-windows-shim' };
  }
  return { ok: true, cmd: trimmed, args };
}

/**
 * Inspect Tier-1 harnesses (Claude Code, OpenAI Codex CLI, Gemini CLI, OpenCode, Cursor)
 * for OAuth/JWT expiry metadata, env-var override conflicts, and optional read-only native
 * CLI auth status probes. Strictly read-only and zero-leak.
 *
 * @param {{
 *   harnesses?: Array<Record<string, any>>,
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   xdgDataHome?: string | null,
 *   env?: Record<string, string | undefined>,
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   nowMs?: number,
 *   expiringSoonMs?: number,
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   runCliAuthProbes?: boolean,
 *   captureSubprocess?: typeof captureSubprocess,
 *   debugLog?: ((msg: string, details?: unknown) => void) | null,
 * }} [opts]
 * @feature subprocess
 * @boundary Probes Tier-1 harness CLI auth health via read-only subprocesses and inspects JWT expiry metadata without exposing token values.
 */
export async function probeTier1AuthHealth(opts = {}) {
  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : os.homedir();
  const cwd =
    typeof opts.cwd === 'string' && opts.cwd.trim()
      ? opts.cwd.trim()
      : opts.cwd === null
        ? null
        : process.cwd();
  const env = opts.env || process.env;
  const xdgDataHome =
    typeof opts.xdgDataHome === 'string' && opts.xdgDataHome.trim()
      ? opts.xdgDataHome.trim()
      : typeof env.XDG_DATA_HOME === 'string' && env.XDG_DATA_HOME.trim()
        ? env.XDG_DATA_HOME.trim()
        : null;
  const nowMs = Number.isFinite(opts.nowMs) ? Number(opts.nowMs) : Date.now();
  const expiringSoonMs = Number.isFinite(opts.expiringSoonMs)
    ? Number(opts.expiringSoonMs)
    : DEFAULT_AUTH_EXPIRY_SOON_MS;
  const { resolveNetworkTimeoutMs, isOfflineMode } = await loadNetModule();
  const isAuthProbeOffline = () =>
    isOfflineMode({
      env,
      ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
      ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
    });
  const timeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: opts.timeoutMs,
    defaultMs: DEFAULT_LIVE_PROBE_TIMEOUT_MS,
    env,
  });
  const runCliAuthProbes = opts.runCliAuthProbes !== false;
  const captureFn = typeof opts.captureSubprocess === 'function' ? opts.captureSubprocess : captureSubprocess;
  const isRealCapture = captureFn === captureSubprocess;
  const trustedCwd = resolveTrustedGlobalCwd(homeDir);

  const harnessById = new Map();
  for (const h of Array.isArray(opts.harnesses) ? opts.harnesses : []) {
    if (h && typeof h === 'object' && typeof h.id === 'string') {
      harnessById.set(h.id.toLowerCase(), h);
    }
  }

  const specs = getTier1AuthSpecs(homeDir, xdgDataHome, env);
  /** @type {Array<Record<string, any>>} */
  const authResults = [];
  /** @type {Array<Record<string, any>>} */
  const items = [];

  for (const spec of specs) {
    const harness = harnessById.get(spec.id) || null;
    const installed = Boolean(harness?.installed);

    let matchedAuthPath = null;
    let tokenStatus = 'missing';
    let expiresAtIso = null;
    let expiryAge = null;
    let hasOAuthCreds = false;
    let hasApiKeyCreds = false;
    let unreadableFile = null;
    const providersWithOAuth = new Set();
    /** @type {Array<{ expMs: number, priority: number, source: string, refreshable: boolean }>} */
    const collectedExpiries = [];

    for (const candidate of spec.authFiles) {
      const localCheck = resolveLocalPathSafe(candidate.path, { rejectProtectedAuth: false });
      if (!localCheck.ok || !localCheck.isFile) continue;

      const parsed = readJsonObjectBoundedSafe(
        candidate.path,
        true,
        candidate.maxBytes || MAX_AUTH_FILE_BYTES
      );
      if (!parsed.ok || !parsed.value) {
        if (!candidate.oauthOnly && !unreadableFile) {
          unreadableFile = candidate.path;
        }
        continue;
      }

      let inspectTarget = parsed.value;
      if (Array.isArray(candidate.scopedKeys)) {
        /** @type {Record<string, any>} */
        const scoped = {};
        let foundScoped = false;
        for (const k of candidate.scopedKeys) {
          if (parsed.value[k] !== undefined && parsed.value[k] !== null) {
            scoped[k] = parsed.value[k];
            foundScoped = true;
          }
        }
        if (!foundScoped) {
          if (candidate.oauthOnly) continue;
          inspectTarget = {};
        } else {
          inspectTarget = scoped;
        }
      }

      const meta = inspectAuthObjectMetadata(inspectTarget);
      if (candidate.oauthOnly && !meta.hasOAuthData) {
        continue;
      }

      if (!matchedAuthPath) matchedAuthPath = candidate.path;
      if (meta.hasOAuthData) hasOAuthCreds = true;
      if (meta.hasApiKeyData) hasApiKeyCreds = true;
      for (const p of meta.providersWithOAuth) providersWithOAuth.add(p);
      collectedExpiries.push(...meta.expiries);
    }

    if (collectedExpiries.length > 0) {
      collectedExpiries.sort((a, b) => a.priority - b.priority || a.expMs - b.expMs);
      const topPriority = collectedExpiries[0].priority;
      const primaryExpiries = collectedExpiries.filter((e) => e.priority === topPriority);
      const unrefreshableExpired = primaryExpiries.find((e) => e.expMs - nowMs <= 0 && !e.refreshable);
      const soonest = unrefreshableExpired || primaryExpiries[0];
      const deltaMs = soonest.expMs - nowMs;
      expiresAtIso = new Date(soonest.expMs).toISOString();

      if (deltaMs <= 0) {
        if (soonest.refreshable) {
          tokenStatus = 'refreshable';
          expiryAge = `access token expired ${formatDurationCompact(-deltaMs)} ago (refreshable)`;
        } else {
          tokenStatus = 'expired';
          expiryAge = `expired ${formatDurationCompact(-deltaMs)} ago`;
        }
      } else if (deltaMs <= expiringSoonMs) {
        if (soonest.refreshable) {
          tokenStatus = 'valid';
          expiryAge = `expires in ${formatDurationCompact(deltaMs)} (refreshable)`;
        } else {
          tokenStatus = 'expiring-soon';
          expiryAge = `expires in ${formatDurationCompact(deltaMs)}`;
        }
      } else {
        tokenStatus = 'valid';
        expiryAge = `expires in ${formatDurationCompact(deltaMs)}`;
      }
    } else if (matchedAuthPath) {
      if (hasOAuthCreds || hasApiKeyCreds) {
        tokenStatus = 'valid';
        expiryAge = 'no expiry metadata';
      } else {
        tokenStatus = 'unknown';
        expiryAge = 'no recognized credentials found';
      }
    } else if (unreadableFile) {
      matchedAuthPath = unreadableFile;
      tokenStatus = 'unreadable';
      expiryAge = 'unreadable auth file';
    }

    const redactedAuthPath = matchedAuthPath ? redactSensitiveOutput(matchedAuthPath, homeDir) : null;

    /** @type {Array<{ envVar: string, message: string }>} */
    const conflicts = [];
    if (hasOAuthCreds) {
      if (spec.providerEnvMap) {
        for (const [prov, envVar] of Object.entries(spec.providerEnvMap)) {
          if (providersWithOAuth.has(prov) && hasNonEmptyEnv(env, envVar)) {
            conflicts.push({
              envVar,
              message: `${envVar} is set while ${spec.name} OAuth credentials exist for ${prov}; the env var overrides subscription login.`,
            });
          }
        }
      } else if (spec.id === 'gemini') {
        if (hasNonEmptyEnv(env, 'GEMINI_API_KEY')) {
          const selectedType = readGeminiSelectedAuthTypeSafe(homeDir);
          const message =
            selectedType === 'oauth-personal'
              ? 'Both cached OAuth login state (security.auth.selectedType = "oauth-personal") and GEMINI_API_KEY coexist. Depending on CLI flags or sub-tools, GEMINI_API_KEY can conflict with OAuth credentials.'
              : selectedType === 'gemini-api-key'
                ? 'Both cached OAuth login state and GEMINI_API_KEY are present, and Gemini settings select API-key auth (security.auth.selectedType = "gemini-api-key").'
                : 'Both cached OAuth login state and GEMINI_API_KEY are present. Depending on Gemini CLI auth settings (security.auth.selectedType), these credentials can conflict or route to different billing/quota.';
          conflicts.push({ envVar: 'GEMINI_API_KEY', message });
        }
      } else {
        for (const envVar of spec.conflictEnvVars) {
          if (hasNonEmptyEnv(env, envVar)) {
            conflicts.push({
              envVar,
              message: `${envVar} is set while ${spec.name} OAuth credentials exist; ${envVar} overrides subscription login and bills API credits.`,
            });
          }
        }
      }
    }

    // Optional read-only native CLI auth status probe (verified non-workspace executable, trusted cwd,
    // fixed allowlisted status descriptions only).
    let cliStatus = 'not-run';
    let cliDetail = null;
    if (runCliAuthProbes && installed && Array.isArray(spec.cliProbeArgs) && !opts.signal?.aborted) {
      if (isAuthProbeOffline()) {
        cliStatus = 'skipped';
        cliDetail = 'Skipped native auth status probe in offline mode';
      } else {
        const inv = resolveCliProbeInvocation(harness?.activePath, spec.cliProbeArgs, {
          cwd,
          homeDir,
          isRealCapture,
        });
        if (!inv.ok) {
          if (inv.reason === 'workspace-binary') {
            cliStatus = 'skipped';
            cliDetail = 'Skipped auth status probe because detected CLI binary resides inside the workspace';
          } else if (inv.reason === 'unrecognized-windows-shim') {
            cliStatus = 'unsupported';
            cliDetail = 'Installed wrapper cannot be probed safely with shell: false';
          } else {
            cliStatus = 'unavailable';
            cliDetail = null;
          }
        } else {
          // Strip workspace-local/relative PATH entries before running native CLI auth status probes
          // so POSIX `#!/usr/bin/env node` shebangs cannot resolve a repository-local interpreter.
          /** @type {Record<string, string | undefined>} */
          const safeAuthEnv = { ...env };
          for (const k of Object.keys(safeAuthEnv)) {
            if (k.toLowerCase() === 'path' && typeof safeAuthEnv[k] === 'string') {
              safeAuthEnv[k] = filterTrustedPathEnv(safeAuthEnv[k], cwd, homeDir);
            }
          }
          const res = await captureFn(inv.cmd, inv.args, {
            timeoutMs: Math.min(timeoutMs, 5000),
            signal: opts.signal || null,
            cwd: trustedCwd,
            env: safeAuthEnv,
          });
          const combinedRaw = [res.stdout || '', res.stderr || ''].filter(Boolean).join(' ');

          if (res.aborted) {
            cliStatus = 'aborted';
            cliDetail = 'Aborted';
          } else if (res.timedOut) {
            cliStatus = 'timeout';
            cliDetail = `Auth status command timed out after ${Math.min(timeoutMs, 5000)}ms`;
          } else if (res.error && /ENOENT|spawn/i.test(res.error)) {
            cliStatus = 'unavailable';
            cliDetail = null;
          } else if (!res.ok && UNSUPPORTED_CLI_SUBCOMMAND_RE.test(combinedRaw)) {
            cliStatus = 'unsupported';
            cliDetail = 'Auth status subcommand not supported by installed version';
          } else if (UNAUTHENTICATED_OUTPUT_RE.test(combinedRaw)) {
            cliStatus = 'unauthenticated';
            cliDetail = 'Not logged in or session expired';
          } else if (res.ok) {
            cliStatus = 'authenticated';
            cliDetail = 'Authenticated';
          } else {
            cliStatus = 'error';
            cliDetail = `Auth status check exited with code ${Number.isInteger(res.code) ? res.code : 1}`;
          }
        }
      }
    }

    const severity =
      tokenStatus === 'expired'
        ? 'error'
        : tokenStatus === 'expiring-soon' ||
            tokenStatus === 'unreadable' ||
            conflicts.length > 0 ||
            cliStatus === 'unauthenticated' ||
            cliStatus === 'timeout' ||
            cliStatus === 'error'
          ? 'warn'
          : tokenStatus === 'valid' || tokenStatus === 'refreshable' || cliStatus === 'authenticated'
            ? 'ok'
            : 'info';

    const record = {
      harnessId: spec.id,
      name: spec.name,
      installed,
      authPath: redactedAuthPath,
      tokenStatus,
      expiresAt: expiresAtIso,
      expiryAge,
      hasOAuth: hasOAuthCreds,
      conflicts: conflicts.map((cf) => ({ envVar: cf.envVar, message: cf.message })),
      cliStatus,
      cliDetail,
      severity,
    };
    authResults.push(record);

    if (tokenStatus === 'expired') {
      items.push({
        key: `live-auth-expired:${spec.id}`,
        kind: 'live-auth-expired',
        severity: 'error',
        title: `${spec.name} OAuth credentials expired`,
        subtitle: expiryAge || 'expired',
        detail: `${spec.name} OAuth token at ${redactedAuthPath || 'auth file'} is ${expiryAge || 'expired'}. Re-authenticate using the harness login command.`,
        harness: spec.id,
        path: matchedAuthPath,
        sizeBytes: 0,
        actions: [],
      });
    } else if (tokenStatus === 'expiring-soon') {
      items.push({
        key: `live-auth-expired:${spec.id}`,
        kind: 'live-auth-expired',
        severity: 'warn',
        title: `${spec.name} OAuth credentials expiring soon`,
        subtitle: expiryAge || 'expiring soon',
        detail: `${spec.name} OAuth token at ${redactedAuthPath || 'auth file'} ${expiryAge || 'is expiring soon'}. Refresh or re-login before it expires.`,
        harness: spec.id,
        path: matchedAuthPath,
        sizeBytes: 0,
        actions: [],
      });
    } else if (tokenStatus === 'unreadable') {
      items.push({
        key: `live-auth-expired:${spec.id}:unreadable`,
        kind: 'live-auth-expired',
        severity: 'warn',
        title: `${spec.name} auth file unreadable`,
        subtitle: 'unreadable',
        detail: `Could not read or parse ${redactedAuthPath || 'auth file'} safely within the bounded read cap.`,
        harness: spec.id,
        path: matchedAuthPath,
        sizeBytes: 0,
        actions: [],
      });
    }

    for (const cf of conflicts) {
      items.push({
        key: `live-auth-conflict:${spec.id}:${cf.envVar}`,
        kind: 'live-auth-conflict',
        severity: 'warn',
        title: `${spec.name} env var overrides OAuth login`,
        subtitle: `${cf.envVar} overrides OAuth`,
        detail: `${cf.message} Fix: unset ${cf.envVar} (bash/zsh) or Remove-Item Env:${cf.envVar} (PowerShell).`,
        harness: spec.id,
        harnessId: spec.id,
        envVar: cf.envVar,
        path: matchedAuthPath,
        sizeBytes: 0,
        actions: [],
      });
    }

    if (cliStatus === 'unauthenticated' || cliStatus === 'timeout' || cliStatus === 'error') {
      items.push({
        key: `live-auth-status:${spec.id}`,
        kind: 'live-auth-status',
        severity: 'warn',
        title: `${spec.name} live auth status ${cliStatus}`,
        subtitle: cliStatus,
        detail: cliDetail
          ? `${spec.name} auth status check reported ${cliStatus}: ${cliDetail}`
          : `${spec.name} auth status check reported ${cliStatus}.`,
        harness: spec.id,
        path: null,
        sizeBytes: 0,
        actions: [],
      });
    }
  }

  return {
    auth: authResults,
    items,
    summary: {
      checked: authResults.length,
      expired: authResults.filter((a) => a.tokenStatus === 'expired').length,
      expiringSoon: authResults.filter((a) => a.tokenStatus === 'expiring-soon').length,
      conflicts: authResults.reduce((acc, a) => acc + a.conflicts.length, 0),
      cliChecked: authResults.filter(
        (a) => a.cliStatus !== 'not-run' && a.cliStatus !== 'unavailable' && a.cliStatus !== 'unsupported' && a.cliStatus !== 'skipped'
      ).length,
      cliIssues: authResults.filter((a) => a.cliStatus === 'unauthenticated' || a.cliStatus === 'timeout' || a.cliStatus === 'error').length,
    },
  };
}

/**
 * Unified opt-in live probe runner invoked by `hm doctor --live`.
 * Combines live MCP server handshake/context-cost probes with Tier-1 read-only auth health probes.
 *
 * @param {{
 *   harnesses?: Array<Record<string, any>>,
 *   ecosystem?: Record<string, any> | null,
 *   servers?: Array<Record<string, any>> | null,
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   appDataDir?: string | null,
 *   localAppDataDir?: string | null,
 *   xdgDataHome?: string | null,
 *   env?: Record<string, string | undefined>,
 *   offline?: boolean,
 *   configOffline?: boolean | { value: boolean, gen: number },
 *   allowWorkspaceMcp?: boolean,
 *   timeoutMs?: number,
 *   signal?: AbortSignal | null,
 *   appVersion?: string,
 *   warnTokens?: number,
 *   errorTokens?: number,
 *   nowMs?: number,
 *   expiringSoonMs?: number,
 *   runCliAuthProbes?: boolean,
 *   spawnFn?: typeof spawn,
 *   fetchFn?: typeof fetch,
 *   captureSubprocess?: typeof captureSubprocess,
 *   debugLog?: ((msg: string, details?: unknown) => void) | null,
 * }} [opts]
 */
export async function runDoctorLiveProbes(opts = {}) {
  const allowWorkspaceMcp = Boolean(opts.allowWorkspaceMcp);
  const [mcpRes, authRes] = await Promise.all([
    probeMcpServersLive({
      servers: opts.servers,
      ecosystem: opts.ecosystem,
      homeDir: opts.homeDir,
      cwd: opts.cwd,
      appDataDir: opts.appDataDir,
      localAppDataDir: opts.localAppDataDir,
      env: opts.env,
      ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
      ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
      allowWorkspaceMcp,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      appVersion: opts.appVersion,
      warnTokens: opts.warnTokens,
      errorTokens: opts.errorTokens,
      spawnFn: opts.spawnFn,
      fetchFn: opts.fetchFn,
      debugLog: opts.debugLog,
    }),
    probeTier1AuthHealth({
      harnesses: opts.harnesses,
      homeDir: opts.homeDir,
      cwd: opts.cwd,
      xdgDataHome: opts.xdgDataHome,
      env: opts.env,
      ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
      ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
      nowMs: opts.nowMs,
      expiringSoonMs: opts.expiringSoonMs,
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
      runCliAuthProbes: opts.runCliAuthProbes,
      captureSubprocess: opts.captureSubprocess,
      debugLog: opts.debugLog,
    }),
  ]);

  const items = [...mcpRes.items, ...authRes.items];
  return {
    enabled: true,
    allowWorkspaceMcp,
    mcpServers: mcpRes.servers,
    auth: authRes.auth,
    items,
    summary: {
      mcp: mcpRes.summary,
      auth: authRes.summary,
      totalIssues: items.filter((it) => it.severity === 'error' || it.severity === 'warn').length,
    },
  };
}

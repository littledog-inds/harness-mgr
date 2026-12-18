// Shared filesystem, workspace-trust, formatting, and tool-filtering helpers for live probes.

import os from 'node:os';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { isWslWindowsHomeNonWorkspace } from '../wsl-workspace.js';
import { isPathInsideDir, lstatSafe, realpathSafe, statSafe } from '../fs-safe.js';
import { readFileBoundedSingleFd } from '../diff.js';
import { redactSensitiveOutput } from '../redaction.js';
import {
  expandHomePath,
  isAbsolutePathAnyPlatform,
  isRemoteOrWslUncPath,
  parseJsoncSafe,
  resolveLocalPathSafe,
} from '../ecosystem/shared.js';
import { FORBIDDEN_ENV_KEYS, MAX_CONFIG_READ_BYTES } from './constants.js';

/**
 * Bounded synchronous local text read via `resolveLocalPathSafe` + single-descriptor
 * `readFileBoundedSingleFd` (verifies `dev`/`ino` identity, rejects FIFOs/non-files,
 * enforces `maxBytes` on one descriptor, and returns the resolved target path).
 *
 * @param {string} filePath
 * @param {number} maxBytes
 * @param {string | null} [database] Exclude aliases of this credential store.
 * @returns {{ ok: boolean, reason: string | null, text: string | null, resolvedPath: string | null }}
 */
export function readTextBoundedSafe(filePath, maxBytes, database = null) {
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
  // Compare the identity bound to the read, so even hard links and short names cannot alias the store.
  const db = database ? resolveLocalPathSafe(database, { rejectProtectedAuth: false }).identity : null;
  // Some filesystems have no usable inode. Zero alone does not establish a match.
  const sameFile = db && db.ino !== 0n && localRes.identity && db.dev === localRes.identity.dev && db.ino === localRes.identity.ino;
  if (sameFile || path.basename(localRes.path).toLowerCase() === 'opencode.db') {
    return { ok: false, reason: 'protected-database', text: null, resolvedPath: null };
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
 * @param {string | null} [database]
 * @returns {{ ok: boolean, reason: string | null, value: any, resolvedPath: string | null }}
 */
export function readJsonObjectBoundedSafe(filePath, isJsonc = true, maxBytes = MAX_CONFIG_READ_BYTES, database = null) {
  const res = readTextBoundedSafe(filePath, maxBytes, database);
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
export function isFsRootPath(dirPath) {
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
  if (isRemoteOrWslUncPath(trimmedCwd) || isFsRootPath(trimmedCwd) || isWslWindowsHomeNonWorkspace(trimmedCwd)) return true;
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
export function resolveEnclosingWorkspaceRoot(cwd, homeDir) {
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
export function isInsideWorkspaceDir(targetPath, cwd, homeDir) {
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
export function formatOriginOnlyUrl(rawUrl) {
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
export function sanitizeIdentifier(raw, homeDir, maxChars = 80) {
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
export function formatDurationCompact(ms) {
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
 * Normalize an optional string array (e.g. Gemini `includeTools`/`excludeTools` or Codex `enabled_tools`/`disabled_tools`).
 * Returns `null` if the input is not an array; preserves explicit empty arrays `[]`.
 *
 * @param {unknown} raw
 * @returns {string[] | null}
 */
export function normalizeToolFilterList(raw) {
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
 * Normalize command and args from JSON/TOML/YAML MCP server configuration.
 *
 * @param {unknown} rawCommand
 * @param {unknown} rawArgs
 * @returns {{ command: string | null, args: string[] }}
 */
export function normalizeCommandAndArgs(rawCommand, rawArgs) {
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
export function extractStringRecord(rawObj) {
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
export function resolveCodexHomeDir(homeDir, env) {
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
export function isWorkspaceScopedMcp(entry, cwd = null, homeDir = null) {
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
 * Resolve a trusted working directory for spawning a global (non-workspace) MCP server
 * or read-only native CLI probe so launchers never resolve repository-local packages from `process.cwd()`.
 *
 * @param {string | null | undefined} homeDir
 * @returns {string}
 */
export function resolveTrustedGlobalCwd(homeDir) {
  if (typeof homeDir === 'string' && homeDir.trim() && statSafe(homeDir.trim())?.isDirectory()) {
    return homeDir.trim();
  }
  const fallbackHome = os.homedir();
  if (fallbackHome && statSafe(fallbackHome)?.isDirectory()) {
    return fallbackHome;
  }
  return path.parse(process.cwd()).root || '/';
}

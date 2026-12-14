// Environment allowlisting, explicit placeholder expansion, and trusted PATH filtering for live probes.

import path from 'node:path';
import { IS_WIN } from '../platform.js';
import {
  expandHomePath,
  isAbsolutePathAnyPlatform,
  isRemoteOrWslUncPath,
  isWslUncPath,
  parsePathEnvDirs,
} from '../ecosystem/shared.js';
import { ENV_REF_PLACEHOLDER_RE, FORBIDDEN_ENV_KEYS, SAFE_ENV_KEY_RE } from './constants.js';
import { isInsideWorkspaceDir } from './shared.js';

export const SAFE_BASELINE_ENV_KEYS = new Set([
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
export function expandMcpServerPlaceholders(server, baseEnv) {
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
 * Strip relative and workspace-local directories from a `PATH` string for global probes.
 *
 * @param {string} rawPath
 * @param {string | null | undefined} cwd
 * @param {string | null | undefined} homeDir
 * @returns {string}
 */
export function filterTrustedPathEnv(rawPath, cwd, homeDir) {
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

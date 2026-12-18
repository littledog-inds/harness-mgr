// Shared user-level harness MCP config path resolution (#622).
// Resolves Codex config from CODEX_HOME (falling back to ~/.codex) and OpenCode config from
// XDG_CONFIG_HOME (falling back to ~/.config) in one place for both the MCP scanner and installer.

import os from 'node:os';
import path from 'node:path';
import { readFileBoundedSingleFd } from '../diff.js';
import { lstatSafe } from '../fs-safe.js';
import { parseJsoncSafe } from '../jsonc.js';
import { IS_WIN, getCodexHome } from '../platform.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from './shared.js';

export function readLocalMcpConfig(file) {
  const local = resolveLocalPathSafe(file);
  if (!local.ok || !local.isFile || !local.path) return null;
  const read = readFileBoundedSingleFd(local.path, 2 * 1024 * 1024, { expectedIdentity: local.identity });
  return read.ok && !read.truncated ? parseJsoncSafe(read.text) : null;
}

/** Prefer OpenCode's higher-precedence JSONC file, including a link that a writer must reject. */
export function resolveOpenCodeMcpConfig(dir) {
  const json = path.join(dir, 'opencode.json');
  const jsonc = path.join(dir, 'opencode.jsonc');
  // Check ancestors before lstat: a junction can lead to a remote share.
  const local = resolveLocalPathSafe(dir, { rejectProtectedAuth: false });
  const hasJsonc = local.isDirectory && Boolean(lstatSafe(jsonc));
  const both = hasJsonc && Boolean(lstatSafe(json));
  const file = hasJsonc ? jsonc : json;
  const warning = both ? 'Both opencode.json and opencode.jsonc exist. MCP edits target opencode.jsonc only.' : null;
  const files = local.reason === 'remote-unc' ? [] : both ? [jsonc, json] : [file];
  return { file, files, warning };
}

export function isShadowedOpenCodeConfig(file) {
  return Boolean(file && path.basename(file).toLowerCase() === 'opencode.json' &&
    resolveOpenCodeMcpConfig(path.dirname(file)).file.endsWith('.jsonc'));
}

export function antigravityMcpPaths(home) {
  return ['config', 'antigravity'].map((dir) => path.join(home, '.gemini', dir, 'mcp_config.json'));
}

/**
 * Read a trimmed env var, with case-insensitive lookup for plain objects on Windows.
 *
 * @param {Record<string, string | undefined> | null | undefined} env
 * @param {string} key
 * @returns {string}
 */
function readEnvString(env, key) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[key] === 'string') return env[key].trim();
  if (IS_WIN) {
    const target = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === target && typeof v === 'string') return v.trim();
    }
  }
  return '';
}

/**
 * Expand a non-empty local directory override (`~` and `~/...` expand against `home`).
 * Returns `null` for empty values or remote/UNC/WSL paths.
 *
 * @param {string | null | undefined} raw
 * @param {string} home
 * @returns {string | null}
 */
function resolveLocalEnvDir(raw, home) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed || isRemoteOrWslUncPath(trimmed)) return null;
  if (trimmed === '~') return path.resolve(home);
  if (/^~[\\/]/.test(trimmed)) return path.resolve(path.join(home, trimmed.slice(2)));
  return path.resolve(trimmed);
}

/** @param {string} a @param {string} b */
function sameResolvedPath(a, b) {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return IS_WIN ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * Resolve user-level Codex and OpenCode MCP config paths.
 * When `home` / `homeDir` is explicitly supplied without `env`, ambient `process.env` overrides are
 * ignored so isolated tests do not read host `CODEX_HOME` or `XDG_CONFIG_HOME`.
 *
 * @param {{
 *   home?: string | null,
 *   homeDir?: string | null,
 *   env?: Record<string, string | undefined> | null,
 *   codexHome?: string | null,
 *   xdgConfigHome?: string | null,
 *   fallbackHome?: string,
 * }} [opts]
 */
export function resolveHarnessMcpPaths(opts = {}) {
  const rawHome =
    typeof opts?.home === 'string' && opts.home.trim()
      ? opts.home.trim()
      : typeof opts?.homeDir === 'string' && opts.homeDir.trim()
        ? opts.homeDir.trim()
        : null;
  const hasExplicitHome = rawHome !== null;
  const home = hasExplicitHome ? rawHome : opts?.fallbackHome || os.homedir();
  const env = opts?.env && typeof opts.env === 'object' ? opts.env : hasExplicitHome ? {} : process.env;

  const rawCodex = (typeof opts?.codexHome === 'string' && opts.codexHome.trim()) || readEnvString(env, 'CODEX_HOME');
  const codexDefault = path.join(home, '.codex');
  const hasLocalCodex = Boolean(rawCodex) && !isRemoteOrWslUncPath(rawCodex);
  const codexHome = hasLocalCodex
    ? rawCodex === '~'
      ? path.resolve(home)
      : getCodexHome(home, { CODEX_HOME: rawCodex })
    : codexDefault;
  const codexOverride = hasLocalCodex && !sameResolvedPath(codexHome, codexDefault);

  const rawXdg =
    (typeof opts?.xdgConfigHome === 'string' && opts.xdgConfigHome.trim()) || readEnvString(env, 'XDG_CONFIG_HOME');
  const xdgDefault = path.join(home, '.config');
  const xdgResolved = resolveLocalEnvDir(rawXdg, home);
  const xdgConfigHome = xdgResolved || xdgDefault;
  const opencodeOverride = Boolean(xdgResolved) && !sameResolvedPath(xdgConfigHome, xdgDefault);
  const opencodeDir = path.join(xdgConfigHome, 'opencode');

  const resolved = resolveOpenCodeMcpConfig(opencodeDir);
  return {
    home,
    codexHome,
    codexConfig: path.join(codexHome, 'config.toml'),
    codexAuth: path.join(codexHome, 'auth.json'),
    codexOverride,
    xdgConfigHome,
    opencodeDir,
    opencodeConfig: resolved.file,
    opencodeFiles: resolved.files,
    opencodeWarning: resolved.warning,
    opencodeOverride,
  };
}

/**
 * Resolve the config path, detection path, safe write root, and user-safe display label for one
 * `MCP_INSTALL_TARGETS` entry.
 *
 * @param {{ id: string, rel: readonly string[], detect: readonly string[] | null }} target
 * @param {{
 *   homeDir?: string | null,
 *   env?: Record<string, string | undefined> | null,
 *   codexHome?: string | null,
 *   xdgConfigHome?: string | null,
 * }} [opts]
 */
export function resolveMcpInstallTargetPath(target, opts = {}) {
  const paths = resolveHarnessMcpPaths({
    ...opts,
    ...(opts?.homeDir ? { homeDir: path.resolve(opts.homeDir) } : { fallbackHome: path.resolve(os.homedir()) }),
  });
  const home = path.resolve(paths.home);
  if (target.id === 'codex') {
    return {
      home,
      absPath: paths.codexConfig,
      detectPath: paths.codexHome,
      rootDir: paths.codexOverride ? paths.codexHome : home,
      displayPath: paths.codexOverride ? '$CODEX_HOME/config.toml' : `~/${target.rel.join('/')}`,
    };
  }
  if (target.id === 'opencode') {
    return {
      home,
      absPath: paths.opencodeConfig,
      detectPath: paths.opencodeDir,
      rootDir: paths.opencodeOverride ? paths.xdgConfigHome : home,
      displayPath: `${paths.opencodeOverride ? '$XDG_CONFIG_HOME' : '~/.config'}/opencode/${path.basename(paths.opencodeConfig)}`,
      warning: paths.opencodeWarning,
    };
  }
  return {
    home,
    absPath: path.join(home, ...target.rel),
    detectPath: target.detect !== null ? path.join(home, ...target.detect) : null,
    rootDir: home,
    displayPath: `~/${target.rel.join('/')}`,
  };
}

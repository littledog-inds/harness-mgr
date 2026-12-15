// Platform, home-directory, and config-path resolvers for detected AI harness advisor providers (#895).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCodexHome, IS_WIN, normalizeFsPath } from './platform.js';
import { isProtectedBackupAuthPath } from './backup-path-rules.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';

const VALID_NODE_PLATFORMS = new Set([
  'aix',
  'android',
  'cygwin',
  'darwin',
  'freebsd',
  'haiku',
  'linux',
  'netbsd',
  'openbsd',
  'sunos',
  'win32',
]);

/**
 * Resolve the host platform safely without consulting Windows' case-insensitive
 * `process.env.Platform` (e.g. MSBuild `Platform=x64`). Only an explicit `platform`
 * option or a synthetic non-`process.env` test override with a valid Node.js platform
 * value may override `process.platform`.
 *
 * @param {Record<string, any> | null | undefined} [env]
 * @param {string | null | undefined} [explicitPlatform]
 * @returns {string}
 */
export function resolveAdvisorPlatform(env = process.env, explicitPlatform = null) {
  if (typeof explicitPlatform === 'string' && VALID_NODE_PLATFORMS.has(explicitPlatform)) {
    return explicitPlatform;
  }
  if (env && env !== process.env && typeof env.platform === 'string' && VALID_NODE_PLATFORMS.has(env.platform)) {
    return env.platform;
  }
  return process.platform;
}

export function resolveAdvisorHomeDir(opts = {}, env = process.env) {
  if (typeof opts?.homeDir === 'string' && opts.homeDir.trim()) {
    return path.resolve(opts.homeDir.trim());
  }
  const plat = resolveAdvisorPlatform(env, opts?.platform);
  if (env === process.env && plat === process.platform) {
    return path.resolve(os.homedir());
  }
  const isWin = plat === 'win32';
  const fromEnv = isWin
    ? (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim()) ||
      (typeof env?.HOMEDRIVE === 'string' &&
      typeof env?.HOMEPATH === 'string' &&
      env.HOMEDRIVE.trim() &&
      env.HOMEPATH.trim()
        ? `${env.HOMEDRIVE.trim()}${env.HOMEPATH.trim()}`
        : '') ||
      ''
    : (typeof env?.HOME === 'string' && env.HOME.trim()) ||
      (typeof env?.USERPROFILE === 'string' && env.USERPROFILE.trim()) ||
      '';
  return fromEnv ? path.resolve(fromEnv) : path.resolve(os.homedir());
}

export function resolveAdvisorXdgConfigHome(homeDir, env = process.env, explicitPlatform = null) {
  const xdg = typeof env?.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  const plat = resolveAdvisorPlatform(env, explicitPlatform);
  // XDG Base Directory Specification requires absolute paths; ignore relative values.
  if (xdg && plat !== 'win32' && (!IS_WIN || env !== process.env) && (isRemoteOrWslUncPath(xdg) || path.isAbsolute(xdg))) {
    return isRemoteOrWslUncPath(xdg) ? xdg : path.resolve(xdg);
  }
  return path.join(homeDir, '.config');
}

function escapeDisplayControlChars(text) {
  return String(text ?? '').replace(/[\x00-\x1f\x7f-\x9f]/g, (ch) => {
    const code = ch.charCodeAt(0);
    if (ch === '\n') return '\\n';
    if (ch === '\r') return '\\r';
    if (ch === '\t') return '\\t';
    return `\\x${code.toString(16).padStart(2, '0')}`;
  });
}

export function formatAdvisorDisplayPath(absPath, homeDir) {
  const raw = String(absPath ?? '');
  if (isRemoteOrWslUncPath(raw)) return escapeDisplayControlChars(raw);
  const resolved = path.resolve(raw);
  const home = path.resolve(homeDir);
  const normRel = path.relative(normalizeFsPath(home), normalizeFsPath(resolved));
  if (normRel === '') return '~';
  if (!path.isAbsolute(normRel) && normRel !== '..' && !normRel.startsWith(`..${path.sep}`)) {
    const rel = path.relative(home, resolved).split(path.sep).join('/');
    return escapeDisplayControlChars(`~/${rel}`);
  }
  return escapeDisplayControlChars(resolved);
}

export function formatHarnessScalarLabel(value) {
  if (value === undefined || value === null) return 'unset';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

export function expandTildePath(rawPath, homeDir) {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed) return '';
  if (trimmed === '~') return path.resolve(homeDir);
  if (/^~[\\/]/.test(trimmed)) return path.resolve(path.join(homeDir, trimmed.slice(2)));
  return path.resolve(trimmed);
}

export function joinRemoteOrLocalPath(dir, leaf) {
  if (isRemoteOrWslUncPath(dir)) {
    const sep = dir.startsWith('//') ? '/' : '\\';
    return `${dir.replace(/[\\/]+$/, '')}${sep}${leaf}`;
  }
  return path.join(dir, leaf);
}

export function resolveClaudeConfigDir(homeDir, env = process.env) {
  const fromEnv = typeof env?.CLAUDE_CONFIG_DIR === 'string' ? env.CLAUDE_CONFIG_DIR.trim() : '';
  if (!fromEnv) return path.join(homeDir, '.claude');
  return isRemoteOrWslUncPath(fromEnv) ? fromEnv : expandTildePath(fromEnv, homeDir);
}

export function resolveClaudeSettingsPath({ homeDir, env }) {
  return joinRemoteOrLocalPath(resolveClaudeConfigDir(homeDir, env), 'settings.json');
}

export function resolveCodexConfigPath({ homeDir, env }) {
  const rawCodex = typeof env?.CODEX_HOME === 'string' ? env.CODEX_HOME.trim() : '';
  if (rawCodex && isRemoteOrWslUncPath(rawCodex)) return joinRemoteOrLocalPath(rawCodex, 'config.toml');
  return joinRemoteOrLocalPath(getCodexHome(homeDir, env), 'config.toml');
}

export function resolveGeminiConfigDir(homeDir, env = process.env) {
  const fromConfigDir = typeof env?.GEMINI_CONFIG_DIR === 'string' ? env.GEMINI_CONFIG_DIR.trim() : '';
  if (fromConfigDir) return isRemoteOrWslUncPath(fromConfigDir) ? fromConfigDir : expandTildePath(fromConfigDir, homeDir);
  const fromCliHome = typeof env?.GEMINI_CLI_HOME === 'string' ? env.GEMINI_CLI_HOME.trim() : '';
  if (fromCliHome) {
    if (isRemoteOrWslUncPath(fromCliHome)) return joinRemoteOrLocalPath(fromCliHome, '.gemini');
    return path.join(expandTildePath(fromCliHome, homeDir), '.gemini');
  }
  return path.join(homeDir, '.gemini');
}

export function resolveAdvisorHermesHome(homeDir, env = process.env, platform = undefined) {
  const fromEnv = typeof env?.HERMES_HOME === 'string' ? env.HERMES_HOME.trim() : '';
  if (fromEnv) return isRemoteOrWslUncPath(fromEnv) ? fromEnv : expandTildePath(fromEnv, homeDir);
  const plat = resolveAdvisorPlatform(env, platform);
  if (plat === 'win32') {
    const localAppData =
      (typeof env?.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) ||
      path.join(homeDir, 'AppData', 'Local');
    return isRemoteOrWslUncPath(localAppData) ? joinRemoteOrLocalPath(localAppData, 'hermes') : path.join(path.resolve(localAppData), 'hermes');
  }
  return path.join(homeDir, '.hermes');
}

/**
 * Inspect parent directory components without following symlinks so a symlinked
 * config directory pointing at an offline network share is never traversed during probing.
 *
 * @param {string} candidate
 * @param {string | null} [stopRoot]
 * @returns {'ok' | 'missing' | 'symlink' | 'inaccessible'}
 */
function checkParentChainNoFollow(candidate, stopRoot = null) {
  const absCand = path.resolve(candidate);
  const parentDir = path.dirname(absCand);
  const absStop = stopRoot ? path.resolve(stopRoot) : null;
  const dirsToCheck = [];
  if (absStop) {
    const rel = path.relative(normalizeFsPath(absStop), normalizeFsPath(parentDir));
    if (rel === '') {
      dirsToCheck.push(absStop);
    } else if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)) {
      let cur = absStop;
      for (const seg of rel.split(path.sep).filter(Boolean)) {
        cur = path.join(cur, seg);
        dirsToCheck.push(cur);
      }
    } else {
      dirsToCheck.push(parentDir);
    }
  } else {
    dirsToCheck.push(parentDir);
  }
  for (const dir of dirsToCheck) {
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink()) return 'symlink';
      if (!st.isDirectory()) return 'missing';
    } catch (err) {
      const code = /** @type {{ code?: string } | null | undefined} */ (err)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
      return 'inaccessible';
    }
  }
  return 'ok';
}

export function pathExistsNoFollow(candidate, stopRoot = null) {
  if (typeof candidate !== 'string' || !candidate.trim()) return false;
  if (isRemoteOrWslUncPath(candidate)) return false;
  if (isProtectedBackupAuthPath(candidate)) return false;
  const parentStatus = checkParentChainNoFollow(candidate, stopRoot);
  if (parentStatus === 'missing') return false;
  if (parentStatus === 'symlink' || parentStatus === 'inaccessible') return true;
  try {
    return Boolean(fs.lstatSync(candidate));
  } catch (err) {
    const code = /** @type {{ code?: string } | null | undefined} */ (err)?.code;
    // Only treat definite absence as missing; access/permission errors stop fall-through to lower layers.
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

export function resolveHermesConfigPath({ homeDir, env, platform }) {
  const hermesHome = resolveAdvisorHermesHome(homeDir, env, platform);
  if (isRemoteOrWslUncPath(hermesHome)) return joinRemoteOrLocalPath(hermesHome, 'config.yaml');
  for (const name of ['config.yaml', 'config.yml']) {
    const candidate = path.join(hermesHome, name);
    if (pathExistsNoFollow(candidate, homeDir)) return candidate;
  }
  return path.join(hermesHome, 'config.yaml');
}

export function resolveOpenCodeConfigPath({ homeDir, env, platform }) {
  const fromDir = typeof env?.OPENCODE_CONFIG_DIR === 'string' ? env.OPENCODE_CONFIG_DIR.trim() : '';
  if (fromDir) {
    if (isRemoteOrWslUncPath(fromDir)) return joinRemoteOrLocalPath(fromDir, 'opencode.json');
    const dirPath = expandTildePath(fromDir, homeDir);
    for (const candidate of [
      path.join(dirPath, 'opencode.jsonc'),
      path.join(dirPath, 'opencode.json'),
      path.join(dirPath, 'config.json'),
    ]) {
      if (pathExistsNoFollow(candidate, homeDir)) return candidate;
    }
  }
  const fromEnv = typeof env?.OPENCODE_CONFIG === 'string' ? env.OPENCODE_CONFIG.trim() : '';
  if (fromEnv) {
    return isRemoteOrWslUncPath(fromEnv) ? fromEnv : expandTildePath(fromEnv, homeDir);
  }
  const activeDir = joinRemoteOrLocalPath(resolveAdvisorXdgConfigHome(homeDir, env, platform), 'opencode');
  if (isRemoteOrWslUncPath(activeDir)) {
    return joinRemoteOrLocalPath(activeDir, 'opencode.json');
  }
  // OpenCode merges config.json -> opencode.json -> opencode.jsonc (highest precedence last).
  const candidates = [
    path.join(activeDir, 'opencode.jsonc'),
    path.join(activeDir, 'opencode.json'),
    path.join(activeDir, 'config.json'),
  ];
  for (const candidate of candidates) {
    if (pathExistsNoFollow(candidate, homeDir)) return candidate;
  }
  return path.join(activeDir, 'opencode.json');
}

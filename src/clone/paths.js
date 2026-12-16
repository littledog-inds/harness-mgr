// @ts-check
// OS-neutral logical root mapping, cross-OS path resolution, content path rebasing, and OS compatibility helpers (#664).

import os from 'node:os';
import path from 'node:path';
import { getCodexHome, getConfigDir } from '../platform.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';

export const LOGICAL_ROOT_TOKENS = Object.freeze([
  '$HM_CONFIG',
  '$CODEX_HOME',
  '$XDG_CONFIG',
  '$APPDATA',
  '$LOCALAPPDATA',
  '$DOCUMENTS',
  '$HOME',
]);

const VALID_ROOT_SET = new Set(LOGICAL_ROOT_TOKENS);
const WIN_DRIVE_RE = /^[A-Za-z]:/;

/**
 * @typedef {{
 *   platform: string,
 *   isWsl: boolean,
 *   homeDir: string,
 *   configDir: string,
 *   codexHome: string,
 *   xdgConfigHome: string,
 *   appData: string,
 *   localAppData: string,
 *   documentsDir: string,
 * }} HostRoots
 */

/**
 * @param {string} p
 * @param {string} platform
 * @returns {string}
 */
function resolveForPlatform(p, platform) {
  const mod = platform === 'win32' ? path.win32 : path.posix;
  return mod.resolve(String(p || '')).replace(/[\\/]+$/, '') || (platform === 'win32' ? String(p || '') : '/');
}

/**
 * Resolve concrete filesystem roots for a source or target host without leaking unrelated host env vars.
 *
 * @param {{
 *   platform?: string,
 *   isWsl?: boolean,
 *   homeDir?: string,
 *   configDir?: string,
 *   env?: Record<string, string | undefined>,
 *   codexHome?: string,
 *   xdgConfigHome?: string,
 *   appData?: string,
 *   localAppData?: string,
 *   documentsDir?: string,
 * }} [opts]
 * @returns {HostRoots}
 */
export function buildHostRoots(opts = {}) {
  const platform = typeof opts.platform === 'string' && opts.platform ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const mod = isWin ? path.win32 : path.posix;
  const hasExplicitHome = typeof opts.homeDir === 'string' && opts.homeDir.trim().length > 0;
  const env = opts.env || (hasExplicitHome ? {} : process.env);

  const homeDir = resolveForPlatform(
    hasExplicitHome ? opts.homeDir.trim() : env.HOME || env.USERPROFILE || os.homedir(),
    platform
  );
  const configDir = resolveForPlatform(
    opts.configDir ||
      env.HM_CONFIG_DIR ||
      (hasExplicitHome
        ? isWin
          ? mod.join(opts.appData || env.APPDATA || mod.join(homeDir, 'AppData', 'Roaming'), 'harness-mgr')
          : mod.join(opts.xdgConfigHome || env.XDG_CONFIG_HOME || mod.join(homeDir, '.config'), 'harness-mgr')
        : getConfigDir()),
    platform
  );
  const xdgConfigHome = resolveForPlatform(
    opts.xdgConfigHome || (!isWin && env.XDG_CONFIG_HOME) || mod.join(homeDir, '.config'),
    platform
  );
  const codexHome = resolveForPlatform(
    opts.codexHome || getCodexHome(homeDir, env),
    platform
  );
  const appData = resolveForPlatform(
    opts.appData ||
      (isWin
        ? env.APPDATA || mod.join(homeDir, 'AppData', 'Roaming')
        : platform === 'darwin'
          ? mod.join(homeDir, 'Library', 'Application Support')
          : xdgConfigHome),
    platform
  );
  const localAppData = resolveForPlatform(
    opts.localAppData ||
      (isWin
        ? env.LOCALAPPDATA || mod.join(homeDir, 'AppData', 'Local')
        : platform === 'darwin'
          ? mod.join(homeDir, 'Library', 'Caches')
          : env.XDG_DATA_HOME || mod.join(homeDir, '.local', 'share')),
    platform
  );
  const documentsDir = resolveForPlatform(
    opts.documentsDir || mod.join(homeDir, 'Documents'),
    platform
  );

  return {
    platform,
    isWsl: Boolean(opts.isWsl),
    homeDir,
    configDir,
    codexHome,
    xdgConfigHome,
    appData,
    localAppData,
    documentsDir,
  };
}

/**
 * Strip `prefix` from `candidate`, respecting segment boundaries and platform case sensitivity.
 *
 * @param {string} candidate
 * @param {string} prefix
 * @param {string} platform
 * @returns {string | null} POSIX-normalized relative path inside `prefix`, or `null`.
 */
function relativeWithinRoot(candidate, prefix, platform) {
  if (!candidate || !prefix) return null;
  const isWin = platform === 'win32';
  const mod = isWin ? path.win32 : path.posix;
  const absCand = mod.resolve(candidate);
  const absPrefix = mod.resolve(prefix);
  const cmpCand = isWin ? absCand.toLowerCase() : absCand;
  const cmpPrefix = isWin ? absPrefix.toLowerCase() : absPrefix;
  if (cmpCand === cmpPrefix) return '';
  const sep = isWin ? '\\' : '/';
  const withSep = cmpPrefix.endsWith(sep) ? cmpPrefix : cmpPrefix + sep;
  if (!cmpCand.startsWith(withSep)) return null;
  const rel = absCand.slice(absPrefix.length).replace(/^[\\/]+/, '');
  return rel.split(/[\\/]+/).filter(Boolean).join('/');
}

/**
 * Convert a concrete host path into an OS-neutral logical path (`$HOME/.claude/settings.json`).
 *
 * @param {string} rawPath
 * @param {HostRoots} roots
 * @returns {{ logicalPath: string, logicalRoot: string, relPath: string } | null}
 */
export function toLogicalPath(rawPath, roots) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return null;
  if (isRemoteOrWslUncPath(rawPath)) return null;
  const p = rawPath.trim();
  const ordered = [
    { token: '$HM_CONFIG', dir: roots.configDir },
    { token: '$CODEX_HOME', dir: roots.codexHome },
    { token: '$XDG_CONFIG', dir: roots.xdgConfigHome },
    { token: '$APPDATA', dir: roots.appData },
    { token: '$LOCALAPPDATA', dir: roots.localAppData },
    { token: '$DOCUMENTS', dir: roots.documentsDir },
    { token: '$HOME', dir: roots.homeDir },
  ];
  // Match longest/most-specific root path first so nested overrides (e.g. ~/.config/harness-mgr) get their semantic token.
  ordered.sort((a, b) => b.dir.length - a.dir.length);

  for (const item of ordered) {
    const rel = relativeWithinRoot(p, item.dir, roots.platform);
    if (rel === null) continue;
    const logicalPath = rel ? `${item.token}/${rel}` : item.token;
    return { logicalPath, logicalRoot: item.token, relPath: rel };
  }
  return null;
}

/**
 * Validate relative path segments inside a logical path (rejects traversal, drive prefixes, and NUL bytes).
 *
 * @param {string} logicalPath
 * @returns {{ logicalRoot: string, segments: string[], relPath: string } | null}
 */
export function parseLogicalPath(logicalPath) {
  if (typeof logicalPath !== 'string' || !logicalPath || logicalPath.includes('\0')) return null;
  const parts = logicalPath.split('/');
  const logicalRoot = parts[0];
  if (!VALID_ROOT_SET.has(logicalRoot)) return null;
  const segments = parts.slice(1);
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('\\') || WIN_DRIVE_RE.test(seg)) {
      return null;
    }
  }
  return { logicalRoot, segments, relPath: segments.join('/') };
}

/**
 * Translate an OS-neutral logical path (`$APPDATA/Claude/claude_desktop_config.json`) into a target-host path.
 *
 * @param {string} logicalPath
 * @param {HostRoots} targetRoots
 * @returns {{ ok: boolean, targetPath?: string, rootDir?: string, logicalRoot?: string, relPath?: string, error?: string }}
 */
export function resolveLogicalPath(logicalPath, targetRoots) {
  const parsed = parseLogicalPath(logicalPath);
  if (!parsed) {
    return { ok: false, error: `Invalid or unsafe logical path: ${String(logicalPath || '')}` };
  }
  const { logicalRoot, segments, relPath } = parsed;
  const isWin = targetRoots.platform === 'win32';
  const mod = isWin ? path.win32 : path.posix;

  // Cross-OS Hermes config/rule normalization: Windows %LOCALAPPDATA%\hermes <-> POSIX ~/.hermes
  if (logicalRoot === '$LOCALAPPDATA' && segments[0]?.toLowerCase() === 'hermes') {
    const baseDir = isWin ? mod.join(targetRoots.localAppData, 'hermes') : mod.join(targetRoots.homeDir, '.hermes');
    const rest = segments.slice(1);
    const targetPath = mod.resolve(baseDir, ...rest);
    if (relativeWithinRoot(targetPath, baseDir, targetRoots.platform) === null) {
      return { ok: false, error: `Path escapes target Hermes root: ${logicalPath}` };
    }
    return { ok: true, targetPath, rootDir: isWin ? targetRoots.localAppData : targetRoots.homeDir, logicalRoot, relPath };
  }
  if (logicalRoot === '$HOME' && segments[0] === '.hermes' && isWin) {
    const baseDir = mod.join(targetRoots.localAppData, 'hermes');
    const targetPath = mod.resolve(baseDir, ...segments.slice(1));
    if (relativeWithinRoot(targetPath, baseDir, targetRoots.platform) === null) {
      return { ok: false, error: `Path escapes target Hermes root: ${logicalPath}` };
    }
    return { ok: true, targetPath, rootDir: targetRoots.localAppData, logicalRoot, relPath };
  }

  let baseDir;
  switch (logicalRoot) {
    case '$HM_CONFIG':
      baseDir = targetRoots.configDir;
      break;
    case '$CODEX_HOME':
      baseDir = targetRoots.codexHome;
      break;
    case '$XDG_CONFIG':
      // OpenCode & fish on Windows still live under %USERPROFILE%\.config unless overridden.
      baseDir = isWin ? mod.join(targetRoots.homeDir, '.config') : targetRoots.xdgConfigHome;
      break;
    case '$APPDATA':
      baseDir = targetRoots.appData;
      break;
    case '$LOCALAPPDATA':
      baseDir = targetRoots.localAppData;
      break;
    case '$DOCUMENTS':
      baseDir = targetRoots.documentsDir;
      break;
    case '$HOME':
    default:
      baseDir = targetRoots.homeDir;
      break;
  }

  const targetPath = mod.resolve(baseDir, ...segments);
  if (relativeWithinRoot(targetPath, baseDir, targetRoots.platform) === null) {
    return { ok: false, error: `Resolved path escapes target root ${logicalRoot}` };
  }
  return { ok: true, targetPath, rootDir: baseDir, logicalRoot, relPath };
}

/**
 * Replace `sourcePrefix` in `text` with `targetPrefix`, keeping segment boundaries intact and
 * translating separators cleanly for JSON and plain config text.
 *
 * @param {string} text
 * @param {string} sourcePrefix
 * @param {string} targetPrefix
 * @param {{ isJson: boolean, isTomlOrYaml: boolean, isShell: boolean, targetIsWin: boolean }} opts
 * @returns {string}
 */
function replacePathPrefixSafe(text, sourcePrefix, targetPrefix, opts) {
  if (!sourcePrefix || !targetPrefix || sourcePrefix === targetPrefix) return text;
  const isEnvTokenSrc = sourcePrefix.startsWith('$');
  const variants = [...new Set([sourcePrefix, sourcePrefix.replace(/\\/g, '/'), sourcePrefix.replace(/\\/g, '\\\\')])].filter(Boolean);
  const stopRe = opts.targetIsWin ? /["'\r\n\t ,;)\]}]/ : /["'\r\n\t ,;)\]}:]/;
  let out = text;
  for (const src of variants) {
    if (!out.includes(src)) continue;
    const isEscapedJsonWin = src.includes('\\\\');
    let next = '';
    let from = 0;
    while (from <= out.length) {
      const idx = out.indexOf(src, from);
      if (idx === -1) {
        next += out.slice(from);
        break;
      }
      const afterIdx = idx + src.length;
      const nextCh = out[afterIdx];
      // Preserve literal `$HOME` etc. inside shell profiles/scripts or shell-invoked commands (e.g. `bash $HOME/...`).
      if (isEnvTokenSrc && (opts.isShell || /(?:^|["'\s])(?:ba|z|da)?sh\s+$/.test(out.slice(Math.max(0, idx - 16), idx)))) {
        next += out.slice(from, afterIdx);
        from = afterIdx;
        continue;
      }
      // Whole path boundary check: do not replace `/Users/ann` inside `/Users/anna`.
      if (nextCh !== undefined && !/[/\\"'\s,;:)\]}#]/.test(nextCh)) {
        next += out.slice(from, afterIdx);
        from = afterIdx;
        continue;
      }
      // Consume rest of path token up to quote/whitespace/delimiter so separators can flip cleanly.
      let tailEnd = afterIdx;
      while (tailEnd < out.length && !stopRe.test(out[tailEnd])) {
        tailEnd++;
      }
      const tailRaw = out.slice(afterIdx, tailEnd);
      const tailLogical = isEscapedJsonWin ? tailRaw.replace(/\\\\/g, '/') : tailRaw.replace(/\\/g, '/');
      let replacement = `${targetPrefix}${tailLogical}`;
      if (opts.targetIsWin) {
        if (opts.isTomlOrYaml || opts.isShell) {
          // Forward slashes avoid TOML/YAML basic-string escape errors (`\U`, `\b`) on Windows.
          replacement = replacement.replace(/\\/g, '/');
        } else {
          const winPath = replacement.replace(/\//g, '\\');
          replacement = opts.isJson ? winPath.replace(/\\/g, '\\\\') : winPath;
        }
      } else {
        replacement = replacement.replace(/\\/g, '/');
      }
      next += out.slice(from, idx) + replacement;
      from = tailEnd;
    }
    out = next;
  }
  return out;
}

const LOGICAL_TEMPLATE_ROOTS = Object.freeze({
  platform: 'posix',
  isWsl: false,
  homeDir: '$HOME',
  xdgConfigHome: '$XDG_CONFIG',
  configDir: '$HM_CONFIG',
  codexHome: '$CODEX_HOME',
  appData: '$APPDATA',
  localAppData: '$LOCALAPPDATA',
  documentsDir: '$DOCUMENTS',
});

/**
 * Replace host-specific root prefixes inside `text` with portable `$HOME` / `$HM_CONFIG` tokens
 * before `--redacted` export so clone rebasing preserves path semantics across OSes.
 *
 * @param {string} text
 * @param {string} relPath
 * @param {HostRoots | { homeDir?: string, xdgConfigHome?: string, configDir?: string, codexHome?: string, appData?: string, localAppData?: string }} sourceRoots
 * @returns {string}
 */
export function templatizeLogicalPaths(text, relPath, sourceRoots) {
  return rebaseContentPaths(text, relPath, sourceRoots, /** @type {any} */ (LOGICAL_TEMPLATE_ROOTS));
}

/**
 * Rebase embedded source home/config/logical-root paths in config text to the target OS paths.
 * Preserves `${ENV_VAR}` references and guarantees valid JSON remains valid JSON.
 *
 * @param {string} text
 * @param {string} relPath
 * @param {{ homeDir?: string, xdgConfigHome?: string, configDir?: string, codexHome?: string, appData?: string, localAppData?: string } | null | undefined} sourceMeta
 * @param {HostRoots} targetRoots
 * @returns {string}
 */
export function rebaseContentPaths(text, relPath, sourceMeta, targetRoots) {
  if (typeof text !== 'string' || !text) return text;
  const relStr = String(relPath || '');
  const isJson = /\.json[c5]?$/i.test(relStr);
  const isTomlOrYaml = /\.(?:toml|ya?ml)$/i.test(relStr);
  const baseLower = path.basename(relStr).toLowerCase();
  const isShell =
    /\.(?:sh|bash|zsh|fish|ps1|psm1|psd1)$/i.test(relStr) ||
    ['.profile', '.bashrc', '.bash_profile', '.zshrc', '.zprofile', '.zshenv', 'config.fish'].includes(baseLower);
  const targetIsWin = targetRoots.platform === 'win32';
  const opts = { isJson, isTomlOrYaml, isShell, targetIsWin };

  const xdgTarget = targetIsWin ? path.win32.join(targetRoots.homeDir, '.config') : targetRoots.xdgConfigHome;
  const includeAppData = Boolean(sourceMeta?.appData && sourceMeta.appData !== sourceMeta?.xdgConfigHome);
  const pairs = [
    [sourceMeta?.configDir, targetRoots.configDir],
    [sourceMeta?.codexHome, targetRoots.codexHome],
    [sourceMeta?.xdgConfigHome, xdgTarget],
    ...(includeAppData ? [[sourceMeta?.appData, targetRoots.appData]] : []),
    [sourceMeta?.localAppData, targetRoots.localAppData],
    [sourceMeta?.homeDir, targetRoots.homeDir],
    ['$HM_CONFIG', targetRoots.configDir],
    ['$CODEX_HOME', targetRoots.codexHome],
    ['$XDG_CONFIG', xdgTarget],
    ['$APPDATA', targetRoots.appData],
    ['$LOCALAPPDATA', targetRoots.localAppData],
    ['$HOME', targetRoots.homeDir],
  ];

  let out = text;
  for (const [src, dst] of pairs) {
    if (typeof src === 'string' && src && typeof dst === 'string' && dst) {
      out = replacePathPrefixSafe(out, src, dst, opts);
    }
  }

  if (isJson) {
    try {
      JSON.parse(text);
      JSON.parse(out);
    } catch {
      // If source was strict JSON and rebasing broke syntax (e.g. odd escaping), fall back safely.
      try {
        JSON.parse(text);
        return text;
      } catch {
        // Source itself was JSONC with comments; keep rebased text.
      }
    }
  } else if (isTomlOrYaml) {
    // Reject TOML/YAML basic-string corruption if unescaped quote balance or `\x`/`\u` escape validity changed.
    const origLines = text.split('\n');
    const outLines = out.split('\n');
    if (origLines.length === outLines.length) {
      const countQuotes = (s) => {
        let q = 0;
        for (let i = 0; i < s.length; i++) {
          if (s[i] === '\\') { i++; continue; }
          if (s[i] === '"') q++;
        }
        return q;
      };
      for (let i = 0; i < outLines.length; i++) {
        if (countQuotes(origLines[i]) !== countQuotes(outLines[i])) {
          outLines[i] = origLines[i];
        }
      }
      out = outLines.join('\n');
    }
  }
  return out;
}

/**
 * Determine whether a captured shell profile belongs on the target OS.
 *
 * @param {{ shell?: string, logicalPath?: string }} entry
 * @param {string} targetPlatform
 * @returns {boolean}
 */
export function isShellProfileCompatibleWithOs(entry, targetPlatform) {
  const shell = String(entry?.shell || '').toLowerCase();
  const isWinTarget = targetPlatform === 'win32';
  if (shell === 'pwsh' || shell === 'powershell') return isWinTarget;
  if (shell === 'sh' || shell === 'bash' || shell === 'zsh' || shell === 'fish') return !isWinTarget;
  const lp = String(entry?.logicalPath || '').toLowerCase();
  if (lp.endsWith('.ps1')) return isWinTarget;
  return !isWinTarget;
}

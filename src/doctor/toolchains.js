// Doctor submodule: toolchains.js

import os from 'node:os';
import path from 'node:path';
import { IS_WSL } from '../platform.js';
import { nativePathEntry } from '../inventory-cache.js';
import { getWinPathExts, statSafe } from '../fs-safe.js';
import { isExecutableFilePure, isWslUncPath } from './helpers.js';
import { splitPathQuoteAware } from './path-split.js';
import { CORE_TOOLCHAINS } from './constants.js';

const ESSENTIAL_TOOLCHAINS = new Set(['node', 'npm', 'git']);
const MAC_CRYPTEX_PATH_RE =
  /^(?:\/private)?\/var\/run\/com\.apple\.security\.cryptexd(?:\/|$)|^\/System\/Cryptexes(?:\/|$)/;
const DEFAULT_OPTIONAL_TOOL_SUBDIRS = Object.freeze([
  Object.freeze(['.dotnet', 'tools']),
]);

function collectCandidateHomes(opts, isWin) {
  const out = [];
  const add = (val) => {
    if (typeof val !== 'string') return;
    const t = val.trim();
    if (!t || t === '/' || /^[A-Za-z]:[\\/]?$/.test(t)) return;
    if (!out.includes(t)) out.push(t);
  };
  const hasExplicitHome = opts.homeDir !== undefined;
  const hasExplicitEnv = opts.env !== undefined;
  if (typeof opts.homeDir === 'string') add(opts.homeDir);
  if (hasExplicitEnv && opts.env && typeof opts.env === 'object') {
    if (isWin) add(opts.env.USERPROFILE);
    add(opts.env.HOME);
  }
  if (!hasExplicitHome && !hasExplicitEnv) {
    if (isWin) add(process.env.USERPROFILE);
    add(process.env.HOME);
    add(os.homedir());
  }
  return out;
}

/**
 * Returns true if `dirPath` is a well-known installer-seeded user tool directory (such as
 * `~/.dotnet/tools`, added to PATH by the .NET SDK installer before any global tool is installed)
 * that is expected to be absent on disk until a global tool is installed.
 * Normalizes paths before matching so traversal segments cannot spoof an allowlisted directory.
 *
 * @param {unknown} dirPath
 * @param {{ isWin?: boolean, platform?: string, homeDir?: string | null, env?: Record<string, string | undefined> }} [opts]
 * @returns {boolean}
 */
export function isDefaultOptionalToolPath(dirPath, opts = {}) {
  if (typeof dirPath !== 'string') return false;
  const trimmed = dirPath.trim().replace(/^"|"$/g, '').trim();
  if (!trimmed) return false;
  const isWin =
    typeof opts.isWin === 'boolean'
      ? opts.isWin
      : (opts.platform || process.platform) === 'win32';

  if (isWin) {
    const normWin = path.win32.normalize(trimmed.replace(/\//g, '\\')).replace(/\\+$/, '').toLowerCase();
    for (const segments of DEFAULT_OPTIONAL_TOOL_SUBDIRS) {
      const relWin = segments.join('\\').toLowerCase();
      if (
        normWin === `%userprofile%\\${relWin}` ||
        normWin === `%home%\\${relWin}` ||
        normWin === `~\\${relWin}`
      ) {
        return true;
      }
    }
    for (const home of collectCandidateHomes(opts, true)) {
      const cleanHome = home.replace(/\//g, '\\');
      for (const segments of DEFAULT_OPTIONAL_TOOL_SUBDIRS) {
        const expected = path.win32.normalize(path.win32.join(cleanHome, ...segments)).replace(/\\+$/, '').toLowerCase();
        if (normWin === expected) return true;
      }
    }
    return false;
  }

  const normPosix = path.posix.normalize(trimmed).replace(/\/+$/, '');
  for (const segments of DEFAULT_OPTIONAL_TOOL_SUBDIRS) {
    const relPosix = segments.join('/');
    if (
      normPosix === `~/${relPosix}` ||
      normPosix === `$HOME/${relPosix}` ||
      normPosix === `\${HOME}/${relPosix}`
    ) {
      return true;
    }
  }
  if (!trimmed.startsWith('/')) return false;
  for (const home of collectCandidateHomes(opts, false)) {
    if (!home.startsWith('/')) continue;
    for (const segments of DEFAULT_OPTIONAL_TOOL_SUBDIRS) {
      const expected = path.posix.normalize(path.posix.join(home, ...segments)).replace(/\/+$/, '');
      if (normPosix === expected) return true;
    }
  }
  return false;
}

/**
 * Returns true if `dirPath` is a default macOS Cryptex bootstrap PATH entry injected by `path_helper`.
 * Uses `path.posix.normalize` so traversal segments cannot spoof a Cryptex prefix.
 */
export function isMacCryptexPath(dirPath) {
  if (typeof dirPath !== 'string') return false;
  const trimmed = dirPath.trim();
  if (!trimmed || !trimmed.startsWith('/')) return false;
  const normalized = path.posix.normalize(trimmed);
  return MAC_CRYPTEX_PATH_RE.test(normalized);
}

function findToolInDirsPure(cmdName, dirs, isWin, winExts) {
  if (!cmdName || !Array.isArray(dirs) || dirs.length === 0) return null;
  const exts = isWin ? [...winExts, ''] : [''];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, cmdName + ext);
      if (isExecutableFilePure(candidate, isWin)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Inspect PATH entries for dead directories & duplicate entries, and verify core toolchain availability
 * using pure filesystem lookup (zero subprocess spawns).
 * On Windows, skips WSL UNC paths (e.g. \\wsl.localhost\... or \\wsl$\...) before any fs.statSync call
 * so stopped WSL2 distributions are never woken.
 * On WSL (`isWsl`), excludes Windows drive-mount interop entries (`/mnt/<drive>/...`, including
 * normalized/relative aliases) before duplicate checks and `statSafe` calls so slow DrvFs mounts
 * are never stat-ed and inherited Windows PATH entries do not trigger Linux `path-hygiene` warnings.
 */
export function checkPathAndToolchains(opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const isWsl = platform === 'linux' && (opts.isWsl ?? IS_WSL);
  const delimiter = opts.delimiter || (isWin ? ';' : ':');
  const env = opts.env || process.env;
  const rawPath =
    opts.pathEnv !== undefined
      ? String(opts.pathEnv || '')
      : String(env.PATH || env.Path || '');

  const rawEntries = splitPathQuoteAware(rawPath, delimiter).map(({ unquoted }) => unquoted);

  const seen = new Set();
  const validDirs = [];
  const deadDirs = [];
  const duplicates = [];
  const unprobedDirs = [];

  for (const entry of rawEntries) {
    const dir = nativePathEntry(entry, isWsl, opts.cwd);
    if (!dir) continue;
    if (isWin && isWslUncPath(dir)) {
      const normWsl = dir.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      if (seen.has(normWsl)) {
        duplicates.push(entry);
        continue;
      }
      seen.add(normWsl);
      unprobedDirs.push(dir);
      continue;
    }

    let norm;
    try {
      norm = path.resolve(dir);
    } catch {
      norm = dir;
    }
    norm = norm.length > 1 ? norm.replace(/[\\/]+$/, '') : norm;
    if (isWin) norm = norm.toLowerCase();

    if (seen.has(norm)) {
      duplicates.push(entry);
      continue;
    }
    seen.add(norm);

    const st = statSafe(dir);
    if (st && st.isDirectory()) {
      validDirs.push(dir);
    } else if (isMac && isMacCryptexPath(dir)) {
      // Default macOS Cryptex bootstrap PATH entries injected by path_helper are expected to be absent
      // on many macOS 13+ installs; ignore them rather than flagging as dead user PATH entries.
      continue;
    } else if (!st && isDefaultOptionalToolPath(dir, { isWin, homeDir: opts.homeDir, env: opts.env })) {
      // Installer-seeded user tool directories (e.g. ~/.dotnet/tools from the .NET SDK) are added
      // to PATH before any global tool is installed; ignore when absent rather than flagging as dead.
      continue;
    } else {
      deadDirs.push(entry);
    }
  }

  const winExts = isWin ? getWinPathExts(opts.pathExt ?? env.PATHEXT) : [''];
  const toolNames = Array.isArray(opts.toolchains) ? opts.toolchains : CORE_TOOLCHAINS;
  const toolchains = toolNames.map((name) => {
    const resolvedPath = findToolInDirsPure(name, validDirs, isWin, winExts);
    return {
      name,
      available: Boolean(resolvedPath),
      path: resolvedPath,
      essential: ESSENTIAL_TOOLCHAINS.has(name),
    };
  });

  const items = [];
  if (deadDirs.length > 0) {
    items.push({
      key: 'path-hygiene:dead',
      kind: 'path-hygiene',
      severity: 'warn',
      title: `PATH has ${deadDirs.length} dead director${deadDirs.length === 1 ? 'y' : 'ies'}`,
      subtitle: `${deadDirs.length} dead`,
      detail: `${deadDirs.length} PATH entr${deadDirs.length === 1 ? 'y does' : 'ies do'} not exist on disk (e.g. ${deadDirs[0]}).`,
      harness: null,
      path: deadDirs[0],
      sizeBytes: 0,
      dirs: deadDirs,
      hygieneKind: 'dead',
      platform,
      actions: isWin ? ['fix-path-hygiene'] : [],
    });
  }

  if (duplicates.length > 0) {
    items.push({
      key: 'path-hygiene:duplicates',
      kind: 'path-hygiene',
      severity: 'info',
      title: `PATH has ${duplicates.length} duplicate entr${duplicates.length === 1 ? 'y' : 'ies'}`,
      subtitle: `${duplicates.length} dupes`,
      detail: `${duplicates.length} duplicate director${duplicates.length === 1 ? 'y appears' : 'ies appear'} multiple times in PATH (e.g. ${duplicates[0]}).`,
      harness: null,
      path: duplicates[0],
      sizeBytes: 0,
      dirs: duplicates,
      hygieneKind: 'duplicates',
      platform,
      actions: isWin ? ['fix-path-hygiene'] : [],
    });
  }

  if (unprobedDirs.length > 0) {
    items.push({
      key: 'path-hygiene:wsl-skipped',
      kind: 'path-hygiene',
      severity: 'info',
      title: `PATH has ${unprobedDirs.length} unprobed WSL UNC entr${unprobedDirs.length === 1 ? 'y' : 'ies'}`,
      subtitle: `${unprobedDirs.length} skipped`,
      detail: `Skipped ${unprobedDirs.length} WSL UNC PATH entr${unprobedDirs.length === 1 ? 'y' : 'ies'} to avoid waking stopped WSL2 distributions.`,
      harness: null,
      path: unprobedDirs[0],
      sizeBytes: 0,
      dirs: unprobedDirs,
      hygieneKind: 'skipped-wsl',
      platform,
      actions: [],
    });
  }

  for (const t of toolchains) {
    if (!t.available) {
      items.push({
        key: `toolchain:${t.name}`,
        kind: 'toolchain',
        severity: t.essential ? 'warn' : 'info',
        title: `Toolchain missing: ${t.name}`,
        subtitle: t.essential ? 'core' : 'optional',
        detail: `${t.name} executable was not found on PATH.`,
        harness: null,
        path: null,
        sizeBytes: 0,
        toolchain: t,
        discoverQuery: t.name === 'uvx' ? 'uv' : t.name,
        actions: ['install-toolchain', 'discover'],
      });
    }
  }

  return {
    pathHygiene: {
      totalEntries: rawEntries.length,
      validDirs,
      deadDirs,
      duplicates,
      unprobedDirs,
    },
    toolchains,
    items,
  };
}

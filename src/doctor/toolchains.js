// Doctor submodule: toolchains.js

import os from 'node:os';
import path from 'node:path';
import { IS_WSL } from '../platform.js';
import { nativePathEntry } from '../inventory-cache.js';
import { getWinPathExts, lstatSafe, realpathSafe, statSafe } from '../fs-safe.js';
import { getSandboxProbeGuard } from '../sandbox-probes.js';
import { isExecutableFilePure, isRemoteOrWslUncPathLocal, isWslUncPath } from './helpers.js';
import { splitPathQuoteAware } from './path-split.js';
import { isLinuxUserPrivateGroup } from './posix-path-profiles.js';
import { CORE_TOOLCHAINS } from './constants.js';
import { hasAvailableToolchainInstaller } from '../doctor-fix-toolchain.js';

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

function joinToolDir(base, isWin, ...segs) {
  if (isWin && /^[A-Za-z]:[\\/]/.test(base)) {
    return path.win32.join(base, ...segs);
  }
  if (base.startsWith('/')) {
    return path.posix.join(base, ...segs);
  }
  return path.join(base, ...segs);
}

function isSafeAbsoluteDir(dirPath, isWin) {
  if (typeof dirPath !== 'string') return false;
  const trimmed = dirPath.trim();
  if (!trimmed || trimmed.includes('\0')) return false;
  if (isWslUncPath(trimmed) || isRemoteOrWslUncPathLocal(trimmed)) return false;
  return isWin ? path.win32.isAbsolute(trimmed) || path.posix.isAbsolute(trimmed) : path.posix.isAbsolute(trimmed);
}

function getEnvToolchainOverrideDirs(env, isWin, delimiter) {
  if (!env || typeof env !== 'object') return [];
  const raw = [];
  const add = (val, ...sub) => {
    if (typeof val !== 'string' || !val.trim()) return;
    const base = val.trim();
    if (!isSafeAbsoluteDir(base, isWin)) return;
    raw.push(sub.length > 0 ? joinToolDir(base, isWin, ...sub) : base);
  };
  add(env.CARGO_HOME, 'bin');
  add(env.CARGO_INSTALL_ROOT, 'bin');
  add(env.GOBIN);
  if (typeof env.GOPATH === 'string' && env.GOPATH.trim()) {
    for (const seg of env.GOPATH.split(delimiter).slice(0, 8)) {
      add(seg, 'bin');
    }
  }
  add(env.GOROOT, 'bin');
  add(env.UV_TOOL_BIN_DIR);
  add(env.XDG_BIN_HOME);
  add(env.VOLTA_HOME, 'bin');
  add(env.BUN_INSTALL, 'bin');
  return raw;
}

/**
 * Return standard per-user (and optionally system-wide) toolchain binary directories
 * used to detect toolchains installed on disk off the current shell `PATH`.
 * Respects `HM_SANDBOX_ROOT` confinement and env overrides (`CARGO_HOME`, `GOBIN`, `GOPATH`, etc.).
 *
 * @param {{
 *   isWin?: boolean,
 *   isMac?: boolean,
 *   platform?: string,
 *   homeDir?: string | null,
 *   env?: Record<string, string | undefined>,
 *   includeSystemDirs?: boolean,
 *   delimiter?: string,
 * }} [opts]
 * @returns {string[]}
 */
export function getStandardToolchainBinDirs(opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : platform === 'win32';
  const isMac = typeof opts.isMac === 'boolean' ? opts.isMac : platform === 'darwin';
  const env = opts.env || {};
  const delimiter = opts.delimiter || (isWin ? ';' : ':');
  const home = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const includeSystemDirs = Boolean(opts.includeSystemDirs);

  if (env.HM_SANDBOX_ROOT) {
    const sandbox = getSandboxProbeGuard(env);
    if (!sandbox) return [];
    return getStandardToolchainBinDirs({ ...opts, env: { ...env, HM_SANDBOX_ROOT: '' } }).filter((d) =>
      sandbox.contains(d)
    );
  }

  const dirs = [...getEnvToolchainOverrideDirs(env, isWin, delimiter)];
  if (isWin) {
    if (home) {
      const localAppData = isSafeAbsoluteDir(env.LOCALAPPDATA, true)
        ? String(env.LOCALAPPDATA).trim()
        : joinToolDir(home, true, 'AppData', 'Local');
      const appData = isSafeAbsoluteDir(env.APPDATA, true)
        ? String(env.APPDATA).trim()
        : joinToolDir(home, true, 'AppData', 'Roaming');
      dirs.push(
        joinToolDir(home, true, '.cargo', 'bin'),
        joinToolDir(home, true, '.local', 'bin'),
        joinToolDir(localAppData, true, 'Microsoft', 'WinGet', 'Links'),
        joinToolDir(home, true, 'go', 'bin'),
        joinToolDir(appData, true, 'npm'),
        joinToolDir(localAppData, true, 'Volta', 'bin'),
        joinToolDir(localAppData, true, 'Programs', 'Git', 'cmd'),
        joinToolDir(home, true, 'scoop', 'shims'),
        joinToolDir(home, true, '.bun', 'bin')
      );
    }
    if (includeSystemDirs) {
      const pf = isSafeAbsoluteDir(env.ProgramFiles, true)
        ? String(env.ProgramFiles).trim()
        : 'C:\\Program Files';
      dirs.push(
        joinToolDir(pf, true, 'Go', 'bin'),
        joinToolDir(pf, true, 'nodejs'),
        joinToolDir(pf, true, 'Git', 'cmd'),
        joinToolDir(pf, true, 'Git', 'bin')
      );
      const pf86 = isSafeAbsoluteDir(env['ProgramFiles(x86)'], true)
        ? String(env['ProgramFiles(x86)']).trim()
        : 'C:\\Program Files (x86)';
      dirs.push(joinToolDir(pf86, true, 'Git', 'cmd'));
    }
    return dirs;
  }

  if (home) {
    dirs.push(
      joinToolDir(home, false, '.cargo', 'bin'),
      joinToolDir(home, false, '.local', 'bin'),
      joinToolDir(home, false, 'go', 'bin'),
      joinToolDir(home, false, '.volta', 'bin'),
      joinToolDir(home, false, '.local', 'share', 'mise', 'shims'),
      joinToolDir(home, false, '.asdf', 'shims'),
      joinToolDir(home, false, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
      joinToolDir(home, false, '.nvm', 'current', 'bin'),
      joinToolDir(home, false, '.npm-global', 'bin'),
      joinToolDir(home, false, '.bun', 'bin')
    );
    if (!isMac) dirs.push(joinToolDir(home, false, '.linuxbrew', 'bin'));
  }
  if (includeSystemDirs) {
    dirs.push('/usr/local/go/bin');
    if (isMac) dirs.push('/opt/homebrew/bin');
    else dirs.push('/home/linuxbrew/.linuxbrew/bin');
    dirs.push('/usr/local/bin');
  }
  return dirs;
}

function normalizeDirSeenKey(dir, isWin) {
  let norm;
  try {
    norm = path.resolve(dir);
  } catch {
    norm = dir;
  }
  norm = norm.length > 1 ? norm.replace(/[\\/]+$/, '') : norm;
  return isWin ? norm.toLowerCase() : norm;
}

function collectValidOffPathDirs(rawDirs, { seen, isWin, isWsl, cwd }) {
  const valid = [];
  for (const entry of rawDirs) {
    if (typeof entry !== 'string' || !entry.trim()) continue;
    if (isWslUncPath(entry) || isRemoteOrWslUncPathLocal(entry)) continue;
    const dir = nativePathEntry(entry.trim(), isWsl, cwd);
    if (!dir) continue;
    if (isWslUncPath(dir) || isRemoteOrWslUncPathLocal(dir)) continue;
    const norm = normalizeDirSeenKey(dir, isWin);
    if (seen.has(norm)) continue;
    seen.add(norm);
    const st = statSafe(dir);
    if (st && st.isDirectory()) valid.push(dir);
  }
  return valid;
}

function findToolMatchInDirsPure(cmdName, dirs, isWin, winExts) {
  if (!cmdName || !Array.isArray(dirs) || dirs.length === 0) return null;
  const exts = isWin ? [...winExts, ''] : [''];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, cmdName + ext);
      if (isExecutableFilePure(candidate, isWin)) {
        return { path: candidate, dir };
      }
    }
  }
  return null;
}

function resolveOffPathSearchDirs(opts, { seen, isWin, isMac, isWsl, env, delimiter }) {
  const savedRaw =
    typeof opts.getSavedPathDirs === 'function'
      ? opts.getSavedPathDirs()
      : Array.isArray(opts.savedPathDirs)
        ? opts.savedPathDirs
        : [];
  const savedList = Array.isArray(savedRaw) ? savedRaw : [];

  let standardList = [];
  if (Array.isArray(opts.standardDirs)) {
    standardList = opts.standardDirs;
  } else if (opts.checkStandardDirs !== false) {
    const hasExplicitHome = opts.homeDir !== undefined;
    const isProductionDefault =
      !hasExplicitHome && opts.pathEnv === undefined && opts.env === undefined && !opts.platform;
    const effectiveHome = hasExplicitHome
      ? typeof opts.homeDir === 'string' && opts.homeDir.trim()
        ? opts.homeDir.trim()
        : null
      : isProductionDefault
        ? os.homedir()
        : null;
    const includeSystemDirs =
      typeof opts.includeSystemDirs === 'boolean' ? opts.includeSystemDirs : isProductionDefault;
    // Isolated calls (explicit homeDir/pathEnv/platform without env) must not inherit host
    // process.env toolchain overrides (e.g. ProgramFiles, LOCALAPPDATA, APPDATA, GOROOT, CARGO_HOME).
    const standardEnv =
      opts.env !== undefined || includeSystemDirs
        ? env
        : {
            ...(env.HM_SANDBOX_ROOT ? { HM_SANDBOX_ROOT: env.HM_SANDBOX_ROOT } : {}),
            ...(env.HM_SANDBOX_PROBES ? { HM_SANDBOX_PROBES: env.HM_SANDBOX_PROBES } : {}),
          };
    if (effectiveHome || includeSystemDirs || opts.env !== undefined) {
      standardList = getStandardToolchainBinDirs({
        isWin,
        isMac,
        homeDir: effectiveHome,
        env: standardEnv,
        includeSystemDirs,
        delimiter,
      });
    }
  }
  // Saved User/Machine PATH dirs come first so already-persisted locations win over unpersisted ones.
  return collectValidOffPathDirs([...savedList, ...standardList], { seen, isWin, isWsl, cwd: opts.cwd });
}

const POSIX_SHARED_TMP_ROOT_RE = /^\/(?:private\/)?(?:tmp|var\/tmp|dev\/shm)(?:\/|$)/;

function isDirSafeForAutoAddPath(dirPath, isWin, platform = process.platform) {
  if (!isSafeAbsoluteDir(dirPath, isWin)) return false;
  const trimmed = isWin ? dirPath.trim() : dirPath;
  const useWin32 = isWin && /^[A-Za-z]:[\\/]/.test(trimmed);
  const pathMod = useWin32 ? path.win32 : path;
  const resolved = pathMod.resolve(trimmed);
  if (resolved === pathMod.parse(resolved).root) return false;
  const lst = lstatSafe(resolved);
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return false;
  const realDir = realpathSafe(resolved);
  if (!realDir) return false;
  if (isWin) return true;
  if (POSIX_SHARED_TMP_ROOT_RE.test(resolved) || POSIX_SHARED_TMP_ROOT_RE.test(realDir)) return false;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  const checkChain = (targetPath) => {
    const parts = targetPath.split('/').filter(Boolean);
    let cur = '/';
    for (let i = 0; i < parts.length; i++) {
      cur = i === 0 ? `/${parts[0]}` : `${cur}/${parts[i]}`;
      const st = lstatSafe(cur);
      if (!st) return false;
      if (uid !== null && st.uid !== uid && st.uid !== 0) return false;
      if (!st.isSymbolicLink()) {
        const worldWritable = (st.mode & 0o002) !== 0;
        const groupWritable = (st.mode & 0o020) !== 0;
        const allowedSticky = i < parts.length - 1 && st.uid === 0 && (st.mode & 0o1000) !== 0;
        const allowedUpg =
          !worldWritable &&
          groupWritable &&
          isLinuxUserPrivateGroup(platform, uid, gid, st.uid, st.gid, { allowHostEtcGroup: true });
        if ((worldWritable || groupWritable) && !allowedSticky && !allowedUpg) return false;
      }
    }
    return true;
  };
  return checkChain(resolved) && (realDir === resolved || checkChain(realDir));
}

function buildToolchainFindingItems(toolchains, isWin, platform, probeOpts) {
  const items = [];
  const uvEntry = toolchains.find((t) => t.name === 'uv');
  const uvxEntry = toolchains.find((t) => t.name === 'uvx');
  const isMissingToolchain = (t) => Boolean(t && !t.available && !(t.offPath && t.path && t.dir));
  const dedupeUvxIntoUv = isMissingToolchain(uvEntry) && isMissingToolchain(uvxEntry);

  for (const t of toolchains) {
    if (t.available) continue;
    if (t.offPath && t.path && t.dir) {
      const canAutoAdd = isDirSafeForAutoAddPath(t.dir, isWin, platform);
      items.push({
        key: `toolchain:${t.name}`,
        kind: 'path',
        severity: t.essential ? 'warn' : 'info',
        title: `Toolchain ${t.name} missing from PATH`,
        subtitle: 'off PATH',
        detail: `Installed at ${t.path}, but ${t.dir} is not in PATH.`,
        harness: null,
        path: t.path,
        addPathDir: t.dir,
        sizeBytes: 0,
        toolchain: t,
        ...(canAutoAdd ? {} : { autoAddPath: false }),
        actions: canAutoAdd ? ['add-path'] : [],
      });
    } else {
      // `uvx` ships inside the `uv` package: when both are missing, emit one deduplicated finding (#924).
      if (t.name === 'uvx' && dedupeUvxIntoUv) continue;
      const combinedUv = t.name === 'uv' && dedupeUvxIntoUv;
      const installerAvailable = hasAvailableToolchainInstaller(t.name, probeOpts);
      items.push({
        key: `toolchain:${t.name}`,
        kind: 'toolchain',
        severity: t.essential ? 'warn' : 'info',
        title: combinedUv ? 'Toolchain missing: uv (uvx)' : `Toolchain missing: ${t.name}`,
        subtitle: t.essential ? 'core' : 'optional',
        detail: combinedUv
          ? 'uv and uvx executables were not found on PATH (both are provided by uv).'
          : `${t.name} executable was not found on PATH.`,
        harness: null,
        path: null,
        sizeBytes: 0,
        toolchain: combinedUv ? { ...t, alsoMissing: ['uvx'] } : t,
        platform,
        installerAvailable,
        discoverQuery: t.name === 'uvx' ? 'uv' : t.name,
        actions: installerAvailable ? ['install-toolchain', 'discover'] : ['discover'],
      });
    }
  }
  return items;
}

/**
 * Inspect PATH entries for dead directories & duplicate entries, and verify core toolchain availability
 * using pure filesystem lookup (zero subprocess spawns).
 * On Windows, skips WSL UNC paths (e.g. \\wsl.localhost\... or \\wsl$\...) before any fs.statSync call
 * so stopped WSL2 distributions are never woken.
 * On WSL (`isWsl`), excludes Windows drive-mount interop entries (`/mnt/<drive>/...`, including
 * normalized/relative aliases) before duplicate checks and `statSafe` calls so slow DrvFs mounts
 * are never stat-ed and inherited Windows PATH entries do not trigger Linux `path-hygiene` warnings.
 * Toolchains missing from the active shell PATH are also checked in saved User/Machine PATH and
 * standard toolchain install locations (e.g. `~/.cargo/bin`) so already-installed toolchains are
 * reported as off-PATH rather than missing.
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

    const norm = normalizeDirSeenKey(dir, isWin);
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
  let offPathDirs = null;
  const toolchains = toolNames.map((name) => {
    const inPathMatch = findToolMatchInDirsPure(name, validDirs, isWin, winExts);
    if (inPathMatch) {
      return {
        name,
        available: true,
        path: inPathMatch.path,
        essential: ESSENTIAL_TOOLCHAINS.has(name),
      };
    }
    if (offPathDirs === null) {
      offPathDirs = resolveOffPathSearchDirs(opts, {
        seen: new Set(seen),
        isWin,
        isMac,
        isWsl,
        env,
        delimiter,
      });
    }
    const offPathMatch = findToolMatchInDirsPure(name, offPathDirs, isWin, winExts);
    if (offPathMatch) {
      return {
        name,
        available: false,
        installed: true,
        inPath: false,
        offPath: true,
        path: offPathMatch.path,
        dir: offPathMatch.dir,
        essential: ESSENTIAL_TOOLCHAINS.has(name),
      };
    }
    return {
      name,
      available: false,
      path: null,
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

  const probeOpts = {
    platform,
    isWsl,
    env,
    pathEnv: rawPath,
    pathExt: opts.pathExt ?? env.PATHEXT,
    homeDir: opts.homeDir,
    cwd: opts.cwd,
    ...(opts.appDataDir !== undefined ? { appDataDir: opts.appDataDir } : {}),
    ...(opts.localAppDataDir !== undefined ? { localAppDataDir: opts.localAppDataDir } : {}),
    ...(opts.hasBrew !== undefined ? { hasBrew: opts.hasBrew } : {}),
    ...(opts.brewCmd !== undefined ? { brewCmd: opts.brewCmd } : {}),
    ...(typeof opts.resolveInstallerCommand === 'function' ? { resolveInstallerCommand: opts.resolveInstallerCommand } : {}),
    ...(opts.registry !== undefined ? { registry: opts.registry } : {}),
  };
  items.push(...buildToolchainFindingItems(toolchains, isWin, platform, probeOpts));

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

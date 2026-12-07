import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { IS_WIN, IS_WSL, normalizeFsPath } from './platform.js';
import { getActiveRegistry, loadBundledRegistry, resolveRegistryInstallAction, validateInstallAction } from './registry.js';
import { formatWorksWith } from './discover.js';
import { readFileBoundedSingleFd } from './diff.js';
import {
  buildSafeCmdBatchArgs,
  killProcessTree,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
  resolveWindowsPowerShellExe,
} from './updater.js';
import { checkLatestVersions, compareSemver, readVersionCache } from './versions.js';

const SAFE_NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;

let cachedTrustedBundledCmds = null;
function getTrustedBundledUtilityCmds() {
  if (cachedTrustedBundledCmds) return cachedTrustedBundledCmds;
  const set = new Set();
  try {
    const bundled = loadBundledRegistry();
    for (const u of bundled?.utilities || []) {
      for (const raw of [u?.checkCmd, ...(Array.isArray(u?.altCmds) ? u.altCmds : [])]) {
        if (typeof raw === 'string' && raw.trim()) {
          set.add(IS_WIN ? raw.trim().toLowerCase() : raw.trim());
        }
      }
    }
  } catch {}
  cachedTrustedBundledCmds = set;
  return set;
}

const HOME = os.homedir();
const DEFAULT_VERSION_TIMEOUT_MS = 1500;
const MAX_PROBE_BUFFER_BYTES = 256 * 1024;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SEMVER_EXTRACT_RE = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;
const TWO_PART_VER_RE = /(?:^|[\s:/-])v?(\d+\.\d+)(?=$|[\s,;)(\r\n])/;
const GITHUB_HOMEPAGE_RE = /^https?:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*)(?:\/)?$/i;

/**
 * Filter definitions for the unified `[1] Installed` view across all 6 item types + status/WSL filters.
 */
export const INSTALLED_UNIFIED_FILTERS = Object.freeze([
  { id: 'all', label: 'All' },
  { id: 'cli', label: 'CLI/TUI' },
  { id: 'app', label: 'Apps' },
  { id: 'utility', label: 'Utils' },
  { id: 'mcp', label: 'MCP' },
  { id: 'skill', label: 'Skills' },
  { id: 'lsp', label: 'LSP' },
  { id: 'updates', label: 'Updates' },
  { id: 'issues', label: 'Issues' },
  { id: 'wsl', label: 'WSL' },
]);

/**
 * Return true if `dir` is a Windows/WSL UNC path (`\\server\...`, `\\wsl$\...`, `\\wsl.localhost\...`, `//server/...`).
 */
export function isUncPath(dir) {
  if (typeof dir !== 'string') return false;
  const trimmed = dir.trim();
  return /^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i.test(trimmed);
}

function isWindowsMountInWsl(dir) {
  return IS_WSL && typeof dir === 'string' && /^\/mnt\/[a-z](?:\/|$)/i.test(dir.trim());
}

function isSafeCmdName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (CTRL_CHAR_RE.test(trimmed)) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return true;
}

function getEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (env[key] !== undefined) return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

function getWinPathExts(pathExtRaw) {
  const raw = pathExtRaw ?? '.EXE;.CMD;.BAT;.PS1';
  const exts = [];
  const seen = new Set();
  for (const part of String(raw).split(';')) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    if (!seen.has(ext)) {
      seen.add(ext);
      exts.push(ext);
    }
  }
  for (const fallback of ['.exe', '.cmd', '.bat', '.ps1']) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      exts.push(fallback);
    }
  }
  return exts;
}

function findCheckoutRoot(startDir) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 32; i++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function isInsideOrEqualDir(candidate, rootDir) {
  const normCand = normalizeFsPath(candidate);
  const normRoot = normalizeFsPath(rootDir);
  if (!normCand || !normRoot) return false;
  if (normCand === normRoot) return true;
  const sep = normRoot.endsWith(path.sep) ? '' : path.sep;
  return normCand.startsWith(normRoot + sep);
}

function computeExcludedCheckoutRoots({ cwd = process.cwd(), homeDir = HOME, allowCwdPath = false } = {}) {
  const excludedRoots = [];
  if (allowCwdPath || typeof cwd !== 'string' || !cwd.trim()) return excludedRoots;
  const normHome = homeDir ? normalizeFsPath(homeDir) : null;
  const absCwd = path.resolve(cwd);
  const isFsRoot = path.dirname(absCwd) === absCwd;
  const isHomeCwd = Boolean(normHome && normalizeFsPath(absCwd) === normHome);
  if (!isHomeCwd && !isFsRoot) {
    excludedRoots.push(absCwd);
    try {
      const realCwd = fs.realpathSync(absCwd);
      if (normalizeFsPath(realCwd) !== normalizeFsPath(absCwd)) excludedRoots.push(realCwd);
    } catch {}
  }
  const gitRoot = findCheckoutRoot(absCwd);
  if (gitRoot && path.dirname(gitRoot) !== gitRoot && (!normHome || normalizeFsPath(gitRoot) !== normHome)) {
    excludedRoots.push(gitRoot);
    try {
      const realRoot = fs.realpathSync(gitRoot);
      if (normalizeFsPath(realRoot) !== normalizeFsPath(gitRoot)) excludedRoots.push(realRoot);
    } catch {}
  }
  return excludedRoots;
}

function isExecutableInsideExcludedRoots(activePath, excludedRoots) {
  if (!activePath || !Array.isArray(excludedRoots) || excludedRoots.length === 0) return false;
  const targets = [path.resolve(activePath)];
  try {
    const real = fs.realpathSync(activePath);
    if (real) targets.push(real);
  } catch {}
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(activePath)) {
    const shimTarget = resolveWindowsNpmNodeShim(activePath);
    if (shimTarget) {
      targets.push(path.resolve(shimTarget));
      try {
        const realShim = fs.realpathSync(shimTarget);
        if (realShim) targets.push(realShim);
      } catch {}
    }
  }
  return targets.some((t) => excludedRoots.some((root) => isInsideOrEqualDir(t, root)));
}

function parseSafePathDirs(pathEnv, { cwd = process.cwd(), homeDir = HOME, allowCwdPath = false } = {}) {
  const sep = IS_WIN ? ';' : ':';
  const dirs = [];
  const dirSet = new Set();
  const excludedRoots = computeExcludedCheckoutRoots({ cwd, homeDir, allowCwdPath });
  for (const part of String(pathEnv || '').split(sep)) {
    const cleaned = part.trim().replace(/^"|"$/g, '').trim();
    if (!cleaned || isUncPath(cleaned) || isWindowsMountInWsl(cleaned)) continue;
    // Reject relative PATH entries (e.g. ".", "./bin", "node_modules/.bin") so CWD cannot hijack probes
    if (!path.isAbsolute(cleaned)) continue;
    const absDir = path.resolve(cleaned);
    let realDir = absDir;
    try {
      realDir = fs.realpathSync(absDir);
    } catch {}
    if (excludedRoots.some((root) => isInsideOrEqualDir(absDir, root) || isInsideOrEqualDir(realDir, root))) {
      continue;
    }
    const norm = normalizeFsPath(absDir);
    if (!norm || dirSet.has(norm)) continue;
    dirSet.add(norm);
    dirs.push(absDir);
  }
  return { dirs, dirSet, excludedRoots };
}

function buildSafeProbeEnv(baseEnv, safePathDirs) {
  const sep = IS_WIN ? ';' : ':';
  const env = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (IS_WIN && k.toLowerCase() === 'path') continue;
    if (!IS_WIN && k === 'PATH') continue;
    env[k] = v;
  }
  const safePathStr = Array.isArray(safePathDirs) ? safePathDirs.join(sep) : '';
  if (IS_WIN) {
    env.Path = safePathStr;
    env.NoDefaultCurrentDirectoryInExePath = '1';
  } else {
    env.PATH = safePathStr;
  }
  return env;
}

function buildWellKnownUserBinDirs(homeDir, appDataDir) {
  const raw = [
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.cargo', 'bin'),
    ...(appDataDir ? [path.join(appDataDir, 'npm')] : []),
    path.join(homeDir, '.npm-global', 'bin'),
    path.join(homeDir, 'go', 'bin'),
    path.join(homeDir, '.bun', 'bin'),
    ...(!IS_WIN ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
  ];
  const dirs = [];
  const seen = new Set();
  for (const d of raw) {
    if (!d || isUncPath(d) || isWindowsMountInWsl(d)) continue;
    const norm = normalizeFsPath(d);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    dirs.push(d);
  }
  return dirs;
}

function isExecutableFile(candidate) {
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (!IS_WIN) {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findCommandInDirs(cmdNames, dirs, winExts) {
  for (const dir of dirs) {
    if (!dir || isUncPath(dir)) continue;
    for (const cmdName of cmdNames) {
      const lowerCmd = cmdName.toLowerCase();
      const hasWinExt = IS_WIN && winExts.some((ext) => lowerCmd.endsWith(ext));
      const exts = IS_WIN ? (hasWinExt ? [''] : winExts) : [''];
      for (const ext of exts) {
        const cand = path.join(dir, cmdName + ext);
        if (isExecutableFile(cand)) {
          return { command: cmdName, path: cand, dir, ext: path.extname(cand).toLowerCase() };
        }
      }
    }
  }
  return null;
}

function classifyUtilitySource(activePath, activeDir, inPath, npmBinDir) {
  if (!activePath) return null;
  const norm = activePath.replace(/\\/g, '/').toLowerCase();
  const normDir = activeDir ? normalizeFsPath(activeDir) : '';
  const normNpmBin = npmBinDir ? normalizeFsPath(npmBinDir) : '';

  if (
    (normNpmBin && normDir === normNpmBin) ||
    norm.includes('/appdata/roaming/npm/') ||
    norm.includes('/.npm-global/') ||
    norm.includes('/node_modules/')
  ) {
    return 'npm';
  }

  if (!IS_WIN) {
    try {
      const real = fs.realpathSync(activePath).replace(/\\/g, '/').toLowerCase();
      if (real.includes('/node_modules/')) return 'npm';
      if (real.includes('/opt/homebrew/') || real.includes('/linuxbrew/') || real.includes('/cellar/')) {
        return 'brew';
      }
    } catch {}
  }

  if (norm.includes('/.cargo/bin/')) return 'cargo';
  if (norm.includes('/opt/homebrew/') || norm.includes('/linuxbrew/') || norm.includes('/usr/local/cellar/')) {
    return 'brew';
  }
  if (norm.includes('/.local/bin/')) return 'user-bin';
  if (norm.includes('/go/bin/')) return 'go';
  if (norm.includes('/.bun/bin/')) return 'bun';
  if (norm.includes('/scoop/shims/')) return 'scoop';
  if (norm.includes('/winget/links/')) return 'winget';
  return inPath ? 'PATH' : 'user-bin';
}

/**
 * Extract a clean semver string (e.g. `1.2.3`, `1.2.3-beta.1`) from `--version` output.
 */
export function extractSemver(text) {
  if (typeof text !== 'string' || !text) return null;
  const clean = text.replace(ANSI_CSI_RE_G, '');
  const m = clean.match(SEMVER_EXTRACT_RE);
  if (m) return m[1];
  const twoPart = clean.match(TWO_PART_VER_RE);
  return twoPart ? `${twoPart[1]}.0` : null;
}

function extractGithubRepoFromHomepage(homepage) {
  if (typeof homepage !== 'string' || !homepage.trim()) return null;
  const m = homepage.trim().match(GITHUB_HOMEPAGE_RE);
  if (!m) return null;
  const owner = m[1];
  const repo = m[2].replace(/\.git$/i, '');
  if (!owner || !repo || owner.endsWith('.') || repo.endsWith('.') || owner.includes('..') || repo.includes('..')) {
    return null;
  }
  return `${owner}/${repo}`;
}

function probeUtilityVersion(activePath, { timeoutMs = DEFAULT_VERSION_TIMEOUT_MS, env = process.env, spawnSyncFn = spawnSync } = {}) {
  if (!activePath || typeof activePath !== 'string') return null;
  const ext = path.extname(activePath).toLowerCase();
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : DEFAULT_VERSION_TIMEOUT_MS;
  const versionArgs = ['--version'];

  let runCmd = activePath;
  let runArgs = versionArgs;
  let windowsVerbatimArguments = false;

  if (IS_WIN && (ext === '.cmd' || ext === '.bat')) {
    const nodeShimScript = resolveWindowsNpmNodeShim(activePath);
    if (nodeShimScript) {
      runCmd = process.execPath;
      runArgs = [nodeShimScript, ...versionArgs];
    } else {
      const cmdExe = resolveWindowsCmdExe({ env });
      if (!cmdExe) return null;
      try {
        runCmd = cmdExe;
        runArgs = buildSafeCmdBatchArgs(activePath, versionArgs);
        windowsVerbatimArguments = true;
      } catch {
        return null;
      }
    }
  } else if (IS_WIN && ext === '.ps1') {
    const resolvedPwsh = resolveWindowsCommand('pwsh', { env });
    let psExe = null;
    if (
      resolvedPwsh &&
      !resolvedPwsh.blockedCwdShadow &&
      !resolvedPwsh.isBatch &&
      typeof resolvedPwsh.path === 'string' &&
      path.isAbsolute(resolvedPwsh.path)
    ) {
      psExe = resolvedPwsh.path;
    } else {
      psExe = resolveWindowsPowerShellExe({ env });
    }
    if (!psExe) return null;
    runCmd = psExe;
    runArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', activePath, ...versionArgs];
  }

  try {
    const res = spawnSyncFn(runCmd, runArgs, {
      shell: false,
      timeout: safeTimeout,
      cwd: os.tmpdir(),
      windowsHide: true,
      windowsVerbatimArguments,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: MAX_PROBE_BUFFER_BYTES,
      env,
    });
    if (!res || res.error || res.signal || res.status !== 0) {
      return null;
    }
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    return extractSemver(combined);
  } catch {
    return null;
  }
}

function cloneInstallAction(act) {
  if (!act || typeof act !== 'object' || typeof act.cmd !== 'string' || !act.cmd.trim()) return null;
  const cmd = act.cmd.trim();
  const args = Array.isArray(act.args) ? act.args.map((a) => String(a)) : [];
  const label = typeof act.label === 'string' && act.label.trim() ? act.label.trim() : `${cmd} ${args.join(' ')}`.trim();
  return { cmd, args, label };
}

function buildUtilityUpdateAction(u, source = null) {
  const hasSafeNpm = typeof u?.npmPkg === 'string' && SAFE_NPM_PKG_RE.test(u.npmPkg.trim());
  const makeValidatedNpm = () => {
    if (!hasSafeNpm) return null;
    const pkg = u.npmPkg.trim();
    const candidate = {
      cmd: 'npm',
      args: ['install', '-g', `${pkg}@latest`],
      label: `npm install -g ${pkg}@latest`,
    };
    return validateInstallAction(candidate) ? candidate : null;
  };

  const upgradeUvIfNeeded = (act) => {
    if (act && act.cmd === 'uv' && Array.isArray(act.args) && act.args[0] === 'tool' && act.args[1] === 'install' && act.args[2]) {
      const upgraded = {
        cmd: 'uv',
        args: ['tool', 'upgrade', ...act.args.slice(2)],
        label: `uv tool upgrade ${act.args.slice(2).join(' ')}`,
      };
      if (validateInstallAction(upgraded)) return upgraded;
    }
    return act;
  };

  if (source === 'npm') {
    return makeValidatedNpm();
  }
  if (source === 'brew') {
    // Do not fall back to cargo/npm when active binary is Homebrew-owned
    return null;
  }
  if (source === 'winget' && IS_WIN) {
    const resolved = resolveRegistryInstallAction(u, 'utility');
    if (resolved?.cmd === 'winget') return cloneInstallAction(resolved);
    return null;
  }
  if (source === 'cargo') {
    const resolved = resolveRegistryInstallAction(u, 'utility') || cloneInstallAction(u?.install);
    if (resolved?.cmd === 'cargo' && validateInstallAction(resolved)) return cloneInstallAction(resolved);
    return null;
  }
  if (hasSafeNpm) {
    return makeValidatedNpm();
  }
  const resolved = resolveRegistryInstallAction(u, 'utility');
  if (resolved?.cmd && validateInstallAction(resolved)) return upgradeUvIfNeeded(cloneInstallAction(resolved));
  const primary = cloneInstallAction(u?.install);
  if (primary && validateInstallAction(primary)) return upgradeUvIfNeeded(primary);
  if (IS_WIN) {
    const winFallback = cloneInstallAction(u?.installWin);
    if (winFallback && validateInstallAction(winFallback)) return upgradeUvIfNeeded(winFallback);
  }
  return null;
}

function formatWorksWithSafe(item, installedHarnesses) {
  try {
    if (typeof formatWorksWith === 'function') {
      const info = formatWorksWith(item, installedHarnesses);
      return {
        worksWith: Array.isArray(info?.tokens) && info.tokens.length > 0 ? info.tokens : null,
        worksWithLabel: typeof info?.label === 'string' ? info.label : '',
      };
    }
  } catch {}
  const raw = Array.isArray(item?.worksWith) ? item.worksWith.filter((t) => typeof t === 'string' && t.trim()) : [];
  return {
    worksWith: raw.length > 0 ? raw : null,
    worksWithLabel: raw.join(' · '),
  };
}

/**
 * Scan catalog utilities across PATH (skipping UNC paths) and well-known user bin directories,
 * optionally probing `--version` safely with `shell: false`.
 */
export function scanInstalledUtilities(opts = {}) {
  const registry = opts.registry || getActiveRegistry();
  const catalogUtilities = Array.isArray(registry?.utilities) ? registry.utilities : [];
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : opts.env
        ? String(getEnvCaseInsensitive(envObj, 'HOME') || getEnvCaseInsensitive(envObj, 'USERPROFILE') || HOME)
        : HOME;
  const explicitEnvAppData = opts.env ? getEnvCaseInsensitive(opts.env, 'APPDATA') : undefined;
  const rawAppData =
    typeof opts.appDataDir === 'string' && opts.appDataDir.trim()
      ? opts.appDataDir.trim()
      : explicitEnvAppData
        ? String(explicitEnvAppData).trim()
        : opts.homeDir
          ? path.join(homeDir, 'AppData', 'Roaming')
          : getEnvCaseInsensitive(process.env, 'APPDATA') || (IS_WIN ? path.join(homeDir, 'AppData', 'Roaming') : null);
  const npmBinDir = rawAppData ? path.join(rawAppData, 'npm') : null;

  const rawPathEnv =
    opts.pathEnv !== undefined
      ? opts.pathEnv
      : getEnvCaseInsensitive(envObj, 'PATH') ?? '';
  const rawPathExt =
    opts.pathExt !== undefined
      ? opts.pathExt
      : getEnvCaseInsensitive(envObj, 'PATHEXT');

  const { dirs: pathDirs, dirSet: pathDirSet, excludedRoots } = parseSafePathDirs(rawPathEnv, {
    cwd: opts.cwd || process.cwd(),
    homeDir,
    allowCwdPath: Boolean(opts.allowCwdPath),
  });
  const wellKnownDirs = buildWellKnownUserBinDirs(homeDir, rawAppData).filter(
    (d) =>
      !pathDirSet.has(normalizeFsPath(d)) &&
      !excludedRoots.some((root) => isInsideOrEqualDir(d, root))
  );
  const safeProbeEnv = buildSafeProbeEnv(envObj, [...pathDirs, ...wellKnownDirs]);
  const winExts = IS_WIN ? getWinPathExts(rawPathExt) : null;

  const probeVersions = opts.probeVersions !== false;
  const allowUntrustedProbes = Boolean(opts.allowUntrustedProbes);
  const trustedCmds = allowUntrustedProbes ? null : getTrustedBundledUtilityCmds();
  const versionTimeoutMs =
    Number.isFinite(opts.versionTimeoutMs) && opts.versionTimeoutMs > 0
      ? opts.versionTimeoutMs
      : DEFAULT_VERSION_TIMEOUT_MS;
  const installedHarnesses = opts.installedHarnesses ?? [];
  const onlyInstalled = Boolean(opts.onlyInstalled);
  const spawnSyncFn = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;

  const results = [];

  for (const u of catalogUtilities) {
    if (!u || typeof u !== 'object' || !u.id) continue;

    const rawCandidates = [u.checkCmd, ...(Array.isArray(u.altCmds) ? u.altCmds : [])];
    const cmdNames = [];
    const seenCmds = new Set();
    for (const raw of rawCandidates) {
      if (!isSafeCmdName(raw)) continue;
      const trimmed = raw.trim();
      const key = IS_WIN ? trimmed.toLowerCase() : trimmed;
      if (!seenCmds.has(key)) {
        seenCmds.add(key);
        cmdNames.push(trimmed);
      }
    }

    let hit = null;
    let inPath = false;
    if (cmdNames.length > 0) {
      const pathHit = findCommandInDirs(cmdNames, pathDirs, winExts);
      if (pathHit) {
        hit = pathHit;
        inPath = true;
      } else {
        const offPathHit = findCommandInDirs(cmdNames, wellKnownDirs, winExts);
        if (offPathHit) {
          hit = offPathHit;
          inPath = false;
        }
      }
    }

    const installed = Boolean(hit);
    if (onlyInstalled && !installed) continue;

    const activePath = hit ? hit.path : null;
    const activeDir = hit ? hit.dir : null;
    const source = installed ? classifyUtilitySource(activePath, activeDir, inPath, npmBinDir) : null;
    const matchedCmdKey = hit?.command ? (IS_WIN ? hit.command.toLowerCase() : hit.command) : null;
    const probeTrusted =
      (allowUntrustedProbes || Boolean(matchedCmdKey && trustedCmds?.has(matchedCmdKey))) &&
      !isExecutableInsideExcludedRoots(activePath, excludedRoots);
    const version =
      installed && probeVersions && probeTrusted
        ? probeUtilityVersion(activePath, { timeoutMs: versionTimeoutMs, env: safeProbeEnv, spawnSyncFn })
        : null;

    const ww = formatWorksWithSafe(u, installedHarnesses);
    const install = resolveRegistryInstallAction(u, 'utility') || cloneInstallAction(u.install) || null;
    const updateAction = buildUtilityUpdateAction(u, source);
    const githubRepo =
      typeof u.githubRepo === 'string' && u.githubRepo.trim()
        ? u.githubRepo.trim()
        : extractGithubRepoFromHomepage(u.homepage);

    results.push({
      id: u.id,
      name: u.name || u.id,
      vendor: u.vendor || 'Community',
      category: u.category || 'Utility',
      kind: 'utility',
      type: 'UTIL',
      installed,
      version,
      latestVersion: null,
      outdated: false,
      activePath,
      activeDir,
      inPath,
      source,
      npmPkg: u.npmPkg || null,
      githubRepo: githubRepo || null,
      homepage: u.homepage || null,
      description: u.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: ww.worksWithLabel,
      install,
      updateAction,
    });
  }

  return results;
}

function resolveUtilityProbeInvocation(activePath, { env = process.env, versionArgs = ['--version'] } = {}) {
  const ext = IS_WIN ? path.extname(activePath).toLowerCase() : '';
  let runCmd = activePath;
  let runArgs = [...versionArgs];
  let windowsVerbatimArguments = false;

  if (IS_WIN && (ext === '.cmd' || ext === '.bat')) {
    const nodeShimScript = resolveWindowsNpmNodeShim(activePath);
    if (nodeShimScript) {
      runCmd = process.execPath;
      runArgs = [nodeShimScript, ...versionArgs];
    } else {
      const cmdExe = resolveWindowsCmdExe({ env });
      if (!cmdExe) return null;
      try {
        runCmd = cmdExe;
        runArgs = buildSafeCmdBatchArgs(activePath, versionArgs);
        windowsVerbatimArguments = true;
      } catch {
        return null;
      }
    }
  } else if (IS_WIN && ext === '.ps1') {
    const resolvedPwsh = resolveWindowsCommand('pwsh', { env });
    let psExe = null;
    if (
      resolvedPwsh &&
      !resolvedPwsh.blockedCwdShadow &&
      !resolvedPwsh.isBatch &&
      typeof resolvedPwsh.path === 'string' &&
      path.isAbsolute(resolvedPwsh.path)
    ) {
      psExe = resolvedPwsh.path;
    } else {
      psExe = resolveWindowsPowerShellExe({ env });
    }
    if (!psExe) return null;
    runCmd = psExe;
    runArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', activePath, ...versionArgs];
  }
  return { runCmd, runArgs, windowsVerbatimArguments };
}

function readNpmShimPackageVersion(activePath, npmPkg = null) {
  try {
    // Only read package.json owned by a verified npm shim target or a symlink resolving inside node_modules/<npmPkg>/
    const candidates = [];
    if (IS_WIN && /\.(?:cmd|bat)$/i.test(activePath)) {
      const shimScript = resolveWindowsNpmNodeShim(activePath);
      if (shimScript) {
        let cur = path.dirname(shimScript);
        for (let depth = 0; depth < 4; depth++) {
          candidates.push(path.join(cur, 'package.json'));
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      }
    } else {
      try {
        const real = fs.realpathSync(activePath);
        if (normalizeFsPath(real) !== normalizeFsPath(activePath) && /[\\/]node_modules[\\/]/i.test(real)) {
          let cur = path.dirname(real);
          for (let depth = 0; depth < 4; depth++) {
            candidates.push(path.join(cur, 'package.json'));
            const parent = path.dirname(cur);
            if (parent === cur) break;
            cur = parent;
          }
        }
      } catch {}
    }
    for (const pkgPath of candidates) {
      const readRes = readFileBoundedSingleFd(pkgPath, 64 * 1024);
      if (!readRes.ok || readRes.truncated) continue;
      try {
        const parsed = JSON.parse(readRes.text);
        if (npmPkg && parsed?.name && parsed.name !== npmPkg) continue;
        if (typeof parsed?.version === 'string' && extractSemver(parsed.version)) {
          return extractSemver(parsed.version);
        }
      } catch {}
    }
  } catch {}
  return null;
}

function probeUtilityVersionAsync(activePath, { timeoutMs = DEFAULT_VERSION_TIMEOUT_MS, env = process.env, versionArgs = ['--version'], npmPkg = null } = {}) {
  if (!activePath || typeof activePath !== 'string' || CTRL_CHAR_RE.test(activePath)) return Promise.resolve(null);
  const fastPkgVer = readNpmShimPackageVersion(activePath, npmPkg);
  if (fastPkgVer) return Promise.resolve(fastPkgVer);
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 10_000) : DEFAULT_VERSION_TIMEOUT_MS;
  const spec = resolveUtilityProbeInvocation(activePath, { env, versionArgs });
  if (!spec) return Promise.resolve(null);

  return new Promise((resolve) => {
    let settled = false;
    let outLen = 0;
    const chunks = [];
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    let child = null;
    const timer = setTimeout(() => {
      if (child) {
        try {
          killProcessTree(child);
        } catch {}
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {}
      }
      finish(null);
    }, safeTimeout);
    timer.unref?.();

    try {
      child = spawn(spec.runCmd, spec.runArgs, {
        shell: false,
        detached: !IS_WIN,
        cwd: os.tmpdir(),
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      const onChunk = (buf) => {
        if (outLen >= MAX_PROBE_BUFFER_BYTES) return;
        const slice = buf.subarray(0, MAX_PROBE_BUFFER_BYTES - outLen);
        chunks.push(slice);
        outLen += slice.length;
      };
      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);
      child.on('error', () => finish(null));
      child.on('close', (code, signal) => {
        if (signal || code !== 0) {
          finish(null);
          return;
        }
        const combined = Buffer.concat(chunks).toString('utf8').trim();
        finish(extractSemver(combined));
      });
    } catch {
      finish(null);
    }
  });
}

/**
 * Convenience helper returning only installed utilities from `scanInstalledUtilities`.
 */
export function getInstalledUtilities(opts = {}) {
  return scanInstalledUtilities({ ...opts, onlyInstalled: true });
}

/**
 * Async parallel variant of `scanInstalledUtilities` that discovers binaries synchronously (~5ms)
 * and probes installed `--version` outputs concurrently via `spawn` (`shell: false` + process-tree timeout cleanup).
 */
export async function scanInstalledUtilitiesAsync(opts = {}) {
  const probeVersions = opts.probeVersions !== false;
  const allowUntrustedProbes = Boolean(opts.allowUntrustedProbes);
  const trustedCmds = allowUntrustedProbes ? null : getTrustedBundledUtilityCmds();
  const list = scanInstalledUtilities({ ...opts, probeVersions: false });
  if (!probeVersions) return list;
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : opts.env
        ? String(getEnvCaseInsensitive(envObj, 'HOME') || getEnvCaseInsensitive(envObj, 'USERPROFILE') || HOME)
        : HOME;
  const rawPathEnv = opts.pathEnv !== undefined ? opts.pathEnv : getEnvCaseInsensitive(envObj, 'PATH') ?? '';
  const { dirs: pathDirs, excludedRoots } = parseSafePathDirs(rawPathEnv, {
    cwd: opts.cwd || process.cwd(),
    homeDir,
    allowCwdPath: Boolean(opts.allowCwdPath),
  });
  const safeProbeEnv = buildSafeProbeEnv(envObj, pathDirs);
  const versionTimeoutMs =
    Number.isFinite(opts.versionTimeoutMs) && opts.versionTimeoutMs > 0
      ? opts.versionTimeoutMs
      : DEFAULT_VERSION_TIMEOUT_MS;
  await Promise.all(
    list
      .filter((u) => {
        if (!u.installed || !u.activePath) return false;
        if (isExecutableInsideExcludedRoots(u.activePath, excludedRoots)) return false;
        if (allowUntrustedProbes) return true;
        const base = path.basename(u.activePath, IS_WIN ? path.extname(u.activePath) : '');
        const key = IS_WIN ? base.toLowerCase() : base;
        return Boolean(trustedCmds?.has(key));
      })
      .map(async (u) => {
        u.version = await probeUtilityVersionAsync(u.activePath, {
          timeoutMs: versionTimeoutMs,
          env: safeProbeEnv,
          npmPkg: u.npmPkg || null,
        });
      })
  );
  return list;
}

export async function getInstalledUtilitiesAsync(opts = {}) {
  return scanInstalledUtilitiesAsync({ ...opts, onlyInstalled: true });
}

function buildUtilityLatestSource(u) {
  if (typeof u?.npmPkg === 'string' && u.npmPkg.trim()) {
    return { type: 'npm', pkg: u.npmPkg.trim() };
  }
  if (typeof u?.githubRepo === 'string' && u.githubRepo.trim()) {
    return { type: 'github', repo: u.githubRepo.trim() };
  }
  return { type: 'none' };
}

function computeIsOutdated(version, latestVersion) {
  if (!version || !latestVersion) return false;
  const cmp = compareSemver(version, latestVersion);
  return cmp !== null && cmp < 0;
}

function computeUtilityUpdateStatus(version, latestVersion, inPath = true) {
  if (inPath === false) return 'not-in-path';
  if (!latestVersion) return 'managed';
  if (!version) return 'unknown';
  const cmp = compareSemver(version, latestVersion);
  if (cmp === null) return 'unknown';
  if (cmp < 0) return 'outdated';
  if (cmp > 0) return 'ahead';
  return 'up-to-date';
}

/**
 * Check latest available versions for installed utilities with `npmPkg` or `githubRepo`,
 * reusing `checkLatestVersions` and `version-cache.json` for fast cached startup and resilient offline handling.
 */
export async function checkUtilityLatestVersions(utilities, opts = {}) {
  if (!Array.isArray(utilities)) return [];

  const checkable = [];
  const adapterToUtil = new Map();
  let cachedVersionData = null;
  if (opts.cacheOnly === true) {
    try {
      cachedVersionData = readVersionCache(opts);
    } catch {
      cachedVersionData = null;
    }
  }

  for (const u of utilities) {
    if (!u || typeof u !== 'object') continue;
    if (!u.installed) {
      u.outdated = false;
      continue;
    }
    const latestSource = buildUtilityLatestSource(u);
    if (latestSource.type === 'none') {
      u.outdated = computeIsOutdated(u.version, u.latestVersion);
      u.updateStatus = computeUtilityUpdateStatus(u.version, u.latestVersion, u.inPath);
      continue;
    }

    if (opts.cacheOnly === true) {
      const sourceKey =
        latestSource.type === 'npm'
          ? `npm:${latestSource.pkg}`
          : `github:${latestSource.repo}`;
      const cachedSource =
        cachedVersionData && Object.hasOwn(cachedVersionData, sourceKey)
          ? cachedVersionData[sourceKey]
          : null;
      const cachedById =
        cachedVersionData?.installedById && Object.hasOwn(cachedVersionData.installedById, u.id)
          ? cachedVersionData.installedById[u.id]
          : null;
      const matchingById =
        cachedById && (!cachedById.latestSourceKey || cachedById.latestSourceKey === sourceKey)
          ? cachedById
          : null;
      const latest = cachedSource?.version || matchingById?.latestVersion || u.latestVersion || null;
      u.latestVersion = latest;
      u.outdated = computeIsOutdated(u.version, latest);
      u.updateStatus = computeUtilityUpdateStatus(u.version, latest, u.inPath);
      continue;
    }

    const adapter = {
      id: u.id,
      installed: true,
      installedVersion: u.version || null,
      latestVersion: u.latestVersion || null,
      githubRepo: u.githubRepo || null,
      latestSource,
    };
    checkable.push(adapter);
    adapterToUtil.set(adapter, u);
  }

  if (checkable.length > 0) {
    try {
      await checkLatestVersions(checkable, {
        ...opts,
        includeStars: opts.includeStars ?? false,
      });
      for (const adapter of checkable) {
        const u = adapterToUtil.get(adapter);
        if (!u) continue;
        u.latestVersion = adapter.latestVersion || null;
        u.outdated = computeIsOutdated(u.version, u.latestVersion);
        u.updateStatus = computeUtilityUpdateStatus(u.version, u.latestVersion, u.inPath);
      }
    } catch {
      for (const adapter of checkable) {
        const u = adapterToUtil.get(adapter);
        if (!u) continue;
        u.outdated = computeIsOutdated(u.version, u.latestVersion);
        u.updateStatus = computeUtilityUpdateStatus(u.version, u.latestVersion, u.inPath);
      }
    }
  }

  return utilities;
}

function makeUniqueKey(baseKey, usedKeys) {
  if (!usedKeys.has(baseKey)) {
    usedKeys.add(baseKey);
    return baseKey;
  }
  let idx = 2;
  while (usedKeys.has(`${baseKey}:${idx}`)) {
    idx += 1;
  }
  const unique = `${baseKey}:${idx}`;
  usedKeys.add(unique);
  return unique;
}

/**
 * Build the deterministic unified row model for `[1] Installed` across all 6 Discover/Installed types:
 * `cli`, `app`, `utility`, `mcp`, `skill`, `lsp`.
 */
export function buildUnifiedInstalledRows({
  harnesses = [],
  desktopInfo = null,
  utilities = [],
  ecosystem = null,
  includeAllTypes = true,
} = {}) {
  const rows = [];
  const usedKeys = new Set();

  // 1. CLI / Agent TUI Harnesses
  for (const h of Array.isArray(harnesses) ? harnesses : []) {
    if (!h || !h.installed) continue;
    const id = h.id || h.name || 'unknown';
    const version = h.installedVersion || h.version || null;
    const latestVersion = h.latestVersion || null;
    const outdated =
      typeof h.outdated === 'boolean'
        ? h.outdated
        : typeof h.updateStatus === 'string'
          ? h.updateStatus === 'outdated'
          : computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(
      h.hasIssue ||
        (h.health && h.health !== 'ok') ||
        h.inPath === false ||
        h.archMismatch ||
        (Array.isArray(h.duplicates) && h.duplicates.length > 0)
    );
    const ww = formatWorksWithSafe(h, harnesses);
    rows.push({
      key: makeUniqueKey(`cli:${id}`, usedKeys),
      id,
      kind: 'cli',
      typeBadge: h.type || (h.category === 'Agent TUI' ? 'TUI' : 'CLI'),
      name: h.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: h.inPath !== false,
      source: h.source || null,
      activePath: h.activePath || null,
      homepage: h.homepage || null,
      description: h.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: h.worksWithLabel || ww.worksWithLabel,
      item: h,
    });
  }

  // 2. Companion Desktop Apps
  const installedApps = Array.isArray(desktopInfo?.installed)
    ? desktopInfo.installed
    : Array.isArray(desktopInfo)
      ? desktopInfo.filter((a) => a && a.installed !== false)
      : [];
  for (const app of installedApps) {
    if (!app) continue;
    const id = app.id || app.name || 'unknown-app';
    const version = app.version || app.installedVersion || null;
    const latestVersion = app.latestVersion || null;
    const outdated =
      typeof app.outdated === 'boolean'
        ? app.outdated
        : app.updateStatus === 'outdated' || computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(app.hasIssue || app.archMismatch || (app.health && app.health !== 'ok'));
    const rawWorksWith = Array.isArray(app.worksWith) ? app.worksWith : app.harnessId ? [app.harnessId] : null;
    const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
    rows.push({
      key: makeUniqueKey(`app:${id}`, usedKeys),
      id,
      kind: 'app',
      typeBadge: 'APP',
      name: app.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: null,
      source: app.source || null,
      activePath: app.installPath || app.activePath || null,
      homepage: app.homepage || null,
      description: app.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: app.worksWithLabel || ww.worksWithLabel,
      item: app,
    });
  }

  if (!includeAllTypes) {
    return rows;
  }

  // 3. Installed Utilities
  for (const u of Array.isArray(utilities) ? utilities : []) {
    if (!u || !u.installed) continue;
    const id = u.id || u.name || 'unknown-util';
    const version = u.version || u.installedVersion || null;
    const latestVersion = u.latestVersion || null;
    const outdated =
      typeof u.outdated === 'boolean'
        ? u.outdated
        : u.updateStatus === 'outdated' || computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(u.hasIssue || u.inPath === false || (u.health && u.health !== 'ok'));
    const ww = formatWorksWithSafe(u, harnesses);
    rows.push({
      key: makeUniqueKey(`utility:${id}`, usedKeys),
      id,
      kind: 'utility',
      typeBadge: 'UTIL',
      name: u.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: u.inPath !== false,
      source: u.source || null,
      activePath: u.activePath || null,
      homepage: u.homepage || null,
      description: u.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: u.worksWithLabel || ww.worksWithLabel,
      item: u,
    });
  }

  // 4. Configured MCP Servers (prefer grouped view when present, else flat mcpServers)
  const mcpGroups = Array.isArray(ecosystem?.mcpGroups) ? ecosystem.mcpGroups : [];
  const mcpServers = Array.isArray(ecosystem?.mcpServers) ? ecosystem.mcpServers : [];
  if (mcpGroups.length > 0) {
    for (const g of mcpGroups) {
      if (!g) continue;
      const id = g.canonicalName || g.id || g.displayName || 'unknown-mcp';
      const harnessList = Array.isArray(g.harnesses) ? g.harnesses : [];
      const rawWorksWith = Array.isArray(g.worksWith) ? g.worksWith : harnessList.length > 0 ? harnessList : ['mcp-clients'];
      const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
      const hasIssue = Boolean(
        g.hasIssue || g.hasIssues || g.brokenCount > 0 || g.status === 'broken' || g.status === 'mismatch' || g.broken
      );
      const count = harnessList.length || (Array.isArray(g.entries) ? g.entries.length : 0);
      rows.push({
        key: makeUniqueKey(`mcp:${id}`, usedKeys),
        id,
        kind: 'mcp',
        typeBadge: 'MCP',
        name: g.displayName || g.name || id,
        version: g.version || null,
        latestVersion: g.latestVersion || null,
        outdated: Boolean(g.outdated),
        hasIssue,
        inPath: null,
        source: harnessList.length > 0 ? harnessList.join(', ') : g.transport || 'MCP',
        activePath: g.entries?.[0]?.resolvedPath || g.entries?.[0]?.configPath || null,
        homepage: g.homepage || g.entries?.[0]?.url || null,
        description:
          g.description ||
          `${g.transport || 'stdio'} MCP${count > 0 ? ` · ${count} harness${count === 1 ? '' : 'es'}` : ''}`,
        worksWith: ww.worksWith,
        worksWithLabel: g.worksWithLabel || ww.worksWithLabel,
        item: g,
      });
    }
  } else {
    for (const s of mcpServers) {
      if (!s) continue;
      const id = s.id || s.name || 'unknown-mcp';
      const rawWorksWith = Array.isArray(s.worksWith) ? s.worksWith : s.harnessId ? [s.harnessId] : ['mcp-clients'];
      const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
      const hasIssue = Boolean(s.hasIssue || s.broken || s.commandMissing || s.urlMissing || s.status === 'broken');
      rows.push({
        key: makeUniqueKey(`mcp:${id}`, usedKeys),
        id,
        kind: 'mcp',
        typeBadge: 'MCP',
        name: s.name || id,
        version: s.version || null,
        latestVersion: s.latestVersion || null,
        outdated: Boolean(s.outdated),
        hasIssue,
        inPath: null,
        source: s.source || s.harnessId || s.transport || null,
        activePath: s.resolvedPath || s.configPath || null,
        homepage: s.homepage || s.url || null,
        description: s.description || (s.target ? `${s.transport || 'stdio'} · ${s.target}` : ''),
        worksWith: ww.worksWith,
        worksWithLabel: s.worksWithLabel || ww.worksWithLabel,
        item: s,
      });
    }
  }

  // 5. Installed Skills
  for (const sk of Array.isArray(ecosystem?.skills) ? ecosystem.skills : []) {
    if (!sk) continue;
    const id = sk.id || sk.name || 'unknown-skill';
    const version = sk.installedVersion || sk.version || null;
    const latestVersion = sk.latestVersion || null;
    const outdated =
      typeof sk.outdated === 'boolean' ? sk.outdated : computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(sk.hasIssue || sk.broken || sk.isOverride || sk.duplicateStatus === 'override');
    const rawWorksWith = Array.isArray(sk.worksWith) && sk.worksWith.length > 0 ? sk.worksWith : ['skills-agents'];
    const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
    const sourceStr =
      sk.source ||
      sk.lockSource ||
      (Array.isArray(sk.scopes) && sk.scopes.length > 0 ? sk.scopes.join(', ') : null);
    rows.push({
      key: makeUniqueKey(`skill:${id}`, usedKeys),
      id,
      kind: 'skill',
      typeBadge: 'SKL',
      name: sk.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: null,
      source: sourceStr,
      activePath: sk.path || sk.dir || null,
      homepage:
        sk.homepage ||
        (typeof sk.source === 'string' && /^https?:\/\//i.test(sk.source) ? sk.source : null),
      description: sk.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: sk.worksWithLabel || ww.worksWithLabel,
      item: sk,
    });
  }

  // 6. Installed / Configured Language Servers (LSPs)
  for (const l of Array.isArray(ecosystem?.lsps) ? ecosystem.lsps : []) {
    if (!l) continue;
    const id = l.id || l.command || l.name || 'unknown-lsp';
    const version = l.version || null;
    const latestVersion = l.latestVersion || null;
    const outdated =
      typeof l.outdated === 'boolean' ? l.outdated : computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(
      l.hasIssue || l.broken || l.status === 'broken' || (l.inPath === false && !l.workspaceRelative)
    );
    const rawWorksWith = Array.isArray(l.worksWith) && l.worksWith.length > 0 ? l.worksWith : ['lsp-editors'];
    const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
    rows.push({
      key: makeUniqueKey(`lsp:${id}`, usedKeys),
      id,
      kind: 'lsp',
      typeBadge: 'LSP',
      name: l.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: typeof l.inPath === 'boolean' ? l.inPath : null,
      source: l.source || null,
      activePath: l.path || l.configPath || null,
      homepage: l.homepage || null,
      description: l.description || (l.language ? `${l.language} language server` : ''),
      worksWith: ww.worksWith,
      worksWithLabel: l.worksWithLabel || ww.worksWithLabel,
      item: l,
    });
  }

  return rows;
}

/**
 * Filter unified installed rows by filter chip (`all`, `cli`, `app`, `utility`, `mcp`, `skill`, `lsp`,
 * `updates`, `issues`, `wsl`) and optional free-text search query.
 */
export function filterUnifiedInstalledRows(rows, filterId = 'all', searchQuery = '') {
  if (!Array.isArray(rows)) return [];
  const activeFilter = typeof filterId === 'string' && filterId.trim() ? filterId.trim().toLowerCase() : 'all';

  let filtered = rows;
  if (activeFilter !== 'all') {
    if (activeFilter === 'cli') {
      filtered = rows.filter((r) => r && (r.kind === 'cli' || r.kind === 'tui'));
    } else if (activeFilter === 'updates') {
      filtered = rows.filter((r) => r && Boolean(r.outdated) && !r.item?.ignored);
    } else if (activeFilter === 'issues') {
      filtered = rows.filter((r) => r && Boolean(r.hasIssue));
    } else if (activeFilter === 'wsl') {
      filtered = rows.filter(
        (r) =>
          r &&
          (r.kind === 'wsl' ||
            r.kind === 'wsl-harness' ||
            r.kind === 'wsl-lsp' ||
            r.kind === 'distro' ||
            r.item?.isWsl === true)
      );
    } else {
      filtered = rows.filter((r) => r && r.kind === activeFilter);
    }
  }

  const needle = typeof searchQuery === 'string' ? searchQuery.trim().toLowerCase() : '';
  if (!needle) return filtered;

  return filtered.filter((r) => {
    if (!r) return false;
    const hay = [
      r.name,
      r.id,
      r.kind,
      r.typeBadge,
      r.source,
      r.activePath,
      r.description,
      r.worksWithLabel,
      r.version,
      r.latestVersion,
      r.item?.vendor,
      r.item?.category,
      r.item?.language,
      r.item?.npmPkg,
      ...(Array.isArray(r.worksWith) ? r.worksWith : []),
    ];
    return hay.some((v) => v !== null && v !== undefined && String(v).toLowerCase().includes(needle));
  });
}

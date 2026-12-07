import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { IS_WIN, IS_WSL, isHomebrewCellarPath, normalizeFsPath } from './platform.js';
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
import {
  checkLatestVersions,
  compareSemver,
  getBinaryVersionSignature,
  getCachedBinaryVersion,
  readVersionCache,
  recordBinaryVersionCache,
} from './versions.js';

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
const DEFAULT_PROBE_CONCURRENCY = 6;
const MAX_PROBE_CONCURRENCY = 16;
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

function isDirSafeForProbe(dir, excludedRoots) {
  if (typeof dir !== 'string') return false;
  const cleaned = dir.trim();
  if (!cleaned || isUncPath(cleaned) || isWindowsMountInWsl(cleaned) || !path.isAbsolute(cleaned)) {
    return false;
  }
  const absDir = path.resolve(cleaned);
  let realDir = absDir;
  try {
    realDir = fs.realpathSync(absDir);
  } catch {}
  return !excludedRoots.some((root) => isInsideOrEqualDir(absDir, root) || isInsideOrEqualDir(realDir, root));
}

function parseSafePathDirs(pathEnv, { cwd = process.cwd(), homeDir = HOME, allowCwdPath = false } = {}) {
  const sep = IS_WIN ? ';' : ':';
  const dirs = [];
  const dirSet = new Set();
  const safeProbeDirs = [];
  const excludedRoots = computeExcludedCheckoutRoots({ cwd, homeDir, allowCwdPath });
  for (const part of String(pathEnv || '').split(sep)) {
    const cleaned = part.trim().replace(/^"|"$/g, '').trim();
    if (!cleaned || isUncPath(cleaned) || isWindowsMountInWsl(cleaned)) continue;
    // Reject relative PATH entries (e.g. ".", "./bin", "node_modules/.bin") so CWD cannot hijack probes
    if (!path.isAbsolute(cleaned)) continue;
    const absDir = path.resolve(cleaned);
    const norm = normalizeFsPath(absDir);
    if (!norm || dirSet.has(norm)) continue;
    dirSet.add(norm);
    dirs.push(absDir);
    // Keep excluded checkout directories visible in PATH inventory, but omit them from probe env PATH
    if (isDirSafeForProbe(absDir, excludedRoots)) {
      safeProbeDirs.push(absDir);
    }
  }
  return { dirs, dirSet, safeProbeDirs, excludedRoots };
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

function isUvManagedExecutable(activePath) {
  if (!activePath || typeof activePath !== 'string') return false;
  const norm = activePath.replace(/\\/g, '/').toLowerCase();
  if (norm.includes('/uv/tools/')) return true;
  try {
    const real = fs.realpathSync(activePath).replace(/\\/g, '/').toLowerCase();
    if (real.includes('/uv/tools/')) return true;
  } catch {}
  // Check POSIX wrapper shebang (e.g. `#!/home/user/.local/share/uv/tools/<pkg>/bin/python`)
  // or small launcher scripts referencing `/uv/tools/` without reading large binaries.
  try {
    const fd = fs.openSync(activePath, 'r');
    try {
      const buf = Buffer.alloc(512);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n > 2 && buf[0] === 0x23 && buf[1] === 0x21) {
        const firstLine = buf.subarray(0, n).toString('utf8').split(/\r?\n/)[0] || '';
        if (firstLine.replace(/\\/g, '/').toLowerCase().includes('/uv/tools/')) {
          return true;
        }
      }
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  } catch {}
  return false;
}

export function classifyUtilitySource(activePath, activeDir, inPath, npmBinDir, opts = {}) {
  if (!activePath) return null;
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const realpathSyncFn = typeof opts.realpathSync === 'function' ? opts.realpathSync : fs.realpathSync;
  const norm = activePath.replace(/\\/g, '/').toLowerCase();
  const normDir = activeDir ? normalizeFsPath(activeDir) : '';
  const normNpmBin = npmBinDir ? normalizeFsPath(npmBinDir) : '';

  // Homebrew Cellar formulas (including Node-based formulas under Cellar/<formula>/<ver>/libexec/lib/node_modules/)
  // must be classified as brew before /node_modules/ checks, while keeping Homebrew-Node global npm installs
  // under /opt/homebrew/lib/node_modules, /usr/local/lib/node_modules, or Linuxbrew lib/node_modules as npm.
  if (isHomebrewCellarPath(activePath, isWin)) return 'brew';

  let real = null;
  let realSlash = null;
  if (!isWin) {
    try {
      const realRaw = realpathSyncFn(activePath);
      if (typeof realRaw === 'string' && realRaw) {
        if (isHomebrewCellarPath(realRaw, isWin)) return 'brew';
        realSlash = realRaw.replace(/\\/g, '/');
        real = realSlash.toLowerCase();
      }
    } catch {}
  }

  if (
    (normNpmBin && normDir === normNpmBin) ||
    norm.includes('/appdata/roaming/npm/') ||
    norm.includes('/.npm-global/') ||
    norm.includes('/node_modules/')
  ) {
    return 'npm';
  }

  if (real) {
    if (real.includes('/node_modules/')) return 'npm';
    if (
      real.includes('/opt/homebrew/') ||
      real.includes('/linuxbrew/') ||
      /\/Cellar\/[A-Za-z0-9][A-Za-z0-9@._+-]*\/(?:\d[A-Za-z0-9._+-]*|HEAD(?:-[A-Za-z0-9._+-]+)?)\/(?:bin|sbin)\//.test(realSlash)
    ) {
      return 'brew';
    }
  }

  if (norm.includes('/.cargo/bin/')) return 'cargo';
  if (norm.includes('/opt/homebrew/') || norm.includes('/linuxbrew/') || norm.includes('/usr/local/cellar/')) {
    return 'brew';
  }
  if (isUvManagedExecutable(activePath)) return 'uv';
  if (norm.includes('/.local/bin/')) return 'user-bin';
  if (norm.includes('/go/bin/')) return 'go';
  if (norm.includes('/.bun/bin/')) return 'bun';
  if (norm.includes('/scoop/shims/')) return 'scoop';
  if (norm.includes('/winget/links/') || norm.includes('/microsoft/winget/packages/')) return 'winget';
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

function deriveUvUpgradeAction(rawAct) {
  const validated = validateInstallAction(rawAct);
  if (
    !validated ||
    validated.cmd !== 'uv' ||
    validated.args.length !== 3 ||
    validated.args[0] !== 'tool' ||
    validated.args[1] !== 'install'
  ) {
    return null;
  }
  const pkg = validated.args[2];
  return {
    cmd: 'uv',
    args: ['tool', 'upgrade', pkg],
    label: `uv tool upgrade ${pkg}`,
  };
}

function pickValidatedActionByCmd(u, targetCmd, preferWin = false) {
  const candidates = preferWin
    ? [u?.installWin, u?.install, u?.installMac]
    : [u?.install, u?.installWin, u?.installMac];
  for (const cand of candidates) {
    const validated = validateInstallAction(cand);
    if (validated && validated.cmd === targetCmd) {
      return cloneInstallAction(validated);
    }
  }
  return null;
}

function pickValidatedUvUpgrade(u) {
  for (const cand of [u?.install, u?.installWin, u?.installMac]) {
    const upgraded = deriveUvUpgradeAction(cand);
    if (upgraded) return upgraded;
  }
  return null;
}

export function buildUtilityUpdateAction(u, source = null, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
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

  const toUpdateAction = (rawAct) => {
    const validated = validateInstallAction(rawAct);
    if (!validated) return null;
    if (validated.cmd === 'uv') {
      return deriveUvUpgradeAction(validated);
    }
    return cloneInstallAction(validated);
  };

  // For installed utilities (source !== null), only offer an automatic update command when
  // the detected package manager owns the active binary (never overwrite distro /usr/bin, brew, etc.).
  if (source !== null && source !== undefined) {
    if (source === 'npm') {
      return makeValidatedNpm() || pickValidatedActionByCmd(u, 'npm');
    }
    if (source === 'cargo') {
      // Select cargo action directly even on Windows where installWin (WinGet) is preferred for fresh installs.
      return pickValidatedActionByCmd(u, 'cargo');
    }
    if (source === 'go') {
      return pickValidatedActionByCmd(u, 'go');
    }
    if (source === 'winget') {
      return isWin ? pickValidatedActionByCmd(u, 'winget', true) : null;
    }
    if (source === 'uv') {
      return pickValidatedUvUpgrade(u);
    }
    // PATH (e.g. distro /usr/bin/rg), generic user-bin (e.g. pipx/manual ~/.local/bin),
    // brew, scoop, bun, or unknown ownership: no automatic package-manager update
    return null;
  }

  // Uninstalled catalog metadata fallback
  if (hasSafeNpm) {
    return makeValidatedNpm();
  }
  const resolved = resolveRegistryInstallAction(u, 'utility', opts);
  const resolvedUpd = toUpdateAction(resolved);
  if (resolvedUpd) return resolvedUpd;
  const primaryUpd = toUpdateAction(u?.install);
  if (primaryUpd) return primaryUpd;
  if (isWin) {
    const winFallback = toUpdateAction(u?.installWin);
    if (winFallback) return winFallback;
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

const DYNAMIC_SHIM_DIR_RE =
  /(?:^|\/)(?:\.(?:asdf|mise|rtx|pyenv|rbenv|nodenv|anyenv|volta|proto|shim)|asdf|mise|scoop|chocolatey|pyenv-win)\/(?:shims?|bin)\//i;

function isDynamicVersionManagerShim(activePath) {
  if (!activePath || typeof activePath !== 'string') return false;
  const norm = activePath.replace(/\\/g, '/');
  return DYNAMIC_SHIM_DIR_RE.test(norm);
}

function resolveUtilityBinarySignature(activePath) {
  if (!activePath || typeof activePath !== 'string') return null;
  if (isDynamicVersionManagerShim(activePath)) return null;
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(activePath)) {
    const shimTarget = resolveWindowsNpmNodeShim(activePath);
    if (shimTarget) {
      if (isDynamicVersionManagerShim(shimTarget)) return null;
      const targetSig = getBinaryVersionSignature(shimTarget);
      if (!targetSig) return null;
      return { path: activePath, size: targetSig.size, mtimeMs: targetSig.mtimeMs };
    }
  }
  return getBinaryVersionSignature(activePath);
}

function resolveProbeDedupKey(activePath) {
  if (!activePath || typeof activePath !== 'string') return '';
  let resolved = path.resolve(activePath);
  try {
    resolved = fs.realpathSync(activePath);
  } catch {}
  const normReal = normalizeFsPath(resolved) || normalizeFsPath(activePath);
  // Include invoked command basename so multicall shims (e.g. mise/asdf/busybox) that share one
  // realpath across different tool names are never collapsed onto the first tool's version.
  const invokedBase = path.basename(activePath);
  const normBase = IS_WIN ? invokedBase.toLowerCase() : invokedBase;
  return normReal ? `${normReal}\0${normBase}` : '';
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

  const { dirs: pathDirs, dirSet: pathDirSet, safeProbeDirs, excludedRoots } = parseSafePathDirs(rawPathEnv, {
    cwd: opts.cwd || process.cwd(),
    homeDir,
    allowCwdPath: Boolean(opts.allowCwdPath),
  });
  const wellKnownDirs = buildWellKnownUserBinDirs(homeDir, rawAppData).filter(
    (d) => !pathDirSet.has(normalizeFsPath(d))
  );
  const safeWellKnownDirs = wellKnownDirs.filter((d) => isDirSafeForProbe(d, excludedRoots));
  const safeProbeEnv = buildSafeProbeEnv(envObj, [...safeProbeDirs, ...safeWellKnownDirs]);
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
  const cacheOpts = opts.cacheDir ? { cacheDir: opts.cacheDir } : {};
  const useVersionCache =
    opts.useVersionCache !== undefined
      ? Boolean(opts.useVersionCache)
      : Boolean(opts.cacheDir) || typeof opts.spawnSync !== 'function';
  const versionCache = probeVersions && useVersionCache ? readVersionCache(cacheOpts) : null;
  const newBinaryCacheEntries = [];

  const probeCache = new Map();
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
    const inExcludedCheckout =
      installed &&
      (!isDirSafeForProbe(activeDir, excludedRoots) || isExecutableInsideExcludedRoots(activePath, excludedRoots));
    const probeTrusted =
      (allowUntrustedProbes || Boolean(matchedCmdKey && trustedCmds?.has(matchedCmdKey))) && !inExcludedCheckout;
    let version = null;
    if (installed && probeVersions && probeTrusted) {
      const dedupKey = resolveProbeDedupKey(activePath);
      if (dedupKey && probeCache.has(dedupKey)) {
        version = probeCache.get(dedupKey);
      } else {
        // Check npm shim package.json directly (spawn-free & always reflects manifest updates) before binary-sig cache.
        const fastPkgVer = readNpmShimPackageVersion(activePath, u.npmPkg || null);
        if (fastPkgVer) {
          version = fastPkgVer;
        } else {
          const sig = useVersionCache ? resolveUtilityBinarySignature(activePath) : null;
          const cachedVer = sig && versionCache ? getCachedBinaryVersion(sig, versionCache) : null;
          if (cachedVer) {
            version = cachedVer;
          } else {
            version = probeUtilityVersion(activePath, { timeoutMs: versionTimeoutMs, env: safeProbeEnv, spawnSyncFn });
            if (version && sig && useVersionCache && !opts.skipCacheWrite) {
              newBinaryCacheEntries.push({ ...sig, version });
            }
          }
        }
        if (dedupKey) probeCache.set(dedupKey, version);
      }
    }

    const ww = formatWorksWithSafe(u, installedHarnesses);
    const install = resolveRegistryInstallAction(u, 'utility') || cloneInstallAction(u.install) || null;
    const updateAction = inExcludedCheckout ? null : buildUtilityUpdateAction(u, source);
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

  if (newBinaryCacheEntries.length > 0 && !opts.skipCacheWrite) {
    recordBinaryVersionCache(newBinaryCacheEntries, cacheOpts);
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

function terminateProbeChild(child) {
  if (!child) return;
  try {
    if (!IS_WIN && child.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill?.('SIGKILL');
        } catch {}
      }
    } else if (child.pid) {
      killProcessTree(child);
    } else {
      child.kill?.('SIGKILL');
    }
  } catch {
    try {
      child.kill?.();
    } catch {}
  }
  try {
    child.stdout?.destroy?.();
    child.stderr?.destroy?.();
  } catch {}
}

function probeUtilityVersionAsync(
  activePath,
  {
    timeoutMs = DEFAULT_VERSION_TIMEOUT_MS,
    env = process.env,
    versionArgs = ['--version'],
    npmPkg = null,
    signal = null,
    spawnFn = spawn,
  } = {}
) {
  if (!activePath || typeof activePath !== 'string' || CTRL_CHAR_RE.test(activePath)) return Promise.resolve(null);
  if (signal?.aborted) return Promise.resolve(null);
  const fastPkgVer = readNpmShimPackageVersion(activePath, npmPkg);
  if (fastPkgVer) return Promise.resolve(fastPkgVer);
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 10_000) : DEFAULT_VERSION_TIMEOUT_MS;
  const spec = resolveUtilityProbeInvocation(activePath, { env, versionArgs });
  if (!spec) return Promise.resolve(null);

  return new Promise((resolve) => {
    let settled = false;
    let outLen = 0;
    const chunks = [];
    let child = null;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch {}
      }
      resolve(val);
    };

    const onAbort = () => {
      terminateProbeChild(child);
      finish(null);
    };

    const timer = setTimeout(() => {
      terminateProbeChild(child);
      finish(null);
    }, safeTimeout);
    timer.unref?.();

    if (signal) {
      if (signal.aborted) {
        finish(null);
        return;
      }
      signal.addEventListener?.('abort', onAbort, { once: true });
    }

    try {
      child = spawnFn(spec.runCmd, spec.runArgs, {
        shell: false,
        detached: !IS_WIN,
        cwd: os.tmpdir(),
        windowsHide: true,
        windowsVerbatimArguments: spec.windowsVerbatimArguments,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      if (!child) {
        finish(null);
        return;
      }
      const onChunk = (buf) => {
        if (outLen >= MAX_PROBE_BUFFER_BYTES) return;
        const slice = buf.subarray(0, MAX_PROBE_BUFFER_BYTES - outLen);
        chunks.push(slice);
        outLen += slice.length;
      };
      child.stdout?.on?.('data', onChunk);
      child.stderr?.on?.('data', onChunk);
      child.on?.('error', () => finish(null));
      child.on?.('close', (code, exitSignal) => {
        if (exitSignal || code !== 0) {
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
 * and probes installed `--version` outputs concurrently via `spawn` (`shell: false`, deduplicated by
 * resolved executable path, bounded concurrency, and AbortSignal process-group cleanup).
 */
export async function scanInstalledUtilitiesAsync(opts = {}) {
  const probeVersions = opts.probeVersions !== false;
  const signal = opts.signal || null;
  const allowUntrustedProbes = Boolean(opts.allowUntrustedProbes);
  const trustedCmds = allowUntrustedProbes ? null : getTrustedBundledUtilityCmds();
  const list = scanInstalledUtilities({ ...opts, probeVersions: false });
  if (!probeVersions || signal?.aborted) return list;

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
  const rawPathEnv = opts.pathEnv !== undefined ? opts.pathEnv : getEnvCaseInsensitive(envObj, 'PATH') ?? '';
  const { dirSet: pathDirSet, safeProbeDirs, excludedRoots } = parseSafePathDirs(rawPathEnv, {
    cwd: opts.cwd || process.cwd(),
    homeDir,
    allowCwdPath: Boolean(opts.allowCwdPath),
  });
  const safeWellKnownDirs = buildWellKnownUserBinDirs(homeDir, rawAppData).filter(
    (d) => !pathDirSet.has(normalizeFsPath(d)) && isDirSafeForProbe(d, excludedRoots)
  );
  const safeProbeEnv = buildSafeProbeEnv(envObj, [...safeProbeDirs, ...safeWellKnownDirs]);
  const versionTimeoutMs =
    Number.isFinite(opts.versionTimeoutMs) && opts.versionTimeoutMs > 0
      ? opts.versionTimeoutMs
      : DEFAULT_VERSION_TIMEOUT_MS;
  const rawConc = Number(opts.concurrency);
  const concurrency =
    Number.isFinite(rawConc) && rawConc >= 1
      ? Math.min(Math.trunc(rawConc), MAX_PROBE_CONCURRENCY)
      : DEFAULT_PROBE_CONCURRENCY;
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const cacheOpts = opts.cacheDir ? { cacheDir: opts.cacheDir } : {};
  const useVersionCache =
    opts.useVersionCache !== undefined
      ? Boolean(opts.useVersionCache)
      : Boolean(opts.cacheDir) || typeof opts.spawn !== 'function';
  const versionCache = useVersionCache ? readVersionCache(cacheOpts) : null;

  // Group eligible utilities by canonical resolved executable path so duplicates only spawn once.
  const jobsByKey = new Map();
  for (const u of list) {
    if (!u.installed || !u.activePath) continue;
    if (!isDirSafeForProbe(u.activeDir, excludedRoots) || isExecutableInsideExcludedRoots(u.activePath, excludedRoots)) {
      continue;
    }
    if (!allowUntrustedProbes) {
      const base = path.basename(u.activePath, IS_WIN ? path.extname(u.activePath) : '');
      const key = IS_WIN ? base.toLowerCase() : base;
      if (!trustedCmds?.has(key)) continue;
    }
    const dedupKey = resolveProbeDedupKey(u.activePath) || u.activePath;
    let job = jobsByKey.get(dedupKey);
    if (!job) {
      job = { activePath: u.activePath, npmPkg: u.npmPkg || null, utilities: [], sig: null };
      jobsByKey.set(dedupKey, job);
    } else if (!job.npmPkg && u.npmPkg) {
      job.npmPkg = u.npmPkg;
    }
    job.utilities.push(u);
  }

  const jobs = [];
  for (const job of jobsByKey.values()) {
    // Prefer direct npm shim package.json read (zero spawn & always fresh on manifest version bumps).
    const fastPkgVer = readNpmShimPackageVersion(job.activePath, job.npmPkg);
    if (fastPkgVer) {
      for (const u of job.utilities) {
        u.version = fastPkgVer;
      }
      continue;
    }
    if (useVersionCache && versionCache) {
      const sig = resolveUtilityBinarySignature(job.activePath);
      job.sig = sig;
      const cachedVer = sig ? getCachedBinaryVersion(sig, versionCache) : null;
      if (cachedVer) {
        for (const u of job.utilities) {
          u.version = cachedVer;
        }
        continue;
      }
    }
    jobs.push(job);
  }
  if (jobs.length === 0) return list;

  const newBinaryCacheEntries = [];
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, jobs.length);
  const runWorker = async () => {
    while (nextIdx < jobs.length) {
      if (signal?.aborted) return;
      const job = jobs[nextIdx++];
      const ver = await probeUtilityVersionAsync(job.activePath, {
        timeoutMs: versionTimeoutMs,
        env: safeProbeEnv,
        npmPkg: job.npmPkg,
        signal,
        spawnFn,
      });
      if (signal?.aborted) return;
      for (const u of job.utilities) {
        u.version = ver;
      }
      if (ver && job.sig && useVersionCache && !opts.skipCacheWrite) {
        newBinaryCacheEntries.push({ ...job.sig, version: ver });
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (!signal?.aborted && newBinaryCacheEntries.length > 0 && !opts.skipCacheWrite) {
    recordBinaryVersionCache(newBinaryCacheEntries, cacheOpts);
  }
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

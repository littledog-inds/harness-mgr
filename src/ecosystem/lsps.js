import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { getPrivateProbeCwd } from '../probe-security.js';
import { getEnvCaseInsensitive } from '../win-system-exe.js';
import { captureSubprocess, captureSubprocessSync } from '../subprocess.js';
import { getActiveRegistry, loadBundledRegistry, validateVersionArgs } from '../registry.js';
import { readFileBoundedSingleFd } from '../diff.js';
import {
  buildSafeCmdBatchArgs,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
  resolveWindowsPowerShellExe,
} from '../updater.js';
import { hasCacheWipeOccurred, isPathInsideDir, readCacheWipeMarker, withCacheWipeLock } from '../fs-safe.js';
import { getSandboxProbeGuard } from '../sandbox-probes.js';
import {
  getBinaryVersionSignature,
  getCachedBinaryVersion,
  getVersionCachePath,
  readVersionCache,
  recordBinaryVersionCache,
} from '../versions.js';
import { getLocalCacheWipeGeneration, isOfflineMode } from '../net.js';
import {
  APPDATA,
  HOME,
  expandHomePath,
  findExecutableInDirs,
  getWinPathExts,
  isAbsolutePathAnyPlatform,
  isExecutableFile,
  isLspInsideOrEqualDir,
  isRemoteUncPath,
  isUnparsedCommandString,
  isWorkspaceRelativePath,
  parsePathEnvDirs,
  readJsonSafe,
  realpathSafe,
} from './shared.js';
import { annotateCatalogLspWiring, lspCommandBase, mergeOpenCodeLspBlocks, openCodeConfigPaths, readClaudeInstalledLspServers } from './lsp-wiring.js';

function resolveConfiguredLspExecutable(cmdBin, dirs, homeDir = HOME, winExts = null) {
  const expanded = expandHomePath(cmdBin, homeDir);
  if (isAbsolutePathAnyPlatform(expanded) || expanded.includes('/') || expanded.includes('\\')) {
    const extsList = IS_WIN ? winExts || getWinPathExts() : [''];
    const lower = expanded.toLowerCase();
    const hasWinExt = IS_WIN && extsList.some((ext) => lower.endsWith(ext));
    // Match findExecutableInDirs() priority so Windows launchers (.exe/.cmd) beat extensionless POSIX npm shims.
    const exts = IS_WIN && !hasWinExt ? [...extsList, ''] : [''];
    for (const ext of exts) {
      const cand = expanded + ext;
      if (isExecutableFile(cand)) {
        return { path: cand, dir: path.dirname(cand) };
      }
    }
    return null;
  }
  return findExecutableInDirs(expanded, dirs, winExts);
}

function canonicalFilePath(filePath) {
  try {
    const real = fs.realpathSync(filePath);
    return IS_WIN ? real.toLowerCase() : real;
  } catch {
    return normalizeFsPath(filePath);
  }
}

const DEFAULT_LSP_VERSION_TIMEOUT_MS = 1500;

const DEFAULT_LSP_PROBE_CONCURRENCY = 4;

const MAX_LSP_PROBE_BUFFER_BYTES = 256 * 1024;

const LSP_ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

const LSP_CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

const LSP_SEMVER_RE = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;

const LSP_TWO_PART_VER_RE = /(?:^|[\s:/-])v?(\d+\.\d+)(?=$|[\s,;)(\r\n])/;

let cachedTrustedBundledLspCmds = null;

let cachedBundledLspMeta = null;

function getBundledLspMetaMap() {
  if (cachedBundledLspMeta) return cachedBundledLspMeta;
  const map = new Map();
  try {
    const bundled = loadBundledRegistry();
    for (const spec of bundled?.lsps || []) {
      if (typeof spec?.checkCmd === 'string' && spec.checkCmd.trim()) {
        const clean = spec.checkCmd.trim();
        const key = IS_WIN ? clean.toLowerCase() : clean;
        const versionArgs = validateVersionArgs(spec.versionArgs);
        map.set(key, {
          npmPkg: typeof spec.npmPkg === 'string' && spec.npmPkg.trim() ? spec.npmPkg.trim() : null,
          versionArgs: versionArgs || null,
        });
      }
    }
  } catch { /* Fall back to empty map if bundled registry is unreadable. */ }
  cachedBundledLspMeta = map;
  return map;
}

function getTrustedBundledLspCmds() {
  if (cachedTrustedBundledLspCmds) return cachedTrustedBundledLspCmds;
  cachedTrustedBundledLspCmds = new Set(getBundledLspMetaMap().keys());
  return cachedTrustedBundledLspCmds;
}

function lookupBundledLspMeta(rec) {
  const metaMap = getBundledLspMetaMap();
  const cmdName =
    typeof rec?.command === 'string'
      ? path.basename(rec.command.trim(), IS_WIN ? path.extname(rec.command.trim()) : '')
      : '';
  const cmdKey = IS_WIN ? cmdName.toLowerCase() : cmdName;
  if (cmdKey && metaMap.has(cmdKey)) return metaMap.get(cmdKey);
  if (typeof rec?.path === 'string' && rec.path.trim()) {
    const binBase = path.basename(rec.path.trim(), IS_WIN ? path.extname(rec.path.trim()) : '');
    const binKey = IS_WIN ? binBase.toLowerCase() : binBase;
    if (binKey && metaMap.has(binKey)) return metaMap.get(binKey);
  }
  return null;
}

function resolveLspVersionArgs(rec) {
  const explicit = validateVersionArgs(rec?.versionArgs);
  if (explicit) return explicit;
  const bundled = lookupBundledLspMeta(rec);
  if (bundled?.versionArgs) return bundled.versionArgs;
  return ['--version'];
}

function resolveLspNpmPkg(rec) {
  if (typeof rec?.npmPkg === 'string' && rec.npmPkg.trim()) return rec.npmPkg.trim();
  const bundled = lookupBundledLspMeta(rec);
  return bundled?.npmPkg || null;
}

const NPM_TEXT_SHIM_SCRIPT_RE =
  /["'](?:\$basedir[\\/]|%(?:~dp0|dp0%)[\\/]?)(?:\.[\\/])?((?:\.\.[\\/])?(?:lib[\\/])?node_modules[\\/][^"'\r\n]+)["']/i;

function extractNodeModulesScriptFromTextShim(filePath) {
  if (!filePath || typeof filePath !== 'string' || isRemoteUncPath(filePath)) return null;
  const res = readFileBoundedSingleFd(filePath, 16 * 1024);
  if (!res.ok || res.truncated) return null;
  const m = res.text.match(NPM_TEXT_SHIM_SCRIPT_RE);
  if (!m) return null;
  const rawRel = m[1].trim();
  if (!rawRel || rawRel.includes('\0') || LSP_CTRL_CHAR_RE.test(rawRel) || /^[A-Za-z]:/.test(rawRel) || /^[\\/]{2}/.test(rawRel)) {
    return null;
  }
  const parts = rawRel.split(/[\\/]+/);
  const nmIdx = parts.findIndex((p) => p.toLowerCase() === 'node_modules');
  if (nmIdx === -1 || nmIdx >= parts.length - 1) return null;
  if (parts.slice(nmIdx + 1).some((p) => !p || p === '.' || p === '..')) return null;
  return path.resolve(path.dirname(filePath), rawRel.replace(/[\\/]+/g, path.sep));
}

function pushNodeModulesPackageCandidates(candidates, seen, scriptPath) {
  if (!scriptPath || typeof scriptPath !== 'string') return;
  let cur = path.dirname(scriptPath);
  for (let depth = 0; depth < 4; depth++) {
    const baseLower = path.basename(cur).toLowerCase();
    if (baseLower === 'node_modules') break;
    const pkgPath = path.join(cur, 'package.json');
    const norm = normalizeFsPath(pkgPath);
    if (!seen.has(norm)) {
      seen.add(norm);
      candidates.push(pkgPath);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

function readLspNpmPackageVersion(activePath, npmPkg = null) {
  if (!activePath || typeof activePath !== 'string' || isRemoteUncPath(activePath)) return null;
  try {
    const candidates = [];
    const seen = new Set();
    const ext = path.extname(activePath).toLowerCase();
    const real = realpathSafe(activePath);

    if (IS_WIN && (ext === '.cmd' || ext === '.bat')) {
      const shimScript =
        resolveWindowsNpmNodeShim(activePath) || extractNodeModulesScriptFromTextShim(real || activePath);
      if (shimScript) {
        pushNodeModulesPackageCandidates(candidates, seen, shimScript);
      }
    } else if (IS_WIN && ext === '.ps1') {
      const psScript = extractNodeModulesScriptFromTextShim(real || activePath);
      if (psScript) {
        pushNodeModulesPackageCandidates(candidates, seen, psScript);
      }
    } else {
      if (real && /[\\/]node_modules[\\/]/i.test(real)) {
        pushNodeModulesPackageCandidates(candidates, seen, real);
      } else if (!ext || ext === '.sh') {
        const shScript = extractNodeModulesScriptFromTextShim(real || activePath);
        if (shScript) {
          pushNodeModulesPackageCandidates(candidates, seen, shScript);
        }
      }
    }

    for (const pkgPath of candidates) {
      const readRes = readFileBoundedSingleFd(pkgPath, 64 * 1024);
      if (!readRes.ok || readRes.truncated) continue;
      try {
        const parsed = JSON.parse(readRes.text);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        if (npmPkg && parsed.name !== npmPkg) continue;
        if (typeof parsed.version === 'string') {
          const ver = extractLspSemver(parsed.version);
          if (ver) return ver;
        }
      } catch { /* Ignore malformed or unreadable package.json candidate. */ }
    }
  } catch { /* Best-effort package.json version lookup. */ }
  return null;
}

function extractLspSemver(text) {
  if (typeof text !== 'string' || !text) return null;
  const clean = text.replace(LSP_ANSI_CSI_RE_G, '');
  const m = clean.match(LSP_SEMVER_RE);
  if (m) return m[1];
  const twoPart = clean.match(LSP_TWO_PART_VER_RE);
  return twoPart ? `${twoPart[1]}.0` : null;
}

const DYNAMIC_LSP_SHIM_DIR_RE =
  /(?:^|\/)(?:\.(?:asdf|mise|rtx|pyenv|rbenv|nodenv|anyenv|volta|proto|shim)|asdf|mise|scoop|chocolatey|pyenv-win)\/(?:shims?|bin)\//i;

function isSafeBareLspCmdName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (LSP_CTRL_CHAR_RE.test(trimmed)) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return true;
}

function isDynamicLspShim(activePath) {
  if (!activePath || typeof activePath !== 'string') return false;
  return DYNAMIC_LSP_SHIM_DIR_RE.test(activePath.replace(/\\/g, '/'));
}

function resolveLspBinarySignature(activePath) {
  if (!activePath || typeof activePath !== 'string' || isRemoteUncPath(activePath)) return null;
  if (isDynamicLspShim(activePath)) return null;
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(activePath)) {
    const shimTarget = resolveWindowsNpmNodeShim(activePath);
    if (shimTarget) {
      if (isDynamicLspShim(shimTarget)) return null;
      const targetSig = getBinaryVersionSignature(shimTarget);
      if (!targetSig) return null;
      return { path: activePath, size: targetSig.size, mtimeMs: targetSig.mtimeMs };
    }
  }
  return getBinaryVersionSignature(activePath);
}

function resolveLspProbeInvocation(activePath, { env = process.env, versionArgs = ['--version'] } = {}) {
  if (!activePath || typeof activePath !== 'string' || LSP_CTRL_CHAR_RE.test(activePath)) return null;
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

/**
 * @feature subprocess
 * @boundary Runs a detected language server binary with a version flag and a timeout.
 */
function probeLspBinarySync(
  activePath,
  {
    timeoutMs = DEFAULT_LSP_VERSION_TIMEOUT_MS,
    env = process.env,
    versionArgs = ['--version'],
    spawnSyncFn = spawnSync,
  } = {}
) {
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.trunc(timeoutMs), 10_000) : DEFAULT_LSP_VERSION_TIMEOUT_MS;
  const safeVersionArgs = validateVersionArgs(versionArgs) || ['--version'];
  const spec = resolveLspProbeInvocation(activePath, { env, versionArgs: safeVersionArgs });
  if (!spec) return { version: null, failure: null };
  const probeCwd = getPrivateProbeCwd();
  if (!probeCwd) return { version: null, failure: null };
  const res = captureSubprocessSync(spec.runCmd, spec.runArgs, {
    timeoutMs: safeTimeout, cwd: probeCwd, windowsVerbatimArguments: spec.windowsVerbatimArguments,
    maxBuffer: MAX_LSP_PROBE_BUFFER_BYTES, env, spawnSync: spawnSyncFn,
  });
  return classifyLspProbe(res);
}

const LSP_HEALTH_MAX_CHARS = 160;

/**
 * Turn a version-probe result into `{ version, failure }` (#631). `failure` is set only when the
 * binary ran (or could not start) and exited non-zero without printing a version, which catches a
 * `rustup` proxy whose component is not installed. A timeout is not a failure: some servers are slow.
 */
function classifyLspProbe(res) {
  const combined = `${res?.stdout || ''}\n${res?.stderr || ''}`.trim();
  const version = extractLspSemver(combined);
  if (res?.ok) return { version, failure: null };
  if (!res || res.timedOut || res.aborted || version) return { version, failure: null };
  const firstLine = combined
    .replace(LSP_ANSI_CSI_RE_G, '')
    .split(/\r?\n/)
    .map((l) => l.replace(/[\x00-\x1f\x7f]/g, '').trim())
    .find(Boolean);
  const exit = typeof res.code === 'number' && res.code > 0 ? `exit code ${res.code}` : res.signal ? `signal ${res.signal}` : 'could not start';
  const text = firstLine ? `${exit}: ${firstLine}` : exit;
  return { version: null, failure: text.length > LSP_HEALTH_MAX_CHARS ? `${text.slice(0, LSP_HEALTH_MAX_CHARS - 1)}…` : text };
}

/** Mark a record whose binary failed its version probe as broken. Paths under home read as `~`. */
function applyLspProbeHealth(rec, probe, homeDir) {
  if (!probe?.failure) return;
  rec.broken = true;
  rec.status = 'broken';
  rec.healthError = homeDir ? probe.failure.split(homeDir).join('~') : probe.failure;
}

/**
 * @feature subprocess
 * @boundary Asynchronously runs a detected language server binary with a version flag and a timeout.
 */
async function probeLspBinaryAsync(
  activePath,
  {
    timeoutMs = DEFAULT_LSP_VERSION_TIMEOUT_MS,
    env = process.env,
    versionArgs = ['--version'],
    signal = null,
    spawnFn = spawn,
    probeDeadlineMs = 0,
    nowFn = Date.now,
  } = {}
) {
  if (signal?.aborted) return { version: null, failure: null };
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.trunc(timeoutMs), 10_000) : DEFAULT_LSP_VERSION_TIMEOUT_MS;
  const safeVersionArgs = validateVersionArgs(versionArgs) || ['--version'];
  const spec = resolveLspProbeInvocation(activePath, { env, versionArgs: safeVersionArgs });
  if (!spec) return { version: null, failure: null };

  let effectiveTimeout = safeTimeout;
  if (Number.isFinite(probeDeadlineMs) && probeDeadlineMs > 0) {
    const remainingBudgetMs = probeDeadlineMs - nowFn();
    if (remainingBudgetMs <= 0) return { version: null, failure: null };
    effectiveTimeout = Math.max(1, Math.min(safeTimeout, remainingBudgetMs));
  }

  const probeCwd = getPrivateProbeCwd();
  if (!probeCwd) return { version: null, failure: null };
  const res = await captureSubprocess(spec.runCmd, spec.runArgs, {
    timeoutMs: effectiveTimeout, cwd: probeCwd, windowsVerbatimArguments: spec.windowsVerbatimArguments,
    maxCombinedBytes: MAX_LSP_PROBE_BUFFER_BYTES, unrefTimer: true, env, signal, spawn: spawnFn,
  });
  if (signal?.aborted) return { version: null, failure: null };
  return classifyLspProbe(res);
}

function findLspCheckoutRoot(startDir) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 32; i++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch { /* Ignore unreadable directory while walking for .git. */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function computeLspExcludedCheckoutRoots({ cwd = process.cwd(), homeDir = HOME, allowCwdPath = false } = {}) {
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
    } catch { /* Realpath optional when computing excluded checkout roots. */ }
  }
  const gitRoot = findLspCheckoutRoot(absCwd);
  if (gitRoot && path.dirname(gitRoot) !== gitRoot && (!normHome || normalizeFsPath(gitRoot) !== normHome)) {
    excludedRoots.push(gitRoot);
    try {
      const realRoot = fs.realpathSync(gitRoot);
      if (normalizeFsPath(realRoot) !== normalizeFsPath(gitRoot)) excludedRoots.push(realRoot);
    } catch { /* Realpath optional when computing excluded checkout roots. */ }
  }
  return excludedRoots;
}

function isLspExecutableInsideExcludedRoots(activePath, excludedRoots) {
  if (!activePath || !Array.isArray(excludedRoots) || excludedRoots.length === 0) return false;
  const targets = [path.resolve(activePath)];
  try {
    const real = fs.realpathSync(activePath);
    if (real) targets.push(real);
  } catch { /* Realpath optional; keep resolved path. */ }
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(activePath)) {
    const shimTarget = resolveWindowsNpmNodeShim(activePath);
    if (shimTarget) {
      targets.push(path.resolve(shimTarget));
      try {
        const realShim = fs.realpathSync(shimTarget);
        if (realShim) targets.push(realShim);
      } catch { /* Realpath optional; keep resolved shim target. */ }
    }
  }
  return targets.some((t) => excludedRoots.some((root) => isLspInsideOrEqualDir(t, root)));
}

function isLspDirSafeForProbe(dir, excludedRoots) {
  if (typeof dir !== 'string') return false;
  const cleaned = dir.trim();
  if (!cleaned || isRemoteUncPath(cleaned) || !path.isAbsolute(cleaned)) return false;
  const absDir = path.resolve(cleaned);
  let realDir = absDir;
  try {
    realDir = fs.realpathSync(absDir);
  } catch { /* Realpath optional; keep resolved directory path. */ }
  return !excludedRoots.some((root) => isLspInsideOrEqualDir(absDir, root) || isLspInsideOrEqualDir(realDir, root));
}

function buildSafeLspProbeEnv(baseEnv, excludedRoots = []) {
  const sep = IS_WIN ? ';' : ':';
  const rawEnv = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  const env = {};
  let rawPath = '';
  for (const [k, v] of Object.entries(rawEnv)) {
    if ((IS_WIN && k.toLowerCase() === 'path') || (!IS_WIN && k === 'PATH')) {
      rawPath = String(v || '');
      continue;
    }
    env[k] = v;
  }
  const safePathDirs = [];
  for (const part of rawPath.split(sep)) {
    const cleaned = part.trim().replace(/^"|"$/g, '').trim();
    if (!cleaned || !isLspDirSafeForProbe(cleaned, excludedRoots)) continue;
    safePathDirs.push(path.resolve(cleaned));
  }
  if (IS_WIN) { env.Path = safePathDirs.join(sep); env.NoDefaultCurrentDirectoryInExePath = '1'; }
  else env.PATH = safePathDirs.join(sep);
  env.RUSTUP_AUTO_INSTALL = '0'; env.GOTOOLCHAIN = 'local';
  return env;
}

function isLspRecordTrustedForProbe(rec, trustedCmds, allowUntrustedProbes, excludedRoots = [], trustedDirsSet = null) {
  if (
    !rec ||
    rec.broken ||
    rec.workspaceRelative ||
    typeof rec.path !== 'string' ||
    !path.isAbsolute(rec.path) ||
    isRemoteUncPath(rec.path)
  ) {
    return false;
  }
  const absBinPath = path.resolve(rec.path);
  const binDir = path.dirname(absBinPath);
  if (!isLspDirSafeForProbe(binDir, excludedRoots) || isLspExecutableInsideExcludedRoots(absBinPath, excludedRoots)) {
    return false;
  }
  if (allowUntrustedProbes) return true;
  // Require the resolved binary directory to be inside an approved PATH/well-known directory regardless of rec.source.
  if (trustedDirsSet && !trustedDirsSet.has(normalizeFsPath(binDir))) {
    return false;
  }
  const cmdName = typeof rec.command === 'string' ? path.basename(rec.command.trim(), IS_WIN ? path.extname(rec.command.trim()) : '') : '';
  const binBase = path.basename(absBinPath, IS_WIN ? path.extname(absBinPath) : '');
  const cmdKey = IS_WIN ? cmdName.toLowerCase() : cmdName;
  const binKey = IS_WIN ? binBase.toLowerCase() : binBase;
  return Boolean((cmdKey && trustedCmds?.has(cmdKey)) || (binKey && trustedCmds?.has(binKey)));
}

/**
 * Bin directories named by package-manager env overrides, resolved the same way as the utility installer
 * destinations in `utilities.js`: `GOBIN` (else the first `GOPATH` entry + `/bin`), `CARGO_INSTALL_ROOT` or
 * `CARGO_HOME` + `/bin`, and `UV_TOOL_BIN_DIR` (else `XDG_BIN_HOME`). Relative values are ignored so a
 * checkout-relative override can never become a probe directory.
 */
function getLspEnvOverrideBinDirs(env) {
  if (!env || typeof env !== 'object') return [];
  const read = (key) => {
    const raw = getEnvCaseInsensitive(env, key);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
  };
  const firstGoPath = read('GOPATH')
    .split(path.delimiter)
    .map((p) => p.trim())
    .find(Boolean);
  const cargoRoot = read('CARGO_INSTALL_ROOT') || read('CARGO_HOME');
  const candidates = [
    read('GOBIN') || (firstGoPath ? path.join(firstGoPath, 'bin') : ''),
    cargoRoot ? path.join(cargoRoot, 'bin') : '',
    read('UV_TOOL_BIN_DIR') || read('XDG_BIN_HOME'),
  ];
  return candidates.filter((d) => d && path.isAbsolute(d));
}

/**
 * Return well-known user/system bin directories searched for LSP binaries alongside PATH, led by any
 * `GOBIN`/`GOPATH`, `CARGO_INSTALL_ROOT`/`CARGO_HOME`, and `UV_TOOL_BIN_DIR`/`XDG_BIN_HOME` overrides in `env`.
 */
export function getLspExtraBinDirs(homeDir = HOME, env = process.env) {
  const seen = new Set();
  return [...getLspEnvOverrideBinDirs(env), ...getLspDefaultBinDirs(homeDir)].filter((d) => {
    const key = normalizeFsPath(path.resolve(d));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function getLspDefaultBinDirs(homeDir) {
  return IS_WIN
    ? [
        path.join(homeDir, '.local', 'bin'),
        path.join(homeDir, '.cargo', 'bin'),
        path.join(homeDir, 'go', 'bin'),
        path.join(APPDATA, 'npm'),
        path.join(homeDir, '.bun', 'bin'),
        path.join(homeDir, 'scoop', 'shims'),
      ]
    : [
        path.join(homeDir, '.local', 'bin'),
        path.join(homeDir, '.cargo', 'bin'),
        path.join(homeDir, 'go', 'bin'),
        path.join(homeDir, '.bun', 'bin'),
        path.join(homeDir, '.npm-global', 'bin'),
        '/usr/local/bin',
        '/usr/bin',
      ];
}

/**
 * Filter candidate bin directories against excluded checkout roots and return a normalized set
 * of directories trusted for LSP `--version` probing.
 */
export function buildTrustedLspBinDirsSet(dirs, excludedRoots = []) {
  return new Set(
    dirs
      .filter((d) => isLspDirSafeForProbe(d, excludedRoots))
      .map((d) => normalizeFsPath(path.resolve(d)))
  );
}

function resolveLspProbeDeadlineMs(opts = {}) {
  const pub = Number.isFinite(opts.probeDeadlineMs) && opts.probeDeadlineMs > 0 ? opts.probeDeadlineMs : 0;
  const priv = Number.isFinite(opts._probeDeadlineMs) && opts._probeDeadlineMs > 0 ? opts._probeDeadlineMs : 0;
  if (pub > 0 && priv > 0) return Math.min(pub, priv);
  return pub || priv || 0;
}

/**
 * Detect installed & harness-configured Language Servers (LSPs) across PATH, tool bins, and agent configs.
 * Hydrates cached binary versions from `version-cache.json` by `(path, size, mtimeMs)`, and when
 * `opts.probeVersions === true`, probes cache-missed trusted binaries with `shell: false` and persists results.
 */
export function scanLsps(opts = {}) {
  // Language servers are searched in system directories too, so a sandbox session (#443) searches
  // only directories inside its root and executes nothing (#589). Confined real probes (#627) also
  // drop any path whose real location (through links) leaves the root.
  const sandboxRoot = String((opts.env || process.env).HM_SANDBOX_ROOT || '').trim();
  const sandboxGuard = sandboxRoot ? getSandboxProbeGuard(opts.env || process.env) : null;
  const inScope = (p) => !sandboxRoot || (sandboxGuard ? sandboxGuard.contains(p) : isPathInsideDir(p, sandboxRoot));
  const home = opts.homeDir || HOME;
  const registry = opts.registry || getActiveRegistry({ readOnly: Boolean(opts.skipCacheWrite) });
  const pathDirs = parsePathEnvDirs(opts.pathEnv).filter(inScope);
  const pathDirSet = new Set(pathDirs.map((d) => normalizeFsPath(d)));
  const winExts = IS_WIN ? getWinPathExts(opts.pathExt) : null;
  const probeVersions = Boolean(opts.probeVersions) && !sandboxRoot;
  const allowUntrustedProbes = Boolean(opts.allowUntrustedProbes);
  const spawnSyncFn = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
  const versionTimeoutMs =
    Number.isFinite(opts.versionTimeoutMs) && opts.versionTimeoutMs > 0
      ? opts.versionTimeoutMs
      : DEFAULT_LSP_VERSION_TIMEOUT_MS;
  const probeDeadlineMs = resolveLspProbeDeadlineMs(opts);
  const cacheOpts = opts.cacheDir ? { cacheDir: opts.cacheDir } : {};
  const startWipeGen = getLocalCacheWipeGeneration();
  const versionCacheDir = path.dirname(getVersionCachePath(cacheOpts));
  const startWipeMarker = readCacheWipeMarker(versionCacheDir);
  const useVersionCache =
    opts.useVersionCache !== undefined
      ? Boolean(opts.useVersionCache)
      : Boolean(opts.cacheDir) || typeof opts.spawnSync !== 'function';
  const versionCache = useVersionCache ? readVersionCache(cacheOpts) : null;

  const extraDirs = getLspExtraBinDirs(home, opts.env || process.env).filter(inScope);

  const allDirs = [...pathDirs, ...extraDirs];
  const foundByKey = new Map();
  const foundByRegistryPath = new Map();
  const claimedRegistryRecords = new Set();

  for (const spec of registry.lsps || []) {
    if (!isSafeBareLspCmdName(spec?.checkCmd)) continue;
    const checkCmd = spec.checkCmd.trim();
    const hit = findExecutableInDirs(checkCmd, allDirs, winExts);
    if (!hit || (sandboxGuard && !sandboxGuard.contains(hit.path))) continue;
    const inPath = pathDirSet.has(normalizeFsPath(hit.dir));
    const specNpmPkg = typeof spec.npmPkg === 'string' && spec.npmPkg.trim() ? spec.npmPkg.trim() : null;
    const specVersionArgs = validateVersionArgs(spec.versionArgs);
    const rec = {
      id: spec.id,
      name: spec.name,
      command: checkCmd,
      language: spec.language || spec.category || 'LSP',
      source: inPath ? 'on PATH' : `off PATH (${path.basename(hit.dir)})`,
      inPath,
      path: hit.path,
      configPath: null,
      configKey: null,
      broken: false,
      workspaceRelative: false,
      status: 'ok',
      configuredIn: [],
      ...(specNpmPkg ? { npmPkg: specNpmPkg } : {}),
      ...(specVersionArgs ? { versionArgs: specVersionArgs } : {}),
    };
    const regCmdBase = path.basename(checkCmd).replace(/\.exe$/i, '').toLowerCase();
    foundByKey.set(checkCmd.toLowerCase(), rec);
    foundByRegistryPath.set(`${canonicalFilePath(hit.path)}\0${regCmdBase}`, rec);
  }

  // Also inspect explicit LSP blocks in OpenCode configs (`"lsp": {...}`): the global opencode.json and
  // opencode.jsonc, the OPENCODE_CONFIG file, and project configs, merged in OpenCode's order (#631).
  const env = opts.env || process.env;
  const opencodeCfgPaths = (
    opts.opencodeConfigPath
      ? [opts.opencodeConfigPath]
      : openCodeConfigPaths({ homeDir: home, cwd: opts.cwd !== undefined ? opts.cwd : process.cwd(), env, accept: inScope, isWsl: opts.isWsl, platform: opts.platform })
  ).filter(inScope);
  const ocMerged = mergeOpenCodeLspBlocks(opencodeCfgPaths, readJsonSafe);
  for (const [lang, { cfg, configPath: opencodeCfgPath }] of ocMerged.blocks) {
      if (!cfg || typeof cfg !== 'object' || cfg.disabled === true) continue;
      const isArrayCmd = Array.isArray(cfg.command);
      const rawBin = isArrayCmd ? cfg.command[0] : cfg.command;
      if (typeof rawBin !== 'string' || rawBin.trim().length === 0) continue;
      const cmdBin = rawBin.trim();
      const cfgArgs = isArrayCmd ? cfg.command.slice(1).filter((a) => typeof a === 'string') : [];
      const hasCustomSettings = Boolean(
        (cfg.environment && typeof cfg.environment === 'object' && Object.keys(cfg.environment).length > 0) ||
          (cfg.env && typeof cfg.env === 'object' && Object.keys(cfg.env).length > 0) ||
          (cfg.initialization && typeof cfg.initialization === 'object' && Object.keys(cfg.initialization).length > 0)
      );

      // Workspace-relative commands (e.g. `./node_modules/.bin/...`, `../...`, `.venv/bin/...`)
      // must NOT probe process.cwd() or be falsely marked broken; still redact if inline flags are present.
      const unparsedCandidate = isUnparsedCommandString(cmdBin, isArrayCmd);
      if (!unparsedCandidate && isWorkspaceRelativePath(cmdBin)) {
        const safeBaseCmd = path.basename(cmdBin).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
        foundByKey.set(`cfg:opencode:${lang}`, {
          id: `lsp-cfg-opencode-${lang}`,
          name: safeBaseCmd ? `${lang} LSP (${safeBaseCmd})` : `${lang} LSP`,
          command: cmdBin,
          language: lang,
          source: 'OpenCode (workspace-relative)',
          inPath: false,
          path: null,
          configPath: opencodeCfgPath,
          configKey: lang,
          configFormat: 'opencode',
          workspaceRelative: true,
          unparsedCommand: false,
          broken: false,
          status: 'workspace-relative',
          configuredIn: ['OpenCode'],
        });
        continue;
      }

      // Resolve the configured executable first BEFORE merging by resolved path
      // so a broken explicit path (e.g. /bad/gopls) is never masked by another binary on PATH.
      // A sandbox never looks up a configured path outside its root, not even with a stat.
      const expandedBin = expandHomePath(cmdBin, home);
      const outOfScope = /[\\/]/.test(expandedBin) && !inScope(path.resolve(expandedBin));
      const resolved = outOfScope ? null : resolveConfiguredLspExecutable(cmdBin, allDirs, home, winExts);
      const hit = resolved && inScope(resolved.path) ? resolved : null;
      // Redact unresolved string-form commands with spaces or array element 0 containing inline flags
      // (both `--flag=value` and space-separated `--flag value`), while preserving valid paths with spaces.
      const unparsedStringCmd = !hit && unparsedCandidate;
      const safeBaseCmd = unparsedStringCmd
        ? null
        : path.basename(cmdBin).replace(/\.exe$/i, '').toLowerCase();

      if (hit) {
        const resolvedBase = canonicalFilePath(hit.path);
        const regLookupKey = `${resolvedBase}\0${safeBaseCmd}`;
        const isStandaloneLspArgs = cfgArgs.every((a) => /^(?:--?(?:stdio|lsp|language-server|server)|server|lsp)$/i.test(a));
        // Only merge into a PATH-discovered registry record when it has standalone LSP args,
        // no custom env/initialization overrides, and has not already been claimed by another OpenCode block.
        const regMatch = !hasCustomSettings && isStandaloneLspArgs ? foundByRegistryPath.get(regLookupKey) : null;
        if (regMatch && !claimedRegistryRecords.has(regMatch)) {
          claimedRegistryRecords.add(regMatch);
          if (!regMatch.configuredIn.includes('OpenCode')) {
            regMatch.configuredIn.push('OpenCode');
          }
          if (!regMatch.configPath) {
            regMatch.configPath = opencodeCfgPath;
          }
          regMatch.configKey = lang;
          regMatch.configFormat = 'opencode';
          continue;
        }
        // Keep each OpenCode server block distinct by its own config key (preserving separate env/init/args configs).
        const rec = {
          id: `lsp-cfg-opencode-${lang}`,
          name: `${lang} LSP (${safeBaseCmd})`,
          command: cmdBin,
          language: lang,
          source: 'OpenCode config',
          inPath: pathDirSet.has(normalizeFsPath(hit.dir)),
          path: hit.path,
          configPath: opencodeCfgPath,
          configKey: lang,
          configFormat: 'opencode',
          workspaceRelative: false,
          broken: false,
          status: 'ok',
          configuredIn: ['OpenCode'],
        };
        foundByKey.set(`cfg:opencode:${lang}`, rec);
      } else {
        // For unresolved commands containing inline flags/args, omit the raw string
        // from command & name so inline tokens/credentials can never appear in CLI or TUI output.
        foundByKey.set(`cfg:opencode:${lang}`, {
          id: `lsp-cfg-opencode-${lang}`,
          name: safeBaseCmd ? `${lang} LSP (${safeBaseCmd})` : `${lang} LSP`,
          command: unparsedStringCmd ? '(unparsed command)' : cmdBin,
          language: lang,
          source: 'OpenCode (missing bin)',
          inPath: false,
          path: opencodeCfgPath,
          configPath: opencodeCfgPath,
          configKey: lang,
          configFormat: 'opencode',
          workspaceRelative: false,
          unparsedCommand: unparsedStringCmd,
          broken: true,
          status: 'broken',
          configuredIn: ['OpenCode'],
        });
      }
  }

  // Servers in Claude Code LSP plugins (#631, #911): hm-lsp plus official/third-party plugins.
  const claudePlugin = readClaudeInstalledLspServers(home, readJsonSafe, { accept: inScope, cwd: opts.cwd || process.cwd() });
  for (const [name, server] of claudePlugin?.servers || []) {
    const base = lspCommandBase(server.command);
    const expanded = expandHomePath(server.command, home);
    const outOfScope = /[\\/]/.test(expanded) && !inScope(path.resolve(expanded));
    const resolved = outOfScope || LSP_CTRL_CHAR_RE.test(server.command) ? null : resolveConfiguredLspExecutable(server.command, allDirs, home, winExts);
    const hit = resolved && inScope(resolved.path) ? resolved : null;
    const regMatch = hit ? foundByRegistryPath.get(`${canonicalFilePath(hit.path)}\0${base}`) : null;
    if (regMatch) {
      if (!regMatch.configuredIn.includes('Claude Code')) regMatch.configuredIn.push('Claude Code');
      continue;
    }
    foundByKey.set(`cfg:claude:${name}`, {
      id: `lsp-cfg-claude-${name}`,
      name: `${name} LSP (${base})`,
      command: server.command,
      language: name,
      source: hit ? 'Claude Code (hm-lsp plugin)' : 'Claude Code (missing bin)',
      inPath: hit ? pathDirSet.has(normalizeFsPath(hit.dir)) : false,
      path: hit ? hit.path : claudePlugin.configPath,
      configPath: claudePlugin.configPath,
      configKey: name,
      configFormat: 'claude-plugin',
      workspaceRelative: false,
      broken: !hit,
      status: hit ? 'ok' : 'broken',
      configuredIn: ['Claude Code'],
    });
  }
  annotateCatalogLspWiring(foundByKey, ocMerged, claudePlugin);

  const results = [...foundByKey.values()].sort((a, b) => a.name.localeCompare(b.name));
  const probeMemo = new Map();
  const newBinaryCacheEntries = [];
  // Lazily build probe security context ONLY when `probeVersions` is true and a record misses cache.
  let probeCtx = null;
  const getProbeCtx = () => {
    if (probeCtx) return probeCtx;
    const trustedCmds = allowUntrustedProbes ? null : getTrustedBundledLspCmds();
    const excludedRoots = computeLspExcludedCheckoutRoots({
      cwd: opts.cwd || process.cwd(),
      homeDir: home,
      allowCwdPath: Boolean(opts.allowCwdPath),
    });
    const trustedDirsSet = buildTrustedLspBinDirsSet(allDirs, excludedRoots);
    const safeProbeEnv = buildSafeLspProbeEnv(opts.env, excludedRoots);
    probeCtx = { trustedCmds, excludedRoots, trustedDirsSet, safeProbeEnv };
    return probeCtx;
  };

  for (const rec of results) {
    if (rec.broken || rec.workspaceRelative || !rec.path || isRemoteUncPath(rec.path)) {
      if (rec.version === undefined) rec.version = null;
      continue;
    }
    // Zero-spawn npm package.json version resolution for npm-based LSP shims & symlinks.
    const fastPkgVer = readLspNpmPackageVersion(rec.path, resolveLspNpmPkg(rec));
    if (fastPkgVer) {
      rec.version = fastPkgVer;
      continue;
    }
    const sig = useVersionCache ? resolveLspBinarySignature(rec.path) : null;
    const cachedVer = sig && versionCache ? getCachedBinaryVersion(sig, versionCache) : null;
    if (cachedVer) {
      rec.version = cachedVer;
      continue;
    }
    if (
      probeVersions &&
      !isOfflineMode({ env: opts.env || process.env, offline: opts.offline, configOffline: opts.configOffline })
    ) {
      if (probeDeadlineMs > 0 && Date.now() >= probeDeadlineMs) {
        if (rec.version === undefined) rec.version = null;
        continue;
      }
      const { trustedCmds, excludedRoots, trustedDirsSet, safeProbeEnv } = getProbeCtx();
      if (isLspRecordTrustedForProbe(rec, trustedCmds, allowUntrustedProbes, excludedRoots, trustedDirsSet)) {
        const versionArgs = resolveLspVersionArgs(rec);
        const dedupKey = `${canonicalFilePath(rec.path)}\0${IS_WIN ? path.basename(rec.path).toLowerCase() : path.basename(rec.path)}\0${versionArgs.join('\0')}`;
        let probe;
        if (probeMemo.has(dedupKey)) {
          probe = probeMemo.get(dedupKey);
        } else {
          const remainingBudgetMs = probeDeadlineMs > 0 ? probeDeadlineMs - Date.now() : versionTimeoutMs;
          if (probeDeadlineMs > 0 && remainingBudgetMs <= 0) {
            if (rec.version === undefined) rec.version = null;
            continue;
          }
          probe = probeLspBinarySync(rec.path, {
            timeoutMs: probeDeadlineMs > 0 ? Math.max(1, Math.min(versionTimeoutMs, remainingBudgetMs)) : versionTimeoutMs,
            env: safeProbeEnv,
            versionArgs,
            spawnSyncFn,
          });
          probeMemo.set(dedupKey, probe);
        }
        const ver = probe.version;
        rec.version = ver || null;
        applyLspProbeHealth(rec, probe, home);
        if (ver && sig && useVersionCache && !opts.skipCacheWrite) {
          newBinaryCacheEntries.push({ ...sig, version: ver });
        }
      } else if (rec.version === undefined) {
        rec.version = null;
      }
    } else if (rec.version === undefined) {
      rec.version = null;
    }
  }

  if (newBinaryCacheEntries.length > 0 && !opts.skipCacheWrite) {
    withCacheWipeLock(versionCacheDir, () => {
      if (
        getLocalCacheWipeGeneration() !== startWipeGen ||
        hasCacheWipeOccurred(versionCacheDir, startWipeMarker)
      ) {
        return;
      }
      recordBinaryVersionCache(newBinaryCacheEntries, cacheOpts);
    });
  }

  return results;
}

/**
 * Asynchronously probe versions for discovered LSP records with bounded concurrency, AbortSignal
 * support, and `(path, size, mtimeMs)` binary-version signature caching in `version-cache.json`.
 */
export async function probeLspVersionsAsync(lsps, opts = {}) {
  if (!Array.isArray(lsps) || lsps.length === 0) return Array.isArray(lsps) ? lsps : [];
  // A sandbox session (#589) lists the binaries inside its root but never runs them.
  if (String((opts.env || process.env).HM_SANDBOX_ROOT || '').trim()) return lsps;
  const startWipeGen = getLocalCacheWipeGeneration();
  const signal = opts.signal || null;
  if (signal?.aborted) return lsps;

  const allowUntrustedProbes = Boolean(opts.allowUntrustedProbes);
  const trustedCmds = allowUntrustedProbes ? null : getTrustedBundledLspCmds();
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const homeDir = opts.homeDir || HOME;
  const excludedRoots = computeLspExcludedCheckoutRoots({
    cwd: opts.cwd || process.cwd(),
    homeDir,
    allowCwdPath: Boolean(opts.allowCwdPath),
  });
  const env = buildSafeLspProbeEnv(opts.env, excludedRoots);
  const pathDirsForTrust = parsePathEnvDirs(opts.pathEnv);
  const trustedDirsSet = buildTrustedLspBinDirsSet(
    [...pathDirsForTrust, ...getLspExtraBinDirs(homeDir, opts.env || process.env)],
    excludedRoots
  );
  const versionTimeoutMs =
    Number.isFinite(opts.versionTimeoutMs) && opts.versionTimeoutMs > 0
      ? opts.versionTimeoutMs
      : DEFAULT_LSP_VERSION_TIMEOUT_MS;
  const probeDeadlineMs = resolveLspProbeDeadlineMs(opts);
  const nowFn = typeof opts._now === 'function' ? opts._now : Date.now;
  const rawConc = Number(opts.concurrency);
  const concurrency = Number.isFinite(rawConc) && rawConc >= 1 ? Math.min(Math.trunc(rawConc), 8) : DEFAULT_LSP_PROBE_CONCURRENCY;
  const cacheOpts = opts.cacheDir ? { cacheDir: opts.cacheDir } : {};
  const useVersionCache =
    opts.useVersionCache !== undefined
      ? Boolean(opts.useVersionCache)
      : Boolean(opts.cacheDir) || typeof opts.spawn !== 'function';
  const versionCache = useVersionCache ? readVersionCache(cacheOpts) : null;

  const jobsByKey = new Map();
  for (const rec of lsps) {
    if (
      rec &&
      !rec.broken &&
      !rec.workspaceRelative &&
      typeof rec.path === 'string' &&
      path.isAbsolute(rec.path) &&
      !isRemoteUncPath(rec.path)
    ) {
      const fastPkgVer = readLspNpmPackageVersion(rec.path, resolveLspNpmPkg(rec));
      if (fastPkgVer) {
        rec.version = fastPkgVer;
        continue;
      }
    }
    if (!isLspRecordTrustedForProbe(rec, trustedCmds, allowUntrustedProbes, excludedRoots, trustedDirsSet)) continue;
    const versionArgs = resolveLspVersionArgs(rec);
    const dedupKey = `${canonicalFilePath(rec.path)}\0${IS_WIN ? path.basename(rec.path).toLowerCase() : path.basename(rec.path)}\0${versionArgs.join('\0')}`;
    let job = jobsByKey.get(dedupKey);
    if (!job) {
      job = { activePath: rec.path, versionArgs, sig: null, records: [] };
      jobsByKey.set(dedupKey, job);
    }
    job.records.push(rec);
  }

  const jobs = [];
  for (const job of jobsByKey.values()) {
    if (useVersionCache && versionCache) {
      const sig = resolveLspBinarySignature(job.activePath);
      job.sig = sig;
      const cachedVer = sig ? getCachedBinaryVersion(sig, versionCache) : null;
      if (cachedVer) {
        for (const rec of job.records) {
          rec.version = cachedVer;
        }
        continue;
      }
    }
    jobs.push(job);
  }

  if (
    jobs.length === 0 ||
    isOfflineMode({ env: opts.env || process.env, offline: opts.offline, configOffline: opts.configOffline })
  ) {
    return lsps;
  }

  const newBinaryCacheEntries = [];
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, jobs.length);
  const runWorker = async () => {
    while (nextIdx < jobs.length) {
      if (
        signal?.aborted ||
        isOfflineMode({ env: opts.env || process.env, offline: opts.offline, configOffline: opts.configOffline })
      ) {
        return;
      }
      const job = jobs[nextIdx++];
      if (probeDeadlineMs > 0 && probeDeadlineMs - nowFn() <= 0) {
        for (const rec of job.records) {
          if (rec.version === undefined) rec.version = null;
        }
        continue;
      }
      const probe = await probeLspBinaryAsync(job.activePath, {
        timeoutMs: versionTimeoutMs,
        env,
        versionArgs: job.versionArgs,
        signal,
        spawnFn,
        probeDeadlineMs,
        nowFn,
      });
      if (signal?.aborted) return;
      const ver = probe.version;
      for (const rec of job.records) {
        rec.version = ver || null;
        applyLspProbeHealth(rec, probe, homeDir);
      }
      if (ver && job.sig && useVersionCache && !opts.skipCacheWrite) {
        newBinaryCacheEntries.push({ ...job.sig, version: ver });
      }
    }
  };

  const versionCacheDir = path.dirname(getVersionCachePath(cacheOpts));
  const startWipeMarker = readCacheWipeMarker(versionCacheDir);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  if (!signal?.aborted && newBinaryCacheEntries.length > 0 && !opts.skipCacheWrite) {
    withCacheWipeLock(versionCacheDir, () => {
      if (
        getLocalCacheWipeGeneration() !== startWipeGen ||
        hasCacheWipeOccurred(versionCacheDir, startWipeMarker)
      ) {
        return;
      }
      recordBinaryVersionCache(newBinaryCacheEntries, cacheOpts);
    });
  }
  return lsps;
}

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { getPrivateProbeCwd } from '../probe-security.js';
import { captureSubprocess, captureSubprocessSync } from '../subprocess.js';
import { readFileBoundedSingleFd } from '../diff.js';
import {
  buildSafeCmdBatchArgs,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
  resolveWindowsPowerShellExe,
} from '../updater.js';
import { getBinaryVersionSignature } from '../versions.js';
import { extractToolSpecificVersion } from '../utility-version-helpers.js';
import {
  CTRL_CHAR_RE,
  DEFAULT_VERSION_TIMEOUT_MS,
  MAX_PROBE_BUFFER_BYTES,
  isDynamicVersionManagerShim,
} from './paths.js';

const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SEMVER_EXTRACT_RE = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;
const TWO_PART_VER_RE = /(?:^|[\s:/-])v?(\d+\.\d+)(?=$|[\s,;)(\r\n])/;
const GITHUB_HOMEPAGE_RE = /^https?:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*)(?:\/)?$/i;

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

export function extractGithubRepoFromHomepage(homepage) {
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

export function resolveUtilityProbeInvocation(activePath, { env = process.env, versionArgs = ['--version'] } = {}) {
  if (!activePath || typeof activePath !== 'string' || CTRL_CHAR_RE.test(activePath)) return null;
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

function getUtilityVersionArgs(activePath, explicitVersionArgs = null) {
  if (Array.isArray(explicitVersionArgs) && explicitVersionArgs.length > 0) return explicitVersionArgs;
  const base = path.basename(String(activePath || '')).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');
  if (base === 'go' || base === 'rex') return ['version'];
  return ['--version'];
}

function extractUtilityProbeVersion(text, activePath) {
  return extractToolSpecificVersion(text, activePath, extractSemver);
}

function buildOfflineSafeProbeEnv(env) {
  return {
    ...(env && typeof env === 'object' ? env : process.env),
    // Prevent read-only `--version` / `go version` / `cargo --version` probes from triggering automatic toolchain downloads.
    GOTOOLCHAIN: 'local',
    RUSTUP_AUTO_INSTALL: '0',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    COREPACK_ENABLE_AUTO_PIN: '0',
    MISE_AUTO_INSTALL: '0',
    ASDF_AUTO_INSTALL: '0',
    UV_OFFLINE: '1',
    PIP_NO_INDEX: '1',
    NPM_CONFIG_OFFLINE: 'true',
    PNPM_CONFIG_OFFLINE: 'true',
  };
}

/**
 * Synchronously probe a utility executable's version (`--version` or `go version`) with `shell: false`,
 * offline-safe toolchain env vars, and a bounded timeout/buffer.
 *
 * @feature subprocess
 * @boundary Runs read-only utility version probes (`--version` / `go version`) with shell: false, offline-safe env, and bounded timeout/buffer.
 */
export function probeUtilityVersion(activePath, { timeoutMs = DEFAULT_VERSION_TIMEOUT_MS, env = process.env, spawnSyncFn = spawnSync } = {}) {
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : DEFAULT_VERSION_TIMEOUT_MS;
  const probeEnv = buildOfflineSafeProbeEnv(env);
  const spec = resolveUtilityProbeInvocation(activePath, { env: probeEnv, versionArgs: getUtilityVersionArgs(activePath) });
  if (!spec) return null;
  const probeCwd = getPrivateProbeCwd();
  if (!probeCwd) return null;

  const res = captureSubprocessSync(spec.runCmd, spec.runArgs, {
    timeoutMs: safeTimeout,
    cwd: probeCwd,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    maxBuffer: MAX_PROBE_BUFFER_BYTES,
    env: probeEnv,
    spawnSync: spawnSyncFn,
  });
  if (!res.ok) return null;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  return extractUtilityProbeVersion(combined, activePath);
}

export function resolveUtilityBinarySignature(activePath) {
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

export function resolveProbeDedupKey(activePath) {
  if (!activePath || typeof activePath !== 'string') return '';
  let resolved = path.resolve(activePath);
  try {
    resolved = fs.realpathSync(activePath);
  } catch {
    // Unresolvable symlink: fall back to normalized lexical path.
  }
  const normReal = normalizeFsPath(resolved) || normalizeFsPath(activePath);
  // Include invoked command basename so multicall shims (e.g. mise/asdf/busybox) that share one
  // realpath across different tool names are never collapsed onto the first tool's version.
  const invokedBase = path.basename(activePath);
  const normBase = IS_WIN ? invokedBase.toLowerCase() : invokedBase;
  return normReal ? `${normReal}\0${normBase}` : '';
}

export function readNpmShimPackageVersion(activePath, npmPkg = null) {
  try {
    // Only read package.json owned by a verified npm shim target or a symlink resolving inside node_modules/<npmPkg>/
    const candidates = [];
    if (IS_WIN && /\.(?:cmd|bat)$/i.test(activePath)) {
      const shimScript = resolveWindowsNpmNodeShim(activePath, fs, { forOwnership: true });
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
      } catch {
        // Non-symlink or missing file: skip manifest fast-path.
      }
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
      } catch {
        // Malformed package.json: try next candidate or fall back to subprocess probe.
      }
    }
  } catch {
    // Unexpected filesystem error: fall back to subprocess probe.
  }
  return null;
}

/**
 * Asynchronously probe a utility executable's version (`--version` or `go version`) with `shell: false`,
 * offline-safe toolchain env vars, AbortSignal support, and bounded timeout/buffer.
 *
 * @feature subprocess
 * @boundary Runs async read-only utility version probes (`--version` / `go version`) with shell: false, offline-safe env, AbortSignal, and bounded timeout/buffer.
 */
export async function probeUtilityVersionAsync(
  activePath,
  {
    timeoutMs = DEFAULT_VERSION_TIMEOUT_MS,
    env = process.env,
    versionArgs = ['--version'],
    npmPkg = null,
    skipPackageVersion = false,
    cwd = undefined,
    signal = null,
    spawnFn = spawn,
  } = {}
) {
  if (!activePath || typeof activePath !== 'string' || CTRL_CHAR_RE.test(activePath)) return null;
  if (signal?.aborted) return null;
  const fastPkgVer = skipPackageVersion ? null : readNpmShimPackageVersion(activePath, npmPkg);
  if (fastPkgVer) return fastPkgVer;
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 10_000) : DEFAULT_VERSION_TIMEOUT_MS;
  const probeEnv = buildOfflineSafeProbeEnv(env);
  const spec = resolveUtilityProbeInvocation(activePath, {
    env: probeEnv,
    versionArgs: getUtilityVersionArgs(activePath, versionArgs && versionArgs[0] !== '--version' ? versionArgs : null),
  });
  if (!spec) return null;
  const probeCwd = cwd ?? getPrivateProbeCwd();
  if (!probeCwd) return null;

  const res = await captureSubprocess(spec.runCmd, spec.runArgs, {
    timeoutMs: safeTimeout,
    cwd: probeCwd,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    maxCombinedBytes: MAX_PROBE_BUFFER_BYTES,
    unrefTimer: true,
    env: probeEnv,
    signal,
    spawn: spawnFn,
  });
  if (!res.ok) return null;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  return extractUtilityProbeVersion(combined, activePath);
}

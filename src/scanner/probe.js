import fs from 'node:fs';
import path from 'node:path';
import { failedNpmProbe, localNpmProbePath } from '../local-npm-update.js';
import { IS_WIN } from '../platform.js';
import {
  buildSafeCmdBatchArgs,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
} from '../updater.js';
import { HOME, LOCAL_APPDATA } from './paths.js';
import { execCapture, parseVersionString } from './exec.js';

const HERMES_REPAIR_RE = /pm repair|retry limit reached|completing source-update dependencies/i;
const HERMES_VERSION_RE = /\bhermes(?:\s+agent)?\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/im;

function parseHermesPartialVersion(text) {
  if (!text) return null;
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
  const m = clean.match(HERMES_VERSION_RE);
  return m ? m[1] : null;
}

/**
 * Classify `hermes --version` probe output without falsely flagging slow healthy installs as broken.
 */
export function classifyHermesProbeResult(
  res,
  { hasLockFile = false, fallbackVer = null, rootCause = null, lockPath = null } = {}
) {
  const stdout = res?.stdout || '';
  const stderr = res?.stderr || '';
  const combined = `${stdout}\n${stderr}`.trim();
  const staleLockPath = hasLockFile && lockPath ? lockPath : null;
  const hasRepairError = HERMES_REPAIR_RE.test(combined);
  const partialVer = parseHermesPartialVersion(stdout);
  const parsedVer = res?.code === 0 && !res?.timedOut ? parseVersionString(combined) : null;

  if (hasRepairError) {
    return {
      version: fallbackVer || 'unknown',
      health: 'needs-repair',
      healthNote: 'Environment needs repair — run `hermes pm repair`',
      healthDetail: rootCause ?? null,
      staleLockPath,
    };
  }

  if (parsedVer) {
    return {
      version: parsedVer,
      health: 'ok',
      healthNote: null,
      staleLockPath: null,
    };
  }

  if (res?.timedOut && partialVer) {
    return {
      version: partialVer,
      health: 'ok',
      healthNote: null,
      staleLockPath: null,
    };
  }

  if (res?.timedOut && hasLockFile) {
    return {
      version: fallbackVer || 'unknown',
      health: 'needs-repair',
      healthNote: 'Environment needs repair — run `hermes pm repair`',
      healthDetail: rootCause ?? null,
      staleLockPath,
    };
  }

  return null;
}

function sameBinaryPath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ta = a.trim();
  const tb = b.trim();
  if (!ta || !tb) return false;
  const na = path.normalize(ta);
  const nb = path.normalize(tb);
  return IS_WIN ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * Read the file metadata signature (activePath, mtimeMs, sizeBytes) for a binary file.
 */
export function getBinaryFileSignature(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    if (!Number.isFinite(st.mtimeMs) || !Number.isFinite(st.size)) return null;
    return {
      activePath: filePath,
      mtimeMs: Math.trunc(st.mtimeMs),
      sizeBytes: Math.trunc(st.size),
    };
  } catch {
    return null;
  }
}

/**
 * Pure fallback helper: when a live `--version` probe returns missing/'unknown'/'timeout'
 * (and is not `needs-repair` or `shim-only`), reuse the cached installed version if
 * the binary on disk has an unchanged path, mtimeMs, and sizeBytes.
 * Never replaces a real parsed/local version and never erases non-timeout live failure diagnostics.
 */
export function applyCachedProbeFallback(probe, cachedEntry, currentSig) {
  if (!probe || typeof probe !== 'object') return probe;
  if (!cachedEntry || typeof cachedEntry !== 'object') return probe;
  if (!currentSig || typeof currentSig !== 'object') return probe;

  const rawVer = typeof probe.version === 'string' ? probe.version.trim() : '';
  const normalizedVer = rawVer.toLowerCase();
  const needsVersionFallback = !rawVer || normalizedVer === 'unknown' || normalizedVer === 'timeout';
  if (!needsVersionFallback) return probe;
  if (probe.health === 'needs-repair' || probe.health === 'shim-only') return probe;

  const cachedVer = typeof cachedEntry.installedVersion === 'string' ? cachedEntry.installedVersion.trim() : '';
  if (!cachedVer || cachedVer.toLowerCase() === 'unknown' || cachedVer.toLowerCase() === 'timeout') {
    return probe;
  }

  if (!sameBinaryPath(currentSig.activePath, cachedEntry.activePath)) return probe;
  if (
    typeof currentSig.mtimeMs !== 'number' ||
    !Number.isFinite(currentSig.mtimeMs) ||
    typeof cachedEntry.mtimeMs !== 'number' ||
    !Number.isFinite(cachedEntry.mtimeMs) ||
    Math.trunc(currentSig.mtimeMs) !== Math.trunc(cachedEntry.mtimeMs)
  ) {
    return probe;
  }
  if (
    typeof currentSig.sizeBytes !== 'number' ||
    !Number.isFinite(currentSig.sizeBytes) ||
    typeof cachedEntry.sizeBytes !== 'number' ||
    !Number.isFinite(cachedEntry.sizeBytes) ||
    Math.trunc(currentSig.sizeBytes) !== Math.trunc(cachedEntry.sizeBytes)
  ) {
    return probe;
  }

  const isPureTimeout = probe.timedOut === true;
  return {
    ...probe,
    version: cachedVer,
    health: isPureTimeout ? 'ok' : (probe.health ?? 'ok'),
    healthNote: isPureTimeout ? null : (probe.healthNote ?? null),
    fromVersionCache: true,
    cachedCheckedAt: cachedEntry.checkedAt ?? null,
  };
}

/**
 * Resolve final harness health & healthNote considering PATH visibility.
 * Only replaces healthNote with the off-PATH hint when the binary itself probed healthy (`ok`);
 * never clobbers `needs-repair` or `shim-only` diagnostics.
 */
export function resolveHealthWithPath(probe, primaryInPath, primaryDir) {
  const offPathHealthy = !primaryInPath && probe?.health === 'ok';
  return {
    health: offPathHealthy ? 'not-in-path' : probe?.health,
    healthNote: offPathHealthy
      ? `Installed on disk, but ${primaryDir} is missing from PATH`
      : probe?.healthNote,
  };
}

function buildProbeCommand(hit, meta) {
  const isWinBatch = IS_WIN && (hit.ext === '.cmd' || hit.ext === '.bat');
  const nodeShimScript = isWinBatch ? resolveWindowsNpmNodeShim(hit.path) : null;
  const useCmdBatch = isWinBatch && !nodeShimScript;

  if (!IS_WIN) {
    return { ok: true, runCmd: hit.path, runArgs: ['--version'], useCmdBatch: false };
  }
  if (hit.ext === '.ps1') {
    const resolvedPwsh = resolveWindowsCommand('pwsh');
    if (resolvedPwsh.blockedCwdShadow || !resolvedPwsh.path) {
      return {
        ok: false,
        result: {
          version: meta.localVersion || 'unknown',
          health: 'warn',
          healthNote: 'Refused to launch pwsh from current working directory',
          timedOut: false,
        },
      };
    }
    return {
      ok: true,
      runCmd: resolvedPwsh.path,
      runArgs: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', hit.path, '--version'],
      useCmdBatch: false,
    };
  }
  if (nodeShimScript) {
    const script = meta.localPackageManager === 'npm' ? localNpmProbePath(nodeShimScript, meta.packageDir) : nodeShimScript;
    if (!script) return { ok: false, result: failedNpmProbe() };
    return { ok: true, runCmd: process.execPath, runArgs: [script, '--version'], useCmdBatch: false };
  }
  if (useCmdBatch) {
    const cmdExePath = resolveWindowsCmdExe();
    if (!cmdExePath) {
      return {
        ok: false,
        result: {
          version: meta.localVersion || 'unknown',
          health: 'warn',
          healthNote: 'Could not locate a trusted Windows cmd.exe interpreter',
          timedOut: false,
        },
      };
    }
    try {
      return {
        ok: true,
        runCmd: cmdExePath,
        runArgs: buildSafeCmdBatchArgs(hit.path, ['--version']),
        useCmdBatch: true,
      };
    } catch (err) {
      return {
        ok: false,
        result: {
          version: meta.localVersion || 'unknown',
          health: 'warn',
          healthNote: err.message,
          timedOut: false,
        },
      };
    }
  }
  return { ok: true, runCmd: hit.path, runArgs: ['--version'], useCmdBatch: false };
}

function classifyHermesLiveProbe(res, combined, meta, timedOut) {
  const hermesHome = IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : path.join(HOME, '.hermes');
  const hermesLockFile = path.join(hermesHome, '.hermes-update-in-progress.lock');
  const hasLockFile = fs.existsSync(hermesLockFile);
  const partialVer = parseHermesPartialVersion(res.stdout);
  const needsRepairMeta =
    HERMES_REPAIR_RE.test(combined) || (res.timedOut && hasLockFile && !partialVer);

  let fallbackVer = meta.localVersion;
  let rootCause = null;
  if (needsRepairMeta) {
    try {
      const stampPath = path.join(hermesHome, 'desktop-build-stamp.json');
      if (fs.existsSync(stampPath)) {
        const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
        fallbackVer = stamp.version || fallbackVer;
      }
    } catch {
      // Missing or malformed Hermes build stamp keeps meta.localVersion fallback.
    }

    // Inspect hermes update.log for root-cause diagnostic hint
    try {
      const logPath = path.join(hermesHome, 'logs', 'update.log');
      if (fs.existsSync(logPath)) {
        const tail = fs.readFileSync(logPath, 'utf8').slice(-4000);
        const errLine = tail
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => /ObjectNotFound|non-zero exit status|did not finish|Error:/i.test(l));
        if (errLine) rootCause = errLine.slice(0, 140);
      }
    } catch {
      // Missing or unreadable Hermes update.log leaves rootCause null.
    }
  }

  const hermesResult = classifyHermesProbeResult(res, {
    hasLockFile,
    fallbackVer,
    rootCause,
    lockPath: hermesLockFile,
  });
  return hermesResult ? { ...hermesResult, timedOut } : null;
}

/**
 * Run the harness binary to get its live version and detect shims or broken installs.
 * @returns {Promise<Record<string, any>>}
 */
export async function probeBinaryVersion(hit, harness, meta, signal = null, env = process.env) {
  if (meta.localPackageManager !== 'npm') return probeVersion(hit, harness, meta, signal, env);
  const file = localNpmProbePath(hit.path, meta.packageDir);
  if (!file) return failedNpmProbe();
  const live = await probeVersion({ ...hit, path: file }, harness, { packageDir: meta.packageDir, localPackageManager: 'npm' }, signal, env);
  if (('aborted' in live && live.aborted) || (live.health === 'ok' && live.version && live.version !== 'unknown')) return live;
  return failedNpmProbe(live.timedOut);
}

async function probeVersion(hit, harness, meta, signal, env) {
  if (signal?.aborted) {
    return { version: 'unknown', health: 'ok', healthNote: null, timedOut: false, aborted: true };
  }
  const cmdSpec = buildProbeCommand(hit, meta);
  if (!cmdSpec.ok) return cmdSpec.result;

  const probeEnv = {
    ...(env && typeof env === 'object' ? env : process.env),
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
  const res = await execCapture(cmdSpec.runCmd, cmdSpec.runArgs, {
    timeoutMs: harness.id === 'hermes' ? 9000 : 4500,
    windowsVerbatimArguments: cmdSpec.useCmdBatch,
    env: probeEnv,
    signal,
  });
  if (signal?.aborted || res?.aborted) {
    return { version: 'unknown', health: 'ok', healthNote: null, timedOut: false, aborted: true };
  }
  const timedOut = Boolean(res?.timedOut);
  const combined = `${res.stdout}\n${res.stderr}`.trim();

  // Detect VS Code copilot shim when Copilot CLI isn't actually installed
  if (harness.id === 'copilot' && /not found/i.test(combined)) {
    return {
      version: null,
      health: 'shim-only',
      healthNote: 'VS Code shim only — Copilot CLI is not installed yet',
      timedOut,
    };
  }

  // Classify Hermes probe output (preserve healthy version if slow/stale-locked, flag genuine repair errors)
  if (harness.id === 'hermes' && meta.localPackageManager !== 'npm') {
    const hermesResult = classifyHermesLiveProbe(res, combined, meta, timedOut);
    if (hermesResult) return hermesResult;
  }

  // Only trust a version parsed from stdout/stderr when the binary exited cleanly (exit code 0).
  // Rejects stack traces from crashed tools (e.g. `Node.js v22.1.0`) being misreported as a healthy harness version.
  const parsed = res.code === 0 && !res.timedOut ? parseVersionString(combined) : null;
  if (parsed) {
    return { version: parsed, health: 'ok', healthNote: null, timedOut };
  }

  if (meta.localVersion) {
    return {
      version: meta.localVersion,
      health: res.code !== 0 && /EPERM|error/i.test(combined) ? 'warn' : 'ok',
      healthNote: res.code !== 0 ? combined.split(/\r?\n/)[0]?.slice(0, 90) : null,
      timedOut,
    };
  }

  if (timedOut) {
    return { version: 'timeout', health: 'warn', healthNote: '--version timed out', timedOut: true };
  }

  return {
    version: 'unknown',
    health: res.code === 0 ? 'ok' : 'warn',
    healthNote: combined ? combined.split(/\r?\n/)[0]?.slice(0, 90) : null,
    timedOut,
  };
}

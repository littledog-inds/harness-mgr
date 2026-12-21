// Bounded, shell-free LSP stdio JSON-RPC smoke probe (#1027).
// Sends `initialize` -> `initialized` -> `shutdown` -> `exit` over Content-Length framed stdio
// with a bounded timeout, neutral CWD, process-tree teardown, and secret-redacted errors.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { IS_WIN } from '../platform.js';
import { getWinPathExts, isPathInsideDir, realpathSafe, statSafe } from '../fs-safe.js';
import { terminateChildProcess } from '../subprocess.js';
import { resolveWindowsTaskkillExe } from '../win-system-exe.js';
import { cleanupIdentityCheckedDir, confineSandboxChildEnv, getSandboxProbeGuard } from '../sandbox-probes.js';
import { isOfflineMode } from '../net.js';
import { redactDoctorText } from '../doctor-tier3.js';
import { resolveWindowsNpmNodeShim } from '../updater.js';
import { buildSafeMcpChildEnv, isNonWorkspaceCwd } from '../live-probes.js';
import {
  expandHomePath,
  findExecutableInDirs,
  isAbsolutePathAnyPlatform,
  isRemoteOrWslUncPath,
  isWorkspaceRelativePath,
  isWslUncPath,
  parsePathEnvDirs,
  resolveExplicitFileExecutable,
} from '../ecosystem/shared.js';

export const DEFAULT_LSP_PROBE_TIMEOUT_MS = 4000;
const MIN_LSP_PROBE_TIMEOUT_MS = 250;
const MAX_LSP_PROBE_TIMEOUT_MS = 15000;
const MAX_LSP_STDOUT_BYTES = 256 * 1024;
const MAX_LSP_STDERR_BYTES = 16 * 1024;
const MAX_LSP_HEADER_BYTES = 8 * 1024;
const LSP_SHUTDOWN_GRACE_MS = 500;
const LSP_EXIT_WAIT_MS = 1000;
const LSP_EXIT_GRACE_MS = 250;

/**
 * Determine sandbox confinement policy for real live post-fix probes (#1027).
 * Under `HM_SANDBOX_ROOT`, real probes are skipped unless `HM_SANDBOX_PROBES=1` enables a
 * `getSandboxProbeGuard` confinement guard.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ sandboxed: boolean, allowed: boolean, guard: ReturnType<typeof getSandboxProbeGuard> }}
 */
export function resolveSandboxProbePolicy(env = process.env) {
  const root = String(env?.HM_SANDBOX_ROOT || '').trim();
  if (!root) return { sandboxed: false, allowed: true, guard: null };
  const guard = getSandboxProbeGuard(env);
  if (!guard) return { sandboxed: true, allowed: false, guard: null };
  return { sandboxed: true, allowed: true, guard };
}

/**
 * Encode a JSON-RPC object using standard LSP `Content-Length` byte framing.
 *
 * @param {Record<string, unknown>} payload
 * @returns {string}
 */
export function encodeLspMessage(payload) {
  const body = JSON.stringify(payload);
  const byteLen = Buffer.byteLength(body, 'utf8');
  return `Content-Length: ${byteLen}\r\n\r\n${body}`;
}

/**
 * Incremental byte-accurate LSP `Content-Length` stream parser.
 * Rejects oversized frames, negative/NaN lengths, and malformed JSON.
 *
 * @param {(msg: Record<string, any>) => void} onMessage
 * @param {(reason: string) => void} onError
 * @param {number} [maxBytes]
 */
export function createLspFrameParser(onMessage, onError, maxBytes = MAX_LSP_STDOUT_BYTES) {
  /** @type {Buffer} */
  let buf = Buffer.alloc(0);
  let failed = false;

  const fail = (reason) => {
    if (failed) return;
    failed = true;
    buf = Buffer.alloc(0);
    onError(reason);
  };

  return {
    /** @param {Buffer | string} chunk */
    push(chunk) {
      if (failed) return;
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const maxBuffered = maxBytes + MAX_LSP_HEADER_BYTES;
      if (piece.length > maxBuffered * 4) { fail(`LSP stdout exceeded ${maxBytes} byte safety limit`); return; }
      buf = buf.length === 0 ? piece : Buffer.concat([buf, piece]);

      while (buf.length > 0) {
        if (failed) return;
        let sepIdx = buf.indexOf('\r\n\r\n');
        let sepLen = 4;
        const lfIdx = buf.indexOf('\n\n');
        if (lfIdx !== -1 && (sepIdx === -1 || lfIdx < sepIdx)) { sepIdx = lfIdx; sepLen = 2; }
        if (sepIdx === -1) {
          if (buf.length > MAX_LSP_HEADER_BYTES) fail('LSP output did not contain a valid Content-Length header');
          return;
        }
        if (sepIdx > MAX_LSP_HEADER_BYTES) { fail('LSP output header exceeded safety limit'); return; }

        const headerText = buf.subarray(0, sepIdx).toString('ascii');
        let contentLength = -1;
        for (const rawLine of headerText.split(/\r?\n/)) {
          const m = /^Content-Length\s*:\s*(\d+)\s*$/i.exec(rawLine.trim());
          if (m) {
            contentLength = Number.parseInt(m[1], 10);
            break;
          }
        }
        if (!Number.isInteger(contentLength) || contentLength <= 0 || contentLength > maxBytes) {
          fail('LSP response had an invalid or oversized Content-Length header');
          return;
        }

        const bodyStart = sepIdx + sepLen;
        if (buf.length < bodyStart + contentLength) {
          if (buf.length > maxBuffered) fail(`LSP stdout exceeded ${maxBytes} byte safety limit`);
          return;
        }
        const bodyText = buf.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buf = buf.subarray(bodyStart + contentLength);
        let parsed;
        try { parsed = JSON.parse(bodyText); } catch { fail('LSP server returned invalid JSON-RPC payload'); return; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { fail('LSP server returned a non-object JSON-RPC message'); return; }
        onMessage(parsed);
      }
    },
  };
}

function resolveEnclosingWorkspaceRoot(cwd, homeDir) {
  if (!cwd || isRemoteOrWslUncPath(cwd) || isNonWorkspaceCwd(cwd, homeDir)) return null;
  const absCwd = path.resolve(cwd);
  const absHome = homeDir ? path.resolve(homeDir) : null;
  let cur = absCwd;
  while (true) {
    if (absHome && cur === absHome) break;
    if (statSafe(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return absCwd;
}

function isPathInsideSingleWorkspace(absTarget, realTarget, cwd, homeDir) {
  const root = resolveEnclosingWorkspaceRoot(cwd, homeDir);
  if (!root) return false;
  if (isPathInsideDir(absTarget, root)) return true;
  const realRoot = realpathSafe(root);
  return Boolean((realTarget && realRoot && isPathInsideDir(realTarget, realRoot)) || (realTarget && isPathInsideDir(realTarget, root)));
}

/**
 * Check whether `targetPath` (or its resolved realpath) lies inside the enclosing workspace/repo
 * root for EITHER the Doctor target `cwd` OR the invoking process checkout (`invokingCwd`).
 * @param {string | null | undefined} targetPath
 * @param {string | null | undefined} cwd
 * @param {string | null | undefined} homeDir
 * @param {string | null | undefined} [invokingCwd]
 * @returns {boolean}
 */
export function isInsideEnclosingWorkspace(targetPath, cwd, homeDir, invokingCwd = undefined) {
  if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim() || isRemoteOrWslUncPath(targetPath)) return false;
  const absTarget = path.resolve(targetPath);
  const realTarget = realpathSafe(absTarget);
  if (cwd && isPathInsideSingleWorkspace(absTarget, realTarget, cwd, homeDir)) return true;
  let effectiveInvoking = invokingCwd;
  if (effectiveInvoking === undefined) {
    try { effectiveInvoking = process.cwd(); } catch { effectiveInvoking = null; }
  }
  return Boolean(effectiveInvoking && isPathInsideSingleWorkspace(absTarget, realTarget, effectiveInvoking, homeDir));
}

/**
 * Strip any `PATH` entries from `childEnv` that resolve inside either the Doctor target workspace
 * or the invoking process checkout.
 *
 * @param {Record<string, string | undefined>} childEnv
 * @param {string | null | undefined} cwd
 * @param {string | null | undefined} homeDir
 * @param {string | null | undefined} [invokingCwd]
 */
export function stripEnclosingWorkspacePathDirs(childEnv, cwd, homeDir, invokingCwd = undefined) {
  if (!childEnv || typeof childEnv !== 'object') return childEnv;
  for (const key of Object.keys(childEnv)) {
    if (key.toUpperCase() !== 'PATH' || typeof childEnv[key] !== 'string') continue;
    const kept = parsePathEnvDirs(childEnv[key]).filter((dir) => {
      const expanded = expandHomePath(dir, homeDir || os.homedir());
      return !isInsideEnclosingWorkspace(expanded, cwd, homeDir, invokingCwd);
    });
    childEnv[key] = kept.join(path.delimiter);
  }
  return childEnv;
}

/**
 * Strip any `PATH` entries from `childEnv` that resolve outside the active sandbox confinement root.
 *
 * @param {Record<string, string | undefined>} childEnv
 * @param {{ contains: (target: unknown) => boolean } | null | undefined} sandboxGuard
 * @param {string | null | undefined} homeDir
 */
export function stripUnsandboxedPathDirs(childEnv, sandboxGuard, homeDir) {
  if (!childEnv || typeof childEnv !== 'object' || !sandboxGuard) return childEnv;
  for (const key of Object.keys(childEnv)) {
    if (key.toUpperCase() !== 'PATH' || typeof childEnv[key] !== 'string') continue;
    const kept = parsePathEnvDirs(childEnv[key]).filter((dir) => {
      if (isRemoteOrWslUncPath(dir)) return false;
      const expanded = expandHomePath(dir, homeDir || os.homedir());
      if (!isAbsolutePathAnyPlatform(expanded) || isRemoteOrWslUncPath(expanded)) return false;
      return sandboxGuard.contains(expanded);
    });
    childEnv[key] = kept.join(path.delimiter);
  }
  return childEnv;
}

/**
 * Create a private 0700 working directory for a single probe subprocess outside enclosing
 * workspaces (and inside `sandboxGuard` when sandbox probes are active).
 * Never falls back to shared `os.tmpdir()` on failure.
 *
 * @param {string} [baseTmpDir]
 * @param {{ cwd?: string | null, homeDir?: string | null, invokingCwd?: string | null, allowWorkspace?: boolean, sandboxGuard?: { contains: (target: unknown) => boolean } | null, sandboxRoot?: string | null }} [opts]
 * @returns {{ ok: boolean, dir: string | null, cleanup: () => void }}
 */
export function createPrivateProbeCwd(baseTmpDir = os.tmpdir(), opts = {}) {
  try {
    const checkWs = !opts?.allowWorkspace && (opts?.cwd || opts?.invokingCwd !== undefined || opts?.homeDir);
    const inWs = (p) => isInsideEnclosingWorkspace(p, opts.cwd, opts.homeDir, opts.invokingCwd);
    const guard = opts?.sandboxGuard || null;
    let effectiveBase = typeof baseTmpDir === 'string' ? baseTmpDir.trim() : '';
    const isRemoteBase = !effectiveBase || isRemoteOrWslUncPath(effectiveBase) || isWslUncPath(effectiveBase);
    if (guard) {
      const realBase = isRemoteBase ? null : realpathSafe(effectiveBase) || path.resolve(effectiveBase);
      if (isRemoteBase || !guard.contains(effectiveBase) || !guard.contains(realBase)) {
        const sRoot = typeof opts?.sandboxRoot === 'string' && opts.sandboxRoot.trim() ? opts.sandboxRoot.trim() : null;
        if (!sRoot || isRemoteOrWslUncPath(sRoot) || isWslUncPath(sRoot) || !guard.contains(path.resolve(sRoot))) return { ok: false, dir: null, cleanup: () => {} };
        const sTmp = path.join(path.resolve(sRoot), '.hm-probe-tmp');
        fs.mkdirSync(sTmp, { recursive: true, mode: 0o700 });
        const realSTmp = realpathSafe(sTmp) || path.resolve(sTmp);
        if (!guard.contains(sTmp) || !guard.contains(realSTmp)) return { ok: false, dir: null, cleanup: () => {} };
        effectiveBase = realSTmp;
      }
    } else if (isRemoteBase) {
      return { ok: false, dir: null, cleanup: () => {} };
    }
    if (checkWs && (inWs(effectiveBase) || inWs(realpathSafe(effectiveBase) || path.resolve(effectiveBase)))) return { ok: false, dir: null, cleanup: () => {} };
    const dir = fs.mkdtempSync(path.join(effectiveBase, 'hm-probe-'));
    const origStat = fs.lstatSync(dir, { bigint: true });
    const cleanup = () => cleanupIdentityCheckedDir(dir, origStat);
    const realDir = realpathSafe(dir) || path.resolve(dir);
    if ((checkWs && inWs(realDir)) || (guard && (!guard.contains(dir) || !guard.contains(realDir)))) {
      cleanup();
      return { ok: false, dir: null, cleanup: () => {} };
    }
    if (!IS_WIN) {
      try { fs.chmodSync(dir, 0o700); } catch { /* Best-effort POSIX tighten. */ }
    }
    return { ok: true, dir, cleanup };
  } catch {
    return { ok: false, dir: null, cleanup: () => {} };
  }
}

/**
 * Resolve an LSP server executable without invoking a shell, enforcing workspace trust and
 * sandbox confinement boundaries and unwrapping verified Windows npm `.cmd`/`.bat` shims.
 *
 * @param {{ command?: string | null, args?: string[] }} target
 * @param {{ homeDir?: string | null, cwd?: string | null, invokingCwd?: string | null, env?: Record<string, string | undefined>, platform?: string, allowWorkspace?: boolean, sandboxGuard?: ReturnType<typeof getSandboxProbeGuard>, realpathFn?: (p: string) => string | null }} [opts]
 * @returns {{ ok: boolean, command: string | null, prefixArgs: string[], error: string | null, workspaceBlocked?: boolean, sandboxBlocked?: boolean, unsupportedShim?: boolean }}
 */
export function resolveLspProbeCommand(target, opts = {}) {
  const rawCmd = typeof target?.command === 'string' ? target.command.trim() : '';
  if (!rawCmd || rawCmd.includes('\0')) return { ok: false, command: null, prefixArgs: [], error: 'Missing LSP server command' };
  if (isRemoteOrWslUncPath(rawCmd)) return { ok: false, command: null, prefixArgs: [], error: 'Remote or WSL UNC LSP command paths are not probed live' };

  const homeDir = opts.homeDir || os.homedir();
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const env = opts.env || process.env;
  const allowWorkspace = Boolean(opts.allowWorkspace);
  const sandboxGuard = opts.sandboxGuard || null;
  const winExts = isWin ? getWinPathExts(env.PATHEXT ?? env.PathExt) : null;

  const isPathLike =
    isAbsolutePathAnyPlatform(rawCmd) || /^~[\\/]/.test(rawCmd) || rawCmd.includes('/') || rawCmd.includes('\\');

  let resolved = null;
  if (isPathLike) {
    if (isWorkspaceRelativePath(rawCmd)) {
      if (!allowWorkspace) {
        return { ok: false, command: null, prefixArgs: [], error: 'Workspace-relative LSP command skipped for safety', workspaceBlocked: true };
      }
      if (!opts.cwd || typeof opts.cwd !== 'string' || !opts.cwd.trim()) {
        return { ok: false, command: null, prefixArgs: [], error: 'Workspace-relative LSP command requires a configured working directory', workspaceBlocked: true };
      }
      const base = path.resolve(opts.cwd);
      resolved = resolveExplicitFileExecutable(path.resolve(base, rawCmd), homeDir, winExts);
    } else {
      resolved = resolveExplicitFileExecutable(rawCmd, homeDir, winExts);
    }
  } else {
    const rawPath = String(env.PATH ?? env.Path ?? '');
    const dirs = parsePathEnvDirs(rawPath)
      .map((d) => expandHomePath(d, homeDir))
      .filter((d) => {
        if (!isAbsolutePathAnyPlatform(d)) return false;
        if (isRemoteOrWslUncPath(d) || (isWin && isWslUncPath(d))) return false;
        if (sandboxGuard && !sandboxGuard.contains(d)) return false;
        if (!allowWorkspace && isInsideEnclosingWorkspace(d, opts.cwd, homeDir, opts.invokingCwd)) return false;
        return true;
      });
    const hit = findExecutableInDirs(rawCmd, dirs, winExts);
    resolved = hit ? hit.path : null;
  }

  if (!resolved) {
    return { ok: false, command: null, prefixArgs: [], error: `LSP executable "${path.basename(rawCmd)}" not found on PATH or disk` };
  }

  const resolveReal = typeof opts.realpathFn === 'function' ? opts.realpathFn : realpathSafe;
  const absResolved = path.resolve(resolved);
  const realResolved = resolveReal(absResolved) || absResolved;
  if (isRemoteOrWslUncPath(absResolved) || isRemoteOrWslUncPath(realResolved)) {
    return { ok: false, command: null, prefixArgs: [], error: 'Remote or WSL UNC LSP command paths are not probed live' };
  }
  if (sandboxGuard && (!sandboxGuard.contains(absResolved) || !sandboxGuard.contains(realResolved))) {
    return { ok: false, command: null, prefixArgs: [], error: 'LSP executable lies outside sandbox root', sandboxBlocked: true };
  }
  if (
    !allowWorkspace &&
    (isInsideEnclosingWorkspace(absResolved, opts.cwd, homeDir, opts.invokingCwd) ||
      isInsideEnclosingWorkspace(realResolved, opts.cwd, homeDir, opts.invokingCwd))
  ) {
    return { ok: false, command: null, prefixArgs: [], error: 'LSP executable resolves inside workspace and was skipped by workspace trust gate', workspaceBlocked: true };
  }

  if (isWin && /\.(?:cmd|bat|ps1)$/i.test(realResolved)) {
    if (/\.(?:cmd|bat)$/i.test(realResolved)) {
      const verifiedScript = resolveWindowsNpmNodeShim(realResolved);
      if (verifiedScript) {
        const realScript = resolveReal(verifiedScript) || path.resolve(verifiedScript);
        if (isRemoteOrWslUncPath(verifiedScript) || isRemoteOrWslUncPath(realScript)) {
          return { ok: false, command: null, prefixArgs: [], error: 'Remote or WSL UNC LSP command paths are not probed live' };
        }
        if (sandboxGuard && (!sandboxGuard.contains(verifiedScript) || !sandboxGuard.contains(realScript))) {
          return { ok: false, command: null, prefixArgs: [], error: 'Resolved Windows npm shim script lies outside sandbox root', sandboxBlocked: true };
        }
        if (
          !allowWorkspace &&
          (isInsideEnclosingWorkspace(verifiedScript, opts.cwd, homeDir, opts.invokingCwd) ||
            isInsideEnclosingWorkspace(realScript, opts.cwd, homeDir, opts.invokingCwd))
        ) {
          return { ok: false, command: null, prefixArgs: [], error: 'Resolved Windows npm shim script lies inside workspace', workspaceBlocked: true };
        }
        return { ok: true, command: process.execPath, prefixArgs: [realScript], error: null };
      }
    }
    return { ok: false, command: null, prefixArgs: [], error: `Windows script shim "${path.basename(realResolved)}" cannot be spawned safely with shell: false`, unsupportedShim: true };
  }

  // Return lexical resolved path (after validating both lexical & realpath trust) so multicall
  // symlinks like `rust-analyzer` -> `rustup` preserve `argv[0]`.
  return { ok: true, command: absResolved, prefixArgs: [], error: null };
}

function clampTimeoutMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LSP_PROBE_TIMEOUT_MS;
  return Math.max(MIN_LSP_PROBE_TIMEOUT_MS, Math.min(MAX_LSP_PROBE_TIMEOUT_MS, Math.floor(n)));
}

function formatRedactedStderr(stderrBuf, homeDir) {
  const raw = stderrBuf.toString('utf8').trim();
  if (!raw) return '';
  const firstLines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(' | ');
  const redacted = redactDoctorText(firstLines, { homeDir });
  return redacted.length > 220 ? `${redacted.slice(0, 219)}…` : redacted;
}

function waitForChildExitBounded(child, waitMs = LSP_EXIT_GRACE_MS) {
  if (!child) return Promise.resolve();
  const alreadyExited = typeof child.exitCode === 'number' || typeof child.signalCode === 'string';
  if (alreadyExited || typeof child.once !== 'function') return Promise.resolve();
  return new Promise((done) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      child.off?.('exit', finish);
      child.off?.('close', finish);
      done(undefined);
    };
    // Keep timer ref'd: terminateChildProcess() unrefs child, so this waitMs bound keeps the loop alive until exit/close.
    const t = setTimeout(finish, waitMs);
    child.once('exit', finish);
    child.once('close', finish);
  });
}

function sendLspInitialize(child, appVersion, homeDir, onFail, initializationOptions = null) {
  try {
    child.stdin?.write?.(encodeLspMessage({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { processId: null, rootUri: null, capabilities: {}, ...(initializationOptions ? { initializationOptions } : {}), clientInfo: { name: 'harness-mgr', version: appVersion } },
    }));
  } catch (err) {
    onFail(redactDoctorText(`Failed to write LSP initialize request: ${err?.message || String(err)}`, { homeDir }));
  }
}

const SHELL_BIN_RE = /^(?:bash|sh|zsh|fish|dash|ash|ksh|csh|tcsh|pwsh|powershell)(?:\.(?:exe|cmd|bat))?$/i;
const LAUNCHER_BIN_RE = /^(?:env|sudo|doas|nohup|nice|timeout|stdbuf|setsid|time|xargs|caffeinate|ionice|chrt|taskset|strace|ltrace|busybox|toybox|coreutils|wsl|su|runuser|chroot|nsenter|unshare|bwrap|script|expect|osascript|wscript|cscript|mshta|rundll32|ssh|awk|gawk|mawk|nawk|find|git)(?:\.(?:exe|cmd|bat))?$/i;
const CMD_BIN_RE = /^cmd(?:\.exe)?$/i;
const WIN_CMD_META_RE = /[&|<>^%!\r\n"]/;
const INTERPRETER_BIN_RE = /^(?:node(?:js)?|bun|deno|python(?:\d+(?:\.\d+)*)?|py|ruby|perl|php|bash|sh|zsh|fish|dash|ash|ksh|csh|tcsh|pwsh|powershell|cmd|tsx|ts-node|lua|rscript)(?:\.(?:exe|cmd|bat))?$/i;
const PKG_RUNNER_BIN_RE = /^(?:npx|bunx|pnpx|pnpm|yarn|npm|uvx)(?:\.(?:exe|cmd|bat))?$/i;
const PKG_RUNNER_SCRIPT_RE = /^(npx|npm|pnpm|pnpx|yarn|bunx)(?:-cli)?\.[cm]?js$/i;
const SAFE_NPX_OPT_RE = /^(?:-y|--yes|--no|--no-install|-q|--quiet|--silent)$/i;
const SAFE_DLX_OPT_RE = /^(?:-q|--quiet|--silent)$/i;
const SAFE_UVX_OPT_RE = /^(?:-q|--quiet|--no-progress|--offline)$/i;
const DANGEROUS_PKG_OPT_RE = /^(?:-[a-zA-Z]*c|--call(?:=|$)|--shell(?:=|$)|--shell-mode(?:=|$)|--node-options(?:=|$)|--userconfig(?:=|$)|--prefix(?:=|$)|--cwd(?:=|$)|--dir(?:=|$)|-C$|--workspace(?:=|$)|-w$|--from(?:=|$)|--with(?:-[a-z-]+)?(?:=|$)|--directory(?:=|$)|--python(?:=|$))/i;
const SAFE_INTERPRETER_OPT_RE = /^(?:--(?:no-warnings|no-deprecation|enable-source-maps|experimental-strip-types|max-old-space-size=\d+)|-u)$/i;
const REL_SCRIPT_FILE_RE = /^[A-Za-z0-9_.-]+\.(?:[cm]?js|[cm]?ts|jsx|tsx|py|rb|pl|php|sh|bash|zsh|ps1|lua|r)$/i;
const LOADER_ENV_KEY_RE = /^(?:NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONSTARTUP|PYTHONHOME|PYTHONUSERBASE|RUBYLIB|RUBYOPT|GEM_PATH|GEM_HOME|PERL5LIB|PERL5OPT|PERLLIB|LUA_PATH|LUA_CPATH|GOPATH|GOBIN|CARGO_HOME|RUSTUP_HOME|CLASSPATH|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|DOTNET_STARTUP_HOOKS|PHP_INI_SCAN_DIR|PHPRC|BASH_ENV|ENV|ZDOTDIR|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|DYLD_FRAMEWORK_PATH|GCONV_PATH|IFS)$/i;
const PKG_RUNNER_ENV_KEY_RE = /^(?:npm_config_|npm_package_config_|npm_execpath$|npm_node_execpath$|yarn_|pnpm_|uv_|pip_|corepack_|bun_config_|deno_dir$|shell$|comspec$)/i;

/** @param {Record<string, unknown> | null | undefined} targetEnv */
export function hasUnsafeLoaderEnvOverrides(targetEnv) {
  if (!targetEnv || typeof targetEnv !== 'object') return false;
  return Object.keys(targetEnv).some((k) => LOADER_ENV_KEY_RE.test(k) && String(targetEnv[k] ?? '').trim() !== '');
}

/** @param {string | null | undefined} command @param {unknown[]} [args] */
export function isPackageRunnerCommand(command, args = []) {
  const raw = String(command || '');
  const base = path.basename(raw.replace(/\\/g, '/'));
  const real = raw && !isRemoteOrWslUncPath(raw) ? realpathSafe(raw) : null;
  const realBase = real ? path.basename(real.replace(/\\/g, '/')) : '';
  if (PKG_RUNNER_BIN_RE.test(base) || (realBase && PKG_RUNNER_BIN_RE.test(realBase))) return true;
  const list = Array.isArray(args) ? args.map(String) : [];
  if (CMD_BIN_RE.test(base) && list.length >= 2 && /^\/c$/i.test(list[0].trim()) && PKG_RUNNER_BIN_RE.test(path.basename(list[1].trim().replace(/\\/g, '/')))) return true;
  if (INTERPRETER_BIN_RE.test(base) || (realBase && INTERPRETER_BIN_RE.test(realBase))) {
    const script = list.find((a) => a && !a.startsWith('-'));
    if (script && PKG_RUNNER_SCRIPT_RE.test(path.basename(script.replace(/\\/g, '/')))) return true;
  }
  return false;
}

/** @param {Record<string, unknown> | null | undefined} targetEnv */
export function hasUnsafePkgRunnerEnvOverrides(targetEnv) {
  if (!targetEnv || typeof targetEnv !== 'object') return false;
  return Object.keys(targetEnv).some((k) => (LOADER_ENV_KEY_RE.test(k) || PKG_RUNNER_ENV_KEY_RE.test(k)) && String(targetEnv[k] ?? '').trim() !== '');
}

function checkPathValueTrust(val, { homeDir, cwd, invokingCwd, allowWorkspace, sandboxGuard }, label = 'Script argument') {
  if (val !== val.trim()) {
    const t = val.trim();
    if (isRemoteOrWslUncPath(t) || isWorkspaceRelativePath(t) || isAbsolutePathAnyPlatform(t) || /^~[\\/]/.test(t) || val.includes('/') || val.includes('\\') || REL_SCRIPT_FILE_RE.test(t)) {
      return { ok: false, ...(sandboxGuard ? { sandboxBlocked: true } : { workspaceBlocked: true }), error: `${label} has leading or trailing whitespace and was rejected` };
    }
  }
  if (isRemoteOrWslUncPath(val)) return { ok: false, error: 'Remote or WSL UNC argument paths are not probed live' };
  if (!allowWorkspace && isWorkspaceRelativePath(val)) return { ok: false, workspaceBlocked: true, error: `${label} is workspace-relative and skipped by workspace trust gate` };
  const isAbsOrHome = isAbsolutePathAnyPlatform(val) || /^~[\\/]/.test(val);
  if (isAbsOrHome || val.includes('/') || val.includes('\\')) {
    if (!isAbsOrHome && !cwd) return { ok: false, ...(sandboxGuard ? { sandboxBlocked: true } : { workspaceBlocked: true }), error: `${label} cannot be resolved without a child working directory` };
    const absVal = isAbsOrHome ? path.resolve(expandHomePath(val, homeDir)) : path.resolve(cwd, val);
    const realVal = realpathSafe(absVal) || absVal;
    if (isRemoteOrWslUncPath(realVal)) return { ok: false, error: 'Remote or WSL UNC argument paths are not probed live' };
    if (sandboxGuard && (!sandboxGuard.contains(absVal) || !sandboxGuard.contains(realVal))) return { ok: false, sandboxBlocked: true, error: `${label} lies outside sandbox root` };
    if (!allowWorkspace && (isInsideEnclosingWorkspace(absVal, cwd, homeDir, invokingCwd) || isInsideEnclosingWorkspace(realVal, cwd, homeDir, invokingCwd))) return { ok: false, workspaceBlocked: true, error: `${label} resolves inside workspace and was skipped by workspace trust gate` };
  }
  return { ok: true };
}

function checkPkgRunnerArgsTrust(runnerName, list) {
  const runner = runnerName.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
  const reqSub = runner === 'npm' ? 'exec' : runner === 'pnpm' || runner === 'yarn' ? 'dlx' : null;
  const safeOpt = runner === 'uvx' ? SAFE_UVX_OPT_RE : runner === 'pnpm' || runner === 'yarn' ? SAFE_DLX_OPT_RE : SAFE_NPX_OPT_RE;
  let seenSub = !reqSub;
  let seenPkg = false;
  let afterDash = false;
  for (const raw of list) {
    const t = raw.trim();
    if (!t) continue;
    if (!afterDash && t === '--') {
      if (!seenSub) return { ok: false, workspaceBlocked: true, error: `Package-runner "${runner}" requires direct ${reqSub} invocation` };
      afterDash = true;
      continue;
    }
    if (!seenSub) {
      if (t.startsWith('-')) {
        if (runner === 'npm' && SAFE_NPX_OPT_RE.test(t)) continue;
        return { ok: false, workspaceBlocked: true, error: `Unrecognized ${runner} option requires workspace consent` };
      }
      if (t !== reqSub) return { ok: false, workspaceBlocked: true, error: `Package-runner mode "${runner} ${t}" requires workspace consent` };
      seenSub = true;
      continue;
    }
    if (!seenPkg) {
      if (t.startsWith('-')) {
        if (!afterDash && safeOpt.test(t)) continue;
        return { ok: false, workspaceBlocked: true, error: `Package-runner option "${t}" requires workspace consent` };
      }
      seenPkg = true;
      continue;
    }
    if (!afterDash && DANGEROUS_PKG_OPT_RE.test(t)) {
      return { ok: false, workspaceBlocked: true, error: `Package-runner shell/config option "${t}" requires workspace consent` };
    }
  }
  if (!seenPkg) return { ok: false, workspaceBlocked: true, error: `Package-runner "${runner}" missing direct server package requires workspace consent` };
  return { ok: true };
}

/**
 * Validate probe subprocess arguments against workspace trust and sandbox confinement boundaries.
 * @param {string | null | undefined} resolvedCommand
 * @param {unknown[]} args
 * @param {{ homeDir: string, cwd?: string | null, invokingCwd?: string | null, allowWorkspace?: boolean, allowWindowsCmdWrapper?: boolean, sandboxGuard?: { contains: (target: unknown) => boolean } | null }} opts
 * @returns {{ ok: boolean, workspaceBlocked?: boolean, sandboxBlocked?: boolean, error?: string }}
 */
export function checkProbeArgsTrust(resolvedCommand, args, opts) {
  const { homeDir, cwd, invokingCwd, allowWorkspace, allowWindowsCmdWrapper = false, sandboxGuard } = opts;
  const rawCmdStr = String(resolvedCommand || '');
  const binBase = path.basename(rawCmdStr.replace(/\\/g, '/'));
  const realCmd = rawCmdStr && !isRemoteOrWslUncPath(rawCmdStr) ? realpathSafe(rawCmdStr) : null;
  const realBase = realCmd ? path.basename(realCmd.replace(/\\/g, '/')) : null;
  const binNames = realBase && realBase !== binBase ? [binBase, realBase] : [binBase];
  const list = Array.isArray(args) ? args.map(String) : [];
  const strictOpts = !allowWorkspace || Boolean(sandboxGuard);
  const blockFlag = allowWorkspace && sandboxGuard ? { sandboxBlocked: true } : { workspaceBlocked: true };
  if (strictOpts && binNames.some((n) => SHELL_BIN_RE.test(n))) return { ok: false, ...blockFlag, error: 'Shell launcher probe requires consent and is blocked in sandboxed probes' };
  if (strictOpts && binNames.some((n) => LAUNCHER_BIN_RE.test(n))) return { ok: false, ...blockFlag, error: 'Indirect command launcher probe requires consent and is blocked in sandboxed probes' };
  if (strictOpts && binNames.some((n) => CMD_BIN_RE.test(n))) {
    if (!allowWindowsCmdWrapper) return { ok: false, ...blockFlag, error: 'Windows cmd.exe launcher probe requires consent' };
    if (list.length < 2 || !/^\/c$/i.test(list[0].trim())) return { ok: false, ...blockFlag, error: 'Unsupported cmd.exe wrapper form requires consent' };
    if (list.some((a) => WIN_CMD_META_RE.test(a))) return { ok: false, error: 'Unsafe cmd.exe metacharacters in probe arguments' };
    const innerCmd = list[1];
    if (!innerCmd.trim()) return { ok: false, error: 'Missing cmd.exe wrapped command' };
    const innerBase = path.basename(innerCmd.trim().replace(/\\/g, '/'));
    if (!PKG_RUNNER_BIN_RE.test(innerBase)) return { ok: false, ...blockFlag, error: 'Windows cmd.exe wrapper only allows supported package runners without consent' };
    const innerPath = checkPathValueTrust(innerCmd, { homeDir, cwd, invokingCwd, allowWorkspace: false, sandboxGuard }, 'Wrapped command');
    if (!innerPath.ok) return innerPath;
    return checkProbeArgsTrust(innerCmd.trim(), list.slice(2), { homeDir, cwd, invokingCwd, allowWorkspace: false, allowWindowsCmdWrapper: false, sandboxGuard });
  }
  const isInterpreter = binNames.some((n) => INTERPRETER_BIN_RE.test(n));
  const pkgRunnerName = binNames.find((n) => PKG_RUNNER_BIN_RE.test(n)) || null;
  const isPkgRunner = Boolean(pkgRunnerName);
  if (isPkgRunner && strictOpts) {
    const pkgRes = checkPkgRunnerArgsTrust(pkgRunnerName, list);
    if (!pkgRes.ok) return { ok: false, ...blockFlag, error: pkgRes.error };
  }
  if (list.length === 0) return { ok: true };
  const normalizedNames = binNames.map((n) => n.replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase());
  const isDeno = normalizedNames.includes('deno');
  const isBun = normalizedNames.includes('bun');
  let seenScript = false;
  let endOfOpts = false;
  let denoNeedsScript = false;
  let isUnwrappedPkgRunner = false;
  for (let i = 0; i < list.length; i++) {
    const rawArg = list[i];
    const trimmed = rawArg.trim();
    if (!trimmed) continue;
    const eqIdx = rawArg.startsWith('-') ? rawArg.indexOf('=') : -1;
    const isFlag = !endOfOpts && rawArg.startsWith('-') && eqIdx < 0;
    const val = eqIdx > 0 ? rawArg.slice(eqIdx + 1) : rawArg;
    if (isInterpreter && !seenScript) {
      if (!endOfOpts && rawArg === '--') { endOfOpts = true; continue; }
      if (!endOfOpts && trimmed.startsWith('-')) {
        if (strictOpts && (rawArg !== trimmed || !SAFE_INTERPRETER_OPT_RE.test(rawArg))) return { ok: false, ...blockFlag, error: 'Unrecognized interpreter option requires consent' };
        if (eqIdx > 0) { const r = checkPathValueTrust(val, { homeDir, cwd, invokingCwd, allowWorkspace, sandboxGuard }); if (!r.ok) return r; }
        continue;
      }
      if (strictOpts && isDeno && !denoNeedsScript) {
        if (rawArg !== 'run') return { ok: false, ...blockFlag, error: `Deno subcommand "${trimmed}" requires workspace consent` };
        denoNeedsScript = true;
        continue;
      }
      if (strictOpts && isBun && !(isAbsolutePathAnyPlatform(rawArg) || /^~[\\/]/.test(rawArg) || rawArg.includes('/') || rawArg.includes('\\'))) {
        return { ok: false, ...blockFlag, error: `Bun subcommand "${trimmed}" requires workspace consent` };
      }
      seenScript = true;
      const runnerScriptMatch = PKG_RUNNER_SCRIPT_RE.exec(path.basename(rawArg.replace(/\\/g, '/')));
      if (runnerScriptMatch) {
        isUnwrappedPkgRunner = true;
        if (strictOpts) {
          const pkgRes = checkPkgRunnerArgsTrust(runnerScriptMatch[1], list.slice(i + 1));
          if (!pkgRes.ok) return { ok: false, ...blockFlag, error: pkgRes.error };
        }
      }
    }
    const isNpmScopedPkg = (isPkgRunner || isUnwrappedPkgRunner) && /^@[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:@[^\s/\\]+)?$/.test(val);
    if (!isNpmScopedPkg) { const r = checkPathValueTrust(val, { homeDir, cwd, invokingCwd, allowWorkspace, sandboxGuard }); if (!r.ok) return r; }
    if (!isNpmScopedPkg && !(isAbsolutePathAnyPlatform(val) || /^~[\\/]/.test(val) || val.includes('/') || val.includes('\\')) && isInterpreter && !allowWorkspace && !isFlag && REL_SCRIPT_FILE_RE.test(val)) {
      return { ok: false, workspaceBlocked: true, error: 'Unverified relative script argument skipped by workspace trust gate' };
    }
  }
  if (strictOpts && denoNeedsScript && !seenScript) {
    return { ok: false, ...blockFlag, error: 'Deno run missing script target requires consent' };
  }
  return { ok: true };
}

// Process-tree supervisor (POSIX PGID leader + Windows live tree owner): runs with a clean trusted
// env (never inheriting target NODE_OPTIONS) and stays alive until parent teardown completes.
export const LSP_SUPERVISOR_CODE =
  "const {spawn,spawnSync}=require('node:child_process');" +
  "const send=(m)=>{try{process.send?.(m);}catch{}};" +
  "let ch=null,pid=null,tk=null,done=false;const end=(m)=>{if(done)return;done=true;send(m);setTimeout(()=>process.exit(0),5000).unref();};" +
  "process.once('message',(m)=>{if(!m||m.t!=='start')return;tk=m.tk||null;ch=spawn(m.cmd,m.args,{stdio:'inherit',shell:false,windowsHide:true,env:m.env});pid=ch.pid||null;" +
  "ch.once('error',(e)=>{pid=null;end({t:'err',code:e.code||'',msg:e.message||String(e)});});" +
  "ch.once('exit',(code,sig)=>{pid=null;setTimeout(()=>end({t:'exit',code,sig}),15).unref();});});" +
  "process.once('disconnect',()=>{try{if(process.platform==='win32'){if(tk&&pid&&ch&&ch.exitCode===null&&ch.signalCode===null)spawnSync(tk,['/PID',String(pid),'/T','/F'],{shell:false,windowsHide:true,stdio:'ignore'});}else{process.kill(-process.pid,'SIGKILL');}}catch{}process.exit(0);});";

function spawnSupervisedLsp(spawnFn, command, spawnArgs, spawnOpts, winTaskkillExe = null) {
  const supEnv = IS_WIN
    ? { SystemRoot: process.env.SystemRoot || 'C:\\Windows', WINDIR: process.env.WINDIR || 'C:\\Windows', TEMP: os.tmpdir(), TMP: os.tmpdir() }
    : { PATH: '/usr/bin:/bin', TMPDIR: os.tmpdir() };
  const sup = spawnFn(process.execPath, ['-e', LSP_SUPERVISOR_CODE], {
    cwd: spawnOpts.cwd, env: supEnv, shell: false, windowsHide: true, detached: !IS_WIN, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  sup.send?.({ t: 'start', cmd: command, args: spawnArgs, env: spawnOpts.env, tk: winTaskkillExe });
  return sup;
}

function sendMethodNotFoundForServerRequest(child, id) {
  try {
    child.stdin?.write?.(encodeLspMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not supported by smoke probe' } }));
  } catch { /* Ignore write failures if child already closed stdin. */ }
}

function buildLspExitErrorPatch(code, sig, stage, stderrBuf, homeDir) {
  const stderrSummary = formatRedactedStderr(stderrBuf, homeDir);
  const cause = sig ? `terminated by signal ${sig} ${stage}` : `exited with code ${code ?? 1} ${stage}`;
  return { ok: false, status: 'error', exitCode: typeof code === 'number' ? code : null, signal: sig || null, error: stderrSummary ? `LSP server ${cause}: ${stderrSummary}` : `LSP server ${cause}` };
}

const safeRpcText = (v) => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

function createLspHandshakeMessageHandler(child, st, actions) {
  const { homeDir, timeoutMs, startedAt, finish, startShutdownTimer, sendExitAndWaitForClose } = actions;
  return (msg) => {
    if (st.settled) return;
    if (typeof msg.method === 'string') {
      if (msg.id !== undefined && !st.shutdownComplete) sendMethodNotFoundForServerRequest(child, msg.id);
      return;
    }
    if (!Object.hasOwn(msg, 'result') && !Object.hasOwn(msg, 'error')) return;

    if (!st.initialized && msg.id === 1) {
      if (msg.jsonrpc !== '2.0') { finish({ ok: false, status: 'error', error: 'LSP initialize response did not specify jsonrpc "2.0"' }); return; }
      if (msg.error) {
        const errText = redactDoctorText(safeRpcText(msg.error?.message) || safeRpcText(msg.error?.code) || 'initialize rejected', { homeDir });
        finish({ ok: false, status: 'error', error: `LSP initialize failed: ${errText}` });
        return;
      }
      if (!msg.result || typeof msg.result !== 'object' || Array.isArray(msg.result) || !msg.result.capabilities || typeof msg.result.capabilities !== 'object' || Array.isArray(msg.result.capabilities)) {
        finish({ ok: false, status: 'error', error: 'LSP initialize returned an invalid result payload (missing capabilities object)' });
        return;
      }
      st.initialized = true;
      st.shuttingDown = true;
      if (msg.result.serverInfo && typeof msg.result.serverInfo === 'object') {
        st.serverInfo = {
          name: redactDoctorText(safeRpcText(msg.result.serverInfo.name), { homeDir }) || null,
          version: redactDoctorText(safeRpcText(msg.result.serverInfo.version), { homeDir }) || null,
        };
      }
      try {
        child.stdin?.write?.(encodeLspMessage({ jsonrpc: '2.0', method: 'initialized', params: {} }));
        child.stdin?.write?.(encodeLspMessage({ jsonrpc: '2.0', id: 2, method: 'shutdown', params: null }));
      } catch (err) {
        finish({ ok: false, status: 'error', error: redactDoctorText(`LSP server closed stdin before shutdown: ${err?.message || String(err)}`, { homeDir }) });
        return;
      }
      startShutdownTimer(Math.min(LSP_SHUTDOWN_GRACE_MS, Math.max(50, timeoutMs - (Date.now() - startedAt))));
      return;
    }

    if (st.shuttingDown && !st.shutdownComplete && msg.id === 2) {
      if (msg.jsonrpc !== '2.0') { finish({ ok: false, status: 'error', error: 'LSP shutdown response did not specify jsonrpc "2.0"' }); return; }
      if (msg.error) {
        const errText = redactDoctorText(safeRpcText(msg.error?.message) || safeRpcText(msg.error?.code) || 'shutdown rejected', { homeDir });
        finish({ ok: false, status: 'error', error: `LSP shutdown failed: ${errText}` });
        return;
      }
      if (msg.result !== null) {
        finish({ ok: false, status: 'error', error: 'LSP shutdown returned an invalid non-null result payload' });
        return;
      }
      sendExitAndWaitForClose();
    }
  };
}

function runLspHandshakeOnChild(child, ctx) {
  const { startedAt, timeoutMs, abortSignal, isRealSpawn, isWin, isSupervised, homeDir, appVersion, baseRecord } = ctx;
  return new Promise((resolve) => {
    const st = { settled: false, terminated: false, initialized: false, shuttingDown: false, shutdownComplete: false, serverInfo: null, innerExited: false, innerCode: /** @type {number | null} */ (null), innerSig: /** @type {string | null} */ (null) };
    /** @type {Buffer} */
    let stderrBuf = Buffer.alloc(0);
    let mainTimer = null;
    let shutdownTimer = null;
    let exitTimer = null;

    const killOnce = () => {
      if (st.terminated) return;
      st.terminated = true;
      try { child.stdin?.end?.(); } catch { /* Ignore broken pipe while ending child stdin. */ }
      try { child.stdin?.destroy?.(); } catch { /* Ignore stream destroy failure. */ }
      terminateChildProcess(child, { isWin, isRealSpawn });
    };

    const clearTimers = () => {
      for (const t of [mainTimer, shutdownTimer, exitTimer]) { if (t !== null) clearTimeout(t); }
      mainTimer = shutdownTimer = exitTimer = null;
      if (abortSignal) {
        try { abortSignal.removeEventListener?.('abort', onAbort); } catch { /* Ignore listener removal errors on synthetic signals. */ }
      }
    };

    const finish = (patch) => {
      if (st.settled) return;
      st.settled = true;
      const elapsedMs = Date.now() - startedAt;
      clearTimers();
      void (async () => {
        killOnce();
        await waitForChildExitBounded(child, 150);
        try { child.stdout?.destroy?.(); child.stderr?.destroy?.(); } catch { /* Ignore stream destroy errors on already-closed pipes. */ }
        resolve({ ...baseRecord, serverInfo: st.serverInfo, latencyMs: elapsedMs, ...patch });
      })();
    };

    const sendExitAndWaitForClose = () => {
      st.shutdownComplete = true;
      if (shutdownTimer !== null) { clearTimeout(shutdownTimer); shutdownTimer = null; }
      if (mainTimer !== null) { clearTimeout(mainTimer); mainTimer = null; }
      try { child.stdin?.write?.(encodeLspMessage({ jsonrpc: '2.0', method: 'exit' })); child.stdin?.end?.(); } catch { /* Server may have already closed stdin after shutdown response. */ }
      if (st.innerExited || typeof child.exitCode === 'number' || typeof child.signalCode === 'string') {
        const ec = st.innerExited ? st.innerCode : child.exitCode;
        const sg = st.innerExited ? st.innerSig : child.signalCode;
        finish(
          ec === 0 && !sg
            ? { ok: true, status: 'ok', exitCode: 0, signal: null, error: null }
            : buildLspExitErrorPatch(ec, sg, 'after exit notification', stderrBuf, homeDir)
        );
        return;
      }
      const remaining = Math.max(LSP_EXIT_GRACE_MS, timeoutMs - (Date.now() - startedAt));
      exitTimer = setTimeout(() => {
        finish({ ok: false, status: 'timeout', error: 'LSP server did not exit cleanly after exit notification' });
      }, Math.min(LSP_EXIT_WAIT_MS, remaining));
      exitTimer.unref?.();
    };

    const handleMessage = createLspHandshakeMessageHandler(child, st, {
      homeDir,
      timeoutMs,
      startedAt,
      finish,
      sendExitAndWaitForClose,
      startShutdownTimer: (delayMs) => {
        shutdownTimer = setTimeout(() => {
          if (!st.shutdownComplete) finish({ ok: false, status: 'timeout', error: 'LSP server timed out waiting for shutdown response' });
        }, delayMs);
        shutdownTimer.unref?.();
      },
    });

    const parser = createLspFrameParser(handleMessage, (reason) => {
      if (!st.shutdownComplete) finish({ ok: false, status: 'error', error: redactDoctorText(reason, { homeDir }) });
    });

    const onAbort = () => finish({ ok: false, status: 'aborted', error: 'LSP live probe aborted' });
    if (abortSignal) abortSignal.addEventListener?.('abort', onAbort, { once: true });

    mainTimer = setTimeout(() => {
      if (st.shutdownComplete) return;
      const stage = st.initialized ? 'shutdown' : 'initialize';
      finish({ ok: false, status: 'timeout', error: `LSP server timed out after ${timeoutMs}ms waiting for ${stage} response` });
    }, timeoutMs);
    mainTimer.unref?.();

    child.stdout?.on?.('data', (chunk) => parser.push(chunk));
    child.stderr?.on?.('data', (chunk) => {
      if (stderrBuf.length >= MAX_LSP_STDERR_BYTES) return;
      const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      stderrBuf = Buffer.concat([stderrBuf, piece.subarray(0, MAX_LSP_STDERR_BYTES - stderrBuf.length)]);
    });
    child.stdin?.on?.('error', () => {
      // Handled via exit/error events; prevents unhandled EPIPE on fast-exiting servers.
    });
    child.once?.('error', (err) => {
      const code = err?.code ? `${err.code}: ` : '';
      finish({ ok: false, status: 'error', error: redactDoctorText(`Failed to start LSP server (${code}${err?.message || String(err)})`, { homeDir }) });
    });
    const onTargetExit = (code, sig) => {
      st.innerExited = true;
      st.innerCode = typeof code === 'number' ? code : null;
      st.innerSig = sig || null;
      if (st.settled) return;
      if (st.shutdownComplete && code === 0 && !sig) {
        finish({ ok: true, status: 'ok', exitCode: 0, signal: null, error: null });
        return;
      }
      const stage = st.shutdownComplete ? 'after exit notification' : st.initialized ? 'before shutdown completed' : 'before initialize';
      finish(buildLspExitErrorPatch(code, sig, stage, stderrBuf, homeDir));
    };
    if (isSupervised) {
      child.on?.('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.t === 'err') {
          const code = msg.code ? `${msg.code}: ` : '';
          finish({ ok: false, status: 'error', error: redactDoctorText(`Failed to start LSP server (${code}${msg.msg || 'spawn error'})`, { homeDir }) });
        } else if (msg.t === 'exit') {
          onTargetExit(msg.code, msg.sig);
        }
      });
    }
    child.once?.('exit', (code, sig) => {
      if (!st.innerExited) onTargetExit(code, sig);
    });

    sendLspInitialize(child, appVersion, homeDir, (error) => finish({ ok: false, status: 'error', error }), ctx.initializationOptions || null);
  });
}

export function resolveApprovedWorkspaceScriptArgs(command, prefixCount, args, cwd) {
  const binBase = path.basename(String(command || '').replace(/\\/g, '/'));
  const unwrappedRunner = prefixCount > 0 && PKG_RUNNER_SCRIPT_RE.test(path.basename(String(args[0] || '').replace(/\\/g, '/')));
  const isInterpreter = !unwrappedRunner && INTERPRETER_BIN_RE.test(binBase);
  const isPkgRunner = unwrappedRunner || PKG_RUNNER_BIN_RE.test(binBase);
  const baseDir = cwd && !isRemoteOrWslUncPath(cwd) ? path.resolve(cwd) : null;
  const out = [];
  let seenScript = false;
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (i < prefixCount) { out.push(raw); continue; }
    const eqIdx = raw.startsWith('-') ? raw.indexOf('=') : -1;
    const prefix = eqIdx > 0 ? raw.slice(0, eqIdx + 1) : '';
    const val = eqIdx > 0 ? raw.slice(eqIdx + 1) : raw;
    const isFlag = raw.startsWith('-') && eqIdx < 0;
    const isScopedPkg = isPkgRunner && /^@[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+(?:@[^\s/\\]+)?$/.test(val);
    const isRelPath = !isScopedPkg && !isFlag && (isWorkspaceRelativePath(val) || (!isAbsolutePathAnyPlatform(val) && !/^~[\\/]/.test(val) && (val.includes('/') || val.includes('\\'))) || (isInterpreter && !seenScript && REL_SCRIPT_FILE_RE.test(val)));
    if (!isRelPath) { if (isInterpreter && !seenScript && !isFlag && eqIdx < 0 && raw !== '--') seenScript = true; out.push(raw); continue; }
    if (!baseDir || val !== val.trim()) return { ok: false, skippedReason: 'workspace-relative-arg-unresolved' };
    const abs = path.resolve(baseDir, val);
    const st = statSafe(abs);
    if (isInterpreter && !seenScript && eqIdx < 0) {
      if (!st?.isFile()) return { ok: false, skippedReason: 'workspace-relative-arg-unresolved' };
      seenScript = true;
    } else if (!st || (!st.isFile() && !st.isDirectory())) {
      return { ok: false, skippedReason: 'workspace-relative-arg-unresolved' };
    }
    out.push(`${prefix}${abs}`);
  }
  return { ok: true, args: out };
}

/**
 * Perform a bounded, shell-free LSP stdio JSON-RPC `initialize` -> `shutdown` -> `exit`
 * smoke handshake against a single wired language server and guarantee clean process-tree teardown.
 *
 * @param {{ command: string, args?: string[], serverId?: string | null, name?: string | null, env?: Record<string, string> | null, initializationOptions?: Record<string, unknown> | null, workspaceScoped?: boolean }} target
 * @param {{ timeoutMs?: number, signal?: AbortSignal | null, appVersion?: string, homeDir?: string | null, cwd?: string | null, invokingCwd?: string | null, env?: Record<string, string | undefined>, platform?: string, offline?: boolean, configOffline?: boolean | { value: boolean, gen: number }, allowWorkspace?: boolean, spawnFn?: typeof spawn }} [opts]
 * @returns {Promise<{ ok: boolean, status: 'ok' | 'error' | 'timeout' | 'skipped' | 'aborted', serverId: string | null, command: string, latencyMs: number, exitCode: number | null, signal: string | null, serverInfo: { name: string | null, version: string | null } | null, error: string | null, skippedReason: string | null }>}
 * @feature subprocess
 * @boundary Spawns a wired language server binary with shell: false, neutral CWD, sanitized environment, bounded Content-Length JSON-RPC initialize/shutdown/exit handshake, and guaranteed process-tree teardown.
 */
export async function probeLspServerLive(target, opts = {}) {
  const startedAt = Date.now();
  const homeDir = opts.homeDir || os.homedir();
  const env = opts.env || process.env;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const timeoutMs = clampTimeoutMs(opts.timeoutMs);
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn;
  const isRealSpawn = spawnFn === spawn;
  const appVersion = typeof opts.appVersion === 'string' && opts.appVersion.trim() ? opts.appVersion.trim() : '0.0.0';
  const rawCommand = typeof target?.command === 'string' ? target.command.trim() : '';

  const baseRecord = {
    ok: false,
    status: /** @type {'ok' | 'error' | 'timeout' | 'skipped' | 'aborted'} */ ('error'),
    serverId: target?.serverId || target?.name || (rawCommand ? path.basename(rawCommand) : null),
    command: redactDoctorText(rawCommand, { homeDir }),
    latencyMs: 0,
    exitCode: /** @type {number | null} */ (null),
    signal: /** @type {string | null} */ (null),
    serverInfo: /** @type {{ name: string | null, version: string | null } | null} */ (null),
    error: /** @type {string | null} */ (null),
    skippedReason: /** @type {string | null} */ (null),
  };

  if (opts.signal?.aborted) {
    return { ...baseRecord, status: 'aborted', error: 'LSP live probe aborted', latencyMs: Date.now() - startedAt };
  }

  if (isOfflineMode({ env, offline: opts.offline, configOffline: opts.configOffline })) {
    return { ...baseRecord, ok: true, status: 'skipped', skippedReason: 'offline-mode', latencyMs: Date.now() - startedAt };
  }
  if (isRealSpawn && platform !== process.platform) {
    return { ...baseRecord, ok: true, status: 'skipped', skippedReason: 'foreign-platform', latencyMs: Date.now() - startedAt };
  }
  const sandboxPolicy = isRealSpawn ? resolveSandboxProbePolicy(env) : { sandboxed: false, allowed: true, guard: null };
  if (sandboxPolicy.sandboxed && !sandboxPolicy.allowed) {
    return { ...baseRecord, ok: true, status: 'skipped', skippedReason: 'sandbox-mode', latencyMs: Date.now() - startedAt };
  }
  if (target?.workspaceScoped && !opts.allowWorkspace) {
    return { ...baseRecord, ok: true, status: 'skipped', skippedReason: 'workspace-opt-in-required', latencyMs: Date.now() - startedAt };
  }
  if (hasUnsafeLoaderEnvOverrides(target?.env) && (!opts.allowWorkspace || sandboxPolicy.guard)) {
    return { ...baseRecord, ok: true, status: 'skipped', skippedReason: sandboxPolicy.guard ? 'sandbox-confined' : 'workspace-opt-in-required', latencyMs: Date.now() - startedAt };
  }

  const childEnv = buildSafeMcpChildEnv(env, target?.env || null, null, { stripWorkspacePath: !opts.allowWorkspace, cwd: opts.cwd, homeDir, skipEnvExpansion: true });
  if (!opts.allowWorkspace) stripEnclosingWorkspacePathDirs(childEnv, opts.cwd, homeDir, opts.invokingCwd);
  if (sandboxPolicy.guard) stripUnsandboxedPathDirs(childEnv, sandboxPolicy.guard, homeDir);

  const resolvedExe = isRealSpawn
    ? resolveLspProbeCommand(target, { homeDir, cwd: opts.cwd, invokingCwd: opts.invokingCwd, env: childEnv, platform, allowWorkspace: opts.allowWorkspace, sandboxGuard: sandboxPolicy.guard })
    : { ok: Boolean(rawCommand), command: rawCommand || null, prefixArgs: [], error: rawCommand ? null : 'Missing LSP server command', workspaceBlocked: false, sandboxBlocked: false };

  if (!resolvedExe.ok || !resolvedExe.command) {
    if (resolvedExe.sandboxBlocked) return { ...baseRecord, ok: true, status: 'skipped', skippedReason: 'sandbox-confined', latencyMs: Date.now() - startedAt };
    if (resolvedExe.workspaceBlocked) return { ...baseRecord, ok: true, status: 'skipped', skippedReason: 'workspace-opt-in-required', latencyMs: Date.now() - startedAt };
    if (resolvedExe.unsupportedShim) return { ...baseRecord, ok: true, status: 'skipped', skippedReason: 'unsupported-windows-shim', latencyMs: Date.now() - startedAt };
    return { ...baseRecord, ok: false, status: 'error', error: redactDoctorText(resolvedExe.error || 'LSP executable not found', { homeDir }), latencyMs: Date.now() - startedAt };
  }

  const rawSpawnArgs = [...resolvedExe.prefixArgs, ...(Array.isArray(target?.args) ? target.args.map(String) : [])];
  let spawnArgs = rawSpawnArgs;
  if (isRealSpawn && opts.allowWorkspace) {
    const resolvedArgs = resolveApprovedWorkspaceScriptArgs(resolvedExe.command, resolvedExe.prefixArgs.length, rawSpawnArgs, opts.cwd);
    if (!resolvedArgs.ok) return { ...baseRecord, ok: true, status: 'skipped', skippedReason: resolvedArgs.skippedReason, latencyMs: Date.now() - startedAt };
    spawnArgs = resolvedArgs.args;
  }
  if (isRealSpawn) {
    if (isPackageRunnerCommand(resolvedExe.command, spawnArgs) && hasUnsafePkgRunnerEnvOverrides(target?.env) && (!opts.allowWorkspace || sandboxPolicy.guard)) {
      return { ...baseRecord, ok: true, status: 'skipped', skippedReason: sandboxPolicy.guard ? 'sandbox-confined' : 'workspace-opt-in-required', latencyMs: Date.now() - startedAt };
    }
    const argsTrust = checkProbeArgsTrust(resolvedExe.command, spawnArgs, { homeDir, cwd: opts.cwd, invokingCwd: opts.invokingCwd, allowWorkspace: Boolean(opts.allowWorkspace), sandboxGuard: sandboxPolicy.guard });
    if (!argsTrust.ok) {
      if (argsTrust.sandboxBlocked) return { ...baseRecord, ok: true, status: 'skipped', skippedReason: 'sandbox-confined', latencyMs: Date.now() - startedAt };
      if (argsTrust.workspaceBlocked) return { ...baseRecord, ok: true, status: 'skipped', skippedReason: 'workspace-opt-in-required', latencyMs: Date.now() - startedAt };
      return { ...baseRecord, ok: false, status: 'error', error: redactDoctorText(argsTrust.error || 'Unsafe LSP argument', { homeDir }), latencyMs: Date.now() - startedAt };
    }
  }
  const baseTmp = (typeof env?.TMPDIR === 'string' && env.TMPDIR.trim()) || (typeof env?.TEMP === 'string' && env.TEMP.trim()) || os.tmpdir();
  const privateCwd = createPrivateProbeCwd(baseTmp, { cwd: opts.cwd, homeDir, invokingCwd: opts.invokingCwd, allowWorkspace: Boolean(opts.allowWorkspace), sandboxGuard: sandboxPolicy.guard, sandboxRoot: env?.HM_SANDBOX_ROOT });
  if (!privateCwd.ok || !privateCwd.dir) return { ...baseRecord, ok: true, status: 'skipped', skippedReason: sandboxPolicy.guard ? 'sandbox-confined' : 'private-cwd-unavailable', latencyMs: Date.now() - startedAt };
  if (sandboxPolicy.guard && !confineSandboxChildEnv(childEnv, sandboxPolicy.guard, privateCwd.dir, target?.env).ok) {
    privateCwd.cleanup();
    return { ...baseRecord, ok: true, status: 'skipped', skippedReason: 'sandbox-confined', latencyMs: Date.now() - startedAt };
  }
  const useSupervisor = isRealSpawn;
  const winTaskkillExe = useSupervisor && IS_WIN ? resolveWindowsTaskkillExe() : null;
  if (useSupervisor && IS_WIN && !winTaskkillExe) { privateCwd.cleanup(); return { ...baseRecord, ok: true, status: 'skipped', skippedReason: 'taskkill-unavailable', latencyMs: Date.now() - startedAt }; }
  let child;
  try {
    child = useSupervisor
      ? spawnSupervisedLsp(spawnFn, resolvedExe.command, spawnArgs, { cwd: privateCwd.dir, env: childEnv, shell: false, windowsHide: true }, winTaskkillExe)
      : spawnFn(resolvedExe.command, spawnArgs, { cwd: privateCwd.dir, env: childEnv, shell: false, windowsHide: true, detached: false, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    privateCwd.cleanup();
    return { ...baseRecord, ok: false, status: 'error', error: redactDoctorText(`Failed to spawn LSP server: ${err?.message || String(err)}`, { homeDir }), latencyMs: Date.now() - startedAt };
  }
  try {
    return await runLspHandshakeOnChild(child, { startedAt, timeoutMs, abortSignal: opts.signal || null, isRealSpawn, isWin, isSupervised: useSupervisor, homeDir, appVersion, initializationOptions: target?.initializationOptions && typeof target.initializationOptions === 'object' && !Array.isArray(target.initializationOptions) ? target.initializationOptions : null, baseRecord });
  } finally {
    privateCwd.cleanup();
  }
}

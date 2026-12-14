import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { IS_WSL } from '../../platform.js';
import { isWslInteropDir } from '../../inventory-cache.js';
import {
  visibleLength,
  asciiSafe,
  asciiFold,
  asciiFinalFor,
  isAsciiMode,
} from '../../ansi.js';
import { terminateChildProcess } from '../../subprocess.js';
import { isPathInsideDir } from '../../fs-safe.js';
import { isDumbTerminal, registerForceExitHook } from '../../runtime-lifecycle.js';
import { DEFAULT_REPO_ROOT } from './constants.js';
import { CTRL_CHAR_RE, cleanSingleLine } from './format.js';
import { CliError } from './errors.js';
import { createAbortError, throwIfAborted } from './signals.js';
import { isNoInputMode } from './prompts.js';

function getEnvPathString(env, platform) {
  if (!env || typeof env !== 'object') return '';
  if (platform !== 'win32') return String(env.PATH || '');
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  return key ? String(env[key] || '') : '';
}

function splitPagerCommandString(raw) {
  if (typeof raw !== 'string') return null;
  if (CTRL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const tokens = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < trimmed.length && trimmed[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) return null;
  if (hasToken) tokens.push(current);
  if (tokens.length === 0 || !tokens[0]) return null;
  if (tokens.some((t) => CTRL_CHAR_RE.test(t))) return null;
  return tokens;
}

const DISALLOWED_WIN_PAGER_EXT_RE = /\.(?:cmd|bat|ps1|vbs|js|mjs|cjs)$/i;

function isPathInsideAnyRoot(candidatePath, roots, platform) {
  for (const root of roots) {
    if (!root) continue;
    if (isPathInsideDir(candidatePath, root, platform)) return true;
  }
  return false;
}

function safeRealpath(targetPath) {
  try {
    return typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(targetPath) : fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function getPathIdentityKey(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return null;
  try {
    const st = fs.statSync(targetPath, { bigint: true });
    if (st && typeof st.dev === 'bigint' && typeof st.ino === 'bigint' && st.ino !== 0n) {
      return `${st.dev}:${st.ino}`;
    }
  } catch {
    // Missing or inaccessible paths have no inode identity key.
  }
  return null;
}

function isPathInsideBlockedRoots(candidatePath, blocked, platform) {
  if (!candidatePath || !blocked) return false;
  if (isPathInsideAnyRoot(candidatePath, blocked.roots, platform)) return true;
  if (!blocked.identities || blocked.identities.size === 0) return false;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  let cur = candidatePath;
  const seenAncestors = new Set();
  while (cur && !seenAncestors.has(cur)) {
    seenAncestors.add(cur);
    const idKey = getPathIdentityKey(cur);
    if (idKey && blocked.identities.has(idKey)) return true;
    const parent = pathMod.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return false;
}

function findEnclosingGitRoots(startDir, maxDepth = 4096) {
  if (!startDir || typeof startDir !== 'string') return { roots: [], incomplete: false };
  const found = [];
  const visited = new Set();
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < maxDepth; depth++) {
    if (visited.has(cur)) {
      return { roots: found, incomplete: true };
    }
    visited.add(cur);
    const gitMarker = path.join(cur, '.git');
    try {
      const st = fs.lstatSync(gitMarker);
      if (!st.isSymbolicLink() && (st.isDirectory() || st.isFile())) {
        found.push(cur);
      }
    } catch {
      // Absent or unreadable .git marker means this directory is not a git root.
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) {
      return { roots: found, incomplete: false };
    }
    cur = parent;
  }
  return { roots: found, incomplete: true };
}

function getBlockedPagerRoots(cwd, repoRoot, maxGitDepth = 4096) {
  const roots = new Set();
  const identities = new Set();
  let incomplete = false;
  const addWithReal = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const abs = path.resolve(raw);
    roots.add(abs);
    const absId = getPathIdentityKey(abs);
    if (absId) identities.add(absId);
    const real = safeRealpath(abs);
    if (real) {
      roots.add(real);
      const realId = getPathIdentityKey(real);
      if (realId) identities.add(realId);
    }
  };
  for (const raw of [cwd, repoRoot]) {
    if (!raw || typeof raw !== 'string') continue;
    const abs = path.resolve(raw);
    addWithReal(abs);
    const lexWalk = findEnclosingGitRoots(abs, maxGitDepth);
    if (lexWalk.incomplete) incomplete = true;
    for (const gitRoot of lexWalk.roots) {
      addWithReal(gitRoot);
    }
    const real = safeRealpath(abs);
    if (real && real !== abs) {
      const realWalk = findEnclosingGitRoots(real, maxGitDepth);
      if (realWalk.incomplete) incomplete = true;
      for (const gitRoot of realWalk.roots) {
        addWithReal(gitRoot);
      }
    }
  }
  return { roots: [...roots], identities, incomplete };
}

function buildSanitizedPagerEnv(env, blocked, platform) {
  const safeEnv = { ...env };
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const pathDelim = platform === 'win32' ? ';' : ':';
  const pathKeys =
    platform === 'win32'
      ? Object.keys(safeEnv).filter((k) => k.toLowerCase() === 'path')
      : Object.prototype.hasOwnProperty.call(safeEnv, 'PATH')
        ? ['PATH']
        : [];

  for (const key of pathKeys) {
    const rawPath = String(safeEnv[key] || '');
    const kept = [];
    for (const entry of rawPath.split(pathDelim)) {
      const cleaned = entry.trim().replace(/^"(.*)"$/, '$1');
      if (!cleaned) continue;
      if (!pathMod.isAbsolute(cleaned)) continue;
      if (isPathInsideBlockedRoots(cleaned, blocked, platform)) continue;
      const realDir = safeRealpath(cleaned);
      if (realDir && isPathInsideBlockedRoots(realDir, blocked, platform)) continue;
      kept.push(cleaned);
    }
    safeEnv[key] = kept.join(pathDelim);
  }
  return safeEnv;
}

function resolveSafePagerCwd(blocked, platform, candidates = null, env = process.env) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  /** @type {string[]} */
  let list;
  if (Array.isArray(candidates)) {
    list = candidates;
  } else if (platform === 'win32') {
    const sysRoot = env?.SystemRoot || process.env.SystemRoot || '';
    const homeDir = os.homedir();
    const driveRoot = pathMod.parse(homeDir || sysRoot || 'C:\\').root;
    list = [homeDir, sysRoot, driveRoot].filter(Boolean);
  } else {
    list = [os.homedir(), '/'].filter(Boolean);
  }
  for (const cand of list) {
    if (!cand || typeof cand !== 'string' || CTRL_CHAR_RE.test(cand)) continue;
    if (!pathMod.isAbsolute(cand)) continue;
    if (isPathInsideBlockedRoots(cand, blocked, platform)) continue;
    const real = safeRealpath(cand);
    if (real && isPathInsideBlockedRoots(real, blocked, platform)) continue;
    try {
      const st = fs.statSync(cand);
      if (!st.isDirectory()) continue;
      // On POSIX, never use world-writable directories (such as /tmp or /var/tmp) as pager cwd
      if (platform !== 'win32' && (st.mode & 0o002) !== 0) continue;
      return cand;
    } catch {
      // Skip missing or unreadable candidate pager working directories.
    }
  }
  return null;
}

function isExecutableFileOutsideRoots(candidatePath, blocked, platform) {
  if (!candidatePath || CTRL_CHAR_RE.test(candidatePath)) return false;
  if (isPathInsideBlockedRoots(candidatePath, blocked, platform)) return false;
  if (platform === 'win32' && DISALLOWED_WIN_PAGER_EXT_RE.test(candidatePath)) return false;

  let st;
  try {
    st = fs.statSync(candidatePath);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  if (platform !== 'win32' && (st.mode & 0o111) === 0) return false;

  const real = safeRealpath(candidatePath);
  if (real && isPathInsideBlockedRoots(real, blocked, platform)) return false;
  if (platform === 'win32' && real && DISALLOWED_WIN_PAGER_EXT_RE.test(real)) return false;

  return true;
}

function resolveSafePagerExecutable(rawCmd, env, { platform, cwd, repoRoot, resolveBinary, maxGitDepth, isWsl = IS_WSL }) {
  if (!rawCmd || typeof rawCmd !== 'string' || CTRL_CHAR_RE.test(rawCmd)) return null;
  if (
    rawCmd === '.' ||
    rawCmd === '..' ||
    rawCmd.startsWith('./') ||
    rawCmd.startsWith('.\\') ||
    rawCmd.startsWith('../') ||
    rawCmd.startsWith('..\\')
  ) {
    return null;
  }

  const blocked = getBlockedPagerRoots(cwd, repoRoot, maxGitDepth);
  if (blocked.incomplete) return null;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const hasSep = rawCmd.includes('/') || rawCmd.includes('\\');

  if (hasSep) {
    if (!pathMod.isAbsolute(rawCmd)) return null;
    if (typeof resolveBinary === 'function') {
      const resolved = resolveBinary(rawCmd, env, { platform, cwd, repoRoot });
      if (!resolved || typeof resolved !== 'string' || CTRL_CHAR_RE.test(resolved)) return null;
      if (isPathInsideBlockedRoots(resolved, blocked, platform)) return null;
      return resolved;
    }
    return isExecutableFileOutsideRoots(rawCmd, blocked, platform) ? rawCmd : null;
  }

  if (rawCmd.startsWith('.')) return null;

  if (typeof resolveBinary === 'function') {
    const resolved = resolveBinary(rawCmd, env, { platform, cwd, repoRoot });
    if (!resolved || typeof resolved !== 'string' || CTRL_CHAR_RE.test(resolved)) return null;
    if (isPathInsideBlockedRoots(resolved, blocked, platform)) return null;
    return resolved;
  }

  const pathEnv = getEnvPathString(env, platform);
  const pathDelim = platform === 'win32' ? ';' : ':';
  const dirs = pathEnv
    .split(pathDelim)
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d && !(platform !== 'win32' && isWslInteropDir(d, { isWsl })));

  const candidateNames =
    platform === 'win32'
      ? /\.(?:exe|com)$/i.test(rawCmd)
        ? [rawCmd]
        : [`${rawCmd}.exe`, `${rawCmd}.com`]
      : [rawCmd];

  for (const dir of dirs) {
    if (!pathMod.isAbsolute(dir)) continue;
    if (isPathInsideBlockedRoots(dir, blocked, platform)) continue;
    const realDir = safeRealpath(dir);
    if (realDir && isPathInsideBlockedRoots(realDir, blocked, platform)) continue;
    for (const name of candidateNames) {
      const fullPath = pathMod.join(dir, name);
      if (isExecutableFileOutsideRoots(fullPath, blocked, platform)) {
        return fullPath;
      }
    }
  }
  return null;
}

/**
 * Safely parse and resolve a TTY pager command from `PAGER` (or default `less -FIRX` on POSIX).
 * Rejects empty `PAGER`, control characters, unclosed quotes, and checkout-local executables.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{
 *   platform?: string,
 *   isWsl?: boolean,
 *   cwd?: string,
 *   repoRoot?: string,
 *   maxGitDepth?: number,
 *   resolveBinary?: ((cmd: string, env: Record<string, string | undefined>, ctx: Record<string, unknown>) => string | null) | null,
 * }} [opts]
 * @returns {{ command: string, args: string[] } | null}
 */
export function resolvePagerCommand(env = process.env, opts = {}) {
  const platform = opts.platform || process.platform;
  const cwd = opts.cwd || process.cwd();
  const repoRoot = opts.repoRoot || DEFAULT_REPO_ROOT;
  const maxGitDepth = typeof opts.maxGitDepth === 'number' && opts.maxGitDepth > 0 ? opts.maxGitDepth : 4096;
  const resolveBinary = typeof opts.resolveBinary === 'function' ? opts.resolveBinary : null;

  const hasExplicitPager = Boolean(env && Object.prototype.hasOwnProperty.call(env, 'PAGER') && env.PAGER !== undefined);
  if (hasExplicitPager) {
    const rawPager = String(env.PAGER);
    if (rawPager.trim() === '') return null;
    const tokens = splitPagerCommandString(rawPager);
    if (!tokens) return null;
    const resolvedCmd = resolveSafePagerExecutable(tokens[0], env, { platform, cwd, repoRoot, resolveBinary, maxGitDepth, isWsl: opts.isWsl });
    if (!resolvedCmd) return null;
    return { command: resolvedCmd, args: tokens.slice(1) };
  }

  if (platform === 'win32') return null;
  const defaultLess = resolveSafePagerExecutable('less', env, { platform, cwd, repoRoot, resolveBinary, maxGitDepth, isWsl: opts.isWsl });
  return defaultLess ? { command: defaultLess, args: ['-FIRX'] } : null;
}

function exceedsDisplayedRowThreshold(text, columns = 80, threshold = 22) {
  if (!text) return false;
  let end = text.length;
  if (end > 0 && text.charCodeAt(end - 1) === 0x0a) {
    end -= 1;
    if (end > 0 && text.charCodeAt(end - 1) === 0x0d) {
      end -= 1;
    }
  }
  if (end === 0) return 1 > threshold;
  const width = typeof columns === 'number' && Number.isFinite(columns) && columns > 0 ? Math.floor(columns) : 80;
  let totalRows = 0;
  let pos = 0;
  while (true) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1 || nl > end) nl = end;
    const lineEnd = nl > pos && text.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
    const line = text.slice(pos, lineEnd);
    const vis = visibleLength(line);
    totalRows += vis > width ? Math.ceil(vis / width) : 1;
    if (totalRows > threshold) return true;
    if (nl >= end) break;
    pos = nl + 1;
  }
  return false;
}

/**
 * @feature subprocess
 * @boundary Runs System32 taskkill.exe with shell: false to terminate a pager process tree on Windows.
 */
function killWindowsProcessTree(pid, env) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const sysRoot = env?.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
  const taskkillExe = path.win32.join(sysRoot, 'System32', 'taskkill.exe');
  terminateChildProcess({ pid }, { isWin: true, sync: true, timeoutMs: 3000, resolveWindowsTaskkillExe: () => taskkillExe });
}

function shouldBypassPager(ctx, env, stdout) {
  const jsonMode = Boolean(ctx?.jsonMode || ctx?.flags?.has?.('--json'));
  const plainMode = Boolean(ctx?.plainMode || ctx?.flags?.has?.('--plain'));
  const quietMode = Boolean(ctx?.quietMode || ctx?.flags?.has?.('-q') || ctx?.flags?.has?.('--quiet'));
  const noPager = Boolean(ctx?.noPager || ctx?.flags?.has?.('--no-pager'));
  const noInput = Boolean(ctx?.noInput || ctx?.flags?.has?.('--no-input') || isNoInputMode());
  const explicitEmptyPager = Boolean(
    env && Object.prototype.hasOwnProperty.call(env, 'PAGER') && env.PAGER !== undefined && String(env.PAGER).trim() === ''
  );
  return !stdout?.isTTY || jsonMode || plainMode || quietMode || noPager || noInput || isDumbTerminal(env, stdout) || explicitEmptyPager;
}

function detachSignalTarget(signalTarget, ev, fn) {
  if (!signalTarget || !fn) return;
  if (typeof signalTarget.off === 'function') {
    signalTarget.off(ev, fn);
  } else if (typeof signalTarget.removeListener === 'function') {
    signalTarget.removeListener(ev, fn);
  }
}

function createPagerLifecycle({ signal, signalTarget, hasCustomSignalTarget, safeEnv, killTreeFn, stdout, directOutput, resolve, reject }) {
  let settled = false;
  let spawned = false;
  let childExited = false;
  let localCancelled = false;
  /** @type {number | null} */
  let localCancelExitCode = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let killTimer = null;
  /** @type {(() => void) | null} */
  let unregisterForceExit = null;
  /** @type {any} */
  let child = null;

  const terminateChild = (force = false) => {
    if (!child || childExited) return;
    if (killTreeFn && Number.isInteger(child.pid) && child.pid > 0) {
      try {
        killTreeFn(child.pid, safeEnv);
      } catch {
        // Best-effort tree kill; fall through to direct child.kill().
      }
    }
    try {
      child.kill(force ? 'SIGKILL' : 'SIGTERM');
    } catch {
      try {
        child.kill();
      } catch {
        // Child may have already exited before signal delivery.
      }
    }
    if (!force && !killTimer) {
      killTimer = setTimeout(() => {
        terminateChild(true);
      }, 500);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    }
  };

  const onAbort = () => terminateChild(false);
  const onLocalSigint = () => {
    localCancelled = true;
    localCancelExitCode = 130;
    if (!hasCustomSignalTarget) process.exitCode = 130;
    terminateChild(false);
  };
  const onLocalSigterm = () => {
    localCancelled = true;
    localCancelExitCode = 143;
    if (!hasCustomSignalTarget) process.exitCode = 143;
    terminateChild(false);
  };

  const cleanup = () => {
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    } else {
      detachSignalTarget(signalTarget, 'SIGINT', onLocalSigint);
      detachSignalTarget(signalTarget, 'SIGTERM', onLocalSigterm);
    }
    if (unregisterForceExit) {
      unregisterForceExit();
      unregisterForceExit = null;
    }
  };

  return {
    setChild(c) { child = c; },
    markSpawned() { spawned = true; },
    markExited() { childExited = true; },
    isSpawned: () => spawned,
    isSettled: () => settled,
    isCancelled: () => Boolean(signal?.aborted || localCancelled),
    bindSignals() {
      unregisterForceExit = registerForceExitHook(() => terminateChild(true));
      if (signal) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      } else if (signalTarget && typeof signalTarget.on === 'function') {
        signalTarget.on('SIGINT', onLocalSigint);
        signalTarget.on('SIGTERM', onLocalSigterm);
      }
    },
    finish(result) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    },
    fallbackToStdout() {
      if (settled) return;
      settled = true;
      cleanup();
      stdout.write(directOutput);
      resolve({ paged: false, fallback: true });
    },
    failAbort() {
      if (settled) return;
      settled = true;
      cleanup();
      const abortErr = createAbortError(
        localCancelExitCode === 143 ? 'Pager terminated by SIGTERM' : 'Pager aborted'
      );
      if (localCancelExitCode !== null) {
        /** @type {any} */ (abortErr).exitCode = localCancelExitCode;
      }
      reject(abortErr);
    },
    failError(err) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    },
  };
}

function attachPagerChildListeners(child, lifecycle, pager, output, ctx) {
  child.once('spawn', () => lifecycle.markSpawned());
  child.once('exit', () => lifecycle.markExited());

  if (child.stdin) {
    child.stdin.on('error', (err) => {
      const code = err?.code;
      if (code === 'EPIPE' || code === 'EOF' || code === 'ERR_STREAM_DESTROYED' || code === 'ECONNRESET') {
        return;
      }
      ctx?.debugLog?.('pager:stdin-error', { command: pager.command, error: code || err?.message });
    });
  }

  child.once('error', (err) => {
    lifecycle.markExited();
    ctx?.debugLog?.('pager:fallback', { command: pager.command, error: err?.code || err?.message });
    if (lifecycle.isCancelled()) {
      lifecycle.failAbort();
      return;
    }
    if (!lifecycle.isSpawned()) {
      lifecycle.fallbackToStdout();
      return;
    }
    lifecycle.failError(
      new CliError(`Pager "${cleanSingleLine(path.basename(pager.command))}" failed: ${err?.message || 'unknown error'}`, {
        exitCode: 1,
        code: 'PAGER_FAILED',
        hint: 'Check your PAGER setting or re-run with --no-pager.',
      })
    );
  });

  child.once('close', (code, sig) => {
    lifecycle.markExited();
    if (lifecycle.isSettled()) return;
    if (lifecycle.isCancelled()) {
      lifecycle.failAbort();
      return;
    }
    if (code === 0 || sig === 'SIGPIPE' || sig === 'SIGINT' || sig === 'SIGTERM') {
      lifecycle.finish({ paged: true, fallback: false, command: pager.command });
      return;
    }
    if (!lifecycle.isSpawned()) {
      ctx?.debugLog?.('pager:fallback', { command: pager.command, status: code, signal: sig });
      lifecycle.fallbackToStdout();
      return;
    }
    lifecycle.failError(
      new CliError(
        `Pager "${cleanSingleLine(path.basename(pager.command))}" exited with status ${code ?? sig ?? 'unknown'}.`,
        {
          exitCode: 1,
          code: 'PAGER_FAILED',
          hint: 'Check your PAGER setting or re-run with --no-pager.',
        }
      )
    );
  });

  if (child.stdin) {
    try {
      // The child's stdin bypasses the stdout filter, so remove the verbatim markers here.
      child.stdin.end(isAsciiMode() ? asciiFold(output) : output);
    } catch {
      // Pager may close stdin immediately on early exit.
    }
  }
}

/**
 * Emit potentially long human-readable text to stdout, optionally paging via a safe async TTY pager
 * (`PAGER` or POSIX `less -FIRX`) with `shell: false`, scrubbed `PATH`/trusted non-world-writable `cwd`,
 * AbortSignal + temporary SIGINT/SIGTERM + force-exit-hook cancellation, and single-shot fallback
 * to direct stdout only on launch failure.
 *
 * @param {string} text
 * @param {{ jsonMode?: boolean, plainMode?: boolean, quietMode?: boolean, noPager?: boolean, noInput?: boolean, flags?: Set<string>, signal?: AbortSignal | null, debugLog?: Function } | null} [ctx]
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   stdout?: { isTTY?: boolean, rows?: number, columns?: number, write: (chunk: string) => unknown },
 *   platform?: string,
 *   isWsl?: boolean,
 *   cwd?: string,
 *   repoRoot?: string,
 *   maxGitDepth?: number,
 *   safeCwdCandidates?: string[],
 *   signalTarget?: { on: Function, off?: Function, removeListener?: Function },
 *   resolvePagerFn?: typeof resolvePagerCommand,
 *   spawnFn?: typeof spawn,
 *   killTreeFn?: ((pid: number, env: Record<string, string | undefined>) => unknown) | null,
 * }} [opts]
 * @returns {Promise<{ paged: boolean, fallback: boolean, command?: string }>}
 * @feature subprocess
 * @boundary Spawns the user pager (PAGER or a default) with shell: false and pipes human-readable output to it.
 */
export async function writePagedOutput(text, ctx = null, opts = {}) {
  // Fold before measuring rows or piping to a pager child: its stdin bypasses the stdout filter (#331).
  const output = asciiSafe(String(text ?? ''));
  const env = opts.env || process.env;
  const stdout = opts.stdout || process.stdout;
  // A stream without the ASCII output filter (an injected `opts.stdout`) gets final text: no verbatim markers.
  const directOutput = asciiFinalFor(stdout, output);
  const signal = ctx?.signal || null;

  // Fast-path eligibility gate BEFORE measuring wrapped rows
  if (shouldBypassPager(ctx, env, stdout)) {
    stdout.write(directOutput);
    return { paged: false, fallback: false };
  }

  const rows = typeof stdout?.rows === 'number' && Number.isFinite(stdout.rows) && stdout.rows > 0 ? stdout.rows : 24;
  const columns =
    typeof stdout?.columns === 'number' && Number.isFinite(stdout.columns) && stdout.columns > 0 ? stdout.columns : 80;
  const threshold = Math.max(1, rows - 2);
  if (!exceedsDisplayedRowThreshold(output, columns, threshold)) {
    stdout.write(directOutput);
    return { paged: false, fallback: false };
  }

  throwIfAborted(signal);

  const platform = opts.platform || process.platform;
  const cwd = opts.cwd || process.cwd();
  const repoRoot = opts.repoRoot || DEFAULT_REPO_ROOT;
  const maxGitDepth = typeof opts.maxGitDepth === 'number' && opts.maxGitDepth > 0 ? opts.maxGitDepth : 4096;
  const blocked = getBlockedPagerRoots(cwd, repoRoot, maxGitDepth);
  if (blocked.incomplete) {
    ctx?.debugLog?.('pager:fallback', { error: 'incomplete git-root walk; failing closed to stdout' });
    stdout.write(directOutput);
    return { paged: false, fallback: true };
  }

  const resolvePagerFn = typeof opts.resolvePagerFn === 'function' ? opts.resolvePagerFn : resolvePagerCommand;
  const pager = resolvePagerFn(env, { platform, cwd, repoRoot, maxGitDepth, ...(typeof opts.isWsl === 'boolean' ? { isWsl: opts.isWsl } : {}) });
  if (!pager) {
    stdout.write(directOutput);
    return { paged: false, fallback: true };
  }

  const safeCwd = resolveSafePagerCwd(blocked, platform, opts.safeCwdCandidates || null, env);
  if (!safeCwd) {
    ctx?.debugLog?.('pager:fallback', { command: pager.command, error: 'no safe non-checkout cwd' });
    stdout.write(directOutput);
    return { paged: false, fallback: true };
  }

  const safeEnv = buildSanitizedPagerEnv(env, blocked, platform);
  const spawnFn = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn;
  const useRealSpawn = spawnFn === spawn;
  const killTreeFn =
    typeof opts.killTreeFn === 'function'
      ? opts.killTreeFn
      : useRealSpawn && platform === 'win32'
        ? killWindowsProcessTree
        : null;
  const signalTarget = opts.signalTarget || process;

  return new Promise((resolve, reject) => {
    const lifecycle = createPagerLifecycle({
      signal,
      signalTarget,
      hasCustomSignalTarget: Boolean(opts.signalTarget),
      safeEnv,
      killTreeFn,
      stdout,
      directOutput,
      resolve,
      reject,
    });
    let child;
    try {
      child = spawnFn(pager.command, pager.args, {
        cwd: safeCwd,
        env: safeEnv,
        stdio: ['pipe', 'inherit', 'inherit'],
        shell: false,
        windowsHide: false,
      });
    } catch (err) {
      ctx?.debugLog?.('pager:fallback', { command: pager.command, error: err?.code || err?.message });
      lifecycle.fallbackToStdout();
      return;
    }
    lifecycle.setChild(child);
    lifecycle.bindSignals();
    attachPagerChildListeners(child, lifecycle, pager, output, ctx);
  });
}

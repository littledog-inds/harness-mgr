// `hm launch <agent>` CLI subcommand (Issue #294)
// Pre-flight checks binary/PATH health, resolves Windows npm shims to Node + script argv,
// validates --cwd and catalog harness, and launches into the active multiplexer (rex/tmux/herdr/wt)
// or asynchronously directly with `shell: false` and cancellation forwarding.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { c, sanitizeText } from '../ansi.js';
import { getEffectiveCatalog } from '../catalog.js';
import { loadConfigReadOnly } from '../config.js';
import {
  collectExcludedCheckoutDirs,
  detectActiveMux,
  isPathInsideExcludedCheckout,
  launchInMux,
  resolveMuxBinary,
  buildSafeMuxPath,
  validateCommandArgv,
} from '../mux/index.js';
import { normalizeExitOutcome, terminateChildProcess } from '../subprocess.js';
import {
  CliError,
  cleanSingleLine,
  findCommandSpec,
  isDryRun,
  registerForceExitHook,
  throwIfAborted,
  throwMissingArgumentError,
} from './shared.js';

const UNSAFE_CTRL_RE = /[\0\r\n\x01-\x1f\x7f]/;
const WIN_BATCH_EXT_RE = /\.(?:cmd|bat)$/i;
const WIN_PS1_EXT_RE = /\.ps1$/i;

/**
 * Dynamically import an internal runtime helper outside the strict `jsconfig.typecheck.json` graph.
 *
 * @param {string} relPath
 * @returns {Promise<any>}
 */
function loadRuntimeModule(relPath) {
  const targetUrl = new URL(relPath, import.meta.url).href;
  return import(targetUrl);
}

/**
 * Format an argv array cleanly for human-readable `--dry-run` output.
 *
 * @param {readonly string[]} argv
 * @returns {string}
 */
export function formatArgvPreview(argv) {
  return argv
    .map((tok) => (/[\s"'\\]/.test(tok) ? JSON.stringify(tok) : tok))
    .join(' ');
}

/**
 * Look up a harness catalog entry by ID or command name (case-insensitive).
 *
 * @param {string} rawAgent
 * @param {readonly any[]} catalog
 * @returns {any | null}
 */
function findCatalogHarness(rawAgent, catalog) {
  const lower = String(rawAgent || '').trim().toLowerCase();
  if (!lower) return null;
  for (const entry of catalog || []) {
    if (!entry || typeof entry.id !== 'string') continue;
    if (entry.id.toLowerCase() === lower) return entry;
    if (Array.isArray(entry.commands) && entry.commands.some((cmd) => String(cmd || '').toLowerCase() === lower)) {
      return entry;
    }
  }
  return null;
}

/**
 * Resolve a Windows `.cmd`/`.bat` candidate into either a trusted `[nodeExecPath, scriptPath]`
 * invocation (when it is a recognized npm Node shim outside the checkout) or reject it cleanly
 * so we never pass a batch file to `spawn(..., { shell: false })` or enable a shell.
 *
 * A Windows `.ps1` candidate is never labeled native: it runs through the trusted System32
 * Windows PowerShell as `-NoProfile -File <script>` (the execution policy of the user stays in
 * force), or is rejected in preflight when that PowerShell is not available.
 *
 * @param {string} candidatePath
 * @param {{ platform?: string, fs?: any, env?: Record<string, string | undefined>, nodeExecPath?: string, powerShellExe?: string | null, excludedDirs?: readonly string[] }} [opts]
 * @returns {Promise<{ ok: boolean, launchCmd: string | null, launchPrefixArgs: string[], resolution: 'native' | 'node-shim' | 'powershell-file', error: string | null }>}
 */
export async function resolveLaunchExecutable(candidatePath, opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const fsOps = opts.fs || fs;

  if (isWin && WIN_PS1_EXT_RE.test(candidatePath)) {
    const excluded = Array.isArray(opts.excludedDirs) ? opts.excludedDirs : [];
    if (isPathInsideExcludedCheckout(candidatePath, excluded, fsOps, true)) {
      return {
        ok: false,
        launchCmd: null,
        launchPrefixArgs: [],
        resolution: 'powershell-file',
        error: `Refusing to launch a PowerShell script inside the current working checkout ("${cleanSingleLine(candidatePath)}").`,
      };
    }
    let psExe = typeof opts.powerShellExe === 'string' ? opts.powerShellExe.trim() : null;
    if (opts.powerShellExe === undefined) {
      const { resolveWindowsPowerShellExe } = await loadRuntimeModule('../updater.js');
      psExe = resolveWindowsPowerShellExe({ platform, env: opts.env, fs: fsOps });
    }
    if (!psExe) {
      return {
        ok: false,
        launchCmd: null,
        launchPrefixArgs: [],
        resolution: 'powershell-file',
        error: `PowerShell script "${cleanSingleLine(candidatePath)}" cannot be launched: trusted Windows PowerShell (System32) was not found.`,
      };
    }
    return {
      ok: true,
      launchCmd: psExe,
      launchPrefixArgs: ['-NoProfile', '-File', candidatePath],
      resolution: 'powershell-file',
      error: null,
    };
  }

  if (!isWin || !WIN_BATCH_EXT_RE.test(candidatePath)) {
    return {
      ok: true,
      launchCmd: candidatePath,
      launchPrefixArgs: [],
      resolution: 'native',
      error: null,
    };
  }

  const { resolveWindowsNpmNodeShim } = await loadRuntimeModule('../updater.js');
  const shimScript = resolveWindowsNpmNodeShim(candidatePath, fsOps);
  if (!shimScript) {
    return {
      ok: false,
      launchCmd: null,
      launchPrefixArgs: [],
      resolution: 'native',
      error: `Windows batch file "${cleanSingleLine(candidatePath)}" is not a recognized npm Node shim and cannot be launched safely with shell: false.`,
    };
  }

  const excludedDirs = Array.isArray(opts.excludedDirs) ? opts.excludedDirs : [];
  if (isPathInsideExcludedCheckout(shimScript, excludedDirs, fsOps, true)) {
    return {
      ok: false,
      launchCmd: null,
      launchPrefixArgs: [],
      resolution: 'node-shim',
      error: `Refusing to launch npm shim targeting a script inside the current working checkout ("${cleanSingleLine(shimScript)}").`,
    };
  }

  let resolvedScript = shimScript;
  try {
    resolvedScript = typeof fsOps.realpathSync?.native === 'function'
      ? fsOps.realpathSync.native(shimScript)
      : fsOps.realpathSync(shimScript);
  } catch { /* fall back to unresolved shimScript path when realpath fails */ }

  const nodeExec = typeof opts.nodeExecPath === 'string' && opts.nodeExecPath.trim()
    ? opts.nodeExecPath.trim()
    : process.execPath;

  return {
    ok: true,
    launchCmd: nodeExec,
    launchPrefixArgs: [resolvedScript],
    resolution: 'node-shim',
    error: null,
  };
}

/**
 * Resolve and pre-flight verify a harness binary on PATH (or via read-only host scan fallback).
 * On Windows, unwraps recognized npm `.cmd`/`.bat` shims into `[node, script]`, runs `.ps1`
 * scripts through trusted PowerShell `-File`, and rejects
 * unsupported batch files during preflight rather than failing at spawn time.
 *
 * @param {any} entry
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   fs?: any,
 *   cwd?: string,
 *   processCwd?: string,
 *   nodeExecPath?: string,
 *   powerShellExe?: string | null,
 *   signal?: AbortSignal | null,
 *   resolveBinary?: (name: string, opts?: Record<string, any>) => string | null,
 *   binaries?: Record<string, string | null>,
 *   scanHostHarnesses?: (opts?: Record<string, any>) => Promise<{ harnesses: any[] }>,
 *   skipHostScan?: boolean,
 *   config?: any,
 * }} [opts]
 * @returns {Promise<{ ok: boolean, binary: string | null, launchCmd: string | null, launchPrefixArgs: string[], resolution: 'native' | 'node-shim' | 'powershell-file', inPath: boolean, command: string | null, reason: string | null }>}
 */
export async function preflightHarnessBinary(entry, opts = {}) {
  const fsOps = opts.fs || fs;
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const excludedDirs = collectExcludedCheckoutDirs(opts, fsOps, isWin);
  const commands = Array.isArray(entry?.commands) ? entry.commands.filter((cmd) => typeof cmd === 'string' && cmd.trim()) : [];

  let batchRejectionReason = null;

  for (const cmdName of commands) {
    // Allow batch discovery here so npm-installed Windows `.cmd` shims are unwrapped or cleanly diagnosed
    const resolved = resolveMuxBinary(cmdName, { ...opts, allowBatch: true });
    if (resolved) {
      let existsOnDisk = true;
      if (!opts.resolveBinary && !opts.binaries) {
        try {
          existsOnDisk = Boolean(fsOps.statSync(resolved)?.isFile());
        } catch {
          existsOnDisk = false;
        }
      }
      if (existsOnDisk) {
        const execInfo = await resolveLaunchExecutable(resolved, {
          platform,
          fs: fsOps,
          env: opts.env,
          nodeExecPath: opts.nodeExecPath,
          powerShellExe: opts.powerShellExe,
          excludedDirs,
        });
        if (execInfo.ok && execInfo.launchCmd) {
          return {
            ok: true,
            binary: resolved,
            launchCmd: execInfo.launchCmd,
            launchPrefixArgs: execInfo.launchPrefixArgs,
            resolution: execInfo.resolution,
            inPath: true,
            command: cmdName,
            reason: null,
          };
        }
        batchRejectionReason = execInfo.error;
      }
    }
  }

  if (opts.skipHostScan !== true && !opts.signal?.aborted) {
    try {
      const scanFn =
        typeof opts.scanHostHarnesses === 'function'
          ? opts.scanHostHarnesses
          : (await loadRuntimeModule('../scanner.js')).scanHostHarnessesFast;
      const readOnlyConfig = opts.config && typeof opts.config === 'object' ? opts.config : loadConfigReadOnly();
      const scanned = await scanFn({
        signal: opts.signal,
        config: readOnlyConfig,
        useCachedInstalledOnly: true,
        skipCacheWrite: true,
      });
      const matched = Array.isArray(scanned?.harnesses)
        ? scanned.harnesses.find((h) => h && h.id === entry.id)
        : null;
      if (matched && matched.installed && typeof matched.activePath === 'string' && matched.activePath.trim()) {
        // Resolve a relative scanner path against the process directory BEFORE the checks, so the
        // checked binary is the one that runs even when `--cwd` moves the child elsewhere.
        const scanPathMod = isWin ? path.win32 : path.posix;
        const rawActivePath = matched.activePath.trim();
        const scanBaseDir =
          typeof opts.processCwd === 'string' && opts.processCwd.trim() ? opts.processCwd.trim() : process.cwd();
        const activePath =
          scanPathMod.isAbsolute(rawActivePath) || path.isAbsolute(rawActivePath)
            ? rawActivePath
            : path.resolve(scanBaseDir, rawActivePath);
        let st = null;
        try {
          st = fsOps.statSync(activePath);
        } catch {
          st = null;
        }
        if (st && st.isFile() && !isPathInsideExcludedCheckout(activePath, excludedDirs, fsOps, isWin)) {
          const execInfo = await resolveLaunchExecutable(activePath, {
            platform,
            fs: fsOps,
            env: opts.env,
            nodeExecPath: opts.nodeExecPath,
            powerShellExe: opts.powerShellExe,
            excludedDirs,
          });
          if (execInfo.ok && execInfo.launchCmd) {
            return {
              ok: true,
              binary: activePath,
              launchCmd: execInfo.launchCmd,
              launchPrefixArgs: execInfo.launchPrefixArgs,
              resolution: execInfo.resolution,
              inPath: Boolean(matched.inPath),
              command: commands[0] || entry.id,
              reason: matched.inPath ? null : 'Installed binary is outside PATH; run `hm doctor` to inspect PATH health.',
            };
          }
          batchRejectionReason = batchRejectionReason || execInfo.error;
        }
      }
    } catch { /* batch shim probe failed; fall through to direct/default resolution */ }
  }

  return {
    ok: false,
    binary: null,
    launchCmd: null,
    launchPrefixArgs: [],
    resolution: 'native',
    inPath: false,
    command: commands[0] || entry.id,
    reason:
      batchRejectionReason ||
      `Harness "${entry.name}" (${entry.id}) is not installed or its binary (${commands.join(', ') || entry.id}) is missing from PATH.`,
  };
}

/**
 * Validate and resolve `--cwd <dir>` (must exist and be a directory).
 *
 * @param {string | null | undefined} rawCwd
 * @param {{ fs?: any, cwd?: string }} [opts]
 * @returns {string}
 */
export function validateLaunchCwd(rawCwd, opts = {}) {
  const fsOps = opts.fs || fs;
  const fallbackCwd = typeof opts.cwd === 'string' && opts.cwd ? opts.cwd : process.cwd();
  if (rawCwd === null || rawCwd === undefined) {
    return fallbackCwd;
  }
  const trimmed = String(rawCwd).trim();
  if (!trimmed || UNSAFE_CTRL_RE.test(String(rawCwd))) {
    throw new CliError('Invalid `--cwd` path: must be a non-empty directory path without control characters.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Example: `hm launch claude --cwd ./my-repo`.',
    });
  }
  // Exact path (trim only detects empty input): a directory name can end in a space
  const resolved = path.resolve(fallbackCwd, String(rawCwd));
  let st = null;
  try {
    st = fsOps.statSync(resolved);
  } catch {
    st = null;
  }
  if (!st) {
    throw new CliError(`Directory not found for \`--cwd\`: "${cleanSingleLine(trimmed)}".`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass an existing directory path to `--cwd <dir>`.',
    });
  }
  if (!st.isDirectory()) {
    throw new CliError(`Path for \`--cwd\` is not a directory: "${cleanSingleLine(trimmed)}".`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass a directory path (not a file) to `--cwd <dir>`.',
    });
  }
  return resolved;
}

/**
 * Spawn an interactive child process asynchronously with `shell: false`, forwarding
 * AbortSignal cancellation so SIGTERM remains responsive while hm waits.
 *
 * While the child runs, Ctrl+C and Ctrl+\ belong to the harness: the terminal sends SIGINT and
 * SIGQUIT to the whole foreground process group, so hm sets aside its own SIGINT listeners (the
 * CLI cancel handler), ignores both signals, and puts the listeners back when the child closes.
 * Only the AbortSignal (SIGTERM) and SIGHUP stop the child.
 *
 * The child stays in hm's own process group (it needs the foreground terminal), so POSIX
 * cancellation never signals a process group. It records the start identity of the child and
 * of each descendant (the same process table as the POSIX handoff supervisor), sends SIGTERM,
 * waits up to `killGraceMs`, then sends SIGKILL only to PIDs whose start identity still
 * matches, so a reused PID is never signaled. During the grace period a force-exit hook does
 * the same verified SIGKILL when a second Ctrl+C makes hm exit at once.
 *
 * @param {string} cmd
 * @param {readonly string[]} args
 * @param {{
 *   cwd: string,
 *   env: Record<string, string | undefined>,
 *   signal?: AbortSignal | null,
 *   platform?: string,
 *   spawn?: typeof spawn,
 *   killGraceMs?: number,
 *   readProcessTable?: () => { procs: Map<number, { ppid: number, startToken: string }>, childrenByParent: Map<number, number[]> },
 *   processKill?: (pid: number, signal: string | number) => any,
 *   registerForceExitHook?: (fn: () => unknown) => (() => void),
 *   signalTarget?: { on: Function, removeListener: Function, rawListeners: Function } | null,
 *   captureTermios?: () => string | null,
 *   restoreTermios?: (saved: string | null) => unknown,
 * }} opts
 * @returns {Promise<{ ok: boolean, code: number, signal: string | null, aborted: boolean, error: string | null }>}
 * @feature subprocess
 * @boundary Spawns the chosen agent CLI interactively with shell: false and forwards AbortSignal cancellation.
 */
export async function runDirectInteractiveSpawn(cmd, args, opts) {
  const abortSignal = opts.signal || null;
  const abortedResult = { ok: false, code: 130, signal: null, aborted: true, error: 'aborted' };
  if (abortSignal?.aborted) {
    return abortedResult;
  }
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const isRealSpawn = spawnFn === spawn;
  const isWin = (opts.platform || process.platform) === 'win32';

  /** @type {(() => any) | null} */
  let readTableFn = typeof opts.readProcessTable === 'function' ? opts.readProcessTable : null;
  // Terminal settings of the inherited TTY: a harness that dies from SIGKILL cannot restore
  // them, so hm saves them before the spawn and puts them back when cancellation escalates.
  /** @type {(() => string | null) | null} */
  let captureTermiosFn = typeof opts.captureTermios === 'function' ? opts.captureTermios : null;
  /** @type {((saved: string | null) => unknown) | null} */
  let restoreTermiosFn = typeof opts.restoreTermios === 'function' ? opts.restoreTermios : null;
  const needRealTermios = isRealSpawn && (!captureTermiosFn || !restoreTermiosFn);
  if ((!readTableFn || needRealTermios) && !isWin) {
    try {
      const handoff = await loadRuntimeModule('../tui/handoff.js');
      if (!readTableFn) readTableFn = () => handoff.readPosixProcessTable();
      if (needRealTermios) {
        const ttyOpts = { isTTY: Boolean(process.stdin.isTTY) };
        captureTermiosFn = captureTermiosFn || (() => handoff.capturePosixTermios(ttyOpts));
        restoreTermiosFn = restoreTermiosFn || ((saved) => handoff.restorePosixTermios(saved, ttyOpts));
      }
    } catch { /* optional termios helpers unavailable; proceed without termios save/restore */ }
    if (abortSignal?.aborted) {
      return abortedResult;
    }
  }
  /** @type {string | null} */
  let savedTermios = null;
  if (!isWin && captureTermiosFn && restoreTermiosFn) {
    try {
      savedTermios = captureTermiosFn() ?? null;
    } catch {
      savedTermios = null;
    }
  }
  let termiosRestored = false;
  const restoreTerminalOnce = () => {
    if (termiosRestored || savedTermios === null || !restoreTermiosFn) return;
    termiosRestored = true;
    try {
      restoreTermiosFn(savedTermios);
    } catch { /* best-effort TTY restore on exit */ }
  };
  const registerHook =
    typeof opts.registerForceExitHook === 'function' ? opts.registerForceExitHook : registerForceExitHook;

  /** @type {any} */
  const signalTarget = opts.signalTarget === undefined ? (isRealSpawn ? process : null) : opts.signalTarget;

  return new Promise((resolve) => {
    let settled = false;
    let child = null;
    /** @type {(() => void) | null} */
    let restoreSignals = null;
    // Give the terminal's interactive signals to the harness for the lifetime of the child
    const shieldInteractiveSignals = () => {
      if (!signalTarget || restoreSignals) return;
      /** @type {Array<[string, Function]>} */
      const added = [];
      /** @type {Function[]} */
      let savedSigint = [];
      const add = (name, fn) => {
        try {
          signalTarget.on(name, fn);
          added.push([name, fn]);
        } catch { /* unsupported signal on this platform */ }
      };
      try {
        savedSigint = [...signalTarget.rawListeners('SIGINT')];
        for (const fn of savedSigint) signalTarget.removeListener('SIGINT', fn);
      } catch {
        savedSigint = [];
      }
      add('SIGINT', () => {});
      if (!isWin) add('SIGQUIT', () => {});
      add('SIGHUP', () => onAbort());
      restoreSignals = () => {
        for (const [name, fn] of added) {
          try {
            signalTarget.removeListener(name, fn);
          } catch { /* best-effort listener cleanup */ }
        }
        for (const fn of savedSigint) {
          try {
            signalTarget.on('SIGINT', fn);
          } catch { /* best-effort SIGINT listener restore */ }
        }
      };
    };
    let childClosed = false;
    let treeCleanup = false;
    let pollTimer = null;
    /** @type {(() => void) | null} */
    let unregisterForceExit = null;
    const killFn = typeof opts.processKill === 'function' ? opts.processKill : process.kill.bind(process);
    const graceMs =
      Number.isFinite(opts.killGraceMs) && Number(opts.killGraceMs) >= 0 ? Number(opts.killGraceMs) : 1500;

    const isAlive = (pid) => {
      try {
        killFn(pid, 0);
        return true;
      } catch (err) {
        return /** @type {any} */ (err)?.code === 'EPERM';
      }
    };

    /** @returns {Map<number, { ppid: number, startToken: string }>} */
    const readProcs = () => {
      try {
        const table = readTableFn ? readTableFn() : null;
        if (table?.procs instanceof Map) return table.procs;
      } catch { /* process table probe failed; treat as empty */ }
      return new Map();
    };

    // POSIX: stop the attached child and its descendants one PID at a time (never `-pgid`,
    // because the child shares hm's process group).
    const terminateTreeGracefully = () => {
      treeCleanup = true;
      const rootPid = child.pid;
      const snapshot = readProcs();
      const rootToken = snapshot.get(rootPid)?.startToken || null;
      /** @type {Map<number, number[]>} */
      const childrenOf = new Map();
      for (const [pid, meta] of snapshot) {
        if (!childrenOf.has(meta.ppid)) childrenOf.set(meta.ppid, []);
        childrenOf.get(meta.ppid)?.push(pid);
      }
      // Descendants with a recorded start identity, parents before children
      /** @type {Array<[number, string]>} */
      const descendants = [];
      const seen = new Set([rootPid]);
      const queue = [rootPid];
      while (queue.length > 0) {
        const cur = /** @type {number} */ (queue.shift());
        for (const kid of childrenOf.get(cur) || []) {
          if (seen.has(kid)) continue;
          seen.add(kid);
          queue.push(kid);
          const token = snapshot.get(kid)?.startToken;
          if (Number.isInteger(kid) && kid > 1 && kid !== process.pid && typeof token === 'string' && token) {
            descendants.push([kid, token]);
          }
        }
      }

      // The attached child is not reaped before `close`, so its PID is not reused while this is true
      const rootRunning = () =>
        !childClosed && typeof child.exitCode !== 'number' && typeof child.signalCode !== 'string';

      // Deepest descendants first, then the attached child
      for (const [pid] of [...descendants].reverse()) {
        try {
          killFn(pid, 'SIGTERM');
        } catch { /* descendant already exited */ }
      }
      try {
        killFn(rootPid, 'SIGTERM');
      } catch { /* child already exited */ }

      // SIGKILL only the PIDs whose start identity still matches a fresh process table
      const killVerifiedSurvivors = () => {
        const procs = readProcs();
        for (const [pid, token] of [...descendants].reverse()) {
          if (procs.get(pid)?.startToken !== token) continue;
          try {
            killFn(pid, 'SIGKILL');
          } catch { /* descendant already exited */ }
        }
        const rootNow = procs.get(rootPid)?.startToken || null;
        if (rootRunning() && (!rootToken || !rootNow || rootNow === rootToken)) {
          try {
            killFn(rootPid, 'SIGKILL');
          } catch { /* child already exited */ }
        }
        // The killed processes had no chance to reset raw mode, echo, or the line discipline
        restoreTerminalOnce();
      };

      // A second Ctrl+C exits hm at once: the hook still cleans up the verified survivors
      try {
        unregisterForceExit = registerHook(killVerifiedSurvivors);
      } catch {
        unregisterForceExit = null;
      }

      const deadline = Date.now() + graceMs;
      const poll = () => {
        pollTimer = null;
        const anyAlive = rootRunning() || descendants.some(([pid]) => isAlive(pid));
        if (anyAlive && Date.now() < deadline) {
          pollTimer = setTimeout(poll, 25);
          return;
        }
        if (anyAlive) killVerifiedSurvivors();
        // Also without SIGKILL: a harness that exits on SIGTERM can leave echo off or raw mode on
        restoreTerminalOnce();
        finish(abortedResult);
      };
      poll();
    };

    const cleanup = () => {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      if (unregisterForceExit) {
        try {
          unregisterForceExit();
        } catch { /* best-effort hook cleanup */ }
        unregisterForceExit = null;
      }
      if (abortSignal) {
        try {
          abortSignal.removeEventListener?.('abort', onAbort);
        } catch { /* best-effort listener cleanup */ }
      }
      if (restoreSignals) {
        restoreSignals();
        restoreSignals = null;
      }
    };

    const finish = (res) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const onAbort = () => {
      if (settled || treeCleanup) return;
      const hasPid = child && Number.isInteger(child.pid) && child.pid > 0;
      const alreadyExited = childClosed || typeof child?.exitCode === 'number' || typeof child?.signalCode === 'string';
      if (hasPid && !isWin && !alreadyExited && (isRealSpawn || typeof opts.processKill === 'function')) {
        terminateTreeGracefully();
        return;
      }
      if (child && !alreadyExited) {
        if (isWin) {
          terminateChildProcess(child, { isWin, isRealSpawn });
        } else {
          try {
            child.kill?.('SIGTERM');
          } catch { /* child already exited */ }
        }
      }
      finish(abortedResult);
    };

    if (abortSignal) {
      abortSignal.addEventListener?.('abort', onAbort, { once: true });
    }

    try {
      shieldInteractiveSignals();
      child = spawnFn(cmd, [...args], {
        cwd: opts.cwd,
        shell: false,
        stdio: 'inherit',
        env: opts.env,
      });
      if (!child) {
        finish({ ok: false, code: 1, signal: null, aborted: false, error: 'spawn failed' });
        return;
      }
      child.on?.('error', (err) => {
        finish({
          ok: false,
          code: 1,
          signal: null,
          aborted: Boolean(abortSignal?.aborted),
          error: err?.message || String(err),
        });
      });
      child.on?.('close', (code, exitSignal) => {
        childClosed = true;
        // The cleanup poll settles the promise once every descendant is gone too
        if (treeCleanup) return;
        if (abortSignal?.aborted) {
          finish({ ok: false, code: 130, signal: exitSignal || null, aborted: true, error: 'aborted' });
          return;
        }
        const outcome = normalizeExitOutcome(code, exitSignal);
        // A harness that a signal killed had no chance to reset the terminal
        if (outcome.signal) restoreTerminalOnce();
        finish({
          ok: outcome.ok,
          code: outcome.code,
          signal: outcome.signal,
          aborted: false,
          error: outcome.ok
            ? null
            : outcome.signal
              ? `Terminated by signal ${outcome.signal}`
              : `Exited with status ${outcome.code}`,
        });
      });
    } catch (err) {
      finish({
        ok: false,
        code: 1,
        signal: null,
        aborted: Boolean(abortSignal?.aborted),
        error: err?.message || String(err),
      });
    }
  });
}

/**
 * Execute `hm launch <agent> [--cwd <dir>] [--split|--window|--session] [--dry-run|-n] [--json]`.
 *
 * @param {any} ctx
 * @param {Record<string, any> | null} [deps]
 */
export async function cmdLaunch(ctx, deps = null) {
  const { flags, positional, signal } = ctx;
  throwIfAborted(signal);

  const isJson = Boolean(flags.has('--json'));
  const dryRun = isDryRun(ctx);
  const env = deps?.env || process.env;
  const platform = deps?.platform || process.platform;
  const fsOps = deps?.fs || fs;
  const writeStdout = typeof deps?.writeStdout === 'function' ? deps.writeStdout : (s) => console.log(s);

  const hasSessionMode = flags.has('--session') || flags.has('--new-session');
  const modeFlags = [
    ...(flags.has('--split') ? ['--split'] : []),
    ...(flags.has('--window') ? ['--window'] : []),
    ...(hasSessionMode ? [flags.has('--new-session') ? '--new-session' : '--session'] : []),
  ];
  if (modeFlags.length > 1) {
    throw new CliError(`Conflicting options \`${modeFlags[0]}\` and \`${modeFlags[1]}\` cannot be used together.`, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Pass at most one of `--split`, `--window`, or `--new-session` (`--session`).',
    });
  }

  const rawAgent = typeof positional[0] === 'string' ? positional[0].trim() : '';
  if (!rawAgent) {
    throwMissingArgumentError(findCommandSpec('launch'), 'Missing required harness <agent>.');
  }
  const extraArgs = positional.slice(1).map((a) => String(a ?? ''));

  const readOnlyConfig = loadConfigReadOnly();
  const catalog = Array.isArray(deps?.catalog)
    ? deps.catalog
    : getEffectiveCatalog(readOnlyConfig.customHarnesses);
  const entry = findCatalogHarness(rawAgent, catalog);
  if (!entry) {
    throw new CliError(`Unknown harness "${cleanSingleLine(rawAgent)}".`, {
      exitCode: 1,
      code: 'NOT_FOUND',
      hint: "Run 'hm status' or 'hm discover cli' to see known catalog harnesses.",
    });
  }

  const resolvedCwd = validateLaunchCwd(ctx.cliCwd, { fs: fsOps, cwd: deps?.cwd });
  // Exclude binaries from BOTH checkouts: the launch target (`--cwd`) and the directory hm runs in
  const processCwd =
    typeof deps?.processCwd === 'string' && deps.processCwd.trim()
      ? deps.processCwd
      : typeof deps?.cwd === 'string' && deps.cwd.trim()
        ? deps.cwd
        : process.cwd();

  const preflight =
    typeof deps?.preflightHarnessBinary === 'function'
      ? await deps.preflightHarnessBinary(entry, { env, platform, fs: fsOps, cwd: resolvedCwd, processCwd, signal })
      : await preflightHarnessBinary(entry, {
          env,
          platform,
          fs: fsOps,
          cwd: resolvedCwd,
          processCwd,
          nodeExecPath: deps?.nodeExecPath,
          signal,
          config: readOnlyConfig,
          resolveBinary: deps?.resolveBinary,
          binaries: deps?.binaries,
          scanHostHarnesses: deps?.scanHostHarnesses,
          skipHostScan: Boolean(deps?.skipHostScan),
        });
  throwIfAborted(signal);

  const effectiveCmd = preflight.launchCmd || preflight.binary;
  const effectiveArgs = [...(Array.isArray(preflight.launchPrefixArgs) ? preflight.launchPrefixArgs : []), ...extraArgs];

  if (!preflight.ok || !preflight.binary || !effectiveCmd) {
    throw new CliError(
      preflight.reason || `Harness "${entry.name}" (${entry.id}) is not installed or its binary is missing.`,
      {
        exitCode: 1,
        code: 'HARNESS_NOT_INSTALLED',
        hint: `Run 'hm install ${entry.id}' or 'hm doctor ${entry.id}' to verify installation and PATH health.`,
      }
    );
  }

  validateCommandArgv(effectiveCmd, effectiveArgs);

  const requestedMode = flags.has('--split')
    ? /** @type {'split'} */ ('split')
    : flags.has('--window')
      ? /** @type {'window'} */ ('window')
      : hasSessionMode
        ? /** @type {'session'} */ ('session')
        : null;

  const muxDetectFn = typeof deps?.detectActiveMux === 'function' ? deps.detectActiveMux : detectActiveMux;
  const mux = await muxDetectFn({
    env,
    platform,
    fs: fsOps,
    cwd: resolvedCwd,
    processCwd,
    signal,
    runner: deps?.runner,
    resolveBinary: deps?.resolveBinary,
    binaries: deps?.binaries,
    includeFallback: true,
  });
  throwIfAborted(signal);

  // A mux launch needs evidence that the multiplexer contains this terminal (`inSessionEnv`):
  // a background rex/herdr server in another terminal must not take a plain-terminal launch.
  const useMux = Boolean(mux?.active && mux.inSessionEnv);
  const effectiveMode = requestedMode || (useMux ? 'split' : 'direct');
  let launchResult;

  if (useMux) {
    const muxMode = effectiveMode === 'direct' ? 'split' : effectiveMode;
    const launchFn = typeof deps?.launchInMux === 'function' ? deps.launchInMux : launchInMux;
    const muxLaunchOpts = {
      mode: muxMode,
      cwd: resolvedCwd,
      // Only pass a window title in `window` mode; let tmux allocate unique session names in `session` mode
      title: muxMode === 'window' ? entry.id : null,
      dryRun,
      mux,
      env,
      platform,
      fs: fsOps,
      processCwd,
      signal,
      runner: deps?.runner,
      resolveBinary: deps?.resolveBinary,
      binaries: deps?.binaries,
    };
    try {
      launchResult = await launchFn(effectiveCmd, effectiveArgs, muxLaunchOpts);
    } catch (err) {
      throwIfAborted(signal);
      if (err instanceof CliError) throw err;
      // An adapter rejected the plan (for example a directory that tmux cannot take): report a
      // failed launch, so `--json` still writes one valid JSON document.
      const plannedArgv = [effectiveCmd, ...effectiveArgs];
      launchResult = {
        ok: false,
        fallback: false,
        backend: mux.backend || 'direct',
        mode: muxMode,
        dryRun,
        argv: plannedArgv,
        steps: [plannedArgv],
        paneId: null,
        error: cleanSingleLine(/** @type {any} */ (err)?.message || String(err)) || 'launch plan rejected',
      };
    }
  } else {
    const directArgv = [effectiveCmd, ...effectiveArgs];
    if (dryRun) {
      launchResult = {
        ok: true,
        fallback: true,
        backend: 'direct',
        mode: 'direct',
        dryRun: true,
        argv: directArgv,
        steps: [directArgv],
        paneId: null,
        error: null,
      };
    } else if (ctx.noInput) {
      // `--ci` / `--no-input` forbid an interactive session on the inherited terminal
      throw new CliError('Cannot launch an interactive harness directly when interactive input is disabled (`--ci` / `--no-input`).', {
        exitCode: 2,
        code: 'INTERACTION_DISABLED',
        hint: 'Pass `--dry-run` to preview the launch plan, omit `--ci` / `--no-input`, or run inside rex, tmux, or herdr.',
      });
    } else if (isJson) {
      // Never silently disconnect interactive stdin/stdout pipes in direct `--json` mode
      throw new CliError('Cannot launch an interactive harness directly in `--json` mode without an active multiplexer.', {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Pass `--dry-run --json` to preview the launch plan, omit `--json` for interactive direct launch, or run inside rex, tmux, or herdr.',
      });
    } else {
      const { buildSafeHandoffEnv } = await loadRuntimeModule('../tui/troubleshoot.js');
      const safeEnv = buildSafeHandoffEnv(env, { platform, cwd: resolvedCwd, processCwd });
      // POSIX: take PATH from the mux filter, which keeps the exact checkout paths (a name that
      // ends in a space) and compares filesystem identities.
      const exactSafePath = buildSafeMuxPath({ env, platform, fs: fsOps, cwd: resolvedCwd, processCwd });
      if (exactSafePath) safeEnv.PATH = exactSafePath;
      const res =
        typeof deps?.spawnDirect === 'function'
          ? await deps.spawnDirect(effectiveCmd, effectiveArgs, {
              cwd: resolvedCwd,
              shell: false,
              signal,
              env: safeEnv,
            })
          : await runDirectInteractiveSpawn(effectiveCmd, effectiveArgs, {
              cwd: resolvedCwd,
              env: safeEnv,
              signal,
              platform,
              spawn: deps?.spawn,
            });
      throwIfAborted(signal);
      launchResult = {
        ok: Boolean(res?.ok ?? res?.status === 0),
        fallback: true,
        backend: 'direct',
        mode: 'direct',
        dryRun: false,
        argv: directArgv,
        steps: [directArgv],
        paneId: null,
        error: res?.error ? String(res.error?.message || res.error) : null,
      };
    }
  }

  const payload = {
    ok: Boolean(launchResult.ok),
    dryRun,
    agent: {
      id: entry.id,
      name: entry.name,
      binary: preflight.binary,
      inPath: preflight.inPath,
      ...(preflight.resolution && preflight.resolution !== 'native' ? { resolution: preflight.resolution } : {}),
      ...(preflight.reason ? { warning: preflight.reason } : {}),
    },
    cwd: resolvedCwd,
    mode: launchResult.mode || effectiveMode,
    // A direct fallback has no split/window/session: `mode` is `direct`, the flag stays here
    ...(requestedMode && launchResult.mode === 'direct' ? { requestedMode } : {}),
    backend: launchResult.backend || 'direct',
    fallback: Boolean(launchResult.fallback),
    argv: Array.isArray(launchResult.argv) ? launchResult.argv : [effectiveCmd, ...effectiveArgs],
    steps: Array.isArray(launchResult.steps) ? launchResult.steps : [launchResult.argv || [effectiveCmd, ...effectiveArgs]],
    paneId: launchResult.paneId || null,
    ...(launchResult.error ? { error: launchResult.error } : {}),
  };

  if (isJson) {
    writeStdout(JSON.stringify(payload, null, 2));
    if (!payload.ok) {
      process.exitCode = 1;
    }
    return payload;
  }

  if (!payload.ok) {
    throw new CliError(`Failed to launch ${entry.name}: ${payload.error || 'unknown error'}`, {
      exitCode: 1,
      code: 'LAUNCH_FAILED',
      hint: `Verify ${payload.backend} is running or run '${entry.id}' directly.`,
    });
  }

  if (dryRun) {
    writeStdout(`\n${c.bold(c.cyan(`Dry Run — Launch ${sanitizeText(entry.name)}`))}`);
    writeStdout(`  ${c.gray('Agent:')}   ${entry.id} (${preflight.binary})`);
    writeStdout(`  ${c.gray('CWD:')}     ${resolvedCwd}`);
    writeStdout(
      `  ${c.gray('Target:')}  ${payload.backend === payload.mode ? payload.backend : `${payload.backend} (${payload.mode})`}${
        payload.fallback
          ? ` [no active mux — direct fallback${payload.requestedMode ? `; --${payload.requestedMode} not applied` : ''}]`
          : ''
      }`
    );
    for (let i = 0; i < payload.steps.length; i++) {
      const label = payload.steps.length > 1 ? `Step ${i + 1}:` : 'Argv:  ';
      writeStdout(`  ${c.gray(label)}  ${formatArgvPreview(payload.steps[i])}`);
    }
    if (preflight.reason) {
      writeStdout(`  ${c.yellow('Warning:')} ${preflight.reason}`);
    }
    writeStdout('');
    return payload;
  }

  if (payload.backend !== 'direct') {
    writeStdout(
      `${c.green('Launched')} ${c.bold(sanitizeText(entry.name))} in ${c.cyan(payload.backend)} (${payload.mode})${payload.paneId ? ` [${payload.paneId}]` : ''}`
    );
  }
  return payload;
}

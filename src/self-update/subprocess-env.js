import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { IS_WSL } from '../platform.js';
import { nativePathEntry } from '../inventory-cache.js';
import { beginProtectedSwap } from '../runtime-lifecycle.js';
import { isPathInsideDir } from '../fs-safe.js';
import { normalizeExitOutcome } from '../subprocess.js';
import {
  resolveWindowsCommand,
  resolveWindowsPowerShellExe,
  resolveWindowsNpmNodeShim,
  resolveWindowsCmdExe,
  buildSafeCmdBatchArgs,
} from '../updater.js';

const STRIPPED_GIT_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
]);

export function buildCleanGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (STRIPPED_GIT_ENV_KEYS.has(k.toUpperCase())) continue;
    env[k] = v;
  }
  return env;
}

export function resolveSelfUpdatePowerShell(opts = {}) {
  if (typeof opts.powershellBin === 'string' && opts.powershellBin.trim()) {
    return opts.powershellBin.trim();
  }
  const resolveCmd = typeof opts.resolveWindowsCommand === 'function' ? opts.resolveWindowsCommand : resolveWindowsCommand;
  const resolvedPwsh = resolveCmd('pwsh');
  if (
    resolvedPwsh &&
    !resolvedPwsh.blockedCwdShadow &&
    !resolvedPwsh.isBatch &&
    typeof resolvedPwsh.path === 'string' &&
    path.isAbsolute(resolvedPwsh.path)
  ) {
    return resolvedPwsh.path;
  }
  const resolvePs =
    typeof opts.resolveWindowsPowerShellExe === 'function'
      ? opts.resolveWindowsPowerShellExe
      : resolveWindowsPowerShellExe;
  return resolvePs() || null;
}

function tryRealPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isNodeModulesBinPath(targetPath) {
  const segments = path.resolve(targetPath).split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < segments.length - 1; i++) {
    const cur = process.platform === 'win32' ? segments[i].toLowerCase() : segments[i];
    const next = process.platform === 'win32' ? segments[i + 1].toLowerCase() : segments[i + 1];
    if (cur === 'node_modules' && next === '.bin') return true;
  }
  return false;
}

function isSameDirNormalized(a, b, platform) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const na = pathMod.resolve(a).replace(/[\\/]+$/, '');
  const nb = pathMod.resolve(b).replace(/[\\/]+$/, '');
  return platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function buildExclusionContext({ installDir, processCwd, platform }) {
  const installSubtrees = [];
  if (installDir && typeof installDir === 'string') {
    const abs = path.resolve(installDir);
    installSubtrees.push(abs);
    const real = tryRealPath(abs);
    if (real && real !== abs) installSubtrees.push(real);
  }
  const exactCwdDirs = [];
  if (processCwd && typeof processCwd === 'string') {
    const abs = path.resolve(processCwd);
    exactCwdDirs.push(abs);
    const real = tryRealPath(abs);
    if (real && real !== abs) exactCwdDirs.push(real);
  }
  return { installSubtrees, exactCwdDirs, platform };
}

function isExcludedSubprocessPath(candidatePath, ctx, { allowInsideCwd = false } = {}) {
  if (!candidatePath || typeof candidatePath !== 'string') return true;
  const checks = [path.resolve(candidatePath)];
  const real = tryRealPath(candidatePath);
  if (real && real !== checks[0]) checks.push(real);
  for (const p of checks) {
    if (isNodeModulesBinPath(p)) return true;
    for (const dir of ctx.installSubtrees) {
      if (isPathInsideDir(p, dir)) return true;
    }
    if (!allowInsideCwd) {
      const pDir = path.dirname(p);
      for (const cwdDir of ctx.exactCwdDirs) {
        if (isSameDirNormalized(p, cwdDir, ctx.platform) || isSameDirNormalized(pDir, cwdDir, ctx.platform)) {
          return true;
        }
      }
    }
  }
  return false;
}

function updateProcessCwd(opts) {
  return typeof opts.processCwd === 'string' && opts.processCwd.trim() ? opts.processCwd.trim() : process.cwd();
}

function updateToolDir(dir, platform, opts) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  return paths.isAbsolute(dir) ? nativePathEntry(dir, platform === 'linux' && (opts.isWsl ?? IS_WSL)) : null;
}

function updateNodeDir(platform, opts) {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const node = typeof opts.nodeExecPath === 'string' && opts.nodeExecPath.trim() ? opts.nodeExecPath.trim() : process.execPath;
  return updateToolDir(paths.dirname(node), platform, opts);
}

export function buildSanitizedSubprocessEnv({ env = process.env, platform, installDir, opts, includeNodeDir = true }) {
  const ctx = buildExclusionContext({ installDir, processCwd: updateProcessCwd(opts), platform });
  const sep = platform === 'win32' ? ';' : ':';
  const nodeDir = includeNodeDir ? updateNodeDir(platform, opts) : null;
  const trustedNodeDir = nodeDir && !isExcludedSubprocessPath(nodeDir, ctx, { allowInsideCwd: true }) ? nodeDir : null;

  const out = {};
  let sawPathKey = false;
  for (const [k, v] of Object.entries(env || {})) {
    const isPathKey = platform === 'win32' ? k.toUpperCase() === 'PATH' : k === 'PATH';
    if (isPathKey && typeof v === 'string') {
      sawPathKey = true;
      const kept = [];
      const seen = new Set();
      const pushDir = (dir) => {
        const key = platform === 'win32' ? dir.toLowerCase() : dir;
        if (!seen.has(key)) {
          seen.add(key);
          kept.push(dir);
        }
      };
      if (trustedNodeDir) pushDir(trustedNodeDir);
      for (const rawEntry of v.split(sep)) {
        const dir = updateToolDir(rawEntry.trim(), platform, opts);
        if (!dir || isExcludedSubprocessPath(dir, ctx)) continue;
        pushDir(dir);
      }
      out[k] = kept.join(sep);
    } else {
      out[k] = v;
    }
  }
  if (!sawPathKey && trustedNodeDir) {
    out.PATH = trustedNodeDir;
  }
  return out;
}

/** @param {Record<string, any>} ctx */
export function resolveSelfUpdateBash({ platform, env, opts = {}, useCustomRunCmd = false }) {
  if (typeof opts.bashBin === 'string' && opts.bashBin.trim()) {
    return opts.bashBin.trim();
  }
  const candidates = ['/bin/bash', '/usr/bin/bash'];
  const rawPath = typeof env?.PATH === 'string' ? env.PATH : '';
  for (const entry of rawPath.split(':')) {
    const dir = updateToolDir(entry.trim(), platform, opts);
    if (!dir) continue;
    candidates.push(path.posix.join(dir, 'bash'));
  }
  if (process.platform !== 'win32') {
    for (const candidate of candidates) {
      try {
        const st = fs.statSync(candidate);
        if (st.isFile() && (st.mode & 0o111) !== 0) {
          return candidate;
        }
      } catch {
        continue;
      }
    }
  }
  return useCustomRunCmd || platform !== 'win32' ? '/bin/bash' : null;
}

/** @param {Record<string, any>} ctx */
export function resolveSelfUpdateNpm({ platform, installDir, cwd, env = process.env, opts = {} }) {
  if (typeof opts.npmBin === 'string' && opts.npmBin.trim()) {
    return opts.npmBin.trim();
  }
  const ctx = buildExclusionContext({ installDir, processCwd: updateProcessCwd(opts), platform });

  // Prefer npm beside the active Node executable, including native version managers under $HOME.
  const nodeDir = updateNodeDir(platform, opts);
  if (nodeDir) {
    if (platform === 'win32') {
      for (const name of ['npm.cmd', 'npm.exe']) {
        const candidate = path.win32.join(nodeDir, name);
        try {
          if (fs.statSync(candidate).isFile() && !isExcludedSubprocessPath(candidate, ctx, { allowInsideCwd: true })) {
            return candidate;
          }
        } catch {
          continue;
        }
      }
    } else {
      const candidate = path.posix.join(nodeDir, 'npm');
      try {
        const st = fs.statSync(candidate);
        if (
          st.isFile() &&
          (st.mode & 0o111) !== 0 &&
          !isExcludedSubprocessPath(candidate, ctx, { allowInsideCwd: true })
        ) {
          return candidate;
        }
      } catch {
        // A missing or unusable npm next to node falls back to the PATH lookup below; nothing is written here.
      }
    }
  }

  // 2. Fallback to absolute non-project PATH entries (excluding CWD itself, installDir, and node_modules/.bin)
  const sanitizedEnv = buildSanitizedSubprocessEnv({ env, platform, installDir, opts, includeNodeDir: false });
  if (platform === 'win32') {
    const resolveCmd =
      typeof opts.resolveWindowsCommand === 'function' ? opts.resolveWindowsCommand : resolveWindowsCommand;
    const resolved = resolveCmd('npm', { cwd, env: sanitizedEnv });
    if (
      !resolved ||
      resolved.blockedCwdShadow ||
      typeof resolved.path !== 'string' ||
      !path.win32.isAbsolute(resolved.path)
    ) {
      return null;
    }
    if (isExcludedSubprocessPath(resolved.path, ctx)) return null;
    return resolved.path;
  }

  const rawPath = typeof sanitizedEnv?.PATH === 'string' ? sanitizedEnv.PATH : '';
  for (const entry of rawPath.split(':')) {
    const dir = entry.trim();
    if (!dir || !path.posix.isAbsolute(dir)) continue;
    if (isExcludedSubprocessPath(dir, ctx)) continue;
    const candidate = path.join(dir, 'npm');
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && (st.mode & 0o111) !== 0 && !isExcludedSubprocessPath(candidate, ctx)) {
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Spawn a detached POSIX streaming subprocess with `shell: false` so atomic self-update swaps finish cleanly.
 *
 * @feature self-update
 * @feature subprocess
 * @boundary Spawns detached POSIX self-update installer or package-manager commands with shell: false and sanitized environment.
 * @param {string} cmd
 * @param {string[]} [args]
 * @param {Record<string, any>} [opts]
 */
export function runDetachedPosixStreamingCommand(cmd, args = [], { cwd, env, onLine = () => {} } = {}) {
  return new Promise((resolve) => {
    onLine(`$ ${cmd} ${args.join(' ')}`, false, { replace: false });
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env: env || process.env,
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const errMsg = err?.message || 'Failed to spawn command';
      onLine(`Error starting command: ${errMsg}`, true, { replace: false });
      resolve({ ok: false, cancelled: false, code: -1, error: errMsg });
      return;
    }

    let settled = false;
    let outBuf = '';
    let errBuf = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const flushBuffer = (buf, isErr) => {
      const parts = buf.split(/\r?\n/);
      const rest = parts.pop() || '';
      for (const line of parts) {
        if (line.length > 0) onLine(line, isErr, { replace: false });
      }
      return rest;
    };

    child.stdout?.on('data', (chunk) => {
      outBuf = flushBuffer(outBuf + chunk.toString('utf8'), false);
    });
    child.stderr?.on('data', (chunk) => {
      errBuf = flushBuffer(errBuf + chunk.toString('utf8'), true);
    });
    child.on('error', (err) => {
      const errMsg = err?.message || 'Command failed';
      onLine(`Error running command: ${errMsg}`, true, { replace: false });
      finish({ ok: false, cancelled: false, code: -1, error: errMsg });
    });
    child.on('close', (code, signal) => {
      if (outBuf.trim()) onLine(outBuf, false, { replace: false });
      if (errBuf.trim()) onLine(errBuf, true, { replace: false });
      const outcome = normalizeExitOutcome(code, signal);
      finish({
        ok: outcome.ok,
        cancelled: false,
        code: outcome.code,
        ...(outcome.signal ? { signal: outcome.signal, error: `terminated by signal ${outcome.signal}` } : {}),
      });
    });
  });
}

export async function runNonInterruptibleSwap({ cmd, args, cwd, env, onLine, platform, runCmd, useCustomRunCmd, swapLabel }) {
  let sigintDeferred = false;
  const onSigint = () => {
    sigintDeferred = true;
    onLine(`SIGINT deferred until ${swapLabel} completes…`, true);
  };
  const endProtectedSwap = beginProtectedSwap();
  process.on('SIGINT', onSigint);
  try {
    const detached = platform !== 'win32';
    const cmdRes = useCustomRunCmd
      ? await runCmd(cmd, args, { cwd, ...(env ? { env } : {}), onLine, detached, nonInterruptible: true })
      : detached
        ? await runDetachedPosixStreamingCommand(cmd, args, { cwd, env, onLine })
        : await runCmd(cmd, args, { cwd, ...(env ? { env } : {}), onLine, nonInterruptible: true });
    return { cmdRes, sigintDeferred };
  } finally {
    process.off('SIGINT', onSigint);
    endProtectedSwap();
  }
}

export async function execNpmCapture(
  npmExe,
  args,
  { platform, cwd, env, execCap, useCustomExec, timeoutMs = 5000, signal = null }
) {
  if (signal?.aborted) {
    return { code: -1, stdout: '', stderr: '', aborted: true, error: 'aborted' };
  }
  const signalOpt = signal ? { signal } : {};
  if (!useCustomExec && platform === 'win32' && /\.(?:cmd|bat)$/i.test(npmExe)) {
    const nodeShimScript = resolveWindowsNpmNodeShim(npmExe);
    if (nodeShimScript) {
      return execCap(process.execPath, [nodeShimScript, ...args], { cwd, env, timeoutMs, ...signalOpt });
    }
    const cmdExePath = resolveWindowsCmdExe({ cwd, env });
    if (!cmdExePath) {
      return { code: -1, stdout: '', stderr: 'Could not locate a trusted Windows cmd.exe interpreter', error: 'cmd.exe unavailable' };
    }
    try {
      const batchArgs = buildSafeCmdBatchArgs(npmExe, args);
      return execCap(cmdExePath, batchArgs, { cwd, env, timeoutMs, windowsVerbatimArguments: true, ...signalOpt });
    } catch (err) {
      return { code: -1, stdout: '', stderr: err?.message || 'Batch invocation rejected', error: err?.message };
    }
  }
  return execCap(npmExe, args, { cwd, env, timeoutMs, ...signalOpt });
}

/**
 * Calls `opts.beforeChange` (a pre-change backup) once the update is known to modify the install.
 * Returns a cancelled result when the hook returns false or the run was aborted, else null.
 */
export async function beforeSelfUpdateChange(opts, onLine, mode, beforeVer) {
  if (typeof opts.beforeChange !== 'function') return null;
  // Already cancelled: no backup, nothing changes.
  if (!opts.signal?.aborted && (await opts.beforeChange({ mode })) !== false && !opts.signal?.aborted) return null;
  onLine('Self-update cancelled before start.', true);
  return { ok: false, mode, cancelled: true, beforeVer, afterVer: beforeVer };
}

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { IS_WIN } from '../platform.js';
import { buildSafeHandoffEnv, resolvePosixCommandOutsideCwd } from '../safe-env.js';
import { stripAnsi } from '../text.js';
import { killSurvivingProcessGroup, terminateChildProcess } from '../subprocess.js';
import { activeStreamingChildren, killProcessTree } from './process.js';
import {
  resolveWindowsNpmNodeShim,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  buildSafeCmdBatchArgs,
} from './windows.js';
import {
  enforceBashPipefail,
  formatRedactedCommandForLog,
  createStreamLineParser,
} from './shell.js';
import {
  MAX_NPM_WARN_CONTINUATION_LINES,
  UNSAFE_PREFIX_CONTROL_RE,
  parseNpmBlockedInstallScriptsDetailed,
  isNpmGlobalArgs,
  resolveLocalNpmPrefixFromInvocation,
  buildNpmAllowScriptsRemediation,
} from './npm-scripts-policy.js';

function resolveStreamingSpawnTarget(cmd, args, opts) {
  const hardened = enforceBashPipefail(cmd, args);
  const effectiveCmd = hardened.cmd;
  const effectiveArgs = hardened.args;
  const safeEnv = opts.allowCheckoutPath ? (opts.env || process.env) : buildSafeHandoffEnv(opts.env || process.env, { cwd: opts.cwd });
  let resolved;
  if (IS_WIN) {
    resolved = resolveWindowsCommand(effectiveCmd, { cwd: opts.cwd, env: safeEnv });
  } else if (!effectiveCmd.includes('/')) {
    const posixPath = resolvePosixCommandOutsideCwd(effectiveCmd, { cwd: opts.cwd, env: safeEnv }, fs);
    resolved = { path: posixPath || effectiveCmd, isBatch: false };
  } else {
    resolved = { path: effectiveCmd, isBatch: false };
  }

  if (resolved.blockedCwdShadow || !resolved.path) {
    return {
      ok: false,
      error: `Refused to launch ${effectiveCmd} from current working directory`,
    };
  }

  let spawnCmd = resolved.path;
  let spawnArgs = effectiveArgs;
  let useCmdBatch = false;

  if (resolved.isBatch) {
    const nodeShimScript = resolveWindowsNpmNodeShim(resolved.path);
    if (nodeShimScript) {
      // Bypass cmd.exe completely for standard npm Node shims.
      spawnCmd = process.execPath;
      spawnArgs = [nodeShimScript, ...effectiveArgs];
    } else {
      const cmdExePath = resolveWindowsCmdExe({ cwd: opts.cwd, env: opts.env });
      if (!cmdExePath) {
        return {
          ok: false,
          error: 'Could not locate a trusted Windows cmd.exe interpreter',
        };
      }
      try {
        spawnCmd = cmdExePath;
        spawnArgs = buildSafeCmdBatchArgs(resolved.path, effectiveArgs);
        useCmdBatch = true;
      } catch (err) {
        return { ok: false, error: err.message };
      }
    }
  }

  return { ok: true, effectiveCmd, effectiveArgs, spawnCmd, spawnArgs, useCmdBatch };
}

function createInstallScriptWarnCollector(onLine) {
  const installScriptWarnLines = [];
  let warnContinuationBudget = 0;
  const lastWarnIdx = { stdout: -1, stderr: -1 };
  // A continuation line still being assembled across stderr chunks, and the budget left after it
  let liveContinuationIdx = -1;
  let budgetAfterContinuation = 0;
  let blankLiveContinuation = false;

  const captureOnLine = (line, isErr, meta) => {
    const streamKey = meta?.stream === 'stderr' || (meta?.stream !== 'stdout' && isErr) ? 'stderr' : 'stdout';
    const text = typeof line === 'string' ? line : '';
    // npm writes its install-scripts warnings to stderr only. Lines from stdout (or meta) never enter the
    // warning stream, so stdout output cannot inject or extend entries in the script approval preview.
    const isWarnStream = streamKey === 'stderr' && meta?.stream !== 'meta';
    const isInstallScripts = isWarnStream && /install-scripts/i.test(text);
    if (!isWarnStream) {
      if (meta?.final === true) lastWarnIdx[streamKey] = -1;
    } else if (meta?.replace === true && lastWarnIdx[streamKey] >= 0) {
      if (liveContinuationIdx === lastWarnIdx[streamKey]) {
        installScriptWarnLines[liveContinuationIdx] = text;
        warnContinuationBudget = stripAnsi(text).trim().endsWith(')') ? 0 : budgetAfterContinuation;
      } else if (isInstallScripts) {
        installScriptWarnLines[lastWarnIdx[streamKey]] = text;
        warnContinuationBudget = /\([^)]*$/.test(stripAnsi(text).trim()) ? MAX_NPM_WARN_CONTINUATION_LINES : 0;
      }
      if (meta?.final === true) {
        lastWarnIdx[streamKey] = -1;
        liveContinuationIdx = -1;
      }
    } else if (isInstallScripts && installScriptWarnLines.length < 200) {
      const idx = installScriptWarnLines.length;
      installScriptWarnLines.push(text);
      lastWarnIdx[streamKey] = meta?.final === true ? -1 : idx;
      liveContinuationIdx = -1;
      // An entry whose `(scripts…` list is still open may continue on lines without the npm warn prefix
      const cleanText = stripAnsi(text).trim();
      warnContinuationBudget = /\([^)]*$/.test(cleanText) ? MAX_NPM_WARN_CONTINUATION_LINES : 0;
    } else if (
      warnContinuationBudget > 0 &&
      text.trim() &&
      (meta?.replace !== true || blankLiveContinuation) &&
      installScriptWarnLines.length < 200
    ) {
      blankLiveContinuation = false;
      const idx = installScriptWarnLines.length;
      installScriptWarnLines.push(text);
      budgetAfterContinuation = warnContinuationBudget - 1;
      warnContinuationBudget = stripAnsi(text).trim().endsWith(')') ? 0 : budgetAfterContinuation;
      liveContinuationIdx = meta?.final === true ? -1 : idx;
      lastWarnIdx[streamKey] = meta?.final === true ? -1 : idx;
    } else {
      // A continuation whose first chunk is only indentation is captured once its text arrives
      blankLiveContinuation = warnContinuationBudget > 0 && !text.trim() && meta?.final !== true;
      if (meta?.final === true) lastWarnIdx[streamKey] = -1;
    }
    onLine(line, isErr, meta);
  };

  return { captureOnLine, installScriptWarnLines };
}

function buildStreamingCloseResult({
  code,
  exitSignal,
  cancelled,
  installScriptWarnLines,
  effectiveCmd,
  effectiveArgs,
  opts,
  onLine,
}) {
  const parsedWarn = parseNpmBlockedInstallScriptsDetailed(installScriptWarnLines.join('\n'));
  const blockedInstallScripts = parsedWarn.entries;
  const hasBlockedInstallScripts = blockedInstallScripts.length > 0;
  const incompleteWarn = parsedWarn.incomplete ? { blockedInstallScriptsIncomplete: true } : {};
  if (parsedWarn.incomplete) {
    onLine(
      '⚠ npm printed an install-scripts warning that hm could not parse completely; review the npm output above for the full script list.',
      true,
      { replace: false, stream: 'meta', final: true }
    );
  }
  const isGlobalNpm = isNpmGlobalArgs(effectiveArgs);
  const explicitVerifiedPrefix =
    !isGlobalNpm &&
    typeof opts.npmPrefixDir === 'string' &&
    opts.npmPrefixDir.trim() &&
    !UNSAFE_PREFIX_CONTROL_RE.test(opts.npmPrefixDir)
      ? opts.npmPrefixDir.trim()
      : null;
  const effectivePrefix = hasBlockedInstallScripts
    ? explicitVerifiedPrefix || resolveLocalNpmPrefixFromInvocation(effectiveCmd, effectiveArgs, opts.cwd)
    : null;
  const allowScriptsRemediation = hasBlockedInstallScripts
    ? buildNpmAllowScriptsRemediation(blockedInstallScripts, effectivePrefix, { isGlobal: isGlobalNpm })
    : null;
  if (cancelled) {
    onLine('⊘ Command cancelled by user.', true, { replace: false, stream: 'meta', final: true });
    return {
      ok: false,
      cancelled: true,
      code: typeof code === 'number' ? code : null,
      signal: exitSignal || null,
      blockedInstallScripts,
      hasBlockedInstallScripts,
      ...incompleteWarn,
      ...(allowScriptsRemediation ? { allowScriptsRemediation } : {}),
    };
  }
  return {
    ok: code === 0 && !exitSignal,
    cancelled: false,
    code: typeof code === 'number' ? code : null,
    signal: exitSignal || null,
    blockedInstallScripts,
    hasBlockedInstallScripts,
    ...incompleteWarn,
    ...(allowScriptsRemediation ? { allowScriptsRemediation } : {}),
  };
}

/**
 * Spawn a command and stream stdout/stderr in real time to onLine(text, isError, meta).
 * Sets PYTHONUNBUFFERED=1 for immediate Python/Hermes output, handles \r progress updates,
 * and supports cancellation via opts.signal (AbortSignal).
 *
 * @feature subprocess
 * @boundary Executes package-manager, repair, or update commands with shell: false, Windows CWD-shadow protection, bash pipefail enforcement, and live streaming output.
 */
export function runStreamingCommand(cmd, args = [], opts = {}) {
  const onLine = opts.onLine || (() => {});
  const signal = opts.signal || null;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      onLine('Cancelled before start.', true);
      resolve({ ok: false, cancelled: true, code: -1 });
      return;
    }

    const target = resolveStreamingSpawnTarget(cmd, args, opts);
    if (!target.ok) {
      onLine(`Error starting command: ${target.error}`, true, { replace: false });
      resolve({ ok: false, cancelled: false, code: -1, error: target.error });
      return;
    }

    const { effectiveCmd, effectiveArgs, spawnCmd, spawnArgs, useCmdBatch } = target;
    onLine(formatRedactedCommandForLog(effectiveCmd, effectiveArgs), false, {
      replace: false,
      stream: 'meta',
      final: true,
      isCommandEcho: true,
    });

    const baseEnv = opts.allowCheckoutPath
      ? (opts.env || process.env)
      : buildSafeHandoffEnv(opts.env || process.env, { cwd: opts.cwd });
    const env = {
      ...baseEnv,
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
      PIP_PROGRESS_BAR: 'off',
    };

    const nonInterruptible = Boolean(opts.nonInterruptible);
    const useDetachedGroup = !IS_WIN && Boolean(signal) && !nonInterruptible;
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: opts.cwd,
      env,
      shell: false,
      detached: useDetachedGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: useCmdBatch,
    });
    const activeEntry =
      !nonInterruptible && Boolean(signal)
        ? {
            child,
            detached: useDetachedGroup,
            leaderExited: false,
            aborted: false,
            killEscalationTimer: null,
          }
        : null;
    if (activeEntry) {
      activeStreamingChildren.add(activeEntry);
    }

    let settled = false;
    let cancelled = false;

    const clearEscalationTimer = () => {
      if (activeEntry?.killEscalationTimer) {
        clearTimeout(activeEntry.killEscalationTimer);
        activeEntry.killEscalationTimer = null;
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearEscalationTimer();
      if (activeEntry) {
        activeStreamingChildren.delete(activeEntry);
      }
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    child.once('exit', () => {
      if (activeEntry) {
        activeEntry.leaderExited = true;
        clearEscalationTimer();
        // Immediately sweep surviving detached POSIX descendants on leader exit after abort,
        // before returning control so PID/PGID reuse cannot occur later.
        if (!IS_WIN && useDetachedGroup && activeEntry.aborted && child.pid) {
          killSurvivingProcessGroup(child.pid);
        }
      }
    });

    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      if (activeEntry) {
        activeEntry.aborted = true;
      }
      onLine('\n⊘ Cancelling process tree…', true, { replace: false, stream: 'meta', final: true });
      if (IS_WIN || !useDetachedGroup) {
        killProcessTree(child);
        return;
      }
      if (!child.pid || activeEntry?.leaderExited) return;
      clearEscalationTimer();
      const timer = terminateChildProcess(child, { isWin: false, graceMs: 1500 });
      if (activeEntry) activeEntry.killEscalationTimer = timer;
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const { captureOnLine, installScriptWarnLines } = createInstallScriptWarnCollector(onLine);
    const handleChunk = createStreamLineParser(captureOnLine);

    child.stdout?.on('data', (d) => handleChunk(d, false));
    child.stderr?.on('data', (d) => handleChunk(d, true));

    child.on('error', (err) => {
      onLine(`Error starting command: ${err.message}`, true, { replace: false, stream: 'meta', final: true });
      finish({
        ok: false,
        cancelled,
        code: -1,
        error: err.message,
        blockedInstallScripts: [],
        hasBlockedInstallScripts: false,
      });
    });

    child.on('close', (code, exitSignal) => {
      finish(
        buildStreamingCloseResult({
          code,
          exitSignal,
          cancelled,
          installScriptWarnLines,
          effectiveCmd,
          effectiveArgs,
          opts,
          onLine,
        })
      );
    });
  });
}

/**
 * The global prefix of the `npm` that a prefixless `npm uninstall -g` runs, or null.
 *
 * @feature subprocess
 * @boundary Runs `npm prefix -g` (read-only) through the same command resolution as the removal it checks.
 * @param {{ signal?: AbortSignal | null, env?: Record<string, string | undefined>, timeoutMs?: number }} [opts]
 * @returns {Promise<string | null>}
 */
export async function resolveNpmGlobalPrefix(opts = {}) {
  const out = [];
  // A hung npm must not hold the removal forever: no answer in time means no prefix (refused).
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), opts.timeoutMs ?? 15_000);
  const onAbort = () => limit.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted) limit.abort();
  try {
    const res = await runStreamingCommand('npm', ['prefix', '-g'], {
      onLine: (line, isErr) => {
        if (!isErr) out.push(String(line ?? '').trim());
      },
      signal: limit.signal,
      ...(opts.env ? { env: opts.env } : {}),
    });
    const prefix = out.filter(Boolean).pop();
    return res?.ok && prefix && path.isAbsolute(prefix) ? prefix : null;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

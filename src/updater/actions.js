import fs from 'node:fs';
import path from 'node:path';
import { wrapBashPipefail } from './shell.js';
import {
  isNpmGlobalArgs,
  resolveLocalNpmPrefixFromInvocation,
  isNpmCommandInvocation,
  buildNpmAllowScriptsRemediation,
} from './npm-scripts-policy.js';
import { runStreamingCommand } from './runner.js';
import { runUpdateActionWithTlsRetry, runActionWithTlsDiagnostics } from '../tls-proxy-hints.js';
import { checkLocalNpmUpdate, trackNpmBlocks } from '../local-npm-update.js';
import { checkDiscoverInstallTrust, checkOfflinePackageAction } from '../package-action-guards.js';
import { resolveWslExePath } from '../probe-security.js';
import {
  validateUserPathDir,
  WIN_REMOVE_USER_PATH_PS_SCRIPT,
  removeDirFromEnvPath,
} from './user-path.js';

// Package checks and TLS retries can yield after approval. Recheck at each dispatch.
function approvedRunner(opts, onLine) {
  const run = typeof opts.runCommand === 'function' ? opts.runCommand : runStreamingCommand;
  return async (cmd, args, runOpts) => {
    if (!opts.cancelIfChanged?.()) return run(cmd, args, runOpts);
    const error = 'Command, target or warnings changed. Review the action again.';
    onLine?.(error, true);
    return { ok: false, cancelled: true, code: 130, error };
  };
}

function attachHarnessAllowScriptsFallback(res, action, harness) {
  if (
    !res?.hasBlockedInstallScripts ||
    res.allowScriptsRemediation?.canRunInPrefix ||
    res.allowScriptsRemediation?.withheldReason
  ) {
    return res;
  }
  const args = Array.isArray(action?.args) ? action.args : [];
  if (isNpmGlobalArgs(args)) return res;
  const hasNpmProvenance =
    isNpmCommandInvocation(action?.cmd, args) ||
    String(harness?.localPackageManager || '').trim().toLowerCase() === 'npm';
  if (!hasNpmProvenance) return res;
  // The fallback directory applies only when the invocation named NO prefix. A `--prefix` that was
  // supplied but rejected (conflicting or unusable values) stays ineligible for approval.
  for (const raw of args) {
    const tok = String(raw ?? '');
    if (tok === '--') break;
    if (tok === '--prefix' || tok.startsWith('--prefix=')) return res;
  }
  const fallbackDir =
    (typeof action?.cwd === 'string' && action.cwd.trim()) ||
    (typeof harness?.packageDir === 'string' && harness.packageDir.trim()) ||
    null;
  if (!fallbackDir) return res;
  const remediation = buildNpmAllowScriptsRemediation(res.blockedInstallScripts, fallbackDir);
  return remediation ? { ...res, allowScriptsRemediation: remediation } : res;
}

/**
 * Update or repair an installed host harness.
 *
 * @feature subprocess
 * @boundary Runs the configured host update unless offline. Checks local npm updates with the installed executable's --version command.
 */
export async function updateHostHarness(harness, onLine, opts = {}) {
  const offlineRes = await checkOfflinePackageAction(harness?.name, onLine, opts);
  if (offlineRes) return offlineRes;
  if (harness.id === 'util-node' && (harness.kind === 'utility' || harness.itemKind === 'utility')) {
    const { runNodeUtilityUpdate } = await import('../node-utility.js');
    return runNodeUtilityUpdate(harness, onLine, opts);
  }
  const action = harness.updateAction;
  if (!action || !action.cmd) {
    onLine(`[${harness.name}] ${action?.label || 'No automated update command available.'}`, false);
    return { ok: false, skipped: true };
  }
  const runCmd = approvedRunner(opts, onLine);
  const prefix = !isNpmGlobalArgs(action.args) && (harness.kind || 'harness') === 'harness'
    ? resolveLocalNpmPrefixFromInvocation(action.cmd, action.args, action.cwd) ||
      (harness.localPackageManager === 'npm' && harness.packageDir)
    : null;
  const tracker = trackNpmBlocks(onLine);
  const raw = await runUpdateActionWithTlsRetry(action, prefix ? tracker.onLine : onLine, opts, runCmd);
  const res = attachHarnessAllowScriptsFallback(raw, action, harness);
  return prefix ? checkLocalNpmUpdate(res, harness, prefix, tracker, onLine, opts) : res;
}

/**
 * Install a popular harness from the Discover catalog.
 *
 * @feature subprocess
 * @boundary Executes an allowlisted Discover catalog install command via runStreamingCommand (refused when offline mode is active).
 */
export async function installDiscoverHarness(harness, onLine, opts = {}) {
  const blocked = checkDiscoverInstallTrust(harness, onLine);
  if (blocked) return blocked;
  const offlineRes = await checkOfflinePackageAction(harness?.name, onLine, opts);
  if (offlineRes) return offlineRes;
  const inst = harness.defaultInstall;
  if (!inst || !inst.cmd) {
    onLine(`[${harness.name}] ${inst?.label || 'No automated install command available.'}`, false);
    return { ok: false, skipped: true };
  }
  if (process.env.HM_WSL_BRIDGED === '1' || opts.enforceWslPackageGuard) {
    const { enforceBridgedWslInstallGuard } = await import('../wsl-bridge.js');
    const guardRes = await enforceBridgedWslInstallGuard(inst, onLine, opts);
    if (guardRes) return guardRes;
  }
  const runCmd = approvedRunner(opts, onLine);
  const res = await runActionWithTlsDiagnostics(inst, onLine, opts, runCmd);
  return attachHarnessAllowScriptsFallback(res, inst, harness);
}

/**
 * Update a harness inside a specific WSL distribution.
 *
 * @feature subprocess
 * @feature wsl-probe
 * @boundary Executes a harness update inside a specified WSL distribution via wsl.exe with bash pipefail wrapping (refused when offline mode is active).
 */
export async function updateWslHarness(wslHarness, onLine, opts = {}) {
  const offlineRes = await checkOfflinePackageAction(
    wslHarness?.distro ? `WSL:${wslHarness.distro}` : wslHarness?.name,
    onLine,
    opts
  );
  if (offlineRes) return offlineRes;
  const cmdStr = wslHarness.updateLabel;
  if (!cmdStr) {
    onLine(`[WSL:${wslHarness.distro}] No update command configured for ${wslHarness.name}.`, false);
    return { ok: false, skipped: true };
  }
  const runCmd = approvedRunner(opts, onLine);
  const wslExe =
    (typeof opts.wslExe === 'string' && opts.wslExe.trim()) ||
    resolveWslExePath(opts) ||
    (typeof opts.runCommand === 'function' ? 'wsl.exe' : null);
  if (!wslExe) {
    onLine(`[WSL:${wslHarness.distro}] WSL executable could not be resolved in System32.`, true);
    return { ok: false, error: 'WSL executable could not be resolved in System32' };
  }
  const prelude = typeof opts.wslPrelude === 'string' && opts.wslPrelude.trim()
    ? `${opts.wslPrelude}\n`
    : opts.isolateCwd
      ? 'cd "$HOME" 2>/dev/null || cd /\n'
      : '';
  const script = `${prelude}${wrapBashPipefail(cmdStr)}`;
  const wslArgs = Array.isArray(opts.envUnsetArgs) && opts.envUnsetArgs.length > 0
    ? ['-d', wslHarness.distro, '--cd', '/', '--exec', 'env', ...opts.envUnsetArgs, 'bash', '--noprofile', '--norc', '-c', script]
    : opts.isolateCwd
      ? ['-d', wslHarness.distro, '--cd', '/', '--', 'bash', '-lc', script]
      : ['-d', wslHarness.distro, '--', 'bash', '-lc', script];
  return runActionWithTlsDiagnostics(
    { cmd: wslExe, args: wslArgs },
    onLine,
    { signal: opts.signal, emitFailureHint: opts.emitFailureHint, ...(opts.env ? { env: opts.env } : {}) },
    runCmd
  );
}

/**
 * Run a harness's repair command (e.g., `hermes pm repair`), optionally running native doctor after.
 *
 * @param {import('../types.js').HarnessItem} harness
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 */
export async function repairHostHarness(harness, onLine = () => {}, opts = {}) {
  const offlineRes = await checkOfflinePackageAction(harness?.name, onLine, opts);
  if (offlineRes) return offlineRes;
  const action = harness.repairAction || (harness.updateAction?.isRepair ? harness.updateAction : null);
  if (!action || !action.cmd) {
    onLine(`[${harness.name}] No automated repair command configured.`, true);
    return { ok: false, skipped: true };
  }

  onLine(`=== Repairing ${harness.name} ===`, false);
  const rawRes = await approvedRunner(opts, onLine)(action.cmd, action.args, {
    cwd: action.cwd,
    onLine,
    signal: opts.signal,
  });
  const res = attachHarnessAllowScriptsFallback(rawRes, action, harness);

  if (res.ok && !res.cancelled && opts.runDoctorAfter && harness.doctorAction?.cmd) {
    onLine(`\n=== Verifying with ${harness.doctorAction.label} ===`, false);
    const docRes = await approvedRunner(opts, onLine)(harness.doctorAction.cmd, harness.doctorAction.args, {
      onLine,
      signal: opts.signal,
    });
    return {
      ok: res.ok && docRes.ok,
      cancelled: docRes.cancelled,
      code: docRes.code,
      blockedInstallScripts: Array.isArray(res.blockedInstallScripts) ? res.blockedInstallScripts : [],
      hasBlockedInstallScripts: Boolean(res.hasBlockedInstallScripts),
      ...(res.allowScriptsRemediation ? { allowScriptsRemediation: res.allowScriptsRemediation } : {}),
    };
  }

  return res;
}

/**
 * Run a harness's native doctor / diagnostic command (e.g., `hermes doctor`, `claude doctor`).
 *
 * @param {import('../types.js').HarnessItem} harness
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 */
export async function runNativeDoctor(harness, onLine = () => {}, opts = {}) {
  const offlineRes = await checkOfflinePackageAction(harness?.name || 'doctor', onLine, opts);
  if (offlineRes) return offlineRes;
  const doc = harness.doctorAction;
  if (!doc || !doc.cmd) {
    onLine(`[${harness.name}] No native doctor command configured.`, false);
    return { ok: false, skipped: true };
  }
  return runStreamingCommand(doc.cmd, doc.args, { onLine, signal: opts.signal });
}

/**
 * Reinstall a harness for the native host architecture (or check upstream update if native build isn't out yet).
 *
 * @param {import('../types.js').HarnessItem} harness
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 */
export async function fixHarnessArch(harness, onLine = () => {}, opts = {}) {
  const offlineRes = await checkOfflinePackageAction(harness?.name, onLine, opts);
  if (offlineRes) return offlineRes;
  const act = harness?.fixArchAction;
  if (!act || !act.cmd) {
    onLine(`[${harness?.name || 'harness'}] ${act?.note || act?.label || 'No automated architecture fix available.'}`, false);
    return { ok: false, skipped: true };
  }
  onLine(`=== ${act.isCheckOnly ? 'Checking upstream update' : `Reinstalling native ${harness.hostArch}`} for ${harness.name} ===`, false);
  return approvedRunner(opts, onLine)(act.cmd, act.args || [], {
    cwd: opts.cwd ?? act.cwd,
    env: opts.env,
    onLine,
    signal: opts.signal,
  });
}

/**
 * Remove a duplicate or replaced harness installation cleanly.
 * Supports global npm uninstall, local npm wrapper directory + User PATH cleanup, or standalone shim deletion.
 *
 * @param {import('../types.js').RemoveAction | null} removeAction
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 * @feature subprocess
 * @boundary Uninstalls duplicate npm or standalone harness installations and cleans associated user PATH entries.
 */
export async function removeInstallAction(removeAction, onLine = () => {}, opts = {}) {
  if (!removeAction) {
    onLine('No automated removal action available for this installation.', true);
    return { ok: false, skipped: true };
  }

  if (removeAction.type === 'npm-global') {
    const offlineRes = await checkOfflinePackageAction(removeAction.pkg || 'npm', onLine, opts);
    if (offlineRes) return offlineRes;
    const npmArgs = ['uninstall', '-g'];
    if (removeAction.prefix) npmArgs.push('--prefix', removeAction.prefix);
    npmArgs.push(removeAction.pkg);
    return runStreamingCommand('npm', npmArgs, { onLine, signal: opts.signal });
  }

  if (removeAction.type === 'npm-local') {
    const offlineRes = await checkOfflinePackageAction(removeAction.pkg || 'npm', onLine, opts);
    if (offlineRes) return offlineRes;
    if (!removeAction.pkg || !removeAction.dir) {
      onLine('Cannot safely uninstall local npm copy: missing package name or directory.', true);
      return { ok: false, code: 1 };
    }
    return runStreamingCommand('npm', ['uninstall', removeAction.pkg], {
      cwd: removeAction.dir,
      onLine,
      signal: opts.signal,
    });
  }

  if (removeAction.type === 'local-npm-dir') {
    // Safety guard: never recursively delete a user project or git repository!
    const hasGit = fs.existsSync(path.join(removeAction.dir, '.git'));
    if (!removeAction.verifiedWrapper || hasGit) {
      if (removeAction.pkg) {
        const offlineRes = await checkOfflinePackageAction(removeAction.pkg || 'npm', onLine, opts);
        if (offlineRes) return { ...offlineRes, deletedDir: false };
        onLine(`Detected project directory (${removeAction.dir}) — running safe \`npm uninstall ${removeAction.pkg}\` instead of deleting directory.`, false);
        const uninstallRes = await runStreamingCommand('npm', ['uninstall', removeAction.pkg], {
          cwd: removeAction.dir,
          onLine,
          signal: opts.signal,
        });
        return { ...uninstallRes, deletedDir: false };
      }
      onLine(`Refusing to recursively delete non-wrapper directory: ${removeAction.dir}`, true);
      return { ok: false, code: 1, deletedDir: false };
    }
    let ok = true;
    let deletedDir = false;
    let cancelled = false;
    onLine(`Removing wrapper directory: ${removeAction.dir}`, false);
    try {
      fs.rmSync(removeAction.dir, { recursive: true, force: true });
      deletedDir = true;
      onLine(`Removed ${removeAction.dir}`, false);
    } catch (err) {
      onLine(`Failed to remove directory: ${err.message}`, true);
      ok = false;
    }

    if (removeAction.binDir && process.platform === 'win32') {
      const checkedBinDir = validateUserPathDir(String(removeAction.binDir), ';');
      const resolvedBinDir = checkedBinDir.ok ? path.resolve(checkedBinDir.dir) : '';
      const checkedResolved = checkedBinDir.ok ? validateUserPathDir(resolvedBinDir, ';') : checkedBinDir;
      if (!checkedResolved.ok) {
        onLine(checkedResolved.error, true);
        ok = false;
      } else {
        onLine(`Removing ${resolvedBinDir} from Windows User PATH…`, false);
        const res = await runStreamingCommand('pwsh', ['-NoProfile', '-Command', WIN_REMOVE_USER_PATH_PS_SCRIPT], {
          onLine,
          signal: opts.signal,
          env: { ...process.env, HM_REMOVE_PATH_DIR: resolvedBinDir },
        });
        if (res.cancelled || opts.signal?.aborted) {
          cancelled = true;
          ok = false;
        } else if (!res.ok) {
          ok = false;
        }
      }
    }
    return {
      ok,
      code: ok ? 0 : cancelled ? -1 : 1,
      ...(cancelled ? { cancelled: true } : {}),
      deletedDir,
    };
  }

  if (removeAction.type === 'file') {
    try {
      fs.rmSync(removeAction.filePath, { force: true });
      onLine(`Deleted ${removeAction.filePath}`, false);
      return { ok: true, code: 0 };
    } catch (err) {
      onLine(`Failed to delete ${removeAction.filePath}: ${err.message}`, true);
      return { ok: false, code: 1 };
    }
  }

  onLine(`Unsupported removal action type: ${/** @type {{ type?: string }} */ (removeAction).type}`, true);
  return { ok: false, code: 1 };
}

/**
 * Execute a deduplication removal plan sequentially, honoring cancellation signals
 * and applying `path.delimiter`-safe `PATH` cleanup after successful `local-npm-dir` removals.
 *
 * @param {Array<{ source?: string, index?: number, removeAction?: import('../types.js').RemoveAction | null }>} [items]
 * @param {{
 *   onLine?: (line: string, isErr?: boolean) => void,
 *   onItemStart?: ((item: any, idx: number) => void) | null,
 *   showHeaders?: boolean,
 *   signal?: AbortSignal | null,
 *   removeAction?: typeof removeInstallAction,
 *   env?: Record<string, string | undefined>,
 *   isWin?: boolean,
 *   delimiter?: string,
 *   mutationBatch?: any,
 * }} [opts]
 */
export async function runDedupeRemovalPlan(items = [], opts = {}) {
  const list = Array.isArray(items) ? items : [];
  const onLine = typeof opts.onLine === 'function' ? opts.onLine : () => {};
  const onItemStart = typeof opts.onItemStart === 'function' ? opts.onItemStart : null;
  const signal = opts.signal || null;
  const removeFn = typeof opts.removeAction === 'function' ? opts.removeAction : removeInstallAction;
  const env = opts.env || process.env;
  const pathOpts = {
    ...(typeof opts.isWin === 'boolean' ? { isWin: opts.isWin } : {}),
    ...(typeof opts.delimiter === 'string' ? { delimiter: opts.delimiter } : {}),
  };

  let allOk = true;
  const results = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (signal?.aborted) {
      return { ok: false, cancelled: true, results };
    }
    if (onItemStart) {
      onItemStart(item, i);
    } else if (opts.showHeaders !== false && item?.source) {
      onLine(`\n=== Removing ${item.source} ===`, false);
    }
    const action = item?.removeAction ?? null;
    // A shared `mutationBatch` lets a guarded remover take one snapshot for the whole plan.
    const res = await removeFn(action, onLine, { signal, ...(opts.mutationBatch ? { mutationBatch: opts.mutationBatch } : {}) });
    results.push({ item, res });
    if (
      action?.type === 'local-npm-dir' &&
      action.binDir &&
      (res?.deletedDir === true || (res?.ok && res.deletedDir !== false))
    ) {
      removeDirFromEnvPath(action.binDir, env, pathOpts);
    }
    if (res?.cancelled || signal?.aborted) {
      return {
        ok: false,
        cancelled: true,
        ...(list.length === 1 && results.length === 1
          ? {
              ...(res?.code !== undefined ? { code: res.code } : {}),
              ...(res?.signal !== undefined ? { signal: res.signal } : {}),
            }
          : {}),
        results,
      };
    }
    if (!res?.ok) {
      allOk = false;
      continue;
    }
  }
  const singleRes = list.length === 1 && results.length === 1 ? results[0]?.res : null;
  return {
    ok: allOk,
    cancelled: false,
    ...(singleRes && typeof singleRes === 'object'
      ? {
          ...(singleRes.code !== undefined ? { code: singleRes.code } : {}),
          ...(singleRes.signal !== undefined ? { signal: singleRes.signal } : {}),
          ...(singleRes.error !== undefined ? { error: singleRes.error } : {}),
          ...(singleRes.skipped !== undefined ? { skipped: singleRes.skipped } : {}),
        }
      : {}),
    results,
  };
}

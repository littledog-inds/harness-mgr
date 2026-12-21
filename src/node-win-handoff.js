// Windows in-place Node.js self-lock detection, pre-flight lock-holder probing,
// side-by-side version-manager migration guidance, and detached PowerShell handoff (#1060).
// Zero runtime npm dependencies.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { readRegularFileNoFollowSafe, writeFileAtomic } from './fs-safe.js';
import { redactSensitiveOutput } from './redaction.js';
import { validateNodeUpgradeSteps } from './doctor-fix-node.js';
import { hostProbesAllowed } from './node-runtime.js';
import { stripExtendedWinDrivePrefix } from './node-win-paths.js';
import { collectExcludedCheckoutDirs, isPathInsideExcludedCheckout } from './mux/detect.js';
import { resolveSafeExternalCommand } from './safe-env.js';
import { getEnvCaseInsensitive } from './win-system-exe.js';
import { resolveAuthoritativeWindowsSystemRoot } from './win-system-root.js';
import {
  WINDOWS_NODE_HANDOFF_SCRIPT,
  WINDOWS_NODE_HANDOFF_WORKER_SCRIPT,
  WINDOWS_NODE_LOCK_HOLDERS_SCRIPT,
  buildSideBySideManagerOptions,
  formatPowerShellExeCommand,
  formatWinInstallDirDisplay,
  getWinNodeInstallDir,
  isPathInsideWinInstallDir,
  normalizeWinNodePath,
  parseNodeLockHolders,
  sanitizeWindowsGuidanceText,
  sanitizeWindowsManualCommands,
  summarizeNodeCommandHint,
} from './node-win-handoff-scripts.js';

export {
  WINDOWS_NODE_HANDOFF_SCRIPT,
  WINDOWS_NODE_HANDOFF_WORKER_SCRIPT,
  WINDOWS_NODE_LOCK_HOLDERS_SCRIPT,
  buildSideBySideManagerOptions,
  formatPowerShellExeCommand,
  getWinNodeInstallDir,
  isPathInsideWinInstallDir,
  normalizeWinNodePath,
  parseNodeLockHolders,
  sanitizeWindowsGuidanceText,
  sanitizeWindowsManualCommands,
  summarizeNodeCommandHint,
};

export const IN_PLACE_WIN_NODE_MANAGERS = Object.freeze(new Set(['winget', 'choco', 'official']));
export const SIDE_BY_SIDE_WIN_NODE_MANAGERS = Object.freeze(new Set(['fnm', 'volta', 'mise', 'nvm-windows']));

const WIN_UNC_RE = /^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i;
const WIN_ABS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_LOCK_PROBE_BUFFER_BYTES = 2 * 1024 * 1024;
const DEFAULT_LOCK_PROBE_TIMEOUT_MS = 5000;
const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 20000;

function extractTargetFields(target) {
  const managerId = String(target?.nodeRuntime?.managerId || target?.nodeRuntime?.manager?.id || target?.managerId || '').trim();
  const activePath = String(
    target?.activePath || target?.nodeRuntime?.execPath || target?.execPath || ''
  ).trim();
  const upgradeSteps = Array.isArray(target?.updateAction?.upgradeSteps)
    ? target.updateAction.upgradeSteps
    : Array.isArray(target?.upgradeSteps)
      ? target.upgradeSteps
      : Array.isArray(target?.nodeRuntime?.upgrade?.steps)
        ? target.nodeRuntime.upgrade.steps
        : [];
  const packageName =
    typeof target?.packageName === 'string' && target.packageName.trim()
      ? target.packageName.trim()
      : typeof target?.nodeRuntime?.manager?.packageName === 'string' && target.nodeRuntime.manager.packageName.trim()
        ? target.nodeRuntime.manager.packageName.trim()
        : typeof target?.wingetPackageId === 'string' && target.wingetPackageId.trim()
          ? target.wingetPackageId.trim()
          : null;
  const wingetPackageId =
    typeof target?.wingetPackageId === 'string' && target.wingetPackageId.trim()
      ? target.wingetPackageId.trim()
      : managerId === 'winget'
        ? packageName
        : null;
  return { managerId, activePath, upgradeSteps, packageName, wingetPackageId };
}

/**
 * Detect whether upgrading Node.js would hit the Windows in-place MSI/WinGet self-lock condition:
 * 1. Platform is `win32`.
 * 2. The active Node.js manager is an in-place Windows package/MSI updater (`winget`, `choco`, `official`),
 *    NOT a side-by-side version manager (`fnm`, `volta`, `mise`, `nvm-windows`) or `scoop`.
 * 3. `process.execPath` (resolved via realpath when available) lives inside the same Node.js install directory
 *    being upgraded.
 *
 * @param {Record<string, any> | null | undefined} target
 * @param {{ platform?: string, execPath?: string, realpathSync?: ((p: string) => string) | null, env?: Record<string, string | undefined> }} [opts]
 */
export function detectWindowsNodeSelfLock(target, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const { managerId, activePath, upgradeSteps, packageName, wingetPackageId } = extractTargetFields(target);
  const currentExecRaw = typeof opts.execPath === 'string' ? opts.execPath : process.execPath;

  const base = {
    selfLocked: false,
    canHandoff: false,
    reason: 'not-applicable',
    managerId: managerId || 'unknown',
    packageName,
    wingetPackageId,
    targetInstallDir: null,
    targetInstallDirDisplay: null,
    targetNodeExe: null,
    currentExecPath: null,
    upgradeStep: null,
  };

  if (platform !== 'win32') return { ...base, reason: 'non-windows' };
  if (!managerId || SIDE_BY_SIDE_WIN_NODE_MANAGERS.has(managerId) || !IN_PLACE_WIN_NODE_MANAGERS.has(managerId)) {
    return { ...base, reason: 'not-in-place-manager' };
  }

  const pathOpts = { platform: 'win32', realpathSync: opts.realpathSync };
  const targetInstallDir = getWinNodeInstallDir(activePath, pathOpts);
  const targetInstallDirDisplay = formatWinInstallDirDisplay(activePath);
  const currentExecPath = normalizeWinNodePath(currentExecRaw, pathOpts);

  if (!targetInstallDir || !currentExecPath) {
    return { ...base, reason: 'unresolvable-path', targetInstallDir, targetInstallDirDisplay, currentExecPath };
  }
  if (!isPathInsideWinInstallDir(currentExecRaw, targetInstallDir, pathOpts)) {
    return { ...base, reason: 'different-install-dir', targetInstallDir, targetInstallDirDisplay, currentExecPath };
  }

  const validWinget = managerId === 'winget' && validateNodeUpgradeSteps('winget', upgradeSteps).ok;
  const step0 = validWinget ? upgradeSteps[0] : null;
  const upgradeStep = step0
    ? { cmd: step0.cmd, args: [...step0.args], label: [step0.cmd, ...step0.args].join(' ') }
    : null;

  return {
    selfLocked: true,
    canHandoff: Boolean(upgradeStep),
    reason: upgradeStep ? 'win-inplace-self-lock' : 'win-inplace-self-lock-manual',
    managerId,
    packageName,
    wingetPackageId,
    targetInstallDir,
    targetInstallDirDisplay: targetInstallDirDisplay || targetInstallDir,
    targetNodeExe: activePath || null,
    currentExecPath,
    upgradeStep,
  };
}

function isSafeAbsoluteWinExe(raw, expectedBasenameRe = null) {
  if (typeof raw !== 'string') return false;
  const trimmed = stripExtendedWinDrivePrefix(raw.trim());
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || WIN_UNC_RE.test(trimmed)) return false;
  if (!WIN_ABS_DRIVE_RE.test(trimmed) && !trimmed.startsWith('/')) return false;
  if (expectedBasenameRe) {
    const base = path.win32.basename(trimmed.replace(/\//g, '\\'));
    if (!expectedBasenameRe.test(base)) return false;
  }
  return true;
}

function isSafeHmEntryScript(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = stripExtendedWinDrivePrefix(raw.trim());
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || WIN_UNC_RE.test(trimmed)) return false;
  if (!WIN_ABS_DRIVE_RE.test(trimmed) && !trimmed.startsWith('/')) return false;
  return /\.(?:m?js|cjs)$/i.test(trimmed);
}

/**
 * Resolve a trusted absolute path to `pwsh.exe` (preferred) or Windows PowerShell 5.1
 * (`<Drive>:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`), excluding CWD,
 * CWD subdirectories, and symlinked project-local executables via `resolveSafeExternalCommand`.
 *
 * @param {{
 *   powershellBin?: string | null,
 *   resolveWindowsCommand?: ((cmd: string, opts?: any) => any) | null,
 *   resolveWindowsPowerShellExe?: ((opts?: any) => string | null) | null,
 *   fs?: any,
 *   env?: Record<string, string | undefined>,
 *   cwd?: string,
 *   processCwd?: string,
 * }} [opts]
 * @returns {string | null}
 */
export function resolveHandoffPowerShell(opts = {}) {
  if (typeof opts.powershellBin === 'string' && opts.powershellBin.trim()) {
    return isSafeAbsoluteWinExe(opts.powershellBin, /^(?:pwsh|powershell)\.exe$/i)
      ? opts.powershellBin.trim()
      : null;
  }
  if (typeof opts.resolveWindowsCommand === 'function') {
    const resolved = opts.resolveWindowsCommand('pwsh', { env: opts.env, cwd: opts.cwd, fs: opts.fs });
    if (
      resolved &&
      !resolved.blockedCwdShadow &&
      !resolved.isBatch &&
      isSafeAbsoluteWinExe(resolved.path, /^pwsh\.exe$/i)
    ) {
      return resolved.path.trim();
    }
  } else {
    const pwsh = resolveSafeExternalCommand('pwsh', {
      platform: 'win32',
      env: opts.env,
      cwd: opts.cwd,
      processCwd: opts.processCwd,
      fs: opts.fs,
    });
    if (pwsh && isSafeAbsoluteWinExe(pwsh, /^pwsh\.exe$/i)) return pwsh;
  }
  if (typeof opts.resolveWindowsPowerShellExe === 'function') {
    const ps = opts.resolveWindowsPowerShellExe({ env: opts.env, cwd: opts.cwd, fs: opts.fs });
    return isSafeAbsoluteWinExe(ps, /^powershell\.exe$/i) ? ps.trim() : null;
  }
  const sysRoot = resolveAuthoritativeWindowsSystemRoot({ fs: opts.fs });
  if (!sysRoot) return null;
  const candidate = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const fsOps = opts.fs || fs;
  try {
    return fsOps.statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function buildSanitizedPowerShellEnv(baseEnv, psBin, opts = {}) {
  const out = {};
  const stripHandoff = Boolean(opts.stripHandoff);
  for (const [k, v] of Object.entries(baseEnv || process.env)) {
    if (/^PSModulePath$/i.test(k)) continue;
    if (stripHandoff && /^HM_HANDOFF_/i.test(k)) continue;
    out[k] = v;
  }
  const moduleDirs = [];
  if (typeof psBin === 'string' && psBin.trim()) {
    moduleDirs.push(path.win32.join(path.win32.dirname(psBin.trim()), 'Modules'));
  }
  const sysRoot = resolveAuthoritativeWindowsSystemRoot({ fs: opts.fs });
  if (sysRoot) {
    const sysMods = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
    if (!moduleDirs.some((d) => d.toLowerCase() === sysMods.toLowerCase())) {
      moduleDirs.push(sysMods);
    }
  }
  out.PSModulePath = moduleDirs.join(';');
  return out;
}

function resolveWindowsAppsWingetAlias(opts = {}) {
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : process.cwd();
  const excludedRoots = collectExcludedCheckoutDirs({ cwd, processCwd: opts.processCwd }, fsOps, true);
  const localAppData = String(getEnvCaseInsensitive(env, 'LOCALAPPDATA') || '').trim();
  const rawPath = String(getEnvCaseInsensitive(env, 'PATH') || '');
  const candidates = [];
  if (localAppData && WIN_ABS_DRIVE_RE.test(localAppData) && !CONTROL_CHAR_RE.test(localAppData)) {
    candidates.push(path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'winget.exe'));
  }
  for (const rawDir of rawPath.split(';')) {
    const dir = rawDir.replace(/^"|"$/g, '').trim();
    if (!dir || !WIN_ABS_DRIVE_RE.test(dir) || CONTROL_CHAR_RE.test(dir) || WIN_UNC_RE.test(dir)) continue;
    const norm = dir.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
    if (!norm.endsWith('/microsoft/windowsapps')) continue;
    candidates.push(path.win32.join(dir, 'winget.exe'));
  }
  const seen = new Set();
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (!isSafeAbsoluteWinExe(candidate, /^winget\.exe$/i)) continue;
    if (isPathInsideExcludedCheckout(candidate, excludedRoots, fsOps, true)) continue;
    try {
      if (typeof fsOps.lstatSync === 'function') {
        const lst = fsOps.lstatSync(candidate);
        if (lst && (!lst.isDirectory || !lst.isDirectory())) return candidate;
      }
    } catch {
      // Alias does not exist at this WindowsApps location; check next candidate.
    }
  }
  return null;
}

/**
 * Resolve a trusted absolute path to Windows `winget.exe` outside CWD and checkout subdirectories
 * (including WindowsApps app execution aliases) so the detached PowerShell helper never executes
 * a project-local or CWD-shadowed `winget`.
 *
 * @param {{
 *   wingetBin?: string | null,
 *   resolveWindowsCommand?: ((cmd: string, opts?: any) => any) | null,
 *   fs?: any,
 *   env?: Record<string, string | undefined>,
 *   cwd?: string,
 *   processCwd?: string,
 * }} [opts]
 * @returns {string | null}
 */
export function resolveHandoffWinget(opts = {}) {
  if (typeof opts.wingetBin === 'string' && opts.wingetBin.trim()) {
    return isSafeAbsoluteWinExe(opts.wingetBin, /^winget\.exe$/i) ? opts.wingetBin.trim() : null;
  }
  if (typeof opts.resolveWindowsCommand === 'function') {
    const resolved = opts.resolveWindowsCommand('winget', { env: opts.env, cwd: opts.cwd, fs: opts.fs });
    if (
      resolved &&
      !resolved.blockedCwdShadow &&
      !resolved.isBatch &&
      isSafeAbsoluteWinExe(resolved.path, /^winget\.exe$/i)
    ) {
      return resolved.path.trim();
    }
    return null;
  }
  const resolved = resolveSafeExternalCommand('winget', {
    platform: 'win32',
    env: opts.env,
    cwd: opts.cwd,
    processCwd: opts.processCwd,
    fs: opts.fs,
  });
  if (resolved && isSafeAbsoluteWinExe(resolved, /^winget\.exe$/i)) return resolved;
  return resolveWindowsAppsWingetAlias(opts);
}

/**
 * Pre-flight query for running Windows `node.exe` processes in `targetInstallDir` (excluding `currentPid`).
 *
 * @param {string | null | undefined} targetInstallDir
 * @param {{
 *   platform?: string,
 *   targetInstallDirDisplay?: string | null,
 *   currentPid?: number,
 *   env?: Record<string, string | undefined>,
 *   signal?: AbortSignal,
 *   timeoutMs?: number,
 *   execFileFn?: typeof execFile,
 *   powershellBin?: string | null,
 *   resolveWindowsCommand?: any,
 *   resolveWindowsPowerShellExe?: any,
 *   realpathSync?: ((p: string) => string) | null,
 *   fs?: any,
 * }} [opts]
 * @feature subprocess
 * @boundary Queries running Windows node.exe processes via trusted PowerShell (shell: false, -NoProfile -NonInteractive, static script) to warn about MSI lock holders before detached handoff.
 */
export async function queryWindowsNodeLockHolders(targetInstallDir, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform !== 'win32' || !targetInstallDir) {
    return { available: false, incomplete: false, uninspectedCount: 0, lockHolders: [], warning: null, error: null };
  }
  if (!hostProbesAllowed() || !hostProbesAllowed(opts.env || process.env)) {
    return {
      available: false,
      incomplete: false,
      uninspectedCount: 0,
      lockHolders: [],
      warning: null,
      error: 'Host process probes are disabled in this session.',
    };
  }
  const psBin = resolveHandoffPowerShell(opts);
  if (!psBin) {
    return {
      available: false,
      incomplete: false,
      uninspectedCount: 0,
      lockHolders: [],
      warning: null,
      error: 'Could not locate pwsh.exe or powershell.exe for pre-flight lock-holder check.',
    };
  }
  const execFn = typeof opts.execFileFn === 'function' ? opts.execFileFn : execFile;
  const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_LOCK_PROBE_TIMEOUT_MS;
  const args = ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_NODE_LOCK_HOLDERS_SCRIPT];
  const probeEnv = buildSanitizedPowerShellEnv(opts.env || process.env, psBin, { fs: opts.fs });

  return new Promise((resolve) => {
    try {
      execFn(
        psBin,
        args,
        {
          shell: false,
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: MAX_LOCK_PROBE_BUFFER_BYTES,
          env: probeEnv,
          signal: opts.signal,
        },
        (err, stdout) => {
          if (err) {
            resolve({
              available: false,
              incomplete: false,
              uninspectedCount: 0,
              lockHolders: [],
              warning: null,
              error: `Pre-flight node.exe lock check failed: ${err.message || String(err)}`,
            });
            return;
          }
          resolve(
            parseNodeLockHolders(String(stdout ?? ''), {
              targetInstallDir,
              targetInstallDirDisplay: opts.targetInstallDirDisplay || targetInstallDir,
              currentPid: opts.currentPid,
              realpathSync: opts.realpathSync,
            })
          );
        }
      );
    } catch (err) {
      resolve({
        available: false,
        incomplete: false,
        uninspectedCount: 0,
        lockHolders: [],
        warning: null,
        error: `Pre-flight node.exe lock check failed: ${err?.message || String(err)}`,
      });
    }
  });
}

/**
 * Plan a detached PowerShell handoff for a Windows in-place Node.js upgrade.
 * Pure & deterministic (no spawning). Validates allowlisted upgrade argv, trusted `winget.exe` path,
 * and strict integer PID.
 *
 * @param {Record<string, any> | null | undefined} target
 * @param {{
 *   platform?: string,
 *   execPath?: string,
 *   parentPid?: number,
 *   relaunch?: boolean,
 *   noInput?: boolean,
 *   relaunchCwd?: string | null,
 *   hmEntryScript?: string | null,
 *   lockHolders?: Array<{ pid: number, parentPid: number | null, parentName: string | null, executablePath: string, hint: string }>,
 *   existingVersionManager?: string | null,
 *   powershellBin?: string | null,
 *   wingetBin?: string | null,
 *   resolveWindowsCommand?: any,
 *   resolveWindowsPowerShellExe?: any,
 *   realpathSync?: ((p: string) => string) | null,
 *   env?: Record<string, string | undefined>,
 *   cwd?: string,
 *   fs?: any,
 * }} [opts]
 */
export function buildWindowsNodeHandoffPlan(target, opts = {}) {
  const selfLock = detectWindowsNodeSelfLock(target, opts);
  const probesAllowed = hostProbesAllowed() && hostProbesAllowed(opts.env || process.env);
  const wingetExe = selfLock.selfLocked && probesAllowed ? resolveHandoffWinget(opts) : null;
  const wingetTrusted = selfLock.selfLocked ? Boolean(wingetExe) : true;
  const sideBySideOptions = buildSideBySideManagerOptions({
    managerId: selfLock.managerId,
    packageName: selfLock.packageName,
    wingetPackageId: selfLock.wingetPackageId,
    existingVersionManager: opts.existingVersionManager || null,
    wingetTrusted,
    wingetExe,
    hostDiscoveryDisabled: !probesAllowed,
  });
  const lockHolders = Array.isArray(opts.lockHolders) ? opts.lockHolders : [];
  const makeGuided = (extra = {}) => ({
    needed: true,
    selfLocked: true,
    canHandoff: false,
    mode: 'guided-self-lock',
    selfLock,
    parentPid: null,
    relaunch: Boolean(opts.relaunch),
    noInput: Boolean(opts.noInput),
    relaunchCwd: null,
    nodeExe: null,
    hmEntryScript: null,
    command: null,
    wingetExe,
    wingetTrusted,
    args: null,
    handoffEnv: null,
    upgradeStep: null,
    lockHolders,
    sideBySideOptions,
    error: null,
    ...extra,
  });

  if (!selfLock.selfLocked) {
    return {
      ...makeGuided({ needed: false, selfLocked: false, mode: 'inline', relaunch: false, lockHolders: [] }),
    };
  }

  const parentPid = Number.isInteger(opts.parentPid) ? opts.parentPid : process.pid;
  const validPid = Number.isInteger(parentPid) && parentPid > 0 && parentPid <= 0x7fffffff;
  const relaunch = Boolean(opts.relaunch);

  if (!probesAllowed) {
    return makeGuided({
      parentPid: validPid ? parentPid : null,
      error: 'Host discovery is disabled in this session; PowerShell and WinGet were not probed.',
    });
  }

  if (!selfLock.canHandoff || !selfLock.upgradeStep) {
    return makeGuided({
      parentPid: validPid ? parentPid : null,
      ...(selfLock.managerId === 'winget' && !wingetTrusted
        ? { error: 'Could not locate a trusted winget.exe outside the current working directory.' }
        : {}),
    });
  }
  if (!validPid) {
    return makeGuided({
      upgradeStep: selfLock.upgradeStep,
      error: 'Invalid current process PID for detached Windows handoff.',
    });
  }

  const psBin = resolveHandoffPowerShell(opts);
  if (!psBin) {
    return makeGuided({
      parentPid,
      upgradeStep: selfLock.upgradeStep,
      error: 'Could not locate pwsh.exe or powershell.exe for detached handoff.',
    });
  }

  if (!wingetExe) {
    return makeGuided({
      parentPid,
      command: psBin,
      error: 'Could not locate a trusted winget.exe outside the current working directory.',
    });
  }

  const rawRelaunchCwd = typeof opts.relaunchCwd === 'string' && opts.relaunchCwd.trim()
    ? opts.relaunchCwd.trim()
    : typeof opts.cwd === 'string' && opts.cwd.trim()
      ? opts.cwd.trim()
      : process.cwd();
  const relaunchCwd = rawRelaunchCwd && !CONTROL_CHAR_RE.test(rawRelaunchCwd) ? rawRelaunchCwd : '';
  // Validate extended drive paths (`\\?\C:\...`) via stripped drive check, but preserve the trimmed original path
  // so Windows paths exceeding MAX_PATH keep their `\\?\` prefix for filesystem checks in the PowerShell worker.
  const nodeExe = isSafeAbsoluteWinExe(selfLock.targetNodeExe, /^node\.exe$/i) ? selfLock.targetNodeExe.trim() : '';
  const rawEntry = typeof opts.hmEntryScript === 'string' ? opts.hmEntryScript : process.argv[1];
  const hmEntryScript = isSafeHmEntryScript(rawEntry) ? rawEntry.trim() : '';
  const noInput = Boolean(opts.noInput);
  const args = ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', WINDOWS_NODE_HANDOFF_SCRIPT];
  const handoffEnv = {
    HM_HANDOFF_PARENT_PID: String(parentPid),
    HM_HANDOFF_PS_EXE: psBin,
    HM_HANDOFF_CMD: selfLock.upgradeStep.cmd,
    HM_HANDOFF_WINGET_EXE: wingetExe,
    HM_HANDOFF_ARGS_JSON: JSON.stringify(selfLock.upgradeStep.args),
    HM_HANDOFF_RELAUNCH: relaunch ? '1' : '0',
    HM_HANDOFF_NO_INPUT: noInput ? '1' : '0',
    ...(relaunch && relaunchCwd ? { HM_HANDOFF_RELAUNCH_CWD: relaunchCwd } : {}),
    ...(relaunch && nodeExe ? { HM_HANDOFF_NODE_EXE: nodeExe } : {}),
    ...(relaunch && hmEntryScript ? { HM_HANDOFF_HM_ENTRY: hmEntryScript } : {}),
  };

  return {
    needed: true,
    selfLocked: true,
    canHandoff: true,
    mode: 'detached-powershell',
    selfLock,
    parentPid,
    relaunch,
    noInput,
    relaunchCwd: relaunch && relaunchCwd ? relaunchCwd : null,
    nodeExe: relaunch && nodeExe ? nodeExe : null,
    hmEntryScript: relaunch && hmEntryScript ? hmEntryScript : null,
    command: psBin,
    wingetExe,
    wingetTrusted,
    args,
    handoffEnv,
    upgradeStep: selfLock.upgradeStep,
    lockHolders,
    sideBySideOptions,
    error: null,
  };
}

function validateHandoffSpawnPlan(plan) {
  if (!plan || !plan.canHandoff || !plan.upgradeStep || !plan.command || !plan.wingetExe || !Array.isArray(plan.args)) {
    return plan?.error || 'Detached Windows Node.js handoff plan is not runnable.';
  }
  const stepCheck = validateNodeUpgradeSteps('winget', [plan.upgradeStep]);
  if (!stepCheck.ok) return stepCheck.error;
  if (!Number.isInteger(plan.parentPid) || plan.parentPid <= 0 || plan.parentPid > 0x7fffffff) {
    return 'Invalid parent PID for detached handoff.';
  }
  if (
    plan.args.length !== 5 ||
    plan.args[0] !== '-NoProfile' ||
    plan.args[1] !== '-NoLogo' ||
    plan.args[2] !== '-NonInteractive' ||
    plan.args[3] !== '-Command' ||
    plan.args[4] !== WINDOWS_NODE_HANDOFF_SCRIPT
  ) {
    return 'Refused tampered detached PowerShell handoff arguments.';
  }
  if (!isSafeAbsoluteWinExe(plan.command, /^(?:pwsh|powershell)\.exe$/i)) {
    return 'Refused invalid PowerShell executable path.';
  }
  if (!isSafeAbsoluteWinExe(plan.wingetExe, /^winget\.exe$/i)) {
    return 'Refused invalid or unresolved winget.exe path.';
  }
  return null;
}

function bootstrapDiagnostic(raw, token = '') {
  const text = String(raw || '').slice(0, 4096);
  return redactSensitiveOutput(token ? text.replaceAll(token, '[redacted]') : text, {
    sanitizeUntrustedMetadata: true,
  }).replace(/[a-z]:[\\/]Users[\\/][^\\/\r\n]+/gi, '~')
    .replace(/\s+/g, ' ').trim().slice(0, 4096);
}

function createHandoffGate() {
  const token = crypto.randomBytes(16).toString('hex');
  // Match PowerShell's expanded $PSScriptRoot even when TEMP uses an 8.3 alias.
  const tempDir = fs.realpathSync.native(os.tmpdir());
  let dir = fs.mkdtempSync(path.join(tempDir, 'hm-node-handoff-'));
  const privateWrite = { mode: 0o600, mkdir: false, expectedHash: null };
  try {
    // Windows inherits the user's temp ACL. Fail closed on POSIX permission errors.
    if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
    writeFileAtomic(path.join(dir, 'worker.ps1'), WINDOWS_NODE_HANDOFF_WORKER_SCRIPT, privateWrite);
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  const file = path.join(dir, 'go.flag');
  const pidFile = path.join(dir, 'worker.pid');
  return {
    file,
    tempDir,
    token,
    readWorkerPid() {
      const result = readRegularFileNoFollowSafe(pidFile, { maxBytes: 32 });
      if (result.status !== 'ok') return { error: result.status };
      const pid = Number(result.raw.trim());
      if (result.truncated || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return { error: 'invalid' };
      return { pid };
    },
    arm() {
      try {
        writeFileAtomic(file, `${token}\n`, privateWrite);
        return true;
      } catch {
        return false;
      }
    },
    cleanup() {
      if (!dir) return;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort temp gate cleanup.
      }
      dir = null;
    },
  };
}

/**
 * Spawn the PowerShell bootstrapper after re-verifying every allowlist invariant.
 * Uses `shell: false`, honors sandbox and AbortSignal guards, waits for bootstrap
 * exit 0 before arming the single-use handoff gate and calling `child.unref()`, and stops + refuses
 * the gate on timeout, abort, or error.
 *
 * @param {ReturnType<typeof buildWindowsNodeHandoffPlan>} plan
 * @param {{
 *   dryRun?: boolean,
 *   spawnFn?: typeof spawn,
 *   env?: Record<string, string | undefined>,
 *   signal?: AbortSignal | null,
 *   bootstrapTimeoutMs?: number,
 * }} [opts]
 * @returns {Promise<{ ok: boolean, handedOff: boolean, dryRun?: boolean, cancelled?: boolean, pid?: number | null, command?: string | null, args?: string[] | null, error?: string | null }>}
 * @feature subprocess
 * @boundary Runs a noninteractive PowerShell bootstrapper (shell: false) that starts a separate interactive worker. The worker waits for hm to exit and checks the gate token before running the exact allowlisted winget.exe Node.js upgrade argv.
 */
export async function spawnWindowsNodeHandoff(plan, opts = {}) {
  if (!hostProbesAllowed() || !hostProbesAllowed(opts.env || process.env)) {
    return { ok: false, handedOff: false, error: 'Host Node.js updates are disabled in this session.' };
  }
  const invalidReason = validateHandoffSpawnPlan(plan);
  if (invalidReason) return { ok: false, handedOff: false, error: invalidReason };
  if (opts.signal?.aborted) {
    return { ok: false, handedOff: false, cancelled: true, error: 'Detached Node.js handoff aborted.' };
  }
  if (opts.dryRun) {
    return { ok: true, handedOff: false, dryRun: true, pid: null, command: plan.command, args: [...plan.args], error: null };
  }

  let gate;
  try {
    gate = createHandoffGate();
  } catch (err) {
    return { ok: false, handedOff: false, error: `Failed to prepare private handoff files: ${bootstrapDiagnostic(err?.code || err?.message)}` };
  }

  const spawnImpl = typeof opts.spawnFn === 'function' ? opts.spawnFn : spawn;
  const relaunchCwd =
    plan.relaunch && typeof plan.relaunchCwd === 'string' && plan.relaunchCwd.trim() && !CONTROL_CHAR_RE.test(plan.relaunchCwd)
      ? plan.relaunchCwd.trim()
      : '';
  const nodeExe = plan.relaunch && isSafeAbsoluteWinExe(plan.nodeExe, /^node\.exe$/i) ? plan.nodeExe.trim() : '';
  const hmEntry = plan.relaunch && isSafeHmEntryScript(plan.hmEntryScript) ? plan.hmEntryScript.trim() : '';
  const cleanBaseEnv = buildSanitizedPowerShellEnv(opts.env || process.env, plan.command, { stripHandoff: true });
  const childEnv = {
    ...cleanBaseEnv,
    HM_HANDOFF_PARENT_PID: String(plan.parentPid),
    HM_HANDOFF_PS_EXE: plan.command,
    HM_HANDOFF_CMD: plan.upgradeStep.cmd,
    HM_HANDOFF_WINGET_EXE: plan.wingetExe,
    HM_HANDOFF_ARGS_JSON: JSON.stringify(plan.upgradeStep.args),
    HM_HANDOFF_RELAUNCH: plan.relaunch ? '1' : '0',
    HM_HANDOFF_NO_INPUT: plan.noInput ? '1' : '0',
    HM_HANDOFF_GATE_FILE: gate.file,
    HM_HANDOFF_GATE_TOKEN: gate.token,
    ...(relaunchCwd ? { HM_HANDOFF_RELAUNCH_CWD: relaunchCwd } : {}),
    ...(nodeExe ? { HM_HANDOFF_NODE_EXE: nodeExe } : {}),
    ...(hmEntry ? { HM_HANDOFF_HM_ENTRY: hmEntry } : {}),
  };
  const timeoutMs =
    Number.isInteger(opts.bootstrapTimeoutMs) && opts.bootstrapTimeoutMs > 0
      ? opts.bootstrapTimeoutMs
      : DEFAULT_BOOTSTRAP_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;
    const stderr = new Uint8Array(4096);
    let length = 0;
    let truncated = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener?.('abort', onAbort);
      child?.stderr?.destroy?.();
      child?.unref?.();
      if (!result.ok) gate.cleanup();
      resolve(result);
    };
    const fail = (message, cancelled = false) => {
      // Drop a partial line at the capture boundary rather than exposing a split credential.
      const raw = Buffer.from(stderr.subarray(0, length)).toString('utf8');
      const detail = bootstrapDiagnostic(truncated ? raw.slice(0, raw.lastIndexOf('\n') + 1) : raw, gate.token);
      finish({ ok: false, handedOff: false, cancelled, error: detail ? `${message} ${detail}` : message });
    };
    const stop = () => {
      try { child?.kill?.(); } catch { /* The worker still needs a gate token to proceed. */ }
    };
    const onAbort = () => {
      if (settled) return;
      stop();
      fail('Detached Node.js handoff aborted.', true);
    };

    try {
      child = spawnImpl(plan.command, [...plan.args], {
        // Use the same canonical TEMP as the gate, even through a junction. Only the
        // interactive Start-Process worker needs to outlive hm, not this bootstrapper.
        cwd: gate.tempDir,
        detached: false,
        shell: false,
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        env: childEnv,
      });
    } catch (err) {
      fail(bootstrapDiagnostic(err?.message || err, gate.token));
      return;
    }

    if (!child || typeof child.once !== 'function') {
      fail('Could not monitor the PowerShell bootstrapper.');
      return;
    }
    child.stderr?.on('data', (chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const copied = bytes.copy(stderr, length);
      length += copied;
      if (copied < bytes.length) truncated = true;
    });
    child.stderr?.once('error', () => {
      if (settled) return;
      stop();
      fail('Failed to read PowerShell bootstrapper diagnostics.');
    });
    child.once('error', (err) => fail(bootstrapDiagnostic(err?.message || err, gate.token)));
    // Wait for the pipe to drain, including any diagnostics written just before exit.
    child.once(child.stderr ? 'close' : 'exit', (code, signal) => {
      if (settled) return;
      if (code !== 0 || signal) {
        const detail = signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`;
        fail(`Detached PowerShell bootstrapper failed to start the interactive upgrade console (${detail}).`);
        return;
      }
      const { pid, error } = gate.readWorkerPid();
      if (!pid) {
        fail(`PowerShell exited without worker readiness (worker.pid: ${error}).`);
        return;
      }
      if (!gate.arm()) {
        fail('Failed to acknowledge detached PowerShell upgrade handoff (could not create go.flag).');
        return;
      }
      finish({ ok: true, handedOff: true, pid, command: plan.command, args: [...plan.args], error: null });
    });
    timer = setTimeout(() => {
      stop();
      fail('Timed out waiting for detached PowerShell bootstrapper to launch the interactive upgrade console.');
    }, timeoutMs);
    opts.signal?.addEventListener?.('abort', onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
  });
}

/**
 * Format structured handoff metadata for `--json` output (never spawns).
 *
 * @param {ReturnType<typeof buildWindowsNodeHandoffPlan>} plan
 * @param {{ warning?: string | null, available?: boolean, incomplete?: boolean, error?: string | null } | null} [lockCheck]
 */
export function formatWindowsHandoffJson(plan, lockCheck = null) {
  return {
    selfLocked: Boolean(plan?.selfLocked),
    canHandoff: Boolean(plan?.canHandoff),
    mode: plan?.mode || 'inline',
    managerId: plan?.selfLock?.managerId || 'unknown',
    installDir: plan?.selfLock?.targetInstallDirDisplay || null,
    relaunch: Boolean(plan?.relaunch),
    command: plan?.command || null,
    wingetExe: plan?.wingetExe || null,
    args: Array.isArray(plan?.args) ? [...plan.args] : null,
    upgradeCommand: plan?.upgradeStep?.label || null,
    upgradeArgv: plan?.upgradeStep ? [plan.upgradeStep.cmd, ...plan.upgradeStep.args] : null,
    lockCheckAvailable: lockCheck ? Boolean(lockCheck.available) : false,
    lockCheckIncomplete: lockCheck ? Boolean(lockCheck.incomplete) : false,
    lockHolders: Array.isArray(plan?.lockHolders) ? plan.lockHolders : [],
    lockHolderWarning: lockCheck?.warning || null,
    sideBySideSummary: plan?.sideBySideOptions?.summary || null,
    sideBySideNoStackingNote: plan?.sideBySideOptions?.noStackingNote || null,
    sideBySideManagers: Array.isArray(plan?.sideBySideOptions?.managers) ? plan.sideBySideOptions.managers : [],
  };
}

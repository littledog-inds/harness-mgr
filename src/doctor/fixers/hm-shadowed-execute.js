// Doctor fixers: shadowed hm install fixer, locked execution with per-action re-verification.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { IS_WIN } from '../../platform.js';
import { acquireWriterLock } from '../../file-lock.js';
import { isPathInsideDir, lstatSafe } from '../../fs-safe.js';
import {
  buildBrewRemovalRoots,
  buildNpmRemovalRoots,
  detectNpmUninstallIdentityDrift,
  doesHmRemovalOverlapKeep,
  projectHmInstallSummary,
  verifyHmShimFileMatchesTarget,
  verifyKeptHmInstallBeforeRemoval,
} from './hm-shadowed-classify.js';
import {
  detectBrewUninstallIdentityDrift,
  detectReleaseIdentityDrift,
  findHmBackupsRootContainingPath,
  findProtectedDataInsideRemovalRoots,
  normalizeHmComparePath,
} from './hm-shadowed-paths.js';
import {
  DOCTOR_MOD_URL,
  NET_MOD_URL,
  UPDATER_MOD_URL,
  UTILITIES_MOD_URL,
  loadLazyMod,
  quotePosixSingle,
  quotePowerShellLiteral,
} from './shared.js';

/**
 * Execute a planned `hm-shadowed` fix safely (`shell: false`, re-validating every path & preserving `config.json`).
 *
 * @param {any} plan
 * @param {any} [opts]
 */
export async function executeHmShadowedFix(plan, opts = {}) {
  if (!plan || typeof plan !== 'object') {
    return { ok: false, status: 'failed', removed: [], configPreserved: true, dryRun: false, error: 'Invalid hm-shadowed fix plan' };
  }
  if (plan.status !== 'planned') {
    return {
      ...plan,
      ok: plan.status === 'skipped' || plan.status === 'noop',
      removed: [],
      dryRun: false,
      configPreserved: true,
      message: plan.reason || plan.error || 'Nothing to apply',
    };
  }
  if (!plan.kept || !Array.isArray(plan.removableTargets) || plan.removableTargets.length === 0) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      removed: [],
      dryRun: false,
      configPreserved: true,
      error: 'Refusing hm-shadowed fix without a verified kept installation and at least one removal target.',
    };
  }

  // Two cleanup sessions can each keep the install the other removes. One shared lock covers the keeper
  // check and every removal, so a second session waits, then fails its own keeper check or is refused.
  const lock = await acquireHmCleanupLock(opts.lockPath, opts.lockWaitMs);
  if ('error' in lock) {
    return { ...plan, ok: false, status: 'failed', removed: [], dryRun: false, configPreserved: true, error: lock.error };
  }
  try {
    return await executeHmShadowedFixLocked(plan, opts);
  } finally {
    lock.release();
  }
}

/**
 * One lock for every hm process of this user. The path comes from the account database (not `TMPDIR`,
 * `HOME`, or `XDG_CONFIG_HOME`), so two shells with different environments still share it.
 */
function defaultHmCleanupLockPath() {
  let home = '';
  try {
    home = os.userInfo().homedir || '';
  } catch {
    // No account database entry (some containers): fall back to os.homedir() below.
  }
  if (!home) home = os.homedir();
  const dir = IS_WIN ? path.join(home, 'AppData', 'Local', 'harness-mgr') : path.join(home, '.config', 'harness-mgr');
  return path.join(dir, 'hm-shadowed-cleanup.lock');
}

/**
 * @param {string} [lockPathOpt]
 * @param {number} [waitMsOpt]
 * @returns {Promise<{ ok: true, release: () => void } | { ok: false, error: string }>}
 * @feature config-writes
 * @boundary Creates, reclaims, and removes the exclusive lockfile for shadowed hm install cleanup.
 */
async function acquireHmCleanupLock(lockPathOpt, waitMsOpt) {
  const lockPath = typeof lockPathOpt === 'string' && lockPathOpt.trim() ? lockPathOpt : defaultHmCleanupLockPath();
  const waitMs = Number.isFinite(waitMsOpt) ? Number(waitMsOpt) : 5000;
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + waitMs;
  const refuse = (/** @type {string} */ why) => ({ ok: /** @type {const} */ (false), error: `Refused cleanup: ${why}` });
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch (err) {
    return refuse(`could not create the cleanup lock directory (${path.dirname(lockPath)}): ${err?.message || err}`);
  }
  let holder = 'unknown';
  let reclaimed = false;
  for (let attempt = 0; ; attempt++) {
    // The deadline and the delay apply to every retry except the one right after a reclaim: a slow
    // host must not turn a dead owner's reclaimed lock into a refusal
    const afterReclaim = reclaimed;
    reclaimed = false;
    if (attempt > 0 && !afterReclaim) {
      if (Date.now() >= deadline) {
        return refuse(
          `another hm cleanup is in progress (pid ${holder}, lock ${lockPath}). Wait for it to finish, then re-run \`hm doctor --fix\` for a fresh preview.`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, token);
      } finally {
        fs.closeSync(fd);
      }
      return {
        ok: true,
        release: () => {
          try {
            if (fs.readFileSync(lockPath, 'utf8') === token) fs.unlinkSync(lockPath);
          } catch {
            // Best-effort release in a finally: a lock left behind is reclaimed once this process exits
            // (owner pid check below), and throwing here would mask the cleanup result.
          }
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') return refuse(`could not create the cleanup lock (${lockPath}): ${err?.message || err}`);
    }
    let raw;
    try {
      raw = fs.readFileSync(lockPath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') continue; // the owner released it: try again
      return refuse(`the cleanup lock (${lockPath}) exists but cannot be read: ${err?.message || err}`);
    }
    const pid = Number.parseInt(raw.split(':')[0], 10);
    if (!Number.isInteger(pid) || pid <= 0) {
      // Empty while its owner writes the token, or damaged: never reclaimed automatically
      continue;
    }
    holder = String(pid);
    let ownerExited = false;
    try {
      process.kill(pid, 0);
    } catch (killErr) {
      ownerExited = killErr?.code === 'ESRCH';
    }
    // A lock is reclaimed only after its owner exited, never by age: a paused owner keeps its lock
    if (!ownerExited) continue;
    // Only a reclaimer can remove a dead owner's lock. Serialize reclaimers and check the token
    // again under the guard: another reclaimer may already have admitted a new live owner.
    let releaseGuard;
    try {
      releaseGuard = acquireWriterLock(`${lockPath}.reclaim`, { waitMs: 0, requireDeadOwner: true });
      if (!releaseGuard || fs.readFileSync(lockPath, 'utf8') !== raw) continue;
      fs.unlinkSync(lockPath);
      reclaimed = !afterReclaim;
    } catch (err) {
      if (err?.code !== 'ENOENT') return refuse(`could not reclaim the cleanup lock (${lockPath}): ${err?.message || err}`);
    } finally {
      releaseGuard?.();
    }
  }
}

/** @typedef {{ filesRemoved: string[], dirsRemoved: string[], leftoverDirs: any[], commandsRun: any[], failed: boolean }} HmTargetProgress */

/**
 * Re-verify and unlink one target's legacy shim files (`hm-shim.json` last).
 *
 * @param {any} act
 * @param {any} target
 * @param {HmTargetProgress} t
 * @param {any} ctx
 * @returns {boolean} true when the target must stop (no later action may run)
 */
function runHmUnlinkFilesAction(act, target, t, ctx) {
  const { plan, doctorMod, isWin, execSafetyCtx, unlinkFile, warnings, errors } = ctx;
  // Reclassify release directory before unlinking any shims: fail closed when it became a git checkout
  // or its version / install mode no longer matches the previewed plan
  if (target.installType === 'release' && target.installDir) {
    const absReleaseDir = path.resolve(target.installDir);
    const driftReason = detectReleaseIdentityDrift(target, absReleaseDir, doctorMod, isWin);
    if (driftReason) {
      const gitMsg = `Refused cleanup before unlinking shims: ${driftReason} Re-run \`hm doctor --fix\` for a fresh preview.`;
      warnings.push(gitMsg);
      errors.push(gitMsg);
      t.failed = true;
      return true;
    }
  }
  const rawFiles = Array.isArray(act.files) ? [...act.files] : [];
  // Pre-verify every existing shim file against the planned removal target BEFORE unlinking any file in the group
  for (const filePath of rawFiles) {
    const lst = lstatSafe(filePath);
    if (!lst) continue;
    const backupsRoot = findHmBackupsRootContainingPath(filePath, execSafetyCtx);
    if (backupsRoot) {
      const backupsMsg = `Refused shim file before deletion (${filePath}): path resolves inside the hm backups directory (${backupsRoot}). Backups are never modified.`;
      warnings.push(backupsMsg);
      errors.push(backupsMsg);
      t.failed = true;
      return true;
    }
    const binDir = path.dirname(path.resolve(filePath));
    const check = verifyHmShimFileMatchesTarget(filePath, binDir, target, isWin, doctorMod);
    if (!check.ok) {
      errors.push(
        `Refused shim file before deletion (${filePath}): ${check.reason}. Re-run \`hm doctor --fix\` for a fresh preview.`
      );
      t.failed = true;
      return true;
    }
  }

  // Unlink hm-shim.json last so sibling Windows shim helpers remain verifiable right up to each unlink
  const orderedFiles = [...rawFiles].sort((a, b) => {
    const aIsJson = path.basename(a).toLowerCase() === 'hm-shim.json' ? 1 : 0;
    const bIsJson = path.basename(b).toLowerCase() === 'hm-shim.json' ? 1 : 0;
    return aIsJson - bIsJson;
  });

  for (const filePath of orderedFiles) {
    const lst = lstatSafe(filePath);
    if (!lst) continue;
    const backupsRoot = findHmBackupsRootContainingPath(filePath, execSafetyCtx);
    if (backupsRoot) {
      const backupsMsg = `Refused shim file before deletion (${filePath}): path resolves inside the hm backups directory (${backupsRoot}). Backups are never modified.`;
      warnings.push(backupsMsg);
      errors.push(backupsMsg);
      t.failed = true;
      return true;
    }
    const binDir = path.dirname(path.resolve(filePath));
    const check = verifyHmShimFileMatchesTarget(filePath, binDir, target, isWin, doctorMod);
    if (!check.ok) {
      errors.push(
        `Refused shim file before deletion (${filePath}): ${check.reason}. Re-run \`hm doctor --fix\` for a fresh preview.`
      );
      t.failed = true;
      return true;
    }
    try {
      unlinkFile(filePath);
      t.filesRemoved.push(filePath);
    } catch (err) {
      const code = err?.code || '';
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
        const lockMsg =
          `Could not remove ${filePath} (${code} — file may be in use by the current hm process). ` +
          `Re-run cleanup using the kept hm binary (${plan.kept.execPath}).`;
        warnings.push(lockMsg);
        errors.push(lockMsg);
        t.failed = true;
        return true;
      }
      errors.push(`Failed to remove ${filePath}: ${err?.message || String(err)}`);
      t.failed = true;
      return true;
    }
  }
  return false;
}

/**
 * Re-verify and recursively remove one target's legacy release `app` directory.
 *
 * @param {any} act
 * @param {any} target
 * @param {HmTargetProgress} t
 * @param {any} ctx
 */
function runHmRemoveReleaseAppAction(act, target, t, ctx) {
  const { plan, doctorMod, isWin, execSafetyCtx, removeDir, warnings, errors } = ctx;
  const absDir = path.resolve(act.dir);
  const lst = lstatSafe(absDir);
  if (!lst) return;
  const protectedAppReason = findProtectedDataInsideRemovalRoots([absDir], execSafetyCtx);
  const liveReleaseMode = doctorMod.detectInstallModeNonblocking(absDir, isWin);
  const hasGitMarker = Boolean(lstatSafe(path.join(absDir, '.git')));
  const isSafeAppDir =
    !lst.isSymbolicLink() &&
    lst.isDirectory() &&
    path.basename(absDir).toLowerCase() === 'app' &&
    !hasGitMarker &&
    liveReleaseMode?.mode === 'release' &&
    Boolean(doctorMod.hasVerifiedReleaseMarkerNonblocking(absDir)) &&
    !lstatSafe(path.join(absDir, 'config.json')) &&
    !lstatSafe(path.join(absDir, 'backups')) &&
    !protectedAppReason &&
    doctorMod.isReleaseDirSafeForRecursiveCleanup(absDir, {
      ...execSafetyCtx,
      otherInstalls: [plan.kept],
    });
  // Recheck version / install mode right before the recursive delete (an updater may replace `app/`
  // after the shim checks above)
  const appDrift =
    target.installType === 'release' ? detectReleaseIdentityDrift(target, absDir, doctorMod, isWin) : null;
  if (appDrift) {
    const driftMsg = `Refused removing release directory: ${appDrift} Re-run \`hm doctor --fix\` for a fresh preview.`;
    warnings.push(driftMsg);
    errors.push(driftMsg);
    t.failed = true;
    return;
  }
  if (!isSafeAppDir) {
    const skipMsg = hasGitMarker || liveReleaseMode?.mode === 'git'
      ? `Refused removing release directory ${absDir}: directory is now a git checkout.`
      : protectedAppReason ||
        `Skipped removing release directory ${absDir}: failed pre-delete safety re-verification.`;
    warnings.push(skipMsg);
    errors.push(skipMsg);
    t.failed = true;
    return;
  }
  try {
    removeDir(absDir);
    t.dirsRemoved.push(absDir);
  } catch (err) {
    const code = err?.code || '';
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
      const manualCmd = isWin
        ? `Remove-Item -LiteralPath ${quotePowerShellLiteral(absDir)} -Recurse -Force`
        : `rm -rf ${quotePosixSingle(absDir)}`;
      const lockMsg =
        `Removed shims, but ${absDir} is locked by the running process (${code}). ` +
        `Close this terminal and remove it manually: ${manualCmd}`;
      warnings.push(lockMsg);
      t.leftoverDirs.push({ path: absDir, code, recoveryCommand: manualCmd });
      if (t.filesRemoved.length === 0) {
        errors.push(lockMsg);
        t.failed = true;
      }
    } else {
      errors.push(`Failed to remove release app directory ${absDir}: ${err?.message || String(err)}`);
      t.failed = true;
    }
  }
}

/**
 * Re-verify, then run `npm uninstall -g` or `brew uninstall` for one target with shell: false.
 *
 * @param {any} act
 * @param {any} target
 * @param {HmTargetProgress} t
 * @param {any} ctx
 * @returns {Promise<boolean>} true when the target must stop (no later action may run)
 */
async function runHmUninstallCommandAction(act, target, t, ctx) {
  const { plan, opts, doctorMod, isWin, platform, execSafetyCtx, warnings, errors } = ctx;
  const { isOfflineMode } = await loadLazyMod('net', NET_MOD_URL);
  if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) {
    const offlineMsg = `Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); ${act.kind} is disabled.`;
    warnings.push(offlineMsg);
    errors.push(offlineMsg);
    t.failed = true;
    return true;
  }
  const removalRoots =
    act.kind === 'npm-uninstall'
      ? buildNpmRemovalRoots(target, { prefix: act.prefix, packageName: act.packageName }, isWin)
      : buildBrewRemovalRoots(target, act.brewBin || act.cmd);
  const protectedReason = findProtectedDataInsideRemovalRoots(removalRoots, execSafetyCtx);
  if (protectedReason) {
    errors.push(protectedReason);
    t.failed = true;
    return true;
  }
  // Recheck canonical package root overlap with kept install immediately before spawning npm/brew
  const keptRoots = [plan.kept?.installDir, plan.kept?.entryPath, plan.kept?.execPath]
    .filter((p) => typeof p === 'string' && p.trim())
    .map((p) => normalizeHmComparePath(p, isWin));
  const liveOverlap = removalRoots.some((root) => {
    const canonRoot = normalizeHmComparePath(root, isWin);
    return keptRoots.some(
      (kr) => kr === canonRoot || isPathInsideDir(canonRoot, kr, platform) || isPathInsideDir(kr, canonRoot, platform)
    );
  });
  const recheckOverlap = liveOverlap
    ? `Refusing ${act.kind}: removal root now resolves to the kept hm installation.`
    : doesHmRemovalOverlapKeep(target, plan.kept, isWin);
  if (recheckOverlap) {
    errors.push(recheckOverlap);
    t.failed = true;
    return true;
  }
  if (act.kind === 'npm-uninstall') {
    // Reclassify the live package directory right before `npm uninstall -g`: abort when its identity
    // (installation type + version) changed since the preview, or it became a Git checkout.
    const identityDrift = detectNpmUninstallIdentityDrift(target, removalRoots, act, doctorMod, isWin);
    if (identityDrift) {
      errors.push(identityDrift);
      t.failed = true;
      return true;
    }
  } else {
    const brewDrift = detectBrewUninstallIdentityDrift(target, doctorMod, isWin, act.brewBin || act.cmd);
    if (brewDrift) {
      errors.push(brewDrift);
      t.failed = true;
      return true;
    }
  }
  const cmd = act.cmd;
  const args = Array.isArray(act.args) ? act.args : [];
  // Keep Homebrew from autoremoving dependencies (e.g. the Node runtime the kept install uses)
  const brewEnv =
    act.kind === 'brew-uninstall' ? { ...(opts.env || process.env), HOMEBREW_NO_AUTOREMOVE: '1' } : null;
  let res;
  if (typeof opts.runCommand === 'function') {
    res = await opts.runCommand(cmd, args, {
      shell: false,
      signal: opts.signal,
      onLine: opts.onLine,
      env: brewEnv || opts.env,
    });
  } else {
    const { resolveStandaloneInstallerCommand } = await loadLazyMod('utilities', UTILITIES_MOD_URL);
    const { runStreamingCommand } = await loadLazyMod('updater', UPDATER_MOD_URL);
    let runBin = cmd;
    let runEnv = brewEnv || opts.env;
    if (act.kind === 'npm-uninstall') {
      const resolvedCmd = resolveStandaloneInstallerCommand('npm', {
        platform,
        env: opts.env,
        homeDir: opts.homeDir,
        cwd: opts.cwd,
        processCwd: process.cwd(),
      });
      if (!resolvedCmd.ok || !resolvedCmd.path) {
        errors.push(resolvedCmd.error || 'Safe npm executable not found outside checkout');
        t.failed = true;
        return true;
      }
      runBin = resolvedCmd.path;
      runEnv = resolvedCmd.env || opts.env;
    }
    res = await runStreamingCommand(runBin, args, {
      cwd: os.tmpdir(),
      onLine: opts.onLine || (() => {}),
      signal: opts.signal,
      env: runEnv,
    });
  }
  if (!res?.ok) {
    errors.push(res?.error || `Command "${act.label}" exited with code ${res?.code ?? 1}`);
    t.failed = true;
    return true;
  }
  t.commandsRun.push({ cmd, args: [...args], label: act.label });
  return false;
}

/**
 * @feature config-writes
 * @boundary Deletes shadowed hm install files and directories after confirmation-time safety checks.
 * @feature subprocess
 * @boundary Runs package-manager or elevated removal commands with shell: false for shadowed hm installs.
 */
async function executeHmShadowedFixLocked(plan, opts = {}) {
  const doctorMod = await loadLazyMod('doctor', DOCTOR_MOD_URL);
  const platform = plan.platform || opts.platform || process.platform;
  const isWin = platform === 'win32';

  // Safety rule: verify the kept launcher AND its target entry/installDir still exist and match the plan before removing anything!
  const keptCheck = verifyKeptHmInstallBeforeRemoval(plan.kept, isWin);
  if (!keptCheck.ok) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      removed: [],
      dryRun: false,
      configPreserved: true,
      error: keptCheck.error,
    };
  }

  const execSafetyCtx = {
    ...(plan.safetyCtx || { env: process.env, platform }),
    env: {
      ...plan.safetyCtx?.env,
      ...opts.env,
    },
  };
  const unlinkFile = typeof opts.unlinkFile === 'function' ? opts.unlinkFile : (p) => fs.unlinkSync(p);
  const removeDir =
    typeof opts.removeDir === 'function'
      ? opts.removeDir
      : (d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

  const removedResults = [];
  const runtimeSkipped = [];
  const warnings = [...(Array.isArray(plan.warnings) ? plan.warnings : [])];
  const errors = [];
  const ctx = { plan, opts, doctorMod, isWin, platform, execSafetyCtx, unlinkFile, removeDir, warnings, errors };

  for (const target of plan.removableTargets) {
    if (opts.signal?.aborted) {
      errors.push('Cancelled by user');
      break;
    }
    /** @type {HmTargetProgress} */
    const t = { filesRemoved: [], dirsRemoved: [], leftoverDirs: [], commandsRun: [], failed: false };

    for (const act of target.actions || []) {
      let stop = false;
      if (act.kind === 'unlink-files') {
        stop = runHmUnlinkFilesAction(act, target, t, ctx);
      } else if (act.kind === 'rmdir-release-app') {
        runHmRemoveReleaseAppAction(act, target, t, ctx);
      } else if (act.kind === 'npm-uninstall' || act.kind === 'brew-uninstall') {
        stop = await runHmUninstallCommandAction(act, target, t, ctx);
      }
      if (stop) break;
    }

    if (!t.failed) {
      removedResults.push({
        ...projectHmInstallSummary(target),
        // Shims are gone but the release directory survived (EACCES/EPERM/EBUSY): partial, not fully removed
        ...(t.leftoverDirs.length > 0 ? { partial: true, leftoverDirs: t.leftoverDirs } : {}),
        removedFiles: t.filesRemoved,
        removedDirs: t.dirsRemoved,
        commandsRun: t.commandsRun,
      });
    } else if (t.filesRemoved.length > 0 || t.dirsRemoved.length > 0 || t.commandsRun.length > 0) {
      removedResults.push({
        ...projectHmInstallSummary(target),
        partial: true,
        ...(t.leftoverDirs.length > 0 ? { leftoverDirs: t.leftoverDirs } : {}),
        removedFiles: t.filesRemoved,
        removedDirs: t.dirsRemoved,
        commandsRun: t.commandsRun,
      });
    } else {
      runtimeSkipped.push({
        ...projectHmInstallSummary(target),
        unremovableReason: errors[errors.length - 1] || 'Removal failed',
      });
    }
  }

  const ok = errors.length === 0;
  const skippedCombined = [...(Array.isArray(plan.skipped) ? plan.skipped : []), ...runtimeSkipped];
  const leftoverDirs = removedResults.flatMap((r) => (Array.isArray(r.leftoverDirs) ? r.leftoverDirs : []));
  const partialCount = removedResults.filter((r) => r.partial).length;
  const fullCount = removedResults.length - partialCount;
  const leftoverNote =
    leftoverDirs.length > 0
      ? `; ${partialCount} partially removed — directory left behind: ${leftoverDirs
          .map((l) => `${l.path} (${l.code}; remove manually: ${l.recoveryCommand})`)
          .join(', ')}`
      : '';
  return {
    ...plan,
    ok,
    status: ok ? 'applied' : 'failed',
    kept: plan.kept,
    removed: removedResults,
    skipped: skippedCombined,
    dryRun: false,
    configPreserved: true,
    warnings,
    ...(leftoverDirs.length > 0 ? { partial: true, leftoverDirs } : {}),
    message: ok
      ? `Kept ${plan.kept.installType}${plan.kept.version ? ` v${plan.kept.version}` : ''} (${plan.kept.execPath}) and removed ${fullCount} shadowed hm install(s) (config.json preserved)${leftoverNote}`
      : `hm-shadowed cleanup completed with errors (${fullCount} removed, ${errors.length} error(s))${leftoverNote}`,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
  };
}

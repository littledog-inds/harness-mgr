import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLinkedTimeoutController, resolveNetworkTimeoutMs } from '../net.js';
import { HM_GITHUB_REPO, HM_RELEASES_URL, getMinimalUserAgent, setCachedAppVersion } from '../app-version.js';
import { compareSemver, resolveGithubLatestReleaseRedirect } from '../versions.js';
import {
  HM_NPM_PACKAGE,
  MAX_EEXIST_CAPTURED_BYTES,
  MAX_EEXIST_CAPTURED_LINES,
  MAX_EEXIST_LINE_BYTES,
  REPO_ROOT,
  isDowngradeTarget,
  isVersionBelowExpected,
  sameResolvedPath,
  sanitizeSemver,
  strictSameRealPath,
} from './constants.js';
import { readAppVersionFresh } from './detect.js';
import {
  guardFsAgainstForeignUnc,
  isForeignWindowsUncPath,
  looksLikeWindowsPath,
  windowsPathReachesForeignUnc,
} from './unc-guard.js';
import {
  beforeSelfUpdateChange,
  buildSanitizedSubprocessEnv,
  execNpmCapture,
  resolveSelfUpdateNpm,
  runNonInterruptibleSwap,
} from './subprocess-env.js';
import { fetchNpmLatestVersion } from './check.js';
import {
  buildNpmEexistRemediation,
  inspectCollidingHmLauncher,
  parseNpmEexistCollision,
  resolveVerifiedNpmDestination,
} from './npm-collision.js';
import {
  cleanupStageDir,
  restoreStagedEntry,
  stageVerifiedCollidingLauncher,
  verifyRecreatedNpmDestination,
} from './npm-staging.js';

async function resolveNpmTargetVersion({
  isGithubTarball,
  beforeVer,
  expectedVersion,
  sanitizedNpmEnv,
  onLine,
  opts,
}) {
  if (expectedVersion) return { ok: true, targetVersion: expectedVersion };
  if (isGithubTarball) {
    const redirectRes = await resolveGithubLatestReleaseRedirect(HM_GITHUB_REPO, {
      signal: opts.signal,
      userAgent: getMinimalUserAgent(beforeVer),
      githubWebBaseUrl: opts.githubWebBaseUrl,
      timeoutMs: opts.timeoutMs,
      env: opts.env || process.env,
      fetchFn: opts.fetchFn,
      purpose: 'self-update GitHub-tarball version lookup',
    });
    const targetVersion = redirectRes?.version ? sanitizeSemver(redirectRes.version, null) : null;
    if (targetVersion) return { ok: true, targetVersion };
    if (opts.signal?.aborted) {
      onLine('Self-update cancelled before start.', true);
      return { ok: false, result: { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer } };
    }
    const errMsg = 'Could not resolve a verified GitHub release version for GitHub-tarball npm install.';
    onLine(errMsg, true);
    return {
      ok: false,
      result: {
        ok: false,
        mode: 'npm',
        beforeVer,
        afterVer: beforeVer,
        releaseUrl: HM_RELEASES_URL,
        error: errMsg,
      },
    };
  }

  const npmMetaTimeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: opts.timeoutMs,
    defaultMs: 4500,
    env: sanitizedNpmEnv,
  });
  const linked = createLinkedTimeoutController(npmMetaTimeoutMs, opts.signal || null);
  try {
    const npmRes = await fetchNpmLatestVersion({
      currentVersion: beforeVer,
      signal: linked.signal,
      npmRegistryBaseUrl: opts.npmRegistryBaseUrl,
      env: sanitizedNpmEnv,
      timeoutMs: npmMetaTimeoutMs,
      fetchFn: opts.fetchFn,
    });
    if (!npmRes.ok || !npmRes.version) {
      if (opts.signal?.aborted) {
        onLine('Self-update cancelled before start.', true);
        return { ok: false, result: { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer } };
      }
      const errMsg = npmRes.error || 'Could not resolve latest version from npm registry';
      onLine(`Could not resolve latest ${HM_NPM_PACKAGE} version from npm registry: ${errMsg}`, true);
      return {
        ok: false,
        result: {
          ok: false,
          mode: 'npm',
          beforeVer,
          afterVer: beforeVer,
          error: errMsg,
        },
      };
    }
    return { ok: true, targetVersion: npmRes.version };
  } catch (err) {
    if (opts.signal?.aborted) {
      onLine('Self-update cancelled before start.', true);
      return { ok: false, result: { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer } };
    }
    const errMsg = err?.message || 'Could not reach npm registry';
    onLine(`Could not resolve latest ${HM_NPM_PACKAGE} version from npm registry: ${errMsg}`, true);
    return {
      ok: false,
      result: {
        ok: false,
        mode: 'npm',
        beforeVer,
        afterVer: beforeVer,
        error: errMsg,
      },
    };
  } finally {
    linked.cleanup();
  }
}

function createEexistTailCapturer(onLine) {
  const capturedTail = [];
  let capturedBytes = 0;
  const lastLiveByStream = { stdout: null, stderr: null };
  const pushTailLine = (text, streamKey, isReplace) => {
    const bytes = Buffer.byteLength(text, 'utf8');
    // Discard oversized lines rather than truncating paths mid-string.
    if (bytes > MAX_EEXIST_LINE_BYTES) {
      lastLiveByStream[streamKey] = null;
      return;
    }
    if (isReplace && lastLiveByStream[streamKey]) {
      const entry = lastLiveByStream[streamKey];
      const idx = capturedTail.indexOf(entry);
      if (idx !== -1) {
        capturedBytes = capturedBytes - entry.bytes + bytes;
        entry.text = text;
        entry.bytes = bytes;
      } else {
        const nextEntry = { text, bytes };
        capturedTail.push(nextEntry);
        capturedBytes += bytes;
        lastLiveByStream[streamKey] = nextEntry;
      }
    } else {
      const nextEntry = { text, bytes };
      capturedTail.push(nextEntry);
      capturedBytes += bytes;
      lastLiveByStream[streamKey] = nextEntry;
    }
    while (capturedTail.length > MAX_EEXIST_CAPTURED_LINES || capturedBytes > MAX_EEXIST_CAPTURED_BYTES) {
      const oldest = capturedTail.shift();
      if (!oldest) break;
      capturedBytes -= oldest.bytes;
      if (lastLiveByStream.stdout === oldest) lastLiveByStream.stdout = null;
      if (lastLiveByStream.stderr === oldest) lastLiveByStream.stderr = null;
    }
  };
  const captureOnLine = (line, isErr, meta) => {
    // Ignore incomplete mid-line chunk previews (`meta.final === false`) so partial paths are never parsed.
    if (!meta || meta.final !== false) {
      const streamKey = meta?.stream === 'stderr' || (meta?.stream !== 'stdout' && isErr) ? 'stderr' : 'stdout';
      pushTailLine(String(line ?? ''), streamKey, Boolean(meta?.replace));
      if (meta?.final === true) {
        lastLiveByStream[streamKey] = null;
      }
    }
    onLine(line, isErr, meta);
  };
  return {
    captureOnLine,
    getLines: () => capturedTail.map((entry) => entry.text),
  };
}

function rollbackStagedNpmBackups({
  stagedBackups,
  fsOps,
  restoredCollisions,
  retainedBackups,
  rollbackFailures,
  onLine,
}) {
  for (let i = stagedBackups.length - 1; i >= 0; i--) {
    const backup = stagedBackups[i];
    const restoreRes = restoreStagedEntry(backup.stagedPath, backup.originalPath, fsOps, backup.stageDir);
    if (restoreRes.restored) {
      restoredCollisions.push(backup.originalPath);
      onLine(`Restored original standalone hm launcher at ${backup.originalPath}.`, false);
      if (restoreRes.retainedBackupPath) {
        retainedBackups.push({
          originalPath: backup.originalPath,
          backupPath: restoreRes.retainedBackupPath,
          error: restoreRes.cleanupError,
        });
        onLine(
          `! Could not remove the staging directory after restoring ${backup.originalPath}: ${restoreRes.cleanupError}. It remains at ${restoreRes.retainedBackupPath}; delete it manually.`,
          true
        );
      }
    } else {
      // Preserve the staging directory and backup intact; never delete an un-restored backup!
      const failure = {
        originalPath: backup.originalPath,
        backupPath: backup.stagedPath,
        skippedExisting: Boolean(restoreRes.skippedExisting),
        error: restoreRes.error || 'Failed to restore staged backup',
      };
      rollbackFailures.push(failure);
      onLine(
        `! Could not restore ${backup.originalPath} (${failure.error}); preserved backup at: ${backup.stagedPath}`,
        true
      );
    }
  }
}

async function handleNpmCollisionAttempt({
  collision,
  attempt,
  maxAttempts,
  npmGlobalRoot,
  packageSpec,
  platform,
  fsOps,
  opts,
  sigintDeferred,
  seenCollisionPaths,
  stagedBackups,
  retainedBackups,
  rollbackFailures,
  onLine,
}) {
  const destCheck = collision.path
    ? resolveVerifiedNpmDestination(collision.path, npmGlobalRoot, { platform, fsOps })
    : { ok: false, physicalPath: null };
  const ownedByActivePrefix = destCheck.ok;
  const physicalPathResolved = Boolean(destCheck.physicalPath);
  const targetPath = destCheck.ok && destCheck.physicalPath ? destCheck.physicalPath : collision.path;
  const foreignUnc =
    Boolean(destCheck.foreignUnc) ||
    isForeignWindowsUncPath(targetPath, npmGlobalRoot, platform) ||
    (Boolean(targetPath) && looksLikeWindowsPath(targetPath) && windowsPathReachesForeignUnc(targetPath, npmGlobalRoot, opts.fsOps || fs));
  const inspection = foreignUnc
    ? {
        exists: false,
        verified: false,
        kind: 'unknown',
        path: targetPath,
        reason: 'Colliding path is a network (UNC) path outside the active global npm prefix; it was not inspected.',
      }
    : targetPath
      ? inspectCollidingHmLauncher(targetPath, { platform, fsOps })
      : {
          exists: false,
          verified: false,
          kind: 'unknown',
          path: null,
          reason: 'Could not extract colliding path from npm output.',
        };
  let eexistRemediation = buildNpmEexistRemediation(collision, inspection, {
    packageSpec,
    platform,
    homeDir: opts.homeDir,
    ownedByActivePrefix,
    physicalPathResolved,
    physicalPath: destCheck.physicalPath || null,
    foreignUnc,
  });

  const normPathKey = targetPath
    ? platform === 'win32'
      ? targetPath.toLowerCase()
      : targetPath
    : '';
  const canRetryCleanup =
    attempt < maxAttempts - 1 &&
    ownedByActivePrefix &&
    !foreignUnc &&
    physicalPathResolved &&
    inspection.verified &&
    Boolean(targetPath) &&
    !seenCollisionPaths.has(normPathKey) &&
    typeof opts.confirmCleanup === 'function' &&
    !opts.signal?.aborted &&
    !sigintDeferred;

  if (!canRetryCleanup) {
    return { retry: false, promptCancelled: false, lastCollisionTarget: targetPath || null, eexistRemediation };
  }

  seenCollisionPaths.add(normPathKey);
  let approved = false;
  try {
    approved = Boolean(
      await opts.confirmCleanup({
        path: targetPath,
        inspection,
        remediation: eexistRemediation,
      })
    );
  } catch (err) {
    const promptCancelled = err?.code === 'ABORT_ERR' || err?.name === 'AbortError' || Boolean(opts.signal?.aborted);
    return { retry: false, promptCancelled, lastCollisionTarget: targetPath || null, eexistRemediation };
  }
  if (!approved) {
    return { retry: false, promptCancelled: false, lastCollisionTarget: targetPath || null, eexistRemediation };
  }

  const staged = stageVerifiedCollidingLauncher(targetPath, { platform, fsOps });
  if (!staged.ok) {
    if (staged.retainedPath) {
      retainedBackups.push({ originalPath: targetPath, backupPath: staged.retainedPath, error: staged.cleanupError });
    }
    if (staged.backupPath) {
      // The file could not be put back: the staging directory now holds the only copy.
      rollbackFailures.push({
        originalPath: targetPath,
        backupPath: staged.backupPath,
        skippedExisting: false,
        error: staged.restoreError || 'Failed to restore staged backup',
      });
    }
    eexistRemediation = buildNpmEexistRemediation(collision, staged.inspection || inspection, {
      packageSpec,
      platform,
      homeDir: opts.homeDir,
      ownedByActivePrefix,
      physicalPathResolved,
      physicalPath: destCheck.physicalPath || null,
    });
    onLine(`\n! ${staged.error}`, true);
    return { retry: false, promptCancelled: false, lastCollisionTarget: targetPath || null, eexistRemediation };
  }

  stagedBackups.push({
    originalPath: targetPath,
    stageDir: staged.stageDir,
    stagedPath: staged.stagedPath,
  });
  onLine(`\nTemporarily staged verified standalone hm launcher from ${targetPath}. Retrying npm update…`, false);
  return { retry: true, promptCancelled: false, lastCollisionTarget: targetPath || null, eexistRemediation };
}

function finalizeStagedNpmBackups({
  stagedBackups,
  versionShortfall,
  fsOps,
  cleanedCollisions,
  retainedBackups,
  restoredCollisions,
  rollbackFailures,
  onLine,
}) {
  if (versionShortfall) {
    // npm recreated the destinations, so a restore normally cannot replace them: the preserved backup path is reported.
    rollbackStagedNpmBackups({
      stagedBackups,
      fsOps,
      restoredCollisions,
      retainedBackups,
      rollbackFailures,
      onLine,
    });
    return;
  }
  for (const backup of stagedBackups) {
    const cleanup = cleanupStageDir(backup.stageDir, backup.stagedPath, fsOps, { unlinkStaged: true });
    if (cleanup.ok) {
      cleanedCollisions.push(backup.originalPath);
    } else {
      // EBUSY/EPERM (for example a Windows file lock) leaves the backup on disk: report it, never call it clean.
      retainedBackups.push({
        originalPath: backup.originalPath,
        backupPath: cleanup.retainedPath,
        error: cleanup.error,
      });
      onLine(
        `\n! Could not remove the staged backup of ${backup.originalPath}: ${cleanup.error}. It remains at ${cleanup.retainedPath}; delete it manually.`,
        true
      );
    }
  }
}

function buildNpmFailureResult({
  cmdRes,
  eexistRemediation,
  lastCollisionTarget,
  platform,
  deferredCancel,
  beforeVer,
  afterVer,
  packageSpec,
  cleanedCollisions,
  retainedBackups,
  restoredCollisions,
  rollbackMeta,
  rollbackSummary,
  onLine,
}) {
  if (eexistRemediation) {
    // Rollback put the earlier cleaned launchers back, so each of them blocks npm again. A command that
    // removes only the last collision would fail on the next one: name every path and give no such command.
    const pathKey = (p) => (platform === 'win32' ? String(p).toLowerCase() : String(p));
    const lastKeys = new Set([lastCollisionTarget, eexistRemediation.path].filter(Boolean).map(pathKey));
    const restoredOthers = restoredCollisions.filter((p) => !lastKeys.has(pathKey(p)));
    if (restoredOthers.length > 0) {
      const blockingPaths = [...restoredOthers, ...(eexistRemediation.path ? [eexistRemediation.path] : [])];
      const singleFileCommand = eexistRemediation.remediationCommand;
      eexistRemediation = {
        ...eexistRemediation,
        remediationCommand: null,
        blockingPaths,
        message: `npm install failed with EEXIST and ${blockingPaths.length} existing paths block the update: ${blockingPaths.join(', ')}.`,
        guidance: [
          `The update was rolled back and ${restoredOthers.length === 1 ? 'the launcher cleaned earlier was' : 'the launchers cleaned earlier were'} restored, so all of these paths block npm: ${blockingPaths.join(', ')}`,
          ...eexistRemediation.guidance.filter((line) => !singleFileCommand || !line.includes(singleFileCommand)),
          'Resolve every path listed above before you retry; removing only one of them fails again with EEXIST.',
        ],
      };
    }
    onLine(`\n! ${eexistRemediation.message}`, true);
    for (const line of eexistRemediation.guidance) {
      onLine(`  ${line}`, true);
    }
    return {
      ok: false,
      mode: 'npm',
      code: 'EEXIST',
      cancelled: Boolean(cmdRes?.cancelled),
      ...(deferredCancel ? { deferredCancel: true } : {}),
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      packageSpec,
      ...(cleanedCollisions.length > 0 ? { cleanedCollisions } : {}),
      ...(retainedBackups.length > 0 ? { retainedBackups } : {}),
      ...rollbackMeta,
      collision: {
        path: eexistRemediation.path,
        verifiedLauncher: eexistRemediation.verifiedLauncher,
        ownedByActivePrefix: eexistRemediation.ownedByActivePrefix,
        kind: eexistRemediation.kind,
        reason: eexistRemediation.reason,
        canAutoRemove: eexistRemediation.canAutoRemove,
        remediationCommand: eexistRemediation.remediationCommand,
        ...(eexistRemediation.blockingPaths ? { blockingPaths: eexistRemediation.blockingPaths } : {}),
        guidance: eexistRemediation.guidance,
      },
      error: `${eexistRemediation.message}${rollbackSummary}`,
      hint: eexistRemediation.remediationCommand || eexistRemediation.guidance[0] || null,
    };
  }
  const baseErr = cmdRes?.error || 'npm self-update failed';
  return {
    ok: false,
    mode: 'npm',
    cancelled: Boolean(cmdRes?.cancelled),
    ...(deferredCancel ? { deferredCancel: true } : {}),
    updated: afterVer !== beforeVer,
    beforeVer,
    afterVer,
    packageSpec,
    ...rollbackMeta,
    ...(cmdRes?.error || rollbackSummary ? { error: `${baseErr}${rollbackSummary}` } : {}),
  };
}

async function resolveVerifiedGlobalNpmContext({
  installDir,
  beforeVer,
  tempDir,
  platform,
  sanitizedNpmEnv,
  execCap,
  useCustomExec,
  onLine,
  opts,
}) {
  const npmExe = resolveSelfUpdateNpm({
    platform,
    installDir,
    cwd: tempDir,
    env: sanitizedNpmEnv,
    opts,
  });
  if (!npmExe) {
    const errMsg = 'Could not locate a safe absolute npm executable on PATH';
    onLine(`${errMsg} — update manually or download from: ${HM_RELEASES_URL}`, true);
    return {
      ok: false,
      result: {
        ok: false,
        mode: 'npm',
        manual: true,
        beforeVer,
        afterVer: beforeVer,
        releaseUrl: HM_RELEASES_URL,
        error: errMsg,
      },
    };
  }

  const rootRes = await execNpmCapture(npmExe, ['root', '-g'], {
    platform,
    cwd: tempDir,
    env: sanitizedNpmEnv,
    execCap,
    useCustomExec,
    timeoutMs: 5000,
    signal: opts.signal,
  });
  if (opts.signal?.aborted || rootRes?.aborted) {
    onLine('Self-update cancelled before npm install.', true);
    return { ok: false, result: { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer } };
  }
  const npmGlobalRoot = (rootRes?.stdout || '').trim();
  const expectedGlobalDir = npmGlobalRoot ? path.join(npmGlobalRoot, HM_NPM_PACKAGE) : '';
  if (rootRes?.code !== 0 || rootRes?.signal || !expectedGlobalDir || !strictSameRealPath(installDir, expectedGlobalDir)) {
    const errMsg =
      'Install directory does not match the active global npm root (`npm root -g`) — refusing to mutate a non-global or different-prefix installation.';
    onLine(errMsg, true);
    return {
      ok: false,
      result: {
        ok: false,
        mode: 'npm',
        manual: true,
        beforeVer,
        afterVer: beforeVer,
        releaseUrl: HM_RELEASES_URL,
        error: errMsg,
      },
    };
  }
  return { ok: true, npmExe, npmGlobalRoot, expectedGlobalDir };
}

async function executeNpmInstallAttempts({
  npmExe,
  packageSpec,
  tempDir,
  sanitizedNpmEnv,
  npmGlobalRoot,
  expectedGlobalDir,
  platform,
  runCmd,
  useCustomRunCmd,
  fsOps,
  opts,
  stagedBackups,
  retainedBackups,
  rollbackFailures,
  rollback,
  onLine,
}) {
  let cmdRes = null;
  let sigintDeferred = false;
  let eexistRemediation = null;
  let promptCancelled = false;
  let lastCollisionTarget = null;
  let backupsAwaitVersionCheck = false;
  const seenCollisionPaths = new Set();
  const maxAttempts = 3; // initial attempt + up to 2 verified collision cleanups (e.g. hm + hm.1)

  try {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const tail = createEexistTailCapturer(onLine);
      try {
        const swap = await runNonInterruptibleSwap({
          cmd: npmExe,
          args: ['install', '-g', packageSpec],
          cwd: tempDir,
          env: sanitizedNpmEnv,
          onLine: tail.captureOnLine,
          platform,
          runCmd,
          useCustomRunCmd,
          swapLabel: 'global npm package update',
        });
        cmdRes = swap.cmdRes;
        sigintDeferred = sigintDeferred || swap.sigintDeferred;
      } catch (err) {
        cmdRes = { ok: false, cancelled: false, error: err?.message || 'npm self-update failed' };
      }

      if (cmdRes?.ok || cmdRes?.cancelled) {
        eexistRemediation = null;
        break;
      }

      const collision = parseNpmEexistCollision([...tail.getLines(), cmdRes?.error || '']);
      if (!collision) {
        eexistRemediation = null;
        break;
      }

      const step = await handleNpmCollisionAttempt({
        collision,
        attempt,
        maxAttempts,
        npmGlobalRoot,
        packageSpec,
        platform,
        fsOps,
        opts,
        sigintDeferred,
        seenCollisionPaths,
        stagedBackups,
        retainedBackups,
        rollbackFailures,
        onLine,
      });
      lastCollisionTarget = step.lastCollisionTarget;
      eexistRemediation = step.eexistRemediation;
      if (step.promptCancelled) promptCancelled = true;
      if (!step.retry) break;
    }

    if (cmdRes?.ok && !promptCancelled) {
      const invalidReplacements = [];
      for (const backup of stagedBackups) {
        const checkRes = verifyRecreatedNpmDestination(backup.originalPath, {
          expectedPackageRoot: expectedGlobalDir,
          platform,
          fsOps,
        });
        if (!checkRes.ok) {
          invalidReplacements.push(`${backup.originalPath} (${checkRes.reason})`);
        }
      }
      if (invalidReplacements.length > 0) {
        rollback();
        const invalidErr = `npm install exited 0 without recreating a verified Harness Manager destination: ${invalidReplacements.join('; ')} (for example, npm bin-links may be disabled or destination is invalid).`;
        onLine(`\n! ${invalidErr}`, true);
        cmdRes = { ok: false, cancelled: false, error: invalidErr };
      } else {
        backupsAwaitVersionCheck = stagedBackups.length > 0;
      }
    } else if (stagedBackups.length > 0) {
      rollback();
    }
  } catch (err) {
    for (let i = stagedBackups.length - 1; i >= 0; i--) {
      const backup = stagedBackups[i];
      restoreStagedEntry(backup.stagedPath, backup.originalPath, fsOps, backup.stageDir);
    }
    throw err;
  }

  return { cmdRes, sigintDeferred, eexistRemediation, promptCancelled, lastCollisionTarget, backupsAwaitVersionCheck };
}

function buildNpmFinalOutcome({
  cmdRes,
  promptCancelled,
  versionShortfall,
  eexistRemediation,
  lastCollisionTarget,
  platform,
  deferredCancel,
  beforeVer,
  afterVer,
  targetVersion,
  packageSpec,
  cleanedCollisions,
  retainedBackups,
  restoredCollisions,
  rollbackFailures,
  onLine,
}) {
  const rollbackSummary =
    rollbackFailures.length > 0
      ? ` Rollback failed for: ${rollbackFailures.map((f) => `${f.originalPath} (${f.error}; backup preserved at ${f.backupPath})`).join('; ')}.`
      : '';
  const rollbackMeta = {
    ...(restoredCollisions.length > 0 ? { restoredCollisions } : {}),
    ...(rollbackFailures.length > 0 ? { rollbackFailures } : {}),
    ...(retainedBackups.length > 0 ? { retainedBackups } : {}),
  };

  if (promptCancelled) {
    onLine('Self-update cancelled during collision cleanup prompt.', true);
    return {
      ok: false,
      mode: 'npm',
      cancelled: true,
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      packageSpec,
      ...rollbackMeta,
    };
  }

  if (!cmdRes?.ok) {
    return buildNpmFailureResult({
      cmdRes,
      eexistRemediation,
      lastCollisionTarget,
      platform,
      deferredCancel,
      beforeVer,
      afterVer,
      packageSpec,
      cleanedCollisions,
      retainedBackups,
      restoredCollisions,
      rollbackMeta,
      rollbackSummary,
      onLine,
    });
  }

  if (versionShortfall) {
    const versionErr = `npm install finished, but hm is still at v${afterVer} (expected v${targetVersion}).`;
    onLine(`\n! ${versionErr} Download manually from ${HM_RELEASES_URL}.`, true);
    return {
      ok: false,
      mode: 'npm',
      ...(deferredCancel ? { deferredCancel: true } : {}),
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      expectedVersion: targetVersion,
      packageSpec,
      ...(cleanedCollisions.length > 0 ? { cleanedCollisions } : {}),
      ...(retainedBackups.length > 0 ? { retainedBackups } : {}),
      ...rollbackMeta,
      ...(rollbackSummary ? { error: `${versionErr}${rollbackSummary}` } : {}),
      releaseUrl: HM_RELEASES_URL,
    };
  }

  if (afterVer !== beforeVer) {
    onLine(`\n✓ Updated hm: v${beforeVer} → v${afterVer}. Restart \`hm\` to load the updated code.`, false);
  } else {
    onLine(`\n✓ hm is already up to date at v${afterVer}.`, false);
  }
  return {
    ok: true,
    mode: 'npm',
    ...(deferredCancel ? { deferredCancel: true } : {}),
    updated: afterVer !== beforeVer,
    beforeVer,
    afterVer,
    packageSpec,
    ...(cleanedCollisions.length > 0 ? { cleanedCollisions } : {}),
    ...(retainedBackups.length > 0 ? { retainedBackups } : {}),
  };
}

/**
 * Update a global npm installation of `hm` in place after verifying `npm root -g` ownership,
 * staging verified `EEXIST` collisions with atomic rollback, and confirming the upgraded version.
 *
 * @feature self-update
 * @feature subprocess
 * @boundary Runs verified global npm self-update with sanitized PATH, atomic EEXIST collision staging/rollback, and post-update verification.
 */
export async function runNpmSelfUpdate({
  installDir,
  beforeVer,
  expectedVersion,
  npmSource = 'registry',
  onLine,
  opts,
  platform,
  runCmd,
  useCustomRunCmd,
  execCap,
  useCustomExec,
}) {
  if (opts.signal?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer };
  }

  const sanitizedNpmEnv = buildSanitizedSubprocessEnv({ env: opts.env || process.env, platform, installDir, opts });
  const isGithubTarball = npmSource === 'github-tarball';
  const resolved = await resolveNpmTargetVersion({
    isGithubTarball,
    beforeVer,
    expectedVersion,
    sanitizedNpmEnv,
    onLine,
    opts,
  });
  if (!resolved.ok) return resolved.result;
  const { targetVersion } = resolved;

  if (isDowngradeTarget(beforeVer, targetVersion)) {
    const errMsg = `Refusing to downgrade hm from v${beforeVer} to older npm version v${targetVersion}.`;
    onLine(errMsg, true);
    return {
      ok: false,
      mode: 'npm',
      downgradeRefused: true,
      beforeVer,
      afterVer: beforeVer,
      expectedVersion: targetVersion,
      error: errMsg,
    };
  }

  if (targetVersion && !opts.force) {
    const cmp = compareSemver(beforeVer, targetVersion);
    if (cmp !== null && cmp === 0) {
      onLine(`\n✓ hm is already up to date at v${beforeVer}.`, false);
      return { ok: true, mode: 'npm', updated: false, beforeVer, afterVer: beforeVer };
    }
  }
  const stopNpm = await beforeSelfUpdateChange(opts, onLine, 'npm', beforeVer);
  if (stopNpm) return stopNpm;

  if (opts.signal?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer };
  }

  const mkdtempFn = typeof opts.fsOps?.mkdtempSync === 'function' ? opts.fsOps.mkdtempSync : fs.mkdtempSync;
  let tempDir = null;
  let attemptOutcome = null;
  const cleanedCollisions = [];
  /** @type {Array<{ originalPath: string, backupPath: string | undefined, error: string | undefined }>} */
  const retainedBackups = [];
  const restoredCollisions = [];
  const rollbackFailures = [];
  const stagedBackups = [];
  const fsOps = guardFsAgainstForeignUnc(opts.fsOps || fs, installDir);
  const rollback = () =>
    rollbackStagedNpmBackups({
      stagedBackups,
      fsOps,
      restoredCollisions,
      retainedBackups,
      rollbackFailures,
      onLine,
    });
  const packageSpec = isGithubTarball
    ? `https://github.com/${HM_GITHUB_REPO}/archive/refs/tags/v${targetVersion}.tar.gz`
    : `${HM_NPM_PACKAGE}@${targetVersion}`;

  try {
    try {
      tempDir = mkdtempFn(path.join(os.tmpdir(), 'hm-npm-update-'));
    } catch (err) {
      const errMsg = err?.message || 'Failed to create temporary working directory for npm update';
      onLine(`Failed to prepare npm self-update: ${errMsg}`, true);
      return { ok: false, mode: 'npm', beforeVer, afterVer: beforeVer, error: errMsg };
    }

    const npmCtx = await resolveVerifiedGlobalNpmContext({
      installDir,
      beforeVer,
      tempDir,
      platform,
      sanitizedNpmEnv,
      execCap,
      useCustomExec,
      onLine,
      opts,
    });
    if (!npmCtx.ok) return npmCtx.result;
    const { npmExe, npmGlobalRoot, expectedGlobalDir } = npmCtx;

    if (opts.signal?.aborted) {
      onLine('Self-update cancelled before npm install.', true);
      return { ok: false, mode: 'npm', cancelled: true, beforeVer, afterVer: beforeVer };
    }

    onLine(`\n=== Updating global npm package (${packageSpec}) ===`, false);
    if (opts.signal) {
      onLine(
        'Note: cancellation is deferred once global npm package replacement begins to prevent leaving hm partially installed.',
        false
      );
    }

    attemptOutcome = await executeNpmInstallAttempts({
      npmExe,
      packageSpec,
      tempDir,
      sanitizedNpmEnv,
      npmGlobalRoot,
      expectedGlobalDir,
      platform,
      runCmd,
      useCustomRunCmd,
      fsOps,
      opts,
      stagedBackups,
      retainedBackups,
      rollbackFailures,
      rollback,
      onLine,
    });
  } finally {
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (err) {
        // `force` already ignores a missing dir; anything else leaves files behind, so say where.
        onLine(`! Could not remove temporary directory ${tempDir} (${err?.code || err?.message}); delete it manually.`, true);
      }
    }
  }

  const { cmdRes, sigintDeferred, eexistRemediation, promptCancelled, lastCollisionTarget, backupsAwaitVersionCheck } =
    attemptOutcome;
  const afterVer = readAppVersionFresh(installDir);
  if (sameResolvedPath(installDir, REPO_ROOT)) setCachedAppVersion(afterVer);
  const deferredCancel = Boolean(opts.signal?.aborted || sigintDeferred);
  const versionShortfall = Boolean(cmdRes?.ok) && !promptCancelled && isVersionBelowExpected(afterVer, targetVersion);
  if (backupsAwaitVersionCheck) {
    finalizeStagedNpmBackups({
      stagedBackups,
      versionShortfall,
      fsOps,
      cleanedCollisions,
      retainedBackups,
      restoredCollisions,
      rollbackFailures,
      onLine,
    });
  }

  return buildNpmFinalOutcome({
    cmdRes,
    promptCancelled,
    versionShortfall,
    eexistRemediation,
    lastCollisionTarget,
    platform,
    deferredCancel,
    beforeVer,
    afterVer,
    targetVersion,
    packageSpec,
    cleanedCollisions,
    retainedBackups,
    restoredCollisions,
    rollbackFailures,
    onLine,
  });
}

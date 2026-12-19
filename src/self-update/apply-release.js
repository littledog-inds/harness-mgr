import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HM_GITHUB_REPO, HM_RELEASES_URL, getMinimalUserAgent, setCachedAppVersion } from '../app-version.js';
import { compareSemver, resolveGithubLatestReleaseRedirect } from '../versions.js';
import {
  REPO_ROOT,
  isDowngradeTarget,
  isVersionBelowExpected,
  sameResolvedPath,
  sanitizeSemver,
} from './constants.js';
import { readAppVersionFresh } from './detect.js';
import {
  beforeSelfUpdateChange,
  buildSanitizedSubprocessEnv,
  resolveSelfUpdateBash,
  resolveSelfUpdatePowerShell,
  runNonInterruptibleSwap,
} from './subprocess-env.js';

async function resolveReleaseTargetVersion({ beforeVer, expectedVersion, onLine, opts }) {
  if (expectedVersion) return { ok: true, targetVersion: expectedVersion };
  const redirectRes = await resolveGithubLatestReleaseRedirect(HM_GITHUB_REPO, {
    signal: opts.signal,
    userAgent: getMinimalUserAgent(beforeVer),
    githubWebBaseUrl: opts.githubWebBaseUrl,
    timeoutMs: opts.timeoutMs,
    env: opts.env || process.env,
    fetchFn: opts.fetchFn,
    purpose: 'self-update release version lookup',
  });
  const targetVersion = redirectRes?.version ? sanitizeSemver(redirectRes.version, null) : null;
  if (targetVersion) return { ok: true, targetVersion };
  if (opts.signal?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return {
      ok: false,
      result: { ok: false, mode: 'release', cancelled: true, beforeVer, afterVer: beforeVer },
    };
  }
  const errMsg = 'Could not resolve a verified target release version — refusing to run an unpinned release installer.';
  onLine(errMsg, true);
  return {
    ok: false,
    result: {
      ok: false,
      mode: 'release',
      beforeVer,
      afterVer: beforeVer,
      releaseUrl: HM_RELEASES_URL,
      error: errMsg,
    },
  };
}

function validateReleaseInstallerScript({ installDir, platform, beforeVer, onLine }) {
  const scriptName = platform === 'win32' ? 'install.ps1' : 'install.sh';
  const sourceScript = path.join(installDir, 'scripts', scriptName);
  let scriptStat;
  try {
    scriptStat = fs.lstatSync(sourceScript);
  } catch {
    scriptStat = null;
  }
  if (!scriptStat || scriptStat.isSymbolicLink() || !scriptStat.isFile()) {
    onLine(
      `Release installer script not found or unsafe (${sourceScript}) — download the latest release at: ${HM_RELEASES_URL}`,
      true
    );
    return {
      ok: false,
      result: {
        ok: false,
        mode: 'release',
        manual: true,
        beforeVer,
        afterVer: beforeVer,
        releaseUrl: HM_RELEASES_URL,
      },
    };
  }
  return { ok: true, scriptName, sourceScript };
}

/**
 * Update an installer-managed GitHub Release archive in place via a staged copy of its shipped installer script.
 *
 * @feature self-update
 * @feature config-writes
 * @boundary Stages the verified release installer script in a private temp directory, runs the non-interruptible swap, and verifies the resulting hm version.
 */
export async function runReleaseSelfUpdate({
  installDir,
  beforeVer,
  expectedVersion,
  onLine,
  opts,
  platform,
  runCmd,
  useCustomRunCmd,
}) {
  if (opts.signal?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'release', cancelled: true, beforeVer, afterVer: beforeVer };
  }

  const resolved = await resolveReleaseTargetVersion({ beforeVer, expectedVersion, onLine, opts });
  if (!resolved.ok) return resolved.result;
  const { targetVersion } = resolved;

  if (isDowngradeTarget(beforeVer, targetVersion)) {
    const errMsg = `Refusing to downgrade hm from v${beforeVer} to older release v${targetVersion}.`;
    onLine(errMsg, true);
    return {
      ok: false,
      mode: 'release',
      downgradeRefused: true,
      beforeVer,
      afterVer: beforeVer,
      expectedVersion: targetVersion,
      error: errMsg,
    };
  }

  if (!opts.force) {
    const cmp = compareSemver(beforeVer, targetVersion);
    if (cmp !== null && cmp === 0) {
      onLine(`\n✓ hm is already up to date at v${beforeVer}.`, false);
      return { ok: true, mode: 'release', updated: false, beforeVer, afterVer: beforeVer };
    }
  }
  const stopRelease = await beforeSelfUpdateChange(opts, onLine, 'release', beforeVer);
  if (stopRelease) return stopRelease;

  const validatedScript = validateReleaseInstallerScript({ installDir, platform, beforeVer, onLine });
  if (!validatedScript.ok) return validatedScript.result;
  const { scriptName, sourceScript } = validatedScript;

  const targetTag = `v${targetVersion}`;
  let psBin = null;
  if (platform === 'win32') {
    psBin = resolveSelfUpdatePowerShell(opts);
    if (!psBin) {
      onLine(`Could not locate a trusted PowerShell executable — download the latest release at: ${HM_RELEASES_URL}`, true);
      return { ok: false, mode: 'release', manual: true, beforeVer, afterVer: beforeVer, releaseUrl: HM_RELEASES_URL };
    }
  }

  const mkdtempFn = typeof opts.fsOps?.mkdtempSync === 'function' ? opts.fsOps.mkdtempSync : fs.mkdtempSync;
  const copyFileFn = typeof opts.fsOps?.copyFileSync === 'function' ? opts.fsOps.copyFileSync : fs.copyFileSync;
  let tempDir = null;
  let cmdRes = null;
  let sigintDeferred = false;

  try {
    let tempScript;
    try {
      tempDir = mkdtempFn(path.join(os.tmpdir(), 'hm-self-update-'));
      tempScript = path.join(tempDir, scriptName);
      copyFileFn(sourceScript, tempScript);
      if (platform !== 'win32') {
        // A chmod failure on our own fresh copy is a real fault: it fails staging below (#557).
        fs.chmodSync(tempScript, 0o700);
      }
    } catch (err) {
      const errMsg = err?.message || 'Failed to stage release installer';
      onLine(`Failed to stage release installer: ${errMsg}`, true);
      return {
        ok: false,
        mode: 'release',
        beforeVer,
        afterVer: beforeVer,
        error: errMsg,
      };
    }

    if (opts.signal?.aborted) {
      onLine('Self-update cancelled before launch.', true);
      return { ok: false, mode: 'release', cancelled: true, beforeVer, afterVer: beforeVer };
    }

    onLine(`\n=== Updating installer-managed release (${targetTag}) ===`, false);
    if (opts.signal) {
      onLine(
        'Note: cancellation is deferred once the atomic release swap begins to prevent leaving hm partially replaced.',
        false
      );
    }

    const sanitizedEnv = buildSanitizedSubprocessEnv({ env: opts.env || process.env, platform, installDir, opts });
    const bashBin = platform === 'win32' ? null : resolveSelfUpdateBash({ platform, env: sanitizedEnv, opts, useCustomRunCmd });
    const cmd = platform === 'win32' ? psBin : bashBin;
    const args =
      platform === 'win32'
        ? [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            tempScript,
            '-InstallDir',
            installDir,
            '-Yes',
            '-Version',
            targetTag,
          ]
        : [tempScript, '--dir', installDir, '--yes', '--version', targetTag];

    try {
      const swap = await runNonInterruptibleSwap({
        cmd,
        args,
        cwd: tempDir,
        env: sanitizedEnv,
        onLine,
        platform,
        runCmd,
        useCustomRunCmd,
        swapLabel: 'release swap',
      });
      cmdRes = swap.cmdRes;
      sigintDeferred = swap.sigintDeferred;
    } catch (err) {
      cmdRes = { ok: false, cancelled: false, error: err?.message || 'Release installer failed' };
    }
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

  const afterVer = readAppVersionFresh(installDir);
  if (sameResolvedPath(installDir, REPO_ROOT)) setCachedAppVersion(afterVer);
  const deferredCancel = Boolean(opts.signal?.aborted || sigintDeferred);

  if (!cmdRes?.ok) {
    return {
      ok: false,
      mode: 'release',
      cancelled: Boolean(cmdRes?.cancelled),
      ...(deferredCancel ? { deferredCancel: true } : {}),
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      ...(cmdRes?.error ? { error: cmdRes.error } : {}),
    };
  }

  if (isVersionBelowExpected(afterVer, targetVersion)) {
    onLine(
      `\n! Release installer finished, but hm is still at v${afterVer} (expected v${targetVersion}). Download manually from ${HM_RELEASES_URL}.`,
      true
    );
    return {
      ok: false,
      mode: 'release',
      ...(deferredCancel ? { deferredCancel: true } : {}),
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      expectedVersion: targetVersion,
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
    mode: 'release',
    ...(deferredCancel ? { deferredCancel: true } : {}),
    updated: afterVer !== beforeVer,
    beforeVer,
    afterVer,
  };
}

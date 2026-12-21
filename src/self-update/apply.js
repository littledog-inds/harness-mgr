import path from 'node:path';
import { isOfflineMode } from '../net.js';
import { HM_RELEASES_URL, HM_WINGET_UPGRADE_HINT } from '../app-version.js';
import { captureSubprocess as execCapture } from '../subprocess.js';
import { runStreamingCommand } from '../updater.js';
import { REPO_ROOT, sanitizeSemver } from './constants.js';
import { detectInstallMode, readAppVersionFresh } from './detect.js';
import { runReleaseSelfUpdate } from './apply-release.js';
import { runNpmSelfUpdate } from './apply-npm.js';
import { runGitSelfUpdate } from './apply-git.js';

/**
 * Result of `runSelfUpdate`. `deferredCancel` marks a cancel that arrived after an atomic swap had started.
 *
 * @typedef {object} SelfUpdateResult
 * @property {boolean} ok
 * @property {string} [mode]
 * @property {string | null} [beforeVer]
 * @property {string | null} [afterVer]
 * @property {boolean} [updated]
 * @property {boolean} [cancelled]
 * @property {boolean} [deferredCancel]
 * @property {string} [error]
 * @property {string} [releaseUrl]
 * @property {boolean} [downgradeRefused]
 * @property {string} [expectedVersion]
 * @property {boolean} [manual]
 * @property {boolean} [offline]
 * @property {boolean} [dirty]
 * @property {boolean} [wrongBranch]
 * @property {string} [branch]
 */

/**
 * Safely update `hm` in place for Git checkouts, installer-managed releases, and global npm installs.
 * Refuses to modify a dirty Git tree, unmanaged directories, non-global npm installs, or downgrades.
 *
 * @feature self-update
 * @feature subprocess
 * @boundary Updates hm in place for verified git checkouts, release-installer archives, or global npm installs while refusing dirty trees, downgrades, and unmanaged directories.
 * @param {(...args: any[]) => any} [onLine]
 * @param {Record<string, any>} [opts]
 * @returns {Promise<SelfUpdateResult>}
 */
export async function runSelfUpdate(onLine = () => {}, opts = {}) {
  const installDir = opts.installDir ? path.resolve(opts.installDir) : REPO_ROOT;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const useCustomRunCmd = typeof opts.runCommand === 'function';
  const runCmd = useCustomRunCmd ? opts.runCommand : runStreamingCommand;
  const useCustomExec = typeof opts.execCapture === 'function';
  const execCap = useCustomExec ? opts.execCapture : execCapture;

  const beforeVer = readAppVersionFresh(installDir);
  const installInfo = detectInstallMode(installDir, { isWin: platform === 'win32' });

  if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) {
    const msg = 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); self-update is disabled.';
    onLine(msg, true);
    return {
      ok: false,
      offline: true,
      mode: installInfo.mode,
      beforeVer,
      afterVer: beforeVer,
      error: 'Offline mode enabled',
    };
  }

  let expectedVersion = null;
  if (typeof opts.expectedVersion === 'string' && opts.expectedVersion.trim()) {
    const cleaned = sanitizeSemver(opts.expectedVersion.trim().replace(/^v/i, ''), null);
    if (!cleaned) {
      onLine('Invalid target release version — refusing to self-update.', true);
      return {
        ok: false,
        mode: installInfo.mode,
        beforeVer,
        afterVer: beforeVer,
        error: 'Invalid target release version',
      };
    }
    expectedVersion = cleaned;
  }

  onLine(`Current hm version: v${beforeVer}`, false);
  onLine(`Install directory:  ${installDir}`, false);
  onLine(`Install mode:       ${installInfo.mode}`, false);

  if (installInfo.mode === 'release') {
    return runReleaseSelfUpdate({
      installDir,
      beforeVer,
      expectedVersion,
      onLine,
      opts,
      platform,
      runCmd,
      useCustomRunCmd,
    });
  }

  if (installInfo.mode === 'npm') {
    return runNpmSelfUpdate({
      installDir,
      beforeVer,
      expectedVersion,
      npmSource: installInfo.npmSource,
      onLine,
      opts,
      platform,
      runCmd,
      useCustomRunCmd,
      execCap,
      useCustomExec,
    });
  }

  if (installInfo.mode === 'winget') {
    onLine(HM_WINGET_UPGRADE_HINT, true);
    return { ok: false, mode: 'winget', manual: true, beforeVer, afterVer: beforeVer, releaseUrl: HM_RELEASES_URL };
  }

  if (installInfo.mode === 'homebrew') {
    onLine('Managed by Homebrew — upgrade with: brew upgrade harness-mgr', true);
    return { ok: false, mode: 'homebrew', manual: true, beforeVer, afterVer: beforeVer, releaseUrl: HM_RELEASES_URL };
  }

  if (installInfo.mode !== 'git') {
    onLine(
      `Not a git checkout, installer-managed release, or global npm install — download the latest release at: ${HM_RELEASES_URL}`,
      true
    );
    return { ok: false, mode: 'manual', manual: true, beforeVer, afterVer: beforeVer, releaseUrl: HM_RELEASES_URL };
  }

  return runGitSelfUpdate({
    installDir,
    beforeVer,
    expectedVersion,
    onLine,
    opts,
    runCmd,
    execCap,
  });
}

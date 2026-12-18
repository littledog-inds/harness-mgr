import { HM_RELEASES_URL, setCachedAppVersion } from '../app-version.js';
import { REPO_ROOT, isVersionBelowExpected, sameResolvedPath } from './constants.js';
import { readAppVersionFresh } from './detect.js';
import { beforeSelfUpdateChange, buildCleanGitEnv } from './subprocess-env.js';

export async function runGitSelfUpdate({
  installDir,
  beforeVer,
  expectedVersion,
  onLine,
  opts,
  runCmd,
  execCap,
}) {
  if (opts.signal?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'git', cancelled: true, beforeVer, afterVer: beforeVer };
  }

  const gitEnv = buildCleanGitEnv();
  const gitSignalOpt = opts.signal ? { signal: opts.signal } : {};

  // 0. Verify git top-level resolves to installDir before modifying anything
  const topRes = await execCap('git', ['rev-parse', '--show-toplevel'], {
    cwd: installDir,
    env: gitEnv,
    timeoutMs: 5000,
    ...gitSignalOpt,
  });
  if (opts.signal?.aborted || topRes?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'git', cancelled: true, beforeVer, afterVer: beforeVer };
  }
  const topLevel = (topRes.stdout || '').trim();
  if (topRes.code !== 0 || topRes.signal || !topLevel || !sameResolvedPath(topLevel, installDir)) {
    onLine(
      `Git repository root mismatch (expected ${installDir}, got ${topLevel || 'none'}) — refusing to self-update.`,
      true
    );
    return { ok: false, mode: 'git', beforeVer, afterVer: beforeVer };
  }

  // 1. Refuse to update if there are uncommitted changes
  const statusRes = await execCap('git', ['status', '--porcelain'], {
    cwd: installDir,
    env: gitEnv,
    timeoutMs: 5000,
    ...gitSignalOpt,
  });
  if (opts.signal?.aborted || statusRes?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'git', cancelled: true, beforeVer, afterVer: beforeVer };
  }
  if (statusRes.code !== 0 || statusRes.signal) {
    onLine(
      `Git check failed: ${statusRes.stderr || statusRes.error || (statusRes.signal ? `terminated by signal ${statusRes.signal}` : 'git unavailable')}`,
      true
    );
    return { ok: false, mode: 'git', beforeVer, afterVer: beforeVer };
  }
  if (statusRes.stdout.trim().length > 0) {
    onLine('Uncommitted local changes detected in the harness-mgr repo.', true);
    onLine('Commit or stash your changes before running `hm update` so nothing is overwritten.', true);
    return { ok: false, mode: 'git', dirty: true, beforeVer, afterVer: beforeVer };
  }

  // 2. Identify active branch
  const branchRes = await execCap('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd: installDir,
    env: gitEnv,
    timeoutMs: 5000,
    ...gitSignalOpt,
  });
  if (opts.signal?.aborted || branchRes?.aborted) {
    onLine('Self-update cancelled before start.', true);
    return { ok: false, mode: 'git', cancelled: true, beforeVer, afterVer: beforeVer };
  }
  if (branchRes.code !== 0 || branchRes.signal) {
    onLine(
      `Git branch check failed: ${branchRes.stderr || branchRes.error || (branchRes.signal ? `terminated by signal ${branchRes.signal}` : 'git unavailable')}`,
      true
    );
    return { ok: false, mode: 'git', beforeVer, afterVer: beforeVer };
  }
  const branch = (branchRes.stdout || '').trim();
  if (!branch || branch === 'HEAD') {
    onLine('Repository is on a detached HEAD — switch to `main` (`git checkout main`) before self-updating.', true);
    return { ok: false, mode: 'git', beforeVer, afterVer: beforeVer };
  }

  // 3. Fetch tags + fast-forward pull
  onLine(`\n=== Fetching latest updates from origin (${branch}) ===`, false);
  const fetchRes = await runCmd('git', ['fetch', '--tags', 'origin'], {
    cwd: installDir,
    env: gitEnv,
    onLine,
    signal: opts.signal,
  });
  if (!fetchRes.ok) return { ok: false, mode: 'git', cancelled: fetchRes.cancelled, beforeVer, afterVer: beforeVer };

  // Nothing to pull means nothing changes; any doubt counts as a change.
  if (typeof opts.beforeChange === 'function') {
    const behind = await Promise.resolve(
      execCap('git', ['rev-list', '--count', `HEAD..origin/${branch}`], {
        cwd: installDir,
        env: gitEnv,
        timeoutMs: 5000,
        signal: opts.signal,
      })
    ).catch(() => null);
    if (!(behind?.code === 0 && String(behind.stdout ?? '').trim() === '0')) {
      const stopGit = await beforeSelfUpdateChange(opts, onLine, 'git', beforeVer);
      if (stopGit) return stopGit;
    }
  }

  onLine(`\n=== Pulling origin/${branch} (fast-forward only) ===`, false);
  const pullRes = await runCmd('git', ['pull', '--ff-only', 'origin', branch], {
    cwd: installDir,
    env: gitEnv,
    onLine,
    signal: opts.signal,
  });
  if (!pullRes.ok) return { ok: false, mode: 'git', cancelled: pullRes.cancelled, beforeVer, afterVer: beforeVer };

  const afterVer = readAppVersionFresh(installDir);
  if (sameResolvedPath(installDir, REPO_ROOT)) setCachedAppVersion(afterVer);

  if (isVersionBelowExpected(afterVer, expectedVersion)) {
    if (branch !== 'main') {
      onLine(
        `\n! Still at v${afterVer} on branch \`${branch}\` (expected v${expectedVersion}). Switch to \`main\` (\`git checkout main\`) and re-run \`hm update\`.`,
        true
      );
      return {
        ok: false,
        mode: 'git',
        wrongBranch: true,
        branch,
        updated: afterVer !== beforeVer,
        beforeVer,
        afterVer,
        expectedVersion,
      };
    }
    onLine(
      `\n! Pulled origin/${branch}, but hm is still at v${afterVer} (expected v${expectedVersion}). Check your origin remote or download from ${HM_RELEASES_URL}.`,
      true
    );
    return {
      ok: false,
      mode: 'git',
      branch,
      updated: afterVer !== beforeVer,
      beforeVer,
      afterVer,
      expectedVersion,
      releaseUrl: HM_RELEASES_URL,
    };
  }

  if (afterVer !== beforeVer) {
    onLine(`\n✓ Updated hm: v${beforeVer} → v${afterVer}. Restart \`hm\` to load the updated code.`, false);
  } else if (branch !== 'main') {
    onLine(`\n✓ Branch \`${branch}\` is already up to date with origin/${branch} at v${afterVer}.`, false);
  } else {
    onLine(`\n✓ hm is already up to date at v${afterVer}.`, false);
  }
  return { ok: true, mode: 'git', updated: afterVer !== beforeVer, beforeVer, afterVer, branch };
}

import fs from 'node:fs';
import { asciiVerbatim, asciiVerbatimData, c, cErr } from '../../ansi.js';
import { loadConfig, loadConfigReadOnly } from '../../config.js';
import {
  canPromptInteractively,
  isDryRun,
  promptConfirm,
  cleanSingleLine,
  CliError,
  withCliActivity,
} from '../shared.js';
import { isQuietMode } from '../plain.js';
import { guardPreMutation } from '../pre-mutation.js';

function snapshotArtifactIdentity(itemPath) {
  if (!itemPath || typeof itemPath !== 'string') return null;
  try {
    const st = fs.lstatSync(itemPath, { bigint: true });
    return {
      dev: st.dev,
      ino: st.ino,
      isDir: st.isDirectory(),
      isFile: st.isFile(),
      isSymlink: st.isSymbolicLink(),
      size: st.size,
      mtimeNs: st.mtimeNs,
      birthtimeNs: st.birthtimeNs,
    };
  } catch {
    return null;
  }
}

function identitiesMatch(before, after) {
  if (!before || !after) return false;
  if (before.isSymlink || after.isSymlink) return false;
  if (before.isDir !== after.isDir || before.isFile !== after.isFile) return false;
  if (before.dev !== after.dev || before.ino !== after.ino) return false;
  if (!before.isDir && (before.size !== after.size || before.mtimeNs !== after.mtimeNs)) return false;
  if (before.isDir && before.birthtimeNs !== after.birthtimeNs) return false;
  return true;
}

function renderCleanDryRun(plan, { isJson, quiet, formatBytes }) {
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: true,
          wouldRemoveCount: plan.toRemove.length,
          bytesToFree: plan.bytesToFree,
          toRemove: plan.toRemove.map((item) => ({
            path: item.path,
            sizeBytes: item.sizeBytes || 0,
            isDirectory: Boolean(item.isDirectory),
          })),
          keptCount: plan.kept.length,
          skippedDirsCount: plan.skippedDirs.length,
        },
        null,
        2
      )
    );
    return;
  }
  if (!quiet) {
    console.log(c.bold('Dry-run preview (no files will be deleted):'));
    if (plan.toRemove.length === 0) {
      console.log(c.gray('  Would remove 0 artifact(s).'));
    } else {
      for (const item of plan.toRemove) {
        console.log(
          `  Would remove: ${c.cyan(asciiVerbatim(cleanSingleLine(item.path || '')))} (${formatBytes(item.sizeBytes || 0)})`
        );
      }
      console.log(
        c.green(`Would remove ${plan.toRemove.length} artifact(s), freeing ${formatBytes(plan.bytesToFree)}.`)
      );
    }
    if (plan.kept.length > 0) {
      console.log(
        c.gray(`Would keep ${plan.kept.length} newest .old binary for rollback (pass --purge or --all to include).`)
      );
    }
    if (plan.skippedDirs.length > 0) {
      console.log(
        c.gray(`Would skip ${plan.skippedDirs.length} .broken-* director(ies) (pass --all to include).`)
      );
    }
  }
}

async function confirmAndRevalidatePurge(ctx, { artifacts, plan, flags, signal, quiet, noInputFlag, deps }) {
  const isInteractive =
    typeof deps?.isInteractive === 'function' ? Boolean(deps.isInteractive(ctx)) : canPromptInteractively(ctx);
  if (flags.has('--json') || !isInteractive) {
    const modeFlag = flags.has('--purge') ? '--purge' : '--all';
    throw new CliError(`Refusing to run \`hm clean ${modeFlag}\` non-interactively without confirmation.`, {
      exitCode: 2,
      code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
      hint: 'Pass --yes (-y) to confirm purge, or --dry-run (-n) to preview.',
    });
  }
  const prePromptIdentities = new Map(
    plan.toRemove.map((item) => [item.path, snapshotArtifactIdentity(item.path)])
  );
  const confirmFn =
    typeof deps?.promptConfirm === 'function'
      ? deps.promptConfirm
      : (q) =>
          promptConfirm(q, {
            input: ctx?.stdin || process.stdin,
            output: ctx?.stderr || process.stderr,
            signal,
          });
  const confirmed = await confirmFn(`Purge ${plan.toRemove.length} backup/artifact item(s) permanently? [y/N] `);
  if (!confirmed) {
    ctx.activity?.set({ outcome: 'cancelled' });
    if (!quiet) console.log(c.gray('Cancelled.'));
    return { cancelled: true, effectiveArtifacts: artifacts, skippedChanged: [] };
  }
  // Revalidate each planned target after interactive confirmation to avoid TOCTOU deletion of replaced paths
  const blockedPaths = new Set();
  const skippedChanged = [];
  for (const [targetPath, beforeId] of prePromptIdentities.entries()) {
    const afterId = snapshotArtifactIdentity(targetPath);
    if (beforeId === null && afterId === null) continue;
    if (beforeId === null || !identitiesMatch(beforeId, afterId)) {
      blockedPaths.add(targetPath);
      skippedChanged.push(targetPath);
    }
  }
  const effectiveArtifacts =
    blockedPaths.size > 0 ? artifacts.filter((item) => !blockedPaths.has(item.path)) : artifacts;
  return { cancelled: false, effectiveArtifacts, skippedChanged };
}

function renderCleanOutcome(res, { artifacts, includeDirs, isJson, quiet, cancelled, skippedChanged, formatBytes, exitCode }) {
  if (isJson) {
    const hasProblems = res.errors.length > 0 || skippedChanged.length > 0;
    console.log(
      JSON.stringify(
        {
          ok: !hasProblems && !cancelled,
          ...(cancelled ? { cancelled: true } : {}),
          dryRun: false,
          removedCount: res.removedCount,
          freedBytes: res.freedBytes,
          keptCount: res.keptCount,
          skippedDirsCount: !includeDirs ? artifacts.filter((a) => a.isDirectory).length : 0,
          skippedChanged,
          errors: res.errors.map((e) => ({ path: e.path, error: cleanSingleLine(e.error) })),
        },
        null,
        2
      )
    );
    if (exitCode) process.exitCode = exitCode;
    return;
  }
  if (cancelled) {
    console.error(
      cErr.yellow(`Cancelled after removing ${res.removedCount} artifact(s), freed ${formatBytes(res.freedBytes)}.`)
    );
  } else if (!quiet) {
    console.log(c.green(`Removed ${res.removedCount} artifact(s), freed ${formatBytes(res.freedBytes)}.`));
    if (res.keptCount > 0) {
      console.log(
        c.gray(`Kept ${res.keptCount} newest .old binary for rollback (pass --purge or --all to delete everything).`)
      );
    }
    if (!includeDirs && artifacts.some((a) => a.isDirectory)) {
      console.log(c.gray('Skipped .broken-* directories (pass --all to remove them too).'));
    }
  }
  for (const changedPath of skippedChanged) {
    console.error(
      cErr.yellow(
        `Skipped "${asciiVerbatim(cleanSingleLine(changedPath))}": target changed while awaiting confirmation, or could not be checked (re-run to confirm).`
      )
    );
  }
  for (const e of res.errors) {
    console.error(
      cErr.red(
        `Failed to remove ${asciiVerbatim(cleanSingleLine(e.path))}: ${asciiVerbatimData(cleanSingleLine(e.error), [cleanSingleLine(e.path)])}`
      )
    );
  }
  if (exitCode) process.exitCode = exitCode;
}

async function runCleanCommand(ctx, deps = null) {
  const { flags, signal } = ctx;
  const [{ scanLeftoverArtifacts }, { cleanLeftoverArtifacts, planBackupCleanup, formatBytes }] =
    deps?.scanner && deps?.updater
      ? [deps.scanner, deps.updater]
      : await Promise.all([import('../../scanner.js'), import('../../updater.js')]);
  const artifacts = scanLeftoverArtifacts();
  const includeDirs = flags.has('--all');
  const purge = flags.has('--purge') || includeDirs;
  const dryRun = isDryRun(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const isJson = Boolean(ctx.jsonMode || flags.has('--json'));
  const quiet = isQuietMode(ctx);
  const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));
  const keepLatestCfg =
    deps && typeof deps.keepLatestOldBackup === 'boolean'
      ? deps.keepLatestOldBackup
      : Boolean((dryRun ? loadConfigReadOnly() : loadConfig()).keepLatestOldBackup);
  const keepLatestOld = !purge && keepLatestCfg;

  if (artifacts.length === 0) {
    ctx.activity?.skip();
    if (isJson) {
      console.log(
        JSON.stringify(
          { ok: true, dryRun, removedCount: 0, freedBytes: 0, keptCount: 0, skippedDirsCount: 0, toRemove: [], errors: [] },
          null,
          2
        )
      );
      return;
    }
    if (!quiet) console.log(c.green('No leftover backup artifacts to clean.'));
    return;
  }

  const plan = planBackupCleanup(artifacts, { includeDirs, keepLatestOld });
  if (dryRun) {
    renderCleanDryRun(plan, { isJson, quiet, formatBytes });
    return;
  }

  let effectiveArtifacts = artifacts;
  const skippedChanged = [];
  if (purge && !autoYes && plan.toRemove.length > 0) {
    const confirmRes = await confirmAndRevalidatePurge(ctx, {
      artifacts,
      plan,
      flags,
      signal,
      quiet,
      noInputFlag,
      deps,
    });
    if (confirmRes.cancelled) return;
    effectiveArtifacts = confirmRes.effectiveArtifacts;
    skippedChanged.push(...confirmRes.skippedChanged);
  }

  let checkedPlan = null;
  let cancelled = false;
  if (!deps || deps.preMutation) {
    const cleanupPlan = planBackupCleanup(effectiveArtifacts, { includeDirs, keepLatestOld });
    const doomed = cleanupPlan.toRemove.map((item) => item.path);
    const { treeIdentity } = await import('../../auto-backup.js');
    const beforeBackup = new Map();
    for (const p of doomed) beforeBackup.set(p, await treeIdentity(p));
    try {
      await (deps?.preMutation || guardPreMutation)(ctx, 'clean', doomed, { allowSkipped: true, destructive: true });
    } catch (err) {
      // Ctrl+C during the backup: nothing was removed, and the report below says so.
      if (!ctx.signal?.aborted) throw err;
      cancelled = true;
    }
    // The backup takes time: revalidate again immediately before deletion.
    // A null identity (unreadable or too large) proves nothing, so those are kept too.
    checkedPlan = { items: cleanupPlan.toRemove, before: beforeBackup, kept: cleanupPlan.kept.length };
  }

  let res;
  if (cancelled) {
    res = { removedCount: 0, freedBytes: 0, errors: [], keptCount: checkedPlan?.kept ?? 0 };
  } else if (checkedPlan) {
    // The backup takes time: each item is rechecked immediately before its own deletion.
    const { removeCheckedArtifacts } = await import('../../auto-backup.js');
    const { changed, ...removal } = await removeCheckedArtifacts(
      checkedPlan.items,
      checkedPlan.before,
      (list) => cleanLeftoverArtifacts(list, { includeDirs: true, keepLatestOld: false }),
      ctx.signal
    );
    skippedChanged.push(...changed);
    res = { ...removal, keptCount: checkedPlan.kept };
  } else {
    res = cleanLeftoverArtifacts(effectiveArtifacts, { includeDirs, keepLatestOld });
  }

  // A cancel still reports the partial counts and every failure, then exits 130.
  if (checkedPlan && ctx.signal?.aborted) cancelled = true;
  if (cancelled) ctx.activity?.set({ outcome: 'cancelled' });
  const hasProblems = res.errors.length > 0 || skippedChanged.length > 0;
  const exitCode = cancelled ? 130 : hasProblems ? 1 : 0;
  renderCleanOutcome(res, { artifacts, includeDirs, isJson, quiet, cancelled, skippedChanged, formatBytes, exitCode });
}

export async function cmdClean(ctx, deps = null) {
  if (ctx?.flags?.has('--wsl')) return (await import('../../wsl-bridge.js')).runWslBridgeCommand('clean', ctx, deps);
  return withCliActivity(ctx, { action: 'clean' }, () => runCleanCommand(ctx, deps));
}

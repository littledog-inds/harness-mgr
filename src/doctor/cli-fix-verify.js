// CLI presentation & 1-step rollback helpers for batched Doctor post-fix verification (#1027).

import { c, cErr, getIconMode } from '../ansi.js';
import { asciiVerbatim } from '../text.js';
import { wrapIndentedText } from '../cli/layout.js';
import { cleanSingleLine } from '../cli/shared.js';
import {
  POST_FIX_VERIFICATION_STATUS,
  isInstallerNonRollbackItem,
  isManualRollbackOnlyItem,
  rollbackDoctorFixBatch,
} from './post-fix-batch.js';

/**
 * Render verification status tag + item line for one applied Doctor fix in CLI output.
 * Never prints a green checkmark or claims "Fixed" when `verificationStatus === 'verification-failed'`.
 *
 * @param {Record<string, any>} r
 * @param {{ cols: number, recordTextVerbatim: (text: unknown, rec: any) => string }} fmt
 */
export function printCliAppliedFixOutcome(r, { cols, recordTextVerbatim }) {
  const okGlyph = getIconMode() === 'ascii' ? '+' : '✓';
  const warnGlyph = '!';
  const vStatus = r.verificationStatus || r.verification?.verificationStatus || null;
  const isVerFailed = vStatus === POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED || r.verification?.ok === false;
  const tag =
    vStatus === POST_FIX_VERIFICATION_STATUS.VERIFIED_LIVE
      ? ` ${c.green('[verified-live]')}`
      : vStatus === POST_FIX_VERIFICATION_STATUS.VERIFIED_STATIC
        ? ` ${c.cyan('[verified-static]')}`
        : isVerFailed
          ? ` ${c.yellow('[verification-failed]')}`
          : '';
  const body = isVerFailed
    ? `[${cleanSingleLine(r.kind)}] Applied (verification failed) — ${recordTextVerbatim(r.verificationDetail || r.verification?.verificationDetail || r.title || 'Verification failed', r)}`
    : `[${cleanSingleLine(r.kind)}] ${recordTextVerbatim(r.message || r.title || 'Applied', r)}${tag}`;
  const prefix = isVerFailed ? `${c.yellow(warnGlyph)} ` : `${c.green(okGlyph)} `;

  for (const line of wrapIndentedText(body, cols, { indent: 2, continuationIndent: 4, prefix })) {
    console.log(line);
  }
  if (Array.isArray(r.warnings)) {
    for (const w of r.warnings) {
      for (const line of wrapIndentedText(recordTextVerbatim(w, r), cols, {
        indent: 4,
        continuationIndent: 6,
        prefix: `${c.yellow('!')} `,
      })) {
        console.log(line);
      }
    }
  }
  if (isVerFailed && r.verification?.restoreCommand) {
    const alreadyInWarn = Array.isArray(r.warnings) && r.warnings.some((w) => String(w).includes(r.verification.restoreCommand));
    if (!alreadyInWarn) {
      const rbLabel =
        r.verification.restoreScope === 'receipt-only'
          ? 'Manual recovery (receipt only)'
          : r.verification.restoreScope === 'settings-only'
            ? 'Manual settings recovery (settings only)'
            : r.verification.restoreScope === 'full-snapshot'
              ? 'Full-snapshot rollback'
              : 'Rollback';
      for (const line of wrapIndentedText(`${rbLabel}: ${r.verification.restoreCommand}`, cols, {
        indent: 4,
        continuationIndent: 6,
        prefix: `${c.yellow('->')} `,
      })) {
        console.log(line);
      }
    }
  }
}

/**
 * Print the consolidated batch verification banner (`X verified-live · Y verified-static · Z verification-failed`).
 *
 * @param {any} batch
 * @param {number} cols
 */
export function printCliBatchVerificationBanner(batch, cols) {
  const s = batch?.summary;
  if (!s || s.total === 0) return;
  const sep = getIconMode() === 'ascii' ? ' | ' : ' · ';
  const livePart = c.green(`${s.verifiedLive} verified-live`);
  const staticPart = c.cyan(`${s.verifiedStatic} verified-static`);
  const failPart = s.verificationFailed > 0 ? c.red(`${s.verificationFailed} verification-failed`) : c.gray('0 verification-failed');
  const uncheckedPart = Number(s.unchecked) > 0 ? `${sep}${c.gray(`${s.unchecked} unchecked`)}` : '';
  const unattr = Array.isArray(s.unattributedNewErrors) ? s.unattributedNewErrors : [];
  const batchErrPart = unattr.length > 0 ? `${sep}${c.red(`${unattr.length} batch error(s)`)}` : '';
  const line = `${livePart}${sep}${staticPart}${sep}${failPart}${uncheckedPart}${batchErrPart}`;
  for (const wrapped of wrapIndentedText(line, cols, { indent: 2, continuationIndent: 4, prefix: `${c.bold('Verification:')} ` })) {
    console.log(wrapped);
  }
  for (const ne of unattr) {
    for (const wrapped of wrapIndentedText(`[${cleanSingleLine(ne.kind)}] ${cleanSingleLine(ne.title)}`, cols, {
      indent: 4,
      continuationIndent: 6,
      prefix: `${c.red('!')} `,
    })) {
      console.log(wrapped);
    }
  }
}

/**
 * Offer an immediate interactive 1-step rollback prompt when one or more applied fixes failed verification.
 * Supports selective rollback (failed items only) or full-batch rollback when mixed outcomes exist.
 *
 * @param {any} batch
 * @param {{
 *   isInteractive: boolean,
 *   isJson: boolean,
 *   quiet: boolean,
 *   assumeYes: boolean,
 *   askLine: (q: string) => Promise<string | null>,
 *   askConfirm: (q: string) => Promise<boolean>,
 *   restoreBackupSnapshot?: (backupId: string, opts?: Record<string, any>) => Promise<any> | any,
 *   signal?: AbortSignal | null,
 * }} opts
 */
export async function maybePromptCliBatchRollback(batch, opts) {
  const s = batch?.summary;
  if (!s || s.verificationFailed === 0 || s.failedBackupIds.length === 0) return null;
  if (opts.isJson || opts.quiet || opts.assumeYes || !opts.isInteractive) return null;

  const failedRollbackable = (batch?.items || []).filter(
    (it) =>
      it?.verification?.verificationStatus === POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED &&
      it?.backupId &&
      !isInstallerNonRollbackItem(it) &&
      !isManualRollbackOnlyItem(it)
  );
  if (failedRollbackable.length === 0) return null;
  const passingItems = (batch?.items || []).filter(
    (it) => it?.verification?.verificationStatus !== POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED
  );
  const passingSummary =
    passingItems.length > 0
      ? passingItems
          .slice(0, 3)
          .map((it) => `[${cleanSingleLine(it.kind)}] ${cleanSingleLine(it.title || it.ruleId || it.kind)}`)
          .join(', ') + (passingItems.length > 3 ? `, +${passingItems.length - 3} more` : '')
      : '';
  const hasUnknownFailedPaths = failedRollbackable.some(
    (it) => (!Array.isArray(it.targetPaths) || it.targetPaths.length === 0) && !it.targetPath
  );

  let mode = /** @type {'failed' | 'all' | null} */ (null);
  let allowWholeSnapshotRestore = false;
  if (hasUnknownFailedPaths) {
    const promptText =
      passingItems.length > 0
        ? `Verification failed for ${s.verificationFailed}/${s.total} fix(es) with unknown target paths. Full-batch rollback will ALSO revert ${passingItems.length} passing fix(es) (${passingSummary}) and restore entire pre-fix snapshot(s). Roll back the ENTIRE batch? [y/N] `
        : `Verification failed for ${s.verificationFailed} fix(es) with unknown target paths. Restore entire pre-fix backup snapshot(s) (reverts all files in snapshot)? [y/N] `;
    const yes = await opts.askConfirm(promptText);
    if (yes) {
      mode = 'all';
      allowWholeSnapshotRestore = true;
    }
  } else if (s.total > s.verificationFailed && s.selectiveRollbackSafe !== false) {
    const raw = await opts.askLine(
      `Verification failed for ${s.verificationFailed}/${s.total} fix(es). Roll back [f]ailed only, [a]ll in batch, or [n]one? [f/a/N] `
    );
    const ans = String(raw || '').trim().toLowerCase();
    if (ans === 'f' || ans === 'failed') mode = 'failed';
    else if (ans === 'a' || ans === 'all') mode = 'all';
  } else {
    const promptText =
      passingItems.length > 0 && s.selectiveRollbackSafe === false
        ? `Verification failed for ${s.verificationFailed}/${s.total} fix(es) (overlapping file edits require full-batch rollback, which will ALSO revert ${passingItems.length} passing fix(es): ${passingSummary}). Roll back the ENTIRE batch? [y/N] `
        : `Verification failed for ${s.verificationFailed} fix(es). Roll back to pre-fix backup now? [y/N] `;
    const yes = await opts.askConfirm(promptText);
    if (yes) mode = s.selectiveRollbackSafe === false ? 'all' : 'failed';
  }

  if (!mode) return null;
  let restoreFn = opts.restoreBackupSnapshot;
  if (typeof restoreFn !== 'function') {
    const mod = await import('../backup.js');
    restoreFn = mod.restoreBackupSnapshotAsync;
  }
  const rollback = await rollbackDoctorFixBatch(batch, {
    mode,
    ...(allowWholeSnapshotRestore ? { allowWholeSnapshotRestore: true } : {}),
    restoreBackupSnapshot: restoreFn,
    signal: opts.signal,
  });
  if (rollback.ok) {
    console.log(
      c.green(
        `  Rolled back ${rollback.restored.length} backup target(s) (${mode === 'all' ? 'full batch' : 'failed fixes only'}).`
      )
    );
  } else {
    if (rollback.restored.length > 0) {
      console.log(
        c.yellow(
          `  Partially rolled back ${rollback.restored.length} backup target(s); some fixes could not be restored.`
        )
      );
    }
    for (const f of rollback.failed) {
      console.error(cErr.red(`  Rollback failed (${f.backupId || 'unknown'}): ${f.error}`));
    }
    for (const u of rollback.unrestorable || []) {
      console.error(cErr.yellow(`  Skipped rollback (${cleanSingleLine(u.reason || 'no backup snapshot')}): [${cleanSingleLine(u.kind)}] ${cleanSingleLine(u.title)}`));
    }
  }
  return rollback;
}

/**
 * Render a Tier 2 fix plan's diff/preview lines and warnings for CLI confirmation prompts (#1196).
 *
 * @param {Record<string, any>} plan
 * @param {{
 *   includeHeader?: boolean,
 *   maxDiffLines?: number,
 *   maxPreviewLines?: number,
 *   maxWarnings?: number,
 *   formatText: (text: unknown) => string,
 *   formatWarning: (text: unknown) => string,
 * }} opts
 */
export function printCliTier2PlanPreview(plan, opts) {
  const { includeHeader = false, maxDiffLines, maxPreviewLines, maxWarnings = 6, formatText, formatWarning } = opts;
  if (includeHeader) {
    console.log('');
    console.log(`  ${c.cyan('[diff]')} ${c.bold(cleanSingleLine(plan.title || plan.kind))}`);
    if (plan.summary) console.log(`  ${formatText(plan.summary)}`);
  }
  if (plan.diffText) {
    const rawDiffLines = String(plan.diffText).split('\n');
    const diffLines = typeof maxDiffLines === 'number' ? rawDiffLines.slice(0, maxDiffLines) : rawDiffLines;
    for (const dl of diffLines) {
      const vdl = asciiVerbatim(dl);
      const styled = dl.startsWith('+') ? c.green(vdl) : dl.startsWith('-') ? c.red(vdl) : c.gray(vdl);
      console.log(`    ${styled}`);
    }
  } else if (Array.isArray(plan.previewLines)) {
    const previewLines = typeof maxPreviewLines === 'number' ? plan.previewLines.slice(0, maxPreviewLines) : plan.previewLines;
    for (const pl of previewLines) {
      console.log(`    ${c.gray(formatText(pl))}`);
    }
  }
  if (Array.isArray(plan.warnings)) {
    for (const w of plan.warnings.slice(0, maxWarnings)) {
      console.log(`    ${c.yellow(`Warning: ${formatWarning(w)}`)}`);
    }
  }
}

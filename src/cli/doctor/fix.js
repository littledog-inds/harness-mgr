import { c, cErr, getIconMode } from '../../ansi.js';
import { resolveCliColumns } from '../layout.js';
import {
  canPromptInteractively,
  promptLine,
  promptConfirm,
  cleanSingleLine,
  CliError,
  isAbortError,
  throwIfAborted,
} from '../shared.js';
import { isQuietMode } from '../plain.js';
import {
  maybePromptCliBatchRollback,
  printCliAppliedFixOutcome,
  printCliBatchVerificationBanner,
  printCliTier2PlanPreview,
} from '../../doctor/cli-fix-verify.js';
import { finalizeCliDoctorFixOutput, validateDoctorFixReportFlags } from '../../doctor/cli-fix-report.js';
import {
  FIX_TIERS,
  redactDoctorText,
  planDoctorFix,
  planDoctorFixes,
  planHmShadowedFix,
  applyDoctorFix,
  finalizeDoctorFixBatch,
  createDoctorFixBatches,
} from '../../doctor-fixers.js';
import { JSON_SCHEMA_VERSION } from '../../json-contracts.js';
import { planTextVerbatim, recordTextVerbatim } from './verbatim.js';
import {
  projectPlanRecord,
  projectNonExecutedPlanRecord,
  projectOutcomeRecord,
  buildHmShadowedTopLevelFields,
  renderFixDryRunOutput,
} from './fix-render.js';

function assertSafeHmShadowedDryRun(planBundle, { kindFilter, assumeYes, safeOnly }) {
  if (kindFilter !== 'hm-shadowed' || !assumeYes || safeOnly) return;
  const hmPlan =
    planBundle.tier2.find((p) => p.kind === 'hm-shadowed') ||
    planBundle.skipped.find((p) => p.kind === 'hm-shadowed');
  if (hmPlan && !hmPlan.unambiguousAutoSafe) {
    throw new CliError(
      hmPlan.autoYesUnsafeReason ||
        hmPlan.reason ||
        'Refusing unattended hm-shadowed cleanup: cannot safely determine a single unambiguous removal plan.',
      {
        exitCode: 1,
        code: 'UNSAFE_HM_SHADOWED_FIX',
        hint:
          hmPlan.manualGuidance ||
          'Re-run `hm doctor --fix hm-shadowed` interactively to choose which install to keep.',
        details: {
          kept: hmPlan.kept ?? null,
          removed: [],
          skipped: Array.isArray(hmPlan.skipped) ? hmPlan.skipped : [],
          dryRun: true,
          configPreserved: true,
          ...(hmPlan.manualGuidance ? { manualGuidance: hmPlan.manualGuidance } : {}),
        },
      }
    );
  }
}

function assertSafeHmShadowedUnattended(planBundle, { kindFilter, assumeYes, safeOnly }) {
  if (kindFilter !== 'hm-shadowed' || !assumeYes || safeOnly || planBundle.tier2.length !== 0) return;
  const hmSkipped = planBundle.skipped.find((s) => s.kind === 'hm-shadowed');
  if (!hmSkipped) return;
  throw new CliError(
    hmSkipped.autoYesUnsafeReason ||
      hmSkipped.reason ||
      'Refusing unattended hm-shadowed cleanup: no installs can be automatically removed safely.',
    {
      exitCode: 1,
      code: 'UNSAFE_HM_SHADOWED_FIX',
      hint: hmSkipped.manualGuidance || 'Clean up unmanaged or git-based hm installations manually.',
      details: {
        kept: hmSkipped.kept ?? null,
        removed: [],
        skipped: Array.isArray(hmSkipped.skipped) ? hmSkipped.skipped : [],
        dryRun: false,
        configPreserved: true,
        ...(hmSkipped.manualGuidance ? { manualGuidance: hmSkipped.manualGuidance } : {}),
      },
    }
  );
}

async function chooseHmShadowedPlanInteractively(plan, state) {
  const { targetCwd, signal, dryRun, askLine, askConfirm, skipped, failed, failedRawPairs } = state;
  const installs = Array.isArray(plan.installs) ? plan.installs : [];
  const recIdx = plan.recommendedKeepIndex || 1;
  console.log('');
  console.log(`  ${c.cyan('[diff]')} ${c.bold('Resolve Multiple hm Installations on PATH')}`);
  console.log('');
  for (const inst of installs) {
    const roleBadge = inst.isActive ? c.green('[ACTIVE]  ') : c.yellow('[SHADOWED]');
    const verStr = inst.version ? `v${cleanSingleLine(inst.version)}` : 'v—';
    const recTag = inst.index === recIdx ? c.green(' (recommended)') : '';
    const manTag = inst.removable === false ? c.gray(' [manual only]') : '';
    console.log(
      `    ${c.bold(`[${inst.index}]`)} ${roleBadge} ${c.bold(cleanSingleLine(inst.installType))}  ${verStr}${recTag}${manTag}`
    );
    console.log(`        Path: ${c.gray(cleanSingleLine(inst.execPath || inst.installDir || '—'))}`);
  }
  console.log('');

  const rawChoice = await askLine(
    `Which hm install do you want to KEEP? [1-${installs.length}, Enter=${recIdx}, or q to cancel]: `
  );
  throwIfAborted(signal);
  const choice = rawChoice === null ? '' : String(rawChoice).trim().toLowerCase();
  if (choice === 'q' || choice === 'quit' || choice === 'cancel') {
    skipped.push(projectNonExecutedPlanRecord(plan, dryRun, { status: 'skipped', reason: 'Cancelled by user' }));
    return null;
  }
  const chosenIdx = choice === '' ? recIdx : Number(choice);
  if (!Number.isInteger(chosenIdx) || chosenIdx < 1 || chosenIdx > installs.length) {
    throw new CliError(`Invalid hm installation selection: "${cleanSingleLine(choice)}"`, {
      exitCode: 1,
      code: 'INVALID_SELECTION',
      hint: `Enter a number from 1 to ${installs.length}, or press Enter to keep [${recIdx}].`,
    });
  }

  const effectivePlan = await planHmShadowedFix(plan.item, {
    cwd: targetCwd,
    keepIndex: chosenIdx,
    ...(plan.platform ? { platform: plan.platform } : {}),
  });
  if (effectivePlan.status !== 'planned') {
    console.log(c.yellow(`\n  ${cleanSingleLine(effectivePlan.reason || effectivePlan.error || 'Nothing can be automatically removed.')}`));
    if (effectivePlan.manualGuidance) {
      for (const gl of String(effectivePlan.manualGuidance).split('\n')) {
        console.log(`    ${c.gray(cleanSingleLine(gl))}`);
      }
    }
    if (effectivePlan.status === 'failed') {
      const failRec = {
        status: 'failed',
        ok: false,
        error: effectivePlan.error || 'Selected hm installation cannot be kept safely',
      };
      failed.push(projectNonExecutedPlanRecord(effectivePlan, dryRun, failRec));
      failedRawPairs.push({ plan: effectivePlan, result: { ...effectivePlan, ...failRec } });
    } else {
      skipped.push(
        projectNonExecutedPlanRecord(effectivePlan, dryRun, {
          status: 'skipped',
          reason: effectivePlan.reason || effectivePlan.error || 'No removable hm installations selected',
        })
      );
    }
    return null;
  }

  console.log('');
  for (const pl of effectivePlan.previewLines || []) {
    const cleanPl = cleanSingleLine(pl);
    const styled = cleanPl.startsWith('KEEP:')
      ? c.green(cleanPl)
      : cleanPl.startsWith('REMOVE:')
        ? c.red(cleanPl)
        : cleanPl.startsWith('Preserved:')
          ? c.cyan(cleanPl)
          : cleanPl.startsWith('Warning:')
            ? c.yellow(cleanPl)
            : c.gray(cleanPl);
    console.log(`    ${styled}`);
  }
  console.log('');

  const confirmed = await askConfirm(
    `Proceed with removing ${effectivePlan.removed.length} shadowed hm install(s)? [y/N] `
  );
  throwIfAborted(signal);
  if (!confirmed) {
    skipped.push(projectNonExecutedPlanRecord(effectivePlan, dryRun, { status: 'skipped', reason: 'Cancelled by user' }));
    return null;
  }
  return effectivePlan;
}

async function handleHmShadowedPlan(plan, state) {
  const {
    kindFilter,
    assumeYes,
    isJson,
    isInteractive,
    noInputFlag,
    dryRun,
    targetCwd,
    signal,
    onLine,
    isTrustedStaleLockPath,
    runCommand,
    unlinkFile,
    removeDir,
    skipped,
    record,
  } = state;
  let effectivePlan = plan;

  if (assumeYes) {
    if (!plan.unambiguousAutoSafe) {
      if (kindFilter === 'hm-shadowed') {
        throw new CliError(plan.autoYesUnsafeReason || 'Refusing unattended hm-shadowed removal.', {
          exitCode: 1,
          code: 'UNSAFE_HM_SHADOWED_FIX',
          hint:
            plan.manualGuidance ||
            'Re-run `hm doctor --fix hm-shadowed` interactively to choose which install to keep.',
          details: {
            kept: plan.kept ?? null,
            removed: [],
            skipped: Array.isArray(plan.skipped) ? plan.skipped : [],
            dryRun: false,
            configPreserved: true,
            ...(plan.manualGuidance ? { manualGuidance: plan.manualGuidance } : {}),
          },
        });
      }
      skipped.push(
        projectNonExecutedPlanRecord(plan, dryRun, {
          status: 'skipped',
          reason: plan.autoYesUnsafeReason || 'Refusing unattended hm-shadowed removal',
        })
      );
      return;
    }
  } else if (isJson || !isInteractive) {
    if (kindFilter === 'hm-shadowed') {
      throw new CliError(
        `${noInputFlag ? 'Interactive input disabled (`--no-input`).' : 'Non-interactive/CI terminal detected.'} Confirmation required to remove shadowed hm installations.`,
        {
          exitCode: 2,
          code: 'CONFIRMATION_REQUIRED',
          hint: 'Re-run interactively to choose which hm install to keep, pass --yes (-y) to apply the recommended choice, or pass --dry-run (-n) to preview.',
          details: {
            kept: plan.kept ?? null,
            removed: [],
            skipped: Array.isArray(plan.skipped) ? plan.skipped : [],
            dryRun: false,
            configPreserved: true,
          },
        }
      );
    }
    skipped.push(
      projectNonExecutedPlanRecord(plan, dryRun, {
        status: 'skipped',
        reason: 'Confirmation required for Tier 2 fix (re-run interactively or pass --yes)',
      })
    );
    return;
  } else {
    effectivePlan = await chooseHmShadowedPlanInteractively(plan, state);
    if (!effectivePlan) return;
  }

  const t0 = Date.now();
  const res = await applyDoctorFix(effectivePlan, {
    cwd: targetCwd,
    signal,
    onLine,
    isTrustedStaleLockPath,
    deferPostVerify: true,
    source: 'cli',
    ...(typeof runCommand === 'function' ? { runCommand } : {}),
    ...(typeof unlinkFile === 'function' ? { unlinkFile } : {}),
    ...(typeof removeDir === 'function' ? { removeDir } : {}),
  });
  record(res, effectivePlan, t0);
}

async function confirmTier2Plan(plan, state) {
  const { assumeYes, isJson, isInteractive, dryRun, signal, askConfirm, skipped } = state;
  if (assumeYes) return true;
  if (!isJson && isInteractive) {
    printCliTier2PlanPreview(plan, {
      includeHeader: true,
      maxDiffLines: 30,
      maxPreviewLines: 12,
      formatText: (text) => planTextVerbatim(text, plan),
      formatWarning: (text) => cleanSingleLine(redactDoctorText(text)),
    });
    const confirmed = await askConfirm(`Apply Tier 2 fix (${plan.kind})? [y/N] `);
    throwIfAborted(signal);
    if (!confirmed) {
      skipped.push({ ...projectPlanRecord(plan, dryRun), status: 'skipped', reason: 'Cancelled by user' });
      return false;
    }
    return true;
  }
  skipped.push({
    ...projectPlanRecord(plan, dryRun),
    status: 'skipped',
    reason: 'Confirmation required for Tier 2 fix (re-run interactively or pass --yes)',
  });
  return false;
}

async function executeDoctorFixPlans(planBundle, tier2Plans, state) {
  const {
    ctx,
    harnesses,
    targetCwd,
    kindFilter,
    assumeYes,
    isJson,
    isInteractive,
    dryRun,
    signal,
    askLine,
    onLine,
    isTrustedStaleLockPath,
    batches,
    beforeErrorKeys,
    appliedPairs,
    skipped,
    record,
  } = state;

  try {
    // 1. Apply Tier 1 (safe-auto) fixes cleanly without interactive prompts
    for (const plan of planBundle.tier1) {
      if (state.cancelled) break;
      throwIfAborted(signal);
      const t0 = Date.now();
      record(
        await applyDoctorFix(plan, {
          cwd: targetCwd,
          signal,
          onLine,
          isTrustedStaleLockPath,
          force: Boolean(ctx?.flags?.has?.('--force') || ctx?.flags?.has?.('-f')),
          batches,
          beforeErrorKeys,
          source: 'cli',
          deferPostVerify: true,
        }),
        plan,
        t0
      );
    }

    // 2. Apply Tier 2 (confirm-with-diff) fixes with preview + explicit Cancel-default confirmation
    for (let plan of tier2Plans) {
      if (state.cancelled) break;
      throwIfAborted(signal);

      // Global + project duplicates: the global copy is kept unless the user picks otherwise (#459, #736)
      if (plan.kind === 'instruction-hygiene' && plan.stripChoice && !assumeYes && !isJson && isInteractive) {
        const choice = await askLine(
          'Duplicated in global and project instructions. Strip which copy? [P]roject (default) / [g]lobal: '
        );
        throwIfAborted(signal);
        if (/^g/i.test(String(choice || '').trim())) {
          const replanned = await planDoctorFix(plan.item, { cwd: targetCwd, dupItems: plan.items, dupStrip: 'global' });
          if (replanned.status !== 'planned') {
            skipped.push(projectPlanRecord(replanned, dryRun));
            continue;
          }
          plan = replanned;
        }
      }

      // Special interactive chooser + strict safety gate for `hm-shadowed` (#362)
      if (plan.kind === 'hm-shadowed') {
        await handleHmShadowedPlan(plan, state);
        continue;
      }

      // Security: NEVER auto-approve npm-allow-scripts under blanket unscoped `hm doctor --fix --yes`
      if (plan.kind === 'npm-allow-scripts' && assumeYes && kindFilter !== 'npm-allow-scripts') {
        skipped.push(
          projectNonExecutedPlanRecord(plan, dryRun, {
            status: 'skipped',
            reason:
              'Skipped in blanket --yes fix: npm-allow-scripts requires reviewing scripts interactively or scoping explicitly via `hm doctor --fix npm-allow-scripts`.',
          })
        );
        continue;
      }

      if (!(await confirmTier2Plan(plan, state))) continue;
      const t0 = Date.now();
      record(
        await applyDoctorFix(plan, {
          cwd: targetCwd,
          signal,
          onLine,
          isTrustedStaleLockPath,
          batches,
          beforeErrorKeys,
          source: 'cli',
          deferPostVerify: true,
        }),
        plan,
        t0
      );
    }
  } catch (err) {
    // Ctrl+C between fixes: report the fixes that already ran instead of dropping them.
    // Any other error stays an error, even after Ctrl+C — flush completed audit entries first.
    if (!isAbortError(err)) {
      if (appliedPairs.length > 0) {
        try {
          await finalizeDoctorFixBatch(appliedPairs, {
            harnesses,
            cwd: targetCwd,
            beforeErrorKeys,
            source: 'cli',
            offline: true,
            skipPostVerify: true,
            appVersion: ctx?.appVersion,
            ...ctx?.verifyOpts,
          });
        } catch {
          // Best-effort audit flush; never mask the original error.
        }
      }
      throw err;
    }
    state.cancelled = true;
  }
}

function buildDryRunFixPayload(planBundle, { kindFilter, safeOnly, dryRun }) {
  const projectedPlanned = planBundle.planned.map((p) => projectPlanRecord(p, dryRun));
  const projectedSkipped = planBundle.skipped.map((p) => projectPlanRecord(p, dryRun));
  const projectedFailed = planBundle.failed.map((p) => projectPlanRecord(p, dryRun));
  const hmTopFields = buildHmShadowedTopLevelFields(kindFilter, [
    ...projectedPlanned,
    ...projectedSkipped,
    ...projectedFailed,
  ]);
  return {
    schemaVersion: JSON_SCHEMA_VERSION,
    ok: planBundle.failed.length === 0,
    dryRun: true,
    safeOnly: Boolean(safeOnly),
    kindFilter: kindFilter || null,
    ...hmTopFields,
    summary: {
      planned: planBundle.planned.length,
      tier1: planBundle.tier1.length,
      tier2: planBundle.tier2.length,
      skipped: planBundle.skipped.length,
      failed: planBundle.failed.length,
      estimatedReclaimBytes: planBundle.planned.reduce((sum, p) => sum + Number(p.estimatedBytes || 0), 0),
    },
    planned: projectedPlanned,
    applied: [],
    skipped: projectedSkipped,
    failed: projectedFailed,
  };
}

function partitionInteractiveHmSkipped(skippedPlans, { safeOnly, assumeYes, isJson, isInteractive }) {
  // In interactive TTY mode, offer the hm-shadowed keep chooser even when the default-recommended
  // keep plan was skipped (e.g. default kept npm while shadowed copy was git — user may choose to keep git & remove npm).
  const canOffer = (p) =>
    Boolean(
      !safeOnly &&
        !assumeYes &&
        !isJson &&
        isInteractive &&
        p &&
        p.kind === 'hm-shadowed' &&
        p.item &&
        Array.isArray(p.installs) &&
        p.installs.length >= 2 &&
        p.installs.some((inst) => inst && inst.removable === true)
    );
  const interactiveHmFromSkipped = [];
  const remainingSkippedPlans = [];
  for (const sp of skippedPlans) {
    if (canOffer(sp)) interactiveHmFromSkipped.push(sp);
    else remainingSkippedPlans.push(sp);
  }
  return { interactiveHmFromSkipped, remainingSkippedPlans };
}

async function finalizeDoctorFixRun(ctx, run) {
  const {
    planBundle,
    state,
    applied,
    skipped,
    failed,
    failedRawPairs,
    appliedPairs,
    beforeErrorKeys,
    backupIds,
    totalFreedBytes,
    diagnostics,
    harnesses,
    ecosystem,
    offline,
    configOffline,
    runPostDiagnostics,
    targetCwd,
    kindFilter,
    safeOnly,
    isJson,
    quiet,
    isInteractive,
    assumeYes,
    noInputFlag,
    askLine,
    askConfirm,
    restoreBackupSnapshot,
    signal,
    formatBytes,
  } = run;

  let verificationBatch = null;
  if (appliedPairs.length > 0) {
    const finalized = await finalizeDoctorFixBatch(appliedPairs, {
      harnesses,
      cwd: targetCwd,
      beforeErrorKeys,
      source: 'cli',
      ...(typeof runPostDiagnostics === 'function' ? { runPostDiagnostics } : {}),
      ...(offline === true || ctx?.flags?.has?.('--offline') ? { offline: true } : {}),
      ...(typeof configOffline === 'boolean' ? { configOffline } : {}),
      signal,
      appVersion: ctx?.appVersion,
      ...ctx?.verifyOpts,
    });
    if (signal?.aborted) state.cancelled = true;
    verificationBatch = finalized.batch;
    for (const r of finalized.results) applied.push(projectOutcomeRecord(r));
  }

  const verificationFailed = verificationBatch?.summary?.verificationFailed || 0;
  const hasBatchVerifyErr = verificationBatch?.ok === false;
  const ok = failed.length === 0 && !state.cancelled && verificationFailed === 0 && !hasBatchVerifyErr;
  const hmTopFields = buildHmShadowedTopLevelFields(kindFilter, [...applied, ...skipped, ...failed]);
  const payload = {
    schemaVersion: JSON_SCHEMA_VERSION,
    ok,
    dryRun: false,
    safeOnly: Boolean(safeOnly),
    kindFilter: kindFilter || null,
    ...hmTopFields,
    ...(state.cancelled ? { cancelled: true } : {}),
    summary: {
      planned: planBundle.planned.length,
      applied: applied.length,
      skipped: skipped.length,
      failed: failed.length,
      freedBytes: totalFreedBytes,
      backupIds,
      ...(verificationBatch?.summary
        ? {
            verifiedLive: verificationBatch.summary.verifiedLive,
            verifiedStatic: verificationBatch.summary.verifiedStatic,
            verificationFailed,
          }
        : {}),
    },
    ...(verificationBatch?.summary ? { verificationSummary: verificationBatch.summary } : {}),
    applied,
    skipped,
    failed,
  };
  const exitCode = state.cancelled ? 130 : ok ? 0 : 1;
  if (backupIds.length > 0) ctx.activity?.set?.({ backupId: backupIds[backupIds.length - 1] });
  if (state.cancelled) ctx.activity?.set({ outcome: 'cancelled' });
  else if (verificationFailed > 0 || hasBatchVerifyErr) ctx.activity?.set({ outcome: 'warn' });

  await finalizeCliDoctorFixOutput(ctx, {
    payload,
    exitCode,
    isJson,
    quiet,
    isInteractive,
    assumeYes,
    noInputFlag,
    askLine,
    askConfirm,
    restoreBackupSnapshot,
    signal,
    applied,
    failed,
    failedRawPairs,
    verificationBatch,
    diagnostics,
    harnesses,
    ecosystem,
    targetCwd,
    offline,
    configOffline,
    summaryCols: resolveCliColumns(),
    recordTextVerbatim,
    printCliAppliedFixOutcome,
    printCliBatchVerificationBanner,
    maybePromptCliBatchRollback,
    FIX_TIERS,
    formatBytes,
    totalFreedBytes,
    backupIds,
    skipped,
    cancelled: state.cancelled,
    errGlyph: getIconMode() === 'ascii' ? 'x' : '✗',
  });
}

/**
 * Run `hm doctor --fix`: plan, confirm, apply, and report the selected fixes.
 *
 * @param {any} ctx
 * @param {{ diagnostics: any, harnesses?: any[], ecosystem?: any, offline?: boolean, configOffline?: boolean,
 *   runPostDiagnostics?: () => any, effectiveFormat: string, targetCwd: string, kindFilter?: string | null,
 *   safeOnly?: boolean, dryRun?: boolean, assumeYes?: boolean, signal?: AbortSignal | null,
 *   isTrustedStaleLockPath?: (p: string) => boolean, formatBytes?: (n: number) => string,
 *   runCommand?: Function, unlinkFile?: Function, removeDir?: Function, restoreBackupSnapshot?: any }} opts
 */
export async function runDoctorFixCli(
  ctx,
  {
    diagnostics,
    harnesses,
    ecosystem,
    offline,
    configOffline,
    runPostDiagnostics,
    effectiveFormat,
    targetCwd,
    kindFilter,
    safeOnly,
    dryRun,
    assumeYes,
    signal,
    isTrustedStaleLockPath,
    formatBytes,
    runCommand,
    unlinkFile,
    removeDir,
    restoreBackupSnapshot,
  }
) {
  const isJson = effectiveFormat === 'json';
  const quiet = isQuietMode(ctx);
  const noInputFlag = Boolean(ctx?.noInput || ctx?.flags?.has?.('--no-input'));
  const isInteractive =
    typeof ctx?.isInteractive === 'function' ? Boolean(ctx.isInteractive(ctx)) : canPromptInteractively(ctx);
  validateDoctorFixReportFlags(ctx, {
    offline,
    configOffline,
    isInteractive,
    assumeYes,
    noInput: noInputFlag,
    checkInteractiveGh: true,
  });
  const promptStreams = {
    input: ctx?.input || ctx?.stdin || process.stdin,
    output: ctx?.output || ctx?.stderr || process.stderr,
    signal,
  };
  const askLine = typeof ctx?.promptLine === 'function' ? ctx.promptLine : (q) => promptLine(q, promptStreams);
  const askConfirm =
    typeof ctx?.promptConfirm === 'function' ? ctx.promptConfirm : (q) => promptConfirm(q, promptStreams);

  const planBundle = await planDoctorFixes(diagnostics, {
    kindFilter,
    safeOnly,
    cwd: targetCwd,
    dryRun: Boolean(dryRun),
    isTrustedStaleLockPath,
    ...(ctx?.cliGlobs ? { globs: ctx.cliGlobs } : {}),
    ...(ctx?.cliPaths ? { paths: ctx.cliPaths } : {}),
    ...(ctx?.flags?.has?.('--disable-model-invocation') ? { disableModelInvocation: true } : {}),
    ...(diagnostics?._dryRunRegistry ? { registry: diagnostics._dryRunRegistry } : {}),
  });

  if (dryRun) {
    assertSafeHmShadowedDryRun(planBundle, { kindFilter, assumeYes, safeOnly });
    const payload = buildDryRunFixPayload(planBundle, { kindFilter, safeOnly, dryRun });
    renderFixDryRunOutput({ planBundle, payload, isJson, quiet, safeOnly });
    return;
  }

  assertSafeHmShadowedUnattended(planBundle, { kindFilter, assumeYes, safeOnly });

  const { interactiveHmFromSkipped, remainingSkippedPlans } = partitionInteractiveHmSkipped(planBundle.skipped, {
    safeOnly,
    assumeYes,
    isJson,
    isInteractive,
  });
  const tier2Plans = [...planBundle.tier2, ...interactiveHmFromSkipped];

  const applied = [];
  /** @type {Record<string, any>[]} */
  const skipped = remainingSkippedPlans.map((p) => projectNonExecutedPlanRecord(p, dryRun));
  /** @type {Record<string, any>[]} */
  const failed = planBundle.failed.map((p) => projectNonExecutedPlanRecord(p, dryRun));
  /** @type {Array<{ plan: any, result: any }>} */
  const failedRawPairs = planBundle.failed.map((p) => ({ plan: p, result: p }));
  const backupIds = [];
  let totalFreedBytes = 0;

  const onLine = (line, isErr) => {
    if (isJson) return;
    if (isErr) console.error(cErr.red(line));
    else if (!quiet) console.log(line);
  };

  const batches = createDoctorFixBatches([...planBundle.tier1, ...tier2Plans]);
  const beforeErrorKeys = new Set(
    (diagnostics?.items || []).filter((it) => it?.severity === 'error' && it.key).map((it) => it.key)
  );
  const appliedPairs = [];
  const state = {
    ctx,
    harnesses,
    targetCwd,
    kindFilter,
    assumeYes,
    isJson,
    isInteractive,
    noInputFlag,
    dryRun,
    signal,
    askLine,
    askConfirm,
    onLine,
    isTrustedStaleLockPath,
    runCommand,
    unlinkFile,
    removeDir,
    batches,
    beforeErrorKeys,
    appliedPairs,
    skipped,
    failed,
    failedRawPairs,
    cancelled: false,
    record: (res, plan = null, startedAt = Date.now()) => {
      const durationMs = Math.max(0, Date.now() - startedAt);
      if (res.backupId) {
        backupIds.push(res.backupId);
        batches.keepSnapshotIds?.add(res.backupId);
      }
      if (Number.isFinite(res.freedBytes) && res.freedBytes > 0) totalFreedBytes += res.freedBytes;
      if (res.status === 'applied') appliedPairs.push({ plan: plan || res, result: res, startedAt, durationMs });
      else if (res.status === 'skipped' || res.status === 'noop') skipped.push(projectOutcomeRecord(res));
      else {
        failed.push(projectOutcomeRecord(res));
        if (res.status !== 'cancelled') failedRawPairs.push({ plan: plan || res, result: res });
      }
      if (res.status === 'cancelled' || signal?.aborted) state.cancelled = true;
    },
  };

  await executeDoctorFixPlans(planBundle, tier2Plans, state);

  await finalizeDoctorFixRun(ctx, {
    planBundle,
    state,
    applied,
    skipped,
    failed,
    failedRawPairs,
    appliedPairs,
    beforeErrorKeys,
    backupIds,
    totalFreedBytes,
    diagnostics,
    harnesses,
    ecosystem,
    offline,
    configOffline,
    runPostDiagnostics,
    targetCwd,
    kindFilter,
    safeOnly,
    isJson,
    quiet,
    isInteractive,
    assumeYes,
    noInputFlag,
    askLine,
    askConfirm,
    restoreBackupSnapshot,
    signal,
    formatBytes,
  });
}

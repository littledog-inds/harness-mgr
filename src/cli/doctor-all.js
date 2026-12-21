// CLI handlers for `hm doctor --all` (unified batch sweep) and `hm doctor --fix --batch --group <...>` (#687).
// Zero runtime dependencies; shell: false everywhere.

import { asciiVerbatim, c, cErr, getIconMode } from '../ansi.js';
import {
  DOCTOR_FIX_GROUPS,
  DOCTOR_GROUP_IDS,
  createSingleBackupDoctorBatch,
  filterDoctorItemsByGroup,
  normalizeDoctorGroup,
  runDoctorAllSweep,
} from '../doctor-batch.js';
import {
  FIX_TIERS,
  applyDoctorFix,
  buildTier3RemediationSteps,
  finalizeDoctorFixBatch,
  getFixTierBadge,
  getItemFixTier,
  planDoctorFixes,
  redactDoctorText,
} from '../doctor-fixers.js';
import { finalizeCliDoctorFixOutput, validateDoctorFixReportFlags } from '../doctor/cli-fix-report.js';
import { printPostApplySkippedFindings } from '../doctor/cli-fix-skipped.js';
import {
  maybePromptCliBatchRollback,
  printCliAppliedFixOutcome,
  printCliBatchVerificationBanner,
  printCliTier2PlanPreview,
} from '../doctor/cli-fix-verify.js';
import { projectDoctorFixOutcomeRecord } from '../doctor/fix-ledger.js';
import { buildDoctorReport } from '../doctor/report.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { formatBytes as defaultFormatBytes } from '../updater.js';
import { buildDoctorJsonPayload } from './doctor-json.js';
import { dividerLine, resolveCliColumns, wrapIndentedText } from './layout.js';
import { isQuietMode } from './plain.js';
import {
  CliError,
  canPromptInteractively,
  cleanSingleLine,
  getAppVersion,
  isAbortError,
  promptConfirm,
  promptLine,
  throwIfAborted,
  writePagedOutput,
} from './shared.js';

/**
 * Validate and normalize `--group` for `hm doctor --fix --batch --group <...>`.
 *
 * @param {any} ctx
 * @returns {'tier1' | 'mcp' | 'skills' | 'path' | 'hooks' | 'lsp' | 'all'}
 */
export function resolveDoctorBatchGroup(ctx) {
  const rawGroup = ctx?.cliGroup;
  if (!ctx?.flags?.has?.('--group')) {
    return ctx?.flags?.has?.('--safe-only') ? 'tier1' : 'all';
  }
  const normalized = normalizeDoctorGroup(rawGroup);
  if (!normalized) {
    throw new CliError(`Invalid \`--group\` value "${cleanSingleLine(rawGroup || '')}".`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: `Valid groups: ${DOCTOR_GROUP_IDS.join(', ')}. Example: hm doctor --fix --batch --group tier1 --dry-run`,
    });
  }
  return normalized;
}

/**
 * Run `hm doctor --all`: standard diagnostics + `--live` probes + detected native harness doctors + project audit.
 *
 * @param {any} ctx
 * @param {Record<string, any>} deps
 */
export async function runDoctorAllCli(ctx, deps) {
  const { flags, signal } = ctx;
  const effectiveFormat = deps.effectiveFormat || (flags.has('--json') ? 'json' : 'text');
  const isCiMode = flags.has('--ci');
  const isStrictMode = flags.has('--strict');
  const quiet = isQuietMode(ctx);
  const targetCwd = deps.targetCwd || process.cwd();

  const hostDiscoveryOff = /^(?:1|true|yes)$/i.test(String(process.env.HM_DISABLE_HOST_DISCOVERY || '').trim());
  const sweep = await runDoctorAllSweep({
    harnesses: deps.harnesses || [],
    artifacts: deps.artifacts || [],
    ecosystem: deps.ecosystem || null,
    desktopInfo: deps.desktopInfo || null,
    detectDesktopApps: Boolean(deps.detectDesktopApps),
    utilities: deps.utilities || [],
    nodeRuntime: deps.nodeRuntime || null,
    keepLatestOldBackup: deps.keepLatestOldBackup !== false,
    cwd: targetCwd,
    allowWorkspaceMcp: flags.has('--allow-workspace-mcp'),
    skipLiveProbes: hostDiscoveryOff && typeof deps.runDoctorLiveProbes !== 'function',
    skipNativeDoctors: hostDiscoveryOff && typeof deps.runNativeDoctor !== 'function',
    signal,
    appVersion: ctx.appVersion || getAppVersion(),
    debugLog: ctx.debugLog,
    diagnostics: deps.diagnostics || null,
    strict: isStrictMode,
    runNativeDoctor: deps.runNativeDoctor,
    runDoctorLiveProbes: deps.runDoctorLiveProbes,
    runProjectDoctorAudit: deps.runProjectDoctorAudit,
    onProgress: deps.onProgress,
  });

  const setExitCode = () => {
    if (!isCiMode && !isStrictMode) return;
    const s = sweep.summary;
    const hasNativeFail = s.nativeDoctorsFailed > 0;
    const failed = isStrictMode ? s.errors > 0 || s.warnings > 0 || hasNativeFail : s.errors > 0 || hasNativeFail;
    process.exitCode = failed ? 1 : 0;
  };

  if (flags.has('--report')) {
    const report = buildDoctorReport({
      appVersion: ctx.appVersion || getAppVersion(),
      platform: process.platform,
      arch: deps.arch || process.arch,
      nodeVersion: process.version,
      harnesses: deps.harnesses || [],
      diagnostics: sweep.diagnostics,
    });
    await writePagedOutput(report, ctx);
    setExitCode();
    return;
  }

  if (effectiveFormat === 'json') {
    const base = buildDoctorJsonPayload(sweep.diagnostics);
    const payload = {
      ...base,
      mode: 'all',
      summary: sweep.summary,
      grouped: sweep.grouped,
      nativeDoctors: sweep.nativeDoctors,
      projectAudit: sweep.projectAudit
        ? {
            summary: sweep.projectAudit.summary || { total: 0, errors: 0, warnings: 0, info: 0 },
            items: (sweep.projectAudit.items || []).map((it) => ({
              key: it.key ?? null,
              kind: it.kind ?? null,
              severity: it.severity ?? null,
              title: it.title ?? null,
              detail: it.detail ?? null,
              path: it.path ?? null,
            })),
          }
        : null,
    };
    console.log(JSON.stringify(payload, null, 2));
    setExitCode();
    return;
  }

  if (quiet) {
    const severe = (sweep.diagnostics.items || []).filter((it) =>
      isStrictMode ? it.severity === 'error' || it.severity === 'warn' : it.severity === 'error'
    );
    for (const it of severe) {
      console.error(cErr.red(`[${cleanSingleLine(it.kind || 'doctor')}] ${cleanSingleLine(it.title || it.detail || 'Issue detected')}`));
    }
    for (const nd of sweep.nativeDoctors.filter((n) => !n.ok && !n.skipped)) {
      console.error(cErr.red(`[native-doctor] ${cleanSingleLine(nd.name)} (${cleanSingleLine(nd.command)}) failed (exit ${nd.exitCode ?? 1})`));
    }
    setExitCode();
    return;
  }

  const cols = resolveCliColumns();
  const s = sweep.summary;
  const lines = [
    '',
    c.bold(c.cyan('Harness Doctor — Full Grouped Sweep (--all)')),
    c.gray(dividerLine(cols)),
    '',
    `  ${c.bold('Consolidated Summary:')}`,
    `    Findings:       ${s.total} total (${c.red(`${s.errors} error(s)`)}, ${c.yellow(`${s.warnings} warning(s)`)}, ${c.gray(`${s.info} info`)})`,
    `    By Tier:        Tier 1 Safe=${s.byTier['safe-auto'] || 0}, Tier 2 Confirm=${s.byTier['confirm-with-diff'] || 0}, Tier 3 Manual=${s.byTier['manual-guided'] || 0}`,
    `    By Group:       MCP=${s.byGroup.mcp || 0}, Skills=${s.byGroup.skills || 0}, PATH=${s.byGroup.path || 0}, Hooks=${s.byGroup.hooks || 0}, LSP=${s.byGroup.lsp || 0}, Other=${s.byGroup.other || 0}`,
    `    Live Probes:    ${s.liveProbesEnabled ? `${s.liveMcpProbed || 0} MCP probed (${s.liveMcpFailed || 0} failed)` : 'skipped'}`,
    `    Native Doctors: ${s.nativeDoctorsRun} run (${s.nativeDoctorsPassed} passed, ${s.nativeDoctorsFailed} failed)`,
    `    Project Audit:  ${s.projectAuditFindings} finding(s) (${s.projectAuditErrors} error(s), ${s.projectAuditWarnings} warning(s))`,
    '',
  ];

  const items = sweep.diagnostics.items || [];
  if (items.length === 0) {
    lines.push(`  ${c.green('All diagnostic checks passed cleanly.')}`, '');
  } else {
    lines.push(`  ${c.bold('Grouped Findings:')}`);
    const displayedItems = new Set();
    const displayGroups = ['mcp', 'skills', 'hooks', 'lsp', 'path']
      .map((id) => DOCTOR_FIX_GROUPS.find((g) => g.id === id))
      .filter(Boolean);
    for (const grp of displayGroups) {
      const grpItems = filterDoctorItemsByGroup(items, grp.id).filter((it) => !displayedItems.has(it));
      if (grpItems.length === 0) continue;
      for (const it of grpItems) displayedItems.add(it);
      lines.push(`    ${c.bold(c.cyan(grp.label))} (${grpItems.length}):`);
      for (const it of grpItems) {
        const sevColor = it.severity === 'error' ? c.red : it.severity === 'warn' ? c.yellow : c.gray;
        const badge = getFixTierBadge(it.fixTier || getItemFixTier(it));
        lines.push(`      ${sevColor(`[${String(it.severity || 'info').toUpperCase()}]`)} ${c.gray(badge)} ${cleanSingleLine(it.kind)}: ${cleanSingleLine(it.title || it.detail || '')}`);
      }
    }
    const otherItems = items.filter((it) => !displayedItems.has(it));
    if (otherItems.length > 0) {
      lines.push(`    ${c.bold(c.cyan('Other / Config / Installs'))} (${otherItems.length}):`);
      for (const it of otherItems) {
        const sevColor = it.severity === 'error' ? c.red : it.severity === 'warn' ? c.yellow : c.gray;
        const badge = getFixTierBadge(it.fixTier || getItemFixTier(it));
        lines.push(`      ${sevColor(`[${String(it.severity || 'info').toUpperCase()}]`)} ${c.gray(badge)} ${cleanSingleLine(it.kind)}: ${cleanSingleLine(it.title || it.detail || '')}`);
      }
    }
    lines.push('');
  }

  if (sweep.nativeDoctors.length > 0) {
    lines.push(`  ${c.bold('Native Harness Doctors:')}`);
    for (const nd of sweep.nativeDoctors) {
      const status = nd.ok ? c.green('PASS') : nd.skipped ? c.gray('SKIP') : c.red(`FAIL (exit ${nd.exitCode ?? 1})`);
      lines.push(`    ${c.bold(cleanSingleLine(nd.name))} (${cleanSingleLine(nd.command)}): ${status}`);
    }
    lines.push('');
  }

  lines.push(
    c.gray('  Tip: Run `hm doctor --fix --batch --group tier1 --dry-run` to preview grouped fixes, or `hm doctor export -o ./bundle.json` for a work-safe offline bundle.'),
    ''
  );
  await writePagedOutput(`${lines.join('\n')}\n`, ctx);
  setExitCode();
}

function projectBatchPlan(p) {
  return {
    key: p.key ?? null,
    kind: p.kind ?? null,
    fixTier: p.fixTier ?? getItemFixTier(p),
    fixTierBadge: getFixTierBadge(p.fixTier ?? getItemFixTier(p)),
    title: p.title ?? null,
    status: p.status ?? null,
    targetPath: p.targetPath ?? null,
    summary: p.summary ?? null,
    ...(p.diffText ? { diff: p.diffText } : {}),
    ...(p.reason ? { reason: p.reason } : {}),
    ...(p.error ? { error: p.error } : {}),
  };
}

function emitBatchDryRun({ group, groupMeta, matchedItems, planned, skipped, failed, isJson, quiet }) {
  const payload = {
    schemaVersion: JSON_SCHEMA_VERSION,
    ok: failed.length === 0,
    batch: true,
    group,
    groupLabel: groupMeta.label,
    dryRun: true,
    summary: {
      matched: matchedItems.length,
      planned: planned.length,
      tier1: planned.filter((p) => p.fixTier === FIX_TIERS.SAFE_AUTO).length,
      tier2: planned.filter((p) => p.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF).length,
      skipped: skipped.length,
      failed: failed.length,
    },
    planned: planned.map(projectBatchPlan),
    applied: [],
    skipped: skipped.map(projectBatchPlan),
    failed: failed.map(projectBatchPlan),
  };
  if (isJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else if (!quiet) {
    console.log(`\n${c.bold(c.cyan(`Harness Doctor — Batch Fix Plan (${groupMeta.label}, Dry Run)`))}`);
    console.log(c.gray(dividerLine(resolveCliColumns())));
    if (planned.length === 0) {
      console.log(`\n  ${c.green(`No fixable issues matched group "${group}".`)}\n`);
    } else {
      console.log('');
      for (const p of planned) {
        console.log(`  ${c.cyan(getFixTierBadge(p.fixTier))} ${cleanSingleLine(p.kind)} — ${cleanSingleLine(redactDoctorText(p.summary || p.title || ''))}`);
      }
      console.log(`\n  ${c.gray(`Dry run: ${planned.length} fix(es) would run under 1 confirmation and 1 pre-mutation backup.`)}\n`);
    }
    if (skipped.length > 0) {
      const cols = resolveCliColumns();
      const dash = getIconMode() === 'ascii' ? '--' : '—';
      printPostApplySkippedFindings(skipped, {
        dash,
        printWrapped: (text, opts = {}) => {
          for (const line of wrapIndentedText(text, cols, opts)) console.log(line);
        },
        cleanRedacted: (v) => cleanSingleLine(redactDoctorText(v)),
        c,
        getFixTierBadge,
        buildTier3RemediationSteps,
      });
      console.log('');
    }
  }
  process.exitCode = payload.ok ? 0 : 1;
}

async function confirmBatchFixExecution(ctx, { group, groupMeta, planned, assumeYes, isJson, quiet, noInput, isInteractive, signal }) {
  if (assumeYes) return true;
  if (isJson || noInput || !isInteractive) {
    throw new CliError(`Refusing to apply ${planned.length} grouped Doctor fix(es) in "${group}" non-interactively without confirmation.`, {
      exitCode: 2,
      code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
      hint: `Pass --yes (-y) to confirm non-interactively (e.g. 'hm doctor --fix --batch --group ${group} --yes'), or --dry-run to preview.`,
    });
  }
  console.log(`\n${c.bold(c.cyan(`Harness Doctor — Batch Fix (${groupMeta.label}, ${planned.length} fix(es))`))}`);
  console.log(c.gray(dividerLine(resolveCliColumns())));
  console.log('');
  for (const p of planned) {
    console.log(`  ${c.cyan(getFixTierBadge(p.fixTier))} ${cleanSingleLine(p.kind)} — ${cleanSingleLine(redactDoctorText(p.summary || p.title || ''))}`);
    if (p.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF) {
      const formatBatchText = (text) => cleanSingleLine(redactDoctorText(text));
      printCliTier2PlanPreview(p, { formatText: formatBatchText, formatWarning: formatBatchText });
    }
  }
  console.log('');
  const askConfirm =
    typeof ctx?.promptConfirm === 'function'
      ? ctx.promptConfirm
      : (q) => promptConfirm(q, { input: ctx?.stdin || process.stdin, output: ctx?.stderr || process.stderr, signal });
  const ok = await askConfirm(`Apply ${planned.length} grouped fix(es) in "${groupMeta.label}" under 1 pre-mutation backup? [y/N] `);
  throwIfAborted(signal);
  if (!ok && !quiet) console.log(c.gray('Cancelled.'));
  return Boolean(ok);
}

async function executeBatchFixPlans(ctx, deps, { group, groupMeta, allItems, matchedItems, planned, skipped, failed, assumeYes, noInput, isInteractive, isJson, quiet, signal }) {
  const { flags } = ctx;
  const batchBackup = await createSingleBackupDoctorBatch(planned, {
    group,
    cwd: deps.targetCwd || process.cwd(),
    signal,
    ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
    ...(deps.configDir ? { configDir: deps.configDir } : {}),
    ...(deps.backupDir ? { backupDir: deps.backupDir } : {}),
    ...(typeof deps.createBackup === 'function' ? { createBackup: deps.createBackup } : {}),
  });
  if (!batchBackup.ok) {
    throw new CliError(`Aborting Doctor batch fix (${group}): pre-mutation backup failed (${cleanSingleLine(batchBackup.error || 'unknown error')}).`, {
      exitCode: 1,
      code: 'PRE_BACKUP_FAILED',
      hint: 'Fix the backup store and retry.',
    });
  }

  const beforeErrorKeys = new Set(allItems.filter((it) => it?.severity === 'error' && it.key).map((it) => it.key));
  const appliedPairs = [];
  const applied = [];
  const skippedOut = skipped.map(projectBatchPlan);
  const failedOut = failed.map(projectBatchPlan);
  const failedRawPairs = failed.map((p) => ({ plan: p, result: p }));
  const backupIds = batchBackup.backupId ? [batchBackup.backupId] : [];
  let totalFreedBytes = 0;
  let cancelled = false;
  const onLine = (line, isErr) => {
    if (isJson) return;
    if (isErr) console.error(cErr.red(line));
    else if (!quiet) console.log(line);
  };

  try {
    for (const plan of planned) {
      if (cancelled) break;
      throwIfAborted(signal);
      const t0 = Date.now();
      const res = await applyDoctorFix(plan, {
        cwd: deps.targetCwd || process.cwd(),
        signal,
        onLine,
        isTrustedStaleLockPath: deps.isTrustedStaleLockPath,
        force: Boolean(flags.has('--force') || flags.has('-f')),
        batches: batchBackup.batches,
        beforeErrorKeys,
        source: 'cli',
        deferPostVerify: true,
        ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
        ...(deps.configDir ? { configDir: deps.configDir } : {}),
        ...(deps.backupDir ? { backupDir: deps.backupDir } : {}),
      });
      const durationMs = Math.max(0, Date.now() - t0);
      if (res.backupId) {
        if (!backupIds.includes(res.backupId)) backupIds.push(res.backupId);
        batchBackup.batches?.keepSnapshotIds?.add?.(res.backupId);
      }
      if (Number.isFinite(res.freedBytes) && res.freedBytes > 0) totalFreedBytes += res.freedBytes;
      if (res.status === 'applied') appliedPairs.push({ plan, result: res, startedAt: t0, durationMs });
      else if (res.status === 'skipped' || res.status === 'noop') skippedOut.push(projectDoctorFixOutcomeRecord(res, getItemFixTier));
      else {
        failedOut.push(projectDoctorFixOutcomeRecord(res, getItemFixTier));
        if (res.status !== 'cancelled') failedRawPairs.push({ plan, result: res });
        if (res.status === 'cancelled' || signal?.aborted) cancelled = true;
      }
    }
  } catch (err) {
    if (!isAbortError(err)) {
      if (appliedPairs.length > 0) {
        try {
          await finalizeDoctorFixBatch(appliedPairs, {
            harnesses: deps.harnesses || [],
            cwd: deps.targetCwd || process.cwd(),
            beforeErrorKeys,
            source: 'cli',
            offline: true,
            skipPostVerify: true,
            appVersion: ctx?.appVersion,
          });
        } catch {
          // Best-effort ledger flush; never mask the original error.
        }
      }
      throw err;
    }
    cancelled = true;
  }

  let verificationBatch = null;
  if (appliedPairs.length > 0) {
    const finalized = await finalizeDoctorFixBatch(appliedPairs, {
      harnesses: deps.harnesses || [],
      cwd: deps.targetCwd || process.cwd(),
      beforeErrorKeys,
      source: 'cli',
      ...(typeof deps.runPostDiagnostics === 'function' ? { runPostDiagnostics: deps.runPostDiagnostics } : {}),
      ...(deps.offline === true || flags.has('--offline') ? { offline: true } : {}),
      ...(typeof deps.configOffline === 'boolean' ? { configOffline: deps.configOffline } : {}),
      signal,
      appVersion: ctx?.appVersion,
    });
    verificationBatch = finalized.batch;
    for (const r of finalized.results) applied.push(projectDoctorFixOutcomeRecord(r, getItemFixTier));
  }

  if (backupIds.length > 0) ctx.activity?.set?.({ backupId: backupIds[0] });
  const verificationFailed = verificationBatch?.summary?.verificationFailed || 0;
  const ok = failedOut.length === 0 && !cancelled && verificationFailed === 0 && verificationBatch?.ok !== false;
  const exitCode = cancelled ? 130 : ok ? 0 : 1;
  const payload = {
    schemaVersion: JSON_SCHEMA_VERSION,
    ok,
    batch: true,
    group,
    groupLabel: groupMeta.label,
    dryRun: false,
    backupId: batchBackup.backupId || backupIds[0] || null,
    summary: {
      matched: matchedItems.length,
      planned: planned.length,
      applied: applied.length,
      skipped: skippedOut.length,
      failed: failedOut.length,
      backupIds,
      ...(verificationBatch?.summary ? { verificationFailed } : {}),
    },
    applied,
    skipped: skippedOut,
    failed: failedOut,
  };
  const askLine =
    typeof ctx?.promptLine === 'function'
      ? ctx.promptLine
      : (q) => promptLine(q, { input: ctx?.input || ctx?.stdin || process.stdin, output: ctx?.output || ctx?.stderr || process.stderr, signal });
  const askConfirm =
    typeof ctx?.promptConfirm === 'function'
      ? ctx.promptConfirm
      : (q) => promptConfirm(q, { input: ctx?.input || ctx?.stdin || process.stdin, output: ctx?.output || ctx?.stderr || process.stderr, signal });
  if (!isJson && !quiet && payload.backupId) {
    console.log(c.gray(`\n  Batch pre-mutation backup (${groupMeta.label}): ${payload.backupId}`));
  }
  await finalizeCliDoctorFixOutput(ctx, {
    payload,
    exitCode,
    isJson,
    quiet,
    isInteractive,
    assumeYes,
    noInputFlag: noInput,
    askLine,
    askConfirm,
    restoreBackupSnapshot: deps.restoreBackupSnapshot,
    signal,
    applied,
    failed: failedOut,
    failedRawPairs,
    verificationBatch,
    diagnostics: deps.diagnostics,
    harnesses: deps.harnesses || [],
    ecosystem: deps.ecosystem,
    targetCwd: deps.targetCwd || process.cwd(),
    offline: deps.offline === true || flags.has('--offline'),
    configOffline: Boolean(deps.configOffline),
    summaryCols: resolveCliColumns(),
    recordTextVerbatim: (text) => asciiVerbatim(cleanSingleLine(text ?? '')),
    printCliAppliedFixOutcome,
    printCliBatchVerificationBanner,
    maybePromptCliBatchRollback,
    FIX_TIERS,
    formatBytes: typeof deps.formatBytes === 'function' ? deps.formatBytes : defaultFormatBytes,
    totalFreedBytes,
    backupIds,
    skipped: skippedOut,
    cancelled,
    errGlyph: getIconMode() === 'ascii' ? 'x' : '✗',
  });
}

/**
 * Run `hm doctor --fix --batch --group <tier1|mcp|skills|path|hooks|lsp|all> [--dry-run] [--yes]`
 * under ONE confirmation and ONE `#259` pre-mutation backup.
 *
 * @param {any} ctx
 * @param {Record<string, any>} deps
 */
export async function runDoctorBatchFixCli(ctx, deps) {
  const { flags, signal } = ctx;
  const isJson = deps.effectiveFormat === 'json' || flags.has('--json');
  const quiet = isQuietMode(ctx);
  const dryRun = Boolean(deps.dryRun);
  const assumeYes = Boolean(deps.assumeYes);
  const safeOnly = Boolean(deps.safeOnly);
  const noInput = Boolean(ctx?.noInput || flags.has('--no-input'));
  const isInteractive = typeof ctx?.isInteractive === 'function' ? Boolean(ctx.isInteractive(ctx)) : canPromptInteractively(ctx);
  validateDoctorFixReportFlags(ctx, {
    offline: deps.offline,
    configOffline: deps.configOffline,
    isInteractive,
    assumeYes,
    noInput,
    checkInteractiveGh: true,
  });
  const group = resolveDoctorBatchGroup(ctx);
  const groupMeta = DOCTOR_FIX_GROUPS.find((g) => g.id === group) || { id: group, label: group };

  const kindFilter = typeof deps.kindFilter === 'string' && deps.kindFilter.trim() ? deps.kindFilter.trim().toLowerCase() : null;
  const allItems = Array.isArray(deps.diagnostics?.items) ? deps.diagnostics.items : [];
  let matchedItems = filterDoctorItemsByGroup(allItems, group, { fixableOnly: true });
  if (kindFilter) {
    matchedItems = matchedItems.filter(
      (it) =>
        it.kind === kindFilter ||
        (kindFilter === 'path' && ['not-in-path', 'path-not-persisted'].includes(it.kind)) ||
        (['arch', 'arch-mismatch'].includes(kindFilter) && ['arch', 'arch-mismatch'].includes(it.kind))
    );
  }
  const scopedDiag = { ...deps.diagnostics, items: matchedItems };

  const planBundle = await planDoctorFixes(scopedDiag, {
    assumeYes,
    kindFilter,
    safeOnly: safeOnly || group === 'tier1',
    cwd: deps.targetCwd || process.cwd(),
    dryRun,
    isTrustedStaleLockPath: deps.isTrustedStaleLockPath,
    ...(ctx?.cliGlobs ? { globs: ctx.cliGlobs } : {}),
    ...(ctx?.cliPaths ? { paths: ctx.cliPaths } : {}),
    ...(flags.has('--disable-model-invocation') ? { disableModelInvocation: true } : {}),
  });

  if (dryRun && kindFilter === 'hm-shadowed' && assumeYes && !safeOnly) {
    const hmPlan =
      planBundle.planned.find((p) => p.kind === 'hm-shadowed') ||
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

  // Security & safety guards mirroring runDoctorFixCli:
  // 1) Never silently auto-approve npm-allow-scripts unless explicitly scoped via `--fix npm-allow-scripts`.
  // 2) Never remove ambiguous hm-shadowed installs in batch mode (refuse on explicit `--fix hm-shadowed --yes`,
  //    or skip with guidance in blanket batch mode so the dedicated interactive KEEP chooser is used).
  const planned = [];
  const skipped = [...planBundle.skipped];
  for (const p of planBundle.planned) {
    if (p.localNpmRepair && !dryRun) {
      skipped.push({ ...p, status: 'skipped', reason: 'Confirm npm postinstall individually with hm doctor --fix repair.' });
      continue;
    }
    if (p.kind === 'npm-allow-scripts' && assumeYes && kindFilter !== 'npm-allow-scripts') {
      skipped.push({
        ...p,
        status: 'skipped',
        reason: 'Skipped in blanket batch --yes fix: review npm-allow-scripts explicitly via `hm doctor --fix npm-allow-scripts`.',
      });
      continue;
    }
    if (p.kind === 'hm-shadowed' && !p.unambiguousAutoSafe) {
      if (assumeYes && kindFilter === 'hm-shadowed' && !dryRun) {
        throw new CliError(p.autoYesUnsafeReason || 'Refusing unattended hm-shadowed removal.', {
          exitCode: 1,
          code: 'UNSAFE_HM_SHADOWED_FIX',
          hint: p.manualGuidance || 'Re-run `hm doctor --fix hm-shadowed` interactively to choose which install to keep.',
          details: {
            kept: p.kept ?? null,
            removed: [],
            skipped: Array.isArray(p.skipped) ? p.skipped : [],
            dryRun: false,
            configPreserved: true,
            ...(p.manualGuidance ? { manualGuidance: p.manualGuidance } : {}),
          },
        });
      }
      skipped.push({
        ...p,
        status: 'skipped',
        reason:
          p.autoYesUnsafeReason ||
          'Skipped in batch fix: run `hm doctor --fix hm-shadowed` directly to choose which hm install to keep.',
      });
      continue;
    }
    planned.push(p);
  }
  const failed = [...planBundle.failed];

  if (dryRun) {
    emitBatchDryRun({ group, groupMeta, matchedItems, planned, skipped, failed, isJson, quiet });
    return;
  }
  if (planned.length === 0) {
    const payload = {
      schemaVersion: JSON_SCHEMA_VERSION,
      ok: failed.length === 0,
      batch: true,
      group,
      groupLabel: groupMeta.label,
      dryRun: false,
      backupId: null,
      summary: { matched: matchedItems.length, planned: 0, applied: 0, skipped: skipped.length, failed: failed.length, backupIds: [] },
      applied: [],
      skipped: skipped.map(projectBatchPlan),
      failed: failed.map(projectBatchPlan),
    };
    if (isJson) console.log(JSON.stringify(payload, null, 2));
    else if (!quiet) console.log(c.green(`No fixable issues matched group "${group}".`));
    process.exitCode = payload.ok ? 0 : 1;
    return;
  }

  const confirmed = await confirmBatchFixExecution(ctx, { group, groupMeta, planned, assumeYes, isJson, quiet, noInput, isInteractive, signal });
  if (!confirmed) return;

  await executeBatchFixPlans(ctx, deps, {
    group,
    groupMeta,
    allItems,
    matchedItems,
    planned,
    skipped,
    failed,
    assumeYes,
    noInput,
    isInteractive,
    isJson,
    quiet,
    signal,
  });
}

import readline from 'node:readline';
import { isAsciiMode } from '../ansi.js';
import { getAppVersion } from '../app-version.js';
import { loadConfig, loadConfigReadOnly, getConfigPath } from '../config.js';
import { scanHostHarnessesFast } from '../scanner.js';
import {
  applyHarnessRecommendations,
  applyHmRecommendations,
  extractDetectedHarnessIds,
  formatAdvisorValue,
  getAdvisorCatalog,
  getAdvisorHarnessIds,
  getAdvisorStatus,
  getHarnessAdvisorCatalog,
  normalizeAdvisorScope,
  planHmRecommendations,
  resetAdvisorDecisions,
} from '../advisor.js';
import { formatAdvisorGuidanceCliLine, resolveAdvisorGuidance } from '../advisor-guidance.js';
import { cloneGuidance } from '../guidance-schema.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import {
  CliError,
  canPromptInteractively,
  isDryRun,
  cleanSingleLine,
} from './shared.js';

function arrowGlyph() {
  return isAsciiMode() ? '->' : '→';
}

function serializeRecommendation(rec) {
  const guidance = cloneGuidance(resolveAdvisorGuidance(rec));
  if (rec.kind === 'harness') {
    return {
      kind: 'harness',
      id: rec.id,
      harnessId: rec.harnessId,
      harnessName: rec.harnessName,
      introducedIn: rec.introducedIn,
      category: rec.category,
      configKey: rec.configKey,
      settingLabel: rec.settingLabel,
      configPath: rec.configPath,
      displayPath: rec.displayPath,
      configFormat: rec.configFormat,
      applyMode: rec.applyMode,
      declaredApplyMode: rec.declaredApplyMode,
      fallbackReason: rec.fallbackReason || null,
      title: rec.title,
      why: rec.why,
      recommendedValue: rec.recommendedValue,
      currentLabel: rec.currentLabel,
      recommendedLabel: rec.recommendedLabel,
      diffPreview: rec.diffPreview
        ? { identical: rec.diffPreview.identical, stats: rec.diffPreview.stats, lines: rec.diffPreview.lines, truncated: rec.diffPreview.truncated }
        : null,
      adviseInstructions: rec.adviseInstructions,
      newlyDetectedHarness: Boolean(rec.newlyDetectedHarness),
      previousDecision: rec.previousDecision || null,
      ...(guidance ? { guidance } : {}),
    };
  }
  return {
    kind: 'hm',
    id: rec.id,
    introducedIn: rec.introducedIn,
    category: rec.category,
    configKey: rec.configKey,
    title: rec.title,
    why: rec.why,
    currentValue: rec.currentValue,
    recommendedValue: rec.recommendedValue,
    currentLabel: formatAdvisorValue(rec.configKey, rec.currentValue),
    recommendedLabel: formatAdvisorValue(rec.configKey, rec.recommendedValue),
    previousDecision: rec.previousDecision || null,
    ...(guidance ? { guidance } : {}),
  };
}

function serializeChange(ch) {
  return {
    id: ch.id,
    title: ch.title,
    configKey: ch.configKey,
    before: ch.before,
    after: ch.after,
    beforeLabel: formatAdvisorValue(ch.configKey, ch.before),
    afterLabel: formatAdvisorValue(ch.configKey, ch.after),
  };
}

function serializeHarnessChange(ch) {
  return {
    id: ch.id,
    harnessId: ch.harnessId,
    harnessName: ch.harnessName,
    title: ch.title,
    settingLabel: ch.settingLabel,
    configPath: ch.configPath,
    displayPath: ch.displayPath,
    beforeLabel: ch.beforeLabel,
    afterLabel: ch.afterLabel,
    backupId: ch.backupId || null,
    diffPreview: ch.diffPreview
      ? { identical: ch.diffPreview.identical, stats: ch.diffPreview.stats, lines: ch.diffPreview.lines, truncated: ch.diffPreview.truncated }
      : null,
  };
}

function printDiffLines(diffPreview, c, indent = '        ') {
  if (!diffPreview || !Array.isArray(diffPreview.lines) || diffPreview.lines.length === 0) return;
  console.log(`${indent}${c.gray('Diff preview (secret-redacted):')}`);
  for (const line of diffPreview.lines) {
    if (line.startsWith('+') && !line.startsWith('+++')) console.log(`${indent}  ${c.green(line)}`);
    else if (line.startsWith('-') && !line.startsWith('---')) console.log(`${indent}  ${c.red(line)}`);
    else if (line.startsWith('@@')) console.log(`${indent}  ${c.cyan(line)}`);
    else console.log(`${indent}  ${c.gray(line)}`);
  }
}

function printAdviseInstructions(rec, c, indent = '        ') {
  const ins = rec.adviseInstructions || {};
  if (rec.fallbackReason) {
    console.log(`${indent}${c.yellow(`Advise-only: ${rec.fallbackReason}`)}`);
  }
  if (ins.command) {
    console.log(`${indent}${c.gray('Command:')} ${c.cyan(ins.command)}`);
  }
  if (ins.snippet) {
    console.log(`${indent}${c.gray('Recommended snippet:')}`);
    for (const line of String(ins.snippet).split('\n')) {
      console.log(`${indent}  ${c.cyan(line)}`);
    }
  }
  if (ins.docsUrl) {
    console.log(`${indent}${c.gray('Docs:')} ${ins.docsUrl}`);
  }
}

function printRecommendationList(items, c, { dryRun = false, modeLabel = 'pending', scope = 'all' } = {}) {
  const arrow = arrowGlyph();
  const suffix = dryRun ? ' (dry-run)' : '';
  const scopeTag = scope !== 'all' ? ` [scope: ${scope}]` : '';
  console.log(c.bold(`Settings Advisor${scopeTag} — ${items.length} ${modeLabel} recommendation${items.length === 1 ? '' : 's'}${suffix}:`));
  console.log('');
  for (let i = 0; i < items.length; i++) {
    const rec = items[i];
    if (rec.kind === 'harness') {
      const modeBadge = rec.applyMode === 'auto-apply' ? c.green('auto-apply (backup first)') : c.yellow('advise-only');
      console.log(
        `  ${c.bold(`[${i + 1}/${items.length}]`)} ${c.magenta(`[${rec.harnessName}]`)} ${c.cyan(`[${rec.category}]`)} ${c.bold(rec.title)} ${c.gray(`(${rec.id}, v${rec.introducedIn})`)}`
      );
      console.log(`        ${c.gray('Config:')} ${rec.displayPath}   ${c.gray('Mode:')} ${modeBadge}`);
      console.log(`        ${c.gray(`${rec.settingLabel}:`)} ${c.yellow(rec.currentLabel)} ${arrow} ${c.green(rec.recommendedLabel)}`);
      console.log(`        ${c.gray(rec.why)}`);
      const guidanceLine = formatAdvisorGuidanceCliLine(rec, { indent: '        ' });
      if (guidanceLine) console.log(guidanceLine);
      if (rec.applyMode === 'auto-apply') printDiffLines(rec.diffPreview, c);
      else printAdviseInstructions(rec, c);
      console.log('');
      continue;
    }
    const curLabel = formatAdvisorValue(rec.configKey, rec.currentValue);
    const nextLabel = formatAdvisorValue(rec.configKey, rec.recommendedValue);
    console.log(
      `  ${c.bold(`[${i + 1}/${items.length}]`)} ${c.cyan(`[${rec.category}]`)} ${c.bold(rec.title)} ${c.gray(`(${rec.id}, v${rec.introducedIn})`)}`
    );
    console.log(`        ${c.gray(`${rec.configKey}:`)} ${c.yellow(curLabel)} ${arrow} ${c.green(nextLabel)}`);
    console.log(`        ${c.gray(rec.why)}`);
    const guidanceLine = formatAdvisorGuidanceCliLine(rec, { indent: '        ' });
    if (guidanceLine) console.log(guidanceLine);
    console.log('');
  }
}

function printSummaryDiff(plan, c, { dryRun = false, savedPath = null, harnessRes = null } = {}) {
  const arrow = arrowGlyph();
  const header = dryRun ? 'Summary (dry-run — no changes written):' : 'Summary:';
  console.log('');
  console.log(c.bold(header));
  const hasHmChanges = plan.changes.length > 0;
  const hasHarnessChanges = Boolean(harnessRes?.changes?.length);
  if (hasHmChanges) {
    for (const ch of plan.changes) {
      const before = formatAdvisorValue(ch.configKey, ch.before);
      const after = formatAdvisorValue(ch.configKey, ch.after);
      console.log(`  ${c.green('+')} ${ch.configKey}: ${c.yellow(before)} ${arrow} ${c.green(after)} ${c.gray(`(${ch.id})`)}`);
    }
  }
  if (hasHarnessChanges) {
    for (const ch of harnessRes.changes) {
      console.log(
        `  ${c.green('+')} ${c.magenta(`[${ch.harnessName}]`)} ${ch.displayPath} (${ch.settingLabel}: ${c.yellow(ch.beforeLabel)} ${arrow} ${c.green(ch.afterLabel)})`
      );
      if (dryRun) printDiffLines(ch.diffPreview, c, '      ');
    }
    if (harnessRes.backupId && !dryRun) {
      console.log(`  ${c.gray(`Backup snapshot: ${harnessRes.backupId} (restore via \`hm backup restore ${harnessRes.backupId}\`)`)}`);
    } else if (harnessRes.backupFailed && !dryRun) {
      console.log(
        `  ${c.yellow(`Warning: backup failed (${harnessRes.backupError || 'unknown error'}); external edits were applied without a recovery snapshot because --force was passed.`)}`
      );
    }
  }
  if (!hasHmChanges && !hasHarnessChanges) {
    console.log(`  ${c.gray('No setting values changed.')}`);
  }
  if (harnessRes?.deferredExternal?.length) {
    console.log(
      `  ${c.yellow(`Skipped ${harnessRes.deferredExternal.length} external harness config edit(s): pass \`--yes\` (or run \`hm setup\` interactively) to confirm external writes.`)}`
    );
  }
  if (harnessRes?.failed?.length) {
    for (const f of harnessRes.failed) {
      console.log(`  ${c.red('!')} ${f.id} (${f.displayPath}): ${f.error}`);
    }
  }
  const appliedCount = plan.applied.length + (harnessRes?.applied?.length || 0) + (harnessRes?.adviseOnlyAccepted?.length || 0);
  const keptCount = plan.kept.length + (harnessRes?.kept?.length || 0);
  const dismissedCount = plan.dismissed.length + (harnessRes?.dismissed?.length || 0);
  const skippedCount = plan.skipped.length + (harnessRes?.skipped?.length || 0);
  console.log(`  ${c.gray(`Decisions: ${appliedCount} applied, ${keptCount} kept, ${dismissedCount} dismissed, ${skippedCount} skipped`)}`);
  if (savedPath && !dryRun && plan.hasWrite) {
    console.log(`  ${c.gray(`Saved: ${savedPath}`)}`);
  }
}

/**
 * Parse one interactive prompt choice into a canonical action.
 * @param {string | null | undefined} raw
 * @returns {'accepted' | 'kept' | 'skipped' | 'dismissed' | 'quit' | null}
 */
export function parseSetupPromptChoice(raw) {
  if (typeof raw !== 'string') return null;
  const norm = cleanSingleLine(raw).trim().toLowerCase();
  if (norm === 'a' || norm === 'apply' || norm === 'm' || norm === 'mark' || norm === 'done' || norm === 'y' || norm === 'yes') {
    return 'accepted';
  }
  if (norm === 'k' || norm === 'keep') return 'kept';
  if (norm === 's' || norm === 'skip' || norm === 'later' || norm === '') return 'skipped';
  if (norm === 'd' || norm === 'dismiss') return 'dismissed';
  if (norm === 'q' || norm === 'quit' || norm === 'exit') return 'quit';
  return null;
}

function createPromptSession(stdin = process.stdin, stdout = process.stdout) {
  const rl = readline.createInterface({ input: stdin, output: stdout, terminal: Boolean(stdin.isTTY && stdout.isTTY) });
  return {
    ask(question) {
      return new Promise((resolve) => {
        let settled = false;
        const onClose = () => {
          if (!settled) {
            settled = true;
            resolve(null);
          }
        };
        rl.once('close', onClose);
        rl.question(question, (answer) => {
          rl.removeListener('close', onClose);
          if (!settled) {
            settled = true;
            resolve(answer);
          }
        });
      });
    },
    close() {
      rl.close();
    },
  };
}

function renderWalkthroughItem(rec, index, total, c, arrow) {
  if (rec.kind === 'harness') {
    const modeBadge = rec.applyMode === 'auto-apply' ? c.green('auto-apply (backup first)') : c.yellow('advise-only');
    console.log(`${c.bold(`[${index + 1}/${total}]`)} ${c.magenta(`[${rec.harnessName}]`)} ${c.cyan(`[${rec.category}]`)} ${c.bold(rec.title)}`);
    console.log(`  Config:  ${rec.displayPath}   Mode: ${modeBadge}`);
    console.log(`  Setting: ${c.bold(rec.settingLabel)}   ${c.yellow(rec.currentLabel)} ${arrow} ${c.green(rec.recommendedLabel)}`);
    console.log(`  Why:     ${rec.why}`);
    const guidanceLine = formatAdvisorGuidanceCliLine(rec, { indent: '  ' });
    if (guidanceLine) console.log(guidanceLine);
    if (rec.applyMode === 'auto-apply') printDiffLines(rec.diffPreview, c, '  ');
    else printAdviseInstructions(rec, c, '  ');
    return;
  }
  const curLabel = formatAdvisorValue(rec.configKey, rec.currentValue);
  const nextLabel = formatAdvisorValue(rec.configKey, rec.recommendedValue);
  console.log(`${c.bold(`[${index + 1}/${total}]`)} ${c.cyan(`[${rec.category}]`)} ${c.bold(rec.title)}`);
  console.log(`  Setting: ${c.bold(rec.configKey)}   ${c.yellow(curLabel)} ${arrow} ${c.green(nextLabel)}`);
  console.log(`  Why:     ${rec.why}`);
  const guidanceLine = formatAdvisorGuidanceCliLine(rec, { indent: '  ' });
  if (guidanceLine) console.log(guidanceLine);
}

async function runInteractiveWalkthrough(items, cfg, ctx, opts = {}) {
  const { c, appVersion, flags } = ctx;
  const dryRun = Boolean(opts.dryRun);
  const arrow = arrowGlyph();
  const promptFn = typeof opts.promptFn === 'function' ? opts.promptFn : null;
  const session = promptFn ? null : createPromptSession(opts.stdin, opts.stdout);
  const ask = (question, rec, idx) => (promptFn ? promptFn(question, rec, idx) : session.ask(question));

  /** @type {Array<{ id: string, decision: 'accepted' | 'kept' | 'dismissed' | 'skipped', kind: 'hm' | 'harness' }>} */
  const decisions = [];
  let quitEarly = false;
  let reachedEof = false;
  let confirmExternalWrites = false;

  console.log(
    c.bold(`Harness Manager Settings Advisor — ${items.length} recommendation${items.length === 1 ? '' : 's'}`) +
      (dryRun ? c.yellow(' (dry-run)') : '')
  );
  console.log(c.gray('Review each setting one at a time. Press [q] at any prompt to stop.'));
  console.log('');

  try {
    for (let i = 0; i < items.length; i++) {
      const rec = items[i];
      renderWalkthroughItem(rec, i, items.length, c, arrow);
      const isAdvise = rec.kind === 'harness' && rec.applyMode !== 'auto-apply';
      const applyLabel = isAdvise ? '[a] Mark done' : rec.kind === 'harness' ? '[a] Apply (backup+write)' : '[a] Apply recommended';
      let chosen = null;
      while (!chosen) {
        const promptText = `  Choice: ${applyLabel}  [k] Keep current  [s] Skip/later  [d] Dismiss  [q] Quit: `;
        const raw = await ask(promptText, rec, i);
        if (raw === null || raw === undefined) {
          reachedEof = true;
          chosen = 'quit';
          break;
        }
        const parsed = parseSetupPromptChoice(String(raw));
        if (parsed) chosen = parsed;
        else console.log(c.yellow('  Enter a (apply), k (keep), s (skip), d (dismiss), or q (quit).'));
      }
      if (chosen === 'quit') {
        quitEarly = true;
        break;
      }
      decisions.push({ id: rec.id, decision: chosen, kind: rec.kind === 'harness' ? 'harness' : 'hm' });
      console.log('');
    }

    const harnessEvalItems = items.filter((r) => r.kind === 'harness');
    const acceptedExternal = decisions.filter((d) => {
      if (d.kind !== 'harness' || d.decision !== 'accepted') return false;
      const ev = harnessEvalItems.find((h) => h.id === d.id);
      return ev?.applyMode === 'auto-apply';
    });
    if (!dryRun && !reachedEof && acceptedExternal.length > 0) {
      const targetFiles = [...new Set(acceptedExternal.map((d) => harnessEvalItems.find((h) => h.id === d.id)?.displayPath).filter(Boolean))];
      const backupClause =
        flags?.has('--force') || flags?.has('-f')
          ? 'backup attempted first; --force allows write if backup fails'
          : 'backup created first';
      const confirmPrompt = `Confirm external config write (${acceptedExternal.length} edit(s) to ${targetFiles.join(', ')}; ${backupClause})? [y/N]: `;
      const rawConfirm = await ask(confirmPrompt, { kind: 'confirm-external', targets: targetFiles }, -1);
      const normConfirm = cleanSingleLine(String(rawConfirm ?? '')).trim().toLowerCase();
      confirmExternalWrites = normConfirm === 'y' || normConfirm === 'yes';
    }
  } finally {
    session?.close();
  }

  const hmDecisions = decisions.filter((d) => d.kind === 'hm');
  const harnessDecisions = decisions.filter((d) => d.kind === 'harness');
  const harnessEvalItems = items.filter((r) => r.kind === 'harness');
  const harnessRes =
    harnessDecisions.length > 0
      ? await applyHarnessRecommendations(harnessDecisions, harnessEvalItems, {
          homeDir: opts.homeDir,
          configDir: opts.configDir,
          env: opts.env,
          dryRun,
          confirmExternalWrites,
          allowWithoutBackup: Boolean(flags?.has('--force') || flags?.has('-f')),
          source: 'cli',
          harnessCatalog: opts.harnessCatalog,
          createBackupSnapshotFn: opts.createBackupSnapshotFn,
        })
      : null;

  const skippedCount = decisions.filter((d) => d.decision === 'skipped').length;
  const failedCount = harnessRes?.failed?.length || 0;
  const deferredCount = harnessRes?.deferredExternal?.length || 0;
  const allCompleted =
    !opts.scanFailed &&
    !quitEarly &&
    skippedCount === 0 &&
    failedCount === 0 &&
    deferredCount === 0 &&
    decisions.length > 0;
  const markReviewed = opts.scope === 'all' && allCompleted;
  const seenHarnesses = allCompleted ? opts.detectedHarnessIds || [] : [];
  const extraDecisions = harnessRes?.decisionRecords || [];

  const plan = planHmRecommendations(cfg, hmDecisions, {
    version: appVersion || getAppVersion(),
    markReviewed,
    catalog: opts.catalog,
    extraDecisions,
    seenHarnesses,
  });
  if (!plan.hasWrite) {
    printSummaryDiff(plan, c, { dryRun, harnessRes });
    return { ok: harnessRes ? harnessRes.ok : true, dryRun, plan, harnessRes, wrote: Boolean(harnessRes?.wrote) };
  }

  const res = applyHmRecommendations(hmDecisions, {
    configDir: opts.configDir,
    config: cfg,
    dryRun,
    version: appVersion || getAppVersion(),
    markReviewed,
    catalog: opts.catalog,
    extraDecisions,
    seenHarnesses,
  });
  if (!res.ok) {
    if (harnessRes?.wrote && harnessRes.changes?.length > 0) {
      const changedFiles = [...new Set(harnessRes.changes.map((ch) => ch.displayPath))].join(', ');
      const backupSuffix = harnessRes.backupId ? ` (backup ${harnessRes.backupId})` : '';
      const restoreHint = harnessRes.backupId
        ? `External harness edits already took effect; restore via \`hm backup restore ${harnessRes.backupId}\` if needed.`
        : 'External harness edits already took effect; verify your config files and hm config directory permissions.';
      throw new CliError(
        `Failed to save hm config.json (${res.error || 'write error'}), but applied ${harnessRes.changes.length} external edit(s) to ${changedFiles}${backupSuffix}.`,
        {
          exitCode: 1,
          code: 'PARTIAL_APPLY_CONFIG_WRITE_FAILED',
          hint: restoreHint,
        }
      );
    }
    throw new CliError(`Failed to save settings advisor changes: ${res.error || 'write error'}`, {
      exitCode: 1,
      code: res.code || 'CONFIG_WRITE_FAILED',
    });
  }
  printSummaryDiff(plan, c, {
    dryRun,
    savedPath: res.configPath || getConfigPath({ configDir: opts.configDir }),
    harnessRes,
  });
  return { ok: harnessRes ? harnessRes.ok : true, dryRun, plan, harnessRes, wrote: Boolean(res.wrote || harnessRes?.wrote) };
}

async function resolveDetectedHarnessesForSetup(cfg, scope, env, opts) {
  if (scope === 'hm') return { ids: [], scanFailed: false, scanError: null };
  const ignoredSet = new Set(
    (Array.isArray(cfg?.ignoredHarnesses) ? cfg.ignoredHarnesses : [])
      .map((id) => String(id || '').trim().toLowerCase())
      .filter(Boolean)
  );
  if (opts.detectedHarnesses !== undefined) {
    return {
      ids: extractDetectedHarnessIds(opts.detectedHarnesses).filter((id) => !ignoredSet.has(id)),
      scanFailed: false,
      scanError: null,
    };
  }
  const hasExplicitEnv = Boolean(opts.env && opts.env !== process.env);
  if (hasExplicitEnv && !opts.env.PATH && !opts.env.Path && typeof opts.scanHarnessesFn !== 'function') {
    return { ids: [], scanFailed: false, scanError: null };
  }
  const scanFn = typeof opts.scanHarnessesFn === 'function' ? opts.scanHarnessesFn : scanHostHarnessesFast;
  try {
    const res = await scanFn({
      config: cfg,
      onlyIds: getAdvisorHarnessIds(opts.harnessCatalog),
      env,
      skipCacheWrite: true,
    });
    return {
      ids: extractDetectedHarnessIds(res?.harnesses || []).filter((id) => !ignoredSet.has(id)),
      scanFailed: false,
      scanError: null,
    };
  } catch (err) {
    return {
      ids: [],
      scanFailed: true,
      scanError: cleanSingleLine(err?.message || 'Host harness scan failed') || 'Host harness scan failed',
    };
  }
}

async function handleResetMode({ cfg, dryRun, jsonMode, currentVersion, configOpts, c }) {
  const clearedCount = Object.keys(cfg.advisorDecisions || {}).length;
  if (!dryRun) {
    const resetRes = resetAdvisorDecisions(configOpts);
    if (!resetRes || !resetRes.ok) {
      const failed = /** @type {{ error?: string, code?: string | null }} */ (resetRes || {});
      throw new CliError(`Failed to reset settings advisor state: ${failed.error || 'write error'}`, {
        exitCode: 1,
        code: failed.code || 'CONFIG_WRITE_FAILED',
      });
    }
  }
  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          command: 'setup',
          mode: 'reset',
          dryRun,
          ok: true,
          clearedCount,
          currentVersion,
        },
        null,
        2
      )
    );
    return;
  }
  console.log(
    dryRun
      ? c.yellow(`Dry-run: would clear ${clearedCount} saved advisor decision${clearedCount === 1 ? '' : 's'}.`)
      : c.green(`Cleared ${clearedCount} saved advisor decision${clearedCount === 1 ? '' : 's'}. Run \`hm setup\` to review settings again.`)
  );
}

function printExternalHarnessPreviews(items, c) {
  const arrow = arrowGlyph();
  console.log(c.bold(`External harness config previews (${items.length}):`));
  for (const rec of items) {
    console.log(
      `  ${c.magenta(`[${rec.harnessName}]`)} ${rec.displayPath} (${rec.settingLabel}: ${c.yellow(rec.currentLabel)} ${arrow} ${c.green(rec.recommendedLabel)})`
    );
    printDiffLines(rec.diffPreview, c, '    ');
  }
}

async function handleApplyRecommendedMode({ status, cfg, flags, dryRun, jsonMode, currentVersion, scope, configOpts, opts, env, c, scanResult }) {
  const confirmExternalWrites = Boolean(flags.has('--yes') || flags.has('-y'));
  const allowWithoutBackup = Boolean(flags.has('--force') || flags.has('-f'));
  const scanFailed = Boolean(scanResult?.scanFailed);
  const scanError = scanResult?.scanError || null;
  const autoApplyHarnessItems = status.harnessPending.filter((r) => r.applyMode === 'auto-apply');
  const adviseOnlyItems = status.harnessPending.filter((r) => r.applyMode !== 'auto-apply');

  if (!jsonMode && !dryRun && confirmExternalWrites && autoApplyHarnessItems.length > 0) {
    printExternalHarnessPreviews(autoApplyHarnessItems, c);
  }

  const harnessRes =
    autoApplyHarnessItems.length > 0
      ? await applyHarnessRecommendations(
          autoApplyHarnessItems.map((r) => ({ id: r.id, decision: 'accepted' })),
          status.harnessPending,
          {
            homeDir: opts.homeDir,
            configDir: opts.configDir,
            env,
            dryRun,
            confirmExternalWrites,
            allowWithoutBackup,
            source: 'cli',
            harnessCatalog: opts.harnessCatalog,
            createBackupSnapshotFn: opts.createBackupSnapshotFn,
          }
        )
      : null;

  if (harnessRes && !harnessRes.ok && harnessRes.code === 'BACKUP_FAILED') {
    throw new CliError(`Aborting external harness config edit: backup failed (${harnessRes.error || 'unknown error'}).`, {
      exitCode: 1,
      code: 'BACKUP_FAILED',
      hint: 'Fix the backup store, or pass `--force` to explicitly proceed without a backup.',
    });
  }

  const unresolvedHarnessIds = new Set([
    ...adviseOnlyItems.map((r) => r.harnessId),
    ...(harnessRes?.failed || []).map((f) => f.harnessId),
    ...(harnessRes?.deferredExternal || []).map((d) => d.harnessId),
  ]);
  const allCompleted =
    !scanFailed &&
    !harnessRes?.requiresConfirmation &&
    (harnessRes?.failed?.length || 0) === 0 &&
    adviseOnlyItems.length === 0;
  const markReviewed = scope === 'all' && allCompleted;
  const seenHarnesses = status.detectedHarnesses.filter((id) => !unresolvedHarnessIds.has(id));
  const extraDecisions = harnessRes?.decisionRecords || [];

  const hmRes = applyHmRecommendations(status.hmPending, {
    configDir: opts.configDir,
    config: cfg,
    dryRun,
    version: currentVersion,
    markReviewed,
    catalog: opts.catalog,
    extraDecisions,
    seenHarnesses,
  });
  if (!hmRes.ok) {
    const extAppliedCount = harnessRes?.changes?.length || 0;
    const partialExternal = Boolean(harnessRes?.wrote && extAppliedCount > 0);
    const changedFiles = partialExternal
      ? [...new Set(harnessRes.changes.map((ch) => ch.displayPath))].join(', ')
      : '';
    const backupSuffix = harnessRes?.backupId ? ` (backup ${harnessRes.backupId})` : '';
    const errMsg = partialExternal
      ? `Failed to save hm config.json (${hmRes.error || 'write error'}), but applied ${extAppliedCount} external edit(s) to ${changedFiles}${backupSuffix}.`
      : `Failed to apply recommended settings: ${hmRes.error || 'write error'}`;
    const errCode = partialExternal ? 'PARTIAL_APPLY_CONFIG_WRITE_FAILED' : hmRes.code || 'CONFIG_WRITE_FAILED';
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            command: 'setup',
            mode: 'apply-recommended',
            scope,
            dryRun,
            ok: false,
            code: errCode,
            error: errMsg,
            wrote: Boolean(harnessRes?.wrote),
            requiresConfirmation: Boolean(harnessRes?.requiresConfirmation),
            backupId: harnessRes?.backupId || null,
            currentVersion,
            lastReviewedVersion: status.lastReviewedVersion,
            detectedHarnesses: status.detectedHarnesses,
            applied: harnessRes?.applied || [],
            changes: [],
            harnessChanges: (harnessRes?.changes || []).map(serializeHarnessChange),
            failed: [
              ...(harnessRes?.failed || []),
              { id: 'hm-config', harnessId: 'hm', displayPath: getConfigPath(configOpts), error: hmRes.error || 'write error' },
            ],
            deferredExternal: harnessRes?.deferredExternal || [],
            adviseOnly: adviseOnlyItems.map(serializeRecommendation),
          },
          null,
          2
        )
      );
      process.exitCode = 1;
      return;
    }
    throw new CliError(errMsg, {
      exitCode: 1,
      code: errCode,
      ...(partialExternal
        ? {
            hint: harnessRes?.backupId
              ? `External harness edits already took effect; restore via \`hm backup restore ${harnessRes.backupId}\` if needed.`
              : 'External harness edits already took effect; verify your config files and hm config directory permissions.',
          }
        : {}),
    });
  }

  const combinedApplied = [...hmRes.applied, ...(harnessRes?.applied || [])];
  const wrote = Boolean(hmRes.wrote || harnessRes?.wrote);
  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          command: 'setup',
          mode: 'apply-recommended',
          scope,
          dryRun,
          ok: (harnessRes ? harnessRes.ok : true) && !scanFailed,
          wrote,
          requiresConfirmation: Boolean(harnessRes?.requiresConfirmation),
          backupId: harnessRes?.backupId || null,
          backupFailed: Boolean(harnessRes?.backupFailed),
          backupError: harnessRes?.backupError || null,
          ...(scanFailed ? { scanError } : {}),
          currentVersion,
          lastReviewedVersion: hmRes.config?.advisorLastReviewedVersion ?? status.lastReviewedVersion,
          detectedHarnesses: status.detectedHarnesses,
          applied: combinedApplied,
          changes: hmRes.changes.map(serializeChange),
          harnessChanges: (harnessRes?.changes || []).map(serializeHarnessChange),
          failed: harnessRes?.failed || [],
          deferredExternal: harnessRes?.deferredExternal || [],
          adviseOnly: adviseOnlyItems.map(serializeRecommendation),
        },
        null,
        2
      )
    );
    if ((harnessRes && !harnessRes.ok) || scanFailed) process.exitCode = 1;
    return;
  }

  if (scanFailed) {
    console.log(
      c.yellow(`Warning: detected-harness scan failed (${scanError}); harness recommendations were skipped and this release was not marked fully reviewed.`)
    );
    process.exitCode = 1;
  }
  if (status.combinedPending.length === 0) {
    if (!scanFailed) console.log(c.green('All applicable recommendations are already applied or reviewed.'));
    return;
  }
  const plan = planHmRecommendations(cfg, status.hmPending, {
    version: currentVersion,
    markReviewed,
    catalog: opts.catalog,
    extraDecisions,
    seenHarnesses,
  });
  printSummaryDiff(plan, c, {
    dryRun,
    savedPath: hmRes.configPath || getConfigPath(configOpts),
    harnessRes,
  });
  if (adviseOnlyItems.length > 0) {
    console.log('');
    console.log(c.bold(`Advise-only harness recommendations (${adviseOnlyItems.length} — manual steps, no files modified):`));
    for (const rec of adviseOnlyItems) {
      console.log(`  ${c.magenta(`[${rec.harnessName}]`)} ${c.bold(rec.title)} (${rec.displayPath})`);
      printAdviseInstructions(rec, c, '    ');
    }
  }
  if (harnessRes && !harnessRes.ok) {
    throw new CliError(`Some external harness config edits failed: ${harnessRes.error || 'write error'}`, {
      exitCode: 1,
      code: harnessRes.code || 'HARNESS_APPLY_PARTIAL',
    });
  }
}

function emitHarnessScanFailureJson({ applyRecommended, onlyNew, includeDecided, scope, dryRun, scanError, currentVersion, cfg, opts }) {
  const mode = applyRecommended ? 'apply-recommended' : onlyNew ? 'new' : includeDecided ? 'all' : 'pending';
  const baseErr = {
    schemaVersion: JSON_SCHEMA_VERSION,
    command: 'setup',
    mode,
    scope,
    dryRun,
    ok: false,
    code: 'HARNESS_SCAN_FAILED',
    error: `Failed to detect installed AI harnesses: ${scanError}`,
    scanError,
    currentVersion,
    detectedHarnesses: [],
  };
  console.log(
    JSON.stringify(
      applyRecommended
        ? {
            ...baseErr,
            wrote: false,
            requiresConfirmation: false,
            backupId: null,
            lastReviewedVersion: cfg.advisorLastReviewedVersion ?? null,
            applied: [],
            changes: [],
            harnessChanges: [],
            failed: [{ id: 'harness-scan', harnessId: 'harnesses', displayPath: '', error: scanError }],
            deferredExternal: [],
            adviseOnly: [],
          }
        : {
            ...baseErr,
            lastReviewedVersion: cfg.advisorLastReviewedVersion ?? null,
            noticeDismissedVersion: cfg.advisorNoticeDismissedVersion ?? null,
            seenHarnesses: cfg.advisorSeenHarnesses || [],
            summary: {
              totalCatalog:
                scope === 'hm'
                  ? getAdvisorCatalog(opts.catalog).length
                  : scope === 'harnesses'
                    ? getHarnessAdvisorCatalog(opts.harnessCatalog).length
                    : getAdvisorCatalog(opts.catalog).length + getHarnessAdvisorCatalog(opts.harnessCatalog).length,
              harnessCatalog: getHarnessAdvisorCatalog(opts.harnessCatalog).length,
              applicable: 0,
              pending: 0,
              newSinceLastReview: 0,
              harnessPending: 0,
              harnessNewSinceLastReview: 0,
              decided: Object.keys(cfg.advisorDecisions || {}).length,
            },
            recommendations: [],
            decisions: cfg.advisorDecisions || {},
          },
      null,
      2
    )
  );
  process.exitCode = 1;
}

/**
 * CLI entry point for `hm setup` (guided settings advisor for `hm` + detected AI harnesses).
 *
 * @param {import('../types.js').CliContext} ctx
 * @param {{
 *   configDir?: string,
 *   homeDir?: string,
 *   env?: Record<string, any>,
 *   scope?: 'hm' | 'harnesses' | 'all',
 *   detectedHarnesses?: unknown,
 *   scanHarnessesFn?: (opts?: Record<string, any>) => Promise<{ harnesses?: any[] }>,
 *   catalog?: readonly import('../advisor.js').AdvisorRecommendation[] | null,
 *   harnessCatalog?: readonly import('../advisor-harnesses.js').HarnessAdvisorRecommendation[] | null,
 *   createBackupSnapshotFn?: typeof import('../backup.js').createBackupSnapshot,
 *   promptFn?: (prompt: string, rec: any, index: number) => Promise<string | null> | string | null,
 *   stdin?: any,
 *   stdout?: any,
 * }} [opts]
 */
export async function cmdSetup(ctx, opts = {}) {
  if (String(ctx.positional?.[0] || '').toLowerCase() === 'export') {
    const { cmdSetupExport } = await import('./clone.js');
    return cmdSetupExport(ctx, opts);
  }
  const { flags, jsonMode, c } = ctx;
  const dryRun = isDryRun(flags);
  const onlyNew = flags.has('--new');
  const includeDecided = flags.has('--all');
  const applyRecommended = flags.has('--apply-recommended');
  const doReset = flags.has('--reset');
  const scope = normalizeAdvisorScope(opts.scope ?? ctx.cliScope, 'all');
  const currentVersion = ctx.appVersion || getAppVersion();
  const env = opts.env || process.env;
  const configOpts = opts.configDir ? { configDir: opts.configDir } : {};

  if (doReset) {
    const cfg = dryRun ? loadConfigReadOnly(configOpts) : loadConfig(configOpts);
    await handleResetMode({ cfg, dryRun, jsonMode, currentVersion, configOpts, c });
    return;
  }

  const readOnlyRun = dryRun || (jsonMode && !applyRecommended);
  const cfg = readOnlyRun ? loadConfigReadOnly(configOpts) : loadConfig(configOpts);
  const scanResult = await resolveDetectedHarnessesForSetup(cfg, scope, env, opts);
  const detectedHarnessIds = scanResult.ids;
  if (scanResult.scanFailed && scope === 'harnesses') {
    if (jsonMode) {
      emitHarnessScanFailureJson({
        applyRecommended, onlyNew, includeDecided, scope, dryRun,
        scanError: scanResult.scanError, currentVersion, cfg, opts,
      });
      return;
    }
    throw new CliError(`Failed to detect installed AI harnesses: ${scanResult.scanError}`, {
      exitCode: 1,
      code: 'HARNESS_SCAN_FAILED',
    });
  }
  const status = getAdvisorStatus(cfg, env, {
    onlyNewSinceLastReview: onlyNew,
    includeDecided,
    currentVersion,
    catalog: opts.catalog,
    scope,
    detectedHarnesses: detectedHarnessIds,
    homeDir: opts.homeDir,
    harnessCatalog: opts.harnessCatalog,
  });

  if (applyRecommended) {
    await handleApplyRecommendedMode({
      status, cfg, flags, dryRun, jsonMode, currentVersion, scope, configOpts, opts, env, c, scanResult,
    });
    return;
  }

  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          command: 'setup',
          mode: onlyNew ? 'new' : includeDecided ? 'all' : 'pending',
          scope,
          dryRun,
          ok: !scanResult.scanFailed,
          ...(scanResult.scanFailed ? { code: 'HARNESS_SCAN_FAILED', scanError: scanResult.scanError } : {}),
          currentVersion: status.currentVersion,
          lastReviewedVersion: status.lastReviewedVersion,
          noticeDismissedVersion: status.noticeDismissedVersion,
          detectedHarnesses: status.detectedHarnesses,
          seenHarnesses: status.seenHarnesses,
          summary: {
            totalCatalog: status.totalCatalog,
            harnessCatalog: status.harnessCatalogCount,
            applicable: status.applicableCount,
            pending: status.pendingCount,
            newSinceLastReview: status.newSinceLastReviewCount,
            harnessPending: status.harnessPendingCount,
            harnessNewSinceLastReview: status.harnessNewSinceLastReviewCount,
            decided: status.decidedCount,
          },
          recommendations: status.combinedPending.map(serializeRecommendation),
          decisions: status.decisions,
        },
        null,
        2
      )
    );
    if (scanResult.scanFailed) process.exitCode = 1;
    return;
  }

  if (scanResult.scanFailed) {
    console.log(
      c.yellow(`Warning: detected-harness scan failed (${scanResult.scanError}); harness recommendations are omitted.`)
    );
    process.exitCode = 1;
  }

  if (status.combinedPending.length === 0) {
    if (onlyNew) {
      console.log(c.green('No new recommended settings since your last review. Run `hm setup --all` to review all settings.'));
    } else if (scope === 'harnesses' && status.detectedHarnesses.length === 0) {
      console.log(c.green('No supported AI harnesses were detected on this machine.'));
    } else {
      console.log(c.green('All applicable recommendations are already applied or reviewed. Run `hm setup --all` to re-review.'));
    }
    return;
  }

  const modeLabel = onlyNew ? 'new' : includeDecided ? 'applicable' : 'pending';
  if (dryRun) {
    printRecommendationList(status.combinedPending, c, { dryRun: true, modeLabel, scope });
    console.log(c.gray('Dry-run: no settings were changed. Run `hm setup` interactively or pass `--apply-recommended` to apply.'));
    return;
  }

  const interactive = typeof opts.promptFn === 'function' || canPromptInteractively(ctx);
  if (!interactive) {
    printRecommendationList(status.combinedPending, c, { dryRun: false, modeLabel, scope });
    console.log(
      c.gray('Non-interactive terminal detected: no settings were changed. Run `hm setup` in a TTY, pass `--apply-recommended`, or use `--json`.')
    );
    return;
  }

  const walkRes = await runInteractiveWalkthrough(status.combinedPending, cfg, ctx, {
    configDir: opts.configDir,
    homeDir: opts.homeDir,
    env,
    scope,
    dryRun,
    catalog: opts.catalog,
    harnessCatalog: opts.harnessCatalog,
    detectedHarnessIds,
    scanFailed: scanResult.scanFailed,
    createBackupSnapshotFn: opts.createBackupSnapshotFn,
    promptFn: opts.promptFn,
    stdin: opts.stdin,
    stdout: opts.stdout,
  });
  if (walkRes && !walkRes.ok) {
    throw new CliError(`Some external harness config edits failed: ${walkRes.harnessRes?.error || 'write error'}`, {
      exitCode: 1,
      code: walkRes.harnessRes?.code || 'HARNESS_APPLY_PARTIAL',
    });
  }
}

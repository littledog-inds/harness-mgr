import readline from 'node:readline';
import { isAsciiMode } from '../ansi.js';
import { getAppVersion } from '../app-version.js';
import { loadConfig, loadConfigReadOnly, getConfigPath } from '../config.js';
import {
  applyHmRecommendations,
  formatAdvisorValue,
  getAdvisorStatus,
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
  return {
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

function printRecommendationList(items, c, { dryRun = false, modeLabel = 'pending' } = {}) {
  const arrow = arrowGlyph();
  const suffix = dryRun ? ' (dry-run)' : '';
  console.log(c.bold(`Settings Advisor — ${items.length} ${modeLabel} recommendation${items.length === 1 ? '' : 's'}${suffix}:`));
  console.log('');
  for (let i = 0; i < items.length; i++) {
    const rec = items[i];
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

function printSummaryDiff(plan, c, { dryRun = false, savedPath = null } = {}) {
  const arrow = arrowGlyph();
  const header = dryRun ? 'Summary (dry-run — no changes written):' : 'Summary:';
  console.log('');
  console.log(c.bold(header));
  if (plan.changes.length > 0) {
    for (const ch of plan.changes) {
      const before = formatAdvisorValue(ch.configKey, ch.before);
      const after = formatAdvisorValue(ch.configKey, ch.after);
      console.log(`  ${c.green('+')} ${ch.configKey}: ${c.yellow(before)} ${arrow} ${c.green(after)} ${c.gray(`(${ch.id})`)}`);
    }
  } else {
    console.log(`  ${c.gray('No setting values changed.')}`);
  }
  const counts = [
    `${plan.applied.length} applied`,
    `${plan.kept.length} kept`,
    `${plan.dismissed.length} dismissed`,
    `${plan.skipped.length} skipped`,
  ].join(', ');
  console.log(`  ${c.gray(`Decisions: ${counts}`)}`);
  if (savedPath && !dryRun) {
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
  if (norm === 'a' || norm === 'apply' || norm === 'y' || norm === 'yes') return 'accepted';
  if (norm === 'k' || norm === 'keep') return 'kept';
  if (norm === 's' || norm === 'skip' || norm === 'later' || norm === '') return 'skipped';
  if (norm === 'd' || norm === 'dismiss') return 'dismissed';
  if (norm === 'q' || norm === 'quit' || norm === 'exit') return 'quit';
  return null;
}

/**
 * Create a line-based interactive prompt reader backed by `node:readline`.
 * Accepts optional `stdin`/`stdout` streams for deterministic testing.
 */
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

async function runInteractiveWalkthrough(items, cfg, ctx, opts = {}) {
  const { c, appVersion } = ctx;
  const dryRun = Boolean(opts.dryRun);
  const arrow = arrowGlyph();
  const promptFn = typeof opts.promptFn === 'function' ? opts.promptFn : null;
  const session = promptFn ? null : createPromptSession(opts.stdin, opts.stdout);

  /** @type {Array<{ id: string, decision: 'accepted' | 'kept' | 'dismissed' | 'skipped' }>} */
  const decisions = [];
  let quitEarly = false;

  console.log(
    c.bold(`Harness Manager Settings Advisor — ${items.length} recommendation${items.length === 1 ? '' : 's'}`) +
      (dryRun ? c.yellow(' (dry-run)') : '')
  );
  console.log(c.gray('Review each setting one at a time. Press [q] at any prompt to stop.'));
  console.log('');

  try {
    for (let i = 0; i < items.length; i++) {
      const rec = items[i];
      const curLabel = formatAdvisorValue(rec.configKey, rec.currentValue);
      const nextLabel = formatAdvisorValue(rec.configKey, rec.recommendedValue);
      console.log(`${c.bold(`[${i + 1}/${items.length}]`)} ${c.cyan(`[${rec.category}]`)} ${c.bold(rec.title)}`);
      console.log(`  Setting: ${c.bold(rec.configKey)}   ${c.yellow(curLabel)} ${arrow} ${c.green(nextLabel)}`);
      console.log(`  Why:     ${rec.why}`);
      const guidanceLine = formatAdvisorGuidanceCliLine(rec, { indent: '  ' });
      if (guidanceLine) console.log(guidanceLine);

      let chosen = null;
      while (!chosen) {
        const promptText = '  Choice: [a] Apply recommended  [k] Keep current  [s] Skip/later  [d] Dismiss  [q] Quit: ';
        const raw = promptFn ? await promptFn(promptText, rec, i) : await session.ask(promptText);
        if (raw === null || raw === undefined) {
          chosen = 'quit';
          break;
        }
        const parsed = parseSetupPromptChoice(String(raw));
        if (parsed) {
          chosen = parsed;
        } else {
          console.log(c.yellow('  Enter a (apply), k (keep), s (skip), d (dismiss), or q (quit).'));
        }
      }

      if (chosen === 'quit') {
        quitEarly = true;
        break;
      }
      decisions.push({ id: rec.id, decision: chosen });
      console.log('');
    }
  } finally {
    session?.close();
  }

  const skippedCount = decisions.filter((d) => d.decision === 'skipped').length;
  const markReviewed = !quitEarly && skippedCount === 0 && decisions.length > 0;
  const plan = planHmRecommendations(cfg, decisions, {
    version: appVersion || getAppVersion(),
    markReviewed,
    catalog: opts.catalog,
  });
  if (!plan.hasWrite) {
    printSummaryDiff(plan, c, { dryRun });
    return { ok: true, dryRun, plan, wrote: false };
  }

  const res = applyHmRecommendations(decisions, {
    configDir: opts.configDir,
    config: cfg,
    dryRun,
    version: appVersion || getAppVersion(),
    markReviewed,
    catalog: opts.catalog,
  });
  if (!res.ok) {
    throw new CliError(`Failed to save settings advisor changes: ${res.error || 'write error'}`, {
      exitCode: 1,
      code: res.code || 'CONFIG_WRITE_FAILED',
    });
  }
  printSummaryDiff(plan, c, { dryRun, savedPath: res.configPath || getConfigPath({ configDir: opts.configDir }) });
  return { ok: true, dryRun, plan, wrote: res.wrote };
}

/**
 * CLI entry point for `hm setup` (guided settings advisor).
 *
 * @param {import('../types.js').CliContext} ctx
 * @param {{
 *   configDir?: string,
 *   env?: Record<string, any>,
 *   catalog?: readonly import('../advisor.js').AdvisorRecommendation[] | null,
 *   promptFn?: (prompt: string, rec: any, index: number) => Promise<string | null> | string | null,
 *   stdin?: any,
 *   stdout?: any,
 * }} [opts]
 */
export async function cmdSetup(ctx, opts = {}) {
  const { flags, jsonMode, c } = ctx;
  const dryRun = isDryRun(flags);
  const onlyNew = flags.has('--new');
  const includeDecided = flags.has('--all');
  const applyRecommended = flags.has('--apply-recommended');
  const doReset = flags.has('--reset');
  const currentVersion = ctx.appVersion || getAppVersion();
  const env = opts.env || process.env;
  const configOpts = opts.configDir ? { configDir: opts.configDir } : {};

  if (doReset) {
    const cfg = dryRun ? loadConfigReadOnly(configOpts) : loadConfig(configOpts);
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
    return;
  }

  const readOnlyRun = dryRun || (jsonMode && !applyRecommended);
  const cfg = readOnlyRun ? loadConfigReadOnly(configOpts) : loadConfig(configOpts);
  const status = getAdvisorStatus(cfg, env, {
    onlyNewSinceLastReview: onlyNew,
    includeDecided,
    currentVersion,
    catalog: opts.catalog,
  });

  if (applyRecommended) {
    const res = applyHmRecommendations(status.pending, {
      configDir: opts.configDir,
      config: cfg,
      dryRun,
      version: currentVersion,
      markReviewed: true,
      catalog: opts.catalog,
    });
    if (!res.ok) {
      throw new CliError(`Failed to apply recommended settings: ${res.error || 'write error'}`, {
        exitCode: 1,
        code: res.code || 'CONFIG_WRITE_FAILED',
      });
    }
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            command: 'setup',
            mode: 'apply-recommended',
            dryRun,
            ok: true,
            wrote: res.wrote,
            currentVersion,
            lastReviewedVersion: res.config?.advisorLastReviewedVersion ?? status.lastReviewedVersion,
            applied: res.applied,
            changes: res.changes.map(serializeChange),
          },
          null,
          2
        )
      );
      return;
    }
    if (status.pending.length === 0) {
      console.log(c.green('All applicable recommendations are already applied or reviewed.'));
      return;
    }
    const plan = planHmRecommendations(cfg, status.pending, {
      version: currentVersion,
      markReviewed: true,
      catalog: opts.catalog,
    });
    printSummaryDiff(plan, c, {
      dryRun,
      savedPath: res.configPath || getConfigPath(configOpts),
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
          dryRun,
          ok: true,
          currentVersion: status.currentVersion,
          lastReviewedVersion: status.lastReviewedVersion,
          noticeDismissedVersion: status.noticeDismissedVersion,
          summary: {
            totalCatalog: status.totalCatalog,
            applicable: status.applicableCount,
            pending: status.pendingCount,
            newSinceLastReview: status.newSinceLastReviewCount,
            decided: status.decidedCount,
          },
          recommendations: status.pending.map(serializeRecommendation),
          decisions: status.decisions,
        },
        null,
        2
      )
    );
    return;
  }

  if (status.pending.length === 0) {
    if (onlyNew) {
      console.log(c.green('No new recommended settings since your last review. Run `hm setup --all` to review all settings.'));
    } else {
      console.log(c.green('All applicable recommendations are already applied or reviewed. Run `hm setup --all` to re-review.'));
    }
    return;
  }

  const modeLabel = onlyNew ? 'new' : includeDecided ? 'applicable' : 'pending';
  if (dryRun) {
    printRecommendationList(status.pending, c, { dryRun: true, modeLabel });
    console.log(c.gray('Dry-run: no settings were changed. Run `hm setup` interactively or pass `--apply-recommended` to apply.'));
    return;
  }

  const interactive = typeof opts.promptFn === 'function' || canPromptInteractively(ctx);
  if (!interactive) {
    printRecommendationList(status.pending, c, { dryRun: false, modeLabel });
    console.log(
      c.gray('Non-interactive terminal detected: no settings were changed. Run `hm setup` in a TTY, pass `--apply-recommended`, or use `--json`.')
    );
    return;
  }

  await runInteractiveWalkthrough(status.pending, cfg, ctx, {
    configDir: opts.configDir,
    dryRun,
    catalog: opts.catalog,
    promptFn: opts.promptFn,
    stdin: opts.stdin,
    stdout: opts.stdout,
  });
}

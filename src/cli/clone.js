// @ts-check
// CLI handlers for `hm setup export` and `hm clone` (#664).

import readline from 'node:readline';
import { cErr, isAsciiMode } from '../ansi.js';
import { applyClonePlan } from '../clone/apply.js';
import {
  decodeSetupBundle,
  readPassphraseFromFile,
  readSetupBundleFile,
} from '../clone/bundle.js';
import { normalizeProfileName, parseCloneCategoryFilter } from '../clone/categories.js';
import { exportSetupBundle } from '../clone/export.js';
import { planCloneFromBundle } from '../clone/plan.js';
import { fetchBundleFromGitRemote, resolveSetupRemoteTarget } from '../clone/remote.js';
import { loadConfigReadOnly } from '../config.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { isOfflineMode } from '../net.js';
import {
  applyChecklistSelectionToPlan,
  runInteractiveCloneChecklist,
} from '../tui/clone-checklist.js';
import {
  CliError,
  canPromptInteractively,
  cleanSingleLine,
  findCommandSpec,
  isDryRun,
} from './shared.js';

/**
 * Resolve passphrase from `--passphrase-file`, `HM_SETUP_PASSPHRASE`, or a hidden TTY prompt.
 *
 * @param {any} ctx
 * @param {{ required: boolean, confirm?: boolean, promptLabel?: string }} opts
 * @returns {Promise<string | null>}
 */
async function resolvePassphrase(ctx, opts) {
  if (ctx.cliPassphraseFile) {
    try {
      return readPassphraseFromFile(ctx.cliPassphraseFile);
    } catch (err) {
      throw new CliError(err?.message || 'Failed to read passphrase file.', {
        exitCode: 2,
        code: 'INVALID_OPTION',
      });
    }
  }
  const envPass = process.env.HM_SETUP_PASSPHRASE;
  if (typeof envPass === 'string' && envPass.length > 0) {
    return envPass;
  }
  if (!opts.required) return null;

  if (!canPromptInteractively(ctx)) {
    throw new CliError(
      'Encryption passphrase required. Pass `--passphrase-file <path>`, set `HM_SETUP_PASSPHRASE`, or pass `--redacted`.',
      {
        exitCode: 2,
        code: 'MISSING_ARGUMENT',
        hint: 'For automated/CI runs without a TTY, set HM_SETUP_PASSPHRASE or use --passphrase-file <path>.',
      }
    );
  }

  const askHidden = (prompt) =>
    new Promise((resolve, reject) => {
      if (ctx.signal?.aborted) {
        reject(new CliError('Cancelled.', { exitCode: 130, code: 'ABORTED' }));
        return;
      }
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        try { rl.close(); } catch { /* best-effort readline close */ }
        reject(new CliError('Cancelled.', { exitCode: 130, code: 'ABORTED' }));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve('');
      };
      const cleanup = () => {
        ctx.signal?.removeEventListener('abort', onAbort);
        rl.removeListener('SIGINT', onAbort);
        rl.removeListener('close', onClose);
      };
      const origWrite = rl._writeToOutput;
      rl._writeToOutput = function maskedWrite(str) {
        if (str.startsWith(prompt)) {
          origWrite.call(this, prompt);
        }
      };
      ctx.signal?.addEventListener('abort', onAbort, { once: true });
      rl.once('SIGINT', onAbort);
      rl.once('close', onClose);
      rl.question(prompt, (ans) => {
        if (settled) return;
        settled = true;
        cleanup();
        rl.close();
        process.stderr.write('\n');
        resolve(ans);
      });
    });

  const first = await askHidden(opts.promptLabel || 'Setup bundle passphrase: ');
  if (!first) {
    throw new CliError('Passphrase cannot be empty.', { exitCode: 2, code: 'MISSING_ARGUMENT' });
  }
  if (opts.confirm) {
    const second = await askHidden('Confirm passphrase: ');
    if (first !== second) {
      throw new CliError('Passphrases did not match.', { exitCode: 2, code: 'INVALID_OPTION' });
    }
  }
  return first;
}

/**
 * Format cross-OS clone preview diff for human-readable output.
 *
 * @param {any} plan
 * @param {any} c
 */
function printClonePlanSummary(plan, c, dryRun) {
  const arrow = isAsciiMode() ? '->' : '→';
  const hdr = dryRun ? 'Clone Preview (dry-run — no changes written):' : 'Clone Plan:';
  console.log(c.bold(`${hdr} profile "${cleanSingleLine(plan.profile)}" (${cleanSingleLine(plan.source?.platform || 'unknown')} ${arrow} ${cleanSingleLine(plan.target?.platform || '')})`));

  const toolGroups = [
    ['Harnesses', plan.harnesses],
    ['Utilities', plan.utilities],
    ['LSPs', plan.lsps],
    ['Desktop Apps', plan.apps],
  ];
  for (const [label, items] of toolGroups) {
    if (!items || items.length === 0) continue;
    const toInstall = items.filter((i) => i.status === 'install');
    const present = items.filter((i) => i.status === 'present');
    const manual = items.filter((i) => i.status === 'manual');
    console.log(`  ${c.bold(label)}: ${toInstall.length} to install, ${present.length} present, ${manual.length} manual`);
    for (const item of toInstall) {
      const tr = item.translation;
      const mgr = tr?.translated ? `${tr.sourceManager} ${arrow} ${tr.targetManager}` : tr?.targetManager || 'native';
      console.log(`    ${c.green('+')} ${cleanSingleLine(item.name)} (${cleanSingleLine(mgr)}): ${cleanSingleLine(tr?.installAction?.label || 'install')}`);
    }
    for (const item of manual) {
      console.log(`    ${c.yellow('!')} ${cleanSingleLine(item.name)}: ${cleanSingleLine(item.translation?.manualReason || 'manual install required')}`);
    }
  }

  if (plan.mcps?.length) {
    const addCount = plan.mcps.filter((m) => m.status === 'add').length;
    console.log(`  ${c.bold('MCP Servers')}: ${addCount} to wire (${plan.mcps.length} total)`);
  }
  if (plan.skills?.selected) {
    console.log(`  ${c.bold('Skills')}: ${plan.skills.custom?.length || 0} custom, ${plan.skills.lockEntries?.length || 0} lock entry(ies)`);
  }
  if (plan.statuslines?.length) {
    console.log(`  ${c.bold('Statuslines')}: ${plan.statuslines.length} harness config(s)`);
  }
  const writeFiles = (plan.files || []).filter((f) => f.status === 'create' || f.status === 'update');
  const skippedOs = (plan.files || []).filter((f) => f.status === 'os-skipped');
  console.log(`  ${c.bold('Files')}: ${writeFiles.length} to write, ${plan.summary?.filesIdentical || 0} identical, ${skippedOs.length} OS-skipped`);
  for (const f of writeFiles.slice(0, 12)) {
    console.log(`    ${f.status === 'create' ? c.green('+') : c.cyan('~')} [${cleanSingleLine(f.category)}] ${cleanSingleLine(f.logicalPath)} ${arrow} ${cleanSingleLine(f.targetPath)}`);
  }
  if (writeFiles.length > 12) {
    console.log(`    ${c.gray(`... and ${writeFiles.length - 12} more file(s)`)}`);
  }
}

/**
 * Print Post-Clone Checklist (auth logins, manual desktop apps, MCP env vars, shell notes, doctor, rollback).
 *
 * @param {any} result
 * @param {any} c
 */
function printPostCloneChecklist(result, c) {
  const cl = result.checklist || {};
  console.log('');
  console.log(c.bold('Post-Clone Checklist:'));
  if (cl.rollback?.backupId) {
    console.log(`  ${c.gray('Rollback')}: backup ${cleanSingleLine(cl.rollback.backupId)} saved (run \`${cleanSingleLine(cl.rollback.undoCommand)}\` to revert)`);
  }
  const doc = cl.doctor || {};
  if (!doc.skipped) {
    const docBadge = doc.ok ? c.green('passed') : c.yellow(`${doc.errorCount} error(s), ${doc.warnCount} warning(s)`);
    console.log(`  ${c.bold('Doctor')}: ${docBadge}`);
  }
  if (cl.authLogins?.length) {
    console.log(`  ${c.yellow('Auth Logins Required:')}`);
    for (const a of cl.authLogins) {
      console.log(`    - ${cleanSingleLine(a.name)}: ${cleanSingleLine(a.instruction)}`);
    }
  }
  if (cl.requiredMcpEnvVars?.length) {
    console.log(`  ${c.yellow('Required MCP Environment Variables:')}`);
    for (const e of cl.requiredMcpEnvVars) {
      console.log(`    - ${cleanSingleLine(e.name)} (used by: ${e.servers.map(cleanSingleLine).join(', ')})`);
    }
  }
  if (cl.manualDesktopApps?.length) {
    console.log(`  ${c.yellow('Manual Installs Needed:')}`);
    for (const m of cl.manualDesktopApps) {
      console.log(`    - ${cleanSingleLine(m.name)} (${cleanSingleLine(m.kind)}): ${cleanSingleLine(m.reason)}${m.homepage ? ` — ${cleanSingleLine(m.homepage)}` : ''}`);
    }
  }
  if (cl.shellProfileNotes?.length) {
    console.log(`  ${c.gray('Shell Profile Notes:')}`);
    for (const n of cl.shellProfileNotes) {
      console.log(`    - ${cleanSingleLine(n.logicalPath)}: ${cleanSingleLine(n.note)}`);
    }
  }
}

function serializeDryRunPlan(plan) {
  return {
    source: { platform: plan.source?.platform || null, hostAlias: plan.source?.hostAlias || null },
    target: { platform: plan.target?.platform || null, isWsl: Boolean(plan.target?.isWsl) },
    selectedCategories: plan.selectedCategories,
    harnesses: plan.harnesses,
    utilities: plan.utilities,
    lsps: plan.lsps,
    apps: plan.apps,
    mcps: (plan.mcps || []).map(({ server: _s, ...rest }) => rest),
    skills: {
      customCount: plan.skills?.custom?.length || 0,
      lockCount: plan.skills?.lockEntries?.length || 0,
    },
    statuslines: plan.statuslines || [],
    files: (plan.files || []).map(({ content: _c, sha256: _h, existingSha256: _e, ...rest }) => rest),
  };
}

/**
 * CLI handler for `hm setup export <path.hmbundle|remote> [...]`.
 *
 * @param {import('../types.js').CliContext} ctx
 * @param {Record<string, any>} [opts]
 */
export async function cmdSetupExport(ctx, opts = {}) {
  const { flags, positional, jsonMode, c, signal } = ctx;
  const dryRun = isDryRun(flags);
  const redacted = flags.has('--redacted');
  if (redacted && ctx.cliPassphraseFile) {
    throw new CliError('Cannot combine `--redacted` with `--passphrase-file`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
    });
  }
  const flagOut = ctx.cliOutPath || ctx.cliSavePath;
  if (flagOut && positional[1]) {
    throw new CliError('Specify either a positional export target or `--out`/`--output`, not both.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
    });
  }
  const rawTarget = flagOut || positional[1];
  if (rawTarget === '-') {
    throw new CliError('`hm setup export` does not support writing binary/JSON bundle envelopes to stdout (`-`); specify a file path or remote.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
    });
  }
  const profRes = normalizeProfileName(ctx.cliProfile);
  if (!profRes.ok) {
    throw new CliError(profRes.error, { exitCode: 2, code: 'INVALID_OPTION' });
  }
  const catCheck = parseCloneCategoryFilter({ only: ctx.cliOnly, exclude: ctx.cliExclude });
  if (!catCheck.ok) {
    throw new CliError(catCheck.error, { exitCode: 2, code: 'INVALID_OPTION' });
  }
  const target = rawTarget || `hm-setup-${profRes.value}.hmbundle`;
  const passphrase = redacted
    ? null
    : dryRun
      ? (ctx.cliPassphraseFile || process.env.HM_SETUP_PASSPHRASE ? await resolvePassphrase(ctx, { required: false }) : 'dry-run-placeholder-key')
      : await resolvePassphrase(ctx, {
          required: true,
          confirm: true,
          promptLabel: 'Passphrase to encrypt setup bundle: ',
        });

  const cfg = loadConfigReadOnly(opts.configDir ? { configDir: opts.configDir } : {});
  const offline = isOfflineMode({ ...(flags.has('--offline') ? { offline: true } : {}), configOffline: cfg.offlineMode });

  let res;
  try {
    res = await exportSetupBundle({
      target,
      profile: profRes.value,
      hostAlias: ctx.cliHost || null,
      redacted,
      passphrase,
      only: ctx.cliOnly || null,
      exclude: ctx.cliExclude || null,
      note: ctx.cliNote || null,
      dryRun,
      offline,
      signal,
      config: cfg,
      ...opts,
    });
  } catch (err) {
    const code = err?.code || 'SETUP_EXPORT_FAILED';
    const exitCode = code === 'INVALID_OPTION' || code === 'PASSPHRASE_REQUIRED' ? 2 : 1;
    throw new CliError(err?.message || String(err), { exitCode, code });
  }

  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          command: 'setup',
          ...res,
          bundleMode: res.mode,
          mode: 'export',
        },
        null,
        2
      )
    );
    return;
  }

  const label = dryRun ? 'Dry-run setup export:' : 'Exported Gold Setup bundle:';
  console.log(c.green(`${label} ${cleanSingleLine(res.destination)}`));
  console.log(
    `  profile: ${res.profile} | mode: ${res.mode} | transport: ${res.transport} | tools: ${res.summary.harnesses + res.summary.utilities + res.summary.lsps + res.summary.apps} | files: ${res.summary.files} | excluded auth: ${res.excludedAuthFiles}`
  );
}

function printCloneResultJson(plan, result) {
  console.log(
    JSON.stringify(
      {
        schemaVersion: JSON_SCHEMA_VERSION,
        command: 'clone',
        ok: result.ok,
        ...(result.code ? { code: result.code, error: result.error } : {}),
        dryRun: false,
        profile: plan.profile,
        summary: plan.summary,
        result: {
          backupId: result.backupId,
          installedTools: result.installedTools,
          failedTools: result.failedTools,
          skills: result.skills,
          mcps: result.mcps,
          lsps: result.lsps,
          files: result.files.map(({ targetPath: _tp, ...rest }) => rest),
          statuslinePatches: result.statuslinePatches,
        },
        checklist: result.checklist,
      },
      null,
      2
    )
  );
}

/**
 * CLI handler for `hm clone <path.hmbundle|remote> [...]`.
 *
 * @param {import('../types.js').CliContext} ctx
 * @param {Record<string, any>} [opts]
 */
export async function cmdClone(ctx, opts = {}) {
  const { flags, positional, jsonMode, c, signal } = ctx;
  const target = positional[0];
  if (!target) {
    throw new CliError('Missing `<path.hmbundle|remote>` for `hm clone`.', {
      exitCode: 2,
      code: 'MISSING_ARGUMENT',
      usage: findCommandSpec('clone')?.usage,
    });
  }
  const dryRun = isDryRun(flags);
  const force = Boolean(flags.has('--force') || flags.has('-f'));
  const yesConfirmed = Boolean(flags.has('--yes') || flags.has('-y'));
  const strategy = ctx.cliStrategy === 'copy' || ctx.cliStrategy === 'link' ? ctx.cliStrategy : null;
  const canPrompt = canPromptInteractively(ctx);
  const hasDriver = typeof opts.checklistDriverFn === 'function';
  if (!dryRun && flags.has('--interactive') && !canPrompt && !hasDriver) {
    throw new CliError('`--interactive` requires an interactive TTY terminal.', {
      exitCode: 2,
      code: 'CONFIRMATION_REQUIRED',
      hint: 'Run in an interactive terminal or pass `--yes` (-y) without `--interactive`.',
    });
  }
  if (!dryRun && !yesConfirmed && (jsonMode || (!canPrompt && !hasDriver))) {
    throw new CliError(
      '`hm clone` modifies tools and configuration files and requires `--yes` (-y) in non-interactive or `--json` mode.',
      {
        exitCode: 2,
        code: 'CONFIRMATION_REQUIRED',
        hint: 'Pass `--yes` (-y) to apply without prompting, or `--dry-run` (-n) to preview.',
      }
    );
  }
  const interactive = !dryRun && !jsonMode && !yesConfirmed && (canPrompt || hasDriver);
  const catCheck = parseCloneCategoryFilter({ only: ctx.cliOnly, exclude: ctx.cliExclude });
  if (!catCheck.ok) {
    throw new CliError(catCheck.error, { exitCode: 2, code: 'INVALID_OPTION' });
  }
  const profRes = normalizeProfileName(ctx.cliProfile);
  if (!profRes.ok) {
    throw new CliError(profRes.error, { exitCode: 2, code: 'INVALID_OPTION' });
  }

  const cfg = loadConfigReadOnly(opts.configDir ? { configDir: opts.configDir } : {});
  const remote = resolveSetupRemoteTarget(target, cfg);
  if (remote.isRemote && remote.error) {
    throw new CliError(remote.error, { exitCode: 2, code: 'INVALID_OPTION' });
  }

  let rawBundle;
  try {
    if (remote.isRemote && remote.url) {
      const fetched = await fetchBundleFromGitRemote(
        { url: remote.url, displayUrl: remote.displayUrl || remote.url },
        { fromHost: ctx.cliFromHost || null, profile: profRes.value, signal, gitExe: opts.gitExe }
      );
      rawBundle = fetched.rawBundle;
    } else {
      rawBundle = readSetupBundleFile(target);
    }
  } catch (err) {
    const exitCode = err?.code === 'INVALID_OPTION' ? 2 : 1;
    throw new CliError(err?.message || String(err), { exitCode, code: err?.code || 'CLONE_READ_FAILED' });
  }

  // Peek header to know if passphrase is required before prompting
  let needsPassphrase = false;
  try {
    needsPassphrase = Boolean(JSON.parse(rawBundle)?.encrypted);
  } catch {
    needsPassphrase = false;
  }
  const envPass = process.env.HM_SETUP_PASSPHRASE;
  const suppliedPass = Boolean(ctx.cliPassphraseFile) || (typeof envPass === 'string' && envPass.length > 0);
  const passphrase = needsPassphrase || suppliedPass
    ? await resolvePassphrase(ctx, {
        required: needsPassphrase,
        confirm: false,
        promptLabel: 'Passphrase to decrypt setup bundle: ',
      })
    : null;

  let decoded;
  try {
    decoded = decodeSetupBundle(rawBundle, {
      passphrase,
      requireEncrypted: needsPassphrase || suppliedPass,
    });
  } catch (err) {
    const exitCode = err?.code === 'PASSPHRASE_REQUIRED' ? 2 : 1;
    throw new CliError(err?.message || String(err), { exitCode, code: err?.code || 'INVALID_BUNDLE' });
  }

  const offline = isOfflineMode({ ...(flags.has('--offline') ? { offline: true } : {}), configOffline: cfg.offlineMode });
  let plan = await planCloneFromBundle(decoded.payload, {
    only: ctx.cliOnly || null,
    exclude: ctx.cliExclude || null,
    force,
    offline,
    signal,
    ...opts,
  });

  if (interactive) {
    const checkRes = await runInteractiveCloneChecklist(plan, { driverFn: opts.checklistDriverFn });
    if (!checkRes.confirmed) {
      console.log(c.yellow('Clone cancelled; no changes were made.'));
      return;
    }
    plan = applyChecklistSelectionToPlan(plan, checkRes.selectedCategories);
  }

  if (dryRun) {
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            command: 'clone',
            ok: true,
            dryRun: true,
            profile: plan.profile,
            summary: plan.summary,
            plan: serializeDryRunPlan(plan),
          },
          null,
          2
        )
      );
      return;
    }
    printClonePlanSummary(plan, c, true);
    return;
  }

  const result = await applyClonePlan(plan, {
    dryRun: false,
    force,
    strategy,
    offline,
    skipDoctor: Boolean(opts.skipDoctor),
    signal,
    onProgress: (msg) => {
      if (!jsonMode && !flags.has('-q') && !flags.has('--quiet')) {
        console.log(c.gray(`  ${msg}`));
      }
    },
    createBackupFn: opts.createBackupFn,
    installToolFn: opts.installToolFn,
    verifyToolFn: opts.verifyToolFn,
    runDoctorFn: opts.runDoctorFn,
  });

  if (!result.ok && result.code === 'PRE_BACKUP_FAILED' && !Array.isArray(result.files)) {
    throw new CliError(result.error, { exitCode: 1, code: 'PRE_BACKUP_FAILED' });
  }

  if (jsonMode) {
    printCloneResultJson(plan, result);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  printClonePlanSummary(plan, c, false);
  if (result.code && result.error) {
    console.error(cErr.red(cleanSingleLine(result.error)));
  }
  printPostCloneChecklist(result, c);
  if (!result.ok) process.exitCode = 1;
}

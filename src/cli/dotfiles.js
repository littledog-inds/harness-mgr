import { c, cErr, padRight } from '../ansi.js';
import {
  getDotfilesStatus,
  exportDotfiles,
  linkDotfiles,
  unlinkDotfiles,
  syncWslDotfiles,
  collectProposedHostContents,
  loadDotfilesState,
  protectDotfilesSource,
} from '../dotfiles.js';
import {
  canPromptInteractively,
  isDryRun,
  promptConfirm,
  cleanSingleLine,
  findCommandSpec,
  CliError,
  throwMissingArgumentError,
} from './shared.js';
import { guardPreMutation } from './pre-mutation.js';
import { appendActivity } from '../activity-log.js';

function recordDotfilesActivity(sub, outcome, backupId = null, targets = []) {
  appendActivity({
    source: 'cli',
    action: 'dotfiles',
    targets,
    outcome,
    summary: `hm dotfiles ${sub}`,
    ...(backupId ? { backupId } : {}),
  });
}

async function runDotfilesProtect(ctx, sourceDir, { dryRun, jsonMode, flags }) {
  if (!sourceDir) {
    throwMissingArgumentError(
      {
        name: 'dotfiles',
        usage: 'hm dotfiles protect --source <dir> [--hook] [--dry-run|-n] [--yes|-y] [--json]',
        examples: ['hm dotfiles protect --source ~/src/agent-dotfiles --dry-run', 'hm dotfiles protect --source ~/src/agent-dotfiles --hook --yes'],
      },
      'Missing required dotfiles source directory (`--source <dir>`) for `hm dotfiles protect`.'
    );
  }
  const hook = flags.has('--hook');
  if (!dryRun) {
    const ok = await confirmMutation(
      ctx,
      `Write a protective .gitignore block${hook ? ' and a git pre-commit hook' : ''} into "${cleanSingleLine(sourceDir)}"? [y/N]: `,
      `hm dotfiles protect --source ${cleanSingleLine(sourceDir)}${hook ? ' --hook' : ''}`
    );
    if (!ok) {
      console.log(c.gray('Cancelled.'));
      return;
    }
  }
  const res = protectDotfilesSource(sourceDir, { dryRun, hook });
  if (!res.ok) {
    if (!dryRun) recordDotfilesActivity('protect', 'failed', null, [sourceDir]);
    reportDotfilesError(res, 1);
    return;
  }
  if (!dryRun) recordDotfilesActivity('protect', 'ok', null, [sourceDir]);
  if (jsonMode) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  console.log(res.dryRun ? c.cyan('Dry run — would protect the dotfiles source:') : c.green('Protected the dotfiles source:'));
  for (const a of res.actions) {
    console.log(`  [${a.action}] ${cleanSingleLine(a.kind)} ${cleanSingleLine(a.path)}`);
  }
}

const DOTFILES_USAGE_LINE =
  'hm dotfiles <status|link|unlink|export|protect> [--source <dir>] [--repo <dir>] [--wsl [--scan]] [--fail-on-secrets] [--hook] [--dry-run|-n] [--yes|-y] [--json]';
const DOTFILES_DEFAULT_EXAMPLES = [
  'hm dotfiles status --source ~/src/agent-dotfiles',
  'hm dotfiles export --source ~/src/agent-dotfiles --dry-run',
  'hm dotfiles link --source ~/src/agent-dotfiles --yes',
];

/**
 * @param {string} message
 * @param {{ usage?: string, examples?: string[] }} [opts]
 */
function failUsage(message, { usage = DOTFILES_USAGE_LINE, examples = DOTFILES_DEFAULT_EXAMPLES } = {}) {
  throw new CliError(message, {
    exitCode: 2,
    code: 'INVALID_ARG',
    usage,
    examples,
    hint: "Run 'hm dotfiles --help' for details.",
  });
}

/**
 * @param {Record<string, any>} result
 * @param {number} [fallbackCode]
 */
function reportDotfilesError(result, fallbackCode = 1) {
  const msg = cleanSingleLine(result?.error || 'Dotfiles operation failed');
  const exitCode = result?.code === 'EINVAL' ? 2 : fallbackCode;
  const hintParts = [];
  if (result?.backupSnapshotId) {
    hintParts.push(`Pre-mutation backup available: ${cleanSingleLine(result.backupSnapshotId)}`);
  }
  const warnings = Array.isArray(result?.synced)
    ? result.synced.filter((s) => s?.warning).map((s) => ({ distro: s.distro, repoKey: s.repoKey, warning: s.warning, ...(s.asidePath ? { asidePath: s.asidePath } : {}) }))
    : [];
  throw new CliError(msg, {
    exitCode,
    code: result?.code || null,
    hint: hintParts.length > 0 ? hintParts.join(' ') : null,
    details: {
      code: result?.code || null,
      ...(result?.sourceDir ? { sourceDir: result.sourceDir } : {}),
      ...(result?.backupSnapshotId ? { backupSnapshotId: result.backupSnapshotId } : {}),
      ...(Array.isArray(result?.errors) && result.errors.length > 0 ? { errors: result.errors } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
    },
  });
}

/**
 * @param {string} status
 * @returns {string}
 */
function formatStatusBadge(status) {
  if (status === 'linked' || status === 'in-sync') return c.green(status);
  if (status === 'secret-content') return c.red(status);
  if (status === 'drifted' || status === 'different' || status === 'conflict' || status === 'broken-link') {
    return c.yellow(status);
  }
  return c.gray(cleanSingleLine(status || 'unknown'));
}

/**
 * @param {any} ctx
 * @param {string} sub
 * @param {string | null} sourceDir
 * @returns {string | null}
 */
function resolveSourceArg(ctx, sub, sourceDir) {
  if (typeof sourceDir === 'string' && sourceDir.trim()) return sourceDir.trim();
  const envDir = typeof process.env.HM_DOTFILES_DIR === 'string' ? process.env.HM_DOTFILES_DIR.trim() : '';
  if (envDir) return envDir;
  if (sub === 'status' || sub === 'unlink') {
    const state = loadDotfilesState();
    if (state.sourceDir) return state.sourceDir;
  }
  return null;
}

/**
 * Require `--yes` or interactive confirmation before mutating disk targets.
 *
 * @param {any} ctx
 * @param {string} promptText
 * @param {string} retryCmd
 * @returns {Promise<boolean>}
 */
async function confirmMutation(ctx, promptText, retryCmd) {
  const { flags } = ctx;
  const autoYes = flags.has('--yes') || flags.has('-y');
  if (autoYes) return true;
  const jsonMode = flags.has('--json');
  const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));
  if (jsonMode || !canPromptInteractively(ctx)) {
    const reason = noInputFlag
      ? 'Interactive input disabled (`--no-input`)'
      : jsonMode
        ? 'Cannot prompt in --json mode'
        : 'Non-interactive terminal detected';
    throw new CliError(
      `${reason}; re-run with \`${retryCmd} --yes\` (-y) to confirm or \`--dry-run\` (-n) to preview.`,
      {
        exitCode: 2,
        code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
        hint: `Pass --yes (-y) to confirm non-interactively, or --dry-run (-n) to preview.`,
      }
    );
  }
  return await promptConfirm(promptText, {
    input: ctx?.stdin || process.stdin,
    output: ctx?.stderr || process.stderr,
    signal: ctx?.signal || null,
  });
}

/**
 * `hm dotfiles export`. Files that the export overwrites in the export folder are backed up first;
 * a failed backup warns and the export continues, like other non-destructive changes (#644).
 * @param {any} ctx
 * @param {string} destDir
 * @param {boolean} dryRun
 * @param {typeof exportDotfiles} [run] the exporter (a test seam)
 */
export async function exportWithBackup(ctx, destDir, dryRun, run = exportDotfiles) {
  if (dryRun) return run(destDir, { dryRun });
  // The plan names each existing file the export would replace (never a whole directory) and its
  // manifest, with their hashes. A missing target needs no backup.
  const overwritePlan = new Map();
  const plan = run(destDir, { dryRun: true, overwritePlan });
  // Nothing to export: stop here, so no second scan can find (and write over) files nothing backed up.
  if (!plan.ok || plan.exported.length === 0) return plan.ok ? { ...plan, dryRun: false } : plan;
  const targets = [...overwritePlan.keys()];
  const backupSnapshotId = targets.length > 0
    ? await guardPreMutation(ctx, 'dotfiles-export', targets, { extraAllowedRoots: [plan.destDir], filesOnly: true })
    : null;
  // The real run replaces only what the plan, and so the backup, saw; any other change stops it.
  const res = run(destDir, { dryRun, overwritePlan });
  return backupSnapshotId && res && typeof res === 'object' ? { ...res, backupSnapshotId } : res;
}

/**
 * CLI handler for `hm dotfiles <status|link|unlink|export|protect>`.
 *
 * @param {any} ctx
 */
export async function cmdDotfiles(ctx) {
  const { flags, positional } = ctx;
  const sub = positional[0]?.toLowerCase() || '';
  const jsonMode = flags.has('--json');
  const dryRun = isDryRun(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const wslFlag = flags.has('--wsl');
  const scanFlag = flags.has('--scan');

  if (!sub) {
    throwMissingArgumentError(findCommandSpec('dotfiles'), 'Missing required dotfiles subcommand.');
  }

  if (positional.length > 2) {
    failUsage(`Too many positional arguments for \`hm dotfiles ${cleanSingleLine(sub)}\`.`);
  }

  if (scanFlag && !wslFlag) {
    failUsage('Option `--scan` requires `--wsl` for `hm dotfiles`.');
  }
  if (wslFlag && sub !== 'status' && sub !== 'link') {
    failUsage(`Option \`--wsl\` is only supported for \`hm dotfiles status\` and \`hm dotfiles link\`.`);
  }
  if (dryRun && sub === 'status') {
    failUsage('Option `--dry-run`/`-n` is not supported for read-only `hm dotfiles status`.');
  }
  if (autoYes && sub === 'status') {
    failUsage('Option `--yes`/`-y` is not supported for read-only `hm dotfiles status`.');
  }
  if (flags.has('--fail-on-secrets') && sub !== 'status') {
    failUsage('Option `--fail-on-secrets` is only supported for `hm dotfiles status`.');
  }
  if (flags.has('--hook') && sub !== 'protect') {
    failUsage('Option `--hook` is only supported for `hm dotfiles protect`.');
  }

  const explicitSource =
    typeof ctx.cliSourceDir === 'string' && ctx.cliSourceDir.trim()
      ? ctx.cliSourceDir.trim()
      : typeof positional[1] === 'string' && positional[1].trim()
        ? positional[1].trim()
        : null;
  const sourceDir = resolveSourceArg(ctx, sub, explicitSource);

  if (sub === 'status') {
    const res = await getDotfilesStatus({
      sourceDir,
      wsl: wslFlag,
      scan: scanFlag,
      signal: ctx.signal || null,
      ...(ctx.wslAdapter ? { wslAdapter: ctx.wslAdapter } : {}),
    });
    if (!res.ok) {
      reportDotfilesError(res, 1);
      return;
    }
    const secretCount = Array.isArray(res.secretContent) ? res.secretContent.length : 0;
    if (secretCount > 0) {
      // stderr in every mode: a pre-commit hook or a `--json` consumer still sees the warning.
      console.error(
        cErr.red(
          `Warning: ${secretCount} file(s) in the dotfiles source hold plaintext secrets. Do not commit them: ` +
            `${res.secretContent.slice(0, 5).map((f) => cleanSingleLine(f.relPath)).join(', ')}${secretCount > 5 ? ', ...' : ''}`
        )
      );
      console.error(
        cErr.yellow(
          'Move each secret to an environment variable reference, or run `hm dotfiles protect --source <dir> --hook` to block such commits.'
        )
      );
      if (flags.has('--fail-on-secrets')) process.exitCode = 1;
    }
    if (jsonMode) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(`\n${c.bold(c.cyan('Agent Dotfiles Status'))}`);
    if (res.sourceDir) {
      console.log(`  Source:   ${cleanSingleLine(res.sourceDir)}`);
    } else {
      console.log(`  Source:   ${c.gray('(none configured — pass --source <dir>)')}`);
    }
    console.log(
      `  Summary:  ${res.summary.linked} linked, ${res.summary.drifted} drifted, ` +
        `${res.summary.missingTarget} missing, ${res.summary.conflict} conflict, ${res.summary.excluded} excluded` +
        (res.summary.secretContent ? `, ${c.red(`${res.summary.secretContent} secret-content`)}` : '')
    );
    if (res.items.length > 0) {
      console.log('');
      for (const item of res.items) {
        const methodStr = item.method ? c.gray(`[${item.method}]`) : c.gray('[-]');
        const driftStr = item.driftKind ? ` ${c.yellow(`(${item.driftKind})`)}` : '';
        console.log(
          `  ${padRight(formatStatusBadge(item.status), 16)} ${padRight(methodStr, 12)} ${cleanSingleLine(item.repoKey)}${driftStr}`
        );
      }
    }
    if (res.excluded.length > 0) {
      console.log(`\n${c.bold(`Excluded (${res.excluded.length}):`)}`);
      for (const ex of res.excluded) {
        console.log(`  ${padRight(c.yellow(cleanSingleLine(ex.reason)), 18)} ${cleanSingleLine(ex.relPath || ex.path)}`);
      }
    }
    if (res.wsl) {
      console.log(`\n${c.bold(c.cyan('WSL Dotfiles Parity'))}`);
      if (!res.wsl.available) {
        console.log(`  ${c.gray(cleanSingleLine(res.wsl.reason || 'WSL unavailable'))}`);
      } else if (res.wsl.distros.length === 0) {
        console.log(`  ${c.gray('No WSL distros found.')}`);
      } else {
        for (const d of res.wsl.distros) {
          if (!d.scanned) {
            const why =
              d.skippedReason === 'probe-failed'
                ? c.yellow(`${d.state} (probe failed: ${cleanSingleLine(d.error || 'unknown error')})`)
                : c.gray(`${d.state} (skipped — pass --scan to wake)`);
            console.log(`  ${padRight(c.cyan(d.distro), 18)} ${why}`);
            continue;
          }
          console.log(
            `  ${padRight(c.cyan(d.distro), 18)} ${d.summary.inSync} in-sync, ${d.summary.different} different, ` +
              `${d.summary.hostOnly} host-only, ${d.summary.wslOnly} wsl-only`
          );
          for (const ent of d.entries) {
            if (ent.status === 'in-sync') continue;
            console.log(`    ${padRight(formatStatusBadge(ent.status), 14)} ${cleanSingleLine(ent.repoKey)}`);
            if (Array.isArray(ent.diffLines) && ent.diffLines.length > 0) {
              for (const line of ent.diffLines.slice(0, 20)) {
                console.log(`      ${line}`);
              }
            }
          }
        }
      }
    }
    console.log('');
    return;
  }

  if (sub === 'export') {
    if (!sourceDir) {
      throwMissingArgumentError(
        {
          name: 'dotfiles',
          usage: 'hm dotfiles export --source <dir> [--dry-run|-n] [--yes|-y] [--json]',
          examples: ['hm dotfiles export --source ~/src/agent-dotfiles --dry-run', 'hm dotfiles export --source ~/src/agent-dotfiles --yes'],
        },
        'Missing required destination directory (`--source <dir>`) for `hm dotfiles export`.'
      );
    }
    if (!dryRun) {
      const ok = await confirmMutation(
        ctx,
        `Export allowlisted, secret-redacted agent dotfiles to "${cleanSingleLine(sourceDir)}"? [y/N]: `,
        `hm dotfiles export --source ${cleanSingleLine(sourceDir)}`
      );
      if (!ok) {
        console.log(c.gray('Cancelled.'));
        return;
      }
    }
    const res = await exportWithBackup(ctx, sourceDir, dryRun);
    if (!res.ok) {
      if (!dryRun) recordDotfilesActivity('export', 'failed', res.backupSnapshotId || null, [sourceDir]);
      reportDotfilesError(res, 1);
      return;
    }
    if (!dryRun) recordDotfilesActivity('export', 'ok', res.backupSnapshotId || null, [sourceDir]);
    if (jsonMode) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (res.dryRun) {
      console.log(c.cyan(`Dry run — would export ${res.exported.length} allowlisted dotfile item(s) to ${cleanSingleLine(res.destDir)}:`));
      for (const item of res.exported) {
        const red = item.redacted ? c.yellow(' [redacted]') : '';
        console.log(`  [${item.action}] ${cleanSingleLine(item.repoKey)}${red}`);
      }
      if (res.skipped.length > 0) {
        console.log(`  Skipped/excluded: ${c.gray(`${res.skipped.length} protected/non-allowlisted item(s)`)}`);
      }
      return;
    }
    console.log(c.green(`Exported ${res.exported.length} secret-safe dotfile item(s) to ${cleanSingleLine(res.destDir)}.`));
    const redactedCount = res.exported.filter((e) => e.redacted).length;
    if (redactedCount > 0) {
      console.log(`  Redacted secrets/paths in ${redactedCount} file(s).`);
    }
    if (res.skipped.length > 0) {
      console.log(`  Excluded: ${c.gray(`${res.skipped.length} protected/non-allowlisted item(s)`)}`);
    }
    return;
  }

  if (sub === 'link') {
    if (!sourceDir && !wslFlag) {
      throwMissingArgumentError(
        {
          name: 'dotfiles',
          usage: 'hm dotfiles link --source <dir> [--wsl [--scan]] [--dry-run|-n] [--yes|-y] [--json]',
          examples: ['hm dotfiles link --source ~/src/agent-dotfiles --dry-run', 'hm dotfiles link --source ~/src/agent-dotfiles --yes'],
        },
        'Missing required dotfiles source directory (`--source <dir>`) for `hm dotfiles link`.'
      );
    }

    if (!dryRun) {
      // Name every destination that is written: the host paths, and with `--wsl` the WSL home directories.
      const wslLabel = scanFlag
        ? 'the home directory (~) of every WSL distro (--scan starts stopped distros)'
        : 'the home directory (~) of each running WSL distro';
      const targetLabel = !sourceDir
        ? `the host into ${wslLabel}`
        : `"${cleanSingleLine(sourceDir)}" into host harness paths${wslFlag ? `, then from the host into ${wslLabel}` : ''}`;
      const retry = sourceDir
        ? `hm dotfiles link --source ${cleanSingleLine(sourceDir)}${wslFlag ? ' --wsl' : ''}`
        : 'hm dotfiles link --wsl';
      const ok = await confirmMutation(
        ctx,
        `Link/sync secret-safe dotfiles from ${targetLabel}? (${
          wslFlag ? 'Replaced files are backed up first, WSL files inside the distro' : 'A pre-mutation backup will be created first'
        }) [y/N]: `,
        retry
      );
      if (!ok) {
        console.log(c.gray('Cancelled.'));
        return;
      }
    }

    const hostRes = sourceDir ? linkDotfiles(sourceDir, { dryRun }) : null;
    if (hostRes && !hostRes.ok) {
      if (!dryRun) recordDotfilesActivity('link', 'failed', hostRes.backupSnapshotId || null, sourceDir ? [sourceDir] : []);
      reportDotfilesError(hostRes, 1);
      return;
    }

    const wslRes = wslFlag
      ? await syncWslDotfiles({
          dryRun,
          scan: scanFlag,
          signal: ctx.signal || null,
          // Injectable WSL adapter (tests); undefined in normal CLI runs.
          ...(ctx.wslAdapter ? { wslAdapter: ctx.wslAdapter } : {}),
          // A dry-run link has not changed the host yet: plan the WSL sync against the contents the link would produce.
          ...(dryRun && hostRes ? { proposedHostFiles: collectProposedHostContents(hostRes) } : {}),
        })
      : null;
    if (wslRes && !wslRes.ok && !hostRes) {
      if (!dryRun) recordDotfilesActivity('link', 'failed', null, ['wsl']);
      if (!jsonMode) for (const item of wslRes.synced || []) if (item.warning) console.error(cErr.yellow(`  Warning (${cleanSingleLine(item.distro)}): ${cleanSingleLine(item.warning)}`));
      reportDotfilesError(wslRes, 1);
      return;
    }

    // Host link done but WSL sync failed: keep the host result, report a partial failure, exit non-zero.
    const wslFailed = Boolean(hostRes && wslRes && !wslRes.ok);
    if (!dryRun && (hostRes || wslRes)) {
      const linkTargets = [...(sourceDir ? [sourceDir] : []), ...(wslRes ? ['wsl'] : [])];
      recordDotfilesActivity('link', wslFailed ? 'failed' : 'ok', hostRes?.backupSnapshotId || null, linkTargets);
    }
    const combined = hostRes
      ? {
          ...hostRes,
          ...(wslRes ? { wsl: wslRes } : {}),
          ...(wslFailed
            ? {
                ok: false,
                code: 'PARTIAL_FAILURE',
                error: `Host dotfiles ${dryRun ? 'link preview succeeded' : 'were linked'}, but the WSL sync failed: ${wslRes?.error || 'unknown error'}`,
              }
            : {}),
        }
      : wslRes;
    if (wslFailed) process.exitCode = 1;

    if (jsonMode) {
      console.log(JSON.stringify(combined, null, 2));
      return;
    }

    if (hostRes) {
      if (hostRes.dryRun) {
        console.log(c.cyan(`Dry run — would link ${hostRes.linked.length} dotfile item(s) (${hostRes.unchanged.length} already linked):`));
        for (const item of hostRes.linked) {
          console.log(`  [${item.action}] ${cleanSingleLine(item.repoKey)} -> ${cleanSingleLine(item.targetPath)}`);
        }
      } else {
        console.log(
          c.green(
            `Linked ${hostRes.linked.length} dotfile item(s) (${hostRes.unchanged.length} unchanged, ${hostRes.excluded.length} excluded).`
          )
        );
        for (const item of hostRes.linked) {
          const fb = item.fallbackReason ? c.yellow(` (fallback: ${item.fallbackReason})`) : '';
          console.log(`  [${item.method}] ${cleanSingleLine(item.repoKey)} -> ${cleanSingleLine(item.targetPath)}${fb}`);
          if (item.warning) console.error(cErr.yellow(`  Warning: ${cleanSingleLine(item.warning)}`));
        }
        if (hostRes.backupSnapshotId) {
          console.log(`  Pre-mutation backup: ${c.cyan(hostRes.backupSnapshotId)}`);
        }
      }
    }

    if (wslRes) {
      if (wslRes.dryRun) {
        console.log(c.cyan(`Dry run — would sync ${wslRes.synced.length} dotfile(s) to WSL.`));
      } else {
        console.log(c.green(`Synced ${wslRes.synced.length} dotfile(s) to WSL.`));
        for (const bk of wslRes.wslBackups || []) console.log(`  WSL backup of original (${cleanSingleLine(bk.distro)}): ${c.cyan(cleanSingleLine(bk.backupPath))}`);
        for (const item of wslRes.synced || []) if (item.warning) console.error(cErr.yellow(`  Warning (${cleanSingleLine(item.distro)}): ${cleanSingleLine(item.warning)}`));
      }
      for (const sk of wslRes.skipped || []) {
        console.log(`  ${c.yellow('skipped')} ${cleanSingleLine(sk.distro)}:~/${cleanSingleLine(sk.wslRel)} (${cleanSingleLine(sk.reason)})`);
      }
      if (wslFailed) {
        for (const err of wslRes.errors || []) {
          console.error(cErr.red(`  WSL sync failed (${cleanSingleLine(err.distro)}): ${cleanSingleLine(err.error)}`));
        }
        console.error(cErr.red(cleanSingleLine(combined.error)));
      }
    }
    return;
  }

  if (sub === 'protect') {
    await runDotfilesProtect(ctx, sourceDir, { dryRun, jsonMode, flags });
    return;
  }

  if (sub === 'unlink') {
    if (!dryRun) {
      const ok = await confirmMutation(
        ctx,
        `Unlink hm-managed agent dotfiles${sourceDir ? ` from "${cleanSingleLine(sourceDir)}"` : ''}? (A pre-mutation backup will be created first) [y/N]: `,
        `hm dotfiles unlink${sourceDir ? ` --source ${cleanSingleLine(sourceDir)}` : ''}`
      );
      if (!ok) {
        console.log(c.gray('Cancelled.'));
        return;
      }
    }
    const res = unlinkDotfiles({ sourceDir, dryRun });
    if (!res.ok) {
      if (!dryRun) recordDotfilesActivity('unlink', 'failed', res.backupSnapshotId || null, sourceDir ? [sourceDir] : []);
      reportDotfilesError(res, 1);
      return;
    }
    if (!dryRun) recordDotfilesActivity('unlink', 'ok', res.backupSnapshotId || null, sourceDir ? [sourceDir] : []);
    if (jsonMode) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (res.dryRun) {
      console.log(c.cyan(`Dry run — would unlink ${res.unlinked.length} managed dotfile item(s) (${res.skipped.length} skipped):`));
      for (const item of res.unlinked) {
        console.log(`  [unlink:${item.method}] ${cleanSingleLine(item.repoKey)} (${cleanSingleLine(item.targetPath)})`);
      }
      return;
    }
    console.log(c.green(`Unlinked ${res.unlinked.length} managed dotfile item(s) (${res.skipped.length} skipped).`));
    if (res.backupSnapshotId) {
      console.log(`  Pre-mutation backup: ${c.cyan(res.backupSnapshotId)}`);
    }
    return;
  }

  failUsage(`Unknown dotfiles subcommand "${cleanSingleLine(sub)}".`);
}

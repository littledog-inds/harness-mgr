import fs from 'node:fs';
import { PATH_HYGIENE_TRIGGER, refusePathFileRestore } from '../backup-path-hygiene.js';
import { runPathHygieneRestore } from './backup-path-hygiene.js';
import { asciiVerbatim, c, cErr, padRight, visibleLength } from '../ansi.js';
import { formatBytes } from '../updater.js';
import {
  createBackupSnapshot,
  getBackupSnapshot,
  listBackupSnapshots,
  restoreBackupSnapshot,
  deleteBackupSnapshot,
  pruneBackupStore,
  exportBackupSnapshot,
  importBackupSnapshot,
  resolveBackupSnapshotRef,
} from '../backup.js';
import { formatLocalBackupTime } from '../backup-time.js';
import {
  formatCliTriggerBadge,
  formatDryRunActionTag,
  runBackupPinCommand,
  runBackupRollback,
  runUndoCommand,
} from './backup-undo.js';
import {
  cleanRedactedSingleLine,
  redactBackupDiffText,
  redactBackupJsonPath,
  resolveCliSnapshotId,
  runBackupDiff,
  runBackupLog,
  runBackupShow,
} from './backup-explorer.js';
import {
  canPromptInteractively,
  isDryRun,
  promptConfirm,
  cleanSingleLine,
  findCommandSpec,
  CliError,
  throwMissingArgumentError,
  withCliActivity,
} from './shared.js';
import { isQuietMode } from './plain.js';
import { findPendingLegacyBackupDir } from './safety.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { verifyBackupStore } from '../backup-verify.js';
import { runBackupAutoCommand } from './backup-auto.js';
import { runBackupPullCommand, runBackupPushCommand, runBackupRebaseRestoreCommand, runBackupRemoteCommand } from './backup-remote.js';
import { loadConfigStrict } from '../config.js';
import { collectRedactedBackupAuditItems, validateBackupExportDest } from '../backup-export-audit.js';
import {
  auditRedactedItems,
  formatLeakAuditWarning,
  isLeakAuditOptedIn,
  maskAuditKeyInLabel,
  resolveLeakAuditApiKey,
  sanitizeLeakAuditForMachineOutput,
} from '../leak-audit.js';

function resolveValidatedBackupCwd(flags, cliCwd) {
  if (!flags.has('--cwd')) return null;
  const trimmed = typeof cliCwd === 'string' ? cliCwd.trim() : '';
  if (!trimmed || isRemoteOrWslUncPath(trimmed)) {
    throw new CliError(
      `Invalid \`--cwd\` path "${cleanSingleLine(cliCwd || '')}": ${trimmed ? 'remote/UNC/WSL paths are disallowed' : 'directory does not exist'}.`,
      {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Pass an existing local project directory to `--cwd`.',
      }
    );
  }
  const localRes = resolveLocalPathSafe(trimmed, { rejectProtectedAuth: false });
  if (!localRes.ok || !localRes.path || !localRes.isDirectory) {
    throw new CliError(`Invalid \`--cwd\` path "${cleanSingleLine(cliCwd || '')}": directory does not exist.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass an existing local project directory to `--cwd`.',
    });
  }
  // Canonicalize like createBackupSnapshot does: on Windows `realpathSync.native` expands 8.3 short names
  // (`RUNNER~1` -> `runneradmin`) so `--cwd` matches snapshot entries recorded with long paths.
  try {
    return fs.realpathSync.native(localRes.path);
  } catch {
    return localRes.path;
  }
}

const BACKUP_USAGE_LINE = 'hm backup <create|list|show|log|diff|restore|rollback|pin|unpin|delete|prune|verify|export|import|auto|remote|push|pull> [args...]';
const BACKUP_DEFAULT_EXAMPLES = ['hm backup create --note "before edit"', 'hm backup list'];

function failUsage(_ctx, message, { usage = BACKUP_USAGE_LINE, examples = BACKUP_DEFAULT_EXAMPLES } = {}) {
  throw new CliError(message, {
    exitCode: 2,
    code: 'INVALID_ARG',
    usage,
    examples,
    hint: "Run 'hm backup --help' for details.",
  });
}

function throwMissingBackupArg(usage, examples, message) {
  throwMissingArgumentError({ name: 'backup', usage, examples }, message);
}

function reportError(_ctx, result, fallbackCode = 1, { journal = true } = {}) {
  const msg = cleanRedactedSingleLine(result?.error || 'Backup operation failed');
  const exitCode =
    (result?.code === 'EINVAL' && result?.reason !== 'windows-reserved-device-name') || result?.code === 'EAMBIGUOUS'
      ? 2
      : fallbackCode;
  const hintParts = [];
  if (Array.isArray(result?.restored) && result.restored.length > 0) {
    hintParts.push(
      `Partially restored ${result.restored.length} file(s) before failing${result.failedPath ? ` at ${asciiVerbatim(cleanRedactedSingleLine(result.failedPath))}` : ''}.`
    );
  }
  if (Array.isArray(result?.removed) && result.removed.length > 0) {
    hintParts.push(`Removed ${result.removed.length} extra file(s) before failing.`);
  }
  if (result?.preRestoreSnapshotId) {
    hintParts.push(`Pre-restore safety snapshot available: ${cleanRedactedSingleLine(result.preRestoreSnapshotId)}`);
  }
  throw new CliError(msg, {
    exitCode,
    code: result?.code || null,
    hint: hintParts.length > 0 ? hintParts.join(' ') : null,
    journal,
    details: {
      code: result?.code || null,
      ...(result?.failedPath ? { failedPath: redactBackupJsonPath(result.failedPath).path } : {}),
      ...(Array.isArray(result?.restored)
        ? {
            restored: result.restored.map((r) =>
              typeof r === 'string'
                ? redactBackupJsonPath(r).path
                : r && typeof r === 'object'
                  ? { ...r, ...(r.path ? { path: redactBackupJsonPath(r.path).path } : {}) }
                  : r
            ),
          }
        : {}),
      ...(Array.isArray(result?.removed)
        ? {
            removed: result.removed.map((r) =>
              typeof r === 'string'
                ? redactBackupJsonPath(r).path
                : r && typeof r === 'object'
                  ? { ...r, ...(r.path ? { path: redactBackupJsonPath(r.path).path } : {}) }
                  : r
            ),
          }
        : {}),
      ...(result?.preRestoreSnapshotId
        ? { preRestoreSnapshotId: result.preRestoreSnapshotId, preRestoreBackupId: result.preRestoreSnapshotId }
        : {}),
      ...(Array.isArray(result?.matches)
        ? {
            matches: result.matches.map((m) =>
              typeof m === 'string'
                ? redactBackupJsonPath(m).path
                : m && typeof m === 'object'
                  ? { ...m, ...(m.path ? { path: redactBackupJsonPath(m.path).path } : {}) }
                  : m
            ),
          }
        : {}),
      ...(Array.isArray(result?.scanErrors) && result.scanErrors.length > 0
        ? {
            scanErrors: result.scanErrors.map((e) =>
              typeof e === 'string'
                ? redactBackupDiffText(e)
                : e && typeof e === 'object'
                  ? {
                      ...e,
                      ...(e.path ? { path: redactBackupDiffText(e.path) } : {}),
                      ...(e.error ? { error: redactBackupDiffText(e.error) } : {}),
                    }
                  : e
            ),
          }
        : {}),
      ...(result?.warning ? { warning: cleanRedactedSingleLine(result.warning) } : {}),
    },
  });
}

/** Top-level `hm undo` handler (alias for `hm backup rollback`, #645). */
export async function cmdUndo(ctx) {
  return runUndoCommand(ctx, { resolveCwd: resolveValidatedBackupCwd, reportError });
}

/**
 * @param {any} ctx
 * @param {{ env?: Record<string, string | undefined>, apiKey?: string, offline?: boolean, configOffline?: boolean, fetchImpl?: typeof fetch, prompt?: Function, auditLeak?: Function, backupOpts?: Record<string, any> }} [deps]
 * @feature backup-store
 * @boundary Dispatches CLI backup create, list, show, diff, restore, rollback, pin, unpin, delete, prune, verify, export, and import operations with confirmation and dry-run guards.
 */
export async function cmdBackup(ctx, deps = {}) {
  if (ctx?.flags?.has('--wsl')) return (await import('../wsl-bridge.js')).runWslBridgeCommand('backup', ctx, deps);
  const sub = ctx.positional[0]?.toLowerCase() || '';
  if (ctx.flags.has('--repair') && sub !== 'verify') {
    failUsage(ctx, `Option \`--repair\` is only supported for \`hm backup verify\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  }
  if (sub === 'verify') {
    if (!ctx.flags.has('--repair')) return runBackupVerify(ctx);
    return withCliActivity(ctx, { action: 'backup', targets: [], summary: 'hm backup verify --repair' }, () => runBackupVerify(ctx));
  }
  const action =
    sub === 'restore' || sub === 'rollback'
      ? 'restore'
      : sub === 'create' || sub === 'auto' || sub === 'delete' || sub === 'rm' || sub === 'prune' || sub === 'import' || sub === 'pin' || sub === 'unpin' || sub === 'push'
        ? 'backup'
        : null;
  if (!action) return runBackupCommand(ctx, deps);
  const snapshotId = sub === 'create' || sub === 'auto' || sub === 'prune' || sub === 'import' ? null : ctx.positional[1];
  return withCliActivity(
    ctx,
    { action, targets: snapshotId ? [snapshotId] : [], summary: `hm backup ${sub}` },
    () => runBackupCommand(ctx, deps)
  );
}

const VERIFY_USAGE = 'hm backup verify [--repair] [--json]';
const VERIFY_EXAMPLES = ['hm backup verify', 'hm backup verify --repair'];

/** `hm backup verify [--repair]` (#644): check manifests and blob hashes; quarantine unreadable manifests. */
async function runBackupVerify(ctx) {
  const { flags, positional } = ctx;
  if (positional.length > 1) failUsage(ctx, 'Unexpected positional argument(s) for `hm backup verify`.', { usage: VERIFY_USAGE, examples: VERIFY_EXAMPLES });
  const backupSpecFlags = findCommandSpec('backup')?.allowedFlags || [];
  const extra = backupSpecFlags.find((f) => f !== '--repair' && f !== '--json' && flags.has(f));
  if (extra) failUsage(ctx, `Option \`${extra}\` is not supported for \`hm backup verify\`.`, { usage: VERIFY_USAGE, examples: VERIFY_EXAMPLES });
  const repair = flags.has('--repair');
  const res = verifyBackupStore({ repair });
  if (!res.ok) {
    reportError(ctx, res, 1);
    return;
  }
  if (!res.healthy) process.exitCode = 1;
  if (flags.has('--json')) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
    return;
  }
  const quiet = isQuietMode(ctx);
  const safe = (v) => asciiVerbatim(cleanSingleLine(v));
  for (const m of res.corruptManifests) {
    const fate = m.quarantinedTo ? ` -> quarantined to ${safe(m.quarantinedTo)}` : m.repairError ? ` (repair failed: ${safe(m.repairError)})` : m.unsupported ? ' (written by a newer hm; left in place, upgrade hm to read it)' : m.oversized ? ' (too large to check; left in place)' : m.transient ? ' (read error; left in place, fix its permissions)' : '';
    console.error(cErr.yellow(`Unreadable manifest ${safe(m.file)}: ${safe(m.error)}${fate}`));
  }
  /** @type {Array<[string, import('../backup-verify.js').BadBlob[]]>} */
  const badBlobs = [['Missing', res.missingBlobs], ['Corrupt', res.corruptBlobs]];
  for (const [label, list] of badBlobs) {
    for (const b of list) console.error(cErr.yellow(`${b.transient ? 'Unreadable' : label} blob ${b.sha256.slice(0, 12)} used by snapshot(s) ${b.snapshots.map(safe).join(', ')}: ${safe(b.error)}`));
  }
  if (res.healthy) {
    if (!quiet) console.log(c.green(`Backup store OK: ${res.checkedSnapshots} snapshot(s), ${res.checkedBlobs} blob(s) checked${res.quarantined.length ? `; quarantined ${res.quarantined.length} unreadable manifest(s)` : ''}.`));
    return;
  }
  const quarantinable = res.corruptManifests.filter((m) => !m.quarantinedTo && !m.transient && !m.unsupported && !m.oversized).length;
  const keptActive = res.corruptManifests.filter((m) => !m.quarantinedTo && (m.transient || m.unsupported || m.oversized)).length;
  if (quarantinable > 0 && !repair) {
    if (keptActive > 0) {
      console.error(`Run \`hm backup verify --repair\` to quarantine ${quarantinable} malformed manifest(s) (${keptActive} newer-schema, oversized, or unreadable manifest(s) will be left in place and keep prune/GC blocked).`);
    } else {
      console.error('Run `hm backup verify --repair` to move unreadable manifests into the quarantine folder so prune and GC run again.');
    }
  }
  if (res.missingBlobs.length + res.corruptBlobs.filter((b) => !b.transient).length > 0) console.error('Snapshots that need a missing or corrupt blob cannot be restored in full; remove them with `hm backup delete <id>`.');
  if (res.corruptBlobs.some((b) => b.transient) || res.corruptManifests.some((m) => m.transient && !m.unsupported && !m.oversized)) console.error('Unreadable files may be intact: fix their permissions in the backup store, then run `hm backup verify` again.');
}

function resolveBackupAuditOfflinePolicy(deps, backupOpts, env) {
  if (deps.configOffline !== undefined) return { skip: false, configOffline: deps.configOffline };
  const strictCfg = loadConfigStrict(backupOpts.configDir ? { configDir: backupOpts.configDir } : undefined);
  if (strictCfg !== null) return { skip: false, configOffline: strictCfg.offlineMode };
  if (isLeakAuditOptedIn({ env, apiKey: deps.apiKey, offline: deps.offline, configOffline: false })) {
    console.error(
      cErr.yellow(
        'Warning: opt-in Jev leak audit skipped because config.json could not be read to verify offline policy; relying on deterministic redaction.'
      )
    );
  }
  return { skip: true, configOffline: true };
}

function executeBackupExport(id, destDir, opts, reportExportError) {
  try {
    const res = exportBackupSnapshot(id, destDir, opts);
    if (!res.ok) {
      reportExportError(res);
      return null;
    }
    return res;
  } catch (err) {
    reportExportError({
      ok: false,
      code: /** @type {any} */ (err)?.code || 'EIO',
      error: /** @type {any} */ (err)?.message || String(err),
      ...(/** @type {any} */ (err)?.path ? { path: String(/** @type {any} */ (err).path) } : {}),
    });
    return null;
  }
}

async function runBackupExport(ctx, deps = {}) {
  const { flags, positional } = ctx;
  const jsonMode = flags.has('--json');
  const quiet = isQuietMode(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));
  if (positional.length > 3) {
    failUsage(ctx, 'Too many arguments for `hm backup export <id> <dir>`. Quote paths containing spaces.');
    return;
  }
  const id = positional[1];
  const destDir = positional[2];
  if (!id || !destDir) {
    throwMissingBackupArg(
      'hm backup export <id> <dir> [--redact] [--yes|-y] [--json]',
      ['hm backup export <id> ./backup-export', 'hm backup list'],
      !id
        ? 'Missing required snapshot <id> and destination <dir> for `hm backup export <id> <dir>`.'
        : 'Missing required destination <dir> for `hm backup export <id> <dir>`.'
    );
  }
  const redact = flags.has('--redact');
  const backupOpts = deps.backupOpts && typeof deps.backupOpts === 'object' ? deps.backupOpts : {};
  let leakAudit = null;
  const env = deps.env || process.env;
  const auditApiKey = resolveLeakAuditApiKey({ apiKey: deps.apiKey, env });
  let auditedRedactedExport = false;
  let expectedManifestDigest = '';
  let expectedDestPin = null;
  const interactiveReview = !jsonMode && !noInputFlag && canPromptInteractively(ctx);
  const maskKeyInStr = (v) => {
    if (typeof v !== 'string' || auditApiKey.length < 4) return v;
    const checked = maskAuditKeyInLabel(v, auditApiKey);
    return checked.hasKey ? checked.masked : v;
  };
  const reportExportError = (errRes) => {
    const safeErrRes =
      auditApiKey.length >= 4
        ? {
            ...errRes,
            ...(errRes.error ? { error: maskKeyInStr(errRes.error) } : {}),
            ...(errRes.failedPath ? { failedPath: maskKeyInStr(errRes.failedPath) } : {}),
            ...(errRes.corruptedPath ? { corruptedPath: maskKeyInStr(errRes.corruptedPath) } : {}),
            ...(errRes.path ? { path: maskKeyInStr(errRes.path) } : {}),
          }
        : errRes;
    reportError(ctx, safeErrRes, 1);
  };
  if (redact) {
    const policy = resolveBackupAuditOfflinePolicy(deps, backupOpts, env);
    if (!policy.skip && isLeakAuditOptedIn({ env, apiKey: deps.apiKey, offline: deps.offline, configOffline: policy.configOffline })) {
      const { configOffline } = policy;
      auditedRedactedExport = true;
      const destCheck = validateBackupExportDest(destDir, backupOpts);
      if (destCheck.ok === false) {
        reportExportError(destCheck);
        return;
      }
      expectedDestPin = destCheck.pinnedDest;
      const prepared = collectRedactedBackupAuditItems(id, { ...backupOpts, destDir, apiKey: auditApiKey });
      if (prepared.ok === false) {
        reportExportError(prepared);
        return;
      }
      expectedManifestDigest = prepared.manifestDigest;
      if (prepared.items.length > 0 || prepared.localFindings.length > 0) {
        const auditFn = typeof deps.auditLeak === 'function' ? deps.auditLeak : auditRedactedItems;
        const rawAudit = await auditFn(prepared.items, {
          context: 'backup_export',
          env,
          apiKey: deps.apiKey,
          offline: deps.offline,
          configOffline,
          preTruncated: prepared.truncated,
          preLocalFindings: prepared.localFindings,
          uninspectedScope: 'filenames and manifest paths were kept local and outside the content audit',
          fetchImpl: deps.fetchImpl,
          signal: ctx.signal || null,
        });
        if (ctx.signal?.aborted || rawAudit?.reason === 'aborted') {
          throw new CliError('Backup export cancelled.', { exitCode: 130, code: 'CANCELLED' });
        }
        // Remap opaque outbound file IDs back to masked local paths ONLY for interactive human review;
        // retain opaque IDs in machine-readable/non-interactive findings and stderr warnings.
        const machineAudit = rawAudit ? sanitizeLeakAuditForMachineOutput(rawAudit) : null;
        const remappedFindings = Array.isArray(rawAudit?.findings)
          ? rawAudit.findings.map((f) => ({
              ...f,
              source: prepared.sourceLabels?.[f.source] || f.source,
            }))
          : [];
        const interactiveAudit = rawAudit ? { ...rawAudit, findings: remappedFindings } : null;
        leakAudit = interactiveReview ? interactiveAudit : machineAudit;
        const warningText = formatLeakAuditWarning(leakAudit, { includeSnippet: interactiveReview });
        if (leakAudit && warningText) leakAudit.warning = warningText;
        if (warningText) console.error(cErr.yellow(warningText));
        if (leakAudit && leakAudit.status === 'ok' && leakAudit.findings.length > 0 && !autoYes) {
          if (!interactiveReview) {
            throw new CliError(
              `Opt-in leak audit flagged ${leakAudit.findings.length} potential leak line${leakAudit.findings.length === 1 ? '' : 's'} in the redacted export; confirmation is required before writing files.`,
              {
                exitCode: 2,
                code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
                hint: 'Review the flagged lines above and re-run with --yes (-y) to confirm export.',
                details: { leakAudit: machineAudit },
              }
            );
          }
          const prompt = typeof deps.prompt === 'function' ? deps.prompt : promptConfirm;
          const ok = await prompt('Potential leaks were flagged above. Export redacted bundle anyway? [y/N]: ', {
            input: ctx?.stdin || process.stdin,
            output: ctx?.stderr || process.stderr,
            signal: ctx?.signal || null,
          });
          if (!ok) {
            if (!quiet) console.log(c.gray('Cancelled.'));
            return;
          }
        }
      } else if (Object.keys(prepared.sourceLabels || {}).length > 0) {
        console.error(
          cErr.yellow(
            'Warning: opt-in Jev leak audit had no non-trivial file lines to check (filenames and manifest paths were kept local and outside the content audit); inspect exported paths before sharing.'
          )
        );
      }
    }
  }
  if (ctx.signal?.aborted) {
    throw new CliError('Backup export cancelled.', { exitCode: 130, code: 'CANCELLED' });
  }
  const res = executeBackupExport(
    id,
    destDir,
    {
      ...backupOpts,
      redact,
      requireEmptyDest: auditedRedactedExport,
      ...(expectedManifestDigest ? { expectedManifestDigest } : {}),
      ...(expectedDestPin ? { expectedDestPin } : {}),
    },
    reportExportError
  );
  if (!res) return;
  // The plaintext warning goes to stderr in every mode, so `--json` and `--quiet` runs still see it.
  if (res.warning) console.error(cErr.yellow(`Warning: ${cleanSingleLine(res.warning)}`));
  if (jsonMode) {
    const safeRes =
      auditApiKey.length >= 4
        ? {
            ...res,
            destDir: maskKeyInStr(res.destDir),
            manifestPath: maskKeyInStr(res.manifestPath),
            exported: Array.isArray(res.exported)
              ? res.exported.map((item) => ({
                  ...item,
                  originalPath: maskKeyInStr(item.originalPath),
                  exportedPath: maskKeyInStr(item.exportedPath),
                }))
              : res.exported,
            skipped: Array.isArray(res.skipped)
              ? res.skipped.map((item) => ({ ...item, path: maskKeyInStr(item.path) }))
              : res.skipped,
          }
        : res;
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          ...safeRes,
          ...(leakAudit && leakAudit.status !== 'skipped'
            ? { leakAudit: sanitizeLeakAuditForMachineOutput(leakAudit) }
            : {}),
        },
        null,
        2
      )
    );
    return;
  }
  if (!quiet) {
    const kind = res.redacted ? 'redacted' : 'unredacted';
    console.log(
      c.green(
        `Exported ${res.exported.length} ${kind} file(s) from snapshot ${res.snapshotId} to ${asciiVerbatim(cleanSingleLine(maskKeyInStr(res.destDir)))}.`
      )
    );
    if (res.skipped.length > 0) {
      console.log(c.gray(`  Skipped ${res.skipped.length} item(s) (symlinks, or files that cannot be redacted safely).`));
    }
  }
}

async function runBackupCommand(ctx, deps = {}) {
  const { flags, positional } = ctx;
  const sub = positional[0]?.toLowerCase() || '';
  const jsonMode = flags.has('--json');
  const quiet = isQuietMode(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const dryRun = isDryRun(ctx);
  const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));

  if (!sub) {
    throwMissingArgumentError(findCommandSpec('backup'), 'Missing required backup subcommand.');
  }

  // Strictly reject flags on subcommands that do not support them (Finding #7)
  if (dryRun && sub !== 'restore' && sub !== 'rollback') return failUsage(ctx, `Option \`--dry-run\`/\`-n\` is only supported for \`hm backup restore\` and \`hm backup rollback\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if ((flags.has('--force') || flags.has('-f')) && sub !== 'auto' && sub !== 'remote') {
    const f = flags.has('--force') ? '--force' : '-f';
    return failUsage(ctx, `Option \`${f}\` is only supported for \`hm backup auto\` and \`hm backup remote add\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  }
  if (flags.has('--include-manual') && sub !== 'prune') return failUsage(ctx, `Option \`--include-manual\` is only supported for \`hm backup prune\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--note') && sub !== 'create') return failUsage(ctx, `Option \`--note\` is only supported for \`hm backup create\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--cwd') && sub !== 'diff' && sub !== 'restore' && sub !== 'rollback') return failUsage(ctx, `Option \`--cwd\` is only supported for \`hm backup diff\`, \`hm backup restore\`, and \`hm backup rollback\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--redact') && sub !== 'export') return failUsage(ctx, `Option \`--redact\` is only supported for \`hm backup export\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (autoYes && sub !== 'restore' && sub !== 'rollback' && sub !== 'delete' && sub !== 'rm' && sub !== 'remote' && !(sub === 'export' && flags.has('--redact'))) {
    return failUsage(
      ctx,
      `Option \`--yes\`/\`-y\` is only supported for \`hm backup restore\`, \`hm backup rollback\`, \`hm backup delete\`, \`hm backup remote\`, and \`hm backup export --redact\`.`
    );
  }
  const rollbackFlag = ['--action', '--path'].find((f) => flags.has(f));
  if (rollbackFlag && sub !== 'rollback') return failUsage(ctx, `Option \`${rollbackFlag}\` is only supported for \`hm backup rollback\` / \`hm undo\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--harness') && sub !== 'rollback' && sub !== 'log') return failUsage(ctx, `Option \`--harness\` is only supported for \`hm backup rollback\` and \`hm backup log\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if ((flags.has('--stat') || flags.has('--live')) && sub !== 'diff') {
    const f = flags.has('--stat') ? '--stat' : '--live';
    return failUsage(ctx, `Option \`${f}\` is only supported for \`hm backup diff\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  }
  if (flags.has('--changed') && sub !== 'show') return failUsage(ctx, `Option \`--changed\` is only supported for \`hm backup show\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--exact') && sub !== 'restore') return failUsage(ctx, `Option \`--exact\` is only supported for \`hm backup restore\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--rebase') && sub !== 'restore') return failUsage(ctx, `Option \`--rebase\` is only supported for \`hm backup restore\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--allow-redacted') && sub !== 'restore') return failUsage(ctx, `Option \`--allow-redacted\` is only supported for \`hm backup restore\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--plaintext') && sub !== 'remote') return failUsage(ctx, `Option \`--plaintext\` is only supported for \`hm backup remote\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--shared-lock') && sub !== 'remote') return failUsage(ctx, `Option \`--shared-lock\` is only supported for \`hm backup remote\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--gc') && sub !== 'push') return failUsage(ctx, `Option \`--gc\` is only supported for \`hm backup push\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--grace-days') && sub !== 'remote' && sub !== 'push') return failUsage(ctx, `Option \`--grace-days\` is only supported for \`hm backup remote\` and \`hm backup push\`.`);
  if (flags.has('--machine') && sub !== 'pull') return failUsage(ctx, `Option \`--machine\` is only supported for \`hm backup pull\`.`);
  if (flags.has('--snapshot') && sub !== 'push') return failUsage(ctx, `Option \`--snapshot\` is only supported for \`hm backup push\`.`);
  const remoteAuthFlag = ['--passphrase-file', '--key-file', '--recovery-key-file', '--rclone-path'].find((f) => flags.has(f));
  if (remoteAuthFlag && sub !== 'remote' && sub !== 'push' && sub !== 'pull') return failUsage(ctx, `Option \`${remoteAuthFlag}\` is only supported for \`hm backup remote\`, \`push\`, and \`pull\`.`);
  if ((flags.has('--trigger') || flags.has('--limit')) && sub !== 'log') {
    const f = flags.has('--trigger') ? '--trigger' : '--limit';
    return failUsage(ctx, `Option \`${f}\` is only supported for \`hm backup log\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  }

  if (sub === 'remote') return runBackupRemoteCommand(ctx, { failUsage, reportError });
  if (sub === 'push') return runBackupPushCommand(ctx, { failUsage, reportError });
  if (sub === 'pull') return runBackupPullCommand(ctx, { failUsage, reportError });

  if (sub === 'auto') {
    return runBackupAutoCommand(ctx, { failUsage, reportError });
  }
  if (sub === 'rollback') {
    if (positional.length > 2) return failUsage(ctx, 'Too many arguments for `hm backup rollback [ref]`.');
    const hasExplicitRef = positional.length >= 2;
    return runBackupRollback(ctx, { aliasCommand: 'hm backup rollback', hasExplicitRef, ref: hasExplicitRef ? positional[1] : null, resolveCwd: resolveValidatedBackupCwd, reportError });
  }
  if (sub === 'pin' || sub === 'unpin') {
    return runBackupPinCommand(ctx, sub === 'pin', { reportError, failUsage, throwMissingBackupArg });
  }

  if (sub === 'create') {
    if (positional.length > 1) {
      failUsage(ctx, 'Unexpected positional argument(s) for `hm backup create`.');
      return;
    }
    const note = typeof ctx.cliNote === 'string' ? ctx.cliNote : '';
    const res = createBackupSnapshot({ trigger: 'manual', note });
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    ctx.activity?.set?.({ targets: [res.snapshot.id], backupId: res.snapshot.id });
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            ok: true,
            snapshot: res.snapshot,
            storeDir: res.storeDir,
            deduplicatedCount: res.deduplicatedCount,
            newBlobCount: res.newBlobCount,
            totalRawBytes: res.totalRawBytes,
            ...(res.retentionWarning ? { retentionWarning: res.retentionWarning } : {}),
          },
          null,
          2
        )
      );
      return;
    }
    const snap = res.snapshot;
    if (!quiet) {
      console.log(
        `${c.green('Created backup snapshot')} ${c.bold(c.cyan(snap.id))} ` +
          `(${snap.entries.length} file(s), ${formatBytes(res.totalRawBytes)}, ${res.newBlobCount} new / ${res.deduplicatedCount} deduplicated blob(s))`
      );
      if (snap.note) {
        console.log(`  Note:    ${cleanSingleLine(snap.note)}`);
      }
      if (snap.skipped.length > 0) {
        console.log(`  Skipped: ${c.gray(`${snap.skipped.length} item(s) (run \`hm backup show ${snap.id}\` for details)`)}`);
      }
    } else if (snap.skipped.length > 0) {
      console.error(
        cErr.yellow(
          `Warning: backup snapshot ${cleanSingleLine(snap.id)} skipped ${snap.skipped.length} item(s) (run \`hm backup show ${cleanSingleLine(snap.id)}\` for details).`
        )
      );
    }
    if (res.retentionWarning) {
      console.error(cErr.yellow(`  Warning: backup saved, but retention prune failed: ${cleanSingleLine(res.retentionWarning)}`));
    }
    return;
  }

  if (sub === 'list' || sub === 'ls') {
    if (positional.length > 1) {
      failUsage(ctx, 'Unexpected positional argument(s) for `hm backup list`.');
      return;
    }
    const res = listBackupSnapshots();
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    const scanErrors = Array.isArray(res.scanErrors) ? res.scanErrors : [];
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res, scanErrors }, null, 2));
      return;
    }
    const blobErrors = Array.isArray(res.blobScanErrors) ? res.blobScanErrors : [];
    if (blobErrors.length > 0) {
      console.error(
        cErr.yellow(
          `Warning: ${blobErrors.length} blob scan error(s); the store size is incomplete (first: ${cleanSingleLine(`${blobErrors[0]?.code || ''} ${blobErrors[0]?.path || ''}`.trim() || 'unknown error')}).`
        )
      );
    }
    if (res.snapshots.length === 0) {
      if (scanErrors.length > 0) {
        throw new CliError(
          `Backup store contains ${scanErrors.length} unreadable/corrupt snapshot manifest(s) (first: ${cleanSingleLine(scanErrors[0]?.error || scanErrors[0]?.path || 'unknown error')}).`,
          { exitCode: 1, code: 'CORRUPT_STORE' }
        );
      }
      console.log(c.gray('No backup snapshots found. Run `hm backup create` to create one.'));
      return;
    }
    console.log(
      `\n${c.bold(c.cyan(`Backup Snapshots (${res.snapshots.length})`))}  ` +
        `${c.gray(`Store: ${formatBytes(res.totalBlobBytes)} compressed (${res.blobCount} blobs)`)}\n`
    );
    const listRows = res.snapshots.map((s) => ({
      s,
      timeStr: cleanSingleLine(formatLocalBackupTime(s.createdAt)),
      trigBadge: formatCliTriggerBadge(s.trigger, false),
    }));
    const timeColW = Math.max(24, ...listRows.map((r) => visibleLength(r.timeStr)));
    const trigColW = Math.max(20, ...listRows.map((r) => visibleLength(r.trigBadge)));
    for (const { s, timeStr, trigBadge } of listRows) {
      const pinnedStr = s.pinned === true ? ` ${c.green('[pinned]')}` : '';
      const noteStr = s.note ? `  ${c.gray(cleanSingleLine(s.note))}` : '';
      console.log(
        `  ${padRight(c.cyan(s.id), 28)} ${padRight(c.gray(timeStr), timeColW)} ${padRight(trigBadge, trigColW)}${pinnedStr} ` +
          `${padRight(`${s.entryCount} file(s)`, 12)} ${padRight(formatBytes(s.totalSizeBytes), 10)}${noteStr}`
      );
    }
    if (scanErrors.length > 0) {
      console.error(
        cErr.yellow(
          `Warning: ${scanErrors.length} unreadable/corrupt snapshot manifest(s) skipped (first: ${cleanSingleLine(scanErrors[0]?.error || scanErrors[0]?.path || 'unknown error')}).`
        )
      );
    }
    console.log('');
    return;
  }

  if (sub === 'log') {
    runBackupLog(ctx, { failUsage, reportError });
    return;
  }

  if (sub === 'show') {
    runBackupShow(ctx, { failUsage, throwMissingBackupArg, reportError, formatTriggerBadge: formatCliTriggerBadge });
    return;
  }

  if (sub === 'diff') {
    runBackupDiff(ctx, { failUsage, throwMissingBackupArg, reportError, resolveValidatedBackupCwd });
    return;
  }

  if (sub === 'restore') {
    if (positional.length > 3) return failUsage(ctx, 'Too many arguments for `hm backup restore <id> [path]`. Quote paths containing spaces.');
    const rawRef = positional[1];
    const hasTargetArg = positional.length >= 3;
    const rawTarget = hasTargetArg ? String(positional[2] ?? '') : null;
    const exactMode = flags.has('--exact');
    if (!rawRef) {
      throwMissingBackupArg(
        'hm backup restore <ref> [path] [--exact] [--rebase] [--dry-run|-n] [--yes|-y] [--json]',
        ['hm backup restore <id> --dry-run', 'hm backup restore <id> --exact --dry-run', 'hm backup restore <id> --yes'],
        'Missing required snapshot <id> for `hm backup restore <id> [path]`.'
      );
    }
    const legacyStore = dryRun ? findPendingLegacyBackupDir() : null;
    if (flags.has('--rebase')) {
      if (hasTargetArg) failUsage(ctx, '`--rebase` restores a full snapshot and does not take a `[path]` argument.');
      if (exactMode) failUsage(ctx, '`--rebase` cannot be combined with `--exact`.');
      return runBackupRebaseRestoreCommand(ctx, { reportError, projectCwd: resolveValidatedBackupCwd(flags, ctx.cliCwd), rawRef, backupDir: legacyStore });
    }
    if (hasTargetArg && !rawTarget.trim()) return failUsage(ctx, 'Target [path] for `hm backup restore <id> [path]` cannot be empty or whitespace.');
    const storeOpts = legacyStore ? { backupDir: legacyStore } : {};
    const resolvedRef = resolveCliSnapshotId(rawRef, legacyStore ? listBackupSnapshots(storeOpts) : null, storeOpts);
    const targetPath = hasTargetArg ? rawTarget : null;
    let resolvedId = resolvedRef.ok ? resolvedRef.id : rawRef;
    const snapshot = getBackupSnapshot(resolvedId, storeOpts).snapshot;
    if (snapshot?.trigger === PATH_HYGIENE_TRIGGER) {
      if (hasTargetArg || exactMode || flags.has('--cwd')) return reportError(ctx, refusePathFileRestore());
      return runPathHygieneRestore(ctx, snapshot, legacyStore);
    }
    if (!dryRun && !autoYes) {
      if (jsonMode || !canPromptInteractively(ctx)) {
        const scopeHint = targetPath ? ` (target scope: "${asciiVerbatim(cleanSingleLine(targetPath))}")` : '';
        const reason = noInputFlag ? 'Interactive input disabled (`--no-input`)' : jsonMode ? 'Cannot prompt in --json mode' : 'Non-interactive terminal detected';
        throw new CliError(
          `${reason}; re-run your restore command with \`--yes\` (-y) to confirm or \`--dry-run\` (-n) to preview${scopeHint}.`,
          { exitCode: 2, code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED', hint: `Pass --yes (-y) to confirm non-interactively, or --dry-run (-n) to preview${scopeHint}.` }
        );
      }
      if (!resolvedRef.ok) {
        const refRes = resolveBackupSnapshotRef(rawRef);
        if (!refRes.ok) return reportError(ctx, refRes, 1);
        resolvedId = refRes.id;
      }
      const targetDesc = targetPath ? `"${asciiVerbatim(cleanSingleLine(targetPath))}" from snapshot ${cleanSingleLine(resolvedId)}` : `all files from snapshot ${cleanSingleLine(resolvedId)}`;
      const exactNote = exactMode ? ' and remove files added after the snapshot in captured directory groups' : '';
      const ok = await promptConfirm(`Restore ${targetDesc}${exactNote}? (A pre-restore safety snapshot will be created first) [y/N]: `, { input: ctx?.stdin || process.stdin, output: ctx?.stderr || process.stderr, signal: ctx?.signal || null });
      if (!ok) {
        ctx.activity?.set({ outcome: 'cancelled' });
        if (!quiet) console.log(c.gray('Cancelled.'));
        return;
      }
    }

    const projectCwd = resolveValidatedBackupCwd(flags, ctx.cliCwd);
    const res = restoreBackupSnapshot(resolvedId, {
      ...(legacyStore ? { backupDir: legacyStore } : {}),
      ...(hasTargetArg ? { targetPath } : {}),
      ...(projectCwd ? { extraAllowedRoots: [projectCwd] } : {}),
      exact: exactMode,
      dryRun,
    });
    if (!dryRun && res.preRestoreSnapshotId) {
      ctx.activity?.set?.({
        targets: [res.snapshotId || resolvedId],
        backupId: res.preRestoreSnapshotId,
      });
    }
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    if (!res.dryRun) {
      ctx.activity?.set?.({ targets: [res.snapshotId], backupId: res.preRestoreSnapshotId || res.snapshotId });
    }
    if (jsonMode) {
      console.log(
        JSON.stringify(
          { schemaVersion: JSON_SCHEMA_VERSION, ...res, skipped: Array.isArray(res.skipped) ? res.skipped : [] },
          null,
          2
        )
      );
      return;
    }
    if (res.dryRun) {
      if (!quiet) {
        const changedCount = res.restored.filter((item) => item.action !== 'unchanged').length;
        const unchangedCount = res.restored.length - changedCount;
        const detail = unchangedCount > 0 ? ` (${changedCount} changed, ${unchangedCount} unchanged)` : '';
        const remCount = Array.isArray(res.removed) ? res.removed.length : 0;
        const remPart = remCount > 0 ? ` and remove ${remCount} extra file(s)` : '';
        console.log(c.cyan(`Dry run — would restore ${res.restored.length} file(s)${remPart} from snapshot ${res.snapshotId}${detail}:`));
        const links = new Set(res.restored.map((item) => item.detachLink).filter(Boolean));
        for (const link of links) console.log(`  ${c.yellow('[detach link]')} ${asciiVerbatim(cleanSingleLine(link))}`);
        for (const item of res.restored) {
          console.log(`  ${formatDryRunActionTag(item.action)} ${asciiVerbatim(cleanSingleLine(item.path))} (${formatBytes(item.sizeBytes)})`);
        }
        for (const item of Array.isArray(res.removed) ? res.removed : []) {
          console.log(`  [${item.action}] ${asciiVerbatim(cleanSingleLine(item.path))} (${formatBytes(item.sizeBytes)})`);
        }
      }
      return;
    }
    if (!quiet) {
      const remCount = Array.isArray(res.removed) ? res.removed.length : 0;
      const remPart = remCount > 0 ? ` and removed ${remCount} extra file(s)` : '';
      console.log(c.green(`Restored ${res.restored.length} file(s)${remPart} from snapshot ${res.snapshotId}.`));
      if (res.preRestoreSnapshotId) {
        console.log(`  Pre-restore backup: ${c.cyan(res.preRestoreSnapshotId)}`);
      }
    }
    if (res.retentionWarning) {
      console.error(cErr.yellow(`  Warning: restore succeeded, but retention prune reported a problem: ${cleanSingleLine(res.retentionWarning)}`));
    }
    return;
  }

  if (sub === 'delete' || sub === 'rm') {
    if (positional.length > 2) {
      failUsage(ctx, 'Too many arguments for `hm backup delete <id>`.');
      return;
    }
    const id = positional[1];
    if (!id) {
      throwMissingBackupArg(
        'hm backup delete <id> [--yes|-y] [--json]',
        ['hm backup delete <id> --yes', 'hm backup list'],
        'Missing required snapshot <id> for `hm backup delete <id>`.'
      );
    }
    let deleteTargetId = id;
    if (!autoYes) {
      if (jsonMode || !canPromptInteractively(ctx)) {
        const reason = noInputFlag ? 'Interactive input disabled (`--no-input`)' : jsonMode ? 'Cannot prompt in --json mode' : 'Non-interactive terminal detected';
        throw new CliError(`${reason}; re-run with \`hm backup delete ${cleanSingleLine(id)} --yes\` (-y) to confirm.`, {
          exitCode: 2, code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED', hint: `Pass --yes (-y): run 'hm backup delete ${cleanSingleLine(id)} --yes' to confirm.`,
        });
      }
      const refRes = resolveBackupSnapshotRef(id);
      if (!refRes.ok) return reportError(ctx, refRes, 1);
      deleteTargetId = refRes.id;
      const ok = await promptConfirm(`Permanently delete backup snapshot ${cleanSingleLine(deleteTargetId)}? [y/N]: `, { input: ctx?.stdin || process.stdin, output: ctx?.stderr || process.stderr, signal: ctx?.signal || null });
      if (!ok) {
        ctx.activity?.set({ outcome: 'cancelled' });
        if (!quiet) console.log(c.gray('Cancelled.'));
        return;
      }
    }
    const res = deleteBackupSnapshot(deleteTargetId);
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (res.warning) console.error(cErr.yellow(`Warning: ${cleanSingleLine(res.warning)}`));
    if (res.gcSkipped) {
      if (quiet) {
        console.error(
          cErr.yellow(
            `Warning: deleted snapshot ${cleanSingleLine(res.id)}, but blob GC was skipped due to unreadable manifest(s) in store; run \`hm backup verify --repair\`.`
          )
        );
      } else {
        console.log(c.yellow(`Deleted snapshot ${res.id} (blob GC skipped due to unreadable manifest(s) in store; run \`hm backup verify --repair\`).`));
      }
    } else if (!quiet) {
      console.log(
        c.green(
          `Deleted snapshot ${res.id} (reclaimed ${res.removedBlobs} unreferenced blob(s), ${formatBytes(res.freedBytes)}).`
        )
      );
    }
    return;
  }

  if (sub === 'prune') {
    if (positional.length > 1) {
      failUsage(ctx, 'Unexpected positional argument(s) for `hm backup prune`.');
      return;
    }
    const res = pruneBackupStore({ includeManual: flags.has('--include-manual') });
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (res.warning) console.error(cErr.yellow(`Warning: ${cleanSingleLine(res.warning)}`));
    if (!quiet) {
      console.log(
        c.green(
          `Pruned ${res.prunedSnapshots.length} snapshot(s) and ${res.removedBlobs} unreferenced blob(s) ` +
            `(freed ${formatBytes(res.freedBytes)}; ${res.remainingSnapshots} snapshot(s), ${formatBytes(res.totalBlobBytes)} remaining).`
        )
      );
    }
    return;
  }

  if (sub === 'export') {
    await runBackupExport(ctx, deps);
    return;
  }

  if (sub === 'import') {
    if (positional.length > 2) {
      failUsage(ctx, 'Too many arguments for `hm backup import <dir>`. Quote paths containing spaces.');
      return;
    }
    const srcDir = positional[1];
    if (!srcDir) {
      throwMissingBackupArg(
        'hm backup import <dir> [--json]',
        ['hm backup import ./backup-export', 'hm backup list'],
        'Missing required export directory <dir> for `hm backup import <dir>`.'
      );
    }
    const res = importBackupSnapshot(srcDir);
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    ctx.activity?.set?.({ targets: [res.snapshotId], backupId: res.snapshotId });
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (!quiet) {
      console.log(c.green(`Imported ${res.imported.length} file(s) as snapshot ${res.snapshotId}. No live file was changed.`));
      if (res.skipped.length > 0) {
        console.log(c.gray(`  Skipped ${res.skipped.length} item(s) (symlinks or protected auth files).`));
      }
      console.log(`  Preview: hm backup diff ${res.snapshotId}`);
      console.log(`  Restore: hm backup restore ${res.snapshotId} --dry-run`);
    }
    return;
  }

  failUsage(ctx, `Unknown backup subcommand "${cleanSingleLine(sub)}".`);
}

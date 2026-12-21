import { HM_WINGET_UPGRADE_HINT } from '../app-version.js';
import { warningFields } from '../knowledge-consumers.js';
/**
 * Dry-run and check preview builders and formatters for `hm update` (#935).
 * Produces structured JSON and human-readable update plans without executing any updater.
 */
import { asciiVerbatim, asciiVerbatimData, c } from '../ansi.js';
import { CliError, cleanSingleLine } from './shared.js';

/**
 * Quote a single command argument for human display when it contains spaces or shell characters.
 *
 * @param {string} arg
 * @returns {string}
 */
function quotePreviewArg(arg) {
  const s = String(arg ?? '');
  if (!s) return '""';
  if (/[\s"'`$\\;&|<>()[\]{}*?~]/.test(s)) {
    return `'${s.replace(/'/g, "'\\''")}'`;
  }
  return s;
}

/**
 * Format an update target's executable command string, or `null` when the target is manual-only.
 *
 * @param {Record<string, any> | null | undefined} action
 * @returns {string | null}
 */
export function formatUpdateCommand(action) {
  if (!action || typeof action !== 'object' || !action.cmd) return null;
  if (typeof action.label === 'string' && action.label.trim()) {
    return cleanSingleLine(action.label);
  }
  const parts = [String(action.cmd), ...(Array.isArray(action.args) ? action.args.map((a) => quotePreviewArg(String(a))) : [])];
  return cleanSingleLine(parts.join(' '));
}

/**
 * Build a planned auto-update record from a scanned target.
 *
 * @param {Record<string, any>} target
 * @returns {Record<string, any>}
 */
function toPlannedRecord(target) {
  return {
    ...warningFields(target),
    id: target.id,
    kind: target.kind || 'harness',
    name: target.name || target.id,
    currentVersion: target.installedVersion ?? null,
    installedVersion: target.installedVersion ?? null,
    latestVersion: target.latestVersion ?? null,
    updateStatus: target.updateStatus || 'outdated',
    command: formatUpdateCommand(target.updateAction),
    cmd: target.updateAction?.cmd || null,
    args: Array.isArray(target.updateAction?.args) ? [...target.updateAction.args] : [],
    ...(target.updateAction?.note ? { note: target.updateAction.note } : {}),
    ...(target.pinnedVersion ? { pinnedVersion: target.pinnedVersion } : {}),
    ...(target.ignored ? { ignored: true } : {}),
  };
}

/**
 * Build a manual-update record from a scanned target.
 *
 * @param {Record<string, any>} target
 * @returns {Record<string, any>}
 */
function toManualRecord(target) {
  return {
    ...warningFields(target),
    id: target.id,
    kind: target.kind || 'harness',
    name: target.name || target.id,
    currentVersion: target.installedVersion ?? null,
    installedVersion: target.installedVersion ?? null,
    latestVersion: target.latestVersion ?? null,
    updateStatus: target.updateStatus || 'outdated',
    command: null,
    label: target.updateAction?.label || 'Manual update required',
    ...(target.updateAction?.note ? { note: target.updateAction.note } : {}),
  };
}

/**
 * Classify why an installed item was not scheduled for update under `--all`.
 *
 * @param {Record<string, any>} item
 * @returns {'ignored' | 'pinned' | 'deduplicated' | 'up-to-date' | 'managed' | 'unknown'}
 */
function classifySkippedReason(item) {
  if (item.ignored) return 'ignored';
  if (item.pinnedVersion) return 'pinned';
  if (item.updateStatus === 'outdated' && item.updateAction?.cmd) return 'deduplicated';
  if (item.updateStatus === 'up-to-date' || item.updateStatus === 'ahead') return 'up-to-date';
  if (item.updateStatus === 'managed') return 'managed';
  return 'unknown';
}

/**
 * Build the preview payload for `hm update --all --dry-run` / `hm update --all --check`.
 *
 * @param {{
 *   installed: Array<Record<string, any>>,
 *   extras: Array<Record<string, any>>,
 *   plannedTargets: Array<Record<string, any>>,
 *   manualTargets: Array<Record<string, any>>,
 *   failedKinds: string[],
 *   checkOnly?: boolean,
 * }} opts
 */
export function buildAllUpdatePreview({ installed, extras, plannedTargets, manualTargets, failedKinds, checkOnly = false }) {
  const plannedSet = new Set(plannedTargets);
  const manualSet = new Set(manualTargets);
  const planned = plannedTargets.map(toPlannedRecord);
  const manual = manualTargets.map(toManualRecord);
  const skipped = [];
  for (const item of [...installed, ...extras]) {
    if (plannedSet.has(item) || manualSet.has(item)) continue;
    const reason = classifySkippedReason(item);
    skipped.push({
      ...warningFields(item),
      id: item.id,
      kind: item.kind || 'harness',
      name: item.name || item.id,
      currentVersion: item.installedVersion ?? null,
      installedVersion: item.installedVersion ?? null,
      latestVersion: item.latestVersion ?? null,
      updateStatus: item.updateStatus || 'unknown',
      reason,
      ...(item.pinnedVersion ? { pinnedVersion: item.pinnedVersion } : {}),
    });
  }
  const scanFields = failedKinds.length > 0 ? { incomplete: true, failedKinds } : {};
  return {
    ok: failedKinds.length === 0,
    dryRun: true,
    checkOnly: Boolean(checkOnly),
    scope: 'all',
    ...scanFields,
    planned,
    manualTargets: manual,
    skipped,
    results: [],
  };
}

/**
 * Build the preview payload for `hm update <id> --dry-run` / `hm update <id> --check`.
 *
 * @param {Record<string, any>} target
 * @param {{ checkOnly?: boolean }} [opts]
 */
export function buildSingleUpdatePreview(target, { checkOnly = false } = {}) {
  const command = formatUpdateCommand(target.updateAction);
  const hasCmd = Boolean(target.updateAction?.cmd);
  const status = target.updateStatus || 'unknown';
  const isUpToDate = status === 'up-to-date' || status === 'ahead';
  const planned = [];
  const manualTargets = [];
  const skipped = [];

  if (!hasCmd) {
    manualTargets.push(toManualRecord(target));
  } else {
    // Explicit `hm update <id>` always runs the target's update command even when up-to-date, pinned, or ignored.
    planned.push({
      ...toPlannedRecord(target),
      ...(isUpToDate ? { alreadyUpToDate: true } : {}),
    });
  }

  return {
    ok: true,
    dryRun: true,
    checkOnly: Boolean(checkOnly),
    scope: 'target',
    id: target.id,
    kind: target.kind || 'harness',
    name: target.name || target.id,
    currentVersion: target.installedVersion ?? null,
    installedVersion: target.installedVersion ?? null,
    latestVersion: target.latestVersion ?? null,
    updateStatus: status,
    ...(isUpToDate ? { alreadyUpToDate: true } : {}),
    command,
    cmd: target.updateAction?.cmd || null,
    args: Array.isArray(target.updateAction?.args) ? [...target.updateAction.args] : [],
    planned,
    manualTargets,
    skipped,
    results: [],
  };
}

/**
 * Describe the planned self-update command for a given `checkSelfUpdate()` result.
 *
 * @param {Record<string, any>} check
 * @returns {{ automated: boolean, command: string | null, cmd: string | null, args: string[], label: string }}
 */
export function describeSelfUpdateCommand(check) {
  const mode = String(check?.installMode || 'manual');
  const releaseUrl = check?.releaseUrl || 'https://github.com/littledog-inds/harness-mgr/releases';
  if (mode === 'git') {
    return {
      automated: true,
      command: 'git pull --ff-only',
      cmd: 'git',
      args: ['pull', '--ff-only'],
      label: 'git pull --ff-only',
    };
  }
  if (mode === 'npm') {
    const spec =
      check?.npmSource === 'github-tarball'
        ? 'github:littledog-inds/harness-mgr'
        : check?.latestVersion
          ? `harness-mgr@${cleanSingleLine(String(check.latestVersion))}`
          : 'harness-mgr@latest';
    const command = `npm install -g ${spec}`;
    return { automated: true, command, cmd: 'npm', args: ['install', '-g', spec], label: command };
  }
  if (mode === 'release') {
    const ver = check?.latestVersion ? `v${cleanSingleLine(String(check.latestVersion))}` : 'latest';
    const label = `Download and install hm ${ver} release archive`;
    return { automated: true, command: label, cmd: null, args: [], label };
  }
  if (mode === 'winget') {
    return { automated: false, command: null, cmd: null, args: [], label: HM_WINGET_UPGRADE_HINT };
  }
  if (mode === 'homebrew') {
    return { automated: false, command: null, cmd: null, args: [], label: 'brew upgrade harness-mgr' };
  }
  return {
    automated: false,
    command: null,
    cmd: null,
    args: [],
    label: `Download latest release from ${releaseUrl}`,
  };
}

/**
 * Build the preview payload for `hm update --dry-run`.
 *
 * @feature self-update
 * @boundary Builds read-only self-update dry-run plans (planned commands, versions, and manual/skipped states) without executing any updater or mutating local installs.
 * @param {Record<string, any>} check
 * @param {{ force?: boolean, checkOnly?: boolean }} [opts]
 */
export function buildSelfUpdatePreview(check, { force = false, checkOnly = false } = {}) {
  if (check?.error) {
    return {
      ok: false,
      dryRun: true,
      checkOnly: Boolean(checkOnly),
      scope: 'self',
      ...check,
      planned: [],
      manualTargets: [],
      skipped: [],
    };
  }
  const desc = describeSelfUpdateCommand(check);
  const currentVersion = check?.currentVersion ?? null;
  const latestVersion = check?.latestVersion ?? null;
  const base = {
    id: 'hm',
    kind: 'self',
    name: 'harness-mgr (hm)',
    currentVersion,
    installedVersion: currentVersion,
    latestVersion,
    installMode: check?.installMode || null,
  };
  const planned = [];
  const manualTargets = [];
  const skipped = [];

  if (!check?.updateAvailable && !force) {
    skipped.push({
      ...base,
      updateStatus: 'up-to-date',
      reason: 'up-to-date',
      ...(desc.command ? { command: desc.command } : {}),
    });
  } else if (!desc.automated || check?.canSelfUpdate === false) {
    manualTargets.push({
      ...base,
      updateStatus: check?.updateAvailable ? 'outdated' : 'managed',
      command: null,
      label: desc.label,
    });
  } else {
    planned.push({
      ...base,
      updateStatus: check?.updateAvailable ? 'outdated' : 'up-to-date',
      command: desc.command,
      cmd: desc.cmd,
      args: desc.args,
    });
  }

  return {
    ok: true,
    dryRun: true,
    checkOnly: Boolean(checkOnly),
    scope: 'self',
    ...check,
    planned,
    manualTargets,
    skipped,
  };
}

/**
 * Format `current -> latest` version range safely for human output.
 *
 * @param {string | null | undefined} cur
 * @param {string | null | undefined} latest
 * @returns {string}
 */
function formatVersionRange(cur, latest) {
  const a = cur ? cleanSingleLine(String(cur)) : '—';
  const b = latest ? cleanSingleLine(String(latest)) : '—';
  return `${a} -> ${b}`;
}

/**
 * Format a target name and id badge for human output.
 *
 * @param {Record<string, any>} item
 * @returns {string}
 */
function formatTargetLabel(item) {
  const name = cleanSingleLine(String(item.name || item.id));
  const idTag = item.kind && item.kind !== 'harness' && item.kind !== 'self' ? `${item.kind}:${item.id}` : item.id;
  if (!idTag || name.toLowerCase() === String(idTag).toLowerCase()) return c.bold(name);
  return `${c.bold(name)} ${c.gray(`[${cleanSingleLine(String(idTag))}]`)}`;
}

/**
 * Human label for a skipped reason code.
 *
 * @param {Record<string, any>} item
 * @returns {string}
 */
function formatSkippedReason(item) {
  switch (item.reason) {
    case 'up-to-date':
      return 'up to date';
    case 'pinned':
      return item.pinnedVersion ? `pinned to ${cleanSingleLine(String(item.pinnedVersion))}` : 'pinned';
    case 'ignored':
      return 'ignored';
    case 'managed':
      return 'managed';
    case 'deduplicated':
      return 'covered by another planned update';
    default:
      return 'version unknown';
  }
}

/**
 * Print a human-readable update preview without executing any updater.
 *
 * @param {Record<string, any>} preview
 * @param {{ quiet?: boolean }} [opts]
 */
export function renderUpdatePreviewText(preview, { quiet = false } = {}) {
  if (quiet) return;
  const heading = preview.checkOnly
    ? 'Update check (no updates will be run):'
    : 'Dry-run preview (no updates will be run):';
  console.log(c.bold(heading));

  const planned = Array.isArray(preview.planned) ? preview.planned : [];
  const manualTargets = Array.isArray(preview.manualTargets) ? preview.manualTargets : [];
  const skipped = Array.isArray(preview.skipped) ? preview.skipped : [];

  for (const row of [...planned, ...manualTargets, ...skipped]) {
    for (const warning of row.warnings || []) console.log(c.yellow(cleanSingleLine(warning)));
  }
  if (planned.length > 0) {
    console.log(c.bold(c.cyan(`\nPlanned updates (${planned.length}):`)));
    for (const p of planned) {
      const upToDateSuffix = p.alreadyUpToDate ? ', already up to date' : '';
      console.log(
        `  • ${formatTargetLabel(p)} (${formatVersionRange(p.currentVersion, p.latestVersion)}${upToDateSuffix}): ${c.cyan(asciiVerbatim(cleanSingleLine(p.command || '—')))}`
      );
      if (p.note) {
        console.log(`    ${c.yellow(`Note: ${asciiVerbatimData(cleanSingleLine(p.note))}`)}`);
      }
    }
  } else if (manualTargets.length === 0 && !preview.incomplete) {
    console.log(c.green('  No updates to run — everything checked is up to date.'));
  }

  if (manualTargets.length > 0) {
    console.log(c.bold(c.yellow(`\nManual update / migration required (${manualTargets.length}):`)));
    for (const m of manualTargets) {
      console.log(
        `  • ${formatTargetLabel(m)} (${formatVersionRange(m.currentVersion, m.latestVersion)}): ${asciiVerbatim(cleanSingleLine(m.label || 'Manual update required'))}`
      );
      if (m.note) {
        console.log(`    ${c.yellow(`Note: ${asciiVerbatimData(cleanSingleLine(m.note))}`)}`);
      }
    }
  }

  if (skipped.length > 0) {
    console.log(c.bold(c.gray(`\nSkipped / up-to-date (${skipped.length}):`)));
    for (const s of skipped) {
      const cmdSuffix = s.command
        ? ` ${c.gray(`(command: ${asciiVerbatim(cleanSingleLine(s.command))})`)}`
        : '';
      console.log(
        `  • ${formatTargetLabel(s)} (${formatVersionRange(s.currentVersion, s.latestVersion)}): ${c.gray(formatSkippedReason(s))}${cmdSuffix}`
      );
    }
  }
}

/**
 * Emit a dry-run/check update preview as JSON or human text, skipping activity logging and setting exit code 1 on failure.
 *
 * @param {any} ctx
 * @param {Record<string, any>} preview
 * @param {{ isJson?: boolean, quiet?: boolean }} [opts]
 */
export function emitUpdatePreview(ctx, preview, { isJson = false, quiet = false } = {}) {
  ctx?.activity?.skip();
  if (isJson) console.log(JSON.stringify(preview, null, 2));
  else renderUpdatePreviewText(preview, { quiet });
  if (preview && preview.ok === false) process.exitCode = 1;
}

/**
 * Resolve a single non-harness update target from scan matches, raising clear errors on ambiguity or scan failure.
 *
 * @param {Array<Record<string, any>>} matches
 * @param {string[]} failedKinds
 * @param {{ kind: string | null, id: string }} parsedTarget
 * @returns {Promise<Record<string, any> | null>}
 */
export async function selectExtraUpdateTarget(matches, failedKinds, parsedTarget) {
  if (matches.length > 1 || failedKinds.length > 0) {
    const { quoteShellArg } = await import('../sessions.js');
    const commands = matches.map((m) => `hm update ${quoteShellArg(`${m.kind}:${cleanSingleLine(m.id)}`)}`);
    if (matches.length > 1) {
      throw new CliError(`"${cleanSingleLine(parsedTarget.id)}" matches more than one installed item.`, {
        exitCode: 2,
        code: 'AMBIGUOUS_TARGET',
        hint: `Name the kind: ${commands.join(', ')}`,
      });
    }
    throw new CliError(`Could not check "${cleanSingleLine(parsedTarget.id)}": the ${failedKinds.join(', ')} scan failed.`, {
      exitCode: 1,
      code: 'SCAN_FAILED',
      hint: commands.length && !parsedTarget.kind
        ? `If you meant this ${matches[0].kind}, run \`${commands[0]}\`.`
        : 'Retry the command, or run `hm doctor` if the scan keeps failing.',
    });
  }
  return matches[0] || null;
}

/**
 * Serialize a single executed `hm update` result record for `--json` output.
 *
 * @param {Record<string, any>} target
 * @param {Record<string, any>} res
 * @param {boolean} ok
 */
export function formatUpdateResultRecord(target, res, ok) {
  return {
    ok,
    ...warningFields(target),
    id: target.id,
    kind: target.kind || 'harness',
    name: target.name,
    code: res.code ?? null,
    hasBlockedInstallScripts: Boolean(res.hasBlockedInstallScripts),
    blockedInstallScripts: Array.isArray(res.blockedInstallScripts) ? res.blockedInstallScripts : [],
    remediationCommands: res.allowScriptsRemediation?.commands || [],
    ...(res.allowScriptsRemediation?.withheldReason
      ? { remediationWithheldReason: res.allowScriptsRemediation.withheldReason }
      : {}),
    ...(res.retriedWithSystemCerts ? { retriedWithSystemCerts: true } : {}),
    ...(!ok && res.failureReason ? { failureReason: res.failureReason } : {}),
    ...(!ok && res.failureHint ? { hint: res.failureHint } : {}),
  };
}

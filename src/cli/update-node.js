import { checkUtilityLatestVersions, getInstalledUtilitiesAsync } from '../utilities.js';
import { updateHostHarness } from '../updater.js';
import { copyWindowsNodeUpgrade } from '../node-win-clipboard.js';
import { isOfflineMode } from '../net.js';
import { compareSemver } from '../versions.js';
import {
  buildWindowsNodeHandoffPlan,
  detectWindowsNodeSelfLock,
  formatWindowsHandoffJson,
  queryWindowsNodeLockHolders,
  sanitizeWindowsGuidanceText,
  sanitizeWindowsManualCommands,
  spawnWindowsNodeHandoff,
} from '../node-win-handoff.js';
import {
  CliError,
  canPromptInteractively,
  cleanSingleLine,
  isDryRun,
  promptLine,
  withCliActivity,
} from './shared.js';
import { isQuietMode } from './plain.js';

function writeLines(lines, logFn) {
  for (const line of lines) logFn(line);
}

/**
 * Format human-readable lock-holder details and side-by-side manager migration guidance for CLI output.
 *
 * @param {ReturnType<typeof buildWindowsNodeHandoffPlan>} plan
 * @param {{ warning?: string | null, lockHolders?: any[], available?: boolean, incomplete?: boolean, error?: string | null }} lockCheck
 * @param {{ preview?: boolean, showOnlySideBySide?: boolean, guidance?: string | null, upgradeCommands?: string[], upgradeNotes?: string[] }} [opts]
 * @returns {string[]}
 */
export function formatWindowsNodeCliGuidance(plan, lockCheck, opts = {}) {
  const lines = [];
  const installDir = plan.selfLock?.targetInstallDirDisplay || 'the active Node.js folder';
  if (!opts.showOnlySideBySide) {
    lines.push(`Windows in-place Node.js self-lock detected (${installDir}).`);
    lines.push('Running winget/MSI inline while hm is open fails or stalls because Windows locks node.exe.');
    if (lockCheck?.warning) {
      lines.push(`Warning: ${lockCheck.warning}`);
      for (const proc of lockCheck.lockHolders || []) {
        lines.push(`  - PID ${proc.pid}: ${cleanSingleLine(proc.hint)}`);
      }
    } else if (!lockCheck?.available) {
      const reason = lockCheck?.error ? ` (${cleanSingleLine(lockCheck.error)})` : '';
      lines.push(`Warning: Could not verify whether other node.exe processes hold locks${reason}. Close other Node.js apps before upgrading.`);
    } else if (!lockCheck?.incomplete) {
      lines.push('Pre-flight check: no other node.exe processes detected in this install directory.');
    }
    if (plan.canHandoff && plan.upgradeStep) {
      const relaunchNote = plan.relaunch ? ', refreshes PATH, and relaunches hm' : ' and refreshes PATH';
      lines.push(
        `Option 1 (default): Detached PowerShell handoff — exits hm, waits for PID ${plan.parentPid}, runs \`${plan.upgradeStep.label}\`${relaunchNote}.`
      );
    } else {
      if (plan.error) lines.push(`Note: ${plan.error}`);
      const { commands: manualCmds, withheldWinget } = sanitizeWindowsManualCommands(opts.upgradeCommands, {
        wingetExe: plan.wingetExe,
        wingetTrusted: plan.wingetTrusted,
      });
      const wingetTextOpts = {
        wingetExe: plan.wingetExe,
        wingetTrusted: plan.wingetTrusted,
        managerId: plan.selfLock?.managerId,
      };
      const safeGuidance = sanitizeWindowsGuidanceText(opts.guidance, wingetTextOpts);
      const manualNotes = Array.isArray(opts.upgradeNotes)
        ? opts.upgradeNotes
            .filter(Boolean)
            .map((note) => sanitizeWindowsGuidanceText(note, wingetTextOpts))
            .filter(Boolean)
        : [];
      if (manualCmds.length > 0) {
        const usesPowerShell = manualCmds.some((cmd) => cmd.startsWith("& '"));
        lines.push(
          usesPowerShell
            ? 'Option 1 (manual): Exit hm first so Windows releases node.exe, then run in PowerShell:'
            : 'Option 1 (manual): Exit hm first so Windows releases node.exe, then run:'
        );
        for (const cmd of manualCmds) lines.push(`  ${cmd}`);
        if (withheldWinget) {
          lines.push('  Note: Bare winget commands were withheld because a trusted winget.exe was not resolved outside the current directory.');
        }
        for (const note of manualNotes) lines.push(`  Note: ${cleanSingleLine(note)}`);
      } else if (withheldWinget) {
        const officialHint = plan.selfLock?.managerId === 'official'
          ? ' Download the official Node.js LTS installer from https://nodejs.org, or switch to fnm, Volta, or mise using the official installers below.'
          : ' Change to a safe directory before upgrading, download the Node.js LTS installer from https://nodejs.org, or switch to fnm, Volta, or mise using the official installers below.';
        lines.push(`Option 1 (manual): WinGet command withheld because a trusted winget.exe could not be resolved outside the current directory.${officialHint}`);
      } else if (safeGuidance) {
        lines.push(`Option 1 (manual): Exit hm first so Windows releases node.exe, then follow: ${cleanSingleLine(safeGuidance)}`);
        for (const note of manualNotes) {
          if (!safeGuidance.includes(note)) lines.push(`  Note: ${cleanSingleLine(note)}`);
        }
      }
    }
  }
  const sbs = plan.sideBySideOptions;
  if (sbs) {
    lines.push(`Option 2 (lock-free alternative): Switch to a side-by-side Node.js version manager (fnm, Volta, or mise).`);
    lines.push(`  ${sbs.summary}`);
    if (sbs.stackingWarning) lines.push(`  Warning: ${sbs.stackingWarning}`);
    if (sbs.wingetWarning) lines.push(`  Warning: ${sbs.wingetWarning}`);
    lines.push(`  ${sbs.noStackingNote}`);
    for (const mgr of sbs.managers || []) {
      lines.push(`  ${mgr.label}:`);
      if (!mgr.installCmd && mgr.installUrl) {
        lines.push(`    Installer: ${mgr.installUrl}`);
      }
      for (const note of mgr.notes || []) {
        lines.push(`    Note: ${note}`);
      }
      for (const cmd of mgr.setupCommands || []) {
        lines.push(`    ${cmd}`);
      }
      if (mgr.shellHook) {
        lines.push(`    PowerShell $PROFILE: ${mgr.shellHook}`);
      }
    }
  }
  return lines;
}

async function flushStdout(timeoutMs = 1500) {
  if (!process.stdout.writableNeedDrain) return;
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdout.off('drain', done);
      resolve(undefined);
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    process.stdout.once('drain', done);
  });
}

async function promptWindowsSelfLockChoice(ctx, plan, lockCheck, manualOpts, { deps, log, logErr, quiet }) {
  writeLines(formatWindowsNodeCliGuidance(plan, lockCheck, manualOpts), log);
  const ask = typeof deps.promptLine === 'function' ? deps.promptLine : promptLine;
  const answer = await ask(
    'Choose [1] Detached upgrade (exits hm), [2] Side-by-side manager guide (fnm/Volta/mise), [3] Copy command & exit hm, or [c] Cancel [1]: ',
    { signal: ctx.signal }
  );
  ctx.signal?.throwIfAborted();
  if (answer === null || answer === undefined) {
    ctx.activity?.set?.({ outcome: 'cancelled', summary: 'Cancelled Node.js upgrade' });
    if (!quiet) log('Cancelled Node.js upgrade.');
    process.exitCode = 0;
    return false;
  }
  const normalized = String(answer).trim().toLowerCase();
  if (normalized === '3') return 'copy';
  if (normalized === '2' || normalized === 's' || normalized === 'switch') {
    ctx.activity?.skip?.();
    writeLines(formatWindowsNodeCliGuidance(plan, lockCheck, { showOnlySideBySide: true }), log);
    process.exitCode = 0;
    return false;
  }
  if (normalized === 'c' || normalized === 'n' || normalized === 'q' || normalized === 'cancel') {
    ctx.activity?.set?.({ outcome: 'cancelled', summary: 'Cancelled Node.js upgrade' });
    if (!quiet) log('Cancelled Node.js upgrade.');
    process.exitCode = 0;
    return false;
  }
  if (normalized !== '' && normalized !== '1' && normalized !== 'y' && normalized !== 'yes') {
    logErr(`Unrecognized choice "${cleanSingleLine(normalized)}"; cancelling Node.js upgrade.`);
    process.exitCode = 1;
    return false;
  }
  return true;
}

async function handleWindowsSelfLockCli(ctx, row, guidance, selfLock, deps) {
  const dryRun = isDryRun(ctx);
  const checkOnly = !dryRun && ctx.flags.has('--check');
  const preview = dryRun || checkOnly;
  const json = Boolean(ctx.jsonMode || ctx.flags.has('--json'));
  const relaunch = Boolean(ctx.flags.has('--relaunch'));
  const assumeYes = Boolean(ctx.flags.has('--yes') || ctx.flags.has('-y'));
  const quiet = isQuietMode(ctx);
  const log = typeof deps.log === 'function' ? deps.log : (line) => console.log(line);
  const logErr = typeof deps.logErr === 'function' ? deps.logErr : (line) => console.error(line);

  // Check if Node.js is already at or above Active LTS BEFORE probing locks or offering migration commands.
  const compared = compareSemver(row.version, row.latestVersion);
  if (compared !== null && compared >= 0) {
    ctx.activity?.skip?.();
    const upToDateMsg = 'Node.js is already at or above the Active LTS version.';
    if (json) {
      log(JSON.stringify({
        ok: true,
        dryRun,
        ...(checkOnly ? { checkOnly: true } : {}),
        handedOff: false,
        upToDate: true,
        id: row.id,
        latestVersion: row.latestVersion ?? null,
        guidance: upToDateMsg,
      }));
    } else if (!quiet) {
      log(upToDateMsg);
    }
    process.exitCode = 0;
    return;
  }

  const queryLocks = typeof deps.queryWindowsNodeLockHolders === 'function'
    ? deps.queryWindowsNodeLockHolders
    : queryWindowsNodeLockHolders;
  const lockCheck = await queryLocks(selfLock.targetInstallDir, {
    platform: deps.platform,
    targetInstallDirDisplay: selfLock.targetInstallDirDisplay,
    currentPid: deps.parentPid,
    env: deps.env,
    signal: ctx.signal,
    powershellBin: deps.powershellBin,
    realpathSync: deps.realpathSync,
  });
  ctx.signal?.throwIfAborted();

  const noInput = Boolean(ctx.noInput || ctx.flags.has('--no-input') || ctx.flags.has('--ci'));
  const fromUpdateTarget = Boolean(deps.fromUpdateTarget);
  const plan = buildWindowsNodeHandoffPlan(row, {
    platform: deps.platform,
    execPath: deps.execPath,
    parentPid: deps.parentPid,
    relaunch,
    noInput,
    lockHolders: lockCheck.lockHolders,
    existingVersionManager: deps.existingVersionManager,
    powershellBin: deps.powershellBin,
    wingetBin: deps.wingetBin,
    hmEntryScript: deps.hmEntryScript,
    resolveWindowsCommand: deps.resolveWindowsCommand,
    resolveWindowsPowerShellExe: deps.resolveWindowsPowerShellExe,
    realpathSync: deps.realpathSync,
    env: deps.env,
    fs: deps.fs,
  });

  const handoffMeta = formatWindowsHandoffJson(plan, lockCheck);
  const safeGuidance = sanitizeWindowsGuidanceText(guidance, {
    wingetExe: plan.wingetExe,
    wingetTrusted: plan.wingetTrusted,
    managerId: selfLock.managerId,
  });

  const manualOpts = {
    guidance: safeGuidance,
    upgradeCommands:
      Array.isArray(row.nodeRuntime?.upgradeCommands) && row.nodeRuntime.upgradeCommands.length > 0
        ? row.nodeRuntime.upgradeCommands
        : Array.isArray(row.nodeRuntime?.upgrade?.commands)
          ? row.nodeRuntime.upgrade.commands
          : [],
    upgradeNotes:
      Array.isArray(row.nodeRuntime?.upgradeNotes) && row.nodeRuntime.upgradeNotes.length > 0
        ? row.nodeRuntime.upgradeNotes
        : Array.isArray(row.nodeRuntime?.upgrade?.notes)
          ? row.nodeRuntime.upgrade.notes
          : [],
  };

  // --dry-run, --check, and `hm update-node --json` never spawn a detached process: emit structured metadata.
  // For `hm update util-node --json` (non-preview), fail non-zero because the requested live update could not run inline.
  if (preview || json) {
    ctx.activity?.skip?.();
    if (json) {
      const liveTargetJsonBlocked = !preview && fromUpdateTarget;
      log(JSON.stringify({
        ok: !liveTargetJsonBlocked,
        dryRun,
        ...(checkOnly ? { checkOnly: true } : {}),
        handedOff: false,
        ...(liveTargetJsonBlocked
          ? {
              selfLocked: true,
              error: 'Cannot upgrade Windows Node.js inline while hm locks node.exe. Run `hm update-node` interactively for a detached PowerShell handoff, or switch to fnm, Volta, or mise.',
            }
          : {}),
        id: row.id,
        latestVersion: row.latestVersion ?? null,
        guidance: safeGuidance,
        windowsHandoff: handoffMeta,
      }));
      if (liveTargetJsonBlocked) process.exitCode = 1;
    } else {
      writeLines(formatWindowsNodeCliGuidance(plan, lockCheck, { preview: true, ...manualOpts }), log);
    }
    return;
  }

  const copyCommand = async (detached = false) => {
    const result = await copyWindowsNodeUpgrade(plan, {
      copyToClipboardAsync: deps.copyToClipboardAsync, env: deps.env, signal: ctx.signal,
    });
    ctx.signal?.throwIfAborted();
    if (result && (!detached || !quiet || !result.copied)) log(result.message);
    return result;
  };

  const canPrompt = () => typeof deps.canPromptInteractively === 'function' ? deps.canPromptInteractively(ctx) : canPromptInteractively(ctx);
  if (!plan.canHandoff) {
    if (plan.upgradeStep && !noInput && (assumeYes || canPrompt())) await copyCommand();
    writeLines(formatWindowsNodeCliGuidance(plan, lockCheck, manualOpts), logErr);
    process.exitCode = 1;
    return;
  }

  if (noInput) {
    ctx.activity?.skip?.();
    throw new CliError(
      'Cannot launch the detached Windows Node.js upgrade console under `--no-input` / `--ci` because WinGet and the MSI installer may prompt interactively.',
      {
        exitCode: 2,
        code: 'INTERACTIVE_REQUIRED',
        hint: 'Run `hm update-node` interactively (without `--no-input` / `--ci`), or pass `--dry-run` / `--json` to inspect the upgrade plan without spawning.',
      }
    );
  }

  const interactive = !assumeYes && canPrompt();

  if (!assumeYes && !interactive) {
    ctx.activity?.skip?.();
    throw new CliError(
      'Non-interactive Windows Node.js upgrade handoff requires explicit confirmation via `hm update-node --yes`.',
      {
        exitCode: 2,
        code: 'CONFIRMATION_REQUIRED',
        hint: 'Run `hm update-node --yes` to launch the detached PowerShell upgrade, or pass `--dry-run` / `--json` to preview without spawning.',
      }
    );
  }

  if (interactive) {
    const proceed = await promptWindowsSelfLockChoice(ctx, plan, lockCheck, manualOpts, { deps, log, logErr, quiet });
    if (!proceed) return;
    if (proceed === 'copy') {
      ctx.activity?.skip?.();
      process.exitCode = (await copyCommand())?.copied ? 0 : 1;
      await flushStdout();
      return;
    }
  } else if (!quiet) {
    if (lockCheck.warning) {
      logErr(`Warning: ${lockCheck.warning}`);
      for (const proc of lockCheck.lockHolders || []) {
        logErr(`  - PID ${proc.pid}: ${cleanSingleLine(proc.hint)}`);
      }
    } else if (!lockCheck.available) {
      const reason = lockCheck.error ? ` (${cleanSingleLine(lockCheck.error)})` : '';
      logErr(`Warning: Could not verify whether other node.exe processes hold locks${reason}. Close other Node.js apps before upgrading.`);
    }
    log('Tip: Switch to fnm, Volta, or mise to avoid Windows MSI file locks permanently (`hm update-node --dry-run` shows commands).');
  }

  ctx.signal?.throwIfAborted();
  const clipboard = await copyCommand(true);
  return launchWindowsUpgrade(ctx, plan, { deps, log, logErr, quiet, clipboard });
}

async function launchWindowsUpgrade(ctx, plan, { deps, log, logErr, quiet, clipboard }) {
  const spawnHandoff = typeof deps.spawnWindowsNodeHandoff === 'function'
    ? deps.spawnWindowsNodeHandoff
    : spawnWindowsNodeHandoff;
  let handoffRes;
  try {
    handoffRes = await spawnHandoff(plan, { spawnFn: deps.spawnFn, env: deps.env, signal: ctx.signal });
  } catch {
    handoffRes = { ok: false, error: 'PowerShell startup failed.' };
  }
  if (ctx.signal?.aborted || handoffRes.cancelled) {
    ctx.activity?.set?.({ outcome: 'cancelled', summary: 'Cancelled Node.js upgrade' });
    process.exitCode = 130;
    ctx.signal?.throwIfAborted();
    return;
  }
  if (!handoffRes.ok) {
    if (quiet && clipboard?.copied) log(clipboard.message);
    await flushStdout();
    logErr(`Failed to start detached Windows Node.js upgrade helper: ${cleanSingleLine(handoffRes.error || 'unknown error')}`);
    process.exitCode = 1;
    return;
  }

  ctx.activity?.set?.({
    summary: `Handed off Node.js upgrade (${plan.upgradeStep.label}) to detached PowerShell (upgrade outcome pending external worker)`,
  });
  if (!quiet) {
    const pidLabel = handoffRes.pid ? ` (PID ${handoffRes.pid})` : '';
    log(
      `Started detached PowerShell upgrade console${pidLabel} for \`${plan.upgradeStep.label}\`. Exiting hm so Windows can release node.exe...`
    );
  }
  await flushStdout();
  process.exitCode = 0;
}

export async function updateNodeFromCli(ctx, deps = {}) {
  const dryRun = isDryRun(ctx);
  const checkOnly = !dryRun && ctx.flags.has('--check');
  const preview = dryRun || checkOnly;
  const opts = { onlyIds: ['util-node'], signal: ctx.signal, skipCacheWrite: preview };
  const getUtilities = typeof deps.getInstalledUtilitiesAsync === 'function'
    ? deps.getInstalledUtilitiesAsync
    : getInstalledUtilitiesAsync;
  const checkLatest = typeof deps.checkUtilityLatestVersions === 'function'
    ? deps.checkUtilityLatestVersions
    : checkUtilityLatestVersions;
  const [row] = await getUtilities(opts);
  if (!row) throw new CliError('Node.js utility not found.', { exitCode: 1, code: 'NOT_INSTALLED' });
  await checkLatest([row], opts);
  ctx.signal?.throwIfAborted();

  const guidance = row.updateAction?.note || row.updateWithheldReason || row.updateGuidance || row.updateAction?.label || 'No automated Node.js update is available.';
  const selfLock = detectWindowsNodeSelfLock(row, {
    platform: deps.platform,
    execPath: deps.execPath,
    realpathSync: deps.realpathSync,
    env: deps.env,
  });
  if (selfLock.selfLocked) {
    return handleWindowsSelfLockCli(ctx, row, guidance, selfLock, deps);
  }

  const json = Boolean(ctx.jsonMode || ctx.flags.has('--json'));
  const log = typeof deps.log === 'function' ? deps.log : (line) => console.log(line);
  const logErr = typeof deps.logErr === 'function' ? deps.logErr : (line) => console.error(line);
  const onLine = (line, error) => {
    if (json || (isQuietMode(ctx) && !error)) return;
    (error ? logErr : log)(cleanSingleLine(line));
  };
  if (preview) {
    if (json) {
      log(JSON.stringify({
        ok: true, dryRun, ...(checkOnly ? { checkOnly: true } : {}),
        id: row.id, latestVersion: row.latestVersion ?? null, guidance,
      }));
    } else log(cleanSingleLine(guidance));
    return;
  }
  const runUpdate = typeof deps.updateHostHarness === 'function' ? deps.updateHostHarness : updateHostHarness;
  const result = await runUpdate(row, onLine, { signal: ctx.signal });
  if (json) log(JSON.stringify({
    ok: result.ok, id: row.id, kind: row.kind, name: row.name, code: result.code ?? null,
    ...(result.ok ? {} : { guidance, error: result.error }),
    hasBlockedInstallScripts: false, blockedInstallScripts: [], remediationCommands: [],
  }));
  process.exitCode = result.ok ? 0 : 1;
}

export async function cmdUpdateNode(ctx, deps = {}) {
  const dryRun = isDryRun(ctx);
  const checkOnly = !dryRun && ctx.flags.has('--check');
  if (!dryRun && isOfflineMode()) {
    throw new CliError('Cannot run `hm update-node` while offline mode is active.', {
      exitCode: 1,
      code: 'OFFLINE_MODE',
      hint: 'Disable offline mode (omit --offline, unset HM_OFFLINE, or run `hm config offline off`) and retry.',
    });
  }
  return withCliActivity(ctx, { action: 'update', targets: ['util-node'] }, (tracker) => {
    if (checkOnly) tracker.skip();
    return updateNodeFromCli(ctx, deps);
  });
}

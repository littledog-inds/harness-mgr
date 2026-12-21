// TUI modal flow for Windows in-place Node.js detached handoff & side-by-side manager choice (#1060).
// Zero runtime npm dependencies.

import { c, sanitizeText, theme } from '../ansi.js';
import { copyWindowsNodeUpgrade, windowsNodeUpgradeCommand } from '../node-win-clipboard.js';
import { isOfflineMode } from '../net.js';
import { recordDoctorFixActivity } from '../doctor/fix-ledger.js';
import { getTopActiveModal } from './state.js';
import {
  buildWindowsNodeHandoffPlan,
  detectWindowsNodeSelfLock,
  queryWindowsNodeLockHolders,
  sanitizeWindowsGuidanceText,
  sanitizeWindowsManualCommands,
  spawnWindowsNodeHandoff,
} from '../node-win-handoff.js';

let handoffProbeGen = 0;

/**
 * Format scrollable, copyable migration instructions for a side-by-side Node.js version manager
 * (`fnm`, `Volta`, or `mise`) in `state.textModal`.
 *
 * @param {Record<string, any>} manager
 * @param {Record<string, any>} sideBySideOptions
 * @returns {string[]}
 */
export function formatTuiSideBySideManagerLines(manager, sideBySideOptions) {
  const lines = [
    c.bold(theme.accent(`Switch to ${sanitizeText(manager.label)} (Side-by-Side Node.js Manager)`)),
    '',
    theme.text(sanitizeText(sideBySideOptions.summary || '')),
    theme.subtle(sanitizeText(sideBySideOptions.noStackingNote || '')),
  ];
  if (sideBySideOptions.stackingWarning) {
    lines.push('', theme.warn(`Warning: ${sanitizeText(sideBySideOptions.stackingWarning)}`));
  }
  if (sideBySideOptions.wingetWarning) {
    lines.push('', theme.warn(`Warning: ${sanitizeText(sideBySideOptions.wingetWarning)}`));
  }
  if (!manager.installCmd && manager.installUrl) {
    lines.push('', c.bold(theme.text('Official installer:')), `  ${theme.accent2(sanitizeText(manager.installUrl))}`);
  }
  lines.push('', c.bold(theme.text('Migration commands (press [c] to copy):')));
  for (const cmd of Array.isArray(manager.setupCommands) ? manager.setupCommands : []) {
    lines.push(`  $ ${theme.accent2(sanitizeText(cmd))}`);
  }
  if (manager.shellHook) {
    lines.push('', c.bold(theme.text('PowerShell $PROFILE hook:')));
    lines.push(`  ${theme.accent2(sanitizeText(manager.shellHook))}`);
  }
  if (Array.isArray(manager.notes) && manager.notes.length > 0) {
    lines.push('', c.bold(theme.text('Notes:')));
    for (const note of manager.notes) {
      lines.push(`  • ${theme.subtle(sanitizeText(note))}`);
    }
  }
  return lines;
}

/**
 * Format detected Windows `node.exe` lock-holder processes for `state.textModal`.
 *
 * @param {ReturnType<typeof buildWindowsNodeHandoffPlan>} plan
 * @param {{ warning?: string | null, lockHolders?: any[] }} lockCheck
 * @returns {string[]}
 */
export function formatTuiLockHoldersLines(plan, lockCheck) {
  const dir = sanitizeText(plan.selfLock?.targetInstallDirDisplay || 'the active Node.js directory');
  const holders = Array.isArray(lockCheck?.lockHolders) ? lockCheck.lockHolders : [];
  const lines = [
    c.bold(theme.warn(`Detected node.exe Lock Holders (${holders.length})`)),
    '',
    theme.subtle(`Install directory: ${dir}`),
  ];
  if (lockCheck?.warning) {
    lines.push('', theme.warn(sanitizeText(lockCheck.warning)));
  }
  lines.push('');
  for (const proc of holders) {
    lines.push(`  • ${c.bold(theme.text(`PID ${proc.pid}`))} — ${theme.subtle(sanitizeText(proc.hint || 'node.exe'))}`);
  }
  lines.push(
    '',
    theme.subtle('Close these processes before confirming the MSI upgrade, or switch to fnm, Volta, or mise to avoid Windows MSI locks permanently.')
  );
  return lines;
}

/**
 * Build body lines for the TUI confirmation dialog before starting the detached PowerShell handoff.
 *
 * @param {ReturnType<typeof buildWindowsNodeHandoffPlan>} plan
 * @param {{ warning?: string | null, lockHolders?: any[], available?: boolean, incomplete?: boolean, error?: string | null }} lockCheck
 * @returns {string[]}
 */
export function buildTuiDetachedUpgradeConfirmLines(plan, lockCheck) {
  const dir = sanitizeText(plan.selfLock?.targetInstallDirDisplay || 'the active Node.js directory');
  const cmdLabel = sanitizeText(plan.upgradeStep?.label || 'winget upgrade --id OpenJS.NodeJS.LTS -e');
  const holders = Array.isArray(lockCheck?.lockHolders) ? lockCheck.lockHolders : [];
  const lines = [
    `Install dir: ${theme.accent2(dir)}`,
    `Command:     ${theme.accent2(cmdLabel)}`,
    'Clipboard:   Copies the command for manual use if the helper fails.',
    'Handoff:     Restores terminal, starts detached PowerShell, exits hm to unlock node.exe, upgrades Node.js, refreshes PATH, and relaunches hm.',
  ];
  if (holders.length > 0) {
    lines.push('');
    lines.push(theme.warn(`Warning: ${sanitizeText(lockCheck.warning || `${holders.length} other node.exe process(es) detected.`)}`));
    for (const proc of holders.slice(0, 8)) {
      lines.push(`  • PID ${proc.pid}: ${sanitizeText(proc.hint || 'node.exe')}`);
    }
    if (holders.length > 8) {
      lines.push(theme.muted(`  ... and ${holders.length - 8} more node.exe process(es)`));
    }
  } else if (lockCheck?.incomplete && lockCheck?.warning) {
    lines.push('', theme.warn(`Warning: ${sanitizeText(lockCheck.warning)}`));
  } else if (!lockCheck?.available) {
    const reason = lockCheck?.error ? ` (${sanitizeText(lockCheck.error)})` : '';
    lines.push(
      '',
      theme.warn(`Warning: Could not check for other running node.exe lock holders${reason}. Close other Node.js apps before continuing.`)
    );
  } else {
    lines.push('', theme.ok('Pre-flight check: no other node.exe processes detected in this install directory.'));
  }
  lines.push(
    '',
    theme.subtle('Tip: Cancel and choose fnm, Volta, or mise from the previous menu to avoid Windows MSI file locks permanently.')
  );
  return lines;
}

/**
 * Cleanly restore TUI terminal state, spawn the detached PowerShell helper, and exit hm.
 *
 * @param {{
 *   plan: ReturnType<typeof buildWindowsNodeHandoffPlan>,
 *   core: Record<string, any>,
 *   services?: Record<string, any>,
 *   state?: Record<string, any>,
 *   copyOnly?: boolean,
 *   doctorPlan?: Record<string, any> | null,
 *   env?: Record<string, string | undefined>,
 * }} params
 */
export async function executeTuiDetachedNodeHandoff({ plan, core, services = {}, state = null, doctorPlan = null, env, copyOnly = false }) {
  if (services?.authorizeMutation?.('upgrade Node.js via detached Windows handoff') === false) {
    return { ok: false, handedOff: false, blocked: true };
  }
  const effectiveEnv = env || core?.env || process.env;
  const offline = typeof services?.isOfflineMode === 'function'
    ? Boolean(services.isOfflineMode({ env: effectiveEnv }))
    : isOfflineMode({ env: effectiveEnv });
  if (offline) {
    const msg = 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); Node.js upgrades are disabled.';
    core?.setNotice?.('warn', msg);
    core?.render?.();
    return { ok: false, handedOff: false, offline: true, error: msg };
  }
  const spawnHandoff = typeof services?.spawnWindowsNodeHandoff === 'function'
    ? services.spawnWindowsNodeHandoff
    : spawnWindowsNodeHandoff;
  const stdout = core?.stdout || process.stdout;
  if (!windowsNodeUpgradeCommand(plan)) {
    core?.setNotice?.('warn', 'No validated Windows Node.js upgrade command is available.');
    core?.render?.();
    return { ok: false, handedOff: false };
  }
  core?.exitAltScreen?.();
  const { createCliProgress } = await import('../cli/progress.js');
  const progress = createCliProgress({ stderr: stdout, env: effectiveEnv, reducedMotion: state?.config?.reducedMotion });
  const start = Date.now();
  let phase = 'Copying upgrade command';
  const label = () => `${phase} (${Math.floor((Date.now() - start) / 1000)}s)`;
  progress.start(label());
  const timer = progress.isActive() ? setInterval(() => progress.update(label()), 1000) : null;
  let clipboard, res;
  try {
    clipboard = await copyWindowsNodeUpgrade(plan, { copyToClipboardAsync: services.copyToClipboardAsync, env: effectiveEnv });
    if (!copyOnly) {
      phase = 'Starting detached PowerShell';
      progress.update(label());
      res = await spawnHandoff(plan, { env: effectiveEnv });
    }
  } catch {
    res = { ok: false, handedOff: false, error: 'PowerShell startup failed.' };
  } finally {
    if (timer) clearInterval(timer);
    progress.stop();
  }
  const message = clipboard ? `\n${clipboard.message}\n` : '';
  if (copyOnly) {
    const ok = Boolean(clipboard?.copied);
    await exitAfterMessage(core, stdout, message, ok ? 0 : 1);
    return { ok, handedOff: false };
  }
  if (!res?.ok) {
    const failure = sanitizeText(res?.error || 'unknown error');
    await exitAfterMessage(core, stdout, `${message}\n[hm] Failed to start detached Windows Node.js upgrade helper: ${failure}\n`, 1);
    return res || { ok: false, handedOff: false };
  }
  if (doctorPlan) {
    const recordAudit = typeof services?.recordDoctorFixActivity === 'function'
      ? services.recordDoctorFixActivity
      : recordDoctorFixActivity;
    try {
      recordAudit(
        doctorPlan,
        {
          ok: true,
          status: 'pending',
          verification: { checked: false, ok: false },
          message: `Handed off Node.js upgrade (${plan.upgradeStep?.label || 'winget upgrade'}) to detached Windows PowerShell (outcome pending completion)`,
        },
        { source: 'tui', config: state?.config }
      );
    } catch {
      // Best-effort audit record; never block exit after detached handoff is armed.
    }
  }
  const pidPart = res.pid ? ` (PID ${res.pid})` : '';
  await exitAfterMessage(core, stdout,
    `${message}\n[hm] Handed off Node.js upgrade (${sanitizeText(plan.upgradeStep?.label || 'winget upgrade')}) to detached PowerShell${pidPart}. Exiting hm...\n`, 0);
  return res;
}

// Windows TTY writes are asynchronous even below the stream's high-water mark.
// Bound the wait so a stalled terminal cannot keep node.exe locked.
async function exitAfterMessage(core, stdout, message, code) {
  await new Promise((resolve) => {
    const done = () => { clearTimeout(timer); resolve(undefined); };
    const timer = setTimeout(done, 1500);
    try {
      stdout.write(message, done);
      if (!stdout.writableLength) done();
    } catch {
      done();
    }
  });
  core?.triggerExit?.(code);
}

function buildManualSelfLockLines(plan, lockCheck, item) {
  const dir = sanitizeText(plan.selfLock?.targetInstallDirDisplay || 'the active Node.js directory');
  const lines = [
    c.bold(theme.warn('Windows In-Place Node.js Upgrade (Manual Handoff Required)')),
    '',
    theme.text(`hm is currently running under ${dir}. Exit hm before running the upgrade so Windows releases node.exe.`),
  ];
  const command = windowsNodeUpgradeCommand(plan);
  if (command) lines.push('', theme.accent2(`[c] Copy command: ${command}`));
  if (plan.error) {
    lines.push('', theme.warn(`Note: ${sanitizeText(plan.error)}`));
  }
  if (lockCheck?.warning) {
    lines.push('', theme.warn(sanitizeText(lockCheck.warning)));
    for (const proc of lockCheck.lockHolders || []) {
      lines.push(`  • PID ${proc.pid}: ${sanitizeText(proc.hint || 'node.exe')}`);
    }
  }
  const rawCmds = command ? [command] : Array.isArray(item?.nodeRuntime?.upgradeCommands) && item.nodeRuntime.upgradeCommands.length > 0
    ? item.nodeRuntime.upgradeCommands
    : Array.isArray(item?.nodeRuntime?.upgrade?.commands) && item.nodeRuntime.upgrade.commands.length > 0
      ? item.nodeRuntime.upgrade.commands
      : [];
  const { commands: safeCmds, withheldWinget } = sanitizeWindowsManualCommands(rawCmds, {
    wingetExe: plan.wingetExe,
    wingetTrusted: plan.wingetTrusted,
  });
  const wingetTextOpts = {
    wingetExe: plan.wingetExe,
    wingetTrusted: plan.wingetTrusted,
    managerId: plan.selfLock?.managerId,
  };
  const safeGuidance = sanitizeWindowsGuidanceText(item?.updateGuidance, wingetTextOpts);
  const rawNotes = Array.isArray(item?.nodeRuntime?.upgradeNotes) && item.nodeRuntime.upgradeNotes.length > 0
    ? item.nodeRuntime.upgradeNotes
    : Array.isArray(item?.nodeRuntime?.upgrade?.notes)
      ? item.nodeRuntime.upgrade.notes
      : [];
  const notes = rawNotes
    .filter(Boolean)
    .map((note) => sanitizeWindowsGuidanceText(note, wingetTextOpts))
    .filter(Boolean);
  if (safeCmds.length > 0) {
    const usesPowerShell = safeCmds.some((cmd) => cmd.startsWith("& '"));
    lines.push(
      '',
      c.bold(theme.text(usesPowerShell ? 'Commands to run in PowerShell after exiting hm:' : 'Commands to run after exiting hm:'))
    );
    for (const cmd of safeCmds) lines.push(`  $ ${theme.accent2(sanitizeText(cmd))}`);
    if (withheldWinget) {
      lines.push(`  • ${theme.subtle('Bare winget commands were withheld because a trusted winget.exe could not be resolved outside the current directory.')}`);
    }
    for (const note of notes) lines.push(`  • ${theme.subtle(sanitizeText(note))}`);
  } else if (withheldWinget) {
    const officialHint = plan.selfLock?.managerId === 'official'
      ? ' Download the official Node.js LTS installer from https://nodejs.org, or switch to fnm, Volta, or mise.'
      : ' Change to a safe directory, download the Node.js LTS installer from https://nodejs.org, or switch to fnm, Volta, or mise.';
    lines.push(
      '',
      theme.subtle(`WinGet command withheld because a trusted winget.exe could not be resolved outside the current directory.${officialHint}`)
    );
  } else if (safeGuidance) {
    lines.push('', theme.subtle(sanitizeText(safeGuidance)));
    for (const note of notes) {
      if (!safeGuidance.includes(note)) lines.push(`  • ${theme.subtle(sanitizeText(note))}`);
    }
  }
  lines.push('', theme.subtle(sanitizeText(plan.sideBySideOptions?.summary || '')));
  return lines;
}

/**
 * Check whether upgrading `item` hits Windows in-place Node.js self-lock; if so, open the
 * TUI choice modal (detached PowerShell handoff vs side-by-side version manager migration)
 * and return `true`. Returns `false` for macOS, Linux, WSL, and Windows side-by-side managers.
 *
 * @param {{
 *   item: Record<string, any> | null | undefined,
 *   state: Record<string, any>,
 *   core: Record<string, any>,
 *   services?: Record<string, any>,
 *   opts?: Record<string, any>,
 * }} params
 * @returns {Promise<boolean>}
 */
export async function maybeOpenWindowsNodeHandoff({ item, state, core, services = {}, opts = {} }) {
  if (!item || (item.id !== 'util-node' && !opts.forceNodeTarget)) return false;
  const env = opts.env || core?.env || process.env;
  const platform = opts.platform ?? services?.winNodeHandoffPlatform;
  const execPath = opts.execPath ?? services?.winNodeHandoffExecPath;
  const realpathSync = opts.realpathSync ?? services?.winNodeHandoffRealpathSync;

  const selfLock = detectWindowsNodeSelfLock(item, { platform, execPath, realpathSync, env });
  if (!selfLock.selfLocked) return false;

  const myGen = ++handoffProbeGen;
  const originTab = state.tab;
  const originTabFilter = state.tabFilter?.installed;
  const originTopModal = getTopActiveModal(state);
  const originSelIdx = typeof core?.getActiveSelectionIdx === 'function' ? core.getActiveSelectionIdx() : null;
  const originActiveId =
    !opts.forceNodeTarget && typeof core?.getActiveItem === 'function'
      ? core.getActiveItem('installed')?.id ?? null
      : null;

  const queryLocks = typeof services?.queryWindowsNodeLockHolders === 'function'
    ? services.queryWindowsNodeLockHolders
    : queryWindowsNodeLockHolders;
  const lockCheck = await queryLocks(selfLock.targetInstallDir, {
    platform,
    targetInstallDirDisplay: selfLock.targetInstallDirDisplay,
    currentPid: opts.parentPid ?? services?.winNodeHandoffParentPid,
    env,
    powershellBin: opts.powershellBin ?? services?.winNodeHandoffPowerShellBin,
    realpathSync,
  });

  const curSelIdx = typeof core?.getActiveSelectionIdx === 'function' ? core.getActiveSelectionIdx() : null;
  const curActiveId =
    !opts.forceNodeTarget && typeof core?.getActiveItem === 'function'
      ? core.getActiveItem('installed')?.id ?? null
      : null;

  // Discard stale probe results if the user switched tabs, moved selection, opened any TUI overlay (e.g. Help), or started a newer probe.
  if (
    myGen !== handoffProbeGen ||
    core?.isExited?.() ||
    state.tab !== originTab ||
    state.tabFilter?.installed !== originTabFilter ||
    getTopActiveModal(state) !== originTopModal ||
    (originSelIdx !== null && curSelIdx !== originSelIdx) ||
    (originActiveId !== null && curActiveId !== originActiveId)
  ) {
    return true;
  }

  const plan = buildWindowsNodeHandoffPlan(item, {
    platform,
    execPath,
    parentPid: opts.parentPid ?? services?.winNodeHandoffParentPid,
    relaunch: true,
    lockHolders: lockCheck.lockHolders,
    powershellBin: opts.powershellBin ?? services?.winNodeHandoffPowerShellBin,
    wingetBin: opts.wingetBin ?? services?.winNodeHandoffWingetBin,
    hmEntryScript: opts.hmEntryScript ?? services?.winNodeHandoffHmEntryScript,
    resolveWindowsCommand: opts.resolveWindowsCommand ?? services?.resolveWindowsCommand,
    resolveWindowsPowerShellExe: opts.resolveWindowsPowerShellExe ?? services?.resolveWindowsPowerShellExe,
    realpathSync,
    env,
  });

  const holders = Array.isArray(lockCheck.lockHolders) ? lockCheck.lockHolders : [];
  const lockCheckUnverified = !lockCheck?.available || Boolean(lockCheck?.incomplete);
  const defaultCancel = Boolean(opts.defaultCancel) || holders.length > 0 || lockCheckUnverified;
  const actions = [];

  if (plan.canHandoff) {
    actions.push({
      label: 'Continue with detached Windows upgrade',
      hint: 'exits hm, runs winget, relaunches hm',
      run: () => {
        state.confirm = {
          title: 'Detached Windows Node.js Upgrade',
          destructive: defaultCancel,
          selected: defaultCancel ? 1 : 0,
          scrollOffset: 0,
          lines: buildTuiDetachedUpgradeConfirmLines(plan, lockCheck),
          onConfirm: () => executeTuiDetachedNodeHandoff({ plan, core, services, state, doctorPlan: opts.doctorPlan || null, env }),
        };
        core.render();
      },
    });
  }
  const command = windowsNodeUpgradeCommand(plan);
  actions.push({
    label: 'View manual Windows upgrade steps',
    hint: 'exit hm before upgrading MSI/choco',
    run: () => {
      state.textModal = {
        title: 'Node.js Upgrade (Windows MSI Lock)',
        lines: buildManualSelfLockLines(plan, lockCheck, item),
        onCopyCommand: command ? () => core.copyTextToClipboard(command, {
          onResult: (ok) => core.setNotice(ok ? 'ok' : 'warn',
            ok ? 'Copied command. Exit hm before you paste with Ctrl+V.' : 'Clipboard unavailable. Run the command shown after exiting hm.'),
        }) : undefined,
        scrollOffset: 0,
      };
      core.render();
    },
  });

  if (command) {
    actions.push({
      label: 'Copy command & exit hm',
      hint: 'paste in PowerShell to upgrade manually',
      run: () => executeTuiDetachedNodeHandoff({ plan, core, services, state, env, copyOnly: true }),
    });
  }

  for (const mgr of plan.sideBySideOptions.managers) {
    actions.push({
      label: `Switch to ${mgr.label} (side-by-side)`,
      hint: 'avoids Windows MSI file locks',
      run: () => {
        state.textModal = {
          title: `Migrate Node.js to ${mgr.label}`,
          lines: formatTuiSideBySideManagerLines(mgr, plan.sideBySideOptions),
          scrollOffset: 0,
        };
        core.render();
      },
    });
  }

  if (holders.length > 0) {
    actions.push({
      label: `Inspect detected node.exe lock holders (${holders.length})`,
      hint: 'PIDs & hints — MSI may prompt to close',
      run: () => {
        state.textModal = {
          title: `Node.js Lock Holders (${holders.length})`,
          lines: formatTuiLockHoldersLines(plan, lockCheck),
          scrollOffset: 0,
        };
        core.render();
      },
    });
  }

  state.actionMenu = {
    title: 'Node.js Upgrade (Windows MSI Lock)',
    subtitle:
      holders.length > 0
        ? `Found ${holders.length} other node.exe lock holder${holders.length === 1 ? '' : 's'} — MSI may prompt to close them`
        : lockCheckUnverified
          ? 'Could not verify other node.exe lock holders — close other Node.js apps or switch to fnm / Volta / mise'
          : 'hm locks node.exe — use detached handoff or switch to fnm / Volta / mise',
    selected: 0,
    actions,
  };
  core.render();
  return true;
}

/**
 * Doctor-tab entry point: route `node-eol` / `node-outdated` Windows self-lock fixes into the
 * detached handoff / side-by-side manager choice modal.
 *
 * @param {Record<string, any> | null | undefined} plan
 * @param {Record<string, any> | null | undefined} item
 * @param {{ state: Record<string, any>, core: Record<string, any>, services?: Record<string, any> }} ctx
 * @returns {Promise<boolean>}
 */
export async function maybeOpenWindowsNodeDoctorHandoff(plan, item, { state, core, services }) {
  if (plan?.kind !== 'node-eol' && plan?.kind !== 'node-outdated') return false;
  const nodeTarget = {
    id: 'util-node',
    nodeRuntime: item?.nodeRuntime,
    activePath: item?.nodeRuntime?.execPath,
    updateAction: { upgradeSteps: plan.upgradeSteps },
  };
  return maybeOpenWindowsNodeHandoff({
    item: nodeTarget,
    state,
    core,
    services,
    opts: { forceNodeTarget: true, defaultCancel: true, doctorPlan: plan },
  });
}

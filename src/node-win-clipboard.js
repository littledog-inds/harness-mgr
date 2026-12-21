import { validateNodeUpgradeSteps } from './doctor-fix-node.js';
import { hostProbesAllowed } from './node-win-paths.js';
import { copyToClipboardAsync } from './platform.js';

/** Rebuild the paste payload from validated argv. Never copy display text or manual guidance. */
export function windowsNodeUpgradeCommand(plan) {
  const step = plan?.upgradeStep;
  if (!plan?.selfLocked || !plan.wingetTrusted || !plan.wingetExe || !validateNodeUpgradeSteps('winget', [step]).ok) return null;
  return [step.cmd, ...step.args].join(' ');
}

/**
 * The platform helper resolves System32\\clip.exe and pipes stdin with shell: false.
 * Use it directly after terminal restoration, when TUI notice callbacks are disabled.
 * @param {ReturnType<typeof import('./node-win-handoff.js').buildWindowsNodeHandoffPlan>} plan
 * @param {{ copyToClipboardAsync?: typeof copyToClipboardAsync, signal?: AbortSignal, env?: Record<string, string> }} [opts]
 */
export async function copyWindowsNodeUpgrade(plan, opts = {}) {
  const command = windowsNodeUpgradeCommand(plan);
  if (!command || opts.signal?.aborted || !hostProbesAllowed() || !hostProbesAllowed(opts.env)) return null;
  const copy = opts.copyToClipboardAsync || copyToClipboardAsync;
  let copied = false;
  try {
    copied = await copy(command, { signal: opts.signal });
  } catch {
    // An unavailable clipboard must not block the detached upgrade or expose helper errors.
  }
  return {
    copied,
    message: copied
      ? `[hm] Copied upgrade command to clipboard. For a manual upgrade after hm exits, press Ctrl+V in PowerShell and run: ${command}`
      : `[hm] Clipboard unavailable. For a manual upgrade after hm exits, run in PowerShell: ${command}`,
  };
}

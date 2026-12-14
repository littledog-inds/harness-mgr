import { IS_WIN } from '../platform.js';
import { registerForceExitHook } from '../runtime-lifecycle.js';
import { terminateChildProcess } from '../subprocess.js';

export const activeStreamingChildren = new Set();

/**
 * Synchronously force-kill every active `runStreamingCommand` child process / detached process group.
 * Called on force-exit so live detached children trapping SIGTERM cannot survive and continue mutating state,
 * without ever signaling an already-reaped PID/PGID after leader exit.
 */
export function forceKillActiveStreamingProcesses() {
  let killed = 0;
  for (const entry of Array.from(activeStreamingChildren)) {
    const { child, detached } = entry;
    if (entry.killEscalationTimer) {
      clearTimeout(entry.killEscalationTimer);
      entry.killEscalationTimer = null;
    }
    activeStreamingChildren.delete(entry);
    if (!child || !child.pid) continue;
    const leaderExited =
      Boolean(entry.leaderExited) ||
      typeof child.exitCode === 'number' ||
      typeof child.signalCode === 'string';
    if (leaderExited) {
      // Best-effort pipe teardown: the leader already exited, so there is nothing left to stop.
      try { child.stdout?.destroy(); } catch { /* stream already closed */ }
      try { child.stderr?.destroy(); } catch { /* stream already closed */ }
      continue;
    }
    killed += 1;
    terminateChildProcess(child, { isWin: IS_WIN, sync: true, detached });
  }
  return killed;
}

registerForceExitHook(forceKillActiveStreamingProcesses);

/**
 * Kill a child process and its entire process tree cleanly (Windows taskkill /T /F, Linux/macOS process group -pid).
 *
 * @feature subprocess
 * @boundary Terminates active streaming child processes and their process trees cleanly via taskkill /T /F on Windows or process-group signals on POSIX.
 */
export function killProcessTree(child) {
  terminateChildProcess(child, { isWin: IS_WIN, graceMs: 1500 });
}

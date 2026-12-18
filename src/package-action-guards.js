import { isUnvettedDiscoverItem } from './discover-feeds-schema.js';

export function checkDiscoverInstallTrust(harness, onLine) {
  if (!isUnvettedDiscoverItem(harness)) return null;
  const msg = `[${harness?.name || 'feed-item'}] Unvetted feed item cannot trigger automatic install execution.`;
  if (typeof onLine === 'function') onLine(msg, true);
  return { ok: false, skipped: true, unvettedBlocked: true, error: msg };
}

export async function checkOfflinePackageAction(label, onLine, opts = {}) {
  const { isOfflineMode } = await import('./net.js');
  if (!isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) return null;
  const msg = 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); package-manager actions are disabled.';
  if (typeof onLine === 'function') {
    onLine(`[${label || 'harness'}] ${msg}`, true);
  }
  return { ok: false, offline: true, skipped: true, code: 1, error: msg };
}

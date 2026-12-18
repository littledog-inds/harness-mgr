import { isUnvettedDiscoverItem } from './discover-feeds-schema.js';

// Presentation keys only. Keep scan, sorting and update eligibility independent of badge wording.
function entry(full, compact, explanation, icon, tone) {
  return Object.freeze({ full, compact, explanation, icon, tone });
}

export const STATUS_VOCAB = Object.freeze({
  'up-to-date': entry('current', 'current', 'latest version installed', 'ok', 'ok'),
  outdated: entry('update', 'update', 'update available', 'update', 'warn'),
  'outdated-manual': entry('manual update', 'by hand', 'update manually', 'update', 'info'),
  'app-managed': entry('app-managed', 'via app', 'updates with the desktop app', 'auto', 'info'),
  installed: entry('installed', 'installed', 'already installed', 'ok', 'ok'),
  'not-installed': entry('available', 'available', 'available to install', 'avail', 'muted'),
  unvetted: entry('unvetted', 'unvetted', 'unvetted feed item, inspect only', 'warn', 'warn'),
  partial: entry('partial', 'partial', 'part of this pack is installed', 'warn', 'warn'),
  ahead: entry('ahead', 'ahead', 'newer than the published version', 'ahead', 'accent2'),
  'needs-repair': entry('repair', 'repair', 'needs repair', 'error', 'err'),
  'not-in-path': entry('off PATH', 'off PATH', 'not on PATH', 'pathOff', 'warn'),
  pinned: entry('pinned', 'pinned', 'version pinned', 'ahead', 'accent2'),
  'shim-only': entry('shim only', 'shim', 'only a launcher was found', 'shim', 'muted'),
  running: entry('running', 'running', 'app is running', 'run', 'ok'),
  configured: entry('configured', 'configured', 'configuration found', 'ok', 'ok'),
  unconfigured: entry('not configured', 'no config', 'no configuration found', 'avail', 'muted'),
  missing: entry('missing config', 'missing', 'configuration is missing', 'warn', 'warn'),
  override: entry('override', 'override', 'copies differ', 'auto', 'accent2'),
  unverified: entry('unverified', 'unchecked', 'copies were too large to compare', 'warn', 'warn'),
  unknown: entry('unknown', 'unknown', 'version status unknown', null, 'muted'),
});

export function statusEntry(key) {
  if (key === 'managed') return STATUS_VOCAB.installed;
  return Object.hasOwn(STATUS_VOCAB, key) ? STATUS_VOCAB[key] : STATUS_VOCAB.unknown;
}

export function discoverStatusKey(item) {
  if (isUnvettedDiscoverItem(item)) return 'unvetted';
  return item.alreadyInstalled ? 'installed' : item.partialMatch ? 'partial' : 'not-installed';
}

export function resolveStatusBadgeKey(item) {
  const status = item?.updateStatus;
  if (item?.itemKind === 'skill' && ['override', 'unverified'].includes(item.duplicateStatus)) return item.duplicateStatus;
  if (item?.itemKind === 'app') return item.runtime?.running ? 'running' : 'installed';
  if (item?.itemKind === 'cli' && !item.updateAction?.cmd && (item.packageManager === 'app-bundle' ||
      /^(?:app bundle|desktop app)/.test(item.source || '')) && ['managed', 'outdated'].includes(status)) return 'app-managed';
  if (status === 'outdated' && !item.updateAction?.cmd) return 'outdated-manual';
  return status === 'managed' ? 'installed' : status;
}

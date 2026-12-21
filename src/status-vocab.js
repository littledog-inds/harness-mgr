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
  installed: entry('installed', 'installed', 'already installed', 'installed', 'subtle'),
  'not-installed': entry('available', 'available', 'available to install', 'avail', 'muted'),
  'detection-off': entry('desktop detection off', 'scan off', 'desktop app detection is off', 'warn', 'warn'),
  unvetted: entry('unvetted', 'unvetted', 'unvetted feed item, inspect only', 'warn', 'warn'),
  partial: entry('partial pack installed', 'partial', 'part of this pack is installed', 'warn', 'warn'),
  ahead: entry('ahead', 'ahead', 'newer than the published version', 'ahead', 'ahead'),
  'needs-repair': entry('repair', 'repair', 'needs repair', 'error', 'err'),
  'not-in-path': entry('off PATH', 'off PATH', 'not on PATH', 'pathOff', 'warn'),
  pinned: entry('pinned', 'pinned', 'version pinned', 'ahead', 'ahead'),
  'shim-only': entry('shim only', 'shim', 'only a launcher was found', 'shim', 'muted'),
  workspace: entry('workspace-relative', 'workspace', 'the executable depends on the active workspace', 'auto', 'info'),
  running: entry('running', 'running', 'app is running', 'run', 'live'),
  configured: entry('configured', 'set up', 'configuration found', 'auto', 'info'),
  unconfigured: entry('not configured', 'no config', 'no configuration found', 'avail', 'muted'),
  missing: entry('missing config', 'missing', 'configuration is missing', 'warn', 'warn'),
  override: entry('override (modified)', 'override', 'copies differ', 'auto', 'accent2'),
  unverified: entry('unverified (large file)', 'unchecked', 'copies were too large to compare', 'warn', 'warn'),
  identical: entry('duplicate (identical)', 'duplicate', 'the skill copies match', 'dup', 'warn'),
  unknown: entry('unknown', 'unknown', 'version status unknown', null, 'muted'),
});

export function statusEntry(key) {
  if (key === 'managed') return STATUS_VOCAB.installed;
  return Object.hasOwn(STATUS_VOCAB, key) ? STATUS_VOCAB[key] : STATUS_VOCAB.unknown;
}

export function discoverStatusKey(item, detectDesktopApps = true) {
  if (isUnvettedDiscoverItem(item)) return 'unvetted';
  if (item.discoverKind === 'app' && detectDesktopApps === false) return 'detection-off';
  return item.alreadyInstalled ? 'installed' : item.partialMatch ? 'partial' : 'not-installed';
}

export function resolveStatusBadgeKey(item) {
  const status = item?.updateStatus;
  if (status === 'managed' && item?.itemKind === 'lsp' &&
      (item.lsp?.workspaceRelative || item.lsp?.status === 'workspace-relative')) return 'workspace';
  if (item?.itemKind === 'skill' && ['override', 'unverified'].includes(item.duplicateStatus)) return item.duplicateStatus;
  if (item?.itemKind === 'app') return item.runtime?.running ? 'running' : 'installed';
  if (item?.itemKind === 'cli' && !item.updateAction?.cmd && (item.packageManager === 'app-bundle' ||
      (status === 'managed' && (item.managedByApp || item.packageManager === 'ide-extension')) ||
      /^(?:app bundle|desktop app)/.test(item.source || '')) && ['managed', 'outdated'].includes(status)) return 'app-managed';
  if (status === 'outdated' && !item.updateAction?.cmd) return 'outdated-manual';
  return status === 'managed' ? 'installed' : status;
}

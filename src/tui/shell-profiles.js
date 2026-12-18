// Pure TUI helpers for the Ecosystem "Shell Profiles" section (issue #668).
// No filesystem or network I/O: profile data (already secret-free) comes from `state.shellProfiles`.

import { c, theme, icons, sanitizeText, truncateVisible } from '../ansi.js';
import { formatBytes } from '../updater.js';
import { fitActionHints } from './hints.js';

const MAX_PATHS_SHOWN = 8;

/** Drift status to a short label. */
export function shellDriftText(status) {
  switch (status) {
    case 'in-sync': return 'in sync';
    case 'changed': return 'changed since backup';
    case 'missing': return 'deleted since backup';
    case 'not-backed-up': return 'not backed up';
    case 'none': return 'absent';
    default: return 'unknown';
  }
}

/**
 * Ecosystem rows for profiles that exist (or existed in a backup). Absent profiles stay out of the list.
 *
 * @param {any[]} profiles
 */
export function buildShellProfileRows(profiles) {
  const rows = [];
  for (const p of Array.isArray(profiles) ? profiles : []) {
    const drift = p?.drift?.status || 'unknown';
    if (!p?.exists && drift !== 'missing') continue;
    const subtitle = `${shellPathEnvText(p)} · ${shellDriftText(drift)}`;
    rows.push({
      key: `shell:${p.id}`,
      kind: 'shell',
      name: p.displayPath || p.name,
      harnessId: 'shell',
      harnessIds: [],
      hasIssue: false,
      issueReason: null,
      statusRank: drift === 'changed' || drift === 'missing' ? 2 : 3,
      path: p.path,
      isAuth: false,
      source: p.shell || 'shell',
      subtitle,
      detail: [...(p.pathAdditions || []), ...(p.aiEnvNames || [])].join(' '),
      shell: p,
    });
  }
  return rows;
}

/**
 * `PATH+3 · AI env 2` summary for the PATH / AI ENV column; the AI part is omitted when no AI variable is set.
 *
 * @param {any} profile
 * @returns {string}
 */
export function shellPathEnvText(profile) {
  const pathCount = Array.isArray(profile?.pathAdditions) ? profile.pathAdditions.length : 0;
  const aiCount = Array.isArray(profile?.aiEnvNames) ? profile.aiEnvNames.length : 0;
  return aiCount > 0 ? `PATH+${pathCount} · AI env ${aiCount}` : `PATH+${pathCount}`;
}

/** Status cell for the list pane. */
export function renderShellStatus(row) {
  const status = row.shell?.drift?.status || 'unknown';
  if (status === 'in-sync') return theme.ok(`${icons.ok} in sync`);
  if (status === 'changed') return theme.warn(`${icons.warn} changed`);
  if (status === 'missing') return theme.warn(`${icons.warn} deleted`);
  if (status === 'not-backed-up') return theme.muted(`${icons.avail} no backup`);
  return theme.muted('· —');
}

/** Kind badge for the list pane. */
export function renderShellBadge(row) {
  const status = row.shell?.drift?.status;
  return status === 'changed' || status === 'missing' ? theme.warn(`${icons.warn} shell`) : theme.accent2(`${icons.cli} shell`);
}

/**
 * Inspector lines for one profile. Values of AI variables are never shown; only their names.
 *
 * @param {any} row
 * @param {number} innerW
 * @param {{ sep: string, kvRow: (label: string, value: string, w: number) => string, isPopup?: boolean, fitHints?: typeof fitActionHints }} helpers
 */
export function renderShellInspector(row, innerW, helpers) {
  const p = row.shell || {};
  const out = [];
  out.push(` ${c.bold(theme.text(sanitizeText(p.displayPath || row.name)))} ${theme.muted(`· ${sanitizeText(p.shell || 'shell')} profile`)}`);
  out.push(helpers.sep);
  out.push(helpers.kvRow('Size', theme.text(p.exists ? formatBytes(p.size || 0) : '—'), innerW));
  out.push(helpers.kvRow('Modified', theme.text(p.modified ? sanitizeText(p.modified.slice(0, 19).replace('T', ' ')) : '—'), innerW));
  if (p.isSymlink) out.push(helpers.kvRow('Link', theme.muted('symlink (followed)'), innerW));
  const drift = p.drift || {};
  const driftStyle = drift.status === 'in-sync' ? theme.ok : drift.status === 'changed' || drift.status === 'missing' ? theme.warn : theme.muted;
  out.push(helpers.kvRow('Backup', driftStyle(shellDriftText(drift.status)), innerW));
  if (drift.snapshotId) out.push(helpers.kvRow('Snapshot', theme.muted(sanitizeText(drift.snapshotId)), innerW));
  if (p.truncated) out.push(helpers.kvRow('Note', theme.warn('file larger than the viewer limit'), innerW));
  if (p.error) out.push(helpers.kvRow('Error', theme.warn(sanitizeText(p.error)), innerW));

  out.push('');
  out.push(' ' + c.bold(theme.subtle('PATH additions')));
  const paths = Array.isArray(p.pathAdditions) ? p.pathAdditions : [];
  if (paths.length === 0) out.push(`   ${theme.muted('none detected')}`);
  for (const entry of paths.slice(0, MAX_PATHS_SHOWN)) {
    out.push(truncateVisible(`   ${theme.text(sanitizeText(entry))}`, innerW));
  }
  if (paths.length > MAX_PATHS_SHOWN) out.push(`   ${theme.muted(`+${paths.length - MAX_PATHS_SHOWN} more`)}`);

  out.push('');
  out.push(' ' + c.bold(theme.subtle('AI environment variables')));
  const names = Array.isArray(p.aiEnvNames) ? p.aiEnvNames : [];
  if (names.length === 0) out.push(`   ${theme.muted('none detected')}`);
  for (const name of names.slice(0, MAX_PATHS_SHOWN)) {
    out.push(truncateVisible(`   ${theme.text(sanitizeText(name))} ${theme.muted('= [REDACTED]')}`, innerW));
  }
  if (names.length > MAX_PATHS_SHOWN) out.push(`   ${theme.muted(`+${names.length - MAX_PATHS_SHOWN} more`)}`);

  if (!helpers.isPopup) {
    out.push('');
    // Only offer restore when the profile has a backup.
    const hints = [];
    if (p.exists) hints.push({ key: 'v', label: 'preview', short: 'view', style: theme.subtle });
    hints.push(
      { key: 'd', label: 'diff vs backup', short: 'diff', style: theme.subtle },
      { key: 'h', label: 'history', short: 'hist', style: theme.subtle },
      drift.snapshotId ? { key: 'u', label: 'restore', style: theme.warn } : { key: 'r', label: 'refresh', style: theme.subtle },
      { key: 'Enter', label: 'actions' }
    );
    out.push((helpers.fitHints ?? fitActionHints)(hints, innerW));
  }
  return out;
}

/**
 * Enter-menu actions for a shell profile. Callbacks are supplied by the TUI action layer.
 *
 * @param {any} item
 * @param {Record<string, any>} cb
 */
export function buildShellActionMenuEntries(item, cb = {}) {
  const p = item.shell || {};
  const name = sanitizeText(p.displayPath || item.name);
  const actions = [];
  if (p.exists) {
    actions.push({ id: 'preview', label: `Preview ${name} (redacted)`, hint: '[v]', run: () => cb.onPreview?.(item) });
  }
  const hasBackup = Boolean(p.drift?.snapshotId);
  actions.push({
    id: 'diff',
    label: 'Diff against latest backup',
    hint: hasBackup ? '[d]' : 'no backup yet',
    run: () => cb.onShellDiff?.(item),
  });
  actions.push({ id: 'history', label: 'Open Time Machine history', hint: '[h]', run: () => cb.onShellHistory?.(item) });
  if (hasBackup) {
    actions.push({ id: 'restore', label: 'Restore from latest backup', hint: '[u]', run: () => cb.onShellRestore?.(item) });
  }
  if (p.exists && cb.onOpen) {
    actions.push({ id: 'open', label: `Open ${name}`, hint: '[o]', run: () => cb.onOpen(p.path, { item }) });
  }
  if (p.path && cb.onCopyPath) {
    actions.push({ id: 'copy-path', label: 'Copy path', hint: name, run: () => cb.onCopyPath(p.path, item) });
  }
  return actions;
}

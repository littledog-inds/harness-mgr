// Derive keyboard context from the same filtered list and canonical selection as the table.
import { sanitizeText, stripAnsi, truncateVisible, visibleLength } from '../ansi.js';
import { redactSecretsText } from '../redaction.js';
import { discoverStatusKey, resolveStatusBadgeKey, statusEntry } from '../status-vocab.js';
import { getWslHarnessStatus } from '../wsl.js';
import { getCanonicalTabIndex } from './state.js';
import { resolveItemFixTier } from './doctor-shared.js';
import { configStatusKey } from './ecosystem/badges.js';

export function selectedRow(state, tabId, list) {
  const index = state?.selected?.[getCanonicalTabIndex(tabId)] || 0;
  return list[Math.max(0, Math.min(index, list.length - 1))];
}

function clean(value) {
  return sanitizeText(redactSecretsText(stripAnsi(String(value || '')))).replace(/[\n\u2028\u2029]/g, ' ').trim();
}

function describe(state, tabId, row) {
  if (tabId === 'doctor') {
    if (row.kind === 'path-pending-restart') return 'restart to refresh PATH';
    const tier = resolveItemFixTier(row);
    if (tier === 'manual-guided') return 'manual steps needed';
    return tier === 'confirm-with-diff' ? 'review changes before fixing' : 'check the suggested fix';
  }
  if (tabId === 'ecosystem') {
    if (row.isDisabled || row.hook?.enabled === false) return 'disabled';
    if (row.issueReason === 'missing cfg') return statusEntry('missing').explanation;
    if (row.issueReason) return row.issueReason;
    if (row.kind === 'config') return statusEntry(configStatusKey(row)).explanation;
    if (row.duplicateStatus === 'override') return statusEntry('override').explanation;
    if (row.kind === 'skill') return statusEntry('installed').explanation;
    if (row.kind === 'lsp') return row.lsp?.inPath ? 'on PATH' : 'relative to the workspace';
    if (row.kind === 'rule') return row.rule?.scope === 'workspace' ? 'workspace rule' : 'global rule';
    if (row.kind === 'shell') return 'shell startup profile';
    if (row.kind === 'statusline' && !row.statusline?.configured) return 'default status line';
    return statusEntry('configured').explanation;
  }
  if (tabId === 'discover') {
    if (row.archived) return 'archived by the author';
    return statusEntry(discoverStatusKey(row, state.detectDesktopApps)).explanation;
  }
  if (row.kind === 'distro') return `WSL ${row.distro.state || 'unknown'}`;
  if (row.kind === 'wsl-lsp') {
    const lsp = row.lsp;
    if (lsp.opencodeDisabled) return 'disabled in WSL';
    if (lsp.workspaceRelative) return 'relative to the workspace';
    if (lsp.installed === false) return 'missing in WSL';
    return lsp.onPath ? 'on WSL PATH' : 'off WSL PATH';
  }
  if (row.kind === 'wsl-harness') {
    const host = state.harnesses?.find((h) => h.id === row.harness.id);
    const status = getWslHarnessStatus(row.harness, host);
    return statusEntry(status).explanation + ' in WSL';
  }
  const key = resolveStatusBadgeKey(row);
  const explanation = statusEntry(key).explanation;
  const version = clean(row.latestVersion);
  if (key === 'outdated-manual') {
    const via = /^(?:PATH|apt|brew|cargo|winget|npm|scoop|pipx|uv)$/i.test(row.source) ? ` via ${row.source}` : '';
    return (version ? `${version} available - ` : '') + explanation + via;
  }
  if (key === 'outdated' && version) return `${version} available`;
  return explanation;
}

/** @returns {string} One line, preserving the explanation before spending extra cells on a long name. */
export function selectionContext(state, tabId, row, width) {
  if (!row || state.loading || state.busy || width < 8) return '';
  const name = clean(row.title || row.name || row.harness?.name || row.lsp?.name || row.distro?.name || row.id);
  let detail = clean(describe(state, tabId, row));
  if (visibleLength(detail) + Math.min(5, visibleLength(name)) + 2 > width) {
    if (tabId === 'installed' && row.itemKind && !row.kind) detail = statusEntry(resolveStatusBadgeKey(row)).compact;
    if (tabId === 'ecosystem' && row.kind === 'skill' && detail === statusEntry('installed').explanation) {
      detail = statusEntry('installed').compact;
    }
    if (tabId === 'discover' && !row.archived) detail = statusEntry(discoverStatusKey(row, state.detectDesktopApps)).compact;
    if (tabId === 'doctor') {
      detail = row.kind === 'path-pending-restart' ? 'restart' :
        resolveItemFixTier(row) === 'manual-guided' ? 'manual fix' : 'review';
    }
  }
  if (!name) return truncateVisible(detail, width);
  const nameW = Math.max(5, width - visibleLength(detail) - 2);
  return truncateVisible(`${truncateVisible(name, nameW)}: ${detail}`, width);
}

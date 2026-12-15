// Pure TUI helpers for Doctor LSP findings (`lsp-broken`, `lsp-off-path`, `lsp-unwired`).

import path from 'node:path';
import { c, theme, sanitizeText } from '../ansi.js';

const LSP_HARNESS_LABEL_BY_ID = Object.freeze({
  opencode: 'OpenCode',
  claude: 'Claude Code',
});

function formatMissingLspHarnesses(missingHarnesses) {
  if (!Array.isArray(missingHarnesses) || missingHarnesses.length === 0) return '';
  return missingHarnesses
    .map((id) => LSP_HARNESS_LABEL_BY_ID[String(id || '').toLowerCase()] || String(id || ''))
    .filter(Boolean)
    .join(', ');
}

/**
 * Append inspector lines and action hints for Doctor LSP items.
 * @param {string} kind
 * @param {Record<string, any>} item
 * @param {string[]} content
 * @param {string[]} actionRows
 * @param {number} innerW
 * @param {{ sep: string, kvRow: (label: string, value: string, w: number) => string, pushWrapped: (...args: any[]) => void }} helpers
 * @returns {boolean} true if `kind` was handled.
 */
export function appendDoctorLspInspector(kind, item, content, actionRows, innerW, { sep, kvRow, pushWrapped }) {
  if (kind === 'lsp-broken') {
    const lsp = item.lsp || {};
    content.push(` ${c.bold(theme.err(sanitizeText(lsp.name || item.title)))} ${theme.muted('· missing LSP')}`);
    content.push(sep);
    if (lsp.language) content.push(kvRow('Language', theme.accent2(sanitizeText(lsp.language)), innerW));
    if (lsp.command) content.push(kvRow('Command', theme.warn(sanitizeText(lsp.command)), innerW));
    if (lsp.source) content.push(kvRow('Source', theme.subtle(sanitizeText(lsp.source)), innerW));
    if (item.path) content.push(kvRow('Config', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    actionRows.push(
      `${theme.keyCap('f')} ${theme.accent2('install')}  ${theme.keyCap('i')} ${theme.accent2('discover')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('v')} ${theme.text('preview')}`
    );
    return true;
  }
  if (kind === 'lsp-off-path') {
    const lsp = item.lsp || {};
    content.push(` ${c.bold(theme.warn(sanitizeText(lsp.name || item.title)))} ${theme.muted('· LSP off PATH')}`);
    content.push(sep);
    if (lsp.language) content.push(kvRow('Language', theme.accent2(sanitizeText(lsp.language)), innerW));
    if (item.path) content.push(kvRow('Binary', theme.subtle(sanitizeText(item.path)), innerW));
    if (item.addPathDir) content.push(kvRow('Dir', theme.warn(sanitizeText(item.addPathDir)), innerW));
    content.push('');
    pushWrapped(content, 'Language server binary exists on disk, but its directory is not on your PATH.', innerW, theme.subtle);
    actionRows.push(`${theme.keyCap('p')} ${theme.text('add to PATH')}  ${theme.keyCap('i')} ${theme.accent2('discover')}`);
    return true;
  }
  if (kind === 'lsp-unwired') {
    const lsp = item.lsp || {};
    const missingSummary = formatMissingLspHarnesses(item.missingHarnesses);
    const manualOnly = Boolean(item.manualOnly || item.scriptShim || item.fixTier === 'manual-guided');
    content.push(` ${c.bold((manualOnly ? theme.accent2 : theme.warn)(sanitizeText(lsp.name || item.title)))} ${theme.muted(manualOnly ? '· manual LSP wiring' : '· unwired LSP')}`);
    content.push(sep);
    if (lsp.language) content.push(kvRow('Language', theme.accent2(sanitizeText(lsp.language)), innerW));
    if (lsp.command) content.push(kvRow('Command', theme.subtle(sanitizeText(lsp.command)), innerW));
    if (missingSummary) content.push(kvRow('Missing', (manualOnly ? theme.accent2 : theme.warn)(sanitizeText(missingSummary)), innerW));
    if (item.path) content.push(kvRow('Binary', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(
      content,
      item.detail || 'Installed language server is not configured in detected harnesses.',
      innerW,
      theme.subtle
    );
    actionRows.push(
      manualOnly
        ? `${theme.keyCap('i')} ${theme.accent2('discover')}`
        : `${theme.keyCap('f')} ${theme.accent2('wire')}  ${theme.keyCap('i')} ${theme.accent2('discover')}`
    );
    return true;
  }
  return false;
}

/**
 * Append Enter-menu actions for Doctor LSP items (`lsp-broken`, `lsp-off-path`, `lsp-unwired`).
 * @param {any[]} actions
 * @param {Record<string, any>} item
 * @param {Record<string, any>} helpers
 */
export function appendDoctorLspActions(actions, item, helpers) {
  const {
    confirmApplyDoctorItemFix,
    jumpToDiscoverForInstall,
    previewEcosystemItem,
    openExternalTarget,
    setNotice,
    render,
    confirmAddDirToPath,
  } = helpers;
  if (item.kind === 'lsp-broken') {
    actions.push({
      label: 'Install missing LSP (preview + confirm)',
      hint: '[f] confirm',
      run: () => confirmApplyDoctorItemFix(item),
    });
    actions.push({
      label: 'Install missing LSP in Discover',
      hint: '[i]',
      rank: 2,
      run: () => jumpToDiscoverForInstall('lsp', item.discoverQuery || item.lsp?.command || item.lsp?.name || ''),
    });
    const lspConfigPath = item.lsp?.configPath || item.configPath || null;
    if (lspConfigPath) {
      actions.push({
        label: 'Preview LSP config summary',
        hint: '[v]',
        run: () => previewEcosystemItem({ kind: 'lsp', name: item.title, path: lspConfigPath, lsp: item.lsp }),
      });
    }
    if (item.path) {
      actions.push({
        label: 'Open LSP config location',
        hint: `[o] ${path.basename(item.path)}`,
        tier: 'more',
        run: () => {
          openExternalTarget(item.path, true);
          setNotice('info', `Opened ${path.basename(item.path)}`);
          render();
        },
      });
    }
    return;
  }
  if (item.kind === 'lsp-off-path') {
    if (item.addPathDir) {
      actions.push({
        label: 'Add LSP binary directory to User PATH',
        hint: `[p] ${item.addPathDir}`,
        run: () => confirmAddDirToPath(item.addPathDir, item.lsp?.name || item.title),
      });
    }
    actions.push({
      label: 'View in Discover (LSP)',
      hint: '[i]',
      run: () => jumpToDiscoverForInstall('lsp', item.discoverQuery || item.lsp?.command || item.lsp?.name || ''),
    });
    return;
  }
  if (item.kind === 'lsp-unwired') {
    const manualOnly = Boolean(item.manualOnly || item.scriptShim || item.fixTier === 'manual-guided');
    if (!manualOnly) {
      actions.push({
        label: 'Wire LSP into detected harnesses (diff preview)',
        hint: '[f] confirm',
        run: () => confirmApplyDoctorItemFix(item),
      });
    }
    actions.push({
      label: 'View in Discover (LSP)',
      hint: '[i]',
      run: () => jumpToDiscoverForInstall('lsp', item.discoverQuery || item.lsp?.command || item.lsp?.name || ''),
    });
  }
}

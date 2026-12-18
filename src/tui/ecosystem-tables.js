// Column layouts for the Ecosystem Statuslines (#667) and Shell Profiles (#668) sections (#813).
// Pure rendering: no filesystem or network I/O.
import { c, theme, createTableRowFormatter, sanitizeText } from '../ansi.js';
import { MIN_WIDTH } from './layout.js';
import { shellPathEnvText } from './shell-profiles.js';

/**
 * @typedef {{ columns: {index: number, width: number}[], headerLine: string, renderDataRow: (it: any, isSel: boolean) => string }} SectionTable
 * @typedef {{ statusBadge: (row: any) => string, harnessLabel: (id: string) => string }} SectionTableDeps
 */

/**
 * HARNESS / SCOPE | SETTING | VALUE | STATUS. A broken statusline shows its issue in the error color.
 *
 * @param {number} avail
 * @param {SectionTableDeps} deps
 * @returns {SectionTable}
 */
export function buildStatuslineTable(avail, deps) {
  const statusW = Math.min(14, Math.max(10, Math.floor(avail * 0.18)));
  const srcW = Math.min(24, Math.max(12, Math.floor(avail * 0.28)));
  const keyW = Math.min(26, Math.max(MIN_WIDTH.name, Math.floor(avail * 0.24)));
  const valW = Math.max(6, avail - 3 - srcW - keyW - statusW);
  const formatRow = createTableRowFormatter(avail, [srcW, keyW, valW, statusW]);
  return {
    columns: formatRow.columns,
    headerLine: '  ' + theme.muted(formatRow('HARNESS / SCOPE', 'SETTING', 'VALUE', 'STATUS')),
    renderDataRow: (it, isSel) => {
      const sl = it.statusline || {};
      const srcStr = sanitizeText(it.source || deps.harnessLabel(it.harnessId));
      return formatRow(
        isSel ? c.bold(theme.text(srcStr)) : theme.text(srcStr),
        theme.subtle(sanitizeText(it.name)),
        sl.broken ? theme.err(sanitizeText(sl.issue || sl.detail || 'broken statusline')) : theme.muted(sanitizeText(sl.detail || '')),
        deps.statusBadge(it)
      );
    },
  };
}

/**
 * PROFILE | SHELL | PATH / AI ENV | BACKUP. Only counts of PATH additions and AI variable names reach the row.
 *
 * @param {number} avail
 * @param {SectionTableDeps} deps
 * @returns {SectionTable}
 */
export function buildShellTable(avail, deps) {
  const shellW = Math.min(8, Math.max(5, Math.floor(avail * 0.12)));
  const backupW = Math.min(18, Math.max(11, Math.floor(avail * 0.24)));
  const envW = Math.min(20, avail - 3 - shellW - backupW - MIN_WIDTH.name, Math.max(8, Math.floor(avail * 0.28)));
  const profileW = Math.max(6, avail - 3 - shellW - backupW - envW);
  const formatRow = createTableRowFormatter(avail, [profileW, shellW, envW, backupW]);
  return {
    columns: formatRow.columns,
    headerLine: '  ' + theme.muted(formatRow('PROFILE', 'SHELL', 'PATH / AI ENV', 'BACKUP')),
    renderDataRow: (it, isSel) => {
      const p = it.shell || {};
      const nameStr = sanitizeText(it.name);
      return formatRow(
        isSel ? c.bold(theme.text(nameStr)) : theme.text(nameStr),
        theme.subtle(sanitizeText(p.shell || it.source || 'shell')),
        theme.muted(shellPathEnvText(p)),
        deps.statusBadge(it)
      );
    },
  };
}

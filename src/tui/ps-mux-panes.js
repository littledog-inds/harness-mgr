// Live Agent Panes section helper for the TUI `M` (Processes & RAM) modal (Issue #1078)

import { BOX, c, sanitizeText, theme, truncateVisible } from '../ansi.js';
import { countBlockedMuxPanes, formatTuiAgentStatusBadge } from '../mux/agent-status.js';

/**
 * Render the `Live Agent Panes` section lines for `buildProcessesModal`.
 * Displays urgency-ordered panes with color-independent state badges and a `N waiting` count
 * when one or more panes are blocked.
 *
 * @param {{
 *   muxPanes: readonly any[],
 *   selectedPane: number,
 *   maxRows: number,
 *   innerW: number,
 *   tight: boolean,
 *   isAscii: boolean,
 * }} opts
 * @returns {{ lines: string[], waitingCount: number }}
 */
export function buildProcessesMuxPaneSection({ muxPanes, selectedPane, maxRows, innerW, tight, isAscii }) {
  const waitingCount = countBlockedMuxPanes(muxPanes);
  if (!Array.isArray(muxPanes) || muxPanes.length === 0) {
    return { lines: [], waitingCount: 0 };
  }

  const lines = [];
  const selPaneIdx = Math.max(0, Math.min(Math.floor(Number(selectedPane) || 0), muxPanes.length - 1));
  const paneWindowStart = Math.max(
    0,
    Math.min(selPaneIdx - Math.floor(maxRows / 2), muxPanes.length - maxRows)
  );
  const visiblePanes = muxPanes.slice(paneWindowStart, paneWindowStart + maxRows);

  if (!tight) lines.push('');
  lines.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  const countPart =
    waitingCount > 0
      ? `${theme.muted(`(${muxPanes.length} matched, `)}${c.bold(theme.warn(`${waitingCount} waiting`))}${theme.muted(')')}`
      : theme.muted(`(${muxPanes.length} matched)`);
  lines.push(truncateVisible(` ${c.bold(theme.accent2('Live Agent Panes'))} ${countPart}`, innerW));

  const selGlyph = isAscii ? '>' : '▸';
  for (let i = 0; i < visiblePanes.length; i++) {
    const pane = visiblePanes[i];
    const absIdx = paneWindowStart + i;
    const isSel = absIdx === selPaneIdx;
    const pointer = isSel ? c.bold(theme.accent(selGlyph)) : ' ';
    const backendTag = `[${sanitizeText(pane.backend || 'mux')}]`;
    const statusBadge = formatTuiAgentStatusBadge(pane.agentStatus, { c, theme });
    const paneLabel = sanitizeText(pane.label || pane.paneId || '');
    const cmdLabel = sanitizeText(pane.harnessId || pane.processName || pane.command || '');
    const pidPart = pane.pid ? ` pid ${pane.pid}` : '';
    const rowText = ` ${pointer} ${isSel ? c.bold(theme.accent2(backendTag)) : theme.accent2(backendTag)}${statusBadge ? ` ${statusBadge}` : ''} ${isSel ? c.bold(theme.text(paneLabel)) : theme.text(paneLabel)}${cmdLabel ? ` ${theme.subtle(cmdLabel)}` : ''}${pidPart ? theme.muted(pidPart) : ''}`;
    lines.push(truncateVisible(rowText, innerW));
  }

  return { lines, waitingCount };
}

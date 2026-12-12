// TUI "Recorded Errors" tab of the `!` bug-report modal (#675): recorded error groups, their linked GitHub
// issue, and its last known status. Pure renderer plus small state helpers; the actions live in tui.js.
import { c, theme, BOX, padRight, truncateVisible, visibleLength, getIconMode, paintSelectedRow, renderBox, sanitizeText } from '../ansi.js';
import { countUnfiledErrors, describeIssueStatus, isUnisolatedTestRunner, readErrorJournal } from '../error-journal.js';

/**
 * Load the records the inbox shows (dismissed ones are hidden) and the unfiled count for the footer badge.
 *
 * @param {{ configDir?: string }} [opts]
 * @returns {{ entries: import('../types.js').ErrorJournalEntry[], unfiled: number, ok: boolean }}
 */
export function loadErrorInbox(opts = {}) {
  try {
    if (isUnisolatedTestRunner(opts)) return { entries: [], unfiled: 0, ok: true };
    const read = readErrorJournal(opts);
    const entries = read.entries.filter((e) => e.state !== 'dismissed');
    return { entries, unfiled: countUnfiledErrors(entries), ok: read.ok };
  } catch {
    return { entries: [], unfiled: 0, ok: false };
  }
}

/**
 * Create the inbox sub-state for a bug-report modal.
 *
 * @param {{ configDir?: string }} [opts]
 * @returns {Record<string, any>}
 */
export function createErrorInboxState(opts = {}) {
  const { entries, unfiled } = loadErrorInbox(opts);
  return { entries, unfiled, selected: 0, scrollOffset: 0, busy: null, confirmUpload: false, statusMessage: '', statusKind: 'info' };
}

function statusStyle(status) {
  if (status === 'not uploaded') return theme.warn;
  if (status === 'in progress') return theme.accent2;
  if (status.startsWith('fixed') || status === 'closed') return theme.ok;
  if (status === 'open' || status === 'uploaded') return theme.info;
  return theme.muted;
}

/**
 * Pure renderer for the Recorded Errors tab. Bounded to totalW x totalH; ASCII- and NO_COLOR-safe.
 *
 * @param {Record<string, any> | null} inbox
 * @param {number} totalW
 * @param {number} totalH
 * @param {{ meta?: Record<string, any> } | null} [opts]
 * @returns {string[]}
 */
export function renderErrorInboxView(inbox, totalW, totalH, opts = null) {
  const safeW = Math.max(40, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(10, Math.floor(Number(totalH) || 24));
  const boxW = Math.min(safeW, Math.max(Math.min(58, safeW), Math.min(96, safeW - 4)));
  const boxH = Math.min(safeH, Math.max(Math.min(12, safeH), Math.min(28, safeH - 2)));
  const innerW = Math.max(20, boxW - 2);
  const innerH = Math.max(6, boxH - 2);
  const isAscii = getIconMode() === 'ascii';
  const sep = isAscii ? '|' : '·';
  const entries = Array.isArray(inbox?.entries) ? inbox.entries : [];
  const unfiled = countUnfiledErrors(entries);
  const selected = Math.max(0, Math.min(entries.length - 1, Math.floor(Number(inbox?.selected) || 0)));

  const header = [
    truncateVisible(
      ` ${theme.muted('Recorded:')} ${theme.text(String(entries.length))} ${theme.muted(sep)} ${unfiled > 0 ? theme.warn(`${unfiled} not uploaded`) : theme.ok('all uploaded')} ${theme.muted(sep)} ${theme.muted('redacted locally')}`,
      innerW
    ),
    ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))),
  ];

  const detailRows = 3;
  const footerRows = inbox?.statusMessage ? 3 : 2;
  const listCap = Math.max(1, innerH - header.length - footerRows - detailRows);
  const maxOff = Math.max(0, entries.length - listCap);
  let off = Math.max(0, Math.min(Math.floor(Number(inbox?.scrollOffset) || 0), maxOff));
  if (selected < off) off = selected;
  if (selected >= off + listCap) off = selected - listCap + 1;
  if (inbox) inbox.scrollOffset = off;

  // Status column fits the longest visible status (`fixed in v2.14.0`, `closed (not planned)`).
  const statusW = Math.min(20, Math.max(12, ...entries.slice(off, off + listCap).map((e) => describeIssueStatus(e).length)));
  const content = [...header];
  if (entries.length === 0) {
    content.push(` ${theme.muted('No errors recorded. hm records redacted errors here when a command fails.')}`);
  }
  for (let i = off; i < Math.min(entries.length, off + listCap); i++) {
    const e = entries[i];
    const status = describeIssueStatus(e);
    const issue = e.issueNumber ? `#${e.issueNumber}` : '';
    const left = ` ${e.id} ${padRight(`${e.count}x`, 5)} ${padRight(status, statusW)} ${padRight(issue, 6)} `;
    const msg = sanitizeText(`${e.code}: ${e.message}`);
    const row = `${left}${msg}`;
    if (i === selected) {
      content.push(paintSelectedRow(truncateVisible(row, innerW), innerW));
    } else {
      const styled = ` ${c.bold(theme.text(e.id))} ${theme.muted(padRight(`${e.count}x`, 5))} ${statusStyle(status)(padRight(status, statusW))} ${theme.accent2(padRight(issue, 6))} ${theme.text(msg)}`;
      content.push(truncateVisible(styled, innerW));
    }
  }
  while (content.length < header.length + listCap) content.push('');

  const cur = entries[selected];
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  if (cur) {
    const labels = (cur.issueLabels || []).slice(0, 4).join(', ');
    content.push(
      truncateVisible(
        ` ${theme.muted('Last seen:')} ${theme.text(sanitizeText(cur.lastSeen.replace('T', ' ').slice(0, 16)))} ${theme.muted(sep)} ${theme.muted('cmd:')} ${theme.text(cur.subcommand ? `hm ${cur.subcommand}` : '—')} ${theme.muted(sep)} ${theme.muted(cur.kind)}`,
        innerW
      )
    );
    content.push(
      truncateVisible(
        ` ${theme.muted('Issue:')} ${cur.issueUrl ? theme.accent2(sanitizeText(cur.issueUrl)) : theme.muted('none')}${cur.issueMilestone ? ` ${theme.muted(sep)} ${theme.muted('milestone:')} ${theme.text(sanitizeText(cur.issueMilestone))}` : ''}${labels ? ` ${theme.muted(sep)} ${theme.muted(sanitizeText(labels))}` : ''}`,
        innerW
      )
    );
  } else {
    content.push('', '');
  }

  if (inbox?.statusMessage) {
    const kind = inbox.statusKind || 'info';
    const style = kind === 'ok' ? theme.ok : kind === 'error' ? theme.err : kind === 'warn' ? theme.warn : theme.subtle;
    content.push(truncateVisible(` ${style(sanitizeText(String(inbox.statusMessage)))}`, innerW));
  }
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  const nav = isAscii ? '^v' : '↑↓';
  const busy = inbox?.busy ? theme.warn(inbox.busy === 'upload' ? 'uploading...' : 'refreshing...') : '';
  const uploadLabel = inbox?.confirmUpload ? c.bold(theme.warn(`U again: file ${unfiled}`)) : c.bold(theme.ok(`upload all (${unfiled})`));
  const candidates = busy
    ? [` ${busy}  ${theme.keyCap('Esc')} ${theme.text('close')}`]
    : [
        ` ${theme.keyCap('U')} ${uploadLabel}  ${theme.keyCap('r')} ${theme.accent2('refresh')}  ${theme.keyCap('x')} ${theme.subtle('dismiss')}  ${theme.keyCap(nav)} ${theme.subtle('select')}  ${theme.keyCap('Tab')} ${theme.subtle('report')}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
        ` ${theme.keyCap('U')} ${uploadLabel}  ${theme.keyCap('r')} ${theme.accent2('refresh')}  ${theme.keyCap('x')} ${theme.subtle('dismiss')}  ${theme.keyCap('Tab')} ${theme.subtle('report')}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
        ` ${theme.keyCap('U')} ${theme.ok('upload')}  ${theme.keyCap('r')} ${theme.accent2('refresh')}  ${theme.keyCap('x')} ${theme.subtle('dismiss')}  ${theme.keyCap('Esc')} ${theme.text('close')}`,
      ];
  const picked = candidates.find((l) => visibleLength(l) <= innerW) || candidates[candidates.length - 1];
  content.push(truncateVisible(picked, innerW));

  if (opts?.meta && typeof opts.meta === 'object') {
    opts.meta.maxScroll = maxOff;
    opts.meta.editBtnRange = null;
  }
  return renderBox({
    title: `${theme.muted('Bug Report')} ${theme.muted(sep)} ${c.bold(theme.accent('Recorded Errors'))}`,
    rightTitle: theme.muted(entries.length ? `${selected + 1}/${entries.length}` : '0'),
    width: boxW,
    height: boxH,
    content: content.slice(0, innerH),
    focused: true,
    scrollbar: { offset: off, visible: listCap, total: entries.length },
  });
}

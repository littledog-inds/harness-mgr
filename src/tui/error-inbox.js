// TUI "Recorded Errors" tab of the `!` bug-report modal (#675): recorded error groups, their linked GitHub
// issue, and its last known status. Pure renderer plus small state helpers; the actions live in tui.js.
import { c, theme, icons, BOX, padRight, truncateVisible, visibleLength, getIconMode, paintSelectedRow, renderBox, sanitizeText, wrapText } from '../ansi.js';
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
 * Title for the Bug Report Preview box. It names the Recorded Errors tab only when that tab has content (#675),
 * and falls back to a compact `Tab: Errors (N)` hint when the full title does not fit `room` cells (#813).
 *
 * @param {unknown} errorTabCount
 * @param {number} room Cells left for the title after the right-hand label and the border padding.
 * @param {string} sep
 * @param {string} [baseTitle='Bug Report Preview']
 * @returns {string}
 */
export function renderReportTabTitle(errorTabCount, room, sep, baseTitle = 'Bug Report Preview') {
  const count = Math.max(0, Math.floor(Number(errorTabCount) || 0));
  const label = typeof baseTitle === 'string' && baseTitle.trim() ? baseTitle : 'Bug Report Preview';
  const shortLabel = label === 'Field Fix / Rule Improvement' ? 'Field Fix' : 'Bug Report';
  const full = c.bold(theme.accent(label));
  if (count === 0) return full;
  const candidates = [
    `${full} ${theme.muted(sep)} ${theme.muted(`Tab: Recorded Errors (${count})`)}`,
    `${c.bold(theme.accent(shortLabel))} ${theme.muted(sep)} ${theme.muted(`Tab: Errors (${count})`)}`,
    theme.muted(`Tab: Errors (${count})`),
  ];
  return candidates.find((t) => visibleLength(t) <= room) || candidates[candidates.length - 1];
}

/**
 * Create the inbox sub-state for a bug-report modal.
 *
 * @param {{ configDir?: string }} [opts]
 * @returns {Record<string, any>}
 */
export function createErrorInboxState(opts = {}) {
  const { entries, unfiled } = loadErrorInbox(opts);
  const firstUnfiled = entries.findIndex((e) => e.state === 'new');
  const selected = firstUnfiled >= 0 ? firstUnfiled : 0;
  return { entries, unfiled, selected, scrollOffset: 0, busy: null, confirmUpload: false, statusMessage: '', statusKind: 'info' };
}

/**
 * Resolve Bug Report modal options when invoked for the active TUI context (`!` / `Ctrl+B`).
 *
 * When unfiled recorded errors exist, opens directly on `view: 'errors'` (`Recorded Errors`)
 * while preserving the underlying selected-item / doctor / general draft so `Tab` toggles
 * cleanly between `Recorded Errors` and the report preview. When no unfiled recorded errors
 * exist and an active `warn`/`error` footer notice is displayed, pre-fills the report from
 * that active notice (`contextKind: 'notice'`). Otherwise preserves the existing item /
 * doctor / general behavior.
 *
 * @param {{
 *   state: Record<string, any>,
 *   tid: string,
 *   activeItem: any,
 *   extraOpts?: Record<string, any>,
 *   errorInbox?: { entries?: any[], unfiled?: number } | null,
 *   unisolatedTestRunner?: boolean,
 * }} params
 * @returns {{ bugOpts: Record<string, any>, syncedUnfiled: number | null }}
 */
export function resolveBugReportActiveContext({
  state,
  tid,
  activeItem,
  extraOpts = {},
  errorInbox = null,
  unisolatedTestRunner = isUnisolatedTestRunner(),
}) {
  const opts = extraOpts && typeof extraOpts === 'object' ? extraOpts : {};
  const baseOpts =
    tid === 'doctor'
      ? {
          contextKind: 'doctor',
          item: activeItem,
          doctorDiagnostics: state?.doctorDiagnostics,
          includeDiagnostics: true,
          ...opts,
        }
      : activeItem && opts.forceGeneral !== true
        ? {
            contextKind: 'item',
            item: activeItem,
            tabId: tid,
            includeDiagnostics: Boolean(opts.includeDiagnostics),
            ...opts,
          }
        : {
            contextKind: 'general',
            includeDiagnostics: opts.includeDiagnostics ?? true,
            ...opts,
          };

  const allowNoticeOrErrorsRouting =
    !opts.view && opts.forceGeneral !== true && opts.diagnosticScope !== 'full';
  if (!allowNoticeOrErrorsRouting) {
    return { bugOpts: baseOpts, syncedUnfiled: null };
  }

  const inbox = errorInbox || loadErrorInbox();
  const journalUnfiled = Math.max(0, Math.floor(Number(inbox?.unfiled) || 0));
  const stateUnfiled = Math.max(0, Math.floor(Number(state?.errorInboxUnfiled) || 0));
  const syncedUnfiled = errorInbox || !unisolatedTestRunner ? journalUnfiled : null;
  const effectiveUnfiled = journalUnfiled > 0 ? journalUnfiled : unisolatedTestRunner ? stateUnfiled : 0;

  if (effectiveUnfiled > 0) {
    return { bugOpts: { ...baseOpts, view: 'errors' }, syncedUnfiled };
  }

  const activeNotice = state?.notice;
  const noticeLevel = activeNotice?.level;
  const noticeText = typeof activeNotice?.text === 'string' ? activeNotice.text.trim() : '';
  if ((noticeLevel === 'warn' || noticeLevel === 'error') && noticeText) {
    const existingHistory = Array.isArray(state?.noticeHistory) ? state.noticeHistory.filter(Boolean) : [];
    const rest = existingHistory.filter(
      (entry, idx) => !(idx === 0 && entry.level === noticeLevel && String(entry.text || '').trim() === noticeText)
    );
    return {
      bugOpts: {
        contextKind: 'notice',
        noticeHistory: [{ level: noticeLevel, text: noticeText, ts: Date.now() }, ...rest].slice(0, 15),
        includeDiagnostics: opts.includeDiagnostics ?? true,
        ...opts,
        view: 'report',
      },
      syncedUnfiled,
    };
  }

  return { bugOpts: baseOpts, syncedUnfiled };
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
  if (inbox) {
    inbox.scrollOffset = off;
    // PageUp/PageDown in the keypress handler move by one visible page.
    inbox.pageSize = listCap;
  }

  // Status column fits the longest visible status (`fixed in v2.14.0`, `closed (not planned)`).
  const statusW = Math.min(20, Math.max(12, ...entries.slice(off, off + listCap).map((e) => describeIssueStatus(e).length)));
  const content = [...header];
  if (entries.length === 0) {
    // Wrap instead of clipping so the whole hint stays readable at narrow widths (#813).
    // With no selection the two detail rows are blank, so the message may use them too.
    const emptyLines = wrapText('No errors recorded. hm records redacted errors here when a command fails.', Math.max(10, innerW - 2));
    for (const l of emptyLines.slice(0, listCap + 2)) content.push(` ${theme.muted(l)}`);
  }
  // A pointer marks the selected row so the selection survives NO_COLOR and monochrome terminals (#813).
  const pointer = icons.pointer;
  for (let i = off; i < Math.min(entries.length, off + listCap); i++) {
    const e = entries[i];
    const status = describeIssueStatus(e);
    const issue = e.issueNumber ? `#${e.issueNumber}` : '';
    const id = sanitizeText(String(e.id ?? ''));
    const count = padRight(`${Number(e.count) || 0}x`, 5);
    const msg = sanitizeText(`${e.code}: ${e.message}`);
    if (i === selected) {
      const row = `${pointer} ${id} ${count} ${padRight(status, statusW)} ${padRight(issue, 6)} ${msg}`;
      content.push(paintSelectedRow(truncateVisible(row, innerW), innerW));
    } else {
      const styled = `  ${c.bold(theme.text(id))} ${theme.muted(count)} ${statusStyle(status)(padRight(status, statusW))} ${theme.accent2(padRight(issue, 6))} ${theme.text(msg)}`;
      content.push(truncateVisible(styled, innerW));
    }
  }
  while (content.length < header.length + listCap) content.push('');

  const cur = entries[selected];
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));
  if (cur) {
    const labels = (Array.isArray(cur.issueLabels) ? cur.issueLabels : []).slice(0, 4).join(', ');
    // A hand-edited or older journal may hold a non-string lastSeen; never let it crash the render (#813).
    const dash = isAscii ? '-' : '—';
    const lastSeen = typeof cur.lastSeen === 'string' && cur.lastSeen ? sanitizeText(cur.lastSeen.replace('T', ' ').slice(0, 16)) : dash;
    content.push(
      truncateVisible(
        ` ${theme.muted('Last seen:')} ${theme.text(lastSeen)} ${theme.muted(sep)} ${theme.muted('cmd:')} ${theme.text(cur.subcommand ? sanitizeText(`hm ${cur.subcommand}`) : dash)} ${theme.muted(sep)} ${theme.muted(sanitizeText(String(cur.kind ?? '')))}`,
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
    // Blank detail rows, minus any the wrapped empty-state message already used.
    const used = Math.max(0, content.length - header.length - listCap - 1);
    for (let i = used; i < 2; i++) content.push('');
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

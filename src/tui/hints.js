import { activeKey } from '../keybindings.js';
/**
 * Width-aware Inspector hint helpers (#508).
 */
import { c, getIconMode, icons, sanitizeText, theme } from '../ansi.js';
import { asciiPathEllipsis, isAsciiMode, truncateVisible, visibleLength } from '../text.js';

/**
 * Fit an action footer into `width` without clipping the primary CTA (the last hint).
 * Tries, in order: normal spacing, tight spacing, short labels, then drops secondary
 * hints from right to left.
 *
 * @param {Array<{ key: string, label: string, short?: string, style?: (s: string) => string }>} hints
 * @param {number} width
 * @returns {string}
 */
export function fitActionHints(hints, width, state = null, tab = '') {
  const render = (list, gap, useShort) =>
    ' ' +
    list
      .map((h) => `${theme.keyCap(activeKey(state, tab, h.key))} ${(h.style || theme.text)((useShort && h.short) || h.label)}`)
      .join(gap);
  const list = [...hints];
  const steps = [['  ', false], [' ', false], [' ', true]];
  for (;;) {
    for (const [gap, useShort] of steps) {
      const line = render(list, gap, useShort);
      if (visibleLength(line) <= width) return line;
    }
    if (list.length <= 1) return truncateVisible(render(list, ' ', true), width);
    list.splice(list.length - 2, 1);
  }
}

/**
 * Greedily pack `sep`-joined segments into lines of at most `width`, never splitting a segment.
 *
 * @param {string} line
 * @param {string} sep
 * @param {number} width
 * @returns {string[]}
 */
export function packSegments(line, sep, width) {
  const out = [];
  for (const part of line.split(sep)) {
    const last = out[out.length - 1];
    if (last !== undefined && visibleLength(last + sep + part) <= width) out[out.length - 1] = last + sep + part;
    else out.push(part);
  }
  return out;
}

/**
 * Middle-truncate a filesystem path so the basename survives: `~\…\bin\claude.exe`.
 *
 * @param {string} value
 * @param {number} width
 * @returns {string}
 */
export function truncatePathMiddle(value, width) {
  if (visibleLength(value) <= width) return value;
  const sep = value.includes('\\') ? '\\' : '/';
  const parts = value.split(sep);
  const base = parts.pop() || '';
  if (!parts.length || !base) return truncateVisible(value, width);
  const dots = isAsciiMode() || getIconMode() === 'ascii' ? asciiPathEllipsis() : '…';
  let head = parts.shift();
  // UNC paths split into two leading empty segments; keep the `\\server` marker.
  if (!head && parts[0] === '') {
    parts.shift();
    head = `${sep}${sep}${parts.shift() || ''}`;
  }
  let prefix = `${head}${sep}${dots}${sep}`;
  if (visibleLength(prefix + base) > width) prefix = `${dots}${sep}`;
  if (visibleLength(prefix + base) > width) return truncateVisible(base, width);
  let tail = base;
  while (parts.length) {
    const next = `${parts.pop()}${sep}${tail}`;
    if (visibleLength(prefix + next) > width) break;
    tail = next;
  }
  return prefix + tail;
}

const MUTATION_FORBIDDEN_RE = /^MUTATION_FORBIDDEN:\s*remote input cannot\s+(.+?)(?:\.\s+Do it at the local keyboard.*)?\.?$/i;
const MUTATION_FORBIDDEN_GENERIC_RE = /^MUTATION_FORBIDDEN:\s*(.+)$/i;

/**
 * Rewrite internal `MUTATION_FORBIDDEN:` codes into plain user-facing copy for the footer bar.
 * @param {string} rawText
 * @returns {string}
 */
export function formatFooterNoticeText(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return '';
  const m = MUTATION_FORBIDDEN_RE.exec(text);
  if (m) {
    return `Read-only remote session: cannot ${m[1].trim()}. Use local keyboard or --remote-allow-mutations.`;
  }
  const g = MUTATION_FORBIDDEN_GENERIC_RE.exec(text);
  if (g) {
    return `Read-only remote session: ${g[1].trim()}`;
  }
  return text;
}

/**
 * Return true when `toast` should be suppressed because `notice` already owns the footer exclusively.
 * @param {{ level?: string, text?: string } | null | undefined} toast
 * @param {{ level?: string, text?: string } | null | undefined} notice
 * @returns {boolean}
 */
export function isToastSuppressedByNotice(toast, notice) {
  if (!notice?.text || !toast?.text) return false;
  return toast.level === 'warn' || toast.level === 'error' || toast.text === notice.text;
}

/**
 * Render the single-row footer notice bar (`NOTE:` / `ERROR:` / success / info).
 * Shows a concise `!` report shortcut (`! N error(s)` or `! report`) alongside
 * `Esc dismiss` when a `warn`/`error` notice is active or unfiled recorded errors
 * exist, without reducing the notice message below 12 columns.
 *
 * @param {{ level?: string, text?: string, kind?: string, summary?: string, count?: number } | null | undefined} n
 * @param {number} width
 * @param {{ dismissible?: boolean, unfiledErrors?: number, reportable?: boolean, showLogHint?: boolean, state?: any,
 *   onReviewHit?: (startCol: number, endCol: number) => void }} [opts]
 * @returns {string}
 */
export function renderFooterNotice(n, width, opts = {}) {
  const { dismissible = true, unfiledErrors = 0, reportable = true, showLogHint = false, state = null, onReviewHit } = opts;
  const safeW = Math.max(1, Math.floor(Number(width) || 80));
  const isAscii = getIconMode() === 'ascii';
  const level = n?.level;
  const badge =
    level === 'error'
      ? theme.err(c.bold(`${icons.error} ERROR:`))
      : level === 'warn'
        ? theme.warn(c.bold(`${icons.warn} NOTE:`))
        : level === 'ok'
          ? theme.ok(`${icons.check}`)
          : theme.info(isAscii ? '*' : '·');
  const msgCol = level === 'error' ? theme.err : level === 'warn' ? theme.warn : theme.text;
  const advisor = n?.kind === 'advisor-upgrade';
  const shortMessage = advisor && n.count ? `${n.count} new setting${n.count === 1 ? '' : 's'}` : '';
  const minMsgW = Math.max(12, visibleLength(shortMessage));
  const review = advisor ? `${theme.keyCap(activeKey(state, 'global', 'W'))} ${theme.muted('review')}` : '';
  const reviewHint = review ? '  ' + review : '';
  const unfiled = Math.max(0, Math.floor(Number(unfiledErrors) || 0));
  const showLog = dismissible && showLogHint && (safeW >= 72 || (advisor && !unfiled));
  const logHint = showLog ? `  ${theme.keyCap(activeKey(state, 'global', 'N'))} ${theme.muted('log')}` : '';
  const dismiss = dismissible ? `  ${theme.keyCap('Esc')} ${theme.muted('dismiss')}` : '';
  const badgeW = visibleLength(badge);
  const hintsW = visibleLength(reviewHint + logHint + dismiss);
  const isSevere = level === 'error' || level === 'warn';

  let reportHint = '';
  if (reportable && (isSevere || unfiled > 0)) {
    const candidates =
      unfiled > 0
        ? [
            `  ${theme.keyCap(activeKey(state, 'global', '!'))} ${theme.muted(`${unfiled} error${unfiled === 1 ? '' : 's'}`)}`,
            `  ${theme.keyCap(activeKey(state, 'global', '!'))} ${theme.muted('report')}`,
          ]
        : [`  ${theme.keyCap(activeKey(state, 'global', '!'))} ${theme.muted('report')}`];
    for (const cand of candidates) {
      if (safeW - badgeW - hintsW - visibleLength(cand) - 3 >= minMsgW) {
        reportHint = cand;
        break;
      }
    }
  }

  const maxMsgW = Math.max(12, safeW - badgeW - hintsW - visibleLength(reportHint) - 3);
  const text = sanitizeText(formatFooterNoticeText((advisor ? n.summary : null) ?? n?.text ?? ''));
  const message = shortMessage && visibleLength(text) > maxMsgW ? shortMessage : text;
  const prefix = ' ' + badge + ' ' + truncateVisible(msgCol(message), maxMsgW);
  if (review && onReviewHit) {
    const start = visibleLength(prefix + '  ') + 1;
    onReviewHit(start, start + visibleLength(review) - 1);
  }
  return truncateVisible(prefix + reviewHint + reportHint + logHint + dismiss, safeW);
}

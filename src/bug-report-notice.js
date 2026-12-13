// Bug report draft builder for `contextKind: 'notice'` (#864):
// Supports filing a bug directly for a selected session notice or persisted `hm log` entry,
// as well as the legacy recent-notices summary fallback.

import { redactActivityText } from './activity-log.js';

function formatEntryDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = String(totalSec % 60).padStart(2, '0');
  return `${mins}m${secs}s`;
}

function outcomeToLevelLabel(outcome) {
  const norm = typeof outcome === 'string' ? outcome.trim().toLowerCase() : '';
  if (norm === 'failed') return 'error';
  if (norm === 'warn' || norm === 'cancelled') return 'warn';
  if (norm === 'ok') return 'ok';
  return 'info';
}

function redactSelectedField(value, maxLen, { homeDir, redactSingleLine }) {
  if (value === null || value === undefined) return '';
  const step1 = redactSingleLine(String(value), { homeDir, maxLen });
  if (!step1) return '';
  return redactActivityText(step1, maxLen);
}

/**
 * Build title, autoDescription, finalDescription, and bodyLines for a `contextKind: 'notice'` bug draft.
 *
 * @param {Record<string, any>} opts
 * @param {{
 *   state: Record<string, any>,
 *   appVersion: string,
 *   envLines: string[],
 *   homeDir?: string,
 *   cleanUserDescription: string,
 *   redactSingleLine: (text: unknown, opts?: Record<string, any>) => string,
 *   escapeInlineCodeSpan: (text: unknown) => string,
 *   maxTitleChars: number,
 *   maxNotices: number,
 * }} ctx
 * @returns {{ title: string, autoDescription: string, finalDescription: string, bodyLines: string[] }}
 */
export function buildNoticeBugReportSection(opts, ctx) {
  const {
    state,
    appVersion,
    envLines,
    homeDir,
    cleanUserDescription,
    redactSingleLine,
    escapeInlineCodeSpan,
    maxTitleChars,
    maxNotices,
  } = ctx;

  const history = Array.isArray(opts.noticeHistory)
    ? opts.noticeHistory.slice(0, maxNotices)
    : Array.isArray(state.noticeHistory)
      ? state.noticeHistory.slice(0, maxNotices)
      : [];
  const verClean = redactSingleLine(appVersion, { homeDir, maxLen: 40 }).replace(/^v/i, '');
  const noticeLines =
    history.length > 0
      ? history.map((entry) => {
          const lvl = redactSingleLine(entry?.level || 'info', { homeDir, maxLen: 16 });
          const txt = redactSingleLine(entry?.text || '', { homeDir, maxLen: 240 }) || '(empty)';
          return `- [${lvl}] ${txt}`;
        })
      : ['- (none recorded)'];

  const sel = opts.selectedEntry && typeof opts.selectedEntry === 'object' ? opts.selectedEntry : null;
  if (sel) {
    const isPersisted =
      sel.kind === 'persisted' || (sel.kind !== 'session' && Boolean(sel.action && sel.action !== 'notice'));
    const redact = (val, maxLen) => redactSelectedField(val, maxLen, { homeDir, redactSingleLine });
    const selAction = redact(sel.action || 'notice', 40) || 'notice';
    const selSource = redact(sel.source || 'tui', 20) || 'tui';
    const selOutcome = redact(sel.outcome || '', 24);
    const selLevel = redact(sel.level || outcomeToLevelLabel(selOutcome), 20) || 'info';
    const selTimestamp = redact(sel.timestamp || '', 40);
    const selTargets = (Array.isArray(sel.targets) ? sel.targets : [])
      .map((t) => redact(t, 80))
      .filter(Boolean)
      .slice(0, 10);
    const selSummary = redact(sel.summary || sel.text || '', 400);
    const selError = redact(sel.error || '', 400);
    const selCommand = redact(sel.command || '', 240);
    const selDuration = formatEntryDuration(Number(sel.durationMs));

    let title = '';
    let autoDescription = '';
    if (isPersisted && selAction !== 'notice') {
      const targetPrefix = selTargets.length > 0 ? `${selTargets.join(', ')} — ` : '';
      const snippet = selSummary || selError || selAction;
      const outcomeTag = selOutcome ? ` (${selOutcome})` : '';
      title = redactSingleLine(`Bug (${selAction}): ${targetPrefix}${snippet.slice(0, 90)}${outcomeTag}`, {
        homeDir,
        maxLen: maxTitleChars,
      });
      const errSuffix = selError && selError !== selSummary ? ` — \`${escapeInlineCodeSpan(selError.slice(0, 120))}\`` : '';
      autoDescription =
        `Activity log entry (\`${escapeInlineCodeSpan(selSource)}\` / \`${escapeInlineCodeSpan(selAction)}\`` +
        `${selOutcome ? `, \`${escapeInlineCodeSpan(selOutcome)}\`` : ''}): ` +
        `\`${escapeInlineCodeSpan(snippet.slice(0, 140))}\`${errSuffix}.`;
    } else {
      const snippet = selSummary || selError;
      title = redactSingleLine(
        snippet ? `Bug: ${snippet.slice(0, 100)}` : `Bug report: Notices (hm v${verClean})`,
        { homeDir, maxLen: maxTitleChars }
      );
      autoDescription = snippet
        ? `Notice (${escapeInlineCodeSpan(selLevel)}) in \`hm v${verClean}\`: \`${escapeInlineCodeSpan(snippet.slice(0, 160))}\`.`
        : `Activity notice report in \`hm v${verClean}\`.`;
    }

    const finalDescription = cleanUserDescription || autoDescription;
    const selectedLines = [
      '### Selected Log Entry',
      `- **Origin:** ${isPersisted ? 'Saved activity log (`hm log`)' : 'Current session notice'}`,
      ...(selTimestamp ? [`- **Timestamp:** \`${escapeInlineCodeSpan(selTimestamp)}\``] : []),
      `- **Source:** \`${escapeInlineCodeSpan(selSource)}\``,
      `- **Action:** \`${escapeInlineCodeSpan(selAction)}\``,
      `- **Level / Outcome:** \`${escapeInlineCodeSpan(selOutcome || selLevel)}\``,
      ...(selTargets.length > 0 ? [`- **Targets:** ${selTargets.join(', ')}`] : []),
      ...(selDuration ? [`- **Duration:** ${selDuration}`] : []),
      ...(selCommand ? [`- **Command:** \`${escapeInlineCodeSpan(selCommand)}\``] : []),
      `- **Message:** ${selSummary || '(empty)'}`,
      ...(selError && selError !== selSummary ? [`- **Error:** ${selError}`] : []),
    ];

    const bodyLines = [
      '### Description',
      finalDescription,
      '',
      ...selectedLines,
      '',
      ...envLines,
      ...(history.length > 0 ? ['', '### Recent Notices / Errors', ...noticeLines] : []),
    ];
    return { title, autoDescription, finalDescription, bodyLines };
  }

  const topProblem =
    history.find((e) => e && (e.level === 'error' || e.level === 'warn') && String(e.text || '').trim()) ||
    history[0] ||
    null;
  const problemSnippet = topProblem
    ? redactSingleLine(topProblem.text || '', { homeDir, maxLen: 120 })
    : '';
  const autoDescription = problemSnippet
    ? `Notice/error in \`hm v${verClean}\`: \`${escapeInlineCodeSpan(problemSnippet)}\`.`
    : `Activity notice report in \`hm v${verClean}\`.`;
  const finalDescription = cleanUserDescription || autoDescription;
  const title = redactSingleLine(
    problemSnippet ? `Bug: ${problemSnippet.slice(0, 100)}` : `Bug report: Notices (hm v${verClean})`,
    { homeDir, maxLen: maxTitleChars }
  );
  const bodyLines = [
    '### Description',
    finalDescription,
    '',
    ...envLines,
    '',
    '### Recent Notices / Errors',
    ...noticeLines,
  ];
  return { title, autoDescription, finalDescription, bodyLines };
}

import {
  c,
  theme,
  BOX,
  icons,
  getIconMode,
  getUiGlyphs,
  truncateVisible,
  visibleLength,
  wrapText,
  asciiFold,
  renderBox,
  sanitizeText,
} from '../ansi.js';
import { getAppVersion } from '../app-version.js';
import { DEFAULT_CONFIG } from '../config.js';
import {
  formatAdvisorValue,
  getAdvisorUpgradeNotice,
  getPendingRecommendations,
  planHmRecommendations,
} from '../advisor.js';
import { buildAdvisorGuidanceTuiLines } from '../advisor-guidance.js';
import { isEnterKey, isLeftKey, isRightKey } from './input.js';

function clipLine(str, maxWidth, isAscii) {
  if (maxWidth <= 0) return '';
  if (visibleLength(str) <= maxWidth) return str;
  const clipped = truncateVisible(str, maxWidth);
  return isAscii ? clipped.replaceAll('…', '.') : clipped;
}

function fitVariant(variants, maxWidth, isAscii) {
  for (const variant of variants) {
    if (visibleLength(variant) <= maxWidth) return variant;
  }
  return clipLine(variants[variants.length - 1], maxWidth, isAscii);
}

function safeProse(text, isAscii) {
  const clean = sanitizeText(String(text ?? ''));
  if (!isAscii) return clean;
  return asciiFold(clean).replace(/[^\x20-\x7e]/g, '?');
}

function categoryTone(category) {
  switch (String(category || '').toLowerCase()) {
    case 'safety':
      return theme.ok;
    case 'workflow':
      return theme.info;
    case 'privacy':
      return theme.warn;
    default:
      return theme.accent2;
  }
}

function ruleLine(innerW) {
  return ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));
}

/**
 * Create mutable UI state for the interactive Settings Advisor modal.
 *
 * @param {{
 *   config?: Record<string, unknown>,
 *   env?: Record<string, any>,
 *   onlyNew?: boolean,
 *   includeDecided?: boolean,
 *   version?: string,
 *   catalog?: readonly import('../advisor.js').AdvisorRecommendation[] | null,
 * }} [opts]
 */
export function createAdvisorModalState({
  config = DEFAULT_CONFIG,
  env = process.env,
  onlyNew = false,
  includeDecided = false,
  version = getAppVersion(),
  catalog = null,
} = {}) {
  const items = getPendingRecommendations(config, env, {
    onlyNewSinceLastReview: Boolean(onlyNew),
    includeDecided: Boolean(includeDecided),
    catalog,
  });
  return {
    onlyNew: Boolean(onlyNew),
    includeDecided: Boolean(includeDecided),
    version: version || getAppVersion(),
    configSnapshot: config && typeof config === 'object' ? { ...config } : { ...DEFAULT_CONFIG },
    catalog: Array.isArray(catalog) ? catalog : null,
    items,
    index: 0,
    phase: items.length > 0 ? 'review' : 'empty',
    /** @type {Record<string, 'accepted' | 'kept' | 'dismissed' | 'skipped'>} */
    decisions: {},
    scroll: 0,
  };
}

function collectDecisionList(am) {
  /** @type {Array<{ id: string, decision: 'accepted' | 'kept' | 'dismissed' | 'skipped' }>} */
  const out = [];
  const items = Array.isArray(am?.items) ? am.items : [];
  const decisions = am?.decisions && typeof am.decisions === 'object' ? am.decisions : {};
  for (const rec of items) {
    const d = decisions[rec.id];
    if (d === 'accepted' || d === 'kept' || d === 'dismissed' || d === 'skipped') {
      out.push({ id: rec.id, decision: d });
    }
  }
  return out;
}

function buildReviewBody(am, innerW, isAscii) {
  const items = am.items || [];
  const idx = Math.max(0, Math.min(am.index || 0, Math.max(0, items.length - 1)));
  const rec = items[idx];
  const arrow = isAscii ? '->' : '→';
  const catColor = categoryTone(rec.category);
  const curLabel = formatAdvisorValue(rec.configKey, rec.currentValue);
  const nextLabel = formatAdvisorValue(rec.configKey, rec.recommendedValue);
  const prevChoice = am.decisions?.[rec.id] || null;
  const stepText = `${idx + 1} / ${items.length}`;
  const out = [
    clipLine(
      ` ${catColor(c.bold(`[${String(rec.category || 'ui').toUpperCase()}]`))} ${c.bold(theme.text(safeProse(rec.title, isAscii)))} ${theme.muted(`(v${safeProse(rec.introducedIn, isAscii)})`)}`,
      innerW,
      isAscii
    ),
    '',
    clipLine(
      ` ${theme.subtle('Setting:')} ${c.bold(theme.text(safeProse(rec.configKey, isAscii)))}   ${theme.warn(safeProse(curLabel, isAscii))} ${theme.accent(arrow)} ${c.bold(theme.ok(safeProse(nextLabel, isAscii)))}`,
      innerW,
      isAscii
    ),
  ];
  if (prevChoice) {
    out.push(clipLine(` ${theme.muted(`Selected in this session: ${prevChoice}`)}`, innerW, isAscii));
  } else if (rec.previousDecision?.decision) {
    out.push(
      clipLine(
        ` ${theme.muted(`Previously ${rec.previousDecision.decision} in v${safeProse(rec.previousDecision.version, isAscii)}`)}`,
        innerW,
        isAscii
      )
    );
  }
  out.push('');
  out.push(clipLine(` ${c.bold(theme.accent2('Why it matters & trade-off'))}`, innerW, isAscii));
  const wrapped = wrapText(safeProse(rec.why, isAscii), Math.max(16, innerW - 3));
  for (const part of wrapped) {
    out.push(clipLine(`  ${theme.text(part)}`, innerW, isAscii));
  }
  const guidanceLines = buildAdvisorGuidanceTuiLines(rec, innerW, { indent: ' ' });
  if (guidanceLines.length > 0) {
    out.push('');
    for (const line of guidanceLines) {
      out.push(clipLine(line, innerW, isAscii));
    }
  }
  return { lines: out, stepText };
}

function buildSummaryBody(am, innerW, isAscii) {
  const arrow = isAscii ? '->' : '→';
  const decisions = collectDecisionList(am);
  const skippedCount = decisions.filter((d) => d.decision === 'skipped').length;
  const plan = planHmRecommendations(am.configSnapshot || DEFAULT_CONFIG, decisions, {
    version: am.version,
    markReviewed: skippedCount === 0 && decisions.length > 0,
    catalog: am.catalog,
  });
  const out = [
    clipLine(` ${c.bold(theme.accent2('Review complete — confirm before saving'))}`, innerW, isAscii),
    clipLine(
      ` ${theme.subtle(`Applied: ${plan.applied.length}   Kept: ${plan.kept.length}   Dismissed: ${plan.dismissed.length}   Skipped: ${plan.skipped.length}`)}`,
      innerW,
      isAscii
    ),
    '',
  ];
  if (plan.changes.length > 0) {
    out.push(clipLine(` ${c.bold(theme.text('Settings to update:'))}`, innerW, isAscii));
    for (const ch of plan.changes) {
      const before = safeProse(formatAdvisorValue(ch.configKey, ch.before), isAscii);
      const after = safeProse(formatAdvisorValue(ch.configKey, ch.after), isAscii);
      out.push(
        clipLine(
          `  ${theme.ok(isAscii ? '+' : icons.ok)} ${theme.text(safeProse(ch.configKey, isAscii))}: ${theme.warn(before)} ${theme.accent(arrow)} ${c.bold(theme.ok(after))}`,
          innerW,
          isAscii
        )
      );
    }
  } else {
    out.push(clipLine(`  ${theme.muted('No setting values will change (only review decisions will be saved).')}`, innerW, isAscii));
  }
  if (!plan.hasWrite) {
    out.push(clipLine(`  ${theme.muted('All items were skipped; pressing Enter will close without writing config.json.')}`, innerW, isAscii));
  }
  return { lines: out, plan };
}

function buildEmptyBody(am, innerW, isAscii) {
  const headline = am?.onlyNew
    ? 'No new recommended settings since your last review.'
    : 'All applicable recommendations are already applied or reviewed.';
  return [
    clipLine(` ${theme.ok(isAscii ? '*' : icons.ok)} ${c.bold(theme.text(headline))}`, innerW, isAscii),
    '',
    ...wrapText(
      'Press [r] to re-review all applicable settings (including previously kept or dismissed items), or press Enter/Esc to close.',
      Math.max(16, innerW - 3)
    ).map((line) => clipLine(`  ${theme.subtle(line)}`, innerW, isAscii)),
  ];
}

function buildAdvisorFooter(am, innerW, isAscii) {
  const k = (cap) => theme.keyCap(cap);
  if (am.phase === 'empty') {
    return fitVariant(
      [
        ` ${k('r')} ${theme.text('Re-review all')}  ${k('Enter')}/${k('Esc')} ${theme.subtle('Close')}`,
        ` ${k('r')} ${theme.text('All')}  ${k('Esc')} ${theme.subtle('Close')}`,
      ],
      innerW,
      isAscii
    );
  }
  if (am.phase === 'summary') {
    return fitVariant(
      [
        ` ${k('Enter')} ${c.bold(theme.ok('Save & Apply'))}  ${k('b')} ${theme.subtle('Back')}  ${k('Esc')}/${k('q')} ${theme.subtle('Cancel (no changes)')}`,
        ` ${k('Enter')} ${c.bold(theme.ok('Save'))}  ${k('b')} ${theme.subtle('Back')}  ${k('Esc')} ${theme.subtle('Cancel')}`,
      ],
      innerW,
      isAscii
    );
  }
  const hasBack = (am.index || 0) > 0;
  const backPart = hasBack ? `  ${k('b')} ${theme.subtle('Back')}` : '';
  return fitVariant(
    [
      ` ${k('a')} ${c.bold(theme.ok('Apply'))}  ${k('k')} ${theme.text('Keep')}  ${k('s')} ${theme.subtle('Skip')}  ${k('d')} ${theme.warn('Dismiss')}${backPart}  ${k('Esc')} ${theme.subtle('Exit')}`,
      ` ${k('a')} ${theme.ok('Apply')} ${k('k')} ${theme.text('Keep')} ${k('s')} ${theme.subtle('Skip')} ${k('d')} ${theme.warn('Dismiss')} ${k('Esc')} ${theme.subtle('Exit')}`,
      ` ${k('a')} Apply ${k('k')} Keep ${k('s')} Skip ${k('d')} Dismiss ${k('Esc')} Exit`,
    ],
    innerW,
    isAscii
  );
}

/**
 * Pure renderer for the Settings Advisor overlay modal.
 * Zero I/O, `NO_COLOR`-safe, ASCII-safe, and strictly bounded to `totalW x totalH`.
 */
export function buildAdvisorModal(am, totalW, totalH, meta = null) {
  const safeW = Math.max(20, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(8, Math.floor(Number(totalH) || 24));
  const boxW = Math.min(safeW, Math.max(Math.min(56, safeW), Math.min(88, safeW - 6)));
  const innerW = Math.max(4, boxW - 2);
  const maxBoxH = Math.min(safeH, Math.max(Math.min(10, safeH), safeH - 2));
  const maxInnerH = Math.max(3, maxBoxH - 2);
  const isAscii = getIconMode() === 'ascii';
  const g = getUiGlyphs(isAscii);

  const state = am || createAdvisorModalState();
  let bodyLines = [];
  let rightTitle = state.onlyNew ? `New in v${safeProse(state.version, isAscii)}` : 'Guided Setup';

  if (state.phase === 'empty' || !state.items?.length) {
    bodyLines = buildEmptyBody(state, innerW, isAscii);
  } else if (state.phase === 'summary') {
    bodyLines = buildSummaryBody(state, innerW, isAscii).lines;
    rightTitle = 'Summary';
  } else {
    const built = buildReviewBody(state, innerW, isAscii);
    bodyLines = built.lines;
    rightTitle = `${built.stepText}${state.onlyNew ? ` ${g.sep} New` : ''}`;
  }

  const footerLine = buildAdvisorFooter(state, innerW, isAscii);
  const showRule = maxInnerH >= 6;
  const reserved = showRule ? 2 : 1;
  const availH = Math.max(1, maxInnerH - reserved);
  const maxScroll = Math.max(0, bodyLines.length - availH);
  if (meta && typeof meta === 'object') meta.maxScroll = maxScroll;
  const scrollOff = Math.max(0, Math.min(state.scroll || 0, maxScroll));
  const visible = bodyLines.slice(scrollOff, scrollOff + availH);

  const content = [...visible];
  if (showRule) content.push(ruleLine(innerW));
  content.push(footerLine);

  const titleText = clipLine('Settings Advisor', Math.max(10, innerW - 4), isAscii);
  const safeRight = innerW - visibleLength(titleText) - 8 >= visibleLength(rightTitle) ? rightTitle : '';

  return renderBox({
    title: c.bold(theme.accent(titleText)),
    rightTitle: safeRight ? theme.muted(safeRight) : '',
    width: boxW,
    height: Math.min(maxBoxH, content.length + 2),
    content: content.slice(0, maxInnerH),
    focused: true,
    ...(maxScroll > 0 ? { scrollbar: { offset: scrollOff, visible: availH, total: bodyLines.length } } : {}),
  });
}

function advanceStep(am) {
  if ((am.index || 0) + 1 >= (am.items?.length || 0)) {
    am.phase = 'summary';
    am.scroll = 0;
  } else {
    am.index = (am.index || 0) + 1;
    am.scroll = 0;
  }
}

/**
 * Pure keyboard handler for the Settings Advisor modal.
 *
 * @param {ReturnType<typeof createAdvisorModalState>} am
 * @param {string | undefined} str
 * @param {import('node:readline').Key | undefined} key
 * @param {{
 *   onSave?: (decisions: Array<{ id: string, decision: 'accepted' | 'kept' | 'dismissed' | 'skipped' }>, meta: { markReviewed: boolean }) => void,
 *   onCancel?: () => void,
 *   onReviewAll?: () => void,
 *   onQuit?: () => void,
 * }} [callbacks]
 * @returns {boolean}
 */
export function handleAdvisorModalKey(am, str, key, callbacks = {}) {
  if (!am) return false;
  if ((key?.ctrl && key?.name === 'c') || str === '\x03') {
    callbacks?.onQuit?.();
    return true;
  }
  if (key?.name === 'escape' || str === '\x1b' || str === 'q' || str === 'Q') {
    callbacks?.onCancel?.();
    return true;
  }

  if (am.phase === 'empty' || !am.items?.length) {
    if (str === 'r' || str === 'R') {
      callbacks?.onReviewAll?.();
      return true;
    }
    if (isEnterKey(key, str)) {
      callbacks?.onCancel?.();
      return true;
    }
    return true;
  }

  if (am.phase === 'summary') {
    if (str === 'b' || str === 'B' || key?.name === 'backspace' || isLeftKey(key)) {
      am.phase = 'review';
      am.index = Math.max(0, am.items.length - 1);
      am.scroll = 0;
      return true;
    }
    if (isEnterKey(key, str) || str === 'a' || str === 'A') {
      const decisions = collectDecisionList(am);
      const skippedCount = decisions.filter((d) => d.decision === 'skipped').length;
      callbacks?.onSave?.(decisions, { markReviewed: skippedCount === 0 && decisions.length > 0 });
      return true;
    }
    return true;
  }

  const rec = am.items[Math.max(0, Math.min(am.index || 0, am.items.length - 1))];
  if (!rec) {
    am.phase = 'summary';
    return true;
  }

  if (str === 'a' || str === 'A' || isEnterKey(key, str)) {
    am.decisions[rec.id] = 'accepted';
    advanceStep(am);
    return true;
  }
  if (str === 'k' || str === 'K') {
    am.decisions[rec.id] = 'kept';
    advanceStep(am);
    return true;
  }
  if (str === 's' || str === 'S' || isRightKey(key)) {
    am.decisions[rec.id] = 'skipped';
    advanceStep(am);
    return true;
  }
  if (str === 'd' || str === 'D') {
    am.decisions[rec.id] = 'dismissed';
    advanceStep(am);
    return true;
  }
  if (str === 'b' || str === 'B' || key?.name === 'backspace' || isLeftKey(key)) {
    if ((am.index || 0) > 0) {
      am.index -= 1;
      am.scroll = 0;
    }
    return true;
  }

  return true;
}

/**
 * Attach a dismissible upgrade notice on `state.notice` when a new release introduces
 * unseen applicable recommendations (and no higher-priority notice is already active).
 */
export function maybeAttachAdvisorUpgradeNotice(
  state,
  config,
  appVersion,
  env = process.env,
  configExisted = true,
  catalog = null,
  sinceVersion = null
) {
  if (!state || state.notice || state.welcomeModal) return null;
  const notice = getAdvisorUpgradeNotice(config, env, {
    currentVersion: appVersion,
    configExisted,
    sinceVersion,
    catalog,
  });
  if (!notice) return null;
  state.notice = {
    level: 'info',
    kind: 'advisor-upgrade',
    version: notice.version,
    count: notice.count,
    text: notice.text,
  };
  return notice;
}

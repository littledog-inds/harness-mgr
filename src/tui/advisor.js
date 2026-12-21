import {
  c,
  theme,
  BOX,
  icons,
  getIconMode,
  getSpinnerFrame,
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
  getAdvisorStatus,
  getAdvisorUpgradeNotice,
  normalizeAdvisorScope,
  planHmRecommendations,
} from '../advisor.js';
import { buildAdvisorGuidanceTuiLines } from '../advisor-guidance.js';
import { isDownKey, isEnterKey, isLeftKey, isRightKey, isUpKey } from './input.js';
import { buildModalFooter } from './primitives.js';

function clipLine(str, maxWidth, isAscii) {
  if (maxWidth <= 0) return '';
  if (visibleLength(str) <= maxWidth) return str;
  const clipped = truncateVisible(str, maxWidth);
  return isAscii ? clipped.replaceAll('…', '.') : clipped;
}

function fitVariant(variants, maxWidth, isAscii) {
  return buildModalFooter(variants, maxWidth, (line, width) => clipLine(line, width, isAscii));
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
 * Create mutable UI state for the interactive Settings Advisor modal (hm + detected harnesses).
 *
 * @param {{
 *   config?: Record<string, unknown>,
 *   env?: Record<string, any>,
 *   onlyNew?: boolean,
 *   includeDecided?: boolean,
 *   scope?: 'hm' | 'harnesses' | 'all',
 *   detectedHarnesses?: unknown,
 *   homeDir?: string,
 *   version?: string,
 *   catalog?: readonly import('../advisor.js').AdvisorRecommendation[] | null,
 *   harnessCatalog?: readonly import('../advisor-harnesses.js').HarnessAdvisorRecommendation[] | null,
 * }} [opts]
 */
export function createAdvisorModalState({
  config = DEFAULT_CONFIG,
  env = process.env,
  onlyNew = false,
  includeDecided = false,
  scope = 'all',
  detectedHarnesses = null,
  homeDir = undefined,
  version = getAppVersion(),
  catalog = null,
  harnessCatalog = null,
} = {}) {
  const safeScope = normalizeAdvisorScope(scope, 'all');
  const status = getAdvisorStatus(config, env, {
    onlyNewSinceLastReview: Boolean(onlyNew),
    includeDecided: Boolean(includeDecided),
    currentVersion: version || getAppVersion(),
    catalog,
    scope: safeScope,
    detectedHarnesses,
    homeDir,
    harnessCatalog,
  });
  const items = status.combinedPending;
  return {
    onlyNew: Boolean(onlyNew),
    includeDecided: Boolean(includeDecided),
    scope: safeScope,
    version: version || getAppVersion(),
    configSnapshot: config && typeof config === 'object' ? { ...config } : { ...DEFAULT_CONFIG },
    catalog: Array.isArray(catalog) ? catalog : null,
    harnessCatalog: Array.isArray(harnessCatalog) ? harnessCatalog : null,
    detectedHarnessIds: status.detectedHarnesses,
    homeDir,
    items,
    index: 0,
    phase: items.length > 0 ? 'review' : 'empty',
    /** @type {Record<string, 'accepted' | 'kept' | 'dismissed' | 'skipped'>} */
    decisions: {},
    saving: false,
    scroll: 0,
  };
}

function collectDecisionList(am) {
  /** @type {Array<{ id: string, decision: 'accepted' | 'kept' | 'dismissed' | 'skipped', kind: 'hm' | 'harness' }>} */
  const out = [];
  const items = Array.isArray(am?.items) ? am.items : [];
  const decisions = am?.decisions && typeof am.decisions === 'object' ? am.decisions : {};
  for (const rec of items) {
    const d = decisions[rec.id];
    if (d === 'accepted' || d === 'kept' || d === 'dismissed' || d === 'skipped') {
      out.push({ id: rec.id, decision: d, kind: rec.kind === 'harness' ? 'harness' : 'hm' });
    }
  }
  return out;
}

function appendHarnessReviewDetails(out, rec, innerW, isAscii) {
  out.push('');
  if (rec.applyMode === 'auto-apply' && rec.diffPreview?.lines?.length) {
    out.push(clipLine(` ${c.bold(theme.accent2('Diff preview (secret-redacted, backup created first)'))}`, innerW, isAscii));
    for (const rawLine of rec.diffPreview.lines) {
      const cleanLine = safeProse(rawLine, isAscii);
      if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
        out.push(clipLine(`  ${theme.ok(cleanLine)}`, innerW, isAscii));
      } else if (rawLine.startsWith('-') && !rawLine.startsWith('---')) {
        out.push(clipLine(`  ${theme.err(cleanLine)}`, innerW, isAscii));
      } else if (rawLine.startsWith('@@')) {
        out.push(clipLine(`  ${theme.info(cleanLine)}`, innerW, isAscii));
      } else {
        out.push(clipLine(`  ${theme.muted(cleanLine)}`, innerW, isAscii));
      }
    }
    return;
  }

  out.push(clipLine(` ${c.bold(theme.warn('Manual instructions (advise-only — no file modified)'))}`, innerW, isAscii));
  if (rec.fallbackReason) {
    for (const part of wrapText(safeProse(rec.fallbackReason, isAscii), Math.max(16, innerW - 3))) {
      out.push(clipLine(`  ${theme.warn(part)}`, innerW, isAscii));
    }
  }
  const ins = rec.adviseInstructions || {};
  if (ins.command) {
    out.push(clipLine(`  ${theme.subtle('Command:')} ${theme.info(safeProse(ins.command, isAscii))}`, innerW, isAscii));
  }
  if (ins.snippet) {
    for (const line of String(ins.snippet).split('\n').slice(0, 10)) {
      out.push(clipLine(`  ${theme.info(safeProse(line, isAscii))}`, innerW, isAscii));
    }
  }
  if (ins.docsUrl) {
    out.push(clipLine(`  ${theme.muted(`Docs: ${safeProse(ins.docsUrl, isAscii)}`)}`, innerW, isAscii));
  }
}

function buildReviewBody(am, innerW, isAscii) {
  const items = am.items || [];
  const idx = Math.max(0, Math.min(am.index || 0, Math.max(0, items.length - 1)));
  const rec = items[idx];
  const arrow = isAscii ? '->' : '→';
  const catColor = categoryTone(rec.category);
  const prevChoice = am.decisions?.[rec.id] || null;
  const stepText = `${idx + 1} / ${items.length}`;
  const isHarness = rec.kind === 'harness';
  const curLabel = isHarness ? rec.currentLabel : formatAdvisorValue(rec.configKey, rec.currentValue);
  const nextLabel = isHarness ? rec.recommendedLabel : formatAdvisorValue(rec.configKey, rec.recommendedValue);

  const badge = isHarness
    ? `${theme.accent(c.bold(`[${safeProse(rec.harnessName || rec.harnessId, isAscii)}]`))} ${catColor(c.bold(`[${String(rec.category || 'safety').toUpperCase()}]`))}`
    : catColor(c.bold(`[${String(rec.category || 'ui').toUpperCase()}]`));

  const out = [
    clipLine(` ${badge} ${c.bold(theme.text(safeProse(rec.title, isAscii)))} ${theme.muted(`(v${safeProse(rec.introducedIn, isAscii)})`)}`, innerW, isAscii),
    '',
  ];

  if (isHarness) {
    const modeLabel = rec.applyMode === 'auto-apply' ? theme.ok('auto-apply (backup first)') : theme.warn('advise-only');
    out.push(clipLine(` ${theme.subtle('Config:')}  ${theme.text(safeProse(rec.displayPath, isAscii))}   ${theme.subtle('Mode:')} ${modeLabel}`, innerW, isAscii));
    out.push(
      clipLine(
        ` ${theme.subtle('Setting:')} ${c.bold(theme.text(safeProse(rec.settingLabel, isAscii)))}   ${theme.warn(safeProse(curLabel, isAscii))} ${theme.accent(arrow)} ${c.bold(theme.ok(safeProse(nextLabel, isAscii)))}`,
        innerW,
        isAscii
      )
    );
  } else {
    out.push(
      clipLine(
        ` ${theme.subtle('Setting:')} ${c.bold(theme.text(safeProse(rec.configKey, isAscii)))}   ${theme.warn(safeProse(curLabel, isAscii))} ${theme.accent(arrow)} ${c.bold(theme.ok(safeProse(nextLabel, isAscii)))}`,
        innerW,
        isAscii
      )
    );
  }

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
  for (const part of wrapText(safeProse(rec.why, isAscii), Math.max(16, innerW - 3))) {
    out.push(clipLine(`  ${theme.text(part)}`, innerW, isAscii));
  }
  const guidanceLines = buildAdvisorGuidanceTuiLines(rec, innerW, { indent: ' ' });
  if (guidanceLines.length > 0) {
    out.push('');
    for (const line of guidanceLines) {
      out.push(clipLine(line, innerW, isAscii));
    }
  }
  if (isHarness) {
    appendHarnessReviewDetails(out, rec, innerW, isAscii);
  }
  return { lines: out, stepText };
}

function buildSummaryBody(am, innerW, isAscii) {
  const arrow = isAscii ? '->' : '→';
  const decisions = collectDecisionList(am);
  const hmDecisions = decisions.filter((d) => d.kind === 'hm');
  const harnessDecisions = decisions.filter((d) => d.kind === 'harness');
  const skippedCount = decisions.filter((d) => d.decision === 'skipped').length;
  const evalById = new Map((am.items || []).filter((r) => r.kind === 'harness').map((r) => [r.id, r]));
  const acceptedAutoHarness = harnessDecisions
    .filter((d) => d.decision === 'accepted' && evalById.get(d.id)?.applyMode === 'auto-apply')
    .map((d) => evalById.get(d.id));
  const acceptedAdviseHarness = harnessDecisions
    .filter((d) => d.decision === 'accepted' && evalById.get(d.id)?.applyMode !== 'auto-apply')
    .map((d) => evalById.get(d.id));

  const plan = planHmRecommendations(am.configSnapshot || DEFAULT_CONFIG, hmDecisions, {
    version: am.version,
    markReviewed: skippedCount === 0 && decisions.length > 0,
    catalog: am.catalog,
    extraDecisions: harnessDecisions.filter((d) => d.decision !== 'skipped').map((d) => ({ id: d.id, decision: /** @type {'accepted' | 'kept' | 'dismissed'} */ (d.decision) })),
    seenHarnesses: skippedCount === 0 ? am.detectedHarnessIds || [] : [],
  });

  const appliedTotal = plan.applied.length + acceptedAutoHarness.length + acceptedAdviseHarness.length;
  const keptTotal = plan.kept.length + harnessDecisions.filter((d) => d.decision === 'kept').length;
  const dismissedTotal = plan.dismissed.length + harnessDecisions.filter((d) => d.decision === 'dismissed').length;

  const out = [
    clipLine(` ${c.bold(theme.accent2(am.saving ? 'Saving settings' : 'Review complete — confirm before saving'))}`, innerW, isAscii),
    clipLine(
      ` ${theme.subtle(`Applied: ${appliedTotal}   Kept: ${keptTotal}   Dismissed: ${dismissedTotal}   Skipped: ${skippedCount}`)}`,
      innerW,
      isAscii
    ),
    '',
  ];
  if (plan.changes.length > 0) {
    out.push(clipLine(` ${c.bold(theme.text('Settings to update (hm config.json):'))}`, innerW, isAscii));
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
  }
  if (acceptedAutoHarness.length > 0) {
    if (plan.changes.length > 0) out.push('');
    out.push(clipLine(` ${c.bold(theme.text('External harness configs (restorable backup created first):'))}`, innerW, isAscii));
    for (const rec of acceptedAutoHarness) {
      out.push(
        clipLine(
          `  ${theme.ok(isAscii ? '+' : icons.ok)} ${theme.accent(`[${safeProse(rec.harnessName, isAscii)}]`)} ${theme.text(safeProse(rec.displayPath, isAscii))} (${safeProse(rec.settingLabel, isAscii)}: ${theme.warn(safeProse(rec.currentLabel, isAscii))} ${theme.accent(arrow)} ${c.bold(theme.ok(safeProse(rec.recommendedLabel, isAscii)))})`,
          innerW,
          isAscii
        )
      );
    }
  }
  if (acceptedAdviseHarness.length > 0) {
    out.push(clipLine(`  ${theme.muted(`Marked done (advise-only, no files modified): ${acceptedAdviseHarness.map((r) => safeProse(r.id, isAscii)).join(', ')}`)}`, innerW, isAscii));
  }
  if (plan.changes.length === 0 && acceptedAutoHarness.length === 0) {
    out.push(clipLine(`  ${theme.muted('No setting values will change (only review decisions will be saved).')}`, innerW, isAscii));
  }
  if (!plan.hasWrite && acceptedAutoHarness.length === 0) {
    out.push(clipLine(`  ${theme.muted('All items were skipped; pressing Enter will close without writing config.json.')}`, innerW, isAscii));
  }
  return { lines: out, plan, hasExternalWrites: acceptedAutoHarness.length > 0 };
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

function hasAcceptedExternalWrites(am) {
  const items = Array.isArray(am?.items) ? am.items : [];
  const decisions = am?.decisions && typeof am.decisions === 'object' ? am.decisions : {};
  return items.some((r) => r.kind === 'harness' && r.applyMode === 'auto-apply' && decisions[r.id] === 'accepted');
}

function buildAdvisorFooter(am, innerW, isAscii, hasExternalWrites = false) {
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
    if (hasExternalWrites) {
      return fitVariant(
        [
          ` ${k('y')} ${c.bold(theme.ok('Confirm Backup & Apply'))}  ${k('b')} ${theme.subtle('Back')}  ${k('Esc')}/${k('q')} ${theme.subtle('Cancel (no changes)')}`,
          ` ${k('y')} ${c.bold(theme.ok('Confirm'))}  ${k('b')} ${theme.subtle('Back')}  ${k('Esc')} ${theme.subtle('Cancel')}`,
        ],
        innerW,
        isAscii
      );
    }
    return fitVariant(
      [
        ` ${k('Enter')} ${c.bold(theme.ok('Save & Apply'))}  ${k('b')} ${theme.subtle('Back')}  ${k('Esc')}/${k('q')} ${theme.subtle('Cancel (no changes)')}`,
        ` ${k('Enter')} ${c.bold(theme.ok('Save'))}  ${k('b')} ${theme.subtle('Back')}  ${k('Esc')} ${theme.subtle('Cancel')}`,
      ],
      innerW,
      isAscii
    );
  }
  const rec = (am.items || [])[Math.max(0, Math.min(am.index || 0, Math.max(0, (am.items || []).length - 1)))];
  const isAdvise = rec?.kind === 'harness' && rec?.applyMode !== 'auto-apply';
  const applyLabel = isAdvise ? 'Mark done' : rec?.kind === 'harness' ? 'Apply (backup)' : 'Apply';
  const hasBack = (am.index || 0) > 0;
  const backPart = hasBack ? `  ${k('b')} ${theme.subtle('Back')}` : '';
  return fitVariant(
    [
      ` ${k('a')} ${c.bold(theme.ok(applyLabel))}  ${k('k')} ${theme.text('Keep')}  ${k('s')} ${theme.subtle('Skip')}  ${k('d')} ${theme.warn('Dismiss')}${backPart}  ${k('Esc')} ${theme.subtle('Exit')}`,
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
export function buildAdvisorModal(am, totalW, totalH, meta = null, progress = '') {
  const safeW = Math.max(20, Math.floor(Number(totalW) || 80));
  const safeH = Math.max(8, Math.floor(Number(totalH) || 24));
  const boxW = Math.min(safeW, Math.max(Math.min(56, safeW), Math.min(92, safeW - 6)));
  const innerW = Math.max(4, boxW - 2);
  const maxBoxH = Math.min(safeH, Math.max(Math.min(10, safeH), safeH - 2));
  const maxInnerH = Math.max(3, maxBoxH - 2);
  const isAscii = getIconMode() === 'ascii';
  const g = getUiGlyphs(isAscii);

  const state = am || createAdvisorModalState();
  let bodyLines = [];
  let rightTitle = state.onlyNew ? `New in v${safeProse(state.version, isAscii)}` : 'Guided Setup';
  let hasExternalWrites = false;

  if (state.phase === 'empty' || !state.items?.length) {
    bodyLines = buildEmptyBody(state, innerW, isAscii);
  } else if (state.phase === 'summary') {
    const built = buildSummaryBody(state, innerW, isAscii);
    bodyLines = built.lines;
    hasExternalWrites = built.hasExternalWrites;
    rightTitle = 'Summary';
  } else {
    const built = buildReviewBody(state, innerW, isAscii);
    bodyLines = built.lines;
    rightTitle = `${built.stepText}${state.onlyNew ? ` ${g.sep} New` : ''}`;
  }

  const footerLine = state.saving
    ? clipLine(progress || ` ${getSpinnerFrame()} Saving config${isAscii ? '...' : '…'} 0s`, innerW, isAscii)
    : buildAdvisorFooter(state, innerW, isAscii, hasExternalWrites);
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
 *   onSave?: (decisions: Array<{ id: string, decision: 'accepted' | 'kept' | 'dismissed' | 'skipped', kind?: 'hm' | 'harness' }>, meta: { markReviewed: boolean, detectedHarnessIds?: string[] }) => void,
 *   onCancel?: () => void,
 *   onReviewAll?: () => void,
 *   onQuit?: () => void,
 * }} [callbacks]
 * @param {{ maxScroll?: number }} [layout]
 * @returns {boolean}
 */
export function handleAdvisorModalKey(am, str, key, callbacks = {}, layout = {}) {
  if (!am) return false;
  if ((key?.ctrl && key?.name === 'c') || str === '\x03') {
    callbacks?.onQuit?.();
    return true;
  }
  if (am.saving) return true;
  if (key?.name === 'escape' || str === '\x1b' || str === 'q') {
    callbacks?.onCancel?.();
    return true;
  }

  const maxScroll = Math.max(0, Math.floor(Number(layout?.maxScroll) || 0));
  if (maxScroll > 0) {
    if (isUpKey(key)) {
      am.scroll = Math.max(0, (am.scroll || 0) - 1);
      return true;
    }
    if (isDownKey(key)) {
      am.scroll = Math.min(maxScroll, (am.scroll || 0) + 1);
      return true;
    }
    if (key?.name === 'pageup') {
      am.scroll = Math.max(0, (am.scroll || 0) - 6);
      return true;
    }
    if (key?.name === 'pagedown') {
      am.scroll = Math.min(maxScroll, (am.scroll || 0) + 6);
      return true;
    }
  }

  if (am.phase === 'empty' || !am.items?.length) {
    if (str === 'r') {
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
    if (str === 'b' || key?.name === 'backspace' || isLeftKey(key)) {
      am.phase = 'review';
      am.index = Math.max(0, am.items.length - 1);
      am.scroll = 0;
      return true;
    }
    const needsExternalConfirm = hasAcceptedExternalWrites(am);
    const confirmed = needsExternalConfirm
      ? str === 'y'
      : isEnterKey(key, str) || str === 'y' || str === 'a';
    if (confirmed) {
      const decisions = collectDecisionList(am);
      const skippedCount = decisions.filter((d) => d.decision === 'skipped').length;
      callbacks?.onSave?.(
        decisions.map(({ id, decision }) => ({ id, decision })),
        { markReviewed: skippedCount === 0 && decisions.length > 0, detectedHarnessIds: am.detectedHarnessIds || [] }
      );
      return true;
    }
    return true;
  }

  const rec = am.items[Math.max(0, Math.min(am.index || 0, am.items.length - 1))];
  if (!rec) {
    am.phase = 'summary';
    return true;
  }

  if (str === 'a' || isEnterKey(key, str)) {
    am.decisions[rec.id] = 'accepted';
    advanceStep(am);
    return true;
  }
  if (str === 'k') {
    am.decisions[rec.id] = 'kept';
    advanceStep(am);
    return true;
  }
  if (str === 's' || isRightKey(key)) {
    am.decisions[rec.id] = 'skipped';
    advanceStep(am);
    return true;
  }
  if (str === 'd') {
    am.decisions[rec.id] = 'dismissed';
    advanceStep(am);
    return true;
  }
  if (str === 'b' || key?.name === 'backspace' || isLeftKey(key)) {
    if ((am.index || 0) > 0) {
      am.index -= 1;
      am.scroll = 0;
    }
    return true;
  }

  return true;
}

/**
 * Attach a dismissible upgrade or newly-detected-harness notice on `state.notice` when unseen
 * applicable recommendations exist (and no higher-priority notice is already active).
 */
export function maybeAttachAdvisorUpgradeNotice(
  state,
  config,
  appVersion,
  env = process.env,
  configExisted = true,
  catalog = null,
  sinceVersion = null,
  detectedHarnesses = null,
  homeDir = undefined,
  harnessCatalog = null
) {
  if (!state || state.welcomeModal) return null;
  if (state.notice && state.notice.kind !== 'advisor-upgrade') return null;
  const effectiveSinceVersion =
    sinceVersion ??
    (!config?.advisorLastReviewedVersion && state.notice?.kind === 'advisor-upgrade'
      ? state.notice.baselineVersion ?? null
      : null);
  const notice = getAdvisorUpgradeNotice(config, env, {
    currentVersion: appVersion,
    configExisted,
    sinceVersion: effectiveSinceVersion,
    catalog,
    detectedHarnesses: detectedHarnesses ?? state.harnesses,
    homeDir,
    harnessCatalog,
  });
  if (!notice) {
    if (state.notice?.kind === 'advisor-upgrade') state.notice = null;
    return null;
  }
  state.notice = {
    level: 'info',
    kind: 'advisor-upgrade',
    version: notice.version,
    baselineVersion: notice.baselineVersion || null,
    count: notice.count,
    detectedHarnesses: notice.detectedHarnesses || [],
    newlyDetectedHarnesses: notice.newlyDetectedHarnesses || [],
    summary: notice.summary,
    text: notice.text,
  };
  return notice;
}

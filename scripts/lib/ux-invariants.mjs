// Deterministic TUI UX budget & invariant checks (#755).
// Evaluates captured plain-text frames for footer clutter, primary Enter-menu row count,
// unreachable digit shortcuts ([10]+, 1-10+), duplicate header/footer chrome, dead-end
// actionability, focus/scroll restoration, clipping/torn boxes, and redaction/NO_COLOR leaks.
// Zero runtime dependencies (Node >= 20, ESM).

import { analyzeScreenGeometry } from '../../src/remote/geometry.js';
import { redactSmokeText } from './smoke-remote-core.mjs';

export const UX_BUDGETS = Object.freeze({
  maxMainFooterItems: 5,
  maxModalFooterItems: 6,
  maxPrimaryMenuRows: 4, // <= 3 primary actions + 1 `More options` entry
  maxUnreachableDigits: 0,
  maxDuplicateChrome: 0,
  maxDeadEnds: 0,
  maxClipping: 0,
  maxRedactionLeaks: 0,
});

const ANSI_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const MASKED_HOME_RE = /(?:(?:\b[A-Za-z]:|\/mnt\/[a-z])?[\\/]+Users[\\/]+|\/home\/)\*+/g;
const BOX_RULE_RE = /^[\s│|]*[─━═-]{4,}[\s│|]*$/;
const BOX_BORDER_RE = /^[\s╭╮╰╯┌┐└┘┏┓┗┛╔╗╚╝─━═│┃║+\-|]+$/;
const NOTICE_BAR_RE = /^\s*(?:[^\s]{1,3}\s+)?(?:ERROR|NOTE):/;
const ACTION_ROW_RE = /(?:^|[│|])\s*(?:[❯▸>*•]\s*)?\[(\d{1,3})\]\s+\S/;
const MORE_OPTIONS_RE = /\bMore options\b/i;
// Unreachable single-key digit labels: `[0]` or `[10]`..`[999]` followed by an action label,
// or shortcut ranges ending above 9 such as `1-10`.
const UNREACHABLE_BRACKET_DIGIT_RE = /(?:^|[\s│|>❯▸*])\[(0|[1-9]\d+)\]\s+[A-Za-z]/g;
const UNREACHABLE_RANGE_RE = /(?:^|[\s[│|])1-([1-9]\d+)(?!\s*\/)(?=\s|\]|$)/g;

// Visible affordances proving a screen/modal is actionable and not a dead end.
const ACTIONABLE_AFFORDANCE_RE =
  /\b(?:Esc|Enter|Back|Cancel|Close|Dismiss|Quit|Install|Discover|Fix|Ask|Retry|Refresh|Update|Preview|Open|Delete|Remove|Restore|Apply|Continue|Skip|Run|Select|Confirm|Help|Settings|Filter|Commands|More options)\b|\[(?:Esc|Enter|q|\?|:|\/|1-\d)\]/i;

const KNOWN_KEYCAP_RE =
  /^(?:\[[^\]\s]{1,12}\]|Enter|Esc|Tab|Space|PgUp|PgDn|Up|Down|↑↓|↑\/↓|\^\/v|←|→|←→|1-\d|Ctrl\+[A-Za-z]|[A-Za-z?!:/,])$/;

/** Strip ANSI escape codes and normalize line endings. */
export function stripPlain(text) {
  return String(text ?? '')
    .replace(ANSI_RE, '')
    .replace(/\r\n?/g, '\n');
}

function splitLines(plainText) {
  const lines = stripPlain(plainText).split('\n');
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  return lines;
}

/**
 * Extract normalized `(key, label)` hint pairs from a single footer or header line.
 * Handles both Unicode (`Enter actions  U update all  / filter`) and ASCII (`[Enter] actions`).
 * @param {string} rawLine
 */
export function extractHintPairs(rawLine) {
  const line = stripPlain(rawLine).trim();
  if (!line || NOTICE_BAR_RE.test(line)) return [];
  // Strip outer box borders if parsing a modal footer row.
  const inner = line.replace(/^[│┃║|]\s*/, '').replace(/\s*[│┃║|]$/, '').trim();
  if (!inner) return [];
  // Drop trailing status text after `  · ` or `  | ` in main screen footers.
  const beforeStatus = inner.split(/\s{2,}[·|]\s+/)[0].trim();
  if (!beforeStatus) return [];
  const chunks = beforeStatus.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
  const pairs = [];
  for (const chunk of chunks) {
    // Handle slash-grouped key hints like `↑↓ / 1-4 select` or `Esc/← Back`
    const m = /^(\S+(?:\s*\/\s*\S+)?)\s+(.+)$/.exec(chunk);
    if (!m) continue;
    const rawKey = m[1].replace(/^\[|\]$/g, '').trim();
    const label = m[2].trim();
    if (!rawKey || !label) continue;
    if (KNOWN_KEYCAP_RE.test(m[1]) || KNOWN_KEYCAP_RE.test(rawKey) || rawKey.includes('/')) {
      pairs.push({ key: rawKey.toLowerCase(), label: label.toLowerCase(), raw: chunk });
    }
  }
  return pairs;
}

/**
 * Locate the effective footer line for either a main tab screen or a modal overlay.
 * @param {string[]} lines
 * @param {boolean} isModal
 */
function findFooterLine(lines, isModal) {
  if (!lines.length) return '';
  if (!isModal) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim()) return lines[i];
    }
    return '';
  }
  // Inside a modal overlay: prefer the first non-empty non-border line after the last horizontal rule.
  let lastRuleIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (BOX_RULE_RE.test(lines[i])) {
      lastRuleIdx = i;
      break;
    }
  }
  if (lastRuleIdx >= 0) {
    for (let i = lastRuleIdx + 1; i < lines.length; i++) {
      const stripped = lines[i].replace(/^[│┃║|\s]+|[│┃║|\s]+$/g, '').trim();
      if (stripped && !BOX_BORDER_RE.test(lines[i])) return lines[i];
    }
  }
  // Fallback: last non-border content row inside the modal.
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() && !BOX_BORDER_RE.test(lines[i])) return lines[i];
  }
  return '';
}

/**
 * Count footer hint items and check against the footer item budget.
 * @param {string} plainText
 * @param {{ isModal?: boolean, maxFooterItems?: number }} [opts]
 */
export function checkFooterBudget(plainText, opts = {}) {
  const isModal = Boolean(opts.isModal);
  const budget =
    typeof opts.maxFooterItems === 'number'
      ? opts.maxFooterItems
      : isModal
        ? UX_BUDGETS.maxModalFooterItems
        : UX_BUDGETS.maxMainFooterItems;
  const lines = splitLines(plainText);
  const footerLine = findFooterLine(lines, isModal);
  const pairs = extractHintPairs(footerLine);
  const count = pairs.length;
  return {
    ok: count <= budget,
    footerItems: count,
    budget,
    footerLine: footerLine.trim(),
    pairs,
  };
}

/**
 * Count rendered selectable action rows in an Enter action-menu frame.
 * @param {string} plainText
 * @param {{ maxPrimaryMenuRows?: number }} [opts]
 */
export function checkPrimaryMenuRowBudget(plainText, opts = {}) {
  const budget = typeof opts.maxPrimaryMenuRows === 'number' ? opts.maxPrimaryMenuRows : UX_BUDGETS.maxPrimaryMenuRows;
  const lines = splitLines(plainText);
  const actionRows = [];
  let hasMoreOptionsRow = false;
  for (let i = 0; i < lines.length; i++) {
    const m = ACTION_ROW_RE.exec(lines[i]);
    if (m) {
      actionRows.push({ row: i + 1, index: Number(m[1]), text: lines[i].trim() });
      if (MORE_OPTIONS_RE.test(lines[i])) hasMoreOptionsRow = true;
    }
  }
  const realActions = actionRows.filter((r) => !MORE_OPTIONS_RE.test(r.text)).length;
  return {
    ok: actionRows.length > 0 && actionRows.length <= budget && realActions > 0,
    primaryActionRows: actionRows.length,
    realActions,
    hasMoreOptionsRow,
    budget,
    actionRows,
  };
}

/**
 * Detect unreachable digit shortcut labels (`[0]`, `[10]`+, or `1-10`+ ranges).
 * @param {string} plainText
 */
export function findUnreachableDigitLabels(plainText) {
  const lines = splitLines(plainText);
  const findings = [];
  lines.forEach((line, idx) => {
    for (const m of line.matchAll(UNREACHABLE_BRACKET_DIGIT_RE)) {
      findings.push({ row: idx + 1, label: `[${m[1]}]` });
    }
    for (const m of line.matchAll(UNREACHABLE_RANGE_RE)) {
      findings.push({ row: idx + 1, label: `1-${m[1]}` });
    }
  });
  return findings;
}

/**
 * Detect duplicate keycap/hint chrome within the footer or duplicated across header and footer.
 * @param {string} plainText
 * @param {{ isModal?: boolean }} [opts]
 */
export function findDuplicateChromeHints(plainText, opts = {}) {
  const lines = splitLines(plainText);
  const duplicates = [];
  const footerLine = findFooterLine(lines, Boolean(opts.isModal));
  const footerPairs = extractHintPairs(footerLine);

  const seenFooterKeys = new Set();
  for (const p of footerPairs) {
    if (seenFooterKeys.has(p.key)) {
      duplicates.push({ scope: 'footer', key: p.key, label: p.label });
    }
    seenFooterKeys.add(p.key);
  }

  if (!opts.isModal && lines.length >= 2) {
    const headerLines = lines.slice(0, 2);
    const headerPairs = headerLines.flatMap((l) => extractHintPairs(l));
    for (const hp of headerPairs) {
      if (footerPairs.some((fp) => fp.key === hp.key && fp.label === hp.label)) {
        duplicates.push({ scope: 'header-footer', key: hp.key, label: hp.label });
      }
    }
  }

  return duplicates;
}

/**
 * Verify that the surface presents at least one actionable next step or dismissal hint
 * (zero dead ends).
 * @param {string} plainText
 * @param {{ id?: string, kind?: string }} [surface]
 */
export function checkDeadEndActionability(plainText, surface = {}) {
  const text = stripPlain(plainText);
  const nonEmptyLines = splitLines(text).filter((l) => l.trim().length > 0);
  if (nonEmptyLines.length === 0) {
    return { ok: false, deadEnds: 1, reason: 'Frame is completely blank' };
  }
  const hasAffordance = ACTIONABLE_AFFORDANCE_RE.test(text);
  if (!hasAffordance) {
    return {
      ok: false,
      deadEnds: 1,
      reason: `Surface "${surface.id || 'unknown'}" shows no visible action or escape affordance`,
    };
  }
  if (surface.kind === 'action-menu') {
    const menuCheck = checkPrimaryMenuRowBudget(text);
    if (menuCheck.realActions === 0) {
      return {
        ok: false,
        deadEnds: 1,
        reason: `Action menu "${surface.id || 'unknown'}" has zero actionable entries`,
      };
    }
  }
  return { ok: true, deadEnds: 0, reason: null };
}

/**
 * Verify that dismissing a modal/submenu restores the prior tab, selection, and scroll position.
 * @param {{ tab?: any, selected?: any, activeModal?: string | null, inspectorScroll?: number, scrollOffset?: number }} before
 * @param {{ tab?: any, selected?: any, activeModal?: string | null, inspectorScroll?: number, scrollOffset?: number }} after
 * @param {{ expectedModal?: string | null }} [opts]
 */
export function checkFocusScrollRestoration(before, after, opts = {}) {
  const expectedModal = opts.expectedModal ?? null;
  const violations = [];
  if (!before || !after) {
    return { ok: false, violations: [{ ruleId: 'focus-scroll-restoration', message: 'Missing before/after state snapshot' }] };
  }
  if ((after.activeModal ?? null) !== expectedModal) {
    violations.push({
      ruleId: 'focus-scroll-restoration',
      message: `Expected activeModal=${String(expectedModal)}, got ${String(after.activeModal ?? null)}`,
    });
  }
  if (before.tab !== undefined && after.tab !== before.tab) {
    violations.push({
      ruleId: 'focus-scroll-restoration',
      message: `Active tab drifted from ${String(before.tab)} to ${String(after.tab)}`,
    });
  }
  if (before.selected !== undefined) {
    const sameSel = JSON.stringify(before.selected) === JSON.stringify(after.selected);
    if (!sameSel) {
      violations.push({
        ruleId: 'focus-scroll-restoration',
        message: `Selection drifted from ${JSON.stringify(before.selected)} to ${JSON.stringify(after.selected)}`,
      });
    }
  }
  if (before.inspectorScroll !== undefined && after.inspectorScroll !== before.inspectorScroll) {
    violations.push({
      ruleId: 'focus-scroll-restoration',
      message: `inspectorScroll drifted from ${before.inspectorScroll} to ${after.inspectorScroll}`,
    });
  }
  if (before.scrollOffset !== undefined && after.scrollOffset !== before.scrollOffset) {
    violations.push({
      ruleId: 'focus-scroll-restoration',
      message: `scrollOffset drifted from ${before.scrollOffset} to ${after.scrollOffset}`,
    });
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Check frame clipping, overflow, torn box borders, raw escape leaks, and JS artifacts.
 * @param {string} plainText
 * @param {{ cols?: number, rows?: number }} [dims]
 */
export function checkClippingAndGeometry(plainText, dims = {}) {
  const geometry = analyzeScreenGeometry(stripPlain(plainText), dims);
  const violations = [];
  if (geometry.incomplete) {
    violations.push({ ruleId: 'clipping-and-geometry', message: 'Geometry audit incomplete (oversized or truncated frame)' });
  }
  if (geometry.overflowLines.length > 0) {
    violations.push({
      ruleId: 'clipping-and-geometry',
      message: `${geometry.overflowLines.length} line(s) overflow viewport width ${geometry.cols}`,
    });
  }
  if (dims.rows > 0 && geometry.lineCount > dims.rows) {
    violations.push({
      ruleId: 'clipping-and-geometry',
      message: `Rendered ${geometry.lineCount} rows exceeding viewport height ${dims.rows}`,
    });
  }
  const torn = geometry.boxes.filter((b) => !b.closed);
  if (torn.length > 0) {
    violations.push({
      ruleId: 'clipping-and-geometry',
      message: `${torn.length} torn box border(s) detected`,
    });
  }
  if (geometry.rawEscLeaks.length > 0) {
    violations.push({
      ruleId: 'clipping-and-geometry',
      message: `${geometry.rawEscLeaks.length} raw ANSI escape fragment(s) visible in plain text`,
    });
  }
  if (geometry.jsArtifacts.length > 0) {
    violations.push({
      ruleId: 'clipping-and-geometry',
      message: `JS artifact visible: ${geometry.jsArtifacts.map((a) => a.match).join(', ')}`,
    });
  }
  return {
    ok: violations.length === 0,
    clippingCount: violations.length,
    geometry,
    violations,
  };
}

/**
 * Check for unredacted home paths, secrets, host identity tokens, or NO_COLOR leaks.
 * @param {string} plainText
 * @param {{ geometry?: any, identityTokens?: string[], noColor?: boolean, colorLeak?: boolean }} [opts]
 */
export function checkRedactionAndLeaks(plainText, opts = {}) {
  const clean = stripPlain(plainText);
  const geometry = opts.geometry || analyzeScreenGeometry(clean);
  const violations = [];
  if (geometry.unredactedHomePaths.length > 0) {
    violations.push({
      ruleId: 'redaction-leak',
      message: `${geometry.unredactedHomePaths.length} unredacted home path(s) visible`,
    });
  }
  const probe = clean.replace(MASKED_HOME_RE, '~');
  if (redactSmokeText(probe) !== probe) {
    violations.push({
      ruleId: 'redaction-leak',
      message: 'Secret or sensitive token pattern detected in frame text',
    });
  }
  for (const token of opts.identityTokens || []) {
    if (token && token.length >= 3 && clean.toLowerCase().includes(token.toLowerCase())) {
      violations.push({
        ruleId: 'redaction-leak',
        message: 'Host identity token leaked into captured frame',
      });
      break;
    }
  }
  if (opts.noColor && opts.colorLeak) {
    violations.push({
      ruleId: 'no-color-leak',
      message: 'ANSI color escape emitted under NO_COLOR',
    });
  }
  return { ok: violations.length === 0, leakCount: violations.length, violations };
}

/**
 * Run every deterministic UX invariant on a single captured frame.
 * @param {string} plainText
 * @param {{
 *   surface?: { id?: string, kind?: string, modalId?: string | null, expectedKeypressesToFix?: number | null },
 *   viewport?: { cols?: number, rows?: number },
 *   noColor?: boolean,
 *   colorLeak?: boolean,
 *   identityTokens?: string[],
 *   budgets?: Partial<typeof UX_BUDGETS>,
 * }} [ctx]
 */
export function evaluateFrameInvariants(plainText, ctx = {}) {
  const surface = ctx.surface || {};
  const budgets = { ...UX_BUDGETS, ...ctx.budgets };
  const isModal = Boolean(surface.modalId) || ['modal', 'action-menu', 'submenu', 'picker'].includes(surface.kind);
  const lines = splitLines(plainText);

  const violations = [];
  const footer = checkFooterBudget(plainText, {
    isModal,
    maxFooterItems: isModal ? budgets.maxModalFooterItems : budgets.maxMainFooterItems,
  });
  if (!footer.ok) {
    violations.push({
      ruleId: 'footer-item-budget',
      severity: 'medium',
      message: `Footer has ${footer.footerItems} items (budget <= ${footer.budget})`,
    });
  }

  let primaryActionRows = 0;
  if (surface.kind === 'action-menu') {
    const menuCheck = checkPrimaryMenuRowBudget(plainText, { maxPrimaryMenuRows: budgets.maxPrimaryMenuRows });
    primaryActionRows = menuCheck.primaryActionRows;
    if (!menuCheck.ok) {
      violations.push({
        ruleId: 'primary-menu-row-budget',
        severity: 'high',
        message: `Primary Enter menu has ${menuCheck.primaryActionRows} rows (${menuCheck.realActions} real actions; budget 1..${menuCheck.budget})`,
      });
    }
  }

  const unreachable = findUnreachableDigitLabels(plainText);
  if (unreachable.length > budgets.maxUnreachableDigits) {
    violations.push({
      ruleId: 'unreachable-digit-label',
      severity: 'high',
      message: `Unreachable digit shortcut(s): ${unreachable.map((u) => u.label).join(', ')}`,
    });
  }

  const dupes = findDuplicateChromeHints(plainText, { isModal });
  if (dupes.length > budgets.maxDuplicateChrome) {
    violations.push({
      ruleId: 'duplicate-chrome',
      severity: 'medium',
      message: `Duplicate header/footer chrome hint(s): ${dupes.map((d) => `${d.scope}:${d.key}`).join(', ')}`,
    });
  }

  const deadEnd = checkDeadEndActionability(plainText, surface);
  if (deadEnd.deadEnds > budgets.maxDeadEnds) {
    violations.push({
      ruleId: 'dead-end-actionability',
      severity: 'high',
      message: deadEnd.reason || 'Dead-end screen detected',
    });
  }

  const clip = checkClippingAndGeometry(plainText, ctx.viewport || {});
  for (const v of clip.violations) {
    violations.push({ ...v, severity: 'high' });
  }

  const redact = checkRedactionAndLeaks(plainText, {
    geometry: clip.geometry,
    identityTokens: ctx.identityTokens,
    noColor: ctx.noColor,
    colorLeak: ctx.colorLeak,
  });
  for (const v of redact.violations) {
    violations.push({ ...v, severity: 'critical' });
  }

  const metrics = {
    rows: lines.length,
    footerItems: footer.footerItems,
    primaryActionRows,
    keypressesToFix: surface.expectedKeypressesToFix ?? null,
    deadEnds: deadEnd.deadEnds,
    unreachableDigits: unreachable.length,
    duplicateChrome: dupes.length,
    clipping: clip.clippingCount,
    redactionLeaks: redact.leakCount,
    violationCount: violations.length,
  };

  return {
    ok: violations.length === 0,
    metrics,
    violations,
    geometry: clip.geometry,
  };
}

/**
 * Aggregate per-frame invariant evaluations into per-surface worst-case metrics
 * (ready for `hm-qa/metrics/<date>.json` and downward-only PR ratchet comparisons).
 * @param {Array<{ surfaceId: string, kind?: string, fixture?: string, viewport?: string, variant?: string, metrics: any, violations?: any[] }>} frameResults
 */
export function aggregateSurfaceMetrics(frameResults) {
  /** @type {Record<string, any>} */
  const surfaces = {};
  for (const item of frameResults) {
    const id = item.surfaceId;
    const m = item.metrics || {};
    if (!surfaces[id]) {
      surfaces[id] = {
        id,
        kind: item.kind || 'unknown',
        fixture: item.fixture || 'default',
        frames: 0,
        rows: 0,
        footerItems: 0,
        primaryActionRows: 0,
        keypressesToFix: m.keypressesToFix ?? null,
        deadEnds: 0,
        unreachableDigits: 0,
        duplicateChrome: 0,
        clipping: 0,
        redactionLeaks: 0,
        violationCount: 0,
        violations: [],
      };
    }
    const acc = surfaces[id];
    acc.frames += 1;
    acc.rows = Math.max(acc.rows, Number(m.rows) || 0);
    acc.footerItems = Math.max(acc.footerItems, Number(m.footerItems) || 0);
    acc.primaryActionRows = Math.max(acc.primaryActionRows, Number(m.primaryActionRows) || 0);
    if (typeof m.keypressesToFix === 'number') {
      acc.keypressesToFix = acc.keypressesToFix === null ? m.keypressesToFix : Math.max(acc.keypressesToFix, m.keypressesToFix);
    }
    acc.deadEnds = Math.max(acc.deadEnds, Number(m.deadEnds) || 0);
    acc.unreachableDigits = Math.max(acc.unreachableDigits, Number(m.unreachableDigits) || 0);
    acc.duplicateChrome = Math.max(acc.duplicateChrome, Number(m.duplicateChrome) || 0);
    acc.clipping = Math.max(acc.clipping, Number(m.clipping) || 0);
    acc.redactionLeaks = Math.max(acc.redactionLeaks, Number(m.redactionLeaks) || 0);
    acc.violationCount += Number(m.violationCount) || 0;
    for (const v of item.violations || []) {
      const key = `${v.ruleId}:${v.message}`;
      if (!acc.violations.some((e) => `${e.ruleId}:${e.message}` === key)) {
        acc.violations.push({
          ruleId: v.ruleId,
          severity: v.severity || 'medium',
          message: v.message,
          viewport: item.viewport || null,
          variant: item.variant || null,
        });
      }
    }
  }

  const list = Object.values(surfaces);
  const summary = {
    surfaces: list.length,
    frames: frameResults.length,
    totalViolations: list.reduce((s, x) => s + x.violationCount, 0),
    brokenBudgets: list.filter((x) => x.violationCount > 0).length,
    maxFooterItems: Math.max(0, ...list.map((x) => x.footerItems)),
    maxPrimaryActionRows: Math.max(0, ...list.map((x) => x.primaryActionRows)),
    totalDeadEnds: list.reduce((s, x) => s + x.deadEnds, 0),
    totalUnreachableDigits: list.reduce((s, x) => s + x.unreachableDigits, 0),
    totalDuplicateChrome: list.reduce((s, x) => s + x.duplicateChrome, 0),
    totalClipping: list.reduce((s, x) => s + x.clipping, 0),
    totalRedactionLeaks: list.reduce((s, x) => s + x.redactionLeaks, 0),
  };
  return { summary, surfaces };
}

const RATCHET_METRICS = Object.freeze([
  'footerItems',
  'primaryActionRows',
  'keypressesToFix',
  'deadEnds',
  'unreachableDigits',
  'duplicateChrome',
  'clipping',
  'redactionLeaks',
  'violationCount',
]);

/**
 * Downward-only PR regression comparison: fails only when any surface metric worsens compared to
 * `baseline` OR introduces a new hard-budget violation. Improvements pass and are reported.
 * @param {{ surfaces?: Record<string, any> } | null} baseline
 * @param {{ surfaces?: Record<string, any> }} current
 */
export function compareUxMetrics(baseline, current) {
  const baseSurfaces = baseline?.surfaces || {};
  const curSurfaces = current?.surfaces || {};
  const regressions = [];
  const improvements = [];

  for (const [id, cur] of Object.entries(curSurfaces).sort(([a], [b]) => a.localeCompare(b))) {
    const base = baseSurfaces[id] || null;
    if (!base) {
      // Newly added surface must have zero invariant violations.
      if ((cur.violationCount || 0) > 0) {
        regressions.push({
          surfaceId: id,
          metric: 'violationCount',
          baseline: 0,
          current: cur.violationCount,
          message: `New surface "${id}" has ${cur.violationCount} UX invariant violation(s)`,
        });
      }
      continue;
    }
    for (const metric of RATCHET_METRICS) {
      const bVal = base[metric];
      const cVal = cur[metric];
      if (typeof bVal !== 'number' || typeof cVal !== 'number') continue;
      if (cVal > bVal) {
        regressions.push({
          surfaceId: id,
          metric,
          baseline: bVal,
          current: cVal,
          delta: cVal - bVal,
          message: `${id}: ${metric} regressed ${bVal} -> ${cVal}`,
        });
      } else if (cVal < bVal) {
        improvements.push({
          surfaceId: id,
          metric,
          baseline: bVal,
          current: cVal,
          delta: cVal - bVal,
        });
      }
    }
  }

  return {
    ok: regressions.length === 0,
    regressions,
    improvements,
  };
}

/**
 * Generate a Markdown UX Delta summary table comparing a previous release tag's metrics
 * against the release candidate's metrics (Part 4: Closed Release Loop).
 * @param {{ version?: string, surfaces?: Record<string, any> }} prevMetrics
 * @param {{ version?: string, surfaces?: Record<string, any> }} nextMetrics
 */
export function formatUxDeltaMarkdown(prevMetrics, nextMetrics) {
  const prevSurfaces = prevMetrics?.surfaces || {};
  const nextSurfaces = nextMetrics?.surfaces || {};
  const allIds = [...new Set([...Object.keys(prevSurfaces), ...Object.keys(nextSurfaces)])].sort();
  const prevLabel = prevMetrics?.version || 'previous';
  const nextLabel = nextMetrics?.version || 'current';
  const tracked = ['footerItems', 'primaryActionRows', 'keypressesToFix', 'deadEnds', 'unreachableDigits', 'duplicateChrome', 'clipping', 'redactionLeaks'];

  const rows = [];
  let improvedCount = 0;
  let regressedCount = 0;

  for (const id of allIds) {
    const p = prevSurfaces[id];
    const n = nextSurfaces[id];
    if (!p && n) {
      rows.push(`| \`${id}\` | added | new surface (${n.violationCount || 0} violation(s)) |`);
      if ((n.violationCount || 0) > 0) regressedCount += 1;
      continue;
    }
    if (p && !n) {
      rows.push(`| \`${id}\` | removed | — |`);
      continue;
    }
    const changes = [];
    let dir = 0;
    for (const metric of tracked) {
      const a = p[metric];
      const b = n[metric];
      if (typeof a !== 'number' || typeof b !== 'number' || a === b) continue;
      const sign = b - a > 0 ? `+${b - a}` : `${b - a}`;
      changes.push(`${metric}: ${a} -> ${b} (${sign})`);
      if (b > a) dir = 1;
      else if (dir === 0) dir = -1;
    }
    if (!changes.length) continue;
    const status = dir > 0 ? 'regressed' : 'improved';
    if (dir > 0) regressedCount += 1;
    else improvedCount += 1;
    rows.push(`| \`${id}\` | ${status} | ${changes.join(', ')} |`);
  }

  const lines = [
    `## UX Delta (${prevLabel} -> ${nextLabel})`,
    '',
    `Surfaces compared: ${allIds.length} · Improved: ${improvedCount} · Regressed: ${regressedCount}`,
    '',
  ];
  if (rows.length === 0) {
    lines.push('No UX metric changes between releases.');
  } else {
    lines.push('| Surface | Status | Metric Delta |');
    lines.push('| --- | --- | --- |');
    lines.push(...rows);
  }
  lines.push('');
  return lines.join('\n');
}

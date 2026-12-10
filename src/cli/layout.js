// COLUMNS-aware CLI layout, divider, column-width allocation, and table-row helpers.
// Zero runtime dependencies; grapheme-safe, ANSI/OSC-8-safe, NO_COLOR-safe, and --ascii-safe.

import {
  BOX,
  getIconMode,
  SYM,
  asciiSafe,
  isAsciiMode,
  padRight,
  sanitizeTextKeepVerbatim,
  segmentWrapCells,
  stripAnsi,
  truncateVisible,
  visibleLength,
  wrapText,
} from '../ansi.js';

export const MIN_CLI_COLUMNS = 40;
export const MAX_CLI_COLUMNS = 300;
export const DEFAULT_CLI_COLUMNS = 100;

const POSITIVE_INT_RE = /^\d+$/;

function clampColumns(value) {
  return Math.max(MIN_CLI_COLUMNS, Math.min(MAX_CLI_COLUMNS, Math.floor(value)));
}

/**
 * Resolve effective CLI output width in terminal columns.
 * Precedence: valid positive integer `env.COLUMNS` -> `stream.columns` -> `defaultWidth`,
 * clamped to `[40, 300]`.
 *
 * @param {Record<string, string | undefined> | null} [env]
 * @param {{ columns?: number } | null} [stream]
 * @param {number} [defaultWidth]
 * @returns {number}
 */
export function resolveCliColumns(
  env = process.env,
  stream = process.stdout,
  defaultWidth = DEFAULT_CLI_COLUMNS
) {
  const rawEnv = env && typeof env === 'object' ? env.COLUMNS : undefined;
  if (typeof rawEnv === 'string') {
    const trimmed = rawEnv.trim();
    if (POSITIVE_INT_RE.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        return clampColumns(parsed);
      }
    }
  } else if (typeof rawEnv === 'number' && Number.isSafeInteger(rawEnv) && rawEnv > 0) {
    return clampColumns(rawEnv);
  }

  const streamCols = stream && typeof stream === 'object' ? stream.columns : undefined;
  if (typeof streamCols === 'number' && Number.isInteger(streamCols) && streamCols > 0) {
    return clampColumns(streamCols);
  }

  if (typeof defaultWidth === 'number' && Number.isFinite(defaultWidth) && defaultWidth > 0) {
    return clampColumns(defaultWidth);
  }
  return DEFAULT_CLI_COLUMNS;
}

/**
 * Render an indented horizontal divider line whose visible width never exceeds `width`.
 * Uses `BOX.h` dynamically so `--ascii` mode emits `-` instead of `─`.
 *
 * @param {number} width
 * @param {string} [ch]
 * @param {number} [indent]
 * @returns {string}
 */
export function dividerLine(width, ch = BOX.h, indent = 2) {
  const safeWidth =
    typeof width === 'number' && Number.isFinite(width) && width > 0
      ? Math.floor(width)
      : DEFAULT_CLI_COLUMNS;
  const safeIndent = Math.max(0, Math.min(Math.floor(Number(indent) || 0), safeWidth));
  const glyph = typeof ch === 'string' && ch.length > 0 ? ch : BOX.h;
  const glyphWidth = Math.max(1, visibleLength(glyph));
  const maxInner = Math.max(0, safeWidth - safeIndent);
  const desiredInner = Math.max(10, safeWidth - safeIndent * 2);
  const clampedInner = Math.min(maxInner, desiredInner);
  const repeatCount = Math.floor(clampedInner / glyphWidth);
  return ' '.repeat(safeIndent) + glyph.repeat(repeatCount);
}

/**
 * Truncate a single cell to at most `maxWidth` visible display cells while preserving ANSI SGR/OSC-8
 * sequences and respecting `--ascii` mode (no Unicode ellipsis when ASCII mode is active).
 *
 * @param {unknown} str
 * @param {number} maxWidth
 * @returns {string}
 */
export function truncateCell(str, maxWidth) {
  const w = Math.max(0, Math.floor(Number(maxWidth) || 0));
  if (w === 0) return '';
  const raw = asciiSafe(String(str ?? '').replace(/\t/g, '  '));
  if (visibleLength(raw) <= w) return raw;

  // Explicit ASCII text mode: truncateVisible() already reserves room for an ASCII ellipsis.
  if (isAsciiMode()) return truncateVisible(raw, w);

  if (getIconMode() === 'ascii') {
    if (w >= 4) {
      const cut = truncateVisible(raw, w - 2);
      return cut.replace(/[….](\x1b\[0m)?$/, '...$1');
    }
    const cut = truncateVisible(raw, w);
    return cut.replace(/[….](\x1b\[0m)?$/, '.$1');
  }
  return truncateVisible(raw, w);
}

/**
 * Pad or truncate a cell to exact visible width `width`, preserving ANSI SGR/OSC-8 escapes
 * and double-width grapheme alignment.
 *
 * @param {unknown} str
 * @param {number} width
 * @returns {string}
 */
export function padCell(str, width) {
  const w = Math.max(0, Math.floor(Number(width) || 0));
  if (w === 0) return '';
  const raw = asciiSafe(String(str ?? '').replace(/\t/g, '  '));
  const len = visibleLength(raw);
  if (len <= w) return padRight(raw, w);
  const truncated = truncateCell(raw, w);
  const truncLen = visibleLength(truncated);
  return truncLen < w ? truncated + ' '.repeat(w - truncLen) : truncated;
}

/**
 * Deterministically allocate column widths so `indent + sum(widths) + gap * (cols - 1) <= totalWidth`.
 *
 * Each spec supports:
 * - `key?: string` (optional identifier)
 * - `min?: number` (minimum desired column width)
 * - `max?: number` (maximum column width; defaults to `Infinity` for flex/weighted columns, else `min`)
 * - `weight?: number` (growth weight when distributing extra space)
 * - `flex?: boolean` (shorthand for expandable column with default `weight: 1`, `max: Infinity`)
 *
 * @param {number} totalWidth
 * @param {Array<{ key?: string, width?: number, min?: number, max?: number, weight?: number, flex?: boolean }>} specs
 * @param {number} [indent]
 * @param {number} [gap]
 * @returns {number[]}
 */
export function allocateColumnWidths(totalWidth, specs, indent = 2, gap = 2) {
  if (!Array.isArray(specs) || specs.length === 0) return [];

  const safeTotal =
    typeof totalWidth === 'number' && Number.isFinite(totalWidth) && totalWidth > 0
      ? Math.floor(totalWidth)
      : DEFAULT_CLI_COLUMNS;
  const safeIndent = Math.max(0, Math.floor(Number(indent) || 0));
  const safeGap = Math.max(0, Math.floor(Number(gap) || 0));
  const n = specs.length;
  const gapsTotal = safeGap * Math.max(0, n - 1);
  const budget = Math.max(0, safeTotal - safeIndent - gapsTotal);

  const normalized = specs.map((spec) => {
    const s = spec && typeof spec === 'object' ? spec : {};
    const rawMin = s.min !== undefined ? s.min : s.width !== undefined ? s.width : 1;
    const min = Math.max(1, Math.floor(Number(rawMin) || 1));
    const hasExplicitWeight = typeof s.weight === 'number' && Number.isFinite(s.weight) && s.weight > 0;
    const isFlex = Boolean(s.flex) || hasExplicitWeight;
    const weight = hasExplicitWeight ? s.weight : s.flex ? 1 : 0;
    let max;
    if (typeof s.max === 'number' && Number.isFinite(s.max) && s.max > 0) {
      max = Math.max(min, Math.floor(s.max));
    } else if (s.flex) {
      max = Infinity;
    } else if (s.width !== undefined && Number.isFinite(s.width) && s.width > 0) {
      max = Math.max(min, Math.floor(s.width));
    } else if (hasExplicitWeight) {
      max = Infinity;
    } else {
      max = min;
    }
    return { min, max, weight, isFlex };
  });

  const widths = normalized.map((s) => s.min);
  let sum = widths.reduce((acc, v) => acc + v, 0);

  if (budget === 0) {
    return widths.map(() => 0);
  }

  if (sum > budget) {
    if (budget <= n) {
      return widths.map((_, idx) => (idx < budget ? 1 : 0));
    }
    // Water-fill shrink from the widest columns first so no single column gets crushed to 1 char.
    let deficit = sum - budget;
    while (deficit > 0) {
      let bestIdx = -1;
      for (let i = 0; i < n; i++) {
        if (widths[i] <= 1) continue;
        if (bestIdx === -1) {
          bestIdx = i;
          continue;
        }
        if (widths[i] > widths[bestIdx]) {
          bestIdx = i;
        } else if (widths[i] === widths[bestIdx]) {
          // Tie-break: shrink flex columns first, then rightmost column
          if (normalized[i].isFlex && !normalized[bestIdx].isFlex) {
            bestIdx = i;
          } else if (normalized[i].isFlex === normalized[bestIdx].isFlex && i > bestIdx) {
            bestIdx = i;
          }
        }
      }
      if (bestIdx === -1) break;
      widths[bestIdx] -= 1;
      deficit -= 1;
    }
    return widths;
  }

  let rem = budget - sum;

  // Pass 1: distribute extra space proportionally to weighted/flex columns up to their `max`.
  while (rem > 0) {
    const eligible = [];
    let totalWeight = 0;
    for (let i = 0; i < n; i++) {
      if (normalized[i].weight > 0 && widths[i] < normalized[i].max) {
        eligible.push(i);
        totalWeight += normalized[i].weight;
      }
    }
    if (eligible.length === 0 || totalWeight <= 0) break;

    let distributed = 0;
    const remainders = [];
    for (const idx of eligible) {
      const cap = normalized[idx].max - widths[idx];
      const exact = (rem * normalized[idx].weight) / totalWeight;
      const whole = Math.min(cap, Math.floor(exact));
      if (whole > 0) {
        widths[idx] += whole;
        distributed += whole;
      }
      if (widths[idx] < normalized[idx].max) {
        remainders.push({ idx, frac: exact - Math.floor(exact), weight: normalized[idx].weight });
      }
    }
    rem -= distributed;

    if (rem > 0 && remainders.length > 0) {
      remainders.sort((a, b) => b.frac - a.frac || b.weight - a.weight || a.idx - b.idx);
      let bump = 0;
      for (const item of remainders) {
        if (rem <= 0) break;
        if (widths[item.idx] < normalized[item.idx].max) {
          widths[item.idx] += 1;
          rem -= 1;
          bump += 1;
        }
      }
      if (distributed === 0 && bump === 0) break;
    } else if (distributed === 0) {
      break;
    }
  }

  // Pass 2: if space remains, grow any non-weighted columns that have `max > widths[i]`.
  while (rem > 0) {
    const eligible = [];
    for (let i = 0; i < n; i++) {
      if (widths[i] < normalized[i].max) eligible.push(i);
    }
    if (eligible.length === 0) break;
    const share = Math.max(1, Math.floor(rem / eligible.length));
    let added = 0;
    for (const idx of eligible) {
      if (rem <= 0) break;
      const add = Math.min(rem, share, normalized[idx].max - widths[idx]);
      if (add > 0) {
        widths[idx] += add;
        rem -= add;
        added += add;
      }
    }
    if (added === 0) break;
  }

  return widths;
}

/**
 * Format a single table row using allocated `widths`.
 * Pads columns `0 .. n-2` with `padCell` and truncates the final column with `truncateCell`
 * (no trailing padding whitespace) so no row wraps mid-cell or corrupts ANSI/OSC-8 escapes.
 *
 * @param {unknown[]} cells
 * @param {number[]} widths
 * @param {number} [indent]
 * @param {number} [gap]
 * @returns {string}
 */
export function formatTableRow(cells, widths, indent = 2, gap = 2) {
  if (!Array.isArray(widths) || widths.length === 0) return '';
  const safeIndent = Math.max(0, Math.floor(Number(indent) || 0));
  const safeGap = Math.max(0, Math.floor(Number(gap) || 0));
  const gapStr = ' '.repeat(safeGap);
  const safeCells = Array.isArray(cells) ? cells : [];

  const parts = [];
  let lastNonZeroIdx = -1;
  for (let i = widths.length - 1; i >= 0; i--) {
    if (Math.floor(Number(widths[i]) || 0) > 0) {
      lastNonZeroIdx = i;
      break;
    }
  }
  if (lastNonZeroIdx === -1) return '';

  for (let i = 0; i <= lastNonZeroIdx; i++) {
    const w = Math.max(0, Math.floor(Number(widths[i]) || 0));
    const cell = safeCells[i] ?? '';
    if (i === lastNonZeroIdx) {
      parts.push(truncateCell(cell, w));
    } else {
      parts.push(padCell(cell, w));
    }
  }

  return ' '.repeat(safeIndent) + parts.join(gapStr);
}

/**
 * Wrap pre-styled inline segments (badges, summary parts) onto one or more lines within `maxWidth`.
 *
 * @param {string[]} segments
 * @param {number} maxWidth
 * @param {{ indent?: number, continuationIndent?: number, sep?: string, prefix?: string }} [opts]
 * @returns {string[]}
 */
export function wrapSegments(segments, maxWidth, opts = {}) {
  const width =
    typeof maxWidth === 'number' && Number.isFinite(maxWidth) && maxWidth > 0
      ? Math.floor(maxWidth)
      : DEFAULT_CLI_COLUMNS;
  const indent = Math.max(0, Math.min(Math.floor(Number(opts.indent ?? 2) || 0), Math.max(0, width - 4)));
  const continuationIndent = Math.max(
    0,
    Math.min(Math.floor(Number(opts.continuationIndent ?? indent) || 0), Math.max(0, width - 4))
  );
  const sep = asciiSafe(typeof opts.sep === 'string' ? opts.sep : ` ${SYM.dot} `);
  const prefix = asciiSafe(typeof opts.prefix === 'string' ? opts.prefix : '');
  const items = Array.isArray(segments) ? segments.map((s) => asciiSafe(String(s ?? ''))).filter(Boolean) : [];

  const firstLead = ' '.repeat(indent) + prefix;
  const contLead = ' '.repeat(continuationIndent);
  if (items.length === 0) {
    return prefix ? [truncateCell(firstLead, width)] : [];
  }

  const sepW = visibleLength(sep);
  const lines = [];
  let cur = firstLead;
  let curW = visibleLength(firstLead);
  let hasItem = false;

  for (const seg of items) {
    const segW = visibleLength(seg);
    if (!hasItem) {
      if (curW + segW <= width) {
        cur += seg;
        curW += segW;
        hasItem = true;
      } else if (prefix && continuationIndent + segW <= width) {
        lines.push(cur.replace(/[ ]+$/, ''));
        cur = contLead + seg;
        curW = continuationIndent + segW;
        hasItem = true;
      } else {
        const avail = Math.max(1, width - curW);
        const fit = truncateCell(seg, avail);
        cur += fit;
        curW += visibleLength(fit);
        hasItem = true;
      }
      continue;
    }

    if (curW + sepW + segW <= width) {
      cur += sep + seg;
      curW += sepW + segW;
    } else {
      lines.push(cur);
      if (continuationIndent + segW <= width) {
        cur = contLead + seg;
        curW = continuationIndent + segW;
      } else {
        const avail = Math.max(1, width - continuationIndent);
        const fit = truncateCell(seg, avail);
        cur = contLead + fit;
        curW = continuationIndent + visibleLength(fit);
      }
    }
  }

  if (hasItem) lines.push(cur);
  return lines;
}

/**
 * Wrap plain text using `firstWidth` for the first line and `contWidth` for subsequent lines,
 * preserving exact token boundaries without inserting spaces inside split paths/URLs.
 *
 * @param {string} text
 * @param {number} firstWidth
 * @param {number} contWidth
 * @returns {string[]}
 */
function wrapTextTwoWidths(text, firstWidth, contWidth) {
  const clean = sanitizeTextKeepVerbatim(text);
  const wFirst = Math.max(1, Math.floor(Number(firstWidth) || 1));
  const wCont = Math.max(1, Math.floor(Number(contWidth) || 1));
  if (wFirst === wCont) return wrapText(clean, wFirst);

  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [''];

  const lines = [];
  let cur = '';
  let curW = 0;
  const lineCap = () => (lines.length === 0 ? wFirst : wCont);

  const pushLongToken = (token) => {
    for (const { text: seg, width: gw } of segmentWrapCells(token)) {
      const cap = lineCap();
      if (curW > 0 && curW + gw > cap) {
        lines.push(cur);
        cur = '';
        curW = 0;
      }
      const nextCap = lineCap();
      if (curW === 0 && gw > nextCap) {
        cur = getIconMode() === 'ascii' ? '.' : '…';
        curW = 1;
      } else {
        cur += seg;
        curW += gw;
      }
    }
  };

  for (const word of words) {
    const ww = visibleLength(word);
    const cap = lineCap();
    if (!cur) {
      if (ww <= cap) {
        cur = word;
        curW = ww;
      } else {
        pushLongToken(word);
      }
    } else if (curW + 1 + ww <= cap) {
      cur += ' ' + word;
      curW += 1 + ww;
    } else {
      lines.push(cur);
      cur = '';
      curW = 0;
      const nextCap = lineCap();
      if (ww <= nextCap) {
        cur = word;
        curW = ww;
      } else {
        pushLongToken(word);
      }
    }
  }
  if (cur) lines.push(cur);
  return lines.length > 0 ? lines : [''];
}

function wrapLiteralTwoWidths(text, firstWidth, contWidth) {
  const clean = sanitizeTextKeepVerbatim(text);
  const wFirst = Math.max(1, Math.floor(Number(firstWidth) || 1));
  const wCont = Math.max(1, Math.floor(Number(contWidth) || 1));
  if (!clean) return [''];

  const lines = [];
  let cur = '';
  let curW = 0;
  const lineCap = () => (lines.length === 0 ? wFirst : wCont);

  for (const { text: seg, width: gw } of segmentWrapCells(clean)) {
    const cap = lineCap();
    if (curW > 0 && curW + gw > cap) {
      lines.push(cur);
      cur = '';
      curW = 0;
    }
    const nextCap = lineCap();
    if (curW === 0 && gw > nextCap) {
      cur = getIconMode() === 'ascii' ? '.' : '…';
      curW = 1;
    } else {
      cur += seg;
      curW += gw;
    }
  }
  if (cur) lines.push(cur);
  return lines.length > 0 ? lines : [''];
}

/**
 * Wrap plain prose or literal path/command text onto indented lines bounded by `maxWidth`,
 * with optional prefix, style function, and `preserveWhitespace` mode (for paths/commands).
 *
 * @param {string} text
 * @param {number} maxWidth
 * @param {{ indent?: number, continuationIndent?: number, prefix?: string, style?: (s: string) => string, preserveWhitespace?: boolean }} [opts]
 * @returns {string[]}
 */
export function wrapIndentedText(text, maxWidth, opts = {}) {
  const width =
    typeof maxWidth === 'number' && Number.isFinite(maxWidth) && maxWidth > 0
      ? Math.floor(maxWidth)
      : DEFAULT_CLI_COLUMNS;
  const indent = Math.max(0, Math.min(Math.floor(Number(opts.indent ?? 2) || 0), Math.max(0, width - 4)));
  const continuationIndent = Math.max(
    0,
    Math.min(Math.floor(Number(opts.continuationIndent ?? indent) || 0), Math.max(0, width - 4))
  );
  const prefix = asciiSafe(typeof opts.prefix === 'string' ? opts.prefix : '');
  const style = typeof opts.style === 'function' ? opts.style : (s) => s;
  const preserveWhitespace = Boolean(opts.preserveWhitespace);
  const wrapBody = (raw, wFirst, wCont) =>
    preserveWhitespace ? wrapLiteralTwoWidths(raw, wFirst, wCont) : wrapTextTwoWidths(raw, wFirst, wCont);

  const firstPrefix = ' '.repeat(indent) + prefix;
  const firstPrefixW = visibleLength(firstPrefix);
  const contAvail = Math.max(4, width - continuationIndent);
  const rawText = asciiSafe(sanitizeTextKeepVerbatim(String(text ?? '')));

  // If the prefix alone exceeds maxWidth, wrap the prefix cleanly first so no line overflows.
  if (prefix && firstPrefixW > width) {
    const wrappedPrefix = wrapTextTwoWidths(
      stripAnsi(prefix).trimEnd(),
      Math.max(4, width - indent),
      contAvail
    );
    const prefixLines = wrappedPrefix.map(
      (line, idx) => ' '.repeat(idx === 0 ? indent : continuationIndent) + line
    );
    if (!rawText.trim()) return prefixLines;
    const bodyLines = wrapBody(rawText, contAvail, contAvail).map(
      (line) => ' '.repeat(continuationIndent) + style(line)
    );
    return [...prefixLines, ...bodyLines];
  }

  if (firstPrefixW + visibleLength(rawText) <= width && !rawText.includes('\n')) {
    return [firstPrefix + style(rawText)];
  }

  // If first line has very little space left after prefix, place body cleanly on continuation indent.
  if (prefix && width - firstPrefixW < 12 && contAvail >= 16) {
    const trimmedPrefix = firstPrefix.replace(/[ ]+$/, '');
    const wrapped = wrapBody(rawText, contAvail, contAvail);
    return [trimmedPrefix, ...wrapped.map((line) => ' '.repeat(continuationIndent) + style(line))];
  }

  const firstAvail = Math.max(4, width - firstPrefixW);
  const wrappedLines = wrapBody(rawText, firstAvail, contAvail);
  return wrappedLines.map(
    (line, idx) => (idx === 0 ? firstPrefix : ' '.repeat(continuationIndent)) + style(line)
  );
}

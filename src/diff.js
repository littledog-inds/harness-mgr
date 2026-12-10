// Zero-dependency bounded line-diff engine & side-by-side / unified diff renderer (Issue #84)
// CodeQL TOCTOU-safe single-FD reads + linear-time secret redaction before diffing.

import fs from 'node:fs';
import { c, theme, BOX, padRight, isColorEnabled } from './ansi.js';
import { truncateVisible, sanitizeText, sanitizeTextKeepVerbatim, asciiVerbatim } from './text.js';
import { redactSecretsText } from './redaction.js';

export { redactSecretsText };

export const DEFAULT_MAX_DIFF_BYTES = 64 * 1024;
export const DEFAULT_MAX_DIFF_LINES = 2000;
const DP_CELL_LIMIT = 400_000;
const SUB_DP_CELL_LIMIT = 40_000;

function truncateUtf8Bytes(str, maxBytes) {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) {
    return { text: str, truncated: false };
  }
  const buf = Buffer.from(str, 'utf8');
  let end = Math.min(buf.length, maxBytes);
  // Avoid splitting a multi-byte UTF-8 continuation sequence
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

function splitNormalizedLines(text) {
  if (!text) return [];
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (!trimmed && text === '\n') return [''];
  return trimmed.split('\n');
}

/**
 * Exact LCS diff via flat Int32Array DP for bounded blocks (m * n <= DP_CELL_LIMIT).
 */
function diffBlockLcs(left, leftOff, leftLen, right, rightOff, rightLen) {
  const ops = [];
  if (leftLen === 0 && rightLen === 0) return ops;
  if (leftLen === 0) {
    for (let j = 0; j < rightLen; j++) {
      ops.push({ type: 'insert', leftLine: null, rightLine: rightOff + j + 1, text: right[rightOff + j] });
    }
    return ops;
  }
  if (rightLen === 0) {
    for (let i = 0; i < leftLen; i++) {
      ops.push({ type: 'delete', leftLine: leftOff + i + 1, rightLine: null, text: left[leftOff + i] });
    }
    return ops;
  }

  const cols = rightLen + 1;
  const dp = new Int32Array((leftLen + 1) * cols);

  for (let i = leftLen - 1; i >= 0; i--) {
    const lLine = left[leftOff + i];
    const rowOff = i * cols;
    const nextRowOff = (i + 1) * cols;
    for (let j = rightLen - 1; j >= 0; j--) {
      if (lLine === right[rightOff + j]) {
        dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
      } else {
        const down = dp[nextRowOff + j];
        const across = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= across ? down : across;
      }
    }
  }

  let i = 0;
  let j = 0;
  while (i < leftLen && j < rightLen) {
    if (left[leftOff + i] === right[rightOff + j]) {
      ops.push({
        type: 'equal',
        leftLine: leftOff + i + 1,
        rightLine: rightOff + j + 1,
        text: left[leftOff + i],
      });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      ops.push({
        type: 'delete',
        leftLine: leftOff + i + 1,
        rightLine: null,
        text: left[leftOff + i],
      });
      i++;
    } else {
      ops.push({
        type: 'insert',
        leftLine: null,
        rightLine: rightOff + j + 1,
        text: right[rightOff + j],
      });
      j++;
    }
  }
  while (i < leftLen) {
    ops.push({ type: 'delete', leftLine: leftOff + i + 1, rightLine: null, text: left[leftOff + i] });
    i++;
  }
  while (j < rightLen) {
    ops.push({ type: 'insert', leftLine: null, rightLine: rightOff + j + 1, text: right[rightOff + j] });
    j++;
  }
  return ops;
}

/**
 * Linear-memory hash-anchored (Patience-style LIS) fallback when m * n > DP_CELL_LIMIT.
 */
function diffBlockAnchored(left, leftOff, leftLen, right, rightOff, rightLen) {
  const leftCounts = new Map();
  const leftPos = new Map();
  for (let i = 0; i < leftLen; i++) {
    const line = left[leftOff + i];
    const cCount = (leftCounts.get(line) || 0) + 1;
    leftCounts.set(line, cCount);
    if (cCount === 1) leftPos.set(line, i);
  }

  const rightCounts = new Map();
  const rightPos = new Map();
  for (let j = 0; j < rightLen; j++) {
    const line = right[rightOff + j];
    const cCount = (rightCounts.get(line) || 0) + 1;
    rightCounts.set(line, cCount);
    if (cCount === 1) rightPos.set(line, j);
  }

  // Unique matching line pairs ordered by left index
  const pairs = [];
  for (let i = 0; i < leftLen; i++) {
    const line = left[leftOff + i];
    if (leftCounts.get(line) === 1 && rightCounts.get(line) === 1) {
      pairs.push([i, rightPos.get(line)]);
    }
  }

  // Longest Increasing Subsequence on right index: O(k log k)
  const anchors = [];
  if (pairs.length > 0) {
    const tails = [];
    const tailIdx = [];
    const prev = new Int32Array(pairs.length).fill(-1);
    for (let k = 0; k < pairs.length; k++) {
      const rVal = pairs[k][1];
      let lo = 0;
      let hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (tails[mid] < rVal) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = rVal;
      tailIdx[lo] = k;
      if (lo > 0) prev[k] = tailIdx[lo - 1];
    }
    let cur = tailIdx[tailIdx.length - 1];
    while (cur !== -1) {
      anchors.push(pairs[cur]);
      cur = prev[cur];
    }
    anchors.reverse();
  }

  const ops = [];
  const emitLinearSegment = (lStart, lEnd, rStart, rEnd) => {
    // Trim common prefix/suffix inside segment first
    let ls = lStart;
    let le = lEnd;
    let rs = rStart;
    let re = rEnd;
    const prefixOps = [];
    while (ls < le && rs < re && left[leftOff + ls] === right[rightOff + rs]) {
      prefixOps.push({
        type: 'equal',
        leftLine: leftOff + ls + 1,
        rightLine: rightOff + rs + 1,
        text: left[leftOff + ls],
      });
      ls++;
      rs++;
    }
    const suffixOps = [];
    while (le > ls && re > rs && left[leftOff + le - 1] === right[rightOff + re - 1]) {
      le--;
      re--;
      suffixOps.push({
        type: 'equal',
        leftLine: leftOff + le + 1,
        rightLine: rightOff + re + 1,
        text: left[leftOff + le],
      });
    }
    suffixOps.reverse();

    for (const op of prefixOps) ops.push(op);

    const subL = le - ls;
    const subR = re - rs;
    if (subL * subR <= SUB_DP_CELL_LIMIT) {
      const subOps = diffBlockLcs(left, leftOff + ls, subL, right, rightOff + rs, subR);
      for (const op of subOps) ops.push(op);
    } else {
      for (let i = ls; i < le; i++) {
        ops.push({ type: 'delete', leftLine: leftOff + i + 1, rightLine: null, text: left[leftOff + i] });
      }
      for (let j = rs; j < re; j++) {
        ops.push({ type: 'insert', leftLine: null, rightLine: rightOff + j + 1, text: right[rightOff + j] });
      }
    }

    for (const op of suffixOps) ops.push(op);
  };

  let curL = 0;
  let curR = 0;
  for (const [aL, aR] of anchors) {
    emitLinearSegment(curL, aL, curR, aR);
    ops.push({
      type: 'equal',
      leftLine: leftOff + aL + 1,
      rightLine: rightOff + aR + 1,
      text: left[leftOff + aL],
    });
    curL = aL + 1;
    curR = aR + 1;
  }
  emitLinearSegment(curL, leftLen, curR, rightLen);

  return ops;
}

function buildHunksFromOps(ops, contextLines = 3) {
  const ctx = Math.max(0, Math.floor(Number(contextLines) || 0));
  const changeIndices = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== 'equal') changeIndices.push(i);
  }
  if (changeIndices.length === 0) return [];

  const ranges = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(ops.length - 1, idx + ctx);
    if (ranges.length > 0 && start <= ranges[ranges.length - 1][1] + 1) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  return ranges.map(([start, end]) => {
    const slice = ops.slice(start, end + 1);
    let leftStart = null;
    let rightStart = null;
    let leftCount = 0;
    let rightCount = 0;
    for (const op of slice) {
      if (op.type === 'equal' || op.type === 'delete') {
        if (leftStart === null) leftStart = op.leftLine;
        leftCount++;
      }
      if (op.type === 'equal' || op.type === 'insert') {
        if (rightStart === null) rightStart = op.rightLine;
        rightCount++;
      }
    }
    if (leftStart === null) {
      // Pure insertion hunk: find preceding left line number or 0
      let prevLeft = 0;
      for (let k = start - 1; k >= 0; k--) {
        if (ops[k].leftLine !== null) {
          prevLeft = ops[k].leftLine;
          break;
        }
      }
      leftStart = prevLeft;
    }
    if (rightStart === null) {
      let prevRight = 0;
      for (let k = start - 1; k >= 0; k--) {
        if (ops[k].rightLine !== null) {
          prevRight = ops[k].rightLine;
          break;
        }
      }
      rightStart = prevRight;
    }
    return {
      leftStart,
      leftCount,
      rightStart,
      rightCount,
      ops: slice,
    };
  });
}

function countBlockStats(delCount, insCount) {
  const paired = Math.min(delCount, insCount);
  return {
    modified: paired,
    removed: delCount - paired,
    added: insCount - paired,
  };
}

function computeStatsFromOps(ops) {
  let added = 0;
  let removed = 0;
  let modified = 0;
  let unchanged = 0;

  let i = 0;
  while (i < ops.length) {
    if (ops[i].type === 'equal') {
      unchanged++;
      i++;
      continue;
    }
    const dels = [];
    const ins = [];
    while (i < ops.length && ops[i].type !== 'equal') {
      if (ops[i].type === 'delete') dels.push(ops[i]);
      else if (ops[i].type === 'insert') ins.push(ops[i]);
      i++;
    }
    const splitDelIdx = dels.findIndex((o) => o.eofSplit);
    const splitInsIdx = ins.findIndex((o) => o.eofSplit);
    if (splitDelIdx !== -1 && splitInsIdx !== -1) {
      const before = countBlockStats(splitDelIdx, splitInsIdx);
      const after = countBlockStats(dels.length - splitDelIdx - 1, ins.length - splitInsIdx - 1);
      modified += before.modified + 1 + after.modified;
      removed += before.removed + after.removed;
      added += before.added + after.added;
    } else {
      const block = countBlockStats(dels.length, ins.length);
      modified += block.modified;
      removed += block.removed;
      added += block.added;
    }
  }

  return { added, removed, modified, unchanged };
}

/**
 * Compute a bounded line-level diff between leftText and rightText.
 * Normalizes CRLF -> LF and caps bytes/lines so runtime & memory remain strictly bounded.
 */
export function computeLineDiff(leftText, rightText, opts = {}) {
  const maxBytes = Math.max(64, Math.floor(Number(opts.maxBytes) || DEFAULT_MAX_DIFF_BYTES));
  const maxLines = Math.max(1, Math.floor(Number(opts.maxLines) || DEFAULT_MAX_DIFF_LINES));
  const contextLines = opts.contextLines !== undefined ? Math.max(0, Math.floor(Number(opts.contextLines))) : 3;

  const rawLeft = String(leftText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawRight = String(rightText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  const leftBytes = truncateUtf8Bytes(rawLeft, maxBytes);
  const rightBytes = truncateUtf8Bytes(rawRight, maxBytes);
  let leftTruncated = Boolean(opts.leftTruncated) || leftBytes.truncated;
  let rightTruncated = Boolean(opts.rightTruncated) || rightBytes.truncated;

  let leftLines = splitNormalizedLines(leftBytes.text);
  let rightLines = splitNormalizedLines(rightBytes.text);

  if (leftLines.length > maxLines) {
    leftLines = leftLines.slice(0, maxLines);
    leftTruncated = true;
  }
  if (rightLines.length > maxLines) {
    rightLines = rightLines.slice(0, maxLines);
    rightTruncated = true;
  }
  const truncated = leftTruncated || rightTruncated;

  const leftNoNewlineAtEof = !leftTruncated && leftBytes.text.length > 0 && !leftBytes.text.endsWith('\n');
  const rightNoNewlineAtEof = !rightTruncated && rightBytes.text.length > 0 && !rightBytes.text.endsWith('\n');
  const eofNewlineDiff =
    !leftTruncated &&
    !rightTruncated &&
    leftLines.length > 0 &&
    rightLines.length > 0 &&
    leftNoNewlineAtEof !== rightNoNewlineAtEof;

  // Fast O(n) common prefix & suffix trimming
  let prefix = 0;
  const minLen = Math.min(leftLines.length, rightLines.length);
  while (prefix < minLen && leftLines[prefix] === rightLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    leftLines[leftLines.length - 1 - suffix] === rightLines[rightLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', leftLine: i + 1, rightLine: i + 1, text: leftLines[i] });
  }

  const midL = leftLines.length - prefix - suffix;
  const midR = rightLines.length - prefix - suffix;
  if (midL > 0 || midR > 0) {
    const midOps =
      midL * midR <= DP_CELL_LIMIT
        ? diffBlockLcs(leftLines, prefix, midL, rightLines, prefix, midR)
        : diffBlockAnchored(leftLines, prefix, midL, rightLines, prefix, midR);
    for (const op of midOps) ops.push(op);
  }

  const leftTailStart = leftLines.length - suffix;
  const rightTailStart = rightLines.length - suffix;
  for (let k = 0; k < suffix; k++) {
    ops.push({
      type: 'equal',
      leftLine: leftTailStart + k + 1,
      rightLine: rightTailStart + k + 1,
      text: leftLines[leftTailStart + k],
    });
  }

  // Preserve per-side trailing-newline EOF semantics even when equal text moves off EOF (e.g. `a` vs `a\nb\n` or `a` vs `a\nb`).
  let hasEffectiveEofDiff = eofNewlineDiff;
  if (!leftTruncated && !rightTruncated && (leftNoNewlineAtEof || rightNoNewlineAtEof) && ops.length > 0) {
    const adjustedOps = [];
    let splitOccurred = false;
    for (const op of ops) {
      const isLeftEof = leftNoNewlineAtEof && op.leftLine === leftLines.length;
      const isRightEof = rightNoNewlineAtEof && op.rightLine === rightLines.length;
      if (op.type === 'equal' && isLeftEof !== isRightEof) {
        hasEffectiveEofDiff = true;
        splitOccurred = true;
        adjustedOps.push({
          type: 'delete',
          leftLine: op.leftLine,
          rightLine: null,
          text: op.text,
          eofSplit: true,
          ...(isLeftEof ? { noNewlineAtEof: true } : {}),
        });
        adjustedOps.push({
          type: 'insert',
          leftLine: null,
          rightLine: op.rightLine,
          text: op.text,
          eofSplit: true,
          ...(isRightEof ? { noNewlineAtEof: true } : {}),
        });
      } else if (op.type === 'delete' && isLeftEof) {
        adjustedOps.push({ ...op, noNewlineAtEof: true });
      } else if (op.type === 'insert' && isRightEof) {
        adjustedOps.push({ ...op, noNewlineAtEof: true });
      } else {
        adjustedOps.push(op);
      }
    }
    ops.length = 0;
    if (splitOccurred) {
      let i = 0;
      while (i < adjustedOps.length) {
        if (adjustedOps[i].type === 'equal') {
          ops.push(adjustedOps[i++]);
          continue;
        }
        const dels = [];
        const ins = [];
        while (i < adjustedOps.length && adjustedOps[i].type !== 'equal') {
          if (adjustedOps[i].type === 'delete') dels.push(adjustedOps[i]);
          else ins.push(adjustedOps[i]);
          i++;
        }
        for (const d of dels) ops.push(d);
        for (const n of ins) ops.push(n);
      }
    } else {
      for (const op of adjustedOps) ops.push(op);
    }
  }

  const stats = computeStatsFromOps(ops);
  const hunks = buildHunksFromOps(ops, contextLines);
  const identical = !truncated && !hasEffectiveEofDiff && stats.added === 0 && stats.removed === 0 && stats.modified === 0;

  return {
    identical,
    truncated,
    eofNewlineDiff: hasEffectiveEofDiff,
    leftNoNewlineAtEof,
    rightNoNewlineAtEof,
    stats,
    ops,
    hunks,
  };
}

function pairBlockOps(dels, ins, rows) {
  const maxLen = Math.max(dels.length, ins.length);
  for (let k = 0; k < maxLen; k++) {
    const l = k < dels.length ? dels[k] : null;
    const r = k < ins.length ? ins[k] : null;
    if (l && r) rows.push({ kind: 'modify', left: l, right: r });
    else if (l) rows.push({ kind: 'delete', left: l, right: null });
    else rows.push({ kind: 'insert', left: null, right: r });
  }
}

function pairOpsForSideBySide(ops) {
  const rows = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].type === 'equal') {
      rows.push({ kind: 'equal', left: ops[i], right: ops[i] });
      i++;
      continue;
    }
    const dels = [];
    const ins = [];
    while (i < ops.length && ops[i].type !== 'equal') {
      if (ops[i].type === 'delete') dels.push(ops[i]);
      else if (ops[i].type === 'insert') ins.push(ops[i]);
      i++;
    }
    const splitDelIdx = dels.findIndex((o) => o.eofSplit);
    const splitInsIdx = ins.findIndex((o) => o.eofSplit);
    if (splitDelIdx !== -1 && splitInsIdx !== -1) {
      pairBlockOps(dels.slice(0, splitDelIdx), ins.slice(0, splitInsIdx), rows);
      rows.push({ kind: 'modify', left: dels[splitDelIdx], right: ins[splitInsIdx] });
      pairBlockOps(dels.slice(splitDelIdx + 1), ins.slice(splitInsIdx + 1), rows);
    } else {
      pairBlockOps(dels, ins, rows);
    }
  }
  return rows;
}

/**
 * Split two changed lines into the shared prefix/suffix and the exact changed middle span (#258).
 * Works on code points so surrogate pairs never split. Returns null when the lines share nothing,
 * so callers fall back to whole-line coloring instead of bolding an entire unrelated line.
 */
export function computeInlineSpan(leftText, rightText) {
  const a = Array.from(String(leftText ?? ''));
  const b = Array.from(String(rightText ?? ''));
  const min = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < min && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < min - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  if (prefix + suffix === 0) return null;
  const cut = (arr) => ({
    prefix: arr.slice(0, prefix).join(''),
    changed: arr.slice(prefix, arr.length - suffix).join(''),
    suffix: arr.slice(arr.length - suffix).join(''),
  });
  return { left: cut(a), right: cut(b) };
}

// Mark each part AFTER the span split, so a verbatim marker never separates from its glyph (#331).
function renderInlineSide(side, color) {
  return (
    (side.prefix ? theme.text(asciiVerbatim(side.prefix)) : '') +
    (side.changed ? c.bold(color(asciiVerbatim(side.changed))) : '') +
    (side.suffix ? theme.text(asciiVerbatim(side.suffix)) : '')
  );
}

/** Render a modify-row pair: unchanged parts in readable `theme.text`, the delta in bold semantic color. */
function renderInlinePair(leftText, rightText) {
  const l = sanitizeText(leftText);
  const r = sanitizeText(rightText);
  const span = computeInlineSpan(l, r);
  if (!span) return { left: theme.err(asciiVerbatim(l)), right: theme.ok(asciiVerbatim(r)) };
  return { left: renderInlineSide(span.left, theme.err), right: renderInlineSide(span.right, theme.ok) };
}

/** Map each paired delete/insert op to its rendered inline-highlight body (unified view). */
function buildInlineBodies(ops) {
  const bodies = new Map();
  for (const row of pairOpsForSideBySide(ops)) {
    if (row.kind !== 'modify') continue;
    const pair = renderInlinePair(row.left.text, row.right.text);
    bodies.set(row.left, pair.left);
    bodies.set(row.right, pair.right);
  }
  return bodies;
}

/**
 * Identical-file callout (#258): bold `theme.ok` status line, subtle `[f]` hint,
 * and symlink targets in `theme.info` when the caller supplies them.
 */
export function renderIdenticalCallout(opts = {}) {
  const width = Number.isFinite(opts.width) && opts.width > 0 ? Math.floor(opts.width) : null;
  const cap = (line) => (width ? truncateVisible(line, width) : line);
  const indent = opts.indent ? ' ' : '';
  const lines = [
    cap(indent + c.bold(theme.ok(`${opts.ascii ? 'OK' : '✓'} Files are identical`))),
    cap(`${indent}  ${theme.subtle('Press')} ${theme.keyCap('f')} ${theme.subtle('for full file')}`),
  ];
  for (const target of Array.isArray(opts.symlinkTargets) ? opts.symlinkTargets : []) {
    if (!target?.target) continue;
    lines.push(
      cap(theme.info(`${indent}  ${sanitizeText(target.label || 'Symlink')} -> ${sanitizeText(target.target)}`))
    );
  }
  return lines;
}

/**
 * True only when the compared files are known to be identical: not a read failure, not a
 * truncated comparison, and not a redaction-only match. Gates the green identical callout.
 */
function isKnownIdentical(diffResult) {
  return (
    diffResult?.identical === true &&
    !diffResult?.truncated &&
    diffResult?.ok !== false &&
    diffResult?.leftOk !== false &&
    diffResult?.rightOk !== false &&
    !diffResult?.differsOnlyInRedacted
  );
}

function formatLineNum(num, numW) {
  if (!Number.isFinite(num) || num <= 0) return ' '.repeat(numW);
  const s = String(num);
  return s.length >= numW ? s.slice(-numW) : ' '.repeat(numW - s.length) + s;
}

/**
 * Render unified diff lines (`--- left`, `+++ right`, `@@ ... @@`, `-old`, `+new`, ` context`).
 * Strictly enforces `visibleLength(line) <= width` when `width` is provided.
 */
export function renderUnifiedDiff(diffResult, opts = {}) {
  const width = Number.isFinite(opts.width) && opts.width > 0 ? Math.floor(opts.width) : null;
  const leftLabel = sanitizeTextKeepVerbatim(opts.leftLabel || 'Left');
  const rightLabel = sanitizeTextKeepVerbatim(opts.rightLabel || 'Right');
  const changesOnly = Boolean(opts.changesOnly);
  const contextLines = opts.contextLines !== undefined ? Math.max(0, Math.floor(Number(opts.contextLines))) : 3;

  const ops = Array.isArray(diffResult?.ops) ? diffResult.ops : [];
  const cap = (line) => (width ? truncateVisible(line, width) : line);
  const lines = [
    cap(theme.err(`--- ${leftLabel}`)),
    cap(theme.ok(`+++ ${rightLabel}`)),
  ];

  const pushIdentical = () => {
    if (opts.identicalCallout && isKnownIdentical(diffResult)) {
      for (const l of renderIdenticalCallout({ width, ascii: opts.ascii, symlinkTargets: opts.symlinkTargets })) {
        lines.push(l);
      }
    } else {
      lines.push(cap(theme.muted('(no differences)')));
    }
  };
  // Context around hunks stays soft; full-file view keeps unchanged lines readable (#258).
  const contextColor = changesOnly ? theme.subtle : theme.text;
  // Inline span highlights are opt-in so non-modal callers (backup, doctor) keep contiguous line text.
  const inlineBodies = opts.inlineHighlight ? buildInlineBodies(ops) : new Map();
  const pushOp = (op) => {
    // A file content line is user data: `--ascii` prints it character for character (#331).
    const text = asciiVerbatim(sanitizeText(op.text));
    if (op.type === 'delete') lines.push(cap(c.bold(theme.err('-')) + (inlineBodies.get(op) ?? theme.err(text))));
    else if (op.type === 'insert') lines.push(cap(c.bold(theme.ok('+')) + (inlineBodies.get(op) ?? theme.ok(text))));
    else lines.push(cap(contextColor(` ${text}`)));
    if (op.noNewlineAtEof) {
      lines.push(cap(theme.warn('\\ No newline at end of file')));
    }
  };

  if (diffResult?.identical && changesOnly) {
    pushIdentical();
    return lines;
  }

  if (changesOnly) {
    const hunks = buildHunksFromOps(ops, contextLines);
    if (hunks.length === 0) {
      pushIdentical();
    } else {
      for (const hunk of hunks) {
        lines.push(
          cap(
            theme.accent2(`@@ -${hunk.leftStart},${hunk.leftCount} +${hunk.rightStart},${hunk.rightCount} @@`)
          )
        );
        for (const op of hunk.ops) pushOp(op);
      }
    }
  } else {
    const leftCount = ops.filter((o) => o.type === 'equal' || o.type === 'delete').length;
    const rightCount = ops.filter((o) => o.type === 'equal' || o.type === 'insert').length;
    if (ops.length > 0) {
      lines.push(cap(theme.accent2(`@@ -${leftCount > 0 ? 1 : 0},${leftCount} +${rightCount > 0 ? 1 : 0},${rightCount} @@`)));
    }
    for (const op of ops) pushOp(op);
  }

  if (diffResult?.truncated) {
    lines.push(cap(theme.warn('[diff truncated: input exceeded maxBytes/maxLines cap]')));
  }

  return lines;
}

/**
 * Render an aligned 2-column side-by-side diff for `width >= 100`.
 * Automatically delegates to `renderUnifiedDiff` when `width < 100`.
 * Guarantees every output line strictly satisfies `visibleLength(line) <= width`.
 */
export function renderSideBySideDiff(diffResult, opts = {}) {
  const width = Math.max(20, Math.floor(Number(opts.width) || 120));
  if (width < 100) {
    return renderUnifiedDiff(diffResult, { inlineHighlight: true, ...opts, width });
  }

  const leftLabel = sanitizeTextKeepVerbatim(opts.leftLabel || 'Left');
  const rightLabel = sanitizeTextKeepVerbatim(opts.rightLabel || 'Right');
  const changesOnly = Boolean(opts.changesOnly);
  const contextLines = opts.contextLines !== undefined ? Math.max(0, Math.floor(Number(opts.contextLines))) : 3;
  const ascii = Boolean(opts.ascii);

  const vChar = ascii ? '|' : BOX.v;
  const hChar = ascii ? '-' : BOX.h;
  const xChar = ascii ? '+' : BOX.cross;
  const midSep = ` ${theme.border(vChar)} `;

  const leftColW = Math.floor((width - 3) / 2);
  const rightColW = width - 3 - leftColW;

  const ops = Array.isArray(diffResult?.ops) ? diffResult.ops : [];
  let maxLineNo = 1;
  for (const op of ops) {
    if (op.leftLine && op.leftLine > maxLineNo) maxLineNo = op.leftLine;
    if (op.rightLine && op.rightLine > maxLineNo) maxLineNo = op.rightLine;
  }
  const numW = Math.min(5, Math.max(3, String(maxLineNo).length));
  const leftTextW = Math.max(4, leftColW - numW - 3);
  const rightTextW = Math.max(4, rightColW - numW - 3);

  const lines = [];
  const noColor = !isColorEnabled();
  const leftHdrText = noColor && !leftLabel.startsWith('(-)') ? `(-) ${leftLabel}` : leftLabel;
  const rightHdrText = noColor && !rightLabel.startsWith('(+)') ? `(+) ${rightLabel}` : rightLabel;
  const headerLeft = padRight(c.bold(theme.accent(leftHdrText)), leftColW);
  const headerRight = padRight(c.bold(theme.accent2(rightHdrText)), rightColW);
  lines.push(truncateVisible(headerLeft + midSep + headerRight, width));
  lines.push(
    truncateVisible(
      theme.border(hChar.repeat(leftColW) + hChar + xChar + hChar + hChar.repeat(rightColW)),
      width
    )
  );

  // `styledBody` (pre-rendered inline highlight) overrides `textColor(sanitizeText(text))` when provided.
  const renderCell = (colW, textW, lineNo, marker, text, markerColor, textColor, styledBody = null) => {
    const numPart = theme.muted(formatLineNum(lineNo, numW));
    const markPart = marker === ' ' ? ' ' : c.bold(markerColor(marker));
    const bodyPart = padRight(styledBody ?? textColor(sanitizeText(text)), textW);
    return padRight(`${numPart} ${markPart} ${bodyPart}`, colW);
  };
  // Context around hunks stays soft; full-file view keeps unchanged lines readable (#258).
  const contextColor = changesOnly ? theme.subtle : theme.text;

  const renderRowList = (rowOps) => {
    const paired = pairOpsForSideBySide(rowOps);
    for (const row of paired) {
      let leftCell;
      let rightCell;
      if (row.kind === 'equal') {
        leftCell = renderCell(leftColW, leftTextW, row.left.leftLine, ' ', row.left.text, theme.muted, contextColor);
        rightCell = renderCell(rightColW, rightTextW, row.right.rightLine, ' ', row.right.text, theme.muted, contextColor);
      } else if (row.kind === 'modify') {
        const inline = renderInlinePair(row.left.text, row.right.text);
        leftCell = renderCell(leftColW, leftTextW, row.left.leftLine, '~', row.left.text, theme.warn, theme.err, inline.left);
        rightCell = renderCell(rightColW, rightTextW, row.right.rightLine, '~', row.right.text, theme.warn, theme.ok, inline.right);
      } else if (row.kind === 'delete') {
        leftCell = renderCell(leftColW, leftTextW, row.left.leftLine, '-', row.left.text, theme.err, theme.err);
        rightCell = renderCell(rightColW, rightTextW, null, ' ', '', theme.muted, theme.muted);
      } else {
        leftCell = renderCell(leftColW, leftTextW, null, ' ', '', theme.muted, theme.muted);
        rightCell = renderCell(rightColW, rightTextW, row.right.rightLine, '+', row.right.text, theme.ok, theme.ok);
      }
      lines.push(truncateVisible(leftCell + midSep + rightCell, width));
      if (row.left?.noNewlineAtEof || row.right?.noNewlineAtEof) {
        const eofLeft = row.left?.noNewlineAtEof
          ? renderCell(leftColW, leftTextW, null, '\\', 'No newline at end of file', theme.warn, theme.warn)
          : renderCell(leftColW, leftTextW, null, ' ', '', theme.muted, theme.muted);
        const eofRight = row.right?.noNewlineAtEof
          ? renderCell(rightColW, rightTextW, null, '\\', 'No newline at end of file', theme.warn, theme.warn)
          : renderCell(rightColW, rightTextW, null, ' ', '', theme.muted, theme.muted);
        lines.push(truncateVisible(eofLeft + midSep + eofRight, width));
      }
    }
  };

  if (changesOnly) {
    const hunks = buildHunksFromOps(ops, contextLines);
    if (hunks.length === 0) {
      if (opts.identicalCallout && isKnownIdentical(diffResult)) {
        for (const l of renderIdenticalCallout({ width, ascii, indent: true, symlinkTargets: opts.symlinkTargets })) {
          lines.push(l);
        }
      } else if (opts.identicalCallout) {
        // Read error, truncated, or redaction-only match: never claim the files are identical.
        lines.push(truncateVisible(theme.muted(' (no differences shown)'), width));
      } else {
        lines.push(truncateVisible(theme.muted(' (files are identical)'), width));
      }
    } else {
      for (const hunk of hunks) {
        lines.push(
          truncateVisible(
            theme.accent2(` @@ -${hunk.leftStart},${hunk.leftCount} +${hunk.rightStart},${hunk.rightCount} @@`),
            width
          )
        );
        renderRowList(hunk.ops);
      }
    }
  } else if (ops.length === 0) {
    lines.push(truncateVisible(theme.muted(' (empty)'), width));
  } else {
    renderRowList(ops);
  }

  if (diffResult?.truncated) {
    lines.push(truncateVisible(theme.warn(' [diff truncated: input exceeded maxBytes/maxLines cap]'), width));
  }

  return lines;
}

/**
 * Single-FD bounded file read using O_RDONLY | O_NOFOLLOW (where supported) to prevent TOCTOU.
 */
export function readFileBoundedSingleFd(filePath, maxBytes = DEFAULT_MAX_DIFF_BYTES, opts = null) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, error: 'invalid path', text: '', truncated: false, sizeBytes: 0 };
  }
  const cap = Math.max(1, Math.floor(Number(maxBytes) || DEFAULT_MAX_DIFF_BYTES));
  const expectedIdentity =
    opts &&
    typeof opts === 'object' &&
    opts.expectedIdentity &&
    typeof opts.expectedIdentity.dev === 'bigint' &&
    typeof opts.expectedIdentity.ino === 'bigint'
      ? opts.expectedIdentity
      : null;
  if (!fs.constants.O_NOFOLLOW) {
    try {
      const lst = fs.lstatSync(filePath);
      if (lst.isSymbolicLink()) {
        return { ok: false, error: 'symlink rejected', text: '', truncated: false, sizeBytes: 0 };
      }
    } catch (err) {
      return { ok: false, error: err?.code || err?.message || 'stat error', text: '', truncated: false, sizeBytes: 0 };
    }
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    fd = fs.openSync(filePath, flags);
    const st = expectedIdentity ? fs.fstatSync(fd, { bigint: true }) : fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, error: 'not a regular file', text: '', truncated: false, sizeBytes: 0 };
    }
    if (expectedIdentity && (st.dev !== expectedIdentity.dev || st.ino !== expectedIdentity.ino)) {
      return { ok: false, error: 'file identity changed', text: '', truncated: false, sizeBytes: 0 };
    }
    const fileSize = Number(st.size);
    const targetLen = Math.min(fileSize, cap + 1);
    const buf = Buffer.allocUnsafe(targetLen);
    let offset = 0;
    while (offset < targetLen) {
      const n = fs.readSync(fd, buf, offset, targetLen - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const truncated = fileSize > cap || offset > cap;
    const validLen = Math.min(offset, cap);
    let end = validLen;
    if (truncated) {
      while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    }
    return {
      ok: true,
      error: null,
      text: buf.subarray(0, end).toString('utf8'),
      truncated,
      sizeBytes: fileSize,
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.code || err?.message || 'read error',
      text: '',
      truncated: false,
      sizeBytes: 0,
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Safely read two files via single-FD bounded reads, redact secrets BEFORE diffing,
 * and return the computed line diff along with file-read status metadata.
 */
export function compareFilesRedacted(leftPath, rightPath, opts = {}) {
  const maxBytes = Math.max(64, Math.floor(Number(opts.maxBytes) || DEFAULT_MAX_DIFF_BYTES));
  const maxLines = opts.maxLines !== undefined ? opts.maxLines : DEFAULT_MAX_DIFF_LINES;
  const contextLines = opts.contextLines !== undefined ? opts.contextLines : 3;
  const redactFn = typeof opts.redactFn === 'function' ? opts.redactFn : redactSecretsText;

  const leftDisplayPath =
    typeof opts.leftDisplayPath === 'string' && opts.leftDisplayPath ? opts.leftDisplayPath : leftPath;
  const rightDisplayPath =
    typeof opts.rightDisplayPath === 'string' && opts.rightDisplayPath ? opts.rightDisplayPath : rightPath;

  const leftRead = readFileBoundedSingleFd(
    leftPath,
    maxBytes,
    opts.leftIdentity ? { expectedIdentity: opts.leftIdentity } : null
  );
  const rightRead = readFileBoundedSingleFd(
    rightPath,
    maxBytes,
    opts.rightIdentity ? { expectedIdentity: opts.rightIdentity } : null
  );

  if (!leftRead.ok || !rightRead.ok) {
    return {
      identical: false,
      redactedIdentical: false,
      differsOnlyInRedacted: false,
      hasConfirmedDiff: false,
      duplicateStatus: 'unverified',
      eofNewlineDiff: false,
      truncated: false,
      ok: false,
      stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
      ops: [],
      hunks: [],
      leftPath: leftDisplayPath,
      rightPath: rightDisplayPath,
      leftOk: leftRead.ok,
      rightOk: rightRead.ok,
      leftError: leftRead.error,
      rightError: rightRead.error,
    };
  }

  const redactedLeft = String(redactFn(leftRead.text) ?? '');
  const redactedRight = String(redactFn(rightRead.text) ?? '');

  const diff = computeLineDiff(redactedLeft, redactedRight, {
    maxBytes,
    maxLines,
    contextLines,
    leftTruncated: leftRead.truncated,
    rightTruncated: rightRead.truncated,
  });
  const truncated = Boolean(diff.truncated || leftRead.truncated || rightRead.truncated);

  const normalizeEol = (s) => String(s ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const normRawLeft = normalizeEol(leftRead.text);
  const normRawRight = normalizeEol(rightRead.text);
  const normRedLeft = normalizeEol(redactedLeft);
  const normRedRight = normalizeEol(redactedRight);

  const rawIdentical = !truncated && normRawLeft === normRawRight;
  const redactedIdentical = !truncated && normRedLeft === normRedRight;
  const differsOnlyInRedacted = !truncated && !rawIdentical && redactedIdentical;

  // When a capped read truncates either side, only differences within the overlapping normalized
  // prefix (or a complete file that is strictly shorter than a truncated peer) confirm an edit.
  // This avoids falsely classifying identical LF vs CRLF files truncated at different logical offsets.
  let hasConfirmedDiff = false;
  if (!leftRead.truncated && !rightRead.truncated) {
    hasConfirmedDiff = normRawLeft !== normRawRight;
  } else {
    const safeLeft = leftRead.truncated && leftRead.text.endsWith('\r') ? normRawLeft.slice(0, -1) : normRawLeft;
    const safeRight = rightRead.truncated && rightRead.text.endsWith('\r') ? normRawRight.slice(0, -1) : normRawRight;
    const overlapLen = Math.min(safeLeft.length, safeRight.length);
    if (safeLeft.slice(0, overlapLen) !== safeRight.slice(0, overlapLen)) {
      hasConfirmedDiff = true;
    } else if (!leftRead.truncated && rightRead.truncated && safeLeft.length < safeRight.length) {
      hasConfirmedDiff = true;
    } else if (leftRead.truncated && !rightRead.truncated && safeRight.length < safeLeft.length) {
      hasConfirmedDiff = true;
    }
  }
  const duplicateStatus = rawIdentical ? 'identical' : hasConfirmedDiff ? 'override' : 'unverified';

  return {
    ...diff,
    ok: true,
    truncated,
    identical: rawIdentical,
    redactedIdentical,
    differsOnlyInRedacted,
    hasConfirmedDiff,
    duplicateStatus,
    leftPath: leftDisplayPath,
    rightPath: rightDisplayPath,
    leftOk: true,
    rightOk: true,
    leftError: null,
    rightError: null,
  };
}

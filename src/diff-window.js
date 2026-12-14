// Bounded prefix/suffix windowing & oversized-line excerpting for large-file diffs (#912).
// Keeps runtime and memory strictly bounded while locating real changed hunks in large files.

const MAX_SPARSE_SCAN_LINES = 50_000;
export const MAX_DIFF_SCAN_BYTES = 16 * 1024 * 1024;
const REDACT_CHUNK_MAX_CHARS = 200 * 1024;
const REDACT_SEAM_OVERLAP = 512;
const LINE_EXCERPT_CONTEXT_BYTES = 48;
const MAX_EXCERPT_SIDE_BYTES = 2048;

function redactOversizedLine(line, redactFn) {
  if (line.length <= REDACT_CHUNK_MAX_CHARS) return String(redactFn(line) ?? '');
  const parts = [];
  let pos = 0;
  let prevForcedCut = false;
  while (pos < line.length) {
    let end = Math.min(line.length, pos + REDACT_CHUNK_MAX_CHARS);
    let nextForcedCut = false;
    if (end < line.length) {
      let cut = -1;
      const searchFloor = Math.max(pos + 1, end - 16 * 1024);
      for (let k = end - 1; k >= searchFloor; k--) {
        const ch = line.charCodeAt(k);
        if (ch === 32 || ch === 9 || ch === 44 || ch === 59 || ch === 125 || ch === 93) {
          cut = k + 1;
          break;
        }
      }
      if (cut !== -1) end = cut;
      else nextForcedCut = true;
    }
    const piece = String(redactFn(line.slice(pos, end)) ?? '');
    if (parts.length > 0 && prevForcedCut) {
      const prev = parts[parts.length - 1];
      const leftTail = prev.slice(-REDACT_SEAM_OVERLAP);
      const rightHead = piece.slice(0, REDACT_SEAM_OVERLAP);
      const seamRedacted = String(redactFn(leftTail + rightHead) ?? '');
      if (seamRedacted !== leftTail + rightHead) {
        parts[parts.length - 1] = prev.slice(0, prev.length - leftTail.length) + seamRedacted;
        parts.push(piece.slice(rightHead.length));
        pos = end;
        prevForcedCut = nextForcedCut;
        continue;
      }
    }
    parts.push(piece);
    pos = end;
    prevForcedCut = nextForcedCut;
  }
  return parts.join('');
}

/**
 * Apply single-pass secret redaction across arbitrary-sized config text without triggering
 * head truncation or losing line numbers. Guarantees every line is redacted BEFORE any
 * diff excerpting or context truncation runs.
 * @param {string} text
 * @param {(chunk: string) => string} redactFn
 * @returns {string}
 */
export function redactTextPreservingLines(text, redactFn) {
  const src = String(text ?? '');
  if (src.length <= REDACT_CHUNK_MAX_CHARS) return String(redactFn(src) ?? '');
  const lines = src.split('\n');
  const out = [];
  let batch = [];
  let batchLen = 0;
  const flushBatch = () => {
    if (batch.length === 0) return;
    out.push(String(redactFn(batch.join('\n')) ?? ''));
    batch = [];
    batchLen = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > REDACT_CHUNK_MAX_CHARS) {
      flushBatch();
      out.push(redactOversizedLine(line, redactFn));
      continue;
    }
    if (batch.length > 0 && batchLen + 1 + line.length > REDACT_CHUNK_MAX_CHARS) {
      flushBatch();
    }
    batch.push(line);
    batchLen += (batch.length > 1 ? 1 : 0) + line.length;
  }
  flushBatch();
  return out.join('\n');
}

/**
 * Truncate a UTF-8 string to at most `maxBytes` without splitting multi-byte sequences.
 * @param {string} str
 * @param {number} maxBytes
 * @returns {{ text: string, truncated: boolean }}
 */
export function truncateUtf8Bytes(str, maxBytes) {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) {
    return { text: str, truncated: false };
  }
  const buf = Buffer.from(str, 'utf8');
  let end = Math.min(buf.length, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

/**
 * Split LF-normalized text into lines (matching POSIX/git diff line semantics).
 * @param {string} text
 * @returns {string[]}
 */
export function splitNormalizedLines(text) {
  if (!text) return [];
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (!trimmed && text === '\n') return [''];
  return trimmed.split('\n');
}

/**
 * Count lines in LF-normalized text without allocating a line array.
 * @param {string} normText
 * @returns {number}
 */
export function countNormalizedLines(normText) {
  if (!normText) return 0;
  let count = 1;
  const limit = normText.endsWith('\n') ? normText.length - 1 : normText.length;
  for (let i = 0; i < limit; i++) {
    if (normText.charCodeAt(i) === 10) count++;
  }
  return count;
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function clampSurrogateBoundary(str, idx) {
  if (idx <= 0) return 0;
  if (idx >= str.length) return str.length;
  return isLowSurrogate(str.charCodeAt(idx)) && isHighSurrogate(str.charCodeAt(idx - 1)) ? idx - 1 : idx;
}

function utf8CodePointBytes(code) {
  if (code <= 0x7f) return 1;
  if (code <= 0x7ff) return 2;
  return 3;
}

/**
 * Walk backwards from `endIdx` by at most `maxBytes` UTF-8 bytes without splitting surrogate pairs.
 * @param {string} str
 * @param {number} endIdx
 * @param {number} maxBytes
 * @returns {number}
 */
function walkBackUtf8Bytes(str, endIdx, maxBytes) {
  let idx = clampSurrogateBoundary(str, endIdx);
  let used = 0;
  while (idx > 0) {
    let prev = idx - 1;
    let charBytes;
    if (isLowSurrogate(str.charCodeAt(prev)) && prev > 0 && isHighSurrogate(str.charCodeAt(prev - 1))) {
      prev--;
      charBytes = 4;
    } else {
      charBytes = utf8CodePointBytes(str.charCodeAt(prev));
    }
    if (used + charBytes > maxBytes) break;
    used += charBytes;
    idx = prev;
  }
  return idx;
}

/**
 * Walk forwards from `startIdx` by at most `maxBytes` UTF-8 bytes without splitting surrogate pairs.
 * @param {string} str
 * @param {number} startIdx
 * @param {number} maxBytes
 * @returns {number}
 */
function walkForwardUtf8Bytes(str, startIdx, maxBytes) {
  let idx = clampSurrogateBoundary(str, startIdx);
  let used = 0;
  while (idx < str.length) {
    let next = idx + 1;
    let charBytes;
    if (isHighSurrogate(str.charCodeAt(idx)) && next < str.length && isLowSurrogate(str.charCodeAt(next))) {
      next++;
      charBytes = 4;
    } else {
      charBytes = utf8CodePointBytes(str.charCodeAt(idx));
    }
    if (used + charBytes > maxBytes) break;
    used += charBytes;
    idx = next;
  }
  return idx;
}

/**
 * Excerpt an oversized pair of differing lines around their exact differing character span.
 * Guarantees the differing prefix boundary is included within `maxSideBytes`.
 * @param {string} leftLine
 * @param {string} rightLine
 * @param {number} maxSideBytes
 * @returns {{ left: string, right: string, truncated: boolean }}
 */
export function excerptOversizedLinePair(leftLine, rightLine, maxSideBytes) {
  const budget = Math.max(16, Math.min(MAX_EXCERPT_SIDE_BYTES, Math.floor(maxSideBytes)));
  const minLen = Math.min(leftLine.length, rightLine.length);
  let cPref = 0;
  while (cPref < minLen && leftLine.charCodeAt(cPref) === rightLine.charCodeAt(cPref)) {
    cPref++;
  }
  cPref = clampSurrogateBoundary(leftLine, cPref);

  let cSuff = 0;
  while (
    cSuff < minLen - cPref &&
    leftLine.charCodeAt(leftLine.length - 1 - cSuff) === rightLine.charCodeAt(rightLine.length - 1 - cSuff)
  ) {
    cSuff++;
  }
  if (cSuff > 0 && isLowSurrogate(leftLine.charCodeAt(leftLine.length - cSuff))) {
    cSuff--;
  }

  const ctxBytes = Math.min(LINE_EXCERPT_CONTEXT_BYTES, Math.max(4, Math.floor(budget / 4)));
  const start = walkBackUtf8Bytes(leftLine, cPref, ctxBytes);
  const lead = start > 0 ? '...' : '';

  const buildSide = (str) => {
    const diffEnd = Math.max(cPref, str.length - cSuff);
    const end = walkForwardUtf8Bytes(str, diffEnd, ctxBytes);
    const tail = end < str.length ? '...' : '';
    const slice = str.slice(start, end);
    const avail = Math.max(4, budget - lead.length - tail.length);
    const capped = truncateUtf8Bytes(slice, avail);
    const finalTail = capped.truncated ? '...' : tail;
    return {
      text: `${lead}${capped.text}${finalTail}`,
      truncated: start > 0 || end < str.length || capped.truncated,
    };
  };

  const lSide = buildSide(leftLine);
  const rSide = buildSide(rightLine);
  return {
    left: lSide.text,
    right: rSide.text,
    truncated: lSide.truncated || rSide.truncated,
  };
}

function truncateSingleLine(text, maxBytes) {
  const cap = Math.max(12, Math.floor(maxBytes));
  if (Buffer.byteLength(text, 'utf8') <= cap) return { text, truncated: false };
  const body = truncateUtf8Bytes(text, Math.max(4, cap - 3)).text;
  return { text: `${body}...`, truncated: true };
}

function measureWindowBytes(lines, start, end, cap) {
  let bytes = 0;
  for (let i = start; i < end; i++) {
    bytes += Buffer.byteLength(lines[i], 'utf8') + 1;
    if (bytes > cap) return bytes;
  }
  return bytes;
}

/**
 * Trim exact common prefix and suffix line counts between two line arrays.
 * @param {string[]} leftLines
 * @param {string[]} rightLines
 * @returns {{ prefix: number, suffix: number, midL: number, midR: number }}
 */
export function trimLinePrefixSuffix(leftLines, rightLines) {
  const minLen = Math.min(leftLines.length, rightLines.length);
  let prefix = 0;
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
  return {
    prefix,
    suffix,
    midL: leftLines.length - prefix - suffix,
    midR: rightLines.length - prefix - suffix,
  };
}

/**
 * Cap oversized single lines inside a change block (pairing deletes and inserts for line-level excerpts).
 * @param {any[]} blockOps
 * @param {number} maxSideBytes
 * @returns {{ ops: any[], truncated: boolean }}
 */
function capChangeBlockOps(blockOps, maxSideBytes) {
  const dels = [];
  const ins = [];
  for (const op of blockOps) {
    if (op.type === 'delete') dels.push(op);
    else if (op.type === 'insert') ins.push(op);
  }
  const outDels = dels.slice();
  const outIns = ins.slice();
  let truncated = false;
  const paired = Math.min(dels.length, ins.length);
  for (let k = 0; k < paired; k++) {
    const lBytes = Buffer.byteLength(dels[k].text, 'utf8');
    const rBytes = Buffer.byteLength(ins[k].text, 'utf8');
    if (lBytes > maxSideBytes || rBytes > maxSideBytes) {
      const ex = excerptOversizedLinePair(dels[k].text, ins[k].text, maxSideBytes);
      outDels[k] = { ...dels[k], text: ex.left };
      outIns[k] = { ...ins[k], text: ex.right };
      if (ex.truncated) truncated = true;
    }
  }
  for (let k = paired; k < dels.length; k++) {
    const cap = truncateSingleLine(dels[k].text, maxSideBytes);
    if (cap.truncated) {
      outDels[k] = { ...dels[k], text: cap.text };
      truncated = true;
    }
  }
  for (let k = paired; k < ins.length; k++) {
    const cap = truncateSingleLine(ins[k].text, maxSideBytes);
    if (cap.truncated) {
      outIns[k] = { ...ins[k], text: cap.text };
      truncated = true;
    }
  }
  return { ops: [...outDels, ...outIns], truncated };
}

/**
 * Compact full middle ops into bounded hunk windows separated by `hunkBreak`.
 * @param {any[]} fullOps
 * @param {{ contextLines: number, maxLines: number, maxBytes: number, totalUnchangedBaseline: number }} cfg
 * @returns {{ ops: any[], omittedUnchanged: number, truncated: boolean, reachesEnd: boolean }}
 */
function compactHunkOps(fullOps, cfg) {
  const { contextLines, maxLines, maxBytes, totalUnchangedBaseline } = cfg;
  const changeIndices = [];
  for (let i = 0; i < fullOps.length; i++) {
    if (fullOps[i].type !== 'equal') changeIndices.push(i);
  }
  if (changeIndices.length === 0) {
    return { ops: [], omittedUnchanged: totalUnchangedBaseline, truncated: false, reachesEnd: false };
  }

  const ranges = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(fullOps.length - 1, idx + contextLines);
    if (ranges.length > 0 && start <= ranges[ranges.length - 1][1] + 1) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const maxSideBytes = Math.max(16, Math.min(MAX_EXCERPT_SIDE_BYTES, Math.floor(maxBytes / 2)));
  const maxCtxLineBytes = Math.max(16, Math.min(512, Math.floor(maxBytes / 4)));
  const maxLeadingCtxBytes = Math.max(32, Math.floor(maxBytes / 4));
  const maxKeptOps = Math.max(2, maxLines * 2);
  const kept = [];
  let usedBytes = 0;
  let keptEqual = 0;
  let keptChanges = 0;
  let truncated = false;
  let budgetExhausted = false;
  let lastIncludedIdx = -1;

  for (let r = 0; r < ranges.length && !budgetExhausted; r++) {
    const [rStart, rEnd] = ranges[r];
    let firstInRange = kept.length > 0;
    let i = rStart;
    while (i <= rEnd && !budgetExhausted) {
      if (fullOps[i].type === 'equal') {
        const cap = truncateSingleLine(fullOps[i].text, maxCtxLineBytes);
        const op = cap.truncated ? { ...fullOps[i], text: cap.text } : fullOps[i];
        const opBytes = Buffer.byteLength(op.text, 'utf8') + 1;
        // Before the first change, skip excess leading context without starving the change pair.
        if (keptChanges === 0 && usedBytes + opBytes > maxLeadingCtxBytes) {
          truncated = true;
          i++;
          continue;
        }
        if (keptChanges > 0 && (kept.length + 1 > maxKeptOps || usedBytes + opBytes > maxBytes)) {
          truncated = true;
          budgetExhausted = true;
          break;
        }
        kept.push(firstInRange ? { ...op, hunkBreak: true } : op);
        firstInRange = false;
        usedBytes += opBytes;
        keptEqual++;
        lastIncludedIdx = i;
        if (cap.truncated) truncated = true;
        i++;
      } else {
        const blockStart = i;
        while (i <= rEnd && fullOps[i].type !== 'equal') i++;
        const cappedBlock = capChangeBlockOps(fullOps.slice(blockStart, i), maxSideBytes);
        if (cappedBlock.truncated) truncated = true;
        let blockAdded = false;
        for (const op of cappedBlock.ops) {
          const opBytes = Buffer.byteLength(op.text, 'utf8') + 1;
          // Always keep at least the first delete/insert pair so a tight cap never empties all hunks.
          if (keptChanges >= 2 && (kept.length + 1 > maxKeptOps || usedBytes + opBytes > maxBytes)) {
            truncated = true;
            budgetExhausted = true;
            break;
          }
          kept.push(firstInRange ? { ...op, hunkBreak: true } : op);
          firstInRange = false;
          usedBytes += opBytes;
          keptChanges++;
          blockAdded = true;
        }
        if (blockAdded) lastIncludedIdx = i - 1;
      }
    }
  }

  let totalEqualInFull = 0;
  for (const op of fullOps) {
    if (op.type === 'equal') totalEqualInFull++;
  }
  const omittedUnchanged = totalUnchangedBaseline + (totalEqualInFull - keptEqual);
  return {
    ops: kept,
    omittedUnchanged,
    truncated,
    reachesEnd: !truncated && lastIncludedIdx === fullOps.length - 1,
  };
}

/**
 * Slice a bounded window of lines starting at `startIdx`, respecting `maxLines` and `maxBytes`.
 * @param {string[]} lines
 * @param {number} startIdx
 * @param {number} maxLines
 * @param {number} maxBytes
 * @returns {{ slice: string[], truncated: boolean }}
 */
function takeBoundedLines(lines, startIdx, maxLines, maxBytes) {
  const out = [];
  let usedBytes = 0;
  let truncated = false;
  const endLimit = Math.min(lines.length, startIdx + maxLines);
  for (let i = startIdx; i < endLimit; i++) {
    const line = lines[i];
    const lineBytes = Buffer.byteLength(line, 'utf8') + 1;
    if (out.length > 0 && usedBytes + lineBytes > maxBytes) {
      truncated = true;
      break;
    }
    if (lineBytes > maxBytes) {
      out.push(truncateSingleLine(line, Math.max(16, maxBytes - 1)).text);
      truncated = true;
      break;
    }
    out.push(line);
    usedBytes += lineBytes;
  }
  if (startIdx + out.length < lines.length) truncated = true;
  return { slice: out, truncated };
}

/**
 * Compute bounded diff ops for oversized inputs using prefix/suffix trimming, sparse hunk
 * extraction, and oversized-line excerpting so targeted edits in large files always render.
 * @param {{
 *   rawLeft: string,
 *   rawRight: string,
 *   leftLines: string[],
 *   rightLines: string[],
 *   rawLeftByteLen: number,
 *   rawRightByteLen: number,
 *   maxBytes: number,
 *   maxLines: number,
 *   contextLines: number,
 *   callerLeftTruncated: boolean,
 *   callerRightTruncated: boolean,
 *   dpCellLimit: number,
 *   diffBlockLcs: Function,
 *   diffBlockAnchored: Function,
 * }} params
 */
export function computeWindowedDiff(params) {
  const {
    rawLeft,
    rawRight,
    leftLines,
    rightLines,
    rawLeftByteLen,
    rawRightByteLen,
    maxBytes,
    maxLines,
    contextLines,
    callerLeftTruncated,
    callerRightTruncated,
    dpCellLimit,
    diffBlockLcs,
    diffBlockAnchored,
  } = params;

  const { prefix, suffix, midL, midR } = trimLinePrefixSuffix(leftLines, rightLines);

  // Case 1: All lines equal — check if only EOF trailing newline differs on full inputs.
  if (midL === 0 && midR === 0) {
    const leftNoNl = !callerLeftTruncated && rawLeft.length > 0 && !rawLeft.endsWith('\n');
    const rightNoNl = !callerRightTruncated && rawRight.length > 0 && !rawRight.endsWith('\n');
    if (!callerLeftTruncated && !callerRightTruncated && leftLines.length > 0 && leftNoNl !== rightNoNl) {
      const tailStart = Math.max(0, leftLines.length - 1 - contextLines);
      const maxLineCap = Math.max(16, Math.min(MAX_EXCERPT_SIDE_BYTES, Math.floor(maxBytes / 2)));
      const ops = [];
      let truncated = false;
      for (let i = tailStart; i < leftLines.length; i++) {
        const cap = truncateSingleLine(leftLines[i], maxLineCap);
        if (cap.truncated) truncated = true;
        ops.push({ type: 'equal', leftLine: i + 1, rightLine: i + 1, text: cap.text });
      }
      return {
        ops,
        omittedUnchanged: tailStart,
        windowed: tailStart > 0,
        truncated,
        reachesEof: true,
        baseLeftLine: tailStart,
        baseRightLine: tailStart,
      };
    }
    const cappedL = takeBoundedLines(leftLines, 0, maxLines, maxBytes);
    const ops = cappedL.slice.map((text, idx) => ({ type: 'equal', leftLine: idx + 1, rightLine: idx + 1, text }));
    return {
      ops,
      omittedUnchanged: Math.max(0, leftLines.length - ops.length),
      windowed: false,
      truncated: callerLeftTruncated || callerRightTruncated || cappedL.truncated,
      reachesEof: false,
      baseLeftLine: 0,
      baseRightLine: 0,
    };
  }

  const winStart = Math.max(0, prefix - contextLines);
  const winEndL = Math.min(leftLines.length, prefix + midL + contextLines);
  const winEndR = Math.min(rightLines.length, prefix + midR + contextLines);
  const winLenL = winEndL - winStart;
  const winLenR = winEndR - winStart;

  // Case 2 (Fast Path): Entire changed middle + surrounding context fits inside caps.
  if (winLenL <= maxLines && winLenR <= maxLines) {
    const winBytesL = measureWindowBytes(leftLines, winStart, winEndL, maxBytes);
    const winBytesR = measureWindowBytes(rightLines, winStart, winEndR, maxBytes);
    if (winBytesL <= maxBytes && winBytesR <= maxBytes) {
      const ops = [];
      for (let i = winStart; i < prefix; i++) {
        ops.push({ type: 'equal', leftLine: i + 1, rightLine: i + 1, text: leftLines[i] });
      }
      const midOps =
        midL * midR <= dpCellLimit
          ? diffBlockLcs(leftLines, prefix, midL, rightLines, prefix, midR)
          : diffBlockAnchored(leftLines, prefix, midL, rightLines, prefix, midR);
      for (const op of midOps) ops.push(op);
      const tailL = prefix + midL;
      const tailR = prefix + midR;
      const trailCount = winEndL - tailL;
      for (let k = 0; k < trailCount; k++) {
        ops.push({ type: 'equal', leftLine: tailL + k + 1, rightLine: tailR + k + 1, text: leftLines[tailL + k] });
      }
      return {
        ops,
        omittedUnchanged: winStart + (leftLines.length - winEndL),
        windowed: winStart > 0 || winEndL < leftLines.length || winEndR < rightLines.length,
        truncated: callerLeftTruncated || callerRightTruncated,
        reachesEof: winEndL === leftLines.length && winEndR === rightLines.length,
        baseLeftLine: winStart,
        baseRightLine: winStart,
      };
    }
  }

  // Case 3 (Sparse Distant Hunks / Giant Individual Lines): Within bounded scan budget, find all hunks.
  if (midL + midR <= MAX_SPARSE_SCAN_LINES && rawLeftByteLen + rawRightByteLen <= MAX_DIFF_SCAN_BYTES) {
    const midOps =
      midL * midR <= dpCellLimit
        ? diffBlockLcs(leftLines, prefix, midL, rightLines, prefix, midR)
        : diffBlockAnchored(leftLines, prefix, midL, rightLines, prefix, midR);
    let delCount = 0;
    let insCount = 0;
    for (const op of midOps) {
      if (op.type === 'delete') delCount++;
      else if (op.type === 'insert') insCount++;
    }
    if (delCount <= maxLines && insCount <= maxLines) {
      const fullOps = [];
      for (let i = winStart; i < prefix; i++) {
        fullOps.push({ type: 'equal', leftLine: i + 1, rightLine: i + 1, text: leftLines[i] });
      }
      for (const op of midOps) fullOps.push(op);
      const tailL = prefix + midL;
      const tailR = prefix + midR;
      const trailCount = winEndL - tailL;
      for (let k = 0; k < trailCount; k++) {
        fullOps.push({ type: 'equal', leftLine: tailL + k + 1, rightLine: tailR + k + 1, text: leftLines[tailL + k] });
      }
      const compacted = compactHunkOps(fullOps, {
        contextLines,
        maxLines,
        maxBytes,
        totalUnchangedBaseline: winStart + (leftLines.length - winEndL),
      });
      return {
        ops: compacted.ops,
        omittedUnchanged: compacted.omittedUnchanged,
        windowed: true,
        truncated: callerLeftTruncated || callerRightTruncated || compacted.truncated,
        reachesEof: compacted.reachesEnd && winEndL === leftLines.length && winEndR === rightLines.length,
        baseLeftLine: winStart,
        baseRightLine: winStart,
      };
    }
  }

  // Case 4 (Fallback): Bounded window anchored at the first changed line (`prefix`).
  const maxSideBytes = Math.max(16, Math.min(MAX_EXCERPT_SIDE_BYTES, Math.floor(maxBytes / 2)));
  const firstLeftOversized = prefix < leftLines.length && Buffer.byteLength(leftLines[prefix], 'utf8') > maxSideBytes;
  const firstRightOversized = prefix < rightLines.length && Buffer.byteLength(rightLines[prefix], 'utf8') > maxSideBytes;
  if (firstLeftOversized || firstRightOversized) {
    const ops = [];
    const ctxCap = Math.max(16, Math.min(512, Math.floor(maxBytes / 4)));
    for (let i = winStart; i < prefix; i++) {
      ops.push({ type: 'equal', leftLine: i + 1, rightLine: i + 1, text: truncateSingleLine(leftLines[i], ctxCap).text });
    }
    if (prefix < leftLines.length && prefix < rightLines.length) {
      const ex = excerptOversizedLinePair(leftLines[prefix], rightLines[prefix], maxSideBytes);
      ops.push({ type: 'delete', leftLine: prefix + 1, rightLine: null, text: ex.left });
      ops.push({ type: 'insert', leftLine: null, rightLine: prefix + 1, text: ex.right });
    } else if (prefix < leftLines.length) {
      ops.push({ type: 'delete', leftLine: prefix + 1, rightLine: null, text: truncateSingleLine(leftLines[prefix], maxSideBytes).text });
    } else if (prefix < rightLines.length) {
      ops.push({ type: 'insert', leftLine: null, rightLine: prefix + 1, text: truncateSingleLine(rightLines[prefix], maxSideBytes).text });
    }
    return {
      ops,
      omittedUnchanged: winStart + suffix,
      windowed: true,
      truncated: true,
      reachesEof: false,
      baseLeftLine: winStart,
      baseRightLine: winStart,
    };
  }

  const ctxCap = Math.max(16, Math.min(512, Math.floor(maxBytes / 4)));
  const ops = [];
  for (let i = winStart; i < prefix; i++) {
    ops.push({ type: 'equal', leftLine: i + 1, rightLine: i + 1, text: truncateSingleLine(leftLines[i], ctxCap).text });
  }
  const remLines = Math.max(1, maxLines - ops.length);
  const sliceL = takeBoundedLines(leftLines, prefix, remLines, maxBytes);
  const sliceR = takeBoundedLines(rightLines, prefix, remLines, maxBytes);
  const subMidL = sliceL.slice.length;
  const subMidR = sliceR.slice.length;
  const rawSubOps =
    subMidL * subMidR <= dpCellLimit
      ? diffBlockLcs(sliceL.slice, 0, subMidL, sliceR.slice, 0, subMidR)
      : diffBlockAnchored(sliceL.slice, 0, subMidL, sliceR.slice, 0, subMidR);
  for (const op of rawSubOps) {
    ops.push({
      ...op,
      leftLine: op.leftLine !== null ? op.leftLine + prefix : null,
      rightLine: op.rightLine !== null ? op.rightLine + prefix : null,
    });
  }
  // Verified unchanged prefix + non-overlapping suffix lines outside the truncated slice (lower bound).
  const omittedSuffix = Math.max(0, Math.min(suffix, leftLines.length - (prefix + subMidL), rightLines.length - (prefix + subMidR)));
  return {
    ops,
    omittedUnchanged: winStart + omittedSuffix,
    windowed: winStart > 0 || omittedSuffix > 0,
    truncated: true,
    reachesEof: false,
    baseLeftLine: winStart,
    baseRightLine: winStart,
  };
}

function formatSignedDelta(delta) {
  return delta >= 0 ? `+${delta}` : `${delta}`;
}

/**
 * Format an explicit non-empty change notice when `before !== after` but no diff hunk could be rendered.
 * Never claims "(no differences)"; always explains why and reports line/byte deltas.
 * @param {{
 *   unrenderedReason?: string,
 *   leftLineCount?: number,
 *   rightLineCount?: number,
 *   leftByteCount?: number,
 *   rightByteCount?: number,
 * } | null | undefined} diffResult
 * @returns {string}
 */
export function formatUnrenderedChangeNotice(diffResult) {
  const reason =
    typeof diffResult?.unrenderedReason === 'string' && diffResult.unrenderedReason.trim()
      ? diffResult.unrenderedReason.trim()
      : 'input exceeded diff preview cap';
  const isRedactionOnly = /redacted/i.test(reason);
  const parts = [];
  if (Number.isFinite(diffResult?.leftLineCount) && Number.isFinite(diffResult?.rightLineCount)) {
    const l = diffResult.leftLineCount;
    const r = diffResult.rightLineCount;
    parts.push(`lines: ${l} -> ${r} (${formatSignedDelta(r - l)})`);
  }
  if (isRedactionOnly) {
    parts.push('bytes: [redacted]');
  } else if (Number.isFinite(diffResult?.leftByteCount) && Number.isFinite(diffResult?.rightByteCount)) {
    const l = diffResult.leftByteCount;
    const r = diffResult.rightByteCount;
    parts.push(`bytes: ${l} -> ${r} (${formatSignedDelta(r - l)})`);
  }
  const deltaStr = parts.length > 0 ? `; ${parts.join(', ')}` : '';
  return `[file changed: diff hunk could not be rendered (${reason}${deltaStr})]`;
}

/**
 * Group diff ops into unified hunks, respecting `hunkBreak` boundaries between disconnected windows.
 * @param {any[]} ops
 * @param {number} [contextLines]
 * @param {{ left?: number, right?: number } | null} [baseLines]
 */
export function buildHunksFromOps(ops, contextLines = 3, baseLines = null) {
  const ctx = Math.max(0, Math.floor(Number(contextLines) || 0));
  const changeIndices = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== 'equal') changeIndices.push(i);
  }
  if (changeIndices.length === 0) return [];

  const ranges = [];
  for (const idx of changeIndices) {
    let start = idx;
    for (let step = 0; step < ctx && start > 0 && !ops[start].hunkBreak; step++) start--;
    let end = idx;
    for (let step = 0; step < ctx && end < ops.length - 1 && !ops[end + 1].hunkBreak; step++) end++;
    let crossesBreak = false;
    if (ranges.length > 0 && start <= ranges[ranges.length - 1][1] + 1) {
      for (let k = ranges[ranges.length - 1][1] + 1; k <= start; k++) {
        if (ops[k]?.hunkBreak) {
          crossesBreak = true;
          break;
        }
      }
    }
    if (ranges.length > 0 && !crossesBreak && start <= ranges[ranges.length - 1][1] + 1) {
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
      let prevLeft = Number.isFinite(baseLines?.left) ? baseLines.left : 0;
      for (let k = start - 1; k >= 0; k--) {
        if (ops[k].leftLine !== null) {
          prevLeft = ops[k].leftLine;
          break;
        }
      }
      leftStart = prevLeft;
    }
    if (rightStart === null) {
      let prevRight = Number.isFinite(baseLines?.right) ? baseLines.right : 0;
      for (let k = start - 1; k >= 0; k--) {
        if (ops[k].rightLine !== null) {
          prevRight = ops[k].rightLine;
          break;
        }
      }
      rightStart = prevRight;
    }
    return { leftStart, leftCount, rightStart, rightCount, ops: slice };
  });
}

function countBlockStats(delCount, insCount) {
  const paired = Math.min(delCount, insCount);
  return { modified: paired, removed: delCount - paired, added: insCount - paired };
}

/**
 * Compute added/removed/modified/unchanged line counts from diff ops.
 * @param {any[]} ops
 */
export function computeStatsFromOps(ops) {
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
 * Compute line/byte metadata and an explicit explanation when `inputsDiffer` is true but no hunks rendered.
 * @param {{
 *   rawLeft: string,
 *   rawRight: string,
 *   rawLeftByteLen: number,
 *   rawRightByteLen: number,
 *   leftLineLen: number,
 *   rightLineLen: number,
 *   truncated: boolean,
 *   hunkCount: number,
 *   opts: any,
 * }} args
 */
export function resolveDiffChangeMeta(args) {
  const { rawLeft, rawRight, rawLeftByteLen, rawRightByteLen, leftLineLen, rightLineLen, truncated, hunkCount, opts } =
    args;
  const rawInputsDiffer = Boolean(opts.rawInputsDiffer);
  const normalizedDiffer = rawLeft !== rawRight;
  const inputsDiffer = normalizedDiffer || rawInputsDiffer;
  const useRawMetrics = rawInputsDiffer && typeof opts.rawBefore === 'string' && typeof opts.rawAfter === 'string';
  const leftByteCount = useRawMetrics ? Buffer.byteLength(opts.rawBefore, 'utf8') : rawLeftByteLen;
  const rightByteCount = useRawMetrics ? Buffer.byteLength(opts.rawAfter, 'utf8') : rawRightByteLen;
  const leftLineCount = useRawMetrics
    ? countNormalizedLines(opts.rawBefore.replace(/\r\n/g, '\n').replace(/\r/g, '\n'))
    : leftLineLen;
  const rightLineCount = useRawMetrics
    ? countNormalizedLines(opts.rawAfter.replace(/\r\n/g, '\n').replace(/\r/g, '\n'))
    : rightLineLen;

  let unrenderedReason = null;
  if (inputsDiffer && hunkCount === 0) {
    if (typeof opts.unrenderedReason === 'string' && opts.unrenderedReason) {
      unrenderedReason = opts.unrenderedReason;
    } else if (useRawMetrics && !normalizedDiffer) {
      const eolBefore = opts.rawBefore.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const eolAfter = opts.rawAfter.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      unrenderedReason =
        eolBefore === eolAfter ? 'only line endings changed (CRLF/CR/LF)' : 'changes affect only redacted secret values';
    } else if (truncated) {
      unrenderedReason = 'input exceeded maxBytes/maxLines cap';
    } else {
      unrenderedReason = 'no line-level diff hunk could be generated';
    }
  }
  return { inputsDiffer, leftByteCount, rightByteCount, leftLineCount, rightLineCount, unrenderedReason };
}

/**
 * Build a bounded empty-hunk diff result when inputs exceed the hard scan byte limit before splitting.
 * @param {string} rawLeft
 * @param {string} rawRight
 * @param {number} rawLeftByteLen
 * @param {number} rawRightByteLen
 * @param {any} opts
 */
export function buildScanLimitDiffResult(rawLeft, rawRight, rawLeftByteLen, rawRightByteLen, opts) {
  const meta = resolveDiffChangeMeta({
    rawLeft,
    rawRight,
    rawLeftByteLen,
    rawRightByteLen,
    leftLineLen: countNormalizedLines(rawLeft),
    rightLineLen: countNormalizedLines(rawRight),
    truncated: true,
    hunkCount: 0,
    opts: { ...opts, unrenderedReason: opts.unrenderedReason || 'input exceeded diff scan byte limit' },
  });
  return {
    identical: false,
    truncated: true,
    windowed: false,
    inputsDiffer: meta.inputsDiffer,
    leftByteCount: meta.leftByteCount,
    rightByteCount: meta.rightByteCount,
    leftLineCount: meta.leftLineCount,
    rightLineCount: meta.rightLineCount,
    ...(meta.unrenderedReason ? { unrenderedReason: meta.unrenderedReason } : {}),
    baseLines: { left: 0, right: 0 },
    eofNewlineDiff: false,
    leftNoNewlineAtEof: false,
    rightNoNewlineAtEof: false,
    stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
    ops: [],
    hunks: [],
  };
}

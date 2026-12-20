// Linear-time control-sequence stripping and credential-boundary preservation for src/redaction.js.
// Keeps ANSI/C1/C0/bidi stripping O(n) while ensuring neither adjacent-word gluing nor internal
// color/bidi splits can leak partial or whole credentials.

// Single-token terminal/control matchers (no outer quantifier wrapping an inner `*` so matching stays O(n)).
// Both 8-bit C1 control strings (DCS/SOS/OSC/PM/APC) and their 7-bit equivalents (ESC P/X/]/^/_) are
// consumed whole with their payloads before 2-byte ESC/C0 stripping so neither an `ESC \` terminator nor
// a DCS/OSC/SOS/PM/APC payload can survive or break token recognition.
// ESC (`\x1b`) and C1 sequence introducers are excluded from the `+` control run so a preceding control
// byte (e.g. `\x00\x1b[31m`) never swallows an escape introducer and leaves its parameters as visible text.
const CONTROL_TOKEN_WITH_C1_RE =
  /[\u0090\u0098\u009D\u009E\u009F][^\x07\x1b\u009C]*(?:\x07|\x1b\\|\u009C)?|\u009B[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b\u009C]*(?:\x07|\x1b\\|\u009C)?|\x1b[PX^_][^\x1b\u009C]*(?:\x1b\\|\u009C)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f\u0080-\u008F\u0091-\u0097\u0099\u009A\u009C\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]+|\x1b|[\u0090\u0098\u009B\u009D\u009E\u009F]/gu;
const CONTROL_TOKEN_NO_C1_RE =
  /\x1b\][^\x07\x1b\u009C]*(?:\x07|\x1b\\|\u009C)?|\x1b[PX^_][^\x1b\u009C]*(?:\x1b\\|\u009C)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]+|\x1b/gu;

// O(1)-bounded sticky prefix matchers: never impose shorter whitespace or header limits than the
// main redactor regexes. Split into outer value-consuming prefixes (pre-Pass 1) and standalone
// token/URL prefixes (Pass 2) so a second outer credential glued onto a first value is never eaten
// with the first token while internal splits (`Bearer abc\x1b[31mghp_...`) still redact whole.
const OUTER_CREDENTIAL_START_AT_JOIN_RE =
  /(?:(?:Bearer|Basic)[ \t]|(?:Proxy-)?Authorization(?=[ \t:])|(?:Set-)?Cookie(?=[ \t:])|--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie|user|u|U|b)(?=[ \t=])|-[uUb](?![ \t=-])|[A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)(?=[ \t=:])|-----BEGIN )/iy;
// Case-sensitive standalone token prefixes matching `SECRET_TOKEN_RE` / JWTs, kept separate from
// case-insensitive URL schemes so a case-variant suffix inside a Basic credential never splits it.
const STANDALONE_TOKEN_START_AT_JOIN_RE =
  /(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{12}|gh[pousr]_[A-Za-z0-9]{16}|github_pat_[A-Za-z0-9_]{20}|AIza[A-Za-z0-9_-]{20}|(?:xai|ctx7sk)-[A-Za-z0-9_-]{12}|npm_[A-Za-z0-9]{20}|glpat-[A-Za-z0-9_-]{16}|xox[baprs]-[A-Za-z0-9-]{12}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8})/y;
const URL_SCHEME_START_AT_JOIN_RE = /[a-z][a-z0-9+.-]{1,23}:\/\//iy;
const AUTH_HEAD_RE = /(?:^|[^\w])(Bearer|Basic)[ \t]+/gi;
const AKIA_EXACT_RE = /^AKIA[0-9A-Z]{16}$/;
const GH_PREFIX_RE = /gh[pousr]_/y;
const NPM_PREFIX_RE = /npm_/y;
const XOX_PREFIX_RE = /xox[baprs]-/y;
const BEARER_VALUE_CHAR_RE = /[A-Za-z0-9._~+/=-]/;
const BASIC_VALUE_CHAR_RE = /[A-Za-z0-9+/=]/;
const CURL_STOP_CHAR_RE = /[\s"';}{)\]]/;
const SPLIT_BEARER_REDACTED_RE = /(\b(?:Bearer|Basic)[ \t]+)[A-Za-z0-9._~+/=-]+\x0b\[REDACTED\]/gi;

function isWordCode(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isAlnumCode(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function pushUniqueOffset(arr, val) {
  if (arr.length === 0 || arr[arr.length - 1] !== val) {
    arr.push(val);
  }
}

/**
 * Strip terminal escape sequences and control/bidi characters in one linear pass while recording
 * join positions where a removed sequence sat between characters.
 *
 * @param {string} raw
 * @param {{ stripC1: boolean }} opts
 * @returns {{ stripped: string, joinOffsets: number[] | null }}
 */
export function stripControlsWithJoinOffsets(raw, { stripC1 }) {
  const text = raw.replace(/\r\n?/g, '\n');
  const re = stripC1 ? CONTROL_TOKEN_WITH_C1_RE : CONTROL_TOKEN_NO_C1_RE;
  re.lastIndex = 0;
  let match = re.exec(text);
  if (!match) return { stripped: text, joinOffsets: null };

  let stripped = '';
  let cursor = 0;
  /** @type {number[]} */
  const joinOffsets = [];
  while (match !== null) {
    const start = match.index;
    if (start > cursor) {
      stripped += text.slice(cursor, start);
    }
    const joinPos = stripped.length;
    if (joinPos > 0) pushUniqueOffset(joinOffsets, joinPos);
    cursor = start + match[0].length;
    match = re.exec(text);
  }
  if (cursor < text.length) {
    stripped += text.slice(cursor);
  }
  return { stripped, joinOffsets };
}

function isMiddleSegmentDelim(code) {
  return (
    code === 47 /* / */ ||
    code === 63 /* ? */ ||
    code === 38 /* & */ ||
    code === 61 /* = */ ||
    code === 35 /* # */ ||
    code === 64 /* @ */ ||
    code === 44 /* , */ ||
    code === 59 /* ; */ ||
    code === 124 /* | */
  );
}

function safeDecodeSegment(seg) {
  const queryPlusNorm = seg.charCodeAt(0) === 61 /* = */ && seg.includes('+') ? seg.replace(/\+/g, ' ') : seg;
  if (!queryPlusNorm.includes('%')) return queryPlusNorm;
  try {
    return decodeURIComponent(queryPlusNorm);
  } catch {
    // Malformed percent-escapes stay verbatim so alignment falls back cleanly without throwing.
    return queryPlusNorm;
  }
}

/**
 * Align `rawSeg` to percent-encoded `repSeg` in one linear O(rawSeg.length + repSeg.length) pass.
 * Returns an index map `rawToRep` (`rawToRep[i]` = start offset in `repSeg` for `rawSeg[i]`), or
 * `null` if the two segments do not align via UTF-8 percent-encoding or query `+`/`%20` encoding.
 *
 * @param {string} rawSeg
 * @param {string} repSeg
 * @returns {Int32Array | null}
 */
function alignPercentEncodedSegment(rawSeg, repSeg) {
  const isQueryVal = rawSeg.charCodeAt(0) === 61 /* = */;
  const rawToRep = new Int32Array(rawSeg.length + 1);
  let ri = 0;
  let pi = 0;
  while (ri < rawSeg.length && pi < repSeg.length) {
    // Compare `%xx` vs `%XX` triples BEFORE the single-char fast path so matching `%` and the first
    // hex digit (e.g. `%2f` vs `%2F`) never consume the prefix and strand the mismatched case digit.
    if (
      rawSeg.charCodeAt(ri) === 37 &&
      repSeg.charCodeAt(pi) === 37 &&
      ri + 3 <= rawSeg.length &&
      pi + 3 <= repSeg.length &&
      rawSeg.slice(ri, ri + 3).toUpperCase() === repSeg.slice(pi, pi + 3).toUpperCase()
    ) {
      rawToRep[ri] = pi;
      rawToRep[ri + 1] = pi + 1;
      rawToRep[ri + 2] = pi + 2;
      ri += 3;
      pi += 3;
      continue;
    }
    if (rawSeg.charCodeAt(ri) === repSeg.charCodeAt(pi)) {
      rawToRep[ri] = pi;
      ri++;
      pi++;
      continue;
    }
    // Retained query values serialize `+` spaces as `%20` (and spaces/`%20` may normalize to `+`).
    if (isQueryVal) {
      if (
        rawSeg.charCodeAt(ri) === 43 /* + */ &&
        pi + 3 <= repSeg.length &&
        repSeg.slice(pi, pi + 3).toUpperCase() === '%20'
      ) {
        rawToRep[ri] = pi;
        ri++;
        pi += 3;
        continue;
      }
      if (rawSeg.charCodeAt(ri) === 32 && repSeg.charCodeAt(pi) === 43) {
        rawToRep[ri] = pi;
        ri++;
        pi++;
        continue;
      }
      if (
        ri + 3 <= rawSeg.length &&
        rawSeg.slice(ri, ri + 3).toUpperCase() === '%20' &&
        repSeg.charCodeAt(pi) === 43
      ) {
        rawToRep[ri] = pi;
        rawToRep[ri + 1] = pi;
        rawToRep[ri + 2] = pi;
        ri += 3;
        pi++;
        continue;
      }
    }
    if (repSeg.charCodeAt(pi) === 37) {
      const cp = rawSeg.codePointAt(ri);
      if (cp === undefined) return null;
      const cpLen = cp > 0xffff ? 2 : 1;
      const ch = rawSeg.slice(ri, ri + cpLen);
      let encoded;
      try {
        encoded = encodeURIComponent(ch);
      } catch {
        // Lone surrogate cannot be UTF-8 percent-encoded; abort alignment cleanly.
        return null;
      }
      if (
        pi + encoded.length <= repSeg.length &&
        repSeg.slice(pi, pi + encoded.length).toUpperCase() === encoded.toUpperCase()
      ) {
        rawToRep[ri] = pi;
        if (cpLen === 2) rawToRep[ri + 1] = pi;
        ri += cpLen;
        pi += encoded.length;
        continue;
      }
    }
    return null;
  }
  if (ri !== rawSeg.length || pi !== repSeg.length) return null;
  rawToRep[rawSeg.length] = repSeg.length;
  return rawToRep;
}

/**
 * Index delimiter-started segments of `repMid` (both verbatim and percent-decoded) in one linear
 * O(repMid.length) pass so middle-segment offset projection never rescans `repMid`, handles
 * percent-encoded non-ASCII URL paths, and preserves multiple boundaries inside one segment.
 *
 * @param {string} repMid
 * @returns {{ exact: Map<string, { items: Array<{ pos: number, seg: string }>, cursor: number }>, decoded: Map<string, { items: Array<{ pos: number, seg: string }>, cursor: number }> }}
 */
function buildMiddleSegmentIndex(repMid) {
  /** @type {Map<string, { items: Array<{ pos: number, seg: string }>, cursor: number }>} */
  const exact = new Map();
  /** @type {Map<string, { items: Array<{ pos: number, seg: string }>, cursor: number }>} */
  const decoded = new Map();
  let idx = 0;
  while (idx < repMid.length) {
    let segEnd = idx + 1;
    while (segEnd < repMid.length && !isMiddleSegmentDelim(repMid.charCodeAt(segEnd))) segEnd++;
    const seg = repMid.slice(idx, segEnd);
    let exactEntry = exact.get(seg);
    if (!exactEntry) {
      exactEntry = { items: [], cursor: 0 };
      exact.set(seg, exactEntry);
    }
    exactEntry.items.push({ pos: idx, seg });
    if (seg.includes('%') || (seg.charCodeAt(0) === 61 /* = */ && seg.includes('+'))) {
      const dec = safeDecodeSegment(seg);
      if (dec !== seg) {
        let decEntry = decoded.get(dec);
        if (!decEntry) {
          decEntry = { items: [], cursor: 0 };
          decoded.set(dec, decEntry);
        }
        decEntry.items.push({ pos: idx, seg });
      }
    }
    idx = segEnd;
  }
  return { exact, decoded };
}

function takeNextSegmentMatch(entry, minRepOffset) {
  if (!entry) return null;
  while (entry.cursor < entry.items.length && entry.items[entry.cursor].pos < minRepOffset) {
    entry.cursor++;
  }
  if (entry.cursor >= entry.items.length) return null;
  const item = entry.items[entry.cursor];
  entry.cursor++;
  return item;
}

/**
 * Project offsets strictly inside `(keepPrefixEnd, keepSuffixStart)` through a function-produced
 * multi-edit replacement in strictly linear O(rawMid.length + repMid.length + k) time.
 *
 * @param {number[]} offsets
 * @param {number} k
 * @param {number} start
 * @param {number} end
 * @param {number} pre
 * @param {number} suf
 * @param {number} outStart
 * @param {number} outEnd
 * @param {string} raw
 * @param {string} replacement
 * @param {boolean} trackMiddleSegments
 * @param {number[]} nextOffsets
 * @returns {number}
 */
function projectChangedMatchOffsets(
  offsets,
  k,
  start,
  end,
  pre,
  suf,
  outStart,
  outEnd,
  raw,
  replacement,
  trackMiddleSegments,
  nextOffsets
) {
  const keepPrefixEnd = start + pre;
  const keepSuffixStart = end - suf;
  const midStart = pre;
  const midEnd = raw.length - suf;
  const repMid = trackMiddleSegments && midEnd > midStart ? replacement.slice(pre, replacement.length - suf) : '';
  /** @type {ReturnType<typeof buildMiddleSegmentIndex> | null} */
  let repIndex = null;
  let minRepOffset = 0;
  let cachedSegStart = -1;
  let cachedSegEnd = -1;
  let cachedSegFound = -1;
  /** @type {Int32Array | null} */
  let cachedRawToRep = null;

  while (k < offsets.length && offsets[k] < end) {
    const pos = offsets[k];
    if (pre > 0 && pos <= keepPrefixEnd) {
      pushUniqueOffset(nextOffsets, outStart + (pos - start));
    } else if (suf > 0 && pos >= keepSuffixStart) {
      pushUniqueOffset(nextOffsets, outEnd - (end - pos));
    } else if (repMid.length > 0) {
      // Preserve every boundary inside copied or percent-encoded middle segments (e.g. a URL path
      // or safe query value sitting between redacted userinfo and redacted query/fragment edits).
      const relPos = pos - start;
      if (relPos >= cachedSegEnd) {
        if (repIndex === null) repIndex = buildMiddleSegmentIndex(repMid);
        let segStart = relPos;
        if (!isMiddleSegmentDelim(raw.charCodeAt(segStart))) {
          const minBack = Math.max(midStart, cachedSegEnd);
          while (segStart > minBack && !isMiddleSegmentDelim(raw.charCodeAt(segStart - 1))) segStart--;
          if (segStart > minBack && isMiddleSegmentDelim(raw.charCodeAt(segStart - 1))) segStart--;
        }
        let segEnd = segStart + 1;
        while (segEnd < midEnd && !isMiddleSegmentDelim(raw.charCodeAt(segEnd))) segEnd++;
        const seg = raw.slice(segStart, segEnd);
        cachedSegStart = segStart;
        cachedSegEnd = segEnd;
        cachedSegFound = -1;
        cachedRawToRep = null;
        const exactItem = takeNextSegmentMatch(repIndex.exact.get(seg), minRepOffset);
        if (exactItem) {
          cachedSegFound = exactItem.pos;
          minRepOffset = exactItem.pos + exactItem.seg.length;
        } else if (repIndex.decoded.size > 0) {
          const decKey = safeDecodeSegment(seg);
          const decItem = takeNextSegmentMatch(repIndex.decoded.get(decKey), minRepOffset);
          if (decItem) {
            const aligned = alignPercentEncodedSegment(seg, decItem.seg);
            if (aligned) {
              cachedSegFound = decItem.pos;
              cachedRawToRep = aligned;
              minRepOffset = decItem.pos + decItem.seg.length;
            }
          }
        }
      }
      if (cachedSegFound !== -1) {
        const innerOffset = cachedRawToRep ? cachedRawToRep[relPos - cachedSegStart] : relPos - cachedSegStart;
        pushUniqueOffset(nextOffsets, outStart + pre + cachedSegFound + innerOffset);
      }
    }
    k++;
  }
  return k;
}

/**
 * Run `text.replace(re, replacer)` while projecting sorted `offsets` directly through every
 * replacement. Offsets strictly inside a replaced secret span are dropped; offsets in unchanged
 * prefixes/suffixes or outside matches shift by the exact replacement delta so non-secret edits
 * (e.g. lowercased URL hostnames or added trailing slashes) never drop downstream boundaries.
 *
 * @param {string} text
 * @param {RegExp} re
 * @param {string | ((match: string, ...args: any[]) => string)} replacer
 * @param {number[] | null} offsets
 * @returns {{ text: string, offsets: number[] | null }}
 */
export function replaceWithOffsetTracking(text, re, replacer, offsets) {
  if (!offsets || offsets.length === 0) {
    return { text: text.replace(re, /** @type {any} */ (replacer)), offsets };
  }
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const rx = new RegExp(re.source, flags);
  const isFnReplacer = typeof replacer === 'function';
  let out = '';
  let lastIndex = 0;
  let k = 0;
  /** @type {number[]} */
  const nextOffsets = [];
  let match;
  while ((match = rx.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];
    if (raw.length === 0) {
      rx.lastIndex = start + 1;
      continue;
    }
    const end = start + raw.length;
    if (start > lastIndex) {
      out += text.slice(lastIndex, start);
    }
    const outStart = out.length;
    const delta = outStart - start;
    while (k < offsets.length && offsets[k] < start) {
      pushUniqueOffset(nextOffsets, offsets[k] + delta);
      k++;
    }

    let replacement;
    if (isFnReplacer) {
      replacement = String(replacer(raw, ...match.slice(1), start, text));
    } else {
      replacement = replacer.replace(/\$(?:\$|&|[1-9])/g, (tok) => {
        if (tok === '$$') return '$';
        if (tok === '$&') return raw;
        return match[Number(tok[1])] ?? '';
      });
    }

    out += replacement;
    const outEnd = out.length;

    if (replacement === raw) {
      while (k < offsets.length && offsets[k] < end) {
        pushUniqueOffset(nextOffsets, offsets[k] + delta);
        k++;
      }
    } else {
      const minLen = Math.min(raw.length, replacement.length);
      let pre = 0;
      while (pre < minLen && raw.charCodeAt(pre) === replacement.charCodeAt(pre)) pre++;
      let suf = 0;
      const maxSuf = minLen - pre;
      while (
        suf < maxSuf &&
        raw.charCodeAt(raw.length - 1 - suf) === replacement.charCodeAt(replacement.length - 1 - suf)
      ) {
        suf++;
      }
      k = projectChangedMatchOffsets(
        offsets,
        k,
        start,
        end,
        pre,
        suf,
        outStart,
        outEnd,
        raw,
        replacement,
        isFnReplacer,
        nextOffsets
      );
    }
    lastIndex = end;
  }

  if (lastIndex === 0) return { text, offsets };
  if (lastIndex < text.length) {
    out += text.slice(lastIndex);
  }
  const tailDelta = out.length - text.length;
  while (k < offsets.length) {
    pushUniqueOffset(nextOffsets, offsets[k] + tailDelta);
    k++;
  }
  return { text: out, offsets: nextOffsets };
}

/**
 * Project sorted `offsets` directly through non-overlapping, ascending replacement spans
 * `{ start, end, repLen }`. Offsets inside `[start, end)` were consumed by the replacement and are
 * dropped; all other offsets shift by the exact cumulative length delta.
 *
 * @param {number[] | null} offsets
 * @param {Array<{ start: number, end: number, repLen: number }>} edits
 * @returns {number[] | null}
 */
export function projectOffsetsThroughEdits(offsets, edits) {
  if (!offsets || offsets.length === 0 || edits.length === 0) return offsets;
  /** @type {number[]} */
  const next = [];
  let delta = 0;
  let k = 0;
  for (let e = 0; e < edits.length && k < offsets.length; e++) {
    const { start, end, repLen } = edits[e];
    while (k < offsets.length && offsets[k] < start) {
      pushUniqueOffset(next, offsets[k] + delta);
      k++;
    }
    while (k < offsets.length && offsets[k] < end) {
      k++;
    }
    delta += repLen - (end - start);
  }
  while (k < offsets.length) {
    pushUniqueOffset(next, offsets[k] + delta);
    k++;
  }
  return next;
}

/**
 * Project sorted `offsets` directly through ascending verbatim-copied intervals
 * `{ inStart, inEnd, outStart }` emitted by line-oriented structural passes (PEM / YAML).
 * Any offset outside a verbatim interval was redacted or dropped and is discarded.
 *
 * @param {number[] | null} offsets
 * @param {Array<{ inStart: number, inEnd: number, outStart: number }>} verbatim
 * @returns {number[] | null}
 */
export function projectOffsetsThroughVerbatim(offsets, verbatim) {
  if (!offsets || offsets.length === 0) return offsets;
  /** @type {number[]} */
  const next = [];
  let k = 0;
  for (let v = 0; v < verbatim.length && k < offsets.length; v++) {
    const { inStart, inEnd, outStart } = verbatim[v];
    while (k < offsets.length && offsets[k] < inStart) k++;
    while (k < offsets.length && offsets[k] < inEnd) {
      pushUniqueOffset(next, outStart + (offsets[k] - inStart));
      k++;
    }
  }
  return next;
}

/**
 * Create a strictly linear O(text.length) outer-prefix confirmer using monotonic forward cursors so
 * neither wide horizontal spaces (`Authorization   :`) nor repeated attached curl flags (`-u`/`-b`)
 * can ever rescan the remaining text quadratically.
 *
 * @param {string} text
 */
function createOuterPrefixConfirmer(text) {
  let stopCursor = 0;
  let colonCursor = 0;
  let eqCursor = 0;
  let spaceRunStart = -1;
  let spaceRunEnd = -1;

  const findAfterHorizontalSpaces = (from) => {
    if (from >= spaceRunStart && from <= spaceRunEnd) return spaceRunEnd;
    let q = from;
    while (q < text.length && (text[q] === ' ' || text[q] === '\t')) q++;
    spaceRunStart = from;
    spaceRunEnd = q;
    return q;
  };

  const hasDelimBeforeCurlStop = (from, delim) => {
    if (stopCursor < from) {
      let s = from;
      while (s < text.length && !CURL_STOP_CHAR_RE.test(text[s])) s++;
      stopCursor = s;
    }
    if (delim === ':') {
      if (colonCursor < from) {
        const idx = text.indexOf(':', from);
        colonCursor = idx === -1 ? text.length : idx;
      }
      return colonCursor < stopCursor;
    }
    if (eqCursor < from) {
      const idx = text.indexOf('=', from);
      eqCursor = idx === -1 ? text.length : idx;
    }
    return eqCursor < stopCursor;
  };

  return (pos, matched) => {
    const lower = matched.toLowerCase();
    if (lower.startsWith('bearer') || lower.startsWith('basic') || lower.startsWith('-----begin ')) {
      return true;
    }
    if (matched.startsWith('-')) {
      // Attached `-u`/`-U` requires `:` before the next stop char; `-b` requires `=`; spaced/inline
      // flags already verified `(?=[ \t=])` in `OUTER_CREDENTIAL_START_AT_JOIN_RE`.
      if (matched.length === 2) {
        const after = pos + 2;
        if (after < text.length && (text[after] === ' ' || text[after] === '\t' || text[after] === '=')) {
          return true;
        }
        if (matched === '-u' || matched === '-U') return hasDelimBeforeCurlStop(after, ':');
        if (matched === '-b') return hasDelimBeforeCurlStop(after, '=');
        return false;
      }
      return true;
    }
    const afterSpaces = findAfterHorizontalSpaces(pos + matched.length);
    const ch = afterSpaces < text.length ? text[afterSpaces] : '';
    if (lower.endsWith('authorization') || lower.endsWith('cookie')) {
      return ch === ':';
    }
    if (ch !== '=' && ch !== ':') return false;
    // Require a non-delimiter value character after `=`/`:` so a bare suffix like `token=` inside
    // a color-split Bearer value (`Bearer abc\x1b[31mtoken=`) does not trigger a spurious split.
    const valIdx = findAfterHorizontalSpaces(afterSpaces + 1);
    return valIdx < text.length && !/[\s,;}{)\]]/.test(text[valIdx]);
  };
}

/**
 * Create a strictly linear O(n) streaming tracker for unbounded-length prefix tokens (`ghp_...`,
 * `npm_...`, `xoxb-...`) whose trailing word boundary can be erased when a control separates them
 * from a following `_` suffix.
 */
function createTrailingTokenTracker(text) {
  let scanIdx = 0;
  let prevWasWord = false;
  /** @type {'gh' | 'npm' | 'xox' | null} */
  let activeKind = null;
  let activeStart = -1;

  const tryStartTokenAt = (idx) => {
    GH_PREFIX_RE.lastIndex = idx;
    if (GH_PREFIX_RE.test(text)) {
      activeKind = 'gh';
      activeStart = idx;
      prevWasWord = true;
      return idx + 4;
    }
    NPM_PREFIX_RE.lastIndex = idx;
    if (NPM_PREFIX_RE.test(text)) {
      activeKind = 'npm';
      activeStart = idx;
      prevWasWord = true;
      return idx + 4;
    }
    XOX_PREFIX_RE.lastIndex = idx;
    if (XOX_PREFIX_RE.test(text)) {
      activeKind = 'xox';
      activeStart = idx;
      prevWasWord = false;
      return idx + 5;
    }
    return -1;
  };

  return {
    advanceTo(pos) {
      while (scanIdx < pos) {
        if (activeKind !== null) {
          const code = text.charCodeAt(scanIdx);
          const continues = activeKind === 'xox' ? isAlnumCode(code) || code === 45 : isAlnumCode(code);
          if (continues) {
            prevWasWord = code !== 45;
            scanIdx++;
            continue;
          }
          activeKind = null;
          activeStart = -1;
        }
        if (!prevWasWord) {
          const jumped = tryStartTokenAt(scanIdx);
          if (jumped !== -1) {
            scanIdx = jumped;
            continue;
          }
        }
        prevWasWord = isWordCode(text.charCodeAt(scanIdx));
        scanIdx++;
      }
    },
    notifyBoundaryInsertedAt(pos) {
      // A `\x0b` marker inserted right before `pos` acts as a word boundary for any token starting at `pos`.
      activeKind = null;
      activeStart = -1;
      prevWasWord = false;
      scanIdx = pos;
    },
    hasActiveTokenAt(pos) {
      if (activeKind === 'gh') return pos - activeStart >= 20;
      if (activeKind === 'npm') return pos - activeStart >= 24;
      if (activeKind === 'xox') return pos - activeStart >= 17;
      return false;
    },
  };
}

function hasTrailingAkiaAt(text, pos, lastInsertedPos) {
  if (pos < 20) return false;
  if (pos > 20 && lastInsertedPos !== pos - 20 && isWordCode(text.charCodeAt(pos - 21))) return false;
  return AKIA_EXACT_RE.test(text.slice(pos - 20, pos));
}

/**
 * Track whether an ascending join offset `pos` lies strictly inside an already-started `scheme://...`
 * URL token in strictly O(text.length) time (caching `nextSep` including `-1` so repeated checks
 * when no URL exists are O(1)).
 */
function createUrlSpanTracker(text) {
  let scan = 0;
  let nextSep = -2; // -2 = uninitialized, -1 = none left
  let curStart = -1;
  let curEnd = -1;
  return (pos) => {
    while (curEnd <= pos && scan < pos) {
      if (nextSep === -2 || (nextSep !== -1 && nextSep < scan)) {
        nextSep = text.indexOf('://', scan);
      }
      if (nextSep === -1 || nextSep >= pos) break;
      const idx = nextSep;
      let s = idx;
      const minS = Math.max(0, idx - 24);
      while (s > minS && /[A-Za-z0-9+.-]/.test(text[s - 1])) s--;
      if (s < idx && /[A-Za-z]/.test(text[s])) {
        let e = idx + 3;
        while (e < text.length && !/[\s"<>]/.test(text[e])) e++;
        curStart = s;
        curEnd = e;
        scan = e;
      } else {
        scan = idx + 3;
      }
    }
    return pos > curStart && pos < curEnd;
  };
}

/**
 * Track whether an ascending join offset `pos` lies strictly inside an already-started `Bearer` or
 * `Basic` credential value span in strictly O(text.length) time — caching the next pending span
 * without rewinding so repeated earlier joins never rescan spaces before a future header.
 */
function createAuthValueSpanTracker(text) {
  const rx = new RegExp(AUTH_HEAD_RE.source, 'gi');
  let exhausted = false;
  let curStart = -1;
  let curEnd = -1;
  /** @type {'bearer' | 'basic' | null} */
  let curKind = null;
  return (pos) => {
    while (!exhausted && curEnd <= pos) {
      const m = rx.exec(text);
      if (!m) {
        exhausted = true;
        break;
      }
      const valStart = m.index + m[0].length;
      const isBasic = m[1].toLowerCase() === 'basic';
      const charRe = isBasic ? BASIC_VALUE_CHAR_RE : BEARER_VALUE_CHAR_RE;
      let e = valStart;
      while (e < text.length && charRe.test(text[e])) e++;
      curStart = valStart;
      curEnd = e;
      curKind = isBasic ? 'basic' : 'bearer';
      rx.lastIndex = e;
    }
    if (pos > curStart && pos < curEnd) {
      return { kind: curKind, end: curEnd };
    }
    return null;
  };
}

/**
 * Confirm whether an `eyJ...` match at `pos` actually has two dots within its contiguous JWT-char
 * run (strictly O(text.length) via monotonic stop cursor) so a bare `eyJ...` suffix without payload/sig
 * never splits a Basic/token span.
 */
function createJwtCandidateConfirmer(text) {
  let runStart = -1;
  let runEnd = -1;
  let dotCount = 0;
  return (pos) => {
    if (pos < runStart || pos >= runEnd) {
      let s = pos;
      let dots = 0;
      while (s < text.length && /[A-Za-z0-9._~+/=-]/.test(text[s])) {
        if (text.charCodeAt(s) === 46 /* . */) dots++;
        s++;
      }
      runStart = pos;
      runEnd = s;
      dotCount = dots;
    }
    return dotCount >= 2;
  };
}

/**
 * Re-insert a temporary `\x0b` boundary marker (already absent from `text`, matched by `\s` and `\b`
 * without matching `[ \t]` or `\r`/`\n`) at surviving join offsets matching either outer prefixes
 * (`mode: 'outer'`) or standalone tokens/URLs/trailing boundaries (`mode: 'standalone'`).
 *
 * @param {string} text
 * @param {number[] | null} joinOffsets
 * @param {{ homeDir?: string, mode: 'outer' | 'standalone' }} opts
 * @returns {{ text: string, hasMarkers: boolean }}
 */
export function markCredentialJoinBoundaries(text, joinOffsets, { homeDir, mode }) {
  if (!joinOffsets || joinOffsets.length === 0) {
    return { text, hasMarkers: false };
  }
  let out = '';
  let cursor = 0;
  let hasMarkers = false;
  let lastInsertedPos = -1;
  const confirmOuter = mode === 'outer' ? createOuterPrefixConfirmer(text) : null;
  const isInsideUrl = mode === 'outer' ? createUrlSpanTracker(text) : null;
  const getAuthSpan = mode === 'outer' ? createAuthValueSpanTracker(text) : null;
  const hasFullJwtDots = createJwtCandidateConfirmer(text);
  const trailingTracker = mode === 'standalone' ? createTrailingTokenTracker(text) : null;

  const matchesStandaloneAt = (pos) => {
    URL_SCHEME_START_AT_JOIN_RE.lastIndex = pos;
    if (URL_SCHEME_START_AT_JOIN_RE.test(text)) return { isUrl: true, match: 'url' };
    STANDALONE_TOKEN_START_AT_JOIN_RE.lastIndex = pos;
    const sm = STANDALONE_TOKEN_START_AT_JOIN_RE.exec(text);
    if (!sm) return null;
    if (sm[0].startsWith('eyJ') && !hasFullJwtDots(pos)) return null;
    return { isUrl: false, match: sm[0] };
  };

  for (let i = 0; i < joinOffsets.length; i++) {
    const pos = joinOffsets[i];
    if (pos <= 0 || pos >= text.length) continue;
    if (trailingTracker) trailingTracker.advanceTo(pos);
    const prev = text[pos - 1];
    const next = text[pos];
    if (/\s/.test(next)) continue;

    let needBoundary = false;
    if (mode === 'outer') {
      // Restore a boundary before an outer credential prefix whenever a removed control glued it
      // onto any preceding token character (including `=` / `-` / `.` at the end of a Basic/Bearer
      // token), so the preceding token can never swallow the second credential's label.
      // Never skip later joins on the same line (e.g. `Authorization: Bearer a\u200EBearer b`).
      if (BEARER_VALUE_CHAR_RE.test(prev)) {
        OUTER_CREDENTIAL_START_AT_JOIN_RE.lastIndex = pos;
        const m = OUTER_CREDENTIAL_START_AT_JOIN_RE.exec(text);
        if (m && confirmOuter && confirmOuter(pos, m[0])) {
          needBoundary = true;
        }
        // Separate adjacent standalone tokens/URLs outside an already-started URL before Pass 1 so
        // a first token never swallows a second key's prefix (`ghp_...\u200Esk-proj-...`). Inside a
        // `Bearer ` span, only split on `scheme://` (whose `:` breaks `AUTH_BEARER_RE`). Inside a
        // `Basic ` span, only split on `scheme://` or a case-sensitive token containing non-Base64
        // chars (`-`/`_`/`.`) so color splits inside one Basic/Bearer credential stay whole.
        if (!needBoundary && /\w/.test(prev) && isInsideUrl && !isInsideUrl(pos)) {
          const authSpan = getAuthSpan ? getAuthSpan(pos) : null;
          const standalone = matchesStandaloneAt(pos);
          if (standalone) {
            if (!authSpan || standalone.isUrl) {
              needBoundary = true;
            } else if (authSpan.kind === 'basic' && /[-_.]/.test(standalone.match)) {
              needBoundary = true;
            }
          }
        }
        if (!needBoundary && homeDir && /\w/.test(prev) && text.startsWith(homeDir, pos)) {
          needBoundary = true;
        }
      }
    } else {
      // Only restore a word boundary when the removed control separated a word character from a
      // standalone token/URL; never split after value delimiters like `=` (`--password=\x1b[31mhttps://...`).
      if (!/\w/.test(prev)) continue;
      needBoundary = Boolean(matchesStandaloneAt(pos));
      if (needBoundary && trailingTracker) {
        trailingTracker.notifyBoundaryInsertedAt(pos);
      } else if (
        hasTrailingAkiaAt(text, pos, lastInsertedPos) ||
        (next === '_' && trailingTracker && trailingTracker.hasActiveTokenAt(pos))
      ) {
        needBoundary = true;
      }
    }

    if (needBoundary) {
      out += text.slice(cursor, pos) + '\x0b';
      cursor = pos;
      hasMarkers = true;
      lastInsertedPos = pos;
    }
  }
  if (!hasMarkers) return { text, hasMarkers: false };
  out += text.slice(cursor);
  return { text: out, hasMarkers: true };
}

/**
 * Run pre-pass outer-prefix boundary marking + Pass 1 redaction + Pass 2 standalone/trailing
 * boundary redaction over `text` using `joinOffsets` from `stripControlsWithJoinOffsets`.
 * Marking outer prefixes before Pass 1 prevents a preceding token from consuming a second
 * credential's label (`Bearer secret1\u200EBearer secret2`), while deferring standalone tokens
 * until Pass 2 lets internal splits (`Bearer abc\x1b[31mghp_...`) redact as one token.
 *
 * @param {string} text
 * @param {number[] | null} joinOffsets
 * @param {{ homeDir?: string, runPass: (input: string, offsets: number[] | null) => { text: string, offsets: number[] | null } }} opts
 * @returns {string}
 */
export function applyJoinBoundaryRedaction(text, joinOffsets, { homeDir, runPass }) {
  if (!joinOffsets || joinOffsets.length === 0) {
    return runPass(text, null).text;
  }
  const outerMarked = markCredentialJoinBoundaries(text, joinOffsets, { homeDir, mode: 'outer' });
  let out;
  /** @type {number[] | null} */
  let remaining;
  if (outerMarked.hasMarkers) {
    /** @type {number[]} */
    const shifted = [];
    let inserted = 0;
    let sIdx = 0;
    for (let i = 0; i < outerMarked.text.length && sIdx < joinOffsets.length; i++) {
      if (outerMarked.text.charCodeAt(i) === 0x0b) {
        inserted++;
        continue;
      }
      if (i - inserted === joinOffsets[sIdx]) {
        shifted.push(i);
        sIdx++;
      }
    }
    const pass1 = runPass(outerMarked.text, shifted);
    // Collapse color-split Bearer/Basic prefixes immediately before a redacted standalone suffix
    // (`Bearer abc\x0b[REDACTED]` -> `Bearer [REDACTED]`) before stripping `\x0b`.
    const collapsedPass1 = replaceWithOffsetTracking(pass1.text, SPLIT_BEARER_REDACTED_RE, '$1[REDACTED]', pass1.offsets);
    const strippedPass1 = replaceWithOffsetTracking(collapsedPass1.text, /\x0b/g, '', collapsedPass1.offsets);
    // Also redact the rejoined text without `\x0b` so a short Bearer/Basic prefix split by a color
    // change before a matched or unmatched suffix (`Bearer abc\x1b[31mtoken=...`) still masks whole.
    const rejoinedPass = runPass(strippedPass1.text, strippedPass1.offsets);
    out = rejoinedPass.text;
    remaining = rejoinedPass.offsets;
  } else {
    const pass1 = runPass(text, joinOffsets);
    out = pass1.text;
    remaining = pass1.offsets;
  }
  if (remaining && remaining.length > 0) {
    const standaloneMarked = markCredentialJoinBoundaries(out, remaining, { homeDir, mode: 'standalone' });
    if (standaloneMarked.hasMarkers) {
      out = runPass(standaloneMarked.text, null).text.replace(/\x0b/g, '');
    }
  }
  return out;
}

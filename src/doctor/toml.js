// Doctor submodule: toml.js

const TOML_WIN_PATH_HINT =
  "Use forward slashes (C:/...) or a TOML literal single-quoted string ('C:\\...').";
const TOML_WIN_DRIVE_PREFIX_RE = /[A-Za-z]:\\/;
const TOML_UNESCAPED_WIN_DRIVE_RE = /^[A-Za-z]:\\(?!\\)/;

/**
 * Validate escape sequences inside a TOML double-quoted basic string without ever exposing raw content.
 * Emits an actionable Windows-path hint when unescaped backslashes appear in Windows drive paths.
 */
function inspectTomlBasicStringEscapes(content, isMultiline = false, endsAtNewline = false) {
  const looksLikeWinPath = TOML_WIN_DRIVE_PREFIX_RE.test(content);
  let hasUnescapedWinPathEscape = false;

  let k = 0;
  while (k < content.length) {
    if (content[k] !== '\\') {
      k++;
      continue;
    }
    if (k + 1 >= content.length) {
      if (isMultiline && endsAtNewline) {
        k++;
        continue;
      }
      return {
        ok: false,
        errorMessage: looksLikeWinPath
          ? `Invalid escape sequence in double-quoted TOML string (unescaped Windows backslash). ${TOML_WIN_PATH_HINT}`
          : 'Invalid trailing backslash escape in double-quoted TOML string',
      };
    }
    const next = content[k + 1];
    if (next === '\\') {
      k += 2;
      continue;
    }
    if (next === 'b' || next === 't' || next === 'n' || next === 'f' || next === 'r' || next === '"') {
      if (TOML_UNESCAPED_WIN_DRIVE_RE.test(content)) {
        hasUnescapedWinPathEscape = true;
      }
      k += 2;
      continue;
    }
    if (next === 'u') {
      const hex = content.slice(k + 2, k + 6);
      if (hex.length === 4 && /^[0-9A-Fa-f]{4}$/.test(hex)) {
        k += 6;
        continue;
      }
      return {
        ok: false,
        errorMessage: looksLikeWinPath
          ? `Invalid escape sequence in double-quoted TOML string (unescaped Windows backslash). ${TOML_WIN_PATH_HINT}`
          : 'Invalid Unicode escape (\\uXXXX) in double-quoted TOML string',
      };
    }
    if (next === 'U') {
      const hex = content.slice(k + 2, k + 10);
      if (hex.length === 8 && /^[0-9A-Fa-f]{8}$/.test(hex)) {
        k += 10;
        continue;
      }
      return {
        ok: false,
        errorMessage: looksLikeWinPath
          ? `Invalid escape sequence in double-quoted TOML string (unescaped Windows backslash). ${TOML_WIN_PATH_HINT}`
          : 'Invalid Unicode escape (\\UXXXXXXXX) in double-quoted TOML string',
      };
    }
    if (isMultiline && endsAtNewline && (next === ' ' || next === '\t')) {
      let m = k + 1;
      while (m < content.length && (content[m] === ' ' || content[m] === '\t')) m++;
      if (m >= content.length) {
        k = m;
        continue;
      }
    }
    return {
      ok: false,
      errorMessage: looksLikeWinPath
        ? `Invalid escape sequence in double-quoted TOML string (unescaped Windows backslash). ${TOML_WIN_PATH_HINT}`
        : `Invalid escape sequence in double-quoted TOML string (escape backslashes as \\\\ or use a single-quoted literal string)`,
    };
  }

  return {
    ok: true,
    winPathWarning: hasUnescapedWinPathEscape
      ? `Unescaped Windows backslash in double-quoted TOML string (interpreted as an escape sequence). ${TOML_WIN_PATH_HINT}`
      : null,
  };
}

function validateTomlKeyPath(keyStr) {
  const trimmed = keyStr.trim();
  if (!trimmed) return { ok: false, errorMessage: null, winPathWarning: null };

  let i = 0;
  let expectSegment = true;
  let winPathWarning = null;
  while (i < trimmed.length) {
    while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i++;
    if (i >= trimmed.length) return { ok: !expectSegment, errorMessage: null, winPathWarning };

    if (!expectSegment) {
      if (trimmed[i] !== '.') return { ok: false, errorMessage: null, winPathWarning: null };
      i++;
      expectSegment = true;
      continue;
    }

    const ch = trimmed[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const contentStart = i + 1;
      i++;
      let closed = false;
      let contentEnd = i;
      while (i < trimmed.length) {
        if (quote === '"' && trimmed[i] === '\\' && i + 1 < trimmed.length) {
          i += 2;
          continue;
        }
        if (trimmed[i] === quote) {
          contentEnd = i;
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) return { ok: false, errorMessage: null, winPathWarning: null };
      if (quote === '"') {
        const esc = inspectTomlBasicStringEscapes(trimmed.slice(contentStart, contentEnd), false);
        if (!esc.ok) {
          return { ok: false, errorMessage: esc.errorMessage, winPathWarning: null };
        }
        if (esc.winPathWarning && !winPathWarning) {
          winPathWarning = esc.winPathWarning;
        }
      }
      expectSegment = false;
    } else {
      const start = i;
      while (i < trimmed.length && /[A-Za-z0-9_-]/.test(trimmed[i])) i++;
      if (i === start) return { ok: false, errorMessage: null, winPathWarning: null };
      expectSegment = false;
    }
  }
  return { ok: !expectSegment, errorMessage: null, winPathWarning };
}

/**
 * Lightweight zero-dep TOML syntax validator.
 * Checks balanced quotes/brackets, valid `[section]` / `[[array]]` headers, escape sequences,
 * and valid `key = value` assignments without ever embedding raw values in error messages.
 */
export function validateTomlSyntax(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let multilineQuote = null; // '"""' or "'''"
  let multilineStartLine = null;
  const bracketStack = []; // { ch: '[' | '{', line: number, expect: string }
  const warnings = [];
  const warnedLines = new Set();
  const pushWarning = (line, message) => {
    if (!message || warnedLines.has(line) || warnings.length >= 20) return;
    warnedLines.add(line);
    warnings.push({ line, message });
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const raw = lines[idx];

    if (multilineQuote) {
      let i = 0;
      let closedAt = -1;
      while (i < raw.length) {
        if (multilineQuote === '"""' && raw[i] === '\\' && i + 1 < raw.length) {
          i += 2;
          continue;
        }
        if (raw.startsWith(multilineQuote, i)) {
          closedAt = i;
          break;
        }
        i++;
      }
      if (multilineQuote === '"""') {
        const seg = closedAt === -1 ? raw : raw.slice(0, closedAt);
        const endsAtNewline = closedAt === -1 && idx + 1 < lines.length;
        const esc = inspectTomlBasicStringEscapes(seg, true, endsAtNewline);
        if (!esc.ok) {
          return { valid: false, errorLine: lineNum, errorMessage: esc.errorMessage };
        }
        if (esc.winPathWarning) pushWarning(lineNum, esc.winPathWarning);
      }
      if (closedAt !== -1) {
        multilineQuote = null;
        multilineStartLine = null;
        const topFrame = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
        if (topFrame && (topFrame.ch === '{' || topFrame.ch === '[')) {
          topFrame.expect = 'comma';
        }
        // Scan remainder of closing line for brackets/comments
        const rest = raw.slice(closedAt + 3);
        const restScan = scanTomlValueFragment(rest, lineNum, bracketStack, {
          alreadyHasTopValue: bracketStack.length === 0,
          onWarning: pushWarning,
        });
        if (!restScan.ok) return restScan;
        if (restScan.openedMultiline) {
          multilineQuote = restScan.openedMultiline;
          multilineStartLine = lineNum;
        }
      }
      continue;
    }

    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (bracketStack.length > 0) {
      const scan = scanTomlValueFragment(trimmed, lineNum, bracketStack, { onWarning: pushWarning });
      if (!scan.ok) return scan;
      if (scan.openedMultiline) {
        multilineQuote = scan.openedMultiline;
        multilineStartLine = lineNum;
      }
      continue;
    }

    // Section header: [section] or [[section]]
    if (trimmed.startsWith('[')) {
      const stripped = stripTomlLineComment(trimmed);
      if (!stripped.ok) {
        return { valid: false, errorLine: lineNum, errorMessage: stripped.errorMessage };
      }
      const header = stripped.text.trim();
      const isArrayTable = header.startsWith('[[');
      if (isArrayTable) {
        if (!header.endsWith(']]') || header.length < 5) {
          return { valid: false, errorLine: lineNum, errorMessage: 'Malformed [[array-of-tables]] header' };
        }
        const inner = header.slice(2, -2).trim();
        const keyCheck = validateTomlKeyPath(inner);
        if (!keyCheck.ok) {
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: keyCheck.errorMessage || 'Invalid key path in [[array-of-tables]] header',
          };
        }
        if (keyCheck.winPathWarning) pushWarning(lineNum, keyCheck.winPathWarning);
      } else {
        if (!header.endsWith(']') || header.length < 3 || header.endsWith(']]')) {
          return { valid: false, errorLine: lineNum, errorMessage: 'Malformed [section] header' };
        }
        const inner = header.slice(1, -1).trim();
        const keyCheck = validateTomlKeyPath(inner);
        if (!keyCheck.ok) {
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: keyCheck.errorMessage || 'Invalid key path in [section] header',
          };
        }
        if (keyCheck.winPathWarning) pushWarning(lineNum, keyCheck.winPathWarning);
      }
      continue;
    }

    // Key = value assignment
    const eqIdx = findUnquotedChar(trimmed, '=');
    if (eqIdx === -2) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated quoted key' };
    }
    if (eqIdx === -1) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Expected key = value assignment' };
    }

    const lhs = trimmed.slice(0, eqIdx).trim();
    const lhsCheck = validateTomlKeyPath(lhs);
    if (!lhsCheck.ok) {
      return { valid: false, errorLine: lineNum, errorMessage: lhsCheck.errorMessage || 'Invalid TOML key name' };
    }
    if (lhsCheck.winPathWarning) pushWarning(lineNum, lhsCheck.winPathWarning);

    const rhs = trimmed.slice(eqIdx + 1).trim();
    if (!rhs || rhs.startsWith('#')) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Missing value after =' };
    }

    const valScan = scanTomlValueFragment(rhs, lineNum, bracketStack, { onWarning: pushWarning });
    if (!valScan.ok) return valScan;
    if (valScan.openedMultiline) {
      multilineQuote = valScan.openedMultiline;
      multilineStartLine = lineNum;
    }
  }

  if (multilineQuote) {
    return { valid: false, errorLine: multilineStartLine, errorMessage: 'Unterminated multiline string' };
  }
  if (bracketStack.length > 0) {
    const top = bracketStack[bracketStack.length - 1];
    return {
      valid: false,
      errorLine: top.line,
      errorMessage: top.ch === '[' ? 'Unclosed array bracket' : 'Unclosed inline table brace',
    };
  }
  return warnings.length > 0
    ? { valid: true, errorLine: null, errorMessage: null, warnings }
    : { valid: true, errorLine: null, errorMessage: null };
}

export function findUnquotedChar(str, target) {
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < str.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return -1;
    if (ch === target) return i;
  }
  return quote ? -2 : -1;
}

export function stripTomlLineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') {
      return { ok: true, text: line.slice(0, i) };
    }
  }
  if (quote) {
    return { ok: false, errorMessage: 'Unterminated string literal' };
  }
  return { ok: true, text: line };
}

const TOML_BARE_SCALAR_PATTERNS = [
  /^(?:true|false)$/,
  /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/,
  /^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/,
  /^0o[0-7](?:_?[0-7])*$/,
  /^0b[01](?:_?[01])*$/,
  /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)$/,
  /^[+-]?(?:inf|nan)$/,
];

const TOML_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:([Zz])|([+-])(\d{2}):(\d{2}))?)?$/;
const TOML_LOCAL_TIME_RE = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/;

function isValidTomlTimeParts(hour, minute, second, allowLeapSecond = false) {
  return (
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59 &&
    second >= 0 &&
    second <= (allowLeapSecond ? 60 : 59)
  );
}

function isValidTomlDateTime(s) {
  const dt = TOML_DATE_TIME_RE.exec(s);
  if (dt) {
    const year = Number(dt[1]);
    const month = Number(dt[2]);
    const day = Number(dt[3]);
    if (month < 1 || month > 12 || day < 1) return false;
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    if (day > daysInMonth) return false;
    const hasOffset = dt[7] !== undefined || dt[8] !== undefined;
    let offMinutes = 0;
    if (dt[8] !== undefined) {
      const offH = Number(dt[9]);
      const offM = Number(dt[10]);
      if (offH < 0 || offH > 23 || offM < 0 || offM > 59) return false;
      offMinutes = (dt[8] === '+' ? 1 : -1) * (offH * 60 + offM);
    }
    if (dt[4] !== undefined) {
      const hour = Number(dt[4]);
      const minute = Number(dt[5]);
      const second = Number(dt[6]);
      if (!isValidTomlTimeParts(hour, minute, second, hasOffset)) return false;
      if (second === 60) {
        const utcTotal = (((hour * 60 + minute - offMinutes) % 1440) + 1440) % 1440;
        if (utcTotal !== 23 * 60 + 59) return false;
      }
    }
    return true;
  }
  const tm = TOML_LOCAL_TIME_RE.exec(s);
  return tm ? isValidTomlTimeParts(Number(tm[1]), Number(tm[2]), Number(tm[3]), false) : false;
}

function isValidTomlBareScalar(token) {
  const s = String(token ?? '').trim();
  if (!s) return false;
  return TOML_BARE_SCALAR_PATTERNS.some((re) => re.test(s)) || isValidTomlDateTime(s);
}

function scanTomlValueFragment(str, lineNum, bracketStack, opts = {}) {
  let i = 0;
  let sawTopLevelValue = Boolean(opts.alreadyHasTopValue);

  while (i < str.length) {
    while (i < str.length && (str[i] === ' ' || str[i] === '\t')) i++;
    if (i >= str.length) break;

    const ch = str[i];
    if (ch === '#') break; // rest of line is a comment

    const top = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;

    // Inside an inline table expecting a key (or closing })
    if (top && top.ch === '{' && top.expect === 'key') {
      if (ch === '}') {
        bracketStack.pop();
        const parent = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
        if (parent && (parent.ch === '{' || parent.ch === '[')) parent.expect = 'comma';
        else if (!parent) sawTopLevelValue = true;
        i++;
        continue;
      }
      const restSlice = str.slice(i);
      const eqRel = findUnquotedChar(restSlice, '=');
      if (eqRel === -2) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unterminated quoted key in inline table' };
      }
      if (eqRel === -1) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Expected key = value in inline table' };
      }
      const keyPart = restSlice.slice(0, eqRel).trim();
      const keyCheck = validateTomlKeyPath(keyPart);
      if (!keyCheck.ok) {
        return {
          ok: false,
          valid: false,
          errorLine: lineNum,
          errorMessage: keyCheck.errorMessage || 'Invalid key in TOML inline table',
        };
      }
      if (keyCheck.winPathWarning && opts.onWarning) opts.onWarning(lineNum, keyCheck.winPathWarning);
      i += eqRel + 1;
      top.expect = 'val';
      continue;
    }

    if (ch === ',') {
      if (!top) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unexpected comma in TOML value' };
      }
      if (top.ch === '{') {
        if (top.expect === 'val') {
          return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Missing value in TOML inline table' };
        }
        top.expect = 'key';
      } else if (top.ch === '[') {
        if (top.expect !== 'comma') {
          return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unexpected comma in TOML array' };
        }
        top.expect = 'val';
      }
      i++;
      continue;
    }

    if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{';
      if (!top || top.ch !== expected) {
        return {
          ok: false,
          valid: false,
          errorLine: lineNum,
          errorMessage: ch === ']' ? 'Unexpected closing bracket ]' : 'Unexpected closing brace }',
        };
      }
      if (ch === '}' && top.expect === 'val') {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Missing value in TOML inline table' };
      }
      bracketStack.pop();
      const parent = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
      if (parent && (parent.ch === '{' || parent.ch === '[')) parent.expect = 'comma';
      else if (!parent) sawTopLevelValue = true;
      i++;
      continue;
    }

    // If at top level and a complete value was already parsed, no further tokens are allowed
    if (!top && sawTopLevelValue) {
      return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unexpected trailing characters in TOML value' };
    }
    if (top && top.ch === '{' && top.expect === 'comma') {
      return { ok: false, valid: false, errorLine: lineNum, errorMessage: "Expected ',' or '}' in TOML inline table" };
    }
    if (top && top.ch === '[' && top.expect === 'comma') {
      return { ok: false, valid: false, errorLine: lineNum, errorMessage: "Expected ',' or ']' in TOML array" };
    }

    // Multiline strings """ or '''
    if ((ch === '"' && str.startsWith('"""', i)) || (ch === "'" && str.startsWith("'''", i))) {
      const delim = ch === '"' ? '"""' : "'''";
      if (!top) sawTopLevelValue = true;
      const contentStart = i + 3;
      i += 3;
      let closed = false;
      let contentEnd = str.length;
      while (i < str.length) {
        if (delim === '"""' && str[i] === '\\' && i + 1 < str.length) {
          i += 2;
          continue;
        }
        if (str.startsWith(delim, i)) {
          contentEnd = i;
          closed = true;
          i += 3;
          break;
        }
        i++;
      }
      if (delim === '"""') {
        const endsAtNewline = !closed;
        const esc = inspectTomlBasicStringEscapes(str.slice(contentStart, contentEnd), true, endsAtNewline);
        if (!esc.ok) {
          return { ok: false, valid: false, errorLine: lineNum, errorMessage: esc.errorMessage };
        }
        if (esc.winPathWarning && opts.onWarning) opts.onWarning(lineNum, esc.winPathWarning);
      }
      if (!closed) {
        return { ok: true, openedMultiline: delim };
      }
      if (top && (top.ch === '{' || top.ch === '[')) top.expect = 'comma';
      continue;
    }

    // Single-line string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      if (!top) sawTopLevelValue = true;
      const contentStart = i + 1;
      i++;
      let closed = false;
      let contentEnd = i;
      while (i < str.length) {
        if (quote === '"' && str[i] === '\\' && i + 1 < str.length) {
          i += 2;
          continue;
        }
        if (str[i] === quote) {
          contentEnd = i;
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unterminated string literal' };
      }
      if (quote === '"') {
        const esc = inspectTomlBasicStringEscapes(str.slice(contentStart, contentEnd), false);
        if (!esc.ok) {
          return { ok: false, valid: false, errorLine: lineNum, errorMessage: esc.errorMessage };
        }
        if (esc.winPathWarning && opts.onWarning) opts.onWarning(lineNum, esc.winPathWarning);
      }
      if (top && (top.ch === '{' || top.ch === '[')) top.expect = 'comma';
      continue;
    }

    if (ch === '[' || ch === '{') {
      if (!top) sawTopLevelValue = true;
      bracketStack.push(
        ch === '{'
          ? { ch: '{', line: lineNum, expect: 'key' }
          : { ch: '[', line: lineNum, expect: 'first' }
      );
      i++;
      continue;
    }

    // Bare scalar value (boolean, number/float/inf/nan, or RFC 3339 date/time)
    const start = i;
    while (
      i < str.length &&
      str[i] !== ',' &&
      str[i] !== ']' &&
      str[i] !== '}' &&
      str[i] !== '#' &&
      str[i] !== '[' &&
      str[i] !== '{' &&
      str[i] !== '"' &&
      str[i] !== "'"
    ) {
      i++;
    }
    const bareToken = str.slice(start, i).trim();
    if (!isValidTomlBareScalar(bareToken)) {
      return {
        ok: false,
        valid: false,
        errorLine: lineNum,
        errorMessage: 'Invalid TOML value (strings must be quoted)',
      };
    }
    if (!top) sawTopLevelValue = true;
    if (top && (top.ch === '{' || top.ch === '[')) top.expect = 'comma';
  }
  return { ok: true, openedMultiline: null };
}

export function parseTomlKeySegments(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const s = rawKey.trim();
  if (!s) return null;
  const segs = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) return null;
    if (s[i] === '"') {
      i++;
      let val = '';
      let closed = false;
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) {
          val += s[i + 1];
          i += 2;
          continue;
        }
        if (s[i] === '"') {
          closed = true;
          i++;
          break;
        }
        val += s[i++];
      }
      if (!closed) return null;
      segs.push(val);
    } else if (s[i] === "'") {
      i++;
      const start = i;
      while (i < s.length && s[i] !== "'") i++;
      if (i >= s.length) return null;
      segs.push(s.slice(start, i));
      i++;
    } else {
      const start = i;
      while (i < s.length && /[A-Za-z0-9_-]/.test(s[i])) i++;
      if (i === start) return null;
      segs.push(s.slice(start, i));
    }
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i < s.length) {
      if (s[i] !== '.') return null;
      i++;
      if (i >= s.length) return null;
    }
  }
  return segs.length > 0 ? segs : null;
}

export function splitTomlAssignment(cleanLine) {
  let inQuote = null;
  for (let i = 0; i < cleanLine.length; i++) {
    const ch = cleanLine[i];
    if (inQuote) {
      if (inQuote === '"' && ch === '\\' && i + 1 < cleanLine.length) {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === '=') {
      return {
        keyPart: cleanLine.slice(0, i).trim(),
        valPart: cleanLine.slice(i + 1).trim(),
      };
    }
  }
  return null;
}

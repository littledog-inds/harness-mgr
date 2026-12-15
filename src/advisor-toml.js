// Comment-preserving TOML scalar inspection, document-wide conflict checks, and in-place patching (#895).

import {
  splitTomlAssignment,
  stripTomlLineComment,
  validateTomlSyntax,
} from './doctor/toml.js';
import { advanceTomlMultilineState } from './toml-scan.js';

function formatTomlScalar(val) {
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  if (typeof val === 'string') return JSON.stringify(val);
  return null;
}

function decodeTomlBasicStringLiteral(lit) {
  if (typeof lit !== 'string' || lit.length < 2 || !lit.startsWith('"') || !lit.endsWith('"')) return null;
  let out = '';
  for (let i = 1; i < lit.length - 1; i++) {
    const ch = lit[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    if (i + 1 >= lit.length - 1) return null;
    const esc = lit[++i];
    if (esc === 'b') out += '\b';
    else if (esc === 't') out += '\t';
    else if (esc === 'n') out += '\n';
    else if (esc === 'f') out += '\f';
    else if (esc === 'r') out += '\r';
    else if (esc === '"') out += '"';
    else if (esc === '\\') out += '\\';
    else if (esc === 'u' || esc === 'U') {
      const width = esc === 'u' ? 4 : 8;
      const hex = lit.slice(i + 1, i + 1 + width);
      if (hex.length !== width || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
      out += String.fromCodePoint(cp);
      i += width;
    } else {
      return null;
    }
  }
  return out;
}

function decodeTomlKeySegments(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const s = rawKey.trim();
  if (!s) return null;
  const segs = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) return null;
    if (s[i] === '"') {
      const start = i++;
      let closed = false;
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) {
          i += 2;
          continue;
        }
        if (s[i] === '"') {
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) return null;
      const decoded = decodeTomlBasicStringLiteral(s.slice(start, i));
      if (decoded === null) return null;
      segs.push(decoded);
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
  return segs;
}

function parseSimpleTomlScalar(valPart) {
  const s = String(valPart ?? '').trim();
  if (!s) return { ok: false, value: undefined };
  if (s === 'true') return { ok: true, value: true };
  if (s === 'false') return { ok: true, value: false };
  if (/^[+-]?\d+$/.test(s)) return { ok: true, value: Number(s) };
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2 && !s.startsWith('"""')) {
    const decoded = decodeTomlBasicStringLiteral(s);
    if (decoded !== null) return { ok: true, value: decoded };
    return { ok: false, value: undefined };
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2 && !s.startsWith("'''")) {
    const inner = s.slice(1, -1);
    if (!inner.includes("'")) return { ok: true, value: inner };
  }
  return { ok: false, value: undefined };
}

function extractInlineCommentSuffix(rawLine) {
  const res = stripTomlLineComment(rawLine);
  if (!res?.ok || typeof res.text !== 'string' || res.text.length >= rawLine.length) return '';
  return rawLine.slice(res.text.length);
}

function stripTomlLineCommentSafe(line) {
  let delim = null;
  let single = null;
  for (let i = 0; i < line.length; i++) {
    if (delim) {
      if (delim === '"""' && line[i] === '\\') {
        i++;
        continue;
      }
      if (line.startsWith(delim, i)) {
        let run = 3;
        while (run < 5 && line[i + run] === delim[0]) run++;
        delim = null;
        i += run - 1;
        continue;
      }
      continue;
    }
    if (single) {
      if (single === '"' && line[i] === '\\') {
        i++;
        continue;
      }
      if (line[i] === single) single = null;
      continue;
    }
    const ch = line[i];
    if (ch === '#') return { text: line.slice(0, i), inMultiline: false };
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      delim = line[i] === '"' ? '"""' : "'''";
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") single = ch;
  }
  return { text: line, inMultiline: delim !== null };
}

function advanceTomlBracketDepth(text, currentDepth, initialDelim = null) {
  let depth = currentDepth;
  let delim = initialDelim === '"""' || initialDelim === "'''" ? initialDelim : null;
  let single = null;
  for (let i = 0; i < text.length; i++) {
    if (delim) {
      if (delim === '"""' && text[i] === '\\') {
        i++;
        continue;
      }
      if (text.startsWith(delim, i)) {
        let run = 3;
        while (run < 5 && text[i + run] === delim[0]) run++;
        delim = null;
        i += run - 1;
        continue;
      }
      continue;
    }
    if (single) {
      if (single === '"' && text[i] === '\\') {
        i++;
        continue;
      }
      if (text[i] === single) single = null;
      continue;
    }
    const ch = text[i];
    if (ch === '#') break;
    if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
      delim = ch === '"' ? '"""' : "'''";
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      single = ch;
      continue;
    }
    if (ch === '[' || ch === '{') depth++;
    else if ((ch === ']' || ch === '}') && depth > 0) depth--;
  }
  return depth;
}

function tomlKeyPathsOverlap(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0) return false;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function tomlKeyPathsEqual(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((s, idx) => s === b[idx]);
}

function makeTomlTableNode(kind) {
  return { kind, children: new Map(), items: null };
}

function applyTomlTableHeader(root, segs, isArrayTable) {
  let cur = root;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i];
    let next = cur.children.get(seg);
    if (!next) {
      next = makeTomlTableNode('implicit-table');
      cur.children.set(seg, next);
    } else if (next.kind === 'value') {
      return { ok: false, reason: 'TOML config redefines a scalar key as a table; edit manually' };
    } else if (next.kind === 'array-table') {
      next = next.items[next.items.length - 1];
    }
    cur = next;
  }
  const leaf = segs[segs.length - 1];
  const existing = cur.children.get(leaf);
  if (isArrayTable) {
    if (!existing) {
      const elem = makeTomlTableNode('explicit-table');
      cur.children.set(leaf, { kind: 'array-table', children: new Map(), items: [elem] });
      return { ok: true, table: elem };
    }
    if (existing.kind !== 'array-table') {
      return { ok: false, reason: 'TOML config has conflicting table and array-of-tables definitions; edit manually' };
    }
    const elem = makeTomlTableNode('explicit-table');
    existing.items.push(elem);
    return { ok: true, table: elem };
  }
  if (!existing) {
    const node = makeTomlTableNode('explicit-table');
    cur.children.set(leaf, node);
    return { ok: true, table: node };
  }
  if (existing.kind === 'implicit-table') {
    existing.kind = 'explicit-table';
    return { ok: true, table: existing };
  }
  return { ok: false, reason: 'TOML config contains duplicate or conflicting table definitions; edit manually' };
}

function applyTomlKeyAssignment(currentTable, segs) {
  let cur = currentTable;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i];
    let next = cur.children.get(seg);
    if (!next) {
      next = makeTomlTableNode('dotted-table');
      cur.children.set(seg, next);
    } else if (next.kind !== 'dotted-table' && next.kind !== 'implicit-table') {
      return { ok: false, reason: 'TOML config contains conflicting dotted key and table/value definitions; edit manually' };
    }
    cur = next;
  }
  const leaf = segs[segs.length - 1];
  if (cur.children.has(leaf)) {
    return { ok: false, reason: 'TOML config contains duplicate keys or conflicting definitions; edit manually' };
  }
  cur.children.set(leaf, { kind: 'value', children: new Map(), items: null });
  return { ok: true };
}

function skipTomlStringAt(text, startIdx) {
  if (text.startsWith('"""', startIdx) || text.startsWith("'''", startIdx)) {
    const delim = text.slice(startIdx, startIdx + 3);
    let i = startIdx + 3;
    while (i < text.length) {
      if (delim === '"""' && text[i] === '\\') {
        i += 2;
        continue;
      }
      if (text.startsWith(delim, i)) {
        let run = 3;
        while (run < 5 && text[i + run] === delim[0]) run++;
        return i + run;
      }
      i++;
    }
    return -1;
  }
  const quote = text[startIdx];
  let i = startIdx + 1;
  while (i < text.length) {
    if (quote === '"' && text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i++;
  }
  return -1;
}

function checkTomlInlineTableAt(text, openBraceIdx) {
  const tableNode = makeTomlTableNode('explicit-table');
  let i = openBraceIdx + 1;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length) return { ok: false, nextIdx: -1, reason: 'Unterminated TOML inline table; edit manually' };
    if (text[i] === '}') return { ok: true, nextIdx: i + 1 };

    // Read inline key up to '=' outside quotes.
    const keyStart = i;
    let eqIdx = -1;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"' || ch === "'") {
        const next = skipTomlStringAt(text, i);
        if (next < 0) return { ok: false, nextIdx: -1, reason: 'Unterminated string in TOML inline table; edit manually' };
        i = next;
        continue;
      }
      if (ch === '=') {
        eqIdx = i;
        break;
      }
      if (ch === '}' || ch === ',' || ch === '\n' || ch === '\r') break;
      i++;
    }
    if (eqIdx < 0) return { ok: false, nextIdx: -1, reason: 'Invalid entry inside TOML inline table; edit manually' };
    const segs = decodeTomlKeySegments(text.slice(keyStart, eqIdx));
    if (!segs || segs.length === 0) {
      return { ok: false, nextIdx: -1, reason: 'Unsupported key inside TOML inline table; edit manually' };
    }
    const assignRes = applyTomlKeyAssignment(tableNode, segs);
    if (!assignRes.ok) {
      return { ok: false, nextIdx: -1, reason: 'TOML inline table contains duplicate or conflicting keys; edit manually' };
    }

    // Advance past inline value, recursively validating nested inline tables/arrays.
    i = eqIdx + 1;
    let arrDepth = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"' || ch === "'") {
        const next = skipTomlStringAt(text, i);
        if (next < 0) return { ok: false, nextIdx: -1, reason: 'Unterminated string in TOML inline table; edit manually' };
        i = next;
        continue;
      }
      if (ch === '{') {
        const nested = checkTomlInlineTableAt(text, i);
        if (!nested.ok) return nested;
        i = nested.nextIdx;
        continue;
      }
      if (ch === '[') {
        arrDepth++;
        i++;
        continue;
      }
      if (ch === ']') {
        if (arrDepth <= 0) return { ok: false, nextIdx: -1, reason: 'Unbalanced bracket in TOML inline table; edit manually' };
        arrDepth--;
        i++;
        continue;
      }
      if (arrDepth > 0 && ch === '#') {
        const nl = text.indexOf('\n', i);
        if (nl < 0) return { ok: false, nextIdx: -1, reason: 'Unterminated TOML inline table; edit manually' };
        i = nl + 1;
        continue;
      }
      if (arrDepth === 0 && (ch === ',' || ch === '}')) break;
      i++;
    }
    if (i >= text.length) return { ok: false, nextIdx: -1, reason: 'Unterminated TOML inline table; edit manually' };
    if (text[i] === ',') {
      i++;
      continue;
    }
    if (text[i] === '}') return { ok: true, nextIdx: i + 1 };
  }
  return { ok: false, nextIdx: -1, reason: 'Unterminated TOML inline table; edit manually' };
}

function checkTomlValueInlineTables(valText) {
  if (!valText || !valText.includes('{')) return { ok: true };
  let i = 0;
  while (i < valText.length) {
    const ch = valText[i];
    if (ch === '"' || ch === "'") {
      const next = skipTomlStringAt(valText, i);
      if (next < 0) return { ok: false, reason: 'Unterminated string in TOML value; edit manually' };
      i = next;
      continue;
    }
    if (ch === '#') {
      const nl = valText.indexOf('\n', i);
      if (nl < 0) break;
      i = nl + 1;
      continue;
    }
    if (ch === '{') {
      const res = checkTomlInlineTableAt(valText, i);
      if (!res.ok) return { ok: false, reason: res.reason };
      i = res.nextIdx;
      continue;
    }
    i++;
  }
  return { ok: true };
}

function checkTomlDocumentConflicts(lines) {
  const root = makeTomlTableNode('explicit-table');
  let currentTable = root;
  let multilineDelim = null;
  let bracketDepth = 0;
  let pendingValText = '';

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (multilineDelim) {
      if (bracketDepth > 0) {
        pendingValText += '\n' + rawLine;
        bracketDepth = advanceTomlBracketDepth(rawLine, bracketDepth, multilineDelim);
        if (bracketDepth === 0) {
          const inlineRes = checkTomlValueInlineTables(pendingValText);
          pendingValText = '';
          if (!inlineRes.ok) return inlineRes;
        }
      }
      multilineDelim = advanceTomlMultilineState(rawLine, multilineDelim);
      continue;
    }
    const openedMultiline = advanceTomlMultilineState(rawLine, null);
    const { text: strippedText } = stripTomlLineCommentSafe(rawLine);
    const clean = strippedText.trim();
    const depthBefore = bracketDepth;
    bracketDepth = advanceTomlBracketDepth(strippedText, bracketDepth);
    if (depthBefore > 0) {
      pendingValText += '\n' + strippedText;
      if (bracketDepth === 0 && !openedMultiline) {
        const inlineRes = checkTomlValueInlineTables(pendingValText);
        pendingValText = '';
        if (!inlineRes.ok) return inlineRes;
      }
      if (openedMultiline) multilineDelim = openedMultiline;
      continue;
    }
    if (!clean) {
      if (openedMultiline) multilineDelim = openedMultiline;
      continue;
    }

    if (clean.startsWith('[')) {
      const isArrayTable = clean.startsWith('[[') && clean.endsWith(']]');
      const inner = isArrayTable ? clean.slice(2, -2).trim() : clean.endsWith(']') ? clean.slice(1, -1).trim() : '';
      const segs = decodeTomlKeySegments(inner);
      if (!segs || segs.length === 0) {
        return { ok: false, reason: 'TOML table header contains unsupported key syntax; edit manually' };
      }
      const res = applyTomlTableHeader(root, segs, isArrayTable);
      if (!res.ok) return { ok: false, reason: res.reason };
      currentTable = res.table;
    } else {
      const assign = splitTomlAssignment(clean);
      if (assign) {
        const segs = decodeTomlKeySegments(assign.keyPart);
        if (!segs || segs.length === 0) {
          return { ok: false, reason: 'TOML config contains an unsupported escaped key; edit manually' };
        }
        const res = applyTomlKeyAssignment(currentTable, segs);
        if (!res.ok) return { ok: false, reason: res.reason };
        if (bracketDepth > 0) {
          pendingValText = assign.valPart;
        } else if (!openedMultiline) {
          const inlineRes = checkTomlValueInlineTables(assign.valPart);
          if (!inlineRes.ok) return inlineRes;
        }
      }
    }
    if (openedMultiline) multilineDelim = openedMultiline;
  }
  return { ok: true };
}

/**
 * Scan a TOML document for a target scalar key (top-level when `section` is null,
 * or inside `[section]` when `section` is a string).
 * Validates syntax and document-wide key/table uniqueness first.
 *
 * @param {string | null | undefined} rawText
 * @param {{ section?: string | null, key: string }} target
 * @returns {{ ok: true, found: boolean, value: unknown, lineIdx: number, firstTableLine: number, sectionHeaderLine: number, sectionEndLine: number } | { ok: false, code: string, reason: string }}
 */
export function inspectTomlScalarKey(rawText, { section = null, key }) {
  if (typeof rawText !== 'string') {
    return { ok: false, code: 'missing', reason: 'Config file does not exist yet' };
  }
  const body = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  const syntax = validateTomlSyntax(body);
  if (!syntax.valid) {
    return {
      ok: false,
      code: 'invalid-toml',
      reason: `Config file is not valid TOML (line ${syntax.errorLine || 1}: ${syntax.errorMessage || 'syntax error'})`,
    };
  }

  const lines = body.split(/\r\n|\n/);
  const docCheck = checkTomlDocumentConflicts(lines);
  if (!docCheck.ok) {
    return { ok: false, code: 'invalid-toml', reason: docCheck.reason };
  }

  const targetSection = typeof section === 'string' && section.trim() ? section.trim() : null;
  const targetSectionSegs = targetSection ? decodeTomlKeySegments(targetSection) : [];
  if (targetSection && !targetSectionSegs) {
    return { ok: false, code: 'invalid-toml', reason: 'Invalid target TOML section path' };
  }
  const targetFullPath = [...(targetSectionSegs || []), key];
  /** @type {string[] | null} */
  let currentSectionSegs = [];
  let multilineDelim = null;
  let bracketDepth = 0;
  let firstTableLine = -1;
  let sectionHeaderLine = -1;
  let sectionEndLine = lines.length;
  /** @type {string | null} */
  let conflictReason = null;
  /** @type {Array<{ lineIdx: number, rawLine: string, valPart: string, parsed: { ok: boolean, value: unknown } }>} */
  const matches = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (multilineDelim) {
      if (bracketDepth > 0) bracketDepth = advanceTomlBracketDepth(rawLine, bracketDepth, multilineDelim);
      multilineDelim = advanceTomlMultilineState(rawLine, multilineDelim);
      continue;
    }
    const openedMultiline = advanceTomlMultilineState(rawLine, null);
    const { text: strippedText } = stripTomlLineCommentSafe(rawLine);
    const clean = strippedText.trim();
    const depthBefore = bracketDepth;
    bracketDepth = advanceTomlBracketDepth(strippedText, bracketDepth);
    if (!clean) {
      if (openedMultiline) multilineDelim = openedMultiline;
      continue;
    }

    if (depthBefore === 0 && clean.startsWith('[')) {
      if (firstTableLine === -1) firstTableLine = i;
      if (sectionHeaderLine !== -1 && sectionEndLine === lines.length) {
        sectionEndLine = i;
      }
      const isArrayTable = clean.startsWith('[[') && clean.endsWith(']]');
      const inner = isArrayTable ? clean.slice(2, -2).trim() : clean.endsWith(']') ? clean.slice(1, -1).trim() : '';
      const segs = decodeTomlKeySegments(inner);
      if (!segs) {
        conflictReason = 'TOML table header contains unsupported key syntax; edit manually';
      } else if (tomlKeyPathsOverlap(segs, targetFullPath) && (segs.length >= targetFullPath.length || isArrayTable)) {
        conflictReason = `Existing "${key}" is defined as a TOML table; edit manually`;
      }
      currentSectionSegs = !isArrayTable && segs ? segs : null;
      if (targetSection && currentSectionSegs && tomlKeyPathsEqual(currentSectionSegs, targetSectionSegs) && sectionHeaderLine === -1) {
        sectionHeaderLine = i;
      }
      if (openedMultiline) multilineDelim = openedMultiline;
      continue;
    }

    if (depthBefore === 0) {
      const assign = splitTomlAssignment(clean);
      if (assign && currentSectionSegs !== null) {
        const segs = decodeTomlKeySegments(assign.keyPart);
        if (!segs) {
          conflictReason = 'TOML config contains an unsupported escaped key; edit manually';
        } else if (segs.length > 0) {
          const fullPath = [...currentSectionSegs, ...segs];
          if (tomlKeyPathsEqual(fullPath, targetFullPath)) {
            const directMatch = segs.length === 1 && tomlKeyPathsEqual(currentSectionSegs, targetSectionSegs);
            const parsedVal =
              directMatch && !openedMultiline && bracketDepth === 0
                ? parseSimpleTomlScalar(assign.valPart)
                : { ok: false, value: undefined };
            matches.push({ lineIdx: i, rawLine, valPart: assign.valPart, parsed: parsedVal });
          } else if (tomlKeyPathsOverlap(fullPath, targetFullPath)) {
            conflictReason = `Existing "${key}" conflicts with a dotted TOML key; edit manually`;
          }
        }
      }
    }
    if (openedMultiline) multilineDelim = openedMultiline;
  }

  if (conflictReason) {
    return { ok: false, code: 'complex-toml-value', reason: conflictReason };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      code: 'ambiguous-toml',
      reason: `Duplicate "${key}" entries found in TOML config; edit manually`,
    };
  }
  const match = matches[0] || null;
  if (match && !match.parsed.ok) {
    return {
      ok: false,
      code: 'complex-toml-value',
      reason: `Existing "${key}" value uses a complex or multiline TOML format; edit manually`,
    };
  }
  return {
    ok: true,
    found: Boolean(match),
    value: match ? match.parsed.value : undefined,
    lineIdx: match ? match.lineIdx : -1,
    firstTableLine,
    sectionHeaderLine,
    sectionEndLine,
  };
}

function maskInlineTableValuesAt(text, openBraceIdx) {
  let out = '{';
  let i = openBraceIdx + 1;
  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i])) out += text[i++];
    if (i >= text.length) return { text: out, nextIdx: i };
    if (text[i] === '}') return { text: out + '}', nextIdx: i + 1 };

    // Copy key up to '=' outside quotes.
    let foundEq = false;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"' || ch === "'") {
        const next = skipTomlStringAt(text, i);
        if (next < 0) return { text: out + text.slice(i), nextIdx: text.length };
        out += text.slice(i, next);
        i = next;
        continue;
      }
      out += ch;
      i++;
      if (ch === '=') {
        foundEq = true;
        break;
      }
      if (ch === '}') return { text: out, nextIdx: i };
    }
    if (!foundEq) continue;

    // Mask string literals and bare non-boolean scalar values (e.g. numeric PINs)
    // inside the inline value while preserving structural separators and booleans.
    let arrDepth = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"' || ch === "'") {
        const next = skipTomlStringAt(text, i);
        if (next < 0) return { text: out + '"[REDACTED]"', nextIdx: text.length };
        out += '"[REDACTED]"';
        i = next;
        continue;
      }
      if (ch === '{') {
        const nested = maskInlineTableValuesAt(text, i);
        out += nested.text;
        i = nested.nextIdx;
        continue;
      }
      if (ch === '[') {
        arrDepth++;
        out += ch;
        i++;
        continue;
      }
      if (ch === ']') {
        if (arrDepth > 0) arrDepth--;
        out += ch;
        i++;
        continue;
      }
      if (ch === '#') {
        const nl = text.indexOf('\n', i);
        if (nl < 0) return { text: out + text.slice(i), nextIdx: text.length };
        out += text.slice(i, nl + 1);
        i = nl + 1;
        continue;
      }
      if (arrDepth === 0 && (ch === ',' || ch === '}')) {
        out += ch;
        i++;
        if (ch === '}') return { text: out, nextIdx: i };
        break;
      }
      if (ch === ',' || /\s/.test(ch)) {
        out += ch;
        i++;
        continue;
      }
      const tokStart = i;
      while (i < text.length && !/[\s,\]{}["'#]/.test(text[i])) i++;
      if (i === tokStart) {
        out += text[i++];
        continue;
      }
      const tok = text.slice(tokStart, i);
      out += tok === 'true' || tok === 'false' ? tok : '"[REDACTED]"';
    }
  }
  return { text: out, nextIdx: i };
}

/**
 * Redact all string values inside TOML inline tables `{ ... }` before diffing so
 * opaque credentials nested inside inline `env = { ... }` tables never leak in context lines.
 * @param {string} rawText
 * @returns {string}
 */
export function maskTomlInlineTableStrings(rawText) {
  const src = String(rawText ?? '');
  if (!src.includes('{')) return src;
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '#') {
      const nl = src.indexOf('\n', i);
      if (nl < 0) {
        out += src.slice(i);
        break;
      }
      out += src.slice(i, nl + 1);
      i = nl + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const next = skipTomlStringAt(src, i);
      if (next < 0) {
        out += src.slice(i);
        break;
      }
      out += src.slice(i, next);
      i = next;
      continue;
    }
    if (ch === '{') {
      const masked = maskInlineTableValuesAt(src, i);
      out += masked.text;
      i = masked.nextIdx;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Patch a TOML scalar key in-place while preserving unrelated keys, sections, and comments.
 *
 * @param {string} rawText
 * @param {{ section?: string | null, key: string }} target
 * @param {string | number | boolean} nextValue
 * @returns {{ ok: true, afterContent: string, changed: boolean } | { ok: false, code: string, reason: string }}
 */
export function patchTomlScalarConfig(rawText, { section = null, key }, nextValue) {
  const formattedVal = formatTomlScalar(nextValue);
  if (formattedVal === null) {
    return { ok: false, code: 'unsupported-value', reason: 'Unsupported TOML value type' };
  }
  const hasBom = typeof rawText === 'string' && rawText.startsWith('\uFEFF');
  const body = hasBom ? rawText.slice(1) : rawText;
  const info = inspectTomlScalarKey(body, { section, key });
  if (info.ok === false) return { ok: false, code: info.code, reason: info.reason };
  if (info.found && info.value === nextValue) {
    return { ok: true, afterContent: rawText, changed: false };
  }

  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const hadTrailingNewline = body.length === 0 || body.endsWith('\n');
  const lines = body.split(/\r\n|\n/);
  if (hadTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const assignmentLine = `${key} = ${formattedVal}`;
  if (info.found && info.lineIdx >= 0) {
    const orig = lines[info.lineIdx];
    const leadWs = /^([ \t]*)/.exec(orig)?.[1] || '';
    const comment = extractInlineCommentSuffix(orig);
    lines[info.lineIdx] = comment ? `${leadWs}${assignmentLine} ${comment.trimStart()}` : `${leadWs}${assignmentLine}`;
  } else if (!section) {
    // Insert top-level key before the first [table] header so it stays in root scope.
    let insertAt = info.firstTableLine >= 0 ? info.firstTableLine : lines.length;
    while (insertAt > 0 && lines[insertAt - 1].trim() === '') insertAt--;
    lines.splice(insertAt, 0, assignmentLine);
  } else if (info.sectionHeaderLine >= 0) {
    let insertAt = Math.min(info.sectionEndLine, lines.length);
    while (insertAt > info.sectionHeaderLine + 1 && lines[insertAt - 1].trim() === '') insertAt--;
    lines.splice(insertAt, 0, assignmentLine);
  } else {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(`[${section}]`, assignmentLine);
  }

  const patchedBody = lines.join(eol) + (hadTrailingNewline ? eol : '');
  const fullPatched = (hasBom ? '\uFEFF' : '') + patchedBody;
  if (Buffer.byteLength(fullPatched, 'utf8') > 512 * 1024) {
    return { ok: false, code: 'output-too-large', reason: 'Patched TOML exceeds safe config size limit; apply manually' };
  }
  const recheck = validateTomlSyntax(patchedBody);
  if (!recheck.valid) {
    return { ok: false, code: 'verify-failed', reason: 'Generated TOML failed syntax validation' };
  }
  const verifyKey = inspectTomlScalarKey(patchedBody, { section, key });
  if (verifyKey.ok === false || !verifyKey.found || verifyKey.value !== nextValue) {
    return { ok: false, code: 'verify-failed', reason: 'Patched TOML did not produce the expected key value' };
  }
  return { ok: true, afterContent: fullPatched, changed: true };
}

// Read and rewrite only the statusline fragment of each harness's native config (#667).
// Every writer edits the smallest region it can, refuses layouts it cannot edit safely
// (JSONC comments, inline TOML tables, YAML flow mappings), and validates its output.

import { jsoncHasComments, parseJsoncSafe } from '../parsers/jsonc.js';
import {
  formatTomlString,
  parseTomlHeaderLine,
  parseTomlKeySegments,
  stripTomlTrailingComment,
} from '../parsers/toml.js';
import { findYamlBlockEnd, parseYamlFlowArray, stripYamlScalar } from '../parsers/yaml.js';
import { validateTomlSyntax } from '../doctor/toml.js';
import { validateYamlSyntax } from '../doctor/yaml.js';

export { jsoncHasComments as jsonHasComments };

/**
 * Parse a JSON (or JSONC, read-only) settings document. Empty text is an empty object.
 *
 * @param {string | null} text
 * @returns {{ ok: boolean, obj?: Record<string, any>, hasComments?: boolean, error?: string }}
 */
export function parseJsonSettings(text) {
  const src = String(text ?? '').replace(/^﻿/, '');
  if (!src.trim()) return { ok: true, obj: {}, hasComments: false };
  const hasComments = jsoncHasComments(src);
  let obj = null;
  if (hasComments) {
    obj = parseJsoncSafe(src);
    if (obj === null) return { ok: false, error: 'not valid JSON' };
  } else {
    try {
      obj = JSON.parse(src);
    } catch {
      return { ok: false, error: 'not valid JSON' };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'top-level value is not an object' };
  return { ok: true, obj, hasComments };
}

/**
 * @param {Record<string, any>} obj
 * @param {string[]} keyPath
 * @returns {any}
 */
export function getJsonPath(obj, keyPath) {
  let cur = obj;
  for (const k of keyPath) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, k)) return undefined;
    cur = cur[k];
  }
  return cur;
}

function detectJsonIndent(text) {
  const m = /\n([ \t]+)"/.exec(String(text || ''));
  if (!m) return 2;
  return m[1].includes('\t') ? '\t' : Math.min(8, m[1].length);
}

/**
 * Set `keyPath` to `value` and re-serialize. Refuses JSONC (comments would be lost) and
 * non-object intermediate values.
 *
 * @param {string | null} text
 * @param {string[]} keyPath
 * @param {any} value
 * @returns {{ ok: boolean, content?: string, code?: string, error?: string }}
 */
export function setJsonPath(text, keyPath, value) {
  const parsed = parseJsonSettings(text);
  if (!parsed.ok) return { ok: false, code: 'PARSE_ERROR', error: `Cannot update: ${parsed.error}.` };
  if (parsed.hasComments) {
    return { ok: false, code: 'UNSUPPORTED_LAYOUT', error: 'File has JSONC comments that a rewrite would drop; edit the statusline by hand.' };
  }
  const root = parsed.obj;
  let cur = root;
  for (let i = 0; i < keyPath.length - 1; i++) {
    const k = keyPath[i];
    if (cur[k] === undefined) cur[k] = {};
    if (!cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) {
      return { ok: false, code: 'UNSUPPORTED_LAYOUT', error: `\`${keyPath.slice(0, i + 1).join('.')}\` is not an object.` };
    }
    cur = cur[k];
  }
  cur[keyPath[keyPath.length - 1]] = value;
  return { ok: true, content: `${JSON.stringify(root, null, detectJsonIndent(text))}\n` };
}

// ── TOML (Codex `[tui] status_line`) ─────────────────────────────────────────

/**
 * Find the end of a TOML array value that opens at `lines[idx][col] === '['`.
 * @returns {{ items: string[], endIdx: number, endCol: number } | null}
 */
function scanTomlArray(lines, idx, col) {
  /** @type {string[]} */
  const items = [];
  let depth = 0;
  for (let li = idx; li < lines.length; li++) {
    const line = lines[li];
    for (let ci = li === idx ? col : 0; ci < line.length; ci++) {
      const ch = line[ci];
      if (ch === '#') break;
      if (ch === '"' || ch === "'") {
        let j = ci + 1;
        let val = '';
        while (j < line.length && line[j] !== ch) {
          if (ch === '"' && line[j] === '\\' && j + 1 < line.length) {
            val += line[j + 1];
            j += 2;
            continue;
          }
          val += line[j++];
        }
        if (j >= line.length) return null;
        if (depth === 1) items.push(val);
        ci = j;
        continue;
      }
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) return { items, endIdx: li, endCol: ci };
      }
    }
  }
  return null;
}

function parseTomlHeader(line) {
  const parsed = parseTomlHeaderLine(line);
  return parsed ? { segs: parsed.segments, isArray: parsed.isArrayTable } : null;
}

function advanceTomlBracketDepth(line, depth, currentDelim) {
  let d = depth;
  let delim = currentDelim === '"""' || currentDelim === "'''" ? currentDelim : null;
  let inSingle = null;
  for (let i = 0; i < line.length; i++) {
    if (delim) {
      if (delim === '"""' && line[i] === '\\') { i++; continue; }
      if (line.startsWith(delim, i)) {
        let run = 3;
        while (run < 5 && line[i + run] === delim[0]) run++;
        delim = null;
        i += run - 1;
      }
      continue;
    }
    if (inSingle) {
      if (inSingle === '"' && line[i] === '\\') { i++; continue; }
      if (line[i] === inSingle) inSingle = null;
      continue;
    }
    const ch = line[i];
    if (ch === '#') break;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      delim = line[i] === '"' ? '"""' : "'''";
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") { inSingle = ch; continue; }
    if (ch === '[') d++;
    else if (ch === ']' && d > 0) d--;
  }
  return { depth: d, delim };
}

/**
 * Locate `tui.status_line` (and `tui.status_line_provider`) in a Codex config.toml.
 *
 * @param {string} text
 */
export function inspectCodexTomlStatusline(text) {
  const lines = String(text ?? '').replace(/^﻿/, '').split('\n');
  /** @type {string[]} */
  let table = [];
  let multi = null;
  let bracketDepth = 0;
  /** @type {any} */
  const out = {
    statusLine: null,
    provider: null,
    tuiHeaderIdx: -1,
    rootTuiDottedIdx: -1,
    inlineTui: false,
    firstHeaderIdx: -1,
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (multi || bracketDepth > 0) {
      const next = advanceTomlBracketDepth(line, bracketDepth, multi);
      bracketDepth = next.depth;
      multi = next.delim;
      continue;
    }
    const clean = stripTomlTrailingComment(line).trim();
    if (!clean) continue;
    if (clean.startsWith('[')) {
      const h = parseTomlHeader(line);
      if (h) {
        table = h.isArray ? ['\0array'] : h.segs;
        if (out.firstHeaderIdx < 0) out.firstHeaderIdx = i;
        if (!h.isArray && h.segs.length === 1 && h.segs[0] === 'tui') out.tuiHeaderIdx = i;
        if (!h.isArray && h.segs.length === 2 && h.segs[0] === 'tui' && h.segs[1] === 'status_line_provider') {
          out.provider = out.provider || { kind: 'table', server: null, tool: null };
        }
      }
      continue;
    }
    const eq = clean.indexOf('=');
    if (eq <= 0) {
      const next = advanceTomlBracketDepth(line, bracketDepth, multi);
      bracketDepth = next.depth;
      multi = next.delim;
      continue;
    }
    const keySegs = parseTomlKeySegments(clean.slice(0, eq));
    const full = keySegs ? [...table, ...keySegs] : null;
    const rhsStart = line.indexOf('=') + 1;
    const rhs = line.slice(rhsStart).trim();
    if (full && table.length === 0 && keySegs[0] === 'tui') {
      if (keySegs.length === 1) out.inlineTui = true;
      else if (out.rootTuiDottedIdx < 0) out.rootTuiDottedIdx = i;
    }
    if (full && full.length === 2 && full[0] === 'tui' && full[1] === 'status_line') {
      const col = line.indexOf('[', rhsStart);
      const arr = rhs.startsWith('[') && col >= 0 ? scanTomlArray(lines, i, col) : null;
      out.statusLine = arr
        ? { ok: true, items: arr.items, startIdx: i, endIdx: arr.endIdx, endCol: arr.endCol }
        : { ok: false, items: [], startIdx: i, endIdx: i, endCol: line.length };
      if (arr) i = arr.endIdx;
      continue;
    }
    if (full && full[0] === 'tui' && full[1] === 'status_line_provider') {
      const p = out.provider || { kind: 'value', server: null, tool: null };
      if (full.length === 2) {
        const str = /^"([^"]*)"|^'([^']*)'/.exec(rhs);
        if (str) p.value = str[1] ?? str[2];
        const server = /server\s*=\s*["']([^"']+)["']/.exec(rhs);
        const tool = /tool\s*=\s*["']([^"']+)["']/.exec(rhs);
        if (server) p.server = server[1];
        if (tool) p.tool = tool[1];
      } else if (full.length === 3 && (full[2] === 'server' || full[2] === 'tool')) {
        const str = /^"([^"]*)"|^'([^']*)'/.exec(rhs);
        if (str) p[full[2]] = str[1] ?? str[2];
      }
      out.provider = p;
    }
    const next = advanceTomlBracketDepth(line.slice(rhsStart), bracketDepth, multi);
    bracketDepth = next.depth;
    multi = next.delim;
  }
  return out;
}

const tomlString = (s) => formatTomlString(s);

/**
 * Set `[tui] status_line` in a Codex config.toml, editing only that key.
 *
 * @param {string | null} text
 * @param {string[]} items
 * @returns {{ ok: boolean, content?: string, code?: string, error?: string }}
 */
export function setCodexTomlStatusline(text, items) {
  const src = String(text ?? '').replace(/^﻿/, '');
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split('\n').map((l) => l.replace(/\r$/, ''));
  const info = inspectCodexTomlStatusline(src);
  const arrayText = `[${items.map(tomlString).join(', ')}]`;
  if (info.inlineTui) {
    return { ok: false, code: 'UNSUPPORTED_LAYOUT', error: '`tui` is an inline table; edit `status_line` by hand.' };
  }
  if (info.statusLine && !info.statusLine.ok) {
    return { ok: false, code: 'UNSUPPORTED_LAYOUT', error: '`tui.status_line` is not a string array; edit it by hand.' };
  }
  if (info.statusLine) {
    const { startIdx, endIdx, endCol } = info.statusLine;
    const first = lines[startIdx];
    const prefix = first.slice(0, first.indexOf('=') + 1);
    const tail = lines[endIdx].slice(endCol + 1);
    lines.splice(startIdx, endIdx - startIdx + 1, `${prefix} ${arrayText}${tail}`);
  } else if (info.tuiHeaderIdx >= 0) {
    lines.splice(info.tuiHeaderIdx + 1, 0, `status_line = ${arrayText}`);
  } else if (info.rootTuiDottedIdx >= 0) {
    lines.splice(info.rootTuiDottedIdx + 1, 0, `tui.status_line = ${arrayText}`);
  } else {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    if (lines.length > 0) lines.push('');
    lines.push('[tui]', `status_line = ${arrayText}`, '');
  }
  let content = lines.join(eol);
  if (!content.endsWith(eol)) content += eol;
  const check = validateTomlSyntax(content);
  if (!check.valid) {
    return { ok: false, code: 'VALIDATION_FAILED', error: `Refused: the updated config.toml would not parse (${check.errorMessage}).` };
  }
  return { ok: true, content };
}

// ── YAML (Hermes `display.status_bar.fields`) ────────────────────────────────

const indentOf = (line) => line.length - line.trimStart().length;
const isBlankOrComment = (line) => {
  const t = line.trim();
  return !t || t.startsWith('#');
};

const blockEnd = findYamlBlockEnd;

/** Find `key:` as a direct child of the block [from, to) at exactly `indent`. */
function findYamlKey(lines, from, to, indent, key) {
  const re = new RegExp(`^ {${indent}}${key}:(?:\\s|$)`);
  for (let i = from; i < to; i++) {
    if (re.test(lines[i])) return i;
  }
  return -1;
}

function childIndent(lines, idx, end) {
  for (let i = idx + 1; i < end; i++) {
    if (!isBlankOrComment(lines[i])) return indentOf(lines[i]);
  }
  return -1;
}

function yamlInlineValue(line) {
  const colon = line.indexOf(':');
  return line.slice(colon + 1).replace(/\s+#.*$/, '').trim();
}

function parseYamlFlowList(value) {
  if (!value.startsWith('[') || !value.endsWith(']')) return null;
  return parseYamlFlowArray(value);
}

/**
 * Locate `display.status_bar.fields` (and `display.show_cost`) in a Hermes config.yaml.
 *
 * @param {string} text
 */
export function inspectHermesYamlStatusline(text) {
  const lines = String(text ?? '').replace(/^﻿/, '').split('\n').map((l) => l.replace(/\r$/, ''));
  /** @type {any} */
  const out = { displayIdx: -1, statusBarIdx: -1, fields: null, fieldsStart: -1, fieldsEnd: -1, unsupported: null, showCost: null };
  const displayIdx = findYamlKey(lines, 0, lines.length, 0, 'display');
  if (displayIdx < 0) return out;
  out.displayIdx = displayIdx;
  if (yamlInlineValue(lines[displayIdx])) {
    out.unsupported = '`display` is not a block mapping';
    return out;
  }
  const dEnd = blockEnd(lines, displayIdx);
  const dIndent = childIndent(lines, displayIdx, dEnd);
  if (dIndent < 0) return out;
  const costIdx = findYamlKey(lines, displayIdx + 1, dEnd, dIndent, 'show_cost');
  if (costIdx >= 0) out.showCost = /^true$/i.test(yamlInlineValue(lines[costIdx]));
  const sbIdx = findYamlKey(lines, displayIdx + 1, dEnd, dIndent, 'status_bar');
  if (sbIdx < 0) return out;
  out.statusBarIdx = sbIdx;
  if (yamlInlineValue(lines[sbIdx])) {
    out.unsupported = '`display.status_bar` is not a block mapping';
    return out;
  }
  const sEnd = blockEnd(lines, sbIdx);
  const sIndent = childIndent(lines, sbIdx, sEnd);
  if (sIndent < 0) return out;
  const fIdx = findYamlKey(lines, sbIdx + 1, sEnd, sIndent, 'fields');
  if (fIdx < 0) return out;
  const inline = yamlInlineValue(lines[fIdx]);
  if (inline) {
    const list = parseYamlFlowList(inline);
    if (!list) {
      out.unsupported = '`display.status_bar.fields` is not a single-line list';
      return out;
    }
    out.fields = list;
    out.fieldsStart = fIdx;
    out.fieldsEnd = fIdx + 1;
    return out;
  }
  // Block sequence: `- item` lines at indent >= the key's indent.
  const items = [];
  let end = fIdx + 1;
  for (let i = fIdx + 1; i < lines.length; i++) {
    if (isBlankOrComment(lines[i])) continue;
    const m = /^(\s*)-\s+(.*)$/.exec(lines[i]);
    if (!m || m[1].length < sIndent) break;
    const v = stripYamlScalar(m[2]);
    if (v) items.push(v);
    end = i + 1;
  }
  out.fields = items;
  out.fieldsStart = fIdx;
  out.fieldsEnd = end;
  return out;
}

/**
 * Set `display.status_bar.fields` in a Hermes config.yaml, editing only that key.
 *
 * @param {string | null} text
 * @param {string[]} fields
 * @returns {{ ok: boolean, content?: string, code?: string, error?: string }}
 */
export function setHermesYamlStatusline(text, fields) {
  const src = String(text ?? '').replace(/^﻿/, '');
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split('\n').map((l) => l.replace(/\r$/, ''));
  if (lines.length === 1 && lines[0] === '') lines.pop();
  const info = inspectHermesYamlStatusline(src);
  if (info.unsupported) {
    return { ok: false, code: 'UNSUPPORTED_LAYOUT', error: `${info.unsupported}; edit it by hand.` };
  }
  const flow = `[${fields.map((f) => JSON.stringify(f)).join(', ')}]`;
  if (info.fieldsStart >= 0) {
    const keyLine = lines[info.fieldsStart];
    lines.splice(info.fieldsStart, info.fieldsEnd - info.fieldsStart, `${' '.repeat(indentOf(keyLine))}fields: ${flow}`);
  } else if (info.statusBarIdx >= 0) {
    const sEnd = blockEnd(lines, info.statusBarIdx);
    const parentIndent = indentOf(lines[info.statusBarIdx]);
    const ci = childIndent(lines, info.statusBarIdx, sEnd);
    const indent = ci > parentIndent ? ci : parentIndent + 2;
    lines.splice(info.statusBarIdx + 1, 0, `${' '.repeat(indent)}fields: ${flow}`);
  } else if (info.displayIdx >= 0) {
    const dEnd = blockEnd(lines, info.displayIdx);
    const ci = childIndent(lines, info.displayIdx, dEnd);
    const indent = ci > 0 ? ci : 2;
    lines.splice(info.displayIdx + 1, 0, `${' '.repeat(indent)}status_bar:`, `${' '.repeat(indent * 2)}fields: ${flow}`);
  } else {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    lines.push('display:', '  status_bar:', `    fields: ${flow}`);
  }
  let content = lines.join(eol);
  if (!content.endsWith(eol)) content += eol;
  const check = validateYamlSyntax(content);
  if (!check.valid) {
    return { ok: false, code: 'VALIDATION_FAILED', error: `Refused: the updated config.yaml would not parse (${check.errorMessage}).` };
  }
  const verify = inspectHermesYamlStatusline(content);
  if (!verify.fields || verify.fields.join('\0') !== fields.join('\0')) {
    return { ok: false, code: 'VALIDATION_FAILED', error: 'Refused: could not place `display.status_bar.fields` safely; edit it by hand.' };
  }
  return { ok: true, content };
}

// JSON, JSONC, and TOML syntax validation and MCP server extraction for repository configs.

import { openCodeServers } from '../opencode-mcp.js';
import {
  advanceTomlMultilineState,
  parseTomlKeySegments,
  parseTomlStringArray,
  parseTomlStringValue,
  stripJsoncComments,
} from '../ecosystem/shared.js';

/**
 * Compute 1-based line number from a character offset inside `text`.
 *
 * @param {string} text
 * @param {number} offset
 * @returns {number}
 */
function lineNumberAtOffset(text, offset) {
  const safeOff = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  for (let i = 0; i < safeOff; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

/**
 * Map raw V8 `JSON.parse` exceptions to allowlisted generic syntax categories so no input excerpt
 * (which could contain an unquoted credential) can ever appear in diagnostics.
 *
 * @param {unknown} err
 * @param {string} text
 * @returns {{ errorLine: number, errorMessage: string }}
 */
function sanitizeJsonParseError(err, text) {
  const rawMsg = String(/** @type {any} */ (err)?.message || '');
  const lineMatch = /line\s+(\d+)/i.exec(rawMsg);
  const posMatch = /position\s+(\d+)/i.exec(rawMsg);
  const errorLine = lineMatch
    ? Number.parseInt(lineMatch[1], 10)
    : posMatch
      ? lineNumberAtOffset(text, Number.parseInt(posMatch[1], 10))
      : 1;

  let errorMessage = 'Invalid JSON syntax';
  if (/Unexpected end of JSON/i.test(rawMsg)) {
    errorMessage = 'Unexpected end of JSON input';
  } else if (/Expected property name or '\}'/i.test(rawMsg) || /trailing comma/i.test(rawMsg)) {
    errorMessage = 'Trailing comma or missing property name';
  } else if (/Expected double-quoted property name/i.test(rawMsg)) {
    errorMessage = 'Expected double-quoted property name';
  } else if (/Expected ',' or '\}'/i.test(rawMsg) || /Expected ',' or '\]'/i.test(rawMsg)) {
    errorMessage = 'Missing comma or closing delimiter';
  } else if (/Unterminated string/i.test(rawMsg)) {
    errorMessage = 'Unterminated string literal';
  } else if (/Bad control character/i.test(rawMsg)) {
    errorMessage = 'Invalid unescaped control character in string';
  } else if (/Bad escaped character/i.test(rawMsg)) {
    errorMessage = 'Invalid escape sequence in string';
  } else if (/Unexpected token/i.test(rawMsg) || /not valid JSON/i.test(rawMsg)) {
    errorMessage = 'Unexpected token in JSON';
  }
  return { errorLine, errorMessage };
}

/**
 * Validate JSON or JSONC syntax without leaking any raw input text.
 *
 * @param {string} raw
 * @param {boolean} isJsonc
 * @returns {{ valid: boolean, parsed: any, errorLine: number | null, errorMessage: string | null }}
 */
export function validateProjectJson(raw, isJsonc) {
  let toParse = String(raw || '').replace(/^\uFEFF/, '');
  if (isJsonc) {
    const stripped = stripJsoncComments(toParse);
    if (!stripped.ok) {
      return {
        valid: false,
        parsed: null,
        errorLine: stripped.errorLine ?? 1,
        errorMessage: stripped.errorMessage || 'Invalid JSONC comment syntax',
      };
    }
    toParse = stripped.text;
  }
  try {
    return { valid: true, parsed: JSON.parse(toParse), errorLine: null, errorMessage: null };
  } catch (err) {
    const { errorLine, errorMessage } = sanitizeJsonParseError(err, toParse);
    return { valid: false, parsed: null, errorLine, errorMessage };
  }
}

/**
 * Strip a trailing `# comment` outside quotes from a TOML line.
 *
 * @param {string} line
 * @returns {string}
 */
function stripTomlTrailingComment(line) {
  let inStr = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inStr) {
      if (inStr === '"' && ch === '\\' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

/**
 * Parse a TOML `[table]` or `[[array_table]]` header line into its key segments.
 *
 * @param {string} trimmedLine
 * @returns {{ isArrayTable: boolean, segments: string[] } | null}
 */
function parseTomlHeaderLine(trimmedLine) {
  const noComment = stripTomlTrailingComment(trimmedLine).trim();
  if (noComment.startsWith('[[')) {
    if (!noComment.endsWith(']]') || noComment.length < 5) return null;
    const segments = parseTomlKeySegments(noComment.slice(2, -2));
    return segments ? { isArrayTable: true, segments } : null;
  }
  if (noComment.startsWith('[')) {
    if (!noComment.endsWith(']') || noComment.length < 3) return null;
    const segments = parseTomlKeySegments(noComment.slice(1, -1));
    return segments ? { isArrayTable: false, segments } : null;
  }
  return null;
}

/**
 * Scan for the closing triple-quote delimiter of a TOML multiline string.
 *
 * @param {string} text
 * @param {number} startPos
 * @param {'"""' | "'''"} delim
 * @returns {number} End offset after the closing delimiter, or -1 if unclosed.
 */
function findTomlMultilineClose(text, startPos, delim) {
  let pos = startPos;
  while (pos < text.length) {
    if (delim === '"""' && text[pos] === '\\' && pos + 1 < text.length) {
      pos += 2;
      continue;
    }
    if (text.startsWith(delim, pos)) return pos + 3;
    pos++;
  }
  return -1;
}

/**
 * Find the index of the first unquoted `=` on a TOML assignment line.
 *
 * @param {string} trimmed
 * @returns {number}
 */
function findTomlAssignEqIndex(trimmed) {
  let keyQuote = '';
  for (let j = 0; j < trimmed.length; j++) {
    const ch = trimmed[j];
    if (keyQuote) {
      if (keyQuote === '"' && ch === '\\' && j + 1 < trimmed.length) {
        j++;
        continue;
      }
      if (ch === keyQuote) keyQuote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      keyQuote = ch;
      continue;
    }
    if (ch === '=') return j;
  }
  return -1;
}

/**
 * Track balanced TOML bracket/brace nesting while respecting string literals and `#` comments.
 *
 * @param {string} text
 * @param {string} openCh
 * @param {string} closeCh
 * @param {number} initialDepth
 * @param {boolean} clampFloor
 * @returns {{ inStr: string, depth: number, underflow: boolean }}
 */
function scanTomlDelimited(text, openCh, closeCh, initialDepth, clampFloor) {
  let inStr = '';
  let depth = initialDepth;
  for (let j = 0; j < text.length; j++) {
    const ch = text[j];
    if (inStr) {
      if (inStr === '"' && ch === '\\' && j + 1 < text.length) {
        j++;
        continue;
      }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '#') break;
    if (ch === '"' || ch === "'") {
      inStr = ch;
    } else if (ch === openCh) {
      depth++;
    } else if (ch === closeCh) {
      depth = clampFloor ? Math.max(0, depth - 1) : depth - 1;
      if (!clampFloor && depth < 0) return { inStr: '', depth, underflow: true };
    }
  }
  return { inStr, depth, underflow: false };
}

/**
 * Validate `.codex/config.toml` syntax cleanly: handles quoted table headers (`[projects."/work/repo"]`),
 * multiline `"""`/`'''` strings, inline tables, and multiline arrays.
 *
 * @param {string} raw
 * @returns {{ valid: boolean, errorLine: number | null, errorMessage: string | null }}
 */
export function validateProjectToml(raw) {
  const lines = String(raw || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let arrayDepth = 0;
  let arrayStartLine = 0;
  /** @type {'"""' | "'''" | null} */
  let multilineDelim = null;
  let multilineStartLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const rawLine = lines[i];

    // Inside a multiline string (`"""` or `'''`)
    if (multilineDelim) {
      if (findTomlMultilineClose(rawLine, 0, multilineDelim) !== -1) multilineDelim = null;
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (arrayDepth > 0) {
      const arrCont = scanTomlDelimited(trimmed, '[', ']', arrayDepth, true);
      if (arrCont.inStr) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated string inside TOML array' };
      }
      arrayDepth = arrCont.depth;
      continue;
    }

    if (trimmed.startsWith('[')) {
      if (!parseTomlHeaderLine(trimmed)) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Malformed TOML table header' };
      }
      continue;
    }

    const eqIdx = findTomlAssignEqIndex(trimmed);
    if (eqIdx <= 0) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Expected key = value assignment in TOML' };
    }
    if (!parseTomlKeySegments(trimmed.slice(0, eqIdx))) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Malformed TOML key' };
    }
    const rhs = trimmed.slice(eqIdx + 1).trim();
    if (!rhs || rhs.startsWith('#')) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Missing value after "=" in TOML' };
    }

    if (rhs.startsWith('"""') || rhs.startsWith("'''")) {
      const delim = /** @type {'"""' | "'''"} */ (rhs.slice(0, 3));
      if (findTomlMultilineClose(rhs, 3, delim) === -1) {
        multilineDelim = delim;
        multilineStartLine = lineNum;
      }
      continue;
    }

    if (rhs.startsWith('[')) {
      const arrRes = scanTomlDelimited(rhs, '[', ']', 0, false);
      if (arrRes.underflow) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Unexpected "]" in TOML value' };
      }
      if (arrRes.inStr) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated string literal in TOML' };
      }
      if (arrRes.depth > 0) {
        arrayDepth = arrRes.depth;
        arrayStartLine = lineNum;
      }
    } else if (rhs.startsWith('{')) {
      const tblRes = scanTomlDelimited(rhs, '{', '}', 0, false);
      if (tblRes.underflow) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Unexpected "}" in TOML inline table' };
      }
      if (tblRes.inStr) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated string inside TOML inline table' };
      }
      if (tblRes.depth !== 0) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated TOML inline table' };
      }
    } else if (rhs.startsWith('"') || rhs.startsWith("'")) {
      if (parseTomlStringValue(rhs) === null) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated or malformed TOML string' };
      }
    }
  }

  if (multilineDelim) {
    return { valid: false, errorLine: multilineStartLine || lines.length, errorMessage: 'Unterminated TOML multiline string' };
  }
  if (arrayDepth > 0) {
    return { valid: false, errorLine: arrayStartLine || lines.length, errorMessage: 'Unterminated TOML array' };
  }

  return { valid: true, errorLine: null, errorMessage: null };
}

/**
 * Parse `[mcp_servers.<name>]` entries from `.codex/config.toml`.
 * Properly distinguishes direct server tables (`segments.length === 2`) from subtables such as
 * `[mcp_servers.demo.env]` (`segments.length === 3`), while preserving quoted names with dots.
 *
 * @param {string} raw
 * @returns {Array<{ name: string, command: string | null, args: string[], url: string | null, enabled: boolean, line: number }>}
 */
export function parseCodexTomlMcpEntries(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  /** @type {Map<string, { name: string, command: string | null, args: string[], url: string | null, enabled: boolean, line: number }>} */
  const servers = new Map();
  /** @type {string | null} */
  let current = null;
  let inSubtable = false;
  /** @type {string | null} */
  let multilineDelim = null;

  for (let i = 0; i < lines.length; i++) {
    // Lines inside a TOML multiline string (""" / ''') are string content, never headers or keys.
    if (multilineDelim) {
      multilineDelim = advanceTomlMultilineState(lines[i], multilineDelim);
      continue;
    }
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!trimmed.startsWith('[')) multilineDelim = advanceTomlMultilineState(lines[i], null);
    if (trimmed.startsWith('[')) {
      const hdr = parseTomlHeaderLine(trimmed);
      if (hdr && !hdr.isArrayTable && hdr.segments[0] === 'mcp_servers') {
        if (hdr.segments.length === 2) {
          const name = hdr.segments[1];
          current = name;
          inSubtable = false;
          if (!servers.has(name)) {
            servers.set(name, { name, command: null, args: [], url: null, enabled: true, line: i + 1 });
          }
          continue;
        }
        if (hdr.segments.length > 2) {
          // Subtable like [mcp_servers.demo.env] — do NOT invent a new server or overwrite parent command
          current = hdr.segments[1];
          inSubtable = true;
          continue;
        }
      }
      current = null;
      inSubtable = false;
      continue;
    }
    if (!current || inSubtable) continue;
    const srv = servers.get(current);
    if (!srv) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const rhs = trimmed.slice(eqIdx + 1).trim();

    if (key === 'command') {
      const val = parseTomlStringValue(rhs);
      if (val !== null) srv.command = val;
    } else if (key === 'url') {
      const val = parseTomlStringValue(rhs);
      if (val !== null) srv.url = val;
    } else if (key === 'enabled') {
      if (/^false\b/i.test(rhs)) srv.enabled = false;
    } else if (key === 'args' && rhs.startsWith('[')) {
      const bracketIdx = lines[i].indexOf('[', lines[i].indexOf('='));
      const arrRes = parseTomlStringArray(lines, i, bracketIdx + 1);
      if (arrRes.ok) {
        srv.args = arrRes.items;
        i = arrRes.endLineIdx;
      }
    }
  }

  return [...servers.values()];
}

/**
 * Extract repo-local MCP server definitions from a parsed JSON/JSONC object (including Gemini `httpUrl`).
 *
 * @param {any} parsed
 * @param {string} harness
 * @returns {Array<{ name: string, command: string | null, args: string[], url: string | null, transport: string, enabled: boolean }>}
 */
export function extractRepoJsonMcpServers(parsed, harness) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const rawMap = harness === 'opencode' ? openCodeServers(parsed.mcp) : parsed.mcpServers;
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return [];

  /** @type {Array<{ name: string, command: string | null, args: string[], url: string | null, transport: string, enabled: boolean }>} */
  const out = [];
  for (const [name, cfg] of Object.entries(rawMap)) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
    const enabled = cfg.disabled !== true && cfg.enabled !== false;
    const rawType = typeof cfg.type === 'string' ? cfg.type.toLowerCase() : typeof cfg.transport === 'string' ? cfg.transport.toLowerCase() : '';
    const url =
      typeof cfg.url === 'string'
        ? cfg.url.trim()
        : typeof cfg.httpUrl === 'string'
          ? cfg.httpUrl.trim()
          : typeof cfg.serverUrl === 'string'
            ? cfg.serverUrl.trim()
            : null;
    let command = null;
    /** @type {string[]} */
    let args = [];
    if (Array.isArray(cfg.command)) {
      command = typeof cfg.command[0] === 'string' ? cfg.command[0].trim() : null;
      args = cfg.command.slice(1).filter((a) => typeof a === 'string');
    } else if (typeof cfg.command === 'string') {
      command = cfg.command.trim();
      args = Array.isArray(cfg.args) ? cfg.args.filter((a) => typeof a === 'string') : [];
    }
    const isRemote =
      rawType === 'http' ||
      rawType === 'sse' ||
      rawType === 'remote' ||
      rawType === 'streamable-http' ||
      (!command && Boolean(url));
    const transport = isRemote ? (rawType || 'http') : 'stdio';
    out.push({ name, command, args, url, transport, enabled });
  }
  return out;
}

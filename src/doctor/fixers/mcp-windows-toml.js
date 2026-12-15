// Doctor fixers: TOML rewriters for Windows MCP command wrappers and path backslashes.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import { advanceTomlMultilineState } from '../../toml-scan.js';
import { createWinMcpNativeRunnerCheck } from '../mcp.js';
import { WIN_CMD_META_RE } from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 1: mcp-windows (JSON/JSONC bare npx + Codex TOML backslashes)
// ═════════════════════════════════════════════════════════════════════════════

const TOML_WIN_PATH_PREFIX_RE = /(?:[A-Za-z]:\\|%[A-Za-z0-9_]+%\\)/;

function isTomlStringTerminatorAt(src, quoteEndIdx) {
  let k = quoteEndIdx + 1;
  while (k < src.length && (src[k] === ' ' || src[k] === '\t')) k++;
  if (k >= src.length) return true;
  const nxt = src[k];
  return nxt === '\n' || nxt === '\r' || nxt === '#' || nxt === ',' || nxt === ']' || nxt === '}';
}

function hasUnescapedNonQuoteBackslash(content) {
  let k = 0;
  while (k < content.length) {
    if (content[k] !== '\\') {
      k++;
      continue;
    }
    if (k + 1 < content.length && (content[k + 1] === '\\' || content[k + 1] === '"')) {
      k += 2;
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Escape unescaped Windows backslashes inside double-quoted TOML basic strings (`"..."` / `"""..."""`)
 * that actually contain a Windows drive/env path with at least one unescaped backslash (including paths
 * with an already-escaped prefix like `"C:\\Users\bad\path"`), without touching single-quoted literal strings,
 * comments, normal escape sequences in non-path strings, or already-escaped `\\`.
 *
 * @param {string} rawText
 * @returns {{ changed: boolean, text: string, replacements: number }}
 */
export function escapeUnescapedWindowsBackslashesInToml(rawText) {
  const src = String(rawText || '');
  let out = '';
  let i = 0;
  let replacements = 0;

  const escapePathBasicContent = (content) => {
    // Only touch strings that contain a Windows drive/env path AND an unescaped backslash
    if (!TOML_WIN_PATH_PREFIX_RE.test(content) || !hasUnescapedNonQuoteBackslash(content)) return content;
    let res = '';
    let k = 0;
    while (k < content.length) {
      if (content[k] !== '\\') {
        res += content[k++];
        continue;
      }
      if (k + 1 < content.length && content[k + 1] === '\\') {
        res += '\\\\';
        k += 2;
        continue;
      }
      if (k + 1 < content.length && content[k + 1] === '"') {
        res += '\\"';
        k += 2;
        continue;
      }
      res += '\\\\';
      replacements++;
      k++;
    }
    return res;
  };

  while (i < src.length) {
    const ch = src[i];

    if (ch === '#') {
      const nl = src.indexOf('\n', i);
      if (nl === -1) {
        out += src.slice(i);
        break;
      }
      out += src.slice(i, nl + 1);
      i = nl + 1;
      continue;
    }

    if (ch === "'") {
      if (src.startsWith("'''", i)) {
        let end = src.indexOf("'''", i + 3);
        if (end === -1) {
          out += src.slice(i);
          break;
        }
        // Up to two quotes directly before the closing delimiter belong to the content.
        for (let extra = 0; extra < 2 && src[end + 3] === "'"; extra++) end++;
        out += src.slice(i, end + 3);
        i = end + 3;
      } else {
        const end = src.indexOf("'", i + 1);
        if (end === -1) {
          out += src.slice(i);
          break;
        }
        out += src.slice(i, end + 1);
        i = end + 1;
      }
      continue;
    }

    if (ch === '"') {
      if (src.startsWith('"""', i)) {
        let j = i + 3;
        while (j < src.length) {
          if (src[j] === '\\' && j + 1 < src.length) {
            if (
              src.startsWith('"""', j + 1) &&
              TOML_WIN_PATH_PREFIX_RE.test(src.slice(i + 3, j + 1)) &&
              isTomlStringTerminatorAt(src, j + 3)
            ) {
              j += 1;
              break;
            }
            j += 2;
            continue;
          }
          if (src.startsWith('"""', j)) {
            // Up to two quotes directly before the closing delimiter belong to the content.
            for (let extra = 0; extra < 2 && src[j + 3] === '"'; extra++) j++;
            break;
          }
          j++;
        }
        if (j >= src.length) {
          out += src.slice(i);
          break;
        }
        const content = src.slice(i + 3, j);
        out += '"""' + escapePathBasicContent(content) + '"""';
        i = j + 3;
        continue;
      }

      let j = i + 1;
      while (j < src.length && src[j] !== '\n' && src[j] !== '\r') {
        if (src[j] === '\\' && j + 1 < src.length && src[j + 1] !== '\n' && src[j + 1] !== '\r') {
          if (src[j + 1] === '\\') {
            j += 2;
            continue;
          }
          if (src[j + 1] === '"') {
            // A trailing Windows path backslash before the closing quote (e.g. "C:\work\", "--flag")
            // terminates the string rather than escaping the quote when followed by TOML delimiters/EOL (#342).
            if (
              TOML_WIN_PATH_PREFIX_RE.test(src.slice(i + 1, j + 1)) &&
              isTomlStringTerminatorAt(src, j + 1)
            ) {
              j += 1;
              break;
            }
            j += 2;
            continue;
          }
        }
        if (src[j] === '"') break;
        j++;
      }
      if (j >= src.length || src[j] !== '"') {
        out += src.slice(i, j);
        i = j;
        continue;
      }
      const content = src.slice(i + 1, j);
      out += '"' + escapePathBasicContent(content) + '"';
      i = j + 1;
      continue;
    }

    out += ch;
    i++;
  }

  return { changed: replacements > 0 && out !== src, text: out, replacements };
}

export function hasUnsafeWinCmdArgs(args) {
  if (!Array.isArray(args)) return false;
  for (const a of args) {
    if (typeof a !== 'string') return true;
    if (WIN_CMD_META_RE.test(a)) return true;
  }
  return false;
}

/**
 * Rewrite bare `command = "npx"` inside `[mcp_servers.<name>]` in Codex TOML.
 * Handles `args` appearing BEFORE or AFTER `command` AND multiline `args = [...]` arrays,
 * never inserting duplicate `args` keys and refusing args containing Windows cmd metacharacters.
 *
 * @param {string} rawText
 * @param {{ serverName?: string, runner?: string }} [opts]
 * @returns {{ changed: boolean, text: string, skippedUnsafeArgs?: string[], error?: string }}
 */
/**
 * Decode a single TOML basic string (`"..."`) with full TOML escape semantics (`\uXXXX`, `\UXXXXXXXX`, `\b`, `\t`, `\n`, `\f`, `\r`, `\"`, `\\`).
 * Returns `null` on invalid escape sequence.
 */
function decodeTomlBasicString(inner) {
  let out = '';
  let i = 0;
  while (i < inner.length) {
    if (inner[i] !== '\\') {
      out += inner[i++];
      continue;
    }
    if (i + 1 >= inner.length) return null;
    const nxt = inner[i + 1];
    if (nxt === 'b') { out += '\b'; i += 2; continue; }
    if (nxt === 't') { out += '\t'; i += 2; continue; }
    if (nxt === 'n') { out += '\n'; i += 2; continue; }
    if (nxt === 'f') { out += '\f'; i += 2; continue; }
    if (nxt === 'r') { out += '\r'; i += 2; continue; }
    if (nxt === '"') { out += '"'; i += 2; continue; }
    if (nxt === '\\') { out += '\\'; i += 2; continue; }
    if (nxt === 'u') {
      const hex = inner.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      out += String.fromCodePoint(parseInt(hex, 16));
      i += 6;
      continue;
    }
    if (nxt === 'U') {
      const hex = inner.slice(i + 2, i + 10);
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      out += String.fromCodePoint(cp);
      i += 10;
      continue;
    }
    return null;
  }
  return out;
}

/**
 * Decode a TOML array of string literals (`"..."`, `'...'`), respecting comments and trailing commas.
 * Returns `{ ok: true, values: string[] }` or `{ ok: false }` if any element is non-string or invalid.
 */
function decodeTomlStringArray(innerRaw) {
  const values = [];
  let i = 0;
  const len = innerRaw.length;
  const skipWs = () => {
    while (i < len) {
      const ch = innerRaw[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i++; continue; }
      if (ch === '#') {
        while (i < len && innerRaw[i] !== '\n') i++;
        continue;
      }
      break;
    }
  };
  skipWs();
  while (i < len) {
    const ch = innerRaw[i];
    if (ch === '"') {
      if (innerRaw.startsWith('"""', i)) return { ok: false };
      let j = i + 1;
      while (j < len) {
        if (innerRaw[j] === '\\') { j += 2; continue; }
        if (innerRaw[j] === '"') break;
        j++;
      }
      if (j >= len || innerRaw[j] !== '"') return { ok: false };
      const decoded = decodeTomlBasicString(innerRaw.slice(i + 1, j));
      if (decoded === null) return { ok: false };
      values.push(decoded);
      i = j + 1;
    } else if (ch === "'") {
      if (innerRaw.startsWith("'''", i)) return { ok: false };
      const j = innerRaw.indexOf("'", i + 1);
      if (j === -1) return { ok: false };
      values.push(innerRaw.slice(i + 1, j));
      i = j + 1;
    } else {
      return { ok: false };
    }
    skipWs();
    if (i < len) {
      if (innerRaw[i] === ',') {
        i++;
        skipWs();
      } else {
        return { ok: false };
      }
    }
  }
  return { ok: true, values };
}

function parseTomlHeaderMcpServer(headerStr) {
  const trimmed = headerStr.trim();
  if (!trimmed.startsWith('mcp_servers.')) return null;
  const rest = trimmed.slice('mcp_servers.'.length).trim();
  if (!rest) return null;
  // Quoted server name (may contain dots, e.g. [mcp_servers."my.srv"])
  if (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) {
    const inner = rest.slice(1, -1);
    const decoded = decodeTomlBasicString(inner);
    return decoded && !inner.includes('"') ? decoded : null;
  }
  if (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2) {
    const inner = rest.slice(1, -1);
    return inner && !inner.includes("'") ? inner : null;
  }
  // Bare single segment (exclude sub-tables like mcp_servers.demo.env)
  if (/^[A-Za-z0-9_-]+$/.test(rest)) return rest;
  return null;
}

function decodeTomlKeyToken(rawKey) {
  const t = rawKey.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return decodeTomlBasicString(t.slice(1, -1));
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
    return t.slice(1, -1);
  }
  return t;
}

/**
 * Rewrite bare `command = "npx"` inside `[mcp_servers.<name>]` in Codex TOML.
 * - Tracks multiline string state (`"""`/`'''`) so headers inside strings are NEVER mistaken for tables
 * - Supports quoted server names containing dots (`[mcp_servers."my.srv"]`) and quoted keys (`"args"`, `'command'`)
 * - Decodes TOML string escapes before validating Windows cmd metacharacters
 * - Inserts `"/c", "<runner>"` immediately after `[` (correct order even for `args = ["-y",\n "pkg"]`)
 *
 * @param {string} rawText
 * @param {Record<string, any>} [opts]
 * @returns {{ changed: boolean, text: string, skippedUnsafeArgs?: string[], skippedNativeRunners?: string[], error?: string }}
 */
export function rewriteBareWinMcpInTomlText(rawText, opts = {}) {
  const src = String(rawText || '');
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);
  const targetName = typeof opts.serverName === 'string' && opts.serverName.trim() ? opts.serverName.trim() : null;
  const runnerFilter =
    typeof opts.runner === 'string' && /^(?:npx|uvx)$/i.test(opts.runner.trim()) ? opts.runner.trim().toLowerCase() : null;
  const runnerRe = runnerFilter ? new RegExp(`^${runnerFilter}$`, 'i') : /^(?:npx|uvx)$/i;
  const isNativeRunner = createWinMcpNativeRunnerCheck(opts, { implicitHostLookup: false });

  // Partition into table sections while respecting multiline TOML string boundaries (""" / ''')
  const sections = [];
  let curStart = 0;
  let curServer = null;
  let multilineDelim = null;

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (!multilineDelim) {
      const trimmed = ln.trim();
      // Array-of-tables headers [[...]] end any open [mcp_servers.<name>] section
      if (/^\[\[[^\]]+\]\]\s*(?:#.*)?$/.test(trimmed)) {
        if (curServer !== null) sections.push({ server: curServer, start: curStart, end: i });
        curServer = null;
        curStart = i + 1;
        continue;
      }
      const secMatch = trimmed.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
      if (secMatch) {
        if (curServer !== null) sections.push({ server: curServer, start: curStart, end: i });
        curServer = parseTomlHeaderMcpServer(secMatch[1]);
        curStart = i + 1;
        continue;
      }
    }
    multilineDelim = advanceTomlMultilineState(ln, multilineDelim);
  }
  if (curServer !== null) sections.push({ server: curServer, start: curStart, end: lines.length });

  let changed = false;
  const skippedUnsafeArgs = [];
  const skippedNativeRunners = [];

  for (let s = sections.length - 1; s >= 0; s--) {
    const sec = sections[s];
    if (targetName && sec.server !== targetName) continue;

    let cmdLineIdx = -1;
    let cmdCount = 0;
    let cmdPrefix = '';
    let cmdSuffix = '';
    let foundRunner = null;
    let argsStartIdx = -1;
    let argsEndIdx = -1;
    let argsCount = 0;
    let argsOpenCol = -1;
    let secMultilineDelim = null;

    for (let idx = sec.start; idx < sec.end; idx++) {
      const line = lines[idx];
      if (secMultilineDelim) {
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
        continue;
      }
      const kv = line.match(/^(\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*)(.*)$/);
      if (!kv) {
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
        continue;
      }
      const rawKeyMatch = kv[1].match(/^\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)/);
      if (!rawKeyMatch) {
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
        continue;
      }
      const keyName = decodeTomlKeyToken(rawKeyMatch[1]);

      if (keyName === 'command') {
        cmdCount++;
        const valMatch = kv[2].match(/^("(?:[^"\\]|\\.)*"|'[^']*')(\s*(?:#.*)?)$/);
        if (valMatch && cmdLineIdx === -1) {
          const decodedCmd = decodeTomlKeyToken(valMatch[1]);
          if (decodedCmd && runnerRe.test(decodedCmd.trim())) {
            cmdLineIdx = idx;
            cmdPrefix = kv[1];
            cmdSuffix = valMatch[2];
            foundRunner = decodedCmd.trim().toLowerCase();
          }
        }
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
      } else if (keyName === 'args') {
        argsCount++;
        if (argsStartIdx === -1) {
          const rhsTrim = kv[2].trimStart();
          if (!rhsTrim.startsWith('[')) {
            return { changed: false, text: src, error: 'Unsupported non-array args value in TOML' };
          }
          const openCol = kv[1].length + (kv[2].length - rhsTrim.length);
          argsStartIdx = idx;
          argsOpenCol = openCol;
          let depth = 0;
          let inStr = null;
          let closeIdx = -1;
          for (let j = idx; j < sec.end; j++) {
            const ln = lines[j];
            for (let c = j === idx ? openCol : 0; c < ln.length; c++) {
              const ch = ln[c];
              if (inStr) {
                if (inStr === '"' && ch === '\\') { c++; continue; }
                if (ch === inStr) inStr = null;
                continue;
              }
              if (ch === '#') break;
              if (ch === '"' || ch === "'") { inStr = ch; continue; }
              if (ch === '[') depth++;
              else if (ch === ']') {
                depth--;
                if (depth === 0) {
                  closeIdx = j;
                  break;
                }
              }
            }
            if (closeIdx !== -1) break;
          }
          if (closeIdx !== -1) {
            argsEndIdx = closeIdx;
            idx = closeIdx; // Skip over multiline args body
          } else {
            return { changed: false, text: src, error: 'Malformed multiline args array in TOML' };
          }
        }
      } else {
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
      }
    }

    if (cmdCount > 1 || argsCount > 1) {
      return { changed: false, text: src, error: `Duplicate command/args key detected in [mcp_servers.${sec.server}]` };
    }
    if (cmdLineIdx === -1 || !foundRunner) continue;
    if (isNativeRunner(foundRunner)) {
      skippedNativeRunners.push(sec.server);
      continue;
    }

    if (argsStartIdx !== -1) {
      const rawArrBlock = lines.slice(argsStartIdx, argsEndIdx + 1).join('\n');
      const arrStart = rawArrBlock.indexOf('[');
      const arrEnd = rawArrBlock.lastIndexOf(']');
      const innerRaw = rawArrBlock.slice(arrStart + 1, arrEnd);
      const decoded = decodeTomlStringArray(innerRaw);
      if (!decoded.ok || hasUnsafeWinCmdArgs(decoded.values)) {
        skippedUnsafeArgs.push(sec.server);
        continue;
      }

      lines[cmdLineIdx] = `${cmdPrefix}"cmd"${cmdSuffix}`;
      // Insert right after the opening `[` column so both `args = ["-y",\n "pkg"]` and `args = [\n "-y"\n]` preserve exact element order!
      const openLine = lines[argsStartIdx];
      const afterBracket = openLine.slice(argsOpenCol + 1);
      const hasElements = decoded.values.length > 0;
      const prefixInsert = hasElements ? `"/c", "${foundRunner}", ` : `"/c", "${foundRunner}"`;
      lines[argsStartIdx] = openLine.slice(0, argsOpenCol + 1) + prefixInsert + afterBracket;
      changed = true;
    } else {
      lines[cmdLineIdx] = `${cmdPrefix}"cmd"${cmdSuffix}`;
      lines.splice(cmdLineIdx + 1, 0, `args = ["/c", "${foundRunner}"]`);
      changed = true;
    }
  }

  return {
    changed,
    text: lines.join(eol),
    ...(skippedUnsafeArgs.length > 0 ? { skippedUnsafeArgs } : {}),
    ...(skippedNativeRunners.length > 0 ? { skippedNativeRunners } : {}),
  };
}

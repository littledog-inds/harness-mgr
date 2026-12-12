// Single-source TOML line scanners shared by every module that walks TOML text line by line
// (ecosystem discovery, doctor fixers, live probes, MCP sync). Keep this file dependency-free.

/**
 * Advance TOML multiline-string state (`"""` / `'''`) across one physical line.
 * Returns the still-open delimiter after the line, or `null` when no multiline string is open.
 *
 * Honors basic-string escapes (`\"`), literal strings (no escapes), `#` comments outside strings,
 * and the TOML rule that up to two quotes directly before a closing delimiter belong to the content
 * (`"""a""""` closes with content `a"`), so a quote run never reopens a phantom single-line string.
 *
 * @param {string} line
 * @param {string | null} currentDelim
 * @returns {null | '"""' | "'''"}
 */
export function advanceTomlMultilineState(line, currentDelim) {
  /** @type {null | '"""' | "'''"} */
  let delim = currentDelim === '"""' || currentDelim === "'''" ? currentDelim : null;
  let inSingleQuote = null;
  let i = 0;
  const len = line.length;
  while (i < len) {
    if (delim) {
      if (delim === '"""' && line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith(delim, i)) {
        let run = 3;
        while (run < 5 && line[i + run] === delim[0]) run++;
        delim = null;
        i += run;
        continue;
      }
      i++;
      continue;
    }
    if (inSingleQuote) {
      if (inSingleQuote === '"' && line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line[i] === inSingleQuote) inSingleQuote = null;
      i++;
      continue;
    }
    const ch = line[i];
    if (ch === '#') break;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      delim = line[i] === '"' ? '"""' : "'''";
      i += 3;
      continue;
    }
    if (ch === '"' || ch === "'") inSingleQuote = ch;
    i++;
  }
  return delim;
}

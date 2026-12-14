// Doctor submodule: path-split.js — quote-aware PATH splitting shared by diagnostics and fixers.

/**
 * Quote-aware PATH splitter that preserves quoted entries containing the delimiter
 * (e.g. Windows `"C:\dir;with;semi"`). Unbalanced trailing quotes do not swallow later entries.
 *
 * @param {string} rawPath
 * @param {string} delimiter
 * @returns {Array<{ raw: string, unquoted: string }>}
 */
export function splitPathQuoteAware(rawPath, delimiter) {
  const s = String(rawPath || '');
  const lastQuoteIdx = s.lastIndexOf('"');
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') {
      if (inQuotes) inQuotes = false;
      else if (cur.trim() === '' && i < lastQuoteIdx) inQuotes = true;
      cur += ch;
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      const trimmed = cur.trim();
      if (trimmed) {
        const unquoted = trimmed.replace(/^"|"$/g, '').trim();
        if (unquoted) out.push({ raw: trimmed, unquoted });
      }
      cur = '';
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) {
    const unquoted = tail.replace(/^"|"$/g, '').trim();
    if (unquoted) out.push({ raw: tail, unquoted });
  }
  return out;
}

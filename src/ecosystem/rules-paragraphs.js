// Line-based Markdown scanner that yields only standalone prose paragraphs, with exact source ranges.

const FRONTMATTER_OPEN_RE = /^---[ \t]*$/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;
const ATX_HEADING_RE = /^ {0,3}#{1,6}(?:\s|$)/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const LIST_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const QUOTE_RE = /^ {0,3}>/;
const INDENTED_CODE_RE = /^(?: {4}| {0,3}\t)/;
const TABLE_RE = /^[ \t]*\||^[ \t]*:?-+:?[ \t]*\|/;
const HTML_BLOCK_RE = /^ {0,3}<(?:\/?[A-Za-z]|!|\?)/;
const RAW_HTML_OPEN_RE = /<(pre|script|style|textarea)(?=[\s>]|$)/i;
const MANAGED_START_RE = /<!--\s*(?:hm-managed:[^>]*?\b(?:start|begin)\b|(?:start|begin)\s+hm-managed:)[^>]*-->/i;
const MANAGED_END_RE = /<!--\s*(?:\/\s*hm-managed|(?:end)\s+hm-managed|hm-managed:[^>]*?\bend\b)[^>]*-->/i;
const MANAGED_HEADER_RE = /^<!--\s*hm-managed:[^>]*-->[ \t]*$/i;

/**
 * Split text into lines, keeping each line's character offsets (terminator included in `end`).
 *
 * @param {string} text
 */
function splitLinesWithOffsets(text) {
  const lines = [];
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? text.length : nl + 1;
    lines.push({ text: text.slice(pos, end).replace(/\r?\n$/, ''), start: pos, end });
    pos = end;
  }
  return lines;
}

/**
 * Extract standalone prose paragraphs. Fenced/indented code, tables, lists, blockquotes, headings,
 * YAML frontmatter, HTML comments/blocks and `hm-managed` regions are never returned.
 *
 * `adjacentToPrevious` is true when only blank lines separate a paragraph from the previous returned one.
 *
 * @param {string} text
 * @returns {Array<{ raw: string, start: number, end: number, byteStart: number, byteEnd: number, lineStart: number, lineEnd: number, section: number, adjacentToPrevious: boolean }>}
 */
export function scanProseParagraphs(text) {
  if (typeof text !== 'string' || !text) return [];
  const lines = splitLinesWithOffsets(text);
  const out = [];
  let i = 0;

  if (lines.length && FRONTMATTER_OPEN_RE.test(lines[0].text)) {
    const close = lines.findIndex((l, n) => n > 0 && FRONTMATTER_CLOSE_RE.test(l.text));
    if (close > 0) i = close + 1;
  }

  // A whole file stamped with the single managed header is owned by `hm sync`.
  if (lines.slice(i, i + 5).some((l) => MANAGED_HEADER_RE.test(l.text) && !MANAGED_START_RE.test(l.text))) {
    return [];
  }

  let section = 0;
  let interrupted = true;
  let inList = false;
  /** @type {number[]} */
  let block = [];

  const flush = () => {
    if (block.length === 0) return;
    const rows = block.map((n) => lines[n]);
    const first = rows[0].text;
    const isList = rows.some((r) => LIST_RE.test(r.text));
    const listContinuation = inList && /^[ \t]/.test(first);
    const excluded =
      isList ||
      listContinuation ||
      INDENTED_CODE_RE.test(first) ||
      HTML_BLOCK_RE.test(first) ||
      rows.some((r) => QUOTE_RE.test(r.text) || TABLE_RE.test(r.text)) ||
      rows.every((r) => /^[ \t]*@\S+[ \t]*$/.test(r.text));
    inList = isList || listContinuation;
    if (excluded) {
      interrupted = true;
    } else {
      const start = rows[0].start;
      const end = rows[rows.length - 1].end;
      const byteStart = Buffer.byteLength(text.slice(0, start), 'utf8');
      out.push({
        raw: rows.map((r) => r.text).join('\n'),
        start,
        end,
        byteStart,
        byteEnd: byteStart + Buffer.byteLength(text.slice(start, end), 'utf8'),
        lineStart: block[0] + 1,
        lineEnd: block[block.length - 1] + 1,
        section,
        adjacentToPrevious: !interrupted,
      });
      interrupted = false;
    }
    block = [];
  };

  /** Skip lines until `done(line)`; the region (inclusive) is never prose. */
  const skipUntil = (done, from) => {
    let n = from;
    while (n < lines.length && !done(lines[n].text)) n++;
    return n;
  };

  for (; i < lines.length; i++) {
    const line = lines[i].text;
    const fence = FENCE_RE.exec(line);
    if (fence) {
      flush();
      const marker = fence[1];
      const closeRe = new RegExp(`^[ \\t]*${marker[0]}{${marker.length},}[ \\t]*$`);
      i = skipUntil((l) => closeRe.test(l), i + 1);
      interrupted = true;
      continue;
    }
    if (MANAGED_START_RE.test(line)) {
      flush();
      i = skipUntil((l) => MANAGED_END_RE.test(l), i);
      interrupted = true;
      continue;
    }
    // Inline code spans may mention `<!--` without opening a comment.
    const bare = line.replace(/`[^`]*`/g, '');
    const commentAt = bare.indexOf('<!--');
    if (commentAt !== -1) {
      flush();
      if (bare.indexOf('-->', commentAt + 4) === -1) i = skipUntil((l) => l.includes('-->'), i + 1);
      interrupted = true;
      continue;
    }
    const rawHtml = RAW_HTML_OPEN_RE.exec(bare);
    if (rawHtml) {
      flush();
      const closeRe = new RegExp(`</${rawHtml[1]}\\s*>`, 'i');
      i = skipUntil((l) => closeRe.test(l), i);
      interrupted = true;
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (ATX_HEADING_RE.test(line)) {
      flush();
      section++;
      inList = false;
      interrupted = true;
      continue;
    }
    if (SETEXT_UNDERLINE_RE.test(line)) {
      // Setext heading (or thematic break): the pending lines are heading text, not prose.
      block = [];
      section++;
      inList = false;
      interrupted = true;
      continue;
    }
    block.push(i);
  }
  flush();
  return out;
}

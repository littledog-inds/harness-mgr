// Prose-context helpers for `extractTier3Links` (#1023): detect external-repo attributions,
// illustrative/placeholder examples, external Markdown link labels, and `<!-- hm-external -->`
// opt-out directives without regex backtracking (linear time on arbitrary lines).

/**
 * @typedef {{ start: number, end: number, contentStart: number, contentEnd: number }} CodeSpan
 * @typedef {{ start: number, end: number, inner: string }} HtmlComment
 */

/** Top-level local directories and common English/tech slash-pairs that are never a GitHub `owner` in `owner/repo`. */
const NON_REPO_OWNERS = new Set([
  'references', 'scripts', 'assets', 'src', 'lib', 'bin', 'dist', 'build', 'out', 'docs', 'doc',
  'test', 'tests', 'spec', 'specs', 'config', 'configs', 'templates', 'examples', 'samples', 'fixtures',
  'packages', 'apps', 'cmd', 'pkg', 'internal', 'node_modules', 'vendor', 'public', 'static',
  'tmp', 'temp', 'var', 'etc', 'usr', 'opt', 'home', 'users', 'path', 'dir', 'folder',
  'skill', 'skills', 'project', 'workspace', 'local', 'and', 'or', 'yes', 'no', 'on', 'off',
  'true', 'false', 'in', 'read', 'write', 'http', 'https', 'ci', 'cd', 'stdin', 'stdout', 'stderr',
  'input', 'output', 'client', 'server', 'left', 'right', 'up', 'down', 'before', 'after',
  'old', 'new', 'add', 'remove', 'create', 'delete', 'start', 'stop', 'open', 'close',
  'win', 'windows', 'mac', 'macos', 'linux', 'unix', 'posix', 'wsl', 'get', 'post', 'put', 'patch',
  'dev', 'prod', 'staging', 'debug', 'release', 'utf8', 'ascii', 'json', 'yaml', 'toml', 'xml', 'csv', 'tsv',
]);

/** Common file extensions used to distinguish `dir/file.ext` from `owner/repo` slugs. */
const COMMON_FILE_EXTS = new Set([
  'md', 'markdown', 'txt', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'psd1', 'bat', 'cmd',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'py', 'rb', 'pl', 'php', 'go', 'rs',
  'java', 'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'json', 'jsonc', 'jsonl',
  'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'xml', 'html', 'htm', 'css', 'scss', 'less',
  'sql', 'csv', 'tsv', 'env', 'log', 'lock', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp',
  'zip', 'tar', 'gz', 'tgz', 'exe', 'dll', 'so', 'dylib',
]);

/** Unmistakable metasyntactic / placeholder basename stems for any inline-code or prose path. */
const PLACEHOLDER_STEMS = new Set([
  'foo', 'bar', 'baz', 'qux', 'quux', 'placeholder', 'dummy',
  'my-script', 'my_script', 'your-script', 'your_script', 'some-script', 'some_script', 'script-name', 'script_name',
  'my-tool', 'my_tool', 'your-tool', 'your_tool', 'tool-name', 'tool_name',
  'my-file', 'my_file', 'your-file', 'your_file', 'some-file', 'some_file', 'file-name', 'file_name',
  'doc-name', 'doc_name', 'topic-name', 'topic_name', 'ref-name', 'ref_name', 'my-ref', 'my_ref', 'your-ref', 'your_ref',
  'example-script', 'example_script', 'sample-script', 'sample_script',
  'example-doc', 'example_doc', 'sample-doc', 'sample_doc', 'example-ref', 'example_ref',
]);

/** Generic placeholder stems specifically for `scripts/<stem>.<ext>` prose/inline-code examples. */
const SCRIPT_PLACEHOLDER_STEMS = new Set(['tool', 'script', 'example', 'sample']);

const MAX_SENTENCE_LOOK = 1024;
const MAX_REPO_SLUG_LEN = 140; // 39 (owner) + 1 ('/') + 100 (repo)
const REPO_OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,37}[A-Za-z0-9]$/;
const REPO_NAME_RE = /^[A-Za-z0-9._-]{2,100}$/;
const DIRECTIVE_START_RE = /^hm-(?:external-start(?:$|\s|:)|ignore-start(?:\s*:\s*(?:skill-broken-reference|external)(?:$|\s|:)|$))/i;
const DIRECTIVE_END_RE = /^hm-(?:external-end(?:$|\s|:)|ignore-end(?:\s*:\s*(?:skill-broken-reference|external)(?:$|\s|:)|$))/i;
const DIRECTIVE_LINE_RE = /^hm-(?:external(?:$|\s|:)|ignore-ref(?:$|\s|:)|ignore\s*:\s*(?:skill-broken-reference|external)(?:$|\s|:))/i;
const URL_SCHEME_RE = /^(?:https?|git|ssh|ftp|mailto):\/\//i;
const REMOTE_URL_PREFIX_RE = /^(?:https?:\/\/|git@|ssh:\/\/|git:\/\/)/i;
const EXTERNAL_REPO_PHRASE_RE = /^(?:(?:another|a\s+separate|an?\s+external|other|the\s+target|the\s+upstream|the\s+remote|the\s+source|the\s+central)\s+repo(?:sitory|s)?|another\s+github\s+repo(?:sitory)?)\b/i;
const ATTRIBUTION_PREP_RE = /(?:^|[\s(,:;])(?:hosted\s+in|lives?\s+in|located\s+in|shipped\s+in|maintained\s+in|provided\s+by|defined\s+in|stored\s+in|from|in|inside|within|under|of|via)\s+/gi;
const CLAUSE_BOUNDARY_RE = /,\s+(?:(?:and\s+)?(?:then|next|afterwards?|finally)|but|yet|however|whereas|instead)\b/gi;
const EXAMPLE_CUE_RE = /(?:^|[\s(,;:])(?:e\.g\.?,?|for\s+example|for\s+instance|such\s+as|examples?:)(?:$|[\s,;:)])/i;
const PAREN_EXAMPLE_START_RE = /^\(\s*(?:e\.g\.?,?|for\s+example|for\s+instance|such\s+as|examples?:)(?:$|[\s,;:)])/i;

/** Common inline/void HTML tags that can follow a real file path (e.g. `scripts/validate.sh<br>`) and are not template placeholders. */
const HTML_TAG_NAMES = new Set([
  'br', 'hr', 'wbr', 'p', 'div', 'span', 'code', 'pre', 'em', 'strong', 'kbd', 'samp',
  'sub', 'sup', 'small', 'mark', 'del', 'ins', 'td', 'th', 'tr', 'thead', 'tbody', 'table',
  'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'img', 'details', 'summary',
]);

/**
 * Find CommonMark inline backtick code spans on one line in strict O(n) worst-case time.
 *
 * @param {string} line
 * @returns {CodeSpan[]}
 */
export function findInlineCodeSpans(line) {
  /** @type {Array<{ start: number, end: number, ticks: number }>} */
  const runs = [];
  /** @type {Map<number, number[]>} tick-length -> run indices */
  const byLen = new Map();
  const len = line.length;
  let i = 0;
  while (i < len) {
    if (line[i] !== '`') {
      i++;
      continue;
    }
    const start = i;
    while (i < len && line[i] === '`') i++;
    const ticks = i - start;
    const runIdx = runs.length;
    runs.push({ start, end: i, ticks });
    let list = byLen.get(ticks);
    if (!list) byLen.set(ticks, (list = []));
    list.push(runIdx);
  }
  /** @type {Map<number, number>} tick-length -> cursor in byLen list */
  const cursors = new Map();
  /** @type {CodeSpan[]} */
  const spans = [];
  let r = 0;
  while (r < runs.length) {
    const open = runs[r];
    const list = byLen.get(open.ticks);
    if (!list) {
      r++;
      continue;
    }
    let c = cursors.get(open.ticks) || 0;
    while (c < list.length && list[c] <= r) c++;
    cursors.set(open.ticks, c);
    if (c < list.length) {
      const closeIdx = list[c];
      const close = runs[closeIdx];
      spans.push({ start: open.start, end: close.end, contentStart: open.end, contentEnd: close.start });
      cursors.set(open.ticks, c + 1);
      r = closeIdx + 1;
    } else {
      r++;
    }
  }
  return spans;
}

/**
 * Return the code span covering `pos`, or `null` (O(log n) binary search).
 *
 * @param {CodeSpan[]} spans
 * @param {number} pos
 * @returns {CodeSpan | null}
 */
export function codeSpanAt(spans, pos) {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const s = spans[mid];
    if (pos < s.start) hi = mid - 1;
    else if (pos >= s.end) lo = mid + 1;
    else return s;
  }
  return null;
}

/**
 * Scan a line in strict O(n) time for inline code spans and HTML comments (including multiline
 * comments carried across lines), returning `maskedLine` where HTML comment ranges are replaced
 * with equal-length spaces so offsets stay identical while comment text cannot affect prose checks.
 *
 * @param {string} line
 * @param {boolean} [inHtmlComment]
 * @returns {{ codeSpans: CodeSpan[], comments: HtmlComment[], inHtmlComment: boolean, maskedLine: string }}
 */
export function scanLineTokens(line, inHtmlComment = false) {
  if (!inHtmlComment && !line.includes('<!--')) {
    const codeSpans = line.includes('`') ? findInlineCodeSpans(line) : [];
    return { codeSpans, comments: [], inHtmlComment: false, maskedLine: line };
  }
  /** @type {HtmlComment[]} */
  const comments = [];
  /** @type {CodeSpan[]} */
  const codeSpans = [];
  let openComment = inHtmlComment;
  let pos = 0;

  if (openComment) {
    const close = line.indexOf('-->', 0);
    if (close === -1) {
      comments.push({ start: 0, end: line.length, inner: '' });
      return { codeSpans, comments, inHtmlComment: true, maskedLine: ' '.repeat(line.length) };
    }
    comments.push({ start: 0, end: close + 3, inner: '' });
    openComment = false;
    pos = close + 3;
  }

  if (line.indexOf('<!--', pos) === -1) {
    if (pos < line.length && line.indexOf('`', pos) !== -1) {
      for (const s of findInlineCodeSpans(line.slice(pos))) {
        codeSpans.push({
          start: s.start + pos,
          end: s.end + pos,
          contentStart: s.contentStart + pos,
          contentEnd: s.contentEnd + pos,
        });
      }
    }
  } else {
    /** @type {Array<{ start: number, end: number, ticks: number }>} */
    const runs = [];
    /** @type {Map<number, number[]>} */
    const byLen = new Map();
    const len = line.length;
    let scan = pos;
    while (scan < len) {
      if (line[scan] !== '`') {
        scan++;
        continue;
      }
      const start = scan;
      while (scan < len && line[scan] === '`') scan++;
      const ticks = scan - start;
      const runIdx = runs.length;
      runs.push({ start, end: scan, ticks });
      let list = byLen.get(ticks);
      if (!list) byLen.set(ticks, (list = []));
      list.push(runIdx);
    }
    /** @type {Map<number, number>} */
    const cursors = new Map();
    let r = 0;
    let i = pos;
    const initialComment = line.indexOf('<!--', pos);
    let nextComment = initialComment === -1 ? len : initialComment;
    while (i < len) {
      while (r < runs.length && runs[r].start < i) r++;
      const nextTick = r < runs.length ? runs[r].start : len;
      if (nextComment < i) {
        const foundComment = line.indexOf('<!--', i);
        nextComment = foundComment === -1 ? len : foundComment;
      }
      if (nextTick === len && nextComment === len) break;
      if (nextTick < nextComment) {
        const open = runs[r];
        const list = byLen.get(open.ticks);
        let c = cursors.get(open.ticks) || 0;
        if (list) {
          while (c < list.length && list[c] <= r) c++;
          cursors.set(open.ticks, c);
        }
        if (list && c < list.length) {
          const closeIdx = list[c];
          const close = runs[closeIdx];
          codeSpans.push({ start: open.start, end: close.end, contentStart: open.end, contentEnd: close.start });
          cursors.set(open.ticks, c + 1);
          i = close.end;
          r = closeIdx + 1;
        } else {
          i = open.end;
          r++;
        }
      } else {
        const close = line.indexOf('-->', nextComment + 4);
        if (close === -1) {
          comments.push({ start: nextComment, end: len, inner: '' });
          openComment = true;
          break;
        }
        comments.push({ start: nextComment, end: close + 3, inner: line.slice(nextComment + 4, close).trim() });
        i = close + 3;
      }
    }
  }

  let maskedLine = line;
  if (comments.length > 0) {
    let out = '';
    let cursor = 0;
    for (const cm of comments) {
      out += line.slice(cursor, cm.start);
      out += ' '.repeat(cm.end - cm.start);
      cursor = cm.end;
    }
    out += line.slice(cursor);
    maskedLine = out;
  }
  return { codeSpans, comments, inHtmlComment: openComment, maskedLine };
}

/**
 * Find single-line HTML comments outside inline code spans in O(n) time.
 *
 * @param {string} line
 * @param {CodeSpan[]} codeSpans
 * @returns {HtmlComment[]}
 */
export function findHtmlComments(line, codeSpans) {
  /** @type {HtmlComment[]} */
  const out = [];
  let from = 0;
  while (from < line.length) {
    const start = line.indexOf('<!--', from);
    if (start === -1) break;
    const inside = codeSpanAt(codeSpans, start);
    if (inside) {
      from = inside.end;
      continue;
    }
    const close = line.indexOf('-->', start + 4);
    if (close === -1) break;
    out.push({ start, end: close + 3, inner: line.slice(start + 4, close).trim() });
    from = close + 3;
  }
  return out;
}

/**
 * Classify `<!-- hm-external -->` / `<!-- hm-ignore: skill-broken-reference -->` directives on a line.
 *
 * @param {string} line
 * @param {HtmlComment[]} comments
 * @returns {{ startRegion: boolean, endRegion: boolean, lineSuppress: boolean, nextLineSuppress: boolean }}
 */
export function inspectLineDirectives(line, comments) {
  let startRegion = false;
  let endRegion = false;
  let hasLineDirective = false;
  for (const cm of comments) {
    if (DIRECTIVE_START_RE.test(cm.inner)) startRegion = true;
    else if (DIRECTIVE_END_RE.test(cm.inner)) endRegion = true;
    else if (DIRECTIVE_LINE_RE.test(cm.inner)) hasLineDirective = true;
  }
  if (!hasLineDirective) return { startRegion, endRegion, lineSuppress: false, nextLineSuppress: false };
  // Check whether any non-whitespace content exists outside comments on this line.
  let hasOtherText = false;
  let cursor = 0;
  for (const cm of comments) {
    if (line.slice(cursor, cm.start).trim()) {
      hasOtherText = true;
      break;
    }
    cursor = cm.end;
  }
  if (!hasOtherText && line.slice(cursor).trim()) hasOtherText = true;
  return {
    startRegion,
    endRegion,
    lineSuppress: hasOtherText,
    nextLineSuppress: !hasOtherText,
  };
}

/**
 * True if `pos` is inside any HTML comment range (O(log n) binary search).
 *
 * @param {HtmlComment[]} comments
 * @param {number} pos
 * @returns {boolean}
 */
export function isInsideComment(comments, pos) {
  let lo = 0;
  let hi = comments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cm = comments[mid];
    if (pos < cm.start) hi = mid - 1;
    else if (pos >= cm.end) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * True when `start` is the target of a Markdown link `[label](target)`, `[label]( <target> )`,
 * or CommonMark reference link definition `[label]: target` / `[label]: <target>`.
 *
 * @param {string} line
 * @param {number} start
 * @returns {boolean}
 */
export function isMarkdownLinkTarget(line, start) {
  let i = start - 1;
  if (i >= 0 && line[i] === '<') i--;
  while (i >= 0 && (line[i] === ' ' || line[i] === '\t')) i--;
  if (i >= 1 && line[i] === '(' && line[i - 1] === ']') return true;
  if (i >= 3 && line[i] === ':' && line[i - 1] === ']') {
    let lead = 0;
    while (lead < 3 && lead < i && line[lead] === ' ') lead++;
    if (line[lead] !== '[') return false;
    let hasNonSpace = false;
    for (let j = lead + 1; j < i - 1; j++) {
      const ch = line[j];
      if (ch === '\\' && j + 1 < i - 1) {
        j++;
        hasNonSpace = true;
        continue;
      }
      if (ch === '[' || ch === ']') return false;
      if (ch !== ' ' && ch !== '\t') hasNonSpace = true;
    }
    return hasNonSpace;
  }
  return false;
}

/**
 * Find label interior ranges `[...]` of Markdown links targeting external URLs in O(n) time,
 * ignoring brackets that appear inside inline code spans.
 *
 * @param {string} line
 * @param {CodeSpan[]} [codeSpans]
 * @returns {Array<{ start: number, end: number }>}
 */
export function findExternalMarkdownLinkLabels(line, codeSpans = []) {
  /** @type {Array<{ start: number, end: number }>} */
  const out = [];
  let from = 0;
  let floor = 0;
  while (from < line.length) {
    const closeBracket = line.indexOf('](', from);
    if (closeBracket === -1) break;
    if (codeSpans.length > 0) {
      const closeSpan = codeSpanAt(codeSpans, closeBracket);
      if (closeSpan) {
        from = closeSpan.end;
        continue;
      }
    }
    from = closeBracket + 2;
    let targetStart = closeBracket + 2;
    while (targetStart < line.length && (line[targetStart] === ' ' || line[targetStart] === '<')) targetStart++;
    if (!URL_SCHEME_RE.test(line.slice(targetStart, targetStart + 12))) {
      floor = closeBracket + 1;
      continue;
    }
    let openBracket = -1;
    let depth = 0;
    for (let i = closeBracket - 1; i >= floor; i--) {
      if (codeSpans.length > 0) {
        const span = codeSpanAt(codeSpans, i);
        if (span) {
          i = span.start;
          continue;
        }
      }
      const ch = line[i];
      if (ch === ']') {
        depth++;
      } else if (ch === '[') {
        if (depth === 0) {
          openBracket = i;
          break;
        }
        depth--;
      }
    }
    floor = closeBracket + 1;
    if (openBracket !== -1) out.push({ start: openBracket + 1, end: closeBracket });
  }
  return out;
}

/**
 * True if `[idx, end)` is contained within any sorted disjoint `{ start, end }` range (O(log n)).
 *
 * @param {Array<{ start: number, end: number }>} ranges
 * @param {number} idx
 * @param {number} end
 * @returns {boolean}
 */
export function isInsideRange(ranges, idx, end) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const r = ranges[mid];
    if (idx < r.start) hi = mid - 1;
    else if (idx >= r.end) lo = mid + 1;
    else return end <= r.end;
  }
  return false;
}

/**
 * True when a token continues into a template/glob marker (`<name>` or `*.ext`) right after `end`,
 * without mistaking Markdown emphasis (`**scripts/a.js**.` / `*scripts/a.js*.`) or inline HTML tags
 * (`scripts/a.sh<br>` / `<code>scripts/a.sh</code>`) for placeholders.
 *
 * @param {string} line
 * @param {number} end
 * @param {{ inCodeSpan?: boolean }} [opts]
 * @returns {boolean}
 */
export function hasTemplateOrGlobSuffix(line, end, { inCodeSpan = false } = {}) {
  if (end >= line.length) return false;
  const ch = line[end];
  if (ch === '<') {
    const window = line.slice(end + 1, end + 65);
    const close = window.indexOf('>');
    if (close <= 0) return false;
    const inner = window.slice(0, close);
    if (/^\/|\/$|[\s:]/.test(inner)) return false;
    if (HTML_TAG_NAMES.has(inner.toLowerCase())) return false;
    return true;
  }
  if (ch === '*') {
    const next = line[end + 1] || '';
    if (next === '*') {
      const afterStars = line[end + 2] || '';
      if (inCodeSpan) return (end > 0 && line[end - 1] === '/') || /[A-Za-z0-9._/*-]/.test(afterStars);
      // Double-star glob (`scripts/sub/**`, `scripts/build**.sh`) vs closing bold (`**scripts/a.js**.`).
      if ((end > 0 && line[end - 1] === '/') || /[A-Za-z0-9_/-]/.test(afterStars)) return true;
      return afterStars === '.' && /[A-Za-z0-9]/.test(line[end + 3] || '');
    }
    if (next === '.') {
      // Extension glob (`references/api-*.md`) vs closing italic before a period (`*scripts/a.js*.`).
      return inCodeSpan || /[A-Za-z0-9]/.test(line[end + 2] || '');
    }
    return /[A-Za-z0-9_/-]/.test(next);
  }
  return false;
}

/**
 * True when a candidate path contains a `..` traversal segment (decoded or raw).
 *
 * @param {string} link
 * @returns {boolean}
 */
export function hasTraversalSegment(link) {
  if (!link.includes('..') && !link.includes('%')) return false;
  let decoded = link;
  try {
    decoded = decodeURIComponent(link);
  } catch {
    // Malformed percent-encoding: fall back to raw string check.
  }
  const sep = process.platform === 'win32' ? /[\\/]/ : '/';
  return link.split(sep).includes('..') || decoded.split(sep).includes('..');
}

/**
 * True if `raw` looks like a GitHub/Git `owner/repo` slug rather than a local file path.
 *
 * @param {string} raw
 * @param {{ explicitRepoWord?: boolean }} [opts]
 * @returns {boolean}
 */
export function isExternalRepoSlug(raw, { explicitRepoWord = false } = {}) {
  if (typeof raw !== 'string') return false;
  let s = raw.trim();
  if (s.startsWith('`') && s.endsWith('`') && s.length >= 2) s = s.slice(1, -1).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim();
  while (s.length > 0 && /[.,;:!?)]$/.test(s)) s = s.slice(0, -1);
  if (s.endsWith("'s") || s.endsWith('\u2019s')) s = s.slice(0, -2);
  const slash = s.indexOf('/');
  if (slash <= 0 || s.indexOf('/', slash + 1) !== -1) return false;
  const owner = s.slice(0, slash);
  const repo = s.slice(slash + 1);
  if (!REPO_OWNER_RE.test(owner) || !REPO_NAME_RE.test(repo)) return false;
  if (repo === '.' || repo === '..' || repo.endsWith('.')) return false;
  if (NON_REPO_OWNERS.has(owner.toLowerCase())) return false;
  if (!explicitRepoWord) {
    const dot = repo.lastIndexOf('.');
    if (dot > 0 && COMMON_FILE_EXTS.has(repo.slice(dot + 1).toLowerCase())) return false;
  }
  return true;
}

/**
 * Check whether the start of `rest` names an external repository (slug, Markdown link to remote URL,
 * remote URL, or explicit phrase like "another repo" / "the target repository").
 *
 * @param {string} rest
 * @returns {boolean}
 */
function startsWithExternalRepoTarget(rest) {
  let s = rest.slice(0, 240).trimStart();
  if (!s) return false;
  if (EXTERNAL_REPO_PHRASE_RE.test(s)) return true;
  if (REMOTE_URL_PREFIX_RE.test(s)) return true;

  let explicitRepoWord = false;
  if (/^the\s+/i.test(s)) s = s.replace(/^the\s+/i, '');
  if (/^(?:github\s+|gitlab\s+|external\s+|separate\s+|other\s+|target\s+|upstream\s+|remote\s+)?repo(?:sitory)?\s+/i.test(s)) {
    explicitRepoWord = true;
    s = s.replace(/^(?:github\s+|gitlab\s+|external\s+|separate\s+|other\s+|target\s+|upstream\s+|remote\s+)?repo(?:sitory)?\s+/i, '');
  }
  if (REMOTE_URL_PREFIX_RE.test(s)) return true;

  // Markdown link target: [label](https://...)
  if (s.startsWith('[')) {
    const close = s.indexOf('](');
    if (close > 0 && close < 120) {
      const urlStart = s.slice(close + 2, close + 18).trimStart().replace(/^</, '');
      if (URL_SCHEME_RE.test(urlStart)) return true;
    }
  }

  // Backticked or bare `owner/repo` token (optionally followed by `repo`/`repository`).
  // Require backticks or an explicit `repo`/`repository` cue for bare slugs so ordinary prose
  // slash-pairs (e.g. `In TypeScript/JavaScript projects, run scripts/build.sh`) are not suppressed.
  let isBackticked = false;
  let token = '';
  let afterToken = '';
  if (s.startsWith('`')) {
    const closeTick = s.indexOf('`', 1);
    if (closeTick > 1 && closeTick < 160) {
      isBackticked = true;
      token = s.slice(1, closeTick);
      afterToken = s.slice(closeTick + 1);
    }
  } else {
    let end = 0;
    while (end < s.length && end < 160 && !/[\s()[\]{}<>"'`]/.test(s[end])) end++;
    token = s.slice(0, end);
    afterToken = s.slice(end);
  }
  if (!token) return false;
  if (REMOTE_URL_PREFIX_RE.test(token.trim())) return true;
  if (/^\s+repo(?:sitory)?\b/i.test(afterToken)) explicitRepoWord = true;
  if (!isBackticked && !explicitRepoWord) return false;
  return isExternalRepoSlug(token, { explicitRepoWord });
}

/**
 * Extract the sentence containing `anchor` on `line`, without splitting on periods inside code spans,
 * URLs, or common abbreviations (`e.g.`, `i.e.`, `etc.`).
 *
 * @param {string} line
 * @param {number} anchor
 * @param {CodeSpan[]} codeSpans
 * @returns {{ text: string, offset: number }}
 */
export function extractSentence(line, anchor, codeSpans) {
  /** @param {number} i */
  const isSentenceBreak = (i) => {
    const ch = line[i];
    if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== ';') return false;
    const next = line[i + 1];
    if (next !== ' ' && next !== '\t') return false;
    if (codeSpans.length > 0 && codeSpanAt(codeSpans, i)) return false;
    if (ch === '.') {
      const prev = line.slice(Math.max(0, i - 5), i + 1).toLowerCase();
      if (/(?:^|[\s(])(?:e\.g\.|i\.e\.|etc\.|vs\.)$/.test(prev)) return false;
    }
    return true;
  };
  const minStart = Math.max(0, anchor - MAX_SENTENCE_LOOK);
  let start = minStart;
  for (let i = anchor - 1; i >= minStart; i--) {
    if (isSentenceBreak(i)) {
      start = i + 1;
      break;
    }
  }
  const maxEnd = Math.min(line.length, anchor + MAX_SENTENCE_LOOK);
  let end = maxEnd;
  for (let i = anchor; i < maxEnd; i++) {
    if (isSentenceBreak(i)) {
      end = i + 1;
      break;
    }
  }
  return { text: line.slice(start, end), offset: start };
}

const QUALIFIER_PAREN_RE = /^\s*\((?!\s*(?:hosted|lives?|located|shipped|maintained|provided|defined|stored|from|in|inside|within|under|of|via)\b)[^()`\r\n]{1,32}\)/i;

/**
 * Skip sibling path items (` / \`scripts/b.sh\``, `, \`scripts/b.sh\``, ` or \`scripts/b.sh\``,
 * `(or \`scripts/b.sh\`)`, optional short qualifiers like `(Windows)`) at the start of `after`,
 * bounded to at most 8 steps.
 *
 * @param {string} after
 * @returns {string}
 */
function skipSiblingPathList(after) {
  let rest = after.slice(0, 1024);
  for (let step = 0; step < 8; step++) {
    const qual = QUALIFIER_PAREN_RE.exec(rest);
    if (qual) {
      rest = rest.slice(qual[0].length);
      continue;
    }
    const m = /^\s*(?:\/|\||,(?:\s*(?:or|and)\b)?|\bor\b|\band\b)\s*/i.exec(rest);
    if (!m) {
      // Optional parenthetical alternative like `(or \`scripts/b.sh\`)`.
      const paren = /^\s*\(\s*(?:or|and)?\s*`[^`\r\n]{1,160}`\s*\)/i.exec(rest);
      if (paren) {
        rest = rest.slice(paren[0].length);
        continue;
      }
      break;
    }
    const next = rest.slice(m[0].length);
    if (next.startsWith('`')) {
      const close = next.indexOf('`', 1);
      if (close > 1 && close < 180) {
        const body = next.slice(1, close);
        if (body.includes('scripts/') || body.includes('references/')) {
          rest = next.slice(close + 1);
          continue;
        }
      }
    } else {
      const bare = /^(?:\.\/)?(?:scripts|references)\/[^\s,;)("'<>`]{1,160}/.exec(next);
      if (bare) {
        rest = next.slice(bare[0].length);
        continue;
      }
    }
    break;
  }
  return rest;
}

/**
 * Return the substring of `text` after the last sequential/contrastive clause boundary
 * (`, then`, `, but`, `, however`, etc.) so cues in an earlier clause do not bleed over.
 *
 * @param {string} text
 * @returns {string}
 */
function sliceAfterClauseBoundary(text) {
  CLAUSE_BOUNDARY_RE.lastIndex = 0;
  let clauseBreak = -1;
  let cm;
  while ((cm = CLAUSE_BOUNDARY_RE.exec(text)) !== null) clauseBreak = cm.index + cm[0].length;
  return clauseBreak !== -1 ? text.slice(clauseBreak) : text;
}

/**
 * True when `start` is directly preceded by an external `owner/repo:` prefix (strict O(1) bounded scan).
 *
 * @param {string} line
 * @param {number} start
 * @returns {boolean}
 */
export function isColonExternalRepoPrefix(line, start) {
  if (start <= 0 || line[start - 1] !== ':') return false;
  const minPos = Math.max(0, start - 1 - MAX_REPO_SLUG_LEN - 2);
  let tokStart = start - 1;
  while (tokStart > minPos && !/[\s()[\]{}<>"'`]/.test(line[tokStart - 1])) tokStart--;
  if (tokStart > 0 && !/[\s()[\]{}<>"'`]/.test(line[tokStart - 1])) return false;
  return isExternalRepoSlug(line.slice(tokStart, start - 1));
}

/**
 * True when a non-Markdown-link path mention on `line` is attributed to an external repository.
 *
 * @param {{ line: string, start: number, end: number, codeSpan: CodeSpan | null, codeSpans: CodeSpan[], sentence?: { text: string, offset: number } }} ctx
 * @returns {boolean}
 */
export function isExternalRepoReference({ line, start, end, codeSpan, codeSpans, sentence }) {
  // 1. Colon-prefixed repo spec: `owner/repo:scripts/foo.sh`
  if (isColonExternalRepoPrefix(line, start)) return true;

  const refStart = codeSpan ? codeSpan.start : start;
  const refEnd = codeSpan ? codeSpan.end : end;
  const sent = sentence || extractSentence(line, refStart, codeSpans);
  const relStart = refStart - sent.offset;
  const relEnd = Math.min(sent.text.length, refEnd - sent.offset);

  // 2. Attribution directly AFTER the path (or sibling path list):
  //    `run \`scripts/a.ps1\` / \`scripts/a.sh\` from \`owner/repo\``
  //    `run \`scripts/a.sh\` (from \`owner/repo\`)`
  const afterSiblings = skipSiblingPathList(sent.text.slice(relEnd)).trimStart();
  const afterCandidate = afterSiblings.startsWith('(') ? afterSiblings.slice(1).trimStart() : afterSiblings;
  const afterPrep = /^(?:hosted\s+in|lives?\s+in|located\s+in|shipped\s+in|maintained\s+in|provided\s+by|defined\s+in|stored\s+in|from|in|inside|within|under|of|via)\s+/i.exec(afterCandidate);
  if (afterPrep && startsWithExternalRepoTarget(afterCandidate.slice(afterPrep[0].length))) {
    return true;
  }

  // 3. Attribution BEFORE the path in the same clause/sentence:
  //    `From \`owner/repo\`, run \`scripts/a.sh\`.`
  //    `\`owner/repo\`'s \`scripts/a.sh\``
  //    Stop at sequential/contrastive clause boundaries (`, then`, `, but`, etc.) so an earlier repo does not bleed over.
  const before = sliceAfterClauseBoundary(sent.text.slice(0, relStart));
  const beforeTail = before.slice(-200);
  const possMatch = /(`[^`\r\n]{3,160}`|[A-Za-z0-9_.-]{2,40}\/[A-Za-z0-9_.-]{2,100})(?:'s|\u2019s)\s*$/.exec(beforeTail);
  if (possMatch && isExternalRepoSlug(possMatch[1])) return true;

  ATTRIBUTION_PREP_RE.lastIndex = 0;
  let m;
  while ((m = ATTRIBUTION_PREP_RE.exec(before)) !== null) {
    const tail = before.slice(m.index + m[0].length, m.index + m[0].length + 240);
    if (startsWithExternalRepoTarget(tail)) return true;
  }
  return false;
}

/**
 * Strip balanced single-level `(...)` groups from `text` so parentheticals like `(e.g. ESLint)`
 * earlier in a sentence do not bleed into a later clause.
 *
 * @param {string} text
 * @returns {string}
 */
function stripClosedParens(text) {
  let out = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth > 0) depth--;
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

/**
 * True when `link` itself is an ellipsis or generic placeholder filename (O(1), no line scan).
 *
 * @param {string} link
 * @returns {boolean}
 */
export function isPlaceholderLink(link) {
  // 0. Ellipsis placeholder inside a prose path (e.g. `scripts/....sh`).
  if (link.includes('...') || link.includes('\u2026')) return true;

  // 1. Generic placeholder filename stems (e.g. `scripts/tool.sh`, `scripts/tool.js`, `scripts/foo.sh`).
  const base = link.slice(link.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  const stem = (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
  if (PLACEHOLDER_STEMS.has(stem)) return true;
  return link.startsWith('scripts/') && SCRIPT_PLACEHOLDER_STEMS.has(stem);
}

/**
 * True when a non-Markdown-link path mention is an illustrative / generic placeholder example.
 *
 * @param {{ line: string, link: string, start: number, codeSpan: CodeSpan | null, codeSpans: CodeSpan[], sentence?: { text: string, offset: number } }} ctx
 * @returns {boolean}
 */
export function isIllustrativeReference({ line, link, start, codeSpan, codeSpans, sentence }) {
  if (isPlaceholderLink(link)) return true;

  // 2. Explicit example / illustrative cue in the enclosing parenthetical or same sentence before the link.
  const refStart = codeSpan ? codeSpan.start : start;
  const sent = sentence || extractSentence(line, refStart, codeSpans);
  const relStart = refStart - sent.offset;
  const before = sent.text.slice(0, relStart);

  // Check if the mention is inside an open `(...)` that starts with an example cue like `(e.g., ...)`.
  let depth = 0;
  let openParen = -1;
  for (let i = before.length - 1; i >= 0; i--) {
    if (before[i] === ')') depth++;
    else if (before[i] === '(') {
      if (depth === 0) {
        openParen = i;
        break;
      }
      depth--;
    }
  }
  if (openParen !== -1) {
    const inParen = before.slice(openParen);
    const parenTail = sliceAfterClauseBoundary(inParen);
    if (parenTail === inParen && PAREN_EXAMPLE_START_RE.test(inParen)) return true;
  }

  // Check the current clause prefix outside closed parentheticals for explicit example cues.
  const outsideParens = stripClosedParens(before);
  const clauseTail = sliceAfterClauseBoundary(outsideParens);
  return EXAMPLE_CUE_RE.test(clauseTail);
}

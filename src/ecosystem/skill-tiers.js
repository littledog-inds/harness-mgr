// Skill progressive-disclosure measurement (#742).
// Tier 1: frontmatter `name` + `description`, which harnesses load at startup for every
// auto-invocable skill. Tier 2: the SKILL.md body, loaded when the skill runs. Tier 3: files under
// `references/` and `scripts/`, loaded only when the body asks for them.
// Read-only and bounded: no symlink is followed out of a skill directory, and no remote path is probed.

import fs from 'node:fs';
import path from 'node:path';
import { classifyDirentSync } from '../dirent-kind.js';
import { readFileBoundedSingleFd } from '../diff.js';
import { isPathInsideDir, lstatSafe } from '../fs-safe.js';
import { normalizeFsPath } from '../platform.js';
import { MAX_ECO_READ_BYTES, hashTextNormalized, resolveLocalPathSafe } from './shared.js';
import { splitFrontmatter } from '../parsers/frontmatter.js';
import { stripYamlScalar } from '../parsers/yaml.js';
import { parseSkillFrontmatter } from './skill-frontmatter.js';
import {
  codeSpanAt,
  extractSentence,
  findExternalMarkdownLinkLabels,
  findInlineCodeSpans,
  hasTemplateOrGlobSuffix,
  hasTraversalSegment,
  inspectLineDirectives,
  isColonExternalRepoPrefix,
  isExternalRepoReference,
  isIllustrativeReference,
  isInsideRange,
  isMarkdownLinkTarget,
  isPlaceholderLink,
  scanLineTokens,
} from './skill-link-context.js';

export const TIER3_DIRS = Object.freeze(['references', 'scripts']);
const MAX_TIER3_DEPTH = 6;
const MAX_TIER3_ENTRIES = 1000;
const MAX_TIER3_FILE_READ_BYTES = 512 * 1024;
// Line counts stop (and `capped` is set) past this per-skill read budget; bytes and tokens still count every walked file.
const MAX_TIER3_TOTAL_READ_BYTES = 2 * 1024 * 1024;
const MAX_REFERENCE_LINKS = 64;
const MAX_REFERENCE_SPEC_LEN = 512;
const MAX_WORKSPACE_SKILLS = 1024;

// Same semantics as `countRuleLines` / `estimateRuleTokens` in rules.js. Kept local so `scanSkills`
// (which imports this module) does not load the rules scanner (#269 startup-scan budget).
/** @param {string} text */
function countRuleLines(text) {
  if (typeof text !== 'string' || !text) return 0;
  const trimmedEnd = text.endsWith('\r\n') ? text.slice(0, -2) : text.endsWith('\n') ? text.slice(0, -1) : text;
  return trimmedEnd ? trimmedEnd.split(/\r?\n/).length : 0;
}
/** @param {number} bytes */
function estimateRuleTokens(bytes) {
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes / 4) : 0;
}

/**
 * Workspace skill roots that `hm skills lint` and `hm doctor --project` read, and the harnesses that load each.
 * @type {ReadonlyArray<{ rel: string[], label: string, harnessIds: string[] }>}
 */
export const WORKSPACE_SKILL_ROOTS = Object.freeze([
  { rel: ['.claude', 'skills'], label: '.claude/skills', harnessIds: ['claude', 'opencode'] },
  { rel: ['.agents', 'skills'], label: '.agents/skills', harnessIds: ['codex', 'gemini', 'opencode'] },
  { rel: ['.codex', 'skills'], label: '.codex/skills', harnessIds: ['codex'] },
  { rel: ['.gemini', 'skills'], label: '.gemini/skills', harnessIds: ['gemini'] },
  { rel: ['.opencode', 'skills'], label: '.opencode/skills', harnessIds: ['opencode'] },
  { rel: ['.cursor', 'skills'], label: '.cursor/skills', harnessIds: ['cursor'] },
]);

/**
 * @typedef {{ chars: number, bytes: number, lines: number, estimatedTokens: number }} TierSize
 * @typedef {{ link: string, line: number, reason: 'missing' | 'outside-skill' }} DanglingReference
 * @typedef {{
 *   name: string,
 *   description: string,
 *   rawDescriptionChars?: number,
 *   hasFrontmatter: boolean,
 *   disableModelInvocation: boolean,
 *   paths: string[],
 *   tier1: TierSize,
 *   tier2: TierSize,
 *   tier3: { files: number, bytes: number, lines: number, estimatedTokens: number, referencesFiles: number, scriptsFiles: number, symlinksSkipped: number, capped: boolean },
 *   hasReferencesDir: boolean,
 *   danglingReferences: DanglingReference[],
 *   truncated: boolean,
 *   contentHash?: string | null,
 * }} SkillDisclosure
 */

/**
 * @param {string} text
 * @returns {TierSize}
 */
/**
 * Count Unicode code points, not UTF-16 code units, so an emoji counts as one character.
 *
 * @param {string} text
 * @returns {number}
 */
export function countChars(text) {
  let n = 0;
  for (const _ of typeof text === 'string' ? text : '') n++;
  return n;
}

function measureText(text) {
  const bytes = Buffer.byteLength(text, 'utf8');
  return { chars: countChars(text), bytes, lines: countRuleLines(text), estimatedTokens: estimateRuleTokens(bytes) };
}

/**
 * Parse a YAML `paths:` value: an inline flow list, a comma-separated scalar, or block `- item` lines.
 *
 * @param {string} rawVal
 * @param {string[]} blockItems
 * @returns {string[]}
 */
function parsePathsValue(rawVal, blockItems) {
  const val = rawVal.trim();
  /** @type {string[]} */
  let parts = [];
  if (val.startsWith('[') && val.endsWith(']')) parts = val.slice(1, -1).split(',');
  else if (val) parts = val.split(',');
  else parts = blockItems;
  return parts.map((p) => stripYamlScalar(p.trim())).filter((p) => typeof p === 'string' && p.length > 0);
}

/**
 * Split SKILL.md text into frontmatter facts that decide disclosure and the body text.
 *
 * @param {string} text
 * @param {string} [fallbackName]
 * @returns {{ name: string, description: string, hasFrontmatter: boolean, disableModelInvocation: boolean, paths: string[], body: string, bodyStartLine: number }}
 */
export function parseSkillDisclosure(text, fallbackName = 'unknown') {
  const src = typeof text === 'string' ? text.replace(/^﻿/, '') : '';
  const meta = parseSkillFrontmatter(src, fallbackName);
  const out = {
    name: meta.name,
    description: meta.description || '',
    hasFrontmatter: false,
    disableModelInvocation: false,
    paths: /** @type {string[]} */ ([]),
    body: src,
    bodyStartLine: 1,
  };
  const parts = splitFrontmatter(src, { allowEllipsisClose: false, allowLeadingIndent: true });
  if (!parts.hasFrontmatter || parts.unclosed) return out;
  out.hasFrontmatter = true;
  out.body = parts.bodyLines.join('\n');
  out.bodyStartLine = parts.bodyStartLine;
  const fmLines = parts.fmLines;
  for (let i = 0; i < fmLines.length; i++) {
    const raw = fmLines[i];
    if (raw.length === 0 || raw[0] === ' ' || raw[0] === '\t' || raw[0] === '#') continue;
    const colon = raw.indexOf(':');
    if (colon <= 0) continue;
    const key = raw.slice(0, colon).trim().toLowerCase();
    const afterColon = raw.slice(colon + 1);
    const commentIdx = afterColon.search(/[ \t]#/);
    const rawVal = commentIdx === -1 ? afterColon : afterColon.slice(0, commentIdx);
    if (key === 'disable-model-invocation') {
      out.disableModelInvocation = stripYamlScalar(rawVal.trim()).toLowerCase() === 'true';
    } else if (key === 'paths') {
      /** @type {string[]} */
      const blockItems = [];
      for (let j = i + 1; j < fmLines.length; j++) {
        const t = fmLines[j].trim();
        if (!t) continue;
        if (!t.startsWith('- ')) break;
        blockItems.push(t.slice(2));
      }
      out.paths = parsePathsValue(rawVal, blockItems);
    }
  }
  return out;
}

/** Characters that end a link target in Markdown prose. */
const LINK_TERMINATORS = new Set([' ', '\t', ')', '`', "'", '"', '<', '>', ']', '#', '?', '|', '*']);
/** Characters allowed directly before a `references/` link. */
const LINK_PREFIXES = new Set(['(', '`', '"', "'", '[', '<', '>', '*', ' ', '\t', ':']);
const MAX_PARAGRAPH_WINDOW = 1024;

/**
 * @typedef {{
 *   inFence: boolean,
 *   maskedLine: string,
 *   codeSpans: import('./skill-link-context.js').CodeSpan[],
 *   lineSuppressed: boolean,
 *   blockquoteDepth: number,
 *   bqPrefixLen: number,
 *   hasPipe: boolean,
 *   isStandaloneBlock: boolean,
 *   startsNewBlock: boolean,
 *   paragraphCtx: { text: string, lineOffset: number, codeSpans: import('./skill-link-context.js').CodeSpan[] } | null,
 * }} Tier3LineState
 */

/**
 * True when `s` is a CommonMark thematic break (`---`, `***`, `___`) or Setext underline (`===`)
 * in strict O(n) time without regex backtracking.
 *
 * @param {string} s
 * @returns {boolean}
 */
function isThematicOrSetextLine(s) {
  if (!s) return false;
  const marker = s[0];
  if (marker !== '-' && marker !== '*' && marker !== '_' && marker !== '=') return false;
  let count = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === marker) {
      count++;
    } else if (ch === ' ' || ch === '\t') {
      if (marker === '=') {
        for (let j = i + 1; j < s.length; j++) {
          if (s[j] !== ' ' && s[j] !== '\t') return false;
        }
        break;
      }
    } else {
      return false;
    }
  }
  return marker === '=' ? count >= 1 : count >= 3;
}

/**
 * True when `s` is a GFM table delimiter row (e.g. `--- | ---`, `| :---: | ---: |`) in O(n) time.
 *
 * @param {string} s
 * @returns {boolean}
 */
function isTableDelimiterLine(s) {
  let hasPipe = false;
  let hasDash = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '|') hasPipe = true;
    else if (ch === '-') hasDash = true;
    else if (ch !== ':' && ch !== ' ' && ch !== '\t') return false;
  }
  return hasPipe && hasDash;
}

/**
 * True when `maskedLine` contains an unescaped `|` outside inline code spans from `startPos` onward.
 *
 * @param {string} maskedLine
 * @param {import('./skill-link-context.js').CodeSpan[]} codeSpans
 * @param {number} startPos
 * @returns {boolean}
 */
function hasUnquotedPipe(maskedLine, codeSpans, startPos) {
  let from = startPos;
  while (from < maskedLine.length) {
    const pipe = maskedLine.indexOf('|', from);
    if (pipe === -1) return false;
    const span = codeSpans.length > 0 ? codeSpanAt(codeSpans, pipe) : null;
    if (span) {
      from = span.end;
      continue;
    }
    if (pipe > 0 && maskedLine[pipe - 1] === '\\') {
      from = pipe + 1;
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Inspect leading blockquote markers and block-boundary syntax on a comment-masked Markdown line.
 *
 * @param {string} maskedLine
 * @param {import('./skill-link-context.js').CodeSpan[]} codeSpans
 * @returns {{ blockquoteDepth: number, bqPrefixLen: number, hasPipe: boolean, isStandaloneBlock: boolean, startsNewBlock: boolean }}
 */
function classifyMarkdownLine(maskedLine, codeSpans) {
  let pos = 0;
  let blockquoteDepth = 0;
  while (pos < maskedLine.length) {
    let spaces = 0;
    while (spaces < 3 && pos + spaces < maskedLine.length && maskedLine[pos + spaces] === ' ') spaces++;
    if (pos + spaces < maskedLine.length && maskedLine[pos + spaces] === '>') {
      blockquoteDepth++;
      pos += spaces + 1;
      if (pos < maskedLine.length && maskedLine[pos] === ' ') pos++;
    } else {
      break;
    }
  }
  const inner = maskedLine.slice(pos);
  const innerTrim = inner.trimStart();
  const isBlank = innerTrim.length === 0;
  const isHeading = /^#{1,6}(?:\s|$)/.test(innerTrim);
  const isThematicOrSetext = isThematicOrSetextLine(innerTrim);
  const hasPipe = maskedLine.indexOf('|', pos) !== -1 && hasUnquotedPipe(maskedLine, codeSpans, pos);
  const isTableRow = innerTrim.startsWith('|') || (hasPipe && isTableDelimiterLine(innerTrim));
  const isRefDef = /^ {0,3}\[[^\]\r\n]+\]:/.test(inner);
  const isListStart = /^(?:[-*+]|\d{1,9}[.)])\s+/.test(innerTrim);
  const isStandaloneBlock = isBlank || isHeading || isThematicOrSetext || isTableRow || isRefDef;
  return {
    blockquoteDepth,
    bqPrefixLen: pos,
    hasPipe,
    isStandaloneBlock,
    startsNewBlock: isStandaloneBlock || isListStart,
  };
}

/**
 * True when `cur` is a soft-wrapped continuation of `prev` within the same Markdown paragraph/list item.
 *
 * @param {Tier3LineState} prev
 * @param {Tier3LineState} cur
 * @returns {boolean}
 */
function canJoinSoftLines(prev, cur) {
  if (prev.inFence || cur.inFence) return false;
  if (prev.lineSuppressed || cur.lineSuppressed) return false;
  if (prev.isStandaloneBlock || cur.startsNewBlock) return false;
  if (prev.hasPipe && cur.hasPipe) return false;
  return prev.blockquoteDepth === cur.blockquoteDepth;
}

/**
 * Create a lazy sequential line/paragraph scanner for `extractTier3Links` so each line is
 * tokenized at most once while preserving fence, multiline HTML comment, and opt-out directive state.
 *
 * @param {string[]} lines
 * @returns {{ getLineState: (idx: number) => Tier3LineState, getParagraphContext: (li: number) => { text: string, lineOffset: number, codeSpans: import('./skill-link-context.js').CodeSpan[] } }}
 */
function createTier3LineScanner(lines) {
  /** @type {string | null} opening fence delimiter (``` or ~~~, 3+ chars) */
  let fence = null;
  let inHtmlComment = false;
  let inExternalRegion = false;
  let suppressNextLine = false;
  /** @type {Tier3LineState[]} */
  const lineStates = [];

  /** @param {string} line @param {boolean} carryComment */
  const pushProseState = (line, carryComment) => {
    const tok = scanLineTokens(line, carryComment);
    inHtmlComment = tok.inHtmlComment;
    const dirState = tok.comments.length > 0 ? inspectLineDirectives(line, tok.comments) : null;
    if (dirState?.startRegion) inExternalRegion = true;
    const lineSuppressed = inExternalRegion || Boolean(dirState?.lineSuppress) || suppressNextLine;
    if (dirState?.endRegion) inExternalRegion = false;
    if (dirState?.nextLineSuppress) suppressNextLine = true;
    else if (suppressNextLine && tok.maskedLine.trim().length > 0) suppressNextLine = false;
    lineStates.push({
      inFence: false,
      maskedLine: tok.maskedLine,
      codeSpans: tok.codeSpans,
      lineSuppressed,
      ...classifyMarkdownLine(tok.maskedLine, tok.codeSpans),
      paragraphCtx: null,
    });
  };

  const pushFenceState = () => {
    lineStates.push({
      inFence: true,
      maskedLine: '',
      codeSpans: [],
      lineSuppressed: true,
      blockquoteDepth: 0,
      bqPrefixLen: 0,
      hasPipe: false,
      isStandaloneBlock: true,
      startsNewBlock: true,
      paragraphCtx: null,
    });
  };

  /** @param {number} targetIdx */
  const getLineState = (targetIdx) => {
    while (lineStates.length <= targetIdx) {
      const line = lines[lineStates.length];
      if (inHtmlComment) {
        pushProseState(line, true);
        continue;
      }
      const trimmed = line.trimStart();
      const fenceMatch = /^(?:`{3,}|~{3,})/.exec(trimmed);
      if (fence === null) {
        if (fenceMatch) {
          fence = fenceMatch[0];
          // A pending `<!-- hm-external -->` applies to this fenced block and must not leak past it.
          suppressNextLine = false;
          pushFenceState();
          continue;
        }
      } else {
        // CommonMark: a closing fence uses the same character, is at least as long, and has nothing after it.
        const delim = fenceMatch ? fenceMatch[0] : '';
        if (delim && delim[0] === fence[0] && delim.length >= fence.length && !trimmed.slice(delim.length).trim()) fence = null;
        pushFenceState();
        continue;
      }
      pushProseState(line, false);
    }
    return lineStates[targetIdx];
  };

  /** @param {number} li */
  const getParagraphContext = (li) => {
    const state = getLineState(li);
    if (state.paragraphCtx) return state.paragraphCtx;
    if (state.maskedLine.length > MAX_PARAGRAPH_WINDOW * 2 || state.isStandaloneBlock) {
      state.paragraphCtx = { text: state.maskedLine, lineOffset: 0, codeSpans: state.codeSpans };
      return state.paragraphCtx;
    }
    let pStart = li;
    let beforeLen = 0;
    while (pStart > 0) {
      const prev = getLineState(pStart - 1);
      if (!canJoinSoftLines(prev, lineStates[pStart])) break;
      if (beforeLen + prev.maskedLine.length + 1 > MAX_PARAGRAPH_WINDOW) break;
      beforeLen += prev.maskedLine.length + 1;
      pStart--;
    }
    let pEnd = li;
    let afterLen = 0;
    while (pEnd + 1 < lines.length) {
      const next = getLineState(pEnd + 1);
      if (!canJoinSoftLines(lineStates[pEnd], next)) break;
      if (afterLen + next.maskedLine.length + 1 > MAX_PARAGRAPH_WINDOW) break;
      afterLen += next.maskedLine.length + 1;
      pEnd++;
    }
    if (pStart === li && pEnd === li) {
      state.paragraphCtx = { text: state.maskedLine, lineOffset: 0, codeSpans: state.codeSpans };
      return state.paragraphCtx;
    }
    let text = '';
    let lineOffset = 0;
    for (let j = pStart; j <= pEnd; j++) {
      if (j > pStart) text += ' ';
      if (j === li) lineOffset = text.length;
      const st = lineStates[j];
      if (j > pStart && st.bqPrefixLen > 0) text += ' '.repeat(st.bqPrefixLen) + st.maskedLine.slice(st.bqPrefixLen);
      else text += st.maskedLine;
    }
    const ctxCodeSpans = text.includes('`') ? findInlineCodeSpans(text) : [];
    state.paragraphCtx = { text, lineOffset, codeSpans: ctxCodeSpans };
    return state.paragraphCtx;
  };

  return { getLineState, getParagraphContext };
}

/**
 * Find `references/...` and `scripts/...` link targets in a SKILL.md body, skipping fenced code,
 * HTML comments (single- and multi-line), external-repo attributions, illustrative/placeholder
 * examples, and lines marked with `<!-- hm-external -->`. Linear scan (no regex backtracking).
 *
 * @param {string} body
 * @param {number} [firstLine] 1-based line number of the body's first line in SKILL.md
 * @returns {Array<{ link: string, line: number }>}
 */
export function extractTier3Links(body, firstLine = 1) {
  /** @type {Array<{ link: string, line: number }>} */
  const out = [];
  const seen = new Set();
  if (typeof body !== 'string' || !body) return out;
  const lines = body.split(/\r?\n/);
  const { getLineState, getParagraphContext } = createTier3LineScanner(lines);

  for (let li = 0; li < lines.length && out.length < MAX_REFERENCE_LINKS; li++) {
    const state = getLineState(li);
    if (state.inFence) continue;
    const maskedLine = state.maskedLine;
    if (!maskedLine.includes('/')) continue;
    const codeSpans = state.codeSpans;
    const externalLinkLabels = maskedLine.includes('](') ? findExternalMarkdownLinkLabels(maskedLine, codeSpans) : [];
    for (const dir of TIER3_DIRS) {
      const needle = `${dir}/`;
      let from = 0;
      while (from < maskedLine.length) {
        const idx = maskedLine.indexOf(needle, from);
        if (idx === -1) break;
        from = idx + needle.length;
        let start = idx;
        if (idx >= 2 && maskedLine[idx - 1] === '/' && maskedLine[idx - 2] === '.') start = idx - 2;
        const before = start > 0 ? maskedLine[start - 1] : ' ';
        if (!LINK_PREFIXES.has(before)) continue;
        let end = idx + needle.length;
        while (end < maskedLine.length && !LINK_TERMINATORS.has(maskedLine[end]) && end - idx < MAX_REFERENCE_SPEC_LEN) end++;
        let link = maskedLine.slice(idx, end);
        while (link.length > needle.length && /[.,:;!]$/.test(link)) link = link.slice(0, -1);
        const trimmedEnd = idx + link.length;
        if (
          link.length <= needle.length ||
          link.includes('{') ||
          link.includes('$') ||
          link.includes('<') ||
          link.includes('>') ||
          link.includes('*')
        ) {
          continue;
        }
        if (seen.has(link)) continue;
        if (externalLinkLabels.length > 0 && isInsideRange(externalLinkLabels, idx, trimmedEnd)) continue;
        if (!hasTraversalSegment(link)) {
          const lineCodeSpan = codeSpans.length > 0 ? codeSpanAt(codeSpans, idx) : null;
          if (hasTemplateOrGlobSuffix(maskedLine, end, { inCodeSpan: Boolean(lineCodeSpan) })) continue;
          if (state.lineSuppressed) continue;
          if (lineCodeSpan || !isMarkdownLinkTarget(maskedLine, start)) {
            if (isPlaceholderLink(link) || isColonExternalRepoPrefix(maskedLine, start)) continue;
            const para = getParagraphContext(li);
            const ctxIdx = para.lineOffset + idx;
            const ctxStart = para.lineOffset + start;
            const ctxEnd = para.lineOffset + trimmedEnd;
            const ctxCodeSpan = para.codeSpans.length > 0 ? codeSpanAt(para.codeSpans, ctxIdx) : null;
            const sentence = extractSentence(para.text, ctxCodeSpan ? ctxCodeSpan.start : ctxStart, para.codeSpans);
            if (isExternalRepoReference({ line: para.text, start: ctxStart, end: ctxEnd, codeSpan: ctxCodeSpan, codeSpans: para.codeSpans, sentence })) continue;
            if (isIllustrativeReference({ line: para.text, link, start: ctxStart, codeSpan: ctxCodeSpan, codeSpans: para.codeSpans, sentence })) continue;
          }
        }
        seen.add(link);
        out.push({ link, line: firstLine + li });
        if (out.length >= MAX_REFERENCE_LINKS) break;
      }
    }
  }
  return out;
}

/**
 * Check `references/` and `scripts/` links against the skill directory. A link that leaves the
 * directory (`references/../../x`) counts as dangling without touching the outside path.
 *
 * @param {string} body
 * @param {string} skillRealDir
 * @param {number} [firstLine]
 * @returns {DanglingReference[]}
 */
export function findDanglingTier3Links(body, skillRealDir, firstLine = 1) {
  /** @type {DanglingReference[]} */
  const out = [];
  for (const { link, line } of extractTier3Links(body, firstLine)) {
    let decoded;
    try {
      decoded = decodeURIComponent(link);
    } catch {
      decoded = link;
    }
    const segments = (process.platform === 'win32' ? decoded.split(/[\\/]/) : decoded.split('/')).filter(Boolean);
    if (!isPathInsideDir(path.resolve(skillRealDir, ...segments), skillRealDir)) {
      out.push({ link, line, reason: 'outside-skill' });
      continue;
    }
    // Resolve every component physically, `..` included (`path.resolve` would collapse `linked/..`
    // before a linked directory is followed): the result must still land inside the skill.
    const res = resolveLocalPathSafe(`${skillRealDir}${path.sep}${segments.join(path.sep)}`, { rejectProtectedAuth: false });
    if (!res.ok || !res.path) {
      out.push({ link, line, reason: 'missing' });
    } else if (!isPathInsideDir(res.path, skillRealDir)) {
      out.push({ link, line, reason: 'outside-skill' });
    }
  }
  return out;
}

/**
 * Sum Tier 3 files under `references/` and `scripts/`. Symlinks are counted as skipped, never followed.
 *
 * @param {string} skillRealDir
 */
export function measureTier3(skillRealDir) {
  const totals = {
    files: 0,
    bytes: 0,
    lines: 0,
    estimatedTokens: 0,
    referencesFiles: 0,
    scriptsFiles: 0,
    symlinksSkipped: 0,
    capped: false,
  };
  let entries = 0;
  let readBudget = MAX_TIER3_TOTAL_READ_BYTES;
  for (const dir of TIER3_DIRS) {
    const root = path.join(skillRealDir, dir);
    const rootSt = lstatSafe(root);
    if (!rootSt) continue;
    if (rootSt.isSymbolicLink()) {
      totals.symlinksSkipped++;
      continue;
    }
    if (!rootSt.isDirectory()) continue;
    /** @type {Array<{ dir: string, depth: number }>} */
    const stack = [{ dir: root, depth: 0 }];
    while (stack.length > 0) {
      const cur = /** @type {{ dir: string, depth: number }} */ (stack.pop());
      let dirents;
      try {
        dirents = fs.readdirSync(cur.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of dirents) {
        if (++entries > MAX_TIER3_ENTRIES) {
          totals.capped = true;
          break;
        }
        const full = path.join(cur.dir, ent.name);
        const kind = classifyDirentSync(ent, full);
        if (kind.missing || kind.error) continue;
        if (kind.isSymbolicLink) {
          totals.symlinksSkipped++;
        } else if (kind.isDirectory) {
          if (cur.depth + 1 < MAX_TIER3_DEPTH) stack.push({ dir: full, depth: cur.depth + 1 });
          else totals.capped = true;
        } else if (kind.isFile) {
          const st = lstatSafe(full);
          if (!st) continue;
          totals.files++;
          if (dir === 'references') totals.referencesFiles++;
          else totals.scriptsFiles++;
          totals.bytes += st.size;
          if (st.size <= MAX_TIER3_FILE_READ_BYTES && st.size <= readBudget) {
            const res = readFileBoundedSingleFd(full, MAX_TIER3_FILE_READ_BYTES);
            if (res.ok) {
              readBudget -= st.size;
              totals.lines += countRuleLines(res.text);
            }
          } else {
            totals.capped = true;
          }
        }
      }
      if (totals.capped && entries > MAX_TIER3_ENTRIES) break;
    }
  }
  totals.estimatedTokens = estimateRuleTokens(totals.bytes);
  return totals;
}

/**
 * Measure Tier 1/2/3 footprints of one skill from its SKILL.md text and real directory.
 *
 * @param {{ text: string, skillRealDir: string | null, fallbackName?: string, truncated?: boolean }} opts
 * @returns {SkillDisclosure}
 */
export function measureSkillDisclosure({ text, skillRealDir, fallbackName = 'unknown', truncated = false }) {
  const parsed = parseSkillDisclosure(text, fallbackName);
  const rawSrc = typeof text === 'string' ? text.replace(/^\uFEFF/, '') : '';
  const rawMeta = parseSkillFrontmatter(rawSrc, fallbackName, { sanitizeDisplay: false });
  const tier1Text = rawMeta.description ? `${rawMeta.name}: ${rawMeta.description}` : rawMeta.name;
  const tier3 = skillRealDir
    ? measureTier3(skillRealDir)
    : { files: 0, bytes: 0, lines: 0, estimatedTokens: 0, referencesFiles: 0, scriptsFiles: 0, symlinksSkipped: 0, capped: false };
  const refsSt = skillRealDir ? lstatSafe(path.join(skillRealDir, 'references')) : null;
  return {
    name: parsed.name,
    description: parsed.description,
    rawDescriptionChars: countChars(rawMeta.description),
    hasFrontmatter: parsed.hasFrontmatter,
    disableModelInvocation: parsed.disableModelInvocation,
    paths: parsed.paths,
    tier1: measureText(tier1Text),
    tier2: measureText(parsed.body),
    tier3,
    hasReferencesDir: Boolean(refsSt && refsSt.isDirectory()),
    danglingReferences: skillRealDir ? findDanglingTier3Links(parsed.body, skillRealDir, parsed.bodyStartLine) : [],
    truncated: Boolean(truncated),
    contentHash: truncated ? null : hashTextNormalized(text),
  };
}

/**
 * Expand caller-provided containment roots with their canonical physical paths so Windows 8.3
 * short names (`RUNNER~1` vs `runneradmin`) and symlinked root aliases (such as macOS `/var`
 * -> `/private/var`) match canonical paths returned by `resolveLocalPathSafe`.
 *
 * @param {string[]} roots
 * @returns {string[]}
 */
function expandContainmentRoots(roots) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  /** @param {string} p */
  const add = (p) => {
    if (typeof p !== 'string' || !p.trim()) return;
    const key = normalizeFsPath(p);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };
  for (const r of roots) {
    if (typeof r !== 'string' || !r.trim()) continue;
    add(r);
    const resolved = resolveLocalPathSafe(r, { rejectProtectedAuth: false });
    if (resolved.ok && resolved.path) add(resolved.path);
  }
  return out;
}

/**
 * Read a SKILL.md through a validated local path and measure it. Returns `null` when the file is
 * missing, remote, or unreadable.
 *
 * @param {string} skillFile
 * @param {{ fallbackName?: string, containmentRoots?: string[] | null }} [opts]
 * @returns {(SkillDisclosure & { realPath: string, realDir: string }) | null}
 */
export function measureSkillFile(skillFile, { fallbackName, containmentRoots = null } = {}) {
  const res = resolveLocalPathSafe(skillFile, { rejectProtectedAuth: true });
  if (!res.ok || !res.isFile || !res.path) return null;
  if (Array.isArray(containmentRoots) && !containmentRoots.some((r) => isPathInsideDir(res.path, r))) {
    const expanded = expandContainmentRoots(containmentRoots);
    if (!expanded.some((r) => isPathInsideDir(res.path, r))) return null;
  }
  const read = readFileBoundedSingleFd(res.path, MAX_ECO_READ_BYTES, res.identity ? { expectedIdentity: res.identity } : null);
  if (!read.ok) return null;
  const realDir = path.dirname(res.path);
  const measured = measureSkillDisclosure({
    text: read.text,
    skillRealDir: realDir,
    fallbackName: fallbackName || path.basename(path.dirname(skillFile)),
    truncated: read.truncated,
  });
  return { ...measured, realPath: res.path, realDir };
}

/**
 * @typedef {{
 *   name: string,
 *   scope: string,
 *   path: string,
 *   harnessIds: string[],
 *   contentHash?: string | null,
 *   disclosure: SkillDisclosure & { realPath?: string, realDir?: string },
 * }} SkillCopy
 */

/**
 * Merge harness IDs from a workspace root into an already-collected skill copy.
 *
 * @param {SkillCopy} target
 * @param {string[]} harnessIds
 */
function mergeHarnessIds(target, harnessIds) {
  for (const id of harnessIds) {
    if (!target.harnessIds.includes(id)) target.harnessIds.push(id);
  }
}

/**
 * Collect repository skills from the workspace skill roots. Repo-only: a skill whose real path
 * leaves `containmentRoots` (for example a link into the home directory) is skipped. `truncated`
 * is true only when a new, in-repository skill would exceed `limit`, so callers never report an
 * incomplete scan as clean or flag an ineligible entry at the cap. Aliases of already-measured
 * skills are still merged after the cap is reached.
 *
 * @param {{ cwd: string, containmentRoots?: string[], limit?: number }} opts
 * @returns {{ skills: SkillCopy[], truncated: boolean, limit: number }}
 */
export function collectWorkspaceSkills({ cwd, containmentRoots, limit = MAX_WORKSPACE_SKILLS }) {
  const maxSkills = typeof limit === 'number' && Number.isInteger(limit) && limit >= 0 ? limit : MAX_WORKSPACE_SKILLS;
  /** @type {SkillCopy[]} */
  const out = [];
  const done = (truncated = false) => ({ skills: out, truncated, limit: maxSkills });
  if (typeof cwd !== 'string' || !cwd.trim()) return done();
  const roots = expandContainmentRoots(
    Array.isArray(containmentRoots) && containmentRoots.length > 0 ? containmentRoots : [path.resolve(cwd)]
  );
  /** @type {Map<string, SkillCopy>} */
  const byReal = new Map();
  let truncated = false;
  const rootCanMergeAlias = (root) => out.some((copy) => root.harnessIds.some((id) => !copy.harnessIds.includes(id)));
  for (const root of WORKSPACE_SKILL_ROOTS) {
    if (truncated && !rootCanMergeAlias(root)) continue;
    const dir = path.join(cwd, ...root.rel);
    const dirRes = resolveLocalPathSafe(dir, { rejectProtectedAuth: false });
    if (!dirRes.ok || !dirRes.isDirectory || !dirRes.path) continue;
    if (!roots.some((r) => isPathInsideDir(dirRes.path, r))) continue;
    let dirents;
    try {
      dirents = fs.readdirSync(dirRes.path, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of dirents) {
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      const skillFile = path.join(dir, ent.name, 'SKILL.md');
      // Identify the skill before measuring it, so an alias of a measured skill is merged, not re-read.
      const identity = resolveLocalPathSafe(skillFile, { rejectProtectedAuth: true });
      if (!identity.ok || !identity.isFile || !identity.path) continue;
      const existing = byReal.get(normalizeFsPath(identity.path));
      if (existing) {
        mergeHarnessIds(existing, root.harnessIds);
        continue;
      }
      if (truncated) continue;
      const measured = measureSkillFile(skillFile, { fallbackName: ent.name, containmentRoots: roots });
      if (!measured) continue;
      const realKey = normalizeFsPath(measured.realPath);
      const existingAfter = byReal.get(realKey);
      if (existingAfter) {
        mergeHarnessIds(existingAfter, root.harnessIds);
        continue;
      }
      if (out.length >= maxSkills) {
        truncated = true;
        if (!rootCanMergeAlias(root)) break;
        continue;
      }
      const copy = {
        name: measured.name,
        scope: root.label,
        path: skillFile,
        harnessIds: [...root.harnessIds],
        disclosure: measured,
      };
      byReal.set(realKey, copy);
      out.push(copy);
    }
  }
  return done(truncated);
}

/**
 * Measure every valid copy of scanned skills once per real path. Sets `disclosure` on each copy and
 * on the skill itself (its primary copy).
 *
 * @template {Array<any>} T
 * @param {T} skills `scanSkills()` records
 * @returns {T}
 */
export function attachSkillDisclosure(skills) {
  /** @type {Map<string, ReturnType<typeof measureSkillFile>>} */
  const cache = new Map();
  for (const sk of Array.isArray(skills) ? skills : []) {
    for (const copy of Array.isArray(sk?.copyHashes) ? sk.copyHashes : []) {
      if (!copy || copy.isDanglingSymlink || copy.disclosure || typeof copy.realPath !== 'string') continue;
      const key = normalizeFsPath(copy.realPath);
      if (!cache.has(key)) {
        const fallbackName = path.basename(path.dirname(copy.path || copy.realPath));
        cache.set(key, measureSkillFile(copy.realPath, { fallbackName }));
      }
      const m = cache.get(key);
      if (m) copy.disclosure = m;
    }
    const primary = (Array.isArray(sk?.copyHashes) ? sk.copyHashes : []).find((c) => c && c.disclosure);
    if (primary) sk.disclosure = primary.disclosure;
  }
  return skills;
}

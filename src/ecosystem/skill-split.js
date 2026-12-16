// Monolithic SKILL.md splitter (#743): identifies large H2 reference/example sections,
// previews moving them into `references/<slug>.md`, leaves a lean SKILL.md router with
// explicit read-when conditions, and applies behind a #259 backup + atomic 0600 writes.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computeLineDiff, readFileBoundedSingleFd, renderUnifiedDiff } from '../diff.js';
import { isMissingPathError, isPathInsideDir, lstatSafe, writeFileAtomic } from '../fs-safe.js';
import { normalizeFsPath } from '../platform.js';
import { isPathOrSubtreeWindowsMountInWsl } from '../checked-removal.js';
import { redactSecretsText } from '../redaction.js';
import { stripAnsi } from '../text.js';
import { MAX_ECO_READ_BYTES, hashTextNormalized, isRemoteOrWslUncPath, resolveLocalPathSafe } from './shared.js';
import { DEFAULT_SKILL_LIMITS, lintSkillDisclosure } from './skill-budget.js';
import { extractTier3Links, measureSkillDisclosure, measureSkillFile, parseSkillDisclosure } from './skill-tiers.js';

const MAX_SLUG_LEN = 60;
const DEFAULT_MIN_REF_SECTION_LINES = 15;
const DEFAULT_MIN_REF_SECTION_LINES_MONOLITHIC = 10;
const DEFAULT_LARGE_SECTION_LINES = 35;
const DEFAULT_FALLBACK_SECTION_LINES = 20;

const WINDOWS_RESERVED_BASENAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

const REFERENCE_HEADING_RE =
  /\b(?:references?|examples?|samples?|templates?|cookbooks?|recipes?|appendi(?:x|ces)|troubleshoot(?:ing)?|faqs?|glossar(?:y|ies)|schemas?|apis?|cheat\s*sheets?|patterns?|advanced|details?|detailed|config(?:uration)?|cli|flags?|options?|commands?|errors?|migrations?|guides?|walkthroughs?|catalogs?|spec(?:ification)?s?|tables?|matri(?:x|ces)|checklists?|runbooks?|playbooks?|pitfalls?|anti-?patterns?|internals?|architecture|protocol|formats?|syntax|benchmarks?|edge\s+cases?)\b/i;

const CORE_HEADING_RE =
  /^(?:overview|when\s+to\s+use|quick\s*start|summary|workflow|core(?:\s+rules|\s+workflow)?|rules|prerequisites?|setup|getting\s+started|principles|instructions|guidelines|router|usage\s+overview|tldr|tl;dr)$/i;

const REFERENCES_ROUTER_RE = /^(?:references?|reference\s+files?|on-demand\s+references?)$/i;

/** @param {string | Buffer} data */
function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Extract the verbatim YAML frontmatter block, BOM, EOL style, and body from a SKILL.md string.
 * Preserves every byte of existing frontmatter and custom metadata untouched.
 *
 * @param {string} rawText
 */
export function extractFrontmatterRaw(rawText) {
  const src = typeof rawText === 'string' ? rawText : '';
  const bom = src.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = bom ? src.slice(1) : src;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines.length < 3 || lines[0].trim() !== '---') {
    return { bom, eol, hasFrontmatter: false, frontmatterRaw: '', body: text, bodyStartLine: 1 };
  }
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    return { bom, eol, hasFrontmatter: false, frontmatterRaw: '', body: text, bodyStartLine: 1 };
  }
  const frontmatterRaw = lines.slice(0, endIdx + 1).join(eol) + eol;
  const body = lines.slice(endIdx + 1).join(eol);
  return { bom, eol, hasFrontmatter: true, frontmatterRaw, body, bodyStartLine: endIdx + 2 };
}

/**
 * Parse a SKILL.md body into preamble + top-level H2 (`## `) sections, ignoring headings inside
 * CommonMark fenced code blocks (backtick or tilde fences of length >= 3).
 *
 * @param {string} body
 * @param {number} [bodyStartLine]
 */
export function parseMarkdownH2Sections(body, bodyStartLine = 1) {
  const lines = typeof body === 'string' && body.length > 0 ? body.split(/\r?\n/) : [];
  /** @type {string[]} */
  const preambleLines = [];
  /** @type {Array<{
   *   index: number,
   *   headingLine: string,
   *   title: string,
   *   startLine: number,
   *   endLine: number,
   *   lines: string[],
   *   bodyLines: string[],
   *   lineCount: number,
   *   subheadings: string[],
   *   isReferenceLike: boolean,
   *   isCoreLike: boolean,
   *   isReferencesRouter: boolean,
   * }>} */
  const sections = [];

  /** @type {string | null} */
  let fence = null;
  /** @type {{ headingLine: string, title: string, startLine: number, lines: string[], subheadings: string[] } | null} */
  let cur = null;

  const flush = (endLine) => {
    if (!cur) return;
    const trimmedLines = [...cur.lines];
    while (trimmedLines.length > 1 && trimmedLines[trimmedLines.length - 1].trim() === '') trimmedLines.pop();
    const cleanTitle = cur.title;
    sections.push({
      index: sections.length,
      headingLine: cur.headingLine,
      title: cleanTitle,
      startLine: cur.startLine,
      endLine,
      lines: cur.lines,
      bodyLines: trimmedLines.slice(1),
      lineCount: trimmedLines.length,
      subheadings: cur.subheadings,
      isReferenceLike: REFERENCE_HEADING_RE.test(cleanTitle),
      isCoreLike: CORE_HEADING_RE.test(cleanTitle),
      isReferencesRouter: REFERENCES_ROUTER_RE.test(cleanTitle),
    });
    cur = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmedStart = line.trimStart();
    const fenceMatch = /^(?:`{3,}|~{3,})/.exec(trimmedStart);
    if (fence === null) {
      if (fenceMatch) {
        fence = fenceMatch[0];
      } else if (/^##[ \t]+\S/.test(line)) {
        flush(bodyStartLine + i - 1);
        const title = line.replace(/^##[ \t]+/, '').replace(/[ \t]+#+[ \t]*$/, '').trim();
        cur = { headingLine: line, title, startLine: bodyStartLine + i, lines: [line], subheadings: [] };
        continue;
      } else if (cur && /^###[ \t]+\S/.test(line)) {
        const sub = line.replace(/^###[ \t]+/, '').replace(/[ \t]+#+[ \t]*$/, '').trim();
        if (sub && cur.subheadings.length < 6) cur.subheadings.push(sub);
      }
    } else if (fenceMatch) {
      const delim = fenceMatch[0];
      if (delim[0] === fence[0] && delim.length >= fence.length && !trimmedStart.slice(delim.length).trim()) {
        fence = null;
      }
    }
    if (cur) cur.lines.push(line);
    else preambleLines.push(line);
  }
  flush(bodyStartLine + Math.max(lines.length - 1, 0));

  return { preambleLines, sections };
}

/**
 * Convert an H2 heading into a safe, collision-free ASCII filename slug for `references/<slug>.md`.
 *
 * @param {string} title
 * @param {number} fallbackIndex
 * @param {Set<string>} usedSlugsLower
 * @param {Set<string>} [existingFilesLower]
 * @returns {string}
 */
export function slugifyHeading(title, fallbackIndex, usedSlugsLower, existingFilesLower = new Set()) {
  const baseRaw = String(title || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LEN)
    .replace(/-+$/, '');
  let base = baseRaw && /^[a-z0-9]/.test(baseRaw) ? baseRaw : `section-${fallbackIndex + 1}`;
  if (WINDOWS_RESERVED_BASENAMES.has(base)) base = `${base}-ref`;

  let candidate = base;
  let suffix = 2;
  while (usedSlugsLower.has(candidate) || existingFilesLower.has(`${candidate}.md`)) {
    const tag = `-${suffix++}`;
    candidate = `${base.slice(0, MAX_SLUG_LEN - tag.length).replace(/-+$/, '')}${tag}`;
  }
  usedSlugsLower.add(candidate);
  return candidate;
}

/**
 * Generate an explicit "Read when ..." condition for a split reference link.
 *
 * @param {string} title
 * @param {string[]} subheadings
 * @returns {string}
 */
export function buildReadWhenCondition(title, subheadings = []) {
  const cleanTitle = String(title || 'this reference').replace(/\s+/g, ' ').trim();
  const subs = subheadings
    .map((s) => String(s || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 3);
  const subHint = subs.length > 0 ? ` (${subs.join(', ')})` : '';
  if (/\b(?:examples?|samples?|walkthroughs?|cookbooks?|recipes?)\b/i.test(cleanTitle)) {
    return `Read when you need ${cleanTitle}${subHint}.`;
  }
  if (/\b(?:troubleshoot(?:ing)?|errors?|pitfalls?|faqs?)\b/i.test(cleanTitle)) {
    return `Read when diagnosing errors or consulting ${cleanTitle}${subHint}.`;
  }
  if (/\b(?:api|schema|cli|flags?|options?|commands?|config(?:uration)?|reference|spec(?:ification)?)\b/i.test(cleanTitle)) {
    return `Read when you need ${cleanTitle} details${subHint}.`;
  }
  return `Read when working on ${cleanTitle}${subHint}.`;
}

/**
 * Choose which H2 sections should be extracted into `references/<slug>.md`.
 *
 * @param {ReturnType<typeof parseMarkdownH2Sections>['sections']} sections
 * @param {{
 *   bodyLines?: number,
 *   maxBodyLines?: number,
 *   minRefLines?: number,
 *   largeSectionLines?: number,
 * }} [opts]
 */
export function selectSplitSections(sections, opts = {}) {
  const maxBodyLines = typeof opts.maxBodyLines === 'number' && opts.maxBodyLines > 0 ? opts.maxBodyLines : Number(DEFAULT_SKILL_LIMITS.maxBodyLines);
  const bodyLines = typeof opts.bodyLines === 'number' ? opts.bodyLines : sections.reduce((s, x) => s + x.lineCount, 0);
  const isMonolithic = bodyLines > maxBodyLines;
  const minRefLines = opts.minRefLines ?? (isMonolithic ? DEFAULT_MIN_REF_SECTION_LINES_MONOLITHIC : DEFAULT_MIN_REF_SECTION_LINES);
  const largeLines = opts.largeSectionLines ?? DEFAULT_LARGE_SECTION_LINES;

  const picked = new Set();
  for (const sec of sections) {
    if (sec.isReferencesRouter) continue;
    if (sec.isReferenceLike && sec.lineCount >= minRefLines) picked.add(sec.index);
    else if (!sec.isCoreLike && sec.lineCount >= largeLines) picked.add(sec.index);
  }

  // If the skill is over `maxBodyLines` and Pass 1/2 still leave it over budget, pull the
  // largest remaining non-router H2 sections until the router body fits under `maxBodyLines`.
  const remainingLines = () => {
    const saved = sections.reduce((sum, s) => sum + (picked.has(s.index) ? Math.max(0, s.lineCount - 1) : 0), 0);
    return bodyLines - saved + (picked.size > 0 ? 4 : 0);
  };
  if (isMonolithic && remainingLines() > maxBodyLines) {
    const rest = sections
      .filter((s) => !s.isReferencesRouter && !picked.has(s.index) && s.lineCount >= DEFAULT_FALLBACK_SECTION_LINES)
      .sort((a, b) => b.lineCount - a.lineCount);
    for (const sec of rest) {
      picked.add(sec.index);
      if (remainingLines() <= maxBodyLines) break;
    }
  }

  return sections.filter((s) => picked.has(s.index));
}

/**
 * Rewrite skill-root-relative Markdown links (`references/...`, `scripts/...`) inside a moved H2
 * section so they remain valid from inside `references/<slug>.md`, skipping CommonMark code fences.
 *
 * @param {string[]} lines
 * @returns {string[]}
 */
function rewriteMovedSectionLinks(lines) {
  /** @type {string | null} */
  let fence = null;
  return lines.map((line) => {
    const trimmed = line.trimStart();
    const fenceMatch = /^(?:`{3,}|~{3,})/.exec(trimmed);
    if (fence === null) {
      if (fenceMatch) {
        fence = fenceMatch[0];
        return line;
      }
    } else {
      if (fenceMatch) {
        const delim = fenceMatch[0];
        if (delim[0] === fence[0] && delim.length >= fence.length && !trimmed.slice(delim.length).trim()) fence = null;
      }
      return line;
    }
    return line
      .replace(/\]\((?:\.\/)?references\/([^)\s]+)\)/g, ']($1)')
      .replace(/\]\((?:\.\/)?scripts\/([^)\s]+)\)/g, '](../scripts/$1)');
  });
}

/**
 * Pure computation: build a split preview (new `SKILL.md` router + `references/<slug>.md` files)
 * without touching disk.
 *
 * @param {string} rawText
 * @param {{
 *   fallbackName?: string,
 *   maxBodyLines?: number,
 *   existingRefFiles?: Iterable<string> | null,
 * }} [opts]
 */
export function buildSkillSplitPreview(rawText, opts = {}) {
  const fallbackName = opts.fallbackName || 'unknown';
  const maxBodyLines = typeof opts.maxBodyLines === 'number' && opts.maxBodyLines > 0 ? opts.maxBodyLines : Number(DEFAULT_SKILL_LIMITS.maxBodyLines);
  const fm = extractFrontmatterRaw(rawText);
  const beforeDisclosure = measureSkillDisclosure({ text: rawText, skillRealDir: null, fallbackName });
  const { preambleLines, sections } = parseMarkdownH2Sections(fm.body, fm.bodyStartLine);
  const selected = selectSplitSections(sections, { bodyLines: beforeDisclosure.tier2.lines, maxBodyLines });

  if (selected.length === 0) {
    return {
      ok: true,
      status: 'noop',
      skillName: beforeDisclosure.name,
      reason: 'No large H2 reference or example sections found to split.',
      beforeText: rawText,
      afterText: rawText,
      refFiles: /** @type {Array<{ slug: string, relPath: string, title: string, readWhen: string, content: string, lineCount: number, bytes: number, estimatedTokens: number }>} */ ([]),
      metrics: {
        beforeBodyLines: beforeDisclosure.tier2.lines,
        afterBodyLines: beforeDisclosure.tier2.lines,
        beforeBodyTokens: beforeDisclosure.tier2.estimatedTokens,
        afterBodyTokens: beforeDisclosure.tier2.estimatedTokens,
        extractedLines: 0,
        extractedTokens: 0,
        filesCreated: 0,
      },
      verification: { frontmatterPreserved: true, brokenLinks: [], passesMaxBodyLines: beforeDisclosure.tier2.lines <= maxBodyLines },
    };
  }

  const existingFilesLower = new Set(
    Array.from(opts.existingRefFiles || [], (name) => String(name || '').toLowerCase()).filter(Boolean)
  );
  const usedSlugsLower = new Set();
  const selectedIndices = new Set(selected.map((s) => s.index));

  const refFiles = selected.map((sec) => {
    const slug = slugifyHeading(sec.title, sec.index, usedSlugsLower, existingFilesLower);
    const relPath = `references/${slug}.md`;
    const readWhen = buildReadWhenCondition(sec.title, sec.subheadings);
    const bodyLines = rewriteMovedSectionLinks([...sec.bodyLines]);
    while (bodyLines.length > 0 && bodyLines[0].trim() === '') bodyLines.shift();
    while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') bodyLines.pop();
    const content = `# ${sec.title}${fm.eol}${fm.eol}${bodyLines.join(fm.eol)}${fm.eol}`;
    const bytes = Buffer.byteLength(content, 'utf8');
    return {
      slug,
      relPath,
      title: sec.title,
      readWhen,
      content,
      lineCount: content.split(/\r?\n/).length - 1,
      bytes,
      estimatedTokens: Math.ceil(bytes / 4),
    };
  });

  const routerBullets = refFiles.map((rf) => `- [${rf.title}](${rf.relPath}) — ${rf.readWhen}`);
  const keptSections = sections.filter((s) => !selectedIndices.has(s.index));
  const existingRouterIdx = keptSections.findIndex((s) => s.isReferencesRouter);

  /** @type {string[]} */
  const outBodyBlocks = [];
  const trimmedPreamble = [...preambleLines];
  while (trimmedPreamble.length > 0 && trimmedPreamble[trimmedPreamble.length - 1].trim() === '') trimmedPreamble.pop();
  if (trimmedPreamble.length > 0) outBodyBlocks.push(trimmedPreamble.join(fm.eol));

  for (let i = 0; i < keptSections.length; i++) {
    const secLines = [...keptSections[i].lines];
    while (secLines.length > 0 && secLines[secLines.length - 1].trim() === '') secLines.pop();
    if (i === existingRouterIdx) {
      outBodyBlocks.push([...secLines, ...routerBullets].join(fm.eol));
    } else {
      outBodyBlocks.push(secLines.join(fm.eol));
    }
  }

  if (existingRouterIdx === -1) {
    outBodyBlocks.push(
      [
        '## References',
        '',
        'Load these reference files on demand rather than keeping them inline:',
        '',
        ...routerBullets,
      ].join(fm.eol)
    );
  }

  const nextBody = outBodyBlocks.join(`${fm.eol}${fm.eol}`) + fm.eol;
  const afterText = `${fm.bom}${fm.frontmatterRaw}${nextBody}`;
  const afterFm = extractFrontmatterRaw(afterText);
  const afterParsed = parseSkillDisclosure(afterText, fallbackName);
  const afterDisclosure = measureSkillDisclosure({ text: afterText, skillRealDir: null, fallbackName });

  // Verify every newly referenced link is recognized by `extractTier3Links` and maps to a known file.
  const knownRefs = new Set([
    ...Array.from(existingFilesLower, (f) => `references/${f}`),
    ...refFiles.map((rf) => rf.relPath.toLowerCase()),
  ]);
  const extractedLinks = extractTier3Links(afterParsed.body, afterParsed.bodyStartLine);
  const brokenLinks = extractedLinks
    .filter((l) => l.link.startsWith('references/') && !knownRefs.has(l.link.toLowerCase()))
    .map((l) => l.link);
  const missingNewLinks = refFiles
    .filter((rf) => !extractedLinks.some((l) => l.link === rf.relPath))
    .map((rf) => rf.relPath);

  const extractedLines = refFiles.reduce((s, r) => s + r.lineCount, 0);
  const extractedTokens = refFiles.reduce((s, r) => s + r.estimatedTokens, 0);

  return {
    ok: true,
    status: 'planned',
    skillName: beforeDisclosure.name,
    beforeText: rawText,
    afterText,
    refFiles,
    metrics: {
      beforeBodyLines: beforeDisclosure.tier2.lines,
      afterBodyLines: afterDisclosure.tier2.lines,
      beforeBodyTokens: beforeDisclosure.tier2.estimatedTokens,
      afterBodyTokens: afterDisclosure.tier2.estimatedTokens,
      extractedLines,
      extractedTokens,
      filesCreated: refFiles.length,
    },
    verification: {
      frontmatterPreserved: !fm.hasFrontmatter || afterFm.frontmatterRaw === fm.frontmatterRaw,
      brokenLinks: [...brokenLinks, ...missingNewLinks],
      passesMaxBodyLines: afterDisclosure.tier2.lines <= maxBodyLines,
    },
  };
}

/**
 * List existing filenames in `references/` safely without following symlinks.
 *
 * @param {string} skillDir
 * @returns {{ ok: boolean, exists: boolean, files: string[], error?: string }}
 */
function inspectReferencesDir(skillDir) {
  const refsDir = path.join(skillDir, 'references');
  const st = lstatSafe(refsDir);
  if (!st) return { ok: true, exists: false, files: [] };
  if (st.isSymbolicLink()) return { ok: false, exists: true, files: [], error: 'Refusing to write through a symlinked references/ directory.' };
  if (!st.isDirectory()) return { ok: false, exists: true, files: [], error: 'Expected references/ to be a directory.' };
  try {
    const entries = fs.readdirSync(refsDir, { withFileTypes: true });
    return { ok: true, exists: true, files: entries.map((e) => e.name) };
  } catch (err) {
    return { ok: false, exists: true, files: [], error: `Unable to read references/: ${err?.message || String(err)}` };
  }
}

/**
 * Build a redacted unified diff string for a text transform.
 *
 * @param {string} beforeText
 * @param {string} afterText
 * @param {string} labelPath
 */
export function buildRedactedTextDiff(beforeText, afterText, labelPath) {
  const leftRedacted = redactSecretsText(beforeText);
  const rightRedacted = redactSecretsText(afterText);
  const diff = computeLineDiff(leftRedacted, rightRedacted, { contextLines: 3 });
  const lines = renderUnifiedDiff(diff, {
    leftLabel: `a/${path.basename(labelPath)}`,
    rightLabel: `b/${path.basename(labelPath)}`,
    changesOnly: true,
  });
  return redactSecretsText(lines.map((l) => stripAnsi(l)).join('\n'));
}

/**
 * Plan a backup-guarded split of a monolithic `SKILL.md` file on disk (zero writes).
 *
 * @param {string} skillFilePath
 * @param {{
 *   maxBodyLines?: number,
 *   fallbackName?: string,
 *   item?: any,
 * }} [opts]
 * @returns {any}
 */
export function planSkillSplit(skillFilePath, opts = {}) {
  const fail = (error, extra = {}) => ({
    ok: false,
    status: 'failed',
    operation: 'skill-split',
    fixTier: 'confirm-with-diff',
    targetPath: skillFilePath || null,
    skillPath: skillFilePath || null,
    error,
    ...extra,
  });

  if (typeof skillFilePath !== 'string' || !skillFilePath.trim()) return fail('A SKILL.md path is required.');
  if (isRemoteOrWslUncPath(skillFilePath)) return fail('Cannot split a remote or WSL UNC skill path.');

  const resolved = resolveLocalPathSafe(skillFilePath, { rejectProtectedAuth: true });
  if (!resolved.ok || !resolved.isFile || !resolved.path) {
    return fail(`Cannot read local SKILL.md: ${resolved.error || 'file not found'}`);
  }
  const realSkillPath = resolved.path;
  if (path.basename(realSkillPath).toLowerCase() !== 'skill.md') {
    return fail('Split target must be a SKILL.md file.');
  }
  const lstatSkill = lstatSafe(realSkillPath);
  if (!lstatSkill?.isFile() || lstatSkill.isSymbolicLink()) {
    return fail('SKILL.md must be a regular local file.');
  }
  const skillDir = path.dirname(realSkillPath);
  const read = readFileBoundedSingleFd(realSkillPath, MAX_ECO_READ_BYTES, resolved.identity ? { expectedIdentity: resolved.identity } : null);
  if (!read.ok) return fail(`Unable to read SKILL.md: ${read.error || 'read error'}`);
  if (read.truncated) return fail('SKILL.md exceeds the maximum safe read size for automated splitting.');

  const refsCheck = inspectReferencesDir(skillDir);
  if (!refsCheck.ok) return fail(refsCheck.error || 'Unsafe references/ directory.');

  const fallbackName = opts.fallbackName || path.basename(skillDir);
  const preview = buildSkillSplitPreview(read.text, {
    fallbackName,
    maxBodyLines: opts.maxBodyLines,
    existingRefFiles: refsCheck.files,
  });

  if (preview.status === 'noop') {
    return {
      ok: true,
      status: 'noop',
      operation: 'skill-split',
      fixTier: 'confirm-with-diff',
      kind: opts.item?.kind || 'skill-budget',
      key: opts.item?.key || null,
      title: opts.item?.title || `Split monolithic SKILL.md (${preview.skillName})`,
      skillName: preview.skillName,
      targetPath: realSkillPath,
      skillPath: realSkillPath,
      skillDir,
      reason: preview.reason,
      metrics: preview.metrics,
      refFiles: [],
    };
  }

  const diffText = buildRedactedTextDiff(preview.beforeText, preview.afterText, realSkillPath);
  const summary = `Split ${preview.refFiles.length} H2 section(s) from ${preview.skillName}/SKILL.md into references/ (${preview.metrics.beforeBodyLines} -> ${preview.metrics.afterBodyLines} body lines)`;
  const previewLines = [
    summary,
    ...preview.refFiles.map((rf) => `+ ${rf.relPath} (${rf.lineCount} lines, ~${rf.estimatedTokens} tok) — ${rf.readWhen}`),
  ];

  const st = fs.statSync(realSkillPath);
  return {
    ok: true,
    status: 'planned',
    operation: 'skill-split',
    fixTier: 'confirm-with-diff',
    kind: opts.item?.kind || 'skill-budget',
    key: opts.item?.key || null,
    title: opts.item?.title || `Split monolithic SKILL.md (${preview.skillName})`,
    skillName: preview.skillName,
    targetPath: realSkillPath,
    skillPath: realSkillPath,
    skillDir,
    summary,
    diffText,
    previewLines,
    beforeHash: sha256(preview.beforeText),
    beforeNormalizedHash: hashTextNormalized(preview.beforeText),
    beforeStat: { dev: st.dev, ino: st.ino },
    afterText: preview.afterText,
    refFiles: preview.refFiles.map((rf) => ({
      ...rf,
      absPath: path.join(skillDir, 'references', `${rf.slug}.md`),
      sha256: sha256(rf.content),
    })),
    metrics: preview.metrics,
    verification: preview.verification,
  };
}

/**
 * Safely remove newly created reference files on a mid-split rollback (only if hash matches).
 *
 * @param {Array<{ absPath: string, sha256: string }>} created
 * @param {string | null} createdRefsDir
 */
function rollbackCreatedRefs(created, createdRefsDir) {
  for (const item of created) {
    try {
      const st = lstatSafe(item.absPath);
      if (!st?.isFile() || st.isSymbolicLink()) continue;
      const read = readFileBoundedSingleFd(item.absPath, MAX_ECO_READ_BYTES);
      if (read.ok && sha256(read.text) === item.sha256) {
        fs.unlinkSync(item.absPath);
      }
    } catch (err) {
      // Best-effort cleanup during rollback; ignore missing files and report primary error to caller.
      void isMissingPathError(err);
    }
  }
  if (createdRefsDir) {
    try {
      const entries = fs.readdirSync(createdRefsDir);
      if (entries.length === 0) fs.rmdirSync(createdRefsDir);
    } catch {
      // Non-empty or already removed; safe to leave directory intact.
    }
  }
}

/**
 * Execute a planned SKILL.md split behind a mandatory #259 pre-mutation backup and atomic 0600 writes.
 *
 * @param {ReturnType<typeof planSkillSplit>} plan
 * @param {{
 *   dryRun?: boolean,
 *   action?: string,
 *   backupDir?: string,
 *   storeDir?: string,
 *   configDir?: string,
 *   homeDir?: string,
 *   extraAllowedRoots?: string[],
 *   isWsl?: boolean,
 *   mountsText?: string | null,
 *   signal?: AbortSignal | null,
 *   invokeBackup?: (action: string, targets: string[], opts: any) => Promise<any>,
 *   maxBodyLines?: number,
 * }} [opts]
 * @feature config-writes
 * @boundary Splits a monolithic local SKILL.md into references/<slug>.md files behind a verified #259 pre-mutation backup, TOCTOU hash check, and atomic 0600 writes.
 * @returns {Promise<any>}
 */
export async function applySkillSplit(plan, opts = {}) {
  if (!plan || typeof plan !== 'object') {
    return { ok: false, status: 'failed', error: 'Invalid split plan.' };
  }
  if (plan.status !== 'planned') {
    return { ...plan, ok: plan.status === 'noop' || plan.status === 'skipped', message: plan.reason || plan.error || 'Nothing to split.' };
  }
  if (opts.dryRun) {
    return { ...plan, ok: true, status: 'planned', dryRun: true };
  }

  const skillPath = /** @type {string} */ (plan.skillPath);
  const skillDir = /** @type {string} */ (plan.skillDir);
  const fail = (error, backupId = null) => ({ ...plan, ok: false, status: 'failed', backupId, error });

  const verifyOriginal = () => {
    opts.signal?.throwIfAborted();
    const refsDir = path.join(skillDir, 'references');
    if (
      isPathOrSubtreeWindowsMountInWsl(skillPath, { isWsl: opts.isWsl, mountsText: opts.mountsText }) ||
      isPathOrSubtreeWindowsMountInWsl(skillDir, { isWsl: opts.isWsl, mountsText: opts.mountsText, checkSubtree: false }) ||
      isPathOrSubtreeWindowsMountInWsl(refsDir, { isWsl: opts.isWsl, mountsText: opts.mountsText, checkSubtree: false })
    ) {
      throw new Error(`Refused to modify Windows-backed WSL path: ${skillPath}`);
    }
    const st = lstatSafe(skillPath);
    if (!st?.isFile() || st.isSymbolicLink()) throw new Error('SKILL.md is no longer a regular local file.');
    if (plan.beforeStat && (st.dev !== plan.beforeStat.dev || st.ino !== plan.beforeStat.ino)) {
      throw new Error('SKILL.md changed on disk since preview. Re-run preview.');
    }
    const live = readFileBoundedSingleFd(skillPath, MAX_ECO_READ_BYTES);
    if (!live.ok || sha256(live.text) !== plan.beforeHash) {
      throw new Error('SKILL.md changed on disk since preview. Re-run preview.');
    }
    const refsCheck = inspectReferencesDir(skillDir);
    if (!refsCheck.ok) throw new Error(refsCheck.error || 'Unsafe references/ directory.');
  };

  let backupId = null;
  /** @type {Array<{ absPath: string, sha256: string }>} */
  const createdRefs = [];
  /** @type {string | null} */
  let createdRefsDir = null;

  try {
    verifyOriginal();
    const action = opts.action || 'skills-split';
    const extraRoots = [...new Set([...(Array.isArray(opts.extraAllowedRoots) ? opts.extraAllowedRoots : []), skillDir])];
    const backupDirOpt = opts.backupDir || opts.storeDir;
    const backupOpts = {
      ...(backupDirOpt ? { backupDir: backupDirOpt } : {}),
      ...(opts.configDir ? { configDir: opts.configDir } : {}),
      ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      extraAllowedRoots: extraRoots,
      fileTargets: [skillPath],
      requireComplete: true,
    };

    const backup = typeof opts.invokeBackup === 'function'
      ? await opts.invokeBackup(action, [skillPath], backupOpts)
      : await (await import('../backup.js')).createPreMutationBackupAsync(action, [skillPath], backupOpts);

    if (!backup?.ok) {
      return fail(`Pre-mutation backup failed: ${backup?.error || 'unknown error'}`);
    }
    backupId = backup.backupId || backup.snapshot?.id || null;
    if (Array.isArray(backup.snapshot?.entries)) {
      const targetKey = normalizeFsPath(skillPath);
      const saved = backup.snapshot.entries.find((e) => typeof e?.path === 'string' && normalizeFsPath(e.path) === targetKey);
      if (!saved || saved.kind !== 'file' || saved.sha256 !== plan.beforeHash) {
        return fail('Backup snapshot differs from previewed SKILL.md. Aborting split.', backupId);
      }
    }

    verifyOriginal();

    const refsDir = path.join(skillDir, 'references');
    if (!lstatSafe(refsDir)) {
      fs.mkdirSync(refsDir, { mode: 0o700 });
      createdRefsDir = refsDir;
    }

    for (const rf of plan.refFiles || []) {
      if (!isPathInsideDir(rf.absPath, refsDir)) {
        throw new Error(`Refusing to write reference outside references/: ${rf.relPath}`);
      }
      if (lstatSafe(rf.absPath)) {
        throw new Error(`Reference file already exists: ${rf.relPath}`);
      }
      writeFileAtomic(rf.absPath, rf.content, { mode: 0o600, mkdir: false });
      createdRefs.push({ absPath: rf.absPath, sha256: rf.sha256 });
    }

    writeFileAtomic(skillPath, plan.afterText, { mode: 0o600, mkdir: false, beforePublish: verifyOriginal });

    // Post-write progressive-disclosure lint verification (#743 AC3).
    const measured = measureSkillFile(skillPath, { fallbackName: plan.skillName, containmentRoots: [skillDir] });
    const lintItems = measured
      ? lintSkillDisclosure({
          skills: [{ name: measured.name, scope: 'split', path: skillPath, harnessIds: [], disclosure: measured }],
          limits: opts.maxBodyLines ? { maxBodyLines: opts.maxBodyLines } : null,
        })
      : [];
    const brokenRefs = measured ? measured.danglingReferences : [];
    const lintErrors = lintItems.filter((it) => it.severity === 'error');

    return {
      ...plan,
      ok: true,
      status: 'applied',
      backupId,
      message: plan.summary,
      createdFiles: (plan.refFiles || []).map((rf) => rf.relPath),
      lintVerification: {
        ok: brokenRefs.length === 0 && lintErrors.length === 0,
        danglingReferences: brokenRefs,
        errors: lintErrors.length,
        warnings: lintItems.filter((it) => it.severity === 'warn').length,
        afterBodyLines: measured?.tier2.lines ?? plan.metrics.afterBodyLines,
        referencesFiles: measured?.tier3.referencesFiles ?? createdRefs.length,
      },
    };
  } catch (err) {
    rollbackCreatedRefs(createdRefs, createdRefsDir);
    return fail(err?.message || String(err), backupId);
  }
}

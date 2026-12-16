// Tier-2 `confirm-with-diff` fixer for `instruction-hygiene:duplicate-paragraph:*` Doctor findings (#459).
// Only deterministic cases are rewritten; everything else is reported for manual review.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeFsPath } from './platform.js';
import { isPathInsideDir, lstatSafe, realpathSafe, writeFileAtomic } from './fs-safe.js';
import { extractMarkdownAtImports, extractSignificantParagraphs } from './ecosystem/rules.js';
import { isDuplicateParagraphAutoFixable } from './doctor/duplicate-paragraph.js';

export { isDuplicateParagraphAutoFixable };

const MIN_CLAUDE_AGENTS_FALLBACK = [2, 1, 277];
const MAX_ANCESTOR_DEPTH = 64;
const MAX_IMPORT_CYCLE_HOPS = 16;
const MAX_IMPORT_CYCLE_VISITS = 64;
const COWORK_NOTE = 'Claude Cowork desktop sessions skip symlinks that point outside the working directory.';

const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const FENCE_RE = /^[ \t]*(`{3,}|~{3,})/;
const LIST_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;
const BLOCK_FOLLOW_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:\s|$)|^[ \t]*(?:`{3,}|~{3,})|^ {0,3}>|^[ \t]*\||^[ \t]*:?-+:?[ \t]*\||^(?: {4}| {0,3}\t)\S/;
const NON_SETEXT_TEXT_RE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:\s|$)|^ {0,3}>|^ {0,3}#{1,6}(?:\s|$)|^ {0,3}<(?:\/?[A-Za-z]|!|\?)|^[ \t]*@\S+[ \t]*$/;

/** True when an item carries the structured metadata this fixer needs. */
export function isDuplicateParagraphItem(item) {
  return Boolean(
    item?.kind === 'instruction-hygiene' &&
      String(item.key || '').startsWith('instruction-hygiene:duplicate-paragraph:') &&
      item.duplicateParagraph?.hash &&
      Array.isArray(item.duplicateParagraph.occurrences)
  );
}

/** Canonicalize the parent directory only, so a symlinked leaf stays detectable. */
function canonicalPath(p) {
  const abs = path.resolve(p);
  return path.join(realpathSafe(path.dirname(abs)) || path.dirname(abs), path.basename(abs));
}

const keyOf = (p) => normalizeFsPath(canonicalPath(p));

function findProjectRoot(dir) {
  let cur = dir;
  for (let i = 0; i < MAX_ANCESTOR_DEPTH; i++) {
    if (lstatSafe(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dir;
}

function buildContext(opts) {
  const home = canonicalPath(opts.homeDir || os.homedir());
  const cwd = realpathSafe(path.resolve(opts.cwd || process.cwd())) || path.resolve(opts.cwd || process.cwd());
  const envCodexHome = !opts.homeDir && process.env.CODEX_HOME?.trim();
  const codexHome = canonicalPath(opts.codexHome || envCodexHome || path.join(home, '.codex'));
  const globalKeys = new Set(
    [
      path.join(home, '.claude', 'CLAUDE.md'),
      path.join(codexHome, 'AGENTS.md'),
      path.join(codexHome, 'AGENTS.override.md'),
      path.join(home, '.agents', 'AGENTS.md'),
      path.join(home, '.gemini', 'GEMINI.md'),
      path.join(home, '.config', 'opencode', 'AGENTS.md'),
    ].map(keyOf)
  );
  const globalDirs = [
    path.join(home, '.claude'),
    codexHome,
    path.join(home, '.agents'),
    path.join(home, '.gemini'),
    path.join(home, '.cursor'),
    path.join(home, '.config', 'opencode'),
  ].map(canonicalPath);
  const cwdIsHome = normalizeFsPath(cwd) === normalizeFsPath(home);
  return { home, cwd, root: findProjectRoot(cwd), codexHome, globalKeys, globalDirs, cwdIsHome };
}

function isGlobalFilePath(p, key, occ, ctx) {
  if (ctx.globalKeys.has(key)) return true;
  if (occ && (occ.scope === 'global' || occ.originScope === 'global')) return true;
  return ctx.globalDirs.some((d) => isPathInsideDir(p, d) && !isPathInsideDir(ctx.cwd, d));
}

/** Remove paragraph blocks (with their trailing blank lines), keeping the file's final-newline state. */
function removeBlocks(text, blocks) {
  let out = text;
  const hadFinalNewline = text.endsWith('\n');
  for (const block of [...blocks].sort((a, b) => b.start - a.start)) {
    let start = block.start;
    let end = block.end;
    let blank;
    while ((blank = /^[ \t]*\r?\n/.exec(out.slice(end)))) end += blank[0].length;
    if (end >= out.length) {
      while ((blank = /(\r?\n)[ \t]*\r?\n$/.exec(out.slice(0, start)))) start -= blank[0].length - blank[1].length;
    }
    const atEnd = end >= out.length;
    out = out.slice(0, start) + out.slice(end);
    if (atEnd && !hadFinalNewline) out = out.replace(/\r?\n$/, '');
  }
  return out;
}

/**
 * Find headings (ATX or setext) whose sections become completely empty solely because
 * `blocks` are removed, cascading upward to empty parent headings while leaving
 * pre-existing empty headings untouched.
 */
function findOrphanedHeadingBlocks(text, blocks) {
  if (!text || blocks.length === 0) return [];
  const lines = [];
  let pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? text.length : nl + 1;
    lines.push({ text: text.slice(pos, end).replace(/\r?\n$/, ''), start: pos, end });
    pos = end;
  }
  if (lines.length === 0) return [];

  let i = 0;
  if (/^---[ \t]*$/.test(lines[0].text)) {
    const close = lines.findIndex((l, n) => n > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(l.text));
    if (close > 0) i = close + 1;
  }

  /** @type {Array<{ startLine: number, endLine: number, level: number, start: number, end: number }>} */
  const headings = [];
  for (; i < lines.length; i++) {
    const line = lines[i].text;
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1];
      const closeRe = new RegExp(`^[ \\t]*${marker[0]}{${marker.length},}[ \\t]*$`);
      i++;
      while (i < lines.length && !closeRe.test(lines[i].text)) i++;
      continue;
    }
    const bare = line.replace(/`[^`]*`/g, '');
    const commentAt = bare.indexOf('<!--');
    if (commentAt !== -1) {
      if (bare.indexOf('-->', commentAt + 4) === -1) {
        i++;
        while (i < lines.length && !lines[i].text.includes('-->')) i++;
      }
      continue;
    }
    const atx = ATX_HEADING_RE.exec(line);
    if (atx) {
      headings.push({ startLine: i, endLine: i, level: atx[1].length, start: lines[i].start, end: lines[i].end });
      continue;
    }
    if (
      i + 1 < lines.length &&
      line.trim() &&
      !NON_SETEXT_TEXT_RE.test(line) &&
      !SETEXT_UNDERLINE_RE.test(line) &&
      SETEXT_UNDERLINE_RE.test(lines[i + 1].text)
    ) {
      const level = lines[i + 1].text.trim()[0] === '=' ? 1 : 2;
      headings.push({ startLine: i, endLine: i + 1, level, start: lines[i].start, end: lines[i + 1].end });
      i++;
    }
  }
  if (headings.length === 0) return [];

  const removedLine = lines.map((l) => blocks.some((b) => b.start < l.end && l.start < b.end));
  const originallyRemoved = removedLine.slice();
  const orphaned = [];
  for (let hIdx = headings.length - 1; hIdx >= 0; hIdx--) {
    const h = headings[hIdx];
    let spanEnd = lines.length;
    for (let next = hIdx + 1; next < headings.length; next++) {
      if (headings[next].level <= h.level) {
        spanEnd = headings[next].startLine;
        break;
      }
    }
    let touched = false;
    let hasRemaining = false;
    for (let k = h.endLine + 1; k < spanEnd; k++) {
      if (originallyRemoved[k]) touched = true;
      if (!removedLine[k] && lines[k].text.trim().length > 0) {
        hasRemaining = true;
        break;
      }
    }
    if (touched && !hasRemaining) {
      for (let k = h.startLine; k <= h.endLine; k++) removedLine[k] = true;
      orphaned.push({ start: h.start, end: h.end });
    }
  }
  return orphaned;
}

/** Remove paragraph blocks and any headings left empty solely by those removals. */
function removeBlocksClean(text, blocks) {
  return removeBlocks(text, [...blocks, ...findOrphanedHeadingBlocks(text, blocks)]);
}

/**
 * True when removing `block` would orphan an immediately following list or structured block.
 * - Paragraphs ending in `:` before any list, code block, blockquote, or table are always lead-ins.
 * - When `requireColon` is false (shim conversion), any paragraph immediately before a list is guarded.
 */
function isLeadInBeforeBlock(text, block, { requireColon = true } = {}) {
  const rest = text.slice(block.end).replace(/^(?:[ \t]*\r?\n)*/, '');
  if (!rest) return false;
  const nl = rest.indexOf('\n');
  const nextLine = (nl === -1 ? rest : rest.slice(0, nl)).replace(/\r$/, '');
  if (!nextLine.trim()) return false;
  if (block.raw.trimEnd().endsWith(':') && BLOCK_FOLLOW_RE.test(nextLine)) return true;
  if (!requireColon && LIST_RE.test(nextLine)) return true;
  return false;
}

/** Insert `@spec` at the top of the body (after BOM and YAML frontmatter). */
export function prependImport(text, spec, finalNewline) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const head = /^\uFEFF?(?:---[ \t]*\r?\n(?:[^\n]*\n)*?(?:---|\.\.\.)[ \t]*(?:\r?\n|$))?/.exec(text)[0];
  const header = head.trim() && !head.endsWith('\n') ? head + eol : head;
  const body = text.slice(head.length).replace(/^(?:[ \t]*\r?\n)+/, '');
  if (body.trim()) return `${header}@${spec}${eol}${eol}${body}`;
  return `${header}@${spec}${finalNewline ? eol : ''}`;
}

function importsFile(file, targetPath) {
  const targetReal = realpathSafe(targetPath);
  return extractMarkdownAtImports(file.text).some((imp) => {
    const real = realpathSafe(path.resolve(path.dirname(file.path), imp.spec));
    return Boolean(real && targetReal && normalizeFsPath(real) === normalizeFsPath(targetReal));
  });
}

/**
 * Bounded transitive `@import` reachability check: returns `'cycle'` if `startFile`
 * already reaches `targetFile` directly or transitively (or resolves to the same file),
 * `'bounded'` if the traversal hit hop/visit limits (fail-closed), or `'none'`.
 */
function checkImportCycle(startFile, targetFile, rootDir, loadedFiles, opts, io) {
  const startReal = realpathSafe(startFile.path);
  const targetReal = realpathSafe(targetFile.path);
  const targetRealKey = targetReal ? normalizeFsPath(targetReal) : null;
  if (startFile.key === targetFile.key || (startReal && targetRealKey && normalizeFsPath(startReal) === targetRealKey)) {
    return 'cycle';
  }
  const visited = new Set([startFile.key]);
  if (startReal) visited.add(normalizeFsPath(startReal));
  const queue = [{ path: startFile.path, text: startFile.text, hop: 0 }];
  let visits = 0;

  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur) continue;
    const imports = extractMarkdownAtImports(cur.text);
    if (imports.length > 0 && cur.hop >= MAX_IMPORT_CYCLE_HOPS) return 'bounded';
    for (const imp of imports) {
      if (++visits > MAX_IMPORT_CYCLE_VISITS) return 'bounded';
      const candPath = canonicalPath(path.resolve(path.dirname(cur.path), imp.spec));
      const candKey = normalizeFsPath(candPath);
      const candReal = realpathSafe(candPath);
      const candRealKey = candReal ? normalizeFsPath(candReal) : null;
      if (candKey === targetFile.key || (candRealKey && targetRealKey && candRealKey === targetRealKey)) {
        return 'cycle';
      }
      if (visited.has(candKey) || (candRealKey && visited.has(candRealKey))) continue;
      visited.add(candKey);
      if (candRealKey) visited.add(candRealKey);

      const cached = loadedFiles.get(candKey);
      if (cached && !cached.error && typeof cached.text === 'string') {
        queue.push({ path: cached.path, text: cached.text, hop: cur.hop + 1 });
        continue;
      }
      if (!candReal || !isPathInsideDir(candReal, rootDir)) continue;
      if (!io.verifyNoSymlinkedAncestors(rootDir, candPath, 'instruction file', opts.platform).ok) continue;
      const read = io.readFileSingleFd(candPath, io.maxBytes, opts.fsOps || fs);
      if (!read.ok || read.buf.includes(0)) continue;
      queue.push({ path: candPath, text: read.buf.toString('utf8'), hop: cur.hop + 1 });
    }
  }
  return 'none';
}

function versionAtLeast(version, min) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(version || ''));
  if (!m) return false;
  for (let i = 0; i < 3; i++) {
    if (Number(m[i + 1]) !== min[i]) return Number(m[i + 1]) > min[i];
  }
  return true;
}

/** First file that would stop Claude Code from falling back to `<cwd>/AGENTS.md` once `CLAUDE.md` is gone. */
function findClaudeFallbackSuppressor(ctx) {
  const candidates = [path.join(ctx.cwd, 'CLAUDE.local.md'), path.join(ctx.cwd, '.claude', 'CLAUDE.md')];
  let cur = path.dirname(ctx.cwd);
  for (let i = 0; i < MAX_ANCESTOR_DEPTH; i++) {
    candidates.push(path.join(cur, 'CLAUDE.md'), path.join(cur, 'CLAUDE.local.md'));
    // `~/.claude/CLAUDE.md` is the user-global file and does not suppress the workspace fallback.
    if (normalizeFsPath(cur) !== normalizeFsPath(ctx.home)) candidates.push(path.join(cur, '.claude', 'CLAUDE.md'));
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return candidates.find((p) => lstatSafe(p)) || null;
}

function probeSymlink(dir, symlinkSync) {
  const probe = path.join(dir, `.hm-link-probe-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    symlinkSync(path.join(dir, '.hm-link-probe-target'), probe, 'file');
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.unlinkSync(probe);
    } catch {
      /* probe was never created */
    }
  }
}

function applySymlinkMode(globals, opts, state) {
  if (globals.length < 2 || !globals.every((f) => f.isGlobal)) {
    state.notes.push('Symlink consolidation applies only to global instruction files that share the paragraph.');
    return false;
  }
  if (!globals.every((f) => f.text === globals[0].text)) {
    state.notes.push('Partial overlap: the global files are not identical, so a symlink would drop unique instructions. Merge them manually first.');
    return false;
  }
  const canonical =
    globals.find((f) => opts.dupCanonical && f.key === keyOf(opts.dupCanonical)) ||
    globals.find((f) => path.basename(f.path) === 'AGENTS.md') ||
    globals[0];
  const links = globals.filter((f) => f !== canonical);
  if (!links.every((f) => probeSymlink(path.dirname(f.path), opts.symlinkSync || fs.symlinkSync))) {
    state.notes.push('This system cannot create file symlinks (on Windows, enable Developer Mode). Keep the copies and edit them together.');
    return false;
  }
  for (const f of links) {
    f.op = 'symlink';
    f.linkTarget = canonical.path;
    state.summaries.push(`Replace ${f.path} with a symlink to ${canonical.path}`);
    if (path.basename(f.path) === 'CLAUDE.md') state.warnings.add(COWORK_NOTE);
  }
  state.guardKeys.add(canonical.key);
  return true;
}

function applyDeleteClaudeMode(involved, agents, ctx, opts, state) {
  const claude = involved.find((f) => f.key === keyOf(path.join(ctx.cwd, 'CLAUDE.md')) && !f.error);
  const suppressor = findClaudeFallbackSuppressor(ctx);
  const chunks = (text) =>
    text
      .replace(/^\uFEFF/, '')
      .replace(/\r\n/g, '\n')
      .split(/\n[ \t]*\n/)
      .map((chunk) => chunk.split('\n').filter((l) => !/^@(?:\.\/)?AGENTS\.md\s*$/.test(l)).join('\n').trim())
      .filter(Boolean);
  if (!claude || !agents) {
    state.notes.push('Deleting CLAUDE.md needs both CLAUDE.md and AGENTS.md in the workspace root.');
    return false;
  }
  if (!versionAtLeast(opts.claudeVersion, MIN_CLAUDE_AGENTS_FALLBACK)) {
    state.notes.push(`Deleting CLAUDE.md needs Claude Code >= ${MIN_CLAUDE_AGENTS_FALLBACK.join('.')} to read AGENTS.md natively.`);
    return false;
  }
  if (suppressor) {
    state.notes.push(`Not deleting CLAUDE.md: ${suppressor} would stop Claude Code from reading AGENTS.md.`);
    return false;
  }
  const shared = new Set(chunks(agents.text));
  if (!chunks(claude.text).every((chunk) => shared.has(chunk))) {
    state.notes.push('Not deleting CLAUDE.md: it has content that AGENTS.md does not.');
    return false;
  }
  claude.op = 'delete';
  claude.text = '';
  agents.harnessIds.add('claude');
  state.guardKeys.add(agents.key);
  state.summaries.push(`Delete ${claude.path} (Claude Code reads AGENTS.md directly)`);
  return true;
}

function applyShimConsolidation(involved, agents, dp, matches, ctx, opts, io, state) {
  const shims = [
    { file: path.join(ctx.cwd, 'CLAUDE.md'), spec: 'AGENTS.md', id: 'claude' },
    { file: path.join(ctx.cwd, '.claude', 'CLAUDE.md'), spec: '../AGENTS.md', id: 'claude' },
    { file: path.join(ctx.cwd, 'GEMINI.md'), spec: './AGENTS.md', id: 'gemini' },
  ];
  let changed = false;
  for (const shim of shims) {
    const local = involved.find((f) => f.key === keyOf(shim.file));
    if (!agents || !local || agents.isGlobal || local.isGlobal || matches(local).length === 0 || matches(agents).length === 0) continue;
    const agentsReal = realpathSafe(agents.path);
    if (!agentsReal || !isPathInsideDir(agentsReal, ctx.root)) {
      state.notes.push(`${agents.path} resolves outside the project root; not importing it.`);
      continue;
    }
    const sharedText = new Set(extractSignificantParagraphs(agents.text).map((p) => p.normalized));
    const hasImport = importsFile(local, agents.path);
    if (!hasImport) {
      const cycleStatus = checkImportCycle(agents, local, ctx.root, state.files, opts, io);
      if (cycleStatus === 'cycle') {
        state.notes.push(`${agents.path} already imports ${local.path}; skipping @${shim.spec} shim to avoid an @import cycle.`);
        continue;
      }
      if (cycleStatus === 'bounded') {
        state.notes.push(`${agents.path} has a deep or large @import graph; review manually before converting ${local.path} to a @${shim.spec} shim.`);
        continue;
      }
    }
    const allRedundant = extractSignificantParagraphs(local.text).filter(
      (p) => sharedText.has(p.normalized) && (!hasImport || p.hash === dp.hash)
    );
    if (!allRedundant.some((p) => p.hash === dp.hash)) {
      state.notes.push(`${local.path}: the copy differs in letter case from AGENTS.md; review manually.`);
      continue;
    }
    const redundant = allRedundant.filter((p) => !isLeadInBeforeBlock(local.text, p, { requireColon: hasImport }));
    if (!redundant.some((p) => p.hash === dp.hash)) {
      state.notes.push(`${local.path}: paragraph introduces a following list or block; review manually to avoid leaving an orphaned block.`);
      continue;
    }
    const stripped = removeBlocksClean(local.text, redundant);
    state.edit(local, hasImport ? stripped : prependImport(stripped, shim.spec, local.text.endsWith('\n')));
    agents.harnessIds.add(shim.id);
    state.guardKeys.add(agents.key);
    state.summaries.push(
      hasImport
        ? `Remove ${redundant.length} paragraph(s) from ${local.path} already imported from AGENTS.md`
        : `Convert ${local.path} to a @${shim.spec} shim (unique sections kept)`
    );
    changed = true;
  }
  return changed;
}

function applyGlobalProjectStrip(holders, matches, strip, state) {
  const sharesHarness = (a, b) => [...a.harnessIds].some((id) => b.harnessIds.has(id));
  const globals = holders().filter((f) => f.isGlobal);
  const locals = holders().filter((f) => f.inProject);
  const paired = (strip === 'global' ? globals : locals).filter((f) =>
    (strip === 'global' ? locals : globals).some((other) => sharesHarness(f, other))
  );
  if (paired.length === 0) return false;
  state.stripChoice = true;
  const kept = (strip === 'global' ? locals : globals).filter((f) => paired.some((p) => sharesHarness(p, f)));
  let changed = false;
  for (const f of paired) {
    const safeBlocks = matches(f).filter((b) => !isLeadInBeforeBlock(f.text, b, { requireColon: true }));
    if (safeBlocks.length === 0) {
      state.notes.push(`${f.path}: paragraph introduces a following list or block; review manually to avoid leaving an orphaned block.`);
      continue;
    }
    state.edit(f, removeBlocksClean(f.text, safeBlocks));
    state.summaries.push(`Remove the ${strip} copy from ${f.path} (keeping the ${strip === 'global' ? 'project' : 'global'} copy)`);
    changed = true;
  }
  if (changed) {
    for (const f of kept) state.guardKeys.add(f.key);
    state.warnings.add(
      strip === 'global'
        ? 'Other projects will no longer get this paragraph from your global instructions.'
        : 'Teammates, CI, and clean homes will no longer get this paragraph from the project.'
    );
  }
  return changed;
}

/**
 * Plan one combined fix for one or more duplicate-paragraph items. Never writes to disk.
 *
 * Options: `dupStrip` (`'project'` default, or `'global'`), `dupMode` (`'symlink'` | `'delete-claude'`),
 * `claudeVersion` (required for `delete-claude`), `dupCanonical`, `symlinkSync`.
 *
 * @param {any | any[]} itemOrItems
 * @param {any} opts
 * @param {{ readFileSingleFd: Function, verifyNoSymlinkedAncestors: Function, buildRedactedUnifiedDiff: Function, maxBytes: number }} io
 */
export function planDuplicateParagraphFix(itemOrItems, opts, io) {
  const items = (Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems]).filter(isDuplicateParagraphItem);
  const primary = items[0];
  const base = {
    kind: 'instruction-hygiene',
    key:
      items.length > 1 ? `instruction-hygiene:duplicate-paragraph:batch:${items.length}` : primary?.key || null,
    title:
      items.length > 1
        ? `Deduplicate ${items.length} instruction paragraphs`
        : primary?.title || 'Deduplicate instruction paragraph',
    fixTier: 'confirm-with-diff',
    targetPath: primary?.path || null,
    item: primary,
    items,
  };
  if (!primary) return { ...base, ok: true, status: 'skipped', reason: 'No duplicate paragraph metadata' };

  const ctx = buildContext(opts);
  const mode = opts.dupMode || 'auto';
  const strip = opts.dupStrip === 'global' ? 'global' : 'project';
  /** @type {Map<string, any>} */
  const files = new Map();
  const state = {
    files,
    notes: [],
    warnings: new Set(),
    summaries: [],
    guardKeys: new Set(),
    stripChoice: false,
    edit: (file, text) => {
      file.text = text;
      file.op = 'write';
    },
  };
  const loadCounts = [];

  const load = (rawPath, occ) => {
    const p = canonicalPath(rawPath);
    const key = normalizeFsPath(p);
    const isGlobal = isGlobalFilePath(p, key, occ, ctx);
    if (files.has(key)) {
      const existing = files.get(key);
      if (isGlobal && !existing.isGlobal) {
        existing.isGlobal = true;
        existing.inProject = false;
      }
      return existing;
    }
    if (!lstatSafe(p)) return null;
    const inProject = !isGlobal && isPathInsideDir(p, ctx.root);
    const file = { key, path: p, isGlobal, inProject, harnessIds: new Set(), after: null, op: null, error: null };
    if (inProject) {
      const anc = io.verifyNoSymlinkedAncestors(ctx.root, p, 'instruction file', opts.platform);
      if (!anc.ok) file.error = anc.error;
    }
    const read = file.error ? null : io.readFileSingleFd(p, io.maxBytes, opts.fsOps || fs);
    if (read && !read.ok) file.error = read.error;
    else if (read) {
      const text = read.buf.toString('utf8');
      if (read.buf.includes(0) || !Buffer.from(text, 'utf8').equals(read.buf)) file.error = 'Not a UTF-8 text file';
      else Object.assign(file, { read, before: text, text });
    }
    files.set(key, file);
    return file;
  };

  for (const item of items) {
    const dp = item.duplicateParagraph;
    const involved = [];
    for (const occ of dp.occurrences) {
      const file = load(occ.path, occ);
      if (!file) continue;
      for (const id of occ.harnessIds || []) file.harnessIds.add(id);
      if (!involved.includes(file)) involved.push(file);
    }
    // A path that is now a symlink to another occurrence is the same file, not a second copy.
    const physical = new Set(involved.map((f) => f.key));
    for (const f of involved.slice()) {
      const real = lstatSafe(f.path)?.isSymbolicLink() ? realpathSafe(f.path) : null;
      if (real && physical.has(normalizeFsPath(real))) involved.splice(involved.indexOf(f), 1);
    }
    for (const f of involved.filter((x) => x.error)) state.notes.push(`${f.path}: ${f.error}`);
    const matches = (f) => (f.error || f.op === 'delete' ? [] : extractSignificantParagraphs(f.text).filter((p) => p.hash === dp.hash));
    const holders = () => involved.filter((f) => matches(f).length > 0);
    const total = () => involved.reduce((n, f) => n + matches(f).length, 0);
    if (total() < 2) continue;

    const countLoads = () => {
      const counts = new Map();
      for (const f of involved) {
        const n = matches(f).length;
        for (const id of f.harnessIds) counts.set(id, (counts.get(id) || 0) + n);
      }
      return counts;
    };
    const beforeCounts = countLoads();
    let changed = false;
    const notesBefore = state.notes.length;
    const separatedRepeats = [];
    const agentsKey = keyOf(path.join(ctx.cwd, 'AGENTS.md'));
    const agents = involved.find((f) => f.key === agentsKey && !f.error);

    if (mode === 'symlink') {
      changed = applySymlinkMode(holders(), opts, state);
    } else if (mode === 'delete-claude') {
      changed = applyDeleteClaudeMode(involved, agents, ctx, opts, state);
    } else {
      // 1. Same-file: only an adjacent, byte-identical paragraph under the same heading is removed.
      for (const f of holders()) {
        const found = matches(f);
        const redundant = found.filter((cur, i) => {
          const prev = found[i - 1];
          return prev && prev.raw === cur.raw && prev.section === cur.section && !f.text.slice(prev.end, cur.start).trim();
        });
        if (redundant.length > 0) {
          state.edit(f, removeBlocks(f.text, redundant));
          state.summaries.push(`Remove ${redundant.length} adjacent repeat(s) in ${f.path}`);
          changed = true;
        }
        if (found.length - redundant.length > 1) separatedRepeats.push(f);
      }
      // 2. Workspace CLAUDE.md / GEMINI.md that duplicates AGENTS.md.
      if (applyShimConsolidation(involved, agents, dp, matches, ctx, opts, io, state)) changed = true;
      // 3. Global + project copy loaded by the same harness.
      if (applyGlobalProjectStrip(holders, matches, strip, state)) changed = true;
    }

    // Reported only after every rule ran: a shim or strip may have removed these repeats.
    for (const f of separatedRepeats) {
      const left = matches(f);
      if (left.length > 1) {
        state.notes.push(`${f.path}: non-adjacent repeats need manual review (lines ${left.map((p) => p.lineStart).join(', ')}).`);
      }
    }

    if (!changed) {
      if (state.notes.length === notesBefore) {
        const left = holders();
        state.notes.push(
          left.length > 1 && left.every((f) => f.isGlobal)
            ? 'Global files for different harnesses each load one copy. Codex has no @import and global GEMINI.md rejects external imports. If the files are identical, consolidate them with a symlink (hm Doctor TUI, Actions menu); otherwise edit them together.'
            : `No safe automatic rewrite for ${left.map((f) => f.path).join(', ')}; review manually.`
        );
      }
      continue;
    }
    const afterCounts = countLoads();
    const ids = new Set([...beforeCounts.keys(), ...afterCounts.keys()]);
    // A shim or symlink still delivers one copy through the surviving file.
    loadCounts.push(
      `Copies loaded per session: ${[...ids].map((id) => `${id} ${beforeCounts.get(id) || 0} -> ${mode === 'symlink' ? 1 : afterCounts.get(id) || 0}`).join(', ')}`
    );
  }

  const changedFiles = [...files.values()].filter((f) => f.op);
  if (changedFiles.length === 0) {
    if (state.notes.length === 0) return { ...base, ok: true, status: 'noop', reason: 'Duplicate paragraph already resolved' };
    const reason = [...new Set(state.notes)].join(' ');
    return { ...base, ok: true, status: 'skipped', reason, manualGuidance: reason };
  }

  const snapshot = (f) => ({
    path: f.path,
    beforeSha256: f.read.sha256,
    beforeIno: f.read.stat.ino,
    beforeDev: f.read.stat.dev,
    inProject: f.inProject,
  });
  const edits = changedFiles.map((f) => ({
    ...snapshot(f),
    type: f.op,
    mode: Number(f.read.stat.mode) & 0o777,
    ...(f.op === 'write' ? { afterText: f.text } : {}),
    ...(f.op === 'symlink' ? { linkTarget: f.linkTarget } : {}),
  }));
  const guards = [...state.guardKeys].map((k) => files.get(k)).filter((f) => f && !f.op).map(snapshot);
  const diffText = changedFiles
    .filter((f) => f.op !== 'symlink')
    .map((f) => io.buildRedactedUnifiedDiff(f.before, f.text, { filePath: f.path }).diffText)
    .join('\n');
  const allWarnings = [...state.warnings, ...new Set(state.notes)];
  const summary = [...state.summaries, ...new Set(loadCounts)].join('; ');
  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: edits[0].path,
    projectRoot: ctx.root,
    edits,
    guards,
    ...(diffText ? { diffText, diffLines: diffText.split('\n') } : {}),
    summary,
    stripChoice: state.stripChoice,
    deletesFiles: edits.some((e) => e.type === 'delete'),
    ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
    previewLines: [...state.summaries, ...new Set(loadCounts), ...allWarnings.map((w) => `Warning: ${w}`)],
  };
}

/**
 * Apply a plan from `planDuplicateParagraphFix`: re-verify hashes, back up, re-verify, write atomically.
 *
 * @param {any} plan
 * @param {any} opts
 * @param {{ readFileSingleFd: Function, verifyNoSymlinkedAncestors: Function, invokeBackupStrict: Function, mergeExtraAllowedRoots: Function, maxBytes: number }} io
 * @feature config-writes
 * @boundary Backs up, re-checks hashes, then atomically rewrites, deletes, or symlinks the planned instruction files.
 */
export async function applyDuplicateParagraphFix(plan, opts, io) {
  const verify = () => {
    if (plan.edits.some((e) => e.type === 'delete')) {
      const suppressor = findClaudeFallbackSuppressor(buildContext(opts));
      if (suppressor) return `${suppressor} would stop Claude Code from reading AGENTS.md`;
    }
    for (const f of [...plan.edits, ...plan.guards]) {
      if (f.inProject) {
        const anc = io.verifyNoSymlinkedAncestors(plan.projectRoot, f.path, 'instruction file', opts.platform);
        if (!anc.ok) return anc.error;
      }
      const read = io.readFileSingleFd(f.path, io.maxBytes, opts.fsOps || fs);
      if (!read.ok) return read.error;
      if (read.sha256 !== f.beforeSha256 || read.stat.ino !== f.beforeIno || read.stat.dev !== f.beforeDev) {
        return `${f.path} changed on disk since diff preview was generated`;
      }
    }
    return null;
  };
  const fail = (error) => ({ ...plan, ok: false, status: 'failed', error });

  const before = verify();
  if (before) return fail(`Aborted: ${before}`);
  const targets = plan.edits.map((e) => e.path);
  const backup = await io.invokeBackupStrict('doctor-fix-duplicate-paragraph', targets, {
    ...opts,
    ...(plan.projectRoot ? { projectRoot: plan.projectRoot } : {}),
    extraAllowedRoots: io.mergeExtraAllowedRoots(opts.extraAllowedRoots, plan.projectRoot, ...targets.map((t) => path.dirname(t))),
    note: 'Before duplicate instruction paragraph fix',
  });
  if (!backup.ok) return fail(`Aborted: ${backup.error}`);
  const after = verify();
  if (after) return fail(`Aborted after backup: ${after} (re-run preview)`);

  try {
    for (const e of plan.edits) {
      if (e.type === 'write') {
        writeFileAtomic(e.path, e.afterText, { mode: e.mode, platform: opts.platform, tmpPrefix: '.hm-dedupe-para', expectedHash: e.beforeSha256 });
      } else if (e.type === 'delete') {
        fs.unlinkSync(e.path);
      } else {
        const tmp = `${e.path}.hm-link-${crypto.randomBytes(4).toString('hex')}`;
        (opts.symlinkSync || fs.symlinkSync)(e.linkTarget, tmp, 'file');
        try {
          fs.renameSync(tmp, e.path);
        } catch (err) {
          fs.rmSync(tmp, { force: true });
          throw err;
        }
      }
    }
  } catch (err) {
    return { ...fail(`${err?.message || err} (restore from backup ${backup.backupId})`), backupId: backup.backupId };
  }
  return {
    ...plan,
    ok: true,
    status: 'applied',
    backupId: backup.backupId,
    message: `${plan.summary} (backup: ${backup.backupId})`,
  };
}

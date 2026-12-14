// Doctor item fields shared by `hm doctor` and the project audit for duplicate instruction paragraphs.
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';

const SHIM_REL_PATHS = ['CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'GEMINI.md'];

/** @param {any} occ */
function effectiveScope(occ) {
  return String(occ?.originScope || occ?.scope || '');
}

/** @param {any} occ */
function isWorkspaceOccurrence(occ) {
  const s = effectiveScope(occ);
  return s === 'workspace' || (s === 'import' && !occ?.originScope);
}

/**
 * True when occurrences contain a workspace `AGENTS.md` paired with a consolidatable
 * `CLAUDE.md`, `.claude/CLAUDE.md`, or `GEMINI.md` in the same workspace directory.
 *
 * @param {any[]} occurrences
 * @returns {boolean}
 */
export function hasWorkspaceShimPair(occurrences) {
  if (!Array.isArray(occurrences) || occurrences.length < 2) return false;
  const wsOccs = occurrences.filter((o) => typeof o?.path === 'string' && o.path && isWorkspaceOccurrence(o));
  if (wsOccs.length < 2) return false;
  const normSet = new Set(wsOccs.map((o) => normalizeFsPath(path.resolve(o.path))));
  for (const occ of wsOccs) {
    const abs = path.resolve(occ.path);
    const dir = path.dirname(abs);
    if (normalizeFsPath(abs) !== normalizeFsPath(path.join(dir, 'AGENTS.md'))) continue;
    if (SHIM_REL_PATHS.some((rel) => normSet.has(normalizeFsPath(path.join(dir, rel))))) {
      return true;
    }
  }
  return false;
}

/**
 * True when a global occurrence and a workspace occurrence share at least one harness.
 *
 * @param {any[]} occurrences
 * @returns {boolean}
 */
export function hasGlobalProjectSameHarnessPair(occurrences) {
  if (!Array.isArray(occurrences) || occurrences.length < 2) return false;
  const globals = occurrences.filter((o) => effectiveScope(o) === 'global' && Array.isArray(o?.harnessIds));
  const locals = occurrences.filter((o) => isWorkspaceOccurrence(o) && Array.isArray(o?.harnessIds));
  return globals.some((g) => locals.some((p) => g.harnessIds.some((id) => p.harnessIds.includes(id))));
}

/**
 * Decide whether `hm doctor` should emit a diagnostic finding for a duplicate paragraph.
 * Cross-harness global-only (or non-consolidatable) maintenance duplicates where no single
 * harness loads more than one copy are intentional across independent harnesses.
 *
 * @param {any} dup One `auditRulesBudget().duplicateParagraphs` record.
 * @returns {boolean}
 */
export function shouldEmitDoctorDuplicateParagraph(dup) {
  if (!dup || typeof dup !== 'object') return false;
  if (dup.classification === 'double-load' || dup.sameFile) return true;
  if (dup.globalOnly) return false;
  return hasWorkspaceShimPair(dup.occurrences);
}

/**
 * True when a duplicate-paragraph Doctor item has a deterministic automatic rewrite
 * supported by `planDuplicateParagraphFix` in default (`auto`) mode.
 *
 * @param {any} item
 * @returns {boolean}
 */
export function isDuplicateParagraphAutoFixable(item) {
  if (
    item?.kind !== 'instruction-hygiene' ||
    !String(item.key || '').startsWith('instruction-hygiene:duplicate-paragraph:') ||
    !item.duplicateParagraph?.hash ||
    !Array.isArray(item.duplicateParagraph.occurrences)
  ) {
    return false;
  }
  const dp = item.duplicateParagraph;
  if (dp.sameFile && dp.hasAdjacentRepeat !== false) return true;
  if (!dp.globalOnly && hasWorkspaceShimPair(dp.occurrences)) return true;
  if (dp.classification === 'double-load' && hasGlobalProjectSameHarnessPair(dp.occurrences)) return true;
  return false;
}

/**
 * @param {any} dup One `auditRulesBudget().duplicateParagraphs` record.
 * @param {(file: string) => string} [showPath] Path formatter for human-readable text.
 */
export function buildDuplicateParagraphFinding(dup, showPath = (f) => f) {
  const doubled = dup.classification === 'double-load';
  const where = dup.occurrences.map((o) => `${showPath(o.path)}:${o.lineStart}`).join(', ');
  const span = dup.files.length === 1 ? 'within 1 file' : `across ${dup.files.length} files`;
  return {
    severity: doubled ? 'warn' : 'info',
    title: `Duplicate instruction paragraph (~${dup.estimatedTokens} tokens) ${span}`,
    subtitle: `${dup.classification} · ${dup.crossScope ? 'global & project' : dup.sameFile ? 'same file' : 'multi-file'}`,
    detail: `Duplicated paragraph (${dup.charLength} chars, ~${dup.estimatedTokens} tokens) appears at ${where}. ${
      doubled
        ? 'At least one harness loads two or more copies in the same session.'
        : 'No single harness loads more than one copy; this is a maintenance duplicate.'
    }`,
    duplicateParagraph: {
      hash: dup.hash,
      classification: dup.classification,
      consumers: dup.consumers,
      preview: dup.preview,
      files: dup.files,
      scopes: dup.scopes,
      occurrences: dup.occurrences,
      crossScope: dup.crossScope,
      globalOnly: Boolean(dup.globalOnly),
      hasAdjacentRepeat: Boolean(dup.hasAdjacentRepeat),
      sameFile: dup.sameFile,
    },
  };
}

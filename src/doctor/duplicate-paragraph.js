// Doctor item fields shared by `hm doctor` and the project audit for duplicate instruction paragraphs.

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
      sameFile: dup.sameFile,
    },
  };
}

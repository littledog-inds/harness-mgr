export const STARTUP_BUDGET_HINT =
  'Run `hm skills --budget` for combined rules + skills. Use `hm rules --budget` for a rules-file breakdown.';

/**
 * @param {string} key
 * @param {string} pathLabel
 * @param {string} sizeHint
 */
export function instructionSizeSteps(key, pathLabel, sizeHint) {
  if (key.startsWith('instruction-size:startup-budget:')) {
    return [
      STARTUP_BUDGET_HINT,
      'Shorten auto-invocable skill descriptions or move detailed rules into on-demand files.',
      'Re-run `hm doctor` to check the combined startup budget.',
    ];
  }
  return [
    `Preview or open ${pathLabel}${sizeHint ? ` (${sizeHint})` : ''} to locate bulky reference docs, logs, or duplicated sections loaded at startup.`,
    'Split detailed reference material into on-demand files, scoped `.claude/rules/*.md` files, or modular `@`-imported docs so core instructions stay within harness caps (<=200 lines for CLAUDE.md, <40,000 chars for sub-rules, or within `project_doc_max_bytes` for Codex).',
    'Use `hm rules --budget` for a rules-file breakdown, then re-run `hm doctor`.',
  ];
}

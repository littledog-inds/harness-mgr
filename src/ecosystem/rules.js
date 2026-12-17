// Modular instruction rules scanner & startup context budget auditor (#1098).

export {
  DEFAULT_STARTUP_TOKEN_ERROR,
  DEFAULT_STARTUP_TOKEN_WARN,
  MAX_BUDGET_IMPORT_HOPS,
  MAX_BUDGET_IMPORT_VISITS,
  collectBoundedRuleDirFiles,
  countRuleLines,
  estimateRuleTokens,
  extractMarkdownAtImports,
  hasPathScopedClaudeFrontmatter,
  parseMdcFrontmatter,
} from './rules/frontmatter.js';

export { scanRulesFiles } from './rules/scan.js';

export {
  auditRulesBudget,
  extractSignificantParagraphs,
  resolveBudgetImportTarget,
} from './rules/budget.js';

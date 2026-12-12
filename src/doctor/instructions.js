// Doctor: instruction and rules hygiene orchestrator (CLAUDE.md / AGENTS.md / rules / @imports / SKILL.md).

import { createInstructionScanContext } from './instruction-context.js';
import {
  checkWorkspaceInstructionFiles,
  checkIgnoredOverrideFiles,
  checkCodexAgentsBudget,
  checkClaudeRootFiles,
  checkClaudeSubdirAndRuleFiles,
  checkClaudeAutoMemory,
} from './instruction-checks.js';
import { checkInstructionImports } from './instruction-import-checks.js';
import { checkSkillDirectories } from './instruction-skills.js';
import { checkDanglingTopLevelInstructionSymlinks, checkManagedRulesDrift } from './rules-sync-health.js';

/**
 * Cross-harness instruction precedence, documented file-length/truncation caps,
 * broken @imports & dangling symlinks, and Markdown/SKILL.md integrity hygiene (#152).
 * Uses bounded single-FD O_NOFOLLOW reads, opendirSync enumeration, and never echoes raw file contents.
 */
export function checkInstructionAndRulesHygiene(opts = {}) {
  const c = createInstructionScanContext(opts);
  if (!c) return { items: [] };
  checkWorkspaceInstructionFiles(c);
  checkIgnoredOverrideFiles(c);
  checkCodexAgentsBudget(c);
  checkClaudeRootFiles(c);
  Object.assign(c, checkClaudeSubdirAndRuleFiles(c));
  checkClaudeAutoMemory(c);
  checkInstructionImports(c);
  checkSkillDirectories(c);
  checkDanglingTopLevelInstructionSymlinks(c);
  checkManagedRulesDrift(c, opts);
  return { items: c.items };
}

// Fast, read-only, strictly repo-only project audit engine & Git .gitignore leak detector (Issues #288, #293)
// Zero global home-directory reads, zero WSL probes, zero network requests, zero secret leaks.
// Thin public barrel: the implementation lives in focused submodules under src/project-audit/.

export {
  buildSafeDirectoryArgs,
  buildGitCheckArgs,
} from './project-audit/git.js';
export {
  parseGitignoreRules,
  isIgnoredByGitignoreRules,
} from './project-audit/gitignore-rules.js';
export {
  checkGitignoreLeaksAsync,
  checkGitignoreLeaksSync,
} from './project-audit/gitignore.js';
export {
  projectAuditRoots,
} from './project-audit/shared.js';
export {
  repoClaudeSettingsReadAgents,
} from './project-audit/claude-settings.js';
export {
  collectRepoMcpServers,
  collectRepoMcpServersInChain,
} from './project-audit/mcp.js';
export {
  runProjectDoctorAudit,
} from './project-audit/index.js';
export {
  escapeGithubAnnotationProperty,
  escapeGithubAnnotationMessage,
  formatProjectAuditGithub,
  formatProjectAuditText,
  formatProjectAuditJson,
} from './project-audit/format.js';

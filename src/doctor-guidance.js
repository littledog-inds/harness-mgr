// Canonical guidance provenance registry for every Doctor rule kind and sub-rule (#922).

import { createGuidance, cloneGuidance, validateGuidance } from './guidance.js';

const g = createGuidance;

/**
 * Canonical guidance provenance entry for every Doctor kind registered in `DOCTOR_KIND_META`.
 * Opinionated `hm` checks are honestly labeled `hm-heuristic`.
 *
 * @type {Readonly<Record<string, Readonly<import('./guidance.js').GuidanceProvenance>>>}
 */
export const DOCTOR_RULE_GUIDANCE = Object.freeze({
  repair: g({
    basis: 'hm-heuristic',
    source: 'hm harness binary health check',
  }),
  'config-syntax': g({
    basis: 'spec',
    source: 'JSON / TOML / YAML Configuration Syntax Specifications',
    url: 'https://www.rfc-editor.org/rfc/rfc8259',
  }),
  'config-secret': g({
    basis: 'security-advisory',
    source: 'OWASP Secrets Management Cheat Sheet',
    url: 'https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html',
  }),
  'mcp-hm-launcher-stale': g({ basis: 'hm-heuristic', source: 'hm local MCP launcher and Node runtime requirements' }),
  'mcp-broken': g({
    basis: 'spec',
    source: 'Model Context Protocol (MCP) Transports Specification',
    url: 'https://modelcontextprotocol.io/specification',
  }),
  'mcp-live-error': g({
    basis: 'spec',
    source: 'Model Context Protocol (MCP) Lifecycle Specification',
    url: 'https://modelcontextprotocol.io/specification',
  }),
  'mcp-live-timeout': g({
    basis: 'hm-heuristic',
    source: 'hm live MCP handshake timeout threshold',
  }),
  'mcp-context-cost': g({
    basis: 'hm-heuristic',
    source: 'hm MCP tool schema context-token budget heuristic',
  }),
  'mcp-windows': g({
    basis: 'security-advisory',
    source: 'Node.js Security Release (CVE-2024-27980)',
    url: 'https://nodejs.org/en/blog/vulnerability/april-2024-security-releases-2',
  }),
  'lsp-broken': g({
    basis: 'spec',
    source: 'Language Server Protocol (LSP) Specification 3.17',
    url: 'https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/',
  }),
  'lsp-unwired': g({
    basis: 'hm-heuristic',
    source: 'hm unwired installed LSP heuristic',
  }),
  'hook-broken': g({
    basis: 'hm-heuristic',
    source: 'hm harness hook target validation',
  }),
  'statusline-broken': g({
    basis: 'hm-heuristic',
    source: 'hm statusline command validation',
  }),
  'hook-crlf': g({
    basis: 'spec',
    source: 'POSIX execve Shebang Interpreter Line Handling',
    url: 'https://pubs.opengroup.org/onlinepubs/9699919799/functions/exec.html',
  }),
  'hook-hygiene': g({
    basis: 'hm-heuristic',
    source: 'hm synchronous lifecycle hook hygiene heuristic',
  }),
  'instruction-hygiene': g({
    basis: 'hm-heuristic',
    source: 'hm cross-harness instruction hygiene check',
  }),
  'instruction-shadowing': g({
    basis: 'hm-heuristic',
    source: 'hm cross-harness instruction precedence heuristic',
  }),
  'instruction-size': g({
    basis: 'hm-heuristic',
    source: 'hm instruction and context budget heuristic',
  }),
  'skill-broken-reference': g({
    basis: 'spec',
    source: 'Agent Skills Specification (Progressive Disclosure References)',
    url: 'https://agentskills.io/specification',
  }),
  'skill-budget': g({
    basis: 'spec',
    source: 'Agent Skills Specification (Description & Body Budgets)',
    url: 'https://agentskills.io/specification',
  }),
  'skill-eager-load': g({
    basis: 'hm-heuristic',
    source: 'hm progressive-disclosure eager-load heuristic',
  }),
  'project-manifest-invalid': g({
    basis: 'spec',
    source: 'Harness Manager Project Manifest Schema (hm.json)',
  }),
  'project-harness-missing': g({
    basis: 'spec',
    source: 'Harness Manager Project Manifest Schema (hm.json)',
  }),
  'project-harness-version': g({
    basis: 'spec',
    source: 'Harness Manager Project Manifest Schema (hm.json)',
  }),
  'project-mcp-missing': g({
    basis: 'spec',
    source: 'Harness Manager Project Manifest Schema (hm.json)',
  }),
  'project-instruction-missing': g({
    basis: 'spec',
    source: 'Harness Manager Project Manifest Schema (hm.json)',
  }),
  'host-check-skipped': g({
    basis: 'hm-heuristic',
    source: 'hm project-only isolation boundary',
  }),
  'gitignore-leak': g({
    basis: 'security-advisory',
    source: 'OWASP Secrets Management Cheat Sheet (Prevent Credential Commits)',
    url: 'https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html',
  }),
  'workspace-approval': g({
    basis: 'security-advisory',
    source: 'OWASP Least Privilege Guidance (Workspace Approval Scope)',
    url: 'https://owasp.org/www-project-top-ten/',
  }),
  'live-auth-expired': g({
    basis: 'hm-heuristic',
    source: 'hm read-only Tier-1 auth token expiry inspection',
  }),
  'auth-perms': g({
    basis: 'security-advisory',
    source: 'OWASP Secrets Management Cheat Sheet (0600 Credential Permissions)',
    url: 'https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html',
  }),
  'stale-lock': g({
    basis: 'hm-heuristic',
    source: 'hm stale lockfile age and liveness heuristic',
  }),
  'lsp-off-path': g({
    basis: 'hm-heuristic',
    source: 'hm PATH discoverability check for installed LSP binaries',
  }),
  path: g({
    basis: 'hm-heuristic',
    source: 'hm PATH discoverability check for installed harness binaries',
  }),
  'path-not-persisted': g({
    basis: 'hm-heuristic',
    source: 'hm active command directory compared with the saved PATH',
  }),
  'path-pending-restart': g({
    basis: 'hm-heuristic',
    source: 'hm shell profile PATH reload check',
  }),
  'not-in-path': g({
    basis: 'hm-heuristic',
    source: 'hm PATH discoverability check for installed harness binaries',
  }),
  'npm-allow-scripts': g({
    basis: 'vendor-doc',
    source: 'npm CLI Scripts & allowScripts Documentation',
    url: 'https://docs.npmjs.com/cli/v11/using-npm/scripts',
  }),
  duplicate: g({
    basis: 'hm-heuristic',
    source: 'hm duplicate harness installation detection',
  }),
  'skill-overlap': g({
    basis: 'hm-heuristic',
    source: 'hm oversized skill overlap and leaner-alternative heuristic',
  }),
  'skill-size': g({
    basis: 'spec',
    source: 'Agent Skills Specification (SKILL.md 500-Line Budget)',
    url: 'https://agentskills.io/specification',
  }),
  'skill-duplicate': g({
    basis: 'hm-heuristic',
    source: 'hm duplicate skill copy detection',
  }),
  'hook-duplicate': g({
    basis: 'hm-heuristic',
    source: 'hm duplicate lifecycle hook detection',
  }),
  arch: g({
    basis: 'vendor-doc',
    source: 'Apple Rosetta 2 & Windows Arm64 Emulation Guidance',
    url: 'https://support.apple.com/en-us/102527',
  }),
  'desktop-cli': g({
    basis: 'hm-heuristic',
    source: 'hm bundled editor CLI companion PATH check',
  }),
  'arch-mismatch': g({
    basis: 'vendor-doc',
    source: 'Apple Rosetta 2 & Windows Arm64 Emulation Guidance',
    url: 'https://support.apple.com/en-us/102527',
  }),
  'state-bloat': g({
    basis: 'hm-heuristic',
    source: 'hm harness state directory size heuristic',
  }),
  'data-footprint': g({
    basis: 'hm-heuristic',
    source: 'hm bounded harness data directory scan',
  }),
  'cache-bloat': g({
    basis: 'hm-heuristic',
    source: 'hm reclaimable harness cache threshold (250 MB / 24h guard)',
  }),
  'hm-shadowed': g({
    basis: 'hm-heuristic',
    source: 'hm shadowed CLI installation detection on PATH',
  }),
  'hm-cloud-git': g({
    basis: 'hm-heuristic',
    source: 'hm cloud-synced Git worktree lock-contention heuristic',
  }),
  'hm-wsl-interop': g({
    basis: 'vendor-doc',
    source: 'Microsoft WSL Interoperability & Cross-OS Filesystem Docs',
    url: 'https://learn.microsoft.com/en-us/windows/wsl/filesystems',
  }),
  'path-hygiene': g({
    basis: 'hm-heuristic',
    source: 'hm PATH dead-directory and duplicate-entry hygiene check',
  }),
  toolchain: g({
    basis: 'hm-heuristic',
    source: 'hm core developer toolchain readiness check',
  }),
  'node-eol': g({
    basis: 'vendor-doc',
    source: 'Node.js Release Working Group LTS/EOL Schedule',
    url: 'https://nodejs.org/en/about/previous-releases',
  }),
  'node-bundled': g({ basis: 'hm-heuristic', source: 'hm app bundle and standalone Node.js path checks' }),
  'node-outdated': g({
    basis: 'vendor-doc',
    source: 'Node.js Release Working Group Active LTS Schedule',
    url: 'https://nodejs.org/en/about/previous-releases',
  }),
  'skill-override': g({
    basis: 'hm-heuristic',
    source: 'hm local skill override drift detection',
  }),
  'auth-conflict': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Settings (API Key vs OAuth Precedence)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/settings',
  }),
  'live-auth-conflict': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Settings (API Key vs OAuth Precedence)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/settings',
  }),
  'live-auth-status': g({
    basis: 'hm-heuristic',
    source: 'hm read-only Tier-1 auth probe summary',
  }),
  'auth-override': g({
    basis: 'hm-heuristic',
    source: 'hm provider base-URL and cloud-backend env override notice',
  }),
  auth: g({
    basis: 'hm-heuristic',
    source: 'hm zero-leak authentication presence check',
  }),
  artifact: g({
    basis: 'hm-heuristic',
    source: 'hm leftover upgrade and rollback artifact detection',
  }),
  shim: g({
    basis: 'hm-heuristic',
    source: 'hm VS Code shim-only install detection',
  }),
  'mcp-live-skipped': g({
    basis: 'hm-heuristic',
    source: 'hm workspace MCP live-probe trust guard',
  }),
});

/**
 * Fine-grained provenance entries for Doctor sub-rules where a single `kind` spans
 * multiple vendor docs, specs, security advisories, or `hm` heuristics.
 *
 * @type {Readonly<Record<string, Readonly<import('./guidance.js').GuidanceProvenance>>>}
 */
export const DOCTOR_SUBRULE_GUIDANCE = Object.freeze({
  'config-syntax:json': g({
    basis: 'spec',
    source: 'RFC 8259 (JSON Data Interchange Format)',
    url: 'https://www.rfc-editor.org/rfc/rfc8259',
  }),
  'config-syntax:jsonc': g({
    basis: 'vendor-doc',
    source: 'Visual Studio Code JSON with Comments (JSONC)',
    url: 'https://code.visualstudio.com/docs/languages/json#_json-with-comments',
  }),
  'config-syntax:toml': g({
    basis: 'spec',
    source: 'TOML v1.0.0 Specification',
    url: 'https://toml.io/en/v1.0.0',
  }),
  'config-syntax:toml-win-backslash': g({
    basis: 'spec',
    source: 'TOML v1.0.0 Basic String Escape Rules',
    url: 'https://toml.io/en/v1.0.0#string',
  }),
  'config-syntax:yaml': g({
    basis: 'spec',
    source: 'YAML 1.2.2 Specification',
    url: 'https://yaml.org/spec/1.2.2/',
  }),
  'config-syntax:skipped': g({
    basis: 'hm-heuristic',
    source: 'hm 512 KiB config validation size guard',
  }),
  'config-syntax:unreadable': g({
    basis: 'hm-heuristic',
    source: 'hm config readability check',
  }),
  'config-syntax:escape': g({
    basis: 'security-advisory',
    source: 'OWASP Path Traversal Prevention (Symlink Containment)',
    url: 'https://owasp.org/www-community/attacks/Path_Traversal',
  }),
  'mcp-broken:win-mangled': g({
    basis: 'spec',
    source: 'TOML v1.0.0 Basic String Escape Rules',
    url: 'https://toml.io/en/v1.0.0#string',
  }),
  'mcp-broken:unc-path': g({
    basis: 'security-advisory',
    source: 'Microsoft Windows Naming Files, Paths, and UNC Namespaces',
    url: 'https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file',
  }),
  'hook-hygiene:missing-timeout-claude': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Hooks Reference (Command Hook Timeouts)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/hooks',
  }),
  'hook-hygiene:missing-timeout': g({
    basis: 'hm-heuristic',
    source: 'hm synchronous hook timeout hygiene heuristic',
  }),
  'hook-hygiene:slow-runner': g({
    basis: 'hm-heuristic',
    source: 'hm synchronous hook cold-runner latency heuristic',
  }),
  'instruction-hygiene:deprecated-cursorrules': g({
    basis: 'vendor-doc',
    source: 'Cursor Rules Documentation (.cursor/rules/*.mdc)',
    url: 'https://docs.cursor.com/context/rules',
  }),
  'instruction-hygiene:mdc-frontmatter': g({
    basis: 'vendor-doc',
    source: 'Cursor Rules Frontmatter Format (.mdc)',
    url: 'https://docs.cursor.com/context/rules',
  }),
  'instruction-hygiene:claude-import': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Memory (@import Resolution & 5-Hop Cap)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/memory',
  }),
  'instruction-hygiene:skill-frontmatter': g({
    basis: 'spec',
    source: 'Agent Skills Specification (SKILL.md Frontmatter)',
    url: 'https://agentskills.io/specification',
  }),
  'instruction-hygiene:duplicate-paragraph': g({
    basis: 'hm-heuristic',
    source: 'hm duplicate instruction paragraph heuristic',
  }),
  'instruction-hygiene:dangling-symlink': g({
    basis: 'hm-heuristic',
    source: 'hm dangling instruction/skill symlink check',
  }),
  'instruction-hygiene:rules-sync': g({
    basis: 'hm-heuristic',
    source: 'hm rules-sync target drift check',
  }),
  'instruction-hygiene:file-integrity': g({
    basis: 'hm-heuristic',
    source: 'hm instruction file integrity check',
  }),
  'instruction-shadowing:claude-agents': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Memory (CLAUDE.md Hierarchy)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/memory',
  }),
  'instruction-shadowing:gemini-agents': g({
    basis: 'vendor-doc',
    source: 'Gemini CLI Context Files (GEMINI.md)',
    url: 'https://google-gemini.github.io/gemini-cli/docs/cli/gemini-md.html',
  }),
  'instruction-shadowing:ignored-override': g({
    basis: 'vendor-doc',
    source: 'OpenAI Codex CLI AGENTS.override.md Precedence',
    url: 'https://developers.openai.com/codex/guides/agents-md',
  }),
  'instruction-size:claude-lines': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Memory (CLAUDE.md 200-Line Guidance)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/memory',
  }),
  'instruction-size:claude-4mb': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Memory (CLAUDE.md Size Cap)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/memory',
  }),
  'instruction-size:claude-40k': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Memory (.claude/rules Size Cap)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/memory',
  }),
  'instruction-size:claude-memory': g({
    basis: 'vendor-doc',
    source: 'Anthropic Claude Code Auto Memory (MEMORY.md 200-Line / 25 KB Cap)',
    url: 'https://docs.anthropic.com/en/docs/claude-code/memory',
  }),
  'instruction-size:codex-chain': g({
    basis: 'vendor-doc',
    source: 'OpenAI Codex CLI AGENTS.md 32 KiB project_doc_max_bytes Cap',
    url: 'https://developers.openai.com/codex/guides/agents-md',
  }),
  'instruction-size:skill-body-lines': g({
    basis: 'spec',
    source: 'Agent Skills Specification (SKILL.md 500-Line Budget)',
    url: 'https://agentskills.io/specification',
  }),
  'instruction-size:startup-budget': g({
    basis: 'hm-heuristic',
    source: 'hm startup instruction and skill token budget heuristic',
  }),
  'instruction-size:manifest-limit': g({
    basis: 'spec',
    source: 'Harness Manager Project Manifest (hm.json) Instruction Limits',
  }),
  'skill-budget:discovery-tokens': g({
    basis: 'hm-heuristic',
    source: 'hm skill discovery token budget heuristic',
  }),
  'skill-budget:scan-incomplete': g({
    basis: 'hm-heuristic',
    source: 'hm workspace skill scan limit',
  }),
  'skill-eager-load:cursor-always-apply': g({
    basis: 'vendor-doc',
    source: 'Cursor Rules alwaysApply Configuration',
    url: 'https://docs.cursor.com/context/rules',
  }),
  'arch:x64-only': g({
    basis: 'hm-heuristic',
    source: 'hm upstream x64-only binary classification on ARM64',
  }),
  'auth-conflict:gemini': g({
    basis: 'vendor-doc',
    source: 'Gemini CLI Authentication Precedence',
    url: 'https://google-gemini.github.io/gemini-cli/docs/get-started/authentication.html',
  }),
});

/**
 * Resolve the fine-grained sub-rule ID for a Doctor finding when one applies.
 * @param {Record<string, any>} item
 * @returns {string | null}
 */
export function resolveDoctorSubruleId(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.guidanceRuleId === 'string' && Object.hasOwn(DOCTOR_SUBRULE_GUIDANCE, item.guidanceRuleId)) {
    return item.guidanceRuleId;
  }
  const kind = String(item.kind || '');
  const key = String(item.key || '');
  const harnessId = String(
    typeof item.harness === 'object' && item.harness ? item.harness.id || '' : item.harnessId || item.harness || ''
  ).toLowerCase();

  if (kind === 'config-syntax') {
    if (key.startsWith('config-syntax:escape:')) return 'config-syntax:escape';
    if (key.startsWith('config-syntax:oversized:') || item.configResult?.status === 'skipped') return 'config-syntax:skipped';
    if (key.startsWith('config-syntax:unreadable:') || item.configResult?.status === 'unreadable') return 'config-syntax:unreadable';
    if (item.winTomlBackslash) return 'config-syntax:toml-win-backslash';
    const fmt = String(item.configResult?.format || '').toLowerCase();
    if (fmt === 'json') return 'config-syntax:json';
    if (fmt === 'jsonc') return 'config-syntax:jsonc';
    if (fmt === 'toml') return 'config-syntax:toml';
    if (fmt === 'yaml' || fmt === 'yml') return 'config-syntax:yaml';
    if (/\.toml\b/i.test(String(item.path || item.relPath || ''))) return 'config-syntax:toml';
    if (/\.ya?ml\b/i.test(String(item.path || item.relPath || ''))) return 'config-syntax:yaml';
    if (/\.jsonc\b/i.test(String(item.path || item.relPath || ''))) return 'config-syntax:jsonc';
    if (/\.json\b/i.test(String(item.path || item.relPath || ''))) return 'config-syntax:json';
    return null;
  }
  if (kind === 'mcp-broken') {
    if (key.startsWith('mcp-win-mangled:')) return 'mcp-broken:win-mangled';
    if (key.includes(':unc-')) return 'mcp-broken:unc-path';
    return null;
  }
  if (kind === 'hook-hygiene') {
    if (item.hygieneKind === 'slow-runner' || key.startsWith('hook-runner:')) return 'hook-hygiene:slow-runner';
    if (item.hygieneKind === 'missing-timeout' || key.startsWith('hook-timeout')) {
      return harnessId === 'claude' ? 'hook-hygiene:missing-timeout-claude' : 'hook-hygiene:missing-timeout';
    }
    return null;
  }
  if (kind === 'instruction-hygiene') {
    if (key.startsWith('instruction-hygiene:deprecated-cursorrules:')) return 'instruction-hygiene:deprecated-cursorrules';
    if (key.startsWith('instruction-hygiene:mdc-frontmatter:')) return 'instruction-hygiene:mdc-frontmatter';
    if (key.startsWith('instruction-hygiene:import-')) return 'instruction-hygiene:claude-import';
    if (key.startsWith('instruction-hygiene:skill-')) return 'instruction-hygiene:skill-frontmatter';
    if (key.startsWith('instruction-hygiene:duplicate-paragraph:')) return 'instruction-hygiene:duplicate-paragraph';
    if (key.startsWith('instruction-hygiene:dangling-symlink:')) return 'instruction-hygiene:dangling-symlink';
    if (key.startsWith('instruction-hygiene:rules-sync-')) return 'instruction-hygiene:rules-sync';
    if (/^instruction-hygiene:(?:nul|collapsed|escape|unreadable):/.test(key)) return 'instruction-hygiene:file-integrity';
    return null;
  }
  if (kind === 'instruction-shadowing') {
    if (key.startsWith('instruction-shadowing:claude-agents:')) return 'instruction-shadowing:claude-agents';
    if (key.startsWith('instruction-shadowing:gemini-agents:')) return 'instruction-shadowing:gemini-agents';
    if (key.startsWith('instruction-shadowing:ignored-override:')) return 'instruction-shadowing:ignored-override';
    return null;
  }
  if (kind === 'instruction-size') {
    if (key.startsWith('instruction-size:claude-lines:')) return 'instruction-size:claude-lines';
    if (key.startsWith('instruction-size:claude-4mb:')) return 'instruction-size:claude-4mb';
    if (key.startsWith('instruction-size:claude-40k:')) return 'instruction-size:claude-40k';
    if (key.startsWith('instruction-size:claude-memory:')) return 'instruction-size:claude-memory';
    if (key.startsWith('instruction-size:codex-chain:')) return 'instruction-size:codex-chain';
    if (key.startsWith('instruction-size:skill-body-lines:')) return 'instruction-size:skill-body-lines';
    if (key.startsWith('instruction-size:startup-budget:')) return 'instruction-size:startup-budget';
    if (key.startsWith('instruction-size:manifest-')) return 'instruction-size:manifest-limit';
    return null;
  }
  if (kind === 'skill-budget') {
    if (key.startsWith('skill-budget:discovery-tokens:')) return 'skill-budget:discovery-tokens';
    if (key === 'skill-budget:scan-incomplete') return 'skill-budget:scan-incomplete';
    return null;
  }
  if (kind === 'skill-eager-load') {
    if (key.startsWith('skill-eager-load:cursor-always-apply:')) return 'skill-eager-load:cursor-always-apply';
    return null;
  }
  if (kind === 'arch' && item.severity === 'info') {
    return 'arch:x64-only';
  }
  if ((kind === 'auth-conflict' || kind === 'live-auth-conflict') && (harnessId === 'gemini' || key.includes(':gemini'))) {
    return 'auth-conflict:gemini';
  }
  return null;
}

/**
 * Resolve guidance provenance for a Doctor item (existing valid `item.guidance`, sub-rule registry,
 * or canonical kind registry).
 *
 * @param {Record<string, any> | string | null | undefined} itemOrKind
 * @returns {Readonly<import('./guidance.js').GuidanceProvenance> | null}
 */
export function resolveDoctorItemGuidance(itemOrKind) {
  if (typeof itemOrKind === 'string') {
    return Object.hasOwn(DOCTOR_RULE_GUIDANCE, itemOrKind) ? DOCTOR_RULE_GUIDANCE[itemOrKind] : null;
  }
  if (!itemOrKind || typeof itemOrKind !== 'object') return null;
  if (itemOrKind.guidance && validateGuidance(itemOrKind.guidance).ok) {
    return Object.freeze(/** @type {import('./guidance.js').GuidanceProvenance} */ (cloneGuidance(itemOrKind.guidance)));
  }
  const subruleId = resolveDoctorSubruleId(itemOrKind);
  if (subruleId && Object.hasOwn(DOCTOR_SUBRULE_GUIDANCE, subruleId)) {
    return DOCTOR_SUBRULE_GUIDANCE[subruleId];
  }
  const kind = typeof itemOrKind.kind === 'string' ? itemOrKind.kind : '';
  return Object.hasOwn(DOCTOR_RULE_GUIDANCE, kind) ? DOCTOR_RULE_GUIDANCE[kind] : null;
}

/**
 * Attach canonical `guidance` provenance onto a Doctor diagnostic item in-place (if missing)
 * and return the plain JSON-safe provenance object.
 *
 * @param {Record<string, any>} item
 * @returns {import('./guidance.js').GuidanceProvenance | null}
 */
export function attachDoctorGuidance(item) {
  if (!item || typeof item !== 'object') return null;
  const resolved = resolveDoctorItemGuidance(item);
  if (!resolved) return null;
  const plain = cloneGuidance(resolved);
  if (plain) item.guidance = plain;
  return plain;
}

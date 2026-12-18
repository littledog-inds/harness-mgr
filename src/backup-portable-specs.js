// Zero-dependency portable dotfile target specifications shared by `backup-policy.js`, `dotfiles.js`,
// and `backup-created-file.js` (#647). Imports ONLY `node:path` so startup fast-paths stay lightweight.

import path from 'node:path';

/**
 * @typedef {'rules' | 'skills' | 'themes' | 'configs' | 'hooks'} DotfileCategory
 * @typedef {'file' | 'dir'} DotfileEntryKind
 * @typedef {{ homeDir: string, configDir: string, appData: string, localAppData: string, xdgConfigHome: string, codexHome?: string | null, platform: string, isWin: boolean }} DotfilePolicyEnv
 * @typedef {{ repoRel: string, mirrorRel: string | null, category: DotfileCategory, redactTemplate: boolean, resolveHostPath: (env: DotfilePolicyEnv) => string, wslRel: string | null }} PortableFileSpec
 * @typedef {{ repoRel: string, mirrorRel: string | null, category: DotfileCategory, entryKind: DotfileEntryKind, redactTemplate: boolean, resolveHostDir: (env: DotfilePolicyEnv) => string, wslRel: string | null }} PortableDirSpec
 */

/**
 * Resolve platform-specific Claude Desktop config paths.
 *
 * @param {{ homeDir?: string, appData?: string, xdgConfigHome?: string, platform?: string }} env
 * @returns {string[]}
 */
export function getClaudeDesktopConfigPaths(env) {
  const platform = env.platform || process.platform;
  const isWin = platform === 'win32';
  const out = [];
  if (isWin) {
    if (env.appData) out.push(path.join(env.appData, 'Claude', 'claude_desktop_config.json'));
  } else if (platform === 'darwin') {
    if (env.homeDir) out.push(path.join(env.homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
    if (env.xdgConfigHome) out.push(path.join(env.xdgConfigHome, 'Claude', 'claude_desktop_config.json'));
    if (env.homeDir) out.push(path.join(env.homeDir, '.config', 'Claude', 'claude_desktop_config.json'));
  } else {
    if (env.xdgConfigHome) out.push(path.join(env.xdgConfigHome, 'Claude', 'claude_desktop_config.json'));
    if (env.homeDir) out.push(path.join(env.homeDir, '.config', 'Claude', 'claude_desktop_config.json'));
  }
  return out;
}

/**
 * Resolve the primary Claude Desktop config path for portable dotfiles mapping.
 *
 * @param {DotfilePolicyEnv} env
 * @returns {string}
 */
export function resolvePrimaryClaudeDesktopConfigPath(env) {
  if (env.isWin) return path.join(env.appData, 'Claude', 'claude_desktop_config.json');
  if (env.platform === 'darwin') {
    return path.join(env.homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  return path.join(env.xdgConfigHome, 'Claude', 'claude_desktop_config.json');
}

/**
 * Resolve the Codex home directory for a dotfiles environment (respecting `CODEX_HOME` override).
 *
 * @param {{ homeDir: string, codexHome?: string | null }} env
 * @returns {string}
 */
export function resolveCodexDir(env) {
  return typeof env.codexHome === 'string' && env.codexHome ? env.codexHome : path.join(env.homeDir, '.codex');
}

/**
 * Canonical portable single-file dotfile specs consumed by `src/dotfiles.js` and `src/backup-created-file.js`.
 *
 * @type {readonly PortableFileSpec[]}
 */
export const PORTABLE_FILE_SPECS = Object.freeze([
  // Rules / Instructions
  { repoRel: 'rules/claude/CLAUDE.md', mirrorRel: '.claude/CLAUDE.md', category: 'rules', redactTemplate: false, resolveHostPath: (env) => path.join(env.homeDir, '.claude', 'CLAUDE.md'), wslRel: '.claude/CLAUDE.md' },
  { repoRel: 'rules/codex/AGENTS.md', mirrorRel: '.codex/AGENTS.md', category: 'rules', redactTemplate: false, resolveHostPath: (env) => path.join(resolveCodexDir(env), 'AGENTS.md'), wslRel: '.codex/AGENTS.md' },
  { repoRel: 'rules/codex/AGENTS.override.md', mirrorRel: '.codex/AGENTS.override.md', category: 'rules', redactTemplate: false, resolveHostPath: (env) => path.join(resolveCodexDir(env), 'AGENTS.override.md'), wslRel: '.codex/AGENTS.override.md' },
  { repoRel: 'rules/agents/AGENTS.md', mirrorRel: '.agents/AGENTS.md', category: 'rules', redactTemplate: false, resolveHostPath: (env) => path.join(env.homeDir, '.agents', 'AGENTS.md'), wslRel: '.agents/AGENTS.md' },
  { repoRel: 'rules/gemini/GEMINI.md', mirrorRel: '.gemini/GEMINI.md', category: 'rules', redactTemplate: false, resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'GEMINI.md'), wslRel: '.gemini/GEMINI.md' },
  { repoRel: 'rules/opencode/AGENTS.md', mirrorRel: '.config/opencode/AGENTS.md', category: 'rules', redactTemplate: false, resolveHostPath: (env) => path.join(env.xdgConfigHome, 'opencode', 'AGENTS.md'), wslRel: '.config/opencode/AGENTS.md' },
  { repoRel: 'rules/hermes/SOUL.md', mirrorRel: '.hermes/SOUL.md', category: 'rules', redactTemplate: false, resolveHostPath: (env) => path.join(env.homeDir, '.hermes', 'SOUL.md'), wslRel: '.hermes/SOUL.md' },
  { repoRel: 'rules/hermes/USER.md', mirrorRel: '.hermes/USER.md', category: 'rules', redactTemplate: false, resolveHostPath: (env) => path.join(env.homeDir, '.hermes', 'USER.md'), wslRel: '.hermes/USER.md' },
  { repoRel: 'rules/hermes/MEMORY.md', mirrorRel: '.hermes/MEMORY.md', category: 'rules', redactTemplate: false, resolveHostPath: (env) => path.join(env.homeDir, '.hermes', 'MEMORY.md'), wslRel: '.hermes/MEMORY.md' },
  { repoRel: 'rules/hermes/memories/SOUL.md', mirrorRel: '.hermes/memories/SOUL.md', category: 'rules', redactTemplate: false, resolveHostPath: (env) => path.join(env.homeDir, '.hermes', 'memories', 'SOUL.md'), wslRel: '.hermes/memories/SOUL.md' },
  { repoRel: 'rules/hermes/memories/USER.md', mirrorRel: '.hermes/memories/USER.md', category: 'rules', redactTemplate: false, resolveHostPath: (env) => path.join(env.homeDir, '.hermes', 'memories', 'USER.md'), wslRel: '.hermes/memories/USER.md' },
  { repoRel: 'rules/hermes/memories/MEMORY.md', mirrorRel: '.hermes/memories/MEMORY.md', category: 'rules', redactTemplate: false, resolveHostPath: (env) => path.join(env.homeDir, '.hermes', 'memories', 'MEMORY.md'), wslRel: '.hermes/memories/MEMORY.md' },

  // Non-secret Configs & Redacted MCP Templates
  { repoRel: 'configs/hm/config.json', mirrorRel: null, category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.configDir, 'config.json'), wslRel: '.config/harness-mgr/config.json' },
  { repoRel: 'configs/hm/statusline.json', mirrorRel: null, category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.configDir, 'statusline.json'), wslRel: '.config/harness-mgr/statusline.json' },
  { repoRel: 'configs/claude/settings.json', mirrorRel: '.claude/settings.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.claude', 'settings.json'), wslRel: '.claude/settings.json' },
  { repoRel: 'configs/claude/settings.local.json', mirrorRel: '.claude/settings.local.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.claude', 'settings.local.json'), wslRel: '.claude/settings.local.json' },
  { repoRel: 'configs/claude/keybindings.json', mirrorRel: '.claude/keybindings.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.claude', 'keybindings.json'), wslRel: '.claude/keybindings.json' },
  { repoRel: 'configs/claude/claude_desktop_config.json', mirrorRel: '.config/Claude/claude_desktop_config.json', category: 'configs', redactTemplate: true, resolveHostPath: resolvePrimaryClaudeDesktopConfigPath, wslRel: '.config/Claude/claude_desktop_config.json' },
  { repoRel: 'configs/codex/config.toml', mirrorRel: '.codex/config.toml', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(resolveCodexDir(env), 'config.toml'), wslRel: '.codex/config.toml' },
  { repoRel: 'configs/opencode/opencode.json', mirrorRel: '.config/opencode/opencode.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.xdgConfigHome, 'opencode', 'opencode.json'), wslRel: '.config/opencode/opencode.json' },
  { repoRel: 'configs/opencode/opencode.jsonc', mirrorRel: '.config/opencode/opencode.jsonc', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.xdgConfigHome, 'opencode', 'opencode.jsonc'), wslRel: '.config/opencode/opencode.jsonc' },
  { repoRel: 'configs/opencode/tui.json', mirrorRel: '.config/opencode/tui.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.xdgConfigHome, 'opencode', 'tui.json'), wslRel: '.config/opencode/tui.json' },
  { repoRel: 'configs/opencode/cli.json', mirrorRel: '.config/opencode/cli.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.xdgConfigHome, 'opencode', 'cli.json'), wslRel: '.config/opencode/cli.json' },
  { repoRel: 'configs/gemini/settings.json', mirrorRel: '.gemini/settings.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'settings.json'), wslRel: '.gemini/settings.json' },
  { repoRel: 'configs/gemini/config/mcp_config.json', mirrorRel: '.gemini/config/mcp_config.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'config', 'mcp_config.json'), wslRel: '.gemini/config/mcp_config.json' },
  { repoRel: 'configs/gemini/antigravity/mcp_config.json', mirrorRel: '.gemini/antigravity/mcp_config.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'antigravity', 'mcp_config.json'), wslRel: '.gemini/antigravity/mcp_config.json' },
  { repoRel: 'configs/gemini/antigravity-cli/settings.json', mirrorRel: '.gemini/antigravity-cli/settings.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'antigravity-cli', 'settings.json'), wslRel: '.gemini/antigravity-cli/settings.json' },
  { repoRel: 'configs/gemini/antigravity-cli/config.json', mirrorRel: '.gemini/antigravity-cli/config.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'antigravity-cli', 'config.json'), wslRel: '.gemini/antigravity-cli/config.json' },
  { repoRel: 'configs/hermes/config.yaml', mirrorRel: '.hermes/config.yaml', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.hermes', 'config.yaml'), wslRel: '.hermes/config.yaml' },
  { repoRel: 'configs/hermes/config.yml', mirrorRel: '.hermes/config.yml', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.hermes', 'config.yml'), wslRel: '.hermes/config.yml' },
  { repoRel: 'configs/pi/settings.json', mirrorRel: '.pi/agent/settings.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.pi', 'agent', 'settings.json'), wslRel: '.pi/agent/settings.json' },
  { repoRel: 'configs/cursor/mcp.json', mirrorRel: '.cursor/mcp.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.cursor', 'mcp.json'), wslRel: '.cursor/mcp.json' },
  { repoRel: 'configs/cursor/cli-config.json', mirrorRel: '.cursor/cli-config.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.cursor', 'cli-config.json'), wslRel: '.cursor/cli-config.json' },
  { repoRel: 'configs/grok/config.json', mirrorRel: '.grok/config.json', category: 'configs', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.grok', 'config.json'), wslRel: '.grok/config.json' },

  // Hooks single-file configs
  { repoRel: 'hooks/cursor/hooks.json', mirrorRel: '.cursor/hooks.json', category: 'hooks', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.cursor', 'hooks.json'), wslRel: '.cursor/hooks.json' },
  { repoRel: 'hooks/antigravity-cli/hooks.json', mirrorRel: '.gemini/antigravity-cli/hooks.json', category: 'hooks', redactTemplate: true, resolveHostPath: (env) => path.join(env.homeDir, '.gemini', 'antigravity-cli', 'hooks.json'), wslRel: '.gemini/antigravity-cli/hooks.json' },
]);

/**
 * Canonical portable directory dotfile specs consumed by `src/dotfiles.js` and `src/backup-created-file.js`.
 *
 * @type {readonly PortableDirSpec[]}
 */
export const PORTABLE_DIR_SPECS = Object.freeze([
  // Skills (each immediate subdirectory is linked as a dir unit -> supports NTFS junctions on Windows)
  { repoRel: 'skills/agents', mirrorRel: '.agents/skills', category: 'skills', entryKind: 'dir', redactTemplate: false, resolveHostDir: (env) => path.join(env.homeDir, '.agents', 'skills'), wslRel: '.agents/skills' },
  { repoRel: 'skills/claude', mirrorRel: '.claude/skills', category: 'skills', entryKind: 'dir', redactTemplate: false, resolveHostDir: (env) => path.join(env.homeDir, '.claude', 'skills'), wslRel: '.claude/skills' },
  { repoRel: 'skills/codex', mirrorRel: '.codex/skills', category: 'skills', entryKind: 'dir', redactTemplate: false, resolveHostDir: (env) => path.join(resolveCodexDir(env), 'skills'), wslRel: '.codex/skills' },
  { repoRel: 'skills/gemini', mirrorRel: '.gemini/antigravity/skills', category: 'skills', entryKind: 'dir', redactTemplate: false, resolveHostDir: (env) => path.join(env.homeDir, '.gemini', 'antigravity', 'skills'), wslRel: '.gemini/antigravity/skills' },
  { repoRel: 'skills/opencode', mirrorRel: '.config/opencode/skills', category: 'skills', entryKind: 'dir', redactTemplate: false, resolveHostDir: (env) => path.join(env.xdgConfigHome, 'opencode', 'skills'), wslRel: '.config/opencode/skills' },
  { repoRel: 'skills/hermes', mirrorRel: '.hermes/skills', category: 'skills', entryKind: 'dir', redactTemplate: false, resolveHostDir: (env) => path.join(env.homeDir, '.hermes', 'skills'), wslRel: '.hermes/skills' },
  { repoRel: 'skills/cursor', mirrorRel: '.cursor/skills', category: 'skills', entryKind: 'dir', redactTemplate: false, resolveHostDir: (env) => path.join(env.homeDir, '.cursor', 'skills'), wslRel: '.cursor/skills' },

  // Custom themes (JSON files inside <configDir>/themes)
  { repoRel: 'themes', mirrorRel: null, category: 'themes', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.configDir, 'themes'), wslRel: '.config/harness-mgr/themes' },

  // Hooks, commands, agents, plugins, rules directories (plural + OpenCode singular)
  { repoRel: 'hooks/claude/hooks', mirrorRel: '.claude/hooks', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.homeDir, '.claude', 'hooks'), wslRel: '.claude/hooks' },
  { repoRel: 'hooks/claude/commands', mirrorRel: '.claude/commands', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.homeDir, '.claude', 'commands'), wslRel: '.claude/commands' },
  { repoRel: 'hooks/claude/agents', mirrorRel: '.claude/agents', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.homeDir, '.claude', 'agents'), wslRel: '.claude/agents' },
  { repoRel: 'hooks/opencode/commands', mirrorRel: '.config/opencode/commands', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.xdgConfigHome, 'opencode', 'commands'), wslRel: '.config/opencode/commands' },
  { repoRel: 'hooks/opencode/command', mirrorRel: '.config/opencode/command', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.xdgConfigHome, 'opencode', 'command'), wslRel: '.config/opencode/command' },
  { repoRel: 'hooks/opencode/agents', mirrorRel: '.config/opencode/agents', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.xdgConfigHome, 'opencode', 'agents'), wslRel: '.config/opencode/agents' },
  { repoRel: 'hooks/opencode/agent', mirrorRel: '.config/opencode/agent', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.xdgConfigHome, 'opencode', 'agent'), wslRel: '.config/opencode/agent' },
  { repoRel: 'hooks/opencode/plugins', mirrorRel: '.config/opencode/plugins', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.xdgConfigHome, 'opencode', 'plugins'), wslRel: '.config/opencode/plugins' },
  { repoRel: 'hooks/opencode/plugin', mirrorRel: '.config/opencode/plugin', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.xdgConfigHome, 'opencode', 'plugin'), wslRel: '.config/opencode/plugin' },
  { repoRel: 'hooks/gemini/commands', mirrorRel: '.gemini/commands', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.homeDir, '.gemini', 'commands'), wslRel: '.gemini/commands' },
  { repoRel: 'hooks/antigravity-cli/hooks', mirrorRel: '.gemini/antigravity-cli/hooks', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.homeDir, '.gemini', 'antigravity-cli', 'hooks'), wslRel: '.gemini/antigravity-cli/hooks' },
  { repoRel: 'hooks/antigravity-cli/plugins', mirrorRel: '.gemini/antigravity-cli/plugins', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.homeDir, '.gemini', 'antigravity-cli', 'plugins'), wslRel: '.gemini/antigravity-cli/plugins' },
  { repoRel: 'hooks/antigravity-cli/rules', mirrorRel: '.gemini/antigravity-cli/rules', category: 'hooks', entryKind: 'file', redactTemplate: true, resolveHostDir: (env) => path.join(env.homeDir, '.gemini', 'antigravity-cli', 'rules'), wslRel: '.gemini/antigravity-cli/rules' },
]);

export const SKILL_NAMESPACE_NAMES = new Set(['agents', 'claude', 'codex', 'gemini', 'opencode', 'hermes', 'cursor']);

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN } from './platform.js';

const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

function isCommandOnPath(cmdName) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = IS_WIN ? ';' : ':';
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  for (const raw of pathEnv.split(sep)) {
    const dir = raw.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    for (const ext of exts) {
      try {
        const p = path.join(dir, cmdName + ext);
        if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
        if (!IS_WIN) {
          fs.accessSync(p, fs.constants.X_OK);
        }
        return true;
      } catch {}
    }
  }
  return false;
}

function isGlobalNpmPkgInstalled(pkgName) {
  if (!pkgName) return false;
  const bases = IS_WIN
    ? [path.join(APPDATA, 'npm', 'node_modules')]
    : [
        path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules'),
        '/usr/local/lib/node_modules',
        '/usr/lib/node_modules',
        path.join(HOME, '.npm-global', 'lib', 'node_modules'),
      ];
  if (process.env.npm_config_prefix) {
    bases.unshift(
      IS_WIN
        ? path.join(process.env.npm_config_prefix, 'node_modules')
        : path.join(process.env.npm_config_prefix, 'lib', 'node_modules')
    );
  }
  for (const base of bases) {
    try {
      if (fs.existsSync(path.join(base, ...pkgName.split('/'), 'package.json'))) return true;
    } catch {}
  }
  return false;
}

/**
 * Curated catalog of companion AI Desktop Apps installable from Discover.
 * Cross-referenced against state.desktopInfo.installed so already-installed apps are marked cleanly.
 */
export const DISCOVER_APPS = [
  {
    id: 'app-claude-desktop',
    desktopId: 'claude-desktop',
    discoverKind: 'app',
    name: 'Claude Desktop',
    vendor: 'Anthropic',
    category: 'Desktop App',
    popularRank: 1,
    stars: null,
    homepage: 'https://claude.ai/download',
    description: 'Official Anthropic desktop app with native MCP server support and Artifacts.',
    defaultInstall: IS_WIN
      ? { label: 'winget install Anthropic.Claude', cmd: 'winget', args: ['install', '--id', 'Anthropic.Claude', '-e'] }
      : { label: 'Download from https://claude.ai/download', cmd: null, args: [] },
  },
  {
    id: 'app-cursor',
    desktopId: 'cursor-ide',
    discoverKind: 'app',
    name: 'Cursor IDE',
    vendor: 'Cursor',
    category: 'Desktop App',
    popularRank: 2,
    stars: null,
    homepage: 'https://cursor.com',
    description: 'AI-first code editor with Tab completion, Composer agents, and background agents.',
    defaultInstall: IS_WIN
      ? { label: 'winget install Anysphere.Cursor', cmd: 'winget', args: ['install', '--id', 'Anysphere.Cursor', '-e'] }
      : { label: 'Download from https://cursor.com', cmd: null, args: [] },
  },
  {
    id: 'app-vscode',
    desktopId: 'vscode',
    discoverKind: 'app',
    name: 'VS Code',
    vendor: 'Microsoft',
    category: 'Desktop App',
    popularRank: 3,
    stars: 170000,
    homepage: 'https://code.visualstudio.com',
    description: 'Extensible code editor with Copilot agent mode and native MCP integrations.',
    defaultInstall: IS_WIN
      ? { label: 'winget install Microsoft.VisualStudioCode', cmd: 'winget', args: ['install', '--id', 'Microsoft.VisualStudioCode', '-e'] }
      : { label: 'Download from https://code.visualstudio.com', cmd: null, args: [] },
  },
  {
    id: 'app-windsurf',
    desktopId: 'windsurf-ide',
    discoverKind: 'app',
    name: 'Windsurf IDE',
    vendor: 'Codeium',
    category: 'Desktop App',
    popularRank: 4,
    stars: null,
    homepage: 'https://windsurf.com',
    description: 'Agentic IDE powered by Cascade multi-file edits and live codebase indexing.',
    defaultInstall: IS_WIN
      ? { label: 'winget install Codeium.Windsurf', cmd: 'winget', args: ['install', '--id', 'Codeium.Windsurf', '-e'] }
      : { label: 'Download from https://windsurf.com', cmd: null, args: [] },
  },
  {
    id: 'app-warp',
    desktopId: 'warp-terminal',
    discoverKind: 'app',
    name: 'Warp Terminal',
    vendor: 'Warp',
    category: 'Desktop App',
    popularRank: 5,
    stars: 24000,
    homepage: 'https://warp.dev',
    description: 'Modern Rust terminal with built-in agent mode, blocks, and command workflows.',
    defaultInstall: IS_WIN
      ? { label: 'winget install Warp.Warp', cmd: 'winget', args: ['install', '--id', 'Warp.Warp', '-e'] }
      : { label: 'Download from https://warp.dev', cmd: null, args: [] },
  },
  {
    id: 'app-opencode-desktop',
    desktopId: 'opencode-desktop',
    discoverKind: 'app',
    name: 'OpenCode Desktop',
    vendor: 'Anomaly',
    category: 'Desktop App',
    popularRank: 6,
    stars: null,
    homepage: 'https://opencode.ai',
    description: 'Companion desktop GUI for the open-source multi-model OpenCode coding agent.',
    defaultInstall: { label: 'Download from https://opencode.ai', cmd: null, args: [] },
  },
  {
    id: 'app-goose-desktop',
    desktopId: 'goose-desktop',
    discoverKind: 'app',
    name: 'Goose Desktop',
    vendor: 'Block',
    category: 'Desktop App',
    popularRank: 7,
    stars: null,
    homepage: 'https://block.github.io/goose',
    description: 'Desktop GUI for Block’s open-source local-first Goose developer agent.',
    defaultInstall: { label: 'Download from https://block.github.io/goose', cmd: null, args: [] },
  },
];

/**
 * Curated catalog of high-signal AI Coding Utilities (token optimizers, analytics, statuslines, context packers).
 */
export const DISCOVER_UTILITIES = [
  {
    id: 'util-tokenade',
    discoverKind: 'utility',
    name: 'Tokenade',
    vendor: 'pi-infected',
    category: 'Token Optimizer',
    popularRank: 1,
    stars: null,
    checkCmd: 'tokenade',
    npmPkg: '@tokenade/cli',
    homepage: 'https://github.com/pi-infected/tokenade',
    description: 'Local Rust token-optimization proxy that compacts noisy CLI/MCP output & file re-reads to cut token bills.',
    defaultInstall: { label: 'npm install -g @tokenade/cli', cmd: 'npm', args: ['install', '-g', '@tokenade/cli'] },
  },
  {
    id: 'util-ccusage',
    discoverKind: 'utility',
    name: 'ccusage',
    vendor: 'ryoppippi',
    category: 'Usage Analytics',
    popularRank: 2,
    stars: 9500,
    checkCmd: 'ccusage',
    npmPkg: 'ccusage',
    homepage: 'https://github.com/ryoppippi/ccusage',
    description: 'Local token usage & cost analytics CLI for Claude Code, Codex, and OpenCode session logs.',
    defaultInstall: { label: 'npm install -g ccusage', cmd: 'npm', args: ['install', '-g', 'ccusage'] },
  },
  {
    id: 'util-ccstatusline',
    discoverKind: 'utility',
    name: 'ccstatusline',
    vendor: 'sirmalloc',
    category: 'Statusline',
    popularRank: 3,
    stars: 3200,
    checkCmd: 'ccstatusline',
    npmPkg: 'ccstatusline',
    homepage: 'https://github.com/sirmalloc/ccstatusline',
    description: 'Customizable Powerline statusline with token usage, cost, model, and git branch widgets.',
    defaultInstall: { label: 'npm install -g ccstatusline', cmd: 'npm', args: ['install', '-g', 'ccstatusline'] },
  },
  {
    id: 'util-rtk',
    discoverKind: 'utility',
    name: 'rtk (Rust Token Killer)',
    vendor: 'rtk-ai',
    category: 'Token Optimizer',
    popularRank: 4,
    stars: 4800,
    checkCmd: 'rtk',
    homepage: 'https://github.com/rtk-ai/rtk',
    description: 'Fast Rust CLI wrapper that trims noisy git, cargo, pytest, and docker output before agents read it.',
    defaultInstall: { label: 'cargo install rtk', cmd: 'cargo', args: ['install', 'rtk'] },
  },
  {
    id: 'util-skills-cli',
    discoverKind: 'utility',
    name: 'skills CLI (skills.sh)',
    vendor: 'Vercel Labs',
    category: 'Skill Manager',
    popularRank: 5,
    stars: 8000,
    checkCmd: 'skills',
    npmPkg: 'skills',
    homepage: 'https://skills.sh',
    description: 'Cross-harness package manager for discovering and installing reusable SKILL.md agent skills.',
    defaultInstall: { label: 'npm install -g skills', cmd: 'npm', args: ['install', '-g', 'skills'] },
  },
  {
    id: 'util-repomix',
    discoverKind: 'utility',
    name: 'Repomix',
    vendor: 'yamadashy',
    category: 'Context Packer',
    popularRank: 6,
    stars: 16500,
    checkCmd: 'repomix',
    npmPkg: 'repomix',
    homepage: 'https://github.com/yamadashy/repomix',
    description: 'Pack an entire codebase into a clean, token-counted AI-friendly XML or Markdown file.',
    defaultInstall: { label: 'npm install -g repomix', cmd: 'npm', args: ['install', '-g', 'repomix'] },
  },
  {
    id: 'util-mcp-inspector',
    discoverKind: 'utility',
    name: 'MCP Inspector',
    vendor: 'Model Context Protocol',
    category: 'MCP Debugger',
    popularRank: 7,
    stars: 5000,
    checkCmd: 'mcp-inspector',
    npmPkg: '@modelcontextprotocol/inspector',
    homepage: 'https://github.com/modelcontextprotocol/inspector',
    description: 'Official visual debugger & test harness for inspecting local and remote MCP servers.',
    defaultInstall: {
      label: 'npm install -g @modelcontextprotocol/inspector',
      cmd: 'npm',
      args: ['install', '-g', '@modelcontextprotocol/inspector'],
    },
  },
  {
    id: 'util-gitingest',
    discoverKind: 'utility',
    name: 'GitIngest',
    vendor: 'cyclotruc',
    category: 'Context Packer',
    popularRank: 8,
    stars: 11000,
    checkCmd: 'gitingest',
    homepage: 'https://github.com/cyclotruc/gitingest',
    description: 'Turn any local or remote Git repository into a concise prompt-ready text digest.',
    defaultInstall: { label: 'uv tool install gitingest', cmd: 'uv', args: ['tool', 'install', 'gitingest'] },
  },
];

/**
 * Curated catalog of popular MCP Servers installable globally or ready for agent configs.
 */
export const DISCOVER_MCPS = [
  {
    id: 'mcp-context7',
    discoverKind: 'mcp',
    name: 'Context7 MCP',
    vendor: 'Upstash',
    category: 'Docs MCP',
    popularRank: 1,
    stars: 32000,
    mcpNames: ['context7', 'context7-mcp'],
    npmPkg: '@upstash/context7-mcp',
    homepage: 'https://github.com/upstash/context7',
    description: 'Pulls live, version-specific library & framework documentation straight into agent context.',
    defaultInstall: { label: 'npm install -g @upstash/context7-mcp', cmd: 'npm', args: ['install', '-g', '@upstash/context7-mcp'] },
  },
  {
    id: 'mcp-playwright',
    discoverKind: 'mcp',
    name: 'Playwright MCP',
    vendor: 'Microsoft',
    category: 'Browser MCP',
    popularRank: 2,
    stars: 21000,
    mcpNames: ['playwright', 'playwright-mcp'],
    npmPkg: '@playwright/mcp',
    homepage: 'https://github.com/microsoft/playwright-mcp',
    description: 'Official browser automation MCP server using fast structured accessibility trees.',
    defaultInstall: { label: 'npm install -g @playwright/mcp', cmd: 'npm', args: ['install', '-g', '@playwright/mcp'] },
  },
  {
    id: 'mcp-github',
    discoverKind: 'mcp',
    name: 'GitHub MCP',
    vendor: 'Model Context Protocol',
    category: 'Git MCP',
    popularRank: 3,
    stars: 20000,
    mcpNames: ['github', 'github-mcp'],
    npmPkg: '@modelcontextprotocol/server-github',
    homepage: 'https://github.com/modelcontextprotocol/servers',
    description: 'Interact with GitHub repositories, pull requests, issues, and code search via MCP.',
    defaultInstall: {
      label: 'npm install -g @modelcontextprotocol/server-github',
      cmd: 'npm',
      args: ['install', '-g', '@modelcontextprotocol/server-github'],
    },
  },
  {
    id: 'mcp-sequential-thinking',
    discoverKind: 'mcp',
    name: 'Sequential Thinking MCP',
    vendor: 'Model Context Protocol',
    category: 'Reasoning MCP',
    popularRank: 4,
    stars: 18000,
    mcpNames: ['sequential-thinking', 'sequentialthinking'],
    npmPkg: '@modelcontextprotocol/server-sequential-thinking',
    homepage: 'https://github.com/modelcontextprotocol/servers',
    description: 'Dynamic structured reasoning & reflection scratchpad server for multi-step problems.',
    defaultInstall: {
      label: 'npm install -g @modelcontextprotocol/server-sequential-thinking',
      cmd: 'npm',
      args: ['install', '-g', '@modelcontextprotocol/server-sequential-thinking'],
    },
  },
  {
    id: 'mcp-filesystem',
    discoverKind: 'mcp',
    name: 'Filesystem MCP',
    vendor: 'Model Context Protocol',
    category: 'Local MCP',
    popularRank: 5,
    stars: 16000,
    mcpNames: ['filesystem'],
    npmPkg: '@modelcontextprotocol/server-filesystem',
    homepage: 'https://github.com/modelcontextprotocol/servers',
    description: 'Scoped local filesystem read, search, and edit server with explicit directory allowlists.',
    defaultInstall: {
      label: 'npm install -g @modelcontextprotocol/server-filesystem',
      cmd: 'npm',
      args: ['install', '-g', '@modelcontextprotocol/server-filesystem'],
    },
  },
  {
    id: 'mcp-memory',
    discoverKind: 'mcp',
    name: 'Memory Graph MCP',
    vendor: 'Model Context Protocol',
    category: 'Memory MCP',
    popularRank: 6,
    stars: 15000,
    mcpNames: ['memory'],
    npmPkg: '@modelcontextprotocol/server-memory',
    homepage: 'https://github.com/modelcontextprotocol/servers',
    description: 'Persistent local knowledge-graph memory server across coding sessions.',
    defaultInstall: {
      label: 'npm install -g @modelcontextprotocol/server-memory',
      cmd: 'npm',
      args: ['install', '-g', '@modelcontextprotocol/server-memory'],
    },
  },
  {
    id: 'mcp-fetch',
    discoverKind: 'mcp',
    name: 'Fetch MCP',
    vendor: 'Model Context Protocol',
    category: 'Web MCP',
    popularRank: 7,
    stars: 14000,
    mcpNames: ['fetch'],
    checkCmd: 'mcp-server-fetch',
    homepage: 'https://github.com/modelcontextprotocol/servers',
    description: 'Fetch web pages and convert HTML to clean Markdown for AI agents.',
    defaultInstall: { label: 'uv tool install mcp-server-fetch', cmd: 'uv', args: ['tool', 'install', 'mcp-server-fetch'] },
  },
];

function makeSkillInstall(repo) {
  // Run from os.homedir() with explicit --package=skills so a project-local ./node_modules/.bin/skills
  // in an untrusted checkout can never hijack global skill installation.
  return {
    label: `npx --yes --package=skills skills add ${repo} --all -g -y`,
    cmd: 'npx',
    args: ['--yes', '--package=skills', 'skills', 'add', repo, '--all', '-g', '-y'],
    cwd: HOME,
  };
}

/**
 * Curated catalog of popular cross-agent Skill Packs (installed globally via `npx --package=skills`).
 */
export const DISCOVER_SKILLS = [
  {
    id: 'skill-superpowers',
    discoverKind: 'skill',
    name: 'Superpowers (15 skills)',
    vendor: 'obra',
    category: 'Workflow Pack',
    popularRank: 1,
    stars: 42000,
    skillIds: ['brainstorming', 'test-driven-development', 'systematic-debugging'],
    homepage: 'https://github.com/obra/superpowers',
    description: 'Complete agentic engineering workflow: brainstorming, TDD, systematic debugging, code review, subagents.',
    defaultInstall: makeSkillInstall('obra/superpowers'),
  },
  {
    id: 'skill-humanizer',
    discoverKind: 'skill',
    name: 'Humanizer',
    vendor: 'blader',
    category: 'Writing Skill',
    popularRank: 2,
    stars: 6500,
    skillIds: ['humanizer'],
    homepage: 'https://github.com/blader/humanizer',
    description: 'Rewrites AI-sounding prose into natural human voice without altering meaning.',
    defaultInstall: makeSkillInstall('blader/humanizer'),
  },
  {
    id: 'skill-avoid-ai-writing',
    discoverKind: 'skill',
    name: 'Avoid AI Writing',
    vendor: 'conorbronsdon',
    category: 'Writing Skill',
    popularRank: 3,
    stars: 3400,
    skillIds: ['avoid-ai-writing'],
    homepage: 'https://github.com/conorbronsdon/avoid-ai-writing',
    description: 'Audits and rewrites docs, posts, and READMEs to strip AI writing tells.',
    defaultInstall: makeSkillInstall('conorbronsdon/avoid-ai-writing'),
  },
  {
    id: 'skill-anthropic-official',
    discoverKind: 'skill',
    name: 'Anthropic Official Skills',
    vendor: 'Anthropic',
    category: 'Skill Pack',
    popularRank: 4,
    stars: 38000,
    skillIds: ['frontend-design', 'mcp-builder'],
    homepage: 'https://github.com/anthropics/skills',
    description: 'Official Anthropic agent skills: frontend-design, mcp-builder, PDF/DOCX/XLSX document tools.',
    defaultInstall: makeSkillInstall('anthropics/skills'),
  },
  {
    id: 'skill-vercel-labs',
    discoverKind: 'skill',
    name: 'Vercel Agent Skills',
    vendor: 'Vercel Labs',
    category: 'Frontend Pack',
    popularRank: 5,
    stars: 19000,
    skillIds: ['vercel-react-best-practices', 'web-design-guidelines'],
    homepage: 'https://github.com/vercel-labs/agent-skills',
    description: 'React, Next.js performance best practices, and web UI design guidelines for coding agents.',
    defaultInstall: makeSkillInstall('vercel-labs/agent-skills'),
  },
  {
    id: 'skill-context7',
    discoverKind: 'skill',
    name: 'Context7 Docs Skill',
    vendor: 'Upstash',
    category: 'Docs Skill',
    popularRank: 6,
    stars: 32000,
    skillIds: ['context7'],
    homepage: 'https://github.com/upstash/context7',
    description: 'Agent skill for querying up-to-date framework & SDK documentation via Context7.',
    defaultInstall: makeSkillInstall('upstash/context7'),
  },
];

/**
 * Build the unified Discover catalog combining:
 * 1. Uninstalled CLIs & Agent TUIs (from scanned harnesses)
 * 2. Companion Desktop Apps not yet detected on this machine (or all when opts.includeInstalledApps=true)
 * 3. Useful AI coding CLI/TUI utilities (Tokenade, ccusage, ccstatusline, rtk, repomix, etc.)
 * 4. Popular MCP servers
 * 5. Cross-agent Skill packs
 */
export function buildDiscoverCatalog(state, opts = {}) {
  const includeInstalledApps = Boolean(opts.includeInstalledApps);
  const cliAndTui = (state.harnesses || [])
    .filter((h) => !h.installed)
    .sort((a, b) => (a.popularRank ?? 99) - (b.popularRank ?? 99))
    .map((h) => ({
      ...h,
      discoverKind: h.category === 'Agent TUI' ? 'tui' : 'cli',
      alreadyInstalled: false,
      key: `disc:cli:${h.id}`,
    }));

  const installedAppIds = new Set((state.desktopInfo?.installed || []).map((a) => a.id));
  const apps = DISCOVER_APPS.map((a) => ({
    ...a,
    alreadyInstalled: installedAppIds.has(a.desktopId),
    key: `disc:app:${a.id}`,
  })).filter((a) => includeInstalledApps || !a.alreadyInstalled);

  const utils = DISCOVER_UTILITIES.map((u) => {
    const present = Boolean(
      (u.checkCmd && isCommandOnPath(u.checkCmd)) || (u.npmPkg && isGlobalNpmPkgInstalled(u.npmPkg))
    );
    return {
      ...u,
      alreadyInstalled: present,
      key: `disc:util:${u.id}`,
    };
  });

  const installedMcps = new Set((state.ecosystem?.mcpServers || []).map((m) => m.name.toLowerCase()));
  const mcps = DISCOVER_MCPS.map((m) => {
    const present = Boolean(
      (m.mcpNames || []).some((n) => installedMcps.has(n.toLowerCase())) ||
        (m.checkCmd && isCommandOnPath(m.checkCmd)) ||
        (m.npmPkg && isGlobalNpmPkgInstalled(m.npmPkg))
    );
    return {
      ...m,
      alreadyInstalled: present,
      key: `disc:mcp:${m.id}`,
    };
  });

  const installedSkills = new Set(
    (state.ecosystem?.skills || []).flatMap((s) => [s.id.toLowerCase(), s.name.toLowerCase()])
  );
  const skills = DISCOVER_SKILLS.map((sk) => {
    const ids = sk.skillIds || [];
    const matchedCount = ids.filter((id) => installedSkills.has(id.toLowerCase())).length;
    return {
      ...sk,
      alreadyInstalled: ids.length > 0 && matchedCount === ids.length,
      partialMatch: matchedCount > 0 && matchedCount < ids.length,
      key: `disc:skill:${sk.id}`,
    };
  });

  return [...cliAndTui, ...apps, ...utils, ...mcps, ...skills];
}

import { installActionRunsOn } from './install-action-platform.js';

// Curated catalog of AI coding harnesses & agent CLIs

/**
 * Tier-1 harnesses receive deep config/MCP/instruction/auth/doctor diagnostics and contract tests.
 * All remaining catalog entries are Tier-2 (best-effort binary/version/PATH/arch discovery).
 */
export const TIER_1_HARNESS_IDS = Object.freeze(['claude', 'codex', 'cursor', 'opencode', 'gemini']);

export const SKILL_CATEGORIES = Object.freeze([
  Object.freeze({ slug: 'workflow', label: 'Workflow & Planning', shortLabel: 'Workflow' }),
  Object.freeze({ slug: 'writing', label: 'Writing & Docs', shortLabel: 'Writing' }),
  Object.freeze({ slug: 'frontend', label: 'Frontend & UI', shortLabel: 'Frontend' }),
  Object.freeze({ slug: 'backend', label: 'Backend & APIs', shortLabel: 'Backend' }),
  Object.freeze({ slug: 'cloud', label: 'Cloud & DevOps', shortLabel: 'Cloud' }),
  Object.freeze({ slug: 'security', label: 'Security & Review', shortLabel: 'Security' }),
  Object.freeze({ slug: 'testing', label: 'Testing & QA', shortLabel: 'Testing' }),
  Object.freeze({ slug: 'ai', label: 'AI & Agents', shortLabel: 'AI' }),
]);

/** @type {Set<string>} */
export const VALID_SKILL_CATEGORIES = new Set(SKILL_CATEGORIES.map((c) => c.slug));

export const REGISTRY_SUB_CATEGORIES = Object.freeze({
  apps: Object.freeze([
    Object.freeze({ slug: 'ai-ide', label: 'AI IDEs', shortLabel: 'AI IDEs' }),
    Object.freeze({ slug: 'desktop', label: 'Desktop Apps', shortLabel: 'Desktop' }),
    Object.freeze({ slug: 'local-llm', label: 'Local LLMs', shortLabel: 'Local LLM' }),
    Object.freeze({ slug: 'terminal-editor', label: 'Terminals & Editors', shortLabel: 'Terminals' }),
  ]),
  utilities: Object.freeze([
    Object.freeze({ slug: 'ai-context', label: 'AI & Context', shortLabel: 'AI/Context' }),
    Object.freeze({ slug: 'search-files', label: 'Search & Files', shortLabel: 'Search' }),
    Object.freeze({ slug: 'git-diff', label: 'Git & Diffs', shortLabel: 'Git/Diff' }),
    Object.freeze({ slug: 'data-format', label: 'Data & Formats', shortLabel: 'Data' }),
    Object.freeze({ slug: 'dev-security', label: 'Dev & Security', shortLabel: 'Dev/Sec' }),
    Object.freeze({ slug: 'orchestrators', label: 'Orchestrators & Worktrees', shortLabel: 'Orch/WT' }),
    Object.freeze({ slug: 'sandboxes', label: 'Sandboxes & Isolation', shortLabel: 'Sandboxes' }),
    Object.freeze({ slug: 'observability', label: 'Observability & Cost', shortLabel: 'Observe' }),
    Object.freeze({ slug: 'routers', label: 'Local Models & Routers', shortLabel: 'Routers' }),
    Object.freeze({ slug: 'code-intel', label: 'Code Intelligence', shortLabel: 'CodeIntel' }),
    Object.freeze({ slug: 'guardrails', label: 'Guardrails & Security', shortLabel: 'Guardrail' }),
    Object.freeze({ slug: 'memory', label: 'Memory & Spec Workflows', shortLabel: 'Memory' }),
    Object.freeze({ slug: 'browser-qa', label: 'Browser & QA Drivers', shortLabel: 'BrowserQA' }),
    Object.freeze({ slug: 'mux-shell', label: 'Mux & Shell Runtimes', shortLabel: 'Mux/Shell' }),
  ]),
  mcps: Object.freeze([
    Object.freeze({ slug: 'docs-search', label: 'Docs & Search', shortLabel: 'Docs/Srch' }),
    Object.freeze({ slug: 'browser-web', label: 'Browser & Web', shortLabel: 'Browser' }),
    Object.freeze({ slug: 'git-code', label: 'Git & Code', shortLabel: 'Git/Code' }),
    Object.freeze({ slug: 'db-memory', label: 'DB & Memory', shortLabel: 'DB/Mem' }),
    Object.freeze({ slug: 'cloud-ops', label: 'Cloud & Ops', shortLabel: 'Cloud/Ops' }),
    Object.freeze({ slug: 'design-team', label: 'Design & Team', shortLabel: 'Design' }),
  ]),
  skills: SKILL_CATEGORIES,
  lsps: Object.freeze([
    Object.freeze({ slug: 'web-js', label: 'Web & JS/TS', shortLabel: 'Web/JS' }),
    Object.freeze({ slug: 'python', label: 'Python', shortLabel: 'Python' }),
    Object.freeze({ slug: 'systems', label: 'Systems', shortLabel: 'Systems' }),
    Object.freeze({ slug: 'config-shell', label: 'Config & Shell', shortLabel: 'Config' }),
    Object.freeze({ slug: 'other', label: 'Other Languages', shortLabel: 'Other' }),
  ]),
  harnesses: Object.freeze([
    Object.freeze({ slug: 'cli-agent', label: 'CLI Agents', shortLabel: 'CLI Agent' }),
    Object.freeze({ slug: 'multi-model', label: 'Multi-Model', shortLabel: 'Multi-Mdl' }),
    Object.freeze({ slug: 'autonomous', label: 'Autonomous & TUI', shortLabel: 'Autonomous' }),
  ]),
});

export const VALID_SUB_CATEGORIES = Object.freeze({
  apps: new Set(REGISTRY_SUB_CATEGORIES.apps.map((c) => c.slug)),
  utilities: new Set(REGISTRY_SUB_CATEGORIES.utilities.map((c) => c.slug)),
  mcps: new Set(REGISTRY_SUB_CATEGORIES.mcps.map((c) => c.slug)),
  skills: VALID_SKILL_CATEGORIES,
  lsps: new Set(REGISTRY_SUB_CATEGORIES.lsps.map((c) => c.slug)),
  harnesses: new Set(REGISTRY_SUB_CATEGORIES.harnesses.map((c) => c.slug)),
});

export const SUB_CATEGORIES_BY_KIND = Object.freeze({
  cli: REGISTRY_SUB_CATEGORIES.harnesses,
  app: REGISTRY_SUB_CATEGORIES.apps,
  utility: REGISTRY_SUB_CATEGORIES.utilities,
  mcp: REGISTRY_SUB_CATEGORIES.mcps,
  skill: REGISTRY_SUB_CATEGORIES.skills,
  lsp: REGISTRY_SUB_CATEGORIES.lsps,
});

export const ALL_SUB_CATEGORIES = Object.freeze(
  Object.entries(SUB_CATEGORIES_BY_KIND).flatMap(([discoverKind, list]) =>
    list.map((entry) => Object.freeze({ ...entry, discoverKind }))
  )
);

/** @type {readonly (readonly [string, string])[]} */
export const SKILL_CATEGORY_ALIASES = Object.freeze([
  ['planning', 'workflow'], ['git', 'workflow'], ['refactoring', 'workflow'],
  ['docs', 'writing'], ['documentation', 'writing'], ['prose', 'writing'],
  ['ui', 'frontend'], ['ux', 'frontend'], ['ui/ux', 'frontend'], ['design', 'frontend'], ['web', 'frontend'],
  ['api', 'backend'], ['apis', 'backend'], ['database', 'backend'], ['db', 'backend'],
  ['devops', 'cloud'], ['infra', 'cloud'], ['infrastructure', 'cloud'], ['ops', 'cloud'],
  ['review', 'security'], ['appsec', 'security'], ['sec', 'security'],
  ['qa', 'testing'], ['test', 'testing'], ['tests', 'testing'], ['tdd', 'testing'], ['e2e', 'testing'],
  ['agents', 'ai'], ['agent', 'ai'], ['ml', 'ai'], ['llm', 'ai'],
]);

/** @type {readonly (readonly [string, string])[]} */
export const UTILITY_SUB_CATEGORY_ALIASES = Object.freeze([
  ['orchestrator', 'orchestrators'], ['worktree', 'orchestrators'], ['worktrees', 'orchestrators'],
  ['worktree-managers', 'orchestrators'], ['multi-agent', 'orchestrators'], ['parallel', 'orchestrators'],
  ['sandbox', 'sandboxes'], ['isolation', 'sandboxes'], ['containers', 'sandboxes'], ['vm', 'sandboxes'], ['vms', 'sandboxes'],
  ['cost', 'observability'], ['telemetry', 'observability'], ['tracing', 'observability'], ['traces', 'observability'],
  ['statusline', 'observability'], ['statuslines', 'observability'], ['usage', 'observability'], ['sessions', 'observability'],
  ['router', 'routers'], ['proxy', 'routers'], ['proxies', 'routers'], ['gateway', 'routers'], ['gateways', 'routers'],
  ['inference', 'routers'], ['local-models', 'routers'], ['models', 'routers'],
  ['code-intelligence', 'code-intel'], ['repo-map', 'code-intel'], ['repomap', 'code-intel'], ['ast', 'code-intel'], ['symbols', 'code-intel'],
  ['guardrail', 'guardrails'], ['hooks', 'guardrails'], ['linters', 'guardrails'], ['scanners', 'guardrails'],
  ['rule-packs', 'guardrails'], ['rules', 'guardrails'],
  ['spec', 'memory'], ['specs', 'memory'], ['spec-workflows', 'memory'], ['workflow-engines', 'memory'],
  ['knowledge', 'memory'], ['context-memory', 'memory'],
  ['qa', 'browser-qa'], ['qa-drivers', 'browser-qa'], ['browser-drivers', 'browser-qa'],
  ['computer-use', 'browser-qa'], ['headless', 'browser-qa'], ['browser-automation', 'browser-qa'],
  ['mux', 'mux-shell'], ['multiplexer', 'mux-shell'], ['multiplexers', 'mux-shell'],
  ['shell', 'mux-shell'], ['shell-runtimes', 'mux-shell'], ['terminal-mux', 'mux-shell'],
]);

/**
 * Format an item's `pairsWith` companion tokens (catalog IDs or tool slugs) into a display label.
 * @param {any} item
 * @param {Map<string, string>} [labelMap]
 * @returns {{ tokens: string[], label: string }}
 */
export function formatPairsWith(item, labelMap = undefined) {
  const raw = Array.isArray(item) ? item : item?.pairsWith;
  if (!Array.isArray(raw) || raw.length === 0) return { tokens: [], label: '' };
  const tokens = [];
  const seen = new Set();
  for (const r of raw) {
    if (typeof r !== 'string') continue;
    const tok = r.trim().toLowerCase();
    if (!tok || seen.has(tok)) continue;
    seen.add(tok);
    tokens.push(tok);
  }
  if (tokens.length === 0) return { tokens: [], label: '' };
  const pretty = (tok) =>
    labelMap?.get(tok) || tok.replace(/^(?:util|app|mcp|skill|lsp)-/, '');
  return { tokens, label: tokens.map(pretty).join(' · ') };
}

/**
 * Build normalized `pairsWith` and `pairsWithLabel` fields for a Discover catalog item.
 * @param {any} primary
 * @param {any} [fallback]
 * @param {Map<string, string>} [labelMap]
 * @returns {{ pairsWith: string[] | null, pairsWithLabel: string }}
 */
export function buildPairsWithFields(primary, fallback = null, labelMap = undefined) {
  const raw =
    Array.isArray(primary?.pairsWith) && primary.pairsWith.length > 0
      ? primary.pairsWith
      : Array.isArray(fallback?.pairsWith) && fallback.pairsWith.length > 0
        ? fallback.pairsWith
        : null;
  const info = formatPairsWith(raw, labelMap);
  return {
    pairsWith: info.tokens.length > 0 ? info.tokens : null,
    pairsWithLabel: info.label,
  };
}

/**
 * Normalize a harness support tier value strictly to `1 | 2`.
 * @param {unknown} raw
 * @param {1 | 2} [fallback=2]
 * @returns {1 | 2}
 */
export function normalizeSupportTier(raw, fallback = 2) {
  if (raw === 1) return 1;
  if (raw === 2) return 2;
  return fallback === 1 ? 1 : 2;
}

export const HARNESS_CATALOG = [
  {
    id: 'claude',
    tier: 1,
    name: 'Claude Code',
    vendor: 'Anthropic',
    category: 'CLI Agent',
    subCategory: 'cli-agent',
    commands: ['claude'],
    npmPackages: ['@anthropic-ai/claude-code'],
    brewCask: 'claude-code',
    wingetId: 'Anthropic.ClaudeCode',
    githubRepo: 'anthropics/claude-code',
    homepage: 'https://claude.ai/code',
    description: 'Anthropic agentic coding CLI with deep repo editing, MCP, and hooks.',
    latestSource: { type: 'npm', pkg: '@anthropic-ai/claude-code' },
    doctorAction: { label: 'claude doctor', cmd: 'claude', args: ['doctor'] },
    defaultInstall: {
      label: 'irm https://claude.ai/install.ps1 | iex',
      cmd: 'pwsh',
      args: ['-NoProfile', '-Command', 'irm https://claude.ai/install.ps1 | iex'],
    },
    popularRank: 1,
    wslInstall: 'curl -fsSL https://claude.ai/install.sh | bash',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'codex',
    tier: 1,
    name: 'OpenAI Codex CLI',
    vendor: 'OpenAI',
    category: 'CLI Agent',
    subCategory: 'cli-agent',
    commands: ['codex'],
    npmPackages: ['@openai/codex'],
    brewCask: 'codex',
    wingetId: 'OpenAI.Codex',
    githubRepo: 'openai/codex',
    homepage: 'https://github.com/openai/codex',
    description: 'OpenAI open-source terminal coding agent with sandboxing and MCP.',
    latestSource: { type: 'npm', pkg: '@openai/codex' },
    doctorAction: { label: 'codex doctor', cmd: 'codex', args: ['doctor'] },
    defaultInstall: {
      label: 'npm install -g @openai/codex',
      cmd: 'npm',
      args: ['install', '-g', '@openai/codex@latest'],
    },
    popularRank: 2,
    wslInstall: 'npm install -g @openai/codex@latest',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'opencode',
    tier: 1,
    name: 'OpenCode',
    vendor: 'Anomaly / SST',
    category: 'Multi-Model',
    subCategory: 'multi-model',
    commands: ['opencode', 'opencode2'],
    npmPackages: ['@opencode/cli', 'opencode-ai'],
    brewFormula: 'opencode',
    wingetId: 'Anomaly.OpenCode',
    scoopPackage: 'opencode',
    githubRepo: 'anomalyco/opencode',
    homepage: 'https://opencode.ai',
    description: 'Open-source provider-agnostic terminal coding agent with rich TUI.',
    latestSource: { type: 'npm', pkg: '@opencode/cli' },
    defaultInstall: {
      label: 'npm install -g @opencode/cli',
      cmd: 'npm',
      args: ['install', '-g', '@opencode/cli@latest'],
    },
    popularRank: 3,
    wslInstall: 'curl -fsSL https://opencode.ai/v2/install | bash',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'agy',
    tier: 2,
    name: 'Antigravity CLI',
    vendor: 'Google',
    category: 'CLI Agent',
    subCategory: 'cli-agent',
    commands: ['agy'],
    npmPackages: [],
    githubRepo: null,
    homepage: 'https://antigravity.google',
    description: 'Google Antigravity agentic coding CLI with workflows, skills, and subagents.',
    latestSource: { type: 'none' },
    // Official channels (antigravity.google/docs/getting-started, tab "cli"): WinGet on Windows, the
    // `antigravity-cli` Homebrew cask on macOS, and the checksum-verifying install.sh on Linux/WSL.
    // `agy update` self-updates every channel, so agy stays out of the upgrade smoke targets.
    defaultInstall: {
      label: 'winget install --id Google.AntigravityCLI -e',
      cmd: 'winget',
      args: ['install', '--id', 'Google.AntigravityCLI', '-e'],
    },
    installMac: {
      label: 'brew install --cask antigravity-cli',
      cmd: 'brew',
      args: ['install', '--cask', 'antigravity-cli'],
    },
    popularRank: 4,
    wslInstall: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'gemini',
    tier: 1,
    name: 'Gemini CLI',
    vendor: 'Google',
    category: 'CLI Agent',
    subCategory: 'cli-agent',
    commands: ['gemini'],
    npmPackages: ['@google/gemini-cli'],
    brewFormula: 'gemini-cli',
    githubRepo: 'google-gemini/gemini-cli',
    homepage: 'https://github.com/google-gemini/gemini-cli',
    description: 'Google open-source Gemini terminal agent with generous free tier & MCP.',
    latestSource: { type: 'npm', pkg: '@google/gemini-cli' },
    defaultInstall: {
      label: 'npm install -g @google/gemini-cli',
      cmd: 'npm',
      args: ['install', '-g', '@google/gemini-cli@latest'],
    },
    popularRank: 5,
    wslInstall: 'npm install -g @google/gemini-cli@latest',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'hermes',
    tier: 2,
    name: 'Hermes Agent',
    vendor: 'Nous Research',
    category: 'Autonomous',
    subCategory: 'autonomous',
    commands: ['hermes'],
    npmPackages: [],
    githubRepo: 'NousResearch/hermes-agent',
    homepage: 'https://github.com/NousResearch/hermes-agent',
    description: 'Nous Research autonomous multi-tool coding & personal agent harness.',
    latestSource: { type: 'github', repo: 'NousResearch/hermes-agent' },
    doctorAction: { label: 'hermes doctor', cmd: 'hermes', args: ['doctor'] },
    repairAction: { label: 'hermes pm repair', cmd: 'hermes', args: ['pm', 'repair'] },
    defaultInstall: {
      label: 'irm https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.ps1 | iex',
      cmd: 'pwsh',
      args: ['-NoProfile', '-Command', 'irm https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.ps1 | iex'],
    },
    popularRank: 6,
    wslInstall: 'curl -fsSL https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh | bash',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'pi',
    tier: 2,
    name: 'Pi Coding Agent',
    vendor: 'Mario Zechner / Earendil',
    category: 'Multi-Model',
    subCategory: 'multi-model',
    commands: ['pi'],
    npmPackages: ['@earendil-works/pi-coding-agent', '@mariozechner/pi-coding-agent'],
    githubRepo: 'earendil-works/pi',
    homepage: 'https://github.com/earendil-works/pi',
    description: 'Minimal, ultra-extensible multi-provider coding agent CLI.',
    latestSource: { type: 'npm', pkg: '@earendil-works/pi-coding-agent' },
    defaultInstall: {
      label: 'npm install -g @earendil-works/pi-coding-agent',
      cmd: 'npm',
      args: ['install', '-g', '@earendil-works/pi-coding-agent@latest'],
    },
    popularRank: 7,
    wslInstall: 'npm install -g @earendil-works/pi-coding-agent@latest',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'copilot',
    tier: 2,
    name: 'GitHub Copilot CLI',
    vendor: 'GitHub',
    category: 'CLI Agent',
    subCategory: 'cli-agent',
    commands: ['copilot'],
    npmPackages: ['@github/copilot'],
    githubRepo: 'github/copilot-cli',
    homepage: 'https://github.com/features/copilot/cli',
    description: 'GitHub official agentic terminal assistant integrated with GitHub repos & PRs.',
    latestSource: { type: 'npm', pkg: '@github/copilot' },
    defaultInstall: {
      label: 'npm install -g @github/copilot',
      cmd: 'npm',
      args: ['install', '-g', '@github/copilot@latest'],
    },
    popularRank: 8,
    wslInstall: 'npm install -g @github/copilot@latest',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'aider',
    tier: 2,
    name: 'Aider',
    vendor: 'Paul Gauthier',
    category: 'Multi-Model',
    subCategory: 'multi-model',
    commands: ['aider'],
    npmPackages: [],
    pypiPackage: 'aider-chat',
    githubRepo: 'Aider-AI/aider',
    homepage: 'https://aider.chat',
    description: 'Veteran git-native AI pair programmer supporting almost every LLM.',
    latestSource: { type: 'pypi', pkg: 'aider-chat' },
    defaultInstall: {
      label: 'uv tool install aider-chat',
      cmd: 'uv',
      args: ['tool', 'install', 'aider-chat'],
    },
    popularRank: 9,
    wslInstall: 'uv tool install aider-chat',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'goose',
    tier: 2,
    name: 'Goose',
    vendor: 'Block',
    category: 'Autonomous',
    subCategory: 'autonomous',
    commands: ['goose'],
    npmPackages: [],
    githubRepo: 'aaif-goose/goose',
    homepage: 'https://goose-docs.ai/',
    description: 'Open-source, extensible MCP-native developer agent by Block.',
    latestSource: { type: 'github', repo: 'aaif-goose/goose' },
    doctorAction: { label: 'goose info -v', cmd: 'goose', args: ['info', '-v'] },
    arm64NativeStatus: 'x64-only',
    arm64NotePlatforms: ['win32'],
    arm64Note: 'Goose currently ships Windows x64 binaries (runs under Prism emulation); native Windows ARM64 builds are not published upstream yet.',
    defaultInstall: {
      label: 'irm https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1 | iex',
      cmd: 'pwsh',
      args: ['-NoProfile', '-Command', 'irm https://raw.githubusercontent.com/aaif-goose/goose/main/download_cli.ps1 | iex'],
    },
    popularRank: 10,
    // Skip upstream's interactive `goose configure` and PATH prompts when there is no controlling terminal.
    wslInstall: 'curl -fsSL https://github.com/aaif-goose/goose/releases/download/stable/download_cli.sh | CONFIGURE=false bash',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'grok',
    tier: 2,
    name: 'Grok Build (CLI)',
    vendor: 'xAI',
    category: 'CLI Agent',
    subCategory: 'cli-agent',
    commands: ['grok'],
    npmPackages: ['@xai-official/grok'],
    githubRepo: null,
    homepage: 'https://x.ai/cli',
    description: 'Official xAI interactive TUI & headless coding agent powered by Grok.',
    latestSource: { type: 'npm', pkg: '@xai-official/grok' },
    doctorAction: { label: 'grok doctor', cmd: 'grok', args: ['doctor'] },
    defaultInstall: {
      label: 'npm install -g @xai-official/grok',
      cmd: 'npm',
      args: ['install', '-g', '@xai-official/grok@latest'],
    },
    popularRank: 11,
    wslInstall: 'npm install -g @xai-official/grok@latest',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'amp',
    tier: 2,
    name: 'Amp',
    vendor: 'Sourcegraph',
    category: 'CLI Agent',
    subCategory: 'cli-agent',
    commands: ['amp'],
    npmPackages: ['@sourcegraph/amp'],
    githubRepo: null,
    homepage: 'https://ampcode.com',
    description: 'Sourcegraph high-autonomy coding agent CLI with thread sharing & subagents.',
    latestSource: { type: 'npm', pkg: '@sourcegraph/amp' },
    defaultInstall: {
      label: 'npm install -g @sourcegraph/amp',
      cmd: 'npm',
      args: ['install', '-g', '@sourcegraph/amp@latest'],
    },
    popularRank: 11,
    wslInstall: 'npm install -g @sourcegraph/amp@latest',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'cline',
    tier: 2,
    name: 'Cline CLI',
    vendor: 'Cline',
    category: 'Multi-Model',
    subCategory: 'multi-model',
    commands: ['cline'],
    npmPackages: ['cline'],
    githubRepo: 'cline/cline',
    homepage: 'https://cline.bot',
    description: 'Popular open-source autonomous coding agent now available as a standalone CLI.',
    latestSource: { type: 'npm', pkg: 'cline' },
    defaultInstall: {
      label: 'npm install -g cline',
      cmd: 'npm',
      args: ['install', '-g', 'cline@latest'],
    },
    popularRank: 12,
    wslInstall: 'npm install -g cline@latest',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'crush',
    tier: 2,
    name: 'Crush',
    vendor: 'Charmbracelet',
    category: 'Multi-Model',
    subCategory: 'multi-model',
    commands: ['crush'],
    npmPackages: ['@charmland/crush'],
    githubRepo: 'charmbracelet/crush',
    homepage: 'https://github.com/charmbracelet/crush',
    description: 'Glamorous terminal-native multi-model coding agent by Charmbracelet.',
    latestSource: { type: 'npm', pkg: '@charmland/crush' },
    defaultInstall: {
      label: 'npm install -g @charmland/crush',
      cmd: 'npm',
      args: ['install', '-g', '@charmland/crush@latest'],
    },
    popularRank: 13,
    wslInstall: 'npm install -g @charmland/crush@latest',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'kilocode',
    tier: 2,
    name: 'Kilo Code CLI',
    vendor: 'Kilo',
    category: 'Multi-Model',
    subCategory: 'multi-model',
    commands: ['kilocode'],
    npmPackages: ['@kilocode/cli'],
    githubRepo: 'Kilo-Org/kilocode',
    homepage: 'https://kilocode.ai',
    description: 'Open-source multi-mode AI coding agent CLI with 400+ models.',
    latestSource: { type: 'npm', pkg: '@kilocode/cli' },
    defaultInstall: {
      label: 'npm install -g @kilocode/cli',
      cmd: 'npm',
      args: ['install', '-g', '@kilocode/cli@latest'],
    },
    popularRank: 14,
    wslInstall: 'npm install -g @kilocode/cli@latest',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'droid',
    tier: 2,
    name: 'Factory Droid',
    vendor: 'Factory',
    category: 'CLI Agent',
    subCategory: 'cli-agent',
    commands: ['droid'],
    npmPackages: [],
    githubRepo: null,
    homepage: 'https://factory.ai',
    description: 'Factory autonomous software engineering agent CLI.',
    // Factory publishes each droid release to npm as the scoped `@factory/cli` package, at the same
    // version its installer downloads (#632). The unscoped `droid` package dates from 2013 under another owner.
    latestSource: { type: 'npm', pkg: '@factory/cli' },
    // The official installer replaces its own native binary in place, so it is also the updater.
    reinstallUpdates: true,
    defaultInstall: {
      label: 'irm https://app.factory.ai/cli/windows | iex',
      cmd: 'pwsh',
      args: ['-NoProfile', '-Command', 'irm https://app.factory.ai/cli/windows | iex'],
    },
    popularRank: 15,
    wslInstall: 'curl -fsSL https://app.factory.ai/cli | sh',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'cursor',
    tier: 1,
    name: 'Cursor CLI',
    vendor: 'Cursor',
    category: 'IDE CLI',
    subCategory: 'cli-agent',
    commands: ['cursor-agent', 'cursor'],
    npmPackages: [],
    brewCask: 'cursor',
    wingetId: 'Anysphere.Cursor',
    githubRepo: null,
    homepage: 'https://cursor.com',
    description: 'Cursor IDE & agent command-line launcher (updates via Cursor desktop app).',
    latestSource: { type: 'none' },
    defaultInstall: {
      label: 'winget install Anysphere.Cursor',
      cmd: 'winget',
      args: ['install', 'Anysphere.Cursor'],
    },
    popularRank: 16,
    wslInstall: 'curl https://cursor.com/install -fsS | bash',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
  {
    id: 'herdr',
    tier: 2,
    name: 'Herdr TUI',
    vendor: 'Herdr',
    category: 'Agent TUI',
    subCategory: 'autonomous',
    commands: ['herdr'],
    npmPackages: [],
    githubRepo: 'herdrdev/herdr',
    homepage: 'https://herdr.dev',
    description: 'Persistent terminal workspace & multi-agent multiplexer for AI coding harnesses.',
    latestSource: { type: 'github', repo: 'herdrdev/herdr' },
    doctorAction: { label: 'herdr status', cmd: 'herdr', args: ['status'] },
    arm64NativeStatus: 'x64-only',
    arm64NotePlatforms: ['win32'],
    arm64Note: 'Herdr currently ships Windows x64 binaries (runs under Prism emulation); native ARM64 is tracked upstream.',
    defaultInstall: {
      label: 'irm https://herdr.dev/install.ps1 | iex',
      cmd: 'pwsh',
      args: ['-NoProfile', '-Command', 'irm https://herdr.dev/install.ps1 | iex'],
    },
    popularRank: 17,
    wslInstall: 'curl -fsSL https://herdr.dev/install.sh | bash',
    platforms: ['win32', 'darwin', 'linux', 'wsl'],
  },
];

export function getHarnessById(id) {
  return HARNESS_CATALOG.find((h) => h.id === id) || null;
}

/**
 * Merge built-in catalog with any user-defined customHarnesses from config.json.
 */
export function getEffectiveCatalog(customHarnesses = []) {
  if (!Array.isArray(customHarnesses) || customHarnesses.length === 0) {
    return HARNESS_CATALOG;
  }
  const byId = new Map(HARNESS_CATALOG.map((h) => [h.id, h]));
  for (const raw of customHarnesses) {
    if (!raw || typeof raw !== 'object' || !raw.id || !raw.name) continue;
    const id = String(raw.id).toLowerCase();
    const commands = Array.isArray(raw.commands) && raw.commands.length > 0 ? raw.commands : [id];
    const existing = byId.get(id);
    const fallbackTier = existing?.tier === 1 ? 1 : 2;
    byId.set(id, {
      vendor: 'Custom',
      category: 'Custom CLI',
      subCategory: 'cli-agent',
      npmPackages: [],
      githubRepo: null,
      homepage: null,
      description: 'User-configured harness from config.json.',
      latestSource: { type: 'none' },
      defaultInstall: { label: 'Manual install', cmd: null, args: [] },
      popularRank: 90,
      ...existing,
      // A compatible custom default supersedes the inherited Mac installer. An explicit installMac still wins.
      ...(existing?.installMac && raw.defaultInstall?.cmd && installActionRunsOn(raw.defaultInstall, 'darwin') ? { installMac: undefined } : {}),
      ...raw,
      id,
      custom: true,
      tier: normalizeSupportTier(raw.tier, fallbackTier),
      commands,
    });
  }
  return [...byId.values()];
}

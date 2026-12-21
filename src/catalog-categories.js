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

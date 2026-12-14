// Doctor submodule: constants.js

export const MAX_CONFIG_VALIDATION_BYTES = 512 * 1024; // 512 KiB safety cap
export const DEFAULT_CACHE_BLOAT_BYTES = 250 * 1024 * 1024; // 250 MB
export const DEFAULT_MIN_RECLAIMABLE_CACHE_BYTES = 10 * 1024 * 1024; // 10 MB minimum actionable cache
export const DEFAULT_CACHE_PRUNE_MIN_AGE_MS = 24 * 60 * 60 * 1000; // 24h recency guard for active cache/logs
export const DEFAULT_STATE_BLOAT_WARN_BYTES = 500 * 1024 * 1024; // 500 MB
export const DEFAULT_STATE_BLOAT_ERROR_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
export const DEFAULT_CODEX_TURN_DIFF_REF_WARN_COUNT = 200;
export const DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES = 32 * 1024; // 32 KiB
export const CLAUDE_MD_WARN_LINES = 200;
export const CLAUDE_MD_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB
export const CLAUDE_SUB_RULE_MAX_CHARS = 40000;
export const CLAUDE_MEMORY_MAX_LINES = 200;
export const CLAUDE_MEMORY_MAX_BYTES = 25 * 1024; // 25 KB
export const SKILL_MD_BODY_MAX_LINES = 500;
export const CLAUDE_IMPORT_MAX_HOPS = 5;
export const MAX_IMPORT_VISITS_PER_ROOT = 64;
export const MAX_IMPORT_PROBES = 100;

export const CORE_TOOLCHAINS = ['node', 'npm', 'npx', 'git', 'uv', 'uvx', 'cargo', 'go'];

export const STANDARD_AUTH_ENV_VARS = [
  { name: 'ANTHROPIC_API_KEY', harnessId: 'claude', label: 'Anthropic / Claude' },
  { name: 'OPENAI_API_KEY', harnessId: 'codex', label: 'OpenAI / Codex' },
  { name: 'GEMINI_API_KEY', harnessId: 'gemini', label: 'Google / Gemini' },
  { name: 'XAI_API_KEY', harnessId: 'grok', label: 'xAI / Grok' },
  { name: 'CURSOR_API_KEY', harnessId: 'cursor', label: 'Cursor' },
];

export const PROVIDER_OVERRIDE_ENV_VARS = [
  {
    name: 'ANTHROPIC_BASE_URL',
    kind: 'base-url',
    harnessIds: ['claude', 'opencode', 'hermes'],
    label: 'Anthropic base URL',
    severity: 'warn',
  },
  {
    name: 'OPENAI_BASE_URL',
    kind: 'base-url',
    harnessIds: ['codex', 'opencode', 'hermes'],
    label: 'OpenAI base URL',
    severity: 'warn',
  },
  {
    name: 'CLAUDE_CODE_USE_BEDROCK',
    kind: 'cloud-backend',
    harnessIds: ['claude'],
    label: 'AWS Bedrock',
    severity: 'info',
  },
  {
    name: 'CLAUDE_CODE_USE_VERTEX',
    kind: 'cloud-backend',
    harnessIds: ['claude'],
    label: 'Google Vertex AI',
    severity: 'info',
  },
  {
    name: 'GOOGLE_GENAI_USE_VERTEXAI',
    kind: 'cloud-backend',
    harnessIds: ['gemini', 'agy'],
    label: 'Google Vertex AI',
    severity: 'info',
  },
];

export const MAX_HM_SHIM_INSPECT_BYTES = 16 * 1024;
export const HM_PKG_NAMES = new Set(['harness-mgr', 'harness-manager']);
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;

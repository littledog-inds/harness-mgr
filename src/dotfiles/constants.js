export const DOTFILES_STATE_VERSION = 1;
export const DOTFILES_MANIFEST_VERSION = 1;
export const MAX_DOTFILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_DIR_DEPTH = 8;
export const MAX_DIR_ENTRIES = 2000;
// `redactSensitiveOutput` drops the head of inputs over 256 KiB; larger configs are redacted in line-aligned chunks below that bound.
export const REDACT_CHUNK_CHARS = 128 * 1024;
export const WSL_PROBE_TOTAL_BYTES = 8 * 1024 * 1024;
export const WSL_HOST_TOTAL_BYTES = WSL_PROBE_TOTAL_BYTES; // aggregate redacted host bytes retained for the WSL comparison
export const WSL_PROBE_STDOUT_BYTES = Math.ceil((WSL_PROBE_TOTAL_BYTES * 4) / 3) + 1024 * 1024;
export const WSL_PROBE_STATUSES = new Set(['missing', 'ok', 'oversized', 'binary', 'unreadable', 'symlink']);
export const DOTFILES_LOCK_TIMEOUT_MS = 5000;
export const DOTFILES_LOCK_STALE_MS = 10 * 60 * 1000;
export const DOTFILES_RECLAIM_GUARD_STALE_MS = 30 * 1000;
export const MAX_EXPORT_DIR_BYTES = 32 * 1024 * 1024; // aggregate redacted bytes buffered per exported directory
export const MAX_BACKUP_COVERAGE_ENTRIES = 5000;

export const SECRET_JSON_KEY_RE =
  /^(?!has[_-]?auth$)[A-Za-z0-9_.-]{0,48}(?:api[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|auth[_-]?tokens?|id[_-]?tokens?|session[_-]?tokens?|security[_-]?tokens?|secret[_-]?access[_-]?keys?|access[_-]?keys?(?:[_-]?id)?|secret[_-]?keys?|client[_-]?secrets?|private[_-]?keys?|signing[_-]?keys?|signing[_-]?secrets?|webhook[_-]?secrets?|subscription[_-]?keys?|passwords?|passwd|pwd|tokens?|secrets?|credentials?|authorization|_?auth|set[_-]?cookie|cookies?)$/i;

// Inside `env`/`headers` containers any `*-Key` name is a credential (`Ocp-Apim-Subscription-Key`, `X-Functions-Key`).
export const SECRET_ENV_VAR_NAME_RE =
  /(?:(?:^|[_-])KEY|API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET|PASSWORD|PASSWD|PWD|TOKEN|CREDENTIAL|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|COOKIE|AUTHORIZATION|AUTH)$/i;

// Containers whose child names are credential names (`env`, `environment`, `headers`, `http_headers`,
// `httpHeaders`, `requestHeaders`, `defaultHeaders`, `envVars`, ...). One list for JSON, TOML and YAML.
export const ENV_OR_HEADER_CONTAINER_RE =
  /^(?:env|envs|environment|env[_-]?vars?|environment[_-]?variables|(?:(?:http|request|default|extra|custom|additional|auth)[_-]?)?headers)$/i;
export const SAFE_PLACEHOLDER_VALUE_RE =
  /^(?:\[REDACTED(?: PRIVATE KEY)?\]|\[REDACTED_URL\]|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|<[A-Z0-9_.-]{2,48}>|YOUR_[A-Z0-9_]+|CHANGE_ME|REPLACE_ME|TODO|example|none|null|false|true)?$/;

export const URL_CANDIDATE_RE = /[a-z][a-z0-9+.-]{1,23}:\/\/[^\s"<>]+/gi;
export const SECRET_TOKEN_RE =
  /\b(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g;
export const AUTH_BEARER_RE = /(\bBearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi;
export const AUTH_BASIC_RE = /(\bBasic[ \t]+)[A-Za-z0-9+/=]{8,}/gi;
export const AUTH_HEADER_RE =
  /(\b(?:Proxy-)?Authorization[ \t]*:[ \t]*)(?![ \t]*(?:Bearer|Basic)[ \t]+\[REDACTED\])[^\r\n]{4,}/gi;
export const COOKIE_HEADER_RE = /(\b(?:Set-)?Cookie[ \t]*:[ \t]*)[^\r\n]+/gi;
export const ENV_LINE_SECRET_ASSIGN_RE =
  /^([ \t]*(?:export[ \t]+|set[ \t]+)?[A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)[ \t]*=[ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gim;
export const INLINE_SECRET_ASSIGN_RE =
  /((?:^|[\s,;({[:'"])[A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)[ \t]*[=:][ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}{)\]]+)/gi;
export const QUERY_SECRET_ASSIGN_RE =
  /([?&][A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)[ \t]*=[ \t]*)(?:[^\s"',;}{)\]#&]+)/gi;

export const SECRET_CLI_FLAG_ARG_RE =
  /^--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie|user|u|U|b)$/i;
export const HEADER_FLAG_ARG_RE = /^(?:-H|--header|--proxy-header)$/;
// `-H "X-Functions-Key: value"` / `--header=X-Api-Key:value` in command text (hooks, command strings).
export const HEADER_ARG_QUOTED_RE =
  /((?<![A-Za-z0-9-])(?:-H|--header|--proxy-header)(?:[ \t]+|=)(["'])([A-Za-z0-9_.-]+)[ \t]*:[ \t]*)((?:(?!\2)[^\r\n\\]|\\.)*)/g;
export const HEADER_ARG_BARE_RE = /((?<![A-Za-z0-9-])(?:-H|--header|--proxy-header)(?:[ \t]+|=)([A-Za-z0-9_.-]+):)([^\s"';|&)]+)/g;
// PowerShell credential assignments: `$token = "..."`, `$env:API_KEY = '...'`, `Set-Item Env:API_KEY ...`,
// `[Environment]::SetEnvironmentVariable("API_KEY", "...")`.
const PS_SECRET_NAME_SRC =
  '(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|TOKEN|SECRET|CREDENTIAL|_?AUTH)';
const PS_VALUE_SRC = '(?:"(?:`.|[^"`\\r\\n])*"|\'(?:\'\'|[^\'\\r\\n])*\'|[^\\s;|#)]+)';
export const PS_VAR_ASSIGN_RE = new RegExp(
  `(\\$(?:[A-Za-z]+:)?[A-Za-z0-9_]{0,48}${PS_SECRET_NAME_SRC}[ \\t]*=[ \\t]*)(?![=$(@[{])${PS_VALUE_SRC}`,
  'gi'
);
export const PS_ENV_ITEM_RE = new RegExp(
  `(\\b(?:Set-Item|New-Item|Set-Content|Add-Content)\\b[^\\r\\n;|]*?\\bEnv:\\\\?([A-Za-z0-9_]+)["']?(?:[ \\t]+-(?!Value\\b)[A-Za-z]+)*[ \\t]+(?:-Value[ \\t]+)?)(?![-$(@])(${PS_VALUE_SRC})`,
  'gi'
);
export const PS_ENV_ITEM_VALUE_FIRST_RE = new RegExp(
  `(\\b(?:Set-Item|New-Item|Set-Content|Add-Content)\\b[^\\r\\n;|]*?-Value[ \\t]+)(?![$(@])(${PS_VALUE_SRC})(?=[^\\r\\n;|]*\\bEnv:\\\\?([A-Za-z0-9_]+))`,
  'gi'
);
export const PS_SET_ENV_CALL_RE = /(SetEnvironmentVariable\(\s*["']([A-Za-z0-9_]+)["']\s*,\s*)("(?:`.|[^"`\r\n])*"|'(?:''|[^'\r\n])*')/gi;
export const PS_VARIABLE_REFERENCE_RE = /^\$(?:\{[^}\r\n]+\}|\([^\r\n]*\)|[A-Za-z_][A-Za-z0-9_:.]*)$/;
export const ALREADY_REDACTED_VALUE_RE = /^\[REDACTED[^\]]*\]?$/;
export const REDACTION_MARKER_RE = /\[REDACTED[^\]\n]*\]/;

// Keys that hold a token COUNT (`model_max_output_tokens = 4096`), not a credential.
export const TOKEN_COUNT_KEY_RE =
  /(?:max|min|num|total|input|output|context|completion|prompt|thinking|reasoning|budget|limit|count)[A-Za-z0-9_-]*tokens?$/i;
// A count written as a string (`"MAX_THINKING_TOKENS": "8000"` in an `env` table).
export const NUMERIC_STRING_RE = /^\s*-?\d+(\.\d+)?\s*$/;
export const SCRIPT_LIKE_EXT_RE = /\.(?:sh|bash|zsh|fish|ksh|ps1|psm1|cmd|bat|py|rb|pl|js|mjs|cjs|ts)$/i;

export const SOURCE_CHANGED_ERROR = 'Refused managed copy: the source changed after it was inspected; run the command again.';
export const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const SYMLINK_FALLBACK_CODES = new Set(['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS', 'EINVAL', 'UNKNOWN']);

/**
 * @typedef {'rules' | 'skills' | 'themes' | 'configs' | 'hooks'} DotfileCategory
 * @typedef {'symlink' | 'junction' | 'copy'} DotfileLinkMethod
 * @typedef {'file' | 'dir'} DotfileEntryKind
 */

/**
 * @typedef {Object} DotfileEnv
 * @property {string} homeDir
 * @property {string} configDir
 * @property {string} backupDir
 * @property {string} xdgConfigHome
 * @property {string} appData
 * @property {string} localAppData
 * @property {string | null} codexHome
 * @property {string} [oneDriveDir]
 * @property {string} [documentsDir]
 * @property {string} platform
 * @property {boolean} isWin
 * @property {typeof import('node:fs').default} fsOps
 */
